/**
 * Firebase Messaging Service Worker
 * Handles background push notifications with sound alerts
 * Like Ola/Uber/Rapido - works even when app is closed
 */

// Import Firebase scripts (match frontend firebase@12.7.0 SDK)
importScripts('https://www.gstatic.com/firebasejs/12.7.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/12.7.0/firebase-messaging-compat.js');

const firebaseConfig = {
  apiKey: "AIzaSyAyp1WH-pdFkg5MD-5-ysyi3qUHq3ir4hM",
  authDomain: "yatika-farm-service.firebaseapp.com",
  databaseURL: "https://yatika-farm-service-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "yatika-farm-service",
  storageBucket: "yatika-farm-service.firebasestorage.app",
  messagingSenderId: "882047767510",
  appId: "1:882047767510:web:580aa4ccce5108139e4a77",
  measurementId: "G-CEQVJNZ58F"
};

// Initialize Firebase
firebase.initializeApp(firebaseConfig);

// Get messaging instance
const messaging = firebase.messaging();

// Broadcast booking alert or cancellation to all active tabs/windows
function broadcastToOpenClients(eventType, data, notificationType) {
  const payload = {
    type: eventType,
    notificationType: notificationType,
    data: data,
    requestId: data.requestId || data.bookingId,
    bookingId: data.bookingId || data.requestId,
    workTitle: data.workTitle,
    farmerName: data.farmerName,
    link: data.link,
    timestamp: Date.now()
  };

  if (self.clients && self.clients.matchAll) {
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      clients.forEach((client) => {
        try {
          client.postMessage(payload);
        } catch (e) {}
      });
    }).catch(() => {});
  }

  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel('agroyilt_booking_alert_channel');
      bc.postMessage(payload);
      setTimeout(() => { try { bc.close(); } catch (_) {} }, 1000);
    }
  } catch (e) {}
}

function broadcastIncomingAlert(data, notificationType) {
  broadcastToOpenClients('AGROYILT_INCOMING_ALERT', data, notificationType);
}

// Notification sounds based on type
const NOTIFICATION_SOUNDS = {
  new_booking: '/booking-alert.mp3',
  new_booking_request: '/booking-alert.mp3',
  worker_booking_request: '/booking-alert.mp3',
  group_booking_request: '/booking-alert.mp3',
  team_member_invitation: '/booking-alert.mp3',
  new_job: '/booking-alert.mp3',
  job_request: '/booking-alert.mp3',
  booking_accepted: '/success.mp3',
  worker_assigned: '/notification.mp3',
  job_assigned: '/booking-alert.mp3',
  booking_completed: '/success.mp3',
  default: '/notification.mp3'
};

