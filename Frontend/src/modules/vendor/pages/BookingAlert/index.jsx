import React, { useState, useEffect } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { acceptBooking, rejectBooking, getBookingById } from '../../services/bookingService';
import BookingAlertModal from '../../components/bookings/BookingAlertModal';
import { toastManager } from '../../../../utils/toastManager';
import { useSocket } from '../../../../context/SocketContext'; // Import socket context
import { stopAlertRing } from '../../../../utils/notificationSound';
import { formatFullAddress } from '../../../../utils/formatAddress';
import { formatRentalReturn } from '../../../../utils/rentalReturn';

const BookingAlert = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const socket = useSocket(); // Use shared socket
  const [booking, setBooking] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let isMounted = true;
    const loadBooking = async () => {
      try {
        const pendingJobs = JSON.parse(localStorage.getItem('vendorPendingJobs') || '[]');
        let foundBooking = pendingJobs.find(job => String(job.id || job._id) === String(id));

        // Fallback to backend API when opened from a background/closed push notification link
        if (!foundBooking) {
          const res = await getBookingById(id);
          const b = res?.data;
          if (b) {
            const status = String(b.status || '').toLowerCase();
            if (status !== 'requested' && status !== 'searching') {
              stopAlertRing();
              if (status === 'cancelled' || status === 'rejected') {
                toastManager.error('This booking was cancelled.');
                navigate('/vendor/dashboard', { replace: true });
              } else {
                navigate(`/vendor/booking/${id}`, { replace: true });
              }
              return;
            }
            foundBooking = {
              ...b,
              id: String(b._id || b.id || id),
              serviceType: b.serviceId?.title || b.serviceName || b.equipmentId?.name || 'Service Request',
              serviceName: b.serviceName || b.serviceId?.title || b.equipmentId?.name || 'Service Request',
              equipmentName: b.equipmentName || b.equipmentId?.name || null,
              unitLabel: b.unitLabel || b.categoryId?.unitLabel || null,
              customerName: b.userId?.name || 'Farmer',
              location: {
                address: formatFullAddress(b.address) || b.address?.addressLine1 || 'Location shared',
                distance: b.distance || 'Near you'
              },
              price: (b.vendorEarnings > 0 ? b.vendorEarnings : (b.finalAmount > 0 ? b.finalAmount * 0.9 : 0)).toFixed(2),
              timeSlot: {
                date: b.scheduledDate ? new Date(b.scheduledDate).toLocaleDateString() : '',
                time: (b.scheduledTime || 'Time not set') + (formatRentalReturn(b) ? ` · ${formatRentalReturn(b)}` : '')
              }
            };
          }
        }

        if (!isMounted) return;
        if (!foundBooking) {
          stopAlertRing();
          navigate('/vendor/dashboard', { replace: true });
          return;
        }
        setBooking(foundBooking);
      } catch (error) {
        console.error('Error loading booking:', error);
        if (isMounted) {
          stopAlertRing();
          navigate('/vendor/dashboard', { replace: true });
        }
      } finally {
        if (isMounted) setLoading(false);
      }
    };

    loadBooking();
    return () => {
      isMounted = false;
    };
  }, [id, navigate]);

  // Listen for cancellation or taken events from both Socket and Push/SW window events
  useEffect(() => {
    const handleWindowRemove = (e) => {
      const targetId = e?.detail?.id || e?.detail?.bookingId;
      if (targetId && String(targetId) === String(id)) {
        stopAlertRing();
        navigate('/vendor/dashboard', { replace: true });
      }
    };

    window.addEventListener('removeVendorBooking', handleWindowRemove);
    window.addEventListener('vendorBookingCancelled', handleWindowRemove);

    if (!socket) {
      return () => {
        window.removeEventListener('removeVendorBooking', handleWindowRemove);
        window.removeEventListener('vendorBookingCancelled', handleWindowRemove);
      };
    }

    const handleBookingTaken = (data) => {
      if (String(data?.bookingId) === String(id)) {
        stopAlertRing();
        toastManager.error('This booking was just accepted by another vendor.', { icon: '⚡', id: `booking_taken:${data.bookingId}` });
        navigate('/vendor/dashboard', { replace: true }); // Close modal immediately
      }
    };

    const handleBookingCancelled = (data) => {
      if (String(data?.bookingId) === String(id)) {
        stopAlertRing();
        toastManager.error(data?.message || 'This booking was cancelled by the customer.', { id: `booking_cancelled:${data.bookingId}` });
        navigate('/vendor/dashboard', { replace: true });
      }
    };

    socket.on('booking_taken', handleBookingTaken);
    socket.on('booking_cancelled', handleBookingCancelled);
    socket.on('vendor_booking_cancelled', handleBookingCancelled);

    return () => {
      window.removeEventListener('removeVendorBooking', handleWindowRemove);
      window.removeEventListener('vendorBookingCancelled', handleWindowRemove);
      socket.off('booking_taken', handleBookingTaken);
      socket.off('booking_cancelled', handleBookingCancelled);
      socket.off('vendor_booking_cancelled', handleBookingCancelled);
    };
  }, [socket, id, navigate]);

  const handleAccept = async () => {
    try {
      await acceptBooking(id);

      // Update local storage states
      const pendingJobs = JSON.parse(localStorage.getItem('vendorPendingJobs') || '[]');
      const updatedPending = pendingJobs.filter(job => job.id !== id && job._id !== id);
      localStorage.setItem('vendorPendingJobs', JSON.stringify(updatedPending));

      window.dispatchEvent(new Event('vendorJobsUpdated'));
      toastManager.success('Booking accepted successfully!');
      navigate(`/vendor/booking/${id}`, { replace: true });
    } catch (error) {
      console.error('Error accepting:', error);
      const status = error?.response?.status;
      // Always clear from local pending list and navigate back
      const pendingJobs = JSON.parse(localStorage.getItem('vendorPendingJobs') || '[]');
      const updatedPending = pendingJobs.filter(job => job.id !== id && job._id !== id);
      localStorage.setItem('vendorPendingJobs', JSON.stringify(updatedPending));
      window.dispatchEvent(new Event('vendorJobsUpdated'));
      if (status === 409) {
        toastManager.error('This job was already accepted by another vendor.');
      } else {
        toastManager.error('Failed to accept booking. It may have expired.');
      }
      navigate('/vendor/dashboard', { replace: true });
    }
  };

  const handleReject = async () => {
    // Always clear from local pending list first
    const pendingJobs = JSON.parse(localStorage.getItem('vendorPendingJobs') || '[]');
    const updated = pendingJobs.filter(job => job.id !== id && job._id !== id);
    localStorage.setItem('vendorPendingJobs', JSON.stringify(updated));
    window.dispatchEvent(new Event('vendorJobsUpdated'));

    try {
      const result = await rejectBooking(id, 'Vendor rejected');
      if (result?.alreadyTaken) {
        toastManager.error('This job was already accepted by another vendor.');
      } else {
        toastManager.success('Booking declined');
      }
    } catch (error) {
      console.error('Error rejecting:', error);
      // Silently navigate — booking is already cleared from local list
    } finally {
      navigate('/vendor/dashboard', { replace: true });
    }
  };

  const handleAssign = async () => {
    try {
      await acceptBooking(id);

      // Update local storage states
      const pendingJobs = JSON.parse(localStorage.getItem('vendorPendingJobs') || '[]');
      const updatedPending = pendingJobs.filter(job => job.id !== id);
      localStorage.setItem('vendorPendingJobs', JSON.stringify(updatedPending));

      window.dispatchEvent(new Event('vendorJobsUpdated'));
      toastManager.success('Booking accepted! Redirecting to assign operator...');
      navigate(`/vendor/booking/${id}/assign-worker`, { replace: true });
    } catch (error) {
      console.error('Error accepting:', error);
      toastManager.error('Failed to accept booking.');
      navigate('/vendor/dashboard', { replace: true });
    }
  };

  if (loading) return null;

  return (
    <BookingAlertModal
      isOpen={true}
      booking={booking}
      onAccept={handleAccept}
      onAssign={handleAssign}
      onReject={handleReject}
      onMinimize={() => navigate('/vendor/dashboard', { replace: true })}
    />
  );
};

export default BookingAlert;



