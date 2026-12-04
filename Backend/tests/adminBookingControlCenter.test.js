'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../models/User');
const Vendor = require('../models/Vendor');
const Worker = require('../models/Worker');
const Booking = require('../models/Booking');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const Dispute = require('../models/Dispute');
const SupportTicket = require('../models/SupportTicket');
const AdminAuditLog = require('../models/AdminAuditLog');
const Transaction = require('../models/Transaction');
const Wallet = require('../models/Wallet');

const adminBookingCtl = require('../controllers/bookingControllers/adminBookingController');
const { BOOKING_STATUS } = require('../utils/constants');

let mongod;
let phoneSeq = 9700000000;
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

const superAdmin = () => ({
  _id: oid(),
  id: null,
  name: 'Control Center Super Admin',
  email: 'super@test.local',
  role: 'super_admin',
  scopeType: 'GLOBAL'
});

const agentAdmin = () => ({
  _id: oid(),
  name: 'Support Agent',
  email: 'agent@test.local',
  role: 'admin',
  scopeType: 'GLOBAL',
  permissions: { 'bookings.view': true, 'disputes.view': true, 'support.reply': true }
});

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

test('getAllBookings search matches farmer phone, worker name, vendor businessName, and bookingNumber', async () => {
  const farmer = await User.create({ name: 'Ranu Garg', phone: '6264069165' });
  const worker = await Worker.create({
    name: 'Kishan Lal Worker',
    phone: String(phoneSeq++),
    workerType: 'WORKER',
    approvalStatus: 'approved',
    isActive: true
  });
  const vendor = await Vendor.create({
    name: 'Mahesh Owner',
    businessName: 'Satna Tractor Hub',
    phone: String(phoneSeq++),
    aadhar: { number: '123456789099', document: 'f.jpg', backDocument: 'b.jpg' }
  });

  await Booking.create({
    bookingNumber: 'WRK-CTRL-101',
    userId: farmer._id,
    workerId: worker._id,
    providerType: 'WORKER',
    serviceName: 'Planting Work',
    serviceCategory: 'Planting',
    scheduledDate: new Date(),
    status: BOOKING_STATUS.CONFIRMED
  });
  await Booking.create({
    bookingNumber: 'BK-CTRL-102',
    userId: farmer._id,
    vendorId: vendor._id,
    providerType: 'VENDOR',
    serviceId: oid(),
    serviceName: 'Rotavator',
    serviceCategory: 'Tillage',
    scheduledDate: new Date(),
    status: BOOKING_STATUS.CONFIRMED
  });

  const byPhone = await call(adminBookingCtl.getAllBookings, {
    query: { search: '6264069165' },
    user: superAdmin()
  });
  assert.equal(byPhone.statusCode, 200);
  assert.equal(byPhone.body.data.length, 2);

  const byWorker = await call(adminBookingCtl.getAllBookings, {
    query: { search: 'Kishan Lal' },
    user: superAdmin()
  });
  assert.equal(byWorker.statusCode, 200);
  assert.equal(byWorker.body.data.length, 1);
  assert.equal(byWorker.body.data[0].bookingNumber, 'WRK-CTRL-101');

  const byVendorBiz = await call(adminBookingCtl.getAllBookings, {
    query: { search: 'Satna Tractor' },
    user: superAdmin()
  });
  assert.equal(byVendorBiz.statusCode, 200);
  assert.equal(byVendorBiz.body.data.length, 1);
  assert.equal(byVendorBiz.body.data[0].bookingNumber, 'BK-CTRL-102');
});

