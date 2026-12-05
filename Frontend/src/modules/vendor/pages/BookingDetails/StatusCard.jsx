import React from 'react';

// Plain-words status and the one thing the vendor should do now
const getStatusText = (status, { isRental, isPaid }) => {
  switch (status) {
    case 'requested':
    case 'pending':
    case 'searching':
      return ['New request', 'The farmer is waiting. Accept or decline.'];
    case 'confirmed':
    case 'accepted':
    case 'assigned':
      return isRental
        ? ['Booking confirmed', "Hand over the equipment using the farmer's pickup OTP."]
        : ['Booking confirmed', 'Start the journey when you leave for the farm.'];
    case 'journey_started':
      return ['On the way', 'Tap the button when you reach the farm.'];
    case 'visited':
      return isRental
        ? ['At the farm', "Hand over the equipment using the farmer's pickup OTP."]
        : ['At the farm', 'Start the work.'];
    case 'in_progress':
      return isRental
        ? ['Equipment with farmer', 'When it comes back, check it and make the bill.']
        : ['Work in progress', 'Finish the job when the work is done.'];
    case 'work_done':
      return isPaid
        ? ['Work finished', 'Payment is received. Close the booking.']
        : ['Work finished', 'Collect the payment from the farmer.'];
    case 'completed':
      return ['Job completed', 'Nothing more to do.'];
    default:
      return [String(status || '').replace(/_/g, ' '), ''];
  }
};

const StatusCard = ({ status, isRental, isPaid }) => {
  const value = String(status || '').toLowerCase();
  // cancelled bookings have their own banner with the reason
  if (['cancelled', 'rejected'].includes(value)) return null;
  const [title, hint] = getStatusText(value, { isRental, isPaid });

  return (
    <div className="rounded-2xl bg-emerald-800 text-white p-4 shadow-sm" role="status">
      <h2 className="text-xl font-black capitalize leading-tight">{title}</h2>
      {hint && <p className="text-sm mt-1 leading-snug text-emerald-50">{hint}</p>}
    </div>
  );
};

export default StatusCard;
