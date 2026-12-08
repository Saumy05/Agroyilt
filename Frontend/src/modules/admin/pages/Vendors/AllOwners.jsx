import React, { useState, useMemo, useEffect } from 'react';
import { motion } from 'framer-motion';
import { FiCheck, FiX, FiEye, FiSearch, FiFilter, FiDownload, FiLoader, FiPower, FiTrash2, FiPlus, FiUpload, FiUserCheck, FiRefreshCw, FiCamera } from 'react-icons/fi';
import { toastManager } from '../../../../utils/toastManager';
import { downloadFile } from '../../../../utils/downloadFile';
import CardShell from '../UserCategories/components/CardShell';
import Modal from '../UserCategories/components/Modal';
import adminVendorService from '../../../../services/adminVendorService';
import { publicCatalogService } from '../../../../services/catalogService';
import GoogleMapPicker from '../../../vendor/pages/AddressManagement/components/GoogleMapPicker';
import { calculateAge } from '../../../../utils/age';
import { refreshAdminCounts } from '../../utils/adminCounts';
import { FeeStatusBadge, LocationCell, FeeFilter, useRegistrationFees } from '../../components/common/FeeAndLocation';
import PhotoAndFeeFields from '../../components/common/PhotoAndFeeFields';
import { EMPTY_PHOTO_FEE, photoFeePayload, isPhoneOtpReady, isFeeReady, isPinReady } from '../../utils/photoFee';
import PhoneOtpVerify from '../../components/common/PhoneOtpVerify';
import PinFields from '../../components/common/PinFields';
import authStorage from '../../../../utils/authStorage';
import { useSocket } from '../../../../context/SocketContext';
import { compressImage } from '../../../../utils/imageCompression';

const isVendorOnline = (vendor) => {
  if (vendor?.isOnline === true) return true;
  const avail = String(vendor?.availability || '').toUpperCase();
  return avail === 'AVAILABLE' || avail === 'BUSY' || avail === 'ON_JOB';
};

