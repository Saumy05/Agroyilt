'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../models/User');
const Worker = require('../models/Worker');
const Settings = require('../models/Settings');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const fwr = require('../controllers/workerControllers/farmerWorkerRequestController');
const { splitContractPaise } = require('../utils/workerBookingMath');

let mongod;
let phoneSeq = 9300000000;
const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return { out, status(c) { out.statusCode = c; return this; }, json(b) { out.body = b; return this; } };
};
const day = () => new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
const mkWorker = (extra = {}) => Worker.create({ name: 'W', phone: String(phoneSeq++), workerType: 'WORKER', status: 'ONLINE', approvalStatus: 'approved', isActive: true, skills: ['Harvesting'], ...extra });

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Settings.create({ type: 'global', workerPlatformChargePercentage: 5, workerCommissionPercentage: 10 });
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

test('split: equal shares that add up to the total exactly; leftover paise go to the leader', () => {
  const s = splitContractPaise(800000, ['a', 'b', 'c', 'd'], 'b');
  assert.deepEqual([...s.values()], [200000, 200000, 200000, 200000]);
  const t = splitContractPaise(800000, ['a', 'L', 'c'], 'L'); // 8000 / 3
  assert.equal(t.get('a'), 266666);
  assert.equal(t.get('c'), 266666);
  assert.equal(t.get('L'), 266668);
  assert.equal([...t.values()].reduce((x, y) => x + y, 0), 800000);
  const u = splitContractPaise(1000, ['a', 'b', 'c']); // no leader → first worker
  assert.equal(u.get('a'), 334);
});

test('create: a THEKA total sets each worker\'s figure to an equal share and keeps the total', async () => {
  const farmer = await User.create({ name: 'F', phone: String(phoneSeq++) });
  const res = makeRes();
  await fwr.createFarmerRequest({ user: { _id: farmer._id }, body: {
    bookingType: 'THEKA', workCategory: 'Harvesting', workTitle: 'Harvest 2 acres', workDescription: 'Cut and stack wheat on 2 acres',
    requiredWorkers: 4, scheduledDate: day(), startTime: '08:00', contractTotal: 8000,
    location: { addressLine1: 'Village', city: 'Indore', state: 'MP', lat: 22.72, lng: 75.86 }
  } }, res);
  assert.equal(res.out.statusCode, 201, JSON.stringify(res.out.body));
  const r = await WorkerBookingRequest.findById(res.out.body.data._id || res.out.body.data.requestId);
  assert.equal(r.contractTotal, 8000);
  assert.equal(r.minRate, 2000);
  assert.equal(r.maxRate, 2000);
});

test('select: a team of 3 confirmed for an 8,000 task shares the full 8,000 (leader gets the paise left over)', async () => {
  const farmer = await User.create({ name: 'F2', phone: String(phoneSeq++) });
  const leader = await mkWorker({ workerType: 'TEAM_LEADER' });
  const m1 = await mkWorker(); const m2 = await mkWorker();
  const ids = [leader._id, m1._id, m2._id];
  const r = await WorkerBookingRequest.create({
    farmerId: farmer._id, bookingType: 'THEKA', bookingMode: 'TEAM_LEADER', requestType: 'team_leader', teamLeaderId: leader._id,
    status: 'awaiting_farmer_confirmation', workCategory: 'Harvesting', workTitle: 'Harvest 2 acres', requiredWorkers: 4,
    scheduledDate: new Date(day()), startTime: '08:00', endTime: '18:00', rateUnit: 'theka', contractTotal: 8000, minRate: 2000, maxRate: 2000,
    expiresAt: new Date(Date.now() + 86400000),
    workerOffers: ids.map(id => ({ workerId: id, offeredRate: 2000, status: 'accepted', submittedAt: new Date() })),
    dispatchedTo: [{ workerId: leader._id, status: 'accepted' }],
    memberInvitations: [m1, m2].map(m => ({ workerId: m._id, leaderId: leader._id, offeredRate: 2000, rateUnit: 'theka', status: 'member_accepted' }))
  });
  const res = makeRes();
  await fwr.farmerSelectWorkers({ user: { _id: farmer._id }, params: { id: String(r._id) }, body: { selectedWorkerIds: ids.map(String) } }, res);
  assert.equal(res.out.statusCode, 200, JSON.stringify(res.out.body));
  const snap = res.out.body.data.financials;
  const rate = (id) => snap.workerRates.find(w => String(w.workerId) === String(id)).grossAmount;
  assert.equal(rate(m1._id), 2666.66);
  assert.equal(rate(m2._id), 2666.66);
  assert.equal(rate(leader._id), 2666.68);
  assert.equal(snap.maximumWorkerAmount, 8000);
});

