#!/usr/bin/env node
/**
 * ACR Fresh — daily price-list poster renderer (master template).
 *
 * Usage:
 *   node render-price-poster.mjs [--menu-json FILE | --menu-url URL] [--out FILE.png]
 *                               [--html FILE] [--date "Tuesday, 22/12/2026"] [--keep-html]
 *
 * Defaults: fetch https://fresh.ammachethiruchulu.co.in/api/storefront/menu,
 * output ./daily-price-poster.png (1080x1750 PNG, rendered by headless Chrome).
 *
 * Template: master-bg.png (built by build-master-bg.py from the reference poster)
 * + HTML/CSS cream card with FRUITS | పండ్లు and VEGETABLES | కూరగాయలు columns.
 * Fonts: Noto Sans + Noto Sans Telugu (system fonts) so English, Telugu and ₹ render.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const W = 1080;
const H = 1750;
const DEFAULT_URL = 'https://fresh.ammachethiruchulu.co.in/api/storefront/menu';
const ORDER_URL = 'fresh.ammachethiruchulu.co.in/fresh';
const WHATSAPP = '+91 93920 44833';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function loadMenu() {
  const jsonFile = arg('--menu-json');
  if (jsonFile) return JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
  const url = arg('--menu-url', DEFAULT_URL);
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error('Menu fetch failed: HTTP ' + res.status);
  return res.json();
}

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function unitLabel(item) {
  const note = String(item.note || '').toLowerCase();
  const unit = String(item.unit || '').toLowerCase();
  if (/bunch|కట్ట/.test(note) || /కట్ట/.test(String(item.name_te || ''))) return 'bunch';
  const pcs = note.match(/(\d+)\s*pcs/);
  if (pcs) return pcs[1] + ' pcs';
  if (unit === 'pc' || unit === 'piece' || unit === 'pcs') return '1 pc';
  if (unit === 'kg') return '1 kg';
  if (unit === 'dozen') return 'dozen';
  return unit ? '1 ' + unit : '';
}

function rupees(paise) {
  const r = Number(paise || 0) / 100;
  return Number.isInteger(r) ? String(r) : r.toFixed(2);
}

function isSellable(item) {
  return item && item.active !== false && !item.out_of_stock && Number(item.price_paise) > 0;
}

function pickCategory(items, cat) {
  return items
    .filter((i) => isSellable(i) && String(i.category) === cat)
    .sort((a, b) => String(a.name_en || a.name).localeCompare(String(b.name_en || b.name), 'en'));
}

function rowHtml(item, idx) {
  let en = item.name_en || item.name || '';
  en = en.replace(/\s*\(\s*\d+\s*pcs\s*\)\s*/i, ' ').trim();
  let te = item.name_te && item.name_te !== en ? item.name_te : '';
  te = te.replace(/\s*\([^)]*కాయలు[^)]*\)\s*/, ' ').trim();
  const unit = unitLabel(item);
  // Long English names: put the Telugu name on a second line so nothing gets clipped.
  // stack only when the single line would not fit (approx. widths), so Telugu never spills into the next row
  const stack = false; // single-line rows only; long English names drop a trailing "(alias)" instead
  if (te && en.length * 12.4 + te.length * 9.2 + 8 > 296) {
    const short = en.replace(/\s*\([^)]*\)\s*$/, '').trim();
    if (short) en = short;
  }
  return (
    '<div class="row' + (idx % 2 ? ' alt' : '') + '">' +
    '<div class="nm' + (stack ? ' stack' : '') + '"><div class="en">' + esc(en) + '</div>' +
    (te ? '<div class="te">' + esc(te) + '</div>' : '') +
    '</div>' +
    '<div class="unit">' + esc(unit) + '</div>' +
    '<div class="price"><span class="rs">₹</span>' + esc(rupees(item.price_paise)) + '</div>' +
    '</div>'
  );
}

function columnHtml(title, titleTe, rows, cls) {
  return (
    '<section class="col ' + cls + '">' +
    '<div class="pill"><span class="pill-en">' + esc(title) + '</span><span class="sep">|</span><span class="pill-te">' + esc(titleTe) + '</span></div>' +
    '<div class="rows">' + rows.map(rowHtml).join('') + '</div>' +
    '</section>'
  );
}

