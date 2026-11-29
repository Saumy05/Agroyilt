'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const LandLease = require('../models/LandLease');
const Admin = require('../models/Admin');
const User = require('../models/User');
const Vendor = require('../models/Vendor');
const Notification = require('../models/Notification');
const PlatformEarning = require('../models/PlatformEarning');
const ledger = require('../services/ledgerService');
const razorpayService = require('../services/razorpayService');
const { commissionSplit } = require('../services/landLeaseScheduleService');
const duesSvc = require('../services/landLeaseDuesService');
const { payItem, verifyOnlinePayment } = require('../services/landLeasePaymentService');
const farmerLandLeaseController = require('../controllers/farmerControllers/farmerLandLeaseController');

const oid = () => new mongoose.Types.ObjectId();

const makeRes = () => {
  const out = { statusCode: null, body: null };
  return {
    out,
    status(code) { out.statusCode = code; return this; },
    json(payload) { out.body = payload; return this; }
  };
};

test('commissionSplit deducts platform fee from ownerAmount and keeps tenant amount unchanged', () => {
  const res = commissionSplit(1000, 3);
  assert.equal(res.commission, 30);
  assert.equal(res.ownerAmount, 970);

  const small = commissionSplit(1, 3);
  assert.equal(small.commission, 0.03);
  assert.equal(small.ownerAmount, 0.97);
});

test('clearNoticeIfSettled clears open notice and notifies both owner and tenant once all overdue installments are paid', async () => {
  const ownerId = oid();
  const tenantId = oid();
  const leaseId = oid();
  const past = new Date(Date.now() - 5 * 86400000);
  const future = new Date(Date.now() + 90 * 86400000);

  const leaseDoc = {
    _id: leaseId,
    title: 'Umrhai par 1 aekad',
    status: 'leased',
    ownerId: { _id: ownerId, name: 'Owner' },
    currentTenantId: { _id: tenantId, name: 'Tenant' },
    terminationNotice: { status: 'open', reason: 'non_payment', givenAt: past, endsAt: future },
    installments: [
      { _id: oid(), number: 1, dueDate: past, amount: 1, commission: 0.03, ownerAmount: 0.97, status: 'paid' },
      { _id: oid(), number: 2, dueDate: future, amount: 1, commission: 0.03, ownerAmount: 0.97, status: 'pending' }
    ]
  };

  const origUpdateOne = LandLease.updateOne;
  const origNotifFindOne = Notification.findOne;
  const origNotifCreate = Notification.create;
  const origUserFindById = User.findById;
  const updateCalls = [];
  const notifications = [];

  LandLease.updateOne = async (filter, update) => {
    updateCalls.push({ filter, update });
    leaseDoc.terminationNotice.status = update.$set['terminationNotice.status'];
    return { modifiedCount: 1 };
  };
  Notification.findOne = async () => null;
  Notification.create = async (doc) => {
    const row = { _id: oid(), ...doc };
    notifications.push(row);
    return row;
  };
  User.findById = () => ({ select: () => ({ lean: () => Promise.resolve(null) }), then: (cb) => Promise.resolve(null).then(cb) });

  try {
    const cleared = await duesSvc.clearNoticeIfSettled(leaseDoc, new Date());
    assert.equal(cleared, true);
    assert.equal(leaseDoc.terminationNotice.status, 'cleared');
    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0].filter['terminationNotice.status'], 'open');
    assert.ok(updateCalls[0].filter.installments.$not);

    await new Promise((r) => setTimeout(r, 20));
    const recipients = notifications.map((n) => String(n.userId));
    assert.ok(recipients.includes(String(ownerId)));
    assert.ok(recipients.includes(String(tenantId)));

    // Calling again after already cleared is a no-op
    const second = await duesSvc.clearNoticeIfSettled(leaseDoc, new Date());
    assert.equal(second, false);
  } finally {
    LandLease.updateOne = origUpdateOne;
    Notification.findOne = origNotifFindOne;
    Notification.create = origNotifCreate;
    User.findById = origUserFindById;
  }
});

test('clearNoticeIfSettled does NOT clear notice while another installment is still overdue', async () => {
  const past = new Date(Date.now() - 5 * 86400000);
  const future = new Date(Date.now() + 30 * 86400000);

  const leaseDoc = {
    _id: oid(),
    title: 'Two overdue lease',
    status: 'leased',
    ownerId: oid(),
    currentTenantId: oid(),
    terminationNotice: { status: 'open', reason: 'non_payment', givenAt: past, endsAt: future },
    installments: [
      { _id: oid(), number: 1, dueDate: past, amount: 500, status: 'paid' },
      { _id: oid(), number: 2, dueDate: past, amount: 500, status: 'pending' }
    ]
  };

  const origUpdateOne = LandLease.updateOne;
  let updated = false;
  LandLease.updateOne = async () => { updated = true; return { modifiedCount: 1 }; };
  try {
    const cleared = await duesSvc.clearNoticeIfSettled(leaseDoc, new Date());
    assert.equal(cleared, false);
    assert.equal(updated, false);
    assert.equal(leaseDoc.terminationNotice.status, 'open');
  } finally {
    LandLease.updateOne = origUpdateOne;
  }
});

