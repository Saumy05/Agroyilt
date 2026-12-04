import React, { useState, useEffect, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
    FiAlertTriangle, FiSearch, FiFilter, FiCheckCircle,
    FiXCircle, FiClock, FiEye, FiMessageSquare, FiImage, FiLock
} from 'react-icons/fi';
import { toastManager } from '../../../../utils/toastManager';
import adminDisputeService from '../../../../services/adminDisputeService';
import authStorage from '../../../../utils/authStorage';
import Modal from '../../components/Modal';
import { refreshAdminCounts } from '../../utils/adminCounts';

const TERMINAL = ['RESOLVED', 'DISMISSED', 'PARTIAL_SETTLEMENT', 'resolved', 'dismissed'];
const RESOLUTIONS = [
    { id: 'ADMIN_COMPLETION_OVERRIDE', label: 'Complete booking without End OTP (bill from recorded work)', domains: ['VENDOR_BOOKING', 'WORKER_BOOKING'] },
    { id: 'FULL_REFUND_TO_FARMER', label: 'Full refund to farmer', amount: 'refundAmount', domains: ['VENDOR_BOOKING', 'WORKER_BOOKING'] },
    { id: 'PARTIAL_SETTLEMENT', label: 'Partial settlement (refund part to farmer)', amount: 'refundAmount', domains: ['VENDOR_BOOKING', 'WORKER_BOOKING'] },
    { id: 'FARMER_PAYMENT_DEFAULT', label: 'Farmer must pay: close booking, pay vendor from platform, add dues to farmer', domains: ['VENDOR_BOOKING'] },
    { id: 'VENDOR_PENALTY', label: 'Penalise vendor', amount: 'vendorPenaltyAmount', domains: ['VENDOR_BOOKING'] },
    { id: 'WORKER_PENALTY', label: 'Penalise worker', amount: 'workerPayoutAdjustment', domains: ['WORKER_BOOKING'] },
    { id: 'BOOKING_CANCELLED_BY_ADMIN', label: 'Cancel booking', domains: ['VENDOR_BOOKING', 'WORKER_BOOKING'] },
    { id: 'CUSTOM_RESOLUTION', label: 'Other / custom resolution', domains: ['VENDOR_BOOKING', 'WORKER_BOOKING'] }
];
const bookingOf = (d) => d?.vendorBookingId || d?.workerRequestId || null;
const inr = (n) => `₹${(Math.round(Number(n || 0) * 100) / 100).toLocaleString('en-IN')}`;