function istDateLabel(menu) {
  const forced = arg('--date');
  if (forced) return forced;
  if (menu && typeof menu.ist === 'string' && menu.ist.trim()) return menu.ist.trim();
  const d = new Date();
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric',
  }).formatToParts(d);
  const g = (t) => parts.find((p) => p.type === t)?.value || '';
  return g('weekday') + ', ' + g('day') + '/' + g('month') + '/' + g('year');
}

function buildHtml(menu, bgPath) {
  const items = Array.isArray(menu.items) ? menu.items : [];
  const fruits = pickCategory(items, 'fruits');
  const vegetables = pickCategory(items, 'vegetables');
  const maxRows = Math.max(fruits.length, vegetables.length, 1);
  // Card geometry (px on the 1080x1750 canvas)
  const cardTop = 470;
  const cardBottom = 1562; // well above bottom artwork (starts at 1573)
  const cardH = cardBottom - cardTop;
  const headH = 58;
  const footH = 92;
  const rowsH = cardH - 18 - headH - 10 - footH - 14 - 12;
  const rowH = Math.max(24, Math.min(36, Math.floor(rowsH / maxRows)));
  const fs = rowH >= 34 ? 1 : rowH >= 30 ? 0.93 : rowH >= 27 ? 0.86 : 0.78;
  const dateLabel = istDateLabel(menu);

  const html = '<!doctype html><html lang="te"><head><meta charset="utf-8"><style>' +
    '*{box-sizing:border-box;margin:0;padding:0}' +
    'html,body{width:' + W + 'px;height:' + H + 'px;overflow:hidden}' +
    'body{position:relative;background:#0d4a10 url("' + pathToFileURL(bgPath).href + '") 0 0/1080px 1750px no-repeat;' +
    'font-family:"Noto Sans","Hind Guntur","Noto Sans Telugu",sans-serif;-webkit-font-smoothing:antialiased}' +
    '.te,.pill-te,.cut-te{font-family:"Hind Guntur","Noto Sans Telugu",sans-serif}' +
    '.date{position:absolute;left:0;right:0;top:432px;text-align:center}' +
    '.date span{display:inline-block;background:rgba(255,250,226,.95);color:#1d5a1a;font-weight:700;font-size:22px;' +
    'padding:4px 22px;border-radius:999px;border:2px solid #e9b72a;letter-spacing:.3px}' +
    '.card{position:absolute;left:22px;right:22px;top:' + cardTop + 'px;height:' + cardH + 'px;' +
    'background:#fffbe9;border:5px solid #f0bf2e;border-radius:34px;box-shadow:0 6px 0 rgba(0,0,0,.18), inset 0 0 0 2px #fff6cf;' +
    'padding:18px 16px 14px;display:flex;flex-direction:column}' +
    '.cols{flex:1;display:flex;gap:16px;min-height:0}' +
    '.col{flex:1;display:flex;flex-direction:column;min-width:0;background:#fffdf2;border:2px solid #efe3b0;border-radius:20px;overflow:hidden}' +
    '.pill{height:' + headH + 'px;margin:8px 8px 4px;border-radius:14px;display:flex;align-items:center;justify-content:center;gap:12px;' +
    'background:linear-gradient(#2f8f2a,#1c6d1c);color:#fff;box-shadow:inset 0 -3px 0 rgba(0,0,0,.15)}' +
    '.pill-en{font-weight:800;font-size:28px;letter-spacing:1.5px}' +
    '.sep{font-size:26px;opacity:.8}' +
    '.pill-te{font-weight:700;font-size:28px}' +
    '.rows{flex:1;display:flex;flex-direction:column;justify-content:flex-start;padding:2px 0 4px}' +
    '.spread .rows{justify-content:space-evenly}' +
    '.row{height:' + rowH + 'px;display:flex;align-items:center;padding:0 12px 0 14px;gap:8px}' +
    '.row.alt{background:#f6f1d8}' +
    '.nm{flex:1;min-width:0;display:flex;align-items:baseline;gap:8px;overflow:hidden;white-space:nowrap}' +
    '.nm.stack{flex-direction:column;align-items:flex-start;justify-content:center;gap:0;line-height:1.05}' +
    '.nm.stack .te{font-size:' + (15 * fs).toFixed(1) + 'px}' +
    '.en{font-weight:600;font-size:' + (23 * fs).toFixed(1) + 'px;color:#23301f;white-space:nowrap}' +
    '.te{font-weight:500;font-size:' + (18 * fs).toFixed(1) + 'px;color:#5b6a4a;white-space:nowrap}' +
    '.unit{flex:none;font-size:' + (16 * fs).toFixed(1) + 'px;color:#6d7658;min-width:52px;text-align:right;white-space:nowrap}' +
    '.price{flex:none;min-width:78px;text-align:right;font-weight:800;font-size:' + (25 * fs).toFixed(1) + 'px;color:#b8331f;white-space:nowrap}' +
    '.rs{font-weight:700;margin-right:1px}' +
    '.foot{height:' + footH + 'px;margin-top:10px;border-radius:18px;background:#eef6d8;border:2px solid #cfe3a0;' +
    'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;text-align:center}' +
    '.cut{font-size:25px;font-weight:700;color:#1c5e1a}' +
    '.cut b{color:#b8331f}' +
    '.sub{font-size:17.5px;font-weight:600;color:#4b5a3c;white-space:nowrap}' +
    '.order{position:absolute;left:170px;right:170px;top:1644px;height:70px;display:flex;flex-direction:column;align-items:center;justify-content:center;' +
    'font-size:27px;line-height:1.15;font-weight:800;color:#17521a;white-space:nowrap}' +
    '.order .url{font-size:23px;font-weight:700;color:#2e6b22}' +
    '.dt{color:#1c5e1a;font-weight:700}' +
    '</style></head><body>' +
    '' +
    '<div class="card"><div class="cols">' +
    columnHtml('FRUITS', 'పండ్లు', fruits, fruits.length < maxRows ? 'spread' : '') +
    columnHtml('VEGETABLES', 'కూరగాయలు', vegetables, vegetables.length < maxRows ? 'spread' : '') +
    '</div>' +
    '<div class="foot">' +
    '<div class="cut"><span class="cut-te">రాత్రి <b>11:30</b> గంటలలోపు ఆర్డర్ చేయండి</span> &nbsp;|&nbsp; <span class="cut-te">మరుసటి రోజు డెలివరీ</span></div>' +
    '<div class="sub"><span class="dt">' + esc(dateLabel) + '</span> &nbsp;•&nbsp; Direct from Farmers &nbsp;•&nbsp; FREE delivery above ₹999 &nbsp;•&nbsp; Prices subject to market availability</div>' +
    '</div></div>' +
    '<div class="order"><div>Order on WhatsApp: ' + esc(WHATSAPP) + '</div><div class="url">' + esc(ORDER_URL) + '</div></div>' +
    '</body></html>';
  return { html, fruits: fruits.length, vegetables: vegetables.length, rowH };
}

function findChrome() {
  for (const c of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Chrome/Chromium not found');
}

async function main() {
  const out = path.resolve(arg('--out', path.join(HERE, 'daily-price-poster.png')));
  const bg = path.resolve(arg('--bg', path.join(HERE, 'master-bg.png')));
  if (!fs.existsSync(bg)) throw new Error('Missing master background: ' + bg);
  const menu = await loadMenu();
  const { html, fruits, vegetables, rowH } = buildHtml(menu, bg);
  const htmlPath = path.resolve(arg('--html', out.replace(/\.png$/i, '') + '.html'));
  fs.writeFileSync(htmlPath, html);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  execFileSync(findChrome(), [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
    '--force-device-scale-factor=1', '--window-size=' + W + ',' + H,
    '--virtual-time-budget=4000', '--screenshot=' + out, pathToFileURL(htmlPath).href,
  ], { stdio: 'ignore' });
  if (!process.argv.includes('--keep-html') && !arg('--html')) fs.unlinkSync(htmlPath);
  const bytes = fs.statSync(out).size;
  console.log(JSON.stringify({ out, fruits, vegetables, rowH, bytes }));
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
