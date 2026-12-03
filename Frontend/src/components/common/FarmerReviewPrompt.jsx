import React, { useCallback, useEffect, useState } from 'react';
import { FiStar } from 'react-icons/fi';
import { toastManager } from '../../utils/toastManager';
import ReviewBottomSheet from './ReviewBottomSheet';

/**
 * Shared prompt + bottom sheet for Worker -> Farmer and Vendor -> Farmer reviews.
 * Auto-opens once after completion unless dismissed (saved in localStorage).
 */
const FarmerReviewPrompt = ({
  targetKey,
  enabled = true,
  questions,
  farmerName = '',
  fetchState,
  submitReview,
  wrapperClassName = ''
}) => {
  const [state, setState] = useState(null);
  const [values, setValues] = useState({});
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);

  const dismissStorageKey = targetKey ? `farmer_review_dismissed_${targetKey}` : null;

  const load = useCallback(async () => {
    if (!enabled || !targetKey) return;
    try {
      const r = await fetchState();
      const next = r?.data || null;
      setState(next);
      if (next?.canReview && !next?.review && dismissStorageKey && !localStorage.getItem(dismissStorageKey)) {
        setSheetOpen(true);
      }
    } catch {
      setState(null);
    }
  }, [enabled, targetKey, fetchState, dismissStorageKey]);

  useEffect(() => {
    load();
  }, [load]);

  if (!enabled || !state || (!state.canReview && !state.review)) return null;

  const handleClose = () => {
    setSheetOpen(false);
    if (dismissStorageKey) {
      localStorage.setItem(dismissStorageKey, 'true');
    }
  };

  const handleOpen = () => {
    setValues({});
    setComment('');
    setSheetOpen(true);
  };

  const send = async () => {
    setBusy(true);
    try {
      await submitReview({ ...values, comment: comment.trim() });
      toastManager.success('Thank you for your review');
      setSheetOpen(false);
      await load();
    } catch (err) {
      toastManager.error(err?.response?.data?.message || 'Could not send your review');
    } finally {
      setBusy(false);
    }
  };

  if (state.review) {
    return (
      <div className={wrapperClassName}>
        <p className="text-xs font-bold text-center text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl p-3">
          {`You rated this farmer ${state.review.rating} out of 5.`}
        </p>
      </div>
    );
  }

  return (
    <>
      <div className={wrapperClassName}>
        <div className="bg-white rounded-2xl border border-slate-200 px-4 py-3.5 flex items-center justify-between gap-3 shadow-sm">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-amber-50 border border-amber-200 flex items-center justify-center shrink-0">
              <FiStar className="w-4 h-4 text-amber-500 fill-amber-400" />
            </div>
            <div className="min-w-0">
              <p className="text-sm font-bold text-slate-900 truncate">
                {farmerName ? `Rate ${farmerName}` : 'Rate the farmer'}
              </p>
              <p className="text-xs text-slate-500">Share payment, behaviour & work feedback</p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleOpen}
            className="shrink-0 px-3.5 py-2 rounded-xl bg-emerald-600 text-white text-xs font-bold hover:bg-emerald-700 transition-colors"
          >
            Rate Farmer
          </button>
        </div>
      </div>

      <ReviewBottomSheet
        isOpen={sheetOpen}
        onClose={handleClose}
        title={farmerName ? `Rate ${farmerName}` : 'Rate the farmer'}
        subtitle="Your honest feedback helps other workers and vendors."
        questions={questions}
        values={values}
        onChange={setValues}
        comment={comment}
        onCommentChange={setComment}
        placeholder="Anything else about payment or site conditions? (optional)"
        submitLabel="Send Review"
        onSubmit={send}
        busy={busy}
      />
    </>
  );
};

export default FarmerReviewPrompt;
