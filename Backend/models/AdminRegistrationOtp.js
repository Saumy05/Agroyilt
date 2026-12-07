const mongoose = require('mongoose');

/**
 * AdminRegistrationOtp: one row per code sent when an admin (Site Manager etc.) adds a farmer, worker or vendor.
 * The code goes to the NEW person's phone. Once the admin types it correctly, the row gets a one-time
 * verification token that the "add person" request must carry. Only hashes are stored.
 */
const schema = new mongoose.Schema({
  adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', required: true, index: true },
  phone: { type: String, required: true, index: true },
  role: { type: String, enum: ['USER', 'WORKER', 'VENDOR'], required: true },
  otpHash: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  codeExpiresAt: { type: Date, required: true },
  verifiedAt: { type: Date, default: null },
  tokenHash: { type: String, default: null, index: true },
  verifiedUntil: { type: Date, default: null },   // the add-person request must arrive before this
  usedAt: { type: Date, default: null },
  purgeAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }
}, { timestamps: true });

schema.index({ adminId: 1, createdAt: -1 });
schema.index({ phone: 1, createdAt: -1 });

module.exports = mongoose.model('AdminRegistrationOtp', schema);
