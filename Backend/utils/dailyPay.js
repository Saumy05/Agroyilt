'use strict';

/**
 * DAILY pay by time. Each priced day keeps its own pay in dailyLogs[n].grossAmount; a day without it (not stopped yet,
 * or from before this rule) counts at the full day rate. Everything that adds up DAILY pay must go through here.
 */
const toP = (inr) => Math.round(Number(inr || 0) * 100);

const dayLog = (a, dayNumber) => (a?.dailyLogs || []).find((l) => l.dayNumber === dayNumber) || null;
const isPriced = (log) => log != null && log.grossAmount !== null && log.grossAmount !== undefined;

/** One day's pay in paise. */
const dayGrossPaise = (a, dayNumber) => {
  const log = dayLog(a, dayNumber);
  return isPriced(log) ? toP(log.grossAmount) : toP(a.agreedRate);
};

/** Pay for the first `days` days, in paise. */
const dailyEarnedPaise = (a, days) => {
  let total = 0;
  for (let d = 1; d <= (Number(days) || 0); d++) total += dayGrossPaise(a, d);
  return total;
};

/** How much less than the full rate each priced day pays: { dayNumber: paise }. Days after `upTo` are left out. */
const dayShortfalls = (a, upTo = Infinity) => {
  const out = {};
  for (const log of (a?.dailyLogs || [])) {
    if (!isPriced(log) || log.dayNumber > upTo) continue;
    const short = toP(a.agreedRate) - toP(log.grossAmount);
    if (short > 0) out[log.dayNumber] = short;
  }
  return out;
};

/** The day's pay for the time worked: rounded up to the minute, never above the full day. */
const priceDay = ({ rate, startedAt, stoppedAt, breakMinutes = 0, fullMinutes, payFullTime = false }) => {
  const full = Math.max(1, Math.round(Number(fullMinutes) || 0));
  const elapsed = Math.ceil((new Date(stoppedAt).getTime() - new Date(startedAt).getTime()) / 60000);
  const workedMinutes = Math.min(full, Math.max(1, elapsed - Math.floor(Number(breakMinutes) || 0)));
  const paidMinutes = payFullTime ? full : workedMinutes;
  return { workedMinutes, bookedMinutes: full, grossPaise: Math.round((toP(rate) * paidMinutes) / full) };
};

module.exports = { dayLog, isPriced, dayGrossPaise, dailyEarnedPaise, dayShortfalls, priceDay };
