'use strict';

/**
 * Admin worker report (who owes whom, per job) and "Pay worker" (money already paid comes OUT of the wallet).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Worker = require('../models/Worker');
const User = require('../models/User');
const Wallet = require('../models/Wallet');
const Transaction = require('../models/Transaction');
const WalletTransaction = require('../models/WalletTransaction');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const { settleAssignment } = require('../services/workerSettlementService');
const awc = require('../controllers/adminControllers/adminWorkerController');

let mongod;
let phoneSeq = 9600000000;
const oid = () => new mongoose.Types.ObjectId();
const admin = { _id: oid(), role: 'super_admin', name: 'Admin', email: 'a@x.in' };
const call = async (handler, req) => {
  const out = { statusCode: 200, body: null };
  const res = { status(c) { out.statusCode = c; return this; }, json(b) { out.body = b; return this; } };
  await handler({ user: admin, query: {}, body: {}, headers: {}, ...req }, res);
  return out;
};
const report = async (w, query = {}) => (await call(awc.getWorkerReport, { params: { id: String(w._id) }, query })).body.data;
const pay = (w, body) => call(awc.payWorker, { params: { id: String(w._id) }, body: { paymentMethod: 'cash', ...body } });

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all([Transaction.init(), WalletTransaction.init()]);
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const mkWorker = (extra = {}) => Worker.create({ name: 'Anuj', phone: String(phoneSeq++), workerType: 'WORKER', approvalStatus: 'approved', isActive: true, skills: ['Harvesting'], ...extra });

const settledJob = async (worker, paymentMethod) => {
  const farmer = await User.create({ name: `Farmer ${paymentMethod}`, phone: String(phoneSeq++) });
  const parent = await WorkerBookingRequest.collection.insertOne({
    farmerId: farmer._id, workTitle: 'Harvesting', paymentMethod, paymentStatus: paymentMethod === 'cash' ? 'pending' : 'success',
    bookingType: 'HOURLY', durationMinutes: 60, status: 'confirmed', financialSnapshot: { platformChargeRate: 0 }, auditLog: []
  });
  const a = await IndWorkerAssignment.collection.insertOne({
    parentRequestId: parent.insertedId, farmerId: farmer._id, workerId: worker._id, bookingType: 'HOURLY',
    agreedRate: 100, grossAmount: 100, commissionRate: 10, commissionAmount: 10, netEarning: 90, travelCharge: 0,
    paymentMethod, isCashBooking: paymentMethod === 'cash', cashPlatformFee: null, cashDays: [], dailyLogs: [], auditLog: [],
    assignmentStatus: 'CONFIRMED', completionStatus: 'OTP_VERIFIED', settlementStatus: 'PENDING', workStatus: 'SUBMITTED',
    workStartedAt: new Date('2026-12-16T05:00:00Z'), createdAt: new Date()
  });
  const res = await settleAssignment(a.insertedId, { useStoredAmounts: true });
  assert.ifError(res.error);
};

test('online job: company owes the worker; recording the payment clears it, once', async () => {
  const w = await mkWorker();
  await settledJob(w, 'online');

  let r = await report(w);
  assert.equal(r.balance.direction, 'COMPANY_PAYS');
  assert.equal(r.balance.net, 90);
  assert.equal(r.balance.payable, 90);
  assert.equal(r.jobs.length, 1);
  assert.deepEqual(
    [r.jobs[0].farmerName, r.jobs[0].paymentMode, r.jobs[0].amount, r.jobs[0].commission, r.jobs[0].workerShare],
    ['Farmer online', 'Online', 100, 10, 90]
  );
  assert.equal(r.summary.cashCollected, 0);

  const tooMuch = await pay(w, { amount: 91, requestId: 'r0' });
  assert.equal(tooMuch.statusCode, 400);
  const badMode = await pay(w, { amount: 10, requestId: 'r0b', paymentMethod: 'wallet' });
  assert.equal(badMode.statusCode, 400);

  const ok = await pay(w, { amount: 90, requestId: 'r1' });
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.data.balance, 0);
  const again = await pay(w, { amount: 90, requestId: 'r1' });
  assert.equal(again.statusCode, 200);
  assert.match(again.body.message, /already recorded/);

  assert.equal((await Worker.findById(w._id)).wallet.balance, 0);
  assert.equal((await Wallet.findOne({ userId: w._id })).balance, 0);
  assert.equal(await Transaction.countDocuments({ workerId: w._id, type: 'withdrawal' }), 1);
  r = await report(w);
  assert.equal(r.balance.direction, 'SETTLED');
});

test('cash job: worker holds the cash and the company has to collect its commission', async () => {
  const w = await mkWorker();
  await settledJob(w, 'cash');

  const r = await report(w);
  assert.equal(r.jobs[0].paymentMode, 'Cash');
  assert.equal(r.jobs[0].cashReceived, 100);
  assert.equal(r.summary.cashCollected, 100);
  assert.equal(r.summary.commission, 10);
  assert.equal(r.balance.direction, 'COMPANY_COLLECTS');
  assert.equal(r.balance.net, 10);

  const refused = await pay(w, { amount: 1, requestId: 'r2' });
  assert.equal(refused.statusCode, 400);
});

test('the date filter limits jobs and totals but not what is owed today', async () => {
  const w = await mkWorker();
  await settledJob(w, 'online');

  const outside = await report(w, { from: '2026-01-01', to: '2026-01-31' });
  assert.equal(outside.jobs.length, 0);
  assert.equal(outside.summary.jobsDone, 0);
  assert.equal(outside.balance.net, 90);
  assert.equal((await report(w, { from: '2026-12-16', to: '2026-12-16' })).jobs.length, 1);
});

test('a balance kept only on the worker document can still be recorded as paid', async () => {
  const w = await mkWorker({ wallet: { balance: 50 } });
  await Wallet.create({ userId: w._id, userModel: 'Worker', balance: 0 });

  const ok = await pay(w, { amount: 50, requestId: 'r3' });
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
  assert.equal((await Worker.findById(w._id)).wallet.balance, 0);
  assert.equal((await Wallet.findOne({ userId: w._id })).balance, 0);
});
