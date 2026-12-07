'use strict';

/**
 * Booking Settlement Service
 * ──────────────────────────
 * Single place for everything that moves money or verifies a secret in the
 * farmer ⇄ vendor booking flow. Every ledger effect here is idempotent:
 * it is claimed with an atomic conditional update first, so retries, double
 * taps, duplicate webhooks and concurrent requests cannot double-credit.
 */

const crypto = require('crypto');
const Booking = require('../models/Booking');
const BookingRequest = require('../models/BookingRequest');
const VendorBill = require('../models/VendorBill');
const Vendor = require('../models/Vendor');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const Settings = require('../models/Settings');
const { BOOKING_STATUS, PAYMENT_STATUS, BILL_STATUS } = require('../utils/constants');
const { getVendorPayoutPercentage, computePlatformFee, getBookingPlatformFeePercentage } = require('../utils/vendorPayout');
const { NON_TIMER_RENTAL_TYPES, isRentalBooking, hasStartedServiceTimer } = require('../utils/machineryMode');

const OTP_MAX_ATTEMPTS = 5;
const OTP_LOCK_MINUTES = 15;

const ONLINE_METHODS = ['wallet', 'razorpay', 'upi', 'card', 'online', 'qr_online'];
const PAID_STATUSES = [PAYMENT_STATUS.SUCCESS, PAYMENT_STATUS.COLLECTED_BY_VENDOR];

const ACTIVE_JOB_STATUSES = [
  BOOKING_STATUS.JOURNEY_STARTED,
  BOOKING_STATUS.VISITED,
  BOOKING_STATUS.IN_PROGRESS
];

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// ─────────────────────────────────────────────────────────────────────────────
// OTP
// ─────────────────────────────────────────────────────────────────────────────

/** Cryptographically random 4-digit OTP. */
const generateOtp = () => crypto.randomInt(1000, 10000).toString();

/** Generates a 4-digit OTP that differs from every OTP in `avoid`. */
const generateDistinctOtp = (...avoid) => {
  const blocked = new Set(avoid.filter(Boolean).map(String));
  let otp = generateOtp();
  while (blocked.has(otp)) otp = generateOtp();
  return otp;
};

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/**
 * Verifies an OTP for one stage with brute-force protection.
 * 5 wrong attempts lock all OTP entry on the booking for 15 minutes.
 *
 * @param {string} bookingId
 * @param {'visit'|'start'|'end'|'payment'|'resume'} stage
 * @param {string|null} expected  the stored OTP for THIS stage only
 * @param {string} submitted
 * @returns {Promise<{ok:boolean, status?:number, message?:string}>}
 */
const verifyBookingOtp = async (bookingId, stage, expected, submitted) => {
  const lockDoc = await Booking.findById(bookingId).select('otpLockedUntil').lean();
  if (lockDoc?.otpLockedUntil && new Date(lockDoc.otpLockedUntil) > new Date()) {
    const mins = Math.ceil((new Date(lockDoc.otpLockedUntil) - Date.now()) / 60000);
    return {
      ok: false,
      status: 429,
      message: `Too many incorrect OTP attempts. Try again in ${mins} minute(s).`
    };
  }

  const sub = submitted == null ? '' : String(submitted).trim();
  if (!expected || !sub || !safeEqual(sub, String(expected).trim())) {
    const updated = await Booking.findByIdAndUpdate(
      bookingId,
      { $inc: { [`otpAttempts.${stage}`]: 1 } },
      { new: true }
    ).select('otpAttempts');
    const attempts = updated?.otpAttempts?.[stage] || 0;
    if (attempts >= OTP_MAX_ATTEMPTS) {
      await Booking.findByIdAndUpdate(bookingId, {
        $set: {
          otpLockedUntil: new Date(Date.now() + OTP_LOCK_MINUTES * 60000),
          otpAttempts: { visit: 0, start: 0, end: 0, payment: 0, resume: 0 }
        }
      });
      return {
        ok: false,
        status: 429,
        message: `Too many incorrect OTP attempts. Locked for ${OTP_LOCK_MINUTES} minutes.`
      };
    }
    return {
      ok: false,
      status: 400,
      message: `Invalid OTP. ${Math.max(0, OTP_MAX_ATTEMPTS - attempts)} attempt(s) left.`
    };
  }

  await Booking.findByIdAndUpdate(bookingId, { $set: { [`otpAttempts.${stage}`]: 0 } });
  return { ok: true };
};

// ─────────────────────────────────────────────────────────────────────────────
// Response sanitising — a vendor must never be able to read the farmer's OTPs
// ─────────────────────────────────────────────────────────────────────────────

const SECRET_FIELDS = [
  'visitOtp',
  'paymentOtp',
  'customerConfirmationOTP',
  'driver_start_otp',
  'driver_end_otp',
  'resumeOtp'
];

/**
 * Returns a plain object safe to send to the vendor / worker side.
 * Secret values are replaced with a mask (not removed) so UI code that only
 * checks "is an OTP pending?" keeps working.
 */
const toProviderView = (doc) => {
  if (!doc) return doc;
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  for (const f of SECRET_FIELDS) {
    if (obj[f]) obj[f] = '••••';
  }
  delete obj.otpAttempts;
  delete obj.otpLockedUntil;
  if (obj.serviceTimer) {
    obj.serviceTimer = { ...obj.serviceTimer };
    if (obj.serviceTimer.resumeOtp) obj.serviceTimer.resumeOtp = '••••';
  }
  return obj;
};

/** Removes OTP-bearing keys from any socket/notification payload sent to a provider room. */
const stripOtpKeys = (payload) => {
  const out = { ...payload };
  for (const k of [
    ...SECRET_FIELDS,
    'end_otp',
    'otp',
    'driver_start_otp',
    'driver_end_otp'
  ]) delete out[k];
  return out;
};

// ─────────────────────────────────────────────────────────────────────────────
// Eligibility
// ─────────────────────────────────────────────────────────────────────────────

/** Returns null if the vendor may take new work, otherwise a user-facing reason. */
const vendorIneligibleReason = (vendor) => {
  if (!vendor) return 'Vendor not found';
  if (vendor.isActive === false) return 'This vendor is currently unavailable';
  if (!['approved', 'verified'].includes(vendor.approvalStatus)) return 'This vendor is not approved to take bookings';
  if (vendor.wallet?.isBlocked) return 'This vendor cannot accept new bookings right now';
  return null;
};

// ─────────────────────────────────────────────────────────────────────────────
// Availability & request bookkeeping
// ─────────────────────────────────────────────────────────────────────────────

const markVendorBusy = (vendorId) =>
  Vendor.findByIdAndUpdate(vendorId, { availability: 'ON_JOB' });

/** Sets the vendor AVAILABLE only if no other job of theirs is currently running. */
const releaseVendorIfIdle = async (vendorId, exceptBookingId = null) => {
  if (!vendorId) return;
  const query = { vendorId, status: { $in: ACTIVE_JOB_STATUSES } };
  if (exceptBookingId) query._id = { $ne: exceptBookingId };
  const stillBusy = await Booking.exists(query);
  // only a vendor still marked on-job goes back to available; one who switched themselves OFFLINE stays offline
  if (!stillBusy) await Vendor.updateOne({ _id: vendorId, availability: { $in: ['ON_JOB', 'BUSY'] } }, { availability: 'AVAILABLE' });
};

const expireOpenRequests = (bookingId, status = 'EXPIRED', extra = {}) =>
  BookingRequest.updateMany(
    { bookingId, status: { $in: ['PENDING', 'VIEWED'] } },
    { $set: { status, respondedAt: new Date(), ...extra } }
  );

// ─────────────────────────────────────────────────────────────────────────────
// Payments: advance, refunds
// ─────────────────────────────────────────────────────────────────────────────

/** Amount the farmer already paid through wallet/online before the final bill. */
const getAdvancePaid = (booking) => {
  if (booking.advancePaidAmount > 0) return booking.advancePaidAmount;
  if (booking.paymentStatus === PAYMENT_STATUS.SUCCESS && ONLINE_METHODS.includes(booking.paymentMethod)) {
    return Number(booking.finalAmount) || 0;
  }
  return 0;
};

