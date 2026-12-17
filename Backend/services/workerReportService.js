'use strict';

/**
 * Admin statement for one worker: registration fee, every job (who for, how much, online or cash, what the company
 * and the worker got), the money history and the one figure that matters: does the company owe the worker, or the
 * worker the company?
 *
 * The final figure is read from the wallet and dues themselves (the live balances), not re-added from the job rows,
 * so it always matches what withdrawals and dues payments use. The date filter limits jobs, totals and history only.
 */

const Worker = require('../models/Worker');
const Wallet = require('../models/Wallet');
const Booking = require('../models/Booking');
const Transaction = require('../models/Transaction');
const Withdrawal = require('../models/Withdrawal');
const RegistrationFeePayment = require('../models/RegistrationFeePayment');
const WorkerBookingRequest = require('../models/WorkerBookingRequest');
const IndWorkerAssignment = require('../models/IndWorkerAssignment');
require('../models/User');
const { isCashAssignment } = require('./workerSettlementService');
const { heldForLeader } = require('./memberPayoutService');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const sum = (rows, pick) => round2(rows.reduce((total, row) => total + (Number(pick(row)) || 0), 0));
const OPEN_WITHDRAWALS = ['PENDING', 'ADMIN_ACCEPTED', 'PROCESSING', 'pending', 'approved'];

/** "2026-12-16" means that whole day in India. */
const dayBound = (value, end) => {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(`${value}T${end ? '23:59:59.999' : '00:00:00.000'}+05:30`);
  return Number.isNaN(d.getTime()) ? null : d;
};

const inRange = (date, from, to) => (!from || (date && date >= from)) && (!to || (date && date <= to));

/** What the company owes the worker now, and the other way round. */
const getBalance = async (worker) => {
  const wallet = await Wallet.findOne({ userId: worker._id, userModel: 'Worker' }).sort({ _id: 1 }).lean();
  // some worker flows credit only the balance on the worker document: withdrawals use the higher of the two, so do we
  const walletBalance = round2(Math.max(0, Number(wallet?.balance) || 0, Number(worker.wallet?.balance) || 0));
  const openWithdrawals = await Withdrawal.find({ requesterId: worker._id, status: { $in: OPEN_WITHDRAWALS } }).select('amount').lean();
  const withdrawalRequested = sum(openWithdrawals, w => w.amount);
  const heldForMembers = round2(await heldForLeader(worker._id));
  const dues = round2(Math.max(0, Number(worker.outstandingDues) || 0));
  const net = round2(walletBalance + withdrawalRequested - dues);
  return {
    walletBalance,
    withdrawalRequested,
    heldForMembers,
    dues,
    net: Math.abs(net),
    direction: net > 0 ? 'COMPANY_PAYS' : net < 0 ? 'COMPANY_COLLECTS' : 'SETTLED',
    // the most an admin can record as paid to the worker right now
    payable: round2(Math.max(0, walletBalance - heldForMembers - dues))
  };
};

const assignmentJobs = async (worker, cashByAssignment) => {
  const rows = await IndWorkerAssignment.find({ $or: [{ workerId: worker._id }, { teamLeaderId: worker._id }] })
    .populate('farmerId', 'name phone')
    .populate('workerId', 'name')
    .sort({ createdAt: -1 })
    .lean();
  const parents = await WorkerBookingRequest.find({ _id: { $in: rows.map(a => a.parentRequestId) } })
    .select('workTitle scheduledDate paymentMethod paymentStatus bookingNumber').lean();
  const parentById = new Map(parents.map(p => [String(p._id), p]));
  const me = String(worker._id);

  return rows.map(a => {
    const parent = parentById.get(String(a.parentRequestId));
    const own = String(a.workerId?._id || a.workerId) === me;
    const cash = isCashAssignment(a, parent);
    const settled = a.settlementStatus === 'SETTLED';
    const cancelled = a.assignmentStatus === 'CANCELLED';
    const cashReceived = cashByAssignment.get(String(a._id)) || 0;
    return {
      id: String(a._id),
      date: a.workStartedAt || parent?.scheduledDate || a.createdAt,
      bookingNumber: a.bookingNumber || parent?.bookingNumber || null,
      work: parent?.workTitle || 'Farm work',
      farmerName: a.farmerId?.name || '—',
      farmerPhone: a.farmerId?.phone || '',
      // a team job this worker leads but did not work himself
      memberName: own ? null : (a.workerId?.name || 'Team member'),
      amount: round2(a.grossAmount),
      paymentMode: cash ? 'Cash' : (a.cashDays?.length ? 'Cash + Online' : 'Online'),
      commission: round2(a.commissionAmount),
      platformFee: round2(a.cashPlatformFee),
      workerShare: round2(a.netEarning),
      travelCharge: round2(a.travelCharge),
      cashReceived: round2(cashReceived),
      status: cancelled ? 'CANCELLED' : settled ? 'SETTLED' : 'OPEN',
      own,
      legacyBookingId: a.legacyBookingId ? String(a.legacyBookingId) : null
    };
  // a leader only sees a member's job when money from it passed through him
  }).filter(j => j.own || j.cashReceived > 0 || (j.paymentMode !== 'Online' && j.status !== 'CANCELLED'));
};