// ── Step 2: the team finishes with ONE End OTP ──────────────────────────────────────────────────────────────────────
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const Wallet = require('../models/Wallet');
const wac = require('../controllers/workerControllers/workerAssignmentController');
const teamSvc = require('../services/teamThekaService');
const qr = require('../controllers/bookingControllers/paymentQrController');
const oid = () => new mongoose.Types.ObjectId();
const walletOf = async (id) => (await Wallet.findOne({ userId: id }).lean())?.balance ?? 0;

/** 8,000 team theka, 4 confirmed at 2,000 each: leader L, online m1 + m2, offline m3 (managed by L). */
const seedTeam = async ({ cash = false, started = ['L', 'm1', 'm3'] } = {}) => {
  const L = await mkWorker({ workerType: 'TEAM_LEADER' });
  const m1 = await mkWorker(); const m2 = await mkWorker();
  const m3 = await mkWorker({ isOfflineMember: true, managedByLeaderId: L._id });
  const people = { L, m1, m2, m3 };
  const farmerId = oid(); const parentId = oid();
  await WorkerBookingRequest.collection.insertOne({
    _id: parentId, farmerId, bookingType: 'THEKA', bookingMode: 'TEAM_LEADER', requestType: 'team_leader', teamLeaderId: L._id,
    contractTotal: 8000, rateUnit: 'theka', status: 'in_progress', workTitle: 'Harvest 2 acres', refundAmount: 0,
    paymentMethod: cash ? 'cash' : 'online', paymentStatus: cash ? 'pending' : 'success',
    selectedWorkerIds: Object.values(people).map(p => p._id),
    financialSnapshot: { maximumWorkerAmount: 8000, totalPayable: 8000, commissionRate: 10, platformChargeRate: 0, selectedWorkerCount: 4,
      workerRates: Object.values(people).map(p => ({ workerId: p._id, offeredRate: 2000, grossAmount: 2000 })) }
  });
  const jobs = {};
  for (const [k, w] of Object.entries(people)) {
    const id = oid(); jobs[k] = id;
    const go = started.includes(k);
    await IndWorkerAssignment.collection.insertOne({
      _id: id, parentRequestId: parentId, farmerId, workerId: w._id, teamLeaderId: L._id, workerType: k === 'L' ? 'INDEPENDENT' : 'TEAM_MEMBER',
      bookingType: 'THEKA', rateUnit: 'theka', agreedRate: 2000, commissionRate: 10, grossAmount: 2000, commissionAmount: 200, netEarning: 1800,
      paymentMethod: cash ? 'cash' : 'online', isCashBooking: cash, assignmentStatus: 'CONFIRMED', settlementStatus: 'PENDING', completionStatus: 'PENDING',
      visitOtpStatus: go ? 'VERIFIED' : 'PENDING', workStatus: go ? 'IN_PROGRESS' : 'NOT_STARTED', journeyStatus: go ? 'IN_PROGRESS' : 'NOT_STARTED',
      workStartedAt: go ? new Date() : null, appliedExtensionIds: [], cashDays: [], travelCharge: 0, auditLog: [], workedDays: 0
    });
  }
  return { people, jobs, parentId, farmerId };
};
const as = (worker, jobId, body = {}) => ({ user: { _id: worker._id }, params: { id: String(jobId) }, body });

