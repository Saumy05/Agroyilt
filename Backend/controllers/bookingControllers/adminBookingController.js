const Booking = require('../../models/Booking');
const WorkerBookingRequest = require('../../models/WorkerBookingRequest');
const IndWorkerAssignment = require('../../models/IndWorkerAssignment');
const Dispute = require('../../models/Dispute');
const SupportTicket = require('../../models/SupportTicket');
const AdminAuditLog = require('../../models/AdminAuditLog');
const { auditAdmin } = require('../../utils/adminAudit');
const User = require('../../models/User');
const Vendor = require('../../models/Vendor');
const Worker = require('../../models/Worker');
require('../../models/VendorEquipment');
require('../../models/Service');
require('../../models/Category');
const { validationResult } = require('express-validator');
const { BOOKING_STATUS } = require('../../utils/constants');
const { buildAdminScopeFilter, verifyResourceScope } = require('../../utils/adminScopeHelper');
const { notifySafe } = require('../../services/adminActionNotifier');
const {
  executeDisputeResolution,
  attachRaisers,
  computeRefundCap
} = require('../commonControllers/disputeController');

const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'rejected', 'expired']);
const TERMINAL_DISPUTE_STATUSES = new Set(['RESOLVED', 'DISMISSED', 'PARTIAL_SETTLEMENT', 'resolved', 'dismissed']);
const VALID_DISPUTE_REASONS = new Set([
  'Quality Issue', 'Delay / Late Arrival', 'Payment Dispute', 'No Show',
  'Poor Driver Behavior', 'OTP Refusal', 'Work Not Completed', 'Worker Absent',
  'Underpayment', 'Overbilling', 'Other'
]);

const escapeRegex = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const populateBookingQuery = (q) => q
  .populate('userId', 'name phone email addresses')
  .populate('vendorId', 'name businessName phone email address')
  .populate('serviceId', 'title description iconUrl images')
  .populate('equipmentId', 'name modelNumber images listingType')
  .populate('categoryId', 'title slug unitLabel rentByUnit')
  .populate('workerId', 'name phone workerType rating totalJobs completedJobs');

const normalizeScopeResource = (booking, workerRequest) => {
  if (booking) {
    const obj = typeof booking.toObject === 'function' ? booking.toObject() : { ...booking };
    if (workerRequest?.location) {
      obj.address = obj.address && (obj.address.district || obj.address.city || obj.address.districtId)
        ? obj.address
        : workerRequest.location;
      obj.districtId = obj.districtId || workerRequest.location.districtId;
      obj.districtName = obj.districtName || workerRequest.location.districtName;
      obj.stateId = obj.stateId || workerRequest.location.stateId;
      obj.stateName = obj.stateName || workerRequest.location.stateName;
      obj.subDistrictId = obj.subDistrictId || workerRequest.location.subDistrictId;
      obj.subDistrictName = obj.subDistrictName || workerRequest.location.subDistrictName;
    }
    return obj;
  }
  const reqObj = typeof workerRequest.toObject === 'function' ? workerRequest.toObject() : { ...workerRequest };
  return {
    ...reqObj,
    address: reqObj.location || {},
    districtId: reqObj.location?.districtId,
    districtName: reqObj.location?.districtName,
    stateId: reqObj.location?.stateId,
    stateName: reqObj.location?.stateName,
    subDistrictId: reqObj.location?.subDistrictId,
    subDistrictName: reqObj.location?.subDistrictName
  };
};

/**
 * Resolve an admin booking target from Booking._id, WorkerBookingRequest._id,
 * IndWorkerAssignment._id, or human-readable bookingNumber.
 */
