'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Booking = require('../models/Booking');
const User = require('../models/User');
const Vendor = require('../models/Vendor');
const VendorBill = require('../models/VendorBill');
const Wallet = require('../models/Wallet');
const Transaction = require('../models/Transaction');
const { BOOKING_STATUS, PAYMENT_STATUS, BILL_STATUS } = require('../utils/constants');
const { applyBillToBooking, applyOnlinePayment, refundToWallet } = require('../services/bookingSettlementService');

let mongod;
let phoneSeq = 9700000000;
const oid = () => new mongoose.Types.ObjectId();

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

async function seedBookingAndBill({ advancePaidAmount, grandTotal, paymentMethod = 'online', status = BOOKING_STATUS.WORK_DONE, userBalance = 0 }) {
  const farmer = await User.create({
    name: 'Test Farmer',
    phone: String(phoneSeq++),
    wallet: { balance: userBalance }
  });
  await Wallet.create({ userId: farmer._id, userModel: 'User', balance: userBalance });

  const vendor = await Vendor.create({
    name: 'Test Vendor',
    phone: String(phoneSeq++),
    email: `v${phoneSeq}@test.local`,
    aadhar: {
      number: '123456789012',
      document: 'https://example.com/front.jpg',
      backDocument: 'https://example.com/back.jpg'
    },
    approvalStatus: 'approved',
    isActive: true,
    wallet: { earnings: 0, dues: 0 }
  });

  const booking = await Booking.create({
    bookingNumber: `BK-TEST-${phoneSeq}`,
    userId: farmer._id,
    vendorId: vendor._id,
    serviceId: oid(),
    serviceName: 'Rotavator',
    serviceCategory: 'Tillage',
    scheduledDate: new Date(),
    status,
    paymentMethod,
    paymentStatus: advancePaidAmount > 0 ? PAYMENT_STATUS.SUCCESS : PAYMENT_STATUS.PENDING,
    advancePaidAmount,
    refundedAmount: 0,
    totalAmount: advancePaidAmount || grandTotal,
    finalAmount: grandTotal
  });

  const bill = await VendorBill.create({
    bookingId: booking._id,
    vendorId: vendor._id,
    grandTotal,
    vendorServiceEarning: Math.round(grandTotal * 0.9 * 100) / 100,
    vendorTotalEarning: Math.round(grandTotal * 0.9 * 100) / 100,
    companyRevenue: Math.round(grandTotal * 0.1 * 100) / 100,
    status: BILL_STATUS.GENERATED
  });

  return { farmer, vendor, booking, bill };
}

test('applyBillToBooking refunds paise-level unused advance (e.g. ₹1.03 advance vs ₹0.50 bill = ₹0.53 refund)', async () => {
  const { farmer, vendor, booking, bill } = await seedBookingAndBill({
    advancePaidAmount: 1.03,
    grandTotal: 0.50,
    userBalance: 10.10
  });

  const refunded = await applyBillToBooking(booking, bill);
  assert.equal(refunded, 0.53);

  const freshBooking = await Booking.findById(booking._id).lean();
  assert.equal(freshBooking.status, BOOKING_STATUS.COMPLETED);
  assert.equal(freshBooking.paymentStatus, PAYMENT_STATUS.SUCCESS);
  assert.equal(freshBooking.balanceDue, 0);
  assert.equal(freshBooking.refundedAmount, 0.53);

  const freshWallet = await Wallet.findOne({ userId: farmer._id, userModel: 'User' }).lean();
  const freshUser = await User.findById(farmer._id).lean();
  assert.equal(freshWallet.balance, 10.63);
  assert.equal(freshUser.wallet.balance, 10.63);

  const refundTx = await Transaction.findOne({ bookingId: booking._id, type: 'refund' }).lean();
  assert.ok(refundTx);
  assert.equal(refundTx.amount, 0.53);

  const freshVendor = await Vendor.findById(vendor._id).lean();
  assert.equal(freshVendor.wallet.earnings, bill.vendorTotalEarning);
});

test('applyBillToBooking refunds even a 1 paisa leftover (₹1.03 advance vs ₹1.02 bill)', async () => {
  const { farmer, booking, bill } = await seedBookingAndBill({
    advancePaidAmount: 1.03,
    grandTotal: 1.02,
    userBalance: 0
  });

  const refunded = await applyBillToBooking(booking, bill);
  assert.equal(refunded, 0.01);

  const freshWallet = await Wallet.findOne({ userId: farmer._id, userModel: 'User' }).lean();
  assert.equal(freshWallet.balance, 0.01);
});

