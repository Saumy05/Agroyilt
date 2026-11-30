'use strict';

/**
 * Vendor offers: vendors create and manage their own discounts; the admin approves, rejects or ends them.
 * Pricing of an offer lives in services/vendorOfferService.js.
 */

const mongoose = require('mongoose');
const VendorOffer = require('../../models/VendorOffer');
const VendorEquipment = require('../../models/VendorEquipment');
const Vendor = require('../../models/Vendor');
const offerSvc = require('../../services/vendorOfferService');

const OID = (v) => mongoose.Types.ObjectId.isValid(String(v));
const num = (v) => (v === '' || v === null || v === undefined ? null : Number(v));

const notifyVendor = async (vendorId, type, title, message, offerId) => {
  try {
    const { createNotification } = require('../notificationControllers/notificationController');
    await createNotification({ vendorId, type, title, message, relatedId: offerId, relatedType: 'VendorOffer', priority: 'high', pushData: { type, link: '/vendor/offers' } });
  } catch (e) { console.warn('[vendorOffer] vendor notification failed:', e.message); }
};

const notifyAdmins = async (offer, vendorName) => {
  try {
    const Admin = require('../../models/Admin');
    const Notification = require('../../models/Notification');
    const admins = await Admin.find({ isActive: { $ne: false } }).select('_id').lean();
    if (!admins.length) return;
    const message = `${vendorName || 'A vendor'} submitted the offer "${offer.title}" for approval.`;
    const created = await Notification.insertMany(admins.map(a => ({
      adminId: a._id, type: 'vendor_offer_submitted', title: 'Vendor offer waiting for approval', message,
      relatedId: offer._id, relatedType: 'VendorOffer', data: { link: '/admin/vendor-offers' }, isRead: false
    })));
    try {
      const io = require('../../sockets').getIO();
      created.forEach(n => io.to(`admin_${n.adminId}`).emit('notification', n));
    } catch (_) { /* sockets are best effort */ }
  } catch (e) { console.warn('[vendorOffer] admin notification failed:', e.message); }
};

/** Validates and normalises the vendor's form. Returns { error } or { data }. */
const readOfferInput = async (body, vendorId) => {
  const title = String(body.title || '').trim();
  if (!title) return { error: 'Please give the offer a title.' };
  if (title.length > 80) return { error: 'Title can be at most 80 characters.' };
  const discountType = body.discountType === 'FLAT' ? 'FLAT' : 'PERCENTAGE';
  const discountValue = Number(body.discountValue);
  if (!Number.isFinite(discountValue) || discountValue <= 0) return { error: 'Discount must be more than 0.' };
  const maxPercent = await offerSvc.getMaxOfferPercent();
  if (discountType === 'PERCENTAGE' && discountValue > maxPercent) {
    return { error: `The highest discount allowed is ${maxPercent}%.` };
  }
  const maxDiscountAmount = num(body.maxDiscountAmount);
  if (maxDiscountAmount !== null && (!Number.isFinite(maxDiscountAmount) || maxDiscountAmount < 0)) return { error: 'Maximum discount must be 0 or more.' };
  const minOrderAmount = num(body.minOrderAmount) ?? 0;
  if (!Number.isFinite(minOrderAmount) || minOrderAmount < 0) return { error: 'Minimum booking amount must be 0 or more.' };
  if (discountType === 'FLAT' && minOrderAmount > 0 && discountValue > minOrderAmount) {
    return { error: 'A flat discount cannot be more than the minimum booking amount.' };
  }

  const validFrom = body.validFrom ? new Date(body.validFrom) : new Date();
  const validUntil = body.validUntil ? new Date(body.validUntil) : null;
  if (isNaN(validFrom.getTime())) return { error: 'Start date is not valid.' };
  if (validUntil && isNaN(validUntil.getTime())) return { error: 'End date is not valid.' };
  if (validUntil && validUntil <= validFrom) return { error: 'End date must be after the start date.' };
  if (validUntil && validUntil < new Date()) return { error: 'End date is already in the past.' };

  const usageLimit = num(body.usageLimit);
  const perFarmerLimit = num(body.perFarmerLimit);
  for (const [v, label] of [[usageLimit, 'Total uses'], [perFarmerLimit, 'Uses per farmer']]) {
    if (v !== null && (!Number.isInteger(v) || v < 1)) return { error: `${label} must be a whole number of 1 or more.` };
  }

  const rawIds = Array.isArray(body.equipmentIds) ? body.equipmentIds.filter(OID).map(String) : [];
  let equipmentIds = [];
  if (rawIds.length) {
    const own = await VendorEquipment.find({ _id: { $in: rawIds }, vendorId, isDeleted: { $ne: true } }).select('_id').lean();
    if (own.length !== new Set(rawIds).size) return { error: 'One or more selected machines are not yours.' };
    equipmentIds = own.map(e => e._id);
  }

  return {
    data: {
      title, description: String(body.description || '').trim().slice(0, 300),
      discountType, discountValue, maxDiscountAmount: discountType === 'PERCENTAGE' ? maxDiscountAmount : null,
      minOrderAmount, equipmentIds, validFrom, validUntil, usageLimit, perFarmerLimit
    }
  };
};

