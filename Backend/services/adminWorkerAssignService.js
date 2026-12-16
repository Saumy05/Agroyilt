const mongoose = require('mongoose');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const Worker = require('../models/Worker');
const Admin = require('../models/Admin');
const User = require('../models/User');
const Notification = require('../models/Notification');
const Settings = require('../models/Settings');
const { verifyResourceScope } = require('../utils/adminScopeHelper');

// the farmer-request controller is big; load it lazily so this file stays cheap to require from the scheduler
const farmerCtl = () => require('../controllers/workerControllers/farmerWorkerRequestController');

const ASSIGNABLE_STATUSES = ['pending', 'matching', 'awaiting_farmer_confirmation'];

/** Only plain open requests (broadcast to individual workers) can be handed to a worker by hand. */
const whyNotAssignable = (request) => {
  if (!request) return 'Request not found';
  if (!ASSIGNABLE_STATUSES.includes(request.status)) return 'This request is no longer open';
  if (['processing', 'success'].includes(request.paymentStatus)) return 'The farmer is already paying for this request';
  if (request.bookingMode !== 'INDEPENDENT_WORKERS' || request.requestType !== 'independent_broadcast' || request.workerId) {
    return 'Only open requests to individual workers can be assigned by admin (team and direct-hire requests are not supported yet)';
  }
  const accepted = (request.dispatchedTo || []).filter((d) => d.status === 'accepted').length;
  if (accepted >= (request.requiredWorkers || 1)) return 'Enough workers have already accepted';
  return null;
};

const busyFor = async (worker, request) => {
  const { hasTimeConflict, hasDailyConflict } = farmerCtl();
  try {
    return request.bookingType === 'DAILY'
      ? await hasDailyConflict(worker._id, new Date(request.startDate), new Date(request.endDate), request._id)
      : await hasTimeConflict(worker._id, new Date(request.scheduledDate), request.startTime, request.endTime, request._id);
  } catch (_) {
    return true; // cannot prove they are free
  }
};

/**
 * Workers an admin can ask to take an open request: skill match by default, everyone with all=true.
 * Free workers first, then nearest. Each row says whether they were already asked / accepted / declined.
 */
