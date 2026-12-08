'use strict';

/**
 * Registration fee by Razorpay QR on the admin add forms, and the separate "collect fee in cash" permission.
 * Razorpay itself is replaced by a stub: the point is what WE do with its answers.
 */
process.env.USE_DEFAULT_OTP = 'true';
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const rzp = require('../services/razorpayService');
const svc = require('../services/registrationFeeQrService');
const RegistrationFeeQr = require('../models/RegistrationFeeQr');
const RegistrationFeeConfig = require('../models/RegistrationFeeConfig');
const RegistrationFeePayment = require('../models/RegistrationFeePayment');
const User = require('../models/User');
const otp = require('../services/adminRegistrationOtpService');
const { addUser } = require('../controllers/adminControllers/adminUserController');
const { handleRazorpayQrPayment } = require('../controllers/bookingControllers/paymentQrController');

let mongod;
let seq = 9300000000;
const oid = () => new mongoose.Types.ObjectId();
const call = async (fn, req) => {
  const out = { status: 200, body: null };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  await fn({ app: { get: () => null }, headers: {}, body: {}, query: {}, params: {}, ...req }, res);
  return out;
};
const field = (perms = {}) => ({ _id: oid(), role: 'admin', name: 'FO', email: 'fo@x.in', scopeType: 'GLOBAL', permissions: { 'users.create': true, ...perms } });
const boss = { _id: oid(), role: 'super_admin', name: 'Boss', email: 'b@x.in' };

// Razorpay stub: createUpiQr hands out QRs, fetchQrPayments answers from `paid`
let qrSeq = 0;
const paid = {}; // razorpayQrId -> [{ id, status, amount(paise) }]
const realCreate = rzp.createUpiQr; const realFetch = rzp.fetchQrPayments;
test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await RegistrationFeeConfig.create({ role: 'USER', amount: 50, isActive: true, version: 3 });
  rzp.createUpiQr = async ({ amount }) => ({ success: true, qr: { id: `qr_${++qrSeq}`, image_url: `https://img/qr_${qrSeq}.png`, payment_amount: amount * 100 } });
  rzp.fetchQrPayments = async (id) => ({ success: true, payments: paid[id] || [] });
});
test.after(async () => {
  rzp.createUpiQr = realCreate; rzp.fetchQrPayments = realFetch;
  await mongoose.disconnect(); if (mongod) await mongod.stop();
});

// A normal admin must verify the phone with an OTP first (only the super admin may skip it)
const addAs = async (admin, b) => {
  const phone = b.phone;
  if (admin.role === 'super_admin') return call(addUser, { user: admin, body: { ...b, skipOtp: true, skipOtpReason: 'test' } });
  await otp.sendCode({ admin, phone, role: 'USER' });
  const v = await otp.verifyCode({ admin, phone, role: 'USER', otp: '123456' });
  return call(addUser, { user: admin, body: { ...b, phoneVerifyToken: v.token } });
};
const body = (phone, extra = {}) => ({ name: 'Ram', phone, dateOfBirth: '1990-01-01', ...extra });

test('a QR is made for the exact fee and the same admin gets the same QR back', async () => {
  const a = field();
  const q1 = await svc.createQr({ admin: a, role: 'USER', phone: '9300000001' });
  assert.equal(q1.amount, 50);
  assert.equal(q1.status, 'CREATED');
  const q2 = await svc.createQr({ admin: a, role: 'USER', phone: '9300000001' });
  assert.equal(String(q2.id), String(q1.id));
  await assert.rejects(svc.createQr({ admin: a, role: 'VENDOR', phone: '9300000001' }), /no registration fee/);
});

test('an unpaid QR cannot register anyone; a wrong amount never counts', async () => {
  const a = field(); const phone = String(seq++);
  const q = await svc.createQr({ admin: a, role: 'USER', phone });
  let r = await addAs(boss, body(phone, { feeCollected: true, feeMethod: 'qr', feeQrId: String(q.id) }));
  assert.equal(r.status, 400);
  assert.match(r.body.message, /not been received/);
  assert.equal(await User.countDocuments({ phone }), 0);

  const doc = await RegistrationFeeQr.findById(q.id);
  paid[doc.razorpayQrId] = [{ id: 'pay_short', status: 'captured', amount: 4000 }]; // ₹40, not ₹50
  r = await addAs(boss, body(phone, { feeCollected: true, feeMethod: 'qr', feeQrId: String(q.id) }));
  assert.equal(r.status, 400);
});

