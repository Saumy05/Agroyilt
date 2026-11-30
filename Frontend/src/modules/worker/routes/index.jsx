import React, { lazy, Suspense, useEffect, useState, useRef } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';

import PageTransition from '../components/common/PageTransition';
import BottomNav from '../components/layout/BottomNav';
import ErrorBoundary from '../components/common/ErrorBoundary';
import AutoTranslate from '../../../components/AutoTranslate';
import ProtectedRoute from '../../../components/auth/ProtectedRoute';
import PublicRoute from '../../../components/auth/PublicRoute';
import { importOrReload } from '../../../utils/importOrReload';
import WorkerBookingRequestAlertModal from '../components/bookings/WorkerBookingRequestAlertModal';
import workerService from '../../../services/workerService';
import workerRequestService from '../../../services/workerRequestService';
import { stopAlertRing } from '../../../utils/notificationSound';
import { useWorkerLocationSync } from '../../../hooks/useWorkerLocationSync';

// Lazy load wrapper with error handling
const lazyLoad = (importFunc) => {
  return lazy(() => {
    return importOrReload(importFunc).catch((error) => {
      console.error('Failed to load worker page:', error);
      // Return a fallback component wrapped in a Promise
      return Promise.resolve({
        default: () => (
          <div className="flex items-center justify-center min-h-screen bg-white">
            <div className="text-center p-6">
              <h2 className="text-xl font-bold text-gray-800 mb-2">Failed to load page</h2>
              <p className="text-gray-600 mb-4">Please refresh the page or try again later.</p>
              <button
                onClick={() => window.location.reload()}
                className="px-6 py-3 rounded-xl text-white font-semibold transition-all duration-300 hover:opacity-90"
                style={{ backgroundColor: '#3B82F6' }}
              >
                Refresh Page
              </button>
            </div>
          </div>
        ),
      });
    });
  });
};

// Lazy load worker pages for code splitting
const Login = lazyLoad(() => import('../pages/login'));
const Signup = lazyLoad(() => import('../pages/signup'));
const ForgotMpin = lazyLoad(() => import('../pages/ForgotMpin'));
const Dashboard = lazyLoad(() => import('../pages/Dashboard'));
const AssignedJobs = lazyLoad(() => import('../pages/AssignedJobs'));
const JobDetails = lazyLoad(() => import('../pages/JobDetails'));
const Profile = lazyLoad(() => import('../pages/Profile'));
const EditProfile = lazyLoad(() => import('../pages/Profile/EditProfile'));
const Settings = lazyLoad(() => import('../pages/Settings'));
const MpinSetup = lazyLoad(() => import('../pages/MpinSetup'));
const Notifications = lazyLoad(() => import('../pages/Notifications'));
const JobMap = lazyLoad(() => import('../pages/JobMap'));
const JobTimeline = lazyLoad(() => import('../pages/JobTimeline'));
const Wallet = lazyLoad(() => import('../pages/Wallet'));
const WalletHistory = lazyLoad(() => import('../pages/Wallet/WalletHistory'));
const TeamPayouts = lazyLoad(() => import('../pages/TeamPayouts'));
const Team = lazyLoad(() => import('../pages/Team'));
const WorkerBookingRequests = lazyLoad(() => import('../pages/AssignedJobs/WorkerBookingRequests'));
const WorkerGroupRequests = lazyLoad(() => import('../pages/AssignedJobs/WorkerGroupRequests'));
const WorkerReferrals = lazyLoad(() => import('../pages/Referrals'));
const HelpSupport = lazyLoad(() => import('../../user/pages/HelpSupport'));

// Lightweight loading fallback - no logo to avoid iOS rejection
const LoadingFallback = () => (
  <div className="flex items-center justify-center min-h-[50vh]">
    <div className="w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full animate-spin" />
  </div>
);

