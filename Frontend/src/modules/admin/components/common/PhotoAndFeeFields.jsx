import React, { useRef, useState, useEffect } from 'react';
import { FiCamera, FiX, FiCheckCircle, FiRefreshCw } from 'react-icons/fi';
import { useRegistrationFees } from './FeeAndLocation';
import api from '../../../../services/api';
import authStorage from '../../../../utils/authStorage';
import { useAdminAccessVersion } from '../../hooks/useAdminAccess';

// Shrink the picked photo so the add request stays small (profile photos never need full camera size).
const toResizedDataUrl = (file, max = 800) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the photo'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('That file is not a valid image'));
      img.onload = () => {
        const scale = Math.min(1, max / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });

/**
 * Profile photo + registration fee collection for the admin "Add Farmer / Worker / Vendor" forms.
 * role: 'USER' | 'WORKER' | 'VENDOR'. The fee box shows only while that role's fee is above ₹0.
 * value/onChange hold { profilePhoto, feeCollected, feeMethod, feeQrId, feeQrPaid }.
 * The fee is taken by Razorpay QR (confirmed by Razorpay, no typing), by cash (only admins with the
 * "Collect registration fee in cash" permission), or, for the super admin only, by a typed online reference.
 */
const QR_POLL_MS = 4000;

const FeeQrPanel = ({ role, value, onChange, amount, onError }) => {
  const [qr, setQr] = useState(null); // { id, imageUrl, expiresAt, status }
  const [busy, setBusy] = useState(false);
  const [left, setLeft] = useState(0);
  const phone = String(value.phone || '').replace(/\D/g, '').slice(-10);
  const phoneOk = phone.length === 10 || value.isOfflineMember;
  const qrForPhone = useRef(null);
  const valueRef = useRef(value);
  valueRef.current = value;

  const forget = () => { setQr(null); onChange({ ...valueRef.current, feeQrId: '', feeQrPaid: false }); };

  // The QR is for one phone number: changing the number makes it useless, so drop it
  useEffect(() => {
    if (qr && qrForPhone.current !== phone) forget();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone]);

  const show = async () => {
    if (!phoneOk) return onError?.('Enter the 10-digit mobile number first, the QR is made for that number');
    setBusy(true);
    try {
      const res = await api.post('/admin/registration-fee-qr', { role, phone: phone || undefined, name: value.name });
      qrForPhone.current = phone;
      setQr(res.data.data);
      onChange({ ...valueRef.current, feeQrId: res.data.data.id, feeQrPaid: res.data.data.status === 'PAID' });
    } catch (e) {
      onError?.(e.response?.data?.message || 'Could not create the payment QR');
    } finally {
      setBusy(false);
    }
  };

  const check = async () => {
    if (!qr) return;
    try {
      const res = await api.get(`/admin/registration-fee-qr/${qr.id}/status`);
      const d = res.data.data;
      setQr((q) => (q ? { ...q, ...d } : q));
      if (d.status === 'PAID') onChange({ ...valueRef.current, feeQrId: qr.id, feeQrPaid: true });
    } catch (e) { /* a missed poll is fine; the next one tries again */ }
  };

  // Poll Razorpay while the QR is waiting for payment; count the time left
  useEffect(() => {
    if (!qr || qr.status !== 'CREATED') return undefined;
    const poll = setInterval(check, QR_POLL_MS);
    const tick = setInterval(() => {
      const s = Math.max(0, Math.round((new Date(qr.expiresAt).getTime() - Date.now()) / 1000));
      setLeft(s);
    }, 1000);
    return () => { clearInterval(poll); clearInterval(tick); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qr?.id, qr?.status]);

  const expired = qr && qr.status === 'CREATED' && left === 0 && new Date(qr.expiresAt).getTime() <= Date.now();

  if (!qr) {
    return (
      <div className="pl-6 space-y-1">
        <button
          type="button"
          onClick={show}
          disabled={busy || !phoneOk}
          className="px-3 py-2 rounded-lg text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 disabled:bg-gray-300 cursor-pointer"
        >
          {busy ? 'Making QR...' : `Show QR for ₹${amount}`}
        </button>
        {!phoneOk && <p className="text-[11px] text-gray-500">Enter the mobile number first. The QR is made for that number.</p>}
      </div>
    );
  }

  if (qr.status === 'PAID' || qr.status === 'USED') {
    return (
      <div className="ml-6 p-3 rounded-lg bg-green-50 border border-green-200 flex items-center gap-2 text-xs text-green-800 font-semibold">
        <FiCheckCircle className="w-4 h-4" /> Paid ₹{qr.amount} by Razorpay QR{qr.gatewayPaymentId ? ` · ${qr.gatewayPaymentId}` : ''}
      </div>
    );
  }

  return (
    <div className="ml-6 p-3 rounded-lg bg-white border border-gray-200 text-center space-y-2">
      {expired || qr.status === 'EXPIRED' ? (
        <>
          <p className="text-xs text-red-600 font-semibold">This QR has expired.</p>
          <button type="button" onClick={() => { forget(); show(); }} className="px-3 py-1.5 rounded-lg text-xs font-bold text-white bg-emerald-600 cursor-pointer">Make a new QR</button>
        </>
      ) : (
        <>
          <img src={qr.imageUrl} alt="Pay registration fee" className="w-44 h-44 mx-auto object-contain" />
          <p className="text-sm font-bold text-gray-800">Pay ₹{qr.amount} with any UPI app</p>
          <p className="text-[11px] text-gray-500">Waiting for payment... it is confirmed automatically. Expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}</p>
          <button type="button" onClick={check} className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold border border-gray-200 text-gray-700 cursor-pointer">
            <FiRefreshCw className="w-3 h-3" /> Check payment
          </button>
        </>
      )}
    </div>
  );
};

