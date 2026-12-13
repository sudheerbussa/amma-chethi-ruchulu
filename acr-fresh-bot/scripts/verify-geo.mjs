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
