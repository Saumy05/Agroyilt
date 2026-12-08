const express = require('express');
const router = express.Router();
const { authenticate } = require('../../middleware/authMiddleware');
const { isAdmin, requirePermission } = require('../../middleware/roleMiddleware');
const RegistrationFeeQr = require('../../models/RegistrationFeeQr');
const svc = require('../../services/registrationFeeQrService');

/**
 * Razorpay QR for the registration fee while an admin adds a farmer, worker or vendor.
 * Base: /api/admin/registration-fee-qr  (needs the create permission for the type being added; cash is a separate permission)
 */
const KEY = { USER: 'users.create', WORKER: 'workers.create', VENDOR: 'vendors.create' };

const needCreatePermission = (req, res, next) => {
  const key = KEY[req.body?.role];
  if (!key) return res.status(400).json({ success: false, message: 'Invalid account type' });
  return requirePermission(key)(req, res, next);
};

router.use(authenticate, isAdmin);

// POST /  { role, phone?, name? }  -> a fixed-amount QR for that role's fee
router.post('/', needCreatePermission, async (req, res) => {
  try {
    const qr = await svc.createQr({ admin: req.user, role: req.body.role, phone: req.body.phone, name: req.body.name });
    res.status(201).json({ success: true, data: qr });
  } catch (e) {
    if (!e.status) console.error('registration fee QR create error:', e);
    res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Could not create the payment QR.' });
  }
});

// GET /:id/status  -> asks Razorpay if it was paid ("Check payment" and the form's polling)
router.get('/:id/status', async (req, res) => {
  try {
    const q = /^[0-9a-fA-F]{24}$/.test(req.params.id) ? await RegistrationFeeQr.findById(req.params.id) : null;
    if (!q) return res.status(404).json({ success: false, message: 'QR not found' });
    if (String(q.createdByAdmin) !== String(req.user._id) && req.user.role !== 'super_admin') {
      return res.status(403).json({ success: false, message: 'This QR belongs to another admin.' });
    }
    // the same permission that made the QR must still hold
    const key = KEY[q.role];
    if (req.user.role !== 'super_admin' && !req.user.permissions?.[key]) {
      return res.status(403).json({ success: false, message: `Access denied. You do not have "${key}" permission.` });
    }
    const fresh = await svc.refreshStatus(q);
    res.json({ success: true, data: svc.present(fresh) });
  } catch (e) {
    console.error('registration fee QR status error:', e);
    res.status(500).json({ success: false, message: 'Could not check the payment right now.' });
  }
});

module.exports = router;
