import React, { useEffect } from 'react'; // Updated index to .jsx
import { initReferralBridge } from './utils/referralBridge';
import { BrowserRouter } from 'react-router-dom';
import toast, { Toaster, useToasterStore } from 'react-hot-toast';
import AppRoutes from './routes';
import AutoTranslate from './components/AutoTranslate';
import { SocketProvider } from './context/SocketContext';
import { CartProvider } from './context/CartContext';
import { GeoProvider } from './context/GeoContext';
import { BrandProvider } from './context/BrandContext';
import NoInternetScreen from './components/common/NoInternetScreen';
import GlobalConfirmHost from './components/common/GlobalConfirmHost';
import NotificationPermissionChecker from './components/common/NotificationPermissionChecker';
import { translateText } from './services/translationService';
import { initializePushNotifications, setupForegroundNotificationHandler } from './services/pushNotificationService';
import { playAlertRing, stopAlertRing, isSoundEnabled, dispatchVendorBookingAlert } from './utils/notificationSound';

const URGENT_ALERT_TYPES = new Set([
  'worker_booking_request',
  'group_booking_request',
  'team_member_invitation',
  'group_member_request',
  'new_booking',
  'new_booking_request',
  'job_assigned',
  'new_job',
  'job_request'
]);

const CANCELLATION_ALERT_TYPES = new Set([
  'worker_booking_cancelled',
  'worker_request_cancelled',
  'booking_cancelled',
  'job_cancelled',
  'vendor_booking_cancelled'
]);
// Global common imports removed here as they are now handled in AppRoutes.jsx for conditional rendering

/**
 * Global Toast Limiter:
 * Strictly enforces that only ONE toast notification is visible at any given time.
 * If a new toast is created, all older active toasts are immediately dismissed.
 */
function ToastLimiter() {
  const { toasts } = useToasterStore();

  useEffect(() => {
    const visibleToasts = toasts.filter((t) => t.visible);
    if (visibleToasts.length > 1) {
      // visibleToasts[0] is the newest toast.
      // Dismiss the immediate previous one smoothly, remove any older burst toasts immediately.
      visibleToasts.slice(1).forEach((t, index) => {
        if (index === 0) {
          toast.dismiss(t.id);
        } else {
          toast.remove(t.id);
        }
      });
    }
  }, [toasts]);

  return null;
}

