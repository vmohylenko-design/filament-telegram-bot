import {readFile,readdir} from 'node:fs/promises';
import http from 'node:http';
import {readCatalog,catalogReply} from './sheets.mjs';
import {orderStore} from './orders.mjs';
import {sellerIds,telegramApi,ownerUpdate,isOwner,ownerKeyboard,buyerKeyboard} from './telegram.mjs';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

function paymentMessage(order,details){
 const products=order.items.map(item=>{
  const name=item.name.replace(/\s*\n\s*/g,' ').replace('С катушкой','З котушкою').replace('Без катушки','Без котушки');
  return name+'\n'+item.qty+' шт. × '+item.price+' грн = '+(item.qty*item.price).toFixed(2).replace(/\.00$/,'')+' грн';
 });
 const payment=details.replace(/^Картка ФОП: ([^\n]+)\n/,'Зробити оплату можна на картку ФОП monobank за номером:\n$1\n\nАбо за реквізитами:\n');
 return ['Замовлення '+order.id+' зарезервовано.',products.join('\n\n'),'Разом до сплати: '+order.total+' грн',payment,'Після переказу натисніть «Я оплатив».','Призначення платежу: '+order.id].join('\n\n');
}
function matches(a,b){if(typeof a!=='string'||typeof b!=='string')return false;const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y)}
const photoDir=new URL('./photos/',import.meta.url);
const productPhotos=new Set(await readdir(photoDir));
function withPhoto(product){
 const code=product.name.match(/\((\d{5})\)/)?.[1];
 const pack=/refill|без катушки/i.test(product.name)?'refill':'spool';
 const file=code+'-'+pack+'.webp';
 if(productPhotos.has(file))return {...product,photo:'/photos/'+file};
 const alternate=code+'-'+(pack==='refill'?'spool':'refill')+'.webp';
 if(productPhotos.has(alternate))return {...product,photo:'/photos/'+alternate,colorExample:true};
 return product;
}
let catalogCache=null,catalogUntil=0,catalogPending=null;
async function publicCatalog(){if(catalogCache&&Date.now()<catalogUntil)return catalogCache;if(!catalogPending)catalogPending=readCatalog().then(r=>{catalogCache=r.map(withPhoto);catalogUntil=Date.now()+15000;return catalogCache}).finally(()=>{catalogPending=null});return catalogPending}
export function createServer(config=process.env,forward=fetch,store=orderStore){
 const api=telegramApi(config,forward);
 const ready=Boolean(config.TELEGRAM_WEBHOOK_SECRET);
 return http.createServer(async(req,res)=>{
  const reply=(status,data)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data))};
  if(req.method==='GET'&&['/','/shop'].includes(req.url)){res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer'});return res.end(await readFile(new URL('./shop.html',import.meta.url),'utf8'))}
  if(req.method==='GET'&&req.url.startsWith('/photos/')){
   const file=req.url.slice(8);
   if(!productPhotos.has(file))return reply(404,{});
   try{
    const image=await readFile(new URL(file,photoDir));
    res.writeHead(200,{'content-type':'image/webp','cache-control':'public, max-age=86400'});return res.end(image);
   }catch{return reply(404,{})}
  }
  if(req.method==='GET'&&req.url==='/api/catalog'){try{return reply(200,await publicCatalog())}catch{return reply(503,{error:'Каталог тимчасово недоступний'})}}
  if(req.method==='POST'&&req.url==='/api/receipt'){
   const token=req.headers['x-cart-receipt'];
   if(typeof token!=='string'||!/^[a-f0-9-]{36}$/.test(token))return reply(400,{});
   try{return reply(200,{saved:(await store.list()).some(o=>o.items?.[0]?.receipt===token)})}catch{return reply(503,{})}
  }
  if(req.method==='GET'&&req.url==='/health')return reply(ready?200:503,{ready});
  if(req.method!=='POST'||req.url!=='/telegram/webhook')return reply(404,{error:'Not found'});
  if(!ready)return reply(503,{error:'Not configured'});
  if(!matches(req.headers['x-telegram-bot-api-secret-token'],config.TELEGRAM_WEBHOOK_SECRET))return reply(403,{error:'Forbidden'});
  try{
   const chunks=[];let size=0;
   for await(const chunk of req){size+=chunk.length;if(size>65536)return reply(413,{error:'Too large'});chunks.push(chunk)}
   const body=Buffer.concat(chunks).toString('utf8');let update;
   try{update=JSON.parse(body)}catch{return reply(400,{error:'Invalid JSON'})}
   if(!Number.isSafeInteger(update?.update_id)||update.update_id<0)return reply(400,{error:'Invalid update'});
   try{const ownerReply=await ownerUpdate(update,config,store,api);if(ownerReply)return reply(200,ownerReply)}catch(e){console.error('OWNER_OPERATION_FAILED');return reply(200,{method:'sendMessage',chat_id:update.callback_query?.message?.chat?.id||update.message?.chat?.id,text:/^(ORDER_|GOOGLE_|TELEGRAM_)/.test(e.message)?'Операция не подтверждена. Откройте список заказов заново. При повторении ошибки проверьте журнал сервиса.':e.message})}
   const chat=update.message?.chat;
   if(!chat||chat.type!=='private')return reply(200,{ok:true});
   if(update.message.web_app_data){
    try{let order;try{order=JSON.parse(update.message.web_app_data.data)}catch{return reply(200,{method:'sendMessage',chat_id:chat.id,text:'Не вдалося прочитати замовлення. Відкрийте магазин знову.'})}
     if(order?.payer==='company'){
      if(typeof order.companyName!=='string'||!order.companyName.trim()||order.companyName.length>120||!/^\d{8}$/.test(order.companyCode))throw Error('Перевірте назву організації та код ЄДРПОУ.');
      order.note=['Юридична особа: '+order.companyName.trim()+' · ЄДРПОУ '+order.companyCode,order.note].filter(Boolean).join('\n');
     }else{order.note=['Фізична особа',order.note].filter(Boolean).join('\n');}
     const details=await store.paymentDetails(order.payer);const result=await store.save(order,update,sellerIds(config));if(config.TELEGRAM_BOT_TOKEN)store.flush((chat_id,text)=>api('sendMessage',{chat_id,text})).catch(()=>console.error('NOTIFICATION_PENDING'));return reply(200,{method:'sendMessage',chat_id:chat.id,text:result.status==='Очікує оплати'?paymentMessage(result,details):`Замовлення ${result.id}: ${result.status}`,...(result.status==='Очікує оплати'?{reply_markup:{inline_keyboard:[[{text:'Я оплатив',callback_data:`buyer-paid:${result.id}:${result.version}`}],[{text:'Скасувати замовлення',callback_data:`cancel-request:${result.id}:${result.version}`}],[{text:'💬 Написати продавцю',callback_data:`ask:${result.id}`}]]}}:{})});
    }catch(e){if(/GOOGLE_|ORDER_|SHEET_|CATALOG_/.test(e.message)){console.error('ORDER_SAVE_FAILED');return reply(503,{error:'Order storage unavailable'})}return reply(200,{method:'sendMessage',chat_id:chat.id,text:e.message||'Перевірте замовлення.'})}
   }
   const input=(update.message.text||'').trim();
   if(input && !['/start','/help','/shop'].includes(input)){
    try{const rows=await readCatalog();return reply(200,{method:'sendMessage',chat_id:chat.id,text:catalogReply(rows,['📦 Наявність','/catalog'].includes(input)?'':input)})}
    catch(e){console.error('CATALOG_UNAVAILABLE',/^GOOGLE_|^SHEET_|^CATALOG_/.test(e.message)?e.message:'CONNECTION_FAILED');return reply(200,{method:'sendMessage',chat_id:chat.id,text:'Не вдалося перевірити актуальний склад. Спробуйте пізніше. Замовлення не створено.'})}
   }
   return reply(200,{method:'sendMessage',chat_id:chat.id,reply_markup:isOwner(update.message.from,config)?ownerKeyboard:buyerKeyboard,text:'Вітаємо у Філамент Вінниця! Натисніть «🛍 Відкрити магазин»: оберіть філамент, додайте до кошика та заповніть доставку.'});
  }catch{return reply(503,{error:'Processing unavailable'})}
 });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const server=createServer(),port=Number(process.env.PORT||10000);
 await orderStore.ensure();
 server.listen(port,'0.0.0.0');console.info('ORDER_STORAGE_OK');
 if(process.env.TELEGRAM_BOT_TOKEN){
  const api=telegramApi(process.env);
  try{
   const me=await api('getMe',{});if(me.username!=='FilamentVinnytsiaShopBot')throw Error('WRONG_BOT');
   await api('setMyCommands',{commands:[{command:'shop',description:'🛍 Відкрити магазин'},{command:'start',description:'Головне меню'}]}).catch(()=>console.error('COMMAND_MENU_SETUP_FAILED'));
   await api('setWebhook',{url:'https://filament-vinnytsia-telegram.onrender.com/telegram/webhook',secret_token:process.env.TELEGRAM_WEBHOOK_SECRET,allowed_updates:['message','callback_query'],max_connections:1,drop_pending_updates:false});
   const info=await api('getWebhookInfo',{});
   if(!info.allowed_updates?.includes('callback_query'))throw Error('WEBHOOK_NOT_VERIFIED');
   console.info(process.env.TELEGRAM_OWNER_ID?'TELEGRAM_OWNER_MENU_READY':'TELEGRAM_OWNER_ID_MISSING');
   const flush=()=>orderStore.flush((chat_id,text)=>api('sendMessage',{chat_id,text})).catch(()=>console.error('NOTIFICATION_PENDING'));
   await flush();setInterval(flush,60000).unref();
  }catch{console.error('TELEGRAM_SETUP_FAILED')}
 }else console.error('TELEGRAM_TOKEN_MISSING');
 readCatalog().then(rows=>console.info('GOOGLE_CATALOG_OK rows='+rows.length)).catch(()=>console.error('GOOGLE_CATALOG_CHECK_FAILED'));
 process.on('SIGTERM',()=>{server.close();setTimeout(()=>process.exit(0),25000).unref()});
}
