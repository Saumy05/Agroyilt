'use strict';

/**
 * disputeController.js — Production-Grade
 *
 * Handles the complete dispute lifecycle for BOTH booking domains:
 *   A) VENDOR_BOOKING  (Farmer ↔ Vendor machinery/services)
 *   B) WORKER_BOOKING  (Farmer ↔ Worker labour bookings)
 *
 * BUSINESS RULES:
 *  - Farmers can raise disputes for both domains
 *  - Vendors can raise disputes for VENDOR_BOOKING only
 *  - Workers can raise disputes for WORKER_BOOKING only
 *  - Only Admin can perform resolutions that trigger financial actions
 *  - All admin actions are atomically appended to dispute.auditLog
 *  - Financial actions reuse existing service functions (workerFinancialService, wallet logic)
 */

const mongoose     = require('mongoose');
const Dispute      = require('../../models/Dispute');
const Booking      = require('../../models/Booking');
const { disputeScopeFilter } = require('../../utils/disputeScope');
const WorkerBookingRequest = require('../../models/WorkerBookingRequest');
const IndWorkerAssignment  = require('../../models/IndWorkerAssignment');
const AdminAuditLog        = require('../../models/AdminAuditLog');
const Wallet               = require('../../models/Wallet');
const WalletTransaction    = require('../../models/WalletTransaction');
const Transaction           = require('../../models/Transaction');
const User                 = require('../../models/User');
const Vendor               = require('../../models/Vendor');
const Worker               = require('../../models/Worker');
const { createNotification } = require('../notificationControllers/notificationController');
const { buildAdminScopeFilter, verifyResourceScope } = require('../../utils/adminScopeHelper');
const ledger = require('../../services/ledgerService');

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Determine booking domain, validate principals, and return context.
 * Returns { bookingDomain, bookingDoc, raisedByModel, raisedByRole } or throws.
 */
async function resolveDisputeContext(callerId, callerRole, body) {
  const { bookingId, workerRequestId, assignmentId } = body;

  // callerRole comes from JWT: 'USER' (farmer), 'VENDOR', 'WORKER'
  const roleMap = { USER: { model: 'User', role: 'FARMER' }, VENDOR: { model: 'Vendor', role: 'VENDOR' }, WORKER: { model: 'Worker', role: 'WORKER' } };
  const mapped  = roleMap[callerRole];
  if (!mapped) throw new Error('Invalid caller role for disputes');

  // ── VENDOR_BOOKING domain ────────────────────────────────────────────────
  if (bookingId) {
    if (callerRole === 'WORKER') throw new Error('Workers cannot raise disputes for vendor bookings. Use workerRequestId instead.');

    const booking = await Booking.findById(bookingId).select('userId vendorId status bookingNumber').lean();
    if (!booking) throw Object.assign(new Error('Booking not found'), { status: 404 });

    // Authorization: caller must be the farmer (userId) or vendor (vendorId)
    const farmerId  = booking.userId?.toString();
    const vendorId  = booking.vendorId?.toString();
    const callerStr = callerId.toString();

    if (callerRole === 'USER'   && callerStr !== farmerId)  throw Object.assign(new Error('You are not a party to this booking'), { status: 403 });
    if (callerRole === 'VENDOR' && callerStr !== vendorId)  throw Object.assign(new Error('You are not a party to this booking'), { status: 403 });

    return {
      bookingDomain:   'VENDOR_BOOKING',
      vendorBookingId: booking._id,
      workerRequestId: null,
      assignmentId:    null,
      raisedByModel:   mapped.model,
      raisedByRole:    mapped.role,
      bookingRef:      booking.bookingNumber || booking._id.toString()
    };
  }

  // ── WORKER_BOOKING domain ────────────────────────────────────────────────
  if (workerRequestId) {
    if (callerRole === 'VENDOR') throw new Error('Vendors cannot raise disputes for worker booking requests.');

    const request = await WorkerBookingRequest.findById(workerRequestId).select('farmerId status bookingNumber').lean();
    if (!request) throw Object.assign(new Error('Worker booking request not found'), { status: 404 });

    const farmerId  = request.farmerId?.toString();
    const callerStr = callerId.toString();

    if (callerRole === 'USER' && callerStr !== farmerId) throw Object.assign(new Error('You are not the farmer for this booking'), { status: 403 });

    // For worker role: validate they have an assignment for this request
    if (callerRole === 'WORKER') {
      const assignment = await IndWorkerAssignment.findOne({ parentRequestId: workerRequestId, workerId: callerId }).lean();
      if (!assignment) throw Object.assign(new Error('No assignment found for you on this request'), { status: 403 });
    }

    // Validate optional assignmentId belongs to this request
    let resolvedAssignmentId = null;
    if (assignmentId) {
      const asgn = await IndWorkerAssignment.findOne({ _id: assignmentId, parentRequestId: workerRequestId }).lean();
      if (!asgn) throw Object.assign(new Error('Assignment does not belong to this request'), { status: 400 });
      resolvedAssignmentId = asgn._id;
    }

    return {
      bookingDomain:   'WORKER_BOOKING',
      vendorBookingId: null,
      workerRequestId: request._id,
      assignmentId:    resolvedAssignmentId,
      raisedByModel:   mapped.model,
      raisedByRole:    mapped.role,
      bookingRef:      request.bookingNumber || request._id.toString()
    };
  }

  throw new Error('Either bookingId (vendor booking) or workerRequestId (worker booking) is required');
}

// ─── Raiser lookup ────────────────────────────────────────────────────────────

/** Dispute.raisedBy has no ref (it spans User/Vendor/Worker), so attach { name, phone } for admin screens. */
async function attachRaisers(disputes) {
  const models = { User, Vendor, Worker };
  const list = Array.isArray(disputes) ? disputes : [disputes];
  const byModel = {};
  for (const d of list) {
    if (d && models[d.raisedByModel]) (byModel[d.raisedByModel] ||= new Set()).add(String(d.raisedBy));
  }
  const found = {};
  await Promise.all(Object.entries(byModel).map(async ([m, ids]) => {
    const rows = await models[m].find({ _id: { $in: [...ids] } }).select('name phone businessName').lean();
    for (const r of rows) found[`${m}:${r._id}`] = { name: r.businessName || r.name || '', phone: r.phone || '' };
  }));
  return list.map((d) => {
    const plain = typeof d.toObject === 'function' ? d.toObject() : d;
    return { ...plain, raiser: found[`${plain.raisedByModel}:${plain.raisedBy}`] || null };
  });
}

// ─── Raise Dispute ────────────────────────────────────────────────────────────

/**
 * POST /api/disputes
 * Raise a new dispute. Accessible by: Farmer, Vendor, Worker
 */
