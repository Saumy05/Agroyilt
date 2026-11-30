'use strict';

// Tests for machinery service vs rental mode detection, timer safety, rate resolution,
// and price calculation consistency.
// Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isRentalBooking,
  hasStartedServiceTimer,
  isTimerServiceBooking
} = require('../utils/machineryMode');
const {
  closeServiceTimer,
  computeMachineryBase,
  resolveTimerRatePerMinute,
  finalizeMachineryBilling
} = require('../services/bookingSettlementService');
const Settings = require('../models/Settings');
const VendorBill = require('../models/VendorBill');
const Booking = require('../models/Booking');

const NOW = new Date('2026-11-24T03:00:00.000Z');

test('isRentalBooking respects explicit service mode even when category requiresDriver defaults to false', () => {
  const tractorService = {
    fulfillmentMode: 'service',
    rental_type: 'hourly',
    categoryId: { fulfillmentMode: 'service', requiresDriver: false },
    equipmentId: { listingType: 'service' }
  };
  assert.equal(isRentalBooking(tractorService), false);
  assert.equal(isTimerServiceBooking(tractorService), true);

  const tractorRental = {
    fulfillmentMode: 'rental',
    rental_type: 'hourly',
    categoryId: { fulfillmentMode: 'rental', requiresDriver: false },
    equipmentId: { listingType: 'rental' }
  };
  assert.equal(isRentalBooking(tractorRental), true);
  assert.equal(isTimerServiceBooking(tractorRental), false);
});

test('isTimerServiceBooking excludes land_based, daily, monthly, distance_based, and rentals', () => {
  const base = {
    fulfillmentMode: 'service',
    categoryId: { fulfillmentMode: 'service', requiresDriver: true },
    equipmentId: { listingType: 'service' }
  };
  assert.equal(isTimerServiceBooking({ ...base, rental_type: 'hourly' }), true);
  assert.equal(isTimerServiceBooking({ ...base, rental_type: 'land_based' }), false);
  assert.equal(isTimerServiceBooking({ ...base, rental_type: 'daily' }), false);
  assert.equal(isTimerServiceBooking({ ...base, rental_type: 'monthly' }), false);
  assert.equal(isTimerServiceBooking({ ...base, rental_type: 'distance_based' }), false);
});

test('closeServiceTimer never mutates an unstarted timer to COMPLETED (prevents ghost ₹15 bill)', () => {
  const booking = {
    fulfillmentMode: 'rental',
    rental_type: 'hourly',
    basePrice: 2,
    estimatedDuration: 1,
    startedAt: new Date(NOW.getTime() - 9 * 60000),
    serviceTimer: {
      status: 'NOT_STARTED',
      ratePerMinute: 0,
      accumulatedActiveSeconds: 0,
      logs: []
    }
  };

  closeServiceTimer(booking, NOW, 'COMPLETED');
  assert.equal(booking.serviceTimer.status, 'NOT_STARTED');
  assert.equal(hasStartedServiceTimer(booking), false);

  const calc = computeMachineryBase({
    booking,
    equipment: { listingType: 'rental', pricing: { hourly: { isEnabled: true, price: 2 } } },
    now: NOW
  });
  assert.equal(calc.hasTimer, false);
  assert.equal(calc.base, 2);
});

test('even if an unstarted timer has status COMPLETED with no START log, computeMachineryBase does not bill ₹15/min', () => {
  const booking = {
    fulfillmentMode: 'service',
    rental_type: 'hourly',
    basePrice: 2,
    estimatedDuration: 1,
    startedAt: new Date(NOW.getTime() - 9 * 60000),
    serviceTimer: {
      status: 'COMPLETED',
      ratePerMinute: 0,
      accumulatedActiveSeconds: 0,
      logs: []
    }
  };
  assert.equal(hasStartedServiceTimer(booking), false);
  const calc = computeMachineryBase({
    booking,
    equipment: { listingType: 'service', pricing: { hourly: { isEnabled: true, price: 2 } } },
    now: NOW
  });
  assert.equal(calc.hasTimer, false);
  assert.equal(calc.base, 2);
});

test('resolveTimerRatePerMinute preserves precision for low hourly rates (₹2/hr = ₹2.00 for 60 mins) and uses basePrice fallback', () => {
  const eq = { listingType: 'service', pricing: { hourly: { isEnabled: true, price: 2 } } };
  const booking = {
    fulfillmentMode: 'service',
    rental_type: 'hourly',
    basePrice: 2,
    estimatedDuration: 1,
    durationMinutes: 60,
    serviceTimer: {
      status: 'RUNNING',
      accumulatedActiveSeconds: 3600,
      ratePerMinute: 0,
      logs: [{ action: 'START' }]
    }
  };

  const rate = resolveTimerRatePerMinute({ booking, equipment: eq });
  assert.equal(rate, 0.0333);

  const calc = computeMachineryBase({ booking, equipment: eq, now: NOW });
  assert.equal(calc.hasTimer, true);
  assert.equal(calc.totalActiveMinutes, 60);
  assert.equal(calc.base, 2);

  // Even without equipment document, basePrice / bookedMinutes is used (never ₹15/min)
  const rateWithoutEq = resolveTimerRatePerMinute({ booking, equipment: null });
  assert.equal(rateWithoutEq, 0.0333);
});

