'use strict';

/**
 * workerAssignmentController.js
 *
 * Unified Worker Lifecycle Controller for IndWorkerAssignment documents.
 * Handles journey start, live location updates, arrival, visit OTP,
 * work submission proof, completion OTP, and worker wallet settlement.
 */

const IndWorkerAssignment   = require('../../models/IndWorkerAssignment');
const IndWorkerExtension    = require('../../models/IndWorkerExtension');
const WorkerBookingRequest  = require('../../models/WorkerBookingRequest');
const Worker                = require('../../models/Worker');
const User                  = require('../../models/User');
const Booking               = require('../../models/Booking');
const Wallet                = require('../../models/Wallet');
const WalletTransaction     = require('../../models/WalletTransaction');
const Transaction           = require('../../models/Transaction');
const Notification          = require('../../models/Notification');
const crypto                = require('crypto');
const { getIO }             = require('../../sockets');

const mongoose              = require('mongoose');

const { sendNotificationToUser, sendNotificationToWorker } = require('../../services/firebaseAdmin');

/** Emit socket event safely */
const emitSafe = (room, event, data) => {
  try {
    const io = getIO();
    if (io) {
      io.to(room).emit(event, data);
    }
  } catch (e) {
    console.warn('[Socket] emit failed (non-fatal):', e.message);
  }
};

/** Create Notification helper */
const notify = async ({ recipientType, recipientId, type, title, message, relatedId, relatedType, data }) => {
  try {
    const deepLink = data?.link || (
      recipientType === 'user'
        ? (relatedId ? `/user/farmer-worker-request/${relatedId}/track` : '/user/my-bookings')
        : (relatedId ? `/worker/job/${relatedId}` : '/worker/jobs')
    );

    const notifDoc = {
      type,
      title,
      message,
      relatedId,
      relatedType,
      data: { ...(data || {}), link: deepLink }
    };
    if (recipientType === 'user')   notifDoc.userId   = recipientId;
    if (recipientType === 'worker') notifDoc.workerId = recipientId;
    
    let notif = null;
    try {
      notif = await Notification.create(notifDoc);
    } catch (dbErr) {
      console.warn('[Notification DB create error - non-fatal]:', dbErr?.message);
    }

    const payload = notif ? (notif.toObject ? notif.toObject() : notif) : {
      ...notifDoc,
      _id: new mongoose.Types.ObjectId(),
      createdAt: new Date()
    };

    const broadcastPayload = {
      ...payload,
      link: deepLink,
      ...(data || {})
    };

    const idStr = recipientId.toString();
    const rooms = recipientType === 'user'
      ? [`user_${idStr}`, `user:${idStr}`]
      : [`worker_${idStr}`, `worker:${idStr}`];

    rooms.forEach(room => {
      emitSafe(room, 'notification', broadcastPayload);
      if (type) {
        emitSafe(room, type, broadcastPayload);
      }
      if (recipientType === 'user') {
        emitSafe(room, 'userNotificationsUpdated', { unreadCountIncrement: 1, notificationId: payload._id });
      } else if (recipientType === 'worker') {
        emitSafe(room, 'workerNotificationsUpdated', { unreadCountIncrement: 1, notificationId: payload._id });
      }
    });

    // FCM Push Notification Fallback
    try {
      if (recipientType === 'worker') {
        sendNotificationToWorker(recipientId, {
          title: title || 'AgroYilt Work Update',
          body: message || '',
          data: {
            type: type || 'notification',
            requestId: String(relatedId || ''),
            link: deepLink
          }
        }).catch(fcmErr => {
          if (process.env.NODE_ENV !== 'test') {
            console.warn('[FCM Worker Notify Non-fatal]:', fcmErr?.message);
          }
        });
      } else if (recipientType === 'user') {
        sendNotificationToUser(recipientId, {
          title: title || 'AgroYilt Update',
          body: message || '',
          data: {
            type: type || 'notification',
            requestId: String(relatedId || ''),
            link: deepLink
          }
        }).catch(fcmErr => {
          if (process.env.NODE_ENV !== 'test') {
            console.warn('[FCM User Notify Non-fatal]:', fcmErr?.message);
          }
        });
      }
    } catch (fcmSyncErr) {
      console.warn('[FCM Sync Notify Non-fatal]:', fcmSyncErr?.message);
    }
  } catch (e) {
    console.warn('[Notification] creation failed (non-fatal):', e.message);
  }
};

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────────
const { verifyOtp, stampOtp } = require('../../services/assignmentOtpService');
const extSvc = require('../../services/workerExtensionService');
const breakSvc = require('../../services/workerBreakService');
const settlement = require('../../services/workerSettlementService');
const { issueOtp } = require('../../utils/otpUtil');

const VISIT_OTP_TTL_MS = 6 * 60 * 60 * 1000;

/** Booked start / journey window / Start-OTP window of this assignment (or DAILY day), by server time. */
/**
 * Keeps the worker job's Booking record in step with its assignment, so the admin Bookings cards (which count Booking
 * statuses) show Accepted / In Progress while the job runs, not only Completed at the end. Best effort: it never blocks the
 * worker's action, and it never moves a finished or cancelled booking.
 */
const syncBookingStatus = async (assignment, status) => {
  try {
    if (!assignment?.legacyBookingId) return;
    await Booking.updateOne({ _id: assignment.legacyBookingId, status: { $nin: ['completed', 'cancelled', 'rejected'] } }, { $set: { status } });
  } catch (e) { console.error('[syncBookingStatus]', e.message); }
};

const startWindowsFor = async (assignment, dayIdx) => {
  const { computeStartWindows } = require('../../services/workerScheduleService');
  const { getWorkerFinancialSettings } = require('../../services/workerFinancialService');
  const parent = await WorkerBookingRequest.findById(assignment.parentRequestId).select('scheduledDate startDate startTime reportingTime bookingType');
  if (!parent) return null;
  return computeStartWindows(parent, assignment, dayIdx, await getWorkerFinancialSettings());
};
const { formatAppTime } = require('../../services/workerScheduleService');

const nextDayLog = (dayNumber) => {
  const v = issueOtp(48 * 60 * 60 * 1000);
  return {
    dayNumber, date: new Date(), journeyStatus: 'NOT_STARTED',
    visitOtpCode: v.code, visitOtpHash: v.hash, visitOtpStatus: 'PENDING', visitOtpExpiresAt: v.expiresAt, visitOtpAttempts: 0,
    workStatus: 'NOT_STARTED'
  };
};

exports._nextDayLog = nextDayLog;

const { managedOfflineMembers, actingWorkerId } = require('../../services/offlineMemberProxy');

const audit = settlement.audit;

const OTP_ERRORS = {
  locked:     [429, 'Too many invalid attempts. Ask the farmer to generate a new OTP.'],
  expired:    [410, 'This OTP has expired. Ask the farmer to generate a new one.'],
  not_found:  [404, 'Assignment not found.'],
  bad_format: [400, 'OTP must be a 4-digit code.']
};
const sendOtpFailure = (res, r, label) => {
  if (r.status === 'invalid') return res.status(400).json({ success: false, message: `Invalid ${label}. Attempts left: ${r.attemptsLeft}` });
  const [code, message] = OTP_ERRORS[r.status] || [400, 'OTP verification failed.'];
  return res.status(code).json({ success: false, message });
};

/**
 * GET /api/worker/assignments/:id
 * Single assignment. Authorization is role-aware; the model's default-deny serializer strips OTP secrets.
 */
exports.getAssignmentDetails = async (req, res) => {
  try {
    const assignmentId = req.params.id;
    const callerId = String(req.user._id);
    const role = String(req.userRole || '').toUpperCase();

    if (!mongoose.Types.ObjectId.isValid(assignmentId)) {
      return res.status(404).json({ success: false, message: 'Assignment not found.' });
    }
    const assignment = await IndWorkerAssignment.findById(assignmentId)
      .populate('farmerId', 'name phone profilePicture address')
      .populate('parentRequestId');

    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found.' });
    }

    const farmerRef = assignment.farmerId && assignment.farmerId._id ? assignment.farmerId._id : assignment.farmerId;
    const isAssignedWorker = role === 'WORKER' && String(assignment.workerId) === callerId;
    const isTeamLeader = role === 'WORKER' && assignment.teamLeaderId && String(assignment.teamLeaderId) === callerId;
    const isFarmer = role === 'USER' && String(farmerRef) === callerId;
    const isAdmin = ['ADMIN', 'SUPER_ADMIN'].includes(role);

    if (!isAssignedWorker && !isTeamLeader && !isFarmer && !isAdmin) {
      return res.status(403).json({ success: false, message: 'Unauthorized access to assignment.' });
    }

    const assignmentData = assignment.toObject();
    const { buildWorkerPaymentSummary } = require('../../services/workerFinancialService');
    assignmentData.paymentSummary = buildWorkerPaymentSummary(assignment);

    if (isAssignedWorker || isTeamLeader) {
      const isCash = Boolean(assignment.isCashBooking) || assignment.paymentMethod === 'cash' || assignment.parentRequestId?.paymentMethod === 'cash';
      if (isCash) {
        const { buildWorkerCashCollection } = require('../../services/workerFinancialService');
        const parent = assignment.parentRequestId && typeof assignment.parentRequestId === 'object' ? assignment.parentRequestId : null;
        const exts = await IndWorkerExtension.find({ parentRequestId: parent?._id || assignment.parentRequestId, status: 'CONFIRMED' });
        assignmentData.cashCollection = buildWorkerCashCollection(assignment, parent, exts);
        assignmentData.cashToCollect = assignmentData.cashCollection.totalToCollect;
      }

      // workers never see what the farmer paid in total, platform fees or other workers' offers
      if (assignmentData.parentRequestId && typeof assignmentData.parentRequestId === 'object') {
        ['financialSnapshot', 'razorpayOrderId', 'razorpayPaymentId', 'paymentOrders', 'workerOffers', 'refundAmount', 'auditLog']
          .forEach(k => delete assignmentData.parentRequestId[k]);
      }
    }
    if (isFarmer) {
      // the farmer does not see the worker's commission / net earning
      ['commissionRate', 'commissionAmount', 'netEarning', 'settlementTransactionId'].forEach(k => delete assignmentData[k]);
      delete assignmentData.paymentSummary;
    }

    return res.json({ success: true, data: assignmentData });
  } catch (err) {
    console.error('[getAssignmentDetails]', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch assignment details.' });
  }
};

