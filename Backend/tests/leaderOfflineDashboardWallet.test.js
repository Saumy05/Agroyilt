'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Worker = require('../models/Worker');
const User = require('../models/User');
const Booking = require('../models/Booking');
const Settings = require('../models/Settings');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const MemberPayout = require('../models/MemberPayout');

const dashboardCtl = require('../controllers/workerControllers/workerDashboardController');
const walletCtl = require('../controllers/workerControllers/workerWalletController');
const bookingCtl = require('../controllers/bookingControllers/workerBookingController');
const settlementSvc = require('../services/workerSettlementService');
const teamSvc = require('../services/teamThekaService');
const payoutsSvc = require('../services/memberPayoutService');
const withdrawalsSvc = require('../services/withdrawalService');

let mongod;
let phoneSeq = 9500000000;
const oid = () => new mongoose.Types.ObjectId();
const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return { out, status(c) { out.statusCode = c; return this; }, json(b) { out.body = b; return this; } };
};
const call = async (handler, req) => { const res = makeRes(); await handler(req, res); return res.out; };
const mkWorker = (extra = {}) => Worker.create({
  name: 'W',
  phone: extra.phone === null ? undefined : (extra.phone || String(phoneSeq++)),
  workerType: 'WORKER',
  status: 'ONLINE',
  approvalStatus: 'approved',
  isActive: true,
  skills: ['Harvesting'],
  ...extra
});

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Settings.create({ type: 'global', workerPlatformChargePercentage: 5, workerCommissionPercentage: 10 });
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

test('dashboard & wallet include managed offline member earnings (0.96 + 0.55 = 1.51) and job lookup works', async () => {
  const farmer = await User.create({ name: 'Ranu Garg', phone: String(phoneSeq++) });
  const leader = await mkWorker({ name: 'Leader', workerType: 'TEAM_LEADER' });
  const raka = await mkWorker({ name: 'Raka', phone: null, isOfflineMember: true, managedByLeaderId: leader._id });
  const stranger = await mkWorker({ name: 'Stranger', workerType: 'TEAM_LEADER' });

  const parentId = oid();
  await WorkerBookingRequest.collection.insertOne({
    _id: parentId, farmerId: farmer._id, bookingType: 'HOURLY', bookingMode: 'TEAM_LEADER',
    teamLeaderId: leader._id, status: 'in_progress', workTitle: 'Harvesting Work',
    paymentMethod: 'online', paymentStatus: 'success', refundAmount: 0,
    selectedWorkerIds: [leader._id, raka._id],
    financialSnapshot: { maximumWorkerAmount: 1.68, totalPayable: 1.68, commissionRate: 10, platformChargeRate: 0 }
  });

  const makePair = async (w, gross, comm, net) => {
    const bId = oid();
    const aId = oid();
    await Booking.collection.insertOne({
      _id: bId, bookingNumber: `WRK-${String(bId).slice(-6)}`, userId: farmer._id, workerId: w._id,
      providerType: 'WORKER', workerRequestId: parentId, serviceName: 'Harvesting Work',
      scheduledDate: new Date(), scheduledTime: '13:00', status: 'confirmed', paymentMethod: 'online', paymentStatus: 'success',
      finalAmount: gross, address: { city: 'Satna' }, createdAt: new Date(), updatedAt: new Date()
    });
    await IndWorkerAssignment.collection.insertOne({
      _id: aId, parentRequestId: parentId, legacyBookingId: bId, farmerId: farmer._id,
      workerId: w._id, teamLeaderId: leader._id, workerType: 'TEAM_MEMBER', bookingType: 'HOURLY',
      rateUnit: 'hourly', agreedRate: gross, commissionRate: 10, grossAmount: gross,
      commissionAmount: comm, netEarning: net, paymentMethod: 'online', isCashBooking: false,
      assignmentStatus: 'CONFIRMED', completionStatus: 'OTP_VERIFIED', settlementStatus: 'PENDING',
      visitOtpStatus: 'VERIFIED', workStatus: 'SUBMITTED', appliedExtensionIds: [], cashDays: [],
      travelCharge: 0, auditLog: [], workedDays: 0, createdAt: new Date(), updatedAt: new Date()
    });
    return aId;
  };

  const leaderJobId = await makePair(leader, 1.07, 0.11, 0.96);
  const rakaJobId = await makePair(raka, 0.61, 0.06, 0.55);

  await settlementSvc.settleAssignment(leaderJobId, { useStoredAmounts: true });
  await settlementSvc.settleAssignment(rakaJobId, { useStoredAmounts: true });

  const statsRes = await call(dashboardCtl.getDashboardStats, { user: { id: String(leader._id) } });
  assert.equal(statsRes.statusCode, 200);
  const d = statsRes.body.data;
  assert.equal(d.ownThisMonthEarnings, 0.96);
  assert.equal(d.ownTotalEarnings, 0.96);
  assert.equal(d.offlineMembersThisMonthEarnings, 0.55);
  assert.equal(d.offlineMembersTotalEarnings, 0.55);
  assert.equal(d.thisMonthEarnings, 1.51);
  assert.equal(d.totalEarnings, 1.51);

  const rakaCard = d.recentJobs.find(j => j.offlineMemberName === 'Raka');
  assert.ok(rakaCard, 'recentJobs should include offline member Raka job');
  assert.equal(rakaCard.finalAmount, 0.55);

  const jobRes = await call(bookingCtl.getJobById, { user: { id: String(leader._id) }, params: { id: String(rakaCard._id) } });
  assert.equal(jobRes.statusCode, 200, JSON.stringify(jobRes.body));
  assert.equal(jobRes.body.data.offlineMember.name, 'Raka');

  const walletRes = await call(walletCtl.getWallet, { user: { _id: leader._id } });
  assert.equal(walletRes.statusCode, 200);
  assert.equal(walletRes.body.data.balance, 1.51);
  assert.equal(walletRes.body.data.heldForMembers, 0);
  assert.equal(walletRes.body.data.withdrawableBalance, 1.51);

  // Stranger sees zero earnings
  const strangerRes = await call(dashboardCtl.getDashboardStats, { user: { id: String(stranger._id) } });
  assert.equal(strangerRes.body.data.totalEarnings, 0);
});