async function resolveAdminBookingTarget(idOrRef) {
  const ref = String(idOrRef || '').trim().replace(/^#/, '');
  if (!ref) return { booking: null, workerRequest: null, requestedAssignmentId: null };

  const isOid = /^[0-9a-fA-F]{24}$/.test(ref);
  let booking = null;
  let workerRequest = null;
  let requestedAssignmentId = null;

  if (isOid) {
    booking = await populateBookingQuery(Booking.findById(ref));
    if (!booking) {
      workerRequest = await WorkerBookingRequest.findById(ref)
        .populate('farmerId', 'name phone email addresses')
        .populate('workerId', 'name phone workerType rating totalJobs completedJobs')
        .populate('teamLeaderId', 'name phone workerType');

      if (workerRequest) {
        const linkedBookingId = workerRequest.finalBookingId || workerRequest.finalBookingIds?.[0] || null;
        if (linkedBookingId) {
          booking = await populateBookingQuery(Booking.findById(linkedBookingId));
        }
        if (!booking) {
          booking = await populateBookingQuery(Booking.findOne({ workerRequestId: workerRequest._id }));
        }
      }
    }
    if (!booking && !workerRequest) {
      const asgn = await IndWorkerAssignment.findById(ref).select('legacyBookingId parentRequestId').lean();
      if (asgn) {
        requestedAssignmentId = asgn._id;
        if (asgn.legacyBookingId) {
          booking = await populateBookingQuery(Booking.findById(asgn.legacyBookingId));
        }
        if (asgn.parentRequestId) {
          workerRequest = await WorkerBookingRequest.findById(asgn.parentRequestId)
            .populate('farmerId', 'name phone email addresses')
            .populate('workerId', 'name phone workerType rating totalJobs completedJobs')
            .populate('teamLeaderId', 'name phone workerType');
        }
      }
    }
  } else {
    const exactRx = new RegExp(`^${escapeRegex(ref)}$`, 'i');
    booking = await populateBookingQuery(Booking.findOne({ bookingNumber: exactRx }));
    if (!booking) {
      workerRequest = await WorkerBookingRequest.findOne({ bookingNumber: exactRx })
        .populate('farmerId', 'name phone email addresses')
        .populate('workerId', 'name phone workerType rating totalJobs completedJobs')
        .populate('teamLeaderId', 'name phone workerType');
      if (workerRequest) {
        const linkedBookingId = workerRequest.finalBookingId || workerRequest.finalBookingIds?.[0] || null;
        if (linkedBookingId) {
          booking = await populateBookingQuery(Booking.findById(linkedBookingId));
        }
      }
    }
  }

  if (booking && !workerRequest && booking.workerRequestId) {
    workerRequest = await WorkerBookingRequest.findById(booking.workerRequestId)
      .populate('farmerId', 'name phone email addresses')
      .populate('workerId', 'name phone workerType rating totalJobs completedJobs')
      .populate('teamLeaderId', 'name phone workerType');
  }

  return { booking, workerRequest, requestedAssignmentId };
}

/**
 * Get all bookings with filters and search
 */
// The groups the admin Bookings cards count and filter by
const ADMIN_STATUS_GROUPS = {
  awaiting: ['searching', 'requested', 'awaiting_payment', 'pending'],
  confirmed: ['confirmed', 'accepted', 'assigned'],
  inProgress: ['journey_started', 'visited', 'in_progress', 'work_done'],
  completed: ['completed'],
  cancelled: ['cancelled', 'rejected']
};

// A worker request has no Booking record until workers have accepted and the farmer has paid, so while it is still looking
// for workers (or waiting for the farmer to pick) it would be missing from the Bookings page. These are those requests.
const OPEN_WORKER_REQUEST_STATUSES = ['pending', 'matching', 'awaiting_farmer_confirmation'];

const getAllBookings = async (req, res) => {
  try {
    const {
      status,
      paymentStatus,
      userId,
      vendorId,
      workerId,
      rental_type,
      serviceCategory,
      startDate,
      endDate,
      search,
      page = 1,
      limit = 20
    } = req.query;

    // Build query
    const query = {};

    // `status` may be one status or a comma-separated group (e.g. the dashboard cards: in_progress,journey_started,...)
    if (status) query.status = String(status).includes(',') ? { $in: String(status).split(',').map(x => x.trim()).filter(Boolean) } : status;
    if (paymentStatus) query.paymentStatus = paymentStatus;
    if (userId) query.userId = userId;
    if (vendorId) query.vendorId = vendorId;
    if (workerId) query.workerId = workerId;
    if (rental_type) query.rental_type = rental_type;
    if (serviceCategory) query.serviceCategory = serviceCategory;

    if (startDate || endDate) {
      query.scheduledDate = {};
      if (startDate) query.scheduledDate.$gte = new Date(startDate);
      if (endDate) query.scheduledDate.$lte = new Date(endDate);
    }

    // Search by booking number, service name, or farmer/vendor/worker name or phone
    if (search && String(search).trim()) {
      const trimmed = String(search).trim().replace(/^#/, '');
      if (trimmed) {
        const searchRx = { $regex: escapeRegex(trimmed), $options: 'i' };
        const [matchedUsers, matchedVendors, matchedWorkers] = await Promise.all([
          User.find({ $or: [{ name: searchRx }, { phone: searchRx }] }).select('_id').lean(),
          Vendor.find({ $or: [{ businessName: searchRx }, { name: searchRx }, { phone: searchRx }] }).select('_id').lean(),
          Worker.find({ $or: [{ name: searchRx }, { phone: searchRx }] }).select('_id').lean()
        ]);
        query.$or = [
          { bookingNumber: searchRx },
          { serviceName: searchRx },
          ...(matchedUsers.length ? [{ userId: { $in: matchedUsers.map((u) => u._id) } }] : []),
          ...(matchedVendors.length ? [{ vendorId: { $in: matchedVendors.map((v) => v._id) } }] : []),
          ...(matchedWorkers.length ? [{ workerId: { $in: matchedWorkers.map((w) => w._id) } }] : [])
        ];
      }
    }

    // Apply Geographic Scope Filter for scoped Admins
    const scopeFilter = buildAdminScopeFilter(req.user, 'booking');
    const finalQuery = Object.keys(scopeFilter).length > 0
      ? { $and: [query, scopeFilter] }
      : query;

    // Pagination
    const skip = (parseInt(page) - 1) * parseInt(limit);

    // Fetch bookings & count concurrently with .lean() and focused projection for maximum speed
    // per-status counts for the cards: the same filters as the list, except the status itself
    const { status: _ignoredStatus, ...queryWithoutStatus } = query;
    const countQuery = Object.keys(scopeFilter).length > 0 ? { $and: [queryWithoutStatus, scopeFilter] } : queryWithoutStatus;

    const [bookings, total, statusRows] = await Promise.all([
      Booking.find(finalQuery)
        .select('bookingNumber status scheduledDate scheduledTime timeSlot finalAmount agreedRate basePrice minRate maxRate userPayableAmount totalAmount paymentStatus paymentMethod items bookedItems selectedImplements rental_type serviceCategory serviceName address liveLocation estimatedArrivalTime distanceRemaining createdAt userId vendorId workerId serviceId categoryId districtId subDistrictId')
        .populate('userId', 'name phone email')
        .populate('vendorId', 'name businessName phone')
        .populate('serviceId', 'title iconUrl')
        .populate('categoryId', 'title slug')
        .populate('workerId', 'name phone')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      Booking.countDocuments(finalQuery),
      // countDocuments (not an aggregate) so string ids in the filters are cast the same way as in the list
      Promise.all(Object.values(ADMIN_STATUS_GROUPS).map(statuses => Booking.countDocuments({ $and: [countQuery, { status: { $in: statuses } }] })))
    ]);
    const statusCounts = Object.fromEntries(Object.keys(ADMIN_STATUS_GROUPS).map((k, i) => [k, statusRows[i]]));

    // Open worker requests count as "awaiting" and are listed first. Only for filters that make sense for a request, and only
    // for an admin with no area limit (a request's area is stored differently from a booking's).
    let openRequests = [];
    const requestsApply = Object.keys(scopeFilter).length === 0 && !vendorId && !workerId && !rental_type && !serviceCategory && !paymentStatus && !startDate && !endDate;
    if (requestsApply) {
      const wantsAwaiting = !status || String(status).split(',').some(x => ADMIN_STATUS_GROUPS.awaiting.includes(x.trim()));
      const reqQuery = { status: { $in: OPEN_WORKER_REQUEST_STATUSES }, finalBookingId: null };
      if (userId) reqQuery.farmerId = userId;
      if (search && String(search).trim()) {
        const rx = { $regex: escapeRegex(String(search).trim().replace(/^#/, '')), $options: 'i' };
        const farmers = await User.find({ $or: [{ name: rx }, { phone: rx }] }).select('_id').lean();
        reqQuery.$or = [{ bookingNumber: rx }, { workTitle: rx }, ...(farmers.length ? [{ farmerId: { $in: farmers.map(u => u._id) } }] : [])];
      }
      const found = await WorkerBookingRequest.find(reqQuery)
        .select('bookingNumber status workTitle workCategory financialSnapshot paymentMethod createdAt farmerId')
        .populate('farmerId', 'name phone email').sort({ createdAt: -1 }).limit(100).lean();
      statusCounts.awaiting += found.length;
      if (wantsAwaiting && parseInt(page) === 1) {
        openRequests = found.map(r => ({
          _id: r._id, bookingNumber: r.bookingNumber, status: r.status === 'awaiting_farmer_confirmation' ? 'awaiting_payment' : 'pending',
          serviceName: r.workTitle || r.workCategory || 'Worker request', serviceCategory: r.workCategory || '',
          finalAmount: r.financialSnapshot?.totalPayable || 0, totalAmount: r.financialSnapshot?.totalPayable || 0,
          paymentMethod: r.paymentMethod || 'cash', paymentStatus: 'pending', createdAt: r.createdAt, userId: r.farmerId, isWorkerRequest: true
        }));
      }
    }

    // Ensure finalAmount, totalAmount, and paymentMethod are always reliably populated
    const formattedBookings = bookings.map(b => {
      const computedAmount = b.finalAmount ?? b.agreedRate ?? b.basePrice ?? b.userPayableAmount ?? b.minRate ?? b.totalAmount ?? 0;
      return {
        ...b,
        finalAmount: computedAmount,
        totalAmount: computedAmount,
        paymentMethod: b.paymentMethod || 'cash'
      };
    });

    res.status(200).json({
      success: true,
      data: [...openRequests, ...formattedBookings],
      statusCounts,
      statusGroups: ADMIN_STATUS_GROUPS,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: total + openRequests.length,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get all bookings error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch bookings. Please try again.'
    });
  }
};

/**
 * Get booking details by ID (supports Booking._id, WorkerBookingRequest._id, IndWorkerAssignment._id, or bookingNumber)
 */
const getBookingById = async (req, res) => {
  try {
    const { id } = req.params;
    const { booking, workerRequest, requestedAssignmentId } = await resolveAdminBookingTarget(id);

    if (!booking && !workerRequest) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    // IDOR protection: verify booking is within admin's geographic scope
    if (!verifyResourceScope(req.user, normalizeScopeResource(booking, workerRequest), 'booking')) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. This booking is outside your assigned geographic scope.'
      });
    }

    const baseBooking = booking ? booking.toObject() : {
      _id: workerRequest._id,
      bookingNumber: workerRequest.bookingNumber,
      status: workerRequest.status,
      providerType: 'WORKER',
      serviceName: workerRequest.workTitle || workerRequest.workCategory || 'Worker Request',
      serviceCategory: workerRequest.workCategory || '',
      scheduledDate: workerRequest.scheduledDate || workerRequest.startDate,
      scheduledTime: workerRequest.startTime,
      userId: workerRequest.farmerId || null,
      workerId: workerRequest.workerId || workerRequest.teamLeaderId || null,
      workerRequestId: workerRequest._id,
      address: workerRequest.location || null,
      paymentMethod: workerRequest.paymentMethod || 'online',
      paymentStatus: workerRequest.paymentStatus || 'pending',
      advancePaidAmount: workerRequest.amountPaid || 0,
      refundedAmount: workerRequest.refundAmount || 0,
      finalAmount: workerRequest.financialSnapshot?.totalPayable ?? workerRequest.agreedRate ?? workerRequest.contractTotal ?? 0,
      totalAmount: workerRequest.financialSnapshot?.totalPayable ?? workerRequest.agreedRate ?? workerRequest.contractTotal ?? 0,
      basePrice: workerRequest.agreedRate ?? workerRequest.contractTotal ?? 0,
      cancelledAt: workerRequest.cancelledAt || null,
      cancelledBy: workerRequest.cancelledBy || null,
      cancellationReason: workerRequest.cancellationReason || workerRequest.rejectionReason || null,
      createdAt: workerRequest.createdAt,
      updatedAt: workerRequest.updatedAt,
      // why a team request became an independent one (Team Leaders skipped, window passed, ...)
      routingNote: workerRequest.fallbackInfo?.adminNote || null,
      isWorkerRequestOnly: true
    };

    const effectiveWorkerRequestId = baseBooking.workerRequestId || workerRequest?._id || null;
    const bookingDomain = (baseBooking.providerType === 'WORKER' || effectiveWorkerRequestId) ? 'WORKER_BOOKING' : 'VENDOR_BOOKING';

    // The final bill is the source of truth for what was actually charged and how it was split
    const VendorBill = require('../../models/VendorBill');
    const bill = booking ? await VendorBill.findOne({ bookingId: booking._id }).lean() : null;

    // When money moved: payments and refunds, with transaction references for support lookup
    const Transaction = require('../../models/Transaction');
    const txnOr = [];
    if (booking?._id) txnOr.push({ bookingId: booking._id });
    if (effectiveWorkerRequestId) txnOr.push({ workerRequestId: effectiveWorkerRequestId });
    const moneyEvents = txnOr.length > 0
      ? await Transaction.find({ $or: txnOr, type: { $in: ['payment', 'refund'] }, status: 'completed' })
        .select('_id type amount paymentMethod status referenceId razorpayPaymentId razorpayOrderId description createdAt')
        .sort({ createdAt: 1 })
        .lean()
      : [];

    // Worker bookings: wage split, work/break timing, add-on badge, and all sibling assignments
    let workerPayment = null;
    let workerTiming = null;
    let addOnOf = null;
    let workerAssignments = [];
    if (bookingDomain === 'WORKER_BOOKING') {
      try {
        const assignmentQuery = effectiveWorkerRequestId
          ? { parentRequestId: effectiveWorkerRequestId }
          : (booking?._id ? { legacyBookingId: booking._id } : null);
        if (assignmentQuery) {
          workerAssignments = await IndWorkerAssignment.find(assignmentQuery)
            .populate('workerId', 'name phone workerType profilePhoto rating isOfflineMember')
            .sort({ createdAt: 1 })
            .lean();
        }
        const primaryAssignment = workerAssignments.find((a) =>
          (requestedAssignmentId && String(a._id) === String(requestedAssignmentId)) ||
          (booking?._id && String(a.legacyBookingId) === String(booking._id)) ||
          (baseBooking.workerId?._id && String(a.workerId?._id || a.workerId) === String(baseBooking.workerId._id))
        ) || workerAssignments[0] || null;

        if (booking) {
          workerPayment = require('../../services/workerFinancialService').buildWorkerPaymentSummary(primaryAssignment, booking);
        }
        if (effectiveWorkerRequestId) {
          const [labeled] = await require('../../services/addOnService').attachAddOnOfToBookings([{ workerRequestId: effectiveWorkerRequestId }]);
          addOnOf = labeled?.addOnOf || null;
        }
        if (primaryAssignment) {
          workerTiming = require('../../services/workerBreakService').timingForAdmin(primaryAssignment);
        }
      } catch (e) {
        console.warn('[admin getBookingById] worker details skipped:', e.message);
      }
    }

    // Linked Disputes & Support Tickets for this booking/request
    const disputeOr = [];
    if (booking?._id) disputeOr.push({ vendorBookingId: booking._id });
    if (effectiveWorkerRequestId) disputeOr.push({ workerRequestId: effectiveWorkerRequestId });

    const ticketOr = [];
    if (booking?._id) ticketOr.push({ bookingId: booking._id });
    if (effectiveWorkerRequestId) ticketOr.push({ workerRequestId: effectiveWorkerRequestId });
    if (baseBooking.bookingNumber) ticketOr.push({ bookingNumber: baseBooking.bookingNumber });

    const [rawDisputes, supportTickets, refundCap] = await Promise.all([
      disputeOr.length > 0
        ? Dispute.find({ $or: disputeOr })
          .populate('resolvedBy', 'name email role')
          .populate('sourceTicketId', 'ticketNumber subject status')
          .sort({ createdAt: -1 })
          .lean()
        : [],
      ticketOr.length > 0
        ? SupportTicket.find({ $or: ticketOr })
          .select('ticketNumber subject category status priority createdByRole name phone assignedAdminName disputeId createdAt updatedAt')
          .sort({ createdAt: -1 })
          .lean()
        : [],
      computeRefundCap({
        bookingDomain,
        vendorBookingId: booking?._id || null,
        workerRequestId: effectiveWorkerRequestId
      })
    ]);

    const disputes = rawDisputes.length ? await attachRaisers(rawDisputes) : [];

    // Admin Audit Trail across the booking, its parent worker request, and linked disputes
    const auditTargetIds = [
      booking?._id,
      effectiveWorkerRequestId,
      ...disputes.map((d) => d._id),
      ...supportTickets.map((t) => t._id)
    ].filter(Boolean);

    const adminAuditLogs = auditTargetIds.length > 0
      ? await AdminAuditLog.find({ targetId: { $in: auditTargetIds } })
        .select('adminName adminRole action module targetModel description metadata createdAt')
        .sort({ createdAt: -1 })
        .limit(25)
        .lean()
      : [];

    const statusLower = String(baseBooking.status || '').toLowerCase();
    const isCompleted = statusLower === 'completed';
    const isTerminal = TERMINAL_STATUSES.has(statusLower);
    const hasOpenWorkerAssignment = workerAssignments.some(
      (a) =>
        a.assignmentStatus === 'CONFIRMED' &&
        a.completionStatus !== 'OTP_VERIFIED' &&
        (a.visitOtpStatus === 'VERIFIED' || Boolean(a.workStartedAt))
    );
    const isUnstartedWorkerBooking =
      bookingDomain === 'WORKER_BOOKING' &&
      !isTerminal &&
      !hasOpenWorkerAssignment &&
      workerAssignments.some(
        (a) => a.assignmentStatus === 'CONFIRMED' && a.completionStatus !== 'OTP_VERIFIED'
      );
    const canForceComplete = bookingDomain === 'VENDOR_BOOKING'
      ? !isTerminal
      : hasOpenWorkerAssignment;
    const openDisputesCount = disputes.filter((d) => !TERMINAL_DISPUTE_STATUSES.has(d.status)).length;

    const capabilities = {
      isWorkerRequestOnly: !booking && Boolean(workerRequest),
      bookingDomain,
      resolvedBookingId: booking?._id || null,
      resolvedWorkerRequestId: effectiveWorkerRequestId,
      isCompleted,
      isTerminal,
      canCancel: !isTerminal && !(bookingDomain === 'WORKER_BOOKING' && ['in_progress', 'partially_completed'].includes(statusLower)),
      canCancelViaDispute: !isTerminal,
      canOpenDispute: Boolean(baseBooking.userId || baseBooking.vendorId || baseBooking.workerId || workerAssignments.length),
      canForceComplete,
      hasOpenWorkerAssignment,
      isUnstartedWorkerBooking,
      canRefund: refundCap !== null && refundCap > 0,
      refundCap: refundCap ?? 0,
      openDisputesCount,
      parties: {
        farmer: Boolean(baseBooking.userId?._id || baseBooking.userId),
        vendor: Boolean(baseBooking.vendorId?._id || baseBooking.vendorId),
        worker: Boolean(baseBooking.workerId?._id || baseBooking.workerId || workerAssignments.length)
      }
    };

    res.status(200).json({
      success: true,
      data: {
        ...baseBooking,
        bill: bill || null,
        moneyEvents,
        workerPayment,
        workerTiming,
        workerAssignments,
        addOnOf,
        disputes,
        supportTickets,
        adminAuditLogs,
        capabilities
      }
    });
  } catch (error) {
    console.error('Get booking error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch booking. Please try again.'
    });
  }
};

/**
 * Cancel booking (admin)
 */
const cancelBooking = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: errors.array()
      });
    }

    const { id } = req.params;
    const { cancellationReason } = req.body;

    if (!/^[0-9a-fA-F]{24}$/.test(String(id || ''))) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    let booking = await Booking.findById(id);
    let directWorkerRequest = null;

    if (!booking) {
      directWorkerRequest = await WorkerBookingRequest.findById(id);
      if (directWorkerRequest) {
        const linkedBookingId = directWorkerRequest.finalBookingId || directWorkerRequest.finalBookingIds?.[0] || null;
        if (linkedBookingId) {
          booking = await Booking.findById(linkedBookingId);
        }
      }
    }

    if (!booking && !directWorkerRequest) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    // IDOR protection: verify booking/request is within admin's geographic scope
    if (!verifyResourceScope(req.user, normalizeScopeResource(booking, directWorkerRequest), 'booking')) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. This booking is outside your assigned geographic scope.'
      });
    }

    if (!booking && directWorkerRequest) {
      const st = String(directWorkerRequest.status || '').toLowerCase();
      if (['cancelled', 'completed', 'expired', 'rejected'].includes(st)) {
        return res.status(400).json({ success: false, message: `Cannot cancel request in ${directWorkerRequest.status} state` });
      }
      const reason = cancellationReason || 'Cancelled by admin';
      const result = await require('../../services/workerBookingCancelService').cancelWorkerBooking({
        requestId: directWorkerRequest._id,
        actor: 'admin',
        actorId: req.user?.id || req.user?._id || null,
        reason
      });
      if (!result.ok) return res.status(result.code).json({ success: false, message: result.reason });
      const { announceCancellation } = require('../workerControllers/farmerWorkerRequestController');
      await announceCancellation({
        request: result.request,
        workerIds: result.workerIds,
        refundAmount: result.refundAmount || 0,
        wasConfirmed: result.wasConfirmed,
        by: 'admin'
      });
      return res.status(200).json({
        success: true,
        message: result.refundAmount > 0
          ? `Request cancelled. ₹${result.refundAmount} refunded to the farmer's wallet.`
          : 'Request cancelled successfully',
        data: result.request
      });
    }

    if (booking.status === BOOKING_STATUS.CANCELLED) {
      return res.status(400).json({
        success: false,
        message: 'Booking is already cancelled'
      });
    }

    if (booking.status === BOOKING_STATUS.COMPLETED) {
      return res.status(400).json({
        success: false,
        message: 'Cannot cancel completed booking'
      });
    }

    if (booking.status === BOOKING_STATUS.REJECTED) {
      return res.status(400).json({
        success: false,
        message: 'Cannot cancel rejected booking'
      });
    }

    const reason = cancellationReason || 'Cancelled by admin';
    const { announceCancellation } = require('../workerControllers/farmerWorkerRequestController');
    let refundAmount = 0;
    let cancelledDoc = booking;

    // Independent-worker booking: its own cancel service does the refund and frees the workers
    const parentRequest = booking.workerRequestId
      ? await WorkerBookingRequest.findById(booking.workerRequestId).select('_id')
      : await WorkerBookingRequest.findOne({ $or: [{ finalBookingIds: booking._id }, { finalBookingId: booking._id }] }).select('_id');

    if (parentRequest) {
      const result = await require('../../services/workerBookingCancelService').cancelWorkerBooking({
        requestId: parentRequest._id, actor: 'admin', actorId: req.user?.id || req.user?._id || null, reason
      });
      if (!result.ok) return res.status(result.code).json({ success: false, message: result.reason });
      refundAmount = result.refundAmount || 0;
      await Booking.updateOne({ _id: booking._id, status: { $ne: BOOKING_STATUS.CANCELLED } }, { $set: { status: BOOKING_STATUS.CANCELLED, cancelledAt: new Date(), cancelledBy: 'admin', cancellationReason: reason } });
      // tells the farmer (with the refund) and every worker, and updates their open screens
      await announceCancellation({ request: result.request, workerIds: result.workerIds, refundAmount, wasConfirmed: result.wasConfirmed, by: 'admin' });
      cancelledDoc = await Booking.findById(booking._id);
    } else {
      // Machinery / vendor booking: one atomic cancel that stops the timer, closes open vendor alerts, frees the vendor
      // and refunds the farmer's whole advance (the farmer did nothing wrong, so no cancellation fee)
      const settlementSvc = require('../../services/bookingSettlementService');
      const result = await settlementSvc.cancelBookingWithRefund(booking._id, {
        allowedStatuses: Object.values(BOOKING_STATUS).filter(st => ![BOOKING_STATUS.CANCELLED, BOOKING_STATUS.COMPLETED, BOOKING_STATUS.REJECTED].includes(st)),
        by: 'admin',
        reason
      });
      if (!result.booking) {
        return res.status(409).json({ success: false, message: 'The booking changed while cancelling. Please refresh and try again.' });
      }
      cancelledDoc = result.booking;
      refundAmount = result.refunded || 0;

      // A cancellation fee that was baked into this unpaid booking goes back onto the farmer's account
      if (settlementSvc.getAdvancePaid(cancelledDoc) <= 0 && Number(cancelledDoc.penalty) > 0) {
        await User.updateOne({ _id: cancelledDoc.userId }, { $inc: { 'wallet.penalty': cancelledDoc.penalty } });
      }

      // Everyone on the job learns it is off, with the reason
      const reasonText = ` Reason: ${String(reason).replace(/[.\s]+$/, '')}.`;
      const common = { type: 'booking_cancelled', relatedId: booking._id, relatedType: 'booking', data: { bookingId: String(booking._id) } };
      await Promise.all([
        notifySafe({
          ...common, userId: booking.userId, title: refundAmount > 0 ? 'Booking cancelled and refunded' : 'Your booking was cancelled',
          message: `Booking #${booking.bookingNumber} was cancelled by the admin.${reasonText}${refundAmount > 0 ? ` ₹${refundAmount} has been refunded to your wallet.` : ''}`
        }),
        booking.vendorId && notifySafe({ ...common, vendorId: booking.vendorId, title: 'A booking was cancelled', message: `Booking #${booking.bookingNumber} was cancelled by the admin.${reasonText}` }),
        booking.workerId && notifySafe({ ...common, workerId: booking.workerId, title: 'A booking was cancelled', message: `Booking #${booking.bookingNumber} was cancelled by the admin.${reasonText}` })
      ].filter(Boolean));

      // Live screens: every vendor that was alerted, and the farmer's booking list
      try {
        const io = req.app?.get ? req.app.get('io') : null;
        if (io) {
          [...new Set([...(booking.notifiedVendors || []).map(String), booking.vendorId && String(booking.vendorId)].filter(Boolean))].forEach(v =>
            io.to(`vendor_${v}`).emit('booking_cancelled', { bookingId: String(booking._id), message: `Booking ${booking.bookingNumber} has been cancelled by the admin.` }));
          io.to(`user_${booking.userId}`).emit('userBookingsUpdated', {});
        }
      } catch (e) { /* live updates are best-effort */ }
    }

    await auditAdmin({
      req, action: 'ADMIN_CANCEL_BOOKING', module: 'BOOKING_MANAGEMENT', targetId: booking._id, targetModel: 'Booking', targetName: booking.bookingNumber,
      description: `Cancelled booking #${booking.bookingNumber}${refundAmount > 0 ? ` and refunded ₹${refundAmount} to the farmer's wallet` : ''}. Reason: ${reason}`,
      metadata: { bookingId: String(booking._id), refundAmount, reason, previousStatus: booking.status }
    });

    res.status(200).json({
      success: true,
      message: refundAmount > 0 ? `Booking cancelled. ₹${refundAmount} refunded to the farmer's wallet.` : 'Booking cancelled successfully',
      data: cancelledDoc
    });
  } catch (error) {
    console.error('Cancel booking error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to cancel booking. Please try again.'
    });
  }
};