test('payItem clears open termination notice immediately and credits ownerAmount after deducting platform commission', async () => {
  const ownerId = oid();
  const tenantId = oid();
  const adminId = oid();
  const leaseId = oid();
  const inst1Id = oid();
  const inst2Id = oid();
  const past = new Date(Date.now() - 5 * 86400000);
  const future = new Date(Date.now() + 90 * 86400000);

  const state = {
    _id: leaseId,
    title: 'Umrhai par 1 aekad',
    leaseType: 'fixed-rent',
    status: 'leased',
    ownerId,
    currentTenantId: tenantId,
    terminationNotice: { status: 'open', reason: 'non_payment', givenAt: past, endsAt: future },
    installments: [
      { _id: inst1Id, number: 1, dueDate: past, amount: 100, commission: 3, ownerAmount: 97, status: 'pending', paymentKey: null },
      { _id: inst2Id, number: 2, dueDate: future, amount: 100, commission: 3, ownerAmount: 97, status: 'pending', paymentKey: null }
    ],
    settlements: []
  };

  const origFindById = LandLease.findById;
  const origUpdateOne = LandLease.updateOne;
  const origAdminFindOne = Admin.findOne;
  const origDebit = ledger.debitIfEnough;
  const origApply = ledger.applyOnce;
  const origPassbook = ledger.recordPassbookOnce;
  const origNotifFindOne = Notification.findOne;
  const origNotifCreate = Notification.create;
  const origPlatformFindOneAndUpdate = PlatformEarning.findOneAndUpdate;
  const origVendorFind = Vendor.find;
  const origUserFindById = User.findById;

  const credits = [];
  const debits = [];

  LandLease.findById = (id) => {
    const doc = String(id) === String(leaseId) ? {
      ...state,
      installments: Object.assign(state.installments.map((x) => ({ ...x })), {
        id: (target) => state.installments.find((x) => String(x._id) === String(target))
      }),
      settlements: Object.assign([], { id: () => null })
    } : null;
    const q = Promise.resolve(doc);
    q.select = () => ({ lean: () => Promise.resolve(doc) });
    q.lean = () => Promise.resolve(doc);
    return q;
  };

  LandLease.updateOne = async (filter, update) => {
    const elem = filter.installments?.$elemMatch;
    if (elem && elem._id) {
      const target = state.installments.find((i) => String(i._id) === String(elem._id));
      if (!target) return { modifiedCount: 0 };
      if (elem.status && target.status !== elem.status) return { modifiedCount: 0 };
      if (elem.paymentKey && target.paymentKey !== elem.paymentKey) return { modifiedCount: 0 };
      if (update.$set['installments.$.status']) target.status = update.$set['installments.$.status'];
      if ('installments.$.paymentKey' in update.$set) target.paymentKey = update.$set['installments.$.paymentKey'];
      if (update.$set['installments.$.paidAt']) target.paidAt = update.$set['installments.$.paidAt'];
      return { modifiedCount: 1 };
    }
    if (filter['terminationNotice.status'] === 'open' && update.$set?.['terminationNotice.status']) {
      if (state.terminationNotice.status !== 'open') return { modifiedCount: 0 };
      const hasOverdueUnpaid = state.installments.some((i) => i.status !== 'paid' && new Date(i.dueDate) <= new Date());
      if (hasOverdueUnpaid) return { modifiedCount: 0 };
      state.terminationNotice.status = update.$set['terminationNotice.status'];
      return { modifiedCount: 1 };
    }
    return { modifiedCount: 0 };
  };

  Admin.findOne = () => ({ select: () => ({ lean: () => Promise.resolve({ _id: adminId }) }) });
  ledger.debitIfEnough = async (args) => { debits.push(args); return { applied: true, duplicate: false, balance: 500 }; };
  ledger.applyOnce = async (args) => { credits.push(args); return { applied: true, duplicate: false, balance: 500 }; };
  ledger.recordPassbookOnce = async () => {};
  Notification.findOne = async () => null;
  Notification.create = async (doc) => ({ _id: oid(), ...doc });
  PlatformEarning.findOneAndUpdate = async () => ({});
  Vendor.find = () => ({ lean: () => Promise.resolve([]) });
  User.findById = () => ({ select: () => ({ lean: () => Promise.resolve(null) }), then: (cb) => Promise.resolve(null).then(cb) });

  try {
    const res = await payItem({ leaseId, tenantId, kind: 'installment', itemId: inst1Id });
    assert.equal(res.ok, true);
    assert.equal(res.lease.terminationNotice.status, 'cleared');
    assert.equal(state.installments[0].status, 'paid');

    assert.equal(debits.length, 1);
    assert.equal(debits[0].amount, 100);
    assert.equal(String(debits[0].ownerId), String(tenantId));

    const ownerCredit = credits.find((c) => String(c.ownerId) === String(ownerId));
    const adminCredit = credits.find((c) => String(c.ownerId) === String(adminId));
    assert.equal(ownerCredit.amount, 97);
    assert.equal(adminCredit.amount, 3);
  } finally {
    LandLease.findById = origFindById;
    LandLease.updateOne = origUpdateOne;
    Admin.findOne = origAdminFindOne;
    ledger.debitIfEnough = origDebit;
    ledger.applyOnce = origApply;
    ledger.recordPassbookOnce = origPassbook;
    Notification.findOne = origNotifFindOne;
    Notification.create = origNotifCreate;
    PlatformEarning.findOneAndUpdate = origPlatformFindOneAndUpdate;
    Vendor.find = origVendorFind;
    User.findById = origUserFindById;
  }
});

