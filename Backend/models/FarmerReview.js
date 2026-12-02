'use strict';

const mongoose = require('mongoose');

/** A worker's (or Team Leader's) review of the farmer, one per booking per reviewer (services/farmerReviewService.js). */
const stars = { type: Number, required: true, min: 1, max: 5 };
const farmerReviewSchema = new mongoose.Schema({
  parentRequestId: { type: mongoose.Schema.Types.ObjectId, ref: 'WorkerBookingRequest', required: true },
  assignmentId:    { type: mongoose.Schema.Types.ObjectId, ref: 'IndWorkerAssignment', required: true },
  farmerId:        { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  reviewerId:      { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', required: true },
  forTeam:         { type: Boolean, default: false },
  payment:         stars,   // paid on time
  behaviour:       stars,
  workAsDescribed: stars,
  rating:          { type: Number, required: true, min: 1, max: 5 }, // average of the three
  comment:         { type: String, trim: true, maxlength: 500, default: null },
  status:          { type: String, enum: ['active', 'hidden'], default: 'active' }
}, { timestamps: true });

farmerReviewSchema.index({ parentRequestId: 1, reviewerId: 1 }, { unique: true });

module.exports = mongoose.model('FarmerReview', farmerReviewSchema);
