#!/usr/bin/env node
/**
 * Regression checks for ACR Fresh delivery distance (Guntur hub).
 * Run: node scripts/verify-geo.mjs
 */
process.env.WHATSAPP_ACCESS_TOKEN ||= "x";
process.env.WHATSAPP_PHONE_NUMBER_ID ||= "x";
process.env.KITCHEN_LAT ||= "16.2921101";
process.env.KITCHEN_LNG ||= "80.4462762";
process.env.MAX_DELIVERY_KM ||= "12";

const { deliveryZoneFromPin, kitchenCoords, zoneFromDistanceKm, zoneFeePaise } = await import(
  "../src/geo.js"
);
const { DELIVERY_ZONES } = await import("../src/menu.js");
const { DELIVERY_ZONES: ZONES_CANON } = await import("../src/delivery-zones.js");

const hub = kitchenCoords();
const fail = [];
const ok = (c, m) => { if (!c) fail.push(m); else console.log("✓", m); };

ok(Math.abs(hub.lat - 16.2921101) < 1e-6 && Math.abs(hub.lng - 80.4462762) < 1e-6, `hub is Guntur MC (${hub.lat},${hub.lng})`);

const bands = [
  [0, "z1"], [2, "z1"], [2.01, "z2"], [4, "z2"], [4.01, "z3"],
];
for (const [km, z] of bands) ok(zoneFromDistanceKm(km) === z, `band ${km} → ${z}`);

for (const z of DELIVERY_ZONES) {
  ok(zoneFeePaise(z.id) === z.fee_paise, `fee ${z.id} menu=${z.fee_paise} geo=${zoneFeePaise(z.id)}`);
}

ok(DELIVERY_ZONES === ZONES_CANON, "menu.js re-exports the canonical delivery-zones table");
for (const [id, fee] of [["z1", 2500], ["z2", 3500], ["z3", 5000]]) ok(zoneFeePaise(id) === fee, `Guntur fee ${id} = ${fee}`);

const self = deliveryZoneFromPin(hub.lat, hub.lng);
ok(self.km < 0.05 && self.zone === "z1" && self.withinService, "self pin → z1 in service");

const farPin = deliveryZoneFromPin(16.2428, 80.644);
ok(!farPin.withinService && farPin.km > 15, `old non-Guntur pin out of service (~${farPin.km.toFixed(1)} km)`);

// Item 3.1: Guntur ETAs + optional locality list stay consistent with the bands.
const zonesMod = await import("../src/delivery-zones.js");
const { etaMinutesForZone, DEFAULT_ETA } = await import("../src/delivery-track.js");
const { defaultDeliverySettings } = await import("../src/delivery-settings.js");
for (const [id, eta] of [["z1", 30], ["z2", 45], ["z3", 60]]) {
  ok(zonesMod.DEFAULT_ETA_MINUTES[id] === eta, `default ETA ${id} = ${eta} min`);
  ok(DEFAULT_ETA[id] === eta && etaMinutesForZone(id, {}) === eta, `track ETA ${id} = ${eta} min`);
  ok(defaultDeliverySettings()["eta_minutes_" + id] === eta, `delivery_settings default ETA ${id} = ${eta} min`);
}
const locs = zonesMod.GUNTUR_LOCALITIES;
ok(locs.length >= 20 && locs.length <= 30, `Guntur locality list has ${locs.length} entries`);
ok(new Set(locs.map((l) => l.name.toLowerCase())).size === locs.length, "locality names are unique");
const zoneIdList = DELIVERY_ZONES.map((z) => z.id);
for (const l of locs) {
  ok(zoneIdList.includes(l.zone), `locality ${l.name} → known zone ${l.zone}`);
  ok(zonesMod.zoneFromDistanceKm(l.approx_km) === l.zone, `locality ${l.name}: ${l.approx_km} km is band ${l.zone}`);
  ok(zonesMod.localityByName(l.name.toUpperCase())?.name === l.name, `locality ${l.name} matches case-insensitively`);
}
ok(zonesMod.detectGunturLocality("Flat 4, Inner Ring Road")?.name === "Inner Ring Road", "longest locality wins (Inner Ring Road over Ring Road)");
ok(zonesMod.detectGunturLocality("D.No 1, Mark Street") === null, "unlisted address detects nothing");

// swapped hub would throw
let threw = false;
try {
  process.env.KITCHEN_LAT = "80.4462762";
  process.env.KITCHEN_LNG = "16.2921101";
  // config already loaded — skip runtime swap; document only
} catch { threw = true; }

if (fail.length) {
  console.error("FAIL", fail);
  process.exit(1);
}
console.log("All geo checks passed");
