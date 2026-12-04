'use strict';

/**
 * Worker End-OTP escape valve (HOURLY, THEKA and the current day of a DAILY job).
 *
 * reportEndOtpUnavailable  → the worker stopped work (proof submitted) but the farmer will not give the End OTP:
 *                            opens an URGENT Dispute for that one job, carrying the proof photos. The farmer can still
 *                            give the OTP; that closes the report.
 * resolveWorkerJob         → support decides what share of the agreed pay the worker gets (0–100 %):
 *                            100 = complete as agreed, 0 = nothing, anything between = a partial settlement.
 *                            The job's pay is set to that share and settled through the normal settlement, so the
 *                            farmer's refund of the rest comes from the one booking refund formula (reserve − earned).
 *
 * Cash jobs: the cash may or may not have changed hands. If support confirms the worker already holds the cash, the
 * job is settled now; otherwise only the amount is lowered and the farmer pays it (cash / UPI QR) and gives the OTP.
 */

const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const dailyPay = require('../utils/dailyPay');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const Dispute = require('../models/Dispute');
const { toP, toINR } = require('../utils/workerBookingMath');

const REASONS = ['FARMER_NOT_ANSWERING', 'FARMER_DISPUTING_WORK', 'FARMER_LEFT_FIELD', 'FARMER_REFUSED_FULL_PAY'];
const REASON_LABEL = {
  FARMER_NOT_ANSWERING: 'Farmer not answering the phone',
  FARMER_DISPUTING_WORK: 'Farmer disputing the work',
  FARMER_LEFT_FIELD: 'Farmer left the field',
  FARMER_REFUSED_FULL_PAY: 'Farmer promised full payment and then refused'
};
const OPEN_DISPUTE = { $nin: ['RESOLVED', 'DISMISSED', 'PARTIAL_SETTLEMENT', 'resolved', 'dismissed'] };

/** The DAILY day a dispute is about, or null (not a daily day's dispute). Older ones only carry a DAY_n tag. */
const disputeDay = (d) => d?.dayNumber || Number((d?.internalTags || []).map((t) => /^DAY_(\d+)$/.exec(t)?.[1]).find(Boolean)) || null;

const fail = (status, message) => Object.assign(new Error(message), { status });
const isUrl = (v) => typeof v === 'string' && /^https?:\/\//i.test(v) && v.length < 2048;
const entry = (event, actor, actorId, meta) => ({ at: new Date(), actor, actorId: actorId || null, event, meta: meta || null });

const notifyUser = async (args) => {
  try {
    const { createNotification } = require('../controllers/notificationControllers/notificationController');
    await createNotification(args);
  } catch (e) { console.warn('[workerEndOtpDispute] notify failed:', e.message); }
};

const emitAdmin = (payload) => {
  try {
    const io = require('../sockets').getIO();
    if (io) io.to('admin_global').emit('new_dispute', payload);
  } catch { /* non-fatal */ }
};

/**
 * The worker reports that the farmer will not give the End OTP.
 * @returns {{ assignment, dispute }}
 */
