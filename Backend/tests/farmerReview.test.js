// Workers rate the farmer: only after the job, once per booking, and the Team Leader speaks for a team.
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Worker = require('../models/Worker');
const FarmerReview = require('../models/FarmerReview');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const svc = require('../services/farmerReviewService');

let mongod;
const oid = () => new mongoose.Types.ObjectId();
let phone = 9600000000;
test.before(async () => { mongod = await MongoMemoryServer.create(); await mongoose.connect(mongod.getUri()); await FarmerReview.init(); });
test.after(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });

const mkWorker = (over = {}) => Worker.create({ name: 'W', phone: String(phone++), workerType: 'WORKER', approvalStatus: 'approved', isActive: true, ...over });
const mkJob = async (workerId, over = {}) => {
  const _id = oid();
  await IndWorkerAssignment.collection.insertOne({ _id, workerId, farmerId: oid(), parentRequestId: oid(), completionStatus: 'OTP_VERIFIED', assignmentStatus: 'COMPLETED', teamLeaderId: null, ...over });
  return _id;
};
const give = (assignmentId, callerId, n = 4) => svc.create({ assignmentId, callerId, payment: n, behaviour: n, workAsDescribed: n });

test('once per booking, only after the job, only for your own job', async () => {
  const w = await mkWorker();
  await assert.rejects(give(await mkJob(w._id, { completionStatus: 'PENDING', assignmentStatus: 'CONFIRMED' }), w._id), /after the job/);
  const job = await mkJob(w._id);
  await assert.rejects(give(job, oid()), /not found/);
  await assert.rejects(give(job, w._id, 6), /1 to 5/);
  assert.equal((await give(job, w._id)).rating, 4);
  await assert.rejects(give(job, w._id), /already reviewed/);
});

test('team: the leader reviews, for an offline member too; an online member does not', async () => {
  const leader = await mkWorker();
  const online = await mkWorker();
  const offline = await mkWorker({ isOfflineMember: true, managedByLeaderId: leader._id });
  await assert.rejects(give(await mkJob(online._id, { teamLeaderId: leader._id }), online._id), /Team Leader/);
  const r = await give(await mkJob(offline._id, { teamLeaderId: leader._id }), leader._id);
  assert.equal(r.forTeam, true);
});

test('admin: a farmer with 3 low reviews is flagged; hidden ones do not count', async () => {
  const farmerId = oid(); let last;
  for (let i = 0; i < 3; i++) { const w = await mkWorker(); last = await give(await mkJob(w._id, { farmerId }), w._id, 2); }
  assert.equal((await svc.adminList()).lowRatedFarmers.filter(f => String(f._id) === String(farmerId)).length, 1);
  await svc.setStatus(last._id, 'hidden');
  assert.equal((await svc.adminList()).lowRatedFarmers.filter(f => String(f._id) === String(farmerId)).length, 0);
});