/**
 * GET /api/worker/assignments/my-assignments
 */
exports.getMyAssignments = async (req, res) => {
  try {
    const workerId = req.user._id;
    const { status } = req.query;

    // a Team Leader also sees the jobs of the offline members they manage
    const members = await managedOfflineMembers(workerId);
    const nameOf = new Map(members.map(m => [String(m._id), m.name]));
    const filter = { workerId: { $in: [workerId, ...members.map(m => m._id)] } };
    if (status) {
      filter.assignmentStatus = String(status);
    }

    const assignments = await IndWorkerAssignment.find(filter)
      .populate('farmerId', 'name phone profilePicture')
      .populate('parentRequestId', 'workTitle workDescription scheduledDate startTime endTime location rateUnit minRate maxRate')
      .sort({ createdAt: -1 });

    return res.json({
      success: true,
      data: assignments.map(a => {
        const forMember = nameOf.get(String(a.workerId));
        if (!forMember) return a;
        return { ...a.toObject(), offlineMember: { id: a.workerId, name: forMember } };
      })
    });
  } catch (err) {
    console.error('[getMyAssignments]', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch assignments.' });
  }
};

/**
 * POST /api/worker/assignments/:id/start-journey   (also DAILY start-day)
 */
exports.startJourney = async (req, res) => {
  try {
    const assignmentId = req.params.id;
    const workerId = await actingWorkerId(req); // an offline member's Team Leader acts for them

    const current = await IndWorkerAssignment.findOne({ _id: assignmentId, workerId, assignmentStatus: 'CONFIRMED' });
    if (!current) {
      return res.status(404).json({ success: false, message: 'Assignment not found or not in confirmed state.' });
    }
    if (current.journeyStatus === 'JOURNEY_STARTED' || current.journeyStatus === 'ARRIVED') {
      return res.json({ success: true, message: 'Journey already started.', data: current });
    }

    // not hours/days ahead: the farmer would see "on the way" and live location far too early
    const windows = await startWindowsFor(current, current.currentDayIndex || 1);
    if (windows?.journeyOpensAt && Date.now() < windows.journeyOpensAt.getTime()) {
      return res.status(409).json({
        success: false, code: 'TOO_EARLY',
        message: `You can start your journey from ${formatAppTime(windows.journeyOpensAt)}.`,
        data: { journeyOpensAt: windows.journeyOpensAt, startAt: windows.startAt }
      });
    }

    const now = new Date();
    // The visit OTP the farmer will read out is issued NOW (journey start), not at booking time: an OTP minted at
    // confirmation would have expired long before the worker arrives.
    const visit = issueOtp(VISIT_OTP_TTL_MS);
    const assignment = await IndWorkerAssignment.findOneAndUpdate(
      { _id: assignmentId, workerId, assignmentStatus: 'CONFIRMED', journeyStatus: 'NOT_STARTED' },
      {
        $set: {
          journeyStatus: 'JOURNEY_STARTED', journeyStartedAt: now,
          visitOtpCode: visit.code, visitOtpHash: visit.hash, visitOtpExpiresAt: visit.expiresAt, visitOtpAttempts: 0
        }
      },
      { new: true }
    );
    if (!assignment) {
      const again = await IndWorkerAssignment.findById(assignmentId);
      return res.json({ success: true, message: 'Journey already started.', data: again });
    }
    await syncBookingStatus(assignment, 'journey_started');

    if (assignment.bookingType === 'DAILY') {
      const dayIdx = assignment.currentDayIndex || 1;
      const upd = await IndWorkerAssignment.updateOne(
        { _id: assignmentId, dailyLogs: { $elemMatch: { dayNumber: dayIdx, visitOtpStatus: 'PENDING' } } },
        {
          $set: {
            'dailyLogs.$.journeyStatus': 'JOURNEY_STARTED', 'dailyLogs.$.journeyStartedAt': now,
            'dailyLogs.$.visitOtpCode': visit.code, 'dailyLogs.$.visitOtpHash': visit.hash,
            'dailyLogs.$.visitOtpExpiresAt': visit.expiresAt, 'dailyLogs.$.visitOtpAttempts': 0
          }
        }
      );
      if (upd.matchedCount === 0) {
        const exists = await IndWorkerAssignment.exists({ _id: assignmentId, 'dailyLogs.dayNumber': dayIdx });
        if (!exists) {
          const log = nextDayLog(dayIdx);
          log.journeyStatus = 'JOURNEY_STARTED'; log.journeyStartedAt = now;
          log.visitOtpCode = visit.code; log.visitOtpHash = visit.hash; log.visitOtpExpiresAt = visit.expiresAt;
          await IndWorkerAssignment.updateOne({ _id: assignmentId, 'dailyLogs.dayNumber': { $ne: dayIdx } }, { $push: { dailyLogs: log } });
        }
      }
    }
    await settlement.syncParentProgress(assignment.parentRequestId);

    for (const room of [`booking_req:${assignment.parentRequestId}`, `booking_req_${assignment.parentRequestId}`]) {
      const p = {
        requestId: assignment.parentRequestId, assignmentId: assignment._id, workerId: assignment.workerId,
        journeyStatus: 'JOURNEY_STARTED', dayNumber: assignment.bookingType === 'DAILY' ? (assignment.currentDayIndex || 1) : null,
        serverTimestamp: new Date()
      };
      emitSafe(room, 'assignment_journey_started', p);
      emitSafe(room, 'worker_journey_started', p);
    }

    await notify({
      recipientType: 'user', recipientId: assignment.farmerId, type: 'worker_journey_started',
      title: 'Worker is on the way!', message: 'Worker has started journey towards your farm.',
      relatedId: assignment.parentRequestId, relatedType: 'WorkerBookingRequest', data: { assignmentId: assignment._id }
    });

    return res.json({ success: true, message: 'Journey started successfully.', data: assignment });
  } catch (err) {
    console.error('[startJourney]', err);
    return res.status(500).json({ success: false, message: 'Failed to start journey.' });
  }
};

/**
 * POST /api/worker/assignments/:id/arrived
 */
exports.markArrived = async (req, res) => {
  try {
    const assignmentId = req.params.id;
    const workerId = await actingWorkerId(req); // an offline member's Team Leader acts for them

    const current = await IndWorkerAssignment.findOne({ _id: assignmentId, workerId, assignmentStatus: 'CONFIRMED' });
    if (!current) {
      return res.status(404).json({ success: false, message: 'Assignment not found or not in confirmed state.' });
    }
    if (current.journeyStatus === 'ARRIVED') {
      return res.json({ success: true, message: 'Already marked as arrived.', data: current });
    }
    if (current.journeyStatus !== 'JOURNEY_STARTED') {
      return res.status(409).json({ success: false, message: 'Start your journey before marking arrival.' });
    }

    const now = new Date();
    const assignment = await IndWorkerAssignment.findOneAndUpdate(
      { _id: assignmentId, workerId, assignmentStatus: 'CONFIRMED', journeyStatus: 'JOURNEY_STARTED' },
      { $set: { journeyStatus: 'ARRIVED', arrivedAt: now } },
      { new: true }
    );
    if (!assignment) {
      return res.json({ success: true, message: 'Already marked as arrived.', data: await IndWorkerAssignment.findById(assignmentId) });
    }
    await syncBookingStatus(assignment, 'visited');
    if (assignment.bookingType === 'DAILY') {
      await IndWorkerAssignment.updateOne(
        { _id: assignmentId, 'dailyLogs.dayNumber': assignment.currentDayIndex || 1 },
        { $set: { 'dailyLogs.$.journeyStatus': 'ARRIVED', 'dailyLogs.$.arrivedAt': now } }
      );
    }

    for (const room of [`booking_req:${assignment.parentRequestId}`, `booking_req_${assignment.parentRequestId}`]) {
      const p = {
        requestId: assignment.parentRequestId, assignmentId: assignment._id, workerId: assignment.workerId,
        journeyStatus: 'ARRIVED', dayNumber: assignment.bookingType === 'DAILY' ? (assignment.currentDayIndex || 1) : null,
        serverTimestamp: new Date()
      };
      emitSafe(room, 'assignment_arrived', p);
      emitSafe(room, 'worker_arrived', p);
    }
    await notify({
      recipientType: 'user', recipientId: assignment.farmerId, type: 'worker_arrived',
      title: 'Worker has arrived!', message: 'Worker has arrived at your farm. Please provide the Visit OTP to begin work.',
      relatedId: assignment.parentRequestId, relatedType: 'WorkerBookingRequest', data: { assignmentId: assignment._id }
    });

    return res.json({ success: true, message: 'Marked arrived at farm. Please ask farmer for Visit OTP.', data: assignment });
  } catch (err) {
    console.error('[markArrived]', err);
    return res.status(500).json({ success: false, message: 'Failed to mark arrival.' });
  }
};

/**
 * Late-arrival penalty: HOURLY against the booked start, DAILY per day against the reporting time (bookings without
 * one are not checked). One mechanism only: the wallet/dues penalty (never also netEarning).
 */
const applyLatePenalty = async (assignment, { dayIdx = null, startedAt } = {}) => {
  try {
    const { getWorkerFinancialSettings, applyWorkerPenalty, computeWorkerPenalty } = require('../../services/workerFinancialService');
    const settings = await getWorkerFinancialSettings();
    if (!settings.workerPenaltyEnabled) return;
    const windows = await startWindowsFor(assignment, dayIdx || 1);
    if (!windows?.startAt) return;

    const diffMins = Math.floor((new Date(startedAt).getTime() - windows.startAt.getTime()) / 60000);
    const freeMins = Number(settings.workerPenaltyFreeMinutes) || 0;
    if (diffMins <= freeMins) return;

    const isDaily = dayIdx !== null;
    // DAILY: a day's pay is the daily rate; HOURLY: the job's pay
    const pay = isDaily ? Number(assignment.agreedRate) || 0 : Number(assignment.grossAmount) || 0;
    const amount = computeWorkerPenalty(settings, { grossAmount: pay, lateMinutes: diffMins - freeMins });
    if (!(amount > 0)) return;

    if (!isDaily) {
      const claimed = await IndWorkerAssignment.findOneAndUpdate(
        { _id: assignment._id, 'latePenalty.applied': { $ne: true } },
        { $set: { latePenalty: { applied: true, amount, minutesLate: diffMins, ruleType: settings.workerPenaltyType, appliedAt: new Date() } } },
        { new: true }
      );
      if (!claimed) return; // somebody already applied it
    }
    // the event id makes each job (HOURLY) / each day (DAILY) charge at most once
    await applyWorkerPenalty(assignment.workerId, assignment.legacyBookingId,
      isDaily ? `late_pen_${assignment._id}_d${dayIdx}` : `late_pen_${assignment._id}`, 'late_arrival',
      `Late arrival by ${diffMins} minutes (grace: ${freeMins}m)${isDaily ? ` on day ${dayIdx}` : ''}`, { amount });
  } catch (penErr) {
    console.warn('[Late penalty check error - non-fatal]:', penErr.message);
  }
};

/**
 * POST /api/worker/assignments/:id/verify-visit-otp   (also DAILY)
 */
exports.verifyVisitOtp = async (req, res) => {
  try {
    const assignmentId = req.params.id;
    const workerId = await actingWorkerId(req); // an offline member's Team Leader acts for them
    const { otp } = req.body || {};

    if (!otp) {
      return res.status(400).json({ success: false, message: 'OTP is required.' });
    }

    const assignment = await IndWorkerAssignment.findOne({ _id: assignmentId, workerId, assignmentStatus: 'CONFIRMED' });
    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found.' });
    }

    const isDaily = assignment.bookingType === 'DAILY';
    const dayIdx = assignment.currentDayIndex || 1;
    const log = isDaily ? assignment.dailyLogs?.find(l => l.dayNumber === dayIdx) : null;
    if (isDaily && !log) {
      return res.status(400).json({ success: false, message: `Day ${dayIdx} attendance has not started yet.` });
    }

    const alreadyVerified = isDaily ? log.visitOtpStatus === 'VERIFIED' : assignment.visitOtpStatus === 'VERIFIED';
    if (alreadyVerified) {
      return res.json({ success: true, message: isDaily ? `Day ${dayIdx} Visit OTP already verified.` : 'Visit OTP already verified.', data: assignment });
    }

    // sequence + schedule: must be travelling/arrived, and the scheduled day must have begun
    if (!['JOURNEY_STARTED', 'ARRIVED'].includes(assignment.journeyStatus)) {
      return res.status(409).json({ success: false, message: 'Start your journey before verifying the visit OTP.' });
    }
    const windows = await startWindowsFor(assignment, isDaily ? dayIdx : 1);
    if (!windows || (windows.startOtpOpensAt && Date.now() < windows.startOtpOpensAt.getTime())) {
      return res.status(409).json({
        success: false, code: 'TOO_EARLY',
        message: windows?.startOtpOpensAt ? `Work can start from ${formatAppTime(windows.startOtpOpensAt)}.` : 'Work cannot be started yet.',
        data: windows ? { startOtpOpensAt: windows.startOtpOpensAt, startAt: windows.startAt } : null
      });
    }

    const now = new Date();
    const verifiedSet = isDaily
      ? {
          visitOtpStatus: 'VERIFIED', visitOtpVerifiedAt: now, workStatus: 'IN_PROGRESS', workStartedAt: now, journeyStatus: 'ARRIVED',
          'dailyLogs.$.workStatus': 'IN_PROGRESS', 'dailyLogs.$.workStartedAt': now, 'dailyLogs.$.journeyStatus': 'ARRIVED'
        }
      : { workStatus: 'IN_PROGRESS', workStartedAt: now, journeyStatus: 'ARRIVED' };

    const result = await verifyOtp({ assignmentId, workerId, kind: 'visit', dayNumber: isDaily ? dayIdx : null, otp, verifiedSet });
    if (result.status === 'already') {
      return res.json({ success: true, message: 'Visit OTP already verified.', data: await IndWorkerAssignment.findById(assignmentId) });
    }
    if (result.status !== 'verified') return sendOtpFailure(res, result, 'OTP');

    const verified = result.assignment;
    await syncBookingStatus(verified, 'in_progress');
    await applyLatePenalty(verified, isDaily ? { dayIdx, startedAt: now } : { startedAt: verified.visitOtpVerifiedAt || now });
    await settlement.syncParentProgress(verified.parentRequestId);

    for (const room of [`booking_req:${verified.parentRequestId}`, `booking_req_${verified.parentRequestId}`]) {
      const p = {
        requestId: verified.parentRequestId, assignmentId: verified._id, workerId: verified.workerId,
        ...(isDaily ? { dayNumber: dayIdx } : {}), visitOtpStatus: 'VERIFIED', workStatus: 'IN_PROGRESS', journeyStatus: 'IN_PROGRESS',
        workStartedAt: verified.workStartedAt || new Date(),
        serverTimestamp: new Date()
      };
      emitSafe(room, 'assignment_visit_otp_verified', p);
      emitSafe(room, 'worker_otp_verified', p);
      emitSafe(room, 'worker_work_started', p);
    }

    return res.json({
      success: true,
      message: isDaily ? `Day ${dayIdx} Visit OTP verified! Work is in progress.` : 'Visit OTP verified! Work is now in progress.',
      data: await IndWorkerAssignment.findById(assignmentId)
    });
  } catch (err) {
    console.error('[verifyVisitOtp]', err);
    return res.status(500).json({ success: false, message: 'Failed to verify visit OTP.' });
  }
};

