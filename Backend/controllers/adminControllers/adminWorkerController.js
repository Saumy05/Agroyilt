const Worker = require('../../models/Worker');
const Team = require('../../models/Team');
const { requireVerifiedPhone } = require('../../services/adminRegistrationOtpService');
const { registrationFeeQuery } = require('../../utils/registrationFeeQuery');
const { uploadAdminProfilePhoto, recordAdminCollectedFee, feeInputProblem, feeCollectionCheck, adminMpinCheck, applyAdminMpin, uploadAdminDocument } = require('../../services/adminCreateExtrasService');
const { forceWorkerOffline } = require('../../sockets');
const { notifyAccountApproved } = require('../../services/approvalNotifier');
const User = require('../../models/User');
const Admin = require('../../models/Admin');
const Review = require('../../models/Review');
const Booking = require('../../models/Booking');
const WorkerBookingRequest = require('../../models/WorkerBookingRequest');
const { validationResult } = require('express-validator');
const { WORKER_STATUS, BOOKING_STATUS, VENDOR_STATUS } = require('../../utils/constants');
const { createNotification } = require('../notificationControllers/notificationController');
const { buildAdminScopeFilter, auditAdminAction, verifyResourceScope, extractAdminScopeFields, addressScopeProblem } = require('../../utils/adminScopeHelper');
const { validateDob } = require('../../utils/age');

// Farmer worker requests that haven't turned into a paid booking yet
const OPEN_REQUEST_STATUSES = ['pending', 'matching', 'awaiting_farmer_confirmation'];
const CLOSED_REQUEST_STATUSES = ['cancelled', 'expired', 'rejected']; // requests that ended without a booking

/**
 * Get all workers with filters and pagination
 */
const getAllWorkers = async (req, res) => {
  try {
    const {
      search,
      approvalStatus,
      isActive,
      workerType,
      availability,
      page = 1,
      limit = 20
    } = req.query;

    // Build query
    const query = {};

    // Soft delete filtering
    if (req.query.status === 'archived' || req.query.isDeleted === 'true') {
      query.isDeleted = true;
    } else {
      query.isDeleted = { $ne: true };
    }

    if (approvalStatus) {
      query.approvalStatus = approvalStatus;
    }
    if (isActive !== undefined) {
      query.isActive = isActive === 'true';
    }

    // Availability filter: ONLINE / OFFLINE
    if (availability && availability !== 'all') {
      const availUpper = availability.toUpperCase();
      if (availUpper === 'ONLINE') {
        query.status = { $in: ['ONLINE', 'online', 'ACTIVE', 'active'] };
      } else if (availUpper === 'OFFLINE') {
        query.status = { $nin: ['ONLINE', 'online', 'ACTIVE', 'active'] };
      }
    }

    // Registration fee: PAID / FREE (paid ₹0) / UNPAID
    Object.assign(query, registrationFeeQuery(req.query.registrationFeeStatus));

    // Filter by Worker Type (TEAM_LEADER vs TEAM_MEMBER vs INDEPENDENT / WORKER)
    if (workerType && workerType !== 'all') {
      const typeUpper = workerType.toUpperCase();
      if (typeUpper === 'TEAM_LEADER') {
        query.workerType = 'TEAM_LEADER';
      } else if (typeUpper === 'TEAM_MEMBER') {
        query.workerType = { $ne: 'TEAM_LEADER' };
        query.teamId = { $ne: null };
      } else if (typeUpper === 'INDEPENDENT') {
        query.workerType = { $ne: 'TEAM_LEADER' };
        query.$or = [{ teamId: null }, { teamId: { $exists: false } }];
      } else if (typeUpper === 'WORKER') {
        query.workerType = { $ne: 'TEAM_LEADER' };
      }
    }

    // Search by name, email, phone, category, or skills
    if (search) {
      query.$or = [
        { name: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } },
        { phone: { $regex: search, $options: 'i' } },
        { serviceCategory: { $regex: search, $options: 'i' } },
        { skills: { $regex: search, $options: 'i' } }
      ];
    }

    // Apply Geographic Scope Filter for scoped Admins
    const scopeFilter = buildAdminScopeFilter(req.user, 'worker');
    const finalQuery = Object.keys(scopeFilter).length > 0
      ? { $and: [query, scopeFilter] }
      : query;

    if (req.query.createdByMe === 'true' && req.user?._id) {
      query.createdByAdmin = req.user._id;
    }

    // Pagination
    const skip = (parseInt(page) - 1) * parseInt(limit);

    // Fetch workers and total count in parallel with .lean()
    const [workers, total] = await Promise.all([
      Worker.find(finalQuery)
        .select('-password')
        .populate('createdByAdmin', 'name email role')
        .populate({
          path: 'teamId',
          select: 'name status memberCount leaderId',
          populate: {
            path: 'leaderId',
            select: 'name phone profilePhoto'
          }
        })
        .populate('managedByLeaderId', 'name phone profilePhoto')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      Worker.countDocuments(finalQuery)
    ]);

    // Batch aggregate jobs & ratings in 2 single queries instead of 2N queries
    const Review = require('../../models/Review');
    const workerIds = workers.map(w => w._id);

    const [completedJobsStats, reviewStats] = await Promise.all([
      workerIds.length > 0
        ? Booking.aggregate([
            { $match: { workerId: { $in: workerIds }, status: BOOKING_STATUS.COMPLETED } },
            { $group: { _id: '$workerId', count: { $sum: 1 } } }
          ])
        : [],
      workerIds.length > 0
        ? Review.aggregate([
            { $match: { workerId: { $in: workerIds } } },
            { $group: { _id: '$workerId', avgRating: { $avg: '$rating' } } }
          ])
        : []
    ]);

    const jobsMap = new Map(completedJobsStats.map(item => [item._id.toString(), item.count]));
    const ratingsMap = new Map(reviewStats.map(item => [item._id.toString(), Number(item.avgRating.toFixed(1))]));

    // Real team size for each leader on this page. Members are tied to a leader two ways (the team that names the
    // leader, and managedByLeaderId), and Team.memberCount can drift, so count the linked workers from the leader's side.
    const pageLeaderIds = workers.filter(w => w.workerType === 'TEAM_LEADER').map(w => w._id);
    const teamSizeMap = new Map();
    if (pageLeaderIds.length > 0) {
      const Team = require('../../models/Team');
      const teams = await Team.find({ leaderId: { $in: pageLeaderIds } }).select('_id leaderId').lean();
      const leaderByTeam = new Map(teams.map(t => [t._id.toString(), t.leaderId.toString()]));
      const linked = await Worker.find({
        _id: { $nin: pageLeaderIds },
        $or: [{ teamId: { $in: teams.map(t => t._id) } }, { managedByLeaderId: { $in: pageLeaderIds } }]
      }).select('teamId managedByLeaderId').lean();

      const membersOf = new Map(); // leaderId -> Set(memberId), so a member linked both ways counts once
      const add = (leaderId, memberId) => {
        if (!leaderId) return;
        if (!membersOf.has(leaderId)) membersOf.set(leaderId, new Set());
        membersOf.get(leaderId).add(memberId);
      };
      linked.forEach(m => {
        const id = m._id.toString();
        if (m.teamId) add(leaderByTeam.get(m.teamId.toString()), id);
        if (m.managedByLeaderId) add(m.managedByLeaderId.toString(), id);
      });
      membersOf.forEach((set, leaderId) => teamSizeMap.set(leaderId, set.size));
    }

    const dynamicWorkers = workers.map(w => {
      const idStr = w._id.toString();
      const isLeader = w.workerType === 'TEAM_LEADER';
      return {
        ...w,
        ...(isLeader ? { teamMemberCount: teamSizeMap.get(idStr) || 0 } : {}),
        totalJobs: jobsMap.get(idStr) ?? w.totalJobs ?? 0,
        rating: ratingsMap.get(idStr) ?? w.rating ?? 0
      };
    });

    // Base filter for counting types (respecting status filter if applied)
    const baseCountQuery = {};
    if (approvalStatus) {
      baseCountQuery.approvalStatus = approvalStatus;
    }
    const finalBaseCount = Object.keys(scopeFilter).length > 0
      ? { $and: [baseCountQuery, scopeFilter] }
      : baseCountQuery;

    const noTeamCond = { $or: [{ teamId: null }, { teamId: { $exists: false } }] };
    const hasTeamCond = { teamId: { $ne: null } };

    const [totalWorkersCount, independentCount, teamMemberCount, teamLeaderCount, myWorkersCount, onlineWorkersCount, offlineWorkersCount] = await Promise.all([
      Worker.countDocuments(finalBaseCount),
      Worker.countDocuments({ ...finalBaseCount, workerType: { $ne: 'TEAM_LEADER' }, ...noTeamCond }),
      Worker.countDocuments({ ...finalBaseCount, workerType: { $ne: 'TEAM_LEADER' }, ...hasTeamCond }),
      Worker.countDocuments({ ...finalBaseCount, workerType: 'TEAM_LEADER' }),
      req.user?._id ? Worker.countDocuments({ createdByAdmin: req.user._id }) : 0,
      Worker.countDocuments({ ...finalBaseCount, status: { $in: ['ONLINE', 'online', 'ACTIVE', 'active'] } }),
      Worker.countDocuments({ ...finalBaseCount, status: { $nin: ['ONLINE', 'online', 'ACTIVE', 'active'] } })
    ]);

    res.status(200).json({
      success: true,
      data: dynamicWorkers,
      counts: {
        total: totalWorkersCount,
        independent: independentCount,
        teamMember: teamMemberCount,
        teamLeader: teamLeaderCount,
        myRegistrations: myWorkersCount,
        online: onlineWorkersCount,
        offline: offlineWorkersCount
      },
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get all workers error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch workers. Please try again.'
    });
  }
};

