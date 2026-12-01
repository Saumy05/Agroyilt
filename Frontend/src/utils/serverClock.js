/**
 * The work and break timers count from times the SERVER recorded, but the phone's own clock can be minutes off. Every payload that
 * carries `serverTime` calls syncServerClock, and the timers read nowMs() instead of Date.now(), so the worker, the farmer and the
 * admin all see the same seconds.
 */
let offsetMs = 0;
let hasSynced = false;
let lastSyncedServerMs = -Infinity;
const JITTER_THRESHOLD_MS = 1500;

/**
 * Sync the shared clock offset from a fresh server timestamp.
 * Ignores out-of-order/duplicate timestamps. Network delay only ever makes the measured offset too small, so a bigger
 * offset is always the better estimate and is taken at once (the clock only moves forward). A smaller one is taken only
 * when it is a real phone-clock change (>= 1500 ms), so slow responses never step running timers backwards.
 */
export const syncServerClock = (serverTime) => {
  const t = serverTime ? new Date(serverTime).getTime() : NaN;
  if (!Number.isFinite(t)) return;
  if (t <= lastSyncedServerMs) return;
  const nextOffset = t - Date.now();
  lastSyncedServerMs = t;
  if (!hasSynced || nextOffset > offsetMs || offsetMs - nextOffset >= JITTER_THRESHOLD_MS) {
    offsetMs = nextOffset;
    hasSynced = true;
  }
};

export const nowMs = () => Date.now() + offsetMs;

export const getServerOffsetMs = () => offsetMs;

/** Reset internal sync state (intended for unit tests). */
export const resetServerClockForTest = () => {
  offsetMs = 0;
  hasSynced = false;
  lastSyncedServerMs = -Infinity;
};

/** 83.5 minutes -> "1h 23m 30s"-style short text, for break and work totals */
export const fmtMinutesExact = (minutes) => {
  const totalSec = Math.max(0, Math.round((Number(minutes) || 0) * 60));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return s ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`;
};