/**
 * POST /api/worker/assignments/:id/submit-proof
 */
exports.submitProof = async (req, res) => {
  try {
    const assignmentId = req.params.id;
    const workerId = await actingWorkerId(req); // an offline member's Team Leader acts for them
    const { fileUrl, publicId, notes } = req.body || {};

    if (fileUrl !== undefined && fileUrl !== null && (typeof fileUrl !== 'string' || fileUrl.length > 2048 || !/^https?:\/\//i.test(fileUrl))) {
      return res.status(400).json({ success: false, message: 'fileUrl must be an http(s) URL.' });
    }

    const existing = await IndWorkerAssignment.findOne({ _id: assignmentId, workerId, assignmentStatus: 'CONFIRMED' });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Assignment not found.' });
    }
    if (existing.visitOtpStatus !== 'VERIFIED') {
      return res.status(400).json({ success: false, message: 'Visit OTP must be verified before submitting work proof.' });
    }
    // team THEKA (one price for one task): the leader stops the work for the whole team
    const teamSvc = require('../../services/teamThekaService');
    const teamParent = await teamSvc.teamContractOf(existing);
    if (teamParent && !teamSvc.isLeaderJob(existing, teamParent)) {
      return res.status(409).json({ success: false, message: 'Your Team Leader stops the work for the whole team when the task is done.' });
    }

    // a break still running ends at Stop Work, so it is never priced as work
    if (existing.bookingType === 'DAILY' && existing.workStatus === 'IN_PROGRESS' && breakSvc.dayBreakSource(existing).breakStatus === 'ON_BREAK') {
      breakSvc.endBreak(existing, 'worker');
      await existing.save();
    }

    // only while the work is open: never after completion / settlement
    let assignment = await IndWorkerAssignment.findOneAndUpdate(
      {
        _id: assignmentId, workerId, assignmentStatus: 'CONFIRMED', visitOtpStatus: 'VERIFIED',
        completionStatus: 'PENDING', settlementStatus: 'PENDING', workStatus: { $in: ['IN_PROGRESS', 'SUBMITTED'] }
      },
      {
        $set: {
          workStatus: 'SUBMITTED',
          // a repeated Stop (retry, old screen) keeps the first Stop time: the stopped gap must never become paid work
          workSubmittedAt: existing.workStatus === 'SUBMITTED' && existing.workSubmittedAt ? existing.workSubmittedAt : new Date(),
          completionProof: {
            fileUrl: fileUrl || existing.completionProof?.fileUrl || null,
            publicId: publicId || null, notes: typeof notes === 'string' ? notes.slice(0, 1000) : '', uploadedAt: new Date()
          }
        }
      },
      { new: true }
    );
    if (!assignment) {
      return res.status(409).json({ success: false, message: 'Work can no longer be submitted for this assignment.' });
    }
    await syncBookingStatus(assignment, 'work_done');

    // team THEKA: members who never came are taken off and the total is re-split among those who started
    if (teamParent) {
      try {
        await teamSvc.prepareTeamFinish(assignment.parentRequestId, { actorId: workerId });
      } catch (e) {
        console.error('[submitProof] team split failed:', e);
        return res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Could not finish the team job. Please try again.' });
      }
      assignment = await IndWorkerAssignment.findById(assignment._id);
    }

    // HOURLY pay follows the time actually worked: price it now so the cash to collect and the settlement agree
    if (assignment.bookingType !== 'DAILY' && !teamParent) {
      try { await settlement.repriceHourlyByTime(assignment._id); } catch (e) { console.error('[submitProof] time pricing failed:', e); }
      assignment = await IndWorkerAssignment.findById(assignment._id);
    }
    // DAILY pay follows today's worked time the same way
    if (assignment.bookingType === 'DAILY') {
      try { await settlement.repriceDailyDay(assignment._id); } catch (e) { console.error('[submitProof] day pricing failed:', e); }
      assignment = await IndWorkerAssignment.findById(assignment._id);
    }

    emitSafe(`booking_req:${assignment.parentRequestId}`, 'assignment_work_submitted', {
      requestId: assignment.parentRequestId, assignmentId: assignment._id, workerId: assignment.workerId,
      workStatus: 'SUBMITTED', proof: assignment.completionProof, serverTimestamp: new Date()
    });
    await notify({
      recipientType: 'user', recipientId: assignment.farmerId, type: 'worker_work_submitted',
      title: teamParent ? 'The team says the task is done' : 'Worker has stopped work',
      message: teamParent
        ? 'Please check the work. If you are satisfied, share the End OTP with the Team Leader (one OTP for the whole team).'
        : 'Please check the work. If you are satisfied, share the End OTP from your tracking screen with the worker.',
      relatedId: assignment.parentRequestId, relatedType: 'WorkerBookingRequest',
      data: { assignmentId: assignment._id }
    });

    return res.json({ success: true, message: 'Work proof submitted. Please ask farmer for Completion OTP.', data: assignment });
  } catch (err) {
    console.error('[submitProof]', err);
    return res.status(500).json({ success: false, message: 'Failed to submit proof.' });
  }
};