test('team: only the leader can Stop Work; it removes who never came and re-splits the 8,000 among the 3 who did', async () => {
  const t = await seedTeam();
  const r1 = makeRes(); await wac.submitProof(as(t.people.m1, t.jobs.m1, { fileUrl: 'https://x.y/p.jpg' }), r1);
  assert.equal(r1.out.statusCode, 409);
  const r3 = makeRes(); await wac.submitProof(as(t.people.L, t.jobs.m3, { fileUrl: 'https://x.y/p.jpg' }), r3); // leader acting for the offline member
  assert.equal(r3.out.statusCode, 409);

  const before = await qr._assignmentQrDue(await IndWorkerAssignment.findById(t.jobs.m1));
  assert.equal(before.ok, false); // cash/QR waits for the leader's Stop Work (online job here: refused either way)

  const rl = makeRes(); await wac.submitProof(as(t.people.L, t.jobs.L, { fileUrl: 'https://x.y/p.jpg' }), rl);
  assert.equal(rl.out.statusCode, 200, JSON.stringify(rl.out.body));
  const get = async (k) => IndWorkerAssignment.findById(t.jobs[k]);
  assert.equal((await get('m2')).assignmentStatus, 'CANCELLED');
  assert.equal((await get('m1')).grossAmount, 2666.66);
  assert.equal((await get('m3')).grossAmount, 2666.66);
  assert.equal((await get('L')).grossAmount, 2666.68);
  assert.equal((await get('m1')).workStatus, 'SUBMITTED');
  assert.equal(await walletOf(t.farmerId), 0); // the absent member's share stays in the contract
});

test('team: only the leader enters the End OTP; then everyone is paid (offline member\'s share to the leader), no refund', async () => {
  const t = await seedTeam();
  await teamSvc.prepareTeamFinish(t.parentId);
  const rm = makeRes(); await wac.verifyCompletionOtp(as(t.people.m1, t.jobs.m1, { otp: '1234' }), rm);
  assert.equal(rm.out.statusCode, 409);

  const out = await teamSvc.completeTeam(t.parentId); // what the leader's verified End OTP runs
  assert.equal(out.settled, 3);
  assert.equal(await walletOf(t.people.m1._id), 2400);         // 2666.66 − 266.66 commission
  assert.equal(await walletOf(t.people.L._id), 4800.02);        // own 2400.02 + offline m3's 2400
  assert.equal(await walletOf(t.people.m2._id), 0);
  assert.equal(await walletOf(t.farmerId), 0);
  assert.equal((await WorkerBookingRequest.findById(t.parentId)).status, 'completed');
});

test('team cash: after the leader stops, the team total is collected at once; a member\'s own QR is refused', async () => {
  const t = await seedTeam({ cash: true });
  const early = await qr._assignmentQrDue(await IndWorkerAssignment.findById(t.jobs.m1));
  assert.equal(early.ok, false);
  assert.match(early.message, /Stop Work/);
  await teamSvc.prepareTeamFinish(t.parentId);
  const mine = makeRes();
  await qr.generateAdminPaymentQr({ user: { _id: t.people.m1._id, role: 'WORKER' }, params: { id: String(t.jobs.m1) }, body: {} }, mine);
  assert.equal(mine.out.statusCode, 409);
  let sum = 0;
  for (const k of ['L', 'm1', 'm3']) {
    const due = await qr._assignmentQrDue(await IndWorkerAssignment.findById(t.jobs[k]));
    assert.equal(due.ok, true, due.message);
    sum += due.payable;
  }
  assert.equal(Math.round(sum * 100) / 100, 8000);
});

test('team dispute: support gives the team 50% — 4,000 split among the 3 who started, farmer refunded 4,000', async () => {
  const t = await seedTeam();
  const r = await teamSvc.resolveTeamContract(t.parentId, { workerPercent: 50 });
  assert.equal(r.completed, true);
  assert.equal(r.grossAmount, 4000);
  assert.equal(r.people, 3);
  assert.equal(await walletOf(t.people.m1._id), 1200);  // 1333.33 − 133.33
  assert.equal(await walletOf(t.farmerId), 4000);
});

