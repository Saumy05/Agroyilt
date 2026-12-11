import React, { useState } from 'react';
import { FiExternalLink, FiUser } from 'react-icons/fi';
import { compressImage, fileToBase64 } from '../../../../utils/imageCompression';
import { toastManager } from '../../../../utils/toastManager';
import { getAdminIdProof } from '../../services/adminManagementService';

const INPUT = 'w-full px-4 py-2.5 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none bg-white';
const LABEL = 'block text-xs font-semibold text-gray-500 uppercase mb-1.5';

export const emptyPersonal = (admin) => ({
  phone: admin?.phone || '',
  address: admin?.kyc?.address || '',
  idProofType: admin?.kyc?.idProofType || '',
  idNumber: '', // never sent back by the server; only the last 4 characters are saved
  emergencyName: admin?.kyc?.emergencyName || '',
  emergencyPhone: admin?.kyc?.emergencyPhone || '',
  joiningDate: admin?.kyc?.joiningDate ? new Date(admin.kyc.joiningDate).toISOString().split('T')[0] : '',
  photoImage: '',
  idProofImage: '',
  idProofBackImage: ''
});

const isMobile = (v) => /^(\+?91|0)?[6-9]\d{9}$/.test(String(v).replace(/[\s-]/g, ''));

/** First problem with the form, or ''. The server checks the same things. */
export const personalProblem = (p, { admin, isEdit, fieldStaff, wasFieldStaff }) => {
  if (!isEdit && !p.phone) return 'Mobile number is required';
  if (p.phone && !isMobile(p.phone)) return 'Enter a valid 10-digit mobile number';
  if (p.emergencyPhone && !isMobile(p.emergencyPhone)) return 'Enter a valid 10-digit emergency contact number';
  const number = p.idNumber.replace(/[\s-]/g, '').toUpperCase();
  if (number && !p.idProofType) return 'Choose the ID proof type';
  if (number && p.idProofType === 'aadhaar' && !/^\d{12}$/.test(number)) return 'Aadhaar number must be 12 digits';
  if (number && p.idProofType === 'pan' && !/^[A-Z]{5}\d{4}[A-Z]$/.test(number)) return 'PAN must look like ABCDE1234F';
  if (!number && p.idProofType && p.idProofType !== (admin?.kyc?.idProofType || '')) return 'Enter the ID number';

  // needed when creating a cash-collecting admin, or when an existing admin is being given cash work
  if (!fieldStaff || (isEdit && wasFieldStaff)) return '';
  const missing = [];
  if (!p.phone) missing.push('Mobile number');
  if (!p.photoImage && !admin?.profilePhoto) missing.push('Photo');
  if (!p.address.trim()) missing.push('Address');
  if (!number && !admin?.kyc?.idLast4) missing.push('ID number');
  if (!p.idProofImage && !admin?.kyc?.hasIdProof) missing.push('ID proof photo');
  return missing.length ? `This admin can collect cash. Please add: ${missing.join(', ')}` : '';
};

// Small enough to travel with the form (three photos must stay under the web server's 1 MB request limit)
const MAX_CHARS = 300 * 1024;
const readImage = async (file) => {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error('Choose a JPG, PNG or WEBP photo');
  let data = '';
  for (const [side, quality] of [[1280, 0.7], [1100, 0.55], [900, 0.5], [700, 0.45]]) {
    const small = await compressImage(file, { maxWidth: side, maxHeight: side, quality, outputType: 'image/jpeg' });
    data = await fileToBase64(small);
    if (data.length <= MAX_CHARS) break;
  }
  return data;
};