// Canonical date/time expiry check using Indian Standard Time (IST)
const isBookingDateExpired = (data) => {
  if (!data) return false;
  if (data.isExpired || data.status === 'expired' || data.status === 'cancelled' || data.status === 'completed') {
    return true;
  }
  try {
    const isDaily = Boolean(data.startDate || data.bookingType === 'DAILY' || data.rateUnit === 'daily');
    const now = Date.now();

    if (isDaily) {
      const dateSource = data.endDate || data.startDate;
      if (dateSource) {
        const d = new Date(dateSource);
        if (!isNaN(d.getTime())) {
          const istStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
          const expiryTime = new Date(`${istStr}T23:59:59.999+05:30`).getTime();
          if (now >= expiryTime) return true;
        }
      }
    } else {
      const dateSource = data.scheduledDate || data.date || data.startDate;
      if (dateSource) {
        const d = new Date(dateSource);
        if (!isNaN(d.getTime())) {
          const istStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
          let targetDateStr = istStr;
          let targetHours = 23;
          let targetMinutes = 59;

          if (data.endTime && typeof data.endTime === 'string') {
            const match = data.endTime.trim().match(/^(\d{1,2}):(\d{2})/);
            if (match) {
              targetHours = parseInt(match[1], 10);
              targetMinutes = parseInt(match[2], 10);
              if (data.startTime && typeof data.startTime === 'string') {
                const sMatch = data.startTime.trim().match(/^(\d{1,2}):(\d{2})/);
                if (sMatch) {
                  const sMins = parseInt(sMatch[1], 10) * 60 + parseInt(sMatch[2], 10);
                  const eMins = targetHours * 60 + targetMinutes;
                  if (eMins < sMins) {
                    const nextDay = new Date(`${istStr}T12:00:00+05:30`);
                    nextDay.setDate(nextDay.getDate() + 1);
                    targetDateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(nextDay);
                  }
                }
              }
            }
          }
          const hh = String(targetHours).padStart(2, '0');
          const mm = String(targetMinutes).padStart(2, '0');
          const scheduledExpiryTime = new Date(`${targetDateStr}T${hh}:${mm}:00+05:30`).getTime();
          if (now >= scheduledExpiryTime) return true;
        }
      }
    }
  } catch (e) {}
  return false;
};

// Requests this worker has already dealt with in this session, so the alert never pops up again for them.
//  • 'responded' (accepted / declined): never shown again.
//  • 'dismissed' (closed with X or timed out; nothing was sent to the server): not re-shown by background refreshes
//    for 15 minutes. A fresh push from the server still shows it. It stays in "Booking Requests" either way.
const HANDLED_KEY = 'worker_handled_requests_v1';
const DISMISS_QUIET_MS = 15 * 60 * 1000;
const readHandled = () => {
  try { return JSON.parse(sessionStorage.getItem(HANDLED_KEY) || '{}') || {}; } catch (e) { return {}; }
};
const markHandled = (id, kind) => {
  if (!id) return;
  try {
    const all = readHandled();
    if (kind === 'dismissed' && all[id]?.kind === 'responded') return; // an answer is final
    all[id] = { kind, at: Date.now() };
    sessionStorage.setItem(HANDLED_KEY, JSON.stringify(all));
  } catch (e) { /* storage unavailable: fall back to showing it */ }
};
const wasHandled = (id, { pushed = false } = {}) => {
  const entry = id ? readHandled()[String(id)] : null;
  if (!entry) return false;
  if (entry.kind === 'responded') return true;
  return !pushed && Date.now() - entry.at < DISMISS_QUIET_MS;
};

