const Dispute = require('../models/Dispute');
const Booking = require('../models/Booking');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const { buildAdminScopeFilter } = require('./adminScopeHelper');

/**
 * Dispute area limits for scoped admins (Site Manager etc.).
 * A dispute belongs to the area of the booking (vendor) or worker request it is about.
 * Super admin and all-India admins get {} (no limit).
 */

// Worker requests keep their place under `location.*`; bookings use address.* / top-level fields
const LOCATION_KEYS = ['stateId', 'stateName', 'districtId', 'districtName', 'subDistrictId', 'subDistrictName', 'cityId', 'cityName'];
const toLocationKey = (key) => {
  if (key.startsWith('address.')) return `location.${key.slice('address.'.length)}`;
  if (LOCATION_KEYS.includes(key)) return `location.${key}`;
  return key;
};
const mapForWorkerRequest = (filter) => {
  if (Array.isArray(filter)) return filter.map(mapForWorkerRequest);
  if (filter && typeof filter === 'object' && !(filter instanceof RegExp) && !filter._bsontype) {
    return Object.fromEntries(Object.entries(filter).map(([k, v]) => [toLocationKey(k), mapForWorkerRequest(v)]));
  }
  return filter;
};

/** Mongo filter for Dispute documents the admin may see. */
const disputeScopeFilter = async (admin) => {
  const bookingScope = buildAdminScopeFilter(admin, 'booking');
  if (!Object.keys(bookingScope).length) return {};

  const [bookingIds, requestIds] = await Promise.all([
    Booking.find(bookingScope).distinct('_id'),
    WorkerBookingRequest.find(mapForWorkerRequest(bookingScope)).distinct('_id')
  ]);
  return { $or: [{ vendorBookingId: { $in: bookingIds } }, { workerRequestId: { $in: requestIds } }] };
};

/** Express guard for routes with :id. Put it after authenticate/isAdmin/requirePermission. */
const disputeScopeGuard = async (req, res, next) => {
  try {
    const scope = await disputeScopeFilter(req.user);
    if (!Object.keys(scope).length) return next();
    const allowed = await Dispute.exists({ $and: [{ _id: req.params.id }, scope] });
    if (!allowed) {
      return res.status(403).json({ success: false, message: 'Access denied. This dispute is outside your assigned area.' });
    }
    return next();
  } catch (error) {
    console.error('[disputeScopeGuard]', error);
    return res.status(500).json({ success: false, message: 'Could not check dispute area' });
  }
};

module.exports = { disputeScopeFilter, disputeScopeGuard, mapForWorkerRequest };
