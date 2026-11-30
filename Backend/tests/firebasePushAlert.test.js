'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');

const firebaseAdminSvc = require('../services/firebaseAdmin');

const sentMessages = [];
const hasOwnMessaging = Object.prototype.hasOwnProperty.call(admin, 'messaging');
const originalMessagingDesc = hasOwnMessaging ? Object.getOwnPropertyDescriptor(admin, 'messaging') : null;

test.before(() => {
  Object.defineProperty(admin, 'messaging', {
    configurable: true,
    writable: true,
    value: () => ({
      sendEachForMulticast: async (msg) => {
        sentMessages.push(msg);
        return {
          successCount: msg.tokens.length,
          failureCount: 0,
          responses: msg.tokens.map(() => ({ success: true }))
        };
      }
    })
  });
});

test.after(() => {
  if (hasOwnMessaging && originalMessagingDesc) {
    Object.defineProperty(admin, 'messaging', originalMessagingDesc);
  } else {
    delete admin.messaging;
  }
});

test.beforeEach(() => {
  sentMessages.length = 0;
});

test('partitionTokensByPlatform separates web and native tokens and deduplicates', () => {
  const { webTokens, nativeTokens } = firebaseAdminSvc.partitionTokensByPlatform([
    { token: 'web-tok-1', platform: 'web' },
    { token: 'web-tok-1', platform: 'web' },
    { token: 'mob-tok-1', platform: 'mobile' },
    { token: 'and-tok-1', platform: 'android' },
    { token: 'ios-tok-1', platform: 'ios' },
    'legacy-str-tok'
  ]);

  assert.deepEqual(webTokens, ['web-tok-1']);
  assert.deepEqual(new Set(nativeTokens), new Set(['mob-tok-1', 'and-tok-1', 'ios-tok-1', 'legacy-str-tok']));
});

test('sendPushToTokenEntries sends data-only to web tokens and notification+channel to native tokens', async () => {
  const res = await firebaseAdminSvc.sendPushToTokenEntries(
    [
      { token: 'web-tok-1', platform: 'web' },
      { token: 'mob-tok-1', platform: 'mobile' }
    ],
    {
      title: 'New Work Request',
      body: 'Harvesting job nearby',
      channelId: 'booking_alerts',
      sound: 'booking_alert',
      highPriority: true,
      data: {
        type: 'worker_booking_request',
        requestId: 'req-123',
        link: '/worker/booking-requests'
      }
    }
  );

  assert.equal(res.successCount, 2);
  assert.equal(res.failureCount, 0);
  assert.equal(sentMessages.length, 2);

  const nativeMsg = sentMessages.find((m) => m.tokens.includes('mob-tok-1'));
  const webMsg = sentMessages.find((m) => m.tokens.includes('web-tok-1'));

  // Native gets full OS notification + Android high-priority booking_alerts channel
  assert.ok(nativeMsg.notification);
  assert.equal(nativeMsg.android.notification.channelId, 'booking_alerts');
  assert.equal(nativeMsg.android.notification.priority, 'max');
  assert.equal(nativeMsg.android.notification.sound, 'booking_alert');
  assert.equal(nativeMsg.data.isUrgentBooking, 'true');

  // Web gets data-only (no notification / webpush.notification) so SW onBackgroundMessage always triggers
  assert.equal(webMsg.notification, undefined);
  assert.equal(webMsg.webpush.notification, undefined);
  assert.equal(webMsg.webpush.headers.Urgency, 'high');
  assert.equal(webMsg.data.title, 'New Work Request');
  assert.equal(webMsg.data.body, 'Harvesting job nearby');
  assert.equal(webMsg.data.isUrgentBooking, 'true');
  assert.equal(webMsg.data.silent, undefined);
});

test('sendPushToTokenEntries marks web push silent when caller explicitly sets dataOnly: true', async () => {
  await firebaseAdminSvc.sendPushToTokenEntries(
    [{ token: 'web-tok-2', platform: 'web' }],
    {
      title: 'Complete Your Payment',
      body: 'Pending payment',
      dataOnly: true,
      data: { type: 'booking_requested', bookingId: 'b-1' }
    }
  );

  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].notification, undefined);
  assert.equal(sentMessages[0].data.silent, 'true');
});

test('sendPushNotification treats new_job and job_request as urgent booking alerts', async () => {
  await firebaseAdminSvc.sendPushNotification(['mob-tok-2'], {
    title: 'New Job Request',
    body: 'Tractor job',
    data: { type: 'new_job', bookingId: 'b-2' }
  });

  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].data.isUrgentBooking, 'true');
  assert.equal(sentMessages[0].data.sound, 'booking_alert');
  assert.equal(sentMessages[0].android.notification.channelId, 'booking_alerts');
});

test('sendPushNotification keeps farmer/non-urgent notifications non-urgent even when highPriority is true', async () => {
  await firebaseAdminSvc.sendPushNotification(['web-tok-3'], {
    title: 'Booking Created',
    body: 'Your booking has been created.',
    highPriority: true,
    dataOnly: true,
    data: { type: 'booking_requested', bookingId: 'b-3' }
  });

  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].data.isUrgentBooking, 'false');
  assert.equal(sentMessages[0].data.sound, 'default');
  assert.equal(sentMessages[0].data.channelId, 'default');
});
