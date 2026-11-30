'use strict';

/**
 * Team THEKA: a Team Leader's team does ONE task for ONE total price (WorkerBookingRequest.contractTotal).
 *
 *   Selection      → the total is split equally among the confirmed people (utils/workerBookingMath.splitContractPaise).
 *   Start          → every member gives their own Start OTP, so the app knows who came.
 *   Leader Stop    → prepareTeamFinish: members who never started are taken off the job (their share is NOT refunded:
 *                    the task is the same) and the total is re-split equally among those who started (paise left over
 *                    go to the leader). From here every amount is final: cash to collect, QR, settlement.
 *   One End OTP    → completeTeam: the farmer gives it to the leader; every started member's job is completed and
 *                    settled through the normal settlement (online → own wallet, offline member → leader).
 *
 * A dispute can scale the whole contract (workerPercent) before it is split.
 */

const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const { toP, toINR, splitContractPaise } = require('../utils/workerBookingMath');

const entry = (event, actor, actorId, meta) => ({ at: new Date(), actor, actorId: actorId || null, event, meta: meta || null });
const fail = (status, message) => Object.assign(new Error(message), { status });

/** A Team Leader team doing a THEKA priced as one total. */
const isTeamContract = (parent) =>
  !!parent && parent.bookingType === 'THEKA' && Number(parent.contractTotal) > 0 &&
  (parent.bookingMode === 'TEAM_LEADER' || parent.requestType === 'team_leader') && !!parent.teamLeaderId;

const loadParent = (parentId) =>
  WorkerBookingRequest.findById(parentId).select('bookingType contractTotal bookingMode requestType teamLeaderId farmerId workTitle financialSnapshot paymentMethod paymentStatus status');

/** The team contract a job belongs to, or null. */
const teamContractOf = async (assignment) => {
  if (!assignment || assignment.bookingType !== 'THEKA' || !assignment.teamLeaderId) return null;
  const parent = await loadParent(assignment.parentRequestId);
  return isTeamContract(parent) ? parent : null;
};

const isLeaderJob = (assignment, parent) => String(assignment.workerId) === String(parent.teamLeaderId);

/** The contract total the team shares (what the farmer was charged for worker pay). */
const contractPaise = (parent) => {
  const snap = parent.financialSnapshot || {};
  return toP(Number(snap.maximumWorkerAmount) > 0 ? snap.maximumWorkerAmount : parent.contractTotal);
};

/** Shares of `totalPaise` for the given jobs, written as gross / commission / net. */
const shareAmounts = (shares, a) => {
  const grossP = shares.get(String(a.workerId)) || 0;
  const commissionP = Math.floor((grossP * (a.commissionRate ?? 10)) / 100);
  return { grossAmount: toINR(grossP), commissionAmount: toINR(commissionP), netEarning: toINR(grossP - commissionP) };
};

/**
 * The leader tapped Stop Work for the team: take off members who never started and re-split the total among
 * those who did. Idempotent: running it again gives the same result.
 * @returns {{ started: string[], removed: string[], shares: object }}
 */
