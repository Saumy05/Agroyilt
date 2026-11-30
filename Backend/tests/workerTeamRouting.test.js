'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../models/User');
const Worker = require('../models/Worker');
const Team = require('../models/Team');
const Settings = require('../models/Settings');
const District = require('../models/District');
const SubDistrict = require('../models/SubDistrict');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const Notification = require('../models/Notification');
const fwr = require('../controllers/workerControllers/farmerWorkerRequestController');

let mongod;

const futureSchedule = () => {
  const tomorrow = new Date(Date.now() + 2 * 86400000);
  const yyyy = tomorrow.getUTCFullYear();
  const mm = String(tomorrow.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(tomorrow.getUTCDate()).padStart(2, '0');
  return {
    scheduledDate: `${yyyy}-${mm}-${dd}`,
    startTime: '09:00',
    endTime: '13:00'
  };
};

const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return {
    out,
    status(code) { out.statusCode = code; return this; },
    json(payload) { out.body = payload; return this; }
  };
};

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

test.beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    Worker.deleteMany({}),
    Team.deleteMany({}),
    Settings.deleteMany({}),
    District.deleteMany({}),
    SubDistrict.deleteMany({}),
    WorkerBookingRequest.deleteMany({}),
    Notification.deleteMany({})
  ]);
  await Settings.create({
    type: 'global',
    workerRoutingMode: 'dynamic',
    teamLeaderPriorityMinutes: 3,
    workerSearchRadiusKm: 50
  });
});

const basePayload = (overrides = {}) => ({
  bookingType: 'HOURLY',
  workCategory: 'Harvesting',
  workTitle: 'Wheat Harvesting',
  workDescription: 'Need farm workers for harvesting wheat crop.',
  requiredSkills: ['Harvesting'],
  requiredWorkers: 2,
  ...futureSchedule(),
  minRate: 150,
  maxRate: 250,
  location: { addressLine1: 'Village Road', city: 'Indore', state: 'MP', lat: 22.7196, lng: 75.8577 },
  ...overrides
});

test('1-worker request always routes directly to INDEPENDENT_WORKERS', async () => {
  const farmer = await User.create({ name: 'Farmer A', phone: '9000000001' });
  const solo = await Worker.create({
    name: 'Solo 1', phone: '9100000001', workerType: 'WORKER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting'], location: { lat: 22.72, lng: 75.86 }
  });

  const res = makeRes();
  await fwr.createFarmerRequest({ user: { _id: farmer._id }, body: basePayload({ requiredWorkers: 1 }) }, res);

  assert.equal(res.out.statusCode, 201);
  assert.equal(res.out.body.data.bookingMode, 'INDEPENDENT_WORKERS');
  assert.equal(res.out.body.data.dispatchedTo.length, 1);
  assert.equal(String(res.out.body.data.dispatchedTo[0].workerId), String(solo._id));
});

test('2-worker request skips ineligible Team Leaders and immediately broadcasts to independent workers', async () => {
  const farmer = await User.create({ name: 'Farmer B', phone: '9000000002' });

  // Team Leader with 1 offline (non-offline-member) app worker → real capacity is 1 (< 2)
  const tl = await Worker.create({
    name: 'TL Offline Crew', phone: '9100000002', workerType: 'TEAM_LEADER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting'], location: { lat: 22.72, lng: 75.86 }
  });
  const team = await Team.create({ leaderId: tl._id, name: 'Team 1', status: 'ACTIVE', memberCount: 1 });
  tl.teamId = team._id;
  await tl.save();
  await Worker.create({
    name: 'Member Offline App', phone: '9100000003', workerType: 'WORKER',
    teamId: team._id, status: 'OFFLINE', isOfflineMember: false,
    approvalStatus: 'approved', isActive: true, skills: ['Harvesting']
  });

  // Two independent workers
  const w1 = await Worker.create({
    name: 'Solo 1', phone: '9100000004', workerType: 'WORKER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting'], location: { lat: 22.72, lng: 75.86 }
  });
  const w2 = await Worker.create({
    name: 'Solo 2', phone: '9100000005', workerType: 'WORKER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting'], location: { lat: 22.721, lng: 75.859 }
  });

  const res = makeRes();
  await fwr.createFarmerRequest({ user: { _id: farmer._id }, body: basePayload({ requiredWorkers: 2 }) }, res);

  assert.equal(res.out.statusCode, 201);
  assert.equal(res.out.body.data.bookingMode, 'INDEPENDENT_WORKERS');
  const dispatchedIds = res.out.body.data.dispatchedTo.map(d => String(d.workerId));
  assert.ok(dispatchedIds.includes(String(w1._id)));
  assert.ok(dispatchedIds.includes(String(w2._id)));
  assert.equal(res.out.body.data.teamLeaderFallbackAt, null);
});