test('getBookingById resolves Booking._id, WorkerBookingRequest._id, IndWorkerAssignment._id, and bookingNumber with linked tickets/disputes/notes', async () => {
  const farmer = await User.create({ name: 'Bhola Farmer', phone: String(phoneSeq++) });
  const worker = await Worker.create({
    name: 'Suresh Helper',
    phone: '9988776655',
    workerType: 'WORKER',
    approvalStatus: 'approved',
    isActive: true
  });

  const reqId = oid();
  const bookingId = oid();
  const asgnId = oid();

  await WorkerBookingRequest.collection.insertOne({
    _id: reqId,
    farmerId: farmer._id,
    bookingNumber: 'WRK-UNIFIED-001',
    workTitle: 'Planting Work',
    bookingType: 'HOURLY',
    bookingMode: 'INDIVIDUAL',
    status: 'confirmed',
    paymentMethod: 'online',
    paymentStatus: 'success',
    amountPaid: 500,
    financialSnapshot: { totalPayable: 500 },
    refundAmount: 0,
    finalBookingIds: [bookingId],
    location: { city: 'Satna', districtName: 'Satna' },
    createdAt: new Date(),
    updatedAt: new Date()
  });
  await Booking.collection.insertOne({
    _id: bookingId,
    bookingNumber: 'WRK-UNIFIED-001',
    userId: farmer._id,
    workerId: worker._id,
    workerRequestId: reqId,
    providerType: 'WORKER',
    serviceName: 'Planting Work',
    scheduledDate: new Date(),
    status: BOOKING_STATUS.CONFIRMED,
    districtName: 'Satna',
    address: { district: 'Satna' },
    createdAt: new Date(),
    updatedAt: new Date()
  });
  await IndWorkerAssignment.collection.insertOne({
    _id: asgnId,
    parentRequestId: reqId,
    farmerId: farmer._id,
    workerId: worker._id,
    legacyBookingId: bookingId,
    bookingType: 'HOURLY',
    agreedRate: 450,
    grossAmount: 450,
    commissionRate: 10,
    commissionAmount: 45,
    netEarning: 405,
    assignmentStatus: 'CONFIRMED',
    completionStatus: 'PENDING',
    settlementStatus: 'PENDING',
    createdAt: new Date(),
    updatedAt: new Date()
  });

  await SupportTicket.create({
    ticketNumber: 'AGY-2026-99001',
    createdByUserId: farmer._id,
    createdByModel: 'User',
    createdByRole: 'USER',
    name: farmer.name,
    phone: farmer.phone,
    subject: 'Worker phone unreachable',
    category: 'WORKER',
    description: 'Not picking up phone',
    workerRequestId: reqId,
    bookingNumber: 'WRK-UNIFIED-001'
  });

  // Out-of-scope district admin gets 403
  const scopedOut = await call(adminBookingCtl.getBookingById, {
    params: { id: String(reqId) },
    user: { _id: oid(), role: 'admin', scopeType: 'DISTRICT', districtName: 'Bhopal' }
  });
  assert.equal(scopedOut.statusCode, 403);

  // Resolve via WorkerBookingRequest._id, IndWorkerAssignment._id, and bookingNumber
  for (const lookupId of [String(bookingId), String(reqId), String(asgnId), 'WRK-UNIFIED-001']) {
    const res = await call(adminBookingCtl.getBookingById, { params: { id: lookupId }, user: superAdmin() });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.workerId.name, 'Suresh Helper');
    assert.equal(res.body.data.workerId.phone, '9988776655');
    assert.equal(res.body.data.workerAssignments.length, 1);
    assert.equal(res.body.data.supportTickets.length, 1);
    assert.equal(res.body.data.capabilities.refundCap, 500);
    assert.equal(res.body.data.capabilities.canForceComplete, false);
  }

  // Open WorkerBookingRequest without a Booking yet resolves cleanly too
  const openReqId = oid();
  await WorkerBookingRequest.collection.insertOne({
    _id: openReqId,
    farmerId: farmer._id,
    bookingNumber: 'WRK-OPEN-002',
    workTitle: 'Harvesting',
    bookingType: 'DAILY',
    bookingMode: 'INDIVIDUAL',
    status: 'awaiting_farmer_confirmation',
    location: { city: 'Satna', districtName: 'Satna' },
    createdAt: new Date(),
    updatedAt: new Date()
  });
  const openRes = await call(adminBookingCtl.getBookingById, { params: { id: String(openReqId) }, user: superAdmin() });
  assert.equal(openRes.statusCode, 200);
  assert.equal(openRes.body.data.capabilities.isWorkerRequestOnly, true);
  assert.equal(openRes.body.data.bookingNumber, 'WRK-OPEN-002');
});