const PersonalDetailsFields = ({ value, onChange, admin, fieldStaff }) => {
  const [opening, setOpening] = useState(''); // which side is being opened
  // always change the latest values: a photo finishes processing after the person may have typed more
  const put = (key, v) => onChange((latest) => ({ ...latest, [key]: v }));
  const set = (key) => (e) => put(key, e.target.value);
  const pick = (key) => async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      put(key, await readImage(file));
    } catch (err) {
      toastManager.error(err.message || 'Could not read that photo');
    }
  };
  const openProof = async (side) => {
    // opened before the request so the browser does not treat it as a pop-up
    const tab = window.open('', '_blank');
    setOpening(side);
    try {
      const res = await getAdminIdProof(admin.id || admin._id, side);
      if (tab) tab.location.href = res.url; else window.location.assign(res.url);
    } catch (err) {
      tab?.close();
      toastManager.error(err.response?.data?.message || 'Could not open the ID proof');
    } finally {
      setOpening('');
    }
  };

  const star = fieldStaff ? ' *' : '';
  const photo = value.photoImage || admin?.profilePhoto;

  return (
    <div className="space-y-4 p-4 bg-slate-50 rounded-xl border border-slate-100">
      <div>
        <span className="text-sm font-semibold text-slate-700">Personal Details</span>
        <p className="text-xs text-slate-400">
          {fieldStaff
            ? 'This admin can collect cash, so mobile, photo, address and ID proof are required.'
            : 'Only the mobile number is required.'}
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className={LABEL}>Mobile Number *</label>
          <input type="tel" inputMode="numeric" maxLength={14} value={value.phone} onChange={set('phone')} className={INPUT} placeholder="10-digit mobile" />
        </div>
        <div>
          <label className={LABEL}>Joining Date</label>
          <input type="date" value={value.joiningDate} onChange={set('joiningDate')} className={INPUT} />
        </div>
      </div>

      <div>
        <label className={LABEL}>Photo{star}</label>
        <div className="flex items-center gap-3">
          <div className="w-14 h-14 rounded-full bg-white border border-gray-200 overflow-hidden flex items-center justify-center shrink-0">
            {photo ? <img src={photo} alt="" className="w-full h-full object-cover" /> : <FiUser className="w-6 h-6 text-gray-300" />}
          </div>
          <input type="file" accept="image/jpeg,image/png,image/webp" onChange={pick('photoImage')} className="text-xs text-gray-500 min-w-0" />
        </div>
      </div>

      <div>
        <label className={LABEL}>Current Address{star}</label>
        <textarea rows={2} maxLength={500} value={value.address} onChange={set('address')} className={INPUT} placeholder="House, village / locality, district, PIN" />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className={LABEL}>ID Proof{star}</label>
          <select value={value.idProofType} onChange={set('idProofType')} className={INPUT}>
            <option value="">Choose…</option>
            <option value="aadhaar">Aadhaar</option>
            <option value="pan">PAN</option>
          </select>
        </div>
        <div>
          <label className={LABEL}>ID Number{star}</label>
          <input
            value={value.idNumber} onChange={set('idNumber')} maxLength={14} autoComplete="off" className={INPUT}
            placeholder={admin?.kyc?.idLast4 ? `Saved: ••••${admin.kyc.idLast4}` : (value.idProofType === 'pan' ? 'ABCDE1234F' : '12-digit number')}
          />
          <p className="text-[11px] text-gray-400 mt-1">Only the last 4 characters are saved.</p>
        </div>
      </div>

      <div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {[
            { side: 'front', key: 'idProofImage', has: admin?.kyc?.hasIdProof, label: `ID Proof Photo (Front)${star}` },
            { side: 'back', key: 'idProofBackImage', has: admin?.kyc?.hasIdProofBack, label: 'ID Proof Photo (Back)' }
          ].map(({ side, key, has, label }) => (
            <div key={side} className="min-w-0">
              <label className={LABEL}>{label}</label>
              <div className="flex flex-wrap items-center gap-3">
                <input type="file" accept="image/jpeg,image/png,image/webp" onChange={pick(key)} className="text-xs text-gray-500 min-w-0 max-w-full" />
                {value[key] && <span className="text-xs font-semibold text-emerald-700">Ready to upload</span>}
                {has && !value[key] && (
                  <button type="button" onClick={() => openProof(side)} disabled={Boolean(opening)} className="text-xs font-semibold text-blue-600 hover:underline inline-flex items-center gap-1">
                    <FiExternalLink className="w-3 h-3" /> {opening === side ? 'Opening…' : `View uploaded ${side}`}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
        <p className="text-[11px] text-gray-400 mt-1">Stored privately. Only a Super Admin can open them.</p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className={LABEL}>Emergency Contact Name</label>
          <input value={value.emergencyName} onChange={set('emergencyName')} maxLength={80} className={INPUT} placeholder="Optional" />
        </div>
        <div>
          <label className={LABEL}>Emergency Contact Number</label>
          <input type="tel" inputMode="numeric" maxLength={14} value={value.emergencyPhone} onChange={set('emergencyPhone')} className={INPUT} placeholder="Optional" />
        </div>
      </div>
    </div>
  );
};

export default PersonalDetailsFields;
