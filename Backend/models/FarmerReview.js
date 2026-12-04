'use strict';

const mongoose = require('mongoose');

/** A worker's (or Team Leader's) or vendor's review of the farmer, one per booking per reviewer (services/farmerReviewService.js). */
const optionalStars = { type: Number, min: 1, max: 5, default: null };
const farmerReviewSchema = new mongoose.Schema({
  parentRequestId: { type: mongoose.Schema.Types.ObjectId, ref: 'WorkerBookingRequest', default: null },
  assignmentId:    { type: mongoose.Schema.Types.ObjectId, ref: 'IndWorkerAssignment', default: null },
  bookingId:       { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', default: null },
  farmerId:        { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  reviewerId:      { type: mongoose.Schema.Types.ObjectId, refPath: 'reviewerModel', required: true },
  reviewerModel:   { type: String, enum: ['Worker', 'Vendor'], default: 'Worker' },
  forTeam:         { type: Boolean, default: false },
  payment:         optionalStars, // legacy 3-criteria score
  behaviour:       optionalStars,
  workAsDescribed: optionalStars,
  tags:            { type: [String], default: [] },
  rating:          { type: Number, required: true, min: 1, max: 5 },
  comment:         { type: String, trim: true, maxlength: 500, default: null },
  status:          { type: String, enum: ['active', 'hidden'], default: 'active' }
}, { timestamps: true });

farmerReviewSchema.index(
  { parentRequestId: 1, reviewerId: 1 },
  { unique: true, partialFilterExpression: { parentRequestId: { $type: 'objectId' } } }
);
farmerReviewSchema.index(
  { bookingId: 1, reviewerId: 1 },
  { unique: true, partialFilterExpression: { bookingId: { $type: 'objectId' } } }
);

module.exports = mongoose.model('FarmerReview', farmerReviewSchema);
