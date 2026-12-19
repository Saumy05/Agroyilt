'use strict';

/**
 * IndWorkerAssignment
 *
 * Source of truth for each individual worker's assignment within a
 * WorkerBookingRequest (parent). One document per selected worker.
 *
 * Lifecycle dimensions are SEPARATED into multiple status fields so that
 * transitions can be independently tracked and validated without a single
 * monolithic status string.
 *
 * NEVER: one assignment contains multiple workers
 * ALWAYS: 1 WorkerBookingRequest -> N IndWorkerAssignment (even for N=1)
 */

const mongoose = require('mongoose');

// OTP TTL (minutes)
const OTP_TTL_MINUTES = 60; // 1 hour for visit/completion OTP

const indWorkerAssignmentSchema = new mongoose.Schema(
  {
    // Parent reference
    parentRequestId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'WorkerBookingRequest',
      required: true,
      index: true
    },

    // Principals
    farmerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    workerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Worker',
      required: true,
      index: true
    },
    /**
     * Set only when the booking mode is TEAM_LEADER.
     * The Team Leader who coordinated this assignment.
     */
    teamLeaderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Worker',
      default: null
    },

    // Worker classification
    workerType: {
      type: String,
      enum: ['INDEPENDENT', 'TEAM_MEMBER'],
      default: 'INDEPENDENT',
      required: true
    },

    // Rate agreed at payment lock-in
    agreedRate: {
      type: Number,
      required: true,
      min: 0
    },
    rateUnit: {
      type: String,
      enum: ['hourly', 'daily', 'theka'],
      default: 'daily'
    },

    // ════════════════════════════════════════════════════════════════════════
    // BOOKING TYPE — mirrors the parent WorkerBookingRequest.bookingType.
    //   HOURLY: uses scheduledDate + startTime + endTime + single OTP flow
    //   DAILY:  uses startDate + numberOfDays + per-day dailyLogs
    //   THEKA:  fixed task/contract work + scheduledDate + single OTP completion flow
    // Existing documents with bookingType=null are treated as legacy HOURLY.
    // ════════════════════════════════════════════════════════════════════════
    bookingType: {
      type: String,
      enum: ['HOURLY', 'DAILY', 'THEKA'],
      default: 'HOURLY',
      index: true
    },

    // Idempotency key for assignment creation
    // The booking reference of this job (the request's reference, numbered when the request hired several workers)
    bookingNumber: { type: String, index: true },
    creationIdempotencyKey: {
      type: String,
      unique: true,
      sparse: true
    },

    // -------------------------------------------------------------------------
    // STATUS DIMENSIONS
    // -------------------------------------------------------------------------

    /**
     * Top-level assignment lifecycle:
     *   CONFIRMED   - created after successful payment, worker is committed
     *   COMPLETED   - all work verified and settlement finished (terminal; no further mutation)
     *   CANCELLED   - cancelled by farmer, admin, or system
     *   REPLACED    - worker was replaced (another worker substituted)
     */
    assignmentStatus: {
      type: String,
      enum: ['CONFIRMED', 'COMPLETED', 'CANCELLED', 'REPLACED'],
      default: 'CONFIRMED',
      index: true
    },

    /**
     * Journey phase:
     *   NOT_STARTED      - worker hasn't started travelling yet
     *   JOURNEY_STARTED  - worker pressed "Start Journey"
     *   ARRIVED          - worker marked themselves as arrived at farm
     */
    journeyStatus: {
      type: String,
      enum: ['NOT_STARTED', 'JOURNEY_STARTED', 'ARRIVED'],
      default: 'NOT_STARTED'
    },

    /**
     * Visit OTP dimension:
     *   PENDING  - OTP not yet verified
     *   VERIFIED - farmer showed OTP, worker verified
     *   EXPIRED  - OTP TTL elapsed
     *   LOCKED   - too many failed attempts
     */
    visitOtpStatus: {
      type: String,
      enum: ['PENDING', 'VERIFIED', 'EXPIRED', 'LOCKED'],
      default: 'PENDING'
    },

    /**
     * Work dimension:
     *   NOT_STARTED  - work hasn't begun
     *   IN_PROGRESS  - worker started work (post visit-OTP)
     *   SUBMITTED    - worker submitted completion proof
     */
    workStatus: {
      type: String,
      enum: ['NOT_STARTED', 'IN_PROGRESS', 'SUBMITTED'],
      default: 'NOT_STARTED'
    },

    // -------------------------------------------------------------------------
    // SHIFT & BREAK TRACKING (Daily: 9h total = 8h work + 1h break)
    // -------------------------------------------------------------------------
    shiftDurationHours: { type: Number, default: 9 },
    breakDurationHours: { type: Number, default: 1 },
    workDurationHours:  { type: Number, default: 8 },

    breakStatus: {
      type: String,
      enum: ['NOT_ON_BREAK', 'ON_BREAK'],
      default: 'NOT_ON_BREAK'
    },
    breakStartedAt:       { type: Date,   default: null },
    breakDurationMinutes: { type: Number, default: 0 },
    breakMaxMinutes:      { type: Number, default: 60 },
    lastBreakStartedBy:   { type: String, enum: ['worker', 'farmer', null], default: null },
    lastBreakResumedBy:   { type: String, enum: ['worker', 'farmer', 'system', null], default: null },

    /**
     * Completion dimension:
     *   PENDING      - completion OTP not yet verified
     *   OTP_VERIFIED - farmer confirmed completion via OTP
     */
    completionStatus: {
      type: String,
      enum: ['PENDING', 'OTP_VERIFIED'],
      default: 'PENDING'
    },

    /**
     * Settlement dimension:
     *   PENDING    - not yet processed
     *   PROCESSING - in flight
     *   SETTLED    - worker wallet credited
     *   FAILED     - settlement failed
     */
    settlementStatus: {
      type: String,
      enum: ['PENDING', 'PROCESSING', 'SETTLED', 'FAILED'],
      default: 'PENDING',
      index: true
    },

    /**
     * Location availability:
     *   AVAILABLE    - fresh GPS coordinates on record
     *   STALE        - last update was > threshold ago
     *   UNAVAILABLE  - worker GPS unavailable
     */
    locationStatus: {
      type: String,
      enum: ['AVAILABLE', 'STALE', 'UNAVAILABLE'],
      default: 'UNAVAILABLE'
    },

    // -------------------------------------------------------------------------
    // OTP FIELDS
    // -------------------------------------------------------------------------
    visitOtpCode: {
      type: String,
      default: null
    },
    visitOtpHash: {
      type: String,
      default: null,
      select: false
    },
    visitOtpExpiresAt: {
      type: Date,
      default: null
    },
    visitOtpAttempts: {
      type: Number,
      default: 0
    },

    completionOtpCode: {
      type: String,
      default: null
    },
    completionOtpHash: {
      type: String,
      default: null,
      select: false
    },
    completionOtpExpiresAt: {
      type: Date,
      default: null
    },
    completionOtpAttempts: {
      type: Number,
      default: 0
    },

    // -------------------------------------------------------------------------
    // LIVE LOCATION
    // -------------------------------------------------------------------------
    liveLocation: {
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
      accuracy: { type: Number, default: null },
      speed: { type: Number, default: null },
      heading: { type: Number, default: null }
    },
    lastLocationAt: {
      type: Date,
      default: null,
      index: true
    },

    // -------------------------------------------------------------------------
    // TIMESTAMPS
    // -------------------------------------------------------------------------
    journeyStartedAt:         { type: Date, default: null },
    arrivedAt:                { type: Date, default: null },
    visitOtpVerifiedAt:       { type: Date, default: null },
    workStartedAt:            { type: Date, default: null },
    workSubmittedAt:          { type: Date, default: null },
    // HOURLY: minutes paid for (Start→Stop less breaks, capped at the booked minutes), set when the worker stops
    workedMinutes:            { type: Number, default: null },
    // HOURLY: the minutes the pay is for: workedMinutes, or the booked minutes when the farmer chose to pay the full time
    paidMinutes:              { type: Number, default: null },
    // HOURLY: the booked minutes of the base booking (without extensions), saved when the time is priced
    bookedBaseMinutes:        { type: Number, default: null },
    // HOURLY: the farmer chose to pay the full booked time although the worker stopped earlier (normal commission applies)
    payFullTime:              { type: Boolean, default: false },
    payFullTimeAt:            { type: Date, default: null },
    completionOtpVerifiedAt:  { type: Date, default: null },
    workCompletedAt:          { type: Date, default: null },
    settledAt:                { type: Date, default: null },
    cancelledAt:              { type: Date, default: null },

    cancellationReason:       { type: String, default: null },

    // -------------------------------------------------------------------------
    // WORK PROOF
    // -------------------------------------------------------------------------
    completionProof: {
      fileUrl:    { type: String, default: null },
      publicId:   { type: String, default: null },
      mimeType:   { type: String, default: null },
      notes:      { type: String, default: null },
      uploadedAt: { type: Date,   default: null }
    },

    // A started HOURLY / THEKA job left open (never stopped, or stopped with no End OTP): reminder, then support
    // (services/workerEndOtpDisputeService.js → checkUnfinishedJobs)
    overdueCheck: {
      remindedAt: { type: Date, default: null },
      disputeId:  { type: mongoose.Schema.Types.ObjectId, ref: 'Dispute', default: null }
    },

    // Worker stopped work but the farmer will not give the End OTP: support decides the pay (services/workerEndOtpDisputeService.js)
    endOtpDispute: {
      isActive:   { type: Boolean, default: false },
      reason:     { type: String,  default: null },
      notes:      { type: String,  default: null },
      reportedAt: { type: Date,    default: null },
      disputeId:  { type: mongoose.Schema.Types.ObjectId, ref: 'Dispute', default: null },
      // set when support decides: the share of the agreed pay the worker gets (0–100)
      workerPercent: { type: Number, default: null },
      originalGross: { type: Number, default: null },
      resolvedAt: { type: Date,    default: null },
      // the farmer's chance to answer the report before support decides
      farmerReplyDueAt: { type: Date,    default: null },
      farmerRepliedAt:  { type: Date,    default: null },
      farmerPaidCash:   { type: Boolean, default: null }
    },

    // -------------------------------------------------------------------------
    // FINANCIALS
    // -------------------------------------------------------------------------
    grossAmount: {
      type: Number,
      required: true,
      min: 0
    },
    commissionRate: {
      type: Number,
      required: true,
      min: 0
    },
    commissionAmount: {
      type: Number,
      required: true,
      min: 0
    },
    netEarning: {
      type: Number,
      required: true,
      min: 0
    },
    // Travel charge the farmer pays this worker for coming to the farm (fixed when the farmer selected the workers).
    // Not part of gross / commission / net: it is paid in full on top, once arrival is confirmed.
    travelCharge: { type: Number, default: 0, min: 0 },
    travelDistanceKm: { type: Number, default: null },
    travelBreakdown: {
      _id: false,
      outboundAmount: { type: Number, default: 0 },
      returnAmount:   { type: Number, default: 0 },
      method:         { type: String, default: null },
      capped:         { type: Boolean, default: false }
    },
    // Cash bookings: platform fee the worker collected in cash and gave back through the wallet at settlement.
    // null = not settled yet (computed then); 0 = the cash path collected no platform fee (legacy cash / QR).
    cashPlatformFee: {
      type: Number,
      default: null
    },
    // DAILY cash bookings: the cash the worker collects at the end of each day (not only at the very end).
    // One entry per completed day; the final settlement records only what these have not already covered.
    cashDays: [{
      _id: false,
      dayNumber:    { type: Number, required: true },
      workerAmount: { type: Number, default: 0 },   // the worker's pay for the day
      platformFee:  { type: Number, default: 0 },   // fee collected for the app on that pay
      travelCharge: { type: Number, default: 0 },   // travel charge (collected with day 1; the worker's own money)
      cashAmount:   { type: Number, default: 0 },   // what the farmer hands over that day
      commission:   { type: Number, default: 0 },   // app commission deducted for the day
      status:       { type: String, enum: ['PENDING', 'DONE'], default: 'PENDING' },
      at:           { type: Date, default: Date.now }
    }],
    settlementTransactionId: {
      type: String,
      default: null,
      index: true
    },

    legacyBookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Booking',
      default: null
    },

    // Payment details
    paymentMethod: {
      type: String,
      enum: ['online', 'cash', 'plan_benefit', 'qr_online'],
      default: 'online'
    },
    isCashBooking: {
      type: Boolean,
      default: false
    },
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

    // ════════════════════════════════════════════════════════════════════════
    // DAILY-ONLY: PER-DAY ATTENDANCE LOGS
    // One entry is created per working day when the worker starts that day.
    // ════════════════════════════════════════════════════════════════════════
    dailyLogs: [{
      dayNumber: { type: Number, required: true },          // 1, 2, 3 ...
      date:      { type: Date,   required: true },           // calendar date for this day

      // Worker journey for this day
      journeyStatus: {
        type: String,
        enum: ['NOT_STARTED', 'JOURNEY_STARTED', 'ARRIVED'],
        default: 'NOT_STARTED'
      },
      journeyStartedAt: { type: Date, default: null },
      arrivedAt:        { type: Date, default: null },

      // Reach / Visit OTP for this day (fresh per day; previous day OTP cannot be reused)
      visitOtpCode:       { type: String, default: null },
      visitOtpHash:       { type: String, default: null, select: false },
      visitOtpVerifiedAt: { type: Date,   default: null },
      visitOtpAttempts:   { type: Number, default: 0 },
      visitOtpStatus: {
        type: String,
        enum: ['PENDING', 'VERIFIED', 'EXPIRED'],
        default: 'PENDING'
      },
      visitOtpExpiresAt: { type: Date, default: null },

      // Work status for this day
      workStatus: {
        type: String,
        enum: ['NOT_STARTED', 'IN_PROGRESS', 'COMPLETED'],
        default: 'NOT_STARTED'
      },
      workStartedAt: { type: Date, default: null },

      // Break tracking for this specific day
      breakStatus: {
        type: String,
        enum: ['NOT_ON_BREAK', 'ON_BREAK'],
        default: 'NOT_ON_BREAK'
      },
      breakStartedAt:       { type: Date,   default: null },
      breakDurationMinutes: { type: Number, default: 0 },
      lastBreakStartedBy:   { type: String, enum: ['worker', 'farmer', null], default: null },
      lastBreakResumedBy:   { type: String, enum: ['worker', 'farmer', 'system', null], default: null },

      // Completion OTP for this day (farmer gives to worker to confirm day done)
      completionOtpCode:       { type: String, default: null },
      completionOtpHash:       { type: String, default: null, select: false },
      completionOtpVerifiedAt: { type: Date,   default: null },
      completionOtpAttempts:   { type: Number, default: 0 },
      completionOtpExpiresAt:  { type: Date,   default: null },

      completedAt: { type: Date, default: null },

      // DAILY pay by time (set at Stop Work). grossAmount null = not priced: the day counts at the full day rate.
      workSubmittedAt: { type: Date,    default: null },
      workedMinutes:   { type: Number,  default: null },
      bookedMinutes:   { type: Number,  default: null },
      grossAmount:     { type: Number,  default: null },
      payFullTime:     { type: Boolean, default: false },
      payFullTimeAt:   { type: Date,    default: null }
    }],

    // Admin rules frozen when the job is created. null = created before the rule existed: DAILY stays a fixed day rate,
    // and "pay full" stays allowed.
    dailyPayMode:   { type: String, enum: ['time', 'fixed', null], default: null },
    fullPayAllowed: { type: Boolean, default: null },
    // null = job from before Resume existed: not offered
    resumeRules: {
      type: new mongoose.Schema({ enabled: Boolean, windowMinutes: Number, expiryMinutes: Number, maxPerJob: Number }, { _id: false }),
      default: null
    },
    resumeRequests: [{
      dayNumber:   { type: Number, default: null },
      by:          { type: String, enum: ['farmer', 'worker'] },
      byId:        { type: mongoose.Schema.Types.ObjectId },
      at:          { type: Date },
      stoppedAt:   { type: Date },
      expiresAt:   { type: Date },
      status:      { type: String, enum: ['pending', 'accepted', 'declined'], default: 'pending' },
      respondedAt: { type: Date, default: null }
    }],

    // DAILY lifecycle counters
    workedDays:      { type: Number, default: 0 },    // actual completed days
    bookedDays:      { type: Number, default: null },  // original days booked
    currentDayIndex: { type: Number, default: 1 },    // which day is currently active (1-based)

    // DAILY decrease (farmer removes this worker before all days are done)
    isDecreased:    { type: Boolean, default: false },
    decreasedAt:    { type: Date,    default: null },
    decreaseReason: { type: String,  default: null },

    // Extension references
    extensionIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'IndWorkerExtension' }],

    // Number of times the farmer re-issued a visit OTP (capped, see otpUtil.OTP_MAX_REGENERATIONS)
    visitOtpRegenerations: { type: Number, default: 0 },

    // extensions already applied to this assignment (makes applying them idempotent)
    appliedExtensionIds: [{ type: mongoose.Schema.Types.ObjectId }],
    // DAILY: the last booked day is done but an extension for more days is still being decided (workers answering / farmer paying).
    // The assignment waits here instead of settling; it continues if the extension is paid, and settles if it is not.
    awaitingExtension: { type: Boolean, default: false },

    // Settlement claim (atomic PENDING/FAILED -> PROCESSING) so a crashed run can be detected/retried
    settlementClaimedAt: { type: Date, default: null },

    // Late-arrival penalty actually applied (previously written but dropped by strict mode)
    latePenalty: {
      applied:     { type: Boolean, default: false },
      amount:      { type: Number, default: 0 },
      minutesLate: { type: Number, default: 0 },
      ruleType:    { type: String, default: null },
      appliedAt:   { type: Date, default: null }
    },

    cancelledBy: { type: String, default: null },

    // Audit trail of lifecycle events (who/what/when) — append-only
    auditLog: [{
      at:     { type: Date, default: Date.now },
      actor:  { type: String },          // 'farmer' | 'worker' | 'system' | 'admin'
      actorId:{ type: mongoose.Schema.Types.ObjectId, default: null },
      event:  { type: String },
      meta:   { type: mongoose.Schema.Types.Mixed, default: null }
    }]
  },
  {
    timestamps: true
  }
);

