'use strict';
// A database still holding the first version's plain unique index blocks a vendor's second review; the start-up step repairs it.
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const FarmerReview = require('../models/FarmerReview');
const Booking = require('../models/Booking');
const reviews = require('../services/farmerReviewService');

let mongod;
test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await mongoose.connection.collection('farmerreviews').createIndex({ parentRequestId: 1, reviewerId: 1 }, { unique: true });
  await FarmerReview.init().catch(() => {}); // as on a live server: the existing index is not changed
});
test.after(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });

test('vendor review: blocked on the second booking by the old index, works after the fix', async () => {
  const vendorId = new mongoose.Types.ObjectId();
  const book = async () => {
    const _id = new mongoose.Types.ObjectId();
    await Booking.collection.insertOne({ _id, vendorId, userId: new mongoose.Types.ObjectId(), status: 'completed', bookingNumber: String(_id) });
    return _id;
  };
  const [first, second] = [await book(), await book()];
  await reviews.createForVendor({ bookingId: first, vendorId, rating: 5 });

  // what the screenshot shows: the app is told it may review, then the save says "already reviewed"
  assert.equal((await reviews.vendorStateFor({ bookingId: second, vendorId })).canReview, true);
  await assert.rejects(reviews.createForVendor({ bookingId: second, vendorId, rating: 4 }), /already reviewed/);

  await FarmerReview.fixLegacyRequestIndex();
  await FarmerReview.fixLegacyRequestIndex(); // runs on every start
  const index = (await FarmerReview.collection.indexes()).find((i) => i.name === 'parentRequestId_1_reviewerId_1');
  assert.ok(index.unique && index.partialFilterExpression);

  await reviews.createForVendor({ bookingId: second, vendorId, rating: 4 });
  await assert.rejects(reviews.createForVendor({ bookingId: second, vendorId, rating: 4 }), /already reviewed/);
});
