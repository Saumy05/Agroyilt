'use strict';

/**
 * The admin sets a login PIN while adding a farmer / worker / vendor, and attaches Aadhaar photos for a worker.
 * The PIN is only accepted when the person's phone was verified by a real OTP (not skipped), and then they log in with it.
 */
process.env.USE_DEFAULT_OTP = 'true';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.JWT_REFRESH_SECRET = 'test-jwt-refresh-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../models/User');
const Worker = require('../models/Worker');
const Vendor = require('../models/Vendor');
const Team = require('../models/Team');
const Category = require('../models/Category');
const otp = require('../services/adminRegistrationOtpService');
const cloudinary = require('../services/cloudinaryService');
const { addUser } = require('../controllers/adminControllers/adminUserController');
const { addWorker } = require('../controllers/adminControllers/adminWorkerController');
const { addVendor } = require('../controllers/adminControllers/adminVendorController');
const userAuth = require('../controllers/userControllers/userAuthController');
const workerAuth = require('../controllers/workerControllers/workerAuthController');
const vendorAuth = require('../controllers/vendorControllers/vendorAuthController');

let mongod;
const oid = () => new mongoose.Types.ObjectId();
const boss = { _id: oid(), role: 'super_admin', name: 'Boss', email: 'b@x.in' };
const call = async (fn, req) => {
  const out = { status: 200, body: null };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  await fn({ app: { get: () => null }, headers: {}, body: {}, query: {}, params: {}, ...req }, res);
  return out;
};
const realUpload = cloudinary.uploadFile;
test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Vendor.init();
  await Category.create({ title: 'Tractor', status: 'active' });
  cloudinary.uploadFile = async (data, opts) => ({ success: true, url: `https://cdn/${opts.folder}/${Math.random().toString(36).slice(2)}.jpg` });
});
test.after(async () => { cloudinary.uploadFile = realUpload; await mongoose.disconnect(); if (mongod) await mongod.stop(); });

// A real OTP check (the super admin may also skip it; a PIN needs the real one)
const verified = async (phone, role) => {
  await otp.sendCode({ admin: boss, phone, role });
  return { phoneVerifyToken: (await otp.verifyCode({ admin: boss, phone, role, otp: '123456' })).token };
};

test('farmer: a PIN set at creation works for login straight away (no OTP-then-set-PIN)', async () => {
  const phone = '9100000001';
  const r = await call(addUser, { user: boss, body: { name: 'Pin Farmer', phone, dateOfBirth: '1990-01-01', ...(await verified(phone, 'USER')), mpin: '2580', confirmMpin: '2580' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const u = await User.findOne({ phone });
  assert.equal(u.isMpinSet, true);
  const login = await call(userAuth.loginWithMpin, { body: { phone, mpin: '2580' } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.ok(login.body.accessToken);
  const wrong = await call(userAuth.loginWithMpin, { body: { phone, mpin: '1357' } });
  assert.notEqual(wrong.status, 200);
});

test('a PIN is refused when the OTP was skipped, when weak, mismatched or not 4 digits; nothing is created', async () => {
  const base = { name: 'No Pin', dateOfBirth: '1990-01-01' };
  let r = await call(addUser, { user: boss, body: { ...base, phone: '9100000002', skipOtp: true, skipOtpReason: 'test', mpin: '2580' } });
  assert.equal(r.status, 400); assert.match(r.body.message, /Verify the phone number with the OTP/);
  const phone = '9100000003';
  const tok = await verified(phone, 'USER');
  for (const [mpin, confirm, re] of [['1234', '1234', /too easy/], ['1111', '1111', /too easy/], ['25', '25', /4 digits/], ['2580', '2581', /do not match/]]) {
    r = await call(addUser, { user: boss, body: { ...base, phone, ...tok, mpin, confirmMpin: confirm } });
    assert.equal(r.status, 400, mpin); assert.match(r.body.message, re);
  }
  assert.equal(await User.countDocuments({ phone: { $in: ['9100000002', phone] } }), 0);
  // the same verified phone can still be used after the refusals (the OTP token was not spent)
  r = await call(addUser, { user: boss, body: { ...base, phone, ...tok } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal((await User.findOne({ phone })).isMpinSet, false, 'no PIN given: the person sets it at first login as before');
});

test('worker: PIN + Aadhaar front/back photos are saved and the worker logs in with the PIN', async () => {
  const phone = '9100000004';
  const r = await call(addWorker, { user: boss, body: {
    name: 'Pin Worker', phone, dateOfBirth: '1990-01-01', aadharNumber: '123456789012',
    aadharDocument: 'data:image/jpeg;base64,AAAA', aadharBackDocument: 'data:image/jpeg;base64,BBBB',
    ...(await verified(phone, 'WORKER')), mpin: '4682', confirmMpin: '4682'
  } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const w = await Worker.findOne({ phone });
  assert.match(w.aadhar.document, /^https:\/\/cdn\/workers\/documents\//);
  assert.match(w.aadhar.backDocument, /^https:\/\/cdn\/workers\/documents\//);
  assert.notEqual(w.aadhar.document, w.aadhar.backDocument);
  const login = await call(workerAuth.loginWithMpin, { body: { phone, mpin: '4682' } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
});

test('worker: a non-image Aadhaar file is refused before anything is created; offline workers cannot get a PIN', async () => {
  const phone = '9100000005';
  let r = await call(addWorker, { user: boss, body: { name: 'Bad Doc', phone, dateOfBirth: '1990-01-01', aadharDocument: 'data:text/html;base64,PGI+', ...(await verified(phone, 'WORKER')) } });
  assert.equal(r.status, 400); assert.match(r.body.message, /photo or a PDF/);
  assert.equal(await Worker.countDocuments({ phone }), 0);

  const leader = await Worker.create({ name: 'L', phone: '9100000006', workerType: 'TEAM_LEADER', approvalStatus: 'approved', isActive: true });
  const t = await Team.create({ leaderId: leader._id, name: 'T', memberCount: 0, status: 'ACTIVE' });
  leader.teamId = t._id; await leader.save();
  r = await call(addWorker, { user: boss, body: { name: 'Off', isOfflineMember: true, leaderId: String(leader._id), dateOfBirth: '1990-01-01', mpin: '2580' } });
  assert.equal(r.status, 400); assert.match(r.body.message, /cannot be set/);
});

test('vendor: a PIN set at creation works for login', async () => {
  const phone = '9100000007';
  const r = await call(addVendor, { user: boss, body: {
    name: 'Pin Vendor', email: '', phone, businessName: 'Pin Agro', service: ['Tractor'], aadhar: '123456789012',
    aadharDocument: 'https://example.com/f.jpg', aadharBackDocument: 'https://example.com/b.jpg',
    ...(await verified(phone, 'VENDOR')), mpin: '7913', confirmMpin: '7913'
  } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const login = await call(vendorAuth.loginWithMpin, { body: { phone, mpin: '7913' } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
});
