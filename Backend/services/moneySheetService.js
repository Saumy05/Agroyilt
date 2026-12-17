'use strict';

/**
 * One source for every money card in admin Payments: a card's figure is the sum of the rows its sheet shows, so the
 * two can never disagree. Add a card by adding an entry to CARDS.
 *
 * Revenue (what the company keeps) comes from the record that holds it:
 *   vendor commission  VendorBill (company revenue less GST); a completed vendor booking with no bill uses the payout rule
 *   worker commission  IndWorkerAssignment (settled jobs, plus cash days already collected on an unfinished daily job);
 *                      older worker bookings with no assignment use the commission stored on the booking
 *   platform fees      ledger rows (cash jobs, penalties) + the fee inside online / wallet / QR worker payments
 *   registration fees  RegistrationFeePayment
 *   land lease         ledger 'commission' rows with no vendor or worker
 */

const Transaction = require('../models/Transaction');
const VendorBill = require('../models/VendorBill');
const RegistrationFeePayment = require('../models/RegistrationFeePayment');
const Withdrawal = require('../models/Withdrawal');
const Settlement = require('../models/Settlement');
const Settings = require('../models/Settings');
const Booking = require('../models/Booking');
const User = require('../models/User');
const Vendor = require('../models/Vendor');
const Worker = require('../models/Worker');
const Wallet = require('../models/Wallet');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
const IndWorkerExtension = require('../models/IndWorkerExtension');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const { getDateRangeFilter } = require('./financialAnalyticsService');
const { getPlatformEarning, getVendorEarning } = require('../utils/vendorPayout');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const total = (rows) => rows.reduce((sum, r) => sum + Math.round((Number(r.amount) || 0) * 100), 0) / 100;
const PAID = ['success', 'paid', 'SUCCESS', 'PAID'];
const DEAD_REQUEST = ['cancelled', 'expired', 'rejected'];
const OPEN_WITHDRAWALS = ['PENDING', 'ADMIN_ACCEPTED', 'PROCESSING', 'pending', 'approved'];

/** Everything a card needs, read at most once per request. */
const createContext = (filters = {}) => {
  const { timeFilter = 'all', startDate, endDate, role = 'all' } = filters;
  const { dateQuery } = getDateRangeFilter(timeFilter, startDate, endDate);
  const wanted = role === 'user' || role === 'farmer' ? 'farmer' : (role === 'vendor' || role === 'worker' ? role : null);
  const cache = new Map();
  const once = (key, load) => {
    // Promise.resolve runs a Mongoose query once; the query object itself cannot be awaited twice
    if (!cache.has(key)) cache.set(key, Promise.resolve(load()));
    return cache.get(key);
  };
  const inPeriod = (date) => !dateQuery || Boolean(date
    && (!dateQuery.$gte || new Date(date) >= dateQuery.$gte)
    && (!dateQuery.$lte || new Date(date) <= dateQuery.$lte));
  return { once, inPeriod, role: wanted };
};

const partyOfTx = (t) => (t.vendorId ? 'vendor' : t.workerId ? 'worker' : t.userId ? 'farmer' : 'platform');

const row = ({ id, date, party = 'platform', partyId = null, name = '', phone = '', kind, detail = '', booking = '', method = '', amount }) =>
  ({ id: String(id), date, party, partyId: partyId ? String(partyId) : null, name, phone, kind, detail, booking, method, amount: round2(amount) });

/** Period and role filters, newest first. */
const select = (ctx, rows) => rows
  .filter(r => ctx.inPeriod(r.date) && (!ctx.role || r.party === ctx.role))
  .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));

/** Fills in names for rows that only carry an account id. */
const withNames = async (rows) => {
  const models = { farmer: User, vendor: Vendor, worker: Worker };
  for (const [party, Model] of Object.entries(models)) {
    const ids = [...new Set(rows.filter(r => r.party === party && r.partyId && !r.name).map(r => r.partyId))];
    if (!ids.length) continue;
    const docs = await Model.find({ _id: { $in: ids } }).select('name businessName phone').lean();
    const byId = new Map(docs.map(d => [String(d._id), d]));
    for (const r of rows) {
      const d = r.party === party && !r.name && byId.get(r.partyId);
      if (d) { r.name = d.businessName || d.name || ''; r.phone = d.phone || ''; }
    }
  }
  return rows;
};

