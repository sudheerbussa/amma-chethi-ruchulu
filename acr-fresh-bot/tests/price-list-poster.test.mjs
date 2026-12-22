// Daily price-list poster: "menu"/"price" matcher + welcome poster in website-only mode (dry-run WhatsApp).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-price-list-test-'));
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: '', FOOD_DATABASE_URL: '', REFERRAL_DATABASE_URL: '',
  DATABASE_PATH: path.join(temp, 'orders.json'),
  WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '',
  ADMIN_TOKEN: 'unit-test-admin-password-320', ADMIN_USER: 'superadmin', ADMIN_SESSION_SECRET: '', WHATSAPP_APP_SECRET: '',
  WEBSITE_ORDERING_ONLY: '1', BYPASS_CUTOFFS: '1',
});
const { initDb, getDb } = await import('../src/db.js');
await initDb();
const { handleIncoming } = await import('../src/handlers/message.js');
const { isPriceListRequest, formatPriceListText } = await import('../src/price-list.js');
const { savePoster, deletePoster } = await import('../src/posters.js');

test('price/menu matcher accepts list requests and ignores order rating', () => {
  for (const s of [
    'menu', 'Menu', 'PRICE', 'prices', 'price list', 'Price List!', 'pricelist', 'rates', 'menu and price',
    'Menu & Price', "Today's vegetable & fruit prices", 'Today’s vegetable & fruit prices', 'vegetable prices',
    'fruit prices', 'ధర', 'ధరలు', 'మెనూ', 'రేట్లు', 'please send price list', "What's the price range of your menu?",
  ]) assert.equal(isPriceListRequest(s), true, 'should match: ' + s);
  for (const s of ['rate', 'Rate', 'rate 5', 'rating', 'hi', 'hello', 'Hi Fresh', 'order', 'status', 'help', 'reorder', 'cod', 'paid', '5', '']) {
    assert.equal(isPriceListRequest(s), false, 'should not match: ' + s);
  }
});

test('text fallback lists vegetables and fruits with the website link', async () => {
  const dishes = await getDb().listAllDishes();
  const txt = formatPriceListText(dishes);
  assert.match(txt, /Vegetables/);
  assert.match(txt, /Fruits/);
  assert.match(txt, /₹\d+/);
  assert.match(txt, /https:\/\/fresh\.ammachethiruchulu\.co\.in\/fresh/);
  assert.ok(txt.length <= 4096);
});

async function capture(fn) {
  const logs = [];
  const orig = console.log;
  console.log = (...a) => { logs.push(a.map(String).join(' ')); };
  try { await fn(); } finally { console.log = orig; }
  return logs.join('\n');
}

test('website-only: welcome sends price poster once per 6h; menu/price sends it directly', async () => {
  // 1x1 PNG
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/N8AAAAAAF/ZXg==', 'base64');
  savePoster('full_menu', { buffer: png, mime: 'image/png', caption: '' });
  try {
    const p1 = '919000000101';
    let out = await capture(() => handleIncoming({ from: p1, text: 'Hi', kind: 'text' }));
    assert.match(out, /Welcome price poster → /);
    assert.match(out, /price-list poster full_menu/);
    out = await capture(() => handleIncoming({ from: p1, text: 'ok thanks', kind: 'text' }));
    assert.match(out, /Welcome price poster skipped \(6h cool-off\)/);

    const p2 = '919000000102';
    out = await capture(() => handleIncoming({ from: p2, text: 'menu and price', kind: 'text' }));
    assert.match(out, /price-list poster full_menu/);
    assert.doesNotMatch(out, /Order on website/);
    out = await capture(() => handleIncoming({ from: p2, text: 'ధరలు', kind: 'text' }));
    assert.match(out, /price-list poster full_menu/);

    // bare "rate" is not a price request
    const p3 = '919000000103';
    out = await capture(() => handleIncoming({ from: p3, text: 'rate', kind: 'text' }));
    assert.doesNotMatch(out, /price-list poster/);
  } finally {
    deletePoster('full_menu');
  }
});

test('website-only: menu/price without a poster file falls back to the text price list', async () => {
  const p = '919000000104';
  const out = await capture(() => handleIncoming({ from: p, text: 'price list', kind: 'text' }));
  assert.match(out, /Today's price list/);
  assert.match(out, /fresh\.ammachethiruchulu\.co\.in\/fresh/);
  const out2 = await capture(() => handleIncoming({ from: '919000000105', text: 'Hi', kind: 'text' }));
  assert.doesNotMatch(out2, /Today's price list/);
});
