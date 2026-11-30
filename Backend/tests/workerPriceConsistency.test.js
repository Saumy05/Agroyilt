'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const { toP, toINR, round2, workerGrossPaise, platformFeePaise } = require('../utils/workerBookingMath');
const { buildFarmerPaymentSummary, buildFarmerBill, buildWorkerPaymentSummary } = require('../services/workerFinancialService');
const { buildCard } = require('../services/farmerRequestCardService');

const oid = () => new mongoose.Types.ObjectId();

test('paise helpers and fee calculations avoid integer rupee truncation (Rs 1 @ 7% -> Rs 0.07)', () => {
  const grossP = workerGrossPaise({ rate: 1, bookingType: 'HOURLY', durationMinutes: 60 });
  const feeP = platformFeePaise(grossP, 7);
  assert.equal(grossP, 100);
  assert.equal(feeP, 7);
  assert.equal(toINR(feeP), 0.07);
  assert.equal(toINR(grossP + feeP), 1.07);
});

test('buildFarmerPaymentSummary preserves exact paise before selection (Rs 1, 1 worker, 1 hr, 7% fee)', () => {
  const req = {
    _id: oid(),
    status: 'pending',
    paymentStatus: 'not_started',
    bookingType: 'HOURLY',
    requiredWorkers: 1,
    minRate: 1,
    maxRate: 1,
    durationMinutes: 60,
    startTime: '15:15',
    endTime: '16:15',
    financialSnapshot: {
      platformChargeRate: 7,
      commissionRate: 10,
      currency: 'INR'
    }
  };

  const summary = buildFarmerPaymentSummary(req, []);
  assert.equal(summary.workerReserveAmount, 1);
  assert.equal(summary.platformChargeRate, 7);
  assert.equal(summary.platformFeeAmount, 0.07);
  assert.equal(summary.totalPaidAmount, 1.07);

  const card = buildCard(req, [], []);
  assert.equal(card.amount.value, 1.07);
});

test('buildFarmerPaymentSummary preserves frozen paise after selection without Math.round truncation', () => {
  const workerId = oid();
  const req = {
    _id: oid(),
    status: 'awaiting_farmer_confirmation',
    paymentStatus: 'pending',
    bookingType: 'HOURLY',
    requiredWorkers: 1,
    minRate: 1,
    maxRate: 1,
    durationMinutes: 60,
    selectedWorkerIds: [workerId],
    financialSnapshot: {
      maximumBudget: 1,
      workerRates: [{ workerId, offeredRate: 1, grossAmount: 1 }],
      selectedWorkerCount: 1,
      maximumWorkerAmount: 1,
      platformChargeRate: 7,
      platformChargeAmount: 0.07,
      totalPayable: 1.07,
      travelChargeTotal: 0,
      bookingType: 'HOURLY',
      durationMinutes: 60
    }
  };

  const summary = buildFarmerPaymentSummary(req, []);
  assert.equal(summary.workerReserveAmount, 1);
  assert.equal(summary.platformChargeRate, 7);
  assert.equal(summary.platformFeeAmount, 0.07);
  assert.equal(summary.totalPaidAmount, 1.07);

  const bill = buildFarmerBill(req, [], [], { isPaid: false });
  assert.equal(bill.lines[0].workerAmount, 1);
  assert.equal(bill.lines[0].platformFee, 0.07);
  assert.equal(bill.lines[0].total, 1.07);
  assert.equal(bill.total, 1.07);

  const card = buildCard(req, [], []);
  assert.equal(card.amount.value, 1.07);
});

