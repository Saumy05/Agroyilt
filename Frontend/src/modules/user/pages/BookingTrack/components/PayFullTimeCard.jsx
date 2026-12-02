import React, { useState } from 'react';
import { FiHeart, FiCheckCircle } from 'react-icons/fi';
import workerBookingService from '../../../../../services/workerBookingService';
import { toastManager } from '../../../../../utils/toastManager';
import { confirmAction } from '../../../../../utils/confirmAction';
import { workLength, rupees } from '../../../../../utils/workerPayment';

/**
 * HOURLY and DAILY (today), after a worker taps Stop Work and before the End OTP: the farmer may pay that worker for the full
 * booked time instead of the time worked. Optional; it only ever raises the pay, and the app commission is taken as normal.
 * The amounts come from the server (fullTimeOption), so they are the same numbers the bill, the cash and the refund use.
 */
const PayFullTimeCard = ({ requestId, workers = [], isDaily = false, onChanged }) => {
  const [busy, setBusy] = useState(null);
  const rows = workers.filter(w => w.payFullTime && (w.payFullTime.available || w.payFullTime.chosen));
  if (!requestId || rows.length === 0) return null;
  const open = rows.filter(w => w.payFullTime.available);

  const extraText = (opts) => {
    const total = opts.reduce((s, o) => s + (Number(o.extraAmount) || 0), 0);
    const cash = opts.some(o => o.isCash);
    return cash ? `${rupees(total)} more to pay in cash` : `${rupees(total)} less refund to your wallet`;
  };

  const pay = async (list) => {
    const names = list.map(w => w.workerName || 'the worker').join(', ');
    const ok = await confirmAction(
      `${names} will be paid for the full booked time instead of the time worked. That is ${extraText(list.map(w => w.payFullTime))}. This cannot be undone.`,
      { title: 'Pay the full booked time?', confirmLabel: 'Yes, pay full', cancelLabel: 'Not now', type: 'info' }
    );
    if (!ok) return;
    setBusy(list.length > 1 ? 'all' : list[0].assignmentId);
    let failed = 0;
    for (const w of list) {
      try {
        const res = await workerBookingService.payFullTime(requestId, w.assignmentId);
        if (!res?.success) { failed++; toastManager.error(res?.message || 'Could not update the pay'); }
      } catch (err) {
        failed++;
        toastManager.error(err.response?.data?.message || 'Could not update the pay');
      }
    }
    setBusy(null);
    if (failed < list.length) toastManager.success(list.length - failed > 1 ? 'The workers are paid for the full booked time.' : 'The worker is paid for the full booked time.');
    if (onChanged) onChanged();
  };

  return (
    <div className="rounded-2xl border border-emerald-200 bg-emerald-50/60 p-4 space-y-3">
      <div className="flex items-start gap-2.5">
        <FiHeart className="w-4 h-4 text-emerald-600 mt-0.5 shrink-0" />
        <div>
          <p className="text-sm font-black text-slate-900">{isDaily ? 'Stopped before a full day' : 'Stopped before the booked time'}</p>
          <p className="text-[11px] text-slate-600 mt-0.5">
            You pay only for the time worked. If you are happy with the work, you can choose to pay the full booked time.
          </p>
        </div>
      </div>

      <ul className="space-y-2">
        {rows.map(w => {
          const o = w.payFullTime;
          return (
            <li key={w.assignmentId} className="bg-white rounded-xl border border-emerald-100 px-3 py-2.5 flex items-center gap-3">
              <div className="flex-1 min-w-0">
                <p className="text-sm font-bold text-slate-900 truncate">{w.workerName || 'Worker'}</p>
                <p className="text-[11px] text-slate-500">
                  Worked {workLength({ minutes: o.workedMinutes })} of {workLength({ minutes: o.bookedMinutes })}
                </p>
              </div>
              {o.chosen ? (
                <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700">
                  <FiCheckCircle className="w-3.5 h-3.5" /> Paying full time
                </span>
              ) : (
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => pay([w])}
                  className="shrink-0 px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-black active:scale-95 transition-all"
                >
                  {busy === w.assignmentId ? 'Updating…' : `Pay full (+${rupees(o.extraAmount)})`}
                </button>
              )}
            </li>
          );
        })}
      </ul>

      {open.length > 1 && (
        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={() => pay(open)}
          className="w-full py-2 rounded-xl border border-emerald-600 text-emerald-700 hover:bg-emerald-100 disabled:opacity-50 text-xs font-black transition-all"
        >
          {busy === 'all' ? 'Updating…' : `Pay full time for all ${open.length} (${extraText(open.map(w => w.payFullTime))})`}
        </button>
      )}
      <p className="text-[10px] text-slate-500">The app's normal commission applies to the worker's pay.</p>
    </div>
  );
};

export default PayFullTimeCard;