/**
 * Get worker details
 */
const getWorkerDetails = async (req, res) => {
  try {
    const { id } = req.params;

    const worker = await Worker.findById(id).select('-password').populate('createdByAdmin', 'name email role');

    if (!worker) {
      return res.status(404).json({
        success: false,
        message: 'Worker not found'
      });
    }

    // IDOR protection: verify worker is within admin's geographic scope
    if (!verifyResourceScope(req.user, worker.toObject ? worker.toObject() : worker, 'worker')) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. This worker is outside your assigned geographic scope.'
      });
    }

    // Get worker booking stats
    const jobStats = await Booking.aggregate([
      {
        $match: { workerId: worker._id }
      },
      {
        $group: {
          _id: null,
          totalJobs: { $sum: 1 },
          completedJobs: {
            $sum: {
              $cond: [{ $eq: ['$status', BOOKING_STATUS.COMPLETED] }, 1, 0]
            }
          },
          // Assuming workers might get paid or we just track job value
          totalJobValue: {
            $sum: '$finalAmount'
          }
        }
      }
    ]);

    // If Team Leader or linked to a team, fetch team details
    let team = null;
    let teamMembers = [];
    if (worker.workerType === 'TEAM_LEADER' || worker.teamId) {
      try {
        const Team = require('../../models/Team');
        // A leader's own team is the one that names them as leader (their teamId can be missing or stale)
        if (worker.workerType === 'TEAM_LEADER') {
          team = await Team.findOne({ leaderId: worker._id })
            .populate('leaderId', 'name phone profilePhoto workerType status')
            .lean();
        }
        if (!team && worker.teamId) {
          team = await Team.findById(worker.teamId)
            .populate('leaderId', 'name phone profilePhoto workerType status')
            .lean();
        }

        // Roster: workers in the leader's team, plus any tied to them through managedByLeaderId
        if (worker.workerType === 'TEAM_LEADER') {
          teamMembers = await Worker.find({
            _id: { $ne: worker._id },
            $or: [...(team?._id ? [{ teamId: team._id }] : []), { managedByLeaderId: worker._id }]
          })
            .select('name phone status skills rating profilePhoto dailyRate hourlyRate hasBike')
            .lean();
        } else if (team && team._id) {
          teamMembers = await Worker.find({ teamId: team._id, _id: { $ne: worker._id } })
            .select('name phone status skills rating profilePhoto dailyRate hourlyRate hasBike')
            .lean();
        }
      } catch (teamErr) {
        console.error('Error fetching team for worker:', teamErr);
      }
    }

    res.status(200).json({
      success: true,
      data: {
        worker,
        team,
        teamMembers,
        stats: jobStats[0] || {
          totalJobs: 0,
          completedJobs: 0,
          totalJobValue: 0
        }
      }
    });
  } catch (error) {
    console.error('Get worker details error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch worker details. Please try again.'
    });
  }
};

/**
 * Approve worker registration
 */
const approveWorker = async (req, res) => {
  try {
    const { id } = req.params;

    const worker = await Worker.findById(id);

    if (!worker) {
      return res.status(404).json({
        success: false,
        message: 'Worker not found'
      });
    }

    if (!verifyResourceScope(req.user, worker.toObject ? worker.toObject() : worker, 'worker')) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. This worker is outside your assigned geographic scope.'
      });
    }

    const wasApproved = worker.approvalStatus === 'approved';
    worker.approvalStatus = 'approved';
    worker.isActive = true;
    worker.approvalDate = new Date();
    await worker.save();

    await auditAdminAction(
      req,
      'APPROVE_WORKER',
      'WORKER_MANAGEMENT',
      `Approved worker application for "${worker.name}" (${worker.phone})`,
      worker._id,
      'Worker',
      worker.name
    );

    // Trigger Referral Reward Qualification if worker was referred
    try {
      const referralService = require('../../services/referralService');
      await referralService.qualifyAndRewardReferral({
        referredUserId: worker._id,
        event: 'approval'
      });
    } catch (refErr) {
      console.error('Referral qualification error for approved worker:', refErr);
    }

    // Send notification to worker
    try {
      await createNotification({
        workerId: worker._id,
        type: 'worker_approved',
        title: '🎉 Worker Account Approved!',
        message: 'Congratulations! Your worker account has been approved by the admin. You can now login.',
        relatedId: worker._id,
        relatedType: 'worker',
        data: { workerId: worker._id, status: 'approved' },
        pushData: { type: 'worker_alert', link: '/worker/login' }
      });
    } catch (notifErr) {
      console.error('Failed to send worker approval notification:', notifErr);
    }

    // SMS + email, only when the status really changes (not on a repeated click)
    if (!wasApproved) {
      notifyAccountApproved({ roleLabel: 'Worker', name: worker.name, phone: worker.phone, email: worker.email });
    }

    res.status(200).json({
      success: true,
      message: 'Worker approved successfully',
      data: worker
    });
  } catch (error) {
    console.error('Approve worker error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to approve worker. Please try again.'
    });
  }
};

/**
 * Reject worker registration
 */
