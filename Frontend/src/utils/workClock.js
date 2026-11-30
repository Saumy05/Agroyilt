/**
 * One worker's work clock, worked out the same way on the worker's screen and the farmer's screen (and as the server prices
 * HOURLY work): work = (stop or now) − start − break time. Break time = finished breaks + the break running now, and a running
 * break never counts past the day's allowance (the server resumes it by itself then).
 * Pass `now` from nowMs() (server-corrected), never Date.now().
 */
export const workClock = ({ startMs, stopMs = null, doneBreakMinutes = 0, breakStartMs = null, breakMaxMinutes = 60 }, now) => {
  if (!Number.isFinite(startMs)) return { workMs: 0, breakMs: 0, onBreak: false };
  const end = Number.isFinite(stopMs) ? stopMs : now;
  const doneMs = Math.max(0, Number(doneBreakMinutes) || 0) * 60000;
  const leftMs = Math.max(0, (Number(breakMaxMinutes) || 60) * 60000 - doneMs);
  const running = Number.isFinite(breakStartMs) && !Number.isFinite(stopMs) ? Math.max(0, end - breakStartMs) : 0;
  const runningMs = Math.min(leftMs, running);
  const breakMs = doneMs + runningMs;
  return {
    workMs: Math.max(0, end - startMs - breakMs),
    breakMs,
    onBreak: runningMs > 0 && running < leftMs
  };
};

/** 4521000 ms -> "01:15:21" */
export const fmtClock = (ms) => {
  const totalSecs = Math.floor(Math.max(0, ms) / 1000);
  const hours = String(Math.floor(totalSecs / 3600)).padStart(2, '0');
  const mins = String(Math.floor((totalSecs % 3600) / 60)).padStart(2, '0');
  const secs = String(totalSecs % 60).padStart(2, '0');
  return `${hours}:${mins}:${secs}`;
};

/** A date-ish value as epoch ms, or null */
export const toMs = (v) => {
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
};

/**
 * The clock inputs of one worker row from the farmer's tracking data (one entry of trackingData.workers).
 * The server already sends the day's break view (breakStatus / breakStartedAt / breakDurationMinutes / breakMaxMinutes).
 */
export const trackingWorkerClockInput = (w) => {
  const js = (w.journeyStatus || '').toUpperCase();
  const stopped = js === 'WORK_SUBMITTED' || js === 'COMPLETED' || (w.workStatus || '').toUpperCase() === 'SUBMITTED';
  return {
    startMs: toMs(w.workStartedAt || w.otpVerifiedAt),
    stopMs: stopped ? toMs(w.workSubmittedAt || w.completedAt) : null,
    doneBreakMinutes: Number(w.breakDurationMinutes) || 0,
    breakStartMs: w.breakStatus === 'ON_BREAK' ? toMs(w.breakStartedAt) : null,
    breakMaxMinutes: Number(w.breakMaxMinutes) || 60
  };
};
