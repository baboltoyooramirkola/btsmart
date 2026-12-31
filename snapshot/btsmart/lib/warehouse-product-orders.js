'use strict';
// Drill-down uses the same current item values and completion date as the
// corresponding dashboard, including its legacy status rules.
function productOrders(db,{productId,from,to,dayOf,mode}){
 const selected=new Map(),customers=new Map((db.customers||[]).map(c=>[c.id,c]));
 for(const o of db.orders||[]){
  if(!o.warehouseCompletedAt)continue;
  const day=dayOf(o.warehouseCompletedAt);
  if(day>=from&&day<=to)selected.set(o.id,{order:o,day});
 }
 const rows=new Map(),round=n=>+Number(n||0).toFixed(3);
 for(const item of db.orderItems||[]){
  if(item.productId!==productId)continue;
  const entry=selected.get(item.orderId);if(!entry)continue;
  const status=item.warehouseStatus||item.itemStatus,oos=status==='OUT_OF_STOCK';
  const kg=Number(item.deliveredKg||0);
  if(mode==='today'?!['DELIVERED','OUT_OF_STOCK'].includes(status):!oos&&!(kg>0))continue;
  let row=rows.get(item.orderId);
  if(!row){
   const o=entry.order,c=customers.get(o.customerId);
   row={orderId:o.id,orderNo:o.orderNo||'',customerName:o.orderType==='STORE'?require('./store-name').storeDisplayName(o.storeName||'فروشگاه',o.branchNo):(c?.name||'—'),orderType:o.orderType||'',day:entry.day,deliveredKg:0,outOfStock:0};
   rows.set(item.orderId,row);
  }
  if(oos)row.outOfStock++;else row.deliveredKg=round(row.deliveredKg+kg);
 }
 const result=[...rows.values()].sort((a,b)=>b.day.localeCompare(a.day)||String(b.orderNo).localeCompare(String(a.orderNo)));
 return {from,to,rows:result,totalKg:round(result.reduce((sum,row)=>sum+row.deliveredKg,0))};
}
function validRange(from,to){
 const parse=s=>{if(!/^\d{4}-\d{2}-\d{2}$/.test(s))return NaN;const n=Date.parse(s+'T00:00:00Z');return Number.isFinite(n)&&new Date(n).toISOString().slice(0,10)===s?n:NaN;};
 const a=parse(from),b=parse(to);return Number.isFinite(a)&&Number.isFinite(b)&&b>=a&&b-a<=89*86400000;
}
module.exports={productOrders,validRange};