const reportEndOtpUnavailable = async ({ assignmentId, workerId, reason, notes = '', photos = [] }) => {
  if (!REASONS.includes(reason)) throw fail(400, 'Please select why the End OTP is unavailable.');
  const cleanNotes = String(notes || '').trim().slice(0, 500);
  const extraPhotos = (Array.isArray(photos) ? photos : []).filter(isUrl).slice(0, 3);
  const now = new Date();
  const settings = await require('../models/Settings').findOne({ type: 'global' }).select('workerDisputeReplyHours').lean();
  const farmerReplyDueAt = new Date(now.getTime() + (Number(settings?.workerDisputeReplyHours) || 48) * 3600000);

  // Atomic claim: only this worker's stopped, unpaid job, and only once at a time.
  const a = await IndWorkerAssignment.findOneAndUpdate(
    {
      _id: assignmentId, workerId, assignmentStatus: 'CONFIRMED', 
      workStatus: 'SUBMITTED', completionStatus: 'PENDING', settlementStatus: { $in: ['PENDING', 'FAILED'] },
      'endOtpDispute.isActive': { $ne: true }
    },
    {
      $set: { 'endOtpDispute.isActive': true, 'endOtpDispute.reason': reason, 'endOtpDispute.notes': cleanNotes || null, 'endOtpDispute.reportedAt': now,
        'endOtpDispute.farmerReplyDueAt': farmerReplyDueAt, 'endOtpDispute.farmerRepliedAt': null, 'endOtpDispute.farmerPaidCash': null },
      $push: { auditLog: entry('end_otp_unavailable', 'worker', workerId, { reason }) }
    },
    { new: true }
  );
  if (a) {
    // team THEKA: the leader speaks for the team (one End OTP); a member cannot report it
    const teamSvc = require('./teamThekaService');
    const team = await teamSvc.teamContractOf(a);
    if (team && !teamSvc.isLeaderJob(a, team)) {
      await IndWorkerAssignment.updateOne({ _id: a._id }, { $set: { 'endOtpDispute.isActive': false, 'endOtpDispute.reportedAt': null } });
      throw fail(409, 'Your Team Leader reports this for the whole team.');
    }
  }
  if (!a) {
    const existing = await IndWorkerAssignment.findById(assignmentId).select('workerId bookingType workStatus completionStatus endOtpDispute').lean();
    if (!existing || String(existing.workerId) !== String(workerId)) throw fail(404, 'Job not found.');
    if (existing.endOtpDispute?.isActive) throw fail(409, 'This has already been reported. Support is on it.');
    if (existing.completionStatus !== 'PENDING') throw fail(400, 'This job is already completed.');
    throw fail(400, 'Tap Stop Work and submit your work photo first.');
  }

  const evidenceUrls = [
    ...(a.completionProof?.fileUrl ? [{ url: a.completionProof.fileUrl, caption: 'Work proof photo (at Stop Work)' }] : []),
    ...extraPhotos.map((url, i) => ({ url, caption: `Completed work photo ${i + 1}` }))
  ];

  let dispute;
  try {
    if (!evidenceUrls.length) throw fail(400, 'Please add at least one photo of the completed work.');
    const evidence = evidenceUrls.map((e) => ({ ...e, uploadedBy: workerId, uploaderModel: 'Worker', uploaderRole: 'WORKER', fileType: 'image', uploadedAt: now }));
    const kind = a.bookingType === 'THEKA' ? 'Theka (fixed contract)' : a.bookingType === 'DAILY' ? `Daily (day ${a.currentDayIndex || 1})` : 'Hourly';
    const description = `${REASON_LABEL[reason]}. ${kind} job: the worker stopped work and could not get the End OTP.${cleanNotes ? ` Notes: ${cleanNotes}` : ''}`;

    const day = a.bookingType === 'DAILY' ? Number(a.currentDayIndex) || 1 : null;
    // only a dispute about the same day is reused
    dispute = await Dispute.findOne({ assignmentId: a._id, raisedBy: workerId, status: OPEN_DISPUTE, dayNumber: day });
    if (dispute) {
      dispute.evidence.push(...evidence);
      dispute.priority = 'URGENT';
      dispute.reason = 'OTP Refusal';
      dispute.internalTags = [...new Set([...(dispute.internalTags || []), 'END_OTP_UNAVAILABLE', reason])];
      await dispute.save();
    } else {
      dispute = await Dispute.create({
        bookingDomain: 'WORKER_BOOKING',
        workerRequestId: a.parentRequestId,
        assignmentId: a._id,
        raisedBy: workerId,
        raisedByModel: 'Worker',
        raisedByRole: 'WORKER',
        reason: 'OTP Refusal',
        description,
        dayNumber: day,
        evidence,
        attachments: evidence.map((e) => e.url),
        status: 'OPEN',
        priority: 'URGENT',
        internalTags: ['END_OTP_UNAVAILABLE', reason, a.bookingType || 'HOURLY', ...(day ? [`DAY_${day}`] : [])]
      });
    }
  } catch (err) {
    // nothing else changed yet: release the claim so the worker can try again
    await IndWorkerAssignment.updateOne({ _id: a._id }, { $set: { 'endOtpDispute.isActive': false, 'endOtpDispute.reportedAt': null } });
    throw err;
  }

  await IndWorkerAssignment.updateOne({ _id: a._id }, { $set: { 'endOtpDispute.disputeId': dispute._id } });

  const parent = await WorkerBookingRequest.findById(a.parentRequestId).select('farmerId workTitle bookingNumber').lean();
  emitAdmin({
    disputeId: dispute._id, bookingDomain: 'WORKER_BOOKING', reason: dispute.reason, priority: 'URGENT',
    raisedByRole: 'WORKER', bookingRef: parent?.bookingNumber || String(a.parentRequestId), createdAt: dispute.createdAt
  });
  if (parent?.farmerId) {
    await notifyUser({
      userId: parent.farmerId, type: 'dispute_update', priority: 'high',
      title: 'Worker could not get the End OTP',
      message: `The worker says the work${parent.workTitle ? ` (${parent.workTitle})` : ''} is finished but could not get the End OTP. Support will review the photos and call you. If the work is done, you can still share the End OTP. Open the booking to send your side of it.`,
      relatedId: a.parentRequestId, relatedType: 'WorkerBookingRequest',
      pushData: { type: 'dispute_update', link: `/user/farmer-worker-request/${a.parentRequestId}/track` }
    });
  }

  return { assignment: await IndWorkerAssignment.findById(a._id), dispute };
};

/** True when support's decision on this dispute is about one unfinished worker job's pay (handled here). */
const appliesTo = async (dispute) => {
  if (!dispute || dispute.bookingDomain !== 'WORKER_BOOKING' || !dispute.assignmentId) return false;
  const a = await IndWorkerAssignment.findById(dispute.assignmentId)
    .select('bookingType assignmentStatus completionStatus settlementStatus')
    .lean();
  if (!a) return false;
  return (
    a.assignmentStatus === 'CONFIRMED' &&
    a.completionStatus === 'PENDING' &&
    ['PENDING', 'FAILED'].includes(a.settlementStatus)
  );
};

/**
 * Support decides the worker's share of the agreed pay for one job (or the current unfinished day of a DAILY job).
 * @param {object} dispute
 * @param {{ workerPercent: number, cashCollected?: boolean, adminId?: any, adminName?: string }} opts
 * @returns {{ completed, isCash, workerPercent, originalGross, grossAmount, netEarning, refundedToFarmer, amountToCollect?, dayCompleted? }}
 */
