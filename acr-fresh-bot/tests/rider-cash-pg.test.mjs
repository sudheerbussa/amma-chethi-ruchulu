// Item 2.3 on Postgres semantics (in-memory PGlite).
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
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, opts);
  throw new Error('Network forbidden in SQL tests: ' + url);
};
const fresh = new PGlite();
await fresh.exec(fs.readFileSync(new URL('../sql/schema.pg.sql', import.meta.url), 'utf8'));
// Prove the app's additive DDL creates the table on an existing DB that does not have it yet.
await fresh.exec('DROP TABLE rider_settlements;');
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
const { mountAdmin } = await import('../src/admin/routes.js');
const { mountRider } = await import('../src/riders/routes.js');
const { issueRiderToken } = await import('../src/riders/session.js');
const { defineRiderCashTests } = await import('./_rider-cash-suite.mjs');
const express = (await import('express')).default;
const app = express();
app.use(express.json({ limit: '1mb' }));
mountAdmin(app);
mountRider(app);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
test.after(() => server.close());

test('pg: rider_settlements table and indexes are created by the app', async () => {
  const t = await fresh.query("SELECT table_name FROM information_schema.tables WHERE table_name = 'rider_settlements'");
  if (t.rows.length !== 1) throw new Error('rider_settlements missing');
  const ix = (await fresh.query("SELECT indexname FROM pg_indexes WHERE tablename = 'rider_settlements'")).rows.map((r) => r.indexname);
  for (const n of ['idx_rider_settlements_date', 'idx_rider_settlements_rider']) if (!ix.includes(n)) throw new Error('missing ' + n);
});
defineRiderCashTests(test, 'pg', { db: getDb(), base, ADMIN_TOKEN, realFetch, issueRiderToken });
