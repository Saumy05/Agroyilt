const express = require('express');
const router = express.Router();
const { 
  getPublicEquipment, 
  getPublicEquipmentById, 
  checkAvailability,
  findQualifiedVendors,
  getImplementDistancePricing
} = require('../../controllers/publicControllers/publicEquipmentController');

const farmerSearchController = require('../../controllers/farmerControllers/farmerSearchController');

// Signed-in farmer if a token is sent (never required): lets the vendor search honour an offer's per-farmer limit
const farmerIfSignedIn = (req, res, next) => {
  try {
    const h = req.headers.authorization;
    const token = (h && h.startsWith('Bearer') ? h.split(' ')[1] : null) || req.cookies?.accessToken;
    if (token) {
      const decoded = require('../../utils/tokenService').verifyAccessToken(token);
      if (decoded?.userId && String(decoded.role || '').toLowerCase() === 'user') req.user = { _id: decoded.userId, id: decoded.userId };
    }
  } catch (_) { /* guests continue without a user */ }
  next();
};

// Public routes - no authentication required
router.get('/', getPublicEquipment);
router.post('/qualified-vendors', farmerIfSignedIn, findQualifiedVendors);
router.get('/qualified-vendors', farmerIfSignedIn, findQualifiedVendors);
router.get('/implement-distance-pricing', getImplementDistancePricing);
router.get('/search', farmerSearchController.searchMachinery);
router.get('/search/:id', farmerSearchController.getMachineryDetails);
router.get('/:id', getPublicEquipmentById);
router.get('/:id/availability', checkAvailability);

module.exports = router;
