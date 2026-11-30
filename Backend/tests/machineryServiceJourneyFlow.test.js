'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Booking = require('../models/Booking');
const Vendor = require('../models/Vendor');
const User = require('../models/User');
const Notification = require('../models/Notification');
const Settings = require('../models/Settings');
const VendorEquipment = require('../models/VendorEquipment');
const Category = require('../models/Category');
const vendorBookingController = require('../controllers/bookingControllers/vendorBookingController');
const trackingController = require('../controllers/bookingControllers/trackingController');

const oid = () => new mongoose.Types.ObjectId();

const makeRes = () => {
  const out = { statusCode: null, body: null };
  return {
    out,
    status(code) { out.statusCode = code; return this; },
    json(payload) { out.body = payload; return this; }
  };
};

const chainOf = (doc) => {
  const q = {
    select() { return q; },
    populate() { return q; },
    lean() { return Promise.resolve(doc); },
    then(resolve, reject) { return Promise.resolve(doc).then(resolve, reject); }
  };
  return q;
};

const makeMockIo = () => {
  const emitted = [];
  return {
    emitted,
    to(room) {
      return {
        emit(event, payload) {
          emitted.push({ room, event, payload });
        }
      };
    }
  };
};

test('startSelfJob blocks rental bookings and transitions service bookings to journey_started with single visitOtp', async () => {
  const vendorId = oid();
  const userId = oid();
  const rentalId = oid();
  const serviceId = oid();

  const origFindOne = Booking.findOne;
  const origFindOneAndUpdate = Booking.findOneAndUpdate;
  const origUpdateOne = Booking.updateOne;
  const origVendorUpdate = Vendor.findByIdAndUpdate;
  const origNotifCreate = Notification.create;
  const origNotifFindOne = Notification.findOne;
  const origUserFind = User.findById;

  Vendor.findByIdAndUpdate = async () => ({});
  Notification.create = async (doc) => ({ _id: oid(), ...doc });
  Notification.findOne = () => chainOf(null);
  User.findById = () => chainOf({ _id: userId, fcmTokens: [], fcmTokenMobile: [] });
  Booking.updateOne = async () => ({ modifiedCount: 1 });

  try {
    // 1. Rental booking must be rejected
    Booking.findOne = () => chainOf({
      _id: rentalId,
      vendorId,
      userId,
      status: 'confirmed',
      fulfillmentMode: 'rental',
      categoryId: { fulfillmentMode: 'rental', requiresDriver: false },
      equipmentId: { listingType: 'rental' }
    });
    const rentalIo = makeMockIo();
    const rentalRes = makeRes();
    await vendorBookingController.startSelfJob(
      { params: { id: rentalId }, user: { id: String(vendorId) }, app: { get: () => rentalIo } },
      rentalRes
    );
    assert.equal(rentalRes.out.statusCode, 400);
    assert.match(rentalRes.out.body.message, /Rental bookings use Pickup Handover OTP/i);

    // 2. Service booking (even with category.requiresDriver=false) transitions to journey_started
    Booking.findOne = () => chainOf({
      _id: serviceId,
      vendorId,
      userId,
      status: 'confirmed',
      fulfillmentMode: 'service',
      rental_type: 'hourly',
      serviceName: 'Farmtrac 45HP Tractor',
      categoryId: { fulfillmentMode: 'service', requiresDriver: false },
      equipmentId: { listingType: 'service' },
      assignedAt: null
    });

    let updatedDoc = null;
    Booking.findOneAndUpdate = (_q, update) => {
      updatedDoc = {
        _id: serviceId,
        vendorId,
        userId,
        bookingNumber: 'BK-SVC-1',
        serviceName: 'Farmtrac 45HP Tractor',
        ...update.$set
      };
      return chainOf(updatedDoc);
    };

    const svcIo = makeMockIo();
    const svcRes = makeRes();
    await vendorBookingController.startSelfJob(
      { params: { id: serviceId }, user: { id: String(vendorId) }, app: { get: () => svcIo } },
      svcRes
    );

    assert.equal(svcRes.out.statusCode, 200);
    assert.equal(updatedDoc.status, 'journey_started');
    assert.equal(updatedDoc.driver_start_otp, null);
    assert.match(String(updatedDoc.visitOtp), /^\d{4}$/);
    // Vendor response masks visitOtp
    assert.equal(svcRes.out.body.data.visitOtp, '••••');

    const userEvt = svcIo.emitted.find(e => e.room === `user_${userId}` && e.event === 'booking_updated');
    assert.ok(userEvt);
    assert.equal(userEvt.payload.visitOtp, updatedDoc.visitOtp);

    // Shared booking_* room must NOT leak OTP to vendor
    const sharedEvt = svcIo.emitted.find(e => e.room === `booking_${serviceId}` && e.event === 'worker_journey_started');
    assert.ok(sharedEvt);
    assert.equal(sharedEvt.payload.visitOtp, undefined);
  } finally {
    Booking.findOne = origFindOne;
    Booking.findOneAndUpdate = origFindOneAndUpdate;
    Booking.updateOne = origUpdateOne;
    Vendor.findByIdAndUpdate = origVendorUpdate;
    Notification.create = origNotifCreate;
    Notification.findOne = origNotifFindOne;
    User.findById = origUserFind;
  }
});

