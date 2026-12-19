// Regression: web checkout sending lat/lng null / "" / 0 must NOT become a (0, 0) GPS pin.
// No live network, no real DB (JSON store in a temp dir), no WhatsApp sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-null-pin-test-'));
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: '', REFERRAL_DATABASE_URL: '', FOOD_DATABASE_URL: '',
  DATABASE_PATH: path.join(temp, 'orders.json'),
  WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '',
  ADMIN_TOKEN: 'unit-test-admin-password-789', ADMIN_USER: 'superadmin', ADMIN_SESSION_SECRET: '', WHATSAPP_APP_SECRET: '',
  KITCHEN_LAT: '16.2921101', KITCHEN_LNG: '80.4462762', MAX_DELIVERY_KM: '12', BYPASS_CUTOFFS: '1',
});
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, opts);
  throw new Error('Network forbidden in tests: ' + url);
};

const { initDb, getDb } = await import('../src/db.js');
await initDb();
const zones = await import('../src/delivery-zones.js');
const { assessLocation } = await import('../src/location-review.js');
const { orderPinCoords, orderPinUrl } = await import('../src/ops-notify.js');
const { mountStorefront } = await import('../src/storefront/routes.js');
const express = (await import('express')).default;

const app = express();
app.use(express.json({ limit: '1mb' }));
mountStorefront(app);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
test.after(() => server.close());

async function api(method, p, body, headers = {}) {
  const res = await realFetch(base + p, {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

let slotId;
let item;
async function setup() {
  if (slotId) return;
  const slots = await api('GET', '/api/storefront/slots');
  slotId = (slots.body.slots || slots.body.days?.flatMap((d) => d.slots) || [])[0]?.id;
  const m = await api('GET', '/api/storefront/menu');
  item = m.body.items.find((i) => i.active !== false && !i.out_of_stock);
  assert.ok(slotId && item);
}
let n = 0;
async function place(extra) {
  await setup();
  n += 1;
  const body = {
    phone: '98765000' + String(10 + n), customer_name: 'Test', delivery_slot: slotId,
    address: 'Door 1, Test Street, Guntur', payment: 'unpaid', delivery_zone: 'z1',
    items: [item.sizes_kg?.length ? { code: item.code, pack_kg: item.sizes_kg[0], qty: 2 } : { code: item.code, qty: 2 }],
    ...extra,
  };
  const r = await api('POST', '/api/storefront/checkout', body, { 'X-Forwarded-For': '10.1.0.' + n });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  return getDb().findOrderByRef(r.body.order_ref);
}

function assertNoPinOrder(o) {
  assert.equal(o.address, 'Door 1, Test Street, Guntur');
  assert.doesNotMatch(o.address, /q=0,0|maps\.google|Pin shows/);
  assert.equal(o.location_review_needed, true);
  assert.equal(o.location_review_code, 'no_pin');
  assert.equal(o.location_review_km ?? null, null);
  assert.equal(o.delivery_lat ?? o.meta?.delivery_lat ?? null, null);
  assert.equal(o.delivery_lng ?? o.meta?.delivery_lng ?? null, null);
  assert.equal(o.delivery_zone, 'z1');
  assert.equal(o.delivery_fee_paise, zones.zoneFeePaise('z1'));
}

for (const [label, pin] of [
  ['null', { lat: null, lng: null }],
  ['empty string', { lat: '', lng: '' }],
  ['zero', { lat: 0, lng: 0 }],
  ['zero string', { lat: '0', lng: '0' }],
]) {
  test('checkout: lat/lng ' + label + ' is treated as no pin (never q=0,0)', async () => {
    assertNoPinOrder(await place(pin));
  });
}

test('checkout: out-of-range coordinates are treated as no pin', async () => {
  assertNoPinOrder(await place({ lat: 116.2, lng: 80.4 }));
});

test('checkout: a real Guntur pin still works', async () => {
  const o = await place({ lat: 16.2925, lng: 80.4465, delivery_zone: undefined });
  assert.equal(o.delivery_zone, 'z1');
  assert.equal(o.location_review_needed, false);
  assert.match(o.address, /maps\.google\.com\/\?q=16\.2925,80\.4465/);
});

test('checkout: a real far pin is flagged outside_service_area without warning text in the address', async () => {
  const o = await place({ lat: 16.2428, lng: 80.644, delivery_zone: 'z2' });
  assert.equal(o.location_review_code, 'outside_service_area');
  assert.ok(o.location_review_km > 15);
  assert.match(o.address, /maps\.google\.com\/\?q=16\.2428,80\.644/);
  assert.doesNotMatch(o.address, /Pin shows/);
});

test('assessLocation: (0, 0) is no_pin', () => {
  assert.equal(assessLocation(0, 0).code, 'no_pin');
  assert.equal(assessLocation('0', '0').code, 'no_pin');
  assert.equal(assessLocation(16.2925, 80.4465).needed, false);
});

test('orderPinCoords / orderPinUrl: null, blank and (0, 0) give no pin', () => {
  for (const v of [null, undefined, '', '  ']) {
    assert.equal(orderPinCoords({ delivery_lat: v, delivery_lng: v }), null);
    assert.equal(orderPinUrl({ delivery_lat: v, delivery_lng: v }), null);
  }
  assert.equal(orderPinCoords({ delivery_lat: 0, delivery_lng: 0 }), null);
  assert.deepEqual(orderPinCoords({ delivery_lat: 16.2925, delivery_lng: 80.4465 }), { lat: 16.2925, lng: 80.4465 });
});

test('saved addresses: q=0,0 in old address text is not recovered as a pin', async () => {
  const phone = '919000000001';
  await getDb().saveCustomerAddress(phone, { text: 'Door 2, Test Lane\n📍 https://maps.google.com/?q=0,0' });
  const r = await api('GET', '/api/storefront/addresses?phone=' + phone);
  assert.equal(r.status, 200);
  for (const a of r.body.addresses || []) {
    assert.equal(a.has_pin, false);
    assert.equal(a.lat, null);
  }
});

test('website + admin UI: checkout omits missing pin; admin pin link ignores null / (0, 0)', () => {
  const page = fs.readFileSync(path.join(ROOT, 'public/fresh/index.html'), 'utf8');
  assert.match(page, /hasCheckoutPin\(\) \? \{ lat: Number\(state\.lat\), lng: Number\(state\.lng\) \} : \{\}/);
  assert.doesNotMatch(page, /\n\s+lat: state\.lat,\n\s+lng: state\.lng,/);
  const admin = fs.readFileSync(path.join(ROOT, 'public/admin.html'), 'utf8');
  assert.match(admin, /if \(lat === 0 && lng === 0\) return null;/);
});
