import React, { useEffect, useMemo, useState } from 'react';
import { FiUser } from 'react-icons/fi';
import { nowMs } from '../../../../../utils/serverClock';
import { workClock, fmtClock, trackingWorkerClockInput } from '../../../../../utils/workClock';
import { getAppLocale } from '../../../../../utils/languageUtils';

const clockTime = (ms) => (ms ? new Date(ms).toLocaleTimeString(getAppLocale(), { hour: '2-digit', minute: '2-digit', hour12: true }) : '');

/**
 * Each worker's own work time, for a booking with more than one worker. Every row counts from that worker's own Start OTP and
 * leaves out that worker's own breaks, so it shows exactly what the worker sees on their phone (utils/workClock).
 */
const WorkerTimesList = ({ workers = [], isDaily = false }) => {
  const rows = useMemo(() => workers
    .filter(w => !w.isDecreased && (w.journeyStatus || '').toUpperCase() !== 'CANCELLED')
    .map(w => ({ w, input: trackingWorkerClockInput(w) })), [workers]);

  const anyRunning = rows.some(r => r.input.startMs && !r.input.stopMs);
  const [now, setNow] = useState(() => nowMs());
  useEffect(() => {
    const tick = () => {
      const next = nowMs();
      setNow(prev => {
        const changed = rows.some(r => {
          const a = workClock(r.input, next);
          const b = workClock(r.input, prev);
          return Math.floor(a.workMs / 1000) !== Math.floor(b.workMs / 1000) ||
            Math.floor(a.breakMs / 1000) !== Math.floor(b.breakMs / 1000);
        });
        return changed ? next : prev;
      });
    };
    const t0 = setTimeout(tick, 0);
    if (!anyRunning) return () => clearTimeout(t0);
    const t = setInterval(tick, 500);
    return () => {
      clearTimeout(t0);
      clearInterval(t);
    };
  }, [anyRunning, rows]);

  if (rows.length < 2) return null;

  return (
    <div className="rounded-2xl border border-slate-200/80 bg-white overflow-hidden">
      <p className="px-4 pt-3 pb-2 text-[11px] font-black uppercase tracking-wider text-slate-500">Each worker's time</p>
      <ul className="divide-y divide-slate-100">
        {rows.map(({ w, input }) => {
          const started = Boolean(input.startMs);
          const stopped = started && Boolean(input.stopMs);
          const c = workClock(input, now);
          const status = !started
            ? { text: isDaily ? 'Not started today' : 'Not started yet', cls: 'bg-slate-100 text-slate-600' }
            : stopped
              ? { text: `Stopped ${clockTime(input.stopMs)}`, cls: 'bg-slate-200 text-slate-700' }
              : c.onBreak
                ? { text: 'On break', cls: 'bg-amber-100 text-amber-800' }
                : { text: 'Working', cls: 'bg-emerald-100 text-emerald-800' };
          return (
            <li key={w.assignmentId || w.workerId} className="px-4 py-2.5 flex items-center gap-3">
              <div className="w-8 h-8 rounded-full bg-slate-100 text-slate-500 flex items-center justify-center shrink-0 overflow-hidden">
                {w.profilePhoto ? <img src={w.profilePhoto} alt="" className="w-full h-full object-cover" /> : <FiUser className="w-4 h-4" />}
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-bold text-slate-900 truncate">{w.workerName || 'Worker'}</p>
                <p className="text-[11px] text-slate-500">
                  {started ? `Started ${clockTime(input.startMs)}` : '—'}
                  {c.breakMs > 0 ? ` · ☕ break ${fmtClock(c.breakMs)}` : ''}
                </p>
              </div>
              <div className="text-right shrink-0">
                <p className="font-mono font-black text-slate-900 text-sm">{started ? fmtClock(c.workMs) : '--:--:--'}</p>
                <span className={`inline-block mt-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded ${status.cls}`}>{status.text}</span>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
};

export default WorkerTimesList;
