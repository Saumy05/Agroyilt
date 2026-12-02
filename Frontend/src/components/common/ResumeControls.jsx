import React, { useState } from 'react';
import { FiPlayCircle } from 'react-icons/fi';
import { toastManager } from '../../utils/toastManager';
import { confirmAction } from '../../utils/confirmAction';

/**
 * Resume after Stop Work, for the farmer's and the worker's screens. One side asks, the other accepts (the server enforces it).
 * `resume` is the server's state: { canRequest, pending: { by, expiresAt } | null, lastDeclinedBy }, or null.
 */
const ResumeControls = ({ resume, side, otherName, onRequest, onRespond, onChanged }) => {
  const [busy, setBusy] = useState(false);
  if (!resume || (!resume.canRequest && !resume.pending)) return null;
  const other = otherName || (side === 'farmer' ? 'The worker' : 'The farmer');

  const run = async (fn) => {
    setBusy(true);
    try {
      const res = await fn();
      if (res?.success) toastManager.success(res.message);
      else toastManager.error(res?.message || 'Please try again');
    } catch (err) {
      toastManager.error(err?.response?.data?.message || 'Please try again');
    } finally {
      setBusy(false);
      if (onChanged) onChanged();
    }
  };

  const cashNote = resume.isCash
    ? (side === 'farmer'
      ? ' Cash booking: the amount can go up. If you already paid some cash, you pay only the rest.'
      : ' Cash booking: the amount can go up. Count any cash you already received.')
    : '';

  const ask = async () => {
    const ok = await confirmAction(
      `${other} will be asked. The work timer starts again only if they accept. The stopped time is not counted.${cashNote}`,
      { title: 'Resume the work?', confirmLabel: 'Send request', cancelLabel: 'Not now', type: 'info' }
    );
    if (ok) run(onRequest);
  };

  if (resume.pending && resume.pending.by !== side) {
    return (
      <div className="rounded-xl border-2 border-blue-300 bg-blue-50 p-3 space-y-2">
        <p className="text-xs font-black text-blue-900">{`${other} wants to resume the work.`}</p>
        <p className="text-[11px] text-blue-800">If you accept, the timer starts again. If not, the work stays stopped.</p>
        {cashNote && <p className="text-[11px] font-bold text-amber-800">{cashNote.trim()}</p>}
        <div className="flex gap-2">
          <button type="button" disabled={busy} onClick={() => run(() => onRespond(true))}
            className="flex-1 py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-black disabled:opacity-50">Yes, resume</button>
          <button type="button" disabled={busy} onClick={() => run(() => onRespond(false))}
            className="flex-1 py-2.5 rounded-xl bg-white border border-slate-300 text-slate-700 text-xs font-black disabled:opacity-50">No</button>
        </div>
      </div>
    );
  }

  if (resume.pending) {
    return <p className="text-xs font-bold text-center text-blue-900 bg-blue-50 border border-blue-200 rounded-xl p-3">{`Waiting for ${other} to accept the resume request.`}</p>;
  }

  return (
    <div className="space-y-1">
      {resume.lastDeclinedBy === side && <p className="text-[11px] text-center text-amber-800 font-bold">Your last resume request was not accepted.</p>}
      <button type="button" disabled={busy} onClick={ask}
        className="w-full py-2.5 rounded-xl border border-blue-300 bg-white text-blue-700 text-xs font-black flex items-center justify-center gap-1.5 disabled:opacity-50">
        <FiPlayCircle size={14} /> Resume work
      </button>
    </div>
  );
};

export default ResumeControls;