test('2-worker request sends only to Team Leaders with >= 2 capacity; first wins, second gets 409; the leader\'s pick fills the crew', async () => {
  const farmer = await User.create({ name: 'Farmer C', phone: '9000000003' });

  // Leader 1 (capacity 2)
  const tl1 = await Worker.create({
    name: 'TL One', phone: '9100000011', workerType: 'TEAM_LEADER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting'], location: { lat: 22.72, lng: 75.86 }
  });
  const t1 = await Team.create({ leaderId: tl1._id, name: 'T1', status: 'ACTIVE', memberCount: 1 });
  tl1.teamId = t1._id;
  await tl1.save();
  const m1 = await Worker.create({
    name: 'M1', phone: '9100000012', workerType: 'WORKER',
    teamId: t1._id, status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting']
  });

  // Leader 2 (capacity 2)
  const tl2 = await Worker.create({
    name: 'TL Two', phone: '9100000013', workerType: 'TEAM_LEADER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting'], location: { lat: 22.725, lng: 75.86 }
  });
  const t2 = await Team.create({ leaderId: tl2._id, name: 'T2', status: 'ACTIVE', memberCount: 1 });
  tl2.teamId = t2._id;
  await tl2.save();
  await Worker.create({
    name: 'M2', phone: '9100000014', workerType: 'WORKER',
    teamId: t2._id, status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting']
  });

  // Leader 3 (only 1 worker total → should NOT receive 2-worker request)
  const tlSmall = await Worker.create({
    name: 'TL Small', phone: '9100000015', workerType: 'TEAM_LEADER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting'], location: { lat: 22.72, lng: 75.86 }
  });
  const tSmall = await Team.create({ leaderId: tlSmall._id, name: 'TSmall', status: 'ACTIVE', memberCount: 0 });
  tlSmall.teamId = tSmall._id;
  await tlSmall.save();

  const createRes = makeRes();
  await fwr.createFarmerRequest({ user: { _id: farmer._id }, body: basePayload({ requiredWorkers: 2 }) }, createRes);
  assert.equal(createRes.out.statusCode, 201);

  const reqDoc = createRes.out.body.data;
  assert.equal(reqDoc.bookingMode, 'TEAM_LEADER');
  assert.ok(reqDoc.teamLeaderFallbackAt);
  const dispatchedIds = reqDoc.dispatchedTo.map(d => String(d.workerId));
  assert.deepEqual(new Set(dispatchedIds), new Set([String(tl1._id), String(tl2._id)]));
  assert.ok(!dispatchedIds.includes(String(tlSmall._id)));

  // TL1 accepts and picks M1: the leader's pick is M1's acceptance (2/2 at once)
  const accept1 = makeRes();
  await fwr.workerRespondToFarmerRequest({
    user: { _id: tl1._id },
    params: { id: reqDoc._id },
    body: { action: 'accept', offeredRate: 200, memberIds: [m1._id] }
  }, accept1);
  assert.equal(accept1.out.statusCode, 200);
  assert.equal(accept1.out.body.data.acceptedCount, 2);

  // TL2 tries to accept → 409 conflict
  const accept2 = makeRes();
  await fwr.workerRespondToFarmerRequest({
    user: { _id: tl2._id },
    params: { id: reqDoc._id },
    body: { action: 'accept', offeredRate: 200 }
  }, accept2);
  assert.equal(accept2.out.statusCode, 409);

  const midDoc = await WorkerBookingRequest.findById(reqDoc._id).lean();
  assert.equal(midDoc.status, 'awaiting_farmer_confirmation');
  assert.equal(midDoc.acceptedWorkersCount, 2);
  assert.equal(midDoc.memberInvitations.find(m => String(m.workerId) === String(m1._id)).status, 'member_accepted');

  // M1 tapping "accept" on an old invite card is harmless
  const memAccept = makeRes();
  await fwr.memberRespondToRequest({
    user: { _id: m1._id },
    params: { id: reqDoc._id },
    body: { action: 'accept' }
  }, memAccept);
  assert.equal(memAccept.out.statusCode, 200);

  const detailRes = makeRes();
  await fwr.getFarmerRequestById({ user: { _id: farmer._id }, params: { id: reqDoc._id } }, detailRes);
  assert.equal(detailRes.out.body.data.status, 'awaiting_farmer_confirmation');
  assert.equal(detailRes.out.body.data.acceptedWorkersCount, 2);
  assert.equal(detailRes.out.body.data.workerOffers.length, 2);
});

