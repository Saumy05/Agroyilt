'use strict';

/**
 * What each starter role (Support Agent, Support Supervisor, Site Manager, Finance, Content Manager) may do,
 * checked through the real routes, real login tokens and an in-memory database.
 * Covers the modules where permissions are enforced on the server, the super-admin-only screens,
 * and the "this role must have an area" rule of Create Admin.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.USE_DEFAULT_OTP = 'true';

const Admin = require('../models/Admin');
const AdminRole = require('../models/AdminRole');
const { STARTER_ROLES } = require('../controllers/adminControllers/adminRoleController');

const { adminModuleGate, requiredPermission, MODULES } = require('../middleware/adminModuleGate');

const MOUNTS = [
  ['/api/admin', 'userManagement.routes'], ['/api/admin', 'workerManagement.routes'], ['/api/admin', 'vendorManagement.routes'],
  ['/api/admin', 'bookingManagement.routes'], ['/api/admin/disputes', 'disputeManagement.routes'],
  ['/api/admin/equipment', 'equipmentManagement.routes'], ['/api/admin/roles', 'adminRole.routes'],
  ['/api/admin/admins', 'adminManagement.routes'], ['/api/admin/field-collections', 'fieldCollection.routes'],
  ['/api/admin/registration-otp', 'registrationOtp.routes'], ['/api/admin/payroll', 'adminPayroll.routes']
];

// route files of the modules the gate protects (their own files carry no permission check)
const GATED_FILES = [
  ['/api/admin', 'dashboard.routes'], ['/api/admin', 'categoryManagement.routes'], ['/api/admin', 'brandManagement.routes'],
  ['/api/admin', 'serviceManagement.routes'], ['/api/admin', 'productManagement.routes'], ['/api/admin', 'planManagement.routes'],
  ['/api/admin', 'homePageManagement.routes'], ['/api/admin/website', 'websiteManagement.routes'],
  ['/api/admin/kisan-suvidha', 'kisanSuvidhaManagement.routes'], ['/api/admin/settlements', 'settlementManagement.routes'],
  ['/api/admin', 'reviewManagement.routes'], ['/api/admin', 'settings.routes'], ['/api/admin', 'paymentManagement.routes'],
  ['/api/admin', 'transactionManagement.routes'], ['/api/admin', 'reportManagement.routes'], ['/api/admin', 'languageManagement.routes'],
  ['/api/admin/coupons', 'couponManagement.routes'], ['/api/admin/vendor-offers', 'vendorOfferManagement.routes'],
  ['/api/admin/referrals', 'referralManagement.routes'], ['/api/admin/support', 'support.routes'],
  ['/api/admin', 'landLeaseManagement.routes'], ['/api/admin', 'agreementManagement.routes'], ['/api/admin', 'soilTest.routes']
];

let mongod; let app; const actors = {};
const id = () => String(new mongoose.Types.ObjectId());
const tokenFor = (a) => jwt.sign({ userId: String(a._id), role: a.role }, process.env.JWT_SECRET);

test.before(async () => {
  mongod = await MongoMemoryServer.create(); await mongoose.connect(mongod.getUri());
  app = express(); app.use(express.json());
  app.use('/api/admin', adminModuleGate);
  MOUNTS.forEach(([prefix, file]) => app.use(prefix, require(`../routes/admin-routes/${file}`)));
  GATED_FILES.forEach(([prefix, file]) => app.use(prefix, require(`../routes/admin-routes/${file}`)));

  // all-India scope on purpose: here we test PERMISSIONS, not areas (areas are covered in siteManagerFlow.test.js)
  const make = async (name, keys) => {
    const perms = Admin.defaultPermissions(); keys.forEach((k) => { perms[k] = true; });
    const a = await Admin.create({ name, email: `${name.replace(/\W/g, '')}@t.in`, password: 'Passw0rd!x', role: 'admin', permissions: perms, scopeType: 'GLOBAL_INDIA' });
    actors[name] = tokenFor(a);
  };
  await make('No permissions', []);
  for (const r of STARTER_ROLES) await make(r.name, r.permissionKeys);
  const boss = await Admin.create({ name: 'Boss', email: 'boss@t.in', password: 'Passw0rd!x', role: 'super_admin' });
  actors['Super admin'] = tokenFor(boss);
});
test.after(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });

const send = (who, method, path, body) => request(app)[method](path).set('Authorization', `Bearer ${actors[who]}`).send(body || {});
const refused = (res) => res.status === 401 || res.status === 403;

const ALL = ['Support Agent', 'Support Supervisor', 'Site Manager', 'Finance', 'Content Manager'];
const X = id();

// [description, method, path, body, roles that must be let in]. Everyone else must be refused (403). Super admin is always let in.
const MATRIX = [
  ['list farmers', 'get', '/api/admin/users', null, ['Support Agent', 'Support Supervisor', 'Site Manager']],
  ['add farmer', 'post', '/api/admin/users', null, ['Site Manager']],
  ['list workers (also open to payments.view)', 'get', '/api/admin/workers', null, ['Support Agent', 'Support Supervisor', 'Site Manager', 'Finance']],
  ['add worker', 'post', '/api/admin/workers', null, ['Site Manager']],
  ['list vendors', 'get', '/api/admin/vendors', null, ['Support Agent', 'Support Supervisor', 'Site Manager']],
  ['add vendor', 'post', '/api/admin/vendors', null, ['Site Manager']],
  ['list bookings', 'get', '/api/admin/bookings', null, ['Support Agent', 'Support Supervisor', 'Site Manager']],
  ['cancel a booking', 'post', `/api/admin/bookings/${X}/cancel`, { cancellationReason: 'test' }, ['Support Supervisor']],
  ['list disputes', 'get', '/api/admin/disputes', null, ['Support Agent', 'Support Supervisor', 'Site Manager']],
  ['start dispute review', 'patch', `/api/admin/disputes/${X}/review`, null, ['Support Agent', 'Support Supervisor', 'Site Manager']],
  ['resolve a dispute', 'patch', `/api/admin/disputes/${X}/resolve`, null, ['Support Supervisor']],
  ['list machinery', 'get', '/api/admin/equipment', null, ['Site Manager']],
  ['approve / reject machinery', 'patch', `/api/admin/equipment/${X}/status`, { status: 'approved' }, ['Site Manager']],
  ['edit machinery', 'put', `/api/admin/equipment/${X}`, null, []],
  ['delete machinery', 'delete', `/api/admin/equipment/${X}`, null, []],
  ['open Roles', 'get', '/api/admin/roles', null, []],
  ['open Admin Management', 'get', '/api/admin/admins', null, []],
  ['open Field Collections (all admins)', 'get', '/api/admin/field-collections', null, []],
  ['mark cash received', 'post', `/api/admin/field-collections/${X}/deposit`, null, []],
  ['send an OTP for a farmer', 'post', '/api/admin/registration-otp/send', { role: 'USER', phone: '123' }, ['Site Manager']],
  ['send an OTP for a worker', 'post', '/api/admin/registration-otp/send', { role: 'WORKER', phone: '123' }, ['Site Manager']],
  ['send an OTP for a vendor', 'post', '/api/admin/registration-otp/send', { role: 'VENDOR', phone: '123' }, ['Site Manager']]
];

for (const [what, method, path, body, allowed] of MATRIX) {
  test(`roles: ${what}`, async () => {
    for (const who of [...ALL, 'No permissions']) {
      const res = await send(who, method, path, body);
      if (allowed.includes(who)) assert.ok(!refused(res), `${who} should be allowed to "${what}" but got ${res.status}: ${res.body?.message}`);
      else assert.equal(res.status, 403, `${who} must NOT be allowed to "${what}" but got ${res.status}`);
    }
    const sup = await send('Super admin', method, path, body);
    assert.ok(!refused(sup), `Super admin refused "${what}": ${sup.status} ${sup.body?.message}`);
  });
}

test('roles: every admin can open their own collections, nobody else can open another admin\'s', async () => {
  for (const who of [...ALL, 'No permissions']) {
    const mine = await send(who, 'get', '/api/admin/field-collections/me');
    assert.equal(mine.status, 200, `${who}: ${mine.status}`);
    assert.equal((await send(who, 'get', `/api/admin/field-collections/${id()}`)).status, 403);
  }
});

test('roles: an admin whose account is switched off is refused everywhere', async () => {
  const a = await Admin.create({ name: 'Off', email: 'off@t.in', password: 'Passw0rd!x', role: 'admin', isActive: false, permissions: { ...Admin.defaultPermissions(), 'users.view': true }, scopeType: 'GLOBAL_INDIA' });
  const res = await request(app).get('/api/admin/users').set('Authorization', `Bearer ${tokenFor(a)}`);
  assert.equal(res.status, 403);
});

// ── Starter roles and the "must have an area" rule ──────────────────────────
test('starter roles: five roles are created, only Site Manager must have an area', async () => {
  const res = await send('Super admin', 'post', '/api/admin/roles/seed-starters');
  assert.equal(res.status, 201);
  const roles = await AdminRole.find().lean();
  assert.deepEqual(roles.map((r) => r.name).sort(), ['Content Manager', 'Finance', 'Site Manager', 'Support Agent', 'Support Supervisor']);
  assert.deepEqual(roles.filter((r) => r.requiresArea).map((r) => r.name), ['Site Manager']);
  assert.equal((await send('Super admin', 'post', '/api/admin/roles/seed-starters')).status, 201); // running it again adds nothing
  assert.equal(await AdminRole.countDocuments(), 5);
});

test('Create Admin: a role that needs an area cannot be given all-India access', async () => {
  const sm = await AdminRole.findOne({ name: 'Site Manager' });
  const finance = await AdminRole.findOne({ name: 'Finance' });
  const state = (await mongoose.connection.collection('states').insertOne({ name: 'Gujarat', code: 'GJ', isActive: true })).insertedId;
  const district = (await mongoose.connection.collection('districts').insertOne({ name: 'Surat', stateId: state, isActive: true })).insertedId;
  const documents = require('../services/adminDocumentService'); // no real uploads from a test
  documents.uploadPhoto = async () => ({ url: 'https://img.test/p.jpg' });
  documents.uploadIdProof = async () => ({ publicId: 'proof', format: 'jpg' });
  const img = 'data:image/jpeg;base64,AAAA';
  const personal = { phone: '9876543210', address: 'Surat', idProofType: 'pan', idNumber: 'ABCDE1234F', photoImage: img, idProofImage: img };
  const base = { password: 'Passw0rd!x', role: 'admin', personal };
  let n = 0;
  const create = (extra) => send('Super admin', 'post', '/api/admin/admins', { ...base, name: `A${n}`, email: `a${n++}@t.in`, ...extra });

  let res = await create({ roleId: String(sm._id), scopeType: 'GLOBAL_INDIA' });
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.match(res.body.message, /must be limited to an area/);

  res = await create({ roleId: String(sm._id), scopeType: 'DISTRICT' });                         // area type but no district picked
  assert.equal(res.status, 400);

  res = await create({ roleId: String(sm._id), scopeType: 'DISTRICT', stateId: String(state), districtId: String(district), stateName: 'Gujarat', districtName: 'Surat' });
  assert.equal(res.status, 201, JSON.stringify(res.body));

  res = await create({ roleId: String(finance._id), scopeType: 'GLOBAL_INDIA' });                // Finance may stay all-India
  assert.equal(res.status, 201, JSON.stringify(res.body));

  // moving an existing Site Manager to all-India is refused too
  const created = await Admin.findOne({ roleId: sm._id });
  res = await send('Super admin', 'put', `/api/admin/admins/${created._id}`, { scopeType: 'GLOBAL_INDIA' });
  assert.equal(res.status, 400);
  assert.equal((await Admin.findById(created._id)).scopeType, 'DISTRICT');
});

// ── Payroll (was crashing at the audit step after doing its work) ───────────
test('payroll: generating and updating payroll works and is written to the audit log', async () => {
  const AdminPayroll = require('../models/AdminPayroll');
  const AdminAuditLog = require('../models/AdminAuditLog');
  const User = require('../models/User');
  const sm = await Admin.create({
    name: 'Paid SM', email: 'paidsm@t.in', password: 'Passw0rd!x', role: 'admin', scopeType: 'GLOBAL_INDIA',
    salary: { baseSalary: 10000, payFrequency: 'monthly', status: 'ACTIVE', effectiveFrom: new Date('2020-01-01'), farmerIncentive: 50, minRegistrationsForIncentive: 0 }
  });
  await User.collection.insertOne({ name: 'F', phone: '9300000001', isActive: true, createdByAdmin: sm._id, createdAt: new Date() });

  const res = await send('Super admin', 'post', '/api/admin/payroll/generate', {});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const row = await AdminPayroll.findOne({ adminId: sm._id });
  assert.ok(row, 'a payroll row exists for the site manager');
  assert.equal(await AdminAuditLog.countDocuments({ action: 'PAYROLL_GENERATED' }), 1);

  const upd = await send('Super admin', 'patch', `/api/admin/payroll/${row._id}/status`, { status: 'APPROVED' });
  assert.notEqual(upd.status, 500, JSON.stringify(upd.body));
  // only the super admin runs payroll
  assert.equal((await send('Site Manager', 'post', '/api/admin/payroll/generate', {})).status, 403);
});

// ── The permission gate: every module, and the starter roles against it ─────
const asList = (k) => (Array.isArray(k) ? k : [k]);
const actorWith = async (name, keys) => {
  const perms = Admin.defaultPermissions(); keys.forEach((k) => { perms[k] = true; });
  const a = await Admin.create({ name, email: `${name.replace(/\W/g, '')}${Math.random().toString(36).slice(2, 7)}@t.in`, password: 'Passw0rd!x', role: 'admin', permissions: perms, scopeType: 'GLOBAL_INDIA' });
  return tokenFor(a);
};
const hit = (token, method, path) => request(app)[method](path).set('Authorization', `Bearer ${token}`).send({});

test('gate: every module refuses an admin without the key, and lets in one that has it', async () => {
  const none = await actorWith('Gate none', []);
  const failures = [];
  for (const m of MODULES) {
    const probe = `/api/admin${m.prefix}/${m.prefix === '/settings' ? 'fees-probe' : 'probe'}`;
    const view = asList(m.view)[0];
    const edit = asList(m.edit)[0];
    const readOnly = await actorWith(`ro${m.prefix}`, [view]);
    const editor = await actorWith(`ed${m.prefix}`, [edit]);
    const get = (t) => hit(t, 'get', probe).then((r) => r.status);
    const post = (t) => hit(t, 'post', probe).then((r) => r.status);
    const getIsOpenByDesign = requiredPermission('GET', probe.replace('/api/admin', '')) === null; // e.g. /plans is read by non-admins too
    if (!getIsOpenByDesign && (await get(none)) !== 403) failures.push(`${m.prefix}: GET open to an admin with no permissions`);
    if ((await post(none)) !== 403) failures.push(`${m.prefix}: POST open to an admin with no permissions`);
    if (!getIsOpenByDesign && (await get(readOnly)) === 403) failures.push(`${m.prefix}: "${view}" does not open GET`);
    if (view !== edit && (await post(readOnly)) !== 403) failures.push(`${m.prefix}: "${view}" alone can also change things`);
    if ((await post(editor)) === 403) failures.push(`${m.prefix}: "${edit}" does not open POST`);
  }
  assert.deepEqual(failures, []);
});

// [description, method, path, roles that must be let in]; everyone else of the five (and a no-permission admin) must be refused
const GATED = [
  ['dashboard numbers', 'get', '/api/admin/dashboard/stats', ['Support Agent', 'Support Supervisor', 'Site Manager', 'Finance', 'Content Manager']],
  ['support tickets: read', 'get', '/api/admin/support/tickets', ['Support Agent', 'Support Supervisor']],
  ['support tickets: reply', 'post', `/api/admin/support/tickets/${X}/messages`, ['Support Agent', 'Support Supervisor']],
  ['settlements: read', 'get', '/api/admin/settlements/dashboard', ['Finance']],
  ['settlements: block a vendor', 'post', `/api/admin/settlements/vendors/${X}/block`, ['Finance']],
  ['settlements: approve a dues request', 'post', `/api/admin/settlements/${X}/approve`, ['Finance']],
  ['withdrawals: approve', 'post', `/api/admin/settlements/withdrawals/${X}/approve`, ['Finance']],
  ['payments overview', 'get', '/api/admin/payments/overview', ['Finance']],
  ['registration fee payments list', 'get', '/api/admin/registration-fees', ['Support Agent', 'Support Supervisor', 'Site Manager', 'Finance']],
  ['reports', 'get', '/api/admin/reports/revenue', ['Support Supervisor', 'Finance']],
  ['reports: farmer analytics card', 'get', '/api/admin/reports/customers', ['Support Agent', 'Support Supervisor', 'Site Manager', 'Finance']],
  ['reports: vendor analytics card', 'get', '/api/admin/reports/vendors', ['Support Agent', 'Support Supervisor', 'Site Manager', 'Finance']],
  ['website: read', 'get', '/api/admin/website/blog', ['Content Manager']],
  ['website: edit', 'put', '/api/admin/website/landing-content', ['Content Manager']],
  ['categories: read (machinery screens need it)', 'get', '/api/admin/categories', ['Site Manager', 'Content Manager']],
  ['categories: edit', 'post', '/api/admin/categories', ['Content Manager']],
  ['services: read (machinery screens need it)', 'get', '/api/admin/services', ['Site Manager', 'Content Manager']],
  ['services: edit', 'post', '/api/admin/services', ['Content Manager']],
  ['coupons', 'post', '/api/admin/coupons', []],
  ['vendor offers: approve', 'patch', `/api/admin/vendor-offers/${X}/approve`, []],
  ['referral settings: change', 'put', '/api/admin/referrals/settings', []],
  ['platform settings: change', 'put', '/api/admin/settings', []],
  ['languages: change', 'post', '/api/admin/languages', []],
  ['plans: change', 'post', '/api/admin/plans', []],
  ['reviews: moderate', 'patch', `/api/admin/reviews/${X}/status`, ['Support Supervisor']],
  ['soil tests: change', 'put', `/api/admin/soil-tests/${X}`, []]
];
for (const [what, method, path, allowed] of GATED) {
  test(`gate by role: ${what}`, async () => {
    for (const who of [...ALL, 'No permissions']) {
      const res = await send(who, method, path);
      if (allowed.includes(who)) assert.notEqual(res.status, 403, `${who} should be allowed: "${what}" (${res.body?.message})`);
      else assert.equal(res.status, 403, `${who} must NOT be allowed: "${what}" but got ${res.status}`);
    }
    assert.notEqual((await send('Super admin', method, path)).status, 403);
  });
}

test('gate: screens every admin needs stay open (settings read, registration fees, sidebar counts, own payroll)', async () => {
  for (const [method, path] of [['get', '/api/admin/settings'], ['get', '/api/admin/settings/fees'], ['get', '/api/admin/payroll/my-history']]) {
    assert.notEqual((await send('No permissions', method, path)).status, 403, path);
  }
});

test('gate: reading plans is left alone (farmers and vendors read it), editing plans needs plans.edit', async () => {
  const User = require('../models/User');
  assert.equal(requiredPermission('GET', '/plans'), null);
  assert.equal(requiredPermission('GET', `/plans/${X}`), null);
  assert.equal(requiredPermission('POST', '/plans'), 'plans.edit');
  assert.equal(requiredPermission('DELETE', `/plans/${X}`), 'plans.edit');
  assert.notEqual((await send('No permissions', 'get', '/api/admin/plans')).status, 403);
  // a farmer token is refused on the admin-only parts
  const farmer = await User.create({ name: 'Farmer', phone: '9400000001', isActive: true });
  const farmerToken = jwt.sign({ userId: String(farmer._id), role: 'USER' }, process.env.JWT_SECRET);
  assert.equal((await request(app).post('/api/admin/plans').set('Authorization', `Bearer ${farmerToken}`).send({})).status, 403);
  assert.equal((await request(app).get('/api/admin/settlements/dashboard').set('Authorization', `Bearer ${farmerToken}`)).status, 403);
});

test('gate: a gated route with a wrong password token is refused before anything else', async () => {
  const res = await request(app).get('/api/admin/settlements/dashboard').set('Authorization', 'Bearer not-a-token');
  assert.equal(res.status, 401);
  assert.equal((await request(app).get('/api/admin/settlements/dashboard')).status, 401);
});
