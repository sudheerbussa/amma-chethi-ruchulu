/**
 * Per-order A4 Bill PDF used by admin as a pre-delivery packing checklist.
 * Layout follows the sample bill (green ACR FRESH header, navy items header, light-green totals box)
 * plus a "Packed" tick column and a sign-off row. Unicode fonts are bundled in assets/fonts so
 * "₹" and Telugu item names render (standard PDF fonts cannot draw them).
 */
import fs from 'node:fs';
import path from 'node:path';
import PDFDocument from 'pdfkit';
import { resolveFromRoot } from '../paths.js';
import { getOrderLines } from '../orders/cart.js';
import { linePackKg } from './costing.js';
import { parseSlotId, slotLabel } from '../cutoffs.js';

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const M = 36;
const CW = PAGE_W - 2 * M;
const BOTTOM = PAGE_H - 58; // leave room for the footer

const GREEN = '#1B7A3D';
const NAVY = '#1F3A4D';
const INK = '#1F2933';
const MUTED = '#5B6770';
const BORDER = '#C9D3CC';
const ZEBRA = '#F6F8F6';
const LIGHT_GREEN = '#E8F3EC';
const TOTAL_GREEN = '#D8EBDD';
const RED = '#B42318';
const AMBER = '#B54708';

const FONT_DIR = resolveFromRoot('assets', 'fonts');
const FONTS = {
  R: path.join(FONT_DIR, 'DejaVuSans.ttf'),
  B: path.join(FONT_DIR, 'DejaVuSans-Bold.ttf'),
  TR: path.join(FONT_DIR, 'NotoSansTelugu-Regular.ttf'),
  TB: path.join(FONT_DIR, 'NotoSansTelugu-Regular.ttf'),
};

export const BILL_FOOTER = 'Thank you for choosing ACR Fresh!  •  Freshness delivered to your home.  •  WhatsApp: +91 93920 44833';

const n = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : 0);
const TELUGU_RE = /[\u0C00-\u0C7F]/;

function fontsAvailable() {
  return Object.values(FONTS).every((f) => fs.existsSync(f));
}

/** ₹1,234.50 (Indian grouping). */
export function rupees(paise) {
  const v = n(paise) / 100;
  const neg = v < 0;
  const [int, dec] = Math.abs(v).toFixed(2).split('.');
  let s = int;
  if (int.length > 3) {
    const last3 = int.slice(-3);
    const rest = int.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
    s = rest + ',' + last3;
  }
  return (neg ? '−' : '') + '₹' + s + '.' + dec;
}

function istParts(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', hour12: true,
    }).formatToParts(d).map((x) => [x.type, x.value]),
  );
  return p;
}

function ddmmyyyy(isoDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(isoDate || ''));
  return m ? m[3] + '-' + m[2] + '-' + m[1] : '';
}

function orderDateIst(order) {
  const p = order.created_at ? istParts(order.created_at) : null;
  if (!p) return '—';
  return p.day + '-' + p.month + '-' + p.year + '  ' + p.hour + ':' + p.minute + ' ' + String(p.dayPeriod || '').toUpperCase();
}

function deliveryText(order) {
  const slot = parseSlotId(order.delivery_slot);
  const day = ddmmyyyy(order.service_date || (slot && slot.isoDate));
  const label = slot ? slotLabel(slot.hour) : '';
  return [day || '—', label].filter(Boolean).join('  ·  ');
}

export function orderNo(order) {
  return String(order.order_ref || (order.id != null ? '#' + order.id : 'order'));
}

function formatPhone(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) return '+91 ' + d.slice(2, 7) + ' ' + d.slice(7);
  if (d.length === 10) return '+91 ' + d.slice(0, 5) + ' ' + d.slice(5);
  return String(phone || '—');
}

