import { nowMs, getServerOffsetMs } from '../../../../utils/serverClock';
import { workClock, fmtClock } from '../../../../utils/workClock';
import { confirmAction } from '../../../../utils/confirmAction';
import { getAppLocale } from '../../../../utils/languageUtils';
import React, { useState, useEffect, useLayoutEffect, useRef, useMemo, lazy, Suspense } from 'react';
import useQrPaymentEnabled from '../../../../hooks/useQrPaymentEnabled';
import { useNavigate, useParams, useLocation, useSearchParams } from 'react-router-dom';
import { isContactHidden, CONTACT_HIDDEN_NOTE } from '../../../../utils/contactVisibility';
import { FiMapPin, FiPhone, FiClock, FiUser, FiCheck, FiX, FiArrowRight, FiNavigation, FiTool, FiCheckCircle, FiDollarSign, FiCamera, FiPlus, FiTrash, FiXCircle, FiAward, FiFileText, FiAlertTriangle, FiCreditCard } from 'react-icons/fi';
import { workerTheme as themeColors } from '../../../../theme';
import Header from '../../components/layout/Header';
import { SkeletonCard } from '../../../../components/common/SkeletonLoaders';

import { importOrReload } from '../../../../utils/importOrReload';

const CashCollectionModal = lazy(() => importOrReload(() => import('../../components/common/CashCollectionModal')));
const VisitVerificationModal = lazy(() => importOrReload(() => import('../../components/common/VisitVerificationModal')));
const WorkCompletionModal = lazy(() => importOrReload(() => import('../../components/common/WorkCompletionModal')));
const EndOtpUnavailableModal = lazy(() => importOrReload(() => import('../../../../components/common/EndOtpUnavailableModal')));
import ExtensionResponseCard from '../../components/ExtensionResponseCard';
import workerService from '../../../../services/workerService';
import api from '../../../../services/api';
import { toastManager } from '../../../../utils/toastManager';
import { useAppNotifications } from '../../../../hooks/useAppNotifications';
import { useLocationTracking } from '../../../../hooks/useLocationTracking';
import authStorage from '../../../../utils/authStorage';
import flutterBridge from '../../../../utils/flutterBridge';
import { rupees, paymentLineLabel, workTimePayNote } from '../../../../utils/workerPayment';
import FarmerReviewCard from '../../components/FarmerReviewCard';
import ResumeControls from '../../../../components/common/ResumeControls';
import { to12HourText } from '../../../../utils/bookingDisplay';


// Real-time Active Work Stopwatch component
// Work time and break time are kept apart: work = time since start − finished breaks − the break running now.
// Synchronized with serverClock and matches ActiveWorkMonitoringHub on the user side for complete consistency.
const ActiveWorkStopwatch = ({ job }) => {
  const [work, setWork] = useState('00:00:00');
  const [breakUsed, setBreakUsed] = useState('00:00:00');
  const [breakTaken, setBreakTaken] = useState(false);

  const currentDayLog = job?.dailyLogs?.find(l => l.dayNumber === (job?.currentDayIndex || 1));

  // Determine work start timestamp (matches user side candidate resolution)
  const startTimestamp = useMemo(() => {
    let candidate = null;
    const t = currentDayLog?.workStartedAt || job?.workStartedAt || job?.visitOtpVerifiedAt || job?.startedAt || job?.inProgressAt;
    if (t) {
      const timeVal = new Date(t).getTime();
      if (!isNaN(timeVal)) candidate = timeVal;
    }
    return candidate || nowMs();
  }, [job, currentDayLog]);

  // Determine break state
  // The job-level break fields come from the server's breakView (the same numbers the farmer's screen gets). The raw day log can
  // still say ON_BREAK after the allowance ran out, so it is only a fallback for payloads without them.
  const hasBreakView = job?.breakStatus !== undefined && job?.breakStatus !== null;
  const doneBreakMinutes = Number(hasBreakView ? job?.breakDurationMinutes : (currentDayLog?.breakDurationMinutes ?? job?.breakDurationMinutes)) || 0;
  const currentBreakStatus = hasBreakView ? job.breakStatus : currentDayLog?.breakStatus;
  const currentBreakStartedAt = hasBreakView ? job?.breakStartedAt : currentDayLog?.breakStartedAt;
  const onBreak = currentBreakStatus === 'ON_BREAK' && Boolean(currentBreakStartedAt);
  const breakStartMs = onBreak ? new Date(currentBreakStartedAt).getTime() : null;
  const breakMaxMinutes = Number(job?.breakMaxMinutes) || 60;

  // Stopped state (worker tapped Stop Work / Stop Today)
  const statusLower = (job?.status || '').toLowerCase();
  const isStopped = statusLower === 'work_done' || job?.workStatus === 'SUBMITTED' || job?.journeyStatus === 'WORK_SUBMITTED';
  const stopRaw = currentDayLog?.workSubmittedAt || job?.workSubmittedAt;
  const stopTimestamp = useMemo(() => {
    if (!isStopped) return null;
    if (stopRaw) {
      const timeVal = new Date(stopRaw).getTime();
      if (!isNaN(timeVal)) return timeVal;
    }
    return null;
  }, [isStopped, stopRaw]);

  useEffect(() => {
    const updateTimer = () => {
      // the same maths as the farmer's per-worker rows (utils/workClock)
      const c = workClock({ startMs: startTimestamp, stopMs: stopTimestamp, doneBreakMinutes, breakStartMs, breakMaxMinutes }, nowMs());
      const nextWork = fmtClock(c.workMs);
      const nextBreak = fmtClock(c.breakMs);
      const nextBreakTaken = c.breakMs > 0;
      setWork(prev => (prev === nextWork ? prev : nextWork));
      setBreakUsed(prev => (prev === nextBreak ? prev : nextBreak));
      setBreakTaken(prev => (prev === nextBreakTaken ? prev : nextBreakTaken));
    };

    updateTimer();
    if (isStopped && stopTimestamp) return undefined;
    const interval = setInterval(updateTimer, 500);
    return () => clearInterval(interval);
  }, [startTimestamp, stopTimestamp, isStopped, doneBreakMinutes, breakStartMs, breakMaxMinutes]);

  const startDisplay = useMemo(() => {
    try {
      return new Date(startTimestamp).toLocaleTimeString(getAppLocale(), { hour: '2-digit', minute: '2-digit', hour12: true });
    } catch {
      return 'Recently';
    }
  }, [startTimestamp]);

  const stopDisplay = useMemo(() => {
    if (!stopTimestamp) return '';
    try {
      return new Date(stopTimestamp).toLocaleTimeString(getAppLocale(), { hour: '2-digit', minute: '2-digit', hour12: true });
    } catch {
      return '';
    }
  }, [stopTimestamp]);

  if (isStopped) {
    return (
      <div className="bg-gradient-to-r from-slate-600 via-slate-700 to-slate-800 text-white rounded-2xl p-4 mb-4 shadow-lg border border-slate-500/40 animate-fadeIn">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-white/20 flex items-center justify-center text-white backdrop-blur-sm">
              <FiClock className="w-6 h-6 text-slate-200" />
            </div>
            <div>
              <div className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-slate-300" />
                <p className="text-[11px] font-black uppercase tracking-wider text-slate-200">Total Work Time</p>
              </div>
              <p className="text-2xl sm:text-3xl font-mono font-black tracking-wider text-white mt-0.5">{work}</p>
              {breakTaken && <p className="text-[10px] text-slate-300 font-semibold mt-0.5">☕ Break used today: {breakUsed} (not counted in work time)</p>}
            </div>
          </div>
          <div className="text-right text-xs text-slate-200">
            <p className="font-semibold text-[10px] uppercase tracking-wider">Stopped At</p>
            <p className="font-bold text-white text-sm">{stopDisplay || 'Submitted'}</p>
          </div>
        </div>
        <div className="flex items-center justify-between text-xs text-slate-300/80 pt-2.5 mt-2.5 border-t border-white/10">
          <span className="text-[10px] font-semibold">{workTimePayNote(job, 'worker')}</span>
          <span className="font-bold text-white text-[11px]">⏹ Stopped {stopDisplay}</span>
        </div>
      </div>
    );
  }

  if (onBreak) {
    return (
      <div className="bg-gradient-to-r from-amber-600 via-amber-700 to-amber-800 text-white rounded-2xl p-4 mb-4 shadow-lg border border-amber-400/40 animate-fadeIn">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-white/20 flex items-center justify-center text-white backdrop-blur-sm">
              <span className="text-xl">☕</span>
            </div>
            <div>
              <div className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-amber-300 animate-ping" />
                <p className="text-[11px] font-black uppercase tracking-wider text-amber-200">Work Time (Paused: On Break)</p>
              </div>
              <p className="text-2xl sm:text-3xl font-mono font-black tracking-wider text-white mt-0.5">{work}</p>
              <p className="text-[10px] text-amber-200 font-semibold mt-0.5">☕ Break used today: {breakUsed} (work timer paused)</p>
            </div>
          </div>
          <div className="text-right text-xs text-amber-100">
            <p className="font-semibold text-[10px] uppercase tracking-wider">Started At</p>
            <p className="font-bold text-white text-sm">{startDisplay}</p>
          </div>
        </div>
        <div className="flex items-center justify-between text-xs text-amber-100/80 pt-2.5 mt-2.5 border-t border-white/10">
          <span className="text-[10px] font-semibold">Resumes automatically when break ends</span>
          <span className="font-bold text-white text-[11px]">☕ On Break</span>
        </div>
      </div>
    );
  }

  return (
    <div className="bg-gradient-to-r from-amber-500 via-orange-500 to-amber-600 text-white rounded-2xl p-4 mb-4 shadow-lg border border-amber-300/30 animate-fadeIn">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-xl bg-white/20 flex items-center justify-center text-white backdrop-blur-sm shadow-inner">
            <FiClock className="w-6 h-6 animate-pulse" />
          </div>
          <div>
            <div className="flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-ping" />
              <p className="text-[11px] font-black uppercase tracking-wider text-amber-100">Live Work Timer</p>
            </div>
            <p className="text-2xl sm:text-3xl font-mono font-black tracking-wider text-white mt-0.5">{work}</p>
            {breakTaken && <p className="text-[10px] text-amber-100 font-semibold mt-0.5">Break used today: {breakUsed} (not counted in work time)</p>}
          </div>
        </div>
        <div className="text-right text-xs text-amber-100">
          <p className="font-semibold text-[10px] uppercase tracking-wider">Started At</p>
          <p className="font-bold text-white text-sm">{startDisplay}</p>
        </div>
      </div>
      <div className="flex items-center justify-between text-xs text-amber-100/80 pt-2.5 mt-2.5 border-t border-white/10">
        <span className="text-[10px] font-semibold">{workTimePayNote(job, 'worker')}</span>
        <span className="font-bold text-white text-[11px]">🟢 Running</span>
      </div>
    </div>
  );
};

// Countdown for Worker Lunch Break
// `usedMinutes` = break time already used earlier today: the day's allowance is shared by all its breaks (20 min used -> 40:00 left)
const WorkerBreakCountdown = ({ breakStartedAt, breakMaxMinutes = 60, usedMinutes = 0, onComplete }) => {
  const [remainingSecs, setRemainingSecs] = useState(0);

  // the end of a break is reported once: ticking on at 00:00 must not call resume again every second
  const firedFor = useRef(null);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  useEffect(() => {
    if (!breakStartedAt) return;
    const startMs = new Date(breakStartedAt).getTime();
    const totalMs = Math.max(0, (breakMaxMinutes || 60) - (Number(usedMinutes) || 0)) * 60 * 1000;

    const tick = () => {
      const elapsedMs = nowMs() - startMs;
      const leftMs = Math.max(0, totalMs - elapsedMs);
      const secs = Math.floor(leftMs / 1000);
      setRemainingSecs(prev => (prev === secs ? prev : secs));
      if (secs <= 0 && firedFor.current !== breakStartedAt) {
        firedFor.current = breakStartedAt;
        if (onCompleteRef.current) onCompleteRef.current();
      }
    };

    tick();
    const interval = setInterval(tick, 500);
    return () => clearInterval(interval);
  }, [breakStartedAt, breakMaxMinutes, usedMinutes]);

  const mins = String(Math.floor(remainingSecs / 60)).padStart(2, '0');
  const secs = String(remainingSecs % 60).padStart(2, '0');

  return (
    <div className="font-mono font-black text-amber-100 text-base tracking-wider">
      {mins}:{secs}
      <span className="text-[10px] text-amber-200 font-sans block font-semibold">remaining</span>
    </div>
  );
};

