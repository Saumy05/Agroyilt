'use strict';

// Structured 3-criteria reviews: Vendor -> Farmer, Farmer -> Worker, and Farmer -> Vendor (plus legacy fallback).
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Settings = require('../models/Settings');
const User = require('../models/User');
const Worker = require('../models/Worker');
const Vendor = require('../models/Vendor');
const Booking = require('../models/Booking');
const Review = require('../models/Review');
const FarmerReview = require('../models/FarmerReview');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
require('../models/Service');

const farmerReviewService = require('../services/farmerReviewService');
const userBookingController = require('../controllers/bookingControllers/userBookingController');
const vendorBookingController = require('../controllers/bookingControllers/vendorBookingController');
const adminReviewController = require('../controllers/adminControllers/adminReviewController');
const trackingController = require('../controllers/bookingControllers/trackingController');

let mongod;
let farmer;
let otherFarmer;
let vendor;
let otherVendor;
let worker;
let seq = 1;

const nextBookingNumber = () => `BK-REV-${String(seq++).padStart(4, '0')}`;

const callController = async (fn, req) => {
  const out = { code: 200, body: null };
  await fn(req, {
    status(code) { out.code = code; return this; },
    json(body) { out.body = body; return this; }
  });
  return out;
};

const createVendorBooking = ({ userId = farmer._id, vendorId = vendor._id, status = 'completed' } = {}) =>
  Booking.create({
    bookingNumber: nextBookingNumber(),
    userId,
    vendorId,
    serviceId: new mongoose.Types.ObjectId(),
    serviceName: 'Tractor Rental',
    serviceCategory: 'Tractors',
    scheduledDate: new Date(),
    status,
    providerType: 'VENDOR'
  });

const createWorkerBooking = ({ userId = farmer._id, workerId = worker._id, status = 'completed' } = {}) =>
  Booking.create({
    bookingNumber: nextBookingNumber(),
    userId,
    workerId,
    scheduledDate: new Date(),
    status,
    providerType: 'WORKER'
  });

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());

  await Settings.create({ type: 'global', workerReviewFarmerEnabled: true });

  farmer = await User.create({ name: 'Ramesh Kisan', phone: '9800000001', role: 'user' });
  otherFarmer = await User.create({ name: 'Suresh Kisan', phone: '9800000002', role: 'user' });
  vendor = await Vendor.create({
    name: 'Mahesh Vendor',
    phone: '9800000003',
    businessName: 'Mahesh Agro Machinery',
    aadhar: { number: '123456789012', document: 'front1.jpg', backDocument: 'back1.jpg' }
  });
  otherVendor = await Vendor.create({
    name: 'Dinesh Vendor',
    phone: '9800000004',
    businessName: 'Dinesh Rentals',
    aadhar: { number: '123456789013', document: 'front2.jpg', backDocument: 'back2.jpg' }
  });
  worker = await Worker.create({
    name: 'Karan Worker',
    phone: '9800000005',
    workerType: 'WORKER',
    approvalStatus: 'approved',
    isActive: true
  });
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

