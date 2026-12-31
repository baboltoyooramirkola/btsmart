'use strict';
const round=n=>+Number(n||0).toFixed(3);
function customerName(order,customers){return order.orderType==='STORE'?require('./store-name').storeDisplayName(order.storeName||'فروشگاه',order.branchNo):(customers.get(order.customerId)?.name||'—');}
// Iteration and legacy fallbacks match the manager product-sales chart exactly.
function salesContributions(db,inRange,onInvoice,onLine){
 const orders=new Map(),itemsByOrder=new Map();
 for(const order of db.orders||[])if(!orders.has(order.id))orders.set(order.id,order);
 for(const item of db.orderItems||[]){if(!itemsByOrder.has(item.orderId))itemsByOrder.set(item.orderId,[]);itemsByOrder.get(item.orderId).push(item);}
 for(const pay of db.payments||[]){
  if(!inRange(pay.verifiedAt||pay.createdAt))continue;
  const order=orders.get(pay.orderId);if(!order||order.status==='CANCELLED')continue;
  onInvoice(pay,order);
  const items=itemsByOrder.get(order.id)||[];
  const add=(item,amount,kg)=>{if(item&&!(amount<=0&&kg<=0))onLine(pay,order,item,amount,kg);};
  if(order.orderType==='STORE'&&(pay.deliveryRun===1||pay.deliveryRun===2)){
   if(Array.isArray(pay.priceLines)&&pay.priceLines.length){for(const line of pay.priceLines)add(items.find(i=>i.id===line.itemId),Math.max(0,Number(line.amount||0)),Math.max(0,Number(line.deliveredKg||0)));}
   else{
    const run=pay.deliveryRun,sr=require('./store-runs'),dispatch=[...(Array.isArray(order.dispatches)?order.dispatches:[]),order.dispatch].find(d=>d&&d.run===run);
    for(const item of items){const line=(dispatch?.lines||[]).find(l=>l.itemId===item.id),weight=Number(dispatch?.shipmentWeights?.[item.id]??(run===1?sr.r1Kg(item):sr.r2Kg(item)));if(!(weight>0))continue;add(item,0,Math.max(0,weight-Number(line?.returnKg||0)-Number(line?.shortageKg||0)));}
   }
   continue;
  }
  const lines=new Map((order.dispatch?.lines||[]).map(l=>[l.itemId,l]));
  for(const item of items){
   if(item.itemStatus==='CANCELLED'||item.itemStatus==='OUT_OF_STOCK')continue;
   const gross=Number(item.finalAmount??Math.round(Number(item.deliveredKg||0)*Number(item.unitPrice||0)))||0,line=lines.get(item.id);
   const amount=pay.writeOffType==='GIFT'||pay.writeOffType==='CONSUMPTION'?0:Math.max(0,gross-Number(line?.returnAmount||0));
   const kg=Math.max(0,Number(item.deliveredKg||0)-Number(line?.returnKg||0)-Number(line?.shortageKg||0));add(item,amount,kg);
  }
 }
}
function orderDetails(db,{productId,from,to,dayOf,mode}){
 const customers=new Map((db.customers||[]).map(c=>[c.id,c])),selected=new Map(),result=new Map();
 for(const order of db.orders||[]){
  const when=mode==='incoming'?(order.activatedAt||order.createdAt):order.createdAt;
  if(mode==='incoming'?!require('./warehouse-incoming-today').enteredToday(order,db,from):order.status==='CANCELLED'||!when||dayOf(when)<from||dayOf(when)>to)continue;
  selected.set(order.id,{order,day:dayOf(when)});
 }
 for(const item of db.orderItems||[]){
  if(item.productId!==productId||item.itemStatus==='CANCELLED')continue;
  const entry=selected.get(item.orderId);if(!entry)continue;
  let row=result.get(item.orderId);
  if(!row){const o=entry.order;row={orderId:o.id,orderNo:o.orderNo||'',customerName:customerName(o,customers),orderType:o.orderType||'',day:entry.day,units:{}};result.set(o.id,row);}
  const unit=item.requestedUnit||'کیلوگرم';row.units[unit]=round((row.units[unit]||0)+Number(item.requestedQty||0));
 }
 const rows=[...result.values()].sort((a,b)=>b.day.localeCompare(a.day)||String(b.orderNo).localeCompare(String(a.orderNo)));
 const units={};for(const row of rows)for(const [unit,qty] of Object.entries(row.units))units[unit]=round((units[unit]||0)+qty);
 return {from,to,rows,units};
}
function salesDetails(db,{productId,from,to,dayOf}){
 const customers=new Map((db.customers||[]).map(c=>[c.id,c])),rows=new Map();
 const inRange=iso=>{if(!iso)return false;const day=dayOf(iso);return day>=from&&day<=to;};
 salesContributions(db,inRange,()=>{},(pay,order,item,amount,kg)=>{
  if(item.productId!==productId)return;
  let row=rows.get(pay);if(!row){row={orderId:order.id,orderNo:order.orderNo||'',customerName:customerName(order,customers),invoiceNumber:pay.invoiceNumber||'',run:pay.deliveryRun||null,legacyWithoutPriceLines:order.orderType==='STORE'&&(pay.deliveryRun===1||pay.deliveryRun===2)&&!(Array.isArray(pay.priceLines)&&pay.priceLines.length),day:dayOf(pay.verifiedAt||pay.createdAt),amount:0,kg:0};rows.set(pay,row);}
  row.amount+=amount;row.kg=round(row.kg+kg);
 });
 const result=[...rows.values()].sort((a,b)=>b.day.localeCompare(a.day)||String(b.orderNo).localeCompare(String(a.orderNo)));
 return {from,to,rows:result,totalAmount:result.reduce((sum,r)=>sum+r.amount,0),totalKg:round(result.reduce((sum,r)=>sum+r.kg,0))};
}
module.exports={salesContributions,orderDetails,salesDetails};
