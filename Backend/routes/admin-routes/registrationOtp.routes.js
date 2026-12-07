const express = require('express');
const router = express.Router();
const { authenticate } = require('../../middleware/authMiddleware');
const { isAdmin, requirePermission } = require('../../middleware/roleMiddleware');
const { send, verify } = require('../../controllers/adminControllers/adminRegistrationOtpController');

/**
 * Phone check while an admin adds a farmer, worker or vendor.
 * Base: /api/admin/registration-otp  (needs the create permission for the type being added)
 */
const KEY = { USER: 'users.create', WORKER: 'workers.create', VENDOR: 'vendors.create' };
const needCreatePermission = (req, res, next) => {
  const key = KEY[req.body?.role];
  if (!key) return res.status(400).json({ success: false, message: 'Invalid account type' });
  return requirePermission(key)(req, res, next);
};

router.use(authenticate, isAdmin);
router.post('/send', needCreatePermission, send);
router.post('/verify', needCreatePermission, verify);

module.exports = router;
