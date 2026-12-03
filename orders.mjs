import {sheetsRequest,readCatalog,validateOrder} from './sheets.mjs';
import {randomInt} from 'node:crypto';
export const STATUS={new:'Нове — очікує підтвердження',confirmed:'Очікує оплати',review:'Оплата на перевірці',paid:'До відправки',shipped:'Відправлено',cancelled:'Скасовано'};
const tab='Замовлення Telegram';
const headers=['ID','Дата UTC','Telegram ID','Username','Одержувач','Телефон','Доставка','Місто / відділення','Товари','Сума, грн','Статус','Коментар','Склад JSON','ТТН','Версія','Сповіщення JSON'];
const cell=v=>({userEnteredValue:typeof v==='number'?{numberValue:v}:{stringValue:String(v??'')}});
const write=(sheetId,row,col,values)=>({updateCells:{start:{sheetId,rowIndex:row,columnIndex:col},rows:[{values:values.map(cell)}],fields:'userEnteredValue'}});
export function createOrderStore(request=sheetsRequest,catalog=readCatalog){
 const values=async range=>(await request('/values/'+encodeURIComponent(range)+'?valueRenderOption=UNFORMATTED_VALUE')).values||[];
 const batch=requests=>request(':batchUpdate','POST',{requests});
 let queue=Promise.resolve();
 // Each commit touches its own lock sheet in the same atomic batch as the sale.
 const lockTitle='Telegram · блокування операції';
 const locked=fn=>{const job=queue.then(async()=>{
  const lockId=randomInt(100000000,2000000000);
  const marker='lease-v2';
  const stamp=()=>write(lockId,0,0,[new Date().toISOString(),marker]);
  const acquire=[{addSheet:{properties:{sheetId:lockId,title:lockTitle,hidden:true,gridProperties:{rowCount:1,columnCount:2}}}},stamp()];
  try{await batch(acquire)}catch{
   const previous=(await metadata()).find(s=>s.title===lockTitle);
   if(!previous)throw Error('ORDER_LOCK_UNAVAILABLE');
   const [time,kind]=(await values("'"+lockTitle+"'!A1:B1"))[0]||[];
   if(kind!==marker||!(Date.now()-Date.parse(time)>600000))throw Error('ORDER_LOCK_UNAVAILABLE');
   await batch([{deleteSheet:{sheetId:previous.sheetId}},...acquire]);
  }
  let uncertain=false;
  const commit=async requests=>{try{return await batch([stamp(),...requests])}catch(e){uncertain=true;throw e}};
  try{return await fn(commit)}finally{if(!uncertain)await batch([{deleteSheet:{sheetId:lockId}}]);}
 });queue=job.catch(()=>{});return job};
 async function metadata(){return (await request('?fields=sheets.properties')).sheets.map(s=>s.properties)}
 async function ensure(){
  const current=(await values("'"+tab+"'!A1:P1"))[0];
  if(headers.every((h,i)=>current?.[i]===h))return;
  return locked(async commit=>{
  const meta=await metadata(),sheet=meta.find(s=>s.title===tab);const requests=[];
  if(!sheet)throw Error('ORDER_SHEET_MISSING');
  const old=(await values("'"+tab+"'!A1:L1"))[0];
  if(!old||headers.slice(0,12).some((h,i)=>h!==old[i]))throw Error('ORDER_HEADER_CHANGED');
  if(sheet.gridProperties.columnCount<16)requests.push({updateSheetProperties:{properties:{sheetId:sheet.sheetId,gridProperties:{columnCount:16}},fields:'gridProperties.columnCount'}});
  requests.push(write(sheet.sheetId,0,12,headers.slice(12)));
  await commit(requests);
 });}
 const decode=(r,i)=>({id:r[0],row:i+1,chat:String(r[2]),username:r[3],customer:r[4],phone:r[5],delivery:r[6],address:r[7],description:r[8],total:Number(r[9]),status:r[10],note:r[11]||'',items:r[12]?JSON.parse(r[12]):null,ttn:r[13]||'',version:Number(r[14]||0),outbox:r[15]?JSON.parse(r[15]):[],raw:r});
 async function list(){return (await values("'"+tab+"'!A2:P10000")).map(decode).filter(x=>x.id)}
 async function get(id){const all=await list();const matches=all.filter(x=>x.id===id);if(matches.length!==1)throw Error('ORDER_NOT_UNIQUE');return matches[0]}
 async function salesGrid(limit){
  const sales=await values("'Продажи'!A5:S"+limit);
  const h=sales[0]||[];
  if(h[1]!=='№ заказа'||h[6]!=='Статус'||h[9]!=='№ ТТН'||h[10]!=='Платформа'||h[12]!=='Деньги получены ✓')throw Error('ORDER_SALES_HEADER_CHANGED');
  return sales;
 }
 function extendSales(sheetId,limit,count){
  const range=(startRowIndex,endRowIndex,startColumnIndex,endColumnIndex)=>({sheetId,startRowIndex,endRowIndex,startColumnIndex,endColumnIndex});
  const copy=(a,b,pasteType)=>({copyPaste:{source:range(limit+count,limit+count+1,a,b),destination:range(limit,limit+count,a,b),pasteType}});
  return [{insertDimension:{range:{sheetId,dimension:'ROWS',startIndex:limit,endIndex:limit+count},inheritFromBefore:true}},
   copy(0,19,'PASTE_FORMAT'),copy(0,19,'PASTE_DATA_VALIDATION'),...[[4,6],[11,12],[13,14],[16,19]].map(([a,b])=>copy(a,b,'PASTE_FORMULA'))];
 }
 function reserve(sheet,sales,id,items,order,limit){
  const buyer=[order.customer.trim()+' '+order.phone.trim(),order.delivery+' · '+order.address.trim(),order.note].filter(Boolean).join('\n');
  const used=sales.slice(1).map((r,i)=>({r,row:i+5})).filter(({r})=>r&&[0,1,2,3,4,6,7,8,9,10].some(i=>r[i]!=null&&r[i]!==''));
  const first=(used.at(-1)?.row??4)+1;
  const growth=first+items.length+30>limit?extendSales(sheet,limit,200):[];
  const number=1+Math.max(0,...used.map(({r})=>/^\d+$/.test(r[1])?Number(r[1]):0));
  return growth.concat(items.flatMap((item,i)=>[
   write(sheet,first+i,0,[Math.floor(Date.now()/86400000)+25569,number,item.name.replace(/\n/g,' · '),item.qty,item.price]),
   write(sheet,first+i,6,['Зарезервирован','Telegram: '+id,buyer]),
   write(sheet,first+i,10,['Telegram'])
  ]));
 }
 async function paymentDetails(payer){
  const rows=await values("'Реквізити Telegram'!A1:B8");
  const account=Object.fromEntries(rows);
  const iban=account.IBAN||'';
  if(!/^UA[0-9]{27}$/.test(iban)||BigInt(iban.slice(4)+'3010'+iban.slice(2,4))%97n!==1n||
     ['Отримувач','Код отримувача','Банк','ПДВ'].some(k=>!account[k]))throw Error('ORDER_PAYMENT_DETAILS_INVALID');
  const details=rows.filter(([label])=>label!=='Картка ФОП');
  if(payer!=='company'&&account['Картка ФОП'])details.unshift(['Картка ФОП',account['Картка ФОП']]);
  if(payer==='company'&&account['Картка ФОП'])details.push(['Картка ФОП monobank',account['Картка ФОП']]);
  return details.map(([label,value])=>label+': '+value).join('\n');
 }
 async function save(order,update,owner){return locked(async commit=>{
  const id='TG-'+update.update_id,all=await list(),old=all.find(x=>x.id===id||(order.receipt&&x.chat===String(update.message.chat.id)&&x.items?.[0]?.receipt===order.receipt));if(old)return old;
  if(all.length>=9900)throw Error('ORDER_STORAGE_FULL');
  const {items,total}=validateOrder(order,await catalog());
  const meta=await metadata(),sheet=meta.find(s=>s.title===tab);
  const salesSheet=meta.find(s=>s.title==="Продажи");
  const limit=(salesSheet.gridProperties?.rowCount||507)-1;
  const reservations=reserve(salesSheet.sheetId,await salesGrid(limit),id,items,order,limit);
  const row=Math.max(0,...all.map(x=>x.row))+1;
  const description=items.map(x=>x.name.replace(/\n/g,' ')+' × '+x.qty+' = '+x.price*x.qty+' грн').join('\n');
  const outbox=[].concat(owner||[]).map(chat=>({chat:String(chat),text:`Новий заказ ${id}, ${total} грн. Откройте /owner.`,key:'owner-new-'+chat}));
  const r=[id,new Date().toISOString(),String(update.message.chat.id),update.message.from?.username||'',order.customer.trim(),order.phone.trim(),order.delivery,order.address.trim(),description,total,STATUS.confirmed,String(order.note||'').slice(0,500),JSON.stringify(items.map(({id,name,price,qty},i)=>({id,name,price,qty,...(i===0&&/^[a-f0-9-]{36}$/.test(order.receipt)?{receipt:order.receipt}:{})}))), '',0,JSON.stringify(outbox)];
  await commit([...reservations,write(sheet.sheetId,row,0,r)]);return decode(r,row-1);
 });}
 async function transition(id,action,version,ttn='',reporter=null,owner=null){return locked(async commit=>{
  const order=await get(id);if(['report','buyerCancel'].includes(action)&&order.chat!==String(reporter))throw Error('ORDER_ACCESS_DENIED');
  if(order.version!==version)return {order,changed:false};
  if(action==='buyerCancel'){
   if(order.status!==STATUS.confirmed)return {order,changed:false};
   action='cancel';
  }
  const next=nextStatus(order.status,action);
  if(!next)return {order,changed:false};
  if(action==='ship'&&!/^[A-Za-z0-9 -]{5,40}$/.test(ttn))throw Error('Вкажіть коректну ТТН (5–40 символів).');
  const meta=await metadata(),os=meta.find(s=>s.title===tab),ss=meta.find(s=>s.title==='Продажи');
  const requests=[];
  if(action==='confirm'){
   const rows=await catalog();order.items=order.items||parseLegacy(order,rows);
   for(const item of order.items){const p=rows.find(p=>p.id===item.id&&p.name===item.name);if(!p||p.stock<item.qty)throw Error('Недостатньо товару: '+item.name);}
  }
  if(order.items && (action==='confirm'||[STATUS.confirmed,STATUS.review,STATUS.paid].includes(order.status))){
   if(!ss)throw Error('ORDER_SALES_MISSING');
   const limit=(ss.gridProperties?.rowCount||507)-1;
   const sales=await salesGrid(limit);
   const existing=sales.map((r,i)=>({r,row:i+4})).filter(x=>String(x.r[1])===id||x.r[7]==='Telegram: '+id);
   if(action==='confirm'){
    if(existing.length)throw Error('ORDER_SALES_CONFLICT');
    requests.push(...reserve(ss.sheetId,sales,id,order.items,order,limit));
   }else{
    if(existing.length!==order.items.length||order.items.some(item=>existing.filter(x=>x.r[2]===item.name.replace(/\n/g,' · ')&&Number(x.r[3])===item.qty&&x.r[6]==='Зарезервирован').length!==1))throw Error('ORDER_SALES_CHANGED_MANUALLY');
    if(action==='ship')for(const x of existing)requests.push(write(ss.sheetId,x.row,9,[ttn]));
    if(action==='ship'||action==='cancel')for(const x of existing)requests.push(write(ss.sheetId,x.row,6,[action==='ship'?'Отправлен':'Отменён']));
   }
  }
  const text=action==='report'?'Повідомлення отримано. Продавець перевірить надходження коштів.':action==='confirm'?`Замовлення ${id} підтверджено. Товар зарезервовано. Сума товарів: ${order.total} грн. Умови доставки та оплати погоджуються з продавцем. Не переказуйте кошти без узгоджених реквізитів.`:action==='pay'?`Продавець підтвердив оплату замовлення ${id}. Замовлення готується до відправки.`:action==='ship'?`Замовлення ${id} відправлено. ${order.delivery}. ТТН: ${ttn}\n\nДякуємо за покупку! Бажаємо вдалих друків і будемо раді вашому наступному замовленню.`:`Замовлення ${id} скасовано. Резерв звільнено. Якщо ви вже оплачували, зв’яжіться з продавцем щодо повернення.`;
  const outbox=[...order.outbox,{chat:order.chat,text,key:`${id}:${order.version+1}`}];
  if(action==='report')for(const chat of [].concat(owner||[]))outbox.push({chat:String(chat),text:`Покупатель сообщил об оплате. Проверьте поступление: /order ${id}`,key:id+'-review-'+chat});
  requests.push(write(os.sheetId,order.row,10,[next,order.note,order.items?JSON.stringify(order.items):'',ttn||order.ttn,order.version+1,JSON.stringify(outbox)]));
  await commit(requests);return {order:{...order,status:next,version:order.version+1,ttn:ttn||order.ttn,outbox},changed:true};
 });}
 async function flush(send){if(!(await list()).some(o=>o.outbox.length))return;return locked(async commit=>{
  const all=await list(),os=(await metadata()).find(s=>s.title===tab);
  for(const o of all){if(!o.outbox.length)continue;const pending=[];
   for(const m of o.outbox){try{await send(m.chat,m.text)}catch{pending.push(m)}}
   if(pending.length!==o.outbox.length)await commit([write(os.sheetId,o.row,15,[JSON.stringify(pending)])]);
  }
 });}
 return {ensure,list,get,save,transition,flush,paymentDetails};
}
export function nextStatus(status,action){
 if(action==='confirm'&&status===STATUS.new)return STATUS.confirmed;
 if(action==='report'&&status===STATUS.confirmed)return STATUS.review;
 if(action==='pay'&&[STATUS.confirmed,STATUS.review].includes(status))return STATUS.paid;
 if(action==='ship'&&status===STATUS.paid)return STATUS.shipped;
 if(action==='cancel'&&[STATUS.new,STATUS.confirmed,STATUS.review,STATUS.paid].includes(status))return STATUS.cancelled;
 return null;
}
export function parseLegacy(order,catalog){
 const items=order.description.split('\n').map(line=>{
  const m=line.match(/^(.*) × (\d+) = (\d+(?:\.\d+)?) грн$/);if(!m)throw Error('ORDER_LEGACY_INVALID');
  const matches=catalog.filter(p=>p.name.replace(/\n/g,' ')===m[1]);if(matches.length!==1)throw Error('ORDER_LEGACY_AMBIGUOUS');
  const qty=Number(m[2]),price=Number(m[3])/qty;if(!Number.isSafeInteger(qty)||qty<1||!Number.isFinite(price)||price<=0)throw Error('ORDER_LEGACY_INVALID');
  return {id:matches[0].id,name:matches[0].name,qty,price};
 });
 if(new Set(items.map(x=>x.id)).size!==items.length||Math.abs(items.reduce((a,x)=>a+x.qty*x.price,0)-order.total)>0.005)throw Error('ORDER_LEGACY_TOTAL');return items;
}
export const orderStore=createOrderStore();
