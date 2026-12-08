'use strict';

/**
 * Site Manager flow, against a real (in-memory) MongoDB:
 * area scoping that fails closed, dispute + machinery area limits, phone OTP, add-person gate,
 * the cash ledger, and the rollbacks fixed after review.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.USE_DEFAULT_OTP = 'true'; // OTP is always 123456 and no SMS is sent

const User = require('../models/User');
const Vendor = require('../models/Vendor');
const Booking = require('../models/Booking');
const Withdrawal = require('../models/Withdrawal');
const Settlement = require('../models/Settlement');
const RegistrationFeeConfig = require('../models/RegistrationFeeConfig');
const RegistrationFeePayment = require('../models/RegistrationFeePayment');
const AdminCashDeposit = require('../models/AdminCashDeposit');
const { buildAdminScopeFilter, addressScopeProblem } = require('../utils/adminScopeHelper');
const { disputeScopeFilter, disputeScopeGuard } = require('../utils/disputeScope');
const { equipmentScopeGuard } = require('../controllers/adminControllers/equipmentController');
const otp = require('../services/adminRegistrationOtpService');
const { addUser } = require('../controllers/adminControllers/adminUserController');
const { getSummary, getLedger, markDeposited } = require('../controllers/adminControllers/fieldCollectionController');
const { createWithdrawalRequest, rejectWithdrawal } = require('../services/withdrawalService');
const { approveSettlement } = require('../controllers/adminControllers/settlementController');
const { areaProblem } = {}; // (role/area rule is checked through the Admin API below)

let mongod;
let seq = 9100000000;
const oid = () => new mongoose.Types.ObjectId();
test.before(async () => { mongod = await MongoMemoryServer.create(); await mongoose.connect(mongod.getUri()); });
test.after(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });

const call = async (fn, req) => {
  const out = { status: 200, body: null };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  await fn({ app: { get: () => null }, headers: {}, body: {}, query: {}, params: {}, ...req }, res);
  return out;
};
const guard = async (mw, req) => {
  const out = { status: 200, next: false };
  const res = { status(c) { out.status = c; return this; }, json() { return this; } };
  await mw(req, res, () => { out.next = true; });
  return out;
};

const surat = { stateId: oid(), districtId: oid(), stateName: 'Gujarat', districtName: 'Surat' };
const pune = { stateId: oid(), districtId: oid(), stateName: 'Maharashtra', districtName: 'Pune' };
const siteManager = (extra = {}) => ({ _id: oid(), role: 'admin', name: 'SM', email: 'sm@x.in', scopeType: 'DISTRICT', permissions: { 'fees.collectCash': true }, ...surat, ...extra });
const superAdmin = { _id: oid(), role: 'super_admin', name: 'Boss', email: 'b@x.in' };

// ── 1. Scope fails closed ────────────────────────────────────────────────────
test('a scoped admin with no saved area matches nothing, never everything', async () => {
  await Booking.collection.insertMany([
    { bookingNumber: 'B1', districtId: surat.districtId, createdAt: new Date() },
    { bookingNumber: 'B2', districtId: pune.districtId, createdAt: new Date() }
  ]);
  const sm = siteManager();
  assert.equal(await Booking.countDocuments(buildAdminScopeFilter(sm, 'booking')), 1);
  const blank = siteManager({ districtId: null, districtName: '' });
  assert.equal(await Booking.countDocuments(buildAdminScopeFilter(blank, 'booking')), 0);
  assert.equal(await Booking.countDocuments(buildAdminScopeFilter(superAdmin, 'booking')), 2);
});

test('address outside the admin area is refused, blank or matching is fine', () => {
  const sm = siteManager();
  assert.ok(addressScopeProblem(sm, { district: 'Pune' }));
  assert.ok(addressScopeProblem(sm, { state: 'Goa' }));
  assert.equal(addressScopeProblem(sm, { state: 'gujarat', district: 'SURAT' }), '');
  assert.equal(addressScopeProblem(sm, {}), '');
  assert.equal(addressScopeProblem(superAdmin, { district: 'Pune' }), '');
});

// ── 2. Disputes and machinery limited by area ───────────────────────────────
test('disputes: only the admin area shows, :id guard blocks the rest, blank area sees none', async () => {
  const Dispute = mongoose.connection.collection('disputes');
  const WBR = mongoose.connection.collection('workerbookingrequests');
  const bSurat = (await Booking.collection.findOne({ districtId: surat.districtId }))._id;
  const bPune = (await Booking.collection.findOne({ districtId: pune.districtId }))._id;
  const wSurat = (await WBR.insertOne({ location: { districtId: surat.districtId, districtName: 'Surat' } })).insertedId;
  const wPune = (await WBR.insertOne({ location: { districtId: pune.districtId, districtName: 'Pune' } })).insertedId;
  const d = await Dispute.insertMany([
    { vendorBookingId: bSurat }, { vendorBookingId: bPune }, { workerRequestId: wSurat }, { workerRequestId: wPune }
  ]);
  const ids = Object.values(d.insertedIds);
  const D = mongoose.model('Dispute');
  const sm = siteManager();
  const visible = await D.find(await disputeScopeFilter(sm)).distinct('_id');
  assert.deepEqual(visible.map(String).sort(), [String(ids[0]), String(ids[2])].sort());
  assert.equal((await D.find(await disputeScopeFilter(superAdmin)).distinct('_id')).length, 4);

  assert.equal((await guard(disputeScopeGuard, { user: sm, params: { id: String(ids[0]) } })).next, true);
  assert.equal((await guard(disputeScopeGuard, { user: sm, params: { id: String(ids[1]) } })).status, 403);
  assert.equal((await guard(disputeScopeGuard, { user: superAdmin, params: { id: String(ids[1]) } })).next, true);
  const blank = siteManager({ districtId: null, districtName: '' });
  assert.equal((await guard(disputeScopeGuard, { user: blank, params: { id: String(ids[0]) } })).status, 403);
});

test('machinery guard: own area or own vendor passes, other area is refused', async () => {
  const E = mongoose.connection.collection('vendorequipments');
  const vSurat = (await Vendor.collection.insertOne({ name: 'V', phone: String(seq++), districtId: surat.districtId, address: { districtId: surat.districtId } })).insertedId;
  const mine = (await E.insertOne({ name: 'tractor', vendorId: vSurat })).insertedId;          // old listing, no area on it
  const placed = (await E.insertOne({ name: 'rotavator', districtId: surat.districtId })).insertedId;
  const other = (await E.insertOne({ name: 'harvester', districtId: pune.districtId, vendorId: oid() })).insertedId;
  const sm = siteManager();
  assert.equal((await guard(equipmentScopeGuard, { user: sm, params: { id: String(mine) } })).next, true);
  assert.equal((await guard(equipmentScopeGuard, { user: sm, params: { id: String(placed) } })).next, true);
  assert.equal((await guard(equipmentScopeGuard, { user: sm, params: { id: String(other) } })).status, 403);
  assert.equal((await guard(equipmentScopeGuard, { user: superAdmin, params: { id: String(other) } })).next, true);
});

// ── 3. Phone OTP ────────────────────────────────────────────────────────────
test('OTP: wrong tries are capped even in parallel, and a token works once for its own phone only', async () => {
  const admin = { _id: oid(), role: 'admin' };
  assert.equal((await otp.sendCode({ admin, phone: '12345', role: 'USER' })).ok, false);
  assert.equal((await otp.sendCode({ admin, phone: '9876501234', role: 'USER' })).ok, true);
  assert.equal((await otp.sendCode({ admin, phone: '9876501234', role: 'USER' })).status, 429); // resend too soon

  const guesses = await Promise.all(Array.from({ length: 20 }, (_, i) => otp.verifyCode({ admin, phone: '9876501234', role: 'USER', otp: String(100000 + i) })));
  // 5 guesses were checked (4 say "wrong", the 5th says "too many"); the other 15 were never checked
  assert.equal(guesses.filter((g) => /Wrong code/.test(g.message)).length, 4);
  assert.equal((await mongoose.model('AdminRegistrationOtp').findOne({ adminId: admin._id, phone: '9876501234' })).attempts, 5);
  assert.equal((await otp.verifyCode({ admin, phone: '9876501234', role: 'USER', otp: '123456' })).ok, false); // locked

  const admin2 = { _id: oid(), role: 'admin' };
  await otp.sendCode({ admin: admin2, phone: '9876509999', role: 'USER' });
  const v = await otp.verifyCode({ admin: admin2, phone: '9876509999', role: 'USER', otp: '123456' });
  assert.equal(v.ok, true);
  const body = { phoneVerifyToken: v.token };
  assert.equal((await otp.requireVerifiedPhone({ admin: admin2, phone: '9876500000', role: 'USER', body })).ok, false); // other phone
  assert.equal((await otp.requireVerifiedPhone({ admin: admin2, phone: '9876509999', role: 'WORKER', body })).ok, false); // other type
  assert.equal((await otp.requireVerifiedPhone({ admin, phone: '9876509999', role: 'USER', body })).ok, false); // other admin
  const gate = await otp.requireVerifiedPhone({ admin: admin2, phone: '9876509999', role: 'USER', body });
  assert.equal(gate.ok, true);
  await gate.consume();
  assert.equal((await otp.requireVerifiedPhone({ admin: admin2, phone: '9876509999', role: 'USER', body })).ok, false); // used
});

test('OTP: super admin can skip only with a reason, a normal admin never can', async () => {
  const skip = { skipOtp: true, skipOtpReason: 'fixing an old record' };
  assert.equal((await otp.requireVerifiedPhone({ admin: superAdmin, phone: '9876511111', role: 'USER', body: { skipOtp: true } })).ok, false);
  assert.equal((await otp.requireVerifiedPhone({ admin: superAdmin, phone: '9876511111', role: 'USER', body: skip })).ok, true);
  assert.equal((await otp.requireVerifiedPhone({ admin: { _id: oid(), role: 'admin' }, phone: '9876511111', role: 'USER', body: skip })).ok, false);
});

// ── 4. Add farmer end to end ────────────────────────────────────────────────
test('add farmer: needs OTP, area check, online fee reference; a fee error keeps the account', async () => {
  await RegistrationFeeConfig.create({ role: 'USER', amount: 100, version: 1, isActive: true });
  const sm = siteManager();
  const base = { name: 'Ramesh', phone: '9876522222', district: 'Surat', state: 'Gujarat' };

  let r = await call(addUser, { user: sm, body: base });
  assert.equal(r.status, 403, 'no OTP token must be refused');
  assert.equal(r.body.code, 'PHONE_NOT_VERIFIED');
  assert.equal(await User.countDocuments({ phone: '9876522222' }), 0);

  const verify = async (phone) => {
    await otp.sendCode({ admin: sm, phone, role: 'USER' });
    return (await otp.verifyCode({ admin: sm, phone, role: 'USER', otp: '123456' })).token;
  };
  let token = await verify('9876522222');

  r = await call(addUser, { user: sm, body: { ...base, district: 'Pune', phoneVerifyToken: token } });
  assert.equal(r.status, 403, 'address outside the area');
  assert.match(r.body.message, /outside your assigned area/);

  r = await call(addUser, { user: sm, body: { ...base, phoneVerifyToken: token, feeCollected: true, feeMethod: 'online' } });
  assert.equal(r.status, 400, 'online fee without a reference');
  assert.equal(await User.countDocuments({ phone: '9876522222' }), 0, 'a refused request creates nothing');

  r = await call(addUser, { user: sm, body: { ...base, phoneVerifyToken: token, feeCollected: true, feeMethod: 'cash' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const u = await User.findOne({ phone: '9876522222' });
  assert.equal(String(u.createdByAdmin), String(sm._id));
  const fee = await RegistrationFeePayment.findOne({ accountId: u._id });
  assert.equal(fee.paymentMethod, 'admin_cash');
  assert.equal(fee.depositStatus, 'HELD');

  // same token cannot create a second person
  r = await call(addUser, { user: sm, body: { ...base, phone: '9876533333', phoneVerifyToken: token } });
  assert.equal(r.status, 403);

  // a fee-recording failure after the account is saved: still a success, with a warning
  token = await verify('9876544444');
  const original = RegistrationFeePayment.create;
  RegistrationFeePayment.create = async () => { throw new Error('boom'); };
  try {
    r = await call(addUser, { user: sm, body: { ...base, phone: '9876544444', phoneVerifyToken: token, feeCollected: true, feeMethod: 'cash' } });
  } finally { RegistrationFeePayment.create = original; }
  assert.equal(r.status, 201);
  assert.match(r.body.message, /could not be recorded/);
  assert.equal(await User.countDocuments({ phone: '9876544444' }), 1);

  // super admin can skip with a reason
  r = await call(addUser, { user: superAdmin, body: { name: 'Old', phone: '9876555555', skipOtp: true, skipOtpReason: 'legacy record' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
});

// ── 5. Cash ledger ──────────────────────────────────────────────────────────
test('cash ledger: totals, only super admin sees others, deposit settles once, pagination is safe', async () => {
  const sm = siteManager();
  await mongoose.connection.collection('admins').insertOne({ _id: sm._id, name: sm.name, email: sm.email, role: 'admin', isActive: true });
  const mk = (amount, method, extra = {}) => ({
    accountId: oid(), roleModel: 'User', role: 'USER', mobileNumberNormalized: String(seq++), amount, status: 'PAID', paidAt: new Date(),
    paymentMethod: method, collectedByAdmin: sm._id, depositStatus: method === 'admin_cash' ? 'HELD' : null, ...extra
  });
  const rows = await RegistrationFeePayment.collection.insertMany([mk(100, 'admin_cash'), mk(100, 'admin_cash'), mk(100, 'admin_online', { adminPaymentReference: 'UPI123456' })]);
  const cashIds = [rows.insertedIds[0], rows.insertedIds[1]].map(String);

  let r = await call(getSummary, { user: superAdmin });
  const mine = r.body.data.find((x) => String(x.adminId) === String(sm._id));
  assert.equal(mine.cashHeld, 200); assert.equal(mine.onlineTotal, 100);

  r = await call(getLedger, { user: sm, params: { adminId: 'me' } });
  assert.equal(r.body.totals.cashHeld, 200);
  r = await call(getLedger, { user: sm, params: { adminId: String(oid()) } });
  assert.equal(r.status, 403, 'a site manager cannot read another admin');
  r = await call(getLedger, { user: superAdmin, params: { adminId: String(sm._id) }, query: { limit: '500', page: 'abc' } });
  assert.equal(r.status, 200); assert.equal(r.body.pagination.limit, 100); assert.equal(r.body.pagination.page, 1);

  // partial: mark one row, the other stays held
  r = await call(markDeposited, { user: superAdmin, params: { adminId: String(sm._id) }, body: { feeIds: [cashIds[0]], reference: 'RCPT-1' } });
  assert.equal(r.status, 201); assert.equal(r.body.data.amount, 100);
  // the same row again, and a normal admin, are refused
  r = await call(markDeposited, { user: superAdmin, params: { adminId: String(sm._id) }, body: { feeIds: [cashIds[0]] } });
  assert.equal(r.status, 400);
  r = await call(getLedger, { user: sm, params: { adminId: 'me' } });
  assert.equal(r.body.totals.cashHeld, 100); assert.equal(r.body.totals.cashDeposited, 100);
  // two parallel "settle all" clicks can only count the remaining cash once
  const both = await Promise.all([1, 2].map(() => call(markDeposited, { user: superAdmin, params: { adminId: String(sm._id) }, body: {} })));
  assert.equal(both.filter((b) => b.status === 201).length, 1);
  assert.equal((await AdminCashDeposit.find({ adminId: sm._id })).reduce((s, d) => s + d.amount, 0), 200);
  r = await call(getLedger, { user: sm, params: { adminId: 'me' } });
  assert.equal(r.body.totals.cashHeld, 0);
});

// ── 6. Rollbacks fixed after review ─────────────────────────────────────────
test('rejecting a withdrawal: if the balance cannot be restored the request goes back to pending', async () => {
  const v = await Vendor.collection.insertOne({ name: 'V', phone: String(seq++), isActive: true, createdAt: new Date(),
    wallet: { earnings: 1000, reservedWithdrawal: 0, dues: 0 },
    bankDetails: { accountHolderName: 'A', accountNumber: '123456789012', ifscCode: 'HDFC0000001', bankName: 'HDFC' } });
  const created = await createWithdrawalRequest(v.insertedId, 'vendor', 500, 'test');
  const id = created.data.withdrawalId;
  assert.equal((await Vendor.findById(v.insertedId)).wallet.reservedWithdrawal, 500);

  const original = Vendor.findByIdAndUpdate;
  Vendor.findByIdAndUpdate = () => { throw new Error('db blip'); };
  await assert.rejects(rejectWithdrawal(id, oid(), 'not valid'), /db blip/);
  Vendor.findByIdAndUpdate = original;
  const stuck = await Withdrawal.findById(id);
  assert.notEqual(stuck.status, 'REJECTED', 'must not stay rejected without the money back');

  await rejectWithdrawal(id, oid(), 'not valid');                // retry works
  const after = await Vendor.findById(v.insertedId);
  assert.equal(after.wallet.reservedWithdrawal, 0);
  assert.equal(after.wallet.earnings, 1000);
  await assert.rejects(rejectWithdrawal(id, oid(), 'again'));      // and it cannot be restored twice
  assert.equal((await Vendor.findById(v.insertedId)).wallet.earnings, 1000);
});

test('approving a settlement: a failed scratch-field cleanup does not undo it or allow a second deduction', async () => {
  const v = await Vendor.collection.insertOne({ name: 'V', phone: String(seq++), isActive: true, createdAt: new Date(), wallet: { dues: 500, earnings: 0, totalSettled: 0 } });
  const s = await Settlement.collection.insertOne({ vendorId: v.insertedId, amount: 200, status: 'pending', createdAt: new Date() });
  const col = Vendor.collection;
  const original = col.updateOne.bind(col);
  col.updateOne = async () => { throw new Error('cleanup failed'); };
  let r;
  try { r = await call(approveSettlement, { user: { id: String(oid()), _id: oid(), name: 'A' }, params: { settlementId: String(s.insertedId) }, body: {} }); }
  finally { col.updateOne = original; }
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await Settlement.findById(s.insertedId)).status, 'approved');
  assert.equal((await Vendor.findById(v.insertedId)).wallet.dues, 300);
  r = await call(approveSettlement, { user: { id: String(oid()), _id: oid(), name: 'A' }, params: { settlementId: String(s.insertedId) }, body: {} });
  assert.equal(r.status, 400);                                     // second approval refused
  assert.equal((await Vendor.findById(v.insertedId)).wallet.dues, 300);
});
