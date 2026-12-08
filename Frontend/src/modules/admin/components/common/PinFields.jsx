import React, { useState } from 'react';
import { FiLock, FiEye, FiEyeOff } from 'react-icons/fi';

/**
 * Optional login PIN for the person being added. Shown only after their phone was verified by OTP
 * (the server refuses a PIN when the OTP was skipped). value holds `mpin` and `confirmMpin`.
 * With a PIN set they log in with mobile number + PIN straight away; without one they use the OTP and set their own PIN.
 * "Forgot PIN" on the login screen resets it by OTP, so a forgotten PIN is never a dead end.
 */
const PinFields = ({ value, onChange }) => {
  const [show, setShow] = useState(false);
  const phone = String(value.phone || '').replace(/\D/g, '').slice(-10);
  const verified = Boolean(value.phoneVerifyToken) && value.phoneVerifiedFor === phone && phone.length === 10;
  if (!verified) return null;

  const set = (key) => (e) => onChange({ ...value, [key]: e.target.value.replace(/\D/g, '').slice(0, 4) });
  const mpin = value.mpin || '';
  const confirm = value.confirmMpin || '';
  const mismatch = confirm.length === 4 && mpin.length === 4 && mpin !== confirm;

  return (
    <div className="p-3 rounded-xl border border-gray-200 bg-gray-50/70 space-y-2">
      <div className="flex items-center gap-1.5 text-xs font-bold text-gray-800"><FiLock className="w-3.5 h-3.5" /> Login PIN (optional)</div>
      <p className="text-[11px] text-gray-500">
        Set a 4-digit PIN now so they can log in with their mobile number and this PIN. Tell it to them. If they forget it, "Forgot PIN" on the login screen resets it with an OTP.
        Leave empty to let them set their own PIN at first login.
      </p>
      <div className="grid grid-cols-2 gap-2">
        <div className="relative">
          <input
            type={show ? 'text' : 'password'} inputMode="numeric" maxLength={4} autoComplete="new-password"
            value={mpin} onChange={set('mpin')} placeholder="4-digit PIN"
            className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm tracking-widest font-mono focus:outline-none focus:border-blue-500"
          />
        </div>
        <div className="relative">
          <input
            type={show ? 'text' : 'password'} inputMode="numeric" maxLength={4} autoComplete="new-password"
            value={confirm} onChange={set('confirmMpin')} placeholder="Confirm PIN"
            className={`w-full px-3 py-2 border rounded-lg text-sm tracking-widest font-mono focus:outline-none ${mismatch ? 'border-red-400 bg-red-50/30' : 'border-gray-200 focus:border-blue-500'}`}
          />
          <button type="button" onClick={() => setShow((s) => !s)} className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600" title={show ? 'Hide' : 'Show'}>
            {show ? <FiEyeOff className="w-4 h-4" /> : <FiEye className="w-4 h-4" />}
          </button>
        </div>
      </div>
      {mismatch && <p className="text-[11px] text-red-600 font-medium">The two PINs do not match.</p>}
      {mpin.length > 0 && mpin.length < 4 && <p className="text-[11px] text-gray-500">The PIN must be 4 digits.</p>}
    </div>
  );
};

export default PinFields;
