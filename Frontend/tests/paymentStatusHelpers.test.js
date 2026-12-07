import test from 'node:test';
import assert from 'node:assert/strict';
import { isOnlinePaidStatus, isCashPaidStatus, isPaymentReceivedStatus, getPaymentState } from '../src/utils/bookingDisplay.js';

test('the server sends lowercase payment statuses and the helpers read them', () => {
  assert.equal(isOnlinePaidStatus('success'), true);
  assert.equal(isOnlinePaidStatus('SUCCESS'), true);
  assert.equal(isOnlinePaidStatus('collected_by_vendor'), false);
  assert.equal(isCashPaidStatus('collected_by_vendor'), true);
  assert.equal(isPaymentReceivedStatus('success'), true);
  assert.equal(isPaymentReceivedStatus('collected_by_vendor'), true);
  for (const s of ['pending', 'partial', 'refunded', 'payment_default', null, undefined, '']) {
    assert.equal(isPaymentReceivedStatus(s), false, String(s));
  }
});

test('an online-paid booking is shown as paid online', () => {
  assert.equal(getPaymentState({ paymentStatus: 'success', paymentMethod: 'razorpay', status: 'confirmed' }).isPaid, true);
});

test('a payment default reads as dues, not as a pending payment, and as cleared once the dues are paid', () => {
  const open = getPaymentState({ paymentStatus: 'payment_default', status: 'completed', paymentDefault: { status: 'OPEN', amount: 800 } });
  assert.equal(open.isPaid, false);
  assert.equal(open.label, 'Unpaid (Added to Dues)');
  assert.equal(open.vendorLabel, 'Paid by Platform');
  const cleared = getPaymentState({ paymentStatus: 'payment_default', status: 'completed', paymentDefault: { status: 'PAID', amount: 800 } });
  assert.equal(cleared.isPaid, true);
  assert.equal(cleared.label, 'Dues Cleared');
});