// ── sources ──────────────────────────────────────────────────────────────────────────────────────
const ledgerRows = (ctx) => ctx.once('ledger', () => Transaction.find({ status: 'completed' })
  .populate('bookingId', 'bookingNumber').lean());

const fromTx = (t, kind, extra = {}) => {
  const party = partyOfTx(t);
  return row({
    id: t._id, date: t.createdAt, party, partyId: t.vendorId || t.workerId || t.userId, kind,
    detail: t.description, booking: t.bookingId?.bookingNumber || '', method: t.paymentMethod, amount: t.amount, ...extra
  });
};

const vendorBills = (ctx) => ctx.once('bills', async () => {
  const [paid, completed, settings] = await Promise.all([
    VendorBill.find({ status: 'paid' }).lean(),
    Booking.find({ status: { $in: ['completed', 'COMPLETED'] }, vendorId: { $ne: null } }).lean(),
    Settings.findOne({ type: 'global' }).lean()
  ]);
  const billed = new Set(paid.map(b => String(b.bookingId)));
  const others = await VendorBill.find({ bookingId: { $in: completed.filter(b => !billed.has(String(b._id))).map(b => b._id) } }).lean();
  const otherByBooking = new Map(others.map(b => [String(b.bookingId), b]));
  const bookings = await Booking.find({ _id: { $in: paid.map(b => b.bookingId) } }).select('bookingNumber serviceName createdAt paymentMethod').lean();
  const bookingById = new Map(bookings.map(b => [String(b._id), b]));

  const entry = (id, bill, booking, vendorId, date) => ({
    id, vendorId, date, bill,
    booking: booking?.bookingNumber || '', detail: booking?.serviceName || 'Booking', method: booking?.paymentMethod || '',
    platform: getPlatformEarning(bill, booking, settings), vendor: getVendorEarning(bill, booking, settings), gst: Number(bill?.totalGST) || 0
  });
  return [
    ...paid.map(bill => {
      const b = bookingById.get(String(bill.bookingId));
      return entry(bill._id, bill, b, bill.vendorId, bill.paidAt || b?.createdAt || bill.createdAt);
    }),
    ...completed.filter(b => !billed.has(String(b._id))).map(b => entry(b._id, otherByBooking.get(String(b._id)), b, b.vendorId, b.createdAt))
  ];
});

const billRows = async (ctx, kind, field) => (await vendorBills(ctx))
  .filter(b => b[field])
  .map(b => row({ id: `${kind}_${b.id}`, date: b.date, party: 'vendor', partyId: b.vendorId, kind, detail: b.detail, booking: b.booking, method: b.method, amount: b[field] }));

const workerCommissionRows = (ctx) => ctx.once('workerCommission', async () => {
  const assignments = await IndWorkerAssignment.find({ $or: [{ settlementStatus: 'SETTLED' }, { 'cashDays.0': { $exists: true } }] })
    .select('workerId teamLeaderId parentRequestId bookingNumber settlementStatus settledAt commissionAmount isCashBooking paymentMethod cashDays createdAt').lean();
  const parents = await WorkerBookingRequest.find({ _id: { $in: assignments.map(a => a.parentRequestId) } }).select('workTitle bookingNumber paymentMethod').lean();
  const parentById = new Map(parents.map(p => [String(p._id), p]));

  const rows = [];
  for (const a of assignments) {
    const parent = parentById.get(String(a.parentRequestId));
    const base = {
      party: 'worker', partyId: a.workerId, kind: 'Worker commission', booking: a.bookingNumber || parent?.bookingNumber || '',
      method: a.isCashBooking || a.paymentMethod === 'cash' || parent?.paymentMethod === 'cash' ? 'cash' : 'online'
    };
    const title = parent?.workTitle || 'Farm work';
    if (a.settlementStatus === 'SETTLED') {
      if (a.commissionAmount) rows.push(row({ ...base, id: a._id, date: a.settledAt || a.createdAt, detail: title, amount: a.commissionAmount }));
      continue;
    }
    for (const day of a.cashDays || []) {
      if (day.status === 'DONE' && day.commission) rows.push(row({ ...base, id: `${a._id}_day${day.dayNumber}`, date: day.at, detail: `${title} (day ${day.dayNumber})`, amount: day.commission }));
    }
  }

  // older worker bookings that never had an assignment record
  const older = await Booking.find({ status: { $in: ['completed', 'COMPLETED'] }, vendorId: null, workerId: { $ne: null }, commissionAmount: { $gt: 0 } })
    .select('workerId workerRequestId bookingNumber serviceName commissionAmount paymentMethod completedAt createdAt').lean();
  if (older.length) {
    const linked = await IndWorkerAssignment.find({ $or: [{ legacyBookingId: { $in: older.map(b => b._id) } }, { parentRequestId: { $in: older.map(b => b.workerRequestId).filter(Boolean) } }] })
      .select('legacyBookingId parentRequestId workerId').lean();
    const covered = new Set(linked.flatMap(a => [String(a.legacyBookingId), `${a.parentRequestId}_${a.workerId}`]));
    for (const b of older) {
      if (covered.has(String(b._id)) || covered.has(`${b.workerRequestId}_${b.workerId}`)) continue;
      rows.push(row({ id: b._id, date: b.completedAt || b.createdAt, party: 'worker', partyId: b.workerId, kind: 'Worker commission', detail: b.serviceName, booking: b.bookingNumber, method: b.paymentMethod, amount: b.commissionAmount }));
    }
  }
  return rows;
});

