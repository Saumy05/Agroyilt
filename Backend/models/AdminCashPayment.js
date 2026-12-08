const mongoose = require('mongoose');

/**
 * AdminCashPayment — a Razorpay order a field admin opened to pay the registration-fee cash they hold, online.
 * It remembers exactly which cash fees it covers (feeIds) so fees collected after the order was made are not swept in.
 * CREATED -> PAID (Razorpay confirmed; the fees are then switched to DEPOSITED and an AdminCashDeposit is written)
 */
const adminCashPaymentSchema = new mongoose.Schema({
  adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', required: true, index: true },
  amount: { type: Number, required: true, min: 1 },
  feeIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'RegistrationFeePayment' }],
  razorpayOrderId: { type: String, required: true, unique: true },
  gatewayPaymentId: { type: String, default: null },
  status: { type: String, enum: ['CREATED', 'PAID'], default: 'CREATED', index: true },
  paidAt: { type: Date, default: null },
  depositId: { type: mongoose.Schema.Types.ObjectId, ref: 'AdminCashDeposit', default: null }
}, { timestamps: true });

module.exports = mongoose.model('AdminCashPayment', adminCashPaymentSchema);
