export const EMPTY_PHOTO_FEE = { profilePhoto: '', feeCollected: false, feeMethod: 'cash' };

/** The request fields to spread into the add payload (fee fields only matter when a fee is due). */
export const photoFeePayload = (v, feeDue) => ({
  profilePhoto: v.profilePhoto || undefined,
  feeCollected: feeDue ? Boolean(v.feeCollected) : undefined,
  feeMethod: feeDue && v.feeCollected ? v.feeMethod : undefined
});
