'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../models/User');
const Worker = require('../models/Worker');
const Team = require('../models/Team');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const WorkerGroupRequest = require('../models/WorkerGroupRequest');
const gb = require('../controllers/workerControllers/groupBookingController');
const fwr = require('../controllers/workerControllers/farmerWorkerRequestController');

let mongod;
const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return { out, status(c) { out.statusCode = c; return this; }, json(b) { out.body = b; return this; } };
};
const tomorrow = () => new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const seedTeam = async () => {
  const farmer = await User.create({ name: 'Farmer T', phone: '9000001001' });
  const tl = await Worker.create({ name: 'TL', phone: '9100001001', workerType: 'TEAM_LEADER', status: 'ONLINE', approvalStatus: 'approved', isActive: true, skills: ['Harvesting'] });
  const team = await Team.create({ leaderId: tl._id, name: 'Team T', status: 'ACTIVE', memberCount: 1 });
  tl.teamId = team._id; await tl.save();
  const member = await Worker.create({ name: 'Member', phone: '9100001002', workerType: 'WORKER', teamId: team._id, status: 'ONLINE', approvalStatus: 'approved', isActive: true, skills: ['Harvesting'] });
  return { farmer, tl, member };
};

test('THEKA booking dispatched by a Team Leader: members are invited at a fixed contract rate, not per hour', async () => {
  const { farmer, tl, member } = await seedTeam();
  const br = await WorkerBookingRequest.create({
    farmerId: farmer._id, bookingType: 'THEKA', bookingMode: 'TEAM_LEADER', teamLeaderId: tl._id, status: 'pending',
    workCategory: 'Harvesting', workTitle: 'Harvest 2 acres', requiredWorkers: 1, scheduledDate: tomorrow(),
    startTime: '09:00', endTime: '18:00', farmerOfferedRate: 3000, minRate: 3000, maxRate: 3000, rateUnit: 'theka'
  });

  const res = makeRes();
  await gb.dispatchToMembers({ user: { _id: tl._id }, params: { id: String(br._id) }, body: {} }, res);
  assert.ok(res.out.statusCode < 300, JSON.stringify(res.out.body));
  const saved = await WorkerBookingRequest.findById(br._id).lean();
  const inv = saved.memberInvitations.find(i => String(i.workerId) === String(member._id));
  assert.equal(inv.rateUnit, 'theka');

  // an invite stored as 'hourly' before this fix is still shown as theka
  await WorkerBookingRequest.updateOne({ _id: br._id }, { $set: { 'memberInvitations.$[].rateUnit': 'hourly' } });
  const r2 = makeRes();
  await fwr.getMemberInvites({ user: { _id: member._id }, query: {} }, r2);
  assert.equal(r2.out.statusCode, 200, JSON.stringify(r2.out.body));
  const item = (r2.out.body.data || []).find(d => String(d.requestId) === String(br._id));
  assert.ok(item, 'the member sees the invite');
  assert.equal(item.rateUnit, 'theka');
  assert.equal(item.job.duration, 'Fixed task (no time limit)');
});

test('Direct team request: THEKA is refused (not silently booked as HOURLY)', async () => {
  const { farmer, tl } = await seedTeam().catch(async () => {
    // a second seed reuses unique phones: make fresh ones
    const f = await User.create({ name: 'Farmer U', phone: '9000001009' });
    const t = await Worker.findOne({ workerType: 'TEAM_LEADER' });
    return { farmer: f, tl: t };
  });
  const before = await WorkerGroupRequest.countDocuments({});
  const res = makeRes();
  await gb.createGroupRequest({ user: { _id: farmer._id }, body: {
    teamLeaderId: String(tl._id), scheduledDate: tomorrow(), startTime: '09:00', endTime: '18:00',
    requiredWorkers: 2, farmerOfferedRatePerWorker: 3000, bookingType: 'THEKA', workCategory: 'Harvesting'
  } }, res);
  assert.equal(res.out.statusCode, 400);
  assert.match(res.out.body.message, /Theka/);
  assert.equal(await WorkerGroupRequest.countDocuments({}), before);
});

test('Direct team request without a bookingType (what the app sends) is not blocked by the Theka rule', async () => {
  const tl = await Worker.findOne({ workerType: 'TEAM_LEADER' });
  const farmer = await User.findOne({});
  const res = makeRes();
  await gb.createGroupRequest({ user: { _id: farmer._id }, body: {
    teamLeaderId: String(tl._id), scheduledDate: tomorrow(), startTime: '09:00', endTime: '13:00',
    requiredWorkers: 1, farmerOfferedRatePerWorker: 200, workCategory: 'Harvesting'
  } }, res);
  assert.doesNotMatch(String(res.out.body?.message || ''), /Theka/);
});