/** Support decides one worker job: the worker's share of the agreed pay (or current day's pay for DAILY). */
const WorkerJobDecision = ({ job, pct, setPct, cashCollected, setCashCollected }) => {
    const p = Math.min(100, Math.max(0, Number(pct) || 0));
    const workerGross = Math.round(job.agreedPay * p) / 100;
    const workerNet = Math.round((workerGross - Math.floor(workerGross * job.commissionRate) / 100) * 100) / 100;
    const isDaily = job.bookingType === 'DAILY';
    const kind = job.isTeamContract
        ? `Team theka · ${job.teamSize || '?'} people started`
        : isDaily
        ? `Daily · Day ${job.currentDayIndex || 1} of ${job.bookedDays || 1}${job.priorDays > 0 ? ` (${job.priorDays} earlier day${job.priorDays === 1 ? '' : 's'} already completed)` : ''}`
        : job.bookingType === 'THEKA' ? 'Theka (fixed contract)' : `Hourly${job.workedMinutes ? ` · ${job.workedMinutes} min worked` : ''}${job.payFullTime ? ` · farmer chose to pay the full ${job.bookedMinutes || ''} min booked` : ''}`;
    const who = job.isTeamContract ? 'Team' : 'Worker';
    return (
        <div className="p-4 rounded-2xl border-2 border-amber-200 bg-amber-50/60 space-y-3">
            <div>
                <p className="text-sm font-black text-gray-900">{job.isTeamContract ? "Decide the team's pay (whole contract)" : isDaily ? `Decide Day ${job.currentDayIndex || 1}'s pay` : "Decide the worker's pay"}</p>
                <p className="text-[11px] text-gray-600">
                    {job.isTeamContract ? `Leader ${job.workerName}` : job.workerName}{job.isOfflineMember ? ' (offline member, paid via Team Leader)' : ''} · {kind} · agreed {inr(job.agreedPay)}{job.isTeamContract ? ' total' : isDaily ? '/day' : ''} · {job.isCash ? 'Cash job' : 'Paid online'}
                    {!job.workStopped && (isDaily ? ' · worker never tapped Stop Today' : ' · worker never tapped Stop Work')}
                </p>
                {job.workedSoFarMinutes != null && (
                    <p className="text-[11px] text-gray-700">Time on the clock so far: <b>{job.workedSoFarMinutes} min</b></p>
                )}
                {!job.isTeamContract && job.bookingType !== 'THEKA' && (
                    <p className="text-[11px] text-gray-700">Farmer chose "pay full time"{job.disputeDay ? ` for day ${job.disputeDay}` : ''}: <b>{job.payFullTime ? 'Yes' : 'No'}</b></p>
                )}
                {job.farmerReply ? (
                    <p className="text-[11px] font-bold text-emerald-800">Farmer's reply{job.farmerReply.paidCash ? ' (says the cash was paid)' : ''}: {job.farmerReply.note || 'no note'}</p>
                ) : job.farmerReplyDueAt && new Date(job.farmerReplyDueAt) > new Date() ? (
                    <p className="text-[11px] font-bold text-red-700">Farmer has not replied yet. Please wait until {new Date(job.farmerReplyDueAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} unless you have spoken to them.</p>
                ) : null}
                {job.resumes?.length > 0 && (
                    <ul className="mt-1.5 text-[11px] text-gray-700 list-disc pl-4">
                        {job.resumes.map((r, i) => (
                            <li key={i}>
                                {r.dayNumber ? `Day ${r.dayNumber}: ` : ''}{r.by === 'farmer' ? 'Farmer' : 'Worker'} asked to resume at {new Date(r.at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
                                {' · '}{r.status === 'accepted' ? 'accepted' : r.status === 'declined' ? 'declined by the other side' : r.status === 'expired' ? 'no answer (expired)' : 'waiting'}
                            </li>
                        ))}
                    </ul>
                )}
            </div>
            <div className="flex items-center gap-2">
                <span className="text-xs font-bold text-gray-700 shrink-0">{who} gets</span>
                <input type="number" min="0" max="100" value={pct} onChange={(e) => setPct(e.target.value)}
                    className="w-20 px-2 py-2 bg-white border border-gray-200 rounded-lg text-sm font-bold text-center focus:ring-2 focus:ring-emerald-500 outline-none" />
                <span className="text-xs font-bold text-gray-700">%</span>
                {[0, 50, 100].map(v => (
                    <button key={v} type="button" onClick={() => setPct(String(v))}
                        className={`px-2.5 py-1.5 rounded-lg text-[11px] font-black border ${Number(pct) === v && pct !== '' ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white text-gray-600 border-gray-200'}`}>
                        {v === 0 ? '0 (refund)' : v === 100 ? '100 (complete)' : `${v}%`}
                    </button>
                ))}
            </div>
            {job.isCash && (
                <label className="flex items-start gap-2 text-[11px] text-gray-700 font-medium">
                    <input type="checkbox" checked={cashCollected} onChange={(e) => setCashCollected(e.target.checked)} className="mt-0.5" />
                    <span>The worker already received this cash from the farmer (confirmed with both)</span>
                </label>
            )}
            {pct !== '' && (
                <div className="text-[11px] bg-white rounded-xl border border-gray-100 p-3 space-y-1">
                    <p><span className="text-gray-500">{who} pay:</span> <b>{inr(workerGross)}</b> ({inr(workerNet)} after {job.commissionRate}% commission){job.travelCharge > 0 && !job.isCash ? ` + travel ${inr(job.travelCharge)}` : ''}</p>
                    {job.isTeamContract && job.teamSize > 0 && (
                        <p><span className="text-gray-500">Each of {job.teamSize}:</span> about <b>{inr(Math.floor(workerGross * 100 / job.teamSize) / 100)}</b> (equal split; offline members' shares go to the leader)</p>
                    )}
                    {job.isCash ? (
                        cashCollected || p === 0
                            ? <p><span className="text-gray-500">Result:</span> job closes now{p > 0 ? '; commission is taken from the worker' : ', nothing is collected'}.</p>
                            : <p><span className="text-gray-500">Result:</span> the farmer now owes <b>{inr(workerGross)}</b> + fee in cash / UPI QR, then gives the End OTP.</p>
                    ) : (
                        <p><span className="text-gray-500">Farmer refund:</span> <b>{inr(job.agreedPay - workerGross)}</b> to wallet (when every worker on the booking is finished).</p>
                    )}
                </div>
            )}
        </div>
    );
};

const AdminDisputes = () => {
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const [disputes, setDisputes] = useState([]);
    const [loading, setLoading] = useState(true);
    const [statusFilter, setStatusFilter] = useState('');
    const [searchTerm, setSearchTerm] = useState('');
    const [selectedDispute, setSelectedDispute] = useState(null);
    const [isDetailsModalOpen, setIsDetailsModalOpen] = useState(false);
    const [resolutionNotes, setResolutionNotes] = useState('');
    const [resolutionType, setResolutionType] = useState('');
    const [amount, setAmount] = useState('');
    const [workerPct, setWorkerPct] = useState('');
    const [cashCollected, setCashCollected] = useState(false);
    const [submitting, setSubmitting] = useState(false);

    // Role Separation: Support Agent (investigate/view) vs Support Supervisor (financial resolve)
    const currentUser = authStorage.getUserData('admin') || {};
    const canManage = useMemo(() => {
        if (!currentUser) return false;
        if (currentUser.role === 'super_admin' || currentUser.role === 'SUPER_ADMIN') return true;
        return currentUser.permissions?.['disputes.manage'] === true;
    }, [currentUser]);

    useEffect(() => {
        fetchDisputes();
    }, [statusFilter]);

    const disputeIdParam = searchParams.get('disputeId');
    useEffect(() => {
        if (disputeIdParam) {
            handleViewDetails(disputeIdParam);
        }
    }, [disputeIdParam]);

    const fetchDisputes = async () => {
        try {
            setLoading(true);
            const response = await adminDisputeService.getDisputes({ status: statusFilter });
            if (response.success) {
                setDisputes(response.data);
            }
        } catch (error) {
            toastManager.error('Failed to fetch disputes');
        } finally {
            setLoading(false);
        }
    };

    const filteredDisputes = disputes.filter(d =>
        (bookingOf(d)?.bookingNumber || '').toLowerCase().includes(searchTerm.toLowerCase()) ||
        (d.raiser?.name || '').toLowerCase().includes(searchTerm.toLowerCase()) ||
        (d.reason || '').toLowerCase().includes(searchTerm.toLowerCase())
    ).sort((a, b) => (b.priority === 'URGENT') - (a.priority === 'URGENT'));

    const handleViewDetails = async (id) => {
        try {
            const response = await adminDisputeService.getDisputeById(id);
            if (response.success) {
                setSelectedDispute(response.data);
                setResolutionNotes(response.data.resolutionNotes || '');
                setResolutionType('');
                setAmount('');
                setWorkerPct('');
                setCashCollected(false);
                setIsDetailsModalOpen(true);
            }
        } catch (error) {
            toastManager.error('Failed to fetch dispute details');
        }
    };

    const handleResolve = async (dismiss = false) => {
        if (!resolutionNotes.trim()) {
            return toastManager.error('Please enter resolution notes');
        }
        // one HOURLY / THEKA worker job: the decision is the worker's share of the agreed pay
        const job = selectedDispute?.workerJob;
        if (!dismiss && job?.canDecide) {
            const p = Number(workerPct);
            if (workerPct === '' || !Number.isFinite(p) || p < 0 || p > 100) return toastManager.error("Enter the worker's share (0–100 %)");
            try {
                setSubmitting(true);
                const response = await adminDisputeService.resolveDispute(selectedDispute._id, {
                    resolutionType: p === 100 ? 'ADMIN_COMPLETION_OVERRIDE' : p === 0 ? 'FULL_REFUND_TO_FARMER' : 'PARTIAL_SETTLEMENT',
                    resolutionNotes, workerPayoutPercent: p, cashCollected
                });
                if (response.success) {
                    toastManager.success('Decision saved and applied');
                    refreshAdminCounts();
                    setIsDetailsModalOpen(false);
                    fetchDisputes();
                }
            } catch (error) {
                toastManager.error(error?.response?.data?.message || 'Failed to apply the decision');
            } finally {
                setSubmitting(false);
            }
            return;
        }
        const chosen = RESOLUTIONS.find(r => r.id === resolutionType);
        if (!dismiss && !chosen) return toastManager.error('Select a resolution');
        if (!dismiss && chosen.amount && !(Number(amount) > 0)) return toastManager.error('Enter the amount');

        try {
            setSubmitting(true);
            const response = await adminDisputeService.resolveDispute(selectedDispute._id, {
                resolutionType: dismiss ? 'DISMISSED_NO_ACTION' : chosen.id,
                resolutionNotes,
                ...(!dismiss && chosen.amount ? { [chosen.amount]: Number(amount) } : {})
            });
            if (response.success) {
                toastManager.success(dismiss ? 'Dispute dismissed' : 'Dispute resolved');
                refreshAdminCounts();
                setIsDetailsModalOpen(false);
                fetchDisputes();
            }
        } catch (error) {
            toastManager.error(error?.response?.data?.message || 'Failed to update dispute');
        } finally {
            setSubmitting(false);
        }
    };

    const handleMarkMemberPaid = async () => {
        if (!resolutionNotes.trim()) return toastManager.error('Write in the notes how you confirmed the payment (e.g. called both, member confirmed)');
        try {
            setSubmitting(true);
            const response = await adminDisputeService.markMemberPayoutPaid(selectedDispute._id, resolutionNotes.trim());
            if (response.success) {
                toastManager.success(response.message || 'Member payment recorded');
                refreshAdminCounts();
                setIsDetailsModalOpen(false);
                fetchDisputes();
            }
        } catch (error) {
            toastManager.error(error?.response?.data?.message || 'Failed to record the member payment');
        } finally {
            setSubmitting(false);
        }
    };

    const handleMarkDuesPaid = async () => {
        try {
            setSubmitting(true);
            const response = await adminDisputeService.markDuesPaid(selectedDispute._id, resolutionNotes);
            if (response.success) {
                toastManager.success(response.message || 'Dues recorded as paid');
                refreshAdminCounts();
                setIsDetailsModalOpen(false);
                fetchDisputes();
            }
        } catch (error) {
            toastManager.error(error?.response?.data?.message || 'Failed to record dues payment');
        } finally {
            setSubmitting(false);
        }
    };

    const getStatusBadge = (status) => {
        const styles = {
            OPEN: 'bg-amber-100 text-amber-700 border-amber-200',
            UNDER_REVIEW: 'bg-blue-100 text-blue-700 border-blue-200',
            RESOLVED: 'bg-emerald-100 text-emerald-700 border-emerald-200',
            PARTIAL_SETTLEMENT: 'bg-emerald-100 text-emerald-700 border-emerald-200',
            DISMISSED: 'bg-gray-100 text-gray-700 border-gray-200',
            pending: 'bg-amber-100 text-amber-700 border-amber-200',
            investigating: 'bg-blue-100 text-blue-700 border-blue-200',
            resolved: 'bg-emerald-100 text-emerald-700 border-emerald-200',
            dismissed: 'bg-gray-100 text-gray-700 border-gray-200'
        };
        return (
            <span className={`px-2.5 py-1 rounded-full text-xs font-bold border ${styles[status] || styles.OPEN}`}>
                {String(status).replace('_', ' ').toUpperCase()}
            </span>
        );
    };

    return (
        <div className="p-6">
            {/* Header */}
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-8">
                <div>
                    <h1 className="text-2xl font-black text-gray-900 flex items-center gap-2">
                        <FiAlertTriangle className="text-primary-600" />
                        Dispute Management
                    </h1>
                    <p className="text-gray-500 text-sm mt-1">Review and resolve complaints from Farmers and Vendors.</p>
                </div>

                <div className="flex flex-col sm:flex-row items-center gap-3">
                    <div className="relative w-full sm:w-64">
                        <FiSearch className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                        <input
                            type="text"
                            placeholder="Search disputes..."
                            value={searchTerm}
                            onChange={(e) => setSearchTerm(e.target.value)}
                            className="w-full pl-10 pr-4 py-2 bg-white border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-primary-500 outline-none"
                        />
                    </div>
                    <div className="relative w-full sm:w-auto">
                        <FiFilter className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                        <select
                            value={statusFilter}
                            onChange={(e) => setStatusFilter(e.target.value)}
                            className="w-full pl-10 pr-4 py-2 bg-white border border-gray-200 rounded-xl text-sm font-medium focus:ring-2 focus:ring-primary-500 outline-none appearance-none cursor-pointer"
                        >
                            <option value="">All Statuses</option>
                            <option value="OPEN">Open</option>
                            <option value="UNDER_REVIEW">Under review</option>
                            <option value="RESOLVED">Resolved</option>
                            <option value="PARTIAL_SETTLEMENT">Partial settlement</option>
                            <option value="DISMISSED">Dismissed</option>
                        </select>
                    </div>
                </div>
            </div>

            {/* List Table */}
            <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
                <table className="w-full text-left">
                    <thead className="bg-gray-50 border-b border-gray-100 text-[11px] font-black text-gray-400 uppercase tracking-widest">
                        <tr>
                            <th className="px-6 py-4">Booking #</th>
                            <th className="px-6 py-4">Raised By</th>
                            <th className="px-6 py-4">Reason</th>
                            <th className="px-6 py-4">Status</th>
                            <th className="px-6 py-4">Created At</th>
                            <th className="px-6 py-4 text-right">Actions</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50">
                        {loading ? (
                            Array(5).fill(0).map((_, i) => (
                                <tr key={i} className="animate-pulse">
                                    <td colSpan="6" className="px-6 py-4 h-16 bg-gray-50/50"></td>
                                </tr>
                            ))
                        ) : filteredDisputes.length === 0 ? (
                            <tr>
                                <td colSpan="6" className="px-6 py-12 text-center text-gray-400">
                                    <FiCheckCircle className="w-8 h-8 mx-auto mb-2 opacity-20" />
                                    No disputes found.
                                </td>
                            </tr>
                        ) : (
                            filteredDisputes.map((d) => (
                                <tr key={d._id} className="hover:bg-gray-50/50 transition-colors">
                                    <td className="px-6 py-4 font-bold text-gray-900">{bookingOf(d)?.bookingNumber || 'N/A'}</td>
                                    <td className="px-6 py-4 text-sm">
                                        <p className="font-bold text-gray-800">{d.raiser?.name}</p>
                                        <p className="text-xs text-gray-500">{d.raisedByRole}</p>
                                    </td>
                                    <td className="px-6 py-4 text-sm font-medium">
                                        {d.priority === 'URGENT' && <span className="mr-2 px-2 py-0.5 rounded-full text-[10px] font-black bg-red-100 text-red-700 border border-red-200">URGENT</span>}
                                        {d.reason}
                                        {(d.sourceTicketNumber || d.sourceTicketId) && (
                                            <span className="ml-2 px-1.5 py-0.5 rounded-md text-[9px] font-bold bg-blue-50 text-blue-700 border border-blue-200" title="Originated from Support Ticket">
                                                From Ticket #{d.sourceTicketNumber || d.sourceTicketId?.ticketNumber || ''}
                                            </span>
                                        )}
                                    </td>
                                    <td className="px-6 py-4">{getStatusBadge(d.status)}</td>
                                    <td className="px-6 py-4 text-[10px] text-gray-500 font-mono">
                                        {new Date(d.createdAt).toLocaleString()}
                                    </td>
                                    <td className="px-6 py-4 text-right">
                                        <button
                                            onClick={() => handleViewDetails(d._id)}
                                            className="p-2 bg-primary-50 text-primary-600 rounded-lg hover:bg-primary-100 transition-colors"
                                        >
                                            <FiEye className="w-4 h-4" />
                                        </button>
                                    </td>
                                </tr>
                            ))
                        )}
                    </tbody>
                </table>
            </div>

            {/* Details Modal */}
            <Modal
                isOpen={isDetailsModalOpen}
                onClose={() => setIsDetailsModalOpen(false)}
                title="Dispute Details & Resolution"
            >
                {selectedDispute && (
                    <div className="space-y-6">
                        {/* Lane Bridging: Source Support Ticket Banner */}
                        {(selectedDispute.sourceTicketId || selectedDispute.sourceTicketNumber) && (
                            <div className="p-3.5 bg-blue-50 border border-blue-200 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                                <div className="flex items-center gap-2.5">
                                    <span className="p-2 bg-blue-100 text-blue-700 rounded-xl shrink-0">
                                        <FiMessageSquare className="w-4 h-4" />
                                    </span>
                                    <div>
                                        <p className="text-[10px] font-bold uppercase tracking-wider text-blue-600">Originated from Support Ticket</p>
                                        <p className="text-xs font-black text-blue-950">
                                            #{selectedDispute.sourceTicketNumber || selectedDispute.sourceTicketId?.ticketNumber || 'Ticket'}
                                            {selectedDispute.sourceTicketId?.subject && ` — "${selectedDispute.sourceTicketId.subject}"`}
                                        </p>
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => {
                                        const ticketRef = selectedDispute.sourceTicketId?._id || selectedDispute.sourceTicketId || selectedDispute.sourceTicketNumber || '';
                                        setIsDetailsModalOpen(false);
                                        navigate(ticketRef ? `/admin/support?ticketId=${encodeURIComponent(ticketRef)}` : '/admin/support');
                                    }}
                                    className="px-3 py-1.5 bg-white border border-blue-200 text-blue-700 hover:bg-blue-100/50 rounded-xl text-xs font-bold transition-colors shrink-0 cursor-pointer"
                                >
                                    Open Support Lane →
                                </button>
                            </div>
                        )}

                        {/* Users Info */}
                        <div className="grid grid-cols-2 gap-4">
                            <div className="p-3 bg-gray-50 rounded-xl border border-gray-100">
                                <p className="text-[10px] font-bold text-gray-400 uppercase mb-1">Raised By</p>
                                <p className="font-bold text-gray-800 text-sm">{selectedDispute.raiser?.name}</p>
                                <p className="text-xs text-gray-500">{selectedDispute.raisedByRole}</p>
                                <p className="text-xs text-gray-500 mt-1">📞 {selectedDispute.raiser?.phone}</p>
                            </div>
                            <div className="p-3 bg-gray-50 rounded-xl border border-gray-100">
                                <p className="text-[10px] font-bold text-gray-400 uppercase mb-1">Booking Info</p>
                                <p className="font-bold text-gray-800 text-sm">#{bookingOf(selectedDispute)?.bookingNumber}</p>
                                <p className="text-xs text-gray-500">Status: {bookingOf(selectedDispute)?.status}</p>
                                {(selectedDispute.vendorBookingId?.userId?.name || selectedDispute.workerRequestId?.farmerId?.name) && (
                                    <p className="text-xs text-gray-500 mt-1">
                                        Farmer: {selectedDispute.vendorBookingId?.userId?.name || selectedDispute.workerRequestId?.farmerId?.name}
                                        {(selectedDispute.vendorBookingId?.userId?.phone || selectedDispute.workerRequestId?.farmerId?.phone) &&
                                            ` · 📞 ${selectedDispute.vendorBookingId?.userId?.phone || selectedDispute.workerRequestId?.farmerId?.phone}`}
                                    </p>
                                )}
                                {selectedDispute.vendorBookingId?.vendorId && (
                                    <p className="text-xs text-gray-500 mt-0.5">
                                        Vendor: {selectedDispute.vendorBookingId.vendorId.businessName || selectedDispute.vendorBookingId.vendorId.name}
                                        {selectedDispute.vendorBookingId.vendorId.phone && ` · 📞 ${selectedDispute.vendorBookingId.vendorId.phone}`}
                                    </p>
                                )}
                                {selectedDispute.workerJob?.workerName && (
                                    <p className="text-xs text-gray-500 mt-0.5">
                                        Worker: {selectedDispute.workerJob.workerName}
                                        {selectedDispute.workerJob.workerPhone && ` · 📞 ${selectedDispute.workerJob.workerPhone}`}
                                    </p>
                                )}
                                {bookingOf(selectedDispute)?._id && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setIsDetailsModalOpen(false);
                                            navigate(`/admin/bookings/${bookingOf(selectedDispute)._id}`);
                                        }}
                                        className="text-[10px] text-primary-600 font-bold mt-1 hover:underline cursor-pointer"
                                    >
                                        View Full Booking →
                                    </button>
                                )}
                            </div>
                        </div>

                        {/* Complaint Box */}
                        <div className="p-4 bg-primary-50/50 rounded-2xl border border-primary-100">
                            <div className="flex items-center gap-2 mb-2">
                                <FiMessageSquare className="text-primary-600" />
                                <span className="text-sm font-black text-primary-900 underline decoration-primary-200">Complaint Details</span>
                            </div>
                            <p className="text-xs font-bold text-primary-800 mb-1">{selectedDispute.reason}</p>
                            <p className="text-sm text-gray-700 leading-relaxed italic">"{selectedDispute.description}"</p>
                        </div>

                        {/* Attachments */}
                        {(selectedDispute.evidence?.length > 0 || selectedDispute.attachments?.length > 0) && (
                            <div>
                                <p className="text-xs font-bold text-gray-400 uppercase mb-3 flex items-center gap-2">
                                    <FiImage /> Attachments / Evidence
                                </p>
                                <div className="grid grid-cols-2 gap-2">
                                    {(selectedDispute.evidence?.length > 0
                                        ? selectedDispute.evidence.map(e => ({ url: e.url, caption: e.caption, by: e.uploaderRole }))
                                        : selectedDispute.attachments.map(url => ({ url }))
                                    ).map(({ url: img, caption, by }, i) => (
                                        <div key={i} className="aspect-square rounded-xl overflow-hidden border border-gray-200 group relative">
                                            <img src={img} alt={caption || 'evidence'} className="w-full h-full object-cover" />
                                            {caption && (
                                                <span className="absolute bottom-0 inset-x-0 bg-black/60 text-white text-[10px] font-bold px-2 py-1">
                                                    {caption}{by ? ` · ${by}` : ''}
                                                </span>
                                            )}
                                            <button
                                                onClick={() => window.open(img, '_blank')}
                                                className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-white text-xs font-bold"
                                            >
                                                Preview
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}

                        {/* Team theka: the Team Leader paying a team member */}
                        {selectedDispute.memberPayout && (() => {
                            const mp = selectedDispute.memberPayout;
                            return (
                                <div className={`p-4 rounded-2xl border-2 space-y-2 ${mp.status === 'PAID' ? 'border-emerald-200 bg-emerald-50/60' : 'border-amber-200 bg-amber-50/60'}`}>
                                    <p className="text-sm font-black text-gray-900">Team member payment · {inr(mp.amount)}</p>
                                    <p className="text-[11px] text-gray-700">
                                        Leader <b>{mp.leader?.name}</b>{mp.leader?.phone ? ` (📞 ${mp.leader.phone})` : ''} owes member <b>{mp.member?.name}</b>{mp.member?.phone ? ` (📞 ${mp.member.phone})` : ''}{mp.member?.isOfflineMember ? ', offline member' : ''}
                                        {mp.workTitle ? ` for ${mp.workTitle}` : ''}.
                                    </p>
                                    <p className="text-[11px] text-gray-600">
                                        {mp.source === 'cash' ? 'Cash job: the leader collected the team\'s cash.' : 'Paid online: the member\'s share is held in the leader\'s wallet (not withdrawable) until confirmed.'}
                                        {' '}Normally confirmed {mp.confirmMethod === 'sms_otp' ? 'by the SMS code the member gives the leader' : mp.confirmMethod === 'leader_confirm' ? 'by the Team Leader (member has no phone)' : 'by the member in their app'}.
                                    </p>
                                    {mp.status === 'PAID' ? (
                                        <p className="text-[11px] font-bold text-emerald-700">Confirmed{mp.confirmedBy ? ` (${mp.confirmedBy.replace('_', ' ')})` : ''}{mp.confirmedAt ? ` on ${new Date(mp.confirmedAt).toLocaleDateString()}` : ''}.</p>
                                    ) : canManage ? (
                                        <>
                                            <p className="text-[11px] text-gray-600">Call both. If the member confirms they were paid, write that in the notes below and mark it paid. {mp.source === 'online_held' ? 'This releases the held money to the leader.' : ''}</p>
                                            <button type="button" onClick={handleMarkMemberPaid} disabled={submitting}
                                                className="w-full py-2.5 bg-emerald-600 text-white rounded-xl text-xs font-black disabled:opacity-50">
                                                Mark member paid ({inr(mp.amount)})
                                            </button>
                                        </>
                                    ) : (
                                        <p className="text-[11px] text-amber-800">A Support Supervisor (disputes.manage) can mark this paid.</p>
                                    )}
                                </div>
                            );
                        })()}

                        {/* Resolution Form */}
                        <div className="space-y-3 pt-4 border-t border-gray-100">
                            <p className="text-sm font-bold text-gray-800 flex items-center gap-2">
                                <FiCheckCircle className="text-emerald-500" />
                                Resolution Notes
                            </p>
                            <textarea
                                value={resolutionNotes}
                                onChange={(e) => setResolutionNotes(e.target.value)}
                                placeholder="Details of your investigation or decision..."
                                className="w-full h-24 p-4 bg-gray-50 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-emerald-500 outline-none"
                                disabled={TERMINAL.includes(selectedDispute.status)}
                            />

                            {/* Buttons & Supervisor Authorization Check */}
                            {!TERMINAL.includes(selectedDispute.status) ? (
                                !canManage ? (
                                    <div className="p-3.5 bg-amber-50/80 border border-amber-200 rounded-xl text-xs space-y-1">
                                        <p className="font-bold flex items-center gap-1.5 text-amber-900">
                                            <FiLock className="text-amber-700" />
                                            Supervisor Authorization Required
                                        </p>
                                        <p className="text-[11px] text-amber-800 leading-relaxed">
                                            Support Agents can inspect evidence, review bookings, and add notes. Finalizing financial actions (refunds, penalties, billing override) requires <strong>Support Supervisor</strong> authorization (<code>disputes.manage</code>).
                                        </p>
                                    </div>
                                ) : (
                                    <>
                                    {selectedDispute.workerJob?.canDecide ? (
                                        <WorkerJobDecision job={selectedDispute.workerJob} pct={workerPct} setPct={setWorkerPct} cashCollected={cashCollected} setCashCollected={setCashCollected} />
                                    ) : (<>
                                    {selectedDispute.workerJob && (
                                        <p className="text-[11px] p-2.5 rounded-xl bg-gray-50 border border-gray-100 text-gray-600">{selectedDispute.workerJob.staleDay ? `This dispute is about day ${selectedDispute.workerJob.disputeDay}, which is already closed. It cannot change another day's pay. ` : `This worker job is already completed or cancelled${selectedDispute.workerJob.ruling ? ` (worker got ${selectedDispute.workerJob.ruling.workerPercent}%)` : ''}. You can issue a post-booking refund, penalise the worker, or dismiss the dispute.`}</p>
                                    )}
                                    {(() => {
                                        const linkedStatus = String(bookingOf(selectedDispute)?.status || '').toLowerCase();
                                        const isTerminalBooking = ['completed', 'cancelled', 'rejected', 'expired'].includes(linkedStatus);
                                        const domain = selectedDispute.bookingDomain;
                                        const filteredOptions = RESOLUTIONS.filter((r) => {
                                            if (domain && !r.domains.includes(domain)) return false;
                                            if (isTerminalBooking && ['ADMIN_COMPLETION_OVERRIDE', 'BOOKING_CANCELLED_BY_ADMIN'].includes(r.id)) return false;
                                            if (r.id === 'FARMER_PAYMENT_DEFAULT' && ['cancelled', 'rejected', 'expired'].includes(linkedStatus)) return false;
                                            return true;
                                        });
                                        return (
                                            <select
                                                value={resolutionType}
                                                onChange={(e) => setResolutionType(e.target.value)}
                                                className="w-full px-3 py-2.5 bg-white border border-gray-200 rounded-xl text-sm font-medium focus:ring-2 focus:ring-emerald-500 outline-none"
                                            >
                                                <option value="">Select resolution…</option>
                                                {filteredOptions.map(r => <option key={r.id} value={r.id}>{r.label}</option>)}
                                            </select>
                                        );
                                    })()}
                                    {RESOLUTIONS.find(r => r.id === resolutionType)?.amount && (
                                        <input
                                            type="number" min="1" value={amount} onChange={(e) => setAmount(e.target.value)}
                                            placeholder="Amount (₹)"
                                            className="w-full px-3 py-2.5 bg-white border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-emerald-500 outline-none"
                                        />
                                    )}
                                    </>)}
                                    <div className="flex gap-3 pt-2">
                                        <button
                                            onClick={() => handleResolve(true)}
                                            disabled={submitting}
                                            className="flex-1 py-3 bg-gray-100 text-gray-600 rounded-xl text-sm font-bold hover:bg-gray-200 transition-colors"
                                        >
                                            <FiXCircle className="inline mr-2" />
                                            Dismiss
                                        </button>
                                        <button
                                            onClick={() => handleResolve(false)}
                                            disabled={submitting}
                                            className="flex-1 py-3 bg-emerald-600 text-white rounded-xl text-sm font-bold shadow-lg shadow-emerald-200 active:scale-95 transition-transform"
                                        >
                                            <FiCheckCircle className="inline mr-2" />
                                            Resolve
                                        </button>
                                    </div>
                                    </>
                                )
                            ) : (
                                <div className="p-3 bg-emerald-50 text-emerald-800 rounded-xl flex items-center gap-3">
                                    <FiCheckCircle size={20} />
                                    <div>
                                        <p className="text-xs font-bold">Case Closed</p>
                                        <p className="text-[10px] opacity-80">Resolved by {selectedDispute.resolvedBy?.name} on {new Date(selectedDispute.resolvedAt).toLocaleDateString()}</p>
                                    </div>
                                </div>
                            )}
                            {TERMINAL.includes(selectedDispute.status) && selectedDispute.resolutionType === 'FARMER_PAYMENT_DEFAULT' && (
                                <div className="p-3.5 bg-amber-50/80 border border-amber-200 rounded-xl text-xs space-y-2">
                                    <p className="font-bold text-amber-900">
                                        Farmer dues: ₹{selectedDispute.resolutionFinancials?.duesCreatedForFarmer || 0}
                                        {' · '}Paid to vendor by platform: ₹{selectedDispute.resolutionFinancials?.paidToVendorByPlatform || 0}
                                    </p>
                                    <p className="text-[11px] text-amber-800 leading-relaxed">
                                        The farmer cannot book again until the dues are cleared. They can pay from their wallet, or you can record a payment collected outside the app.
                                    </p>
                                    {canManage && (
                                        <button
                                            onClick={handleMarkDuesPaid}
                                            disabled={submitting}
                                            className="w-full py-2.5 bg-amber-600 text-white rounded-xl text-xs font-bold active:scale-95 transition-transform disabled:opacity-50"
                                        >
                                            Record dues as paid (collected outside the app)
                                        </button>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>
                )}
            </Modal>
        </div>
    );
};

export default AdminDisputes;
