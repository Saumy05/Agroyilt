'use strict';

/**
 * Registration fee by Razorpay QR on the admin add forms.
 *
 *   createQr           a fixed-amount UPI QR for the role's current fee (reuses a live unpaid one for the same person)
 *   refreshStatus      asks Razorpay whether the QR was paid (the "Check payment" / polling path)
 *   handleWebhook      Razorpay's own notice (qr_code.credited): marks the QR PAID, safe to receive twice
 *   checkUsable        before the account is created: the QR is PAID, is this admin's, matches the person, not used
 *   claim              after the account is created: PAID -> USED (atomic), so one payment buys one registration
 */

const RegistrationFeeQr = require('../models/RegistrationFeeQr');
const RegistrationFeeConfig = require('../models/RegistrationFeeConfig');
const rzp = require('./razorpayService');

const QR_LIFETIME_MS = 15 * 60 * 1000;
const sameMoney = (a, b) => Math.round(Number(a) * 100) === Math.round(Number(b) * 100);
const cleanPhone = (p) => { const d = String(p || '').replace(/\D/g, '').slice(-10); return d.length === 10 ? d : null; };
const fail = (status, message) => Object.assign(new Error(message), { status });

const feeFor = async (role) => {
  const cfg = await RegistrationFeeConfig.findOne({ role, isActive: true }).sort({ createdAt: -1 });
  return { amount: Number(cfg?.amount) || 0, currency: cfg?.currency || 'INR', version: cfg?.version ?? null };
};

const present = (q) => ({
  id: q._id, status: q.status, amount: q.amount, imageUrl: q.imageUrl, expiresAt: q.expiresAt,
  paidAt: q.paidAt, gatewayPaymentId: q.gatewayPaymentId
});

/** Marks a CREATED QR as expired once its time is up (Razorpay closes it itself at close_by). */
const expireIfDue = async (q) => {
  if (q.status === 'CREATED' && q.expiresAt.getTime() <= Date.now()) {
    q.status = 'EXPIRED';
    await q.save();
  }
  return q;
};

const createQr = async ({ admin, role, phone, name }) => {
  const fee = await feeFor(role);
  if (!(fee.amount > 0)) throw fail(400, 'There is no registration fee for this role right now, so no QR is needed.');
  const ph = cleanPhone(phone);

  // The same admin asking again for the same person gets the QR already on screen, not a second one
  const live = await RegistrationFeeQr.findOne({
    createdByAdmin: admin._id, role, phone: ph, status: 'CREATED', amount: fee.amount, expiresAt: { $gt: new Date(Date.now() + 2 * 60 * 1000) }
  });
  if (live) return present(live);

  const refId = `AGY_FEE_${role}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const expiresAt = new Date(Date.now() + QR_LIFETIME_MS);
  const label = { USER: 'Farmer', WORKER: 'Worker', VENDOR: 'Vendor' }[role];
  const created = await rzp.createUpiQr({
    amount: fee.amount,
    name: `AgroYilt ${label} registration`.slice(0, 40),
    description: `${label} registration fee`,
    closeBy: expiresAt,
    notes: { agyType: 'REG_FEE', agyRefId: refId, role, ...(ph ? { phone: ph } : {}) }
  });
  if (!created.success || !created.qr?.id || !created.qr?.image_url) {
    throw fail(502, created.error || 'Could not create the payment QR. Please try again.');
  }
  const q = await RegistrationFeeQr.create({
    role, phone: ph, payerName: String(name || '').trim().slice(0, 80), amount: fee.amount, currency: fee.currency, feeVersion: fee.version,
    refId, razorpayQrId: created.qr.id, imageUrl: created.qr.image_url, expiresAt, createdByAdmin: admin._id
  });
  return present(q);
};

/** Applies a captured Razorpay payment to the QR. Idempotent. Returns the QR or null when the payment does not fit. */
const applyPayment = async (q, payment) => {
  if (!payment || payment.status !== 'captured') return q;
  if (!sameMoney(Number(payment.amount) / 100, q.amount)) return q; // wrong amount: never counts
  if (q.status === 'PAID' || q.status === 'USED') return q;
  const updated = await RegistrationFeeQr.findOneAndUpdate(
    { _id: q._id, status: { $in: ['CREATED', 'EXPIRED', 'CLOSED'] } }, // a payment landing just after expiry still counts: the money arrived
    { $set: { status: 'PAID', gatewayPaymentId: payment.id, paidAt: new Date() } },
    { new: true }
  );
  return updated || (await RegistrationFeeQr.findById(q._id));
};

const refreshStatus = async (q) => {
  await expireIfDue(q);
  if (q.status === 'PAID' || q.status === 'USED') return q;
  const fetched = await rzp.fetchQrPayments(q.razorpayQrId);
  if (!fetched.success) return q; // keep what we know; the next poll tries again
  const paid = (fetched.payments || []).find((p) => p.status === 'captured' && sameMoney(Number(p.amount) / 100, q.amount));
  return paid ? applyPayment(q, paid) : q;
};

const handleWebhook = async ({ qrCodeId, refId, payment }) => {
  const q = await RegistrationFeeQr.findOne(qrCodeId ? { razorpayQrId: qrCodeId } : { refId });
  if (!q) return { handled: false, note: '' };
  const out = await applyPayment(q, payment);
  return { handled: true, note: `registration fee QR ${out.status}` };
};

/**
 * Before creating the account. Returns the PAID QR; throws a 400/403 message when it cannot be used.
 * `phone` is the new person's phone (null for an offline worker with none).
 */
const checkUsable = async ({ admin, qrId, role, phone }) => {
  const q = qrId && /^[0-9a-fA-F]{24}$/.test(String(qrId)) ? await RegistrationFeeQr.findById(qrId) : null;
  if (!q) throw fail(400, 'The payment QR was not found. Show the QR again.');
  if (q.role !== role) throw fail(400, 'This QR was made for a different type of account.');
  if (String(q.createdByAdmin) !== String(admin?._id) && admin?.role !== 'super_admin') throw fail(403, 'This QR belongs to another admin.');
  if (q.phone && q.phone !== cleanPhone(phone)) throw fail(400, 'This QR was made for a different phone number. Show the QR again for this number.');
  const fresh = await refreshStatus(q);
  if (fresh.status === 'USED') throw fail(400, 'This payment was already used for another registration.');
  if (fresh.status !== 'PAID') throw fail(400, 'The QR payment has not been received yet.');
  return fresh;
};

/** After the account exists: one payment, one registration. Returns the claimed QR or null when someone else got it first. */
const claim = async (qr, accountId) =>
  RegistrationFeeQr.findOneAndUpdate(
    { _id: qr._id, status: 'PAID' },
    { $set: { status: 'USED', usedByAccountId: accountId, usedAt: new Date() } },
    { new: true }
  );

module.exports = { createQr, refreshStatus, handleWebhook, checkUsable, claim, present, expireIfDue, feeFor };