/** Settle (idempotent), advance the parent, refund once — shared tail of every completion path. */
const settleAndFinish = async (assignmentId) => {
  const r = await settlement.settleAssignment(assignmentId);
  let assignment = r.assignment;
  if (r.claimed && !r.error) {
    assignment = await IndWorkerAssignment.findById(assignmentId);
    if (assignment.isDecreased) await settlement.refundUnusedDays(assignmentId);
    await settlement.finishParent(assignment.parentRequestId);
  }
  return { ...r, assignment };
};
exports._settleAndFinish = settleAndFinish;

/**
 * POST /api/worker/assignments/:id/verify-completion-otp   (also DAILY)
 * Worker enters the Completion OTP the farmer shows -> settlement.
 */
exports.verifyCompletionOtp = async (req, res) => {
  try {
    const assignmentId = req.params.id;
    const workerId = await actingWorkerId(req); // an offline member's Team Leader acts for them
    const { otp, workPhotos, fileUrl, notes, publicId } = req.body || {};

    if (!otp) {
      return res.status(400).json({ success: false, message: 'Completion OTP is required.' });
    }

    const assignment = await IndWorkerAssignment.findOne({ _id: assignmentId, workerId, assignmentStatus: { $in: ['CONFIRMED', 'COMPLETED'] } });
    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found.' });
    }
    if (assignment.assignmentStatus === 'COMPLETED' || (assignment.completionStatus === 'OTP_VERIFIED' && assignment.settlementStatus === 'SETTLED')) {
      return res.json({ success: true, message: 'Completion already verified and settled.', data: assignment });
    }

    const isDaily = assignment.bookingType === 'DAILY';
    const dayIdx = assignment.currentDayIndex || 1;
    const log = isDaily ? assignment.dailyLogs?.find(l => l.dayNumber === dayIdx) : null;

    // team THEKA: one End OTP for the whole team, entered by the leader
    const teamSvc = require('../../services/teamThekaService');
    const teamParent = isDaily ? null : await teamSvc.teamContractOf(assignment);
    if (teamParent && !teamSvc.isLeaderJob(assignment, teamParent)) {
      return res.status(409).json({ success: false, message: 'Your Team Leader enters the one End OTP for the whole team.' });
    }
    const finishTeam = async () => {
      const t = await teamSvc.completeTeam(assignment.parentRequestId, { actorId: workerId });
      return { assignment: await IndWorkerAssignment.findById(assignmentId), error: t.failed ? new Error('team settlement pending') : null };
    };

    if (isDaily) {
      if (!log) return res.status(400).json({ success: false, message: `Day ${dayIdx} attendance record not found.` });
      if (log.workStatus === 'COMPLETED') {
        return res.json({ success: true, message: `Day ${dayIdx} already verified and completed.`, data: assignment });
      }
      if (log.visitOtpStatus !== 'VERIFIED') {
        return res.status(409).json({ success: false, message: `Day ${dayIdx} visit must be verified before completion.` });
      }
    } else if (assignment.completionStatus !== 'OTP_VERIFIED' && assignment.visitOtpStatus !== 'VERIFIED') {
      return res.status(409).json({ success: false, message: 'Visit OTP must be verified before completing the work.' });
    }

    // Stop → End OTP: work must be stopped (submit-proof) before it can be closed. For DAILY the top-level
    // workStatus describes the current day. An HOURLY retry after a failed settlement is already past this.
    if (assignment.completionStatus !== 'OTP_VERIFIED' && assignment.workStatus !== 'SUBMITTED') {
      return res.status(409).json({ success: false, message: 'Tap Stop Work first, then ask the farmer for the End OTP.' });
    }

    // HOURLY retry of a settlement that previously failed (OTP was already accepted)
    if (!isDaily && assignment.completionStatus === 'OTP_VERIFIED') {
      const r = teamParent ? await finishTeam() : await settleAndFinish(assignmentId);
      return respondCompletion(res, r.assignment, r);
    }

    const now = new Date();
    const proofUrl = (typeof fileUrl === 'string' && fileUrl.trim())
      ? fileUrl.trim()
      : (Array.isArray(workPhotos) && workPhotos.length > 0 && typeof workPhotos[0] === 'string'
          ? workPhotos[0].trim()
          : (typeof workPhotos === 'string' && workPhotos.trim() ? workPhotos.trim() : null));

    const verifiedSet = isDaily ? {} : { workCompletedAt: now };
    if (proofUrl) {
      verifiedSet.completionProof = {
        fileUrl: proofUrl,
        publicId: typeof publicId === 'string' ? publicId : null,
        notes: typeof notes === 'string' ? notes.slice(0, 1000) : '',
        uploadedAt: now
      };
      if (!isDaily) {
        verifiedSet.workStatus = 'SUBMITTED';
        verifiedSet.workSubmittedAt = assignment.workSubmittedAt || now; // keep the real Stop time (pay is priced from it)
      }
    }

    // today must be priced before it is counted (no-op if Stop Work already did it)
    if (isDaily && log.grossAmount == null) await settlement.repriceDailyDay(assignmentId);

    const result = await verifyOtp({
      assignmentId, workerId, kind: 'completion', dayNumber: isDaily ? dayIdx : null, otp,
      verifiedSet
    });
    if (result.status === 'already') {
      return res.json({ success: true, message: 'Completion already verified.', data: await IndWorkerAssignment.findById(assignmentId) });
    }
    if (result.status !== 'verified') return sendOtpFailure(res, result, 'Completion OTP');

    // the farmer gave the End OTP after the worker reported it unavailable: close that report
    if (assignment.endOtpDispute?.isActive) {
      try { await require('../../services/workerEndOtpDisputeService').closeOnOtp(assignmentId); } catch (e) { console.warn('[verifyCompletionOtp] closing End OTP report failed:', e.message); }
    }

    if (proofUrl && assignment.legacyBookingId) {
      Booking.updateOne({ _id: assignment.legacyBookingId }, {
        $set: { workPhotos: Array.isArray(workPhotos) && workPhotos.length > 0 ? workPhotos : [proofUrl] }
      }).catch(e => console.warn('[Legacy Booking workPhotos warn]:', e.message));
    }

    // ── DAILY: advance the day counter atomically ──
    if (isDaily) {
      const after = await IndWorkerAssignment.findOneAndUpdate({ _id: assignmentId }, { $inc: { workedDays: 1 } }, { new: true });
      const totalBookedDays = Number(after.bookedDays) || 1;
      const reachedEnd = after.workedDays >= totalBookedDays;
      // The last booked day is done, but the farmer asked for more days and that is still being decided (workers answering or the
      // farmer paying): wait for it instead of settling, so the extra days have a booking to join. It settles if the extension is not taken.
      const waitForExtension = reachedEnd && !after.isDecreased && await extSvc.hasLiveDailyExtension(after);
      const terminal = after.isDecreased || (reachedEnd && !waitForExtension);

      if (!terminal) {
        const next = after.workedDays + 1;
        await IndWorkerAssignment.updateOne(
          { _id: assignmentId },
          {
            $set: {
              currentDayIndex: next, journeyStatus: 'NOT_STARTED', visitOtpStatus: 'PENDING', workStatus: 'NOT_STARTED', completionStatus: 'PENDING',
              'overdueCheck.remindedAt': null, 'overdueCheck.disputeId': null,
              'endOtpDispute.isActive': false, 'endOtpDispute.disputeId': null, 'endOtpDispute.workerPercent': null, 'endOtpDispute.originalGross': null, 'endOtpDispute.resolvedAt': null, 'endOtpDispute.farmerReplyDueAt': null, 'endOtpDispute.farmerRepliedAt': null,
              ...breakSvc.newDayBreakReset()
            },
            $push: { dailyLogs: nextDayLog(next), auditLog: audit('day_completed', 'worker', workerId, { day: after.workedDays }) }
          }
        );
        await syncBookingStatus(after, 'confirmed'); // between days the job waits for the next day's journey
        // a cash booking is collected day by day: record this day's cash, commission and fee now (a miss is caught up at the final settlement)
        try { await settlement.settleCashDay(assignmentId, dayIdx); } catch (e) { console.error('[verifyCompletionOtp] cash day record failed:', e); }

        // a decrease that landed while we were advancing must still stop the worker
        const post = await IndWorkerAssignment.findById(assignmentId);
        if (post.isDecreased) {
          const fin = await finalizeDecreasedBetweenDays(assignmentId);
          return respondCompletion(res, fin.assignment, fin);
        }

        emitSafe(`booking_req:${after.parentRequestId}`, 'assignment_day_completed', {
          requestId: after.parentRequestId, assignmentId: after._id, workerId: after.workerId,
          completedDay: after.workedDays, nextDay: next, totalDays: totalBookedDays, serverTimestamp: new Date()
        });
        await notify({
          recipientType: 'user', recipientId: after.farmerId, type: 'day_completed',
          title: `Day ${after.workedDays} Work Completed!`,
          message: `Worker completed Day ${after.workedDays} of ${totalBookedDays}. Day ${next} is scheduled next.`,
          relatedId: after.parentRequestId, relatedType: 'WorkerBookingRequest', data: { assignmentId: after._id }
        });
        return res.json({
          success: true,
          message: `Day ${after.workedDays} completed successfully! Next working day is Day ${next}.`,
          data: await IndWorkerAssignment.findById(assignmentId)
        });
      }

      await IndWorkerAssignment.updateOne(
        { _id: assignmentId },
        {
          $set: { completionStatus: 'OTP_VERIFIED', completionOtpVerifiedAt: now, workCompletedAt: now, ...(waitForExtension ? { awaitingExtension: true } : {}) },
          $push: { auditLog: audit(waitForExtension ? 'waiting_for_extension' : 'completion_verified', 'worker', workerId, { workedDays: after.workedDays }) }
        }
      );
      if (waitForExtension) {
        emitSafe(`booking_req:${after.parentRequestId}`, 'assignment_day_completed', {
          requestId: after.parentRequestId, assignmentId: after._id, workerId: after.workerId,
          completedDay: after.workedDays, nextDay: null, totalDays: totalBookedDays, awaitingExtension: true, serverTimestamp: new Date()
        });
        await notify({
          recipientType: 'user', recipientId: after.farmerId, type: 'day_completed',
          title: `Day ${after.workedDays} Work Completed`,
          message: 'The worker finished the last booked day. Your extension for more days is still waiting: complete it to continue, or the booking will be settled.',
          relatedId: after.parentRequestId, relatedType: 'WorkerBookingRequest', data: { assignmentId: after._id }
        });
        return res.json({
          success: true,
          message: `Day ${after.workedDays} completed. The farmer's request for more days is still being decided; you will be told if the work continues.`,
          data: await IndWorkerAssignment.findById(assignmentId)
        });
      }
    }

    const r = teamParent ? await finishTeam() : await settleAndFinish(assignmentId);
    return respondCompletion(res, r.assignment, r);
  } catch (err) {
    console.error('[verifyCompletionOtp]', err);
    return res.status(500).json({ success: false, message: 'Failed to verify completion OTP.' });
  }
};

