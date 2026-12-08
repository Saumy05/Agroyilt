const RegistrationFeeConfig = require('../models/RegistrationFeeConfig');
const RegistrationFeePayment = require('../models/RegistrationFeePayment');
const cloudinaryService = require('./cloudinaryService');

const ROLE_MODEL = { USER: 'User', VENDOR: 'Vendor', WORKER: 'Worker' };

/**
 * Profile photo sent by the admin add form as a base64 data URL.
 * Returns the hosted URL, or null when no photo was sent. Throws a message-carrying error when
 * the image is not valid, so the controller can answer 400 before creating the account.
 */
const uploadAdminProfilePhoto = async (photo, folder) => {
  if (!photo || typeof photo !== 'string') return null;
  if (!photo.startsWith('data:image/')) {
    const e = new Error('Profile photo must be an image');
    e.status = 400;
    throw e;
  }
  const up = await cloudinaryService.uploadFile(photo, { folder, resource_type: 'image' });
  if (!up.success) {
    const e = new Error('Could not upload the profile photo. Please try again.');
    e.status = 400;
    throw e;
  }
  return up.url;
};

/**
 * The admin collected the registration fee in person (cash or UPI/online outside the app) while
 * adding the account. Records a PAID RegistrationFeePayment and flips the account to PAID so the
 * person is not asked to pay again at first login. No-op when the fee is currently free (the
 * account is auto-activated on first login anyway). Returns { collected, amount }.
 */
/** Check the fee fields BEFORE the account is created: an online fee needs the payment reference. Returns an error text or ''. */
const feeInputProblem = (body = {}) => {
  if (!body.feeCollected) return '';
  if (body.feeMethod === 'online' && String(body.feeReference || '').trim().length < 4) {
    return 'Enter the UPI / transaction reference for the online fee';
  }
  return '';
};

const recordAdminCollectedFee = async ({ account, role, method, adminId, reference, qr = null }) => {
  const cfg = await RegistrationFeeConfig.findOne({ role, isActive: true }).sort({ createdAt: -1 });
  const amount = Number(cfg?.amount) || 0;
  if (amount <= 0) return { collected: false, amount: 0 };

  // Paid by the Razorpay QR: Razorpay already confirmed it, so there is nothing to type and no cash to hand over.
  // Claim it first so one payment can only ever buy one registration.
  if (method === 'qr') {
    if (!qr) throw new Error('No QR payment to record');
    const claimed = await require('./registrationFeeQrService').claim(qr, account._id);
    if (!claimed) throw new Error('That QR payment was already used');
    const payment = await RegistrationFeePayment.create({
      accountId: account._id, roleModel: ROLE_MODEL[role], role, mobileNumberNormalized: account.phone || '',
      payerName: account.name || '', payerPhone: account.phone || '', payerEmail: account.email || '', businessName: account.businessName || '',
      status: 'PAID', amount: claimed.amount, currency: claimed.currency || 'INR', feeVersion: claimed.feeVersion ?? cfg.version,
      paidAt: claimed.paidAt || new Date(), paymentMethod: 'admin_qr', collectedByAdmin: adminId || null,
      gatewayOrderId: claimed.razorpayQrId, gatewayPaymentId: claimed.gatewayPaymentId, adminPaymentReference: claimed.gatewayPaymentId || '', depositStatus: null
    });
    account.registrationFeeStatus = 'PAID';
    account.registrationFeeAmount = claimed.amount;
    account.registrationFeeVersion = claimed.feeVersion ?? cfg.version;
    account.registrationFeePaymentId = payment._id;
    await account.save();
    return { collected: true, amount: claimed.amount };
  }

  const payment = await RegistrationFeePayment.create({
    accountId: account._id,
    roleModel: ROLE_MODEL[role],
    role,
    mobileNumberNormalized: account.phone,
    payerName: account.name || '',
    payerPhone: account.phone || '',
    payerEmail: account.email || '',
    businessName: account.businessName || '',
    status: 'PAID',
    amount,
    currency: cfg.currency || 'INR',
    feeVersion: cfg.version,
    paidAt: new Date(),
    paymentMethod: method === 'online' ? 'admin_online' : 'admin_cash',
    collectedByAdmin: adminId || null,
    adminPaymentReference: method === 'online' ? String(reference || '').trim().slice(0, 60) : '',
    depositStatus: method === 'online' ? null : 'HELD'
  });

  account.registrationFeeStatus = 'PAID';
  account.registrationFeeAmount = amount;
  account.registrationFeeVersion = cfg.version;
  account.registrationFeePaymentId = payment._id;
  await account.save();
  return { collected: true, amount };
};

/**
 * Everything to check about the fee BEFORE the account is created.
 *   qr      the Razorpay QR must be PAID, this admin's, for this phone and not used yet
 *   cash    needs the "fees.collectCash" permission (super admin always)
 *   online  typing a reference by hand is a super-admin fallback only; everyone else uses the QR
 * Returns { problem: { status, message } | null, qr: the checked QR | null }.
 */