// ── Step 4: a dispute decides the whole team contract ────────────────────────────────────────────────────────────────
const endOtp = require('../services/workerEndOtpDisputeService');
const disputes = require('../controllers/commonControllers/disputeController');
require('../models/SupportTicket');

test('team dispute via the admin screen: only the leader reports; "team gets 75%" pays 6,000 split among those who started', async () => {
  const t = await seedTeam();
  await teamSvc.prepareTeamFinish(t.parentId); // leader stopped the work
  await IndWorkerAssignment.updateOne({ _id: t.jobs.L }, { $set: { completionProof: { fileUrl: 'https://x.y/p.jpg' } } });
  await assert.rejects(endOtp.reportEndOtpUnavailable({ assignmentId: t.jobs.m1, workerId: t.people.m1._id, reason: 'FARMER_NOT_ANSWERING' }), /Team Leader/);
  assert.equal((await IndWorkerAssignment.findById(t.jobs.m1)).endOtpDispute.isActive, false);
  const { dispute } = await endOtp.reportEndOtpUnavailable({ assignmentId: t.jobs.L, workerId: t.people.L._id, reason: 'FARMER_NOT_ANSWERING' });

  const det = makeRes();
  await disputes.getAdminDisputeById({ params: { id: String(dispute._id) } }, det);
  assert.equal(det.out.body.data.workerJob.isTeamContract, true);
  assert.equal(det.out.body.data.workerJob.agreedPay, 8000);
  assert.equal(det.out.body.data.workerJob.teamSize, 3);

  const res = makeRes();
  await disputes.resolveDispute({ params: { id: String(dispute._id) }, user: { _id: oid(), role: 'super_admin', name: 'Asha' },
    body: { resolutionType: 'PARTIAL_SETTLEMENT', resolutionNotes: 'Three quarters done', workerPayoutPercent: 75 } }, res);
  assert.equal(res.out.statusCode, 200, JSON.stringify(res.out.body));
  assert.equal(await walletOf(t.people.m1._id), 1800);   // 2000 − 200
  assert.equal(await walletOf(t.farmerId), 2000);
  for (const k of ['L', 'm1', 'm3']) assert.equal((await IndWorkerAssignment.findById(t.jobs[k])).settlementStatus, 'SETTLED');
});

// ── Step 3: the leader passes each member their share ────────────────────────────────────────────────────────────────
const MemberPayout = require('../models/MemberPayout');
const payouts = require('../services/memberPayoutService');
const sms = require('../services/smsService');
const withdrawals = require('../services/withdrawalService');
const Dispute = require('../models/Dispute');
const sentCodes = [];
sms.sendOTP = async (phone, code) => { sentCodes.push({ phone, code }); return { success: true }; };

test('online team: the offline member\'s share is HELD in the leader\'s wallet until the member\'s SMS code is entered', async () => {
  const t = await seedTeam();
  await teamSvc.prepareTeamFinish(t.parentId);
  sentCodes.length = 0;
  await teamSvc.completeTeam(t.parentId);

  const rows = await MemberPayout.find({ parentRequestId: t.parentId });
  assert.equal(rows.length, 1); // m1 (online, app) was paid to their own wallet: nothing to pass on
  const p = rows[0];
  assert.equal(String(p.memberId), String(t.people.m3._id));
  assert.equal(p.source, 'online_held');
  assert.equal(p.confirmMethod, 'sms_otp');
  assert.equal(p.amount, 2400);
  assert.equal(sentCodes.length, 1);
  assert.equal(sentCodes[0].phone, t.people.m3.phone);

  // the leader can withdraw only their own money
  await Worker.updateOne({ _id: t.people.L._id }, { $set: { bankDetails: { accountNumber: '123456789', ifscCode: 'SBIN0000001', accountHolderName: 'L' } } });
  const bal = await withdrawals.getWithdrawableBalance(t.people.L._id, 'worker');
  assert.equal(bal.data.heldForMembers, 2400);
  assert.equal(bal.data.withdrawableBalance, 2400.02);
  await assert.rejects(withdrawals.createWithdrawalRequest(t.people.L._id, 'worker', 3000), /belongs to your team members/);

  await assert.rejects(payouts.confirmByOtp({ payoutId: p._id, leaderId: t.people.L._id, otp: '0000' === sentCodes[0].code ? '1111' : '0000' }), /Wrong code/);
  await assert.rejects(payouts.confirmByOtp({ payoutId: p._id, leaderId: t.people.m1._id, otp: sentCodes[0].code }), /not found/); // not their payout
  await assert.rejects(payouts.resendOtp({ payoutId: p._id, leaderId: t.people.L._id }), /wait a minute/);
  const done = await payouts.confirmByOtp({ payoutId: p._id, leaderId: t.people.L._id, otp: sentCodes[0].code });
  assert.equal(done.status, 'PAID');
  assert.equal(await payouts.heldForLeader(t.people.L._id), 0);
});

