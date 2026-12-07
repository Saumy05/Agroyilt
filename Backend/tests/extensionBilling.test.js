'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { computeMachineryBase } = require('../services/bookingSettlementService');

const NOW = new Date('2026-01-01T10:00:00Z');
const base = (over) => ({
  fulfillmentMode: 'rental', basePrice: 1000, estimatedDuration: 1, startedAt: new Date(NOW.getTime() - 24 * 3600000),
  serviceTimer: { status: 'NOT_STARTED', logs: [], accumulatedActiveSeconds: 0 }, ...over
});

test('a daily rental bill adds the approved extension as its own line', () => {
  const eq = { listingType: 'rental', pricing: { daily: { isEnabled: true, price: 1000 } } };
  const plain = computeMachineryBase({ booking: base({ rental_type: 'daily' }), equipment: eq, now: NOW });
  const ext = computeMachineryBase({ booking: base({ rental_type: 'daily', extensionChargesTotal: 300 }), equipment: eq, now: NOW });
  assert.equal(ext.base, plain.base + 300);
  assert.ok(ext.lines.some((l) => l.label === 'Approved extension' && l.amount === 300));
});

test('an hourly rental is billed on time used, so the extension is not added twice', () => {
  const eq = { listingType: 'rental', pricing: { hourly: { isEnabled: true, price: 100 } } };
  const plain = computeMachineryBase({ booking: base({ rental_type: 'hourly' }), equipment: eq, now: NOW });
  const ext = computeMachineryBase({ booking: base({ rental_type: 'hourly', extensionChargesTotal: 300 }), equipment: eq, now: NOW });
  assert.equal(ext.base, plain.base);
});