const feeCollectionCheck = async ({ admin, body = {}, role, phone }) => {
  if (!body.feeCollected) return { problem: null, qr: null };
  const isSuper = admin?.role === 'super_admin';
  const method = body.feeMethod;

  if (method === 'qr') {
    try {
      const qr = await require('./registrationFeeQrService').checkUsable({ admin, qrId: body.feeQrId, role, phone });
      return { problem: null, qr };
    } catch (e) {
      return { problem: { status: e.status || 500, message: e.status ? e.message : 'Could not check the QR payment.' }, qr: null };
    }
  }
  if (method === 'cash') {
    if (!isSuper && !admin?.permissions?.['fees.collectCash']) {
      return { problem: { status: 403, message: 'You are not allowed to take the registration fee in cash. Use the payment QR instead.' }, qr: null };
    }
    // Cash limit: the admin must hand over what they hold before taking more
    const fee = await require('./registrationFeeQrService').feeFor(role);
    const limitMsg = await require('../utils/fieldCashLimit').cashLimitProblem(admin, fee.amount);
    if (limitMsg) return { problem: { status: 403, message: limitMsg, code: 'CASH_LIMIT' }, qr: null };
    return { problem: null, qr: null };
  }
  if (method === 'online') {
    if (!isSuper) {
      return { problem: { status: 403, message: 'Online fees are taken through the payment QR. Show the QR and wait for the payment.' }, qr: null };
    }
    const bad = feeInputProblem(body);
    return { problem: bad ? { status: 400, message: bad } : null, qr: null };
  }
  return { problem: { status: 400, message: 'Choose how the registration fee was collected.' }, qr: null };
};

/**
 * A login PIN (MPIN) the admin sets for the person while adding them. Checked BEFORE the account is created.
 * Only allowed when the person's phone was really verified by OTP (a skipped OTP is not enough): the PIN then belongs to
 * someone we know holds that number. They can change it any time, and "Forgot PIN" resets it by OTP.
 * Returns { problem: { status, message } | null, mpin: string | null }.
 */
const adminMpinCheck = ({ body = {}, phoneCheck, allowed = true }) => {
  const mpin = body.mpin === undefined || body.mpin === null ? '' : String(body.mpin);
  if (!mpin) return { problem: null, mpin: null };
  if (!allowed) return { problem: { status: 400, message: 'A login PIN cannot be set for this account.' }, mpin: null };
  const mpinService = require('../utils/mpinService');
  if (!mpinService.validateMpinFormat(mpin)) return { problem: { status: 400, message: 'The PIN must be exactly 4 digits.' }, mpin: null };
  if (body.confirmMpin !== undefined && String(body.confirmMpin) !== mpin) return { problem: { status: 400, message: 'The two PIN entries do not match.' }, mpin: null };
  if (/^(\d)\1{3}$/.test(mpin) || ['0123', '1234', '2345', '3456', '4567', '5678', '6789', '9876', '8765', '7654', '6543', '5432', '4321', '3210'].includes(mpin)) {
    return { problem: { status: 400, message: 'That PIN is too easy to guess. Choose another one.' }, mpin: null };
  }
  if (!phoneCheck || phoneCheck.skipped) {
    return { problem: { status: 400, message: 'Verify the phone number with the OTP before setting a PIN. When the OTP is skipped the person sets their own PIN at first login.' }, mpin: null };
  }
  return { problem: null, mpin };
};

/** After the account exists. The PIN is hashed like any other MPIN; the person is not asked to set one at first login. */
const applyAdminMpin = async (account, mpin) => {
  if (!mpin) return false;
  await require('../utils/mpinService').setMpin(account, mpin);
  return true;
};

/**
 * An ID-card photo (e.g. Aadhaar front/back) sent by the admin form as a base64 data URL (image or PDF).
 * Returns the hosted URL, or null when none was sent. Throws a message-carrying 400 error for a bad file.
 */
const uploadAdminDocument = async (doc, folder, label = 'Document') => {
  if (!doc || typeof doc !== 'string') return null;
  if (/^https?:\/\//i.test(doc)) return doc; // already hosted
  if (!/^data:(image\/|application\/pdf)/.test(doc)) {
    const e = new Error(`${label} must be a photo or a PDF`);
    e.status = 400;
    throw e;
  }
  const up = await cloudinaryService.uploadFile(doc, { folder });
  if (!up.success) {
    const e = new Error(`Could not upload the ${label.toLowerCase()}. Please try again.`);
    e.status = 400;
    throw e;
  }
  return up.url;
};

module.exports = { adminMpinCheck, applyAdminMpin, uploadAdminDocument, uploadAdminProfilePhoto, recordAdminCollectedFee, feeInputProblem, feeCollectionCheck };
