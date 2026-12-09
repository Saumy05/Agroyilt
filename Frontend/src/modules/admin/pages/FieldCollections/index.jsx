import React, { useState, useEffect, useCallback, useRef } from 'react';
import { FiArrowLeft, FiCheckCircle, FiClock, FiDollarSign, FiCreditCard, FiUsers, FiMapPin, FiAlertTriangle } from 'react-icons/fi';
import { toastManager } from '../../../../utils/toastManager';
import authStorage from '../../../../utils/authStorage';
import Modal from '../../components/Modal';
import { getCollectionSummary, getCollectionLedger, markCashDeposited, startCashPayment, verifyCashPayment } from '../../services/fieldCollectionService';

const inr = (n) => `₹${(Number(n) || 0).toLocaleString('en-IN')}`;
const fmtDate = (d) => (d ? new Date(d).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '-');
const ROLE_LABEL = { USER: 'Farmer', WORKER: 'Worker', VENDOR: 'Vendor' };

const loadRazorpayScript = () => new Promise((resolve) => {
  if (window.Razorpay) return resolve(true);
  const script = document.createElement('script');
  script.src = 'https://checkout.razorpay.com/v1/checkout.js';
  script.onload = () => resolve(true);
  script.onerror = () => resolve(false);
  document.body.appendChild(script);
});

// "Cash held" status chip, shared by the table and the phone cards
const StatusChip = ({ r, isHeld }) => (
  r.paymentMethod === 'admin_qr'
    ? <span className="px-2 py-0.5 rounded-full text-xs bg-green-50 text-green-700 font-semibold" title="Paid by the Razorpay QR: Razorpay confirmed it and the money is already with the company.">QR paid · {r.adminPaymentReference || 'Razorpay'}</span>
    : r.paymentMethod === 'admin_online'
      ? <span className="px-2 py-0.5 rounded-full text-xs bg-gray-100 text-gray-600" title="Reference typed by the admin. Match it to the bank / UPI statement.">Online{r.adminPaymentReference ? ` · ref ${r.adminPaymentReference}` : ' · no ref'}</span>
      : isHeld(r)
        ? <span className="px-2 py-0.5 rounded-full text-xs bg-red-50 text-red-700 font-semibold">Cash held</span>
        : <span className="px-2 py-0.5 rounded-full text-xs bg-green-50 text-green-700 font-semibold">Handed over</span>
);

const Stat = ({ icon: Icon, label, value, tone = 'gray', hint }) => {
  const tones = { gray: 'bg-gray-50 text-gray-700', red: 'bg-red-50 text-red-700', green: 'bg-green-50 text-green-700', blue: 'bg-blue-50 text-blue-700' };
  return (
    <div className="bg-white border border-gray-100 rounded-2xl p-4 shadow-sm">
      <div className={`w-9 h-9 rounded-xl flex items-center justify-center mb-2 ${tones[tone]}`}><Icon className="w-4 h-4" /></div>
      <p className="text-xs text-gray-500">{label}</p>
      <p className="text-xl font-bold text-gray-900">{value}</p>
      {hint && <p className="text-[11px] text-gray-400 mt-0.5">{hint}</p>}
    </div>
  );
};

