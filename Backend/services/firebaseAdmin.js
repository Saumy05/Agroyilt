/**
 * Firebase Admin Service
 * Handles push notification sending via Firebase Cloud Messaging (FCM)
 */

const admin = require('firebase-admin');
const path = require('path');
require('dotenv').config();

// Initialize Firebase Admin SDK
// Initialize Firebase Admin SDK
let serviceAccount;

try {
  if (process.env.FIREBASE_CONFIG) {
    // Production: Use environment variable JSON content
    serviceAccount = JSON.parse(process.env.FIREBASE_CONFIG);
  } else if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    // Alternative Env Var
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  } else {
    // Local: Use file path
    const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH || './config/firebase-service-account.json';
    serviceAccount = require(path.resolve(__dirname, '..', serviceAccountPath));
  }
  
  if (serviceAccount && serviceAccount.private_key) {
    serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
  }
} catch (error) {
  console.error('❌ Failed to load Firebase credentials:', error.message);
}

// Initialize only if not already initialized
if (!admin.apps.length && serviceAccount) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
  console.log('✅ Firebase Admin SDK initialized');
}

const URGENT_NOTIFICATION_TYPES = new Set([
  'worker_booking_request',
  'new_booking_request',
  'new_booking',
  'group_booking_request',
  'booking_request',
  'job_assigned',
  'new_job',
  'job_request',
  'team_member_invitation',
  'group_member_request'
]);

/**
 * Partition stored fcmTokens entries into web vs native (Android/iOS/mobile) token lists.
 */
function partitionTokensByPlatform(fcmTokens = []) {
  const webSet = new Set();
  const nativeSet = new Set();

  for (const entry of (Array.isArray(fcmTokens) ? fcmTokens : [])) {
    if (!entry) continue;
    if (typeof entry === 'string') {
      const tok = entry.trim();
      if (tok) nativeSet.add(tok);
      continue;
    }
    const tok = typeof entry.token === 'string' ? entry.token.trim() : '';
    if (!tok) continue;
    const platform = String(entry.platform || 'web').toLowerCase();
    if (platform === 'web') {
      webSet.add(tok);
    } else {
      nativeSet.add(tok);
    }
  }

  return {
    webTokens: Array.from(webSet),
    nativeTokens: Array.from(nativeSet)
  };
}

/**
 * Send push notification to multiple tokens
 * @param {string[]} tokens - Array of FCM tokens
 * @param {Object} payload - Notification payload
 * @param {string} payload.title - Notification title
 * @param {string} payload.body - Notification body
 * @param {Object} payload.data - Additional data (optional)
 * @param {string} payload.icon - Notification icon (optional)
 * @param {boolean} payload.highPriority - Send as high priority (default: true)
 * @returns {Promise<Object>} - Response with success/failure counts
 */