const resolveWorkerJob = async (dispute, { workerPercent, cashCollected = false, adminId = null, adminName = 'Admin' } = {}) => {
  const pct = Number(workerPercent);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) throw fail(400, 'Worker share must be between 0 and 100 %.');

  const settlement = require('./workerSettlementService');
  let a = await IndWorkerAssignment.findById(dispute.assignmentId);
  if (!a) throw fail(404, 'The job for this dispute was not found.');

  // team THEKA: the decision is for the whole team contract, split equally among those who started
  const teamSvc = require('./teamThekaService');
  const team = await teamSvc.teamContractOf(a);
  if (team) {
    const r = await teamSvc.resolveTeamContract(team._id, { workerPercent: pct, cashCollected, adminId });
    const lead = await IndWorkerAssignment.findById(a._id);
    await notifyRuling({ a: lead, parent: team, pct, amounts: { netEarning: lead.netEarning }, originalGross: r.originalGross, isCash: r.isCash, completed: r.completed, refundedToFarmer: r.refundedToFarmer, amountToCollect: r.grossAmount });
    return r;
  }
  if (a.assignmentStatus !== 'CONFIRMED' || a.completionStatus !== 'PENDING' || !['PENDING', 'FAILED'].includes(a.settlementStatus)) {
    throw fail(409, 'This job is already completed or cancelled. Dismiss the dispute if nothing else is needed.');
  }
  if (a.visitOtpStatus !== 'VERIFIED') throw fail(400, 'The work never started on this job. Cancel the booking instead.');

  const isDaily = a.bookingType === 'DAILY';

  // HOURLY: the agreed pay is the time actually worked (priced at Stop Work); price it now if that did not run
  if (!isDaily && a.bookingType !== 'THEKA' && a.workStatus === 'SUBMITTED' && a.workedMinutes == null && a.endOtpDispute?.originalGross == null) {
    await settlement.repriceHourlyByTime(a._id);
    a = await IndWorkerAssignment.findById(a._id);
  }

  const parent = await WorkerBookingRequest.findById(a.parentRequestId).select('farmerId workTitle paymentMethod paymentStatus financialSnapshot refundAmount');
  const isCash = settlement.isCashAssignment(a, parent);
  const now = new Date();

  // ── DAILY: support decides the current unfinished day (`dayIdx`); earlier completed days stay intact ──
  if (isDaily) {
    const dayIdx = Number(a.currentDayIndex) || 1;
    const about = disputeDay(dispute);
    if (about && about !== dayIdx) {
      throw fail(409, `This dispute is about day ${about}, which is already closed. Today is day ${dayIdx}: its pay cannot be changed from here. Dismiss it, or settle day ${about} separately.`);
    }
    const bookedDays = Number(a.bookedDays) || 1;
    const priorDays = Math.min(Number(a.workedDays) || 0, Math.max(0, dayIdx - 1));
    // today's pay as priced at Stop Work (the full day rate if the work was never stopped)
    const originalDayGross = a.endOtpDispute?.originalGross ?? toINR(dailyPay.dayGrossPaise(a, dayIdx));

    const dayGrossP = Math.round(toP(originalDayGross) * pct / 100);
    const priorGrossP = dailyPay.dailyEarnedPaise(a, priorDays);
    const totalGrossP = priorGrossP + dayGrossP;
    const totalCommissionP = Math.floor((totalGrossP * (a.commissionRate ?? 10)) / 100);
    const totalAmounts = {
      grossAmount: toINR(totalGrossP),
      commissionAmount: toINR(totalCommissionP),
      netEarning: toINR(totalGrossP - totalCommissionP)
    };
    const dayCommissionP = Math.floor((dayGrossP * (a.commissionRate ?? 10)) / 100);
    const dayAmounts = {
      grossAmount: toINR(dayGrossP),
      commissionAmount: toINR(dayCommissionP),
      netEarning: toINR(dayGrossP - dayCommissionP)
    };
    const ruling = {
      'endOtpDispute.isActive': false, 'endOtpDispute.disputeId': dispute._id, 'endOtpDispute.workerPercent': pct,
      'endOtpDispute.originalGross': originalDayGross, 'endOtpDispute.resolvedAt': now
    };
    // the decided pay becomes today's priced pay, so cash, refund and settlement all read the same number
    await IndWorkerAssignment.updateOne(
      { _id: a._id, completionStatus: 'PENDING', 'dailyLogs.dayNumber': dayIdx },
      { $set: { 'dailyLogs.$.grossAmount': dayAmounts.grossAmount } }
    );
    const log = entry('dispute_ruling', 'admin', adminId, { disputeId: dispute._id, dayNumber: dayIdx, workerPercent: pct, originalGross: originalDayGross, dayGross: dayAmounts.grossAmount, ...totalAmounts, cashCollected: !!cashCollected, by: adminName });

    // Cash job, cash not yet paid for today: adjust today's bill (concluding remaining days if partial); farmer pays + gives End OTP
    if (isCash && !cashCollected && dayGrossP > 0) {
      const decreaseRest = dayIdx < bookedDays && pct < 100;
      const updated = await IndWorkerAssignment.findOneAndUpdate(
        { _id: a._id, assignmentStatus: 'CONFIRMED', completionStatus: 'PENDING', settlementStatus: { $in: ['PENDING', 'FAILED'] } },
        {
          $set: {
            ...totalAmounts,
            ...ruling,
            ...(decreaseRest ? { isDecreased: true, decreasedAt: now, decreaseReason: `Dispute resolved at ${pct}% on day ${dayIdx}` } : {})
          },
          $push: { auditLog: log }
        },
        { new: true }
      );
      if (!updated) throw fail(409, 'The job changed while deciding. Please refresh and try again.');
      const { buildWorkerCashCollection } = require('./workerFinancialService');
      const IndWorkerExtension = require('../models/IndWorkerExtension');
      const exts = await IndWorkerExtension.find({ parentRequestId: a.parentRequestId, status: 'CONFIRMED' });
      const cashView = buildWorkerCashCollection(updated, parent, exts);
      const amountToCollect = cashView?.today ? cashView.today.amount : (cashView?.totalToCollect ?? dayAmounts.grossAmount);
      await notifyRuling({ a: updated, parent, pct, amounts: dayAmounts, originalGross: originalDayGross, isCash, completed: false, amountToCollect, dayNumber: dayIdx });
      return { completed: false, isCash, workerPercent: pct, originalGross: originalDayGross, ...dayAmounts, refundedToFarmer: 0, amountToCollect };
    }

    // Online multi-day, not the last day, and Support approved 100% for today: complete today and advance to Day + 1
    if (!isCash && !cashCollected && pct === 100 && dayIdx < bookedDays && !a.isDecreased) {
      const wac = require('../controllers/workerControllers/workerAssignmentController');
      const breakSvc = require('./workerBreakService');
      const next = dayIdx + 1;
      const advanced = await IndWorkerAssignment.findOneAndUpdate(
        { _id: a._id, currentDayIndex: dayIdx, assignmentStatus: 'CONFIRMED', completionStatus: 'PENDING', settlementStatus: { $in: ['PENDING', 'FAILED'] } },
        {
          $inc: { workedDays: 1 },
          $set: {
            currentDayIndex: next, journeyStatus: 'NOT_STARTED', visitOtpStatus: 'PENDING', workStatus: 'NOT_STARTED', completionStatus: 'PENDING',
            'overdueCheck.remindedAt': null, 'overdueCheck.disputeId': null,
            'endOtpDispute.isActive': false, 'endOtpDispute.disputeId': null, 'endOtpDispute.workerPercent': null, 'endOtpDispute.originalGross': null, 'endOtpDispute.resolvedAt': null, 'endOtpDispute.farmerReplyDueAt': null, 'endOtpDispute.farmerRepliedAt': null,
            ...breakSvc.newDayBreakReset()
          },
          $push: { dailyLogs: wac._nextDayLog(next), auditLog: log }
        },
        { new: true }
      );
      if (!advanced) throw fail(409, 'The job changed while deciding. Please refresh and try again.');
      await IndWorkerAssignment.updateOne(
        { _id: a._id, 'dailyLogs.dayNumber': dayIdx },
        { $set: { 'dailyLogs.$.workStatus': 'COMPLETED', 'dailyLogs.$.completionOtpStatus': 'OTP_VERIFIED', 'dailyLogs.$.completionOtpVerifiedAt': now, 'dailyLogs.$.completedAt': now } }
      );
      await notifyRuling({ a: advanced, parent, pct, amounts: dayAmounts, originalGross: originalDayGross, isCash: false, completed: false, dayCompleted: true, dayNumber: dayIdx, nextDay: next });
      return { completed: false, dayCompleted: true, isCash: false, workerPercent: pct, originalGross: originalDayGross, ...dayAmounts, refundedToFarmer: 0 };
    }

    // Otherwise close the DAILY assignment at `priorDays + today's decided share` (last day, 0%, partial, or cash already taken)
    const finalWorkedDays = pct > 0 ? priorDays + 1 : priorDays;
    const endedEarly = dayIdx < bookedDays && !a.isDecreased;
    const claimed = await IndWorkerAssignment.findOneAndUpdate(
      { _id: a._id, assignmentStatus: 'CONFIRMED', completionStatus: 'PENDING', settlementStatus: { $in: ['PENDING', 'FAILED'] } },
      {
        $set: {
          ...totalAmounts,
          ...ruling,
          workedDays: finalWorkedDays,
          ...(endedEarly ? { isDecreased: true, decreasedAt: now, decreaseReason: `Dispute resolved on day ${dayIdx}` } : {}),
          completionStatus: 'OTP_VERIFIED',
          completionOtpVerifiedAt: now,
          workCompletedAt: now,
          workStatus: 'SUBMITTED',
          // cash job where nothing changed hands on any day (0% and 0 prior days): no cash to record
          ...(isCash && !cashCollected && totalGrossP === 0 ? { cashPlatformFee: 0 } : {})
        },
        $push: { auditLog: log }
      },
      { new: true }
    );
    if (!claimed) throw fail(409, 'The job changed while deciding. Please refresh and try again.');

    if (pct > 0) {
      await IndWorkerAssignment.updateOne(
        { _id: a._id, 'dailyLogs.dayNumber': dayIdx },
        { $set: { 'dailyLogs.$.workStatus': 'COMPLETED', 'dailyLogs.$.completionOtpStatus': 'OTP_VERIFIED', 'dailyLogs.$.completionOtpVerifiedAt': now, 'dailyLogs.$.completedAt': now } }
      );
    }

    const refundBefore = toP(parent?.refundAmount || 0);
    const r = await settlement.settleAssignment(a._id, { useStoredAmounts: true });
    if (r.error) console.error('[resolveWorkerJob] DAILY settlement failed (retried by the reconciler):', r.error.message);
    await settlement.finishParent(a.parentRequestId);
    const after = await WorkerBookingRequest.findById(a.parentRequestId).select('refundAmount').lean();
    const refundedToFarmer = toINR(Math.max(0, toP(after?.refundAmount || 0) - refundBefore));

    await notifyRuling({ a: claimed, parent, pct, amounts: dayAmounts, originalGross: originalDayGross, isCash, completed: true, refundedToFarmer, dayNumber: dayIdx });
    return { completed: true, isCash, workerPercent: pct, originalGross: originalDayGross, ...dayAmounts, totalGrossAmount: totalAmounts.grossAmount, refundedToFarmer };
  }

  // always a share of the ORIGINAL agreed pay (a repeated decision must not shrink it again)
  const originalGross = a.endOtpDispute?.originalGross ?? Number(a.grossAmount) ?? 0;
  const grossP = Math.round(toP(originalGross) * pct / 100);
  const commissionP = Math.floor((grossP * (a.commissionRate ?? 10)) / 100);
  const amounts = { grossAmount: toINR(grossP), commissionAmount: toINR(commissionP), netEarning: toINR(grossP - commissionP) };
  const ruling = {
    'endOtpDispute.isActive': false, 'endOtpDispute.disputeId': dispute._id, 'endOtpDispute.workerPercent': pct,
    'endOtpDispute.originalGross': originalGross, 'endOtpDispute.resolvedAt': now
  };
  const log = entry('dispute_ruling', 'admin', adminId, { disputeId: dispute._id, workerPercent: pct, originalGross, ...amounts, cashCollected: !!cashCollected, by: adminName });

  // Cash job, cash not yet paid: lower what the farmer owes; the normal cash / QR payment and End OTP finish it
  if (isCash && !cashCollected && grossP > 0) {
    const updated = await IndWorkerAssignment.findOneAndUpdate(
      { _id: a._id, assignmentStatus: 'CONFIRMED', completionStatus: 'PENDING', settlementStatus: { $in: ['PENDING', 'FAILED'] } },
      { $set: { ...amounts, ...ruling }, $push: { auditLog: log } },
      { new: true }
    );
    if (!updated) throw fail(409, 'The job changed while deciding. Please refresh and try again.');
    const { buildWorkerCashCollection } = require('./workerFinancialService');
    const IndWorkerExtension = require('../models/IndWorkerExtension');
    const exts = await IndWorkerExtension.find({ parentRequestId: a.parentRequestId, status: 'CONFIRMED' });
    const amountToCollect = buildWorkerCashCollection(updated, parent, exts)?.totalToCollect ?? amounts.grossAmount;
    await notifyRuling({ a: updated, parent, pct, amounts, originalGross, isCash, completed: false, amountToCollect });
    return { completed: false, isCash, workerPercent: pct, originalGross, ...amounts, refundedToFarmer: 0, amountToCollect };
  }

  // Otherwise the job is completed now at the decided pay and settled through the normal path
  const claimed = await IndWorkerAssignment.findOneAndUpdate(
    { _id: a._id, assignmentStatus: 'CONFIRMED', completionStatus: 'PENDING', settlementStatus: { $in: ['PENDING', 'FAILED'] } },
    {
      $set: {
        ...amounts, ...ruling, completionStatus: 'OTP_VERIFIED', completionOtpVerifiedAt: now, workCompletedAt: now, workStatus: 'SUBMITTED',
        // cash job where nothing changed hands (0 %): there is no cash to record
        ...(isCash && !cashCollected ? { cashPlatformFee: 0 } : {})
      },
      $push: { auditLog: log }
    },
    { new: true }
  );
  if (!claimed) throw fail(409, 'The job changed while deciding. Please refresh and try again.');

  const refundBefore = toP(parent?.refundAmount || 0);
  const r = await settlement.settleAssignment(a._id, { useStoredAmounts: true });
  if (r.error) console.error('[resolveWorkerJob] settlement failed (retried by the reconciler):', r.error.message);
  await settlement.finishParent(a.parentRequestId);
  const after = await WorkerBookingRequest.findById(a.parentRequestId).select('refundAmount').lean();
  const refundedToFarmer = toINR(Math.max(0, toP(after?.refundAmount || 0) - refundBefore));

  await notifyRuling({ a: claimed, parent, pct, amounts, originalGross, isCash, completed: true, refundedToFarmer });
  return { completed: true, isCash, workerPercent: pct, originalGross, ...amounts, refundedToFarmer };
};