// Events the assignment lifecycle broadcasts to `booking_req:<parentRequestId>`
const ASSIGNMENT_LIFECYCLE_EVENTS = [
  'assignment_journey_started',
  'assignment_arrived',
  'assignment_visit_otp_verified',
  'assignment_work_submitted',
  'assignment_completion_otp_verified',
  'assignment_day_completed',
  'assignment_settled',
  'assignment_break_started',
  'assignment_break_resumed',
  'assignment_pay_updated'
];

const LIFECYCLE_STEPS = [
  { key: 'confirmed', label: 'Start' },
  { key: 'journey_started', label: 'On Way' },
  { key: 'visited', label: 'Start OTP' },
  { key: 'in_progress', label: 'Working' },
  { key: 'work_done', label: 'End OTP' },
  { key: 'completed', label: 'Paid' }
];

// Step-by-step progress for farmer-worker (assignment-backed) jobs
const LifecycleStepper = ({ status, cash = null }) => {
  const current = LIFECYCLE_STEPS.findIndex(s => s.key === status);
  if (current === -1) return null;
  const steps = cash ? LIFECYCLE_STEPS.map(s => (s.key === 'completed' ? { ...s, label: 'Cash Paid' } : s)) : LIFECYCLE_STEPS;
  return (
    <div className="bg-white rounded-2xl p-4 mb-4 shadow-sm border border-gray-100">
      <div className="flex items-start justify-between">
        {steps.map((step, i) => {
          const done = i < current || status === 'completed';
          const active = i === current && status !== 'completed';
          return (
            <div key={step.key} className="flex-1 flex flex-col items-center relative">
              {i > 0 && (
                <div className={`absolute top-3.5 right-1/2 w-full h-0.5 ${i <= current ? 'bg-emerald-500' : 'bg-gray-200'}`} />
              )}
              <div className={`relative z-10 w-7 h-7 rounded-full flex items-center justify-center text-xs font-black ${done ? 'bg-emerald-500 text-white' : active ? 'bg-amber-500 text-white ring-4 ring-amber-100' : 'bg-gray-200 text-gray-500'}`}>
                {done ? <FiCheck className="w-4 h-4" /> : i + 1}
              </div>
              <span className={`mt-1.5 text-[10px] font-bold text-center leading-tight ${active ? 'text-amber-600' : done ? 'text-emerald-600' : 'text-gray-400'}`}>
                {step.label}
              </span>
            </div>
          );
        })}
      </div>
      {status === 'completed' && (
        <p className="mt-3 pt-3 border-t border-gray-100 text-xs text-gray-600 text-center">
          {cash
            ? `₹${Number(cash.totalToCollect || 0).toLocaleString('en-IN')} cash received · ₹${Number(cash.walletDeduction || 0).toLocaleString('en-IN')} platform fee + commission taken from your wallet`
            : 'Your earnings were added to your wallet'}
        </p>
      )}
    </div>
  );
};

const fmtTime = (d) => d.toLocaleTimeString(getAppLocale(), { hour: '2-digit', minute: '2-digit', hour12: true });
const fmtDay = (d) => d.toLocaleDateString(getAppLocale(), { weekday: 'short', day: 'numeric', month: 'short' });

const fmtBooked = (mins) => {
  const m = Number(mins) || 0;
  if (m <= 0) return null;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h > 0 ? (r > 0 ? `${h}h ${r}m` : `${h} hr`) : `${r} min`;
};

// Only real timestamps: the booked slot (scheduledTime) is never treated as the start.
const getDurationInfo = (job) => {
  if (!job) return null;
  const startRaw = job.workStartedAt || job.startedAt || job.inProgressAt;
  const start = startRaw ? new Date(startRaw) : null;

  let end = null;
  if (job.workSubmittedAt) end = new Date(job.workSubmittedAt);
  else if (job.completedAt) end = new Date(job.completedAt);
  else if (job.workDoneAt) end = new Date(job.workDoneAt);
  else if (job.updatedAt && ['completed', 'work_done'].includes(job.status?.toLowerCase())) end = new Date(job.updatedAt);

  if (start && end && end >= start) {
    const diffMs = end.getTime() - start.getTime();
    const totalSecs = Math.floor(diffMs / 1000);
    const hours = Math.floor(totalSecs / 3600);
    const mins = Math.floor((totalSecs % 3600) / 60);
    const secs = totalSecs % 60;

    let durationStr = '';
    if (hours > 0) durationStr = `${hours}h ${mins}m ${secs}s`;
    else if (mins > 0) durationStr = `${mins}m ${secs}s`;
    else durationStr = `${secs}s`;

    return {
      startTime: fmtTime(start),
      startDay: fmtDay(start),
      endTime: fmtTime(end),
      fullDate: end.toLocaleDateString(getAppLocale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }),
      duration: durationStr
    };
  }
  return null;
};

