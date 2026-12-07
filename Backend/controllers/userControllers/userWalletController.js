const User = require('../../models/User');
const Wallet = require('../../models/Wallet');
const WalletTransaction = require('../../models/WalletTransaction');
const Transaction = require('../../models/Transaction');
const { validationResult } = require('express-validator');
const { createOrder, verifyPayment } = require('../../services/razorpayService');
const onlinePaymentService = require('../../services/onlinePaymentService');

/**
 * Get wallet balance (Single Source of Truth: Wallet collection)
 */
const getWalletBalance = async (req, res) => {
  try {
    const userId = req.user.id;

    let wallet = await Wallet.findOne({ userId, userModel: 'User' });
    if (!wallet) {
      // Seed from User model if legacy balance exists
      const user = await User.findById(userId).select('wallet');
      const initialBalance = user?.wallet?.balance || 0;
      wallet = await Wallet.create({
        userId,
        userModel: 'User',
        balance: initialBalance,
        currency: 'INR'
      });
    }

    // Keep User model in sync
    await User.findByIdAndUpdate(userId, { 'wallet.balance': wallet.balance });

    return res.status(200).json({
      success: true,
      data: {
        balance: wallet.balance,
        currency: wallet.currency || 'INR'
      }
    });
  } catch (error) {
    console.error('Get wallet balance error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch wallet balance. Please try again.'
    });
  }
};

/**
 * Add money to wallet (Create Razorpay Order)
 */
const addMoneyToWallet = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: errors.array()
      });
    }

    const userId = req.user.id;
    const { amount } = req.body;

    if (amount < 100) {
      return res.status(400).json({
        success: false,
        message: 'Minimum amount to add is ₹100'
      });
    }

    const orderResult = await createOrder(
      amount,
      'INR',
      `WT_${Date.now()}`,
      {
        userId: userId.toString(),
        type: 'wallet_topup'
      }
    );

    if (!orderResult.success) {
      return res.status(500).json({
        success: false,
        message: orderResult.error || 'Failed to create payment order'
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Payment order created successfully',
      data: {
        orderId: orderResult.orderId,
        amount: orderResult.amount / 100,
        currency: orderResult.currency,
        key: process.env.RAZORPAY_KEY_ID
      }
    });
  } catch (error) {
    console.error('Add money to wallet error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to create payment order. Please try again.'
    });
  }
};

/**
 * Verify wallet top-up payment & credit balance
 */
const verifyWalletTopup = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: errors.array()
      });
    }

    const userId = req.user.id;
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    const isValid = verifyPayment(razorpay_order_id, razorpay_payment_id, razorpay_signature);
    if (!isValid) {
      return res.status(400).json({
        success: false,
        message: 'Invalid payment signature'
      });
    }

    // amount + user come from the order the server created; one payment credits once (the webhook may have got there first)
    const result = await onlinePaymentService.applyWalletTopup({
      orderId: razorpay_order_id, paymentId: razorpay_payment_id, userId
    });
    if (!result.ok) {
      return res.status(result.code || 400).json({ success: false, message: result.reason });
    }

    let balance = result.balance;
    if (balance === undefined) {
      const wallet = await Wallet.findOne({ userId, userModel: 'User' });
      balance = wallet?.balance || 0;
    }

    return res.status(200).json({
      success: true,
      message: 'Money added to wallet successfully',
      data: {
        balance
      }
    });
  } catch (error) {
    console.error('Verify wallet topup error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to add money to wallet. Please try again.'
    });
  }
};

/**
 * Get unified wallet transaction history / Passbook
 */
