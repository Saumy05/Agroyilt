'use strict';

/**
 * Team THEKA: a Team Leader passing each member their share (services/memberPayoutService.js).
 * Mounted at /api/workers/member-payouts (BEFORE the /api/workers assignment routes, whose /:id would catch it).
 */
const express = require('express');
const router = express.Router();
const { authenticate } = require('../../middleware/authMiddleware');
const { isWorker } = require('../../middleware/roleMiddleware');
const svc = require('../../services/memberPayoutService');

const handle = (fn) => async (req, res) => {
  try {
    return res.json({ success: true, data: await fn(req) });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message });
    console.error('[memberPayout]', err);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};
const oid = (req, res, next) => (/^[0-9a-fA-F]{24}$/.test(String(req.params.id))
  ? next() : res.status(404).json({ success: false, message: 'Payment not found.' }));

// what I owe my members (leader) and what my leader owes me (member)
router.get('/', authenticate, isWorker, handle(async (req) => ({
  payouts: await svc.listFor(req.user._id),
  heldForMembers: await svc.heldForLeader(req.user._id)
})));
// leader: enter the receiving code the offline member gave after being paid
router.post('/:id/confirm', authenticate, isWorker, oid, handle((req) => svc.confirmByOtp({ payoutId: req.params.id, leaderId: req.user._id, otp: (req.body || {}).otp })));
// leader: a new code for the offline member
router.post('/:id/resend-otp', authenticate, isWorker, oid, handle((req) => svc.resendOtp({ payoutId: req.params.id, leaderId: req.user._id })));
// member with the app: "I received it"
router.post('/:id/received', authenticate, isWorker, oid, handle((req) => svc.confirmByMember({ payoutId: req.params.id, memberId: req.user._id })));

module.exports = router;
