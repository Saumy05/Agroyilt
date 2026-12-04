const Review = require('../../models/Review');
const Booking = require('../../models/Booking');

/**
 * Get all reviews with pagination and filters
 */
exports.getAllReviews = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 10,
      status,
      rating,
      entityType,
      search,
      vendorId,
      serviceId,
      userId
    } = req.query;

    const query = {};
    query.status = status || { $ne: 'deleted' };

    if (rating) {
      const r = parseInt(rating, 10);
      if (Number.isInteger(r) && r >= 1 && r <= 5) {
        query.rating = r === 5 ? { $gte: 5 } : { $gte: r, $lt: r + 1 };
      }
    }

    if (entityType === 'worker') {
      query.workerId = { $ne: null };
    } else if (entityType === 'vendor') {
      query.vendorId = { $ne: null };
    }

    if (vendorId) query.vendorId = vendorId;
    if (serviceId) query.serviceId = serviceId;
    if (userId) query.userId = userId;

    const trimmedSearch = typeof search === 'string' ? search.trim() : '';
    if (trimmedSearch) {
      const regex = new RegExp(trimmedSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const User = require('../../models/User');
      const Vendor = require('../../models/Vendor');
      const Worker = require('../../models/Worker');

      const [matchedUsers, matchedVendors, matchedWorkers, matchedBookings] = await Promise.all([
        User.find({ $or: [{ name: regex }, { phone: regex }] }).select('_id').lean(),
        Vendor.find({ $or: [{ businessName: regex }, { name: regex }, { phone: regex }] }).select('_id').lean(),
        Worker.find({ $or: [{ name: regex }, { phone: regex }] }).select('_id').lean(),
        Booking.find({ bookingNumber: regex }).select('_id').lean()
      ]);

      query.$or = [
        { review: regex },
        { tags: regex },
        ...(matchedUsers.length ? [{ userId: { $in: matchedUsers.map((u) => u._id) } }] : []),
        ...(matchedVendors.length ? [{ vendorId: { $in: matchedVendors.map((v) => v._id) } }] : []),
        ...(matchedWorkers.length ? [{ workerId: { $in: matchedWorkers.map((w) => w._id) } }] : []),
        ...(matchedBookings.length ? [{ bookingId: { $in: matchedBookings.map((b) => b._id) } }] : [])
      ];
    }

    // Auto-migration: If no reviews exist in Review model, check Booking model
    const reviewCount = await Review.countDocuments();
    if (reviewCount === 0) {
      const bookingsWithReviews = await Booking.find({
        rating: { $exists: true, $ne: null }
      });

      if (bookingsWithReviews.length > 0) {
        const reviewsToCreate = bookingsWithReviews.map(booking => ({
          bookingId: booking._id,
          userId: booking.userId,
          serviceId: booking.serviceId,
          vendorId: booking.vendorId,
          workerId: booking.workerId,
          rating: booking.rating,
          scores: booking.reviewScores || null,
          tags: Array.isArray(booking.reviewTags) ? booking.reviewTags : [],
          review: booking.review || '',
          images: booking.reviewImages || [],
          status: 'active',
          createdAt: booking.reviewedAt || booking.updatedAt
        }));

        await Review.insertMany(reviewsToCreate, { ordered: false }).catch(err => {
          console.error('Error during auto-migration of reviews:', err);
        });
      }
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
    const skip = (pageNum - 1) * limitNum;

    const [reviews, total] = await Promise.all([
      Review.find(query)
        .populate('userId', 'name phone email profilePhoto')
        .populate('vendorId', 'businessName name phone')
        .populate('serviceId', 'title iconUrl')
        .populate('workerId', 'name phone')
        .populate('bookingId', 'bookingNumber status')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum),
      Review.countDocuments(query)
    ]);

    res.status(200).json({
      success: true,
      data: reviews,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        pages: Math.max(1, Math.ceil(total / limitNum))
      }
    });
  } catch (error) {
    console.error('Get all reviews error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch reviews'
    });
  }
};

/**
 * Update review status (active, hidden, deleted)
 */
exports.updateReviewStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!/^[0-9a-fA-F]{24}$/.test(String(id))) {
      return res.status(404).json({
        success: false,
        message: 'Review not found'
      });
    }

    if (!['active', 'hidden', 'deleted'].includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid status'
      });
    }

    const review = await Review.findByIdAndUpdate(
      id,
      { status },
      { new: true }
    );

    if (!review) {
      return res.status(404).json({
        success: false,
        message: 'Review not found'
      });
    }

    // Helper to recalculate entity rating from active reviews
    const recalculateEntityRating = async (Model, queryField, entityId) => {
      if (!entityId) return;
      const activeReviews = await Review.find({ [queryField]: entityId, status: 'active' });
      const totalReviews = activeReviews.length;
      const avgRating = totalReviews > 0
        ? parseFloat((activeReviews.reduce((sum, r) => sum + r.rating, 0) / totalReviews).toFixed(2))
        : 0;

      await Model.findByIdAndUpdate(entityId, {
        rating: avgRating,
        totalReviews: totalReviews
      });
    };

    if (review.vendorId) {
      const Vendor = require('../../models/Vendor');
      await recalculateEntityRating(Vendor, 'vendorId', review.vendorId);
    }
    if (review.workerId) {
      const Worker = require('../../models/Worker');
      await recalculateEntityRating(Worker, 'workerId', review.workerId);
    }
    if (review.serviceId) {
      const VendorEquipment = require('../../models/VendorEquipment');
      await recalculateEntityRating(VendorEquipment, 'equipmentId', review.equipmentId);
    }

    res.status(200).json({
      success: true,
      message: `Review status updated to ${status}`,
      data: review
    });
  } catch (error) {
    console.error('Update review status error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update review status'
    });
  }
};

/**
 * Get review statistics
 */
exports.getReviewStats = async (req, res) => {
  try {
    const stats = await Review.aggregate([
      { $match: { status: { $ne: 'deleted' } } },
      {
        $group: {
          _id: null,
          averageRating: { $avg: '$rating' },
          totalReviews: { $sum: 1 },
          star5: { $sum: { $cond: [{ $gte: ['$rating', 5] }, 1, 0] } },
          star4: { $sum: { $cond: [{ $and: [{ $gte: ['$rating', 4] }, { $lt: ['$rating', 5] }] }, 1, 0] } },
          star3: { $sum: { $cond: [{ $and: [{ $gte: ['$rating', 3] }, { $lt: ['$rating', 4] }] }, 1, 0] } },
          star2: { $sum: { $cond: [{ $and: [{ $gte: ['$rating', 2] }, { $lt: ['$rating', 3] }] }, 1, 0] } },
          star1: { $sum: { $cond: [{ $lt: ['$rating', 2] }, 1, 0] } },
        }
      }
    ]);

    const statusStats = await Review.aggregate([
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 }
        }
      }
    ]);

    res.status(200).json({
      success: true,
      stats: stats[0] || { averageRating: 0, totalReviews: 0, star5: 0, star4: 0, star3: 0, star2: 0, star1: 0 },
      statusStats
    });
  } catch (error) {
    console.error('Get review stats error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch review statistics'
    });
  }
};