/** The platform fee a farmer paid inside an online, wallet or QR payment for workers (cash fees are ledger rows). */
const paidWorkerFeeRows = (ctx) => ctx.once('onlineFees', async () => {
  const [requests, extensions, qrJobs] = await Promise.all([
    WorkerBookingRequest.find({ paymentMethod: { $ne: 'cash' }, paymentStatus: { $in: PAID }, status: { $nin: DEAD_REQUEST }, 'financialSnapshot.platformChargeAmount': { $gt: 0 } })
      .select('farmerId workTitle bookingNumber paymentMethod financialSnapshot.platformChargeAmount createdAt').lean(),
    IndWorkerExtension.find({ status: 'CONFIRMED', paymentMode: { $ne: 'cash' }, platformFeeAmount: { $gt: 0 } })
      .select('farmerId platformFeeAmount paidAt createdAt').lean(),
    IndWorkerAssignment.find({ 'qrPayment.status': 'COMPLETED' })
      .select('farmerId parentRequestId bookingNumber grossAmount travelCharge cashDays qrPayment createdAt').lean()
  ]);
  const fee = (extra) => row({ party: 'farmer', kind: 'Platform fee', method: 'online', ...extra });

  const cashParents = new Set((await WorkerBookingRequest.find({ _id: { $in: qrJobs.map(a => a.parentRequestId) }, paymentMethod: 'cash' }).select('_id').lean()).map(p => String(p._id)));
  return [
    ...requests.map(r => fee({ id: r._id, date: r.createdAt, partyId: r.farmerId, detail: r.workTitle, booking: r.bookingNumber || '', method: r.paymentMethod || 'online', amount: r.financialSnapshot.platformChargeAmount })),
    ...extensions.map(e => fee({ id: e._id, date: e.paidAt || e.createdAt, partyId: e.farmerId, detail: 'Extension of worker booking', amount: e.platformFeeAmount })),
    ...qrJobs.filter(a => cashParents.has(String(a.parentRequestId))).map(a => {
      const days = a.cashDays || [];
      const work = Math.max(0, (a.grossAmount || 0) - days.reduce((s, d) => s + (d.workerAmount || 0), 0));
      const travel = Math.max(0, (a.travelCharge || 0) - days.reduce((s, d) => s + (d.travelCharge || 0), 0));
      return fee({ id: `qr_${a._id}`, date: a.qrPayment.confirmedAt || a.createdAt, partyId: a.farmerId, detail: 'QR payment for worker job', booking: a.bookingNumber || '', method: 'qr_online', amount: Math.max(0, (a.qrPayment.amount || 0) - work - travel) });
    }).filter(r => r.amount > 0)
  ];
});

