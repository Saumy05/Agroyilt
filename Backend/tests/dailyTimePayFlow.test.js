// DAILY booking end to end: Stop Work prices the day by time, "pay full" restores it, the End OTP settles it and the
// farmer gets back what was not earned.
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Worker = require('../models/Worker');
const Wallet = require('../models/Wallet');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const wac = require('../controllers/workerControllers/workerAssignmentController');
const { issueOtp } = require('../utils/otpUtil');

let mongod;
const oid = () => new mongoose.Types.ObjectId();
let phone = 9300000000;
test.before(async () => { mongod = await MongoMemoryServer.create(); await mongoose.connect(mongod.getUri()); });
test.after(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });

const call = async (fn, req) => {
  const out = { code: 200, body: null };
  await fn(req, { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } });
  return out;
};
const HOURS = 3600000;
const today = (dayNumber, workedHours) => ({
  dayNumber, date: new Date(), journeyStatus: 'ARRIVED', visitOtpStatus: 'VERIFIED', workStatus: 'IN_PROGRESS',
  workStartedAt: new Date(Date.now() - workedHours * HOURS + 20000), breakDurationMinutes: 0
});

// one worker, ₹800/day, 8 hour day, 10% commission and 10% platform fee
const seed = async ({ cash = false, days = 1, mode = 'time' } = {}) => {
  const worker = await Worker.create({ name: 'Ramesh', phone: String(phone++), workerType: 'WORKER', approvalStatus: 'approved', isActive: true });
  const farmerId = oid(); const parentId = oid(); const id = oid();
  await WorkerBookingRequest.collection.insertOne({
    _id: parentId, farmerId, bookingType: 'DAILY', workTitle: 'Harvest', status: 'in_progress', numberOfDays: days,
    paymentMethod: cash ? 'cash' : 'online', paymentStatus: cash ? 'pending' : 'success', refundAmount: 0,
    financialSnapshot: { maximumWorkerAmount: 800 * days, totalPayable: 880 * days, commissionRate: 10, platformChargeRate: 10 }
  });
  await IndWorkerAssignment.collection.insertOne({
    _id: id, parentRequestId: parentId, farmerId, workerId: worker._id, workerType: 'INDEPENDENT', bookingType: 'DAILY', dailyPayMode: mode,
    agreedRate: 800, commissionRate: 10, grossAmount: 800 * days, commissionAmount: 80 * days, netEarning: 720 * days,
    paymentMethod: cash ? 'cash' : 'online', isCashBooking: cash, assignmentStatus: 'CONFIRMED', settlementStatus: 'PENDING',
    completionStatus: 'PENDING', journeyStatus: 'ARRIVED', visitOtpStatus: 'VERIFIED', workStatus: 'IN_PROGRESS',
    workStartedAt: new Date(Date.now() - 4 * HOURS), breakDurationMinutes: 0, workDurationHours: 8, bookedDays: days, workedDays: 0,
    currentDayIndex: 1, dailyLogs: [today(1, 4)], appliedExtensionIds: [], cashDays: [], travelCharge: 0, auditLog: []
  });
  return { worker, farmerId, parentId, id };
};
const get = (id) => IndWorkerAssignment.findById(id).lean();
const stop = (s) => call(wac.submitProof, { params: { id: String(s.id) }, user: { _id: s.worker._id, id: String(s.worker._id), role: 'worker' }, body: {} });
const payFull = (s) => call(wac.setPayFullTime, { params: { id: String(s.parentId), assignmentId: String(s.id) }, user: { _id: s.farmerId, id: String(s.farmerId), role: 'user' }, body: {} });
const endOtp = async (s) => {
  const otp = issueOtp(HOURS);
  const a = await get(s.id);
  await IndWorkerAssignment.collection.updateOne({ _id: s.id, 'dailyLogs.dayNumber': a.currentDayIndex },
    { $set: { 'dailyLogs.$.completionOtpHash': otp.hash, 'dailyLogs.$.completionOtpExpiresAt': otp.expiresAt, 'dailyLogs.$.completionOtpAttempts': 0 } });
  return call(wac.verifyCompletionOtp, { params: { id: String(s.id) }, user: { _id: s.worker._id, id: String(s.worker._id), role: 'worker' }, body: { otp: otp.code } });
};
const walletOf = async (id) => (await Wallet.findOne({ userId: id }).lean())?.balance ?? 0;

