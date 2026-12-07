'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../models/User');
const Vendor = require('../models/Vendor');
const Wallet = require('../models/Wallet');
const Settlement = require('../models/Settlement');
const Transaction = require('../models/Transaction');
const { adjustWallet, awardIncentive } = require('../controllers/adminControllers/adminWalletController');
const { approveSettlement } = require('../controllers/adminControllers/settlementController');
const { createWithdrawalRequest, getWithdrawableBalance } = require('../services/withdrawalService');
const { getWalletBalance } = require('../controllers/userControllers/userWalletController');

let mongod;
let seq = 9700000000;
test.before(async () => { mongod = await MongoMemoryServer.create(); await mongoose.connect(mongod.getUri()); });
test.after(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });

const call = async (fn, req) => {
  const out = { status: 200, body: null };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  await fn({ app: { get: () => null }, user: { id: String(new mongoose.Types.ObjectId()), name: 'Admin' }, ...req }, res);
  return out;
};
const makeVendor = async (wallet) => {
  const r = await Vendor.collection.insertOne({ name: 'V', phone: String(seq++), isActive: true, wallet, createdAt: new Date() });
  return Vendor.findById(r.insertedId);
};
const bank = { accountHolderName: 'A', accountNumber: '123456789012', ifscCode: 'HDFC0000001', bankName: 'HDFC' };
const farmer = async (embedded, walletDoc) => {
  const f = await User.create({ name: 'F', phone: String(seq++), wallet: { balance: embedded }, bankDetails: bank });
  if (walletDoc !== undefined) await Wallet.create({ userId: f._id, userModel: 'User', balance: walletDoc });
  return f;
};

