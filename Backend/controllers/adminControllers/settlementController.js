const { auditAdmin } = require('../../utils/adminAudit');
const Vendor = require('../../models/Vendor');
const Transaction = require('../../models/Transaction');
const Settlement = require('../../models/Settlement');
const Withdrawal = require('../../models/Withdrawal');
const mongoose = require('mongoose');
const { recordSettlement, recordWithdrawal } = require('../../services/earningTrackerService');
const withdrawalService = require('../../services/withdrawalService');
const { notifySafe } = require('../../services/adminActionNotifier');

/**
 * Get all vendors with their wallet balances
 */
const getVendorBalances = async (req, res) => {
  try {
    const { page = 1, limit = 20, search, filterDue } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    let matchQuery = { approvalStatus: 'approved' };
    if (search) {
      matchQuery.$or = [
        { name: { $regex: search, $options: 'i' } },
        { businessName: { $regex: search, $options: 'i' } },
        { phone: { $regex: search, $options: 'i' } }
      ];
    }

    // If filtering by vendors who owe money
    if (filterDue === 'true') {
      matchQuery['wallet.dues'] = { $gt: 0 };
    }

    const vendors = await Vendor.find(matchQuery)
      .select('name businessName phone email wallet profilePhoto')
      .sort({ 'wallet.dues': -1 }) // Highest dues first
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Vendor.countDocuments(matchQuery);

    // Calculate total amount due to admin
    const totalDueResult = await Vendor.aggregate([
      { $match: { 'wallet.dues': { $gt: 0 } } },
      { $group: { _id: null, total: { $sum: '$wallet.dues' } } }
    ]);

    const totalDueToAdmin = Math.abs(totalDueResult[0]?.total || 0);

    // Format vendor data
    const vendorData = vendors.map(v => ({
      _id: v._id,
      name: v.name,
      businessName: v.businessName,
      phone: v.phone,
      email: v.email,
      profilePhoto: v.profilePhoto,
      dues: v.wallet?.dues || 0,
      earnings: v.wallet?.earnings || 0,
      amountDue: v.wallet?.dues || 0,
      balance: (v.wallet?.earnings || 0) - (v.wallet?.dues || 0), // Net for reference
      totalCashCollected: v.wallet?.totalCashCollected || 0,
      cashLimit: v.wallet?.cashLimit || 10000,
      isBlocked: v.wallet?.isBlocked || false
    }));

    res.status(200).json({
      success: true,
      data: vendorData,
      summary: {
        totalDueToAdmin,
        vendorsWithDue: await Vendor.countDocuments({ 'wallet.dues': { $gt: 0 } })
      },
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get vendor balances error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch vendor balances'
    });
  }
};

/**
 * Get specific vendor's ledger/transactions
 */
const getVendorLedger = async (req, res) => {
  try {
    const { vendorId } = req.params;
    const { page = 1, limit = 50, type } = req.query;

    const vendor = await Vendor.findById(vendorId)
      .select('name businessName phone wallet');

    if (!vendor) {
      return res.status(404).json({
        success: false,
        message: 'Vendor not found'
      });
    }

    const query = { vendorId: new mongoose.Types.ObjectId(vendorId) };
    if (type) query.type = type;

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const transactions = await Transaction.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .populate('bookingId', 'bookingNumber serviceName');

    const total = await Transaction.countDocuments(query);

    res.status(200).json({
      success: true,
      vendor: {
        _id: vendor._id,
        name: vendor.name,
        businessName: vendor.businessName,
        phone: vendor.phone,
        phone: vendor.phone,
        dues: vendor.wallet?.dues || 0,
        earnings: vendor.wallet?.earnings || 0,
        amountDue: vendor.wallet?.dues || 0
      },
      data: transactions,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get vendor ledger error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch vendor ledger'
    });
  }
};

/**
 * Get all pending settlement requests
 */
