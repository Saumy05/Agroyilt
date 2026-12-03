import React, { useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { FiX } from 'react-icons/fi';
import ThreeCriteriaReviewForm from './ThreeCriteriaReviewForm';

/**
 * Responsive 3-criteria review sheet:
 * - Flush, drag-handled bottom sheet on mobile (`< 640px`) with keyboard-safe scroll
 * - Centered modal dialog on desktop (`>= 640px`)
 */
const ReviewBottomSheet = ({
  isOpen,
  onClose,
  title = 'Rate your experience',
  subtitle = '',
  questions = [],
  values = {},
  onChange,
  comment = '',
  onCommentChange,
  placeholder = 'Anything else? (optional)',
  submitLabel = 'Submit Review',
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

  return (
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
            className="relative w-full sm:max-w-lg max-h-[90dvh] overflow-y-auto bg-white rounded-t-[28px] sm:rounded-3xl shadow-2xl"
          >
            {/* Mobile Drag Handle */}
            <div className="sticky top-0 z-10 bg-white pt-3 pb-1 flex justify-center sm:hidden">
              <div className="w-10 h-1.5 bg-gray-200 rounded-full" />
            </div>

            <div className="px-5 pt-3 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:p-7">
              {/* Header */}
              <div className="flex justify-between items-start gap-3 mb-5">
                <div>
                  <h2 className="text-xl sm:text-2xl font-black text-gray-900 leading-tight">{title}</h2>
                  {subtitle && <p className="text-gray-500 text-sm mt-1">{subtitle}</p>}
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  disabled={busy}
                  aria-label="Close review sheet"
                  className="p-2 -mr-1 hover:bg-gray-100 rounded-full transition-colors disabled:opacity-50"
                >
                  <FiX className="w-5 h-5 text-gray-500" />
                </button>
              </div>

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
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
};

export default ReviewBottomSheet;
