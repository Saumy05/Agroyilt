// Phone-OTP fields live in the same form object as the photo and fee, so the three add forms reset and submit them together.
export const EMPTY_PHOTO_FEE = {
  profilePhoto: '', feeCollected: false, feeMethod: 'qr', feeReference: '', feeQrId: '', feeQrPaid: false,
  phoneVerifyToken: '', phoneVerifiedFor: '', skipOtp: false, skipOtpReason: ''
};

/** The request fields to spread into the add payload (fee fields only matter when a fee is due). */
export const photoFeePayload = (v, feeDue) => ({
  profilePhoto: v.profilePhoto || undefined,
  feeCollected: feeDue ? Boolean(v.feeCollected) : undefined,
  feeMethod: feeDue && v.feeCollected ? v.feeMethod : undefined,
  feeQrId: feeDue && v.feeCollected && v.feeMethod === 'qr' ? v.feeQrId : undefined,
  feeReference: feeDue && v.feeCollected && v.feeMethod === 'online' ? (v.feeReference || '').trim() : undefined,
  phoneVerifyToken: v.skipOtp ? undefined : (v.phoneVerifyToken || undefined),
  skipOtp: v.skipOtp ? true : undefined,
  skipOtpReason: v.skipOtp ? (v.skipOtpReason || '').trim() : undefined
});

/** True when the number in the form has been checked with an OTP (or a super admin chose to skip with a reason). */
export const isPhoneOtpReady = (v, isSuperAdmin) => {
  if (isSuperAdmin && v.skipOtp) return (v.skipOtpReason || '').trim().length >= 3;
  const phone = String(v.phone || '').replace(/\D/g, '').slice(-10);
  return Boolean(v.phoneVerifyToken) && v.phoneVerifiedFor === phone && phone.length === 10;
};

/** False while the admin chose the QR for the fee but Razorpay has not confirmed the payment yet (Add stays disabled). */
export const isFeeReady = (v, feeDue) => !(feeDue && v.feeCollected && v.feeMethod === 'qr' && !v.feeQrPaid);
