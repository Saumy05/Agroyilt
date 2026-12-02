'use strict';

/**
 * The Team Leader passing members their pay (models/MemberPayout.js): team THEKA shares, and offline members' pay on any job.
 *
 *   recordForTeam(parentId)  after the team job is settled: one record per member whose money the leader holds
 *                            (online job → offline members, whose share went to the leader's wallet and is HELD there;
 *                            cash job → every member, the leader collected all the cash).
 *   confirmByOtp             the leader enters the receiving OTP the offline member got by SMS (the member gives it only
 *                            after being paid).
 *   confirmByMember          a member with the app taps "I received it".
 *   resendOtp                new code for the offline member (limited).
 *   flagOverdue              not confirmed after 3 days → a dispute in the support queue.
 *   heldForLeader            ₹ of HELD online money in the leader's wallet: not withdrawable.
 */

const MemberPayout = require('../models/MemberPayout');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const Worker = require('../models/Worker');
const { issueOtp, otpMatches, OTP_MAX_ATTEMPTS } = require('../utils/otpUtil');

const OTP_TTL_MS = 7 * 24 * 60 * 60 * 1000; // the cash may change hands days later
const MAX_SENDS = 5;
const RESEND_GAP_MS = 60 * 1000;
const OVERDUE_MS = 3 * 24 * 60 * 60 * 1000;

const fail = (status, message) => Object.assign(new Error(message), { status });
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const notify = async (args) => {
  try {
    const { createNotification } = require('../controllers/notificationControllers/notificationController');
    await createNotification(args);
  } catch (e) { console.warn('[memberPayout] notify failed:', e.message); }
};

/** Sends a fresh receiving OTP to the offline member (existing login OTP SMS template: the code only). */
const sendCode = async (payout, member) => {
  const otp = issueOtp(OTP_TTL_MS);
  await MemberPayout.updateOne({ _id: payout._id }, {
    $set: { otpHash: otp.hash, otpExpiresAt: otp.expiresAt, otpAttempts: 0, otpSentAt: new Date() }, $inc: { otpSends: 1 }
  });
  if (member?.phone) {
    try { await require('./smsService').sendOTP(member.phone, otp.code); }
    catch (e) { console.warn('[memberPayout] SMS failed:', e.message); }
  }
  return otp.code;
};

/** One record per job (assignment): tells the leader and the member, and sends the offline member the receiving code. */
const createPayout = async ({ parent, a, member, leaderId, amount, source, heldAmount = null }) => {
  const confirmMethod = member?.isOfflineMember
    ? (member?.phone ? 'sms_otp' : 'leader_confirm')
    : 'member_app';
  let payout;
  try {
    payout = await MemberPayout.create({
      parentRequestId: parent._id, assignmentId: a._id, leaderId, memberId: a.workerId, amount, heldAmount,
      workTitle: parent.workTitle || null, source, confirmMethod
    });
  } catch (e) {
    if (e && e.code === 11000) return false; // already recorded
    throw e;
  }
  const job = parent.workTitle ? ` for ${parent.workTitle}` : '';
  if (confirmMethod === 'sms_otp') {
    await sendCode(payout, member);
  } else if (confirmMethod === 'member_app') {
    await notify({
      workerId: a.workerId, type: 'payment_received', priority: 'high',
      title: 'Your Team Leader has your pay',
      message: `Your Team Leader collected ₹${amount}${job} for you. Once you get it, tap "I received it" so the job is closed.`,
      relatedId: payout._id, relatedType: 'MemberPayout', data: { payoutId: payout._id, link: '/worker/wallet' }
    });
  }
  await notify({
    workerId: leaderId, type: 'payment_received', priority: 'high',
    title: `Give ₹${amount} to ${member?.name || 'your team member'}`,
    message: confirmMethod === 'sms_otp'
      ? `${member?.name || 'Your member'} got a code by SMS. Pay them ₹${amount}${job}, then enter the code they give you.`
      : confirmMethod === 'leader_confirm'
        ? `${member?.name || 'Your member'} has no phone on file. Pay them ₹${amount}${job}, then mark it as paid in Team Payments.`
        : `Pay ${member?.name || 'your member'} ₹${amount}${job}. They confirm it in their app.`,
    relatedId: payout._id, relatedType: 'MemberPayout', data: { payoutId: payout._id, link: '/worker/team-payouts' }
  });
  return true;
};

