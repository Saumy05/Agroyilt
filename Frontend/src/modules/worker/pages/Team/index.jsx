import React, { useState, useEffect } from 'react';
import { confirmAction } from '../../../../utils/confirmAction';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { 
  FiArrowLeft, FiUsers, FiUserPlus, FiUserCheck, FiUserX, 
  FiCheck, FiX, FiLogOut, FiUser, FiStar, FiCalendar, FiArrowRight,
  FiPhone, FiAward, FiActivity, FiLayers, FiEdit2, FiCreditCard
} from 'react-icons/fi';
import { workerTheme as themeColors } from '../../../../theme';
import api from '../../../../services/api';
import { toastManager } from '../../../../utils/toastManager';
import { useSocket } from '../../../../context/SocketContext';
import Header from '../../components/layout/Header';
import DobInput from '../../../../components/common/DobInput';
import { getDobError, toDateInputValue } from '../../../../utils/age';
import workerRequestService from '../../../../services/workerRequestService';
import { useWorkCategories } from '../../../../hooks/useWorkCategories';
import { waitForServerPayment } from '../../../../utils/paymentRecovery';

const loadRazorpay = () => new Promise((resolve) => {
  if (window.Razorpay) return resolve(true);
  const script = document.createElement('script');
  script.src = 'https://checkout.razorpay.com/v1/checkout.js';
  script.onload = () => resolve(true);
  script.onerror = () => resolve(false);
  document.body.appendChild(script);
});

