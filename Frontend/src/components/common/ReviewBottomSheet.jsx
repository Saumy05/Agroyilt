import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { FiX, FiStar, FiUser, FiTool } from 'react-icons/fi';
import { MdStorefront } from 'react-icons/md';
import QuickReviewForm from './QuickReviewForm';
import ThreeCriteriaReviewForm from './ThreeCriteriaReviewForm';

const ICON_MAP = {
  vendor: { Icon: MdStorefront, wrap: 'bg-sky-50 text-sky-600 border-sky-100' },
  worker: { Icon: FiTool, wrap: 'bg-emerald-50 text-emerald-600 border-emerald-100' },
  farmer: { Icon: FiUser, wrap: 'bg-amber-50 text-amber-600 border-amber-100' },
  default: { Icon: FiStar, wrap: 'bg-amber-50 text-amber-500 border-amber-100' }
};

/**
 * Responsive review sheet:
 * - Flush, drag-handled bottom sheet on mobile (`< 640px`) with keyboard-safe scroll
 * - Centered modal dialog on desktop (`>= 640px`)
 * Supports the single-star + quick-tap tags form (default) and legacy 3-criteria questions.
 */
const ReviewBottomSheet = ({
  isOpen,
  onClose,
  eyebrow = '',
  title = 'Rate your experience',
  subtitle = '',
  iconType = 'default',
  rating = 0,
  onRatingChange,
  selectedTags = [],
  onTagsChange,
  tagGroups = null,
  questions = null,
  values = {},
  onChange,
  comment = '',
  onCommentChange,
  placeholder = 'Anything else? (optional)',
  submitLabel = 'Submit',
  onSubmit,
  busy = false
}) => {
  useEffect(() => {
    if (!isOpen) return undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isOpen]);

  const useQuickForm = Boolean(onRatingChange) || !questions?.length;
  const iconConfig = ICON_MAP[iconType] || ICON_MAP.default;
  const HeaderIcon = iconConfig.Icon;

  // Drawn on <body>: inside a page it can sit under the bottom menu, which hides the Submit button
  return createPortal(
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-[100] flex items-end sm:items-center justify-center p-0 sm:p-4">
          {/* Backdrop */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => { if (!busy) onClose(); }}
            className="absolute inset-0 bg-black/55 backdrop-blur-[2px]"
          />

          {/* Bottom Sheet / Modal Container */}
          <motion.div
            initial={{ y: '100%', opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: '100%', opacity: 0 }}
            transition={{ type: 'spring', damping: 28, stiffness: 320 }}
            className="relative w-full sm:max-w-md max-h-[90dvh] overflow-y-auto bg-white rounded-t-[28px] sm:rounded-3xl shadow-2xl"
          >
            {/* Mobile Drag Handle */}
            <div className="sticky top-0 z-10 bg-white pt-3 pb-1 flex justify-center sm:hidden">
              <div className="w-10 h-1.5 bg-gray-200 rounded-full" />
            </div>

            <div className="px-5 pt-2 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:p-7">
              {/* Top Close Button */}
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={busy}
                  aria-label="Close review sheet"
                  className="p-2 -mr-1 -mt-1 hover:bg-gray-100 rounded-full transition-colors disabled:opacity-50"
                >
                  <FiX className="w-5 h-5 text-gray-500" />
                </button>
              </div>

              {/* Centered Header */}
              <div className="flex flex-col items-center text-center mb-5 -mt-2">
                <div className={`w-14 h-14 rounded-2xl border flex items-center justify-center mb-3.5 ${iconConfig.wrap}`}>
                  <HeaderIcon className="w-7 h-7" />
                </div>
                {eyebrow && (
                  <p className="text-xs sm:text-sm font-medium text-slate-500 mb-1">
                    {eyebrow}
                  </p>
                )}
                <h2 className="text-lg sm:text-xl font-black text-slate-900 leading-snug">
                  {title}
                </h2>
                {subtitle && (
                  <p className="text-slate-500 text-xs sm:text-sm mt-1">
                    {subtitle}
                  </p>
                )}
              </div>

              {useQuickForm ? (
                <QuickReviewForm
                  rating={rating}
                  onRatingChange={onRatingChange}
                  selectedTags={selectedTags}
                  onTagsChange={onTagsChange}
                  tagGroups={tagGroups}
                  comment={comment}
                  onCommentChange={onCommentChange}
                  placeholder={placeholder}
                  submitLabel={submitLabel}
                  onSubmit={onSubmit}
                  busy={busy}
                />
              ) : (
                <ThreeCriteriaReviewForm
                  questions={questions}
                  values={values}
                  onChange={onChange}
                  comment={comment}
                  onCommentChange={onCommentChange}
                  placeholder={placeholder}
                  submitLabel={submitLabel}
                  onSubmit={onSubmit}
                  busy={busy}
                  compact={false}
                />
              )}
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>,
    document.body
  );
};

export default ReviewBottomSheet;
