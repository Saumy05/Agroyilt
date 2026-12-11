'use strict';
/**
 * Personal details of an admin (mobile, photo, address, ID proof, emergency contact, joining date).
 * Every new admin needs a mobile number. Someone who can collect cash ("field staff": the cash-fee permission, or a
 * role that is limited to an area such as Site Manager) also needs a photo, address and ID proof.
 * Only the last 4 characters of an ID number are kept.
 */

const ID_TYPES = ['aadhaar', 'pan'];
const IMAGE_URI = /^data:image\/(jpeg|jpg|png|webp);base64,/;
const MAX_IMAGE_CHARS = 3 * 1024 * 1024; // about 2 MB of picture

const isFieldStaff = ({ role, permissions, areaRole }) =>
  role !== 'super_admin' && Boolean(permissions?.['fees.collectCash'] || areaRole?.requiresArea);

/** 10-digit Indian mobile, or null when the text is not one. */
const cleanPhone = (value) => {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
};

const text = (v, max) => String(v ?? '').trim().slice(0, max);

/**
 * Check what the form sent. A field that was not sent (or sent empty) is left as it is, so a saved detail is never wiped.
 * @returns {{ error: string } | { phone?: string, kyc: object, photoImage: string|null, idProofImage: string|null, idProofBackImage: string|null }}
 */
const parsePersonal = (input = {}, existingKyc = {}) => {
  const out = { kyc: {}, photoImage: null, idProofImage: null, idProofBackImage: null };

  if (text(input.phone, 20)) {
    const phone = cleanPhone(input.phone);
    if (!phone) return { error: 'Enter a valid 10-digit mobile number' };
    out.phone = phone;
  }
  if (text(input.address, 500)) out.kyc.address = text(input.address, 500);
  if (text(input.emergencyName, 80)) out.kyc.emergencyName = text(input.emergencyName, 80);
  if (text(input.emergencyPhone, 20)) {
    const phone = cleanPhone(input.emergencyPhone);
    if (!phone) return { error: 'Enter a valid 10-digit emergency contact number' };
    out.kyc.emergencyPhone = phone;
  }
  if (input.joiningDate) {
    const date = new Date(input.joiningDate);
    if (Number.isNaN(date.getTime())) return { error: 'Joining date is not a valid date' };
    out.kyc.joiningDate = date;
  }

  const type = text(input.idProofType, 20).toLowerCase();
  const number = text(input.idNumber, 20).replace(/[\s-]/g, '').toUpperCase();
  if (type && !ID_TYPES.includes(type)) return { error: 'ID proof must be Aadhaar or PAN' };
  if (number) {
    if (!type) return { error: 'Choose the ID proof type' };
    if (type === 'aadhaar' && !/^\d{12}$/.test(number)) return { error: 'Aadhaar number must be 12 digits' };
    if (type === 'pan' && !/^[A-Z]{5}\d{4}[A-Z]$/.test(number)) return { error: 'PAN must look like ABCDE1234F' };
    out.kyc.idProofType = type;
    out.kyc.idLast4 = number.slice(-4);
  } else if (type && type !== (existingKyc?.idProofType || '')) {
    return { error: 'Enter the ID number' };
  }

  for (const field of ['photoImage', 'idProofImage', 'idProofBackImage']) {
    const image = input[field];
    if (!image) continue;
    if (typeof image !== 'string' || !IMAGE_URI.test(image)) return { error: 'Photos must be JPG, PNG or WEBP images' };
    if (image.length > MAX_IMAGE_CHARS) return { error: 'Photo is too large. Choose one under 2 MB.' };
    out[field] = image;
  }
  return out;
};

/** What is still missing for this admin, as readable names. */
const missingDetails = ({ phone, profilePhoto, kyc }, fieldStaff) => {
  const missing = [];
  if (!phone) missing.push('Mobile number');
  if (!fieldStaff) return missing;
  if (!profilePhoto) missing.push('Photo');
  if (!kyc?.address) missing.push('Address');
  if (!kyc?.idProofType || !kyc?.idLast4) missing.push('ID number');
  if (!kyc?.idProofFile?.publicId) missing.push('ID proof photo');
  return missing;
};

/** What may leave the server: never the storage id of the ID document. */
const publicKyc = (kyc) => ({
  address: kyc?.address || '',
  idProofType: kyc?.idProofType || '',
  idLast4: kyc?.idLast4 || '',
  hasIdProof: Boolean(kyc?.idProofFile?.publicId),
  hasIdProofBack: Boolean(kyc?.idProofBackFile?.publicId),
  emergencyName: kyc?.emergencyName || '',
  emergencyPhone: kyc?.emergencyPhone || '',
  joiningDate: kyc?.joiningDate || null
});

module.exports = { ID_TYPES, isFieldStaff, cleanPhone, parsePersonal, missingDetails, publicKyc };