async function sendPushNotification(tokens, payload) {
  try {
    if (!tokens || tokens.length === 0) {
      console.log('No FCM tokens provided');
      return { successCount: 0, failureCount: 0 };
    }

    // Remove duplicates and empty values (Robust deduplication)
    const uniqueTokens = Array.from(new Set(tokens.filter(t => t && typeof t === 'string' && t.trim().length > 0)));

    if (uniqueTokens.length === 0) {
      console.log('No valid FCM tokens after filtering');
      return { successCount: 0, failureCount: 0 };
    }

    // Ensure data values are strings (FCM requirement)
    const notifType = (payload.data?.type || payload.data?.notificationType || payload.type || '').toLowerCase();
    const isUrgent = payload.isUrgentBooking === true ||
      payload.data?.isUrgentBooking === 'true' ||
      (payload.isUrgentBooking !== false && URGENT_NOTIFICATION_TYPES.has(notifType));

    const channelId = payload.channelId || payload.data?.channelId || (isUrgent ? 'booking_alerts' : 'default');

    const stringData = {
      // Always include title and body in data for data-only notifications and Service Worker access
      title: payload.title || (payload.body ? 'New Update' : 'App Notification'),
      body: payload.body || '',
      channelId: channelId,
      channel_id: channelId,
      click_action: 'FLUTTER_NOTIFICATION_CLICK',
      isUrgentBooking: isUrgent ? 'true' : 'false',
      sound: isUrgent ? 'booking_alert' : (payload.sound || 'default')
    };
    if (payload.silent === true) {
      stringData.silent = 'true';
    }
    if (payload.data) {
      Object.keys(payload.data).forEach(key => {
        stringData[key] = String(payload.data[key]);
      });
    }

    const message = {
      data: stringData,
      tokens: uniqueTokens,
      // Android specific configuration for high priority
      android: {
        priority: 'high', // HIGH priority for immediate delivery
        ttl: 86400 * 1000
      },
      // iOS/APNs specific configuration
      apns: {
        headers: {
          'apns-priority': '10', // Highest priority for immediate delivery
          'apns-push-type': 'alert'
        },
        payload: {
          aps: {
            alert: {
              title: payload.title || 'App Notification',
              body: payload.body || 'New Update'
            },
            sound: isUrgent ? 'booking_alert.caf' : 'default',
            badge: 1,
            'content-available': 1, // Wake up app in background
            'mutable-content': 1
          }
        }
      },
      // Web push configuration
      webpush: {
        headers: {
          Urgency: 'high',
          TTL: '86400' // 24 hours
        },
        fcmOptions: {
          link: payload.data?.link || '/'
        }
      },
      priority: 'high'
    };

    if (!payload.dataOnly) {
      message.notification = {
        title: payload.title || 'App Notification',
        body: payload.body || 'New Update',
      };
      
      message.android.notification = {
        title: payload.title || 'App Notification',
        body: payload.body || 'New Update',
        icon: 'ic_launcher',
        color: '#14B8A6',
        channelId: channelId,
        priority: 'max',
        visibility: 'public',
        sound: payload.sound || (isUrgent ? 'booking_alert' : 'default'),
        defaultSound: !payload.sound && !isUrgent,
        defaultVibrateTimings: !isUrgent,
        ...(isUrgent ? { vibrateTimingsMillis: [0, 800, 300, 800, 300, 800, 300, 800] } : {}),
        clickAction: 'FLUTTER_NOTIFICATION_CLICK',
      };
      
      message.apns.payload.aps.alert = {
        title: payload.title || 'App Notification',
        body: payload.body || 'New Update',
      };
      
      message.webpush.notification = {
        title: payload.title || 'App Notification',
        body: payload.body || 'New Update',
        icon: payload.icon || '/AgroyiltLogo.png',
        badge: '/AgroyiltLogo.png',
        tag: stringData.tag || stringData.bookingId || stringData.requestId || (isUrgent ? `booking-${Date.now()}` : undefined),
        renotify: isUrgent,
        requireInteraction: isUrgent,
        silent: false,
        ...(isUrgent ? {
          vibrate: [800, 300, 800, 300, 800, 300, 800, 300, 800],
          actions: [
            { action: 'accept', title: '✓ Accept', icon: '/accept_icon_1767937404754.png' },
            { action: 'reject', title: '✗ Decline', icon: '/reject_icon_1767937423083.png' }
          ]
        } : {})
      };
    }

    // Ensure critical fields are also in data for background handling
    // Use payload source directly since message.notification is disabled
    message.data.title = payload.title || 'App Notification';
    message.data.body = payload.body || 'New Update';
    if (payload.icon) message.data.icon = payload.icon;

    // Log intent
    console.log(`[FCM] Sending standard notification to ${uniqueTokens.length} tokens:`, payload.title);

    const response = await admin.messaging().sendEachForMulticast(message);

    console.log(`✅ Push notification sent - Success: ${response.successCount}, Failed: ${response.failureCount}`);

    // Log failed tokens for debugging and cleanup invalid ones
    if (response.failureCount > 0) {
      const invalidTokens = [];
      response.responses.forEach((resp, idx) => {
        if (!resp.success) {
          const errorCode = resp.error?.code;
          console.log(`❌ Failed token[${idx}]: ${errorCode} - ${resp.error?.message}`);

          if (errorCode === 'messaging/registration-token-not-registered' ||
            errorCode === 'messaging/invalid-registration-token' ||
            errorCode === 'messaging/invalid-argument') {
            invalidTokens.push(uniqueTokens[idx]);
          }
        }
      });

      // Cleanup invalid tokens
      if (invalidTokens.length > 0) {
        removeInvalidTokens(invalidTokens);
      }
    }

    return response;
  } catch (error) {
    console.error('❌ Error sending push notification:', error);
    throw error;
  }
}

/**
 * Remove invalid FCM tokens from all collections
 * @param {string[]} tokens - Array of invalid tokens to remove
 */
async function removeInvalidTokens(tokens) {
  try {
    console.log(`[FCM Cleanup] Removing ${tokens.length} invalid tokens...`);
    const User = require('../models/User');
    const Vendor = require('../models/Vendor');
    const Worker = require('../models/Worker');

    const updateQuery = {
      $pull: {
        fcmTokens: { token: { $in: tokens } }
      }
    };

    // We run updates in parallel for all collections as a token might belong to any
    await Promise.all([
      User.updateMany({ "fcmTokens.token": { $in: tokens } }, updateQuery),
      Vendor.updateMany({ "fcmTokens.token": { $in: tokens } }, updateQuery),
      Worker.updateMany({ "fcmTokens.token": { $in: tokens } }, updateQuery)
    ]);

    console.log('[FCM Cleanup] ✅ Invalid tokens removed from database');
  } catch (err) {
    console.error('[FCM Cleanup] ❌ Error removing tokens:', err);
  }
}

