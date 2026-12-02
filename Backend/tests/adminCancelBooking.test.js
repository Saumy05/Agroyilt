'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../models/User');
const Wallet = require('../models/Wallet');
const Worker = require('../models/Worker');
const Booking = require('../models/Booking');
const Notification = require('../models/Notification');
const AdminAuditLog = require('../models/AdminAuditLog');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');

const adminBookingCtl = require('../controllers/bookingControllers/adminBookingController');
const adminWorkerCtl = require('../controllers/adminControllers/adminWorkerController');
const { BOOKING_STATUS } = require('../utils/constants');

let mongod;
let phoneSeq = 9600000000;
const oid = () => new mongoose.Types.ObjectId();

const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return {
    out,
    status(c) { out.statusCode = c; return this; },
    json(b) { out.body = b; return this; }
  };
};

const call = async (handler, req) => {
  const res = makeRes();
  await handler(req, res);
  return res.out;
};

const superAdminReq = (params = {}, body = {}) => ({
  params,
  body,
  headers: {},
  ip: '127.0.0.1',
  user: {
    _id: oid(),
    name: 'Test Super Admin',
    email: 'admin@test.local',
    role: 'super_admin',
    scopeType: 'GLOBAL'
  }
});

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

test('admin cancels machinery booking, refunds advance, and rejects completed/rejected/out-of-scope', async () => {
  const farmer = await User.create({
    name: 'Machinery Farmer',
    phone: String(phoneSeq++),
    wallet: { balance: 100 }
  });
  const bookingId = oid();
  await Booking.collection.insertOne({
    _id: bookingId,
    bookingNumber: `MACH-${Date.now()}`,
    userId: farmer._id,
    serviceId: oid(),
    serviceName: 'Rotavator',
    serviceCategory: 'Tillage',
    scheduledDate: new Date(),
    status: BOOKING_STATUS.CONFIRMED,
    paymentMethod: 'online',
    paymentStatus: 'paid',
    advancePaidAmount: 500,
    refundedAmount: 0,
    totalAmount: 1500,
    finalAmount: 1500,
    districtName: 'Satna',
    address: { district: 'Satna' },
    createdAt: new Date(),
    updatedAt: new Date()
  });

  // Scoped admin from another district is blocked (403)
  const wrongScopeRes = await call(adminBookingCtl.cancelBooking, {
    params: { id: String(bookingId) },
    body: { cancellationReason: 'Test' },
    user: { _id: oid(), role: 'admin', scopeType: 'DISTRICT', districtName: 'Rewa' }
  });
  assert.equal(wrongScopeRes.statusCode, 403);

  // Super admin cancels and refunds ₹500
  const okRes = await call(adminBookingCtl.cancelBooking, superAdminReq(
    { id: String(bookingId) },
    { cancellationReason: 'Machine breakdown' }
  ));
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.body.success, true);

  const refreshedBooking = await Booking.findById(bookingId);
  assert.equal(refreshedBooking.status, BOOKING_STATUS.CANCELLED);
  assert.equal(refreshedBooking.cancelledBy, 'admin');
  assert.equal(refreshedBooking.cancellationReason, 'Machine breakdown');

  const refreshedFarmer = await User.findById(farmer._id);
  assert.equal(refreshedFarmer.wallet.balance, 600);

  // Completed & rejected bookings return 400
  const completedId = oid();
  await Booking.collection.insertOne({
    _id: completedId,
    bookingNumber: `DONE-${Date.now()}`,
    userId: farmer._id,
    serviceId: oid(),
    serviceName: 'Tractor',
    serviceCategory: 'Tillage',
    scheduledDate: new Date(),
    status: BOOKING_STATUS.COMPLETED,
    createdAt: new Date(),
    updatedAt: new Date()
  });
  const completedRes = await call(adminBookingCtl.cancelBooking, superAdminReq({ id: String(completedId) }, {}));
  assert.equal(completedRes.statusCode, 400);

  const rejectedId = oid();
  await Booking.collection.insertOne({
    _id: rejectedId,
    bookingNumber: `REJ-${Date.now()}`,
    userId: farmer._id,
    serviceId: oid(),
    serviceName: 'Tractor',
    serviceCategory: 'Tillage',
    scheduledDate: new Date(),
    status: BOOKING_STATUS.REJECTED,
    createdAt: new Date(),
    updatedAt: new Date()
  });
  const rejectedRes = await call(adminBookingCtl.cancelBooking, superAdminReq({ id: String(rejectedId) }, {}));
  assert.equal(rejectedRes.statusCode, 400);
});

