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

/** Shape exposed to the web storefront (GET /api/storefront/menu). Pass delivery settings to show admin-set ETAs. */
export function publicDeliveryZones(settings = null) {
  const s = settings && typeof settings === 'object' ? settings : {};
  return DELIVERY_ZONES.map((z) => ({
    id: z.id,
    title: z.title,
    short: z.short,
    max_km: z.max_km,
    fee_paise: z.fee_paise,
    fee_label: formatZoneFee(z.fee_paise),
    eta_minutes: Math.max(5, Math.round(Number(s['eta_minutes_' + z.id]) || DEFAULT_ETA_MINUTES[z.id])),
  }));
}

/**
 * Default customer-facing ETAs (minutes) per distance band for Guntur.
 * Admin can override per band in Delivery settings (delivery_settings_v1); these are only the defaults.
 */
export const DEFAULT_ETA_MINUTES = Object.freeze({ z1: 30, z2: 45, z3: 60, flat: 35 });

/**
 * Optional Guntur locality list. NEVER required: checkout and WhatsApp ordering accept any text
 * (listed, unlisted, or blank). "zone" is only a SUGGESTED distance band from the Guntur hub
 * (approximate road distance, ~km in approx_km); the real fee still comes from the pin / picked band
 * and staff confirm by call. "aliases" are alternate spellings used to spot a locality in typed addresses.
 */
export const GUNTUR_LOCALITIES = Object.freeze(
  [
    { name: 'Railpet', zone: 'z1', approx_km: 1.5, aliases: ['rail pet'] },
    { name: 'Old Guntur', zone: 'z1', approx_km: 1.5, aliases: ['oldguntur'] },
    { name: 'Kothapet', zone: 'z1', approx_km: 1.5, aliases: ['kothapeta'] },
    { name: 'Gujjanagundla', zone: 'z1', approx_km: 1.8, aliases: ['gujjana gundla'] },
    { name: 'Brodipet', zone: 'z1', approx_km: 1.8, aliases: ['brodie pet', 'brodiepet', 'brodipeta'] },
    { name: 'Arundelpet', zone: 'z1', approx_km: 1.9, aliases: ['arundal pet', 'arundalpet', 'arundel pet'] },
    { name: 'AT Agraharam', zone: 'z2', approx_km: 2.5, aliases: ['a t agraharam', 'a.t. agraharam'] },
    { name: 'Pattabhipuram', zone: 'z2', approx_km: 2.5, aliases: ['pattabhi puram'] },
    { name: 'Lakshmipuram', zone: 'z2', approx_km: 2.8, aliases: ['laxmipuram', 'lakshmi puram', 'laxmi puram'] },
    { name: 'Chandramouli Nagar', zone: 'z2', approx_km: 3, aliases: ['chandra mouli nagar', 'chandramoulinagar'] },
    { name: 'Brindavan Gardens', zone: 'z2', approx_km: 3, aliases: ['brindavan garden', 'brundavan gardens'] },
    { name: 'Syamala Nagar', zone: 'z2', approx_km: 3, aliases: ['shyamala nagar', 'syamalanagar', 'shyamalanagar'] },
    { name: 'Navabharath Nagar', zone: 'z2', approx_km: 3.5, aliases: ['navabharat nagar', 'nava bharath nagar', 'navabharathnagar'] },
    { name: 'Vidyanagar', zone: 'z2', approx_km: 3.5, aliases: ['vidya nagar'] },
    { name: 'Koritepadu', zone: 'z2', approx_km: 3.5, aliases: ['korite padu'] },
    { name: 'Sangadigunta', zone: 'z2', approx_km: 3.5, aliases: ['sangadi gunta'] },
    { name: 'Autonagar', zone: 'z2', approx_km: 3.8, aliases: ['auto nagar'] },
    { name: 'Inner Ring Road', zone: 'z2', approx_km: 3.8, aliases: ['inner ringroad'] },
    { name: 'Nallapadu', zone: 'z3', approx_km: 5, aliases: ['nalla padu'] },
    { name: 'Amaravathi Road', zone: 'z3', approx_km: 5, aliases: ['amaravati road', 'amaravathi rd'] },
    { name: 'Ring Road', zone: 'z3', approx_km: 6, aliases: ['outer ring road'] },
    { name: 'Gorantla', zone: 'z3', approx_km: 6, aliases: [] },
    { name: 'Tadikonda Road', zone: 'z3', approx_km: 7, aliases: ['tadikonda rd'] },
    { name: 'Pedakakani', zone: 'z3', approx_km: 9, aliases: ['peda kakani'] },
  ].map((l) => Object.freeze({ ...l, aliases: Object.freeze(l.aliases) })),
);

const LOCALITY_MAX_LEN = 60;

function localityKey(text) {
  return ' ' + String(text || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
}

// Longest phrases first so "Inner Ring Road" wins over "Ring Road".
const LOCALITY_PHRASES = GUNTUR_LOCALITIES.flatMap((l) =>
  [l.name, ...l.aliases].map((p) => ({ key: localityKey(p), locality: l })),
).sort((a, b) => b.key.length - a.key.length);

/** Exact (case-insensitive) match of a listed locality name or alias, else null. */
export function localityByName(name) {
  const k = localityKey(name);
  if (k.trim() === '') return null;
  return LOCALITY_PHRASES.find((p) => p.key === k)?.locality || null;
}

/** Opportunistic: first listed locality named anywhere in free text (case-insensitive, whole words). */
export function detectGunturLocality(text) {
  const k = localityKey(text);
  if (k.trim() === '') return null;
  for (const p of LOCALITY_PHRASES) {
    if (k.includes(p.key)) return p.locality;
  }
  return null;
}

/**
 * Resolve what to store as an order's locality. Never throws and never rejects:
 *  - listed name/alias  -> canonical name (source "selected", known true)
 *  - any other text     -> trimmed text as typed (source "typed", known false)
 *  - blank              -> locality spotted in the address text (source "detected"), else null
 * @returns {{ locality: string, source: string, known: boolean, zone: string|null } | null}
 */
export function resolveLocality(raw, addressText = '') {
  const typed = String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, LOCALITY_MAX_LEN);
  if (typed && !/^other\b/i.test(typed) && !/^not listed/i.test(typed)) {
    const hit = localityByName(typed);
    if (hit) return { locality: hit.name, source: 'selected', known: true, zone: hit.zone };
    return { locality: typed, source: 'typed', known: false, zone: null };
  }
  const found = detectGunturLocality(addressText);
  if (found) return { locality: found.name, source: 'detected', known: true, zone: found.zone };
  return null;
}

/** Order meta fields for a resolved locality ({} when none). */
export function localityMeta(resolved) {
  if (!resolved || !resolved.locality) return {};
  return { locality: resolved.locality, locality_source: resolved.source, locality_known: resolved.known };
}

/** Shape exposed to the web storefront (GET /api/storefront/menu). */
export function publicGunturLocalities() {
  return GUNTUR_LOCALITIES.map((l) => ({ name: l.name, zone: l.zone, approx_km: l.approx_km }));
}
