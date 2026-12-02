// DAILY pay by time: a day pays for the minutes worked, and cash / settlement / full-pay all read that same number.
// Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { priceDay, dailyEarnedPaise } = require('../utils/dailyPay');
const { buildWorkerCashCollection, calculateDailyWorkerSettlement } = require('../services/workerFinancialService');
const { fullTimeOption } = require('../services/workerSettlementService');

const at = (h, m = 0) => new Date(Date.UTC(2026, 11, 2, h, m));
const log = (dayNumber, over = {}) => ({ dayNumber, grossAmount: null, ...over });
const job = (over = {}) => ({
  _id: 'a1', workerId: 'w1', bookingType: 'DAILY', agreedRate: 800, bookedDays: 2, workedDays: 0, currentDayIndex: 1,
  grossAmount: 1600, commissionAmount: 160, netEarning: 1440, commissionRate: 10,
  workStatus: 'SUBMITTED', completionStatus: 'PENDING', settlementStatus: 'PENDING',
  paymentMethod: 'cash', isCashBooking: true, dailyLogs: [log(1), log(2)], ...over
});
const parent = { bookingType: 'DAILY', paymentMethod: 'cash', numberOfDays: 2, financialSnapshot: { platformChargeRate: 10 } };

test('a day pays for the time worked, less breaks, never more than the full day', () => {
  const half = priceDay({ rate: 800, startedAt: at(9), stoppedAt: at(14), breakMinutes: 60, fullMinutes: 480 });
  assert.deepEqual([half.workedMinutes, half.grossPaise], [240, 40000]);
  assert.equal(priceDay({ rate: 800, startedAt: at(9), stoppedAt: at(20), fullMinutes: 480 }).grossPaise, 80000);
  assert.equal(priceDay({ rate: 800, startedAt: at(9), stoppedAt: at(10), fullMinutes: 480, payFullTime: true }).grossPaise, 80000);
});

test('the short day is taken off that day\'s cash, not off a later day', () => {
  const a = job({ grossAmount: 1200, commissionAmount: 120, dailyLogs: [log(1, { grossAmount: 400 }), log(2)] });
  const cash = buildWorkerCashCollection(a, parent);
  assert.equal(cash.totalToCollect, 1320);
  assert.deepEqual(cash.schedule.map(d => d.cashAmount), [440, 880]);
  assert.equal(cash.today.amount, 440);
});

test('without any priced day nothing changes', () => {
  assert.deepEqual(buildWorkerCashCollection(job(), parent).schedule.map(d => d.cashAmount), [880, 880]);
});

test('settlement adds up the priced days', () => {
  const a = job({ workedDays: 2, dailyLogs: [log(1, { grossAmount: 400 }), log(2, { grossAmount: 800 })] });
  assert.equal(dailyEarnedPaise(a, 2), 120000);
  const s = calculateDailyWorkerSettlement(a);
  assert.deepEqual([s.grossAmount, s.commissionAmount, s.netEarning], [1200, 120, 1080]);
  const cash = buildWorkerCashCollection(a, parent, [], { grossOverride: s.grossAmount });
  assert.equal(cash.totalToCollect, 1320);
});

test('full pay is offered for today only, and adds the unpaid part', () => {
  const a = job({ dailyLogs: [log(1, { grossAmount: 400, workedMinutes: 240, bookedMinutes: 480 })] });
  const o = fullTimeOption(a, parent);
  assert.equal(o.available, true);
  assert.equal(o.extraAmount, 440); // 400 + 10% fee, in cash
  assert.equal(fullTimeOption({ ...a, paymentMethod: 'online', isCashBooking: false }, { ...parent, paymentMethod: 'online' }).extraAmount, 400);
});
