'use strict';

/**
 * A field admin pays the registration-fee cash they hold, online; and the cash-hold limit.
 * Razorpay is stubbed: what matters is what we do with its answers.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.USE_DEFAULT_OTP = 'true';
const rzp = require('../services/razorpayService');
const svc = require('../services/fieldCashDepositService');
const limit = require('../utils/fieldCashLimit');
const RegistrationFeePayment = require('../models/RegistrationFeePayment');
const AdminCashDeposit = require('../models/AdminCashDeposit');
const AdminCashPayment = require('../models/AdminCashPayment');
const Settings = require('../models/Settings');
const { feeCollectionCheck } = require('../services/adminCreateExtrasService');
const RegistrationFeeConfig = require('../models/RegistrationFeeConfig');

let mongod; let n = 0;
const oid = () => new mongoose.Types.ObjectId();
const realCreate = rzp.createOrder; const realVerify = rzp.verifyPayment;
test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  rzp.createOrder = async (amount) => ({ success: true, orderId: `order_${++n}`, amount: Math.round(amount * 100), currency: 'INR' });
  rzp.verifyPayment = (o, p, sig) => sig === 'good';
});
test.after(async () => { rzp.createOrder = realCreate; rzp.verifyPayment = realVerify; await mongoose.disconnect(); if (mongod) await mongod.stop(); });

const fo = (extra = {}) => ({ _id: oid(), role: 'admin', name: 'FO', email: 'fo@x.in', permissions: { 'fees.collectCash': true }, ...extra });
const holdCash = (admin, amount, method = 'admin_cash') => RegistrationFeePayment.create({
  accountId: oid(), roleModel: 'User', role: 'USER', mobileNumberNormalized: String(9000000000 + (++n)), payerName: 'P',
  status: 'PAID', amount, paymentMethod: method, collectedByAdmin: admin._id, depositStatus: method === 'admin_cash' ? 'HELD' : null, paidAt: new Date()
});

test('paying online covers exactly the cash held, clears it, and a repeat is harmless', async () => {
  const a = fo();
  await holdCash(a, 50); await holdCash(a, 50); await holdCash(a, 50, 'admin_qr'); // QR money is not cash
  const init = await svc.initiate(a);
  assert.equal(init.amount, 100);
  assert.equal(init.feeCount, 2);

  await assert.rejects(svc.verify(a, { razorpay_order_id: init.order.id, razorpay_payment_id: 'pay_1', razorpay_signature: 'bad' }), /could not be verified/);
  assert.equal(await RegistrationFeePayment.countDocuments({ collectedByAdmin: a._id, depositStatus: 'DEPOSITED' }), 0);

  const ok = await svc.verify(a, { razorpay_order_id: init.order.id, razorpay_payment_id: 'pay_1', razorpay_signature: 'good' });
  assert.equal(ok.ok, true);
  assert.equal(await RegistrationFeePayment.countDocuments({ collectedByAdmin: a._id, paymentMethod: 'admin_cash', depositStatus: 'DEPOSITED' }), 2);
  const dep = await AdminCashDeposit.findOne({ adminId: a._id });
  assert.equal(dep.amount, 100); assert.equal(dep.method, 'online');

  const again = await svc.verify(a, { razorpay_order_id: init.order.id, razorpay_payment_id: 'pay_1', razorpay_signature: 'good' });
  assert.equal(again.already, true);
  assert.equal(await AdminCashDeposit.countDocuments({ adminId: a._id }), 1);
  await assert.rejects(svc.initiate(a), /not holding any cash/);
});

test('tapping Pay twice reuses the open order; another admin cannot settle it', async () => {
  const a = fo(); await holdCash(a, 70);
  const i1 = await svc.initiate(a); const i2 = await svc.initiate(a);
  assert.equal(i2.order.id, i1.order.id);
  assert.equal(await AdminCashPayment.countDocuments({ adminId: a._id }), 1);
  await assert.rejects(svc.verify(fo(), { razorpay_order_id: i1.order.id, razorpay_payment_id: 'p', razorpay_signature: 'good' }), /not found/);
});

test('the webhook settles it when the phone died, and ignores a wrong amount', async () => {
  const a = fo(); await holdCash(a, 80);
  const init = await svc.initiate(a);
  const wrong = await svc.handleCapturedPayment({ orderId: init.order.id, paymentId: 'pay_w', amountPaise: 100 });
  assert.equal(wrong.handled, true);
  assert.equal(await RegistrationFeePayment.countDocuments({ collectedByAdmin: a._id, depositStatus: 'DEPOSITED' }), 0);
  const right = await svc.handleCapturedPayment({ orderId: init.order.id, paymentId: 'pay_w', amountPaise: 8000 });
  assert.equal(right.handled, true);
  assert.equal(await RegistrationFeePayment.countDocuments({ collectedByAdmin: a._id, depositStatus: 'DEPOSITED' }), 1);
  assert.equal((await svc.handleCapturedPayment({ orderId: 'order_unknown', paymentId: 'x', amountPaise: 1 })).handled, false);
});

test('cash limit: own limit beats the default, super admin is never limited, a full limit blocks cash', async () => {
  await Settings.create({ type: 'global', fieldCashHoldLimit: 100 });
  await RegistrationFeeConfig.create({ role: 'USER', amount: 50, isActive: true, version: 1 });
  const a = fo(); await holdCash(a, 50);
  assert.equal((await limit.getCashState(a)).limit, 100);
  assert.equal(await limit.cashLimitProblem(a, 50), '', 'exactly at the limit is allowed');
  assert.match(await limit.cashLimitProblem(a, 51), /Cash limit reached/);

  const own = fo({ cashHoldLimit: 0 }); await holdCash(own, 500);
  assert.equal(await limit.cashLimitProblem(own, 50), '', 'own 0 = no limit, even with a default');
  assert.equal(await limit.cashLimitProblem({ _id: oid(), role: 'super_admin' }, 9999), '');

  await holdCash(a, 50); // now at 100
  const cash = await feeCollectionCheck({ admin: a, body: { feeCollected: true, feeMethod: 'cash' }, role: 'USER', phone: '9000000001' });
  assert.equal(cash.problem.status, 403);
  assert.equal(cash.problem.code, 'CASH_LIMIT');
});