const rejectWorker = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    const worker = await Worker.findById(id);

    if (!worker) {
      return res.status(404).json({
        success: false,
        message: 'Worker not found'
      });
    }

    if (!verifyResourceScope(req.user, worker.toObject ? worker.toObject() : worker, 'worker')) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. This worker is outside your assigned geographic scope.'
      });
    }

    worker.approvalStatus = 'rejected';
    worker.isActive = false;
    worker.rejectionReason = reason || 'Application does not meet requirements';
    await worker.save();
    await forceWorkerOffline(worker._id);

    await auditAdminAction(
      req,
      'REJECT_WORKER',
      'WORKER_MANAGEMENT',
      `Rejected worker application for "${worker.name}" (${worker.phone}) - ${reason || 'No reason'}`,
      worker._id,
      'Worker',
      worker.name
    );

    // Send notification to worker
    try {
      await createNotification({
        workerId: worker._id,
        type: 'worker_rejected',
        title: 'Worker Application Status',
        message: `Your worker application was rejected by the admin.${reason ? ` Reason: ${reason}` : ''}`,
        relatedId: worker._id,
        relatedType: 'worker',
        data: { workerId: worker._id, status: 'rejected', reason: worker.rejectionReason }
      });
    } catch (notifErr) {
      console.error('Failed to send worker rejection notification:', notifErr);
    }

    res.status(200).json({
      success: true,
      message: 'Worker rejected successfully',
      data: worker
    });
  } catch (error) {
    console.error('Reject worker error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to reject worker. Please try again.'
    });
  }
};

/**
 * Suspend worker
 */
const suspendWorker = async (req, res) => {
  try {
    const { id } = req.params;

    const worker = await Worker.findById(id);

    if (!worker) {
      return res.status(404).json({
        success: false,
        message: 'Worker not found'
      });
    }

    if (!verifyResourceScope(req.user, worker.toObject ? worker.toObject() : worker, 'worker')) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. This worker is outside your assigned geographic scope.'
      });
    }

    worker.approvalStatus = 'suspended';
    worker.isActive = false;
    await worker.save();
    await forceWorkerOffline(worker._id);

    res.status(200).json({
      success: true,
      message: 'Worker suspended successfully',
      data: worker
    });
  } catch (error) {
    console.error('Suspend worker error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to suspend worker. Please try again.'
    });
  }
};

/**
 * Get worker jobs
 */
const getWorkerJobs = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, page = 1, limit = 20 } = req.query;

    const query = { workerId: id };
    if (status) {
      query.status = status;
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const jobs = await Booking.find(query)
      .populate('userId', 'name phone')
      .populate('serviceId', 'title iconUrl')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Booking.countDocuments(query);

    res.status(200).json({
      success: true,
      data: jobs,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get worker jobs error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch worker jobs.'
    });
  }
};

/**
 * Get worker earnings
 */
const getWorkerEarnings = async (req, res) => {
  // Placeholder for now, can be expanded if we track granular worker earnings
  res.status(200).json({
    success: true,
    data: {
      totalEarnings: 0
    }
  });
};

/**
 * Record money the admin paid a worker outside the app: it comes out of the worker's wallet
 */
const payWorker = async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, paymentMethod, reference, notes, requestId } = req.body;

    const worker = await Worker.findById(id).select('-password').lean();
    if (!worker) {
      return res.status(404).json({ success: false, message: 'Worker not found' });
    }
    if (!verifyResourceScope(req.user, worker, 'worker')) {
      return res.status(403).json({ success: false, message: 'Access denied. This worker is outside your assigned geographic scope.' });
    }

    const { recordAdminPayout } = require('../../services/workerPayoutService');
    const result = await recordAdminPayout({
      workerId: worker._id, amount, paymentMethod, reference, notes, requestId, adminId: req.user._id
    });

    if (!result.duplicate) {
      await auditAdminAction(
        req, 'PAY_WORKER', 'WORKER_MANAGEMENT',
        `Recorded payment of ₹${Number(amount)} to worker "${worker.name}" (${worker.phone})`,
        worker._id, 'Worker', worker.name, { amount: Number(amount), paymentMethod, reference: reference || null }
      );
    }

    res.status(200).json({
      success: true,
      message: result.duplicate ? 'This payment was already recorded' : `Recorded payment of ₹${Number(amount)} to ${worker.name}`,
      data: { balance: result.balance.walletBalance, summary: result.balance }
    });
  } catch (error) {
    if (!error.status) console.error('Pay worker error:', error);
    res.status(error.status || 500).json({
      success: false,
      message: error.status ? error.message : 'Failed to process payment. Please try again.'
    });
  }
};

/**
 * Full statement of one worker: registration fee, jobs, money history and who owes whom
 */
const getWorkerReport = async (req, res) => {
  try {
    const { getWorkerReport: build } = require('../../services/workerReportService');
    const report = await build(req.params.id, { from: req.query.from, to: req.query.to });
    if (!report) {
      return res.status(404).json({ success: false, message: 'Worker not found' });
    }
    const { scopeDoc, ...data } = report;
    if (!verifyResourceScope(req.user, scopeDoc, 'worker')) {
      return res.status(403).json({ success: false, message: 'Access denied. This worker is outside your assigned geographic scope.' });
    }
    res.status(200).json({ success: true, data });
  } catch (error) {
    console.error('Get worker report error:', error);
    res.status(500).json({ success: false, message: 'Failed to load the worker report.' });
  }
};

/**
 * Get all worker jobs (global)
 */
/** Adds `hourlyPay` (worked / paid / booked time and the farmer's pay-full-time choice) to worker job rows, from their assignments. */
const attachHourlyPay = async (rows) => {
  const IndWorkerAssignment = require('../../models/IndWorkerAssignment');
  const { hourlyPayForAdmin } = require('../../services/workerSettlementService');
  const ids = rows.map(b => b._id).filter(Boolean);
  const reqIds = [...new Set(rows.map(b => b.workerRequestId).filter(Boolean).map(String))];
  if (!ids.length) return rows;
  const asg = await IndWorkerAssignment.find({ $or: [{ legacyBookingId: { $in: ids } }, ...(reqIds.length ? [{ parentRequestId: { $in: reqIds } }] : [])] })
    .select('legacyBookingId parentRequestId workerId bookingType workedMinutes paidMinutes bookedBaseMinutes payFullTime payFullTimeAt').lean();
  const byBooking = new Map(); const byReqWorker = new Map();
  for (const a of asg) {
    if (a.legacyBookingId) byBooking.set(String(a.legacyBookingId), a);
    byReqWorker.set(`${a.parentRequestId}_${a.workerId}`, a);
  }
  return rows.map(b => {
    const a = byBooking.get(String(b._id)) || byReqWorker.get(`${b.workerRequestId}_${b.workerId?._id || b.workerId}`);
    const hourlyPay = a ? hourlyPayForAdmin(a) : null;
    return hourlyPay ? { ...b, hourlyPay } : b;
  });
};

