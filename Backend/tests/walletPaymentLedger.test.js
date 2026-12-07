'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Booking = require('../models/Booking');
const User = require('../models/User');
const Wallet = require('../models/Wallet');
const { BOOKING_STATUS, PAYMENT_STATUS } = require('../utils/constants');
const { processWalletPayment } = require('../controllers/paymentControllers/paymentController');
const { getWalletBalance } = require('../controllers/userControllers/userWalletController');
const paymentRoutes = require('../routes/payment-routes/payment.routes');

let mongod;
let phoneSeq = 9600000000;

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const call = async (fn, req) => {
  let out = { status: 200, body: null };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  await fn({ app: { get: () => null }, ...req }, res);
  return out;
};

async function seed(balance, finalAmount) {
  const farmer = await User.create({ name: 'F', phone: String(phoneSeq++), wallet: { balance } });
  await Wallet.create({ userId: farmer._id, userModel: 'User', balance });
  const booking = await Booking.create({
    bookingNumber: `WP${phoneSeq}`, userId: farmer._id, serviceName: 'Tractor', serviceCategory: 'Machinery',
    scheduledDate: new Date(), status: BOOKING_STATUS.CONFIRMED, paymentStatus: PAYMENT_STATUS.PENDING, finalAmount,
    serviceId: new mongoose.Types.ObjectId()
  });
  return { farmer, booking };
}

test('wallet payment debits the Wallet collection and the wallet screen does not restore it', async () => {
  const { farmer, booking } = await seed(1000, 400);
  const r = await call(processWalletPayment, { user: { id: String(farmer._id) }, body: { bookingId: String(booking._id) } });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  assert.equal((await Wallet.findOne({ userId: farmer._id, userModel: 'User' })).balance, 600);
  assert.equal((await User.findById(farmer._id)).wallet.balance, 600);

  const screen = await call(getWalletBalance, { user: { id: String(farmer._id) } });
  assert.equal(screen.body.data.balance, 600);
  assert.equal((await User.findById(farmer._id)).wallet.balance, 600);
  assert.equal((await Booking.findById(booking._id)).paymentStatus, PAYMENT_STATUS.SUCCESS);
});

test('wallet payment refuses when the Wallet balance is too low and moves nothing', async () => {
  const { farmer, booking } = await seed(100, 400);
  const r = await call(processWalletPayment, { user: { id: String(farmer._id) }, body: { bookingId: String(booking._id) } });
  assert.equal(r.status, 400);
  assert.equal((await Wallet.findOne({ userId: farmer._id, userModel: 'User' })).balance, 100);
  assert.notEqual((await Booking.findById(booking._id)).paymentStatus, PAYMENT_STATUS.SUCCESS);
  assert.equal((await Booking.findById(booking._id)).paymentLockAt, null);
});

test('the farmer refund endpoint no longer exists', () => {
  const paths = paymentRoutes.stack.filter((l) => l.route).map((l) => l.route.path);
  assert.ok(paths.includes('/wallet'));
  assert.ok(!paths.includes('/refund'));
});
