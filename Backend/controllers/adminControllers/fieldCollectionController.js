const mongoose = require('mongoose');
const Admin = require('../../models/Admin');
const AdminAuditLog = require('../../models/AdminAuditLog');
const AdminCashDeposit = require('../../models/AdminCashDeposit');
const RegistrationFeePayment = require('../../models/RegistrationFeePayment');
const Settings = require('../../models/Settings');
const cashLimit = require('../../utils/fieldCashLimit');
const depositService = require('../../services/fieldCashDepositService');

/**
 * Field collections: the registration fees admins (Site Managers) collected while adding farmers, workers and vendors.
 * Cash has to be handed to the company; online fees already went to the platform.
 *
 * Super admin: sees every admin, marks cash as received.
 * Any other admin: sees only their own ledger (read only).
 */

const isSuper = (admin) => admin?.role === 'super_admin';
const HELD = { $ne: 'DEPOSITED' };
const toId = (v) => new mongoose.Types.ObjectId(String(v));
const num = (v) => Math.round((Number(v) || 0) * 100) / 100;

// GET /api/admin/field-collections   (super admin: one row per admin who ever collected a fee)
const getSummary = async (req, res) => {
  try {
    const rows = await RegistrationFeePayment.aggregate([
      { $match: { collectedByAdmin: { $ne: null }, status: 'PAID' } },
      {
        $group: {
          _id: '$collectedByAdmin',
          count: { $sum: 1 },
          total: { $sum: '$amount' },
          cashTotal: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'admin_cash'] }, '$amount', 0] } },
          onlineTotal: { $sum: { $cond: [{ $in: ['$paymentMethod', ['admin_online', 'admin_qr']] }, '$amount', 0] } },
          cashHeld: { $sum: { $cond: [{ $and: [{ $eq: ['$paymentMethod', 'admin_cash'] }, { $ne: ['$depositStatus', 'DEPOSITED'] }] }, '$amount', 0] } },
          heldCount: { $sum: { $cond: [{ $and: [{ $eq: ['$paymentMethod', 'admin_cash'] }, { $ne: ['$depositStatus', 'DEPOSITED'] }] }, 1, 0] } },
          lastCollectedAt: { $max: '$paidAt' }
        }
      }
    ]);
    const admins = await Admin.find({ _id: { $in: rows.map((r) => r._id) } })
      .select('name email role isActive scopeType stateName districtName subDistrictName cashHoldLimit').lean();
    const globalLimit = Math.max(0, Number((await Settings.findOne({ type: 'global' }).select('fieldCashHoldLimit').lean())?.fieldCashHoldLimit) || 0);
    const byId = Object.fromEntries(admins.map((a) => [String(a._id), a]));

    const data = rows.map((r) => {
      const a = byId[String(r._id)] || {};
      const own = a.cashHoldLimit !== null && a.cashHoldLimit !== undefined;
      const limit = own ? Math.max(0, Number(a.cashHoldLimit) || 0) : globalLimit;
      return {
        adminId: r._id,
        cashLimit: limit, cashLimitIsOwn: own, overLimit: limit > 0 && num(r.cashHeld) >= limit,
        name: a.name || 'Removed admin', email: a.email || '', isActive: a.isActive !== false,
        scopeType: a.scopeType, area: a.subDistrictName || a.districtName || a.stateName || '',
        count: r.count, total: num(r.total), cashTotal: num(r.cashTotal), onlineTotal: num(r.onlineTotal),
        cashHeld: num(r.cashHeld), heldCount: r.heldCount, cashDeposited: num(r.cashTotal - r.cashHeld),
        lastCollectedAt: r.lastCollectedAt
      };
    }).sort((x, y) => y.cashHeld - x.cashHeld);

    res.json({
      success: true,
      data,
      totals: {
        collected: num(data.reduce((s, r) => s + r.total, 0)),
        cashHeld: num(data.reduce((s, r) => s + r.cashHeld, 0)),
        cashDeposited: num(data.reduce((s, r) => s + r.cashDeposited, 0)),
        online: num(data.reduce((s, r) => s + r.onlineTotal, 0))
      }
    });
  } catch (error) {
    console.error('[fieldCollections.summary]', error);
    res.status(500).json({ success: false, message: 'Failed to load collections' });
  }
};

