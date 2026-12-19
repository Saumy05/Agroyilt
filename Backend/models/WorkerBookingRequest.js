'use strict';
const mongoose = require('mongoose');

/**
 * WorkerBookingRequest — Parent document for a farmer's worker hiring event.
 *
 * UNIFIED ARCHITECTURE:
 *   1 WorkerBookingRequest  →  N IndWorkerAssignment (one per selected worker)
 *
 * bookingMode is ALWAYS determined by the backend using independentWorkerLimitSnapshot.
 * The frontend must NEVER determine booking mode.
 *
 * Legacy fields are preserved (but marked deprecated) so existing data remains readable.
 */
const workerBookingRequestSchema = new mongoose.Schema({
  farmerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },

  // DEPRECATED: legacy single-worker target (kept for backward compat only)
  workerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Worker',
    default: null,
    index: true
  },

  // The one booking reference shown to the farmer, the worker and the admin (see utils/bookingRef.js). Made from the _id when saved.
  bookingNumber:          { type: String, index: true },

  // Work Details
  workCategory:           { type: String, default: '' },
  workTitle:              { type: String, default: '' },
  workDescription:        { type: String, default: '' },
  requiredSkills:         [{ type: String }],
  additionalInstructions: { type: String, default: '' },

  // Schedule
  // HOURLY-only: required for HOURLY bookings, null for DAILY bookings
  scheduledDate:   { type: Date, default: null, index: true },
  startTime:       { type: String, default: null }, // HH:mm — HOURLY only
  reportingTime:   { type: String, default: null }, // HH:mm — DAILY: when workers must report each day (null on older bookings)
  endTime:         { type: String, default: null }, // HH:mm — HOURLY only
  durationMinutes: { type: Number, default: 60 },
  rateUnit:        { type: String, enum: ['hourly', 'daily', 'theka'], default: 'daily' },
  // THEKA priced as ONE total for the whole task (₹, worker pay before the platform fee). Split equally among the
  // workers the farmer confirms (utils/workerBookingMath.splitContractPaise); a Team Leader team finishes it with one
  // End OTP and the total is re-split among those who actually started (services/teamThekaService.js).
  contractTotal:   { type: Number, default: null, min: 0 },
  // team THEKA started but the leader never tapped Stop Work (teamThekaService.checkUnfinishedTeams)
  teamStopReminderAt: { type: Date, default: null },
  teamOverdueDisputeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Dispute', default: null },

  // Standard Shift & Break Definitions (Daily: 9h total = 8h work + 1h break)
  shiftDurationHours: { type: Number, default: 9 },
  breakDurationHours: { type: Number, default: 1 },
  workDurationHours:  { type: Number, default: 8 },
  excludeWorkerIds:   [{ type: mongoose.Schema.Types.ObjectId, ref: 'Worker' }],

  // ════════════════════════════════════════════════════════════════════════
  // BOOKING TYPE — authoritative, set by backend only.
  //   HOURLY: uses scheduledDate + startTime + endTime
  //   DAILY:  uses startDate + numberOfDays + endDate
  // Existing documents with bookingType=null are treated as legacy HOURLY.
  // ════════════════════════════════════════════════════════════════════════
  bookingType: {
    type: String,
    enum: ['HOURLY', 'DAILY', 'THEKA'],
    default: 'HOURLY',
    index: true
  },

  // ════════════════════════════════════════════════════════════════════════
  // DAILY-ONLY SCHEDULE FIELDS
  // (HOURLY uses existing scheduledDate + startTime + endTime above)
  // ════════════════════════════════════════════════════════════════════════
  startDate:    { type: Date, default: null },  // DAILY start date
  endDate:      { type: Date, default: null },  // DAILY end date (startDate + numberOfDays - 1)
  numberOfDays: { type: Number, default: null, min: 1 },

  // DAILY budget (per day)
  minDailyRate: { type: Number, default: null },
  maxDailyRate: { type: Number, default: null },

  // Location
  location: {
    addressLine1:    String,
    city:            String,
    state:           String,
    pincode:         String,
    lat:             Number,
    lng:             Number,
    stateId:         { type: mongoose.Schema.Types.ObjectId, ref: 'State', default: null },
    stateName:       { type: String, default: null },
    districtId:      { type: mongoose.Schema.Types.ObjectId, ref: 'District', default: null },
    districtName:    { type: String, default: null },
    subDistrictId:   { type: mongoose.Schema.Types.ObjectId, ref: 'SubDistrict', default: null },
    subDistrictName: { type: String, default: null }
  },

  // Rate Negotiation (legacy / single-worker only)
  workerRate:        { type: Number, default: null },
  farmerOfferedRate: { type: Number, default: null },
  agreedRate:        { type: Number, default: null },

  negotiation: [{
    by:        { type: String, enum: ['farmer', 'worker'], required: true },
    rate:      { type: Number, required: true },
    message:   { type: String, default: '' },
    createdAt: { type: Date, default: Date.now }
  }],

  // ════════════════════════════════════════════════════════════════════════
  // UNIFIED BOOKING MODE (set by backend — never frontend)
  // ════════════════════════════════════════════════════════════════════════

  /**
   * bookingMode — how this request was routed (immutable after creation).
   *   INDEPENDENT_WORKERS — requiredWorkers <= independentWorkerLimitSnapshot
   *   TEAM_LEADER         — requiredWorkers >  independentWorkerLimitSnapshot
   */
  bookingMode: {
    type: String,
    enum: ['INDEPENDENT_WORKERS', 'TEAM_LEADER'],
    default: null,
    index: true
  },

  /**
   * DEPRECATED: requestType — kept for backward compat with old documents.
   * New code should use bookingMode. Both are set on new requests.
   */
  requestType: {
    type: String,
    enum: ['single', 'independent_broadcast', 'team_leader'],
    default: 'single'
  },

  // How many workers the farmer needs
  requiredWorkers: { type: Number, default: 1, min: 1 },

  // ════════════════════════════════════════════════════════════════════════
  // ADMIN ROUTING SNAPSHOT (immutable after creation)
  // CRITICAL: routing must never be re-evaluated using current Admin settings.
  // ════════════════════════════════════════════════════════════════════════
  independentWorkerLimitSnapshot: { type: Number, default: null },

  // Why a team request was turned into an independent one (shown to the farmer and the admin)
  fallbackInfo: {
    reason:     { type: String, default: null },
    farmerNote: { type: String, default: null },
    adminNote:  { type: String, default: null },
    at:         { type: Date, default: null }
  },

  // Full routing snapshot (for audit)
  routingSnapshot: {
    workerRoutingMode:           { type: String, default: null },
    teamLeaderPriorityMinutes:   { type: Number, default: null },
    teamLeaderWave1RadiusKm:     { type: Number, default: null },
    teamLeaderWaveDelaySeconds:  { type: Number, default: null },
    maxIndependentWorkerRequest: { type: Number, default: null },
    workerSearchRadiusKm:        { type: Number, default: null }
  },

  // Persisted deadline to expand Team Leader dispatch from Wave 0 (0-5km) to Wave 1 (outer radius)
  teamLeaderWave2At: { type: Date, default: null },
  // Open (independent) requests: when to ask more workers next — farther rings, and workers who came online since.
  // Kept on the request (not a server timer) so a restart or deploy never drops it.
  nextDispatchAt: { type: Date, default: null },
  // set once admins were told nobody accepted within the accept window (never alert twice)
  adminUnacceptedAlertAt: { type: Date, default: null },
  // admin who asked a worker to take this request by hand (last one)
  adminAssignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
  // Persisted deadline after which an unfilled TEAM_LEADER request falls back to independent workers
  teamLeaderFallbackAt: { type: Date, default: null },

  // ════════════════════════════════════════════════════════════════════════
  // DISPATCH — workers who were notified about this request
  // ════════════════════════════════════════════════════════════════════════
  dispatchedTo: [{
    workerId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', required: true },
    status:      { type: String, enum: ['pending', 'accepted', 'rejected', 'withdrawn', 'expired'], default: 'pending' },
    distanceKm:  { type: Number, default: null },
    respondedAt: { type: Date, default: null }
  }],

  eligibleWorkersCount:   { type: Number, default: 0 },
  dispatchedWorkersCount: { type: Number, default: 0 },
  acceptedWorkersCount:   { type: Number, default: 0 },
  rejectedWorkersCount:   { type: Number, default: 0 },

  // Workers who confirmed (set at final booking creation)
  finalWorkers: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Worker' }],

  farmerAcceptedPartial: { type: Boolean, default: false },

  // Budget range
  minRate: { type: Number, default: null },
  maxRate: { type: Number, default: null },

  // ════════════════════════════════════════════════════════════════════════
  // WORKER OFFERS — stored server-side, NOT exposed to Farmer pre-payment
  // ════════════════════════════════════════════════════════════════════════
  workerOffers: [{
    workerId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', required: true },
    offeredRate: { type: Number, required: true },
    submittedAt: { type: Date, default: Date.now },
    status:      { type: String, enum: ['pending', 'accepted', 'selected', 'rejected', 'expired'], default: 'pending' }
  }],

  // set when this request was created by "add extra workers" on another (confirmed) booking: the add-on is its OWN
  // request, so it goes through the normal accept → select → pay → confirm flow (consent, payment, idempotency)
  addOnOfRequestId: { type: mongoose.Schema.Types.ObjectId, ref: 'WorkerBookingRequest', default: null, index: true },

  // Team Leader ID if this is handled via Team Leader flow
  teamLeaderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', default: null, index: true },

  // ════════════════════════════════════════════════════════════════════════
  // TEAM MEMBER INVITATIONS (Team Leader → Selected Team Members)
  // Backend single source of truth for individual member invitations.
  // ════════════════════════════════════════════════════════════════════════
  memberInvitations: [{
    workerId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', required: true, index: true },
    leaderId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', required: true },
    offeredRate: { type: Number, required: true },
    rateUnit:    { type: String, enum: ['hourly', 'daily', 'theka'], default: 'daily' },
    status:      { 
      type: String, 
      enum: ['member_pending', 'member_accepted', 'member_rejected', 'member_expired'], 
      default: 'member_pending',
      index: true
    },
    invitedAt:   { type: Date, default: Date.now },
    respondedAt: { type: Date, default: null },
    optedOut:    { type: Boolean, default: false } // was on the leader's crew, then said they can't make it
  }],

  // Worker IDs explicitly selected by Farmer (before payment)
  selectedWorkerIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Worker' }],

  // ════════════════════════════════════════════════════════════════════════
  // NEW: IndWorkerAssignment references (unified architecture)
  // These are created after successful payment verification.
  // This is the new source of truth for per-worker lifecycle.
  // ════════════════════════════════════════════════════════════════════════
  assignmentIds: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'IndWorkerAssignment'
  }],

  // ════════════════════════════════════════════════════════════════════════
  // PAYMENT TRACKING
  // ════════════════════════════════════════════════════════════════════════
  paymentStatus: {
    type: String,
    enum: ['not_started', 'pending', 'processing', 'success', 'failed', 'cash_pending'],
    default: 'not_started'
  },
  paymentMethod: {
    type: String,
    enum: ['online', 'wallet', 'cash', 'qr_online', null],
    default: null
  },
  razorpayOrderId:   { type: String, default: null },
  razorpayPaymentId: { type: String, default: null },
  // Every order ever created for this request, with the amount it was created for. A payment on ANY of
  // them is matched (never lost), and its amount must equal the snapshot it was priced from.
  paymentOrders: [{
    orderId:     { type: String, required: true },
    amountPaise: { type: Number, required: true },
    createdAt:   { type: Date, default: Date.now }
  }],
  // Set while a confirm (verify / cash) is running: the atomic claim that makes confirmation single-shot.
  confirmClaimedAt: { type: Date, default: null },
  confirmedAt:      { type: Date, default: null },
  cancelledAt:      { type: Date, default: null },
  cancelledBy:      { type: String, default: null },
  auditLog: [{
    at:      { type: Date, default: Date.now },
    actor:   { type: String },
    actorId: { type: mongoose.Schema.Types.ObjectId, default: null },
    event:   { type: String },
    meta:    { type: mongoose.Schema.Types.Mixed, default: null }
  }],
  qrPayment: {
    refId: { type: String, default: null },
    amount: { type: Number, default: null },
    adminUpiId: { type: String, default: null },
    status: { type: String, enum: ['PENDING', 'COMPLETED', 'FAILED', 'REVIEW'], default: 'PENDING' },
    utr: { type: String, default: null },
    generatedAt: { type: Date, default: null },
    confirmedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    razorpayQrId: { type: String, default: null },        // Razorpay QR this payment is made against
    razorpayQrImageUrl: { type: String, default: null },
    razorpayShortUrl: { type: String, default: null },       // payment-link page (only when the QR is a payment link), so one phone can open it
    razorpayPaymentId: { type: String, default: null },   // the payment Razorpay confirmed
    reviewReason: { type: String, default: null }         // set when a payment arrived that could not be applied automatically
  },

  // Immutable financial snapshot (locked at payment creation time)
  financialSnapshot: {
    maximumBudget:        { type: Number, default: null }, // the farmer's top rate, for reference (not reserved)
    // Each selected worker's agreed rate and gross (rate × time), frozen when the farmer selected them. The farmer pays Σ grossAmount.
    workerRates: [{
      _id: false,
      workerId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Worker' },
      offeredRate: { type: Number, default: 0 },
      grossAmount: { type: Number, default: 0 }
    }],
    selectedWorkerCount:  { type: Number, default: null },
    maximumWorkerAmount:  { type: Number, default: null },
    platformChargeRate:   { type: Number, default: null },
    platformChargeAmount: { type: Number, default: null },
    totalPayable:         { type: Number, default: null },
    commissionRate:       { type: Number, default: null },
    currency:             { type: String, default: 'INR' },
    bookingType:          { type: String, default: null },
    numberOfDays:         { type: Number, default: null },
    durationMinutes:      { type: Number, default: null },
    createdAt:            { type: Date, default: null },
    // Travel charge the farmer pays for the worker(s) to come (admin: Settings > Travel Charges). Included in totalPayable.
    // Paid to the worker in full, outside platform fee, commission and the unused-reserve refund.
    travelChargeTotal:    { type: Number, default: 0 },
    travelCharges: [{
      _id: false,
      workerId:       { type: mongoose.Schema.Types.ObjectId, ref: 'Worker' },
      distanceKm:     { type: Number, default: null },
      method:         { type: String, default: null },
      outboundAmount: { type: Number, default: 0 },
      returnAmount:   { type: Number, default: 0 },
      amount:         { type: Number, default: 0 },
      capped:         { type: Boolean, default: false }
    }]
  },

  // Refund tracking
  refundAmount:      { type: Number, default: null },
  refundCredited:    { type: Boolean, default: false },
  refundCreditedAt:  { type: Date, default: null },

  // ════════════════════════════════════════════════════════════════════════
  // STATUS — parent-level lifecycle
  // ════════════════════════════════════════════════════════════════════════
  status: {
    type: String,
    enum: [
      'pending',                     // Dispatched; waiting for worker responses
      'matching',                    // Backend finding workers (brief interim)
      'accepted',                    // Single-worker (legacy): worker accepted
      'rejected',                    // All workers rejected / no one accepted
      'awaiting_farmer_confirmation', // Enough acceptances; farmer must select & pay
      'confirmed',                   // Payment done; IndWorkerAssignment docs created
      'in_progress',                 // At least one assignment journey started
      'partially_completed',         // Some assignments settled, others pending
      'completed',                   // All selected assignments settled
      'cancelled',                   // Farmer or admin cancelled
      'expired'                      // Timed out without completion
    ],
    default: 'pending',
    index: true
  },

  // ════════════════════════════════════════════════════════════════════════
  // DEPRECATED LEGACY FIELDS — kept for backward compat; do NOT use for
  // new lifecycle logic. New code must use assignmentIds.
  // ════════════════════════════════════════════════════════════════════════

  // @deprecated — use assignmentIds instead
  finalBookingId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Booking',
    default: null
  },
  // @deprecated — use assignmentIds instead
  finalBookingIds: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Booking'
  }],

  // Auto-expiry
  expiresAt: {
    type: Date,
    default: () => new Date(Date.now() + 24 * 60 * 60 * 1000) // 24 hours
  },

  // Extension references (IndWorkerExtension docs linked to this booking)
  extensionIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'IndWorkerExtension' }],

  rejectionReason: { type: String, default: null }
}, { timestamps: true });

