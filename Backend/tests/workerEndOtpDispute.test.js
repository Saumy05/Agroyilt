'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Worker = require('../models/Worker');
const Wallet = require('../models/Wallet');
const Dispute = require('../models/Dispute');
require('../models/SupportTicket'); // populated by the admin dispute details
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const svc = require('../services/workerEndOtpDisputeService');
const disputes = require('../controllers/commonControllers/disputeController');
const qr = require('../controllers/bookingControllers/paymentQrController');

let mongod;
const oid = () => new mongoose.Types.ObjectId();
let phoneSeq = 9200000000;
const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return { out, status(c) { out.statusCode = c; return this; }, json(b) { out.body = b; return this; } };
};
const PHOTO = 'https://res.cloudinary.com/demo/image/upload/proof.jpg';

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

/** One worker on a job that has started and been stopped (proof submitted), End OTP not given. */
const seed = async ({ bookingType = 'THEKA', cash = false, gross = 3000, assignment = {} } = {}) => {
  const worker = await Worker.create({ name: 'Ramesh', phone: String(phoneSeq++), workerType: 'WORKER', approvalStatus: 'approved', isActive: true });
  const farmerId = oid(); const parentId = oid(); const id = oid();
  await WorkerBookingRequest.collection.insertOne({
    _id: parentId, farmerId, bookingType, workTitle: 'Harvest 2 acres', status: 'in_progress',
    paymentMethod: cash ? 'cash' : 'online', paymentStatus: cash ? 'pending' : 'success', refundAmount: 0,
    durationMinutes: bookingType === 'HOURLY' ? 240 : null, startTime: '09:00', endTime: '13:00',
    financialSnapshot: { maximumWorkerAmount: gross, totalPayable: gross, commissionRate: 10, platformChargeRate: 0 }
  });
  await IndWorkerAssignment.collection.insertOne({
    _id: id, parentRequestId: parentId, farmerId, workerId: worker._id, workerType: 'INDEPENDENT', bookingType,
    agreedRate: bookingType === 'THEKA' ? gross : 100, commissionRate: 10, grossAmount: gross, commissionAmount: gross / 10, netEarning: gross * 0.9,
    paymentMethod: cash ? 'cash' : 'online', isCashBooking: cash, assignmentStatus: 'CONFIRMED', settlementStatus: 'PENDING',
    completionStatus: 'PENDING', visitOtpStatus: 'VERIFIED', workStatus: 'SUBMITTED', workStartedAt: new Date(Date.now() - 3600000),
    workSubmittedAt: new Date(), workedMinutes: bookingType === 'HOURLY' ? 240 : null, breakDurationMinutes: 0,
    completionProof: { fileUrl: PHOTO }, appliedExtensionIds: [], cashDays: [], travelCharge: 0, auditLog: [],
    ...assignment
  });
  return { worker, farmerId, parentId, id };
};
const report = (s, extra = {}) => svc.reportEndOtpUnavailable({ assignmentId: s.id, workerId: s.worker._id, reason: 'FARMER_NOT_ANSWERING', ...extra });
const walletOf = async (id) => (await Wallet.findOne({ userId: id }).lean())?.balance ?? 0;
const admin = { _id: oid(), role: 'super_admin', name: 'Asha' };

test('worker can report only after Stop Work, once; the dispute is URGENT, for that job, with the proof photo', async () => {
  const notStopped = await seed({ assignment: { workStatus: 'IN_PROGRESS' } });
  await assert.rejects(report(notStopped), /Stop Work/);

  const s = await seed();
  const { assignment, dispute } = await report(s, { notes: 'Farmer switched off phone' });
  assert.equal(assignment.endOtpDispute.isActive, true);
  assert.equal(String(assignment.endOtpDispute.disputeId), String(dispute._id));
  assert.equal(dispute.priority, 'URGENT');
  assert.equal(dispute.reason, 'OTP Refusal');
  assert.equal(String(dispute.assignmentId), String(s.id));
  assert.equal(dispute.evidence[0].url, PHOTO);
  await assert.rejects(report(s), /already been reported/);
});

test('DAILY jobs are not handled by this report', async () => {
  const s = await seed({ bookingType: 'DAILY' });
  await assert.rejects(report(s), /daily/i);
});

test('online THEKA, worker gets 60%: worker paid 60% of the contract, farmer refunded the other 40%, job closed', async () => {
  const s = await seed({ gross: 3000 });
  const { dispute } = await report(s);
  const r = await svc.resolveWorkerJob(dispute, { workerPercent: 60, adminId: admin._id });
  assert.equal(r.completed, true);
  assert.equal(r.grossAmount, 1800);
  assert.equal(r.netEarning, 1620);
  assert.equal(r.refundedToFarmer, 1200);
  const a = await IndWorkerAssignment.findById(s.id);
  assert.equal(a.settlementStatus, 'SETTLED');
  assert.equal(a.endOtpDispute.isActive, false);
  assert.equal(a.endOtpDispute.workerPercent, 60);
  assert.equal(await walletOf(s.worker._id), 1620);
  assert.equal(await walletOf(s.farmerId), 1200);
  assert.equal((await WorkerBookingRequest.findById(s.parentId)).status, 'completed');
});