test('Offline team member is auto-confirmed into workerOffers and reaches 2/2 immediately', async () => {
  const farmer = await User.create({ name: 'Farmer D', phone: '9000000004' });
  const tl = await Worker.create({
    name: 'TL Offline', phone: '9100000021', workerType: 'TEAM_LEADER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting'], location: { lat: 22.72, lng: 75.86 }
  });
  const team = await Team.create({ leaderId: tl._id, name: 'TOff', status: 'ACTIVE', memberCount: 1 });
  tl.teamId = team._id;
  await tl.save();
  const offlineM = await Worker.create({
    name: 'Offline Helper', workerType: 'WORKER',
    teamId: team._id, isOfflineMember: true, managedByLeaderId: tl._id,
    status: 'OFFLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting']
  });

  const createRes = makeRes();
  await fwr.createFarmerRequest({ user: { _id: farmer._id }, body: basePayload({ requiredWorkers: 2 }) }, createRes);
  const reqId = createRes.out.body.data._id;

  const acceptRes = makeRes();
  await fwr.workerRespondToFarmerRequest({
    user: { _id: tl._id },
    params: { id: reqId },
    body: { action: 'accept', offeredRate: 200, memberIds: [offlineM._id] }
  }, acceptRes);

  assert.equal(acceptRes.out.statusCode, 200);
  assert.equal(acceptRes.out.body.data.acceptedCount, 2);

  const detailRes = makeRes();
  await fwr.getFarmerRequestById({ user: { _id: farmer._id }, params: { id: reqId } }, detailRes);
  assert.equal(detailRes.out.body.data.status, 'awaiting_farmer_confirmation');
  assert.equal(detailRes.out.body.data.workerOffers.length, 2);
});

test('processTeamLeaderFallbacks falls back; a member opting out keeps the job with the leader', async () => {
  const farmer = await User.create({ name: 'Farmer E', phone: '9000000005' });
  const tl = await Worker.create({
    name: 'TL Slow', phone: '9100000031', workerType: 'TEAM_LEADER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting'], location: { lat: 22.72, lng: 75.86 }
  });
  const team = await Team.create({ leaderId: tl._id, name: 'TSlow', status: 'ACTIVE', memberCount: 1 });
  tl.teamId = team._id;
  await tl.save();
  const m = await Worker.create({
    name: 'M Slow', phone: '9100000032', workerType: 'WORKER',
    teamId: team._id, status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting']
  });
  const solo = await Worker.create({
    name: 'Solo Ready', phone: '9100000033', workerType: 'WORKER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting'], location: { lat: 22.72, lng: 75.86 }
  });

  // Case A: Priority window elapses without TL accepting
  const createResA = makeRes();
  await fwr.createFarmerRequest({ user: { _id: farmer._id }, body: basePayload({ requiredWorkers: 2 }) }, createResA);
  const reqAId = createResA.out.body.data._id;

  await WorkerBookingRequest.updateOne({ _id: reqAId }, { $set: { teamLeaderFallbackAt: new Date(Date.now() - 1000) } });
  await fwr.processTeamLeaderFallbacks();

  const afterFallbackA = await WorkerBookingRequest.findById(reqAId).lean();
  assert.equal(afterFallbackA.bookingMode, 'INDEPENDENT_WORKERS');
  assert.equal(afterFallbackA.requestType, 'independent_broadcast');
  assert.ok(afterFallbackA.dispatchedTo.some(d => String(d.workerId) === String(solo._id)));

  // Case B: TL accepts with M, then M opts out → the job stays with the leader (no fallback), crew 1/2
  // Cancel Case A so HOURLY duplicate guard doesn't block Case B
  await WorkerBookingRequest.updateOne({ _id: reqAId }, { $set: { status: 'cancelled' } });

  const createResB = makeRes();
  await fwr.createFarmerRequest({ user: { _id: farmer._id }, body: basePayload({ requiredWorkers: 2 }) }, createResB);
  const reqBId = createResB.out.body.data._id;

  const tlAccept = makeRes();
  await fwr.workerRespondToFarmerRequest({
    user: { _id: tl._id },
    params: { id: reqBId },
    body: { action: 'accept', offeredRate: 200, memberIds: [m._id] }
  }, tlAccept);
  assert.equal(tlAccept.out.statusCode, 200);

  const memReject = makeRes();
  await fwr.memberRespondToRequest({
    user: { _id: m._id },
    params: { id: reqBId },
    body: { action: 'reject' }
  }, memReject);
  assert.equal(memReject.out.statusCode, 200);

  const afterOptOut = await WorkerBookingRequest.findById(reqBId).lean();
  assert.equal(afterOptOut.bookingMode, 'TEAM_LEADER');
  assert.equal(String(afterOptOut.teamLeaderId), String(tl._id));
  assert.equal(afterOptOut.status, 'awaiting_farmer_confirmation');
  assert.equal(afterOptOut.acceptedWorkersCount, 1);
  const inv = afterOptOut.memberInvitations.find(x => String(x.workerId) === String(m._id));
  assert.equal(inv.status, 'member_rejected');
  assert.equal(inv.optedOut, true);
  assert.equal(afterOptOut.workerOffers.find(o => String(o.workerId) === String(m._id)).status, 'rejected');

  // the farmer no longer sees M as an option
  const detail = makeRes();
  await fwr.getFarmerRequestById({ user: { _id: farmer._id }, params: { id: reqBId } }, detail);
  assert.deepEqual(detail.out.body.data.workerOffers.map(o => String(o.workerId._id || o.workerId)), [String(tl._id)]);
});

