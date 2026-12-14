// Item 2.4 on Postgres semantics (in-memory PGlite).
import test from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

const ADMIN_TOKEN = 'unit-test-admin-password-789';
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: 'postgres://unit-test-only/fresh', FOOD_DATABASE_URL: '', REFERRAL_DATABASE_URL: '',
  WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '',
  ADMIN_TOKEN, ADMIN_USER: 'superadmin', ADMIN_SESSION_SECRET: '', WHATSAPP_APP_SECRET: '',
});
delete process.env.DELIVERY_GST_PCT;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, opts);
  throw new Error('Network forbidden in SQL tests: ' + url);
};
const fresh = new PGlite();
await fresh.exec(fs.readFileSync(new URL('../sql/schema.pg.sql', import.meta.url), 'utf8'));
await fresh.exec('ALTER TABLE dishes DROP COLUMN cost_paise;'); // prove the app adds it to an existing DB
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
const setCreated = (ref, at) => fresh.query('UPDATE orders SET created_at = $2::timestamptz WHERE order_ref = $1', [ref, at]);
test('pg: dishes.cost_paise column is added by the app', async () => {
  const c = await fresh.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'dishes' AND column_name = 'cost_paise'");
  if (c.rows.length !== 1) throw new Error('cost_paise column missing');
});
const { mountAdmin } = await import('../src/admin/routes.js');
const { mountRider } = await import('../src/riders/routes.js');
const { issueRiderToken } = await import('../src/riders/session.js');
const { adminMarkPaid } = await import('../src/orders/mark-paid.js');
const { istDateOf } = await import('../src/db/finance-shared.js');
const { defineReportsTests } = await import('./_reports-suite.mjs');
const express = (await import('express')).default;
const app = express();
app.use(express.json({ limit: '1mb' }));
mountAdmin(app);
mountRider(app);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
test.after(() => server.close());
defineReportsTests(test, 'pg', { db: getDb(), base, ADMIN_TOKEN, realFetch, setCreated, adminMarkPaid, issueRiderToken, istDateOf });
