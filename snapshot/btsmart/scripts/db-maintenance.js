#!/usr/bin/env node
'use strict';
// نگهداشت دوره‌ای پایگاه داده — فقط وقتی سرویس خاموش است (قفل تکفرایندی).
// ANALYZE آمار برنامهریز کوئری را بهروز میکند تا ایندکسهای جدید بهتر انتخاب
// شوند؛ wal_checkpoint فایل WAL را کامل به فایل اصلی برمیگرداند؛ --vacuum
// اختیاری فضای تلفشده را بازپس میگیرد (روی پایگاههای بزرگ کند است).
// استفاده:
//   node scripts/db-maintenance.js            # analyze + checkpoint + quick_check
//   node scripts/db-maintenance.js --vacuum   # علاوه بر موارد بالا، VACUUM کامل
const path = require('node:path');
const store = require('../lib/store');

function main() {
  const vacuum = process.argv.includes('--vacuum');
  const db = store.init();
  const out = { file: store.dbFile(), tables: {}, engine: 'sqlite' };
  out.integrity = Object.values(store.sql.get('PRAGMA quick_check') || {})[0] || 'ok';
  if (vacuum) { store.sql.run('VACUUM'); out.vacuum = 'done'; }
  store.sql.run('ANALYZE');
  out.analyze = 'done';
  const beforePages = store.sql.get('PRAGMA page_count');
  const wal = store.sql.get('PRAGMA wal_checkpoint(TRUNCATE)');
  out.checkpoint = { busy: Number(wal?.busy), logPages: Number(wal?.log), checkpointedPages: Number(wal?.checkpointed) };
  const afterPages = store.sql.get('PRAGMA page_count');
  out.pageCount = Number(afterPages?.page_count ?? beforePages?.page_count);
  for (const t of store.sql.tables()) {
    if (t === 'schema_info' || t.endsWith('_fts') || /_fts_(data|idx|config|docsize)$/.test(t)) continue;
    out.tables[t] = Number(store.sql.get(`SELECT COUNT(*) AS n FROM ${t}`).n);
  }
  const chain = store.verifyAuditChain();
  out.auditChain = { ok: !!chain.ok, checked: Number(chain.checked || 0) };
  store.sql.close();
  console.log(JSON.stringify(out, null, 2));
}

try { main(); } catch (e) { console.error('نگهداشت ناموفق بود:', e.message); process.exit(1); }