const respondCompletion = async (res, assignment, r) => {
  const a = assignment;
  if (r && r.error) {
    return res.status(202).json({
      success: true, settlementPending: true,
      message: 'Completion verified. Payment is being processed and will be retried automatically.',
      data: a
    });
  }
  if (a) {
    await notify({
      recipientType: 'user', recipientId: a.farmerId, type: 'work_completed', title: 'Work Completed!',
      message: 'Worker has completed the work on your farm and payment has been settled.',
      relatedId: a._id, relatedType: 'IndWorkerAssignment', data: { assignmentId: a._id, requestId: a.parentRequestId }
    });
    const eventData = {
      requestId: a.parentRequestId, assignmentId: a._id, workerId: a.workerId, completionStatus: 'OTP_VERIFIED',
      settlementStatus: a.settlementStatus, netEarning: a.netEarning, workedDays: a.workedDays,
      completionProof: a.completionProof || null, serverTimestamp: new Date()
    };
    for (const room of [`booking_req:${a.parentRequestId}`, `booking_req_${a.parentRequestId}`, `booking_${a._id}`]) {
      emitSafe(room, 'assignment_completion_otp_verified', eventData);
      emitSafe(room, 'assignment_settled', eventData);
      emitSafe(room, 'worker_work_completed', eventData);
      // No 'booking_completed' here: this is one worker finishing. The whole-booking event is sent by finishParent once the LAST worker settles.
    }
    const targetWorker = await Worker.findById(a.workerId).select('name isOfflineMember managedByLeaderId').lean();
    const notifyRecipientId = (targetWorker?.isOfflineMember && (a.teamLeaderId || targetWorker?.managedByLeaderId))
      ? (a.teamLeaderId || targetWorker.managedByLeaderId)
      : a.workerId;
    const isOfflinePayout = String(notifyRecipientId) !== String(a.workerId);
    await notify({
      recipientType: 'worker', recipientId: notifyRecipientId, type: 'assignment_settled', title: 'Payment Credited to Wallet!',
      message: isOfflinePayout
        ? `₹${a.netEarning} for offline member ${targetWorker?.name || 'team member'} has been added to your AgroYilt wallet.`
        : `₹${a.netEarning} has been added to your AgroYilt wallet for completing this job.`,
      relatedId: a.parentRequestId, relatedType: 'WorkerBookingRequest', data: { assignmentId: a._id, netEarning: a.netEarning }
    });
  }
  return res.json({
    success: true,
    message: a && a.bookingType === 'DAILY'
      ? `DAILY assignment finished and settled! ₹${a.netEarning} for ${a.workedDays} days.`
      : `Completion OTP verified! Payment of ₹${a ? a.netEarning : 0} processed.`,
    data: a
  });
};

/**
 * A DAILY worker was decreased while between days (the next day's log already exists but nothing has started):
 * stop now — drop the empty day, mark complete for the days actually worked, and settle.
 */
const finalizeDecreasedBetweenDays = async (assignmentId) => {
  const claimed = await IndWorkerAssignment.findOneAndUpdate(
    // (also an assignment parked after its last day while waiting for an extension: the farmer stopped it, so it settles now)
    { _id: assignmentId, assignmentStatus: 'CONFIRMED', isDecreased: true, $or: [{ completionStatus: 'PENDING' }, { awaitingExtension: true }], visitOtpStatus: { $ne: 'VERIFIED' }, workedDays: { $gt: 0 } },
    {
      $set: { completionStatus: 'OTP_VERIFIED', completionOtpVerifiedAt: new Date(), workCompletedAt: new Date(), awaitingExtension: false },
      $pull: { dailyLogs: { workStatus: 'NOT_STARTED', visitOtpStatus: 'PENDING' } },
      $push: { auditLog: audit('decreased_between_days', 'system', null, null) }
    },
    { new: true }
  );
  if (!claimed) return { assignment: await IndWorkerAssignment.findById(assignmentId), claimed: false };
  return settleAndFinish(assignmentId);
};
exports._finalizeDecreasedBetweenDays = finalizeDecreasedBetweenDays;

/**
 * POST /api/worker/assignments/:id/cancel   Body: { reason }
 * A worker withdraws from a job BEFORE any work started. The farmer's money for that worker is returned
 * (the whole booking is cancelled + fully refunded if this was the last worker), the worker is penalised per the
 * admin settings, and the farmer can request a replacement with "add workers".
 */
