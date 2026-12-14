// Payment security checks (Razorpay): no live network, no real DB. Razorpay API is mocked; WhatsApp runs in dry-run.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-pay-test-'));
const KEY_SECRET = 'unit_test_key_secret';
const WH_SECRET = 'unit_test_webhook_secret';
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: '', REFERRAL_DATABASE_URL: '', FOOD_DATABASE_URL: '',
  DATABASE_PATH: path.join(temp, 'orders.json'),
  WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '',
  RAZORPAY_KEY_ID: 'rzp_test_unit', RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: WH_SECRET,
  ADMIN_TOKEN: 'UNIT_TEST_ONLY',
});

const realFetch = globalThis.fetch;
const razorpayCalls = [];
let rzpSeq = 0;
const remoteOrders = new Map(); // id -> razorpay order entity returned by GET /v1/orders/:id
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith('https://api.razorpay.com/v1/orders')) {
    razorpayCalls.push({ url: u, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    if ((opts.method || 'GET') === 'POST') {
      const b = JSON.parse(opts.body);
      const id = 'order_UNIT' + (++rzpSeq);
      remoteOrders.set(id, { id, amount: b.amount, notes: b.notes, currency: 'INR' });
      return { ok: true, status: 200, json: async () => ({ id, amount: b.amount, currency: 'INR', receipt: b.receipt }) };
    }
    const id = u.split('/').pop();
    const hit = remoteOrders.get(id);
    return hit ? { ok: true, status: 200, json: async () => hit } : { ok: false, status: 404, json: async () => ({}) };
  }
  if (u.startsWith('http://127.0.0.1:')) return realFetch(url, opts);
  throw new Error('Network forbidden in tests: ' + u);
};

const { initDb, getDb } = await import('../src/db.js');
await initDb();
const { config } = await import('../src/config.js');
const { mountPayments } = await import('../src/payments/routes.js');
const express = (await import('express')).default;

const app = express();
app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
mountPayments(app);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;

async function post(url, body, headers = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const res = await realFetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: raw });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
const payParams = (rzpOrderId, payId = 'pay_UNIT1') => ({
  razorpay_order_id: rzpOrderId, razorpay_payment_id: payId,
  razorpay_signature: hmac(KEY_SECRET, rzpOrderId + '|' + payId),
});
const webhook = (event, payload, { sign = true } = {}) => {
  const raw = JSON.stringify({ event, payload });
  return post('/api/razorpay-webhook', raw, sign ? { 'x-razorpay-signature': hmac(WH_SECRET, raw) } : {});
};

