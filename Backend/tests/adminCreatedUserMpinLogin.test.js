'use strict';

/**
 * End-to-end check of admin-added Farmer / Worker / Vendor accounts going through
 * first-time login & MPIN setup:
 *   admin add* -> identifyRole (mpinNotSetRoles) -> sendOTP -> verifyLogin -> resetMpin -> loginWithMpin.
 * Also verifies addVendor works when feeInputProblem runs and when optional email is omitted across multiple vendors.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.USE_DEFAULT_OTP = 'true';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.JWT_REFRESH_SECRET = 'test-jwt-refresh-secret';

const User = require('../models/User');
const Worker = require('../models/Worker');
const Vendor = require('../models/Vendor');
const Category = require('../models/Category');
const { identifyRole } = require('../controllers/commonControllers/appAuthController');
const { addUser } = require('../controllers/adminControllers/adminUserController');
const { addWorker } = require('../controllers/adminControllers/adminWorkerController');
const { addVendor } = require('../controllers/adminControllers/adminVendorController');
const userAuth = require('../controllers/userControllers/userAuthController');
const workerAuth = require('../controllers/workerControllers/workerAuthController');
const vendorAuth = require('../controllers/vendorControllers/vendorAuthController');

let mongod;
const oid = () => new mongoose.Types.ObjectId();
const superAdmin = { _id: oid(), role: 'super_admin', name: 'Super Admin', email: 'super@test.in' };

const call = async (fn, req) => {
  const out = { status: 200, body: null };
  const res = {
    status(c) { out.status = c; return this; },
    json(b) { out.body = b; return this; }
  };
  await fn({ app: { get: () => null }, headers: {}, body: {}, query: {}, params: {}, ...req }, res);
  return out;
};

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Vendor.init();
  await Category.create({ title: 'Tractor', status: 'active' });
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const completeFirstMpinLogin = async ({ phone, roleKey, authCtrl }) => {
  const idRes = await call(identifyRole, { body: { phone } });
  assert.equal(idRes.status, 200, JSON.stringify(idRes.body));
  assert.ok(idRes.body.roles.includes(roleKey));
  assert.ok(idRes.body.mpinNotSetRoles.includes(roleKey));

  const otpRes = await call(authCtrl.sendOTP, { body: { phone, purpose: 'reset_mpin' } });
  assert.equal(otpRes.status, 200, JSON.stringify(otpRes.body));

  const verRes = await call(authCtrl.verifyLogin, { body: { phone, otp: '123456' } });
  assert.equal(verRes.status, 200, JSON.stringify(verRes.body));
  assert.ok(verRes.body.verificationToken);

  const resetRes = await call(authCtrl.resetMpin, {
    body: { verificationToken: verRes.body.verificationToken, mpin: '2580', confirmMpin: '2580' }
  });
  assert.equal(resetRes.status, 200, JSON.stringify(resetRes.body));

  const loginRes = await call(authCtrl.loginWithMpin, { body: { phone, mpin: '2580' } });
  assert.equal(loginRes.status, 200, JSON.stringify(loginRes.body));
  assert.equal(loginRes.body.success, true);
  assert.ok(loginRes.body.accessToken);

  const idAfter = await call(identifyRole, { body: { phone } });
  assert.equal(idAfter.body.mpinNotSetRoles.includes(roleKey), false);
};

test('admin-added farmer is saved in DB and completes first-time MPIN setup + login', async () => {
  const phone = '7898386027';
  const addRes = await call(addUser, {
    user: superAdmin,
    body: { name: 'Rahul Prajapati', phone, skipOtp: true, skipOtpReason: 'test setup' }
  });
  assert.equal(addRes.status, 201, JSON.stringify(addRes.body));

  const saved = await User.findOne({ phone }).lean();
  assert.ok(saved, 'farmer must exist in DB');
  assert.equal(saved.isMpinSet, false);
  assert.equal(saved.approvalStatus, 'approved');

  await completeFirstMpinLogin({ phone, roleKey: 'user', authCtrl: userAuth });
});

test('admin-added worker is saved in DB and completes first-time MPIN setup + login', async () => {
  const phone = '8815282563';
  const addRes = await call(addWorker, {
    user: superAdmin,
    body: {
      name: 'Arun Partap Singh',
      phone,
      dateOfBirth: '1990-01-01',
      skipOtp: true,
      skipOtpReason: 'test setup'
    }
  });
  assert.equal(addRes.status, 201, JSON.stringify(addRes.body));

  const saved = await Worker.findOne({ phone }).lean();
  assert.ok(saved, 'worker must exist in DB');
  assert.equal(saved.isMpinSet, false);

  await completeFirstMpinLogin({ phone, roleKey: 'worker', authCtrl: workerAuth });
});

test('admin-added vendors without email do not crash on feeInputProblem or collide on sparse email, and complete MPIN setup + login', async () => {
  const v1 = await call(addVendor, {
    user: superAdmin,
    body: {
      name: 'Vendor One',
      email: '',
      phone: '9876500101',
      businessName: 'One Agro',
      service: ['Tractor'],
      aadhar: '123456789012',
      aadharDocument: 'https://example.com/front1.jpg',
      aadharBackDocument: 'https://example.com/back1.jpg',
      skipOtp: true,
      skipOtpReason: 'test setup'
    }
  });
  assert.equal(v1.status, 201, JSON.stringify(v1.body));

  const v2 = await call(addVendor, {
    user: superAdmin,
    body: {
      name: 'Vendor Two',
      email: '',
      phone: '9876500102',
      businessName: 'Two Agro',
      service: ['Tractor'],
      aadhar: '123456789013',
      aadharDocument: 'https://example.com/front2.jpg',
      aadharBackDocument: 'https://example.com/back2.jpg',
      skipOtp: true,
      skipOtpReason: 'test setup'
    }
  });
  assert.equal(v2.status, 201, JSON.stringify(v2.body));

  const saved = await Vendor.findOne({ phone: '9876500101' }).lean();
  assert.ok(saved, 'vendor must exist in DB');
  assert.equal(saved.isMpinSet, false);

  await completeFirstMpinLogin({ phone: '9876500101', roleKey: 'vendor', authCtrl: vendorAuth });
});
