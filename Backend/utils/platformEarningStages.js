const VendorBill = require('../models/VendorBill');
const { getVendorPayoutPercentage } = require('./vendorPayout');

/**
 * Pipeline stages that attach each booking's bill and compute `platformEarning`:
 * bill.companyRevenue − bill.totalGST (GST is collected for the government, not earned).
 * Vendor bookings without a bill are split the way a bill would have been (utils/vendorPayout.splitWithoutBill: travel is the
 * vendor's, the platform fee the platform's, GST out of the rest, commission on the pre-GST price); a booking with no vendor
 * keeps the commission-rate fallback. Mirrors utils/vendorPayout.getPlatformEarning.
 */
const platformEarningStages = (settings) => {
  const payoutPct = getVendorPayoutPercentage(settings);
  const fallbackRate = (100 - payoutPct) / 100;
  const gstPct = settings?.rentalGstPercentage ?? 5;
  // mirrors splitWithoutBill: platform = total - vendor service share - travel - GST
  const vendorBookingEarning = {
    $let: {
      vars: { total: { $ifNull: ['$finalAmount', 0] }, tr0: { $ifNull: ['$travelCharge', 0] }, fee0: { $ifNull: ['$platformFee', 0] }, disc: { $round: [{ $max: [0, { $ifNull: ['$discount', 0] }] }, 2] } },
      in: {
        $let: {
          vars: { travel: { $round: [{ $min: ['$$total', '$$tr0'] }, 2] } },
          in: {
            $let: {
              vars: { fee: { $round: [{ $min: [{ $subtract: ['$$total', '$$travel'] }, '$$fee0'] }, 2] } },
              in: {
                $let: {
                  vars: { taxable: { $round: [{ $subtract: [{ $subtract: ['$$total', '$$travel'] }, '$$fee'] }, 2] } },
                  in: {
                    $let: {
                      vars: { base: { $round: [{ $divide: ['$$taxable', 1 + gstPct / 100] }, 2] } },
                      in: {
                        $let: {
                          vars: {
                            service: {
                              $round: [{
                                $divide: [
                                  { $multiply: [{ $cond: [{ $eq: ['$discountFundedBy', 'vendor'] }, '$$base', { $add: ['$$base', '$$disc'] }] }, payoutPct] },
                                  100
                                ]
                              }, 2]
                            }
                          },
                          in: { $round: [{ $subtract: [{ $subtract: [{ $subtract: ['$$total', '$$service'] }, '$$travel'] }, { $round: [{ $subtract: ['$$taxable', '$$base'] }, 2] }] }, 2] }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  };
  const rateFallback = {
    $add: [
      { $multiply: [{ $subtract: [{ $ifNull: ['$finalAmount', 0] }, { $ifNull: ['$platformFee', 0] }] }, fallbackRate] },
      { $ifNull: ['$platformFee', 0] }
    ]
  };
  return [
    { $lookup: { from: VendorBill.collection.name, localField: '_id', foreignField: 'bookingId', as: 'bill' } },
    {
      $addFields: {
        platformEarning: {
          $cond: [
            { $gt: [{ $size: '$bill' }, 0] },
            {
              $subtract: [
                { $ifNull: [{ $arrayElemAt: ['$bill.companyRevenue', 0] }, 0] },
                { $ifNull: [{ $arrayElemAt: ['$bill.totalGST', 0] }, 0] }
              ]
            },
            { $cond: [{ $ne: [{ $ifNull: ['$vendorId', null] }, null] }, vendorBookingEarning, rateFallback] }
          ]
        }
      }
    }
  ];
};

module.exports = { platformEarningStages };
