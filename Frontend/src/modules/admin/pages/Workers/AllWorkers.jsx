import React, { useState, useEffect, useRef } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { 
  FiSearch, 
  FiCheckCircle, 
  FiXCircle, 
  FiSlash, 
  FiUser, 
  FiUsers, 
  FiStar, 
  FiTrash2, 
  FiEye, 
  FiX, 
  FiExternalLink, 
  FiMapPin, 
  FiPhone, 
  FiMail, 
  FiFileText, 
  FiDollarSign, 
  FiAlertCircle, 
  FiBriefcase,
  FiShield,
  FiFilter,
  FiUserCheck,
  FiPlus,
  FiChevronDown,
  FiCheck,
  FiRefreshCw
} from 'react-icons/fi';
import toast from 'react-hot-toast';
import { useWorkCategories } from '../../../../hooks/useWorkCategories';
import workerService from '../../services/workerService';
import LogoLoader from '../../../../components/common/LogoLoader';
import DobInput from '../../../../components/common/DobInput';
import { calculateAge, getDobError } from '../../../../utils/age';
import { refreshAdminCounts } from '../../utils/adminCounts';
import { FeeStatusBadge, LocationCell, FeeFilter, useRegistrationFees } from '../../components/common/FeeAndLocation';
import PhotoAndFeeFields from '../../components/common/PhotoAndFeeFields';
import { EMPTY_PHOTO_FEE, photoFeePayload, isPhoneOtpReady, isFeeReady, isPinReady } from '../../utils/photoFee';
import PhoneOtpVerify from '../../components/common/PhoneOtpVerify';
import PinFields from '../../components/common/PinFields';
import DocumentPhotoField from '../../components/common/DocumentPhotoField';
import authStorage from '../../../../utils/authStorage';
import { getLocationInfo } from '../../utils/locationInfo';
import { useSocket } from '../../../../context/SocketContext';

const isWorkerOnline = (worker) => {
  const s = String(worker?.status || '').toUpperCase();
  return s === 'ONLINE' || s === 'AVAILABLE' || s === 'ACTIVE';
};

const AvailabilityToggleBadge = ({ worker, onToggle, loading }) => {
  const isOnline = isWorkerOnline(worker);
  const isActionable = worker && worker.approvalStatus !== 'suspended' && worker.approvalStatus !== 'rejected' && worker.isActive !== false;

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        if (isActionable && !loading) {
          onToggle(worker);
        }
      }}
      disabled={!isActionable || loading}
      title={
        !isActionable
          ? 'Cannot toggle: Worker is not approved or is inactive'
          : isOnline
          ? 'Click to turn Offline'
          : 'Click to turn Online'
      }
      className={`group inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-black transition-all border shadow-2xs select-none ${
        !isActionable
          ? 'opacity-50 cursor-not-allowed bg-slate-100 text-slate-400 border-slate-200'
          : isOnline
          ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100 hover:border-emerald-300 cursor-pointer'
          : 'bg-slate-100 text-slate-600 border-slate-200 hover:bg-slate-200/80 hover:border-slate-300 cursor-pointer'
      }`}
    >
      {/* Live Pulsing Dot */}
      <span className="relative flex h-2 w-2 shrink-0">
        {isOnline && (
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
        )}
        <span
          className={`relative inline-flex rounded-full h-2 w-2 ${
            isOnline ? 'bg-emerald-500' : 'bg-slate-400'
          }`}
        ></span>
      </span>

      <span>{isOnline ? 'Online' : 'Offline'}</span>

      {/* Mini Toggle Switch Track */}
      {isActionable && (
        <span
          className={`ml-1 w-6 h-3.5 rounded-full inline-flex items-center px-0.5 transition-colors duration-200 shrink-0 ${
            isOnline ? 'bg-emerald-500 justify-end' : 'bg-slate-300 justify-start'
          }`}
        >
          {loading ? (
            <span className="w-2.5 h-2.5 rounded-full border border-white border-t-transparent animate-spin"></span>
          ) : (
            <span className="w-2.5 h-2.5 bg-white rounded-full shadow-xs transition-transform"></span>
          )}
        </span>
      )}
    </button>
  );
};

