const VendorBill = require('../../models/VendorBill');
const Booking = require('../../models/Booking');
const { generateInvoicePDF } = require('../../utils/invoiceGenerator');

const Settings = require('../../models/Settings');
const { BILL_STATUS } = require('../../utils/constants');
const { getVendorPayoutPercentage, computePlatformFee, getBookingPlatformFeePercentage } = require('../../utils/vendorPayout');
const { isRentalBooking, hasStartedServiceTimer, NON_TIMER_RENTAL_TYPES } = require('../../utils/machineryMode');
const { billableMinutes, resolveTimerRatePerMinute } = require('../../services/bookingSettlementService');

/**
 * Create or Update Vendor Bill
 * ────────────────────────────
 * Revenue Model:
 *   Vendor → 70% of total service BASE (excl GST)
 *   Vendor → 10% of total parts BASE  (excl GST)
 *   GST   → 100% retained by company
 *
 * VendorBill is the SINGLE source of truth for earnings.
 * Booking does NOT store vendorEarnings/adminCommission.
 *
 * POST /api/vendors/bookings/:bookingId/bill
 */
const createOrUpdateBill = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { services, parts, customItems, transportCharges } = req.body;
    const vendorId = req.user.id;

    const booking = await Booking.findById(bookingId).populate('categoryId').populate('equipmentId').populate('serviceId');
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }

    if (booking.vendorId.toString() !== vendorId) {
      return res.status(403).json({ success: false, message: 'Not authorized for this booking' });
    }

    // ── Fetch Settings (frozen snapshot) ──
    const settings = await Settings.findOne({ type: 'global' });
    
    const serviceSplitPct = getVendorPayoutPercentage(settings);
    const partsSplitPct = settings?.partsPayoutPercentage ?? 10;
    
    // Check if equipment/agri service (5% rental GST standard)
    const isAgriService = !!(booking.rental_type || booking.equipmentId || (booking.bookedItems && booking.bookedItems.length > 0));
    const serviceGstPct = isAgriService ? (settings?.rentalGstPercentage ?? 5) : (settings?.serviceGstPercentage ?? 18);
    const partsGstPct = settings?.partsGstPercentage ?? 18;

    // ═══════════════════════════════════════
    // ═══════════════════════════════════════
    // 1. ORIGINAL SERVICE (from booking or live service timer)
    // ═══════════════════════════════════════
    const isPlanBooking = booking.paymentMethod === 'plan_benefit';
    const isRental = isRentalBooking(booking);

    // Check if live agricultural/machinery service timer was actually used
    const hasServiceTimer = Boolean(
      !isRental &&
      !NON_TIMER_RENTAL_TYPES.has(booking.rental_type) &&
      hasStartedServiceTimer(booking)
    );

    let timingBaseAmount = 0;
    if (hasServiceTimer) {
      if (booking.serviceTimer.billingSummary?.subtotal) {
        timingBaseAmount = Number(booking.serviceTimer.billingSummary.subtotal);
      } else {
        const now = new Date();
        let activeSec = booking.serviceTimer.accumulatedActiveSeconds || 0;
        if (booking.serviceTimer.status === 'RUNNING' && booking.serviceTimer.currentSessionStartedAt) {
          activeSec += Math.max(0, Math.floor((now.getTime() - new Date(booking.serviceTimer.currentSessionStartedAt).getTime()) / 1000));
        }
        const activeMins = billableMinutes(activeSec);
        const ratePerMin = Number(booking.serviceTimer.ratePerMinute) > 0
          ? Number(booking.serviceTimer.ratePerMinute)
          : resolveTimerRatePerMinute({ booking });
        const adminBase = Number(booking.serviceTimer.adminBaseCharge) || Number(booking.visitingCharges) || 0;
        timingBaseAmount = Number((adminBase + (activeMins * ratePerMin)).toFixed(2));
      }
    }

    const effectiveOriginalBase = (hasServiceTimer && timingBaseAmount > 0)
      ? timingBaseAmount
      : (booking.basePrice || 0);

    const originalServiceBaseForBill = isPlanBooking ? 0 : effectiveOriginalBase;
    const originalServiceBaseForEarnings = effectiveOriginalBase;
    const originalGST = isPlanBooking 
      ? 0 
      : (booking.tax !== undefined && booking.tax !== null && Number(booking.tax) > 0 && !hasServiceTimer
          ? Number(booking.tax) 
          : parseFloat(((originalServiceBaseForBill * serviceGstPct) / 100).toFixed(2)));
    const visitingCharges = hasServiceTimer ? 0 : (Number(booking.visitingCharges) || 0);

    // ═══════════════════════════════════════
    // 2. VENDOR-ADDED SERVICES
    // ═══════════════════════════════════════
    const processedServices = [];
    let vendorServiceBase = 0;
    let vendorServiceGST = 0;

    if (services && Array.isArray(services)) {
      for (const item of services) {
        const name = item.name;
        const unitBasePrice = Number(item.price) || 0;
        const quantity = Number(item.quantity) || 1;

        const base = unitBasePrice * quantity;
        const gst = parseFloat(((base * serviceGstPct) / 100).toFixed(2));
        const totalInclusive = parseFloat((base + gst).toFixed(2));

        processedServices.push({
          catalogId: item.catalogId,
          name,
          price: unitBasePrice,
          gstPercentage: serviceGstPct,
          quantity,
          gstAmount: gst,
          total: totalInclusive,
          isOriginal: false
        });

        vendorServiceBase += base;
        vendorServiceGST += gst;
      }
    }

    // ═══════════════════════════════════════
    // 3. PARTS
    // ═══════════════════════════════════════
    const processedParts = [];
    let totalPartsBase = 0;
    let partsGST = 0;

    if (parts && Array.isArray(parts)) {
      for (const item of parts) {
        const name = item.name;
        const unitBasePrice = Number(item.price) || 0;
        const quantity = Number(item.quantity) || 1;
        const pGstPct = Number(item.gstPercentage) || partsGstPct;

        const base = unitBasePrice * quantity;
        const gst = parseFloat(((base * pGstPct) / 100).toFixed(2));

        processedParts.push({
          catalogId: item.catalogId,
          name,
          price: unitBasePrice,
          gstPercentage: pGstPct,
          quantity,
          gstAmount: gst,
          total: parseFloat((base + gst).toFixed(2))
        });

        totalPartsBase += base;
        partsGST += gst;
      }
    }

    // ═══════════════════════════════════════
    // 3.5 CUSTOM ITEMS (treated as Parts for revenue logic)
    // ═══════════════════════════════════════
    const processedCustomItems = []; // To store in bill

    if (customItems && Array.isArray(customItems)) {
      for (const item of customItems) {
        const name = item.name || 'Custom Item';
        const unitBasePrice = Number(item.price) || 0;
        const quantity = Number(item.quantity) || 1;
        // Default custom items to parts GST % if not provided (usually from settings)
        const cGstPct = Number(item.gstPercentage) || partsGstPct;

        const base = unitBasePrice * quantity;
        const gst = parseFloat(((base * cGstPct) / 100).toFixed(2));

        processedCustomItems.push({
          name,
          price: unitBasePrice,
          gstPercentage: cGstPct,
          quantity,
          gstAmount: gst,
          total: parseFloat((base + gst).toFixed(2))
        });

        // Add to PARTS totals
        totalPartsBase += base;
        partsGST += gst;
      }
    }

    // ═══════════════════════════════════════
    // 4. AGGREGATION
    // ═══════════════════════════════════════
    const totalServiceBaseForBill = parseFloat((originalServiceBaseForBill + vendorServiceBase).toFixed(2));
    const totalServiceBaseForEarnings = parseFloat((originalServiceBaseForEarnings + vendorServiceBase).toFixed(2));
    totalPartsBase = parseFloat(totalPartsBase.toFixed(2));

    const totalGST = parseFloat((originalGST + vendorServiceGST + partsGST).toFixed(2));
    const finalTransportCharges = Number(transportCharges) || 0;
    const travelCharge = parseFloat((Number(booking.travelCharge) || 0).toFixed(2)); // passed to the vendor in full
    // Platform fee the farmer pays on top (rate frozen at booking time): all company revenue, no GST, no vendor share
    const platformFeePct = isPlanBooking ? 0 : getBookingPlatformFeePercentage(booking);
    const platformFee = computePlatformFee(totalServiceBaseForBill, platformFeePct);
    const grandTotal = parseFloat((totalServiceBaseForBill + totalPartsBase + totalGST + visitingCharges + finalTransportCharges + travelCharge + platformFee).toFixed(2));

    // ═══════════════════════════════════════
    // 5. REVENUE SPLIT (% applied on BASE only)
    // ═══════════════════════════════════════
    const vendorServiceEarning = parseFloat(((totalServiceBaseForEarnings * serviceSplitPct) / 100).toFixed(2));
    const vendorPartsEarning = parseFloat(((totalPartsBase * partsSplitPct) / 100).toFixed(2));
    const vendorTotalEarning = parseFloat((vendorServiceEarning + vendorPartsEarning + travelCharge).toFixed(2));
    const companyRevenue = parseFloat((grandTotal - vendorTotalEarning).toFixed(2));

    // ═══════════════════════════════════════
    // 6. ALL SERVICES (original + vendor-added)
    // ═══════════════════════════════════════
    const serviceLineName = hasServiceTimer && booking.serviceTimer?.billingSummary
      ? `${booking.serviceName || 'Equipment / Field Service'} (${booking.serviceTimer.billingSummary.totalActiveMinutes} Mins Work, ${booking.serviceTimer.billingSummary.totalPausedMinutes || 0} Mins Downtime Free)`
      : (booking.serviceName || 'Original Service');

    const allServices = [
      {
        name: serviceLineName,
        price: originalServiceBaseForBill,
        gstPercentage: (booking.tax && originalServiceBaseForBill > 0 && !hasServiceTimer) ? Math.round((Number(booking.tax) / originalServiceBaseForBill) * 100) : serviceGstPct,
        quantity: 1,
        gstAmount: originalGST,
        total: parseFloat((originalServiceBaseForBill + originalGST).toFixed(2)),
        isOriginal: true
      },
      ...processedServices
    ];

    // ═══════════════════════════════════════
    // 7. SAVE BILL
    // ═══════════════════════════════════════
    let bill = await VendorBill.findOne({ bookingId });

    const billData = {
      vendorId,
      services: allServices,
      parts: processedParts,
      customItems: processedCustomItems,
      originalServiceBase: originalServiceBaseForBill,
      vendorServiceBase: parseFloat(vendorServiceBase.toFixed(2)),
      totalServiceBase: totalServiceBaseForBill,
      totalPartsBase,
      originalGST,
      vendorServiceGST: parseFloat(vendorServiceGST.toFixed(2)),
      partsGST: parseFloat(partsGST.toFixed(2)),
      totalGST,
      visitingCharges,
      transportCharges: finalTransportCharges,
      travelCharge,
      platformFee,
      grandTotal,
      payoutConfig: {
        serviceSplitPercentage: serviceSplitPct,
        partsSplitPercentage: partsSplitPct,
        serviceGstPercentage: serviceGstPct,
        partsGstPercentage: partsGstPct,
        platformFeePercentage: platformFeePct
      },
      vendorServiceEarning,
      vendorPartsEarning,
      vendorTotalEarning,
      companyRevenue,
      status: BILL_STATUS.GENERATED,
      generatedAt: new Date()
    };

    if (bill) {
      Object.assign(bill, billData);
      await bill.save();
    } else {
      bill = await VendorBill.create({ bookingId, ...billData });
    }

    // ═══════════════════════════════════════
    // 8. UPDATE BOOKING (no earnings!)
    // ═══════════════════════════════════════
    booking.finalAmount = grandTotal;
    booking.userPayableAmount = grandTotal;
    booking.vendorBillId = bill._id;
    await booking.save();

    res.status(200).json({
      success: true,
      message: 'Bill generated successfully',
      bill,
      financials: {
        grandTotal,
        vendorTotalEarning,
        companyRevenue,
        breakdown: {
          serviceBase: totalServiceBaseForBill,
          partsBase: totalPartsBase,
          totalGST
        }
      }
    });

  } catch (error) {
    console.error('Create bill error:', error);
    res.status(500).json({ success: false, message: 'Failed to generate bill' });
  }
};

