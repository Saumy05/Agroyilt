const Booking = require('../../models/Booking');
const VendorBill = require('../../models/VendorBill');
const Settlement = require('../../models/Settlement');
const Vendor = require('../../models/Vendor');
const VendorEquipment = require('../../models/VendorEquipment');
const User = require('../../models/User');
const Settings = require('../../models/Settings');
const PlatformEarning = require('../../models/PlatformEarning');
const RegistrationFeePayment = require('../../models/RegistrationFeePayment');
const Withdrawal = require('../../models/Withdrawal');
const { BOOKING_STATUS, PAYMENT_STATUS } = require('../../utils/constants');
const { getPlatformEarning, getVendorEarning } = require('../../utils/vendorPayout');

/**
 * Get Financial Dashboard Overview
 * Quick stats for the top cards
 */
const getFinanceOverview = async (req, res) => {
  try {
    const { startDate, endDate } = req.query;

    const bookingDateFilter = {};
    const regFeeDateFilter = {};
    if (startDate && endDate) {
      const start = new Date(startDate);
      start.setHours(0, 0, 0, 0);
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      bookingDateFilter.createdAt = { $gte: start, $lte: end };
      regFeeDateFilter.paidAt = { $gte: start, $lte: end };
    }

    // 1. Fetch live metrics directly from Primary Source of Truth Models
    const [completedBookings, paidRegFees, settlements, withdrawals, vendors] = await Promise.all([
      Booking.find({
        ...bookingDateFilter,
        status: { $in: ['completed', 'COMPLETED'] }
      }).lean(),
      RegistrationFeePayment.find({
        ...regFeeDateFilter,
        status: 'PAID'
      }).lean(),
      Settlement.find({}).lean(),
      Withdrawal.find({}).lean(),
      Vendor.find({}, 'wallet').lean()
    ]);

    let totalBookingGMV = 0;
    let totalPlatformCommission = 0;
    let totalVendorEarnings = 0;
    let totalGST = 0;
    let totalTDS = 0;

    // Money split comes from each booking's bill (the single source of truth); a booking with no bill falls back to the
    // current Vendor Commission, exactly like the dashboard. GST is collected for the government, not platform revenue.
    const bills = await VendorBill.find({ bookingId: { $in: completedBookings.map((b) => b._id) } }).lean();
    const billByBooking = new Map(bills.map((bl) => [String(bl.bookingId), bl]));
    const settings = await Settings.findOne({ type: 'global' }).lean();

    completedBookings.forEach(b => {
      const amount = Number(b.finalAmount || b.totalAmount || 0);
      totalBookingGMV += amount;
      const bill = billByBooking.get(String(b._id));
      if (bill || b.vendorId) {
        totalPlatformCommission += getPlatformEarning(bill, b, settings);
        totalVendorEarnings += getVendorEarning(bill, b, settings);
        totalGST += Number(bill?.totalGST) || 0;
      } else {
        // independent-worker booking: no vendor bill
        totalPlatformCommission += Number(b.commissionAmount || b.platformFee || 0);
        totalVendorEarnings += Number(b.vendorEarnings || (amount - (b.platformFee || 0)));
      }
    });
    totalPlatformCommission = Math.round(totalPlatformCommission * 100) / 100;
    totalVendorEarnings = Math.round(totalVendorEarnings * 100) / 100;
    totalGST = Math.round(totalGST * 100) / 100;

    // Discounts on completed bookings, by who paid for them (never both on one booking — no stacking):
    //  platform: coupons (couponCode) and plan benefits — the platform's promo cost; vendor: vendors' own offers
    const r2 = (n) => Math.round(n * 100) / 100;
    const discounts = { platformCoupons: { amount: 0, count: 0 }, platformPlans: { amount: 0, count: 0 }, vendorOffers: { amount: 0, count: 0 } };
    completedBookings.forEach(b => {
      const d = Number(b.discount) || 0;
      if (!(d > 0)) return;
      const bucket = b.discountFundedBy === 'vendor' ? discounts.vendorOffers : (b.couponCode ? discounts.platformCoupons : discounts.platformPlans);
      bucket.amount += d; bucket.count += 1;
    });
    Object.values(discounts).forEach(x => { x.amount = r2(x.amount); });
    discounts.platformTotal = r2(discounts.platformCoupons.amount + discounts.platformPlans.amount);
    discounts.vendorTotal = discounts.vendorOffers.amount;

    const totalRegFeeRevenue = paidRegFees.reduce((sum, r) => sum + (r.amount || 0), 0);
    const regFeeGST = paidRegFees.reduce((sum, r) => sum + (r.gstAmount || 0), 0);
    totalGST += regFeeGST;

    // Net position per vendor: earnings (the platform owes them) minus dues (cash they hold for the platform)
    let vendorNegativeBalances = 0;
    let vendorPositiveBalances = 0;
    vendors.forEach(v => {
      const bal = (Number(v.wallet?.earnings) || 0) - (Number(v.wallet?.dues) || 0);
      if (bal < 0) vendorNegativeBalances += Math.abs(bal);
      else if (bal > 0) vendorPositiveBalances += bal;
    });

    const completedSettlements = settlements.filter(s => s.status === 'COMPLETED' || s.status === 'completed');
    const pendingSettlementsDocs = settlements.filter(s => s.status === 'PENDING' || s.status === 'pending');
    const totalSettlementReceived = completedSettlements.reduce((sum, s) => sum + (s.amount || 0), 0);
    const totalPendingSettlement = vendorNegativeBalances + pendingSettlementsDocs.reduce((sum, s) => sum + (s.amount || 0), 0);

    const completedWithdrawals = withdrawals.filter(w => w.status === 'COMPLETED' || w.status === 'completed');
    const pendingWithdrawals = withdrawals.filter(w => w.status === 'PENDING' || w.status === 'pending');
    const totalAmountPaidToVendors = completedWithdrawals.reduce((sum, w) => sum + (w.amount || 0), 0);
    const totalPendingPayout = vendorPositiveBalances + pendingWithdrawals.reduce((sum, w) => sum + (w.amount || 0), 0);

    const revenueStats = {
      totalTransactionValue: totalBookingGMV + totalRegFeeRevenue,
      totalPlatformRevenue: totalPlatformCommission + totalRegFeeRevenue,
      totalVendorEarnings,
      totalTaxCollected: totalGST,
      totalTDSCollected: totalTDS,
      count: completedBookings.length + paidRegFees.length,
      totalSettlementReceived,
      totalPendingSettlement,
      totalAmountPaidToVendors,
      totalPendingPayout
    };

    // 2. Pending Settlements
    const pendingSettlements = await Settlement.aggregate([
      {
        $match: {
          status: { $in: ['pending', 'PENDING'] }
        }
      },
      {
        $group: {
          _id: null,
          totalPendingAmount: { $sum: '$amount' },
          count: { $sum: 1 }
        }
      }
    ]);

    // 3. Payment Method Breakdown (Keep this based on Booking model)
    const paymentMethods = await Booking.aggregate([
      {
        $match: {
          status: BOOKING_STATUS.COMPLETED
        }
      },
      {
        $group: {
          _id: '$paymentMethod',
          count: { $sum: 1 },
          amount: { $sum: '$finalAmount' }
        }
      }
    ]);

    // 4. Daily Revenue Trend (last 30 days) computed directly from source records
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const [recentFees, recentBookings] = await Promise.all([
      RegistrationFeePayment.find({
        status: 'PAID',
        paidAt: { $gte: thirtyDaysAgo }
      }).select('paidAt amount').lean(),
      Booking.find({
        status: { $in: ['completed', 'COMPLETED'] },
        createdAt: { $gte: thirtyDaysAgo }
      }).select('createdAt finalAmount platformFee commissionAmount vendorId').lean()
    ]);

    const dayMap = {};
    recentFees.forEach(f => {
      const dStr = (f.paidAt || f.createdAt).toISOString().split('T')[0];
      if (!dayMap[dStr]) dayMap[dStr] = { revenue: 0, commission: 0 };
      dayMap[dStr].revenue += (f.amount || 0);
      dayMap[dStr].commission += (f.amount || 0);
    });

    const recentBills = await VendorBill.find({ bookingId: { $in: recentBookings.map((b) => b._id) } }).lean();
    const recentBillByBooking = new Map(recentBills.map((bl) => [String(bl.bookingId), bl]));

    recentBookings.forEach(b => {
      const dStr = b.createdAt.toISOString().split('T')[0];
      if (!dayMap[dStr]) dayMap[dStr] = { revenue: 0, commission: 0 };
      dayMap[dStr].revenue += (b.finalAmount || 0);
      const bill = recentBillByBooking.get(String(b._id));
      dayMap[dStr].commission += (bill || b.vendorId)
        ? getPlatformEarning(bill, b, settings)
        : (b.commissionAmount || b.platformFee || 0);
    });

    const formattedDaily = Object.keys(dayMap).sort().map(d => ({
      _id: d,
      revenue: dayMap[d].revenue,
      commission: dayMap[d].commission
    }));

    res.status(200).json({
      success: true,
      data: {
        revenue: revenueStats,
        discounts,
        pendingSettlements: pendingSettlements[0] || { totalPendingAmount: 0, count: 0 },
        paymentMethods,
        dailyRevenue: formattedDaily
      }
    });

  } catch (error) {
    console.error('Finance overview error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch finance overview' });
  }
};

