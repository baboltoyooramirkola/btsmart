#!/usr/bin/env node
'use strict';
// بنچمارک مسیرهای واقعی HTTP روی دادهٔ مصنوعی — سرور واقعی روی پورت تصادفی
// با پایگاه دادهٔ موقت اجرا میشود و هیچ داده یا سرور واقعی را هدف نمیگیرد.
// استفاده: node scripts/benchmark-route-paths.js [ordersScale]
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const scale = Math.max(100, Number(process.argv[2]) || 2500);
const PORT = 4700 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-route-bench-'));
const root = path.join(__dirname, '..');
const ADMIN_PASS = 'Ta1!' + crypto.randomBytes(6).toString('hex');
const USER_PASS = 'Tc3!' + crypto.randomBytes(6).toString('hex');

function log(msg) { process.stdout.write(msg + '\n'); }

const prep = `
require('${root.replace(/\\/g, '\\\\')}/tests/helpers/install-catalog-fixture.js');
const store=require('${root.replace(/\\/g, '\\\\')}/lib/store');
const crypto=require('node:crypto');
const db=store.init();
const N=${scale};
const now=Date.now(), iso=new Date(now).toISOString();
const pad=n=>String(n).padStart(2,'0');
let seq=0;
const customers=[]; for(let i=0;i<40;i++){customers.push({id:'cu'+i,code:'000'+i,name:'مشتری تستی '+i,phone:'0912111'+pad(i).padStart(4,'0'),createdAt:iso});}
db.customers.push(...customers);
const branchNos=['1','2'];
let storeCount=0,remoteCount=0,completedCount=0,pickupCount=0,customerExitCount=0;
const visits=[]; const orders=[]; const items=[]; const payments=[]; const audit=[];
const vid=()=> 'v'+(visits.length+1);
// مراجعهها
for(let i=0;i<Math.round(N*0.5);i++){
  const dayOffset=i%14;
  const created=new Date(now-dayOffset*86400000-(i%10)*3600000).toISOString();
  const pool=['WAITING_SALES','ORDERED','PICKUP_PRESENT','CANCELLED_EXIT_PENDING','EXITED','CANCELLED'];
  const status=i%5===0?pool[i%pool.length]:['WAITING_SALES','WAITING_SALES','ORDERED','EXITED','CANCELLED_EXIT_PENDING','PICKUP_PRESENT'][i%6];
  visits.push({id:vid(),plate:'12ب345'+(i%10),name:'مشتری تستی '+(i%40),phone:'0912111'+pad(i%40).padStart(4,'0'),customerId:customers[i%40].id,status,createdAt:created,noVehicle:true,district:'منطقه '+(i%5)});
}
db.visits.push(...visits);
const visitByStatus=status=>visits.filter(v=>v.status===status);
// سفارشهای فروشگاهی
const storeTotal=Math.round(N*0.48);
for(let i=0;i<storeTotal;i++){
  const created=new Date(now-(i%14)*86400000-(i%10)*3600000).toISOString();
  const closed=i%5===0||i%5===3;
  const o={id:'so'+i,orderNo:'S'+pad(1)+'-'+String(10000+i),customerId:null,orderType:'STORE',storeName:'فروشگاه تستی '+(i%7),branchNo:branchNos[i%2],storeId:'u-store',status:closed?'CLOSED':'STORE_PENDING_SALES',storeOrderKind:i%3===0?'PARTIAL':'BULK',createdAt:created,updatedAt:closed?created:undefined,closedAt:closed?created:undefined};
  if(closed)o.closedAt=created;
  orders.push(o);
  items.push({id:'si'+i,orderId:o.id,productId:'p0'+(1+i%9),requestedQty:1,requestedUnit:'کیلوگرم',itemStatus:'PENDING'});
}
// سفارشهای حمل
const remoteTotal=Math.round(N*0.52);
for(let i=0;i<remoteTotal;i++){
  const created=new Date(now-(i%14)*86400000-(i%10)*3600000).toISOString();
  const c=customers[i%40];
  const bucket=i%8;
  const o={id:'ro'+i,orderNo:String(10000+i),customerId:c.id,orderType:'REMOTE',status:null,deliveryMode:i%4===0?'PICKUP':'ADDRESS',createdAt:created,scheduledAt:created,deliveryDate:created.slice(0,10),items:undefined};
  if(bucket<=1){o.status='SETTLED';payments.push({id:'py'+i,orderId:o.id,invoiceNumber:'INV'+i,totalAmount:1000+i,createdAt:created});}
  else if(bucket===2){o.status='WAREHOUSE_PREPARING';}
  else if(bucket===3){o.status='WAREHOUSE_PENDING';}
  else if(bucket<=6){o.status='EXITED';o.warehouseCompletedAt=created;o.warehouseCompletedBy='u-wh';payments.push({id:'py'+i,orderId:o.id,invoiceNumber:'INV'+i,totalAmount:1000+i,createdAt:created});}
  else {o.status='SETTLEMENT_PENDING';}
  orders.push(o);
  const n=1+(i%2);
  for(let k=0;k<n;k++)items.push({id:'ri'+i+'_'+k,orderId:o.id,productId:'p0'+(1+(i+k)%9),requestedQty:1,requestedUnit:'کیلوگرم',itemStatus:bucket<=6?'DELIVERED':'PENDING',warehouseStatus:bucket<=6?'DELIVERED':undefined,deliveredKg:bucket<=6?1:null});
  if(bucket<=6)audit.push({id:'aw'+(seq++),seq:seq,action:'WAREHOUSE_FINALIZE',entityType:'order',entityId:o.id,userId:'u-wh',username:'wh1',createdAt:created});
}
// سفارشهای تحویل حضوری (PICKUP) با مراجعهٔ متصل
const pickupOrders=[];
for(const v of visitByStatus('PICKUP_PRESENT')){
  const created=v.createdAt;
  const o={id:'po'+pickupCount,orderNo:String(20000+pickupCount),customerId:v.customerId,orderType:'REMOTE',deliveryMode:'PICKUP',status:'SETTLED',createdAt:created,visitId:v.id,scheduledAt:created};
  v.orderId=o.id;orders.push(o);pickupOrders.push(o);pickupCount++;
  items.push({id:'pi'+pickupCount,orderId:o.id,productId:'p01',requestedQty:1,requestedUnit:'کیلوگرم',itemStatus:'PENDING'});
}
db.orders.push(...orders);
db.orderItems.push(...items);
db.payments.push(...payments);
// خروج مشتری در انتظار نگهبانی
for(const o of orders.slice(0,30)){
  if(o.orderType!=='REMOTE'||o.deliveryMode==='PICKUP')continue;
  const v={id:vid(),plate:'',name:'مشتری تستی',phone:'09121110000',customerId:o.customerId,status:'ORDERED',orderId:o.id,createdAt:iso,noVehicle:true};
  db.visits.push(v);
  o.customerExit={status:'PENDING',visitId:v.id,version:1};
  o.status='SETTLED';
  customerExitCount++;
}
// حسابرسی
for(let i=0;i<orders.length;i++){
  const o=orders[i];
  audit.push({id:'aa'+(seq++),seq:seq,action:'ORDER_CREATED',entityType:'order',entityId:o.id,userId:'u1',username:'admin',createdAt:o.createdAt});
}
for(let i=0;i<200;i++){
  const o=orders[(i*7)%orders.length];
  audit.push({id:'ar'+(seq++),seq:seq,action:'RETURN_TO_SALES',entityType:'order',entityId:o.id,userId:'u-wh',username:'wh1',createdAt:new Date(now-(i%10)*86400000).toISOString(),details:{reason:'آزمون'}});
}
db.audit.push(...audit);
store.save();
console.log(JSON.stringify({orders:db.orders.length,visits:db.visits.length,items:db.orderItems.length,audit:db.audit.length,store:storeCount,completed:completedCount}));
`;