const notifyRuling = async ({ a, parent, pct, amounts, originalGross, isCash, completed, dayCompleted = false, dayNumber = null, nextDay = null, amountToCollect, refundedToFarmer }) => {
  const dayLabel = dayNumber ? ` (Day ${dayNumber})` : '';
  const job = `${parent?.workTitle ? ` for ${parent.workTitle}` : ''}${dayLabel}`;
  const share = pct === 100 ? 'the full agreed pay' : `${pct}% of the agreed ₹${originalGross}`;
  await notifyUser({
    workerId: a.workerId, type: 'dispute_update', priority: 'high',
    title: 'Support has decided your job',
    message: dayCompleted
      ? `Support approved Day ${dayNumber}${parent?.workTitle ? ` for ${parent.workTitle}` : ''} (₹${amounts.netEarning} after commission). Next working day is Day ${nextDay}.`
      : completed
      ? `Support reviewed the job${job}: you get ${share} (₹${amounts.netEarning} after commission).`
      : `Support reviewed the job${job}: the pay is set to ${share}. Collect ₹${amountToCollect} from the farmer (cash or UPI QR), then take the End OTP.`,
    relatedId: a._id, relatedType: 'IndWorkerAssignment',
    data: { assignmentId: a._id, workerPercent: pct }
  });
  if (parent?.farmerId) {
    await notifyUser({
      userId: parent.farmerId, type: 'dispute_update', priority: 'high',
      title: 'Support has decided the worker job',
      message: dayCompleted
        ? `Support approved Day ${dayNumber}${parent?.workTitle ? ` for ${parent.workTitle}` : ''}. Day ${nextDay} is scheduled next.`
        : completed
        ? `Support reviewed the job${job}: the worker is paid ${share}.${refundedToFarmer > 0 ? ` ₹${refundedToFarmer} was refunded to your wallet.` : (!isCash && pct < 100 ? ' The rest is refunded to your wallet when the booking finishes.' : '')}`
        : `Support reviewed the job${job}: you now owe ₹${amountToCollect}. Pay the worker (cash or UPI QR) and share the End OTP.`,
      relatedId: a.parentRequestId, relatedType: 'WorkerBookingRequest',
      pushData: { type: 'dispute_update', link: `/user/farmer-worker-request/${a.parentRequestId}/track` }
    });
  }
};