/**
 * Get booking analytics
 */
const getBookingAnalytics = async (req, res) => {
  try {
    const { startDate, endDate } = req.query;

    // Build date filter + scope filter
    const dateFilter = {};
    if (startDate || endDate) {
      dateFilter.createdAt = {};
      if (startDate) dateFilter.createdAt.$gte = new Date(startDate);
      if (endDate) dateFilter.createdAt.$lte = new Date(endDate);
    }

    const scopeFilter = buildAdminScopeFilter(req.user, 'booking');
    const finalFilter = Object.keys(scopeFilter).length > 0
      ? { $and: [dateFilter, scopeFilter] }
      : dateFilter;

    // Total bookings
    const totalBookings = await Booking.countDocuments(finalFilter);

    // Bookings by status
    const bookingsByStatus = await Booking.aggregate([
      { $match: finalFilter },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 }
        }
      }
    ]);

    // Bookings by payment status
    const bookingsByPaymentStatus = await Booking.aggregate([
      { $match: finalFilter },
      {
        $group: {
          _id: '$paymentStatus',
          count: { $sum: 1 },
          totalAmount: { $sum: '$finalAmount' }
        }
      }
    ]);

    // Revenue analytics
    const revenueStats = await Booking.aggregate([
      {
        $match: {
          ...finalFilter,
          // revenue = completed jobs whose money was received, online or cash (a cancelled booking that kept a fee is not revenue)
          status: BOOKING_STATUS.COMPLETED,
          paymentStatus: { $in: ['success', 'collected_by_vendor'] }
        }
      },
      {
        $group: {
          _id: null,
          totalRevenue: { $sum: '$finalAmount' },
          totalBookings: { $sum: 1 },
          averageBookingValue: { $avg: '$finalAmount' }
        }
      }
    ]);

    // Daily bookings trend (last 30 days)
    const dailyFilter = {
      ...finalFilter,
      createdAt: {
        ...(finalFilter.createdAt || {}),
        $gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
      }
    };

    const dailyTrend = await Booking.aggregate([
      {
        $match: dailyFilter
      },
      {
        $group: {
          _id: {
            $dateToString: { format: '%Y-%m-%d', date: '$createdAt' }
          },
          count: { $sum: 1 },
          revenue: { $sum: '$finalAmount' }
        }
      },
      { $sort: { _id: 1 } }
    ]);

    res.status(200).json({
      success: true,
      data: {
        totalBookings,
        bookingsByStatus: bookingsByStatus.reduce((acc, item) => {
          acc[item._id] = item.count;
          return acc;
        }, {}),
        bookingsByPaymentStatus: bookingsByPaymentStatus.reduce((acc, item) => {
          acc[item._id] = {
            count: item.count,
            totalAmount: item.totalAmount
          };
          return acc;
        }, {}),
        revenue: revenueStats[0] || {
          totalRevenue: 0,
          totalBookings: 0,
          averageBookingValue: 0
        },
        dailyTrend
      }
    });
  } catch (error) {
    console.error('Get booking analytics error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch analytics. Please try again.'
    });
  }
};

