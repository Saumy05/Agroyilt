import React, { useEffect, useState } from 'react';
import FarmerDuesBanner from './FarmerDuesBanner';

/**
 * Opens when the server refuses a new booking because the farmer has unpaid dues (api.js announces it).
 * Shows the dues with the pay-from-wallet button, so the farmer can clear them and book again without hunting for the banner.
 */
const FarmerDuesBlockedPrompt = () => {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    const onBlocked = (e) => {
      setMessage(e.detail?.message || 'You have unpaid dues from an earlier booking. Please clear them to book again.');
      setOpen(true);
    };
    window.addEventListener('farmer-dues-blocked', onBlocked);
    return () => window.removeEventListener('farmer-dues-blocked', onBlocked);
  }, []);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[1000] flex items-end sm:items-center justify-center bg-black/50 p-4" onClick={() => setOpen(false)}>
      <div className="w-full max-w-md rounded-3xl bg-white p-4 pb-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <p className="px-1 text-sm font-bold text-gray-900">You can't book yet</p>
        <p className="px-1 mt-1 text-xs text-gray-600 leading-snug">{message}</p>
        <div className="-mx-4">
          <FarmerDuesBanner onCleared={() => setOpen(false)} />
        </div>
        <button onClick={() => setOpen(false)} className="mt-3 w-full rounded-xl border border-gray-200 py-2.5 text-xs font-bold text-gray-600 active:scale-95">
          Close
        </button>
      </div>
    </div>
  );
};

export default FarmerDuesBlockedPrompt;