/**
 * Refunds up to `amount` (default: everything not yet refunded) to the farmer's
 * in-app wallet. Idempotent via a compare-and-swap on `refundedAmount`.
 * @returns {Promise<number>} amount actually refunded
 */
const refundToWallet = async (booking, { amount = null, reason = 'Booking refund' } = {}) => {
  const paid = round2(getAdvancePaid(booking));
  const already = round2(booking.refundedAmount || 0);
  const refundable = round2(paid - already);
  if (refundable <= 0) return 0;

  const toRefund = round2(amount == null ? refundable : Math.min(amount, refundable));
  if (toRefund <= 0) return 0;

  const fullyRefunded = round2(already + toRefund) >= paid;
  const refundedMatch = already === 0 ? { $in: [0, null] } : already;
  const claimed = await Booking.findOneAndUpdate(
    { _id: booking._id, refundedAmount: refundedMatch },
    [
      {
        $set: {
          refundedAmount: { $round: [{ $add: [{ $ifNull: ['$refundedAmount', 0] }, toRefund] }, 2] },
          ...(fullyRefunded ? { paymentStatus: PAYMENT_STATUS.REFUNDED } : {})
        }
      }
    ],
    { new: true }
  );
  if (!claimed) return 0; // another request already refunded

  // Credit through the wallet ledger: moves the Wallet and User balances together AND writes the wallet-statement row.
  // The key is unique per refund step (the compare-and-swap above makes claimed.refundedAmount unique), so it applies once.
  const ledger = require('./ledgerService');
  let credited;
  try {
    credited = await ledger.applyOnce({
      ownerId: booking.userId, ownerModel: 'User', amount: toRefund,
      key: `booking_refund_${booking._id}_${claimed.refundedAmount}`, reason: 'refund', referenceId: booking._id
    });
  } catch (err) {
    // never leave a refund recorded on the booking that the farmer did not receive
    await Booking.updateOne(
      { _id: booking._id, refundedAmount: claimed.refundedAmount },
      { $set: { refundedAmount: already, paymentStatus: booking.paymentStatus } }
    ).catch(() => {});
    throw err;
  }
  if (!credited.applied) {
    // a ledger row for this very step already exists (a stale `pending` one): do not record money that may not have moved
    console.error(`[refundToWallet] ledger key already used for booking ${booking._id} (refund step ${claimed.refundedAmount}); refund not applied`);
    await Booking.updateOne(
      { _id: booking._id, refundedAmount: claimed.refundedAmount },
      { $set: { refundedAmount: already, paymentStatus: booking.paymentStatus } }
    ).catch(() => {});
    return 0;
  }

  await Transaction.create({
    userId: booking.userId,
    bookingId: booking._id,
    type: 'refund',
    amount: toRefund,
    status: 'completed',
    paymentMethod: 'wallet',
    description: `${reason} — booking #${booking.bookingNumber}`,
    balanceAfter: credited.balance
  });

  booking.refundedAmount = claimed.refundedAmount;
  if (fullyRefunded) booking.paymentStatus = PAYMENT_STATUS.REFUNDED;
  return toRefund;
};

/** Marks money as received online/wallet — atomically, exactly once per amount. */
const recordAdvancePayment = async (bookingId, amount, patch = {}) =>
  Booking.findOneAndUpdate(
    { _id: bookingId, paymentStatus: { $nin: [PAYMENT_STATUS.SUCCESS, PAYMENT_STATUS.REFUNDED] } },
    {
      $set: { paymentStatus: PAYMENT_STATUS.SUCCESS, advancePaidAmount: amount, ...patch }
    },
    { new: true }
  );

// ─────────────────────────────────────────────────────────────────────────────
// Vendor earnings & cash ledger (idempotent)
// ─────────────────────────────────────────────────────────────────────────────

/** Credits vendor earnings for a bill exactly once, no matter how many paths call it. */
const creditVendorEarningOnce = async (bill, booking, { via = 'system', paymentMethod = 'system' } = {}) => {
  if (!bill) return false;
  const claimed = await VendorBill.findOneAndUpdate(
    { _id: bill._id, earningsCredited: { $ne: true } },
    { $set: { earningsCredited: true, status: BILL_STATUS.PAID, paidAt: new Date() } },
    { new: true }
  );
  if (!claimed) return false;

  const earning = claimed.vendorTotalEarning || 0;
  if (earning > 0) {
    await Vendor.findByIdAndUpdate(claimed.vendorId, { $inc: { 'wallet.earnings': earning } });
    await Transaction.create({
      vendorId: claimed.vendorId,
      userId: booking.userId,
      bookingId: booking._id,
      type: 'earnings_credit',
      amount: earning,
      status: 'completed',
      paymentMethod,
      description: `Earnings ₹${earning} credited for booking #${booking.bookingNumber} (${via})`,
      metadata: {
        type: 'earnings_increase',
        billId: claimed._id.toString(),
        serviceEarning: claimed.vendorServiceEarning,
        partsEarning: claimed.vendorPartsEarning
      }
    });
  }
  return true;
};

const getRentalSettings = async () => {
  const s = await Settings.findOne({ type: 'global' }).lean();
  return {
    gstPct: s?.rentalGstPercentage ?? 5,
    payoutPct: getVendorPayoutPercentage(s),
    settings: s
  };
};

/** Creates a bill for a booking whose bill is missing (legacy paths). Never invents an amount. */
const ensureBill = async (booking) => {
  let bill = await VendorBill.findOne({ bookingId: booking._id });
  if (bill) return bill;

  const total = Number(booking.finalAmount);
  if (!(total > 0)) {
    const err = new Error('No bill exists and the booking has no final amount');
    err.status = 409;
    throw err;
  }
  const { gstPct, payoutPct } = await getRentalSettings();
  // the travel charge inside the total is neither taxed nor shared: it all goes to the vendor
  const travel = round2(Math.min(total, Number(booking.travelCharge) || 0));
  // the platform fee the farmer paid on top is all company revenue: not taxed, not shared
  const platformFee = round2(Math.min(total - travel, Number(booking.platformFee) || 0));
  const taxable = round2(total - travel - platformFee);
  const base = round2(taxable / (1 + gstPct / 100)); // the price after any discount
  const gst = round2(taxable - base);
  // a platform discount (coupon / plan): the vendor's share is on the full price; the vendor's own offer: on the
  // discounted price (which is `base` here)
  const discount = round2(Math.max(0, Number(booking.discount) || 0));
  const vendorFunded = booking.discountFundedBy === 'vendor';
  const earning = round2(((vendorFunded ? base : base + discount) * payoutPct) / 100);
  return VendorBill.create({
    bookingId: booking._id,
    vendorId: booking.vendorId,
    services: [{
      name: booking.serviceName || 'Service',
      price: round2(base + discount), gstPercentage: gstPct, quantity: 1, gstAmount: gst, total: taxable, isOriginal: true
    }],
    // base = the full price before the discount, as in finalizeMachineryBilling
    originalServiceBase: round2(base + discount),
    originalGST: gst,
    totalServiceBase: round2(base + discount),
    serviceBreakdown: discount > 0 ? [{ label: vendorFunded ? 'Offer by vendor' : 'Discount (paid by platform)', kind: 'discount', fundedBy: vendorFunded ? 'vendor' : 'platform', amount: -discount }] : [],
    totalGST: gst,
    travelCharge: travel,
    platformFee,
    discount,
    discountFundedBy: discount > 0 ? (vendorFunded ? 'vendor' : 'platform') : null,
    grandTotal: total,
    payoutConfig: { serviceSplitPercentage: payoutPct, serviceGstPercentage: gstPct, platformFeePercentage: getBookingPlatformFeePercentage(booking) },
    vendorServiceEarning: earning,
    vendorTotalEarning: round2(earning + travel),
    companyRevenue: round2(total - earning - travel),
    status: BILL_STATUS.GENERATED
  });
};

/**
 * Settles a cash payment for a vendor booking.
 * Atomic claim → ledger effects → revert the claim on failure so it can be retried.
 *
 * @returns {Promise<{already:boolean, grandTotal?:number, cashAmount?:number, vendorEarning?:number, dues?:number}>}
 */
