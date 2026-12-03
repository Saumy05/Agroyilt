const express = require('express');
const router = express.Router();
const { authenticate } = require('../../middleware/authMiddleware');
const { isAdmin } = require('../../middleware/roleMiddleware');
const {
  getAllReviews,
  updateReviewStatus,
  getReviewStats
} = require('../../controllers/adminControllers/adminReviewController');

// All routes require authentication and admin role
router.use(authenticate, isAdmin);

// Get all reviews
router.get('/reviews', getAllReviews);

// Get review statistics
router.get('/reviews/stats', getReviewStats);

// Update review status
router.patch('/reviews/:id/status', updateReviewStatus);

// Workers' reviews of farmers
const farmerReviews = require('../../services/farmerReviewService');
const handle = (fn) => async (req, res) => {
  try {
    return res.json({ success: true, data: await fn(req) });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message });
    console.error('[farmerReviews]', err);
    return res.status(500).json({ success: false, message: 'Something went wrong.' });
  }
};
router.get('/farmer-reviews', handle((req) => farmerReviews.adminList(req.query)));
router.patch('/farmer-reviews/:id/status', handle((req) => {
  if (!/^[0-9a-fA-F]{24}$/.test(String(req.params.id))) {
    const err = new Error('Review not found.');
    err.status = 404;
    throw err;
  }
  return farmerReviews.setStatus(req.params.id, req.body?.status);
}));

module.exports = router;