function App() {
  // Referral code handed over by the mobile app (install referrer / opened link), kept until signup
  useEffect(() => { initReferralBridge(); }, []);

  // Initialize push notifications on app load
  // NOTE: initializePushNotifications() safely returns early on iOS
  useEffect(() => {
    initializePushNotifications();

    // Only setup foreground handler if messaging is available (not iOS)
    // On iOS, messaging is null because FCM is not supported
    try {
      setupForegroundNotificationHandler((payload) => {
        console.log(' [App.jsx] Foreground notification received in callback:', payload);
        const type = String(payload?.data?.type || payload?.data?.notificationType || '').toLowerCase();
        const currentPath = window.location.pathname;

        // Always stop urgent alert ring & dismiss open booking modals on cancellation, even when silent: true
        if (CANCELLATION_ALERT_TYPES.has(type)) {
          stopAlertRing();
          const cancelId = payload?.data?.requestId || payload?.data?.bookingId || payload?.data?.relatedId || '';
          if (currentPath.startsWith('/worker')) {
            const detail = { ...(payload.data || {}), requestId: cancelId };
            window.dispatchEvent(new CustomEvent('workerBookingCancelled', { detail }));
            window.dispatchEvent(new CustomEvent('workerRequestCancelled', { detail }));
          } else if (currentPath.startsWith('/vendor') && cancelId) {
            window.dispatchEvent(new CustomEvent('removeVendorBooking', { detail: { id: String(cancelId) } }));
            window.dispatchEvent(new CustomEvent('vendorBookingCancelled', { detail: { ...(payload.data || {}), bookingId: String(cancelId) } }));
          }
        }

        if (payload?.data?.silent === 'true') {
          return;
        }
        const title = payload.notification?.title || payload.data?.title || 'New Notification';
        const body = payload.notification?.body || payload.data?.body || '';
        const isUrgent = URGENT_ALERT_TYPES.has(type) || (payload.data?.isUrgentBooking === 'true' && type !== 'booking_requested');

        // Role & Route Filtering:
        // When on /admin portal, suppress personal worker/vendor/user account notifications (e.g. "Worker Account Approved, You can now login")
        if (currentPath.startsWith('/admin')) {
          const isWorkerPersonalMessage = payload.data?.workerId || type.startsWith('worker_') || title.includes('[Pro]') || title.toLowerCase().includes('worker account');
          const isVendorPersonalMessage = payload.data?.vendorId || type.startsWith('vendor_') || title.toLowerCase().includes('vendor account');
          const isFarmerPersonalMessage = payload.data?.userId || type.startsWith('farmer_') || title.toLowerCase().includes('farmer account');

          // Exceptions: Admin alerts that the admin actually needs to see
          const isAdminAlert = type.includes('_request') || type.includes('admin_') || type.includes('withdrawal') || type.includes('dispute') || payload.data?.adminId;

          if ((isWorkerPersonalMessage || isVendorPersonalMessage || isFarmerPersonalMessage) && !isAdminAlert) {
            console.log(' [App.jsx] Suppressed recipient personal notification on Admin portal:', title);
            return;
          }
        }

        if (!CANCELLATION_ALERT_TYPES.has(type) && isUrgent && (currentPath.startsWith('/worker') || currentPath.startsWith('/vendor'))) {
          const isVendorUrgent = (type === 'new_booking' || type === 'new_booking_request');
          const isWorkerTab = currentPath.startsWith('/worker');
          const isVendorTab = currentPath.startsWith('/vendor');
          const targetId = payload.data?.requestId || payload.data?.bookingId || '';

          if (isVendorTab && isVendorUrgent) {
            dispatchVendorBookingAlert({ ...(payload.data || {}), bookingId: targetId }, 'push');
          } else if (isWorkerTab && !isVendorUrgent) {
            if (isSoundEnabled('worker')) playAlertRing(true);
            window.dispatchEvent(new CustomEvent('workerIncomingBooking', {
              detail: { source: 'push', data: payload.data, relatedId: targetId }
            }));
          }
        }

        console.log(` [App.jsx] Displaying in-app toast for: "${title}"`);
        toast((t) => (
          <div className="flex flex-col text-left">
            <span className="font-bold text-gray-900 text-sm leading-snug">{title}</span>
            {body && <span className="text-xs text-gray-600 mt-1 leading-relaxed">{body}</span>}
          </div>
        ), {
          icon: '🔔',
          duration: 5000,
          style: {
            background: '#ffffff',
            color: '#111827',
            border: '1px solid #e5e7eb',
            borderRadius: '16px',
            boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.1), 0 8px 10px -6px rgba(0, 0, 0, 0.05)',
            padding: '14px 18px',
          }
        });

        // Show native browser notification in foreground if permission is granted
        if ('Notification' in window && Notification.permission === 'granted') {
          console.log(' [App.jsx] Displaying native browser notification...');
          const targetLang = localStorage.getItem('userLanguageCode') || localStorage.getItem('systemDefaultLanguageCode') || 'en';
          const showNative = (tTitle, tBody) => {
            try {
              new Notification(tTitle, {
                body: tBody,
                icon: payload.notification?.icon || payload.data?.icon || '/AgroyiltLogo.png'
              });
            } catch (e) {
              // Android mobile browsers disallow `new Notification()` in window context and require `navigator.serviceWorker.ready.showNotification`
              if ('serviceWorker' in navigator) {
                navigator.serviceWorker.ready.then((reg) => {
                  reg.showNotification(tTitle, {
                    body: tBody,
                    icon: payload.notification?.icon || payload.data?.icon || '/AgroyiltLogo.png',
                    badge: '/AgroyiltLogo.png',
                    tag: payload.data?.bookingId || payload.data?.requestId || undefined,
                    requireInteraction: isUrgent,
                    renotify: isUrgent,
                    vibrate: isUrgent ? [800, 300, 800, 300, 800] : [200, 100, 200],
                    data: payload.data
                  });
                }).catch((swErr) => console.error('Error showing SW notification in foreground:', swErr));
              } else {
                console.error('Error showing native notification in foreground:', e);
              }
            }
          };
          if (targetLang && targetLang !== 'en' && !currentPath.startsWith('/admin')) {
            Promise.all([
              translateText(title, targetLang),
              body ? translateText(body, targetLang) : Promise.resolve('')
            ]).then(([tTitle, tBody]) => showNative(tTitle || title, tBody || body)).catch(() => showNative(title, body));
          } else {
            showNative(title, body);
          }
        } else {
          console.log('Native browser notifications skipped. Permission status:', 'Notification' in window ? Notification.permission : 'Not supported');
        }

        // Dispatch update events for listening components to refresh UI
        window.dispatchEvent(new Event('vendorJobsUpdated'));
        window.dispatchEvent(new Event('vendorStatsUpdated'));
        window.dispatchEvent(new Event('workerJobsUpdated'));
        window.dispatchEvent(new Event('userBookingsUpdated'));
        window.dispatchEvent(new Event('appNotificationReceived'));

      });
    } catch (error) {
      console.log(error);
    }
  }, []);

  return (
    <BrowserRouter>
      <BrandProvider>
        <SocketProvider>
          <GeoProvider>
            <CartProvider>
              <div className="App">
                <AutoTranslate />
                <ToastLimiter />
                <NoInternetScreen />
                <GlobalConfirmHost />
                <NotificationPermissionChecker />
                <AppRoutes />
                {/* Global components moved to routes/index.jsx */}
                <Toaster
                  position="top-center"
                  reverseOrder={false}
                  containerStyle={{
                    zIndex: 999999
                  }}
                  toastOptions={{
                    duration: 2500,
                    style: {
                      background: '#ffffff',
                      color: '#111827',
                      borderRadius: '16px',
                      padding: '14px 20px',
                      boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.1), 0 8px 10px -6px rgba(0, 0, 0, 0.05)',
                      border: '1px solid #e5e7eb',
                      fontWeight: '500'
                    },
                    success: {
                      duration: 1500,
                      style: {
                        background: '#ffffff',
                        color: '#065f46',
                        border: '1px solid #a7f3d0'
                      },
                    },
                    error: {
                      duration: 3000,
                      style: {
                        background: '#ffffff',
                        color: '#991b1b',
                        border: '1px solid #fecaca'
                      },
                    },
                  }}
                />
              </div>
            </CartProvider>
          </GeoProvider>
        </SocketProvider>
      </BrandProvider>
    </BrowserRouter>
  );
}

export default App;