const withLiveState = (o) => {
  const now = new Date();
  const totalDiscount = (o.usedBy || []).reduce((s, u) => s + (Number(u.discount) || 0), 0);
  let state = o.status;
  if (o.status === 'approved') {
    if (new Date(o.validFrom) > now) state = 'scheduled';
    else if (o.validUntil && new Date(o.validUntil) < now) state = 'expired';
    else if (o.usageLimit && o.usageCount >= o.usageLimit) state = 'used_up';
    else state = 'live';
  }
  const { usedBy, ...rest } = o;
  return { ...rest, state, totalDiscountGiven: offerSvc.round2(totalDiscount) };
};

// ── vendor ───────────────────────────────────────────────────────────────────────────────────────

exports.getMyOffers = async (req, res) => {
  try {
    const offers = await VendorOffer.find({ vendorId: req.user.id, isDeleted: { $ne: true } })
      .populate('equipmentIds', 'name modelNumber')
      .sort({ createdAt: -1 }).lean();
    res.json({ success: true, data: offers.map(withLiveState), maxOfferPercent: await offerSvc.getMaxOfferPercent() });
  } catch (err) {
    console.error('[getMyOffers]', err);
    res.status(500).json({ success: false, message: 'Could not load your offers.' });
  }
};

exports.createOffer = async (req, res) => {
  try {
    const { error, data } = await readOfferInput(req.body || {}, req.user.id);
    if (error) return res.status(400).json({ success: false, message: error });
    const offer = await VendorOffer.create({ ...data, vendorId: req.user.id, status: 'pending', submittedAt: new Date() });
    const vendor = await Vendor.findById(req.user.id).select('businessName name').lean();
    notifyAdmins(offer, vendor?.businessName || vendor?.name);
    res.status(201).json({ success: true, message: 'Offer sent for approval. It goes live once the admin approves it.', data: offer });
  } catch (err) {
    console.error('[createOffer]', err);
    res.status(500).json({ success: false, message: 'Could not create the offer.' });
  }
};

exports.updateOffer = async (req, res) => {
  try {
    if (!OID(req.params.id)) return res.status(404).json({ success: false, message: 'Offer not found.' });
    const { error, data } = await readOfferInput(req.body || {}, req.user.id);
    if (error) return res.status(400).json({ success: false, message: error });
    // any change is reviewed again; bookings already made keep the price they were booked at
    const offer = await VendorOffer.findOneAndUpdate(
      { _id: req.params.id, vendorId: req.user.id, isDeleted: { $ne: true }, status: { $ne: 'ended' } },
      { $set: { ...data, status: 'pending', rejectionReason: null, submittedAt: new Date(), reviewedAt: null, reviewedBy: null } },
      { new: true }
    );
    if (!offer) return res.status(404).json({ success: false, message: 'Offer not found or already ended.' });
    const vendor = await Vendor.findById(req.user.id).select('businessName name').lean();
    notifyAdmins(offer, vendor?.businessName || vendor?.name);
    res.json({ success: true, message: 'Changes sent for approval. The offer is off until the admin approves it.', data: offer });
  } catch (err) {
    console.error('[updateOffer]', err);
    res.status(500).json({ success: false, message: 'Could not update the offer.' });
  }
};

