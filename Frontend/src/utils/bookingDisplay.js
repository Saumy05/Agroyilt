import { getAppLocale } from './languageUtils.js';

const ONLINE_METHODS = ['online', 'razorpay', 'qr_online', 'wallet', 'upi'];
const PAID_STATUSES = ['success', 'paid', 'collected_by_vendor', 'collected_by_worker', 'plan_covered'];

const normStatus = (v) => String(v || '').toLowerCase();
/** Money received online / from the wallet. paymentStatus comes from the server in lowercase; never compare it case-sensitively. */
export const isOnlinePaidStatus = (v) => ['success', 'paid'].includes(normStatus(v));
/** Cash the vendor (or their operator) collected. */
export const isCashPaidStatus = (v) => normStatus(v) === 'collected_by_vendor';
/** Any received payment, online or cash. */
export const isPaymentReceivedStatus = (v) => isOnlinePaidStatus(v) || isCashPaidStatus(v);

/**
 * Cash is settled in whole rupees: the server rounds the amount owed UP (settleVendorCash) and credits the few paise of
 * change to the farmer's wallet. Show the vendor the amount they will really collect, never the exact paise.
 */
export const getCashDue = (amountDue) => {
  const exact = Math.max(0, Math.round((Number(amountDue) || 0) * 100) / 100);
  const cashDue = Math.ceil(exact);
  return { exact, cashDue, cashChange: Math.round((cashDue - exact) * 100) / 100 };
};

/**
 * Payment state of a booking for list cards, from what the booking really holds:
 * 'paid' (online or cash), 'refunded', 'cancelled' or 'pending'.
 * A completed booking with nothing left to pay is never shown as pending.
 */
export const getPaymentState = (b) => {
  if (!b) return { state: 'pending', label: 'Payment Pending', isPaid: false };
  const status = String(b.paymentStatus || '').toLowerCase();
  const method = String(b.paymentMethod || b.farmerAmount?.paymentMethod || '').toLowerCase();
  const isOnline = ONLINE_METHODS.includes(method);
  const bookingStatus = String(b.status || '').toLowerCase();

  if (['cancelled', 'rejected'].includes(bookingStatus)) return { state: 'cancelled', label: 'Cancelled', isPaid: false };
  if (status === 'refunded') return { state: 'refunded', label: 'Refunded', isPaid: false };

  // The farmer would not pay and support resolved it against them: the vendor was paid by the platform and the bill is now
  // the farmer's due. It is not a payment still pending with the vendor.
  if (status === 'payment_default') {
    const cleared = String(b.paymentDefault?.status || '').toUpperCase() === 'PAID';
    return cleared
      ? { state: 'paid', label: 'Dues Cleared', vendorLabel: 'Paid by Platform', isPaid: true, isCash: false }
      : { state: 'pending', label: 'Unpaid (Added to Dues)', vendorLabel: 'Paid by Platform', isPaid: false, isCash: false };
  }

  const paidFromData =
    PAID_STATUSES.includes(status) ||
    Boolean(b.cashCollected) ||
    method === 'plan_benefit' ||
    b.farmerAmount?.status === 'paid' ||
    // completed, money was taken, nothing left to pay
    (bookingStatus === 'completed' && Number(b.advancePaidAmount || 0) > 0 && Number(b.balanceDue || 0) <= 0);

  if (paidFromData) {
    const collectedInCash = status === 'collected_by_vendor' || Boolean(b.cashCollected) || (method === 'cash' && !isOnline);
    return collectedInCash
      ? { state: 'paid', label: 'Paid in Cash', vendorLabel: 'Cash Collected', isPaid: true, isCash: true }
      : { state: 'paid', label: isOnline || status === 'success' ? 'Paid Online' : 'Paid', vendorLabel: 'Payment Received', isPaid: true, isCash: false };
  }
  return { state: 'pending', label: method === 'cash' ? 'Pay in Cash' : 'Payment Pending', vendorLabel: 'Payment Pending', isPaid: false, isCash: method === 'cash' };
};

/**
 * Turns every 24-hour clock time in a string into the app's 12-hour style: "16:30" -> "4:30 PM",
 * "16:30 - 17:30" -> "4:30 PM - 5:30 PM". Times already carrying AM/PM, and anything else, are left as they are.
 */
export const to12HourText = (text) => {
  if (text === null || text === undefined || text === '') return text;
  return String(text).replace(/\b([01]?\d|2[0-3]):([0-5]\d)(?!\s*[AaPp][Mm])(?::[0-5]\d)?\b/g, (_, h, m) => {
    const hour = Number(h);
    return `${hour % 12 || 12}:${m} ${hour >= 12 ? 'PM' : 'AM'}`;
  });
};

