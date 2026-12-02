const Booking = require('../../models/Booking');
const { validationResult } = require('express-validator');
const { BOOKING_STATUS } = require('../../utils/constants');
const { buildAdminScopeFilter, verifyResourceScope } = require('../../utils/adminScopeHelper');
const { notifySafe } = require('../../services/adminActionNotifier');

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

    // Search by booking number or service name
    if (search) {
      query.$or = [
        { bookingNumber: { $regex: search, $options: 'i' } },
        { serviceName: { $regex: search, $options: 'i' } }
      ];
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
      data: formattedBookings,
      statusCounts,
      statusGroups: ADMIN_STATUS_GROUPS,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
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
 * Get booking details by ID
 */
const getBookingById = async (req, res) => {
  try {
    const { id } = req.params;

    const booking = await Booking.findById(id)
      .populate('userId', 'name phone email addresses')
      .populate('vendorId', 'name businessName phone email address')
      .populate('serviceId', 'title description iconUrl images')
      .populate('equipmentId', 'name modelNumber images listingType')
      .populate('categoryId', 'title slug unitLabel rentByUnit')
      .populate('workerId', 'name phone rating totalJobs completedJobs');

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    // IDOR protection: verify booking is within admin's geographic scope
    if (!verifyResourceScope(req.user, booking.toObject ? booking.toObject() : booking, 'booking')) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. This booking is outside your assigned geographic scope.'
      });
    }

    // The final bill is the source of truth for what was actually charged and how it was split
    const VendorBill = require('../../models/VendorBill');
    const bill = await VendorBill.findOne({ bookingId: booking._id }).lean();
    // When money moved: the farmer's payments and refunds, for the timeline
    const Transaction = require('../../models/Transaction');
    const moneyEvents = await Transaction.find({ bookingId: booking._id, type: { $in: ['payment', 'refund'] }, status: 'completed' })
      .select('type amount paymentMethod description createdAt').sort({ createdAt: 1 }).lean();

    // Worker bookings have no vendor bill: show the worker's wage split (what the booking was for) instead
    let workerPayment = null;
    let workerTiming = null;
    let addOnOf = null;
    if (booking.providerType === 'WORKER') {
      try {
        const IndWorkerAssignment = require('../../models/IndWorkerAssignment');
        const assignment = await IndWorkerAssignment.findOne({
          workerId: booking.workerId?._id || booking.workerId,
          $or: [{ legacyBookingId: booking._id }, ...(booking.workerRequestId ? [{ parentRequestId: booking.workerRequestId }] : [])]
        });
        workerPayment = require('../../services/workerFinancialService').buildWorkerPaymentSummary(assignment, booking);
        if (booking.workerRequestId) {
          const [labeled] = await require('../../services/addOnService').attachAddOnOfToBookings([{ workerRequestId: booking.workerRequestId }]);
          addOnOf = labeled?.addOnOf || null;
        }
        // work and break time per day: the same figures the worker and the farmer see
        if (assignment) workerTiming = require('../../services/workerBreakService').timingForAdmin(assignment);
      } catch (e) {
        console.warn('[admin getBookingById] worker payment skipped:', e.message);
      }
    }

    res.status(200).json({
      success: true,
      data: { ...booking.toObject(), bill: bill || null, moneyEvents, workerPayment, workerTiming, addOnOf }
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

    const booking = await Booking.findById(id);

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    // IDOR protection: verify booking is within admin's geographic scope
    if (!verifyResourceScope(req.user, booking.toObject ? booking.toObject() : booking, 'booking')) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. This booking is outside your assigned geographic scope.'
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
    const User = require('../../models/User');
    const { announceCancellation } = require('../workerControllers/farmerWorkerRequestController');
    let refundAmount = 0;
    let cancelledDoc = booking;

    // Independent-worker booking: its own cancel service does the refund and frees the workers
    const WorkerBookingRequest = require('../../models/WorkerBookingRequest');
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
          paymentStatus: 'success'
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

module.exports = {
  getAllBookings,
  getBookingById,
  cancelBooking,
  getBookingAnalytics
};

