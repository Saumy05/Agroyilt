'use strict';

/**
 * 2+ worker requests always go to Team Leaders first (no admin threshold), a team request that becomes an
 * independent one says why (farmer + admin), and the leaders who already had the team round are kept out of the
 * independent round (so a leader cannot accept only himself and leave the farmer at 1 of 3).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../models/User');
const Worker = require('../models/Worker');
const Team = require('../models/Team');
const Settings = require('../models/Settings');
const WBR = require('../models/WorkerBookingRequest');
const fwr = require('../controllers/workerControllers/farmerWorkerRequestController');

let mongod;
const res = () => { const o = { statusCode: 200, body: null }; return { o, status(c) { o.statusCode = c; return this; }, json(p) { o.body = p; return this; } }; };
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const payload = (o = {}) => ({
  bookingType: 'DAILY', workCategory: 'Sowing', workTitle: 'Sowing', workDescription: 'sowing work for the field',
  requiredSkills: ['Sowing'], requiredWorkers: 3, numberOfDays: 1, startDate: day(2), endDate: day(2),
  minDailyRate: 1, maxDailyRate: 1, dailyWorkHours: 9,
  location: { addressLine1: 'Village', city: 'Satna', state: 'MP', lat: 22.72, lng: 75.86 }, ...o
});

test.before(async () => { mongod = await MongoMemoryServer.create(); await mongoose.connect(mongod.getUri()); });
test.after(async () => { await mongoose.disconnect(); await mongod.stop(); });

async function setup({ memberStatus = 'ONLINE', settings = {} } = {}) {
  await Promise.all([User, Worker, Team, Settings, WBR].map((M) => M.deleteMany({})));
  await Settings.create({ type: 'global', teamLeaderPriorityMinutes: 5, workerSearchRadiusKm: 50, ...settings });
  const farmer = await User.create({ name: 'F', phone: '9000000001' });
  const tl = await Worker.create({ name: 'Leader', phone: '9100000001', workerType: 'TEAM_LEADER', status: 'ONLINE', approvalStatus: 'approved', isActive: true, skills: ['Sowing'], location: { lat: 22.72, lng: 75.86 } });
  const team = await Team.create({ leaderId: tl._id, name: 'T', status: 'ACTIVE', memberCount: 2 });
  tl.teamId = team._id; await tl.save();
  for (let i = 0; i < 2; i++) {
    await Worker.create({ name: `M${i}`, phone: `910000011${i}`, workerType: 'WORKER', teamId: team._id, status: memberStatus, approvalStatus: 'approved', isActive: true, skills: ['Sowing'] });
  }
  return { farmer, tl };
}
const create = async (farmer, o) => { const r = res(); await fwr.createFarmerRequest({ user: { _id: farmer._id }, body: payload(o) }, r); return r.o; };

test('the old admin threshold no longer sends a 3-worker request to individual workers', async () => {
  const { farmer } = await setup({ settings: { workerRoutingMode: 'threshold', maxIndependentWorkerRequest: 10 } });
  const o = await create(farmer);
  assert.equal(o.statusCode, 201);
  assert.equal(o.body.data.bookingMode, 'TEAM_LEADER');
});

test('no ready team: the request says why, in plain words for the farmer and in detail for the admin', async () => {
  const { farmer } = await setup({ memberStatus: 'OFFLINE' });
  const o = await create(farmer);
  const doc = await WBR.findById(o.body.data._id).lean();
  assert.equal(doc.bookingMode, 'INDEPENDENT_WORKERS');
  assert.equal(doc.fallbackInfo.reason, 'no_eligible_team_leaders');
  assert.equal(doc.fallbackInfo.farmerNote, 'No team was ready for all the workers you asked for, so your request was sent to individual workers.');
  assert.match(doc.fallbackInfo.adminNote, /Leader team too small: 1 ready of 3 needed \(2 member\(s\) offline\)/);

  // the admin note (other leaders' names and states) never reaches the farmer
  const full = await WBR.findById(o.body.data._id);
  assert.equal(full.toObject().fallbackInfo.adminNote, undefined);
  assert.equal(JSON.parse(JSON.stringify(full)).fallbackInfo.adminNote, undefined);
  assert.match(full.fallbackInfo.adminNote, /team too small/); // still readable by admin code on the document
});

test('leader too slow: after the window the leaders who had the team round are kept out of the independent round', async () => {
  const { farmer, tl } = await setup();
  const o = await create(farmer);
  const id = o.body.data._id;
  assert.equal(o.body.data.bookingMode, 'TEAM_LEADER');

  await WBR.updateOne({ _id: id }, { $set: { teamLeaderFallbackAt: new Date(Date.now() - 1000) } });
  await fwr.processTeamLeaderFallbacks();

  const doc = await WBR.findById(id).lean();
  assert.equal(doc.bookingMode, 'INDEPENDENT_WORKERS');
  assert.equal(doc.fallbackInfo.reason, 'priority_window_elapsed');
  assert.equal(doc.fallbackInfo.farmerNote, 'No team leader accepted in time, so your request was sent to individual workers.');
  assert.match(doc.fallbackInfo.adminNote, /5 minute/);
  assert.ok((doc.excludeWorkerIds || []).map(String).includes(String(tl._id)));
  assert.ok(!(doc.dispatchedTo || []).some((d) => String(d.workerId) === String(tl._id)));
});

test('the default priority window is 5 minutes', async () => {
  await Settings.deleteMany({});
  const s = await Settings.create({ type: 'global' });
  assert.equal(s.teamLeaderPriorityMinutes, 5);
});

test('leaders outside the area are not listed as reasons', async () => {
  const { farmer, tl } = await setup({ memberStatus: 'OFFLINE' });
  await Worker.updateOne({ _id: tl._id }, { $set: { location: { lat: 28.6, lng: 77.2 } } }); // far away (Delhi)
  const o = await create(farmer);
  const doc = await WBR.findById(o.body.data._id).lean();
  assert.equal(doc.fallbackInfo.adminNote, 'No Team Leader found in this area.');
});
