/**
 * Item 3.3: the two ordering cutoffs, labelled explicitly. They are intentionally different rules.
 *  - order_cutoff: 11:30 PM (ORDER_CUTOFF_TIME) — the latest an order for the NEXT day can be placed.
 *  - slot_selection_cutoff: 8 PM (ops settings slot_close_hour) — the admin "last slot ends" setting.
 * This module only DESCRIBES the current behaviour; it changes nothing.
 */
import { config } from './config.js';
import { cutoffLabel, deliveryWindowsLabel, orderCutoffLabel } from './cutoffs.js';
import { getSlotCloseHour, getSlotLeadMinutes } from './ops-settings.js';

const hhmm = (mins) => String(Math.floor(mins / 60)).padStart(2, '0') + ':' + String(mins % 60).padStart(2, '0');

export function cutoffSummary() {
  const om = Number(config.orderCutoffMinutes);
  const closeHour = Number(getSlotCloseHour());
  return {
    order_cutoff: {
      key: 'order_cutoff',
      label: 'Order cutoff',
      time: hhmm(om),
      display: orderCutoffLabel(),
      applies_to: 'previous day (orders for tomorrow must be placed before this time today)',
      source: 'ORDER_CUTOFF_TIME env (default 23:30) → config.orderCutoffMinutes',
      enforced: true,
      enforced_by: 'cutoffs.js bookableDayRange(): at/after this time the first bookable delivery day moves one day later',
    },
    slot_selection_cutoff: {
      key: 'slot_selection_cutoff',
      label: 'Delivery slot selection cutoff',
      time: String(closeHour).padStart(2, '0') + ':00',
      display: cutoffLabel(closeHour, 0),
      source: 'Admin → Ops settings "last slot ends" (ops_settings_v1.slot_close_hour; legacy name dinner_cutoff_hour)',
      enforced: false,
      note:
        'Stored and shown in admin, but the live slot picker does not read it. Offered slots come from DELIVERY_WINDOWS (' +
        deliveryWindowsLabel() + ') and the ' + getSlotLeadMinutes() + '-minute lead time.',
    },
  };
}