const registrationRows = (ctx) => ctx.once('registration', async () => (await RegistrationFeePayment.find({ status: 'PAID' }).lean())
  .map(f => row({
    id: f._id, date: f.paidAt || f.createdAt, party: f.role === 'USER' ? 'farmer' : f.role.toLowerCase(), partyId: f.accountId,
    name: f.businessName || f.payerName || '', phone: f.payerPhone || f.mobileNumberNormalized || '', kind: 'Registration fee',
    detail: 'Registration fee', method: f.paymentMethod || 'razorpay', amount: f.amount
  })));

const platformFeeRows = async (ctx) => (await ledgerRows(ctx))
  .filter(t => ['platform_fee', 'convenience_fee', 'penalty'].includes(t.type))
  .map(t => fromTx(t, t.type === 'penalty' ? 'Penalty' : 'Platform fee',
    // collected in cash by the worker, but it is the farmer's money
    t.metadata?.type === 'cash_collection_platform_fee' ? { party: 'farmer', partyId: null, name: 'Farmer (cash, collected by worker)' } : {}));

const leaseRows = async (ctx) => (await ledgerRows(ctx))
  .filter(t => t.type === 'commission' && !t.vendorId && !t.workerId)
  .map(t => fromTx(t, 'Land lease commission', { party: 'platform', partyId: null }));

// ── card rows ────────────────────────────────────────────────────────────────────────────────────
const sources = {
  vendorCommission: (ctx) => billRows(ctx, 'Vendor commission', 'platform'),
  workerCommission: workerCommissionRows,
  platformFees: async (ctx) => [...await platformFeeRows(ctx), ...await paidWorkerFeeRows(ctx)],
  registration: registrationRows,
  lease: leaseRows
};

const revenueRows = async (ctx) => {
  const parts = await Promise.all(Object.values(sources).map(load => load(ctx)));
  return select(ctx, parts.flat());
};
const of = async (ctx, ...names) => select(ctx, (await Promise.all(names.map(n => sources[n](ctx)))).flat());

const ledgerOf = async (ctx, keep, kind) => select(ctx, (await ledgerRows(ctx)).filter(keep).map(t => fromTx(t, kind)));
const refundRows = (ctx) => ledgerOf(ctx, t => t.type === 'refund', 'Refund');

const grossRows = async (ctx) => select(ctx, [
  ...(await ledgerRows(ctx))
    .filter(t => t.type === 'cash_collected' || t.type === 'ecommerce_full_payment' || (['payment', 'booking_payment'].includes(t.type) && t.userId))
    .map(t => fromTx(t, t.type === 'cash_collected' ? 'Cash collected' : 'Customer payment')),
  ...await registrationRows(ctx)
]);

/** Vendor wallets as of today: what each is owed, or owes. Open withdrawal requests are still owed. */
const vendorBalances = (ctx) => ctx.once('vendorBalances', async () => {
  const [vendors, open] = await Promise.all([
    Vendor.find({}).select('name businessName phone wallet').lean(),
    Withdrawal.find({ status: { $in: OPEN_WITHDRAWALS }, $or: [{ requesterModel: 'Vendor' }, { vendorId: { $ne: null } }] }).lean()
  ]);
  const owed = []; const owes = [];
  for (const v of vendors) {
    const net = round2((v.wallet?.earnings || 0) - (v.wallet?.dues || 0));
    const base = { party: 'vendor', partyId: v._id, name: v.businessName || v.name, phone: v.phone, date: null };
    if (net > 0) owed.push(row({ ...base, id: v._id, kind: 'Wallet balance', detail: `Earnings ₹${round2(v.wallet?.earnings)} − dues ₹${round2(v.wallet?.dues)}`, amount: net }));
    if (net < 0) owes.push(row({ ...base, id: v._id, kind: 'Dues', detail: `Dues ₹${round2(v.wallet?.dues)} − earnings ₹${round2(v.wallet?.earnings)}`, amount: -net }));
  }
  const byId = new Map(vendors.map(v => [String(v._id), v]));
  for (const w of open) {
    const v = byId.get(String(w.vendorId || w.requesterId));
    owed.push(row({ id: w._id, date: w.createdAt, party: 'vendor', partyId: v?._id, name: v?.businessName || v?.name || '', phone: v?.phone || '', kind: 'Withdrawal requested', detail: 'Waiting to be paid', amount: w.amount }));
  }
  return { owed, owes };
});

