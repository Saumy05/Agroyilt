import React, { useState, useEffect } from 'react';
import { getAppLocale } from '../../../../utils/languageUtils';
import { createPortal } from 'react-dom';
import { FiX, FiMapPin, FiClock, FiArrowRight, FiBell, FiMinimize2 } from 'react-icons/fi';
import { motion, AnimatePresence } from 'framer-motion';
import { playAlertRing, stopAlertRing, isSoundEnabled } from '../../../../utils/notificationSound';
import authStorage from '../../../../utils/authStorage';
import { formatFullAddress } from '../../../../utils/formatAddress';
import { formatRentalReturn } from '../../../../utils/rentalReturn';
import {
  getBookingItems,
  getExtraImplements,
  getBookingPrimaryTitle,
  getBookingQuantityLabel,
  getBookingDurationLabel
} from '../../../../utils/bookingDisplay';

// Seconds left in a request's window: the server's expiry, else 15 minutes from when it was sent, else the default
const getRemainingSeconds = (booking, fallback = 60) => {
  if (!booking) return 0;
  if (booking.expiresAt) return Math.max(0, Math.floor((new Date(booking.expiresAt).getTime() - Date.now()) / 1000));
  const sentAt = booking.sentAt || booking.createdAt;
  if (sentAt) return Math.max(0, 15 * 60 - Math.floor((Date.now() - new Date(sentAt).getTime()) / 1000));
  return fallback;
};

