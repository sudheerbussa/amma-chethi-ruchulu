/**
 * Single source of truth for delivery distance bands, labels and fees (Guntur hub).
 * menu.js, geo.js, WhatsApp copy, admin API, payments and the web storefront all read from here.
 */

export const DELIVERY_ZONES = Object.freeze([
  Object.freeze({ id: 'z1', title: '0–2 km', short: '0–2 km', max_km: 2, fee_paise: 2500 }),
  Object.freeze({ id: 'z2', title: '2–4 km', short: '2–4 km', max_km: 4, fee_paise: 3500 }),
  Object.freeze({ id: 'z3', title: 'Above 4 km', short: '4+ km', max_km: null, fee_paise: 5000 }),
]);

/** Used when distance is unknown (no pin / unreadable) — admin reviews the order. */
export const DEFAULT_ZONE_ID = 'z2';

export const SERVING_AREA = Object.freeze({
  city: 'Guntur',
  notice: 'Currently serving Guntur only',
  notice_te: 'ప్రస్తుతం గుంటూరులో మాత్రమే డెలివరీ',
});

export function zoneById(zoneId) {
  return DELIVERY_ZONES.find((z) => z.id === zoneId) || null;
}

export function zoneIds() {
  return DELIVERY_ZONES.map((z) => z.id);
}

export const DEFAULT_ZONE_FEE_PAISE = zoneById(DEFAULT_ZONE_ID).fee_paise;

/** Map straight-line km to a zone id. */
export function zoneFromDistanceKm(km) {
  const d = Number(km);
  if (!Number.isFinite(d) || d < 0) return DEFAULT_ZONE_ID;
  for (const z of DELIVERY_ZONES) {
    if (z.max_km != null && d <= z.max_km) return z.id;
  }
  return DELIVERY_ZONES[DELIVERY_ZONES.length - 1].id;
}

/** Fee (paise) for a zone id; unknown zones use the default zone's fee. */
export function zoneFeePaise(zoneId) {
  return zoneById(zoneId)?.fee_paise ?? DEFAULT_ZONE_FEE_PAISE;
}

/** Full label, e.g. "Above 4 km". */
export function zoneTitle(zoneId, fallback = 'Delivery') {
  return zoneById(zoneId)?.title || fallback;
}

export const zoneBandLabel = zoneTitle;

/** Short label for chips / messages, e.g. "4+ km". */
export function zoneShortLabel(zoneId, fallback = '') {
  return zoneById(zoneId)?.short || fallback;
}

export function formatZoneFee(paise) {
  return '₹' + Math.round(Number(paise) / 100);
}

export function zoneFeeLabel(zoneId) {
  return formatZoneFee(zoneFeePaise(zoneId));
}

/** "0–2 / 2–4 / 4+ km" */
export function zoneRangeText() {
  return DELIVERY_ZONES.map((z) => z.short.replace(/ km$/, '')).join(' / ') + ' km';
}

/** WhatsApp text bullets, one per zone. */
export function zoneBulletLines() {
  return DELIVERY_ZONES.map((z) => '• ' + z.title + ' — ' + formatZoneFee(z.fee_paise) + '\n').join('');
}

/** WhatsApp list rows for the distance picker. */
export function zonePickerRows() {
  return DELIVERY_ZONES.map((z) => ({
    id: z.id,
    title: z.title,
    description: 'Delivery ' + formatZoneFee(z.fee_paise),
  }));
}

/** Shape exposed to the web storefront (GET /api/storefront/menu). */
export function publicDeliveryZones() {
  return DELIVERY_ZONES.map((z) => ({
    id: z.id,
    title: z.title,
    short: z.short,
    max_km: z.max_km,
    fee_paise: z.fee_paise,
    fee_label: formatZoneFee(z.fee_paise),
  }));
}