/** Workers the company owes today: wallet + requested withdrawals − dues (same rule as the worker report). */
const workersOwedRows = async () => {
  const [wallets, open] = await Promise.all([
    Wallet.find({ userModel: 'Worker', balance: { $gt: 0 } }).select('userId balance').lean(),
    Withdrawal.find({ requesterModel: 'Worker', status: { $in: OPEN_WITHDRAWALS } }).select('requesterId amount').lean()
  ]);
  const walletBy = new Map(wallets.map(w => [String(w.userId), w.balance]));
  const openBy = new Map();
  for (const w of open) openBy.set(String(w.requesterId), (openBy.get(String(w.requesterId)) || 0) + w.amount);
  const workers = await Worker.find({ $or: [{ 'wallet.balance': { $gt: 0 } }, { _id: { $in: [...walletBy.keys(), ...openBy.keys()] } }] })
    .select('name phone wallet outstandingDues').lean();
  return workers.map(w => {
    const balance = Math.max(walletBy.get(String(w._id)) || 0, w.wallet?.balance || 0);
    const requested = openBy.get(String(w._id)) || 0;
    const dues = w.outstandingDues || 0;
    return row({ id: w._id, date: null, party: 'worker', partyId: w._id, name: w.name, phone: w.phone, kind: 'Wallet balance',
      detail: `Wallet ₹${round2(balance)} + requested ₹${round2(requested)} − dues ₹${round2(dues)}`, amount: balance + requested - dues });
  }).filter(r => r.amount > 0).sort((a, b) => b.amount - a.amount);
};

const discountRows = async (ctx, keep) => select({ ...ctx, role: null }, (await Booking.find({ status: { $in: ['completed', 'COMPLETED'] }, discount: { $gt: 0 } })
  .select('userId bookingNumber serviceName discount discountFundedBy couponCode paymentMethod createdAt').lean())
  .filter(keep)
  .map(b => row({ id: b._id, date: b.createdAt, party: 'farmer', partyId: b.userId, kind: b.discountFundedBy === 'vendor' ? 'Vendor offer' : (b.couponCode ? 'Coupon' : 'Plan benefit'), detail: b.serviceName, booking: b.bookingNumber, method: b.paymentMethod, amount: b.discount })));