/** Older bookings with a worker but no assignment record (e.g. assigned by a vendor): no commission split is stored. */
const otherBookingJobs = async (worker, covered) => {
  const rows = await Booking.find({ workerId: worker._id, _id: { $nin: covered } })
    .populate('userId', 'name phone')
    .sort({ createdAt: -1 })
    .lean();
  return rows.map(b => ({
    id: String(b._id),
    date: b.startedAt || b.scheduledDate || b.createdAt,
    bookingNumber: b.bookingNumber || null,
    work: b.serviceName || 'Booking',
    farmerName: b.userId?.name || '—',
    farmerPhone: b.userId?.phone || '',
    memberName: null,
    amount: round2(b.finalAmount),
    paymentMode: /cash/i.test(b.paymentMethod || '') ? 'Cash' : 'Online',
    commission: null,
    platformFee: null,
    workerShare: null,
    travelCharge: 0,
    cashReceived: 0,
    status: String(b.status).toLowerCase() === 'cancelled' ? 'CANCELLED' : String(b.status).toLowerCase() === 'completed' ? 'SETTLED' : 'OPEN',
    own: true
  }));
};

const getWorkerReport = async (workerId, { from, to } = {}) => {
  const worker = await Worker.findById(workerId)
    .select('name phone workerType isOfflineMember registrationFeeStatus wallet outstandingDues createdAt address stateId stateName districtId districtName subDistrictId subDistrictName city addresses')
    .lean();
  if (!worker) return null;
  const start = dayBound(from, false);
  const end = dayBound(to, true);

  const [transactions, withdrawals, fees, balance] = await Promise.all([
    Transaction.find({ workerId: worker._id }).sort({ createdAt: -1 }).lean(),
    Withdrawal.find({ requesterId: worker._id }).sort({ createdAt: -1 }).lean(),
    RegistrationFeePayment.find({ accountId: worker._id, status: 'PAID' }).sort({ createdAt: -1 }).lean(),
    getBalance(worker)
  ]);

  const cashByAssignment = new Map();
  for (const t of transactions) {
    const key = t.type === 'cash_collected' && t.status === 'completed' && t.metadata?.assignmentId;
    if (key) cashByAssignment.set(key, round2((cashByAssignment.get(key) || 0) + t.amount));
  }

  const assigned = await assignmentJobs(worker, cashByAssignment);
  const covered = assigned.map(j => j.legacyBookingId).filter(Boolean);
  const jobs = [...assigned, ...await otherBookingJobs(worker, covered)]
    .filter(j => inRange(j.date && new Date(j.date), start, end))
    .sort((a, b) => new Date(b.date) - new Date(a.date))
    .map(({ legacyBookingId, ...j }) => j);

  const done = jobs.filter(j => j.status === 'SETTLED');
  const ownDone = done.filter(j => j.own);
  const cashRows = transactions.filter(t => t.type === 'cash_collected' && t.status === 'completed' && inRange(t.createdAt, start, end));

  return {
    worker: {
      id: String(worker._id), name: worker.name, phone: worker.phone, workerType: worker.workerType,
      isOfflineMember: Boolean(worker.isOfflineMember), joinedAt: worker.createdAt,
      registrationFeeStatus: worker.registrationFeeStatus || null
    },
    scopeDoc: worker,
    registrationFee: {
      paid: sum(fees, f => f.amount),
      payments: fees.map(f => ({ amount: round2(f.amount), date: f.paidAt || f.createdAt, reference: f.gatewayPaymentId || f.gatewayOrderId || '' }))
    },
    summary: {
      jobsDone: ownDone.length,
      bookingValue: sum(ownDone, j => j.amount),
      commission: sum(ownDone, j => j.commission),
      platformFee: sum(ownDone, j => j.platformFee),
      workerEarning: sum(ownDone, j => (j.workerShare || 0) + j.travelCharge),
      onlineJobs: ownDone.filter(j => j.paymentMode === 'Online').length,
      cashJobs: ownDone.filter(j => j.paymentMode !== 'Online').length,
      cashCollected: sum(cashRows, t => t.amount)
    },
    balance,
    jobs,
    history: transactions.filter(t => inRange(t.createdAt, start, end)).map(t => ({
      id: String(t._id), date: t.createdAt, type: t.type, description: t.description, amount: round2(t.amount),
      method: t.paymentMethod, status: t.status
    })),
    withdrawals: withdrawals.filter(w => inRange(w.createdAt, start, end)).map(w => ({
      id: String(w._id), date: w.createdAt, amount: round2(w.amount), status: w.status, reference: w.paymentReference || ''
    }))
  };
};

module.exports = { getWorkerReport, getBalance };
