import React, { useState, useEffect } from 'react';
import { REVIEW_TAGS } from '../../../../components/common/reviewCriteria';
import ReviewBottomSheet from '../../../../components/common/ReviewBottomSheet';

const RatingModal = ({ isOpen, onClose, onSubmit, bookingName, workerName, subtitle, mode = 'vendor' }) => {
  const isWorker = mode === 'worker';
  const tagGroups = isWorker ? REVIEW_TAGS.worker : REVIEW_TAGS.vendor;
  const [rating, setRating] = useState(0);
  const [tags, setTags] = useState([]);
  const [review, setReview] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setRating(0);
      setTags([]);
      setReview('');
    }
  }, [isOpen]);

  const handleSubmit = async () => {
    if (rating < 1 || rating > 5) return;
    setIsSubmitting(true);
    try {
      await onSubmit({ rating, tags, review: review.trim() });
    } catch {
      // caller handles error toast
    } finally {
      setIsSubmitting(false);
    }
  };

  const resolvedTitle = workerName || bookingName || 'Rate your experience';
  const resolvedSubtitle = subtitle || (workerName && bookingName ? bookingName : '');

  return (
    <ReviewBottomSheet
      isOpen={isOpen}
      onClose={onClose}
      eyebrow={isWorker ? 'Rate your worker' : 'Rate your service'}
      title={resolvedTitle}
      subtitle={resolvedSubtitle}
      iconType={isWorker ? 'worker' : 'vendor'}
      rating={rating}
      onRatingChange={setRating}
      selectedTags={tags}
      onTagsChange={setTags}
      tagGroups={tagGroups}
      comment={review}
      onCommentChange={setReview}
      placeholder="Anything else you'd like to share? (optional)"
      submitLabel="Submit"
      onSubmit={handleSubmit}
      busy={isSubmitting}
    />
  );
};

export default RatingModal;
