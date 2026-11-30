/**
 * Push Notification Service
 * Handles FCM token registration and notification handling
 * 
 * NOTE: FCM Push Notifications are NOT supported on iOS Safari
 * (requires iOS 16.4+ AND app added to Home Screen as PWA).
 * All functions safely return/no-op on iOS to prevent hangs.
 */

import { messaging, getToken, onMessage, isSupported } from '../firebase';
import authStorage, { getCurrentPortalRole } from '../utils/authStorage';
import flutterBridge from '../utils/flutterBridge';

const VAPID_KEY = import.meta.env.VITE_FIREBASE_VAPID_KEY;
const pendingRegistrations = new Map();

function emitPermissionState(permission, userType = null, error = null) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('fcmPermissionState', {
    detail: { permission, userType, error }
  }));
}

/**
 * Check if running on iOS (iPhone, iPad, iPod)
 * FCM Service Workers are not properly supported on iOS Safari.
 * @returns {boolean}
 */
function isIOS() {
  return /iP(hone|od|ad)/i.test(navigator.userAgent);
}

/**
 * Check if running inside Flutter WebView
 * @returns {boolean}
 */
function isFlutterWebView() {
  return flutterBridge.isFlutter;
}

/**
 * Get current notification permission/support status for UI banners.
 */
function getNotificationSupportState() {
  if (typeof window === 'undefined') {
    return { supported: false, permission: 'unsupported', isFlutter: false };
  }
  if (flutterBridge.isFlutter) {
    return { supported: true, permission: 'granted', isFlutter: true };
  }
  if (isIOS() || !('Notification' in window) || !('serviceWorker' in navigator)) {
    return { supported: false, permission: 'unsupported', isFlutter: false };
  }
  return {
    supported: true,
    permission: Notification.permission || 'default',
    isFlutter: false
  };
}

/**
 * Get the current platform type
 * @returns {'web' | 'mobile'}
 */
function getPlatformType() {
  return isFlutterWebView() ? 'mobile' : 'web';
}

/**
 * Register service worker for push notifications
 * Skipped on iOS — FCM service workers hang on iOS Safari.
 * @returns {Promise<ServiceWorkerRegistration>}
 */
async function registerServiceWorker() {
  // Skip on iOS — FCM SW registration hangs or fails on iOS Safari
  if (isIOS()) {
    throw new Error('FCM Service Workers not supported on iOS Safari');
  }

  if (!('serviceWorker' in navigator)) {
    throw new Error('Service Workers are not supported in this browser');
  }

  try {
    const registration = await navigator.serviceWorker.register('/firebase-messaging-sw.js', { scope: '/' });
    if (registration.waiting) {
      registration.waiting.postMessage({ type: 'SKIP_WAITING' });
    }
    registration.update().catch(() => {});

    const readyRegistration = await navigator.serviceWorker.ready;
    return readyRegistration || registration;
  } catch (error) {
    console.error('❌ Service Worker registration failed:', error);
    throw error;
  }
}

/**
 * Request notification permission from user
 * @returns {Promise<boolean>}
 */
async function requestNotificationPermission() {
  if ('Notification' in window) {
    const permission = await Notification.requestPermission();
    emitPermissionState(permission);
    return permission === 'granted';
  }
  return false;
}

async function ensureCleanMessagingIndexedDb() {
  if (typeof indexedDB === 'undefined') return;
  try {
    if (typeof indexedDB.databases === 'function') {
      const dbs = await indexedDB.databases();
      const existing = dbs.find((d) => d.name === 'firebase-messaging-database');
      if (existing && existing.version > 1) {
        console.warn(`[FCM] Stale firebase-messaging-database v${existing.version} detected; resetting...`);
        await new Promise((resolve) => {
          const req = indexedDB.deleteDatabase('firebase-messaging-database');
          req.onsuccess = () => resolve();
          req.onerror = () => resolve();
          req.onblocked = () => resolve();
        });
      }
    }
  } catch {
    // ignore IndexedDB inspection errors
  }
}

