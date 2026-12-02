// Display & quote-preview helpers for farmer ⇄ worker payment breakdowns.
// Uses integer paise math matching Backend/utils/workerBookingMath.js so UI estimates never diverge from backend charges.

export const toP = (inr) => Math.round((Number(inr) || 0) * 100);
export const toINR = (p) => Math.round(Number(p) || 0) / 100;
export const round2 = (inr) => toINR(toP(inr));

export const formatINR = (amount) =>
  Number(amount || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });

export const rupees = (amount) => `₹${formatINR(amount)}`;

export const computeWorkerGross = ({ rate, bookingType, durationMinutes = 60, numberOfDays = 1 }) => {
  const rateP = toP(rate);
  if (bookingType === 'DAILY') return toINR(rateP * (Number(numberOfDays) || 1));
  if (bookingType === 'THEKA') return toINR(rateP);
  return toINR(Math.round(rateP * ((Number(durationMinutes) || 60) / 60)));
};

// priced per worker, then × workers (as the backend quote does), so a preview never differs from the charge by a paisa
export const computeWorkerReserve = ({ rate, workerCount = 1, bookingType, durationMinutes = 60, numberOfDays = 1 }) =>
  toINR(toP(computeWorkerGross({ rate, bookingType, durationMinutes, numberOfDays })) * (Number(workerCount) || 1));

export const computePlatformFee = (workerAmount, feeRate) =>
  toINR(Math.round((toP(workerAmount) * (Number(feeRate) || 0)) / 100));

/** Platform fee for several workers: charged per worker and summed (Backend workerBookingMath.platformFeeForWorkersPaise). */
export const computePlatformFeeForWorkers = (workerAmounts, feeRate) =>
  toINR((workerAmounts || []).reduce((sum, amount) => sum + toP(computePlatformFee(amount, feeRate)), 0));

/** "1 hr 30 min", "45 min", "3 days" */
export const workLength = ({ minutes, days } = {}) => {
  if (days) return `${days} day${days === 1 ? '' : 's'}`;
  const m = Number(minutes) || 0;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (h && rest) return `${h} hr ${rest} min`;
  if (h) return `${h} hr`;
  return `${rest} min`;
};

/** "Booked work (1 hr)" / "Extra time (+30 min)" / "Theka Contract Work" */
export const paymentLineLabel = (line) =>
  line.kind === 'travel'
    ? `Travel charge${line.distanceKm ? ` (${line.distanceKm} km)` : ''}`
    : line.kind === 'extension'
      ? `Extra time (+${workLength(line)})`
      : line.rateUnit === 'theka' || line.bookingType === 'THEKA'
        ? 'Theka Contract Work'
        : `Booked work (${workLength(line)})`;

/**
 * The line under a work timer that says how the time affects the money, the same on the worker's and the farmer's screens.
 * HOURLY is paid for the time worked (Start OTP -> Stop Work, breaks left out), never more than the booked time
 * (server: workerSettlementService.repriceHourlyByTime). DAILY and THEKA have a fixed price, so their timer is information only.
 */
export const workTimePayNote = ({ bookingType, rateUnit, dailyPayMode } = {}, role = 'farmer') => {
  if (bookingType === 'DAILY' || rateUnit === 'daily') {
    if (dailyPayMode !== 'time') return 'For information only — the daily rate is fixed';
    return role === 'worker'
      ? 'Each day is paid for the time worked (breaks not counted), up to a full day'
      : 'You pay each day for the time worked (breaks not counted), up to a full day';
  }
  if (bookingType === 'THEKA') return 'For information only — the task price is fixed';
  return role === 'worker'
    ? 'Paid for the time worked (breaks not counted), up to the booked time'
    : 'You pay for the time worked (breaks not counted), up to the booked time';
};

/**
 * Admin text for an HOURLY job's paid time (from the server's hourlyPay / workerTiming.pay):
 *   "Paid for 4 hr — full booked time, the farmer's choice (worked 2h 30m)"  or  "Paid for 2h 30m worked of 4 hr booked"
 */
export const hourlyPayText = (pay) => {
  if (!pay) return null;
  const booked = pay.bookedMinutes ? workLength({ minutes: pay.bookedMinutes }) : null;
  if (pay.payFullTime) return `Paid for ${workLength({ minutes: pay.paidMinutes })} — full booked time, the farmer's choice (worked ${workLength({ minutes: pay.workedMinutes })})`;
  return `Paid for ${workLength({ minutes: pay.workedMinutes })} worked${booked ? ` of ${booked} booked` : ''}`;
};