test('applyBillToBooking refunds full advance and sets REFUNDED when grandTotal is 0', async () => {
  const { farmer, booking, bill } = await seedBookingAndBill({
    advancePaidAmount: 1.03,
    grandTotal: 0,
    userBalance: 0
  });

  const refunded = await applyBillToBooking(booking, bill);
  assert.equal(refunded, 1.03);

  const freshBooking = await Booking.findById(booking._id).lean();
  assert.equal(freshBooking.status, BOOKING_STATUS.COMPLETED);
  assert.equal(freshBooking.paymentStatus, PAYMENT_STATUS.REFUNDED);
  assert.equal(freshBooking.refundedAmount, 1.03);

  const freshWallet = await Wallet.findOne({ userId: farmer._id, userModel: 'User' }).lean();
  assert.equal(freshWallet.balance, 1.03);
});

test('applyBillToBooking does not waive sub-rupee shortfall when final bill exceeds advance', async () => {
  const { booking, bill } = await seedBookingAndBill({
    advancePaidAmount: 100.00,
    grandTotal: 100.50
  });

  const refunded = await applyBillToBooking(booking, bill);
  assert.equal(refunded, 0);

  const freshBooking = await Booking.findById(booking._id).lean();
  assert.equal(freshBooking.status, BOOKING_STATUS.WORK_DONE);
  assert.equal(freshBooking.paymentStatus, PAYMENT_STATUS.PARTIAL);
  assert.equal(freshBooking.balanceDue, 0.50);
});

test('applyOnlinePayment refunds excess when Razorpay ₹1 minimum exceeds sub-rupee balanceDue', async () => {
  const { farmer, booking, bill } = await seedBookingAndBill({
    advancePaidAmount: 100.00,
    grandTotal: 100.40,
    userBalance: 0
  });
  await Booking.updateOne(
    { _id: booking._id },
    { $set: { vendorBillId: bill._id, balanceDue: 0.40, paymentStatus: PAYMENT_STATUS.PARTIAL } }
  );

  const res = await applyOnlinePayment(booking._id, {
    amount: 1.00,
    method: 'razorpay',
    paymentRef: 'pay_min_1rs'
  });

  assert.equal(res.completed, true);
  assert.equal(res.refunded, 0.60);

  const freshBooking = await Booking.findById(booking._id).lean();
  assert.equal(freshBooking.status, BOOKING_STATUS.COMPLETED);
  assert.equal(freshBooking.paymentStatus, PAYMENT_STATUS.SUCCESS);
  assert.equal(freshBooking.balanceDue, 0);
  assert.equal(freshBooking.refundedAmount, 0.60);

  const freshWallet = await Wallet.findOne({ userId: farmer._id, userModel: 'User' }).lean();
  assert.equal(freshWallet.balance, 0.60);
});

test('applyOnlinePayment does not mark COMPLETED if online payment leaves sub-rupee balanceDue', async () => {
  const { booking, bill } = await seedBookingAndBill({
    advancePaidAmount: 90.00,
    grandTotal: 100.50
  });
  await Booking.updateOne(
    { _id: booking._id },
    { $set: { vendorBillId: bill._id, balanceDue: 10.50, paymentStatus: PAYMENT_STATUS.PARTIAL } }
  );

  const res = await applyOnlinePayment(booking._id, {
    amount: 10.00,
    method: 'wallet',
    paymentRef: 'WALLET_PARTIAL'
  });

  assert.equal(res.completed, false);
  const freshBooking = await Booking.findById(booking._id).lean();
  assert.equal(freshBooking.status, BOOKING_STATUS.WORK_DONE);
  assert.equal(freshBooking.paymentStatus, PAYMENT_STATUS.PARTIAL);
  assert.equal(freshBooking.balanceDue, 0.50);
});

test('refundToWallet idempotently refunds remaining unused advance on a completed booking', async () => {
  const s1 = await seedBookingAndBill({
    advancePaidAmount: 1.03,
    grandTotal: 0.50,
    status: BOOKING_STATUS.COMPLETED,
    userBalance: 0
  });

  const first = await refundToWallet(s1.booking, { amount: 0.53, reason: 'Correction: refund of unused advance' });
  assert.equal(first, 0.53);
  assert.equal((await Wallet.findOne({ userId: s1.farmer._id, userModel: 'User' }).lean()).balance, 0.53);
  assert.equal((await User.findById(s1.farmer._id).lean()).wallet.balance, 0.53);

  // Calling again with stale booking object (refundedAmount: 0) is rejected by CAS
  const staleCopy = { ...s1.booking.toObject(), refundedAmount: 0 };
  const second = await refundToWallet(staleCopy, { amount: 0.53, reason: 'Correction: refund of unused advance' });
  assert.equal(second, 0);
  assert.equal((await Wallet.findOne({ userId: s1.farmer._id, userModel: 'User' }).lean()).balance, 0.53);
});
