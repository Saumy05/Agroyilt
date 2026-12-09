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
