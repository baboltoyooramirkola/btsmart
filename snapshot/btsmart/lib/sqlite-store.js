'use strict';
// لایهٔ ذخیرهسازی SQL (SQLite) — منبع اصلی دادههای سامانه.
// از node:sqlite داخلی Node.js >= 22.5 استفاده میکند؛ هیچ وابستگی خارجی ندارد.
// هر موجودیت جدول خودش را دارد؛ ستونهای پرکاربرد واقعی و ایندکسهستند و
// رکورد کامل هم در ستون payload (JSON) نگهداری میشود تا هیچ فیلدی گم نشود.
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
const log = require('./logger');
const stockSchema = require('./store-stock-service-schema');

const SQL_SCHEMA_VERSION = 1;
const DB_BASENAME = 'baboltoyoor.db';

function dbFile() { return config.SQLITE_FILE || path.join(config.DATA_DIR, DB_BASENAME); }
function legacyJsonFile() { return path.join(config.DATA_DIR, 'db.json'); }

// ---------------------------------------------------------------- schema spec
// id: تابعی که شناسهٔ پایدار رکورد را برمیگرداند (برای diff/txn لازم است).
// cols: ستونهای واقعی SQL ← کلید فیلد در رکورد. مقادیر مرکب به JSON تبدیل میشوند.
const TABLES = [
  { key: 'roles',            table: 'roles',            id: (r) => r.code,  cols: { title: 'title' }, indexes: [] },
  { key: 'users',            table: 'users',            id: (r) => r.id,    cols: { username: 'username', role_code: 'roleCode', full_name: 'fullName', is_active: 'isActive', must_change_password: 'mustChangePassword' }, indexes: ['username', 'role_code'] },
  { key: 'customers',        table: 'customers',        id: (r) => r.id,    cols: { name: 'name', phone: 'phone', code: 'code', is_active: 'isActive' }, indexes: ['code', 'phone'] },
  { key: 'drivers',          table: 'drivers',          id: (r) => r.id,    cols: { name: 'name', phone: 'phone', is_active: 'isActive', plate_no: 'plateNo' }, indexes: ['name'] },
  { key: 'dispatchReturns',  table: 'dispatch_returns', id: (r) => r.id,    cols: { order_id: 'orderId', order_no: 'orderNo', status: 'status' }, indexes: ['order_id'] },
  { key: 'storeTransfers',   table: 'store_transfers',  id: (r) => r.id,    cols: { source_branch_id: 'sourceBranchId', destination_branch_id: 'destinationBranchId', status: 'status' }, indexes: ['source_branch_id', 'destination_branch_id', 'status'] },
  { key: 'storeBranches',    table: 'store_branches',   id: (r) => r.id,    cols: { name: 'name', branch_no: 'branchNo', is_active: 'isActive' }, indexes: ['branch_no'] },
  { key: 'paymentDevices',   table: 'payment_devices',  id: (r) => r.id,    cols: { title: 'title', terminal_number: 'terminalNumber', is_active: 'isActive' }, indexes: ['terminal_number'] },
  { key: 'visits',           table: 'visits',           id: (r) => r.id,    cols: { customer_id: 'customerId', status: 'status', visit_no: 'visitNo', gate_exit_at: 'gateExitAt' }, indexes: ['customer_id', 'status'] },
  { key: 'orders',           table: 'orders',           id: (r) => r.id,    cols: { order_no: 'orderNo', customer_id: 'customerId', status: 'status', order_type: 'orderType', source: 'source', approval_status: 'approvalStatus', scheduled_date: 'scheduledDate' }, indexes: ['order_no', 'customer_id', 'status'] },
  { key: 'orderItems',       table: 'order_items',      id: (r) => r.id,    cols: { order_id: 'orderId', product_id: 'productId', description: 'description', quantity: 'quantity' }, indexes: ['order_id', 'product_id'] },
  { key: 'payments',         table: 'payments',         id: (r) => r.id,    cols: { order_id: 'orderId', amount: 'amount', method: 'method', invoice_number: 'invoiceNumber' }, indexes: ['order_id', 'invoice_number'] },
  { key: 'notifications',    table: 'notifications',    id: (r) => r.id,    cols: { user_id: 'userId', is_read: 'isRead', type: 'type' }, indexes: ['user_id'] },
  { key: 'products',         table: 'products',         id: (r) => r.id,    cols: { quick_code: 'quickCode', name: 'name', is_active: 'isActive', default_unit: 'defaultUnit' }, indexes: ['quick_code', 'name'] },
  { key: 'priceList',        table: 'price_list',       id: (r) => r.id,    cols: { product_id: 'productId', price: 'price', date: 'date', unit: 'unit' }, indexes: ['product_id', 'date'] },
  { key: 'audit',            table: 'audit',            id: (r) => r.id,    cols: { seq: 'seq', action: 'action', entity_type: 'entityType', entity_id: 'entityId', user_id: 'userId', username: 'username' }, indexes: ['seq', 'action', 'entity_id'] },
  { key: 'vehicles',          table: 'vehicles',          id: (r) => r.id,    cols: { plate: 'plate', is_active: 'isActive' }, indexes: ['plate'] },
  { key: 'weighTrips',        table: 'weigh_trips',       id: (r) => r.id,    cols: { plate: 'plate', status: 'status', vehicle_id: 'vehicleId' }, indexes: ['plate','status'] },
  { key: 'idempotency',      table: 'idempotency',      id: (r) => `${r.key || ''}|${r.userId || ''}|${r.route || ''}|${r.createdAt || ''}`, cols: { idem_key: 'key', user_id: 'userId', route: 'route' }, indexes: ['idem_key'] },
];