const getAllWorkerJobs = async (req, res) => {
  try {
    const { status, page = 1, limit = 20, search } = req.query;

    const query = { workerId: { $exists: true, $ne: null } };
    if (status && status !== 'all') {
      if (status === 'completed') {
        query.status = { $in: [BOOKING_STATUS.COMPLETED, 'completed', 'work_done'] };
      } else if (status === 'in_progress') {
        query.status = { $in: ['in_progress', 'confirmed', 'accepted', 'journey_started', 'started'] };
      } else if (status === 'awaiting_payment' || status === 'pending') {
        // Same set the stats count uses, so the tab shows exactly what its badge counts
        query.status = { $in: ['pending', 'awaiting_payment'] };
      } else {
        query.status = status;
      }
    }

    // Pagination
    const skip = (parseInt(page) - 1) * parseInt(limit);

    // If search is provided, match by bookingNumber, serviceName, worker or farmer info
    if (search && search.trim()) {
      const searchRegex = { $regex: search.trim(), $options: 'i' };
      const [matchingWorkers, matchingUsers] = await Promise.all([
        Worker.find({ $or: [{ name: searchRegex }, { phone: searchRegex }, { email: searchRegex }] }).select('_id'),
        User.find({ $or: [{ name: searchRegex }, { phone: searchRegex }, { email: searchRegex }] }).select('_id')
      ]);

      const workerIds = matchingWorkers.map(w => w._id);
      const userIds = matchingUsers.map(u => u._id);

      query.$or = [
        { bookingNumber: searchRegex },
        { serviceName: searchRegex },
        { cropType: searchRegex },
        { workerId: { $in: workerIds } },
        { userId: { $in: userIds } }
      ];
    }

    const jobs = await Booking.find(query)
      .populate('workerId', 'name phone email gender dateOfBirth profilePhoto profileImage workerType skills serviceCategories address rating totalJobs completedJobs experienceYears hourlyRate dailyRate approvalStatus isOfflineMember')
      .populate('userId', 'name phone email address')
      .populate('serviceId', 'title iconUrl serviceCategory')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Booking.countDocuments(query);

    // Quick stats for worker bookings tab
    const [allCount, completedCount, inProgressCount, pendingCount, cancelledCount, openRequestsCount, closedRequestsCount] = await Promise.all([
      Booking.countDocuments({ workerId: { $exists: true, $ne: null } }),
      Booking.countDocuments({ workerId: { $exists: true, $ne: null }, status: { $in: [BOOKING_STATUS.COMPLETED, 'work_done', 'completed'] } }),
      Booking.countDocuments({ workerId: { $exists: true, $ne: null }, status: { $in: ['in_progress', 'confirmed', 'accepted', 'journey_started', 'started'] } }),
      Booking.countDocuments({ workerId: { $exists: true, $ne: null }, status: { $in: ['pending', 'awaiting_payment'] } }),
      Booking.countDocuments({ workerId: { $exists: true, $ne: null }, status: BOOKING_STATUS.CANCELLED }),
      WorkerBookingRequest.countDocuments({ status: { $in: OPEN_REQUEST_STATUSES } }),
      WorkerBookingRequest.countDocuments({ status: { $in: CLOSED_REQUEST_STATUSES } })
    ]);

    res.status(200).json({
      success: true,
      data: await attachHourlyPay(await require('../../services/addOnService').attachAddOnOfToBookings(jobs)),
      stats: {
        total: allCount,
        completed: completedCount,
        inProgress: inProgressCount,
        pending: pendingCount,
        cancelled: cancelledCount,
        openRequests: openRequestsCount,
        closedRequests: closedRequestsCount
      },
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get all worker jobs error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch all worker jobs.'
    });
  }
};

/**
 * Get comprehensive worker analytics
 */
const getWorkerAnalytics = async (req, res) => {
  try {
    // 1. Overall counts
    const [
      totalWorkers,
      totalTeamLeaders,
      totalIndependentWorkers,
      approvedWorkers,
      pendingWorkers,
      suspendedWorkers,
      rejectedWorkers
    ] = await Promise.all([
      Worker.countDocuments(),
      Worker.countDocuments({ workerType: 'TEAM_LEADER' }),
      Worker.countDocuments({ workerType: { $ne: 'TEAM_LEADER' } }),
      Worker.countDocuments({ approvalStatus: 'approved' }),
      Worker.countDocuments({ approvalStatus: 'pending' }),
      Worker.countDocuments({ approvalStatus: 'suspended' }),
      Worker.countDocuments({ approvalStatus: 'rejected' })
    ]);

    // 2. Booking stats for workers
    const workerJobStats = await Booking.aggregate([
      {
        $match: {
          workerId: { $exists: true, $ne: null }
        }
      },
      {
        $group: {
          _id: null,
          totalJobs: { $sum: 1 },
          completedJobs: {
            $sum: {
              $cond: [
                { $in: ['$status', [BOOKING_STATUS.COMPLETED, 'completed', 'work_done']] },
                1,
                0
              ]
            }
          },
          cancelledJobs: {
            $sum: {
              $cond: [
                { $eq: ['$status', BOOKING_STATUS.CANCELLED] },
                1,
                0
              ]
            }
          },
          inProgressJobs: {
            $sum: {
              $cond: [
                { $in: ['$status', ['in_progress', 'confirmed', 'accepted', 'journey_started', 'started']] },
                1,
                0
              ]
            }
          },
          totalRevenue: {
            $sum: {
              $cond: [
                { $in: ['$status', [BOOKING_STATUS.COMPLETED, 'completed', 'work_done']] },
                { $ifNull: ['$finalAmount', '$basePrice', 0] },
                0
              ]
            }
          }
        }
      }
    ]);

    const jobSummary = workerJobStats[0] || {
      totalJobs: 0,
      completedJobs: 0,
      cancelledJobs: 0,
      inProgressJobs: 0,
      totalRevenue: 0
    };

    // 3. Average rating
    const ratingStats = await Worker.aggregate([
      { $match: { rating: { $gt: 0 } } },
      { $group: { _id: null, avgRating: { $avg: '$rating' }, count: { $sum: 1 } } }
    ]);
    const avgRating = ratingStats[0]?.avgRating ? Number(ratingStats[0].avgRating.toFixed(1)) : 4.8;

    // 4. Monthly booking trends (last 6 months)
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

    const monthlyTrends = await Booking.aggregate([
      {
        $match: {
          workerId: { $exists: true, $ne: null },
          createdAt: { $gte: sixMonthsAgo }
        }
      },
      {
        $group: {
          _id: {
            $dateToString: { format: '%Y-%m', date: '$createdAt' }
          },
          totalBookings: { $sum: 1 },
          completedBookings: {
            $sum: {
              $cond: [
                { $in: ['$status', [BOOKING_STATUS.COMPLETED, 'completed', 'work_done']] },
                1,
                0
              ]
            }
          },
          revenue: {
            $sum: {
              $cond: [
                { $in: ['$status', [BOOKING_STATUS.COMPLETED, 'completed', 'work_done']] },
                { $ifNull: ['$finalAmount', '$basePrice', 0] },
                0
              ]
            }
          }
        }
      },
      { $sort: { _id: 1 } }
    ]);

    // 5. Skills Distribution from Workers
    const skillsAggregation = await Worker.aggregate([
      { $unwind: '$skills' },
      { $group: { _id: '$skills', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 8 }
    ]);

    // 6. Top Performing Workers (based on completed jobs and rating)
    const topWorkers = await Worker.find({ approvalStatus: 'approved' })
      .select('name phone profilePhoto profileImage workerType skills rating totalJobs completedJobs wallet status')
      .sort({ completedJobs: -1, rating: -1, totalJobs: -1 })
      .limit(8);

    res.status(200).json({
      success: true,
      data: {
        summary: {
          totalWorkers,
          totalTeamLeaders,
          totalIndependentWorkers,
          approvedWorkers,
          pendingWorkers,
          suspendedWorkers,
          rejectedWorkers,
          totalJobs: jobSummary.totalJobs,
          completedJobs: jobSummary.completedJobs,
          cancelledJobs: jobSummary.cancelledJobs,
          inProgressJobs: jobSummary.inProgressJobs,
          totalRevenue: jobSummary.totalRevenue,
          avgRating
        },
        workerTypeDistribution: [
          { name: 'Team Leaders', value: totalTeamLeaders, color: '#f59e0b' },
          { name: 'Independent Workers', value: totalIndependentWorkers, color: '#3b82f6' }
        ],
        statusDistribution: [
          { name: 'Approved', value: approvedWorkers, color: '#10b981' },
          { name: 'Pending', value: pendingWorkers, color: '#f59e0b' },
          { name: 'Suspended', value: suspendedWorkers, color: '#ef4444' },
          { name: 'Rejected', value: rejectedWorkers, color: '#64748b' }
        ],
        monthlyTrends: monthlyTrends.map(item => ({
          month: item._id,
          totalBookings: item.totalBookings,
          completedBookings: item.completedBookings,
          revenue: item.revenue
        })),
        skillsDistribution: skillsAggregation.map(item => ({
          skill: item._id || 'General Work',
          count: item.count
        })),
        topWorkers
      }
    });
  } catch (error) {
    console.error('Get worker analytics error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch worker analytics.'
    });
  }
};

