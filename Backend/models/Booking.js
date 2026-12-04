const mongoose = require('mongoose');
const { BOOKING_STATUS, PAYMENT_STATUS } = require('../utils/constants');

/**
 * Booking Model
 * Represents service bookings made by users
 * Organized by logical sections for better maintainability
 */
const bookingSchema = new mongoose.Schema({
  // ==========================================
  // 1. IDENTIFIERS
  // ==========================================
  bookingNumber: {
    type: String,
    unique: true,
    required: true
  },
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: [true, 'User is required']
  },
  vendorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Vendor',
    required: false
  },
  equipmentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'VendorEquipment',
    default: null,
    index: true
  },
  // Pieces rented, for equipment in a by-the-piece category. Empty = a single machine (the booking is priced and blocked as before).
  unitsBooked: { type: Number, default: null, min: 1 },
  workerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Worker',
    default: null
  },
  workerRequestId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'WorkerBookingRequest',
    default: null
  },
  agreedRate: { type: Number, default: null },
  rateUnit: { type: String, default: null },
  notifiedVendors: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Vendor'
  }],
  notifiedWorkers: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Worker'
  }],

  // ==========================================
  // WAVE-BASED ALERTING
  // ==========================================
  potentialVendors: [{
    vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
    distance: { type: Number } // in km
  }],
  potentialWorkers: [{
    workerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Worker' },
    distance: { type: Number } // in km
  }],
  currentWave: {
    type: Number,
    default: 1
  },
  waveStartedAt: {
    type: Date,
    default: null
  },

  // ==========================================
  // 2. SERVICE INFORMATION
  // ==========================================
  serviceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Service',
    required: function() { return !this.workerId; },
    index: true
  },
  categoryId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Category',
    required: false,
    index: true
  },
  // Snapshot of the category's admin-set mode at booking time (later admin edits don't change it)
  fulfillmentMode: {
    type: String,
    enum: ['service', 'rental'],
    default: 'service',
    index: true
  },

  serviceName: {
    type: String,
    required: function() { return !this.workerId; }
  },
  serviceCategory: {
    type: String,
    required: function() { return !this.workerId; }
  },
  // Visual Identity (For easier UI access)
  categoryIcon: { type: String, default: null }, // URL to category icon
  brandName: { type: String, default: null },    // e.g. "LG", "Samsung"
  brandIcon: { type: String, default: null },    // URL to brand logo
  description: {
    type: String,
    trim: true
  },
  serviceImages: [{
    type: String
  }],
  // Booked Items (Brand > Card snapshot)
  bookedItems: [{
    brandName: { type: String, default: '' },
    brandIcon: { type: String, default: null },
    serviceName: { type: String, default: '' },
    card: {
      title: { type: String },
      subtitle: { type: String },
      price: { type: Number, default: 0 },
      originalPrice: { type: Number },
      duration: { type: String },
      description: { type: String },
      imageUrl: { type: String },
      features: [{ type: String }]
    },
    quantity: { type: Number, default: 1 }
  }],

  // ==========================================
  // MACHINERY: SPECIFIC ATTACHMENTS (Implements)
  // ==========================================
  selectedImplements: [{
    subCategoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Category'
    },
    title: String,
    pricing: {
      hourly:     { price: Number, isEnabled: Boolean },
      land_based: { price: Number, isEnabled: Boolean },
      daily:      { price: Number, isEnabled: Boolean }
    }
  }],

  // ==========================================
  // 3. PRICING & BILLING
  // ==========================================
  minRate: {
    type: Number,
    default: null
  },
  maxRate: {
    type: Number,
    default: null
  },
  basePrice: {
    type: Number,
    required: false,
    default: null
  },
  discount: {
    type: Number,
    default: 0,
    min: 0
  },
  couponCode: {
    type: String,
    default: null,
    trim: true,
    uppercase: true
  },
  couponId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Coupon',
    default: null
  },
  // Who pays for `discount`: 'platform' (coupon / plan) or 'vendor' (the vendor's own offer). Never both (no stacking).
  discountFundedBy: { type: String, enum: ['platform', 'vendor', null], default: null },
  // The vendor offer applied, frozen at booking: the final bill re-prices a % offer on the actual service price
  vendorOffer: {
    offerId: { type: mongoose.Schema.Types.ObjectId, ref: 'VendorOffer', default: null },
    title: { type: String, default: null },
    vendorName: { type: String, default: null }, // shown to the farmer: "Offer by <vendorName>"
    discountType: { type: String, default: null },
    discountValue: { type: Number, default: null },
    maxDiscountAmount: { type: Number, default: null },
    minOrderAmount: { type: Number, default: null },
    maxPercent: { type: Number, default: null } // admin's cap at booking time
  },
  tax: {
    type: Number,
    default: 0,
    min: 0
  },
  gstPercentage: {
    type: Number,
    default: null
  },
  // Platform fee the farmer pays on top of a machinery booking (Settings > Machinery Platform Fee).
  // Part of finalAmount; all of it is platform revenue (no GST, no vendor share). The rate is frozen at booking time.
  platformFee: { type: Number, default: 0, min: 0 },
  platformFeePercentage: { type: Number, default: null },
  visitingCharges: {
    type: Number,
    default: 0,
    min: 0
  },
  // Travel charge the farmer pays the vendor for bringing the machine to the farm (admin: Settings > Travel Charges).
  // Part of finalAmount. Goes to the vendor in full: outside GST, commission and the platform's revenue.
  travelCharge: { type: Number, default: 0, min: 0 },
  travelDistanceKm: { type: Number, default: null },
  travelBreakdown: {
    _id: false,
    outboundAmount: { type: Number, default: 0 },
    returnAmount:   { type: Number, default: 0 },
    method:         { type: String, default: null },
    capped:         { type: Boolean, default: false }
  },
  penalty: {
    type: Number,
    default: 0,
    min: 0
  },
  // Extra Charges (Added by Vendor)
  /* Deprecated: Use VendorBill for detailed charges
  extraCharges: [{
    name: { type: String, required: true },
    quantity: { type: Number, default: 1 },
    price: { type: Number, required: true },
    total: { type: Number, required: true }
  }],
  extraChargesTotal: {
    type: Number,
    default: 0
  },
  */
  // Booking Extensions
  extensionRequests: [{
    requestedHours: { type: Number, required: true },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    chargeAmount: { type: Number, required: true },
    reason: { type: String, default: null },
    createdAt: { type: Date, default: Date.now },
    respondedAt: { type: Date, default: null }
  }],
  extensionChargesTotal: {
    type: Number,
    default: 0
  },
  // Total Value of the Booking (set after bill generation)
  finalAmount: {
    type: Number,
    required: false,
    default: null
  },
  // Amount specifically payable by the user (might differ from finalAmount in plan cases)
  userPayableAmount: {
    type: Number,
    default: 0
  },
  // Reference to VendorBill (single source of truth for earnings/commission)
  vendorBillId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'VendorBill',
    default: null
  },

  // ==========================================
  // 4. PAYMENT INFORMATION
  // ==========================================
  paymentStatus: {
    type: String,
    enum: Object.values(PAYMENT_STATUS),
    default: PAYMENT_STATUS.PENDING,
    index: true
  },
  paymentMethod: {
    type: String, // 'wallet', 'razorpay', 'cash', 'card', 'plan_benefit'
    default: null
  },
  paymentId: {
    type: String,
    default: null
  },
  razorpayOrderId: {
    type: String,
    default: null,
    index: true
  },
  razorpayPaymentId: {
    type: String,
    default: null
  },
  // Cash Collection Details
  cashCollected: {
    type: Boolean,
    default: false
  },
  cashCollectedAt: {
    type: Date,
    default: null
  },
  cashCollectedBy: {
    type: String,
    enum: ['vendor', 'worker'],
    default: null
  },
  cashCollectorId: {
    type: mongoose.Schema.Types.ObjectId,
    refPath: 'cashCollectedBy',
    default: null
  },

  // ==========================================
  // 5. ADDRESS INFORMATION
  // ==========================================
  address: {
    type: { type: String, default: 'home' },
    addressLine1: { type: String, default: '' },
    addressLine2: { type: String, default: '' },
    city: { type: String, default: '' },
    state: { type: String, default: '' },
    pincode: { type: String, default: '' },
    landmark: { type: String, default: '' },
    lat: { type: Number, default: null },
    lng: { type: Number, default: null }
  },

  // Geographic Scope IDs (for admin district-scoped filtering)
  districtId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'District',
    default: null,
    index: true
  },
  subDistrictId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'SubDistrict',
    default: null,
    index: true
  },

  // ==========================================
  // 6. SCHEDULING
  // ==========================================
  scheduledDate: {
    type: Date,
    required: [true, 'Scheduled date is required'],
    index: true
  },
  scheduledTime: {
    type: String,
    default: null
  },
  timeSlot: {
    start: { type: String, default: '' },
    end: { type: String, default: '' },
    date: { type: String },
    time: { type: String }
  },
  rental_type: {
    type: String,
    enum: ['hourly', 'land_based', 'monthly', 'daily', 'distance_based'],
    default: null
  },
  endDate: {
    type: Date,
    default: null
  },
  estimatedDuration: {
    type: Number, // for hourly: number of hours
    default: null
  },
  durationMinutes: {
    type: Number,
    default: null
  },
  startReminderSent: {
    type: Boolean,
    default: false
  },
  endReminderSent: {
    type: Boolean,
    default: false
  },
  // Day-based rental: days the farmer added after booking (each one is another 24 hours; billing still follows the real time kept)
  rentalExtensions: [{
    _id: false,
    days: { type: Number, required: true },
    previousEndDate: { type: Date, default: null },
    addedAt: { type: Date, default: Date.now }
  }],
  // Rental kept past its booked time (and grace): the farmer and vendor were told extra time is now billed
  overdueNoticeSent: {
    type: Boolean,
    default: false
  },
  // Agriculture: Specific Fields
  cropType: {
    type: String,
    default: null
  },
  landSize: {
    type: String, // e.g. "5 Acres"
    default: null
  },
  chemicalUsed: {
    type: String,
    default: null
  },
  waterRequirement: {
    type: String, // e.g. "50 Liters"
    default: null
  },
  actualAreaSprayed: {
    type: Number, // In acres, for final billing if needed
    default: null
  },

  // ==========================================
  // 7. STATUS & TRACKING
  // ==========================================
  bookingType: {
    type: String,
    enum: ['instant', 'scheduled'],
    default: 'scheduled',
    index: true
  },
  status: {
    type: String,
    enum: Object.values(BOOKING_STATUS),
    default: BOOKING_STATUS.PENDING,
    index: true
  },
  workerResponse: {
    type: String,
    enum: ['PENDING', 'ACCEPTED', 'REJECTED'],
    default: 'PENDING'
  },
  rejectionReason: {
    type: String,
    default: null
  },
  // Timestamps
  acceptedAt: { type: Date, default: null },
  assignedAt: { type: Date, default: null },
  startedAt: { type: Date, default: null },
  journeyStartedAt: { type: Date, default: null },
  arrivedAt: { type: Date, default: null },
  visitedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },

  // ==========================================
  // 8. SECURITY & OTPs
  // ==========================================
  visitOtp: {
    type: String,
    select: false
  },
  paymentOtp: {
    type: String,
    select: false
  },
  customerConfirmationOTP: {
    type: String,
    default: null
  },
  customerConfirmed: {
    type: Boolean,
    default: false
  },
  driver_start_otp: {
    type: String,
    default: null
  },
  driver_end_otp: {
    type: String,
    default: null
  },
  resumeOtp: {
    type: String,
    default: null
  },

  // ==========================================
  // 9. WORK COMPLETION
  // ==========================================
  workPhotos: [{
    type: String
  }],
  start_kilometer_photo: {
    type: String,
    default: null
  },
  end_kilometer_photo: {
    type: String,
    default: null
  },
  visitLocation: {
    lat: Number,
    lng: Number,
    address: String,
    verifiedAt: Date
  },
  // Note: Detailed billing (items/parts) is now handled by VendorBill model
  // workDoneDetails and extraCharges are deprecated in favor of VendorBill

  // Bill / work evidence snapshots (previously written by controllers but dropped by strict mode)
  workDoneDetails: { type: mongoose.Schema.Types.Mixed, default: null },
  workUnits: { type: Number, default: null },
  work_evidence_photo: { type: String, default: null },
  workerAcceptedAt: { type: Date, default: null },
  qrPayment: { type: mongoose.Schema.Types.Mixed, default: null },

  // ==========================================
  // OTP BRUTE-FORCE PROTECTION
  // ==========================================
  otpAttempts: {
    visit: { type: Number, default: 0 },
    start: { type: Number, default: 0 },
    end: { type: Number, default: 0 },
    payment: { type: Number, default: 0 },
    resume: { type: Number, default: 0 }
  },
  otpLockedUntil: { type: Date, default: null },

  // ==========================================
  // PAYMENT RECONCILIATION
  // ==========================================
  // Amount already collected online/wallet before the final bill existed
  advancePaidAmount: { type: Number, default: 0, min: 0 },
  // Amount still owed after the final bill is generated (prepaid estimate < final bill)
  balanceDue: { type: Number, default: 0, min: 0 },
  refundedAmount: { type: Number, default: 0, min: 0 },
  // Every Razorpay order created for this booking (so late payments on older orders are still matched)
  razorpayOrderIds: [{ type: String }],
  razorpayOrderAmounts: { type: mongoose.Schema.Types.Mixed, default: {} }, // orderId → rupees
  // Online-pay bookings: the vendor is alerted only after the payment is verified
  requestHeldForPayment: { type: Boolean, default: false },
  paymentLockAt: { type: Date, default: null }, // short lock so one wallet payment runs at a time
  processedPaymentIds: [{ type: String }], // gateway payment ids already applied (idempotency)
  providerType: { type: String, enum: ['VENDOR', 'WORKER'], default: 'VENDOR' },

  // ==========================================
  // 10. CANCELLATION
  // ==========================================
  cancelledAt: { type: Date, default: null },
  cancellationReason: { type: String, default: null },
  cancelledBy: { type: String, default: null },

  // ==========================================
  // 11. REVIEW & RATING
  // ==========================================
  rating: { type: Number, default: null, min: 1, max: 5 },
  reviewScores: { type: mongoose.Schema.Types.Mixed, default: null },
  reviewTags: { type: [String], default: [] },
  review: { type: String, default: null },
  reviewImages: [{ type: String }],
  reviewedAt: { type: Date, default: null },

  // ==========================================
  // 12. SETTLEMENT (Worker/User)
  // ==========================================
  workerPaymentStatus: {
    type: String,
    enum: ['PENDING', 'PAID', 'SUCCESS'],
    default: 'PENDING'
  },
  isWorkerPaid: { type: Boolean, default: false },
  workerPaidAt: { type: Date, default: null },
  finalSettlementStatus: {
    type: String,
    enum: ['PENDING', 'DONE'],
    default: 'PENDING'
  },

  // ==========================================
  // 13. LIVE TRACKING (New - Agriculture Feature)
  // ==========================================
  liveLocation: {
    lat: { type: Number, default: null },
    lng: { type: Number, default: null },
    heading: { type: Number, default: 0 },
    updatedAt: { type: Date, default: null }
  },
  estimatedArrivalTime: { type: Date, default: null },
  distanceRemaining: { type: Number, default: null }, // in km

  // ==========================================
  // 14. NOTES
  // ==========================================
  vendorNotes: { type: String, default: null },
  workerNotes: { type: String, default: null },

  // ==========================================
  // DISTANCE TRIP (trolley): road distance driven between Start and Complete.
  // Pricing is snapshotted at booking time so later admin edits never change an open booking.
  // ==========================================
  distanceTrip: {
    status: { type: String, enum: ['NOT_STARTED', 'RUNNING', 'STOPPED'], default: 'NOT_STARTED' },
    pricing: {
      baseKm:     { type: Number, default: 0 },
      baseCharge: { type: Number, default: 0 },
      perKmRate:  { type: Number, default: 0 }
    },
    startedAt: { type: Date, default: null },
    stoppedAt: { type: Date, default: null },
    totalDistanceKm: { type: Number, default: 0 },
    fare: { type: Number, default: 0 },
    // Farmer's approximate distance at booking time. Informational only (vendor planning + end-of-trip summary), never billed.
    estimatedKm: { type: Number, default: null },
    estimatedFare: { type: Number, default: null },
    lastPoint: {
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
      ts:  { type: Number, default: null } // epoch ms of the last accepted GPS fix
    },
    pointsAccepted: { type: Number, default: 0 },
    method: { type: String, default: null }, // google_roads | osrm_match | osrm_route | google_route | straight_line
    seq: { type: Number, default: 0 }        // optimistic-concurrency counter for point batches
  },

  // Vendor reported that the farmer will not pay the final bill (opens an URGENT dispute)
  paymentDispute: {
    isActive: { type: Boolean, default: false },
    reason: { type: String, default: null },
    notes: { type: String, default: null },
    reportedAt: { type: Date, default: null },
    disputeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Dispute', default: null }
  },

  // Set when admin resolves a payment dispute against the farmer: what the farmer owes the platform
  paymentDefault: {
    amount: { type: Number, default: 0 },
    status: { type: String, enum: ['NONE', 'OPEN', 'PAID'], default: 'NONE' },
    createdAt: { type: Date, default: null },
    paidAt: { type: Date, default: null },
    paidVia: { type: String, default: null }, // wallet | admin_recorded
    disputeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Dispute', default: null }
  },

  // ==========================================
  // 15. LIVE AGRICULTURAL SERVICE TIMER (PLAY / PAUSE / BREAKDOWN)
  // ==========================================
  serviceTimer: {
    status: {
      type: String,
      enum: ['NOT_STARTED', 'RUNNING', 'PAUSED', 'COMPLETED', 'CANCELLED', 'STOPPED'],
      default: 'NOT_STARTED',
      index: true
    },
    ratePerMinute: { type: Number, default: 0 },
    adminBaseCharge: { type: Number, default: 0 },

    // Accumulated server-authoritative durations in seconds
    accumulatedActiveSeconds: { type: Number, default: 0 },
    accumulatedPausedSeconds: { type: Number, default: 0 },

    // Current open intervals
    currentSessionStartedAt: { type: Date, default: null },
    currentPauseStartedAt: { type: Date, default: null },

    // Most recent pause state
    lastPausedBy: {
      type: String,
      enum: ['farmer', 'vendor', 'worker', null],
      default: null
    },
    lastPauseReason: {
      type: String, // 'machine_issue', 'refueling', 'obstacle', 'break', 'other'
      default: null
    },
    lastPauseNotes: { type: String, default: null },
    resumeOtp: { type: String, default: null },
    stoppedAt: { type: Date, default: null },

    // Audit logs for all actions
    logs: [{
      action: {
        type: String,
        enum: ['START', 'PAUSE', 'RESUME', 'END', 'PARTIAL_END', 'OTP_UNAVAILABLE'],
        required: true
      },
      performedBy: {
        type: String,
        enum: ['farmer', 'vendor', 'worker', 'system'],
        required: true
      },
      performedById: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'serviceTimer.logs.performedByRole'
      },
      performedByRole: {
        type: String,
        enum: ['User', 'Vendor', 'Worker'],
        default: 'User'
      },
      reason: { type: String, default: null },
      notes: { type: String, default: null },
      timestamp: { type: Date, default: Date.now },
      activeSecondsSnapshot: { type: Number, default: 0 },
      pausedSecondsSnapshot: { type: Number, default: 0 }
    }],

    // Billing summary upon completion or partial end
    billingSummary: {
      totalActiveMinutes: { type: Number, default: 0 },
      totalPausedMinutes: { type: Number, default: 0 },
      adminBaseCharge: { type: Number, default: 0 },
      timeCharge: { type: Number, default: 0 },
      subtotal: { type: Number, default: 0 },
      discount: { type: Number, default: 0 },
      finalPayable: { type: Number, default: 0 },
      isPartialEnd: { type: Boolean, default: false },
      partialEndReason: { type: String, default: null },
      calculatedAt: { type: Date, default: null }
    }
  },

  // Vendor could not get the farmer's End OTP (farmer unreachable / refusing / left the field).
  // Billable time is frozen at reportedAt and a Dispute carries the evidence; the OTP path still works if the farmer returns.
  adminOverride: { type: Boolean, default: false },
  adminOverrideNote: { type: String, default: null },

  endOtpDispute: {
    isActive: { type: Boolean, default: false },
    reason: { type: String, enum: ['FARMER_NOT_ANSWERING', 'FARMER_DISPUTING_WORK', 'FARMER_LEFT_FIELD', null], default: null },
    notes: { type: String, default: null },
    reportedAt: { type: Date, default: null },
    disputeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Dispute', default: null }
  },

  // Rental Return Handover & Damage Reporting
  rentalHandover: {
    farmerConfirmedReturn: { type: Boolean, default: false },
    farmerConfirmedAt: { type: Date, default: null },
    vendorConfirmedReturn: { type: Boolean, default: false },
    vendorConfirmedAt: { type: Date, default: null },
    returnNotes: { type: String, default: null },
    returnStatus: {
      type: String,
      enum: ['pending_return', 'farmer_returned', 'vendor_received', 'returned', 'disputed'],
      default: 'pending_return'
    },
    depositRefundStatus: {
      type: String,
      enum: ['pending', 'released', 'forfeited', 'partial'],
      default: 'pending'
    }
  },

  damageReport: {
    reported: { type: Boolean, default: false },
    reportedBy: { type: mongoose.Schema.Types.ObjectId, refPath: 'damageReport.reporterRole', default: null },
    reporterRole: { type: String, enum: ['User', 'Vendor', 'Farmer'], default: null },
    description: { type: String, default: null },
    photos: [{ type: String }],
    estimatedCost: { type: Number, default: 0 },
    severity: { type: String, enum: ['minor', 'moderate', 'severe'], default: 'minor' },
    reportedAt: { type: Date, default: null },
    status: { type: String, enum: ['reported', 'under_review', 'resolved', 'rejected'], default: 'reported' }
  }

}, {
  timestamps: true
});

