'use strict';
// Read-only references to current data; never change signed historical details
// or claim that today's product name was recorded at the time of the event.
// index (اختیاری): نگاشت id→row برای هر جدول؛ جستجوی O(1) بهجای پیمایش کامل.
// ids یکتا هستند، بنابراین نتیجه دقیقاً برابر find() قدیمی (اولین تطابق) است.
function auditContext(db, entry, index){
 const details=entry.details||{};
 const itemId=entry.entityType==='order_item'?entry.entityId:details.itemId;
 const lookup=(key,id)=>index&&index[key]?(index[key].get(id)??null):(db[key]||[]).find(row=>row.id===id);
 const item=lookup('orderItems',itemId);
 const orderId=entry.entityType==='order'?entry.entityId:(details.orderId||item?.orderId);
 const order=lookup('orders',orderId);
 const productId=entry.entityType==='product'?entry.entityId:(details.productId||item?.productId);
 const product=lookup('products',productId);
 return {orderNo:order?.orderNo||null,productName:product?.name||null};
}
module.exports={auditContext};
