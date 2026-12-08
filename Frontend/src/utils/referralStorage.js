const savedKey = (role) => `signup_referral_${role || 'default'}`;

/**
 * Safely extracts and normalizes a referral code from text, URL path, or query params.
 * Handles cases where sharing or copying merged adjacent text (e.g. "AGROU8Y52JOINAGROYILT-INDIASSMAR" -> "AGROU8Y52").
 */
export const extractReferralCode = (raw) => {
  if (!raw) return '';
  const text = String(raw).trim();

  // 1. Direct standard AgroYilt format: AGRO + 5 alphanumeric characters (e.g. AGROU8Y52)
  const standardMatch = text.match(/\b(AGRO[A-Z0-9]{5})\b/i) || text.match(/^(AGRO[A-Z0-9]{5})/i);
  if (standardMatch) {
    return standardMatch[1].toUpperCase();
  }

  // 2. Loose match for AGRO codes: AGRO + 4-10 characters before boundary
  const looseMatch = text.match(/^(AGRO[A-Z0-9]{4,10})/i);
  if (looseMatch) {
    return looseMatch[1].toUpperCase();
  }

  // 3. Fallback: clean first token up to 16 characters
  const token = text.split(/[\s/?#&]/)[0];
  return token.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 16);
};

const PENDING_KEY = 'pending_referral';
const PENDING_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A code that arrived from outside the signup form (the app's Play install referrer, or a /r/CODE link opened in the app).
 * Kept on the device for 30 days so it is still there when the person finally reaches signup, and removed once they sign up.
 */
export const savePendingReferral = (raw) => {
  const code = extractReferralCode(raw);
  if (!code || code.length < 4) return '';
  try { localStorage.setItem(PENDING_KEY, JSON.stringify({ code, at: Date.now() })); } catch (e) { /* storage unavailable */ }
  return code;
};

export const readPendingReferral = () => {
  try {
    const saved = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
    if (!saved?.code) return '';
    if (Date.now() - Number(saved.at || 0) > PENDING_TTL_MS) {
      localStorage.removeItem(PENDING_KEY);
      return '';
    }
    return saved.code;
  } catch (e) { return ''; }
};

export const clearPendingReferral = () => {
  try { localStorage.removeItem(PENDING_KEY); } catch (e) { /* storage unavailable */ }
};

/** Referral code typed on a signup form, kept for the session so it survives a visit to Terms / Privacy; falls back to a pending one from the app */
export const readSavedReferral = (role) => {
  try { return sessionStorage.getItem(savedKey(role)) || readPendingReferral(); } catch (e) { return readPendingReferral(); }
};

export const saveReferral = (role, code) => {
  try {
    const clean = extractReferralCode(code);
    if (clean) sessionStorage.setItem(savedKey(role), clean);
    else sessionStorage.removeItem(savedKey(role));
  } catch (e) { /* storage unavailable */ }
};

/** Call after a successful signup so the next one starts with an empty referral field */
export const clearSavedReferral = (role) => {
  saveReferral(role, '');
  clearPendingReferral();
};