/** Address text without the raw "📍 https://maps.google.com/..." line, plus a clean pin line. */
export function cleanAddress(order) {
  const lines = String(order.address || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const text = [];
  let pin = null;
  for (const l of lines) {
    const m = /(-?\d{1,3}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/.exec(l);
    if (/https?:\/\/|maps\.|📍|goo\.gl/i.test(l)) {
      if (m) pin = [Number(m[1]), Number(m[2])];
      const rest = l.replace(/📍/g, '').replace(/https?:\/\/\S+/g, '').trim();
      if (rest) text.push(rest);
      continue;
    }
    text.push(l.replace(/📍/g, '').trim());
  }
  const lat = Number(order.delivery_lat);
  const lng = Number(order.delivery_lng);
  if (!pin && Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) pin = [lat, lng];
  return { text: text.join(', ') || '—', pin };
}

function isCodOrder(o) {
  return String(o.payment_method || '') === 'cod' || String(o.paid_via || '') === 'cod_pending' || n(o.cod_due_paise) > 0;
}

/** Payment label + badge + collect note. */
export function paymentSummary(o) {
  const status = String(o.status || '');
  const total = n(o.total_paise);
  const codDue = n(o.cod_due_paise);
  const method = String(o.payment_method || '').toLowerCase();
  if (status === 'cancelled') {
    return { label: method ? method.toUpperCase() : '—', badge: 'CANCELLED', color: RED, collect: 'Cancelled order — do not deliver', due: 0 };
  }
  if (status === 'pending_payment') {
    return { label: 'ONLINE', badge: 'UNPAID  ' + rupees(total), color: AMBER, collect: 'UNPAID — confirm payment before delivery', due: total };
  }
  if (isCodOrder(o) && !o.cash_confirmed_at && codDue > 0) {
    return { label: 'COD', badge: 'COD DUE  ' + rupees(codDue), color: RED, collect: 'COD — Collect ' + rupees(codDue), due: codDue };
  }
  if (isCodOrder(o)) {
    return { label: 'COD', badge: 'CASH RECEIVED', color: GREEN, collect: 'COD collected — ₹0.00 due', due: 0 };
  }
  const label = method === 'online' || String(o.paid_via || '') === 'razorpay' ? 'ONLINE' : 'PREPAID';
  return { label, badge: 'PAID', color: GREEN, collect: 'Prepaid — ₹0.00 due', due: 0 };
}

function packLabel(line) {
  const kg = linePackKg(line);
  if (kg) return kg < 1 ? Math.round(kg * 1000) + ' g' : (Math.round(kg * 1000) / 1000) + ' kg';
  const m = /\(([^)]*\b(?:g|kg|ml|l|pcs?|dozen|bunch|pack)\b[^)]*)\)\s*$/i.exec(String(line.name || ''));
  if (m) return m[1].trim();
  return '';
}

function uomLabel(line) {
  const p = packLabel(line);
  if (p) return p;
  const t = String(line.name || '') + ' ' + String(line.base_name || '');
  if (/bunch|కట్ట/i.test(t)) return 'bunch';
  if (/dozen/i.test(t)) return 'dozen';
  return 'pc';
}

function fmtQty(v) {
  const x = Math.round(n(v) * 1000) / 1000;
  return String(x);
}

/** Normalised item rows for the bill. */
export function billItems(order) {
  const flat = { ...(order.meta || {}), ...order };
  const lines = getOrderLines(flat).filter((l) => n(l.qty) > 0 || l.weighed_qty != null);
  return lines.map((l) => {
    const name = String(l.name || '').trim();
    const base = String(l.base_name || '').trim();
    let en = base || (TELUGU_RE.test(name) ? '' : name);
    let te = TELUGU_RE.test(name) ? name : '';
    if (!en) en = name || String(l.code || '');
    // Drop duplicated pack suffix from Telugu name when it repeats the UOM column.
    if (te && packLabel(l)) te = te.replace(/\s*\([^)]*\)\s*$/, '').trim();
    if (en && packLabel(l) && !base) en = en.replace(/\s*\([^)]*\)\s*$/, '').trim();
    const weighed = l.weighed_qty != null && l.weighed_qty !== '' && Number.isFinite(Number(l.weighed_qty));
    const amount = weighed && l.final_line_paise != null
      ? n(l.final_line_paise)
      : l.line_paise != null ? n(l.line_paise) : Math.round(n(l.unit_price_paise) * n(l.qty));
    return {
      en,
      te: te && te !== en ? te : '',
      sku: String(l.code || l.dish_code || '').toUpperCase(),
      pack: packLabel(l),
      uom: uomLabel(l),
      unit_price_paise: n(l.unit_price_paise),
      qty: n(l.qty),
      weighed: weighed ? { qty: Number(l.weighed_qty), unit: l.weighed_unit || (linePackKg(l) ? 'kg' : 'pc') } : null,
      amount_paise: amount,
    };
  });
}