// Handle background messages
messaging.onBackgroundMessage((payload) => {
  console.log('[SW] 🔔 Background message received:', payload);

  const data = payload.data || {};
  const notification = payload.notification || {};
  const notificationType = (data.type || data.notificationType || 'default').toLowerCase();

  const isCancellationAlert = [
    'worker_booking_cancelled',
    'worker_request_cancelled',
    'booking_cancelled',
    'job_cancelled',
    'vendor_booking_cancelled'
  ].includes(notificationType);

  if (isCancellationAlert) {
    broadcastToOpenClients('AGROYILT_BOOKING_CANCELLED', data, notificationType);
    const notifTag = data.tag || data.bookingId || data.requestId;
    if (notifTag && self.registration && self.registration.getNotifications) {
      self.registration.getNotifications({ tag: String(notifTag) })
        .then((list) => list.forEach((n) => n.close()))
        .catch(() => {});
    }
  }

  // Respect explicit silent data-only pushes (e.g. held-payment state or background ring stop)
  if (data.silent === 'true') {
    return;
  }

  // Determine notification style based on type
  // Prioritize data properties for data-only notifications
  let notificationTitle = data.title || notification.title;
  let notificationBody = data.body || notification.body;

  // If absolutely no content, do not show notification (prevent empty bubbles)
  if (!notificationTitle && !notificationBody) {
    console.log('[SW] 🚫 Skipping empty notification');
    return;
  }

  // The server sends these in the recipient's language
  let serverLabels = {};
  try {
    serverLabels = JSON.parse(data.uiLabels || '{}');
  } catch (e) {
    console.warn('[SW] Unreadable notification labels', e);
  }
  const swL = {
    appNotif: 'App Notification',
    newUpdate: 'You have a new update.',
    viewStatus: '👁️ View Status',
    accept: '📞 ACCEPT & VIEW',
    decline: '✕ DECLINE',
    ...serverLabels
  };

  // Default fallbacks if one is missing
  notificationTitle = notificationTitle || swL.appNotif;
  notificationBody = notificationBody || swL.newUpdate;

  let icon = data.icon || notification.icon || '/AgroyiltLogo.png';
  let badge = '/AgroyiltLogo.png';
  let tag = data.bookingId || data.requestId || `notification-${Date.now()}`;
  let requireInteraction = false;
  let vibrate = [200, 100, 200];
  let actions = [];

  const isUrgentBookingAlert = [
    'worker_booking_request',
    'group_booking_request',
    'team_member_invitation',
    'group_member_request',
    'new_booking',
    'new_booking_request',
    'job_assigned',
    'new_job',
    'job_request'
  ].includes(notificationType) || (data.isUrgentBooking === 'true' && !notificationType.startsWith('booking_requested'));

  // Broadcast to any background open tab to start ringing immediately (cancellation already handled above)
  if (!isCancellationAlert && isUrgentBookingAlert) {
    broadcastIncomingAlert(data, notificationType);
  }

  // Enhanced styling for different notification types
  switch (notificationType) {
    case 'booking_requested':
      notificationTitle = notificationTitle || swL.appNotif;
      notificationBody = notificationBody || swL.newUpdate;
      vibrate = [200, 100];
      actions = [
        { action: 'view', title: swL.viewStatus }
      ];
      break;

    case 'worker_booking_request':
    case 'group_booking_request':
    case 'team_member_invitation':
    case 'group_member_request':
    case 'new_job':
    case 'job_request':
      // High priority worker booking request alert - ring & loud vibration like Ola/Uber/Rapido
      notificationTitle = data.title || notification.title || swL.appNotif;
      notificationBody = data.body || notification.body || swL.newUpdate;
      requireInteraction = true; // Keep visible on screen
      vibrate = [1000, 400, 1000, 400, 1000, 400, 1000, 400, 1000]; // Urgent phone ring vibration pattern
      actions = [
        { action: 'accept', title: swL.accept },
        { action: 'reject', title: swL.decline }
      ];
      break;

    case 'new_booking':
    case 'new_booking_request':
      // High priority vendor booking alert
      notificationTitle = data.title || notification.title || '🔔 New Booking Request!';
      notificationBody = data.body || notification.body || 'You have a new service request.';
      requireInteraction = true; // Keep notification visible until user interacts
      vibrate = [1000, 400, 1000, 400, 1000, 400, 1000, 400, 1000];
      actions = [
        { action: 'accept', title: '✓ Accept', icon: '/accept_icon_1767937404754.png' },
        { action: 'reject', title: '✗ Decline', icon: '/reject_icon_1767937423083.png' }
      ];
      break;

    case 'job_assigned':
      // Worker job assignment - urgent
      notificationTitle = data.title || notification.title || '🔔 New Job Assigned!';
      notificationBody = data.body || notification.body || 'You have been assigned a new job.';
      requireInteraction = true;
      vibrate = [1000, 400, 1000, 400, 1000, 400, 1000, 400, 1000];
      actions = [
        { action: 'accept', title: '✓ Accept Job', icon: '/accept_icon_1767937404754.png' },
        { action: 'view', title: '👁️ View Details' }
      ];
      break;

    case 'booking_accepted':
      notificationTitle = data.title || notification.title || '✅ Booking Confirmed!';
      notificationBody = data.body || notification.body || 'Your booking has been accepted.';
      vibrate = [200, 100, 200];
      actions = [
        { action: 'view', title: '👁️ View Booking' }
      ];
      break;

    case 'worker_assigned':
      notificationTitle = data.title || notification.title || '👷 Worker Assigned';
      notificationBody = data.body || notification.body || 'A professional has been assigned to your booking.';
      vibrate = [200, 100, 200];
      actions = [
        { action: 'track', title: '📍 Track Worker' }
      ];
      break;

    case 'journey_started':
    case 'worker_started':
      notificationTitle = data.title || notification.title || '📍 Professional is on the way!';
      notificationBody = data.body || notification.body || 'Your service provider has started their journey.';
      requireInteraction = true;
      vibrate = [500, 200, 500];
      actions = [
        { action: 'track', title: '📍 Track Arrival', icon: '/icons/track.png' }
      ];
      break;

    case 'work_done':
    case 'worker_completed':
      notificationTitle = data.title || notification.title || '✅ Work Finished!';
      notificationBody = data.body || notification.body || 'Professional has finished the work and is preparing the bill.';
      requireInteraction = true;
      vibrate = [200, 100, 200, 100, 200];
      actions = [
        { action: 'view', title: '👁️ View Summary' }
      ];
      break;

    case 'booking_completed':
      notificationTitle = data.title || notification.title || '🎉 Booking Completed!';
      notificationBody = data.body || notification.body || 'Service has been completed successfully.';
      vibrate = [200, 100, 200, 100, 200];
      actions = [
        { action: 'rate', title: '⭐ Rate Now' }
      ];
      break;
  }

  const notificationOptions = {
    body: notificationBody,
    icon: icon,
    badge: badge,
    tag: tag,
    data: {
      ...data,
      notificationType: notificationType,
      url: data.link || '/',
      timestamp: Date.now()
    },
    // Vibration pattern for mobile devices
    vibrate: vibrate,
    // Keep notification until user interacts (for important ones)
    requireInteraction: requireInteraction,
    // Action buttons
    actions: actions,
    // Sound will be played by the system for high priority
    silent: false,
    // Renotify even if same tag exists
    renotify: true,
    // Timestamp
    timestamp: Date.now()
  };

  // Always display system notification banner when background push arrives
  return self.registration.showNotification(notificationTitle, notificationOptions)
    .catch(function (err) {
      console.error('[SW] ⚠️ Error displaying notification:', err);
    });
});