/**
 * Get Payment Transactions (Main Report)
 * Detailed transaction log
 */
const getPaymentTransactions = async (req, res) => {
  try {
    const { startDate, endDate, paymentMethod, status, page = 1, limit = 50, format = 'json' } = req.query;

    const query = {};

    if (startDate && endDate) {
      query.createdAt = {
        $gte: new Date(startDate),
        $lte: new Date(new Date(endDate).setHours(23, 59, 59, 999))
      };
    }

    if (paymentMethod) query.paymentMethod = paymentMethod;
    if (status) query.status = status;

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const bookings = await Booking.find(query)
      .populate('userId', 'name phone')
      .populate('vendorId', 'businessName phone')
      .populate('serviceId', 'title')
      .populate('equipmentId', 'name')
      .select('bookingNumber finalAmount paymentMethod paymentStatus status createdAt completedAt razorpayPaymentId vendorBillId userId vendorId serviceId equipmentId serviceName serviceCategory bookedItems')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean();

    const total = await Booking.countDocuments(query);
    const settings = await Settings.findOne({ type: 'global' }).lean();

    // Fetch VendorBills for these bookings
    const bookingIds = bookings.map(b => b._id);
    const bills = await VendorBill.find({ bookingId: { $in: bookingIds } }).lean();
    const billMap = {};
    bills.forEach(b => { billMap[b.bookingId.toString()] = b; });

    const reportData = bookings.map(b => {
      const bill = billMap[b._id.toString()];
      const equipmentName = b.equipmentId?.name || b.serviceName || b.serviceId?.title || b.bookedItems?.[0]?.card?.title || b.bookedItems?.[0]?.serviceName || b.serviceCategory || 'N/A';
      return {
        date: b.createdAt,
        bookingNumber: b.bookingNumber,
        service: equipmentName,
        equipment: equipmentName,
        equipmentName: equipmentName,
        customer: b.userId?.name || 'Guest',
        vendor: b.vendorId?.businessName || 'Unassigned',
        amount: bill?.grandTotal || b.finalAmount || 0,
        platformFee: getPlatformEarning(bill, b, settings),
        vendorEarnings: getVendorEarning(bill, b, settings),
        tax: bill?.totalGST || 0,
        paymentMethod: b.paymentMethod || 'N/A',
        paymentStatus: b.paymentStatus || 'N/A',
        bookingStatus: b.status,
        transactionId: b.razorpayPaymentId || '-'
      };
    });

    // Calculate totals matching exactly what is mapped above
    const totalsResult = reportData.reduce((acc, row) => {
      acc.totalAmount += row.amount;
      acc.totalCommission += row.platformFee;
      acc.totalVendorEarnings += row.vendorEarnings;
      acc.totalTax += row.tax;
      return acc;
    }, { totalAmount: 0, totalCommission: 0, totalVendorEarnings: 0, totalTax: 0 });

    if (format === 'csv') {
      return sendCSV(res, reportData, 'payment_transactions');
    }

    res.status(200).json({
      success: true,
      data: reportData,
      totals: totalsResult,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });

  } catch (error) {
    console.error('Payment transactions error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch payment transactions' });
  }
};

