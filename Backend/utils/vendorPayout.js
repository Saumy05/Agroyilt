/**
 * Vendor's share (%) of a booking's service base, driven by "Vendor Commission" in admin settings.
 * Every vendor billing path (machinery timer, self-job, manual bill) and the vendor app read it from here.
 * Falls back to the legacy rentalPayoutPercentage for settings documents saved before the commission field existed.
 */
const getVendorPayoutPercentage = (settings) => {
  const commission = Number(settings?.bookingCommissionPercentage);
  if (settings?.bookingCommissionPercentage != null && Number.isFinite(commission) && commission >= 0 && commission <= 100) {
    return 100 - commission;
  }
  return settings?.rentalPayoutPercentage ?? 90;
};

const round2 = (n) => Math.round(Number(n) * 100) / 100;

/**
 * The split of a vendor booking that has no bill, built exactly the way ensureBill builds one (so both always agree):
 * the travel charge is the vendor's in full, the platform fee is the platform's in full, GST is taken out of the rest,
 * and the commission applies only to the service price before GST (a platform discount does not reduce the vendor's share,
 * the vendor's own offer does).
 */
const splitWithoutBill = (booking, settings) => {
  const total = Number(booking?.finalAmount) || 0;
  const gstPct = settings?.rentalGstPercentage ?? 5;
  const payoutPct = getVendorPayoutPercentage(settings);
  const travel = round2(Math.min(total, Number(booking?.travelCharge) || 0));
  const fee = round2(Math.min(total - travel, Number(booking?.platformFee) || 0));
  const taxable = round2(total - travel - fee);
  const base = round2(taxable / (1 + gstPct / 100));
  const gst = round2(taxable - base);
  const discount = round2(Math.max(0, Number(booking?.discount) || 0));
  const vendorFunded = booking?.discountFundedBy === 'vendor';
  const service = round2(((vendorFunded ? base : base + discount) * payoutPct) / 100);
  return { vendor: round2(service + travel), platform: round2(total - service - travel - gst), gst };
};

/**
 * Platform's own earning on a booking: what it keeps after paying the vendor, excluding GST collected for the government.
 * Bookings without a bill (legacy) are split the way a bill would have been; a booking with no vendor at all (an independent
 * worker) keeps the commission-rate fallback.
 */
const getPlatformEarning = (bill, booking, settings) => {
  if (bill) return round2((bill.companyRevenue || 0) - (bill.totalGST || 0));
  if (booking?.vendorId) return splitWithoutBill(booking, settings).platform;
  const fee = Number(booking?.platformFee) || 0;
  return round2((((booking?.finalAmount || 0) - fee) * (100 - getVendorPayoutPercentage(settings))) / 100 + fee);
};

const getVendorEarning = (bill, booking, settings) => {
  if (bill) return bill.vendorTotalEarning || 0;
  if (booking?.vendorId) return splitWithoutBill(booking, settings).vendor;
  return round2((((booking?.finalAmount || 0) - (Number(booking?.platformFee) || 0)) * getVendorPayoutPercentage(settings)) / 100);
};

/**
 * Platform fee (%) the farmer pays on top of a machinery booking, from "Machinery Platform Fee" in admin settings.
 * 0 when unset, so nothing is charged until the admin turns it on.
 */
const getPlatformFeePercentage = (settings) => {
  const pct = Number(settings?.machineryPlatformFeePercentage);
  return Number.isFinite(pct) && pct > 0 && pct <= 100 ? pct : 0;
};

/** The platform fee is a share of the service base (before GST, excluding visiting / travel / penalty charges). */
const computePlatformFee = (serviceBase, pct) => round2(((Number(serviceBase) || 0) * (Number(pct) || 0)) / 100);

/**
 * Rate frozen on the booking when it was made. Bookings made before the fee existed carry no rate and are never charged
 * (changing the setting must not add a fee to a job the farmer already booked).
 */
const getBookingPlatformFeePercentage = (booking) => {
  const pct = Number(booking?.platformFeePercentage);
  return Number.isFinite(pct) && pct > 0 ? pct : 0;
};

/**
 * What the vendor is expected to earn on a booking that has no final bill yet: the commission split applies to the
 * service price before GST; the travel charge is the vendor's in full; GST and the platform fee are not the vendor's.
 */
const estimateVendorEarning = (booking, payoutPct) => {
  // a platform discount (coupon / plan) does not touch the vendor's share; the vendor's own offer does
  const ownOffer = booking?.discountFundedBy === 'vendor' ? (Number(booking?.discount) || 0) : 0;
  const base = Math.max(0, (Number(booking?.basePrice) || 0) - ownOffer);
  return round2((base * (Number(payoutPct) || 0)) / 100 + (Number(booking?.travelCharge) || 0));
};

module.exports = {
  getVendorPayoutPercentage, getPlatformEarning, getVendorEarning, splitWithoutBill, estimateVendorEarning,
  getPlatformFeePercentage, computePlatformFee, getBookingPlatformFeePercentage
};