// Handle notification click
self.addEventListener('notificationclick', (event) => {
  console.log('[SW] 📱 Notification clicked:', event.action, event.notification.data);

  const notification = event.notification;
  const data = notification.data || {};
  const action = event.action;

  // Close the notification
  notification.close();

  let urlToOpen = data.url || data.link || '/';

  // Handle different actions
  const targetId = data.bookingId || data.requestId;
  const notifType = (data.notificationType || data.type || '').toLowerCase();

  switch (action) {
    case 'accept':
      if (targetId) {
        if (notifType === 'job_assigned' || notifType === 'new_job' || notifType === 'job_request') {
          urlToOpen = `/worker/job/${targetId}`;
        } else if (notifType.includes('team_member') || notifType.includes('group_member')) {
          urlToOpen = `/worker/group-requests`;
        } else if (notifType.includes('worker') || notifType.includes('group_booking')) {
          urlToOpen = `/worker/booking-requests`;
        } else {
          urlToOpen = `/vendor/booking-alert/${targetId}`;
        }
      }
      break;

    case 'reject':
    case 'decline':
      // User rejected - just close notification
      return;

    case 'view':
    case 'track':
      if (targetId) {
        if (notifType.includes('worker') || notifType.includes('job')) {
          urlToOpen = data.link || `/worker/booking-requests`;
        } else {
          urlToOpen = data.link || `/user/booking/${targetId}`;
        }
      }
      break;

    case 'rate':
      if (targetId) {
        urlToOpen = `/user/booking/${targetId}?rate=true`;
      }
      break;

    default:
      if (targetId && (notifType === 'worker_booking_request' || notifType === 'group_booking_request')) {
        urlToOpen = `/worker/booking-requests`;
      } else if (targetId && (notifType === 'new_job' || notifType === 'job_request' || notifType === 'job_assigned')) {
        urlToOpen = `/worker/job/${targetId}`;
      } else if (targetId && (notifType === 'team_member_invitation' || notifType === 'group_member_request')) {
        urlToOpen = `/worker/group-requests`;
      } else if (targetId && (notifType === 'new_booking' || notifType === 'new_booking_request')) {
        urlToOpen = `/vendor/booking-alert/${targetId}`;
      } else {
        urlToOpen = data.link || data.url || '/';
      }
  }

  // Ensure URL is absolute
  const origin = self.location.origin;
  if (urlToOpen && !urlToOpen.startsWith('http')) {
    urlToOpen = new URL(urlToOpen, origin).href;
  }

  // Open or focus the app and trigger foreground ringing/alert
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      // Check if app is already open
      for (const client of clientList) {
        if ('focus' in client) {
          client.focus();
          client.postMessage({
            type: 'AGROYILT_INCOMING_ALERT',
            notificationType: notifType,
            data: data,
            action: action
          });
          if (urlToOpen && !client.url.startsWith(urlToOpen)) {
            return client.navigate(urlToOpen);
          }
          return;
        }
      }
      // Open new window
      if (clients.openWindow) {
        return clients.openWindow(urlToOpen);
      }
    })
  );
});

