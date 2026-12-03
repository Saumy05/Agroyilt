import React, { useCallback } from 'react';
import workerService from '../../../services/workerService';
import { REVIEW_CRITERIA } from '../../../components/common/reviewCriteria';
import FarmerReviewPrompt from '../../../components/common/FarmerReviewPrompt';

/** After a finished job: the worker (or the Team Leader for the team) rates the farmer via a bottom sheet. */
const FarmerReviewCard = ({ assignmentId, parentRequestId = '', farmerName = '' }) => {
  const fetchState = useCallback(() => workerService.getFarmerReview(assignmentId), [assignmentId]);
  const submitReview = useCallback((body) => workerService.reviewFarmer(assignmentId, body), [assignmentId]);
  const targetKey = parentRequestId
    ? `worker_req_${parentRequestId}`
    : (assignmentId ? `worker_${assignmentId}` : null);

  return (
    <FarmerReviewPrompt
      targetKey={targetKey}
      enabled={Boolean(assignmentId)}
      questions={REVIEW_CRITERIA.farmer}
      farmerName={farmerName}
      fetchState={fetchState}
      submitReview={submitReview}
    />
  );
};

export default FarmerReviewCard;
