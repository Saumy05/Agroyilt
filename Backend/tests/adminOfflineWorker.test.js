'use strict';

/**
 * Admin registers an offline worker (no smartphone) straight into a Team Leader's team, and can later move
 * them to another leader. Offline workers have no login, so only an admin can re-home them.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Worker = require('../models/Worker');
const Team = require('../models/Team');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const MemberPayout = require('../models/MemberPayout');
const RegistrationFeeConfig = require('../models/RegistrationFeeConfig');
const awc = require('../controllers/adminControllers/adminWorkerController');

let mongod;
let phoneSeq = 9500000000;
const oid = () => new mongoose.Types.ObjectId();
const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return { out, status(c) { out.statusCode = c; return this; }, json(b) { out.body = b; return this; } };
};
const call = async (handler, req) => { const res = makeRes(); await handler(req, res); return res.out; };
const admin = { _id: oid(), role: 'super_admin', name: 'Admin', email: 'a@x.in' };
const mkLeader = async (name) => {
  const L = await Worker.create({ name, phone: String(phoneSeq++), workerType: 'TEAM_LEADER', status: 'ONLINE', approvalStatus: 'approved', isActive: true, skills: ['Harvesting'] });
  const t = await Team.create({ leaderId: L._id, name: `${name}'s Team`, memberCount: 0, status: 'ACTIVE' });
  L.teamId = t._id; await L.save();
  return L;
};
const addBody = (leaderId, extra = {}) => ({ name: 'Raka', isOfflineMember: true, leaderId: String(leaderId), dateOfBirth: '1990-01-01', ...extra });

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

test('offline worker needs a leader and joins that leader\'s team without a phone OTP', async () => {
  const L = await mkLeader('Leader A');
  const none = await call(awc.addWorker, { user: admin, body: { name: 'Raka', isOfflineMember: true, dateOfBirth: '1990-01-01' } });
  assert.equal(none.statusCode, 400);

  const ok = await call(awc.addWorker, { user: admin, body: addBody(L._id) });
  assert.equal(ok.statusCode, 201, JSON.stringify(ok.body));
  const w = await Worker.findById(ok.body.data._id);
  assert.equal(w.isOfflineMember, true);
  assert.equal(String(w.managedByLeaderId), String(L._id));
  assert.equal(String(w.teamId), String(L.teamId));
  assert.equal(w.isActive, true); // no fee configured
  assert.equal((await Team.findById(L.teamId)).memberCount, 1);
});

test('with a registration fee due, the worker stays inactive until the fee is paid', async () => {
  await RegistrationFeeConfig.create({ role: 'WORKER', amount: 50, isActive: true, version: 1 });
  const L = await mkLeader('Leader B');
  const r = await call(awc.addWorker, { user: admin, body: addBody(L._id, { name: 'Mina' }) });
  assert.equal(r.statusCode, 201, JSON.stringify(r.body));
  const w = await Worker.findById(r.body.data._id);
  assert.equal(w.isActive, false);
  assert.equal(w.registrationFeeStatus, 'UNPAID');
  await RegistrationFeeConfig.deleteMany({});
});

test('admin moves an offline worker to another leader and the team counts follow', async () => {
  const A = await mkLeader('Leader C'); const B = await mkLeader('Leader D');
  const r = await call(awc.addWorker, { user: admin, body: addBody(A._id, { name: 'Sita' }) });
  const id = r.body.data._id;

  const same = await call(awc.transferOfflineWorker, { user: admin, params: { id }, body: { leaderId: String(A._id) } });
  assert.equal(same.statusCode, 400);

  const moved = await call(awc.transferOfflineWorker, { user: admin, params: { id }, body: { leaderId: String(B._id) } });
  assert.equal(moved.statusCode, 200, JSON.stringify(moved.body));
  const w = await Worker.findById(id);
  assert.equal(String(w.managedByLeaderId), String(B._id));
  assert.equal(String(w.teamId), String(B.teamId));
  assert.equal((await Team.findById(A.teamId)).memberCount, 0);
  assert.equal((await Team.findById(B.teamId)).memberCount, 1);
});

test('transfer is refused while the worker has a job or the old leader holds their pay', async () => {
  const A = await mkLeader('Leader E'); const B = await mkLeader('Leader F');
  const r1 = await call(awc.addWorker, { user: admin, body: addBody(A._id, { name: 'Job' }) });
  await IndWorkerAssignment.collection.insertOne({ _id: oid(), workerId: new mongoose.Types.ObjectId(r1.body.data._id), assignmentStatus: 'CONFIRMED', parentRequestId: oid(), farmerId: oid() });
  const busy = await call(awc.transferOfflineWorker, { user: admin, params: { id: r1.body.data._id }, body: { leaderId: String(B._id) } });
  assert.equal(busy.statusCode, 400);
  assert.match(busy.body.message, /job in progress/);

  const r2 = await call(awc.addWorker, { user: admin, body: addBody(A._id, { name: 'Held' }) });
  await MemberPayout.collection.insertOne({ _id: oid(), memberId: new mongoose.Types.ObjectId(r2.body.data._id), leaderId: A._id, status: 'HELD', amount: 100 });
  const held = await call(awc.transferOfflineWorker, { user: admin, params: { id: r2.body.data._id }, body: { leaderId: String(B._id) } });
  assert.equal(held.statusCode, 400);
  assert.match(held.body.message, /holds unconfirmed pay/);
});

test('a plain online worker cannot be transferred', async () => {
  const B = await mkLeader('Leader G');
  const w = await Worker.create({ name: 'Online', phone: String(phoneSeq++), workerType: 'WORKER', approvalStatus: 'approved', isActive: true });
  const r = await call(awc.transferOfflineWorker, { user: admin, params: { id: String(w._id) }, body: { leaderId: String(B._id) } });
  assert.equal(r.statusCode, 404);
});