const getPendingSettlements = async (req, res) => {
  try {
    const { page = 1, limit = 20 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const settlements = await Settlement.find({ status: 'pending' })
      .populate('vendorId', 'name businessName phone profilePhoto wallet.balance')
      .sort({ createdAt: 1 }) // Oldest first
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Settlement.countDocuments({ status: 'pending' });

    // Calculate total pending settlement amount
    const totalPending = await Settlement.aggregate([
      { $match: { status: 'pending' } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);

    res.status(200).json({
      success: true,
      data: settlements,
      summary: {
        totalPendingAmount: totalPending[0]?.total || 0,
        pendingCount: total
      },
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get pending settlements error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch pending settlements'
    });
  }
};

/**
 * Approve settlement request
 */
const approveSettlement = async (req, res) => {
  try {
    const { settlementId } = req.params;
    const { adminNotes } = req.body;
    const adminId = req.user.id;

    const existing = await Settlement.findById(settlementId);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Settlement not found' });
    }
    if (existing.status !== 'pending') {
      return res.status(400).json({ success: false, message: 'Settlement is not in pending status' });
    }
    const vendorBefore = await Vendor.findById(existing.vendorId).select('wallet.isBlocked').lean();
    if (!vendorBefore) {
      return res.status(404).json({ success: false, message: 'Vendor not found' });
    }

    // Claim the request first: only one approval can ever win, so a double click or two admins cannot take the dues down twice
    const settlement = await Settlement.findOneAndUpdate(
      { _id: settlementId, status: 'pending' },
      { $set: { status: 'approved', processedBy: adminId, processedAt: new Date(), adminNotes } },
      { new: true }
    );
    if (!settlement) {
      return res.status(400).json({ success: false, message: 'Settlement is not in pending status' });
    }

    let vendor;
    try {
      // One atomic update: lower dues (never below 0), add to totalSettled, unblock when dues minus earnings is within the limit
      vendor = await Vendor.findOneAndUpdate(
        { _id: settlement.vendorId },
        [
          { $set: { 'wallet.dues': { $round: [{ $max: [0, { $subtract: [{ $ifNull: ['$wallet.dues', 0] }, settlement.amount] }] }, 2] } } },
          { $set: { 'wallet.totalSettled': { $round: [{ $add: [{ $ifNull: ['$wallet.totalSettled', 0] }, settlement.amount] }, 2] } } },
          { $set: {
            _unblock: {
              $and: [
                { $eq: ['$wallet.isBlocked', true] },
                { $lte: [{ $subtract: ['$wallet.dues', { $ifNull: ['$wallet.earnings', 0] }] }, { $ifNull: ['$wallet.cashLimit', 10000] }] }
              ]
            }
          } },
          { $set: {
            'wallet.isBlocked': { $cond: ['$_unblock', false, '$wallet.isBlocked'] },
            'wallet.blockedAt': { $cond: ['$_unblock', null, '$wallet.blockedAt'] },
            'wallet.blockReason': { $cond: ['$_unblock', null, '$wallet.blockReason'] }
          } }
        ],
        { new: true }
      );
      if (!vendor) throw new Error('Vendor not found');
    } catch (err) {
      // give the request back so the admin can retry
      await Settlement.updateOne({ _id: settlement._id, status: 'approved' }, { $set: { status: 'pending' }, $unset: { processedBy: '', processedAt: '' } });
      throw err;
    }

    // _unblock is a scratch field. The dues are already lowered here, so a failed cleanup is only logged (never undoes the approval)
    await Vendor.collection.updateOne({ _id: vendor._id }, { $unset: { _unblock: '' } })
      .catch((e) => console.warn('[Settlement] Could not remove scratch field _unblock:', e.message));

    const unblocked = !!vendorBefore.wallet?.isBlocked && !vendor.wallet.isBlocked;
    await Settlement.updateOne({ _id: settlement._id }, { $set: { balanceAfter: vendor.wallet.dues } });
    settlement.balanceAfter = vendor.wallet.dues;

    await auditAdmin({ req, action: 'APPROVE_SETTLEMENT', targetId: vendor._id, targetModel: 'Vendor', targetName: vendor.name, description: `Approved dues settlement of ₹${settlement.amount} for vendor ${vendor.name}. Dues now ₹${vendor.wallet.dues}${unblocked ? ' (account unblocked)' : ''}`, metadata: { settlementId: String(settlement._id), amount: settlement.amount, duesAfter: vendor.wallet.dues, unblocked, adminNotes: adminNotes || null } });

    await Transaction.create({
      vendorId: vendor._id,
      type: 'settlement',
      amount: settlement.amount,
      status: 'completed',
      paymentMethod: 'system',
      description: `Dues settlement approved by admin: ₹${settlement.amount}`,
      metadata: { settlementId: settlement._id, approvedBy: adminId }
    }).catch((e) => console.error('Settlement transaction log failed:', e.message));

    const { sendDuesPaymentApprovedEmail } = require('../../services/emailService');
    sendDuesPaymentApprovedEmail(vendor, settlement.amount, vendor.wallet.dues).catch(e => console.error(e));

    // Record this settlement in the earning tracker
    recordSettlement(new Date(), settlement.amount);

    await notifySafe({
      vendorId: vendor._id, type: 'settlement_approved', relatedId: settlement._id, relatedType: 'settlement',
      title: 'Settlement approved',
      message: `Your settlement of ₹${settlement.amount} was approved. Dues left: ₹${vendor.wallet.dues}.${unblocked ? ' Your account is active again and you can take bookings.' : ''}`
    });

    res.status(200).json({
      success: true,
      message: 'Settlement approved successfully',
      data: {
        settlement,
        newDues: vendor.wallet.dues
      }
    });
  } catch (error) {
    console.error('Approve settlement error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to approve settlement'
    });
  }
};

/**
 * Reject settlement request
 */
const rejectSettlement = async (req, res) => {
  try {
    const { settlementId } = req.params;
    const { rejectionReason } = req.body;
    const adminId = req.user.id;

    if (!rejectionReason) {
      return res.status(400).json({
        success: false,
        message: 'Rejection reason is required'
      });
    }

    const settlement = await Settlement.findById(settlementId);
    if (!settlement) {
      return res.status(404).json({
        success: false,
        message: 'Settlement not found'
      });
    }

    if (settlement.status !== 'pending') {
      return res.status(400).json({
        success: false,
        message: 'Settlement is not in pending status'
      });
    }

    settlement.status = 'rejected';
    settlement.processedBy = adminId;
    settlement.processedAt = new Date();
    settlement.rejectionReason = rejectionReason;
    await settlement.save();

    await auditAdmin({ req, action: 'REJECT_SETTLEMENT', targetId: settlement.vendorId, targetModel: 'Vendor', description: `Rejected dues settlement of ₹${settlement.amount}. Reason: ${rejectionReason}`, metadata: { settlementId: String(settlement._id), amount: settlement.amount, reason: rejectionReason } });

    await notifySafe({
      vendorId: settlement.vendorId, type: 'settlement_rejected', relatedId: settlement._id, relatedType: 'settlement',
      title: 'Settlement not approved',
      message: `Your settlement of ₹${settlement.amount} was not approved. Reason: ${rejectionReason}`
    });

    res.status(200).json({
      success: true,
      message: 'Settlement rejected',
      data: settlement
    });
  } catch (error) {
    console.error('Reject settlement error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to reject settlement'
    });
  }
};

