// Resume after Stop Work: the other side must accept, the stopped gap is never paid, and the old End OTP dies.
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Worker = require('../models/Worker');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const wac = require('../controllers/workerControllers/workerAssignmentController');
const resume = require('../services/workerResumeService');

let mongod;
const oid = () => new mongoose.Types.ObjectId();
let phone = 9500000000;
test.before(async () => { mongod = await MongoMemoryServer.create(); await mongoose.connect(mongod.getUri()); });
test.after(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });

const MIN = 60000;
const RULES = { enabled: true, windowMinutes: 120, expiryMinutes: 10, maxPerJob: 1 };
// a fixed midday, so "same day" never depends on when the tests run
const NOON = new Date('2026-12-02T06:30:00Z');
const at = (min) => new Date(NOON.getTime() + min * MIN);

// ₹600/hour, 60 minutes booked, 20 minutes worked and stopped at NOON
const seed = async ({ type = 'HOURLY', over = {} } = {}) => {
  const worker = await Worker.create({ name: 'Ramesh', phone: String(phone++), workerType: 'WORKER', approvalStatus: 'approved', isActive: true });
  const farmerId = oid(); const parentId = oid(); const id = oid();
  await WorkerBookingRequest.collection.insertOne({ _id: parentId, farmerId, bookingType: type, durationMinutes: 60, numberOfDays: 1, paymentMethod: 'online', paymentStatus: 'success' });
  const daily = type === 'DAILY';
  await IndWorkerAssignment.collection.insertOne({
    _id: id, parentRequestId: parentId, farmerId, workerId: worker._id, bookingType: type, assignmentStatus: 'CONFIRMED',
    completionStatus: 'PENDING', settlementStatus: 'PENDING', visitOtpStatus: 'VERIFIED', workStatus: 'SUBMITTED',
    agreedRate: daily ? 800 : 600, commissionRate: 10, workStartedAt: at(-20), workSubmittedAt: NOON, completionOtpCode: '1234', completionOtpHash: 'x',
    ...(daily
      ? { grossAmount: 400, commissionAmount: 40, netEarning: 360, workDurationHours: 8, currentDayIndex: 1, bookedDays: 1, dailyPayMode: 'time',
          dailyLogs: [{ dayNumber: 1, date: NOON, workStatus: 'IN_PROGRESS', workStartedAt: at(-240), workSubmittedAt: NOON, grossAmount: 400, workedMinutes: 240, bookedMinutes: 480, completionOtpCode: '9999', completionOtpHash: 'y', completionOtpVerifiedAt: null }] }
      : { grossAmount: 200, commissionAmount: 20, netEarning: 180, workedMinutes: 20, paidMinutes: 20, bookedBaseMinutes: 60 }),
    resumeRules: RULES, resumeRequests: [], appliedExtensionIds: [], auditLog: [], ...over
  });
  return { id, farmerId, workerId: worker._id };
};
const get = (id) => IndWorkerAssignment.findById(id).lean();
const ask = (s, side, min = 5) => resume.requestResume({ assignmentId: s.id, side, actorId: side === 'farmer' ? s.farmerId : s.workerId, now: at(min) });
const answer = (s, side, accept, min = 6) => resume.respondResume({ assignmentId: s.id, side, actorId: side === 'farmer' ? s.farmerId : s.workerId, accept, now: at(min) });

test('hourly: only the other side can accept; the gap is not paid and the price is reset', async () => {
  const s = await seed();
  await ask(s, 'worker');
  await assert.rejects(answer(s, 'worker', true), /other side/);
  await answer(s, 'farmer', true);
  const a = await get(s.id);
  assert.equal(a.workStatus, 'IN_PROGRESS');
  assert.equal(a.workSubmittedAt, null);
  assert.equal(a.workStartedAt.getTime(), at(-14).getTime()); // moved forward by the 6 minute gap
  assert.deepEqual([a.grossAmount, a.commissionAmount, a.netEarning, a.workedMinutes], [600, 60, 540, null]);
  assert.ok(!a.completionOtpHash);
});

test('daily: today\'s price comes off and today\'s End OTP dies', async () => {
  const s = await seed({ type: 'DAILY' });
  await ask(s, 'farmer');
  await answer(s, 'worker', true);
  const a = await get(s.id);
  assert.deepEqual([a.grossAmount, a.commissionAmount, a.dailyLogs[0].grossAmount, a.dailyLogs[0].completionOtpHash || null], [800, 80, null, null]);
  assert.equal(a.dailyLogs[0].workStartedAt.getTime(), at(-234).getTime());
});

test('declined: nothing changes', async () => {
  const s = await seed();
  await ask(s, 'worker');
  await answer(s, 'farmer', false);
  const a = await get(s.id);
  assert.deepEqual([a.workStatus, a.grossAmount, a.resumeRequests[0].status], ['SUBMITTED', 200, 'declined']);
});

test('expired, too late, used up, full time worked, theka and old bookings are refused', async () => {
  const s = await seed();
  await ask(s, 'worker');
  await assert.rejects(answer(s, 'farmer', true, 20), /expired/);
  await assert.rejects(ask(s, 'worker', 121), /too late/);
  await ask(s, 'worker', 30);
  await answer(s, 'farmer', true, 31);
  await IndWorkerAssignment.collection.updateOne({ _id: s.id }, { $set: { workStatus: 'SUBMITTED', workSubmittedAt: at(40) } });
  await assert.rejects(ask(s, 'worker', 41), /most times/);
  await assert.rejects(ask(await seed({ over: { workStartedAt: at(-60) } }), 'worker'), /used up/);
  await assert.rejects(ask(await seed({ type: 'THEKA' }), 'worker'), /not available/);
  await assert.rejects(ask(await seed({ over: { resumeRules: null } }), 'worker'), /not available/);
  await assert.rejects(ask(await seed({ over: { endOtpDispute: { isActive: true } } }), 'worker'), /Support/);
  await assert.rejects(ask(await seed({ over: { completionStatus: 'OTP_VERIFIED' } }), 'worker'), /finished/);
});

test('a second tap by the same side does not add a second request; the endpoint refuses strangers', async () => {
  const s = await seed();
  await ask(s, 'worker');
  assert.equal((await ask(s, 'worker', 6)).created, false);
  await assert.rejects(ask(s, 'farmer', 6), /already asked/);
  const out = { code: 200 };
  await wac.requestResume({ params: { id: String(s.id) }, user: { _id: oid() }, userRole: 'WORKER', body: {} }, { status(c) { out.code = c; return this; }, json() { return this; } });
  assert.equal(out.code, 403);
});

test('a repeated Stop keeps the first Stop time', async () => {
  const s = await seed();
  const out = { code: 200 };
  await wac.submitProof({ params: { id: String(s.id) }, user: { _id: s.workerId }, body: {} }, { status(c) { out.code = c; return this; }, json() { return this; } });
  assert.equal(out.code, 200);
  assert.equal((await get(s.id)).workSubmittedAt.getTime(), NOON.getTime());
});

test('no resume while the worker is on another job, or with under 5 minutes left', async () => {
  const s = await seed();
  await IndWorkerAssignment.collection.insertOne({ _id: oid(), workerId: s.workerId, assignmentStatus: 'CONFIRMED', completionStatus: 'PENDING', workStatus: 'IN_PROGRESS', updatedAt: NOON });
  await assert.rejects(ask(s, 'farmer'), /another job/);
  await assert.rejects(ask(await seed({ over: { workStartedAt: at(-57) } }), 'worker'), /used up/);
});
