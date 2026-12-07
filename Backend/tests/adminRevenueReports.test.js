'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Booking = require('../models/Booking');
const User = require('../models/User');
const Vendor = require('../models/Vendor');
const VendorBill = require('../models/VendorBill');
const Settlement = require('../models/Settlement');
const { BOOKING_STATUS, PAYMENT_STATUS, BILL_STATUS } = require('../utils/constants');
const { getFinanceOverview, getCODReport } = require('../controllers/adminControllers/reportController');
const { getRevenueReport } = require('../controllers/adminControllers/adminReportController');

let mongod;
let seq = 9300000000;
const oid = () => new mongoose.Types.ObjectId();

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const call = async (fn, req = {}) => {
  const out = { status: 200, body: null };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; }, send(b) { out.body = b; return this; } };
  await fn({ query: {}, user: {}, ...req }, res);
  return out;
};

test('admin money reports count cash and online bookings and read the real vendor wallet', async () => {
  const farmer = await User.create({ name: 'F', phone: String(seq++) });
  const vendor = await Vendor.create({
    name: 'V', businessName: 'Biz', phone: String(seq++), email: `v${seq}@t.local`, approvalStatus: 'approved', isActive: true,
    aadhar: { number: '123456789012', document: 'https://x/f.jpg', backDocument: 'https://x/b.jpg' },
    wallet: { earnings: 1275, dues: 500 }
  });
  const serviceId = oid();
  await mongoose.connection.collection('services').insertOne({ _id: serviceId, title: 'Tractor' });
  const mk = async (grand, company, gst, earning, paymentStatus, paymentMethod, cashCollected) => {
    const b = await Booking.create({
      bookingNumber: `AR${seq++}`, userId: farmer._id, vendorId: vendor._id, serviceId, serviceName: 'T', serviceCategory: 'M',
      scheduledDate: new Date(), status: BOOKING_STATUS.COMPLETED, completedAt: new Date(), finalAmount: grand, paymentStatus, paymentMethod, cashCollected
    });
    await VendorBill.create({ bookingId: b._id, vendorId: vendor._id, grandTotal: grand, totalGST: gst, companyRevenue: company, vendorTotalEarning: earning, status: BILL_STATUS.PAID });
  };
  await mk(1000, 150, 50, 850, PAYMENT_STATUS.SUCCESS, 'razorpay', false);            // online: platform keeps 100 after GST
  await mk(500, 75, 25, 425, PAYMENT_STATUS.COLLECTED_BY_VENDOR, 'cash', true);       // cash:   platform keeps 50 after GST
  await Settlement.create({ vendorId: vendor._id, amount: 200, balanceBefore: 500, balanceAfter: 300, paymentMethod: 'upi', status: 'pending' });

  const fin = await call(getFinanceOverview);
  assert.equal(fin.status, 200, JSON.stringify(fin.body));
  const rev = fin.body.data.revenue;
  assert.equal(rev.totalPlatformRevenue, 150);          // 100 + 50 (never just the platform fee, which is 0 here)
  assert.equal(rev.totalVendorEarnings, 1275);
  assert.equal(rev.totalTaxCollected, 75);
  // vendor net = 1275 earnings - 500 dues = 775 owed TO the vendor
  assert.equal(rev.totalPendingPayout, 775);
  assert.equal(fin.body.data.pendingSettlements.count, 1);
  assert.equal(fin.body.data.pendingSettlements.totalPendingAmount, 200);

  const trend = await call(getRevenueReport, { query: { period: 'monthly' } });
  const total = trend.body.data.revenueTrends.reduce((a, r) => ({ revenue: a.revenue + r.revenue, commission: a.commission + r.commission }), { revenue: 0, commission: 0 });
  assert.equal(total.revenue, 1500);
  assert.equal(total.commission, 150);
  assert.equal(trend.body.data.revenueByService.reduce((a, r) => a + r.revenue, 0), 1500);

  const cod = await call(getCODReport);
  const row = cod.body.data.find((r) => r.vendorName === 'Biz');
  assert.ok(row);
  assert.equal(row.walletBalance, 775);
  assert.equal(row.totalCashCollected, 500);
});

test('a vendor who holds more cash than they earned shows as owing the platform', async () => {
  const vendor = await Vendor.create({
    name: 'V2', businessName: 'Owes', phone: String(seq++), email: `v${seq}@t.local`, approvalStatus: 'approved', isActive: true,
    aadhar: { number: '123456789012', document: 'https://x/f.jpg', backDocument: 'https://x/b.jpg' },
    wallet: { earnings: 100, dues: 2100 }
  });
  const cod = await call(getCODReport);
  const row = cod.body.data.find((r) => r.vendorName === 'Owes');
  assert.ok(row);
  assert.equal(row.outstandingDues, 2000);
  assert.equal(row.riskLevel, 'MEDIUM');
  assert.ok(vendor);
});