/**
 * Get settlement history (all statuses)
 */
const getSettlementHistory = async (req, res) => {
  try {
    const { page = 1, limit = 50, status, vendorId } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const query = {};
    if (status) {
      if (status.toLowerCase() === 'approved') {
        query.status = { $in: ['approved', 'completed'] };
      } else {
        query.status = status;
      }
    }
    if (vendorId) query.vendorId = vendorId;

    const settlements = await Settlement.find(query)
      .populate('vendorId', 'name businessName phone')
      .populate('processedBy', 'name')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Settlement.countDocuments(query);

    res.status(200).json({
      success: true,
      data: settlements,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get settlement history error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch settlement history'
    });
  }
};

/**
 * Dashboard summary for admin
 */
const getSettlementDashboard = async (req, res) => {
  try {
    // Total amount due to admin
    // Total amount due to admin
    const totalDueResult = await Vendor.aggregate([
      { $match: { 'wallet.dues': { $gt: 0 } } },
      { $group: { _id: null, total: { $sum: '$wallet.dues' } } }
    ]);
    const totalDueToAdmin = totalDueResult[0]?.total || 0;

    // Pending settlements
    const pendingSettlements = await Settlement.aggregate([
      { $match: { status: 'pending' } },
      { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }
    ]);

    // Today's cash collections
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayCollections = await Transaction.aggregate([
      {
        $match: {
          type: 'cash_collected',
          createdAt: { $gte: today }
        }
      },
      {
        $group: {
          _id: null,
          total: { $sum: '$amount' },
          count: { $sum: 1 }
        }
      }
    ]);

    // This week settlements
    const weekStart = new Date();
    weekStart.setDate(weekStart.getDate() - 7);
    const weekSettlements = await Transaction.aggregate([
      {
        $match: {
          type: 'settlement',
          status: 'completed',
          createdAt: { $gte: weekStart }
        }
      },
      {
        $group: {
          _id: null,
          total: { $sum: '$amount' },
          count: { $sum: 1 }
        }
      }
    ]);

    res.status(200).json({
      success: true,
      data: {
        totalDueToAdmin,
        vendorsWithDue: await Vendor.countDocuments({ 'wallet.dues': { $gt: 0 } }),
        pendingSettlements: {
          amount: pendingSettlements[0]?.total || 0,
          count: pendingSettlements[0]?.count || 0
        },
        todayCashCollected: {
          amount: todayCollections[0]?.total || 0,
          count: todayCollections[0]?.count || 0
        },
        weeklySettlements: {
          amount: weekSettlements[0]?.total || 0,
          count: weekSettlements[0]?.count || 0
        }
      }
    });
  } catch (error) {
    console.error('Get settlement dashboard error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch dashboard data'
    });
  }
};

