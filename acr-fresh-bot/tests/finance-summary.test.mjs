// Item 2.2: dashboard finance summary (JSON store) + /admin/api/overview range filters.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-fin-test-'));
const ADMIN_TOKEN = 'unit-test-admin-password-789';
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: '', REFERRAL_DATABASE_URL: '', FOOD_DATABASE_URL: '',
  DATABASE_PATH: path.join(temp, 'orders.json'),
  WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '',
  ADMIN_TOKEN, ADMIN_USER: 'superadmin', ADMIN_SESSION_SECRET: '', WHATSAPP_APP_SECRET: '',
});
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, opts);
  throw new Error('Network forbidden in tests: ' + url);
};
const { initDb, getDb } = await import('../src/db.js');
await initDb();
const db = getDb();
const { mountAdmin } = await import('../src/admin/routes.js');
const { adminMarkPaid } = await import('../src/orders/mark-paid.js');
const { resolveRange, istDateOf } = await import('../src/db/finance-shared.js');
const S = await import('./_finance-scenario.mjs');
const express = (await import('express')).default;

const app = express();
app.use(express.json({ limit: '1mb' }));
mountAdmin(app);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
test.after(() => server.close());
const AUTH = { Authorization: 'Bearer ' + ADMIN_TOKEN };
const get = async (p, headers = AUTH) => {
  const res = await realFetch(base + p, { headers });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const setCreated = async (ref, at) => {
  const o = await db.findOrderByRef(ref);
  await db.updateOrderStatus(ref, o.status, { created_at: at });
};
let seeded;
const UP_TO_TODAY = { from: '2026-10-05', to: istDateOf(new Date()) }; // JSON refunds are stamped 'now', so the window runs to today

test('json: seed scenario; COD open is pending, not prepaid or collected; delivery fees separate; refunds aggregated', async () => {
  seeded = await S.seedMoney({ db, adminMarkPaid, setCreated });
  const f = await db.getFinancialSummary(UP_TO_TODAY);
  S.expectBase(f, assert);
  // the open COD order specifically
  const solo = await db.getFinancialSummary({ from: '2026-10-05', to: '2026-10-05' });
  assert.ok(solo.cod_pending_paise >= 6000 && solo.prepaid_settled_paise === 32000, 'open COD not in prepaid');
});

test('json: ledger replays and legacy fields never double count (order J counted once)', async () => {
  const rows = await db.listPaymentsForOrder(seeded.refs.J);
  assert.equal(rows.length, 1);
  const f = await db.getFinancialSummary(UP_TO_TODAY);
  assert.equal(f.prepaid_settled_paise, 32000);
});

test('json: confirming COD cash moves it from pending to collected', async () => {
  await S.confirmB(db, seeded.refs.B);
  const f = await db.getFinancialSummary(UP_TO_TODAY);
  S.expectAfterConfirm(f, assert);
  assert.equal(f.prepaid_settled_paise, 32000);
});

test('json: IST date ranges (today / yesterday / 7d / month / custom / all)', async () => {
  await S.seedRangeOrders(db, setCreated);
  const count = async (r) => {
    const rr = resolveRange(r, S.NOW);
    return (await db.getFinancialSummary({ from: rr.from, to: rr.to })).orders_total;
  };
  assert.deepEqual(resolveRange({ range: 'today' }, S.NOW), { range: 'today', from: '2026-12-14', to: '2026-12-14', label: 'Today', today: '2026-12-14' });
  assert.equal(resolveRange({ range: '7d' }, S.NOW).from, '2026-12-08');
  assert.equal(resolveRange({ range: 'month' }, S.NOW).from, '2026-12-01');
  assert.equal(resolveRange({ range: 'yesterday' }, S.NOW).to, '2026-12-13');
  assert.equal(await count({ range: 'today' }), 1);
  assert.equal(await count({ range: 'yesterday' }), 1);
  assert.equal(await count({ range: '7d' }), 3);
  assert.equal(await count({ range: 'month' }), 4);
  assert.equal(await count({ range: 'all' }), 15);
  assert.equal(await count({ from: '2026-12-08', to: '2026-12-08' }), 1);
  assert.equal(await count({ from: '2026-12-14' }), 1);
  assert.equal(await count({ to: '2026-11-30' }), 11);
  assert.equal(await count({ from: '2026-12-14', to: '2026-12-08' }), 3, 'reversed bounds are swapped');
  assert.equal(istDateOf('2026-12-13T18:29:59Z'), '2026-12-13');
  assert.equal(istDateOf('2026-12-13T18:30:00Z'), '2026-12-14');
  const today = await db.getFinancialSummary({ from: '2026-12-14', to: '2026-12-14' });
  assert.equal(today.prepaid_settled_paise, 1000);
  assert.equal(today.billed_total_paise, 1000);
  assert.equal(today.delivery_fees_paise, 100);
  assert.equal(today.produce_subtotal_paise, 900);
  assert.throws(() => resolveRange({ range: 'bogus' }, S.NOW));
  assert.throws(() => resolveRange({ from: '2026-13-40' }, S.NOW));
});

test('json: refunds bucket by their own IST created day', async () => {
  const todayIst = istDateOf(new Date());
  const f = await db.getFinancialSummary({ from: todayIst, to: todayIst });
  assert.equal(f.refunds_pending_count, 1);
  assert.equal(f.refunds_completed_count, 2);
  const past = await db.getFinancialSummary({ from: '2026-01-01', to: '2026-01-02' });
  assert.equal(past.refunds_pending_count + past.refunds_completed_count, 0);
});

test('json: /admin/api/overview returns finance + range, validates input, needs auth', async () => {
  assert.equal((await get('/admin/api/overview?range=all', {})).status, 401);
  assert.equal((await get('/admin/api/overview?range=all&token=' + ADMIN_TOKEN, {})).status, 401);
  const all = await get('/admin/api/overview?range=all');
  assert.equal(all.status, 200);
  assert.equal(all.body.range.range, 'all');
  assert.equal(all.body.range.from, null);
  assert.equal(all.body.finance.orders_total, 15);
  assert.ok(all.body.stats && 'revenue_today_paise' in all.body.stats, 'existing stats preserved');
  const custom = await get('/admin/api/overview?from=2026-10-05&to=2026-10-05');
  assert.equal(custom.body.range.range, 'custom');
  assert.equal(custom.body.finance.orders_total, 10);
  assert.equal(custom.body.finance.cod_collected_paise, 16000);
  const def = await get('/admin/api/overview');
  assert.equal(def.body.range.range, 'today');
  for (const r of ['today', 'yesterday', '7d', 'month']) assert.equal((await get('/admin/api/overview?range=' + r)).status, 200, r);
  assert.equal((await get('/admin/api/overview?range=bogus')).status, 400);
  assert.equal((await get('/admin/api/overview?from=nope')).status, 400);
});
