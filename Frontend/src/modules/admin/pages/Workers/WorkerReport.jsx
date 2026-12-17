import React, { useState, useEffect, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { FiArrowLeft, FiDownload } from 'react-icons/fi';
import toast from 'react-hot-toast';
import workerService from '../../services/workerService';
import LogoLoader from '../../../../components/common/LogoLoader';
import { exportToCSV, formatDateIndian } from '../../../../utils/csvExport';

const money = (n) => (n === null || n === undefined ? '—' : `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`);
const label = (s) => String(s || '').replace(/_/g, ' ').toLowerCase();

const Card = ({ title, value, note }) => (
  <div className="bg-white border border-slate-200 rounded-2xl p-4">
    <p className="text-[11px] font-bold uppercase text-slate-400">{title}</p>
    <p className="text-xl font-black text-slate-800 mt-1">{value}</p>
    {note && <p className="text-xs text-slate-500 mt-0.5">{note}</p>}
  </div>
);

const Table = ({ title, columns, rows, empty, onDownload }) => (
  <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
    <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100">
      <h3 className="font-black text-sm text-slate-800">{title} ({rows.length})</h3>
      {rows.length > 0 && (
        <button type="button" onClick={onDownload} className="flex items-center gap-1.5 text-xs font-bold text-blue-600 hover:text-blue-800">
          <FiDownload size={13} /> Download CSV
        </button>
      )}
    </div>
    {rows.length === 0 ? (
      <p className="p-6 text-center text-sm text-slate-400">{empty}</p>
    ) : (
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 text-slate-500 text-left">
            <tr>{columns.map(c => <th key={c.label} className="px-3 py-2 font-bold whitespace-nowrap">{c.label}</th>)}</tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map(row => (
              <tr key={row.id}>
                {columns.map(c => <td key={c.label} className="px-3 py-2 align-top text-slate-700">{c.render(row)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )}
  </div>
);

const jobColumns = [
  { label: 'Date', render: j => formatDateIndian(j.date) },
  { label: 'Farmer', render: j => <><b>{j.farmerName}</b><br />{j.farmerPhone}</> },
  { label: 'Work', render: j => <>{j.work}{j.memberName && <><br /><span className="text-purple-600">team member: {j.memberName}</span></>}</> },
  { label: 'Booking amount', render: j => money(j.amount) },
  { label: 'Payment', render: j => j.paymentMode },
  { label: 'Cash collected', render: j => (j.cashReceived ? money(j.cashReceived) : '—') },
  { label: 'Commission', render: j => money(j.commission) },
  { label: 'Platform fee (cash)', render: j => (j.platformFee ? money(j.platformFee) : '—') },
  { label: "Worker's share", render: j => <>{money(j.workerShare)}{j.travelCharge > 0 && <><br />+ travel {money(j.travelCharge)}</>}</> },
  { label: 'Status', render: j => <span className="capitalize">{label(j.status)}</span> }
];

const historyColumns = [
  { label: 'Date', render: t => formatDateIndian(t.date) },
  { label: 'Type', render: t => <span className="capitalize">{label(t.type)}</span> },
  { label: 'Details', render: t => t.description },
  { label: 'Amount', render: t => money(t.amount) },
  { label: 'Method', render: t => label(t.method) },
  { label: 'Status', render: t => label(t.status) }
];

const withdrawalColumns = [
  { label: 'Date', render: w => formatDateIndian(w.date) },
  { label: 'Amount', render: w => money(w.amount) },
  { label: 'Status', render: w => label(w.status) },
  { label: 'Reference', render: w => w.reference || '—' }
];

const WorkerReport = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(true);
  const [range, setRange] = useState({ from: '', to: '' });

  const load = useCallback(async () => {
    try {
      setLoading(true);
      const res = await workerService.getWorkerReport(id, range);
      setReport(res.data);
    } catch (error) {
      setReport(null);
      toast.error(error?.response?.data?.message || 'Could not load the worker report');
    } finally {
      setLoading(false);
    }
  }, [id, range]);

  useEffect(() => { load(); }, [load]);

  const back = (
    <button type="button" onClick={() => navigate('/admin/workers/all')} className="flex items-center gap-1.5 text-sm font-bold text-slate-500 hover:text-slate-800">
      <FiArrowLeft /> All workers
    </button>
  );

  if (loading) return <div className="py-16 flex justify-center"><LogoLoader /></div>;
  if (!report) return back;

  const { worker, registrationFee, summary, balance, jobs, history, withdrawals } = report;
  const fileName = `${worker.name}_${worker.phone}`.replace(/\s+/g, '_');
  const verdict = {
    COMPANY_PAYS: { text: `Company has to pay ${worker.name} ${money(balance.net)}`, style: 'bg-amber-50 border-amber-300 text-amber-900' },
    COMPANY_COLLECTS: { text: `Company has to collect ${money(balance.net)} from ${worker.name}`, style: 'bg-rose-50 border-rose-300 text-rose-900' },
    SETTLED: { text: 'Nothing to pay or collect', style: 'bg-emerald-50 border-emerald-300 text-emerald-900' }
  }[balance.direction];

  const exportJobs = () => exportToCSV(jobs, `jobs_${fileName}`, [
    { key: 'date', label: 'Date', type: 'date' },
    { key: 'bookingNumber', label: 'Booking No' },
    { key: 'farmerName', label: 'Farmer' },
    { key: 'farmerPhone', label: 'Farmer Phone' },
    { key: 'work', label: 'Work' },
    { key: 'memberName', label: 'Team Member' },
    { key: 'amount', label: 'Booking Amount' },
    { key: 'paymentMode', label: 'Payment' },
    { key: 'cashReceived', label: 'Cash Collected' },
    { key: 'commission', label: 'Commission' },
    { key: 'platformFee', label: 'Platform Fee (cash)' },
    { key: 'workerShare', label: "Worker's Share" },
    { key: 'travelCharge', label: 'Travel Charge' },
    { key: 'status', label: 'Status' }
  ]);
  const exportHistory = () => exportToCSV(history, `money_${fileName}`, [
    { key: 'date', label: 'Date', type: 'datetime' },
    { key: 'type', label: 'Type' },
    { key: 'description', label: 'Details' },
    { key: 'amount', label: 'Amount' },
    { key: 'method', label: 'Method' },
    { key: 'status', label: 'Status' }
  ]);
  const exportWithdrawals = () => exportToCSV(withdrawals, `withdrawals_${fileName}`, [
    { key: 'date', label: 'Date', type: 'datetime' },
    { key: 'amount', label: 'Amount' },
    { key: 'status', label: 'Status' },
    { key: 'reference', label: 'Reference' }
  ]);

  return (
    <div className="space-y-4">
      {back}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-black text-slate-800">{worker.name}</h2>
          <p className="text-sm text-slate-500">
            {worker.phone} · <span className="capitalize">{label(worker.workerType)}</span>
            {worker.isOfflineMember && ' · offline member'} · joined {formatDateIndian(worker.joinedAt)}
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <input type="date" aria-label="From date" value={range.from} max={range.to || undefined} onChange={e => setRange(r => ({ ...r, from: e.target.value }))} className="p-2 border border-slate-200 rounded-xl" />
          <span className="text-slate-400">to</span>
          <input type="date" aria-label="To date" value={range.to} min={range.from || undefined} onChange={e => setRange(r => ({ ...r, to: e.target.value }))} className="p-2 border border-slate-200 rounded-xl" />
          {(range.from || range.to) && (
            <button type="button" onClick={() => setRange({ from: '', to: '' })} className="font-bold text-blue-600">All time</button>
          )}
        </div>
      </div>

      <div className={`border-2 rounded-2xl p-4 ${verdict.style}`}>
        <p className="text-lg font-black">{verdict.text}</p>
        <p className="text-xs mt-1">
          As of today: wallet {money(balance.walletBalance)} + withdrawal requested {money(balance.withdrawalRequested)} − dues {money(balance.dues)}.
          {balance.heldForMembers > 0 && ` The wallet includes ${money(balance.heldForMembers)} held for team members.`}
        </p>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card
          title="Registration fee paid"
          value={money(registrationFee.paid)}
          note={registrationFee.payments.length
            ? registrationFee.payments.map(p => `${formatDateIndian(p.date)}${p.reference ? ` · ${p.reference}` : ''}`).join(', ')
            : `Status: ${label(worker.registrationFeeStatus) || 'no payment found'}`}
        />
        <Card title="Jobs done" value={summary.jobsDone} note={`${summary.onlineJobs} online · ${summary.cashJobs} cash`} />
        <Card title="Booking value" value={money(summary.bookingValue)} />
        <Card title="Worker earned" value={money(summary.workerEarning)} />
        <Card title="Company commission" value={money(summary.commission)} />
        <Card title="Platform fee (cash jobs)" value={money(summary.platformFee)} />
        <Card title="Cash collected by worker" value={money(summary.cashCollected)} />
      </div>

      <Table title="Jobs" columns={jobColumns} rows={jobs} empty="No jobs in this period" onDownload={exportJobs} />
      <Table title="Money history" columns={historyColumns} rows={history} empty="No money entries in this period" onDownload={exportHistory} />
      <Table title="Withdrawals" columns={withdrawalColumns} rows={withdrawals} empty="No withdrawal requests in this period" onDownload={exportWithdrawals} />
    </div>
  );
};

export default WorkerReport;
