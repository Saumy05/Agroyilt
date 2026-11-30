import React, { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { FiTag, FiCheck, FiX, FiStopCircle, FiSearch, FiCalendar, FiUsers, FiTruck, FiPhone, FiInfo, FiList } from 'react-icons/fi';
import adminVendorOfferService from '../../../../services/adminVendorOfferService';
import { toastManager } from '../../../../utils/toastManager';
import { refreshAdminCounts } from '../../utils/adminCounts';

const TABS = [
  { key: 'pending', label: 'Waiting for approval' },
  { key: 'approved', label: 'Approved' },
  { key: 'paused', label: 'Paused by vendor' },
  { key: 'rejected', label: 'Rejected' },
  { key: 'ended', label: 'Ended' },
  { key: 'all', label: 'All' }
];

const STATE = {
  pending: ['Waiting', 'bg-amber-100 text-amber-800'],
  live: ['Live', 'bg-emerald-100 text-emerald-800'],
  scheduled: ['Starts later', 'bg-sky-100 text-sky-800'],
  expired: ['Expired', 'bg-gray-100 text-gray-600'],
  used_up: ['Used up', 'bg-gray-100 text-gray-600'],
  paused: ['Paused', 'bg-slate-100 text-slate-700'],
  rejected: ['Rejected', 'bg-red-100 text-red-700'],
  ended: ['Ended', 'bg-gray-100 text-gray-600']
};

const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const dt = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const summary = (o) => (o.discountType === 'FLAT'
  ? `${inr(o.discountValue)} off`
  : `${o.discountValue}% off${o.maxDiscountAmount ? ` (up to ${inr(o.maxDiscountAmount)})` : ''}`);

const VendorOffers = () => {
  const [tab, setTab] = useState('pending');
  const [search, setSearch] = useState('');
  const [offers, setOffers] = useState([]);
  const [counts, setCounts] = useState({});
  const [maxPercent, setMaxPercent] = useState(50);
  const [loading, setLoading] = useState(true);
  const [rejecting, setRejecting] = useState(null); // offer being rejected
  const [reason, setReason] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [usage, setUsage] = useState(null); // { offer, data, totals } for the bookings modal
  const [usageLoading, setUsageLoading] = useState(false);
  const navigate = useNavigate();

  const openUsage = async (o) => {
    setUsage({ offer: { title: o.title, vendorName: o.vendorId?.businessName || o.vendorId?.name }, data: [], totals: null });
    try {
      setUsageLoading(true);
      const res = await adminVendorOfferService.bookings(o._id);
      setUsage({ offer: res.offer, data: res.data || [], totals: res.totals });
    } catch (err) {
      toastManager.error(err.response?.data?.message || 'Could not load bookings');
      setUsage(null);
    } finally {
      setUsageLoading(false);
    }
  };

  const load = useCallback(async () => {
    try {
      setLoading(true);
      const res = await adminVendorOfferService.list({ status: tab, search });
      setOffers(res.data || []);
      setCounts(res.counts || {});
      setMaxPercent(res.maxOfferPercent || 50);
    } catch (err) {
      toastManager.error(err.response?.data?.message || 'Could not load vendor offers');
    } finally {
      setLoading(false);
    }
  }, [tab, search]);

  useEffect(() => {
    const t = setTimeout(load, search ? 300 : 0);
    return () => clearTimeout(t);
  }, [load, search]);

  const run = async (id, fn, ok) => {
    try {
      setBusyId(id);
      const res = await fn();
      toastManager.success(res.message || ok);
      refreshAdminCounts();
      load();
    } catch (err) {
      toastManager.error(err.response?.data?.message || 'Action failed');
    } finally {
      setBusyId(null);
    }
  };

  const submitReject = async () => {
    if (!reason.trim()) { toastManager.error('Please give a reason so the vendor knows what to change'); return; }
    const o = rejecting;
    setRejecting(null);
    await run(o._id, () => adminVendorOfferService.reject(o._id, reason.trim()), 'Offer rejected');
    setReason('');
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 bg-white p-6 rounded-2xl border border-gray-100 shadow-sm">
        <div className="flex items-center gap-3">
          <div className="w-12 h-12 rounded-xl bg-gradient-to-tr from-orange-500 to-amber-400 flex items-center justify-center text-white shadow-md">
            <FiTag className="w-6 h-6" />
          </div>
          <div>
            <h2 className="text-xl font-bold text-gray-900">Vendor Offers</h2>
            <p className="text-xs text-gray-500 mt-0.5">Discounts vendors run on their own machines. The vendor pays for them; nothing goes live until you approve it.</p>
          </div>
        </div>
        <div className="flex items-center gap-2 text-xs bg-orange-50 border border-orange-200 text-orange-900 rounded-xl px-3 py-2">
          <FiInfo className="shrink-0" />
          <span>Highest vendor offer allowed: <b>{maxPercent}%</b> of the price · <Link to="/admin/settings" className="underline font-semibold">change in Settings</Link></span>
        </div>
      </div>

      {/* Tabs + search */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          {TABS.map(t => (
            <button key={t.key} onClick={() => setTab(t.key)}
              className={`px-3.5 py-2 rounded-xl text-sm font-semibold border transition-all ${tab === t.key ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'}`}>
              {t.label}
              {t.key !== 'all' && counts[t.key] > 0 && (
                <span className={`ml-1.5 text-[11px] px-1.5 py-0.5 rounded-full ${tab === t.key ? 'bg-white/20' : (t.key === 'pending' ? 'bg-amber-500 text-white' : 'bg-gray-100')}`}>{counts[t.key]}</span>
              )}
            </button>
          ))}
        </div>
        <div className="relative">
          <FiSearch className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search vendor, phone or offer"
            className="pl-9 pr-3 py-2 w-72 max-w-full rounded-xl border border-gray-200 text-sm bg-white" />
        </div>
      </div>

      {/* List */}
      {loading ? (
        <div className="flex justify-center py-16"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-orange-500" /></div>
      ) : offers.length === 0 ? (
        <div className="bg-white rounded-2xl p-12 text-center border border-gray-100">
          <FiTag className="w-10 h-10 text-gray-300 mx-auto mb-2" />
          <p className="text-gray-500 font-medium">{tab === 'pending' ? 'No offers are waiting for approval.' : 'No offers here.'}</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {offers.map(o => {
            const [label, cls] = STATE[o.state] || STATE[o.status] || STATE.ended;
            const overCap = o.discountType === 'PERCENTAGE' && o.discountValue > maxPercent;
            return (
              <div key={o._id} className="bg-white rounded-2xl border border-gray-100 shadow-sm p-5 flex flex-col gap-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-gray-500 truncate">{o.vendorId?.businessName || o.vendorId?.name || 'Vendor'}</p>
                    <h3 className="text-base font-bold text-gray-900 truncate">{o.title}</h3>
                    <p className="text-lg font-black text-orange-600">{summary(o)}</p>
                    {o.description && <p className="text-xs text-gray-500 mt-0.5">{o.description}</p>}
                  </div>
                  <span className={`text-[11px] font-bold px-2.5 py-1 rounded-full shrink-0 ${cls}`}>{label}</span>
                </div>

                <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs text-gray-600">
                  <span className="flex items-center gap-1.5"><FiTruck className="shrink-0" /> {o.equipmentIds?.length ? o.equipmentIds.map(e => e.name).join(', ') : 'All their machines'}</span>
                  <span>Min booking: <b>{o.minOrderAmount ? inr(o.minOrderAmount) : 'None'}</b></span>
                  <span className="flex items-center gap-1.5"><FiCalendar className="shrink-0" /> {dt(o.validFrom)} – {o.validUntil ? dt(o.validUntil) : 'no end'}</span>
                  <span className="flex items-center gap-1.5"><FiUsers className="shrink-0" /> {o.usageLimit ? `${o.usageLimit} total` : 'Unlimited'}{o.perFarmerLimit ? ` · ${o.perFarmerLimit} per farmer` : ''}</span>
                  <span>Used: <b>{o.usageCount}</b> · Discount given: <b>{inr(o.totalDiscountGiven)}</b></span>
                  {o.vendorId?.phone && <span className="flex items-center gap-1.5"><FiPhone className="shrink-0" /> {o.vendorId.phone}</span>}
                  <span className="col-span-2 text-gray-400">Submitted {dt(o.submittedAt)}{o.reviewedAt ? ` · reviewed ${dt(o.reviewedAt)}` : ''}</span>
                </div>

                {overCap && o.status === 'pending' && (
                  <p className="text-xs text-red-700 bg-red-50 border border-red-100 rounded-lg p-2">Above the current maximum of {maxPercent}%. Reject it so the vendor can lower it.</p>
                )}
                {o.status === 'rejected' && o.rejectionReason && (
                  <p className="text-xs text-red-700 bg-red-50 border border-red-100 rounded-lg p-2">Reason: {o.rejectionReason}</p>
                )}

                <div className="flex flex-wrap gap-2 pt-1">
                  {o.usageCount > 0 && (
                    <button onClick={() => openUsage(o)}
                      className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-orange-50 text-orange-700 border border-orange-200 text-sm font-semibold"><FiList /> Bookings ({o.usageCount})</button>
                  )}
                  {o.status === 'pending' && (
                    <button disabled={busyId === o._id || overCap} onClick={() => run(o._id, () => adminVendorOfferService.approve(o._id), 'Offer approved')}
                      className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 text-white text-sm font-semibold disabled:opacity-50"><FiCheck /> Approve</button>
                  )}
                  {['pending', 'approved', 'paused'].includes(o.status) && (
                    <button disabled={busyId === o._id} onClick={() => { setRejecting(o); setReason(''); }}
                      className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-red-50 text-red-700 border border-red-200 text-sm font-semibold disabled:opacity-50"><FiX /> Reject</button>
                  )}
                  {['approved', 'paused'].includes(o.status) && (
                    <button disabled={busyId === o._id} onClick={() => { if (window.confirm('Stop this offer now? Farmers will no longer get it.')) run(o._id, () => adminVendorOfferService.end(o._id), 'Offer ended'); }}
                      className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-gray-100 text-gray-700 text-sm font-semibold disabled:opacity-50"><FiStopCircle /> Stop offer</button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Bookings that used an offer */}
      {usage && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl w-full max-w-4xl max-h-[85vh] flex flex-col shadow-xl">
            <div className="p-5 border-b border-gray-100 flex items-start justify-between gap-4">
              <div>
                <h3 className="text-lg font-bold text-gray-900">Bookings with "{usage.offer?.title}"</h3>
                <p className="text-xs text-gray-500">{usage.offer?.vendorName}</p>
                {usage.totals && (
                  <p className="text-sm text-gray-700 mt-1">
                    <b>{usage.totals.bookings}</b> bookings · <b>{usage.totals.farmers}</b> farmers · vendor-paid discount <b>{inr(usage.totals.discount)}</b>
                    {usage.totals.cancelled > 0 && <span className="text-gray-400"> · {usage.totals.cancelled} cancelled (use given back)</span>}
                  </p>
                )}
              </div>
              <button onClick={() => setUsage(null)} className="text-gray-400 hover:text-gray-600"><FiX size={20} /></button>
            </div>
            <div className="overflow-auto">
              {usageLoading ? (
                <div className="flex justify-center py-12"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-orange-500" /></div>
              ) : usage.data.length === 0 ? (
                <p className="text-center text-gray-500 py-12">No bookings yet.</p>
              ) : (
                <table className="w-full text-sm">
                  <thead className="bg-gray-50 text-gray-500 text-xs uppercase sticky top-0">
                    <tr>
                      <th className="text-left px-4 py-2">Booking</th>
                      <th className="text-left px-4 py-2">Farmer</th>
                      <th className="text-left px-4 py-2">Machine</th>
                      <th className="text-left px-4 py-2">Date</th>
                      <th className="text-right px-4 py-2">Price</th>
                      <th className="text-right px-4 py-2">Discount</th>
                      <th className="text-right px-4 py-2">Farmer pays</th>
                      <th className="text-left px-4 py-2">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {usage.data.map(b => (
                      <tr key={b._id} onClick={() => navigate(`/admin/bookings/${b._id}`)} className={`hover:bg-gray-50 cursor-pointer ${b.status === 'cancelled' ? 'text-gray-400' : ''}`}>
                        <td className="px-4 py-2 font-mono text-xs">{b.bookingNumber}</td>
                        <td className="px-4 py-2">{b.farmerName}<span className="block text-xs text-gray-400">{b.farmerPhone}</span></td>
                        <td className="px-4 py-2">{b.machine || '—'}</td>
                        <td className="px-4 py-2">{dt(b.scheduledDate || b.createdAt)}</td>
                        <td className="px-4 py-2 text-right">{inr(b.basePrice)}</td>
                        <td className="px-4 py-2 text-right text-orange-600 font-semibold">{b.discount > 0 ? `−${inr(b.discount)}` : '—'}</td>
                        <td className="px-4 py-2 text-right">{inr(b.finalAmount)}</td>
                        <td className="px-4 py-2 capitalize">{String(b.status || '').replace(/_/g, ' ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Reject reason */}
      {rejecting && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl w-full max-w-md p-6 space-y-4 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-gray-900">Reject "{rejecting.title}"</h3>
              <button onClick={() => setRejecting(null)} className="text-gray-400 hover:text-gray-600"><FiX size={20} /></button>
            </div>
            <p className="text-xs text-gray-500">The vendor sees this reason and can edit the offer and send it again.</p>
            <textarea autoFocus rows={3} value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. Discount is too high for this machine"
              className="w-full border border-gray-200 rounded-xl p-3 text-sm" />
            <div className="flex justify-end gap-2">
              <button onClick={() => setRejecting(null)} className="px-4 py-2 rounded-xl bg-gray-100 text-gray-700 text-sm font-semibold">Cancel</button>
              <button onClick={submitReject} className="px-4 py-2 rounded-xl bg-red-600 text-white text-sm font-semibold">Reject offer</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default VendorOffers;
