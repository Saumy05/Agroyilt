'use strict';

/**
 * Time extensions (HOURLY minutes / DAILY extra days) for confirmed worker bookings.
 *
 *   REQUESTED/WORKER_EVALUATION  → workers answer (atomic per worker, only while open and unexpired)
 *   PAYMENT_PENDING              → set of accepting workers is now FROZEN; the farmer pays exactly that amount
 *   CONFIRMED                    → applied to each assignment exactly once (appliedExtensionIds), money matched
 *
 * Money rules: the paid order amount must equal the frozen total; a payment that cannot be applied (extension
 * expired/cancelled, or a worker's assignment already settled/cancelled) is refunded to the wallet, never kept.
 */

const IndWorkerExtension = require('../models/IndWorkerExtension');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const Booking = require('../models/Booking');
const ledger = require('./ledgerService');
const { getWorkerFinancialSettings } = require('./workerFinancialService');

const OPEN = ['REQUESTED', 'WORKER_EVALUATION'];
const toP = (inr) => Math.round(Number(inr) * 100);
const toINR = (p) => p / 100;
const STALE_CLAIM_MS = 2 * 60 * 1000;
// wallet payments reuse the online confirmation with a synthetic payment id (no gateway involved)
const WALLET_PREFIX = 'WALLET_';

const addMinutes = (hhmm, minutes) => {
  const [h, m] = String(hhmm || '00:00').split(':').map(Number);
  const total = Math.min(23 * 60 + 59, (h * 60 + (m || 0)) + minutes);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};

const refundExtensionAmount = async ({ ext, amountPaise, paymentId, reason, key }) => {
  const amount = toINR(amountPaise);
  if (!(amount > 0)) return { refunded: false };
  const res = await ledger.applyOnce({
    ownerId: ext.farmerId, ownerModel: 'User', amount, key, reason: 'refund',
    referenceId: ext._id.toString(), gatewayTransactionId: paymentId || null
  });
  if (res.applied) {
    await ledger.recordPassbookOnce(key, {
      userId: ext.farmerId, type: 'refund', amount, status: 'completed', paymentMethod: 'wallet',
      description: `Refund for extension: ${reason}`, referenceId: ext._id.toString()
    });
  }
  return { refunded: res.applied || res.duplicate, amount };
};

/** Totals for the accepting workers (platform fee on top). Pure. */
const computeTotals = async (ext) => {
  const settings = await getWorkerFinancialSettings();
  const platformRate = Number(settings.workerPlatformChargePercentage) || 0;
  const accepted = ext.workerExtensions.filter(w => w.status === 'ACCEPTED');
  const servicePaise = accepted.reduce((sum, w) => sum + toP(w.extensionGrossAmount), 0);
  // per worker, summed: equals what each worker collects in cash and the per-worker refund if one cannot be applied
  const platformPaise = require('../utils/workerBookingMath').platformFeeForWorkersPaise(accepted.map(w => toP(w.extensionGrossAmount)), platformRate);
  return { acceptedCount: accepted.length, platformRate, servicePaise, platformPaise, totalPaise: servicePaise + platformPaise };
};

/**
 * Move an extension whose evaluation is over to PAYMENT_PENDING / REJECTED / EXPIRED (atomic, forward-only),
 * freezing totals. Cash extensions are applied right away. Returns the fresh document.
 */