// ---------- drawing helpers ----------

function setFont(doc, kind, size, color = INK) {
  doc.font(kind).fontSize(size).fillColor(color);
}

function drawHeader(doc) {
  setFont(doc, 'B', 22, GREEN);
  doc.text('ACR FRESH', M, M - 4, { width: CW, align: 'center', characterSpacing: 0.5 });
  setFont(doc, 'R', 8.5, MUTED);
  doc.text('FRESH FRUITS & VEGETABLES  •  HOME DELIVERY  •  GUNTUR', M, M + 24, { width: CW, align: 'center', characterSpacing: 0.6 });
  doc.moveTo(M, M + 40).lineTo(M + CW, M + 40).lineWidth(1.6).strokeColor(GREEN).stroke();
  return M + 52;
}

function drawFooter(doc, pageNo, pageCount, cont) {
  const y = PAGE_H - 40;
  doc.moveTo(M, y - 8).lineTo(M + CW, y - 8).lineWidth(0.6).strokeColor(BORDER).stroke();
  setFont(doc, 'R', 8, MUTED);
  doc.text(BILL_FOOTER, M, y, { width: CW, align: 'center', lineBreak: false });
  if (pageCount > 1 || cont) {
    setFont(doc, 'R', 7.5, MUTED);
    doc.text('Page ' + pageNo + ' of ' + pageCount, M, y, { width: CW, align: 'right', lineBreak: false });
  }
}

function sectionTitle(doc, text, x, y) {
  setFont(doc, 'B', 10.5, NAVY);
  doc.text(text, x, y, { lineBreak: false, characterSpacing: 0.3 });
}

function rightLabelValue(doc, label, value, y, size = 9.5) {
  setFont(doc, 'R', size, INK);
  const vw = doc.widthOfString(value);
  setFont(doc, 'B', size, INK);
  const lw = doc.widthOfString(label);
  const x = M + CW - vw - lw;
  doc.text(label, x, y, { lineBreak: false });
  doc.font('R').text(value, x + lw, y, { lineBreak: false });
}

function drawOrderDetails(doc, order, y) {
  const pay = paymentSummary(order);
  const mid = M + CW / 2;
  sectionTitle(doc, 'ORDER DETAILS', M, y);
  rightLabelValue(doc, 'Order Date:  ', orderDateIst(order), y + 1);
  let ly = y + 18;
  setFont(doc, 'B', 9.5, INK);
  doc.text('Order No:', M, ly, { lineBreak: false });
  doc.font('R').text(orderNo(order) + (order.id != null && order.order_ref ? '   (#' + order.id + ')' : ''), M + 62, ly, { lineBreak: false });
  rightLabelValue(doc, 'Delivery:  ', deliveryText(order), ly);
  ly += 16;
  setFont(doc, 'B', 9.5, INK);
  doc.text('Payment:', M, ly, { lineBreak: false });
  doc.font('R').text(pay.label, M + 62, ly, { lineBreak: false });
  // badge pill
  setFont(doc, 'B', 8.5, pay.color);
  const bw = doc.widthOfString(pay.badge) + 14;
  const bx = M + 62 + doc.font('R').fontSize(9.5).widthOfString(pay.label) + 10;
  doc.roundedRect(bx, ly - 3, bw, 15, 3).lineWidth(0.8).strokeColor(pay.color).stroke();
  setFont(doc, 'B', 8.5, pay.color);
  doc.text(pay.badge, bx, ly + 0.5, { width: bw, align: 'center', lineBreak: false });
  if (order.locality) {
    const loc = String(order.locality);
    setFont(doc, 'R', 9, MUTED);
    const vw = doc.widthOfString(loc);
    setFont(doc, 'B', 9, MUTED);
    const lw = doc.widthOfString('Locality:  ');
    doc.text('Locality:  ', M + CW - vw - lw, ly + 0.5, { lineBreak: false });
    doc.font('R').text(loc, M + CW - vw, ly + 0.5, { lineBreak: false });
  }
  return ly + 22;
}