const vendorMove = (from, to, okMessage) => async (req, res) => {
  try {
    if (!OID(req.params.id)) return res.status(404).json({ success: false, message: 'Offer not found.' });
    const offer = await VendorOffer.findOneAndUpdate(
      { _id: req.params.id, vendorId: req.user.id, isDeleted: { $ne: true }, status: { $in: from } },
      { $set: { status: to } },
      { new: true }
    );
    if (!offer) return res.status(409).json({ success: false, message: 'This offer cannot be changed right now.' });
    res.json({ success: true, message: okMessage, data: offer });
  } catch (err) {
    console.error('[vendorOffer move]', err);
    res.status(500).json({ success: false, message: 'Could not update the offer.' });
  }
};

exports.pauseOffer = vendorMove(['approved'], 'paused', 'Offer paused. Farmers will not see it until you resume it.');
exports.resumeOffer = vendorMove(['paused'], 'approved', 'Offer resumed.');
exports.endOffer = vendorMove(['pending', 'approved', 'paused', 'rejected'], 'ended', 'Offer ended.');

exports.deleteOffer = async (req, res) => {
  try {
    if (!OID(req.params.id)) return res.status(404).json({ success: false, message: 'Offer not found.' });
    // an offer that was used stays on record (bookings point at it); it can only be ended
    const offer = await VendorOffer.findOneAndUpdate(
      { _id: req.params.id, vendorId: req.user.id, isDeleted: { $ne: true }, usageCount: 0 },
      { $set: { isDeleted: true, status: 'ended' } },
      { new: true }
    );
    if (!offer) return res.status(409).json({ success: false, message: 'An offer that farmers have used cannot be deleted. End it instead.' });
    res.json({ success: true, message: 'Offer deleted.' });
  } catch (err) {
    console.error('[deleteOffer]', err);
    res.status(500).json({ success: false, message: 'Could not delete the offer.' });
  }
};

// ── admin ────────────────────────────────────────────────────────────────────────────────────────

exports.adminListOffers = async (req, res) => {
  try {
    const { status = 'pending', search = '' } = req.query;
    const q = { isDeleted: { $ne: true } };
    if (status && status !== 'all') q.status = status;
    let offers = await VendorOffer.find(q)
      .populate('vendorId', 'businessName name phone')
      .populate('equipmentIds', 'name modelNumber')
      .sort({ status: 1, submittedAt: -1 })
      .limit(500).lean();
    const term = String(search).trim().toLowerCase();
    if (term) {
      offers = offers.filter(o => [o.title, o.vendorId?.businessName, o.vendorId?.name, o.vendorId?.phone].some(v => String(v || '').toLowerCase().includes(term)));
    }
    const counts = await VendorOffer.aggregate([{ $match: { isDeleted: { $ne: true } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
    res.json({
      success: true,
      data: offers.map(withLiveState),
      counts: Object.fromEntries(counts.map(c => [c._id, c.n])),
      maxOfferPercent: await offerSvc.getMaxOfferPercent()
    });
  } catch (err) {
    console.error('[adminListOffers]', err);
    res.status(500).json({ success: false, message: 'Could not load vendor offers.' });
  }
};

exports.adminApproveOffer = async (req, res) => {
  try {
    if (!OID(req.params.id)) return res.status(404).json({ success: false, message: 'Offer not found.' });
    const current = await VendorOffer.findById(req.params.id).lean();
    if (!current) return res.status(404).json({ success: false, message: 'Offer not found.' });
    // the cap may have been lowered since the vendor submitted it
    const maxPercent = await offerSvc.getMaxOfferPercent();
    if (current.discountType === 'PERCENTAGE' && current.discountValue > maxPercent) {
      return res.status(400).json({ success: false, message: `This offer is ${current.discountValue}%, above the current maximum of ${maxPercent}%. Reject it so the vendor can lower it.` });
    }
    const offer = await VendorOffer.findOneAndUpdate(
      { _id: req.params.id, status: 'pending', isDeleted: { $ne: true } },
      { $set: { status: 'approved', rejectionReason: null, reviewedBy: req.user._id || req.user.id, reviewedAt: new Date() } },
      { new: true }
    );
    if (!offer) return res.status(409).json({ success: false, message: 'Only an offer waiting for approval can be approved.' });
    await notifyVendor(offer.vendorId, 'vendor_offer_approved', 'Offer approved', `Your offer "${offer.title}" is approved and visible to farmers.`, offer._id);
    res.json({ success: true, message: 'Offer approved.', data: offer });
  } catch (err) {
    console.error('[adminApproveOffer]', err);
    res.status(500).json({ success: false, message: 'Could not approve the offer.' });
  }
};

exports.adminRejectOffer = async (req, res) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ success: false, message: 'Please give a reason so the vendor knows what to change.' });
    if (!OID(req.params.id)) return res.status(404).json({ success: false, message: 'Offer not found.' });
    const offer = await VendorOffer.findOneAndUpdate(
      { _id: req.params.id, status: { $in: ['pending', 'approved', 'paused'] }, isDeleted: { $ne: true } },
      { $set: { status: 'rejected', rejectionReason: reason.slice(0, 500), reviewedBy: req.user._id || req.user.id, reviewedAt: new Date() } },
      { new: true }
    );
    if (!offer) return res.status(409).json({ success: false, message: 'This offer cannot be rejected now.' });
    await notifyVendor(offer.vendorId, 'vendor_offer_rejected', 'Offer not approved', `Your offer "${offer.title}" was not approved: ${reason}`, offer._id);
    res.json({ success: true, message: 'Offer rejected.', data: offer });
  } catch (err) {
    console.error('[adminRejectOffer]', err);
    res.status(500).json({ success: false, message: 'Could not reject the offer.' });
  }
};

