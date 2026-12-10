import React, { useState, useEffect, useMemo } from 'react';
import { getAppLocale } from '../../../../../utils/languageUtils';
import {
  FiClock, FiCheckCircle, FiInfo, FiKey, FiPhone,
  FiCopy, FiAlertTriangle, FiUser, FiTool, FiChevronRight
} from 'react-icons/fi';
import { motion, AnimatePresence } from 'framer-motion';
import { toastManager } from '../../../../../utils/toastManager';
import { workLength, workTimePayNote } from '../../../../../utils/workerPayment';
import { nowMs } from '../../../../../utils/serverClock';
import { workClock, fmtClock } from '../../../../../utils/workClock';
import WorkerTimesList from './WorkerTimesList';
import PayFullTimeCard from './PayFullTimeCard';
import WorkerReportCard from './WorkerReportCard';
import ResumeControls from '../../../../../components/common/ResumeControls';
import workerBookingService from '../../../../../services/workerBookingService';

// The last minutes of a booking in which the farmer may ask for more time (the server enforces it too)
const EXTENSION_WINDOW_MINUTES = 10;

/**
 * ActiveWorkMonitoringHub
 *
 * Dedicated live work monitoring card rendered on the Farmer tracking screen
 * when workers have verified Visit OTP and work is actively IN PROGRESS.
 */
