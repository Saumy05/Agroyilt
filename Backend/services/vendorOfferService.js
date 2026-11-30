'use strict';

/**
 * Vendor offers: the ONE place that prices a vendor's own discount, finds the best live offer for a machine, and
 * claims / releases a use. Search, booking, the final bill and the vendor/admin screens all use these.
 *
 * Rules
 *  - discount = % of the service price (capped by the offer's own max ₹) or a flat ₹ amount;
 *    never more than the admin's maximum % of the price, never more than the price; 0 below the minimum booking amount
 *  - an offer is live when approved, not deleted, inside its dates and under its total limit
 *  - never combined with a platform coupon (the bigger one applies; see pickDiscount)
 */

const mongoose = require('mongoose');
const VendorOffer = require('../models/VendorOffer');
const Settings = require('../models/Settings');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const DEFAULT_MAX_PERCENT = 50;

const getMaxOfferPercent = async () => {
  const s = await Settings.findOne({ type: 'global' }).select('maxVendorOfferPercentage').lean();
  const v = Number(s?.maxVendorOfferPercentage);
  return Number.isFinite(v) && v > 0 && v <= 100 ? v : DEFAULT_MAX_PERCENT;
};

/** Discount (₹) an offer (or a booking's frozen snapshot of it) gives on a service price. Pure. */
const computeOfferDiscount = (offer, servicePrice, maxPercent = DEFAULT_MAX_PERCENT) => {
  const price = Number(servicePrice) || 0;
  if (!offer || price <= 0) return 0;
  if (Number(offer.minOrderAmount) > 0 && price < Number(offer.minOrderAmount)) return 0;
  const value = Number(offer.discountValue) || 0;
  let d = offer.discountType === 'FLAT' ? value : (price * value) / 100;
  if (offer.discountType !== 'FLAT' && Number(offer.maxDiscountAmount) > 0) d = Math.min(d, Number(offer.maxDiscountAmount));
  const cap = (price * (Number(maxPercent) || DEFAULT_MAX_PERCENT)) / 100;
  return round2(Math.max(0, Math.min(d, cap, price)));
};

const liveFilter = (now = new Date()) => ({
  status: 'approved',
  isDeleted: { $ne: true },
  validFrom: { $lte: now },
  $and: [
    { $or: [{ validUntil: null }, { validUntil: { $gte: now } }] },
    { $or: [{ usageLimit: null }, { $expr: { $lt: ['$usageCount', '$usageLimit'] } }] }
  ]
});

const appliesToMachine = (offer, equipmentId) =>
  !offer.equipmentIds || offer.equipmentIds.length === 0 ||
  (equipmentId && offer.equipmentIds.some(id => String(id) === String(equipmentId)));

const usesByFarmer = (offer, userId) =>
  userId ? (offer.usedBy || []).filter(u => String(u.userId) === String(userId)).length : 0;

/** Best of a list of offers for one machine and price (optionally honouring a farmer's per-farmer limit). Pure. */
const bestOf = (offers, { equipmentId = null, servicePrice = 0, userId = null, maxPercent = DEFAULT_MAX_PERCENT } = {}) => {
  let best = null;
  for (const o of offers || []) {
    if (!appliesToMachine(o, equipmentId)) continue;
    if (userId && Number(o.perFarmerLimit) > 0 && usesByFarmer(o, userId) >= Number(o.perFarmerLimit)) continue;
    const discount = computeOfferDiscount(o, servicePrice, maxPercent);
    if (discount > 0 && (!best || discount > best.discount)) best = { offer: o, discount };
  }
  return best;
};

/** Live offers of several vendors at once (search page): Map vendorId → offers[]. */
const liveOffersByVendor = async (vendorIds = []) => {
  const ids = [...new Set(vendorIds.filter(Boolean).map(String))].filter(id => mongoose.Types.ObjectId.isValid(id));
  const map = new Map();
  if (!ids.length) return map;
  const offers = await VendorOffer.find({ ...liveFilter(), vendorId: { $in: ids } })
    .select('vendorId title description discountType discountValue maxDiscountAmount minOrderAmount equipmentIds perFarmerLimit validUntil usedBy.userId')
    .lean();
  for (const o of offers) {
    const k = String(o.vendorId);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(o);
  }
  return map;
};

/** The best live offer of one vendor for a machine and price, for this farmer. */
const findBestOffer = async ({ vendorId, equipmentId = null, servicePrice, userId = null }) => {
  if (!vendorId || !(Number(servicePrice) > 0)) return null;
  const [map, maxPercent] = await Promise.all([liveOffersByVendor([vendorId]), getMaxOfferPercent()]);
  const best = bestOf(map.get(String(vendorId)) || [], { equipmentId, servicePrice, userId, maxPercent });
  if (!best) return null;
  const vendor = await require('../models/Vendor').findById(vendorId).select('businessName name').lean();
  return { ...best, maxPercent, vendorName: vendor?.businessName || vendor?.name || null };
};

