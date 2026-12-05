import React, { useState, useEffect, useLayoutEffect, useMemo, memo } from 'react';
import { getAppLocale } from '../../../../utils/languageUtils';
import { useNavigate } from 'react-router-dom';
import { FiBriefcase, FiArrowRight, FiUser, FiClock, FiMapPin, FiChevronRight, FiAlertTriangle, FiCalendar, FiBarChart2, FiTruck, FiTag, FiStar } from 'react-icons/fi';
import { vendorTheme as themeColors } from '../../../../theme';
import Header from '../../components/layout/Header';
import { toastManager } from '../../../../utils/toastManager';

import StatsCards from './components/StatsCards';
import { useVendorDashboard } from '../../../../context/VendorDashboardContext';
import { useSocket } from '../../../../context/SocketContext';
import api from '../../../../services/api';
import NotificationPermissionBanner from '../../../../components/common/NotificationPermissionBanner';
import { getBookingOrderSummaryParts } from '../../../../utils/bookingDisplay';

const Dashboard = memo(() => {
  const navigate = useNavigate();

  const {
    stats,
    vendorProfile,
    recentJobs,
    setActiveAlertBookings,
    error,
    loadDashboardData
  } = useVendorDashboard();

  // Set background gradient
  useLayoutEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const root = document.getElementById('root');
    const bgStyle = themeColors.backgroundGradient;

    if (html) html.style.background = bgStyle;
    if (body) body.style.background = bgStyle;
    if (root) root.style.background = bgStyle;

    return () => {
      if (html) html.style.background = '';
      if (body) body.style.background = '';
      if (root) root.style.background = '';
    };
  }, []);

  // Memoize quickActions to prevent recreation on every render
  const quickActions = useMemo(() => [
    {
      title: 'Machinery Fleet',
      icon: FiTruck,
      color: '#0284C7',
      bgLight: '#E0F2FE',
      path: '/vendor/equipment',
      subtitle: 'Manage fleet',
    },
    {
      title: 'Equipment Care',
      icon: FiCalendar,
      color: '#10B981',
      bgLight: '#D1FAE5',
      path: '/vendor/maintenance',
      subtitle: stats.machinesInMaintenance > 0 ? `${stats.machinesInMaintenance} in care` : 'Maintenance',
    },
    {
      title: 'My Offers',
      icon: FiTag,
      color: '#EA580C',
      bgLight: '#FFEDD5',
      path: '/vendor/offers',
      subtitle: 'Discounts',
    },
    {
      title: 'Analytics',
      icon: FiBarChart2,
      color: '#7C3AED',
      bgLight: '#EDE9FE',
      path: '/vendor/analytics',
      subtitle: 'Equipment ROI',
    },
  ], [stats.machinesInMaintenance]);

  const getStatusStyle = (status) => {
    const s = String(status).toLowerCase();
    if (s.includes('confirm') || s.includes('accept') || s.includes('done') || s.includes('complete')) {
      return {
        bg: 'bg-emerald-50',
        text: 'text-emerald-700',
        border: 'border-emerald-200',
        dot: 'bg-emerald-500'
      };
    }
    if (s.includes('progress') || s.includes('journey') || s.includes('visit') || s.includes('assign')) {
      return {
        bg: 'bg-amber-50',
        text: 'text-amber-700',
        border: 'border-amber-200',
        dot: 'bg-amber-500'
      };
    }
    if (s.includes('reject') || s.includes('cancel')) {
      return {
        bg: 'bg-rose-50',
        text: 'text-rose-700',
        border: 'border-rose-200',
        dot: 'bg-rose-500'
      };
    }
    return {
      bg: 'bg-blue-50',
      text: 'text-blue-700',
      border: 'border-blue-200',
      dot: 'bg-blue-500'
    };
  };

  const getStatusLabel = (status) => {
    const s = String(status).toLowerCase();
    const labels = {
      'requested': 'New Order',
      'searching': 'Finding Hub',
      'accepted': 'Accepted',
      'confirmed': 'Order Confirmed',
      'assigned': 'Order Confirmed',
      'journey_started': 'Heading to Farm',
      'visited': 'At Farm',
      'in_progress': 'Operating',
      'work_done': 'Work Completed',
      'completed': 'Job Done',
      'worker_paid': 'Payment Settled',
      'settlement_pending': 'Settlement',
      'cancelled': 'Cancelled',
      'rejected': 'Rejected'
    };
    return labels[s] || status;
  };

  const { socket } = useSocket();
  const [isOnline, setIsOnline] = useState(() => localStorage.getItem('vendorOnlineStatus') !== 'false');
  const [isTogglingOnline, setIsTogglingOnline] = useState(false);

  // Real-time socket listener for vendor status updates (e.g. from Admin or other sessions)
  useEffect(() => {
    if (!socket) return;
    const handleStatus = (data) => {
      if (data?.isOnline !== undefined) {
        setIsOnline(Boolean(data.isOnline));
        localStorage.setItem('vendorOnlineStatus', String(Boolean(data.isOnline)));
      }
    };
    socket.on('vendor_status_updated', handleStatus);
    socket.on('vendor_availability_changed', handleStatus);
    return () => {
      socket.off('vendor_status_updated', handleStatus);
      socket.off('vendor_availability_changed', handleStatus);
    };
  }, [socket]);

  const handleToggleOnline = async (e) => {
    e?.stopPropagation();
    if (isTogglingOnline) return;

    const prevStatus = isOnline;
    const nextStatus = !prevStatus;
    setIsOnline(nextStatus);
    setIsTogglingOnline(true);
    localStorage.setItem('vendorOnlineStatus', String(nextStatus));

    try {
      await api.put('/vendors/profile/availability', { isOnline: nextStatus });
      if (nextStatus) {
        toastManager.success('You are Online • Ready to receive new booking alerts');
      } else {
        toastManager.info('You are Offline • New booking alerts paused');
      }
    } catch (err) {
      console.error('Failed to sync vendor availability to backend:', err);
      setIsOnline(prevStatus);
      localStorage.setItem('vendorOnlineStatus', String(prevStatus));
      toastManager.error('Could not update availability. Please try again.');
    } finally {
      setIsTogglingOnline(false);
    }
  };

  // Show error state
  if (error) {
    return (
      <div className="min-h-screen pb-20 flex items-center justify-center" style={{ background: themeColors.backgroundGradient }}>
        <div className="text-center px-6">
          <FiAlertTriangle className="text-amber-400 w-12 h-12 mb-3 mx-auto" />
          <h2 className="text-white text-xl font-semibold mb-2">Failed to Load Dashboard</h2>
          <p className="text-gray-300 mb-6">{error}</p>
          <button
            onClick={() => loadDashboardData(true, true)}
            className="bg-white text-gray-900 px-6 py-3 rounded-lg font-medium hover:bg-gray-100 transition-colors"
          >
            Try Again
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen pb-32" style={{ background: themeColors.backgroundGradient }}>
      <Header title="Dashboard" showBack={false} notificationCount={stats.pendingAlerts} />

      <main className="pt-1">
        {/* Compact Greeting & Availability Bar */}
        <div className="px-4 pt-2 pb-1">
          <div className="bg-white rounded-2xl px-3.5 py-2.5 border border-emerald-100/80 shadow-xs flex items-center justify-between gap-3">
            {/* Profile Tap Target */}
            <button
              type="button"
              onClick={() => navigate('/vendor/profile')}
              className="flex items-center gap-3 min-w-0 flex-1 text-left group cursor-pointer active:opacity-80 transition-opacity"
            >
              <div className="w-11 h-11 rounded-full flex items-center justify-center flex-shrink-0 overflow-hidden relative bg-emerald-50 border-2 border-emerald-200">
                {vendorProfile.photo ? (
                  <img
                    src={vendorProfile.photo}
                    alt={vendorProfile.name}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <FiUser className="w-5 h-5 text-emerald-700" />
                )}
                <span
                  className={`absolute bottom-0 right-0 w-3 h-3 border-2 border-white rounded-full transition-colors ${
                    isOnline ? 'bg-emerald-500' : 'bg-gray-400'
                  }`}
                />
              </div>

              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <h2 className="text-sm font-extrabold text-gray-900 truncate leading-tight">
                    {vendorProfile.name}
                  </h2>
                  <FiChevronRight className="w-3.5 h-3.5 text-gray-400 flex-shrink-0 group-hover:translate-x-0.5 transition-transform" />
                </div>
                <div className="flex items-center gap-1.5 mt-0.5">
                  <p className="text-[11px] text-gray-500 truncate font-medium capitalize">
                    {vendorProfile.businessName}
                  </p>
                  <span className="text-gray-300 text-[10px]">•</span>
                  <span
                    role="button"
                    tabIndex={0}
                    onClick={(e) => {
                      e.stopPropagation();
                      navigate('/vendor/my-ratings');
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.stopPropagation();
                        e.preventDefault();
                        navigate('/vendor/my-ratings');
                      }
                    }}
                    className="inline-flex items-center gap-0.5 text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200/70 px-1.5 py-0.5 rounded-md flex-shrink-0 hover:bg-amber-100/70"
                  >
                    <FiStar className="w-2.5 h-2.5 fill-amber-400 text-amber-500" />
                    {stats.rating > 0 ? stats.rating.toFixed(1) : 'New'}
                  </span>
                </div>
              </div>
            </button>

            {/* Unmistakable Online/Offline Switch */}
            <button
              type="button"
              role="switch"
              aria-checked={isOnline}
              aria-label={isOnline ? 'Availability online, tap to go offline' : 'Availability offline, tap to go online'}
              disabled={isTogglingOnline}
              onClick={handleToggleOnline}
              className={`flex items-center gap-2 pl-2.5 pr-1.5 py-1.5 rounded-full border transition-all cursor-pointer flex-shrink-0 active:scale-95 disabled:opacity-60 ${
                isOnline
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                  : 'bg-gray-100 border-gray-200 text-gray-600'
              }`}
            >
              <div className="text-left leading-none">
                <span className="block text-[11px] font-extrabold">
                  {isOnline ? 'Online' : 'Offline'}
                </span>
                <span className={`block text-[9px] font-medium mt-0.5 ${isOnline ? 'text-emerald-700' : 'text-gray-500'}`}>
                  {isOnline ? 'Active' : 'Paused'}
                </span>
              </div>
              <span
                className={`w-9 h-5 rounded-full p-0.5 transition-colors flex items-center ${
                  isOnline ? 'bg-emerald-600' : 'bg-gray-400'
                }`}
              >
                <span
                  className={`w-4 h-4 rounded-full bg-white shadow-xs transform transition-transform ${
                    isOnline ? 'translate-x-4' : 'translate-x-0'
                  }`}
                />
              </span>
            </button>
          </div>
        </div>

        <NotificationPermissionBanner role="vendor" />

        {/* Incomplete Profile Prompt */}
        {(!vendorProfile.service || vendorProfile.service.length === 0) && (
          <div className="px-4 pt-2">
            <div
              onClick={() => navigate('/vendor/profile')}
              className="bg-amber-50/90 border border-amber-200 p-3 rounded-xl shadow-xs cursor-pointer hover:bg-amber-100/70 transition-colors"
            >
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-amber-100 flex items-center justify-center flex-shrink-0">
                  <FiClock className="h-4 w-4 text-amber-600" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-bold text-amber-800">Inventory Incomplete</p>
                  <p className="text-[11px] text-amber-700 truncate">
                    Add equipment to start receiving rental bookings.
                  </p>
                </div>
                <FiArrowRight className="h-4 w-4 text-amber-600 flex-shrink-0" />
              </div>
            </div>
          </div>
        )}

        {/* Compliance Alerts Section */}
        {stats.complianceAlerts && stats.complianceAlerts.length > 0 && (
          <div className="px-4 pt-2">
            <div
              onClick={() => navigate('/vendor/compliance')}
              className="bg-rose-50/90 border border-rose-200 p-3 rounded-xl shadow-xs cursor-pointer hover:bg-rose-100/70 transition-colors"
            >
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-rose-100 flex items-center justify-center flex-shrink-0">
                  <FiAlertTriangle className="h-4 w-4 text-rose-600" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-bold text-rose-800">Compliance Alert</p>
                  <p className="text-[11px] text-rose-700 truncate">
                    {stats.complianceAlerts[0].message}
                    {stats.complianceAlerts.length > 1 && ` (+${stats.complianceAlerts.length - 1} more)`}
                  </p>
                </div>
                <FiArrowRight className="h-4 w-4 text-rose-600 flex-shrink-0" />
              </div>
            </div>
          </div>
        )}

        {/* Stats & Operations Overview */}
        <StatsCards stats={stats} />

        {/* Recent Bookings - Primary Workflow Above the Fold */}
        <div className="px-4 pt-2 pb-2">
          <div className="flex items-center justify-between mb-2">
            <div>
              <h2 className="text-sm font-bold text-gray-900">Recent Bookings</h2>
              <p className="text-[11px] text-gray-400 font-medium">Latest customer requests</p>
            </div>
            {recentJobs.length > 0 && (
              <button
                type="button"
                onClick={() => navigate('/vendor/jobs')}
                className="px-2.5 py-1 rounded-lg font-bold text-xs transition-all duration-200 active:scale-95 text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200"
              >
                View All
              </button>
            )}
          </div>

          {recentJobs.length > 0 ? (
            <div className="space-y-2">
              {recentJobs.map((job) => {
                const statusStyle = getStatusStyle(job.status);
                const timeText = job.timeSlot?.time && job.timeSlot.time !== 'Time not set' ? job.timeSlot.time : (job.time || 'Scheduled');
                const rawDate = job.scheduledDate || job.timeSlot?.date;
                let dateText = '';
                if (rawDate) {
                  try {
                    const d = new Date(rawDate);
                    dateText = !isNaN(d.getTime()) ? d.toLocaleDateString(getAppLocale(), { day: 'numeric', month: 'short' }) : String(rawDate);
                  } catch {
                    dateText = String(rawDate);
                  }
                }
                const payoutAmount = job.vendorEarnings || job.price;
                const locationText = typeof job.location === 'string' ? job.location : job.location?.address;
                const orderSummaryParts = getBookingOrderSummaryParts(job);

                return (
                  <button
                    key={job.id}
                    type="button"
                    onClick={() => {
                      if (['REQUESTED', 'SEARCHING'].includes(job.status?.toUpperCase())) {
                        setActiveAlertBookings([job]);
                      } else {
                        navigate(`/vendor/booking/${job.id}`);
                      }
                    }}
                    className="w-full text-left bg-white rounded-2xl shadow-xs cursor-pointer active:scale-[0.99] transition-all duration-200 border border-gray-100 p-3 hover:border-emerald-200 hover:shadow-sm"
                  >
                    <div className="flex items-center gap-3">
                      {/* Avatar */}
                      <div className="w-10 h-10 rounded-full bg-emerald-50 border border-emerald-200 flex items-center justify-center flex-shrink-0 text-emerald-800 font-black text-sm">
                        {job.customerName ? job.customerName.charAt(0).toUpperCase() : <FiUser className="w-4 h-4" />}
                      </div>

                      {/* Main Info */}
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-xs font-bold text-gray-900 truncate">
                            {job.customerName || 'Customer'}
                          </p>
                          <div className="flex items-center gap-1.5 flex-shrink-0">
                            {payoutAmount && Number(payoutAmount) > 0 && (
                              <span className="text-xs font-black text-emerald-800">
                                ₹{Number(payoutAmount).toLocaleString()}
                              </span>
                            )}
                            <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-bold ${statusStyle.bg} ${statusStyle.text} ${statusStyle.border}`}>
                              <span className={`w-1.5 h-1.5 rounded-full ${statusStyle.dot}`}></span>
                              <span>{getStatusLabel(job.status)}</span>
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 flex-wrap mt-1">
                          <span className="text-[11px] font-semibold text-emerald-900">
                            {job.serviceName || job.serviceType || 'Equipment'}
                          </span>
                          {orderSummaryParts.map((part, idx) => (
                            <span key={idx} className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-50 text-amber-900 border border-amber-200/70">
                              {part}
                            </span>
                          ))}
                        </div>

                        <div className="flex items-center gap-2 text-[11px] text-gray-500 mt-1">
                          {locationText && (
                            <span className="inline-flex items-center gap-1 min-w-0 truncate max-w-[160px]">
                              <FiMapPin className="w-3 h-3 text-gray-400 flex-shrink-0" />
                              <span className="truncate">{locationText}</span>
                            </span>
                          )}
                          {locationText && <span className="text-gray-300">•</span>}
                          <span className="inline-flex items-center gap-1 flex-shrink-0">
                            <FiClock className="w-3 h-3 text-amber-500 flex-shrink-0" />
                            <span>{timeText}{dateText ? ` · ${dateText}` : ''}</span>
                          </span>
                        </div>
                      </div>

                      <FiChevronRight className="w-4 h-4 text-gray-400 flex-shrink-0" />
                    </div>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="bg-white rounded-2xl px-4 py-3.5 shadow-xs border border-gray-100 flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center flex-shrink-0">
                <FiBriefcase className="w-5 h-5" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-xs text-gray-800 font-bold">No Active Bookings</p>
                <p className="text-[11px] text-gray-400 truncate">
                  {isOnline ? 'New customer requests will appear here' : 'Switch Online to receive requests'}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Quick Tools 2x2 Grid */}
        <div className="px-4 py-1.5 pb-4">
          <div className="flex items-center justify-between mb-2">
            <h2 className="text-[11px] font-bold uppercase tracking-wider text-gray-400">
              Quick Tools
            </h2>
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            {quickActions.map((action) => (
              <button
                key={action.path}
                type="button"
                onClick={() => navigate(action.path)}
                className="w-full text-left bg-white p-3 rounded-xl shadow-xs border border-gray-100 active:scale-[0.98] transition-all cursor-pointer flex items-center gap-2.5 hover:border-emerald-200 hover:shadow-sm"
              >
                <div
                  className="w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0"
                  style={{ backgroundColor: action.bgLight }}
                >
                  <action.icon className="w-4 h-4" style={{ color: action.color }} />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-bold text-gray-800 leading-tight truncate">
                    {action.title}
                  </p>
                  <p className="text-[10px] text-gray-400 font-medium mt-0.5 truncate">
                    {action.subtitle}
                  </p>
                </div>
              </button>
            ))}
          </div>
        </div>
      </main>
    </div>
  );
});

export default Dashboard;
