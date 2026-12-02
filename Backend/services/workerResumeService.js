'use strict';

/**
 * RESUME: after Stop Work and before the End OTP, the farmer or the worker may ask to continue; the work restarts only
 * when the OTHER side accepts. HOURLY and DAILY (today) only.
 *
 * The stopped gap is never paid: on accept the start time moves forward by the gap, so every clock, the pay and the
 * overdue checks leave it out without knowing about resumes. The real times are kept in resumeRequests.
 */
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const { dayLog, isPriced } = require('../utils/dailyPay');
const { bookedMinutes } = require('../utils/workerBookingMath');

const MIN_LEFT_MINUTES = 5; // less booked time than this left: nothing worth resuming
const toP = (inr) => Math.round(Number(inr || 0) * 100);
const fail = (status, message) => Object.assign(new Error(message), { status });
const istDate = (d) => new Date(new Date(d).getTime() + 5.5 * 3600000).toISOString().slice(0, 10);

const dayOf = (a) => (a.bookingType === 'DAILY' ? Number(a.currentDayIndex) || 1 : null);
const todays = (a) => (a.resumeRequests || []).filter((r) => (r.dayNumber ?? null) === dayOf(a));
const pendingOf = (a, now = Date.now()) => todays(a).find((r) => r.status === 'pending' && new Date(r.expiresAt).getTime() > now) || null;

/** Why this job cannot be resumed right now, or null when it can. `parent` is needed for the booked time of an hourly job. */
const blockedReason = (a, parent, now = Date.now()) => {
  const rules = a.resumeRules;
  if (!rules?.enabled || a.bookingType === 'THEKA') return 'Resume is not available for this booking.';
  if (a.assignmentStatus !== 'CONFIRMED' || a.completionStatus !== 'PENDING' || a.settlementStatus !== 'PENDING') return 'This job is already finished.';
  if (a.workStatus !== 'SUBMITTED' || !a.workSubmittedAt) return 'Work can be resumed only after Stop Work.';
  const stoppedAt = new Date(a.workSubmittedAt).getTime();
  if (now - stoppedAt > rules.windowMinutes * 60000 || istDate(stoppedAt) !== istDate(now)) return 'It is too late to resume this work.';
  if (a.endOtpDispute && (a.endOtpDispute.isActive || a.endOtpDispute.workerPercent != null)) return 'Support is handling this job.';
  if (a.qrPayment?.status === 'PENDING' && a.qrPayment.expiresAt && new Date(a.qrPayment.expiresAt).getTime() > now) return 'A UPI QR is open. Pay it or wait until it expires.';
  if (todays(a).filter((r) => r.status === 'accepted').length >= rules.maxPerJob) return 'This work was already resumed the most times allowed.';
  const log = a.bookingType === 'DAILY' ? dayLog(a, dayOf(a)) : null;
  const startedAt = log?.workStartedAt || a.workStartedAt;
  if (!startedAt) return 'Work has not started.';
  const worked = (stoppedAt - new Date(startedAt).getTime()) / 60000 - (Number(log?.breakDurationMinutes ?? a.breakDurationMinutes) || 0);
  const full = a.bookingType === 'DAILY' ? (Number(a.workDurationHours) || 8) * 60 : bookedMinutes(parent);
  if (full - worked < MIN_LEFT_MINUTES) return 'The booked time is already used up.';
  return null;
};

/** What a screen needs to draw the Resume controls. */
const resumeState = (a, parent, now = Date.now()) => {
  if (!a?.resumeRules?.enabled) return null;
  const pending = pendingOf(a, now);
  const reason = blockedReason(a, parent, now);
  if (reason && !pending) return null;
  return {
    isCash: Boolean(a.isCashBooking) || a.paymentMethod === 'cash',
    canRequest: !reason && !pending,
    pending: !reason && pending ? { by: pending.by, expiresAt: pending.expiresAt } : null,
    lastDeclinedBy: todays(a).slice(-1)[0]?.status === 'declined' ? todays(a).slice(-1)[0].by : null
  };
};

