const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const { authenticate } = require('../../middleware/authMiddleware');
const { isAdmin, requireAnyPermission } = require('../../middleware/roleMiddleware');
const {
  getAllBookings,
  getBookingById,
  cancelBooking,
  getBookingAnalytics,
  addBookingSupportNote,
  openBookingDispute,
  resolveBookingIssue
} = require('../../controllers/bookingControllers/adminBookingController');

// Validation rules
const cancelBookingValidation = [
  body('cancellationReason').optional().trim()
];

// Routes
router.get('/bookings', authenticate, isAdmin, requireAnyPermission('bookings.view'), getAllBookings);
router.get('/bookings/analytics', authenticate, isAdmin, requireAnyPermission('bookings.view'), getBookingAnalytics);
router.get('/bookings/:id', authenticate, isAdmin, requireAnyPermission('bookings.view', 'disputes.view', 'support.view'), getBookingById);
router.post('/bookings/:id/cancel', authenticate, isAdmin, requireAnyPermission('bookings.cancel'), cancelBookingValidation, cancelBooking);
router.post('/bookings/:id/notes', authenticate, isAdmin, requireAnyPermission('bookings.view', 'disputes.view', 'support.reply'), addBookingSupportNote);
router.post('/bookings/:id/disputes', authenticate, isAdmin, requireAnyPermission('bookings.view', 'disputes.view', 'disputes.manage', 'support.reply'), openBookingDispute);
router.post('/bookings/:id/resolve', authenticate, isAdmin, requireAnyPermission('disputes.manage'), resolveBookingIssue);

module.exports = router;

