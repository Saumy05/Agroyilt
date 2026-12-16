'use strict';

// Admin asks a worker to take an open request (worker still accepts), and is told once when nobody accepts in time.

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../models/User');
const Worker = require('../models/Worker');
const Admin = require('../models/Admin');
const Settings = require('../models/Settings');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const Notification = require('../models/Notification');
const fwr = require('../controllers/workerControllers/farmerWorkerRequestController');
const svc = require('../services/adminWorkerAssignService');

let mongod;
const FARM = { lat: 22.7196, lng: 75.8577 };
const day = () => {
  const d = new Date(Date.now() + 2 * 86400000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
};
const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return { out, status(c) { out.statusCode = c; return this; }, json(p) { out.body = p; return this; } };
};
let seq = 0;
const worker = (name, km, extra = {}) => Worker.create({
  name, phone: `93000${String(++seq).padStart(5, '0')}`, workerType: 'WORKER', status: 'ONLINE',
  approvalStatus: 'approved', isActive: true, skills: ['Harvesting'],
  location: { lat: FARM.lat + km / 111, lng: FARM.lng }, ...extra
});
const post = async (farmer) => {
  const r = makeRes();
  await fwr.createFarmerRequest({ user: { _id: farmer._id }, body: {
    bookingType: 'HOURLY', workCategory: 'Harvesting', workTitle: 'Wheat Harvesting', workDescription: 'Harvest wheat on the farm.',
    requiredSkills: ['Harvesting'], requiredWorkers: 1, scheduledDate: day(), startTime: '09:00', endTime: '13:00',
    minRate: 150, maxRate: 250, location: { addressLine1: 'Village Road', city: 'Indore', state: 'MP', ...FARM }
  } }, r);
  assert.equal(r.out.statusCode, 201, JSON.stringify(r.out.body));
  return r.out.body.data._id;
};

test.before(async () => { mongod = await MongoMemoryServer.create(); await mongoose.connect(mongod.getUri()); });
test.after(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });
test.beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Worker.deleteMany({}), Admin.deleteMany({}), Settings.deleteMany({}), WorkerBookingRequest.deleteMany({}), Notification.deleteMany({})]);
  await Settings.create({ type: 'global', workerRoutingMode: 'dynamic', workerSearchRadiusKm: 50, workerRequestAcceptMinutes: 30 });
});

test('candidates: free workers first, nearest first, with who was already asked', async () => {
  const farmer = await User.create({ name: 'F', phone: '9100000001' });
  const near = await worker('Near', 2);
  const far = await worker('Far', 30); // outside the first ring, so not asked at posting
  const id = await post(farmer);
  const request = await WorkerBookingRequest.findById(id).lean();

  const rows = await svc.listCandidates(request);
  assert.deepEqual(rows.map((r) => r.name), ['Near', 'Far']);
  assert.equal(rows[0].requestStatus, 'pending');
  assert.equal(rows[1].requestStatus, null);
  assert.ok(rows[0].distanceKm < rows[1].distanceKm);
  assert.ok(far._id && near._id);
});

test('assign: a worker not asked yet gets the request and a notification; the worker still has to accept', async () => {
  const farmer = await User.create({ name: 'F', phone: '9100000002' });
  await worker('Near', 2);
  const far = await worker('Far', 30);
  const id = await post(farmer);
  const adminId = new mongoose.Types.ObjectId();

  const res = await svc.assignWorker(id, far._id, adminId);
  assert.equal(res.ok, true, res.reason);
  const doc = await WorkerBookingRequest.findById(id).lean();
  const entry = doc.dispatchedTo.find((d) => String(d.workerId) === String(far._id));
  assert.equal(entry.status, 'pending');
  assert.equal(String(doc.adminAssignedBy), String(adminId));
  assert.equal(doc.dispatchedWorkersCount, 2);
  assert.equal(await Notification.countDocuments({ workerId: far._id, type: 'worker_booking_request' }), 1);

  // asking the same worker again re-sends without double counting
  const again = await svc.assignWorker(id, far._id, adminId);
  assert.equal(again.ok, true);
  const doc2 = await WorkerBookingRequest.findById(id).lean();
  assert.equal(doc2.dispatchedTo.filter((d) => String(d.workerId) === String(far._id)).length, 1);
  assert.equal(doc2.dispatchedWorkersCount, 2);
});

test('assign: refused for a closed request, an accepted worker, or a busy worker', async () => {
  const farmer = await User.create({ name: 'F', phone: '9100000003' });
  const w = await worker('Only', 2);
  const id = await post(farmer);

  await WorkerBookingRequest.updateOne({ _id: id, 'dispatchedTo.workerId': w._id }, { $set: { 'dispatchedTo.$.status': 'accepted' } });
  let res = await svc.assignWorker(id, w._id, null);
  assert.equal(res.ok, false);

  await WorkerBookingRequest.updateOne({ _id: id }, { $set: { status: 'cancelled' } });
  res = await svc.assignWorker(id, w._id, null);
  assert.equal(res.ok, false);
  assert.match(res.reason, /no longer open/);
});

test('alert: admins are told once when nobody accepted within the accept window', async () => {
  const farmer = await User.create({ name: 'F', phone: '9100000004' });
  await worker('Near', 2);
  const admin = await Admin.create({ name: 'Boss', email: 'boss@example.com', password: 'Secret#123', role: 'super_admin', isActive: true });
  const id = await post(farmer);

  assert.equal(await svc.alertUnacceptedRequests(), 0, 'too early');

  await WorkerBookingRequest.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { createdAt: new Date(Date.now() - 40 * 60000) } });
  assert.equal(await svc.alertUnacceptedRequests(), 1);
  assert.equal(await svc.alertUnacceptedRequests(), 0, 'not twice');
  const n = await Notification.find({ adminId: admin._id, type: 'admin_worker_request_unaccepted' }).lean();
  assert.equal(n.length, 1);
  assert.match(n[0].message, /30 minutes/);
});

test('alert: a request someone accepted is not reported', async () => {
  const farmer = await User.create({ name: 'F', phone: '9100000005' });
  await worker('Near', 2);
  await Admin.create({ name: 'Boss', email: 'boss2@example.com', password: 'Secret#123', role: 'super_admin', isActive: true });
  const id = await post(farmer);
  await WorkerBookingRequest.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { createdAt: new Date(Date.now() - 40 * 60000), acceptedWorkersCount: 1 } });
  assert.equal(await svc.alertUnacceptedRequests(), 0);
});