test('vendorReachedLocation sets arrivedAt, notifies farmer with visitOtp, and emits worker_arrived without OTP', async () => {
  const vendorId = oid();
  const userId = oid();
  const bookingId = oid();

  const origFindOne = Booking.findOne;
  const origNotifCreate = Notification.create;
  const origNotifFindOne = Notification.findOne;
  const origUserFind = User.findById;

  Notification.create = async (doc) => ({ _id: oid(), ...doc });
  Notification.findOne = () => chainOf(null);
  User.findById = () => chainOf({ _id: userId, fcmTokens: [], fcmTokenMobile: [] });

  let saved = false;
  const bookingDoc = {
    _id: bookingId,
    vendorId,
    userId,
    status: 'journey_started',
    serviceName: 'Tractor Service',
    visitOtp: '4829',
    arrivedAt: null,
    save: async () => { saved = true; return bookingDoc; }
  };
  Booking.findOne = () => chainOf(bookingDoc);

  try {
    const io = makeMockIo();
    const res = makeRes();
    await vendorBookingController.vendorReachedLocation(
      { params: { id: bookingId }, user: { id: String(vendorId) }, app: { get: () => io } },
      res
    );

    assert.equal(res.out.statusCode, 200);
    assert.equal(saved, true);
    assert.ok(bookingDoc.arrivedAt instanceof Date);
    assert.equal(bookingDoc.status, 'journey_started'); // stays until OTP verified

    const userEvt = io.emitted.find(e => e.room === `user_${userId}` && e.event === 'booking_updated');
    assert.ok(userEvt);
    assert.equal(userEvt.payload.visitOtp, '4829');

    const sharedEvt = io.emitted.find(e => e.room === `booking_${bookingId}` && e.event === 'worker_arrived');
    assert.ok(sharedEvt);
    assert.equal(sharedEvt.payload.visitOtp, undefined);
  } finally {
    Booking.findOne = origFindOne;
    Notification.create = origNotifCreate;
    Notification.findOne = origNotifFindOne;
    User.findById = origUserFind;
  }
});

