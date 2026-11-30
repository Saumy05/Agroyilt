const mongoose = require('mongoose');

/**
 * VendorOffer — a discount a vendor runs on their own machines, paid for by the vendor.
 *
 * Lifecycle: the vendor creates or edits it → `pending` → the admin approves (`approved`, live while inside its dates
 * and limits) or rejects it (`rejected`, with a reason). The vendor can pause an approved offer (`paused`) and resume
 * it without a new review, or end it (`ended`). Editing an approved/paused offer sends it back to `pending`.
 *
 * Money: the farmer gets the discount off the service price; the vendor's earning is worked out on the DISCOUNTED
 * price (the vendor pays for it). It is never combined with a platform coupon: the bigger of the two applies.
 */
const vendorOfferSchema = new mongoose.Schema({
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true, index: true },
  title: { type: String, required: [true, 'Offer title is required'], trim: true, maxlength: 80 },
  description: { type: String, trim: true, default: '', maxlength: 300 },

  discountType: { type: String, enum: ['PERCENTAGE', 'FLAT'], required: true, default: 'PERCENTAGE' },
  discountValue: { type: Number, required: true, min: [0.01, 'Discount must be more than 0'] },
  // cap for a % offer (₹); null = no cap of its own (the admin's maximum % still applies)
  maxDiscountAmount: { type: Number, default: null, min: 0 },
  // smallest service price (₹, before GST) the offer applies to
  minOrderAmount: { type: Number, default: 0, min: 0 },

  // machines it applies to; empty = all of this vendor's machines
  equipmentIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'VendorEquipment' }],

  validFrom: { type: Date, required: true, default: Date.now },
  validUntil: { type: Date, default: null }, // null = no end date

  usageLimit: { type: Number, default: null, min: 1 },      // total bookings; null = unlimited
  perFarmerLimit: { type: Number, default: null, min: 1 },  // bookings per farmer; null = unlimited
  usageCount: { type: Number, default: 0, min: 0 },
  usedBy: [{
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true },
    discount: { type: Number, default: 0 },
    usedAt: { type: Date, default: Date.now }
  }],

  status: {
    type: String,
    enum: ['pending', 'approved', 'rejected', 'paused', 'ended'],
    default: 'pending',
    index: true
  },
  rejectionReason: { type: String, default: null },
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
  reviewedAt: { type: Date, default: null },
  submittedAt: { type: Date, default: Date.now },
  isDeleted: { type: Boolean, default: false, index: true }
}, { timestamps: true });

vendorOfferSchema.index({ vendorId: 1, status: 1, isDeleted: 1 });

module.exports = mongoose.model('VendorOffer', vendorOfferSchema);