// ── Indexes ──────────────────────────────────────────────────────────────────
workerBookingRequestSchema.pre('validate', function () {
  if (!this.bookingNumber) this.bookingNumber = require('../utils/bookingRef').requestRef(this._id);
});
workerBookingRequestSchema.index({ farmerId: 1, status: 1 });
workerBookingRequestSchema.index({ finalBookingIds: 1 });
workerBookingRequestSchema.index({ finalBookingId: 1 });
workerBookingRequestSchema.index({ workerId: 1, status: 1 });
workerBookingRequestSchema.index({ 'dispatchedTo.workerId': 1 });
workerBookingRequestSchema.index({ workerId: 1, scheduledDate: 1, status: 1 });
workerBookingRequestSchema.index({ bookingMode: 1, status: 1 });
workerBookingRequestSchema.index({ bookingMode: 1, status: 1, teamLeaderFallbackAt: 1 });
workerBookingRequestSchema.index({ bookingMode: 1, status: 1, teamLeaderId: 1, teamLeaderWave2At: 1 });
workerBookingRequestSchema.index({ bookingMode: 1, status: 1, nextDispatchAt: 1 });
workerBookingRequestSchema.index({ bookingType: 1, status: 1 });
workerBookingRequestSchema.index({ startDate: 1, endDate: 1, status: 1 });  // DAILY conflict detection
// NOT a TTL index: a TTL here hard-deleted confirmed / in-progress / multi-day bookings as soon as the
// 24h acceptance window passed. Expiry is a state transition (workerBookingExpiryService), never a delete.
workerBookingRequestSchema.index({ expiresAt: 1 });
workerBookingRequestSchema.index({ 'paymentOrders.orderId': 1 });
// Prevent duplicate active broadcast from same farmer for same date+time
workerBookingRequestSchema.index(
  { farmerId: 1, scheduledDate: 1, startTime: 1, requestType: 1 },
  { partialFilterExpression: { status: 'pending', requestType: 'independent_broadcast' } }
);