/**
 * Get GSTR-1 Style Report (Sales)
 * Uses global GST Settings (Common GST)
 */
const getGSTRReport = async (req, res) => {
  try {
    const { startDate, endDate, format = 'json' } = req.query;

    // Fetch global GST setting
    const settings = await Settings.findOne({ type: 'global' });
    const gstRate = settings?.serviceGstPercentage || 18; // Default 18% if not set

    // CGST/SGST split logic implies 50-50 split of the total GST rate
    const halfRate = gstRate / 2;

    const query = {
      status: BOOKING_STATUS.COMPLETED
    };

    if (startDate && endDate) {
      query.completedAt = {
        $gte: new Date(startDate),
        $lte: new Date(new Date(endDate).setHours(23, 59, 59, 999))
      };
    }

    // Fetch bills alongside bookings for GST data
    const bookings = await Booking.find(query)
      .populate('userId', 'name phone')
      .select('bookingNumber finalAmount completedAt paymentMethod address vendorBillId')
      .sort({ completedAt: -1 })
      .lean();

    // Get VendorBills for these bookings
    const billBookingIds = bookings.map(b => b._id);
    const gstBills = await VendorBill.find({ bookingId: { $in: billBookingIds } }).lean();
    const gstBillMap = {};
    gstBills.forEach(b => { gstBillMap[b.bookingId.toString()] = b; });

    // Map to GSTR format
    const reportData = bookings.map(b => {
      const bill = gstBillMap[b._id.toString()];

      // Use VendorBill GST data if available, otherwise fallback
      let taxAmount = bill?.totalGST || 0;
      // GST is charged on the price after the discount (totalServiceBase is the full price before it)
      let taxableValue = Math.max(0, (bill?.totalServiceBase || 0) - (Number(bill?.discount) || 0)) + (bill?.totalPartsBase || 0);

      // Fallback if no bill exists
      if (!bill && b.finalAmount > 0) {
        // the platform fee inside the total carries no GST
        const taxableTotal = b.finalAmount - (Number(b.platformFee) || 0);
        taxableValue = taxableTotal / (1 + (gstRate / 100));
        taxAmount = taxableTotal - taxableValue;
      }

      return {
        invoiceDate: b.completedAt ? new Date(b.completedAt).toISOString().split('T')[0] : '',
        invoiceNumber: b.bookingNumber,
        customerName: b.userId?.name || 'Guest',
        placeOfSupply: b.address?.state || 'Madhya Pradesh',
        hsnSac: '9988',
        taxableValue: parseFloat(taxableValue.toFixed(2)),
        gstRate: `${gstRate}%`,
        cgst: parseFloat((taxAmount / 2).toFixed(2)),
        sgst: parseFloat((taxAmount / 2).toFixed(2)),
        igst: 0,
        totalTax: parseFloat(taxAmount.toFixed(2)),
        invoiceValue: bill?.grandTotal || b.finalAmount,
        paymentMode: b.paymentMethod
      };
    });

    // Summary totals
    const summary = reportData.reduce((acc, row) => {
      acc.totalTaxableValue += row.taxableValue;
      acc.totalCGST += row.cgst;
      acc.totalSGST += row.sgst;
      acc.totalIGST += row.igst;
      acc.totalTax += row.totalTax;
      acc.totalInvoiceValue += row.invoiceValue;
      return acc;
    }, { totalTaxableValue: 0, totalCGST: 0, totalSGST: 0, totalIGST: 0, totalTax: 0, totalInvoiceValue: 0 });

    if (format === 'csv') {
      return sendCSV(res, reportData, 'gstr1_sales_report');
    }

    res.status(200).json({
      success: true,
      data: reportData,
      summary
    });

  } catch (error) {
    console.error('GSTR report error:', error);
    res.status(500).json({ success: false, message: 'Failed to generate GSTR report' });
  }
};