exports.adminEndOffer = async (req, res) => {
  try {
    if (!OID(req.params.id)) return res.status(404).json({ success: false, message: 'Offer not found.' });
    const offer = await VendorOffer.findOneAndUpdate(
      { _id: req.params.id, status: { $in: ['approved', 'paused', 'pending'] }, isDeleted: { $ne: true } },
      { $set: { status: 'ended', reviewedBy: req.user._id || req.user.id, reviewedAt: new Date() } },
      { new: true }
    );
    if (!offer) return res.status(409).json({ success: false, message: 'This offer cannot be ended now.' });
    await notifyVendor(offer.vendorId, 'vendor_offer_rejected', 'Offer stopped by admin', `Your offer "${offer.title}" was stopped by the admin.`, offer._id);
    res.json({ success: true, message: 'Offer ended.', data: offer });
  } catch (err) {
    console.error('[adminEndOffer]', err);
    res.status(500).json({ success: false, message: 'Could not end the offer.' });
  }
};

/** Bookings that used one offer (who, when, how much), newest first. */
exports.adminOfferBookings = async (req, res) => {
  try {
    if (!OID(req.params.id)) return res.status(404).json({ success: false, message: 'Offer not found.' });
    const offer = await VendorOffer.findById(req.params.id).select('title vendorId usageCount').populate('vendorId', 'businessName name').lean();
    if (!offer) return res.status(404).json({ success: false, message: 'Offer not found.' });
    const Booking = require('../../models/Booking');
    const bookings = await Booking.find({ 'vendorOffer.offerId': offer._id })
      .select('bookingNumber userId equipmentId scheduledDate createdAt status paymentStatus basePrice discount discountFundedBy finalAmount')
      .populate('userId', 'name phone')
      .populate('equipmentId', 'name')
      .sort({ createdAt: -1 }).limit(500).lean();
    const rows = bookings.map(b => ({
      _id: b._id,
      bookingNumber: b.bookingNumber,
      farmerName: b.userId?.name || 'Farmer',
      farmerPhone: b.userId?.phone || null,
      machine: b.equipmentId?.name || null,
      scheduledDate: b.scheduledDate,
      createdAt: b.createdAt,
      status: b.status,
      basePrice: b.basePrice,
      // a booking whose vendor changed afterwards no longer carries this offer's discount
      discount: b.discountFundedBy === 'vendor' ? (Number(b.discount) || 0) : 0,
      finalAmount: b.finalAmount
    }));
    const counted = rows.filter(r => r.status !== 'cancelled');
    res.json({
      success: true,
      offer: { _id: offer._id, title: offer.title, vendorName: offer.vendorId?.businessName || offer.vendorId?.name || null },
      data: rows,
      totals: {
        bookings: counted.length,
        cancelled: rows.length - counted.length,
        discount: offerSvc.round2(counted.reduce((s2, r) => s2 + r.discount, 0)),
        farmers: new Set(counted.map(r => String(r.farmerPhone || r.farmerName))).size
      }
    });
  } catch (err) {
    console.error('[adminOfferBookings]', err);
    res.status(500).json({ success: false, message: 'Could not load the bookings for this offer.' });
  }
};
