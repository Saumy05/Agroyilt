const express = require('express');
const router = express.Router();
const equipmentController = require('../../controllers/adminControllers/equipmentController');
const { authenticate } = require('../../middleware/authMiddleware');
const { isAdmin, requirePermission, requireAnyPermission } = require('../../middleware/roleMiddleware');

// Protected admin-only routes
router.use(authenticate);
router.use(isAdmin);

router.get('/', requireAnyPermission('machinery.approvals.view', 'machinery.view'), equipmentController.getAllEquipment);
router.patch('/:id/status', requirePermission('machinery.approvals.manage'), equipmentController.equipmentScopeGuard, equipmentController.updateEquipmentStatus);
router.patch('/:id/requested-implements/:reqId', requirePermission('machinery.approvals.manage'), equipmentController.equipmentScopeGuard, equipmentController.reviewRequestedImplement);
router.put('/:id', requirePermission('machinery.edit'), equipmentController.equipmentScopeGuard, equipmentController.updateEquipment);
router.delete('/:id', requirePermission('machinery.delete'), equipmentController.equipmentScopeGuard, equipmentController.deleteEquipment);
router.patch('/:id/restore', requirePermission('machinery.delete'), equipmentController.equipmentScopeGuard, equipmentController.restoreEquipment);
router.put('/:id/restore', requirePermission('machinery.delete'), equipmentController.equipmentScopeGuard, equipmentController.restoreEquipment);

module.exports = router;