/** For the admin: every request, who asked and how it ended. */
const resumeHistory = (a, now = Date.now()) => (a?.resumeRequests || []).map((r) => ({
  dayNumber: r.dayNumber ?? null, by: r.by, at: r.at, stoppedAt: r.stoppedAt, respondedAt: r.respondedAt || null,
  status: r.status === 'pending' && new Date(r.expiresAt).getTime() <= now ? 'expired' : r.status
}));

const load = async (assignmentId) => {
  const a = await IndWorkerAssignment.findById(assignmentId);
  if (!a) throw fail(404, 'Assignment not found.');
  const parent = await WorkerBookingRequest.findById(a.parentRequestId).select('bookingType durationMinutes startTime endTime workTitle');
  return { a, parent };
};

/** The same worker is working on, or travelling to, another job: two clocks must never run at once. */
const assertNotBusyElsewhere = async (a, now) => {
  const busy = await IndWorkerAssignment.exists({
    _id: { $ne: a._id }, workerId: a.workerId, assignmentStatus: 'CONFIRMED', completionStatus: 'PENDING',
    updatedAt: { $gt: new Date(now.getTime() - 24 * 3600000) }, // an old job left open does not count
    $or: [
      { workStatus: 'IN_PROGRESS' },
      { workStatus: { $in: ['NOT_STARTED', null] }, journeyStatus: { $in: ['JOURNEY_STARTED', 'ARRIVED'] } }
    ]
  });
  if (busy) throw fail(409, 'The worker has started another job, so this work cannot be resumed.');
};

const openFilter = (a) => ({
  _id: a._id, assignmentStatus: 'CONFIRMED', completionStatus: 'PENDING', settlementStatus: 'PENDING',
  workStatus: 'SUBMITTED', workSubmittedAt: a.workSubmittedAt,
  // a DAILY End OTP that was just accepted closes the day: no resume after it
  ...(a.bookingType === 'DAILY' ? { dailyLogs: { $elemMatch: { dayNumber: dayOf(a), completionOtpVerifiedAt: null } } } : {})
});

/** `side` is 'farmer' or 'worker' (a Team Leader acts as the worker for an offline member). */
const requestResume = async ({ assignmentId, side, actorId, now = new Date() }) => {
  const { a, parent } = await load(assignmentId);
  const reason = blockedReason(a, parent, now.getTime());
  if (reason) throw fail(409, reason);
  const pending = pendingOf(a, now.getTime());
  if (pending) {
    if (pending.by === side) return { assignment: a, parent, created: false };
    throw fail(409, 'The other side already asked to resume. Please answer that request.');
  }
  await assertNotBusyElsewhere(a, now);
  const entry = {
    dayNumber: dayOf(a), by: side, byId: actorId, at: now, stoppedAt: a.workSubmittedAt, status: 'pending',
    expiresAt: new Date(now.getTime() + a.resumeRules.expiryMinutes * 60000)
  };
  // the count of requests in the filter: of two simultaneous taps only one is added
  const updated = await IndWorkerAssignment.findOneAndUpdate(
    { ...openFilter(a), resumeRequests: { $size: (a.resumeRequests || []).length } },
    { $push: { resumeRequests: entry, auditLog: { at: now, actor: side, actorId, event: 'resume_requested', meta: { dayNumber: entry.dayNumber } } } },
    { new: true }
  );
  if (!updated) throw fail(409, 'This job changed just now. Please refresh.');
  return { assignment: updated, parent, created: true };
};

