import React, { useState } from 'react';
import { FiAlertTriangle, FiXCircle } from 'react-icons/fi';
import Modal from './Modal';

const QUICK_REASONS = [
  'Customer requested cancellation',
  'Vendor / worker unavailable',
  'Duplicate or test booking',
  'Incorrect schedule or location details'
];

const CancelBookingForm = ({ onClose, onConfirm, loading, reference, farmerName, subtitle }) => {
  const [reason, setReason] = useState('');

  const handleSubmit = (e) => {
    e.preventDefault();
    if (loading) return;
    onConfirm(reason.trim());
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="flex items-start gap-3 p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-900">
        <FiAlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
        <div className="text-xs leading-relaxed">
          <p className="font-bold">
            Cancel {reference ? `#${reference}` : 'this booking'}?
          </p>
          {(farmerName || subtitle) && (
            <p className="text-rose-700 mt-0.5">
              {[farmerName, subtitle].filter(Boolean).join(' · ')}
            </p>
          )}
          <p className="text-rose-700 mt-1">
            Any online payment/advance already paid by the farmer will be refunded automatically to their wallet, and assigned partners will be notified.
          </p>
        </div>
      </div>

      <div>
        <label className="block text-xs font-bold text-gray-700 mb-1.5">
          Quick reasons
        </label>
        <div className="flex flex-wrap gap-1.5 mb-2.5">
          {QUICK_REASONS.map((preset) => (
            <button
              key={preset}
              type="button"
              disabled={loading}
              onClick={() => setReason(preset)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors ${
                reason === preset
                  ? 'bg-rose-600 text-white border-rose-600'
                  : 'bg-gray-50 text-gray-700 border-gray-200 hover:bg-gray-100'
              }`}
            >
              {preset}
            </button>
          ))}
        </div>

        <label htmlFor="admin-cancel-reason" className="block text-xs font-bold text-gray-700 mb-1">
          Cancellation reason <span className="font-normal text-gray-400">(optional)</span>
        </label>
        <textarea
          id="admin-cancel-reason"
          rows={3}
          value={reason}
          disabled={loading}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Reason shown to farmer and partner (defaults to 'Cancelled by admin' if left blank)..."
          className="w-full px-3 py-2 text-sm border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-500 resize-none"
        />
      </div>

      <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-gray-100">
        <button
          type="button"
          disabled={loading}
          onClick={onClose}
          className="px-4 py-2 rounded-xl text-xs font-bold text-gray-700 bg-gray-100 hover:bg-gray-200 disabled:opacity-50 transition-colors"
        >
          Keep Booking
        </button>
        <button
          type="submit"
          disabled={loading}
          className="px-4 py-2 rounded-xl text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 disabled:opacity-60 flex items-center gap-1.5 shadow-sm transition-colors"
        >
          <FiXCircle className="w-4 h-4" />
          {loading ? 'Cancelling...' : 'Confirm Cancel'}
        </button>
      </div>
    </form>
  );
};

/**
 * Shared confirmation modal for Admin booking / worker-request cancellation.
 */
const CancelBookingModal = ({
  isOpen,
  onClose,
  onConfirm,
  loading = false,
  title = 'Cancel Booking',
  reference = '',
  farmerName = '',
  subtitle = ''
}) => (
  <Modal isOpen={isOpen} onClose={loading ? () => {} : onClose} title={title} size="sm">
    {isOpen && (
      <CancelBookingForm
        key={`${reference}-${title}`}
        onClose={onClose}
        onConfirm={onConfirm}
        loading={loading}
        reference={reference}
        farmerName={farmerName}
        subtitle={subtitle}
      />
    )}
  </Modal>
);

export default CancelBookingModal;