// Handle notification close
self.addEventListener('notificationclose', (event) => {
  console.log('[SW] ❌ Notification closed:', event.notification.data);
});

// Handle push events: only broadcast here when payload includes `notification`
// (for data-only messages, messaging.onBackgroundMessage already broadcasts and displays).
self.addEventListener('push', (event) => {
  if (!event.data) return;
  try {
    const data = event.data.json();
    if (!data.notification) return;
    const payloadData = data.data || data;
    const type = (payloadData.type || payloadData.notificationType || '').toLowerCase();
    if (
      type === 'worker_booking_request' ||
      type === 'group_booking_request' ||
      type === 'team_member_invitation' ||
      type === 'group_member_request' ||
      type === 'new_booking' ||
      type === 'new_booking_request' ||
      type === 'job_assigned' ||
      type === 'new_job' ||
      type === 'job_request'
    ) {
      broadcastIncomingAlert(payloadData, type);
    }
  } catch (e) {
    // Non-JSON push payload ignored
  }
});

// ── Offline page ───────────────────────────────────────────────────────────────
// Opening or reloading the site with no internet would show the browser's own "webpage not available" page.
// Only page navigations are handled here (network first, the saved offline page when the network fails);
// app files are never cached, so a deploy can never leave an old version behind.
const OFFLINE_CACHE = 'agroyilt-offline-v1';
const OFFLINE_URL = '/offline.html';

// Install event
self.addEventListener('install', (event) => {
  console.log('[SW] 📦 Service Worker installing...');
  event.waitUntil(
    caches.open(OFFLINE_CACHE)
      .then((cache) => cache.add(new Request(OFFLINE_URL, { cache: 'reload' })))
      .catch((err) => console.warn('[SW] Offline page not cached:', err))
  );
  self.skipWaiting();
});

// Activate event
self.addEventListener('activate', (event) => {
  console.log('[SW] ✅ Service Worker activated');
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('agroyilt-offline-') && k !== OFFLINE_CACHE).map((k) => caches.delete(k))))
      .then(() => clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.mode !== 'navigate' || req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Invite / share links: the server sends Android browsers to the Play Store (a cross-site redirect this worker's
  // fetch cannot follow, which showed the offline page). Let the browser handle these itself.
  if (url.pathname.startsWith('/r/') || url.pathname === '/share' || url.pathname.startsWith('/share/')) return;
  event.respondWith(
    fetch(req.url, { cache: 'no-store', credentials: 'same-origin' })
      .then((res) => (res.redirected ? fetch(req) : res))
      .catch(async () => {
        const cached = await caches.match(OFFLINE_URL);
        return cached || new Response('No internet connection', { status: 503, headers: { 'Content-Type': 'text/plain' } });
      })
  );
});

// Message event for skipWaiting
self.addEventListener('message', (event) => {
  if (event.data && (event.data.type === 'SKIP_WAITING' || event.data === 'skipWaiting')) {
    self.skipWaiting();
  }
});

console.log('[SW] 🚀 Firebase Messaging Service Worker loaded');