function drawCustomer(doc, order, y) {
  sectionTitle(doc, 'CUSTOMER DETAILS', M, y);
  y += 16;
  const c1 = 104; // label col
  const c2 = 196; // value col
  const c3 = 70; // label col
  const c4 = CW - c1 - c2 - c3;
  const addr = cleanAddress(order);
  const padX = 8;
  const padY = 6;
  setFont(doc, 'R', 9.5, INK);
  const addrW = CW - c1 - 2 * padX;
  const addrH = doc.heightOfString(addr.text, { width: addrW });
  const pinH = addr.pin ? 12 : 0;
  const row1H = 24;
  const row2H = Math.max(24, addrH + pinH + 2 * padY);
  const h = row1H + row2H;
  doc.rect(M, y, CW, h).lineWidth(0.7).strokeColor(BORDER).stroke();
  doc.moveTo(M, y + row1H).lineTo(M + CW, y + row1H).stroke();
  for (const x of [M + c1, M + c1 + c2, M + c1 + c2 + c3]) {
    doc.moveTo(x, y).lineTo(x, y + row1H).stroke();
  }
  doc.moveTo(M + c1, y + row1H).lineTo(M + c1, y + h).stroke();

  const cell = (label, x, yy) => { setFont(doc, 'B', 9, INK); doc.text(label, x + padX, yy, { lineBreak: false }); };
  cell('Customer Name', M, y + 7);
  cell('Mobile', M + c1 + c2, y + 7);
  cell('Delivery Address', M, y + row1H + padY + 1);
  setFont(doc, 'R', 9.5, INK);
  const nameHasTe = TELUGU_RE.test(String(order.customer_name || ''));
  doc.font(nameHasTe ? 'TR' : 'R').text(String(order.customer_name || '—'), M + c1 + padX, y + 7, { width: c2 - 2 * padX, lineBreak: false, ellipsis: true });
  doc.font('R').text(formatPhone(order.phone), M + c1 + c2 + c3 + padX, y + 7, { width: c4 - 2 * padX, lineBreak: false });
  const addrTe = TELUGU_RE.test(addr.text);
  doc.font(addrTe ? 'TR' : 'R').fontSize(9.5).fillColor(INK).text(addr.text, M + c1 + padX, y + row1H + padY + 1, { width: addrW });
  if (addr.pin) {
    setFont(doc, 'R', 8, MUTED);
    doc.text('GPS pin: ' + addr.pin[0].toFixed(6) + ', ' + addr.pin[1].toFixed(6), M + c1 + padX, y + row1H + padY + 1 + addrH + 1, { lineBreak: false });
  }
  return y + h + 16;
}

const COLS = [
  { key: 'sno', label: 'S.No', w: 34, align: 'center' },
  { key: 'name', label: 'Item Name', w: 157, align: 'left' },
  { key: 'sku', label: 'SKU / Pack', w: 78, align: 'center' },
  { key: 'uom', label: 'UOM', w: 48, align: 'center' },
  { key: 'price', label: 'Price', w: 60, align: 'right' },
  { key: 'qty', label: 'Qty', w: 34, align: 'center' },
  { key: 'amount', label: 'Amount', w: 66, align: 'right' },
  { key: 'packed', label: 'Packed', w: 46.28, align: 'center' },
];

function colX(i) {
  let x = M;
  for (let k = 0; k < i; k++) x += COLS[k].w;
  return x;
}

function drawItemsHeader(doc, y) {
  const h = 22;
  doc.rect(M, y, CW, h).fill(NAVY);
  COLS.forEach((c, i) => {
    setFont(doc, 'B', 8.8, '#FFFFFF');
    doc.text(c.label, colX(i) + 2, y + 6.5, { width: c.w - 4, align: c.align, lineBreak: false });
  });
  return y + h;
}

function itemRowHeight(doc, it) {
  const w = COLS[1].w - 12;
  setFont(doc, 'R', 9.3);
  let h = doc.heightOfString(it.en, { width: w });
  if (it.te) {
    setFont(doc, 'TR', 9);
    h += doc.heightOfString(it.te, { width: w }) + 1;
  }
  if (it.weighed) h += 10;
  return Math.max(24, h + 11);
}

