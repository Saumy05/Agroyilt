const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

/**
 * Granular permission keys for Admin access control.
 * Each key maps to a specific resource+action pair.
 */
const PERMISSION_KEYS = [
  // Dashboard
  'dashboard.view',
  // Users
  'users.view', 'users.create', 'users.edit', 'users.block', 'users.delete',
  // Vendors
  'vendors.view', 'vendors.create', 'vendors.edit', 'vendors.approve', 'vendors.block', 'vendors.delete',
  // Workers
  'workers.view', 'workers.create', 'workers.edit', 'workers.approve', 'workers.block', 'workers.delete',
  // Bookings
  'bookings.view', 'bookings.edit', 'bookings.cancel',
  // Machinery Approvals
  'machinery.approvals.view', 'machinery.approvals.manage',
  // Machinery Management
  'machinery.view', 'machinery.edit', 'machinery.delete',
  // Agri Marketplace
  'marketplace.view', 'marketplace.orders', 'marketplace.stores',
  // Referrals
  'referrals.view', 'referrals.manage',
  // Settlements & Payments
  'settlements.view', 'settlements.process', 'payments.view', 'payouts.view', 'payouts.approve',
  // Reports
  'reports.view', 'reports.export',
  // Content & Catalog
  'services.view', 'services.edit', 'categories.view', 'categories.edit',
  'brands.view', 'brands.edit', 'products.view', 'products.edit',
  // Disputes
  'disputes.view', 'disputes.manage',
  // Plans
  'plans.view', 'plans.edit',
  // Website
  'website.view', 'website.edit',
  // Reviews & Support
  'reviews.view', 'reviews.moderate', 'support.view', 'support.reply',
  // Soil Testing
  'soiltest.view', 'soiltest.edit',
  // Offers: coupons and vendor offers
  'offers.view', 'offers.manage',
  // Registration fee: may take it in CASH while adding a farmer / worker / vendor. Without it the person can only
  // pay by the Razorpay QR (money goes straight to the company, nothing to hand over later).
  'fees.collectCash',
  // Settings (Super Admin only - kept here for schema completeness)
  'settings.view', 'settings.edit',
];

const permissionsSchema = {};
PERMISSION_KEYS.forEach(key => {
  permissionsSchema[key] = { type: Boolean, default: false };
});

// Sensitive personal details: not loaded unless a query asks with select('+kyc')
const kycSchema = new mongoose.Schema({
  address: { type: String, default: '' },
  idProofType: { type: String, enum: ['', 'aadhaar', 'pan'], default: '' },
  idLast4: { type: String, default: '' }, // only the last 4 characters of the ID number are ever kept
  idProofFile: { publicId: { type: String, default: '' }, format: { type: String, default: '' } }, // front side
  idProofBackFile: { publicId: { type: String, default: '' }, format: { type: String, default: '' } }, // optional
  emergencyName: { type: String, default: '' },
  emergencyPhone: { type: String, default: '' },
  joiningDate: { type: Date, default: null }
}, { _id: false });