const StatusBadge = ({ status }) => {
  const styles = {
    approved: 'bg-emerald-100 text-emerald-700 border border-emerald-200',
    pending: 'bg-amber-100 text-amber-700 border border-amber-200',
    suspended: 'bg-rose-100 text-rose-700 border border-rose-200',
    rejected: 'bg-slate-100 text-slate-700 border border-slate-200'
  };
  return (
    <span className={`px-3 py-1 rounded-full text-xs font-bold uppercase tracking-wider inline-flex items-center gap-1 ${styles[status] || styles.pending}`}>
      {status === 'approved' && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>}
      {status === 'pending' && <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse"></span>}
      {status === 'rejected' && <span className="w-1.5 h-1.5 rounded-full bg-slate-500"></span>}
      {status === 'suspended' && <span className="w-1.5 h-1.5 rounded-full bg-rose-500"></span>}
      {status}
    </span>
  );
};

const AllWorkers = () => {
  const [workers, setWorkers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [statusFilter, setStatusFilter] = useState(searchParams.get('status') || ''); // e.g. opened from an Analytics card
  const [workerTypeFilter, setWorkerTypeFilter] = useState(''); // '' | 'INDEPENDENT' | 'TEAM_MEMBER' | 'TEAM_LEADER'
  const [feeFilter, setFeeFilter] = useState(''); // '', PAID, FREE, UNPAID
  const [availabilityFilter, setAvailabilityFilter] = useState(''); // '', 'ONLINE', 'OFFLINE'
  const [createdByMe, setCreatedByMe] = useState(false);
  const [typeCounts, setTypeCounts] = useState({ total: 0, independent: 0, teamMember: 0, teamLeader: 0, myRegistrations: 0, online: 0, offline: 0 });
  const [actionLoading, setActionLoading] = useState(null);
  const [togglingAvailabilityId, setTogglingAvailabilityId] = useState(null);
  const { socket } = useSocket();

  // Add Worker (admin creates the account directly)
  // The work types are the admin's own list (Workers > Work Categories), the same one workers and farmers use
  const { names: WORKER_SKILL_OPTIONS } = useWorkCategories();
  const EMPTY_NEW_WORKER = {
    name: '',
    phone: '',
    email: '',
    gender: 'male',
    dateOfBirth: '',
    workerType: 'WORKER',
    hourlyRate: '',
    dailyRate: '',
    skills: [],
    isOfflineMember: false, // no smartphone: works only inside a Team Leader's team
    leaderId: '',
    hasBike: false,
    drivingLicenseNumber: '',
    aadharNumber: '',
    aadharDocument: '',
    aadharBackDocument: '',
    experienceYears: '',
    city: '',
    pincode: '',
    ...EMPTY_PHOTO_FEE
  };
  const addFees = useRegistrationFees();
  const [isSkillsOpen, setIsSkillsOpen] = useState(false);
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const skillsDropdownRef = useRef(null);

  // Close the skills dropdown when clicking outside it
  useEffect(() => {
    if (!isSkillsOpen) return;
    const handleClickOutside = (e) => {
      if (skillsDropdownRef.current && !skillsDropdownRef.current.contains(e.target)) {
        setIsSkillsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isSkillsOpen]);

  // Lock background scroll while the Add Worker modal is open
  useEffect(() => {
    if (!isAddModalOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, [isAddModalOpen]);
  const [newWorker, setNewWorker] = useState(EMPTY_NEW_WORKER);
  const isSuperAdmin = (authStorage.getUserData('admin') || {}).role === 'super_admin';
  const [isAdding, setIsAdding] = useState(false);

  // Team Leaders to pick from (offline workers must belong to one); loaded once when needed
  const [leaderOptions, setLeaderOptions] = useState([]);
  const [leadersLoaded, setLeadersLoaded] = useState(false);
  const loadLeaders = async () => {
    if (leadersLoaded) return;
    try {
      const res = await workerService.getAllWorkers({ workerType: 'TEAM_LEADER', approvalStatus: 'approved', limit: 500 });
      setLeaderOptions((res?.data || []).filter((l) => l.isActive !== false));
      setLeadersLoaded(true);
    } catch (e) {
      toast.error('Could not load team leaders');
    }
  };

  // Move an offline worker to another leader (details modal)
  const [transferLeaderId, setTransferLeaderId] = useState('');
  const [isTransferring, setIsTransferring] = useState(false);
  const handleTransfer = async () => {
    if (!selectedWorker || !transferLeaderId) return toast.error('Choose the new Team Leader');
    try {
      setIsTransferring(true);
      const res = await workerService.transferOfflineWorker(selectedWorker._id, transferLeaderId);
      if (res.success) {
        toast.success(res.message || 'Worker moved');
        setTransferLeaderId('');
        setIsDetailsModalOpen(false);
        fetchWorkers();
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to move worker');
    } finally {
      setIsTransferring(false);
    }
  };

  // Worker Details & Document Modal State
  const [selectedWorker, setSelectedWorker] = useState(null);
  const [openedFromLeader, setOpenedFromLeader] = useState(null);
  const [workerStats, setWorkerStats] = useState(null);
  const [isDetailsModalOpen, setIsDetailsModalOpen] = useState(false);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [previewImage, setPreviewImage] = useState(null);

  const fetchWorkers = async () => {
    try {
      setLoading(true);
      const isArchived = statusFilter === 'archived';
      const res = await workerService.getAllWorkers({
        search: search.trim() || undefined,
        approvalStatus: isArchived ? undefined : (statusFilter || undefined),
        status: isArchived ? 'archived' : undefined,
        workerType: workerTypeFilter || undefined,
        registrationFeeStatus: feeFilter || undefined,
        availability: availabilityFilter || undefined,
        createdByMe: createdByMe ? 'true' : undefined,
        limit: 100
      });
      if (res && res.success) {
        setWorkers(res.data || []);
        if (res.counts) {
          setTypeCounts(res.counts);
        }
      }
    } catch (err) {
      toast.error('Failed to load workers');
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const delayDebounceFn = setTimeout(() => {
      fetchWorkers();
    }, 400);
    return () => clearTimeout(delayDebounceFn);
  }, [search, statusFilter, workerTypeFilter, feeFilter, availabilityFilter, createdByMe]);

  // Real-time Socket Listener for worker status & availability updates
  useEffect(() => {
    if (!socket) return;

    const handleWorkerStatusUpdated = (data) => {
      if (!data?.workerId) return;
      const rawStatus = String(data?.status || '').toUpperCase();
      const norm = (rawStatus === 'ONLINE' || rawStatus === 'AVAILABLE' || rawStatus === 'ACTIVE') ? 'ONLINE' : 'OFFLINE';

      setWorkers(prev => prev.map(w => {
        if (w._id?.toString() === data.workerId.toString()) {
          return { ...w, status: norm };
        }
        return w;
      }));

      setSelectedWorker(prev => {
        if (prev && prev._id?.toString() === data.workerId.toString()) {
          return { ...prev, status: norm };
        }
        return prev;
      });
    };

    socket.on('worker_status_updated', handleWorkerStatusUpdated);
    socket.on('worker_availability_changed', handleWorkerStatusUpdated);

    return () => {
      socket.off('worker_status_updated', handleWorkerStatusUpdated);
      socket.off('worker_availability_changed', handleWorkerStatusUpdated);
    };
  }, [socket]);

  // Handle admin toggling worker availability (Online ⇄ Offline)
  const handleToggleAvailability = async (worker) => {
    if (!worker || togglingAvailabilityId === worker._id) return;

    const currentOnline = isWorkerOnline(worker);
    const newStatus = currentOnline ? 'OFFLINE' : 'ONLINE';

    // Optimistic UI update
    setWorkers(prev => prev.map(w => w._id === worker._id ? { ...w, status: newStatus } : w));
    if (selectedWorker && selectedWorker._id === worker._id) {
      setSelectedWorker(prev => ({ ...prev, status: newStatus }));
    }

    setTogglingAvailabilityId(worker._id);
    try {
      const res = await workerService.toggleWorkerAvailability(worker._id, newStatus);
      if (res && res.success) {
        toast.success(`Worker ${worker.name} is now ${newStatus === 'ONLINE' ? 'Online' : 'Offline'}`);
        setTypeCounts(prev => ({
          ...prev,
          online: Math.max(0, (prev.online || 0) + (newStatus === 'ONLINE' ? 1 : -1)),
          offline: Math.max(0, (prev.offline || 0) + (newStatus === 'ONLINE' ? -1 : 1))
        }));
      } else {
        throw new Error(res?.message || 'Failed to update availability');
      }
    } catch (err) {
      // Rollback on error
      const prevStatus = currentOnline ? 'ONLINE' : 'OFFLINE';
      setWorkers(prev => prev.map(w => w._id === worker._id ? { ...w, status: prevStatus } : w));
      if (selectedWorker && selectedWorker._id === worker._id) {
        setSelectedWorker(prev => ({ ...prev, status: prevStatus }));
      }
      toast.error(err?.response?.data?.message || err?.message || 'Failed to update availability status');
    } finally {
      setTogglingAvailabilityId(null);
    }
  };

  // Open worker details modal and fetch full details
  const handleOpenDetails = async (worker, fromLeader = null) => {
    setOpenedFromLeader(fromLeader); // set when opened from a leader's roster, so admin can step back
    setSelectedWorker(worker);
    setIsDetailsModalOpen(true);
    setDetailsLoading(true);
    try {
      const res = await workerService.getWorkerDetails(worker._id);
      if (res && res.success) {
        const workerObj = res.data.worker || res.data;
        setSelectedWorker({
          ...workerObj,
          team: res.data.team || workerObj.teamId || null,
          teamMembers: res.data.teamMembers || []
        });
        setWorkerStats(res.data.stats || null);
      }
    } catch (err) {
      console.error('Failed to fetch full worker details:', err);
      if (fromLeader) {
        // Don't leave admin on a half-empty card (e.g. the member is outside their area)
        toast.error(err?.response?.data?.message || 'Could not load this member\'s details');
        setSelectedWorker(fromLeader);
        setOpenedFromLeader(null);
      }
    } finally {
      setDetailsLoading(false);
    }
  };

  const handleAction = async (id, actionStr) => {
    try {
      setActionLoading(id);
      let res;
      if (actionStr === 'approve') {
        res = await workerService.approveWorker(id);
      } else if (actionStr === 'reject') {
        const reason = window.prompt('Enter reason for rejecting this worker application (optional):');
        if (reason === null) {
          setActionLoading(null);
          return;
        }
        res = await workerService.rejectWorker(id, reason || 'Application does not meet requirements');
      } else if (actionStr === 'suspend') {
        res = await workerService.suspendWorker(id);
      } else if (actionStr === 'delete') {
        if (!window.confirm('Are you sure you want to delete (archive) this worker? Past job and payment records will be safely preserved, and the worker can be restored later.')) {
          setActionLoading(null);
          return;
        }
        res = await workerService.deleteWorker(id);
      } else if (actionStr === 'restore') {
        if (!window.confirm('Restore this worker account to active state?')) {
          setActionLoading(null);
          return;
        }
        res = await workerService.restoreWorker(id);
      }
      
      if (res && res.success) {
        toast.success(res.message || `Worker ${actionStr}d successfully`);
        refreshAdminCounts();
        
        // If the action was performed on the currently open modal worker
        if (selectedWorker && selectedWorker._id === id) {
          if (actionStr === 'delete') {
            setIsDetailsModalOpen(false);
            setSelectedWorker(null);
          } else {
            setSelectedWorker(prev => ({
              ...prev,
              approvalStatus: actionStr === 'approve' ? 'approved' : actionStr === 'reject' ? 'rejected' : actionStr === 'suspend' ? 'suspended' : prev.approvalStatus,
              isActive: actionStr === 'approve' ? true : actionStr === 'suspend' ? false : prev.isActive
            }));
          }
        }

        fetchWorkers();
      }
    } catch (err) {
      toast.error(err.response?.data?.message || `Failed to ${actionStr} worker`);
    } finally {
      setActionLoading(null);
    }
  };

  // Add button stays greyed out until the required fields (name + valid mobile) are filled
  const phoneDigits = newWorker.phone.replace(/\D/g, '').slice(-10);
  const canAddWorker =
    newWorker.name.trim().length > 0 &&
    (newWorker.isOfflineMember
      ? !!newWorker.leaderId && (phoneDigits.length === 0 || /^[6-9]\d{9}$/.test(phoneDigits))
      : /^[6-9]\d{9}$/.test(phoneDigits)) &&
    !getDobError(newWorker.dateOfBirth);
  const phoneReady = (newWorker.isOfflineMember || (isPhoneOtpReady(newWorker, isSuperAdmin) && isPinReady(newWorker))) && isFeeReady(newWorker, Number(addFees.WORKER) > 0);

  const handleAddWorker = async (e) => {
    e.preventDefault();
    if (!newWorker.name.trim()) return toast.error('Worker full name is required');

    const cleanPhone = newWorker.phone.replace(/\D/g, '').slice(-10);
    if (newWorker.isOfflineMember && !newWorker.leaderId) return toast.error('Choose the Team Leader for this offline worker');
    if (!(newWorker.isOfflineMember && cleanPhone.length === 0)) {
      if (cleanPhone.length !== 10) return toast.error('Please enter a complete 10-digit mobile number');
      if (!/^[6-9]\d{9}$/.test(cleanPhone)) return toast.error('Mobile number must start with 6, 7, 8, or 9');
    }

    const dobError = getDobError(newWorker.dateOfBirth);
    if (dobError) return toast.error(dobError);

    const cleanAadhar = newWorker.aadharNumber ? newWorker.aadharNumber.replace(/\D/g, '') : '';
    if (cleanAadhar && cleanAadhar.length !== 12) {
      return toast.error('Aadhaar number must be exactly 12 digits');
    }

    if (!newWorker.isOfflineMember && !isPinReady(newWorker)) return toast.error('The PIN must be 4 digits and entered the same twice.');
    if (!phoneReady) return toast.error(isFeeReady(newWorker, Number(addFees.WORKER) > 0) ? 'Verify the phone number with the OTP first' : 'The QR payment has not been received yet.');

    try {
      setIsAdding(true);
      const res = await workerService.addWorker({
        name: newWorker.name.trim(),
        phone: cleanPhone || undefined,
        email: newWorker.isOfflineMember ? undefined : (newWorker.email.trim() || undefined),
        gender: newWorker.gender,
        dateOfBirth: newWorker.dateOfBirth,
        workerType: newWorker.isOfflineMember ? 'WORKER' : newWorker.workerType,
        isOfflineMember: newWorker.isOfflineMember || undefined,
        leaderId: newWorker.isOfflineMember ? newWorker.leaderId : undefined,
        hourlyRate: Number(newWorker.hourlyRate) || 0,
        dailyRate: Number(newWorker.dailyRate) || 0,
        skills: newWorker.skills,
        hasBike: Boolean(newWorker.hasBike),
        drivingLicenseNumber: newWorker.hasBike && newWorker.drivingLicenseNumber ? newWorker.drivingLicenseNumber.trim() : undefined,
        aadharNumber: cleanAadhar || undefined,
        aadharDocument: newWorker.aadharDocument || undefined,
        aadharBackDocument: newWorker.aadharBackDocument || undefined,
        experienceYears: Number(newWorker.experienceYears) || 0,
        city: newWorker.city?.trim() || undefined,
        pincode: newWorker.pincode?.trim() || undefined,
        ...photoFeePayload(newWorker, Number(addFees.WORKER) > 0)
      });
      if (res.success) {
        toast.success(res.message || 'Worker added successfully');
        setIsAddModalOpen(false);
        setIsSkillsOpen(false);
        setNewWorker(EMPTY_NEW_WORKER);
        fetchWorkers();
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to add worker');
    } finally {
      setIsAdding(false);
    }
  };

  return (
    <div className="bg-white rounded-3xl border border-slate-200 p-6 space-y-4">
      {/* Search and Worker Type Filter */}
      <div className="flex flex-col lg:flex-row gap-4 items-stretch lg:items-center justify-between">
        {/* Search */}
        <div className="flex-1 flex items-center bg-slate-50 border border-slate-200 rounded-2xl px-4 py-3 focus-within:border-blue-400 focus-within:ring-2 focus-within:ring-blue-100 transition-all">
          <FiSearch className="text-slate-400 mr-3 text-base shrink-0" />
          <input
            type="text"
            placeholder="Search by name, phone, or skill..."
            className="bg-transparent border-none outline-none w-full text-sm font-medium text-slate-700"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {search && (
            <button
              onClick={() => setSearch('')}
              className="text-slate-400 hover:text-slate-600 p-1 transition-colors cursor-pointer"
              title="Clear search"
            >
              <FiX size={16} />
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={() => setIsAddModalOpen(true)}
          className="flex items-center justify-center gap-2 px-4 py-3 rounded-2xl text-sm font-bold text-white bg-blue-600 hover:bg-blue-700 shadow-sm shadow-blue-500/20 transition-all cursor-pointer shrink-0"
        >
          <FiPlus size={16} />
          <span>Add Worker</span>
        </button>

        {/* Worker Type Filter (Where admin filters by Independent Worker vs Team Leader) */}
        <div className="flex items-center gap-1.5 p-1 bg-slate-100/90 rounded-2xl border border-slate-200 shrink-0 self-start lg:self-auto shadow-xs">
          <button
            type="button"
            onClick={() => setWorkerTypeFilter('')}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer ${
              workerTypeFilter === ''
                ? 'bg-white text-slate-900 shadow-sm border border-slate-200/60'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200/50'
            }`}
          >
            <FiFilter size={13} className={workerTypeFilter === '' ? 'text-blue-600' : 'text-slate-400'} />
            <span>All Types</span>
            {typeCounts.total > 0 && (
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-black ${
                workerTypeFilter === '' ? 'bg-slate-900 text-white' : 'bg-slate-200 text-slate-700'
              }`}>
                {typeCounts.total}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setWorkerTypeFilter('INDEPENDENT')}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer ${
              workerTypeFilter === 'INDEPENDENT'
                ? 'bg-blue-600 text-white shadow-sm shadow-blue-500/20'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200/50'
            }`}
          >
            <FiUser size={13} className={workerTypeFilter === 'INDEPENDENT' ? 'text-white' : 'text-blue-600'} />
            <span>Independent</span>
            {typeCounts.independent > 0 && (
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-black ${
                workerTypeFilter === 'INDEPENDENT' ? 'bg-white/20 text-white' : 'bg-blue-100 text-blue-700'
              }`}>
                {typeCounts.independent}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setWorkerTypeFilter('TEAM_MEMBER')}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer ${
              workerTypeFilter === 'TEAM_MEMBER'
                ? 'bg-indigo-600 text-white shadow-sm shadow-indigo-500/20'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200/50'
            }`}
          >
            <FiUsers size={13} className={workerTypeFilter === 'TEAM_MEMBER' ? 'text-white' : 'text-indigo-600'} />
            <span>Team Members</span>
            {typeCounts.teamMember > 0 && (
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-black ${
                workerTypeFilter === 'TEAM_MEMBER' ? 'bg-white/20 text-white' : 'bg-indigo-100 text-indigo-700'
              }`}>
                {typeCounts.teamMember}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setWorkerTypeFilter('TEAM_LEADER')}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer ${
              workerTypeFilter === 'TEAM_LEADER'
                ? 'bg-purple-600 text-white shadow-sm shadow-purple-500/20'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200/50'
            }`}
          >
            <FiUsers size={13} className={workerTypeFilter === 'TEAM_LEADER' ? 'text-white' : 'text-purple-600'} />
            <span>Team Leader</span>
            {typeCounts.teamLeader > 0 && (
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-black ${
                workerTypeFilter === 'TEAM_LEADER' ? 'bg-white/20 text-white' : 'bg-purple-100 text-purple-700'
              }`}>
                {typeCounts.teamLeader}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setCreatedByMe(prev => !prev)}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer ${
              createdByMe
                ? 'bg-blue-600 text-white shadow-sm shadow-blue-500/20'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200/50'
            }`}
            title="Filter workers registered by your admin account"
          >
            <FiUserCheck size={13} className={createdByMe ? 'text-white' : 'text-blue-600'} />
            <span>Added by Me</span>
            {typeCounts.myRegistrations !== undefined && (
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-black ${
                createdByMe ? 'bg-white/20 text-white' : 'bg-blue-100 text-blue-700'
              }`}>
                {typeCounts.myRegistrations}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Filter Tabs */}
      <div className="flex items-center gap-2 pt-1 border-t border-slate-100 overflow-x-auto">
        {[
          { id: '', label: 'All Workers' },
          { id: 'pending', label: '⏳ Pending Approval' },
          { id: 'approved', label: '✅ Approved' },
          { id: 'rejected', label: '❌ Rejected' },
          { id: 'suspended', label: '⚠️ Suspended' },
          { id: 'archived', label: '🗑️ Archived / Deleted' },
        ].map((tab) => (
          <button
            key={tab.id}
            onClick={() => setStatusFilter(tab.id)}
            className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all shrink-0 cursor-pointer ${
              statusFilter === tab.id
                ? tab.id === 'pending'
                  ? 'bg-amber-100 text-amber-800 border border-amber-300'
                  : tab.id === 'approved'
                  ? 'bg-green-100 text-green-800 border border-green-300'
                  : tab.id === 'rejected'
                  ? 'bg-red-100 text-red-800 border border-red-300'
                  : tab.id === 'suspended'
                  ? 'bg-rose-100 text-rose-800 border border-rose-300'
                  : tab.id === 'archived'
                  ? 'bg-rose-900 text-white border border-rose-950'
                  : 'bg-slate-900 text-white'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            {tab.label}
          </button>
        ))}

        {/* Availability Filter Buttons */}
        <div className="flex items-center gap-1 bg-slate-100 p-0.5 rounded-xl border border-slate-200/80 shrink-0">
          <button
            type="button"
            onClick={() => setAvailabilityFilter('')}
            className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
              availabilityFilter === '' ? 'bg-white text-slate-800 shadow-2xs' : 'text-slate-500 hover:text-slate-700'
            }`}
          >
            All Duty
          </button>
          <button
            type="button"
            onClick={() => setAvailabilityFilter('ONLINE')}
            className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
              availabilityFilter === 'ONLINE'
                ? 'bg-emerald-600 text-white shadow-2xs'
                : 'text-emerald-700 hover:bg-emerald-50'
            }`}
          >
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
            Online {typeCounts.online !== undefined && `(${typeCounts.online})`}
          </button>
          <button
            type="button"
            onClick={() => setAvailabilityFilter('OFFLINE')}
            className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
              availabilityFilter === 'OFFLINE'
                ? 'bg-slate-700 text-white shadow-2xs'
                : 'text-slate-600 hover:bg-slate-200'
            }`}
          >
            <span className="w-1.5 h-1.5 rounded-full bg-slate-400"></span>
            Offline {typeCounts.offline !== undefined && `(${typeCounts.offline})`}
          </button>
        </div>

        <div className="ml-auto shrink-0">
          <FeeFilter value={feeFilter} onChange={setFeeFilter} />
        </div>
      </div>

      {/* Table */}
      {loading ? (
        <LogoLoader fullScreen={false} />
      ) : workers.length === 0 ? (
        <div className="text-center py-16 bg-slate-50 rounded-2xl border border-dashed border-slate-300">
          <div className="w-16 h-16 bg-slate-100 rounded-full flex items-center justify-center mx-auto mb-4">
            <FiUsers className="text-slate-400 text-2xl" />
          </div>
          <h3 className="text-lg font-black text-slate-800">No workers found</h3>
          <p className="text-slate-500 text-sm mt-1">Try adjusting your filters or search term.</p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[960px]">
            <thead>
              <tr className="border-b border-slate-200 text-xs uppercase tracking-wider font-black text-slate-500">
                <th className="py-4 px-4">Worker</th>
                <th className="py-4 px-4">Type</th>
                <th className="py-4 px-4">Skills</th>
                <th className="py-4 px-4">Location</th>
                <th className="py-4 px-4 text-center">Rating</th>
                <th className="py-4 px-4">Status</th>
                <th className="py-4 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              <AnimatePresence>
                {workers.map((worker) => (
                  <motion.tr
                    key={worker._id}
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0 }}
                    className="border-b border-slate-100 hover:bg-slate-50 transition-colors"
                  >
                    <td className="py-4 px-4">
                      <div className="flex items-center gap-3">
                        <div className="relative shrink-0">
                          <div className="w-10 h-10 rounded-full bg-slate-200 overflow-hidden flex items-center justify-center font-bold text-slate-500">
                            {worker.profilePhoto ? (
                              <img src={worker.profilePhoto} alt={worker.name} className="w-full h-full object-cover" />
                            ) : (
                              worker.name?.charAt(0) ?.toUpperCase()
                            )}
                          </div>
                          {/* Live Online/Offline Dot on Avatar */}
                          <span
                            className={`absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full border-2 border-white ${
                              isWorkerOnline(worker)
                                ? 'bg-emerald-500 shadow-2xs'
                                : 'bg-slate-300'
                            }`}
                            title={isWorkerOnline(worker) ? 'Worker is Online' : 'Worker is Offline'}
                          />
                        </div>
                        <div>
                          <p className="font-bold text-slate-800 text-sm">{worker.name}</p>
                          <p className="text-xs font-medium text-slate-500">{worker.phone}</p>
                          {worker.createdByAdmin && (
                            <span className="inline-flex items-center gap-1 text-[10px] text-amber-800 font-semibold bg-amber-50 px-1.5 py-0.5 rounded border border-amber-200/60 mt-0.5" title={`Created by Admin: ${worker.createdByAdmin.name} (${worker.createdByAdmin.email})`}>
                               By {worker.createdByAdmin.name}
                            </span>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="py-4 px-4">
                      <div className="flex flex-col items-start gap-1">
                        {worker.workerType === 'TEAM_LEADER' ? (
                          <>
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl text-xs font-bold bg-purple-50 text-purple-700 border border-purple-200/80 shadow-2xs">
                              <FiUsers className="text-purple-600" size={13} />
                              Team Leader
                            </span>
                            <span className="text-[10px] text-slate-500 font-medium">
                              {worker.teamMemberCount > 0
                                ? `${worker.teamMemberCount} team member${worker.teamMemberCount > 1 ? 's' : ''}`
                                : 'No members yet'}
                            </span>
                          </>
                        ) : worker.teamId ? (
                          <div className="flex flex-col gap-0.5">
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl text-xs font-bold bg-indigo-50 text-indigo-700 border border-indigo-200/80 shadow-2xs">
                              <FiUsers className="text-indigo-600" size={13} />
                              Team Member
                            </span>
                            <span className="text-[10px] text-slate-500 font-medium truncate max-w-[140px]" title={`Leader: ${worker.teamId.leaderId?.name || worker.managedByLeaderId?.name || 'Leader'}`}>
                              Leader: {worker.teamId.leaderId?.name || worker.managedByLeaderId?.name || 'Assigned'}
                            </span>
                          </div>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl text-xs font-bold bg-blue-50 text-blue-700 border border-blue-200/80 shadow-2xs">
                            <FiUser className="text-blue-600" size={13} />
                            Independent
                          </span>
                        )}
                        {worker.hasBike && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200/60" title="Has Personal Bike (Up to 25km radius)">
                            🛵 Bike Commuter
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-4 px-4">
                      <div className="flex flex-wrap gap-1">
                        {worker.skills?.slice(0, 2).map((skill, i) => (
                          <span key={i} className="text-[10px] bg-blue-50 text-blue-700 font-bold px-2 py-0.5 rounded-full">
                            {skill}
                          </span>
                        ))}
                        {worker.skills?.length > 2 && (
                          <span className="text-[10px] bg-slate-100 text-slate-600 font-bold px-2 py-0.5 rounded-full">
                            +{worker.skills.length - 2}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-4 px-4">
                      <LocationCell entity={worker} />
                    </td>
                    <td className="py-4 px-4 text-center">
                      <div className="flex items-center justify-center gap-1 font-black text-amber-500 text-sm">
                        <FiStar className="fill-amber-500" />
                        {worker.rating?.toFixed(1) || '0.0'}
                      </div>
                      <p className="text-[10px] text-slate-400 mt-0.5 font-bold">{worker.totalJobs || 0} jobs</p>
                    </td>
                    <td className="py-4 px-4">
                      <div className="flex flex-col gap-1.5 items-start">
                        {worker.isDeleted ? (
                          <span className="px-2 py-0.5 rounded-full text-[9px] font-bold uppercase tracking-wider bg-rose-100 text-rose-700 border border-rose-200">
                            Archived / Deleted
                          </span>
                        ) : (
                          <>
                            <div className="flex items-center gap-1 flex-wrap">
                              <StatusBadge status={worker.approvalStatus} />
                              <FeeStatusBadge status={worker.registrationFeeStatus} amount={worker.registrationFeeAmount} role="WORKER" />
                            </div>
                            <AvailabilityToggleBadge
                              worker={worker}
                              onToggle={handleToggleAvailability}
                              loading={togglingAvailabilityId === worker._id}
                            />
                            {worker.approvalStatus === 'rejected' && worker.rejectionReason && (
                              <span className="text-[10px] text-red-500 max-w-[150px] truncate" title={worker.rejectionReason}>
                                {worker.rejectionReason}
                              </span>
                            )}
                          </>
                        )}
                      </div>
                    </td>
                    <td className="py-4 px-4 text-right">
                      <div className="flex items-center justify-end gap-2">
                        {/* Eye Button - View Details & Documents */}
                        <button
                          onClick={() => handleOpenDetails(worker)}
                          className="w-8 h-8 rounded-full bg-blue-50 text-blue-600 hover:bg-blue-600 hover:text-white flex items-center justify-center transition-all cursor-pointer shadow-sm hover:shadow"
                          title="View Details & Documents"
                        >
                          <FiEye size={16} />
                        </button>

                        {worker.isDeleted ? (
                          <button
                            onClick={() => handleAction(worker._id, 'restore')}
                            disabled={actionLoading === worker._id}
                            className="flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-300 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                            title="Restore Worker"
                          >
                            <FiRefreshCw size={13} className={actionLoading === worker._id ? 'animate-spin' : ''} />
                            <span>Restore</span>
                          </button>
                        ) : (
                          <>
                            {worker.approvalStatus === 'pending' && (
                              <>
                                <button
                                  onClick={() => handleAction(worker._id, 'approve')}
                                  disabled={actionLoading === worker._id}
                                  className="w-8 h-8 rounded-full bg-emerald-50 text-emerald-600 hover:bg-emerald-600 hover:text-white flex items-center justify-center transition-colors disabled:opacity-50 cursor-pointer"
                                  title="Approve Worker"
                                >
                                  <FiCheckCircle size={16} />
                                </button>
                                <button
                                  onClick={() => handleAction(worker._id, 'reject')}
                                  disabled={actionLoading === worker._id}
                                  className="w-8 h-8 rounded-full bg-red-50 text-red-600 hover:bg-red-600 hover:text-white flex items-center justify-center transition-colors disabled:opacity-50 cursor-pointer"
                                  title="Reject Worker"
                                >
                                  <FiXCircle size={16} />
                                </button>
                              </>
                            )}
                            {worker.approvalStatus === 'approved' && (
                              <button
                                onClick={() => handleAction(worker._id, 'suspend')}
                                disabled={actionLoading === worker._id}
                                className="w-8 h-8 rounded-full bg-amber-50 text-amber-600 hover:bg-amber-600 hover:text-white flex items-center justify-center transition-colors disabled:opacity-50 cursor-pointer"
                                title="Suspend Worker"
                              >
                                <FiSlash size={16} />
                              </button>
                            )}
                            {worker.approvalStatus === 'suspended' && (
                              <button
                                onClick={() => handleAction(worker._id, 'approve')}
                                disabled={actionLoading === worker._id}
                                className="w-8 h-8 rounded-full bg-emerald-50 text-emerald-600 hover:bg-emerald-600 hover:text-white flex items-center justify-center transition-colors disabled:opacity-50 cursor-pointer"
                                title="Re-activate Worker"
                              >
                                <FiCheckCircle size={16} />
                              </button>
                            )}
                            <button
                              onClick={() => handleAction(worker._id, 'delete')}
                              disabled={actionLoading === worker._id}
                              className="w-8 h-8 rounded-full bg-slate-100 text-slate-500 hover:bg-red-50 hover:text-red-600 flex items-center justify-center transition-colors disabled:opacity-50 cursor-pointer"
                              title="Delete Worker"
                            >
                              <FiTrash2 size={16} />
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </motion.tr>
                ))}
              </AnimatePresence>
            </tbody>
          </table>
        </div>
      )}

      {/* Worker Details & Documents Modal */}
      <AnimatePresence>
        {isDetailsModalOpen && selectedWorker && (
          <div className="fixed inset-0 bg-slate-950/70 backdrop-blur-md z-[100000] flex items-center justify-center p-2.5 sm:p-6 pb-20 sm:pb-6 overflow-hidden">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 15 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 15 }}
              transition={{ duration: 0.2 }}
              className="bg-white rounded-3xl shadow-2xl w-full max-w-3xl overflow-hidden flex flex-col max-h-[82vh] sm:max-h-[88vh] border border-slate-100 my-auto"
            >
              {/* Modal Header */}
              <div className="p-4 sm:p-6 border-b border-slate-100 flex items-center justify-between bg-slate-50/80 shrink-0">
                <div className="flex items-center gap-3 sm:gap-4 min-w-0">
                  <div className="relative shrink-0">
                    <div className="w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-gradient-to-tr from-blue-600 to-indigo-500 text-white font-black text-lg sm:text-xl flex items-center justify-center overflow-hidden shadow-md">
                      {selectedWorker.profilePhoto ? (
                        <img src={selectedWorker.profilePhoto} alt={selectedWorker.name} className="w-full h-full object-cover" />
                      ) : (
                        selectedWorker.name?.charAt(0) ?.toUpperCase()
                      )}
                    </div>
                    {/* Live Online/Offline Dot on Modal Avatar */}
                    <span
                      className={`absolute -bottom-1 -right-1 w-4 h-4 rounded-full border-2 border-white ${
                        isWorkerOnline(selectedWorker)
                          ? 'bg-emerald-500 shadow-2xs'
                          : 'bg-slate-300'
                      }`}
                      title={isWorkerOnline(selectedWorker) ? 'Worker is Online' : 'Worker is Offline'}
                    />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="text-base sm:text-xl font-black text-slate-900 truncate">{selectedWorker.name}</h3>
                      <StatusBadge status={selectedWorker.approvalStatus} />
                      <AvailabilityToggleBadge
                        worker={selectedWorker}
                        onToggle={handleToggleAvailability}
                        loading={togglingAvailabilityId === selectedWorker._id}
                      />
                    </div>
                    <div className="flex items-center gap-2 sm:gap-3 text-xs text-slate-500 mt-1 flex-wrap font-medium">
                      <span className="flex items-center gap-1"><FiPhone className="text-blue-500 shrink-0" /> {selectedWorker.phone}</span>
                      {selectedWorker.email && (
                        <span className="hidden sm:flex items-center gap-1"><FiMail className="text-indigo-500 shrink-0" /> {selectedWorker.email}</span>
                      )}
                      <span className="flex items-center gap-1">
                        <FiUser className="text-emerald-500 shrink-0" /> Gender: {selectedWorker.gender ? selectedWorker.gender.charAt(0).toUpperCase() + selectedWorker.gender.slice(1) : 'Not provided'}
                      </span>
                      <span className="flex items-center gap-1">
                        <FiUser className="text-emerald-500 shrink-0" /> Age: {selectedWorker.dateOfBirth
                          ? `${calculateAge(selectedWorker.dateOfBirth)} yrs (DOB ${new Date(selectedWorker.dateOfBirth).toLocaleDateString('en-IN', { timeZone: 'UTC' })})`
                          : 'Not provided'}
                      </span>
                      {selectedWorker.workerType === 'TEAM_LEADER' ? (
                        <span className="bg-purple-100 text-purple-800 border border-purple-200 font-bold px-2.5 py-0.5 rounded-lg inline-flex items-center gap-1.5 shadow-2xs">
                          <FiUsers size={12} className="text-purple-600" />
                          Team Leader
                        </span>
                      ) : (
                        <span className="bg-blue-100 text-blue-800 border border-blue-200 font-bold px-2.5 py-0.5 rounded-lg inline-flex items-center gap-1.5 shadow-2xs">
                          <FiUser size={12} className="text-blue-600" />
                          Independent Worker
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                <button
                  onClick={() => {
                    setIsDetailsModalOpen(false);
                    setSelectedWorker(null);
                    setOpenedFromLeader(null);
                  }}
                  className="w-9 h-9 rounded-xl bg-slate-100 text-slate-500 hover:bg-slate-200 hover:text-slate-800 flex items-center justify-center transition-all cursor-pointer shrink-0 ml-2"
                >
                  <FiX size={18} />
                </button>
              </div>

              {/* Modal Body */}
              <div className="p-4 sm:p-6 overflow-y-auto space-y-4 sm:space-y-6 flex-1">
                {detailsLoading ? (
                  <div className="py-12 flex justify-center items-center">
                    <LogoLoader />
                  </div>
                ) : (
                  <>
                    {openedFromLeader && (
                      <button
                        type="button"
                        onClick={() => handleOpenDetails(openedFromLeader)}
                        className="text-xs font-bold text-purple-700 hover:text-purple-900 flex items-center gap-1 -mb-1"
                      >
                        ← Back to team leader {openedFromLeader.name}
                      </button>
                    )}
                    {/* Worker Role Information Card */}
                    {selectedWorker.workerType === 'TEAM_LEADER' ? (
                      <div className="p-4 rounded-2xl bg-gradient-to-r from-purple-50 via-indigo-50 to-purple-50/60 border border-purple-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
                        <div className="flex items-center gap-3">
                          <div className="w-10 h-10 rounded-xl bg-purple-600 text-white flex items-center justify-center font-bold shrink-0 shadow-sm shadow-purple-500/20">
                            <FiUsers size={18} />
                          </div>
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="text-[10px] font-black uppercase tracking-wider bg-purple-200 text-purple-800 px-2 py-0.5 rounded-md">
                                Team Leader Account
                              </span>
                              {selectedWorker.team?.status && (
                                <span className="text-[10px] font-bold text-slate-500">
                                  Status: {selectedWorker.team.status}
                                </span>
                              )}
                            </div>
                            <h5 className="text-sm font-black text-slate-800 mt-0.5">
                              {selectedWorker.team?.name || 'No team formed yet'}
                            </h5>
                          </div>
                        </div>
                        <div className="flex items-center gap-2 self-start sm:self-auto">
                          <span className="px-3 py-1.5 bg-white rounded-xl border border-purple-200 text-xs font-bold text-purple-700 shadow-2xs">
                            👥 {selectedWorker.teamMembers?.length || 0} Team Members
                          </span>
                        </div>
                      </div>
                    ) : (selectedWorker.team || selectedWorker.teamId) ? (
                      <div className="p-4 rounded-2xl bg-gradient-to-r from-indigo-50 via-blue-50 to-indigo-50/60 border border-indigo-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
                        <div className="flex items-center gap-3">
                          <div className="w-10 h-10 rounded-xl bg-indigo-600 text-white flex items-center justify-center font-bold shrink-0 shadow-sm shadow-indigo-500/20">
                            <FiUsers size={18} />
                          </div>
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="text-[10px] font-black uppercase tracking-wider bg-indigo-200 text-indigo-800 px-2 py-0.5 rounded-md">
                                Crew Member
                              </span>
                              <span className="text-xs font-bold text-slate-700">
                                Team: {selectedWorker.team?.name || selectedWorker.teamId?.name || 'Assigned Farm Team'}
                              </span>
                            </div>
                            <p className="text-xs text-indigo-950 font-semibold mt-1">
                              Team Leader: <span className="font-extrabold">{selectedWorker.team?.leaderId?.name || selectedWorker.teamId?.leaderId?.name || selectedWorker.managedByLeaderId?.name || 'Assigned Leader'}</span>
                              {(selectedWorker.team?.leaderId?.phone || selectedWorker.teamId?.leaderId?.phone || selectedWorker.managedByLeaderId?.phone) && (
                                <span className="text-slate-500 font-normal ml-1.5">
                                  ({selectedWorker.team?.leaderId?.phone || selectedWorker.teamId?.leaderId?.phone || selectedWorker.managedByLeaderId?.phone})
                                </span>
                              )}
                            </p>
                          </div>
                        </div>
                        <div className="self-start sm:self-auto">
                          <span className="px-3 py-1.5 bg-white rounded-xl border border-indigo-200 text-xs font-bold text-indigo-700 shadow-2xs">
                            Active Member
                          </span>
                        </div>
                        {selectedWorker.isOfflineMember && (
                          <div className="w-full sm:basis-full mt-2 p-3 bg-white rounded-xl border border-amber-200 space-y-2">
                            <p className="text-xs font-bold text-amber-800">Offline worker: move to another Team Leader</p>
                            <div className="flex gap-2">
                              <select
                                value={transferLeaderId}
                                onFocus={loadLeaders}
                                onChange={(e) => setTransferLeaderId(e.target.value)}
                                className="flex-1 px-3 py-2 border border-gray-200 rounded-lg text-xs bg-white"
                              >
                                <option value="">Select new leader</option>
                                {leaderOptions
                                  .filter((l) => String(l._id) !== String(selectedWorker.managedByLeaderId?._id || selectedWorker.managedByLeaderId))
                                  .map((l) => <option key={l._id} value={l._id}>{l.name} ({l.phone})</option>)}
                              </select>
                              <button
                                type="button"
                                onClick={handleTransfer}
                                disabled={isTransferring || !transferLeaderId}
                                className="px-3 py-2 rounded-lg text-xs font-bold text-white bg-amber-600 hover:bg-amber-700 disabled:bg-gray-300 cursor-pointer"
                              >
                                {isTransferring ? 'Moving...' : 'Move'}
                              </button>
                            </div>
                            <p className="text-[10px] text-gray-500">Not allowed while the worker has a job or the current leader still holds their unconfirmed pay.</p>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="p-3.5 rounded-2xl bg-blue-50/70 border border-blue-200/80 flex items-center gap-3 text-xs text-blue-900 font-medium">
                        <div className="w-8 h-8 rounded-lg bg-blue-600 text-white flex items-center justify-center font-bold shrink-0 shadow-xs">
                          <FiUser size={15} />
                        </div>
                        <div>
                          <p className="font-bold text-blue-950">Independent Farm Worker</p>
                          <p className="text-blue-700 text-[11px] mt-0.5">Direct individual worker available for single-worker farm bookings (No current team).</p>
                        </div>
                      </div>
                    )}

                    {/* Team Members Roster for Team Leader */}
                    {selectedWorker.workerType === 'TEAM_LEADER' && selectedWorker.teamMembers?.length > 0 && (
                      <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                            Team Roster ({selectedWorker.teamMembers.length} Members)
                          </span>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {selectedWorker.teamMembers.map((m, idx) => (
                            <div
                              key={m._id || idx}
                              onClick={() => handleOpenDetails(m, selectedWorker)}
                              className="flex items-center justify-between gap-2 bg-white px-3 py-2 rounded-xl border border-slate-100 text-xs shadow-2xs cursor-pointer hover:border-purple-300 hover:shadow-xs transition-all"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <div className="w-6 h-6 rounded-full bg-indigo-50 text-indigo-600 flex items-center justify-center font-bold text-[10px]">
                                  {m.name ? m.name[0] : 'W'}
                                </div>
                                <div className="truncate">
                                  <p className="font-bold text-slate-800 truncate">{m.name}</p>
                                  <p className="text-[10px] text-slate-400">{m.phone || 'No phone'}</p>
                                </div>
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                {m.hasBike && (
                                  <span className="text-[10px] font-bold text-emerald-600 bg-emerald-50 px-1.5 py-0.5 rounded">
                                    🛵
                                  </span>
                                )}
                                <span className="inline-flex items-center gap-1 text-[10px] font-bold text-purple-700 bg-purple-50 px-2 py-1 rounded-lg">
                                  <FiEye size={11} /> View
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Rejection Notice if applicable */}
                    {selectedWorker.approvalStatus === 'rejected' && (
                      <div className="p-3.5 sm:p-4 rounded-2xl bg-red-50 border border-red-200 flex items-start gap-3">
                        <FiAlertCircle className="text-red-600 text-xl shrink-0 mt-0.5" />
                        <div>
                          <p className="text-xs font-bold text-red-800 uppercase tracking-wider">Application Rejected</p>
                          <p className="text-sm text-red-700 mt-0.5 font-medium">
                            {selectedWorker.rejectionReason || 'No specific reason provided.'}
                          </p>
                        </div>
                      </div>
                    )}

                    {/* Admin Traceability Notice */}
                    {selectedWorker.createdByAdmin && (
                      <div className="p-3.5 rounded-2xl bg-amber-50/70 border border-amber-200/80 flex items-center justify-between text-xs text-amber-900 font-medium">
                        <div className="flex items-center gap-2.5">
                          <FiShield className="text-amber-600" size={16} />
                          <div>
                            <span className="font-bold text-amber-950">Created by Admin:</span> {selectedWorker.createdByAdmin.name} ({selectedWorker.createdByAdmin.email})
                          </div>
                        </div>
                        <span className="text-[10px] uppercase font-black bg-amber-200 text-amber-900 px-2 py-0.5 rounded">
                          {selectedWorker.createdByAdmin.role || 'Admin'}
                        </span>
                      </div>
                    )}

                    {/* Verification Documents (Aadhar & Driving License) Section */}
                    <div className="space-y-3">
                      <div className="flex items-center justify-between flex-wrap gap-2">
                        <h4 className="text-xs sm:text-sm font-black uppercase tracking-wider text-slate-700 flex items-center gap-2">
                          <FiShield className="text-blue-600" /> Verification Documents
                        </h4>
                        <div className="flex items-center flex-wrap gap-1.5">
                          {selectedWorker.hasBike && (
                            <span className="text-xs font-bold px-2.5 py-1 bg-emerald-50 text-emerald-700 rounded-lg border border-emerald-100 flex items-center gap-1">
                              🛵 Bike Commuter
                            </span>
                          )}
                          {selectedWorker.aadhar?.number && (
                            <span className="text-xs font-bold px-2.5 py-1 bg-blue-50 text-blue-700 rounded-lg border border-blue-100">
                              Aadhar: {selectedWorker.aadhar.number}
                            </span>
                          )}
                          {selectedWorker.drivingLicense?.number && (
                            <span className="text-xs font-bold px-2.5 py-1 bg-purple-50 text-purple-700 rounded-lg border border-purple-100">
                              DL: {selectedWorker.drivingLicense.number}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
                        {/* Aadhar Front */}
                        <div className="bg-slate-50 border border-slate-200 rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between">
                          <div className="flex items-center justify-between mb-2">
                            <span className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                              <FiFileText className="text-blue-500" /> Aadhar Front
                            </span>
                            {selectedWorker.aadhar?.document && (
                              <a
                                href={selectedWorker.aadhar.document}
                                target="_blank"
                                rel="noreferrer"
                                className="text-xs text-blue-600 hover:text-blue-800 font-bold inline-flex items-center gap-1 hover:underline"
                              >
                                Full View <FiExternalLink size={12} />
                              </a>
                            )}
                          </div>

                          {selectedWorker.aadhar?.document ? (
                            <div 
                              onClick={() => setPreviewImage(selectedWorker.aadhar.document)}
                              className="relative group rounded-xl overflow-hidden bg-slate-900/5 aspect-[16/10] border border-slate-200 flex items-center justify-center cursor-pointer"
                            >
                              <img
                                src={selectedWorker.aadhar.document}
                                alt="Aadhar Front"
                                className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                              />
                              <div className="absolute inset-0 bg-slate-900/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-white font-bold text-xs gap-1.5">
                                <FiEye size={16} /> Click to Zoom
                              </div>
                            </div>
                          ) : (
                            <div className="rounded-xl border-2 border-dashed border-slate-200 aspect-[16/10] flex flex-col items-center justify-center text-slate-400 p-4 text-center">
                              <FiFileText size={24} className="mb-1 text-slate-300" />
                              <span className="text-xs font-semibold">Front not uploaded</span>
                            </div>
                          )}
                        </div>

                        {/* Aadhar Back */}
                        <div className="bg-slate-50 border border-slate-200 rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between">
                          <div className="flex items-center justify-between mb-2">
                            <span className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                              <FiFileText className="text-blue-500" /> Aadhar Back
                            </span>
                            {selectedWorker.aadhar?.backDocument && (
                              <a
                                href={selectedWorker.aadhar.backDocument}
                                target="_blank"
                                rel="noreferrer"
                                className="text-xs text-blue-600 hover:text-blue-800 font-bold inline-flex items-center gap-1 hover:underline"
                              >
                                Full View <FiExternalLink size={12} />
                              </a>
                            )}
                          </div>

                          {selectedWorker.aadhar?.backDocument ? (
                            <div 
                              onClick={() => setPreviewImage(selectedWorker.aadhar.backDocument)}
                              className="relative group rounded-xl overflow-hidden bg-slate-900/5 aspect-[16/10] border border-slate-200 flex items-center justify-center cursor-pointer"
                            >
                              <img
                                src={selectedWorker.aadhar.backDocument}
                                alt="Aadhar Back"
                                className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                              />
                              <div className="absolute inset-0 bg-slate-900/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-white font-bold text-xs gap-1.5">
                                <FiEye size={16} /> Click to Zoom
                              </div>
                            </div>
                          ) : (
                            <div className="rounded-xl border-2 border-dashed border-slate-200 aspect-[16/10] flex flex-col items-center justify-center text-slate-400 p-4 text-center">
                              <FiFileText size={24} className="mb-1 text-slate-300" />
                              <span className="text-xs font-semibold">Back not uploaded</span>
                            </div>
                          )}
                        </div>

                        {/* Driving License Document */}
                        {(selectedWorker.drivingLicense?.document || selectedWorker.hasBike || selectedWorker.drivingLicense?.number) && (
                          <div className="bg-slate-50 border border-slate-200 rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between sm:col-span-2">
                            <div className="flex items-center justify-between mb-2">
                              <span className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                                <FiFileText className="text-purple-600" /> Driving License (DL)
                              </span>
                              {selectedWorker.drivingLicense?.document && (
                                <a
                                  href={selectedWorker.drivingLicense.document}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-xs text-blue-600 hover:text-blue-800 font-bold inline-flex items-center gap-1 hover:underline"
                                >
                                  Full View <FiExternalLink size={12} />
                                </a>
                              )}
                            </div>

                            {selectedWorker.drivingLicense?.document ? (
                              <div 
                                onClick={() => setPreviewImage(selectedWorker.drivingLicense.document)}
                                className="relative group rounded-xl overflow-hidden bg-slate-900/5 aspect-[16/10] border border-slate-200 flex items-center justify-center cursor-pointer"
                              >
                                <img
                                  src={selectedWorker.drivingLicense.document}
                                  alt="Driving License"
                                  className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                                />
                                <div className="absolute inset-0 bg-slate-900/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-white font-bold text-xs gap-1.5">
                                  <FiEye size={16} /> Click to Zoom
                                </div>
                              </div>
                            ) : (
                              <div className="rounded-xl border-2 border-dashed border-slate-200 aspect-[16/10] flex flex-col items-center justify-center text-slate-400 p-4 text-center">
                                <FiFileText size={24} className="mb-1 text-slate-300" />
                                <span className="text-xs font-semibold">
                                  {selectedWorker.drivingLicense?.number ? `DL #${selectedWorker.drivingLicense.number} (Photo not uploaded)` : 'DL Photo not provided'}
                                </span>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Quick Stats Grid */}
                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 sm:gap-3">
                      <div className="bg-slate-50 p-3 rounded-2xl border border-slate-100">
                        <span className="text-[10px] sm:text-[11px] font-bold text-slate-400 uppercase tracking-wider block">Rating</span>
                        <div className="flex items-center gap-1 font-black text-amber-500 text-sm sm:text-base mt-0.5">
                          <FiStar className="fill-amber-500" /> {selectedWorker.rating?.toFixed(1) || '0.0'}
                        </div>
                      </div>
                      <div className="bg-slate-50 p-3 rounded-2xl border border-slate-100">
                        <span className="text-[10px] sm:text-[11px] font-bold text-slate-400 uppercase tracking-wider block">Total Jobs</span>
                        <p className="font-black text-slate-800 text-sm sm:text-base mt-0.5">
                          {workerStats?.totalJobs ?? selectedWorker.totalJobs ?? 0}
                        </p>
                      </div>
                      <div className="bg-slate-50 p-3 rounded-2xl border border-slate-100">
                        <span className="text-[10px] sm:text-[11px] font-bold text-slate-400 uppercase tracking-wider block">Completed</span>
                        <p className="font-black text-emerald-600 text-sm sm:text-base mt-0.5">
                          {workerStats?.completedJobs ?? selectedWorker.completedJobs ?? 0}
                        </p>
                      </div>
                      <div className="bg-slate-50 p-3 rounded-2xl border border-slate-100">
                        <span className="text-[10px] sm:text-[11px] font-bold text-slate-400 uppercase tracking-wider block">Reg. Fee</span>
                        <div className="mt-1">
                          <FeeStatusBadge status={selectedWorker.registrationFeeStatus} amount={selectedWorker.registrationFeeAmount} role="WORKER" />
                        </div>
                      </div>
                      <div className="bg-slate-50 p-3 rounded-2xl border border-slate-100 col-span-2 sm:col-span-1 flex flex-col justify-between">
                        <span className="text-[10px] sm:text-[11px] font-bold text-slate-400 uppercase tracking-wider block">Duty Status</span>
                        <div className="mt-1">
                          <AvailabilityToggleBadge
                            worker={selectedWorker}
                            onToggle={handleToggleAvailability}
                            loading={togglingAvailabilityId === selectedWorker._id}
                          />
                        </div>
                      </div>
                    </div>

                    {/* Skills & Pricing */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
                      {/* Skills & Categories */}
                      <div className="bg-slate-50 p-3.5 sm:p-4 rounded-2xl border border-slate-100 space-y-2.5">
                        <h4 className="text-xs font-black uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
                          <FiBriefcase className="text-blue-500" /> Skills & Services
                        </h4>
                        <div>
                          <div className="flex flex-wrap gap-1.5">
                            {selectedWorker.skills?.length > 0 ? (
                              selectedWorker.skills.map((s, idx) => (
                                <span key={idx} className="bg-white border border-blue-200 text-blue-700 text-xs font-bold px-2.5 py-1 rounded-lg shadow-2xs">
                                  {s}
                                </span>
                              ))
                            ) : (
                              <span className="text-xs text-slate-400">No skills specified</span>
                            )}
                          </div>
                        </div>

                        {selectedWorker.serviceCategories?.length > 0 && (
                          <div className="pt-2 border-t border-slate-200/60">
                            <span className="text-[10px] text-slate-400 font-bold block mb-1">Categories:</span>
                            <div className="flex flex-wrap gap-1.5">
                              {selectedWorker.serviceCategories.map((c, idx) => (
                                <span key={idx} className="bg-slate-200/80 text-slate-700 text-xs font-bold px-2 py-0.5 rounded-lg">
                                  {c}
                                </span>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Standard Pricing */}
                      <div className="bg-slate-50 p-3.5 sm:p-4 rounded-2xl border border-slate-100 space-y-2.5">
                        <h4 className="text-xs font-black uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
                          <FiDollarSign className="text-emerald-500" /> Standard Rates
                        </h4>
                        <div className="space-y-1.5">
                          <div className="flex justify-between items-center text-xs bg-white p-2 rounded-xl border border-slate-200/80">
                            <span className="text-slate-500 font-medium">Hourly Rate:</span>
                            <span className="font-black text-slate-800">₹{selectedWorker.hourlyRate || 0} / hr</span>
                          </div>
                          <div className="flex justify-between items-center text-xs bg-white p-2 rounded-xl border border-slate-200/80">
                            <span className="text-slate-500 font-medium">Daily Rate:</span>
                            <span className="font-black text-slate-800">₹{selectedWorker.dailyRate || 0} / day</span>
                          </div>
                          <div className="flex justify-between items-center text-xs bg-white p-2 rounded-xl border border-slate-200/80">
                            <span className="text-slate-500 font-medium">Land Rate:</span>
                            <span className="font-black text-slate-800">₹{selectedWorker.landRate || 0} / acre</span>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Address & Location */}
                    <div className="bg-slate-50 p-3.5 sm:p-4 rounded-2xl border border-slate-100 space-y-1.5">
                      <h4 className="text-xs font-black uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
                        <FiMapPin className="text-rose-500" /> Address Details
                      </h4>
                      <div className="text-xs text-slate-600 font-medium space-y-0.5">
                        <p>
                          <span className="font-bold text-slate-700">Full Address: </span>
                          {selectedWorker.address?.fullAddress || selectedWorker.address?.addressLine1 || 'Not specified'}
                        </p>
                        {(selectedWorker.address?.city || selectedWorker.address?.state || selectedWorker.address?.pincode) && (
                          <p className="text-slate-500">
                            {[selectedWorker.address?.city, selectedWorker.address?.state, selectedWorker.address?.pincode]
                              .filter(Boolean)
                              .join(', ')}
                            {selectedWorker.address?.landmark && ` (Near ${selectedWorker.address.landmark})`}
                          </p>
                        )}
                        {getLocationInfo(selectedWorker).mapUrl && (
                          <a
                            href={getLocationInfo(selectedWorker).mapUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-block font-bold text-blue-600 hover:underline pt-0.5"
                          >
                            View on map
                          </a>
                        )}
                      </div>
                    </div>
                  </>
                )}
              </div>

              {/* Modal Footer - Actions (Approve, Reject, Delete, Restore, Close) */}
              <div className="p-3 sm:p-4 border-t border-slate-100 bg-slate-50/95 backdrop-blur-xs flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-2 sm:gap-3 shrink-0">
                {selectedWorker.isDeleted ? (
                  <button
                    type="button"
                    onClick={() => handleAction(selectedWorker._id, 'restore')}
                    disabled={actionLoading === selectedWorker._id}
                    className="w-full sm:w-auto px-4 py-2.5 bg-emerald-50 text-emerald-700 hover:bg-emerald-600 hover:text-white border border-emerald-300 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <FiRefreshCw size={14} className={actionLoading === selectedWorker._id ? 'animate-spin' : ''} /> Restore Worker
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => handleAction(selectedWorker._id, 'delete')}
                    disabled={actionLoading === selectedWorker._id}
                    className="w-full sm:w-auto px-4 py-2.5 bg-red-50 text-red-600 hover:bg-red-600 hover:text-white rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <FiTrash2 size={14} /> Delete Worker
                  </button>
                )}

                <div className="w-full sm:w-auto flex items-center gap-2 flex-wrap sm:flex-nowrap">
                  <button
                    type="button"
                    onClick={() => navigate(`/admin/workers/${selectedWorker._id}/report`)}
                    className="flex-1 sm:flex-none px-4 py-2.5 bg-blue-600 text-white hover:bg-blue-700 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <FiFileText size={14} /> Worker Report
                  </button>

                  {/* Reject button */}
                  {selectedWorker.approvalStatus !== 'rejected' && (
                    <button
                      type="button"
                      onClick={() => handleAction(selectedWorker._id, 'reject')}
                      disabled={actionLoading === selectedWorker._id}
                      className="flex-1 sm:flex-none px-4 py-2.5 bg-rose-100 text-rose-700 hover:bg-rose-600 hover:text-white rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <FiXCircle size={15} /> Reject
                    </button>
                  )}

                  {/* Approve / Re-activate button */}
                  {selectedWorker.approvalStatus !== 'approved' && (
                    <button
                      type="button"
                      onClick={() => handleAction(selectedWorker._id, 'approve')}
                      disabled={actionLoading === selectedWorker._id}
                      className="flex-1 sm:flex-none px-5 py-2.5 bg-emerald-600 text-white hover:bg-emerald-700 rounded-xl text-xs font-bold transition-all shadow-md hover:shadow-lg flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <FiCheckCircle size={15} /> Approve Worker
                    </button>
                  )}

                  {/* Suspend button if approved */}
                  {selectedWorker.approvalStatus === 'approved' && (
                    <button
                      type="button"
                      onClick={() => handleAction(selectedWorker._id, 'suspend')}
                      disabled={actionLoading === selectedWorker._id}
                      className="flex-1 sm:flex-none px-4 py-2.5 bg-amber-100 text-amber-800 hover:bg-amber-600 hover:text-white rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <FiSlash size={14} /> Suspend
                    </button>
                  )}

                  {/* Close button */}
                  <button
                    type="button"
                    onClick={() => {
                      setIsDetailsModalOpen(false);
                      setSelectedWorker(null);
                    }}
                    className="flex-1 sm:flex-none px-4 py-2.5 bg-slate-200 text-slate-700 hover:bg-slate-300 rounded-xl text-xs font-bold transition-all cursor-pointer text-center justify-center"
                  >
                    Close
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Image Lightbox Preview Modal */}
      <AnimatePresence>
        {previewImage && (
          <div 
            onClick={() => setPreviewImage(null)}
            className="fixed inset-0 bg-black/90 backdrop-blur-md z-[100001] flex items-center justify-center p-3 sm:p-6 cursor-zoom-out"
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.9 }}
              className="relative max-w-4xl max-h-[85vh] bg-slate-900 rounded-2xl overflow-hidden p-2 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                onClick={() => setPreviewImage(null)}
                className="absolute top-4 right-4 z-10 w-9 h-9 rounded-full bg-black/60 text-white hover:bg-black flex items-center justify-center cursor-pointer"
              >
                <FiX size={20} />
              </button>
              <img
                src={previewImage}
                alt="Document Preview"
                className="max-h-[80vh] w-auto max-w-full rounded-lg object-contain mx-auto"
              />
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Add Worker Modal */}
      <AnimatePresence>
        {isAddModalOpen && (
          <div className="fixed inset-0 bg-slate-950/70 backdrop-blur-sm z-[100000] flex items-center justify-center p-3 sm:p-4 pb-20 sm:pb-4">
            <motion.div
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              className="bg-white rounded-2xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto"
            >
              <div className="p-4 border-b border-gray-100 flex justify-between items-center bg-gray-50/50 sticky top-0 z-10 backdrop-blur-xs">
                <div>
                  <h3 className="font-bold text-gray-800">Add New Worker</h3>
                  <p className="text-[11px] text-gray-400">Register a new worker or team leader directly</p>
                </div>
                <button
                  type="button"
                  onClick={() => { setIsAddModalOpen(false); setIsSkillsOpen(false); }}
                  className="p-1 text-gray-400 hover:text-gray-600 rounded-lg hover:bg-gray-100 cursor-pointer"
                >
                  <FiX className="w-5 h-5" />
                </button>
              </div>

              <form onSubmit={handleAddWorker} className="p-4 space-y-4">
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Full Name *</label>
                  <input
                    type="text"
                    required
                    value={newWorker.name}
                    onChange={(e) => setNewWorker({ ...newWorker, name: e.target.value })}
                    className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                    placeholder="Enter worker's name"
                  />
                </div>

                <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-2">
                  <label className="block text-xs font-bold text-gray-800">📱 Does the worker have a big Android smartphone?</label>
                  <p className="text-[11px] text-gray-500">Yes: registered as an online worker with their own login. No (or a small phone): registered as an offline worker who works under a Team Leader.</p>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setNewWorker({ ...newWorker, isOfflineMember: false, leaderId: '' })}
                      className={`py-2 rounded-lg text-xs font-bold border cursor-pointer ${!newWorker.isOfflineMember ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-600 border-gray-200'}`}
                    >
                      Yes, smartphone (online)
                    </button>
                    <button
                      type="button"
                      onClick={() => { setNewWorker({ ...newWorker, isOfflineMember: true, workerType: 'WORKER' }); loadLeaders(); }}
                      className={`py-2 rounded-lg text-xs font-bold border cursor-pointer ${newWorker.isOfflineMember ? 'bg-amber-600 text-white border-amber-600' : 'bg-white text-gray-600 border-gray-200'}`}
                    >
                      No phone / small phone (offline)
                    </button>
                  </div>
                  {newWorker.isOfflineMember && (
                    <div>
                      <label className="block text-xs font-medium text-gray-700 mb-1">Team Leader *</label>
                      <select
                        value={newWorker.leaderId}
                        onChange={(e) => setNewWorker({ ...newWorker, leaderId: e.target.value })}
                        className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white focus:outline-none focus:border-blue-500"
                      >
                        <option value="">{leadersLoaded ? 'Select a Team Leader' : 'Loading leaders...'}</option>
                        {leaderOptions.map((l) => (
                          <option key={l._id} value={l._id}>{l.name} ({l.phone})</option>
                        ))}
                      </select>
                      <p className="mt-1 text-[11px] text-amber-700">The leader runs this worker's jobs and receives their pay. The worker cannot log in.</p>
                    </div>
                  )}
                </div>

                <div>
                  <div className="flex justify-between items-center mb-1">
                    <label className="block text-xs font-medium text-gray-700">Phone Number {newWorker.isOfflineMember ? '(Optional)' : '*'}</label>
                    <span className="text-[10px] text-gray-400 font-mono">{newWorker.phone.length}/10 digits</span>
                  </div>
                  <div className="flex rounded-lg shadow-xs">
                    <span className="inline-flex items-center px-3 rounded-l-lg border border-r-0 border-gray-200 bg-gray-50 text-gray-600 text-xs font-semibold select-none">
                      🇮🇳 +91
                    </span>
                    <input
                      type="tel"
                      required={!newWorker.isOfflineMember}
                      maxLength={10}
                      value={newWorker.phone}
                      onChange={(e) => setNewWorker({ ...newWorker, phone: e.target.value.replace(/\D/g, '').slice(0, 10) })}
                      className={`w-full px-3 py-2 border rounded-r-lg text-sm focus:outline-none font-medium ${
                        newWorker.phone.length === 10 && !/^[6-9]/.test(newWorker.phone)
                          ? 'border-red-400 bg-red-50/20'
                          : 'border-gray-200 focus:border-blue-500 focus:ring-1 focus:ring-blue-500'
                      }`}
                      placeholder="Enter 10-digit mobile number"
                    />
                  </div>
                  {newWorker.phone.length === 10 && !/^[6-9]/.test(newWorker.phone) && (
                    <p className="mt-1 text-[11px] text-red-600 font-medium">Indian mobile numbers must start with 6, 7, 8, or 9</p>
                  )}
                </div>

                {!newWorker.isOfflineMember && (
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Email Address (Optional)</label>
                  <input
                    type="email"
                    value={newWorker.email}
                    onChange={(e) => setNewWorker({ ...newWorker, email: e.target.value })}
                    className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                    placeholder="Enter email address"
                  />
                </div>
                )}

                <div className="grid grid-cols-2 gap-3">
                  {!newWorker.isOfflineMember && (
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Worker Type</label>
                    <select
                      value={newWorker.workerType}
                      onChange={(e) => setNewWorker({ ...newWorker, workerType: e.target.value })}
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white focus:outline-none focus:border-blue-500"
                    >
                      <option value="WORKER">Independent Worker</option>
                      <option value="TEAM_LEADER">Team Leader</option>
                    </select>
                  </div>
                  )}
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Gender</label>
                    <select
                      value={newWorker.gender}
                      onChange={(e) => setNewWorker({ ...newWorker, gender: e.target.value })}
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white focus:outline-none focus:border-blue-500"
                    >
                      <option value="male">Male</option>
                      <option value="female">Female</option>
                      <option value="other">Other</option>
                    </select>
                  </div>
                </div>

                <DobInput
                  label="Date of Birth *"
                  value={newWorker.dateOfBirth}
                  onChange={(dateOfBirth) => setNewWorker({ ...newWorker, dateOfBirth })}
                  inputClassName="py-2 text-sm"
                />

                {/* Rates & Experience */}
                <div className="grid grid-cols-3 gap-2.5">
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Hourly (₹)</label>
                    <input
                      type="number"
                      min="0"
                      value={newWorker.hourlyRate}
                      onChange={(e) => setNewWorker({ ...newWorker, hourlyRate: e.target.value })}
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:border-blue-500"
                      placeholder="e.g. 100"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Daily (₹)</label>
                    <input
                      type="number"
                      min="0"
                      value={newWorker.dailyRate}
                      onChange={(e) => setNewWorker({ ...newWorker, dailyRate: e.target.value })}
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:border-blue-500"
                      placeholder="e.g. 700"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Exp (Years)</label>
                    <input
                      type="number"
                      min="0"
                      max="50"
                      value={newWorker.experienceYears}
                      onChange={(e) => setNewWorker({ ...newWorker, experienceYears: e.target.value })}
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:border-blue-500"
                      placeholder="e.g. 3"
                    />
                  </div>
                </div>

                {/* Commuter / Transport Details */}
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
                  <div>
                    <label className="block text-xs font-bold text-gray-800 mb-1">
                      🛵 Bike Commuter
                    </label>
                    <p className="text-[11px] text-gray-500 mb-2">
                      Does the worker have a bike/motorcycle for daily farm commute?
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setNewWorker({ ...newWorker, hasBike: true })}
                        className={`py-2 px-3 rounded-lg text-xs font-bold border flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                          newWorker.hasBike
                            ? 'bg-emerald-50 border-emerald-400 text-emerald-800 shadow-xs ring-2 ring-emerald-500/20'
                            : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-100'
                        }`}
                      >
                        <span>🛵 Yes, Has Bike</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setNewWorker({ ...newWorker, hasBike: false, drivingLicenseNumber: '' })}
                        className={`py-2 px-3 rounded-lg text-xs font-bold border flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                          !newWorker.hasBike
                            ? 'bg-slate-200/80 border-slate-400 text-slate-800 shadow-xs ring-2 ring-slate-400/20'
                            : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-100'
                        }`}
                      >
                        <span>🚶 No Bike</span>
                      </button>
                    </div>
                  </div>

                  {newWorker.hasBike && (
                    <div>
                      <label className="block text-xs font-medium text-gray-700 mb-1">
                        Driving License Number (Optional)
                      </label>
                      <input
                        type="text"
                        value={newWorker.drivingLicenseNumber}
                        onChange={(e) => setNewWorker({ ...newWorker, drivingLicenseNumber: e.target.value.toUpperCase() })}
                        placeholder="e.g. MH12 20200001234"
                        className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white focus:outline-none focus:border-blue-500 uppercase font-mono"
                      />
                    </div>
                  )}
                </div>

                {/* Identity Verification (Aadhaar) */}
                <div>
                  <div className="flex justify-between items-center mb-1">
                    <label className="block text-xs font-medium text-gray-700">Aadhaar Card Number (Optional)</label>
                    {newWorker.aadharNumber && (
                      <span className="text-[10px] text-gray-400 font-mono">{newWorker.aadharNumber.length}/12 digits</span>
                    )}
                  </div>
                  <input
                    type="text"
                    maxLength={12}
                    value={newWorker.aadharNumber}
                    onChange={(e) => setNewWorker({ ...newWorker, aadharNumber: e.target.value.replace(/\D/g, '').slice(0, 12) })}
                    placeholder="12-digit Aadhaar number"
                    className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:border-blue-500 font-mono tracking-wider"
                  />
                </div>

                {/* Aadhaar card photos: take a photo or upload */}
                <div className="grid grid-cols-2 gap-2.5">
                  <DocumentPhotoField label="Aadhaar front (optional)" value={newWorker.aadharDocument} onChange={(v) => setNewWorker((w) => ({ ...w, aadharDocument: v }))} onError={toast.error} />
                  <DocumentPhotoField label="Aadhaar back (optional)" value={newWorker.aadharBackDocument} onChange={(v) => setNewWorker((w) => ({ ...w, aadharBackDocument: v }))} onError={toast.error} />
                </div>

                {/* Location Details */}
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">City / Village (Optional)</label>
                    <input
                      type="text"
                      value={newWorker.city}
                      onChange={(e) => setNewWorker({ ...newWorker, city: e.target.value })}
                      placeholder="e.g. Indore"
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Pincode (Optional)</label>
                    <input
                      type="text"
                      maxLength={6}
                      value={newWorker.pincode}
                      onChange={(e) => setNewWorker({ ...newWorker, pincode: e.target.value.replace(/\D/g, '').slice(0, 6) })}
                      placeholder="e.g. 452001"
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:border-blue-500 font-mono"
                    />
                  </div>
                </div>

                {/* Skills */}
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Skills (Optional)</label>
                  <div className="relative" ref={skillsDropdownRef}>
                    <button
                      type="button"
                      onClick={() => setIsSkillsOpen((o) => !o)}
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm flex items-center justify-between bg-white focus:outline-none focus:border-blue-500"
                    >
                      <span className={newWorker.skills.length ? 'text-gray-800' : 'text-gray-400'}>
                        {newWorker.skills.length ? `${newWorker.skills.length} selected` : 'Select skills...'}
                      </span>
                      <FiChevronDown className={`w-4 h-4 text-gray-400 transition-transform ${isSkillsOpen ? 'rotate-180' : ''}`} />
                    </button>
                    {isSkillsOpen && (
                      <div className="absolute top-full left-0 right-0 mt-1 bg-white rounded-lg shadow-lg border border-gray-100 z-50 max-h-48 overflow-y-auto">
                        {WORKER_SKILL_OPTIONS.map((skill) => {
                          const selected = newWorker.skills.includes(skill);
                          return (
                            <button
                              type="button"
                              key={skill}
                              onClick={() => setNewWorker((w) => ({
                                ...w,
                                skills: selected ? w.skills.filter((x) => x !== skill) : [...w.skills, skill]
                              }))}
                              className="w-full px-3 py-2 text-sm text-left text-gray-700 hover:bg-gray-50 flex items-center justify-between border-b border-gray-50 last:border-0"
                            >
                              <span>{skill}</span>
                              {selected && <FiCheck className="w-4 h-4 text-blue-600" />}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                  {newWorker.skills.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 mt-2">
                      {newWorker.skills.map((skill) => (
                        <span key={skill} className="bg-green-50 text-green-700 px-2 py-0.5 rounded text-xs font-bold flex items-center gap-1">
                          {skill}
                          <button
                            type="button"
                            onClick={() => setNewWorker((w) => ({ ...w, skills: w.skills.filter((x) => x !== skill) }))}
                            className="p-0.5 hover:bg-green-100 rounded-full"
                          >
                            <FiX className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {!newWorker.isOfflineMember && <PhoneOtpVerify role="WORKER" value={newWorker} onChange={setNewWorker} />}
                {!newWorker.isOfflineMember && <PinFields value={newWorker} onChange={setNewWorker} />}

                <PhotoAndFeeFields role="WORKER" value={newWorker} onChange={setNewWorker} onError={toast.error} />

                <p className="text-[11px] text-gray-500 bg-blue-50 border border-blue-100 rounded-lg p-2.5">
                  {newWorker.isOfflineMember
                    ? 'The worker is added straight into the chosen leader\'s team. No OTP is needed because they have no app. If the registration fee is not collected now, they stay inactive until the leader pays it.'
                    : 'The worker is approved right away. They log in with their mobile number and an OTP, then set their own MPIN.'}
                </p>

                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => { setIsAddModalOpen(false); setIsSkillsOpen(false); }}
                    className="flex-1 px-4 py-2.5 border border-gray-200 rounded-lg text-sm font-semibold text-gray-600 hover:bg-gray-50 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isAdding || !canAddWorker || !phoneReady}
                    className="flex-1 px-4 py-2.5 rounded-lg text-sm font-bold text-white bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 disabled:text-gray-500 disabled:hover:bg-gray-300 disabled:cursor-not-allowed cursor-pointer"
                  >
                    {isAdding ? 'Adding...' : 'Add Worker'}
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
};

export default AllWorkers;