/**
 * POST /api/admin/bookings/:id/notes
 * Log a support/phone call investigation note directly on the booking audit trail.
 */
const addBookingSupportNote = async (req, res) => {
  try {
    const note = String(req.body?.note || '').trim();
    if (!note) {
      return res.status(400).json({ success: false, message: 'Note cannot be empty.' });
    }
    if (note.length > 1000) {
      return res.status(400).json({ success: false, message: 'Note cannot exceed 1000 characters.' });
    }

    const { booking, workerRequest } = await resolveAdminBookingTarget(req.params.id);
    if (!booking && !workerRequest) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }
    if (!verifyResourceScope(req.user, normalizeScopeResource(booking, workerRequest), 'booking')) {
      return res.status(403).json({ success: false, message: 'Access denied. Outside your assigned geographic scope.' });
    }

    const admin = req.user || {};
    const targetDoc = booking || workerRequest;
    const log = await AdminAuditLog.log({
      adminId: admin.id || admin._id,
      adminName: admin.name || admin.email || 'Admin',
      adminEmail: admin.email || '',
      adminRole: admin.role || 'admin',
      action: 'ADMIN_SUPPORT_NOTE',
      module: 'BOOKING_MANAGEMENT',
      targetId: targetDoc._id,
      targetModel: booking ? 'Booking' : 'WorkerBookingRequest',
      targetName: targetDoc.bookingNumber || String(targetDoc._id),
      description: note,
      metadata: { bookingNumber: targetDoc.bookingNumber || null, workerRequestId: workerRequest?._id || booking?.workerRequestId || null }
    });

    return res.status(201).json({ success: true, data: log, message: 'Support note added' });
  } catch (error) {
    console.error('Add booking support note error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save support note' });
  }
};