// A date box that says "Select date" while empty (an empty date input looks like a blank dropdown on Android)
const DateField = ({ value, onChange }) => (
  <div className="relative">
    <input type="date" value={value} onChange={onChange}
      className={`w-full min-w-[9rem] px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white focus:text-gray-900 ${value ? '' : 'text-transparent'}`} />
    {!value && <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">Select date</span>}
  </div>
);

// ── One admin's ledger ─────────────────────────────────────────────────────
const Ledger = ({ adminId, isSuper, onBack }) => {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [filters, setFilters] = useState({ method: '', deposit: '', from: '', to: '' });
  const [page, setPage] = useState(1);
  const [picked, setPicked] = useState([]);
  const [askDeposit, setAskDeposit] = useState(false);
  const [form, setForm] = useState({ reference: '', note: '' });
  const [saving, setSaving] = useState(false);
  const [paying, setPaying] = useState(false);

  // silent = a background refresh: no spinner, no error toast, and the ticked rows stay ticked
  const load = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoading(true);
      const params = { page, limit: 25 };
      Object.entries(filters).forEach(([k, v]) => { if (v) params[k] = v; });
      setData(await getCollectionLedger(adminId, params));
      if (!silent) setPicked([]);
    } catch (e) {
      if (!silent) toastManager.error(e?.response?.data?.message || 'Failed to load collections');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [adminId, filters, page]);

  useEffect(() => { load(); }, [load]);

  // Keep the numbers fresh: when the tab comes back into view and every 30 seconds while it is open
  // (not while a payment or the "mark received" box is open, so nothing changes under the user's hands)
  const busyRef = useRef(false);
  busyRef.current = paying || saving || askDeposit;
  useEffect(() => {
    const refresh = () => { if (!document.hidden && !busyRef.current) load(true); };
    const timer = setInterval(refresh, 30000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', refresh); window.removeEventListener('focus', refresh); };
  }, [load]);
  const setFilter = (k, v) => { setPage(1); setFilters((f) => ({ ...f, [k]: v })); };

  const isHeld = (r) => r.paymentMethod === 'admin_cash' && r.depositStatus !== 'DEPOSITED';
  const heldRows = (data?.rows || []).filter(isHeld);
  const pickedTotal = heldRows.filter((r) => picked.includes(r._id)).reduce((s, r) => s + r.amount, 0);
  const depositTotal = picked.length ? pickedTotal : (data?.totals?.cashHeld || 0);

  const submitDeposit = async () => {
    try {
      setSaving(true);
      const res = await markCashDeposited(adminId, { feeIds: picked, reference: form.reference, note: form.note });
      toastManager.success(res.message || 'Marked as received');
      setAskDeposit(false);
      setForm({ reference: '', note: '' });
      load();
    } catch (e) {
      toastManager.error(e?.response?.data?.message || 'Failed to mark as received');
    } finally {
      setSaving(false);
    }
  };

  // The field admin pays the cash they hold to the company, online, from their own phone
  const payOnline = async () => {
    if (paying) return;
    setPaying(true);
    try {
      if (!(await loadRazorpayScript())) { toastManager.error('Payment could not open. Check your internet and try again.'); setPaying(false); return; }
      const init = (await startCashPayment()).data;
      const options = {
        key: import.meta.env.VITE_RAZORPAY_KEY_ID,
        amount: init.order.amount,
        currency: init.order.currency,
        name: 'AgroYilt',
        description: `Cash handover ₹${init.amount}`,
        order_id: init.order.id,
        handler: async (response) => {
          try {
            const res = await verifyCashPayment(response);
            toastManager.success(res.message || 'Payment received');
          } catch (e) {
            toastManager.error(e?.response?.data?.message || 'Payment done, but we could not confirm it yet. Refresh in a minute.');
          } finally {
            setPaying(false);
            load();
          }
        },
        ...(init.customer?.email ? { prefill: { email: init.customer.email, ...(init.customer.name ? { name: init.customer.name } : {}) } } : {}),
        theme: { color: '#2E7D32' },
        modal: { ondismiss: () => setPaying(false) }
      };
      const rzp = new window.Razorpay(options);
      rzp.on('payment.failed', (r) => { setPaying(false); toastManager.error(r?.error?.description || 'Payment failed. Please try again.'); });
      rzp.open();
    } catch (e) {
      toastManager.error(e?.response?.data?.message || 'Could not start the payment.');
      setPaying(false);
    }
  };

  const t = data?.totals;
  const cash = data?.cash;
  const atLimit = cash?.limit > 0 && cash.held >= cash.limit;
  const nearLimit = cash?.limit > 0 && !atLimit && cash.held >= cash.limit * 0.8;
  return (
    <div className="space-y-5">
      {onBack && (
        <button onClick={onBack} className="inline-flex items-center gap-1.5 text-sm text-gray-600 hover:text-gray-900"><FiArrowLeft /> All collectors</button>
      )}
      <div>
        <h1 className="text-2xl font-bold text-gray-800">{isSuper ? (data?.admin?.name || 'Collections') : 'My collections'}</h1>
        <p className="text-sm text-gray-500">
          <span translate="no">{data?.admin?.email}{data?.admin ? ` · ${data.admin.subDistrictName || data.admin.districtName || data.admin.stateName || 'All areas'}` : ''}</span>
        </p>
        {cash?.limit > 0 && (
          <p className="text-xs text-gray-500 mt-1">
            Cash limit {inr(cash.limit)} ({cash.source === 'admin' ? 'set for this admin' : 'default for everyone'}). Holding {inr(cash.held)}.
          </p>
        )}
      </div>

      {!isSuper && (atLimit || nearLimit) && (
        <div className={`rounded-2xl border p-4 flex items-start gap-3 ${atLimit ? 'bg-red-50 border-red-200 text-red-800' : 'bg-amber-50 border-amber-200 text-amber-800'}`}>
          <FiAlertTriangle className="w-5 h-5 mt-0.5 shrink-0" />
          <p className="text-sm">
            {atLimit
              ? `You are holding ${inr(cash.held)} cash and your limit is ${inr(cash.limit)}. You cannot take any more registration fee in cash. Pay the cash online below first (or take the fee through the payment QR).`
              : `You are holding ${inr(cash.held)} of your ${inr(cash.limit)} cash limit. Pay the cash online soon so you can keep taking cash.`}
          </p>
        </div>
      )}

      {t && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <Stat icon={FiDollarSign} label="Total collected" value={inr(t.total)} hint={`${t.count} registrations`} tone="blue" />
          <Stat icon={FiClock} label="Cash held" value={inr(t.cashHeld)} hint="Not yet given to the company" tone={t.cashHeld > 0 ? 'red' : 'gray'} />
          <Stat icon={FiCheckCircle} label="Cash handed over" value={inr(t.cashDeposited)} tone="green" />
          <Stat icon={FiCreditCard} label="Paid online" value={inr(t.onlineTotal)} hint="Fees paid by QR or online" />
        </div>
      )}

      {!isSuper && t?.cashHeld > 0 && (
        <button onClick={payOnline} disabled={paying}
          className="w-full sm:w-auto px-5 py-3 bg-green-600 hover:bg-green-700 disabled:opacity-60 text-white text-sm font-bold rounded-xl shadow-sm">
          {paying ? 'Opening payment…' : `Pay ${inr(t.cashHeld)} to the company online`}
        </button>
      )}

      <div className="bg-white border border-gray-100 rounded-2xl p-4 shadow-sm grid grid-cols-2 sm:flex sm:flex-wrap items-end gap-3">
        <div className="min-w-0">
          <label className="block text-[11px] font-semibold text-gray-500 uppercase mb-1">Paid by</label>
          <select value={filters.method} onChange={(e) => setFilter('method', e.target.value)} className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white">
            <option value="">Cash and online</option><option value="cash">Cash</option><option value="online">Online</option>
          </select>
        </div>
        <div className="min-w-0">
          <label className="block text-[11px] font-semibold text-gray-500 uppercase mb-1">Cash status</label>
          <select value={filters.deposit} onChange={(e) => setFilter('deposit', e.target.value)} className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white">
            <option value="">All</option><option value="held">Held</option><option value="deposited">Handed over</option>
          </select>
        </div>
        <div className="min-w-0">
          <label className="block text-[11px] font-semibold text-gray-500 uppercase mb-1">From</label>
          <DateField value={filters.from} onChange={(e) => setFilter('from', e.target.value)} />
        </div>
        <div className="min-w-0">
          <label className="block text-[11px] font-semibold text-gray-500 uppercase mb-1">To</label>
          <DateField value={filters.to} onChange={(e) => setFilter('to', e.target.value)} />
        </div>
        {isSuper && t?.cashHeld > 0 && (
          <button onClick={() => setAskDeposit(true)} className="col-span-2 sm:col-span-1 sm:ml-auto px-4 py-2 bg-green-600 hover:bg-green-700 text-white text-sm font-semibold rounded-xl">
            Mark cash received ({inr(depositTotal)}{picked.length ? `, ${picked.length} selected` : ', all held'})
          </button>
        )}
      </div>

      <div className="md:hidden space-y-2">
        {loading && <p className="text-center text-gray-400 text-sm py-6">Loading…</p>}
        {!loading && !(data?.rows || []).length && <p className="bg-white border border-gray-100 rounded-2xl text-center text-gray-400 text-sm py-8">No fees collected yet.</p>}
        {!loading && (data?.rows || []).map((r) => (
          <div key={r._id} className="bg-white border border-gray-100 rounded-2xl shadow-sm p-3.5">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="font-semibold text-gray-800 truncate" translate="no">{r.businessName || r.payerName || '-'}</p>
                <p className="text-xs text-gray-400" translate="no">{r.payerPhone}</p>
              </div>
              <p className="font-bold text-gray-900">{inr(r.amount)}</p>
            </div>
            <div className="flex items-center justify-between gap-2 mt-2 text-xs text-gray-500">
              <span>{ROLE_LABEL[r.role] || r.role} · {r.paymentMethod === 'admin_cash' ? 'Cash' : 'Online'} · {fmtDate(r.paidAt)}</span>
            </div>
            <div className="flex items-center gap-2 mt-2">
              {isSuper && isHeld(r) && <input type="checkbox" checked={picked.includes(r._id)} onChange={(e) => setPicked((p) => e.target.checked ? [...p, r._id] : p.filter((x) => x !== r._id))} />}
              <StatusChip r={r} isHeld={isHeld} />
            </div>
          </div>
        ))}
      </div>

      <div className="hidden md:block bg-white border border-gray-100 rounded-2xl shadow-sm overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-xs text-gray-500 uppercase">
            <tr>
              {isSuper && <th className="px-4 py-3 w-8"></th>}
              <th className="px-4 py-3 text-left">Date</th><th className="px-4 py-3 text-left">Person</th><th className="px-4 py-3 text-left">Type</th>
              <th className="px-4 py-3 text-right">Fee</th><th className="px-4 py-3 text-left">Paid by</th><th className="px-4 py-3 text-left">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-50">
            {loading && <tr><td colSpan={7} className="px-4 py-10 text-center text-gray-400">Loading…</td></tr>}
            {!loading && !(data?.rows || []).length && <tr><td colSpan={7} className="px-4 py-10 text-center text-gray-400">No fees collected yet.</td></tr>}
            {!loading && (data?.rows || []).map((r) => (
              <tr key={r._id} className="hover:bg-gray-50/60">
                {isSuper && (
                  <td className="px-4 py-3">
                    {isHeld(r) && <input type="checkbox" checked={picked.includes(r._id)} onChange={(e) => setPicked((p) => e.target.checked ? [...p, r._id] : p.filter((x) => x !== r._id))} />}
                  </td>
                )}
                <td className="px-4 py-3 whitespace-nowrap text-gray-600">{fmtDate(r.paidAt)}</td>
                <td className="px-4 py-3"><p className="font-medium text-gray-800" translate="no">{r.businessName || r.payerName || '-'}</p><p className="text-xs text-gray-400" translate="no">{r.payerPhone}</p></td>
                <td className="px-4 py-3">{ROLE_LABEL[r.role] || r.role}</td>
                <td className="px-4 py-3 text-right font-semibold">{inr(r.amount)}</td>
                <td className="px-4 py-3">{r.paymentMethod === 'admin_cash' ? 'Cash' : 'Online'}</td>
                <td className="px-4 py-3"><StatusChip r={r} isHeld={isHeld} /></td>
              </tr>
            ))}
          </tbody>
        </table>
        {data?.pagination?.pages > 1 && (
          <div className="flex items-center justify-between p-3 border-t border-gray-100 text-sm">
            <span className="text-gray-500">Page {data.pagination.page} of {data.pagination.pages}</span>
            <div className="flex gap-2">
              <button disabled={page <= 1} onClick={() => setPage((p) => p - 1)} className="px-3 py-1.5 border rounded-lg disabled:opacity-40">Previous</button>
              <button disabled={page >= data.pagination.pages} onClick={() => setPage((p) => p + 1)} className="px-3 py-1.5 border rounded-lg disabled:opacity-40">Next</button>
            </div>
          </div>
        )}
      </div>

      <div className="bg-white border border-gray-100 rounded-2xl shadow-sm p-4">
        <h2 className="text-sm font-bold text-gray-800 mb-3">Cash handed over (history)</h2>
        {!(data?.deposits || []).length ? <p className="text-sm text-gray-400">Nothing handed over yet.</p> : (
          <div className="divide-y divide-gray-50">
            {data.deposits.map((d) => (
              <div key={d._id} className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-sm">
                <div>
                  <p className="font-semibold text-gray-800">{inr(d.amount)} <span className="font-normal text-gray-500">· {d.feeCount} fee{d.feeCount === 1 ? '' : 's'}</span></p>
                  <p className="text-xs text-gray-400 break-all">{d.method === 'online' ? 'Paid online · ' : ''}{d.reference ? `Ref ${d.reference} · ` : ''}{d.note || ''}</p>
                </div>
                <p className="text-xs text-gray-500">{fmtDate(d.receivedAt)}{d.receivedBy?.name ? ` · received by ${d.receivedBy.name}` : ''}</p>
              </div>
            ))}
          </div>
        )}
      </div>

      <Modal isOpen={askDeposit} onClose={() => !saving && setAskDeposit(false)} title="Mark cash as received" size="sm">
        <div className="space-y-4">
          <p className="text-sm text-gray-600">
            Confirm you have received <b>{inr(depositTotal)}</b> in cash from <b>{data?.admin?.name}</b>
            {picked.length ? ` for the ${picked.length} selected fee${picked.length > 1 ? 's' : ''}` : ' for all the cash they hold'}.
          </p>
          <input value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} maxLength={120} placeholder="Bank / UPI reference or receipt no. (optional)" className="w-full px-4 py-2.5 border border-gray-200 rounded-xl text-sm" />
          <input value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} maxLength={300} placeholder="Note (optional)" className="w-full px-4 py-2.5 border border-gray-200 rounded-xl text-sm" />
          <div className="flex justify-end gap-2">
            <button disabled={saving} onClick={() => setAskDeposit(false)} className="px-4 py-2 text-sm border border-gray-200 rounded-xl">Cancel</button>
            <button disabled={saving} onClick={submitDeposit} className="px-4 py-2 text-sm bg-green-600 text-white font-semibold rounded-xl disabled:opacity-60">{saving ? 'Saving…' : 'Yes, received'}</button>
          </div>
        </div>
      </Modal>
    </div>
  );
};