const makeTeam = async (tag, memberCount) => {
  const tl = await Worker.create({
    name: `TL ${tag}`, phone: `91${tag}00`, workerType: 'TEAM_LEADER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting'], location: { lat: 22.72, lng: 75.86 }
  });
  const team = await Team.create({ leaderId: tl._id, name: `T${tag}`, status: 'ACTIVE', memberCount });
  tl.teamId = team._id;
  await tl.save();
  const members = [];
  for (let i = 1; i <= memberCount; i++) {
    members.push(await Worker.create({
      name: `M${tag}-${i}`, phone: `91${tag}0${i}`, workerType: 'WORKER',
      teamId: team._id, status: 'ONLINE', approvalStatus: 'approved', isActive: true, skills: ['Harvesting']
    }));
  }
  return { tl, members };
};

test('Leader picks exactly who works: unpicked members are left out, extra picks are refused', async () => {
  const farmer = await User.create({ name: 'Farmer P', phone: '9000000041' });
  const { tl, members } = await makeTeam('4101', 3);
  const createRes = makeRes();
  await fwr.createFarmerRequest({ user: { _id: farmer._id }, body: basePayload({ requiredWorkers: 3 }) }, createRes);
  const reqId = createRes.out.body.data._id;

  const tooMany = makeRes();
  await fwr.workerRespondToFarmerRequest({
    user: { _id: tl._id }, params: { id: reqId },
    body: { action: 'accept', offeredRate: 200, memberIds: members.map(m => m._id) }
  }, tooMany);
  assert.equal(tooMany.out.statusCode, 400);

  const ok = makeRes();
  await fwr.workerRespondToFarmerRequest({
    user: { _id: tl._id }, params: { id: reqId },
    body: { action: 'accept', offeredRate: 200, memberIds: [members[2]._id, members[0]._id] }
  }, ok);
  assert.equal(ok.out.statusCode, 200);
  const doc = await WorkerBookingRequest.findById(reqId).lean();
  assert.equal(doc.status, 'awaiting_farmer_confirmation');
  assert.deepEqual(new Set(doc.memberInvitations.map(m => String(m.workerId))), new Set([String(members[2]._id), String(members[0]._id)]));
  assert.ok(doc.memberInvitations.every(m => m.status === 'member_accepted'));
});