/**
 * Get TDS Report
 * Uses global TDS Settings from Admin
 */
const getTDSReport = async (req, res) => {
  try {
    const { startDate, endDate, format = 'json' } = req.query;

    // Fetch TDS setting
    const settings = await Settings.findOne({ type: 'global' });
    const tdsRate = settings?.tdsPercentage || 1; // Default 1% if not set

    const query = {
      status: BOOKING_STATUS.COMPLETED,
      vendorId: { $ne: null }
    };

    if (startDate && endDate) {
      query.completedAt = {
        $gte: new Date(startDate),
        $lte: new Date(new Date(endDate).setHours(23, 59, 59, 999))
      };
    }

    // Group by Vendor for the period
    const vendorStats = await Booking.aggregate([
      { $match: query },
      {
        $group: {
          _id: '$vendorId',
          grossSales: { $sum: '$finalAmount' },
          bookingCount: { $sum: 1 }
        }
      },
      {
        $lookup: {
          from: 'vendors',
          localField: '_id',
          foreignField: '_id',
          as: 'vendor'
        }
      },
      { $unwind: '$vendor' },
      {
        $project: {
          vendorName: '$vendor.businessName',
          vendorPhone: '$vendor.phone',
          panNumber: { $ifNull: ['$vendor.panNumber', 'Not Provided'] },
          grossSales: 1,
          tdsRate: { $literal: tdsRate },
          tdsAmount: { $multiply: ['$grossSales', (tdsRate / 100)] }, // Use Admin Setting Rate
          bookingCount: 1
        }
      },
      { $sort: { grossSales: -1 } }
    ]);

    // Summary
    const summary = vendorStats.reduce((acc, row) => {
      acc.totalGrossSales += row.grossSales;
      acc.totalTDS += row.tdsAmount;
      acc.vendorCount++;
      return acc;
    }, { totalGrossSales: 0, totalTDS: 0, vendorCount: 0 });

    if (format === 'csv') {
      return sendCSV(res, vendorStats, 'tds_report_admin');
    }

    res.status(200).json({
      success: true,
      data: vendorStats,
      summary
    });

  } catch (error) {
    console.error('TDS report error:', error);
    res.status(500).json({ success: false, message: 'Failed to generate TDS report' });
  }
};

