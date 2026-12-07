import React, { useRef } from 'react';
import { FiCamera, FiX } from 'react-icons/fi';
import { useRegistrationFees } from './FeeAndLocation';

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
 * value/onChange hold { profilePhoto, feeCollected, feeMethod }.
 */
const PhotoAndFeeFields = ({ role, value, onChange, onError }) => {
  const fees = useRegistrationFees();
  const fileRef = useRef(null);
  const amount = Number(fees[role]) || 0;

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
              <span className="font-semibold">Registration fee ₹{amount} collected now</span>
              <span className="block text-[11px] text-gray-500">
                Tick this if you received the fee. Otherwise they will be asked to pay it when they first log in.
              </span>
            </span>
          </label>
          {value.feeCollected && (
            <div className="flex gap-2 pl-6">
              {[['cash', 'Cash'], ['online', 'Online / UPI']].map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => onChange({ ...value, feeMethod: key })}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer ${
                    value.feeMethod === key ? 'bg-emerald-50 border-emerald-400 text-emerald-700' : 'bg-white border-gray-200 text-gray-600'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {value.feeCollected && value.feeMethod === 'online' && (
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