test('online: half a day is paid as half, the rest goes back to the farmer', async () => {
  const s = await seed();
  assert.equal((await stop(s)).code, 200);
  let a = await get(s.id);
  assert.deepEqual([a.grossAmount, a.dailyLogs[0].grossAmount], [400, 400]);
  const done = await endOtp(s);
  assert.equal(done.code, 200, JSON.stringify(done.body));
  a = await get(s.id);
  assert.deepEqual([a.settlementStatus, a.grossAmount, a.netEarning], ['SETTLED', 400, 360]);
  assert.equal(await walletOf(s.worker._id), 360);
  assert.equal(await walletOf(s.farmerId), 400);
});

test('online: "pay full" pays the full day and nothing is refunded', async () => {
  const s = await seed();
  await stop(s);
  const r = await payFull(s);
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.equal((await get(s.id)).grossAmount, 800);
  await endOtp(s);
  assert.equal(await walletOf(s.worker._id), 720);
  assert.equal(await walletOf(s.farmerId), 0);
});

test('cash, two days: each day collects its own pay and the totals match', async () => {
  const s = await seed({ cash: true, days: 2 });
  await stop(s);
  await endOtp(s);
  let a = await get(s.id);
  assert.equal(a.cashDays[0].cashAmount, 440);
  assert.equal(a.currentDayIndex, 2);
  await IndWorkerAssignment.collection.updateOne({ _id: s.id }, { $set: { visitOtpStatus: 'VERIFIED', workStatus: 'IN_PROGRESS', journeyStatus: 'ARRIVED', workStartedAt: new Date(Date.now() - 8 * HOURS), 'dailyLogs.1': today(2, 8) } });
  await stop(s);
  await endOtp(s);
  a = await get(s.id);
  assert.deepEqual([a.settlementStatus, a.grossAmount, a.commissionAmount], ['SETTLED', 1200, 120]);
  assert.equal(a.cashPlatformFee, 120);
});

test('a booking on the fixed day rate (or from before the rule) is paid in full whatever the time', async () => {
  const s = await seed({ mode: null });
  await stop(s);
  await endOtp(s);
  assert.equal((await get(s.id)).grossAmount, 800);
  assert.equal(await walletOf(s.farmerId), 0);
});

test('the admin rules are frozen on a new job, and a worker added later gets the same ones', async () => {
  const Settings = require('../models/Settings');
  await Settings.updateOne({ type: 'global' }, { workerDailyFullDayHours: 7, workerPayFullEnabled: false }, { upsert: true });
  const parentRequestId = oid();
  const base = { parentRequestId, farmerId: oid(), bookingType: 'DAILY', agreedRate: 800, workerType: 'INDEPENDENT', grossAmount: 800, commissionRate: 10, commissionAmount: 80, netEarning: 720 };
  const first = new IndWorkerAssignment({ ...base, workerId: oid() });
  await first.save();
  assert.deepEqual([first.dailyPayMode, first.fullPayAllowed, first.workDurationHours], ['time', false, 7]);
  await Settings.updateOne({ type: 'global' }, { workerDailyPayByTime: false, workerDailyFullDayHours: 9, workerPayFullEnabled: true });
  const [later] = await IndWorkerAssignment.insertMany([{ ...base, workerId: oid() }]);
  assert.deepEqual([later.dailyPayMode, later.fullPayAllowed, later.workDurationHours], ['time', false, 7]);
});

const openQr = (s) => IndWorkerAssignment.collection.updateOne({ _id: s.id },
  { $set: { qrPayment: { status: 'PENDING', amount: 440, razorpayQrId: 'plink_test', expiresAt: new Date(Date.now() + HOURS) } } });
const withRazorpay = async (close, payments, fn) => {
  const rzp = require('../services/razorpayService');
  const real = [rzp.closeQr, rzp.fetchQrPayments];
  rzp.closeQr = async () => ({ success: close });
  rzp.fetchQrPayments = async () => ({ success: true, payments });
  try { await fn(); } finally { [rzp.closeQr, rzp.fetchQrPayments] = real; }
};

test('pay full: an unpaid open QR is closed and the pay is raised', async () => {
  const s = await seed({ cash: true });
  await stop(s);
  await openQr(s);
  await withRazorpay(true, [], async () => {
    const r = await payFull(s);
    assert.equal(r.code, 200, JSON.stringify(r.body));
  });
  const a = await get(s.id);
  assert.deepEqual([a.grossAmount, a.qrPayment.status], [800, 'FAILED']);
});

test('pay full: refused when the open QR was paid or cannot be closed', async () => {
  for (const [close, payments] of [[true, [{ id: 'pay_1', status: 'captured' }]], [false, []]]) {
    const s = await seed({ cash: true });
    await stop(s);
    await openQr(s);
    await withRazorpay(close, payments, async () => assert.equal((await payFull(s)).code, 409));
    const a = await get(s.id);
    assert.deepEqual([a.grossAmount, a.qrPayment.status], [400, 'PENDING']);
  }
});
