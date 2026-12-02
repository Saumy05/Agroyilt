import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FiCheckCircle, FiClock, FiRefreshCw, FiSend } from 'react-icons/fi';
import Header from '../../components/layout/Header';
import workerService from '../../../../services/workerService';
import { toastManager } from '../../../../utils/toastManager';

const inr = (n) => `₹${(Math.round(Number(n || 0) * 100) / 100).toLocaleString('en-IN')}`;

/**
 * Team payments: team theka shares, and offline members' pay for any job.
 * Leader: what they owe each member. An offline member got a code by SMS and gives it only after being paid; the
 * leader enters it here. Members with the app confirm on their own phone.
 * Member: what their leader owes them, with "I received it".
 */
const TeamPayouts = () => {
  const navigate = useNavigate();
  const [rows, setRows] = useState([]);
  const [held, setHeld] = useState(0);
  const [loading, setLoading] = useState(true);
  const [codes, setCodes] = useState({});
  const [busy, setBusy] = useState(null);

  const load = async () => {
    try {
      const res = await workerService.getMemberPayouts();
      setRows(res?.data?.payouts || []);
      setHeld(res?.data?.heldForMembers || 0);
    } catch {
      toastManager.error('Could not load team payments');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, []);

  const act = async (id, fn, ok) => {
    try {
      setBusy(id);
      await fn();
      toastManager.success(ok);
      setCodes((c) => ({ ...c, [id]: '' }));
      await load();
    } catch (err) {
      toastManager.error(err?.response?.data?.message || 'Please try again');
    } finally {
      setBusy(null);
    }
  };

  const toGive = rows.filter((r) => r.role === 'leader');
  const toGet = rows.filter((r) => r.role === 'member');

  return (
    <div className="min-h-screen bg-gray-50 pb-10">
      <Header title="Team Payments" onBack={() => navigate('/worker/wallet')} />
      <main className="px-4 pt-4 space-y-4 max-w-lg mx-auto">
        {held > 0 && (
          <p className="text-[11px] font-medium text-amber-900 bg-amber-50 border border-amber-200 rounded-xl p-3">
            {inr(held)} in your wallet belongs to your offline team members. You can withdraw it after each of them confirms with their code.
          </p>
        )}

        {loading ? <p className="text-center text-sm text-gray-500 py-10">Loading…</p> : null}
        {!loading && !rows.length && <p className="text-center text-sm text-gray-500 py-10">No team payments yet.</p>}

        {toGive.length > 0 && (
          <section className="space-y-2.5">
            <h2 className="text-xs font-black uppercase tracking-wider text-gray-500">Pay your team</h2>
            {toGive.map((r) => (
              <div key={r._id} className="bg-white rounded-2xl border border-gray-100 shadow-sm p-4 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-sm font-black text-gray-900">Give {inr(r.amount)} to {r.member?.name || 'member'}</p>
                    <p className="text-[11px] text-gray-500">{r.workTitle || 'Team job'} · {r.source === 'cash' ? 'from the cash you collected' : 'held in your wallet'}</p>
                  </div>
                  {r.status === 'PAID'
                    ? <span className="text-[10px] font-black px-2 py-1 rounded-lg bg-emerald-50 text-emerald-700 flex items-center gap-1"><FiCheckCircle /> Paid</span>
                    : <span className="text-[10px] font-black px-2 py-1 rounded-lg bg-amber-50 text-amber-800 flex items-center gap-1"><FiClock /> To pay</span>}
                </div>
                {r.status === 'HELD' && r.confirmMethod === 'sms_otp' && (
                  <>
                    <p className="text-[11px] text-gray-600">{r.member?.name || 'The member'} got a 4-digit code by SMS. Pay them first, then ask for the code and enter it here.</p>
                    <div className="flex gap-2">
                      <input
                        inputMode="numeric" maxLength={4} value={codes[r._id] || ''} placeholder="Code"
                        onChange={(e) => setCodes((c) => ({ ...c, [r._id]: e.target.value.replace(/\D/g, '') }))}
                        className="flex-1 px-3 py-2.5 rounded-xl border border-gray-200 text-sm font-bold tracking-widest text-center focus:ring-2 focus:ring-emerald-500 outline-none"
                      />
                      <button type="button" disabled={busy === r._id || (codes[r._id] || '').length !== 4}
                        onClick={() => act(r._id, () => workerService.confirmMemberPayout(r._id, codes[r._id]), 'Payment confirmed')}
                        className="px-4 rounded-xl bg-emerald-600 text-white text-xs font-black disabled:opacity-50">Confirm</button>
                    </div>
                    {r.canResend && (
                      <button type="button" disabled={busy === r._id}
                        onClick={() => act(r._id, () => workerService.resendMemberPayoutOtp(r._id), 'New code sent to the member')}
                        className="text-[11px] font-bold text-emerald-700 flex items-center gap-1"><FiSend /> Send a new code</button>
                    )}
                  </>
                )}
                {r.status === 'HELD' && r.confirmMethod === 'leader_confirm' && (
                  <>
                    <p className="text-[11px] text-gray-600">{r.member?.name || 'The member'} has no phone number on file for SMS confirmation. Pay them first, then mark it as paid here.</p>
                    <button type="button" disabled={busy === r._id}
                      onClick={() => act(r._id, () => workerService.confirmMemberPayout(r._id, ''), 'Payment marked as paid')}
                      className="w-full py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-black disabled:opacity-50">Mark as Paid</button>
                  </>
                )}
                {r.status === 'HELD' && r.confirmMethod === 'member_app' && (
                  <p className="text-[11px] text-gray-600">Pay {r.member?.name || 'them'}; they confirm it in their own app.</p>
                )}
              </div>
            ))}
          </section>
        )}

        {toGet.length > 0 && (
          <section className="space-y-2.5">
            <h2 className="text-xs font-black uppercase tracking-wider text-gray-500">From your Team Leader</h2>
            {toGet.map((r) => (
              <div key={r._id} className="bg-white rounded-2xl border border-gray-100 shadow-sm p-4 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-sm font-black text-gray-900">{inr(r.amount)} from {r.leader?.name || 'your Team Leader'}</p>
                    <p className="text-[11px] text-gray-500">{r.workTitle || 'Team job'}</p>
                  </div>
                  {r.status === 'PAID' && <span className="text-[10px] font-black px-2 py-1 rounded-lg bg-emerald-50 text-emerald-700 flex items-center gap-1"><FiCheckCircle /> Received</span>}
                </div>
                {r.status === 'HELD' && r.confirmMethod === 'member_app' && (
                  <button type="button" disabled={busy === r._id}
                    onClick={() => act(r._id, () => workerService.confirmMemberPayoutReceived(r._id), 'Thanks! Marked as received')}
                    className="w-full py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-black disabled:opacity-50">I received {inr(r.amount)}</button>
                )}
              </div>
            ))}
          </section>
        )}

        <button type="button" onClick={load} className="w-full py-2 text-[11px] font-bold text-gray-500 flex items-center justify-center gap-1"><FiRefreshCw /> Refresh</button>
      </main>
    </div>
  );
};

export default TeamPayouts;