test('team THEKA: offline member without phone uses leader_confirm instead of locking wallet behind unreachable SMS OTP', async () => {
  const leader = await mkWorker({ name: 'TL NoPhone', workerType: 'TEAM_LEADER', bankDetails: { accountNumber: '1234567890', ifscCode: 'SBIN0000001', accountHolderName: 'TL' } });
  const raka = await mkWorker({ name: 'Raka NoPhone', phone: null, isOfflineMember: true, managedByLeaderId: leader._id });
  const farmerId = oid();
  const parentId = oid();

  await WorkerBookingRequest.collection.insertOne({
    _id: parentId, farmerId, bookingType: 'THEKA', bookingMode: 'TEAM_LEADER', requestType: 'team_leader',
    teamLeaderId: leader._id, contractTotal: 1.68, rateUnit: 'theka', status: 'in_progress',
    workTitle: 'Team Harvesting', paymentMethod: 'online', paymentStatus: 'success', refundAmount: 0,
    selectedWorkerIds: [leader._id, raka._id],
    financialSnapshot: { maximumWorkerAmount: 1.68, totalPayable: 1.68, commissionRate: 10, platformChargeRate: 0, selectedWorkerCount: 2 }
  });

  const lJob = oid();
  const rJob = oid();
  for (const [id, w] of [[lJob, leader], [rJob, raka]]) {
    await IndWorkerAssignment.collection.insertOne({
      _id: id, parentRequestId: parentId, farmerId, workerId: w._id, teamLeaderId: leader._id,
      workerType: String(w._id) === String(leader._id) ? 'INDEPENDENT' : 'TEAM_MEMBER',
      bookingType: 'THEKA', rateUnit: 'theka', agreedRate: 0.84, commissionRate: 10,
      grossAmount: 0.84, commissionAmount: 0.08, netEarning: 0.76,
      paymentMethod: 'online', isCashBooking: false, assignmentStatus: 'CONFIRMED',
      settlementStatus: 'PENDING', completionStatus: 'PENDING', visitOtpStatus: 'VERIFIED',
      workStatus: 'IN_PROGRESS', journeyStatus: 'IN_PROGRESS', appliedExtensionIds: [], cashDays: [],
      travelCharge: 0, auditLog: [], workedDays: 0
    });
  }

  await teamSvc.prepareTeamFinish(parentId);
  await teamSvc.completeTeam(parentId);

  const payout = await MemberPayout.findOne({ parentRequestId: parentId });
  assert.ok(payout);
  assert.equal(payout.confirmMethod, 'leader_confirm');
  assert.equal(payout.status, 'HELD');

  // Leader is not permanently locked out of withdrawing the offline member's pay when there is no phone
  const bal = await withdrawalsSvc.getWithdrawableBalance(leader._id, 'worker');
  assert.equal(bal.data.heldForMembers, 0);
  assert.equal(bal.data.withdrawableBalance, bal.data.availableBalance);

  const walletRes = await call(walletCtl.getWallet, { user: { _id: leader._id } });
  assert.equal(walletRes.body.data.heldForMembers, 0);
  assert.equal(walletRes.body.data.withdrawableBalance, walletRes.body.data.balance);

  // Leader can mark as paid directly without an OTP
  const paid = await payoutsSvc.confirmByOtp({ payoutId: payout._id, leaderId: leader._id, otp: '' });
  assert.equal(paid.status, 'PAID');
  assert.equal(paid.confirmedBy, 'leader_confirm');
});