/**
 * Resolve the principal (raisedBy, raisedByModel, raisedByRole) for an admin-opened dispute on a booking.
 */
async function resolveBookingParty({ booking, workerRequest, raisedByRole, assignmentId }) {
  const role = String(raisedByRole || 'FARMER').toUpperCase();
  const effectiveWorkerRequestId = booking?.workerRequestId || workerRequest?._id || null;
  const bookingDomain = (booking?.providerType === 'WORKER' || effectiveWorkerRequestId) ? 'WORKER_BOOKING' : 'VENDOR_BOOKING';

  let resolvedAssignmentId = null;
  let assignedWorkerId = booking?.workerId?._id || booking?.workerId || null;

  if (bookingDomain === 'WORKER_BOOKING' && effectiveWorkerRequestId) {
    if (assignmentId && !/^[0-9a-fA-F]{24}$/.test(String(assignmentId))) {
      return { error: 'Invalid assignmentId' };
    }
    const asgn = assignmentId
      ? await IndWorkerAssignment.findOne({ _id: assignmentId, parentRequestId: effectiveWorkerRequestId }).select('_id workerId').lean()
      : await IndWorkerAssignment.findOne({
          parentRequestId: effectiveWorkerRequestId,
          ...(booking?._id ? { legacyBookingId: booking._id } : {}),
          assignmentStatus: { $ne: 'CANCELLED' }
        }).select('_id workerId').lean()
        || await IndWorkerAssignment.findOne({ parentRequestId: effectiveWorkerRequestId, assignmentStatus: { $ne: 'CANCELLED' } }).select('_id workerId').lean();
    if (asgn) {
      resolvedAssignmentId = asgn._id;
      assignedWorkerId = assignedWorkerId || asgn.workerId;
    }
  }

  let raisedBy = null;
  let raisedByModel = 'User';
  let finalRole = 'FARMER';

  if (role === 'VENDOR') {
    const vid = booking?.vendorId?._id || booking?.vendorId;
    if (!vid) return { error: 'No vendor is assigned to this booking.' };
    raisedBy = vid;
    raisedByModel = 'Vendor';
    finalRole = 'VENDOR';
  } else if (role === 'WORKER') {
    if (!assignedWorkerId) return { error: 'No worker is assigned to this booking.' };
    raisedBy = assignedWorkerId;
    raisedByModel = 'Worker';
    finalRole = 'WORKER';
  } else {
    const fid = booking?.userId?._id || booking?.userId || workerRequest?.farmerId?._id || workerRequest?.farmerId;
    if (!fid) return { error: 'No farmer is associated with this booking.' };
    raisedBy = fid;
    raisedByModel = 'User';
    finalRole = 'FARMER';
  }

  return {
    bookingDomain,
    vendorBookingId: bookingDomain === 'VENDOR_BOOKING' ? booking?._id || null : null,
    workerRequestId: bookingDomain === 'WORKER_BOOKING' ? effectiveWorkerRequestId : null,
    assignmentId: resolvedAssignmentId,
    raisedBy,
    raisedByModel,
    raisedByRole: finalRole
  };
}

