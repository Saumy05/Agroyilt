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