test('a paid QR registers the person once and records an admin_qr payment with the Razorpay id', async () => {
  const a = field(); const phone = String(seq++);
  const q = await svc.createQr({ admin: a, role: 'USER', phone });
  const doc = await RegistrationFeeQr.findById(q.id);
  paid[doc.razorpayQrId] = [{ id: 'pay_ok1', status: 'captured', amount: 5000 }];

  const r = await addAs(a, body(phone, { feeCollected: true, feeMethod: 'qr', feeQrId: String(q.id) }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const u = await User.findOne({ phone });
  assert.equal(u.registrationFeeStatus, 'PAID');
  const pay = await RegistrationFeePayment.findOne({ accountId: u._id });
  assert.equal(pay.paymentMethod, 'admin_qr');
  assert.equal(pay.gatewayPaymentId, 'pay_ok1');
  assert.equal(pay.depositStatus, null, 'QR money is already with the company: nothing to hand over');
  assert.equal((await RegistrationFeeQr.findById(q.id)).status, 'USED');

  // the same payment cannot buy a second registration
  const again = await addAs(a, body(String(seq++), { feeCollected: true, feeMethod: 'qr', feeQrId: String(q.id) }));
  assert.equal(again.status, 400);
});

test('a QR made for one phone cannot register another, and another admin cannot use it', async () => {
  const a = field(); const phone = String(seq++);
  const q = await svc.createQr({ admin: a, role: 'USER', phone });
  const doc = await RegistrationFeeQr.findById(q.id);
  paid[doc.razorpayQrId] = [{ id: 'pay_ok2', status: 'captured', amount: 5000 }];

  const other = await addAs(a, body(String(seq++), { feeCollected: true, feeMethod: 'qr', feeQrId: String(q.id) }));
  assert.equal(other.status, 400);
  assert.match(other.body.message, /different phone/);

  const thief = await addAs(field(), body(phone, { feeCollected: true, feeMethod: 'qr', feeQrId: String(q.id) }));
  assert.equal(thief.status, 403);
  assert.equal(await User.countDocuments({ phone }), 0);
});

test('the webhook marks the QR paid, twice is harmless, and the add then works without asking Razorpay', async () => {
  const a = field(); const phone = String(seq++);
  const q = await svc.createQr({ admin: a, role: 'USER', phone });
  const doc = await RegistrationFeeQr.findById(q.id);
  const payment = { id: 'pay_hook', status: 'captured', amount: 5000 };
  const o1 = await handleRazorpayQrPayment({ qrCodeId: doc.razorpayQrId, refId: doc.refId, payment });
  const o2 = await handleRazorpayQrPayment({ qrCodeId: doc.razorpayQrId, refId: doc.refId, payment });
  assert.equal(o1.handled, true); assert.equal(o2.handled, true);
  const after = await RegistrationFeeQr.findById(q.id);
  assert.equal(after.status, 'PAID');
  assert.equal(after.gatewayPaymentId, 'pay_hook');
  const r = await addAs(a, body(phone, { feeCollected: true, feeMethod: 'qr', feeQrId: String(q.id) }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
});

test('cash needs the collect-cash permission; typed online references are super-admin only', async () => {
  const noCash = field();
  let r = await addAs(noCash, body(String(seq++), { feeCollected: true, feeMethod: 'cash' }));
  assert.equal(r.status, 403);
  assert.match(r.body.message, /not allowed to take the registration fee in cash/);

  r = await addAs(noCash, body(String(seq++), { feeCollected: true, feeMethod: 'online', feeReference: 'UTR123456' }));
  assert.equal(r.status, 403);

  const withCash = field({ 'fees.collectCash': true });
  r = await addAs(withCash, body(String(seq++), { feeCollected: true, feeMethod: 'cash' }));
  assert.equal(r.status, 201, JSON.stringify(r.body));

  r = await addAs(boss, body(String(seq++), { feeCollected: true, feeMethod: 'online', feeReference: 'UTR123456' }));
  assert.equal(r.status, 201, JSON.stringify(r.body));

  // adding without collecting any fee is not affected
  r = await addAs(noCash, body(String(seq++)));
  assert.equal(r.status, 201, JSON.stringify(r.body));
});