const closeEvaluationIfDone = async (extensionId, { force = false } = {}) => {
  const ext = await IndWorkerExtension.findById(extensionId);
  if (!ext || !OPEN.includes(ext.status)) return ext;

  const pending = ext.workerExtensions.some(w => w.status === 'REQUESTED');
  const expired = new Date() > new Date(ext.expiresAt);
  if (pending && !expired && !force) return ext;

  // workers who never answered are EXPIRED (distinct from REJECTED, for the audit trail)
  if (pending) {
    await IndWorkerExtension.updateOne(
      { _id: ext._id, status: { $in: OPEN } },
      { $set: { 'workerExtensions.$[w].status': 'EXPIRED', 'workerExtensions.$[w].respondedAt': new Date() } },
      { arrayFilters: [{ 'w.status': 'REQUESTED' }] }
    );
  }
  const fresh = await IndWorkerExtension.findById(ext._id);
  const t = await computeTotals(fresh);
  const anyAccepted = t.acceptedCount > 0;

  const next = anyAccepted ? 'PAYMENT_PENDING' : (fresh.workerExtensions.some(w => w.status === 'EXPIRED') ? 'EXPIRED' : 'REJECTED');
  // the farmer has the same number of minutes to pay as the workers had to answer (admin: Extension Expiry)
  const payWindowMin = anyAccepted ? (Number((await getWorkerFinancialSettings()).extensionExpiryMinutes) || 30) : 0;
  const moved = await IndWorkerExtension.findOneAndUpdate(
    { _id: ext._id, status: { $in: OPEN } },
    {
      $set: {
        status: next, isActive: anyAccepted, acceptedWorkerCount: t.acceptedCount,
        ...(anyAccepted ? { paymentExpiresAt: new Date(Date.now() + payWindowMin * 60 * 1000) } : {}),
        totalServiceAmount: toINR(t.servicePaise), platformFeeRate: t.platformRate, platformFeeAmount: toINR(t.platformPaise),
        totalPayable: toINR(t.totalPaise), totalPayableAmount: toINR(t.totalPaise), farmerTotalAmount: toINR(t.totalPaise)
      }
    },
    { new: true }
  );
  const result = moved || (await IndWorkerExtension.findById(ext._id));

  // nobody accepted: a booking whose last day was waiting for this extension is released
  if (moved && !anyAccepted) await releaseParkedAssignments(moved);

  if (moved && anyAccepted && moved.paymentMode === 'cash') {
    await applyExtension(moved._id, { actor: 'system' });
    // cash: nothing to collect online — the extension is final once applied (commission is taken at settlement)
    await IndWorkerExtension.updateOne({ _id: moved._id, status: 'PAYMENT_PENDING' }, { $set: { status: 'CONFIRMED', isActive: false, paidAt: new Date() } });
    return IndWorkerExtension.findById(ext._id);
  }
  return result;
};

// ── DAILY: the last booked day is done but an extension is still being decided ─────────────────────────────────────
/**
 * Is an extension for more days still being decided for this assignment? (workers answering, or the farmer paying within the deadline)
 * While it is, finishing the last booked day must not settle the assignment: the extra days would have nothing to attach to.
 */
const hasLiveDailyExtension = async (assignment) => {
  const now = Date.now();
  const exts = await IndWorkerExtension.find({
    parentRequestId: assignment.parentRequestId, bookingType: 'DAILY',
    status: { $in: [...OPEN, 'PAYMENT_PENDING'] },
    'workerExtensions.assignmentId': assignment._id
  }).select('status expiresAt paymentExpiresAt paymentStatus workerExtensions').lean();
  return exts.some((e) => {
    const mine = (e.workerExtensions || []).find((w) => String(w.assignmentId) === String(assignment._id));
    if (!mine) return false;
    // workers still answering: a worker who has not answered counts until the answering time is over; one who accepted counts
    // until the evaluation closes (it then moves to payment or, for the others, is rejected)
    if (OPEN.includes(e.status)) return (mine.status === 'REQUESTED' && now <= new Date(e.expiresAt).getTime()) || mine.status === 'ACCEPTED';
    // PAYMENT_PENDING: only the accepted worker, and only until the payment deadline (a payment in progress still counts)
    return mine.status === 'ACCEPTED' && (e.paymentStatus === 'processing' || (e.paymentExpiresAt && now <= new Date(e.paymentExpiresAt).getTime()));
  });
};

/** A parked assignment whose extension was applied continues with the next day. */
const reopenParkedAssignment = async (assignment) => {
  const { _nextDayLog } = require('../controllers/workerControllers/workerAssignmentController');
  const next = (Number(assignment.workedDays) || 0) + 1;
  await IndWorkerAssignment.updateOne(
    { _id: assignment._id, awaitingExtension: true },
    {
      $set: {
        awaitingExtension: false, currentDayIndex: next, completionStatus: 'PENDING',
        journeyStatus: 'NOT_STARTED', visitOtpStatus: 'PENDING', workStatus: 'NOT_STARTED',
        breakStatus: 'NOT_ON_BREAK', breakStartedAt: null, breakDurationMinutes: 0
      },
      $unset: { completionOtpVerifiedAt: '', workCompletedAt: '' },
      $push: { dailyLogs: _nextDayLog(next), auditLog: { at: new Date(), actor: 'system', event: 'extension_reopened', meta: { nextDay: next } } }
    }
  );
};

