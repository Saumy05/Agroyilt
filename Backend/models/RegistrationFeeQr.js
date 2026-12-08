const mongoose = require('mongoose');

/**
 * A Razorpay UPI QR shown on the admin "Add Farmer / Worker / Vendor" form for the registration fee.
 * The QR is made before the account exists, so it is tied to the role + phone + the admin who showed it.
 * Razorpay confirms the payment (webhook `qr_code.credited` or by asking for the QR's payments): nobody types a reference.
 * CREATED -> PAID (Razorpay confirmed) -> USED (an account was created with it) | EXPIRED | CLOSED
 */
const registrationFeeQrSchema = new mongoose.Schema({
  role: { type: String, enum: ['USER', 'VENDOR', 'WORKER'], required: true },
  // 10-digit phone of the person being added; null for an offline worker without a phone
  phone: { type: String, default: null },
  payerName: { type: String, default: '' },
  amount: { type: Number, required: true },
  currency: { type: String, default: 'INR' },
  feeVersion: { type: Number, default: null },
  refId: { type: String, required: true, unique: true },
  razorpayQrId: { type: String, required: true, unique: true },
  imageUrl: { type: String, required: true },
  status: { type: String, enum: ['CREATED', 'PAID', 'USED', 'EXPIRED', 'CLOSED'], default: 'CREATED', index: true },
  expiresAt: { type: Date, required: true },
  createdByAdmin: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', required: true, index: true },
  gatewayPaymentId: { type: String, default: null },
  paidAt: { type: Date, default: null },
  usedByAccountId: { type: mongoose.Schema.Types.ObjectId, default: null },
  usedAt: { type: Date, default: null }
}, { timestamps: true });

module.exports = mongoose.model('RegistrationFeeQr', registrationFeeQrSchema);