const card = (title, formula, rows) => ({ title, formula, rows });
const CARDS = {
  totalRevenue: card('Total revenue', 'Vendor commission + worker commission + platform fees + registration fees + land lease commission', revenueRows),
  totalRefunds: card('Refunds', 'Every completed refund', refundRows),
  netRevenue: card('Net revenue', 'Revenue rows minus refund rows (refunds are shown with a minus sign)',
    async (ctx) => select(ctx, [...await revenueRows(ctx), ...(await refundRows(ctx)).map(r => ({ ...r, amount: -r.amount }))])),
  grossCustomerPayments: card('Customer payments', 'Online, wallet and cash payments by customers + registration fees. This is not company revenue.', grossRows),
  totalPlatformFees: card('Platform fees', 'Platform fees and penalties + registration fees + land lease commission', (ctx) => of(ctx, 'platformFees', 'registration', 'lease')),
  vendorCommission: card('Vendor commission', 'Company share of each vendor bill, without GST', (ctx) => of(ctx, 'vendorCommission')),
  workerCommission: card('Worker commission', 'Commission on each finished worker job (and cash days already collected)', (ctx) => of(ctx, 'workerCommission')),
  totalCommission: card('Total commission', 'Vendor commission + worker commission + land lease commission', (ctx) => of(ctx, 'vendorCommission', 'workerCommission', 'lease')),
  userFarmerPlatformFees: card('Revenue from farmers', 'Platform fees and registration fees paid by farmers', (ctx) => revenueRows({ ...ctx, role: 'farmer' })),
  vendorPlatformFees: card('Revenue from vendors', 'Vendor commission and registration fees', (ctx) => revenueRows({ ...ctx, role: 'vendor' })),
  workerPlatformFees: card('Revenue from workers', 'Worker commission, registration fees and penalties', (ctx) => revenueRows({ ...ctx, role: 'worker' })),
  totalWithdrawals: card('Paid out', 'Completed withdrawals and payments recorded by admin', (ctx) => ledgerOf(ctx, t => t.type === 'withdrawal', 'Payout')),
  totalVendorEarningsCredited: card('Earnings credited to vendors', 'Money added to vendor wallets for bookings', (ctx) => ledgerOf(ctx, t => t.type === 'earnings_credit' && t.vendorId, 'Earning')),
  totalWorkerEarningsCredited: card('Earnings credited to worker wallets', 'Money added to worker and team leader wallets. Cash the worker kept is not included.',
    (ctx) => ledgerOf(ctx, t => ['earnings_credit', 'worker_payment'].includes(t.type) && t.workerId && !t.vendorId, 'Earning')),
  totalReferralRewards: card('Referral rewards', 'Completed referral rewards', (ctx) => ledgerOf(ctx, t => t.type === 'referral_reward', 'Referral reward')),
  workersOwed: card('Still owed to workers (today)', 'For each worker: wallet + requested withdrawals − dues. The date filter does not apply.', () => workersOwedRows()),
  vendorsOwed: card('Still owed to vendors (today)', 'For each vendor: earnings − dues, plus requested withdrawals. The date filter does not apply.', async (ctx) => (await vendorBalances(ctx)).owed),
  vendorsOwe: card('Vendors owe the company (today)', 'Vendors whose cash dues are more than their earnings. The date filter does not apply.', async (ctx) => (await vendorBalances(ctx)).owes),
  vendorBillEarnings: card('Vendor earnings', "Vendors' share of each bill", async (ctx) => select(ctx, await billRows(ctx, 'Vendor earning', 'vendor'))),
  gst: card('GST collected', 'GST on vendor bills + GST on registration fees', async (ctx) => select(ctx, [
    ...await billRows(ctx, 'GST on bill', 'gst'),
    ...(await RegistrationFeePayment.find({ status: 'PAID', gstAmount: { $gt: 0 } }).lean())
      .map(f => row({ id: `gst_${f._id}`, date: f.paidAt || f.createdAt, party: f.role === 'USER' ? 'farmer' : f.role.toLowerCase(), partyId: f.accountId, name: f.payerName, phone: f.payerPhone, kind: 'GST on registration fee', amount: f.gstAmount }))
  ])),
  tds: card('TDS deducted', 'TDS taken from completed withdrawals', async (ctx) => select(ctx, (await Withdrawal.find({ status: { $in: ['COMPLETED', 'completed'] }, tdsAmount: { $gt: 0 } }).lean())
    .map(w => row({ id: w._id, date: w.completedAt || w.createdAt, party: w.requesterModel === 'User' ? 'farmer' : String(w.requesterModel).toLowerCase(), partyId: w.requesterId, kind: 'TDS', detail: `On withdrawal of ₹${w.amount}`, amount: w.tdsAmount })))),
  settlementsReceived: card('Settlements received', 'Dues that vendors paid to the company', async (ctx) => select(ctx, (await Settlement.find({ status: { $in: ['approved', 'completed'] } }).lean())
    .map(s => row({ id: s._id, date: s.processedAt || s.createdAt, party: 'vendor', partyId: s.vendorId, kind: 'Settlement', detail: s.paymentReference || '', method: s.paymentMethod, amount: s.amount })))),
  platformDiscounts: card('Discounts paid by the platform', 'Coupons and plan benefits on completed bookings', (ctx) => discountRows(ctx, b => b.discountFundedBy !== 'vendor')),
  vendorDiscounts: card('Discounts paid by vendors', 'Vendor offers on completed bookings', (ctx) => discountRows(ctx, b => b.discountFundedBy === 'vendor'))
};

/** One card's sheet: the rows and their total. */
const getSheet = async (key, filters) => {
  const entry = Object.prototype.hasOwnProperty.call(CARDS, key) ? CARDS[key] : null;
  if (!entry) return null;
  const rows = await withNames(await entry.rows(createContext(filters)));
  return { key, title: entry.title, formula: entry.formula, count: rows.length, total: total(rows), rows: rows.map(({ partyId, ...r }) => r) };
};

/** Totals (and row counts) of several cards, from the same rows the sheets show. */
const getTotals = async (keys, filters) => {
  const ctx = createContext(filters);
  const entries = await Promise.all(keys.map(async (k) => {
    const rows = await CARDS[k].rows(ctx);
    return [k, { total: total(rows), count: rows.length }];
  }));
  return Object.fromEntries(entries);
};

module.exports = { getSheet, getTotals, CARDS };