test('cash team: the leader owes every member; an app member confirms in the app, the offline member by SMS code', async () => {
  const t = await seedTeam({ cash: true });
  await teamSvc.prepareTeamFinish(t.parentId);
  await teamSvc.completeTeam(t.parentId);
  const rows = await MemberPayout.find({ parentRequestId: t.parentId });
  const byMember = Object.fromEntries(rows.map(r => [String(r.memberId), r]));
  assert.equal(rows.length, 2);
  assert.equal(byMember[t.people.m1._id].confirmMethod, 'member_app');
  assert.equal(byMember[t.people.m1._id].source, 'cash');
  assert.equal(byMember[t.people.m3._id].confirmMethod, 'sms_otp');
  assert.equal(await payouts.heldForLeader(t.people.L._id), 0); // cash is not in the wallet: nothing to hold there

  await assert.rejects(payouts.confirmByMember({ payoutId: byMember[t.people.m3._id]._id, memberId: t.people.m1._id }), /not found/);
  const ok = await payouts.confirmByMember({ payoutId: byMember[t.people.m1._id]._id, memberId: t.people.m1._id });
  assert.equal(ok.status, 'PAID');

  const list = await payouts.listFor(t.people.L._id);
  assert.equal(list.filter(x => x.role === 'leader').length, 2);
});

test('not confirmed after 3 days: a dispute opens in the support queue, once', async () => {
  const t = await seedTeam();
  await teamSvc.prepareTeamFinish(t.parentId);
  await teamSvc.completeTeam(t.parentId);
  await MemberPayout.collection.updateMany({ parentRequestId: t.parentId }, { $set: { createdAt: new Date(Date.now() - 4 * 86400000) } });
  assert.ok(await payouts.flagOverdue() >= 1);
  const p = await MemberPayout.findOne({ parentRequestId: t.parentId });
  const d = await Dispute.findById(p.disputeId);
  assert.ok(d.internalTags.includes('MEMBER_PAYOUT_OVERDUE'));
  assert.equal(String(d.assignmentId), String(p.assignmentId));
  const again = await payouts.flagOverdue();
  assert.equal(await Dispute.countDocuments({ assignmentId: p.assignmentId, internalTags: 'MEMBER_PAYOUT_OVERDUE' }), 1);
  assert.ok(again >= 0);
});

