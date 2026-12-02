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

test('DAILY: the current day can be reported, and the farmer can answer once', async () => {
  const s = await seed({ bookingType: 'DAILY', assignment: { currentDayIndex: 1, bookedDays: 1 } });
  const { assignment, dispute } = await report(s);
  assert.equal(assignment.endOtpDispute.isActive, true);
  const hours = (assignment.endOtpDispute.farmerReplyDueAt - assignment.endOtpDispute.reportedAt) / 3600000;
  assert.equal(hours, 48);
  await assert.rejects(svc.farmerReply({ assignmentId: s.id, farmerId: s.farmerId }), /Write what happened/);
  await assert.rejects(svc.farmerReply({ assignmentId: s.id, farmerId: oid(), paidCash: true }), /no open report/);
  await svc.farmerReply({ assignmentId: s.id, farmerId: s.farmerId, paidCash: true, note: 'Paid at 5 pm' });
  const d = await Dispute.findById(dispute._id).lean();
  assert.deepEqual([d.farmerReply.paidCash, d.farmerReply.note, d.dayNumber], [true, 'Paid at 5 pm', 1]);
  assert.ok(d.internalTags.includes('FARMER_SAYS_CASH_PAID'));
  await assert.rejects(svc.farmerReply({ assignmentId: s.id, farmerId: s.farmerId, note: 'again' }), /already answered/);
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

test('left alone: stopped recently, already reported, or still within the booked time', async () => {
  const recent = await seed({ assignment: { workSubmittedAt: hoursAgo(1) } });
  const reported = await seed({ assignment: { workSubmittedAt: hoursAgo(30) } });
  await report(reported);
  const working = await seed({ bookingType: 'HOURLY', assignment: { workStatus: 'IN_PROGRESS', workSubmittedAt: null, workedMinutes: null, workStartedAt: hoursAgo(1) } });
  const dailyWorking = await seed({ bookingType: 'DAILY', assignment: { workStatus: 'IN_PROGRESS', workSubmittedAt: null, workStartedAt: hoursAgo(2) } });
  await svc.checkUnfinishedJobs();
  for (const s of [recent, reported, working, dailyWorking]) {
    const a = await IndWorkerAssignment.findById(s.id);
    assert.equal(a.overdueCheck?.disputeId ?? null, null);
    assert.equal(a.overdueCheck?.remindedAt ?? null, null);
  }
  assert.equal(await Dispute.countDocuments({ assignmentId: reported.id }), 1); // only the worker's own report
});

test('DAILY never stopped (multi-day cash, Day 2 of 3): reminded 2h after 9h shift, URGENT dispute 24h after, Support settles cash walkout cleanly', async () => {
  const worker = await Worker.create({ name: 'Mohan', phone: String(phoneSeq++), workerType: 'WORKER', approvalStatus: 'approved', isActive: true });
  const farmerId = oid(); const parentId = oid(); const id = oid();
  await WorkerBookingRequest.collection.insertOne({
    _id: parentId, farmerId, bookingType: 'DAILY', workTitle: 'Weeding 3 days', status: 'in_progress',
    paymentMethod: 'cash', paymentStatus: 'pending', refundAmount: 0, numberOfDays: 3,
    financialSnapshot: { maximumWorkerAmount: 1500, totalPayable: 1500, commissionRate: 10, platformChargeRate: 0 }
  });
  // Day 1 already completed & cash recorded in cashDays; Day 2 started 12h ago (3h past 9h shift end)
  await IndWorkerAssignment.collection.insertOne({
    _id: id, parentRequestId: parentId, farmerId, workerId: worker._id, workerType: 'INDEPENDENT', bookingType: 'DAILY',
    agreedRate: 500, commissionRate: 10, grossAmount: 1500, commissionAmount: 150, netEarning: 1350,
    bookedDays: 3, workedDays: 1, currentDayIndex: 2, shiftDurationHours: 9,
    paymentMethod: 'cash', isCashBooking: true, assignmentStatus: 'CONFIRMED', settlementStatus: 'PENDING',
    completionStatus: 'PENDING', visitOtpStatus: 'VERIFIED', workStatus: 'IN_PROGRESS', workStartedAt: hoursAgo(12),
    workSubmittedAt: null, breakDurationMinutes: 0, appliedExtensionIds: [], travelCharge: 0, auditLog: [],
    dailyLogs: [
      { dayNumber: 1, workStatus: 'COMPLETED', visitOtpStatus: 'VERIFIED', completionOtpStatus: 'OTP_VERIFIED', workStartedAt: hoursAgo(36) },
      { dayNumber: 2, workStatus: 'IN_PROGRESS', visitOtpStatus: 'VERIFIED', workStartedAt: hoursAgo(12) }
    ],
    cashDays: [
      { dayNumber: 1, workerAmount: 500, platformFee: 0, travelCharge: 0, cashAmount: 500, commission: 50, status: 'DONE' }
    ]
  });

  // 1. 12h elapsed = 3h past 9h shift -> reminder sent, no dispute yet
  await svc.checkUnfinishedJobs();
  let a = await IndWorkerAssignment.findById(id);
  assert.ok(a.overdueCheck.remindedAt);
  assert.equal(a.overdueCheck.disputeId, null);

  // 2. 36h elapsed = 27h past 9h shift -> URGENT dispute opened for Day 2
  await IndWorkerAssignment.updateOne({ _id: id, 'dailyLogs.dayNumber': 2 }, { $set: { workStartedAt: hoursAgo(36), 'dailyLogs.$.workStartedAt': hoursAgo(36) } });
  await svc.checkUnfinishedJobs();
  a = await IndWorkerAssignment.findById(id);
  const d = await Dispute.findById(a.overdueCheck.disputeId);
  assert.equal(d.priority, 'URGENT');
  assert.ok(d.internalTags.includes('WORK_NOT_STOPPED'));
  assert.ok(d.internalTags.includes('DAILY'));
  assert.ok(d.internalTags.includes('DAY_2'));

  // 3. Admin dispute payload exposes Day 2 details
  const det = makeRes();
  await disputes.getAdminDisputeById({ params: { id: String(d._id) } }, det);
  assert.equal(det.out.body.data.workerJob.bookingType, 'DAILY');
  assert.equal(det.out.body.data.workerJob.currentDayIndex, 2);
  assert.equal(det.out.body.data.workerJob.bookedDays, 3);
  assert.equal(det.out.body.data.workerJob.priorDays, 1);
  assert.equal(det.out.body.data.workerJob.agreedPay, 500);

  // 4. Support confirms worker took Day 2 cash and walked away -> closes job, records ONLY Day 2 commission (₹50)
  const res = makeRes();
  await disputes.resolveDispute({
    params: { id: String(d._id) }, user: admin,
    body: { resolutionType: 'ADMIN_COMPLETION_OVERRIDE', resolutionNotes: 'Took cash for Day 2', cashCollected: true }
  }, res);
  assert.equal(res.out.statusCode, 200, JSON.stringify(res.out.body));
  a = await IndWorkerAssignment.findById(id);
  assert.equal(a.settlementStatus, 'SETTLED');
  assert.equal(a.assignmentStatus, 'COMPLETED');
  assert.equal(a.workedDays, 2);
  assert.equal(a.grossAmount, 1000);
  assert.equal(a.commissionAmount, 100);
  assert.equal(a.isDecreased, true);
  const freshWorker = await Worker.findById(worker._id);
  assert.equal(freshWorker.outstandingDues, 50); // Day 1 commission was already handled; only Day 2 ₹50 due
});

test('DAILY online (Day 1 of 3): 50% partial settlement closes booking and refunds unused days + half of Day 1', async () => {
  const s = await seed({
    bookingType: 'DAILY', cash: false, gross: 1500,
    assignment: {
      agreedRate: 500, bookedDays: 3, workedDays: 0, currentDayIndex: 1, shiftDurationHours: 9,
      workStatus: 'SUBMITTED', workStartedAt: hoursAgo(30), workSubmittedAt: hoursAgo(25),
      dailyLogs: [{ dayNumber: 1, workStatus: 'IN_PROGRESS', visitOtpStatus: 'VERIFIED', workStartedAt: hoursAgo(30) }]
    }
  });
  await svc.checkUnfinishedJobs();
  const a0 = await IndWorkerAssignment.findById(s.id);
  const d = await Dispute.findById(a0.overdueCheck.disputeId);
  assert.ok(d.internalTags.includes('END_OTP_NOT_GIVEN'));
  assert.ok(d.internalTags.includes('DAILY'));

  const res = makeRes();
  await disputes.resolveDispute({
    params: { id: String(d._id) }, user: admin,
    body: { resolutionType: 'PARTIAL_SETTLEMENT', resolutionNotes: 'Half day worked', workerPayoutPercent: 50 }
  }, res);
  assert.equal(res.out.statusCode, 200, JSON.stringify(res.out.body));
  assert.equal(await walletOf(s.worker._id), 225); // 50% of 500 = 250 gross, 25 comm -> 225 net
  assert.equal(await walletOf(s.farmerId), 1250);   // 1500 reserve - 250 earned = 1250 refunded
});

test('DAILY online (Day 1 of 3): 100% completion override advances to Day 2 with reset overdueCheck', async () => {
  const s = await seed({
    bookingType: 'DAILY', cash: false, gross: 1500,
    assignment: {
      agreedRate: 500, bookedDays: 3, workedDays: 0, currentDayIndex: 1, shiftDurationHours: 9,
      workStatus: 'SUBMITTED', workStartedAt: hoursAgo(30), workSubmittedAt: hoursAgo(25),
      dailyLogs: [{ dayNumber: 1, workStatus: 'IN_PROGRESS', visitOtpStatus: 'VERIFIED', workStartedAt: hoursAgo(30) }]
    }
  });
  await svc.checkUnfinishedJobs();
  const a0 = await IndWorkerAssignment.findById(s.id);
  const d = await Dispute.findById(a0.overdueCheck.disputeId);

  const res = makeRes();
  await disputes.resolveDispute({
    params: { id: String(d._id) }, user: admin,
    body: { resolutionType: 'ADMIN_COMPLETION_OVERRIDE', resolutionNotes: 'Day 1 completed' }
  }, res);
  assert.equal(res.out.statusCode, 200, JSON.stringify(res.out.body));
  const a1 = await IndWorkerAssignment.findById(s.id);
  assert.equal(a1.currentDayIndex, 2);
  assert.equal(a1.workedDays, 1);
  assert.equal(a1.workStatus, 'NOT_STARTED');
  assert.equal(a1.visitOtpStatus, 'PENDING');
  assert.equal(a1.overdueCheck.disputeId, null);
  assert.equal(a1.overdueCheck.remindedAt, null);
  assert.equal(a1.settlementStatus, 'PENDING');
});

test('overdue unclosed job blocks accepting / confirming new jobs until closed, but never blocks honest End OTP reports', async () => {
  const fwr = require('../controllers/workerControllers/farmerWorkerRequestController');
  const confirmSvc = require('../services/workerBookingConfirmService');

  // 1. Overdue IN_PROGRESS hourly job (started 7h ago for 4h booking -> 3h overdue >= 2h grace)
  const overdueHourly = await seed({
    bookingType: 'HOURLY', cash: true, gross: 400,
    assignment: { workStatus: 'IN_PROGRESS', workSubmittedAt: null, workedMinutes: null, workStartedAt: hoursAgo(7) }
  });
  assert.equal(await svc.hasOverdueUnclosedWork(overdueHourly.worker._id), true);

  // Worker tries to accept a new future request -> blocked with 403
  const futureDate = new Date(Date.now() + 3 * 86400000);
  const newReq = await WorkerBookingRequest.create({
    farmerId: oid(), bookingType: 'HOURLY', requestType: 'independent_broadcast',
    workTitle: 'Tomorrow work', status: 'matching', scheduledDate: futureDate, startTime: '09:00', endTime: '11:00',
    durationMinutes: 120, farmerOfferedRate: 100, requiredWorkers: 1,
    dispatchedTo: [{ workerId: overdueHourly.worker._id, status: 'pending' }],
    selectedWorkerIds: [overdueHourly.worker._id]
  });
  const accRes = makeRes();
  await fwr.workerRespondToFarmerRequest({
    params: { id: String(newReq._id) },
    user: { _id: overdueHourly.worker._id },
    body: { action: 'accept', offeredRate: 100 }
  }, accRes);
  assert.equal(accRes.out.statusCode, 403);

  // Farmer payment/confirm validation also excludes this worker
  const unavail = await confirmSvc.validateSelectedWorkers(newReq);
  assert.deepEqual(unavail, [String(overdueHourly.worker._id)]);

  // 2. Honest worker who tapped Stop Work and reported Farmer not giving End OTP is NOT blocked
  const honest = await seed({ assignment: { workSubmittedAt: hoursAgo(30) } });
  await report(honest);
  assert.equal(await svc.hasOverdueUnclosedWork(honest.worker._id), false);

  // 3. Team THEKA non-leader member is NOT blocked when leader hasn't stopped, while leader IS blocked
  const leader = await Worker.create({ name: 'Leader', phone: String(phoneSeq++), workerType: 'TEAM_LEADER', approvalStatus: 'approved', isActive: true });
  const member = await Worker.create({ name: 'Member', phone: String(phoneSeq++), workerType: 'WORKER', approvalStatus: 'approved', isActive: true });
  const teamParentId = oid();
  await WorkerBookingRequest.collection.insertOne({
    _id: teamParentId, farmerId: oid(), bookingType: 'THEKA', bookingMode: 'TEAM_LEADER', requestType: 'team_leader',
    teamLeaderId: leader._id, contractTotal: 2000, workTitle: 'Team harvest', status: 'in_progress',
    scheduledDate: new Date(Date.now() - 86400000), startTime: '09:00', endTime: '13:00',
    paymentMethod: 'online', paymentStatus: 'success', refundAmount: 0
  });
  await IndWorkerAssignment.collection.insertMany([
    {
      _id: oid(), parentRequestId: teamParentId, farmerId: oid(), workerId: leader._id, teamLeaderId: leader._id,
      workerType: 'TEAM_MEMBER', bookingType: 'THEKA', agreedRate: 1000, commissionRate: 10, grossAmount: 1000, commissionAmount: 100, netEarning: 900,
      assignmentStatus: 'CONFIRMED', settlementStatus: 'PENDING', completionStatus: 'PENDING', visitOtpStatus: 'VERIFIED',
      workStatus: 'IN_PROGRESS', workStartedAt: hoursAgo(20), appliedExtensionIds: [], cashDays: [], auditLog: []
    },
    {
      _id: oid(), parentRequestId: teamParentId, farmerId: oid(), workerId: member._id, teamLeaderId: leader._id,
      workerType: 'TEAM_MEMBER', bookingType: 'THEKA', agreedRate: 1000, commissionRate: 10, grossAmount: 1000, commissionAmount: 100, netEarning: 900,
      assignmentStatus: 'CONFIRMED', settlementStatus: 'PENDING', completionStatus: 'PENDING', visitOtpStatus: 'VERIFIED',
      workStatus: 'IN_PROGRESS', workStartedAt: hoursAgo(20), appliedExtensionIds: [], cashDays: [], auditLog: []
    }
  ]);
  assert.equal(await svc.hasOverdueUnclosedWork(leader._id), true);
  assert.equal(await svc.hasOverdueUnclosedWork(member._id), false);

  // 4. Once the overdue job is closed by Support, the block lifts immediately
  await svc.checkUnfinishedJobs();
  await IndWorkerAssignment.updateOne({ _id: overdueHourly.id }, { $set: { workStartedAt: hoursAgo(30) } });
  await svc.checkUnfinishedJobs();
  const closed = await IndWorkerAssignment.findById(overdueHourly.id);
  const d = await Dispute.findById(closed.overdueCheck.disputeId);
  await svc.resolveWorkerJob(d, { workerPercent: 100, cashCollected: true, adminId: admin._id });
  assert.equal(await svc.hasOverdueUnclosedWork(overdueHourly.worker._id), false);
});

test('DAILY cash (Day 2 of 3), cashCollected=false, 50%: lowers today collectible cash and ends future days', async () => {
  const s = await seed({
    bookingType: 'DAILY', cash: true, gross: 1500,
    assignment: {
      agreedRate: 500, bookedDays: 3, workedDays: 1, currentDayIndex: 2, shiftDurationHours: 9,
      workStatus: 'SUBMITTED', workStartedAt: hoursAgo(30), workSubmittedAt: hoursAgo(25),
      dailyLogs: [
        { dayNumber: 1, workStatus: 'COMPLETED', visitOtpStatus: 'VERIFIED', completionOtpStatus: 'OTP_VERIFIED', workStartedAt: hoursAgo(54) },
        { dayNumber: 2, workStatus: 'IN_PROGRESS', visitOtpStatus: 'VERIFIED', workStartedAt: hoursAgo(30) }
      ],
      cashDays: [
        { dayNumber: 1, workerAmount: 500, platformFee: 0, travelCharge: 0, cashAmount: 500, commission: 50, status: 'DONE' }
      ]
    }
  });
  await svc.checkUnfinishedJobs();
  const a0 = await IndWorkerAssignment.findById(s.id);
  const d = await Dispute.findById(a0.overdueCheck.disputeId);
  const r = await svc.resolveWorkerJob(d, { workerPercent: 50, cashCollected: false, adminId: admin._id });
  assert.equal(r.completed, false);
  assert.equal(r.amountToCollect, 250);
  const a1 = await IndWorkerAssignment.findById(s.id);
  assert.equal(a1.isDecreased, true);
  assert.equal(a1.grossAmount, 750);
});

test('DAILY: an old day\'s dispute cannot change today\'s pay, and a new day gets its own dispute', async () => {
  const s = await seed({ bookingType: 'DAILY', assignment: { currentDayIndex: 1, bookedDays: 2 } });
  const { dispute } = await report(s);
  await IndWorkerAssignment.collection.updateOne({ _id: s.id }, { $set: { currentDayIndex: 2, 'endOtpDispute.isActive': false } });
  await assert.rejects(svc.resolveWorkerJob(await Dispute.findById(dispute._id), { workerPercent: 0, adminId: admin._id }), /about day 1/);
  const second = await report(s);
  assert.notEqual(String(second.dispute._id), String(dispute._id));
  assert.equal(second.dispute.dayNumber, 2);
});

test('a dismissed report is released, so it can be reported again', async () => {
  const s = await seed();
  const { dispute } = await report(s);
  await svc.releaseDismissed(dispute);
  assert.equal((await IndWorkerAssignment.findById(s.id).lean()).endOtpDispute.isActive, false);
  await assert.doesNotReject(report(s));
});

test('the farmer can answer a dispute the system opened itself', async () => {
  const dId = oid();
  const s = await seed({ assignment: { overdueCheck: { disputeId: dId }, endOtpDispute: { isActive: false, farmerReplyDueAt: new Date(Date.now() + 3600000) } } });
  await Dispute.collection.insertOne({ _id: dId, internalTags: [] });
  await svc.farmerReply({ assignmentId: s.id, farmerId: s.farmerId, note: 'He left early' });
  assert.equal((await Dispute.collection.findOne({ _id: dId })).farmerReply.note, 'He left early');
});
