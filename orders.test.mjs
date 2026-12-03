import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createOrderStore,STATUS,parseLegacy} from './orders.mjs';
import {ownerUpdate} from './telegram.mjs';
function fixture(){
 const orderHeaders=['ID','Дата UTC','Telegram ID','Username','Одержувач','Телефон','Доставка','Місто / відділення','Товари','Сума, грн','Статус','Коментар'];
 const tables=new Map([[1,{sheetId:1,title:'Замовлення Telegram',gridProperties:{columnCount:16},rows:[orderHeaders]}],[2,{sheetId:2,title:'Продажи',rows:[[],[],[],[],['Дата','№ заказа','Филамент / цвет / катушка','Количество, шт.','Цена за 1 шт., грн','Общая сумма позиции, грн (авто)','Статус','Комментарий','Покупатель','№ ТТН','Платформа','Итого заказ, грн (авто)','Деньги получены ✓']]}]]);
 let fail=false;
 const request=async(path,method,body)=>{
  if(path.startsWith('?'))return {sheets:[...tables.values()].map(({rows,...properties})=>({properties}))};
  if(path.startsWith('/values/')){const range=decodeURIComponent(path.slice(8).split('?')[0]);const [,name,a,b]=range.match(/^'(.+)'!([A-Z]+\d+):([A-Z]+\d+)$/);const sheet=[...tables.values()].find(s=>s.title===name);const col=x=>[...x.match(/^[A-Z]+/)[0]].reduce((s,c)=>s*26+c.charCodeAt(0)-64,0)-1;const start=Number(a.match(/\d+/)[0])-1,end=Number(b.match(/\d+/)[0]);return {values:sheet.rows.slice(start,end).map(r=>(r||[]).slice(col(a),col(b)+1))};}
  if(path===':batchUpdate'){
   if(fail&&body.requests.some(r=>r.updateCells?.start.sheetId===1)){fail=false;throw Error('NETWORK_TIMEOUT')}
   for(const r of body.requests){if(r.addSheet){if([...tables.values()].some(s=>s.title===r.addSheet.properties.title))throw Error('LOCKED');tables.set(r.addSheet.properties.sheetId,{...r.addSheet.properties,rows:[]})}if(r.deleteSheet)tables.delete(r.deleteSheet.sheetId);if(r.updateSheetProperties)Object.assign(tables.get(r.updateSheetProperties.properties.sheetId),r.updateSheetProperties.properties);if(r.updateCells){const {start,rows}=r.updateCells,s=tables.get(start.sheetId);s.rows[start.rowIndex]??=[];rows[0].values.forEach((c,i)=>s.rows[start.rowIndex][start.columnIndex+i]=Object.values(c.userEnteredValue)[0])}}
   return {};
  }throw Error('Unexpected '+path);
 };
 const catalog=async()=>[{id:'a',name:'PETG\nBlack / Refill',price:795,stock:2-tables.get(2).rows.filter(r=>['Зарезервирован','Отправлен'].includes(r?.[6])).reduce((n,r)=>n+Number(r[3]),0)}];
 const store=createOrderStore(request,catalog);
 return {store,tables,request,catalog,fail:()=>{fail=true}};
}
const input={customer:'Test User',phone:'+380991234567',delivery:'Нова пошта',address:'Вінниця 1',items:[{id:'a',qty:1,price:795}]};
const update=id=>({update_id:id,message:{chat:{id:123},from:{username:'test'}}});
test('duplicate order, confirm, restart, pay, ship and stale buttons never double reserve or deduct',async()=>{
 const f=fixture();await f.store.ensure();const o=await f.store.save(input,update(7),'9');assert.equal(o.total,795);
 await f.store.save(input,update(7),'9');assert.equal((await f.store.list()).length,1);
 await Promise.all([f.store.transition(o.id,'confirm',0),f.store.transition(o.id,'confirm',0)]);
 assert.equal((await f.catalog())[0].stock,1);assert.equal(f.tables.get(2).rows.filter(r=>r?.[1]===1).length,1);
 const restarted=createOrderStore(f.request,f.catalog);assert.equal((await restarted.get(o.id)).status,STATUS.confirmed);
 await restarted.transition(o.id,'pay',0);assert.equal((await f.catalog())[0].stock,1);
 await restarted.transition(o.id,'ship',1,'20400000000123');assert.equal((await f.catalog())[0].stock,1);
 await restarted.transition(o.id,'ship',1,'20400000000123');assert.equal((await f.catalog())[0].stock,1);
 assert.equal((await restarted.get(o.id)).status,STATUS.shipped);
 assert.equal((await restarted.transition(o.id,'cancel',3)).changed,false);
});
test('cancel releases only own reservation; shortage cannot reserve',async()=>{
 const f=fixture();await f.store.save({...input,items:[{id:'a',qty:2,price:795}]},update(8));await assert.rejects(f.store.save(input,update(9)));
 await f.store.transition('TG-8','cancel',0);assert.equal((await f.catalog())[0].stock,2);await f.store.save(input,update(9));assert.equal((await f.catalog())[0].stock,1);
});
test('notification failure is persisted, retried after restart and successful sends are removed',async()=>{
 const f=fixture();await f.store.save(input,update(10),'9');await f.store.flush(async()=>{throw Error('offline')});assert.equal((await f.store.get('TG-10')).outbox.length,1);
 const restarted=createOrderStore(f.request,f.catalog);let sends=0;await restarted.flush(async()=>{sends++});await restarted.flush(async()=>{sends++});assert.equal(sends,1);
});
test('ambiguous write leaves lock to prevent unsafe replay, concurrent store cannot enter',async()=>{
 const f=fixture();f.fail();await assert.rejects(f.store.save(input,update(11)));assert([...f.tables.values()].some(x=>x.title==='Telegram · блокування операції'));await assert.rejects(createOrderStore(f.request,f.catalog).save(input,update(12)),/LOCK/);
});
test('legacy orders map exact product names and totals; ambiguity fails closed',()=>{
 const o={description:'PETG Black / Refill × 2 = 1590 грн',total:1590},cat=[{id:'a',name:'PETG\nBlack / Refill'}];assert.equal(parseLegacy(o,cat)[0].qty,2);assert.throws(()=>parseLegacy(o,[...cat,...cat]));assert.throws(()=>parseLegacy({...o,total:1},cat));
});
test('forged owner callback and group chat cannot read or mutate orders',async()=>{
 const config={TELEGRAM_OWNER_ID:'9',TELEGRAM_BOT_TOKEN:'test'},store=new Proxy({},{get(){throw Error('Unauthorized storage access')}});const api=async()=>{};
 await ownerUpdate({callback_query:{id:'1',from:{id:8},message:{chat:{id:9,type:'private'}},data:'o:confirm:TG-7:0'}},config,store,api);
 await ownerUpdate({message:{from:{id:9},chat:{id:9,type:'group'},text:'/owner'}},config,store,api);
 const menu=await ownerUpdate({message:{from:{id:9},chat:{id:9,type:'private'},text:'/owner'}},config,{},api);assert.equal(menu.reply_markup.keyboard[0][0].text,'Новые заказы');
});
test('buyer report requires matching chat and keeps stock reserved until seller decides',async()=>{
 const f=fixture(),o=await f.store.save(input,update(22));
 await assert.rejects(f.store.transition(o.id,'report',0,'',999,'9'),/ACCESS_DENIED/);
 await f.store.transition(o.id,'report',0,'',123,'9');
 assert.equal((await f.store.get(o.id)).status,STATUS.review);
 assert.equal((await f.store.transition(o.id,'report',0,'',123,'9')).changed,false);
 assert.equal((await f.catalog())[0].stock,1);
 await f.store.transition(o.id,'cancel',1);
 assert.equal((await f.catalog())[0].stock,2);
});
