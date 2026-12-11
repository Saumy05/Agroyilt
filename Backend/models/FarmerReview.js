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

/**
 * The first version made the request index a plain unique one. Vendor reviews have no request, so a vendor could save
 * only one review ever. Mongoose never changes an index that exists, so replace it here. Safe to run on every start.
 */
farmerReviewSchema.statics.fixLegacyRequestIndex = async function () {
  const name = 'parentRequestId_1_reviewerId_1';
  try {
    const old = (await this.collection.indexes()).find((i) => i.name === name);
    if (!old || old.partialFilterExpression) return;
    await this.collection.dropIndex(name);
    await this.collection.createIndex({ parentRequestId: 1, reviewerId: 1 }, { name, unique: true, partialFilterExpression: { parentRequestId: { $type: 'objectId' } } });
    console.warn(`[FarmerReview] replaced legacy index ${name}`);
  } catch (err) {
    if (err && err.codeName !== 'NamespaceNotFound') console.error('[FarmerReview] index migration failed:', err.message);
  }
};

module.exports = mongoose.model('FarmerReview', farmerReviewSchema);