test('cash HOURLY, 50%, cash not collected yet: only the amount drops; the farmer pays it by cash / QR and the job stays open', async () => {
  const s = await seed({ bookingType: 'HOURLY', cash: true, gross: 400 });
  const { dispute } = await report(s);
  const r = await svc.resolveWorkerJob(dispute, { workerPercent: 50, adminId: admin._id });
  assert.equal(r.completed, false);
  assert.equal(r.amountToCollect, 200);
  const a = await IndWorkerAssignment.findById(s.id);
  assert.equal(a.completionStatus, 'PENDING');
  assert.equal(a.grossAmount, 200);
  // the UPI QR now asks for the decided amount, not the original 400
  const due = await qr._assignmentQrDue(a);
  assert.equal(due.ok, true);
  assert.equal(due.payable, 200);
  // a repeated decision is a share of the ORIGINAL pay, never of the already lowered one
  const again = await svc.resolveWorkerJob(dispute, { workerPercent: 50, adminId: admin._id });
  assert.equal(again.grossAmount, 200);
});

test('cash THEKA, 100%, worker already holds the cash: settled now, the app commission is taken from the worker', async () => {
  const s = await seed({ cash: true, gross: 1000 });
  const { dispute } = await report(s);
  const r = await svc.resolveWorkerJob(dispute, { workerPercent: 100, cashCollected: true, adminId: admin._id });
  assert.equal(r.completed, true);
  const a = await IndWorkerAssignment.findById(s.id);
  assert.equal(a.settlementStatus, 'SETTLED');
  assert.equal(await walletOf(s.worker._id), 0); // ₹100 commission becomes dues (wallet never negative)
});

test('cash job, 0%, nothing collected: closed with no pay and no commission charged to the worker', async () => {
  const s = await seed({ cash: true, gross: 1000 });
  const { dispute } = await report(s);
  const r = await svc.resolveWorkerJob(dispute, { workerPercent: 0, adminId: admin._id });
  assert.equal(r.completed, true);
  const a = await IndWorkerAssignment.findById(s.id);
  assert.equal(a.settlementStatus, 'SETTLED');
  assert.equal(a.grossAmount, 0);
  assert.equal(a.commissionAmount, 0);
});

test('farmer gives the End OTP after the report: the report closes and the dispute is marked for dismissal', async () => {
  const s = await seed();
  const { dispute } = await report(s);
  await svc.closeOnOtp(s.id);
  const a = await IndWorkerAssignment.findById(s.id);
  assert.equal(a.endOtpDispute.isActive, false);
  const d = await Dispute.findById(dispute._id);
  assert.ok(d.internalTags.includes('FARMER_GAVE_OTP_LATER'));
});

test('admin resolve endpoint: PARTIAL_SETTLEMENT uses the worker share (no refund amount needed); 0 and 100 are refused', async () => {
  const s = await seed({ gross: 2000 });
  const { dispute } = await report(s);

  for (const bad of [0, 100, undefined]) {
    const res = makeRes();
    await disputes.resolveDispute({ params: { id: String(dispute._id) }, user: admin, body: { resolutionType: 'PARTIAL_SETTLEMENT', resolutionNotes: 'x', workerPayoutPercent: bad } }, res);
    assert.equal(res.out.statusCode, 400);
  }

  const det = makeRes();
  await disputes.getAdminDisputeById({ params: { id: String(dispute._id) } }, det);
  assert.equal(det.out.body.data.workerJob.agreedPay, 2000);
  assert.equal(det.out.body.data.workerJob.canDecide, true);

  const res = makeRes();
  await disputes.resolveDispute({ params: { id: String(dispute._id) }, user: admin, body: { resolutionType: 'PARTIAL_SETTLEMENT', resolutionNotes: 'Half the field was cut', workerPayoutPercent: 50 } }, res);
  assert.equal(res.out.statusCode, 200, JSON.stringify(res.out.body));
  const d = await Dispute.findById(dispute._id);
  assert.equal(d.status, 'PARTIAL_SETTLEMENT');
  assert.equal(d.resolutionFinancials.adjustedWorkerPayout, 1000);
  assert.equal(d.resolutionFinancials.refundedToFarmer, 1000);
  assert.equal(await walletOf(s.farmerId), 1000);
});

