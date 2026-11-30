'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildVendorBookingAlertPayload } = require('../services/bookingSettlementService');
const firebaseAdminSvc = require('../services/firebaseAdmin');

test('buildVendorBookingAlertPayload includes ordered items, piece quantity, unit label, and rental duration', () => {
  const booking = {
    _id: '65f1a2b3c4d5e6f7a8b9c0d1',
    bookingNumber: 'BK12345',
    serviceName: 'Sprinkler Pipe Set',
    serviceCategory: 'Sprinkler Irrigation Pipe',
    equipmentId: '65f1a2b3c4d5e6f7a8b9c0d2',
    unitsBooked: 12,
    rental_type: 'daily',
    fulfillmentMode: 'rental',
    estimatedDuration: 3,
    bookedItems: [
      { brandName: 'Jain', card: { title: 'Sprinkler Pipe Set', price: 900 }, quantity: 1 }
    ],
    selectedImplements: [{ title: 'Nozzle Kit' }],
    finalAmount: 1000,
    basePrice: 900,
    advancePaidAmount: 1000,
    paymentMethod: 'online',
    paymentStatus: 'success',
    address: { city: 'Satna', state: 'MP' }
  };

  const payload = buildVendorBookingAlertPayload(booking, {
    serviceTitle: 'Sprinkler Pipe Set',
    customerName: 'Ramesh',
    customerPhone: '9999999999',
    distance: 2.4,
    unitLabel: 'pipe',
    equipmentName: 'HDPE Sprinkler Pipe'
  });

  assert.equal(payload.unitsBooked, 12);
  assert.equal(payload.unitLabel, 'pipe');
  assert.equal(payload.equipmentName, 'HDPE Sprinkler Pipe');
  assert.equal(payload.rental_type, 'daily');
  assert.equal(payload.estimatedDuration, 3);
  assert.equal(payload.fulfillmentMode, 'rental');
  assert.equal(payload.bookedItems.length, 1);
  assert.equal(payload.bookedItems[0].card.title, 'Sprinkler Pipe Set');
  assert.equal(payload.selectedImplements.length, 1);
});

test('sendNewBookingNotification includes quantity in body and data for piece bookings', async () => {
  const originalSend = firebaseAdminSvc.sendNotificationToVendor;
  const captured = [];
  firebaseAdminSvc.sendNotificationToVendor = async (vendorId, payload) => {
    captured.push({ vendorId, payload });
  };

  const fnsPath = require.resolve('../services/firebaseNotificationService');
  delete require.cache[fnsPath];
  const { sendNewBookingNotification } = require('../services/firebaseNotificationService');

  try {
    await sendNewBookingNotification('65f1a2b3c4d5e6f7a8b9c0d9', {
      bookingId: '65f1a2b3c4d5e6f7a8b9c0d1',
      serviceName: 'Sprinkler Pipe Set',
      unitsBooked: 12,
      unitLabel: 'pipe',
      rental_type: 'daily',
      estimatedDuration: 2,
      customerName: 'Ramesh',
      price: 500
    });

    assert.equal(captured.length, 1);
    assert.equal(captured[0].vendorId, '65f1a2b3c4d5e6f7a8b9c0d9');
    assert.match(captured[0].payload.body, /12 pipe/);
    assert.equal(captured[0].payload.data.unitsBooked, '12');
    assert.equal(captured[0].payload.data.unitLabel, 'pipe');
    assert.equal(captured[0].payload.data.rental_type, 'daily');
    assert.equal(captured[0].payload.data.estimatedDuration, '2');
  } finally {
    firebaseAdminSvc.sendNotificationToVendor = originalSend;
    delete require.cache[fnsPath];
  }
});
