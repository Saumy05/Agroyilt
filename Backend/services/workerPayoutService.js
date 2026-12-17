'use strict';

/**
 * The admin has paid a worker outside the app (bank / cash / UPI) and records it: the money leaves the worker's
 * wallet, because the company no longer owes it.
 */

const Worker = require('../models/Worker');
const Wallet = require('../models/Wallet');
const WalletTransaction = require('../models/WalletTransaction');
const ledger = require('./ledgerService');
const duesSvc = require('./workerDuesService');
const { getBalance } = require('./workerReportService');

const MODES = { bank_transfer: 'bank transfer', cash: 'cash', upi: 'UPI' };
const fail = (status, message) => Object.assign(new Error(message), { status });

/**
 * `requestId` makes one click record at most one payout.
 * @returns {{duplicate: boolean, balance: object}}
 */
const recordAdminPayout = async ({ workerId, amount, paymentMethod = 'bank_transfer', reference, notes, requestId, adminId }) => {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0 || Math.round(value * 100) / 100 !== value) throw fail(400, 'Please provide a valid amount');
  if (!MODES[paymentMethod]) throw fail(400, 'Choose how the worker was paid: bank transfer, UPI or cash');
  if (!requestId || typeof requestId !== 'string' || requestId.length > 80) throw fail(400, 'Please reload the page and try again');

  const key = `admin_payout_${workerId}_${requestId}`;
  const load = () => Worker.findById(workerId).select('wallet outstandingDues').lean();
  let worker = await load();
  if (!worker) throw fail(404, 'Worker not found');

  const earlier = await WalletTransaction.findOne({ idempotencyKey: key }).lean();
  if (earlier?.status === 'completed') return { duplicate: true, balance: await getBalance(worker) };
  if (earlier) throw fail(409, 'This payment is already being recorded. Check the worker report before trying again.');

  // dues come out of the wallet first, as they do before a withdrawal
  await duesSvc.recoverDuesFromWallet({ workerId, key: `${key}_dues` });
  worker = await load();
  const balance = await getBalance(worker);
  if (value > balance.payable) {
    throw fail(400, `Only ₹${balance.payable} can be recorded as paid to this worker (wallet ₹${balance.walletBalance}, held for team members ₹${balance.heldForMembers}, dues ₹${balance.dues}).`);
  }

  // some flows credit only the balance on the worker document: bring the Wallet row up to it before debiting
  const wallet = await ledger.ensureWallet(workerId, 'Worker');
  await Wallet.updateOne({ _id: wallet._id }, { $max: { balance: balance.walletBalance } });

  const debit = await ledger.debitIfEnough({
    ownerId: workerId, ownerModel: 'Worker', amount: value, key, reason: 'payout', referenceId: reference || key
  });
  if (debit.duplicate) return { duplicate: true, balance };
  if (!debit.applied) throw fail(400, 'The worker\'s wallet balance changed. Please check it and try again.');

  await ledger.recordPassbookOnce(key, {
    workerId, type: 'withdrawal', amount: value, status: 'completed', paymentMethod,
    description: notes || `Paid to you by the company by ${MODES[paymentMethod]}`,
    referenceId: reference || key,
    balanceBefore: balance.walletBalance, balanceAfter: debit.balance,
    metadata: { type: 'admin_payout', adminId: String(adminId || '') }
  });
  duesSvc.emitWallet(workerId, 'admin_payout');
  return { duplicate: false, balance: await getBalance(await load()) };
};

module.exports = { recordAdminPayout };