// Freeze the admin's worker-job rules on a new job. Workers added to a booking later take the booking's own rules.
indWorkerAssignmentSchema.pre('validate', async function freezeJobRules() {
  if (!this.isNew || this.fullPayAllowed !== null) return;
  const sibling = await this.constructor.findOne({ parentRequestId: this.parentRequestId, fullPayAllowed: { $ne: null } })
    .select('dailyPayMode fullPayAllowed workDurationHours resumeRules').lean();
  const s = sibling ? null : await require('./Settings').findOne({ type: 'global' })
    .select('workerDailyPayByTime workerDailyFullDayHours workerPayFullEnabled workerResumeHourlyEnabled workerResumeDailyEnabled workerResumeWindowMinutes workerResumeExpiryMinutes workerResumeMaxPerJob').lean();
  this.fullPayAllowed = sibling ? sibling.fullPayAllowed : s?.workerPayFullEnabled !== false;
  this.resumeRules = sibling ? sibling.resumeRules : {
    enabled: this.bookingType === 'DAILY' ? s?.workerResumeDailyEnabled !== false : s?.workerResumeHourlyEnabled !== false,
    windowMinutes: s?.workerResumeWindowMinutes || 120,
    expiryMinutes: s?.workerResumeExpiryMinutes || 10,
    maxPerJob: s?.workerResumeMaxPerJob || 3
  };
  if (this.bookingType !== 'DAILY') return;
  this.dailyPayMode = sibling ? sibling.dailyPayMode : (s?.workerDailyPayByTime === false ? 'fixed' : 'time');
  this.workDurationHours = sibling ? sibling.workDurationHours : (Number(s?.workerDailyFullDayHours) || 8);
});