// Wording the app's service worker shows around a notification
const NOTIFICATION_LABELS = {
  appNotif: 'App Notification',
  newUpdate: 'You have a new update.',
  viewStatus: '👁️ View Status',
  accept: '📞 ACCEPT & VIEW',
  decline: '✕ DECLINE'
};

/**
 * Resolve recipient's preferred language code ('en', 'hi', etc.) and translate notification title/body.
 */
async function localizePayloadForRecipient(recipient, payload) {
  try {
    let lang = recipient?.settings?.language || null;
    if (!lang) {
      const { getDefaultLanguage } = require('./languageService');
      const def = await getDefaultLanguage();
      lang = def?.code || 'en';
    }
    const { resolveLanguageCode } = require('./languageService');
    const targetCode = await resolveLanguageCode(lang);
    if (!targetCode || targetCode === 'en') {
      return { payload, lang: 'en' };
    }
    const { translateBatch } = require('./translationService');
    const title = payload.title || '';
    const body = payload.body || '';
    const labelKeys = Object.keys(NOTIFICATION_LABELS);
    const [tTitle, tBody, ...tLabels] = await translateBatch([title, body, ...Object.values(NOTIFICATION_LABELS)], targetCode, 'en');
    const uiLabels = JSON.stringify(Object.fromEntries(labelKeys.map((key, i) => [key, tLabels[i]])));
    return {
      lang: targetCode,
      payload: {
        ...payload,
        title: tTitle || title,
        body: tBody || body,
        data: {
          ...(payload.data || {}),
          lang: targetCode,
          uiLabels
        }
      }
    };
  } catch (err) {
    return { payload, lang: 'en' };
  }
}

/**
 * Send push notifications split by platform so Web tokens always receive data-only
 * payloads (required for firebase-messaging-sw.js onBackgroundMessage to fire) while
 * native mobile tokens receive OS notification + high-priority channel/sound payloads.
 */
async function sendPushToTokenEntries(fcmTokens, payload, { includeMobile = true } = {}) {
  const { webTokens, nativeTokens } = partitionTokensByPlatform(fcmTokens);
  const targetsNative = includeMobile ? nativeTokens : [];
  const tasks = [];

  if (targetsNative.length > 0) {
    tasks.push(sendPushNotification(targetsNative, {
      ...payload,
      dataOnly: payload.dataOnly === true
    }));
  }

  if (webTokens.length > 0) {
    tasks.push(sendPushNotification(webTokens, {
      ...payload,
      // Web Push must be data-only so firebase-messaging-sw.js onBackgroundMessage handles
      // showing the notification (requireInteraction, vibrate, actions, broadcast).
      // Preserve explicit silent pushes (e.g. held-payment) via data.silent = 'true'.
      dataOnly: true,
      silent: payload.dataOnly === true || payload.silent === true
    }));
  }

  if (tasks.length === 0) {
    return { successCount: 0, failureCount: 0 };
  }

  const results = await Promise.all(tasks);
  return results.reduce(
    (acc, r) => ({
      successCount: acc.successCount + (r?.successCount || 0),
      failureCount: acc.failureCount + (r?.failureCount || 0)
    }),
    { successCount: 0, failureCount: 0 }
  );
}

/**
 * Shared helper to fetch, localize, and push a notification to a User, Vendor, or Worker.
 */
async function sendEntityNotification({ Model, roleLabel, entityId, payload, includeMobile = true, formatPayload }) {
  try {
    const entity = await Model.findById(entityId);
    if (!entity) {
      console.log(`[FCM] ❌ ${roleLabel} not found for notification: ${entityId}`);
      return;
    }

    const { webTokens, nativeTokens } = partitionTokensByPlatform(entity.fcmTokens);
    const totalCount = webTokens.length + (includeMobile ? nativeTokens.length : 0);
    if (totalCount === 0) {
      console.log(`[FCM] ⚠️ No FCM tokens found for ${roleLabel.toLowerCase()}: ${entityId}`);
      return;
    }

    console.log(`[FCM] 📤 Sending notification to ${roleLabel.toLowerCase()} ${entity.businessName || entity.name} (${entityId}) on ${totalCount} devices`);

    const { payload: localized } = await localizePayloadForRecipient(entity, payload);
    const finalPayload = formatPayload ? formatPayload(localized) : localized;

    return await sendPushToTokenEntries(entity.fcmTokens, finalPayload, { includeMobile });
  } catch (error) {
    console.error(`[FCM] ❌ Error sending notification to ${roleLabel.toLowerCase()} ${entityId}:`, error);
  }
}