const ActiveWorkMonitoringHub = ({
  trackingData,
  workers = [],
  onOpenExtensionModal,
  showEndOtpCard = true,
  showNextStepTip = true,
  onChanged
}) => {
  const [elapsed, setElapsed] = useState('00:00:00');
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  // Filter workers who are actively working on site
  const activeWorkers = useMemo(() => {
    return workers.filter(w => {
      const js = (w.journeyStatus || '').toUpperCase();
      const ws = (w.workStatus || '').toUpperCase();
      return ['IN_PROGRESS', 'WORK_SUBMITTED'].includes(js) ||
        ['IN_PROGRESS', 'SUBMITTED'].includes(ws) ||
        Boolean(w.workStartedAt && !w.completedAt && !['COMPLETED', 'CANCELLED', 'NOT_STARTED', 'JOURNEY_STARTED'].includes(js));
    });
  }, [workers]);

  const primaryWorker = activeWorkers[0] || workers[0] || {};
  // more than one worker: the big clock runs from the first start, and each worker's own time is listed below it
  const multiWorker = workers.filter(w => !w.isDecreased && (w.journeyStatus || '').toUpperCase() !== 'CANCELLED').length > 1;
  const isStopped = (w) => w.journeyStatus === 'WORK_SUBMITTED' || w.workStatus === 'SUBMITTED';
  // Every worker on site has tapped Stop Work: the clock stops and the farmer is asked to inspect
  const allStopped = activeWorkers.length > 0 && activeWorkers.every(isStopped);
  const workerNames = activeWorkers.map(w => w.workerName).filter(Boolean);
  const workerNamesDisplay = workerNames.length > 0
    ? (workerNames.length === 1 ? workerNames[0] : workerNames.join(', '))
    : (primaryWorker.workerName || 'Worker');

  // Determine earliest work start time
  const startTimestamp = useMemo(() => {
    let candidate = null;
    for (const w of activeWorkers) {
      const t = w.workStartedAt || w.otpVerifiedAt;
      if (t) {
        const timeVal = new Date(t).getTime();
        if (!isNaN(timeVal) && (!candidate || timeVal < candidate)) {
          candidate = timeVal;
        }
      }
    }
    if (!candidate && primaryWorker?.workStartedAt) {
      candidate = new Date(primaryWorker.workStartedAt).getTime();
    }
    if (!candidate && primaryWorker?.otpVerifiedAt) {
      candidate = new Date(primaryWorker.otpVerifiedAt).getTime();
    }
    return candidate || nowMs();
  }, [activeWorkers, primaryWorker]);

  // Break of the worker whose start drives the clock: the work time leaves out finished breaks and the one running now
  const clockWorker = useMemo(() => {
    let best = null;
    let bestT = Infinity;
    for (const w of activeWorkers.length ? activeWorkers : [primaryWorker]) {
      const t = new Date(w.workStartedAt || w.otpVerifiedAt || NaN).getTime();
      if (!isNaN(t) && t < bestT) { best = w; bestT = t; }
    }
    return best || primaryWorker || {};
  }, [activeWorkers, primaryWorker]);
  const doneBreakMs = (Number(clockWorker.breakDurationMinutes) || 0) * 60 * 1000;
  const breakStartMs = clockWorker.breakStatus === 'ON_BREAK' && clockWorker.breakStartedAt
    ? new Date(clockWorker.breakStartedAt).getTime() : null;
  const onBreak = Boolean(breakStartMs) && !isNaN(breakStartMs);
  const breakMaxMinutes = Number(clockWorker.breakMaxMinutes) || 60;
  const [breakUsed, setBreakUsed] = useState('00:00:00');
  const [breakTotalMs, setBreakTotalMs] = useState(0);

  // Duration in minutes (defaults to 60 for hourly, or derived from durationMinutes)
  const durationMinutes = Number(trackingData?.durationMinutes) || 60;
  const isDaily = trackingData?.bookingType === 'DAILY';
  // THEKA is one fixed price for the task however long it takes: no booked time, no overtime, nothing to extend
  const isTheka = trackingData?.bookingType === 'THEKA';

  // When work has stopped, freeze the clock at the latest Stop Work time
  const stopTimestamp = useMemo(() => {
    if (!allStopped) return null;
    const times = activeWorkers.map(w => new Date(w.workSubmittedAt).getTime()).filter(t => !isNaN(t));
    return times.length ? Math.max(...times) : null;
  }, [allStopped, activeWorkers]);

  // Live stopwatch ticking smoothly without re-rendering unless a visible value changes (frozen once work has stopped)
  useEffect(() => {
    const updateStopwatch = () => {
      // the same maths as the worker's own timer and the per-worker rows (utils/workClock)
      const c = workClock({
        startMs: startTimestamp, stopMs: stopTimestamp, doneBreakMinutes: doneBreakMs / 60000,
        breakStartMs: onBreak ? breakStartMs : null, breakMaxMinutes
      }, nowMs());
      const nextSecs = Math.floor(c.workMs / 1000);
      const nextBreakUsed = fmtClock(c.breakMs);
      const nextElapsed = fmtClock(c.workMs);
      setElapsedSeconds(prev => (prev === nextSecs ? prev : nextSecs));
      setBreakTotalMs(prev => ((prev > 0) === (c.breakMs > 0) ? prev : c.breakMs));
      setBreakUsed(prev => (prev === nextBreakUsed ? prev : nextBreakUsed));
      setElapsed(prev => (prev === nextElapsed ? prev : nextElapsed));
    };

    updateStopwatch();
    if (allStopped) return undefined;
    const interval = setInterval(updateStopwatch, 500);
    return () => clearInterval(interval);
  }, [startTimestamp, stopTimestamp, allStopped, doneBreakMs, onBreak, breakStartMs, breakMaxMinutes]);

  // Progress and schedule metrics
  const elapsedMinutes = Math.floor(elapsedSeconds / 60);
  const progressPercent = Math.min(100, Math.round((elapsedMinutes / durationMinutes) * 100));
  // Extra time can only be asked for in the last minutes of the booked time (the server checks the same); daily bookings add days any time
  const extensionOpen = isDaily || elapsedSeconds / 60 >= durationMinutes - EXTENSION_WINDOW_MINUTES;
  const extensionOpensInMinutes = extensionOpen ? 0 : Math.ceil(durationMinutes - EXTENSION_WINDOW_MINUTES - elapsedSeconds / 60);
  const isOvertime = !isDaily && !isTheka && elapsedMinutes > durationMinutes;
  const overtimeMinutes = isOvertime ? elapsedMinutes - durationMinutes : 0;

  const startDisplay = useMemo(() => {
    try {
      return new Date(startTimestamp).toLocaleTimeString(getAppLocale(), {
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
      });
    } catch {
      return 'Recently';
    }
  }, [startTimestamp]);

  const endEstimatedDisplay = useMemo(() => {
    try {
      const endMs = startTimestamp + (durationMinutes * 60 * 1000);
      return new Date(endMs).toLocaleTimeString(getAppLocale(), {
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
      });
    } catch {
      return '';
    }
  }, [startTimestamp, durationMinutes]);

  // Booked time + extra time from extensions, so the slot length is explained, not just a bigger number
  const extraMinutes = isDaily ? 0 : Number(trackingData?.paymentSummary?.extensionsSummary?.totalExtensionMinutes) || 0;
  const bookedMinutes = Math.max(0, durationMinutes - extraMinutes);
  const slotDescription = isTheka
    ? 'Fixed task price (no time limit)'
    : isDaily
    ? `Day Schedule (${trackingData?.startTime || '09:00'} - ${trackingData?.endTime || '17:00'})`
    : `${workLength({ minutes: bookedMinutes })}${extraMinutes ? ` + ${workLength({ minutes: extraMinutes })} extra` : ''} (ends ~${endEstimatedDisplay})`;

  const stopDisplay = stopTimestamp
    ? new Date(stopTimestamp).toLocaleTimeString(getAppLocale(), { hour: '2-digit', minute: '2-digit', hour12: true })
    : '';

  // Any worker with End OTP generated (worker tapped Stop Work)
  const workerWithEndOtp = activeWorkers.find(w => Boolean(w.completionOtp)) || (primaryWorker.completionOtp ? primaryWorker : null);

  const handleCopyEndOtp = (otp) => {
    if (otp && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(otp);
      toastManager.success(`End OTP ${otp} copied to clipboard!`);
    }
  };

  return (
    <div className="bg-white rounded-3xl border-2 border-emerald-500/20 shadow-md p-5 sm:p-6 space-y-5 relative overflow-hidden transition-all animate-fadeIn">
      {/* Decorative top accent glow */}
      <div className="absolute top-0 left-0 right-0 h-1.5 bg-gradient-to-r from-emerald-500 via-teal-500 to-emerald-600" />

      {/* ── Hub Header: Active Work Status ── */}
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3">
          <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-emerald-500 to-teal-600 text-white flex items-center justify-center shadow-lg shadow-emerald-500/20 shrink-0">
            <FiTool className={`w-6 h-6 ${allStopped ? '' : 'animate-pulse'}`} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              {allStopped ? (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-black uppercase tracking-wider bg-amber-100 text-amber-800 border border-amber-200">
                  <FiCheckCircle className="w-3 h-3" />
                  Work Stopped — Please Inspect
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-black uppercase tracking-wider bg-emerald-100 text-emerald-800 border border-emerald-200">
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-ping" />
                  Active Work in Progress
                </span>
              )}
            </div>
            <h3 className="text-base sm:text-lg font-black text-slate-900 mt-1">
              {allStopped
                ? `${workerNamesDisplay} has finished. Check the work, then share the End OTP`
                : `${workerNamesDisplay} is actively working on your farm`}
            </h3>
          </div>
        </div>

        {/* Assigned Worker Quick Contact */}
        {primaryWorker.workerPhone && primaryWorker.journeyStatus !== 'COMPLETED' && (
          <a
            href={`tel:${primaryWorker.workerPhone}`}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-2xl bg-emerald-50 hover:bg-emerald-100 text-emerald-700 font-bold text-xs border border-emerald-200/60 shadow-xs active:scale-95 transition-all shrink-0"
            title={`Call ${primaryWorker.workerName || 'Worker'}`}
          >
            <FiPhone className="w-4 h-4 text-emerald-600" />
            <span>Call Worker</span>
          </a>
        )}
      </div>

      {/* ── Two-Column Grid: Live Stopwatch + Schedule ── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
        {/* Left Card: Live Work Stopwatch */}
        <div className={`rounded-2xl p-4 sm:p-5 text-white shadow-lg flex flex-col justify-between border relative overflow-hidden ${
          allStopped
            ? 'bg-gradient-to-br from-slate-500 via-slate-600 to-slate-700 shadow-slate-500/15 border-slate-300/30'
            : 'bg-gradient-to-br from-amber-500 via-orange-500 to-amber-600 shadow-orange-500/15 border-amber-300/30'
        }`}>
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-1.5">
              <span className={`w-2.5 h-2.5 rounded-full shadow-sm ${allStopped ? 'bg-slate-300' : 'bg-emerald-300 animate-pulse'}`} />
              <span className="text-[11px] font-black uppercase tracking-wider text-white/80">
                {allStopped ? 'Total Work Time' : onBreak ? 'Work Time (paused: on break)' : 'Work Time'}
                {multiWorker ? ' · from first start' : ''}
              </span>
            </div>
          </div>

          <div className="my-1">
            <p className="text-3xl sm:text-4xl font-mono font-black tracking-wider text-white drop-shadow-sm">
              {elapsed}
            </p>
            {breakTotalMs > 0 && (
              <p className="text-[11px] font-semibold text-white/80 mt-1">
                ☕ {onBreak ? 'On break' : 'Break taken'}: {breakUsed} (not counted in work time)
              </p>
            )}
          </div>

          <div className="flex items-center justify-between text-xs text-white/80 pt-2 border-t border-white/20">
            <span className="text-[11px] font-semibold">{workTimePayNote({ bookingType: trackingData?.bookingType, dailyPayMode: primaryWorker.dailyPayMode })}</span>
            <span className="font-bold text-white text-[11px]">{allStopped ? `⏹ Stopped ${stopDisplay}` : onBreak ? '☕ On break' : '🟢 Running'}</span>
          </div>
        </div>

        {/* Right Card: Schedule & Duration Progress */}
        <div className="bg-slate-50 rounded-2xl p-4 sm:p-5 border border-slate-200/80 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-[11px] font-black uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
                <FiClock className="w-3.5 h-3.5 text-emerald-600" />
                Schedule & Duration
              </span>
              <span className="text-[10px] font-bold text-slate-600 bg-white px-2 py-0.5 rounded-md border border-slate-200">
                {isTheka ? 'Theka Contract' : isDaily ? 'Daily Plan' : 'Hourly Slot'}
              </span>
            </div>

            <div className="space-y-1.5 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-slate-500 font-semibold">Started:</span>
                <span className="font-black text-slate-800">{startDisplay}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500 font-semibold">Slot:</span>
                <span className="font-bold text-slate-800 text-right">{slotDescription}</span>
              </div>
            </div>
          </div>

          {/* Progress Bar (Hourly) */}
          {!isDaily && !isTheka && (
            <div className="mt-3 pt-2.5 border-t border-slate-200/70">
              <div className="flex justify-between items-center text-[10px] font-bold mb-1">
                <span className="text-slate-500">{allStopped ? `Worked ${elapsedMinutes}m of ${durationMinutes}m` : `${elapsedMinutes}m / ${durationMinutes}m elapsed`}</span>
                {allStopped ? (
                  <span className="text-slate-600 font-black">Stopped</span>
                ) : isOvertime ? (
                  <span className="text-rose-600 font-black animate-pulse flex items-center gap-1">
                    <FiAlertTriangle size={11} /> Overtime (+{overtimeMinutes}m)
                  </span>
                ) : (
                  <span className="text-emerald-700 font-black">
                    {Math.max(0, durationMinutes - elapsedMinutes)}m remaining
                  </span>
                )}
              </div>
              <div className="w-full bg-slate-200 rounded-full h-2.5 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-500 ${
                    isOvertime
                      ? 'bg-rose-500'
                      : 'bg-gradient-to-r from-emerald-500 to-teal-500'
                  }`}
                  style={{ width: `${Math.min(100, Math.max(5, progressPercent))}%` }}
                />
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ── Each worker's own time (bookings with more than one worker) ── */}
      <WorkerTimesList workers={workers} isDaily={isDaily} />

      {/* ── HOURLY / DAILY, stopped early: optionally pay the full booked time ── */}
      <PayFullTimeCard requestId={trackingData?.requestId} workers={workers} isDaily={isDaily} onChanged={onChanged} />

      {/* ── A worker's report to support: the farmer's reply ── */}
      {workers.filter(w => w.workerReport).map(w => (
        <WorkerReportCard key={`report-${w.assignmentId}`} requestId={trackingData?.requestId} worker={w} onChanged={onChanged} />
      ))}

      {/* ── Resume: one control per stopped worker ── */}
      {workers.filter(w => w.resume).map(w => (
        <div key={`resume-${w.assignmentId}`} className="space-y-1">
          {multiWorker && <p className="text-[11px] font-black text-slate-600">{w.workerName || 'Worker'}</p>}
          <ResumeControls
            resume={w.resume}
            side="farmer"
            otherName={w.workerName}
            onRequest={() => workerBookingService.requestResume(trackingData?.requestId, w.assignmentId)}
            onRespond={(accept) => workerBookingService.respondResume(trackingData?.requestId, w.assignmentId, accept)}
            onChanged={onChanged}
          />
        </div>
      ))}

      {/* ── Next Step: End OTP Card ── */}
      {workerWithEndOtp?.completionOtp ? (
        // STATE B: Worker has stopped work → OTP is ready to share
        showEndOtpCard ? (
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            className="bg-gradient-to-r from-emerald-50 to-teal-50 border-2 border-emerald-400 rounded-2xl p-4 sm:p-5 shadow-sm space-y-3"
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0 shadow-md shadow-emerald-600/20">
                  <FiKey className="w-5 h-5" />
                </div>
                <div>
                  <span className="text-[10px] font-black uppercase tracking-wider text-emerald-800 bg-emerald-200/70 px-2 py-0.5 rounded-md">
                    {workerWithEndOtp.workerName || 'Worker'} stopped work
                  </span>
                  <h4 className="text-sm font-black text-slate-900 mt-0.5">
                    Farmer Completion OTP
                  </h4>
                </div>
              </div>
              <span className="text-xs font-bold text-emerald-700">
                Only share after inspecting work
              </span>
            </div>

            <p className="text-xs text-slate-600 font-medium">
              Inspect the work done by <strong className="text-slate-800">{workerWithEndOtp.workerName}</strong>. If satisfied, share this 4-digit End OTP to release payment and complete the job:
            </p>

            <div className="bg-white rounded-2xl p-3 sm:p-4 border-2 border-emerald-300 flex items-center justify-between gap-3 shadow-xs">
              <div className="flex items-center gap-2">
                {String(workerWithEndOtp.completionOtp).split('').map((digit, i) => (
                  <div
                    key={i}
                    className="w-10 h-12 sm:w-12 sm:h-14 rounded-xl bg-emerald-50 border-2 border-emerald-300 text-emerald-900 font-mono font-black text-2xl flex items-center justify-center shadow-xs"
                  >
                    {digit}
                  </div>
                ))}
              </div>

              <button
                type="button"
                onClick={() => handleCopyEndOtp(workerWithEndOtp.completionOtp)}
                className="px-3.5 py-2.5 bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white font-bold text-xs rounded-xl flex items-center gap-1.5 shadow-sm transition-all"
              >
                <FiCopy size={14} />
                <span>Copy Code</span>
              </button>
            </div>
          </motion.div>
        ) : null
      ) : (
        // STATE A: Worker is actively working → Informative reassurance card
        showNextStepTip ? (
          <div className="bg-slate-50 border border-slate-200/90 rounded-2xl p-4 flex items-start gap-3.5">
            <div className="w-9 h-9 rounded-xl bg-amber-100 text-amber-800 flex items-center justify-center shrink-0 mt-0.5 font-bold shadow-xs">
              <FiInfo className="w-5 h-5 text-amber-700" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-xs font-black uppercase tracking-wider text-slate-700 mb-0.5 flex items-center gap-1.5">
                <span>Next Step: End OTP Verification</span>
              </p>
              <p className="text-xs text-slate-600 font-medium leading-relaxed">
                When <strong className="text-slate-900">{workerNamesDisplay}</strong> finishes and taps <em>"Stop Work"</em> on their phone, your 4-digit End OTP will automatically appear right here for verification and completion.
              </p>
            </div>
          </div>
        ) : null
      )}

      {/* ── Extend Time Action Button: only in the last 10 minutes of the booked time (and after, while work goes on) ── */}
      {onOpenExtensionModal && !isTheka && (
        <div className="pt-1">
          <button
            type="button"
            onClick={extensionOpen ? onOpenExtensionModal : undefined}
            disabled={!extensionOpen}
            className={`w-full px-4 py-3 rounded-2xl transition-all flex items-center gap-3 text-left ${
              extensionOpen
                ? 'bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white shadow-md shadow-emerald-600/20 active:scale-98'
                : 'bg-slate-100 text-slate-400 border border-slate-200 cursor-not-allowed'
            }`}
          >
            <span className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${extensionOpen ? 'bg-white/20' : 'bg-white'}`}>
              <FiClock className="w-4 h-4" />
            </span>
            <span className="flex-1 min-w-0">
              <span className="block text-sm font-black leading-snug">Extend Booking</span>
              <span className="block text-[11px] font-semibold leading-snug opacity-80">Need more time? Add 30 min or 1 hour</span>
            </span>
            <FiChevronRight className="w-4 h-4 shrink-0" />
          </button>
          {!extensionOpen && (
            <p className="text-[11px] text-slate-500 font-medium text-center mt-1.5">
              Available in the last {EXTENSION_WINDOW_MINUTES} minutes of the booking{extensionOpensInMinutes ? ` (in about ${workLength({ minutes: extensionOpensInMinutes })})` : ''}.
            </p>
          )}
        </div>
      )}
    </div>
  );
};

export default ActiveWorkMonitoringHub;