const adminSchema = new mongoose.Schema({
  phone: { type: String, trim: true, default: '' },
  kyc: { type: kycSchema, select: false },
  name: {
    type: String,
    required: [true, 'Please provide a name'],
    trim: true
  },
  email: {
    type: String,
    required: [true, 'Please provide an email'],
    unique: true,
    trim: true,
    lowercase: true
  },
  password: {
    type: String,
    required: [true, 'Please provide a password'],
    select: false
  },
  role: {
    type: String,
    enum: ['super_admin', 'admin'],
    default: 'admin'
  },

  // Which saved role (AdminRole) this admin was set up from. Permissions are copied from it; they may differ later.
  roleId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'AdminRole',
    default: null
  },

  // ── Geographic Scope ──────────────────────────────────────────────────────
  scopeType: {
    type: String,
    enum: [
      'GLOBAL_INDIA',  // Entire India — new authoritative global scope
      'STATE',         // Scoped to one Indian state — new scope
      'DISTRICT',      // Scoped to one district within a state
      'SUB_DISTRICT',  // Scoped to one sub-district within a district
      // ── Legacy values kept for backward compatibility ──
      'GLOBAL',        // @deprecated — use GLOBAL_INDIA instead
      'CITY',          // @deprecated — city-level scope (migration in progress)
    ],
    default: 'GLOBAL_INDIA'
  },

  // ── NEW: State-level scope fields ─────────────────────────────────────────
  stateId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'State',
    default: null
  },
  stateName: {
    type: String,
    default: ''
  },

  // ── District scope ────────────────────────────────────────────────────────
  districtId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'District',
    default: null
  },
  districtName: {
    type: String,
    default: ''
  },
  subDistrictId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'SubDistrict',
    default: null
  },
  subDistrictName: {
    type: String,
    default: ''
  },

  // ── LEGACY: City scope (kept for backward compat — do not use for new logic) ──
  cityId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'City',
    default: null
  },
  cityName: {
    type: String,
    default: ''
  },

  // ── Granular Permissions (ignored for super_admin, they have all) ─────────
  permissions: {
    type: Object,
    default: {}
  },

  // ── Traceability ──────────────────────────────────────────────────────────
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Admin',
    default: null   // null = seeded / self-created (first super admin)
  },

  // ── Profile ───────────────────────────────────────────────────────────────
  profilePhoto: {
    type: String,
    default: null
  },
  isActive: {
    type: Boolean,
    default: true
  },
  lastLogin: {
    type: Date
  },

  // Most registration-fee cash (Rs) this admin may hold before handing it over online.
  // null = use the global default (Settings.fieldCashHoldLimit); 0 = no limit for this admin.
  cashHoldLimit: {
    type: Number,
    default: null,
    min: 0
  },

  // ── Salary & Incentive Configuration (Super Admin Managed) ────────────────
  salary: {
    baseSalary: {
      type: Number,
      default: 0
    },
    payFrequency: {
      type: String,
      enum: ['monthly', 'weekly', 'biweekly'],
      default: 'monthly'
    },
    status: {
      type: String,
      enum: ['ACTIVE', 'INACTIVE'],
      default: 'ACTIVE'
    },
    effectiveFrom: {
      type: Date,
      default: Date.now
    },
    effectiveTo: {
      type: Date,
      default: null
    },
    farmerIncentive: {
      type: Number,
      default: 0
    },
    vendorIncentive: {
      type: Number,
      default: 0
    },
    workerIncentive: {
      type: Number,
      default: 0
    },
    minRegistrationsForIncentive: {
      type: Number,
      default: 0,
      min: 0
    },
    bankDetails: {
      accountNumber: { type: String, default: '' },
      ifscCode: { type: String, default: '' },
      bankName: { type: String, default: '' },
      accountHolderName: { type: String, default: '' },
      upiId: { type: String, default: '' }
    },
    notes: {
      type: String,
      default: ''
    }
  },

  // ── Versioned Salary History (Immutable record of previous salary configurations)
  salaryHistory: [{
    version: { type: Number, default: 1 },
    baseSalary: { type: Number, required: true },
    payFrequency: { type: String, default: 'monthly' },
    status: { type: String, default: 'ACTIVE' },
    effectiveFrom: { type: Date, required: true },
    effectiveTo: { type: Date, default: null },
    farmerIncentive: { type: Number, default: 0 },
    vendorIncentive: { type: Number, default: 0 },
    workerIncentive: { type: Number, default: 0 },
    minRegistrationsForIncentive: { type: Number, default: 0, min: 0 },
    bankDetails: {
      accountNumber: { type: String, default: '' },
      ifscCode: { type: String, default: '' },
      bankName: { type: String, default: '' },
      accountHolderName: { type: String, default: '' },
      upiId: { type: String, default: '' }
    },
    notes: { type: String, default: '' },
    changeReason: { type: String, default: '' },
    changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    changedAt: { type: Date, default: Date.now }
  }]
}, {
  timestamps: true
});

// Compound indexes for rapid admin filtering and sorting
adminSchema.index({ role: 1, isActive: 1, createdAt: -1 });
adminSchema.index({ createdAt: -1 });

// ── Hooks ─────────────────────────────────────────────────────────────────

adminSchema.pre('save', async function (next) {
  if (!this.isModified('password')) return next();
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

adminSchema.methods.comparePassword = async function (candidatePassword) {
  return await bcrypt.compare(candidatePassword, this.password);
};

/**
 * Check if this admin has a specific permission.
 * Super admins always return true.
 */
adminSchema.methods.hasPermission = function (permissionKey) {
  if (this.role === 'super_admin') return true;
  return !!(this.permissions && this.permissions[permissionKey]);
};

/**
 * Returns a safe public representation (no password, no internal fields)
 */
adminSchema.methods.toPublicJSON = function () {
  return {
    id: this._id,
    name: this.name,
    email: this.email,
    phone: this.phone || '',
    role: this.role,
    roleId: this.roleId,
    scopeType: this.scopeType,
    // New state-based scope
    stateId: this.stateId,
    stateName: this.stateName,
    districtId: this.districtId,
    districtName: this.districtName,
    subDistrictId: this.subDistrictId,
    subDistrictName: this.subDistrictName,
    // Legacy city scope (kept for backward compat)
    cityId: this.cityId,
    cityName: this.cityName,
    permissions: this.permissions || {},
    salary: this.salary || {},
    cashHoldLimit: this.cashHoldLimit ?? null,
    isActive: this.isActive,
    lastLogin: this.lastLogin,
    createdBy: this.createdBy,
    profilePhoto: this.profilePhoto,
    createdAt: this.createdAt,
    updatedAt: this.updatedAt
  };
};

// ── Statics ───────────────────────────────────────────────────────────────

/**
 * All available permission keys (useful for UI rendering)
 */
adminSchema.statics.PERMISSION_KEYS = PERMISSION_KEYS;

/**
 * Default permissions for a new Admin (all false, SA enables selectively)
 */
adminSchema.statics.defaultPermissions = function () {
  const p = {};
  PERMISSION_KEYS.forEach(k => { p[k] = false; });
  return p;
};

module.exports = mongoose.model('Admin', adminSchema);
module.exports.PERMISSION_KEYS = PERMISSION_KEYS;