const getWalletTransactions = async (req, res) => {
  try {
    const userId = req.user.id;
    const { page = 1, limit = 10 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    let wallet = await Wallet.findOne({ userId, userModel: 'User' });
    if (!wallet) {
      wallet = await Wallet.findOne({ userId });
    }
    const walletId = wallet ? wallet._id : null;

    // Fetch from WalletTransaction and Transaction (exclude vendor-scoped or cash collection transactions)
    const [walletTxns, generalTxns] = await Promise.all([
      // A declined attempt (e.g. wallet too low) leaves a 'failed' row as an idempotency guard; it moved no money, so it is not history
      walletId ? WalletTransaction.find({ walletId, status: { $ne: 'failed' } }).sort({ createdAt: -1 }).limit(500).lean() : [],
      Transaction.find({
        userId,
        $or: [{ vendorId: null }, { vendorId: { $exists: false } }],
        type: { $ne: 'cash_collected' }
      }).sort({ createdAt: -1 }).limit(500).lean()
    ]);

    // Pair each wallet row with its passbook row. Keyed writes (ledgerService) store the SAME key on both
    // (WalletTransaction.idempotencyKey = Transaction.metadata.idempotencyKey), so that is the exact match.
    // Several rows can share one referenceId (e.g. a removed-worker refund and the final reserve refund of
    // one booking), so the referenceId is only a fallback, and each passbook row is used once.
    const gtByKey = new Map();
    const gtByRef = new Map();
    generalTxns.forEach(gt => {
      const key = gt.metadata && gt.metadata.idempotencyKey;
      if (key) gtByKey.set(String(key), gt);
      const ref = String(gt.referenceId || (gt.bookingId ? gt.bookingId.toString() : null) || gt._id.toString());
      if (!gtByRef.has(ref)) gtByRef.set(ref, []);
      gtByRef.get(ref).push(gt);
    });
    const walletKeys = new Set(walletTxns.map(wt => wt.idempotencyKey).filter(Boolean).map(String));
    const usedGt = new Set();
    const findPassbook = (wt, ref) => {
      if (wt.idempotencyKey) {
        const exact = gtByKey.get(String(wt.idempotencyKey));
        if (exact && !usedGt.has(String(exact._id))) return exact;
        // some flows key the wallet row and the passbook row differently but end the wallet key with the
        // passbook's referenceId (wallet_pay_<paymentId> ↔ referenceId <paymentId>)
        const parts = String(wt.idempotencyKey).split('_');
        for (let i = 1; i < parts.length; i++) {
          const hit = (gtByRef.get(parts.slice(i).join('_')) || []).find(gt => !usedGt.has(String(gt._id)));
          if (hit) return hit;
        }
      }
      const refs = [ref, wt.referenceId && String(wt.referenceId)].filter(Boolean);
      // a passbook row whose key belongs to another wallet row is that row's, never this one's
      const candidates = [...new Set(refs.flatMap(r => gtByRef.get(String(r)) || []))]
        .filter(gt => !usedGt.has(String(gt._id)))
        .filter(gt => !(gt.metadata && gt.metadata.idempotencyKey && walletKeys.has(String(gt.metadata.idempotencyKey))));
      if (candidates.length === 1) return candidates[0];
      // still ambiguous: only take one with the same amount, else fall back to the wallet row itself
      return candidates.find(gt => Math.abs(Number(gt.amount) - Number(wt.amount)) < 0.005) || null;
    };

    // Merge and deduplicate by referenceId / idempotencyKey
    const seenRefs = new Set();
    const merged = [];

    walletTxns.forEach(wt => {
      const ref = wt.referenceId || wt.gatewayTransactionId || wt.idempotencyKey || wt._id.toString();
      seenRefs.add(ref);
      if (wt.referenceId) seenRefs.add(wt.referenceId.toString());

      const matchingGt = findPassbook(wt, ref);
      if (matchingGt) usedGt.add(String(matchingGt._id));

      // Resolve authoritative amount in INR
      let finalAmount = wt.amount;
      if (matchingGt && typeof matchingGt.amount === 'number' && matchingGt.amount > 0) {
        finalAmount = matchingGt.amount;
      } else if (wt.reason === 'payout' && wt.amount >= 1000) {
        // Fallback protection against legacy amounts stored in paise
        finalAmount = wt.amount / 100;
      }

      // Resolve user-friendly type
      // Payments are payments, never a bare "debit" (the page files those under Penalties): covers a payment
      // still in flight and a lease payment whose passbook entry is missing
      const isInFlight = wt.type === 'debit' && (wt.status === 'pending' || wt.reason === 'lease_payment');
      const finalType = (wt.reason === 'payout' || matchingGt?.type === 'withdrawal')
        ? 'withdrawal'
        : (matchingGt?.type || (isInFlight ? 'payment' : wt.type) || 'credit');

      // Resolve clear description
      const finalDesc = matchingGt?.description || wt.description || (
        wt.reason === 'payout' ? 'Bank Payout / Withdrawal' :
        wt.reason === 'refund' ? 'Booking Unused Reserve Refund' :
        wt.reason === 'topup' ? 'Wallet Top-up' :
        wt.reason === 'referral_reward' ? 'Referral Reward' :
        wt.reason === 'referral_reversal' ? 'Referral Reward Reversal' :
        wt.reason === 'lease_payment' ? 'Land lease rent payment' :
        wt.reason === 'lease_receipt' ? 'Land lease rent received' :
        wt.reason === 'admin_adjustment' ? (wt.type === 'credit' ? 'Amount added by Agroyilt support' : 'Amount adjusted by Agroyilt support') :
        wt.reason === 'admin_incentive' ? 'Incentive from Agroyilt' :
        (wt.reason || 'Wallet Credit')
      );

      merged.push({
        id: wt._id,
        type: finalType,
        amount: finalAmount,
        description: finalDesc,
        date: wt.createdAt,
        status: matchingGt?.status || wt.status || 'completed',
        balanceAfter: wt.balanceAfter,
        referenceId: wt.referenceId
      });
    });

    generalTxns.forEach(gt => {
      const ref = gt.referenceId || (gt.bookingId ? gt.bookingId.toString() : null) || gt._id.toString();
      // a passbook row already shown through its wallet row must not be listed a second time
      if (!usedGt.has(gt._id.toString()) && !seenRefs.has(ref) && !seenRefs.has(gt._id.toString())) {
        seenRefs.add(ref);
        merged.push({
          id: gt._id,
          type: gt.type || 'credit',
          amount: gt.amount,
          description: gt.description || 'Wallet Transaction',
          date: gt.createdAt,
          status: gt.status || 'completed',
          balanceAfter: gt.balanceAfter,
          referenceId: gt.referenceId
        });
      }
    });

    // Sort descending by date
    merged.sort((a, b) => new Date(b.date) - new Date(a.date));

    // Calculate full ledger metrics
    // Only settled money counts: a payment still processing has not moved anything yet
    const settled = merged.filter(t => String(t.status || '').toLowerCase() !== 'pending');
    const totalSpent = settled
      .filter(t => ['payment', 'booking_payment', 'withdrawal', 'platform_fee', 'convenience_fee', 'gst', 'worker_payment'].includes(t.type))
      .reduce((sum, t) => sum + (t.amount || 0), 0) -
      settled
      .filter(t => ['refund', 'cashback'].includes(t.type))
      .reduce((sum, t) => sum + (t.amount || 0), 0);

    const totalPenalty = settled
      .filter(t => ['penalty', 'fine', 'cancellation_fee', 'debit'].includes(t.type))
      .reduce((sum, t) => sum + (t.amount || 0), 0);

    const total = merged.length;
    const paginated = merged.slice(skip, skip + parseInt(limit));

    return res.status(200).json({
      success: true,
      data: paginated,
      summary: {
        totalSpent: Math.max(0, totalSpent),
        totalPenalty: Math.max(0, totalPenalty),
        totalCount: total
      },
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get wallet transactions error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch transaction history. Please try again.'
    });
  }
};

module.exports = {
  getWalletBalance,
  addMoneyToWallet,
  verifyWalletTopup,
  getWalletTransactions
};
