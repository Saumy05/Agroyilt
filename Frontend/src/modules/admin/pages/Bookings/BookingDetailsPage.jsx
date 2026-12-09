import { fmtMinutesExact } from '../../../../utils/serverClock';
import React, { useState, useEffect, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import {
  FiArrowLeft, FiClock, FiCheckCircle, FiTruck,
  FiPackage, FiUser, FiHome, FiCreditCard,
  FiAlertCircle, FiXCircle, FiPhone, FiMessageSquare,
  FiAlertTriangle, FiShield, FiTool, FiFileText, FiExternalLink
} from 'react-icons/fi';
import { adminBookingService } from '../../../../services/adminBookingService';
import { toastManager } from '../../../../utils/toastManager';
import { formatFullAddress } from '../../../../utils/formatAddress';
import { formatDateTimeDDMMYYYY } from '../../../../utils/formatDate';
import { hourlyPayText } from '../../../../utils/workerPayment';
import CancelBookingModal from '../../components/CancelBookingModal';
import Modal from '../../components/Modal';
import { canCancelAdminBooking, hasAdminPermission } from '../../utils/adminHelpers';
import { refreshAdminCounts } from '../../utils/adminCounts';

const TERMINAL_DISPUTE_STATUSES = new Set(['RESOLVED', 'DISMISSED', 'PARTIAL_SETTLEMENT', 'resolved', 'dismissed']);

const DISPUTE_REASONS = [
  'Quality Issue',
  'Delay / Late Arrival',
  'Payment Dispute',
  'No Show',
  'Poor Driver Behavior',
  'OTP Refusal',
  'Work Not Completed',
  'Worker Absent',
  'Underpayment',
  'Overbilling',
  'Other'
];

const RESOLUTION_OPTIONS = [
  { id: 'ADMIN_COMPLETION_OVERRIDE', label: 'Complete booking without End OTP', domains: ['VENDOR_BOOKING', 'WORKER_BOOKING'] },
  { id: 'FULL_REFUND_TO_FARMER', label: 'Full refund to farmer wallet', amountField: 'refundAmount', domains: ['VENDOR_BOOKING', 'WORKER_BOOKING'] },
  { id: 'PARTIAL_SETTLEMENT', label: 'Partial settlement / partial refund', amountField: 'partial', domains: ['VENDOR_BOOKING', 'WORKER_BOOKING'] },
  { id: 'FARMER_PAYMENT_DEFAULT', label: 'Farmer payment default (close booking, pay vendor, add dues)', domains: ['VENDOR_BOOKING'] },
  { id: 'VENDOR_PENALTY', label: 'Penalise vendor', amountField: 'vendorPenaltyAmount', domains: ['VENDOR_BOOKING'] },
  { id: 'WORKER_PENALTY', label: 'Penalise worker', amountField: 'workerPayoutAdjustment', domains: ['WORKER_BOOKING'] },
  { id: 'BOOKING_CANCELLED_BY_ADMIN', label: 'Cancel booking via dispute (with optional refund)', amountField: 'optionalRefund', domains: ['VENDOR_BOOKING', 'WORKER_BOOKING'] },
  { id: 'CUSTOM_RESOLUTION', label: 'Custom resolution (with optional refund)', amountField: 'optionalRefund', domains: ['VENDOR_BOOKING', 'WORKER_BOOKING'] },
  { id: 'DISMISSED_NO_ACTION', label: 'Dismiss open dispute (no financial action)', requiresDispute: true, domains: ['VENDOR_BOOKING', 'WORKER_BOOKING'] }
];

const BookingDetailsPage = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const [booking, setBooking] = useState(null);
  const [loading, setLoading] = useState(true);

  const [showCancelModal, setShowCancelModal] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  // Support note modal
  const [showNoteModal, setShowNoteModal] = useState(false);
  const [noteText, setNoteText] = useState('');
  const [noteError, setNoteError] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  // Open dispute modal
  const [showDisputeModal, setShowDisputeModal] = useState(false);
  const [disputeParty, setDisputeParty] = useState('FARMER');
  const [disputeReason, setDisputeReason] = useState('Other');
  const [disputePriority, setDisputePriority] = useState('HIGH');
  const [disputeDesc, setDisputeDesc] = useState('');
  const [disputeAssignmentId, setDisputeAssignmentId] = useState('');
  const [disputeError, setDisputeError] = useState('');
  const [openingDispute, setOpeningDispute] = useState(false);

  // Supervisor resolve / intervention modal
  const [showResolveModal, setShowResolveModal] = useState(false);
  const [targetDisputeId, setTargetDisputeId] = useState('');
  const [resolutionType, setResolutionType] = useState('');
  const [resolutionNotes, setResolutionNotes] = useState('');
  const [resolveAmount, setResolveAmount] = useState('');
  const [workerPayoutPercent, setWorkerPayoutPercent] = useState('100');
  const [cashCollected, setCashCollected] = useState(false);
  const [resolveAssignmentId, setResolveAssignmentId] = useState('');
  const [resolveError, setResolveError] = useState('');
  const [resolving, setResolving] = useState(false);

  const canCancelPerm = hasAdminPermission('bookings.cancel');
  const canManageDisputes = hasAdminPermission('disputes.manage');
  const canLogSupport = hasAdminPermission('bookings.view') || hasAdminPermission('disputes.view') || hasAdminPermission('support.reply');

  const fetchBookingDetails = useCallback(async () => {
    try {
      setLoading(true);
      const res = await adminBookingService.getBookingById(id);
      if (res.success) {
        setBooking(res.data);
      }
    } catch (error) {
      console.error('Error fetching booking details:', error);
      toastManager.error(error.message || 'Failed to load booking details');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    fetchBookingDetails();
  }, [fetchBookingDetails]);

  const handleConfirmCancel = async (reason) => {
    if (!booking?._id) return;
    try {
      setCancelling(true);
      const res = await adminBookingService.cancelBooking(booking._id, reason);
      if (res.success) {
        toastManager.success(res.message || 'Booking cancelled successfully');
        setShowCancelModal(false);
        fetchBookingDetails();
      } else {
        toastManager.error(res.message || 'Failed to cancel booking');
      }
    } catch (error) {
      toastManager.error(error?.response?.data?.message || error?.message || 'Failed to cancel booking');
    } finally {
      setCancelling(false);
    }
  };

  const handleSaveNote = async (e) => {
    e.preventDefault();
    if (!noteText.trim()) {
      setNoteError('Please write a note.');
      return;
    }
    try {
      setNoteError('');
      setSavingNote(true);
      const res = await adminBookingService.addSupportNote(booking._id, noteText.trim());
      if (res.success) {
        toastManager.success('Support note logged');
        setNoteText('');
        setShowNoteModal(false);
        fetchBookingDetails();
      }
    } catch (error) {
      const msg = error?.message || 'Failed to save support note';
      setNoteError(msg);
      toastManager.error(msg);
    } finally {
      setSavingNote(false);
    }
  };

  const openDisputeModal = () => {
    const parties = booking?.capabilities?.parties || {};
    const defaultParty = parties.farmer ? 'FARMER' : (parties.worker ? 'WORKER' : 'VENDOR');
    setDisputeParty(defaultParty);
    setDisputeReason('Other');
    setDisputePriority('HIGH');
    setDisputeDesc('');
    setDisputeAssignmentId(booking?.workerAssignments?.[0]?._id || '');
    setDisputeError('');
    setShowDisputeModal(true);
  };

  const handleOpenDispute = async (e) => {
    e.preventDefault();
    if (!disputeDesc.trim()) {
      setDisputeError('Please enter issue details.');
      return;
    }
    try {
      setDisputeError('');
      setOpeningDispute(true);
      const res = await adminBookingService.openDispute(booking._id, {
        raisedByRole: disputeParty,
        reason: disputeReason,
        priority: disputePriority,
        description: disputeDesc.trim(),
        assignmentId: disputeAssignmentId || undefined
      });
      if (res.success) {
        toastManager.success(res.message || 'Dispute opened');
        setShowDisputeModal(false);
        refreshAdminCounts();
        fetchBookingDetails();
      }
    } catch (error) {
      const msg = error?.message || 'Failed to open dispute';
      setDisputeError(msg);
      toastManager.error(msg);
    } finally {
      setOpeningDispute(false);
    }
  };

  const openResolveModal = (preselectedDispute = null) => {
    const openDisputes = (booking?.disputes || []).filter((d) => !TERMINAL_DISPUTE_STATUSES.has(d.status));
    const chosen = preselectedDispute || openDisputes[0] || null;
    setTargetDisputeId(chosen?._id || '');
    setResolutionType('');
    setResolutionNotes('');
    setResolveAmount(booking?.capabilities?.refundCap ? String(booking.capabilities.refundCap) : '');
    setWorkerPayoutPercent('50');
    setCashCollected(false);
    setResolveAssignmentId(chosen?.assignmentId || booking?.workerAssignments?.[0]?._id || '');
    setResolveError('');
    setShowResolveModal(true);
  };

  const handleResolveSubmit = async (e) => {
    e.preventDefault();
    setResolveError('');
    if (!resolutionType) {
      setResolveError('Select a resolution action.');
      return;
    }
    if (!resolutionNotes.trim()) {
      setResolveError('Resolution notes are required.');
      return;
    }

    const bookingDomain = booking?.capabilities?.bookingDomain || (booking?.providerType === 'WORKER' ? 'WORKER_BOOKING' : 'VENDOR_BOOKING');
    const selectedDisputeObj = (booking?.disputes || []).find((d) => String(d._id) === String(targetDisputeId)) || null;
    const targetedAsgnId = selectedDisputeObj?.assignmentId || resolveAssignmentId || booking?.workerAssignments?.[0]?._id;
    const targetedAsgn = (booking?.workerAssignments || []).find((a) => String(a._id) === String(targetedAsgnId)) || null;
    const targetedAsgnOpen = Boolean(
      targetedAsgn &&
      targetedAsgn.assignmentStatus === 'CONFIRMED' &&
      targetedAsgn.completionStatus === 'PENDING' &&
      ['PENDING', 'FAILED'].includes(targetedAsgn.settlementStatus)
    );
    const isWorkerSplit = bookingDomain === 'WORKER_BOOKING' && resolutionType === 'PARTIAL_SETTLEMENT' && targetedAsgnOpen && Boolean(booking?.capabilities?.hasOpenWorkerAssignment);
    const selectedOpt = RESOLUTION_OPTIONS.find((r) => r.id === resolutionType);

    const payload = {
      disputeId: targetDisputeId || undefined,
      resolutionType,
      resolutionNotes: resolutionNotes.trim(),
      assignmentId: resolveAssignmentId || undefined
    };

    if (selectedOpt?.amountField === 'refundAmount') {
      const amt = Number(resolveAmount);
      if (!(amt > 0)) {
        setResolveError('Enter a valid refund amount.');
        return;
      }
      payload.refundAmount = amt;
    } else if (selectedOpt?.amountField === 'optionalRefund') {
      if (resolveAmount !== '' && Number(resolveAmount) > 0) {
        payload.refundAmount = Number(resolveAmount);
      }
    } else if (selectedOpt?.amountField === 'vendorPenaltyAmount') {
      const amt = Number(resolveAmount);
      if (!(amt > 0)) {
        setResolveError('Enter a valid vendor penalty amount.');
        return;
      }
      payload.vendorPenaltyAmount = amt;
    } else if (selectedOpt?.amountField === 'workerPayoutAdjustment') {
      const amt = Number(resolveAmount);
      if (!(amt > 0)) {
        setResolveError('Enter a valid worker penalty amount.');
        return;
      }
      payload.workerPayoutAdjustment = amt;
    } else if (selectedOpt?.amountField === 'partial') {
      if (isWorkerSplit) {
        const pct = Number(workerPayoutPercent);
        if (!Number.isFinite(pct) || pct < 1 || pct > 99) {
          setResolveError('Worker share must be between 1% and 99%.');
          return;
        }
        payload.workerPayoutPercent = pct;
        payload.cashCollected = cashCollected;
      } else {
        const amt = Number(resolveAmount);
        if (!(amt > 0)) {
          setResolveError('Enter a valid partial refund amount.');
          return;
        }
        payload.refundAmount = amt;
      }
    }

    try {
      setResolving(true);
      const res = await adminBookingService.resolveBookingIssue(booking._id, payload);
      if (res.success) {
        toastManager.success(res.message || 'Resolution applied successfully');
        setShowResolveModal(false);
        refreshAdminCounts();
        fetchBookingDetails();
      }
    } catch (error) {
      const msg = error?.message || 'Failed to apply resolution';
      setResolveError(msg);
      toastManager.error(msg);
    } finally {
      setResolving(false);
    }
  };

  const getStatusColor = (status) => {
    const s = status?.toLowerCase();
    if (s === 'completed') return 'bg-green-100 text-green-700';
    if (s === 'cancelled') return 'bg-red-100 text-red-700';
    if (s === 'rejected') return 'bg-rose-100 text-rose-700';
    if (s === 'in_progress') return 'bg-purple-100 text-purple-700';
    return 'bg-yellow-100 text-yellow-700';
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary-600" />
      </div>
    );
  }

  if (!booking) {
    return (
      <div className="text-center py-12">
        <FiAlertCircle className="w-12 h-12 text-gray-400 mx-auto mb-4" />
        <h2 className="text-xl font-bold text-gray-800">Booking Not Found</h2>
        <button
          onClick={() => navigate('/admin/bookings')}
          className="mt-4 text-primary-600 font-bold hover:underline"
        >
          Back to Bookings
        </button>
      </div>
    );
  }

  const bookingDomain = booking.capabilities?.bookingDomain || (booking.providerType === 'WORKER' ? 'WORKER_BOOKING' : 'VENDOR_BOOKING');
  const isWorkerBooking = bookingDomain === 'WORKER_BOOKING';
  const statusLower = String(booking.status || '').toLowerCase();
  const isCompletedBooking = booking.capabilities?.isCompleted ?? (statusLower === 'completed');
  const isTerminalBooking = booking.capabilities?.isTerminal ?? ['completed', 'cancelled', 'rejected', 'expired'].includes(statusLower);
  const openDisputes = (booking.disputes || []).filter((d) => !TERMINAL_DISPUTE_STATUSES.has(d.status));
  const showCancelBtn = canCancelPerm && (booking.capabilities?.canCancel ?? canCancelAdminBooking(booking, { isWorker: isWorkerBooking }));
  const availableParties = [
    booking.capabilities?.parties?.farmer && { value: 'FARMER', label: `Farmer (${booking.userId?.name || 'Customer'})` },
    booking.capabilities?.parties?.worker && { value: 'WORKER', label: `Worker (${booking.workerId?.name || 'Assigned Worker'})` },
    booking.capabilities?.parties?.vendor && { value: 'VENDOR', label: `Vendor (${booking.vendorId?.businessName || booking.vendorId?.name || 'Vendor'})` }
  ].filter(Boolean);

  const canForceComplete = Boolean(booking.capabilities?.canForceComplete);
  const hasOpenWorkerAssignment = Boolean(booking.capabilities?.hasOpenWorkerAssignment);
  const refundCap = Number(booking.capabilities?.refundCap || 0);
  const selectedDisputeObj = openDisputes.find((d) => String(d._id) === String(targetDisputeId)) || null;
  const targetedAsgnId = selectedDisputeObj?.assignmentId || resolveAssignmentId || booking.workerAssignments?.[0]?._id;
  const targetedAsgn = (booking.workerAssignments || []).find((a) => String(a._id) === String(targetedAsgnId)) || null;
  const targetedAsgnOpen = Boolean(
    targetedAsgn &&
    targetedAsgn.assignmentStatus === 'CONFIRMED' &&
    targetedAsgn.completionStatus === 'PENDING' &&
    ['PENDING', 'FAILED'].includes(targetedAsgn.settlementStatus)
  );
  const unstartedWorkerJob = isWorkerBooking && (
    booking.capabilities?.isUnstartedWorkerBooking ??
    (targetedAsgnOpen && targetedAsgn?.visitOtpStatus !== 'VERIFIED' && !targetedAsgn?.workStartedAt)
  );
  const isWorkerPartialSplit = isWorkerBooking && resolutionType === 'PARTIAL_SETTLEMENT' && targetedAsgnOpen && hasOpenWorkerAssignment;

  const selectedResolutionOpt = RESOLUTION_OPTIONS.find((r) => r.id === resolutionType);
  const filteredResolutionOptions = RESOLUTION_OPTIONS.filter((opt) => {
    if (!opt.domains.includes(bookingDomain)) return false;
    if (opt.requiresDispute && !targetDisputeId) return false;
    if (isTerminalBooking && ['ADMIN_COMPLETION_OVERRIDE', 'BOOKING_CANCELLED_BY_ADMIN'].includes(opt.id)) return false;
    if (opt.id === 'FARMER_PAYMENT_DEFAULT' && (isTerminalBooking && (statusLower !== 'completed' || booking.paymentStatus === 'success'))) return false;
    return true;
  });

  const getOptionDisableReason = (opt) => {
    if (opt.id === 'ADMIN_COMPLETION_OVERRIDE' && !canForceComplete) {
      return isWorkerBooking ? 'Work has not started yet' : 'Not available in this status';
    }
    if (unstartedWorkerJob && ['PARTIAL_SETTLEMENT', 'FULL_REFUND_TO_FARMER'].includes(opt.id)) {
      return 'Work not started — cancel instead';
    }
    const usesWorkerEndOtpRule = isWorkerBooking && targetedAsgnOpen && hasOpenWorkerAssignment;
    if (!usesWorkerEndOtpRule && ['PARTIAL_SETTLEMENT', 'FULL_REFUND_TO_FARMER'].includes(opt.id) && refundCap <= 0) {
      return 'No refundable online payment left';
    }
    return '';
  };

  const handleBack = () => {
    if (window.history.state?.idx > 0) {
      navigate(-1);
      return;
    }
    navigate(isWorkerBooking ? '/admin/workers/bookings' : '/admin/bookings');
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      className="space-y-6 pb-12"
    >
      {/* Header & Support Action Toolbar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={handleBack}
            aria-label="Back"
            className="p-2 hover:bg-gray-100 rounded-full transition-colors shrink-0 cursor-pointer"
          >
            <FiArrowLeft className="w-5 h-5" />
          </button>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-xl sm:text-2xl font-bold text-gray-900">Booking Details</h1>
              <span className={`px-2 py-0.5 rounded-md text-[10px] font-bold uppercase ${isWorkerBooking ? 'bg-blue-50 text-blue-700 border border-blue-200' : 'bg-emerald-50 text-emerald-700 border border-emerald-200'}`}>
                {booking.capabilities?.isWorkerRequestOnly ? 'Worker Request' : isWorkerBooking ? 'Worker Booking' : 'Vendor Booking'}
              </span>
              {openDisputes.length > 0 && (
                <span className="px-2 py-0.5 rounded-md text-[10px] font-bold uppercase bg-red-100 text-red-700 border border-red-200">
                  {openDisputes.length} Open Dispute{openDisputes.length > 1 ? 's' : ''}
                </span>
              )}
            </div>
            <p className="text-xs sm:text-sm text-gray-500 truncate">
              #{booking.bookingNumber || booking._id}
              {booking.addOnOf && (
                <span className="ml-2 text-[11px] font-bold text-amber-800 bg-amber-100 border border-amber-200 px-2 py-0.5 rounded-md">
                  Extra worker for “{booking.addOnOf.title}” (#{booking.addOnOf.bookingNumber})
                </span>
              )}
            </p>
            {booking.routingNote && (
              <p className="mt-1 text-xs text-sky-800 bg-sky-50 border border-sky-100 rounded-lg px-2.5 py-1.5">
                Sent to individual workers: {booking.routingNote}
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <span className={`px-3.5 py-1.5 rounded-full text-xs font-bold uppercase tracking-wider ${getStatusColor(booking.status)}`}>
            {booking.status?.replace(/_/g, ' ')}
          </span>
          {canLogSupport && (
            <button
              type="button"
              onClick={() => { setNoteText(''); setNoteError(''); setShowNoteModal(true); }}
              className="px-3 py-1.5 rounded-xl bg-white border border-gray-200 hover:bg-gray-50 text-gray-700 text-xs font-bold flex items-center gap-1.5 shadow-2xs transition-colors cursor-pointer"
            >
              <FiFileText className="w-3.5 h-3.5 text-gray-500" />
              Log Note
            </button>
          )}
          {canLogSupport && availableParties.length > 0 && (
            <button
              type="button"
              onClick={openDisputeModal}
              className={
                isTerminalBooking && openDisputes.length === 0
                  ? 'px-3 py-1.5 rounded-xl bg-white border border-gray-200 hover:bg-gray-50 text-gray-700 text-xs font-bold flex items-center gap-1.5 shadow-2xs transition-colors cursor-pointer'
                  : 'px-3 py-1.5 rounded-xl bg-amber-50 border border-amber-200 hover:bg-amber-100 text-amber-900 text-xs font-bold flex items-center gap-1.5 shadow-2xs transition-colors cursor-pointer'
              }
            >
              <FiAlertTriangle className={`w-3.5 h-3.5 ${isTerminalBooking && openDisputes.length === 0 ? 'text-gray-500' : 'text-amber-700'}`} />
              {isTerminalBooking && openDisputes.length === 0 ? 'Report Issue' : 'Open Dispute'}
            </button>
          )}
          {canManageDisputes && (openDisputes.length > 0 || !isTerminalBooking) && (
            <button
              type="button"
              onClick={() => openResolveModal(null)}
              className="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center gap-1.5 shadow-sm transition-colors cursor-pointer"
            >
              <FiShield className="w-3.5 h-3.5" />
              {openDisputes.length > 0 ? `Resolve Dispute (${openDisputes.length})` : 'Intervene'}
            </button>
          )}
          {showCancelBtn && (
            <button
              type="button"
              onClick={() => setShowCancelModal(true)}
              className="px-3.5 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold flex items-center gap-1.5 shadow-sm transition-colors cursor-pointer"
            >
              <FiXCircle className="w-3.5 h-3.5" />
              Cancel Booking
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left Column */}
        <div className="lg:col-span-2 space-y-6">
          {/* Booked Items */}
          <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
            <div className="px-6 py-4 border-b border-gray-50 flex items-center justify-between bg-gray-50/50">
              <h2 className="font-bold text-gray-800 flex items-center gap-2">
                <FiPackage className="text-primary-600" /> Booked Items
              </h2>
            </div>
            <div className="p-6">
              {(() => {
                const serviceName = booking.serviceName || booking.equipmentId?.name || booking.serviceId?.title || booking.bookedItems?.[0]?.card?.title || 'Service';
                const unit = booking.categoryId?.unitLabel || 'piece';
                const modeLabel = { hourly: 'Hourly', daily: 'Daily', land_based: 'Per acre', monthly: 'Monthly', distance_based: 'Per km' }[booking.rental_type];
                const scope = [
                  modeLabel,
                  booking.unitsBooked > 0 ? `${booking.unitsBooked} ${unit}${booking.unitsBooked > 1 ? 's' : ''}` : null,
                  booking.rental_type === 'hourly' && booking.estimatedDuration ? `${booking.estimatedDuration} hr` : null,
                  booking.rental_type === 'daily' && booking.estimatedDuration ? `${booking.estimatedDuration} day${booking.estimatedDuration > 1 ? 's' : ''}` : null,
                  booking.rental_type === 'land_based' && booking.landSize ? `${booking.landSize} acre` : null
                ].filter(Boolean).join(' · ');
                const implementNames = (booking.selectedImplements || []).map((i) => i.title || i.name).filter(Boolean);
                const lines = (booking.bookedItems || []).filter((i) => i?.card?.title || i?.serviceName);
                const image = booking.equipmentId?.images?.[0] || booking.serviceId?.images?.[0] || booking.serviceId?.iconUrl;
                return (
                  <div className="space-y-4">
                    <div className="flex items-center gap-4 p-4 border border-gray-100 rounded-xl">
                      <div className="w-16 h-16 bg-gray-100 rounded-lg overflow-hidden flex-shrink-0">
                        {image ? <img src={image} alt={serviceName} className="w-full h-full object-cover" />
                          : <div className="w-full h-full flex items-center justify-center text-gray-400"><FiPackage /></div>}
                      </div>
                      <div className="flex-1 min-w-0">
                        <h4 className="font-bold text-gray-800">{serviceName}</h4>
                        <p className="text-xs text-gray-500">
                          {[booking.categoryId?.title || booking.serviceCategory, booking.equipmentId?.modelNumber].filter(Boolean).join(' · ')}
                        </p>
                        {scope && <p className="text-xs text-gray-500 mt-0.5">{scope}</p>}
                        {implementNames.length > 0 && (
                          <p className="text-xs text-gray-500 mt-0.5">With: {implementNames.join(', ')}</p>
                        )}
                      </div>
                      <div className="text-right">
                        <p className="text-[10px] uppercase tracking-wider text-gray-400 font-bold">{isWorkerBooking ? 'Worker wage' : 'Quoted'}</p>
                        <p className="font-bold text-gray-900">₹{Number(booking.basePrice || booking.workerPayment?.grossAmount || booking.finalAmount || 0).toLocaleString('en-IN')}</p>
                      </div>
                    </div>
                    {lines.length > 1 && lines.slice(1).map((it, idx) => (
                      <div key={idx} className="flex justify-between text-sm text-gray-600 px-2">
                        <span>{it.quantity > 1 ? `${it.quantity} × ` : ''}{it.card?.title || it.serviceName}</span>
                        <span className="font-semibold text-gray-800">₹{Number((it.card?.price || 0) * (it.quantity || 1)).toLocaleString('en-IN')}</span>
                      </div>
                    ))}
                  </div>
                );
              })()}
            </div>
          </div>

          {/* Assigned Workers Roster (for multi-worker / team / assignment clarity) */}
          {Array.isArray(booking.workerAssignments) && booking.workerAssignments.length > 0 && (
            <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
              <h2 className="font-bold text-gray-800 flex items-center gap-2 mb-4">
                <FiTool className="text-primary-600" /> Assigned Worker{booking.workerAssignments.length > 1 ? `s (${booking.workerAssignments.length})` : ''}
              </h2>
              <div className="space-y-3">
                {booking.workerAssignments.map((asgn) => {
                  const w = asgn.workerId || {};
                  const isCurrent = booking._id && String(asgn.legacyBookingId) === String(booking._id);
                  return (
                    <div
                      key={asgn._id}
                      className={`p-3.5 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${isCurrent ? 'border-primary-200 bg-primary-50/30' : 'border-gray-100 bg-gray-50/50'}`}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-bold text-sm text-gray-900">{w.name || 'Worker'}</span>
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-gray-100 text-gray-700">
                            {w.workerType === 'TEAM_LEADER' ? 'Team Leader' : w.isOfflineMember ? 'Offline Member' : 'Worker'}
                          </span>
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-blue-50 text-blue-700">
                            {asgn.assignmentStatus} · {asgn.completionStatus}
                          </span>
                        </div>
                        <div className="flex items-center gap-3 text-xs text-gray-500 flex-wrap">
                          {w.phone && (
                            <a href={`tel:${String(w.phone).replace(/[^\d+]/g, '')}`} className="text-primary-700 font-semibold hover:underline flex items-center gap-1">
                              <FiPhone className="w-3 h-3" /> {w.phone}
                            </a>
                          )}
                          <span>Pay: ₹{Number(asgn.grossAmount ?? asgn.agreedRate ?? 0).toLocaleString('en-IN')}</span>
                          <span>Settlement: {asgn.settlementStatus || 'PENDING'}</span>
                        </div>
                      </div>
                      {asgn.legacyBookingId && !isCurrent && (
                        <button
                          type="button"
                          onClick={() => navigate(`/admin/bookings/${asgn.legacyBookingId}`)}
                          className="px-3 py-1.5 rounded-lg bg-white border border-gray-200 text-xs font-bold text-gray-700 hover:bg-gray-50 shrink-0"
                        >
                          Open Worker Job →
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Support Tickets & Disputes Panel */}
          <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 space-y-4">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <h2 className="font-bold text-gray-800 flex items-center gap-2">
                <FiMessageSquare className="text-primary-600" /> Support Tickets & Disputes
              </h2>
              <div className="flex items-center gap-3 flex-wrap">
                {canManageDisputes && isTerminalBooking && openDisputes.length === 0 && (
                  <button
                    type="button"
                    onClick={() => openResolveModal(null)}
                    className="text-xs font-bold text-gray-600 hover:text-gray-900 hover:underline cursor-pointer"
                  >
                    Post-Booking Adjustment
                  </button>
                )}
                {canLogSupport && availableParties.length > 0 && (
                  <button
                    type="button"
                    onClick={openDisputeModal}
                    className="text-xs font-bold text-amber-700 hover:text-amber-800 hover:underline cursor-pointer"
                  >
                    + Log New Dispute
                  </button>
                )}
              </div>
            </div>

            {(!booking.disputes?.length && !booking.supportTickets?.length) ? (
              <div className="rounded-xl border border-dashed border-gray-200 p-4 text-center text-xs text-gray-500">
                No support tickets or disputes recorded for this booking yet.
              </div>
            ) : (
              <div className="space-y-3">
                {(booking.disputes || []).map((d) => {
                  const isOpen = !TERMINAL_DISPUTE_STATUSES.has(d.status);
                  return (
                    <div key={d._id} className={`p-4 rounded-xl border space-y-2 ${isOpen ? 'border-amber-200 bg-amber-50/40' : 'border-gray-100 bg-gray-50/50'}`}>
                      <div className="flex items-start justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${isOpen ? 'bg-red-100 text-red-700' : 'bg-emerald-100 text-emerald-700'}`}>
                            {d.status}
                          </span>
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-gray-100 text-gray-700">{d.priority}</span>
                          <span className="text-xs font-bold text-gray-900">{d.reason}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          {isOpen && canManageDisputes && (
                            <button
                              type="button"
                              onClick={() => openResolveModal(d)}
                              className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold cursor-pointer"
                            >
                              Resolve
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => navigate(`/admin/disputes?disputeId=${d._id}`)}
                            className="px-2.5 py-1 rounded-lg bg-white border border-gray-200 text-gray-700 hover:bg-gray-50 text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                          >
                            Open Dispute <FiExternalLink className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                      <p className="text-xs text-gray-700">{d.description}</p>
                      <div className="flex items-center gap-3 text-[11px] text-gray-500 flex-wrap">
                        <span>Raised by: <b>{d.raiser?.name || d.raisedByRole}</b> ({d.raisedByRole})</span>
                        {d.raiser?.phone && (
                          <a href={`tel:${String(d.raiser.phone).replace(/[^\d+]/g, '')}`} className="text-primary-700 font-semibold hover:underline">
                            📞 {d.raiser.phone}
                          </a>
                        )}
                        {d.sourceTicketId?.ticketNumber && (
                          <span>Ticket #{d.sourceTicketId.ticketNumber}</span>
                        )}
                      </div>
                      {!isOpen && d.resolutionNotes && (
                        <p className="text-[11px] text-emerald-800 bg-emerald-50 border border-emerald-100 rounded-lg px-2.5 py-1.5">
                          <b>Resolution ({d.resolutionType}):</b> {d.resolutionNotes}
                          {Number(d.resolutionFinancials?.refundedToFarmer) > 0 && ` · Refunded ₹${d.resolutionFinancials.refundedToFarmer}`}
                        </p>
                      )}
                    </div>
                  );
                })}

                {(booking.supportTickets || []).map((t) => (
                  <div key={t._id} className="p-3.5 rounded-xl border border-gray-100 bg-gray-50/50 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="space-y-0.5 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-mono text-xs font-bold text-primary-700">#{t.ticketNumber}</span>
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-50 text-blue-700">{t.status}</span>
                        <span className="text-[10px] font-bold text-gray-500 uppercase">{t.category}</span>
                      </div>
                      <p className="text-xs font-bold text-gray-800 truncate">{t.subject}</p>
                      <p className="text-[11px] text-gray-500">
                        {t.name} ({t.createdByRole}){t.phone ? ` · ${t.phone}` : ''}{t.assignedAdminName ? ` · Agent: ${t.assignedAdminName}` : ''}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => navigate(`/admin/support?ticketId=${t._id}`)}
                      className="px-3 py-1.5 rounded-lg bg-white border border-gray-200 text-gray-700 hover:bg-gray-50 text-[11px] font-bold flex items-center gap-1 shrink-0 cursor-pointer"
                    >
                      Open Ticket <FiExternalLink className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Activity Timeline */}
          <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
            <h2 className="font-bold text-gray-800 flex items-center gap-2 mb-6">
              <FiClock className="text-primary-600" /> Activity Timeline
            </h2>
            {(() => {
              const actorWord = isWorkerBooking ? 'worker' : 'vendor';
              const ActorWord = isWorkerBooking ? 'Worker' : 'Vendor';
              const cancelledBy = booking.cancelledBy ? ` by ${booking.cancelledBy}` : '';
              const events = [
                { at: booking.createdAt, label: 'Booking placed', dot: 'bg-green-500' },
                { at: booking.acceptedAt, label: `Accepted by ${actorWord}`, dot: 'bg-primary-500' },
                { at: booking.assignedAt, label: isWorkerBooking ? 'Worker assigned' : 'Operator assigned', dot: 'bg-primary-500' },
                { at: booking.journeyStartedAt, label: `${ActorWord} on the way`, dot: 'bg-primary-500' },
                { at: booking.visitedAt, label: `${ActorWord} reached the farm`, dot: 'bg-primary-500' },
                { at: booking.startedAt, label: booking.rental_type && booking.fulfillmentMode === 'rental' ? 'Equipment handed over' : 'Work started', dot: 'bg-primary-500' },
                { at: booking.completedAt, label: booking.fulfillmentMode === 'rental' ? 'Equipment returned' : 'Work completed', dot: 'bg-green-500' },
                { at: booking.cashCollectedAt, label: `Cash collected by ${actorWord}`, dot: 'bg-green-500' },
                { at: booking.reviewedAt, label: `Farmer rated the service${booking.rating ? ` (${booking.rating}/5)` : ''}`, dot: 'bg-yellow-500' },
                { at: booking.cancelledAt, label: `Cancelled${cancelledBy}`, note: booking.cancellationReason, dot: 'bg-red-500' },
                ...(booking.moneyEvents || []).map((t) => {
                  const ref = t.razorpayPaymentId || t.referenceId;
                  const refNote = ref ? `Ref: ${ref}` : t.description;
                  return t.type === 'refund'
                    ? { at: t.createdAt, label: `Refunded ₹${Number(t.amount).toLocaleString('en-IN')} to the farmer's wallet`, note: refNote, dot: 'bg-blue-500' }
                    : { at: t.createdAt, label: `Farmer paid ₹${Number(t.amount).toLocaleString('en-IN')}${t.paymentMethod ? ` (${String(t.paymentMethod).replace(/_/g, ' ')})` : ''}`, note: refNote, dot: 'bg-green-500' };
                })
              ].filter((e) => e.at && !Number.isNaN(new Date(e.at).getTime()))
                .sort((x, y) => new Date(x.at) - new Date(y.at));
              return (
                <div className="relative pl-6 border-l-2 border-gray-100 space-y-8">
                  {events.map((e, idx) => (
                    <div key={idx} className="relative pb-1">
                      <div className={`absolute -left-[30px] top-0 w-4 h-4 rounded-full ${e.dot} border-4 border-white shadow-sm`} />
                      <p className="text-sm font-bold text-gray-800">{e.label}</p>
                      <p className="text-xs text-gray-500">{formatDateTimeDDMMYYYY(e.at)}</p>
                      {e.note && <p className="text-xs text-gray-400 mt-1 italic">"{e.note}"</p>}
                    </div>
                  ))}
                </div>
              );
            })()}
          </div>

          {/* Admin Action & Support Notes History */}
          {Array.isArray(booking.adminAuditLogs) && booking.adminAuditLogs.length > 0 && (
            <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
              <h2 className="font-bold text-gray-800 flex items-center gap-2 mb-4">
                <FiCheckCircle className="text-primary-600" /> Admin Action & Support Notes
              </h2>
              <div className="space-y-2.5">
                {booking.adminAuditLogs.map((log, idx) => (
                  <div key={log._id || idx} className="p-3 rounded-xl bg-gray-50 border border-gray-100 text-xs space-y-1">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="font-bold text-gray-900">
                        {log.adminName} <span className="text-[10px] font-semibold text-gray-500 uppercase">({log.action?.replace(/_/g, ' ')})</span>
                      </span>
                      <span className="text-[11px] text-gray-400">{formatDateTimeDDMMYYYY(log.createdAt)}</span>
                    </div>
                    <p className="text-gray-700">{log.description}</p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Right Column: Party Info, Timing, Payment */}
        <div className="space-y-6">
          {/* Customer / Farmer + Assigned Provider Info */}
          <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
            <h2 className="font-bold text-gray-800 flex items-center gap-2 mb-4">
              <FiUser className="text-primary-600" /> Customer Info
            </h2>
            <div className="flex items-center gap-4 mb-4">
              <div className="w-12 h-12 bg-primary-50 rounded-full flex items-center justify-center text-xl font-bold text-primary-700 uppercase">
                {booking.userId?.name?.charAt(0) || 'U'}
              </div>
              <div className="min-w-0">
                <h3 className="font-bold text-gray-900 truncate">{booking.userId?.name || booking.customerName || 'Guest User'}</h3>
                {(booking.userId?.phone || booking.customerPhone) && (
                  <a
                    href={`tel:${String(booking.userId?.phone || booking.customerPhone).replace(/[^\d+]/g, '')}`}
                    className="text-xs font-semibold text-primary-700 hover:underline inline-flex items-center gap-1"
                  >
                    <FiPhone className="w-3 h-3" /> {booking.userId?.phone || booking.customerPhone}
                  </a>
                )}
                {booking.userId?.email && <p className="text-xs text-gray-400 truncate">{booking.userId.email}</p>}
              </div>
            </div>
            <div className="space-y-3 pt-4 border-t border-gray-50">
              <div className="flex items-start gap-3">
                <FiHome className="text-gray-400 mt-0.5 flex-shrink-0" />
                <div className="min-w-0">
                  <p className="text-[10px] uppercase tracking-wider text-gray-400 font-bold">Farm / service address</p>
                  <p className="text-xs text-gray-600 break-words">
                    {formatFullAddress(booking.address) || 'No address on this booking'}
                  </p>
                  {booking.address?.lat && booking.address?.lng && (
                    <a
                      href={`https://www.google.com/maps/search/?api=1&query=${booking.address.lat},${booking.address.lng}`}
                      target="_blank"
                      rel="noreferrer"
                      className="text-[11px] font-semibold text-primary-600 hover:underline inline-block mt-1"
                    >
                      Open in Maps
                    </a>
                  )}
                </div>
              </div>

              {booking.workerId && (
                <div className="flex items-start gap-3 pt-2 border-t border-gray-50">
                  <FiTool className="text-gray-400 mt-0.5 flex-shrink-0" />
                  <div className="min-w-0">
                    <p className="text-[10px] uppercase tracking-wider text-gray-400 font-bold">
                      {booking.workerId.workerType === 'TEAM_LEADER' ? 'Team Leader' : 'Assigned Worker'}
                    </p>
                    <p className="text-xs text-gray-800 font-semibold">{booking.workerId.name}</p>
                    {booking.workerId.phone && (
                      <a
                        href={`tel:${String(booking.workerId.phone).replace(/[^\d+]/g, '')}`}
                        className="text-xs font-semibold text-primary-700 hover:underline inline-flex items-center gap-1 mt-0.5"
                      >
                        <FiPhone className="w-3 h-3" /> {booking.workerId.phone}
                      </a>
                    )}
                    {booking.workerId.rating != null && (
                      <p className="text-[11px] text-gray-500 mt-0.5">
                        ★ {Number(booking.workerId.rating).toFixed(1)} · {booking.workerId.completedJobs || 0} completed jobs
                      </p>
                    )}
                  </div>
                </div>
              )}

              {booking.vendorId && (
                <div className="flex items-start gap-3 pt-2 border-t border-gray-50">
                  <FiTruck className="text-gray-400 mt-0.5 flex-shrink-0" />
                  <div className="min-w-0">
                    <p className="text-[10px] uppercase tracking-wider text-gray-400 font-bold">Vendor</p>
                    <p className="text-xs text-gray-800 font-semibold">{booking.vendorId.businessName || booking.vendorId.name}</p>
                    {booking.vendorId.phone && (
                      <a
                        href={`tel:${String(booking.vendorId.phone).replace(/[^\d+]/g, '')}`}
                        className="text-xs font-semibold text-primary-700 hover:underline inline-flex items-center gap-1 mt-0.5"
                      >
                        <FiPhone className="w-3 h-3" /> {booking.vendorId.phone}
                      </a>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Work & Break Time */}
          {booking.workerTiming && booking.workerTiming.days?.length > 0 && (
            <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
              <h2 className="font-bold text-gray-800 flex items-center gap-2 mb-1">
                <FiClock className="text-primary-600" /> Work & Break Time
              </h2>
              <p className="text-[11px] text-gray-400 mb-4">
                Break allowance: {booking.workerTiming.breakAllowanceMinutes} min per working day, shared by all that day's breaks. Work time leaves the break out.
              </p>
              <div className="space-y-2">
                {booking.workerTiming.days.map((d) => {
                  const t = (v) => (v ? new Date(v).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true }) : '—');
                  return (
                    <div key={d.day} className="flex flex-wrap items-center justify-between gap-2 border border-gray-100 rounded-xl p-3 text-xs">
                      <span className="font-bold text-gray-800">{booking.workerTiming.bookingType === 'DAILY' ? `Day ${d.day}` : (booking.workerTiming.bookingType === 'THEKA' ? 'Contract Task' : 'Work')}</span>
                      <span className="text-gray-500">Started {t(d.workStartedAt)}{d.workEndedAt ? ` · Ended ${t(d.workEndedAt)}` : (d.workStartedAt ? ' · running' : '')}</span>
                      <span className="text-amber-700 font-semibold">Break {fmtMinutesExact(d.breakMinutes)}{d.onBreak ? ' (on break now)' : ''}</span>
                      <span className="font-bold text-gray-900">Work {d.workMinutes == null ? '—' : fmtMinutesExact(d.workMinutes)}</span>
                    </div>
                  );
                })}
              </div>
              {booking.workerTiming.pay && (
                <div className={`mt-3 rounded-xl p-3 text-xs border ${booking.workerTiming.pay.payFullTime ? 'bg-emerald-50 border-emerald-200 text-emerald-900' : 'bg-gray-50 border-gray-100 text-gray-700'}`}>
                  <span className="font-bold">{hourlyPayText(booking.workerTiming.pay)}</span>
                  {booking.workerTiming.pay.payFullTime && booking.workerTiming.pay.payFullTimeAt && (
                    <span className="block text-[11px] mt-0.5 text-emerald-700">
                      Chosen by the farmer on {new Date(booking.workerTiming.pay.payFullTimeAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true })}. Normal commission applied.
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Payment Summary */}
          {(() => {
            const bill = booking.bill;
            const wp = isWorkerBooking ? booking.workerPayment : null;
            const n = (v) => Number(v) || 0;
            const money = (v) => `₹${n(v).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
            const feePct = bill?.payoutConfig?.platformFeePercentage || booking.platformFeePercentage;
            const gstPct = bill?.payoutConfig?.serviceGstPercentage ?? booking.gstPercentage;
            const billTotal = bill ? n(bill.grandTotal) : n(booking.finalAmount ?? booking.totalAmount ?? booking.agreedRate ?? booking.basePrice);
            const showQuote = !bill || (billTotal === 0 && n(booking.advancePaidAmount) > 0);
            const rows = wp ? [
              { label: `Agreed rate (per ${String(wp.rateUnit || '').toLowerCase() === 'theka' ? 'theka' : String(wp.rateUnit || '').toLowerCase().startsWith('hour') ? 'hour' : 'day'})`, value: n(wp.agreedRate) },
              { label: `Worker wage (gross)${booking.workerTiming?.pay?.payFullTime ? ' — full booked time, farmer\'s choice' : ''}`, value: n(wp.grossAmount) },
              { label: `Platform commission${wp.commissionRate ? ` (${wp.commissionRate}%)` : ''}`, value: n(wp.commissionAmount) },
              { label: 'Worker earns (net)', value: n(wp.netEarning) }
            ] : !showQuote ? [
              { label: 'Service charges', value: n(bill.totalServiceBase) },
              { label: 'Parts & materials', value: n(bill.totalPartsBase), hideZero: true },
              { label: `GST${gstPct != null ? ` (${gstPct}%)` : ''}`, value: n(bill.totalGST) },
              { label: 'Visiting charges', value: n(bill.visitingCharges), hideZero: true },
              { label: 'Transport charges', value: n(bill.transportCharges), hideZero: true },
              { label: 'Travel charge (to vendor)', value: n(bill.travelCharge), hideZero: true },
              { label: `Platform fee${feePct ? ` (${feePct}%)` : ''}`, value: n(bill.platformFee), hideZero: true },
              { label: 'Cancellation penalty', value: n(bill.penaltyCharges), hideZero: true }
            ] : [
              { label: 'Base service charge', value: n(booking.basePrice) },
              ...(n(booking.discount) > 0 ? [{ label: booking.discountFundedBy === 'vendor' ? `Vendor offer${booking.vendorOffer?.title ? ` (${booking.vendorOffer.title})` : ''} · paid by vendor` : `Promo discount${booking.couponCode ? ` (${booking.couponCode})` : ''} · paid by platform`, value: -n(booking.discount), isCredit: true }] : []),
              { label: `GST${gstPct != null ? ` (${gstPct}%)` : ''}`, value: n(booking.tax) },
              { label: 'Visiting charges', value: n(booking.visitingCharges), hideZero: true },
              { label: 'Travel charge (to vendor)', value: n(booking.travelCharge), hideZero: true },
              { label: `Platform fee${feePct ? ` (${feePct}%)` : ''}`, value: n(booking.platformFee), hideZero: true },
              { label: 'Cancellation penalty', value: n(booking.penalty), hideZero: true }
            ];
            const total = wp ? n(wp.grossAmount) : showQuote
              ? n(booking.basePrice) - n(booking.discount) + n(booking.tax) + n(booking.platformFee) + n(booking.visitingCharges) + n(booking.travelCharge) + n(booking.penalty)
              : billTotal;
            const platformEarning = bill ? n(bill.companyRevenue) - n(bill.totalGST) : 0;
            return (
              <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
                <h2 className="font-bold text-gray-800 flex items-center gap-2 mb-1">
                  <FiCreditCard className="text-primary-600" /> Payment Summary
                </h2>
                <p className="text-[11px] text-gray-400 mb-4">{!showQuote ? 'From the final bill' : bill ? 'Quoted at booking. Nothing was billed (see below)' : 'Quoted at booking (no final bill yet)'}</p>
                <div className="space-y-3">
                  {rows.filter((r) => !(r.hideZero && r.value === 0)).map((r) => (
                    <div key={r.label} className="flex justify-between text-sm text-gray-500">
                      <span>{r.label}</span>
                      <span className={`font-semibold ${r.isCredit ? 'text-emerald-600' : 'text-gray-800'}`}>
                        {r.isCredit ? `- ${money(Math.abs(r.value))}` : money(r.value)}
                      </span>
                    </div>
                  ))}
                  <div className="pt-3 border-t border-gray-50 flex justify-between font-bold text-lg text-gray-900">
                    <span>{showQuote && bill ? 'Quoted total' : 'Total'}</span>
                    <span>{money(total)}</span>
                  </div>

                  {bill && !showQuote && (
                    <div className="mt-2 rounded-lg p-3 border border-emerald-100 bg-emerald-50/50 space-y-1.5 text-xs">
                      <p className="text-[10px] uppercase tracking-wider text-emerald-700 font-bold">Who gets what</p>
                      <div className="flex justify-between text-gray-600"><span>Vendor earning</span><span className="font-semibold text-gray-800">{money(bill.vendorTotalEarning)}</span></div>
                      <div className="flex justify-between text-gray-600"><span>Platform earning (commission + fee)</span><span className="font-semibold text-gray-800">{money(platformEarning)}</span></div>
                      <div className="flex justify-between text-gray-600"><span>GST collected</span><span className="font-semibold text-gray-800">{money(bill.totalGST)}</span></div>
                    </div>
                  )}

                  {(n(booking.advancePaidAmount) > 0 || n(booking.refundedAmount) > 0) && (
                    <div className="mt-2 rounded-lg p-3 border border-blue-100 bg-blue-50/50 space-y-1.5 text-xs">
                      <p className="text-[10px] uppercase tracking-wider text-blue-700 font-bold">Quote, bill & refund</p>
                      <div className="flex justify-between text-gray-600"><span>Quoted at booking</span><span className="font-semibold text-gray-800">{money(n(booking.basePrice) - n(booking.discount) + n(booking.tax) + n(booking.platformFee) + n(booking.visitingCharges) + n(booking.travelCharge))}</span></div>
                      <div className="flex justify-between text-gray-600"><span>Paid by the farmer</span><span className="font-semibold text-gray-800">{money(booking.advancePaidAmount)}</span></div>
                      <div className="flex justify-between text-gray-600"><span>Final bill</span><span className="font-semibold text-gray-800">{money(billTotal)}</span></div>
                      {bill && billTotal === 0 && (
                        <p className="text-[11px] text-amber-700">No billable work was recorded, so nothing was charged.</p>
                      )}
                      {n(booking.refundedAmount) > 0 && (
                        <div className="flex justify-between font-bold text-blue-700"><span>Refunded to the farmer</span><span>{money(booking.refundedAmount)}</span></div>
                      )}
                    </div>
                  )}

                  <div className="mt-2 bg-gray-50 rounded-lg p-3 border border-gray-100 space-y-1.5 text-xs">
                    <div className="flex justify-between"><span className="text-gray-500">Payment status</span><span className="font-bold text-gray-800 uppercase">{(booking.paymentStatus || 'pending').replace(/_/g, ' ')}</span></div>
                    {booking.paymentMethod && (
                      <div className="flex justify-between"><span className="text-gray-500">Method</span><span className="font-bold text-gray-800 uppercase">{String(booking.paymentMethod).replace(/_/g, ' ')}</span></div>
                    )}
                    {n(booking.advancePaidAmount) > 0 && (
                      <div className="flex justify-between"><span className="text-gray-500">Paid in advance</span><span className="font-bold text-gray-800">{money(booking.advancePaidAmount)}</span></div>
                    )}
                    {n(booking.refundedAmount) > 0 && (
                      <div className="flex justify-between"><span className="text-gray-500">Refunded to farmer</span><span className="font-bold text-gray-800">{money(booking.refundedAmount)}</span></div>
                    )}
                    {booking.razorpayPaymentId && (
                      <div className="flex justify-between gap-2"><span className="text-gray-500 shrink-0">Gateway Payment ID</span><span className="font-mono text-[11px] text-gray-700 truncate">{booking.razorpayPaymentId}</span></div>
                    )}
                    {booking.razorpayOrderId && (
                      <div className="flex justify-between gap-2"><span className="text-gray-500 shrink-0">Gateway Order ID</span><span className="font-mono text-[11px] text-gray-700 truncate">{booking.razorpayOrderId}</span></div>
                    )}
                  </div>
                </div>
              </div>
            );
          })()}
        </div>
      </div>

      {/* Cancel Booking Modal */}
      <CancelBookingModal
        isOpen={showCancelModal}
        onClose={() => setShowCancelModal(false)}
        onConfirm={handleConfirmCancel}
        loading={cancelling}
        reference={booking.bookingNumber || booking._id?.slice(-8)}
        farmerName={booking.userId?.name || ''}
        subtitle={booking.status ? `Status: ${booking.status.replace(/_/g, ' ')}` : ''}
      />

      {/* Support Note Modal */}
      <Modal isOpen={showNoteModal} onClose={() => !savingNote && setShowNoteModal(false)} title="Log Support / Call Note" size="sm">
        <form onSubmit={handleSaveNote} className="space-y-4">
          {noteError && (
            <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs font-semibold text-red-700">
              {noteError}
            </div>
          )}
          <p className="text-xs text-gray-500">
            Record what the farmer, worker, or vendor told support on phone/WhatsApp. Saved permanently to this booking's audit history.
          </p>
          <textarea
            value={noteText}
            onChange={(e) => setNoteText(e.target.value)}
            maxLength={1000}
            rows={4}
            placeholder="e.g. Called farmer and worker; agreed on 2 hrs late start..."
            className="w-full p-3 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-primary-500 outline-none"
          />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setShowNoteModal(false)} className="px-4 py-2 rounded-xl bg-gray-100 text-gray-700 text-xs font-bold">
              Cancel
            </button>
            <button type="submit" disabled={savingNote || !noteText.trim()} className="px-4 py-2 rounded-xl bg-primary-600 text-white text-xs font-bold disabled:opacity-50">
              {savingNote ? 'Saving...' : 'Save Note'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Open Dispute Modal */}
      <Modal isOpen={showDisputeModal} onClose={() => !openingDispute && setShowDisputeModal(false)} title="Open Dispute for Booking" size="md">
        <form onSubmit={handleOpenDispute} className="space-y-4">
          {disputeError && (
            <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs font-semibold text-red-700">
              {disputeError}
            </div>
          )}
          <p className="text-xs text-gray-500">
            Log an official Dispute case directly for <b>#{booking.bookingNumber}</b> so supervisors can apply refunds, OTP overrides, or pay splits.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Issue Reported By</label>
              <select
                value={disputeParty}
                onChange={(e) => setDisputeParty(e.target.value)}
                className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
              >
                {availableParties.map((p) => (
                  <option key={p.value} value={p.value}>{p.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Priority</label>
              <select
                value={disputePriority}
                onChange={(e) => setDisputePriority(e.target.value)}
                className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
              >
                <option value="LOW">Low</option>
                <option value="MEDIUM">Medium</option>
                <option value="HIGH">High</option>
                <option value="URGENT">Urgent</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold text-gray-700 mb-1">Reason</label>
            <select
              value={disputeReason}
              onChange={(e) => setDisputeReason(e.target.value)}
              className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
            >
              {DISPUTE_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          </div>

          {booking.workerAssignments?.length > 1 && (
            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Specific Worker Job (Optional)</label>
              <select
                value={disputeAssignmentId}
                onChange={(e) => setDisputeAssignmentId(e.target.value)}
                className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
              >
                <option value="">All / General</option>
                {booking.workerAssignments.map((a) => (
                  <option key={a._id} value={a._id}>{a.workerId?.name || 'Worker'} ({a.assignmentStatus})</option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label className="block text-xs font-bold text-gray-700 mb-1">Description</label>
            <textarea
              value={disputeDesc}
              onChange={(e) => setDisputeDesc(e.target.value)}
              rows={3}
              maxLength={2000}
              placeholder="Describe the issue reported to support..."
              className="w-full p-3 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-amber-500 outline-none"
            />
          </div>

          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setShowDisputeModal(false)} className="px-4 py-2 rounded-xl bg-gray-100 text-gray-700 text-xs font-bold">
              Cancel
            </button>
            <button type="submit" disabled={openingDispute || !disputeDesc.trim()} className="px-4 py-2 rounded-xl bg-amber-600 text-white text-xs font-bold disabled:opacity-50">
              {openingDispute ? 'Opening...' : 'Open Dispute'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Supervisor Resolution / Intervention Modal */}
      <Modal
        isOpen={showResolveModal}
        onClose={() => !resolving && setShowResolveModal(false)}
        title={targetDisputeId ? 'Resolve Dispute' : (isTerminalBooking ? 'Post-Booking Adjustment' : 'Supervisor Booking Intervention')}
        size="md"
      >
        <form onSubmit={handleResolveSubmit} className="space-y-4">
          {isCompletedBooking && !targetDisputeId && (
            <div className="p-3 rounded-xl bg-gray-50 border border-gray-200 text-xs text-gray-600">
              This booking is already <b>COMPLETED</b>. Only post-completion adjustments (refunds, provider penalties, or custom notes) are available.
            </div>
          )}
          {resolveError && (
            <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs font-semibold text-red-700">
              {resolveError}
            </div>
          )}
          {openDisputes.length > 0 && (
            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Target Open Dispute (Optional)</label>
              <select
                value={targetDisputeId}
                onChange={(e) => {
                  const nextVal = e.target.value;
                  setTargetDisputeId(nextVal);
                  if (!nextVal && resolutionType === 'DISMISSED_NO_ACTION') {
                    setResolutionType('');
                  }
                }}
                className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
              >
                <option value="">Direct booking intervention (no specific dispute)</option>
                {openDisputes.map((d) => (
                  <option key={d._id} value={d._id}>
                    {d.reason} — {d.raiser?.name || d.raisedByRole} ({d.status})
                  </option>
                ))}
              </select>
            </div>
          )}

          {booking.workerAssignments?.length > 1 && !targetDisputeId && (
            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Worker Job Target</label>
              <select
                value={resolveAssignmentId}
                onChange={(e) => setResolveAssignmentId(e.target.value)}
                className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
              >
                {booking.workerAssignments.map((a) => (
                  <option key={a._id} value={a._id}>{a.workerId?.name || 'Worker'} ({a.assignmentStatus} · {a.completionStatus})</option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label className="block text-xs font-bold text-gray-700 mb-1">Resolution Action</label>
            <select
              value={resolutionType}
              onChange={(e) => { setResolutionType(e.target.value); setResolveError(''); }}
              className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
            >
              <option value="">Select resolution…</option>
              {filteredResolutionOptions.map((opt) => {
                const disableReason = getOptionDisableReason(opt);
                const disabled = Boolean(disableReason);
                return (
                  <option key={opt.id} value={opt.id} disabled={disabled}>
                    {opt.label}{disabled ? ` (${disableReason})` : ''}
                  </option>
                );
              })}
            </select>
          </div>

          {isWorkerPartialSplit && (
            <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 space-y-2.5 text-xs">
              <p className="font-bold text-amber-900">Worker Pay Split (1–99%)</p>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min="1"
                  max="99"
                  value={workerPayoutPercent}
                  onChange={(e) => setWorkerPayoutPercent(e.target.value)}
                  className="w-24 px-3 py-1.5 bg-white border border-amber-200 rounded-lg font-bold text-center"
                />
                <span className="font-bold text-amber-900">% goes to worker (remainder refunded if prepaid online)</span>
              </div>
              <label className="flex items-center gap-2 text-amber-900">
                <input type="checkbox" checked={cashCollected} onChange={(e) => setCashCollected(e.target.checked)} />
                <span>For cash jobs: confirm worker already collected cash from farmer</span>
              </label>
            </div>
          )}

          {selectedResolutionOpt?.amountField && !isWorkerPartialSplit && (
            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">
                {selectedResolutionOpt.amountField === 'vendorPenaltyAmount'
                  ? 'Vendor Penalty Amount (₹)'
                  : selectedResolutionOpt.amountField === 'workerPayoutAdjustment'
                  ? 'Worker Penalty Amount (₹)'
                  : selectedResolutionOpt.amountField === 'optionalRefund'
                  ? 'Optional Refund to Farmer (₹)'
                  : 'Refund Amount to Farmer (₹)'}
                {['refundAmount', 'partial', 'optionalRefund'].includes(selectedResolutionOpt.amountField) && (
                  <span className="ml-2 text-[11px] font-normal text-gray-500">
                    (Max refundable: ₹{Number(booking.capabilities?.refundCap || 0).toLocaleString('en-IN')})
                  </span>
                )}
              </label>
              <input
                type="number"
                min={selectedResolutionOpt.amountField === 'optionalRefund' ? '0' : '1'}
                max={['refundAmount', 'partial', 'optionalRefund'].includes(selectedResolutionOpt.amountField) && Number(booking.capabilities?.refundCap) > 0 ? Number(booking.capabilities.refundCap) : undefined}
                step="0.01"
                value={resolveAmount}
                onChange={(e) => setResolveAmount(e.target.value)}
                placeholder="Amount (₹)"
                className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm"
              />
            </div>
          )}

          <div>
            <label className="block text-xs font-bold text-gray-700 mb-1">Resolution Notes (Required)</label>
            <textarea
              value={resolutionNotes}
              onChange={(e) => setResolutionNotes(e.target.value)}
              rows={3}
              placeholder="Explain investigation findings and decision..."
              className="w-full p-3 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-emerald-500 outline-none"
            />
          </div>

          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setShowResolveModal(false)} className="px-4 py-2 rounded-xl bg-gray-100 text-gray-700 text-xs font-bold">
              Cancel
            </button>
            <button type="submit" disabled={resolving || !resolutionType || !resolutionNotes.trim()} className="px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-bold disabled:opacity-50">
              {resolving ? 'Applying...' : 'Apply Resolution'}
            </button>
          </div>
        </form>
      </Modal>
    </motion.div>
  );
};

export default BookingDetailsPage;
