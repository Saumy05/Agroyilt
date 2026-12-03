'use strict';

/** A vendor's review of the farmer on a completed booking. Mounted at /api/vendors/farmer-reviews. */
const express = require('express');
const router = express.Router();
const { authenticate } = require('../../middleware/authMiddleware');
const { isVendor } = require('../../middleware/roleMiddleware');
const svc = require('../../services/farmerReviewService');

const handle = (fn) => async (req, res) => {
  if (!/^[0-9a-fA-F]{24}$/.test(String(req.params.bookingId))) return res.status(404).json({ success: false, message: 'Booking not found.' });
  try {
    return res.json({ success: true, data: await fn(req) });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message });
    console.error('[vendorFarmerReview]', err);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};

router.get('/:bookingId', authenticate, isVendor, handle(async (req) => {
  const { canReview, review, reason } = await svc.vendorStateFor({ bookingId: req.params.bookingId, vendorId: req.userId });
  return { canReview, review, reason };
}));
router.post('/:bookingId', authenticate, isVendor, handle((req) => svc.createForVendor({ ...req.body, bookingId: req.params.bookingId, vendorId: req.userId })));

module.exports = router;
