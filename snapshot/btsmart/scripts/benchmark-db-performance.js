'use strict';
// Synthetic benchmark only: always uses a fresh temporary database, never DATA_DIR.
// Measures the hot paths targeted by the SQLite access-layer optimization:
// write transactions, substring search, dashboard aggregation and audit filtering.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const scale = Number(process.argv[2] || 5000);
if (!Number.isInteger(scale) || scale < 100 || scale > 100000) {
  throw new Error('Choose 100 to 100000 synthetic orders');
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-db-bench-'));
process.env.DATA_DIR = root;
process.env.SQLITE_FILE = path.join(root, 'baboltoyoor.db');
process.env.ADMIN_INITIAL_PASSWORD = 'SyntheticBenchmarkOnly123';
process.env.NODE_OPTIONS = '';

const store = require('../lib/store');
const repo = require('../lib/sql-repos');
const tx = require('../lib/transport-transaction');

const now = new Date().toISOString();
const day = now.slice(0, 10);
const statuses = ['WAREHOUSE_PENDING', 'SETTLED', 'EXITED', 'SETTLEMENT_PENDING', 'NEW'];

function seeded(n, prefix, extra) {
  return Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`,
    createdAt: now,
    ...extra(i),
  }));
}

function measure(name, iterations, fn) {
  fn(0); // warm-up
  const times = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    fn(i);
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return {
    name,
    iterations,
    p50Ms: +times[Math.floor(times.length * 0.5)].toFixed(2),
    p95Ms: +times[Math.floor(times.length * 0.95)].toFixed(2),
    maxMs: +times[times.length - 1].toFixed(2),
  };
}

try {
  store.init();
  const data = store.sql.load();
  data.customers = seeded(scale, 'c', (i) => ({
    name: `مشتری تستی ${i} مرغ بابل`,
    phone: `0912000${String(i).padStart(4, '0')}`,
    code: `C${String(i).padStart(6, '0')}`,
  }));
  data.products = seeded(Math.floor(scale / 5), 'p', (i) => ({
    name: `محصول تستی ${i} مرغ`,
    quickCode: `Q${String(i).padStart(5, '0')}`,
  }));
  data.visits = seeded(scale, 'v', (i) => ({
    customerId: `c${i % scale}`,
    status: i % 3 ? 'EXITED' : 'WAITING_SALES',
  }));
  data.orders = seeded(scale, 'o', (i) => ({
    orderNo: String(i).padStart(8, '0'),
    customerId: `c${i % scale}`,
    status: statuses[i % statuses.length],
    orderType: i % 7 ? 'ONSITE' : 'REMOTE',
    scheduledDate: day,
    dispatch: i % 2 ? null : { status: 'DELIVERED' },
  }));
  data.orderItems = seeded(scale * 2, 'it', (i) => ({
    orderId: `o${i % scale}`,
    productId: `p${i % Math.floor(scale / 5)}`,
    quantity: 10,
  }));
  data.payments = seeded(scale, 'pay', (i) => ({
    orderId: `o${i % scale}`,
    amount: 1000,
    invoiceNumber: `BT-${String(i).padStart(8, '0')}`,
  }));
  data.notifications = seeded(scale, 'n', (i) => ({
    userId: 'u1',
    isRead: false,
    type: 'STORE_ORDER_PENDING',
  }));
  data.audit = seeded(scale * 2, 'a', (i) => ({
    seq: i + 1,
    action: 'ORDER_CREATED',
    entityType: 'order',
    entityId: `o${i % scale}`,
    userId: 'u1',
    username: 'admin',
  }));
  store.sql.save(data);
  store.reloadFromSql({ skipRepair: true });

  const results = [
    measure('write-transaction', 60, (i) => {
      tx(() => {
        const db = store.get();
        const order = db.orders.find((o) => o.id === `o${i}`);
        order.status = 'WAREHOUSE_PREPARING';
        order.note = `update-${i}`;
        order.note2 = `update2-${i}`;
        db.audit.push({
          id: `bench-audit-${i}`,
          seq: (db.meta.auditSeq = (db.meta.auditSeq || 0) + 1),
          action: 'BENCH_UPDATE',
          entityType: 'order',
          entityId: order.id,
          createdAt: now,
        });
      });
    }),
    measure('customer-substring-search', 30, (i) => repo.searchCustomers(`0912000${String(i % 10).padStart(4, '0')}`, 20)),
    measure('product-substring-search', 30, (i) => repo.searchProducts(`محصول تستی ${i % 10}`, 20)),
    measure('products-search-route', 60, (i) => repo.searchProductsActive(`محصول تستی ${i % 10}`, `0${i % 10}`, 15)),
    measure('dashboard-counts', 30, () => repo.dashboardCounts(day)),
    measure('audit-day-query', 30, () => repo.auditQuery({ from: day, to: day, limit: 50 })),
  ];
  const coalescing = store.sql.performanceStats();
  store.sql.close();
  console.log(JSON.stringify({ synthetic: true, scale, coalescing, results }, null, 2));
} finally {
  try { store.sql.close(); } catch { /* already closed */ }
  fs.rmSync(root, { recursive: true, force: true });
}