/** The farmer gave the End OTP after all: the report is no longer active (support can dismiss the dispute). */
const closeOnOtp = async (assignmentId) => {
  const a = await IndWorkerAssignment.findOneAndUpdate(
    { _id: assignmentId, 'endOtpDispute.isActive': true },
    { $set: { 'endOtpDispute.isActive': false }, $push: { auditLog: entry('end_otp_given_after_report', 'system', null, null) } },
    { new: true }
  );
  if (a?.endOtpDispute?.disputeId) {
    await Dispute.updateOne({ _id: a.endOtpDispute.disputeId }, { $addToSet: { internalTags: 'FARMER_GAVE_OTP_LATER' }, $set: { priority: 'LOW' } });
  }
};

/**
 * The farmer's side of an open report: whether they paid the cash, and a note. Added to the dispute; once per report.
 */
const farmerReply = async ({ assignmentId, farmerId, paidCash = false, note = '' }) => {
  const clean = String(note || '').trim().slice(0, 500);
  if (!paidCash && !clean) throw fail(400, 'Write what happened, or tick that you already paid the cash.');
  const now = new Date();
  const a = await IndWorkerAssignment.findOneAndUpdate(
    {
      _id: assignmentId, farmerId, completionStatus: 'PENDING', 'endOtpDispute.farmerRepliedAt': null,
      // a worker's report, or the dispute the system opened for a job left unclosed
      $or: [{ 'endOtpDispute.isActive': true }, { 'overdueCheck.disputeId': { $ne: null }, 'endOtpDispute.farmerReplyDueAt': { $ne: null } }]
    },
    { $set: { 'endOtpDispute.farmerRepliedAt': now, 'endOtpDispute.farmerPaidCash': !!paidCash }, $push: { auditLog: entry('farmer_replied_to_report', 'farmer', farmerId, { paidCash: !!paidCash }) } },
    { new: true }
  );
  if (!a) throw fail(409, 'There is no open report to answer, or you already answered it.');
  const id = a.endOtpDispute.isActive ? a.endOtpDispute.disputeId : a.overdueCheck.disputeId;
  await Dispute.updateOne({ _id: id }, {
    $set: { farmerReply: { paidCash: !!paidCash, note: clean || null, at: now } },
    $addToSet: { internalTags: { $each: ['FARMER_REPLIED', ...(paidCash ? ['FARMER_SAYS_CASH_PAID'] : [])] } }
  });
  return a;
};