const prepareTeamFinish = async (parentId, { actorId = null } = {}) => {
  const parent = await loadParent(parentId);
  if (!isTeamContract(parent)) throw fail(400, 'Not a team theka contract.');
  const now = new Date();
  const jobs = await IndWorkerAssignment.find({ parentRequestId: parent._id, assignmentStatus: 'CONFIRMED' });

  const removed = [];
  for (const a of jobs.filter(j => j.visitOtpStatus !== 'VERIFIED' && j.completionStatus === 'PENDING' && j.settlementStatus === 'PENDING')) {
    const done = await IndWorkerAssignment.findOneAndUpdate(
      { _id: a._id, assignmentStatus: 'CONFIRMED', visitOtpStatus: { $ne: 'VERIFIED' }, settlementStatus: 'PENDING' },
      {
        $set: { assignmentStatus: 'CANCELLED', cancelledAt: now, cancelledBy: 'system', cancellationReason: 'Did not come for the team theka (the team shared the full price)' },
        $push: { auditLog: entry('team_contract_absent', 'system', actorId, null) }
      },
      { new: true }
    );
    if (done) removed.push(String(a.workerId));
  }

  // tell the people taken off (an offline member through their leader)
  for (const wId of removed) {
    try {
      const w = await require('../models/Worker').findById(wId).select('name isOfflineMember managedByLeaderId').lean();
      const to = w?.isOfflineMember && w?.managedByLeaderId ? w.managedByLeaderId : wId;
      const { createNotification } = require('../controllers/notificationControllers/notificationController');
      await createNotification({
        workerId: to, type: 'job_cancelled', title: 'Taken off the team job',
        message: `${w?.isOfflineMember ? `${w.name || 'Your member'} was` : 'You were'} taken off "${parent.workTitle || 'the team theka'}" because the work was finished without ${w?.isOfflineMember ? 'them' : 'you'} starting it. The team shared the price.`,
        relatedId: parent._id, relatedType: 'WorkerBookingRequest'
      });
    } catch (e) { console.warn('[prepareTeamFinish] notify failed:', e.message); }
  }

  const started = await IndWorkerAssignment.find({ parentRequestId: parent._id, assignmentStatus: 'CONFIRMED', visitOtpStatus: 'VERIFIED' });
  if (!started.length) throw fail(409, 'Nobody in the team has started the work.');
  // support already decided the team's share in a dispute: keep it (Stop Work again must not undo it)
  const ruled = started.find(a => a.endOtpDispute && a.endOtpDispute.workerPercent != null);
  const totalP = ruled ? Math.round(contractPaise(parent) * Number(ruled.endOtpDispute.workerPercent) / 100) : contractPaise(parent);
  const shares = splitContractPaise(totalP, started.map(a => a.workerId), parent.teamLeaderId);

  for (const a of started) {
    if (a.completionStatus !== 'PENDING' || !['PENDING', 'FAILED'].includes(a.settlementStatus)) continue; // already paid
    const amounts = shareAmounts(shares, a);
    await IndWorkerAssignment.updateOne(
      { _id: a._id, completionStatus: 'PENDING', settlementStatus: { $in: ['PENDING', 'FAILED'] } },
      {
        $set: { ...amounts, workStatus: 'SUBMITTED', workSubmittedAt: a.workSubmittedAt || now },
        $push: { auditLog: entry('team_contract_share', 'system', actorId, { ...amounts, people: started.length }) }
      }
    );
  }
  await WorkerBookingRequest.updateOne({ _id: parent._id }, {
    $push: { auditLog: entry('team_contract_split', 'worker', actorId, { people: started.length, removed: removed.length, total: toINR(contractPaise(parent)) }) }
  });
  return { started: started.map(a => String(a.workerId)), removed, shares: Object.fromEntries([...shares].map(([k, v]) => [k, toINR(v)])) };
};

/**
 * The farmer's one End OTP was accepted on the leader's job: complete and settle every started member's job.
 * @returns {{ settled: number, failed: number }}
 */
const completeTeam = async (parentId, { actorId = null } = {}) => {
  const settlement = require('./workerSettlementService');
  const now = new Date();
  const jobs = await IndWorkerAssignment.find({ parentRequestId: parentId, assignmentStatus: 'CONFIRMED', visitOtpStatus: 'VERIFIED' });
  let settled = 0; let failed = 0;
  for (const a of jobs) {
    await IndWorkerAssignment.updateOne(
      { _id: a._id, completionStatus: 'PENDING' },
      {
        $set: { completionStatus: 'OTP_VERIFIED', completionOtpVerifiedAt: now, workCompletedAt: now, workStatus: 'SUBMITTED' },
        $push: { auditLog: entry('team_end_otp', 'worker', actorId, null) }
      }
    );
    const r = await settlement.settleAssignment(a._id, { useStoredAmounts: true });
    if (r.error) failed++; else if (r.claimed) settled++;
  }
  await settlement.finishParent(parentId);
  // what the leader now holds for members (offline members' online pay, or everyone's cash) → receiving OTP / app confirm
  try { await require('./memberPayoutService').recordForTeam(parentId); }
  catch (e) { console.error('[completeTeam] member payouts failed (retried when the job is checked):', e.message); }
  return { settled, failed };
};

/**
 * Support decides the whole team contract (dispute): the team gets `workerPercent` % of the total, split equally among
 * those who started. Online: settled now, the farmer's refund of the rest comes from the booking refund. Cash: as for
 * one job, either the cash already changed hands (settle now) or the farmer now owes the lowered total.
 */