test('admin "mark member paid": needs a note, releases the leader\'s held money, closes the dispute; safe to repeat', async () => {
  const t = await seedTeam();
  await teamSvc.prepareTeamFinish(t.parentId);
  await teamSvc.completeTeam(t.parentId);
  await MemberPayout.collection.updateMany({ parentRequestId: t.parentId }, { $set: { createdAt: new Date(Date.now() - 4 * 86400000) } });
  await payouts.flagOverdue();
  const p = await MemberPayout.findOne({ parentRequestId: t.parentId });
  assert.equal(await payouts.heldForLeader(t.people.L._id), 2400);
  const admin = { _id: oid(), role: 'super_admin', name: 'Asha' };

  const det = makeRes();
  await disputes.getAdminDisputeById({ params: { id: String(p.disputeId) } }, det);
  assert.equal(det.out.body.data.memberPayout.amount, 2400);
  assert.equal(det.out.body.data.memberPayout.status, 'HELD');
  assert.equal(det.out.body.data.memberPayout.member.isOfflineMember, true);

  const noNote = makeRes();
  await disputes.markMemberPayoutPaid({ params: { id: String(p.disputeId) }, user: admin, body: {} }, noNote);
  assert.equal(noNote.out.statusCode, 400);

  const ok = makeRes();
  await disputes.markMemberPayoutPaid({ params: { id: String(p.disputeId) }, user: admin, body: { note: 'Called both; member confirmed ₹2400 received in cash' } }, ok);
  assert.equal(ok.out.statusCode, 200, JSON.stringify(ok.out.body));
  const after = await MemberPayout.findById(p._id);
  assert.equal(after.status, 'PAID');
  assert.equal(after.confirmedBy, 'admin');
  assert.equal(await payouts.heldForLeader(t.people.L._id), 0);
  const d = await Dispute.findById(p.disputeId);
  assert.equal(d.status, 'RESOLVED');
  assert.ok(d.auditLog.some(e => e.action === 'MEMBER_PAYOUT_MARKED_PAID'));

  const again = makeRes();
  await disputes.markMemberPayoutPaid({ params: { id: String(p.disputeId) }, user: admin, body: { note: 'repeat' } }, again);
  assert.equal(again.out.statusCode, 200);
  assert.match(again.out.body.message, /already confirmed/);
});

test('admin "mark member paid" on a dispute without a member payment is refused', async () => {
  const d = await Dispute.create({ bookingDomain: 'WORKER_BOOKING', workerRequestId: oid(), raisedBy: oid(), raisedByModel: 'Worker', raisedByRole: 'WORKER', reason: 'Other', description: 'Something else entirely', status: 'OPEN' });
  const res = makeRes();
  await disputes.markMemberPayoutPaid({ params: { id: String(d._id) }, user: { _id: oid(), role: 'super_admin' }, body: { note: 'x' } }, res);
  assert.equal(res.out.statusCode, 404);
});

test('farmer cash bill for a team theka: one amount for the whole team, to be handed to the Team Leader', async () => {
  const { buildFarmerBill } = require('../services/workerFinancialService');
  const t = await seedTeam({ cash: true });
  await teamSvc.prepareTeamFinish(t.parentId);
  const parent = await WorkerBookingRequest.findById(t.parentId);
  const jobs = await IndWorkerAssignment.find({ parentRequestId: t.parentId }).populate('workerId', 'name');
  const bill = buildFarmerBill(parent, jobs, []);
  assert.equal(bill.isTeamContract, true);
  assert.equal(String(bill.teamLeader.workerId), String(t.people.L._id));
  assert.equal(String(bill.teamLeader.assignmentId), String(t.jobs.L));
  assert.equal(bill.cashDue, 8000);
  assert.equal(bill.workers.length, 3); // the member who never came is off the bill
});

// ── Review fixes ─────────────────────────────────────────────────────────────────────────────────────────────────────
const farmerCtl = require('../controllers/workerControllers/farmerWorkerRequestController');
const settlementSvc = require('../services/workerSettlementService');
const duesSvc = require('../services/workerDuesService');
const Notification = require('../models/Notification');

test('fix: the leader\'s own dues and cash commission are never paid from members\' held money', async () => {
  const t = await seedTeam();
  await teamSvc.prepareTeamFinish(t.parentId);
  await teamSvc.completeTeam(t.parentId); // leader wallet 4800.02, of which 2400 held for m3
  await Worker.updateOne({ _id: t.people.L._id }, { $set: { outstandingDues: 5000, 'wallet.balance': 4800.02 } });
  const r = await duesSvc.recoverDuesFromWallet({ workerId: t.people.L._id, key: `test_dues_${t.parentId}` });
  assert.equal(r.recovered, 2400.02);                       // only the leader's own money
  const L = await Worker.findById(t.people.L._id).lean();
  assert.equal(L.wallet.balance, 2400);                      // the held 2400 is still there
  assert.equal(L.outstandingDues, 2599.98);

  await settlementSvc.deductCashCommissionOnce({ workerId: t.people.L._id, amount: 300, key: `test_comm_${t.parentId}`, referenceId: t.parentId });
  const L2 = await Worker.findById(t.people.L._id).lean();
  assert.equal(L2.wallet.balance, 2400);                     // commission went to dues, held money untouched
  assert.equal(L2.outstandingDues, 2899.98);
});

