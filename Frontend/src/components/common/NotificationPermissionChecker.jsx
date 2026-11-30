import React, { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { FiBell, FiX } from 'react-icons/fi';
import authStorage from '../../utils/authStorage';
import { enablePushNotifications, getNotificationSupportState } from '../../services/pushNotificationService';
import { prewarmAudio } from '../../utils/notificationSound';
import { toastManager } from '../../utils/toastManager';

const AUTH_EXEMPT_PATHS = [
  '/login',
  '/signup',
  '/forgot-mpin',
  '/register',
  '/app',
  '/admin'
];

function resolveActiveRole(pathname) {
  if (pathname.startsWith('/worker')) return authStorage.isAuthenticated('worker') ? 'worker' : null;
  if (pathname.startsWith('/vendor')) return authStorage.isAuthenticated('vendor') ? 'vendor' : null;
  if (pathname.startsWith('/user')) return authStorage.isAuthenticated('user') ? 'user' : null;
  return null;
}

/**
 * Displays an in-app prompt on authenticated Web/Chrome portals when Notification.permission === 'default'
 * so the user's tap triggers Chrome's native notification permission dialog with an active user gesture.
 */
const NotificationPermissionChecker = () => {
  const location = useLocation();
  const [visible, setVisible] = useState(false);
  const [role, setRole] = useState(null);
  const [enabling, setEnabling] = useState(false);

  useEffect(() => {
    const pathname = location.pathname || '';
    const isExempt = AUTH_EXEMPT_PATHS.some((p) => pathname === p || pathname.includes('/login') || pathname.includes('/signup') || pathname.includes('/forgot-mpin') || pathname.startsWith('/admin') || pathname.startsWith('/app'));
    const activeRole = isExempt ? null : resolveActiveRole(pathname);
    setRole(activeRole);

    if (!activeRole) {
      setVisible(false);
      return undefined;
    }

    const dismissKey = `agroyilt_notif_prompt_dismissed_${activeRole}`;
    const check = () => {
      const support = getNotificationSupportState();
      if (!support.supported || support.isFlutter || support.permission !== 'default') {
        setVisible(false);
        return;
      }
      if (sessionStorage.getItem(dismissKey) === '1') {
        setVisible(false);
        return;
      }
      setVisible(true);
    };

    const timer = setTimeout(check, 800);
    window.addEventListener('fcmPermissionState', check);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('fcmPermissionState', check);
    };
  }, [location.pathname]);

  const handleDismiss = () => {
    if (role) {
      try {
        sessionStorage.setItem(`agroyilt_notif_prompt_dismissed_${role}`, '1');
      } catch {
        // ignore storage errors
      }
    }
    setVisible(false);
  };

  const handleAllow = async () => {
    if (!role || enabling) return;
    setEnabling(true);
    try {
      prewarmAudio();
      // Must be invoked synchronously inside this click handler so Chrome opens the native popup
      const result = await enablePushNotifications(role);
      setVisible(false);
      if (result.granted) {
        toastManager.success('Notifications enabled! You will receive order alerts even outside the app.');
      } else if (result.permission === 'denied') {
        toastManager.error('Notifications blocked in browser settings. Allow notifications in site settings.');
      }
    } finally {
      setEnabling(false);
    }
  };

  if (!visible || !role) return null;

  const isWorkerOrVendor = role === 'worker' || role === 'vendor';

  return (
    <div className="fixed inset-0 z-[99990] flex items-end sm:items-center justify-center p-4 bg-black/50 backdrop-blur-[2px]">
      <div className="bg-white rounded-3xl shadow-2xl border border-emerald-100 max-w-sm w-full p-5 relative">
        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Close notification prompt"
          className="absolute top-3.5 right-3.5 w-8 h-8 rounded-full bg-gray-100 hover:bg-gray-200 flex items-center justify-center text-gray-500"
        >
          <FiX size={16} />
        </button>

        <div className="flex flex-col items-center text-center">
          <div className="w-14 h-14 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-700 flex items-center justify-center mb-3">
            <FiBell size={26} />
          </div>
          <h3 className="text-base font-extrabold text-gray-900">
            {isWorkerOrVendor ? 'Turn On Order Alerts' : 'Turn On Booking Notifications'}
          </h3>
          <p className="text-xs text-gray-600 mt-1.5 leading-relaxed">
            {isWorkerOrVendor
              ? 'Allow notifications so you get alerted immediately for new orders even when Chrome is closed or your phone is locked.'
              : 'Allow notifications to get instant updates when workers or machinery owners accept and arrive.'}
          </p>

          <div className="flex gap-2.5 w-full mt-5">
            <button
              type="button"
              onClick={handleDismiss}
              className="flex-1 py-2.5 rounded-xl border border-gray-200 text-xs font-bold text-gray-600 hover:bg-gray-50"
            >
              Not Now
            </button>
            <button
              type="button"
              onClick={handleAllow}
              disabled={enabling}
              className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-md disabled:opacity-60"
            >
              {enabling ? 'Requesting...' : 'Allow Notifications'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default NotificationPermissionChecker;