function arrayBufferToBase64Url(buffer) {
  if (!buffer) return '';
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function ensureMatchingVapidSubscription(registration, vapidKey) {
  try {
    const existingSub = await registration?.pushManager?.getSubscription();
    if (!existingSub) return;
    const existingKey = arrayBufferToBase64Url(existingSub.options?.applicationServerKey);
    const normalizedVapid = String(vapidKey || '').replace(/=+$/, '');
    if (existingKey && normalizedVapid && existingKey !== normalizedVapid) {
      console.warn('[FCM] Existing PushSubscription uses a different VAPID key; unsubscribing stale subscription...');
      await existingSub.unsubscribe().catch(() => {});
      await new Promise((resolve) => {
        const req = indexedDB.deleteDatabase('firebase-messaging-database');
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      });
    }
  } catch {
    // ignore pushManager inspection errors
  }
}

async function getFCMToken() {
  try {
    // 1. Verify browser support (prevents errors on Safari, Incognito, etc.)
    const supported = await isSupported().catch(() => false);
    if (!supported) {
      console.warn('[FCM] ℹ️ Push notifications are not supported in this browser (e.g. Safari, Incognito, or disabled Google Push).');
      return null;
    }

    if (!messaging) {
      console.warn('❌ [ATTENTION] Firebase messaging not initialized. Check firebase.js for errors.');
      return null;
    }

    if (!VAPID_KEY) {
      console.warn('❌ [ATTENTION] VAPID_KEY is not defined in environment variables.');
      return null;
    }

    // Remove any v2+ IndexedDB left behind by older Firebase SDKs before @firebase/messaging caches dbPromise(v1)
    await ensureCleanMessagingIndexedDb();

    const registration = await registerServiceWorker();
    await ensureMatchingVapidSubscription(registration, VAPID_KEY);

    let token = null;
    try {
      token = await getToken(messaging, {
        vapidKey: VAPID_KEY,
        serviceWorkerRegistration: registration
      });
    } catch (tokenErr) {
      const errStr = (tokenErr.message || tokenErr.code || '').toLowerCase();
      if (tokenErr.name === 'VersionError' || errStr.includes('less than the existing version')) {
        console.warn('[FCM] IndexedDB VersionError detected; deleting stale firebase-messaging-database...');
        await new Promise((resolve) => {
          const req = indexedDB.deleteDatabase('firebase-messaging-database');
          req.onsuccess = () => resolve();
          req.onerror = () => resolve();
          req.onblocked = () => resolve();
        });
      }
      // Auto-heal: If an existing push subscription has a mismatched key, reset it and retry once
      if (errStr.includes('applicationserverkey') || errStr.includes('subscription') || tokenErr.code === 'messaging/token-subscribe-failed') {
        console.warn('[FCM] Stale push subscription detected. Cleaning up and retrying...');
        const existingSub = await registration.pushManager?.getSubscription().catch(() => null);
        if (existingSub) {
          await existingSub.unsubscribe().catch(() => {});
        }
        token = await getToken(messaging, {
          vapidKey: VAPID_KEY,
          serviceWorkerRegistration: registration
        });
      } else {
        throw tokenErr;
      }
    }

    if (token) {
      return token;
    } else {
      console.warn('[FCM] ⚠️ FCM getToken returned empty token');
      return null;
    }
  } catch (error) {
    if (error.name === 'AbortError' || error.message?.includes('push service error')) {
      console.warn('[FCM] ⚠️ Push service unavailable. If using Brave Browser, please enable "Use Google Services for Push Messaging" in brave://settings/privacy.');
      emitPermissionState(Notification?.permission || 'granted', null, 'push_service_unavailable');
    } else {
      console.error('[FCM] ❌ Error in getFCMToken:', error.name, error.message || error.code || error);
      emitPermissionState(Notification?.permission || 'granted', null, error.message || error.code || 'token_error');
    }
    return null;
  }
}

/**
 * Register FCM token with backend.
 * By default (`allowPrompt: false`), only registers if permission is already granted on Web
 * so background useEffect calls do not trigger Chrome's unsolicited-permission suppression.
 * User-initiated clicks should call `enablePushNotifications(userType)`.
 * @param {string} userType - 'user', 'vendor', or 'worker'
 * @param {boolean} forceUpdate - Force token update
 * @param {{ allowPrompt?: boolean }} [options]
 * @returns {Promise<string|null>}
 */
async function registerFCMToken(userType = 'user', forceUpdate = false, { allowPrompt = false } = {}) {
  if (pendingRegistrations.has(userType)) {
    return pendingRegistrations.get(userType);
  }

  const run = (async () => {
    try {
      // Only wait for the Flutter bridge if not already on a browser with Notification API,
      // or if Flutter bridge object is absent on mobile WebView initial mount.
      if (!window.flutter_inappwebview) {
        if (!('Notification' in window) || !allowPrompt) {
          await flutterBridge.waitForFlutter();
        }
      }

      // Check if running in Flutter WebView
      if (isFlutterWebView()) {
        const storageKey = `fcm_token_${userType}_mobile`;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const result = await flutterBridge.callHandler('getFCMToken');
            if (result && result.success && result.token) {
              const savedMobile = localStorage.getItem(storageKey);
              if (savedMobile === result.token && !forceUpdate) {
                return savedMobile;
              }
              return await saveTokenToBackend(result.token, userType, 'mobile');
            }
          } catch {
            // Retry once in case native FCM initializes slightly after WebView mount
          }
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 1500));
          }
        }
        return null;
      }

      if (!('Notification' in window) || !('serviceWorker' in navigator) || isIOS()) {
        emitPermissionState('unsupported', userType);
        return null;
      }

      // Check if already registered and permission granted
      const storageKey = `fcm_token_${userType}_web`;
      const savedToken = localStorage.getItem(storageKey);
      if (savedToken && !forceUpdate && Notification.permission === 'granted') {
        emitPermissionState('granted', userType);
        return savedToken;
      }

      if (Notification.permission === 'denied') {
        emitPermissionState('denied', userType);
        return null;
      }

      if (Notification.permission === 'default' && !allowPrompt) {
        emitPermissionState('default', userType);
        return null;
      }

      // Request permission if allowed and not yet granted
      const hasPermission = Notification.permission === 'granted' || (await requestNotificationPermission());
      emitPermissionState(Notification.permission || (hasPermission ? 'granted' : 'default'), userType);
      if (!hasPermission) return null;

      // Get token
      const token = await getFCMToken();
      if (!token) return null;

      return await saveTokenToBackend(token, userType, 'web');
    } catch (error) {
      console.error('[FCM] ❌ Error registering FCM token:', error);
      return null;
    } finally {
      pendingRegistrations.delete(userType);
    }
  })();

  pendingRegistrations.set(userType, run);
  return run;
}

