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

test('the cash amount the vendor sees is the whole-rupee amount the server settles, with the change shown', async () => {
  const { getCashDue } = await import('../src/utils/bookingDisplay.js');
  assert.deepEqual(getCashDue(1234.56), { exact: 1234.56, cashDue: 1235, cashChange: 0.44 });
  assert.deepEqual(getCashDue(500), { exact: 500, cashDue: 500, cashChange: 0 });
  assert.deepEqual(getCashDue(0.5), { exact: 0.5, cashDue: 1, cashChange: 0.5 });
  assert.equal(getCashDue(1234.0000001).cashDue, 1234);   // float noise must not add a rupee
  assert.deepEqual(getCashDue(-5), { exact: 0, cashDue: 0, cashChange: 0 });
  assert.equal(getCashDue(undefined).cashDue, 0);
});