/** Support dismissed a dispute: the job is no longer "reported", so it can be reported again, resumed or closed normally. */
const releaseDismissed = async (dispute) => {
  if (!dispute?.assignmentId) return;
  await IndWorkerAssignment.updateOne(
    { _id: dispute.assignmentId, 'endOtpDispute.disputeId': dispute._id, 'endOtpDispute.isActive': true },
    { $set: { 'endOtpDispute.isActive': false, 'endOtpDispute.farmerReplyDueAt': null }, $push: { auditLog: entry('report_dismissed', 'admin', null, { disputeId: dispute._id }) } }
  );
  // the farmer's reply card of an automatic dispute goes too (the overdue claim stays, so it is not opened again)
  await IndWorkerAssignment.updateOne({ _id: dispute.assignmentId, 'overdueCheck.disputeId': dispute._id }, { $set: { 'endOtpDispute.farmerReplyDueAt': null } });
};

const HOUR = 60 * 60 * 1000;
const REMIND_AFTER_MS = 2 * HOUR;    // never stopped: remind 2 h after the job should have ended
const DISPUTE_AFTER_MS = 24 * HOUR;  // never stopped (24 h after the end) or stopped with no End OTP (24 h after Stop)

/** When a started job (or current day of a DAILY job) should have ended. */
const expectedEnd = (a, parent) => {
  if (a.bookingType === 'DAILY') {
    const dayIdx = Number(a.currentDayIndex) || 1;
    const log = (a.dailyLogs || []).find((l) => l.dayNumber === dayIdx);
    const shiftMs = (Number(a.shiftDurationHours) || 9) * HOUR;
    const { computeStartWindows } = require('./workerScheduleService');
    const { startAt } = parent?.startDate ? computeStartWindows(parent, a, dayIdx, {}) : { startAt: null };
    const startedRaw = log?.workStartedAt || a.workStartedAt;
    const startedAt = startedRaw ? new Date(startedRaw).getTime() : NaN;
    const end = Math.max(startAt ? startAt.getTime() + shiftMs : 0, Number.isFinite(startedAt) ? startedAt + shiftMs : 0);
    return end || null;
  }
  const { getBookingScheduledExpiry } = require('./workerBookingExpiryService');
  // (the shared helper falls back to "a day from now" without a date: only trust it when the booking has one)
  const scheduled = !parent.scheduledDate ? NaN : getBookingScheduledExpiry({
    bookingType: a.bookingType, rateUnit: a.bookingType === 'THEKA' ? 'theka' : 'hourly',
    scheduledDate: parent.scheduledDate, startTime: parent.startTime, endTime: parent.endTime || (a.bookingType === 'THEKA' ? '18:00' : null)
  }).getTime();
  let end = Number.isFinite(scheduled) ? scheduled : 0;
  if (a.bookingType !== 'THEKA' && a.workStartedAt) {
    const { bookedMinutes } = require('../utils/workerBookingMath'); // includes extension minutes
    end = Math.max(end, new Date(a.workStartedAt).getTime() + (bookedMinutes(parent) + (Number(a.breakDurationMinutes) || 0)) * 60000);
  }
  return end || null;
};

