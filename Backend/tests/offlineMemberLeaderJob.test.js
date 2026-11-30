'use strict';

/**
 * A Team Leader runs an offline member's job (the member has no phone) through the same worker job screen.
 * The screen calls the /workers/jobs/:id/... endpoints (trackingController), which must hand the job to the
 * assignment lifecycle for the leader too, not answer "Assigned job not found for this worker."
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Worker = require('../models/Worker');
const Settings = require('../models/Settings');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const tc = require('../controllers/bookingControllers/trackingController');
const wac = require('../controllers/workerControllers/workerAssignmentController');
const { issueOtp } = require('../utils/otpUtil');

let mongod;
let phoneSeq = 9400000000;
const oid = () => new mongoose.Types.ObjectId();
const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return { out, status(c) { out.statusCode = c; return this; }, json(b) { out.body = b; return this; } };
};
const mkWorker = (extra = {}) => Worker.create({ name: 'W', phone: String(phoneSeq++), workerType: 'WORKER', status: 'ONLINE', approvalStatus: 'approved', isActive: true, skills: ['Harvesting'], ...extra });
const as = (worker, jobId, body = {}) => ({ user: { _id: worker._id }, params: { id: String(jobId) }, body });
const call = async (handler, req) => { const res = makeRes(); await handler(req, res); return res.out; };

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Settings.create({ type: 'global', workerPlatformChargePercentage: 5, workerCommissionPercentage: 10 });
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

/** Leader L manages offline member Raka; Raka has a confirmed hourly job that is open to start now. */
const seed = async () => {
  const L = await mkWorker({ workerType: 'TEAM_LEADER' });
  const raka = await mkWorker({ name: 'Raka', isOfflineMember: true, managedByLeaderId: L._id });
  const farmerId = oid(); const parentId = oid(); const jobId = oid();
  await WorkerBookingRequest.collection.insertOne({
    _id: parentId, farmerId, bookingType: 'HOURLY', status: 'confirmed', workTitle: 'Harvesting Work', refundAmount: 0,
    scheduledDate: new Date(Date.now() - 86400000), // no startTime: the start windows are already open
    paymentMethod: 'online', paymentStatus: 'success', selectedWorkerIds: [raka._id],
    financialSnapshot: { maximumWorkerAmount: 1000, totalPayable: 1000, commissionRate: 10, platformChargeRate: 0, selectedWorkerCount: 1,
      workerRates: [{ workerId: raka._id, offeredRate: 1000, grossAmount: 1000 }] }
  });
  await IndWorkerAssignment.collection.insertOne({
    _id: jobId, parentRequestId: parentId, farmerId, workerId: raka._id, teamLeaderId: L._id, workerType: 'TEAM_MEMBER',
    bookingType: 'HOURLY', rateUnit: 'job', agreedRate: 1000, commissionRate: 10, grossAmount: 1000, commissionAmount: 100, netEarning: 900,
    paymentMethod: 'online', isCashBooking: false, assignmentStatus: 'CONFIRMED', settlementStatus: 'PENDING', completionStatus: 'PENDING',
    visitOtpStatus: 'PENDING', workStatus: 'NOT_STARTED', journeyStatus: 'NOT_STARTED',
    appliedExtensionIds: [], cashDays: [], travelCharge: 0, auditLog: [], workedDays: 0
  });
  return { L, raka, jobId };
};
const job = (id) => IndWorkerAssignment.findById(id).select('+visitOtpCode +completionOtpCode');

test('leader runs the offline member\'s job end to end through the /workers/jobs endpoints', async () => {
  const { L, jobId } = await seed();

  const start = await call(tc.workerStartJourney, as(L, jobId));
  assert.equal(start.statusCode, 200, JSON.stringify(start.body));
  assert.equal((await job(jobId)).journeyStatus, 'JOURNEY_STARTED');

  const reached = await call(tc.workerReachedLocation, as(L, jobId));
  assert.equal(reached.statusCode, 200, JSON.stringify(reached.body));
  assert.equal((await job(jobId)).journeyStatus, 'ARRIVED');

  const visitCode = (await job(jobId)).visitOtpCode;
  const startOtp = await call(tc.workerVerifyVisitOtp, as(L, jobId, { otp: visitCode }));
  assert.equal(startOtp.statusCode, 200, JSON.stringify(startOtp.body));
  assert.equal((await job(jobId)).workStatus, 'IN_PROGRESS');

  const stop = await call(wac.submitProof, as(L, jobId, { fileUrl: 'https://x.y/p.jpg' }));
  assert.equal(stop.statusCode, 200, JSON.stringify(stop.body));

  const end = issueOtp(60 * 60 * 1000); // what the farmer's "show End OTP" issues
  await IndWorkerAssignment.updateOne({ _id: jobId }, { $set: { completionOtpCode: end.code, completionOtpHash: end.hash, completionOtpExpiresAt: end.expiresAt, completionOtpAttempts: 0 } });
  const done = await call(tc.workerCompleteJob, as(L, jobId, { otp: end.code }));
  assert.ok(done.statusCode < 300, JSON.stringify(done.body));
  const after = await job(jobId);
  assert.equal(after.completionStatus, 'OTP_VERIFIED');
  assert.equal(after.settlementStatus, 'SETTLED');
});

test('a worker who does not manage the offline member still gets "not found"', async () => {
  const { jobId } = await seed();
  const stranger = await mkWorker({ workerType: 'TEAM_LEADER' });
  for (const h of [tc.workerStartJourney, tc.workerReachedLocation]) {
    const r = await call(h, as(stranger, jobId));
    assert.equal(r.statusCode, 404, JSON.stringify(r.body));
  }
  assert.equal((await job(jobId)).journeyStatus, 'NOT_STARTED');
  const r = await call(tc.workerCompleteJob, as(stranger, jobId, { otp: '1234' }));
  assert.equal(r.statusCode, 404, JSON.stringify(r.body));
});
