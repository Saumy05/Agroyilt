'use strict';

// Area-based payment availability: booking location (IDs or text) overrides farmer profile area.
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const State = require('../models/State');
const District = require('../models/District');
const SubDistrict = require('../models/SubDistrict');
const Settings = require('../models/Settings');
const PaymentMethodRule = require('../models/PaymentMethodRule');
const User = require('../models/User');
const Worker = require('../models/Worker');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const WorkerGroupRequest = require('../models/WorkerGroupRequest');

const pm = require('../services/paymentMethodService');
const rulesCtl = require('../controllers/adminControllers/paymentRulesController');
const fwr = require('../controllers/workerControllers/farmerWorkerRequestController');
const gb = require('../controllers/workerControllers/groupBookingController');

let mongod;
let state; let distCashOn; let distCashOff; let subCashOff; let farmer; let worker;

const call = async (fn, req) => {
  const out = { code: 200, body: null };
  await fn(req, { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } });
  return out;
};

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());

  await Settings.create({ type: 'global', workerCashPaymentEnabled: true, paymentMethods: { worker: { online: true }, machinery: { cash: true, online: true } } });
  state = await State.create({ name: 'StateX' });
  distCashOn = await District.create({ name: 'AlphaDist', stateId: state._id, stateName: state.name });
  distCashOff = await District.create({ name: 'BetaDist', stateId: state._id, stateName: state.name });
  subCashOff = await SubDistrict.create({ name: 'BetaTown', districtId: distCashOff._id, districtName: distCashOff.name, stateId: state._id, stateName: state.name });

  await PaymentMethodRule.create({
    level: 'district', areaId: distCashOff._id,
    worker: { cash: false, online: true },
    machinery: { cash: false, online: true }
  });

  farmer = await User.create({
    name: 'Kisan', phone: '9900000001', role: 'user',
    stateId: state._id, stateName: state.name,
    districtId: distCashOn._id, districtName: distCashOn.name
  });
  worker = await Worker.create({
    name: 'Leader', phone: '9900000002', workerType: 'TEAM_LEADER', approvalStatus: 'approved', isActive: true
  });
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

test('checkMethod uses booking address (even text-only city/state) instead of farmer profile area', async () => {
  // Farmer profile is in AlphaDist (cash ON), booking is in BetaTown / StateX (district BetaDist has cash OFF)
  const blockedById = await pm.checkMethod({
    type: 'worker', method: 'cash', userId: farmer._id,
    address: { districtId: distCashOff._id, subDistrictId: subCashOff._id }
  });
  assert.equal(blockedById.ok, false);
  assert.deepEqual(blockedById.allowed, { cash: false, online: true });

  const blockedByText = await pm.checkMethod({
    type: 'worker', method: 'cash', userId: farmer._id,
    address: { city: 'BetaTown', state: 'StateX' }
  });
  assert.equal(blockedByText.ok, false);
  assert.deepEqual(blockedByText.allowed, { cash: false, online: true });

  const allowedOnline = await pm.checkMethod({
    type: 'worker', method: 'online', userId: farmer._id,
    address: { city: 'BetaTown', state: 'StateX' }
  });
  assert.equal(allowedOnline.ok, true);

  const allowedCashInAlpha = await pm.checkMethod({
    type: 'worker', method: 'cash', userId: farmer._id,
    address: { city: 'AlphaDist', state: 'StateX' }
  });
  assert.equal(allowedCashInAlpha.ok, true);
});

test('getMyAvailability evaluates query area params and falls back to profile when omitted', async () => {
  const byQueryText = await call(rulesCtl.getMyAvailability, {
    user: { _id: farmer._id },
    query: { city: 'BetaTown', state: 'StateX' }
  });
  assert.equal(byQueryText.code, 200);
  assert.deepEqual(byQueryText.body.worker, { cash: false, online: true });
  assert.deepEqual(byQueryText.body.machinery, { cash: false, online: true });

  const byProfile = await call(rulesCtl.getMyAvailability, {
    user: { _id: farmer._id },
    query: {}
  });
  assert.equal(byProfile.code, 200);
  assert.deepEqual(byProfile.body.worker, { cash: true, online: true });
});

test('confirmWorkerBookingCash blocks cash when disabled in the booking location', async () => {
  const reqDoc = await WorkerBookingRequest.create({
    farmerId: farmer._id,
    bookingType: 'HOURLY',
    workTitle: 'Weeding',
    workDescription: 'Farm weeding',
    requiredWorkers: 1,
    scheduledDate: new Date(Date.now() + 86400000),
    startTime: '09:00',
    endTime: '13:00',
    minRate: 100,
    maxRate: 100,
    status: 'awaiting_farmer_confirmation',
    selectedWorkerIds: [worker._id],
    location: { city: 'BetaTown', state: 'StateX', districtId: distCashOff._id, subDistrictId: subCashOff._id, stateId: state._id },
    expiresAt: new Date(Date.now() + 3600000)
  });

  const res = await call(fwr.confirmWorkerBookingCash, { user: { _id: farmer._id }, params: { id: reqDoc._id } });
  assert.equal(res.code, 403);
  assert.equal(res.body.code, 'PAYMENT_METHOD_UNAVAILABLE');
  assert.deepEqual(res.body.allowed, { cash: false, online: true });
});

test('confirmGroupBookingCash blocks cash when disabled in the group booking text location', async () => {
  const grpDoc = await WorkerGroupRequest.create({
    farmerId: farmer._id,
    teamLeaderId: worker._id,
    teamId: new mongoose.Types.ObjectId(),
    workTitle: 'Harvesting',
    scheduledDate: new Date(Date.now() + 86400000),
    startTime: '09:00',
    endTime: '13:00',
    requiredWorkers: 2,
    leaderRate: 500,
    farmerOfferedRatePerWorker: 500,
    location: { city: 'BetaTown', state: 'StateX' },
    status: 'awaiting_payment',
    expiresAt: new Date(Date.now() + 3600000)
  });

  const res = await call(gb.confirmGroupBookingCash, { user: { _id: farmer._id }, params: { id: grpDoc._id } });
  assert.equal(res.code, 403);
  assert.equal(res.body.code, 'PAYMENT_METHOD_UNAVAILABLE');
  assert.deepEqual(res.body.allowed, { cash: false, online: true });
});
