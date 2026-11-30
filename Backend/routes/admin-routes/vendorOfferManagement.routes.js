const express = require('express');
const router = express.Router();
const { authenticate } = require('../../middleware/authMiddleware');
const { isAdmin } = require('../../middleware/roleMiddleware');
const c = require('../../controllers/vendorControllers/vendorOfferController');

// Admin review of vendor offers: approve, reject (with a reason) or stop a live one.
router.use(authenticate, isAdmin);
router.get('/', c.adminListOffers);
router.get('/:id/bookings', c.adminOfferBookings);
router.patch('/:id/approve', c.adminApproveOffer);
router.patch('/:id/reject', c.adminRejectOffer);
router.patch('/:id/end', c.adminEndOffer);

module.exports = router;
