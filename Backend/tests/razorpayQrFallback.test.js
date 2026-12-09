const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

// A fake Razorpay: QR Codes are "not enabled" (the real message), payment links work.
process.env.RAZORPAY_KEY_ID = 'rzp_test_x';
process.env.RAZORPAY_KEY_SECRET = 'secret';
const calls = [];
class FakeRazorpay {
  constructor() {
    this.qrCode = {
      create: async () => { const e = new Error('x'); e.statusCode = 400; e.error = { description: 'The requested URL was not found on the server.' }; throw e; },
      fetchAllPayments: async () => ({ items: [] }),
      close: async () => ({})
    };
    this.paymentLink = {
      create: async (body) => { calls.push(body); return { id: 'plink_123', short_url: 'https://rzp.io/i/abc' }; },
      fetch: async () => ({ id: 'plink_123', status: 'paid', payments: [{ payment_id: 'pay_1', amount: 5000, status: 'captured' }] }),
      cancel: async () => ({})
    };
  }
}
const razorpayPath = require.resolve('razorpay', { paths: [path.join(__dirname, '..')] });
require.cache[razorpayPath] = { id: razorpayPath, filename: razorpayPath, loaded: true, exports: FakeRazorpay };

const rzp = require('../services/razorpayService');

test('QR Codes not enabled: falls back to a payment link drawn as a QR', async () => {
  const out = await rzp.createUpiQr({ amount: 50, name: 'n', description: 'd', closeBy: new Date(Date.now() + 15 * 60 * 1000), notes: { agyRefId: 'AGY_1' } });
  assert.equal(out.success, true);
  assert.equal(out.qr.id, 'plink_123');
  assert.match(out.qr.image_url, /^data:image\/png;base64,/);
  assert.equal(calls[0].amount, 5000);
  assert.equal(calls[0].reference_id, 'AGY_1');
  assert.ok(calls[0].expire_by - Math.floor(Date.now() / 1000) >= 15 * 60); // Razorpay needs 15 minutes at least
});

test('a paid payment link shows up as a captured payment', async () => {
  const out = await rzp.fetchQrPayments('plink_123');
  assert.deepEqual(out.payments, [{ id: 'pay_1', amount: 5000, status: 'captured' }]);
});