test('startTrip enforces journey_started/visited for service bookings and starts work + timer with single visitOtp while keeping rental handover working', async () => {
  const vendorId = oid();
  const userId = oid();
  const svcId = oid();
  const rentalId = oid();

  const origFindOne = Booking.findOne;
  const origFindById = Booking.findById;
  const origFindByIdAndUpdate = Booking.findByIdAndUpdate;
  const origFindOneAndUpdate = Booking.findOneAndUpdate;
  const origVendorUpdate = Vendor.findByIdAndUpdate;
  const origNotifCreate = Notification.create;
  const origNotifFindOne = Notification.findOne;
  const origUserFind = User.findById;
  const origSettingsFindOne = Settings.findOne;
  const origEquipFindById = VendorEquipment.findById;
  const origCategoryFindById = Category.findById;

  Vendor.findByIdAndUpdate = async () => ({});
  Notification.create = async (doc) => ({ _id: oid(), ...doc });
  Notification.findOne = () => chainOf(null);
  User.findById = () => chainOf({ _id: userId, fcmTokens: [], fcmTokenMobile: [] });
  Settings.findOne = () => chainOf({ agriAdminBaseCharge: 0 });
  Category.findById = () => chainOf({ _id: oid(), agriAdminBaseCharge: 0, fulfillmentMode: 'service', requiresDriver: false, trackingType: 'timestamp' });
  VendorEquipment.findById = () => chainOf({ listingType: 'service', pricing: { hourly: { isEnabled: true, price: 600 } } });
  Booking.findByIdAndUpdate = async () => ({ otpAttempts: { visit: 0, start: 0 } });

  try {
    // 1. Confirmed service booking (even with requiresDriver=false) must NOT start before journey
    Booking.findOne = () => chainOf({
      _id: svcId,
      vendorId,
      userId,
      status: 'confirmed',
      fulfillmentMode: 'service',
      rental_type: 'hourly',
      categoryId: { fulfillmentMode: 'service', requiresDriver: false },
      equipmentId: { listingType: 'service' }
    });
    const blockedRes = makeRes();
    await vendorBookingController.startTrip(
      { params: { id: svcId }, body: { driver_start_otp: '1234' }, user: { id: String(vendorId) }, app: { get: () => makeMockIo() } },
      blockedRes
    );
    assert.equal(blockedRes.out.statusCode, 400);
    assert.match(blockedRes.out.body.message, /Start Journey/i);

    // 2. journey_started service booking verifies single visitOtp -> moves directly to in_progress & starts timer
    const svcDoc = {
      _id: svcId,
      vendorId,
      userId,
      bookingNumber: 'BK-SVC-2',
      serviceName: 'Tractor',
      status: 'journey_started',
      fulfillmentMode: 'service',
      rental_type: 'hourly',
      visitOtp: '7391',
      driver_start_otp: null,
      categoryId: { _id: oid(), fulfillmentMode: 'service', requiresDriver: false, trackingType: 'timestamp' },
      equipmentId: { listingType: 'service', pricing: { hourly: { isEnabled: true, price: 600 } } }
    };
    Booking.findOne = () => chainOf(svcDoc);
    Booking.findById = () => chainOf({ otpLockedUntil: null });

    let savedTimer = false;
    Booking.findOneAndUpdate = (_q, update) => {
      const claimed = {
        ...svcDoc,
        ...update.$set,
        serviceTimer: { status: 'NOT_STARTED', logs: [] },
        save: async () => { savedTimer = true; return claimed; }
      };
      return chainOf(claimed);
    };

    const svcIo = makeMockIo();
    const okSvcRes = makeRes();
    await vendorBookingController.startTrip(
      { params: { id: svcId }, body: { driver_start_otp: '7391' }, user: { id: String(vendorId) }, app: { get: () => svcIo } },
      okSvcRes
    );
    assert.equal(okSvcRes.out.statusCode, 200);
    assert.equal(okSvcRes.out.body.data.status, 'in_progress');
    assert.equal(okSvcRes.out.body.data.visitOtp, null);
    assert.equal(okSvcRes.out.body.data.driver_start_otp, null);
    assert.equal(savedTimer, true);
    assert.equal(okSvcRes.out.body.data.serviceTimer.status, 'RUNNING');

    // 3. Confirmed rental booking still works directly with driver_start_otp and does NOT start timer
    const rentalDoc = {
      _id: rentalId,
      vendorId,
      userId,
      bookingNumber: 'BK-RENT-1',
      serviceName: 'Farmtrac 45HP',
      status: 'confirmed',
      fulfillmentMode: 'rental',
      rental_type: 'hourly',
      driver_start_otp: '5512',
      categoryId: { fulfillmentMode: 'rental', requiresDriver: false },
      equipmentId: { listingType: 'rental' }
    };
    Booking.findOne = () => chainOf(rentalDoc);
    Booking.findOneAndUpdate = (_q, update) => chainOf({ ...rentalDoc, ...update.$set });

    const rentalRes = makeRes();
    await vendorBookingController.startTrip(
      { params: { id: rentalId }, body: { driver_start_otp: '5512' }, user: { id: String(vendorId) }, app: { get: () => makeMockIo() } },
      rentalRes
    );
    assert.equal(rentalRes.out.statusCode, 200);
    assert.equal(rentalRes.out.body.data.status, 'in_progress');
    assert.equal(rentalRes.out.body.data.serviceTimer, undefined);
  } finally {
    Booking.findOne = origFindOne;
    Booking.findById = origFindById;
    Booking.findByIdAndUpdate = origFindByIdAndUpdate;
    Booking.findOneAndUpdate = origFindOneAndUpdate;
    Vendor.findByIdAndUpdate = origVendorUpdate;
    Notification.create = origNotifCreate;
    Notification.findOne = origNotifFindOne;
    User.findById = origUserFind;
    Settings.findOne = origSettingsFindOne;
    VendorEquipment.findById = origEquipFindById;
    Category.findById = origCategoryFindById;
  }
});

