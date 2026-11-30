'use strict';

/**
 * Single source of truth for whether a machinery/equipment booking is a
 * self-operated Rental (`fulfillmentMode: 'rental'`) or an operator-driven
 * Service (`fulfillmentMode: 'service'`), and whether it uses the live
 * per-minute service timer.
 */

const NON_TIMER_RENTAL_TYPES = new Set(['distance_based', 'land_based', 'daily', 'monthly']);

/**
 * Returns true when the booking is a machine-only rental (no operator/timer).
 * Explicit `'service'` on booking/category/equipment prevents legacy `requiresDriver === false`
 * category defaults from misclassifying a service booking as a rental.
 */
const isRentalBooking = (booking, { category = null, equipment = null } = {}) => {
  if (!booking) return false;
  const cat = category || (booking.categoryId && typeof booking.categoryId === 'object' ? booking.categoryId : null);
  const eq = equipment || (booking.equipmentId && typeof booking.equipmentId === 'object' ? booking.equipmentId : null);

  if (booking.fulfillmentMode === 'rental') return true;
  if (cat?.fulfillmentMode === 'rental') return true;
  if (eq?.listingType === 'rental') return true;

  const explicitlyService =
    booking.fulfillmentMode === 'service' ||
    cat?.fulfillmentMode === 'service' ||
    eq?.listingType === 'service';

  if (!explicitlyService && booking.rental_type && (booking.requiresDriver === false || cat?.requiresDriver === false)) {
    return true;
  }
  return false;
};

/**
 * Returns true only if the live service timer actually ran on this booking
 * (never treats Mongoose's default `{ status: 'NOT_STARTED' }` or a blindly
 * closed unstarted timer as an active/completed timer session).
 */
const hasStartedServiceTimer = (booking) => {
  const t = booking?.serviceTimer;
  if (!t) return false;
  if ((Number(t.accumulatedActiveSeconds) || 0) > 0) return true;
  if (['RUNNING', 'PAUSED'].includes(t.status)) return true;
  if (['COMPLETED', 'STOPPED'].includes(t.status)) {
    const hasStartLog = Array.isArray(t.logs) && t.logs.some((l) => l.action === 'START');
    const hasSummaryTime = Number(t.billingSummary?.totalActiveMinutes) > 0;
    const hasSubtotal = Number(t.billingSummary?.subtotal) > 0;
    return hasStartLog || hasSummaryTime || hasSubtotal;
  }
  return false;
};

/**
 * Returns true when a booking is a service that should be metered by the
 * live per-minute timer (`hourly` / `per_minute` / `timestamp`-tracked service).
 * Land-based (per-acre), daily packages, distance-based (per-km), and rentals
 * never use the per-minute timer.
 */
const isTimerServiceBooking = (booking, opts = {}) => {
  if (!booking) return false;
  if (isRentalBooking(booking, opts)) return false;
  if (NON_TIMER_RENTAL_TYPES.has(booking.rental_type)) return false;

  const cat = opts.category || (booking.categoryId && typeof booking.categoryId === 'object' ? booking.categoryId : null);
  const eq = opts.equipment || (booking.equipmentId && typeof booking.equipmentId === 'object' ? booking.equipmentId : null);

  if (booking.rental_type === 'hourly' || booking.bookingType === 'hourly' || booking.rateUnit === 'per_minute') {
    return true;
  }
  if (cat?.trackingType === 'timestamp') return true;
  if (hasStartedServiceTimer(booking)) return true;

  // Machinery service without an explicit non-hourly rental_type (legacy hourly machinery)
  const hasMachinery = Boolean(eq || booking.equipmentId || booking.ratePerMinute);
  if (hasMachinery) return true;

  return false;
};

module.exports = {
  NON_TIMER_RENTAL_TYPES,
  isRentalBooking,
  hasStartedServiceTimer,
  isTimerServiceBooking
};