const VendorAvailabilityToggleBadge = ({ vendor, onToggle, loading }) => {
  const isOnline = isVendorOnline(vendor);
  const isActionable = vendor && vendor.approvalStatus !== 'suspended' && vendor.approvalStatus !== 'rejected' && vendor.isActive !== false;

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        if (isActionable && !loading) {
          onToggle(vendor);
        }
      }}
      disabled={!isActionable || loading}
      title={
        !isActionable
          ? 'Cannot toggle: Vendor is not approved or is inactive'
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

const AllOwners = () => {
  const [owners, setOwners] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filterStatus, setFilterStatus] = useState('all'); // 'all', 'pending', 'approved', 'rejected'
  const [feeFilter, setFeeFilter] = useState(''); // '', PAID, UNPAID
  const [availabilityFilter, setAvailabilityFilter] = useState(''); // '', 'ONLINE', 'OFFLINE'
  const [createdByMe, setCreatedByMe] = useState(false);
  const [myRegistrationsCount, setMyRegistrationsCount] = useState(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedOwner, setSelectedOwner] = useState(null);
  const [isViewModalOpen, setIsViewModalOpen] = useState(false);
  const [togglingAvailabilityId, setTogglingAvailabilityId] = useState(null);
  const { socket } = useSocket();
  const [analytics, setAnalytics] = useState({ totalVendors: 0, totalBookings: 0 });

  // Add Owner modal states
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [categories, setCategories] = useState([]);
  const [isAdding, setIsAdding] = useState(false);
  const isSuperAdmin = (authStorage.getUserData('admin') || {}).role === 'super_admin';
  const [formData, setFormData] = useState({
    name: '',
    email: '',
    phone: '',
    businessName: '',
    service: [],
    aadhar: '',
    pan: '',
    aadharDocument: '',
    aadharBackDocument: '',
    panDocument: '',
    otherDocuments: [],
    ...EMPTY_PHOTO_FEE
  });
  const addFees = useRegistrationFees();
  const [documentPreviews, setDocumentPreviews] = useState({
    aadhar: '',
    aadharBack: '',
    pan: ''
  });
  const [uploadingDocs, setUploadingDocs] = useState({
    aadhar: false,
    aadharBack: false,
    pan: false
  });

  // Load owners and categories from backend
  useEffect(() => {
    loadOwners();
    fetchAnalytics();
    loadCategories();
  }, []);

  const loadCategories = async () => {
    try {
      const response = await publicCatalogService.getVendorCategories();
      if (response.success) {
        setCategories(response.categories || []);
      }
    } catch (error) {
      console.error('Error loading categories:', error);
    }
  };

  const fetchAnalytics = async () => {
    try {
      const response = await adminVendorService.getVendorAnalytics();
      if (response.success) {
        setAnalytics({
          totalVendors: response.data.totalVendors || 0,
          totalBookings: response.data.totalBookings || 0
        });
      }
    } catch (error) {
      console.error('Error fetching vendor analytics:', error);
    }
  };

  const loadOwners = async () => {
    try {
      setLoading(true);
      const params = {};
      if (createdByMe) {
        params.createdByMe = 'true';
      }
      if (filterStatus === 'archived') {
        params.status = 'archived';
      }
      const response = await adminVendorService.getAllVendors(params);
      if (response.success) {
        if (response.counts?.myRegistrations !== undefined) {
          setMyRegistrationsCount(response.counts.myRegistrations);
        }
        // Transform backend data to frontend format
        const transformedOwners = response.data.map(owner => ({
          id: owner._id,
          name: owner.name,
          email: owner.email,
          phone: owner.phone,
          profilePhoto: owner.profilePhoto,
          gender: owner.gender,
          dateOfBirth: owner.dateOfBirth,
          businessName: owner.businessName,
          service: owner.service,
          approvalStatus: owner.approvalStatus,
          isOnline: Boolean(owner.isOnline),
          availability: owner.availability,
          lastSeenAt: owner.lastSeenAt,
          aadhar: owner.aadhar?.number,
          pan: owner.pan?.number,
          address: owner.address,       // ← address field add kiya
          districtName: owner.districtName,
          subDistrictName: owner.subDistrictName,
          shopDetails: owner.shopDetails,
          registrationFeeStatus: owner.registrationFeeStatus,
          registrationFeeAmount: owner.registrationFeeAmount,
          cityId: owner.cityId,         // ← cityId add kiya
          createdByAdmin: owner.createdByAdmin,
          documents: {
            aadhar: owner.aadhar?.document,
            aadharBack: owner.aadhar?.backDocument,
            pan: owner.pan?.document,
            other: owner.otherDocuments?.[0]
          },
          createdAt: owner.createdAt,
          isActive: owner.isActive,
          isDeleted: owner.isDeleted,
          deletedAt: owner.deletedAt
        }));
        setOwners(transformedOwners);
      } else {
        toastManager.error(response.message || 'Failed to load owners');
      }
    } catch (error) {
      console.error('Error loading owners:', error);
      toastManager.error('Failed to load owners. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadOwners();
  }, [createdByMe, filterStatus]);

  // Real-time Socket Listener for vendor online status & availability
  useEffect(() => {
    if (!socket) return;

    const handleVendorStatusUpdated = (data) => {
      if (!data?.vendorId) return;
      const nextOnline = Boolean(data.isOnline ?? (data.availability === 'AVAILABLE'));
      setOwners(prev => prev.map(o => (o.id === data.vendorId || o._id === data.vendorId)
        ? { ...o, isOnline: nextOnline, availability: nextOnline ? 'AVAILABLE' : 'OFFLINE' }
        : o
      ));
      if (selectedOwner && (selectedOwner.id === data.vendorId || selectedOwner._id === data.vendorId)) {
        setSelectedOwner(prev => ({ ...prev, isOnline: nextOnline, availability: nextOnline ? 'AVAILABLE' : 'OFFLINE' }));
      }
    };

    socket.on('vendor_status_updated', handleVendorStatusUpdated);
    socket.on('vendor_availability_changed', handleVendorStatusUpdated);

    return () => {
      socket.off('vendor_status_updated', handleVendorStatusUpdated);
      socket.off('vendor_availability_changed', handleVendorStatusUpdated);
    };
  }, [socket, selectedOwner]);

  // Handle admin toggling vendor availability (Online ⇄ Offline)
  const handleToggleAvailability = async (vendor) => {
    if (!vendor || togglingAvailabilityId === vendor.id) return;

    const currentOnline = isVendorOnline(vendor);
    const nextOnline = !currentOnline;

    // Optimistic UI update
    setOwners(prev => prev.map(o => (o.id === vendor.id ? { ...o, isOnline: nextOnline, availability: nextOnline ? 'AVAILABLE' : 'OFFLINE' } : o)));
    if (selectedOwner && selectedOwner.id === vendor.id) {
      setSelectedOwner(prev => ({ ...prev, isOnline: nextOnline, availability: nextOnline ? 'AVAILABLE' : 'OFFLINE' }));
    }

    setTogglingAvailabilityId(vendor.id);
    try {
      const res = await adminVendorService.toggleVendorAvailability(vendor.id, nextOnline);
      if (res && res.success) {
        toastManager.success(`Vendor ${vendor.name} is now ${nextOnline ? 'Online' : 'Offline'}`);
      } else {
        throw new Error(res?.message || 'Failed to update vendor availability');
      }
    } catch (err) {
      // Rollback on error
      setOwners(prev => prev.map(o => (o.id === vendor.id ? { ...o, isOnline: currentOnline, availability: currentOnline ? 'AVAILABLE' : 'OFFLINE' } : o)));
      if (selectedOwner && selectedOwner.id === vendor.id) {
        setSelectedOwner(prev => ({ ...prev, isOnline: currentOnline, availability: currentOnline ? 'AVAILABLE' : 'OFFLINE' }));
      }
      toastManager.error(err?.response?.data?.message || err?.message || 'Failed to update vendor availability');
    } finally {
      setTogglingAvailabilityId(null);
    }
  };

  const filteredOwners = useMemo(() => {
    return owners.filter(owner => {
      const serviceString = Array.isArray(owner.service)
        ? owner.service.join(' ')
        : (owner.service || '');

      const matchesStatus = filterStatus === 'all'
        ? !owner.isDeleted
        : filterStatus === 'archived'
        ? Boolean(owner.isDeleted)
        : (owner.approvalStatus === filterStatus && !owner.isDeleted);

      const matchesSearch =
        (owner.name || '').toLowerCase().includes(searchQuery.trim().toLowerCase()) ||
        (owner.email || '').toLowerCase().includes(searchQuery.trim().toLowerCase()) ||
        (owner.phone || '').includes(searchQuery.trim()) ||
        serviceString.toLowerCase().includes(searchQuery.trim().toLowerCase()) ||
        (owner.businessName && owner.businessName.toLowerCase().includes(searchQuery.trim().toLowerCase()));
      const feeState = owner.registrationFeeStatus !== 'PAID' ? 'UNPAID' : owner.registrationFeeAmount > 0 ? 'PAID' : 'FREE';
      const matchesFee = !feeFilter || feeFilter === feeState;
      const matchesAvailability = !availabilityFilter || (availabilityFilter === 'ONLINE' ? isVendorOnline(owner) : !isVendorOnline(owner));
      return matchesStatus && matchesSearch && matchesFee && matchesAvailability;
    });
  }, [owners, filterStatus, feeFilter, availabilityFilter, searchQuery]);

  const handleApprove = async (ownerId) => {
    try {
      const response = await adminVendorService.approveVendor(ownerId);
      if (response.success) {
        setOwners(prev => prev.map(o =>
          o.id === ownerId ? { ...o, approvalStatus: 'approved' } : o
        ));
        toastManager.success('Vendor approved successfully!');
        refreshAdminCounts();
      } else {
        toastManager.error(response.message || 'Failed to approve owner');
      }
    } catch (error) {
      console.error('Error approving owner:', error);
      toastManager.error('Failed to approve owner. Please try again.');
    }
  };

  const handleReject = async (ownerId) => {
    try {
      const response = await adminVendorService.rejectVendor(ownerId);
      if (response.success) {
        setOwners(prev => prev.map(o =>
          o.id === ownerId ? { ...o, approvalStatus: 'rejected' } : o
        ));
        toastManager.success('Vendor rejected successfully.');
        refreshAdminCounts();
      } else {
        toastManager.error(response.message || 'Failed to reject owner');
      }
    } catch (error) {
      console.error('Error rejecting owner:', error);
      toastManager.error('Failed to reject owner. Please try again.');
    }
  };

  const handleToggleStatus = async (ownerId, currentStatus) => {
    try {
      const newStatus = !currentStatus;
      const response = await adminVendorService.toggleStatus(ownerId, newStatus);
      if (response.success) {
        setOwners(prev => prev.map(o =>
          o.id === ownerId ? { ...o, isActive: newStatus } : o
        ));
        toastManager.success(`Vendor ${newStatus ? 'activated' : 'deactivated'} successfully`);
      } else {
        toastManager.error(response.message || 'Failed to update owner status');
      }
    } catch (error) {
      console.error('Error toggling owner status:', error);
      toastManager.error('Failed to update status');
    }
  };

  const handleDelete = async (ownerId) => {
    if (!window.confirm('Are you sure you want to delete (archive) this vendor? Historical bookings, payouts, and invoices will be safely preserved, and the vendor can be restored anytime from the Archived view.')) {
      return;
    }

    try {
      const response = await adminVendorService.deleteVendor(ownerId);
      if (response.success) {
        toastManager.success(response.message || 'Vendor archived successfully');
        loadOwners();
      } else {
        toastManager.error(response.message || 'Failed to archive vendor');
      }
    } catch (error) {
      console.error('Error deleting owner:', error);
      toastManager.error(error.message || 'Failed to archive vendor');
    }
  };

  const handleRestore = async (ownerId) => {
    if (!window.confirm('Restore this vendor account to active state?')) {
      return;
    }

    try {
      const response = await adminVendorService.restoreVendor(ownerId);
      if (response.success) {
        toastManager.success(response.message || 'Vendor restored successfully');
        loadOwners();
      } else {
        toastManager.error(response.message || 'Failed to restore vendor');
      }
    } catch (error) {
      console.error('Error restoring owner:', error);
      toastManager.error(error.message || 'Failed to restore vendor');
    }
  };

  const handleViewDetails = (owner) => {
    setSelectedOwner(owner);
    setIsViewModalOpen(true);
  };

  const handleDocumentUpload = async (e, type) => {
    const file = e.target.files[0];
    if (!file) return;

    const validTypes = ['image/jpeg', 'image/png', 'image/jpg', 'image/webp', 'image/gif', 'application/pdf'];
    if (!validTypes.includes(file.type)) {
      toastManager.error('Please upload a valid image or PDF');
      return;
    }

    if (file.size > 15 * 1024 * 1024) {
      toastManager.error('File size should be less than 15MB');
      return;
    }

    setUploadingDocs(prev => ({ ...prev, [type]: true }));
    const loadingToast = toastManager.info("Processing file...");

    try {
      // Phone camera photos are several MB; shrink images so the request is not rejected as too large
      let toRead = file;
      if (file.type.startsWith('image/') && file.type !== 'image/gif') {
        try {
          toRead = await compressImage(file, { maxWidth: 1600, maxHeight: 1600, quality: 0.7, outputType: 'image/jpeg' });
        } catch (_) { toRead = file; }
      }
      const reader = new FileReader();
      reader.onloadend = () => {
        const previewUrl = reader.result;
        setFormData(prev => ({
          ...prev,
          [`${type}Document`]: previewUrl
        }));
        setDocumentPreviews(prev => ({
          ...prev,
          [type]: previewUrl
        }));
        setUploadingDocs(prev => ({ ...prev, [type]: false }));
        toastManager.dismiss(loadingToast);
        toastManager.success("Document uploaded successfully!", { duration: 2000 });
      };

      reader.onerror = () => {
        toastManager.error("Failed to read file");
        setUploadingDocs(prev => ({ ...prev, [type]: false }));
      };

      reader.readAsDataURL(toRead);
    } catch (error) {
      toastManager.dismiss(loadingToast);
      toastManager.error("Failed to process file");
      setUploadingDocs(prev => ({ ...prev, [type]: false }));
    }
  };

  const removeDocument = (type) => {
    setFormData(prev => ({
      ...prev,
      [`${type}Document`]: ''
    }));
    setDocumentPreviews(prev => ({
      ...prev,
      [type]: ''
    }));
  };

  const handleAddOwnerSubmit = async (e) => {
    e.preventDefault();

    // Validations
    if (!formData.name.trim()) return toastManager.error('Please enter owner name');
    if (!formData.businessName.trim()) return toastManager.error('Please enter business name');
    if (formData.service.length === 0) {
      return toastManager.error('Please select at least one service category or additional service');
    }
    if (formData.email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(formData.email)) {
      return toastManager.error('Please enter a valid email');
    }
    if (!formData.phone.trim()) return toastManager.error('Please enter phone number');
    if (!/^[6-9]\d{9}$/.test(formData.phone)) return toastManager.error('Please enter a valid 10-digit Indian phone number');
    if (!formData.aadhar.trim()) return toastManager.error('Please enter Aadhar number');
    if (!/^\d{12}$/.test(formData.aadhar)) return toastManager.error('Please enter a valid 12-digit Aadhar number');
    if (formData.pan.trim() && !/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(formData.pan.toUpperCase())) {
      return toastManager.error('Please enter a valid PAN number');
    }

    if (!formData.aadharDocument) return toastManager.error('Please upload Aadhar card front');
    if (!formData.aadharBackDocument) return toastManager.error('Please upload Aadhar card back');
    if (!isPinReady(formData)) return toastManager.error('The PIN must be 4 digits and entered the same twice.');
    if (!isFeeReady(formData, Number(addFees.VENDOR) > 0)) return toastManager.error('The QR payment has not been received yet.');
    if (!isPhoneOtpReady(formData, isSuperAdmin)) return toastManager.error('Verify the phone number with the OTP first');

    try {
      setIsAdding(true);
      const payload = {
        name: formData.name,
        email: formData.email,
        phone: formData.phone,
        businessName: formData.businessName,
        service: formData.service,
        aadhar: formData.aadhar,
        pan: formData.pan.toUpperCase(),
        aadharDocument: formData.aadharDocument,
        aadharBackDocument: formData.aadharBackDocument,
        panDocument: formData.panDocument,
        otherDocuments: formData.otherDocuments,
        ...photoFeePayload(formData, Number(addFees.VENDOR) > 0)
      };
      
      const response = await adminVendorService.addVendor(payload);
      if (response.success) {
        toastManager.success('Vendor registered successfully!');
        setIsAddModalOpen(false);
        // Reset form
        setFormData({
          name: '',
          email: '',
          phone: '',
          businessName: '',
          service: [],
          aadhar: '',
          pan: '',
          aadharDocument: '',
          aadharBackDocument: '',
          panDocument: '',
          otherDocuments: [],
          ...EMPTY_PHOTO_FEE
        });
        setDocumentPreviews({
          aadhar: '',
          aadharBack: '',
          pan: ''
        });
        loadOwners();
      } else {
        toastManager.error(response.message || 'Failed to register vendor');
      }
    } catch (error) {
      console.error('Error adding vendor:', error);
      toastManager.error(error.response?.data?.message || 'Failed to register vendor');
    } finally {
      setIsAdding(false);
    }
  };

  const getStatusBadge = (status) => {
    const styles = {
      pending: 'bg-yellow-100 text-yellow-800 border-yellow-300',
      approved: 'bg-green-100 text-green-800 border-green-300',
      rejected: 'bg-red-100 text-red-800 border-red-300'
    };

    return (
      <span className={`px-3 py-1 rounded-full text-xs font-semibold border ${styles[status] || styles.pending}`}>
        {status.charAt(0).toUpperCase() + status.slice(1)}
      </span>
    );
  };

  const pendingCount = owners.filter(v => v.approvalStatus === 'pending').length;
  const approvedCount = owners.filter(v => v.approvalStatus === 'approved').length;
  const rejectedCount = owners.filter(v => v.approvalStatus === 'rejected').length;
  const onlineDutyCount = owners.filter(v => isVendorOnline(v)).length;
  const offlineDutyCount = owners.filter(v => !isVendorOnline(v)).length;

  return (
    <div className="space-y-4">
      <CardShell
        icon={FiFilter}
        title="Vendor Management"
        subtitle="Manage and verify platform vendors"
      >
        {/* Stats Cards */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          <div className="bg-blue-50 border border-blue-200 rounded-xl p-3">
            <div className="text-[10px] font-bold text-blue-700 uppercase tracking-wider mb-1">Total Vendors</div>
            <div className="text-xl font-bold text-blue-900">{analytics.totalVendors || owners.length}</div>
          </div>
          <div className="bg-purple-50 border border-purple-200 rounded-xl p-3">
            <div className="text-[10px] font-bold text-purple-700 uppercase tracking-wider mb-1">Total Bookings</div>
            <div className="text-xl font-bold text-purple-900">{analytics.totalBookings}</div>
          </div>
          <div className="bg-yellow-50 border border-yellow-200 rounded-xl p-3">
            <div className="text-[10px] font-bold text-yellow-700 uppercase tracking-wider mb-1">Pending</div>
            <div className="text-xl font-bold text-yellow-900">{pendingCount}</div>
          </div>
          <div className="bg-green-50 border border-green-200 rounded-xl p-3">
            <div className="text-[10px] font-bold text-green-700 uppercase tracking-wider mb-1">Approved</div>
            <div className="text-xl font-bold text-green-900">{approvedCount}</div>
          </div>
          <div className="bg-red-50 border border-red-200 rounded-xl p-3">
            <div className="text-[10px] font-bold text-red-700 uppercase tracking-wider mb-1">Rejected</div>
            <div className="text-xl font-bold text-red-900">{rejectedCount}</div>
          </div>
        </div>

        {/* Search and Filter */}
        <div className="flex flex-col gap-4">
          {/* Top row for actions */}
          <div className="flex justify-end w-full">
            <button
              onClick={() => setIsAddModalOpen(true)}
              className="px-4 py-2 bg-[#347989] hover:bg-[#2c6573] text-white rounded-lg text-sm font-bold transition-all flex items-center gap-2 shadow-sm shrink-0"
            >
              <FiPlus className="w-4 h-4" />
              Add Vendor
            </button>
          </div>

          <div className="flex flex-col sm:flex-row gap-3">
            <div className="flex-1 relative">
              <FiSearch className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 w-4 h-4" />
              <input
                type="text"
                placeholder="Search vendors..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-9 pr-3 py-2 bg-gray-50 border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500/20 focus:border-green-500 transition-all text-sm"
              />
            </div>
            <div className="flex gap-1.5 overflow-x-auto pb-1 sm:pb-0 scrollbar-hide">
              {['all', 'pending', 'approved', 'rejected', 'archived'].map((status) => (
                <button
                  key={status}
                  onClick={() => setFilterStatus(status)}
                  className={`px-4 py-2 rounded-lg text-sm font-bold capitalize transition-all whitespace-nowrap ${filterStatus === status
                    ? 'bg-blue-600 text-white shadow-sm'
                    : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                    }`}
                >
                  {status}
                </button>
              ))}

              <FeeFilter value={feeFilter} onChange={setFeeFilter} />

              {/* Duty Availability Filter Buttons */}
              <div className="flex items-center gap-1 bg-gray-100 p-0.5 rounded-lg border border-gray-200/80 shrink-0">
                <button
                  type="button"
                  onClick={() => setAvailabilityFilter('')}
                  className={`px-2.5 py-1.5 rounded-md text-xs font-bold transition-all cursor-pointer ${
                    availabilityFilter === '' ? 'bg-white text-gray-800 shadow-2xs' : 'text-gray-500 hover:text-gray-700'
                  }`}
                >
                  All Duty
                </button>
                <button
                  type="button"
                  onClick={() => setAvailabilityFilter('ONLINE')}
                  className={`px-2.5 py-1.5 rounded-md text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
                    availabilityFilter === 'ONLINE'
                      ? 'bg-emerald-600 text-white shadow-2xs'
                      : 'text-emerald-700 hover:bg-emerald-50'
                  }`}
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
                  Online ({onlineDutyCount})
                </button>
                <button
                  type="button"
                  onClick={() => setAvailabilityFilter('OFFLINE')}
                  className={`px-2.5 py-1.5 rounded-md text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
                    availabilityFilter === 'OFFLINE'
                      ? 'bg-gray-700 text-white shadow-2xs'
                      : 'text-gray-600 hover:bg-gray-200'
                  }`}
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-gray-400"></span>
                  Offline ({offlineDutyCount})
                </button>
              </div>

              <button
                type="button"
                onClick={() => setCreatedByMe(prev => !prev)}
                className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold border transition cursor-pointer whitespace-nowrap ${
                  createdByMe
                    ? 'bg-blue-600 text-white border-blue-600 shadow-sm'
                    : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                }`}
                title="Filter vendors registered by your admin account"
              >
                <FiUserCheck className="w-3.5 h-3.5" />
                Added by Me ({myRegistrationsCount})
              </button>
            </div>
          </div>
        </div>

        {/* Table */}
        <div className="bg-white rounded-xl border border-gray-100 overflow-hidden mt-4">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse min-w-[800px]">
              <thead>
                <tr className="border-b border-gray-100 bg-gray-50/50">
                  <th className="px-4 py-3 text-[10px] font-bold text-gray-500 uppercase tracking-wider">Vendor Details</th>
                  <th className="px-4 py-3 text-[10px] font-bold text-gray-500 uppercase tracking-wider">Business Info</th>
                  <th className="px-4 py-3 text-[10px] font-bold text-gray-500 uppercase tracking-wider">Location</th>
                  <th className="px-4 py-3 text-[10px] font-bold text-gray-500 uppercase tracking-wider">Status</th>
                  <th className="px-4 py-3 text-[10px] font-bold text-gray-500 uppercase tracking-wider">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-50">
                {loading ? (
                  <tr>
                    <td colSpan="5" className="px-4 py-8 text-center text-xs text-gray-500">Loading vendors...</td>
                  </tr>
                ) : filteredOwners.length === 0 ? (
                  <tr>
                    <td colSpan="5" className="px-4 py-8 text-center text-xs text-gray-500">No vendors found</td>
                  </tr>
                ) : (
                  filteredOwners.map((owner) => (
                    <tr key={owner.id} className="hover:bg-gray-50 transition-colors">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2.5">
                          {/* Vendor Avatar with Live Online/Offline Dot */}
                          <div className="relative shrink-0">
                            <div className="w-9 h-9 rounded-full bg-slate-200 overflow-hidden flex items-center justify-center font-bold text-slate-500 text-xs">
                              {owner.profilePhoto ? (
                                <img src={owner.profilePhoto} alt={owner.name} className="w-full h-full object-cover" />
                              ) : (
                                owner.name?.charAt(0)?.toUpperCase()
                              )}
                            </div>
                            <span
                              className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-white ${
                                isVendorOnline(owner)
                                  ? 'bg-emerald-500 shadow-2xs'
                                  : 'bg-slate-300'
                              }`}
                              title={isVendorOnline(owner) ? 'Vendor is Online' : 'Vendor is Offline'}
                            />
                          </div>
                          <div>
                            <p className="font-bold text-gray-900 text-xs">{owner.name}</p>
                            <p className="text-[10px] text-gray-500">{owner.phone}</p>
                            <p className="text-[10px] text-gray-400">{owner.email}</p>
                            {owner.createdByAdmin && (
                              <span className="inline-flex items-center gap-1 text-[10px] text-amber-800 font-semibold bg-amber-50 px-1.5 py-0.5 rounded border border-amber-200/60 mt-0.5" title={`Created by Admin: ${owner.createdByAdmin.name} (${owner.createdByAdmin.email})`}>
                                🛡️ By {owner.createdByAdmin.name}
                              </span>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <div>
                          <p className="font-bold text-gray-800 text-xs">{owner.businessName || 'N/A'}</p>
                          <p className="text-[10px] text-blue-600 font-medium">
                            {Array.isArray(owner.service) ? owner.service.join(', ') : (owner.service || 'No equipment')}
                          </p>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <LocationCell entity={owner} />
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-col gap-1 items-start">
                          {owner.isDeleted ? (
                            <span className="px-2 py-0.5 rounded-full text-[9px] font-bold uppercase tracking-wider bg-rose-50 text-rose-700 border border-rose-200">
                              Archived / Deleted
                            </span>
                          ) : (
                            <>
                              <span className={`px-2 py-0.5 rounded-full text-[9px] font-bold uppercase tracking-wider border ${owner.approvalStatus === 'approved' ? 'bg-green-50 text-green-700 border-green-100' :
                                owner.approvalStatus === 'rejected' ? 'bg-red-50 text-red-700 border-red-100' :
                                  'bg-yellow-50 text-yellow-700 border-yellow-100'
                                }`}>
                                {owner.approvalStatus}
                              </span>
                              <FeeStatusBadge status={owner.registrationFeeStatus} amount={owner.registrationFeeAmount} role="VENDOR" />
                              <VendorAvailabilityToggleBadge
                                vendor={owner}
                                onToggle={handleToggleAvailability}
                                loading={togglingAvailabilityId === owner.id}
                              />
                            </>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-1.5">
                          {/* View Details */}
                          <button
                            onClick={() => handleViewDetails(owner)}
                            className="p-1.5 text-blue-500 hover:bg-blue-50 rounded-lg transition-colors"
                            title="View Details"
                          >
                            <FiEye className="w-3.5 h-3.5" />
                          </button>

                          {owner.isDeleted ? (
                            <button
                              onClick={() => handleRestore(owner.id)}
                              className="flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-300 rounded-lg transition-colors cursor-pointer"
                              title="Restore Vendor"
                            >
                              <FiRefreshCw className="w-3.5 h-3.5" />
                              <span>Restore</span>
                            </button>
                          ) : (
                            <>
                              {/* Toggle Active Status */}
                              <button
                                onClick={() => handleToggleStatus(owner.id, owner.isActive)}
                                className={`p-1.5 rounded-lg transition-colors ${owner.isActive ? 'text-green-600 hover:bg-green-50' : 'text-gray-400 hover:bg-gray-100'}`}
                                title={owner.isActive ? "Disable Login" : "Enable Login"}
                              >
                                <FiPower className={`w-3.5 h-3.5 ${owner.isActive ? 'fill-current' : ''}`} />
                              </button>

                              {/* Approve/Reject (Only for pending) */}
                              {owner.approvalStatus === 'pending' && (
                                <>
                                  <button
                                    onClick={() => handleApprove(owner.id)}
                                    className="p-1.5 text-green-500 hover:bg-green-50 rounded-lg transition-colors"
                                    title="Approve"
                                  >
                                    <FiCheck className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    onClick={() => handleReject(owner.id)}
                                    className="p-1.5 text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                                    title="Reject"
                                  >
                                    <FiX className="w-3.5 h-3.5" />
                                  </button>
                                </>
                              )}

                              {/* Delete Owner */}
                              <button
                                onClick={() => handleDelete(owner.id)}
                                className="p-1.5 text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                                title="Delete Vendor"
                              >
                                <FiTrash2 className="w-3.5 h-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </CardShell >

      {/* View Vendor Details Modal */}
      < Modal
        isOpen={isViewModalOpen}
        onClose={() => {
          setIsViewModalOpen(false);
          setSelectedOwner(null);
        }}
        title="Vendor Details"
        size="lg"
      >
        {selectedOwner && (
          <div className="space-y-6">
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Business Name</label>
                <div className="text-gray-900">{selectedOwner.businessName || 'N/A'}</div>
              </div>
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Vendor Name</label>
                <div className="text-gray-900">{selectedOwner.name}</div>
              </div>
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Email</label>
                <div className="text-gray-900">{selectedOwner.email}</div>
              </div>
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Phone</label>
                <div className="text-gray-900">{selectedOwner.phone}</div>
              </div>
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Gender</label>
                <div className="text-gray-900">
                  {selectedOwner.gender ? selectedOwner.gender.charAt(0).toUpperCase() + selectedOwner.gender.slice(1) : 'Not provided'}
                </div>
              </div>
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Age</label>
                <div className="text-gray-900">
                  {selectedOwner.dateOfBirth
                    ? `${calculateAge(selectedOwner.dateOfBirth)} years (DOB ${new Date(selectedOwner.dateOfBirth).toLocaleDateString('en-IN', { timeZone: 'UTC' })})`
                    : 'Not provided'}
                </div>
              </div>
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Aadhar Number</label>
                <div className="text-gray-900 font-mono">{selectedOwner.aadhar || 'Not provided'}</div>
              </div>
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">PAN Number</label>
                <div className="text-gray-900 font-mono">{selectedOwner.pan || 'Not provided'}</div>
              </div>
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Equipment Category</label>
                <div className="text-gray-900">
                  {Array.isArray(selectedOwner.service) ? selectedOwner.service.join(', ') : (selectedOwner.service || 'N/A')}
                </div>
              </div>
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Status</label>
                <div>{getStatusBadge(selectedOwner.approvalStatus)}</div>
              </div>
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Duty Status</label>
                <div className="mt-1 flex items-center gap-2 flex-wrap">
                  <VendorAvailabilityToggleBadge
                    vendor={selectedOwner}
                    onToggle={handleToggleAvailability}
                    loading={togglingAvailabilityId === selectedOwner.id}
                  />
                  {selectedOwner.lastSeenAt && !isVendorOnline(selectedOwner) && (
                    <span className="text-xs text-gray-400">
                      Last seen: {new Date(selectedOwner.lastSeenAt).toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short' })}
                    </span>
                  )}
                </div>
              </div>
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Registration Fee</label>
                <FeeStatusBadge status={selectedOwner.registrationFeeStatus} amount={selectedOwner.registrationFeeAmount} role="VENDOR" />
              </div>
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Location</label>
                <LocationCell entity={selectedOwner} />
              </div>
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Registered On</label>
                <div className="text-gray-900">
                  {new Date(selectedOwner.createdAt).toLocaleDateString()}
                </div>
              </div>
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Active</label>
                <div className={`text-sm font-semibold ${selectedOwner.isActive ? 'text-green-600' : 'text-red-600'}`}>
                  {selectedOwner.isActive ? 'Active' : 'Inactive'}
                </div>
              </div>
            </div>
 
            <div>
              <label className="block text-sm font-semibold text-gray-700 mb-3">Verification Documents</label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {selectedOwner.documents.aadhar && (
                  <div>
                    <label className="block text-xs text-gray-600 mb-2">Aadhar Front</label>
                    <img
                      src={selectedOwner.documents.aadhar}
                      alt="Aadhar Front"
                      className="w-full h-48 object-cover rounded-lg border-2 border-gray-200"
                    />
                    <button
                      type="button"
                      onClick={() => downloadFile(selectedOwner.documents.aadhar, `${selectedOwner.name}_aadhar_front`)}
                      className="mt-2 inline-flex items-center gap-2 text-sm text-blue-600 hover:text-blue-700 cursor-pointer"
                    >
                      <FiDownload className="w-4 h-4" />
                      Download
                    </button>
                  </div>
                )}
                {selectedOwner.documents.aadharBack && (
                  <div>
                    <label className="block text-xs text-gray-600 mb-2">Aadhar Back</label>
                    <img
                      src={selectedOwner.documents.aadharBack}
                      alt="Aadhar Back"
                      className="w-full h-48 object-cover rounded-lg border-2 border-gray-200"
                    />
                    <button
                      type="button"
                      onClick={() => downloadFile(selectedOwner.documents.aadharBack, `${selectedOwner.name}_aadhar_back`)}
                      className="mt-2 inline-flex items-center gap-2 text-sm text-blue-600 hover:text-blue-700 cursor-pointer"
                    >
                      <FiDownload className="w-4 h-4" />
                      Download
                    </button>
                  </div>
                )}
                {selectedOwner.documents.pan && (
                  <div>
                    <label className="block text-xs text-gray-600 mb-2">PAN Card</label>
                    <img
                      src={selectedOwner.documents.pan}
                      alt="PAN"
                      className="w-full h-48 object-cover rounded-lg border-2 border-gray-200"
                    />
                    <button
                      type="button"
                      onClick={() => downloadFile(selectedOwner.documents.pan, `${selectedOwner.name}_pan_card`)}
                      className="mt-2 inline-flex items-center gap-2 text-sm text-blue-600 hover:text-blue-700 cursor-pointer"
                    >
                      <FiDownload className="w-4 h-4" />
                      Download
                    </button>
                  </div>
                )}
              </div>
            </div>

            {selectedOwner.approvalStatus === 'pending' && (
              <div className="flex gap-3 pt-4 border-t border-gray-200">
                <button
                  onClick={async () => {
                    await handleApprove(selectedOwner.id);
                    setIsViewModalOpen(false);
                    setSelectedOwner(null);
                  }}
                  className="flex-1 px-4 py-3 bg-green-600 text-white rounded-xl font-semibold hover:bg-green-700 transition-colors flex items-center justify-center gap-2"
                >
                  <FiCheck className="w-5 h-5" />
                  Approve Vendor
                </button>
                <button
                  onClick={async () => {
                    await handleReject(selectedOwner.id);
                    setIsViewModalOpen(false);
                    setSelectedOwner(null);
                  }}
                  className="flex-1 px-4 py-3 bg-red-600 text-white rounded-xl font-semibold hover:bg-red-700 transition-colors flex items-center justify-center gap-2"
                >
                  <FiX className="w-5 h-5" />
                  Reject Vendor
                </button>
              </div>
            )}
          </div>
        )}
      </Modal >

      {/* Add Equipment Owner Modal */}
      <Modal
        isOpen={isAddModalOpen}
        onClose={() => {
          setIsAddModalOpen(false);
          setFormData({
            name: '',
            email: '',
            phone: '',
            businessName: '',
            service: [],
            aadhar: '',
            pan: '',
            aadharDocument: '',
            aadharBackDocument: '',
            panDocument: '',
            otherDocuments: []
          });
          setDocumentPreviews({
            aadhar: '',
            aadharBack: '',
            pan: ''
          });
        }}
        title="Add Vendor"
        size="lg"
      >
        <form onSubmit={handleAddOwnerSubmit} className="space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            
            {/* Left Column: Business Details */}
            <div className="space-y-4">
              <h3 className="text-base font-bold text-gray-900 border-b pb-1.5 flex items-center gap-1.5">
                <span className="w-1.5 h-4 bg-[#347989] rounded-full"></span>
                Business Profile
              </h3>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">Vendor Name</label>
                <input
                  type="text"
                  required
                  placeholder="Full Name"
                  value={formData.name}
                  onChange={(e) => setFormData(prev => ({ ...prev, name: e.target.value.replace(/[^A-Za-z\s]/g, '') }))}
                  className="w-full px-3.5 py-2 border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#347989]/20 focus:border-[#347989] outline-none text-xs transition-all"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">Business / Farm Name</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Krishna Agri Services"
                  value={formData.businessName}
                  onChange={(e) => setFormData(prev => ({ ...prev, businessName: e.target.value }))}
                  className="w-full px-3.5 py-2 border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#347989]/20 focus:border-[#347989] outline-none text-xs transition-all"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1.5">Equipment Category (Select All That Apply)</label>
                <div className="flex flex-wrap gap-1.5 max-h-36 overflow-y-auto p-2 border border-gray-200 rounded-xl bg-gray-50/50">
                  {categories.map((cat) => {
                    const isSelected = formData.service.includes(cat.title);
                    return (
                      <button
                        key={cat.id}
                        type="button"
                        onClick={() => {
                          setFormData(prev => {
                            const selected = prev.service.includes(cat.title)
                              ? prev.service.filter(s => s !== cat.title)
                              : [...prev.service, cat.title];
                            return { ...prev, service: selected };
                          });
                        }}
                        className={`px-3 py-1.5 rounded-full text-[10px] font-bold border transition-all ${
                          isSelected
                            ? 'bg-[#347989] text-white border-[#347989] shadow-sm'
                            : 'bg-white text-gray-600 border-gray-200 hover:border-[#347989]'
                        }`}
                      >
                        {cat.title}
                      </button>
                    );
                  })}
                  {categories.length === 0 && (
                    <p className="text-[10px] text-gray-400 italic">No categories available</p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Email Address (Optional)</label>
                  <input
                    type="email"
                    placeholder="email@example.com"
                    value={formData.email}
                    onChange={(e) => setFormData(prev => ({ ...prev, email: e.target.value }))}
                    className="w-full px-3.5 py-2 border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#347989]/20 focus:border-[#347989] outline-none text-xs transition-all"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Phone Number</label>
                  <input
                    type="tel"
                    required
                    placeholder="9876543210"
                    value={formData.phone}
                    onChange={(e) => setFormData(prev => ({ ...prev, phone: e.target.value.replace(/\D/g, '').slice(0, 10) }))}
                    className="w-full px-3.5 py-2 border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#347989]/20 focus:border-[#347989] outline-none text-xs transition-all"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Aadhar Number</label>
                  <input
                    type="text"
                    required
                    placeholder="12-digit Aadhar"
                    value={formData.aadhar}
                    onChange={(e) => setFormData(prev => ({ ...prev, aadhar: e.target.value.replace(/\D/g, '').slice(0, 12) }))}
                    className="w-full px-3.5 py-2 border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#347989]/20 focus:border-[#347989] outline-none text-xs transition-all"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">PAN Number (Optional)</label>
                  <input
                    type="text"
                    placeholder="e.g. ABCDE1234F"
                    value={formData.pan}
                    onChange={(e) => setFormData(prev => ({ ...prev, pan: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) }))}
                    className="w-full px-3.5 py-2 border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#347989]/20 focus:border-[#347989] outline-none text-xs transition-all"
                  />
                </div>
              </div>

            </div>

            {/* Right Column: Identity Documents */}
            <div className="space-y-4">
              <h3 className="text-base font-bold text-gray-900 border-b pb-1.5 flex items-center gap-1.5">
                <span className="w-1.5 h-4 bg-[#347989] rounded-full"></span>
                Identity Documents
              </h3>

              <div className="grid grid-cols-2 gap-4">
                
                {/* Aadhar Front Upload */}
                <div className="space-y-1.5">
                  <p className="text-[10px] font-bold text-gray-500 uppercase tracking-wider">Aadhar Card Front</p>
                  {documentPreviews.aadhar ? (
                    <div className="relative group overflow-hidden rounded-xl border border-gray-200">
                      <img src={documentPreviews.aadhar} className="w-full h-24 object-cover" />
                      <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                        <button type="button" onClick={() => removeDocument('aadhar')} className="bg-red-500 text-white rounded-full p-1.5 hover:bg-red-600 transition-colors shadow-lg">
                          <FiX size={14} />
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-col items-center justify-center w-full h-24 border-2 border-dashed border-gray-200 rounded-xl hover:bg-gray-50 transition-all hover:border-[#347989] bg-white relative">
                      {uploadingDocs.aadhar && (
                        <div className="absolute inset-0 flex items-center justify-center bg-white/80 z-10 rounded-xl">
                          <FiLoader className="animate-spin h-5 w-5 text-[#347989]" />
                        </div>
                      )}
                      <div className="flex w-full h-full divide-x divide-gray-100">
                        <label className="flex flex-1 flex-col items-center cursor-pointer justify-center">
                        <FiUpload className="w-5 h-5 text-gray-400 mb-1" />
                        <span className="text-[9px] text-gray-500 font-bold">Upload Front</span>
                        <input type="file" className="hidden" accept="image/*,application/pdf" onChange={(e) => handleDocumentUpload(e, 'aadhar')} disabled={uploadingDocs.aadhar} />
                        </label>
                        <label className="flex flex-1 flex-col items-center cursor-pointer justify-center">
                        <FiCamera className="w-5 h-5 text-gray-400 mb-1" />
                        <span className="text-[9px] text-gray-500 font-bold">Take photo</span>
                        <input type="file" className="hidden" accept="image/*" capture="environment" onChange={(e) => handleDocumentUpload(e, 'aadhar')} disabled={uploadingDocs.aadhar} />
                        </label>
                      </div>
                    </div>
                  )}
                </div>

                {/* Aadhar Back Upload */}
                <div className="space-y-1.5">
                  <p className="text-[10px] font-bold text-gray-500 uppercase tracking-wider">Aadhar Card Back</p>
                  {documentPreviews.aadharBack ? (
                    <div className="relative group overflow-hidden rounded-xl border border-gray-200">
                      <img src={documentPreviews.aadharBack} className="w-full h-24 object-cover" />
                      <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                        <button type="button" onClick={() => removeDocument('aadharBack')} className="bg-red-500 text-white rounded-full p-1.5 hover:bg-red-600 transition-colors shadow-lg">
                          <FiX size={14} />
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-col items-center justify-center w-full h-24 border-2 border-dashed border-gray-200 rounded-xl hover:bg-gray-50 transition-all hover:border-[#347989] bg-white relative">
                      {uploadingDocs.aadharBack && (
                        <div className="absolute inset-0 flex items-center justify-center bg-white/80 z-10 rounded-xl">
                          <FiLoader className="animate-spin h-5 w-5 text-[#347989]" />
                        </div>
                      )}
                      <div className="flex w-full h-full divide-x divide-gray-100">
                        <label className="flex flex-1 flex-col items-center cursor-pointer justify-center">
                        <FiUpload className="w-5 h-5 text-gray-400 mb-1" />
                        <span className="text-[9px] text-gray-500 font-bold">Upload Back</span>
                        <input type="file" className="hidden" accept="image/*,application/pdf" onChange={(e) => handleDocumentUpload(e, 'aadharBack')} disabled={uploadingDocs.aadharBack} />
                        </label>
                        <label className="flex flex-1 flex-col items-center cursor-pointer justify-center">
                        <FiCamera className="w-5 h-5 text-gray-400 mb-1" />
                        <span className="text-[9px] text-gray-500 font-bold">Take photo</span>
                        <input type="file" className="hidden" accept="image/*" capture="environment" onChange={(e) => handleDocumentUpload(e, 'aadharBack')} disabled={uploadingDocs.aadharBack} />
                        </label>
                      </div>
                    </div>
                  )}
                </div>

                {/* PAN Upload */}
                <div className="space-y-1.5 col-span-2">
                  <p className="text-[10px] font-bold text-gray-500 uppercase tracking-wider">PAN Card Front (Optional)</p>
                  {documentPreviews.pan ? (
                    <div className="relative group overflow-hidden rounded-xl border border-gray-200 max-w-xs mx-auto">
                      <img src={documentPreviews.pan} className="w-full h-24 object-cover" />
                      <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                        <button type="button" onClick={() => removeDocument('pan')} className="bg-red-500 text-white rounded-full p-1.5 hover:bg-red-600 transition-colors shadow-lg">
                          <FiX size={14} />
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-col items-center justify-center w-full h-24 border-2 border-dashed border-gray-200 rounded-xl hover:bg-gray-50 transition-all hover:border-[#347989] bg-white relative max-w-xs mx-auto">
                      {uploadingDocs.pan && (
                        <div className="absolute inset-0 flex items-center justify-center bg-white/80 z-10 rounded-xl">
                          <FiLoader className="animate-spin h-5 w-5 text-[#347989]" />
                        </div>
                      )}
                      <div className="flex w-full h-full divide-x divide-gray-100">
                        <label className="flex flex-1 flex-col items-center cursor-pointer justify-center">
                        <FiUpload className="w-5 h-5 text-gray-400 mb-1" />
                        <span className="text-[9px] text-gray-500 font-bold">Upload PAN</span>
                        <input type="file" className="hidden" accept="image/*,application/pdf" onChange={(e) => handleDocumentUpload(e, 'pan')} disabled={uploadingDocs.pan} />
                        </label>
                        <label className="flex flex-1 flex-col items-center cursor-pointer justify-center">
                        <FiCamera className="w-5 h-5 text-gray-400 mb-1" />
                        <span className="text-[9px] text-gray-500 font-bold">Take photo</span>
                        <input type="file" className="hidden" accept="image/*" capture="environment" onChange={(e) => handleDocumentUpload(e, 'pan')} disabled={uploadingDocs.pan} />
                        </label>
                      </div>
                    </div>
                  )}
                </div>

              </div>

              <PhoneOtpVerify role="VENDOR" value={formData} onChange={setFormData} />
              <PinFields value={formData} onChange={setFormData} />

              <PhotoAndFeeFields role="VENDOR" value={formData} onChange={setFormData} onError={toastManager.error} />

              <div className="p-3 bg-teal-50 border border-teal-100 rounded-xl mt-4">
                <p className="text-[10px] text-teal-700 leading-relaxed italic">
                  Note: Vendors registered directly by the admin are automatically verified and marked active, allowing immediate catalog listing and login.
                </p>
              </div>

            </div>

          </div>

          <div className="flex justify-end gap-3 pt-4 border-t border-gray-200">
            <button
              type="button"
              onClick={() => {
                setIsAddModalOpen(false);
                setFormData({
                  name: '',
                  email: '',
                  phone: '',
                  businessName: '',
                  service: [],
                  aadhar: '',
                  pan: '',
                  aadharDocument: '',
                  aadharBackDocument: '',
                  panDocument: '',
                  otherDocuments: [],
                  ...EMPTY_PHOTO_FEE
                });
                setDocumentPreviews({
                  aadhar: '',
                  aadharBack: '',
                  pan: ''
                });
              }}
              className="px-4 py-2 border border-gray-300 rounded-xl text-xs font-semibold text-gray-700 hover:bg-gray-50 transition-all"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isAdding || uploadingDocs.aadhar || uploadingDocs.aadharBack || uploadingDocs.pan || !isPinReady(formData) || !isPhoneOtpReady(formData, isSuperAdmin) || !isFeeReady(formData, Number(addFees.VENDOR) > 0)}
              className="px-5 py-2 bg-[#347989] text-white rounded-xl text-xs font-bold hover:bg-[#28606c] disabled:opacity-50 transition-all flex items-center gap-1.5 shadow-sm shadow-[#347989]/10"
            >
              {isAdding ? (
                <>
                  <FiLoader className="animate-spin h-3.5 w-3.5" />
                  Creating...
                </>
              ) : (
                'Register Vendor'
              )}
            </button>
          </div>
        </form>
      </Modal>
    </div >
  );
};

export default AllOwners;
