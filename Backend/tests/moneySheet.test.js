'use strict';

/**
 * Admin payment cards: each figure is the total of its sheet, and worker commission and the online platform fee
 * are part of revenue.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Worker = require('../models/Worker');
const User = require('../models/User');
const Vendor = require('../models/Vendor');
const VendorBill = require('../models/VendorBill');
const Transaction = require('../models/Transaction');
const WalletTransaction = require('../models/WalletTransaction');
const RegistrationFeePayment = require('../models/RegistrationFeePayment');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const { settleAssignment } = require('../services/workerSettlementService');
const { recordAdminPayout } = require('../services/workerPayoutService');
const { getSheet, CARDS } = require('../services/moneySheetService');
const { getFinancialOverview } = require('../services/financialAnalyticsService');
const tc = require('../controllers/adminControllers/adminTransactionController');

let mongod;
let seq = 9700000000;
const oid = () => new mongoose.Types.ObjectId();

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all([Transaction.init(), WalletTransaction.init()]);
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const workerJob = async (worker, farmer, paymentMethod, fee) => {
  const parent = await WorkerBookingRequest.collection.insertOne({
    farmerId: farmer._id, workTitle: 'Harvesting', paymentMethod, paymentStatus: paymentMethod === 'cash' ? 'pending' : 'success',
    bookingType: 'HOURLY', durationMinutes: 60, status: 'confirmed', createdAt: new Date(), auditLog: [],
    financialSnapshot: { platformChargeRate: fee, platformChargeAmount: fee }
  });
  const a = await IndWorkerAssignment.collection.insertOne({
    parentRequestId: parent.insertedId, farmerId: farmer._id, workerId: worker._id, bookingType: 'HOURLY',
    agreedRate: 100, grossAmount: 100, commissionRate: 10, commissionAmount: 10, netEarning: 90, travelCharge: 0,
    paymentMethod, isCashBooking: paymentMethod === 'cash', cashPlatformFee: null, cashDays: [], dailyLogs: [], auditLog: [],
    assignmentStatus: 'CONFIRMED', completionStatus: 'OTP_VERIFIED', settlementStatus: 'PENDING', workStatus: 'SUBMITTED',
    workStartedAt: new Date(), createdAt: new Date()
  });
  const res = await settleAssignment(a.insertedId, { useStoredAmounts: true });
  assert.ifError(res.error);
};

test('cards count worker commission and both kinds of platform fee, and match their sheets', async () => {
  const farmer = await User.create({ name: 'Farmer', phone: String(seq++) });
  const worker = await Worker.create({ name: 'Anuj', phone: String(seq++), workerType: 'WORKER', approvalStatus: 'approved', isActive: true, skills: ['Harvesting'] });
  const vendor = await Vendor.create({
    name: 'V', businessName: 'Biz', phone: String(seq++), email: `v${seq}@t.local`, approvalStatus: 'approved', isActive: true,
    aadhar: { number: '123456789012', document: 'https://x/f.jpg', backDocument: 'https://x/b.jpg' }, wallet: { earnings: 300, dues: 0 }
  });
  await workerJob(worker, farmer, 'online', 4);   // commission 10, platform fee 4 paid online
  await workerJob(worker, farmer, 'cash', 4);     // commission 10, platform fee 4 collected in cash
  await VendorBill.create({ bookingId: oid(), vendorId: vendor._id, grandTotal: 500, totalGST: 0, companyRevenue: 50, vendorTotalEarning: 450, status: 'paid', paidAt: new Date() });
  await RegistrationFeePayment.create({ accountId: worker._id, roleModel: 'Worker', role: 'WORKER', mobileNumberNormalized: worker.phone, payerName: 'Anuj', amount: 50, status: 'PAID', paidAt: new Date() });
  await recordAdminPayout({ workerId: worker._id, amount: 20, paymentMethod: 'cash', requestId: 'p1' });

  const { data } = await getFinancialOverview({});
  assert.equal(data.workerCommission, 20);
  assert.equal(data.vendorCommission, 50);
  assert.equal(data.totalPlatformFees, 58);                // 4 online + 4 cash + 50 registration
  assert.equal(data.totalRevenue, 128);
  assert.equal(data.totalWithdrawals, 20);
  assert.equal(data.totalWorkerEarningsCredited, 90);
  // 90 earned online − 14 (cash commission + fee) − 20 paid out
  assert.equal(data.workersOwed, 56);
  assert.equal(data.vendorsOwed, 300);
  assert.equal(data.userFarmerPlatformFees + data.vendorPlatformFees + data.workerPlatformFees, data.totalRevenue);

  for (const key of Object.keys(CARDS)) {
    const sheet = await getSheet(key, {});
    const sum = Math.round(sheet.rows.reduce((s, r) => s + r.amount * 100, 0)) / 100;
    assert.equal(sum, sheet.total, key);
    if (data[key] !== undefined) assert.equal(data[key], sheet.total, key);
  }

  const fees = await getSheet('totalPlatformFees', {});
  assert.equal(fees.rows.length, 3);
  const commission = await getSheet('workerCommission', {});
  assert.deepEqual([...new Set(commission.rows.map(r => r.name))], ['Anuj']);

  assert.equal((await getSheet('totalRevenue', { role: 'worker' })).total, 70);     // 20 commission + 50 registration
  assert.equal((await getSheet('totalRevenue', { timeFilter: 'custom', startDate: '2020-01-01', endDate: '2020-01-31' })).total, 0);
});

test('an unknown card is a 404, including object property names', async () => {
  for (const card of ['nope', 'constructor']) {
    const out = { statusCode: 200 };
    const res = { status(c) { out.statusCode = c; return this; }, json() { return this; } };
    await tc.getCardSheet({ params: { card }, query: {} }, res);
    assert.equal(out.statusCode, 404, card);
  }
});
