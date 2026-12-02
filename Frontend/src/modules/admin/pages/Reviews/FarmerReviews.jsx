import React, { useEffect, useState } from 'react';
import reviewService from '../../services/reviewService';
import { toastManager } from '../../../../utils/toastManager';

/** What workers and Team Leaders said about farmers, and which farmers average low. */
const FarmerReviews = () => {
  const [data, setData] = useState({ reviews: [], lowRatedFarmers: [] });

  const load = () => reviewService.getFarmerReviews()
    .then((r) => setData(r?.data || { reviews: [], lowRatedFarmers: [] }))
    .catch(() => toastManager.error('Failed to load farmer reviews'));
  useEffect(() => { load(); }, []);

  const toggle = async (review) => {
    try {
      await reviewService.setFarmerReviewStatus(review._id, review.status === 'active' ? 'hidden' : 'active');
      load();
    } catch {
      toastManager.error('Failed to update the review');
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-gray-100 p-5 space-y-4">
      <h2 className="text-sm font-black text-gray-900">Reviews of farmers (by workers)</h2>
      {data.lowRatedFarmers.length > 0 && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-800">
          <p className="font-black mb-1">Low rated farmers (below 3 from 3 or more reviews)</p>
          {data.lowRatedFarmers.map((f) => <p key={f._id}>{f.name || 'Farmer'} · {f.phone || ''} · {f.average} from {f.count} reviews</p>)}
        </div>
      )}
      {!data.reviews.length && <p className="text-xs text-gray-500">No farmer reviews yet.</p>}
      <ul className="divide-y divide-gray-100">
        {data.reviews.map((r) => (
          <li key={r._id} className="py-2.5 flex items-start justify-between gap-3 text-xs">
            <div className={r.status === 'hidden' ? 'opacity-50' : ''}>
              <p className="font-bold text-gray-900">{r.farmerId?.name || 'Farmer'} · {r.rating}/5</p>
              <p className="text-gray-500">By {r.reviewerId?.name || 'worker'}{r.forTeam ? ' (for the team)' : ''} · payment {r.payment}, behaviour {r.behaviour}, work as described {r.workAsDescribed}</p>
              {r.comment && <p className="text-gray-700">{r.comment}</p>}
            </div>
            <button type="button" onClick={() => toggle(r)} className="shrink-0 px-3 py-1.5 rounded-lg border border-gray-200 font-bold text-gray-700">
              {r.status === 'active' ? 'Hide' : 'Show'}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
};

export default FarmerReviews;
