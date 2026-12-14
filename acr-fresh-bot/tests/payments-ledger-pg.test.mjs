// Item 2.1 on Postgres semantics (in-memory PGlite): ledger tables, idempotency, auto refunds, wallet credit.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: 'postgres://unit-test-only/fresh', FOOD_DATABASE_URL: '',
  REFERRAL_DATABASE_URL: 'postgres://unit-test-only/referrals',
  WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '',
});
globalThis.fetch = async () => { throw new Error('Network forbidden in SQL tests'); };
const fresh = new PGlite();
await fresh.exec(fs.readFileSync(new URL('../sql/schema.pg.sql', import.meta.url), 'utf8'));
// Prove the app's additive DDL creates the ledger on an existing DB that does not have it yet.
await fresh.exec('DROP TABLE payments; DROP TABLE refunds;');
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
const { applyOrderStatus } = await import('../src/orders/status.js');
const { adminMarkPaid } = await import('../src/orders/mark-paid.js');
const { completeRefund } = await import('../src/orders/refunds.js');
const { walletBalancePaise, walletCreditForRefund } = await import('../src/referrals.js');

let seq = 0;
async function mkOrder(meta = {}, status = 'pending_payment') {
  const ref = 'FPL' + String(++seq).padStart(4, '0');
  await db.createOrder({
    order_ref: ref, phone: '9199999' + String(10000 + seq), meal: 'fresh', service_date: '2026-12-20', delivery_slot: '2026-12-20T09',
    items: [], food_paise: 5000, delivery_fee_paise: 2500, total_paise: 7500, address: 'Unit test address, Guntur',
    status, source: 'web', meta,
  });
  return ref;
}

test('pg: payments and refunds tables + indexes are created by the app', async () => {
  const t = await fresh.query("SELECT table_name FROM information_schema.tables WHERE table_name IN ('payments','refunds') ORDER BY 1");
  assert.deepEqual(t.rows.map((r) => r.table_name), ['payments', 'refunds']);
  const ix = await fresh.query("SELECT indexname FROM pg_indexes WHERE tablename IN ('payments','refunds') ORDER BY 1");
  const names = ix.rows.map((r) => r.indexname);
  for (const n of ['idx_payments_order_ref', 'idx_payments_created_at', 'idx_refunds_order_ref', 'idx_refunds_status', 'uniq_payments_order_reference', 'uniq_payments_razorpay_order']) {
    assert.ok(names.includes(n), n);
  }
});

test('pg: Razorpay verify + webhook replays never duplicate a payment row', async () => {
  const ref = await mkOrder();
  const a = await db.recordPayment({ order_ref: ref, amount_paise: 7500, method: 'razorpay', source: 'razorpay_verify', reference: 'pay_X', razorpay_order_id: 'order_X' });
  const b = await db.recordPayment({ order_ref: ref, amount_paise: 7500, method: 'razorpay', source: 'razorpay_webhook', reference: 'pay_X', razorpay_order_id: 'order_X' });
  const c = await db.recordPayment({ order_ref: ref, amount_paise: 7500, method: 'razorpay', source: 'razorpay_webhook', razorpay_order_id: 'order_X' });
  assert.deepEqual([a.duplicate, b.duplicate, c.duplicate], [false, true, true]);
  assert.equal(b.payment.id, a.payment.id);
  assert.equal((await db.listPaymentsForOrder(ref)).length, 1);
  assert.equal((await db.listPayments({ order_ref: ref, method: 'razorpay' })).length, 1);
  await assert.rejects(() => db.recordPayment({ order_ref: ref, amount_paise: -5, method: 'upi', source: 'admin_mark_paid' }));
});

test('pg: Mark paid keeps the COD trail and records a cash payment', async () => {
  const ref = await mkOrder({ payment_method: 'cod', paid_via: 'cod_pending', cod_due_paise: 7500, prepaid_paise: 0 }, 'paid');
  const r = await adminMarkPaid(ref, { method: 'cash', amount_paise: 7500, reference: 'door', notify: false });
  assert.equal(r.ok, true);
  const o = await db.findOrderByRef(ref);
  assert.deepEqual([o.cod_original_due_paise, o.cod_collected_paise, o.cod_due_paise, o.paid_via, o.payment_reference], [7500, 7500, 0, 'admin', 'door']);
  const p = await db.listPaymentsForOrder(ref);
  assert.deepEqual([p.length, p[0].method, p[0].source], [1, 'cash', 'admin_mark_paid']);
});