/**
 * Settle the assignments that were waiting for this extension but did not get it (the extension was rejected, expired or the
 * worker said no). An assignment with another extension still live keeps waiting. Safe to run repeatedly.
 */
const releaseParkedAssignments = async (extOrId) => {
  try {
    const ext = extOrId && extOrId.workerExtensions ? extOrId : await IndWorkerExtension.findById(extOrId);
    if (!ext || ext.bookingType !== 'DAILY') return;
    for (const w of ext.workerExtensions) {
      const a = await IndWorkerAssignment.findOne({ _id: w.assignmentId, awaitingExtension: true, appliedExtensionIds: { $ne: ext._id } });
      if (!a) continue;
      if (w.status === 'ACCEPTED' && ext.status === 'PAYMENT_PENDING') continue; // still to be paid
      if (await hasLiveDailyExtension(a)) continue;
      const claimed = await IndWorkerAssignment.findOneAndUpdate(
        { _id: a._id, awaitingExtension: true },
        { $set: { awaitingExtension: false }, $push: { auditLog: { at: new Date(), actor: 'system', event: 'extension_not_taken', meta: { extensionId: ext._id } } } },
        { new: true }
      );
      if (!claimed) continue;
      const { _settleAndFinish } = require('../controllers/workerControllers/workerAssignmentController');
      await _settleAndFinish(a._id);
    }
  } catch (err) {
    console.error('[releaseParkedAssignments] failed (the next sweep retries):', err.message);
  }
};

/**
 * Extensions the workers accepted but the farmer never paid for within the deadline expire (nothing was charged), and a booking
 * that was waiting for them is released. Run by the expiry scheduler. Older ones with no deadline use the extension-expiry minutes
 * from their last change.
 */
const expireUnpaidExtensions = async () => {
  // evaluations whose answering time ran out are closed here too (they would otherwise wait for someone to open the screen)
  const overdue = await IndWorkerExtension.find({ status: { $in: OPEN }, expiresAt: { $lt: new Date() } }).select('_id').limit(100).lean();
  for (const o of overdue) await closeEvaluationIfDone(o._id).catch((e) => console.error('[extension sweep] close failed:', e.message));

  const windowMin = Number((await getWorkerFinancialSettings()).extensionExpiryMinutes) || 30;
  const now = new Date();
  const stale = await IndWorkerExtension.find({
    status: 'PAYMENT_PENDING', paymentStatus: { $nin: ['processing', 'success'] },
    $or: [
      { paymentExpiresAt: { $lt: now } },
      { paymentExpiresAt: null, updatedAt: { $lt: new Date(now.getTime() - windowMin * 60 * 1000) } }
    ]
  }).limit(100);
  let expired = 0;
  for (const e of stale) {
    const moved = await IndWorkerExtension.findOneAndUpdate(
      { _id: e._id, status: 'PAYMENT_PENDING', paymentStatus: { $nin: ['processing', 'success'] } },
      { $set: { status: 'EXPIRED', isActive: false } },
      { new: true }
    );
    if (!moved) continue;
    expired++;
    await releaseParkedAssignments(moved);
  }
  return expired;
};

/**
 * Apply every accepted worker's extension to its assignment exactly once. Returns the workers whose assignment could
 * no longer be extended (settled / cancelled / completed / decreased) so the caller can refund their share.
 */
