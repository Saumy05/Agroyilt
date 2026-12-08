const mongoose = require('mongoose');

/**
 * AdminCashDeposit — one record each time a field admin (Site Manager etc.) hands the registration-fee cash
 * they collected over to the company. Created by the super admin when the money is received.
 * The fees it covers point back here through RegistrationFeePayment.cashDepositId.
 */
const adminCashDepositSchema = new mongoose.Schema({
  adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', required: true, index: true },
  amount: { type: Number, required: true, min: 0 },
  feeCount: { type: Number, default: 0 },
  feeIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'RegistrationFeePayment' }],
  reference: { type: String, trim: true, maxlength: 120, default: '' }, // bank / UPI reference or receipt number
  note: { type: String, trim: true, maxlength: 300, default: '' },
  receivedAt: { type: Date, default: Date.now },
  // 'cash_received': the super admin took the cash in person. 'online': the admin paid it by Razorpay from their own phone.
  method: { type: String, enum: ['cash_received', 'online'], default: 'cash_received' },
  gatewayOrderId: { type: String, default: null },
  gatewayPaymentId: { type: String, default: null },
  receivedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null } // empty for an online payment
}, { timestamps: true });

module.exports = mongoose.model('AdminCashDeposit', adminCashDepositSchema);