const PhotoAndFeeFields = ({ role, value, onChange, onError }) => {
  useAdminAccessVersion(); // Cash switches on or off in an open form
  const fees = useRegistrationFees();
  const fileRef = useRef(null);
  const amount = Number(fees[role]) || 0;
  const admin = authStorage.getUserData('admin') || {};
  const isSuper = admin.role === 'super_admin';
  const canCash = isSuper || !!admin.permissions?.['fees.collectCash'];
  // All three stay visible; one the admin may not use is greyed out with the reason (the server enforces it too)
  const methods = [
    ['qr', 'Razorpay QR', true, ''],
    ['cash', 'Cash', canCash, 'Cash is not enabled for your account. Ask the super admin, or use the QR.'],
    ['online', 'Online / UPI (typed ref)', isSuper, 'Typing a payment reference is for the super admin only. Use the QR so Razorpay confirms the payment.']
  ];
  // A method the admin may not use falls back to the QR
  const method = methods.some(([k, , ok]) => k === value.feeMethod && ok) ? value.feeMethod : 'qr';

  const pick = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) return onError?.('Please choose an image file');
    try {
      onChange({ ...value, profilePhoto: await toResizedDataUrl(file) });
    } catch (err) {
      onError?.(err.message);
    }
  };

  return (
    <>
      <div className="flex items-center gap-3">
        <div className="relative w-16 h-16 rounded-full bg-gray-100 border border-gray-200 overflow-hidden flex items-center justify-center shrink-0">
          {value.profilePhoto
            ? <img src={value.profilePhoto} alt="Profile" className="w-full h-full object-cover" />
            : <FiCamera className="w-6 h-6 text-gray-400" />}
        </div>
        <div className="min-w-0">
          <p className="text-xs font-medium text-gray-700">Profile photo (optional)</p>
          <div className="flex items-center gap-2 mt-1">
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              className="px-3 py-1.5 border border-gray-200 rounded-lg text-xs font-semibold text-gray-700 hover:bg-gray-50 cursor-pointer"
            >
              {value.profilePhoto ? 'Change photo' : 'Take / choose photo'}
            </button>
            {value.profilePhoto && (
              <button
                type="button"
                onClick={() => onChange({ ...value, profilePhoto: '' })}
                className="p-1.5 text-gray-400 hover:text-red-500 rounded-lg cursor-pointer"
                title="Remove photo"
              >
                <FiX className="w-4 h-4" />
              </button>
            )}
          </div>
          <input ref={fileRef} type="file" accept="image/*" capture="user" onChange={pick} className="hidden" />
        </div>
      </div>

      {amount > 0 && (
        <div className="p-3 rounded-xl border border-amber-200 bg-amber-50/60 space-y-2">
          <label className="flex items-start gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={value.feeCollected}
              onChange={(e) => onChange({ ...value, feeCollected: e.target.checked })}
              className="mt-0.5 h-4 w-4 rounded border-gray-300"
            />
            <span className="text-xs text-gray-700">
              <span className="font-semibold">Collect the ₹{amount} registration fee now</span>
              <span className="block text-[11px] text-gray-500">
                Tick this to take the fee now (QR, or cash if you are allowed). Otherwise they will be asked to pay it when they first log in.
              </span>
            </span>
          </label>
          {value.feeCollected && (
            <div className="flex flex-wrap gap-2 pl-6">
              {methods.map(([key, label, allowed, why]) => (
                <button
                  key={key}
                  type="button"
                  disabled={!allowed}
                  title={allowed ? '' : why}
                  onClick={() => allowed && onChange({ ...value, feeMethod: key })}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold border ${
                    !allowed ? 'bg-gray-100 border-gray-200 text-gray-400 cursor-not-allowed'
                      : method === key ? 'bg-emerald-50 border-emerald-400 text-emerald-700 cursor-pointer' : 'bg-white border-gray-200 text-gray-600 cursor-pointer'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {value.feeCollected && method === 'qr' && (
            <FeeQrPanel role={role} value={value} onChange={onChange} amount={amount} onError={onError} />
          )}
          {value.feeCollected && methods.some(([, , ok]) => !ok) && (
            <p className="pl-6 text-[11px] text-gray-500">
              {methods.filter(([, , ok]) => !ok).map(([, label]) => label).join(' and ')} {methods.filter(([, , ok]) => !ok).length > 1 ? 'are' : 'is'} greyed out because your account is not allowed to use {methods.filter(([, , ok]) => !ok).length > 1 ? 'them' : 'it'}. Use the QR.
            </p>
          )}
          {value.feeCollected && method === 'online' && (
            <div className="pl-6">
              <input
                value={value.feeReference || ''}
                onChange={(e) => onChange({ ...value, feeReference: e.target.value })}
                maxLength={60}
                placeholder="UPI / transaction reference *"
                className="w-full px-3 py-2 border border-gray-200 rounded-lg text-xs"
              />
              <p className="text-[11px] text-gray-500 mt-1">Required. Check it on the payment screen so the money can be matched to the bank later.</p>
            </div>
          )}
        </div>
      )}
    </>
  );
};

export default PhotoAndFeeFields;
