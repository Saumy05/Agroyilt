import React, { useEffect, useMemo, useState } from 'react';
import { FiPlus, FiTag, FiEdit2, FiPause, FiPlay, FiStopCircle, FiTrash2, FiInfo, FiX, FiCalendar, FiUsers, FiAlertCircle } from 'react-icons/fi';
import Header from '../../components/layout/Header';
import BottomNav from '../../components/layout/BottomNav';
import { vendorTheme as themeColors } from '../../../../theme';
import vendorOfferService from '../../../../services/vendorOfferService';
import { vendorEquipmentService } from '../../../../services/vendorEquipmentService';
import { toastManager } from '../../../../utils/toastManager';
import { confirmAction } from '../../../../utils/confirmAction';

const STATE_STYLE = {
  pending: { label: 'Waiting for approval', cls: 'bg-amber-100 text-amber-800 border-amber-200' },
  live: { label: 'Live', cls: 'bg-emerald-100 text-emerald-800 border-emerald-200' },
  scheduled: { label: 'Starts later', cls: 'bg-sky-100 text-sky-800 border-sky-200' },
  paused: { label: 'Paused', cls: 'bg-slate-100 text-slate-700 border-slate-200' },
  rejected: { label: 'Not approved', cls: 'bg-red-100 text-red-700 border-red-200' },
  expired: { label: 'Expired', cls: 'bg-slate-100 text-slate-500 border-slate-200' },
  used_up: { label: 'Used up', cls: 'bg-slate-100 text-slate-500 border-slate-200' },
  ended: { label: 'Ended', cls: 'bg-slate-100 text-slate-500 border-slate-200' }
};

const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const dateText = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const toInputDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '');

export const offerSummary = (o) => (o.discountType === 'FLAT'
  ? `${inr(o.discountValue)} off`
  : `${o.discountValue}% off${o.maxDiscountAmount ? ` (up to ${inr(o.maxDiscountAmount)})` : ''}`);

const EMPTY = {
  title: '', description: '', discountType: 'PERCENTAGE', discountValue: '', maxDiscountAmount: '', minOrderAmount: '',
  equipmentIds: [], validFrom: toInputDate(new Date()), validUntil: '', usageLimit: '', perFarmerLimit: ''
};