test('Opt-out after the farmer selected clears the selection; the leader adds a replacement; after payment opt-out is refused', async () => {
  const farmer = await User.create({ name: 'Farmer R', phone: '9000000042' });
  const { tl, members } = await makeTeam('4202', 3);
  const [a, b, c] = members;
  const createRes = makeRes();
  await fwr.createFarmerRequest({ user: { _id: farmer._id }, body: basePayload({ requiredWorkers: 3 }) }, createRes);
  const reqId = createRes.out.body.data._id;

  const acc = makeRes();
  await fwr.workerRespondToFarmerRequest({
    user: { _id: tl._id }, params: { id: reqId },
    body: { action: 'accept', offeredRate: 200, memberIds: [a._id, b._id] }
  }, acc);
  assert.equal(acc.out.statusCode, 200);

  const sel = makeRes();
  await fwr.farmerSelectWorkers({ user: { _id: farmer._id }, params: { id: reqId }, body: { selectedWorkerIds: [String(tl._id), String(a._id), String(b._id)] } }, sel);
  assert.equal(sel.out.statusCode, 200);

  // B can't make it: the selection (and its price) is cleared
  const out = makeRes();
  await fwr.memberRespondToRequest({ user: { _id: b._id }, params: { id: reqId }, body: { action: 'reject' } }, out);
  assert.equal(out.out.statusCode, 200);
  let doc = await WorkerBookingRequest.findById(reqId).lean();
  assert.equal(doc.selectedWorkerIds.length, 0);
  assert.ok(!doc.financialSnapshot || !doc.financialSnapshot.totalPayable);
  assert.equal(doc.acceptedWorkersCount, 2);
  assert.ok(!doc.workerOffers.some(o => o.status === 'selected'));

  // the leader cannot re-add the member who opted out, nor someone outside the team
  const reAdd = makeRes();
  await fwr.addCrewMember({ user: { _id: tl._id }, params: { id: reqId }, body: { memberId: String(b._id) } }, reAdd);
  assert.equal(reAdd.out.statusCode, 409);
  const { members: [stranger] } = await makeTeam('4303', 1);
  const foreign = makeRes();
  await fwr.addCrewMember({ user: { _id: tl._id }, params: { id: reqId }, body: { memberId: String(stranger._id) } }, foreign);
  assert.equal(foreign.out.statusCode, 403);

  // C replaces B
  const add = makeRes();
  await fwr.addCrewMember({ user: { _id: tl._id }, params: { id: reqId }, body: { memberId: String(c._id) } }, add);
  assert.equal(add.out.statusCode, 200);
  doc = await WorkerBookingRequest.findById(reqId).lean();
  assert.equal(doc.acceptedWorkersCount, 3);
  assert.equal(doc.memberInvitations.find(m => String(m.workerId) === String(c._id)).status, 'member_accepted');
  assert.equal(doc.workerOffers.find(o => String(o.workerId) === String(c._id)).status, 'accepted');

  // crew full: no more adds
  const full = makeRes();
  await fwr.addCrewMember({ user: { _id: tl._id }, params: { id: reqId }, body: { memberId: String(b._id) } }, full);
  assert.equal(full.out.statusCode, 409);

  // C shows up on the member's crew list (opt-out page) but never as a pop-up invite
  const crewList = makeRes();
  await fwr.getMemberInvites({ user: { _id: c._id }, query: { includeCrew: '1' } }, crewList);
  assert.equal(crewList.out.body.data.length, 1);
  assert.equal(crewList.out.body.data[0].alreadyOnCrew, true);
  const popups = makeRes();
  await fwr.getMemberInvites({ user: { _id: c._id }, query: {} }, popups);
  assert.equal(popups.out.body.data.length, 0);

  // once paid, the crew is locked
  await WorkerBookingRequest.updateOne({ _id: reqId }, { $set: { paymentStatus: 'success' } });
  const late = makeRes();
  await fwr.memberRespondToRequest({ user: { _id: c._id }, params: { id: reqId }, body: { action: 'reject' } }, late);
  assert.equal(late.out.statusCode, 409);
});