test('getTrackingSnapshot surfaces vendor operator info, ARRIVED state via arrivedAt, and visitOtp for farmer', async () => {
  const userId = oid();
  const vendorId = oid();
  const bookingId = oid();

  const WorkerBookingRequest = require('../models/WorkerBookingRequest');
  const IndWorkerAssignment = require('../models/IndWorkerAssignment');
  const WorkerGroupRequest = require('../models/WorkerGroupRequest');

  const origWbrFindById = WorkerBookingRequest.findById;
  const origIwaFindById = IndWorkerAssignment.findById;
  const origWgrFindById = WorkerGroupRequest.findById;
  const origBookingFindById = Booking.findById;
  const origSettingsFindOne = Settings.findOne;

  WorkerBookingRequest.findById = () => chainOf(null);
  IndWorkerAssignment.findById = () => chainOf(null);
  WorkerGroupRequest.findById = () => chainOf(null);
  Settings.findOne = () => chainOf({ workerPlatformChargePercentage: 0 });

  Booking.findById = () => chainOf({
    _id: bookingId,
    bookingNumber: 'BK-TRK-1',
    userId: { _id: userId, name: 'Kisan', phone: '9999999999' },
    vendorId: { _id: vendorId, name: 'Om Tractor', businessName: 'Om Agro Services', phone: '6263254888', rating: 4.8 },
    workerId: null,
    status: 'journey_started',
    arrivedAt: new Date('2026-11-30T10:00:00Z'),
    visitOtp: '9182',
    serviceName: 'Tractor Ploughing',
    serviceCategory: 'Agriculture',
    address: { addressLine1: 'Village Road', city: 'Satna', lat: 24.5, lng: 80.8 }
  });

  try {
    const res = makeRes();
    await trackingController.getTrackingSnapshot(
      { params: { id: String(bookingId) }, user: { _id: userId, id: String(userId), role: 'USER' } },
      res
    );

    assert.equal(res.out.statusCode, null); // res.json defaults to 200
    const data = res.out.body.data;
    assert.equal(data.assignmentType, 'VENDOR_SERVICE');
    assert.equal(data.workers.length, 1);
    assert.equal(data.workers[0].workerName, 'Om Agro Services');
    assert.equal(data.workers[0].workerPhone, '6263254888');
    assert.equal(data.workers[0].journeyStatus, 'ARRIVED');
    assert.equal(data.workers[0].visitOtp, '9182');
  } finally {
    WorkerBookingRequest.findById = origWbrFindById;
    IndWorkerAssignment.findById = origIwaFindById;
    WorkerGroupRequest.findById = origWgrFindById;
    Booking.findById = origBookingFindById;
    Settings.findOne = origSettingsFindOne;
  }
});