/**
 * Call directly from a user click/tap handler to trigger Chrome's native permission popup
 * synchronously (preserving transient user activation) and register the FCM token.
 */
async function enablePushNotifications(userType = 'user') {
  // Synchronously invoke Notification.requestPermission() before any await on Web
  let permissionPromise = null;
  if (typeof window !== 'undefined' && !isFlutterWebView() && !isIOS() && 'Notification' in window) {
    if (Notification.permission === 'default') {
      permissionPromise = Notification.requestPermission();
    } else {
      emitPermissionState(Notification.permission, userType);
    }
  }

  if (permissionPromise) {
    const permission = await permissionPromise;
    emitPermissionState(permission, userType);
    if (permission !== 'granted') {
      return { granted: false, permission, token: null };
    }
  } else if (typeof window !== 'undefined' && !isFlutterWebView() && 'Notification' in window && Notification.permission === 'denied') {
    return { granted: false, permission: 'denied', token: null };
  }

  const token = await registerFCMToken(userType, true, { allowPrompt: true });
  const finalPerm = (typeof window !== 'undefined' && 'Notification' in window) ? Notification.permission : 'granted';
  return {
    granted: isFlutterWebView() ? Boolean(token) : finalPerm === 'granted',
    permission: isFlutterWebView() ? 'granted' : finalPerm,
    token
  };
}

