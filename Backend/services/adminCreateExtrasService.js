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

module.exports = { uploadAdminProfilePhoto, recordAdminCollectedFee, feeInputProblem, feeCollectionCheck };
