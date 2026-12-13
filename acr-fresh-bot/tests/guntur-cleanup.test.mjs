// Item 1.4: Guntur-only cleanup, one delivery-fee source, and "never block, flag for review" checkout.
// No live network, no real DB (JSON store in a temp dir).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-guntur-test-'));
const ADMIN_TOKEN = 'unit-test-admin-password-456';
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: '', REFERRAL_DATABASE_URL: '', FOOD_DATABASE_URL: '',
  DATABASE_PATH: path.join(temp, 'orders.json'),
  WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '',
  ADMIN_TOKEN, ADMIN_USER: 'superadmin', ADMIN_SESSION_SECRET: '', WHATSAPP_APP_SECRET: '',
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
const menu = await import('../src/menu.js');
const geo = await import('../src/geo.js');
const { assessLocation, locationReviewMeta } = await import('../src/location-review.js');
const { mountStorefront } = await import('../src/storefront/routes.js');
const { mountAdmin } = await import('../src/admin/routes.js');
const express = (await import('express')).default;

const app = express();
app.use(express.json({ limit: '1mb' }));
mountStorefront(app);
mountAdmin(app);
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
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, name.name);
    if (name.isDirectory()) walk(p, out);
    else if (/\.(js|mjs|cjs|html|css|json|txt|md|svg)$/i.test(name.name)) out.push(p);
  }
  return out;
}

// ---------- (a) no Tenali left in runtime copy ----------
test('(a) no Tenali / తెనాలి / Tenali PIN codes anywhere in src/ or public/', () => {
  const re = /tenali|తెనాలి|522201|522202/i;
  const hits = [];
  for (const dir of ['src', 'public']) {
    for (const f of walk(path.join(ROOT, dir))) {
      if (re.test(fs.readFileSync(f, 'utf8'))) hits.push(path.relative(ROOT, f));
    }
  }
  assert.deepEqual(hits, []);
});

test('(a) referral share message is Guntur / ACR Fresh only (no Food link, no old city)', async () => {
  const { referralShareMessage } = await import('../src/referrals.js');
  const msg = referralShareMessage({ code: 'ABC123', settings: { friend_discount_paise: 5000, min_order_paise: 30000 } });
  assert.match(msg, /Guntur/);
  assert.match(msg, /ACR Fresh/);
  assert.doesNotMatch(msg, /tenali|తెనాలి/i);
  assert.doesNotMatch(msg, /ACR Food|🍛/);
  assert.match(msg, /wa\.me\/\d+\?text=Hi%20ABC123/);
});

// ---------- (b) one delivery-fee table ----------
test('(b) Guntur bands are exact and shared by menu, geo, admin API and storefront API', async () => {
  const expected = [
    { id: 'z1', title: '0–2 km', fee_paise: 2500 },
    { id: 'z2', title: '2–4 km', fee_paise: 3500 },
    { id: 'z3', title: 'Above 4 km', fee_paise: 5000 },
  ];
  assert.deepEqual(zones.DELIVERY_ZONES.map(({ id, title, fee_paise }) => ({ id, title, fee_paise })), expected);
  assert.equal(menu.DELIVERY_ZONES, zones.DELIVERY_ZONES, 'menu.js re-exports the canonical table');
  for (const z of expected) {
    assert.equal(geo.zoneFeePaise(z.id), z.fee_paise);
    assert.equal(geo.zoneBandLabel(z.id), z.title);
    assert.equal(menu.deliveryFeePaise(z.id, 0), z.fee_paise);
  }
  const admin = await api('GET', '/admin/api/delivery-settings', null, { Authorization: 'Bearer ' + ADMIN_TOKEN });
  assert.equal(admin.status, 200);
  assert.deepEqual(admin.body.zones, expected);
  const sf = await api('GET', '/api/storefront/menu');
  assert.equal(sf.status, 200);
  assert.deepEqual(sf.body.deliveryZones.map(({ id, title, fee_paise }) => ({ id, title, fee_paise })), expected);
  assert.deepEqual(sf.body.deliveryZones, zones.publicDeliveryZones());
  assert.equal(sf.body.servingArea.notice, 'Currently serving Guntur only');
});

test('(b) no hard-coded fee / band literals left in WhatsApp, admin, payments or storefront code', () => {
  const files = ['src/handlers/message.js', 'src/admin/routes.js', 'src/payments/routes.js', 'src/storefront/routes.js', 'src/menu.js', 'src/geo.js', 'public/fresh/index.html'];
  for (const f of files) {
    const s = read(f);
    assert.doesNotMatch(s, /₹\s?(25|35|50)\b/, f + ' has a hard-coded zone fee');
    assert.doesNotMatch(s, /Above 6 km|6e3|fee_paise:\s*(2500|3500|5000)/, f + ' has a hard-coded zone table');
    assert.doesNotMatch(s, /'0–2 km'|'2–4 km'|'Above 4 km'/, f + ' hard-codes a band label');
  }
});