const raiseDispute = async (req, res) => {
  try {
    const callerId   = req.user.id || req.user._id;
    const callerRole = req.user.role; // USER | VENDOR | WORKER
    const { reason, description, attachments, priority } = req.body;

    if (!reason || !description) {
      return res.status(400).json({ success: false, message: 'reason and description are required' });
    }

    // Resolve booking domain and validate authorization
    let context;
    try {
      context = await resolveDisputeContext(callerId, callerRole, req.body);
    } catch (err) {
      return res.status(err.status || 400).json({ success: false, message: err.message });
    }

    // Prevent duplicate dispute from same person for same booking entity
    const dupQuery = {
      raisedBy:     callerId,
      bookingDomain: context.bookingDomain
    };
    if (context.vendorBookingId) dupQuery.vendorBookingId = context.vendorBookingId;
    if (context.workerRequestId) dupQuery.workerRequestId = context.workerRequestId;
    if (context.assignmentId)    dupQuery.assignmentId    = context.assignmentId;

    const existing = await Dispute.findOne(dupQuery);
    if (existing) {
      return res.status(400).json({
        success: false,
        message: 'A dispute has already been raised by you for this booking',
        disputeId: existing._id
      });
    }

    // Create dispute
    const dispute = await Dispute.create({
      bookingDomain:   context.bookingDomain,
      vendorBookingId: context.vendorBookingId,
      workerRequestId: context.workerRequestId,
      assignmentId:    context.assignmentId,
      raisedBy:        callerId,
      raisedByModel:   context.raisedByModel,
      raisedByRole:    context.raisedByRole,
      reason,
      description,
      attachments:     Array.isArray(attachments) ? attachments : [],
      status:          'OPEN',
      priority:        ['LOW','MEDIUM','HIGH','URGENT'].includes(priority) ? priority : 'MEDIUM'
    });

    // Notify admin room (real-time dashboard alert)
    try {
      const { getIO } = require('../../sockets');
      const io = getIO();
      if (io) {
        io.to('admin_global').emit('new_dispute', {
          disputeId:     dispute._id,
          bookingDomain: dispute.bookingDomain,
          reason:        dispute.reason,
          priority:      dispute.priority,
          raisedByRole:  dispute.raisedByRole,
          bookingRef:    context.bookingRef,
          createdAt:     dispute.createdAt
        });
      }
    } catch (sockErr) { /* non-fatal */ }

    return res.status(201).json({
      success: true,
      data:    dispute,
      message: 'Dispute raised successfully. Admin will review it shortly.'
    });

  } catch (error) {
    console.error('[raiseDispute]', error);
    return res.status(500).json({ success: false, message: 'Failed to raise dispute' });
  }
};

// ─── Add Evidence ─────────────────────────────────────────────────────────────

/**
 * POST /api/disputes/:id/evidence
 * Farmer, Vendor, or Worker can upload evidence to their own dispute.
 * (Admin can also add evidence)
 */
const addEvidence = async (req, res) => {
  try {
    const callerId   = req.user.id || req.user._id;
    const callerRole = req.user.role; // USER | VENDOR | WORKER | ADMIN
    const { id }     = req.params;
    const { url, fileType, caption } = req.body;

    if (!url) return res.status(400).json({ success: false, message: 'Evidence URL is required' });

    const dispute = await Dispute.findById(id);
    if (!dispute) return res.status(404).json({ success: false, message: 'Dispute not found' });

    // Only parties to the dispute or admin can add evidence
    const isAdmin = callerRole === 'ADMIN';
    const isRaiser = dispute.raisedBy.toString() === callerId.toString();
    if (!isAdmin && !isRaiser) {
      return res.status(403).json({ success: false, message: 'You are not authorized to add evidence to this dispute' });
    }

    const roleModelMap = { USER: { model: 'User', role: 'FARMER' }, VENDOR: { model: 'Vendor', role: 'VENDOR' }, WORKER: { model: 'Worker', role: 'WORKER' }, ADMIN: { model: 'Admin', role: 'ADMIN' } };
    const mapped = roleModelMap[callerRole] || { model: 'User', role: 'FARMER' };

    dispute.evidence.push({
      uploadedBy:    callerId,
      uploaderModel: mapped.model,
      uploaderRole:  mapped.role,
      url,
      fileType:      fileType || 'image',
      caption:       caption || '',
      uploadedAt:    new Date()
    });
    await dispute.save();

    return res.status(200).json({ success: true, message: 'Evidence added successfully', data: dispute.evidence });
  } catch (err) {
    console.error('[addEvidence]', err);
    return res.status(500).json({ success: false, message: 'Failed to add evidence' });
  }
};

// ─── Get My Disputes ──────────────────────────────────────────────────────────

/**
 * GET /api/disputes/my
 * Farmer/Vendor/Worker sees their own disputes.
 */
