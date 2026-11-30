'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const LandLease = require('../models/LandLease');
const LeaseAgreement = require('../models/LeaseAgreement');
const Notification = require('../models/Notification');
const User = require('../models/User');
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

test('deleteLand blocks deletion for leased, inactive, or ended listings', async () => {
  const ownerId = oid();
  const leaseId = oid();
  const origFindOne = LandLease.findOne;
  const origFindOneAndDelete = LandLease.findOneAndDelete;

  let deletedCalled = false;
  LandLease.findOneAndDelete = async () => { deletedCalled = true; return null; };

  try {
    for (const bad of [
      { _id: leaseId, ownerId, status: 'leased', currentTenantId: oid(), installments: [], settlements: [] },
      { _id: leaseId, ownerId, status: 'inactive', endedReason: null, installments: [], settlements: [] },
      { _id: leaseId, ownerId, status: 'active', endedReason: 'non_payment', installments: [], settlements: [] }
    ]) {
      LandLease.findOne = async () => bad;
      const res = makeRes();
      await farmerLandLeaseController.deleteLand({ params: { id: leaseId }, user: { id: String(ownerId) } }, res);
      assert.equal(res.out.statusCode, 400);
      assert.equal(res.out.body.success, false);
      assert.equal(deletedCalled, false);
    }
  } finally {
    LandLease.findOne = origFindOne;
    LandLease.findOneAndDelete = origFindOneAndDelete;
  }
});

test('deleteLand blocks deletion when agreement is FULLY_EXECUTED or both parties have signed', async () => {
  const ownerId = oid();
  const leaseId = oid();
  const agId = oid();

  const origFindOne = LandLease.findOne;
  const origAgFindById = LeaseAgreement.findById;
  const origFindOneAndDelete = LandLease.findOneAndDelete;

  let deletedCalled = false;
  LandLease.findOne = async () => ({
    _id: leaseId, ownerId, status: 'agreement_pending', agreementId: agId, currentTenantId: oid(), installments: [], settlements: []
  });
  LeaseAgreement.findById = async () => ({
    _id: agId, leaseId, status: 'FULLY_EXECUTED',
    signatures: { landowner: { signed: true }, farmer: { signed: true } }
  });
  LandLease.findOneAndDelete = async () => { deletedCalled = true; return null; };

  try {
    const res = makeRes();
    await farmerLandLeaseController.deleteLand({ params: { id: leaseId }, user: { id: String(ownerId) } }, res);
    assert.equal(res.out.statusCode, 400);
    assert.equal(res.out.body.success, false);
    assert.equal(deletedCalled, false);
  } finally {
    LandLease.findOne = origFindOne;
    LeaseAgreement.findById = origAgFindById;
    LandLease.findOneAndDelete = origFindOneAndDelete;
  }
});