// ── Default-deny serialization of secrets ───────────────────────────────────
// Plaintext OTPs are kept only so the FARMER can be shown the code. They (and their hashes) must never
// leave through a generic res.json(assignment); code that deliberately needs them reads the fields
// explicitly or serializes with `toJSON({ includeOtp: true })`.
const OTP_SECRET_FIELDS = ['visitOtpCode', 'visitOtpHash', 'completionOtpCode', 'completionOtpHash'];
const stripOtpSecrets = (_doc, ret, options) => {
  if (options && options.includeOtp) return ret;
  OTP_SECRET_FIELDS.forEach(k => { delete ret[k]; });
  if (Array.isArray(ret.dailyLogs)) {
    ret.dailyLogs.forEach(l => { if (l) OTP_SECRET_FIELDS.forEach(k => { delete l[k]; }); });
  }
  return ret;
};
indWorkerAssignmentSchema.set('toJSON', { transform: stripOtpSecrets });
indWorkerAssignmentSchema.set('toObject', { transform: stripOtpSecrets });

// Indexes
indWorkerAssignmentSchema.index({ parentRequestId: 1, assignmentStatus: 1 });
indWorkerAssignmentSchema.index({ workerId: 1, assignmentStatus: 1 });
indWorkerAssignmentSchema.index({ farmerId: 1, assignmentStatus: 1 });
indWorkerAssignmentSchema.index({ parentRequestId: 1, workerId: 1, assignmentStatus: 1 });
indWorkerAssignmentSchema.index({ settlementStatus: 1, workCompletedAt: 1 });
indWorkerAssignmentSchema.index({ lastLocationAt: 1, assignmentStatus: 1 });
indWorkerAssignmentSchema.index({ bookingType: 1, assignmentStatus: 1 });  // DAILY queries
indWorkerAssignmentSchema.index({ workerId: 1, bookingType: 1, assignmentStatus: 1 });  // DAILY conflict

indWorkerAssignmentSchema.statics.OTP_TTL_MINUTES = OTP_TTL_MINUTES;
indWorkerAssignmentSchema.statics.OTP_MAX_ATTEMPTS = 5;

module.exports = mongoose.model('IndWorkerAssignment', indWorkerAssignmentSchema);