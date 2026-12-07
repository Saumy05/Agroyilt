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

const recordAdminCollectedFee = async ({ account, role, method, adminId, reference }) => {
  const cfg = await RegistrationFeeConfig.findOne({ role, isActive: true }).sort({ createdAt: -1 });
  const amount = Number(cfg?.amount) || 0;
  if (amount <= 0) return { collected: false, amount: 0 };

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

module.exports = { uploadAdminProfilePhoto, recordAdminCollectedFee, feeInputProblem };