test('Team Leader distance waves send to Wave 0 (0-5km) first, expose distanceKm, and expand to Wave 1 on schedule', async () => {
  const farmer = await User.create({ name: 'Farmer F', phone: '9000000006' });

  // Near TL (~1.1 km from 22.7196, 75.8577)
  const tlNear = await Worker.create({
    name: 'TL Near', phone: '9100000041', workerType: 'TEAM_LEADER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting'], location: { lat: 22.7296, lng: 75.8577 }
  });
  const tNear = await Team.create({ leaderId: tlNear._id, name: 'TNear', status: 'ACTIVE', memberCount: 1 });
  tlNear.teamId = tNear._id;
  await tlNear.save();
  await Worker.create({
    name: 'M Near', phone: '9100000042', workerType: 'WORKER',
    teamId: tNear._id, status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting']
  });

  // Far TL (~11.1 km from 22.7196, 75.8577)
  const tlFar = await Worker.create({
    name: 'TL Far', phone: '9100000043', workerType: 'TEAM_LEADER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting'], location: { lat: 22.8196, lng: 75.8577 }
  });
  const tFar = await Team.create({ leaderId: tlFar._id, name: 'TFar', status: 'ACTIVE', memberCount: 1 });
  tlFar.teamId = tFar._id;
  await tlFar.save();
  await Worker.create({
    name: 'M Far', phone: '9100000044', workerType: 'WORKER',
    teamId: tFar._id, status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting']
  });

  const createRes = makeRes();
  await fwr.createFarmerRequest({ user: { _id: farmer._id }, body: basePayload({ requiredWorkers: 2 }) }, createRes);
  const reqDoc = createRes.out.body.data;

  // At t=0: only tlNear is dispatched, and teamLeaderWave2At is scheduled
  assert.equal(reqDoc.dispatchedTo.length, 1);
  assert.equal(String(reqDoc.dispatchedTo[0].workerId), String(tlNear._id));
  assert.ok(reqDoc.dispatchedTo[0].distanceKm > 0 && reqDoc.dispatchedTo[0].distanceKm <= 5);
  assert.ok(reqDoc.teamLeaderWave2At);

  // Pending API returns distanceKm for the worker/leader
  const pendingRes = makeRes();
  await fwr.getWorkerPendingFarmerRequests({ user: { _id: tlNear._id } }, pendingRes);
  assert.equal(pendingRes.out.statusCode, 200);
  assert.equal(pendingRes.out.body.data.length, 1);
  assert.ok(pendingRes.out.body.data[0].distanceKm > 0 && pendingRes.out.body.data[0].distanceKm <= 5);

  // Wave 2 expansion runs when teamLeaderWave2At elapses
  await WorkerBookingRequest.updateOne({ _id: reqDoc._id }, { $set: { teamLeaderWave2At: new Date(Date.now() - 1000) } });
  await fwr.processTeamLeaderWaveExpansions();

  const afterWave2 = await WorkerBookingRequest.findById(reqDoc._id).lean();
  assert.equal(afterWave2.teamLeaderWave2At, null);
  assert.equal(afterWave2.dispatchedTo.length, 2);
  const farEntry = afterWave2.dispatchedTo.find(d => String(d.workerId) === String(tlFar._id));
  assert.ok(farEntry);
  assert.ok(farEntry.distanceKm > 5);

  // Setting teamLeaderWaveDelaySeconds = 0 sends both waves immediately
  await WorkerBookingRequest.updateOne({ _id: reqDoc._id }, { $set: { status: 'cancelled' } });
  await Settings.updateOne({ type: 'global' }, { $set: { teamLeaderWaveDelaySeconds: 0 } });

  const immediateRes = makeRes();
  await fwr.createFarmerRequest({ user: { _id: farmer._id }, body: basePayload({ requiredWorkers: 2 }) }, immediateRes);
  assert.equal(immediateRes.out.body.data.dispatchedTo.length, 2);
  assert.equal(immediateRes.out.body.data.teamLeaderWave2At, null);
});

test('GPS crosses sub-district borders within radiusKm and excludes workers beyond radiusKm', async () => {
  const farmer = await User.create({ name: 'Farmer G', phone: '9000000007' });
  const subAId = new mongoose.Types.ObjectId();
  const subBId = new mongoose.Types.ObjectId();
  const dist2Id = new mongoose.Types.ObjectId();

  // Cross-subdistrict worker ~3.3 km away (should be included)
  const wCross = await Worker.create({
    name: 'Cross Sub Worker', phone: '9100000051', workerType: 'WORKER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    subDistrictId: subBId, subDistrictName: 'Mhow',
    skills: ['Harvesting'], location: { lat: 22.7496, lng: 75.8577 }
  });
  // Too far worker ~88 km away (> 50km radiusKm, should be excluded)
  const wTooFar = await Worker.create({
    name: 'Far Worker', phone: '9100000052', workerType: 'WORKER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    districtId: dist2Id,
    skills: ['Harvesting'], location: { lat: 23.5196, lng: 75.8577 }
  });

  const res = makeRes();
  await fwr.createFarmerRequest({
    user: { _id: farmer._id },
    body: basePayload({
      requiredWorkers: 1,
      location: { addressLine1: 'Farm A', city: 'Sanwer', state: 'MP', lat: 22.7196, lng: 75.8577, subDistrictId: subAId }
    })
  }, res);

  assert.equal(res.out.statusCode, 201);
  const ids = res.out.body.data.dispatchedTo.map(d => String(d.workerId));
  assert.ok(ids.includes(String(wCross._id)));
  assert.ok(!ids.includes(String(wTooFar._id)));
});