export const formatTimeOfDay = (d) => (d && !Number.isNaN(new Date(d).getTime())
  ? new Date(d).toLocaleTimeString(getAppLocale(), { hour: '2-digit', minute: '2-digit', hour12: true }).replace(/am|pm/i, (m) => m.toUpperCase())
  : '');
const timeOf = formatTimeOfDay;
const dayOf = (d) => {
  const x = new Date(d);
  return `${String(x.getDate()).padStart(2, '0')}/${String(x.getMonth() + 1).padStart(2, '0')}`;
};

/**
 * Actual start and end of a booking, recorded automatically when the work started and ended.
 * Returns e.g. "10:15 AM – 11:40 AM" ("22/10 10:15 AM – 23/10 09:00 AM" across days), or '' while nothing is recorded.
 */
export const getActualTimeRange = (b) => {
  if (!b) return '';
  const start = b.startedAt || b.serviceTimer?.startedAt || null;
  const end = b.completedAt || b.serviceTimer?.stoppedAt || null;
  const status = String(b.status || '').toLowerCase();
  if (!start || Number.isNaN(new Date(start).getTime())) return '';
  const showEnd = end && ['completed', 'work_done', 'returned'].includes(status) && !Number.isNaN(new Date(end).getTime());
  if (!showEnd) return `Started ${timeOf(start)}`;
  const crossDay = dayOf(start) !== dayOf(end);
  return crossDay ? `${dayOf(start)} ${timeOf(start)} – ${dayOf(end)} ${timeOf(end)}` : `${timeOf(start)} – ${timeOf(end)}`;
};

const GENERIC_BOOKING_TITLES = new Set([
  'service',
  'service request',
  'machinery booking',
  'equipment rental',
  'equipment booking',
  'equipment service',
  'new order request'
]);

/** Formats a piece count with its category unit label (e.g. 10, 'pipe' -> '10 pipes'). */
export const formatUnitCount = (count, unitLabel = 'pcs') => {
  const n = Number(count);
  if (!Number.isFinite(n) || n <= 0) return '';
  const unit = String(unitLabel || '').trim() || 'pcs';
  const pluralUnit = n > 1 && /^[a-z]+$/i.test(unit) && !/s$/i.test(unit) ? `${unit}s` : unit;
  return `${n} ${pluralUnit}`;
};

/** Normalizes bookedItems from either socket payloads (flat) or DB documents (nested under `card`). */
export const getBookingItems = (b) => {
  if (!b || !Array.isArray(b.bookedItems)) return [];
  return b.bookedItems
    .map((item) => {
      const title = String(item?.card?.title || item?.title || item?.serviceName || '').trim();
      if (!title) return null;
      const price = Number(item?.card?.price ?? item?.price ?? 0) || 0;
      const quantity = Math.max(1, Number(item?.quantity ?? item?.card?.quantity ?? 1) || 1);
      return {
        title,
        price,
        quantity,
        brandName: String(item?.brandName || '').trim(),
        description: String(item?.card?.description || item?.description || '').trim()
      };
    })
    .filter(Boolean);
};

/** Returns any selectedImplements whose title isn't already represented in normalized bookedItems. */
export const getExtraImplements = (b, normalizedItems = getBookingItems(b)) => {
  if (!b || !Array.isArray(b.selectedImplements)) return [];
  const existingTitles = new Set(normalizedItems.map((it) => it.title.toLowerCase()));
  return b.selectedImplements
    .map((impl) => String(impl?.title || impl?.subCategoryId?.title || '').trim())
    .filter((title) => title && !existingTitles.has(title.toLowerCase()));
};

/** Picks the clearest ordered item/service title for vendor alerts and cards. */
export const getBookingPrimaryTitle = (b) => {
  if (!b) return 'Machinery Booking';
  const equipName = String(b.equipmentName || b.equipmentId?.name || '').trim();
  const svcName = String(b.serviceName || b.serviceId?.title || b.serviceType || '').trim();
  const items = getBookingItems(b);
  const firstItemTitle = items[0]?.title || '';

  if (svcName && !GENERIC_BOOKING_TITLES.has(svcName.toLowerCase())) return svcName;
  return equipName || firstItemTitle || svcName || 'Machinery Booking';
};

/** Returns the piece quantity label when `unitsBooked` is set (e.g. '10 pipes' / '5 pcs'). */
export const getBookingQuantityLabel = (b) => {
  const units = Number(b?.unitsBooked);
  if (!Number.isFinite(units) || units <= 0) return '';
  return formatUnitCount(units, b?.unitLabel || b?.categoryId?.unitLabel || 'pcs');
};