let seq = 0;
async function makeOrder(over = {}) {
  const ref = 'FT' + String(++seq).padStart(4, '0');
  await getDb().createOrder({
    order_ref: ref, phone: '919999900000', customer_name: 'Unit Test', meal: 'fresh',
    service_date: '2026-12-20', service_label: 'test slot', delivery_slot: '2026-12-20T09',
    items: [{ code: 'TOM', name: 'Tomato', qty: 1, unit_price_paise: 5000, line_paise: 5000 }],
    dish_code: 'TOM', dish_name: 'Tomato', category: 'veg', qty: 1, unit_price_paise: 5000,
    food_paise: 5000, delivery_zone: 'z1', delivery_fee_paise: 2500, total_paise: 7500,
    address: 'Unit test address, Guntur', status: 'pending_payment', source: 'web', ...over,
  });
  return ref;
}
const getOrder = (ref) => getDb().findOrderByRef(ref);
async function createRzp(ref) {
  const r = await post('/api/create-order', { order_ref: ref });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

test('create-order rejects the amount-only path and never calls Razorpay', async () => {
  const before = razorpayCalls.length;
  for (const body of [{ amount: 100 }, { amount_paise: 100, receipt: 'x' }, {}]) {
    const r = await post('/api/create-order', body);
    assert.equal(r.status, 400);
  }
  assert.equal(razorpayCalls.length, before);
});

test('create-order derives the amount from the order, ignores client amount, and records the binding', async () => {
  const ref = await makeOrder();
  const r = await post('/api/create-order', { order_ref: ref, amount: 100 });
  assert.equal(r.status, 200);
  assert.equal(r.body.amount, 7500);
  assert.equal(razorpayCalls.at(-1).body.amount, 7500);
  const o = await getOrder(ref);
  assert.equal(o.razorpay_order_id, r.body.order_id);
  assert.equal(o.razorpay_order_amount_paise, 7500);
  assert.equal(o.razorpay_orders[r.body.order_id], 7500);
});

test('create-order: unknown order 404, already-paid order 400, retry keeps the earlier Razorpay order id', async () => {
  assert.equal((await post('/api/create-order', { order_ref: 'NOPE0001' })).status, 404);
  const paid = await makeOrder({ status: 'delivered', paid_via: 'admin' });
  assert.equal((await post('/api/create-order', { order_ref: paid })).status, 400);
  const ref = await makeOrder();
  const a = await createRzp(ref), b = await createRzp(ref);
  assert.notEqual(a.order_id, b.order_id);
  const o = await getOrder(ref);
  assert.equal(o.razorpay_order_id, b.order_id);
  assert.deepEqual(Object.keys(o.razorpay_orders).sort(), [a.order_id, b.order_id].sort());
  assert.equal((await getDb().findOrderByRazorpayOrderId(a.order_id)).order_ref, ref);
  assert.equal((await getDb().findOrderByRazorpayOrderId(b.order_id)).order_ref, ref);
  assert.equal(await getDb().findOrderByRazorpayOrderId('order_missing'), null);
});

test('verify-payment rejects a bad signature', async () => {
  const ref = await makeOrder();
  const c = await createRzp(ref);
  const p = payParams(c.order_id);
  const r = await post('/api/verify-payment', { order_ref: ref, ...p, razorpay_signature: 'f'.repeat(64) });
  assert.equal(r.status, 400);
  assert.equal((await getOrder(ref)).status, 'pending_payment');
});

test('verify-payment rejects a validly signed Razorpay order that is not bound to any order (Rs 1 attack)', async () => {
  const victim = await makeOrder();
  // attacker pays a stray Rs 1 Razorpay order that was never bound to an ACR order
  const p = payParams('order_STRAY_100_PAISE', 'pay_STRAY');
  const r = await post('/api/verify-payment', { order_ref: victim, ...p });
  assert.equal(r.status, 400);
  assert.equal((await getOrder(victim)).status, 'pending_payment');
});

test('verify-payment rejects order_ref that does not match the order the Razorpay order is bound to', async () => {
  const a = await makeOrder(), b = await makeOrder();
  const ca = await createRzp(a);
  const r = await post('/api/verify-payment', { order_ref: b, ...payParams(ca.order_id) });
  assert.equal(r.status, 400);
  assert.equal((await getOrder(a)).status, 'pending_payment');
  assert.equal((await getOrder(b)).status, 'pending_payment');
});

test('verify-payment rejects when the bound Razorpay amount no longer matches the amount due', async () => {
  const ref = await makeOrder();
  const c = await createRzp(ref);
  await getDb().patchOrderRevision(ref, { total_paise: 9900 }); // bill revised after the Razorpay order was created
  const r = await post('/api/verify-payment', { order_ref: ref, ...payParams(c.order_id) });
  assert.equal(r.status, 400);
  assert.equal((await getOrder(ref)).status, 'pending_payment');
});

test('verify-payment accepts a valid payment (with or without order_ref) and is idempotent on replay', async () => {
  const ref = await makeOrder();
  const c = await createRzp(ref);
  const p = payParams(c.order_id, 'pay_OK1');
  const r = await post('/api/verify-payment', { order_ref: ref, ...p });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  const o = await getOrder(ref);
  assert.equal(o.status, 'paid');
  assert.equal(o.paid_via, 'razorpay');
  assert.equal(o.razorpay_payment_id, 'pay_OK1');
  const again = await post('/api/verify-payment', p); // no order_ref: resolved purely from razorpay_order_id
  assert.equal(again.status, 200);
  assert.equal(again.body.already, true);
});

test('verify-payment for an order bound before amounts were recorded checks the amount with Razorpay notes', async () => {
  const ref = await makeOrder(), other = await makeOrder();
  await getDb().updateOrderStatus(ref, 'pending_payment', { razorpay_order_id: 'order_LEGACY1' }); // legacy: no amount map
  remoteOrders.set('order_LEGACY1', { id: 'order_LEGACY1', amount: 7500, notes: { order_ref: ref } });
  assert.equal((await post('/api/verify-payment', { order_ref: ref, ...payParams('order_LEGACY1', 'pay_L1') })).status, 200);
  await getDb().updateOrderStatus(other, 'pending_payment', { razorpay_order_id: 'order_LEGACY2' });
  remoteOrders.set('order_LEGACY2', { id: 'order_LEGACY2', amount: 7500, notes: { order_ref: 'SOMEONE_ELSE' } });
  assert.equal((await post('/api/verify-payment', { order_ref: other, ...payParams('order_LEGACY2', 'pay_L2') })).status, 400);
  assert.equal((await getOrder(other)).status, 'pending_payment');
});

test('webhook: missing/invalid signature rejected; payment.authorized is ignored', async () => {
  const ref = await makeOrder();
  const c = await createRzp(ref);
  const entity = { id: 'pay_W1', order_id: c.order_id, amount: 7500, status: 'authorized' };
  assert.equal((await webhook('payment.captured', { payment: { entity } }, { sign: false })).status, 400);
  const auth = await webhook('payment.authorized', { payment: { entity } });
  assert.equal(auth.status, 200);
  assert.ok(auth.body.ignored);
  assert.equal((await getOrder(ref)).status, 'pending_payment');
  // a "captured" event whose entity is not actually captured is ignored too
  const notCaptured = await webhook('payment.captured', { payment: { entity } });
  assert.ok(notCaptured.body.ignored);
  assert.equal((await getOrder(ref)).status, 'pending_payment');
});

test('webhook: payment.captured marks paid via direct razorpay_order_id lookup (no listOrders scan)', async () => {
  const ref = await makeOrder();
  const c = await createRzp(ref);
  const db = getDb();
  const origList = db.listOrders;
  db.listOrders = () => { throw new Error('listOrders must not be used for Razorpay lookups'); };
  try {
    const r = await webhook('payment.captured', { payment: { entity: { id: 'pay_W2', order_id: c.order_id, amount: 7500, status: 'captured' } } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.matched, true);
  } finally { db.listOrders = origList; }
  const o = await getOrder(ref);
  assert.equal(o.status, 'paid');
  assert.equal(o.razorpay_payment_id, 'pay_W2');
});

test('webhook: short-paid captures are ignored, order.paid with full amount is accepted, unknown order is unmatched', async () => {
  const ref = await makeOrder();
  const c = await createRzp(ref);
  const short = await webhook('payment.captured', { payment: { entity: { id: 'pay_S', order_id: c.order_id, amount: 100, status: 'captured' } } });
  assert.equal(short.body.ignored, 'short_paid');
  assert.equal((await getOrder(ref)).status, 'pending_payment');
  const partial = await webhook('order.paid', { order: { entity: { id: c.order_id, amount: 7500, amount_paid: 100 } } });
  assert.ok(partial.body.ignored);
  assert.equal((await getOrder(ref)).status, 'pending_payment');
  const full = await webhook('order.paid', { order: { entity: { id: c.order_id, amount: 7500, amount_paid: 7500 } }, payment: { entity: { id: 'pay_OP' } } });
  assert.equal(full.body.matched, true);
  assert.equal((await getOrder(ref)).status, 'paid');
  const none = await webhook('payment.captured', { payment: { entity: { id: 'pay_X', order_id: 'order_NOT_OURS', amount: 7500, status: 'captured' } } });
  assert.equal(none.body.matched, false);
});

test('payments ledger: verify + webhook replay for the same capture leave exactly one razorpay row', async () => {
  const ref = await makeOrder();
  const c = await createRzp(ref);
  const p = payParams(c.order_id, 'pay_LEDGER1');
  assert.equal((await post('/api/verify-payment', { order_ref: ref, ...p })).status, 200);
  const amount = (await getOrder(ref)).razorpay_order_amount_paise;
  const w = await webhook('payment.captured', { payment: { entity: { id: 'pay_LEDGER1', order_id: c.order_id, amount, status: 'captured' } } });
  assert.equal(w.status, 200, JSON.stringify(w.body));
  await post('/api/verify-payment', p);
  const rows = await getDb().listPaymentsForOrder(ref);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].method, rows[0].source, rows[0].reference, rows[0].razorpay_order_id, rows[0].amount_paise], ['razorpay', 'razorpay_verify', 'pay_LEDGER1', c.order_id, amount]);
  assert.equal((await getOrder(ref)).paid_amount_paise, amount);
});

test('webhook fails closed in production when RAZORPAY_WEBHOOK_SECRET is unset, and accepts unsigned only outside production', async () => {
  const ref = await makeOrder();
  const c = await createRzp(ref);
  const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_P', order_id: c.order_id, amount: 7500, status: 'captured' } } } });
  const saved = { secret: config.razorpayWebhookSecret, prod: config.isProduction };
  try {
    config.razorpayWebhookSecret = ''; config.isProduction = true;
    const r = await post('/api/razorpay-webhook', body);
    assert.equal(r.status, 503);
    assert.equal((await getOrder(ref)).status, 'pending_payment');
    config.isProduction = false; // dev/test convenience only
    assert.equal((await post('/api/razorpay-webhook', body)).status, 200);
    assert.equal((await getOrder(ref)).status, 'paid');
  } finally { config.razorpayWebhookSecret = saved.secret; config.isProduction = saved.prod; }
});

test.after(() => { server.close(); fs.rmSync(temp, { recursive: true, force: true }); });