test('fix: the Team Leader cannot be removed by the farmer or withdraw alone', async () => {
  const t = await seedTeam({ started: [] });
  await WorkerBookingRequest.updateOne({ _id: t.parentId }, { $set: { status: 'confirmed' } });
  const rm = makeRes();
  await farmerCtl.decreaseWorker({ user: { _id: t.farmerId }, params: { id: String(t.parentId) }, body: { assignmentId: String(t.jobs.L) } }, rm);
  assert.equal(rm.out.statusCode, 409);
  const wd = makeRes();
  await wac.workerWithdraw(as(t.people.L, t.jobs.L, { reason: 'busy' }), wd);
  assert.equal(wd.out.statusCode, 409);
  assert.equal((await IndWorkerAssignment.findById(t.jobs.L)).assignmentStatus, 'CONFIRMED');
});

test('fix: Stop Work again after support decided the team\'s share keeps that share', async () => {
  const t = await seedTeam({ cash: true });
  const r = await teamSvc.resolveTeamContract(t.parentId, { workerPercent: 60 }); // cash not collected yet
  assert.equal(r.completed, false);
  assert.equal((await IndWorkerAssignment.findById(t.jobs.m1)).grossAmount, 1600);
  await teamSvc.prepareTeamFinish(t.parentId); // leader taps Stop again
  assert.equal((await IndWorkerAssignment.findById(t.jobs.m1)).grossAmount, 1600);
  assert.equal((await IndWorkerAssignment.findById(t.jobs.L)).grossAmount, 1600);
});

test('fix: members taken off at Stop Work are told (an offline member through the leader)', async () => {
  const t = await seedTeam({ started: ['L', 'm1'] }); // m2 (app) and m3 (offline) never came
  await teamSvc.prepareTeamFinish(t.parentId);
  assert.equal(await Notification.countDocuments({ workerId: t.people.m2._id, type: 'job_cancelled' }), 1);
  assert.equal(await Notification.countDocuments({ workerId: t.people.L._id, type: 'job_cancelled' }), 1);
});

test('fix: a settlement retried by the reconciler still records the member payout', async () => {
  const t = await seedTeam();
  await teamSvc.prepareTeamFinish(t.parentId);
  await IndWorkerAssignment.updateMany({ parentRequestId: t.parentId, assignmentStatus: 'CONFIRMED' }, { $set: { completionStatus: 'OTP_VERIFIED', settlementStatus: 'FAILED' } });
  await settlementSvc.reconcile();
  const p = await MemberPayout.findOne({ parentRequestId: t.parentId });
  assert.ok(p, 'payout recorded');
  assert.equal(String(p.memberId), String(t.people.m3._id));
});

// ── Open item: a team that started but whose leader never taps Stop Work ─────────────────────────────────────────────
/** scheduled date + end time `hoursAgo` hours before now (IST date string, HH:mm) */
const endedHoursAgo = (hoursAgo) => {
  const ist = new Date(Date.now() - hoursAgo * 3600000 + 5.5 * 3600000);
  return { scheduledDate: new Date(`${ist.toISOString().slice(0, 10)}T00:00:00+05:30`), startTime: '00:00', endTime: ist.toISOString().slice(11, 16) };
};