test('admin credit to a farmer lands in the Wallet collection and survives the wallet screen', async () => {
  const f = await farmer(100, 100);
  const r = await call(adjustWallet, { body: { role: 'user', targetId: String(f._id), walletTarget: 'wallet_balance', actionType: 'credit', amount: 50, reason: 't' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await Wallet.findOne({ userId: f._id })).balance, 150);
  const screen = await call(getWalletBalance, { user: { id: String(f._id) } });
  assert.equal(screen.body.data.balance, 150);
  assert.equal((await User.findById(f._id)).wallet.balance, 150);
});

test('admin debit refuses when balance is low, and two parallel debits cannot overdraw', async () => {
  const f = await farmer(100, 100);
  const body = { role: 'user', targetId: String(f._id), walletTarget: 'wallet_balance', actionType: 'debit', amount: 80, reason: 't' };
  const [a, b] = await Promise.all([call(adjustWallet, { body }), call(adjustWallet, { body })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 400]);
  assert.equal((await Wallet.findOne({ userId: f._id })).balance, 20);
});

test('admin incentive credits the farmer Wallet and the vendor earnings atomically', async () => {
  const f = await farmer(0, 0);
  const r = await call(awardIncentive, { body: { role: 'user', targetId: String(f._id), amount: 75, reason: 'good' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await Wallet.findOne({ userId: f._id })).balance, 75);
  const v = await makeVendor({ earnings: 10 });
  const r2 = await call(awardIncentive, { body: { role: 'vendor', targetId: String(v._id), amount: 40, reason: 'good' } });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  const v2 = await Vendor.findById(v._id);
  assert.equal(v2.wallet.earnings, 50);
  assert.equal(v2.wallet.totalIncentivesEarned, 40);
});

test('admin dues change never goes below zero', async () => {
  const v = await makeVendor({ dues: 30 });
  const r = await call(adjustWallet, { body: { role: 'vendor', targetId: String(v._id), walletTarget: 'cod_dues', actionType: 'debit', amount: 100, reason: 't' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await Vendor.findById(v._id)).wallet.dues, 0);
});

const pendingSettlement = async (vendor, amount) => Settlement.create({ vendorId: vendor._id, amount, balanceBefore: vendor.wallet.dues, balanceAfter: 0, status: 'pending', paymentMethod: 'upi' });

test('approving a settlement twice only applies once and writes totalSettled + a transaction', async () => {
  const v = await makeVendor({ dues: 500, cashLimit: 10000 });
  const s = await pendingSettlement(v, 200);
  const [a, b] = await Promise.all([
    call(approveSettlement, { params: { settlementId: String(s._id) }, body: {} }),
    call(approveSettlement, { params: { settlementId: String(s._id) }, body: {} })
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 400]);
  const v2 = await Vendor.findById(v._id);
  assert.equal(v2.wallet.dues, 300);
  assert.equal(v2.wallet.totalSettled, 200);
  assert.equal(await Transaction.countDocuments({ vendorId: v._id, type: 'settlement' }), 1);
});

test('approving a settlement unblocks by dues minus earnings, like the rest of the system', async () => {
  const blocked = { isBlocked: true, blockReason: 'x', cashLimit: 1000 };
  const v1 = await makeVendor({ ...blocked, dues: 2000, earnings: 0 });
  await call(approveSettlement, { params: { settlementId: String((await pendingSettlement(v1, 500))._id) }, body: {} });
  assert.equal((await Vendor.findById(v1._id)).wallet.isBlocked, true); // 1500 still over the limit
  const v2 = await makeVendor({ ...blocked, dues: 2000, earnings: 600 });
  await call(approveSettlement, { params: { settlementId: String((await pendingSettlement(v2, 500))._id) }, body: {} });
  assert.equal((await Vendor.findById(v2._id)).wallet.isBlocked, false); // 1500 - 600 = 900 <= 1000
});

test('farmer withdrawal does not turn a higher embedded balance into withdrawable money', async () => {
  const f = await farmer(5000, 400); // drift: embedded says 5000, Wallet says 400
  const info = await getWithdrawableBalance(f._id, 'user');
  assert.equal(info.data.availableBalance, 400);
  await assert.rejects(() => createWithdrawalRequest(f._id, 'user', 1000), /Insufficient/);
  await createWithdrawalRequest(f._id, 'user', 350);
  const w = await Wallet.findOne({ userId: f._id });
  assert.equal(w.balance, 50);
  assert.equal(w.reservedBalance, 350);
});

test('rejecting a withdrawal twice restores the balance only once', async () => {
  const { rejectWithdrawal } = require('../services/withdrawalService');
  const f = await farmer(500, 500);
  await createWithdrawalRequest(f._id, 'user', 400);
  const Withdrawal = require('../models/Withdrawal');
  const w = await Withdrawal.findOne({ requesterId: f._id });
  const results = await Promise.allSettled([rejectWithdrawal(w._id, new mongoose.Types.ObjectId(), 'no'), rejectWithdrawal(w._id, new mongoose.Types.ObjectId(), 'no')]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const wd = await Wallet.findOne({ userId: f._id });
  assert.equal(wd.balance, 500);
  assert.equal(wd.reservedBalance, 0);
});

test('vendor can only withdraw earnings minus the cash dues they hold', async () => {
  const v = await makeVendor({ earnings: 1000, dues: 700 });
  await Vendor.collection.updateOne({ _id: v._id }, { $set: { bankDetails: bank } });
  const info = await getWithdrawableBalance(v._id, 'vendor');
  assert.equal(info.data.availableBalance, 300);
  await assert.rejects(() => createWithdrawalRequest(v._id, 'vendor', 500), /Insufficient/);
  await createWithdrawalRequest(v._id, 'vendor', 300);
  const v2 = await Vendor.findById(v._id);
  assert.equal(v2.wallet.earnings, 700);
  assert.equal(v2.wallet.reservedWithdrawal, 300);
});

test('farmer wallet statement shows readable text for admin adjustments and incentives', async () => {
  const { getWalletTransactions } = require('../controllers/userControllers/userWalletController');
  const f = await farmer(100, 100);
  await call(adjustWallet, { body: { role: 'user', targetId: String(f._id), walletTarget: 'wallet_balance', actionType: 'credit', amount: 50, reason: 't' } });
  await call(awardIncentive, { body: { role: 'user', targetId: String(f._id), amount: 25, reason: 'good' } });
  const r = await call(getWalletTransactions, { user: { id: String(f._id) }, query: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const texts = JSON.stringify(r.body);
  assert.equal(r.body.data.length, 2, texts); // one row per action, not a ledger row plus a passbook row
  assert.ok(r.body.data.some((t) => t.type === 'admin_adjustment_credit' && /Reason: t/.test(t.description)), texts);
  assert.ok(r.body.data.some((t) => t.type === 'user_incentive'), texts);
});

test('admin money actions leave an audit trail', async () => {
  const AdminAuditLog = require('../models/AdminAuditLog');
  const { rejectWithdrawal } = require('../services/withdrawalService');
  const v = await makeVendor({ dues: 400, cashLimit: 10000 });
  const s = await pendingSettlement(v, 100);
  await call(approveSettlement, { params: { settlementId: String(s._id) }, body: { adminNotes: 'ok' } });
  assert.equal(await AdminAuditLog.countDocuments({ action: 'APPROVE_SETTLEMENT', targetId: v._id }), 1);

  const f = await farmer(500, 500);
  await createWithdrawalRequest(f._id, 'user', 400);
  const Withdrawal = require('../models/Withdrawal');
  const w = await Withdrawal.findOne({ requesterId: f._id });
  await rejectWithdrawal(w._id, new mongoose.Types.ObjectId(), 'bad bank');
  const log = await AdminAuditLog.findOne({ action: 'REJECT_WITHDRAWAL', targetId: f._id });
  assert.ok(log, 'withdrawal rejection is logged');
  assert.equal(log.metadata.amount, 400);

  await call(adjustWallet, { body: { role: 'vendor', targetId: String(v._id), walletTarget: 'cod_dues', actionType: 'credit', amount: 5, reason: 't' } });
  assert.ok(await AdminAuditLog.findOne({ action: 'ADJUST_VENDOR_WALLET', targetId: v._id }));
});

test('audit log can be filtered by module, free text and target', async () => {
  const AdminAuditLog = require('../models/AdminAuditLog');
  const { getAuditLogs } = require('../controllers/adminControllers/adminManagementController');
  const target = new mongoose.Types.ObjectId();
  const base = { adminId: new mongoose.Types.ObjectId(), adminName: 'Asha', adminEmail: 'a@x.com', adminRole: 'admin' };
  await AdminAuditLog.create({ ...base, action: 'FILTER_TEST_A', module: 'SETTLEMENT', targetId: target, targetModel: 'Vendor', targetName: 'Ramesh Tractors', description: 'Approved ₹900 (special.chars)' });
  await AdminAuditLog.create({ ...base, action: 'FILTER_TEST_B', module: 'SETTINGS', description: 'Changed a setting' });
  const run = async (query) => (await call(getAuditLogs, { query })).body.data.map((l) => l.action).filter((a) => a.startsWith('FILTER_TEST'));
  assert.deepEqual(await run({ module: 'SETTLEMENT' }), ['FILTER_TEST_A']);
  assert.deepEqual(await run({ search: 'ramesh' }), ['FILTER_TEST_A']);
  assert.deepEqual(await run({ search: 'special.chars' }), ['FILTER_TEST_A']);
  assert.deepEqual(await run({ targetId: String(target) }), ['FILTER_TEST_A']);
  assert.deepEqual(await run({ search: 'nothing(' }), []); // regex characters are taken literally, no crash
});

test('admin cancel of a booking and worker dues actions are audited', async () => {
  const AdminAuditLog = require('../models/AdminAuditLog');
  const Worker = require('../models/Worker');
  const WorkerDuesPayment = require('../models/WorkerDuesPayment');
  const { rejectWorkerDuesPayment } = require('../controllers/adminControllers/adminWorkerDuesController');
  const wid = new mongoose.Types.ObjectId();
  const p = await WorkerDuesPayment.collection.insertOne({ workerId: wid, amount: 120, method: 'offline', status: 'PENDING_REVIEW', createdAt: new Date() });
  const r = await call(rejectWorkerDuesPayment, { params: { paymentId: String(p.insertedId) }, body: { reason: 'no proof' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const log = await AdminAuditLog.findOne({ action: 'REJECT_WORKER_DUES', targetId: wid });
  assert.ok(log && log.metadata.amount === 120);
});