const VendorOffers = () => {
  const [offers, setOffers] = useState([]);
  const [machines, setMachines] = useState([]);
  const [maxPercent, setMaxPercent] = useState(50);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState(null); // null = closed; { ...fields, _id? }
  const [saving, setSaving] = useState(false);

  const load = async () => {
    try {
      setLoading(true);
      const [o, m] = await Promise.all([vendorOfferService.list(), vendorEquipmentService.getMyEquipment().catch(() => ({ data: [] }))]);
      setOffers(o.data || []);
      setMaxPercent(o.maxOfferPercent || 50);
      setMachines((m.data || []).filter(e => !e.isDeleted));
    } catch (err) {
      toastManager.error(err.response?.data?.message || 'Could not load your offers');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, []);

  const openNew = () => setForm({ ...EMPTY });
  const openEdit = (o) => setForm({
    _id: o._id, title: o.title, description: o.description || '', discountType: o.discountType,
    discountValue: String(o.discountValue ?? ''), maxDiscountAmount: o.maxDiscountAmount != null ? String(o.maxDiscountAmount) : '',
    minOrderAmount: o.minOrderAmount ? String(o.minOrderAmount) : '',
    equipmentIds: (o.equipmentIds || []).map(e => String(e._id || e)),
    validFrom: toInputDate(o.validFrom), validUntil: toInputDate(o.validUntil),
    usageLimit: o.usageLimit ? String(o.usageLimit) : '', perFarmerLimit: o.perFarmerLimit ? String(o.perFarmerLimit) : ''
  });

  // Live example so the vendor sees what the offer costs them
  const example = useMemo(() => {
    if (!form) return null;
    const price = Math.max(Number(form.minOrderAmount) || 0, 2000);
    const v = Number(form.discountValue) || 0;
    if (v <= 0) return null;
    let d = form.discountType === 'FLAT' ? v : (price * v) / 100;
    if (form.discountType !== 'FLAT' && Number(form.maxDiscountAmount) > 0) d = Math.min(d, Number(form.maxDiscountAmount));
    d = Math.min(d, (price * maxPercent) / 100, price);
    return { price, discount: Math.round(d * 100) / 100, youEarnOn: Math.round((price - d) * 100) / 100 };
  }, [form, maxPercent]);

  const save = async (e) => {
    e.preventDefault();
    if (form.discountType === 'PERCENTAGE' && Number(form.discountValue) > maxPercent) {
      toastManager.error(`The highest discount allowed is ${maxPercent}%`);
      return;
    }
    const payload = {
      ...form,
      validUntil: form.validUntil ? `${form.validUntil}T23:59:59` : null,
      validFrom: form.validFrom ? `${form.validFrom}T00:00:00` : null
    };
    try {
      setSaving(true);
      const res = form._id ? await vendorOfferService.update(form._id, payload) : await vendorOfferService.create(payload);
      toastManager.success(res.message || 'Offer sent for approval');
      setForm(null);
      load();
    } catch (err) {
      toastManager.error(err.response?.data?.message || 'Could not save the offer');
    } finally {
      setSaving(false);
    }
  };

  const act = async (fn, okMsg, confirmText) => {
    if (confirmText && !(await confirmAction(confirmText, { type: 'danger' }))) return;
    try {
      const res = await fn();
      toastManager.success(res.message || okMsg);
      load();
    } catch (err) {
      toastManager.error(err.response?.data?.message || 'Could not update the offer');
    }
  };

  const toggleMachine = (id) => setForm(f => ({
    ...f, equipmentIds: f.equipmentIds.includes(id) ? f.equipmentIds.filter(x => x !== id) : [...f.equipmentIds, id]
  }));

  return (
    <div className="min-h-screen pb-24" style={{ background: themeColors.backgroundGradient }}>
      <Header title="My Offers" />

      <main className="px-4 py-5 space-y-4">
        {/* How it works */}
        <div className="bg-orange-50 border border-orange-200 rounded-2xl p-3.5 flex gap-3">
          <FiInfo className="text-orange-600 shrink-0 mt-0.5" size={18} />
          <div className="text-xs text-orange-900 space-y-1">
            <p className="font-bold">Run your own discount to get more bookings</p>
            <p>Farmers see the offer on your machines and get it automatically. <b>You pay for the discount</b>: your earning is on the price after the discount. Every new or changed offer is checked by the admin before it goes live. The highest discount allowed is <b>{maxPercent}%</b>. An offer is never combined with a platform coupon; the farmer gets whichever is bigger.</p>
          </div>
        </div>

        <div className="flex items-center justify-between">
          <h2 className="text-base font-bold text-gray-800">Your offers</h2>
          <button onClick={openNew} className="flex items-center gap-1.5 px-4 py-2 bg-teal-600 text-white rounded-xl shadow-md active:scale-95 transition-all text-sm font-bold">
            <FiPlus /> New offer
          </button>
        </div>

        {loading ? (
          <div className="flex justify-center py-16"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-teal-600" /></div>
        ) : offers.length === 0 ? (
          <div className="bg-white rounded-2xl p-8 text-center shadow-sm border border-gray-100">
            <FiTag className="w-12 h-12 text-gray-300 mx-auto mb-3" />
            <p className="text-gray-600 font-semibold">No offers yet</p>
            <p className="text-xs text-gray-400 mt-1">Create an offer, e.g. "10% off ploughing this week".</p>
          </div>
        ) : (
          <div className="space-y-3">
            {offers.map(o => {
              const st = STATE_STYLE[o.state] || STATE_STYLE[o.status] || STATE_STYLE.ended;
              const closed = ['ended', 'expired', 'used_up'].includes(o.state);
              return (
                <div key={o._id} className={`bg-white rounded-2xl p-4 shadow-sm border border-gray-100 ${closed ? 'opacity-70' : ''}`}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h3 className="font-bold text-gray-900 truncate">{o.title}</h3>
                      <p className="text-sm font-black text-orange-700">{offerSummary(o)}</p>
                    </div>
                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border shrink-0 ${st.cls}`}>{st.label}</span>
                  </div>

                  {o.status === 'rejected' && o.rejectionReason && (
                    <div className="mt-2 flex gap-2 text-xs text-red-700 bg-red-50 border border-red-100 rounded-lg p-2">
                      <FiAlertCircle className="shrink-0 mt-0.5" /> <span><b>Admin:</b> {o.rejectionReason}. Edit the offer and send it again.</span>
                    </div>
                  )}

                  <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-gray-600">
                    <span>Machines: <b>{o.equipmentIds?.length ? o.equipmentIds.map(e => e.name).join(', ') : 'All my machines'}</b></span>
                    <span>Min booking: <b>{o.minOrderAmount ? inr(o.minOrderAmount) : 'None'}</b></span>
                    <span className="flex items-center gap-1"><FiCalendar size={11} /> {dateText(o.validFrom)} – {o.validUntil ? dateText(o.validUntil) : 'no end'}</span>
                    <span className="flex items-center gap-1"><FiUsers size={11} /> Used {o.usageCount}{o.usageLimit ? ` / ${o.usageLimit}` : ''}{o.perFarmerLimit ? ` · ${o.perFarmerLimit} per farmer` : ''}</span>
                    <span className="col-span-2">Discount given so far: <b>{inr(o.totalDiscountGiven)}</b></span>
                  </div>

                  {!closed && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button onClick={() => openEdit(o)} className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-gray-100 text-gray-700 text-xs font-bold"><FiEdit2 size={12} /> Edit</button>
                      {o.status === 'approved' && (
                        <button onClick={() => act(() => vendorOfferService.pause(o._id), 'Offer paused')} className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-100 text-slate-700 text-xs font-bold"><FiPause size={12} /> Pause</button>
                      )}
                      {o.status === 'paused' && (
                        <button onClick={() => act(() => vendorOfferService.resume(o._id), 'Offer resumed')} className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-100 text-emerald-800 text-xs font-bold"><FiPlay size={12} /> Resume</button>
                      )}
                      <button onClick={() => act(() => vendorOfferService.end(o._id), 'Offer ended', 'End this offer? Farmers will no longer get it.')} className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-amber-50 text-amber-800 text-xs font-bold"><FiStopCircle size={12} /> End</button>
                      {o.usageCount === 0 && (
                        <button onClick={() => act(() => vendorOfferService.remove(o._id), 'Offer deleted', 'Delete this offer?')} className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-red-50 text-red-600 text-xs font-bold"><FiTrash2 size={12} /> Delete</button>
                      )}
                    </div>
                  )}
                  {o.status === 'approved' && !closed && (
                    <p className="mt-2 text-[10px] text-gray-400">Editing sends the offer back for approval; it is off until approved again.</p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </main>

      {/* Create / edit */}
      {form && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50">
          <div className="bg-white w-full max-w-md rounded-t-3xl sm:rounded-3xl max-h-[92vh] overflow-y-auto shadow-2xl">
            <div className="p-4 border-b border-gray-100 flex justify-between items-center bg-teal-600 sticky top-0">
              <h3 className="text-lg font-bold text-white">{form._id ? 'Edit offer' : 'New offer'}</h3>
              <button onClick={() => setForm(null)} className="text-white"><FiX size={22} /></button>
            </div>
            <form onSubmit={save} className="p-4 space-y-3.5">
              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Title (farmers see this)</label>
                <input required maxLength={80} value={form.title} onChange={e => setForm({ ...form, title: e.target.value })}
                  placeholder="e.g. 10% off ploughing" className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl text-sm" />
              </div>
              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Details (optional)</label>
                <input maxLength={300} value={form.description} onChange={e => setForm({ ...form, description: e.target.value })}
                  placeholder="e.g. For bookings this harvest season" className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl text-sm" />
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Discount</label>
                <div className="grid grid-cols-2 gap-2 mb-2">
                  {[['PERCENTAGE', '% off'], ['FLAT', '₹ off']].map(([v, l]) => (
                    <button type="button" key={v} onClick={() => setForm({ ...form, discountType: v })}
                      className={`py-2 rounded-xl text-sm font-bold border ${form.discountType === v ? 'bg-teal-600 text-white border-teal-600' : 'bg-white text-gray-700 border-gray-200'}`}>{l}</button>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <input required type="number" min="0.01" step="0.01" max={form.discountType === 'PERCENTAGE' ? maxPercent : undefined}
                    value={form.discountValue} onChange={e => setForm({ ...form, discountValue: e.target.value })}
                    placeholder={form.discountType === 'PERCENTAGE' ? `% (max ${maxPercent})` : '₹ amount'} className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl text-sm" />
                  {form.discountType === 'PERCENTAGE' && (
                    <input type="number" min="0" value={form.maxDiscountAmount} onChange={e => setForm({ ...form, maxDiscountAmount: e.target.value })}
                      placeholder="Max ₹ (optional)" className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl text-sm" />
                  )}
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Minimum booking amount (optional)</label>
                <input type="number" min="0" value={form.minOrderAmount} onChange={e => setForm({ ...form, minOrderAmount: e.target.value })}
                  placeholder="₹ service price before GST" className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl text-sm" />
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Machines</label>
                <label className="flex items-center gap-2 text-sm py-1">
                  <input type="checkbox" checked={form.equipmentIds.length === 0} onChange={() => setForm({ ...form, equipmentIds: [] })} />
                  All my machines
                </label>
                <div className="max-h-36 overflow-y-auto space-y-1 pl-1">
                  {machines.map(m => (
                    <label key={m._id} className="flex items-center gap-2 text-sm">
                      <input type="checkbox" checked={form.equipmentIds.includes(String(m._id))} onChange={() => toggleMachine(String(m._id))} />
                      {m.name}{m.modelNumber ? ` (${m.modelNumber})` : ''}
                    </label>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Starts</label>
                  <input type="date" required value={form.validFrom} onChange={e => setForm({ ...form, validFrom: e.target.value })} className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl text-sm" />
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Ends (optional)</label>
                  <input type="date" min={form.validFrom} value={form.validUntil} onChange={e => setForm({ ...form, validUntil: e.target.value })} className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl text-sm" />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Total uses</label>
                  <input type="number" min="1" step="1" value={form.usageLimit} onChange={e => setForm({ ...form, usageLimit: e.target.value })} placeholder="Unlimited" className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl text-sm" />
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Uses per farmer</label>
                  <input type="number" min="1" step="1" value={form.perFarmerLimit} onChange={e => setForm({ ...form, perFarmerLimit: e.target.value })} placeholder="Unlimited" className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl text-sm" />
                </div>
              </div>

              {example && (
                <div className="bg-emerald-50 border border-emerald-100 rounded-xl p-3 text-xs text-emerald-900">
                  Example: on a {inr(example.price)} booking the farmer saves <b>{inr(example.discount)}</b>, and your earning is worked out on <b>{inr(example.youEarnOn)}</b>.
                </div>
              )}

              <button type="submit" disabled={saving} className="w-full py-3.5 bg-teal-600 text-white font-bold rounded-2xl shadow-lg active:scale-95 transition-all disabled:opacity-60">
                {saving ? 'Sending…' : (form._id ? 'Save & send for approval' : 'Send for approval')}
              </button>
            </form>
          </div>
        </div>
      )}

      <BottomNav />
    </div>
  );
};

export default VendorOffers;