test('Vendor -> Farmer: requires ownership + completed booking, stores 3 criteria, blocks duplicate per booking, allows separate bookings, and surfaces lowRatedFarmers + moderation', async () => {
  const pendingBooking = await createVendorBooking({ status: 'in_progress' });
  const pendingState = await farmerReviewService.vendorStateFor({ bookingId: pendingBooking._id, vendorId: vendor._id });
  assert.equal(pendingState.canReview, false);

  await assert.rejects(
    farmerReviewService.createForVendor({
      bookingId: pendingBooking._id,
      vendorId: vendor._id,
      payment: 5,
      behaviour: 5,
      workAsDescribed: 5
    }),
    /completed/i
  );

  const completedBooking1 = await createVendorBooking({ status: 'completed' });
  await assert.rejects(
    farmerReviewService.createForVendor({
      bookingId: completedBooking1._id,
      vendorId: otherVendor._id,
      payment: 5,
      behaviour: 5,
      workAsDescribed: 5
    }),
    /not found|booked/i
  );

  await assert.rejects(
    farmerReviewService.createForVendor({
      bookingId: completedBooking1._id,
      vendorId: vendor._id,
      payment: 6,
      behaviour: 4,
      workAsDescribed: 4
    }),
    /1 to 5/i
  );

  const created1 = await farmerReviewService.createForVendor({
    bookingId: completedBooking1._id,
    vendorId: vendor._id,
    payment: 2,
    behaviour: 2,
    workAsDescribed: 2,
    comment: 'Site had unexpected stones and delayed cash'
  });

  assert.equal(created1.reviewerModel, 'Vendor');
  assert.equal(created1.rating, 2);
  assert.equal(created1.payment, 2);
  assert.equal(created1.behaviour, 2);
  assert.equal(created1.workAsDescribed, 2);

  const afterState1 = await farmerReviewService.vendorStateFor({ bookingId: completedBooking1._id, vendorId: vendor._id });
  assert.equal(afterState1.canReview, false);
  assert.equal(String(afterState1.review._id), String(created1._id));

  await assert.rejects(
    farmerReviewService.createForVendor({
      bookingId: completedBooking1._id,
      vendorId: vendor._id,
      payment: 5,
      behaviour: 5,
      workAsDescribed: 5
    }),
    /Already reviewed/i
  );

  // Separate completed bookings for the same vendor must NOT collide on parentRequestId: null unique index
  const completedBooking2 = await createVendorBooking({ userId: otherFarmer._id, status: 'completed' });
  const created2 = await farmerReviewService.createForVendor({
    bookingId: completedBooking2._id,
    vendorId: vendor._id,
    payment: 5,
    behaviour: 4,
    workAsDescribed: 5,
    comment: 'Smooth experience'
  });
  assert.equal(created2.rating, 4.7);

  // Add 2 more low vendor reviews for `farmer` (3 total active low reviews triggers lowRatedFarmers flag)
  const completedBooking3 = await createVendorBooking({ userId: farmer._id, vendorId: otherVendor._id, status: 'completed' });
  const created3 = await farmerReviewService.createForVendor({
    bookingId: completedBooking3._id,
    vendorId: otherVendor._id,
    payment: 1,
    behaviour: 2,
    workAsDescribed: 2,
    comment: 'Payment refused initially'
  });
  const completedBooking4 = await createVendorBooking({ userId: farmer._id, vendorId: vendor._id, status: 'completed' });
  await farmerReviewService.createForVendor({
    bookingId: completedBooking4._id,
    vendorId: vendor._id,
    payment: 2,
    behaviour: 2,
    workAsDescribed: 1,
    comment: 'Field not prepared'
  });

  const adminData = await farmerReviewService.adminList({ limit: 20 });
  assert.ok(adminData.reviews.some((r) => String(r._id) === String(created1._id) && r.reviewerId?.businessName === 'Mahesh Agro Machinery'));
  assert.ok(adminData.lowRatedFarmers.some((f) => String(f._id) === String(farmer._id)));

  // Hiding one low-rated review drops `farmer` below the 3-review threshold
  await farmerReviewService.setStatus(created3._id, 'hidden');
  const stored = await FarmerReview.findById(created3._id).lean();
  assert.equal(stored.status, 'hidden');

  const adminAfterHide = await farmerReviewService.adminList({ limit: 20 });
  assert.equal(adminAfterHide.lowRatedFarmers.some((f) => String(f._id) === String(farmer._id)), false);
});

