const mongoose = require('mongoose');

const travelRuleSchema = new mongoose.Schema({
  enabled:       { type: Boolean, default: false },
  freeKm:        { type: Number, default: 3, min: 0 },
  outboundPerKm: { type: Number, default: 2, min: 0 },
  returnEnabled: { type: Boolean, default: false },
  returnFreeKm:  { type: Number, default: 3, min: 0 },
  returnPerKm:   { type: Number, default: 1, min: 0 },
  maxCharge:     { type: Number, default: 0, min: 0 }
}, { _id: false });

const settingsSchema = new mongoose.Schema({
  type: {
    type: String,
    default: 'global',
    unique: true
  },
  visitedCharges: {
    type: Number,
    default: 0,
    min: 0
  },
  serviceGstPercentage: {
    type: Number,
    default: 18,
    min: 0,
    max: 100
  },
  partsGstPercentage: {
    type: Number,
    default: 18,
    min: 0,
    max: 100
  },
  servicePayoutPercentage: {
    type: Number,
    default: 90, // Vendor gets 90% of service base price
    min: 0,
    max: 100
  },
  partsPayoutPercentage: {
    type: Number,
    default: 100, // Vendor gets 100% of parts base price
    min: 0,
    max: 100
  },
  // ==========================================
  // AGRICULTURE / MACHINE RENTING SPECIFIC
  // ==========================================
  rentalGstPercentage: {
    type: Number,
    default: 5, // Agriculture GST is 5% (NOT 18% like normal services)
    min: 0,
    max: 100
  },
  rentalPayoutPercentage: {
    type: Number,
    default: 90, // Equipment Owner keeps 90% of rental charges
    min: 0,
    max: 100
  },
  tdsPercentage: {
    type: Number,
    default: 1, // 1% default TDS u/s 194-O
    min: 0,
    max: 100
  },
  platformFeePercentage: {
    type: Number,
    default: 1, // 1% default platform fee
    min: 0,
    max: 100
  },
  machineryPlatformFeePercentage: {
    type: Number,
    default: 0, // % platform fee the farmer pays on top of a machinery booking's service base (0 = no fee)
    min: 0,
    max: 100
  },
  // Most registration-fee cash (Rs) a field admin may hold before handing it over online. 0 = no limit. A per-admin value overrides it.
  fieldCashHoldLimit: {
    type: Number,
    default: 0,
    min: 0
  },
  // Highest discount a vendor's own offer may give, as % of the service price (applies to flat ₹ offers too)
  maxVendorOfferPercentage: {
    type: Number,
    default: 50,
    min: 1,
    max: 100
  },
  workerPlatformChargePercentage: {
    type: Number,
    default: 1, // 1% default platform fee for worker booking
    min: 0,
    max: 100
  },
  landLeaseCommissionPercentage: {
    type: Number,
    default: 2, // % platform commission on land lease rent / crop-share payments
    min: 0,
    max: 100
  },
  // Land lease agreement: both parties must sign before an accepted offer becomes a lease
  landLeaseRequireAgreement: {
    type: Boolean,
    default: true
  },
  // Farmer sign-up approval: off = every new farmer waits for an admin to approve; on = new farmers are approved on registration
  farmerAutoApproval: {
    type: Boolean,
    default: false
  },
  // Vendor sign-up approval: on = new vendors are approved on registration; off = wait for admin approval
  vendorAutoApproval: {
    type: Boolean,
    default: true
  },
  // Worker sign-up approval: on = new workers are approved on registration; off = wait for admin approval
  workerAutoApproval: {
    type: Boolean,
    default: true
  },
  // The admin can switch a lease type off: it is no longer offered for new listings, offers or leases (existing leases carry on)
  landLeaseFixedRentEnabled: {
    type: Boolean,
    default: true
  },
  landLeaseCropShareEnabled: {
    type: Boolean,
    default: true
  },
  landLeaseAgreementValidDays: { // an unsigned agreement lapses after this many days and the land opens again
    type: Number,
    default: 7,
    min: 1,
    max: 60
  },
  workerCommissionPercentage: {
    type: Number,
    default: 10, // 10% default admin commission on worker earnings
    min: 0,
    max: 100
  },
  vendorCashLimit: {
    type: Number,
    default: 10000,
    min: 0
  },
  minWithdrawalAmountPaise: {
    type: Number,
    default: 30000, // ₹300 = 30000 paise
    min: 100 // minimum 100 paise = ₹1
  },
  cancellationPenalty: {
    type: Number,
    default: 49,
    min: 0
  },
  // Per-booking vendor commission deduction
  bookingCommissionPercentage: {
    type: Number,
    default: 10, // 10% commission deducted from vendor per booking
    min: 0,
    max: 100
  },
  // Razorpay Settings
  razorpayKeyId: {
    type: String,
    default: null
  },
  razorpayKeySecret: {
    type: String,
    default: null
  },
  razorpayWebhookSecret: {
    type: String,
    default: null
  },
  // Admin Company UPI Settings for QR Payments
  adminUpiId: {
    type: String,
    default: 'agroyilt@icici'
  },
  adminUpiMerchantName: {
    type: String,
    default: 'AgroYilt Technologies'
  },
  // Cloudinary Settings
  cloudinaryCloudName: {
    type: String,
    default: null
  },
  cloudinaryApiKey: {
    type: String,
    default: null
  },
  cloudinaryApiSecret: {
    type: String,
    default: null
  },
  // Future extensible fields
  currency: {
    type: String,
    default: 'INR'
  },

  // Billing & Invoice Configuration
  companyName: {
    type: String,
    default: 'AgroYilt'
  },
  companyGSTIN: {
    type: String,
    default: ''
  },
  companyPAN: {
    type: String,
    default: ''
  },
  companyAddress: {
    type: String,
    default: ''
  },
  companyCity: {
    type: String,
    default: ''
  },
  companyState: {
    type: String,
    default: ''
  },
  companyPincode: {
    type: String,
    default: ''
  },
  companyPhone: {
    type: String,
    default: ''
  },
  companyEmail: {
    type: String,
    default: ''
  },

  // Invoice Settings
  invoicePrefix: {
    type: String,
    default: 'INV'
  },
  sacCode: {
    type: String,
    default: '998599'  // Event services SAC code
  },
  currentInvoiceNumber: {
    type: Number,
    default: 0
  },

  // Support Settings
  supportEmail: {
    type: String,
    default: ''
  },
  supportPhone: {
    type: String,
    default: ''
  },
  supportWhatsapp: {
    type: String,
    default: ''
  },

  // Branding & App Identity
  appName: {
    type: String,
    default: 'AgroYilt'
  },
  appTagline: {
    type: String,
    default: 'Smart Agriculture Equipment Booking'
  },
  appLogo: {
    type: String,
    default: '/AgroyiltLogo.png'
  },
  appFavicon: {
    type: String,
    default: '/AgroyiltLogo.png'
  },

  // ==========================================
  // WORKER HIRING ROUTING RULES
  // ==========================================
  // LEGACY, no longer used: 2+ workers always go to eligible Team Leaders first (no admin switch any more).
  workerRoutingMode: {
    type: String,
    enum: ['dynamic', 'threshold'],
    default: 'dynamic'
  },
  // Minutes eligible Team Leaders have before an unfilled request falls back to independent workers.
  teamLeaderPriorityMinutes: {
    type: Number,
    default: 5,
    min: 1,
    max: 30
  },
  // Wave 1 radius (in km) for closest Team Leaders before expanding to outer Team Leaders.
  teamLeaderWave1RadiusKm: {
    type: Number,
    default: 5,
    min: 1,
    max: 500
  },
  // Seconds to wait for Wave 1 Team Leaders before expanding to outer Team Leaders (0 = send to all at once).
  teamLeaderWaveDelaySeconds: {
    type: Number,
    default: 60,
    min: 0,
    max: 600
  },
  // LEGACY, no longer used (see workerRoutingMode above).
  maxIndependentWorkerRequest: {
    type: Number,
    default: 5,
    min: 1
  },
  // Radius (in km) within which to search for nearby workers / team leaders.
  workerSearchRadiusKm: {
    type: Number,
    default: 15,
    min: 1
  },
  // Duration (in seconds) the worker alert modal is shown before auto-dismissing.
  // Admin can increase this for rural areas with slow connectivity.
  workerAlertTimeoutSeconds: {
    type: Number,
    default: 60,
    min: 10,
    max: 300
  },

  // ==========================================
  // WORKER EXTENSION SETTINGS
  // ==========================================
  // Minutes workers have to accept/reject an extension request.
  // Workers who do not respond before expiry get status = EXPIRED (NOT REJECTED).
  extensionExpiryMinutes: {
    type: Number,
    default: 30,
    min: 1
  },
  // How long a farmer's worker request waits for a worker to accept. If nobody accepts in this time the request expires
  // (the farmer is told, nothing was charged). Once a worker accepts, the farmer gets the usual longer time to choose and pay.
  workerRequestAcceptMinutes: {
    type: Number,
    default: 30,
    min: 5,
    max: 1440
  },
  // When an open worker request stops searching and is closed as "no workers available": this many minutes before
  // the job starts, so the farmer still has time to arrange someone else. Never shorter than workerRequestAcceptMinutes.
  workerSearchCloseMinutesBeforeJob: {
    type: Number,
    default: 180,
    min: 15,
    max: 2880
  },
  // Optional cap on how long a request searches at all (hours, 0 = no cap): a job far ahead is closed after this and
  // the farmer can post again nearer the date. Never shorter than workerRequestAcceptMinutes.
  workerMaxSearchHours: {
    type: Number,
    default: 0,
    min: 0,
    max: 168
  },

  // ==========================================
  // WORKER PENALTY SETTINGS (HOURLY ONLY)
  // ==========================================
  workerPenaltyEnabled: { type: Boolean, default: false },
  workerPenaltyType: {
    type: String,
    enum: ['fixed', 'per_minute', 'percentage'],
    default: 'fixed'
  },
  workerPenaltyAmount:      { type: Number, default: 50,  min: 0 }, // flat ₹ penalty
  workerPenaltyPerMinute:   { type: Number, default: 5,   min: 0 }, // ₹ per minute late
  workerPenaltyFreeMinutes: { type: Number, default: 10,  min: 0 }, // grace period
  workerPenaltyMaxAmount:   { type: Number, default: 500, min: 0 }, // cap
  workerPenaltyPercentage:  { type: Number, default: 5,   min: 0, max: 100 }, // % of earning
  maxWorkerDues:            { type: Number, default: 500, min: 0 }, // outstanding dues threshold
  // When a worker may act before the booked start (server time): Start Journey / Start OTP
  workerJourneyWindowMinutes: { type: Number, default: 120, min: 0 },
  workerEarlyStartMinutes:    { type: Number, default: 30,  min: 0 },
  workerCashPaymentEnabled: { type: Boolean, default: true },
  // Worker jobs: frozen on each booking's assignments when they are created
  workerDailyPayByTime:     { type: Boolean, default: true },            // DAILY: pay for the time worked (off = fixed day rate)
  workerDailyFullDayHours:  { type: Number, default: 8, min: 1, max: 14 },
  workerPayFullEnabled:     { type: Boolean, default: true },            // farmer may "pay the full booked time"
  workerReviewFarmerEnabled: { type: Boolean, default: true },               // workers may rate the farmer
  workerDisputeReplyHours:  { type: Number, default: 48, min: 1, max: 168 }, // farmer's time to answer a worker's report
  // Resume after Stop Work (services/workerResumeService.js)
  workerResumeHourlyEnabled: { type: Boolean, default: true },
  workerResumeDailyEnabled:  { type: Boolean, default: true },
  workerResumeWindowMinutes: { type: Number, default: 120, min: 5, max: 720 },
  workerResumeExpiryMinutes: { type: Number, default: 10, min: 1, max: 60 },
  workerResumeMaxPerJob:     { type: Number, default: 3, min: 1, max: 20 },   // DAILY: per day
  // Support: how many open tickets one agent may hold at a time (super admin is exempt)
  supportMaxOpenClaims:     { type: Number, default: 5, min: 1, max: 50 },

  // ==========================================
  // TRAVEL CHARGE (farmer pays the vendor / worker for coming to the farm)
  // Distance = road km between the farmer's booking location and the vendor / worker's location.
  //   outbound = (km - freeKm) x outboundPerKm
  //   return   = (km - returnFreeKm) x returnPerKm   (only when returnEnabled)
  // maxCharge caps the total (0 = no cap). Off until an admin turns it on.
  // ==========================================
  travelCharge: {
    worker: { type: travelRuleSchema, default: () => ({}) },
    vendor: { type: travelRuleSchema, default: () => ({}) }
  },

  // ==========================================
  // PAYMENT METHODS: global default (area rules in PaymentMethodRule can only restrict these)
  // Worker cash keeps using `workerCashPaymentEnabled` above.
  // ==========================================
  // Farmers may pay bookings from the in-app wallet (needs online payment to be allowed in the area too)
  farmerWalletPaymentEnabled: { type: Boolean, default: true },
  // Vendors / workers may collect a booking payment by UPI QR (registration-fee QRs are not affected)
  bookingQrPaymentEnabled: { type: Boolean, default: true },
  paymentMethods: {
    worker:    { online: { type: Boolean, default: true } },
    machinery: { cash: { type: Boolean, default: true }, online: { type: Boolean, default: true } }
  }
}, { timestamps: true });

module.exports = mongoose.model('Settings', settingsSchema);