const server = `
const server=require('${root.replace(/\\/g, '\\\\')}/server.js');
`;

async function main() {
  const t0 = Date.now();
  const seeded = spawnSync(process.execPath, ['-e', prep], { cwd: root, env: { ...process.env, DATA_DIR: dir, ADMIN_INITIAL_PASSWORD: ADMIN_PASS }, encoding: 'utf8' });
  if (seeded.status !== 0) { console.error('SEED FAILED:', seeded.stderr.slice(-2000)); process.exit(1); }
  log('# seed: ' + seeded.stdout.trim().split('\n').at(-1) + ` in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  const proc = spawn(process.execPath, [path.join(root, 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dir, ADMIN_INITIAL_PASSWORD: ADMIN_PASS },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', () => {});
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('startup timeout')), 20000);
    proc.stdout.on('data', (d) => { if (String(d).includes('"listening"')) { clearTimeout(t); resolve(); } });
    proc.on('exit', (c) => { clearTimeout(t); reject(new Error('server exited ' + c)); });
  });

  let cookies = {};
  async function call(method, url, body, cookie) {
    const res = await fetch(BASE + url, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const setCookie = res.headers.get('set-cookie');
    const sid = setCookie && setCookie.match(/sid=([^;]+)/);
    return { status: res.status, json: await res.json().catch(() => null), cookie: sid && sid[1] ? `sid=${sid[1]}` : null };
  }
  const login = async (username, password) => {
    const r = await call('POST', '/api/login', { username, password });
    if (r.status !== 200) log('# login ' + username + ' -> ' + r.status + ' ' + JSON.stringify(r.json));
    return r.cookie;
  };

  cookies.admin = await login('admin', ADMIN_PASS);
  log('# admin login -> ' + (cookies.admin ? 'ok' : 'NO COOKIE'));
  const ch = await call('POST', '/api/account/password', { currentPassword: ADMIN_PASS, newPassword: USER_PASS }, cookies.admin);
  log('# chpass -> ' + ch.status);
  for (const [key, username, roleCode] of [['store', 'bench-store', 'store'], ['gate', 'bench-gate', 'gate'], ['wh', 'bench-wh', 'warehouse'], ['sales', 'bench-sales', 'sales']]) {
    const created = await call('POST', '/api/admin/users', { username, roleCode, fullName: 'کاربر بنچ ' + key, position: 'آزمون', storeName: roleCode === 'store' ? 'فروشگاه بنچ' : undefined, branchNo: roleCode === 'store' ? '1' : undefined, password: USER_PASS, mustChangePassword: false }, cookies.admin);
    if (created.status !== 201) log('# WARN user ' + key + ': ' + created.status + ' ' + JSON.stringify(created.json));
    cookies[key] = await login(username, USER_PASS);
  }

  const targets = [
    ['store-orders-open', '/api/store/orders?limit=100', 'store'],
    ['store-orders-daily', `/api/store/orders?view=daily&from=${new Date().toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}&limit=100`, 'store'],
    ['warehouse-history', '/api/warehouse/history', 'admin'],
    ['warehouse-history-countOnly', '/api/warehouse/history?countOnly=1', 'admin'],
    ['visits-default', '/api/visits?limit=100', 'admin'],
    ['visits-sales', '/api/visits?limit=100', 'sales'],
    ['gate-exit-page', '/api/gate/exit-page', 'gate'],
    ['orders-warehouse-regular', '/api/orders?scope=warehouse-regular&limit=100', 'wh'],
    ['products-search', '/api/products/search?q=' + encodeURIComponent('مرغ'), 'admin'],
    ['customers-search', '/api/customers/search?q=' + encodeURIComponent('0912111'), 'admin'],
    ['admin-audit', '/api/admin/audit?limit=300', 'admin'],
    ['admin-reports', '/api/reports', 'admin'],
  ];

  const results = [];
  for (const [name, url, role] of targets) {
    const cookie = cookies[role];
    const warm = await call('GET', url, undefined, cookie);
    if (warm.status !== 200) { results.push({ name, error: warm.status, body: JSON.stringify(warm.json).slice(0, 160) }); continue; }
    const times = [];
    for (let i = 0; i < 20; i++) { const s = performance.now(); await call('GET', url, undefined, cookie); times.push(performance.now() - s); }
    times.sort((a, b) => a - b);
    const pick = (p) => times[Math.min(times.length - 1, Math.floor(times.length * p))];
    results.push({ name, p50Ms: +pick(0.5).toFixed(2), p95Ms: +pick(0.95).toFixed(2), maxMs: +times[times.length - 1].toFixed(2) });
  }

  proc.kill('SIGTERM');
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(JSON.stringify({ synthetic: true, scale, serverMs: ((Date.now() - t0) / 1000).toFixed(1), results }, null, 2));
}

main().catch((e) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { } console.error(e); process.exit(1); });