const JobDetails = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const socket = useAppNotifications('worker');
  const [job, setJob] = useState(null);
  const [loading, setLoading] = useState(true);
  // server time drives when Start Journey / Start OTP open (a phone's clock may be wrong)
  const [, setNowTick] = useState(() => Date.now());
  const [actionLoading, setActionLoading] = useState(false);
  const [isCompletionModalOpen, setIsCompletionModalOpen] = useState(false);
  const [isVisitModalOpen, setIsVisitModalOpen] = useState(false);
  const qrEnabled = useQrPaymentEnabled(); // admin switch
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
  const [isOtpReportOpen, setIsOtpReportOpen] = useState(false);
  const [otpInput, setOtpInput] = useState(['', '', '', '']); 
  const [workPhotos, setWorkPhotos] = useState([]);
  const [isUploading, setIsUploading] = useState(false);
  const [collectionAmount, setCollectionAmount] = useState('');
  const [redirectCountdown, setRedirectCountdown] = useState(3);
  const actionLoadingRef = useRef(false);

  // Live completion is active ONLY if worker just finished the job in the current session
  const [justCompletedLocally, setJustCompletedLocally] = useState(Boolean(location.state?.justCompleted));
  const isLiveCompletion = Boolean(justCompletedLocally);

  useLayoutEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const root = document.getElementById('root');
    const bgStyle = themeColors.backgroundGradient;

    if (html) html.style.background = bgStyle;
    if (body) body.style.background = bgStyle;
    if (root) root.style.background = bgStyle;

    return () => {
      if (html) html.style.background = '';
      if (body) body.style.background = '';
      if (root) root.style.background = '';
    };
  }, []);

  const fetchJobDetails = async () => {
    try {
      setLoading(true);
      const response = await workerService.getJobById(id);
      if (response.success) {
        // Map items for consistency
        const data = response.data;
        const gross = Number(
          data.paymentSummary?.grossAmount ||
          data.paymentSummary?.agreedRate ||
          data.workerFinancials?.workerOfferedRate ||
          data.workerGrossEarning ||
          data.agreedRate ||
          data.workerOfferedRate ||
          data.finalAmount ||
          0
        );
        const commRate = Number(
          data.paymentSummary?.commissionRate ??
          data.workerFinancials?.commissionRate ??
          (data.commissionRate !== undefined && data.commissionRate !== null && data.commissionRate > 0 ? data.commissionRate : 10)
        );
        const commAmt = Number(
          data.paymentSummary?.commissionAmount ??
          data.workerFinancials?.commissionAmount ??
          (data.commissionAmount !== undefined && data.commissionAmount !== null && data.commissionAmount > 0 ? data.commissionAmount : Math.round((gross * commRate) / 100))
        );
        const net = Number(
          data.paymentSummary?.netEarning ??
          data.workerFinancials?.netEarnings ??
          (data.workerNetEarning !== undefined && data.workerNetEarning !== null && data.workerNetEarning > 0 ? data.workerNetEarning : (gross - commAmt))
        );

        data.workerFinancials = {
          workerOfferedRate: gross,
          commissionRate: commRate,
          commissionAmount: commAmt,
          netEarnings: net
        };
        data.workerGrossEarning = gross;
        data.commissionRate = commRate;
        data.commissionAmount = commAmt;
        data.workerNetEarning = net;
        setJob({
          ...data,
          items: data.bookedItems || []
        });
      }
      setLoading(false);
    } catch (error) {
      // Error fetching job details
      toastManager.error('Failed to load job details');
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchJobDetails();
    
    // Listen for socket events that update worker jobs
    const handleUpdate = () => {
      fetchJobDetails();
    };

    const handleCancelledJob = (data) => {
      fetchJobDetails();
      toastManager.error('This booking has been cancelled by the farmer.', { duration: 6000 });
    };
    
    window.addEventListener('workerJobsUpdated', handleUpdate);
    window.addEventListener('workerBookingCancelled', handleCancelledJob);
    if (socket?.on) {
      socket.on('worker_booking_cancelled', handleCancelledJob);
      socket.on('job_cancelled', handleCancelledJob);
      socket.on('booking_cancelled', handleCancelledJob);
      socket.on('assignment_cancelled', handleCancelledJob);
      socket.on('extension_requested', handleUpdate);
      socket.on('extension_status_changed', handleUpdate);
      socket.on('extension_confirmed', handleUpdate);
      socket.on('worker_decreased', handleUpdate);
      ASSIGNMENT_LIFECYCLE_EVENTS.forEach(evt => socket.on(evt, handleUpdate));
    }

    return () => {
      window.removeEventListener('workerJobsUpdated', handleUpdate);
      window.removeEventListener('workerBookingCancelled', handleCancelledJob);
      if (socket?.off) {
        socket.off('worker_booking_cancelled', handleCancelledJob);
        socket.off('job_cancelled', handleCancelledJob);
        socket.off('booking_cancelled', handleCancelledJob);
        socket.off('assignment_cancelled', handleCancelledJob);
        socket.off('extension_requested', handleUpdate);
        socket.off('extension_status_changed', handleUpdate);
        socket.off('extension_confirmed', handleUpdate);
        socket.off('worker_decreased', handleUpdate);
        ASSIGNMENT_LIFECYCLE_EVENTS.forEach(evt => socket.off(evt, handleUpdate));
      }
    };
  }, [id, socket]);

  // Lifecycle events are broadcast to the parent request's room; join it once we know the parent.
  const parentRequestId = job?.parentRequestId?._id || job?.parentRequestId || job?.workerRequestId;
  useEffect(() => {
    if (socket?.emit && parentRequestId) socket.emit('join_tracking', String(parentRequestId));
  }, [socket, parentRequestId]);

  const localWorker = authStorage.getUserData('worker') || {};
  const currentWorkerId = localWorker._id || localWorker.id || (typeof job?.workerId === 'string' ? job.workerId : job?.workerId?._id);
  const isDaily = job?.bookingType === 'DAILY' || job?.rateUnit === 'daily';

  // Start Journey opens N hours before the booked start, Start OTP N minutes before (admin settings, enforced by the server)
  const journeyOpensAt = job?.startWindows?.journeyOpensAt ? new Date(job.startWindows.journeyOpensAt).getTime() : null;
  const startOtpOpensAt = job?.startWindows?.startOtpOpensAt ? new Date(job.startWindows.startOtpOpensAt).getTime() : null;
  const serverOffsetMs = getServerOffsetMs();
  const serverNow = nowMs();
  const journeyLocked = journeyOpensAt !== null && serverNow < journeyOpensAt;
  const startOtpLocked = startOtpOpensAt !== null && serverNow < startOtpOpensAt;
  useEffect(() => {
    if (!journeyLocked && !startOtpLocked) return undefined;
    const t = setInterval(() => setNowTick(Date.now()), 30000);
    return () => clearInterval(t);
  }, [journeyLocked, startOtpLocked]);
  const fmtOpen = (ms) => new Date(ms - serverOffsetMs).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });
  const waitText = (ms) => {
    const mins = Math.max(1, Math.ceil((ms - serverNow) / 60000));
    if (mins >= 1440) return `in ${Math.floor(mins / 1440)} day${mins >= 2880 ? 's' : ''}`;
    if (mins >= 60) return `in ${Math.floor(mins / 60)} hr ${mins % 60} min`;
    return `in ${mins} min`;
  };
  const lockedAction = (title, opensAt, isSticky) => (
    <div className={`w-full rounded-xl border-2 border-dashed border-gray-300 bg-gray-50 px-4 py-3.5 text-center ${isSticky ? '' : 'mb-4'}`}>
      <p className="font-black text-gray-700 flex items-center justify-center gap-2"><FiClock className="w-5 h-5" /> {title}</p>
      <p className="text-xs text-gray-500 mt-1">Opens {fmtOpen(opensAt)} ({waitText(opensAt)})</p>
      {job?.startWindows?.startAt && (
        <p className="text-[11px] text-gray-400 mt-0.5">Work booked to start {fmtOpen(new Date(job.startWindows.startAt).getTime())}</p>
      )}
    </div>
  );
  // Farmer-worker bookings are driven by the IndWorkerAssignment lifecycle (Start OTP → Stop → End OTP)
  const isAssignmentJob = Boolean(job?.assignmentId);
  // team THEKA: one price for the task; only the Team Leader stops the work and enters the one End OTP
  const teamContract = job?.teamContract || null;
  const isTeamMemberOnly = Boolean(teamContract && !teamContract.isLeader);

  const handleStopWork = async () => {
    if (actionLoadingRef.current) return;
    const stopQuestion = teamContract?.isLeader
      ? `Is the whole task done? This stops the work for the whole team. Members who have not started are taken off, and the ₹${Number(teamContract.total || 0).toLocaleString('en-IN')} is shared equally by everyone who started. The farmer then gives you ONE End OTP.`
      : (isDaily ? "Stop today's work? The farmer will then give you the End OTP." : 'Stop work? The farmer will then give you the End OTP.');
    if (!(await confirmAction(stopQuestion, { type: 'warning' }))) return;
    actionLoadingRef.current = true;
    try {
      setActionLoading(true);
      const response = await workerService.submitAssignmentProof(job.assignmentId, {});
      if (response?.success) {
        toastManager.success('Work stopped. Ask the farmer for the End OTP.');
        fetchJobDetails();
      } else {
        toastManager.error(response?.message || 'Failed to stop work');
      }
    } catch (error) {
      toastManager.error(error.response?.data?.message || 'Failed to stop work');
    } finally {
      setActionLoading(false);
      actionLoadingRef.current = false;
    }
  };

  const handleStartBreak = async () => {
    if (actionLoadingRef.current) return;
    const targetId = job?.assignmentId || id;
    if (!targetId) return;
    actionLoadingRef.current = true;
    try {
      setActionLoading(true);
      const response = await workerService.startBreak(targetId);
      if (response?.success) {
        toastManager.success('1-hour break started. Relax and recharge!');
        fetchJobDetails();
      } else {
        toastManager.error(response?.message || 'Failed to start break');
      }
    } catch (error) {
      toastManager.error(error.response?.data?.message || 'Failed to start break');
    } finally {
      setActionLoading(false);
      actionLoadingRef.current = false;
    }
  };

  const handleResumeBreak = async () => {
    if (actionLoadingRef.current) return;
    const targetId = job?.assignmentId || id;
    if (!targetId) return;
    actionLoadingRef.current = true;
    try {
      setActionLoading(true);
      const response = await workerService.resumeBreak(targetId);
      if (response?.success) {
        toastManager.success('Work resumed successfully!');
        fetchJobDetails();
      } else {
        toastManager.error(response?.message || 'Failed to resume work');
      }
    } catch (error) {
      // 409: the break already ended (the farmer resumed it, or it ran out on the server) -> just show the fresh state
      if (error.response?.status === 409) fetchJobDetails();
      else toastManager.error(error.response?.data?.message || 'Failed to resume work');
    } finally {
      setActionLoading(false);
      actionLoadingRef.current = false;
    }
  };

  const statusLower = job?.status?.toLowerCase() || '';

  // The worker backs out of a job they accepted, before starting the journey; the server refunds the farmer
  // (whole booking if they were the only worker) and applies the admin's cancellation penalty, if any
  const withdrawSelf = async () => {
    if (!(await confirmAction('Withdraw from this job? The farmer will be refunded, and a cancellation penalty may be charged to you.', { type: 'danger' }))) return;
    try {
      setActionLoading(true);
      const res = await workerService.withdrawFromAssignment(job.assignmentId, 'Worker withdrew');
      if (res?.success) {
        toastManager.success(res.message || 'You have withdrawn from this job');
        navigate('/worker/jobs', { replace: true });
      } else {
        toastManager.error(res?.message || 'Could not withdraw');
      }
    } catch (error) {
      toastManager.error(error.response?.data?.message || 'Could not withdraw');
    } finally {
      setActionLoading(false);
    }
  };

  // Leader withdraws an offline member before the work starts; the penalty (if the admin set one) falls on the leader
  const withdrawOfflineMember = async () => {
    const name = job?.offlineMember?.name || 'this member';
    if (!(await confirmAction(`Withdraw ${name} from this job? The farmer will be refunded for them, and a cancellation penalty may be charged to you.`, { type: 'danger' }))) return;
    try {
      setActionLoading(true);
      const res = await workerService.withdrawFromAssignment(job.assignmentId || job._id, 'Withdrawn by the team leader');
      if (res?.success) {
        toastManager.success(res.message || 'Withdrawn from the job');
        navigate(-1);
      } else {
        toastManager.error(res?.message || 'Could not withdraw');
      }
    } catch (error) {
      toastManager.error(error.response?.data?.message || 'Could not withdraw');
    } finally {
      setActionLoading(false);
    }
  };

  // Auto-redirect to dashboard ONLY if this was an active live completion in the current session
  useEffect(() => {
    if (statusLower === 'completed' && !loading && isLiveCompletion) {
      const countdownInterval = setInterval(() => {
        setRedirectCountdown(c => (c > 1 ? c - 1 : 1));
      }, 1000);

      const redirectTimer = setTimeout(() => {
        navigate('/worker/dashboard', { replace: true });
      }, 3000);

      return () => {
        clearInterval(countdownInterval);
        clearTimeout(redirectTimer);
      };
    }
  }, [statusLower, loading, isLiveCompletion, navigate]);

  // Optimized Live Location Tracking with distance filter and heading
  const isTrackingActive = job?.status === 'journey_started' || job?.status === 'visited' || job?.status === 'in_progress';
  useLocationTracking(socket, id, isTrackingActive, {
    distanceFilter: 10, // Only emit when moved 10+ meters
    interval: 3000,     // Minimum 3s between emissions
    enableHighAccuracy: true
  });

  const handlePhotoUpload = (e) => {
    const files = Array.from(e.target.files);
    if (files.length === 0) return;

    setIsUploading(true);
    // Mimic upload process using FileReader (Converting to Base64 for now)
    const uploadPromises = files.map(file => {
      return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.readAsDataURL(file);
      });
    });

    Promise.all(uploadPromises).then(urls => {
      setWorkPhotos(prev => [...prev, ...urls]);
      setIsUploading(false);
    });
  };

  const handleRemovePhoto = (index) => {
    setWorkPhotos(prev => prev.filter((_, i) => i !== index));
  };

  const handleInitiateCashOTP = async (totalAmount, extraItems = []) => {
    try {
      setActionLoading(true);
      const res = await workerService.initiateCashCollection(id, totalAmount, extraItems);
      if (res.success) {
        return res;
      } else {
        throw new Error(res.message || 'Failed to send OTP');
      }
    } catch (error) {
      throw error;
    } finally {
      setActionLoading(false);
    }
  };

  const handleConfirmCash = async (totalAmount, extraItems, otp) => {
    try {
      setActionLoading(true);
      const response = await workerService.collectCash(id, otp, totalAmount, extraItems);
      if (response.success) {
        toastManager.success('Payment collected & Job Completed!');
        setIsPaymentModalOpen(false);
        setJustCompletedLocally(true);
        fetchJobDetails();
      }
    } catch (error) {
      throw error;
    } finally {
      setActionLoading(false);
    }
  };

  const handleJobResponse = async (status) => {
    if (actionLoadingRef.current) return;
    actionLoadingRef.current = true;
    try {
      setActionLoading(true);
      let response;
      if (status === 'ACCEPTED') {
        try {
          response = await workerService.acceptJob(id);
        } catch (err) {
          response = await workerService.respondToJob(id, status);
        }
      } else {
        response = await workerService.respondToJob(id, status);
      }

      if (response && response.success) {
        toastManager.success(status === 'ACCEPTED' ? 'Job Accepted Successfully!' : 'Job Declined');
        if (status === 'ACCEPTED') {
          fetchJobDetails();
        } else {
          navigate('/worker/jobs');
        }
      } else {
        toastManager.error(response?.message || 'Failed to update job');
      }
    } catch (error) {
      toastManager.error(error.response?.data?.message || 'Failed to update status');
    } finally {
      setActionLoading(false);
      setTimeout(() => { actionLoadingRef.current = false; }, 500);
    }
  };

  const handleStatusUpdate = async (type) => {
    if (type === 'visit' && !isVisitModalOpen) {
      if (job.status === 'journey_started') {
        try {
          await workerService.workerReached(id);
          toastManager.success('Customer notified that you reached');
        } catch (e) {
          // Reached notification failed
        }
      }
      setIsVisitModalOpen(true);
      return;
    }

    if (type === 'collect' && !isPaymentModalOpen) {
      setOtpInput(['', '', '', '']);
      setCollectionAmount(job.finalAmount);
      setIsPaymentModalOpen(true);
      return;
    }

    if (type === 'complete' && !isCompletionModalOpen) {
      setIsCompletionModalOpen(true);
      return;
    }

    try {
      setActionLoading(true);
      let response;
      if (type === 'start') {
        response = await workerService.startJob(id);
        navigate(`/worker/job/${id}/map`); // Navigate to map on start
        return;
      } else if (type === 'complete') {
        if (workPhotos.length === 0) {
          toastManager.error('Please upload at least one work photo');
          setActionLoading(false);
          return;
        }
        response = await workerService.completeJob(id, { workPhotos });
      }

      if (response && response.success) {
        toastManager.success(response.message || 'Updated successfully');
        setIsCompletionModalOpen(false);
        setJustCompletedLocally(true);
        fetchJobDetails();
      }
      setActionLoading(false);
    } catch (error) {
      toastManager.error(error.response?.data?.message || 'Action failed');
      setActionLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen pb-20" style={{ background: themeColors.backgroundGradient }}>
        <Header title="Job Details" />
        <main className="px-4 py-6 space-y-4">
          <div className="h-16 bg-white/50 rounded-2xl animate-pulse mb-6"></div>
          <SkeletonCard className="h-32 mb-6" />
          <SkeletonCard className="h-48 mb-6" />
          <SkeletonCard className="h-40" />
        </main>
      </div>
    );
  }

  if (!job) {
    return (
      <div className="min-h-screen flex items-center justify-center px-6 text-center" style={{ background: themeColors.backgroundGradient }}>
        <div>
          <FiXCircle className="w-16 h-16 text-gray-300 mx-auto mb-4" />
          <p className="text-gray-600 font-bold text-xl mb-4">Job not found</p>
          <button onClick={() => navigate('/worker/jobs')} className="px-6 py-3 bg-blue-600 text-white rounded-xl">Back to Jobs</button>
        </div>
      </div>
    );
  }

  const getStatusLabel = (status) => {
    const labels = {
      'pending': 'Pending',
      'confirmed': 'Assigned', // Legacy?
      'assigned': 'Assigned',
      'visited': 'Visited',
      'journey_started': 'On The Way',
      'in_progress': 'In Progress',
      'work_done': 'Work Done',
      'completed': 'Completed',
      'cancelled': 'Cancelled',
    };
    return labels[status.toLowerCase()] || status;
  };

  const getStatusColor = (status) => {
    const colors = {
      'pending': '#F59E0B',
      'confirmed': '#3B82F6',
      'assigned': '#3B82F6',
      'journey_started': '#3B82F6',
      'visited': '#F59E0B',
      'in_progress': '#F59E0B',
      'work_done': '#10B981',
      'completed': '#10B981',
      'cancelled': '#EF4444',
    };
    return colors[status.toLowerCase()] || '#6B7280';
  };

  const isAccepted = Boolean(
    isAssignmentJob ||
    job?.workerResponse === 'ACCEPTED' ||
    ['confirmed', 'journey_started', 'visited', 'arrived', 'in_progress', 'work_done', 'completed'].includes(statusLower) ||
    (job?.workerId && !['requested', 'searching', 'pending'].includes(statusLower))
  );
  const isPendingAcceptance = !isAssignmentJob && !isAccepted && job?.workerResponse !== 'REJECTED' && (['requested', 'searching', 'pending'].includes(statusLower) || (statusLower === 'assigned' && job?.workerResponse === 'PENDING'));

  const renderActionButtons = (isSticky = false) => {
    if (isPendingAcceptance) {
      return (
        <div className={`flex gap-3 ${isSticky ? '' : 'mb-4'} animate-in slide-in-from-bottom-2`}>
          <button
            onClick={() => handleJobResponse('REJECTED')}
            disabled={actionLoading}
            className="flex-1 py-3.5 rounded-xl font-bold text-red-500 bg-red-50 border border-red-200 shadow-sm active:scale-95 transition-all text-base"
          >
            DECLINE
          </button>
          <button
            onClick={() => handleJobResponse('ACCEPTED')}
            disabled={actionLoading}
            className="flex-1 py-3.5 rounded-xl font-bold text-white shadow-xl active:scale-95 transition-all text-base flex items-center justify-center gap-2"
            style={{ background: themeColors.button }}
          >
            {actionLoading ? 'Loading...' : <>ACCEPT JOB <FiCheck className="w-5 h-5" /></>}
          </button>
        </div>
      );
    }

    if (isAccepted && (statusLower === 'confirmed' || statusLower === 'assigned')) {
      if (journeyLocked) return lockedAction('Start Journey', journeyOpensAt, isSticky);
      return (
        <button
          onClick={() => handleStatusUpdate('start')}
          disabled={actionLoading}
          className={`w-full py-4 rounded-xl font-bold text-white flex items-center justify-center gap-2 shadow-xl active:scale-95 transition-all text-lg ${isSticky ? '' : 'mb-4'}`}
          style={{ background: themeColors.button }}
        >
          {actionLoading ? 'Loading...' : <>START JOURNEY <FiNavigation className="w-5 h-5" /></>}
        </button>
      );
    }

    if (statusLower === 'journey_started') {
      return (
        <button
          onClick={() => navigate(`/worker/job/${id}/map`)}
          disabled={actionLoading}
          className={`w-full py-4 rounded-xl font-bold text-white flex items-center justify-center gap-2 shadow-xl active:scale-95 transition-all text-lg ${isSticky ? '' : 'mb-4'}`}
          style={{ background: 'linear-gradient(135deg, #F59E0B 0%, #D97706 100%)' }}
        >
          <FiNavigation className="w-5 h-5" /> TRACK JOURNEY / REACHED
        </button>
      );
    }

    // FIX 2: Only show arrival OTP if work has NOT yet started.
    // If workStatus is already IN_PROGRESS, skip this block — status will be 'in_progress' not 'visited'.
    if ((statusLower === 'visited' || statusLower === 'arrived') && job?.workStatus !== 'IN_PROGRESS') {
      if (startOtpLocked) return lockedAction(isDaily ? "Today's Arrival OTP" : 'Start OTP', startOtpOpensAt, isSticky);
      return (
        <button
          onClick={() => handleStatusUpdate('visit')}
          disabled={actionLoading}
          className={`w-full py-4 rounded-xl font-bold text-white flex items-center justify-center gap-2 shadow-xl active:scale-95 transition-all text-lg ${isSticky ? '' : 'mb-4'}`}
          style={{ background: 'linear-gradient(135deg, #8B5CF6 0%, #7C3AED 100%)' }}
        >
          {actionLoading ? 'Loading...' : (isDaily ? <>ENTER TODAY'S REACH OTP <FiCheck className="w-5 h-5" /></> : <>ENTER START OTP <FiCheck className="w-5 h-5" /></>)}
        </button>
      );
    }

    // FIX 3: in_progress — always show "Stop Work" for any job that has an assignmentId
    // (Fix 1 on backend guarantees assignmentId is always set for assignment jobs).
    // Also guard with raw workStatus as a belt-and-braces fallback.
    if (statusLower === 'in_progress' && (isAssignmentJob || job?.workStatus === 'IN_PROGRESS')) {
      const isOnBreak = job?.breakStatus === 'ON_BREAK';

      if (isOnBreak) {
        return (
          <div className={`space-y-2.5 ${isSticky ? '' : 'mb-4'}`}>
            <button
              onClick={handleResumeBreak}
              disabled={actionLoading}
              className="w-full py-4 rounded-xl font-bold text-white flex items-center justify-center gap-2 shadow-xl active:scale-95 transition-all text-lg"
              style={{ background: 'linear-gradient(135deg, #10B981 0%, #059669 100%)' }}
            >
              {actionLoading ? 'Loading...' : <>RESUME WORK EARLY <FiCheck className="w-5 h-5" /></>}
            </button>
            <p className="text-center text-xs text-amber-700 font-bold bg-amber-50 py-2 px-3 rounded-xl border border-amber-200">
              ☕ 1-Hour Break Active • Auto-resumes in 60 mins or tap above to resume now
            </p>
          </div>
        );
      }

      if (isTeamMemberOnly) {
        return (
          <p className={`text-center text-xs text-emerald-800 font-bold bg-emerald-50 py-3 px-3 rounded-xl border border-emerald-200 ${isSticky ? '' : 'mb-4'}`}>
            Team theka: your Team Leader taps Stop Work for the whole team when the task is done.
          </p>
        );
      }

      return (
        <div className={`space-y-2.5 ${isSticky ? '' : 'mb-4'}`}>
          <div className="flex gap-2.5">
            {/* The 1-hour break is for daily bookings only */}
            {isDaily && (
              <button
                type="button"
                onClick={handleStartBreak}
                disabled={actionLoading}
                className="flex-1 py-3.5 rounded-xl font-bold text-amber-900 bg-amber-50 hover:bg-amber-100 border border-amber-300 shadow-md active:scale-95 transition-all text-sm flex items-center justify-center gap-1.5"
              >
                <FiClock className="w-4 h-4 text-amber-600" />
                <span>{actionLoading ? 'Loading...' : '☕ 1-HR BREAK'}</span>
              </button>
            )}
            <button
              onClick={handleStopWork}
              disabled={actionLoading}
              className="flex-1 py-3.5 rounded-xl font-bold text-white shadow-xl active:scale-95 transition-all text-sm flex items-center justify-center gap-2"
              style={{ background: 'linear-gradient(135deg, #EF4444 0%, #DC2626 100%)' }}
            >
              {actionLoading ? 'Loading...' : (isDaily ? <>STOP TODAY <FiXCircle className="w-4 h-4" /></> : <>{teamContract?.isLeader ? 'STOP WORK FOR TEAM' : 'STOP WORK'} <FiXCircle className="w-4 h-4" /></>)}
            </button>
          </div>
        </div>
      );
    }

    // work_done = worker pressed Stop → waiting for farmer's End OTP (Cash) OR Admin QR (Online)
    if (statusLower === 'work_done' && (isAssignmentJob || job?.workStatus === 'SUBMITTED') && isTeamMemberOnly) {
      return (
        <p className={`text-center text-xs text-emerald-800 font-bold bg-emerald-50 py-3 px-3 rounded-xl border border-emerald-200 ${isSticky ? '' : 'mb-4'}`}>
          The task is stopped. The farmer gives one End OTP to your Team Leader, then your share is paid.
        </p>
      );
    }

    if (statusLower === 'work_done' && (isAssignmentJob || job?.workStatus === 'SUBMITTED')) {
      const isCashJob = job.paymentMethod === 'cash' || Boolean(job.isCashBooking) || Boolean(job.cashCollection?.isCashBooking);
      // A UPI QR only makes sense for a cash booking, and on a daily job only on the last day (earlier days are collected in cash)
      const qrNotToday = job.cashCollection?.today && !job.cashCollection.today.isLastDay;
      return (
        <div className={`space-y-2.5 ${isSticky ? '' : 'mb-4'}`}>
          <ResumeControls
            resume={job.resume}
            side="worker"
            onRequest={() => workerService.requestResume(job.assignmentId)}
            onRespond={(accept) => workerService.respondResume(job.assignmentId, accept)}
            onChanged={fetchJobDetails}
          />
          {typeof job.fullPayChosen === 'boolean' && (
            <p className={`text-xs font-black text-center rounded-xl border py-2.5 px-3 ${job.fullPayChosen ? 'text-emerald-800 bg-emerald-50 border-emerald-300' : 'text-amber-900 bg-amber-50 border-amber-300'}`}>
              {job.fullPayChosen
                ? 'The farmer chose to pay the full time.'
                : 'The farmer has not chosen full payment: you are paid for the time worked.'}
            </p>
          )}
          <button
            onClick={() => handleStatusUpdate('complete')}
            disabled={actionLoading}
            className="w-full py-4 rounded-xl font-bold text-white flex items-center justify-center gap-2 shadow-xl active:scale-95 transition-all text-lg"
            style={{ background: 'linear-gradient(135deg, #10B981 0%, #059669 100%)' }}
          >
            {actionLoading ? 'Loading...' : <>{teamContract?.isLeader ? 'ENTER TEAM END OTP' : (isCashJob ? 'ENTER END OTP (CASH)' : 'ENTER END OTP')} <FiCheckCircle className="w-5 h-5" /></>}
          </button>
          {qrEnabled && isCashJob && !qrNotToday && (
            <button
              type="button"
              onClick={() => {
                setCollectionAmount(job.finalAmount || job.grossAmount || job.workerGrossEarning || 0);
                setIsPaymentModalOpen(true);
              }}
              className="w-full py-3.5 rounded-xl font-black text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border-2 border-emerald-400/60 flex items-center justify-center gap-2 active:scale-95 transition-all text-sm shadow-sm"
            >
              <FiCreditCard className="w-4 h-4 text-emerald-600" />
              <span>📲 SHOW ADMIN QR (ONLINE / ZERO DUES)</span>
            </button>
          )}
          {qrEnabled && isCashJob && qrNotToday && (
            <p className="text-[11px] text-center text-slate-500 font-medium">
              UPI QR is available on the last day only. Collect today's pay in cash.
            </p>
          )}
          {/* Farmer will not give the End OTP: hand it to support with the work photos */}
          {isAssignmentJob && (job.endOtpDispute?.isActive ? (
            <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-[11px] text-amber-900 font-medium leading-relaxed">
              <span className="font-black block mb-0.5"><FiAlertTriangle className="inline w-3.5 h-3.5 mr-1" />Reported to support</span>
              Support is reviewing your photos and will decide your pay. If the farmer gives the End OTP now, you can still enter it above.
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setIsOtpReportOpen(true)}
              className="w-full py-2.5 rounded-xl font-bold text-red-700 bg-white border border-red-200 hover:bg-red-50 flex items-center justify-center gap-1.5 active:scale-95 transition-all text-xs"
            >
              <FiAlertTriangle className="w-3.5 h-3.5" /> Farmer not giving the End OTP?
            </button>
          ))}
          {isCashJob && (
            <p className="text-[11px] text-center text-slate-500 font-medium">
              Enter the End OTP only after you have the cash. After the OTP, a "not paid" complaint cannot be made.
            </p>
          )}
          <button
            type="button"
            onClick={() => {
              const ref = job.bookingNumber || job.assignmentId || job._id;
              navigate(`/worker/help-support?category=WORKER&bookingNumber=${encodeURIComponent(ref)}&subject=${encodeURIComponent(`Help with job #${ref}`)}&openCreate=true`);
            }}
            className="w-full py-2.5 rounded-xl font-bold text-blue-700 bg-white border border-blue-200 flex items-center justify-center text-xs"
          >
            Help
          </button>
        </div>
      );
    }

    if (statusLower === 'work_done') {
      // NEW FLOW: Farmer already paid upfront at booking time
      if (job.paymentStatus === 'success') {
        return (
          <div className="bg-green-50 border border-green-200 rounded-xl p-4 text-center">
            <p className="text-green-800 font-bold mb-1 flex items-center justify-center gap-1.5">
              <FiCheckCircle className="w-4 h-4 text-green-600" />
              <span>Payment Already Received</span>
            </p>
            <p className="text-green-600 text-sm">Farmer paid upfront at booking time. Your earnings will be credited to your wallet.</p>
          </div>
        );
      }
      // OLD FLOW: Payment pending after work done
      return (
        <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 text-center">
          <p className="text-blue-800 font-bold mb-1">Waiting for Farmer to Pay</p>
          <p className="text-blue-600 text-sm">The farmer is selecting the payment method. You'll be notified when they choose cash or online payment.</p>
        </div>
      );
    }

    if (statusLower === 'awaiting_payment') {
      if (job.paymentMethod === 'cash') {
        return (
          <button
            onClick={() => handleStatusUpdate('collect')}
            disabled={actionLoading}
            className={`w-full py-4 rounded-xl font-bold text-white flex items-center justify-center gap-2 shadow-xl active:scale-95 transition-all text-lg ${isSticky ? '' : 'mb-4'}`}
            style={{ background: 'linear-gradient(135deg, #059669 0%, #047857 100%)' }}
          >
            <FiDollarSign className="w-5 h-5" /> COLLECT CASH
          </button>
        );
      } else {
        return (
          <div className="bg-yellow-50 border border-yellow-200 rounded-xl p-4 text-center">
            <p className="text-yellow-800 font-bold mb-1">Waiting for Payment</p>
            <p className="text-yellow-600 text-sm">The farmer is completing the online payment.</p>
          </div>
        );
      }
    }

    if (statusLower === 'completed') {
      const netAmount = (job.workerFinancials?.netEarnings || job.workerNetEarning || (job.finalAmount ? Math.round(job.finalAmount * 0.9) : 0));
      return (
        <div className="bg-emerald-50 border-2 border-emerald-500 rounded-2xl p-5 text-center text-emerald-800 shadow-lg">
          <div className="w-14 h-14 bg-emerald-100 rounded-full flex items-center justify-center mx-auto mb-2 text-emerald-600 shadow-sm">
            <FiCheckCircle className="w-8 h-8" />
          </div>
          <h3 className="font-black text-lg text-emerald-900">Job Completed & Payment Settled</h3>
          <p className="text-xs text-emerald-700 font-medium mt-1 mb-4">
            Your net earnings of ₹{Number(netAmount).toLocaleString('en-IN')} have been credited to your AgroYilt wallet.
          </p>
          {isLiveCompletion ? (
            <button
              onClick={() => navigate('/worker/dashboard', { replace: true })}
              className="bg-emerald-600 hover:bg-emerald-700 text-white font-black px-6 py-3 rounded-xl text-sm shadow-md active:scale-95 transition-all inline-flex items-center gap-2"
            >
              Go to Dashboard ({redirectCountdown}s)
            </button>
          ) : (
            <div className="flex gap-2 justify-center">
              <button
                onClick={() => navigate('/worker/jobs')}
                className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-4 py-2.5 rounded-xl text-xs shadow-md active:scale-95 transition-all"
              >
                Back to My Jobs
              </button>
              <button
                onClick={() => navigate('/worker/wallet')}
                className="bg-white border border-emerald-300 text-emerald-800 font-bold px-4 py-2.5 rounded-xl text-xs shadow-sm hover:bg-emerald-100 active:scale-95 transition-all"
              >
                View in Wallet
              </button>
            </div>
          )}
        </div>
      );
    }

    return null;
  };

  return (
    <div className="min-h-screen pb-40" style={{ background: themeColors.backgroundGradient }}>
      <Header
        title="Job Details"
        showBack={!isLiveCompletion}
        onBack={() => {
          if (location.state?.fromDashboard) {
            navigate('/worker/dashboard');
          } else {
            navigate('/worker/jobs');
          }
        }}
      />

      <main className="px-4 py-6">
        {/* View Timeline Button & Top Action Banner */}
        <div className="mb-6">
          {/* The timeline page is the vendor-team flow (vendor approval / vendor payment); farmer jobs use the stepper */}
          {!isAssignmentJob && (
          <button
            onClick={() => flutterBridge.navigateTo(`/worker/job/${id}/timeline`, navigate)}
            className="w-full bg-white border border-gray-200 py-3.5 rounded-2xl font-bold text-gray-700 flex items-center justify-center gap-2 shadow-sm active:scale-95 transition-all text-base mb-4"
          >
            <FiClock className="w-5 h-5 text-gray-500" />
            View Job Timeline
          </button>
          )}

          {/* Extension Response Card (if requested by farmer) */}
          {job?.activeExtension && ['WORKER_EVALUATION', 'REQUESTED'].includes(job.activeExtension.status) && (
            <div className="mb-4">
              <ExtensionResponseCard
                extension={job.activeExtension}
                workerId={job.offlineMember ? job.offlineMember.id : currentWorkerId}
                memberId={job.offlineMember?.id}
                onResponded={() => fetchJobDetails()}
              />
            </div>
          )}

          {/* Active Work Stopwatch for both hourly and daily jobs when work is in progress or stopped for today */}
          {['in_progress', 'work_done'].includes(statusLower) && (
            <ActiveWorkStopwatch job={job} />
          )}

          {/* Daily Schedule Card for DAILY bookings */}
          {isDaily && (
            <div className="bg-gradient-to-r from-amber-600 via-amber-500 to-amber-700 text-white rounded-3xl p-5 mb-4 shadow-lg border border-amber-300/30">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2.5">
                  <div className="w-10 h-10 rounded-2xl bg-white/20 backdrop-blur-sm flex items-center justify-center text-white">
                    <FiClock className="w-5 h-5" />
                  </div>
                  <div>
                    <span className="text-[10px] font-black uppercase tracking-wider text-amber-100 block">Daily Booking Schedule</span>
                    <h3 className="font-black text-lg text-white">
                      Day {job.currentDayIndex || 1} of {job.bookedDays || 1}
                    </h3>
                  </div>
                </div>
                <span className="px-3 py-1 bg-white/20 backdrop-blur-sm text-xs font-black rounded-xl text-white">
                  ₹{job.agreedRate || job.finalAmount}/day
                </span>
              </div>

              {/* Shift info badge */}
              <div className="bg-white/10 backdrop-blur-sm rounded-2xl p-3 border border-white/20 text-xs text-white mb-3 flex items-center justify-between">
                <div>
                  <span className="font-black text-amber-200 uppercase text-[10px] block tracking-wider">Shift Structure</span>
                  <span className="font-bold text-sm">9-Hour Daily Shift</span>
                  <span className="text-[11px] text-amber-100 block">8 hrs work + 1 hr lunch break</span>
                </div>
                <div className="text-right">
                  <span className="font-black text-amber-200 uppercase text-[10px] block tracking-wider">Reporting</span>
                  <span className="font-bold text-sm">{job.reportingTime || '09:00 AM'}</span>
                </div>
              </div>

              {/* Live Break Indicator if ON_BREAK */}
              {job?.breakStatus === 'ON_BREAK' && (
                <div className="bg-amber-950/40 backdrop-blur-md rounded-2xl p-3 border border-amber-300/40 text-xs text-white mb-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="text-base">☕</span>
                      <div>
                        <span className="font-black text-amber-200 block text-xs uppercase tracking-wider">Lunch Break Active</span>
                        <span className="text-[11px] text-amber-100">Today's break time: {Math.round(job.breakMaxMinutes || 60)} min in total</span>
                      </div>
                    </div>
                    <div className="text-right">
                      <WorkerBreakCountdown
                        breakStartedAt={job.breakStartedAt}
                        breakMaxMinutes={job.breakMaxMinutes || 60}
                        usedMinutes={job.breakDurationMinutes}
                        onComplete={handleResumeBreak}
                      />
                    </div>
                  </div>
                </div>
              )}

              {job.isDecreased && (
                <div className="bg-white/10 backdrop-blur-sm rounded-2xl p-3 border border-white/20 text-xs text-amber-100 mb-3">
                  <p className="font-black text-white mb-0.5 flex items-center gap-1.5">
                    <FiAlertTriangle className="w-4 h-4 text-amber-300" />
                    <span>Schedule Concluded After Today</span>
                  </p>
                  <p>The farmer has completed the job schedule. You will be settled for today and worked days once today's Completion OTP is verified.</p>
                </div>
              )}

              <div className="flex items-center justify-between text-xs text-amber-100 pt-2 border-t border-white/10">
                <span>Completed: <strong className="text-white">{job.workedDays || 0} days</strong></span>
                <span>Status: <strong className="text-white uppercase font-black">{statusLower.replace('_', ' ')}</strong></span>
              </div>
            </div>
          )}

          {isAssignmentJob && <LifecycleStepper status={statusLower} cash={job?.cashCollection?.isCashBooking ? job.cashCollection : null} />}

          {/* The next step's button lives in the sticky bar at the bottom only (it was shown twice). A completed job has no bar,
              so its "payment settled" card stays here. */}
          {statusLower === 'completed' && job?.assignmentId && (
            <FarmerReviewCard
              assignmentId={job.assignmentId}
              parentRequestId={parentRequestId}
              farmerName={job.userId?.name}
            />
          )}
          {statusLower === 'completed' && renderActionButtons(false)}
        </div>

        {/* Customer Info Card */}
        <div className="bg-white rounded-2xl p-5 mb-6 shadow-md">
          <div className="flex items-center gap-4 mb-4">
            <div className="w-14 h-14 rounded-full bg-gray-100 flex items-center justify-center text-gray-400 border-2 border-gray-50">
              <FiUser className="w-7 h-7" />
            </div>
            <div className="flex-1">
              <h3 className="font-bold text-gray-900 text-lg">{job.userId?.name || 'Customer'}</h3>
              <p className="text-sm text-gray-500">{job.serviceName}</p>
              {job.addOnOf && (
                <p className="mt-1 inline-block rounded-lg bg-amber-100 px-2 py-1 text-[11px] font-bold text-amber-900">
                  ➕ Extra worker for “{job.addOnOf.title}” (#{job.addOnOf.bookingNumber})
                </p>
              )}
              {job.offlineMember && (
                <p className="mt-1.5 text-xs font-bold text-indigo-700 bg-indigo-50 border border-indigo-100 rounded-lg px-2.5 py-1.5 inline-block">
                  This job is for {job.offlineMember.name}, who has no app. You start, stop and close it for them with the farmer's codes.
                </p>
              )}
              {job.offlineMember && statusLower === 'confirmed' && (
                <button type="button" disabled={actionLoading} onClick={withdrawOfflineMember}
                  className="mt-2 block text-xs font-bold text-rose-600 underline disabled:opacity-50">
                  Withdraw {job.offlineMember.name} from this job
                </button>
              )}
              {isAssignmentJob && !job.offlineMember && statusLower === 'confirmed'
                && (!job.journeyStatus || job.journeyStatus === 'NOT_STARTED') && !(Number(job.workedDays) > 0) && (
                <button type="button" disabled={actionLoading} onClick={withdrawSelf}
                  className="mt-2 block text-xs font-bold text-rose-600 underline disabled:opacity-50">
                  Withdraw from this job
                </button>
              )}
            </div>
            {job.userId?.phone && !isContactHidden(job.status) && (
              <a href={`tel:${job.userId.phone}`} className="w-11 h-11 rounded-full bg-blue-50 flex items-center justify-center text-blue-600 shadow-sm border border-blue-100 active:scale-90 transition-transform">
                <FiPhone className="w-5 h-5" />
              </a>
            )}
          </div>

          <div className="space-y-4 pt-4 border-t border-gray-50">
            {/* Address Card with Map: hidden once the job is over */}
            {isContactHidden(job.status) ? (
              <div className="mt-4 bg-gray-50 rounded-xl p-3 border border-gray-100">
                <div className="flex items-start gap-3">
                  <FiMapPin className="w-5 h-5 mt-0.5 text-gray-400" />
                  <div className="flex-1">
                    <p className="text-xs font-bold text-gray-400 uppercase">Service Area</p>
                    <p className="font-semibold text-gray-800 text-sm">{job.address?.city || '-'}</p>
                    <p className="text-xs text-gray-500 mt-1">{CONTACT_HIDDEN_NOTE}</p>
                  </div>
                </div>
              </div>
            ) : (
            <div className="mt-4 bg-blue-50 rounded-xl p-3 border border-blue-100">
              <div className="flex items-start gap-3 mb-3">
                <FiMapPin className="w-5 h-5 mt-0.5 text-blue-600" />
                <div className="flex-1">
                  <p className="text-xs font-bold text-gray-400 uppercase">Service Location</p>
                  <p className="font-semibold text-gray-800 text-sm">
                    {job.address?.addressLine1}, {job.address?.city}
                  </p>
                </div>
              </div>

              {/* Map Embed */}
              <div
                className="w-full h-40 rounded-lg overflow-hidden mb-3 bg-gray-200 border border-blue-100 relative group cursor-pointer"
                onClick={() => navigate(`/worker/job/${id}/map`)}
              >
                {(() => {
                  const fullAddress = `${job.address?.addressLine1 || ''}, ${job.address?.city || ''}`;
                  const mapQuery = encodeURIComponent(fullAddress);

                  return (
                    <>
                      <iframe
                        width="100%"
                        height="100%"
                        frameBorder="0"
                        style={{ border: 0, pointerEvents: 'none' }}
                        src={`https://maps.google.com/maps?q=${mapQuery}&z=15&output=embed`}
                        allowFullScreen
                        loading="lazy"
                        tabIndex="-1"
                      ></iframe>
                      {/* Overlay to intercept clicks */}
                      <div className="absolute inset-0 bg-transparent group-hover:bg-black/5 transition-colors flex items-center justify-center">
                        <span className="bg-white/90 px-3 py-1 rounded-full text-xs font-bold text-gray-700 shadow-sm opacity-0 group-hover:opacity-100 transition-opacity">
                          View Route
                        </span>
                      </div>
                    </>
                  );
                })()}
              </div>

              <button
                onClick={() => navigate(`/worker/job/${id}/map`)}
                className="w-full py-3 rounded-xl font-bold text-white flex items-center justify-center gap-2 active:scale-95 transition-transform"
                style={{ background: themeColors.button }}
              >
                <FiNavigation className="w-4 h-4" />
                View Route
              </button>
            </div>
            )}

            {/* Rich Work Timeline & Scheduled / Completed Block */}
            {(() => {
              const dur = getDurationInfo(job);
              const isCompleted = ['completed', 'work_done'].includes(statusLower);

              if (isCompleted) {
                return (
                  <div className="bg-emerald-50/70 border border-emerald-200/80 rounded-2xl p-4 my-2">
                    <div className="flex items-center justify-between mb-3 pb-2 border-b border-emerald-100">
                      <div className="flex items-center gap-2">
                        <div className="w-7 h-7 rounded-lg bg-emerald-100 flex items-center justify-center text-emerald-700">
                          <FiClock className="w-4 h-4" />
                        </div>
                        <h4 className="font-bold text-xs text-emerald-900 uppercase tracking-wider">Work Timeline & Duration</h4>
                      </div>
                      {dur?.duration && (
                        <span className="px-2.5 py-1 bg-emerald-600 text-white rounded-full text-xs font-black shadow-sm">
                          ⏱ {dur.duration}
                        </span>
                      )}
                    </div>
                    <div className="grid grid-cols-2 gap-2.5 text-xs">
                      <div className="bg-white rounded-xl p-3 border border-emerald-100 shadow-sm">
                        <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Scheduled For</p>
                        <p className="font-black text-gray-800 text-sm mt-0.5">{to12HourText(job.scheduledTime) || 'N/A'}</p>
                        <p className="text-[10px] text-gray-500 mt-0.5">
                          {job.scheduledDate ? fmtDay(new Date(job.scheduledDate)) : 'N/A'}
                        </p>
                      </div>
                      <div className="bg-white rounded-xl p-3 border border-emerald-100 shadow-sm">
                        <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Work Started</p>
                        <p className="font-black text-gray-800 text-sm mt-0.5">{dur?.startTime || 'Not recorded'}</p>
                        <p className="text-[10px] text-gray-500 mt-0.5">{dur?.startDay || '—'}</p>
                      </div>
                      <div className="bg-white rounded-xl p-3 border border-emerald-100 shadow-sm">
                        <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Completed At</p>
                        <p className="font-black text-emerald-700 text-sm mt-0.5">
                          {dur?.endTime || (job.completedAt ? fmtTime(new Date(job.completedAt)) : 'N/A')}
                        </p>
                        <p className="text-[10px] text-gray-500 mt-0.5">
                          {job.completedAt ? fmtDay(new Date(job.completedAt)) : 'N/A'}
                        </p>
                      </div>
                      {job.bookingType === 'DAILY' && (job.dailyLogs || []).some(l => l.grossAmount != null) && (
                        <div className="bg-white rounded-xl p-3 border border-emerald-100 shadow-sm">
                          <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Paid For</p>
                          {job.dailyLogs.filter(l => l.grossAmount != null).map(l => (
                            <p key={l.dayNumber} className="text-[11px] text-gray-700 mt-0.5">
                              <span className="font-black">{`Day ${l.dayNumber}: ₹${l.grossAmount}`}</span>
                              {' '}{l.payFullTime ? '(full day, farmer\'s choice)' : l.workedMinutes ? `(${fmtBooked(l.workedMinutes)} of ${fmtBooked(l.bookedMinutes)})` : ''}
                            </p>
                          ))}
                        </div>
                      )}
                      {job.bookingType !== 'DAILY' && (fmtBooked(job.workedMinutes) || fmtBooked(job.bookedMinutes)) && (
                        <div className="bg-white rounded-xl p-3 border border-emerald-100 shadow-sm">
                          <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Paid For</p>
                          <p className="font-black text-gray-800 text-sm mt-0.5">{fmtBooked(job.paidMinutes) || fmtBooked(job.workedMinutes) || fmtBooked(job.bookedMinutes)}</p>
                          <p className="text-[10px] text-gray-500 mt-0.5">
                            {job.payFullTime
                              ? `Full booked time — the farmer chose to pay it (worked ${fmtBooked(job.workedMinutes)})`
                              : job.workedMinutes ? `of ${fmtBooked(job.bookedMinutes) || 'booked'} booked` : 'Booked'}
                          </p>
                        </div>
                      )}
                    </div>
                  </div>
                );
              }

              return (
                <div className="flex items-start gap-3">
                  <FiClock className="w-5 h-5 text-gray-400 mt-1" />
                  <div>
                    <p className="text-xs font-bold text-gray-400 uppercase mb-1">Scheduled Time</p>
                    <p className="text-sm text-gray-700 font-medium">
                      {new Date(job.scheduledDate).toLocaleDateString(getAppLocale(), { weekday: 'long', day: 'numeric', month: 'long' })}
                    </p>
                    <p className="text-sm font-bold text-blue-600 mt-0.5">{to12HourText(job.scheduledTime)}</p>
                  </div>
                </div>
              );
            })()}

            {/* Agriculture / Drone Specific Details */}
            {(job.landSize || job.cropType || job.chemicalUsed) && (
              <div className="mt-2 pt-3 border-t border-gray-100 flex flex-wrap gap-2">
                {job.landSize && (
                  <div className="bg-emerald-50 px-2.5 py-1 rounded-md border border-emerald-100 flex items-center gap-1.5">
                    <span className="text-[10px] text-emerald-600 font-bold uppercase tracking-wider">Area:</span>
                    <span className="text-xs font-black text-emerald-800">{job.landSize}</span>
                  </div>
                )}
                {job.cropType && (
                  <div className="bg-amber-50 px-2.5 py-1 rounded-md border border-amber-100 flex items-center gap-1.5">
                    <span className="text-[10px] text-amber-600 font-bold uppercase tracking-wider">Crop:</span>
                    <span className="text-xs font-black text-amber-800">{job.cropType}</span>
                  </div>
                )}
                {job.chemicalUsed && (
                  <div className="bg-blue-50 px-2.5 py-1 rounded-md border border-blue-100 flex items-center gap-1.5">
                    <span className="text-[10px] text-blue-600 font-bold uppercase tracking-wider">Chem:</span>
                    <span className="text-xs font-black text-blue-800">{job.chemicalUsed}</span>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Booked Services List */}
        {job.items && job.items.length > 0 && (
          <div className="bg-white rounded-2xl p-5 mb-6 shadow-md">
            <h4 className="font-bold text-gray-900 mb-4 flex items-center gap-2">
              <FiTool className="w-5 h-5 text-gray-500" /> Booked Services
            </h4>
            <div className="space-y-4">
              {job.items.map((item, index) => (
                <div key={index} className="flex justify-between items-start border-b border-gray-50 pb-4 last:border-0 last:pb-0">
                  <div>
                    <p className="font-bold text-gray-800">{item.card?.title || 'Service Item'}</p>
                    <p className="text-xs font-bold text-gray-400 uppercase">{item.sectionTitle || 'General'}</p>
                    {item.card?.features && item.card.features.length > 0 && (
                      <div className="flex flex-wrap gap-1 mt-1">
                        {item.card.features.map((f, i) => (
                          <span key={i} className="text-[10px] bg-gray-100 text-gray-500 px-2 py-0.5 rounded-full">{f}</span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="text-right">
                    <span className="text-sm font-bold text-gray-900">Qty: {item.quantity}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        
          {/* Independent Worker Financials */}
          {job.workerFinancials ? (
            <div className="bg-white rounded-xl p-5 mb-6 shadow-sm border border-emerald-100 relative overflow-hidden">
              <div className="absolute top-0 right-0 w-24 h-24 bg-emerald-50 rounded-bl-full -z-10 opacity-50" />
              <div className="flex items-center gap-2 mb-4 pb-2 border-b border-gray-100">
                <div className="p-2 rounded-lg bg-emerald-100 text-emerald-600">
                  <FiDollarSign className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-bold text-gray-800">Your Earnings</h3>
                  <p className="text-xs text-slate-500">Worker Payment Breakdown</p>
                </div>
              </div>
              {/* Extension Breakdown Variables */}
              {(() => {
                const extBreakdown = job.workerFinancials?.extensionBreakdown || job.paymentSummary?.extensionBreakdown;
                const hasExt = Boolean(extBreakdown?.hasExtension);
                const baseGross = Number(extBreakdown?.baseGrossAmount ?? (job.workerFinancials.workerOfferedRate || job.workerGrossEarning || job.finalAmount || 0));
                const extGross = Number(extBreakdown?.extensionGrossAmount || 0);
                const totalGross = Number(job.workerFinancials.workerOfferedRate || job.workerGrossEarning || job.finalAmount || 0);
                const commRate = job.workerFinancials.commissionRate || 10;
                const commAmount = Number(job.workerFinancials.commissionAmount ?? Math.round((totalGross * commRate) / 100));
                const netEarning = Number(job.workerFinancials.netEarnings ?? (totalGross - commAmount));
                const extMins = extBreakdown?.extensionMinutes || 0;
                const extDays = extBreakdown?.additionalDays || 0;
                const extDurationLabel = extDays > 0 ? `+${extDays} Day(s)` : `+${extMins} Mins`;
                const cash = job.cashCollection?.isCashBooking ? job.cashCollection : null;
                const travelCharge = Number(job.workerFinancials?.travelCharge) || 0;
                const travelKm = job.workerFinancials?.travelDistanceKm;

                return (
                  <>
                    <div className="space-y-2.5 mb-4 text-sm">
                      {hasExt ? (
                        <>
                          {/* Base Shift Earnings */}
                          <div className="flex justify-between items-center text-gray-700">
                            <div>
                              <span className="font-semibold text-gray-800 block">Base Shift Earnings</span>
                              <span className="text-[11px] text-gray-400">
                                Scheduled {job.bookingType === 'DAILY' ? `${job.bookedDays || 1} day(s)` : (job.bookingType === 'THEKA' ? 'task' : 'shift')} @ ₹{(job.agreedRate || baseGross).toLocaleString('en-IN')}/{job.rateUnit || (job.bookingType === 'THEKA' ? 'theka' : 'hr')}
                              </span>
                            </div>
                            <span className="font-bold text-gray-900">₹{baseGross.toFixed(2)}</span>
                          </div>

                          {/* Time Extension Pay Card */}
                          <div className="flex justify-between items-center bg-emerald-50/80 p-2.5 rounded-xl border border-emerald-200">
                            <div className="flex items-center gap-2">
                              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                              <div>
                                <span className="font-bold text-xs text-emerald-950 block">
                                  Time Extension ({extDurationLabel})
                                </span>
                                <span className="text-[10px] text-emerald-700 font-medium">Extension work completed</span>
                              </div>
                            </div>
                            <span className="font-black text-emerald-700 text-sm">
                              +₹{extGross.toFixed(2)}
                            </span>
                          </div>

                          {/* Total Gross */}
                          <div className="flex justify-between items-center text-gray-700 pt-1 border-t border-gray-100">
                            <div>
                              <span className="font-semibold text-gray-800 text-xs uppercase tracking-wide">Total Gross Earnings</span>
                              <span className="text-[10px] text-gray-400 block">Base + Extension</span>
                            </div>
                            <span className="font-bold text-gray-900 text-base">₹{totalGross.toFixed(2)}</span>
                          </div>
                        </>
                      ) : (
                        <div className="flex justify-between text-gray-600">
                          <div>
                            <span className="font-medium block">Agreed Rate (Gross)</span>
                            {job.bookingType === 'THEKA' ? (
                              <span className="text-[11px] text-gray-400">
                                ₹{Number(job.agreedRate || 0).toLocaleString('en-IN')}/theka (Fixed Task Contract)
                              </span>
                            ) : job.bookingType !== 'DAILY' && (job.workedMinutes ? (
                              <span className="text-[11px] text-gray-400">
                                {job.payFullTime
                                  ? <>₹{Number(job.agreedRate || 0).toLocaleString('en-IN')}/hr × {fmtBooked(job.paidMinutes)} (full booked time, paid by the farmer's choice · worked {fmtBooked(job.workedMinutes)})</>
                                  : <>₹{Number(job.agreedRate || 0).toLocaleString('en-IN')}/hr × {fmtBooked(job.workedMinutes)} worked
                                    {fmtBooked(job.bookedMinutes) ? ` (${fmtBooked(job.bookedMinutes)} booked)` : ''}</>}
                              </span>
                            ) : fmtBooked(job.bookedMinutes) ? (
                              <span className="text-[11px] text-gray-400">Maximum for the {fmtBooked(job.bookedMinutes)} booked. Final pay is for the time you actually work.</span>
                            ) : null)}
                          </div>
                          <span className="font-bold text-gray-800">₹{totalGross.toFixed(2)}</span>
                        </div>
                      )}

                      {/* App commission (taken from the worker's pay — not the farmer's platform fee) */}
                      <div className="flex justify-between text-amber-600">
                        <span className="font-medium">App Commission ({commRate}%)</span>
                        <span className="font-bold text-red-500">-₹{commAmount.toFixed(2)}</span>
                      </div>

                      {travelCharge > 0 && (
                        <div className="flex justify-between items-center text-emerald-700">
                          <div>
                            <span className="font-medium block">Travel Charge{travelKm ? ` (${travelKm} km)` : ''}</span>
                            <span className="text-[10px] text-emerald-600/80">Yours in full, no commission</span>
                          </div>
                          <span className="font-bold">+₹{travelCharge.toFixed(2)}</span>
                        </div>
                      )}

                      {Number(job.extraChargesTotal) > 0 && (
                        <div className="flex justify-between text-gray-600">
                          <span className="font-medium">Extra Charges (Added by you)</span>
                          <span className="font-bold text-gray-800">+₹{(job.extraChargesTotal || 0).toFixed(2)}</span>
                        </div>
                      )}
                    </div>

                    <div className="flex justify-between items-end pt-3 border-t border-gray-100">
                      <div>
                        <span className="text-gray-900 font-bold block">{cash ? 'You Keep' : 'Net Earnings (To Wallet)'}</span>
                        {hasExt && (
                          <span className="text-[10px] text-emerald-600 font-medium">
                            Includes ₹{Number(extBreakdown?.extensionNetAmount || 0).toFixed(2)} net from extension
                          </span>
                        )}
                      </div>
                      <span className="text-2xl font-black text-emerald-600">
                        ₹{(netEarning + travelCharge + (job.extraChargesTotal || 0)).toFixed(2)}
                      </span>
                    </div>

                    {/* Cash booking: what to collect from the farmer, part by part — same figures the farmer sees */}
                    {cash && (
                      <div className="mt-4 bg-amber-50 border border-amber-200 rounded-xl p-3.5 space-y-2 text-xs">
                        <div className="flex justify-between items-center">
                          <span className="font-black text-amber-900 uppercase tracking-wide">
                            {cash.today ? `Cash today — Day ${cash.today.dayNumber} of ${cash.today.totalDays}` : 'Collect in cash from farmer'}
                          </span>
                          <span className="text-lg font-black text-amber-900">{rupees(cash.today ? cash.today.amount : cash.totalToCollect)}</span>
                        </div>
                        {cash.today && (
                          <>
                            {(cash.schedule || []).map(d => (
                              <div key={d.dayNumber} className="flex justify-between gap-3 text-amber-900/90">
                                <span className="font-semibold">
                                  Day {d.dayNumber}
                                  <span className="ml-1.5 text-[10px] font-bold text-amber-800/80">
                                    {d.dayNumber < cash.today.dayNumber ? '✓ collected' : d.dayNumber === cash.today.dayNumber ? '← today' : 'later'}
                                  </span>
                                </span>
                                <span className="font-bold shrink-0">{rupees(d.cashAmount)}</span>
                              </div>
                            ))}
                            <div className="flex justify-between text-[11px] text-amber-900/80 pt-1 border-t border-amber-200">
                              <span>Collected so far</span><span className="font-bold">{rupees(cash.today.collectedSoFar)}</span>
                            </div>
                            <div className="flex justify-between text-[11px] text-amber-900/80">
                              <span>Left after today</span><span className="font-bold">{rupees(cash.today.remainingAfterToday)}</span>
                            </div>
                          </>
                        )}
                        {!cash.today && (cash.lines || []).map((line, i) => (
                          <div key={i} className="flex justify-between gap-3 text-amber-900/90">
                            <div className="min-w-0">
                              <span className="font-semibold block">{paymentLineLabel(line)}</span>
                              <span className="text-[10px] text-amber-800/80">
                                {line.kind === 'travel'
                                  ? 'Yours in full, no commission'
                                  : <>Your pay {rupees(line.workerAmount)} + platform fee {rupees(line.platformFee)}</>}
                              </span>
                            </div>
                            <span className="font-bold shrink-0">{rupees(line.amount)}</span>
                          </div>
                        ))}
                        <p className="text-[10px] text-amber-800 font-medium leading-relaxed pt-1.5 border-t border-amber-200">
                          {cash.today
                            ? `Each day, the platform fee and app commission on that day's pay are taken from your wallet. Over the whole job: ${rupees(cash.walletDeduction)} (platform fee ${rupees(cash.platformFee)} + commission ${rupees(cash.commissionAmount)}), so you keep ${rupees(cash.netEarnings)}.`
                            : `After the job, ${rupees(cash.walletDeduction)} (platform fee ${rupees(cash.platformFee)} + app commission ${rupees(cash.commissionAmount)}) is taken from your wallet, so you keep ${rupees(cash.netEarnings)}.`}
                        </p>
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          ) : (
            <React.Fragment>
              {/* Payment Details - Professional Card (Matched with Vendor) */}

        {/* ?????????????????????????????????????????????????????
          NEW FLOW: Worker Booking Payment Summary
          For WORKER providerType � show agreed rate, commission, net
          For VENDOR/service providerType � show old base price breakdown
          ??????????????????????????????????????????????????????? */}
        {job.providerType === 'WORKER' ? (
          /* ========== WORKER FLOW: Rate Breakdown Card ========== */
          <div
            className="bg-white rounded-xl p-5 mb-6 shadow-sm border border-gray-100"
            style={{ boxShadow: '0 4px 20px rgba(0, 0, 0, 0.05)' }}
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-2 mb-4 pb-2 border-b border-gray-100">
              <div className="flex items-center gap-2">
                <div className="p-2 rounded-lg bg-emerald-50">
                  <FiDollarSign className="w-5 h-5 text-emerald-600" />
                </div>
                <div>
                  <h3 className="font-bold text-gray-800">Job Payment Breakdown</h3>
                  <span className="text-[11px] text-gray-400">Worker Rate Details</span>
                </div>
              </div>
              <span className={`text-xs font-bold px-2.5 py-0.5 rounded-full border ${
                (job.paymentMethod === 'cash' || job.isCashBooking || job.cashCollection?.isCashBooking)
                  ? 'text-amber-800 bg-amber-50 border-amber-200'
                  : 'text-emerald-700 bg-emerald-50 border-emerald-100'
              }`}>
                {(job.paymentMethod === 'cash' || job.isCashBooking || job.cashCollection?.isCashBooking)
                  ? '💵 Cash on Service'
                  : '💳 Paid Online / Escrow'}
              </span>
            </div>

            {/* Cash on Service Callout */}
            {(job.paymentMethod === 'cash' || job.isCashBooking || job.cashCollection?.isCashBooking) && (
              <div className="bg-gradient-to-r from-amber-50 to-orange-50 border border-amber-200 rounded-xl p-3.5 mb-3 space-y-1.5 shadow-2xs">
                <div className="flex justify-between items-center">
                  <span className="text-xs font-black text-amber-900 uppercase tracking-wide">
                    {job.cashCollection?.today
                      ? `Cash to collect today (Day ${job.cashCollection.today.dayNumber} of ${job.cashCollection.today.totalDays})`
                      : 'Total Cash to Collect From Farmer'}
                  </span>
                  <span className="text-lg font-black text-amber-900">
                    ₹{(job.cashCollection?.today?.amount ?? job.cashCollection?.totalToCollect ?? job.cashToCollect ?? (job.workerGrossEarning || job.agreedRate || 0)).toLocaleString('en-IN')}
                  </span>
                </div>
                <p className="text-[11px] text-amber-800 font-medium leading-relaxed">
                  {job.cashCollection?.today
                    ? `Collect only today's amount from the farmer, at the end of today's work. Already collected: ₹${job.cashCollection.today.collectedSoFar.toLocaleString('en-IN')}. ${job.cashCollection.today.isLastDay ? 'This is the last day.' : `Still to collect on later days: ₹${job.cashCollection.today.remainingAfterToday.toLocaleString('en-IN')}.`}`
                    : (job.cashCollection?.instruction || 'Collect this cash amount directly from the farmer.')}
                </p>
              </div>
            )}

            <div className="space-y-3 text-sm">
              {job.paymentSummary?.extensionBreakdown?.hasExtension ? (
                <>
                  <div className="flex justify-between items-center text-gray-700">
                    <div>
                      <span className="font-semibold text-gray-800 block">Base Shift Earnings</span>
                      <span className="text-[11px] text-gray-400">Scheduled {job.bookingType === 'DAILY' ? `${job.bookedDays || 1} day(s)` : 'work'}</span>
                    </div>
                    <span className="font-bold text-gray-900">
                      ₹{(job.paymentSummary.extensionBreakdown.baseGrossAmount || 0).toLocaleString('en-IN')}
                    </span>
                  </div>

                  <div className="flex justify-between items-center bg-emerald-50 p-2.5 rounded-xl border border-emerald-200">
                    <span className="font-bold text-xs text-emerald-950">
                      Time Extension ({job.paymentSummary.extensionBreakdown.additionalDays > 0 ? `+${job.paymentSummary.extensionBreakdown.additionalDays} Day(s)` : `+${job.paymentSummary.extensionBreakdown.extensionMinutes} mins`})
                    </span>
                    <span className="font-black text-emerald-700 text-sm">
                      +₹{(job.paymentSummary.extensionBreakdown.extensionGrossAmount || 0).toLocaleString('en-IN')}
                    </span>
                  </div>

                  <div className="flex justify-between items-center text-gray-700 pt-1 border-t border-gray-100">
                    <span className="font-semibold text-xs uppercase tracking-wide">Total Gross Rate</span>
                    <span className="font-bold text-gray-900">
                      ₹{(job.workerGrossEarning || job.agreedRate || job.workerOfferedRate || 0).toLocaleString('en-IN')}
                    </span>
                  </div>
                </>
              ) : (
                /* Farmer's agreed rate = what farmer paid for this worker */
                <div className="flex justify-between items-center text-gray-700">
                  <span className="font-medium">Worker Agreed Rate</span>
                  <span className="font-bold text-gray-900">
                    ₹{(job.workerGrossEarning || job.agreedRate || job.workerOfferedRate || 0).toLocaleString('en-IN')}
                    <span className="text-xs text-gray-400 ml-1">/{job.rateUnit || 'day'}</span>
                  </span>
                </div>
              )}

              {/* Admin Commission deduction */}
              <div className="flex justify-between items-center text-gray-600">
                <span>Admin Commission ({job.commissionRate || 0}%)</span>
                <span className="font-bold text-red-500">
                  - ₹{(job.commissionAmount || 0).toLocaleString('en-IN')}
                </span>
              </div>

              {/* Divider */}
              <div className="border-t-2 border-dashed border-emerald-200 my-1" />

              {/* Net Earning — what worker actually gets */}
              <div className="flex justify-between items-end">
                <div>
                  <span className="font-black text-emerald-800 block">Your Net Earning</span>
                  {job.paymentSummary?.extensionBreakdown?.hasExtension && (
                    <span className="text-[10px] text-emerald-600 font-medium">
                      Includes ₹{Number(job.paymentSummary.extensionBreakdown.extensionNetAmount || 0).toFixed(2)} from extension
                    </span>
                  )}
                </div>
                <span className="text-2xl font-black text-emerald-700">
                  ₹{(job.workerNetEarning || 0).toLocaleString('en-IN')}
                </span>
              </div>

              {/* Wallet status badge */}
              <div className="pt-1">
                {(job.paymentMethod === 'cash' || job.isCashBooking || job.cashCollection?.isCashBooking) ? (
                  <div className="flex items-center gap-2 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                    <span className="text-amber-600 text-base">💵</span>
                    <div>
                      <p className="text-xs font-black text-amber-800">
                        {job.status === 'completed' ? 'Cash Collected from Farmer' : 'Cash on Service Booking'}
                      </p>
                      <p className="text-[10px] text-amber-700 font-medium">
                        {job.status === 'completed'
                          ? `₹${(job.cashCollection?.totalToCollect || job.cashToCollect || (job.workerGrossEarning || 0)).toLocaleString('en-IN')} physical cash collected directly from farmer.`
                          : job.cashCollection?.today
                            ? `Collect ₹${job.cashCollection.today.amount.toLocaleString('en-IN')} cash in hand for today (Day ${job.cashCollection.today.dayNumber} of ${job.cashCollection.today.totalDays}) before submitting the End OTP.`
                            : `Collect ₹${(job.cashCollection?.totalToCollect ?? job.cashToCollect ?? (job.workerGrossEarning || job.agreedRate || 0)).toLocaleString('en-IN')} cash in hand before submitting completion OTP.`}
                      </p>
                    </div>
                  </div>
                ) : job.walletCredited ? (
                  <div className="flex items-center gap-2 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2">
                    <span className="text-emerald-600 text-base">&#10003;</span>
                    <div>
                      <p className="text-xs font-black text-emerald-700">Credited to Wallet</p>
                      <p className="text-[10px] text-emerald-600 font-medium">
                        ₹{(job.walletCreditAmount || job.workerNetEarning || 0).toLocaleString('en-IN')} added on job completion
                      </p>
                    </div>
                  </div>
                ) : job.paymentStatus === 'success' ? (
                  <div className="flex items-center gap-2 bg-blue-50 border border-blue-200 rounded-xl px-3 py-2">
                    <span className="text-blue-500 text-base">&#8987;</span>
                    <div>
                      <p className="text-xs font-black text-blue-700">Will Credit After Job Done</p>
                      <p className="text-[10px] text-blue-600 font-medium">
                        Payment is secured. Complete the job to receive earnings.
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center gap-2 bg-orange-50 border border-orange-200 rounded-xl px-3 py-2">
                    <span className="text-orange-500 text-base">!</span>
                    <p className="text-xs font-bold text-orange-700">Farmer payment pending</p>
                  </div>
                )}
              </div>

              {/* Rate unit info */}
              <p className="text-[10px] text-gray-400 text-center pt-1">
                Rate unit: {job.rateUnit || 'daily'} � Booking: {job.bookingNumber}
              </p>
            </div>
          </div>
        ) : (
          /* ========== VENDOR/SERVICE FLOW: Old breakdown ========== */
          <div
            className="bg-white rounded-xl p-5 mb-6 shadow-sm border border-gray-100"
            style={{ boxShadow: '0 4px 20px rgba(0, 0, 0, 0.05)' }}
          >
            <div className="flex items-center gap-2 mb-4 pb-2 border-b border-gray-100">
              <div className={`p-2 rounded-lg ${job.paymentMethod === 'plan_benefit' ? 'bg-amber-100' : 'bg-gray-100'}`}>
                <FiDollarSign className="w-5 h-5" style={{ color: job.paymentMethod === 'plan_benefit' ? '#d97706' : themeColors.button }} />
              </div>
              <div>
                <h3 className="font-bold text-gray-800">
                  {job.paymentMethod === 'plan_benefit' ? 'Plan Benefit Summary' : 'Payment Summary'}
                </h3>
                {job.paymentMethod === 'plan_benefit' && (
                  <span className="text-xs font-medium text-amber-600 bg-amber-50 px-2 py-0.5 rounded-full border border-amber-100">
                    Plan Membership Active
                  </span>
                )}
              </div>
            </div>

            <div className="space-y-3 text-sm">
              <div className="flex justify-between items-center text-gray-600">
                <span>Base Price</span>
                {job.paymentMethod === 'plan_benefit' ? (
                  <div className="flex items-center gap-2">
                    <span className="line-through text-gray-400 text-xs">₹{(job.basePrice || 0).toFixed(2)}</span>
                    <span className="text-emerald-600 font-bold text-xs bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-100">FREE</span>
                  </div>
                ) : (
                  <span>₹{(job.basePrice || 0).toFixed(2)}</span>
                )}
              </div>

              {(job.tax > 0 || job.paymentMethod === 'plan_benefit') && (
                <div className="flex justify-between items-center text-gray-600">
                  <span>Tax</span>
                  {job.paymentMethod === 'plan_benefit' ? (
                    <div className="flex items-center gap-2">
                      <span className="line-through text-gray-400 text-xs">₹{(job.tax || 0).toFixed(2)}</span>
                      <span className="text-emerald-600 font-bold text-xs bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-100">FREE</span>
                    </div>
                  ) : (
                    <span>+₹{(job.tax || 0).toFixed(2)}</span>
                  )}
                </div>
              )}

              <div className="flex justify-between items-center text-gray-600">
                <span>Convenience Fee</span>
                {job.paymentMethod === 'plan_benefit' ? (
                  <div className="flex items-center gap-2">
                    <span className="line-through text-gray-400 text-xs">₹{(job.visitingCharges || 0).toFixed(2)}</span>
                    <span className="text-emerald-600 font-bold text-xs bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-100">FREE</span>
                  </div>
                ) : (
                  <span className={`font-medium ${(job.visitingCharges || 0) === 0 ? 'text-gray-400 font-normal italic' : 'text-gray-900'}`}>
                    {(job.visitingCharges || 0) === 0 ? 'Not Added' : `+₹${(job.visitingCharges || 0).toFixed(2)}`}
                  </span>
                )}
              </div>

              {job.paymentMethod !== 'plan_benefit' && job.discount > 0 && (
                <div className="flex justify-between text-green-600 font-medium">
                  <span>Discount</span>
                  <span>-₹{(job.discount || 0).toFixed(2)}</span>
                </div>
              )}

              {job.extraCharges && job.extraCharges.length > 0 && (
                <div className="mt-3 pt-3 border-t border-dashed border-gray-200">
                  <p className="text-xs font-bold text-gray-500 uppercase tracking-wide mb-2">Extra Charges (User Pays)</p>
                  <div className="bg-gray-50 rounded-lg p-3 space-y-2 border border-gray-100">
                    {job.extraCharges.map((item, idx) => (
                      <div key={idx} className="flex justify-between text-gray-700 text-sm">
                        <span className="flex items-center gap-2">
                          <span className="text-xs font-bold bg-white border px-1.5 rounded text-gray-500">x{item.quantity || 1}</span>
                          <span>{item.name}</span>
                        </span>
                        <span className="font-medium">+₹{(item.total || item.price || 0).toFixed(2)}</span>
                      </div>
                    ))}
                    <div className="flex justify-between font-bold text-blue-600 pt-2 mt-2 border-t border-gray-200">
                      <span>Subtotal Extras</span>
                      <span>+₹{(job.extraChargesTotal || 0).toFixed(2)}</span>
                    </div>
                  </div>
                </div>
              )}

              <div className="my-4 border-t border-gray-200"></div>
              <div className="flex justify-between items-end mb-2">
                <span className="text-gray-900 font-bold">Total Amount (User Pays)</span>
                <span className="text-2xl font-bold text-gray-900">
                  ₹{(job.paymentMethod === 'plan_benefit' ? (job.extraChargesTotal || 0) : (job.finalAmount || 0)).toFixed(2)}
                </span>
              </div>
            </div>
          </div>
        )}
            </React.Fragment>
          )}

        {/* Booking Details Extra */}
        <div className="bg-gray-50 rounded-2xl p-5 shadow-inner mb-6 border border-gray-100">
          <div className="flex justify-between text-xs font-bold text-gray-400 uppercase mb-4">
            <span>Booking Number</span>
            <span translate="no" className="text-gray-600">{job.bookingNumber}</span>
          </div>

          {job.status === 'completed' && (
            <div className="space-y-2 border-t border-gray-200/60 pt-3">
              <div className="flex justify-between items-center text-xs font-bold text-gray-400 uppercase">
                <span>Completed At</span>
                <span className="text-gray-700 font-semibold">{new Date(job.completedAt || job.updatedAt).toLocaleString('en-IN')}</span>
              </div>
              {(() => {
                const dur = getDurationInfo(job);
                if (dur?.duration) {
                  return (
                    <div className="flex justify-between items-center text-xs font-bold text-gray-400 uppercase">
                      <span>Total Work Duration</span>
                      <span className="text-emerald-700 font-black bg-emerald-50 px-2.5 py-1 rounded-md border border-emerald-200 shadow-sm">
                        ⏱ {dur.duration}
                      </span>
                    </div>
                  );
                }
                return null;
              })()}
            </div>
          )}
        </div>
      </main>

      {/* Sticky Bottom Action Bar for Mobile */}
      {statusLower !== 'completed' && (
        <div className="fixed bottom-0 left-0 right-0 p-3 bg-white/95 backdrop-blur-md border-t border-gray-200 shadow-2xl z-40 max-w-md mx-auto">
          {renderActionButtons(true)}
        </div>
      )}

      {/* Unified Worker Completion Modal - REUSABLE COMPONENT */}
      <Suspense fallback={null}>
        <WorkCompletionModal
          isOpen={isCompletionModalOpen}
          onClose={() => setIsCompletionModalOpen(false)}
          job={job}
          loading={actionLoading}
          onOpenQrModal={() => setIsPaymentModalOpen(true)}
          onComplete={async (photos, otp) => {
            try {
              setActionLoading(true);
              const response = await workerService.completeJob(id, { workPhotos: photos, otp });
              if (response && response.success) {
                toastManager.success(response.message || 'Job Completed successfully');
                setIsCompletionModalOpen(false);
                setJustCompletedLocally(true);
                fetchJobDetails();
              } else {
                toastManager.error(response?.message || 'Failed to complete job');
              }
            } catch (error) {
              toastManager.error(error.response?.data?.message || 'Failed to complete job');
            } finally {
              setActionLoading(false);
            }
          }}
        />
      </Suspense>

      

          {/* Visit OTP Modal - REUSABLE COMPONENT */}
      <Suspense fallback={null}>
        <VisitVerificationModal
          isOpen={isVisitModalOpen}
          onClose={() => setIsVisitModalOpen(false)}
          bookingId={id}
          onSuccess={() => {
            setIsVisitModalOpen(false);
            fetchJobDetails();
          }}
        />
      </Suspense>

      {/* Farmer will not give the End OTP: worker reports it to support */}
      <Suspense fallback={null}>
        <EndOtpUnavailableModal
          isOpen={isOtpReportOpen}
          mode="worker"
          assignmentId={job?.assignmentId}
          onClose={() => setIsOtpReportOpen(false)}
          onSubmitted={() => fetchJobDetails()}
        />
      </Suspense>

      {/* Unified Cash & Admin QR Collection Modal - REUSABLE COMPONENT */}
      <Suspense fallback={null}>
        <CashCollectionModal
          isOpen={isPaymentModalOpen}
          defaultMode="qr"
          onClose={() => {
            setIsPaymentModalOpen(false);
            fetchJobDetails();
          }}
          booking={job}
          onInitiateOTP={handleInitiateCashOTP}
          onConfirm={handleConfirmCash}
          loading={actionLoading}
        />
      </Suspense>
    </div>
  );
};

export default JobDetails;