test('verifyOnlinePayment clears open termination notice immediately on Razorpay capture', async () => {
  const ownerId = oid();
  const tenantId = oid();
  const adminId = oid();
  const leaseId = oid();
  const inst1Id = oid();
  const past = new Date(Date.now() - 5 * 86400000);
  const future = new Date(Date.now() + 90 * 86400000);

  const state = {
    _id: leaseId,
    title: 'Online lease',
    leaseType: 'fixed-rent',
    status: 'leased',
    ownerId,
    currentTenantId: tenantId,
    terminationNotice: { status: 'open', reason: 'non_payment', givenAt: past, endsAt: future },
    installments: [
      { _id: inst1Id, number: 1, dueDate: past, amount: 200, commission: 6, ownerAmount: 194, status: 'pending', razorpayOrderId: 'order_123', paymentKey: null }
    ],
    settlements: []
  };

  const origFindById = LandLease.findById;
  const origUpdateOne = LandLease.updateOne;
  const origAdminFindOne = Admin.findOne;
  const origApply = ledger.applyOnce;
  const origPassbook = ledger.recordPassbookOnce;
  const origNotifFindOne = Notification.findOne;
  const origNotifCreate = Notification.create;
  const origPlatformFindOneAndUpdate = PlatformEarning.findOneAndUpdate;
  const origVendorFind = Vendor.find;
  const origUserFindById = User.findById;
  const origVerify = razorpayService.verifyPayment;
  const origGetDetails = razorpayService.getPaymentDetails;

  LandLease.findById = () => {
    const doc = {
      ...state,
      installments: Object.assign(state.installments.map((x) => ({ ...x })), {
        id: (target) => state.installments.find((x) => String(x._id) === String(target))
      }),
      settlements: Object.assign([], { id: () => null })
    };
    const q = Promise.resolve(doc);
    q.select = () => ({ lean: () => Promise.resolve(doc) });
    q.lean = () => Promise.resolve(doc);
    return q;
  };
  LandLease.updateOne = async (filter, update) => {
    const elem = filter.installments?.$elemMatch;
    if (elem && elem._id) {
      const target = state.installments.find((i) => String(i._id) === String(elem._id));
      if (!target || (elem.status && target.status !== elem.status)) return { modifiedCount: 0 };
      if (update.$set['installments.$.status']) target.status = update.$set['installments.$.status'];
      if ('installments.$.paymentKey' in update.$set) target.paymentKey = update.$set['installments.$.paymentKey'];
      return { modifiedCount: 1 };
    }
    if (filter['terminationNotice.status'] === 'open' && update.$set?.['terminationNotice.status']) {
      state.terminationNotice.status = update.$set['terminationNotice.status'];
      return { modifiedCount: 1 };
    }
    return { modifiedCount: 0 };
  };
  Admin.findOne = () => ({ select: () => ({ lean: () => Promise.resolve({ _id: adminId }) }) });
  ledger.applyOnce = async () => ({ applied: true, duplicate: false, balance: 500 });
  ledger.recordPassbookOnce = async () => {};
  Notification.findOne = async () => null;
  Notification.create = async (doc) => ({ _id: oid(), ...doc });
  PlatformEarning.findOneAndUpdate = async () => ({});
  Vendor.find = () => ({ lean: () => Promise.resolve([]) });
  User.findById = () => ({ select: () => ({ lean: () => Promise.resolve(null) }), then: (cb) => Promise.resolve(null).then(cb) });
  razorpayService.verifyPayment = () => true;
  razorpayService.getPaymentDetails = async () => ({
    success: true,
    payment: { order_id: 'order_123', status: 'captured', amount: 20000 }
  });

  try {
    const res = await verifyOnlinePayment({
      leaseId, tenantId, kind: 'installment', itemId: inst1Id,
      orderId: 'order_123', paymentId: 'pay_456', signature: 'sig_ok'
    });
    assert.equal(res.ok, true);
    assert.equal(res.lease.terminationNotice.status, 'cleared');
    assert.equal(state.installments[0].status, 'paid');
  } finally {
    LandLease.findById = origFindById;
    LandLease.updateOne = origUpdateOne;
    Admin.findOne = origAdminFindOne;
    ledger.applyOnce = origApply;
    ledger.recordPassbookOnce = origPassbook;
    Notification.findOne = origNotifFindOne;
    Notification.create = origNotifCreate;
    PlatformEarning.findOneAndUpdate = origPlatformFindOneAndUpdate;
    Vendor.find = origVendorFind;
    User.findById = origUserFindById;
    razorpayService.verifyPayment = origVerify;
    razorpayService.getPaymentDetails = origGetDetails;
  }
});