test('Missing-GPS fallback matches neighboring sub-districts in same district and excludes other districts for both workers and Team Leaders', async () => {
  const dist1 = await District.create({ name: 'Indore', stateName: 'Madhya Pradesh' });
  const dist2 = await District.create({ name: 'Ujjain', stateName: 'Madhya Pradesh' });
  const subA = await SubDistrict.create({ name: 'Sanwer', districtId: dist1._id, districtName: 'Indore', stateName: 'Madhya Pradesh' });
  const subB = await SubDistrict.create({ name: 'Mhow', districtId: dist1._id, districtName: 'Indore', stateName: 'Madhya Pradesh' });
  const subOther = await SubDistrict.create({ name: 'Nagda', districtId: dist2._id, districtName: 'Ujjain', stateName: 'Madhya Pradesh' });

  const farmer = await User.create({
    name: 'Farmer H', phone: '9000000008',
    districtId: dist1._id, districtName: 'Indore',
    subDistrictId: subA._id, subDistrictName: 'Sanwer'
  });

  // 1) Independent workers without GPS
  const wSameSub = await Worker.create({
    name: 'Worker Sanwer', phone: '9100000061', workerType: 'WORKER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    districtId: dist1._id, districtName: 'Indore', subDistrictId: subA._id, subDistrictName: 'Sanwer',
    skills: ['Harvesting']
  });
  const wNeighborSub = await Worker.create({
    name: 'Worker Mhow', phone: '9100000062', workerType: 'WORKER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    districtId: dist1._id, districtName: 'Indore', subDistrictId: subB._id, subDistrictName: 'Mhow',
    skills: ['Harvesting']
  });
  const wOtherDist = await Worker.create({
    name: 'Worker Ujjain', phone: '9100000063', workerType: 'WORKER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    districtId: dist2._id, districtName: 'Ujjain', subDistrictId: subOther._id, subDistrictName: 'Nagda',
    skills: ['Harvesting']
  });

  const soloRes = makeRes();
  await fwr.createFarmerRequest({
    user: { _id: farmer._id },
    body: basePayload({
      requiredWorkers: 1,
      location: { addressLine1: 'Gram Road', city: 'Sanwer', state: 'Madhya Pradesh' }
    })
  }, soloRes);
  assert.equal(soloRes.out.statusCode, 201);
  const soloIds = soloRes.out.body.data.dispatchedTo.map(d => String(d.workerId));
  assert.ok(soloIds.includes(String(wSameSub._id)));
  assert.ok(soloIds.includes(String(wNeighborSub._id)));
  assert.ok(!soloIds.includes(String(wOtherDist._id)));
  assert.equal(soloIds[0], String(wSameSub._id)); // Same sub-district prioritized first

  // 2) Team Leaders without GPS: neighboring sub-district in same district matches, other district excluded
  const tlNeighbor = await Worker.create({
    name: 'TL Mhow', phone: '9100000064', workerType: 'TEAM_LEADER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    districtId: dist1._id, districtName: 'Indore', subDistrictId: subB._id, subDistrictName: 'Mhow',
    skills: ['Harvesting']
  });
  const tN = await Team.create({ leaderId: tlNeighbor._id, name: 'TMhow', status: 'ACTIVE', memberCount: 1 });
  tlNeighbor.teamId = tN._id;
  await tlNeighbor.save();
  await Worker.create({
    name: 'M Mhow', phone: '9100000065', workerType: 'WORKER',
    teamId: tN._id, status: 'ONLINE', approvalStatus: 'approved', isActive: true, skills: ['Harvesting']
  });

  const tlOther = await Worker.create({
    name: 'TL Ujjain', phone: '9100000066', workerType: 'TEAM_LEADER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    districtId: dist2._id, districtName: 'Ujjain', subDistrictId: subOther._id, subDistrictName: 'Nagda',
    skills: ['Harvesting']
  });
  const tO = await Team.create({ leaderId: tlOther._id, name: 'TUjjain', status: 'ACTIVE', memberCount: 1 });
  tlOther.teamId = tO._id;
  await tlOther.save();
  await Worker.create({
    name: 'M Ujjain', phone: '9100000067', workerType: 'WORKER',
    teamId: tO._id, status: 'ONLINE', approvalStatus: 'approved', isActive: true, skills: ['Harvesting']
  });

  await WorkerBookingRequest.updateOne({ _id: soloRes.out.body.data._id }, { $set: { status: 'cancelled' } });
  const tlRes = makeRes();
  await fwr.createFarmerRequest({
    user: { _id: farmer._id },
    body: basePayload({
      requiredWorkers: 2,
      location: { addressLine1: 'Gram Road', city: 'Sanwer', state: 'Madhya Pradesh' }
    })
  }, tlRes);
  assert.equal(tlRes.out.statusCode, 201);
  const tlIds = tlRes.out.body.data.dispatchedTo.map(d => String(d.workerId));
  assert.ok(tlIds.includes(String(tlNeighbor._id)));
  assert.ok(!tlIds.includes(String(tlOther._id)));
});