function drawItemRow(doc, it, idx, y, h) {
  if (idx % 2 === 1) doc.rect(M, y, CW, h).fill(ZEBRA);
  doc.rect(M, y, CW, h).lineWidth(0.6).strokeColor(BORDER).stroke();
  for (let i = 1; i < COLS.length; i++) {
    doc.moveTo(colX(i), y).lineTo(colX(i), y + h).lineWidth(0.5).strokeColor(BORDER).stroke();
  }
  const midY = (size) => y + (h - size * 1.18) / 2 + 0.5;
  const cellText = (i, text, font = 'R', size = 9.3) => {
    setFont(doc, font, size, INK);
    doc.text(text, colX(i) + 5, midY(size), { width: COLS[i].w - 10, align: COLS[i].align, lineBreak: false });
  };
  cellText(0, String(idx + 1));
  // name (English + Telugu)
  const nx = colX(1) + 6;
  const nw = COLS[1].w - 12;
  setFont(doc, 'R', 9.3, INK);
  const enH = doc.heightOfString(it.en, { width: nw });
  let teH = 0;
  if (it.te) { setFont(doc, 'TR', 9); teH = doc.heightOfString(it.te, { width: nw }) + 1; }
  const extra = it.weighed ? 10 : 0;
  let ny = y + (h - enH - teH - extra) / 2;
  setFont(doc, 'R', 9.3, INK);
  doc.text(it.en, nx, ny, { width: nw });
  ny += enH;
  if (it.te) {
    setFont(doc, 'TR', 9, '#374151');
    doc.text(it.te, nx, ny + 1, { width: nw });
    ny += teH;
  }
  if (it.weighed) {
    setFont(doc, 'R', 7.5, AMBER);
    doc.text('Final weight: ' + fmtQty(it.weighed.qty) + ' ' + it.weighed.unit, nx, ny + 1, { width: nw, lineBreak: false });
  }
  // SKU / pack
  setFont(doc, 'R', 8.3, INK);
  if (it.pack && it.sku) {
    doc.text(it.sku, colX(2) + 4, y + h / 2 - 10.5, { width: COLS[2].w - 8, align: 'center', lineBreak: false });
    setFont(doc, 'R', 7.5, MUTED);
    doc.text(it.pack, colX(2) + 4, y + h / 2 + 1, { width: COLS[2].w - 8, align: 'center', lineBreak: false });
  } else {
    doc.text(it.sku || '—', colX(2) + 4, midY(8.3), { width: COLS[2].w - 8, align: 'center', lineBreak: false });
  }
  cellText(3, it.uom, 'R', 8.8);
  cellText(4, rupees(it.unit_price_paise), 'R', 9);
  cellText(5, fmtQty(it.qty));
  cellText(6, rupees(it.amount_paise), 'R', 9);
  // Packed checkbox
  const bs = 11;
  const bx = colX(7) + (COLS[7].w - bs) / 2;
  const by = y + (h - bs) / 2;
  doc.rect(bx, by, bs, bs).lineWidth(0.9).strokeColor('#374151').stroke();
}

