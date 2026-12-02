// An offline member's pay on an hourly job goes to the Team Leader: it is recorded, locked, and released by the member's code.
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Worker = require('../models/Worker');
const Wallet = require('../models/Wallet');
const MemberPayout = require('../models/MemberPayout');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const settlement = require('../services/workerSettlementService');
const payouts = require('../services/memberPayoutService');

let mongod;
const oid = () => new mongoose.Types.ObjectId();
let phone = 9400000000;
test.before(async () => { mongod = await MongoMemoryServer.create(); await mongoose.connect(mongod.getUri()); await MemberPayout.init(); });
test.after(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });

const mkWorker = (over = {}) => Worker.create({ name: 'W', phone: String(phone++), workerType: 'WORKER', approvalStatus: 'approved', isActive: true, ...over });
const seed = async ({ cash = false, offline = true, leaderDues = 0 } = {}) => {
  const leader = await mkWorker({ workerType: 'TEAM_LEADER', outstandingDues: leaderDues });
  const member = await mkWorker(offline ? { isOfflineMember: true, managedByLeaderId: leader._id } : {});
  const parentId = oid(); const id = oid(); const farmerId = oid();
  await WorkerBookingRequest.collection.insertOne({
    _id: parentId, farmerId, bookingType: 'HOURLY', bookingMode: 'TEAM_LEADER', teamLeaderId: leader._id, workTitle: 'Weeding',
    status: 'in_progress', paymentMethod: cash ? 'cash' : 'online', paymentStatus: cash ? 'pending' : 'success',
    financialSnapshot: { maximumWorkerAmount: 500, platformChargeRate: 0 }
  });
  await IndWorkerAssignment.collection.insertOne({
    _id: id, parentRequestId: parentId, farmerId, workerId: member._id, teamLeaderId: leader._id, bookingType: 'HOURLY',
    agreedRate: 500, commissionRate: 10, grossAmount: 500, commissionAmount: 50, netEarning: 450, travelCharge: 30,
    paymentMethod: cash ? 'cash' : 'online', isCashBooking: cash, assignmentStatus: 'CONFIRMED', settlementStatus: 'PENDING',
    completionStatus: 'OTP_VERIFIED', visitOtpStatus: 'VERIFIED', workStatus: 'SUBMITTED', appliedExtensionIds: [], cashDays: [], auditLog: []
  });
  return { leader, member, id };
};
const wallet = async (id) => (await Wallet.findOne({ userId: id }).lean())?.balance ?? 0;

test('online: pay + travel is locked in the leader wallet until the member\'s code, once', async () => {
  const s = await seed();
  const r = await settlement.settleAssignment(s.id);
  assert.equal(r.error, undefined);
  const rows = await MemberPayout.find({ assignmentId: s.id });
  assert.deepEqual(rows.map(p => [p.amount, p.heldAmount, p.source, p.confirmMethod, p.status]), [[480, 480, 'online_held', 'sms_otp', 'HELD']]);
  assert.equal(await wallet(s.leader._id), 480);
  assert.equal(await payouts.heldForLeader(s.leader._id), 480);
  await settlement.settleAssignment(s.id);
  assert.equal(await MemberPayout.countDocuments({ assignmentId: s.id }), 1);
});

test('online: the leader\'s own dues are not paid with the member\'s money', async () => {
  const s = await seed({ leaderDues: 100 });
  await settlement.settleAssignment(s.id);
  assert.equal(await wallet(s.leader._id), 480);
  assert.equal((await Worker.findById(s.leader._id).lean()).outstandingDues, 100);
});

test('cash: the leader owes the member, nothing is locked', async () => {
  const s = await seed({ cash: true });
  await settlement.settleAssignment(s.id);
  const p = await MemberPayout.findOne({ assignmentId: s.id });
  assert.deepEqual([p.amount, p.source], [480, 'cash']);
  assert.equal(await payouts.heldForLeader(s.leader._id), 0);
});

test('a member with their own phone login is paid directly: no record', async () => {
  const s = await seed({ offline: false });
  await settlement.settleAssignment(s.id);
  assert.equal(await MemberPayout.countDocuments({ assignmentId: s.id }), 0);
  assert.equal(await wallet(s.member._id), 480);
});