test('addBookingSupportNote, openBookingDispute, and resolveBookingIssue enforce permissions, refund caps, and clean audit logs', async () => {
  const farmer = await User.create({ name: 'Vendor Booking Farmer', phone: String(phoneSeq++), wallet: { balance: 0 } });
  const vendor = await Vendor.create({
    name: 'Ravi Vendor',
    businessName: 'Ravi Agro',
    phone: String(phoneSeq++),
    aadhar: { number: '987654321012', document: 'f2.jpg', backDocument: 'b2.jpg' }
  });

  const booking = await Booking.create({
    bookingNumber: 'BK-INTERVENE-001',
    userId: farmer._id,
    vendorId: vendor._id,
    providerType: 'VENDOR',
    serviceId: oid(),
    serviceName: 'Harvester',
    serviceCategory: 'Harvesting',
    scheduledDate: new Date(),
    status: BOOKING_STATUS.IN_PROGRESS,
    paymentMethod: 'online',
    paymentStatus: 'success',
    advancePaidAmount: 1000,
    finalAmount: 1000,
    refundedAmount: 0
  });
  await Transaction.create({
    userId: farmer._id,
    bookingId: booking._id,
    type: 'payment',
    amount: 1000,
    status: 'completed',
    paymentMethod: 'online',
    referenceId: 'pay_test_123',
    description: 'Advance paid'
  });

  // 1. Support agent logs a note
  const noteRes = await call(adminBookingCtl.addBookingSupportNote, {
    params: { id: String(booking._id) },
    body: { note: 'Called farmer and vendor; agreed on ₹300 partial refund' },
    user: agentAdmin()
  });
  assert.equal(noteRes.statusCode, 201);

  // 2. Support agent opens a dispute on behalf of FARMER (duplicates return 409)
  const openRes = await call(adminBookingCtl.openBookingDispute, {
    params: { id: String(booking._id) },
    body: { raisedByRole: 'FARMER', reason: 'Quality Issue', priority: 'HIGH', description: 'Harvester broke down mid-field' },
    user: agentAdmin()
  });
  assert.equal(openRes.statusCode, 201);
  const disputeId = openRes.body.data._id;

  const dupRes = await call(adminBookingCtl.openBookingDispute, {
    params: { id: String(booking._id) },
    body: { raisedByRole: 'FARMER', reason: 'Quality Issue', description: 'Duplicate call' },
    user: agentAdmin()
  });
  assert.equal(dupRes.statusCode, 409);

  // 3. Support agent without disputes.manage CANNOT resolve financially (403)
  const deniedResolve = await call(adminBookingCtl.resolveBookingIssue, {
    params: { id: String(booking._id) },
    body: { disputeId: String(disputeId), resolutionType: 'PARTIAL_SETTLEMENT', refundAmount: 300, resolutionNotes: 'Unauthorized attempt' },
    user: agentAdmin()
  });
  assert.equal(deniedResolve.statusCode, 403);

  // 4. Supervisor refund above cap (₹1200 > ₹1000) is rejected cleanly (400)
  const overCap = await call(adminBookingCtl.resolveBookingIssue, {
    params: { id: String(booking._id) },
    body: { disputeId: String(disputeId), resolutionType: 'PARTIAL_SETTLEMENT', refundAmount: 1200, resolutionNotes: 'Too much' },
    user: superAdmin()
  });
  assert.equal(overCap.statusCode, 400);

  // 5. Supervisor resolves with valid ₹300 partial refund
  const okResolve = await call(adminBookingCtl.resolveBookingIssue, {
    params: { id: String(booking._id) },
    body: { disputeId: String(disputeId), resolutionType: 'PARTIAL_SETTLEMENT', refundAmount: 300, resolutionNotes: 'Confirmed breakdown; ₹300 refunded' },
    user: superAdmin()
  });
  assert.equal(okResolve.statusCode, 200);

  const [refreshedBooking, refreshedFarmer, refreshedWallet, refreshedDispute] = await Promise.all([
    Booking.findById(booking._id).lean(),
    User.findById(farmer._id).lean(),
    Wallet.findOne({ userId: farmer._id, userModel: 'User' }).lean(),
    Dispute.findById(disputeId).lean()
  ]);
  assert.equal(refreshedBooking.refundedAmount, 300);
  assert.equal(refreshedFarmer.wallet.balance, 300);
  assert.equal(refreshedWallet.balance, 300);
  assert.equal(refreshedDispute.status, 'PARTIAL_SETTLEMENT');

  // 6. Direct booking intervention (without pre-existing open dispute):
  // If invalid (> remaining cap ₹700), leaves NO orphaned Dispute; if valid completion override, completes booking
  const badIntervention = await call(adminBookingCtl.resolveBookingIssue, {
    params: { id: String(booking._id) },
    body: { resolutionType: 'FULL_REFUND_TO_FARMER', refundAmount: 800, resolutionNotes: 'Should fail cap ₹700' },
    user: superAdmin()
  });
  assert.equal(badIntervention.statusCode, 400);
  const openAfterBad = await Dispute.countDocuments({ vendorBookingId: booking._id, status: 'OPEN' });
  assert.equal(openAfterBad, 0);

  const completeOverride = await call(adminBookingCtl.resolveBookingIssue, {
    params: { id: String(booking._id) },
    body: { resolutionType: 'ADMIN_COMPLETION_OVERRIDE', resolutionNotes: 'Confirmed work ended with farmer on call' },
    user: superAdmin()
  });
  assert.equal(completeOverride.statusCode, 200);
  const completedBooking = await Booking.findById(booking._id).lean();
  assert.equal(completedBooking.status, 'completed');
  assert.equal(completedBooking.adminOverride, true);

  // 7. getBookingById reflects note, disputes, moneyEvents ref, and audit logs
  const detailRes = await call(adminBookingCtl.getBookingById, { params: { id: String(booking._id) }, user: superAdmin() });
  assert.equal(detailRes.statusCode, 200);
  assert.equal(detailRes.body.data.disputes.length, 2);
  assert.equal(detailRes.body.data.capabilities.refundCap, 700);
  assert.ok(detailRes.body.data.moneyEvents.some((m) => m.referenceId === 'pay_test_123'));
  assert.ok(detailRes.body.data.adminAuditLogs.some((l) => l.action === 'ADMIN_SUPPORT_NOTE'));

  // 8. Invalid disputeId / assignmentId returns 400 (no CastError 500)
  const badDisputeId = await call(adminBookingCtl.resolveBookingIssue, {
    params: { id: String(booking._id) },
    body: { disputeId: 'not-an-oid', resolutionType: 'CUSTOM_RESOLUTION', resolutionNotes: 'Test' },
    user: superAdmin()
  });
  assert.equal(badDisputeId.statusCode, 400);

  // 9. # prefix search & cancelBooking directly on an open WorkerBookingRequest (no TDZ crash)
  const hashSearch = await call(adminBookingCtl.getAllBookings, {
    query: { search: '#BK-INTERVENE-001' },
    user: superAdmin()
  });
  assert.equal(hashSearch.statusCode, 200);
  assert.equal(hashSearch.body.data.length, 1);

  const openReqId = oid();
  await WorkerBookingRequest.collection.insertOne({
    _id: openReqId,
    farmerId: farmer._id,
    bookingNumber: 'WRK-CANCEL-TEST',
    requestType: 'independent_broadcast',
    workTitle: 'Weeding',
    bookingType: 'DAILY',
    bookingMode: 'INDIVIDUAL',
    status: 'awaiting_farmer_confirmation',
    location: { city: 'Satna', districtName: 'Satna' },
    createdAt: new Date(),
    updatedAt: new Date()
  });
  const cancelOpenReq = await call(adminBookingCtl.cancelBooking, {
    params: { id: String(openReqId) },
    body: { cancellationReason: 'Farmer requested cancel on phone' },
    user: superAdmin()
  });
  assert.equal(cancelOpenReq.statusCode, 200);
  const cancelledReq = await WorkerBookingRequest.findById(openReqId).lean();
  assert.equal(cancelledReq.status, 'cancelled');
});

