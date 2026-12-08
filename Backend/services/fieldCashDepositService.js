'use strict';

/**
 * A field admin pays the registration-fee cash they hold to the company online (Razorpay), from home.
 *
 *   initiate   opens a Razorpay order for exactly the cash held right now (remembers which fees)
 *   settle     Razorpay confirmed the payment: held fees -> DEPOSITED, one AdminCashDeposit written. Safe to call twice
 *              (the "verify" call from the phone and Razorpay's webhook both end up here; the first one wins).
 */

const mongoose = require('mongoose');
const AdminCashPayment = require('../models/AdminCashPayment');
const AdminCashDeposit = require('../models/AdminCashDeposit');
const RegistrationFeePayment = require('../models/RegistrationFeePayment');
const Admin = require('../models/Admin');
const AdminAuditLog = require('../models/AdminAuditLog');
const rzp = require('./razorpayService');
const { HELD_FILTER } = require('../utils/fieldCashLimit');

const money = (v) => Math.round((Number(v) || 0) * 100) / 100;
const fail = (status, message) => Object.assign(new Error(message), { status });

const initiate = async (admin) => {
  const fees = await RegistrationFeePayment.find({ ...HELD_FILTER, collectedByAdmin: admin._id }).select('amount').lean();
  const amount = money(fees.reduce((s, f) => s + (Number(f.amount) || 0), 0));
  if (!fees.length || !(amount >= 1)) throw fail(400, 'You are not holding any cash right now.');

  // Tapping "Pay" twice must not open a second order for the same cash (it could be paid twice): reuse the open one
  const feeKey = fees.map((f) => String(f._id)).sort().join(',');
  const open = await AdminCashPayment.findOne({ adminId: admin._id, status: 'CREATED', createdAt: { $gt: new Date(Date.now() - 2 * 60 * 60 * 1000) } }).sort({ createdAt: -1 });
  if (open && open.feeIds.map(String).sort().join(',') === feeKey) {
    return {
      paymentId: open._id, amount: open.amount, feeCount: fees.length,
      order: { id: open.razorpayOrderId, amount: Math.round(open.amount * 100), currency: 'INR' },
      customer: { name: admin.name || '', email: admin.email || '' }
    };
  }

  const order = await rzp.createOrder(amount, 'INR', `CASHDEP_${String(admin._id).slice(-6)}_${Date.now()}`, {
    agyType: 'FIELD_CASH_DEPOSIT', adminId: String(admin._id)
  });
  if (!order.success) throw fail(502, order.error || 'Could not start the payment. Please try again.');

  const pay = await AdminCashPayment.create({ adminId: admin._id, amount, feeIds: fees.map((f) => f._id), razorpayOrderId: order.orderId });
  return {
    paymentId: pay._id, amount, feeCount: fees.length,
    order: { id: order.orderId, amount: order.amount, currency: order.currency },
    customer: { name: admin.name || '', email: admin.email || '' }
  };
};

/** Returns { ok, already?, deposit?, note }. */
const settle = async (pay, { gatewayPaymentId }) => {
  // Only one caller moves CREATED -> PAID; everyone else sees it as done
  const claimed = await AdminCashPayment.findOneAndUpdate(
    { _id: pay._id, status: 'CREATED' },
    { $set: { status: 'PAID', gatewayPaymentId, paidAt: new Date() } },
    { new: true }
  );
  if (!claimed) return { ok: true, already: true, note: 'already settled' };

  const held = await RegistrationFeePayment.find({ _id: { $in: claimed.feeIds }, ...HELD_FILTER }).select('amount').lean();
  const covered = money(held.reduce((s, f) => s + (Number(f.amount) || 0), 0));
  const extra = money(claimed.amount - covered); // the super admin may have marked some of it received while the payment was open

  const deposit = await AdminCashDeposit.create({
    adminId: claimed.adminId, amount: covered, feeCount: held.length, feeIds: held.map((f) => f._id),
    method: 'online', gatewayOrderId: claimed.razorpayOrderId, gatewayPaymentId,
    reference: gatewayPaymentId || '',
    note: extra > 0 ? `Paid ₹${claimed.amount} online; ₹${extra} of it was already marked received, tell the company to adjust.` : 'Paid online by the field admin',
    receivedBy: null
  });
  await RegistrationFeePayment.updateMany(
    { _id: { $in: held.map((f) => f._id) }, depositStatus: { $ne: 'DEPOSITED' } },
    { $set: { depositStatus: 'DEPOSITED', cashDepositId: deposit._id } }
  );
  await AdminCashPayment.updateOne({ _id: claimed._id }, { $set: { depositId: deposit._id } });

  const who = await Admin.findById(claimed.adminId).select('name email role').lean();
  AdminAuditLog.log({
    adminId: claimed.adminId, adminName: who?.name || 'Field admin', adminEmail: who?.email || '-', adminRole: who?.role || 'admin',
    action: 'PAY_CASH_ONLINE', module: 'PAYMENT', targetId: claimed.adminId, targetModel: 'Admin',
    description: `Paid ₹${claimed.amount} registration-fee cash to the company online (${held.length} fee${held.length === 1 ? '' : 's'}), payment ${gatewayPaymentId}`,
    metadata: { depositId: deposit._id, amount: claimed.amount, extra }
  }).catch((e) => console.warn('[AuditLog] Error:', e.message));

  return { ok: true, deposit, note: 'cash deposited online' };
};

/** Browser path: the phone sends Razorpay's signed result. */
const verify = async (admin, { razorpay_order_id, razorpay_payment_id, razorpay_signature }) => {
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) throw fail(400, 'Missing payment details');
  if (!rzp.verifyPayment(razorpay_order_id, razorpay_payment_id, razorpay_signature)) throw fail(400, 'Payment could not be verified');
  const pay = await AdminCashPayment.findOne({ razorpayOrderId: razorpay_order_id });
  if (!pay || String(pay.adminId) !== String(admin._id)) throw fail(404, 'Payment not found');
  return settle(pay, { gatewayPaymentId: razorpay_payment_id });
};

/** Webhook path (the phone died after paying). { handled:false } when the order is not ours. */
const handleCapturedPayment = async ({ orderId, paymentId, amountPaise }) => {
  const pay = orderId ? await AdminCashPayment.findOne({ razorpayOrderId: orderId }) : null;
  if (!pay) return { handled: false };
  if (Math.round(pay.amount * 100) !== Number(amountPaise)) return { handled: true, note: 'amount mismatch, ignored' };
  const out = await settle(pay, { gatewayPaymentId: paymentId });
  return { handled: true, note: out.note };
};

module.exports = { initiate, verify, settle, handleCapturedPayment };
