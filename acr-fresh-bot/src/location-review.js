/**
 * Location review flag — orders are NEVER blocked for a far / missing / unreadable pin.
 * Instead the order is flagged (meta.location_review_*) so admin can confirm or cancel.
 */

import { deliveryZoneFromPin } from './geo.js';

export const LOCATION_REVIEW_NO_PIN = 'no_pin';
export const LOCATION_REVIEW_OUTSIDE = 'outside_service_area';
export const LOCATION_REVIEW_BAD_PIN = 'invalid_pin';

function hasValue(v) {
  return v !== null && v !== undefined && v !== '';
}

/** @returns {{needed:boolean, code?:string, reason?:string, km?:number}} */
export function assessLocation(lat, lng) {
  if (!hasValue(lat) || !hasValue(lng)) {
    return {
      needed: true,
      code: LOCATION_REVIEW_NO_PIN,
      reason: 'No location pin — distance not verified (address text only). Confirm the area is in Guntur.',
    };
  }
  const la = Number(lat);
  const lo = Number(lng);
  // (0, 0) "null island" is a missing pin (e.g. null coerced to 0), not a real location.
  if (Number.isFinite(la) && Number.isFinite(lo) && Math.abs(la) < 1e-6 && Math.abs(lo) < 1e-6) {
    return {
      needed: true,
      code: LOCATION_REVIEW_NO_PIN,
      reason: 'No location pin — distance not verified (address text only). Confirm the area is in Guntur.',
    };
  }
  if (!Number.isFinite(la) || !Number.isFinite(lo)) {
    return {
      needed: true,
      code: LOCATION_REVIEW_BAD_PIN,
      reason: 'Location pin could not be read — confirm the area is in Guntur.',
    };
  }
  try {
    const z = deliveryZoneFromPin(la, lo);
    if (!Number.isFinite(z.km)) {
      return {
        needed: true,
        code: LOCATION_REVIEW_BAD_PIN,
        reason: 'Location pin could not be read — confirm the area is in Guntur.',
      };
    }
    if (!z.withinService) {
      const km = Math.round(z.km * 10) / 10;
      return {
        needed: true,
        code: LOCATION_REVIEW_OUTSIDE,
        km,
        reason: 'Pin is ~' + km + ' km from the Guntur hub (service area ' + z.maxKm + ' km) — call to confirm, cancel if outside Guntur.',
      };
    }
  } catch {
    return {
      needed: true,
      code: LOCATION_REVIEW_BAD_PIN,
      reason: 'Location could not be verified — confirm the area is in Guntur.',
    };
  }
  return { needed: false };
}

/** Fields merged into order.meta. Returns {} when no assessment is given. */
export function locationReviewMeta(review) {
  if (!review || typeof review !== 'object') return {};
  if (!review.needed) return { location_review_needed: false };
  return {
    location_review_needed: true,
    location_review_code: review.code || 'unverified',
    location_review_reason: String(review.reason || 'Location needs review').slice(0, 240),
    ...(Number.isFinite(review.km) ? { location_review_km: review.km } : {}),
  };
}