/**
 * Get Cash Collected Report (formerly COD Reconciliation)
 * Track Cash Collected by Vendor vs Commission Owed
 */
const getCODReport = async (req, res) => {
  try {
    const { startDate, endDate, format = 'json' } = req.query;

    const dateFilter = {};
    if (startDate && endDate) {
      dateFilter.status = BOOKING_STATUS.COMPLETED; // Ensure completed
      // We can use completedAt or cashCollectedAt
      dateFilter.completedAt = {
        $gte: new Date(startDate),
        $lte: new Date(new Date(endDate).setHours(23, 59, 59, 999))
      };
    }

    // Get all vendors (even if blocked/unapproved, as they might owe money)
    const vendors = await Vendor.find({})
      .select('businessName phone wallet')
      .lean();

    // For each vendor, calculate their cash-related bookings
    const reportData = await Promise.all(vendors.map(async (v) => {
      // Build match query
      const matchQuery = {
        vendorId: v._id,
        $or: [
          { cashCollected: true },
          { paymentMethod: { $in: ['pay_at_home', 'cash', 'COD', 'cod'] } }
        ],
        status: BOOKING_STATUS.COMPLETED
      };

      // Add date filter if present
      if (startDate && endDate) {
        matchQuery.completedAt = dateFilter.completedAt;
      }

      const cashBookings = await Booking.aggregate([
        { $match: matchQuery },
        {
          $group: {
            _id: null,
            totalCashCollected: { $sum: '$finalAmount' },
            count: { $sum: 1 }
          }
        }
      ]);

      // Get company revenue from VendorBills for these cash bookings
      const vendorBillStats = await VendorBill.aggregate([
        { $match: { vendorId: v._id, status: 'paid' } },
        {
          $group: {
            _id: null,
            platformCommission: { $sum: { $subtract: ['$companyRevenue', { $ifNull: ['$totalGST', 0] }] } }
          }
        }
      ]);

      const cashData = cashBookings[0] || { totalCashCollected: 0, count: 0 };
      const billData = vendorBillStats[0] || { platformCommission: 0 };

      // Outstanding dues = Commission they owe platform (if negative wallet, they owe)
      // net position: earnings the platform owes the vendor minus the cash they hold; negative = they owe the platform
      const walletBalance = Math.round(((Number(v.wallet?.earnings) || 0) - (Number(v.wallet?.dues) || 0)) * 100) / 100;
      const outstandingDues = walletBalance < 0 ? Math.abs(walletBalance) : 0;
      const riskLevel = outstandingDues > 5000 ? 'HIGH' : (outstandingDues > 1000 ? 'MEDIUM' : 'LOW');

      return {
        vendorName: v.businessName || 'Unknown',
        phone: v.phone,
        totalCashCollected: cashData.totalCashCollected,
        platformCommissionDue: billData.platformCommission,
        cashBookingCount: cashData.count,
        walletBalance, // Current live wallet status (earnings - dues)
        outstandingDues,
        riskLevel
      };
    }));

    // Filter to show only vendors with cash dealings or outstanding dues
    const filteredData = reportData.filter(r => r.totalCashCollected > 0 || r.outstandingDues > 0);

    // Sort by outstanding dues (highest first)
    filteredData.sort((a, b) => b.outstandingDues - a.outstandingDues);

    // Summary
    const summary = filteredData.reduce((acc, row) => {
      acc.totalCashCollected += row.totalCashCollected;
      acc.totalOutstandingDues += row.outstandingDues;
      if (row.riskLevel === 'HIGH') acc.highRiskCount++;
      return acc;
    }, { totalCashCollected: 0, totalOutstandingDues: 0, highRiskCount: 0 });

    if (format === 'csv') {
      return sendCSV(res, filteredData, 'cash_collected_report');
    }

    res.status(200).json({
      success: true,
      data: filteredData,
      summary
    });

  } catch (error) {
    console.error('Cash collected report error:', error);
    res.status(500).json({ success: false, message: 'Failed to generate cash report' });
  }
};

