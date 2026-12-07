'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Booking = require('../models/Booking');
const User = require('../models/User');
const Wallet = require('../models/Wallet');
const WalletTransaction = require('../models/WalletTransaction');
const { BOOKING_STATUS, PAYMENT_STATUS } = require('../utils/constants');
const { getPlatformEarning, getVendorEarning } = require('../utils/vendorPayout');
const { platformEarningStages } = require('../utils/platformEarningStages');
const { ensureBill, refundToWallet } = require('../services/bookingSettlementService');

let mongod;
let seq = 9200000000;
const oid = () => new mongoose.Types.ObjectId();

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const settings = { bookingCommissionPercentage: 10, rentalGstPercentage: 5 };

async function mkBooking(extra) {
  const farmer = await User.create({ name: 'F', phone: String(seq++), wallet: { balance: 0 } });
  const b = await Booking.create({
    bookingNumber: `EF${seq++}`, userId: farmer._id, vendorId: oid(), serviceId: oid(), serviceName: 'T', serviceCategory: 'M',
    scheduledDate: new Date(), status: BOOKING_STATUS.COMPLETED, completedAt: new Date(), ...extra
  });
  return { farmer, b };
}

test('with no bill, earnings are split exactly as the bill would have been (GST, travel and platform fee handled)', async () => {
  // 1000 service + 50 GST(5%) + 100 travel + 40 platform fee = 1190
  const { b } = await mkBooking({ finalAmount: 1190, travelCharge: 100, platformFee: 40, paymentStatus: PAYMENT_STATUS.SUCCESS });
  const noBillVendor = getVendorEarning(null, b, settings);
  const noBillPlatform = getPlatformEarning(null, b, settings);
  assert.equal(noBillVendor, 1000);            // 900 (90% of 1000) + 100 travel
  assert.equal(noBillPlatform, 140);           // 100 commission + 40 platform fee, GST (50) excluded
  assert.equal(noBillVendor + noBillPlatform + 50, 1190);

  // and it equals what ensureBill really produces for the same booking
  const SettingsModel = require('../models/Settings');
  await SettingsModel.create({ type: 'global', bookingCommissionPercentage: 10, rentalGstPercentage: 5 });
  const bill = await ensureBill(b);
  assert.equal(getVendorEarning(bill, b, settings), noBillVendor);
  assert.equal(getPlatformEarning(bill, b, settings), noBillPlatform);

  // the dashboard pipeline agrees for a booking with no bill
  const { b: b2 } = await mkBooking({ finalAmount: 1190, travelCharge: 100, platformFee: 40, paymentStatus: PAYMENT_STATUS.SUCCESS });
  const rows = await Booking.aggregate([{ $match: { _id: b2._id } }, ...platformEarningStages(settings)]);
  assert.equal(rows[0].platformEarning, 140);
});

test('a refund moves the Wallet and User balances together and writes a wallet-statement row once', async () => {
  const { farmer, b } = await mkBooking({
    status: BOOKING_STATUS.CANCELLED, paymentStatus: PAYMENT_STATUS.SUCCESS, paymentMethod: 'razorpay', advancePaidAmount: 500, finalAmount: 500
  });
  await Wallet.create({ userId: farmer._id, userModel: 'User', balance: 100 });
  await User.updateOne({ _id: farmer._id }, { $set: { 'wallet.balance': 100 } });

  const first = await refundToWallet(b, { amount: 200, reason: 'Partial refund' });
  assert.equal(first, 200);
  assert.equal((await Wallet.findOne({ userId: farmer._id, userModel: 'User' })).balance, 300);
  assert.equal((await User.findById(farmer._id)).wallet.balance, 300);
  let rows = await WalletTransaction.find({ reason: 'refund', referenceId: String(b._id) });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount, 200);
  assert.equal(rows[0].status, 'completed');

  const second = await refundToWallet(await Booking.findById(b._id));
  assert.equal(second, 300);
  assert.equal((await Wallet.findOne({ userId: farmer._id, userModel: 'User' })).balance, 600);
  rows = await WalletTransaction.find({ reason: 'refund', referenceId: String(b._id) });
  assert.equal(rows.length, 2);
  assert.equal((await Booking.findById(b._id)).paymentStatus, PAYMENT_STATUS.REFUNDED);

  assert.equal(await refundToWallet(await Booking.findById(b._id)), 0);   // nothing left, nothing credited
  assert.equal((await Wallet.findOne({ userId: farmer._id, userModel: 'User' })).balance, 600);
});

test('if the wallet credit fails, the refund is not left recorded on the booking', async () => {
  const { farmer, b } = await mkBooking({
    status: BOOKING_STATUS.CANCELLED, paymentStatus: PAYMENT_STATUS.SUCCESS, paymentMethod: 'razorpay', advancePaidAmount: 400, finalAmount: 400
  });
  const real = WalletTransaction.create;
  WalletTransaction.create = async () => { throw new Error('ledger down'); };
  try {
    await assert.rejects(refundToWallet(b), /ledger down/);
  } finally {
    WalletTransaction.create = real;
  }
  const fresh = await Booking.findById(b._id);
  assert.equal(fresh.refundedAmount, 0);
  assert.equal(fresh.paymentStatus, PAYMENT_STATUS.SUCCESS);
  assert.ok(farmer);
  // and a retry then works
  assert.equal(await refundToWallet(await Booking.findById(b._id)), 400);
});
