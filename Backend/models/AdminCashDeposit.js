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
  receivedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', required: true }
}, { timestamps: true });

module.exports = mongoose.model('AdminCashDeposit', adminCashDepositSchema);
