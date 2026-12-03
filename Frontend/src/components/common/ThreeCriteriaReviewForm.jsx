import React from 'react';
import { FiStar } from 'react-icons/fi';
import { averageCriteriaRating } from './reviewCriteria';

/** Reusable 3-question 1–5 star review form with live average and optional comment. */
const ThreeCriteriaReviewForm = ({
  title = null,
  questions,
  values,
  onChange,
  comment,
  onCommentChange,
  placeholder = 'Anything else? (optional)',
  submitLabel = 'Send review',
  onSubmit,
  busy = false,
  compact = true
}) => {
  const allRated = questions.every(([k]) => Number(values?.[k]) >= 1 && Number(values?.[k]) <= 5);
  const avg = averageCriteriaRating(questions, values);

  return (
    <div className="space-y-3">
      {(title || avg > 0) && (
        <div className="flex items-center justify-between gap-2">
          {title ? <p className="text-sm font-black text-slate-900">{title}</p> : <span />}
          {avg > 0 && (
            <span className="px-2.5 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-xs font-black">
              ★ {avg} / 5
            </span>
          )}
        </div>
      )}

      <div className="space-y-2.5">
        {questions.map(([key, label]) => (
          <div key={key} className="flex items-center justify-between gap-2">
            <span className={`${compact ? 'text-xs' : 'text-sm font-semibold'} text-slate-700`}>{label}</span>
            <span className="flex gap-1 shrink-0">
              {[1, 2, 3, 4, 5].map((n) => (
                <button
                  key={n}
                  type="button"
                  disabled={busy}
                  aria-label={`${label}: ${n} star`}
                  onClick={() => onChange({ ...values, [key]: n })}
                  className="p-1 cursor-pointer disabled:opacity-60"
                >
                  <FiStar
                    size={compact ? 20 : 22}
                    className={n <= (values?.[key] || 0) ? 'text-amber-500 fill-amber-400' : 'text-slate-300'}
                  />
                </button>
              ))}
            </span>
          </div>
        ))}
      </div>

      <textarea
        value={comment}
        onChange={(e) => onCommentChange(e.target.value)}
        maxLength={500}
        rows={compact ? 2 : 3}
        disabled={busy}
        placeholder={placeholder}
        className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs text-slate-800 focus:outline-none focus:border-emerald-500"
      />

      <button
        type="button"
        onClick={onSubmit}
        disabled={busy || !allRated}
        className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black disabled:opacity-50 cursor-pointer transition-colors"
      >
        {busy ? 'Sending...' : submitLabel}
      </button>
    </div>
  );
};

export default ThreeCriteriaReviewForm;