const applyExtension = async (extensionId, { actor = 'system' } = {}) => {
  const ext = await IndWorkerExtension.findById(extensionId);
  const isDaily = ext.bookingType === 'DAILY';
  const unapplied = [];
  let appliedAny = false;

  for (const w of ext.workerExtensions.filter(x => x.status === 'ACCEPTED')) {
    const g = Number(w.extensionGrossAmount) || 0;
    const c = Number(w.extensionCommissionAmount) || 0;
    const n = Number(w.extensionNetAmount) || 0;
    const round2 = (field, v) => ({ $round: [{ $add: [{ $ifNull: [`$${field}`, 0] }, v] }, 2] });

    const upd = await IndWorkerAssignment.findOneAndUpdate(
      {
        _id: w.assignmentId, assignmentStatus: 'CONFIRMED', settlementStatus: 'PENDING',
        // a DAILY assignment that finished its last booked day and is waiting for this very extension can take it too
        $or: [{ completionStatus: 'PENDING' }, { awaitingExtension: true }],
        isDecreased: { $ne: true }, appliedExtensionIds: { $ne: ext._id }
      },
      [{
        $set: {
          grossAmount: round2('grossAmount', g), commissionAmount: round2('commissionAmount', c), netEarning: round2('netEarning', n),
          ...(isDaily ? { bookedDays: { $add: [{ $ifNull: ['$bookedDays', 1] }, Number(w.additionalDays || ext.additionalDays || 0)] } } : {}),
          appliedExtensionIds: { $concatArrays: [{ $ifNull: ['$appliedExtensionIds', []] }, [ext._id]] }
        }
      }],
      { new: true }
    );
    if (upd) {
      appliedAny = true;
      if (upd.awaitingExtension) await reopenParkedAssignment(upd);
      // the booking record the worker's job list and the admin lists read carries the new amount too
      if (upd.legacyBookingId) {
        await Booking.updateOne({ _id: upd.legacyBookingId }, { $inc: { finalAmount: g } }).catch(() => {});
      }
      try {
        await require('../controllers/workerControllers/extensionController')._notifyExtensionApplied({ ext, worker: w, assignment: upd });
      } catch (_) { /* notification is best effort */ }
    } else {
      // already applied by an earlier (crashed / retried) run → fine; otherwise it genuinely cannot be applied
      const already = await IndWorkerAssignment.exists({ _id: w.assignmentId, appliedExtensionIds: ext._id });
      if (!already) unapplied.push(w);
    }
  }

  // keep the parent's schedule truthful so conflict checks see the extended time
  if (appliedAny) {
    const parent = await WorkerBookingRequest.findById(ext.parentRequestId);
    if (parent && !(parent.auditLog || []).some(a => a.event === 'extension_applied' && a.meta && String(a.meta.extensionId) === String(ext._id))) {
      const $set = {};
      if (isDaily) {
        const days = Number(ext.additionalDays) || 0;
        if (parent.endDate) { const e = new Date(parent.endDate); e.setDate(e.getDate() + days); $set.endDate = e; }
        $set.numberOfDays = (parent.numberOfDays || 0) + days;
      } else {
        const mins = Number(ext.extensionMinutes) || 0;
        if (parent.endTime) $set.endTime = addMinutes(parent.endTime, mins);
        $set.durationMinutes = (parent.durationMinutes || 0) + mins;
      }
      await WorkerBookingRequest.updateOne(
        { _id: parent._id },
        { $set, $push: { auditLog: { at: new Date(), actor, event: 'extension_applied', meta: { extensionId: ext._id } } } }
      );
      // keep the worker's booking records (the worker's job list, the admin lists) in step with the request
      const bookingSet = isDaily
        ? (($set.endDate) ? { endDate: $set.endDate } : null)
        : { durationMinutes: $set.durationMinutes };
      if (bookingSet) await Booking.updateMany({ workerRequestId: parent._id }, { $set: bookingSet }).catch(() => {});
    }
  }
  // workers whose answer was no (or who could not be extended) must not stay parked waiting for this extension
  await releaseParkedAssignments(ext);
  return { unapplied, appliedAny };
};

/**
 * Single-shot confirmation of a paid extension (client verify + webhook share it).
 * @returns {{ok: boolean, code?: number, reason?: string, already?: boolean, extension?: object, refunded?: boolean}}
 */
