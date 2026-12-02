'use strict';

const mongoose = require('mongoose');

/**
 * Money a Team Leader holds for a team member (services/memberPayoutService.js): a team THEKA share, or an offline member's
 * pay for any job.
 *   source 'online_held' → online-paid job: an offline member's share was credited to the leader's wallet; it is HELD
 *                          there (not withdrawable) until the member confirms they were paid.
 *   source 'cash'        → cash job: the leader collected the whole team's cash and owes this member their share.
 * Confirmed by the member's receiving OTP (offline member, SMS) or by the member in their own app.
 */
const memberPayoutSchema = new mongoose.Schema({
  parentRequestId: { type: mongoose.Schema.Types.ObjectId, ref: 'WorkerBookingRequest', required: true, index: true },
  assignmentId:    { type: mongoose.Schema.Types.ObjectId, ref: 'IndWorkerAssignment', required: true, unique: true },
  leaderId:        { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', required: true, index: true },
  memberId:        { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', required: true, index: true },
  amount:          { type: Number, required: true, min: 0 }, // ₹, the member's share after commission
  // the part of `amount` locked in the leader's wallet; null = all of it (a DAILY job partly paid in cash locks less)
  heldAmount:      { type: Number, default: null, min: 0 },
  workTitle:       { type: String, default: null },
  source:          { type: String, enum: ['online_held', 'cash'], required: true },
  confirmMethod:   { type: String, enum: ['sms_otp', 'member_app', 'leader_confirm'], required: true },
  status:          { type: String, enum: ['HELD', 'PAID'], default: 'HELD', index: true },

  // receiving OTP (offline member): only the hash is kept
  otpHash:         { type: String, default: null },
  otpExpiresAt:    { type: Date, default: null },
  otpAttempts:     { type: Number, default: 0 },
  otpSentAt:       { type: Date, default: null },
  otpSends:        { type: Number, default: 0 },

  confirmedAt:     { type: Date, default: null },
  confirmedBy:     { type: String, enum: ['leader_otp', 'leader_confirm', 'member_app', 'admin', null], default: null },
  overdueFlaggedAt:{ type: Date, default: null },
  disputeId:       { type: mongoose.Schema.Types.ObjectId, ref: 'Dispute', default: null }
}, { timestamps: true });

memberPayoutSchema.index({ status: 1, createdAt: 1 });

module.exports = mongoose.model('MemberPayout', memberPayoutSchema);
