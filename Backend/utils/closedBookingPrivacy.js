'use strict';

/**
 * Once a booking or job is over (completed, cancelled, refunded) the farmer, vendor and worker no longer see each other's
 * phone number or the exact address: only the area. Support and the dispute flow stay open. The apps hide the same things;
 * this covers the detail and list responses of bookings, jobs and worker requests.
 */

const CLOSED = ['completed', 'cancelled', 'canceled', 'refunded', 'rejected'];
const PHONE_KEYS = new Set(['phone', 'workerPhone', 'customerPhone', 'farmerPhone', 'alternatePhone', 'contactNumber', 'mobile']);
const ADDRESS_KEEP = ['type', 'city', 'district', 'state', 'subDistrict', 'village', 'area'];

const isClosedStatus = (status) => CLOSED.includes(String(status || '').toLowerCase());

const isPlain = (v) => v && typeof v === 'object' && (Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype);

const stripPhones = (v, depth = 0) => {
  if (!isPlain(v) || depth > 6) return v;
  if (Array.isArray(v)) return v.map((x) => stripPhones(x, depth + 1));
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (PHONE_KEYS.has(k)) continue;
    out[k] = stripPhones(val, depth + 1);
  }
  return out;
};

const areaOnly = (a) => {
  if (!a || typeof a !== 'object') return a;
  const o = typeof a.toObject === 'function' ? a.toObject() : a;
  const out = {};
  ADDRESS_KEEP.forEach((k) => { if (o[k] !== undefined) out[k] = o[k]; });
  return out;
};

/** A booking/job view as a plain object. Returns it unchanged while the job is still open. */
const hideContactsIfClosed = (view) => {
  if (!view || !isClosedStatus(view.status)) return view;
  const out = stripPhones(typeof view.toObject === 'function' ? view.toObject() : { ...view });
  if (out.address) out.address = areaOnly(out.address);
  if (out.location && typeof out.location === 'object' && ('lat' in out.location || 'lng' in out.location || 'coordinates' in out.location)) {
    out.location = areaOnly(out.location);
  }
  out.contactHidden = true;
  return out;
};

/** Same rule for a list (booking / job / request lists). */
const hideContactsInList = (items) => (Array.isArray(items) ? items.map(hideContactsIfClosed) : items);

/** A notification as sent to a farmer / vendor / worker: no phone numbers in its data (the booking screen shows contact while it is open). */
const withoutPhones = (n) => stripPhones(n && typeof n.toObject === 'function' ? n.toObject() : n);

module.exports = { hideContactsIfClosed, hideContactsInList, isClosedStatus, withoutPhones };