test('admin cancels confirmed worker booking (with refund) and blocks once work has started', async () => {
  const farmer = await User.create({
    name: 'Worker Farmer',
    phone: String(phoneSeq++),
    wallet: { balance: 0 }
  });
  const worker = await Worker.create({
    name: 'Field Worker',
    phone: String(phoneSeq++),
    workerType: 'WORKER',
    status: 'ONLINE',
    approvalStatus: 'approved',
    isActive: true
  });

  const reqId = oid();
  const bookingId = oid();
  await WorkerBookingRequest.collection.insertOne({
    _id: reqId,
    farmerId: farmer._id,
    bookingNumber: `WR-${Date.now()}`,
    requestType: 'independent_broadcast',
    bookingType: 'HOURLY',
    bookingMode: 'INDIVIDUAL',
    workTitle: 'Weeding',
    status: 'confirmed',
    paymentMethod: 'online',
    paymentStatus: 'success',
    amountPaid: 350,
    financialSnapshot: { totalPayable: 350 },
    refundAmount: 0,
    finalBookingIds: [bookingId],
    selectedWorkerIds: [worker._id],
    location: { city: 'Satna', districtName: 'Satna' },
    createdAt: new Date(),
    updatedAt: new Date()
  });
  await Booking.collection.insertOne({
    _id: bookingId,
    bookingNumber: `WB-${Date.now()}`,
    userId: farmer._id,
    workerId: worker._id,
    workerRequestId: reqId,
    scheduledDate: new Date(),
    status: BOOKING_STATUS.CONFIRMED,
    createdAt: new Date(),
    updatedAt: new Date()
  });
  await IndWorkerAssignment.collection.insertOne({
    parentRequestId: reqId,
    farmerId: farmer._id,
    workerId: worker._id,
    bookingId,
    agreedRate: 100,
    assignmentStatus: 'CONFIRMED',
    completionStatus: 'PENDING',
    settlementStatus: 'PENDING',
    workedDays: 0,
    createdAt: new Date(),
    updatedAt: new Date()
  });

  const res = await call(adminBookingCtl.cancelBooking, superAdminReq(
    { id: String(bookingId) },
    { cancellationReason: 'Worker unavailable' }
  ));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);

  const [reqDoc, bookingDoc, assignDoc, farmerDoc] = await Promise.all([
    WorkerBookingRequest.findById(reqId),
    Booking.findById(bookingId),
    IndWorkerAssignment.findOne({ bookingId }),
    User.findById(farmer._id)
  ]);
  assert.equal(reqDoc.status, 'cancelled');
  assert.equal(reqDoc.cancelledBy, 'admin');
  assert.equal(reqDoc.rejectionReason, 'Worker unavailable');
  assert.equal(bookingDoc.status, BOOKING_STATUS.CANCELLED);
  assert.equal(assignDoc.assignmentStatus, 'CANCELLED');
  assert.equal(farmerDoc.wallet.balance, 350);

  // Active in-progress worker booking cannot be cancelled via admin cancel (requires dispute)
  const activeReqId = oid();
  const activeBookingId = oid();
  await WorkerBookingRequest.collection.insertOne({
    _id: activeReqId,
    farmerId: farmer._id,
    bookingNumber: `WRA-${Date.now()}`,
    requestType: 'independent_broadcast',
    bookingType: 'HOURLY',
    bookingMode: 'INDIVIDUAL',
    status: 'in_progress',
    finalBookingIds: [activeBookingId],
    selectedWorkerIds: [worker._id],
    createdAt: new Date(),
    updatedAt: new Date()
  });
  await Booking.collection.insertOne({
    _id: activeBookingId,
    bookingNumber: `WBA-${Date.now()}`,
    userId: farmer._id,
    workerId: worker._id,
    workerRequestId: activeReqId,
    scheduledDate: new Date(),
    status: BOOKING_STATUS.IN_PROGRESS,
    createdAt: new Date(),
    updatedAt: new Date()
  });
  await IndWorkerAssignment.collection.insertOne({
    parentRequestId: activeReqId,
    farmerId: farmer._id,
    workerId: worker._id,
    bookingId: activeBookingId,
    agreedRate: 100,
    assignmentStatus: 'ACTIVE',
    completionStatus: 'NOT_STARTED',
    settlementStatus: 'PENDING',
    startedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date()
  });

  const blockedRes = await call(adminBookingCtl.cancelBooking, superAdminReq(
    { id: String(activeBookingId) },
    { cancellationReason: 'Late cancel' }
  ));
  assert.equal(blockedRes.statusCode, 400);
});

test('admin cancels open / unconfirmed WorkerBookingRequest, notifies farmer, and writes audit log', async () => {
  const farmer = await User.create({
    name: 'Open Req Farmer',
    phone: String(phoneSeq++)
  });
  const reqId = oid();
  await WorkerBookingRequest.collection.insertOne({
    _id: reqId,
    farmerId: farmer._id,
    bookingNumber: `OPEN-${Date.now()}`,
    requestType: 'independent_broadcast',
    bookingType: 'DAILY',
    bookingMode: 'INDIVIDUAL',
    workTitle: 'Harvesting Help',
    status: 'awaiting_farmer_confirmation',
    location: { city: 'Satna', districtName: 'Satna' },
    createdAt: new Date(),
    updatedAt: new Date()
  });

  // Out-of-scope district admin is blocked
  const forbidden = await call(adminWorkerCtl.cancelWorkerRequest, {
    params: { id: String(reqId) },
    body: { reason: 'Wrong district' },
    user: { _id: oid(), role: 'admin', scopeType: 'DISTRICT', districtName: 'Bhopal' }
  });
  assert.equal(forbidden.statusCode, 403);

  const res = await call(adminWorkerCtl.cancelWorkerRequest, superAdminReq(
    { id: String(reqId) },
    { reason: 'Duplicate open request' }
  ));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);

  const updatedReq = await WorkerBookingRequest.findById(reqId);
  assert.equal(updatedReq.status, 'cancelled');
  assert.equal(updatedReq.cancelledBy, 'admin');
  assert.equal(updatedReq.rejectionReason, 'Duplicate open request');

  const farmerNotifs = await Notification.find({ userId: farmer._id, type: 'booking_cancelled' });
  assert.equal(farmerNotifs.length, 1);

  const auditLogs = await AdminAuditLog.find({ targetId: reqId, action: 'CANCEL_WORKER_REQUEST' });
  assert.equal(auditLogs.length, 1);
});
