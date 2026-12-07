'use strict';

// Block needs a reason; delete needs a reason and is refused while the admin holds unsettled cash.
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Admin = require('../models/Admin');
const RegistrationFeePayment = require('../models/RegistrationFeePayment');
const { toggleAdminStatus, deleteAdmin, getAdminCashHeld } = require('../controllers/adminControllers/adminManagementController');

let mongod;
test.before(async () => { mongod = await MongoMemoryServer.create(); await mongoose.connect(mongod.getUri()); });
test.after(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });

const call = async (fn, req) => {
  const out = { status: 200, body: null };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  await fn({ headers: {}, body: {}, query: {}, params: {}, app: { get: () => null }, ...req }, res);
  return out;
};
const boss = { _id: new mongoose.Types.ObjectId(), role: 'super_admin', name: 'Boss', email: 'boss@x.in' };
const mk = (email) => Admin.create({ name: 'SM', email, password: 'secret12', role: 'admin', scopeType: 'GLOBAL_INDIA' });
const cash = (adminId, amount, depositStatus = 'HELD') => RegistrationFeePayment.collection.insertOne({
  collectedByAdmin: adminId, status: 'PAID', paymentMethod: 'admin_cash', depositStatus, amount, paidAt: new Date()
});

test('blocking needs a reason, unblocking does not', async () => {
  const a = await mk('blk@x.in');
  let r = await call(toggleAdminStatus, { user: boss, params: { id: String(a._id) }, body: {} });
  assert.equal(r.status, 400);
  r = await call(toggleAdminStatus, { user: boss, params: { id: String(a._id) }, body: { reason: 'left the company' } });
  assert.equal(r.status, 200);
  r = await call(toggleAdminStatus, { user: boss, params: { id: String(a._id) }, body: {} });
  assert.equal(r.status, 200);
});

test('delete needs a reason and is refused while cash is held', async () => {
  const a = await mk('del@x.in');
  await cash(a._id, 500);
  await cash(a._id, 300, 'DEPOSITED');
  const held = await call(getAdminCashHeld, { user: boss, params: { id: String(a._id) } });
  assert.deepEqual(held.body.data, { amount: 500, count: 1 });

  let r = await call(deleteAdmin, { user: boss, params: { id: String(a._id) }, body: {} });
  assert.equal(r.status, 400);
  r = await call(deleteAdmin, { user: boss, params: { id: String(a._id) }, body: { reason: 'resigned' } });
  assert.equal(r.status, 409);
  assert.ok(await Admin.findById(a._id));

  await RegistrationFeePayment.collection.updateMany({ collectedByAdmin: a._id }, { $set: { depositStatus: 'DEPOSITED' } });
  r = await call(deleteAdmin, { user: boss, params: { id: String(a._id) }, body: { reason: 'resigned' } });
  assert.equal(r.status, 200);
  assert.equal(await Admin.findById(a._id), null);
});