const getMyDisputes = async (req, res) => {
  try {
    const callerId = req.user.id || req.user._id;
    const { page = 1, limit = 20, status } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const filter = { raisedBy: callerId };
    if (status) filter.status = status;

    const [disputes, total] = await Promise.all([
      Dispute.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      Dispute.countDocuments(filter)
    ]);

    return res.status(200).json({
      success: true,
      data: disputes,
      pagination: { total, page: parseInt(page), limit: parseInt(limit), pages: Math.ceil(total / parseInt(limit)) }
    });
  } catch (err) {
    console.error('[getMyDisputes]', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch disputes' });
  }
};

// ─── Admin: List All Disputes ─────────────────────────────────────────────────

/**
 * GET /api/admin/disputes
 * Admin sees all disputes with rich filters.
 */
const getAdminDisputes = async (req, res) => {
  try {
    const {
      status, bookingDomain, priority, resolutionType,
      page = 1, limit = 20
    } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const filter = {};
    if (status)         filter.status         = status;
    if (bookingDomain)  filter.bookingDomain   = bookingDomain;
    if (priority)       filter.priority        = priority;
    if (resolutionType) filter.resolutionType  = resolutionType;

    // scoped admins only see disputes from their own area
    const scope = await disputeScopeFilter(req.user);
    if (Object.keys(scope).length) filter.$and = [scope];

    const [disputes, total] = await Promise.all([
      Dispute.find(filter)
        .populate('vendorBookingId', 'bookingNumber status userId vendorId')
        .populate('workerRequestId', 'bookingNumber status farmerId workTitle')
        .populate('assignmentId', 'assignmentStatus workerId farmerId')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      Dispute.countDocuments(filter)
    ]);

    return res.status(200).json({
      success: true,
      data: await attachRaisers(disputes),
      pagination: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('[getAdminDisputes]', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch disputes' });
  }
};

// ─── Admin: Get Single Dispute ────────────────────────────────────────────────

/**
 * GET /api/admin/disputes/:id
 */
const getAdminDisputeById = async (req, res) => {
  try {
    const { id } = req.params;

    const dispute = await Dispute.findById(id)
      .populate({
        path: 'vendorBookingId',
        populate: [
          { path: 'userId',   select: 'name phone email' },
          { path: 'vendorId', select: 'name businessName phone' }
        ]
      })
      .populate({
        path: 'workerRequestId',
        populate: { path: 'farmerId', select: 'name phone email' }
      })
      .populate('assignmentId', 'assignmentStatus workerId farmerId agreedRate netEarning settlementStatus bookingType grossAmount commissionAmount commissionRate completionStatus workStatus visitOtpStatus workedMinutes paidMinutes bookedBaseMinutes payFullTime paymentMethod isCashBooking travelCharge completionProof endOtpDispute bookingNumber currentDayIndex bookedDays workedDays dailyLogs.dayNumber dailyLogs.grossAmount dailyLogs.workStartedAt dailyLogs.breakDurationMinutes dailyLogs.payFullTime resumeRequests workStartedAt workSubmittedAt breakDurationMinutes')
      .populate('resolvedBy', 'name email role')
      .populate('sourceTicketId', 'ticketNumber subject status priority createdAt');

    if (!dispute) {
      return res.status(404).json({ success: false, message: 'Dispute not found' });
    }

    const [withRaiser] = await attachRaisers(dispute);

    // one worker job: what support's "worker gets X %" decision is based on (HOURLY, THEKA, or current day of DAILY)
    const a = dispute.assignmentId;
    if (a && a.bookingType) {
      const { isCashAssignment } = require('../../services/workerSettlementService');
      const worker = await Worker.findById(a.workerId).select('name phone isOfflineMember').lean();
      // team THEKA: the decision is for the whole team contract (split equally among those who started)
      const teamSvc = require('../../services/teamThekaService');
      const team = a.bookingType !== 'DAILY' && teamSvc.isTeamContract(dispute.workerRequestId) ? dispute.workerRequestId : null;
      const teamSize = team ? await IndWorkerAssignment.countDocuments({ parentRequestId: team._id, assignmentStatus: { $ne: 'CANCELLED' }, visitOtpStatus: 'VERIFIED' }) : null;
      const isDaily = a.bookingType === 'DAILY';
      const original = team
        ? require('../../utils/workerBookingMath').toINR(teamSvc.contractPaise(team))
        : isDaily
        ? (a.endOtpDispute?.originalGross ?? require('../../utils/dailyPay').dayGrossPaise(a, Number(a.currentDayIndex) || 1) / 100)
        : (a.endOtpDispute?.originalGross ?? a.grossAmount);
      const dayIdx = isDaily ? (Number(a.currentDayIndex) || 1) : null;
      const priorDays = isDaily ? Math.min(Number(a.workedDays) || 0, Math.max(0, dayIdx - 1)) : 0;
      const aboutDay = isDaily ? require('../../services/workerEndOtpDisputeService').disputeDay(dispute) : null;
      const staleDay = Boolean(aboutDay && aboutDay !== dayIdx);
      const dayEntry = isDaily ? (a.dailyLogs || []).find(l => l.dayNumber === (aboutDay || dayIdx)) : null;
      withRaiser.workerJob = {
        isTeamContract: !!team, teamSize,
        bookingType: a.bookingType,
        currentDayIndex: dayIdx,
        bookedDays: isDaily ? (Number(a.bookedDays) || 1) : null,
        priorDays,
        workerName: worker?.name || '', workerPhone: worker?.phone || '', isOfflineMember: !!worker?.isOfflineMember,
        agreedPay: original, commissionRate: a.commissionRate ?? 10,
        workedMinutes: a.workedMinutes ?? null, bookedMinutes: a.bookedBaseMinutes ?? null, payFullTime: Boolean(isDaily ? dayEntry?.payFullTime : a.payFullTime), travelCharge: a.travelCharge || 0,
        isCash: isCashAssignment(a, dispute.workerRequestId),
        workStarted: a.visitOtpStatus === 'VERIFIED', workStopped: a.workStatus === 'SUBMITTED',
        resumes: require('../../services/workerResumeService').resumeHistory(a),
        // time on the clock so far (after a Resume the agreed pay shows the full booked amount, so support needs this)
        workedSoFarMinutes: (() => {
          const log = isDaily ? (a.dailyLogs || []).find(l => l.dayNumber === (a.currentDayIndex || 1)) : null;
          const start = log?.workStartedAt || a.workStartedAt;
          if (!start) return null;
          const end = a.workSubmittedAt || new Date();
          return Math.max(0, Math.round((new Date(end) - new Date(start)) / 60000 - (Number(log?.breakDurationMinutes ?? a.breakDurationMinutes) || 0)));
        })(),
        farmerReplyDueAt: a.endOtpDispute?.farmerReplyDueAt || null,
        farmerReply: dispute.farmerReply?.at ? dispute.farmerReply : null,
        staleDay, disputeDay: aboutDay,
        canDecide: !staleDay && a.assignmentStatus === 'CONFIRMED' && a.completionStatus === 'PENDING' && ['PENDING', 'FAILED'].includes(a.settlementStatus),
        proofUrl: a.completionProof?.fileUrl || null,
        ruling: a.endOtpDispute?.workerPercent != null ? { workerPercent: a.endOtpDispute.workerPercent, resolvedAt: a.endOtpDispute.resolvedAt } : null
      };
    }
    // team THEKA: the Team Leader paying a member (the 3-day check opens a dispute per unconfirmed payment)
    const mp = await require('../../services/memberPayoutService').forDispute(dispute);
    if (mp) {
      withRaiser.memberPayout = {
        _id: mp._id, amount: mp.amount, status: mp.status, source: mp.source, confirmMethod: mp.confirmMethod,
        workTitle: mp.workTitle, createdAt: mp.createdAt, confirmedAt: mp.confirmedAt, confirmedBy: mp.confirmedBy,
        leader: mp.leaderId ? { name: mp.leaderId.name, phone: mp.leaderId.phone } : null,
        member: mp.memberId ? { name: mp.memberId.name, phone: mp.memberId.phone, isOfflineMember: !!mp.memberId.isOfflineMember } : null
      };
    }
    return res.status(200).json({ success: true, data: withRaiser });
  } catch (error) {
    console.error('[getAdminDisputeById]', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch dispute details' });
  }
};

// ─── Admin: Start Review ──────────────────────────────────────────────────────

/**
 * PATCH /api/admin/disputes/:id/review
 * Admin acknowledges and starts reviewing the dispute.
 */
const startReview = async (req, res) => {
  try {
    const { id } = req.params;
    const admin   = req.user;
    const { notes } = req.body;

    const dispute = await Dispute.findById(id);
    if (!dispute) return res.status(404).json({ success: false, message: 'Dispute not found' });

    const terminalStatuses = ['RESOLVED', 'DISMISSED', 'PARTIAL_SETTLEMENT', 'resolved', 'dismissed'];
    if (terminalStatuses.includes(dispute.status)) {
      return res.status(400).json({ success: false, message: `Dispute is already in terminal status: ${dispute.status}` });
    }

    const prevStatus  = dispute.status;
    dispute.status    = 'UNDER_REVIEW';
    dispute.auditLog.push({
      performedBy:    admin.id || admin._id,
      adminName:      admin.name || admin.email || 'Admin',
      action:         'STARTED_REVIEW',
      previousStatus: prevStatus,
      newStatus:      'UNDER_REVIEW',
      notes:          notes || '',
      timestamp:      new Date()
    });
    await dispute.save();

    // Notify disputer
    await _notifyDisputer(dispute, {
      title:   'Dispute Under Review',
      message: 'Admin has started reviewing your dispute. You will be notified of the outcome.'
    });

    // Audit log
    await AdminAuditLog.log({
      adminId:    admin.id || admin._id,
      adminName:  admin.name || admin.email || 'Admin',
      adminEmail: admin.email || '',
      adminRole:  admin.role || 'admin',
      action:     'DISPUTE_REVIEW_STARTED',
      module:     'DISPUTE_MANAGEMENT',
      targetId:   dispute._id,
      targetModel:'Dispute',
      description:`Admin started reviewing dispute ${dispute._id}`,
      metadata:   { disputeId: dispute._id, bookingDomain: dispute.bookingDomain }
    });

    return res.status(200).json({ success: true, data: dispute, message: 'Dispute moved to UNDER_REVIEW' });
  } catch (err) {
    console.error('[startReview]', err);
    return res.status(500).json({ success: false, message: 'Failed to start review' });
  }
};

// ─── Admin: Resolve Dispute (Main Action) ─────────────────────────────────────

/**
 * PATCH /api/admin/disputes/:id/resolve
 *
 * Performs atomic resolution with optional financial actions.
 * Body params:
 *   - resolutionType: one of the enum values in Dispute.resolutionType
 *   - resolutionNotes: string (required)
 *   - refundAmount: number (for FULL_REFUND_TO_FARMER, PARTIAL_SETTLEMENT)
 *   - workerPayoutAdjustment: number (for WORKER_PENALTY — deducted from worker's net)
 *   - vendorPenaltyAmount: number (for VENDOR_PENALTY)
 *   - priority: optional escalation
 *   - internalTags: string[]
 */
const executeDisputeResolution = async ({ disputeId, admin, body = {} }) => {
  try {
    const id = disputeId;
    const {
      resolutionType, resolutionNotes,
      refundAmount, workerPayoutAdjustment, vendorPenaltyAmount,
      internalTags, workerPayoutPercent, cashCollected
    } = body;

    if (!resolutionType) {
      return { statusCode: 400, body: { success: false, message: 'resolutionType is required' } };
    }
    if (!resolutionNotes || !String(resolutionNotes).trim()) {
      return { statusCode: 400, body: { success: false, message: 'resolutionNotes is required' } };
    }

    const dispute = await Dispute.findById(id);
    if (!dispute) return { statusCode: 404, body: { success: false, message: 'Dispute not found' } };

    // Authorization check: Only Super Admin or admins with 'disputes.manage' can resolve or financially alter disputes
    const isSuper = String(admin.role || '').toLowerCase() === 'super_admin';
    const canManage = isSuper || admin.permissions?.['disputes.manage'] === true;
    if (!canManage) {
      return {
        statusCode: 403,
        body: {
          success: false,
          message: 'Access denied: Only Support Supervisors with "disputes.manage" permission can execute dispute resolutions or financial actions.'
        }
      };
    }

    const terminalStatuses = ['RESOLVED', 'DISMISSED', 'PARTIAL_SETTLEMENT', 'resolved', 'dismissed'];
    if (terminalStatuses.includes(dispute.status)) {
      return { statusCode: 400, body: { success: false, message: `Dispute already resolved with status: ${dispute.status}` } };
    }

    const prevStatus  = dispute.status;
    const adminId     = admin.id || admin._id;
    const adminName   = admin.name || admin.email || 'Admin';

    // ── One HOURLY / THEKA worker job: support decides the worker's share of the agreed pay ─────────────
    // 100 % (complete), 0 % (full refund) or a split. The job is settled at that pay through the normal settlement,
    // and the farmer's refund of the rest comes from the booking refund formula (never a second, separate refund).
    const workerEndOtp = require('../../services/workerEndOtpDisputeService');
    let workerRuling = null;
    if (['ADMIN_COMPLETION_OVERRIDE', 'PARTIAL_SETTLEMENT', 'FULL_REFUND_TO_FARMER'].includes(resolutionType) && await workerEndOtp.appliesTo(dispute)) {
      const pct = resolutionType === 'ADMIN_COMPLETION_OVERRIDE' ? 100
        : resolutionType === 'FULL_REFUND_TO_FARMER' ? 0
        : Number(workerPayoutPercent);
      if (resolutionType === 'PARTIAL_SETTLEMENT' && !(Number.isFinite(pct) && pct > 0 && pct < 100)) {
        return { statusCode: 400, body: { success: false, message: 'For a partial settlement, give the worker\'s share between 1 and 99 %.' } };
      }
      try {
        workerRuling = await workerEndOtp.resolveWorkerJob(dispute, { workerPercent: pct, cashCollected: cashCollected === true, adminId, adminName });
      } catch (err) {
        return { statusCode: err.status || 400, body: { success: false, message: err.message } };
      }
    }

    // ── Refund guard: never more than the farmer was charged, minus what is already refunded ─────────
    const wantsRefund = !workerRuling && ['FULL_REFUND_TO_FARMER', 'PARTIAL_SETTLEMENT'].includes(resolutionType) ||
      (['BOOKING_CANCELLED_BY_ADMIN', 'CUSTOM_RESOLUTION'].includes(resolutionType) && Number(refundAmount) > 0);
    if (wantsRefund) {
      const requested = Number(refundAmount);
      if (!(requested > 0)) {
        return { statusCode: 400, body: { success: false, message: 'refundAmount must be greater than 0' } };
      }
      // A retry of a refund that was already paid cannot pay again, so it is not checked against what is left
      const alreadyPaid = await WalletTransaction.exists({ idempotencyKey: `dispute_refund_${dispute._id.toString()}` });
      if (!alreadyPaid) {
        const cap = await _refundCap(dispute);
        if (cap === null) {
          return { statusCode: 400, body: { success: false, message: 'This booking has no recorded payment amount, so a refund cannot be verified.' } };
        }
        if (requested > cap) {
          return { statusCode: 400, body: { success: false, message: `Refund of ₹${requested} is more than the ₹${cap} that can still be refunded for this booking.` } };
        }
      }
    }

    // ── Financial Actions ───────────────────────────────────────────────────
    const financials = {
      refundedToFarmer:       0,
      penaltyAppliedToVendor: 0,
      penaltyAppliedToWorker: 0,
      adjustedWorkerPayout:   0,
      currency:               'INR'
    };

    if (workerRuling) {
      financials.adjustedWorkerPayout = workerRuling.grossAmount;
      financials.refundedToFarmer = workerRuling.refundedToFarmer;
    }

    try {
      if (!workerRuling) switch (resolutionType) {

        // ── ADMIN_COMPLETION_OVERRIDE ───────────────────────────────────────
        // Admin forces booking to completed state despite OTP dispute.
        // For VENDOR_BOOKING: mark booking completed.
        // For WORKER_BOOKING: mark assignment OTP_VERIFIED and trigger settlement.
        case 'ADMIN_COMPLETION_OVERRIDE':
          await _handleCompletionOverride(dispute, adminId, adminName);
          break;

        // ── FULL_REFUND_TO_FARMER ────────────────────────────────────────────
        case 'FULL_REFUND_TO_FARMER': {
          const amount = Number(refundAmount);
          if (!amount || amount <= 0) throw new Error('refundAmount must be > 0 for FULL_REFUND_TO_FARMER');
          const paid = await _creditFarmerWallet(dispute, amount, 'Admin Full Refund — Dispute Resolution');
          financials.refundedToFarmer = paid.refundAmount;
          break;
        }

        // ── PARTIAL_SETTLEMENT ───────────────────────────────────────────────
        case 'PARTIAL_SETTLEMENT': {
          const amount = Number(refundAmount);
          if (!amount || amount <= 0) throw new Error('refundAmount must be > 0 for PARTIAL_SETTLEMENT');
          const paid = await _creditFarmerWallet(dispute, amount, 'Admin Partial Settlement — Dispute Resolution');
          financials.refundedToFarmer = paid.refundAmount;
          break;
        }

        // ── VENDOR_PENALTY ───────────────────────────────────────────────────
        case 'VENDOR_PENALTY': {
          const amount = Number(vendorPenaltyAmount);
          if (!amount || amount <= 0) throw new Error('vendorPenaltyAmount must be > 0 for VENDOR_PENALTY');
          // Record as memo — full vendor penalty deduction from ledger is done via settlement flow
          financials.penaltyAppliedToVendor = amount;
          // Mark on Booking if vendor domain
          if (dispute.bookingDomain === 'VENDOR_BOOKING' && dispute.vendorBookingId) {
            await Booking.findByIdAndUpdate(dispute.vendorBookingId, {
              $inc: { 'vendorPenaltyAmount': amount }
            });
          }
          break;
        }

        // ── WORKER_PENALTY ───────────────────────────────────────────────────
        case 'WORKER_PENALTY': {
          const amount = Number(workerPayoutAdjustment);
          if (!amount || amount <= 0) throw new Error('workerPayoutAdjustment must be > 0 for WORKER_PENALTY');
          await _applyWorkerPenaltyForDispute(dispute, amount, adminId, adminName);
          financials.penaltyAppliedToWorker = amount;
          financials.adjustedWorkerPayout   = amount;
          break;
        }

        // ── BOOKING_CANCELLED_BY_ADMIN ───────────────────────────────────────
        case 'BOOKING_CANCELLED_BY_ADMIN':
          await _cancelBookingForDispute(dispute, adminId, adminName, resolutionNotes);
          if (refundAmount && Number(refundAmount) > 0) {
            const paid = await _creditFarmerWallet(dispute, Number(refundAmount), 'Admin Cancellation Refund — Dispute Resolution');
            financials.refundedToFarmer = paid.refundAmount;
          }
          break;

        // ── FARMER_PAYMENT_DEFAULT ───────────────────────────────────────────
        // Farmer would not pay the final bill: the booking closes, the platform pays the vendor, the farmer owes the dues.
        case 'FARMER_PAYMENT_DEFAULT': {
          const out = await require('../../services/paymentDefaultService').resolveAgainstFarmer(dispute, { adminId, adminName });
          financials.duesCreatedForFarmer = out.dues;
          financials.paidToVendorByPlatform = out.paidToVendor;
          break;
        }

        // ── DISMISSED_NO_ACTION ──────────────────────────────────────────────
        case 'DISMISSED_NO_ACTION':
          // No financial action; a vendor's "farmer will not pay" report is withdrawn so the booking is not flagged any more
          if (dispute.bookingDomain === 'VENDOR_BOOKING' && dispute.vendorBookingId && (dispute.internalTags || []).includes('FARMER_NON_PAYMENT')) {
            await require('../../services/paymentDefaultService').clearReport(dispute.vendorBookingId);
          }
          break;

        // ── CUSTOM_RESOLUTION ────────────────────────────────────────────────
        case 'CUSTOM_RESOLUTION':
          // Admin-described free-form resolution; optionally include refund
          if (refundAmount && Number(refundAmount) > 0) {
            const paid = await _creditFarmerWallet(dispute, Number(refundAmount), 'Admin Custom Resolution Refund');
            financials.refundedToFarmer = paid.refundAmount;
          }
          break;

        default:
          return { statusCode: 400, body: { success: false, message: `Unknown resolutionType: ${resolutionType}` } };
      }
    } catch (finErr) {
      console.error('[resolveDispute Financial Action]', finErr);
      return { statusCode: 400, body: { success: false, message: `Financial action failed: ${finErr.message}` } };
    }

    // ── Determine new terminal status ───────────────────────────────────────
    let newStatus;
    if (resolutionType === 'DISMISSED_NO_ACTION') {
      await require('../../services/workerEndOtpDisputeService').releaseDismissed(dispute);
      newStatus = 'DISMISSED';
    } else if (resolutionType === 'PARTIAL_SETTLEMENT') {
      newStatus = 'PARTIAL_SETTLEMENT';
    } else {
      newStatus = 'RESOLVED';
    }

    // ── Persist resolution ──────────────────────────────────────────────────
    dispute.status               = newStatus;
    dispute.resolutionType       = resolutionType;
    dispute.resolutionNotes      = resolutionNotes;
    dispute.resolutionFinancials = financials;
    dispute.resolvedBy           = adminId;
    dispute.resolvedAt           = new Date();

    if (Array.isArray(internalTags)) {
      dispute.internalTags = [...new Set([...(dispute.internalTags || []), ...internalTags.map(t => t.trim()).filter(Boolean)])];
    }

    dispute.auditLog.push({
      performedBy:    adminId,
      adminName:      adminName,
      action:         `RESOLVED_${resolutionType}`,
      previousStatus: prevStatus,
      newStatus:      newStatus,
      notes:          resolutionNotes,
      metadata:       workerRuling
        ? { ...financials, workerPercent: workerRuling.workerPercent, originalGross: workerRuling.originalGross, jobCompleted: workerRuling.completed, cashCollected: cashCollected === true, amountToCollect: workerRuling.amountToCollect ?? null }
        : financials,
      timestamp:      new Date()
    });

    await dispute.save();

    // ── Notify disputer of resolution ───────────────────────────────────────
    const statusLabel = newStatus === 'DISMISSED' ? 'dismissed' : (newStatus === 'PARTIAL_SETTLEMENT' ? 'partially settled' : 'resolved');
    await _notifyDisputer(dispute, {
      title:   `Dispute ${statusLabel.charAt(0).toUpperCase() + statusLabel.slice(1)}`,
      message: `Admin has ${statusLabel} your dispute. ${resolutionNotes ? resolutionNotes.substring(0, 100) : ''}`
    });

    // ── AdminAuditLog ───────────────────────────────────────────────────────
    await AdminAuditLog.log({
      adminId:    adminId,
      adminName:  adminName,
      adminEmail: admin.email || '',
      adminRole:  admin.role || 'admin',
      action:     `DISPUTE_RESOLVED_${resolutionType}`,
      module:     'DISPUTE_MANAGEMENT',
      targetId:   dispute._id,
      targetModel:'Dispute',
      description:`Admin resolved dispute ${dispute._id} with ${resolutionType}`,
      metadata:   { disputeId: dispute._id, bookingDomain: dispute.bookingDomain, vendorBookingId: dispute.vendorBookingId, workerRequestId: dispute.workerRequestId, resolutionType, financials }
    });

    return {
      statusCode: 200,
      body: {
        success: true,
        data:    dispute,
        message: `Dispute ${newStatus} with resolution: ${resolutionType}`
      }
    };
  } catch (error) {
    console.error('[resolveDispute]', error);
    return { statusCode: 500, body: { success: false, message: 'Failed to resolve dispute' } };
  }
};

const resolveDispute = async (req, res) => {
  const result = await executeDisputeResolution({
    disputeId: req.params.id,
    admin: req.user,
    body: req.body
  });
  return res.status(result.statusCode).json(result.body);
};

// ─── Admin: Dismiss Dispute ───────────────────────────────────────────────────

/**
 * PATCH /api/admin/disputes/:id/dismiss
 */
const dismissDispute = async (req, res) => {
  // Delegates to resolveDispute logic with type = DISMISSED_NO_ACTION
  req.body.resolutionType  = 'DISMISSED_NO_ACTION';
  req.body.resolutionNotes = req.body.resolutionNotes || req.body.reason || 'Dispute dismissed by admin';
  return resolveDispute(req, res);
};

// ─── Admin: Escalate Priority ─────────────────────────────────────────────────

/**
 * PATCH /api/admin/disputes/:id/escalate
 */
const escalateDispute = async (req, res) => {
  try {
    const { id } = req.params;
    const admin   = req.user;
    const { priority, escalationNote } = req.body;

    const validPriorities = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'];
    if (!validPriorities.includes(priority)) {
      return res.status(400).json({ success: false, message: `priority must be one of: ${validPriorities.join(', ')}` });
    }

    const dispute = await Dispute.findById(id);
    if (!dispute) return res.status(404).json({ success: false, message: 'Dispute not found' });

    const prevPriority   = dispute.priority;
    dispute.priority     = priority;
    dispute.escalatedAt  = new Date();
    dispute.escalationNote = escalationNote || '';
    dispute.auditLog.push({
      performedBy:    admin.id || admin._id,
      adminName:      admin.name || admin.email || 'Admin',
      action:         'ESCALATED',
      previousStatus: prevPriority,
      newStatus:      priority,
      notes:          escalationNote || '',
      timestamp:      new Date()
    });
    await dispute.save();

    return res.status(200).json({ success: true, data: dispute, message: `Dispute priority updated to ${priority}` });
  } catch (err) {
    console.error('[escalateDispute]', err);
    return res.status(500).json({ success: false, message: 'Failed to escalate dispute' });
  }
};

// ─── Admin: Get Dispute Stats ─────────────────────────────────────────────────

/**
 * GET /api/admin/disputes/stats
 */
const getDisputeStats = async (req, res) => {
  try {
    const scope = await disputeScopeFilter(req.user);
    const [byStatus, byDomain, byPriority, total] = await Promise.all([
      Dispute.aggregate([{ $match: scope }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
      Dispute.aggregate([{ $match: scope }, { $group: { _id: '$bookingDomain', count: { $sum: 1 } } }]),
      Dispute.aggregate([{ $match: scope }, { $group: { _id: '$priority', count: { $sum: 1 } } }]),
      Dispute.countDocuments(scope)
    ]);

    return res.status(200).json({
      success: true,
      data: {
        total,
        byStatus:   byStatus.reduce((a, i) => { a[i._id] = i.count; return a; }, {}),
        byDomain:   byDomain.reduce((a, i) => { a[i._id] = i.count; return a; }, {}),
        byPriority: byPriority.reduce((a, i) => { a[i._id] = i.count; return a; }, {})
      }
    });
  } catch (err) {
    console.error('[getDisputeStats]', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch dispute stats' });
  }
};

// ─── Private Financial Helpers ────────────────────────────────────────────────

async function _notifyDisputer(dispute, { title, message }) {
  try {
    const roleModelMap = { FARMER: 'userId', VENDOR: 'vendorId', WORKER: 'workerId' };
    const recipientKey = roleModelMap[dispute.raisedByRole] || 'userId';
    await createNotification({
      [recipientKey]: dispute.raisedBy,
      type:           'dispute_update',
      title,
      message,
      relatedId:      dispute._id,
      relatedType:    'Dispute',
      data:           { disputeId: dispute._id, status: dispute.status }
    });
  } catch (e) { /* non-fatal */ }
}

/**
 * The most a dispute may still refund to the farmer: what they were charged/paid minus what was already refunded.
 * Returns null when the booking records no amount to check against (the refund cannot be verified).
 */
async function _refundCap(dispute) {
  if (dispute.bookingDomain === 'VENDOR_BOOKING' && dispute.vendorBookingId) {
    const b = await Booking.findById(dispute.vendorBookingId).select('finalAmount advancePaidAmount paymentStatus paymentMethod refundedAmount').lean();
    if (!b) return null;
    const charged = Math.max(Number(b.finalAmount) || 0, require('../../services/bookingSettlementService').getAdvancePaid(b) || 0);
    return charged > 0 ? Math.max(0, Math.round((charged - (Number(b.refundedAmount) || 0)) * 100) / 100) : null;
  }
  if (dispute.bookingDomain === 'WORKER_BOOKING' && dispute.workerRequestId) {
    const r = await WorkerBookingRequest.findById(dispute.workerRequestId).select('financialSnapshot refundAmount').lean();
    const charged = Number(r?.financialSnapshot?.totalPayable) || 0;
    return charged > 0 ? Math.max(0, Math.round((charged - (Number(r.refundAmount) || 0)) * 100) / 100) : null;
  }
  return null;
}

/** Tell the booking how much was refunded, so the automatic refund paths never refund the same money again. */
async function _recordRefundOnBooking(dispute, amount) {
  if (dispute.bookingDomain === 'VENDOR_BOOKING' && dispute.vendorBookingId) {
    await Booking.updateOne({ _id: dispute.vendorBookingId }, { $inc: { refundedAmount: amount } });
  } else if (dispute.bookingDomain === 'WORKER_BOOKING' && dispute.workerRequestId) {
    await WorkerBookingRequest.updateOne({ _id: dispute.workerRequestId }, [
      { $set: { refundAmount: { $round: [{ $add: [{ $ifNull: ['$refundAmount', 0] }, amount] }, 2] } } }
    ]);
  }
}

async function _creditFarmerWallet(dispute, amount, description) {
  // Determine farmerId from the booking domain
  let farmerId = null;

  if (dispute.bookingDomain === 'VENDOR_BOOKING' && dispute.vendorBookingId) {
    const booking = await Booking.findById(dispute.vendorBookingId).select('userId').lean();
    farmerId = booking?.userId;
  } else if (dispute.bookingDomain === 'WORKER_BOOKING' && dispute.workerRequestId) {
    const req = await WorkerBookingRequest.findById(dispute.workerRequestId).select('farmerId').lean();
    farmerId = req?.farmerId;
  } else if (dispute.raisedByRole === 'FARMER') {
    farmerId = dispute.raisedBy;
  }

  if (!farmerId) throw new Error('Cannot determine farmer for refund');

  // One refund per dispute, through the shared idempotent ledger: the balance moves at most once per key, so a retry
  // after a later failure can never pay twice, and concurrent updates are applied atomically ($inc), never overwritten.
  const refundKey = `dispute_refund_${dispute._id.toString()}`;
  const res = await ledger.applyOnce({
    ownerId: farmerId, ownerModel: 'User', amount, key: refundKey, reason: 'dispute_refund', referenceId: dispute._id
  });

  if (res.duplicate) {
    // Already paid on an earlier attempt: report what was actually paid, do not pay or notify again
    const paid = await WalletTransaction.findOne({ idempotencyKey: refundKey }).select('amount').lean();
    return { success: true, alreadyProcessed: true, refundAmount: paid?.amount ?? amount };
  }

  await _recordRefundOnBooking(dispute, amount);

  await ledger.recordPassbookOnce(refundKey, {
    userId:        farmerId,
    type:          'refund',
    amount,
    status:        'completed',
    paymentMethod: 'wallet',
    description,
    balanceBefore: res.balance - amount,
    balanceAfter:  res.balance,
    referenceId:   dispute._id.toString(),
    metadata:      { disputeId: dispute._id, bookingDomain: dispute.bookingDomain }
  });

  // Notify farmer
  await createNotification({
    userId:      farmerId,
    type:        'refund',
    title:       '₹ Refund Credited!',
    message:     `₹${amount} has been credited to your AgroYilt wallet. ${description}`,
    relatedId:   dispute._id,
    relatedType: 'Dispute',
    priority:    'high',
    pushData:    { type: 'refund', amount, link: '/user/wallet' }
  });

  // Socket update
  try {
    const { getIO } = require('../../sockets');
    const io = getIO();
    if (io) {
      const payload = { balance: res.balance, refundAmount: amount, type: 'credit', message: description };
      io.to(`user_${farmerId}`).emit('wallet_balance_updated', payload);
      io.to(`user:${farmerId}`).emit('wallet_balance_updated', payload);
    }
  } catch (e) { /* non-fatal */ }

  return { success: true, refundAmount: amount, newBalance: res.balance };
}

async function _applyWorkerPenaltyForDispute(dispute, amount, adminId, adminName) {
  if (dispute.bookingDomain !== 'WORKER_BOOKING') {
    throw new Error('Worker penalty can only be applied to WORKER_BOOKING disputes');
  }

  // Find the worker from the assignment or raiser
  let workerId = null;
  if (dispute.assignmentId) {
    const asgn = await IndWorkerAssignment.findById(dispute.assignmentId).select('workerId').lean();
    workerId = asgn?.workerId;
  } else if (dispute.raisedByRole === 'FARMER' && dispute.workerRequestId) {
    // Penalty applies to all workers — take first settled assignment's worker
    const asgn = await IndWorkerAssignment.findOne({
      parentRequestId: dispute.workerRequestId,
      assignmentStatus: { $ne: 'CANCELLED' }
    }).select('workerId').lean();
    workerId = asgn?.workerId;
  } else if (dispute.raisedByRole === 'WORKER') {
    workerId = dispute.raisedBy; // unlikely but safe
  }

  if (!workerId) throw new Error('Cannot determine worker for penalty');

  const { applyWorkerPenalty } = require('../../services/workerFinancialService');
  const penaltyEventId = `dispute_penalty_${dispute._id.toString()}`;
  await applyWorkerPenalty(
    workerId,
    dispute.workerRequestId || dispute.assignmentId,
    penaltyEventId,
    'dispute',
    `Admin penalty for dispute #${dispute._id}`,
    // exactly the amount the admin decided, even if automatic penalties are switched off
    { amount, manual: true }
  );

  // Notify worker
  await createNotification({
    workerId,
    type:        'penalty',
    title:       'Penalty Applied',
    message:     `A penalty of ₹${amount} has been applied to your wallet due to a dispute resolution.`,
    relatedId:   dispute._id,
    relatedType: 'Dispute',
    data:        { disputeId: dispute._id, amount }
  });
}

async function _handleCompletionOverride(dispute, adminId, adminName) {
  if (dispute.bookingDomain === 'VENDOR_BOOKING' && dispute.vendorBookingId) {
    // Mark vendor booking as completed
    const booking = await Booking.findById(dispute.vendorBookingId);
    if (!booking) throw new Error('Vendor booking not found for completion override');

    const nonCompletableStatuses = ['completed', 'cancelled', 'rejected', 'expired'];
    if (nonCompletableStatuses.includes(String(booking.status || '').toLowerCase())) {
      throw new Error(`Booking is already in ${booking.status} state; cannot override`);
    }

    // Service still open on the field (vendor reported "End OTP unavailable"): end it through the normal billing path
    // so the bill, GST and vendor payout are generated; payment collection then continues as usual.
    if (booking.status === 'in_progress' && ['RUNNING', 'PAUSED', 'STOPPED'].includes(booking.serviceTimer?.status)) {
      const forced = await require('../../services/endOtpDisputeService')
        .adminForceEndAndBill(booking._id, { adminId, adminName, disputeId: dispute._id });
      if (!forced) throw new Error('Booking changed state, please refresh and retry');
      return;
    }

    booking.status       = 'completed';
    booking.completedAt  = new Date();
    booking.adminOverride = true;
    booking.adminOverrideNote = `Admin completion override — Dispute #${dispute._id}`;
    await booking.save();
    // the job is over: the vendor can take new requests again
    if (booking.vendorId) await require('../../services/bookingSettlementService').releaseVendorIfIdle(booking.vendorId, booking._id);

  } else if (dispute.bookingDomain === 'WORKER_BOOKING') {
    if (dispute.workerRequestId) {
      const parentReq = await WorkerBookingRequest.findById(dispute.workerRequestId).select('status').lean();
      const parentStatus = String(parentReq?.status || '').toLowerCase();
      if (['completed', 'cancelled', 'rejected', 'expired'].includes(parentStatus)) {
        throw new Error(`Booking is already in ${parentReq.status} state; cannot override`);
      }
    }

    const assignmentFilter = { parentRequestId: dispute.workerRequestId, assignmentStatus: { $ne: 'CANCELLED' } };
    if (dispute.assignmentId) assignmentFilter._id = dispute.assignmentId;

    const assignments = await IndWorkerAssignment.find(assignmentFilter);
    if (!assignments.length) throw new Error('No active assignments found for completion override');

    const settlementSvc = require('../../services/workerSettlementService');
    const IndAssign = require('../../models/IndWorkerAssignment');
    let overriddenCount = 0;
    for (const asgn of assignments) {
      // Atomic claim: only an open assignment can be force-completed, and only once.
      const claimed = await IndAssign.findOneAndUpdate(
        { _id: asgn._id, assignmentStatus: 'CONFIRMED', completionStatus: { $ne: 'OTP_VERIFIED' } },
        {
          $set: { completionStatus: 'OTP_VERIFIED', completionOtpVerifiedAt: new Date(), workCompletedAt: new Date() },
          $push: { auditLog: { at: new Date(), actor: 'admin', actorId: adminId || null, event: 'admin_completion_override', meta: { disputeId: dispute._id, note: `Admin override — Dispute #${dispute._id}` } } }
        },
        { new: true }
      );
      if (!claimed) continue; // already completed / settled / cancelled — nothing to override
      overriddenCount += 1;
      const r = await settlementSvc.settleAssignment(asgn._id);
      if (r.error) console.error('[completionOverride settlement]', r.error.message);
    }
    if (overriddenCount === 0) {
      throw new Error('No open worker assignment left to complete; booking is already completed or cancelled.');
    }

    // advance the parent (and pay the reserve refund) exactly once, via the shared path
    try {
      await settlementSvc.finishParent(dispute.workerRequestId);
    } catch (e) { console.warn('[completionOverride finishParent]', e.message); }
  }
}

async function _cancelBookingForDispute(dispute, adminId, adminName, reason) {
  if (dispute.bookingDomain === 'VENDOR_BOOKING' && dispute.vendorBookingId) {
    const booking = await Booking.findById(dispute.vendorBookingId);
    if (!booking) throw new Error('Vendor booking not found');
    if (['completed', 'cancelled', 'rejected', 'expired'].includes(String(booking.status || '').toLowerCase())) {
      throw new Error(`Cannot cancel booking in ${booking.status} state`);
    }
    // Same clean-up as every other cancel: one atomic status change, stop a running timer, close open vendor alerts, free the vendor
    const settlementSvc = require('../../services/bookingSettlementService');
    const cancelled = await Booking.findOneAndUpdate(
      { _id: booking._id, status: { $nin: ['completed', 'cancelled', 'rejected', 'expired'] } },
      { $set: { status: 'cancelled', cancelledAt: new Date(), cancelledBy: 'admin', cancellationReason: reason || `Admin cancelled — Dispute #${dispute._id}` } },
      { new: true }
    );
    if (!cancelled) throw new Error('Booking changed state, please refresh and retry');
    if (cancelled.serviceTimer && ['RUNNING', 'PAUSED'].includes(cancelled.serviceTimer.status)) {
      settlementSvc.closeServiceTimer(cancelled, new Date(), 'STOPPED');
      await cancelled.save();
    }
    await settlementSvc.expireOpenRequests(cancelled._id, 'CANCELLED');
    if (cancelled.vendorId) await settlementSvc.releaseVendorIfIdle(cancelled.vendorId, cancelled._id);

  } else if (dispute.bookingDomain === 'WORKER_BOOKING' && dispute.workerRequestId) {
    const reqDoc = await WorkerBookingRequest.findById(dispute.workerRequestId).select('status').lean();
    if (!reqDoc) throw new Error('Worker booking request not found');
    if (['completed', 'cancelled', 'rejected', 'expired'].includes(String(reqDoc.status || '').toLowerCase())) {
      throw new Error(`Cannot cancel booking in ${reqDoc.status} state`);
    }
    // Cancel all active assignments
    await IndWorkerAssignment.updateMany(
      { parentRequestId: dispute.workerRequestId, assignmentStatus: { $in: ['CONFIRMED', 'JOURNEY_STARTED', 'ARRIVED'] } },
      { assignmentStatus: 'CANCELLED', updatedAt: new Date() }
    );
    const cancelNote = reason || `Admin cancelled — Dispute #${dispute._id}`;
    const parent = await WorkerBookingRequest.findByIdAndUpdate(dispute.workerRequestId, {
      status:            'cancelled',
      cancellationReason: cancelNote
    }, { new: true }).select('finalBookingId finalBookingIds').lean();
    // the farmer's booking records for this request must show it too, not stay open beside a cancelled request
    const linkedIds = [parent?.finalBookingId, ...(parent?.finalBookingIds || [])].filter(Boolean);
    await Booking.updateMany(
      { $or: [{ workerRequestId: dispute.workerRequestId }, ...(linkedIds.length ? [{ _id: { $in: linkedIds } }] : [])], status: { $nin: ['completed', 'cancelled', 'rejected', 'expired'] } },
      { $set: { status: 'cancelled', cancelledAt: new Date(), cancelledBy: 'admin', cancellationReason: cancelNote } }
    );
  }
}

// ─── Admin: Team member was paid (team THEKA) ─────────────────────────────────

/**
 * PATCH /api/admin/disputes/:id/member-payout-paid   { note }
 * Support called the Team Leader and the member and confirmed the member got their share: the payment is closed
 * without the member's code (the leader's held money is released) and the dispute is resolved.
 */
const markMemberPayoutPaid = async (req, res) => {
  try {
    const admin = req.user || {};
    const note = String((req.body || {}).note || '').trim().slice(0, 1000);
    if (!note) return res.status(400).json({ success: false, message: 'Write how you confirmed the payment (e.g. called both, member confirmed).' });

    const dispute = await Dispute.findById(req.params.id);
    if (!dispute) return res.status(404).json({ success: false, message: 'Dispute not found' });
    const payouts = require('../../services/memberPayoutService');
    const payout = await payouts.forDispute(dispute);
    if (!payout) return res.status(404).json({ success: false, message: 'This dispute has no team member payment.' });

    const adminId = admin.id || admin._id;
    const adminName = admin.name || admin.email || 'Admin';
    const wasPaid = payout.status === 'PAID';
    const done = await payouts.confirmByAdmin({ payoutId: payout._id });

    const terminal = ['RESOLVED', 'DISMISSED', 'PARTIAL_SETTLEMENT', 'resolved', 'dismissed'];
    const prevStatus = dispute.status;
    if (!terminal.includes(dispute.status)) {
      dispute.status = 'RESOLVED';
      dispute.resolutionType = 'CUSTOM_RESOLUTION';
      dispute.resolutionNotes = note;
      dispute.resolvedBy = adminId;
      dispute.resolvedAt = new Date();
    }
    dispute.internalTags = [...new Set([...(dispute.internalTags || []), 'MEMBER_PAYOUT_CONFIRMED_BY_ADMIN'])];
    dispute.auditLog.push({
      performedBy: adminId, adminName, action: 'MEMBER_PAYOUT_MARKED_PAID', previousStatus: prevStatus, newStatus: dispute.status,
      notes: note, metadata: { payoutId: done._id, amount: done.amount, alreadyPaid: wasPaid }, timestamp: new Date()
    });
    await dispute.save();

    await AdminAuditLog.log({
      adminId, adminName, adminEmail: admin.email || '', adminRole: admin.role || 'admin',
      action: 'DISPUTE_MEMBER_PAYOUT_MARKED_PAID', module: 'DISPUTE_MANAGEMENT', targetId: dispute._id, targetModel: 'Dispute',
      description: `Admin confirmed ₹${done.amount} paid by the Team Leader to a team member (dispute ${dispute._id})`,
      metadata: { disputeId: dispute._id, payoutId: done._id, amount: done.amount, note }
    });

    return res.status(200).json({
      success: true,
      message: wasPaid ? 'This payment was already confirmed. The dispute is closed.' : `₹${done.amount} recorded as paid to the member. The dispute is closed.`,
      data: { payoutId: done._id, status: done.status, amount: done.amount }
    });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, message: error.message });
    console.error('[markMemberPayoutPaid]', error);
    return res.status(500).json({ success: false, message: 'Failed to record the member payment' });
  }
};

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  raiseDispute,
  addEvidence,
  getMyDisputes,
  getAdminDisputes,
  getAdminDisputeById,
  startReview,
  resolveDispute,
  dismissDispute,
  escalateDispute,
  getDisputeStats,
  markMemberPayoutPaid,
  executeDisputeResolution,
  attachRaisers,
  computeRefundCap: _refundCap,
  // exported for tests
  _cancelBookingForDispute,
  _handleCompletionOverride
};