const BookingAlertCard = ({ booking, onAccept, onReject, onAssign, initialTimeLeft = 60, servicePayoutPct = 70 }) => {
  const [timeLeft, setTimeLeft] = useState(initialTimeLeft);
  const [loadingAction, setLoadingAction] = useState(null);

  const handleAction = async (actionFn, actionType) => {
    if (loadingAction) return;
    setLoadingAction(actionType);
    const bookingId = booking?.id || booking?._id;
    localStorage.removeItem(`alert_start_${bookingId}`);
    try {
      if (actionFn) await actionFn(bookingId, actionType);
    } catch (error) {
      console.error(error);
    } finally {
      if (typeof window !== 'undefined') {
        setLoadingAction(null);
      }
    }
  };

  // The countdown follows the SERVER's expiry (15 min window). When it reaches zero the card only
  // disables itself — it never auto-rejects, because a vendor who was away from the phone must not
  // silently decline the farmer's booking (a targeted reject kills the request).
  const [windowSeconds, setWindowSeconds] = useState(initialTimeLeft);
  useEffect(() => {
    if (!booking) return;

    const serverExpiry = booking.expiresAt ? new Date(booking.expiresAt).getTime() : null;
    const computeRemaining = () => {
      if (serverExpiry) return Math.max(0, Math.floor((serverExpiry - Date.now()) / 1000));
      const sentAt = booking.sentAt || booking.createdAt;
      if (sentAt) {
        const elapsed = Math.floor((Date.now() - new Date(sentAt).getTime()) / 1000);
        return Math.max(0, 15 * 60 - elapsed);
      }
      return initialTimeLeft;
    };

    const first = computeRemaining();
    setWindowSeconds(Math.max(first, 1));
    setTimeLeft(first);

    const timer = setInterval(() => {
      const remaining = computeRemaining();
      setTimeLeft(remaining);
      if (remaining <= 0) clearInterval(timer);
    }, 1000);

    return () => clearInterval(timer);
  }, [booking, initialTimeLeft]);

  const isUrgent = timeLeft <= 15;
  const isWarning = timeLeft > 15 && timeLeft <= 60;
  const orderedItems = getBookingItems(booking);
  const extraImplements = getExtraImplements(booking, orderedItems);
  const primaryTitle = getBookingPrimaryTitle(booking);
  const quantityLabel = getBookingQuantityLabel(booking);
  const durationLabel = getBookingDurationLabel(booking);
  const approxKm = booking?.estimatedKm || booking?.distanceTrip?.estimatedKm;
  const approxFare = booking?.estimatedFare || booking?.distanceTrip?.estimatedFare;

  // Pricing synchronization with farmer checkout
  const isAgriService = !!(
    booking?.rental_type ||
    booking?.equipmentId ||
    booking?.selectedImplements?.length > 0 ||
    orderedItems.some(item =>
      item.title.toLowerCase().includes('tractor') ||
      item.title.toLowerCase().includes('rotavator') ||
      item.title.toLowerCase().includes('harvester')
    ) ||
    (booking?.serviceCategory && ['machinery', 'agriculture', 'equipment', 'farm equipment'].includes(booking?.serviceCategory?.toLowerCase()))
  );

  const gstRate = booking?.gstPercentage !== undefined && booking?.gstPercentage !== null 
    ? Number(booking.gstPercentage) 
    : (isAgriService ? 5 : 18);

  const baseAmt = Number(booking?.basePrice || booking?.price || booking?.amount || 0);
  const storedTax = booking?.tax !== undefined && booking?.tax !== null ? Number(booking.tax) : Math.round(baseAmt * (gstRate / 100));
  const visitingCharges = Number(booking?.visitingCharges || 0);

  // The alert carries the true total as `price` (it is the booking's final amount, travel charge and platform fee included)
  const totalPayable = Number(
    booking?.finalAmount ||
    booking?.totalAmount ||
    booking?.price ||
    booking?.amount ||
    (baseAmt + storedTax + visitingCharges)
  );
  // Already paid online / from the wallet: nothing left for the vendor to collect from the farmer
  const paidOnline = ['online', 'razorpay', 'wallet'].includes(String(booking?.paymentMethod || '').toLowerCase()) &&
    String(booking?.paymentStatus || '').toLowerCase() === 'success';
  const advancePaid = Number(booking?.advancePaid ?? booking?.advancePaidAmount ?? (paidOnline ? totalPayable : 0)) || 0;
  const farmerPayable = Math.max(0, Math.round((totalPayable - advancePaid) * 100) / 100);
  const isFullyPaid = advancePaid > 0 && farmerPayable <= 0;
  // Per-km jobs are billed on the distance actually driven: the amount here is only an estimate
  const isEstimate = booking?.rental_type === 'distance_based';

  // The travel charge is the vendor's in full; the rest follows the commission split
  const travelCharge = Number(booking?.travelCharge || 0);
  const vendorNetEarning = Math.round(baseAmt * (servicePayoutPct / 100) + travelCharge);

  const format12Hour = (timeStr) => {
    if (!timeStr) return '';
    const trimmed = String(timeStr).trim();
    if (/am|pm/i.test(trimmed)) return trimmed;

    if (trimmed.includes('-') || trimmed.includes('–')) {
      const delimiter = trimmed.includes('–') ? '–' : '-';
      const [start, end] = trimmed.split(delimiter).map(t => format12Hour(t));
      return `${start} – ${end}`;
    }

    const parts = trimmed.split(':');
    if (parts.length >= 2) {
      const h = parseInt(parts[0], 10);
      const m = parts[1].slice(0, 2);
      if (isNaN(h)) return trimmed;
      const period = h >= 12 ? 'PM' : 'AM';
      const h12 = h % 12 || 12;
      return `${h12}:${m} ${period}`;
    }
    return trimmed;
  };

  const formatScheduleDate = (rawDate) => {
    if (!rawDate) return '';
    try {
      const d = new Date(rawDate);
      if (isNaN(d.getTime())) return String(rawDate);

      const now = new Date();
      const isToday = d.toDateString() === now.toDateString();
      const tomorrow = new Date(now);
      tomorrow.setDate(now.getDate() + 1);
      const isTomorrow = d.toDateString() === tomorrow.toDateString();

      const locale = getAppLocale();
      const shortDate = d.toLocaleDateString(locale, { day: 'numeric', month: 'short' });
      const fullDate = d.toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' });

      if (isToday) return `Today, ${shortDate}`;
      if (isTomorrow) return `Tomorrow, ${shortDate}`;
      return fullDate;
    } catch {
      return String(rawDate);
    }
  };

  // timeSlot.date is display text ("5/12/2026"): parsing it again swaps day and month, so it is the last resort
  const rawDate = booking?.scheduledDate || booking?.startDate || booking?.date || booking?.timeSlot?.date;
  const formattedDate = formatScheduleDate(rawDate);

  const rawTime = booking?.timeSlot?.time || booking?.scheduledTime || booking?.time || booking?.slot || 
    (booking?.startTime && booking?.endTime ? `${booking.startTime} - ${booking.endTime}` : (booking?.startTime || ''));
  const formattedTime = format12Hour(rawTime);

  const rentalReturnText = formatRentalReturn(booking);
  const scheduledDisplay = (formattedDate && formattedTime
    ? `${formattedDate} • ${formattedTime}`
    : (formattedDate || formattedTime || 'Flexible / ASAP')) + (rentalReturnText ? ` • ${rentalReturnText}` : '');

  const distanceText = (() => {
    const value = booking?.location?.distance || booking?.distance;
    if (value === undefined || value === null) return '';
    if (typeof value === 'string' && /\d\s*(km|m)\b/i.test(value)) return value;
    const num = Number(value);
    if (Number.isNaN(num)) return '';
    return num < 1 ? `${Math.round(num * 1000)} m` : `${num.toFixed(1)} km away`;
  })();

  // one list, so the machine's name is not printed twice
  const itemRows = [
    ...orderedItems.map(item => ({
      name: `${item.quantity > 1 ? `${item.quantity} × ` : ''}${item.title}`,
      note: item.price > 0 ? `₹${item.price.toLocaleString('en-IN')}` : 'Attached'
    })),
    ...extraImplements.map(name => ({ name, note: 'Attached' }))
  ].filter(row => row.name !== primaryTitle);

  const details = [
    quantityLabel && ['Quantity', quantityLabel],
    booking?.rental_type === 'distance_based'
      ? approxKm && ['Approx. trip', `~${approxKm} km${approxFare ? ` • ₹${approxFare} + GST` : ''}`]
      : booking?.landSize
        ? ['Area', durationLabel || booking.landSize]
        : durationLabel && ['Duration', durationLabel],
    booking?.cropType && ['Crop', booking.cropType],
    booking?.chemicalUsed && ['Chemical', booking.chemicalUsed]
  ].filter(Boolean);

  const paymentText = isFullyPaid
    ? `Paid online ₹${advancePaid.toLocaleString('en-IN')}. Do not collect cash.`
    : `Collect from farmer: ${isEstimate ? '~' : ''}₹${farmerPayable.toLocaleString('en-IN')}${
        advancePaid > 0 ? ` (₹${advancePaid.toLocaleString('en-IN')} already paid)` : isEstimate ? ' (estimate, pay after trip)' : ''}`;

  const timerText = `${Math.floor(timeLeft / 60)}:${String(timeLeft % 60).padStart(2, '0')}`;

  return (
    <div className="bg-white w-[92vw] max-w-[360px] max-h-[86dvh] flex-none rounded-3xl overflow-hidden shadow-2xl flex flex-col font-sans mx-auto">
      {/* Header: what this is and how long is left */}
      <div className="bg-emerald-800 text-white px-4 pt-3 shrink-0">
        <div className="flex items-center justify-between gap-3 pb-3">
          <h2 className="text-lg font-black flex items-center gap-2"><FiBell className="w-5 h-5" /> New booking</h2>
          <span className={`font-mono font-black text-lg px-3 py-1 rounded-full ${isUrgent ? 'bg-red-600 text-white' : isWarning ? 'bg-amber-300 text-amber-950' : 'bg-white text-emerald-900'}`}>
            {timerText}
          </span>
        </div>
        <div className="h-1.5 -mx-4 bg-white/20">
          <div className="h-full bg-white transition-all duration-1000 ease-linear" style={{ width: `${Math.min(100, (timeLeft / Math.max(windowSeconds, 1)) * 100)}%` }} />
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 space-y-3">
        {/* Earning first, then who pays what */}
        <div className="text-center">
          <p className="text-sm font-bold text-slate-600">You will earn</p>
          <p className="text-4xl font-black text-emerald-700 leading-tight">{isEstimate ? '~' : ''}₹{vendorNetEarning.toLocaleString('en-IN')}</p>
          <p className="text-xs text-slate-500">{servicePayoutPct}% of base ₹{baseAmt}{travelCharge > 0 ? ` + travel ₹${travelCharge}` : ''}</p>
          <p className={`mt-2 text-sm font-bold rounded-xl px-3 py-2 ${isFullyPaid ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-900'}`}>{paymentText}</p>
        </div>

        {/* Machine and job */}
        <div className="rounded-xl border border-slate-200 p-3">
          <div className="flex items-center gap-2">
            {booking?.categoryIcon && <img src={booking.categoryIcon} alt="" className="w-6 h-6 object-contain" />}
            <h4 className="text-base font-black text-slate-900 leading-snug break-words">{primaryTitle}</h4>
          </div>
          <p className="text-xs text-slate-500">
            {[booking?.serviceCategory || booking?.categoryName || booking?.categoryId?.title, booking?.brandName].filter(Boolean).join(' • ')}
          </p>
          {itemRows.map((row, idx) => (
            <div key={idx} className="flex justify-between gap-2 text-sm mt-1">
              <span className="font-bold text-slate-700">+ {row.name}</span>
              <span className="text-emerald-800 font-bold shrink-0">{row.note}</span>
            </div>
          ))}
          {details.map(([label, value]) => (
            <div key={label} className="flex justify-between gap-2 text-sm mt-1">
              <span className="text-slate-500">{label}</span>
              <span className="font-bold text-slate-900 text-right">{value}</span>
            </div>
          ))}
        </div>

        {/* When and where */}
        <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 space-y-2">
          <div className="flex items-start gap-2">
            <FiClock className="w-4 h-4 mt-1 text-emerald-700 shrink-0" />
            <p className="text-base font-black text-slate-900 leading-snug">{scheduledDisplay}</p>
          </div>
          <div className="flex items-start gap-2">
            <FiMapPin className="w-4 h-4 mt-0.5 text-emerald-700 shrink-0" />
            <p className="text-sm text-slate-800 leading-snug break-words">
              {formatFullAddress(booking?.address) || booking?.location?.address || 'Farm address provided'}
              {distanceText && <span className="block font-bold text-emerald-700">{distanceText}</span>}
            </p>
          </div>
        </div>
      </div>

      {/* Actions stay visible; the gap keeps Decline from being tapped by mistake */}
      <div className="shrink-0 px-4 pt-2 pb-3 border-t border-slate-100 flex flex-col gap-3">
        <button
          type="button"
          disabled={!!loadingAction}
          onClick={() => handleAction(onAccept, 'accept')}
          className="w-full min-h-[56px] rounded-xl bg-emerald-700 text-white font-black text-lg active:scale-95 transition-transform flex items-center justify-center gap-2 disabled:opacity-50"
        >
          {loadingAction === 'accept' ? 'Accepting...' : 'Accept Order'} {loadingAction !== 'accept' && <FiArrowRight className="w-5 h-5" />}
        </button>
        <button
          type="button"
          disabled={!!loadingAction}
          onClick={() => handleAction(onReject, 'reject')}
          className="self-center min-h-[44px] px-6 text-red-600 font-bold text-sm flex items-center gap-1 disabled:opacity-50"
        >
          {loadingAction === 'reject' ? 'Declining...' : <><FiX className="w-4 h-4" /> Decline Order</>}
        </button>
      </div>
    </div>
  );
};