/**
 * Get Revenue Breakdown
 */
const getRevenueBreakdown = async (req, res) => {
  try {
    const { startDate, endDate } = req.query;

    const dateFilter = {};
    if (startDate && endDate) {
      dateFilter.completedAt = {
        $gte: new Date(startDate),
        $lte: new Date(new Date(endDate).setHours(23, 59, 59, 999))
      };
    }

    // Revenue by Service Category — use VendorBill with lookup
    const billDateFilter = {};
    if (startDate && endDate) {
      billDateFilter.paidAt = {
        $gte: new Date(startDate),
        $lte: new Date(new Date(endDate).setHours(23, 59, 59, 999))
      };
    }

    const byService = await VendorBill.aggregate([
      {
        $match: {
          ...billDateFilter,
          status: 'paid'
        }
      },
      {
        $lookup: {
          from: 'bookings',
          localField: 'bookingId',
          foreignField: '_id',
          as: 'booking'
        }
      },
      { $unwind: { path: '$booking', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'services',
          localField: 'booking.serviceId',
          foreignField: '_id',
          as: 'service'
        }
      },
      {
        $lookup: {
          from: 'vendorequipments',
          localField: 'booking.equipmentId',
          foreignField: '_id',
          as: 'equipment'
        }
      },
      {
        $project: {
          grandTotal: 1,
          companyRevenue: 1,
          totalGST: 1,
          serviceTitle: {
            $ifNull: [
              { $arrayElemAt: ['$equipment.name', 0] },
              {
                $ifNull: [
                  '$booking.serviceName',
                  {
                    $ifNull: [
                      { $arrayElemAt: ['$service.title', 0] },
                      'Other Equipment'
                    ]
                  }
                ]
              }
            ]
          }
        }
      },
      {
        $group: {
          _id: '$serviceTitle',
          revenue: { $sum: '$grandTotal' },
          commission: { $sum: { $subtract: ['$companyRevenue', { $ifNull: ['$totalGST', 0] }] } },
          count: { $sum: 1 }
        }
      },
      { $sort: { revenue: -1 } }
    ]);

    // Revenue by Payment Method
    const byPaymentMethod = await VendorBill.aggregate([
      {
        $match: {
          ...billDateFilter,
          status: 'paid'
        }
      },
      {
        $lookup: {
          from: 'bookings',
          localField: 'bookingId',
          foreignField: '_id',
          as: 'booking'
        }
      },
      { $unwind: { path: '$booking', preserveNullAndEmptyArrays: true } },
      {
        $group: {
          _id: '$booking.paymentMethod',
          revenue: { $sum: '$grandTotal' },
          commission: { $sum: { $subtract: ['$companyRevenue', { $ifNull: ['$totalGST', 0] }] } },
          count: { $sum: 1 }
        }
      }
    ]);

    // Revenue by City/State
    const byLocation = await VendorBill.aggregate([
      {
        $match: {
          ...billDateFilter,
          status: 'paid'
        }
      },
      {
        $lookup: {
          from: 'bookings',
          localField: 'bookingId',
          foreignField: '_id',
          as: 'booking'
        }
      },
      { $unwind: { path: '$booking', preserveNullAndEmptyArrays: true } },
      {
        $group: {
          _id: '$booking.address.city',
          revenue: { $sum: '$grandTotal' },
          commission: { $sum: { $subtract: ['$companyRevenue', { $ifNull: ['$totalGST', 0] }] } },
          count: { $sum: 1 }
        }
      },
      { $sort: { revenue: -1 } },
      { $limit: 10 }
    ]);

    res.status(200).json({
      success: true,
      data: {
        byService,
        byPaymentMethod,
        byLocation
      }
    });

  } catch (error) {
    console.error('Revenue breakdown error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch revenue breakdown' });
  }
};

/**
 * Helper to send CSV
 */
const sendCSV = (res, data, filename) => {
  if (!data || data.length === 0) {
    res.header('Content-Type', 'text/csv');
    res.header('Content-Disposition', `attachment; filename="${filename}_${Date.now()}.csv"`);
    return res.send('No data available');
  }

  const headers = Object.keys(data[0]);
  const csvRows = [];

  // Header row
  csvRows.push(headers.join(','));

  // Data rows
  data.forEach(row => {
    const values = headers.map(header => {
      const val = row[header] !== undefined ? row[header] : '';
      return `"${String(val).replace(/"/g, '""')}"`;
    });
    csvRows.push(values.join(','));
  });

  const csvString = csvRows.join('\n');

  res.header('Content-Type', 'text/csv');
  res.header('Content-Disposition', `attachment; filename="${filename}_${Date.now()}.csv"`);
  res.send(csvString);
};

module.exports = {
  getFinanceOverview,
  getPaymentTransactions,
  getGSTRReport,
  getTDSReport,
  getCODReport,
  getRevenueBreakdown
};
