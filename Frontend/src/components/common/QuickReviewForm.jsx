import React from 'react';
import { FiStar } from 'react-icons/fi';
import { getReviewTagBucket, getSentimentMeta } from './reviewCriteria';

/**
 * Single-star + dynamic quick-tap tags review form:
 * 1) User taps 1-5 stars
 * 2) Shows sentiment label + conditional chips ("What did you like?" vs "Select your concerns")
 * 3) Optional short comment + Submit CTA
 */
const QuickReviewForm = ({
  rating = 0,
  onRatingChange,
  selectedTags = [],
  onTagsChange,
  tagGroups = null,
  comment = '',
  onCommentChange,
  placeholder = 'Anything else? (optional)',
  submitLabel = 'Submit',
  onSubmit,
  busy = false
}) => {
  const numericRating = Number(rating) || 0;
  const isValid = numericRating >= 1 && numericRating <= 5;
  const sentiment = getSentimentMeta(numericRating);
  const bucket = getReviewTagBucket(tagGroups, numericRating);

  const handleStarClick = (nextRating) => {
    if (busy) return;
    onRatingChange(nextRating);
    if (onTagsChange) {
      const nextBucket = getReviewTagBucket(tagGroups, nextRating);
      const allowedKeys = new Set((nextBucket?.tags || []).map(([key]) => key));
      onTagsChange(selectedTags.filter((tag) => allowedKeys.has(tag)));
    }
  };

  const toggleTag = (tagKey) => {
    if (busy || !onTagsChange) return;
    if (selectedTags.includes(tagKey)) {
      onTagsChange(selectedTags.filter((t) => t !== tagKey));
    } else {
      onTagsChange([...selectedTags, tagKey]);
    }
  };

  return (
    <div className="space-y-4">
      {/* 5-star row + sentiment label */}
      <div className="flex flex-col items-center">
        <div className="flex items-center justify-center gap-2 sm:gap-2.5">
          {[1, 2, 3, 4, 5].map((star) => {
            const active = star <= numericRating;
            return (
              <button
                key={star}
                type="button"
                disabled={busy}
                aria-label={`Rate ${star} out of 5 stars`}
                onClick={() => handleStarClick(star)}
                className="p-1 rounded-full transition-transform active:scale-90 hover:scale-110 cursor-pointer disabled:opacity-60"
              >
                <FiStar
                  size={36}
                  className={`transition-colors ${
                    active
                      ? 'text-amber-400 fill-amber-400 drop-shadow-sm'
                      : 'text-slate-300 stroke-[1.75]'
                  }`}
                />
              </button>
            );
          })}
        </div>

        <p className={`mt-2 text-sm font-semibold min-h-[20px] ${
          sentiment ? 'text-slate-700' : 'text-slate-400'
        }`}>
          {sentiment ? sentiment.label : 'Tap a star to rate'}
        </p>
      </div>

      {/* Dynamic concern / compliment chips */}
      {bucket && bucket.tags.length > 0 && (
        <div className="border-t border-dashed border-slate-200 pt-4">
          <p className="text-center text-sm font-bold text-slate-900 mb-3">
            {bucket.heading}
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            {bucket.tags.map(([key, label]) => {
              const selected = selectedTags.includes(key);
              const activeClasses = bucket.isPositive
                ? 'bg-emerald-50 border-emerald-600 text-emerald-800 shadow-xs'
                : 'bg-amber-50 border-amber-500 text-amber-900 shadow-xs';
              return (
                <button
                  key={key}
                  type="button"
                  disabled={busy}
                  onClick={() => toggleTag(key)}
                  aria-pressed={selected}
                  className={`px-3.5 py-2 rounded-xl border text-xs sm:text-[13px] font-semibold transition-all cursor-pointer active:scale-95 disabled:opacity-60 ${
                    selected
                      ? activeClasses
                      : 'bg-white border-slate-200 text-slate-700 hover:border-slate-300 hover:bg-slate-50'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Optional comment */}
      {isValid && (
        <div>
          <textarea
            value={comment}
            onChange={(e) => onCommentChange(e.target.value)}
            maxLength={500}
            rows={2}
            disabled={busy}
            placeholder={placeholder}
            className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-xs sm:text-sm text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-slate-400 resize-none"
          />
        </div>
      )}

      {/* Full-width Submit CTA */}
      <button
        type="button"
        onClick={onSubmit}
        disabled={busy || !isValid}
        className="w-full py-3.5 rounded-2xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-bold disabled:opacity-40 cursor-pointer transition-colors"
      >
        {busy ? 'Submitting...' : submitLabel}
      </button>
    </div>
  );
};

export default QuickReviewForm;
