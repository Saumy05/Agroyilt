const test = require('node:test');
const assert = require('node:assert');
const { hideContactsIfClosed } = require('../utils/closedBookingPrivacy');

test('closed booking: phones and exact address are gone, area stays', () => {
  const v = hideContactsIfClosed({ status: 'completed', address: { addressLine1: 'x', city: 'Satna', lat: 1, lng: 2 }, userId: { name: 'A', phone: '9' }, workerId: { phone: '8' }, vendorId: { businessName: 'V', phone: '7' } });
  assert.equal(v.userId.phone, undefined);
  assert.equal(v.workerId.phone, undefined);
  assert.equal(v.vendorId.phone, undefined);
  assert.equal(v.userId.name, 'A');
  assert.deepEqual(v.address, { city: 'Satna' });
  assert.equal(v.contactHidden, true);
});

test('open booking is left untouched', () => {
  const view = { status: 'confirmed', userId: { phone: '9' }, address: { lat: 1 } };
  assert.equal(hideContactsIfClosed(view), view);
});

test('lists: closed items lose phones, open ones keep them', () => {
  const { hideContactsInList } = require('../utils/closedBookingPrivacy');
  const out = hideContactsInList([{ status: 'cancelled', userId: { name: 'A', phone: '1' } }, { status: 'confirmed', userId: { phone: '2' } }]);
  assert.equal(out[0].userId.phone, undefined);
  assert.equal(out[1].userId.phone, '2');
});

test('notifications sent to farmers / vendors / workers carry no phone numbers', async () => {
  const mongoose = require('mongoose');
  const Notification = require('../models/Notification');
  const { withoutPhones } = require('../utils/closedBookingPrivacy');
  const n = new Notification({ userId: new mongoose.Types.ObjectId(), type: 'booking_created', title: 't', message: 'm', data: { customerName: 'A', customerPhone: '9', bookingId: 'b1' } });
  const out = withoutPhones(n);
  assert.equal(out.data.customerPhone, undefined);
  assert.equal(out.data.customerName, 'A');
});