test('Farmer -> Worker: validates 3 criteria, computes average rating, updates Booking + Review + Worker, and surfaces reviewScores in getUserRatings', async () => {
  const booking = await createWorkerBooking({ status: 'completed' });

  // Invalid / missing criterion must return 400
  const badRes = await callController(userBookingController.addReview, {
    user: { id: farmer._id },
    params: { id: booking._id.toString() },
    body: {
      scores: { punctuality: 5, workQuality: 0, behaviour: 4 },
      review: 'Missing star range'
    }
  });
  assert.equal(badRes.code, 400);

  const okRes = await callController(userBookingController.addReview, {
    user: { id: farmer._id },
    params: { id: booking._id.toString() },
    body: {
      scores: { punctuality: 5, workQuality: 4, behaviour: 4 },
      review: 'Arrived right on time and worked steadily'
    }
  });
  assert.equal(okRes.code, 200);
  assert.equal(okRes.body.success, true);

  const expectedAvg = 4.3; // Math.round((13 / 3) * 10) / 10
  const updatedBooking = await Booking.findById(booking._id).lean();
  assert.equal(updatedBooking.rating, expectedAvg);
  assert.deepEqual(updatedBooking.reviewScores, { punctuality: 5, workQuality: 4, behaviour: 4 });

  const createdReview = await Review.findOne({ bookingId: booking._id }).lean();
  assert.ok(createdReview);
  assert.equal(String(createdReview.workerId), String(worker._id));
  assert.equal(createdReview.rating, expectedAvg);
  assert.deepEqual(createdReview.scores, { punctuality: 5, workQuality: 4, behaviour: 4 });

  const updatedWorker = await Worker.findById(worker._id).lean();
  assert.equal(updatedWorker.rating, expectedAvg);
  assert.equal(updatedWorker.totalReviews, 1);

  const ratingsRes = await callController(userBookingController.getUserRatings, {
    user: { id: farmer._id, _id: farmer._id, userId: farmer._id },
    query: {}
  });
  assert.equal(ratingsRes.code, 200);
  const ratingsList = ratingsRes.body.data?.ratings || ratingsRes.body.data || [];
  const foundItem = ratingsList.find((r) => String(r._id) === String(booking._id));
  assert.ok(foundItem);
  assert.deepEqual(foundItem.reviewScores, { punctuality: 5, workQuality: 4, behaviour: 4 });
});

test('Farmer -> Vendor: validates 3 vendor criteria, updates Booking + Review + Vendor, and preserves legacy single-star reviews', async () => {
  const vendorBooking1 = await createVendorBooking({ status: 'completed' });

  // Worker criterion key instead of equipmentQuality should be rejected for vendor bookings
  const wrongKeyRes = await callController(userBookingController.addReview, {
    user: { id: farmer._id },
    params: { id: vendorBooking1._id.toString() },
    body: {
      scores: { punctuality: 5, workQuality: 4, behaviour: 5 }
    }
  });
  assert.equal(wrongKeyRes.code, 400);

  const okRes = await callController(userBookingController.addReview, {
    user: { id: farmer._id },
    params: { id: vendorBooking1._id.toString() },
    body: {
      scores: { punctuality: 5, equipmentQuality: 5, behaviour: 4 },
      review: 'Clean tractor and honest billing'
    }
  });
  assert.equal(okRes.code, 200);

  const updatedBooking1 = await Booking.findById(vendorBooking1._id).lean();
  assert.equal(updatedBooking1.rating, 4.7);
  assert.deepEqual(updatedBooking1.reviewScores, { punctuality: 5, equipmentQuality: 5, behaviour: 4 });

  const review1 = await Review.findOne({ bookingId: vendorBooking1._id }).lean();
  assert.equal(review1.rating, 4.7);
  assert.deepEqual(review1.scores, { punctuality: 5, equipmentQuality: 5, behaviour: 4 });

  // Legacy single-star payload without scores must still succeed
  const vendorBooking2 = await createVendorBooking({ status: 'completed' });
  const legacyRes = await callController(userBookingController.addReview, {
    user: { id: farmer._id },
    params: { id: vendorBooking2._id.toString() },
    body: {
      rating: 4,
      review: 'Good overall'
    }
  });
  assert.equal(legacyRes.code, 200);

  const updatedBooking2 = await Booking.findById(vendorBooking2._id).lean();
  assert.equal(updatedBooking2.rating, 4);
  assert.equal(updatedBooking2.reviewScores, null);

  const updatedVendor = await Vendor.findById(vendor._id).lean();
  assert.equal(updatedVendor.totalReviews, 2);
  // Average of 4.7 and 4 => 4.35
  assert.equal(updatedVendor.rating, 4.35);
});

