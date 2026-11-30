'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const IndWorkerExtension = require('../models/IndWorkerExtension');
const ext = require('../controllers/workerControllers/extensionController');

let mongod;
const oid = () => new mongoose.Types.ObjectId();
const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return { out, status(c) { out.statusCode = c; return this; }, json(b) { out.body = b; return this; } };
};

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const seedRequest = async (bookingType) => {
  const farmerId = oid(); const _id = oid();
  await WorkerBookingRequest.collection.insertOne({
    _id, farmerId, bookingType, status: 'in_progress', durationMinutes: bookingType === 'HOURLY' ? 120 : null,
    startTime: '09:00', endTime: '18:00', financialSnapshot: { platformChargeRate: 0, commissionRate: 10 }
  });
  return { farmerId, _id };
};

test('THEKA: an extension is refused with 400 and nothing is created', async () => {
  const { farmerId, _id } = await seedRequest('THEKA');
  const res = makeRes();
  await ext.createExtension({ user: { _id: farmerId }, params: { id: String(_id) }, body: { extensionMinutes: 60, selectedWorkerIds: [String(oid())] } }, res);
  assert.equal(res.out.statusCode, 400);
  assert.equal(res.out.body.message, 'Extensions are not applicable to Theka contract bookings.');
  assert.equal(await IndWorkerExtension.countDocuments({ parentRequestId: _id }), 0);
});

test('HOURLY: the Theka rule does not block it (goes on to the normal checks)', async () => {
  const { farmerId, _id } = await seedRequest('HOURLY');
  const res = makeRes();
  await ext.createExtension({ user: { _id: farmerId }, params: { id: String(_id) }, body: { extensionMinutes: 60, selectedWorkerIds: [String(oid())] } }, res);
  assert.notEqual(res.out.body?.message, 'Extensions are not applicable to Theka contract bookings.');
});