if (typeof window !== 'undefined') {
  window.addEventListener('flutterInAppWebViewPlatformReady', () => {
    try {
      const role = getCurrentPortalRole();
      if (role && authStorage.getAccessToken(role)) {
        registerFCMToken(role, true).catch(() => {});
      }
    } catch {
      // ignore storage/role lookup errors
    }
  });
}


/**
 * Helper to save FCM token to the backend
 * @param {string} token 
 * @param {string} userType 
 * @param {'web'|'mobile'} platform 
 */
async function saveTokenToBackend(token, userType, platform) {
  try {
    // Unified common endpoint for all roles
    const endpoint = '/fcm-tokens/save';

    // Get tab-isolated auth token for the target role
    const authToken = authStorage.getAccessToken(userType);
    if (!authToken) {
      console.warn(`[FCM] ℹ️ Skipping FCM token save: No auth token found for role '${userType}'.`);
      return null;
    }

    // Save to backend
    const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:5000/api';

    const payload = {
      token: token,
      platform: platform
    };

    const response = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${authToken}`
      },
      body: JSON.stringify(payload)
    });

    if (response.ok) {
      const storageKey = `fcm_token_${userType}_${platform}`;
      localStorage.setItem(storageKey, token);
      console.log(`[FCM] ✅ Token successfully registered for ${userType} (${platform})`);
      return token;
    } else {
      const errText = await response.text();
      console.warn(`[FCM] ⚠️ Backend rejected FCM token registration (${response.status}):`, errText);
      return null;
    }
  } catch (error) {
    console.error('[FCM] ❌ Error saving token to backend:', error);
    return null;
  }
}

/**
 * Remove FCM token from backend (removes specific token for current device)
 * @param {string} userType - 'user', 'vendor', or 'worker'
 */
async function removeFCMToken(userType = 'user') {
  try {
    // Detect platform automatically
    const platform = getPlatformType();
    const storageKey = `fcm_token_${userType}_${platform}`;
    const tokenToRemove = localStorage.getItem(storageKey);

    if (!tokenToRemove) {
      return;
    }

    // Unified common endpoint for all roles
    const endpoint = '/fcm-tokens/remove';

    const authToken = authStorage.getAccessToken(userType);
    // If we have an auth token in the tab session, remove from backend
    if (authToken) {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:5000/api';

      // Call remove endpoint with specific token
      await fetch(`${baseUrl}${endpoint}`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${authToken}`
        },
        body: JSON.stringify({
          token: tokenToRemove,
          platform: platform
        })
      });
    }

    // Remove local FCM token cache
    localStorage.removeItem(storageKey);
  } catch (error) {
    // Silent fail
  }
}

/**
 * Setup foreground notification handler
 * @param {Function} handler - Custom handler function
 */
function setupForegroundNotificationHandler(handler) {
  if (!messaging) {
    // console.error('Firebase messaging not initialized');
    return;
  }

  onMessage(messaging, (payload) => {
    // Call custom handler (e.g. for toast)
    if (handler) {
      handler(payload);
    }
  });
}

/**
 * Initialize push notifications
 * Call this on app load
 * Safely skipped on iOS to prevent hanging.
 */
async function initializePushNotifications() {
  try {
    // Skip entirely on iOS — FCM is not supported
    if (isIOS()) {
      // console.log('ℹ️ iOS detected — Push Notifications skipped (not supported without PWA install)');
      return;
    }

    if (!('serviceWorker' in navigator)) {
      // console.log('Service workers not supported');
      return;
    }

    if (!('Notification' in window)) {
      // console.log('Notifications not supported');
      return;
    }

    await registerServiceWorker();
    // console.log('✅ Push notifications initialized');
  } catch (error) {
    // console.error('Error initializing push notifications:', error);
  }
}

export {
  initializePushNotifications,
  registerFCMToken,
  enablePushNotifications,
  removeFCMToken,
  setupForegroundNotificationHandler,
  requestNotificationPermission,
  getFCMToken,
  isFlutterWebView,
  getNotificationSupportState
};