test('Admin review filters: decimal rating range, entityType, search, and excluding deleted reviews', async () => {
  // Rating=4 must include 4.3 (worker) and 4.7 + 4.0 (vendor) created in previous tests
  const fourStarRes = await callController(adminReviewController.getAllReviews, {
    query: { rating: '4', limit: '20' }
  });
  assert.equal(fourStarRes.code, 200);
  assert.equal(fourStarRes.body.data.length, 3);

  const workerOnlyRes = await callController(adminReviewController.getAllReviews, {
    query: { entityType: 'worker', limit: '20' }
  });
  assert.equal(workerOnlyRes.code, 200);
  assert.ok(workerOnlyRes.body.data.length >= 1);
  assert.ok(workerOnlyRes.body.data.every((r) => Boolean(r.workerId)));

  const vendorSearchRes = await callController(adminReviewController.getAllReviews, {
    query: { entityType: 'vendor', search: 'Mahesh', limit: '20' }
  });
  assert.equal(vendorSearchRes.code, 200);
  assert.equal(vendorSearchRes.body.data.length, 2);

  // Soft-deleting one review hides it from default list and stats
  const toDelete = vendorSearchRes.body.data[0];
  const delRes = await callController(adminReviewController.updateReviewStatus, {
    params: { id: toDelete._id.toString() },
    body: { status: 'deleted' }
  });
  assert.equal(delRes.code, 200);

  const afterDelRes = await callController(adminReviewController.getAllReviews, {
    query: { limit: '20' }
  });
  assert.equal(afterDelRes.body.data.some((r) => String(r._id) === String(toDelete._id)), false);

  const statsRes = await callController(adminReviewController.getReviewStats, { query: {} });
  assert.equal(statsRes.code, 200);
  assert.equal(statsRes.body.stats.totalReviews, 2);
  assert.equal(statsRes.body.stats.star4, 2);

  // Pagination across Provider Reviews and Farmer Reviews
  const provPage1 = await callController(adminReviewController.getAllReviews, { query: { page: '1', limit: '1' } });
  const provPage2 = await callController(adminReviewController.getAllReviews, { query: { page: '2', limit: '1' } });
  assert.equal(provPage1.body.data.length, 1);
  assert.equal(provPage2.body.data.length, 1);
  assert.equal(provPage1.body.pagination.total, 2);
  assert.equal(provPage1.body.pagination.pages, 2);
  assert.notEqual(String(provPage1.body.data[0]._id), String(provPage2.body.data[0]._id));

  const farmerPage1 = await farmerReviewService.adminList({ page: 1, limit: 2, reviewerType: 'vendor' });
  const farmerPage2 = await farmerReviewService.adminList({ page: 2, limit: 2, reviewerType: 'vendor' });
  assert.equal(farmerPage1.reviews.length, 2);
  assert.equal(farmerPage2.reviews.length, 2);
  assert.equal(farmerPage1.pagination.total, 4);
  assert.equal(farmerPage1.pagination.pages, 2);

  const farmerSearch = await farmerReviewService.adminList({ search: 'Mahesh', reviewerType: 'vendor' });
  assert.ok(farmerSearch.reviews.length >= 2);

  // Invalid ObjectId returns 404 instead of 500 CastError
  const invalidAdminUpdate = await callController(adminReviewController.updateReviewStatus, {
    params: { id: 'not-an-id' },
    body: { status: 'hidden' }
  });
  assert.equal(invalidAdminUpdate.code, 404);
});

test('Vendor getVendorRatings counts decimal 4.x averages under star4 and returns reviewScores', async () => {
  const vendorRatingsRes = await callController(vendorBookingController.getVendorRatings, {
    user: { id: vendor._id.toString() },
    query: { page: '1', limit: '10' }
  });
  assert.equal(vendorRatingsRes.code, 200);
  assert.equal(vendorRatingsRes.body.stats.totalReviews, 2);
  assert.equal(vendorRatingsRes.body.stats.star4, 2);
  assert.ok(vendorRatingsRes.body.data.some((b) => b.reviewScores?.equipmentQuality === 5));
});

