const mongoose = require('mongoose');

const registrationFeePaymentSchema = new mongoose.Schema({
  accountId: {
    type: mongoose.Schema.Types.ObjectId,
    required: true,
    refPath: 'roleModel'
  },
  roleModel: {
    type: String,
    enum: ['User', 'Vendor', 'Worker'],
    required: true
  },
  role: {
    type: String,
    enum: ['USER', 'VENDOR', 'WORKER'],
    required: true
  },
  mobileNumberNormalized: {
    type: String,
    required: true
  },
  // Permanent payer snapshot fields so receipts & admin lists persist even if the account is later deleted
  payerName: {
    type: String,
    default: ''
  },
  payerPhone: {
    type: String,
    default: ''
  },
  payerEmail: {
    type: String,
    default: ''
  },
  businessName: {
    type: String,
    default: ''
  },
  gatewayOrderId: {
    type: String,
    sparse: true
  },
  gatewayPaymentId: {
    type: String,
    sparse: true
  },
  status: {
    type: String,
    enum: ['PENDING', 'PAID', 'FAILED', 'CANCELLED'],
    default: 'PENDING'
  },
  amount: {
    type: Number,
    required: true
  },
  currency: {
    type: String,
    default: 'INR'
  },
  feeVersion: {
    type: Number
  },
  paidAt: {
    type: Date
  },
  // Set when a Team Leader paid this fee for an offline (no-smartphone) member
  paidByWorkerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Worker',
    default: null
  },
  paymentMethod: {
    type: String,
    enum: ['razorpay', 'wallet', 'admin_cash', 'admin_online', 'admin_qr'],
    default: 'razorpay'
  },
  // Set when an admin collected the fee in person while adding the account
  collectedByAdmin: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Admin',
    default: null
  },
  // 'admin_qr': paid by the Razorpay QR shown on the add form; Razorpay confirmed it (gatewayPaymentId holds the payment id)
  // Online fee an admin marked as paid: the UPI / transaction reference they typed (so it can be checked against the bank)
  adminPaymentReference: { type: String, trim: true, default: '' },
  // Cash an admin collected must be handed to the company. HELD until the super admin confirms receipt.
  // (Older admin_cash rows have no value here and count as HELD.)
  depositStatus: {
    type: String,
    enum: ['HELD', 'DEPOSITED', null],
    default: null
  },
  cashDepositId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'AdminCashDeposit',
    default: null
  }
}, { timestamps: true });
registrationFeePaymentSchema.index({ collectedByAdmin: 1, paymentMethod: 1, depositStatus: 1 }, { sparse: true });

// Prevent duplicate successful payments for the exact same account
// A unique index on accountId and status="PAID" is tricky because status is a string,
// but we can add a partial index for PAID status.
registrationFeePaymentSchema.index(
  { accountId: 1, status: 1 }, 
  { unique: true, partialFilterExpression: { status: 'PAID' } }
);

module.exports = mongoose.model('RegistrationFeePayment', registrationFeePaymentSchema);