/** One-time migration: drop the legacy TTL index so deployed databases stop deleting live bookings. */
workerBookingRequestSchema.statics.dropLegacyTtlIndex = async function () {
  try {
    const idx = await this.collection.indexes();
    const ttl = idx.find(i => i.name === 'expiresAt_1' && i.expireAfterSeconds !== undefined);
    if (ttl) {
      await this.collection.dropIndex('expiresAt_1');
      await this.collection.createIndex({ expiresAt: 1 });
      console.warn('[WorkerBookingRequest] dropped legacy TTL index expiresAt_1');
    }
  } catch (err) {
    if (err && err.codeName !== 'NamespaceNotFound') console.error('[WorkerBookingRequest] TTL index migration failed:', err.message);
  }
};

// The admin note on a fallback names other Team Leaders and why they were skipped: it never leaves the server in a
// serialized request (farmer / worker responses). Admin code reads it from the document itself (doc.fallbackInfo.adminNote).
const dropAdminNote = (doc, ret) => {
  if (ret && ret.fallbackInfo) delete ret.fallbackInfo.adminNote;
  return ret;
};
workerBookingRequestSchema.set('toObject', { ...(workerBookingRequestSchema.get('toObject') || {}), transform: dropAdminNote });
workerBookingRequestSchema.set('toJSON', { ...(workerBookingRequestSchema.get('toJSON') || {}), transform: dropAdminNote });

module.exports = mongoose.model('WorkerBookingRequest', workerBookingRequestSchema);
