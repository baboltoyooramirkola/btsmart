'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {productOrders,validRange}=require('../lib/warehouse-product-orders');
const dayOf=s=>s.slice(0,10);
test('product drill-down groups lines by order and matches both dashboard status rules',()=>{
 const db={customers:[{id:'c',name:'نام <مشتری>'}],orders:[{id:'a',orderNo:'100',orderType:'ONSITE',customerId:'c',warehouseCompletedAt:'2026-01-10T12:00:00Z'},{id:'b',orderNo:'200',orderType:'STORE',storeName:'شعبه',branchNo:1,warehouseCompletedAt:'2026-01-10T12:00:00Z'},{id:'c',warehouseCompletedAt:'2026-01-09T12:00:00Z'},{id:'d'}],orderItems:[{orderId:'a',productId:'p',warehouseStatus:'DELIVERED',deliveredKg:1.125},{orderId:'a',productId:'p',warehouseStatus:'DELIVERED',deliveredKg:2.5},{orderId:'a',productId:'p',warehouseStatus:'OUT_OF_STOCK',deliveredKg:25},{orderId:'b',productId:'p',itemStatus:'DELIVERED',deliveredKg:3},{orderId:'b',productId:'q',warehouseStatus:'DELIVERED',deliveredKg:50},{orderId:'c',productId:'p',warehouseStatus:'DELIVERED',deliveredKg:100},{orderId:'d',productId:'p',warehouseStatus:'DELIVERED',deliveredKg:100},{orderId:'b',productId:'p',itemStatus:'PENDING',deliveredKg:2}]};
 const opts={productId:'p',from:'2026-01-10',to:'2026-01-10',dayOf};
 const today=productOrders(db,{...opts,mode:'today'}),manager=productOrders(db,{...opts,mode:'manager'});
 assert.equal(today.totalKg,6.625);assert.equal(today.rows.length,2);assert.deepEqual(today.rows.find(x=>x.orderId==='a'),{orderId:'a',orderNo:'100',customerName:'نام <مشتری>',orderType:'ONSITE',day:'2026-01-10',deliveredKg:3.625,outOfStock:1});assert.match(today.rows.find(x=>x.orderId==='b').customerName,/شعبه/);assert.equal(manager.totalKg,8.625);
});
test('detail range validates dates and is limited to 90 days inclusive',()=>{assert(validRange('2026-01-01','2026-03-31'));assert(!validRange('2026-01-01','2026-04-01'));assert(!validRange('2026-02-30','2026-03-01'));assert(!validRange('2026-03-01','2026-02-01'));});