test('land_based service bills by workUnits (acres) and never by live timer fallback', () => {
  const booking = {
    fulfillmentMode: 'service',
    rental_type: 'land_based',
    landSize: '2 Acres',
    basePrice: 1600,
    startedAt: new Date(NOW.getTime() - 30 * 60000),
    serviceTimer: {
      status: 'NOT_STARTED',
      ratePerMinute: 0,
      accumulatedActiveSeconds: 0,
      logs: []
    }
  };
  const eq = {
    listingType: 'service',
    pricing: { land_based: { isEnabled: true, price: 800 } }
  };

  const calc = computeMachineryBase({ booking, equipment: eq, workUnits: 2.5, now: NOW });
  assert.equal(calc.hasTimer, false);
  assert.equal(calc.base, 2000);
  assert.equal(calc.lines[0].label, '2.5 acre × ₹800/acre');
});

test('rental duration billing respects hourly (10m) and daily (60m) grace periods and safe basePrice fallback', () => {
  const eqHourly = { listingType: 'rental', pricing: { hourly: { isEnabled: true, price: 100 } } };
  const withinHourlyGrace = {
    fulfillmentMode: 'rental',
    rental_type: 'hourly',
    estimatedDuration: 1,
    startedAt: new Date(NOW.getTime() - 65 * 60000) // 1h 5m -> within 10m grace -> 1 hr
  };
  assert.equal(computeMachineryBase({ booking: withinHourlyGrace, equipment: eqHourly, now: NOW }).base, 100);

  const pastHourlyGrace = {
    ...withinHourlyGrace,
    startedAt: new Date(NOW.getTime() - 75 * 60000) // 1h 15m -> 2 hrs
  };
  assert.equal(computeMachineryBase({ booking: pastHourlyGrace, equipment: eqHourly, now: NOW }).base, 200);

  // Missing equipment fallback: 3-hour booking with basePrice 600 should infer ₹200/hr, not ₹600/hr
  const fallbackMultiHour = {
    fulfillmentMode: 'rental',
    rental_type: 'hourly',
    estimatedDuration: 3,
    basePrice: 600,
    startedAt: new Date(NOW.getTime() - 180 * 60000) // 3h
  };
  assert.equal(computeMachineryBase({ booking: fallbackMultiHour, equipment: null, now: NOW }).base, 600);
});

test('finalizeMachineryBilling applies booking.discount consistently to grandTotal', async () => {
  const origSettings = Settings.findOne;
  const origBillUpdate = VendorBill.findOneAndUpdate;
  const origBookingSave = Booking.prototype.save;

  Settings.findOne = () => ({ lean: () => Promise.resolve({ rentalGstPercentage: 5, bookingCommissionPercentage: 7 }) });
  VendorBill.findOneAndUpdate = async (_q, update) => ({ _id: 'bill1', ...update.$set });

  try {
    const booking = {
      _id: 'b1',
      bookingNumber: 'BK-TEST-1',
      vendorId: 'v1',
      userId: 'u1',
      fulfillmentMode: 'service',
      rental_type: 'hourly',
      basePrice: 100,
      discount: 20,
      platformFeePercentage: 3,
      travelCharge: 0,
      advancePaidAmount: 0,
      startedAt: new Date(NOW.getTime() - 60 * 60000),
      serviceTimer: {
        status: 'COMPLETED',
        accumulatedActiveSeconds: 3600,
        ratePerMinute: 1.6667, // ₹100/hr
        logs: [{ action: 'START' }]
      },
      save: async function () { return this; }
    };
    const eq = { listingType: 'service', pricing: { hourly: { isEnabled: true, price: 100 } } };
    const res = await finalizeMachineryBilling(booking, { equipment: eq, now: NOW });
    // base = 100, discount = 20 -> discountedBase = 80, gst (5% of 80) = 4, platformFee (3% of 80) = 2.4 -> grandTotal = 86.4
    assert.equal(res.bill.originalServiceBase, 100);
    assert.equal(res.bill.originalGST, 4);
    assert.equal(res.bill.platformFee, 2.4);
    assert.equal(res.grandTotal, 86.4);
  } finally {
    Settings.findOne = origSettings;
    VendorBill.findOneAndUpdate = origBillUpdate;
    Booking.prototype.save = origBookingSave;
  }
});
