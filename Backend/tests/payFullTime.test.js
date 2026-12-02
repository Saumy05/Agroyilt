// HOURLY "pay the full booked time": what the farmer's choice adds (same paise maths as repriceHourlyByTime and the cash builder).
// Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { fullTimeOption } = require('../services/workerSettlementService');

const job = (over = {}) => ({
  bookingType: 'HOURLY', agreedRate: 100, workedMinutes: 150, bookedBaseMinutes: 240,
  workStatus: 'SUBMITTED', completionStatus: 'PENDING', settlementStatus: 'PENDING',
  paymentMethod: 'cash', isCashBooking: true, ...over
});
const parent = (over = {}) => ({ bookingType: 'HOURLY', paymentMethod: 'cash', financialSnapshot: { platformChargeRate: 10 }, ...over });

test('cash: the extra is the unpaid time plus its platform fee', () => {
  const o = fullTimeOption(job(), parent());
  // 4h = 400 + 40 fee; 2.5h = 250 + 25 fee -> 165
  assert.equal(o.available, true);
  assert.equal(o.isCash, true);
  assert.equal(o.extraAmount, 165);
});

test('online: the extra is the unpaid time only (the platform fee was prepaid and is kept either way)', () => {
  const o = fullTimeOption(job({ paymentMethod: 'online', isCashBooking: false }), parent({ paymentMethod: 'online' }));
  assert.equal(o.isCash, false);
  assert.equal(o.extraAmount, 150);
});

test('not offered for theka, or before the time is priced', () => {
  assert.equal(fullTimeOption(job({ bookingType: 'DAILY' }), parent()), null); // today not priced yet
  assert.equal(fullTimeOption(job({ bookingType: 'THEKA' }), parent()), null);
  assert.equal(fullTimeOption(job({ workedMinutes: null }), parent()), null);
});

test('not offered when the full time was worked, the job is finished, or it is in a dispute', () => {
  assert.equal(fullTimeOption(job({ workedMinutes: 240 }), parent()).available, false);
  assert.equal(fullTimeOption(job({ completionStatus: 'OTP_VERIFIED' }), parent()).available, false);
  assert.equal(fullTimeOption(job({ endOtpDispute: { isActive: true } }), parent()).available, false);
  assert.equal(fullTimeOption(job({ endOtpDispute: { isActive: false, workerPercent: 50 } }), parent()).available, false);
});

test('once chosen it shows as chosen and is not offered again', () => {
  const o = fullTimeOption(job({ payFullTime: true }), parent());
  assert.equal(o.chosen, true);
  assert.equal(o.available, false);
});