// GET /api/admin/field-collections/:adminId   (use "me" for your own)
const getLedger = async (req, res) => {
  try {
    const adminId = req.params.adminId === 'me' ? String(req.user._id) : req.params.adminId;
    if (!mongoose.isValidObjectId(adminId)) return res.status(404).json({ success: false, message: 'Admin not found' });
    if (!isSuper(req.user) && adminId !== String(req.user._id)) {
      return res.status(403).json({ success: false, message: 'You can only see your own collections.' });
    }

    const { method, deposit, from, to, page = 1, limit = 25 } = req.query;
    const match = { collectedByAdmin: toId(adminId), status: 'PAID' };
    if (method === 'cash') match.paymentMethod = 'admin_cash';
    if (method === 'online') match.paymentMethod = { $in: ['admin_online', 'admin_qr'] };
    if (deposit === 'held') { match.paymentMethod = 'admin_cash'; match.depositStatus = HELD; }
    if (deposit === 'deposited') { match.paymentMethod = 'admin_cash'; match.depositStatus = 'DEPOSITED'; }
    if (from || to) {
      match.paidAt = {};
      if (from) match.paidAt.$gte = new Date(from);
      if (to) { const t = new Date(to); t.setHours(23, 59, 59, 999); match.paidAt.$lte = t; }
    }

    const lim = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
    const pageNo = Math.max(1, parseInt(page, 10) || 1);
    const skip = (pageNo - 1) * lim;
    const base = { collectedByAdmin: toId(adminId), status: 'PAID' };

    const [admin, rows, total, totalsRow, deposits] = await Promise.all([
      Admin.findById(adminId).select('name email role isActive scopeType stateName districtName subDistrictName').lean(),
      RegistrationFeePayment.find(match).sort({ paidAt: -1 }).skip(skip).limit(lim)
        .select('role payerName payerPhone businessName amount paymentMethod paidAt depositStatus cashDepositId adminPaymentReference').lean(),
      RegistrationFeePayment.countDocuments(match),
      RegistrationFeePayment.aggregate([
        { $match: base },
        {
          $group: {
            _id: null,
            count: { $sum: 1 }, total: { $sum: '$amount' },
            cashTotal: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'admin_cash'] }, '$amount', 0] } },
            onlineTotal: { $sum: { $cond: [{ $in: ['$paymentMethod', ['admin_online', 'admin_qr']] }, '$amount', 0] } },
            cashHeld: { $sum: { $cond: [{ $and: [{ $eq: ['$paymentMethod', 'admin_cash'] }, { $ne: ['$depositStatus', 'DEPOSITED'] }] }, '$amount', 0] } }
          }
        }
      ]),
      AdminCashDeposit.find({ adminId }).sort({ receivedAt: -1 }).limit(50).populate('receivedBy', 'name').lean()
    ]);
    if (!admin) return res.status(404).json({ success: false, message: 'Admin not found' });
    const t = totalsRow[0] || {};
    const cash = await cashLimit.getCashState(await Admin.findById(adminId).select('role cashHoldLimit').lean().then((a) => ({ ...a, _id: adminId })));

    res.json({
      success: true,
      admin,
      totals: {
        count: t.count || 0, total: num(t.total), cashTotal: num(t.cashTotal), onlineTotal: num(t.onlineTotal),
        cashHeld: num(t.cashHeld), cashDeposited: num((t.cashTotal || 0) - (t.cashHeld || 0))
      },
      cash,
      rows,
      deposits,
      pagination: { total, page: pageNo, limit: lim, pages: Math.ceil(total / lim) }
    });
  } catch (error) {
    console.error('[fieldCollections.ledger]', error);
    res.status(500).json({ success: false, message: 'Failed to load collections' });
  }
};