test('pg: cancel paid → pending refund (once); unpaid COD → none; refund via wallet credits balance once', async () => {
  const ref = await mkOrder();
  const paid = await adminMarkPaid(ref, { method: 'upi', amount_paise: 7500, reference: 'UTR-PG1', notify: false });
  assert.equal(paid.ok, true);
  await applyOrderStatus(ref, 'cancelled', { notifyCustomer: false, notifyOps: false });
  await applyOrderStatus(ref, 'cancelled', { notifyCustomer: false, notifyOps: false });
  const refunds = await db.listRefundsForOrder(ref);
  assert.equal(refunds.length, 1);
  assert.deepEqual([refunds[0].status, refunds[0].amount_paise, refunds[0].source_key], ['pending', 7500, 'cancel']);
  assert.equal((await db.listRefunds({ status: 'pending' })).length >= 1, true);

  const cod = await mkOrder({ payment_method: 'cod', paid_via: 'cod_pending', cod_due_paise: 7500, prepaid_paise: 0 }, 'paid');
  await applyOrderStatus(cod, 'cancelled', { notifyCustomer: false, notifyOps: false });
  assert.equal((await db.listRefundsForOrder(cod)).length, 0);

  const phone = (await db.findOrderByRef(ref)).phone;
  const before = await walletBalancePaise(phone);
  const done = await completeRefund(refunds[0].id, { method: 'wallet', by: 'unit-test' });
  assert.equal(done.ok, true, done.error);
  assert.equal(done.refund.status, 'completed');
  assert.equal(done.refund.method, 'wallet');
  assert.equal(done.wallet.credited, true);
  const after = await walletBalancePaise(phone);
  assert.equal(after - before, 7500);
  const twice = await completeRefund(refunds[0].id, { method: 'wallet' });
  assert.equal(twice.ok, false);
  assert.equal(twice.status, 409);
  const replay = await walletCreditForRefund({ phone, amount_paise: 7500, order_ref: ref, refund_id: refunds[0].id });
  assert.equal(replay.already, true, 'ledger is idempotent per refund id');
  assert.equal(await walletBalancePaise(phone), after);
});

test('pg: refund via UPI completes once; updateRefund respects expectStatus', async () => {
  const ref = await mkOrder();
  const { refund } = await db.createRefund({ order_ref: ref, phone: '919999912345', amount_paise: 1000, reason: 'unit', source_key: 'k1' });
  const dup = await db.createRefund({ order_ref: ref, amount_paise: 1000, source_key: 'k1' });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.refund.id, refund.id);
  const done = await completeRefund(refund.id, { method: 'upi', reference: 'UTR-RF' });
  assert.equal(done.ok, true);
  assert.equal(done.refund.reference, 'UTR-RF');
  assert.ok(done.refund.completed_at);
  assert.equal(await db.updateRefund(refund.id, { status: 'dismissed' }, { expectStatus: 'pending' }), null);
  assert.equal((await db.getRefund(refund.id)).status, 'completed');
});


test('pg: customer ledger includes wallet balance and history when the wallet DB is configured (Item 2.4)', async () => {
  const { buildCustomerLedger } = await import('../src/reports/reports.js');
  const orders = await db.listOrdersInRange({});
  const withRefund = [];
  for (const o of orders) if ((await db.listRefundsForOrder(o.order_ref)).some((r) => r.status === 'completed' && r.method === 'wallet')) withRefund.push(o);
  assert.ok(withRefund.length >= 1);
  const phone = withRefund[0].phone;
  const l = await buildCustomerLedger(phone.slice(2));
  assert.equal(l.wallet.configured, true);
  assert.equal(l.wallet.balance_paise, await walletBalancePaise(phone));
  assert.ok(l.wallet.balance_paise >= 7500);
  const credit = l.wallet.entries.find((e) => e.kind === 'refund_credit');
  assert.ok(credit && credit.delta_paise === 7500 && /^\d{4}-/.test(credit.created_at));
  assert.equal(l.totals.wallet_balance_paise, l.wallet.balance_paise);
});