/**
 * Send notification to a specific user
 * @param {string} userId - User's MongoDB _id
 * @param {Object} payload - Notification payload
 * @param {boolean} includeMobile - Include mobile tokens (default: true)
 */
async function sendNotificationToUser(userId, payload, includeMobile = true) {
  const User = require('../models/User');
  return sendEntityNotification({
    Model: User,
    roleLabel: 'User',
    entityId: userId,
    payload,
    includeMobile,
    formatPayload: (localized) => ({
      ...localized,
      channelId: localized.channelId || 'default',
      isUrgentBooking: false,
      highPriority: true,
      dataOnly: localized.dataOnly === true
    })
  });
}

/**
 * Send notification to a specific vendor
 * @param {string} vendorId - Vendor's MongoDB _id
 * @param {Object} payload - Notification payload
 * @param {boolean} includeMobile - Include mobile tokens (default: true)
 */
async function sendNotificationToVendor(vendorId, payload, includeMobile = true) {
  const Vendor = require('../models/Vendor');
  return sendEntityNotification({
    Model: Vendor,
    roleLabel: 'Vendor',
    entityId: vendorId,
    payload,
    includeMobile,
    formatPayload: (localized) => ({
      ...localized,
      title: `🏢 [Vendor] ${localized.title}`,
      highPriority: true,
      dataOnly: localized.dataOnly === true
    })
  });
}

/**
 * Send notification to a specific worker
 * @param {string} workerId - Worker's MongoDB _id
 * @param {Object} payload - Notification payload
 * @param {boolean} includeMobile - Include mobile tokens (default: true)
 */
async function sendNotificationToWorker(workerId, payload, includeMobile = true) {
  // Support both object payload and legacy (workerId, title, body, data) signature
  if (typeof payload === 'string') {
    payload = {
      title: payload,
      body: arguments[2] || '',
      data: arguments[3] || {}
    };
  }
  payload = payload || {};

  const Worker = require('../models/Worker');
  const notifType = (payload.data?.type || payload.data?.notificationType || payload.type || '').toLowerCase();
  const isUrgent = URGENT_NOTIFICATION_TYPES.has(notifType);

  return sendEntityNotification({
    Model: Worker,
    roleLabel: 'Worker',
    entityId: workerId,
    payload,
    includeMobile,
    formatPayload: (localized) => ({
      ...localized,
      title: `👷 [Pro] ${localized.title || 'New Work Alert'}`,
      channelId: isUrgent ? 'booking_alerts' : (localized.channelId || 'booking_alerts'),
      sound: isUrgent ? 'booking_alert' : (localized.sound || 'default'),
      highPriority: true,
      dataOnly: localized.dataOnly === true,
      data: {
        ...(localized.data || {}),
        notificationType: notifType || 'worker_booking_request',
        isUrgentBooking: isUrgent ? 'true' : 'false',
        sound: isUrgent ? 'booking_alert' : (localized.sound || 'default'),
        channelId: 'booking_alerts'
      }
    })
  });
}

/**
 * Send notification to a specific admin
 * @param {string} adminId - Admin's MongoDB _id
 * @param {Object} payload - Notification payload
 * @param {boolean} includeMobile - Include mobile tokens (default: true)
 */
async function sendNotificationToAdmin(adminId, payload, includeMobile = true) {
  try {
    let adminUser = null;
    try {
      const Admin = require('../models/Admin');
      adminUser = await Admin.findById(adminId);
    } catch (e) {
      const User = require('../models/User');
      adminUser = await User.findById(adminId);
    }

    if (!adminUser) {
      console.log(`Admin not found: ${adminId}`);
      return;
    }

    const tokenEntries = [...(adminUser.fcmTokens || [])];
    if (includeMobile && Array.isArray(adminUser.fcmTokenMobile)) {
      tokenEntries.push(...adminUser.fcmTokenMobile);
    }

    console.log(`[FCM] 📤 Sending notification to admin (${adminId}) on ${tokenEntries.length} devices`);

    await sendPushToTokenEntries(tokenEntries, {
      ...payload,
      title: `🛡️ [Admin] ${payload.title}`
    }, { includeMobile });
  } catch (error) {
    console.error(`[FCM] ❌ Error sending notification to admin ${adminId}:`, error);
  }
}

module.exports = {
  sendPushNotification,
  sendPushToTokenEntries,
  partitionTokensByPlatform,
  sendNotificationToUser,
  sendNotificationToVendor,
  sendNotificationToWorker,
  sendNotificationToAdmin
};
