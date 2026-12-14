// Item 2.3 on the JSON store.
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-rcash-test-'));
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
defineRiderCashTests(test, 'json', { db: getDb(), base, ADMIN_TOKEN, realFetch, issueRiderToken });
