'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Booking = require('../models/Booking');
const User = require('../models/User');
const VendorBill = require('../models/VendorBill');
const { BOOKING_STATUS, PAYMENT_STATUS } = require('../utils/constants');
const { applyClaimedPayment } = require('../services/bookingSettlementService');
const vendorWalletRoutes = require('../routes/vendor-routes/vendorWallet.routes');

let mongod;
let seq = 9500000000;
const oid = () => new mongoose.Types.ObjectId();

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

async function seed(extra = {}) {
  const farmer = await User.create({ name: 'F', phone: String(seq++) });
  return Booking.create({
    bookingNumber: `PC${seq}`, userId: farmer._id, serviceName: 'Tractor', serviceCategory: 'Machinery', serviceId: oid(),
    scheduledDate: new Date(), status: BOOKING_STATUS.CONFIRMED, paymentStatus: PAYMENT_STATUS.PENDING, finalAmount: 500,
    processedPaymentIds: ['pay_1'], ...extra
  });
}
const args = { amount: 500, method: 'razorpay', paymentRef: 'pay_1' };

test('a failure before any money is recorded releases the claim, and the retry applies it once', async () => {
  const b = await seed();
  const realSave = Booking.prototype.save;
  Booking.prototype.save = async function () { throw new Error('db blip'); };
  try {
    await assert.rejects(applyClaimedPayment(b._id, 'pay_1', args), /db blip/);
  } finally {
    Booking.prototype.save = realSave;
  }
  let fresh = await Booking.findById(b._id);
  assert.deepEqual(fresh.processedPaymentIds, []);
  assert.equal(fresh.advancePaidAmount, 0);

  // retry: claim again, apply
  await Booking.updateOne({ _id: b._id }, { $push: { processedPaymentIds: 'pay_1' } });
  await applyClaimedPayment(b._id, 'pay_1', args);
  fresh = await Booking.findById(b._id);
  assert.equal(fresh.advancePaidAmount, 500);
  assert.equal(fresh.paymentStatus, PAYMENT_STATUS.SUCCESS);
});

test('a failure after the money was recorded keeps the claim so the amount is never added twice', async () => {
  const vendorId = oid();
  const bill = await VendorBill.create({ bookingId: oid(), vendorId, grandTotal: 500, vendorTotalEarning: 400, status: 'generated' });
  const b = await seed({ status: BOOKING_STATUS.WORK_DONE, vendorId, vendorBillId: bill._id, finalAmount: 500, balanceDue: 500 });
  const realFind = VendorBill.findById;
  VendorBill.findById = () => { throw new Error('boom after save'); };
  try {
    await assert.rejects(applyClaimedPayment(b._id, 'pay_1', args), /boom after save/);
  } finally {
    VendorBill.findById = realFind;
  }
  const fresh = await Booking.findById(b._id);
  assert.equal(fresh.advancePaidAmount, 500);
  assert.deepEqual(fresh.processedPaymentIds, ['pay_1']);
});

test('the vendor cash-collection route no longer exists', () => {
  const paths = vendorWalletRoutes.stack.filter((l) => l.route).map((l) => l.route.path);
  assert.ok(paths.includes('/wallet/settlement'));
  assert.ok(!paths.includes('/wallet/cash-collection'));
});