const settleVendorCash = async (bookingId, { collectorRole, collectorId }) => {
  const claimed = await Booking.findOneAndUpdate(
    {
      _id: bookingId,
      cashCollected: { $ne: true },
      paymentStatus: { $nin: [PAYMENT_STATUS.SUCCESS, PAYMENT_STATUS.COLLECTED_BY_VENDOR, PAYMENT_STATUS.REFUNDED] },
      status: { $in: [BOOKING_STATUS.WORK_DONE, BOOKING_STATUS.AWAITING_PAYMENT] }
    },
    { $set: { cashCollected: true } },
    { new: false } // pre-image: we need the paymentStatus/balance the caller saw
  );
  if (!claimed) {
    const err = new Error('Payment already collected or booking is not awaiting payment');
    err.status = 409;
    throw err;
  }

  try {
    const bill = await ensureBill(claimed);
    const grandTotal = bill.grandTotal || claimed.finalAmount;
    const advance = getAdvancePaid(claimed);
    const exactDue = claimed.balanceDue > 0 ? claimed.balanceDue : round2(Math.max(0, grandTotal - advance));
    // Physical cash is rounded UP to the nearest whole Rupee (Math.ceil) so no fractional paise are needed
    const cashAmount = Math.ceil(exactDue);
    const cashChange = round2(cashAmount - exactDue);
    const vendorId = claimed.vendorId;

    // Vendor now physically holds `cashAmount`; the platform owes them their earning.
    const earningClaim = await VendorBill.findOneAndUpdate(
      { _id: bill._id, earningsCredited: { $ne: true } },
      { $set: { earningsCredited: true, cashSettled: true, status: BILL_STATUS.PAID, paidAt: new Date() } }
    );
    const vendorEarning = earningClaim ? (bill.vendorTotalEarning || 0) : 0;

    const walletInc = {
      'wallet.dues': cashAmount,
      'wallet.totalCashCollected': cashAmount,
      ...(vendorEarning ? { 'wallet.earnings': vendorEarning } : {})
    };
    const v = await Vendor.findByIdAndUpdate(vendorId, { $inc: walletInc }, { new: true }).select('wallet');
    const limit = v?.wallet?.cashLimit || 10000;
    const netOwed = (v?.wallet?.dues || 0) - (v?.wallet?.earnings || 0);
    if (v && netOwed > limit && !v.wallet.isBlocked) {
      await Vendor.findByIdAndUpdate(vendorId, {
        $set: {
          'wallet.isBlocked': true,
          'wallet.blockedAt': new Date(),
          'wallet.blockReason': `Cash limit exceeded. Net owed: ₹${netOwed.toFixed(2)}, Limit: ₹${limit}`
        }
      });
      require('./adminActionNotifier').notifySafe({
        vendorId, type: 'vendor_blocked', title: 'You cannot take new bookings',
        message: `The cash you hold has passed your limit (you owe ₹${netOwed.toFixed(2)}, limit ₹${limit}). Settle your dues to get back to work.`
      });
    }

    const planCovered = claimed.paymentMethod === 'plan_benefit';
    await Booking.updateOne(
      { _id: bookingId },
      {
        $set: {
          status: BOOKING_STATUS.COMPLETED,
          paymentStatus: planCovered ? PAYMENT_STATUS.SUCCESS : PAYMENT_STATUS.COLLECTED_BY_VENDOR,
          ...(advance > 0 || planCovered ? {} : { paymentMethod: 'cash' }),
          cashCollected: true,
          cashCollectedAt: new Date(),
          cashCollectedBy: collectorRole === 'worker' ? 'worker' : 'vendor',
          cashCollectorId: collectorId,
          completedAt: new Date(),
          balanceDue: 0,
          finalAmount: grandTotal,
          userPayableAmount: grandTotal,
          vendorBillId: bill._id,
          paymentOtp: null,
          customerConfirmationOTP: null,
          finalSettlementStatus: collectorRole === 'vendor' ? 'DONE' : 'PENDING'
        }
      }
    );

    // If loose paise were rounded up, credit the change back into the farmer's wallet
    if (cashChange > 0 && claimed.userId) {
      try {
        const Wallet = require('../models/Wallet');
        const WalletTransaction = require('../models/WalletTransaction');

        const wallet = await Wallet.findOneAndUpdate(
          { userId: claimed.userId, userModel: 'User' },
          { $inc: { balance: cashChange } },
          { new: true, upsert: true }
        );

        await User.findByIdAndUpdate(
          claimed.userId,
          { $set: { 'wallet.balance': wallet.balance } }
        );

        await WalletTransaction.create({
          walletId: wallet._id,
          type: 'credit',
          amount: cashChange,
          reason: 'refund',
          status: 'completed',
          description: `Cash change ₹${cashChange.toFixed(2)} from booking #${claimed.bookingNumber} added to wallet`,
          referenceId: claimed._id.toString(),
          idempotencyKey: `cash_change_${claimed._id}`
        });

        await Transaction.create({
          userId: claimed.userId,
          bookingId,
          type: 'refund',
          amount: cashChange,
          status: 'completed',
          paymentMethod: 'wallet',
          description: `Cash change ₹${cashChange.toFixed(2)} from booking #${claimed.bookingNumber} added to wallet`,
          balanceAfter: wallet.balance,
          referenceId: claimed._id.toString()
        });

        const { createNotification } = require('../controllers/notificationControllers/notificationController');
        await createNotification({
          userId: claimed.userId,
          type: 'wallet_credited',
          title: 'Cash Change Added to Wallet',
          message: `₹${cashChange.toFixed(2)} change from your cash payment was credited to your AgroYilt Wallet!`,
          relatedId: claimed._id,
          relatedType: 'booking',
          pushData: { type: 'wallet_credited', amount: cashChange }
        });
      } catch (notifErr) {
        console.warn('[settleVendorCash] Wallet credit/notification error:', notifErr.message);
      }
    }

    await Transaction.create({
      vendorId,
      bookingId,
      type: 'cash_collected',
      amount: cashAmount,
      status: 'completed',
      paymentMethod: 'cash',
      description: `Cash ₹${cashAmount} collected for booking #${claimed.bookingNumber}${cashChange > 0 ? ` (includes ₹${cashChange} customer wallet change)` : ''}. Dues increased.`,
      metadata: { type: 'dues_increase', customerId: claimed.userId, collectedBy: collectorRole, billId: bill._id.toString(), grandTotal, vendorEarning, cashChange }
    });
    if (vendorEarning > 0) {
      await Transaction.create({
        vendorId,
        bookingId,
        type: 'earnings_credit',
        amount: vendorEarning,
        status: 'completed',
        paymentMethod: 'wallet',
        description: `Earnings ₹${vendorEarning} credited for booking #${claimed.bookingNumber}`,
        metadata: { type: 'earnings_increase', billId: bill._id.toString() }
      });
    }

    try {
      const { recordBookingEarning } = require('./earningTrackerService');
      await recordBookingEarning({
        date: new Date(),
        totalRevenue: grandTotal,
        platformCommission: round2((bill.companyRevenue || 0) - (bill.totalGST || 0)),
        vendorEarnings: bill.vendorTotalEarning,
        totalGST: bill.totalGST,
        totalTDS: 0
      });
    } catch (e) { /* stats only */ }

    await releaseVendorIfIdle(vendorId, bookingId);
    return { already: false, grandTotal, cashAmount, vendorEarning, dues: v?.wallet?.dues };
  } catch (err) {
    // Roll the claim back so the vendor can retry; ledger writes above are individually idempotent.
    await Booking.updateOne({ _id: bookingId, status: { $ne: BOOKING_STATUS.COMPLETED } }, { $set: { cashCollected: false } });
    throw err;
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Machinery billing (single implementation for trip-end, timer-end, machinery-complete)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Computes the base (pre-GST) amount for a machinery booking.
 * Timer-based when a live timer exists, otherwise from the booked rental type.
 */
/** A timer-billed job is always charged for at least this many minutes, so ending it instantly never produces a ₹0 bill. */
const MIN_BILLABLE_MINUTES = 1;
/** Rentals: how long past a full hour / day the equipment can be kept before the next hour / day is billed. */
const RENTAL_HOUR_GRACE_MS = 10 * 60000;
const RENTAL_DAY_GRACE_MS = 60 * 60000;
const billableMinutes = (activeSeconds) => Math.max(MIN_BILLABLE_MINUTES, Math.ceil((Number(activeSeconds) || 0) / 60));

/**
 * Single place to resolve per-minute rate for a timer-based service booking.
 * Keeps 4 decimal places so low hourly rates (e.g. ₹2/hr = ₹0.0333/min -> ₹2.00 for 60 min)
 * never round down to 0 or drift, and never jumps to ₹15/min when an equipment/booking rate exists.
 */
const resolveTimerRatePerMinute = ({ booking, service = null, equipment = null } = {}) => {
  const attachmentPricing = require('./attachmentPricing');
  const eq = equipment || (booking?.equipmentId && typeof booking.equipmentId === 'object' && booking.equipmentId.pricing ? booking.equipmentId : null);
  const svc = service || (booking?.serviceId && typeof booking.serviceId === 'object' ? booking.serviceId : null);

  let combinedHourly = 0;
  let attachmentInRate = false;
  const chosenImplId = booking?.selectedImplements?.[0]?.subCategoryId;
  if (eq && chosenImplId && attachmentPricing.isTotalModel(eq)) {
    const total = attachmentPricing.unitRates(eq, chosenImplId, 'hourly').tractorUnitRate;
    if (total > 0) {
      combinedHourly = total;
      attachmentInRate = true;
    }
  }
  if (eq && !attachmentInRate) {
    if (eq.pricing?.hourly?.isEnabled && Number(eq.pricing?.hourly?.price) > 0) {
      combinedHourly += Number(eq.pricing.hourly.price);
    } else if (eq.pricing?.per_minute?.isEnabled && Number(eq.pricing?.per_minute?.price) > 0) {
      combinedHourly += Number(eq.pricing.per_minute.price) * 60;
    }
  }

  if (!attachmentInRate && Array.isArray(booking?.selectedImplements) && booking.selectedImplements.length > 0) {
    for (const impl of booking.selectedImplements) {
      const hourlyRate = Number(impl.pricing?.hourly?.price) || 0;
      const perMinRate = Number(impl.pricing?.per_minute?.price) || 0;
      if (hourlyRate > 0) combinedHourly += hourlyRate;
      else if (perMinRate > 0) combinedHourly += perMinRate * 60;
    }
  }

  if (combinedHourly > 0) {
    return Math.round((combinedHourly / 60) * 10000) / 10000;
  }
  if (booking?.rateUnit === 'per_minute' && Number(booking.agreedRate) > 0) {
    return Number(booking.agreedRate);
  }
  if (Number(svc?.hourly_price) > 0) {
    return Math.round((Number(svc.hourly_price) / 60) * 10000) / 10000;
  }
  if (Number(booking?.basePrice) > 0) {
    const bookedMinutes = Number(booking.durationMinutes) > 0
      ? Number(booking.durationMinutes)
      : (Number(booking.estimatedDuration) > 0 ? Number(booking.estimatedDuration) * 60 : 60);
    return Math.max(0.01, Math.round((Number(booking.basePrice) / bookedMinutes) * 10000) / 10000);
  }
  if (Number(booking?.ratePerMinute) > 0) {
    return Number(booking.ratePerMinute);
  }
  // Last-resort industry fallback (~₹900/hr = ₹15/min) only when no pricing metadata exists anywhere
  return 15;
};

const formatRateForLabel = (rate) => {
  const n = Number(rate) || 0;
  if (Number.isInteger(n)) return String(n);
  return n < 1 ? n.toFixed(4).replace(/0+$/, '').replace(/\.$/, '') : n.toFixed(2);
};

const computeMachineryBase = ({ booking, service, equipment, workUnits, now }) => {
  // Distance (trolley) jobs: admin's tier applied to the road distance actually driven
  if (booking.rental_type === 'distance_based') {
    const { calcDistanceFare } = require('./distanceTripService');
    const d = booking.distanceTrip || {};
    const distanceKm = round2(d.totalDistanceKm || 0);
    const dp = d.pricing || {};
    const baseKm = Number(dp.baseKm) || 0;
    const baseCharge = Number(dp.baseCharge) || 0;
    const perKm = Number(dp.perKmRate) || 0;
    const extraKm = round2(Math.max(0, distanceKm - baseKm));
    const lines = [
      ...(baseCharge > 0 ? [{ label: `Base charge (first ${baseKm} km)`, amount: round2(baseCharge) }] : []),
      ...(extraKm > 0 ? [{ label: `${extraKm} km × ₹${perKm}/km`, quantity: extraKm, unit: 'km', rate: perKm, amount: round2(extraKm * perKm) }] : [])
    ];
    return { base: calcDistanceFare(d.pricing, distanceKm), hasTimer: false, isDistance: true, distanceKm, pricing: d.pricing, lines, note: `Distance driven: ${distanceKm} km` };
  }

  const eq = equipment || (booking.equipmentId && typeof booking.equipmentId === 'object' && booking.equipmentId.pricing ? booking.equipmentId : null);
  const isRental = isRentalBooking(booking, { equipment: eq });

  const t = booking.serviceTimer;
  const hasTimer = !isRental && !NON_TIMER_RENTAL_TYPES.has(booking.rental_type) && hasStartedServiceTimer(booking);
  if (hasTimer) {
    const active = t.accumulatedActiveSeconds || 0;
    const totalActiveMinutes = billableMinutes(active);
    const adminBase = Number(t.adminBaseCharge) || Number(booking.visitingCharges) || 0;
    const rate = Number(t.ratePerMinute) > 0
      ? Number(t.ratePerMinute)
      : resolveTimerRatePerMinute({ booking, service, equipment: eq });
    const timeCharge = round2(totalActiveMinutes * rate);
    const lines = [
      ...(adminBase > 0 ? [{ label: 'Mobilization / base charge', amount: round2(adminBase) }] : []),
      { label: `${totalActiveMinutes} min worked × ₹${formatRateForLabel(rate)}/min`, quantity: totalActiveMinutes, unit: 'min', rate, amount: timeCharge }
    ];
    return { base: round2(adminBase + timeCharge), hasTimer: true, totalActiveMinutes, adminBase, timeCharge, lines };
  }

  const durationMs = Math.max(0, now - (booking.startedAt || now));
  // A rental is not billed for a few minutes of lateness: the first minutes past a full hour / day are free
  const hourGraceMs = isRental ? RENTAL_HOUR_GRACE_MS : 0;
  const dayGraceMs = isRental ? RENTAL_DAY_GRACE_MS : 0;
  const hours = Math.max(1, Math.ceil(Math.max(0, durationMs - hourGraceMs) / 3600000));
  const days = Math.max(1, Math.ceil(Math.max(0, durationMs - dayGraceMs) / 86400000));
  const parsedLandSize = parseFloat(String(booking.landSize || '').replace(/[^\d.]/g, ''));
  const units = parseFloat(workUnits) || (Number.isFinite(parsedLandSize) && parsedLandSize > 0 ? parsedLandSize : 0) || Number(booking.workUnits) || 1;
  let hourly = eq?.pricing?.hourly?.isEnabled ? Number(eq.pricing.hourly.price) : (Number(service?.hourly_price) || 0);
  let land = eq?.pricing?.land_based?.isEnabled ? Number(eq.pricing.land_based.price) : (Number(service?.land_price) || 0);
  let daily = eq?.pricing?.daily?.isEnabled ? Number(eq.pricing.daily.price) : (Number(service?.daily_price) || 0);

  // Service listing on the "total" model: the attachment's rate is the whole rate, so no separate add-on is billed below
  const attachmentPricing = require('./attachmentPricing');
  const chosenImplId = booking.selectedImplements?.[0]?.subCategoryId;
  const attachmentInRate = Boolean(eq && chosenImplId && attachmentPricing.isTotalModel(eq));
  if (attachmentInRate) {
    const pick = (type, fallback) => attachmentPricing.unitRates(eq, chosenImplId, type).tractorUnitRate || fallback;
    hourly = pick('hourly', hourly);
    land = pick('land_based', land);
    daily = pick('daily', daily);
  }

  let base;
  let usedBookingBaseFallback = false;
  const lines = [];
  // By-the-piece rental (e.g. pipes): the rate is per piece, so everything scales with how many were booked (as at booking time)
  const pieces = Number(booking.unitsBooked) > 0 ? Number(booking.unitsBooked) : 0;
  const qty = pieces || 1;
  const perPiece = pieces ? `${pieces} pcs × ` : '';
  const bookedBase = Number(booking.basePrice) || 0;
  switch (booking.rental_type) {
    case 'hourly': {
      const bookedHours = Number(booking.estimatedDuration) || (Number(booking.durationMinutes) > 0 ? Number(booking.durationMinutes) / 60 : 1);
      const fallbackRate = bookedBase > 0 ? round2(bookedBase / Math.max(0.5, bookedHours * qty)) : 0;
      const rate = hourly > 0 ? hourly : fallbackRate;
      usedBookingBaseFallback = !(hourly > 0);
      base = round2(rate * hours * qty);
      lines.push({ label: `${perPiece}${hours} hr × ₹${rate}/hr`, quantity: hours * qty, unit: 'hr', rate, amount: base });
      break;
    }
    case 'land_based': {
      const bookedArea = (Number.isFinite(parsedLandSize) && parsedLandSize > 0) ? parsedLandSize : 1;
      const fallbackRate = bookedBase > 0 ? round2(bookedBase / Math.max(0.5, bookedArea * qty)) : 0;
      const rate = land > 0 ? land : fallbackRate;
      usedBookingBaseFallback = !(land > 0);
      base = round2(rate * units * qty);
      lines.push({ label: `${perPiece}${units} acre × ₹${rate}/acre`, quantity: units * qty, unit: 'acre', rate, amount: base });
      break;
    }
    case 'daily': {
      const bookedDays = Number(booking.estimatedDuration) || 1;
      const fallbackRate = bookedBase > 0 ? round2(bookedBase / Math.max(1, bookedDays * qty)) : 0;
      const rate = daily > 0 ? daily : fallbackRate;
      usedBookingBaseFallback = !(daily > 0);
      base = round2(rate * days * qty);
      lines.push({ label: `${perPiece}${days} day × ₹${rate}/day`, quantity: days * qty, unit: 'day', rate, amount: base });
      break;
    }
    case 'monthly':
      base = Number(service?.monthly_price) || bookedBase || 0;
      usedBookingBaseFallback = !(Number(service?.monthly_price) > 0);
      lines.push({ label: 'Monthly rental', amount: round2(base) });
      break;
    default:
      base = bookedBase;
      usedBookingBaseFallback = true;
      lines.push({ label: 'Service charge', amount: round2(base) });
  }
  // Approved extension hours: an hourly rental (and a timed service) is billed on the time really used, which already covers them.
  // Every other type is billed on a fixed price, so the approved extension is added here as its own line.
  const extensionCharge = Number(booking.extensionChargesTotal) || 0;
  if (extensionCharge > 0 && booking.rental_type !== 'hourly') {
    base += extensionCharge;
    lines.push({ label: 'Approved extension', amount: round2(extensionCharge) });
  }
  for (const impl of (attachmentInRate || usedBookingBaseFallback) ? [] : (booking.selectedImplements || [])) {
    const p = impl.pricing || {};
    const name = impl.title || impl.name || 'Attachment';
    let add = 0; let unit = '';
    if (booking.rental_type === 'hourly' && p.hourly?.isEnabled) { add = (p.hourly.price || 0) * hours * qty; unit = `${perPiece}${hours} hr × ₹${p.hourly.price || 0}/hr`; }
    else if (booking.rental_type === 'land_based' && p.land_based?.isEnabled) { add = (p.land_based.price || 0) * units * qty; unit = `${perPiece}${units} acre × ₹${p.land_based.price || 0}/acre`; }
    else if (booking.rental_type === 'daily' && p.daily?.isEnabled) { add = (p.daily.price || 0) * days * qty; unit = `${perPiece}${days} day × ₹${p.daily.price || 0}/day`; }
    if (add > 0) { base += add; lines.push({ label: `${name}: ${unit}`, amount: round2(add) }); }
  }
  // Visiting charge was part of the up-front estimate; keep the final bill comparable to it.
  const visiting = Number(booking.visitingCharges) || 0;
  if (visiting > 0) lines.push({ label: 'Visiting charge', amount: round2(visiting) });
  base += visiting;
  return { base: round2(base), hasTimer: false, lines, isRental, durationMs, hours, days, pieces };
};

/**
 * Moves a booking to the right post-work state for a generated bill and reconciles
 * whatever the farmer already paid:
 *
 *  • nothing paid / cash        → WORK_DONE, balanceDue = bill, fresh payment OTP
 *  • paid ≥ bill                → COMPLETED, surplus refunded, vendor credited once
 *  • paid < bill (prepaid est.) → WORK_DONE + PARTIAL, balanceDue = difference
 *  • plan benefit               → COMPLETED (plan covers it), vendor credited once
 *
 * @returns {Promise<number>} amount refunded to the farmer (surplus advance)
 */
const applyBillToBooking = async (booking, bill, { now = new Date() } = {}) => {
  const grandTotal = round2(bill.grandTotal);
  const planCovered = booking.paymentMethod === 'plan_benefit';
  const advance = round2(getAdvancePaid(booking));
  booking.finalAmount = grandTotal;
  booking.userPayableAmount = grandTotal;
  booking.vendorBillId = bill._id;
  booking.cashCollected = false;
  let refunded = 0;

  if (planCovered || (advance > 0 && advance >= grandTotal)) {
    booking.status = BOOKING_STATUS.COMPLETED;
    booking.completedAt = now;
    booking.balanceDue = 0;
    booking.paymentOtp = null;
    booking.customerConfirmationOTP = null;
    if (!planCovered) booking.paymentStatus = PAYMENT_STATUS.SUCCESS;
    await booking.save();
    const surplus = round2(advance - grandTotal);
    if (!planCovered && surplus > 0) {
      refunded = await refundToWallet(booking, { amount: surplus, reason: 'Refund of unused advance' });
    }
    await creditVendorEarningOnce(bill, booking, { via: 'bill settled from advance' });
    await releaseVendorIfIdle(booking.vendorId, booking._id);
  } else {
    const payOtp = generateDistinctOtp(booking.driver_start_otp, booking.driver_end_otp);
    booking.status = BOOKING_STATUS.WORK_DONE;
    booking.balanceDue = round2(grandTotal - advance);
    booking.paymentStatus = advance > 0 ? PAYMENT_STATUS.PARTIAL : PAYMENT_STATUS.PENDING;
    booking.paymentOtp = payOtp;
    booking.customerConfirmationOTP = payOtp;
    await booking.save();
  }
  return refunded;
};

/**
 * Generates the final bill for a machinery booking and moves the booking to the
 * right state, reconciling any amount the farmer already paid.
 *
 *  • nothing paid / cash        → WORK_DONE, balanceDue = bill, fresh payment OTP
 *  • paid ≥ bill                → COMPLETED, surplus refunded, vendor credited once
 *  • paid < bill (prepaid est.) → WORK_DONE + PARTIAL, balanceDue = difference
 *  • plan benefit               → COMPLETED (plan covers it), vendor credited once
 *
 * Idempotent: calling it again on an already-finalised booking returns the existing result.
 */
const finalizeMachineryBilling = async (booking, { service = null, equipment = null, workUnits = null, now = new Date() } = {}) => {
  if (booking.vendorBillId && [BOOKING_STATUS.WORK_DONE, BOOKING_STATUS.COMPLETED].includes(booking.status)) {
    const existing = await VendorBill.findById(booking.vendorBillId);
    return { bill: existing, alreadyFinal: true, booking };
  }

  const { gstPct, payoutPct } = await getRentalSettings();
  if (booking.rental_type === 'distance_based') require('./distanceTripService').freezeTrip(booking, now);
  const calc = computeMachineryBase({ booking, service, equipment, workUnits, now });
  const base = calc.base;
  // A vendor's own offer is re-priced on the ACTUAL service price (a % offer follows the time / acres really worked);
  // a coupon or plan discount keeps the amount given at booking.
  const vendorFunded = booking.discountFundedBy === 'vendor' && booking.vendorOffer && booking.vendorOffer.offerId;
  const discount = vendorFunded
    ? require('./vendorOfferService').computeOfferDiscount(booking.vendorOffer, base, booking.vendorOffer.maxPercent)
    : round2(Math.min(base, Math.max(0, Number(booking.discount) || 0)));
  const discountedBase = round2(base - discount);
  const gst = round2((discountedBase * gstPct) / 100);
  const penalty = round2(booking.penalty || 0);
  // Travel charge: paid by the farmer on top, passed to the vendor in full (no GST, no commission, not company revenue)
  const travel = round2(booking.travelCharge || 0);
  // Platform fee: the rate frozen when the farmer booked, on the discounted service base. All company revenue (no GST, no vendor share).
  const platformFeePct = booking.paymentMethod === 'plan_benefit' ? 0 : getBookingPlatformFeePercentage(booking);
  const platformFee = computePlatformFee(discountedBase, platformFeePct);
  const grandTotal = round2(discountedBase + gst + penalty + travel + platformFee);
  // Who pays for the discount (never both — no stacking):
  //  platform (coupon / plan): the vendor is paid on the FULL price, the platform covers it (its promo cost);
  //  vendor (the vendor's own offer): the vendor's share is on the DISCOUNTED price.
  const vendorEarning = round2(((vendorFunded ? base - discount : base) * payoutPct) / 100);
  const discountLines = discount > 0
    ? [vendorFunded
      ? { label: `Offer by ${booking.vendorOffer.vendorName || 'vendor'}: ${booking.vendorOffer.title}`, kind: 'discount', fundedBy: 'vendor', amount: -discount }
      : { label: booking.couponCode ? `Coupon ${booking.couponCode} (paid by platform)` : 'Plan discount (paid by platform)', kind: 'discount', fundedBy: 'platform', amount: -discount }]
    : [];
  const vendorTotalEarning = round2(vendorEarning + travel);

  const name = calc.isDistance
    ? `${service?.title || booking.serviceName || 'Trolley'} (${calc.distanceKm} km)`
    : calc.hasTimer
    ? `${service?.title || booking.serviceName || 'Machinery Service'} (${calc.totalActiveMinutes} Mins Work)`
    : `${service?.title || booking.serviceName || 'Equipment Rental'} (${booking.rental_type || 'service'})`;

  const bill = await VendorBill.findOneAndUpdate(
    { bookingId: booking._id },
    {
      $set: {
        vendorId: booking.vendorId,
        services: [{ name, price: base, gstPercentage: gstPct, quantity: 1, gstAmount: gst, total: round2(discountedBase + gst), isOriginal: true }],
        originalServiceBase: base,
        originalGST: gst,
        totalServiceBase: base,
        totalGST: gst,
        penaltyCharges: penalty,
        serviceBreakdown: [...(calc.lines || []), ...discountLines],
        travelCharge: travel,
        platformFee,
        discount,
        discountFundedBy: discount > 0 ? (vendorFunded ? 'vendor' : 'platform') : null,
        grandTotal,
        payoutConfig: { serviceSplitPercentage: payoutPct, serviceGstPercentage: gstPct, platformFeePercentage: platformFeePct },
        vendorServiceEarning: vendorEarning,
        vendorTotalEarning,
        companyRevenue: round2(grandTotal - vendorTotalEarning),
        status: BILL_STATUS.GENERATED
      }
    },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
  );

  // the screens read booking.discount: keep it equal to the bill's (a % vendor offer is re-priced on the actual price)
  if (vendorFunded) booking.discount = discount;
  const refunded = await applyBillToBooking(booking, bill, { now });

  return { bill, alreadyFinal: false, booking, grandTotal, vendorEarning: vendorTotalEarning, refunded, hasTimer: calc.hasTimer, calc };
};

module.exports = {
  OTP_MAX_ATTEMPTS,
  ONLINE_METHODS,
  PAID_STATUSES,
  ACTIVE_JOB_STATUSES,
  round2,
  MIN_BILLABLE_MINUTES,
  billableMinutes,
  generateOtp,
  generateDistinctOtp,
  verifyBookingOtp,
  toProviderView,
  stripOtpKeys,
  vendorIneligibleReason,
  markVendorBusy,
  releaseVendorIfIdle,
  expireOpenRequests,
  getAdvancePaid,
  refundToWallet,
  recordAdvancePayment,
  creditVendorEarningOnce,
  getRentalSettings,
  ensureBill,
  settleVendorCash,
  resolveTimerRatePerMinute,
  computeMachineryBase,
  RENTAL_HOUR_GRACE_MS,
  RENTAL_DAY_GRACE_MS,
  applyBillToBooking,
  finalizeMachineryBilling
};

// ─────────────────────────────────────────────────────────────────────────────
// Applying an online / wallet payment
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Builds the canonical real-time socket payload for vendor booking request alerts.
 * Shared by initial dispatch and vendor re-selection so all fields stay in sync.
 */
const buildVendorBookingAlertPayload = (booking, {
  serviceTitle = null,
  customerName = 'Customer',
  customerPhone = undefined,
  distance = null,
  unitLabel = null,
  equipmentName = null
} = {}) => ({
  bookingId: booking._id,
  bookingNumber: booking.bookingNumber,
  serviceName: serviceTitle || booking.serviceName || 'Equipment Booking',
  serviceCategory: booking.serviceCategory || 'Category',
  categoryIcon: booking.categoryIcon || null,
  brandName: booking.brandName || null,
  brandIcon: booking.brandIcon || null,
  equipmentId: booking.equipmentId?._id || booking.equipmentId || null,
  equipmentName: equipmentName || booking.equipmentId?.name || null,
  customerName,
  customerPhone,
  scheduledDate: booking.scheduledDate,
  scheduledTime: booking.scheduledTime,
  timeSlot: booking.timeSlot,
  price: booking.finalAmount,
  finalAmount: booking.finalAmount,
  basePrice: booking.basePrice,
  tax: booking.tax,
  gstPercentage: booking.gstPercentage,
  visitingCharges: booking.visitingCharges,
  travelCharge: booking.travelCharge || 0,
  platformFee: booking.platformFee || 0,
  // what the vendor still has to collect: nothing when the farmer already paid online
  paymentMethod: booking.paymentMethod,
  paymentStatus: booking.paymentStatus,
  advancePaid: getAdvancePaid(booking),
  address: booking.address,
  distance,
  rental_type: booking.rental_type || '',
  fulfillmentMode: booking.fulfillmentMode || '',
  estimatedDuration: booking.estimatedDuration ?? '',
  endDate: booking.endDate || null,
  landSize: booking.landSize || '',
  cropType: booking.cropType || null,
  chemicalUsed: booking.chemicalUsed || null,
  unitsBooked: booking.unitsBooked ?? null,
  unitLabel: unitLabel || booking.categoryId?.unitLabel || null,
  estimatedKm: booking.distanceTrip?.estimatedKm || '',
  estimatedFare: booking.distanceTrip?.estimatedFare || '',
  bookedItems: Array.isArray(booking.bookedItems) ? booking.bookedItems : [],
  selectedImplements: Array.isArray(booking.selectedImplements) ? booking.selectedImplements : [],
  playSound: true,
  message: `New booking request from ${customerName}!`
});

/**
 * Sends a booking request to its (single, farmer-selected) vendor: BookingRequest row,
 * realtime alert, push and DB notification. Used at creation for cash bookings and after the
 * payment is verified for online bookings.
 */
const dispatchVendorRequest = async (booking, { io = null, distance = null, chosenVendor = null } = {}) => {
  const Service = require('../models/Service');
  const Category = require('../models/Category');
  const VendorEquipment = require('../models/VendorEquipment');
  const { createNotification } = require('../controllers/notificationControllers/notificationController');
  const { sendNewBookingNotification } = require('./firebaseNotificationService');
  const vendorId = booking.vendorId;
  if (!vendorId) return;
  const [user, service, category, equipment] = await Promise.all([
    User.findById(booking.userId).select('name phone'),
    booking.serviceId ? Service.findById(booking.serviceId).select('title') : null,
    booking.categoryId ? Category.findById(booking.categoryId).select('unitLabel title').lean() : null,
    booking.equipmentId ? VendorEquipment.findById(booking.equipmentId).select('name').lean() : null
  ]);
  const serviceTitle = service?.title || booking.serviceName || equipment?.name || 'Service';
  const customerName = user?.name || 'Customer';
  const unitLabel = category?.unitLabel || null;
  const equipmentName = equipment?.name || null;

  try {
    await BookingRequest.create({
      bookingId: booking._id, providerType: 'VENDOR', vendorId, status: 'PENDING', wave: 1,
      distance, sentAt: new Date(), expiresAt: new Date(Date.now() + 15 * 60 * 1000)
    });
  } catch (err) {
    if (err.code !== 11000) console.error('[dispatchVendorRequest] BookingRequest create error:', err);
  }

  if (io) {
    const bookingData = buildVendorBookingAlertPayload(booking, {
      serviceTitle,
      customerName,
      customerPhone: user?.phone,
      distance,
      unitLabel,
      equipmentName
    });
    const room = `vendor_${vendorId.toString()}`;
    io.to(room).emit('new_booking_request', bookingData);
    io.to(room).emit('new_booking', bookingData);
    io.to(room).emit('booking_updated', { bookingId: booking._id, status: 'requested' });
  }

  let pushSent = false;
  try {
    const vendorDoc = chosenVendor?.fcmTokens ? chosenVendor : await Vendor.findById(vendorId);
    if (vendorDoc?.fcmTokens?.length > 0) {
      await sendNewBookingNotification(vendorDoc, {
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        serviceName: serviceTitle,
        serviceCategory: booking.serviceCategory || 'Category',
        customerName,
        customerPhone: user?.phone,
        scheduledDate: booking.scheduledDate,
        scheduledTime: booking.scheduledTime,
        price: booking.finalAmount,
        distance,
        unitsBooked: booking.unitsBooked ?? null,
        unitLabel,
        rental_type: booking.rental_type || '',
        estimatedDuration: booking.estimatedDuration ?? '',
        location: `${booking.address?.city || ''}, ${booking.address?.state || ''}`.trim()
      });
      pushSent = true;
    }
  } catch (err) {
    console.error('[FCM] Push notification failed for vendor', vendorId, err);
  }

  createNotification({
    vendorId,
    type: 'booking_request',
    title: 'New Booking Request',
    message: `New booking request for ${serviceTitle}${booking.unitsBooked > 0 ? ` (${booking.unitsBooked} ${unitLabel || 'pcs'})` : ''} from ${customerName}`,
    relatedId: booking._id,
    relatedType: 'booking',
    priority: 'high',
    skipPush: pushSent,
    data: {
      bookingId: booking._id, serviceName: serviceTitle, customerName, customerPhone: user?.phone,
      scheduledDate: booking.scheduledDate, scheduledTime: booking.scheduledTime,
      location: booking.address, price: booking.finalAmount, distance,
      unitsBooked: booking.unitsBooked ?? null, unitLabel,
      rental_type: booking.rental_type || '', estimatedDuration: booking.estimatedDuration ?? ''
    },
    pushData: { type: 'new_booking', dataOnly: false, priority: 'high', link: `/vendor/booking/${booking._id}` }
  }).catch(err => console.error('[Notification] Background save error (vendor):', err));
};


/**
 * Applies money that has ALREADY been taken (wallet debit / verified gateway payment).
 * The caller guarantees exclusivity (processedPaymentIds claim or booking status claim).
 *
 *  • cancelled booking         → recorded and refunded to wallet straight away
 *  • work done, bill exists    → pays the balance; completes the booking & credits vendor once
 *  • otherwise (pre-work)      → advance recorded, booking confirmed
 */
const applyOnlinePayment = async (bookingId, { amount, method, paymentRef, io = null }) => {
  const b = await Booking.findById(bookingId);
  const newAdvance = round2((b.advancePaidAmount || 0) + amount);
  b.paymentMethod = method;
  b.paymentId = paymentRef;
  if (method === 'razorpay') b.razorpayPaymentId = paymentRef;
  b.advancePaidAmount = newAdvance;
  let refunded = 0;
  let completed = false;
  let lateRefund = false;

  if (b.status === BOOKING_STATUS.CANCELLED) {
    b.paymentStatus = PAYMENT_STATUS.SUCCESS;
    await b.save();
    refunded = await refundToWallet(b, { reason: 'Refund: payment received after the booking was cancelled' });
    lateRefund = true;
  } else if (b.status === BOOKING_STATUS.WORK_DONE && b.vendorBillId) {
    const total = round2(b.finalAmount || 0);
    if (newAdvance >= total) {
      b.paymentStatus = PAYMENT_STATUS.SUCCESS;
      b.status = BOOKING_STATUS.COMPLETED;
      b.completedAt = new Date();
      b.balanceDue = 0;
      b.paymentOtp = null;
      b.customerConfirmationOTP = null;
      await b.save();
      completed = true;
      const overpayment = round2(newAdvance - total);
      if (overpayment > 0) {
        refunded = await refundToWallet(b, { amount: overpayment, reason: 'Refund of excess online payment' });
      }
      const bill = await VendorBill.findById(b.vendorBillId);
      if (bill) await creditVendorEarningOnce(bill, b, { via: `${method} payment` });
      if (b.vendorId) await releaseVendorIfIdle(b.vendorId, b._id);
    } else {
      b.paymentStatus = PAYMENT_STATUS.PARTIAL;
      b.balanceDue = round2(total - newAdvance);
      await b.save();
    }
  } else if (b.status === BOOKING_STATUS.AWAITING_PAYMENT && b.requestHeldForPayment && b.vendorId) {
    // Paid up-front: now (and only now) the held request goes to the vendor
    b.paymentStatus = PAYMENT_STATUS.SUCCESS;
    b.requestHeldForPayment = false;
    b.status = BOOKING_STATUS.REQUESTED;
    b.notifiedVendors = [b.vendorId];
    b.waveStartedAt = new Date();
    await b.save();
    const clash = await findVendorSlotConflict(
      { scheduledDate: b.scheduledDate, timeSlot: b.timeSlot, scheduledTime: b.scheduledTime, rental_type: b.rental_type, estimatedDuration: b.estimatedDuration, equipmentId: b.equipmentId, unitsBooked: b.unitsBooked, fulfillmentMode: b.fulfillmentMode },
      b.vendorId,
      { excludeId: b._id }
    );
    if (clash) {
      b.status = BOOKING_STATUS.CANCELLED;
      b.cancellationReason = 'Vendor became unavailable for this slot while payment was pending';
      b.cancelledAt = new Date();
      b.notifiedVendors = [];
      await b.save();
      refunded = await refundToWallet(b, { reason: 'Refund: vendor was booked for this slot before your payment completed' });
      lateRefund = true;
    } else {
      try { await dispatchVendorRequest(b, { io }); } catch (e) { console.error('[applyOnlinePayment] dispatch failed:', e.message); }
    }
  } else {
    b.paymentStatus = PAYMENT_STATUS.SUCCESS;
    if ([BOOKING_STATUS.PENDING, BOOKING_STATUS.SEARCHING, BOOKING_STATUS.AWAITING_PAYMENT].includes(b.status)) {
      b.status = BOOKING_STATUS.CONFIRMED;
    } else if (b.status === BOOKING_STATUS.REQUESTED && !b.vendorId) {
      b.status = BOOKING_STATUS.CONFIRMED;
    }
    await b.save();
  }
  return { booking: b, refunded, completed, lateRefund };
};

/**
 * Applies a gateway payment whose id was already claimed in `processedPaymentIds` (verify call / webhook).
 * If applying fails before any money was recorded on the booking, the claim is released so a retry (or the webhook)
 * can apply it; otherwise the farmer would have paid and the booking stay unpaid, with every retry told "already processed".
 * If money WAS recorded, the claim stays: a retry would add the amount twice.
 */
const applyClaimedPayment = async (bookingId, paymentId, args) => {
  const before = await Booking.findById(bookingId).select('advancePaidAmount').lean();
  try {
    return await applyOnlinePayment(bookingId, args);
  } catch (err) {
    const after = await Booking.findById(bookingId).select('advancePaidAmount').lean().catch(() => null);
    if (after && round2(after.advancePaidAmount || 0) === round2(before?.advancePaidAmount || 0)) {
      await Booking.updateOne({ _id: bookingId }, { $pull: { processedPaymentIds: paymentId } }).catch(() => {});
    } else {
      console.error(`[applyClaimedPayment] payment ${paymentId} partly applied on booking ${bookingId}; claim kept, needs a manual look:`, err.message);
    }
    throw err;
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Slot conflicts & timer
// ─────────────────────────────────────────────────────────────────────────────

// How far back to look for a day-based rental that is still out (the booking limit is 60 rental days)
const MAX_RENTAL_LOOKBACK_DAYS = 61;

const CONFLICT_STATUSES = [
  BOOKING_STATUS.CONFIRMED,
  BOOKING_STATUS.ACCEPTED,
  BOOKING_STATUS.ASSIGNED,
  BOOKING_STATUS.JOURNEY_STARTED,
  BOOKING_STATUS.VISITED,
  BOOKING_STATUS.IN_PROGRESS,
  BOOKING_STATUS.WORK_DONE
];

/**
 * Finds another booking of the same vendor (and same machine, when known) whose
 * time interval overlaps the given booking. Returns the conflicting booking or null.
 *
 * @param {object} target     { scheduledDate, timeSlot, scheduledTime, rental_type, equipmentId, fulfillmentMode }
 * @param {string} vendorId
 * @param {object} [opts]     { excludeId, statuses, beatenBy } — `beatenBy` = {at, id} makes the
 *                            check one-sided so two racing requests cannot both back off.
 */
const findVendorSlotConflict = async (target, vendorId, { excludeId = null, statuses = CONFLICT_STATUSES, beatenBy = null } = {}) => {
  const { parseSlotInterval, isIntervalOverlapping, rentalSpan, appInstantMs, DAY_MS } = require('../utils/timeSlotHelper');
  const day = new Date(target.scheduledDate);
  const start = new Date(day); start.setHours(0, 0, 0, 0);
  const end = new Date(day); end.setHours(23, 59, 59, 999);

  // A day-based rental keeps the machine for pickup + days x 24 h, so it can clash on any day of that period:
  // look at every booking starting inside the period, and at day-based rentals that started earlier and are still out.
  const mySpan = rentalSpan(target);
  const lastDay = mySpan ? new Date(mySpan.endMs) : end;
  const lookBack = new Date(start.getTime() - MAX_RENTAL_LOOKBACK_DAYS * DAY_MS);
  const query = {
    vendorId,
    status: { $in: statuses },
    $or: [
      { scheduledDate: { $gte: start, $lte: lastDay } },
      { rental_type: 'daily', fulfillmentMode: 'rental', estimatedDuration: { $gte: 1 }, scheduledDate: { $gte: lookBack, $lt: start } }
    ]
  };
  if (excludeId) query._id = { $ne: excludeId };

  const others = await Booking.find(query)
    .select('equipmentId scheduledDate scheduledTime timeSlot rental_type estimatedDuration status bookingNumber acceptedAt createdAt fulfillmentMode unitsBooked startedAt');
  const mine = parseSlotInterval(target.timeSlot, target.scheduledTime, target.rental_type);
  // Real period (ms) a booking occupies: the rental span, or its slot on its own day
  const periodOf = (b, span, interval) => {
    if (span) return span;
    const dayMs = appInstantMs(b.scheduledDate, '00:00');
    return dayMs === null ? null : { startMs: dayMs + interval.startMinutes * 60000, endMs: dayMs + interval.endMinutes * 60000 };
  };
  const targetIsRental = target.fulfillmentMode === 'rental';

  // Rented by the piece: there is no stock count, so a piece booking never clashes with another. The vendor receives every
  // request and accepts or declines it himself.
  if (targetIsRental && (Number(target.unitsBooked) || 0) > 0) return null;

  for (const other of others) {
    const otherIsRental = other.fulfillmentMode === 'rental';
    if (targetIsRental) {
      // Machine-only rental: only a booking of the SAME machine can clash. The vendor being
      // busy on a service (or with other machines) never blocks it.
      if (!target.equipmentId || !other.equipmentId ||
          other.equipmentId.toString() !== target.equipmentId.toString()) continue;
    } else {
      // Service: rentals don't use the vendor's time, so they never block it.
      if (otherIsRental) continue;
      const sameMachine = !target.equipmentId || !other.equipmentId ||
        other.equipmentId.toString() === target.equipmentId.toString();
      if (!sameMachine) continue;
    }
    if (beatenBy) {
      const t = (beatenBy.field === 'createdAt' ? other.createdAt : other.acceptedAt) || other.createdAt;
      const earlier = t < beatenBy.at || (t.getTime() === beatenBy.at.getTime() && other._id.toString() < beatenBy.id.toString());
      if (!earlier) continue;
    }
    const otherInterval = parseSlotInterval(other.timeSlot, other.scheduledTime, other.rental_type);
    const otherSpan = rentalSpan(other);
    if (mySpan || otherSpan) {
      const a = periodOf(other, otherSpan, otherInterval);
      const b = periodOf(target, mySpan, mine);
      if (a && b && a.startMs < b.endMs && a.endMs > b.startMs) return other;
      continue;
    }
    // A booking found only because it started on an earlier day is irrelevant unless one of the two is a day-based rental
    if (new Date(other.scheduledDate) < start) continue;
    if (isIntervalOverlapping(otherInterval, mine)) return other;
  }
  return null;
};

/** Flushes any open running/paused interval and marks the timer finished. Never flips an unstarted timer to COMPLETED. */
const closeServiceTimer = (booking, now = new Date(), status = 'COMPLETED') => {
  const t = booking.serviceTimer;
  if (!t || !['RUNNING', 'PAUSED'].includes(t.status)) return;
  if (t.status === 'RUNNING' && t.currentSessionStartedAt) {
    t.accumulatedActiveSeconds = (t.accumulatedActiveSeconds || 0) +
      Math.max(0, Math.floor((now - new Date(t.currentSessionStartedAt)) / 1000));
    t.currentSessionStartedAt = null;
  } else if (t.status === 'PAUSED' && t.currentPauseStartedAt) {
    t.accumulatedPausedSeconds = (t.accumulatedPausedSeconds || 0) +
      Math.max(0, Math.floor((now - new Date(t.currentPauseStartedAt)) / 1000));
    t.currentPauseStartedAt = null;
  }
  t.status = status;
  t.resumeOtp = null;
  if (status !== 'COMPLETED') t.stoppedAt = now;
};

/**
 * Cancels a booking on behalf of the provider/system with a full refund.
 * Atomic on status so concurrent actions cannot both succeed.
 * @returns {Promise<{booking:object|null, refunded:number}>}
 */
const cancelBookingWithRefund = async (bookingId, { allowedStatuses, by, reason, extraQuery = {} }) => {
  const booking = await Booking.findOneAndUpdate(
    { _id: bookingId, status: { $in: allowedStatuses }, ...extraQuery },
    { $set: { status: BOOKING_STATUS.CANCELLED, cancelledAt: new Date(), cancelledBy: by, cancellationReason: reason } },
    { new: true }
  );
  if (!booking) return { booking: null, refunded: 0 };

  if (booking.serviceTimer && ['RUNNING', 'PAUSED'].includes(booking.serviceTimer.status)) {
    closeServiceTimer(booking, new Date(), 'STOPPED');
    await booking.save();
  }
  await expireOpenRequests(booking._id, 'CANCELLED');
  const refunded = await refundToWallet(booking, { reason: `Refund: booking cancelled by ${by}` });
  if (booking.vendorId) await releaseVendorIfIdle(booking.vendorId, booking._id);
  return { booking, refunded };
};

Object.assign(module.exports, { applyOnlinePayment, applyClaimedPayment, buildVendorBookingAlertPayload, dispatchVendorRequest, CONFLICT_STATUSES, findVendorSlotConflict, closeServiceTimer, cancelBookingWithRefund });
