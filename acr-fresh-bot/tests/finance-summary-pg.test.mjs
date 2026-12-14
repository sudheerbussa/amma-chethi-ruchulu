// Item 2.2: dashboard finance summary on Postgres semantics (in-memory PGlite): the real SQL aggregate.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: 'postgres://unit-test-only/fresh', FOOD_DATABASE_URL: '',
  REFERRAL_DATABASE_URL: '',
  WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '',
});
globalThis.fetch = async () => { throw new Error('Network forbidden in SQL tests'); };
const fresh = new PGlite();
await fresh.exec(fs.readFileSync(new URL('../sql/schema.pg.sql', import.meta.url), 'utf8'));
const wrap = (r) => ({ ...r, rowCount: r.affectedRows ?? r.rows.length });
pg.Pool = class {
  async query(sql, params = []) {
    if (!params.length && String(sql).trim().replace(/;\s*$/, '').includes(';')) {
      const rs = await fresh.exec(sql);
      return wrap(rs[rs.length - 1] || { rows: [] });
    }
    return wrap(await fresh.query(sql, params));
  }
  async connect() { return { query: this.query.bind(this), release() {} }; }
  async end() {}
  on() {}
};
const { initDb, getDb } = await import('../src/db.js');
await initDb();
const db = getDb();
const { adminMarkPaid } = await import('../src/orders/mark-paid.js');
const { resolveRange } = await import('../src/db/finance-shared.js');
const S = await import('./_finance-scenario.mjs');

const setCreated = (ref, at) => fresh.query('UPDATE orders SET created_at = $2::timestamptz WHERE order_ref = $1', [ref, at]);
let seeded;

test('pg: seed scenario; open COD is pending (not prepaid/collected); fees separate; refunds aggregated in SQL', async () => {
  seeded = await S.seedMoney({ db, adminMarkPaid, setCreated });
  await fresh.query("UPDATE refunds SET created_at = '2026-10-05T07:00:00Z'::timestamptz");
  await S.seedRangeOrders(db, setCreated);
  S.expectBase(await db.getFinancialSummary(S.SCENARIO_RANGE), assert);
});

test('pg: payment replays never double count and legacy fields are not added on top of ledger rows', async () => {
  assert.equal((await db.listPaymentsForOrder(seeded.refs.J)).length, 1);
  assert.equal((await db.getFinancialSummary(S.SCENARIO_RANGE)).prepaid_settled_paise, 32000);
});

test('pg: confirming COD cash moves it from pending to collected', async () => {
  await S.confirmB(db, seeded.refs.B);
  S.expectAfterConfirm(await db.getFinancialSummary(S.SCENARIO_RANGE), assert);
});

test('pg: IST date ranges (today / yesterday / 7d / month / custom / all) bucket on the IST day', async () => {
  const count = async (r) => {
    const rr = resolveRange(r, S.NOW);
    return (await db.getFinancialSummary({ from: rr.from, to: rr.to })).orders_total;
  };
  assert.equal(await count({ range: 'today' }), 1);
  assert.equal(await count({ range: 'yesterday' }), 1);
  assert.equal(await count({ range: '7d' }), 3);
  assert.equal(await count({ range: 'month' }), 4);
  assert.equal(await count({ range: 'all' }), 15);
  assert.equal(await count({ from: '2026-12-08', to: '2026-12-08' }), 1);
  assert.equal(await count({ from: '2026-12-14' }), 1);
  assert.equal(await count({ to: '2026-11-30' }), 11);
  const today = await db.getFinancialSummary({ from: '2026-12-14', to: '2026-12-14' });
  assert.deepEqual([today.prepaid_settled_paise, today.billed_total_paise, today.delivery_fees_paise, today.produce_subtotal_paise], [1000, 1000, 100, 900]);
});

test('pg: refunds are bucketed by their own IST created day', async () => {
  await fresh.query("UPDATE refunds SET created_at = '2026-12-13T19:30:00Z'::timestamptz WHERE status = 'pending'"); // 14 Dec 01:00 IST
  await fresh.query("UPDATE refunds SET created_at = '2026-12-13T18:00:00Z'::timestamptz WHERE status = 'completed'"); // 13 Dec 23:30 IST
  const d14 = await db.getFinancialSummary({ from: '2026-12-14', to: '2026-12-14' });
  assert.deepEqual([d14.refunds_pending_count, d14.refunds_pending_paise, d14.refunds_completed_count], [1, 7500, 0]);
  const d13 = await db.getFinancialSummary({ from: '2026-12-13', to: '2026-12-13' });
  assert.deepEqual([d13.refunds_pending_count, d13.refunds_completed_count, d13.refunds_completed_paise, d13.refunds_completed_wallet_paise, d13.refunds_completed_manual_paise], [0, 2, 1500, 1000, 500]);
});

test('pg: an empty range returns zeros (no NULLs / NaN) and junk meta values do not break the aggregate', async () => {
  const none = await db.getFinancialSummary({ from: '2020-01-01', to: '2020-01-01' });
  for (const [k, v] of Object.entries(none)) assert.equal(v, 0, k);
  await db.createOrder({
    order_ref: 'FIN2JUNK', phone: '9199992000', meal: 'fresh', service_date: '2026-10-06', delivery_slot: '2026-10-06T09', items: [],
    food_paise: 900, delivery_fee_paise: 100, total_paise: 1000, address: 'x', status: 'pending_payment', source: 'web',
    meta: { cod_due_paise: 'abc', prepaid_paise: '', cod_collected_paise: '12x', wallet_paise: null },
  });
  await db.updateOrderStatus('FIN2JUNK', 'paid', {});
  const all = await db.getFinancialSummary({});
  assert.equal(all.orders_total, 16);
});
