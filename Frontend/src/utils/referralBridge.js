import flutterBridge from './flutterBridge';
import { savePendingReferral } from './referralStorage';

/**
 * Lets the mobile app hand the web layer a referral code, three ways (any one is enough):
 *  1. window.setAgroyiltReferral('AGRO12345')          the app runs this with evaluateJavascript
 *  2. window.dispatchEvent(new CustomEvent('agroyilt:referral', { detail: 'AGRO12345' }))
 *  3. a native handler named "getReferralCode" that returns { success: true, code: 'AGRO12345' } (the Play install referrer
 *     or the code from the opened /r/CODE link); asked once on every start
 * The code is only stored; the signup form picks it up and checks it with the server like any typed code.
 */
export const initReferralBridge = () => {
  if (typeof window === 'undefined' || window.__agroyiltReferralReady) return;
  window.__agroyiltReferralReady = true;

  window.setAgroyiltReferral = (code) => savePendingReferral(code);
  window.addEventListener('agroyilt:referral', (e) => savePendingReferral(e?.detail));

  if (flutterBridge.isFlutter || window.flutter_inappwebview) {
    flutterBridge.callHandler('getReferralCode')
      .then((res) => { if (res?.success && res.code) savePendingReferral(res.code); })
      .catch(() => { /* the app has no such handler yet */ });
  }
};
