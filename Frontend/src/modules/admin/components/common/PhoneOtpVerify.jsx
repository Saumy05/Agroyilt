import React, { useState, useEffect, useRef } from 'react';
import { FiSend, FiCheckCircle, FiShield } from 'react-icons/fi';
import { toastManager } from '../../../../utils/toastManager';
import authStorage from '../../../../utils/authStorage';
import { sendRegistrationOtp, verifyRegistrationOtp } from '../../services/registrationOtpService';

/**
 * "Send OTP / Verify" block for the add farmer / worker / vendor forms.
 * The code goes to the NEW person's phone. The form object (value) keeps the result:
 * phoneVerifyToken + phoneVerifiedFor, which the add request must carry. Changing the number clears it.
 * Super admin can skip with a reason (shown as a small link).
 *
 * Props: role ('USER' | 'WORKER' | 'VENDOR'), value (the form object, must hold `phone`), onChange (its setter).
 */
const PhoneOtpVerify = ({ role, value, onChange }) => {
  const isSuper = (authStorage.getUserData('admin') || {}).role === 'super_admin';
  const phone = String(value.phone || '').replace(/\D/g, '').slice(0, 10);
  const phoneOk = /^[6-9]\d{9}$/.test(phone);
  const verified = Boolean(value.phoneVerifyToken) && value.phoneVerifiedFor === phone;

  const [sentTo, setSentTo] = useState('');   // the number the current code went to
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useState(0);        // resend countdown
  const [error, setError] = useState('');
  const lastPhone = useRef(phone);

  // Changing the number throws away the code and the verification
  useEffect(() => {
    if (lastPhone.current === phone) return;
    lastPhone.current = phone;
    setSentTo(''); setCode(''); setError(''); setWait(0);
    if (value.phoneVerifyToken) onChange((p) => ({ ...p, phoneVerifyToken: '', phoneVerifiedFor: '' }));
  }, [phone]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (wait <= 0) return undefined;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  const send = async () => {
    try {
      setBusy(true); setError('');
      const res = await sendRegistrationOtp(phone, role);
      setSentTo(phone); setCode(''); setWait(res.resendInSeconds || 30);
      toastManager.success('Code sent to +91 ' + phone);
    } catch (e) {
      const msg = e?.response?.data?.message || e?.message || 'Could not send the code';
      setError(msg);
      if (e?.response?.data?.retryAfter) setWait(e.response.data.retryAfter);
    } finally { setBusy(false); }
  };

  const verify = async () => {
    try {
      setBusy(true); setError('');
      const res = await verifyRegistrationOtp(phone, role, code);
      onChange((p) => ({ ...p, phoneVerifyToken: res.verifyToken, phoneVerifiedFor: phone }));
      toastManager.success('Phone number verified');
    } catch (e) {
      setError(e?.response?.data?.message || e?.message || 'Could not verify the code');
    } finally { setBusy(false); }
  };

  if (isSuper && value.skipOtp) {
    return (
      <div className="p-3 rounded-lg border border-amber-200 bg-amber-50 space-y-2">
        <p className="text-xs font-semibold text-amber-800 flex items-center gap-1"><FiShield /> Skipping phone verification (super admin)</p>
        <input value={value.skipOtpReason} onChange={(e) => onChange((p) => ({ ...p, skipOtpReason: e.target.value }))} maxLength={200}
          placeholder="Reason (required, saved in the audit log)" className="w-full px-3 py-2 border border-amber-200 rounded-lg text-sm bg-white" />
        <button type="button" onClick={() => onChange((p) => ({ ...p, skipOtp: false, skipOtpReason: '' }))} className="text-xs text-amber-800 underline">Verify with OTP instead</button>
      </div>
    );
  }

  const codeSent = sentTo === phone && !verified;
  return (
    <div className={`p-3 rounded-lg border space-y-2 ${verified ? 'border-green-200 bg-green-50' : 'border-gray-200 bg-gray-50'}`}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold text-gray-700">Verify phone number *</p>
        {verified && <span className="text-xs font-semibold text-green-700 flex items-center gap-1"><FiCheckCircle /> Verified +91 {phone}</span>}
      </div>

      {!verified && (
        <>
          <p className="text-[11px] text-gray-500">We send a 6-digit code to this person's phone. Ask them to read it out, then enter it here.</p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={send} disabled={!phoneOk || busy || wait > 0}
              className="px-3 py-2 bg-blue-600 text-white rounded-lg text-xs font-semibold hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5">
              <FiSend className="w-3.5 h-3.5" /> {codeSent ? (wait > 0 ? `Resend in ${wait}s` : 'Resend OTP') : 'Send OTP'}
            </button>
            {codeSent && (
              <>
                <input inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (code.length === 6 && !busy) verify(); } }}
                  placeholder="6-digit code" className="w-32 px-3 py-2 border border-gray-300 rounded-lg text-sm tracking-widest font-mono text-center" />
                <button type="button" onClick={verify} disabled={code.length !== 6 || busy}
                  className="px-3 py-2 bg-green-600 text-white rounded-lg text-xs font-semibold hover:bg-green-700 disabled:opacity-50 disabled:cursor-not-allowed">
                  Verify
                </button>
              </>
            )}
          </div>
          {!phoneOk && phone.length > 0 && <p className="text-[11px] text-amber-600">Enter a valid 10-digit number first.</p>}
        </>
      )}
      {error && <p className="text-xs text-red-600 font-medium">{error}</p>}
      {isSuper && !verified && (
        <button type="button" onClick={() => onChange((p) => ({ ...p, skipOtp: true }))} className="text-[11px] text-gray-500 underline">Skip verification (super admin)</button>
      )}
    </div>
  );
};

export default PhoneOtpVerify;