const resolveTeamContract = async (parentId, { workerPercent, cashCollected = false, adminId = null }) => {
  const pct = Number(workerPercent);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) throw fail(400, 'Worker share must be between 0 and 100 %.');
  const settlement = require('./workerSettlementService');
  const parent = await loadParent(parentId);
  if (!isTeamContract(parent)) throw fail(400, 'Not a team theka contract.');

  const jobs = await IndWorkerAssignment.find({ parentRequestId: parent._id, assignmentStatus: 'CONFIRMED', visitOtpStatus: 'VERIFIED' });
  if (!jobs.length) throw fail(400, 'Nobody in the team started the work. Cancel the booking instead.');
  if (jobs.some(a => a.completionStatus !== 'PENDING' || !['PENDING', 'FAILED'].includes(a.settlementStatus))) {
    throw fail(409, 'This team job is already completed. Dismiss the dispute if nothing else is needed.');
  }
  // the team's people are fixed by now (members who never came are taken off)
  await prepareTeamFinish(parent._id, { actorId: adminId });

  const isCash = settlement.isCashAssignment(jobs[0], parent);
  const totalP = Math.round(contractPaise(parent) * pct / 100);
  const shares = splitContractPaise(totalP, jobs.map(a => a.workerId), parent.teamLeaderId);
  const now = new Date();
  const complete = !isCash || cashCollected || totalP === 0;
  for (const a of jobs) {
    const amounts = shareAmounts(shares, a);
    await IndWorkerAssignment.updateOne(
      { _id: a._id, completionStatus: 'PENDING', settlementStatus: { $in: ['PENDING', 'FAILED'] } },
      {
        $set: {
          ...amounts, 'endOtpDispute.isActive': false, 'endOtpDispute.workerPercent': pct, 'endOtpDispute.resolvedAt': now,
          ...(complete ? { completionStatus: 'OTP_VERIFIED', completionOtpVerifiedAt: now, workCompletedAt: now, workStatus: 'SUBMITTED' } : {}),
          ...(complete && isCash && !cashCollected ? { cashPlatformFee: 0 } : {})
        },
        $push: { auditLog: entry('team_contract_ruling', 'admin', adminId, { workerPercent: pct, ...amounts }) }
      }
    );
  }
  const refundBefore = toP((await WorkerBookingRequest.findById(parent._id).select('refundAmount').lean())?.refundAmount || 0);
  if (complete) {
    for (const a of jobs) await settlement.settleAssignment(a._id, { useStoredAmounts: true });
    await settlement.finishParent(parent._id);
    try { await require('./memberPayoutService').recordForTeam(parent._id); }
    catch (e) { console.error('[resolveTeamContract] member payouts failed:', e.message); }
  }
  const after = await WorkerBookingRequest.findById(parent._id).select('refundAmount').lean();
  return {
    completed: complete, isCash, workerPercent: pct, originalGross: toINR(contractPaise(parent)), grossAmount: toINR(totalP),
    netEarning: toINR([...shares.values()].reduce((s, p) => s + p - Math.floor((p * (jobs[0].commissionRate ?? 10)) / 100), 0)),
    refundedToFarmer: toINR(Math.max(0, toP(after?.refundAmount || 0) - refundBefore)), people: jobs.length
  };
};

const REMIND_AFTER_MS = 2 * 60 * 60 * 1000;   // 2 h after the scheduled end: remind the leader
const DISPUTE_AFTER_MS = 24 * 60 * 60 * 1000; // 24 h after the scheduled end: hand it to support

/**
 * A team THEKA that started but the leader never tapped Stop Work would wait forever (only the leader can finish it).
 * 2 h after the scheduled end the leader (and farmer) are reminded; 24 h after, an URGENT dispute is opened on the
 * leader's job, so support decides the team's pay ("Decide the team's pay" on the admin Disputes page).
 * Each step happens once per booking. Run by the worker booking scheduler.
 * @returns {{ reminded: number, disputed: number }}
 */