/**
 * Get worker payments summary
 */
const getWorkerPaymentsSummary = async (req, res) => {
  try {
    // For now, return workers with non-zero balances or recent job activity
    const workers = await Worker.find({
      'wallet.balance': { $exists: true }
    })
      .select('name phone wallet email serviceCategory approvalStatus')
      .sort({ 'wallet.balance': -1 });

    res.status(200).json({
      success: true,
      data: workers
    });
  } catch (error) {
    console.error('Get worker payments summary error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch worker payments summary.'
    });
  }
};

/**
 * Toggle worker active status
 */
const toggleWorkerStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { isActive } = req.body; // Expecting { isActive: true/false }

    const worker = await Worker.findById(id);

    if (!worker) {
      return res.status(404).json({
        success: false,
        message: 'Worker not found'
      });
    }

    if (!verifyResourceScope(req.user, worker.toObject ? worker.toObject() : worker, 'worker')) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. This worker is outside your assigned geographic scope.'
      });
    }

    worker.isActive = isActive;
    await worker.save();
    if (!worker.isActive) await forceWorkerOffline(worker._id);

    await auditAdminAction(
      req,
      worker.isActive ? 'ACTIVATE_WORKER' : 'DEACTIVATE_WORKER',
      'WORKER_MANAGEMENT',
      `${worker.isActive ? 'Activated' : 'Deactivated'} worker "${worker.name}" (${worker.phone})`,
      worker._id,
      'Worker',
      worker.name
    );

    res.status(200).json({
      success: true,
      message: `Worker ${isActive ? 'activated' : 'deactivated'} successfully`,
      data: worker
    });
  } catch (error) {
    console.error('Toggle worker status error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update worker status'
    });
  }
};

/**
 * Toggle worker availability (Online / Offline) by Admin
 */
const toggleWorkerAvailability = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body; // Optional: 'ONLINE' or 'OFFLINE'

    const worker = await Worker.findById(id);

    if (!worker) {
      return res.status(404).json({
        success: false,
        message: 'Worker not found'
      });
    }

    if (!verifyResourceScope(req.user, worker.toObject ? worker.toObject() : worker, 'worker')) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. This worker is outside your assigned geographic scope.'
      });
    }

    const currentStatus = String(worker.status || '').toUpperCase();
    const isCurrentlyOnline = currentStatus === 'ONLINE' || currentStatus === 'AVAILABLE' || currentStatus === 'ACTIVE';
    const newStatus = status ? status.toUpperCase() : (isCurrentlyOnline ? 'OFFLINE' : 'ONLINE');

    if (newStatus !== 'ONLINE' && newStatus !== 'OFFLINE') {
      return res.status(400).json({
        success: false,
        message: "Availability status must be either 'ONLINE' or 'OFFLINE'."
      });
    }

    if (newStatus === 'ONLINE') {
      if (['suspended', 'rejected'].includes(worker.approvalStatus) || worker.isActive === false) {
        return res.status(400).json({
          success: false,
          message: 'Cannot set a suspended, rejected, or inactive worker to ONLINE. Please approve or activate the worker account first.'
        });
      }
    }

    worker.status = newStatus;
    await worker.save();

    // Broadcast over Socket.IO to worker rooms and admin_global
    try {
      const { getIO } = require('../../sockets');
      const io = getIO();
      if (io) {
        const payload = {
          workerId: worker._id.toString(),
          status: worker.status
        };
        io.to(`worker_${worker._id.toString()}`).emit('worker_status_updated', payload);
        io.to(`worker:${worker._id.toString()}`).emit('worker_status_updated', payload);
        io.to(`worker_${worker._id.toString()}`).emit('worker_availability_changed', payload);
        io.to('admin_global').emit('worker_status_updated', payload);
      }
    } catch (sockErr) {
      console.warn('[Socket] Failed to broadcast worker availability update:', sockErr.message);
    }

    await auditAdminAction(
      req,
      'UPDATE_WORKER_AVAILABILITY',
      'WORKER_MANAGEMENT',
      `Admin set worker "${worker.name}" (${worker.phone}) availability to ${worker.status}`,
      worker._id,
      'Worker',
      worker.name
    );

    res.status(200).json({
      success: true,
      message: `Worker is now ${worker.status === 'ONLINE' ? 'Online' : 'Offline'}`,
      status: worker.status,
      data: worker
    });
  } catch (error) {
    console.error('Toggle worker availability error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update worker availability'
    });
  }
};

/**
 * Delete worker details (soft delete)
 */
const deleteWorker = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body || {};

    const worker = await Worker.findByIdAndUpdate(
      id,
      {
        $set: {
          isDeleted: true,
          isActive: false,
          status: WORKER_STATUS.OFFLINE,
          isOnline: false,
          deletedAt: new Date(),
          deletedBy: req.user?._id || null,
          deletedReason: reason || 'Deleted by admin'
        }
      },
      { new: true }
    );

    if (!worker) {
      return res.status(404).json({
        success: false,
        message: 'Worker not found'
      });
    }

    await auditAdminAction(
      req,
      'DELETE_WORKER',
      'WORKER_MANAGEMENT',
      `Soft-deleted worker "${worker.name}" (${worker.phone})`,
      worker._id,
      'Worker',
      worker.name
    );

    res.status(200).json({
      success: true,
      message: 'Worker deleted (archived) successfully'
    });
  } catch (error) {
    console.error('Delete worker error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete worker'
    });
  }
};

/**
 * Restore soft-deleted worker
 */
const restoreWorker = async (req, res) => {
  try {
    const { id } = req.params;

    const worker = await Worker.findByIdAndUpdate(
      id,
      {
        $set: {
          isDeleted: false,
          isActive: true,
          deletedAt: null,
          deletedBy: null,
          deletedReason: null
        }
      },
      { new: true }
    );

    if (!worker) {
      return res.status(404).json({
        success: false,
        message: 'Worker not found'
      });
    }

    await auditAdminAction(
      req,
      'RESTORE_WORKER',
      'WORKER_MANAGEMENT',
      `Restored worker "${worker.name}" (${worker.phone})`,
      worker._id,
      'Worker',
      worker.name
    );

    res.status(200).json({
      success: true,
      message: 'Worker restored successfully',
      data: worker
    });
  } catch (error) {
    console.error('Restore worker error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to restore worker'
    });
  }
};

/**
 * Farmer worker requests nobody has been confirmed for yet (no booking / worker attached).
 *   pending                       – dispatched, waiting for workers to respond
 *   matching                      – backend still finding workers
 *   awaiting_farmer_confirmation  – workers accepted; farmer must pick and pay
 */
