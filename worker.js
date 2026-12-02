const cors = { "content-type":"application/json; charset=utf-8", "cache-control":"no-store" };
const json = (data,status=200)=>new Response(JSON.stringify(data),{status,headers:cors});
const slugify = s => String(s||"").trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu,"-").replace(/^-|-$/g,"") || crypto.randomUUID();
async function sign(value,secret){
 const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
 const sig=await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(value));
 return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
}
async function tokenFor(secret){
 const payload=btoa(JSON.stringify({role:"admin",exp:Date.now()+8*60*60*1000})).replace(/=/g,"");
 return payload+"."+await sign(payload,secret);
}
async function isAdmin(req,env){
 const t=(req.headers.get("authorization")||"").replace(/^Bearer\s+/i,"");
 const [p,s]=t.split(".");
 if(!p||!s)return false;
 try{
  if(await sign(p,env.SESSION_SECRET)!==s)return false;
  const data=JSON.parse(atob(p));
  return data.role==="admin"&&data.exp>Date.now();
 }catch{return false}
}
async function body(req){try{return await req.json()}catch{return {}}}
async function handle(req,env){
 const url=new URL(req.url),path=url.pathname,method=req.method;
 if(path==="/api/health")return json({ok:true,store:"LUNA"});
 if(path==="/api/login"&&method==="POST"){
  const b=await body(req);
  if(!env.ADMIN_PASSWORD||!env.SESSION_SECRET)return json({error:"تنظیمات مدیر کامل نشده است."},503);
  if(typeof b.password!=="string"||b.password!==env.ADMIN_PASSWORD)return json({error:"رمز عبور نادرست است."},401);
  return json({token:await tokenFor(env.SESSION_SECRET)});
 }
 if(path.startsWith("/api/admin/")&&!await isAdmin(req,env))return json({error:"برای این بخش وارد پنل مدیریت شوید."},401);
 if(path==="/api/catalog"&&method==="GET"){
  const [cats,products]=await Promise.all([
   env.DB.prepare("SELECT id,name,slug FROM categories ORDER BY name").all(),
   env.DB.prepare("SELECT p.id,p.name,p.slug,p.description,p.price,p.stock,p.image_key,c.name category FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.active=1 ORDER BY p.created_at DESC").all()
  ]);
  return json({categories:cats.results,products:products.results});
 }
 if(path==="/api/orders"&&method==="POST"){
  const b=await body(req),name=String(b.name||"").trim(),phone=String(b.phone||"").trim(),address=String(b.address||"").trim(),items=Array.isArray(b.items)?b.items:[];
  if(!name||!phone||!address||!items.length)return json({error:"اطلاعات سفارش کامل نیست."},400);
  if(items.length>30)return json({error:"تعداد اقلام سفارش نامعتبر است."},400);
  const ids=[...new Set(items.map(x=>Number(x.id)).filter(Number.isInteger))];
  if(!ids.length)return json({error:"سبد خرید معتبر نیست."},400);
  const marks=ids.map(()=>"?").join(",");
  const found=await env.DB.prepare(`SELECT id,name,price,stock FROM products WHERE active=1 AND id IN (${marks})`).bind(...ids).all();
  const map=new Map(found.results.map(p=>[p.id,p]));
  let lines=[],total=0;
  for(const item of items){
   const p=map.get(Number(item.id)),qty=Math.max(0,Math.min(20,Math.floor(Number(item.qty)||0)));
   if(!p||!qty||p.stock<qty)return json({error:"موجودی یکی از محصولات کافی نیست. سبد خرید را تازه‌سازی کنید."},409);
   lines.push({id:p.id,name:p.name,price:p.price,qty});total+=p.price*qty;
  }
  const stmts=[...lines.map(x=>env.DB.prepare("UPDATE products SET stock=stock-? WHERE id=? AND stock>=?").bind(x.qty,x.id,x.qty)),
   env.DB.prepare("INSERT INTO orders(customer_name,phone,address,total,items_json) VALUES(?,?,?,?,?)").bind(name,phone,address,total,JSON.stringify(lines))];
  await env.DB.batch(stmts);
  return json({ok:true,total,message:"سفارش ثبت شد."},201);
 }
 if(path==="/api/admin/products"&&method==="GET"){
  const r=await env.DB.prepare("SELECT p.id,p.name,p.description,p.price,p.cost,p.shipping_cost,p.stock,p.image_key,p.category_id,c.name category FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.active=1 ORDER BY p.created_at DESC").all();
  return json({products:r.results});
 }
 if(path==="/api/admin/products"&&method==="POST"){
  const b=await body(req);
  if(!String(b.name||"").trim()||!Number.isFinite(+b.price)||+b.price<0)return json({error:"نام و قیمت معتبر لازم است."},400);
  const slug=slugify(b.name)+"-"+crypto.randomUUID().slice(0,6);
  const r=await env.DB.prepare("INSERT INTO products(name,slug,category_id,description,price,cost,shipping_cost,stock,image_key) VALUES(?,?,?,?,?,?,?,?,?)")
   .bind(String(b.name).trim(),slug,Number(b.category_id)||null,String(b.description||""),Math.round(+b.price),Math.round(Math.max(0,+b.cost||0)),Math.round(Math.max(0,+b.shipping_cost||0)),Math.floor(Math.max(0,+b.stock||0)),String(b.image_key||"")).run();
  return json({ok:true,id:r.meta.last_row_id},201);
 }
 const prodMatch=path.match(/^\/api\/admin\/products\/(\d+)$/);
 if(prodMatch&&method==="PUT"){
  const b=await body(req),id=+prodMatch[1];
  await env.DB.prepare("UPDATE products SET name=?,category_id=?,description=?,price=?,cost=?,shipping_cost=?,stock=?,image_key=?,updated_at=CURRENT_TIMESTAMP WHERE id=?")
   .bind(String(b.name||"").trim(),Number(b.category_id)||null,String(b.description||""),Math.max(0,Math.round(+b.price||0)),Math.max(0,Math.round(+b.cost||0)),Math.max(0,Math.round(+b.shipping_cost||0)),Math.max(0,Math.floor(+b.stock||0)),String(b.image_key||""),id).run();
  return json({ok:true});
 }
 if(prodMatch&&method==="DELETE"){await env.DB.prepare("UPDATE products SET active=0 WHERE id=?").bind(+prodMatch[1]).run();return json({ok:true})}
 if(path==="/api/admin/categories"&&method==="POST"){
  const b=await body(req),name=String(b.name||"").trim();if(!name)return json({error:"نام دسته‌بندی لازم است."},400);
  await env.DB.prepare("INSERT INTO categories(name,slug) VALUES(?,?)").bind(name,slugify(name)).run();return json({ok:true},201);
 }
 if(path==="/api/admin/orders"&&method==="GET"){
  const r=await env.DB.prepare("SELECT * FROM orders ORDER BY id DESC LIMIT 200").all();
  return json({orders:r.results.map(o=>({...o,items:JSON.parse(o.items_json)}))});
 }
 const orderMatch=path.match(/^\/api\/admin\/orders\/(\d+)$/);
 if(orderMatch&&method==="PATCH"){
  const b=await body(req),status=String(b.status||"جدید");
  await env.DB.prepare("UPDATE orders SET status=? WHERE id=?").bind(status,+orderMatch[1]).run();return json({ok:true});
 }
 if(path==="/api/admin/upload"&&method==="POST"){
  if(!env.IMAGES)return json({error:"فضای ذخیره‌سازی تصویر تنظیم نشده است."},503);
  const b=await body(req),data=String(b.data||""),match=data.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if(!match)return json({error:"فقط تصویر PNG، JPG یا WEBP پذیرفته می‌شود."},400);
  const bytes=Uint8Array.from(atob(match[2]),c=>c.charCodeAt(0));
  if(bytes.length>2*1024*1024)return json({error:"حجم تصویر حداکثر ۲ مگابایت است."},413);
  const ext={"image/png":"png","image/jpeg":"jpg","image/webp":"webp"}[match[1]],key=crypto.randomUUID()+"."+ext;
  await env.IMAGES.put(key,bytes,{httpMetadata:{contentType:match[1]}});
  return json({key,url:"/images/"+key},201);
 }
 if(path.startsWith("/images/")&&method==="GET"){
  if(!env.IMAGES)return new Response("Not configured",{status:404});
  const obj=await env.IMAGES.get(path.slice(8));if(!obj)return new Response("Not found",{status:404});
  const h=new Headers();obj.writeHttpMetadata(h);h.set("cache-control","public, max-age=31536000, immutable");return new Response(obj.body,{headers:h});
 }
 if(path==="/api/admin/categories"&&method==="GET"){
  const r=await env.DB.prepare("SELECT id,name,slug FROM categories ORDER BY name").all();return json({categories:r.results});
 }
 return null;
}
export default {async fetch(req,env){
 const url=new URL(req.url);
 if(url.pathname.startsWith("/api/")||url.pathname.startsWith("/images/")){
  try{const r=await handle(req,env);return r||json({error:"یافت نشد."},404)}
  catch(e){return json({error:"خطای داخلی سرور.",detail:env.ENVIRONMENT==="development"?String(e):undefined},500)}
 }
 return env.ASSETS.fetch(req);
}};
