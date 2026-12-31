'use strict';
const {eventDay, eventDayWindow}=require('./business-day');
const TERMINAL=new Set(['CLOSED','CANCELLED','OUT_OF_STOCK','EXITED']);
const isPending=x=>String(x?.status||'').startsWith('PENDING');
// A closed order may still have a document, addition or cancellation review
// that requires attention. Keep such work on the desk regardless of age.
function hasOpenStoreWork(order){
 if(!TERMINAL.has(order.status))return true;
 if(['storeWeightCorrections','storeAdditionRequests','storeCancellationRequests','documentEdits'].some(key=>(order[key]||[]).some(isPending)))return true;
 if(isPending(order.pickupCancellation))return true;
 if(Object.values(order.transportStoreTrips||{}).some(trip=>trip&&trip.status!=='CLOSED'))return true;
 const runs=[...(Array.isArray(order.dispatches)?order.dispatches:[]),...(order.dispatch?[order.dispatch]:[])];
 if(runs.some(run=>!['CLOSED','SALES_FINALIZED'].includes(run.status)))return true;
 return false;
}
function storeOrderWhen(order){
 return TERMINAL.has(order.status)?(order.closedAt||order.cancelledAt||order.exitedAt||order.updatedAt||order.warehouseCompletedAt||order.createdAt):order.createdAt;
}
function storeOrderDay(order,activatedAt){
 return eventDay(storeOrderWhen(order),activatedAt);
}
function storeOrderScope(order,{today='',q='',from='',to='',all=false,activatedAt}={}){
 if(from||to){const day=storeOrderDay(order,activatedAt);return !!day&&(!from||day>=from)&&(!to||day<=to);}
 if(q||all)return true;
 // فقط مقایسه با روز کاری امروز: پیشگزارهٔ مرزی (مقایسهٔ رشتهای) بهجای
 // تجزیهٔ Date برای هر سفارش. hasOpenStoreWork مثل قبل کوتاه میبندد.
 if(hasOpenStoreWork(order))return true;
 const predicate=today?eventDayWindow(today,activatedAt):null;
 return predicate?predicate(storeOrderWhen(order)):storeOrderDay(order,activatedAt)===today;
}
module.exports={hasOpenStoreWork,storeOrderDay,storeOrderWhen,storeOrderScope};