const getOpenWorkerRequests = async (req, res) => {
  try {
    const { page = 1, limit = 12, search, scope } = req.query;
    const pageNum = Math.max(parseInt(page) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit) || 12, 1), 100);

    // scope=closed: requests the farmer cancelled, that timed out, or that no worker took (the "Cancelled Requests" tab)
    const closed = scope === 'closed';
    const query = { status: { $in: closed ? CLOSED_REQUEST_STATUSES : OPEN_REQUEST_STATUSES } };

    if (search && search.trim()) {
      const searchRegex = { $regex: search.trim(), $options: 'i' };
      const matchingUsers = await User.find({
        $or: [{ name: searchRegex }, { phone: searchRegex }, { email: searchRegex }]
      }).select('_id');
      query.$or = [
        { workTitle: searchRegex },
        { workCategory: searchRegex },
        { farmerId: { $in: matchingUsers.map(u => u._id) } }
      ];
    }

    const [requests, total] = await Promise.all([
      WorkerBookingRequest.find(query)
        .select('farmerId workCategory workTitle bookingType bookingMode rateUnit scheduledDate startTime endTime startDate endDate numberOfDays location requiredWorkers minRate maxRate minDailyRate maxDailyRate status eligibleWorkersCount dispatchedWorkersCount acceptedWorkersCount rejectedWorkersCount bookingNumber addOnOfRequestId createdAt updatedAt cancelledAt cancelledBy rejectionReason expiresAt adminUnacceptedAlertAt requestType workerId')
        .populate('farmerId', 'name phone')
        .sort(closed ? { updatedAt: -1 } : { createdAt: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
      WorkerBookingRequest.countDocuments(query)
    ]);

    const { requestRef } = require('../../utils/bookingRef');
    const withLinks = await require('../../services/addOnService').attachAddOnOf(requests); // extra-worker requests say which booking they belong to
    res.status(200).json({
      success: true,
      data: withLinks.map((r) => ({ ...r, bookingNumber: r.bookingNumber || requestRef(r._id) })),
      pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) }
    });
  } catch (error) {
    console.error('Get open worker requests error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch open worker requests' });
  }
};

/**
 * Cancel an unconfirmed / open farmer WorkerBookingRequest (or confirmed request via its request ID)
 */
const cancelWorkerRequest = async (req, res) => {
  try {
    const mongoose = require('mongoose');
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid worker request ID' });
    }

    const request = await WorkerBookingRequest.findById(id);
    if (!request) {
      return res.status(404).json({ success: false, message: 'Worker request not found' });
    }

    const locObj = request.location?.toObject ? request.location.toObject() : (request.location || {});
    if (!verifyResourceScope(req.user, { ...locObj, address: locObj }, 'booking')) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. This request is outside your assigned geographic scope.'
      });
    }

    const rawReason = req.body?.cancellationReason || req.body?.reason || '';
    const reason = String(rawReason).trim() || 'Cancelled by admin';

    const result = await require('../../services/workerBookingCancelService').cancelWorkerBooking({
      requestId: request._id,
      actor: 'admin',
      actorId: req.user?.id || req.user?._id || null,
      reason
    });
    if (!result.ok) {
      return res.status(result.code || 400).json({ success: false, message: result.reason });
    }

    const refundAmount = result.refundAmount || 0;
    const { announceCancellation } = require('../workerControllers/farmerWorkerRequestController');
    await announceCancellation({
      request: result.request,
      workerIds: result.workerIds,
      refundAmount,
      wasConfirmed: result.wasConfirmed,
      by: 'admin'
    });

    await auditAdminAction(
      req,
      'CANCEL_WORKER_REQUEST',
      'WORKER_MANAGEMENT',
      `Cancelled worker request ${request.bookingNumber || request._id} (${reason})`,
      request._id,
      'WorkerBookingRequest',
      request.workTitle || request.workCategory || null,
      { reason, refundAmount, wasConfirmed: result.wasConfirmed }
    );

    res.status(200).json({
      success: true,
      message: refundAmount > 0
        ? `Worker request cancelled. ₹${refundAmount} refunded to the farmer's wallet.`
        : 'Worker request cancelled successfully',
      data: result.request
    });
  } catch (error) {
    console.error('Admin cancel worker request error:', error);
    res.status(500).json({ success: false, message: 'Failed to cancel worker request' });
  }
};

/** Workers an admin can ask to take an open farmer request (free + nearest first). */
const getAssignCandidates = async (req, res) => {
  try {
    const mongoose = require('mongoose');
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid worker request ID' });
    const svc = require('../../services/adminWorkerAssignService');
    const request = await WorkerBookingRequest.findById(req.params.id).lean();
    if (!request) return res.status(404).json({ success: false, message: 'Worker request not found' });
    const locObj = request.location || {};
    if (!verifyResourceScope(req.user, { ...locObj, address: locObj }, 'booking')) {
      return res.status(403).json({ success: false, message: 'Access denied. This request is outside your assigned geographic scope.' });
    }
    const blocked = svc.whyNotAssignable(request);
    if (blocked) return res.status(200).json({ success: true, assignable: false, message: blocked, data: [] });
    const data = await svc.listCandidates(request, { all: req.query.all === '1' || req.query.all === 'true', search: req.query.search });
    res.status(200).json({ success: true, assignable: true, data });
  } catch (error) {
    console.error('Admin assign candidates error:', error);
    res.status(500).json({ success: false, message: 'Failed to load workers' });
  }
};

/** Ask one worker to take an open farmer request. The worker still accepts; the farmer still pays. */
const assignWorkerToRequest = async (req, res) => {
  try {
    const mongoose = require('mongoose');
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid worker request ID' });
    const request = await WorkerBookingRequest.findById(req.params.id).select('location bookingNumber workTitle workCategory').lean();
    if (!request) return res.status(404).json({ success: false, message: 'Worker request not found' });
    const locObj = request.location || {};
    if (!verifyResourceScope(req.user, { ...locObj, address: locObj }, 'booking')) {
      return res.status(403).json({ success: false, message: 'Access denied. This request is outside your assigned geographic scope.' });
    }
    const result = await require('../../services/adminWorkerAssignService').assignWorker(req.params.id, req.body?.workerId, req.user?.id || req.user?._id);
    if (!result.ok) return res.status(result.code || 400).json({ success: false, message: result.reason });

    await auditAdminAction(
      req, 'ASSIGN_WORKER_REQUEST', 'WORKER_MANAGEMENT',
      `Asked ${result.worker.name} to take worker request ${request.bookingNumber || request._id}`,
      request._id, 'WorkerBookingRequest', request.workTitle || request.workCategory || null,
      { workerId: String(result.worker._id) }
    );
    res.status(200).json({ success: true, message: `Request sent to ${result.worker.name}. They need to accept it in their app.` });
  } catch (error) {
    console.error('Admin assign worker error:', error);
    res.status(500).json({ success: false, message: 'Failed to assign worker' });
  }
};

/**
 * Add worker directly by Admin
 */