test('admin resolve endpoint: FULL_REFUND_TO_FARMER on one job = worker 0%, refund comes from the booking refund (once)', async () => {
  const s = await seed({ gross: 1500 });
  const { dispute } = await report(s);
  const res = makeRes();
  await disputes.resolveDispute({ params: { id: String(dispute._id) }, user: admin, body: { resolutionType: 'FULL_REFUND_TO_FARMER', resolutionNotes: 'Work not done' } }, res);
  assert.equal(res.out.statusCode, 200, JSON.stringify(res.out.body));
  assert.equal(await walletOf(s.farmerId), 1500);
  assert.equal(await walletOf(s.worker._id), 0);
});

// ── Started jobs left open: never stopped, or stopped with no End OTP ────────────────────────────────────────────────
const Notification = require('../models/Notification');
const hoursAgo = (h) => new Date(Date.now() - h * 3600000);

test('never stopped (hourly): reminded once 2 h after the booked time; URGENT dispute 24 h after; support can decide', async () => {
  // booked 4 h, started 7 h ago → should have ended 3 h ago
  const s = await seed({ bookingType: 'HOURLY', gross: 400, assignment: { workStatus: 'IN_PROGRESS', workSubmittedAt: null, workedMinutes: null, workStartedAt: hoursAgo(7) } });
  await svc.checkUnfinishedJobs();
  let a = await IndWorkerAssignment.findById(s.id);
  assert.ok(a.overdueCheck.remindedAt);
  assert.equal(a.overdueCheck.disputeId, null);
  assert.equal(await Notification.countDocuments({ workerId: s.worker._id, title: 'Is the work done?' }), 1);
  await svc.checkUnfinishedJobs();
  assert.equal(await Notification.countDocuments({ workerId: s.worker._id, title: 'Is the work done?' }), 1);

  await IndWorkerAssignment.updateOne({ _id: s.id }, { $set: { workStartedAt: hoursAgo(30) } });
  await svc.checkUnfinishedJobs();
  a = await IndWorkerAssignment.findById(s.id);
  const d = await Dispute.findById(a.overdueCheck.disputeId);
  assert.equal(d.priority, 'URGENT');
  assert.ok(d.internalTags.includes('WORK_NOT_STOPPED'));
  assert.equal(String(d.assignmentId), String(s.id));
  await svc.checkUnfinishedJobs();
  assert.equal(await Dispute.countDocuments({ assignmentId: s.id }), 1);

  const res = makeRes();
  await disputes.resolveDispute({ params: { id: String(d._id) }, user: admin, body: { resolutionType: 'PARTIAL_SETTLEMENT', resolutionNotes: 'Worked about half', workerPayoutPercent: 50 } }, res);
  assert.equal(res.out.statusCode, 200, JSON.stringify(res.out.body));
  assert.equal(await walletOf(s.farmerId), 200);
});

test('stopped but no End OTP and not reported: URGENT dispute 24 h after Stop Work (with the proof photo); a worker report reuses it', async () => {
  const s = await seed({ assignment: { workSubmittedAt: hoursAgo(25) } });
  await svc.checkUnfinishedJobs();
  const a = await IndWorkerAssignment.findById(s.id);
  const d = await Dispute.findById(a.overdueCheck.disputeId);
  assert.ok(d.internalTags.includes('END_OTP_NOT_GIVEN'));
  assert.equal(d.evidence[0].url, PHOTO);
  // the worker reports it afterwards: the same dispute is used, not a second one
  const { dispute } = await report(s);
  assert.equal(String(dispute._id), String(d._id));
  assert.equal(await Dispute.countDocuments({ assignmentId: s.id }), 1);
});

test('left alone: stopped recently, already reported, still within the booked time, or DAILY', async () => {
  const recent = await seed({ assignment: { workSubmittedAt: hoursAgo(1) } });
  const reported = await seed({ assignment: { workSubmittedAt: hoursAgo(30) } });
  await report(reported);
  const working = await seed({ bookingType: 'HOURLY', assignment: { workStatus: 'IN_PROGRESS', workSubmittedAt: null, workedMinutes: null, workStartedAt: hoursAgo(1) } });
  const daily = await seed({ bookingType: 'DAILY', assignment: { workStatus: 'IN_PROGRESS', workStartedAt: hoursAgo(50) } });
  await svc.checkUnfinishedJobs();
  for (const s of [recent, reported, working, daily]) {
    const a = await IndWorkerAssignment.findById(s.id);
    assert.equal(a.overdueCheck?.disputeId ?? null, null);
    assert.equal(a.overdueCheck?.remindedAt ?? null, null);
  }
  assert.equal(await Dispute.countDocuments({ assignmentId: reported.id }), 1); // only the worker's own report
});
