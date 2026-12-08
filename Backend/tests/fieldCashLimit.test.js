'use strict';

/**
 * Cash limit for field admins + paying the held cash online.
 * Razorpay is stubbed: what matters is what WE do with its answers.
 */
process.env.USE_DEFAULT_OTP = 'true';
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const rzp = require('../services/razorpayService');
const Settings = require('../models/Settings');
const RegistrationFeeConfig = require('../models/RegistrationFeeConfig');
const RegistrationFeePayment = require('../models/RegistrationFeePayment');
const AdminCashDeposit = require('../models/AdminCashDeposit');
const otp = require('../services/adminRegistrationOtpService');
const deposit = require('../services/fieldCashDepositService');
const { getCashState } = require('../utils/fieldCashLimit');
const { addUser } = require('../controllers/adminControllers/adminUserController');

let mongod;
let seq = 9400000000;
const oid = () => new mongoose.Types.ObjectId();
const call = async (fn, req) => {
  const out = { status: 200, body: null };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  await fn({ app: { get: () => null }, headers: {}, body: {}, query: {}, params: {}, ...req }, res);
  return out;
};
const field = (extra = {}) => ({ _id: oid(), role: 'admin', name: 'FO', email: 'fo@x.in', scopeType: 'GLOBAL', cashHoldLimit: null, permissions: { 'users.create': true, 'fees.collectCash': true }, ...extra });

const realCreateOrder = rzp.createOrder; const realVerify = rzp.verifyPayment;
test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await RegistrationFeeConfig.create({ role: 'USER', amount: 50, isActive: true, version: 1 });
  await Settings.create({ type: 'global', fieldCashHoldLimit: 100 });
  let n = 0;
  rzp.createOrder = async (amount) => ({ success: true, orderId: `order_${++n}`, amount: amount * 100, currency: 'INR' });
  rzp.verifyPayment = (o, p, sig) => sig === 'good';
});
test.after(async () => {
  rzp.createOrder = realCreateOrder; rzp.verifyPayment = realVerify;
  await mongoose.disconnect(); if (mongod) await mongod.stop();
});

const addCash = async (admin) => {
  const phone = String(++seq);
  await otp.sendCode({ admin, phone, role: 'USER' });
  const v = await otp.verifyCode({ admin, phone, role: 'USER', otp: '123456' });
  return call(addUser, { user: admin, body: { name: 'Ram', phone, dateOfBirth: '1990-01-01', feeCollected: true, feeMethod: 'cash', phoneVerifyToken: v.token } });
};

test('global limit stops cash once the admin holds the limit, and the message says what to do', async () => {
  const a = field();
  assert.equal((await addCash(a)).status, 201);
  assert.equal((await addCash(a)).status, 201); // 50 + 50 = 100, exactly the limit is allowed
  const third = await addCash(a);
  assert.equal(third.status, 403);
  assert.match(third.body.message, /Cash limit reached/);
  const st = await getCashState(a);
  assert.deepEqual([st.held, st.limit, st.source, st.room], [100, 100, 'global', 0]);
});

test('a limit set for one admin replaces the global one (higher, lower or none)', async () => {
  const roomy = field({ cashHoldLimit: 200 });
  for (let i = 0; i < 4; i++) assert.equal((await addCash(roomy)).status, 201);
  assert.equal((await addCash(roomy)).status, 403);
  assert.equal((await getCashState(roomy)).source, 'admin');

  const tight = field({ cashHoldLimit: 50 });
  assert.equal((await addCash(tight)).status, 201);
  assert.equal((await addCash(tight)).status, 403);

  const free = field({ cashHoldLimit: 0 }); // 0 = no limit for this admin, even though the global one is 100
  for (let i = 0; i < 3; i++) assert.equal((await addCash(free)).status, 201);
  assert.equal((await getCashState(free)).source, 'none');

  const boss = { _id: oid(), role: 'super_admin' };
  assert.equal((await getCashState(boss)).limit, 0);
});

test('paying the held cash online clears it, once, and cash works again', async () => {
  const a = field();
  await addCash(a); await addCash(a);
  assert.equal((await addCash(a)).status, 403);

  const init = await deposit.initiate(a);
  assert.equal(init.amount, 100);
  assert.equal(init.feeCount, 2);

  await assert.rejects(deposit.verify(a, { razorpay_order_id: init.order.id, razorpay_payment_id: 'pay_1', razorpay_signature: 'bad' }), /could not be verified/);
  assert.equal((await getCashState(a)).held, 100); // a bad signature changes nothing

  const other = field();
  await assert.rejects(deposit.verify(other, { razorpay_order_id: init.order.id, razorpay_payment_id: 'pay_1', razorpay_signature: 'good' }), /not found/);

  await deposit.verify(a, { razorpay_order_id: init.order.id, razorpay_payment_id: 'pay_1', razorpay_signature: 'good' });
  assert.equal((await getCashState(a)).held, 0);
  const dep = await AdminCashDeposit.findOne({ adminId: a._id });
  assert.equal(dep.amount, 100);
  assert.equal(dep.method, 'online');
  assert.equal(dep.receivedBy, null);

  // the phone call and Razorpay's webhook both arrive: still one deposit
  const again = await deposit.handleCapturedPayment({ orderId: init.order.id, paymentId: 'pay_1', amountPaise: 10000 });
  assert.equal(again.handled, true);
  assert.equal(await AdminCashDeposit.countDocuments({ adminId: a._id }), 1);

  assert.equal((await addCash(a)).status, 201); // room again
  await assert.rejects(deposit.initiate(field()), /not holding any cash/);
});

test('the webhook alone settles it when the phone never came back, and ignores a wrong amount or a stranger order', async () => {
  const a = field();
  await addCash(a);
  const init = await deposit.initiate(a);
  assert.equal((await deposit.handleCapturedPayment({ orderId: init.order.id, paymentId: 'pay_x', amountPaise: 1 })).handled, true);
  assert.equal((await getCashState(a)).held, 50); // wrong amount: not settled
  assert.equal((await deposit.handleCapturedPayment({ orderId: 'order_unknown', paymentId: 'p', amountPaise: 5000 })).handled, false);
  await deposit.handleCapturedPayment({ orderId: init.order.id, paymentId: 'pay_y', amountPaise: 5000 });
  assert.equal((await getCashState(a)).held, 0);
});

test('cash taken after the order was opened is not swept in', async () => {
  const a = field({ cashHoldLimit: 0 });
  await addCash(a);
  const init = await deposit.initiate(a);
  await addCash(a); // collected while the payment screen was open
  await deposit.verify(a, { razorpay_order_id: init.order.id, razorpay_payment_id: 'pay_z', razorpay_signature: 'good' });
  assert.equal((await getCashState(a)).held, 50);
  assert.equal(await RegistrationFeePayment.countDocuments({ collectedByAdmin: a._id, depositStatus: 'DEPOSITED' }), 1);
});