/**
 * HOURLY, DAILY and per-worker THEKA jobs of an OFFLINE member: their pay went to (or was collected by) the Team Leader,
 * so the leader owes it. Called by settleAssignment, after the wallet credit and before the leader's dues are recovered
 * from it. Online members are paid on their own. Team THEKA is left to recordForTeam.
 *   amount     what the member is owed (net pay + travel)
 *   heldAmount how much of it was credited to the leader's wallet now (locked until confirmed)
 */
const recordForOfflineMember = async ({ assignment: a, amount, heldAmount = 0, cash }) => {
  const owed = round2(amount);
  if (!(owed > 0)) return false;
  const member = await Worker.findById(a.workerId).select('name phone isOfflineMember managedByLeaderId').lean();
  if (!member?.isOfflineMember) return false;
  const leaderId = a.teamLeaderId || member.managedByLeaderId;
  if (!leaderId || String(leaderId) === String(a.workerId)) return false;
  const parent = await WorkerBookingRequest.findById(a.parentRequestId).select('teamLeaderId workTitle bookingType contractTotal bookingMode requestType');
  if (!parent || require('./teamThekaService').isTeamContract(parent)) return false;
  return createPayout({
    parent, a, member, leaderId, amount: owed,
    source: cash ? 'cash' : 'online_held', heldAmount: cash ? null : round2(Math.min(heldAmount, owed))
  });
};

/**
 * After a team THEKA job is settled: record what the leader holds for each member. Idempotent (one per job).
 * @returns {number} records created
 */
const recordForTeam = async (parentId) => {
  const parent = await WorkerBookingRequest.findById(parentId).select('teamLeaderId workTitle bookingType contractTotal bookingMode requestType paymentMethod paymentStatus');
  if (!require('./teamThekaService').isTeamContract(parent)) return 0;
  const leaderId = String(parent.teamLeaderId);
  const jobs = await IndWorkerAssignment.find({ parentRequestId: parent._id, settlementStatus: 'SETTLED', workerId: { $ne: parent.teamLeaderId } });
  const { isCashAssignment } = require('./workerSettlementService');
  let created = 0;
  for (const a of jobs) {
    const amount = round2(a.netEarning);
    if (!(amount > 0)) continue;
    const member = await Worker.findById(a.workerId).select('name phone isOfflineMember').lean();
    const cash = isCashAssignment(a, parent);
    if (!cash && !member?.isOfflineMember) continue; // online pay already in the member's own wallet
    if (await createPayout({ parent, a, member, leaderId: parent.teamLeaderId, amount, source: cash ? 'cash' : 'online_held' })) created++;
  }
  return created;
};

const markPaid = async (payout, by) => {
  const done = await MemberPayout.findOneAndUpdate(
    { _id: payout._id, status: 'HELD' },
    { $set: { status: 'PAID', confirmedAt: new Date(), confirmedBy: by, otpHash: null } },
    { new: true }
  );
  if (!done) return MemberPayout.findById(payout._id);
  const job = done.workTitle ? ` for ${done.workTitle}` : '';
  await notify({ workerId: done.leaderId, type: 'payment_success', title: 'Member payment confirmed', message: `₹${done.amount}${job} paid to your team member is confirmed.`, relatedId: done._id, relatedType: 'MemberPayout' });
  if (by !== 'member_app') await notify({ workerId: done.memberId, type: 'payment_success', title: 'Payment confirmed', message: `You received ₹${done.amount}${job} from your Team Leader.`, relatedId: done._id, relatedType: 'MemberPayout' });
  if (done.disputeId) {
    await require('../models/Dispute').updateOne({ _id: done.disputeId }, { $addToSet: { internalTags: 'MEMBER_PAID_LATER' }, $set: { priority: 'LOW' } });
  }
  return done;
};

