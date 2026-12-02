import React, { useState } from 'react';
import { FiAlertTriangle } from 'react-icons/fi';
import workerBookingService from '../../../../../services/workerBookingService';
import { toastManager } from '../../../../../utils/toastManager';
import { getAppLocale } from '../../../../../utils/languageUtils';

/** A worker reported that they could not get the End OTP: the farmer sends their side to support. */
const WorkerReportCard = ({ requestId, worker, onChanged }) => {
  const [note, setNote] = useState('');
  const [paidCash, setPaidCash] = useState(false);
  const [busy, setBusy] = useState(false);
  const report = worker.workerReport;
  if (!report) return null;

  const send = async () => {
    setBusy(true);
    try {
      const res = await workerBookingService.replyToReport(requestId, worker.assignmentId, { paidCash, note: note.trim() });
      toastManager.success(res?.message || 'Sent');
      if (onChanged) onChanged();
    } catch (err) {
      toastManager.error(err?.response?.data?.message || 'Could not send your reply');
    } finally {
      setBusy(false);
    }
  };

  const due = report.replyDueAt
    ? new Date(report.replyDueAt).toLocaleString(getAppLocale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : '';

  return (
    <div className="rounded-2xl border-2 border-amber-300 bg-amber-50 p-4 space-y-2.5">
      <p className="text-sm font-black text-amber-900 flex items-center gap-2">
        <FiAlertTriangle /> {report.automatic ? 'Support is checking this job' : `${worker.workerName || 'The worker'} reported a problem to support`}
      </p>
      <p className="text-xs text-amber-900">
        {report.automatic
          ? 'The job was not closed in the app.'
          : report.fullPayRefused
          ? 'They say you promised full payment and then refused.'
          : 'They say the work was stopped but they could not get the End OTP.'}
        {' '}If the work is done and paid, you can still give the End OTP.
      </p>
      {report.replied ? (
        <p className="text-xs font-bold text-emerald-800">Your reply was sent. Support will decide.</p>
      ) : (
        <>
          <p className="text-[11px] text-amber-800">{due ? `Send your side by ${due}.` : 'Send your side.'}</p>
          {report.isCash && (
            <label className="flex items-center gap-2 text-xs font-bold text-slate-800">
              <input type="checkbox" checked={paidCash} onChange={(e) => setPaidCash(e.target.checked)} />
              I already paid the cash
            </label>
          )}
          <textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={2} placeholder="What happened?"
            className="w-full px-3 py-2 rounded-xl border border-amber-200 text-xs" />
          <button type="button" onClick={send} disabled={busy || (!paidCash && !note.trim())}
            className="w-full py-2.5 rounded-xl bg-amber-600 text-white text-xs font-black disabled:opacity-50">
            Send to support
          </button>
        </>
      )}
    </div>
  );
};

export default WorkerReportCard;