/** What a booking stores about the offer, so the final bill re-prices it on the actual service price. */
const snapshotOf = (offer, maxPercent, vendorName = null) => ({
  offerId: offer._id,
  title: offer.title,
  vendorName,
  discountType: offer.discountType,
  discountValue: offer.discountValue,
  maxDiscountAmount: offer.maxDiscountAmount ?? null,
  minOrderAmount: offer.minOrderAmount ?? 0,
  maxPercent
});

/**
 * Atomically take one use of the offer for a booking: only while it is still live, under its total limit and under
 * this farmer's limit. Returns false when the offer ran out / was paused in the meantime.
 */
const claimUse = async ({ offerId, userId, bookingId, discount }) => {
  const uid = new mongoose.Types.ObjectId(String(userId));
  const offer = await VendorOffer.findById(offerId).select('perFarmerLimit').lean();
  if (!offer) return false;
  const filter = { _id: offerId, ...liveFilter() };
  if (Number(offer.perFarmerLimit) > 0) {
    filter.$and.push({
      $expr: { $lt: [{ $size: { $filter: { input: { $ifNull: ['$usedBy', []] }, cond: { $eq: ['$$this.userId', uid] } } } }, Number(offer.perFarmerLimit)] }
    });
  }
  const res = await VendorOffer.updateOne(filter, {
    $inc: { usageCount: 1 },
    $push: { usedBy: { userId: uid, bookingId, discount: round2(discount), usedAt: new Date() } }
  });
  return res.modifiedCount === 1;
};

/** Give a booking's use back (booking cancelled, or its vendor changed). Safe to call more than once. */
const releaseUse = async ({ offerId, bookingId }) => {
  if (!offerId || !bookingId) return false;
  const res = await VendorOffer.updateOne(
    { _id: offerId, 'usedBy.bookingId': bookingId },
    { $inc: { usageCount: -1 }, $pull: { usedBy: { bookingId } } }
  );
  return res.modifiedCount === 1;
};

/** Release the offer use of a booking (helper for cancellation paths). Never throws. */
const releaseForBooking = async (booking) => {
  try {
    const offerId = booking?.vendorOffer?.offerId;
    if (offerId && booking.discountFundedBy === 'vendor') await releaseUse({ offerId, bookingId: booking._id });
  } catch (err) {
    console.warn('[vendorOffer] release failed:', err.message);
  }
};

/**
 * No stacking: given the vendor-offer discount and a coupon's discount for the same booking, the bigger one applies.
 * Ties go to the coupon (the farmer typed it). Returns 'vendor' | 'coupon' | null.
 */
const pickDiscount = ({ offerDiscount = 0, couponDiscount = 0 }) => {
  if (!(offerDiscount > 0) && !(couponDiscount > 0)) return null;
  return couponDiscount >= offerDiscount ? 'coupon' : 'vendor';
};

/**
 * Change the discount on a booking and keep its GST, platform fee and total in step (GST and the fee are on the price
 * after the discount, rounded as at booking). Mutates the booking object; the caller saves it.
 */
const setBookingDiscount = (booking, newDiscount) => {
  const base = Number(booking.basePrice) || 0;
  const oldDisc = Number(booking.discount) || 0;
  const nd = round2(Math.max(0, Math.min(base, Number(newDiscount) || 0)));
  const gstPct = Number(booking.gstPercentage) || 0;
  const feePct = Number(booking.platformFeePercentage) || 0;
  const oldTax = Number(booking.tax) || 0;
  const oldFee = Number(booking.platformFee) || 0;
  const newTax = Math.round(((base - nd) * gstPct) / 100);
  const newFee = round2(((base - nd) * feePct) / 100);
  booking.discount = nd;
  booking.tax = newTax;
  if (feePct > 0 || oldFee > 0) booking.platformFee = newFee;
  booking.finalAmount = round2(Math.max(0, (Number(booking.finalAmount) || 0) + (oldDisc - nd) + (newTax - oldTax) + (newFee - oldFee)));
  booking.userPayableAmount = booking.finalAmount;
  return booking;
};

/** The app's name (admin: Settings > App Name), for "<App> coupon" labels. */
const getAppName = async () => {
  const s = await Settings.findOne({ type: 'global' }).select('appName').lean();
  return s?.appName || 'AgroYilt';
};

module.exports = {
  getAppName,
  setBookingDiscount,
  getMaxOfferPercent, computeOfferDiscount, liveFilter, bestOf, liveOffersByVendor, findBestOffer,
  snapshotOf, claimUse, releaseUse, releaseForBooking, pickDiscount, round2, DEFAULT_MAX_PERCENT
};