exports.workerWithdraw = async (req, res) => {
  try {
    const assignmentId = req.params.id;
    const workerId = await actingWorkerId(req); // an offline member's Team Leader can withdraw them
    const reason = typeof (req.body || {}).reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
    if (!mongoose.Types.ObjectId.isValid(assignmentId)) return res.status(404).json({ success: false, message: 'Assignment not found.' });

    const assignment = await IndWorkerAssignment.findOne({ _id: assignmentId, workerId, assignmentStatus: 'CONFIRMED' });
    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found or no longer active.' });
    }
    if (settlement.hasStarted(assignment) || assignment.settlementStatus !== 'PENDING' || assignment.completionStatus !== 'PENDING') {
      return res.status(409).json({ success: false, message: 'You cannot withdraw after the work has started. Please contact support.' });
    }
    // team THEKA: the leader finishes the task for the team (one End OTP); the team cannot go on without them
    {
      const teamSvc = require('../../services/teamThekaService');
      const team = await teamSvc.teamContractOf(assignment);
      if (team && teamSvc.isLeaderJob(assignment, team)) {
        return res.status(409).json({ success: false, message: 'You lead this team theka, so you cannot withdraw alone. Please contact support to cancel the booking.' });
      }
    }

    const cancelSvc = require('../../services/workerBookingCancelService');
    const farmerCtl = require('./farmerWorkerRequestController');
    const open = await IndWorkerAssignment.countDocuments({ parentRequestId: assignment.parentRequestId, assignmentStatus: 'CONFIRMED' });
    let refundAmount = 0;
    let bookingCancelled = false;

    if (open <= 1) {
      const result = await cancelSvc.cancelWorkerBooking({ requestId: assignment.parentRequestId, actor: 'worker', actorId: workerId, reason: reason || 'Worker withdrew' });
      if (!result.ok) return res.status(result.code).json({ success: false, message: result.reason });
      bookingCancelled = true; refundAmount = result.refundAmount;
      await farmerCtl.announceCancellation({ request: result.request, workerIds: [], refundAmount, wasConfirmed: true, by: 'worker' });
    } else {
      const cancelled = await IndWorkerAssignment.findOneAndUpdate(
        { _id: assignment._id, workerId, assignmentStatus: 'CONFIRMED', settlementStatus: 'PENDING', completionStatus: 'PENDING', visitOtpStatus: { $ne: 'VERIFIED' }, workedDays: { $in: [0, null] }, journeyStatus: 'NOT_STARTED' },
        {
          $set: { assignmentStatus: 'CANCELLED', cancelledAt: new Date(), cancellationReason: reason || 'Worker withdrew', cancelledBy: 'worker' },
          $push: { auditLog: audit('worker_withdrew', 'worker', workerId, { reason }) }
        },
        { new: true }
      );
      if (!cancelled) {
        return res.status(409).json({ success: false, message: 'The job has just started and can no longer be withdrawn from.' });
      }
      if (cancelled.legacyBookingId) await Booking.updateOne({ _id: cancelled.legacyBookingId, status: { $nin: ['completed', 'cancelled'] } }, { $set: { status: 'cancelled', cancellationReason: reason || 'Worker withdrew' } });
      refundAmount = (await settlement.refundWorkerReserveShare(cancelled._id, { actor: 'worker', actorId: workerId })).refundAmount || 0;
    }

    // penalty per admin settings (idempotent by event id; never blocks the withdrawal)
    try {
      const { getWorkerFinancialSettings, applyWorkerPenalty, computeWorkerPenalty } = require('../../services/workerFinancialService');
      const settings = await getWorkerFinancialSettings();
      const amount = computeWorkerPenalty(settings, { grossAmount: assignment.grossAmount });
      if (settings.workerPenaltyEnabled && amount > 0) {
        // an offline member has no wallet or login: the Team Leader who withdrew them carries the penalty
        const penalised = String(workerId) === String(req.user._id) ? workerId : req.user._id;
        await applyWorkerPenalty(penalised, assignment.legacyBookingId, `cancel_pen_${assignment._id}`, 'cancellation',
          penalised === workerId ? 'Withdrew from a confirmed job' : 'Withdrew an offline member from a confirmed job', { amount });
      }
    } catch (penErr) { console.warn('[workerWithdraw penalty - non-fatal]', penErr.message); }

    emitSafe(`booking_req:${assignment.parentRequestId}`, 'assignment_cancelled', { requestId: assignment.parentRequestId, assignmentId: assignment._id, workerId, by: 'worker', serverTimestamp: new Date() });
    await notify({
      recipientType: 'user', recipientId: assignment.farmerId, type: 'worker_withdrew', title: 'A worker withdrew',
      message: bookingCancelled
        ? 'Your only worker withdrew, so the booking was cancelled and refunded. You can book again.'
        : (await require('../../services/teamThekaService').teamContractOf(assignment))
          // team THEKA: one price for the task; the rest of the team still does it (nothing to refund or replace)
          ? 'A team member withdrew. The rest of the team still does the whole task for the same total price, shared among those who work.'
          : `A worker withdrew from your booking${refundAmount > 0 ? ` and ₹${refundAmount} was refunded to your wallet` : ''}. You can add a replacement worker.`,
      relatedId: assignment.parentRequestId, relatedType: 'WorkerBookingRequest', data: { assignmentId: assignment._id, refundAmount }
    });

    return res.json({ success: true, message: 'You have withdrawn from this job.', data: { bookingCancelled, refundAmount } });
  } catch (err) {
    console.error('[workerWithdraw]', err);
    return res.status(500).json({ success: false, message: 'Failed to withdraw from the job.' });
  }
};

/**
 * PATCH /api/worker/assignments/:id/location
 * Worker GPS ping update
 */
exports.updateLocation = async (req, res) => {
  try {
    const assignmentId = req.params.id;
    const workerId = await actingWorkerId(req); // an offline member's Team Leader acts for them
    const { lat, lng, accuracy, speed, heading } = req.body;

    if (lat === undefined || lng === undefined) {
      return res.status(400).json({ success: false, message: 'Latitude and Longitude are required.' });
    }

    const assignment = await IndWorkerAssignment.findOne({
      _id: assignmentId,
      workerId,
      assignmentStatus: 'CONFIRMED'
    });

    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found.' });
    }

    assignment.liveLocation = {
      lat: Number(lat),
      lng: Number(lng),
      accuracy: accuracy ? Number(accuracy) : null,
      speed: speed ? Number(speed) : null,
      heading: heading ? Number(heading) : null
    };
    assignment.lastLocationAt = new Date();
    assignment.locationStatus = 'AVAILABLE';
    await assignment.save();

    // Also update Worker model's live location
    await Worker.findByIdAndUpdate(workerId, {
      'location.coordinates': [Number(lng), Number(lat)],
      'currentLocation.lat': Number(lat),
      'currentLocation.lng': Number(lng),
      lastLocationUpdate: new Date()
    });

    // Socket update
    emitSafe(`booking_req:${assignment.parentRequestId}`, 'assignment_location_updated', {
      requestId: assignment.parentRequestId,
      assignmentId: assignment._id,
      workerId: assignment.workerId,
      liveLocation: assignment.liveLocation,
      locationStatus: 'AVAILABLE',
      serverTimestamp: new Date()
    });

    return res.json({
      success: true,
      message: 'Location updated.',
      data: {
        liveLocation: assignment.liveLocation,
        lastLocationAt: assignment.lastLocationAt
      }
    });
  } catch (err) {
    console.error('[updateLocation]', err);
    return res.status(500).json({ success: false, message: 'Failed to update location.' });
  }
};

/**
 * Who is calling a break endpoint. The worker side is the assigned worker, or the Team Leader of an offline member (who has no
 * phone); the farmer side is the farmer who owns the booking. Nobody else, so one worker or farmer can never pause another's job.
 */
const isWorkerSideOf = async (req, assignment) => {
  if (String(req.userRole || '').toUpperCase() !== 'WORKER') return false;
  const callerId = String(req.user._id);
  if (String(assignment.workerId) === callerId) return true;
  return Boolean(await Worker.exists({ _id: assignment.workerId, isOfflineMember: true, managedByLeaderId: callerId }));
};
const isFarmerSideOf = (req, assignment) => String(assignment.farmerId) === String(req.user._id);

/**
 * A Team Leader's break is also the break of their offline members on the same booking (they have no phone to start
 * or end one themselves). Online members manage their own breaks. Mirrors startBreak / resumeBreak for daily bookings.
 */
const cascadeBreakToOfflineMembers = async (leaderAssignment, mode, actor, byUserId) => {
  try {
    if (leaderAssignment.bookingType !== 'DAILY') return;
    const members = await managedOfflineMembers(leaderAssignment.workerId);
    if (!members.length) return;
    const now = new Date();
    const mates = await IndWorkerAssignment.find({
      parentRequestId: leaderAssignment.parentRequestId,
      workerId: { $in: members.map(m => m._id) },
      assignmentStatus: 'CONFIRMED',
      bookingType: 'DAILY'
    });
    for (const a of mates) {
      const dayIdx = a.currentDayIndex || 1;
      const log = a.dailyLogs?.find(l => l.dayNumber === dayIdx);
      const onBreak = (log?.breakStatus || a.breakStatus) === 'ON_BREAK';
      let payload;
      if (mode === 'start') {
        const working = ['IN_PROGRESS', 'ARRIVED'].includes(log?.workStatus || a.workStatus) || a.visitOtpStatus === 'VERIFIED';
        if (onBreak || !working || breakSvc.allowanceLeftMinutes(a) < 0.5) continue;
        a.breakStatus = 'ON_BREAK'; a.breakStartedAt = now; a.lastBreakStartedBy = actor;
        if (log) { log.breakStatus = 'ON_BREAK'; log.breakStartedAt = now; log.lastBreakStartedBy = actor; }
        a.auditLog.push(audit('break_started', actor, byUserId, { dayNumber: dayIdx, startedBy: actor, withLeader: true }));
        payload = { breakStatus: 'ON_BREAK', breakStartedAt: now, breakMaxMinutes: a.breakMaxMinutes || 60, startedBy: actor };
      } else {
        if (!onBreak) continue;
        const elapsed = breakSvc.endBreak(a, actor, now.getTime());
        a.auditLog.push(audit('break_resumed', actor, byUserId, { dayNumber: dayIdx, elapsedMinutes: elapsed, resumedBy: actor, withLeader: true }));
        payload = { breakStatus: 'NOT_ON_BREAK', resumedBy: actor, breakDurationMinutes: elapsed, totalBreakMinutes: a.breakDurationMinutes };
      }
      await a.save();
      const evt = mode === 'start' ? 'assignment_break_started' : 'assignment_break_resumed';
      const body = { requestId: a.parentRequestId, assignmentId: a._id, workerId: a.workerId, dayNumber: dayIdx, serverTimestamp: now, ...payload };
      emitSafe(`booking_req:${a.parentRequestId}`, evt, body);
      emitSafe(`user:${a.farmerId}`, evt, body);
    }
  } catch (err) {
    console.error('[cascadeBreakToOfflineMembers]', err);
  }
};

