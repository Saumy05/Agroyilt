'use strict';

/**
 * Admin staff salary: base salary rules, incentive threshold, recalculation after payments,
 * payment rules and the ?month list.
 */
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.JWT_REFRESH_SECRET = 'test-jwt-refresh-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Admin = require('../models/Admin');
const AdminPayroll = require('../models/AdminPayroll');
const User = require('../models/User');
const ctl = require('../controllers/adminControllers/adminPayrollController');

let mongod;
let boss;
let seq = 0;
const call = async (fn, req) => {
  const out = { status: 200, body: null };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  await fn({ headers: {}, body: {}, query: {}, params: {}, user: boss, ip: '1.1.1.1', get: () => '', ...req }, res);
  return out;
};

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  boss = await Admin.create({ name: 'Boss', email: 'boss@t.in', password: 'Passw0rd!x', role: 'super_admin' });
});
test.after(async () => { await mongoose.disconnect(); if (mongod) await mongod.stop(); });

const now = new Date();
const M = now.getMonth() + 1;
const Y = now.getFullYear();
const thisMonth = `${Y}-${String(M).padStart(2, '0')}`;
const prev = new Date(Y, M - 2, 15);
const prevMonth = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`;

const makeAdmin = (salary = {}) => Admin.create({
  name: `Staff ${++seq}`, email: `staff${seq}@t.in`, password: 'Passw0rd!x', role: 'admin', scopeType: 'GLOBAL_INDIA',
  salary: { baseSalary: 10000, status: 'ACTIVE', effectiveFrom: new Date('2020-01-01'), farmerIncentive: 50, minRegistrationsForIncentive: 0, ...salary }
});
const addFarmer = (admin, createdAt = new Date()) => User.collection.insertOne({
  name: `F${++seq}`, phone: `93${String(seq).padStart(8, '0')}`, isActive: true, createdByAdmin: admin._id, createdAt
});
const generate = (admin, month = M, year = Y) => call(ctl.generateMonthlyPayroll, { body: { adminId: String(admin._id), month, year } });
const payrollOf = (admin, pm = thisMonth) => AdminPayroll.findOne({ adminId: admin._id, payrollMonth: pm });
const pay = (id, body) => call(ctl.recordPayment, { params: { id: String(id) }, body: { paymentDate: new Date().toISOString(), ...body } });

test('base salary: active pays, Inactive / ended / not-started pay none, incentives still count', async () => {
  const active = await makeAdmin();
  const inactive = await makeAdmin({ status: 'INACTIVE' });
  const ended = await makeAdmin({ effectiveTo: new Date(Y, M - 2, 1) });
  const notStarted = await makeAdmin({ effectiveFrom: new Date(Y, M, 5) });
  for (const a of [active, inactive, ended, notStarted]) { await addFarmer(a); await generate(a); }
  assert.equal((await payrollOf(active)).baseSalary, 10000);
  assert.equal((await payrollOf(active)).netPayable, 10050);
  for (const a of [inactive, ended, notStarted]) {
    const p = await payrollOf(a);
    assert.equal(p.baseSalary, 0);
    assert.equal(p.totalIncentives, 50, 'incentive still counts');
    assert.equal(p.netPayable, 50);
  }
});

test('incentive threshold: first N earn nothing, later ones earn the rate, other months not counted', async () => {
  const a = await makeAdmin({ baseSalary: 0, minRegistrationsForIncentive: 2 });
  await addFarmer(a, new Date(Y - 1, 0, 10));
  await addFarmer(a, new Date(Y - 1, 0, 11));
  await addFarmer(a);
  await addFarmer(a);
  await generate(a);
  const p = await payrollOf(a);
  assert.equal(p.farmerCount, 2);
  assert.equal(p.totalIncentives, 100);
});

test('part payment, then a new registration: payroll grows, payments kept, remaining right', async () => {
  const a = await makeAdmin();
  await addFarmer(a);
  await generate(a);
  let p = await payrollOf(a);
  const r = await pay(p._id, { amount: 4000, paymentMethod: 'CASH', adjustmentReason: 'part' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await addFarmer(a);
  const g = await generate(a);
  assert.equal(g.body.data.updatedCount, 1);
  p = await payrollOf(a);
  assert.equal(p.totalIncentives, 100);
  assert.equal(p.netPayable, 10100);
  assert.equal(p.paidAmount, 4000);
  assert.equal(p.remainingAmount, 6100);
  assert.equal(p.status, 'PARTIALLY_PAID');
  assert.equal(p.payments.length, 1);
});

test('PAID month: stays PAID without new earnings, reopens as part-paid with new ones', async () => {
  const a = await makeAdmin();
  await addFarmer(a);
  await generate(a);
  let p = await payrollOf(a);
  assert.equal((await pay(p._id, { amount: 10050, paymentMethod: 'CASH' })).status, 200);
  await generate(a);
  p = await payrollOf(a);
  assert.equal(p.status, 'PAID');
  assert.equal(p.remainingAmount, 0);
  await addFarmer(a);
  await generate(a);
  p = await payrollOf(a);
  assert.equal(p.status, 'PARTIALLY_PAID');
  assert.equal(p.remainingAmount, 50);
  assert.equal(p.paidAmount, 10050);
});

test('earnings falling below what was paid: stays PAID, remaining never negative', async () => {
  const a = await makeAdmin();
  await addFarmer(a);
  await generate(a);
  const p = await payrollOf(a);
  await pay(p._id, { amount: 10050, paymentMethod: 'CASH' });
  await Admin.updateOne({ _id: a._id }, { $set: { 'salary.status': 'INACTIVE' } });
  await generate(a);
  const after = await payrollOf(a);
  assert.equal(after.netPayable, 50);
  assert.equal(after.remainingAmount, 0);
  assert.equal(after.status, 'PAID');
});

test('a month approved by hand is not recalculated', async () => {
  const a = await makeAdmin();
  await generate(a);
  const p = await payrollOf(a);
  assert.equal((await call(ctl.updatePayrollStatus, { params: { id: String(p._id) }, body: { status: 'APPROVED' } })).status, 200);
  await addFarmer(a);
  const g = await generate(a);
  assert.equal(g.body.data.skippedCount, 1);
  assert.equal((await payrollOf(a)).totalIncentives, 0);
});

test('payment rules: cash and cheque need no UTR or photo, bank needs both, overpay / future / duplicate UTR refused', async () => {
  const a = await makeAdmin();
  await generate(a);
  const id = (await payrollOf(a))._id;
  assert.equal((await pay(id, { amount: 1000, paymentMethod: 'CASH', adjustmentReason: 'x' })).status, 200);
  assert.equal((await pay(id, { amount: 500, paymentMethod: 'CHEQUE', adjustmentReason: 'x' })).status, 400, 'cheque needs number + bank');
  assert.equal((await pay(id, { amount: 500, paymentMethod: 'CHEQUE', chequeNumber: '123', chequeBank: 'SBI', adjustmentReason: 'x' })).status, 200);
  assert.equal((await pay(id, { amount: 500, paymentMethod: 'UPI', adjustmentReason: 'x' })).status, 400, 'UPI needs UTR');
  assert.equal((await pay(id, { amount: 500, paymentMethod: 'UPI', transactionReference: 'UTR1', adjustmentReason: 'x' })).status, 400, 'UPI needs screenshot');
  const up = { amount: 500, paymentMethod: 'UPI', transactionReference: 'UTR1', paymentProofUrl: 'https://x/p.jpg', adjustmentReason: 'x' };
  assert.equal((await pay(id, up)).status, 200);
  assert.equal((await pay(id, up)).status, 400, 'duplicate UTR');
  assert.equal((await pay(id, { amount: 99999, paymentMethod: 'CASH' })).status, 400, 'more than remaining');
  const future = new Date(Date.now() + 5 * 86400000).toISOString();
  assert.equal((await pay(id, { amount: 100, paymentMethod: 'CASH', paymentDate: future, adjustmentReason: 'x' })).status, 400, 'future date');
});

test('salary list: ?month picks the month, default is this month, bad value is refused', async () => {
  const a = await makeAdmin();
  await addFarmer(a, prev);
  await generate(a, prev.getMonth() + 1, prev.getFullYear());
  const def = await call(ctl.getAdminSalaryList, { query: { search: a.name } });
  assert.equal(def.body.data.currentPayrollMonth, thisMonth);
  assert.equal(def.body.data.admins[0].payrollRecord, null);
  const old = await call(ctl.getAdminSalaryList, { query: { search: a.name, month: prevMonth } });
  assert.equal(old.body.data.currentPayrollMonth, prevMonth);
  assert.equal(old.body.data.admins[0].currentMonth.farmerCount, 1);
  assert.ok(old.body.data.admins[0].payrollRecord);
  assert.equal((await call(ctl.getAdminSalaryList, { query: { month: '2026-13' } })).status, 400);
  assert.equal((await call(ctl.getAdminSalaryList, { query: { month: 'abc' } })).status, 400);
});

test('salary list: payableNow is the live figure less what was paid', async () => {
  const a = await makeAdmin();
  await addFarmer(a);
  await generate(a);
  await pay((await payrollOf(a))._id, { amount: 4000, paymentMethod: 'CASH', adjustmentReason: 'part' });
  await addFarmer(a);
  const r = await call(ctl.getAdminSalaryList, { query: { search: a.name } });
  const row = r.body.data.admins[0];
  assert.equal(row.currentMonth.liveEstimatedTotal, 10100);
  assert.equal(row.currentMonth.payableNow, 6100);
});

test('my salary: due is live after a part payment and a new registration', async () => {
  const a = await makeAdmin();
  await addFarmer(a);
  await generate(a);
  await pay((await payrollOf(a))._id, { amount: 4000, paymentMethod: 'CASH', adjustmentReason: 'part' });
  await addFarmer(a);
  const r = await call(ctl.getMyPayrollHistory, { user: a });
  const m = r.body.data.currentMonthSummary;
  assert.equal(m.paidAmount, 4000);
  assert.equal(m.remainingAmount, 6100);
  assert.equal(m.currentFarmers, 2);
});

// ── Past months keep the salary they were worked under (salaryHistory) ──
const mgmt = require('../controllers/adminControllers/adminManagementController');
const setSalary = (admin, body) => call(mgmt.updateAdminSalary, { params: { id: String(admin._id) }, body });
const prevM = prev.getMonth() + 1;
const prevY = prev.getFullYear();

test('a raise this month does not change or reopen last month, which was paid at the old salary', async () => {
  const a = await makeAdmin({ farmerIncentive: 0 });
  await generate(a, prevM, prevY);
  let p = await payrollOf(a, prevMonth);
  assert.equal(p.baseSalary, 10000);
  assert.equal((await pay(p._id, { amount: 10000, paymentMethod: 'CASH' })).status, 200);

  assert.equal((await setSalary(a, { baseSalary: 12000, effectiveFrom: new Date(Y, M - 1, 1).toISOString() })).status, 200);

  await generate(a, prevM, prevY); // e.g. someone picks last month and presses Pay again
  p = await payrollOf(a, prevMonth);
  assert.equal(p.baseSalary, 10000);
  assert.equal(p.status, 'PAID');
  assert.equal(p.remainingAmount, 0);

  await generate(a);
  assert.equal((await payrollOf(a)).baseSalary, 12000);
});

test('marking someone Inactive (no date) keeps last month and this month, and stops after', async () => {
  const a = await makeAdmin({ farmerIncentive: 0 });
  assert.equal((await setSalary(a, { status: 'INACTIVE' })).status, 200);

  await generate(a, prevM, prevY);
  assert.equal((await payrollOf(a, prevMonth)).baseSalary, 10000);
  await generate(a);
  assert.equal((await payrollOf(a)).baseSalary, 10000); // left during this month: the month is paid in full (no proration)

  const fresh = await Admin.findById(a._id).lean();
  const next = new Date(Y, M, 1);
  assert.equal(ctl.salaryForMonth(fresh, next, new Date(Y, M + 1, 0, 23, 59, 59, 999)).status, 'INACTIVE');
});