const listCandidates = async (request, { all = false, search = '' } = {}) => {
  const { buildSkillQuery, normalizeSkills, computeWorkerDistanceKm } = farmerCtl();
  const filter = all ? buildSkillQuery([]) : buildSkillQuery(normalizeSkills(request.requiredSkills));
  filter.isOfflineMember = { $ne: true }; // offline members cannot log in, so cannot accept
  const term = String(search || '').trim();
  if (term) {
    const rx = { $regex: term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    filter.$and = [...(filter.$and || []), { $or: [{ name: rx }, { phone: rx }] }];
  }
  const workers = await Worker.find(filter)
    .select('name phone workerType rating status isOnline location skills primaryService stateName districtName subDistrictName')
    .limit(300)
    .lean();

  const excluded = new Set((request.excludeWorkerIds || []).map(String));
  const asked = new Map((request.dispatchedTo || []).map((d) => [String(d.workerId), d.status]));
  const rows = [];
  for (const w of workers) {
    if (excluded.has(String(w._id))) continue;
    const busy = await busyFor(w, request);
    rows.push({
      _id: w._id,
      name: w.name,
      phone: w.phone,
      workerType: w.workerType,
      rating: w.rating?.average ?? w.rating ?? null,
      online: !!w.isOnline,
      area: [w.subDistrictName, w.districtName].filter(Boolean).join(', '),
      distanceKm: computeWorkerDistanceKm(w.location, request.location),
      busy,
      requestStatus: asked.get(String(w._id)) || null // null = not asked yet
    });
  }
  rows.sort((a, b) => {
    if (a.busy !== b.busy) return a.busy ? 1 : -1;
    const da = a.distanceKm ?? Infinity, db = b.distanceKm ?? Infinity;
    return da - db;
  });
  return rows.slice(0, 100);
};

/**
 * Ask one worker to take the request. The worker still accepts it themselves (same screen, same rules as any
 * other worker); the farmer still picks and pays. The admin only decides who gets asked.
 */
const assignWorker = async (requestId, workerId, adminId) => {
  const request = await WorkerBookingRequest.findById(requestId).lean();
  const why = whyNotAssignable(request);
  if (why) return { ok: false, code: 400, reason: why };

  if (!mongoose.Types.ObjectId.isValid(workerId)) return { ok: false, code: 400, reason: 'Invalid worker' };
  const worker = await Worker.findOne({ _id: workerId, isDeleted: { $ne: true }, isRestricted: { $ne: true }, isActive: { $ne: false }, isOfflineMember: { $ne: true } })
    .select('name phone workerType location skills primaryService stateName districtName subDistrictName fcmTokens')
    .lean();
  if (!worker) return { ok: false, code: 404, reason: 'Worker not found or not available for jobs' };
  if ((request.excludeWorkerIds || []).some((id) => String(id) === String(workerId))) {
    return { ok: false, code: 400, reason: 'This worker was removed from this request earlier' };
  }
  if (await busyFor(worker, request)) return { ok: false, code: 409, reason: `${worker.name} is busy at that time` };

  const entry = (request.dispatchedTo || []).find((d) => String(d.workerId) === String(workerId));
  if (entry?.status === 'accepted') return { ok: false, code: 409, reason: `${worker.name} has already accepted this request` };

  // asked before (still waiting, or declined): take the old entry out so they are asked afresh, counters kept right
  if (entry) {
    await WorkerBookingRequest.updateOne(
      { _id: request._id },
      {
        $pull: { dispatchedTo: { workerId: worker._id } },
        $inc: { dispatchedWorkersCount: -1, eligibleWorkersCount: -1, rejectedWorkersCount: entry.status === 'rejected' ? -1 : 0 }
      }
    );
  }

  let farmerName = 'Farmer';
  try { farmerName = (await User.findById(request.farmerId).select('name').lean())?.name || farmerName; } catch (_) {}
  const fresh = await WorkerBookingRequest.findById(request._id).lean();
  const sent = await farmerCtl().dispatchWave(fresh, [worker], farmerName, true);
  if (!sent) return { ok: false, code: 409, reason: 'Could not send the request to this worker' };

  await WorkerBookingRequest.updateOne({ _id: request._id }, { $set: { adminAssignedBy: adminId || null } });
  await WorkerBookingRequest.updateOne({ _id: request._id, status: 'matching' }, { $set: { status: 'pending' } });
  return { ok: true, worker, request: fresh };
};

// ── Admin alerts ────────────────────────────────────────────────────────────

const adminsForRequest = async (request) => {
  const admins = await Admin.find({ isActive: { $ne: false } }).lean();
  const loc = request.location?.toObject ? request.location.toObject() : (request.location || {});
  return admins.filter((a) => {
    try { return verifyResourceScope(a, { ...loc, address: loc }, 'booking'); } catch (_) { return false; }
  });
};

const tellAdmins = async (request, { type, title, message }) => {
  const admins = await adminsForRequest(request);
  if (!admins.length) return 0;
  const data = { requestId: String(request._id), bookingNumber: request.bookingNumber || null, link: '/admin/workers/bookings?status=open_requests' };
  const created = await Notification.insertMany(admins.map((a) => ({
    adminId: a._id, type, title, message, relatedId: request._id, relatedType: 'WorkerBookingRequest', data, isRead: false
  })));
  try {
    const { getIO } = require('../sockets');
    const io = getIO();
    if (io) {
      created.forEach((n) => io.to(`admin_${n.adminId}`).emit('notification', n));
      io.to('admin_global').emit('booking_notification', { type, title, message, bookingId: String(request._id), createdAt: new Date() });
    }
  } catch (_) { /* sockets are best effort */ }
  return created.length;
};

const requestLabel = (r) => `${r.workTitle || r.workCategory || 'Worker request'}${r.bookingNumber ? ` (#${r.bookingNumber})` : ''}`;

/** Scheduler: tell admins once about each open request nobody accepted within the admin-set accept window. */
const alertUnacceptedRequests = async () => {
  try {
    const windowMs = await farmerCtl().getAcceptWindowMs();
    const cutoff = new Date(Date.now() - windowMs);
    const due = await WorkerBookingRequest.find({
      status: { $in: ['pending', 'matching'] },
      acceptedWorkersCount: { $lte: 0 },
      adminUnacceptedAlertAt: null,
      createdAt: { $lte: cutoff },
      expiresAt: { $gt: new Date() },
      paymentStatus: { $nin: ['processing', 'success'] }
    }).limit(50).lean();

    let sent = 0;
    for (const r of due) {
      // claim first so a second server instance never alerts twice
      const claimed = await WorkerBookingRequest.updateOne({ _id: r._id, adminUnacceptedAlertAt: null }, { $set: { adminUnacceptedAlertAt: new Date() } });
      if (!claimed.modifiedCount) continue;
      const mins = Math.round(windowMs / 60000);
      await tellAdmins(r, {
        type: 'admin_worker_request_unaccepted',
        title: '⏰ No worker has accepted yet',
        message: `${requestLabel(r)} has had no acceptance for ${mins} minutes (${r.dispatchedWorkersCount || 0} worker(s) asked, ${r.rejectedWorkersCount || 0} declined). Open Requests lets you assign a worker.`
      });
      sent++;
    }
    return sent;
  } catch (err) {
    console.error('[alertUnacceptedRequests]', err.message);
    return 0;
  }
};

/** Called when a request closes with nobody accepted (expiry service). */
const notifyAdminsRequestClosed = async (request) => {
  try {
    await tellAdmins(request, {
      type: 'admin_worker_request_closed',
      title: '❌ Request closed with no worker',
      message: `${requestLabel(request)} closed because no worker accepted it. The farmer has been told and can post it again.`
    });
  } catch (err) {
    console.warn('[notifyAdminsRequestClosed]', err.message);
  }
};

module.exports = { listCandidates, assignWorker, whyNotAssignable, alertUnacceptedRequests, notifyAdminsRequestClosed };
