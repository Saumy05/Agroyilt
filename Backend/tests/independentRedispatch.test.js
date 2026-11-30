'use strict';

// An open request is not closed by one worker's "no": it is sent to more workers, then kept open
// (the scheduler keeps looking) until it expires. A direct hire still ends when the chosen worker declines.

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../models/User');
const Worker = require('../models/Worker');
const Settings = require('../models/Settings');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const Notification = require('../models/Notification');
const fwr = require('../controllers/workerControllers/farmerWorkerRequestController');

let mongod;
const FARM = { lat: 22.7196, lng: 75.8577 };

const futureSchedule = () => {
  const d = new Date(Date.now() + 2 * 86400000);
  return {
    scheduledDate: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`,
    startTime: '09:00',
    endTime: '13:00'
  };
};

const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return { out, status(c) { out.statusCode = c; return this; }, json(p) { out.body = p; return this; } };
};

const payload = (o = {}) => ({
  bookingType: 'HOURLY', workCategory: 'Harvesting', workTitle: 'Wheat Harvesting',
  workDescription: 'Need a farm worker for harvesting wheat.', requiredSkills: ['Harvesting'],
  requiredWorkers: 1, ...futureSchedule(), minRate: 150, maxRate: 250,
  location: { addressLine1: 'Village Road', city: 'Indore', state: 'MP', ...FARM }, ...o
});

let phoneSeq = 0;
// km north of the farm (1° latitude ≈ 111 km)
const worker = (name, km) => Worker.create({
  name, phone: `92000${String(++phoneSeq).padStart(5, '0')}`, workerType: 'WORKER',
  status: 'ONLINE', approvalStatus: 'approved', isActive: true, skills: ['Harvesting'],
  location: { lat: FARM.lat + km / 111, lng: FARM.lng }
});

const post = async (farmer, o) => {
  const r = makeRes();
  await fwr.createFarmerRequest({ user: { _id: farmer._id }, body: payload(o) }, r);
  assert.equal(r.out.statusCode, 201, JSON.stringify(r.out.body));
  return r.out.body.data._id;
};
const decline = async (w, id) => {
  const r = makeRes();
  await fwr.workerRespondToFarmerRequest({ user: { _id: w._id }, params: { id }, body: { action: 'reject' } }, r);
  assert.equal(r.out.statusCode, 200, JSON.stringify(r.out.body));
};
const asked = (doc) => doc.dispatchedTo.map(d => String(d.workerId));

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});
test.beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Worker.deleteMany({}), Settings.deleteMany({}), WorkerBookingRequest.deleteMany({}), Notification.deleteMany({})]);
  await Settings.create({ type: 'global', workerRoutingMode: 'dynamic', workerSearchRadiusKm: 50 });
});

test('the only worker asked declines: the request goes to farther workers instead of "No Workers Available"', async () => {
  const farmer = await User.create({ name: 'Farmer A', phone: '9000001001' });
  const near = await worker('Near', 2);
  const far = await worker('Far', 20); // 15 km+ ring: normally asked only after 20 min

  const id = await post(farmer);
  let doc = await WorkerBookingRequest.findById(id).lean();
  assert.deepEqual(asked(doc), [String(near._id)]);
  assert.ok(doc.nextDispatchAt, 'the next look is saved on the request');

  await decline(near, id);
  doc = await WorkerBookingRequest.findById(id).lean();
  assert.equal(doc.status, 'pending');
  assert.deepEqual(new Set(asked(doc)), new Set([String(near._id), String(far._id)]));

  // the last one declines too: still open and searching; declines are not notified to the farmer
  const before = await Notification.countDocuments({ userId: farmer._id });
  await decline(far, id);
  doc = await WorkerBookingRequest.findById(id).lean();
  assert.equal(doc.status, 'matching');
  assert.equal(await Notification.countDocuments({ userId: farmer._id }), before, 'no notification for declines');

  // at the close time: one "No workers available" message, request closed
  const { expireWorkerBookingRequest } = require('../services/workerBookingExpiryService');
  await expireWorkerBookingRequest(await WorkerBookingRequest.findById(id), 'search closed');
  doc = await WorkerBookingRequest.findById(id).lean();
  assert.equal(doc.status, 'expired');
  await new Promise(r => setTimeout(r, 50)); // the notification is written without blocking
  const closing = await Notification.find({ userId: farmer._id, type: 'worker_request_expired' }).lean();
  assert.equal(closing.length, 1);
  assert.match(closing[0].title, /No workers available/);
});

test('search close time: admin cut-off before the job, optional longest search, never below the minimum wait', async () => {
  const farmer = await User.create({ name: 'Farmer T', phone: '9000001010' });
  await worker('W', 1);
  const jobStart = (o) => {
    const d = new Date(Date.now() + 2 * 86400000);
    const ist = new Date(d.getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
    return new Date(`${ist}T${o.startTime}:00+05:30`);
  };

  // default: close 3 hours before the job
  const sched = futureSchedule();
  let id = await post(farmer, sched);
  let doc = await WorkerBookingRequest.findById(id).lean();
  assert.equal(new Date(doc.expiresAt).getTime(), jobStart(sched).getTime() - 180 * 60000);

  // admin: close 60 min before, and never search longer than 12 hours
  await Settings.updateOne({ type: 'global' }, { $set: { workerSearchCloseMinutesBeforeJob: 60, workerMaxSearchHours: 12 } });
  await WorkerBookingRequest.updateMany({}, { $set: { status: 'cancelled' } });
  id = await post(farmer, { ...sched, startTime: '14:00', endTime: '16:00' });
  doc = await WorkerBookingRequest.findById(id).lean();
  const twelveH = Date.now() + 12 * 3600000;
  assert.ok(Math.abs(new Date(doc.expiresAt).getTime() - twelveH) < 60000, 'capped at 12 hours');

  // without the cap: 60 minutes before the job
  await Settings.updateOne({ type: 'global' }, { $set: { workerMaxSearchHours: 0 } });
  await WorkerBookingRequest.updateMany({}, { $set: { status: 'cancelled' } });
  const s2 = { ...sched, startTime: '15:00', endTime: '17:00' };
  id = await post(farmer, s2);
  doc = await WorkerBookingRequest.findById(id).lean();
  assert.equal(new Date(doc.expiresAt).getTime(), jobStart(s2).getTime() - 60 * 60000);
});

test('a worker who comes online later is asked by the scheduler; nobody is asked twice', async () => {
  const farmer = await User.create({ name: 'Farmer B', phone: '9000001002' });
  const first = await worker('First', 1);
  const id = await post(farmer);
  await decline(first, id);
  let doc = await WorkerBookingRequest.findById(id).lean();
  assert.equal(doc.status, 'matching');

  const late = await worker('Late', 3);
  await WorkerBookingRequest.updateOne({ _id: id }, { $set: { nextDispatchAt: new Date(Date.now() - 1000) } });
  await fwr.processIndependentRedispatches();
  doc = await WorkerBookingRequest.findById(id).lean();
  assert.equal(doc.status, 'pending');
  assert.deepEqual(asked(doc), [String(first._id), String(late._id)]);
  assert.ok(new Date(doc.nextDispatchAt) > new Date(), 'the next look is rescheduled');

  // running again (or two at once) never asks the same worker twice
  await Promise.all([fwr.redispatchIndependent(id, { widen: true }), fwr.redispatchIndependent(id, { widen: true })]);
  doc = await WorkerBookingRequest.findById(id).lean();
  assert.equal(doc.dispatchedTo.length, 2);
});

test('farther rings open with time even without any decline (scheduler, survives restarts)', async () => {
  const farmer = await User.create({ name: 'Farmer C', phone: '9000001003' });
  const near = await worker('Near', 2);
  const far = await worker('Far', 25);
  const id = await post(farmer);
  let doc = await WorkerBookingRequest.findById(id).lean();
  assert.deepEqual(asked(doc), [String(near._id)]);

  // before 20 min: the far ring is not opened yet
  await WorkerBookingRequest.updateOne({ _id: id }, { $set: { nextDispatchAt: new Date(Date.now() - 1000) } });
  await fwr.processIndependentRedispatches();
  doc = await WorkerBookingRequest.findById(id).lean();
  assert.deepEqual(asked(doc), [String(near._id)]);

  // 21 min after posting: it is
  await WorkerBookingRequest.collection.updateOne(
    { _id: doc._id },
    { $set: { createdAt: new Date(Date.now() - 21 * 60000), nextDispatchAt: new Date(Date.now() - 1000), expiresAt: new Date(Date.now() + 9 * 60000) } }
  );
  await fwr.processIndependentRedispatches();
  doc = await WorkerBookingRequest.findById(id).lean();
  assert.deepEqual(new Set(asked(doc)), new Set([String(near._id), String(far._id)]));
});

test('2 workers needed, 1 accepted and the other declined: more workers are asked before settling for 1', async () => {
  const farmer = await User.create({ name: 'Farmer D', phone: '9000001004' });
  const a = await worker('A', 1);
  const b = await worker('B', 2);
  const id = await post(farmer, { requiredWorkers: 2 });
  const ok = makeRes();
  await fwr.workerRespondToFarmerRequest({ user: { _id: a._id }, params: { id }, body: { action: 'accept', offeredRate: 200 } }, ok);
  assert.equal(ok.out.statusCode, 200);

  const c = await worker('C', 20);
  await decline(b, id);
  let doc = await WorkerBookingRequest.findById(id).lean();
  assert.equal(doc.status, 'pending');
  assert.ok(asked(doc).includes(String(c._id)));

  // C declines too and nobody else is free: the farmer books the one who accepted
  await decline(c, id);
  doc = await WorkerBookingRequest.findById(id).lean();
  assert.equal(doc.status, 'awaiting_farmer_confirmation');
});

test('direct hire: the chosen worker declining still ends the request (it is not sent to others)', async () => {
  const farmer = await User.create({ name: 'Farmer E', phone: '9000001005' });
  const chosen = await worker('Chosen', 1);
  await worker('Other', 2);
  const id = await post(farmer, { targetedWorkerId: String(chosen._id) });
  await decline(chosen, id);
  const doc = await WorkerBookingRequest.findById(id).lean();
  assert.equal(doc.status, 'rejected');
  assert.deepEqual(asked(doc), [String(chosen._id)]);
});
