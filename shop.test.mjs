import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validateOrder} from './sheets.mjs';
import {createServer} from './server.mjs';
const rows=[{id:'a',name:'PLA',price:905,stock:1,incoming:18}];
const order={customer:'Test User',phone:'+380991234567',address:'Вінниця 1',delivery:'Нова пошта',items:[{id:'a',qty:1,price:905}]};
test('checkout validates live stock and server prices, excluding incoming goods',()=>{
 assert.equal(validateOrder(order,rows).total,905);
 for(const items of [[{id:'a',qty:2,price:905}],[{id:'a',qty:1,price:1}],[{id:'a',qty:-1,price:905}],[{id:'a',qty:1,price:905},{id:'a',qty:1,price:905}]])assert.throws(()=>validateOrder({...order,items},rows));
 assert.throws(()=>validateOrder({...order,phone:'bad'},rows));
});
test('old shop links redirect and Telegram never creates a new order',async()=>{
 const store={save(){throw Error('Legacy checkout must not be called')},paymentDetails(){throw Error('Payment details must not be read')}};
 const s=createServer({TELEGRAM_WEBHOOK_SECRET:'test',TELEGRAM_OWNER_ID:'43'},()=>{throw Error('No external network in tests')},store);
 await new Promise(r=>s.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+s.address().port;
 const post=async(message,id=1)=>await (await fetch(url+'/telegram/webhook',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':'test'},body:JSON.stringify({update_id:id,message})})).json();
 const buyer={chat:{id:42,type:'private'},from:{id:42}};
 try{
  for(const path of ['/','/shop','/shop/','/shop?from=telegram']){
   const redirect=await fetch(url+path,{redirect:'manual'});
   assert.equal(redirect.status,302);
   assert.equal(redirect.headers.get('location'),'https://filament24.com.ua/');
  }
  assert.equal((await fetch(url+'/api/orders',{method:'POST',body:'{}'})).status,404);
  assert.equal((await fetch(url+'/health')).status,200);
  const start=await post({...buyer,text:'/start'});
  assert.equal(start.reply_markup.inline_keyboard[0][0].url,'https://filament24.com.ua/');
  assert.equal(start.reply_markup.inline_keyboard[1][0].callback_data,'ask:general');
  const old=await post({...buyer,web_app_data:{data:JSON.stringify(order)}},2);
  assert.deepEqual(old,start);
  const support=await post({...buyer,text:'💬 Написати продавцю'},3);
  assert.equal(support.reply_markup.force_reply,true);
  const seller=await post({chat:{id:43,type:'private'},from:{id:43},text:'/start'},4);
  assert.equal(seller.reply_markup.keyboard[0][0].text,'Новые заказы');
 }finally{await new Promise(r=>s.close(r))}
});