/** Formats duration across hourly, daily, monthly, distance_based, and land_based bookings. */
export const getBookingDurationLabel = (b) => {
  if (!b) return '';
  const rentalType = String(b.rental_type || '').toLowerCase();
  const dur = Number(b.estimatedDuration);

  if (rentalType === 'hourly' && Number.isFinite(dur) && dur > 0) {
    return `${dur} Hr${dur > 1 ? 's' : ''}`;
  }
  if (rentalType === 'daily' && Number.isFinite(dur) && dur > 0) {
    return `${dur} Day${dur > 1 ? 's' : ''}`;
  }
  if (rentalType === 'monthly' && Number.isFinite(dur) && dur > 0) {
    return `${dur} Month${dur > 1 ? 's' : ''}`;
  }
  if (rentalType === 'distance_based') {
    const km = Number(b.estimatedKm || b.distanceTrip?.estimatedKm);
    return Number.isFinite(km) && km > 0 ? `~${km} km` : '';
  }
  if (b.landSize) {
    const raw = String(b.landSize).trim();
    return /acre/i.test(raw) ? raw : `${raw} Acre(s)`;
  }
  if (Number.isFinite(dur) && dur > 0) {
    return `${dur} Hr${dur > 1 ? 's' : ''}`;
  }
  return '';
};

/** Compact one-line summary of item quantities/scope for list cards. */
export const getBookingOrderSummaryParts = (b) => {
  if (!b) return [];
  const parts = [];
  const qtyLabel = getBookingQuantityLabel(b);
  if (qtyLabel) parts.push(qtyLabel);

  const items = getBookingItems(b);
  if (!qtyLabel && items.length > 0) {
    const totalItemQty = items.reduce((sum, it) => sum + it.quantity, 0);
    if (items.length > 1) {
      parts.push(items.map((it) => (it.quantity > 1 ? `${it.quantity}× ${it.title}` : it.title)).join(' + '));
    } else if (totalItemQty > 1) {
      parts.push(`${totalItemQty}× ${items[0].title}`);
    }
  }

  const durLabel = getBookingDurationLabel(b);
  if (durLabel) parts.push(durLabel);

  return parts;
};

const NON_TIMER_RENTAL_TYPES = new Set(['distance_based', 'land_based', 'daily', 'monthly']);

/**
 * Single source of truth on the frontend for whether a booking is a machine-only
 * rental (no operator/live timer). Mirrors Backend/utils/machineryMode.js.
 */
export const isRentalBooking = (b) => {
  if (!b) return false;
  if (b.fulfillmentMode === 'rental') return true;
  if (b.categoryId?.fulfillmentMode === 'rental') return true;
  if (b.equipmentId?.listingType === 'rental') return true;

  const explicitlyService =
    b.fulfillmentMode === 'service' ||
    b.categoryId?.fulfillmentMode === 'service' ||
    b.equipmentId?.listingType === 'service';

  if (!explicitlyService && b.rental_type && (b.requiresDriver === false || b.categoryId?.requiresDriver === false)) {
    return true;
  }
  return false;
};

/**
 * True only when the live service timer actually ran on this booking (ignores
 * Mongoose's default NOT_STARTED object or an unstarted COMPLETED status).
 */
export const hasStartedServiceTimer = (b) => {
  const t = b?.serviceTimer;
  if (!t) return false;
  if ((Number(t.accumulatedActiveSeconds) || 0) > 0) return true;
  if (['RUNNING', 'PAUSED'].includes(t.status)) return true;
  if (t.status === 'COMPLETED') {
    const hasStartLog = Array.isArray(t.logs) && t.logs.some((l) => l.action === 'START');
    const hasSummaryTime = Number(t.billingSummary?.totalActiveMinutes) > 0;
    const hasSubtotal = Number(t.billingSummary?.subtotal) > 0;
    return hasStartLog || hasSummaryTime || hasSubtotal;
  }
  return false;
};

/**
 * True when a booking should use the live per-minute service timer UI & billing
 * (hourly / per_minute / timestamp-tracked services). Never true for rentals,
 * land_based (per-acre), daily, monthly, or distance_based (per-km) jobs.
 */
export const isTimerServiceBooking = (b) => {
  if (!b) return false;
  if (isRentalBooking(b)) return false;
  if (NON_TIMER_RENTAL_TYPES.has(b.rental_type)) return false;

  if (b.rental_type === 'hourly' || b.bookingType === 'hourly' || b.rateUnit === 'per_minute') {
    return true;
  }
  if (b.categoryId?.trackingType === 'timestamp') return true;
  if (hasStartedServiceTimer(b)) return true;

  const hasMachinery = Boolean(b.equipmentId || b.ratePerMinute);
  if (hasMachinery) return true;

  return false;
};
