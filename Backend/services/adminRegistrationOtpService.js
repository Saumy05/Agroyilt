const crypto = require('crypto');
const AdminRegistrationOtp = require('../models/AdminRegistrationOtp');
const User = require('../models/User');
const Worker = require('../models/Worker');
const Vendor = require('../models/Vendor');
const { sendOTP } = require('./smsService');

/**
 * Phone check for admin-added farmers, workers and vendors.
 * Admin taps Send OTP, the NEW person gets a code, the admin types it, and gets a short-lived token that the
 * add-person request has to carry. The server refuses the request without a valid token (super admin may skip, with a reason).
 */

const CODE_MINUTES = 10;          // how long the code can be typed
const TOKEN_MINUTES = 15;         // how long a verified number can be used to submit the form
const RESEND_SECONDS = 30;
const MAX_WRONG = 5;
const MAX_PER_ADMIN_DAY = 60;     // codes one admin can trigger in 24h
const MAX_PER_PHONE_HOUR = 5;     // codes one number can receive in an hour, from anybody

const MODELS = { USER: User, WORKER: Worker, VENDOR: Vendor };
const hash = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const testMode = () => process.env.USE_DEFAULT_OTP === 'true';
const fail = (status, message, extra = {}) => ({ ok: false, status, message, ...extra });

const cleanPhone = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);
const validPhone = (p) => /^[6-9]\d{9}$/.test(p);

/** Send a code to the person's phone. */
const sendCode = async ({ admin, phone, role }) => {
  const p = cleanPhone(phone);
  if (!MODELS[role]) return fail(400, 'Invalid account type');
  if (!validPhone(p)) return fail(400, 'Please enter a valid 10-digit Indian mobile number starting with 6, 7, 8 or 9');

  if (await MODELS[role].exists({ phone: p })) {
    return fail(400, 'An account with this phone number already exists');
  }

  const now = Date.now();
  const last = await AdminRegistrationOtp.findOne({ adminId: admin._id, phone: p, role }).sort({ createdAt: -1 }).lean();
  if (last && now - new Date(last.createdAt).getTime() < RESEND_SECONDS * 1000) {
    const wait = Math.ceil((RESEND_SECONDS * 1000 - (now - new Date(last.createdAt).getTime())) / 1000);
    return fail(429, `Please wait ${wait}s before sending another code`, { retryAfter: wait });
  }
  const [byAdmin, byPhone] = await Promise.all([
    AdminRegistrationOtp.countDocuments({ adminId: admin._id, createdAt: { $gte: new Date(now - 24 * 3600 * 1000) } }),
    AdminRegistrationOtp.countDocuments({ phone: p, createdAt: { $gte: new Date(now - 3600 * 1000) } })
  ]);
  if (byAdmin >= MAX_PER_ADMIN_DAY) return fail(429, 'Daily code limit reached. Try again tomorrow.');
  if (byPhone >= MAX_PER_PHONE_HOUR) return fail(429, 'Too many codes were sent to this number. Try again in an hour.');

  const code = testMode() ? '123456' : String(crypto.randomInt(100000, 1000000));
  const sms = await sendOTP(p, code);
  if (!sms?.success && !testMode()) return fail(502, 'Could not send the SMS. Please try again.');

  await AdminRegistrationOtp.create({
    adminId: admin._id, phone: p, role, otpHash: hash(code),
    codeExpiresAt: new Date(now + CODE_MINUTES * 60 * 1000),
    purgeAt: new Date(now + (CODE_MINUTES + TOKEN_MINUTES + 5) * 60 * 1000)
  });
  return { ok: true, phone: p, expiresInSeconds: CODE_MINUTES * 60, resendInSeconds: RESEND_SECONDS };
};

/** Check the code the admin typed. On success returns a one-time token. */
const verifyCode = async ({ admin, phone, role, otp }) => {
  const p = cleanPhone(phone);
  const code = String(otp || '').replace(/\D/g, '');
  if (code.length !== 6) return fail(400, 'Enter the 6-digit code');

  const latest = await AdminRegistrationOtp.findOne({ adminId: admin._id, phone: p, role, verifiedAt: null }).sort({ createdAt: -1 }).lean();
  if (!latest) return fail(400, 'No code was sent to this number. Tap Send OTP first.');
  if (latest.codeExpiresAt < new Date()) return fail(400, 'The code has expired. Send a new one.');

  // Every guess is counted BEFORE it is checked, in one atomic step, so parallel requests cannot beat the try limit
  const row = await AdminRegistrationOtp.findOneAndUpdate(
    { _id: latest._id, verifiedAt: null, attempts: { $lt: MAX_WRONG } },
    { $inc: { attempts: 1 } },
    { new: true }
  );
  if (!row) return fail(429, 'Too many wrong tries. Send a new code.');

  if (row.otpHash !== hash(code)) {
    const left = MAX_WRONG - row.attempts;
    return fail(400, left > 0 ? `Wrong code. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong tries. Send a new code.');
  }

  const token = crypto.randomBytes(24).toString('hex');
  const done = await AdminRegistrationOtp.updateOne(
    { _id: row._id, verifiedAt: null },
    { $set: { verifiedAt: new Date(), tokenHash: hash(token), verifiedUntil: new Date(Date.now() + TOKEN_MINUTES * 60 * 1000) } }
  );
  if (!done.modifiedCount) return fail(409, 'This code was already used. Send a new one.');
  return { ok: true, token, validForSeconds: TOKEN_MINUTES * 60 };
};

/**
 * Gate for the add-person endpoints.
 * Returns { ok:true, consume } (call consume() after the account is created) or { ok:false, status, message }.
 * Super admin may skip with skipOtp + a reason; nobody else can.
 */
const requireVerifiedPhone = async ({ admin, phone, role, body = {} }) => {
  const p = cleanPhone(phone);
  if (admin?.role === 'super_admin' && (body.skipOtp === true || body.skipOtp === 'true')) {
    const reason = String(body.skipOtpReason || '').trim();
    if (reason.length < 3) return fail(400, 'Please give a reason for skipping phone verification');
    return { ok: true, skipped: true, reason, consume: async () => {} };
  }

  const token = String(body.phoneVerifyToken || '');
  if (!token) return fail(403, 'Verify the phone number with an OTP first', { code: 'PHONE_NOT_VERIFIED' });

  const row = await AdminRegistrationOtp.findOne({
    adminId: admin._id, phone: p, role, tokenHash: hash(token), usedAt: null, verifiedUntil: { $gt: new Date() }
  });
  if (!row) return fail(403, 'Phone verification expired or does not match this number. Verify again.', { code: 'PHONE_NOT_VERIFIED' });

  return {
    ok: true,
    consume: async () => { await AdminRegistrationOtp.updateOne({ _id: row._id, usedAt: null }, { $set: { usedAt: new Date() } }); }
  };
};

module.exports = { sendCode, verifyCode, requireVerifiedPhone, cleanPhone };