test('fractional hourly duration matches across summary, bill, and card (45 mins @ Rs 10/hr, 7% fee)', () => {
  const req = {
    _id: oid(),
    status: 'pending',
    paymentStatus: 'not_started',
    bookingType: 'HOURLY',
    requiredWorkers: 1,
    minRate: 10,
    maxRate: 10,
    durationMinutes: 45,
    financialSnapshot: {
      platformChargeRate: 7,
      commissionRate: 10,
      currency: 'INR'
    }
  };

  const summary = buildFarmerPaymentSummary(req, []);
  assert.equal(summary.workerReserveAmount, 7.5);
  assert.equal(summary.platformFeeAmount, 0.53);
  assert.equal(summary.totalPaidAmount, 8.03);

  const card = buildCard(req, [], []);
  assert.equal(card.amount.value, 8.03);
});

test('0% platform fee is honoured without falling back to default rate', () => {
  const req = {
    _id: oid(),
    status: 'pending',
    paymentStatus: 'not_started',
    bookingType: 'HOURLY',
    requiredWorkers: 1,
    minRate: 1,
    maxRate: 1,
    durationMinutes: 60,
    financialSnapshot: {
      platformChargeRate: 0,
      commissionRate: 0,
      currency: 'INR'
    }
  };

  const summary = buildFarmerPaymentSummary(req, []);
  assert.equal(summary.platformChargeRate, 0);
  assert.equal(summary.platformFeeAmount, 0);
  assert.equal(summary.totalPaidAmount, 1);
});

test('buildFarmerPaymentSummary computes unusedWorkerReserve in paise matching settlement refund', () => {
  const req = {
    _id: oid(),
    status: 'completed',
    paymentStatus: 'success',
    bookingType: 'HOURLY',
    requiredWorkers: 1,
    minRate: 10,
    maxRate: 10,
    durationMinutes: 45,
    financialSnapshot: {
      maximumBudget: 10,
      selectedWorkerCount: 1,
      maximumWorkerAmount: 7.5,
      platformChargeRate: 7,
      platformChargeAmount: 0.53,
      totalPayable: 8.03
    }
  };
  const assignments = [{
    _id: oid(),
    parentRequestId: req._id,
    assignmentStatus: 'COMPLETED',
    settlementStatus: 'SETTLED',
    grossAmount: 5.25,
    agreedRate: 10
  }];

  const summary = buildFarmerPaymentSummary(req, assignments);
  assert.equal(summary.workerReserveAmount, 7.5);
  assert.equal(summary.actualWorkerAmount, 5.25);
  assert.equal(summary.unusedWorkerReserve, 2.25);
  assert.equal(summary.refundAmount, 2.25);
});

test('buildWorkerPaymentSummary fallback uses floor paise math without integer rounding', () => {
  const wp = buildWorkerPaymentSummary({
    agreedRate: 1,
    rateUnit: 'hourly',
    grossAmount: 1,
    commissionRate: 7
  });
  assert.equal(wp.commissionAmount, 0.07);
  assert.equal(wp.netEarning, 0.93);
});

test('WorkerBookingRequest financialSnapshot schema retains bookingType, numberOfDays, and durationMinutes', () => {
  const doc = new WorkerBookingRequest({
    farmerId: oid(),
    bookingType: 'DAILY',
    workCategory: 'Harvesting',
    workTitle: 'Test',
    workDescription: 'Test work',
    requiredWorkers: 2,
    location: { city: 'Indore' },
    expiresAt: new Date(Date.now() + 60000),
    financialSnapshot: {
      maximumBudget: 100,
      selectedWorkerCount: 2,
      maximumWorkerAmount: 600,
      platformChargeRate: 7,
      platformChargeAmount: 42,
      totalPayable: 642,
      bookingType: 'DAILY',
      numberOfDays: 3,
      durationMinutes: null
    }
  });

  assert.equal(doc.financialSnapshot.bookingType, 'DAILY');
  assert.equal(doc.financialSnapshot.numberOfDays, 3);
  assert.equal(doc.financialSnapshot.durationMinutes, null);
  assert.equal(round2(doc.financialSnapshot.totalPayable), 642);
  assert.equal(toP(0.07), 7);
});
