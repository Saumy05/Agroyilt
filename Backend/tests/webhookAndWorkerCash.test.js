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
const { BOOKING_STATUS, PAYMENT_STATUS, BILL_STATUS } = require('../utils/constants');
const { razorpayWebhook } = require('../controllers/commonControllers/webhookController');
const { confirmCashCollection } = require('../controllers/bookingControllers/cashCollectionController');
const jobRoutes = require('../routes/worker-routes/job.routes');

let mongod;
let seq = 9400000000;
const oid = () => new mongoose.Types.ObjectId();

test.before(async () => {
  delete process.env.RAZORPAY_WEBHOOK_SECRET;
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const call = async (fn, req) => {
  const out = { status: 200, body: null };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; }, send(b) { out.body = b; return this; } };
  await fn({ app: { get: () => null }, headers: {}, ...req }, res);
  return out;
};

async function seed(extra = {}) {
  const farmer = await User.create({ name: 'F', phone: String(seq++) });
  const vendor = await Vendor.create({
    name: 'V', phone: String(seq++), email: `v${seq}@t.local`, approvalStatus: 'approved', isActive: true,
    aadhar: { number: '123456789012', document: 'https://x/f.jpg', backDocument: 'https://x/b.jpg' }, wallet: { earnings: 0, dues: 0 }
  });
  const booking = await Booking.create({
    bookingNumber: `WW${seq}`, userId: farmer._id, vendorId: vendor._id, serviceId: oid(), serviceName: 'Tractor', serviceCategory: 'M',
    scheduledDate: new Date(), status: BOOKING_STATUS.CONFIRMED, paymentStatus: PAYMENT_STATUS.PENDING, finalAmount: 500, ...extra
  });
  return { farmer, vendor, booking };
}

test('a captured booking payment is applied by the webhook and no second vendor ledger is credited', async () => {
  const { vendor, booking } = await seed();
  const r = await call(razorpayWebhook, {
    body: { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_wh1', amount: 50000, notes: { bookingId: String(booking._id) } } } } }
  });
  assert.equal(r.status, 200);
  const fresh = await Booking.findById(booking._id);
  assert.equal(fresh.advancePaidAmount, 500);
  assert.equal(fresh.paymentStatus, PAYMENT_STATUS.SUCCESS);
  assert.equal(await Wallet.countDocuments({ userId: vendor._id, userModel: 'Vendor' }), 0);

  // the same delivery again changes nothing
  const again = await call(razorpayWebhook, {
    body: { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_wh1', amount: 50000, notes: { bookingId: String(booking._id) } } } } }
  });
  assert.equal(again.status, 200);
  assert.equal((await Booking.findById(booking._id)).advancePaidAmount, 500);
});

test('worker cash collection on a vendor booking takes only the balance after the advance, once', async () => {
  const workerId = oid();
  const { vendor, booking } = await seed({
    status: BOOKING_STATUS.WORK_DONE, paymentStatus: PAYMENT_STATUS.PARTIAL, paymentMethod: 'razorpay', advancePaidAmount: 200,
    balanceDue: 300, paymentOtp: '4321', customerConfirmationOTP: '4321', workerId
  });
  await VendorBill.create({
    bookingId: booking._id, vendorId: vendor._id, grandTotal: 500, vendorServiceEarning: 450, vendorTotalEarning: 450,
    companyRevenue: 50, status: BILL_STATUS.GENERATED
  });
  const req = { params: { id: String(booking._id) }, body: { otp: '4321' }, user: { id: String(workerId) }, userRole: 'WORKER' };

  const first = await call(confirmCashCollection, req);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const v = await Vendor.findById(vendor._id);
  assert.equal(v.wallet.dues, 300);
  assert.equal(v.wallet.earnings, 450);
  assert.equal((await Booking.findById(booking._id)).status, BOOKING_STATUS.COMPLETED);

  const second = await call(confirmCashCollection, req);
  assert.equal(second.status, 409);
  const v2 = await Vendor.findById(vendor._id);
  assert.equal(v2.wallet.dues, 300);
  assert.equal(v2.wallet.earnings, 450);
});

test('the worker collect route now runs the shared cash handler', () => {
  const layer = jobRoutes.stack.find((l) => l.route && l.route.path === '/jobs/:id/payment/collect');
  assert.ok(layer);
  const handlers = layer.route.stack.map((s) => s.handle);
  assert.ok(handlers.includes(confirmCashCollection));
});
