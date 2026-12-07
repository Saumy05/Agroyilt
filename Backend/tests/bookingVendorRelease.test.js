'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Booking = require('../models/Booking');
const Vendor = require('../models/Vendor');
const { releaseVendorIfIdle } = require('../services/bookingSettlementService');
const { _cancelBookingForDispute, _handleCompletionOverride } = require('../controllers/commonControllers/disputeController');

let mongod;
let seq = 9800000000;
test.before(async () => { mongod = await MongoMemoryServer.create(); await mongoose.connect(mongod.getUri()); });
test.after(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });

const vendor = async (availability) => {
  const r = await Vendor.collection.insertOne({ name: 'V', phone: String(seq++), isActive: true, availability, wallet: {} });
  return r.insertedId;
};
const booking = (vendorId, status) => Booking.collection.insertOne({
  bookingNumber: `BV${seq++}`, userId: new mongoose.Types.ObjectId(), vendorId, status, serviceName: 'Tractor',
  serviceCategory: 'Machinery', scheduledDate: new Date(), paymentStatus: 'pending', serviceId: new mongoose.Types.ObjectId()
}).then((r) => r.insertedId);

test('a vendor who went OFFLINE during a job stays offline when the job ends', async () => {
  const v = await vendor('OFFLINE');
  await releaseVendorIfIdle(v, null);
  assert.equal((await Vendor.findById(v)).availability, 'OFFLINE');
  const busy = await vendor('ON_JOB');
  await releaseVendorIfIdle(busy, null);
  assert.equal((await Vendor.findById(busy)).availability, 'AVAILABLE');
});

test('a dispute that cancels a vendor job frees the vendor and cancels once', async () => {
  const v = await vendor('ON_JOB');
  const b = await booking(v, 'in_progress');
  const dispute = { _id: new mongoose.Types.ObjectId(), bookingDomain: 'VENDOR_BOOKING', vendorBookingId: b };
  await _cancelBookingForDispute(dispute, null, 'Admin', 'bad job');
  assert.equal((await Booking.findById(b)).status, 'cancelled');
  assert.equal((await Vendor.findById(v)).availability, 'AVAILABLE');
  await assert.rejects(() => _cancelBookingForDispute(dispute, null, 'Admin', 'again'), /Cannot cancel booking/);
});

test('a dispute that completes a vendor job frees the vendor', async () => {
  const v = await vendor('ON_JOB');
  const b = await booking(v, 'visited');
  await _handleCompletionOverride({ _id: new mongoose.Types.ObjectId(), bookingDomain: 'VENDOR_BOOKING', vendorBookingId: b }, null, 'Admin');
  assert.equal((await Booking.findById(b)).status, 'completed');
  assert.equal((await Vendor.findById(v)).availability, 'AVAILABLE');
});