// ---------- (c) geo bands ----------
test('(c) geo band boundaries and service radius', () => {
  const cases = [[0, 'z1'], [2, 'z1'], [2.01, 'z2'], [4, 'z2'], [4.01, 'z3'], [30, 'z3'], [NaN, 'z2'], [-1, 'z2']];
  for (const [km, z] of cases) assert.equal(geo.zoneFromDistanceKm(km), z, 'km=' + km);
  const hub = geo.kitchenCoords();
  assert.ok(Math.abs(hub.lat - 16.2921101) < 1e-6 && Math.abs(hub.lng - 80.4462762) < 1e-6);
  assert.equal(geo.deliveryZoneFromPin(hub.lat, hub.lng).zone, 'z1');
  assert.equal(geo.deliveryZoneFromPin(16.2428, 80.644).withinService, false);
});

test('(c) scripts/verify-geo.mjs passes', () => {
  const r = spawnSync(process.execPath, ['scripts/verify-geo.mjs'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /All geo checks passed/);
});

// ---------- review flag, never block ----------
test('assessLocation: no pin / bad pin / far pin are flagged, near pin is not', () => {
  assert.equal(assessLocation(null, null).code, 'no_pin');
  assert.equal(assessLocation('', '').needed, true);
  assert.equal(assessLocation('abc', 80).code, 'invalid_pin');
  const far = assessLocation(16.2428, 80.644);
  assert.equal(far.code, 'outside_service_area');
  assert.ok(far.km > 15);
  assert.equal(assessLocation(16.2925, 80.4465).needed, false);
  assert.deepEqual(locationReviewMeta(undefined), {});
  assert.deepEqual(locationReviewMeta({ needed: false }), { location_review_needed: false });
  const meta = locationReviewMeta(far);
  assert.equal(meta.location_review_needed, true);
  assert.match(meta.location_review_reason, /km/);
});

let slotId;
let item;
async function setup() {
  if (slotId) return;
  const slots = await api('GET', '/api/storefront/slots');
  slotId = (slots.body.slots || slots.body.days?.flatMap((d) => d.slots) || [])[0]?.id;
  const m = await api('GET', '/api/storefront/menu');
  item = m.body.items.find((i) => i.active !== false && !i.out_of_stock);
  assert.ok(slotId, 'a delivery slot is open: ' + JSON.stringify(slots.body).slice(0, 200));
  assert.ok(item, 'menu has an item');
}
function checkoutBody(extra, n) {
  return {
    phone: '98765432' + String(10 + n), customer_name: 'Test', delivery_slot: slotId,
    address: 'Door 1, Test Street, Guntur', payment: 'unpaid',
    items: [item.sizes_kg?.length ? { code: item.code, pack_kg: item.sizes_kg[0], qty: 20 } : { code: item.code, qty: 20 }],
    ...extra,
  };
}
async function place(extra, n) {
  await setup();
  const r = await api('POST', '/api/storefront/checkout', checkoutBody(extra, n), { 'X-Forwarded-For': '10.0.0.' + n });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  return getDb().findOrderByRef(r.body.order_ref);
}

test('checkout: no pin and no distance picked is NOT blocked — default zone + review flag', async () => {
  const o = await place({}, 1);
  assert.equal(o.delivery_zone, zones.DEFAULT_ZONE_ID);
  assert.equal(o.location_review_needed, true);
  assert.equal(o.location_review_code, 'no_pin');
  assert.ok(o.location_review_reason);
});

test('checkout: no pin but distance picked is accepted and still flagged (unverified)', async () => {
  const o = await place({ delivery_zone: 'z1' }, 2);
  assert.equal(o.delivery_zone, 'z1');
  assert.equal(o.location_review_needed, true);
  assert.equal(o.location_review_code, 'no_pin');
});

test('checkout: far pin is NOT blocked — fee from picked/default band + review flag with km', async () => {
  const o = await place({ lat: 16.2428, lng: 80.644 }, 3);
  assert.equal(o.delivery_zone, 'z3');
  assert.equal(o.location_review_needed, true);
  assert.equal(o.location_review_code, 'outside_service_area');
  assert.ok(o.location_review_km > 15);
  const picked = await place({ lat: 16.2428, lng: 80.644, delivery_zone: 'z2' }, 4);
  assert.equal(picked.delivery_zone, 'z2');
  assert.equal(picked.location_review_needed, true);
});

test('checkout: pin inside Guntur gets its band and no review flag', async () => {
  const o = await place({ lat: 16.2925, lng: 80.4465 }, 5);
  assert.equal(o.delivery_zone, 'z1');
  assert.equal(o.location_review_needed, false);
  assert.ok(o.delivery_lat ?? o.meta?.delivery_lat);
});

test('admin UI + page: Guntur-only notice, zones rendered from API, review badge', () => {
  const page = read('public/fresh/index.html');
  assert.match(page, /Currently serving Guntur only/);
  assert.match(page, /deliveryZones/);
  assert.match(page, /zoneOptionsHtml/);
  const adminHtml = read('public/admin.html');
  assert.match(adminHtml, /orderReviewBadgeHtml/);
  assert.match(adminHtml, /location_review_needed/);
  assert.match(adminHtml, /\.loc-review/);
});
