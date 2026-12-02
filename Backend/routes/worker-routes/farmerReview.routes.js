'use strict';

/** A worker's review of the farmer. Mounted at /api/workers/farmer-reviews (BEFORE the /api/workers assignment routes). */
const express = require('express');
const router = express.Router();
const { authenticate } = require('../../middleware/authMiddleware');
const { isWorker } = require('../../middleware/roleMiddleware');
const svc = require('../../services/farmerReviewService');

const handle = (fn) => async (req, res) => {
  if (!/^[0-9a-fA-F]{24}$/.test(String(req.params.assignmentId))) return res.status(404).json({ success: false, message: 'Job not found.' });
  try {
    return res.json({ success: true, data: await fn(req) });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message });
    console.error('[farmerReview]', err);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};

router.get('/:assignmentId', authenticate, isWorker, handle(async (req) => {
  const { canReview, review, reason } = await svc.stateFor({ assignmentId: req.params.assignmentId, callerId: req.user._id });
  return { canReview, review, reason };
}));
router.post('/:assignmentId', authenticate, isWorker, handle((req) => svc.create({ ...req.body, assignmentId: req.params.assignmentId, callerId: req.user._id })));

module.exports = router;