function drawTotals(doc, order, items, y) {
  const pay = paymentSummary(order);
  const rows = [];
  rows.push(['Subtotal', rupees(order.food_paise != null ? order.food_paise : items.reduce((s, i) => s + i.amount_paise, 0))]);
  const fee = n(order.delivery_fee_paise);
  rows.push(['Delivery Charges', fee > 0 ? rupees(fee) : 'FREE']);
  const disc = n(order.discount_paise);
  if (disc > 0) rows.push(['Discount', '− ' + rupees(disc)]);
  const wallet = n(order.wallet_paise ?? order.wallet_used_paise);
  if (wallet > 0) rows.push(['Wallet Used', '− ' + rupees(wallet)]);
  if (order.weight_adjusted_at && n(order.weight_adjustment_paise) !== 0 && n(order.weight_billed_adjustment_paise ?? order.weight_adjustment_paise) !== 0) {
    const adj = n(order.weight_billed_adjustment_paise ?? order.weight_adjustment_paise);
    rows.push(['Final Weight Adj.', (adj > 0 ? '+ ' : '− ') + rupees(Math.abs(adj))]);
  }
  const prepaid = n(order.prepaid_paise);
  if (prepaid > 0 && pay.due > 0) rows.push(['Prepaid', '− ' + rupees(prepaid)]);
  const rowH = 19;
  const grandH = 24;
  const h = rows.length * rowH + grandH;
  doc.rect(M, y, CW, h).fill(LIGHT_GREEN);
  doc.rect(M, y, CW, h).lineWidth(0.7).strokeColor(BORDER).stroke();
  const split = M + CW * 0.5;
  const rLabelX = split;
  const rValX = M + CW - 150;
  // inner grid on right half
  for (let i = 1; i <= rows.length; i++) doc.moveTo(split, y + i * rowH).lineTo(M + CW, y + i * rowH).lineWidth(0.5).strokeColor(BORDER).stroke();
  doc.moveTo(split, y).lineTo(split, y + h).lineWidth(0.6).strokeColor(BORDER).stroke();
  doc.moveTo(rValX, y).lineTo(rValX, y + h).stroke();
  rows.forEach(([label, val], i) => {
    const ry = y + i * rowH + 5;
    setFont(doc, 'B', 9, INK);
    doc.text(label, rLabelX + 10, ry, { lineBreak: false });
    setFont(doc, 'R', 9, INK);
    doc.text(val, rValX + 6, ry, { width: M + CW - rValX - 16, align: 'right', lineBreak: false });
  });
  const gy = y + rows.length * rowH;
  doc.rect(split, gy, CW * 0.5, grandH).fill(TOTAL_GREEN);
  doc.moveTo(split, gy).lineTo(M + CW, gy).lineWidth(0.6).strokeColor(BORDER).stroke();
  doc.moveTo(rValX, gy).lineTo(rValX, gy + grandH).stroke();
  setFont(doc, 'B', 10.5, GREEN);
  doc.text('GRAND TOTAL', rLabelX + 10, gy + 6.5, { lineBreak: false });
  doc.text(rupees(order.total_paise), rValX + 6, gy + 6.5, { width: M + CW - rValX - 16, align: 'right', lineBreak: false });

  // left half: counts + collect note
  const skuCount = items.length;
  const skuQty = items.reduce((s, i) => s + i.qty, 0);
  const leftW = split - M;
  const half = leftW / 2;
  const l1 = y + 8;
  setFont(doc, 'B', 9, INK);
  doc.text('Total SKU Count', M + 10, l1, { lineBreak: false });
  doc.font('R').text(String(skuCount), M + 100, l1, { lineBreak: false });
  doc.font('B').text('Total SKU Quantity', M + 128, l1, { lineBreak: false });
  const qw = doc.widthOfString('Total SKU Quantity');
  doc.font('R').text(fmtQty(skuQty), M + 128 + qw + 8, l1, { lineBreak: false });
  const l2 = y + 8 + 22;
  setFont(doc, 'B', 10, pay.due > 0 ? RED : GREEN);
  doc.text(pay.collect, M + 10, l2, { width: leftW - 20, lineBreak: false });
  if (order.status && order.status !== 'cancelled') {
    setFont(doc, 'R', 8, MUTED);
    const st = String(order.status).replace(/_/g, ' ');
    doc.text('Status: ' + st.charAt(0).toUpperCase() + st.slice(1), M + 10, l2 + 18, { lineBreak: false });
  }
  return y + h;
}

function drawSignoff(doc, y) {
  const h = 46;
  doc.rect(M, y, CW, h).lineWidth(0.7).strokeColor(BORDER).stroke();
  setFont(doc, 'B', 8.8, NAVY);
  doc.text('PRE-DELIVERY CHECK', M + 10, y + 6, { lineBreak: false, characterSpacing: 0.3 });
  const labels = ['Packed & Checked by:', 'Delivered by:', 'Customer Sign:'];
  const widths = [0.38, 0.34, 0.28];
  let x = M + 10;
  const ly = y + 28;
  labels.forEach((lab, i) => {
    setFont(doc, 'B', 8.8, INK);
    doc.text(lab, x, ly, { lineBreak: false });
    const lw = doc.widthOfString(lab);
    const segEnd = x + (CW - 20) * widths[i] - 14;
    doc.moveTo(x + lw + 4, ly + 10).lineTo(segEnd, ly + 10).lineWidth(0.6).strokeColor('#6B7280').stroke();
    x += (CW - 20) * widths[i];
  });
  return y + h;
}