test('Early Wave 0 Team Leader decline expands immediately to Wave 2 Team Leaders before independent fallback', async () => {
  const farmer = await User.create({ name: 'Farmer I', phone: '9000000009' });

  // Wave 0 TL (~1.1 km)
  const tlNear = await Worker.create({
    name: 'TL Near', phone: '9100000071', workerType: 'TEAM_LEADER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting'], location: { lat: 22.7296, lng: 75.8577 }
  });
  const tNear = await Team.create({ leaderId: tlNear._id, name: 'TNear', status: 'ACTIVE', memberCount: 1 });
  tlNear.teamId = tNear._id;
  await tlNear.save();
  await Worker.create({
    name: 'M Near', phone: '9100000072', workerType: 'WORKER',
    teamId: tNear._id, status: 'ONLINE', approvalStatus: 'approved', isActive: true, skills: ['Harvesting']
  });

  // Wave 1 outer TL (~11.1 km)
  const tlOuter = await Worker.create({
    name: 'TL Outer', phone: '9100000073', workerType: 'TEAM_LEADER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting'], location: { lat: 22.8196, lng: 75.8577 }
  });
  const tOuter = await Team.create({ leaderId: tlOuter._id, name: 'TOuter', status: 'ACTIVE', memberCount: 1 });
  tlOuter.teamId = tOuter._id;
  await tlOuter.save();
  await Worker.create({
    name: 'M Outer', phone: '9100000074', workerType: 'WORKER',
    teamId: tOuter._id, status: 'ONLINE', approvalStatus: 'approved', isActive: true, skills: ['Harvesting']
  });

  // Independent fallback worker
  const solo = await Worker.create({
    name: 'Solo Backup', phone: '9100000075', workerType: 'WORKER',
    status: 'ONLINE', approvalStatus: 'approved', isActive: true,
    skills: ['Harvesting'], location: { lat: 22.72, lng: 75.86 }
  });

  const createRes = makeRes();
  await fwr.createFarmerRequest({ user: { _id: farmer._id }, body: basePayload({ requiredWorkers: 2 }) }, createRes);
  const reqId = createRes.out.body.data._id;
  assert.equal(createRes.out.body.data.dispatchedTo.length, 1);

  // Wave 0 leader rejects immediately -> expands to Wave 2 outer TL (stays TEAM_LEADER)
  const rejNear = makeRes();
  await fwr.workerRespondToFarmerRequest({
    user: { _id: tlNear._id },
    params: { id: reqId },
    body: { action: 'reject' }
  }, rejNear);
  assert.equal(rejNear.out.statusCode, 200);

  const midDoc = await WorkerBookingRequest.findById(reqId).lean();
  assert.equal(midDoc.bookingMode, 'TEAM_LEADER');
  assert.equal(midDoc.teamLeaderWave2At, null);
  assert.ok(midDoc.dispatchedTo.some(d => String(d.workerId) === String(tlOuter._id) && d.status === 'pending'));

  // Outer TL also rejects -> now falls back immediately to independent worker
  const rejOuter = makeRes();
  await fwr.workerRespondToFarmerRequest({
    user: { _id: tlOuter._id },
    params: { id: reqId },
    body: { action: 'reject' }
  }, rejOuter);
  assert.equal(rejOuter.out.statusCode, 200);

  const finalDoc = await WorkerBookingRequest.findById(reqId).lean();
  assert.equal(finalDoc.bookingMode, 'INDEPENDENT_WORKERS');
  assert.ok(finalDoc.dispatchedTo.some(d => String(d.workerId) === String(solo._id)));
});
