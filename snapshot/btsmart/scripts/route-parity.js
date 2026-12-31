#!/usr/bin/env node
'use strict';
// سنجهٔ همارزی پاسخ: پاسخ ۸ مسیر کلیدی را روی یک پایگاه دادهٔ ثابت در فایل ثبت
// میکند تا تغییرات کد «قبل/بعد» بهصورت بایت‌به‌بایت قابل مقایسه شوند.
// استفاده:
//   node scripts/route-parity.js out.json              # ساخت پایگاه دادهٔ جدید ۲۰هزار سطری + ثبت پاسخها
//   node scripts/route-parity.js out.json --reuse-db   # استفاده از همان پایگاه دادهٔ قبلی (کد جدید)
//   node scripts/route-parity.js a.json --compare b.json
// نکتهٔ شناخته‌شده: مسیر حسابرسی بین دو اجرا همیشه کمی تفاوت دارد چون هر اجرا
// رویدادهای ورود/تغییر رمز خودش را به زنجیرهٔ حسابرسی اضافه میکند؛ بقیهٔ ردیفها
// باید یکسان باشند (بررسی: فیلتر ردیفهای اکشن LOGIN*/PASSWORD_CHANGED).
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const out = process.argv[2];
if (!out) { console.error('خروجی مشخص نشده است.'); process.exit(2); }
const reuse = process.argv.includes('--reuse-db');
const compareIdx = process.argv.indexOf('--compare');
const compareWith = compareIdx >= 0 ? process.argv[compareIdx + 1] : null;

const ROUTES = [
  '/api/gate/exit-page',
  '/api/store/orders?limit=100',
  '/api/warehouse/history',
  '/api/visits?limit=100',
  '/api/visits?view=daily&limit=50',
  '/api/admin/audit?limit=300',
  '/api/reports',
  '/api/orders?scope=warehouse-regular&limit=100',
];

const scale = 20000;
const dataDir = '/tmp/bt-route-parity-db';
const PORT = 4955;
const ADMIN_PASS = 'Ta1!parity123456';
const USER_PASS = 'Tc3!parity123456';

function seedIfNeeded() {
  if (reuse && fs.existsSync(path.join(dataDir, 'baboltoyoor.db'))) return;
  fs.rmSync(dataDir, { recursive: true, force: true });
  const src = fs.readFileSync(path.join(root, 'scripts/benchmark-route-paths.js'), 'utf8');
  const start = src.indexOf('const prep = `');
  const end = src.indexOf('`;\n', start);
  const prep = eval('`' + src.slice(start + 'const prep = `'.length, end) + '`');
  const seeded = spawnSync(process.execPath, ['-e', prep], { cwd: root, env: { ...process.env, DATA_DIR: dataDir, ADMIN_INITIAL_PASSWORD: ADMIN_PASS }, encoding: 'utf8' });
  if (seeded.status !== 0) { console.error('ساخت دادهٔ مصنوعی ناموفق بود:', seeded.stderr.slice(-500)); process.exit(1); }
  console.log('seed:', seeded.stdout.trim().split('\n').at(-1));
}

async function main() {
  seedIfNeeded();
  const proc = spawn(process.execPath, ['server.js'], { cwd: root, env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, ADMIN_INITIAL_PASSWORD: ADMIN_PASS }, stdio: ['ignore', 'pipe', 'pipe'] });
  let cookie = '';
  const call = async (method, url, body) => {
    const r = await fetch(`http://127.0.0.1:${PORT}${url}`, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); const m = sc && sc.match(/sid=([^;]+)/);
    if (m) cookie = `sid=${m[1]}`;
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('startup timeout')), 20000);
      proc.stdout.on('data', (d) => { if (String(d).includes('"listening"')) { clearTimeout(t); resolve(); } });
      proc.on('exit', (c) => { clearTimeout(t); reject(new Error('server exited ' + c)); });
    });
    const first = await call('POST', '/api/login', { username: 'admin', password: ADMIN_PASS });
    if (first.status === 200) await call('POST', '/api/account/password', { currentPassword: ADMIN_PASS, newPassword: USER_PASS });
    else await call('POST', '/api/login', { username: 'admin', password: USER_PASS });
    const result = {};
    for (const route of ROUTES) { const r = await call('GET', route); result[route] = { status: r.status, body: r.body }; }
    fs.writeFileSync(out, JSON.stringify(result, null, 1));
    console.log('written:', out);
    if (compareWith) {
      const before = JSON.parse(fs.readFileSync(compareWith, 'utf8'));
      let diffs = 0;
      for (const route of ROUTES) {
        if (JSON.stringify(before[route]) !== JSON.stringify(result[route])) { diffs++; console.log('DIFF:', route); }
        else console.log('SAME:', route);
      }
      console.log(`TOTAL DIFFS: ${diffs}`);
      process.exitCode = diffs ? 1 : 0;
    }
  } finally { proc.kill('SIGTERM'); await new Promise((r) => proc.once('exit', r)); }
}

main().catch((e) => { console.error(e); proc?.kill('SIGKILL'); process.exit(1); });