/** The leader enters the receiving OTP the offline member gave them (or confirms directly when the member has no phone). */
const confirmByOtp = async ({ payoutId, leaderId, otp }) => {
  const p = await MemberPayout.findOne({ _id: payoutId, leaderId });
  if (!p) throw fail(404, 'Payment not found.');
  if (p.status === 'PAID') return p;
  if (p.confirmMethod === 'leader_confirm') return markPaid(p, 'leader_confirm');
  if (p.confirmMethod !== 'sms_otp') throw fail(400, 'This member confirms the payment in their own app.');
  if (!p.otpHash || (p.otpExpiresAt && p.otpExpiresAt < new Date())) throw fail(410, 'The code has expired. Send a new code to the member.');
  if ((p.otpAttempts || 0) >= OTP_MAX_ATTEMPTS) throw fail(429, 'Too many wrong codes. Send a new code to the member.');
  if (!otpMatches(otp, p.otpHash)) {
    await MemberPayout.updateOne({ _id: p._id }, { $inc: { otpAttempts: 1 } });
    throw fail(400, 'Wrong code. Ask the member for the code in their SMS.');
  }
  return markPaid(p, 'leader_otp');
};

/** A member with the app confirms they received their share. */
const confirmByMember = async ({ payoutId, memberId }) => {
  const p = await MemberPayout.findOne({ _id: payoutId, memberId });
  if (!p) throw fail(404, 'Payment not found.');
  if (p.status === 'PAID') return p;
  if (p.confirmMethod !== 'member_app') throw fail(400, 'This payment is confirmed with the SMS code.');
  return markPaid(p, 'member_app');
};

/**
 * Support confirmed with the leader and the member (by phone) that the member was paid: close it without the code.
 * @returns the payout (PAID)
 */
const confirmByAdmin = async ({ payoutId }) => {
  const p = await MemberPayout.findById(payoutId);
  if (!p) throw fail(404, 'Payment not found.');
  if (p.status === 'PAID') return p;
  return markPaid(p, 'admin');
};

/** The member payment a dispute is about (the 3-day check opens one per payment), or null. */
const forDispute = async (dispute) => {
  if (!dispute) return null;
  return MemberPayout.findOne({ $or: [{ disputeId: dispute._id }, ...(dispute.assignmentId ? [{ assignmentId: dispute.assignmentId }] : [])] })
    .populate('leaderId', 'name phone').populate('memberId', 'name phone isOfflineMember');
};

/** A new receiving code for the offline member. */
const resendOtp = async ({ payoutId, leaderId }) => {
  const p = await MemberPayout.findOne({ _id: payoutId, leaderId });
  if (!p) throw fail(404, 'Payment not found.');
  if (p.status === 'PAID') throw fail(400, 'This payment is already confirmed.');
  if (p.confirmMethod === 'leader_confirm') throw fail(400, 'This member has no phone number on file. Mark it as paid directly.');
  if (p.confirmMethod !== 'sms_otp') throw fail(400, 'This member confirms the payment in their own app.');
  if ((p.otpSends || 0) >= MAX_SENDS) throw fail(429, 'The code was sent too many times. Please contact support.');
  if (p.otpSentAt && Date.now() - p.otpSentAt.getTime() < RESEND_GAP_MS) throw fail(429, 'Please wait a minute before sending a new code.');
  const member = await Worker.findById(p.memberId).select('phone').lean();
  if (!member?.phone) throw fail(400, 'This member has no phone number on file.');
  await sendCode(p, member);
  return MemberPayout.findById(p._id);
};

/** ₹ held in the leader's wallet for offline members with SMS OTP confirmation (not withdrawable until confirmed). */
const heldForLeader = async (leaderId) => {
  const rows = await MemberPayout.aggregate([
    { $match: { leaderId: new (require('mongoose').Types.ObjectId)(String(leaderId)), status: 'HELD', source: 'online_held', confirmMethod: 'sms_otp' } },
    { $group: { _id: null, sum: { $sum: { $ifNull: ['$heldAmount', '$amount'] } } } }
  ]);
  return round2(rows[0]?.sum || 0);
};