/**
 * START BREAK (Pause Work for 1-hour Break)
 * Can be triggered by Worker or Farmer.
 * Sets breakStatus = 'ON_BREAK', records breakStartedAt, emits socket event, and notifies both parties.
 */
exports.startBreak = async (req, res) => {
  try {
    const assignmentId = req.params.assignmentId || req.params.id;
    if (!mongoose.Types.ObjectId.isValid(assignmentId)) {
      return res.status(404).json({ success: false, message: 'Assignment not found.' });
    }

    const assignment = await IndWorkerAssignment.findById(assignmentId);
    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found.' });
    }

    const isWorkerUser = await isWorkerSideOf(req, assignment);
    const isFarmerUser = !isWorkerUser && isFarmerSideOf(req, assignment);

    if (!isWorkerUser && !isFarmerUser) {
      return res.status(403).json({ success: false, message: 'Unauthorized to pause for break.' });
    }
    const actor = isWorkerUser ? 'worker' : 'farmer';

    if (['CANCELLED', 'COMPLETED'].includes(assignment.assignmentStatus)) {
      return res.status(400).json({ success: false, message: 'Cannot take break on a completed or cancelled assignment.' });
    }

    const isDaily = assignment.bookingType === 'DAILY';
    // The 1-hour break belongs to full-day (daily) bookings; an hourly booking is billed for its short booked time as it is
    if (!isDaily) {
      return res.status(400).json({ success: false, message: 'A break is only available on daily bookings.' });
    }
    const dayIdx = assignment.currentDayIndex || 1;
    let currentLog = isDaily ? assignment.dailyLogs?.find(l => l.dayNumber === dayIdx) : null;

    const currentWorkStatus = isDaily ? (currentLog?.workStatus || assignment.workStatus) : assignment.workStatus;
    if (!['IN_PROGRESS', 'ARRIVED'].includes(currentWorkStatus) && assignment.visitOtpStatus !== 'VERIFIED') {
      return res.status(400).json({ success: false, message: 'Break can only be started while work is in progress.' });
    }

    const alreadyOnBreak = isDaily ? (currentLog?.breakStatus === 'ON_BREAK') : (assignment.breakStatus === 'ON_BREAK');
    if (alreadyOnBreak) {
      return res.status(409).json({ success: false, message: 'Work is already on break.', data: assignment });
    }

    // one break allowance per day, shared by all of that day's breaks
    const minutesLeft = breakSvc.allowanceLeftMinutes(assignment);
    if (minutesLeft < 0.5) {
      return res.status(400).json({ success: false, message: `Today's ${assignment.breakMaxMinutes || 60}-minute break time is already used up.` });
    }

    const now = new Date();
    assignment.breakStatus = 'ON_BREAK';
    assignment.breakStartedAt = now;
    assignment.lastBreakStartedBy = actor;

    if (isDaily && currentLog) {
      currentLog.breakStatus = 'ON_BREAK';
      currentLog.breakStartedAt = now;
      currentLog.lastBreakStartedBy = actor;
    }

    assignment.auditLog.push(audit('break_started', actor, req.user._id, { dayNumber: dayIdx, startedBy: actor }));
    await assignment.save();
    await cascadeBreakToOfflineMembers(assignment, 'start', actor, req.user._id);

    // Socket Broadcast
    const payload = {
      requestId: assignment.parentRequestId,
      assignmentId: assignment._id,
      workerId: assignment.workerId,
      dayNumber: dayIdx,
      breakStatus: 'ON_BREAK',
      breakStartedAt: now,
      breakMaxMinutes: assignment.breakMaxMinutes || 60,
      breakDurationMinutes: breakSvc.breakView(assignment, now.getTime()).breakDurationMinutes, // already used today, before this break
      breakRemainingSeconds: Math.floor(minutesLeft * 60),
      startedBy: actor,
      serverTimestamp: now
    };
    emitSafe(`booking_req:${assignment.parentRequestId}`, 'assignment_break_started', payload);
    emitSafe(`worker:${assignment.workerId}`, 'assignment_break_started', payload);
    emitSafe(`user:${assignment.farmerId}`, 'assignment_break_started', payload);

    // Notify the other party
    const targetRecipient = isWorkerUser ? { type: 'user', id: assignment.farmerId } : { type: 'worker', id: assignment.workerId };
    await notify({
      recipientType: targetRecipient.type,
      recipientId:   targetRecipient.id,
      type:          'break_started',
      title:         '☕ Break Started',
      message:       `${isWorkerUser ? 'Worker' : 'Farmer'} started a break. ${Math.round(minutesLeft)} min of today's break time is left; work resumes by itself when it is over.`,
      relatedId:     assignment.parentRequestId,
      relatedType:   'WorkerBookingRequest',
      data:          payload
    });

    return res.json({
      success: true,
      message: `Break started. ${Math.round(minutesLeft)} min of today's break time left.`,
      data: assignment
    });
  } catch (err) {
    console.error('[startBreak]', err);
    return res.status(500).json({ success: false, message: 'Failed to start break: ' + err.message });
  }
};

/**
 * RESUME BREAK (Resume Work after Break)
 * Can be triggered early by Worker or Farmer, or auto-resumed when 60 minutes elapse.
 */
exports.resumeBreak = async (req, res) => {
  try {
    const assignmentId = req.params.assignmentId || req.params.id;
    if (!mongoose.Types.ObjectId.isValid(assignmentId)) {
      return res.status(404).json({ success: false, message: 'Assignment not found.' });
    }

    const assignment = await IndWorkerAssignment.findById(assignmentId);
    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found.' });
    }

    const isWorkerUser = await isWorkerSideOf(req, assignment);
    const isFarmerUser = !isWorkerUser && isFarmerSideOf(req, assignment);

    if (!isWorkerUser && !isFarmerUser) {
      return res.status(403).json({ success: false, message: 'Unauthorized to resume work.' });
    }
    const actor = isWorkerUser ? 'worker' : 'farmer';

    const isDaily = assignment.bookingType === 'DAILY';
    const dayIdx = assignment.currentDayIndex || 1;
    let currentLog = isDaily ? assignment.dailyLogs?.find(l => l.dayNumber === dayIdx) : null;

    const isOnBreak = isDaily ? (currentLog?.breakStatus === 'ON_BREAK') : (assignment.breakStatus === 'ON_BREAK');
    if (!isOnBreak) {
      return res.status(409).json({ success: false, message: 'Work is not currently on break.', data: assignment });
    }

    const now = new Date();
    // the exact length of this break (never rounded up to a whole minute, never more than today's allowance)
    const elapsedMinutes = breakSvc.endBreak(assignment, actor, now.getTime());

    assignment.auditLog.push(audit('break_resumed', actor, req.user._id, { dayNumber: dayIdx, elapsedMinutes, resumedBy: actor }));
    await assignment.save();
    await cascadeBreakToOfflineMembers(assignment, 'resume', actor, req.user._id);

    // Socket Broadcast
    const payload = {
      requestId: assignment.parentRequestId,
      assignmentId: assignment._id,
      workerId: assignment.workerId,
      dayNumber: dayIdx,
      breakStatus: 'NOT_ON_BREAK',
      resumedBy: actor,
      breakDurationMinutes: elapsedMinutes,
      totalBreakMinutes: assignment.breakDurationMinutes,
      serverTimestamp: now
    };
    emitSafe(`booking_req:${assignment.parentRequestId}`, 'assignment_break_resumed', payload);
    emitSafe(`worker:${assignment.workerId}`, 'assignment_break_resumed', payload);
    emitSafe(`user:${assignment.farmerId}`, 'assignment_break_resumed', payload);

    // Notify the other party
    const targetRecipient = isWorkerUser ? { type: 'user', id: assignment.farmerId } : { type: 'worker', id: assignment.workerId };
    await notify({
      recipientType: targetRecipient.type,
      recipientId:   targetRecipient.id,
      type:          'break_resumed',
      title:         '🔨 Work Resumed',
      message:       `${isWorkerUser ? 'Worker' : 'Farmer'} resumed work after ${elapsedMinutes} mins break.`,
      relatedId:     assignment.parentRequestId,
      relatedType:   'WorkerBookingRequest',
      data:          payload
    });

    return res.json({
      success: true,
      message: `Work resumed successfully after ${elapsedMinutes} minutes break.`,
      data: assignment
    });
  } catch (err) {
    console.error('[resumeBreak]', err);
    return res.status(500).json({ success: false, message: 'Failed to resume work: ' + err.message });
  }
};

/**
 * POST /users/farmer-worker-request/:id/assignment/:assignmentId/pay-full-time
 * HOURLY / DAILY (today), after Stop Work and before the End OTP: the farmer chooses to pay the worker for the full booked time instead of the
 * time worked. Only ever raises the pay; the commission is taken as normal. The worker's pay, the cash to collect and the online
 * refund all follow (they read the priced grossAmount). Idempotent.
 */