/** Who hears about a worker's job: the worker, or the Team Leader for an offline member. */
const workerRecipient = async (a) => {
  const w = await require('../models/Worker').findById(a.workerId).select('name isOfflineMember managedByLeaderId').lean();
  return { to: w?.isOfflineMember && w?.managedByLeaderId ? w.managedByLeaderId : a.workerId, name: w?.name || 'the worker', offline: !!w?.isOfflineMember };
};

/**
 * Started HOURLY / THEKA / DAILY jobs left open would never be paid or refunded:
 *   never stopped        → 2 h after the expected end: remind worker + farmer; 24 h after: URGENT dispute (WORK_NOT_STOPPED)
 *   stopped, no End OTP  → 24 h after Stop Work, if the worker did not report it: URGENT dispute (END_OTP_NOT_GIVEN)
 * On a team THEKA only the leader's job is looked at for "no End OTP" (members follow the leader); a leader who never
 * stops is handled by teamThekaService.checkUnfinishedTeams. Support decides the pay on the dispute (admin Disputes page).
 * Each step happens once per job (or per DAILY day). Run by the worker booking scheduler.
 */
const checkUnfinishedJobs = async () => {
  const teamSvc = require('./teamThekaService');
  const now = Date.now();
  const out = { reminded: 0, disputed: 0 };
  const jobs = await IndWorkerAssignment.find({
    bookingType: { $in: ['HOURLY', 'THEKA', 'DAILY'] }, assignmentStatus: 'CONFIRMED', visitOtpStatus: 'VERIFIED',
    completionStatus: 'PENDING', settlementStatus: { $in: ['PENDING', 'FAILED'] },
    'endOtpDispute.isActive': { $ne: true }, 'overdueCheck.disputeId': null
  }).limit(200);

  for (const a of jobs) {
    const parent = await WorkerBookingRequest.findById(a.parentRequestId)
      .select('farmerId workTitle scheduledDate startDate endDate reportingTime startTime endTime durationMinutes bookingType contractTotal bookingMode requestType teamLeaderId status');
    if (!parent || !['confirmed', 'in_progress', 'partially_completed'].includes(parent.status)) continue;
    const isDaily = a.bookingType === 'DAILY';
    const dayIdx = Number(a.currentDayIndex) || 1;
    const dayLog = isDaily ? (a.dailyLogs || []).find((l) => l.dayNumber === dayIdx) : null;
    const team = !isDaily && teamSvc.isTeamContract(parent) ? parent : null;
    const dayNote = isDaily ? ` (Day ${dayIdx} of ${a.bookedDays || 1})` : '';
    const job = (parent.workTitle ? `"${parent.workTitle}"` : 'the job') + dayNote;

    let kind = null;
    if (a.workStatus === 'SUBMITTED') {
      // stopped: members of a team follow their leader's job
      if (team && !teamSvc.isLeaderJob(a, team)) continue;
      const stoppedAt = new Date(dayLog?.workSubmittedAt || a.workSubmittedAt || a.updatedAt).getTime();
      if (now >= stoppedAt + DISPUTE_AFTER_MS) kind = 'END_OTP_NOT_GIVEN';
    } else {
      if (team) continue; // a team that is still working: checkUnfinishedTeams
      const end = expectedEnd(a, parent);
      if (!end) continue;
      if (now >= end + DISPUTE_AFTER_MS) kind = 'WORK_NOT_STOPPED';
      else if (now >= end + REMIND_AFTER_MS && !a.overdueCheck?.remindedAt) {
        const claimed = await IndWorkerAssignment.findOneAndUpdate({ _id: a._id, 'overdueCheck.remindedAt': null }, { $set: { 'overdueCheck.remindedAt': new Date() } });
        if (!claimed) continue;
        const who = await workerRecipient(a);
        const stopLabel = isDaily ? 'Stop Today' : 'Stop Work';
        await notifyUser({ workerId: who.to, type: 'dispute_update', priority: 'high', title: 'Is the work done?',
          message: `The booked time for ${job} is over${who.offline ? ` (${who.name})` : ''}. If the work is done, tap ${stopLabel} and ask the farmer for the End OTP.`,
          relatedId: a._id, relatedType: 'IndWorkerAssignment', data: { link: `/worker/job/${a._id}` } });
        await notifyUser({ userId: parent.farmerId, type: 'dispute_update', title: 'Work still running', priority: 'high',
          message: `The booked time for ${job} is over and ${who.name} has not stopped the work yet. If it is done, ask them to tap ${stopLabel}, then give the End OTP.`,
          relatedId: parent._id, relatedType: 'WorkerBookingRequest' });
        out.reminded++;
      }
    }
    if (!kind) continue;

    // open the dispute once: claim with a placeholder id first
    const claim = await IndWorkerAssignment.findOneAndUpdate(
      { _id: a._id, 'overdueCheck.disputeId': null, 'endOtpDispute.isActive': { $ne: true }, completionStatus: 'PENDING' },
      { $set: { 'overdueCheck.disputeId': new (require('mongoose').Types.ObjectId)() } }
    );
    if (!claim) continue;
    try {
      const who = await workerRecipient(a);
      const stopLabel = isDaily ? 'Stop Today' : 'Stop Work';
      const text = kind === 'WORK_NOT_STOPPED'
        ? `Automatic check: ${who.name} started ${job} but never tapped ${stopLabel}, 24 hours after it should have ended. Call the worker and the farmer, then decide the pay.`
        : `Automatic check: ${who.name} stopped ${job} more than 24 hours ago but the job was never closed with the End OTP. Call the worker and the farmer, then decide the pay.`;
      const d = await Dispute.create({
        bookingDomain: 'WORKER_BOOKING', workerRequestId: parent._id, assignmentId: a._id,
        raisedBy: a.workerId, raisedByModel: 'Worker', raisedByRole: 'WORKER',
        reason: kind === 'WORK_NOT_STOPPED' ? 'Work Not Completed' : 'OTP Refusal', description: text,
        evidence: a.completionProof?.fileUrl ? [{ url: a.completionProof.fileUrl, caption: 'Work proof photo (at Stop Work)', uploadedBy: a.workerId, uploaderModel: 'Worker', uploaderRole: 'WORKER', fileType: 'image' }] : [],
        dayNumber: isDaily ? dayIdx : null,
        status: 'OPEN', priority: 'URGENT', internalTags: [kind, a.bookingType, ...(isDaily ? [`DAY_${dayIdx}`] : [])]
      });
      const replyHours = Number((await require('../models/Settings').findOne({ type: 'global' }).select('workerDisputeReplyHours').lean())?.workerDisputeReplyHours) || 48;
      await IndWorkerAssignment.updateOne({ _id: a._id }, { $set: { 'overdueCheck.disputeId': d._id, 'endOtpDispute.farmerReplyDueAt': new Date(Date.now() + replyHours * HOUR), 'endOtpDispute.farmerRepliedAt': null }, $push: { auditLog: entry(kind === 'WORK_NOT_STOPPED' ? 'overdue_not_stopped_dispute' : 'overdue_no_end_otp_dispute', 'system', null, { disputeId: d._id, ...(isDaily ? { dayNumber: dayIdx } : {}) }) } });
      emitAdmin({ disputeId: d._id, bookingDomain: 'WORKER_BOOKING', reason: d.reason, priority: 'URGENT', raisedByRole: 'WORKER', createdAt: d.createdAt });
      await notifyUser({ workerId: who.to, type: 'dispute_update', priority: 'high', title: 'Support is checking your job', message: `${job} was not closed in the app. Support will call you and the farmer to settle the pay.`, relatedId: a._id, relatedType: 'IndWorkerAssignment' });
      await notifyUser({ userId: parent.farmerId, type: 'dispute_update', priority: 'high', title: 'Support is checking your booking', message: `${job} was not closed in the app. Support will call you and the worker.`, relatedId: parent._id, relatedType: 'WorkerBookingRequest' });
      out.disputed++;
    } catch (e) {
      await IndWorkerAssignment.updateOne({ _id: a._id }, { $set: { 'overdueCheck.disputeId': null } });
      console.error('[checkUnfinishedJobs] dispute failed:', e.message);
    }
  }
  return out;
};