const addWorker = async (req, res) => {
  try {
    const {
      name, email, phone, workerType, serviceCategory, skills,
      hourlyRate, dailyRate, gender, dateOfBirth,
      hasBike, drivingLicenseNumber, aadharNumber, experienceYears,
      address, city, state, pincode, district, subDistrict
    } = req.body;

    // No smartphone: an offline worker has no app or login and works only inside a Team Leader's team
    const isOffline = req.body.isOfflineMember === true || req.body.isOfflineMember === 'true';
    let offlineLeader = null;
    let offlineTeam = null;
    let offlineFee = null;

    if (!name || (!phone && !isOffline)) {
      return res.status(400).json({ success: false, message: isOffline ? 'Name is required' : 'Name and phone are required' });
    }

    if (isOffline) {
      if (!req.body.leaderId) {
        return res.status(400).json({ success: false, message: 'Choose the Team Leader this offline worker will work under.' });
      }
      offlineLeader = await Worker.findById(req.body.leaderId);
      if (!offlineLeader || offlineLeader.workerType !== 'TEAM_LEADER' || offlineLeader.isOfflineMember || offlineLeader.approvalStatus !== 'approved' || offlineLeader.isActive === false) {
        return res.status(400).json({ success: false, message: 'The chosen Team Leader was not found or is not active.' });
      }
      if (!verifyResourceScope(req.user, offlineLeader.toObject(), 'worker')) {
        return res.status(403).json({ success: false, message: 'That Team Leader is outside your assigned area.' });
      }
      offlineTeam = offlineLeader.teamId ? await Team.findById(offlineLeader.teamId) : null;
      if (!offlineTeam) {
        offlineTeam = await Team.create({ leaderId: offlineLeader._id, name: `${offlineLeader.name}'s Team`, memberCount: 0, status: 'ACTIVE' });
        offlineLeader.teamId = offlineTeam._id;
        await offlineLeader.save();
      }
      if (offlineTeam.memberCount >= (offlineTeam.maxCapacity || 50)) {
        return res.status(400).json({ success: false, message: `That team is full (${offlineTeam.maxCapacity || 50} members).` });
      }
      offlineFee = await require('../../services/offlineMemberFeeService').getWorkerFee();
    }

    // Validate 10-digit Indian mobile number (optional for an offline worker, but valid when given)
    const cleanPhone = String(phone || '').replace(/\D/g, '').slice(-10) || null;
    const indianMobileRegex = /^[6-9]\d{9}$/;
    if (!(isOffline && !cleanPhone) && (!cleanPhone || cleanPhone.length !== 10 || !indianMobileRegex.test(cleanPhone))) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9.'
      });
    }

    const dobCheck = validateDob(dateOfBirth, { required: true });
    if (!dobCheck.ok) return res.status(400).json({ success: false, message: dobCheck.message });

    const existing = cleanPhone ? await Worker.findOne({ phone: cleanPhone }) : null;
    if (existing) {
      return res.status(400).json({ success: false, message: 'Worker with this phone already exists' });
    }

    const feeProblem = feeInputProblem(req.body);
    if (feeProblem) return res.status(400).json({ success: false, message: feeProblem });
    // Who may take the fee how: cash needs its own permission, a QR must really be paid (and not used before)
    const feeCheck = await feeCollectionCheck({ admin: req.user, body: req.body, role: 'WORKER', phone: cleanPhone });
    if (feeCheck.problem) return res.status(feeCheck.problem.status).json({ success: false, message: feeCheck.problem.message });

    // The person's phone must be verified with an OTP (super admin may skip with a reason).
    // An offline worker has no app to log in to, so there is nothing to verify.
    const phoneCheck = isOffline
      ? { ok: true, skipped: false, consume: async () => {} }
      : await requireVerifiedPhone({ admin: req.user, phone: cleanPhone, role: 'WORKER', body: req.body });
    if (!phoneCheck.ok) return res.status(phoneCheck.status).json({ success: false, message: phoneCheck.message, code: phoneCheck.code });
    const pinCheck = adminMpinCheck({ body: req.body, phoneCheck, allowed: !isOffline });
    if (pinCheck.problem) return res.status(pinCheck.problem.status).json({ success: false, message: pinCheck.problem.message });

    // Aadhaar card photos (take a photo or upload): uploaded before the account is created so a bad file creates nothing
    let aadharFrontUrl = null; let aadharBackUrl = null;
    try {
      aadharFrontUrl = await uploadAdminDocument(req.body.aadharDocument, 'workers/documents', 'Aadhaar front photo');
      aadharBackUrl = await uploadAdminDocument(req.body.aadharBackDocument, 'workers/documents', 'Aadhaar back photo');
    } catch (docErr) {
      return res.status(docErr.status || 400).json({ success: false, message: docErr.message });
    }

    // A scoped admin can only add people who live inside their assigned area
    const outOfArea = addressScopeProblem(req.user, { state, district, subDistrict });
    if (outOfArea) return res.status(403).json({ success: false, message: outOfArea });

    // Auto-assign admin's scope fields (Phase 4: scope enforcement on create)
    const scopeFields = extractAdminScopeFields(req.user);

    const dlNumber = (hasBike && drivingLicenseNumber)
      ? String(drivingLicenseNumber).toUpperCase().trim().replace(/[^A-Z0-9-]/g, '').slice(0, 20)
      : null;

    const aadharClean = aadharNumber
      ? String(aadharNumber).replace(/\D/g, '').slice(0, 12)
      : null;

    const exp = (!isNaN(Number(experienceYears)) && Number(experienceYears) >= 0)
      ? Number(experienceYears)
      : 0;

    let photoUrl = null;
    try {
      photoUrl = await uploadAdminProfilePhoto(req.body.profilePhoto, 'workers/profile');
    } catch (photoErr) {
      return res.status(photoErr.status || 400).json({ success: false, message: photoErr.message });
    }

    const worker = await Worker.create({
      name: name.trim(),
      ...(photoUrl ? { profilePhoto: photoUrl } : {}),
      email: isOffline ? undefined : (email || undefined), // never null: a sparse unique index still counts null, so a second worker without an email would be refused
      phone: cleanPhone || undefined,
      workerType: isOffline ? 'WORKER' : (['WORKER', 'TEAM_LEADER'].includes(workerType) ? workerType : 'WORKER'),
      gender: ['male', 'female', 'other'].includes(String(gender || '').toLowerCase()) ? String(gender).toLowerCase() : 'male',
      dateOfBirth: dobCheck.dob,
      // The model stores a list (serviceCategories); the old single `serviceCategory` field was silently dropped
      serviceCategories: Array.isArray(req.body.serviceCategories) ? req.body.serviceCategories : (serviceCategory ? [serviceCategory] : []),
      skills: Array.isArray(skills) ? skills : (skills ? [skills] : []),
      hourlyRate: Number(hourlyRate) || 0,
      dailyRate: Number(dailyRate) || 0,
      hasBike: Boolean(hasBike),
      drivingLicense: {
        number: dlNumber || null,
        document: null
      },
      aadhar: {
        number: aadharClean || null,
        document: aadharFrontUrl,
        backDocument: aadharBackUrl
      },
      experienceYears: exp,
      approvalStatus: 'approved',
      approvalDate: new Date(),
      // An offline worker stays inactive until the registration fee is paid (admin collects it now, or the leader pays later)
      isActive: isOffline ? !(offlineFee.amount > 0 && !req.body.feeCollected) : true,
      isPhoneVerified: !isOffline,
      ...(isOffline ? {
        isOfflineMember: true,
        managedByLeaderId: offlineLeader._id,
        teamId: offlineTeam._id,
        role: 'worker',
        status: 'active',
        isAvailable: true,
        verified: true,
        registrationFeeStatus: offlineFee.amount > 0 ? 'UNPAID' : 'PAID',
        registrationFeeVersion: offlineFee.version
      } : {}),
      ...scopeFields,
      createdByAdmin: req.user?._id || null,
      createdByType: req.user?.role === 'super_admin' ? 'SUPER_ADMIN' : 'ADMIN',
      creationSource: isOffline ? 'OFFLINE_MEMBER_CREATED' : (req.user?.role === 'super_admin' ? 'SUPER_ADMIN_CREATED' : 'ADMIN_CREATED'),
      createdByAdminSnapshot: req.user ? {
        adminId: req.user._id,
        name: req.user.name,
        email: req.user.email,
        role: req.user.role
      } : null,
      address: {
        addressLine1: address || '',
        city: city || req.user?.cityName || '',
        district: scopeFields.districtName || district || req.user?.districtName || '',
        subDistrict: scopeFields.subDistrictName || subDistrict || req.user?.subDistrictName || '',
        districtId: scopeFields.districtId || null,
        subDistrictId: scopeFields.subDistrictId || null,
        state: state || req.user?.stateName || 'Maharashtra',
        pincode: pincode || ''
      }
    });

    await phoneCheck.consume();
    let pinNote = '';
    try { if (await applyAdminMpin(worker, pinCheck.mpin)) pinNote = ' Login PIN set by admin.'; }
    catch (pinErr) { console.error('Add worker: PIN not saved:', pinErr); pinNote = ' Login PIN was NOT saved (the person sets it at first login).'; }

    if (isOffline) {
      await Team.updateOne({ _id: offlineTeam._id }, { $inc: { memberCount: 1 } });
    }

    // The account exists now: a fee-recording problem must not look like a failed signup (a retry would say "already exists")
    let feeNote = '';
    let feeWarning = '';
    if (req.body.feeCollected) {
      try {
        const fee = await recordAdminCollectedFee({ account: worker, role: 'WORKER', method: req.body.feeMethod, adminId: req.user?._id, reference: req.body.feeReference, qr: feeCheck.qr });
        if (fee.collected && isOffline && !worker.isActive) { worker.isActive = true; await worker.save(); }
        if (fee.collected) feeNote = ` Registration fee ₹${fee.amount} collected (${req.body.feeMethod === 'qr' ? 'by Razorpay QR' : req.body.feeMethod === 'online' ? 'online' : 'cash'}).`;
      } catch (feeErr) {
        console.error('Add worker: fee record failed:', feeErr);
        feeNote = ' Registration fee was NOT recorded (error).';
        feeWarning = ' The registration fee could not be recorded, so the worker will be asked to pay it at first login.';
      }
    }

    await auditAdminAction(
      req,
      'CREATE_WORKER',
      'WORKER_MANAGEMENT',
      `Registered worker "${worker.name}" (${worker.phone}) [Type: ${isOffline ? `OFFLINE member of ${offlineLeader.name}` : worker.workerType}].${feeNote}${isOffline ? ' No phone OTP (offline worker).' : phoneCheck.skipped ? ` Phone OTP skipped: ${phoneCheck.reason}.` : ' Phone verified by OTP.'}${pinNote}`,
      worker._id,
      'Worker',
      worker.name
    );

    res.status(201).json({
      success: true,
      message: isOffline
        ? `Offline worker added to ${offlineLeader.name}'s team.${worker.isActive ? '' : ` The ₹${offlineFee.amount} registration fee is still unpaid, so they stay inactive until the leader pays it.`}${feeWarning}`
        : `Worker added successfully.${feeWarning}`,
      data: worker
    });
  } catch (error) {
    console.error('Admin add worker error:', error);
    res.status(500).json({ success: false, message: 'Failed to add worker: ' + error.message });
  }
};