test('deleteLand cancels unsigned agreement, notifies farmer, and deletes agreement_pending listing', async () => {
  const ownerId = oid();
  const farmerId = oid();
  const leaseId = oid();
  const agId = oid();
  const offerId = oid();

  const leaseState = {
    _id: leaseId,
    title: 'Test Farm',
    ownerId,
    status: 'agreement_pending',
    agreementId: agId,
    currentTenantId: farmerId,
    endedReason: null,
    installments: [],
    settlements: []
  };
  const agState = {
    _id: agId,
    leaseId,
    offerId,
    status: 'PARTIALLY_SIGNED',
    landowner: { userId: ownerId },
    farmer: { userId: farmerId },
    signatures: { landowner: { signed: true }, farmer: { signed: false } }
  };

  const origFindOne = LandLease.findOne;
  const origUpdateOne = LandLease.updateOne;
  const origFindById = LandLease.findById;
  const origFindOneAndDelete = LandLease.findOneAndDelete;
  const origAgFindById = LeaseAgreement.findById;
  const origAgFindOneAndUpdate = LeaseAgreement.findOneAndUpdate;
  const origNotifFindOne = Notification.findOne;
  const origNotifCreate = Notification.create;
  const origUserFindById = User.findById;

  const notifications = [];
  LandLease.findOne = async () => ({ ...leaseState });
  LandLease.findById = () => ({ select: () => ({ lean: () => Promise.resolve({ title: leaseState.title }) }) });
  LandLease.updateOne = async (filter, update) => {
    if (String(filter._id) === String(leaseId) && filter.status === 'agreement_pending') {
      leaseState.status = update.$set.status;
      leaseState.currentTenantId = update.$set.currentTenantId;
      leaseState.agreementId = update.$set.agreementId;
      return { modifiedCount: 1 };
    }
    return { modifiedCount: 0 };
  };
  LandLease.findOneAndDelete = async (filter) => {
    if (String(filter._id) === String(leaseId) && filter.currentTenantId === null && filter.status.$in.includes(leaseState.status)) {
      return { ...leaseState };
    }
    return null;
  };
  LeaseAgreement.findById = async () => ({ ...agState });
  LeaseAgreement.findOneAndUpdate = async (filter, update) => {
    if (String(filter._id) === String(agId) && filter.status.$in.includes(agState.status)) {
      agState.status = update.$set.status;
      return { ...agState };
    }
    return null;
  };
  Notification.findOne = async () => null;
  Notification.create = async (doc) => { const r = { _id: oid(), ...doc }; notifications.push(r); return r; };
  User.findById = () => ({ select: () => ({ lean: () => Promise.resolve(null) }), then: (cb) => Promise.resolve(null).then(cb) });

  try {
    const res = makeRes();
    await farmerLandLeaseController.deleteLand({ params: { id: leaseId }, user: { id: String(ownerId) } }, res);
    assert.equal(res.out.statusCode, 200);
    assert.equal(res.out.body.success, true);
    assert.equal(agState.status, 'CANCELLED');
    assert.equal(leaseState.status, 'active');
    assert.equal(leaseState.currentTenantId, null);

    await new Promise((r) => setTimeout(r, 15));
    assert.ok(notifications.some((n) => String(n.userId) === String(farmerId)));
  } finally {
    LandLease.findOne = origFindOne;
    LandLease.updateOne = origUpdateOne;
    LandLease.findById = origFindById;
    LandLease.findOneAndDelete = origFindOneAndDelete;
    LeaseAgreement.findById = origAgFindById;
    LeaseAgreement.findOneAndUpdate = origAgFindOneAndUpdate;
    Notification.findOne = origNotifFindOne;
    Notification.create = origNotifCreate;
    User.findById = origUserFindById;
  }
});

test('deleteLand returns 409 and does not delete if the other party completes signing concurrently', async () => {
  const ownerId = oid();
  const leaseId = oid();
  const agId = oid();

  const origFindOne = LandLease.findOne;
  const origAgFindById = LeaseAgreement.findById;
  const origAgFindOneAndUpdate = LeaseAgreement.findOneAndUpdate;
  const origFindOneAndDelete = LandLease.findOneAndDelete;

  let deletedCalled = false;
  LandLease.findOne = async () => ({
    _id: leaseId, ownerId, status: 'agreement_pending', agreementId: agId, currentTenantId: oid(), installments: [], settlements: []
  });
  LeaseAgreement.findById = async () => ({
    _id: agId, leaseId, status: 'PARTIALLY_SIGNED',
    signatures: { landowner: { signed: true }, farmer: { signed: false } }
  });
  // Concurrent execution flipped agreement to FULLY_EXECUTED before cancel could claim it
  LeaseAgreement.findOneAndUpdate = async () => null;
  LandLease.findOneAndDelete = async () => { deletedCalled = true; return null; };

  try {
    const res = makeRes();
    await farmerLandLeaseController.deleteLand({ params: { id: leaseId }, user: { id: String(ownerId) } }, res);
    assert.equal(res.out.statusCode, 409);
    assert.equal(res.out.body.success, false);
    assert.equal(deletedCalled, false);
  } finally {
    LandLease.findOne = origFindOne;
    LeaseAgreement.findById = origAgFindById;
    LeaseAgreement.findOneAndUpdate = origAgFindOneAndUpdate;
    LandLease.findOneAndDelete = origFindOneAndDelete;
  }
});

test('deleteLand allows deleting an active listing with no tenant or agreement', async () => {
  const ownerId = oid();
  const leaseId = oid();

  const origFindOne = LandLease.findOne;
  const origFindOneAndDelete = LandLease.findOneAndDelete;

  const doc = { _id: leaseId, ownerId, status: 'active', currentTenantId: null, agreementId: null, endedReason: null, installments: [], settlements: [] };
  LandLease.findOne = async () => doc;
  LandLease.findOneAndDelete = async () => doc;

  try {
    const res = makeRes();
    await farmerLandLeaseController.deleteLand({ params: { id: leaseId }, user: { id: String(ownerId) } }, res);
    assert.equal(res.out.statusCode, 200);
    assert.equal(res.out.body.success, true);
  } finally {
    LandLease.findOne = origFindOne;
    LandLease.findOneAndDelete = origFindOneAndDelete;
  }
});