/**
 * Returns the subset (Set of string IDs) of `workerIds` who currently have at least one started job that is
 * past its expected end + grace (2 h) without being closed, or has an open auto-overdue dispute.
 * Workers who legitimately stopped work and reported "Farmer not giving End OTP" (`endOtpDispute.isActive`)
 * are NOT blocked here. On a Team THEKA contract, only the Team Leader (who controls Stop / End OTP) is checked.
 */
const overdueUnclosedWorkerIds = async (workerIds = [], nowMs = Date.now()) => {
  const ids = [...new Set((Array.isArray(workerIds) ? workerIds : [workerIds]).filter(Boolean).map(String))];
  const blocked = new Set();
  if (!ids.length) return blocked;

  const candidates = await IndWorkerAssignment.find({
    workerId: { $in: ids },
    assignmentStatus: 'CONFIRMED',
    visitOtpStatus: 'VERIFIED',
    completionStatus: 'PENDING',
    settlementStatus: { $in: ['PENDING', 'FAILED'] },
    'endOtpDispute.isActive': { $ne: true }
  })
    .select('workerId parentRequestId bookingType currentDayIndex shiftDurationHours workStatus workStartedAt breakDurationMinutes dailyLogs overdueCheck')
    .lean();

  if (!candidates.length) return blocked;

  const teamSvc = require('./teamThekaService');
  const needParent = [];
  for (const a of candidates) {
    if (a.overdueCheck?.disputeId) {
      blocked.add(String(a.workerId));
    } else if (a.workStatus === 'IN_PROGRESS') {
      needParent.push(a);
    }
  }
  if (!needParent.length) return blocked;

  const parentIds = [...new Set(needParent.map((a) => String(a.parentRequestId)).filter(Boolean))];
  const parents = await WorkerBookingRequest.find({ _id: { $in: parentIds } })
    .select('scheduledDate startDate endDate reportingTime startTime endTime durationMinutes bookingType contractTotal bookingMode requestType teamLeaderId status')
    .lean();
  const byParent = new Map(parents.map((p) => [String(p._id), p]));

  for (const a of needParent) {
    if (blocked.has(String(a.workerId))) continue;
    const parent = byParent.get(String(a.parentRequestId));
    if (!parent || !['confirmed', 'in_progress', 'partially_completed'].includes(parent.status)) continue;
    if (teamSvc.isTeamContract(parent) && !teamSvc.isLeaderJob(a, parent)) continue;
    const end = expectedEnd(a, parent);
    if (end && nowMs >= end + REMIND_AFTER_MS) {
      blocked.add(String(a.workerId));
    }
  }
  return blocked;
};

const hasOverdueUnclosedWork = async (workerId, nowMs = Date.now()) => {
  if (!workerId) return false;
  const blocked = await overdueUnclosedWorkerIds([workerId], nowMs);
  return blocked.has(String(workerId));
};

module.exports = { REASONS, REASON_LABEL, disputeDay, releaseDismissed, farmerReply, reportEndOtpUnavailable, appliesTo, resolveWorkerJob, closeOnOtp, checkUnfinishedJobs, overdueUnclosedWorkerIds, hasOverdueUnclosedWork };
