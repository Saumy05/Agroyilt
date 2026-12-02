import React, { useEffect, useState } from 'react';
import { FiStar } from 'react-icons/fi';
import workerService from '../../../services/workerService';
import { toastManager } from '../../../utils/toastManager';

const QUESTIONS = [
  ['payment', 'Paid on time'],
  ['behaviour', 'Behaviour'],
  ['workAsDescribed', 'Work was as described']
];

/** After a finished job: the worker (or the Team Leader for the team) rates the farmer. */
const FarmerReviewCard = ({ assignmentId }) => {
  const [state, setState] = useState(null);
  const [values, setValues] = useState({});
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => workerService.getFarmerReview(assignmentId).then((r) => setState(r?.data || null)).catch(() => setState(null));
  useEffect(() => { if (assignmentId) load(); }, [assignmentId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!state || (!state.canReview && !state.review)) return null;

  if (state.review) {
    return <p className="text-xs font-bold text-center text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl p-3">{`You rated this farmer ${state.review.rating} out of 5.`}</p>;
  }

  const send = async () => {
    setBusy(true);
    try {
      await workerService.reviewFarmer(assignmentId, { ...values, comment: comment.trim() });
      toastManager.success('Thank you for your review');
      await load();
    } catch (err) {
      toastManager.error(err?.response?.data?.message || 'Could not send your review');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-3">
      <p className="text-sm font-black text-slate-900">Rate the farmer</p>
      {QUESTIONS.map(([key, label]) => (
        <div key={key} className="flex items-center justify-between gap-2">
          <span className="text-xs text-slate-700">{label}</span>
          <span className="flex gap-1">
            {[1, 2, 3, 4, 5].map((n) => (
              <button key={n} type="button" aria-label={`${label}: ${n} star`} onClick={() => setValues((v) => ({ ...v, [key]: n }))} className="p-1">
                <FiStar size={20} className={n <= (values[key] || 0) ? 'text-amber-500 fill-amber-400' : 'text-slate-300'} />
              </button>
            ))}
          </span>
        </div>
      ))}
      <textarea value={comment} onChange={(e) => setComment(e.target.value)} maxLength={500} rows={2} placeholder="Anything else? (optional)"
        className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs" />
      <button type="button" onClick={send} disabled={busy || QUESTIONS.some(([k]) => !values[k])}
        className="w-full py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-black disabled:opacity-50">Send review</button>
    </div>
  );
};

export default FarmerReviewCard;
