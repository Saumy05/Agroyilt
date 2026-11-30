import React, { useEffect, useState } from 'react';
import { FiBell, FiBellOff } from 'react-icons/fi';
import { getNotificationSupportState, enablePushNotifications, isFlutterWebView } from '../../services/pushNotificationService';
import { prewarmAudio } from '../../utils/notificationSound';
import { toastManager } from '../../utils/toastManager';

/**
 * Prompts web/PWA workers and vendors to grant notification permission with a real user tap
 * so background and lock-screen order alerts can be delivered reliably.
 */
const NotificationPermissionBanner = ({ role = 'worker' }) => {
  const [state, setState] = useState(() => getNotificationSupportState());
  const [pushError, setPushError] = useState(null);
  const [enabling, setEnabling] = useState(false);

  useEffect(() => {
    const sync = (e) => {
      setState(getNotificationSupportState());
      if (e?.detail && 'error' in e.detail) {
        setPushError(e.detail.error || null);
      }
    };
    const onVisibility = () => {
      if (!document.hidden) sync();
    };
    window.addEventListener('fcmPermissionState', sync);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('fcmPermissionState', sync);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  if (!state.supported || state.isFlutter || (state.permission === 'granted' && !pushError)) {
    return null;
  }

  const handleEnable = async () => {
    if (enabling) return;
    setEnabling(true);
    try {
      prewarmAudio();
      const result = await enablePushNotifications(role);
      const next = getNotificationSupportState();
      setState(next);
      if (result.granted && (isFlutterWebView() || result.token)) {
        setPushError(null);
        toastManager.success('Order alerts enabled! You will now be notified even when outside the app.');
      } else if (next.permission === 'denied') {
        toastManager.error('Notifications are blocked in your browser settings. Please allow them for this site.');
      } else if (result.granted && !result.token) {
        toastManager.error('Permission granted, but browser push registration failed. Check browser push settings.');
      }
    } finally {
      setEnabling(false);
    }
  };

  if (state.permission === 'granted' && pushError) {
    return (
      <div className="px-4 pt-2.5">
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-3 flex items-center gap-3">
          <div className="w-8 h-8 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
            <FiBellOff size={16} />
          </div>
          <p className="text-[11px] text-amber-900 font-medium leading-snug">
            {pushError === 'push_service_unavailable'
              ? 'Browser push service is unavailable (if using Brave, enable "Use Google Services for Push Messaging" in privacy settings).'
              : `Could not register browser push notifications (${pushError}).`}
          </p>
        </div>
      </div>
    );
  }

  if (state.permission === 'denied') {
    return (
      <div className="px-4 pt-2.5">
        <div className="bg-rose-50 border border-rose-200 rounded-2xl p-3 flex items-center gap-3">
          <div className="w-8 h-8 rounded-xl bg-rose-100 text-rose-600 flex items-center justify-center shrink-0">
            <FiBellOff size={16} />
          </div>
          <p className="text-[11px] text-rose-800 font-medium leading-snug">
            Order alerts are blocked in browser settings. Allow notifications for AgroYilt in site settings to get alerts when outside the app.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="px-4 pt-2.5">
      <div className="bg-amber-50 border border-amber-200 rounded-2xl p-3 flex items-center justify-between gap-3 shadow-xs">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-amber-500 text-white flex items-center justify-center shrink-0">
            <FiBell size={16} />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-bold text-amber-950 truncate">Turn on Order Alerts</p>
            <p className="text-[11px] text-amber-800 leading-snug">
              Get notified for new orders even when outside the app or screen is off.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={handleEnable}
          disabled={enabling}
          className="px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold shrink-0 active:scale-95 transition-all disabled:opacity-60"
        >
          {enabling ? 'Enabling...' : 'Enable'}
        </button>
      </div>
    </div>
  );
};

export default NotificationPermissionBanner;
