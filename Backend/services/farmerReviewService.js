'use strict';

/**
 * Workers rate the farmer after a finished job. In a team booking the Team Leader gives ONE review for the team; an
 * offline member's job is rated by their leader. Nothing is blocked automatically: low averages are only flagged.
 */
const FarmerReview = require('../models/FarmerReview');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const Settings = require('../models/Settings');
const Worker = require('../models/Worker');
require('../models/User'); // populated in the admin list

const LOW_AVERAGE = 3;
const LOW_MIN_REVIEWS = 3;
const fail = (status, message) => Object.assign(new Error(message), { status });
const enabled = async () => (await Settings.findOne({ type: 'global' }).select('workerReviewFarmerEnabled').lean())?.workerReviewFarmerEnabled !== false;

/** The job, only when `callerId` may speak for it. */
const jobFor = async (assignmentId, callerId) => {
  const a = await IndWorkerAssignment.findById(assignmentId).select('workerId teamLeaderId farmerId parentRequestId completionStatus assignmentStatus').lean();
  if (!a) throw fail(404, 'Job not found.');
  const own = String(a.workerId) === String(callerId);
  const managed = !own && await Worker.exists({ _id: a.workerId, isOfflineMember: true, managedByLeaderId: callerId });
  if (!own && !managed) throw fail(404, 'Job not found.');
  return a;
};

/** { canReview, review, reason } for one job. */
const stateFor = async ({ assignmentId, callerId }) => {
  const a = await jobFor(assignmentId, callerId);
  const review = await FarmerReview.findOne({ parentRequestId: a.parentRequestId, reviewerId: callerId })
    .select('payment behaviour workAsDescribed rating comment').lean();
  let reason = null;
  if (!(await enabled())) reason = 'Reviews are switched off.';
  else if (a.completionStatus !== 'OTP_VERIFIED' || a.assignmentStatus === 'CANCELLED') reason = 'You can review after the job is finished.';
  else if (a.teamLeaderId && String(a.teamLeaderId) !== String(callerId)) reason = 'Your Team Leader gives the review for the team.';
  return { canReview: !reason && !review, review: review || null, reason, assignment: a };
};

const create = async ({ assignmentId, callerId, payment, behaviour, workAsDescribed, comment }) => {
  const values = [payment, behaviour, workAsDescribed].map(Number);
  if (!values.every((v) => Number.isInteger(v) && v >= 1 && v <= 5)) throw fail(400, 'Give 1 to 5 stars for all three.');
  const state = await stateFor({ assignmentId, callerId });
  if (state.review) throw fail(409, 'You have already reviewed this farmer for this booking.');
  if (state.reason) throw fail(409, state.reason);
  const a = state.assignment;
  try {
    return await FarmerReview.create({
      parentRequestId: a.parentRequestId, assignmentId: a._id, farmerId: a.farmerId, reviewerId: callerId, forTeam: Boolean(a.teamLeaderId),
      payment: values[0], behaviour: values[1], workAsDescribed: values[2],
      rating: Math.round((values.reduce((s, v) => s + v, 0) / 3) * 10) / 10,
      comment: String(comment || '').trim().slice(0, 500) || null
    });
  } catch (e) {
    if (e?.code === 11000) throw fail(409, 'You have already reviewed this farmer for this booking.');
    throw e;
  }
};

/** Admin: the latest reviews, and the farmers whose visible reviews average low. */
const adminList = async () => {
  const [reviews, low] = await Promise.all([
    FarmerReview.find().sort({ createdAt: -1 }).limit(100).populate('farmerId', 'name phone').populate('reviewerId', 'name phone').lean(),
    FarmerReview.aggregate([
      { $match: { status: 'active' } },
      { $group: { _id: '$farmerId', average: { $avg: '$rating' }, count: { $sum: 1 } } },
      { $match: { count: { $gte: LOW_MIN_REVIEWS }, average: { $lt: LOW_AVERAGE } } },
      { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'farmer' } },
      { $project: { average: { $round: ['$average', 1] }, count: 1, name: { $first: '$farmer.name' }, phone: { $first: '$farmer.phone' } } },
      { $sort: { average: 1 } }, { $limit: 50 }
    ])
  ]);
  return { reviews, lowRatedFarmers: low };
};

const setStatus = async (id, status) => {
  if (!['active', 'hidden'].includes(status)) throw fail(400, 'Status must be active or hidden.');
  const r = await FarmerReview.findByIdAndUpdate(id, { $set: { status } }, { new: true });
  if (!r) throw fail(404, 'Review not found.');
  return r;
};

module.exports = { stateFor, create, adminList, setStatus };
