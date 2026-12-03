import {STATUS} from './orders.mjs';
export function telegramApi(config,forward=fetch){return async(method,data)=>{
 if(!config.TELEGRAM_BOT_TOKEN)throw Error('TELEGRAM_TOKEN_MISSING');
 const r=await forward(`https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}/${method}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),signal:AbortSignal.timeout(12000)});
 const result=await r.json();if(!r.ok||!result.ok)throw Error('TELEGRAM_API_FAILED');return result.result;
};}
export const sellerIds=config=>[...new Set([config.TELEGRAM_OWNER_ID,config.TELEGRAM_PARTNER_ID].filter(id=>/^\d+$/.test(id)))];
export const isOwner=(user,config)=>Number.isSafeInteger(user?.id)&&sellerIds(config).includes(String(user.id));
export const buyerKeyboard={keyboard:[[{text:'🛍 Відкрити магазин',web_app:{url:'https://filament-vinnytsia-telegram.onrender.com/shop'}}],[{text:'💬 Написати продавцю'}]],resize_keyboard:true,is_persistent:true,one_time_keyboard:false};
export const ownerKeyboard={keyboard:[[{text:'Новые заказы'},{text:'Ожидают оплаты'},{text:'К отправке'}],[{text:'Проверить оплату'},{text:'Все заказы'},{text:'Повторить уведомления'}],[{text:'🛍 Відкрити магазин',web_app:{url:'https://filament-vinnytsia-telegram.onrender.com/shop'}}]],resize_keyboard:true,is_persistent:true};
export function card(o){
 const buttons=[],add=(label,action)=>buttons.push({text:label,callback_data:`o:${action}:${o.id}:${o.version}`});
 if(o.status===STATUS.new)add('Подтвердить','confirm');
 if([STATUS.confirmed,STATUS.review].includes(o.status))add('Оплата получена','pay');
 if(o.status===STATUS.paid)add('Отправлено','ship');
 if([STATUS.new,STATUS.confirmed,STATUS.review,STATUS.paid].includes(o.status))add('Отменить','cancel');
 return {text:`${o.id} · ${o.status}\n\n${o.description}\n\nСумма товаров: ${o.total} грн\nПолучатель: ${o.customer}\nТелефон: ${o.phone}\n${o.delivery}: ${o.address}\nКомментарий: ${o.note||'—'}${o.ttn?'\nТТН: '+o.ttn:''}`,reply_markup:{inline_keyboard:buttons.length?[buttons]:[]}};
}
export async function ownerUpdate(update,config,store,api){
 const cb=update.callback_query,m=update.message,user=cb?.from||m?.from,chat=cb?.message?.chat||m?.chat;
 const input=(m?.text||'').trim();
 if(chat?.type==='private'&&chat.id===user?.id){
  const button='💬 Написати продавцю';
  const ask=cb?.data?.match(/^ask:(TG-\d+)$/);
  const prompt='Напишіть запитання продавцю';
  const replyText=m?.reply_to_message?.from?.is_bot?m.reply_to_message.text||'':'';
  if(input===button||ask||cb?.data==='ask:general'){
   if(cb)await api('answerCallbackQuery',{callback_query_id:cb.id});
   return {method:'sendMessage',chat_id:chat.id,text:prompt+(ask?' · '+ask[1]:''),reply_markup:{force_reply:true,input_field_placeholder:'Ваше запитання'}};
  }
  const question=replyText.match(/^Напишіть запитання продавцю(?: · (TG-\d+))?$/);
  const recipient=replyText.match(/^Запитання покупця · ID (\d+)\n/);
  if(question||recipient&&isOwner(user,config)){
   if(!input||input.length>3200)return {method:'sendMessage',chat_id:chat.id,text:'Надішліть текст до 3200 символів у відповідь на повідомлення.'};
   if(question){
    let context='';
    if(question[1]){
     const order=await store.get(question[1]);
     if(order.chat!==String(chat.id))return {ok:true};
     context='\nЗамовлення '+order.id+' · '+order.customer;
    }
    const name=[user.first_name,user.last_name,user.username?'@'+user.username:''].filter(Boolean).join(' ');
    const deliveries=await Promise.allSettled(sellerIds(config).map(chat_id=>api('sendMessage',{chat_id,text:'Запитання покупця · ID '+chat.id+'\n'+name+context+'\n\n'+input,reply_markup:{force_reply:true,input_field_placeholder:'Відповідь покупцю'}})));
    if(!deliveries.some(result=>result.status==='fulfilled'))throw Error('TELEGRAM_DELIVERY_FAILED');
   }else{
    await api('sendMessage',{chat_id:recipient[1],text:'Відповідь продавця:\n\n'+input,reply_markup:{inline_keyboard:[[{text:button,callback_data:'ask:general'}]]}});
   }
   return {method:'sendMessage',chat_id:chat.id,text:question?'Запитання надіслано продавцю.':'Відповідь надіслано покупцю.'};
  }
 }
 const cancel=cb?.data?.match(/^cancel-(request|yes):(TG-\d+):(\d+)$/);
 if(cancel&&chat?.type==='private'&&chat.id===user.id){
  const [,step,id,version]=cancel,order=await store.get(id);
  if(order.chat!==String(user.id))return {ok:true};
  await api('answerCallbackQuery',{callback_query_id:cb.id});
  const contact={text:'💬 Написати продавцю',callback_data:'ask:'+id};
  if(order.status!==STATUS.confirmed||order.version!==Number(version))return {method:'sendMessage',chat_id:chat.id,text:'Статус: '+order.status+'. Якщо потрібна допомога, напишіть продавцю.',reply_markup:{inline_keyboard:[[contact]]}};
  if(step==='request')return {method:'sendMessage',chat_id:chat.id,text:'Скасувати '+id+' і звільнити резерв? Якщо ви вже переказали кошти, напишіть продавцю.',reply_markup:{inline_keyboard:[[{text:'Так, скасувати неоплачене замовлення',callback_data:'cancel-yes:'+id+':'+version}],[contact]]}};
  const result=await store.transition(id,'buyerCancel',Number(version),'',user.id);
  if(result.changed)await store.flush((chat_id,text)=>api('sendMessage',{chat_id,text,reply_markup:sellerIds(config).includes(String(chat_id))?ownerKeyboard:buyerKeyboard}));
  return {method:'sendMessage',chat_id:chat.id,text:'Статус: '+result.order.status,reply_markup:isOwner(user,config)?ownerKeyboard:buyerKeyboard};
 }
 const report=cb?.data?.match(/^buyer-paid:(TG-\d+):(\d+)$/);
 if(report){
  if(chat?.type!=='private'||chat.id!==user.id)return {ok:true};
  const result=await store.transition(report[1],'report',Number(report[2]),'',user.id,sellerIds(config));
  await api('answerCallbackQuery',{callback_query_id:cb.id,text:result.changed?'Передано на перевірку':'Статус: '+result.order.status});
  if(result.changed)await store.flush((chat_id,text)=>api('sendMessage',{chat_id,text,reply_markup:sellerIds(config).includes(String(chat_id))?ownerKeyboard:buyerKeyboard}));
  return {ok:true};
 }
 const shipment=m?.reply_to_message?.from?.is_bot&&m.reply_to_message.text?.match(/^Введите номер ТТН для заказа (TG-\d+) · (\d+)$/);
 const relevant=shipment||cb||['/owner','Новые заказы','Ожидают оплаты','К отправке','Проверить оплату','Все заказы','Повторить уведомления'].includes(input)||input.startsWith('/ship')||input.startsWith('/order ');
 if(!relevant)return null;
 if(!isOwner(user,config)||chat?.type!=='private'||chat.id!==user.id){
  if(cb)await api('answerCallbackQuery',{callback_query_id:cb.id,text:'Нет доступа'});
  return {ok:true};
 }
 if(!config.TELEGRAM_BOT_TOKEN)return {method:'sendMessage',chat_id:chat.id,text:'Меню подготовлено, но TELEGRAM_BOT_TOKEN ещё не настроен на Render.'};
 const sendCard=async o=>{const c=card(o);for(let start=0;start<c.text.length;start+=3500)await api('sendMessage',{chat_id:chat.id,text:c.text.slice(start,start+3500),...(start+3500>=c.text.length?{reply_markup:c.reply_markup}:{})})};
 const flush=()=>store.flush((chat_id,text)=>api('sendMessage',{chat_id,text,reply_markup:sellerIds(config).includes(String(chat_id))?ownerKeyboard:buyerKeyboard}));
 const prompt=(id,v)=>({method:'sendMessage',chat_id:chat.id,text:'Введите номер ТТН для заказа '+id+' · '+v,reply_markup:{force_reply:true,input_field_placeholder:'Номер ТТН'}});
 if(shipment){
  if(!/^[A-Za-z0-9 -]{5,40}$/.test(input)||!/[0-9]/.test(input))return prompt(shipment[1],shipment[2]);
  const result=await store.transition(shipment[1],'ship',Number(shipment[2]),input);
  await sendCard(result.order);await flush();return {ok:true};
 }
 if(cb){
  await api('answerCallbackQuery',{callback_query_id:cb.id});
  const match=cb.data?.match(/^o:(confirm|pay|ship|cancel):(TG-\d+):(\d+)$/);if(!match)return {ok:true};
  const [,action,id,v]=match;
  if(action==='ship')return prompt(id,v);
  const result=await store.transition(id,action,Number(v));await sendCard(result.order);await flush();return {ok:true};
 }
 if(input.startsWith('/order ')){const id=input.slice(7).trim();if(/^TG-\d+$/.test(id))await sendCard(await store.get(id));return {ok:true};}
 if(input.startsWith('/ship')){
  const match=input.match(/^\/ship (TG-\d+) (\d+) ([A-Za-z0-9 -]{5,40})$/);
  if(!match)return {method:'sendMessage',chat_id:chat.id,text:'Нажмите «Отправить / указать ТТН» в карточке заказа и скопируйте команду.'};
  const result=await store.transition(match[1],'ship',Number(match[2]),match[3]);await sendCard(result.order);await flush();return {ok:true};
 }
 if(input==='Повторить уведомления'){await flush();return {method:'sendMessage',chat_id:chat.id,text:'Повторная отправка выполнена. Недоставленные сообщения остаются в очереди таблицы.'};}
 if(input!=='/owner'){
  const filter={'Новые заказы':STATUS.new,'Ожидают оплаты':STATUS.confirmed,'Проверить оплату':STATUS.review,'К отправке':STATUS.paid}[input];
  const orders=(await store.list()).filter(o=>!filter||o.status===filter).reverse();
  for(const o of orders.slice(0,15))await sendCard(o);
  return {method:'sendMessage',chat_id:chat.id,reply_markup:ownerKeyboard,text:orders.length?`Показано ${Math.min(15,orders.length)} из ${orders.length}. Для любого заказа из таблицы: /order TG-НОМЕР`:'Заказов в этом разделе нет.'};
 }
 return {method:'sendMessage',chat_id:chat.id,text:'Меню владельца. Подтверждение резервирует товар. Оплату отмечайте только после проверки поступления денег.',reply_markup:ownerKeyboard};
}
