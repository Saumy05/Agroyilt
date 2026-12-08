import React, { useRef, useState } from 'react';
import { FiCamera, FiUpload, FiX, FiLoader } from 'react-icons/fi';
import { compressImage } from '../../../../utils/imageCompression';

/**
 * One ID-card photo (e.g. Aadhaar front or back): "Take photo" opens the camera, "Upload" picks a file (photo or PDF).
 * value is a base64 data URL (or ''), the same shape the vendor form already sends; the server hosts it.
 */
const DocumentPhotoField = ({ label, value, onChange, onError }) => {
  const camRef = useRef(null);
  const fileRef = useRef(null);
  const [busy, setBusy] = useState(false);

  const pick = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const okType = file.type.startsWith('image/') || file.type === 'application/pdf';
    if (!okType) return onError?.('Please choose a photo or a PDF');
    if (file.size > 15 * 1024 * 1024) return onError?.('File size should be less than 15MB');
    setBusy(true);
    try {
      let toRead = file;
      // Phone camera photos are several MB: shrink them so the request is not rejected as too large
      if (file.type.startsWith('image/') && file.type !== 'image/gif') {
        try { toRead = await compressImage(file, { maxWidth: 1600, maxHeight: 1600, quality: 0.7, outputType: 'image/jpeg' }); } catch (_) { toRead = file; }
      }
      const dataUrl = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => reject(new Error('Could not read the file'));
        r.readAsDataURL(toRead);
      });
      onChange(dataUrl);
    } catch (err) {
      onError?.(err.message || 'Could not read the file');
    } finally {
      setBusy(false);
    }
  };

  const isPdf = typeof value === 'string' && value.startsWith('data:application/pdf');

  return (
    <div className="space-y-1.5">
      <p className="text-[10px] font-bold text-gray-500 uppercase tracking-wider">{label}</p>
      {value ? (
        <div className="relative rounded-xl border border-gray-200 overflow-hidden bg-white">
          {isPdf
            ? <div className="h-24 flex items-center justify-center text-xs font-semibold text-gray-600">PDF attached</div>
            : <img src={value} alt={label} className="w-full h-24 object-cover" />}
          <button type="button" onClick={() => onChange('')} className="absolute top-1.5 right-1.5 bg-red-500 text-white rounded-full p-1 shadow" title="Remove">
            <FiX size={12} />
          </button>
        </div>
      ) : (
        <div className="relative flex gap-1.5">
          {busy && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-white/80 rounded-xl"><FiLoader className="animate-spin h-5 w-5 text-gray-500" /></div>
          )}
          <button type="button" onClick={() => camRef.current?.click()} className="flex-1 flex flex-col items-center justify-center gap-1 h-20 border-2 border-dashed border-gray-200 rounded-xl text-[10px] font-bold text-gray-600 hover:bg-gray-50 cursor-pointer">
            <FiCamera className="w-5 h-5 text-gray-400" /> Take photo
          </button>
          <button type="button" onClick={() => fileRef.current?.click()} className="flex-1 flex flex-col items-center justify-center gap-1 h-20 border-2 border-dashed border-gray-200 rounded-xl text-[10px] font-bold text-gray-600 hover:bg-gray-50 cursor-pointer">
            <FiUpload className="w-5 h-5 text-gray-400" /> Upload
          </button>
          <input ref={camRef} type="file" accept="image/*" capture="environment" onChange={pick} className="hidden" />
          <input ref={fileRef} type="file" accept="image/*,application/pdf" onChange={pick} className="hidden" />
        </div>
      )}
    </div>
  );
};

export default DocumentPhotoField;
