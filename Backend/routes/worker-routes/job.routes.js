const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const { authenticate } = require('../../middleware/authMiddleware');
const { isWorker } = require('../../middleware/roleMiddleware');
const {
  getAssignedJobs,
  getJobById,
  acceptJob,
  updateJobStatus,
  startJob,
  completeJob,
  addWorkerNotes,
  verifyVisit,
  workerReachedLocation,
  respondToJob,
  startMachineryWork,
  completeMachineryWork
} = require('../../controllers/bookingControllers/workerBookingController');
// Cash collection has one implementation (atomic claim, advance-aware, idempotent): the shared booking cash flow
const { confirmCashCollection } = require('../../controllers/bookingControllers/cashCollectionController');
const tc = require('../../controllers/bookingControllers/trackingController');

// Validation rules
const updateStatusValidation = [
  body('status').isIn(['in_progress', 'completed'])
    .withMessage('Invalid status')
];

const respondValidation = [
  body('status').isIn(['ACCEPTED', 'REJECTED']).withMessage('Invalid status')
];

const addNotesValidation = [
  body('notes').trim().notEmpty().withMessage('Notes are required')
];

// Routes
router.get('/jobs', authenticate, isWorker, getAssignedJobs);
router.get('/jobs/:id', authenticate, isWorker, getJobById);
router.get('/jobs/:id/tracking', authenticate, isWorker, tc.getTrackingSnapshot);
router.put('/jobs/:id/accept', authenticate, isWorker, acceptJob);
router.put('/jobs/:id/respond', authenticate, isWorker, respondValidation, respondToJob);
router.put('/jobs/:id/status', authenticate, isWorker, updateStatusValidation, updateJobStatus);
router.post('/jobs/:id/start', authenticate, isWorker, tc.workerStartJourney);
router.post('/jobs/:id/start-journey', authenticate, isWorker, tc.workerStartJourney);
router.post('/jobs/:id/reached', authenticate, isWorker, tc.workerReachedLocation);
router.post('/jobs/:id/visit/verify', authenticate, isWorker, tc.workerVerifyVisitOtp);
router.post('/jobs/:id/complete', authenticate, isWorker, tc.workerCompleteJob);
router.post('/jobs/:id/machinery/start', authenticate, isWorker, startMachineryWork);
router.post('/jobs/:id/machinery/complete', authenticate, isWorker, completeMachineryWork);
router.post('/jobs/:id/payment/collect', authenticate, isWorker, confirmCashCollection);
router.post('/jobs/:id/notes', authenticate, isWorker, addNotesValidation, addWorkerNotes);

module.exports = router;