exports.setPayFullTime = async (req, res) => {
  try {
    const { id, assignmentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(assignmentId)) return res.status(404).json({ success: false, message: 'Assignment not found.' });
    const a = await IndWorkerAssignment.findById(assignmentId);
    if (!a || (id && String(a.parentRequestId) !== String(id))) return res.status(404).json({ success: false, message: 'Assignment not found.' });
    if (!isFarmerSideOf(req, a)) return res.status(403).json({ success: false, message: 'Only the farmer of this booking can do this.' });
    const parent = await WorkerBookingRequest.findById(a.parentRequestId).select('bookingType paymentMethod financialSnapshot');
    const isDaily = a.bookingType === 'DAILY';
    const dayNumber = Number(a.currentDayIndex) || 1;

    const opt = settlement.fullTimeOption(a, parent);
    if (!opt) return res.status(400).json({ success: false, message: 'Paying the full time is only for hourly and daily bookings, after the worker stops work.' });
    if (opt.chosen) return res.json({ success: true, message: 'You already chose to pay the full time.', data: opt });
    if (!opt.available) {
      return res.status(409).json({ success: false, message: 'This can no longer be changed (the worker worked the full time, or the job is already finished or in a dispute).', data: opt });
    }
    // An open UPI QR was made for the old amount. If nobody has paid it, close it (the next QR carries the new amount);
    // if it was paid, or Razorpay cannot confirm that it was not, leave the pay as it is.
    if (a.qrPayment?.status === 'PENDING' && a.qrPayment.expiresAt && new Date(a.qrPayment.expiresAt) > new Date()) {
      const rzp = require('../../services/razorpayService');
      const qrId = a.qrPayment.razorpayQrId;
      let unpaid = true;
      if (qrId) {
        // close first, then look for money: nothing new can be paid once it is closed
        unpaid = (await rzp.closeQr(qrId)).success;
        if (unpaid) {
          const seen = await rzp.fetchQrPayments(qrId);
          unpaid = seen.success && !seen.payments.some(p => ['captured', 'authorized'].includes(p.status));
        }
      }
      if (!unpaid) {
        return res.status(409).json({ success: false, message: `A UPI QR for ₹${a.qrPayment.amount} is already open. Pay that, or wait until it expires, then try again.` });
      }
      await IndWorkerAssignment.updateOne({ _id: a._id, 'qrPayment.status': 'PENDING' }, { $set: { 'qrPayment.status': 'FAILED' } });
    }

    const flag = isDaily
      ? { filter: { dailyLogs: { $elemMatch: { dayNumber, payFullTime: { $ne: true } } } }, field: 'dailyLogs.$.payFullTime', atField: 'dailyLogs.$.payFullTimeAt' }
      : { filter: { payFullTime: { $ne: true } }, field: 'payFullTime', atField: 'payFullTimeAt' };
    const claimed = await IndWorkerAssignment.findOneAndUpdate(
      { _id: a._id, ...flag.filter, workStatus: 'SUBMITTED', completionStatus: 'PENDING', settlementStatus: 'PENDING' },
      {
        $set: { [flag.field]: true, [flag.atField]: new Date() },
        $push: { auditLog: audit('pay_full_time', 'farmer', req.user._id, { workedMinutes: opt.workedMinutes, bookedMinutes: opt.bookedMinutes, extraAmount: opt.extraAmount }) }
      },
      { new: true }
    );
    if (!claimed) return res.status(409).json({ success: false, message: 'This job changed just now. Please refresh.' });

    const r = isDaily ? await settlement.repriceDailyDay(a._id) : await settlement.repriceHourlyByTime(a._id);
    if (!r.repriced) {
      // could not price it: undo the choice so nothing shows a pay the server does not hold
      await IndWorkerAssignment.updateOne(
        { _id: a._id, settlementStatus: 'PENDING', ...(isDaily ? { 'dailyLogs.dayNumber': dayNumber } : {}) },
        { $set: { [flag.field]: false, [flag.atField]: null } }
      );
      return res.status(409).json({ success: false, message: 'The pay could not be updated. Please try again.' });
    }
    const fresh = r.assignment;

    emitSafe(`booking_req:${a.parentRequestId}`, 'assignment_pay_updated', {
      requestId: a.parentRequestId, assignmentId: a._id, workerId: a.workerId, payFullTime: true,
      grossAmount: fresh.grossAmount, serverTimestamp: new Date()
    });
    await notify({
      recipientType: 'worker', recipientId: a.workerId, type: 'worker_pay_full_time',
      title: 'The farmer is paying the full time',
      message: `The farmer chose to pay you for the full booked time. Your pay is now ₹${fresh.grossAmount} (before the app commission).`,
      relatedId: a._id, relatedType: 'IndWorkerAssignment'
    });

    return res.json({ success: true, message: 'Done. The worker is paid for the full booked time.', data: settlement.fullTimeOption(fresh, parent) });
  } catch (err) {
    console.error('[setPayFullTime]', err);
    return res.status(500).json({ success: false, message: 'Could not update the pay. Please try again.' });
  }
};

// Dedicated DAILY lifecycle handlers
exports.startDailyDay = exports.startJourney;
exports.markDailyArrived = exports.markArrived;
exports.verifyDailyVisitOtp = exports.verifyVisitOtp;
exports.verifyDailyCompletionOtp = exports.verifyCompletionOtp;



/**
 * POST /api/worker/assignments/:id/report-otp-unavailable
 * The worker stopped work but the farmer will not give the End OTP: opens an urgent dispute with the work photos.
 * Body: { reason: FARMER_NOT_ANSWERING | FARMER_DISPUTING_WORK | FARMER_LEFT_FIELD, notes?, photos?: [url] }
 */
exports.reportEndOtpUnavailable = async (req, res) => {
  try {
    const workerId = await actingWorkerId(req); // an offline member's Team Leader acts for them
    const { reason, notes, photos } = req.body || {};
    const { assignment, dispute } = await require('../../services/workerEndOtpDisputeService')
      .reportEndOtpUnavailable({ assignmentId: req.params.id, workerId, reason, notes, photos });
    emitSafe(`booking_req:${assignment.parentRequestId}`, 'assignment_end_otp_reported', {
      requestId: assignment.parentRequestId, assignmentId: assignment._id, disputeId: dispute._id, serverTimestamp: new Date()
    });
    return res.json({
      success: true,
      message: 'Reported. Support will review your photos and contact the farmer. If the farmer gives the End OTP, you can still enter it.',
      data: { assignmentId: assignment._id, disputeId: dispute._id, endOtpDispute: assignment.endOtpDispute }
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message });
    console.error('[reportEndOtpUnavailable]', err);
    return res.status(500).json({ success: false, message: 'Could not report this. Please try again.' });
  }
};

// ── Resume after Stop Work (services/workerResumeService.js) ─────────────────────────────────────
const resumeSvc = require('../../services/workerResumeService');

const resumeHandler = (action) => async (req, res) => {
  try {
    const assignmentId = req.params.assignmentId || req.params.id;
    if (!mongoose.Types.ObjectId.isValid(assignmentId)) return res.status(404).json({ success: false, message: 'Assignment not found.' });
    const a = await IndWorkerAssignment.findById(assignmentId).select('workerId farmerId parentRequestId');
    if (!a || (req.params.assignmentId && req.params.id && String(a.parentRequestId) !== String(req.params.id))) {
      return res.status(404).json({ success: false, message: 'Assignment not found.' });
    }
    const side = (await isWorkerSideOf(req, a)) ? 'worker' : (isFarmerSideOf(req, a) ? 'farmer' : null);
    if (!side) return res.status(403).json({ success: false, message: 'This is not your booking.' });

    const accept = req.body?.accept === true;
    const r = action === 'request'
      ? await resumeSvc.requestResume({ assignmentId, side, actorId: req.user._id })
      : await resumeSvc.respondResume({ assignmentId, side, actorId: req.user._id, accept });

    emitSafe(`booking_req:${a.parentRequestId}`, 'assignment_pay_updated', { requestId: a.parentRequestId, assignmentId: a._id, workerId: a.workerId, resume: true, serverTimestamp: new Date() });

    if (action === 'respond' || r.created) {
      const member = await Worker.findById(a.workerId).select('name isOfflineMember managedByLeaderId').lean();
      const workerSideId = member?.isOfflineMember && member.managedByLeaderId ? member.managedByLeaderId : a.workerId;
      const toFarmer = side === 'worker';
      const who = toFarmer ? (member?.name || 'The worker') : 'The farmer';
      const text = action === 'request'
        ? { title: 'Resume work?', message: `${who} wants to continue the work. It restarts only if you accept.` }
        : r.accepted
          ? { title: 'Work resumed', message: `${who} accepted. The work timer is running again.` }
          : { title: 'Resume declined', message: `${who} did not agree to continue. The work stays stopped.` };
      await notify({
        recipientType: toFarmer ? 'user' : 'worker', recipientId: toFarmer ? a.farmerId : workerSideId,
        type: 'worker_resume', ...text,
        relatedId: toFarmer ? a.parentRequestId : a._id, relatedType: toFarmer ? 'WorkerBookingRequest' : 'IndWorkerAssignment'
      });
    }
    return res.json({
      success: true,
      message: action === 'request' ? 'Request sent. The work restarts when the other side accepts.' : (r.accepted ? 'Work resumed.' : 'Request declined.'),
      data: resumeSvc.resumeState(r.assignment, r.parent)
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message });
    console.error('[resume]', err);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};
exports.requestResume = resumeHandler('request');
exports.respondResume = resumeHandler('respond');

/** POST /users/farmer-worker-request/:id/assignment/:assignmentId/dispute-reply  Body: { paidCash, note } */
exports.farmerDisputeReply = async (req, res) => {
  try {
    const { assignmentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(assignmentId)) return res.status(404).json({ success: false, message: 'Assignment not found.' });
    await require('../../services/workerEndOtpDisputeService')
      .farmerReply({ assignmentId, farmerId: req.user._id, paidCash: req.body?.paidCash === true, note: req.body?.note });
    return res.json({ success: true, message: 'Your reply was sent to support.' });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message });
    console.error('[farmerDisputeReply]', err);
    return res.status(500).json({ success: false, message: 'Could not send your reply. Please try again.' });
  }
};