const BookingAlertModal = ({ isOpen, booking, bookings, onAccept, onReject, onAssign, onMinimize, timeLeft = 60, servicePayoutPct: propPayoutPct }) => {
  const alertsArray = bookings || (booking ? [booking] : []);
  const [servicePayoutPct, setServicePayoutPct] = useState(propPayoutPct || 90);

  useEffect(() => {
    if (propPayoutPct) {
      setServicePayoutPct(propPayoutPct);
    }
  }, [propPayoutPct]);

  useEffect(() => {
    let isMounted = true;
    const fetchPayoutSettings = async () => {
      try {
        const token = authStorage.getAccessToken('vendor');
        if (!token) return;
        const res = await fetch(`${import.meta.env.VITE_API_BASE_URL || '/api'}/vendors/settings`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        const data = await res.json();
        if (isMounted && data.success && data.data?.global) {
          const globalSettings = data.data.global;
          const commission = globalSettings.bookingCommissionPercentage ?? (100 - (globalSettings.servicePayoutPercentage ?? 90));
          setServicePayoutPct(100 - commission);
        }
      } catch (error) {
        console.error('Error fetching global vendor settings in modal:', error);
      }
    };

    if (isOpen) {
      fetchPayoutSettings();
    }
    return () => {
      isMounted = false;
    };
  }, [isOpen]);

  // The tone rings for as long as at least one request is still inside its time window, and stops when the window ends
  // (an expired card stays on screen but is dead, so it must not keep ringing). Re-checked every second.
  const [, setClock] = useState(0);
  const hasLiveAlert = isOpen && alertsArray.some(b => b && getRemainingSeconds(b, timeLeft) > 0);
  useEffect(() => {
    if (!isOpen || alertsArray.length === 0) return;
    const t = setInterval(() => setClock(c => c + 1), 1000);
    return () => clearInterval(t);
  }, [isOpen, alertsArray.length]);

  useEffect(() => {
    if (hasLiveAlert) {
      if (isSoundEnabled('vendor')) playAlertRing(true);
    } else {
      stopAlertRing();
    }
    return () => stopAlertRing();
  }, [hasLiveAlert]);

  // Lock background scrolling while modal is open
  const isAlertActive = isOpen && alertsArray.length > 0;
  useEffect(() => {
    if (!isAlertActive) return;

    const originalBodyOverflow = document.body.style.overflow;
    const originalHtmlOverflow = document.documentElement.style.overflow;

    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';

    return () => {
      document.body.style.overflow = originalBodyOverflow;
      document.documentElement.style.overflow = originalHtmlOverflow;
    };
  }, [isAlertActive]);

  if (!isOpen || alertsArray.length === 0) return null;

  const modalContent = (
    <AnimatePresence>
      <div className="fixed inset-0 z-[9999] flex flex-col items-center justify-center bg-black/80 backdrop-blur-md p-3 sm:p-4 overscroll-contain">
        {onMinimize && (
          <button onClick={() => { stopAlertRing(); onMinimize(); }} className="absolute top-4 right-4 z-50 p-2 bg-black/20 hover:bg-black/30 backdrop-blur-md rounded-full text-white transition-all active:scale-95 cursor-pointer" title="Minimize Alert">
            <FiMinimize2 className="w-5 h-5" />
          </button>
        )}

        <div className="w-full flex items-center justify-center overflow-x-auto scrollbar-hide py-1">
          <div className="flex items-center justify-center gap-3 w-full max-w-sm">
            {alertsArray.filter(b => b).map(b => (
              <BookingAlertCard
                key={b?.id || b?._id || Math.random().toString()}
                booking={b}
                onAccept={onAccept}
                onReject={onReject}
                onAssign={onAssign}
                initialTimeLeft={timeLeft}
                servicePayoutPct={servicePayoutPct}
              />
            ))}
          </div>
        </div>

        {alertsArray.length > 1 && (
          <div className="mt-2 text-center text-white text-xs font-medium animate-pulse drop-shadow-lg">
            Swipe to see all {alertsArray.length} alerts →
          </div>
        )}
      </div>
    </AnimatePresence>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
};

export default BookingAlertModal;