/**
 * Block Vendor (Manual or auto-triggered)
 */
const blockVendor = async (req, res) => {
  try {
    const { vendorId } = req.params;
    const { reason } = req.body;

    const vendor = await Vendor.findById(vendorId);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    vendor.wallet.isBlocked = true;
    vendor.wallet.blockedAt = new Date();
    vendor.wallet.blockReason = reason || 'Blocked by admin due to pending dues.';
    await vendor.save();

    await notifySafe({
      vendorId: vendor._id, type: 'vendor_blocked', title: 'You cannot take new bookings',
      message: `${String(vendor.wallet.blockReason).replace(/[.\s]+$/, '')}. Clear your dues or contact support to get back to work.`
    });

    await auditAdmin({ req, action: 'BLOCK_VENDOR_CASH', targetId: vendor._id, targetModel: 'Vendor', targetName: vendor.name, description: `Blocked vendor ${vendor.name} from taking bookings. Reason: ${reason || 'none given'}`, metadata: { reason: reason || null } });
    res.status(200).json({ success: true, message: 'Vendor blocked successfully' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Unblock Vendor
 */
const unblockVendor = async (req, res) => {
  try {
    const { vendorId } = req.params;

    const vendor = await Vendor.findById(vendorId);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    vendor.wallet.isBlocked = false;
    vendor.wallet.blockedAt = null;
    vendor.wallet.blockReason = null;
    await vendor.save();

    await notifySafe({ vendorId: vendor._id, type: 'vendor_unblocked', title: 'You can take bookings again', message: 'Your account has been unblocked by the admin. You can accept new bookings now.' });

    await auditAdmin({ req, action: 'UNBLOCK_VENDOR_CASH', targetId: vendor._id, targetModel: 'Vendor', targetName: vendor.name, description: `Unblocked vendor ${vendor.name}` });
    res.status(200).json({ success: true, message: 'Vendor unblocked successfully' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Update Vendor Cash Limit
 */
const updateCashLimit = async (req, res) => {
  try {
    const { vendorId } = req.params;
    const { limit } = req.body;

    if (!limit || limit < 0) {
      return res.status(400).json({ success: false, message: 'Invalid limit' });
    }

    const vendor = await Vendor.findById(vendorId);
    if (!vendor) return res.status(404).json({ success: false, message: 'Vendor not found' });

    vendor.wallet.cashLimit = limit;

    // Auto unblock if new limit covers dues
    let unblockedByLimit = false;
    // only lift a block the cash limit put on; a block an admin placed by hand stays
    const limitBlock = /^Cash limit exceeded/.test(String(vendor.wallet.blockReason || ''));
    if (vendor.wallet.isBlocked && limitBlock && (vendor.wallet.dues || 0) - (vendor.wallet.earnings || 0) <= limit) {
      unblockedByLimit = true;
      vendor.wallet.isBlocked = false;
      vendor.wallet.blockedAt = null;
      vendor.wallet.blockReason = null;
    }

    await vendor.save();

    if (unblockedByLimit) {
      await notifySafe({ vendorId: vendor._id, type: 'vendor_unblocked', title: 'You can take bookings again', message: `Your cash limit was raised to ₹${limit}, which covers your dues. You can accept new bookings now.` });
    }

    await auditAdmin({ req, action: 'UPDATE_VENDOR_CASH_LIMIT', targetId: vendor._id, targetModel: 'Vendor', targetName: vendor.name, description: `Set cash limit of vendor ${vendor.name} to ₹${limit}`, metadata: { limit } });
    res.status(200).json({ success: true, message: 'Cash limit updated successfully', limit });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

module.exports = {
  getVendorBalances,
  getVendorLedger,
  getPendingSettlements,
  approveSettlement,
  rejectSettlement,
  getSettlementHistory,
  getSettlementDashboard,
  blockVendor,
  unblockVendor,
  updateCashLimit,

  // Withdrawal functions (Delegated to centralized withdrawalService)
  getWithdrawalRequests: async (req, res) => {
    try {
      const { page = 1, limit = 20, status, role, search } = req.query;
      const result = await withdrawalService.getAdminWithdrawals({
        page: parseInt(page) || 1,
        limit: parseInt(limit) || 20,
        status,
        role,
        search
      });
      return res.status(200).json(result);
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  approveWithdrawal: async (req, res) => {
    try {
      const { withdrawalId } = req.params;
      const { transactionReference, notes, adminNotes } = req.body;
      const adminId = req.user.id || req.user._id;

      let withdrawal = await Withdrawal.findById(withdrawalId);
      if (!withdrawal) return res.status(404).json({ success: false, message: 'Withdrawal not found' });

      // If pending, accept for payout
      if (withdrawal.status === 'PENDING' || withdrawal.status === 'pending') {
        const acceptRes = await withdrawalService.acceptWithdrawal(withdrawalId, adminId, notes || adminNotes);
        return res.status(200).json({
          success: true,
          message: 'Withdrawal accepted for manual payout processing',
          data: acceptRes.data
        });
      }

      return res.status(200).json({
        success: true,
        message: `Withdrawal status is ${withdrawal.status}`,
        data: withdrawal
      });
    } catch (error) {
      console.error('Approve withdrawal error:', error);
      return res.status(400).json({ success: false, message: error.message });
    }
  },

  rejectWithdrawal: async (req, res) => {
    try {
      const { withdrawalId } = req.params;
      const { reason, rejectionReason } = req.body;
      const adminId = req.user.id || req.user._id;

      const rReason = rejectionReason || reason;
      if (!rReason || !rReason.trim()) {
        return res.status(400).json({ success: false, message: 'Rejection reason is mandatory' });
      }

      const result = await withdrawalService.rejectWithdrawal(withdrawalId, adminId, rReason.trim());
      return res.status(200).json({
        success: true,
        message: 'Withdrawal rejected and reserved balance refunded',
        data: result.data
      });
    } catch (error) {
      console.error('Reject withdrawal error:', error);
      return res.status(400).json({ success: false, message: error.message });
    }
  }
};