const checkUnfinishedTeams = async () => {
  const { getBookingScheduledExpiry } = require('./workerBookingExpiryService');
  const Dispute = require('../models/Dispute');
  const { createNotification } = require('../controllers/notificationControllers/notificationController');
  const now = Date.now();
  const out = { reminded: 0, disputed: 0 };
  const cands = await WorkerBookingRequest.find({
    bookingType: 'THEKA', contractTotal: { $gt: 0 }, teamLeaderId: { $ne: null },
    status: { $in: ['confirmed', 'in_progress', 'partially_completed'] }, teamOverdueDisputeId: null
  }).limit(100);

  for (const r of cands) {
    if (!isTeamContract(r)) continue;
    // a THEKA is one scheduled day (date + end time): never let a stray rateUnit / startDate make it look like DAILY
    const end = getBookingScheduledExpiry({ bookingType: 'THEKA', rateUnit: 'theka', scheduledDate: r.scheduledDate, startTime: r.startTime, endTime: r.endTime || '18:00' }).getTime();
    if (!Number.isFinite(end)) continue;
    if (now < end + REMIND_AFTER_MS) continue;
    const lead = await IndWorkerAssignment.findOne({ parentRequestId: r._id, workerId: r.teamLeaderId, assignmentStatus: 'CONFIRMED' });
    // only a team that started and is still running: not stopped, not finished
    if (!lead || lead.visitOtpStatus !== 'VERIFIED' || lead.workStatus === 'SUBMITTED' || lead.completionStatus !== 'PENDING') continue;
    const job = r.workTitle ? `"${r.workTitle}"` : 'the team theka';

    if (now >= end + DISPUTE_AFTER_MS) {
      const claimed = await WorkerBookingRequest.findOneAndUpdate({ _id: r._id, teamOverdueDisputeId: null }, { $set: { teamOverdueDisputeId: new (require('mongoose').Types.ObjectId)() } }, { new: true });
      if (!claimed) continue;
      try {
        const d = await Dispute.create({
          bookingDomain: 'WORKER_BOOKING', workerRequestId: r._id, assignmentId: lead._id,
          raisedBy: lead.workerId, raisedByModel: 'Worker', raisedByRole: 'WORKER', reason: 'Work Not Completed',
          description: `Automatic check: the team started ${job} but the Team Leader has not tapped Stop Work 24 hours after the scheduled end. Call the leader and the farmer, then decide the team's pay.`,
          status: 'OPEN', priority: 'URGENT', internalTags: ['TEAM_NOT_STOPPED', 'THEKA']
        });
        await WorkerBookingRequest.updateOne({ _id: r._id }, { $set: { teamOverdueDisputeId: d._id }, $push: { auditLog: entry('team_not_stopped_dispute', 'system', null, { disputeId: d._id }) } });
        try {
          const io = require('../sockets').getIO();
          if (io) io.to('admin_global').emit('new_dispute', { disputeId: d._id, bookingDomain: 'WORKER_BOOKING', reason: d.reason, priority: 'URGENT', raisedByRole: 'WORKER', createdAt: d.createdAt });
        } catch { /* non-fatal */ }
        await createNotification({ workerId: lead.workerId, type: 'dispute_update', priority: 'high', title: 'Support is checking your team job', message: `Stop Work was never tapped for ${job}. Support will call you and the farmer to settle the team's pay.`, relatedId: r._id, relatedType: 'WorkerBookingRequest' }).catch(() => {});
        await createNotification({ userId: r.farmerId, type: 'dispute_update', priority: 'high', title: 'Support is checking your team job', message: `The team did not finish ${job} in the app. Support will call you and the Team Leader.`, relatedId: r._id, relatedType: 'WorkerBookingRequest' }).catch(() => {});
        out.disputed++;
      } catch (e) {
        // nothing opened: release the claim so the next run tries again
        await WorkerBookingRequest.updateOne({ _id: r._id }, { $set: { teamOverdueDisputeId: null } });
        console.error('[checkUnfinishedTeams] dispute failed:', e.message);
      }
      continue;
    }

    if (!r.teamStopReminderAt) {
      const claimed = await WorkerBookingRequest.findOneAndUpdate({ _id: r._id, teamStopReminderAt: null }, { $set: { teamStopReminderAt: new Date() } });
      if (!claimed) continue;
      await createNotification({ workerId: lead.workerId, type: 'dispute_update', priority: 'high', title: 'Is the team task done?', message: `The scheduled time for ${job} is over. If the task is done, tap Stop Work for the team and ask the farmer for the End OTP. If you need more time, tell the farmer.`, relatedId: r._id, relatedType: 'WorkerBookingRequest', data: { link: `/worker/job/${lead._id}` } }).catch(() => {});
      await createNotification({ userId: r.farmerId, type: 'dispute_update', title: 'Team job still running', message: `The scheduled time for ${job} is over and the Team Leader has not stopped the work yet. If the task is done, ask them to tap Stop Work; then give them the End OTP.`, relatedId: r._id, relatedType: 'WorkerBookingRequest' }).catch(() => {});
      out.reminded++;
    }
  }
  return out;
};

module.exports = { checkUnfinishedTeams, isTeamContract, teamContractOf, isLeaderJob, prepareTeamFinish, completeTeam, resolveTeamContract, contractPaise };