test('Multi-worker tracking returns server isReviewed state per worker across devices', async () => {
  const worker2 = await Worker.create({
    name: 'Raju Helper',
    phone: '9800000009',
    workerType: 'WORKER',
    approvalStatus: 'approved',
    isActive: true
  });

  const parentReq = await WorkerBookingRequest.create({
    farmerId: farmer._id,
    workTitle: 'Harvesting Team',
    workCategory: 'Harvesting',
    scheduledDate: new Date(),
    status: 'completed'
  });

  const b1 = await createWorkerBooking({ userId: farmer._id, workerId: worker._id, status: 'completed' });
  const b2 = await createWorkerBooking({ userId: farmer._id, workerId: worker2._id, status: 'completed' });

  await IndWorkerAssignment.create({
    parentRequestId: parentReq._id,
    farmerId: farmer._id,
    workerId: worker._id,
    agreedRate: 500,
    grossAmount: 500,
    commissionRate: 10,
    commissionAmount: 50,
    netEarning: 450,
    completionStatus: 'OTP_VERIFIED',
    legacyBookingId: b1._id
  });
  await IndWorkerAssignment.create({
    parentRequestId: parentReq._id,
    farmerId: farmer._id,
    workerId: worker2._id,
    agreedRate: 500,
    grossAmount: 500,
    commissionRate: 10,
    commissionAmount: 50,
    netEarning: 450,
    completionStatus: 'OTP_VERIFIED',
    legacyBookingId: b2._id
  });

  // Before rating: both workers show isReviewed: false
  const beforeTrack = await callController(trackingController.getTrackingSnapshot, {
    params: { id: parentReq._id.toString() },
    user: { _id: farmer._id, id: farmer._id.toString(), role: 'USER' }
  });
  assert.equal(beforeTrack.code, 200);
  assert.equal(beforeTrack.body.data.workers.length, 2);
  assert.ok(beforeTrack.body.data.workers.every((w) => w.isReviewed === false));

  // Rate worker 1 via 3-criteria addReview, leave worker 2 unrated
  const rateOne = await callController(userBookingController.addReview, {
    user: { id: farmer._id },
    params: { id: b1._id.toString() },
    body: { scores: { punctuality: 5, workQuality: 5, behaviour: 4 }, review: 'Fast work' }
  });
  assert.equal(rateOne.code, 200);

  // Reject malformed array scores cleanly
  const badArray = await callController(userBookingController.addReview, {
    user: { id: farmer._id },
    params: { id: b2._id.toString() },
    body: { scores: [5, 5, 5] }
  });
  assert.equal(badArray.code, 400);

  // Legacy worker booking whose providerType defaulted to VENDOR still accepts worker criteria
  const legacyDefaultWorkerBooking = await Booking.create({
    bookingNumber: 'WRK-LEGACY-001',
    userId: farmer._id,
    workerId: worker2._id,
    scheduledDate: new Date(),
    status: 'completed'
  });
  const legacyWorkerRes = await callController(userBookingController.addReview, {
    user: { id: farmer._id },
    params: { id: legacyDefaultWorkerBooking._id.toString() },
    body: { scores: { punctuality: 4, workQuality: 5, behaviour: 4 } }
  });
  assert.equal(legacyWorkerRes.code, 200);
  assert.equal(legacyWorkerRes.body.data.reviewScores.workQuality, 5);

  // Tracking reflects server isReviewed status: true for worker 1, false for worker 2
  const afterTrack = await callController(trackingController.getTrackingSnapshot, {
    params: { id: parentReq._id.toString() },
    user: { _id: farmer._id, id: farmer._id.toString(), role: 'USER' }
  });
  assert.equal(afterTrack.code, 200);
  const w1 = afterTrack.body.data.workers.find((w) => String(w.bookingId) === String(b1._id));
  const w2 = afterTrack.body.data.workers.find((w) => String(w.bookingId) === String(b2._id));
  assert.equal(w1.isReviewed, true);
  assert.equal(w2.isReviewed, false);
});

