'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const qr = require('../controllers/bookingControllers/paymentQrController');

let mongod;
const oid = () => new mongoose.Types.ObjectId();

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});
test.beforeEach(async () => {
  await WorkerBookingRequest.collection.deleteMany({});
  await IndWorkerAssignment.collection.deleteMany({});
});

// 4h HOURLY cash booking at Rs 100/hr: Rs 400 is stored until Stop Work prices the time actually worked
const seed = async ({ bookingType = 'HOURLY', assignment = {} } = {}) => {
  const parentId = oid();
  await WorkerBookingRequest.collection.insertOne({
    _id: parentId, farmerId: oid(), bookingType, paymentMethod: 'cash', status: 'in_progress',
    durationMinutes: 240, startTime: '09:00', endTime: '13:00', numberOfDays: 1,
    financialSnapshot: { platformChargeRate: 0, commissionRate: 10 }
  });
  const id = oid();
  await IndWorkerAssignment.collection.insertOne({
    _id: id, parentRequestId: parentId, farmerId: oid(), workerId: oid(), workerType: 'INDEPENDENT',
    bookingType, agreedRate: 100, commissionRate: 10, grossAmount: 400, commissionAmount: 40, netEarning: 360,
    paymentMethod: 'cash', isCashBooking: true, assignmentStatus: 'CONFIRMED', settlementStatus: 'PENDING',
    completionStatus: 'PENDING', visitOtpStatus: 'VERIFIED', workStatus: 'IN_PROGRESS',
    workStartedAt: new Date(Date.now() - 60 * 60000), breakDurationMinutes: 0, workedMinutes: null,
    appliedExtensionIds: [], cashDays: [], bookedDays: 1,
    ...assignment
  });
  return IndWorkerAssignment.findById(id);
};

test('HOURLY: no QR while the worker is still working (would charge the full booked time)', async () => {
  const a = await seed();
  const due = await qr._assignmentQrDue(a);
  assert.equal(due.ok, false);
  assert.equal(due.status, 409);
  assert.match(due.message, /Stop Work/);
});

test('HOURLY: after Stop Work the QR is for the time actually worked', async () => {
  const a = await seed({ assignment: { workStatus: 'SUBMITTED', workSubmittedAt: new Date(), workedMinutes: 60, grossAmount: 100, commissionAmount: 10, netEarning: 90 } });
  const due = await qr._assignmentQrDue(a);
  assert.equal(due.ok, true);
  assert.equal(due.payable, 100);
});

test('HOURLY: if pricing failed at Stop Work, the QR prices it first (1h worked of 4h booked = Rs 100, not 400)', async () => {
  const a = await seed({ assignment: { workStatus: 'SUBMITTED', workSubmittedAt: new Date() } });
  const due = await qr._assignmentQrDue(a);
  assert.equal(due.ok, true);
  assert.equal(due.payable, 100);
  assert.equal(a.grossAmount, 100);
  const saved = await IndWorkerAssignment.findById(a._id);
  assert.equal(saved.workedMinutes, 60);
  assert.equal(saved.grossAmount, 100);
});

test('DAILY is not affected by the Stop Work rule', async () => {
  const a = await seed({ bookingType: 'DAILY', assignment: { agreedRate: 400, grossAmount: 400 } });
  const due = await qr._assignmentQrDue(a);
  assert.equal(due.ok, true);
});

test('THEKA is not affected by the Stop Work rule (fixed contract price)', async () => {
  const a = await seed({ bookingType: 'THEKA' });
  const due = await qr._assignmentQrDue(a);
  assert.equal(due.ok, true);
  assert.equal(due.payable, 400);
});

test('end to end: confirming a QR on a mid-work HOURLY job is refused and nothing is settled', async () => {
  const a = await seed();
  const r = await qr._settleAssignmentByQr(a, { utr: '123456789012', adminUpiId: 'x@upi', paymentId: null });
  assert.equal(r.ok, false);
  const saved = await IndWorkerAssignment.findById(a._id);
  assert.equal(saved.settlementStatus, 'PENDING');
  assert.equal(saved.completionStatus, 'PENDING');
});

test('a bill under Rs 1 gets a clear answer, and Razorpay is not asked for a QR', async () => {
  const a = await seed({ assignment: { workStatus: 'SUBMITTED', workSubmittedAt: new Date(), workedMinutes: 1, agreedRate: 16, grossAmount: 0.27, commissionAmount: 0.03, netEarning: 0.24 } });
  const rzp = require('../services/razorpayService');
  const real = rzp.createUpiQr;
  let asked = false;
  rzp.createUpiQr = async () => { asked = true; return { success: false }; };
  const out = { code: 200 };
  try {
    await qr.generateAdminPaymentQr({ params: { id: String(a._id) }, body: {}, user: { _id: oid(), role: 'admin' }, userRole: 'ADMIN' },
      { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } });
  } finally {
    rzp.createUpiQr = real;
  }
  assert.equal(out.code, 400, JSON.stringify(out.body));
  assert.match(out.body.message, /at least ₹1/);
  assert.equal(asked, false);
});