/** The leader's list (what they owe) or a member's list (what they are owed). */
const listFor = async (workerId) => {
  const rows = await MemberPayout.find({ $or: [{ leaderId: workerId }, { memberId: workerId }] }).sort({ createdAt: -1 }).limit(100)
    .populate('memberId', 'name phone isOfflineMember').populate('leaderId', 'name phone').lean();
  return rows.map(r => ({
    _id: r._id, amount: r.amount, workTitle: r.workTitle, status: r.status, source: r.source, confirmMethod: r.confirmMethod,
    role: String(r.leaderId?._id || r.leaderId) === String(workerId) ? 'leader' : 'member',
    member: r.memberId ? { _id: r.memberId._id, name: r.memberId.name, isOfflineMember: !!r.memberId.isOfflineMember, hasPhone: Boolean(r.memberId.phone) } : null,
    leader: r.leaderId ? { _id: r.leaderId._id, name: r.leaderId.name } : null,
    createdAt: r.createdAt, confirmedAt: r.confirmedAt, otpSentAt: r.otpSentAt,
    canResend: r.status === 'HELD' && r.confirmMethod === 'sms_otp' && Boolean(r.memberId?.phone) && (r.otpSends || 0) < MAX_SENDS
  }));
};

/** Unconfirmed after 3 days → an open dispute in the support queue (once per payout). */
const flagOverdue = async () => {
  const Dispute = require('../models/Dispute');
  const due = await MemberPayout.find({ status: 'HELD', overdueFlaggedAt: null, createdAt: { $lt: new Date(Date.now() - OVERDUE_MS) } }).limit(50);
  let flagged = 0;
  for (const p of due) {
    const claimed = await MemberPayout.findOneAndUpdate({ _id: p._id, overdueFlaggedAt: null }, { $set: { overdueFlaggedAt: new Date() } }, { new: true });
    if (!claimed) continue;
    const leader = await Worker.findById(p.leaderId).select('name phone').lean();
    const d = await Dispute.create({
      bookingDomain: 'WORKER_BOOKING', workerRequestId: p.parentRequestId, assignmentId: p.assignmentId,
      raisedBy: p.memberId, raisedByModel: 'Worker', raisedByRole: 'WORKER', reason: 'Payment Dispute',
      description: `Automatic check: the Team Leader (${leader?.name || 'unknown'}${leader?.phone ? `, ${leader.phone}` : ''}) has not confirmed paying ₹${p.amount} to this member${p.workTitle ? ` for ${p.workTitle}` : ''} within 3 days (${p.source === 'cash' ? 'cash job' : 'money held in the leader\'s wallet'}). Call both and check.`,
      status: 'OPEN', priority: 'HIGH', internalTags: ['MEMBER_PAYOUT_OVERDUE', p.source]
    });
    await MemberPayout.updateOne({ _id: p._id }, { $set: { disputeId: d._id } });
    try {
      const io = require('../sockets').getIO();
      if (io) io.to('admin_global').emit('new_dispute', { disputeId: d._id, bookingDomain: 'WORKER_BOOKING', reason: d.reason, priority: 'HIGH', raisedByRole: 'WORKER', createdAt: d.createdAt });
    } catch { /* non-fatal */ }
    await notify({ workerId: p.leaderId, type: 'dispute_update', priority: 'high', title: 'Member payment not confirmed', message: `Your payment of ₹${p.amount} to a team member is still not confirmed after 3 days. Support will call you.`, relatedId: p._id, relatedType: 'MemberPayout' });
    flagged++;
  }
  return flagged;
};

module.exports = { recordForTeam, recordForOfflineMember, confirmByOtp, confirmByMember, confirmByAdmin, forDispute, resendOtp, heldForLeader, listFor, flagOverdue, OVERDUE_MS };
