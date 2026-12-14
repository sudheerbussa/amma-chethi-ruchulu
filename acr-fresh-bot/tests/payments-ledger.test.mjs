// Item 2.1: payments ledger, Mark paid with mode/amount/reference, refunds (manual UPI / cash / wallet).
// JSON store in a temp dir; no network; WhatsApp in dry-run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-ledger-test-'));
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
const { applyOrderStatus } = await import('../src/orders/status.js');
const { autoRefundOnRevision, collectedPaise } = await import('../src/orders/refunds.js');
const express = (await import('express')).default;

const app = express();
app.use(express.json({ limit: '1mb' }));
mountAdmin(app);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
test.after(() => server.close());

const AUTH = { Authorization: 'Bearer ' + ADMIN_TOKEN };
async function api(method, p, body, headers = AUTH) {
  const res = await realFetch(base + p, {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
let seq = 0;
async function mkOrder(extra = {}) {
  const ref = 'FLT' + String(++seq).padStart(4, '0');
  await db.createOrder({
    order_ref: ref, phone: '91999990' + String(1000 + seq), meal: 'fresh', service_date: '2026-12-20', delivery_slot: '2026-12-20T09',
    items: [], food_paise: 5000, delivery_fee_paise: 2500, total_paise: 7500, address: 'Unit test address, Guntur',
    status: 'pending_payment', source: 'web', meta: {}, ...extra,
  });
  return ref;
}

test('recordPayment: validation + idempotent on order_ref + reference and on Razorpay order id', async () => {
  const ref = await mkOrder();
  const a = await db.recordPayment({ order_ref: ref, amount_paise: 7500, method: 'razorpay', source: 'razorpay_verify', reference: 'pay_1', razorpay_order_id: 'order_1' });
  assert.equal(a.duplicate, false);
  assert.equal(a.payment.status, 'captured');
  const replay = await db.recordPayment({ order_ref: ref, amount_paise: 7500, method: 'razorpay', source: 'razorpay_webhook', reference: 'pay_1', razorpay_order_id: 'order_1' });
  assert.equal(replay.duplicate, true);
  const noPayId = await db.recordPayment({ order_ref: ref, amount_paise: 7500, method: 'razorpay', source: 'razorpay_webhook', razorpay_order_id: 'order_1' });
  assert.equal(noPayId.duplicate, true);
  assert.equal((await db.listPaymentsForOrder(ref)).length, 1);
  await assert.rejects(() => db.recordPayment({ order_ref: ref, amount_paise: 0, method: 'upi', source: 'admin_mark_paid' }));
  await assert.rejects(() => db.recordPayment({ order_ref: ref, amount_paise: 100, method: 'bitcoin', source: 'admin_mark_paid' }));
  await assert.rejects(() => db.recordPayment({ order_ref: ref, amount_paise: 100, method: 'upi', source: 'nope' }));
});

test('payments/refunds endpoints need admin auth', async () => {
  assert.equal((await api('GET', '/admin/api/payments', null, {})).status, 401);
  assert.equal((await api('GET', '/admin/api/refunds', null, {})).status, 401);
  assert.equal((await api('POST', '/admin/api/refunds/1/complete', { method: 'upi' }, {})).status, 401);
  assert.equal((await api('GET', '/admin/api/payments?token=' + ADMIN_TOKEN, null, {})).status, 401);
  const ok = await api('GET', '/admin/api/payments');
  assert.equal(ok.status, 200);
  assert.ok(Array.isArray(ok.body.payments));
  const rf = await api('GET', '/admin/api/refunds?status=pending');
  assert.equal(rf.status, 200);
  assert.equal(rf.body.wallet_available, false);
});

test('Mark paid records mode / amount / reference; legacy body still works', async () => {
  const ref = await mkOrder();
  const r = await api('POST', '/admin/api/orders/' + ref + '/status', { status: 'paid', notify: false, method: 'upi', amount_rupees: 75, reference: 'UTR123456' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const o = await db.findOrderByRef(ref);
  assert.equal(o.status, 'paid');
  assert.equal(o.meta.paid_method ?? o.paid_method, 'upi');
  assert.equal(o.meta.payment_reference ?? o.payment_reference, 'UTR123456');
  assert.equal(o.meta.paid_amount_paise ?? o.paid_amount_paise, 7500);
  const pays = await db.listPaymentsForOrder(ref);
  assert.equal(pays.length, 1);
  assert.deepEqual([pays[0].method, pays[0].source, pays[0].amount_paise, pays[0].reference], ['upi', 'admin_mark_paid', 7500, 'UTR123456']);
  // second click is a no-op (already paid), no duplicate row
  const again = await api('POST', '/admin/api/orders/' + ref + '/mark-paid', { method: 'upi', amount_rupees: 75 });
  assert.equal(again.body.skipped, true);
  assert.equal((await db.listPaymentsForOrder(ref)).length, 1);

  const legacy = await mkOrder();
  const l = await api('POST', '/admin/api/orders/' + legacy + '/status', { status: 'paid', notify: false });
  assert.equal(l.status, 200);
  const lp = await db.listPaymentsForOrder(legacy);
  assert.deepEqual([lp[0].method, lp[0].amount_paise], ['upi', 7500]);
});

test('Mark paid on an open COD keeps the COD trail (original due, collected, via, reference)', async () => {
  const ref = await mkOrder({ status: 'paid', payment_method: 'cod', paid_via: 'cod_pending', cod_due_paise: 7500, prepaid_paise: 0 });
  const r = await api('POST', '/admin/api/orders/' + ref + '/mark-paid', { method: 'cash', amount_rupees: 70, notes: 'customer paid 70, 5 short' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const o = await db.findOrderByRef(ref);
  const m = { ...o.meta, ...o };
  assert.equal(o.status, 'paid');
  assert.equal(m.cod_original_due_paise, 7500);
  assert.equal(m.cod_collected_paise, 7000);
  assert.equal(m.cod_collected_via, 'cash');
  assert.equal(m.cod_due_paise, 0);
  assert.equal(m.paid_via, 'admin');
  assert.equal(m.paid_amount_paise, 7000);
  assert.ok(m.cash_confirmed_at);
  assert.equal(m.payment_method, 'cod', 'COD order keeps its payment method');
  const pays = await db.listPaymentsForOrder(ref);
  assert.deepEqual([pays[0].method, pays[0].amount_paise], ['cash', 7000]);
});

test('Cancelling a paid order creates ONE pending refund; unpaid COD cancel creates none', async () => {
  const ref = await mkOrder();
  await api('POST', '/admin/api/orders/' + ref + '/mark-paid', { method: 'upi', amount_rupees: 75, reference: 'UTR-C1', notify: false });
  const c = await api('POST', '/admin/api/orders/' + ref + '/status', { status: 'cancelled', notify: false });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  let refunds = await db.listRefundsForOrder(ref);
  assert.equal(refunds.length, 1);
  assert.deepEqual([refunds[0].status, refunds[0].method, refunds[0].amount_paise], ['pending', 'pending', 7500]);
  await applyOrderStatus(ref, 'cancelled', { notifyCustomer: false, notifyOps: false }); // replay: skipped
  refunds = await db.listRefundsForOrder(ref);
  assert.equal(refunds.length, 1);

  const cod = await mkOrder({ status: 'paid', payment_method: 'cod', paid_via: 'cod_pending', cod_due_paise: 7500, prepaid_paise: 0 });
  await applyOrderStatus(cod, 'cancelled', { notifyCustomer: false, notifyOps: false });
  assert.equal((await db.listRefundsForOrder(cod)).length, 0, 'no refund when ₹0 was collected');

  const legacy = await mkOrder({ status: 'paid', paid_via: 'razorpay', razorpay_payment_id: 'pay_old', payment_method: 'online', paid_at: new Date().toISOString() });
  await applyOrderStatus(legacy, 'cancelled', { notifyCustomer: false, notifyOps: false });
  const lr = await db.listRefundsForOrder(legacy);
  assert.equal(lr.length, 1, 'pre-ledger Razorpay order still gets a refund');
  assert.equal(lr[0].amount_paise, 7500);
  assert.equal(collectedPaise({ total_paise: 7500, payment_method: 'cod', cod_due_paise: 7500 }, []), 0);
});

test('Refund complete via UPI/Cash; double-complete and dismiss-after-complete are rejected', async () => {
  const ref = await mkOrder();
  const add = await api('POST', '/admin/api/refunds', { order_ref: ref, amount_rupees: 20, reason: 'damaged tomatoes' });
  assert.equal(add.status, 200, JSON.stringify(add.body));
  const id = add.body.refund.id;
  const bad = await api('POST', '/admin/api/refunds/' + id + '/complete', { method: 'razorpay' });
  assert.equal(bad.status, 400);
  const done = await api('POST', '/admin/api/refunds/' + id + '/complete', { method: 'upi', reference: 'UTR-R1' });
  assert.equal(done.status, 200);
  assert.deepEqual([done.body.refund.status, done.body.refund.method, done.body.refund.reference], ['completed', 'upi', 'UTR-R1']);
  assert.ok(done.body.refund.completed_at);
  assert.equal((await api('POST', '/admin/api/refunds/' + id + '/complete', { method: 'cash' })).status, 409);
  assert.equal((await api('POST', '/admin/api/refunds/' + id + '/dismiss', { reason: 'x' })).status, 409);

  const add2 = await api('POST', '/admin/api/refunds', { order_ref: ref, amount_rupees: 5 });
  const cash = await api('POST', '/admin/api/refunds/' + add2.body.refund.id + '/complete', { method: 'cash' });
  assert.equal(cash.body.refund.method, 'cash');

  const add3 = await api('POST', '/admin/api/refunds', { order_ref: ref, amount_rupees: 5 });
  const dis = await api('POST', '/admin/api/refunds/' + add3.body.refund.id + '/dismiss', { reason: 'customer declined' });
  assert.equal(dis.body.refund.status, 'dismissed');
  assert.equal((await api('POST', '/admin/api/refunds', { order_ref: 'NOPE1', amount_rupees: 5 })).status, 404);
  assert.equal((await api('POST', '/admin/api/refunds', { order_ref: ref, amount_rupees: 0 })).status, 400);
  const list = await api('GET', '/admin/api/refunds?status=completed');
  assert.ok(list.body.refunds.every((r) => r.status === 'completed'));
});

test('Wallet completion without a wallet DB fails cleanly and leaves the refund pending', async () => {
  const ref = await mkOrder();
  const add = await api('POST', '/admin/api/refunds', { order_ref: ref, amount_rupees: 10 });
  const r = await api('POST', '/admin/api/refunds/' + add.body.refund.id + '/complete', { method: 'wallet' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /not configured/i);
  assert.equal((await db.getRefund(add.body.refund.id)).status, 'pending');
});

test('Revision refund is idempotent per revision key; payments list filters work', async () => {
  const ref = await mkOrder();
  const a = await autoRefundOnRevision({ order_ref: ref, phone: '919999900009' }, 1500, 'rev-1');
  const b = await autoRefundOnRevision({ order_ref: ref, phone: '919999900009' }, 1500, 'rev-1');
  assert.ok(a);
  assert.equal(b, null);
  assert.equal((await db.listRefundsForOrder(ref)).length, 1);
  const cashOnly = await api('GET', '/admin/api/payments?method=cash');
  assert.ok(cashOnly.body.payments.length >= 1);
  assert.ok(cashOnly.body.payments.every((p) => p.method === 'cash'));
});