test('leader never stops: reminded once at 2 h; at 24 h an URGENT dispute on the leader\'s job, once; support can then decide', async () => {
  const t = await seedTeam();
  await WorkerBookingRequest.updateOne({ _id: t.parentId }, { $set: endedHoursAgo(3) });
  const r1 = await teamSvc.checkUnfinishedTeams();
  assert.ok(r1.reminded >= 1);
  assert.ok((await WorkerBookingRequest.findById(t.parentId)).teamStopReminderAt);
  assert.equal(await Notification.countDocuments({ workerId: t.people.L._id, title: 'Is the team task done?' }), 1);
  await teamSvc.checkUnfinishedTeams();
  assert.equal(await Notification.countDocuments({ workerId: t.people.L._id, title: 'Is the team task done?' }), 1); // once

  await WorkerBookingRequest.updateOne({ _id: t.parentId }, { $set: { ...endedHoursAgo(30), scheduledDate: new Date(Date.now() - 2 * 86400000) } });
  const r2 = await teamSvc.checkUnfinishedTeams();
  assert.ok(r2.disputed >= 1);
  const parent = await WorkerBookingRequest.findById(t.parentId);
  const d = await Dispute.findById(parent.teamOverdueDisputeId);
  assert.equal(d.priority, 'URGENT');
  assert.equal(String(d.assignmentId), String(t.jobs.L));
  assert.ok(d.internalTags.includes('TEAM_NOT_STOPPED'));
  await teamSvc.checkUnfinishedTeams();
  assert.equal(await Dispute.countDocuments({ workerRequestId: t.parentId, internalTags: 'TEAM_NOT_STOPPED' }), 1);

  // support decides from the admin screen: team gets 50%
  const res = makeRes();
  await disputes.resolveDispute({ params: { id: String(d._id) }, user: { _id: oid(), role: 'super_admin', name: 'Asha' },
    body: { resolutionType: 'PARTIAL_SETTLEMENT', resolutionNotes: 'Half done, leader left', workerPayoutPercent: 50 } }, res);
  assert.equal(res.out.statusCode, 200, JSON.stringify(res.out.body));
  assert.equal(await walletOf(t.farmerId), 4000);
  assert.equal((await IndWorkerAssignment.findById(t.jobs.m2)).assignmentStatus, 'CANCELLED'); // never came
});

test('leader never stops: a team that already stopped, or never started, is left alone', async () => {
  const stopped = await seedTeam();
  await teamSvc.prepareTeamFinish(stopped.parentId);
  const notStarted = await seedTeam({ started: [] });
  for (const t of [stopped, notStarted]) await WorkerBookingRequest.updateOne({ _id: t.parentId }, { $set: { ...endedHoursAgo(30), scheduledDate: new Date(Date.now() - 2 * 86400000) } });
  await teamSvc.checkUnfinishedTeams();
  for (const t of [stopped, notStarted]) {
    const p = await WorkerBookingRequest.findById(t.parentId);
    assert.equal(p.teamOverdueDisputeId, null);
    assert.equal(p.teamStopReminderAt, null);
  }
});

test('team member withdraws or is removed before starting: no refund, and the farmer is told why', async () => {
  const t = await seedTeam({ started: [] });
  await WorkerBookingRequest.updateOne({ _id: t.parentId }, { $set: { status: 'confirmed' } });
  const wd = makeRes();
  await wac.workerWithdraw(as(t.people.m1, t.jobs.m1, { reason: 'sick' }), wd);
  assert.equal(wd.out.statusCode, 200, JSON.stringify(wd.out.body));
  const n = await Notification.findOne({ userId: t.farmerId, type: 'worker_withdrew' }).lean();
  assert.match(n.message, /rest of the team still does the whole task/);
  assert.equal(await walletOf(t.farmerId), 0);

  const rm = makeRes();
  await farmerCtl.decreaseWorker({ user: { _id: t.farmerId }, params: { id: String(t.parentId) }, body: { assignmentId: String(t.jobs.m2) } }, rm);
  assert.equal(rm.out.statusCode, 200, JSON.stringify(rm.out.body));
  assert.match(rm.out.body.message, /nothing is refunded/);
  assert.equal(await walletOf(t.farmerId), 0);
});