function drawNotes(doc, order, y) {
  const notes = [];
  if (order.revised_note) notes.push('Note: ' + String(order.revised_note));
  if (order.short_supply) notes.push('Short supply revision applied — items/amounts reflect the revised order.');
  if (order.location_review_needed) notes.push('Location review pending — confirm the delivery address before dispatch.');
  if (!notes.length) return y;
  setFont(doc, 'R', 8, MUTED);
  for (const t of notes) {
    doc.text(t, M, y, { width: CW });
    y = doc.y + 2;
  }
  return y;
}

/** Draw one order; caller controls page starts. Returns nothing. */
function drawOrder(doc, order) {
  doc.addPage();
  let y = drawHeader(doc);
  y = drawOrderDetails(doc, order, y);
  y = drawCustomer(doc, order, y);
  sectionTitle(doc, 'ORDER ITEMS', M, y);
  y += 16;
  y = drawItemsHeader(doc, y);
  const items = billItems(order);
  if (!items.length) {
    doc.rect(M, y, CW, 24).lineWidth(0.6).strokeColor(BORDER).stroke();
    setFont(doc, 'R', 9, MUTED);
    doc.text('No items', M, y + 7, { width: CW, align: 'center', lineBreak: false });
    y += 24;
  }
  items.forEach((it, idx) => {
    const h = itemRowHeight(doc, it);
    if (y + h > BOTTOM) {
      doc.addPage();
      y = drawHeader(doc);
      setFont(doc, 'B', 9.5, NAVY);
      doc.text('ORDER ITEMS (continued) — ' + orderNo(order), M, y, { lineBreak: false });
      y += 16;
      y = drawItemsHeader(doc, y);
    }
    drawItemRow(doc, it, idx, y, h);
    y += h;
  });
  // totals + signoff must stay together
  const need = 12 + 19 * 3 + 24 + 12 + 46 + 20;
  if (y + need > BOTTOM) {
    doc.addPage();
    y = drawHeader(doc);
    setFont(doc, 'B', 9.5, NAVY);
    doc.text('BILL SUMMARY — ' + orderNo(order), M, y, { lineBreak: false });
    y += 18;
  }
  y += 12;
  y = drawTotals(doc, order, items, y);
  y += 12;
  y = drawSignoff(doc, y);
  y += 8;
  drawNotes(doc, order, y);
}

function renderPdf(orders) {
  return new Promise((resolve, reject) => {
    if (!fontsAvailable()) {
      reject(new Error('Bill fonts missing in assets/fonts (DejaVuSans + NotoSansTelugu)'));
      return;
    }
    const doc = new PDFDocument({ size: 'A4', margin: 0, bufferPages: true, autoFirstPage: false, font: FONTS.R, info: { Title: orders.length === 1 ? 'ACR Fresh Bill ' + orderNo(orders[0]) : 'ACR Fresh Bills', Author: 'ACR Fresh' } });
    doc.registerFont('R', FONTS.R);
    doc.registerFont('B', FONTS.B);
    doc.registerFont('TR', FONTS.TR);
    doc.registerFont('TB', FONTS.TB);
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      for (const o of orders) drawOrder(doc, o);
      const range = doc.bufferedPageRange();
      for (let i = 0; i < range.count; i++) {
        doc.switchToPage(range.start + i);
        drawFooter(doc, i + 1, range.count, false);
      }
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

/** Single-order A4 bill / packing checklist PDF. */
export async function generateOrderBillPdfBuffer(order) {
  if (!order) throw new Error('order required');
  return renderPdf([order]);
}

/** Combined PDF: every order starts on a fresh page. */
export async function generateBatchOrderBillsPdfBuffer(orders) {
  const list = (orders || []).filter(Boolean);
  if (!list.length) throw new Error('orders required');
  return renderPdf(list);
}