test('getPayments self-heals an already-paid lease whose terminationNotice was still open', async () => {
  const ownerId = oid();
  const tenantId = oid();
  const leaseId = oid();
  const past = new Date(Date.now() - 5 * 86400000);
  const future = new Date(Date.now() + 90 * 86400000);

  const stored = {
    _id: leaseId,
    title: 'Umrhai par 1 aekad',
    leaseType: 'fixed-rent',
    sizeInAcres: 1,
    ownerId: { _id: ownerId, name: 'Landowner' },
    currentTenantId: { _id: tenantId, name: 'Tenant' },
    status: 'leased',
    agreement: { totalRent: 2, durationMonths: 12, commissionPercentage: 3 },
    installments: [
      { _id: oid(), number: 1, dueDate: past, amount: 1, commission: 0.03, ownerAmount: 0.97, status: 'paid' },
      { _id: oid(), number: 2, dueDate: future, amount: 1, commission: 0.03, ownerAmount: 0.97, status: 'pending' }
    ],
    settlements: [],
    terminationNotice: { status: 'open', reason: 'non_payment', givenAt: past, endsAt: future },
    endedReason: null,
    agreementId: oid()
  };

  const origFindById = LandLease.findById;
  const origUpdateOne = LandLease.updateOne;
  const origNotifFindOne = Notification.findOne;
  const origNotifCreate = Notification.create;
  const origUserFindById = User.findById;

  let callCount = 0;
  LandLease.findById = () => {
    callCount++;
    if (callCount === 1) {
      return { select: () => ({ lean: () => Promise.resolve({ ownerId, currentTenantId: tenantId }) }) };
    }
    const clone = JSON.parse(JSON.stringify(stored));
    return {
      select: () => ({
        populate: () => ({
          populate: () => ({
            lean: () => Promise.resolve(clone)
          })
        })
      })
    };
  };
  LandLease.updateOne = async (filter, update) => {
    if (filter['terminationNotice.status'] === 'open' && update.$set?.['terminationNotice.status'] === 'cleared') {
      stored.terminationNotice.status = 'cleared';
      return { modifiedCount: 1 };
    }
    return { modifiedCount: 0 };
  };
  Notification.findOne = async () => null;
  Notification.create = async (doc) => ({ _id: oid(), ...doc });
  User.findById = () => ({ select: () => ({ lean: () => Promise.resolve(null) }), then: (cb) => Promise.resolve(null).then(cb) });

  try {
    const res = makeRes();
    await farmerLandLeaseController.getPayments({ params: { id: leaseId }, user: { id: String(ownerId) } }, res);
    assert.equal(res.out.statusCode, 200);
    assert.equal(res.out.body.success, true);
    assert.equal(res.out.body.data.role, 'owner');
    assert.equal(res.out.body.data.terminationNotice.status, 'cleared');
    assert.equal(stored.terminationNotice.status, 'cleared');
  } finally {
    LandLease.findById = origFindById;
    LandLease.updateOne = origUpdateOne;
    Notification.findOne = origNotifFindOne;
    Notification.create = origNotifCreate;
    User.findById = origUserFindById;
  }
});
