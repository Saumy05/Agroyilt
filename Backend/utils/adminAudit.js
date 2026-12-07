'use strict';

/**
 * One place for admin audit entries. Fills in the admin's name / email / role from the admin id (or from req.user),
 * and never throws: a failed log write must not undo or block the money action that already happened.
 */
const AdminAuditLog = require('../models/AdminAuditLog');
const Admin = require('../models/Admin');

const auditAdmin = async ({ req = null, adminId = null, action, module = 'SETTLEMENT', targetId = null, targetModel = null, targetName = null, description, metadata = null }) => {
  try {
    const id = adminId || req?.user?._id || req?.user?.id || null;
    let admin = req?.user && (req.user.email || req.user.name) ? req.user : null;
    if (!admin && id) admin = await Admin.findById(id).select('name email role').lean().catch(() => null);
    await AdminAuditLog.log({
      adminId: id,
      adminName: admin?.name || 'Admin',
      adminEmail: admin?.email || 'unknown',
      adminRole: admin?.role || 'admin',
      action,
      module,
      targetId,
      targetModel,
      targetName,
      description,
      metadata,
      ipAddress: req ? (req.ip || req.connection?.remoteAddress || null) : null,
      userAgent: req?.headers?.['user-agent'] || null
    });
  } catch (e) {
    console.error('[adminAudit] failed to write audit entry:', e.message);
  }
};

module.exports = { auditAdmin };
