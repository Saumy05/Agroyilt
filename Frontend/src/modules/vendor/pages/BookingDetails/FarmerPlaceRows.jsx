import React from 'react';
import { FiMapPin, FiPhone, FiNavigation } from 'react-icons/fi';
import { CONTACT_HIDDEN_NOTE } from '../../../../utils/contactVisibility';

// Farmer, address and the two things a vendor does with them: call and get directions
const FarmerPlaceRows = ({ name, phone, location, onCall, onOpenMap, hidden = false }) => {
  const openDirections = () => {
    const dest = location.lat && location.lng
      ? `${location.lat},${location.lng}`
      : encodeURIComponent(location.address);
    window.location.href = `https://www.google.com/maps/dir/?api=1&destination=${dest}`;
  };

  if (hidden) {
    return (
      <div className="pt-3 space-y-2">
        <p className="font-bold text-base text-gray-900">{name}</p>
        {location?.area && <p className="text-sm text-gray-700 flex items-center gap-1.5"><FiMapPin className="w-4 h-4 shrink-0 text-emerald-700" />{location.area}</p>}
        <p className="text-xs text-gray-500">{CONTACT_HIDDEN_NOTE}</p>
      </div>
    );
  }

  return (
    <div className="pt-3 space-y-3">
      <div>
        <p className="font-bold text-base text-gray-900">{name}</p>
        {phone && <p className="text-xs text-gray-600">{phone}</p>}
      </div>

      <button type="button" onClick={onOpenMap} className="w-full flex items-start gap-2 text-left">
        <FiMapPin className="w-4 h-4 mt-0.5 shrink-0 text-emerald-700" />
        <span className="flex-1 text-sm text-gray-800 leading-snug">
          {location.address}
          {location.distance && location.distance !== 'N/A' && (
            <span className="block text-xs font-bold text-blue-700">{location.distance}</span>
          )}
          <span className="block text-xs font-bold text-emerald-700 underline">View map</span>
        </span>
      </button>

      <div className="grid grid-cols-2 gap-2">
        <button type="button" onClick={onCall} className="min-h-[48px] rounded-xl border-2 border-emerald-700 text-emerald-800 font-bold text-sm flex items-center justify-center gap-2 active:scale-95">
          <FiPhone className="w-4 h-4" /> Call farmer
        </button>
        <button type="button" onClick={openDirections} className="min-h-[48px] rounded-xl border-2 border-emerald-700 text-emerald-800 font-bold text-sm flex items-center justify-center gap-2 active:scale-95">
          <FiNavigation className="w-4 h-4" /> Directions
        </button>
      </div>
    </div>
  );
};

export default FarmerPlaceRows;
