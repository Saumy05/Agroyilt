import React, { useEffect, useState } from 'react';
import { FiX, FiSearch, FiPhone, FiMapPin, FiStar } from 'react-icons/fi';
import workerService from '../services/workerService';
import { toastManager } from '../../../utils/toastManager';

// Admin picks a worker to ask for an open request. The worker still accepts in their app; the farmer still pays.
const AssignWorkerModal = ({ request, onClose, onAssigned }) => {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [notAssignable, setNotAssignable] = useState('');
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [all, setAll] = useState(false);
  const [sendingId, setSendingId] = useState(null);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(search), 350);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    workerService.getAssignCandidates(request._id, { all, search: debounced })
      .then((res) => {
        if (cancelled) return;
        setNotAssignable(res.assignable === false ? (res.message || 'This request cannot be assigned') : '');
        setRows(res.data || []);
      })
      .catch((e) => !cancelled && toastManager.error(e?.response?.data?.message || 'Failed to load workers'))
      .finally(() => !cancelled && setLoading(false));
    return () => { cancelled = true; };
  }, [request._id, all, debounced]);

  const assign = async (w) => {
    try {
      setSendingId(w._id);
      const res = await workerService.assignWorkerToRequest(request._id, w._id);
      if (res.success) {
        toastManager.success(res.message || 'Sent to worker');
        onAssigned?.();
      } else {
        toastManager.error(res.message || 'Could not assign');
      }
    } catch (e) {
      toastManager.error(e?.response?.data?.message || 'Could not assign');
    } finally {
      setSendingId(null);
    }
  };

  const stateLabel = (w) => {
    if (w.requestStatus === 'pending') return { text: 'Already asked, waiting', cls: 'bg-amber-50 text-amber-700 border-amber-200', action: 'Ask again' };
    if (w.requestStatus === 'rejected') return { text: 'Declined earlier', cls: 'bg-rose-50 text-rose-700 border-rose-200', action: 'Ask again' };
    if (w.requestStatus === 'accepted') return { text: 'Accepted', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200', action: null };
    return { text: null, cls: '', action: 'Assign' };
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-lg rounded-t-3xl sm:rounded-3xl max-h-[88vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 p-4 border-b border-slate-100">
          <div className="min-w-0">
            <h3 className="font-black text-slate-900 text-base">Assign a worker</h3>
            <p className="text-xs text-slate-500 truncate">{request.workTitle || request.workCategory}{request.bookingNumber ? ` · #${request.bookingNumber}` : ''}</p>
            <p className="text-[11px] text-slate-400 mt-0.5">The worker gets the request and must accept it. The farmer then selects and pays as usual.</p>
          </div>
          <button type="button" onClick={onClose} className="p-2 rounded-xl hover:bg-slate-100 text-slate-500" aria-label="Close"><FiX /></button>
        </div>

        <div className="p-3 space-y-2 border-b border-slate-100">
          <div className="relative">
            <FiSearch className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search worker name or phone"
              className="w-full pl-9 pr-3 py-2 text-sm rounded-xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-200"
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
            Show all workers, not only those with this skill
          </label>
        </div>

        <div className="overflow-y-auto p-3 space-y-2">
          {loading ? (
            <p className="text-center text-sm text-slate-500 py-8">Loading workers…</p>
          ) : notAssignable ? (
            <p className="text-center text-sm text-slate-600 py-8 px-4">{notAssignable}</p>
          ) : rows.length === 0 ? (
            <p className="text-center text-sm text-slate-500 py-8">No workers found. Try “Show all workers”.</p>
          ) : rows.map((w) => {
            const st = stateLabel(w);
            return (
              <div key={w._id} className="flex items-center gap-3 rounded-2xl border border-slate-200 p-3">
                <div className="min-w-0 flex-1">
                  <p className="font-bold text-slate-900 text-sm truncate">
                    {w.name}
                    {w.workerType === 'TEAM_LEADER' && <span className="ml-1.5 text-[10px] font-bold text-purple-700 bg-purple-50 rounded px-1.5 py-0.5">Team Leader</span>}
                  </p>
                  <p className="text-[11px] text-slate-500 flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-0.5">
                    <span className="flex items-center gap-1"><FiPhone size={10} />{w.phone}</span>
                    <span className="flex items-center gap-1"><FiMapPin size={10} />{w.distanceKm != null ? `${w.distanceKm} km away` : (w.area || 'Distance unknown')}</span>
                    {w.rating ? <span className="flex items-center gap-1"><FiStar size={10} />{Number(w.rating).toFixed(1)}</span> : null}
                  </p>
                  <div className="flex flex-wrap gap-1.5 mt-1.5">
                    <span className={`text-[10px] font-bold rounded-full px-2 py-0.5 border ${w.busy ? 'bg-rose-50 text-rose-700 border-rose-200' : 'bg-emerald-50 text-emerald-700 border-emerald-200'}`}>{w.busy ? 'Busy at that time' : 'Free'}</span>
                    <span className={`text-[10px] font-bold rounded-full px-2 py-0.5 border ${w.online ? 'bg-blue-50 text-blue-700 border-blue-200' : 'bg-slate-50 text-slate-500 border-slate-200'}`}>{w.online ? 'Online' : 'Offline'}</span>
                    {st.text && <span className={`text-[10px] font-bold rounded-full px-2 py-0.5 border ${st.cls}`}>{st.text}</span>}
                  </div>
                </div>
                {st.action && (
                  <button
                    type="button"
                    disabled={w.busy || sendingId === w._id}
                    onClick={() => assign(w)}
                    className="px-3 py-2 rounded-xl bg-blue-600 text-white text-xs font-bold disabled:opacity-40 disabled:cursor-not-allowed hover:bg-blue-700"
                  >
                    {sendingId === w._id ? 'Sending…' : st.action}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};

export default AssignWorkerModal;