// Generate unique booking number (5-8 alphanumeric)
bookingSchema.pre('save', async function (next) {
  if (this.isNew && !this.bookingNumber) {
    // Math.random().toString(36).substring(2, 8) generates exactly 6 alphanumeric chars
    // .toUpperCase() converts it to a clean order ID format (e.g., 'K9R2X4')
    this.bookingNumber = Math.random().toString(36).substring(2, 8).toUpperCase();
  }
  next();
});

// Indexes
bookingSchema.index({ createdAt: -1 });
bookingSchema.index({ status: 1, createdAt: -1 });
bookingSchema.index({ userId: 1, createdAt: -1 });
bookingSchema.index({ userId: 1, status: 1, createdAt: -1 });
bookingSchema.index({ vendorId: 1, status: 1, createdAt: -1 });
bookingSchema.index({ workerId: 1, status: 1, createdAt: -1 });
bookingSchema.index({ scheduledDate: 1, status: 1 });
bookingSchema.index({ paymentStatus: 1, status: 1 });
bookingSchema.index({ districtId: 1, createdAt: -1 });
bookingSchema.index({ subDistrictId: 1, createdAt: -1 });

// ── Vendor offer uses: a booking that is cancelled or deleted gives its offer use back (whatever path did it) ──
const releaseOfferOf = (doc) => {
  if (doc && doc.discountFundedBy === 'vendor' && doc.vendorOffer && doc.vendorOffer.offerId) {
    require('../services/vendorOfferService').releaseForBooking(doc);
  }
};
bookingSchema.post('save', function (doc) {
  if (doc.status === 'cancelled') releaseOfferOf(doc);
});
bookingSchema.post('findOneAndDelete', function (doc) { releaseOfferOf(doc); });
bookingSchema.post(['updateOne', 'findOneAndUpdate', 'updateMany'], async function () {
  try {
    const upd = this.getUpdate() || {};
    const status = (upd.$set && upd.$set.status) || upd.status;
    if (status !== 'cancelled') return;
    const filter = { ...this.getFilter() };
    delete filter.status; // the filter usually guarded the old status
    const docs = await this.model.find({ ...filter, status: 'cancelled', discountFundedBy: 'vendor', 'vendorOffer.offerId': { $ne: null } })
      .select('_id discountFundedBy vendorOffer').lean();
    docs.forEach(releaseOfferOf);
  } catch (err) {
    console.warn('[Booking] offer release after cancel failed:', err.message);
  }
});

module.exports = mongoose.model('Booking', bookingSchema);