/**
 * Get Bill by Booking ID
 * GET /api/vendors/bookings/:bookingId/bill
 */
const getBillByBookingId = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const bill = await VendorBill.findOne({ bookingId });

    if (!bill) {
      // Return 200 instead of 404 to gracefully tell the frontend that a bill is not yet created
      // This prevents Ugly `404 (Not Found)` network errors in the console from Axios on page load
      return res.status(200).json({ success: true, bill: null, message: 'Bill not found' });
    }

    res.status(200).json({ success: true, bill });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch bill' });
  }
};

/**
 * Download Invoice as PDF
 * GET /api/vendors/bookings/:bookingId/bill/download
 */
const downloadInvoice = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const booking = await Booking.findById(bookingId).populate('userId');

    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }
    // Invoices carry the farmer's name, phone and address: only the booking's vendor may download them
    if (booking.vendorId?.toString() !== req.user.id) {
      return res.status(403).json({ success: false, message: 'Not authorized for this booking' });
    }

    const bill = await VendorBill.findOne({ bookingId });
    if (!bill) {
      return res.status(404).json({ success: false, message: 'Invoice not generated yet' });
    }

    const settings = await Settings.findOne({ type: 'global' }).lean();

    const fileName = `Invoice_${booking.bookingNumber}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=${fileName}`);

    generateInvoicePDF(bill, booking, res, settings || {});
  } catch (error) {
    console.error('Download invoice error:', error);
    res.status(500).json({ success: false, message: 'Failed to generate PDF' });
  }
};

module.exports = {
  createOrUpdateBill,
  getBillByBookingId,
  downloadInvoice
};