test('Quick-tap single-star + tags flow works for Farmer -> Vendor, Worker -> Farmer, and Vendor -> Farmer', async () => {
  // 1. Farmer -> Vendor with 2 stars + concern tags
  const vb = await createVendorBooking({ userId: otherFarmer._id, vendorId: vendor._id, status: 'completed' });
  const badTagsRes = await callController(userBookingController.addReview, {
    user: { id: otherFarmer._id },
    params: { id: vb._id.toString() },
    body: { rating: 2, tags: 'not-an-array' }
  });
  assert.equal(badTagsRes.code, 400);

  const vendorQuickRes = await callController(userBookingController.addReview, {
    user: { id: otherFarmer._id },
    params: { id: vb._id.toString() },
    body: {
      rating: 2,
      tags: ['late_arrival', 'asked_extra_cash', 'late_arrival'],
      review: 'Arrived 2 hours late'
    }
  });
  assert.equal(vendorQuickRes.code, 200);
  assert.equal(vendorQuickRes.body.data.rating, 2);
  assert.deepEqual(vendorQuickRes.body.data.reviewTags, ['late_arrival', 'asked_extra_cash']);

  const savedVendorReview = await Review.findOne({ bookingId: vb._id }).lean();
  assert.deepEqual(savedVendorReview.tags, ['late_arrival', 'asked_extra_cash']);

  // Surfacing in getUserRatings + admin search by tag
  const userRatings = await callController(userBookingController.getUserRatings, {
    user: { _id: otherFarmer._id, id: otherFarmer._id.toString() },
    query: { page: '1', limit: '10' }
  });
  assert.equal(userRatings.code, 200);
  const vbItem = userRatings.body.data.find((d) => String(d.bookingId) === String(vb._id));
  assert.deepEqual(vbItem.reviewTags, ['late_arrival', 'asked_extra_cash']);

  const adminTagSearch = await callController(adminReviewController.getAllReviews, {
    query: { search: 'asked_extra_cash' }
  });
  assert.equal(adminTagSearch.code, 200);
  assert.ok(adminTagSearch.body.data.some((r) => String(r.bookingId?._id || r.bookingId) === String(vb._id)));

  // 2. Vendor -> Farmer with single rating + tags (no 3-criteria fields)
  await assert.rejects(
    farmerReviewService.createForVendor({
      bookingId: vb._id,
      vendorId: vendor._id,
      rating: 6,
      tags: ['paid_on_time']
    }),
    /1 to 5/i
  );

  const vfCreated = await farmerReviewService.createForVendor({
    bookingId: vb._id,
    vendorId: vendor._id,
    rating: 5,
    tags: ['paid_on_time', 'polite_behaviour'],
    comment: 'Smooth experience'
  });
  assert.equal(vfCreated.rating, 5);
  assert.equal(vfCreated.payment, null);
  assert.deepEqual(vfCreated.tags, ['paid_on_time', 'polite_behaviour']);

  // 3. Worker -> Farmer with single rating + tags
  const workerJobId = new mongoose.Types.ObjectId();
  await IndWorkerAssignment.collection.insertOne({
    _id: workerJobId,
    workerId: worker._id,
    farmerId: otherFarmer._id,
    parentRequestId: new mongoose.Types.ObjectId(),
    completionStatus: 'OTP_VERIFIED',
    assignmentStatus: 'COMPLETED',
    teamLeaderId: null
  });
  const wfCreated = await farmerReviewService.create({
    assignmentId: workerJobId,
    callerId: worker._id,
    rating: 3,
    tags: ['long_wait', 'work_mismatch']
  });
  assert.equal(wfCreated.rating, 3);
  assert.deepEqual(wfCreated.tags, ['long_wait', 'work_mismatch']);

  const wfState = await farmerReviewService.stateFor({ assignmentId: workerJobId, callerId: worker._id });
  assert.equal(wfState.canReview, false);
  assert.deepEqual(wfState.review.tags, ['long_wait', 'work_mismatch']);

  const adminFarmerTagSearch = await farmerReviewService.adminList({ search: 'work_mismatch' });
  assert.ok(adminFarmerTagSearch.reviews.some((r) => String(r._id) === String(wfCreated._id)));
});