const confirmExtensionPayment = async ({ extensionId, farmerId = null, orderId, paymentId, actor = 'farmer' }) => {
  const base = { _id: extensionId };
  if (farmerId) base.farmerId = farmerId;
  let ext = await IndWorkerExtension.findOne(base);
  if (!ext) return { ok: false, code: 404, reason: 'Extension not found or order mismatch' };

  let order = (ext.paymentOrders || []).find(o => o.orderId === orderId);
  if (!order && ext.razorpayOrderId === orderId && ext.totalPayable) order = { orderId, amountPaise: toP(ext.totalPayable) };
  if (!order) return { ok: false, code: 404, reason: 'Extension not found or order mismatch' };

  if (ext.status === 'CONFIRMED' && ext.paymentStatus === 'success') {
    if (ext.razorpayPaymentId === paymentId) return { ok: true, already: true, extension: ext };
    const r = await refundExtensionAmount({ ext, amountPaise: order.amountPaise, paymentId, reason: 'extension was already paid', key: `late_ext_refund_${paymentId}` });
    return { ok: false, code: 409, reason: 'Extension already paid; this payment was refunded to your wallet.', refunded: r.refunded };
  }

  const expected = toP(ext.totalPayable || 0);
  if (order.amountPaise !== expected) {
    const r = await refundExtensionAmount({ ext, amountPaise: order.amountPaise, paymentId, reason: 'amount no longer matches the extension', key: `late_ext_refund_${paymentId}` });
    return { ok: false, code: 409, reason: 'The extension price changed. The amount was refunded to your wallet.', refunded: r.refunded };
  }

  const claimed = await IndWorkerExtension.findOneAndUpdate(
    {
      _id: ext._id, status: 'PAYMENT_PENDING', paymentMode: { $ne: 'cash' },
      $or: [
        { paymentStatus: { $in: ['not_started', 'pending', 'failed'] }, confirmClaimedAt: null },
        { paymentStatus: 'processing', confirmClaimedAt: { $lt: new Date(Date.now() - STALE_CLAIM_MS) } }
      ]
    },
    { $set: { paymentStatus: 'processing', confirmClaimedAt: new Date(), razorpayPaymentId: paymentId } },
    { new: true }
  );
  if (!claimed) {
    const cur = await IndWorkerExtension.findById(ext._id);
    if (cur && cur.paymentStatus === 'processing') return { ok: false, code: 409, reason: 'Extension payment is already being processed.' };
    const r = await refundExtensionAmount({ ext, amountPaise: order.amountPaise, paymentId, reason: `extension is ${cur ? cur.status : 'unavailable'}`, key: `late_ext_refund_${paymentId}` });
    return { ok: false, code: 409, reason: `This extension can no longer be paid (status: ${cur ? cur.status : 'missing'}). Your payment was refunded to your wallet.`, refunded: r.refunded };
  }

  try {
    const { unapplied } = await applyExtension(claimed._id, { actor });

    // a worker whose assignment finished/cancelled meanwhile cannot be extended: give back that share
    let refundPaise = 0;
    for (const w of unapplied) {
      const share = toP(w.extensionGrossAmount) + Math.round((toP(w.extensionGrossAmount) * (claimed.platformFeeRate || 0)) / 100);
      refundPaise += share;
    }
    if (refundPaise > 0) {
      await refundExtensionAmount({ ext: claimed, amountPaise: refundPaise, paymentId, reason: 'a worker could no longer be extended', key: `ext_unapplied_refund_${claimed._id}` });
    }

    const done = await IndWorkerExtension.findOneAndUpdate(
      { _id: claimed._id, paymentStatus: 'processing' },
      { $set: { paymentStatus: 'success', status: 'CONFIRMED', isActive: false, paidAt: new Date(), confirmClaimedAt: null } },
      { new: true }
    );

    const viaWallet = String(paymentId || '').startsWith(WALLET_PREFIX);
    await ledger.recordPassbookOnce(`ext_payment_${paymentId}`, {
      userId: claimed.farmerId, amount: order.amountPaise / 100, type: 'booking_payment', paymentMethod: viaWallet ? 'wallet' : 'razorpay', status: 'completed',
      description: `${viaWallet ? 'Wallet' : 'Online'} payment for worker booking extension`, referenceId: paymentId,
      metadata: { extensionId: claimed._id, razorpayOrderId: orderId, razorpayPaymentId: paymentId }
    });
    return { ok: true, extension: done || claimed };
  } catch (err) {
    console.error('[confirmExtensionPayment] failed — claim left for a safe retry:', err);
    return { ok: false, code: 500, reason: 'Extension confirmation failed; it will be retried.' };
  }
};

/**
 * Pay a frozen extension entirely from the farmer's wallet (no part payment).
 * Debit → the same single-shot confirmation as an online payment. A refused confirmation gives the money back;
 * a crash mid-way keeps it and is resumed (same payment id, no second debit) by the next tap.
 * @returns {{ok, code?, reason?, insufficient?, balance?, required?, extension?, already?, refunded?}}
 */
