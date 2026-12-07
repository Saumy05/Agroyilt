const express = require('express');
const router = express.Router();
const { authenticate } = require('../../middleware/authMiddleware');
const { isAdmin, isSuperAdmin } = require('../../middleware/roleMiddleware');
const { getSummary, getLedger, markDeposited } = require('../../controllers/adminControllers/fieldCollectionController');

/**
 * Registration fees collected by admins (Site Managers) while adding people.
 * Base: /api/admin/field-collections
 */
router.use(authenticate, isAdmin);

router.get('/', isSuperAdmin, getSummary);
router.get('/:adminId', getLedger);                              // "me" = own ledger; others: super admin only (checked inside)
router.post('/:adminId/deposit', isSuperAdmin, markDeposited);

module.exports = router;
