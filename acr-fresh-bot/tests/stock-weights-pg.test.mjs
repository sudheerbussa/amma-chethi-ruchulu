// Item 3.2 on Postgres semantics (in-memory PGlite for orders + wallet).
import test from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

const ADMIN_TOKEN = 'unit-test-admin-password-320';
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: 'postgres://unit-test-only/fresh', FOOD_DATABASE_URL: '', REFERRAL_DATABASE_URL: 'postgres://unit-test-only/referrals',
  WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '',
  ADMIN_TOKEN, ADMIN_USER: 'superadmin', ADMIN_SESSION_SECRET: '', WHATSAPP_APP_SECRET: '',
  KITCHEN_LAT: '16.2921101', KITCHEN_LNG: '80.4462762', MAX_DELIVERY_KM: '12', BYPASS_CUTOFFS: '1',
});
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, opts);
  throw new Error('Network forbidden in tests: ' + url);
};
const ref = new PGlite();
await ref.exec(fs.readFileSync(new URL('../sql/schema.pg.sql', import.meta.url), 'utf8'));
await ref.exec('ALTER TABLE dishes DROP COLUMN stock_qty;'); // prove the app adds it to an existing DB
const wrap = (r) => ({ ...r, rowCount: r.affectedRows ?? r.rows.length });
pg.Pool = class {
  async query(sql, params = []) {
    if (!params.length && String(sql).trim().replace(/;\s*$/, '').includes(';')) {
      const rs = await ref.exec(sql);
      return wrap(rs[rs.length - 1] || { rows: [] });
    }
    return wrap(await ref.query(sql, params));
  }
  async connect() { return { query: this.query.bind(this), release() {} }; }
  async end() {}
  on() {}
};
const { initDb, getDb } = await import('../src/db.js');
await initDb();
const { mountStorefront } = await import('../src/storefront/routes.js');
const { mountAdmin } = await import('../src/admin/routes.js');
const { finalizeOrderForTests } = await import('../src/handlers/message.js');
const { applyOrderStatus } = await import('../src/orders/status.js');
const { adminMarkPaid } = await import('../src/orders/mark-paid.js');
const { restoreOrderStock } = await import('../src/orders/stock.js');
const { computeMargins } = await import('../src/reports/costing.js');
const { walletBalancePaise } = await import('../src/referrals.js');
const { defineStockWeightTests } = await import('./_stock-weight-suite.mjs');
const express = (await import('express')).default;
const app = express();
app.use(express.json({ limit: '1mb' }));
mountStorefront(app);
mountAdmin(app);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
test.after(() => server.close());
defineStockWeightTests(test, 'pg', { db: getDb(), base, ADMIN_TOKEN, realFetch, applyOrderStatus, finalizeOrder: finalizeOrderForTests, adminMarkPaid, walletBalancePaise, restoreOrderStock, computeMargins });