test('completed & settled WORKER_BOOKING reports accurate capabilities, blocks invalid overrides/cancels, and allows post-completion refund', async () => {
  const farmer = await User.create({ name: 'Completed Worker Farmer', phone: String(phoneSeq++), wallet: { balance: 0 } });
  const worker = await Worker.create({
    name: 'Settled Worker',
    phone: String(phoneSeq++),
    workerType: 'WORKER',
    approvalStatus: 'approved',
    isActive: true
  });

  const reqId = oid();
  const bookingId = oid();
  const asgnId = oid();

  await WorkerBookingRequest.collection.insertOne({
    _id: reqId,
    farmerId: farmer._id,
    bookingNumber: 'WRK-DONE-900',
    workTitle: 'Sowing Work',
    bookingType: 'THEKA',
    bookingMode: 'INDIVIDUAL',
    status: 'completed',
    paymentMethod: 'online',
    paymentStatus: 'success',
    amountPaid: 500,
    financialSnapshot: { totalPayable: 500 },
    refundAmount: 0,
    finalBookingIds: [bookingId],
    location: { city: 'Satna', districtName: 'Satna' },
    createdAt: new Date(),
    updatedAt: new Date()
  });
  await Booking.collection.insertOne({
    _id: bookingId,
    bookingNumber: 'WRK-DONE-900',
    userId: farmer._id,
    workerId: worker._id,
    workerRequestId: reqId,
    providerType: 'WORKER',
    serviceName: 'Sowing Work',
    scheduledDate: new Date(),
    status: BOOKING_STATUS.COMPLETED,
    districtName: 'Satna',
    address: { district: 'Satna' },
    createdAt: new Date(),
    updatedAt: new Date()
  });
  await IndWorkerAssignment.collection.insertOne({
    _id: asgnId,
    parentRequestId: reqId,
    farmerId: farmer._id,
    workerId: worker._id,
    legacyBookingId: bookingId,
    bookingType: 'THEKA',
    agreedRate: 450,
    grossAmount: 450,
    commissionRate: 10,
    commissionAmount: 45,
    netEarning: 405,
    assignmentStatus: 'CONFIRMED',
    visitOtpStatus: 'VERIFIED',
    workStatus: 'SUBMITTED',
    completionStatus: 'OTP_VERIFIED',
    settlementStatus: 'SETTLED',
    createdAt: new Date(),
    updatedAt: new Date()
  });

  const detail = await call(adminBookingCtl.getBookingById, { params: { id: String(bookingId) }, user: superAdmin() });
  assert.equal(detail.statusCode, 200);
  const caps = detail.body.data.capabilities;
  assert.equal(caps.isCompleted, true);
  assert.equal(caps.isTerminal, true);
  assert.equal(caps.canForceComplete, false);
  assert.equal(caps.canCancelViaDispute, false);
  assert.equal(caps.isUnstartedWorkerBooking, false);
  assert.equal(caps.hasOpenWorkerAssignment, false);
  assert.equal(caps.refundCap, 500);

  // Completion override & cancel via dispute are rejected cleanly on a completed booking
  const overrideRes = await call(adminBookingCtl.resolveBookingIssue, {
    params: { id: String(bookingId) },
    body: { resolutionType: 'ADMIN_COMPLETION_OVERRIDE', resolutionNotes: 'Invalid override attempt' },
    user: superAdmin()
  });
  assert.equal(overrideRes.statusCode, 400);

  const cancelRes = await call(adminBookingCtl.resolveBookingIssue, {
    params: { id: String(bookingId) },
    body: { resolutionType: 'BOOKING_CANCELLED_BY_ADMIN', resolutionNotes: 'Invalid cancel attempt' },
    user: superAdmin()
  });
  assert.equal(cancelRes.statusCode, 400);
  assert.equal((await WorkerBookingRequest.findById(reqId).lean()).status, 'completed');

  // Post-completion partial refund succeeds cleanly and credits farmer wallet without hitting End-OTP 409
  const refundRes = await call(adminBookingCtl.resolveBookingIssue, {
    params: { id: String(bookingId) },
    body: { resolutionType: 'PARTIAL_SETTLEMENT', refundAmount: 200, resolutionNotes: 'Post-completion quality refund' },
    user: superAdmin()
  });
  assert.equal(refundRes.statusCode, 200, JSON.stringify(refundRes.body));

  const [updatedReq, updatedFarmer, updatedWallet] = await Promise.all([
    WorkerBookingRequest.findById(reqId).lean(),
    User.findById(farmer._id).lean(),
    Wallet.findOne({ userId: farmer._id, userModel: 'User' }).lean()
  ]);
  assert.equal(updatedReq.status, 'completed');
  assert.equal(updatedReq.refundAmount, 200);
  assert.equal(updatedFarmer.wallet.balance, 200);
  assert.equal(updatedWallet.balance, 200);
});
