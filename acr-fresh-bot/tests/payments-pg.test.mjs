// Postgres semantics of findOrderByRazorpayOrderId, run against in-memory PGlite (no production DB, no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: 'postgres://unit-test-only/fresh', FOOD_DATABASE_URL: '', REFERRAL_DATABASE_URL: '', WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '' });
globalThis.fetch = async () => { throw new Error('Network forbidden in SQL tests'); };
const fresh = new PGlite();
await fresh.exec(fs.readFileSync(new URL('../sql/schema.pg.sql', import.meta.url), 'utf8'));
pg.Pool = class {
  async query(sql, params = []) { const r = await fresh.query(sql, params); return { ...r, rowCount: r.affectedRows ?? r.rows.length }; }
  async connect() { return { query: this.query.bind(this), release() {} }; }
  async end() {}
};
const { initDb, getDb } = await import('../src/db.js');
await initDb();
const db = getDb();
const mk = (ref) => db.createOrder({
  order_ref: ref, phone: '919999900001', meal: 'fresh', service_date: '2026-12-20', delivery_slot: '2026-12-20T09',
  items: [], food_paise: 5000, delivery_fee_paise: 2500, total_paise: 7500, address: 'Unit test address, Guntur',
  status: 'pending_payment', source: 'web', meta: {},
});

test('pg: findOrderByRazorpayOrderId matches latest id and any id in razorpay_orders, and nothing else', async () => {
  await mk('FPG0001'); await mk('FPG0002');
  await db.updateOrderStatus('FPG0001', 'pending_payment', { razorpay_order_id: 'order_B', razorpay_order_amount_paise: 7500, razorpay_orders: { order_A: 7500, order_B: 7500 } });
  await db.updateOrderStatus('FPG0002', 'pending_payment', { razorpay_order_id: 'order_LEGACY' }); // legacy, no map
  assert.equal((await db.findOrderByRazorpayOrderId('order_B')).order_ref, 'FPG0001');
  assert.equal((await db.findOrderByRazorpayOrderId('order_A')).order_ref, 'FPG0001');
  const o = await db.findOrderByRazorpayOrderId('order_A');
  assert.equal(o.razorpay_orders.order_A, 7500);
  assert.equal((await db.findOrderByRazorpayOrderId('order_LEGACY')).order_ref, 'FPG0002');
  assert.equal(await db.findOrderByRazorpayOrderId('order_nope'), null);
  assert.equal(await db.findOrderByRazorpayOrderId(''), null);
});
