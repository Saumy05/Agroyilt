import React, { useCallback } from 'react';
import vendorService from '../../../services/vendorService';
import { REVIEW_CRITERIA } from '../../../components/common/reviewCriteria';
import FarmerReviewPrompt from '../../../components/common/FarmerReviewPrompt';

/** After a completed booking: the vendor rates the farmer via a bottom sheet. */
const VendorFarmerReviewCard = ({ bookingId, status, farmerName = '' }) => {
  const isCompleted = String(status || '').toLowerCase() === 'completed';
  const fetchState = useCallback(() => vendorService.getFarmerReview(bookingId), [bookingId]);
  const submitReview = useCallback((body) => vendorService.reviewFarmer(bookingId, body), [bookingId]);

  return (
    <FarmerReviewPrompt
      targetKey={bookingId ? `vendor_${bookingId}` : null}
      enabled={Boolean(bookingId) && isCompleted}
      questions={REVIEW_CRITERIA.vendorFarmer}
      farmerName={farmerName}
      fetchState={fetchState}
      submitReview={submitReview}
      wrapperClassName="px-5 mb-4"
    />
  );
};

export default VendorFarmerReviewCard;