// POST /api/admin/field-collections/:adminId/deposit   (super admin)  body: { feeIds?: [], reference, note }
// Marks the cash fees as handed over. With no feeIds it settles everything still held.
const markDeposited = async (req, res) => {
  try {
    const { adminId } = req.params;
    if (!mongoose.isValidObjectId(adminId)) return res.status(404).json({ success: false, message: 'Admin not found' });
    const collector = await Admin.findById(adminId).select('name email').lean();
    if (!collector) return res.status(404).json({ success: false, message: 'Admin not found' });

    const filter = { collectedByAdmin: toId(adminId), status: 'PAID', paymentMethod: 'admin_cash', depositStatus: HELD };
    if (Array.isArray(req.body.feeIds) && req.body.feeIds.length) {
      if (!req.body.feeIds.every((id) => mongoose.isValidObjectId(id))) return res.status(400).json({ success: false, message: 'Invalid fee selection' });
      filter._id = { $in: req.body.feeIds.map(toId) };
    }
    const fees = await RegistrationFeePayment.find(filter).select('amount').lean();
    if (!fees.length) return res.status(400).json({ success: false, message: 'There is no cash held to mark as deposited.' });

    const amount = num(fees.reduce((s, f) => s + (Number(f.amount) || 0), 0));
    const deposit = await AdminCashDeposit.create({
      adminId, amount, feeCount: fees.length, feeIds: fees.map((f) => f._id),
      reference: String(req.body.reference || '').trim(), note: String(req.body.note || '').trim(),
      receivedBy: req.user._id
    });

    // Only rows still held are switched, so two people pressing the button cannot count a fee twice
    const done = await RegistrationFeePayment.updateMany(
      { _id: { $in: fees.map((f) => f._id) }, depositStatus: HELD },
      { $set: { depositStatus: 'DEPOSITED', cashDepositId: deposit._id } }
    );
    if (done.modifiedCount !== fees.length) {
      await RegistrationFeePayment.updateMany({ cashDepositId: deposit._id }, { $set: { depositStatus: 'HELD', cashDepositId: null } });
      await deposit.deleteOne();
      return res.status(409).json({ success: false, message: 'Some of this cash was just marked by someone else. Refresh and try again.' });
    }

    AdminAuditLog.log({
      adminId: req.user._id, adminName: req.user.name, adminEmail: req.user.email, adminRole: req.user.role,
      action: 'MARK_CASH_DEPOSITED', module: 'PAYMENT', targetId: collector._id, targetModel: 'Admin', targetName: collector.name,
      description: `Received ₹${amount} cash (${fees.length} registration fee${fees.length > 1 ? 's' : ''}) from ${collector.name}${deposit.reference ? `, ref ${deposit.reference}` : ''}`,
      metadata: { depositId: deposit._id, amount, feeCount: fees.length }, req
    }).catch((e) => console.warn('[AuditLog] Error:', e.message));

    res.status(201).json({ success: true, message: `₹${amount} marked as received from ${collector.name}`, data: deposit });
  } catch (error) {
    console.error('[fieldCollections.deposit]', error);
    res.status(500).json({ success: false, message: 'Failed to mark cash as deposited' });
  }
};

// POST /api/admin/field-collections/me/pay/initiate   (the admin pays the cash they hold, online)
const payInitiate = async (req, res) => {
  try {
    const data = await depositService.initiate(req.user);
    res.status(201).json({ success: true, data });
  } catch (e) {
    if (!e.status) console.error('[fieldCollections.payInitiate]', e);
    res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Could not start the payment.' });
  }
};

// POST /api/admin/field-collections/me/pay/verify   body: Razorpay's order id, payment id, signature
const payVerify = async (req, res) => {
  try {
    const out = await depositService.verify(req.user, req.body || {});
    res.json({ success: true, message: 'Payment received. Your cash is now cleared.', data: { already: !!out.already } });
  } catch (e) {
    if (!e.status) console.error('[fieldCollections.payVerify]', e);
    res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Could not confirm the payment.' });
  }
};

module.exports = { getSummary, getLedger, markDeposited, payInitiate, payVerify };
