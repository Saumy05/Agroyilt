'use strict';

/**
 * Cash-hold limit for field admins (Site Managers).
 * A field admin collects registration fees in cash and must hand that cash to the company.
 * The limit caps how much cash one admin may hold at a time. The global default sits in
 * Settings.fieldCashHoldLimit; Admin.cashHoldLimit overrides it for one person (null = use the default, 0 = no limit).
 * Super admin is never limited.
 */

const mongoose = require('mongoose');
const Settings = require('../models/Settings');
const RegistrationFeePayment = require('../models/RegistrationFeePayment');

const HELD_FILTER = { status: 'PAID', paymentMethod: 'admin_cash', depositStatus: { $ne: 'DEPOSITED' } };
const toId = (v) => new mongoose.Types.ObjectId(String(v));
const money = (v) => Math.round((Number(v) || 0) * 100) / 100;

/** Cash this admin holds right now (collected in cash, not yet handed over). */
const getHeldCash = async (adminId) => {
  const rows = await RegistrationFeePayment.aggregate([
    { $match: { ...HELD_FILTER, collectedByAdmin: toId(adminId) } },
    { $group: { _id: null, total: { $sum: '$amount' } } }
  ]);
  return money(rows[0]?.total);
};

/** The limit that applies to this admin: { limit (0 = none), source: 'admin' | 'global' | 'none' }. */
const getLimitFor = async (admin) => {
  if (!admin || admin.role === 'super_admin') return { limit: 0, source: 'none' };
  if (admin.cashHoldLimit !== null && admin.cashHoldLimit !== undefined) {
    const own = Math.max(0, Number(admin.cashHoldLimit) || 0);
    return { limit: own, source: own > 0 ? 'admin' : 'none' };
  }
  const s = await Settings.findOne({ type: 'global' }).select('fieldCashHoldLimit').lean();
  const g = Math.max(0, Number(s?.fieldCashHoldLimit) || 0);
  return { limit: g, source: g > 0 ? 'global' : 'none' };
};

/** { limit, source, held, room } — room is how much more cash they may take (null when there is no limit). */
const getCashState = async (admin) => {
  const { limit, source } = await getLimitFor(admin);
  const held = await getHeldCash(admin._id);
  return { limit, source, held, room: limit > 0 ? Math.max(0, money(limit - held)) : null };
};

/**
 * Before taking `amount` more cash. Returns an error text, or '' when it is fine.
 * Online QR fees never come here: that money goes straight to the company.
 */
const cashLimitProblem = async (admin, amount) => {
  const st = await getCashState(admin);
  if (!(st.limit > 0)) return '';
  if (money(st.held + Number(amount || 0)) <= st.limit) return '';
  return `Cash limit reached. You are holding ₹${st.held} and your limit is ₹${st.limit}. `
    + 'Pay the cash you hold online from "Field Collections" first, or take this fee through the payment QR.';
};

module.exports = { getHeldCash, getLimitFor, getCashState, cashLimitProblem, HELD_FILTER };
