import React, { useState, useEffect } from 'react';
import { REVIEW_CRITERIA, averageCriteriaRating } from '../../../../components/common/reviewCriteria';
import ReviewBottomSheet from '../../../../components/common/ReviewBottomSheet';

const RatingModal = ({ isOpen, onClose, onSubmit, bookingName, workerName, subtitle, mode = 'vendor' }) => {
  const questions = mode === 'worker' ? REVIEW_CRITERIA.worker : REVIEW_CRITERIA.vendor;
  const [scores, setScores] = useState({});
  const [review, setReview] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setScores({});
      setReview('');
    }
  }, [isOpen]);

  const handleSubmit = async () => {
    const rating = averageCriteriaRating(questions, scores);
    if (!rating) return;
    const cleanScores = Object.fromEntries(questions.map(([k]) => [k, Number(scores[k])]));
    setIsSubmitting(true);
    try {
      await onSubmit({ rating, scores: cleanScores, review: review.trim() });
    } catch {
      // caller handles error toast
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <ReviewBottomSheet
      isOpen={isOpen}
      onClose={onClose}
      title={workerName ? `Rate ${workerName}` : 'Rate your experience'}
      subtitle={subtitle || `How was the ${bookingName || 'service'}?`}
      questions={questions}
      values={scores}
      onChange={setScores}
      comment={review}
      onCommentChange={setReview}
      placeholder="Tell us what you liked or what could be better... (optional)"
      submitLabel="Submit Review"
      onSubmit={handleSubmit}
      busy={isSubmitting}
    />
  );
};

export default RatingModal;