const WorkerTeam = () => {
  // The work types are the admin's list, the same one farmers ask for
  const { names: PRESET_SKILLS, canonicalList } = useWorkCategories();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [team, setTeam] = useState(null);
  const [members, setMembers] = useState([]);
  const [leader, setLeader] = useState(null);
  const [incomingRequests, setIncomingRequests] = useState([]);
  const [outgoingRequests, setOutgoingRequests] = useState([]);
  const [groupRequestsCount, setGroupRequestsCount] = useState(0);
  
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [searchLoading, setSearchLoading] = useState(false);
  
  // Current user's profile
  const [profile, setProfile] = useState(null);

  // Offline member registration & edit modal (A6)
  const [isOfflineModalOpen, setIsOfflineModalOpen] = useState(false);
  const [submittingOffline, setSubmittingOffline] = useState(false);
  const [editingMemberId, setEditingMemberId] = useState(null);
  const [offlineForm, setOfflineForm] = useState({
    name: '',
    phone: '',
    skills: ['General Farm Labour'],
    dailyRate: '',
    experienceYears: 1
  });

  const [customSkillInput, setCustomSkillInput] = useState('');

  // Registration fee for offline members: the admin's worker fee, paid by the Team Leader
  const [offlineMemberFee, setOfflineMemberFee] = useState(0);
  const [feeMethod, setFeeMethod] = useState('wallet'); // 'wallet' | 'online'
  const [feeSheetMember, setFeeSheetMember] = useState(null);
  const [payingFee, setPayingFee] = useState(false);
  const walletBalance = Number(profile?.wallet?.balance) || 0;

  /** Pays the member's fee; resolves true once the member is active. Amounts come from the server. */
  const payMemberFee = async (memberId, method) => {
    if (method === 'wallet') {
      const res = await api.post(`/workers/team/offline-member/${memberId}/fee/wallet`);
      toastManager.success(res.data.message || 'Registration fee paid');
      return true;
    }
    if (!(await loadRazorpay())) throw new Error('Payment could not load. Check your internet.');
    const orderRes = await api.post(`/workers/team/offline-member/${memberId}/fee/order`);
    if (orderRes.data.free) {
      toastManager.success(orderRes.data.message);
      return true;
    }
    const order = orderRes.data.data;
    const key = order.key || import.meta.env.VITE_RAZORPAY_KEY_ID;
    if (!key) throw new Error('Online payment is not configured.');
    // Razorpay can say "failed"/closed after a UPI app paid; the server may already have activated the member (verify call or webhook)
    const recoverIfPaid = async (failMessage) => {
      const paid = await waitForServerPayment(async () => {
        const r = await api.get('/workers/team/me');
        const m = (r.data?.members || []).find(x => String(x._id) === String(memberId));
        return !!m && m.registrationFeeStatus === 'PAID';
      });
      if (paid) {
        toastManager.success('Registration fee paid');
        return true;
      }
      if (failMessage) throw new Error(failMessage);
      return false;
    };
    return new Promise((resolve, reject) => {
      const rzp = new window.Razorpay({
        key,
        amount: Math.round(order.amount * 100),
        currency: order.currency || 'INR',
        order_id: order.orderId,
        name: 'AgroYilt',
        description: 'Team member registration fee',
        handler: async (response) => {
          try {
            const res = await api.post('/workers/team/offline-member/fee/verify', {
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature
            });
            toastManager.success(res.data.message || 'Registration fee paid');
            resolve(true);
          } catch (err) {
            reject(err);
          }
        },
        modal: { ondismiss: () => { recoverIfPaid().then(resolve, reject); } },
        theme: { color: '#059669' }
      });
      rzp.on('payment.failed', (resp) => {
        recoverIfPaid(resp?.error?.description || 'Payment failed').then(resolve, reject);
      });
      rzp.open();
    });
  };

  const handlePayFeeFromSheet = async (method) => {
    if (!feeSheetMember) return;
    try {
      setPayingFee(true);
      const paid = await payMemberFee(feeSheetMember._id, method);
      if (paid) {
        setFeeSheetMember(null);
        fetchData();
      }
    } catch (err) {
      toastManager.error(err.response?.data?.message || err.message || 'Registration fee payment failed');
    } finally {
      setPayingFee(false);
    }
  };

  const openAddOfflineModal = () => {
    setEditingMemberId(null);
    setOfflineForm({ name: '', phone: '', gender: 'male', dateOfBirth: '', skills: ['General Farm Labour'], dailyRate: '', experienceYears: 1 });
    setIsOfflineModalOpen(true);
  };

  const openEditOfflineModal = (member) => {
    setEditingMemberId(member._id);
    const skillsList = Array.isArray(member.skills) && member.skills.length > 0 
      ? canonicalList(member.skills) 
      : (member.serviceCategory ? [member.serviceCategory] : ['General Farm Labour']);
    setOfflineForm({
      name: member.name || '',
      phone: member.phone || '',
      gender: member.gender || 'male',
      dateOfBirth: toDateInputValue(member.dateOfBirth),
      skills: skillsList,
      dailyRate: member.dailyRate || '',
      experienceYears: member.experienceYears || 1
    });
    setIsOfflineModalOpen(true);
  };

  const toggleSkill = (skill) => {
    setOfflineForm(prev => {
      const exists = prev.skills.includes(skill);
      if (exists) {
        if (prev.skills.length === 1) return prev; // keep at least 1
        return { ...prev, skills: prev.skills.filter(s => s !== skill) };
      } else {
        return { ...prev, skills: [...prev.skills, skill] };
      }
    });
  };

  const handleAddCustomSkill = (e) => {
    e.preventDefault();
    const trimmed = customSkillInput.trim();
    if (!trimmed) return;
    if (!offlineForm.skills.includes(trimmed)) {
      setOfflineForm(prev => ({ ...prev, skills: [...prev.skills, trimmed] }));
    }
    setCustomSkillInput('');
  };

  const handleSaveOfflineMember = async (e) => {
    e.preventDefault();
    if (!offlineForm.name.trim()) {
      toastManager.error('Please enter member name');
      return;
    }
    // Existing members added before DOB was collected may not have one; new members must
    const dobError = getDobError(offlineForm.dateOfBirth, { required: !editingMemberId });
    if (dobError) {
      toastManager.error(dobError);
      return;
    }
    if (!editingMemberId && offlineMemberFee > 0 && feeMethod === 'wallet' && walletBalance < offlineMemberFee) {
      toastManager.error('Wallet balance is low for the registration fee. Choose Pay Online.');
      return;
    }
    try {
      setSubmittingOffline(true);
      const payload = {
        name: offlineForm.name.trim(),
        phone: offlineForm.phone.trim() || undefined,
        gender: offlineForm.gender || 'male',
        dateOfBirth: offlineForm.dateOfBirth || undefined,
        skills: offlineForm.skills,
        dailyRate: offlineForm.dailyRate ? Number(offlineForm.dailyRate) : undefined,
        experienceYears: offlineForm.experienceYears ? Number(offlineForm.experienceYears) : 1
      };

      let res;
      if (editingMemberId) {
        res = await api.put(`/workers/team/offline-member/${editingMemberId}`, payload);
      } else {
        res = await api.post('/workers/team/offline-member', payload);
      }

      if (res.data.success && res.data.feeRequired && res.data.member?._id) {
        // member saved but inactive: pay the fee now; if that fails it can be paid from the member list
        let paid = false;
        try {
          paid = await payMemberFee(res.data.member._id, feeMethod);
        } catch (err) {
          toastManager.error(err.response?.data?.message || err.message || 'Registration fee payment failed');
        }
        if (!paid) toastManager.info('Member saved. Pay the registration fee from your team list to activate them.', { duration: 6000 });
      } else if (res.data.success) {
        toastManager.success(res.data.message || (editingMemberId ? 'Offline member updated successfully!' : 'Offline member added successfully!'));
      }

      if (res.data.success) {
        setIsOfflineModalOpen(false);
        setEditingMemberId(null);
        setOfflineForm({ name: '', phone: '', gender: 'male', dateOfBirth: '', skills: ['General Farm Labour'], dailyRate: '', experienceYears: 1 });
        setProfile(prev => ({ ...prev, workerType: 'TEAM_LEADER' }));
        fetchData();
      }
    } catch (err) {
      toastManager.error(err.response?.data?.message || 'Failed to save offline member');
    } finally {
      setSubmittingOffline(false);
    }
  };

  const socket = useSocket();

  useEffect(() => {
    fetchData();
  }, []);

  const fetchData = async () => {
    try {
      setLoading(true);
      // Fetch profile to get workerType
      const profileRes = await api.get('/workers/profile');
      let currentWorkerType = 'WORKER';
      if (profileRes.data.success) {
        setProfile(profileRes.data.worker);
        currentWorkerType = profileRes.data.worker.workerType;
      }

      // Registration fee the admin set for workers (applies to offline members; none set = free)
      api.get('/fees/config/WORKER')
        .then(r => setOfflineMemberFee(Number(r.data?.config?.amount) || 0))
        .catch(() => setOfflineMemberFee(0));

      // Fetch team
      const teamRes = await api.get('/workers/team/me');
      if (teamRes.data.success) {
        setTeam(teamRes.data.team);
        if (teamRes.data.members) setMembers(teamRes.data.members);
        if (teamRes.data.leader) setLeader(teamRes.data.leader);
      }

      // Fetch requests
      const reqRes = await api.get('/workers/team/requests');
      if (reqRes.data.success) {
        setIncomingRequests(reqRes.data.incoming || []);
        setOutgoingRequests(reqRes.data.outgoing || []);
      }

      // If TEAM_LEADER or worker without a team, fetch default eligible workers
      if (currentWorkerType === 'TEAM_LEADER' || !teamRes.data?.team) {
        try {
          const eligibleRes = await api.get('/workers/team/eligible-workers');
          if (eligibleRes.data.success) {
            setSearchResults(eligibleRes.data.workers || []);
          }
        } catch (err) {
          console.error("Failed to fetch default eligible workers", err);
        }
      }

      if (currentWorkerType === 'TEAM_LEADER') {
        try {
          const gRes = await workerRequestService.getGroupRequests();
          if (gRes.success && Array.isArray(gRes.data)) {
            const pendingCount = gRes.data.filter(r => ['pending', 'leader_accepted', 'collecting_members', 'selection_pending'].includes(r.status)).length;
            setGroupRequestsCount(pendingCount);
          }
        } catch (err) {
          console.error("Failed to fetch group requests count", err);
        }
      }

    } catch (error) {
      toastManager.error('Failed to load team data');
    } finally {
      setLoading(false);
    }
  };

  const handleSearch = async () => {
    if (searchQuery.length < 3) {
      toastManager.error('Please enter at least 3 characters');
      return;
    }
    try {
      setSearchLoading(true);
      const res = await api.get(`/workers/team/eligible-workers?query=${encodeURIComponent(searchQuery)}`);
      if (res.data.success) {
        setSearchResults(res.data.workers || []);
        if (res.data.workers.length === 0) toastManager.error('No eligible workers found');
      }
    } catch (error) {
      toastManager.error('Search failed');
    } finally {
      setSearchLoading(false);
    }
  };

  const sendRequest = async (receiverId, type) => {
    try {
      const res = await api.post('/workers/team/requests', { receiverId, type });
      if (res.data.success) {
        toastManager.success('Request sent successfully');
        setProfile(prev => ({ ...prev, workerType: 'TEAM_LEADER' }));
        fetchData();
        setSearchResults([]);
        setSearchQuery('');
      }
    } catch (error) {
      toastManager.error(error.response?.data?.message || 'Failed to send request');
    }
  };

  const acceptRequest = async (requestId) => {
    try {
      const res = await api.post(`/workers/team/requests/${requestId}/accept`);
      if (res.data.success) {
        toastManager.success('Request accepted');
        fetchData();
      }
    } catch (error) {
      toastManager.error(error.response?.data?.message || 'Failed to accept request');
    }
  };

  const rejectRequest = async (requestId) => {
    try {
      const res = await api.post(`/workers/team/requests/${requestId}/reject`);
      if (res.data.success) {
        toastManager.success('Request rejected');
        fetchData();
      }
    } catch (error) {
      toastManager.error('Failed to reject request');
    }
  };

  const removeMember = async (memberId) => {
    if (!(await confirmAction('Are you sure you want to remove this member?', { type: 'danger' }))) return;
    try {
      const res = await api.post('/workers/team/remove', { memberId });
      if (res.data.success) {
        toastManager.success('Member removed');
        fetchData();
      }
    } catch (error) {
      toastManager.error(error.response?.data?.message || 'Failed to remove member');
    }
  };

  const leaveTeam = async () => {
    if (!(await confirmAction('Are you sure you want to leave this team?\n\nYou will become an independent worker (0 teams) and can accept direct jobs or join another team.\n\nNote: You cannot leave while you have an active on-field job in progress.', { type: 'danger' }))) return;
    try {
      const res = await api.post('/workers/team/leave');
      if (res.data.success) {
        toastManager.success('You have left the team and are now an independent worker');
        fetchData();
      }
    } catch (error) {
      toastManager.error(error.response?.data?.message || 'Failed to leave team');
    }
  };

  const upgradeToLeader = async () => {
    try {
      setLoading(true);
      const res = await api.post('/workers/team/upgrade-to-leader');
      if (res.data.success) {
        toastManager.success('You are now a Team Leader!');
        setProfile(prev => ({ ...prev, workerType: 'TEAM_LEADER' }));
        fetchData();
      }
    } catch (error) {
      toastManager.error(error.response?.data?.message || 'Failed to upgrade');
      setLoading(false);
    }
  };

  const isOnlineStatus = (status) => {
    const s = String(status || '').toUpperCase();
    return s === 'ONLINE' || s === 'AVAILABLE' || s === 'ACTIVE';
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-50">
        <Header title="Team Management" showBack={true} />
        <div className="p-8 text-center flex flex-col items-center justify-center">
          <div className="w-10 h-10 border-4 border-blue-600 border-t-transparent rounded-full animate-spin mb-4" />
          <p className="text-sm font-semibold text-slate-500">Loading team information...</p>
        </div>
      </div>
    );
  }

  const isTeamLeader = profile?.workerType === 'TEAM_LEADER';
  const onlineMembersCount = members.filter(m => isOnlineStatus(m.status)).length;

  return (
    <div className="min-h-screen pb-24 bg-slate-50">
      <Header title={isTeamLeader ? "Team Management" : "My Team"} showBack={true} />

      <main className="p-4 space-y-5 max-w-2xl mx-auto">

        {/* Team Leader Quick Action: Group Booking Requests Banner */}
        {isTeamLeader && (
          <div 
            onClick={() => navigate('/worker/group-requests')}
            className="rounded-2xl p-4 cursor-pointer shadow-md active:scale-[0.99] transition-all bg-gradient-to-r from-blue-700 via-indigo-700 to-blue-800 text-white relative overflow-hidden"
          >
            <div className="absolute right-0 top-0 translate-x-4 -translate-y-4 w-32 h-32 bg-white/10 rounded-full blur-2xl pointer-events-none" />
            
            <div className="flex items-center justify-between relative z-10">
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 rounded-xl bg-white/20 backdrop-blur-md flex items-center justify-center text-white shrink-0 shadow-inner">
                  <FiLayers size={24} />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="font-black text-base tracking-tight">Group Booking Requests</h3>
                    {groupRequestsCount > 0 && (
                      <span className="px-2 py-0.5 bg-amber-400 text-slate-900 text-[10px] font-black rounded-full uppercase">
                        {groupRequestsCount} Active
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-blue-100 mt-0.5">
                    Manage incoming farm requests, rate negotiations & member selection
                  </p>
                </div>
              </div>
              <div className="w-8 h-8 rounded-full bg-white/20 flex items-center justify-center shrink-0 ml-2">
                <FiArrowRight size={16} />
              </div>
            </div>
          </div>
        )}

        {/* Team Status Card */}
        <div className="bg-white rounded-2xl p-5 shadow-sm border border-slate-100">
          <div className="flex items-start justify-between">
            <div>
              <span className={`text-[10px] font-black uppercase tracking-wider px-2.5 py-1 rounded-md ${
                isTeamLeader 
                  ? 'text-purple-700 bg-purple-50 border border-purple-200/60' 
                  : team 
                    ? 'text-indigo-700 bg-indigo-50 border border-indigo-200/60' 
                    : 'text-emerald-700 bg-emerald-50 border border-emerald-200/60'
              }`}>
                {isTeamLeader 
                  ? '👑 Team Leader Roster' 
                  : team 
                    ? '👥 Assigned Crew Member (1 Active Team)' 
                    : '🌾 Independent Worker (0 Active Teams)'}
              </span>
              <h2 className="text-xl font-black text-slate-800 mt-2">
                {team ? team.name : (isTeamLeader ? "Your Team is being setup" : "Independent Farm Worker")}
              </h2>
              {!isTeamLeader && !team && (
                <p className="text-xs text-slate-500 mt-1 font-medium leading-relaxed">
                  You are working independently (no team). You can take direct single-worker jobs, accept an invite from any Team Leader below, or build your own team.
                </p>
              )}
            </div>
            {team && (
              <div className="text-right">
                <span className="text-xs font-bold text-slate-400">Total Capacity</span>
                <p className="text-base font-black text-slate-800">
                  {team.memberCount} <span className="text-xs font-medium text-slate-400">/ {team.maxCapacity || 50}</span>
                </p>
              </div>
            )}
          </div>

          {team && (
            <div className="grid grid-cols-2 gap-3 mt-4 pt-4 border-t border-slate-100">
              <div className="bg-slate-50 p-3 rounded-xl">
                <p className="text-[10px] font-bold text-slate-400 uppercase">Team Members</p>
                <p className="text-lg font-black text-slate-800">{members.length}</p>
              </div>
              <div className="bg-emerald-50 p-3 rounded-xl">
                <p className="text-[10px] font-bold text-emerald-600 uppercase flex items-center gap-1">
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" /> Online Workers
                </p>
                <p className="text-lg font-black text-emerald-700">{onlineMembersCount}</p>
              </div>
            </div>
          )}

          {team && team.status === 'MIGRATING' && (
            <div className="mt-3 text-amber-700 font-medium text-xs bg-amber-50 p-3 rounded-xl border border-amber-200">
              Team is currently in migration. Members are being transferred to new team.
            </div>
          )}

          {!isTeamLeader && team && (
            <div className="mt-4 pt-4 border-t border-slate-100 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 bg-red-50/50 p-3.5 rounded-xl border border-red-100">
              <div className="text-xs text-slate-600">
                <p className="font-bold text-slate-800">Want to work solo or switch teams?</p>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Leaving makes you an independent worker (0 teams). You can take direct jobs or accept an invite from any other team.
                </p>
              </div>
              <button 
                onClick={leaveTeam}
                className="py-2.5 px-4 bg-red-600 hover:bg-red-700 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-2 transition-colors shrink-0 shadow-xs"
              >
                <FiLogOut /> Leave Team
              </button>
            </div>
          )}

          {!isTeamLeader && !team && (
            <div className="mt-4 p-4 bg-gradient-to-br from-blue-50 to-indigo-50 rounded-2xl border border-blue-100">
              <h3 className="font-black text-blue-900 mb-1 text-sm">Build Your Farm Labor Crew</h3>
              <p className="text-xs text-blue-700 mb-3">
                Add offline laborers without smartphones or invite workers directly. You are automatically promoted to Team Leader upon adding your first member.
              </p>
              <div className="flex gap-2">
                <button 
                  onClick={openAddOfflineModal}
                  className="flex-1 py-2.5 bg-emerald-600 text-white font-bold text-xs rounded-xl shadow-sm hover:bg-emerald-700 transition-colors flex items-center justify-center gap-1.5"
                >
                  <FiUserPlus size={14} /> Add Offline Member
                </button>
                <button 
                  onClick={upgradeToLeader}
                  className="px-4 py-2.5 bg-blue-600 text-white font-bold text-xs rounded-xl shadow-sm hover:bg-blue-700 transition-colors"
                >
                  Upgrade Directly
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Team Leader whose team is not created yet: adding the first member creates it */}
        {isTeamLeader && !team && (
          <div className="p-4 bg-gradient-to-br from-blue-50 to-indigo-50 rounded-2xl border border-blue-100">
            <h3 className="font-black text-blue-900 mb-1 text-sm">Add your first team member</h3>
            <p className="text-xs text-blue-700 mb-3">
              Add a laborer without a smartphone, or invite a worker below. Your team is created when you add the first member.
            </p>
            <button
              onClick={openAddOfflineModal}
              className="w-full py-2.5 bg-emerald-600 text-white font-bold text-xs rounded-xl shadow-sm hover:bg-emerald-700 transition-colors flex items-center justify-center gap-1.5"
            >
              <FiUserPlus size={14} /> Add Offline Member
            </button>
          </div>
        )}

        {/* Incoming Team Requests (Join / Merge / Migration) */}
        {incomingRequests.length > 0 && (
          <div className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
            <div className="bg-blue-50/80 px-4 py-3 border-b border-blue-100 flex items-center justify-between">
              <h3 className="font-black text-blue-900 text-sm flex items-center gap-2">
                <FiUserPlus className="text-blue-600" /> Incoming Invites ({incomingRequests.length})
              </h3>
              {!isTeamLeader && team && (
                <span className="text-[10px] text-amber-700 bg-amber-100/70 font-bold px-2 py-0.5 rounded-md">
                  Active in 1 team
                </span>
              )}
            </div>
            <div className="divide-y divide-slate-100">
              {incomingRequests.map(req => (
                <div key={req._id} className="p-4 flex flex-col gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-slate-800 text-sm">{req.senderId?.name || 'Team Leader'}</span>
                      {!isTeamLeader && team && (
                        <span className="text-[10px] text-amber-600 font-bold bg-amber-50 px-2 py-0.5 rounded border border-amber-200">
                          Leave current team first
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-500 mt-0.5">
                      {req.type === 'JOIN_WORKER' && `Invited you to join ${req.targetTeamId?.name || 'their team'}`}
                      {req.type === 'MERGE_TEAM' && `Requested to merge your team into ${req.targetTeamId?.name || 'their team'}`}
                      {req.type === 'MIGRATION_TRANSFER' && `Team is migrating. Please accept the transfer to ${req.targetTeamId?.name || 'new team'}`}
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button 
                      onClick={() => acceptRequest(req._id)} 
                      disabled={Boolean(!isTeamLeader && team)}
                      className={`flex-1 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 shadow-sm transition-colors ${
                        !isTeamLeader && team 
                          ? 'bg-slate-200 text-slate-400 cursor-not-allowed' 
                          : 'bg-emerald-600 text-white hover:bg-emerald-700'
                      }`}
                      title={!isTeamLeader && team ? "Leave your current team first to accept this invitation" : "Accept invitation"}
                    >
                      <FiCheck /> Accept
                    </button>
                    <button onClick={() => rejectRequest(req._id)} className="flex-1 bg-slate-100 text-slate-600 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 hover:bg-slate-200">
                      <FiX /> Decline
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Team Members List (With Full Profile Details & Skills) */}
        {team && isTeamLeader && (
          <div className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h3 className="font-black text-slate-800 text-base">Team Members ({members.length})</h3>
                <p className="text-xs text-slate-400">View skills, active status, and ratings</p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={openAddOfflineModal}
                  className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold px-3 py-1.5 rounded-xl shadow-sm flex items-center gap-1.5 transition-colors"
                >
                  <FiUserPlus size={13} /> + Offline Member
                </button>
                <span className="text-xs font-bold text-emerald-600 bg-emerald-50 px-2.5 py-1 rounded-full">
                  {onlineMembersCount} Online
                </span>
              </div>
            </div>

            <div className="divide-y divide-slate-100">
              {members.length === 0 ? (
                <div className="p-8 text-center text-slate-400 text-sm">
                  <FiUsers className="w-10 h-10 mx-auto mb-2 opacity-40 text-slate-400" />
                  <p className="font-bold">No team members yet</p>
                  <p className="text-xs text-slate-400 mt-1">Search and invite eligible workers below to build your roster.</p>
                </div>
              ) : (
                members.map(member => {
                  const online = isOnlineStatus(member.status);
                  const feePending = member.isOfflineMember && member.registrationFeeStatus && member.registrationFeeStatus !== 'PAID';
                  const skillsList = Array.isArray(member.skills) && member.skills.length > 0 
                    ? member.skills 
                    : (member.serviceCategory ? [member.serviceCategory] : []);

                  return (
                    <div key={member._id} className="p-4 hover:bg-slate-50/50 transition-colors">
                      <div className="flex items-start justify-between gap-3">
                        
                        {/* Avatar & Online Dot */}
                        <div className="relative shrink-0">
                          {member.profilePhoto ? (
                            <img src={member.profilePhoto} alt={member.name} className="w-12 h-12 rounded-xl object-cover border border-slate-100" />
                          ) : (
                            <div className="w-12 h-12 rounded-xl bg-gradient-to-br from-blue-100 to-indigo-100 text-blue-700 flex items-center justify-center font-black text-base border border-blue-200/50">
                              {member.name ? member.name.charAt(0).toUpperCase() : 'W'}
                            </div>
                          )}
                          <span className={`absolute -bottom-1 -right-1 w-3.5 h-3.5 rounded-full border-2 border-white ${online ? 'bg-emerald-500' : 'bg-slate-300'}`} />
                        </div>

                        {/* Info & Skills */}
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <h4 className="font-black text-slate-800 text-sm truncate">{member.name}</h4>
                            <span className="text-[10px] font-bold capitalize text-slate-600 bg-slate-100 border border-slate-200 px-1.5 py-0.5 rounded-md">
                              {member.gender || 'male'}
                            </span>
                            {member.isOfflineMember && (
                              <span className="text-[10px] font-black uppercase tracking-wider text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-md flex items-center gap-1">
                                📱 No Smartphone
                              </span>
                            )}
                            {member.rating ? (
                              <span className="flex items-center gap-0.5 text-[11px] font-black text-amber-500 bg-amber-50 px-1.5 py-0.5 rounded">
                                <FiStar size={10} className="fill-amber-400" /> {Number(member.rating).toFixed(1)}
                              </span>
                            ) : null}
                          </div>

                          <div className="flex items-center gap-3 text-xs text-slate-500 mt-1">
                            <span className="flex items-center gap-1 font-medium">
                              <FiPhone size={11} className="text-slate-400" /> 
                              {member.phone || (member.isOfflineMember ? 'No Phone (Leader Managed)' : 'No Phone')}
                            </span>
                            <span className={`text-[10px] font-bold uppercase tracking-wider ${feePending ? 'text-red-600' : member.isOfflineMember ? 'text-amber-600 font-bold' : (online ? 'text-emerald-600' : 'text-slate-400')}`}>
                              {feePending ? '• Inactive' : member.isOfflineMember ? '• Direct Dispatch' : (online ? '• Online' : '• Offline')}
                            </span>
                          </div>

                          {feePending && (
                            <div className="mt-2 flex items-center justify-between gap-2 bg-red-50 border border-red-100 rounded-xl px-3 py-2">
                              <p className="text-[11px] text-red-700 font-bold leading-snug">
                                Registration fee pending. This member cannot be sent on jobs until it is paid.
                              </p>
                              <button
                                onClick={() => setFeeSheetMember(member)}
                                className="shrink-0 bg-red-600 hover:bg-red-700 text-white text-[11px] font-black px-3 py-1.5 rounded-lg"
                              >
                                Pay{offlineMemberFee > 0 ? ` ₹${offlineMemberFee}` : ''}
                              </button>
                            </div>
                          )}

                          {/* Skill Tags */}
                          {skillsList.length > 0 ? (
                            <div className="flex flex-wrap gap-1.5 mt-2.5">
                              {skillsList.slice(0, 4).map((skill, idx) => (
                                <span key={idx} className="bg-slate-100 text-slate-700 text-[10px] font-bold px-2 py-0.5 rounded-md border border-slate-200/60">
                                  {skill}
                                </span>
                              ))}
                              {skillsList.length > 4 && (
                                <span className="text-[10px] text-slate-400 font-bold">+{skillsList.length - 4} more</span>
                              )}
                            </div>
                          ) : (
                            <p className="text-[11px] text-slate-400 italic mt-2">No skills listed</p>
                          )}

                          {member.dailyRate ? (
                            <p className="text-[11px] font-black text-slate-700 mt-1.5">
                              Base Rate: ₹{member.dailyRate}<span className="text-[10px] font-normal text-slate-400">/day</span>
                            </p>
                          ) : null}
                        </div>

                        {/* Actions */}
                        <div className="flex items-center gap-1 shrink-0">
                          {member.isOfflineMember && isTeamLeader && (
                            <button 
                              onClick={() => openEditOfflineModal(member)}
                              className="text-slate-400 hover:text-emerald-600 hover:bg-emerald-50 p-2 rounded-xl transition-colors"
                              title="Edit Member Details & Skills"
                            >
                              <FiEdit2 size={16} />
                            </button>
                          )}
                          <button 
                            onClick={() => removeMember(member._id)}
                            className="text-slate-400 hover:text-red-500 hover:bg-red-50 p-2 rounded-xl transition-colors"
                            title="Remove from Team"
                          >
                            <FiUserX size={18} />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* Search & Invite Eligible Workers */}
        {(isTeamLeader || !team) && (
          <div className="bg-white rounded-2xl shadow-sm border border-slate-100 p-5">
            <div className="mb-4">
              <h3 className="font-black text-slate-800 text-base">Recruit Eligible Workers</h3>
              <p className="text-xs text-slate-400">Search workers by name or phone and inspect their skills before inviting</p>
            </div>

            <div className="flex gap-2 mb-4">
              <input 
                type="text" 
                placeholder="Search by name or phone (min 3 chars)..." 
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') handleSearch(); }}
                className="flex-1 bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:bg-white transition-all font-medium"
              />
              <button 
                onClick={handleSearch}
                disabled={searchLoading}
                className="bg-blue-600 text-white px-5 py-2.5 rounded-xl font-bold text-xs shadow-sm hover:bg-blue-700 transition-colors disabled:opacity-50"
              >
                {searchLoading ? 'Searching...' : 'Search'}
              </button>
            </div>
            
            {searchResults.length > 0 ? (
              <div className="space-y-3">
                {searchResults.map(worker => {
                  const online = isOnlineStatus(worker.status);
                  const skillsList = Array.isArray(worker.skills) && worker.skills.length > 0 
                    ? worker.skills 
                    : (worker.serviceCategory ? [worker.serviceCategory] : []);

                  return (
                    <div key={worker._id} className="p-3.5 border border-slate-100 rounded-xl bg-slate-50/60 hover:bg-slate-50 transition-colors">
                      <div className="flex items-start justify-between gap-3">
                        <div className="relative shrink-0">
                          {worker.profilePhoto ? (
                            <img src={worker.profilePhoto} alt={worker.name} className="w-10 h-10 rounded-xl object-cover border border-slate-200" />
                          ) : (
                            <div className="w-10 h-10 rounded-xl bg-slate-200 text-slate-600 flex items-center justify-center font-black text-sm">
                              {worker.name ? worker.name.charAt(0).toUpperCase() : 'W'}
                            </div>
                          )}
                          <span className={`absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full border-2 border-white ${online ? 'bg-emerald-500' : 'bg-slate-300'}`} />
                        </div>

                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-slate-800 text-sm truncate">{worker.name}</span>
                            <span className={`text-[9px] font-black uppercase px-2 py-0.5 rounded-md ${worker.workerType === 'TEAM_LEADER' ? 'bg-purple-100 text-purple-700' : 'bg-blue-100 text-blue-700'}`}>
                              {worker.workerType === 'TEAM_LEADER' ? 'Leader' : 'Worker'}
                            </span>
                            {worker.rating ? (
                              <span className="flex items-center gap-0.5 text-[10px] font-bold text-amber-500 bg-amber-50 px-1.5 py-0.5 rounded">
                                <FiStar size={9} className="fill-amber-400" /> {Number(worker.rating).toFixed(1)}
                              </span>
                            ) : null}
                          </div>

                          <div className="flex items-center gap-2 text-xs text-slate-400 mt-0.5">
                            <span>{worker.phone}</span>
                            <span>•</span>
                            <span className={online ? 'text-emerald-600 font-bold' : 'text-slate-400'}>
                              {online ? 'Online' : 'Offline'}
                            </span>
                          </div>

                          {skillsList.length > 0 && (
                            <div className="flex flex-wrap gap-1 mt-2">
                              {skillsList.slice(0, 3).map((s, idx) => (
                                <span key={idx} className="bg-white text-slate-700 text-[9px] font-bold px-1.5 py-0.5 rounded border border-slate-200">
                                  {s}
                                </span>
                              ))}
                              {skillsList.length > 3 && (
                                <span className="text-[9px] text-slate-400 font-bold">+{skillsList.length - 3}</span>
                              )}
                            </div>
                          )}
                        </div>

                        <button 
                          onClick={() => sendRequest(worker._id, worker.workerType === 'TEAM_LEADER' ? 'MERGE_TEAM' : 'JOIN_WORKER')}
                          className="text-blue-700 bg-blue-100/80 hover:bg-blue-200 px-3.5 py-2 rounded-xl text-xs font-black shrink-0 transition-colors"
                        >
                          {worker.workerType === 'TEAM_LEADER' ? 'Merge' : 'Invite'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="text-center py-6 text-slate-400 text-xs">
                <FiUsers className="w-8 h-8 mx-auto mb-2 opacity-40 text-slate-400" />
                <p className="font-bold text-slate-500">No workers available</p>
                <p className="text-slate-400 mt-0.5">Search above to find workers without teams.</p>
              </div>
            )}
          </div>
        )}

        {/* Leader Info Card (For regular Workers) */}
        {team && !isTeamLeader && leader && (
          <div className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-100 bg-slate-50/50">
              <h3 className="font-black text-slate-800 text-sm">Your Team Leader</h3>
            </div>
            <div className="p-4 flex items-center gap-3">
              <div className="relative shrink-0">
                {leader.profilePhoto ? (
                  <img src={leader.profilePhoto} alt={leader.name} className="w-12 h-12 rounded-xl object-cover border border-slate-200" />
                ) : (
                  <div className="w-12 h-12 bg-blue-100 rounded-xl flex items-center justify-center text-blue-600 font-bold text-lg">
                    {leader.name ? leader.name.charAt(0).toUpperCase() : 'L'}
                  </div>
                )}
                <span className={`absolute -bottom-1 -right-1 w-3.5 h-3.5 rounded-full border-2 border-white ${isOnlineStatus(leader.status) ? 'bg-emerald-500' : 'bg-slate-300'}`} />
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <h4 className="font-black text-slate-800 text-sm">{leader.name}</h4>
                  {leader.rating ? (
                    <span className="flex items-center gap-0.5 text-[10px] font-black text-amber-500 bg-amber-50 px-1.5 py-0.5 rounded">
                      <FiStar size={10} className="fill-amber-400" /> {Number(leader.rating).toFixed(1)}
                    </span>
                  ) : null}
                </div>
                <p className="text-xs text-slate-500 mt-0.5">{leader.phone}</p>
                {leader.skills && leader.skills.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-2">
                    {leader.skills.slice(0, 3).map((sk, idx) => (
                      <span key={idx} className="bg-slate-100 text-slate-700 text-[9px] font-bold px-1.5 py-0.5 rounded">
                        {sk}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

      </main>

      {/* Add Offline Member Modal (A6) */}
      {isOfflineModalOpen && createPortal(
        <div className="fixed inset-0 z-[60] bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-slate-100 animate-in fade-in zoom-in-95 duration-150 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-4 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-2xl bg-emerald-50 text-emerald-600 flex items-center justify-center">
                  {editingMemberId ? <FiEdit2 size={20} /> : <FiUserPlus size={20} />}
                </div>
                <div>
                  <h3 className="font-black text-slate-800 text-base">
                    {editingMemberId ? 'Edit Offline Member' : 'Add Offline Member'}
                  </h3>
                  <p className="text-xs text-slate-400">
                    {editingMemberId ? 'Update details, wages, or skills' : 'No smartphone or app required'}
                  </p>
                </div>
              </div>
              <button
                onClick={() => setIsOfflineModalOpen(false)}
                className="w-8 h-8 rounded-full bg-slate-100 text-slate-400 hover:text-slate-600 flex items-center justify-center transition-colors"
              >
                <FiX size={16} />
              </button>
            </div>

            <form onSubmit={handleSaveOfflineMember} className="space-y-4 mt-4">
              <div>
                <label className="block text-xs font-black uppercase tracking-wider text-slate-600 mb-1.5">
                  Full Name <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Ramesh Kumar"
                  value={offlineForm.name}
                  onChange={e => setOfflineForm(prev => ({ ...prev, name: e.target.value }))}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white font-medium"
                />
              </div>

              <div>
                <label className="block text-xs font-black uppercase tracking-wider text-slate-600 mb-1.5">
                  Phone Number <span className="text-slate-400 font-normal normal-case">(Optional - keypad phone)</span>
                </label>
                <input
                  type="tel"
                  placeholder="e.g. 9876543210"
                  value={offlineForm.phone}
                  onChange={e => setOfflineForm(prev => ({ ...prev, phone: e.target.value }))}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white font-medium"
                />
              </div>

              <div>
                <label className="block text-xs font-black uppercase tracking-wider text-slate-600 mb-1.5">
                  Gender
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {['male', 'female', 'other'].map(g => (
                    <button
                      type="button"
                      key={g}
                      onClick={() => setOfflineForm(prev => ({ ...prev, gender: g }))}
                      className={`py-2 px-3 rounded-xl text-xs font-bold capitalize transition-all border ${
                        (offlineForm.gender || 'male') === g
                          ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                          : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      {g}
                    </button>
                  ))}
                </div>
              </div>

              <DobInput
                required={!editingMemberId}
                label="Date of Birth (must be 18+)"
                value={offlineForm.dateOfBirth}
                onChange={(dateOfBirth) => setOfflineForm(prev => ({ ...prev, dateOfBirth }))}
                inputClassName="py-2.5 text-sm bg-slate-50"
              />

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-black uppercase tracking-wider text-slate-600 mb-1.5">
                    Daily Wage (₹)
                  </label>
                  <input
                    type="number"
                    placeholder="e.g. 500"
                    value={offlineForm.dailyRate}
                    onChange={e => setOfflineForm(prev => ({ ...prev, dailyRate: e.target.value }))}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white font-medium"
                  />
                </div>
                <div>
                  <label className="block text-xs font-black uppercase tracking-wider text-slate-600 mb-1.5">
                    Experience (Yrs)
                  </label>
                  <input
                    type="number"
                    min="0"
                    max="40"
                    value={offlineForm.experienceYears}
                    onChange={e => setOfflineForm(prev => ({ ...prev, experienceYears: e.target.value }))}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white font-medium"
                  />
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="block text-xs font-black uppercase tracking-wider text-slate-600">
                    Skills & Specialties
                  </label>
                  <span className="text-[10px] text-emerald-600 font-bold">
                    {offlineForm.skills.length} selected
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5 mb-2.5 max-h-48 overflow-y-auto p-1 bg-slate-50/50 rounded-xl border border-slate-100">
                  {Array.from(new Set([...PRESET_SKILLS, ...offlineForm.skills])).map(skill => {
                    const selected = offlineForm.skills.includes(skill);
                    return (
                      <button
                        type="button"
                        key={skill}
                        onClick={() => toggleSkill(skill)}
                        className={`text-xs px-2.5 py-1 rounded-lg font-bold border transition-colors ${
                          selected
                            ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                            : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        {selected ? '✓ ' : '+ '}{skill}
                      </button>
                    );
                  })}
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    placeholder="Other skill (type & press add)..."
                    value={customSkillInput}
                    onChange={e => setCustomSkillInput(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') handleAddCustomSkill(e); }}
                    className="flex-1 bg-slate-50 border border-slate-200 rounded-xl px-3 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500 font-medium"
                  />
                  <button
                    type="button"
                    onClick={handleAddCustomSkill}
                    disabled={!customSkillInput.trim()}
                    className="px-3 py-1.5 bg-slate-100 hover:bg-emerald-50 hover:text-emerald-700 text-slate-700 text-xs font-bold rounded-xl border border-slate-200 transition-colors disabled:opacity-40"
                  >
                    + Add
                  </button>
                </div>
              </div>

              {!editingMemberId && offlineMemberFee > 0 && (
                <div className="rounded-2xl border border-amber-200 bg-amber-50/70 p-3.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-black uppercase tracking-wider text-amber-800">Registration Fee</span>
                    <span className="text-base font-black text-amber-900">₹{offlineMemberFee}</span>
                  </div>
                  <p className="text-[11px] text-amber-800/80 mt-1 leading-snug">
                    One-time fee set by the admin, paid by you as Team Leader. The member can be sent on jobs once it is paid.
                  </p>
                  <div className="grid grid-cols-2 gap-2 mt-3">
                    {[
                      { id: 'wallet', label: 'From Wallet', sub: `Balance ₹${walletBalance.toLocaleString('en-IN')}` },
                      { id: 'online', label: 'Pay Online', sub: 'UPI / Card' }
                    ].map(opt => (
                      <button
                        type="button"
                        key={opt.id}
                        onClick={() => setFeeMethod(opt.id)}
                        className={`py-2 px-3 rounded-xl text-left border transition-all ${
                          feeMethod === opt.id
                            ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                            : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        <span className="block text-xs font-black">{opt.label}</span>
                        <span className={`block text-[10px] ${feeMethod === opt.id ? 'text-emerald-50' : 'text-slate-400'}`}>{opt.sub}</span>
                      </button>
                    ))}
                  </div>
                  {feeMethod === 'wallet' && walletBalance < offlineMemberFee && (
                    <p className="text-[11px] text-red-600 font-bold mt-2">Wallet balance is low. Choose Pay Online.</p>
                  )}
                </div>
              )}

              <div className="pt-2 flex gap-3">
                <button
                  type="button"
                  onClick={() => setIsOfflineModalOpen(false)}
                  className="flex-1 py-3 rounded-xl border border-slate-200 text-slate-600 font-bold text-xs hover:bg-slate-50 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingOffline}
                  className="flex-1 py-3 rounded-xl bg-emerald-600 text-white font-bold text-xs shadow-md hover:bg-emerald-700 transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5"
                >
                  {submittingOffline 
                    ? (editingMemberId ? 'Saving...' : 'Adding...') 
                    : (editingMemberId ? 'Save Changes' : (offlineMemberFee > 0 ? `Add & Pay ₹${offlineMemberFee}` : 'Add to Team'))}
                </button>
              </div>
            </form>
          </div>
        </div>,
        document.body
      )}

      {/* Pay a pending offline member's registration fee */}
      {feeSheetMember && createPortal(
        <div className="fixed inset-0 z-[60] bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-sm w-full p-6 shadow-2xl border border-slate-100">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center">
                  <FiCreditCard size={20} />
                </div>
                <div>
                  <h3 className="font-black text-slate-800 text-base">Registration Fee</h3>
                  <p className="text-xs text-slate-400">For {feeSheetMember.name}</p>
                </div>
              </div>
              <button
                onClick={() => !payingFee && setFeeSheetMember(null)}
                className="w-8 h-8 rounded-full bg-slate-100 text-slate-400 hover:text-slate-600 flex items-center justify-center"
              >
                <FiX size={16} />
              </button>
            </div>
            <div className="flex items-center justify-between mt-4">
              <span className="text-xs font-bold text-slate-500">Amount</span>
              <span className="text-xl font-black text-slate-800">₹{offlineMemberFee}</span>
            </div>
            <div className="space-y-2 mt-4">
              <button
                disabled={payingFee || walletBalance < offlineMemberFee}
                onClick={() => handlePayFeeFromSheet('wallet')}
                className="w-full py-3 rounded-xl bg-emerald-600 text-white font-bold text-xs shadow-md hover:bg-emerald-700 disabled:opacity-50"
              >
                Pay from Wallet (Balance ₹{walletBalance.toLocaleString('en-IN')})
              </button>
              <button
                disabled={payingFee}
                onClick={() => handlePayFeeFromSheet('online')}
                className="w-full py-3 rounded-xl border border-slate-200 text-slate-700 font-bold text-xs hover:bg-slate-50 disabled:opacity-50"
              >
                {payingFee ? 'Processing...' : 'Pay Online (UPI / Card)'}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};

export default WorkerTeam;
