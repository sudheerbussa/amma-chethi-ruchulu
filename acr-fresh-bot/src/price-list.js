/**
 * Daily price-list poster in WhatsApp (website-only mode).
 * - After the welcome / website order CTA: send the `full_menu` price-list poster (6h cool-off per customer).
 * - Explicit price/menu requests ("menu", "price", "menu and price", "ధరలు", ad quick-reply ...): send it directly.
 * - If no full_menu poster file exists yet: fall back to a single formatted text price list + /fresh link.
 */
import { getDb } from './db.js';
import { config } from './config.js';
import { getFullMenuPosters, getPoster } from './posters.js';
import { loadPosterAutoSettings } from './poster-settings.js';
import { sendImage, sendText, uploadLocalImage } from './whatsapp.js';
import { isSoldOut } from './orders/stock.js';

export const PRICE_POSTER_COOLDOWN_MS = 6 * 60 * 60 * 1000;
export const PUBLIC_ORDER_URL = 'https://fresh.ammachethiruchulu.co.in/fresh';

const mediaCache = new Map(); // slot -> { mediaId, mtimeMs }

/** Lowercase, strip punctuation/emoji, collapse spaces (keeps Telugu letters + vowel signs). */
export function normalizePriceQuery(text) {
  return String(text || '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc`]/g, "'")
    .replace(/[^\p{L}\p{M}\p{N}'&+ ]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const EXACT = new Set([
  'menu', 'menus', 'menuu', 'menu please', 'menu pls', 'show menu', 'view menu', 'view_menu',
  'price', 'prices', 'prise', 'price please', 'prices please', 'price list', 'pricelist', 'price lists',
  'rates', 'rate list', 'ratelist', 'today price', 'today prices', "today's price", "today's prices",
  'today rate', 'today rates', "today's rates", 'menu price', 'menu prices', 'menu and price',
  'menu and prices', 'menu & price', 'menu & prices', 'menu price list', 'price and menu',
  'prices and menu', 'menu + price', 'menu+price', 'vegetable prices', 'vegetables prices',
  'fruit prices', 'fruits prices', 'vegetables and fruits prices', 'fruits and vegetables prices',
  'vegetable and fruit prices', 'vegetables & fruits prices', 'fruits & vegetables prices',
  "today's vegetable & fruit prices", "todays vegetable & fruit prices", "today's vegetable and fruit prices",
  'vegetable & fruit prices', 'vegetables & fruit prices',
  'ధర', 'ధరలు', 'ధర ఎంత', 'ధరలు ఎంత', 'మెనూ', 'మెను', 'రేట్లు', 'రేటు లిస్ట్', 'ధరల జాబితా', 'ఈ రోజు ధరలు',
]);

/**
 * True for explicit price / menu list requests.
 * Bare "rate", "rate 5", "rating" are NOT matched (order-rating flow).
 */
export function isPriceListRequest(text) {
  const t = normalizePriceQuery(text);
  if (!t || t.length > 80) return false;
  if (/^rate(\s|$)/.test(t) || /^rating/.test(t)) return false;
  if (EXACT.has(t)) return true;
  // Short sentences that clearly ask for the list, e.g. "please send price list", "today vegetable prices"
  const words = t.split(' ');
  if (words.length <= 8) {
    if (/\b(price list|pricelist|rate list)\b/.test(t)) return true;
    if (/\b(vegetable|vegetables|fruit|fruits|veg)\b.*\b(price|prices|rates)\b/.test(t)) return true;
    if (/\bmenu\b.*\b(price|prices|rates)\b|\b(price|prices|rates)\b.*\bmenu\b/.test(t)) return true;
    if (/(ధరలు|ధరల|మెనూ|రేట్లు)/.test(t) && words.length <= 5) return true;
  }
  if (/price range/.test(t)) return true; // Meta ice breaker "What's the price range of your menu?"
  return false;
}

function unitLabel(d) {
  const note = String(d.note || '').toLowerCase();
  const unit = String(d.unit || '').toLowerCase();
  if (/bunch|కట్ట/.test(note) || /కట్ట/.test(String(d.name_te || ''))) return 'bunch';
  const pcs = note.match(/(\d+)\s*pcs/);
  if (pcs) return pcs[1] + ' pcs';
  if (unit === 'pc' || unit === 'piece' || unit === 'pcs') return 'pc';
  if (unit === 'kg') return 'kg';
  return unit || 'kg';
}

function rupees(paise) {
  const r = Number(paise || 0) / 100;
  return Number.isInteger(r) ? String(r) : r.toFixed(2);
}

function itemName(d) {
  let en = String(d.name_en || d.name || d.code || '').trim();
  en = en.replace(/\s*\(\s*\d+\s*pcs\s*\)\s*/i, ' ').trim();
  const te = String(d.name_te || '').trim();
  return te && te !== en ? en + ' / ' + te : en;
}

/** Single-message text price list (fallback when no poster is uploaded). */
export function formatPriceListText(dishes) {
  const sellable = (dishes || []).filter(
    (d) => d && d.active !== false && !isSoldOut(d) && Number(d.price_paise) > 0,
  );
  const byName = (a, b) => String(a.name_en || a.name).localeCompare(String(b.name_en || b.name), 'en');
  const lines = ['📋 *ACR FRESH — ' + "Today's price list* / నేటి ధరలు", ''];
  for (const [cat, title] of [['vegetables', '🥬 *కూరగాయలు / Vegetables*'], ['fruits', '🍎 *పండ్లు / Fruits*']]) {
    const rows = sellable.filter((d) => d.category === cat).sort(byName);
    if (!rows.length) continue;
    lines.push(title);
    for (const d of rows) lines.push('• ' + itemName(d) + ' — ₹' + rupees(d.price_paise) + '/' + unitLabel(d));
    lines.push('');
  }
  if (!sellable.length) lines.push('Price list is being updated. Please check the website.', '');
  lines.push('🛒 Order online: ' + PUBLIC_ORDER_URL);
  return lines.join('\n').slice(0, 4096);
}

export function priceListCaption() {
  return "🥬🍎 *ACR FRESH — Today's price list* / నేటి ధరలు\n🛒 Order online: " + PUBLIC_ORDER_URL;
}

async function mediaIdFor(poster) {
  const cached = mediaCache.get(poster.id);
  if (cached && cached.mtimeMs === poster.mtimeMs && cached.mediaId) return cached.mediaId;
  const mediaId = await uploadLocalImage(poster.file);
  if (mediaId) mediaCache.set(poster.id, { mediaId, mtimeMs: poster.mtimeMs });
  return mediaId;
}

/**
 * Send the full_menu price-list poster(s). Falls back to text list when no poster file exists.
 * @returns {Promise<{ mode: 'poster'|'text'|'none', sent: number }>}
 */
export async function sendPriceList(phone, { reason = 'request' } = {}) {
  const posters = getFullMenuPosters();
  if (posters.length) {
    let sent = 0;
    for (let i = 0; i < posters.length; i += 1) {
      const p = posters[i];
      try {
        const mediaId = await mediaIdFor(p);
        const caption = i === posters.length - 1 ? priceListCaption() : undefined;
        if (!mediaId) {
          console.log('[dry-run] price-list poster ' + p.id + ' → ' + phone + ' (' + reason + ')');
          sent += 1; // dry-run counts as handled so tests / local runs don't double-send text
          continue;
        }
        await sendImage(phone, { mediaId, caption });
        sent += 1;
      } catch (err) {
        console.error('Price-list poster send failed', p.id, err.message || err);
      }
    }
    if (sent > 0) return { mode: 'poster', sent };
  }
  try {
    const dishes = await getDb().listAllDishes();
    await sendText(phone, formatPriceListText(dishes));
    return { mode: 'text', sent: 1 };
  } catch (err) {
    console.error('Price-list text fallback failed', err.message || err);
    return { mode: 'none', sent: 0 };
  }
}

/** After the welcome / website CTA in website-only mode: price-list poster with 6h cool-off. */
export async function sendWelcomePricePoster(phone) {
  if (config.websiteOrderingOnly !== true) return { sent: 0, skipped: 'not_website_only' };
  const db = getDb();
  try {
    const auto = await loadPosterAutoSettings(db);
    if (auto.hi_enabled === false) return { sent: 0, skipped: 'hi_disabled' };
    const session = await db.getSession(phone);
    const last = session?.price_poster_sent_at ? Date.parse(session.price_poster_sent_at) : 0;
    if (last && Date.now() - last < PRICE_POSTER_COOLDOWN_MS) {
      console.log('Welcome price poster skipped (6h cool-off) → ' + phone);
      return { sent: 0, skipped: 'cooldown' };
    }
    // Nothing to send yet (no poster uploaded) → don't send a text list unprompted.
    if (!getFullMenuPosters().length) return { sent: 0, skipped: 'no_poster' };
    const r = await sendPriceList(phone, { reason: 'welcome' });
    if (r.sent > 0) await db.setSession(phone, { price_poster_sent_at: new Date().toISOString() });
    console.log('Welcome price poster → ' + phone + ' mode=' + r.mode + ' sent=' + r.sent);
    return r;
  } catch (err) {
    console.error('Welcome price poster failed', err.message || err);
    return { sent: 0, skipped: 'error' };
  }
}

/** Explicit "menu" / "price" request: always answer (no cool-off). */
export async function handlePriceListRequest(phone) {
  const r = await sendPriceList(phone, { reason: 'request' });
  if (r.mode === 'poster') {
    try {
      await getDb().setSession(phone, { price_poster_sent_at: new Date().toISOString() });
    } catch {
      /* ignore */
    }
  }
  return r;
}

export function hasPriceListPoster() {
  return Boolean(getPoster('full_menu')?.has_file);
}