const WorkerRoutes = () => {
  const location = useLocation();
  const [incomingRequestData, setIncomingRequestData] = useState(null);
  const isFetchingRef = useRef(false);

  // Normalize request data from any source (socket or API) into the shape the modal expects
  const normalizeRequestData = (raw) => {
    if (!raw) return null;
    const isTeam = raw.isTeamInvite === true ||
                   raw.requestType === 'TEAM_MEMBER_INVITATION' ||
                   raw.requestType === 'group_member_request';

    const isExpired = isBookingDateExpired(raw);

    return {
      requestId:       raw.requestId || raw._id || raw.id,
      _id:             raw.requestId || raw._id || raw.id,
      workTitle:       raw.workTitle || raw.job?.title || raw.serviceName || raw.title || '',
      workCategory:    raw.workCategory || raw.job?.category || raw.serviceCategory || '',
      workDescription: raw.workDescription || raw.job?.description || raw.description || '',
      farmerName:      raw.farmer?.name || raw.farmerName || 'Farmer',
      farmerId:        raw.farmer?.id || raw.farmerId,
      farmerPhone:     raw.farmer?.phone || raw.farmerPhone || '',
      farmerImage:     raw.farmer?.profileImage || raw.farmerImage || '',
      farmer:          raw.farmer || (raw.farmerName ? { name: raw.farmerName } : null),
      teamLeader:      raw.teamLeader || (raw.leaderName ? { name: raw.leaderName } : null),
      requiredSkills:  raw.requiredSkills || raw.job?.skills || [],
      requiredWorkers: raw.requiredWorkers || raw.job?.requiredWorkers || 1,
      scheduledDate:   raw.scheduledDate || raw.job?.date,
      startTime:       raw.startTime || raw.job?.startTime,
      endTime:         raw.endTime || raw.job?.endTime,
      location:        raw.location || raw.job?.location || {},
      minRate:         raw.minRate || raw.farmerOfferedRate || 0,
      maxRate:         raw.maxRate || raw.farmerOfferedRate || 0,
      offeredRate:     raw.offeredRate || raw.minRate || raw.farmerOfferedRate || 0,
      farmerOfferedRate: raw.farmerOfferedRate || raw.minRate || 0,
      rateUnit:        raw.rateUnit || raw.job?.rateUnit || 'daily',
      distanceKm:      raw.distanceKm ?? raw.job?.distanceKm ?? null,
      isFarmerBroadcast: raw.isFarmerBroadcast !== undefined ? raw.isFarmerBroadcast : !isTeam,
      isExpired:       isExpired,
      // Team invite & routing mode fields
      bookingMode:     raw.bookingMode || null,
      requestType:     isTeam ? 'TEAM_MEMBER_INVITATION' : (raw.requestType || null),
      isTeamInvite:    isTeam,
      // the leader already put this member on the crew: the alert informs and offers an opt-out
      alreadyOnCrew:   isTeam && (raw.alreadyOnCrew === true || raw.alreadyOnCrew === 'true'),
      bookingType:     raw.bookingType || raw.job?.bookingType || null,
      numberOfDays:    raw.numberOfDays || raw.job?.numberOfDays || null,
      startDate:       raw.startDate || raw.job?.startDate || null,
    };
  };

  // Fetch the latest pending request from the API and show modal
  const fetchAndShowPending = async () => {
    if (isFetchingRef.current) return;
    try {
      isFetchingRef.current = true;
      // Fetch member invites AND pending farmer requests in parallel
      const [memberInvitesRes, farmerRequestsRes] = await Promise.all([
        workerRequestService.getMemberInvites().catch(() => ({ success: false, data: [] })),
        workerService.getPendingFarmerRequests().catch(() => ({ success: false, data: [] }))
      ]);

      // Priority 1: Team Member Invitations (Accept / Decline Card)
      const rawInvites = memberInvitesRes?.data || [];
      const invites = Array.isArray(rawInvites)
        ? rawInvites.filter(i => !isBookingDateExpired(i) && !wasHandled(i.requestId || i._id || i.id))
        : [];
      if (invites.length > 0) {
        const normalized = normalizeRequestData(invites[0]);
        if (normalized?.requestId && !normalized.isExpired) {
          setIncomingRequestData(normalized);
          return;
        }
      }

      // Priority 2: Regular Farmer Requests
      const rawRequests = farmerRequestsRes?.data || [];
      const requests = Array.isArray(rawRequests)
        ? rawRequests.filter(r => !isBookingDateExpired(r) && !wasHandled(r.requestId || r._id || r.id))
        : [];
      if (requests.length > 0) {
        const normalized = normalizeRequestData(requests[0]);
        if (normalized?.requestId && normalized?.workTitle && !normalized.isExpired) {
          setIncomingRequestData(normalized);
        }
      }
    } catch (err) {
      console.warn('[WorkerRoutes] Failed to fetch pending requests:', err);
    } finally {
      isFetchingRef.current = false;
    }
  };

  useEffect(() => {
    const handleIncomingBooking = async (e) => {
      console.log('[WorkerRoutes] Incoming booking request received');
      const raw = e.detail?.data || e.detail;
      if (isBookingDateExpired(raw)) {
        console.log('[WorkerRoutes] Suppressing alert for already expired booking');
        return;
      }
      const normalized = normalizeRequestData(raw);

      // Already answered (or just closed) by this worker: do not ask again
      if (normalized?.requestId && wasHandled(normalized.requestId, { pushed: e.detail?.source === 'push' })) {
        return;
      }

      // If socket payload has enough data, use it directly
      if (normalized?.requestId && normalized?.workTitle && !normalized.isExpired) {
        // A farmer broadcast is only worth interrupting for while it is still waiting for THIS worker's answer
        // (it may have been accepted/declined on another device, filled, or cancelled since the push was sent).
        if (raw?.isFarmerBroadcast === true && !normalized.isTeamInvite) {
          try {
            const res = await workerService.getPendingFarmerRequests();
            const stillWaiting = (res?.data || []).some(r => String(r._id || r.id) === String(normalized.requestId));
            if (res?.success && !stillWaiting) {
              console.log('[WorkerRoutes] Request is no longer waiting for this worker; not showing the alert');
              return;
            }
          } catch (err) { /* cannot verify: show it rather than miss a job */ }
        }
        setIncomingRequestData(normalized);
      } else {
        // Socket payload was incomplete — fall back to API
        console.warn('[WorkerRoutes] Socket payload incomplete, fetching from API...');
        fetchAndShowPending();
      }
    };

    // Also listen for workerJobsUpdated (fires after every socket event in SocketContext)
    // This is the fallback: if the modal isn't already open, check if there are pending requests
    const handleJobsUpdated = () => {
      if (!incomingRequestData) {
        fetchAndShowPending();
      }
    };

    const handleCancellation = (e) => {
      const detail = e.detail || {};
      const cancelledId = detail.requestId || detail.bookingId || detail._id;
      console.log('[WorkerRoutes] Booking cancellation event received');

      setIncomingRequestData(current => {
        if (!current) return null;
        const currentId = current.requestId || current._id || current.id;
        if (!cancelledId || String(currentId) === String(cancelledId)) {
          stopAlertRing();
          return null;
        }
        return current;
      });
    };

    window.addEventListener('workerIncomingBooking', handleIncomingBooking);
    window.addEventListener('workerJobsUpdated', handleJobsUpdated);
    window.addEventListener('workerBookingCancelled', handleCancellation);
    window.addEventListener('workerRequestCancelled', handleCancellation);
    return () => {
      window.removeEventListener('workerIncomingBooking', handleIncomingBooking);
      window.removeEventListener('workerJobsUpdated', handleJobsUpdated);
      window.removeEventListener('workerBookingCancelled', handleCancellation);
      window.removeEventListener('workerRequestCancelled', handleCancellation);
    };
  }, [incomingRequestData]);

  // Check once on cold launch when opening an authenticated worker route (e.g. from a notification click)
  useEffect(() => {
    const isAuthRoute =
      location.pathname === '/worker/login' ||
      location.pathname === '/worker/signup' ||
      location.pathname === '/worker/forgot-mpin';
    if (!isAuthRoute && !incomingRequestData) {
      fetchAndShowPending();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Check if current route should hide bottom nav
  const shouldHideBottomNav =
    location.pathname === '/worker/login' ||
    location.pathname === '/worker/signup' ||
    location.pathname === '/worker/forgot-mpin' ||
    location.pathname.endsWith('/map') ||
    // job details has its own sticky action bar at the bottom
    /^\/worker\/job\/[^/]+\/?$/.test(location.pathname);

  const shouldShowBottomNav = !shouldHideBottomNav;

  // Auto-sync real GPS location for active workers on app launch & resume
  useWorkerLocationSync(!shouldHideBottomNav);

  return (
    <ErrorBoundary>
      {/* Main content area - leaves space for bottom nav when needed */}
      <div className={shouldShowBottomNav ? "pb-24" : ""}>
        <Suspense fallback={<LoadingFallback />}>
          <PageTransition>
            <Routes>
              {/* Public routes */}
              <Route path="/login" element={<PublicRoute userType="worker"><Login /></PublicRoute>} />
              <Route path="/signup" element={<PublicRoute userType="worker"><Signup /></PublicRoute>} />
              <Route path="/forgot-mpin" element={<PublicRoute userType="worker"><ForgotMpin /></PublicRoute>} />

              {/* Protected routes (auth required) */}
              <Route path="/" element={<ProtectedRoute userType="worker"><Navigate to="dashboard" replace /></ProtectedRoute>} />
              <Route path="/dashboard" element={<ProtectedRoute userType="worker"><Dashboard /></ProtectedRoute>} />
              <Route path="/jobs" element={<ProtectedRoute userType="worker"><AssignedJobs /></ProtectedRoute>} />
              <Route path="/job/:id" element={<ProtectedRoute userType="worker"><JobDetails /></ProtectedRoute>} />
              <Route path="/job/:id/map" element={<ProtectedRoute userType="worker"><JobMap /></ProtectedRoute>} />
              <Route path="/job/:id/timeline" element={<ProtectedRoute userType="worker"><JobTimeline /></ProtectedRoute>} />
              <Route path="/profile" element={<ProtectedRoute userType="worker"><Profile /></ProtectedRoute>} />
              <Route path="/profile/edit" element={<ProtectedRoute userType="worker"><EditProfile /></ProtectedRoute>} />
              <Route path="/settings" element={<ProtectedRoute userType="worker"><Settings /></ProtectedRoute>} />
              <Route path="/settings/mpin-setup" element={<ProtectedRoute userType="worker"><MpinSetup /></ProtectedRoute>} />
              <Route path="/notifications" element={<ProtectedRoute userType="worker"><Notifications /></ProtectedRoute>} />
              <Route path="/wallet" element={<ProtectedRoute userType="worker"><Wallet /></ProtectedRoute>} />
              <Route path="/wallet/history" element={<ProtectedRoute userType="worker"><WalletHistory /></ProtectedRoute>} />
              <Route path="/team-payouts" element={<ProtectedRoute userType="worker"><TeamPayouts /></ProtectedRoute>} />
              <Route path="/team" element={<ProtectedRoute userType="worker"><Team /></ProtectedRoute>} />
              <Route path="/referrals" element={<ProtectedRoute userType="worker"><WorkerReferrals /></ProtectedRoute>} />
              <Route path="/booking-requests" element={<ProtectedRoute userType="worker"><WorkerBookingRequests /></ProtectedRoute>} />
              <Route path="/group-requests" element={<ProtectedRoute userType="worker"><WorkerGroupRequests /></ProtectedRoute>} />
              <Route path="/help-support" element={<ProtectedRoute userType="worker"><HelpSupport /></ProtectedRoute>} />
            </Routes>
          </PageTransition>
        </Suspense>
      </div>

      {/* Global Worker Booking Request Alert Modal */}
      <WorkerBookingRequestAlertModal
        isOpen={!!incomingRequestData}
        requestData={incomingRequestData}
        onClose={() => {
          // closing without answering must not make it pop up again on the next refresh
          markHandled(incomingRequestData?.requestId, 'dismissed');
          setIncomingRequestData(null);
        }}
        onRequestResponded={() => {
          markHandled(incomingRequestData?.requestId, 'responded');
          setIncomingRequestData(null);
          window.dispatchEvent(new Event('workerJobsUpdated'));
        }}
      />

      {/* BottomNav is OUTSIDE Suspense so it persists during page loads */}
      {shouldShowBottomNav && <BottomNav />}
    </ErrorBoundary>
  );
};

export default WorkerRoutes;