const NUMERIC = new Set(['branch_no', 'seq', 'quantity', 'amount', 'price', 'is_active', 'is_read', 'must_change_password']);

let conn = null;
let lastVersion = null;
let queryCounter = 0;
let writeCounter = 0;
let deleteCounter = 0;
let liveHook = null;
// Only fixed table upserts are cached. No user SQL, attached-database or
// variable-length statements enter this bounded, connection-local cache.
const upsertStatements = new Map();
// Coalescing write batch scoped to a single atomic transaction. A row changed
// many times by the deep live proxies becomes one UPSERT/DELETE at flush time.
let pendingWrites = null;
const batchStats = { batches: 0, coalesced: 0, flushes: 0 };
// آخرین وضعیت ذخیرهشده (collection -> Map<id, payload>) برای UPDATE/DELETE افزایشی
const state = new Map();

function prepare(sqlText) {
  queryCounter++;
  return conn.prepare(sqlText);
}

// ---------- coalescing write batch (یک تراکنش اتمیک) ----------
function beginWriteBatch() {
  if (pendingWrites) throw new Error('Write batch already active');
  pendingWrites = new Map();
  batchStats.batches++;
}
function cancelWriteBatch() { pendingWrites = null; }
function queueLiveWrite(type, spec, row) {
  const key = `${spec.table}\0${String(row.id)}`;
  if (pendingWrites.has(key)) batchStats.coalesced++;
  pendingWrites.set(key, { type, spec, row });
}
function flushWriteBatch() {
  if (!pendingWrites) return 0;
  const ops = [...pendingWrites.values()];
  pendingWrites = null;
  for (const op of ops) {
    if (op.type === 'put') {
      preparedUpsert(op.spec).run(...bindRow(op.spec, op.row));
      writeCounter++;
    } else {
      prepare(`DELETE FROM ${op.spec.table} WHERE id = ?`).run(String(op.row.id));
      deleteCounter++;
    }
  }
  batchStats.flushes++;
  return ops.length;
}
function performanceStats() { return { ...batchStats, pending: pendingWrites ? pendingWrites.size : 0 }; }
function bindable(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'string' || v instanceof Uint8Array) return v;
  return JSON.stringify(v);
}
function specForSafe(table) { return TABLES.find((x) => x.table === table || x.key === table) || null; }
function specFor(table) {
  const s = specForSafe(table);
  if (!s) throw new Error(`جدول ناشناخته: ${table}`);
  return s;
}
function scalar(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'string') return v;
  return JSON.stringify(v);
}
function numeric(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function columnValue(col, rec) {
  const src = rec[col.src];
  return NUMERIC.has(col.name) ? numeric(src) : scalar(src);
}
function createdAt(rec) {
  const v = rec.createdAt ?? rec.created_at ?? rec.date ?? null;
  return v === undefined ? null : scalar(v);
}
function rowsOf(records, spec, unwrapRecord = r => r) {
  const seen = new Set();
  const out = [];
  (Array.isArray(records) ? records : []).forEach((item, i) => {
    const rec = unwrapRecord(item);
    let id = scalar(spec.id(rec));
    if (id === null || id === '') id = `row-${i}`;
    id = String(id);
    if (seen.has(id)) id = `${id}#${i}`;
    seen.add(id);
    out.push({ id, record: rec, payload: JSON.stringify(rec) });
  });
  return out;
}

// ------------------------------------------------------------------ connection
function init() {
  if (conn) return conn;
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  conn = new DatabaseSync(dbFile());
  conn.function('bt_lower', {deterministic:true}, value => String(value ?? '').toLowerCase());
  // Set the busy handler before requesting WAL: simultaneous process startup
  // may otherwise fail immediately while another connection opens the file.
  conn.exec('PRAGMA busy_timeout = 5000;');
  conn.exec('PRAGMA journal_mode = WAL;');
  conn.exec(`PRAGMA synchronous = ${config.SQLITE_SYNCHRONOUS};`);
  conn.exec('PRAGMA foreign_keys = ON;');
  // Cache و مپ حافظه‌ای برای کاهش خواندن دیسک در بار کاری سفارش/گزارش.
  conn.exec('PRAGMA cache_size = -64000;');
  conn.exec('PRAGMA temp_store = MEMORY;');
  conn.exec('PRAGMA mmap_size = 268435456;');
  conn.exec('PRAGMA wal_autocheckpoint = 1000;');
  createSchema();
  try { conn.exec('PRAGMA optimize;'); } catch { /* اختیاری است */ }
  return conn;
}

// ایندکس‌های ترکیبی/عبارتی بر اساس فیلترهای واقعی مسیرها. همگی IF NOT EXISTS
// هستند تا ارتقای نصب‌های موجود بدون مهاجرت مخرب انجام شود.
const COMPOSITE_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_orders_status_created_at ON orders (status, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_orders_order_type_status ON orders (order_type, status)',
  'CREATE INDEX IF NOT EXISTS idx_orders_customer_id_created_at ON orders (customer_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_visits_status_created_at ON visits (status, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_visits_customer_id_created_at ON visits (customer_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_order_items_order_id_product_id ON order_items (order_id, product_id)',
  'CREATE INDEX IF NOT EXISTS idx_payments_order_id_amount ON payments (order_id, amount)',
  'CREATE INDEX IF NOT EXISTS idx_audit_created_at_seq ON audit (created_at, seq)',
  'CREATE INDEX IF NOT EXISTS idx_notifications_user_id_is_read ON notifications (user_id, is_read)',
];

// جست‌وجوی sub.string فارسی/عددی با FTS5 trigram. تریگرها تمام نوشت‌ها
// (شامل Repositoryها و ابزارهای خارجی) را خودکار با جدول اصلی همگام می‌کنند.
const FTS_TABLES = [
  { table: 'customers', fts: 'customers_fts', columns: ['name', 'phone', 'code'] },
  // فقط نام؛ تطابق quick_code دقیق است (نه sub.string) و جداگانه با '=' انجام میشود.
  { table: 'products', fts: 'products_fts', columns: ['name'] },
];

function createFtsSchema(stmts) {
  for (const spec of FTS_TABLES) {
    const cols = spec.columns.join(', ');
    const rowCols = `rowid, ${cols}`;
    const oldCols = `${spec.fts}, rowid, ${cols}`;
    stmts.push(`CREATE VIRTUAL TABLE IF NOT EXISTS ${spec.fts} USING fts5(${cols}, content='${spec.table}', content_rowid='rowid', tokenize='trigram')`);
    stmts.push(`CREATE TRIGGER IF NOT EXISTS ${spec.table}_fts_ai AFTER INSERT ON ${spec.table} BEGIN
      INSERT INTO ${spec.fts}(${rowCols}) VALUES (new.rowid, ${spec.columns.map((c) => `new.${c}`).join(', ')});
    END`);
    stmts.push(`CREATE TRIGGER IF NOT EXISTS ${spec.table}_fts_ad AFTER DELETE ON ${spec.table} BEGIN
      INSERT INTO ${spec.fts}(${oldCols}) VALUES ('delete', old.rowid, ${spec.columns.map((c) => `old.${c}`).join(', ')});
    END`);
    stmts.push(`CREATE TRIGGER IF NOT EXISTS ${spec.table}_fts_au AFTER UPDATE ON ${spec.table} BEGIN
      INSERT INTO ${spec.fts}(${oldCols}) VALUES ('delete', old.rowid, ${spec.columns.map((c) => `old.${c}`).join(', ')});
      INSERT INTO ${spec.fts}(${rowCols}) VALUES (new.rowid, ${spec.columns.map((c) => `new.${c}`).join(', ')});
    END`);
  }
}

function rebuildFtsIfNeeded() {
  for (const spec of FTS_TABLES) {
    const base = Number(prepare(`SELECT COUNT(*) AS n FROM ${spec.table}`).get().n);
    const indexed = Number(prepare(`SELECT COUNT(*) AS n FROM ${spec.fts}`).get().n);
    if (base !== indexed) prepare(`INSERT INTO ${spec.fts}(${spec.fts}) VALUES('rebuild')`).run();
  }
}

function createSchema() {
  const stmts = [];
  for (const spec of TABLES) {
    const cols = [
      'id TEXT PRIMARY KEY',
      'created_at TEXT',
      ...Object.keys(spec.cols).map((name) => `${name} ${NUMERIC.has(name) ? 'NUMERIC' : 'TEXT'}`),
      'payload TEXT NOT NULL',
    ];
    stmts.push(`CREATE TABLE IF NOT EXISTS ${spec.table} (${cols.join(', ')})`);
    for (const c of spec.indexes) {
      stmts.push(`CREATE INDEX IF NOT EXISTS idx_${spec.table}_${c} ON ${spec.table} (${c})`);
    }
  }
  stmts.push('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  stmts.push('CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, value NUMERIC NOT NULL)');
  stmts.push('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  stmts.push('CREATE TABLE IF NOT EXISTS schema_info (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  createFtsSchema(stmts);
  conn.exec(stmts.join(';\n') + ';');
  conn.exec(COMPOSITE_INDEXES.join(';\n') + ';');
  rebuildFtsIfNeeded();
  prepare('INSERT OR REPLACE INTO schema_info (key, value) VALUES (?, ?)').run('version', String(SQL_SCHEMA_VERSION));
}

function isEmpty() {
  const row = prepare('SELECT COUNT(*) AS n FROM meta').get();
  return Number(row.n) === 0;
}

// ----------------------------------------------------------------------- load
function load() {
  flushForStatement();
  const out = { meta: {}, counters: {} };
  lastVersion = dataVersion();
  state.clear();
  for (const spec of TABLES) {
    const rows = prepare(`SELECT id, payload FROM ${spec.table}`).all();
    out[spec.key] = rows.map((r) => JSON.parse(r.payload));
    state.set(spec.key, new Map(rows.map((r) => [String(r.id), r.payload])));
  }
  for (const r of prepare('SELECT key, value FROM meta').all()) {
    try { out.meta[r.key] = JSON.parse(r.value); } catch { out.meta[r.key] = r.value; }
  }
  for (const r of prepare('SELECT key, value FROM counters').all()) out.counters[r.key] = Number(r.value);
  for (const r of prepare('SELECT key, value FROM settings').all()) {
    try { out[r.key] = JSON.parse(r.value); } catch { out[r.key] = r.value; }
  }
  return isEmpty() ? null : out;
}

// ----------------------------------------------------------------------- save
function upsertSql(spec) {
  const names = Object.keys(spec.cols);
  const all = ['id', 'created_at', ...names, 'payload'];
  const marks = all.map(() => '?').join(', ');
  const updates = all.filter((c) => c !== 'id').map((c) => `${c} = excluded.${c}`).join(', ');
  return `INSERT INTO ${spec.table} (${all.join(', ')}) VALUES (${marks}) ON CONFLICT(id) DO UPDATE SET ${updates}`;
}
function preparedUpsert(spec) {
  let statement=upsertStatements.get(spec.table);
  if(!statement){statement=prepare(upsertSql(spec));upsertStatements.set(spec.table,statement);}
  else queryCounter++; // Preserve the public statement-execution counter.
  return statement;
}
function bindRow(spec, row) {
  const values = [row.id, createdAt(row.record)];
  for (const [name, src] of Object.entries(spec.cols)) values.push(columnValue({ name, src }, row.record));
  values.push(row.payload);
  return values;
}

function save(data, {unwrapRecord} = {}) {
  if (!conn) init();
  flushForStatement();
  // فاز ۳: مقایسهٔ ردیفبهردیف با محتوای واقعی SQL. فقط INSERT/UPDATE/DELETE لازم اجرا میشود
  // و هیچ جدولی بهصورت کامل پاک و بازنویسی نمیشود. کش state دیگر ملاک تصمیم نیست،
  // بنابراین نوشتهای مستقیم Repositoryها و تغییرات بیرونی هم درست دیده میشوند.
  conn.exec('BEGIN IMMEDIATE');
  try {
    for (const spec of TABLES) {
      const rows = rowsOf(Array.isArray(data[spec.key]) ? data[spec.key] : [], spec, unwrapRecord);
      const desired = new Map(rows.map((r) => [r.id, r]));
      const current = new Map();
      for (const r of prepare(`SELECT id, payload FROM ${spec.table}`).all()) current.set(String(r.id), r.payload);
      const del = prepare(`DELETE FROM ${spec.table} WHERE id = ?`);
      for (const id of current.keys()) {
        if (!desired.has(id)) { del.run(id); deleteCounter++; }
      }
      const up = prepare(upsertSql(spec));
      for (const [id, row] of desired) {
        if (current.get(id) !== row.payload) { up.run(...bindRow(spec, row)); writeCounter++; }
      }
      state.set(spec.key, new Map([...desired].map(([id, r]) => [id, r.payload])));
    }

    // meta / counters / settings: همان منطق افزایشی، بدون DELETE FROM کل جدول
    const diffKeyValue = (table, values, stringify) => {
      const current = new Map();
      for (const r of prepare(`SELECT key, value FROM ${table}`).all()) current.set(r.key, r.value);
      const del = prepare(`DELETE FROM ${table} WHERE key = ?`);
      for (const k of current.keys()) if (!(k in values)) { del.run(k); deleteCounter++; }
      const up = prepare(`INSERT INTO ${table} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
      for (const [k, v] of Object.entries(values)) {
        const value = stringify(v);
        if (String(current.get(k)) !== String(value)) { up.run(k, value); writeCounter++; }
      }
    };
    diffKeyValue('meta', data.meta || {}, (v) => JSON.stringify(v));
    diffKeyValue('counters', data.counters || {}, (v) => String(Number(v) || 0));
    const known = new Set([...TABLES.map((s) => s.key), 'meta', 'counters']);
    const extra = {};
    for (const [k, v] of Object.entries(data)) if (!known.has(k) && v !== undefined) extra[k] = v;
    diffKeyValue('settings', extra, (v) => JSON.stringify(v));

    conn.exec('COMMIT');
    lastVersion = dataVersion();
  } catch (e) {
    try { conn.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

// -------------------------------------------------- migration from legacy JSON
function readLegacyJson() {
  const file = legacyJsonFile();
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch (e) {
    throw new Error(`فایل قدیمی db.json قابل خواندن نیست (${file}): ${e.message}`);
  }
}
function archiveLegacyJson() {
  const file = legacyJsonFile();
  if (!fs.existsSync(file)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = `${file}.migrated-${stamp}`;
  fs.renameSync(file, dest);
  log.info('store', 'legacy JSON archived after SQL migration', { file: dest });
  return dest;
}

// ------------------------------------------- prepared statements (phase 2)
// هر خواندن SQL نوشت‌های درصفٔ بچ جاری را اعمال میکند تا خواندن همیشه مقادیر
// تازه را ببیند (معناشناسی برابر نوشت فوری قدیم) و هم‌نشینی نوشتهای پشتسرهم
// بدون خواندنِ میانی حفظ شود.
function flushForStatement() { if (pendingWrites) flushWriteBatch(); }
function all(sqlText, params = []) {
  if (!conn) init();
  flushForStatement();
  return prepare(sqlText).all(...params.map(bindable));
}
function get(sqlText, params = []) {
  if (!conn) init();
  flushForStatement();
  const row = prepare(sqlText).get(...params.map(bindable));
  return row === undefined ? null : row;
}
function run(sqlText, params = []) {
  if (!conn) init();
  if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sqlText)) throw new Error('run() فقط برای دستورات نوشتنی است؛ از all/get استفاده کنید.');
  flushForStatement();
  return prepare(sqlText).run(...params.map(bindable));
}
function dataVersion() {
  if (!conn) init();
  return Number(prepare('PRAGMA data_version').get().data_version);
}
// نسخه‌ای که آخرین load() درون حافظه از آن خوانده شده؛ برای مسیرهای سریع
// (مثل activateDueRemoteOrders) تا فقط وقتی نمای حافظه بهروز است کوتاه ببندند.
function loadedVersion() { return lastVersion; }
function queryCount() { return queryCounter; }
function setLiveHook(hook) { liveHook = hook; }
function isReady() { return conn !== null; }
function invalidate() { lastVersion = null; upsertStatements.clear(); }
function refreshIfChanged() {
  if (!conn) init();
  const v = dataVersion();
  if (v === lastVersion) return null;
  return load();
}

// نوشت مستقیم روی SQL توسط Repositoryها — کش state و نمای زنده هماهنگ میمانند
// تا save() ردیف تازه را حذف نکند. fromLive یعنی نوشت از خود پراکسی آمده است.
function put(table, record, fromLive = false) {
  const spec = specFor(table);
  const row = rowsOf([record], spec)[0];
  if (pendingWrites) queueLiveWrite('put', spec, row);
  else { preparedUpsert(spec).run(...bindRow(spec, row)); writeCounter++; }
  if (!fromLive && liveHook) liveHook.put(spec.key, record);
  if (!state.has(spec.key)) state.set(spec.key, new Map());
  state.get(spec.key).set(row.id, row.payload);
  return row.id;
}
function putMeta(key, value) { prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, JSON.stringify(value)); writeCounter++; }
function delMeta(key) { prepare('DELETE FROM meta WHERE key = ?').run(key); deleteCounter++; }
function putCounter(key, value) { prepare('INSERT OR REPLACE INTO counters (key, value) VALUES (?, ?)').run(key, Number(value) || 0); writeCounter++; }
function delCounter(key) { prepare('DELETE FROM counters WHERE key = ?').run(key); deleteCounter++; }
function putSetting(key, value) { prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, JSON.stringify(value)); writeCounter++; }
function delSetting(key) { prepare('DELETE FROM settings WHERE key = ?').run(key); deleteCounter++; }
function writeStats() { return { upserts: writeCounter, deletes: deleteCounter, queries: queryCounter }; }
function del(table, id, fromLive = false) {
  const spec = specFor(table);
  if (pendingWrites) queueLiveWrite('del', spec, { id: String(id) });
  else { prepare(`DELETE FROM ${spec.table} WHERE id = ?`).run(String(id)); deleteCounter++; }
  if (!fromLive && liveHook) liveHook.remove(spec.key, String(id));
  if (state.has(spec.key)) state.get(spec.key).delete(String(id));
}

// ------------------------------------------------------------ SQL query helper
// فقط خواندنی؛ برای CLI، گزارشگیری و ابزارهای BI.
function query(sql, params = []) {
  if (!conn) init();
  const trimmed = String(sql).trim();
  if (!/^(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(trimmed) || /;/.test(trimmed.replace(/;\s*$/, ''))) {
    throw new Error('فقط پرسوجوهای خواندنی SELECT/PRAGMA/WITH/EXPLAIN مجاز هستند.');
  }
  if (!Array.isArray(params) || params.some((p) => typeof p === 'object' && p !== null && !(p instanceof Uint8Array))) {
    throw new Error('پارامترهای پرسوجو باید اسکالر باشند.');
  }
  return all(trimmed, params);
}
function tables() {
  if (!conn) init();
  return prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
}
// Number repair and all live warehouse allocators must see already issued
// consolidated documents too, even if the shared counter was restored or
// damaged. Do not create the experimental tables as a side effect.
function stockDocumentNumbers() {
  if (!conn) init();
  const tables=new Set(prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('stock_service_drafts','stock_service_draft_members')").all().map(row=>row.name));
  if (!stockSchema.present(tables)) return [];
  return prepare("SELECT payload FROM stock_service_drafts WHERE status='HANDED_OVER'").all().map(row=>{
    let doc; try { doc=JSON.parse(row.payload); } catch { throw new Error('دادهٔ سند تجمیعی معتبر نیست.'); }
    return doc?.handover?.document?.documentNo;
  });
}
function stats() {
  if (!conn) init();
  const out = {};
  for (const t of tables()) {
    if (t === 'schema_info') continue;
    out[t] = Number(prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n);
  }
  return out;
}
function vacuumInto(dest) {
  if (!conn) init();
  const safe = String(dest).replace(/'/g, "''");
  conn.exec(`VACUUM INTO '${safe}'`);
  return dest;
}
// Validate an untrusted backup read-only, without attaching its schema to the live connection.
// اجازهٔ ساختار اضافه فقط برای اشیای اشتقاقی جست‌وجوی خودمان (FTS5 trigram و
// تریگرهای همگامسازی) صادر میشود؛ هر شیء دیگری همانند قبل رد میشود.
function ftsAllowedNames() {
  const names = new Set();
  for (const spec of FTS_TABLES) {
    names.add(spec.fts);
    names.add(`CREATE VIRTUAL TABLE ${spec.fts} USING fts5(${spec.columns.join(', ')}, content='${spec.table}', content_rowid='rowid', tokenize='trigram')`);
    for (const suffix of ['_data', '_idx', '_config', '_docsize']) names.add(spec.fts + suffix);
    for (const suffix of ['_ai', '_ad', '_au']) names.add(spec.table + '_fts' + suffix);
  }
  return names;
}
function validateSnapshot(file) {
  if (!conn) init();
  const names = [...TABLES.map(s => s.table), 'meta', 'counters', 'settings', 'schema_info', ...stockSchema.TABLES];
  const ftsNames = ftsAllowedNames();
  const ftsVirtualSqls = new Set([...FTS_TABLES.map((s) => `CREATE VIRTUAL TABLE ${s.fts} USING fts5(${s.columns.join(', ')}, content='${s.table}', content_rowid='rowid', tokenize='trigram')`)]);
  let source;
  try {
    source = new DatabaseSync(file, { readOnly: true });
    source.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON');
    const objects = source.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all();
    if (objects.some(o => o.type !== 'table' && o.type !== 'index' && !ftsNames.has(o.name)) ||
        objects.some(o => o.type === 'table' && (!names.includes(o.name) && !ftsNames.has(o.name))) ||
        objects.some(o => o.type === 'table' && /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(o.sql || '') && !ftsVirtualSqls.has(String(o.sql || '').trim()))) throw new Error('ساختار پشتیبان مجاز نیست.');
    const check = source.prepare('PRAGMA quick_check').all();
    if (check.length !== 1 || Object.values(check[0])[0] !== 'ok') throw new Error('فایل پشتیبان سالم نیست.');
    const version = source.prepare("SELECT value FROM schema_info WHERE key = 'version'").get();
    if (!version || version.value !== String(SQL_SCHEMA_VERSION)) throw new Error('نسخهٔ پایگاه دادهٔ پشتیبان سازگار نیست.');
    const sourceTables = new Set(objects.filter(o=>o.type==='table').map(o=>o.name));
    const hasStockTables=stockSchema.present(sourceTables);
    for (const name of names) {
      if (['store_branches','store_transfers'].includes(name) && !sourceTables.has(name)) continue; // optional tables absent from older snapshots
      if (!hasStockTables && stockSchema.TABLES.includes(name)) continue;
      const cols = rows => rows.map(c => [c.name, c.type, c.notnull, c.pk].join(':')).join('|');
      const expected = cols(stockSchema.TABLES.includes(name) ? stockSchema.columns(name) : prepare(`PRAGMA main.table_info(${name})`).all());
      const actual = cols(source.prepare(`PRAGMA table_info(${name})`).all());
      if (!expected || actual !== expected) throw new Error(`ساختار پشتیبان سازگار نیست: ${name}`);
    }
    for (const spec of TABLES) {
      if (['store_branches','store_transfers'].includes(spec.table) && !sourceTables.has(spec.table)) continue;
      if (source.prepare(`SELECT 1 FROM ${spec.table} WHERE NOT json_valid(payload) LIMIT 1`).get()) throw new Error(`دادهٔ پشتیبان معتبر نیست: ${spec.table}`);
      if (source.prepare(`SELECT 1 FROM ${spec.table} WHERE json_type(payload) != 'object' LIMIT 1`).get()) throw new Error(`ساختار دادهٔ پشتیبان معتبر نیست: ${spec.table}`);
    }
    if (hasStockTables) stockSchema.validateRows(sql => source.prepare(sql).all());
    if (!source.prepare('SELECT 1 FROM meta LIMIT 1').get()) throw new Error('فرادادهٔ پشتیبان خالی است.');
    const admins = source.prepare("SELECT payload FROM users WHERE role_code = 'admin' AND is_active = 1").all();
    if (!admins.some(row => { const u = JSON.parse(row.payload); return u.roleCode === 'admin' && u.isActive === true && /^scrypt\$[^$]+\$[a-f0-9]{128}$/i.test(u.passwordHash || ''); })) throw new Error('پشتیبان مدیر فعال معتبر ندارد.');
  } finally { if (source) source.close(); }
}
// Restore a validated SQLite snapshot atomically in the open database.
function restoreSnapshot(file) {
  if (!conn) init();
  validateSnapshot(file);
  const names = [...TABLES.map(s => s.table), 'meta', 'counters', 'settings', 'schema_info', ...stockSchema.TABLES];
  prepare('ATTACH DATABASE ? AS restore_source').run(file);
  let committed = false;
  try {
    const check = prepare('PRAGMA restore_source.quick_check').all();
    if (check.length !== 1 || Object.values(check[0])[0] !== 'ok') throw new Error('فایل پشتیبان سالم نیست.');
    const version = prepare("SELECT value FROM restore_source.schema_info WHERE key = 'version'").get();
    if (!version || version.value !== String(SQL_SCHEMA_VERSION)) throw new Error('نسخهٔ پایگاه دادهٔ پشتیبان سازگار نیست.');
    const sourceTables = new Set(prepare("SELECT name FROM restore_source.sqlite_master WHERE type='table'").all().map(x=>x.name));
    const hasStockTables=stockSchema.present(sourceTables);
    const mainTables=new Set(prepare("SELECT name FROM main.sqlite_master WHERE type='table'").all().map(x=>x.name));
    const mainHasStockTables=stockSchema.present(mainTables);
    for (const name of names) {
      if (['store_branches','store_transfers'].includes(name) && !sourceTables.has(name)) continue;
      if (!hasStockTables && stockSchema.TABLES.includes(name)) continue;
      const columns = (stockSchema.TABLES.includes(name) ? stockSchema.columns(name) : prepare(`PRAGMA main.table_info(${name})`).all()).map(c => c.name);
      const sourceColumns = prepare(`PRAGMA restore_source.table_info(${name})`).all().map(c => c.name);
      if (!columns.length || columns.join('|') !== sourceColumns.join('|')) throw new Error(`ساختار پشتیبان سازگار نیست: ${name}`);
    }
    for (const spec of TABLES) {
      if (['store_branches','store_transfers'].includes(spec.table) && !sourceTables.has(spec.table)) continue;
      if (prepare(`SELECT 1 FROM restore_source.${spec.table} WHERE NOT json_valid(payload) LIMIT 1`).get()) throw new Error(`دادهٔ پشتیبان معتبر نیست: ${spec.table}`);
      if (prepare(`SELECT 1 FROM restore_source.${spec.table} WHERE json_type(payload) != 'object' LIMIT 1`).get()) throw new Error(`ساختار دادهٔ پشتیبان معتبر نیست: ${spec.table}`);
    }
    if (hasStockTables) stockSchema.validateRows(sql => prepare(sql).all(), 'restore_source.');
    if (!prepare('SELECT 1 FROM restore_source.meta LIMIT 1').get()) throw new Error('فرادادهٔ پشتیبان خالی است.');
    if (!prepare("SELECT 1 FROM restore_source.users WHERE role_code = 'admin' AND is_active = 1 AND json_extract(payload, '$.roleCode') = 'admin' AND json_extract(payload, '$.isActive') = 1 AND json_extract(payload, '$.passwordHash') LIKE 'scrypt$%' LIMIT 1").get()) throw new Error('پشتیبان مدیر فعال معتبر ندارد.');
    conn.exec('BEGIN IMMEDIATE');
    try {
      if (hasStockTables && !mainHasStockTables) stockSchema.initialize(conn);
      const targetNames=names.filter(name=>!stockSchema.TABLES.includes(name) || mainHasStockTables || hasStockTables);
      // Delete children before parents, then restore parents before children.
      for (const name of [...targetNames].reverse()) conn.exec(`DELETE FROM main.${name}`);
      for (const name of targetNames) {
        if (sourceTables.has(name)) conn.exec(`INSERT INTO main.${name} SELECT * FROM restore_source.${name} ORDER BY rowid`);
      }
      conn.exec('COMMIT'); committed = true;
    } catch (e) { conn.exec('ROLLBACK'); throw e; }
  } finally {
    try { conn.exec('DETACH DATABASE restore_source'); }
    catch (e) { if (!committed) throw e; log.error('sqlite', 'backup detach failed after restore commit', { error: e.message }); }
  }
  invalidate();
}
function close() {
  upsertStatements.clear();
  if (conn) {
    // نگهداشت خروج: بهروزرسانی آمار برنامهریز کوئری و برگرداندن کامل WAL به فایل.
    try { conn.exec('PRAGMA optimize;'); } catch { /* اختیاری */ }
    try { conn.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* اختیاری */ }
    try { conn.close(); } catch { /* ignore */ } conn = null;
  }
  state.clear();
  liveHook = null;
  lastVersion = null;
}

module.exports = {
  init, load, save, isEmpty, readLegacyJson, archiveLegacyJson,
  query, tables, stats, stockDocumentNumbers, vacuumInto, validateSnapshot, restoreSnapshot, close, dbFile,
  all, get, run, put, del, putMeta, delMeta, putCounter, delCounter, putSetting, delSetting, dataVersion, loadedVersion, refreshIfChanged, invalidate, queryCount, writeStats, setLiveHook, isReady, specFor, specForSafe,
  beginWriteBatch, cancelWriteBatch, flushWriteBatch, performanceStats,
  DB_BASENAME, SQL_SCHEMA_VERSION, TABLES,
};