const payFromWallet = async ({ extensionId, parentRequestId, farmerId }) => {
  let ext = await IndWorkerExtension.findOne({ _id: extensionId, parentRequestId, farmerId });
  if (!ext) return { ok: false, code: 404, reason: 'Extension not found' };
  ext = await closeEvaluationIfDone(ext._id);
  if (ext.paymentMode === 'cash') return { ok: false, code: 400, reason: 'This extension is part of a cash booking and has no online payment.' };
  if (ext.status !== 'PAYMENT_PENDING') {
    const waiting = OPEN.includes(ext.status);
    return { ok: false, code: waiting ? 409 : 400, reason: waiting ? 'Workers are still responding to this extension.' : `This extension cannot be paid (status: ${ext.status}).` };
  }
  const totalPaise = toP(ext.totalPayable);
  if (!(totalPaise > 0)) return { ok: false, code: 400, reason: 'No workers have accepted this extension' };
  const orderId = `${WALLET_PREFIX}ORDER_${ext._id}_${totalPaise}`;

  // a wallet payment that was debited but not finished (crash): finish THAT payment, never debit twice
  if (ext.paymentStatus === 'processing') {
    if (!String(ext.razorpayPaymentId || '').startsWith(WALLET_PREFIX)) return { ok: false, code: 409, reason: 'This extension is already paid or being processed.' };
    await IndWorkerExtension.updateOne({ _id: ext._id, paymentStatus: 'processing' }, { $set: { confirmClaimedAt: new Date(0) } });
    const resumed = await confirmExtensionPayment({ extensionId: ext._id, farmerId, orderId, paymentId: ext.razorpayPaymentId });
    return resumed.ok ? resumed : { ...resumed, reason: resumed.code === 500 ? 'Your wallet payment is safe. Finishing the extension failed; please try again in a minute.' : resumed.reason };
  }
  if (ext.paymentStatus === 'success') return { ok: false, code: 409, reason: 'This extension is already paid or being processed.' };

  await IndWorkerExtension.updateOne(
    { _id: ext._id, 'paymentOrders.orderId': { $ne: orderId } },
    { $push: { paymentOrders: { orderId, amountPaise: totalPaise, createdAt: new Date() } } }
  );
  await IndWorkerExtension.updateOne({ _id: ext._id, paymentStatus: { $in: ['not_started', 'failed'] } }, { $set: { paymentStatus: 'pending' } });

  const paymentId = `${WALLET_PREFIX}${ext._id}_${Date.now()}_${require('crypto').randomBytes(3).toString('hex')}`;
  const debit = await ledger.debitIfEnough({
    ownerId: farmerId, ownerModel: 'User', amount: toINR(totalPaise), key: `wallet_pay_${paymentId}`, reason: 'booking_payment', referenceId: ext._id
  });
  if (debit.insufficient) {
    const bal = Number(debit.balance) || 0;
    return { ok: false, code: 402, insufficient: true, balance: bal, required: toINR(totalPaise), reason: `Wallet balance is low. You need ₹${toINR(totalPaise)}, you have ₹${bal}.` };
  }
  if (!debit.applied) return { ok: false, code: 409, reason: 'This wallet payment is already being processed.' };

  let result;
  try {
    result = await confirmExtensionPayment({ extensionId: ext._id, farmerId, orderId, paymentId });
  } catch (err) {
    console.error('[extension payFromWallet] confirmation threw after the debit:', err);
    result = { ok: false, code: 500, reason: 'Extension confirmation failed.' };
  }
  if (!result.ok && result.code === 500) {
    // the claim is ours and the work is idempotent: one immediate resume before giving up
    await IndWorkerExtension.updateOne({ _id: ext._id, paymentStatus: 'processing', razorpayPaymentId: paymentId }, { $set: { confirmClaimedAt: new Date(0) } });
    result = await confirmExtensionPayment({ extensionId: ext._id, farmerId, orderId, paymentId }).catch(() => ({ ok: false, code: 500 }));
    if (!result.ok) return { ok: false, code: 500, reason: 'Your wallet payment is safe. Finishing the extension failed; please try again in a minute.' };
  }
  if (!result.ok && !result.refunded) {
    // refused without its own refund (e.g. another payment is being processed): the wallet gets the money back
    const r = await refundExtensionAmount({ ext, amountPaise: totalPaise, paymentId, reason: result.reason || 'extension could not be confirmed', key: `late_ext_refund_${paymentId}` });
    result = { ...result, refunded: r.refunded, reason: `${result.reason} Your money is back in your wallet.` };
  }
  return result;
};

module.exports = { closeEvaluationIfDone, applyExtension, hasLiveDailyExtension, releaseParkedAssignments, expireUnpaidExtensions, confirmExtensionPayment, payFromWallet, computeTotals, refundExtensionAmount, OPEN, toP, toINR };
