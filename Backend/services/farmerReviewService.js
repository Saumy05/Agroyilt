'use strict';

/**
 * Workers (or Team Leaders) and Vendors rate the farmer after a finished job.
 * In a team booking the Team Leader gives ONE review for the team; an offline member's job is rated by their leader.
 * Nothing is blocked automatically: low averages are only flagged for admin review.
 */
const FarmerReview = require('../models/FarmerReview');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const Booking = require('../models/Booking');
const Settings = require('../models/Settings');
const Worker = require('../models/Worker');
const Vendor = require('../models/Vendor'); // populated in the admin list
const User = require('../models/User');     // populated in the admin list
const { normalizeReviewTags } = require('../utils/reviewTags');

const LOW_AVERAGE = 3;
const LOW_MIN_REVIEWS = 3;
const fail = (status, message) => Object.assign(new Error(message), { status });
const enabled = async () => (await Settings.findOne({ type: 'global' }).select('workerReviewFarmerEnabled').lean())?.workerReviewFarmerEnabled !== false;

const validateThreeStars = (payment, behaviour, workAsDescribed) => {
  const values = [payment, behaviour, workAsDescribed].map(Number);
  if (!values.every((v) => Number.isInteger(v) && v >= 1 && v <= 5)) throw fail(400, 'Give 1 to 5 stars for all three.');
  return values;
};

/** Parse either single-star + quick tags or legacy 3-criteria stars. */
const parseReviewPayload = ({ rating, tags, payment, behaviour, workAsDescribed }) => {
  const tagCheck = normalizeReviewTags(tags);
  if (!tagCheck.ok) throw fail(400, tagCheck.message);

  const hasLegacyScores = payment !== undefined || behaviour !== undefined || workAsDescribed !== undefined;
  if (!hasLegacyScores && rating !== undefined && rating !== null) {
    const r = Number(rating);
    if (!Number.isInteger(r) || r < 1 || r > 5) throw fail(400, 'Give 1 to 5 stars.');
    return {
      payment: null,
      behaviour: null,
      workAsDescribed: null,
      tags: tagCheck.tags,
      rating: r
    };
  }

  const values = validateThreeStars(payment, behaviour, workAsDescribed);
  return {
    payment: values[0],
    behaviour: values[1],
    workAsDescribed: values[2],
    tags: tagCheck.tags,
    rating: Math.round((values.reduce((s, v) => s + v, 0) / 3) * 10) / 10
  };
};

/** The worker job, only when `callerId` may speak for it. */
const jobFor = async (assignmentId, callerId) => {
  const a = await IndWorkerAssignment.findById(assignmentId).select('workerId teamLeaderId farmerId parentRequestId completionStatus assignmentStatus').lean();
  if (!a) throw fail(404, 'Job not found.');
  const own = String(a.workerId) === String(callerId);
  const managed = !own && await Worker.exists({ _id: a.workerId, isOfflineMember: true, managedByLeaderId: callerId });
  if (!own && !managed) throw fail(404, 'Job not found.');
  return a;
};

/** { canReview, review, reason } for one worker job. */
const stateFor = async ({ assignmentId, callerId }) => {
  const a = await jobFor(assignmentId, callerId);
  const review = await FarmerReview.findOne({ parentRequestId: a.parentRequestId, reviewerId: callerId })
    .select('payment behaviour workAsDescribed tags rating comment').lean();
  let reason = null;
  if (!(await enabled())) reason = 'Reviews are switched off.';
  else if (a.completionStatus !== 'OTP_VERIFIED' || a.assignmentStatus === 'CANCELLED') reason = 'You can review after the job is finished.';
  else if (a.teamLeaderId && String(a.teamLeaderId) !== String(callerId)) reason = 'Your Team Leader gives the review for the team.';
  return { canReview: !reason && !review, review: review || null, reason, assignment: a };
};

const create = async ({ assignmentId, callerId, rating, tags, payment, behaviour, workAsDescribed, comment }) => {
  const parsed = parseReviewPayload({ rating, tags, payment, behaviour, workAsDescribed });
  const state = await stateFor({ assignmentId, callerId });
  if (state.review) throw fail(409, 'You have already reviewed this farmer for this booking.');
  if (state.reason) throw fail(409, state.reason);
  const a = state.assignment;
  try {
    return await FarmerReview.create({
      parentRequestId: a.parentRequestId, assignmentId: a._id, farmerId: a.farmerId,
      reviewerId: callerId, reviewerModel: 'Worker', forTeam: Boolean(a.teamLeaderId),
      ...parsed,
      comment: String(comment || '').trim().slice(0, 500) || null
    });
  } catch (e) {
    if (e?.code === 11000) throw fail(409, 'You have already reviewed this farmer for this booking.');
    throw e;
  }
};

/** The vendor booking, only when owned by `vendorId`. */
const vendorBookingFor = async (bookingId, vendorId) => {
  const b = await Booking.findById(bookingId).select('vendorId userId status bookingNumber').lean();
  if (!b || !b.vendorId || String(b.vendorId) !== String(vendorId)) throw fail(404, 'Booking not found.');
  return b;
};