/** Stop Work priced the time: take that pricing off again, so the next Stop prices the whole time afresh. */
const unpriced = (a) => {
  const rate = a.commissionRate ?? 10;
  const commissionOf = (p) => Math.floor((p * rate) / 100);
  const totals = (deltaP, commissionDeltaP) => {
    const grossP = toP(a.grossAmount) + deltaP;
    const commissionP = toP(a.commissionAmount) + commissionDeltaP;
    return { grossAmount: grossP / 100, commissionAmount: commissionP / 100, netEarning: (grossP - commissionP) / 100 };
  };
  if (a.bookingType === 'DAILY') {
    const log = dayLog(a, dayOf(a));
    if (!isPriced(log)) return {};
    const oldP = toP(log.grossAmount);
    const fullP = toP(a.agreedRate);
    return {
      ...totals(fullP - oldP, commissionOf(fullP) - commissionOf(oldP)),
      'dailyLogs.$.grossAmount': null, 'dailyLogs.$.workedMinutes': null, 'dailyLogs.$.workSubmittedAt': null
    };
  }
  if (a.workedMinutes == null || a.bookedBaseMinutes == null) return {};
  const priceP = (m) => Math.round(toP(a.agreedRate) * (m / 60));
  const oldP = priceP(a.paidMinutes ?? a.workedMinutes);
  const fullP = priceP(a.bookedBaseMinutes);
  return { ...totals(fullP - oldP, commissionOf(fullP) - commissionOf(oldP)), workedMinutes: null, paidMinutes: null };
};

const respondResume = async ({ assignmentId, side, actorId, accept, now = new Date() }) => {
  const { a, parent } = await load(assignmentId);
  const pending = pendingOf(a, now.getTime());
  if (!pending) throw fail(409, 'There is no resume request to answer. It may have expired.');
  if (pending.by === side) throw fail(403, 'The other side has to answer your request.');
  const audit = { at: now, actor: side, actorId, event: accept ? 'resume_accepted' : 'resume_declined', meta: { dayNumber: dayOf(a), stoppedAt: a.workSubmittedAt } };
  const answer = { 'resumeRequests.$[r].status': accept ? 'accepted' : 'declined', 'resumeRequests.$[r].respondedAt': now };
  const arrayFilters = [{ 'r._id': pending._id, 'r.status': 'pending' }];

  if (!accept) {
    const declined = await IndWorkerAssignment.findOneAndUpdate({ _id: a._id }, { $set: answer, $push: { auditLog: audit } }, { new: true, arrayFilters });
    return { assignment: declined, parent, accepted: false };
  }

  const reason = blockedReason(a, parent, now.getTime());
  if (reason) throw fail(409, reason);
  await assertNotBusyElsewhere(a, now);
  const daily = a.bookingType === 'DAILY';
  const gapMs = now.getTime() - new Date(a.workSubmittedAt).getTime();
  const log = daily ? dayLog(a, dayOf(a)) : null;
  const shifted = new Date(new Date(log?.workStartedAt || a.workStartedAt).getTime() + gapMs);
  const set = {
    ...answer, ...unpriced(a),
    workStatus: 'IN_PROGRESS', workSubmittedAt: null, workStartedAt: shifted,
    'overdueCheck.remindedAt': null,
    // the End OTP shown for the stopped work dies with it; the next Stop issues a new one
    ...(daily
      ? { 'dailyLogs.$.workStartedAt': shifted, 'dailyLogs.$.completionOtpCode': null, 'dailyLogs.$.completionOtpHash': null }
      : { completionOtpCode: null, completionOtpHash: null })
  };
  const resumed = await IndWorkerAssignment.findOneAndUpdate(
    { ...openFilter(a), grossAmount: a.grossAmount, resumeRequests: { $elemMatch: { _id: pending._id, status: 'pending' } } },
    { $set: set, $push: { auditLog: { ...audit, meta: { ...audit.meta, pausedMinutes: Math.round(gapMs / 60000), originalStartedAt: log?.workStartedAt || a.workStartedAt } } } },
    { new: true, arrayFilters }
  );
  if (!resumed) throw fail(409, 'This job changed just now. Please refresh.');
  return { assignment: resumed, parent, accepted: true };
};

module.exports = { requestResume, respondResume, resumeState, resumeHistory, blockedReason };
