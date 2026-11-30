const express = require('express');
const router = express.Router();
const { authenticate } = require('../../middleware/authMiddleware');
const { isVendor } = require('../../middleware/roleMiddleware');
const c = require('../../controllers/vendorControllers/vendorOfferController');

// A vendor's own offers (discounts the vendor pays for). Every new or edited offer waits for admin approval.
router.use(authenticate, isVendor);
router.get('/', c.getMyOffers);
router.post('/', c.createOffer);
router.put('/:id', c.updateOffer);
router.patch('/:id/pause', c.pauseOffer);
router.patch('/:id/resume', c.resumeOffer);
router.patch('/:id/end', c.endOffer);
router.delete('/:id', c.deleteOffer);

module.exports = router;