/**
 * POST /api/admin/bookings/:id/disputes
 * Support opens a Dispute directly from Booking Details on behalf of Farmer, Worker, or Vendor.
 */
const openBookingDispute = async (req, res) => {
  try {
    const {
      raisedByRole = 'FARMER',
      reason = 'Other',
      description,
      priority = 'HIGH',
      assignmentId,
      supportTicketId
    } = req.body || {};

    if (!description || !String(description).trim()) {
      return res.status(400).json({ success: false, message: 'Please describe the issue.' });
    }

    const { booking, workerRequest } = await resolveAdminBookingTarget(req.params.id);
    if (!booking && !workerRequest) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }
    if (!verifyResourceScope(req.user, normalizeScopeResource(booking, workerRequest), 'booking')) {
      return res.status(403).json({ success: false, message: 'Access denied. Outside your assigned geographic scope.' });
    }

    const ctx = await resolveBookingParty({ booking, workerRequest, raisedByRole, assignmentId });
    if (ctx.error) {
      return res.status(400).json({ success: false, message: ctx.error });
    }

    const dupQuery = {
      bookingDomain: ctx.bookingDomain,
      raisedBy: ctx.raisedBy,
      status: { $nin: Array.from(TERMINAL_DISPUTE_STATUSES) }
    };
    if (ctx.vendorBookingId) dupQuery.vendorBookingId = ctx.vendorBookingId;
    if (ctx.workerRequestId) dupQuery.workerRequestId = ctx.workerRequestId;
    if (ctx.assignmentId) dupQuery.assignmentId = ctx.assignmentId;

    const existing = await Dispute.findOne(dupQuery);
    if (existing) {
      return res.status(409).json({
        success: false,
        message: 'An open dispute already exists for this party on this booking.',
        data: existing
      });
    }

    const admin = req.user || {};
    const adminId = admin.id || admin._id;
    const adminName = admin.name || admin.email || 'Admin';
    const validReason = VALID_DISPUTE_REASONS.has(reason) ? reason : 'Other';
    const validPriority = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'].includes(priority) ? priority : 'HIGH';

    let ticketDoc = null;
    if (supportTicketId && /^[0-9a-fA-F]{24}$/.test(String(supportTicketId))) {
      ticketDoc = await SupportTicket.findById(supportTicketId).select('ticketNumber disputeId');
    }

    const dispute = await Dispute.create({
      bookingDomain: ctx.bookingDomain,
      vendorBookingId: ctx.vendorBookingId,
      workerRequestId: ctx.workerRequestId,
      assignmentId: ctx.assignmentId,
      raisedBy: ctx.raisedBy,
      raisedByModel: ctx.raisedByModel,
      raisedByRole: ctx.raisedByRole,
      reason: validReason,
      description: String(description).trim().slice(0, 2000),
      status: 'OPEN',
      priority: validPriority,
      sourceTicketId: ticketDoc?._id || null,
      sourceTicketNumber: ticketDoc?.ticketNumber || null,
      internalTags: ['OPENED_FROM_ADMIN_BOOKING'],
      auditLog: [{
        performedBy: adminId,
        adminName,
        action: 'OPENED_BY_ADMIN_SUPPORT',
        previousStatus: 'NONE',
        newStatus: 'OPEN',
        notes: `Opened from Admin Booking Details on behalf of ${ctx.raisedByRole}`,
        timestamp: new Date()
      }]
    });

    if (ticketDoc && !ticketDoc.disputeId) {
      ticketDoc.disputeId = dispute._id;
      await ticketDoc.save();
    }

    await AdminAuditLog.log({
      adminId,
      adminName,
      adminEmail: admin.email || '',
      adminRole: admin.role || 'admin',
      action: 'BOOKING_DISPUTE_OPENED',
      module: 'DISPUTE_MANAGEMENT',
      targetId: dispute._id,
      targetModel: 'Dispute',
      description: `Admin opened dispute on booking #${booking?.bookingNumber || workerRequest?.bookingNumber || req.params.id} for ${ctx.raisedByRole}`,
      metadata: {
        disputeId: dispute._id,
        bookingId: booking?._id || null,
        workerRequestId: ctx.workerRequestId,
        reason: validReason,
        priority: validPriority
      }
    });

    try {
      const io = require('../../sockets').getIO();
      if (io) {
        io.to('admin_global').emit('new_dispute', {
          disputeId: dispute._id,
          bookingDomain: dispute.bookingDomain,
          reason: dispute.reason,
          priority: dispute.priority,
          raisedByRole: dispute.raisedByRole,
          bookingRef: booking?.bookingNumber || workerRequest?.bookingNumber || req.params.id,
          createdAt: dispute.createdAt
        });
      }
    } catch { /* non-fatal */ }

    return res.status(201).json({
      success: true,
      data: dispute,
      message: 'Dispute opened for this booking.'
    });
  } catch (error) {
    console.error('Open booking dispute error:', error);
    return res.status(500).json({ success: false, message: 'Failed to open dispute' });
  }
};