/** { canReview, review, reason } for one vendor booking. */
const vendorStateFor = async ({ bookingId, vendorId }) => {
  const b = await vendorBookingFor(bookingId, vendorId);
  const review = await FarmerReview.findOne({ bookingId: b._id, reviewerId: vendorId })
    .select('payment behaviour workAsDescribed tags rating comment').lean();
  let reason = null;
  if (!(await enabled())) reason = 'Reviews are switched off.';
  else if (String(b.status || '').toLowerCase() !== 'completed') reason = 'You can review after the booking is completed.';
  return { canReview: !reason && !review, review: review || null, reason, booking: b };
};

const createForVendor = async ({ bookingId, vendorId, rating, tags, payment, behaviour, workAsDescribed, comment }) => {
  const parsed = parseReviewPayload({ rating, tags, payment, behaviour, workAsDescribed });
  const state = await vendorStateFor({ bookingId, vendorId });
  if (state.review) throw fail(409, 'You have already reviewed this farmer for this booking.');
  if (state.reason) throw fail(409, state.reason);
  const b = state.booking;
  try {
    return await FarmerReview.create({
      bookingId: b._id, farmerId: b.userId,
      reviewerId: vendorId, reviewerModel: 'Vendor', forTeam: false,
      ...parsed,
      comment: String(comment || '').trim().slice(0, 500) || null
    });
  } catch (e) {
    if (e?.code === 11000) throw fail(409, 'You have already reviewed this farmer for this booking.');
    throw e;
  }
};

/** Admin: paginated reviews (from workers & vendors), and the farmers whose visible reviews average low. */
const adminList = async (opts = {}) => {
  const { page = 1, limit = 100, status, reviewerType, search } = opts;
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 100));
  const skip = (pageNum - 1) * limitNum;

  const query = {};
  if (status && ['active', 'hidden'].includes(status)) query.status = status;
  if (reviewerType === 'vendor') query.reviewerModel = 'Vendor';
  else if (reviewerType === 'worker') query.reviewerModel = 'Worker';

  const trimmedSearch = typeof search === 'string' ? search.trim() : '';
  if (trimmedSearch) {
    const regex = new RegExp(trimmedSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const [matchedFarmers, matchedWorkers, matchedVendors, matchedBookings] = await Promise.all([
      User.find({ $or: [{ name: regex }, { phone: regex }] }).select('_id').lean(),
      Worker.find({ $or: [{ name: regex }, { phone: regex }] }).select('_id').lean(),
      Vendor.find({ $or: [{ businessName: regex }, { name: regex }, { phone: regex }] }).select('_id').lean(),
      Booking.find({ bookingNumber: regex }).select('_id').lean()
    ]);

    const reviewerIds = [...matchedWorkers.map((w) => w._id), ...matchedVendors.map((v) => v._id)];
    query.$or = [
      { comment: regex },
      { tags: regex },
      ...(matchedFarmers.length ? [{ farmerId: { $in: matchedFarmers.map((f) => f._id) } }] : []),
      ...(reviewerIds.length ? [{ reviewerId: { $in: reviewerIds } }] : []),
      ...(matchedBookings.length ? [{ bookingId: { $in: matchedBookings.map((b) => b._id) } }] : [])
    ];
  }

  const [reviews, total, low] = await Promise.all([
    FarmerReview.find(query).sort({ createdAt: -1 }).skip(skip).limit(limitNum)
      .populate('farmerId', 'name phone')
      .populate('reviewerId', 'name businessName phone')
      .populate('bookingId', 'bookingNumber')
      .lean(),
    FarmerReview.countDocuments(query),
    FarmerReview.aggregate([
      { $match: { status: 'active' } },
      { $group: { _id: '$farmerId', average: { $avg: '$rating' }, count: { $sum: 1 } } },
      { $match: { count: { $gte: LOW_MIN_REVIEWS }, average: { $lt: LOW_AVERAGE } } },
      { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'farmer' } },
      { $project: { average: { $round: ['$average', 1] }, count: 1, name: { $first: '$farmer.name' }, phone: { $first: '$farmer.phone' } } },
      { $sort: { average: 1 } }, { $limit: 50 }
    ])
  ]);
  return {
    reviews,
    lowRatedFarmers: low,
    pagination: {
      total,
      page: pageNum,
      limit: limitNum,
      pages: Math.max(1, Math.ceil(total / limitNum))
    }
  };
};

const setStatus = async (id, status) => {
  if (!['active', 'hidden'].includes(status)) throw fail(400, 'Status must be active or hidden.');
  const r = await FarmerReview.findByIdAndUpdate(id, { $set: { status } }, { new: true });
  if (!r) throw fail(404, 'Review not found.');
  return r;
};

module.exports = { stateFor, create, vendorStateFor, createForVendor, adminList, setStatus };