/**
 * Move an offline worker to another Team Leader (admin only).
 * Offline workers have no login, so only an admin can re-home them.
 */
const transferOfflineWorker = async (req, res) => {
  try {
    const { leaderId } = req.body;
    if (!leaderId) return res.status(400).json({ success: false, message: 'Choose the new Team Leader.' });

    const member = await Worker.findById(req.params.id);
    if (!member || !member.isOfflineMember) {
      return res.status(404).json({ success: false, message: 'Offline worker not found.' });
    }
    if (!verifyResourceScope(req.user, member.toObject(), 'worker')) {
      return res.status(403).json({ success: false, message: 'This worker is outside your assigned area.' });
    }
    if (String(member.managedByLeaderId) === String(leaderId)) {
      return res.status(400).json({ success: false, message: 'The worker is already in that leader\'s team.' });
    }

    const newLeader = await Worker.findById(leaderId);
    if (!newLeader || newLeader.workerType !== 'TEAM_LEADER' || newLeader.isOfflineMember || newLeader.approvalStatus !== 'approved' || newLeader.isActive === false) {
      return res.status(400).json({ success: false, message: 'The new Team Leader was not found or is not active.' });
    }
    if (!verifyResourceScope(req.user, newLeader.toObject(), 'worker')) {
      return res.status(403).json({ success: false, message: 'That Team Leader is outside your assigned area.' });
    }

    // Not while the worker is on a job
    const activeJob = await Booking.findOne({
      $or: [{ workerId: member._id }, { assignedWorkers: member._id }, { selectedWorkers: member._id }],
      status: { $in: [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.ASSIGNED, BOOKING_STATUS.JOURNEY_STARTED, BOOKING_STATUS.VISITED, BOOKING_STATUS.IN_PROGRESS] }
    }).select('_id');
    const IndWorkerAssignment = require('../../models/IndWorkerAssignment');
    const openAssignment = await IndWorkerAssignment.findOne({
      workerId: member._id,
      assignmentStatus: 'CONFIRMED'
    }).select('_id');
    if (activeJob || openAssignment) {
      return res.status(400).json({ success: false, message: 'This worker has a job in progress. Transfer them after it finishes.' });
    }

    // Pay the old leader still holds for this worker must be handed over first
    const MemberPayout = require('../../models/MemberPayout');
    const heldPayout = await MemberPayout.findOne({ memberId: member._id, status: 'HELD' }).select('_id amount');
    if (heldPayout) {
      return res.status(400).json({ success: false, message: 'The current leader still holds unconfirmed pay for this worker. Settle it first, then transfer.' });
    }

    let newTeam = newLeader.teamId ? await Team.findById(newLeader.teamId) : null;
    if (!newTeam) {
      newTeam = await Team.create({ leaderId: newLeader._id, name: `${newLeader.name}'s Team`, memberCount: 0, status: 'ACTIVE' });
      newLeader.teamId = newTeam._id;
      await newLeader.save();
    }
    if (newTeam.memberCount >= (newTeam.maxCapacity || 50)) {
      return res.status(400).json({ success: false, message: `That team is full (${newTeam.maxCapacity || 50} members).` });
    }

    const oldLeaderId = member.managedByLeaderId;
    const oldTeamId = member.teamId;
    member.managedByLeaderId = newLeader._id;
    member.teamId = newTeam._id;
    await member.save();
    await Team.updateOne({ _id: newTeam._id }, { $inc: { memberCount: 1 } });
    if (oldTeamId) {
      await Team.updateOne({ _id: oldTeamId, memberCount: { $gt: 0 } }, { $inc: { memberCount: -1 } });
    }

    const oldLeader = oldLeaderId ? await Worker.findById(oldLeaderId).select('name') : null;
    for (const [to, msg] of [
      [oldLeaderId, `${member.name} was moved to another team by admin.`],
      [newLeader._id, `${member.name} was added to your team by admin.`]
    ]) {
      if (!to) continue;
      try {
        await createNotification({
          workerId: to, type: 'team_member_removed', title: 'Team update', message: msg,
          relatedId: member._id, relatedType: 'worker', data: { memberId: member._id }
        });
      } catch (e) { console.warn('transferOfflineWorker notify failed:', e.message); }
    }

    await auditAdminAction(
      req, 'TRANSFER_OFFLINE_WORKER', 'WORKER_MANAGEMENT',
      `Moved offline worker "${member.name}" from ${oldLeader?.name || 'no leader'} to ${newLeader.name}.`,
      member._id, 'Worker', member.name
    );

    res.json({ success: true, message: `${member.name} now works under ${newLeader.name}.`, data: { memberId: member._id, leaderId: newLeader._id } });
  } catch (error) {
    console.error('Admin transfer offline worker error:', error);
    res.status(500).json({ success: false, message: 'Failed to transfer worker: ' + error.message });
  }
};

module.exports = {
  transferOfflineWorker,
  getAllWorkers,
  getWorkerDetails,
  getOpenWorkerRequests,
  cancelWorkerRequest,
  getAssignCandidates,
  assignWorkerToRequest,
  approveWorker,
  rejectWorker,
  suspendWorker,
  getWorkerJobs,
  getWorkerEarnings,
  payWorker,
  getWorkerReport,
  getAllWorkerJobs,
  getWorkerAnalytics,
  getWorkerPaymentsSummary,
  toggleWorkerStatus,
  toggleWorkerAvailability,
  deleteWorker,
  restoreWorker,
  addWorker
};