// ── Page: super admin sees everyone, others see only their own ─────────────
export default function FieldCollections() {
  const isSuper = (authStorage.getUserData('admin') || {}).role === 'super_admin';
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(isSuper);
  const [openId, setOpenId] = useState(null);

  const loadSummary = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoading(true);
      setSummary(await getCollectionSummary());
    } catch (e) {
      if (!silent) toastManager.error(e?.response?.data?.message || 'Failed to load collections');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);
  useEffect(() => { if (isSuper && !openId) loadSummary(); }, [isSuper, openId, loadSummary]);
  useEffect(() => {
    if (!isSuper || openId) return undefined;
    const refresh = () => { if (!document.hidden) loadSummary(true); };
    const timer = setInterval(refresh, 30000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', refresh); window.removeEventListener('focus', refresh); };
  }, [isSuper, openId, loadSummary]);

  if (!isSuper) return <Ledger adminId="me" isSuper={false} />;
  if (openId) return <Ledger adminId={openId} isSuper onBack={() => setOpenId(null)} />;

  const t = summary?.totals;
  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold text-gray-800">Field Collections</h1>
        <p className="text-sm text-gray-500">Registration fees collected by Site Managers and other admins while adding farmers, workers and vendors. Cash must be handed over; mark it received here.</p>
      </div>
      {t && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <Stat icon={FiDollarSign} label="Total collected" value={inr(t.collected)} tone="blue" />
          <Stat icon={FiClock} label="Cash held by admins" value={inr(t.cashHeld)} tone={t.cashHeld > 0 ? 'red' : 'gray'} hint="Waiting to be handed over" />
          <Stat icon={FiCheckCircle} label="Cash handed over" value={inr(t.cashDeposited)} tone="green" />
          <Stat icon={FiCreditCard} label="Paid online" value={inr(t.online)} />
        </div>
      )}
      <div className="bg-white border border-gray-100 rounded-2xl shadow-sm overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-xs text-gray-500 uppercase">
            <tr>
              <th className="px-4 py-3 text-left">Admin</th><th className="px-4 py-3 text-left">Area</th><th className="px-4 py-3 text-right">Registrations</th>
              <th className="px-4 py-3 text-right">Collected</th><th className="px-4 py-3 text-right">Cash held</th><th className="px-4 py-3 text-right">Limit</th><th className="px-4 py-3 text-right">Handed over</th><th className="px-4 py-3 text-left">Last fee</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-50">
            {loading && <tr><td colSpan={8} className="px-4 py-10 text-center text-gray-400">Loading…</td></tr>}
            {!loading && !(summary?.data || []).length && <tr><td colSpan={8} className="px-4 py-10 text-center text-gray-400">No admin has collected a registration fee yet.</td></tr>}
            {!loading && (summary?.data || []).map((r) => (
              <tr key={r.adminId} onClick={() => setOpenId(r.adminId)} className="hover:bg-gray-50 cursor-pointer">
                <td className="px-4 py-3"><p className="font-medium text-gray-800">{r.name}{!r.isActive && <span className="ml-2 text-[10px] text-gray-400">(inactive)</span>}</p><p className="text-xs text-gray-400">{r.email}</p></td>
                <td className="px-4 py-3 text-gray-600"><span className="inline-flex items-center gap-1"><FiMapPin className="w-3 h-3" />{r.area || 'All areas'}</span></td>
                <td className="px-4 py-3 text-right"><span className="inline-flex items-center gap-1"><FiUsers className="w-3 h-3 text-gray-400" />{r.count}</span></td>
                <td className="px-4 py-3 text-right font-semibold">{inr(r.total)}</td>
                <td className={`px-4 py-3 text-right font-bold ${r.cashHeld > 0 ? 'text-red-600' : 'text-gray-400'}`}>{inr(r.cashHeld)}{r.overLimit && <span className="ml-1.5 px-1.5 py-0.5 rounded bg-red-100 text-red-700 text-[10px] font-semibold">AT LIMIT</span>}</td>
                <td className="px-4 py-3 text-right text-gray-500">{r.cashLimit > 0 ? <>{inr(r.cashLimit)}{r.cashLimitIsOwn && <span className="ml-1 text-[10px] text-blue-600">own</span>}</> : 'No limit'}</td>
                <td className="px-4 py-3 text-right text-green-700">{inr(r.cashDeposited)}</td>
                <td className="px-4 py-3 text-gray-500 whitespace-nowrap">{fmtDate(r.lastCollectedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