/**
 * POST /api/admin/bookings/:id/resolve
 * Supervisor-only action to resolve an existing dispute or run an audited admin intervention directly from Booking Details.
 */
const resolveBookingIssue = async (req, res) => {
  try {
    const admin = req.user || {};
    const isSuper = String(admin.role || '').toLowerCase() === 'super_admin';
    const canManage = isSuper || admin.permissions?.['disputes.manage'] === true;
    if (!canManage) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: Support Supervisor permission (disputes.manage) is required.'
      });
    }

    const {
      disputeId,
      resolutionType,
      resolutionNotes,
      refundAmount,
      workerPayoutPercent,
      cashCollected,
      vendorPenaltyAmount,
      workerPayoutAdjustment,
      assignmentId,
      raisedByRole = 'FARMER',
      reason = 'Other'
    } = req.body || {};

    if (!resolutionType) {
      return res.status(400).json({ success: false, message: 'resolutionType is required' });
    }
    if (!resolutionNotes || !String(resolutionNotes).trim()) {
      return res.status(400).json({ success: false, message: 'resolutionNotes is required' });
    }

    const { booking, workerRequest } = await resolveAdminBookingTarget(req.params.id);
    if (!booking && !workerRequest) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }
    if (!verifyResourceScope(admin, normalizeScopeResource(booking, workerRequest), 'booking')) {
      return res.status(403).json({ success: false, message: 'Access denied. Outside your assigned geographic scope.' });
    }

    const effectiveWorkerRequestId = booking?.workerRequestId || workerRequest?._id || null;
    let targetDispute = null;
    let createdTemporaryDispute = false;

    if (disputeId) {
      if (!/^[0-9a-fA-F]{24}$/.test(String(disputeId))) {
        return res.status(400).json({ success: false, message: 'Invalid disputeId' });
      }
      targetDispute = await Dispute.findById(disputeId);
      if (!targetDispute) {
        return res.status(404).json({ success: false, message: 'Dispute not found' });
      }
      const matchesBooking =
        (booking && targetDispute.vendorBookingId && String(targetDispute.vendorBookingId) === String(booking._id)) ||
        (effectiveWorkerRequestId && targetDispute.workerRequestId && String(targetDispute.workerRequestId) === String(effectiveWorkerRequestId));
      if (!matchesBooking) {
        return res.status(400).json({ success: false, message: 'Dispute does not belong to this booking.' });
      }
    } else {
      if (assignmentId && !/^[0-9a-fA-F]{24}$/.test(String(assignmentId))) {
        return res.status(400).json({ success: false, message: 'Invalid assignmentId' });
      }
      const openFilter = { status: { $nin: Array.from(TERMINAL_DISPUTE_STATUSES) } };
      if (effectiveWorkerRequestId) {
        openFilter.workerRequestId = effectiveWorkerRequestId;
        if (assignmentId) openFilter.assignmentId = assignmentId;
      } else if (booking) {
        openFilter.vendorBookingId = booking._id;
      }
      targetDispute = await Dispute.findOne(openFilter).sort({ createdAt: -1 });
    }

    if (!targetDispute) {
      const ctx = await resolveBookingParty({ booking, workerRequest, raisedByRole, assignmentId });
      if (ctx.error) {
        return res.status(400).json({ success: false, message: ctx.error });
      }
      const adminId = admin.id || admin._id;
      const adminName = admin.name || admin.email || 'Admin';
      const validReason = VALID_DISPUTE_REASONS.has(reason) ? reason : 'Other';
      targetDispute = await Dispute.create({
        bookingDomain: ctx.bookingDomain,
        vendorBookingId: ctx.vendorBookingId,
        workerRequestId: ctx.workerRequestId,
        assignmentId: ctx.assignmentId,
        raisedBy: ctx.raisedBy,
        raisedByModel: ctx.raisedByModel,
        raisedByRole: ctx.raisedByRole,
        reason: validReason,
        description: String(resolutionNotes).trim().slice(0, 2000),
        status: 'OPEN',
        priority: 'HIGH',
        internalTags: ['ADMIN_BOOKING_INTERVENTION'],
        auditLog: [{
          performedBy: adminId,
          adminName,
          action: 'CREATED_FROM_ADMIN_BOOKING',
          previousStatus: 'NONE',
          newStatus: 'OPEN',
          notes: `Direct support intervention on booking #${booking?.bookingNumber || workerRequest?.bookingNumber || req.params.id}`,
          timestamp: new Date()
        }]
      });
      createdTemporaryDispute = true;
    }

    const result = await executeDisputeResolution({
      disputeId: targetDispute._id,
      admin,
      body: {
        resolutionType,
        resolutionNotes,
        refundAmount,
        workerPayoutPercent,
        cashCollected,
        vendorPenaltyAmount,
        workerPayoutAdjustment,
        internalTags: createdTemporaryDispute ? ['ADMIN_BOOKING_INTERVENTION'] : undefined
      }
    });

    if (result.statusCode >= 400 && createdTemporaryDispute) {
      await Dispute.deleteOne({ _id: targetDispute._id }).catch(() => {});
    }

    return res.status(result.statusCode).json(result.body);
  } catch (error) {
    console.error('Resolve booking issue error:', error);
    return res.status(500).json({ success: false, message: 'Failed to resolve booking issue' });
  }
};

module.exports = {
  getAllBookings,
  getBookingById,
  cancelBooking,
  getBookingAnalytics,
  addBookingSupportNote,
  openBookingDispute,
  resolveBookingIssue
};

