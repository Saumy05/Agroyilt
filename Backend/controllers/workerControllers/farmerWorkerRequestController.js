'use strict';

/**
 * farmerWorkerRequestController.js
 *
 * Farmer-First Worker Request System.
 * Backend auto-routes requests to Independent Workers or Team Leaders
 * based on Admin configuration â€” never trusting frontend routing hints.
 */

const WorkerBookingRequest  = require('../../models/WorkerBookingRequest');
const IndWorkerAssignment   = require('../../models/IndWorkerAssignment');
const Worker                = require('../../models/Worker');
const User                  = require('../../models/User');
const Team                  = require('../../models/Team');
const Booking               = require('../../models/Booking');
const WorkerGroupRequest    = require('../../models/WorkerGroupRequest');
const Notification          = require('../../models/Notification');
const Settings              = require('../../models/Settings');
const District              = require('../../models/District');
const SubDistrict           = require('../../models/SubDistrict');
const Wallet                = require('../../models/Wallet');
const WalletTransaction     = require('../../models/WalletTransaction');
const mongoose              = require('mongoose');
const crypto                = require('crypto');
const { getIO }             = require('../../sockets');
const { calculateDistance } = require('../../services/locationService');
const { sendNotificationToUser, sendNotificationToWorker } = require('../../services/firebaseAdmin');
const {
  getBookingScheduledExpiry,
  isBookingExpired,
  expireWorkerBookingRequest,
  getIstDateString,
  addDaysToIstDate
} = require('../../services/workerBookingExpiryService');
const { hasOverdueUnclosedWork, overdueUnclosedWorkerIds } = require('../../services/workerEndOtpDisputeService');
const OVERDUE_BLOCK_MSG = 'You have an unfinished job past its end time. Please close it with the End OTP (or contact support) before accepting new work.';

// ─── Constants ────────────────────────────────────────────────────────────────

// Worker statuses that are considered "online/available" for auto-dispatch
const ONLINE_STATUSES = [
  'online', 'ONLINE',
  'active', 'ACTIVE',
  'available', 'AVAILABLE',
  'on_job', 'ON_JOB',
  'idle', 'IDLE',
  'free', 'FREE',
  'registered', 'REGISTERED'
];

// Request expires after 24 hours
const REQUEST_TTL_MS = 24 * 60 * 60 * 1000; // time the farmer has to choose and pay once a worker has accepted

/**
 * How long a new request waits for a worker to accept before it expires (admin: Settings > Worker settings, default 30 min).
 * A request nobody accepted in that time expires on its own; the first acceptance gives the farmer REQUEST_TTL_MS more.
 */
const getAcceptWindowMs = async () => {
  try {
    const s = await Settings.findOne({ type: 'global' }).select('workerRequestAcceptMinutes').lean();
    const min = Number(s?.workerRequestAcceptMinutes);
    return (Number.isFinite(min) && min >= 5 ? min : 30) * 60 * 1000;
  } catch (_) {
    return 30 * 60 * 1000;
  }
};

/** Admin: when an unanswered request stops searching (Settings > Worker settings). */
const getSearchCloseRules = async () => {
  try {
    const s = await Settings.findOne({ type: 'global' }).select('workerSearchCloseMinutesBeforeJob workerMaxSearchHours').lean();
    const close = Number(s?.workerSearchCloseMinutesBeforeJob);
    const maxH = Number(s?.workerMaxSearchHours);
    return {
      closeBeforeJobMs: (Number.isFinite(close) && close >= 15 ? close : 180) * 60 * 1000,
      maxSearchMs: (Number.isFinite(maxH) && maxH > 0 ? maxH : 0) * 60 * 60 * 1000
    };
  } catch (_) {
    return { closeBeforeJobMs: 180 * 60 * 1000, maxSearchMs: 0 };
  }
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Parse "HH:mm" into minutes from midnight (0 to 1439) */
const toMins = (t) => {
  const [h, m] = (t || '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};

/**
 * Robust parser for various time formats to minutes from midnight (0 to 1439).
 * Supports "HH:mm", "H:mm", "HH:mm:ss", "hh:mm AM/PM", "h:mm am/pm".
 */
const parseTimeToMinutes = (timeStr) => {
  if (!timeStr || typeof timeStr !== 'string') return null;
  const str = timeStr.trim();

  // 12-hour format with AM/PM (e.g., "02:30 PM", "2:30pm", "11:00 AM")
  const ampmMatch = str.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)$/i);
  if (ampmMatch) {
    let hours = parseInt(ampmMatch[1], 10);
    const minutes = parseInt(ampmMatch[2], 10);
    const isPm = ampmMatch[3].toLowerCase() === 'pm';
    if (isPm && hours < 12) hours += 12;
    if (!isPm && hours === 12) hours = 0;
    if (hours >= 0 && hours < 24 && minutes >= 0 && minutes < 60) {
      return hours * 60 + minutes;
    }
  }

  // 24-hour format (e.g., "14:30", "09:00", "9:00", "14:30:00")
  const match24 = str.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (match24) {
    const hours = parseInt(match24[1], 10);
    const minutes = parseInt(match24[2], 10);
    if (hours >= 0 && hours < 24 && minutes >= 0 && minutes < 60) {
      return hours * 60 + minutes;
    }
  }

  return null;
};

/**
 * Check if two time intervals [s1, e1] and [s2, e2] overlap.
 * Standard overlap rule: s1 < e2 && e1 > s2
 */
const doTimesOverlap = (start1, end1, start2, end2) => {
  if (start1 === null || end1 === null || start2 === null || end2 === null) return false;
  return (start1 < end2) && (end1 > start2);
};

/**
 * Extract distinct YYYY-MM-DD strings for a given date across UTC, IST (Asia/Kolkata), and local.
 * This guarantees timezone shifts between UTC database storage and IST Indian calendar days do not cause false misses.
 */
const getCalendarDateStrings = (dateInput) => {
  if (!dateInput) return [];
  const d = (dateInput instanceof Date) ? dateInput : new Date(dateInput);
  if (isNaN(d.getTime())) return [];

  const set = new Set();
  try {
    set.add(d.toISOString().slice(0, 10)); // UTC YYYY-MM-DD
  } catch (e) {}

  try {
    const istStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
    set.add(istStr);
  } catch (e) {}

  try {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    set.add(`${y}-${m}-${day}`);
  } catch (e) {}

  return Array.from(set);
};

/**
 * Check if two dates represent the exact same calendar day.
 */
const isSameCalendarDate = (date1, date2) => {
  if (!date1 || !date2) return false;

  if (typeof date1 === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date1.trim())) {
    const set2 = getCalendarDateStrings(date2);
    if (set2.includes(date1.trim())) return true;
  }
  if (typeof date2 === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date2.trim())) {
    const set1 = getCalendarDateStrings(date1);
    if (set1.includes(date2.trim())) return true;
  }

  const set1 = getCalendarDateStrings(date1);
  const set2 = getCalendarDateStrings(date2);

  for (const s of set1) {
    if (set2.includes(s)) return true;
  }
  return false;
};

/**
 * Safely extract start and end minutes from any booking/request doc.
 */
const extractDocTimeRange = (doc) => {
  let startStr = null;
  let endStr = null;

  if (doc.timeSlot) {
    if (typeof doc.timeSlot.start === 'string' && doc.timeSlot.start.trim()) {
      startStr = doc.timeSlot.start.trim();
    }
    if (typeof doc.timeSlot.end === 'string' && doc.timeSlot.end.trim()) {
      endStr = doc.timeSlot.end.trim();
    }
    if (!startStr && typeof doc.timeSlot.time === 'string' && doc.timeSlot.time.trim()) {
      startStr = doc.timeSlot.time.trim();
    }
  }

  if (!startStr && typeof doc.startTime === 'string' && doc.startTime.trim()) {
    startStr = doc.startTime.trim();
  }
  if (!endStr && typeof doc.endTime === 'string' && doc.endTime.trim()) {
    endStr = doc.endTime.trim();
  }

  if (!startStr && typeof doc.scheduledTime === 'string' && doc.scheduledTime.trim()) {
    const raw = doc.scheduledTime.trim();
    if (raw.includes('-')) {
      const parts = raw.split('-').map(p => p.trim());
      startStr = parts[0];
      endStr = parts[1];
    } else {
      startStr = raw;
    }
  }

  let startMins = parseTimeToMinutes(startStr);
  let endMins = parseTimeToMinutes(endStr);

  // If start is known but end is missing, compute end using duration or default 60 mins
  if (startMins !== null && endMins === null) {
    if (doc.durationMinutes && !isNaN(Number(doc.durationMinutes)) && Number(doc.durationMinutes) > 0) {
      endMins = startMins + Number(doc.durationMinutes);
    } else if (doc.estimatedDuration && !isNaN(Number(doc.estimatedDuration)) && Number(doc.estimatedDuration) > 0) {
      endMins = startMins + Math.round(Number(doc.estimatedDuration) * 60);
    } else {
      endMins = startMins + 60; // default 1 hour slot
    }
  }

  return {
    startMins,
    endMins,
    startStr: startStr || 'N/A',
    endStr: endStr || 'N/A'
  };
};

/** Safe socket emit helper with room check */
const emitSafe = (room, event, data) => {
  try {
    const io = getIO();
    if (io) {
      io.to(room).emit(event, data);
      console.log(`[Socket Emit] Event '${event}' sent to room '${room}'`);
    }
  } catch (e) {
    console.warn(`[Socket Emit Warning] Could not emit to ${room}:`, e.message);
  }
};

/** Create a Notification doc + emit socket event + FCM fallback */
const notify = async ({
  recipientType, recipientId,
  type, title, message,
  relatedId, relatedType, data
}) => {
  try {
    const doc = { type, title, message, relatedId, relatedType, data: data || {} };
    if (recipientType === 'user')   doc.userId   = recipientId;
    if (recipientType === 'worker') doc.workerId = recipientId;

    let notif = null;
    try {
      notif = await Notification.create(doc);
    } catch (dbErr) {
      console.warn('[Notification DB Create Warning - Non-fatal]:', dbErr?.message);
    }

    const payload = notif ? (notif.toObject ? notif.toObject() : notif) : {
      ...doc,
      _id: new mongoose.Types.ObjectId(),
      createdAt: new Date()
    };

    const broadcastPayload = {
      ...payload,
      ...(data || {}),
      requestId: relatedId,
      _id: relatedId,
      // Hoist critical fields to top level so frontend doesn't need to dig into .data
      workTitle:       data?.workTitle        || payload.title  || '',
      workCategory:    data?.workCategory     || '',
      workDescription: data?.workDescription  || '',
      farmerName:      data?.farmerName       || 'Farmer',
      farmerId:        data?.farmerId,
      requiredSkills:  data?.requiredSkills   || [],
      requiredWorkers: data?.requiredWorkers  || 1,
      scheduledDate:   data?.scheduledDate,
      startTime:       data?.startTime,
      endTime:         data?.endTime,
      location:        data?.location         || {},
      minRate:         data?.minRate          || 0,
      maxRate:         data?.maxRate          || 0,
      farmerOfferedRate: data?.farmerOfferedRate || data?.minRate || 0,
      rateUnit:        data?.rateUnit         || 'daily',
      bookingMode:     data?.bookingMode      || null,
      requestType:     data?.requestType      || null,
      distanceKm:      data?.distanceKm ?? null,
      isFarmerBroadcast: data?.isFarmerBroadcast !== undefined ? data.isFarmerBroadcast : true,
      data: data || {}
    };

    const idStr = recipientId.toString();
    const rooms = recipientType === 'user'
      ? [`user_${idStr}`, `user:${idStr}`]
      : [`worker_${idStr}`, `worker:${idStr}`];

    const deepLink = data?.link || (
      recipientType === 'user'
        ? (relatedId ? `/user/farmer-worker-request/${relatedId}` : '/user/my-bookings')
        : (relatedId ? `/worker/job/${relatedId}` : '/worker/jobs')
    );

    rooms.forEach(room => {
      // 1. Generic notification event
      emitSafe(room, 'notification', { ...broadcastPayload, link: deepLink });
      // 2. Specific type event (e.g. 'worker_booking_request')
      if (type) {
        emitSafe(room, type, { ...broadcastPayload, link: deepLink });
      }
      // 3. Real-time unread count badge update
      if (recipientType === 'user') {
        emitSafe(room, 'userNotificationsUpdated', { unreadCountIncrement: 1, notificationId: payload._id });
      } else if (recipientType === 'worker') {
        emitSafe(room, 'workerNotificationsUpdated', { unreadCountIncrement: 1, notificationId: payload._id });
      }
      // 4. Explicit worker alert events (ONLY when the event is an actual booking request and not expired)
      if (recipientType === 'worker' && (type === 'worker_booking_request' || type === 'new_booking_request' || type === 'booking_request')) {
        const isExp = isBookingExpired(data).isExpired;
        if (isExp) {
          console.log(`[NOTIFY SUPPRESSED] Suppressing socket alert for expired booking ${relatedId}`);
          return;
        }
        emitSafe(room, 'worker_booking_request', broadcastPayload);
        emitSafe(room, 'new_booking_request', broadcastPayload);
        emitSafe(room, 'booking_request', broadcastPayload);
      }
      if (recipientType === 'worker' && type === 'group_booking_request') {
        const isExp = isBookingExpired(data).isExpired;
        if (isExp) {
          console.log(`[NOTIFY SUPPRESSED] Suppressing socket alert for expired group booking ${relatedId}`);
          return;
        }
        emitSafe(room, 'group_booking_request', broadcastPayload);
      }
      // 5. Booking update event for refreshing lists
      emitSafe(room, 'worker_booking_update', { requestId: relatedId, type, data });
    });

    // 6. FCM Push Notification Fallback (non-blocking, only for active/valid requests)
    try {
      if (recipientType === 'worker') {
        const isExp = isBookingExpired(data).isExpired;
        if (isExp) {
          console.log(`[FCM SUPPRESSED] Suppressing push alert for expired booking ${relatedId}`);
          return;
        }
        sendNotificationToWorker(recipientId, {
          title: title || '🌾 New Work Request',
          body: message || `New request from ${broadcastPayload.farmerName || 'Farmer'} for ${broadcastPayload.workTitle || 'Farm Work'}`,
          channelId: 'booking_alerts',
          sound: 'booking_alert',
          priority: 'high',
          data: {
            type: type || 'worker_booking_request',
            notificationType: type || 'worker_booking_request',
            requestId: String(relatedId || ''),
            bookingId: String(relatedId || ''),
            workTitle: String(broadcastPayload.workTitle || ''),
            farmerName: String(broadcastPayload.farmerName || 'Farmer'),
            requiredWorkers: String(broadcastPayload.requiredWorkers || 1),
            bookingType: String(broadcastPayload.bookingType || 'HOURLY'),
            bookingMode: String(broadcastPayload.bookingMode || ''),
            requestType: String(broadcastPayload.requestType || ''),
            minRate: String(broadcastPayload.minRate || ''),
            maxRate: String(broadcastPayload.maxRate || ''),
            rateUnit: String(broadcastPayload.rateUnit || 'daily'),
            scheduledDate: broadcastPayload.scheduledDate ? String(broadcastPayload.scheduledDate) : '',
            startTime: String(broadcastPayload.startTime || ''),
            endTime: String(broadcastPayload.endTime || ''),
            distanceKm: broadcastPayload.distanceKm != null ? String(broadcastPayload.distanceKm) : '',
            locationCity: String(broadcastPayload.location?.city || broadcastPayload.location?.addressLine1 || ''),
            price: String(broadcastPayload.farmerOfferedRate || broadcastPayload.minRate || broadcastPayload.minDailyRate || ''),
            link: deepLink,
            channelId: 'booking_alerts',
            sound: 'booking_alert',
            isUrgentBooking: 'true'
          }
        }).catch(fcmErr => {
          if (process.env.NODE_ENV !== 'test') {
            console.warn('[FCM Worker Notify Non-fatal]:', fcmErr?.message);
          }
        });
      } else if (recipientType === 'user') {
        sendNotificationToUser(recipientId, {
          title: title || 'AgroYilt Update',
          body: message || '',
          data: {
            type: type || 'notification',
            requestId: String(relatedId || ''),
            link: deepLink
          }
        }).catch(fcmErr => {
          if (process.env.NODE_ENV !== 'test') {
            console.warn('[FCM User Notify Non-fatal]:', fcmErr?.message);
          }
        });
      }
    } catch (fcmSyncErr) {
      console.warn('[FCM Trigger Error Non-fatal]:', fcmSyncErr?.message);
    }
  } catch (e) {
    console.error('[notify error]:', e);
  }
};

/**
 * Check if a specific worker has an active conflicting booking on scheduledDate with overlapping time.
 *
 * Rules:
 * A. SAME WORKER: Only bookings/requests assigned to workerId
 * B. SAME DATE: Exactly matching calendar date (accounting for UTC/local/IST)
 * C. TIME OVERLAP: existingStart < requestedEnd && existingEnd > requestedStart
 * D. STATUS CHECK: Terminal statuses (cancelled, rejected, completed, work_done, settled, expired) do NOT block
 *
 * @param {string|ObjectId} workerId - Candidate worker ID
 * @param {Date|string} scheduledDate - Target work date
/**
 * Converts a slot defined by a date, startTime and endTime into an absolute
 * timestamp interval { startMs, endMs } in IST. Automatically handles overnight
 * shifts that wrap past midnight to the next calendar day.
 */
const getSlotIntervalMs = (dateInput, startStr, endStr) => {
  if (!dateInput || !startStr) return null;
  const startMins = parseTimeToMinutes(startStr);
  if (startMins === null) return null;

  const istDateStr = getIstDateString(dateInput);
  if (!istDateStr) return null;

  const [sH, sM] = [Math.floor(startMins / 60), startMins % 60];
  const startMs = new Date(`${istDateStr}T${String(sH).padStart(2, '0')}:${String(sM).padStart(2, '0')}:00+05:30`).getTime();

  let endMins = parseTimeToMinutes(endStr);
  let endMs;
  if (endMins === null) {
    endMs = startMs + 60 * 60 * 1000;
  } else if (endMins <= startMins) {
    // Overnight: finishes next calendar day
    const nextIstDateStr = addDaysToIstDate(istDateStr, 1);
    const [eH, eM] = [Math.floor(endMins / 60), endMins % 60];
    endMs = new Date(`${nextIstDateStr}T${String(eH).padStart(2, '0')}:${String(eM).padStart(2, '0')}:00+05:30`).getTime();
  } else {
    const [eH, eM] = [Math.floor(endMins / 60), endMins % 60];
    endMs = new Date(`${istDateStr}T${String(eH).padStart(2, '0')}:${String(eM).padStart(2, '0')}:00+05:30`).getTime();
  }

  return { startMs, endMs };
};

/**
 * Check if a worker has an existing active booking on scheduledDate between startTime-endTime.
 * Fully supports overnight shifts crossing midnight by comparing absolute IST timestamps.
 *
 * @param {string|ObjectId} workerId - Worker ID
 * @param {Date|string} scheduledDate - Booking date
 * @param {string} startTime - Requested start time "HH:mm"
 * @param {string} endTime - Requested end time "HH:mm"
 * @param {string|ObjectId} [excludeRequestId=null] - Request ID to exclude from conflict check
 * @returns {Promise<boolean>} - true if conflict exists, false if available
 */
const hasTimeConflict = async (workerId, scheduledDate, startTime, endTime, excludeRequestId = null, opts = {}) => {
  try {
    // Fail CLOSED: if we cannot prove the worker is free we must not report them as available.
    if (!workerId || !scheduledDate || !startTime || !endTime) {
      console.warn(`[hasTimeConflict] Incomplete parameters: workerId=${workerId}, date=${scheduledDate}, start=${startTime}, end=${endTime}`);
      return true;
    }

    const targetDate = (scheduledDate instanceof Date) ? scheduledDate : new Date(scheduledDate);
    if (isNaN(targetDate.getTime())) {
      console.warn(`[hasTimeConflict] Invalid scheduledDate: ${scheduledDate}`);
      return true;
    }

    const reqSlot = getSlotIntervalMs(targetDate, startTime, endTime);
    if (!reqSlot) {
      console.warn(`[hasTimeConflict] Invalid time format for requested slot: start=${startTime}, end=${endTime}`);
      return true;
    }

    // 48h search window in MongoDB to ensure timezone shifts (UTC vs IST) and overnight spans are captured
    const windowStart = new Date(targetDate);
    windowStart.setDate(windowStart.getDate() - 1);
    windowStart.setHours(0, 0, 0, 0);

    const windowEnd = new Date(targetDate);
    windowEnd.setDate(windowEnd.getDate() + 1);
    windowEnd.setHours(23, 59, 59, 999);

    const workerObjId = (typeof workerId === 'string' && mongoose.Types.ObjectId.isValid(workerId))
      ? new mongoose.Types.ObjectId(workerId)
      : workerId;

    const excludeObjId = (excludeRequestId && typeof excludeRequestId === 'string' && mongoose.Types.ObjectId.isValid(excludeRequestId))
      ? new mongoose.Types.ObjectId(excludeRequestId)
      : excludeRequestId;

    const reqDateDisplay = getCalendarDateStrings(targetDate)[0] || String(scheduledDate);

    // ── 1. Check Active Bookings ─────────────────────────────────────────────
    // Exclude terminal / inactive statuses: cancelled, rejected, completed, work_done, settled, expired
    const activeBookingStatuses = [
      'confirmed', 'CONFIRMED',
      'in_progress', 'IN_PROGRESS',
      'assigned', 'ASSIGNED',
      'accepted', 'ACCEPTED',
      'journey_started', 'JOURNEY_STARTED',
      'visited', 'VISITED',
      'on_the_way', 'ON_THE_WAY',
      'arrived', 'ARRIVED',
      'pending', 'PENDING'
    ];

    const bookings = await Booking.find({
      workerId: workerObjId,
      scheduledDate: { $gte: windowStart, $lte: windowEnd },
      status: { $in: activeBookingStatuses }
    }).select('_id bookingNumber scheduledDate scheduledTime timeSlot status workerRequestId durationMinutes estimatedDuration').lean();

    for (const b of bookings) {
      if (excludeObjId && b.workerRequestId && b.workerRequestId.toString() === excludeObjId.toString()) {
        continue;
      }

      const { startStr, endStr } = extractDocTimeRange(b);
      const bSlot = getSlotIntervalMs(b.scheduledDate, startStr, endStr);
      if (bSlot && (bSlot.startMs < reqSlot.endMs && bSlot.endMs > reqSlot.startMs)) {
        const existDateDisplay = getCalendarDateStrings(b.scheduledDate)[0] || String(b.scheduledDate);
        console.log(`[CONFLICT CHECK] Worker: ${workerId} | Requested: ${reqDateDisplay} ${startTime}-${endTime} | Existing Booking (${b.bookingNumber || b._id}): ${existDateDisplay} ${startStr}-${endStr} (Status: ${b.status}) | Conflict: true`);
        return true;
      }
    }

    // ── 2. Check Active WorkerBookingRequests ────────────────────────────────
    // committedOnly: used at confirm time, where only paid/confirmed commitments are binding (two farmers
    // racing for the same worker must not block each other merely for being "selected").
    const activeReqStatuses = opts.committedOnly
      ? ['confirmed', 'in_progress', 'partially_completed']
      : ['accepted', 'awaiting_farmer_confirmation', 'confirmed', 'in_progress', 'partially_completed'];

    const reqQuery = {
      scheduledDate: { $gte: windowStart, $lte: windowEnd },
      status: { $in: activeReqStatuses },
      $or: opts.committedOnly
        ? [{ finalWorkers: workerObjId }]
        : [
            { workerId: workerObjId },
            { selectedWorkerIds: workerObjId },
            { finalWorkers: workerObjId },
            // A worker who accepted holds the slot only while the farmer is still choosing. Once the booking is confirmed,
            // only the workers actually hired (selectedWorkerIds / finalWorkers above) are busy: the others are free.
            { status: { $in: ['accepted', 'awaiting_farmer_confirmation'] }, dispatchedTo: { $elemMatch: { workerId: workerObjId, status: 'accepted' } } }
          ]
    };

    if (excludeObjId) {
      reqQuery._id = { $ne: excludeObjId };
    }

    const activeRequests = await WorkerBookingRequest.find(reqQuery)
      .select('_id scheduledDate startTime endTime status workTitle')
      .lean();

    for (const r of activeRequests) {
      const { startStr, endStr } = extractDocTimeRange(r);
      const rSlot = getSlotIntervalMs(r.scheduledDate, startStr, endStr);
      if (rSlot && (rSlot.startMs < reqSlot.endMs && rSlot.endMs > reqSlot.startMs)) {
        const existDateDisplay = getCalendarDateStrings(r.scheduledDate)[0] || String(r.scheduledDate);
        console.log(`[CONFLICT CHECK] Worker: ${workerId} | Requested: ${reqDateDisplay} ${startTime}-${endTime} | Existing Request (${r._id}): ${existDateDisplay} ${startStr}-${endStr} (Status: ${r.status}) | Conflict: true`);
        return true;
      }
    }

    // ── 3. Check Active WorkerGroupRequests ──────────────────────────────────
    const groupRequests = await WorkerGroupRequest.find({
      selectedWorkers: workerObjId,
      scheduledDate: { $gte: windowStart, $lte: windowEnd },
      status: { $in: opts.committedOnly ? ['confirmed'] : ['confirmed', 'selection_pending', 'collecting_members'] }
    }).select('_id scheduledDate startTime endTime status workTitle').lean();

    for (const g of groupRequests) {
      const { startStr, endStr } = extractDocTimeRange(g);
      const gSlot = getSlotIntervalMs(g.scheduledDate, startStr, endStr);
      if (gSlot && (gSlot.startMs < reqSlot.endMs && gSlot.endMs > reqSlot.startMs)) {
        const existDateDisplay = getCalendarDateStrings(g.scheduledDate)[0] || String(g.scheduledDate);
        console.log(`[CONFLICT CHECK] Worker: ${workerId} | Requested: ${reqDateDisplay} ${startTime}-${endTime} | Existing GroupRequest (${g._id}): ${existDateDisplay} ${startStr}-${endStr} (Status: ${g.status}) | Conflict: true`);
        return true;
      }
    }

    return false;
  } catch (err) {
    console.error(`[hasTimeConflict ERROR] Failed to evaluate conflict for worker ${workerId}:`, err);
    throw err;
  }
};

/** Compute worker-to-farm distance in km (rounded to 1 decimal), or null if either lacks coordinates. */
const computeWorkerDistanceKm = (workerLocation, farmLocation) => {
  const coord = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));
  const wLat = coord(workerLocation?.lat), wLng = coord(workerLocation?.lng);
  const fLat = coord(farmLocation?.lat), fLng = coord(farmLocation?.lng);
  if (![wLat, wLng, fLat, fLng].every(Number.isFinite)) return null;
  if ((wLat === 0 && wLng === 0) || (fLat === 0 && fLng === 0)) return null;
  const dist = calculateDistance({ lat: fLat, lng: fLng }, { lat: wLat, lng: wLng });
  return Number.isFinite(dist) ? Number(dist.toFixed(1)) : null;
};

const normGeo = (v) => String(v || '').trim().toLowerCase();

/**
 * Resolve State / District / SubDistrict IDs & names on a request's location so
 * non-GPS fallback can match neighboring sub-districts in the same district accurately.
 */
async function resolveLocationHierarchy(rawLoc = {}, farmerId = null) {
  const out = {
    addressLine1:    rawLoc?.addressLine1 || '',
    city:            rawLoc?.city         || '',
    state:           rawLoc?.state        || '',
    pincode:         rawLoc?.pincode      || '',
    lat:             (rawLoc?.lat !== undefined && rawLoc?.lat !== null && rawLoc?.lat !== '' && Number.isFinite(Number(rawLoc.lat))) ? Number(rawLoc.lat) : undefined,
    lng:             (rawLoc?.lng !== undefined && rawLoc?.lng !== null && rawLoc?.lng !== '' && Number.isFinite(Number(rawLoc.lng))) ? Number(rawLoc.lng) : undefined,
    stateId:         OID(rawLoc?.stateId) ? rawLoc.stateId : null,
    stateName:       rawLoc?.stateName || null,
    districtId:      OID(rawLoc?.districtId) ? rawLoc.districtId : null,
    districtName:    rawLoc?.districtName || null,
    subDistrictId:   OID(rawLoc?.subDistrictId) ? rawLoc.subDistrictId : null,
    subDistrictName: rawLoc?.subDistrictName || null
  };

  try {
    const cityNorm = normGeo(out.city);
    const stateNorm = normGeo(out.stateName || out.state);

    // 1. Resolve from city name against SubDistrict / District catalog if IDs were not passed
    if (!out.districtId && cityNorm) {
      const subMatches = await SubDistrict.find({ nameNormalized: cityNorm, isActive: { $ne: false } })
        .select('_id name districtId districtName stateId stateName').lean();
      const sub = (stateNorm ? subMatches.find(s => normGeo(s.stateName) === stateNorm) : null) || subMatches[0];
      if (sub) {
        out.subDistrictId   = out.subDistrictId || sub._id;
        out.subDistrictName = out.subDistrictName || sub.name;
        out.districtId      = out.districtId || sub.districtId || null;
        out.districtName    = out.districtName || sub.districtName || null;
        out.stateId         = out.stateId || sub.stateId || null;
        out.stateName       = out.stateName || sub.stateName || null;
      } else {
        const distMatches = await District.find({ nameNormalized: cityNorm, isActive: { $ne: false } })
          .select('_id name stateId stateName').lean();
        const dist = (stateNorm ? distMatches.find(d => normGeo(d.stateName) === stateNorm) : null) || distMatches[0];
        if (dist) {
          out.districtId   = dist._id;
          out.districtName = out.districtName || dist.name;
          out.stateId      = out.stateId || dist.stateId || null;
          out.stateName    = out.stateName || dist.stateName || null;
        }
      }
    }

    // 2. Fallback to farmer's registered geographic scope when request location matches or lacks district
    if (!out.districtId && farmerId) {
      const f = await User.findById(farmerId)
        .select('stateId stateName districtId districtName subDistrictId subDistrictName').lean();
      if (f?.districtId) {
        const matchesFarmerCity = !cityNorm || [f.districtName, f.subDistrictName].some(n => normGeo(n) === cityNorm);
        if (matchesFarmerCity) {
          out.stateId         = out.stateId || f.stateId || null;
          out.stateName       = out.stateName || f.stateName || null;
          out.districtId      = f.districtId;
          out.districtName    = out.districtName || f.districtName || null;
          out.subDistrictId   = out.subDistrictId || f.subDistrictId || null;
          out.subDistrictName = out.subDistrictName || f.subDistrictName || null;
        }
      }
    }
  } catch (geoErr) {
    console.warn('[resolveLocationHierarchy] skipped:', geoErr.message);
  }

  return out;
}

/**
 * Missing-GPS administrative fallback:
 * Matches workers/leaders in the same Sub-district (highest priority) OR another Sub-district
 * in the same District, so neighboring sub-districts can fulfill when local sub-district is empty.
 */
function matchesAdminAreaFallback(worker, requestLocation = {}) {
  if (worker?.districtId && requestLocation?.districtId) {
    if (worker.stateId && requestLocation.stateId && String(worker.stateId) !== String(requestLocation.stateId)) {
      return { match: false, sameSubDistrict: false };
    }
    if (String(worker.districtId) !== String(requestLocation.districtId)) {
      return { match: false, sameSubDistrict: false };
    }
    const sameSubDistrict = Boolean(
      worker.subDistrictId && requestLocation.subDistrictId &&
      String(worker.subDistrictId) === String(requestLocation.subDistrictId)
    );
    return { match: true, sameSubDistrict };
  }

  const wState = normGeo(worker?.stateName || worker?.address?.state);
  const fState = normGeo(requestLocation?.stateName || requestLocation?.state);
  if (wState && fState && wState !== fState) {
    return { match: false, sameSubDistrict: false };
  }

  const wDistrict = normGeo(worker?.districtName);
  const wCity     = normGeo(worker?.address?.city);
  const wSub      = normGeo(worker?.subDistrictName);

  const fDistrict = normGeo(requestLocation?.districtName);
  const fCity     = normGeo(requestLocation?.city);
  const fSub      = normGeo(requestLocation?.subDistrictName);
  const fAddr     = normGeo(requestLocation?.addressLine1);

  const sameSubDistrict = Boolean(
    wSub && ((fSub && wSub === fSub) || (fCity && wSub === fCity) || (fAddr && fAddr.includes(wSub)))
  );

  let sameDistrict = false;
  if (wDistrict && fDistrict) {
    sameDistrict = wDistrict === fDistrict;
  } else if (wDistrict && fCity) {
    sameDistrict = wDistrict === fCity || sameSubDistrict;
  } else if (wCity && (fDistrict || fCity)) {
    sameDistrict = wCity === (fDistrict || fCity) || sameSubDistrict;
  }

  return { match: sameDistrict || sameSubDistrict, sameSubDistrict };
}

/** Load Admin settings from DB; never returns hardcoded defaults */
const loadAdminSettings = async () => {
  let settings = await Settings.findOne({ type: 'global' });
  if (!settings) {
    settings = await Settings.create({ type: 'global' });
  }
  return {
    teamLeaderPriorityMinutes:   Math.min(30, Math.max(1, Number(settings.teamLeaderPriorityMinutes) || 5)),
    teamLeaderWave1RadiusKm:     Math.min(500, Math.max(1, Number(settings.teamLeaderWave1RadiusKm) || 5)),
    teamLeaderWaveDelaySeconds:  Math.min(600, Math.max(0, Number(settings.teamLeaderWaveDelaySeconds ?? 60))),
    workerSearchRadiusKm:        settings.workerSearchRadiusKm        ?? 50  // 50km default for rural India
  };
};

// ─── DAILY Conflict Engine ─────────────────────────────────────────────────────
/**
 * Check if a worker has an active DAILY booking that overlaps with the requested date range.
 *
 * DAILY conflict rule: existingStartDate <= requestedEndDate AND existingEndDate >= requestedStartDate
 * This is DATE-range overlap, NOT time overlap.
 *
 * @param {string|ObjectId} workerId
 * @param {Date} requestedStartDate  - DAILY start date
 * @param {Date} requestedEndDate    - DAILY end date (= startDate + numberOfDays - 1)
 * @param {string|ObjectId} [excludeRequestId=null]
 * @returns {Promise<boolean>}
 */
const hasDailyConflict = async (workerId, requestedStartDate, requestedEndDate, excludeRequestId = null, opts = {}) => {
  try {
    // Fail CLOSED (see hasTimeConflict)
    if (!workerId || !requestedStartDate || !requestedEndDate) {
      console.warn(`[hasDailyConflict] Incomplete parameters`);
      return true;
    }

    const rStart = new Date(requestedStartDate);
    const rEnd   = new Date(requestedEndDate);
    if (isNaN(rStart.getTime()) || isNaN(rEnd.getTime())) {
      console.warn(`[hasDailyConflict] Invalid date range`);
      return true;
    }

    const workerObjId = (typeof workerId === 'string' && mongoose.Types.ObjectId.isValid(workerId))
      ? new mongoose.Types.ObjectId(workerId)
      : workerId;

    const excludeObjId = (excludeRequestId && typeof excludeRequestId === 'string' && mongoose.Types.ObjectId.isValid(excludeRequestId))
      ? new mongoose.Types.ObjectId(excludeRequestId)
      : excludeRequestId;

    // Active DAILY statuses that block new bookings
    // (in_progress / partially_completed MUST block: a worker mid-way through a multi-day job is not free)
    const activeStatuses = opts.committedOnly
      ? ['confirmed', 'in_progress', 'partially_completed']
      : ['accepted', 'awaiting_farmer_confirmation', 'confirmed', 'in_progress', 'partially_completed', 'matching', 'pending'];

    // Match both ObjectId and string representation to prevent BSON type mismatch
    const workerIdVariants = [workerObjId, String(workerObjId)];

    // Check WorkerBookingRequest (DAILY) for date-range overlap
    const reqQuery = {
      bookingType:  'DAILY',
      status:       { $in: activeStatuses },
      startDate:    { $lte: rEnd },    // existingStart <= requestedEnd
      endDate:      { $gte: rStart },  // existingEnd   >= requestedStart
      $or: opts.committedOnly
        ? [{ finalWorkers: { $in: workerIdVariants } }]
        : [
            { selectedWorkerIds: { $in: workerIdVariants } },
            { finalWorkers:      { $in: workerIdVariants } },
            // accepted-but-not-hired workers hold the dates only until the farmer has chosen (see the hourly check)
            { status: { $in: ['accepted', 'awaiting_farmer_confirmation', 'matching', 'pending'] }, dispatchedTo: { $elemMatch: { workerId: { $in: workerIdVariants }, status: 'accepted' } } }
          ]
    };
    if (excludeObjId) reqQuery._id = { $ne: excludeObjId };

    const conflictingRequest = await WorkerBookingRequest.findOne(reqQuery).select('_id startDate endDate status').lean();
    if (conflictingRequest) {
      console.log(`[DAILY CONFLICT] Worker ${workerId} has conflicting DAILY booking (requestId: ${conflictingRequest._id}) ` +
        `dates ${conflictingRequest.startDate?.toISOString?.()?.slice(0,10)} - ${conflictingRequest.endDate?.toISOString?.()?.slice(0,10)}`);
      return true;
    }

    // Check IndWorkerAssignment (DAILY confirmed) for date-range overlap
    const parentQuery = {
      bookingType: 'DAILY',
      status:      { $in: ['confirmed', 'in_progress', 'partially_completed'] },
      startDate:   { $lte: rEnd },
      endDate:     { $gte: rStart }
    };
    if (excludeObjId) parentQuery._id = { $ne: excludeObjId };
    const parentRequests = await WorkerBookingRequest.find(parentQuery).select('_id').lean();

    if (parentRequests.length > 0) {
      const parentIds = parentRequests.map(r => r._id);
      const conflictingAssignment = await IndWorkerAssignment.findOne({
        workerId:         { $in: workerIdVariants },
        bookingType:      'DAILY',
        assignmentStatus: { $nin: ['CANCELLED', 'REPLACED'] },
        parentRequestId:  { $in: parentIds }
      }).select('_id').lean();

      if (conflictingAssignment) {
        console.log(`[DAILY CONFLICT] Worker ${workerId} has overlapping DAILY assignment ${conflictingAssignment._id}`);
        return true;
      }
    }

    // Direct check on IndWorkerAssignment with populated parent request to catch any date window overlap
    const directAssignments = await IndWorkerAssignment.find({
      workerId: { $in: workerIdVariants },
      bookingType: 'DAILY',
      assignmentStatus: { $nin: ['CANCELLED', 'REPLACED'] },
      ...(excludeObjId ? { parentRequestId: { $ne: excludeObjId } } : {})
    }).populate('parentRequestId', 'startDate endDate status').select('parentRequestId').lean();

    for (const da of directAssignments) {
      const p = da.parentRequestId;
      if (p && p.startDate && p.endDate) {
        const pStart = new Date(p.startDate);
        const pEnd = new Date(p.endDate);
        if (pStart <= rEnd && pEnd >= rStart && ['confirmed', 'in_progress', 'partially_completed'].includes(p.status)) {
          console.log(`[DAILY CONFLICT DIRECT] Worker ${workerId} has direct overlapping assignment ${da._id} via parent ${p._id}`);
          return true;
        }
      }
    }

    return false;
  } catch (err) {
    console.error(`[hasDailyConflict ERROR] Worker ${workerId}:`, err);
    throw err;
  }
};


/** Normalize skills: lowercase, trim, deduplicate */
const normalizeSkills = (skills) => {
  if (!Array.isArray(skills)) return [];
  return [...new Set(
    skills
      .map(s => (typeof s === 'string' ? s.trim().toLowerCase() : ''))
      .filter(Boolean)
  )];
};

/**
 * Work types workers saved under older names. A request for one also reaches workers who saved the old name,
 * so unifying the lists never makes an existing worker miss requests.
 */
const SKILL_SYNONYMS = {
  'tractor operation': ['drive tractor', 'tractor driving'],
  'land preparation': ['ploughing', 'plowing'],
  'sowing': ['sowing / seeding'],
  'harvesting': ['harvesting (crop cutting)', 'drive harvester'],
  'pesticide spraying': ['crop spraying'],
  'loading & unloading': ['loading / unloading'],
  'general farm labour': ['general farm helper']
};
const expandSkillSynonyms = (skills) => {
  if (!Array.isArray(skills)) return skills;
  // the admin-managed categories carry their own aliases (renamed categories, older names); the fixed table above stays as a safety net
  const managed = require('../../services/workCategoryService').getAliasMap();
  const out = [];
  skills.forEach((s) => {
    const key = String(s).trim().toLowerCase();
    out.push(s);
    (SKILL_SYNONYMS[key] || []).forEach((alt) => out.push(alt));
    (managed[key] || []).forEach((alt) => out.push(alt));
  });
  return [...new Set(out)];
};

/**
 * Check if worker skills match required skills.
 * If worker has 'ALL' (case-insensitive), it matches any required skills!
 * Otherwise, if requiredSkills is empty or any required skill matches worker skills / service categories, it matches.
 */
const isWorkerSkillMatch = (workerSkills = [], requiredSkills = [], workerCategories = []) => {
  if (!requiredSkills || requiredSkills.length === 0) return true;
  requiredSkills = expandSkillSynonyms(requiredSkills);
  const wSkills = Array.isArray(workerSkills) ? workerSkills.map(s => String(s).trim().toLowerCase()) : [];
  if (wSkills.includes('all')) return true;

  const wCats = Array.isArray(workerCategories) ? workerCategories.map(c => String(c).trim().toLowerCase()) : [];
  const reqNormalized = requiredSkills.map(s => String(s).trim().toLowerCase()).filter(Boolean);

  if (reqNormalized.length === 0) return true;

  for (const req of reqNormalized) {
    const matched = wSkills.some(ws => ws === req || ws.includes(req) || req.includes(ws)) ||
                    wCats.some(wc => wc === req || wc.includes(req) || req.includes(wc));
    if (matched) return true;
  }
  return false;
};



const validateRequestPayload = (body) => {
  const {
    workCategory, workTitle, workDescription,
    requiredSkills, requiredWorkers,
    scheduledDate, startTime, endTime, rateUnit,
    location, minRate, maxRate
  } = body;

  const errors = [];

  if (!workTitle || workTitle.trim().length < 3)
    errors.push('Work title must be at least 3 characters.');
  if (!workDescription || workDescription.trim().length < 10)
    errors.push('Work description must be at least 10 characters.');

  const workerQty = parseInt(requiredWorkers, 10);
  if (!requiredWorkers || isNaN(workerQty) || workerQty < 1 || !Number.isInteger(workerQty))
    errors.push('Required workers must be a positive integer.');

  if (!scheduledDate)
    errors.push('Scheduled date is required.');
  else {
    const d = new Date(scheduledDate);
    if (isNaN(d.getTime())) errors.push('Invalid scheduled date.');
    else {
      const todayIst = getIstDateString(new Date());
      const scheduledIst = getIstDateString(d);
      if (scheduledIst < todayIst) {
        errors.push('Scheduled date cannot be in the past.');
      }
    }
  }

  if (!startTime || !/^\d{2}:\d{2}$/.test(startTime))
    errors.push('Start time must be in HH:mm format.');
  if (!endTime || !/^\d{2}:\d{2}$/.test(endTime))
    errors.push('End time must be in HH:mm format.');
  if (startTime && endTime && toMins(endTime) === toMins(startTime))
    errors.push('End time cannot be the same as start time.');

  // Validate that start time is not in the past if scheduled for today (IST)
  if (scheduledDate && startTime && /^\d{2}:\d{2}$/.test(startTime)) {
    const todayIst = getIstDateString(new Date());
    const scheduledIst = getIstDateString(scheduledDate);
    if (scheduledIst === todayIst) {
      const now = new Date();
      const nowParts = new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).formatToParts(now);
      const currentIstHour = parseInt(nowParts.find(p => p.type === 'hour')?.value || '0', 10) % 24;
      const currentIstMinute = parseInt(nowParts.find(p => p.type === 'minute')?.value || '0', 10);
      const currentIstMins = currentIstHour * 60 + currentIstMinute;

      const [sh, sm] = startTime.split(':').map(Number);
      const startMins = sh * 60 + (sm || 0);
      if (startMins <= currentIstMins) {
        errors.push('Start time has already passed for today. Please select an upcoming time.');
      }
    }
  }

  if (!location || (!location.city && !location.addressLine1))
    errors.push('Work location (city or address) is required.');

  // Validate rates
  const min = Number(minRate);
  const max = Number(maxRate);
  if (!minRate && !maxRate) {
    errors.push('Budget/rate is required.');
  } else {
    if (isNaN(min) || !isFinite(min) || min <= 0)
      errors.push('Minimum rate must be a positive finite number.');
    if (maxRate !== undefined && maxRate !== null && maxRate !== '') {
      if (isNaN(max) || !isFinite(max) || max <= 0)
        errors.push('Maximum rate must be a positive finite number.');
      if (min > max)
        errors.push('Minimum rate cannot exceed maximum rate.');
    }
  }

  return errors;
};

// ─── DAILY Request Payload Validator ──────────────────────────────────────────
/**
 * Validate DAILY booking payload.
 * DAILY: uses startDate + numberOfDays + endDate (backend computes endDate).
 * Does NOT require startTime/endTime (DAILY has no hourly timer).
 */
const validateDailyRequestPayload = (body) => {
  const {
    workTitle, workDescription, requiredWorkers,
    startDate, numberOfDays, location,
    minDailyRate, maxDailyRate
  } = body;

  const errors = [];

  if (!workTitle || workTitle.trim().length < 3)
    errors.push('Work title must be at least 3 characters.');
  if (!workDescription || workDescription.trim().length < 10)
    errors.push('Work description must be at least 10 characters.');

  const workerQty = parseInt(requiredWorkers, 10);
  if (!requiredWorkers || isNaN(workerQty) || workerQty < 1)
    errors.push('Required workers must be a positive integer.');

  // startDate validation
  if (!startDate)
    errors.push('Start date is required for DAILY booking.');
  else {
    const d = new Date(startDate);
    if (isNaN(d.getTime()))   errors.push('Invalid start date.');
    else {
      const todayIst = getIstDateString(new Date());
      const startIst = getIstDateString(d);
      if (startIst < todayIst) {
        errors.push('Start date cannot be in the past.');
      }
    }
  }

  // numberOfDays validation
  const numDays = parseInt(numberOfDays, 10);
  if (!numberOfDays || isNaN(numDays) || numDays < 1)
    errors.push('Number of days must be at least 1.');
  if (numDays > 365)
    errors.push('Number of days cannot exceed 365.');

  if (!location || (!location.city && !location.addressLine1))
    errors.push('Work location (city or address) is required.');

  // daily reporting time (HH:mm) — optional for older clients, validated when sent
  if (body.reportingTime !== undefined && body.reportingTime !== null && body.reportingTime !== '') {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(body.reportingTime))) {
      errors.push('Reporting time must be in HH:mm format.');
    } else if (startDate) {
      const todayIst = getIstDateString(new Date());
      const startIst = getIstDateString(startDate);
      if (startIst === todayIst) {
        const now = new Date();
        const nowParts = new Intl.DateTimeFormat('en-IN', {
          timeZone: 'Asia/Kolkata',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false
        }).formatToParts(now);
        const currentIstHour = parseInt(nowParts.find(p => p.type === 'hour')?.value || '0', 10) % 24;
        const currentIstMinute = parseInt(nowParts.find(p => p.type === 'minute')?.value || '0', 10);
        const currentIstMins = currentIstHour * 60 + currentIstMinute;

        const [rh, rm] = String(body.reportingTime).split(':').map(Number);
        const repMins = rh * 60 + (rm || 0);
        if (repMins <= currentIstMins) {
          errors.push('Reporting time for today has already passed. Please select an upcoming time or tomorrow.');
        }
      }
    }
  }

  // Rate validation for DAILY
  const minD = Number(minDailyRate);
  const maxD = Number(maxDailyRate);
  if (!minDailyRate && !maxDailyRate)
    errors.push('Daily rate budget is required (minDailyRate or maxDailyRate).');
  else {
    if (isNaN(minD) || !isFinite(minD) || minD <= 0)
      errors.push('Minimum daily rate must be a positive finite number.');
    if (maxDailyRate !== undefined && maxDailyRate !== null && maxDailyRate !== '') {
      if (isNaN(maxD) || !isFinite(maxD) || maxD <= 0)
        errors.push('Maximum daily rate must be a positive finite number.');
      if (minD > maxD)
        errors.push('Minimum daily rate cannot exceed maximum daily rate.');
    }
  }

  return errors;
};

// ─── THEKA (Contract/Task) Request Payload Validator ──────────────────────────
/**
 * Validate THEKA booking payload.
 * THEKA: fixed task contract (e.g. fill trolley, harvest patch) with scheduled date,
 * arrival/start time, and lump-sum/contract rate.
 */
const validateThekaRequestPayload = (body) => {
  const {
    workTitle, workDescription, requiredWorkers,
    scheduledDate, startTime, location, minRate, maxRate
  } = body;

  const errors = [];

  if (!workTitle || workTitle.trim().length < 3)
    errors.push('Work title must be at least 3 characters.');
  if (!workDescription || workDescription.trim().length < 10)
    errors.push('Work description must be at least 10 characters.');

  const workerQty = parseInt(requiredWorkers, 10);
  if (!requiredWorkers || isNaN(workerQty) || workerQty < 1 || !Number.isInteger(workerQty))
    errors.push('Required workers must be a positive integer.');

  if (!scheduledDate)
    errors.push('Scheduled date is required for THEKA contract booking.');
  else {
    const d = new Date(scheduledDate);
    if (isNaN(d.getTime())) errors.push('Invalid scheduled date.');
    else {
      const todayIst = getIstDateString(new Date());
      const scheduledIst = getIstDateString(d);
      if (scheduledIst < todayIst) {
        errors.push('Scheduled date cannot be in the past.');
      }
    }
  }

  if (startTime && !/^\d{2}:\d{2}$/.test(startTime)) {
    errors.push('Start time must be in HH:mm format.');
  }

  if (!location || (!location.city && !location.addressLine1))
    errors.push('Work location (city or address) is required.');

  const min = Number(minRate);
  const max = Number(maxRate);
  if (!minRate && !maxRate) {
    errors.push('Theka contract rate/budget is required.');
  } else {
    if (isNaN(min) || !isFinite(min) || min <= 0)
      errors.push('Minimum contract rate must be a positive number.');
    if (maxRate !== undefined && maxRate !== null && maxRate !== '') {
      if (isNaN(max) || !isFinite(max) || max <= 0)
        errors.push('Maximum contract rate must be a positive number.');
      if (min > max)
        errors.push('Minimum contract rate cannot exceed maximum contract rate.');
    }
  }

  return errors;
};

// ─── Controller: createFarmerRequest ──────────────────────────────────────────

/**
 * POST /api/user/farmer-worker-request
 * Farmer submits a job requirement. Backend auto-routes to Independent or Team Leader flow.
 * Supports HOURLY, DAILY, and THEKA (fixed task contract).
 */
exports.createFarmerRequest = async (req, res) => {
  try {
    const farmerId = req.user._id; // always from auth token

    // Detect booking type: THEKA, DAILY, or HOURLY
    // Frontend hint is accepted but backend validates the type's required fields.
    const rawBookingType = (req.body.bookingType || '').toUpperCase();
    const isTheka = rawBookingType === 'THEKA';
    const isDaily = !isTheka && (rawBookingType === 'DAILY' || (req.body.startDate && req.body.numberOfDays && !req.body.scheduledDate));
    const bookingType = isTheka ? 'THEKA' : (isDaily ? 'DAILY' : 'HOURLY');

    // THEKA priced as ONE total for the whole task: each worker's figure is an equal share of it (shown to workers,
    // and what the per-worker checks below see). The exact split is made when the farmer confirms the workers.
    let contractTotal = null;
    if (isTheka && req.body.contractTotal !== undefined && req.body.contractTotal !== null && req.body.contractTotal !== '') {
      contractTotal = Math.round(Number(req.body.contractTotal) * 100) / 100;
      const crew = parseInt(req.body.requiredWorkers, 10);
      if (!Number.isFinite(contractTotal) || contractTotal <= 0) {
        return res.status(400).json({ success: false, message: 'Enter the total price for the whole task.' });
      }
      if (contractTotal > 2000000) {
        return res.status(400).json({ success: false, message: 'The total price cannot exceed ₹20,00,000.' });
      }
      if (Number.isInteger(crew) && crew > 0) {
        const share = Math.floor((contractTotal * 100) / crew) / 100;
        if (!(share > 0)) return res.status(400).json({ success: false, message: 'The total price is too small for this many workers.' });
        req.body.minRate = share;
        req.body.maxRate = share;
      }
    }

    const {
      workCategory, workTitle, workDescription,
      requiredSkills, additionalInstructions,
      requiredWorkers,
      // HOURLY & THEKA fields
      scheduledDate, startTime, endTime, rateUnit,
      minRate, maxRate,
      // DAILY fields
      startDate, numberOfDays,
      minDailyRate, maxDailyRate,
      // common
      location
    } = req.body;

    // ── Validate per bookingType ─────────────────────────────────────────────
    const errors = isTheka
      ? validateThekaRequestPayload(req.body)
      : (isDaily ? validateDailyRequestPayload(req.body) : validateRequestPayload(req.body));
    if (errors.length) {
      return res.status(400).json({ success: false, message: errors[0], errors });
    }

    const workerQty    = parseInt(requiredWorkers, 10);
    const normalSkills = normalizeSkills(requiredSkills);

    // Sanity bounds (the validators only check "positive"): no absurd crews, rates or durations.
    const MAX_CREW = 200, MAX_RATE = 100000, MAX_DAYS = 90;
    if (workerQty > MAX_CREW) {
      return res.status(400).json({ success: false, message: `Required workers cannot exceed ${MAX_CREW}.` });
    }
    const rateInputs = isDaily ? [minDailyRate, maxDailyRate] : [minRate, maxRate];
    if (rateInputs.some(r => r !== undefined && r !== null && r !== '' && Number(r) > MAX_RATE)) {
      return res.status(400).json({ success: false, message: `Rates cannot exceed ₹${MAX_RATE}.` });
    }
    if (isDaily && parseInt(numberOfDays, 10) > MAX_DAYS) {
      return res.status(400).json({ success: false, message: `A booking cannot exceed ${MAX_DAYS} days.` });
    }
    const wantedWorkerId = req.body.targetedWorkerId || req.body.workerId;
    if (wantedWorkerId) {
      if (workerQty > 1) {
        return res.status(400).json({ success: false, message: 'Direct worker hire supports 1 worker. Use an open request to hire multiple workers.' });
      }
      const target = OID(wantedWorkerId)
        ? await Worker.findById(wantedWorkerId).select('isActive isRestricted approvalStatus')
        : null;
      if (!target || target.isActive === false || target.isRestricted === true || ['rejected', 'suspended'].includes(target.approvalStatus) || await hasOverdueUnclosedWork(wantedWorkerId)) {
        return res.status(400).json({ success: false, message: 'The selected worker is not available.' });
      }
    }

    // ── Load Admin settings ────────────────────────────────────────────────
    const adminSettings = await loadAdminSettings();
    const {
      teamLeaderPriorityMinutes,
      teamLeaderWave1RadiusKm,
      teamLeaderWaveDelaySeconds,
      workerSearchRadiusKm
    } = adminSettings;

    // ── Routing decision (backend only) ────────────────────────────────────
    // One simple rule (no admin switch): 2 or more workers always go to Team Leaders first
    const useTeamLeader = !wantedWorkerId && workerQty >= 2;
    const requestType = useTeamLeader
      ? 'team_leader'
      : 'independent_broadcast';

    // ── HOURLY duplicate guard ────────────────────────────────────────────
    if (bookingType === 'HOURLY') {
      const scheduledDateObj = new Date(scheduledDate);
      const dateStart = new Date(scheduledDateObj); dateStart.setHours(0, 0, 0, 0);
      const dateEnd   = new Date(dateStart);         dateEnd.setHours(23, 59, 59, 999);

      const existingActive = await WorkerBookingRequest.findOne({
        farmerId,
        bookingType:   'HOURLY',
        requestType:   'independent_broadcast',
        scheduledDate: { $gte: dateStart, $lte: dateEnd },
        startTime,
        status: { $in: ['pending', 'matching', 'awaiting_farmer_confirmation'] },
        expiresAt: { $gt: new Date() }
      });
      if (existingActive) {
        return res.status(409).json({
          success: false,
          message: 'You already have an active HOURLY worker request for this date and time.'
        });
      }
    }

    // ── DAILY duplicate guard ─────────────────────────────────────────────
    if (isDaily) {
      const sDate = new Date(startDate);
      const numD  = parseInt(numberOfDays, 10);
      const eDate = new Date(sDate);
      eDate.setDate(eDate.getDate() + numD - 1);
      eDate.setHours(23, 59, 59, 999);

      const existingDaily = await WorkerBookingRequest.findOne({
        farmerId,
        bookingType: 'DAILY',
        startDate:   { $lte: eDate },
        endDate:     { $gte: sDate },
        status: { $in: ['pending', 'matching', 'awaiting_farmer_confirmation'] },
        expiresAt: { $gt: new Date() }
      });
      if (existingDaily) {
        return res.status(409).json({
          success: false,
          message: 'You already have an active DAILY worker request overlapping these dates.'
        });
      }
    }

    // ── Compute expiresAt with smart clamping ─────────────────────────────────
    // BUG FIX: The accept-window TTL must NEVER expire before the scheduled job starts.
    // Example: farmer posts at 13:31 with a 30-min window → TTL = 14:01.
    //          But if the job is at 14:15, the request silently expires at 14:01 before
    //          workers can respond, leaving dispatchedTo=[] and status='expired'.
    // Fix: expiresAt = max(now + acceptWindowMs, scheduledJobStart - admin cut-off), capped by the admin's longest
    //      search, never below the minimum wait (and at least 5 min).
    const acceptWindowMs = await getAcceptWindowMs();
    const ttlExpiry = new Date(Date.now() + acceptWindowMs);

    // Compute the scheduled job start time as a Date (HOURLY: scheduledDate + startTime, DAILY: startDate 00:00 IST, THEKA: scheduledDate + startTime)
    let scheduledJobStart = null;
    if (!isDaily && scheduledDate) {
      try {
        const istDate = getIstDateString(new Date(scheduledDate));
        const sTime = startTime || '08:00';
        if (istDate) scheduledJobStart = new Date(`${istDate}T${sTime}:00+05:30`);
      } catch (_) {}
    } else if (isDaily && startDate) {
      try {
        const istDate = getIstDateString(new Date(startDate));
        if (istDate) scheduledJobStart = new Date(`${istDate}T00:00:00+05:30`);
      } catch (_) {}
    }

    // Search until the admin's cut-off before the job (default 3 h, so the farmer can still arrange someone else),
    // optionally capped by a longest search time, and never shorter than the minimum wait. At that time a request
    // nobody accepted is closed and the farmer is told once (workerBookingExpiryService).
    const searchRules = await getSearchCloseRules();
    let requestExpiresAt = ttlExpiry;
    if (scheduledJobStart && !isNaN(scheduledJobStart.getTime())) {
      const closeBeforeJob = new Date(scheduledJobStart.getTime() - searchRules.closeBeforeJobMs);
      if (closeBeforeJob > requestExpiresAt) requestExpiresAt = closeBeforeJob;
    }
    if (searchRules.maxSearchMs > 0) {
      const cap = new Date(Date.now() + searchRules.maxSearchMs);
      if (cap < requestExpiresAt) requestExpiresAt = cap;
    }
    if (requestExpiresAt < ttlExpiry) requestExpiresAt = ttlExpiry; // the minimum wait always applies
    const floorExpiry = new Date(Date.now() + 5 * 60 * 1000);
    if (requestExpiresAt < floorExpiry) requestExpiresAt = floorExpiry;
    console.log(`[createFarmerRequest] expiresAt: ${requestExpiresAt.toISOString()} | ttlExpiry: ${ttlExpiry.toISOString()} | scheduledJobStart: ${scheduledJobStart?.toISOString() || 'N/A'}`);

    const resolvedLocation = await resolveLocationHierarchy(location, farmerId);

    // ── Build request document ─────────────────────────────────────────────
    let requestDoc = {
      farmerId,
      bookingType,
      workCategory:    workCategory?.trim() || '',
      workTitle:       workTitle.trim(),
      workDescription: workDescription.trim(),
      requiredSkills:  normalSkills,
      additionalInstructions: additionalInstructions?.trim() || '',
      requiredWorkers: workerQty,
      location: resolvedLocation,
      requestType,
      bookingMode: useTeamLeader ? 'TEAM_LEADER' : 'INDEPENDENT_WORKERS',
      routingSnapshot: {
        teamLeaderPriorityMinutes,
        teamLeaderWave1RadiusKm,
        teamLeaderWaveDelaySeconds,
        workerSearchRadiusKm
      },
      addOnOfRequestId: req.body.addOnOfRequestId || null,
      excludeWorkerIds: Array.isArray(req.body.excludeWorkerIds) ? req.body.excludeWorkerIds : [],
      shiftDurationHours: Number(req.body.shiftDurationHours) || 9,
      breakDurationHours: Number(req.body.breakDurationHours) || 1,
      workDurationHours:  Number(req.body.workDurationHours) || 8,
      status: 'matching',
      expiresAt: requestExpiresAt
    };

    const targetedWorkerId = req.body.targetedWorkerId || req.body.workerId;
    if (targetedWorkerId) {
      requestDoc.workerId = targetedWorkerId;
      requestDoc.dispatchedTo = [{ workerId: targetedWorkerId, status: 'pending' }];
      requestDoc.status = 'pending';
    }

    if (isTheka) {
      const scheduledDateObj = new Date(scheduledDate);
      const effMinRate = Number(minRate) || 0;
      const effMaxRate = maxRate ? Number(maxRate) : effMinRate;
      const sTime = startTime || '08:00';
      const eTime = endTime || '18:00';

      Object.assign(requestDoc, {
        rateUnit:          'theka',
        contractTotal,
        durationMinutes:   480,
        scheduledDate:     scheduledDateObj,
        startTime:         sTime,
        endTime:           eTime,
        minRate:           effMinRate,
        maxRate:           effMaxRate,
        farmerOfferedRate: effMinRate
      });
    } else if (isDaily) {
      const sDate  = new Date(startDate);
      const numD   = parseInt(numberOfDays, 10);
      const eDate  = new Date(sDate);
      eDate.setDate(eDate.getDate() + numD - 1);
      eDate.setHours(23, 59, 59, 999);
      const effMinDailyRate = Number(minDailyRate) || 0;
      const effMaxDailyRate = maxDailyRate ? Number(maxDailyRate) : effMinDailyRate;
      Object.assign(requestDoc, {
        rateUnit:     'daily',
        startDate:    sDate,
        endDate:      eDate,
        numberOfDays: numD,
        reportingTime: req.body.reportingTime ? String(req.body.reportingTime) : '09:00',
        minDailyRate: effMinDailyRate,
        maxDailyRate: effMaxDailyRate,
        minRate:      effMinDailyRate,
        maxRate:      effMaxDailyRate
      });
    } else {
      const scheduledDateObj = new Date(scheduledDate);
      const effMinRate = Number(minRate) || 0;
      const effMaxRate = maxRate ? Number(maxRate) : effMinRate;

      let calcDurationMinutes = 60;
      if (req.body.durationMinutes && Number(req.body.durationMinutes) > 0) {
        calcDurationMinutes = Math.max(15, Math.round(Number(req.body.durationMinutes)));
      } else if (startTime && endTime) {
        const [sH, sM] = startTime.split(':').map(Number);
        const [eH, eM] = endTime.split(':').map(Number);
        if (!isNaN(sH) && !isNaN(eH)) {
          let diffMinutes = (eH * 60 + (eM || 0)) - (sH * 60 + (sM || 0));
          if (diffMinutes < 0) diffMinutes += 24 * 60;
          if (diffMinutes > 0) calcDurationMinutes = diffMinutes;
        }
      }

      Object.assign(requestDoc, {
        rateUnit:          'hourly',
        durationMinutes:   calcDurationMinutes,
        scheduledDate:     scheduledDateObj,
        startTime,
        endTime,
        minRate:           effMinRate,
        maxRate:           effMaxRate,
        farmerOfferedRate: effMinRate
      });
    }

    // Server-Side Scheduled Window Expiry:
    // A booking must never expire after its scheduled window has elapsed!
    const scheduledEnd = getBookingScheduledExpiry(requestDoc);
    if (scheduledEnd.getTime() <= Date.now()) {
      return res.status(400).json({
        success: false,
        message: 'Cannot create a booking request for a scheduled time window that has already passed.'
      });
    }
    // Snapshot active financial settings so estimates reflect admin configurations from creation
    const finSettings = await getWorkerFinancialSettings();
    requestDoc.financialSnapshot = {
      platformChargeRate: Number(finSettings.workerPlatformChargePercentage) || 0,
      commissionRate: Number(finSettings.workerCommissionPercentage) || 0,
      currency: 'INR',
      createdAt: new Date()
    };

    const newRequest = await WorkerBookingRequest.create(requestDoc);

    if (targetedWorkerId) {
      const targetedWorker = await Worker.findById(targetedWorkerId);
      if (targetedWorker) {
        let farmerName = 'Farmer';
        try {
          const f = await User.findById(farmerId).select('name').lean();
          if (f?.name) farmerName = f.name;
        } catch (_) {}
        await dispatchWave(newRequest, [targetedWorker], farmerName, false);
      }
    } else if (requestType === 'independent_broadcast') {
      if (isDaily) {
        await dispatchToIndependentWorkersForDaily({
          request: newRequest,
          requiredSkills: normalSkills,
          startDate: new Date(newRequest.startDate),
          endDate:   new Date(newRequest.endDate),
          workerLocation: newRequest.location,
          radiusKm: workerSearchRadiusKm,
          excludeWorkerIds: newRequest.excludeWorkerIds
        });
      } else {
        await dispatchToIndependentWorkers({
          request: newRequest,
          requiredSkills: normalSkills,
          scheduledDate: new Date(newRequest.scheduledDate),
          startTime: newRequest.startTime,
          endTime:   newRequest.endTime,
          workerLocation: newRequest.location,
          radiusKm: workerSearchRadiusKm,
          excludeWorkerIds: newRequest.excludeWorkerIds
        });
      }
    } else {
      await dispatchToTeamLeaders({
        request: newRequest,
        requiredSkills: normalSkills,
        requiredWorkers: workerQty,
        scheduledDate: newRequest.scheduledDate ? new Date(newRequest.scheduledDate) : null,
        startTime: newRequest.startTime,
        endTime:   newRequest.endTime,
        workerLocation: newRequest.location,
        radiusKm: workerSearchRadiusKm,
        priorityMinutes: teamLeaderPriorityMinutes,
        wave1RadiusKm: teamLeaderWave1RadiusKm,
        waveDelaySeconds: teamLeaderWaveDelaySeconds
      });
    }

    const savedRequest = await WorkerBookingRequest.findById(newRequest._id);

    // Notify Farmer that request has been posted and worker matching is active
    await notify({
      recipientType: 'user',
      recipientId:   farmerId,
      type:          'worker_booking_request',
      title:         '🌾 Worker Request Posted',
      message:       `Your request for "${newRequest.workTitle}" (${workerQty} worker${workerQty > 1 ? 's' : ''}) has been posted. We are finding matching workers for you.`,
      relatedId:     newRequest._id,
      relatedType:   'WorkerBookingRequest',
      data: {
        requestId:       newRequest._id,
        workTitle:       newRequest.workTitle,
        requiredWorkers: workerQty,
        bookingType,
        link:            `/user/farmer-worker-request/${newRequest._id}`
      }
    });

    return res.status(201).json({
      success: true,
      message: requestType === 'independent_broadcast'
        ? `${bookingType} request created. Matching workers within ${workerSearchRadiusKm} km...`
        : `Request created. Searching for Team Leaders within ${workerSearchRadiusKm} km...`,
      data: savedRequest,
      routing: requestType,
      bookingType
    });

  } catch (err) {
    console.error('[createFarmerRequest]', err);
    return res.status(500).json({ success: false, message: 'Failed to create worker request.' });
  }
};

// â”€â”€â”€ Dispatch to Independent Workers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€


// ════════════════════════════════════════════════════════════════════════════
// SMART DISPATCH ENGINE — Implements A1, A2, A3, A4, A7
// ════════════════════════════════════════════════════════════════════════════

/**
 * A3: Compute LIVE available member count for a team leader on a given date range.
 * "Available" means active, unrestricted, eligible, skill-matched, online (or offline member),
 * and free of any overlapping booking on that date/slot.
 * @returns {Promise<number>} — count of available members (NOT including the leader themselves)
 */
async function getLiveTeamCapacity(leaderId, bookingType, schedule, requiredSkills = [], why = null) {
  try {
    const leader = await Worker.findById(leaderId).select('teamId').lean();
    if (!leader?.teamId) return 0;

    // Eligible members of this team (excluding leader)
    const rawMembers = await Worker.find({
      teamId:       leader.teamId,
      _id:          { $ne: leaderId },
      isActive:     { $ne: false },
      isRestricted: { $ne: true },
      $or: [
        { approvalStatus: { $in: ['approved', 'APPROVED', 'pending', 'PENDING'] } },
        { approvalStatus: { $exists: false } }
      ]
    }).select('_id status isOfflineMember skills serviceCategories').lean();

    if (why) why.members = rawMembers.length;
    const members = rawMembers.filter(m => {
      const mStatus = String(m.status || '').toUpperCase();
      if (!m.isOfflineMember && !ONLINE_STATUSES.includes(mStatus)) { if (why) why.offline = (why.offline || 0) + 1; return false; }
      if (!isWorkerSkillMatch(m.skills, requiredSkills, m.serviceCategories)) { if (why) why.skill = (why.skill || 0) + 1; return false; }
      return true;
    });

    if (!members.length) return 0;
    const overdueBlocked = await overdueUnclosedWorkerIds(members.map(m => m._id));
    if (why && overdueBlocked.size) why.overdue = overdueBlocked.size;
    const freeMembers = overdueBlocked.size ? members.filter(m => !overdueBlocked.has(String(m._id))) : members;
    if (!freeMembers.length) return 0;
    let availableCount = 0;

    if (bookingType === 'DAILY') {
      const { startDate, endDate } = schedule;
      for (const m of freeMembers) {
        const conflict = await hasDailyConflict(m._id, startDate, endDate);
        if (!conflict) availableCount++; else if (why) why.busy = (why.busy || 0) + 1;
      }
    } else {
      const { scheduledDate, startTime, endTime } = schedule;
      for (const m of freeMembers) {
        const conflict = await hasTimeConflict(m._id, scheduledDate, startTime, endTime);
        if (!conflict) availableCount++; else if (why) why.busy = (why.busy || 0) + 1;
      }
    }

    return availableCount;
  } catch (err) {
    console.error('[getLiveTeamCapacity]', err);
    return 0;
  }
}

/**
 * Build a MongoDB query for Workers matching required skills.
 */
function buildSkillQuery(requiredSkills, extra = {}) {
  requiredSkills = expandSkillSynonyms(requiredSkills);
  const base = {
    $or: [
      { approvalStatus: { $in: ['approved', 'APPROVED', 'pending', 'PENDING'] } },
      { approvalStatus: { $exists: false } }
    ],
    isActive:     { $ne: false },
    isRestricted: { $ne: true },
    isDeleted:    { $ne: true },
    ...extra
  };

  if (!requiredSkills || !requiredSkills.length) return base;

  const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const regex = requiredSkills
    .map(s => (typeof s === 'string' ? s.trim() : ''))
    .filter(Boolean)
    .map(s => new RegExp(`^${escapeRegex(s)}$`, 'i'));

  const words = requiredSkills
    .flatMap(s => (typeof s === 'string' ? s.replace(/[()\/\\,]/g, ' ').split(/\s+/) : []))
    .map(w => w.trim())
    .filter(w => w && w.length > 2);

  words.forEach(w => regex.push(new RegExp(escapeRegex(w), 'i')));

  return {
    ...base,
    $and: [{
      $or: [
        { skills:             { $in: regex } },
        { primaryService:     { $in: regex } },
        { serviceCategory:    { $in: regex } },
        { serviceCategories:  { $in: regex } }
      ]
    }]
  };
}

/**
 * A2: Sort workers into 3 distance waves.
 * - Primary: Actual device GPS coordinates with Haversine distance (crosses sub-district/district borders freely up to radiusKm)
 *   Wave 0: 0-5 km (Closest live GPS)
 *   Wave 1: 5-15 km (Live GPS) OR Same District / Sub-District fallback when GPS is missing
 *   Wave 2: 15-radiusKm km (Outer live GPS within workerSearchRadiusKm)
 * - Fallback: When device GPS is not available, same Sub-district is prioritized first, followed by
 *   other Sub-districts in the same District. Workers outside radiusKm or from different districts without GPS are excluded.
 */
function sortIntoWaves(workers, farmLat, farmLng, requestLocation = {}, radiusKm = 50) {
  const maxRadius = Math.max(1, Number(radiusKm) || 50);
  const fLat = Number(farmLat);
  const fLng = Number(farmLng);
  const farmHasCoords = farmLat !== undefined && farmLat !== null && farmLat !== '' &&
    farmLng !== undefined && farmLng !== null && farmLng !== '' &&
    Number.isFinite(fLat) && Number.isFinite(fLng) && !(fLat === 0 && fLng === 0);

  const wave0 = [], wave1 = [], wave2 = [];

  for (const w of workers) {
    const lat = Number(w.location?.lat);
    const lng = Number(w.location?.lng);
    const hasValidCoords = w.location?.lat !== undefined && w.location?.lat !== null && w.location?.lat !== '' &&
      w.location?.lng !== undefined && w.location?.lng !== null && w.location?.lng !== '' &&
      Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0);

    // 1. Primary: Actual Live Device GPS Location (sub-district borders do not block nearby workers)
    if (hasValidCoords && farmHasCoords) {
      const dist = calculateDistance({ lat: fLat, lng: fLng }, { lat, lng });
      if (dist > maxRadius) continue;
      w._distKm = dist;
      if (dist <= 5) {
        wave0.push(w);
      } else if (dist <= 15) {
        wave1.push(w);
      } else {
        wave2.push(w);
      }
      continue;
    }

    // 2. Fallback: Same Sub-district first, then other Sub-districts in the same District
    const areaMatch = matchesAdminAreaFallback(w, requestLocation);
    if (areaMatch.match) {
      w._isDistrictFallback = true;
      w._sameSubDistrict = areaMatch.sameSubDistrict;
      w._distKm = 999;
      wave1.push(w);
    }
  }

  wave0.sort((a, b) => (a._distKm || 0) - (b._distKm || 0));
  wave1.sort((a, b) => {
    if (a._isDistrictFallback && !b._isDistrictFallback) return 1;
    if (!a._isDistrictFallback && b._isDistrictFallback) return -1;
    if (a._sameSubDistrict && !b._sameSubDistrict) return -1;
    if (!a._sameSubDistrict && b._sameSubDistrict) return 1;
    return (a._distKm || 0) - (b._distKm || 0);
  });
  wave2.sort((a, b) => (a._distKm || 0) - (b._distKm || 0));

  return [wave0, wave1, wave2];
}

/**
 * Persist a dispatch wave to DB + fire FCM/socket notifications.
 * @param {Object}  request
 * @param {Array}   workers
 * @param {string}  farmerName
 * @param {boolean} isSubsequentWave — if true, appends to existing dispatchedTo
 */
async function dispatchWave(request, workers, farmerName, isSubsequentWave = false) {
  if (!workers.length) return 0;

  let workerDistances = workers.map(w => {
    const d = (w._distKm !== undefined && w._distKm !== null && Number.isFinite(Number(w._distKm)) && Number(w._distKm) < 999)
      ? Number(Number(w._distKm).toFixed(1))
      : computeWorkerDistanceKm(w.location, request.location);
    return { worker: w, distanceKm: d };
  });
  const newEntries = workerDistances.map(({ worker, distanceKm }) => ({
    workerId: worker._id,
    status: 'pending',
    distanceKm
  }));

  if (isSubsequentWave) {
    // one entry per worker, even if two senders run at once: a worker already asked is skipped (and not notified again)
    const added = new Set();
    for (const e of newEntries) {
      const r = await WorkerBookingRequest.updateOne(
        { _id: request._id, 'dispatchedTo.workerId': { $ne: e.workerId } },
        { $push: { dispatchedTo: e }, $inc: { dispatchedWorkersCount: 1, eligibleWorkersCount: 1 } }
      );
      if (r.modifiedCount) added.add(String(e.workerId));
    }
    workerDistances = workerDistances.filter(x => added.has(String(x.worker._id)));
    if (!workerDistances.length) return 0;
  } else {
    await WorkerBookingRequest.findByIdAndUpdate(request._id, {
      $set: {
        eligibleWorkersCount:   workers.length,
        dispatchedWorkersCount: workers.length,
        dispatchedTo:           newEntries,
        status:                 'pending'
      }
    });
  }

  // an extra-worker request says which running booking it belongs to
  const addOnOf = await require('../../services/addOnService').addOnContext(request).catch(() => null);

  // Build notification payload
  const notifData = {
    addOnOf,
    requestId:        request._id,
    _id:              request._id,
    farmerId:         request.farmerId,
    farmerName,
    workTitle:        request.workTitle,
    workCategory:     request.workCategory,
    workDescription:  request.workDescription,
    requiredSkills:   request.requiredSkills,
    requiredWorkers:  request.requiredWorkers,
    location:         request.location,
    rateUnit:         request.rateUnit,
    bookingMode:      request.bookingMode || null,
    requestType:      request.requestType || null,
    isFarmerBroadcast: true
  };

  if (request.bookingType === 'DAILY') {
    Object.assign(notifData, {
      bookingType:  'DAILY',
      startDate:    request.startDate,
      endDate:      request.endDate,
      numberOfDays: request.numberOfDays,
      minRate:      request.minDailyRate,
      maxRate:      request.maxDailyRate
    });
  } else if (request.bookingType === 'THEKA') {
    Object.assign(notifData, {
      bookingType:       'THEKA',
      scheduledDate:     request.scheduledDate,
      startTime:         request.startTime,
      endTime:           request.endTime,
      minRate:           request.minRate,
      maxRate:           request.maxRate,
      farmerOfferedRate: request.farmerOfferedRate || request.minRate
    });
  } else {
    Object.assign(notifData, {
      bookingType:       'HOURLY',
      scheduledDate:     request.scheduledDate,
      startTime:         request.startTime,
      endTime:           request.endTime,
      minRate:           request.minRate,
      maxRate:           request.maxRate,
      farmerOfferedRate: request.farmerOfferedRate || request.minRate
    });
  }

  for (const { worker: w, distanceKm } of workerDistances) {
    const isLeader = ['TEAM_LEADER', 'team_leader', 'LEADER', 'leader'].includes(w.workerType);
    await notify({
      recipientType: 'worker',
      recipientId:   w._id,
      type:          isLeader ? 'group_booking_request' : 'worker_booking_request',
      title:         isLeader ? '🌾 New Group Work Request' : '🌾 New Work Request',
      message:       addOnOf
        ? `${farmerName} needs ${request.requiredWorkers} extra worker(s) on the ongoing job "${addOnOf.title}" (#${addOnOf.bookingNumber})`
        : `A farmer needs ${request.requiredWorkers} worker(s) for ${request.workTitle}`,
      relatedId:     request._id,
      relatedType:   'WorkerBookingRequest',
      data:          { ...notifData, distanceKm }
    });
  }
  return workerDistances.length;
}

/**
 * Fall back a TEAM_LEADER request to the independent worker pool (idempotent & crash-safe).
 * Triggered when:
 *  - No eligible Team Leader is found at dispatch time
 *  - All eligible Team Leaders declined
 *  - A Team Leader's member declined making the crew < requiredWorkers
 *  - teamLeaderFallbackAt passes with acceptedWorkersCount < requiredWorkers
 */
/** Plain words for why a team request became an independent one: one for the farmer, a fuller one for the admin. */
const describeFallback = (fresh, reason, skipped = []) => {
  const mins = Number(fresh.routingSnapshot?.teamLeaderPriorityMinutes) || 5;
  const sent = 'so your request was sent to individual workers';
  switch (reason) {
    case 'no_eligible_team_leaders':
      return {
        farmerNote: `No team was ready for all the workers you asked for, ${sent}.`,
        adminNote: skipped.length
          ? `No Team Leader could take it. ${skipped.slice(0, 8).map(x => `${x.name} ${x.reason}`).join('; ')}${skipped.length > 8 ? `; and ${skipped.length - 8} more` : ''}.`
          : 'No Team Leader found in this area.'
      };
    case 'all_team_leaders_declined':
      return { farmerNote: `The team leaders could not take this job, ${sent}.`, adminNote: 'Every Team Leader who got the request declined it.' };
    case 'priority_window_elapsed':
      return { farmerNote: `No team leader accepted in time, ${sent}.`, adminNote: `No Team Leader accepted within the ${mins} minute priority window.` };
    case 'team_member_declined':
      return { farmerNote: `A team member could not make it, ${sent}.`, adminNote: 'A member of the accepted team opted out, so the crew was incomplete.' };
    default:
      return { farmerNote: `Your request was sent to individual workers.`, adminNote: String(reason) };
  }
};

async function fallbackToIndependentWorkers(requestId, { reason = 'fallback', skipped = [] } = {}) {
  try {
    const fresh = await WorkerBookingRequest.findById(requestId).lean();
    if (!fresh) return false;
    if (fresh.bookingMode !== 'TEAM_LEADER') return false;
    if (!['pending', 'matching'].includes(fresh.status)) return false;
    if ((fresh.acceptedWorkersCount || 0) >= (fresh.requiredWorkers || 1)) return false;
    if (isBookingExpired(fresh).isExpired) return false;

    // Everyone who already got the team round is kept out of the independent round for this request: a Team Leader
    // who had his chance must not come back as a single worker and accept only himself (that left the farmer at 1/3).
    const declinedIds = [
      ...(fresh.dispatchedTo || []).map(d => d.workerId),
      ...(fresh.memberInvitations || []).filter(m => m.status === 'member_rejected').map(m => m.workerId)
    ].filter(Boolean);
    const note = describeFallback(fresh, reason, skipped);

    const switched = await WorkerBookingRequest.findOneAndUpdate(
      {
        _id: requestId,
        bookingMode: 'TEAM_LEADER',
        status: { $in: ['pending', 'matching'] },
        acceptedWorkersCount: { $lt: fresh.requiredWorkers || 1 }
      },
      {
        $set: {
          bookingMode:          'INDEPENDENT_WORKERS',
          requestType:          'independent_broadcast',
          teamLeaderId:         null,
          teamLeaderWave2At:    null,
          teamLeaderFallbackAt: null,
          dispatchedTo:         [],
          memberInvitations:    [],
          workerOffers:         [],
          acceptedWorkersCount: 0,
          rejectedWorkersCount: 0,
          status:               'matching',
          fallbackInfo:         { reason, farmerNote: note.farmerNote, adminNote: note.adminNote, at: new Date() }
        },
        ...(declinedIds.length ? { $addToSet: { excludeWorkerIds: { $each: declinedIds } } } : {})
      },
      { new: true }
    );
    if (!switched) return false;

    console.log(`[FALLBACK A7] Request ${requestId} switched to INDEPENDENT_WORKERS (${reason}).`);

    // Close stale alerts for any previously notified Team Leaders or invited members
    const staleWorkerIds = new Set([
      ...(fresh.dispatchedTo || []).map(d => d.workerId?.toString()),
      ...(fresh.memberInvitations || []).map(m => m.workerId?.toString())
    ].filter(Boolean));
    for (const wId of staleWorkerIds) {
      emitSafe(`worker_${wId}`, 'booking_request_taken', { requestId: switched._id });
      emitSafe(`worker_${wId}`, 'workerJobsUpdated', {});
    }
    if (switched.farmerId) {
      emitSafe(`user_${switched.farmerId}`, 'userBookingsUpdated', {});
    }

    const radiusKm = switched.routingSnapshot?.workerSearchRadiusKm || 50;
    const normalSkills = normalizeSkills(switched.requiredSkills);
    if (switched.bookingType === 'DAILY') {
      await dispatchToIndependentWorkersForDaily({
        request: switched,
        requiredSkills: normalSkills,
        startDate: switched.startDate,
        endDate: switched.endDate,
        workerLocation: switched.location,
        radiusKm,
        excludeWorkerIds: switched.excludeWorkerIds
      });
    } else {
      await dispatchToIndependentWorkers({
        request: switched,
        requiredSkills: normalSkills,
        scheduledDate: switched.scheduledDate,
        startTime: switched.startTime,
        endTime: switched.endTime,
        workerLocation: switched.location,
        radiusKm,
        excludeWorkerIds: switched.excludeWorkerIds
      });
    }
    return true;
  } catch (err) {
    console.error('[fallbackToIndependentWorkers ERROR]', err);
    return false;
  }
}

/**
 * Persistent scanner called by BookingScheduler: moves expired Team-Leader priority
 * requests to independent broadcast when teamLeaderFallbackAt has elapsed.
 */
exports.processTeamLeaderFallbacks = async () => {
  try {
    const now = new Date();
    const due = await WorkerBookingRequest.find({
      bookingMode:          'TEAM_LEADER',
      status:               { $in: ['pending', 'matching'] },
      teamLeaderFallbackAt: { $ne: null, $lte: now }
    }).select('_id acceptedWorkersCount requiredWorkers').limit(50).lean();

    for (const r of due) {
      if ((r.acceptedWorkersCount || 0) < (r.requiredWorkers || 1)) {
        await fallbackToIndependentWorkers(r._id, { reason: 'priority_window_elapsed' });
      } else {
        await WorkerBookingRequest.updateOne(
          { _id: r._id },
          { $set: { teamLeaderFallbackAt: null } }
        );
      }
    }
  } catch (err) {
    console.error('[processTeamLeaderFallbacks ERROR]', err.message);
  }
};

// ─── A1+A2: Dispatch to Independent Workers (HOURLY) ──────────────────────────
async function dispatchToIndependentWorkers({
  request, requiredSkills, scheduledDate, startTime, endTime,
  workerLocation, radiusKm, excludeWorkerIds = []
}) {
  try {
    if (isBookingExpired(request).isExpired) {
      console.log(`[DISPATCH CANCELLED] Request ${request._id} has already expired.`);
      await expireWorkerBookingRequest(request, 'Expired before worker dispatch');
      return;
    }

    // A1: Equal pool — all active workers + free Team Leaders (no workerType filter)
    let candidates = await Worker.find(buildSkillQuery(requiredSkills))
      .select('_id name workerType skills primaryService serviceCategory serviceCategories location address status fcmTokens approvalStatus isActive teamId stateId stateName districtId districtName subDistrictId subDistrictName')
      .lean();

    if (!candidates.length) {
      candidates = await Worker.find({ isActive: { $ne: false }, isRestricted: { $ne: true }, isDeleted: { $ne: true } })
        .select('_id name workerType skills primaryService serviceCategory serviceCategories location address status fcmTokens approvalStatus isActive teamId stateId stateName districtId districtName subDistrictId subDistrictName')
        .lean();
    }

    const excludeSet = new Set([
      ...(excludeWorkerIds || []).map(String),
      ...(request.excludeWorkerIds || []).map(String)
    ]);
    candidates = candidates.filter(w => !excludeSet.has(String(w._id)));
    const overdueHourly = await overdueUnclosedWorkerIds(candidates.map(w => w._id));
    if (overdueHourly.size) candidates = candidates.filter(w => !overdueHourly.has(String(w._id)));

    // Filter by HOURLY time conflict
    const available = [];
    for (const w of candidates) {
      try {
        const conflict = await hasTimeConflict(w._id, scheduledDate, startTime, endTime, request._id);
        if (!conflict) available.push(w);
      } catch (_) {}
    }

    let farmerName = 'Farmer';
    try {
      const f = await User.findById(request.farmerId).select('name').lean();
      if (f?.name) farmerName = f.name;
    } catch (_) {}

    // A2: Wave-wise dispatch by proximity (GPS primary within radiusKm, District/Sub-district fallback)
    const [wave0, wave1, wave2] = sortIntoWaves(available, workerLocation?.lat, workerLocation?.lng, request.location || workerLocation, radiusKm);
    console.log(`[HOURLY DISPATCH] Wave0(0-5km): ${wave0.length} | Wave1(5-15km): ${wave1.length} | Wave2(15km+): ${wave2.length}`);

    // Proactive dispatch: ensure enough workers receive the job immediately without 10-20m wait
    let firstWave = [...wave0];
    if (firstWave.length < Math.max(5, (request.requiredWorkers || 1) * 2) && wave1.length > 0) {
      firstWave = [...firstWave, ...wave1];
    }
    if (firstWave.length === 0 && wave2.length > 0) {
      firstWave = [...wave2];
    }
    await dispatchWave(request, firstWave, farmerName, false);

    // Farther rings (10 / 20 min) and workers who come online later are asked by the scheduler
    // (processIndependentRedispatches), never by an in-memory timer a restart would lose.
    await WorkerBookingRequest.updateOne({ _id: request._id }, { $set: { nextDispatchAt: nextDispatchTime(request) } });

  } catch (err) {
    console.error('[dispatchToIndependentWorkers]', err);
    await WorkerBookingRequest.findByIdAndUpdate(request._id, { status: 'pending' });
  }
}

// ─── A1+A2: Dispatch to Independent Workers (DAILY) ───────────────────────────
async function dispatchToIndependentWorkersForDaily({
  request, requiredSkills, startDate, endDate, workerLocation, radiusKm, excludeWorkerIds = []
}) {
  try {
    if (isBookingExpired(request).isExpired) {
      console.log(`[DISPATCH CANCELLED] DAILY Request ${request._id} has already expired.`);
      await expireWorkerBookingRequest(request, 'Expired before worker dispatch');
      return;
    }

    // A1: Equal pool
    let candidates = await Worker.find(buildSkillQuery(requiredSkills))
      .select('_id name workerType skills primaryService serviceCategory serviceCategories location address status fcmTokens approvalStatus isActive teamId stateId stateName districtId districtName subDistrictId subDistrictName')
      .lean();

    if (!candidates.length) {
      candidates = await Worker.find({ isActive: { $ne: false }, isRestricted: { $ne: true }, isDeleted: { $ne: true } })
        .select('_id name workerType skills primaryService serviceCategory serviceCategories location address status fcmTokens approvalStatus isActive teamId stateId stateName districtId districtName subDistrictId subDistrictName')
        .lean();
    }

    const excludeSet = new Set([
      ...(excludeWorkerIds || []).map(String),
      ...(request.excludeWorkerIds || []).map(String)
    ]);
    candidates = candidates.filter(w => !excludeSet.has(String(w._id)));
    const overdueDaily = await overdueUnclosedWorkerIds(candidates.map(w => w._id));
    if (overdueDaily.size) candidates = candidates.filter(w => !overdueDaily.has(String(w._id)));

    const available = [];
    for (const w of candidates) {
      try {
        const conflict = await hasDailyConflict(w._id, startDate, endDate, request._id);
        if (!conflict) available.push(w);
      } catch (_) {}
    }

    let farmerName = 'Farmer';
    try {
      const f = await User.findById(request.farmerId).select('name').lean();
      if (f?.name) farmerName = f.name;
    } catch (_) {}

    // A2: Wave-wise dispatch (GPS primary within radiusKm, District/Sub-district fallback)
    const [wave0, wave1, wave2] = sortIntoWaves(available, workerLocation?.lat, workerLocation?.lng, request.location || workerLocation, radiusKm);
    console.log(`[DAILY DISPATCH] Wave0(0-5km): ${wave0.length} | Wave1(5-15km): ${wave1.length} | Wave2(15km+): ${wave2.length}`);

    // Proactive dispatch: ensure enough workers receive the job immediately without 10-20m wait
    let firstWave = [...wave0];
    if (firstWave.length < Math.max(5, (request.requiredWorkers || 1) * 2) && wave1.length > 0) {
      firstWave = [...firstWave, ...wave1];
    }
    if (firstWave.length === 0 && wave2.length > 0) {
      firstWave = [...wave2];
    }
    await dispatchWave(request, firstWave, farmerName, false);
    await WorkerBookingRequest.updateOne({ _id: request._id }, { $set: { nextDispatchAt: nextDispatchTime(request) } });

  } catch (err) {
    console.error('[dispatchToIndependentWorkersForDaily]', err);
    await WorkerBookingRequest.findByIdAndUpdate(request._id, { status: 'pending' });
  }
}

// ─── Asking more workers on an open (independent) request ─────────────────────
// Distance rings open with time since the request was posted: nearby first, then up to 15 km after 10 min,
// then the whole search radius after 20 min. While a request is open it is re-scanned every few minutes, so a
// worker who comes online later still gets it. A decline that leaves nobody waiting opens the whole radius at once.
const RING1_AFTER_MS = 10 * 60 * 1000;
const RING2_AFTER_MS = 20 * 60 * 1000;
const RESCAN_MS      = 5 * 60 * 1000;

/** When the scheduler should next look for more workers for this request. */
function nextDispatchTime(request, now = new Date()) {
  const created = new Date(request.createdAt || now).getTime();
  const nextRing = [created + RING1_AFTER_MS, created + RING2_AFTER_MS].find(t => t > now.getTime());
  return new Date(Math.min(now.getTime() + RESCAN_MS, nextRing || Infinity));
}

/**
 * Send an open independent request to eligible workers who have not been asked yet.
 * widen=true asks everyone within the search radius now (used when every worker asked so far declined).
 * Returns the number of workers newly asked. Direct hires (a chosen worker) are never widened.
 */
async function redispatchIndependent(requestId, { widen = false } = {}) {
  const request = await WorkerBookingRequest.findById(requestId).lean();
  if (!request || request.bookingMode !== 'INDEPENDENT_WORKERS' || request.requestType !== 'independent_broadcast' || request.workerId) return 0;
  if (!['pending', 'matching'].includes(request.status) || ['processing', 'success'].includes(request.paymentStatus)) return 0;
  if (isBookingExpired(request).isExpired) return 0;
  const accepted = (request.dispatchedTo || []).filter(d => d.status === 'accepted').length;
  if (accepted >= (request.requiredWorkers || 1)) return 0;

  const isDaily = request.bookingType === 'DAILY';
  const skip = new Set([
    ...(request.excludeWorkerIds || []).map(String),
    ...(request.dispatchedTo || []).map(d => String(d.workerId))
  ]);
  let candidates = await Worker.find(buildSkillQuery(normalizeSkills(request.requiredSkills)))
    .select('_id name workerType skills primaryService serviceCategory serviceCategories location address status fcmTokens approvalStatus isActive teamId stateId stateName districtId districtName subDistrictId subDistrictName')
    .lean();
  candidates = candidates.filter(w => !skip.has(String(w._id)));

  const available = [];
  for (const w of candidates) {
    try {
      const conflict = isDaily
        ? await hasDailyConflict(w._id, new Date(request.startDate), new Date(request.endDate), request._id)
        : await hasTimeConflict(w._id, new Date(request.scheduledDate), request.startTime, request.endTime, request._id);
      if (!conflict) available.push(w);
    } catch (_) {}
  }

  const radiusKm = request.routingSnapshot?.workerSearchRadiusKm || 50;
  const [wave0, wave1, wave2] = sortIntoWaves(available, request.location?.lat, request.location?.lng, request.location, radiusKm);
  const elapsed = Date.now() - new Date(request.createdAt || Date.now()).getTime();
  let pick;
  if (widen || elapsed >= RING2_AFTER_MS) {
    pick = [...wave0, ...wave1, ...wave2];
  } else if (elapsed >= RING1_AFTER_MS) {
    pick = [...wave0, ...wave1];
  } else {
    // the same first-wave rule as at posting time
    pick = [...wave0];
    if (pick.length < Math.max(5, (request.requiredWorkers || 1) * 2)) pick.push(...wave1);
    // nobody nearby at all (no one asked yet either): the far ring is all there is
    if (!pick.length && !(request.dispatchedTo || []).length) pick = [...wave2];
  }

  let farmerName = 'Farmer';
  try {
    const f = await User.findById(request.farmerId).select('name').lean();
    if (f?.name) farmerName = f.name;
  } catch (_) {}

  const sent = await dispatchWave(request, pick, farmerName, true);
  await WorkerBookingRequest.updateOne(
    { _id: request._id, status: { $in: ['pending', 'matching'] } },
    { $set: { nextDispatchAt: nextDispatchTime(request), ...(sent > 0 ? { status: 'pending' } : {}) } }
  );
  if (sent > 0) console.log(`[REDISPATCH] Request ${request._id}: asked ${sent} more worker(s)${widen ? ' (widened after declines)' : ''}.`);
  return sent;
}

/** Scheduler: ask more workers on open requests whose next look is due. */
exports.processIndependentRedispatches = async () => {
  try {
    const due = await WorkerBookingRequest.find({
      bookingMode: 'INDEPENDENT_WORKERS',
      requestType: 'independent_broadcast',
      status: { $in: ['pending', 'matching'] },
      nextDispatchAt: { $ne: null, $lte: new Date() },
      expiresAt: { $gt: new Date() }
    }).select('_id nextDispatchAt').limit(50).lean();

    for (const r of due) {
      // claim it: a second scheduler instance (or an overlapping tick) skips it
      const claimed = await WorkerBookingRequest.updateOne(
        { _id: r._id, nextDispatchAt: r.nextDispatchAt },
        { $set: { nextDispatchAt: new Date(Date.now() + RESCAN_MS) } }
      );
      if (!claimed.modifiedCount) continue;
      await redispatchIndependent(r._id);
    }
  } catch (err) {
    console.error('[processIndependentRedispatches ERROR]', err.message);
  }
};
exports.redispatchIndependent = redispatchIndependent;

/** Shared Team Leader eligibility query + capacity/distance filter. */
async function findEligibleTeamLeaders({
  request, requiredSkills, requiredWorkers,
  scheduledDate, startTime, endTime,
  workerLocation, radiusKm, excludeIds = new Set(), skipLog = null
}) {
  const skip = (leader, reason) => { if (skipLog) skipLog.push({ name: leader.name || 'Team Leader', reason }); };
  const leaderQuery = {
    $or: [
      { approvalStatus: { $in: ['approved', 'APPROVED', 'pending', 'PENDING'] } },
      { approvalStatus: { $exists: false } }
    ],
    isActive:     { $ne: false },
    isRestricted: { $ne: true },
    workerType:   { $in: ['TEAM_LEADER', 'team_leader', 'LEADER', 'leader'] }
  };

  const leaders = await Worker.find(leaderQuery)
    .select('_id name skills workerType location address status teamId fcmTokens stateId stateName districtId districtName subDistrictId subDistrictName')
    .populate('teamId', 'name memberCount status')
    .lean();

  const fLat = Number(workerLocation?.lat);
  const fLng = Number(workerLocation?.lng);
  const farmHasCoords = workerLocation?.lat !== undefined && workerLocation?.lat !== null && workerLocation?.lat !== '' &&
    workerLocation?.lng !== undefined && workerLocation?.lng !== null && workerLocation?.lng !== '' &&
    Number.isFinite(fLat) && Number.isFinite(fLng) && !(fLat === 0 && fLng === 0);
  const reqLocation = request?.location || workerLocation || {};
  const bType    = request.bookingType || 'HOURLY';
  const schedule = bType === 'DAILY'
    ? { startDate: request.startDate, endDate: request.endDate }
    : { scheduledDate, startTime, endTime };

  const eligibleLeaders = [];
  const overdueLeaders = await overdueUnclosedWorkerIds(leaders.map(l => l._id));

  for (const leader of leaders) {
    if (excludeIds.has(String(leader._id))) continue;

    // Only leaders in this area count: the area check comes first so the reasons below are about nearby leaders
    // Location check: GPS primary (ignores sub-district borders within radiusKm); District/Sub-district fallback if GPS missing
    const lLat = Number(leader.location?.lat);
    const lLng = Number(leader.location?.lng);
    const leaderHasCoords = leader.location?.lat !== undefined && leader.location?.lat !== null && leader.location?.lat !== '' &&
      leader.location?.lng !== undefined && leader.location?.lng !== null && leader.location?.lng !== '' &&
      Number.isFinite(lLat) && Number.isFinite(lLng) && !(lLat === 0 && lLng === 0);

    if (farmHasCoords && leaderHasCoords) {
      const dist = calculateDistance({ lat: fLat, lng: fLng }, { lat: lLat, lng: lLng });
      if (dist > radiusKm) continue; // too far: not part of this area, so not listed as a reason
      leader._distKm = dist;
    } else {
      const areaMatch = matchesAdminAreaFallback(leader, reqLocation);
      if (!areaMatch.match) continue;
      leader._isDistrictFallback = true;
      leader._sameSubDistrict = areaMatch.sameSubDistrict;
    }

    if (overdueLeaders.has(String(leader._id))) { skip(leader, 'has an unfinished overdue job'); continue; }
    if (!leader.teamId || leader.teamId.status !== 'ACTIVE') { skip(leader, 'has no active team'); continue; }

    // Leader themselves must be online and free of schedule conflicts
    const leaderStatus = String(leader.status || '').toUpperCase();
    if (!ONLINE_STATUSES.includes(leaderStatus)) { skip(leader, 'is offline'); continue; }

    const leaderConflict = bType === 'DAILY'
      ? await hasDailyConflict(leader._id, request.startDate, request.endDate, request._id)
      : await hasTimeConflict(leader._id, scheduledDate, startTime, endTime, request._id);
    if (leaderConflict) { skip(leader, 'is busy on these dates'); continue; }

    // A3: Live capacity check (free, skill-matched, online/offline deployable members)
    const why = {};
    const liveCapacity    = await getLiveTeamCapacity(leader._id, bType, schedule, requiredSkills, why);
    const totalDeployable = liveCapacity + 1;
    if (totalDeployable < requiredWorkers) {
      const parts = [];
      if (why.offline) parts.push(`${why.offline} member(s) offline`);
      if (why.skill) parts.push(`${why.skill} member(s) without the right skill`);
      if (why.busy) parts.push(`${why.busy} member(s) busy on these dates`);
      if (why.overdue) parts.push(`${why.overdue} member(s) with an unfinished job`);
      if (!why.members) parts.push('no members in the team');
      skip(leader, `team too small: ${totalDeployable} ready of ${requiredWorkers} needed (${parts.join(', ') || 'not enough members'})`);
      continue;
    }

    leader._liveCapacity = totalDeployable;
    eligibleLeaders.push(leader);
  }

  eligibleLeaders.sort((a, b) => {
    if (a._isDistrictFallback && !b._isDistrictFallback) return 1;
    if (!a._isDistrictFallback && b._isDistrictFallback) return -1;
    if (a._sameSubDistrict && !b._sameSubDistrict) return -1;
    if (!a._sameSubDistrict && b._sameSubDistrict) return 1;
    return (a._distKm ?? 999) - (b._distKm ?? 999);
  });
  return eligibleLeaders;
}

// ─── A3+A4+A7: Dispatch to Team Leaders (Configurable Distance Waves) ─────────
async function dispatchToTeamLeaders({
  request, requiredSkills, requiredWorkers,
  scheduledDate, startTime, endTime,
  workerLocation, radiusKm,
  priorityMinutes = 5, wave1RadiusKm = 5, waveDelaySeconds = 60
}) {
  try {
    if (isBookingExpired(request).isExpired) {
      console.log(`[DISPATCH CANCELLED] Team Leader Request ${request._id} has already expired.`);
      await expireWorkerBookingRequest(request, 'Expired before leader dispatch');
      return;
    }

    const skipLog = [];
    const eligibleLeaders = await findEligibleTeamLeaders({
      request, requiredSkills, requiredWorkers,
      scheduledDate, startTime, endTime,
      workerLocation, radiusKm,
      excludeIds: new Set((request.excludeWorkerIds || []).map(String)),
      skipLog
    });

    console.log(`[TL DISPATCH] Eligible leaders (live capacity >= ${requiredWorkers}): ${eligibleLeaders.length}`);

    let farmerName = 'Farmer';
    try {
      const f = await User.findById(request.farmerId).select('name').lean();
      if (f?.name) farmerName = f.name;
    } catch (_) {}

    if (eligibleLeaders.length === 0) {
      console.warn(`[TL DISPATCH] No eligible Team Leaders found for request ${request._id}. Falling back immediately to independent workers.`);
      await fallbackToIndependentWorkers(request._id, { reason: 'no_eligible_team_leaders', skipped: skipLog });
      return;
    }

    const w1Radius = Math.max(1, Number(wave1RadiusKm) || 5);
    const delaySec = Math.max(0, Number(waveDelaySeconds ?? 60));

    const acceptWindowMs = await getAcceptWindowMs();
    const fallbackDelayMs = Math.min(Math.max(1, Number(priorityMinutes) || 5) * 60 * 1000, Math.floor(acceptWindowMs / 2));

    const wave0Leaders = eligibleLeaders.filter(l => l._distKm !== undefined && l._distKm <= w1Radius);
    const wave1Leaders = eligibleLeaders.filter(l => l._distKm === undefined || l._distKm > w1Radius);

    // Send only Wave 0 first if both waves exist, delay > 0, and fallback window leaves >= 45s (>1 scheduler tick) for Wave 2
    const useTwoWaves = delaySec > 0 && wave0Leaders.length > 0 && wave1Leaders.length > 0 && fallbackDelayMs >= 60000;
    const initialWave = useTwoWaves ? wave0Leaders : eligibleLeaders;

    await dispatchWave(request, initialWave, farmerName, false);

    // Persisted Wave 2 & Fallback deadlines (checked by BookingScheduler)
    const wave2At = useTwoWaves
      ? new Date(Date.now() + Math.min(delaySec * 1000, Math.max(10000, fallbackDelayMs - 45000)))
      : null;

    await WorkerBookingRequest.updateOne(
      { _id: request._id, bookingMode: 'TEAM_LEADER' },
      {
        $set: {
          teamLeaderWave2At:    wave2At,
          teamLeaderFallbackAt: new Date(Date.now() + fallbackDelayMs)
        }
      }
    );

  } catch (err) {
    console.error('[dispatchToTeamLeaders]', err);
    await WorkerBookingRequest.findByIdAndUpdate(request._id, { status: 'pending' });
  }
}

/**
 * Claim teamLeaderWave2At and dispatch to outer Team Leaders (beyond wave1RadiusKm).
 * Used both by the scheduler timer and when all Wave 0 leaders decline early.
 * @returns {Promise<number>} number of outer Team Leaders newly dispatched
 */
async function expandToWave2TeamLeaders(requestId, { requireElapsed = true } = {}) {
  const now = new Date();
  const claimed = await WorkerBookingRequest.findOneAndUpdate(
    {
      _id:               requestId,
      bookingMode:       'TEAM_LEADER',
      status:            { $in: ['pending', 'matching'] },
      teamLeaderId:      null,
      teamLeaderWave2At: requireElapsed ? { $ne: null, $lte: now } : { $ne: null }
    },
    { $set: { teamLeaderWave2At: null } },
    { new: true }
  );
  if (!claimed || isBookingExpired(claimed).isExpired) return 0;

  const alreadySentIds = new Set([
    ...(claimed.dispatchedTo || []).map(d => String(d.workerId)),
    ...(claimed.excludeWorkerIds || []).map(String)
  ]);
  const radiusKm = claimed.routingSnapshot?.workerSearchRadiusKm || 50;
  const normalSkills = normalizeSkills(claimed.requiredSkills);
  const wave1Leaders = await findEligibleTeamLeaders({
    request: claimed,
    requiredSkills: normalSkills,
    requiredWorkers: claimed.requiredWorkers || 1,
    scheduledDate: claimed.scheduledDate,
    startTime: claimed.startTime,
    endTime: claimed.endTime,
    workerLocation: claimed.location,
    radiusKm,
    excludeIds: alreadySentIds
  });

  if (!wave1Leaders.length) return 0;

  let farmerName = 'Farmer';
  try {
    const f = await User.findById(claimed.farmerId).select('name').lean();
    if (f?.name) farmerName = f.name;
  } catch (_) {}

  console.log(`[TL WAVE 2] Request ${claimed._id}: expanding to ${wave1Leaders.length} outer Team Leader(s).`);
  await dispatchWave(claimed, wave1Leaders, farmerName, true);
  return wave1Leaders.length;
}

/**
 * Expand unclaimed TEAM_LEADER requests from Wave 0 (0-wave1RadiusKm) to outer Team Leaders.
 * Called by BookingScheduler alongside processTeamLeaderFallbacks.
 */
exports.processTeamLeaderWaveExpansions = async () => {
  try {
    const now = new Date();
    const due = await WorkerBookingRequest.find({
      bookingMode:       'TEAM_LEADER',
      status:            { $in: ['pending', 'matching'] },
      teamLeaderId:      null,
      teamLeaderWave2At: { $ne: null, $lte: now }
    }).select('_id').limit(50).lean();

    for (const item of due) {
      await expandToWave2TeamLeaders(item._id, { requireElapsed: true });
    }
  } catch (err) {
    console.error('[processTeamLeaderWaveExpansions ERROR]', err.message);
  }
};


// â”€â”€â”€ Controller: getMyFarmerRequests â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/**
 * GET /api/user/farmer-worker-requests
 * Farmer's own broadcast requests (paginated).
 */
exports.getMyFarmerRequests = async (req, res) => {
  try {
    const farmerId = req.user._id;
    const page  = Math.max(1, parseInt(req.query.page  || '1',  10));
    const limit = Math.min(50, parseInt(req.query.limit || '20', 10));
    const skip  = (page - 1) * limit;

    const filter = {
      farmerId,
      requestType: { $in: ['independent_broadcast', 'team_leader'] }
    };
    if (req.query.status) filter.status = req.query.status;

    const [requests, total] = await Promise.all([
      WorkerBookingRequest.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('dispatchedTo.workerId', 'name profilePhoto skills rating')
        .lean(),
      WorkerBookingRequest.countDocuments(filter)
    ]);

    // ── Auto-expire stale pending/matching requests on read ─────────────────
    // This prevents the farmer list from showing "Waiting for Responses" forever
    // when no worker accepted before the scheduled window closed.
    const now = new Date();
    const staleStatuses = new Set(['pending', 'matching', 'awaiting_farmer_confirmation']);
    const autoExpirePromises = [];
    const result = requests.map(req => {
      if (staleStatuses.has(req.status)) {
        const evalResult = isBookingExpired(req, now);
        if (evalResult.isExpired) {
          // Fire-and-forget auto-expiry with farmer notification
          autoExpirePromises.push(
            WorkerBookingRequest.findById(req._id)
              .then(doc => doc ? expireWorkerBookingRequest(doc, evalResult.reason) : null)
              .catch(e => console.warn('[AutoExpire getMyFarmerRequests]:', e.message))
          );
          return { ...req, status: 'expired' };
        }
      }
      return req;
    });

    // Don't await — these run in background
    if (autoExpirePromises.length > 0) {
      Promise.all(autoExpirePromises).catch(() => {});
    }

    // Bookings page: one ready-made card per request (status words, filter group, amount from the bill)
    if (req.query.withCards === '1' || req.query.withCards === 'true') {
      await require('../../services/farmerRequestCardService').attachRequestCards(result);
    }

    return res.json({
      success: true,
      data: require('../../utils/closedBookingPrivacy').hideContactsInList(result),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) }
    });
  } catch (err) {
    console.error('[getMyFarmerRequests]', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch requests.' });
  }
};


/**
 * GET /api/user/farmer-worker-request/:id
 */
exports.getFarmerRequestById = async (req, res) => {
  try {
    const farmerId = req.user._id;
    const request  = await WorkerBookingRequest.findOne({
      _id: req.params.id,
      farmerId,
      requestType: { $in: ['independent_broadcast', 'team_leader'] }
    })
      .populate('dispatchedTo.workerId', 'name profilePhoto skills rating location status phone')
      .populate('workerOffers.workerId', 'name profilePhoto skills experience rating location status phone serviceCategory')
      .populate('finalWorkers',          'name profilePhoto skills rating phone')
      .populate({
        path: 'assignmentIds',
        populate: {
          path: 'workerId',
          select: 'name phone profilePicture skills rating averageRating primaryService experience'
        }
      });

    if (!request) {
      return res.status(404).json({ success: false, message: 'Request not found.' });
    }

    const { buildFarmerPaymentSummary } = require('../../services/workerFinancialService');
    let assignments = request.assignmentIds || [];
    if (!assignments.length) {
      assignments = await IndWorkerAssignment.find({
        parentRequestId: request._id,
        assignmentStatus: { $ne: 'CANCELLED' }
      }).populate('workerId', 'name phone profilePicture skills rating averageRating primaryService experience');
    }

    const IndWorkerExtension = require('../../models/IndWorkerExtension');
    let confirmedExtensions = [];
    try {
      confirmedExtensions = await IndWorkerExtension.find({
        parentRequestId: request._id,
        status: 'CONFIRMED'
      }).populate('workerExtensions.workerId', 'name phone profilePicture');
    } catch (extErr) {}

    const requestData = request.toObject ? request.toObject() : { ...request };
    // the platform fee % the farmer is charged on worker pay now: the extension and add-worker popups show the same rate as the bill
    try {
      const rate = Number((await getWorkerFinancialSettings()).workerPlatformChargePercentage);
      requestData.platformChargeRate = Number.isFinite(rate) ? rate : null;
    } catch (_) { requestData.platformChargeRate = null; }

    // SECTION 22: Farmer panel must ONLY see Team Leader + member_accepted
    if (request.bookingMode === 'TEAM_LEADER' || request.requestType === 'team_leader') {
      const leaderIdStr = request.teamLeaderId ? request.teamLeaderId.toString() : null;
      const acceptedMemberIdStrs = Array.isArray(request.memberInvitations)
        ? request.memberInvitations
            .filter(inv => inv.status === 'member_accepted')
            .map(inv => inv.workerId.toString())
        : [];

      requestData.workerOffers = (requestData.workerOffers || []).filter(o => {
        const oIdStr = (o.workerId?._id || o.workerId)?.toString();
        if (leaderIdStr && oIdStr === leaderIdStr) return true;
        return acceptedMemberIdStrs.includes(oIdStr) || o.status === 'accepted';
      });
    }

    // Travel estimate per worker, shown before the farmer selects (the final amount is fixed at selection).
    // A team booking is one trip, so only the Team Leader carries it.
    if (confirmSvc.SELECTABLE.includes(request.status)) {
      try {
        const { getTravelRule, computeTravelCharge } = require('../../services/travelChargeService');
        const travelRule = await getTravelRule('worker');
        if (travelRule.enabled) {
          const isTL = request.bookingMode === 'TEAM_LEADER' || request.requestType === 'team_leader';
          const leaderStr = request.teamLeaderId ? request.teamLeaderId.toString() : null;
          await Promise.all((requestData.workerOffers || []).map(async (o) => {
            const wId = (o.workerId?._id || o.workerId)?.toString();
            if (!wId || !['pending', 'accepted', 'selected'].includes(o.status)) return;
            if (isTL && wId !== leaderStr) return;
            const c = await computeTravelCharge({ role: 'worker', from: o.workerId?.location, to: request.location, rule: travelRule });
            if (c.applies) {
              o.travelEstimate = { amount: c.total, distanceKm: c.distanceKm, outboundAmount: c.outboundAmount, returnAmount: c.returnAmount, capped: c.capped };
            }
          }));
        }
      } catch (travelErr) {
        console.warn('[getFarmerRequestById] travel estimate skipped:', travelErr.message);
      }
    }

    requestData.paymentSummary = buildFarmerPaymentSummary(request, assignments, null, confirmedExtensions);
    requestData.confirmedExtensions = confirmedExtensions;

    // Add-on requests (extra workers added later) of this booking, and the booking this one is an add-on of. Display only.
    try {
      const { attachRequestCards } = require('../../services/farmerRequestCardService');
      const addOns = await WorkerBookingRequest.find({ addOnOfRequestId: request._id, farmerId: request.farmerId })
        .select('workTitle status bookingType numberOfDays startDate requiredWorkers addOnOfRequestId workerOffers dispatchedTo selectedWorkerIds financialSnapshot paymentStatus refundAmount createdAt')
        .sort({ createdAt: 1 }).lean();
      requestData.addOns = await attachRequestCards(addOns);
      if (request.addOnOfRequestId) {
        const parentDoc = await WorkerBookingRequest.findById(request.addOnOfRequestId).select('workTitle').lean();
        if (parentDoc) requestData.addOnOf = { id: String(parentDoc._id), title: parentDoc.workTitle };
      }
    } catch (addOnErr) {
      console.warn('[getFarmerRequestById] add-on links skipped:', addOnErr.message);
    }

    return res.json({ success: true, data: require('../../utils/closedBookingPrivacy').hideContactsIfClosed(requestData) });
  } catch (err) {
    console.error('[getFarmerRequestById]', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch request.' });
  }
};

// â”€â”€â”€ Controller: getWorkerPendingFarmerRequests (worker-side) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
/**
 * GET /api/workers/farmer-requests/pending
 * Returns all active farmer broadcast requests where this worker is pending.
 */
exports.getWorkerPendingFarmerRequests = async (req, res) => {
  try {
    const workerId = req.user._id;
    
    // Find requests that are pending AND where this worker is in dispatchedTo or directly assigned
    // Exclude expired requests and requests where worker has already submitted an offer
    const pendingRequests = await WorkerBookingRequest.find({
      status: { $in: ['pending', 'matching', 'requested'] },
      expiresAt: { $gt: new Date() },
      $or: [
        {
          dispatchedTo: {
            $elemMatch: {
              workerId: workerId,
              status: { $in: ['pending', 'notified'] }
            }
          }
        },
        {
          // directly addressed to this worker, as long as they have not already accepted or declined it
          workerId: workerId,
          dispatchedTo: { $not: { $elemMatch: { workerId: workerId, status: { $in: ['accepted', 'rejected'] } } } }
        }
      ],
      'workerOffers.workerId': { $ne: workerId }
    })
      .populate('farmerId', 'name phone profilePhoto')
      .sort({ createdAt: -1 });

    // Server-side authoritative expiry validation:
    // Filter out and auto-expire any request whose scheduled window has already completely elapsed
    const now = new Date();
    const workerDoc = await Worker.findById(workerId).select('location').lean();
    const validPendingRequests = [];

    for (const reqDoc of pendingRequests) {
      const evalResult = isBookingExpired(reqDoc, now);
      if (evalResult.isExpired) {
        // Asynchronously transition to expired in database
        expireWorkerBookingRequest(reqDoc, evalResult.reason).catch(e => console.warn('[AutoExpire Error]:', e.message));
      } else {
        const plain = reqDoc.toObject ? reqDoc.toObject() : { ...reqDoc };
        const disp = (plain.dispatchedTo || []).find(d => String(d.workerId) === String(workerId));
        plain.distanceKm = disp?.distanceKm ?? computeWorkerDistanceKm(workerDoc?.location, plain.location);
        validPendingRequests.push(plain);
      }
    }

    return res.json({ success: true, data: await require('../../services/addOnService').attachAddOnOf(validPendingRequests) });
  } catch (err) {
    console.error('[getWorkerPendingFarmerRequests]', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch pending requests.' });
  }
};

/**
 * GET /api/workers/farmer-requests/member-invites
 * GET /api/workers/group-requests/member-invites
 * Returns all active, pending invitations for the authenticated worker.
 */
exports.getMemberInvites = async (req, res) => {
  try {
    const workerId = req.user._id;
    // includeCrew=1 (Group Bookings page): also the jobs the leader already put this member on, while the farmer
    // has not paid, so the member can opt out. The pop-up alert never asks for these.
    const includeCrew = String(req.query.includeCrew || '') === '1';

    // 1. Check WorkerBookingRequest (Farmer broadcast routed to Team Leader)
    const bookingRequests = await WorkerBookingRequest.find({
      $or: [
        {
          'memberInvitations': { $elemMatch: { workerId: workerId, status: { $in: ['member_pending', 'pending'] } } },
          status: { $nin: ['cancelled', 'expired', 'completed', 'rejected'] }
        },
        ...(includeCrew ? [{
          'memberInvitations': { $elemMatch: { workerId: workerId, status: 'member_accepted' } },
          status: { $in: OPEN_FOR_CREW },
          paymentStatus: { $nin: ['processing', 'success'] }
        }] : [])
      ],
      expiresAt: { $gt: new Date() }
    })
      .populate('teamLeaderId', 'name phone profilePicture profilePhoto rating')
      .populate('farmerId', 'name phone profilePicture avatar profilePhoto')
      .sort({ createdAt: -1 })
      .lean();

    // 2. Check WorkerGroupRequest (Direct group booking to Team Leader)
    const groupRequests = await WorkerGroupRequest.find({
      'memberRequests': {
        $elemMatch: {
          workerId: workerId,
          status: { $in: ['member_pending', 'pending'] }
        }
      },
      status: { $in: ['collecting_members', 'selection_pending'] },
      expiresAt: { $gt: new Date() }
    })
      .populate('teamLeaderId', 'name phone profilePicture profilePhoto rating')
      .populate('farmerId', 'name phone profilePicture avatar profilePhoto')
      .sort({ createdAt: -1 })
      .lean();

    const normalizedInvites = [];
    const now = new Date();
    const workerLocDoc = await Worker.findById(workerId).select('location').lean();

    // Map bookingRequests (filtering out expired)
    for (const br of bookingRequests) {
      const evalResult = isBookingExpired(br, now);
      if (evalResult.isExpired) {
        expireWorkerBookingRequest(br, evalResult.reason).catch(e => console.warn('[AutoExpire Error]:', e.message));
        continue;
      }

      const invite = (br.memberInvitations || []).find(
        m => m.workerId?.toString() === workerId.toString() &&
          (m.status === 'member_pending' || m.status === 'pending' || (includeCrew && m.status === 'member_accepted'))
      );
      if (!invite) continue;
      const onCrew = invite.status === 'member_accepted';

      normalizedInvites.push({
        requestId:       br._id.toString(),
        offerId:         invite._id ? invite._id.toString() : `${br._id}_${workerId}`,
        requestType:     'TEAM_MEMBER_INVITATION',
        isTeamInvite:    true,
        status:          onCrew ? 'member_accepted' : 'member_pending',
        alreadyOnCrew:   onCrew,
        source:          'WorkerBookingRequest',
        teamLeader: {
          id:     br.teamLeaderId?._id?.toString() || '',
          name:   br.teamLeaderId?.name || 'Team Leader',
          phone:  br.teamLeaderId?.phone || '',
          rating: br.teamLeaderId?.rating || 0
        },
        farmer: {
          id:           br.farmerId?._id?.toString() || '',
          name:         br.farmerId?.name || 'Farmer',
          phone:        br.farmerId?.phone || '',
          profileImage: br.farmerId?.profilePicture || br.farmerId?.avatar || br.farmerId?.profilePhoto || ''
        },
        job: {
          title:        br.workTitle || br.workCategory || 'Farm Work',
          category:     br.workCategory || '',
          description:  br.workDescription || '',
          skills:       br.requiredSkills || [],
          date:         br.bookingType === 'DAILY' ? br.startDate : br.scheduledDate,
          startTime:    br.startTime || '',
          endTime:      br.endTime || '',
          duration:     br.bookingType === 'DAILY' ? `${br.numberOfDays || 1} day(s)` : (br.bookingType === 'THEKA' ? 'Fixed task (no time limit)' : `${br.durationMinutes || 60} mins`),
          location:     typeof br.location === 'object' && br.location !== null
                          ? [br.location.addressLine1, br.location.city, br.location.state].filter(Boolean).join(', ') || 'Farmer Location'
                          : (br.location || 'Location Provided'),
          bookingType:  br.bookingType || 'HOURLY',
          numberOfDays: br.numberOfDays || null,
          startDate:    br.startDate || null,
          requiredWorkers: br.requiredWorkers || 1
        },
        offeredRate:  invite.offeredRate || br.farmerOfferedRate || br.minRate || 0,
        // a THEKA booking is always a fixed contract price (invites made before this fix were stored as 'hourly')
        rateUnit:     br.bookingType === 'THEKA' ? 'theka' : (invite.rateUnit || br.rateUnit || (br.bookingType === 'DAILY' ? 'daily' : 'hourly')),
        distanceKm:   computeWorkerDistanceKm(workerLocDoc?.location, br.location),
        createdAt:    invite.invitedAt || br.createdAt
      });
    }

    // Map groupRequests
    for (const gr of groupRequests) {
      const evalResult = isBookingExpired(gr, now);
      if (evalResult.isExpired) {
        if (gr.status !== 'expired') {
          WorkerGroupRequest.findByIdAndUpdate(gr._id, { status: 'expired' }).catch(() => {});
        }
        continue;
      }

      const invite = (gr.memberRequests || []).find(
        m => m.workerId?.toString() === workerId.toString() && (m.status === 'member_pending' || m.status === 'pending')
      );
      if (!invite) continue;

      normalizedInvites.push({
        requestId:       gr._id.toString(),
        offerId:         invite._id ? invite._id.toString() : `${gr._id}_${workerId}`,
        requestType:     'TEAM_MEMBER_INVITATION',
        isTeamInvite:    true,
        status:          'member_pending',
        source:          'WorkerGroupRequest',
        teamLeader: {
          id:     gr.teamLeaderId?._id?.toString() || '',
          name:   gr.teamLeaderId?.name || 'Team Leader',
          phone:  gr.teamLeaderId?.phone || '',
          rating: gr.teamLeaderId?.rating || 0
        },
        farmer: {
          id:           gr.farmerId?._id?.toString() || '',
          name:         gr.farmerId?.name || 'Farmer',
          phone:        gr.farmerId?.phone || '',
          profileImage: gr.farmerId?.profilePicture || gr.farmerId?.avatar || gr.farmerId?.profilePhoto || ''
        },
        job: {
          title:        gr.workTitle || gr.workCategory || 'Farm Work',
          category:     gr.workCategory || '',
          description:  gr.workDescription || '',
          skills:       gr.requiredSkills || [],
          date:         gr.bookingType === 'DAILY' ? gr.startDate : gr.scheduledDate,
          startTime:    gr.startTime || '',
          endTime:      gr.endTime || '',
          duration:     gr.bookingType === 'DAILY' ? `${gr.numberOfDays || 1} day(s)` : `${gr.durationMinutes || 60} mins`,
          location:     typeof gr.location === 'object' && gr.location !== null
                          ? [gr.location.addressLine1, gr.location.city, gr.location.state].filter(Boolean).join(', ') || 'Farmer Location'
                          : (gr.location || 'Location Provided'),
          bookingType:  gr.bookingType || 'HOURLY',
          numberOfDays: gr.numberOfDays || null,
          startDate:    gr.startDate || null,
          requiredWorkers: gr.requiredWorkers || 1
        },
        offeredRate:  gr.agreedRatePerWorker || gr.farmerOfferedRatePerWorker || gr.leaderRate || 0,
        rateUnit:     gr.rateUnit || (gr.bookingType === 'DAILY' ? 'daily' : 'hourly'),
        createdAt:    gr.createdAt
      });
    }

    return res.json({ success: true, data: normalizedInvites });
  } catch (err) {
    console.error('[getMemberInvites]', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch member invitations.' });
  }
};

const OPEN_FOR_CREW = ['pending', 'matching', 'awaiting_farmer_confirmation'];

/** Leader + members still on the crew (the leader is counted only while the request is claimed). */
const crewCount = (r) => (r.teamLeaderId ? 1 : 0) + (r.memberInvitations || []).filter(m => m.status === 'member_accepted').length;

/**
 * A member the Team Leader put on the crew says they can't make it. Allowed only while the farmer has not paid.
 * The member leaves the crew and the farmer's options; if the farmer had already selected them, that selection is
 * cleared (the price was built with them) and the farmer picks again. The request stays with this leader, who can
 * add a replacement (addCrewMember); it never falls back to independent workers because of an opt-out.
 */
async function optOutOfCrew({ res, bookingReq, workerId, workerDoc }) {
  const wOid = new mongoose.Types.ObjectId(String(workerId));
  const now = new Date();
  const out = await WorkerBookingRequest.findOneAndUpdate(
    {
      _id: bookingReq._id,
      status: { $in: OPEN_FOR_CREW },
      paymentStatus: { $nin: ['processing', 'success'] },
      memberInvitations: { $elemMatch: { workerId: wOid, status: 'member_accepted' } }
    },
    {
      $set: {
        'memberInvitations.$[m].status': 'member_rejected',
        'memberInvitations.$[m].respondedAt': now,
        'memberInvitations.$[m].optedOut': true,
        'workerOffers.$[o].status': 'rejected'
      }
    },
    { new: true, arrayFilters: [{ 'm.workerId': wOid, 'm.status': 'member_accepted' }, { 'o.workerId': wOid }] }
  );
  if (!out) {
    return res.status(409).json({ success: false, message: 'The farmer has already paid for this job. Please talk to your Team Leader.' });
  }

  const wasSelected = (out.selectedWorkerIds || []).map(String).includes(String(workerId));
  const finalDoc = await WorkerBookingRequest.findOneAndUpdate(
    { _id: out._id, paymentStatus: { $nin: ['processing', 'success'] } },
    {
      $set: {
        acceptedWorkersCount: crewCount(out),
        // the farmer's price included this member: clear it so they choose again (an order made for it is detached)
        ...(wasSelected ? { selectedWorkerIds: [], razorpayOrderId: null, 'workerOffers.$[sel].status': 'accepted' } : {})
      },
      ...(wasSelected ? { $unset: { financialSnapshot: '' } } : {})
    },
    { new: true, ...(wasSelected ? { arrayFilters: [{ 'sel.status': 'selected' }] } : {}) }
  ) || out;

  const leaderId = finalDoc.teamLeaderId ? String(finalDoc.teamLeaderId) : null;
  const farmerId = finalDoc.farmerId ? String(finalDoc.farmerId) : null;
  const name = workerDoc?.name || 'A team member';
  const title = finalDoc.workTitle || 'Farm Work';
  const crew = crewCount(finalDoc);

  if (leaderId) {
    await notify({
      recipientType: 'worker', recipientId: leaderId, type: 'team_member_opted_out',
      title: `${name} can't make it`,
      message: `${name} opted out of "${title}". The crew is ${crew}/${finalDoc.requiredWorkers}. Add a replacement from Group Bookings before the farmer pays.`,
      relatedId: finalDoc._id, relatedType: 'WorkerBookingRequest',
      data: { requestId: finalDoc._id, memberId: String(workerId), link: '/worker/group-requests', isFarmerBroadcast: false }
    });
    for (const room of [`worker_${leaderId}`, `worker:${leaderId}`]) {
      emitSafe(room, 'team_member_response', { requestId: finalDoc._id, memberId: String(workerId), memberName: name, status: 'opted_out', respondedAt: now });
      emitSafe(room, 'workerJobsUpdated', {});
    }
  }
  if (farmerId) {
    await notify({
      recipientType: 'user', recipientId: farmerId, type: 'team_member_opted_out',
      title: `${name} can't make it`,
      message: wasSelected
        ? `${name} left the team for "${title}". Please choose your workers again. The Team Leader can add a replacement.`
        : `${name} left the team for "${title}". The Team Leader can add a replacement, or you can go ahead with ${crew} worker(s).`,
      relatedId: finalDoc._id, relatedType: 'WorkerBookingRequest',
      data: { requestId: finalDoc._id, link: `/user/farmer-worker-request/${finalDoc._id}`, isFarmerBroadcast: false }
    });
    for (const room of [`user_${farmerId}`, `user:${farmerId}`]) {
      emitSafe(room, 'team_member_status_updated', { requestId: finalDoc._id, member: { _id: String(workerId), name }, status: 'opted_out', message: `${name} can't make it.` });
      emitSafe(room, 'userBookingsUpdated', {});
    }
  }
  emitSafe(`worker_${workerId}`, 'workerJobsUpdated', {});

  return res.json({ success: true, message: 'You have left this job. Your Team Leader has been told.', data: { crew, requiredWorkers: finalDoc.requiredWorkers } });
}

/**
 * PATCH /api/workers/farmer-request/:id/crew-add   body: { memberId }
 * The Team Leader adds a member to a crew that is short (someone opted out), until the farmer pays.
 * Like the leader's first pick, the member is on the crew straight away and can opt out.
 */
exports.addCrewMember = async (req, res) => {
  try {
    const leaderId = String(req.user._id);
    const memberId = String(req.body?.memberId || '');
    if (!OID(memberId) || memberId === leaderId) {
      return res.status(400).json({ success: false, message: 'Pick a member of your team.' });
    }

    const request = await WorkerBookingRequest.findOne({ _id: req.params.id, teamLeaderId: leaderId, bookingMode: 'TEAM_LEADER' });
    if (!request) return res.status(404).json({ success: false, message: 'Job not found.' });
    if (!OPEN_FOR_CREW.includes(request.status) || ['processing', 'success'].includes(request.paymentStatus)) {
      return res.status(409).json({ success: false, message: 'The farmer has already paid or closed this job. The crew can no longer change.' });
    }
    if (isBookingExpired(request).isExpired) {
      return res.status(410).json({ success: false, message: 'This job has expired.' });
    }
    const crewNow = crewCount(request);
    if (crewNow >= (request.requiredWorkers || 1)) {
      return res.status(409).json({ success: false, message: 'Your crew is already full for this job.' });
    }
    const existing = (request.memberInvitations || []).find(m => String(m.workerId) === memberId);
    if (existing?.status === 'member_accepted') {
      return res.status(409).json({ success: false, message: 'This member is already on the crew.' });
    }
    if (existing?.optedOut) {
      return res.status(409).json({ success: false, message: 'This member said they can\'t make it. Pick someone else.' });
    }

    const [leader, member] = await Promise.all([
      Worker.findById(leaderId).select('name phone rating teamId'),
      Worker.findById(memberId).select('name phone teamId status isOfflineMember isActive isRestricted isDeleted approvalStatus skills serviceCategories location')
    ]);
    if (!leader?.teamId || !member || String(member.teamId) !== String(leader.teamId)) {
      return res.status(403).json({ success: false, message: 'This worker is not in your team.' });
    }
    if (member.isActive === false || member.isRestricted === true || member.isDeleted === true || ['rejected', 'suspended'].includes(member.approvalStatus)) {
      return res.status(409).json({ success: false, message: `${member.name} can't take jobs right now.` });
    }
    if (await hasOverdueUnclosedWork(memberId)) {
      return res.status(409).json({ success: false, message: `${member.name} has an unfinished job past its end time.` });
    }
    if (!member.isOfflineMember && !ONLINE_STATUSES.includes(String(member.status || '').toUpperCase())) {
      return res.status(409).json({ success: false, message: `${member.name} is not online.` });
    }
    if (!isWorkerSkillMatch(member.skills, request.requiredSkills, member.serviceCategories)) {
      return res.status(409).json({ success: false, message: `${member.name}'s skills don't match this job.` });
    }
    const busy = request.bookingType === 'DAILY'
      ? await hasDailyConflict(memberId, request.startDate, request.endDate, request._id)
      : await hasTimeConflict(memberId, request.scheduledDate, request.startTime, request.endTime, request._id);
    if (busy) return res.status(409).json({ success: false, message: `${member.name} has another job at this time.` });

    // the member works at the rate the leader quoted for the crew
    const leaderOffer = (request.workerOffers || []).find(o => String(o.workerId) === leaderId);
    const offeredRate = Number(leaderOffer?.offeredRate) || Number(request.maxRate || request.farmerOfferedRate || request.minRate || 0);
    const rateUnit = request.bookingType === 'THEKA' ? 'theka' : (request.rateUnit || (request.bookingType === 'DAILY' ? 'daily' : 'hourly'));
    const now = new Date();
    const mOid = new mongoose.Types.ObjectId(memberId);

    // optimistic: only if nobody changed the crew size meanwhile, and still unpaid
    const guard = {
      _id: request._id, teamLeaderId: request.teamLeaderId,
      status: { $in: OPEN_FOR_CREW }, paymentStatus: { $nin: ['processing', 'success'] },
      acceptedWorkersCount: request.acceptedWorkersCount ?? null,
      memberInvitations: { $not: { $elemMatch: { workerId: mOid, status: 'member_accepted' } } }
    };
    const fill = crewNow + 1 >= (request.requiredWorkers || 1);
    const setCommon = { acceptedWorkersCount: crewNow + 1, ...(fill ? { status: 'awaiting_farmer_confirmation', teamLeaderFallbackAt: null } : {}) };
    const added = existing
      ? await WorkerBookingRequest.findOneAndUpdate(guard, {
          $set: { ...setCommon, 'memberInvitations.$[m].status': 'member_accepted', 'memberInvitations.$[m].respondedAt': now, 'memberInvitations.$[m].offeredRate': offeredRate, 'memberInvitations.$[m].rateUnit': rateUnit }
        }, { new: true, arrayFilters: [{ 'm.workerId': mOid }] })
      : await WorkerBookingRequest.findOneAndUpdate(guard, {
          $set: setCommon,
          $push: { memberInvitations: { workerId: mOid, leaderId: request.teamLeaderId, offeredRate, rateUnit, status: 'member_accepted', invitedAt: now, respondedAt: now } }
        }, { new: true });
    if (!added) {
      return res.status(409).json({ success: false, message: 'The job changed while adding. Please refresh and try again.' });
    }

    // the farmer's options: one accepted offer per worker
    const upd = await WorkerBookingRequest.updateOne(
      { _id: request._id, 'workerOffers.workerId': mOid },
      { $set: { 'workerOffers.$.status': 'accepted', 'workerOffers.$.offeredRate': offeredRate, 'workerOffers.$.submittedAt': now } }
    );
    if (upd.matchedCount === 0) {
      await WorkerBookingRequest.updateOne(
        { _id: request._id, 'workerOffers.workerId': { $ne: mOid } },
        { $push: { workerOffers: { workerId: mOid, offeredRate, status: 'accepted', submittedAt: now } } }
      );
    }

    const title = request.workTitle || 'Farm Work';
    if (!member.isOfflineMember) {
      const alert = {
        requestId: String(request._id), offerId: `${request._id}_${memberId}`,
        requestType: 'TEAM_MEMBER_INVITATION', isTeamInvite: true, status: 'member_accepted', alreadyOnCrew: true,
        source: 'WorkerBookingRequest',
        teamLeader: { id: leaderId, name: leader.name || 'Team Leader', phone: leader.phone || '', rating: leader.rating || 0 },
        job: {
          title, category: request.workCategory || '', description: request.workDescription || '', skills: request.requiredSkills || [],
          date: request.bookingType === 'DAILY' ? request.startDate : request.scheduledDate,
          startTime: request.startTime || '', endTime: request.endTime || '',
          bookingType: request.bookingType || 'HOURLY', numberOfDays: request.numberOfDays || null, startDate: request.startDate || null,
          requiredWorkers: request.requiredWorkers || 1,
          location: typeof request.location === 'object' && request.location !== null
            ? [request.location.addressLine1, request.location.city, request.location.state].filter(Boolean).join(', ') || 'Farmer Location'
            : (request.location || 'Location Provided')
        },
        offeredRate, rateUnit, distanceKm: computeWorkerDistanceKm(member.location, request.location)
      };
      emitSafe(`worker_${memberId}`, 'team_member_invitation', alert);
      emitSafe(`worker_${memberId}`, 'workerJobsUpdated', {});
      sendNotificationToWorker(memberId, {
        title: '👥 Added to a team job',
        body: `${leader.name || 'Your Team Leader'} added you to ${title}. Can't make it? Tap to opt out.`,
        channelId: 'booking_alerts', sound: 'booking_alert', priority: 'high',
        data: {
          type: 'team_member_invitation', notificationType: 'team_member_invitation',
          requestId: String(request._id), bookingId: String(request._id), workTitle: String(title),
          leaderName: String(leader.name || 'Team Leader'), alreadyOnCrew: 'true', link: '/worker/group-requests',
          channelId: 'booking_alerts', sound: 'booking_alert', isUrgentBooking: 'true'
        }
      }).catch(e => console.warn('[FCM] crew-add notification failed:', e.message));
      Notification.create({
        workerId: memberId, type: 'team_member_invitation', title: '👥 Added to a team job',
        message: `${leader.name || 'Your Team Leader'} added you to ${title}. If you can't make it, opt out from Group Bookings before the farmer pays.`,
        relatedId: request._id, relatedType: 'WorkerBookingRequest', data: { requestId: request._id }
      }).catch(() => {});
    }

    const farmerId = request.farmerId ? String(request.farmerId) : null;
    if (farmerId) {
      for (const room of [`user_${farmerId}`, `user:${farmerId}`]) {
        emitSafe(room, 'team_member_status_updated', {
          requestId: request._id,
          member: { _id: memberId, name: member.name, phone: member.phone, skills: member.skills || [] },
          status: 'accepted', message: `${member.name} joined the team.`
        });
        emitSafe(room, 'userBookingsUpdated', {});
      }
    }

    return res.json({ success: true, message: `${member.name} added to the crew.`, data: { crew: crewNow + 1, requiredWorkers: request.requiredWorkers } });
  } catch (err) {
    console.error('[addCrewMember]', err);
    return res.status(500).json({ success: false, message: 'Failed to add the member.' });
  }
};

/**
 * PATCH /api/workers/farmer-request/:id/member-respond
 * PATCH /api/workers/group-request/:id/member-respond
 * Authenticated team member accepts or declines an invitation.
 * body: { action: 'accept' | 'reject' }
 */
exports.memberRespondToRequest = async (req, res) => {
  try {
    const workerId = req.user._id.toString();
    const { action } = req.body;
    const requestId = req.params.id;

    if (!['accept', 'reject'].includes(action)) {
      return res.status(400).json({ success: false, message: 'Action must be "accept" or "reject".' });
    }

    const workerDoc = await Worker.findById(workerId).select('name phone skills rating profilePicture profilePhoto isActive isRestricted approvalStatus');
    if (!workerDoc) {
      return res.status(404).json({ success: false, message: 'Worker profile not found.' });
    }

    const newStatus = action === 'accept' ? 'member_accepted' : 'member_rejected';
    const respondedAt = new Date();

    // 1. Try finding in WorkerBookingRequest
    const bookingReq = await WorkerBookingRequest.findOne({
      _id: requestId,
      'memberInvitations.workerId': workerId
    });

    if (bookingReq) {
      const expiryEval = isBookingExpired(bookingReq);
      const isTerminal = ['cancelled', 'rejected', 'expired'].includes(bookingReq.status);

      if (expiryEval.isExpired || isTerminal) {
        if (!isTerminal) {
          await expireWorkerBookingRequest(bookingReq, expiryEval.reason);
        }

        if (action === 'reject') {
          await WorkerBookingRequest.updateOne(
            { _id: bookingReq._id, 'memberInvitations.workerId': workerId },
            {
              $set: {
                'memberInvitations.$.status': 'member_rejected',
                'memberInvitations.$.respondedAt': new Date()
              }
            }
          );
          return res.json({
            success: true,
            message: 'Invitation has expired and has been dismissed.',
            isExpired: true
          });
        }

        return res.status(410).json({
          success: false,
          message: `This request is no longer active (${bookingReq.status || 'expired'}).`,
          isExpired: true
        });
      }

      // Only while the request is still being filled (confirmed / in-progress / completed bookings are closed).
      if (!['pending', 'matching', 'awaiting_farmer_confirmation'].includes(bookingReq.status) ||
          ['success', 'processing'].includes(bookingReq.paymentStatus)) {
        return res.status(409).json({ success: false, message: 'This job is no longer accepting team members.' });
      }

      let invite = bookingReq.memberInvitations.find(m => m.workerId.toString() === workerId);
      if (!invite) {
        return res.status(404).json({ success: false, message: 'Invitation not found for this worker.' });
      }
      if (invite.status === 'member_accepted' && action === 'accept') {
        return res.json({ success: true, message: 'You have already accepted this invitation.', data: bookingReq });
      }
      if (invite.status === 'member_accepted' && action === 'reject') {
        // The leader put this member on the crew; they can still opt out until the farmer pays.
        return optOutOfCrew({ res, bookingReq, workerId, workerDoc });
      }
      if (invite.status === 'member_rejected') {
        if (action === 'reject') {
          return res.json({ success: true, message: 'You have already declined this invitation.' });
        }
        return res.status(400).json({ success: false, message: 'You have already declined this invitation.' });
      }
      if (invite.status === 'member_expired') {
        if (action === 'reject') {
          return res.json({ success: true, message: 'Invitation was expired and has been dismissed.', isExpired: true });
        }
        return res.status(410).json({ success: false, message: 'This invitation has expired.' });
      }

      // Eligibility + conflict are decided BEFORE anything is written.
      if (action === 'accept') {
        if (workerDoc.isActive === false || workerDoc.isRestricted === true || ['rejected', 'suspended'].includes(workerDoc.approvalStatus)) {
          return res.status(403).json({ success: false, message: 'Your account is not eligible to accept requests.' });
        }
        if (await hasOverdueUnclosedWork(workerId)) {
          return res.status(403).json({ success: false, message: OVERDUE_BLOCK_MSG });
        }
        const conflict = bookingReq.bookingType === 'DAILY'
          ? await hasDailyConflict(workerId, bookingReq.startDate, bookingReq.endDate, bookingReq._id)
          : await hasTimeConflict(workerId, bookingReq.scheduledDate, bookingReq.startTime, bookingReq.endTime, bookingReq._id);

        if (conflict) {
          await WorkerBookingRequest.updateOne(
            { _id: bookingReq._id, memberInvitations: { $elemMatch: { workerId, status: 'member_pending' } } },
            { $set: { 'memberInvitations.$.status': 'member_rejected', 'memberInvitations.$.respondedAt': respondedAt } }
          );
          return res.status(409).json({ success: false, message: 'You have a conflicting booking for this time slot.' });
        }
      }

      // Atomic answer (exactly one transition member_pending → accepted/rejected, only while the request is open).
      const answered = await WorkerBookingRequest.findOneAndUpdate(
        {
          _id: bookingReq._id,
          status: { $in: ['pending', 'matching', 'awaiting_farmer_confirmation'] },
          paymentStatus: { $nin: ['processing', 'success'] },
          memberInvitations: { $elemMatch: { workerId, status: 'member_pending' } }
        },
        { $set: { 'memberInvitations.$.status': newStatus, 'memberInvitations.$.respondedAt': respondedAt } },
        { new: true }
      );
      if (!answered) {
        return res.status(409).json({ success: false, message: 'This invitation can no longer be answered.' });
      }
      invite = answered.memberInvitations.find(m => m.workerId.toString() === workerId);

      // Keep the farmer-facing offer in sync (one offer per worker).
      if (action === 'accept') {
        const upd = await WorkerBookingRequest.updateOne(
          { _id: bookingReq._id, 'workerOffers.workerId': workerId },
          { $set: { 'workerOffers.$.status': 'accepted', 'workerOffers.$.offeredRate': invite.offeredRate, 'workerOffers.$.submittedAt': respondedAt } }
        );
        if (upd.matchedCount === 0) {
          await WorkerBookingRequest.updateOne(
            { _id: bookingReq._id, 'workerOffers.workerId': { $ne: workerId } },
            { $push: { workerOffers: { workerId, offeredRate: invite.offeredRate, status: 'accepted', submittedAt: respondedAt } } }
          );
        }
      } else {
        await WorkerBookingRequest.updateOne({ _id: bookingReq._id }, { $set: { 'workerOffers.$[o].status': 'rejected' } }, { arrayFilters: [{ 'o.workerId': workerId }] });
      }

      // Everyone needed has accepted? Count from fresh state and move the request forward (only while still open).
      const fresh = await WorkerBookingRequest.findById(bookingReq._id);
      const acceptedMembersCount = (fresh.memberInvitations || []).filter(m => m.status === 'member_accepted').length;
      const pendingMembersCount = (fresh.memberInvitations || []).filter(m => m.status === 'member_pending').length;
      const totalAccepted = 1 + acceptedMembersCount; // Leader + accepted members
      await WorkerBookingRequest.updateOne(
        { _id: fresh._id, status: { $in: ['pending', 'matching', 'awaiting_farmer_confirmation'] } },
        {
          $set: {
            acceptedWorkersCount: totalAccepted,
            ...(totalAccepted >= fresh.requiredWorkers ? { status: 'awaiting_farmer_confirmation', teamLeaderFallbackAt: null } : {})
          }
        }
      );

      // If a member declined and the remaining team invitations can no longer fulfill requiredWorkers,
      // fall back to independent workers immediately instead of leaving the request stuck.
      if (action === 'reject' && ['pending', 'matching'].includes(fresh.status) && (totalAccepted + pendingMembersCount) < fresh.requiredWorkers) {
        await fallbackToIndependentWorkers(fresh._id, { reason: 'team_member_declined' });
      }

      const rawLeaderId = invite.leaderId || bookingReq.teamLeaderId;
      const leaderId = (rawLeaderId?._id || rawLeaderId)?.toString();
      const rawFarmerId = bookingReq.farmerId || bookingReq.userId;
      const farmerId = (rawFarmerId?._id || rawFarmerId)?.toString();

      // Real-time update to Team Leader
      if (leaderId) {
        emitSafe(`worker_${leaderId}`, 'team_member_response', {
          requestId: bookingReq._id,
          memberId: workerId,
          memberName: workerDoc.name,
          status: action === 'accept' ? 'accepted' : 'declined',
          respondedAt
        });
        emitSafe(`worker:${leaderId}`, 'team_member_response', {
          requestId: bookingReq._id,
          memberId: workerId,
          memberName: workerDoc.name,
          status: action === 'accept' ? 'accepted' : 'declined',
          respondedAt
        });
        emitSafe(`worker_${leaderId}`, 'workerJobsUpdated', {});
        emitSafe(`worker:${leaderId}`, 'workerJobsUpdated', {});
      }

      // Real-time update to Farmer (ONLY if accepted!)
      if (action === 'accept' && farmerId) {
        emitSafe(`user_${farmerId}`, 'team_member_status_updated', {
          requestId: bookingReq._id,
          member: {
            _id: workerId,
            name: workerDoc.name,
            phone: workerDoc.phone,
            rating: workerDoc.rating || 0,
            skills: workerDoc.skills || [],
            profilePhoto: workerDoc.profilePicture || workerDoc.profilePhoto || ''
          },
          status: 'accepted',
          message: `${workerDoc.name} has accepted and is ready!`
        });
        emitSafe(`user:${farmerId}`, 'team_member_status_updated', {
          requestId: bookingReq._id,
          member: {
            _id: workerId,
            name: workerDoc.name,
            phone: workerDoc.phone,
            rating: workerDoc.rating || 0,
            skills: workerDoc.skills || [],
            profilePhoto: workerDoc.profilePicture || workerDoc.profilePhoto || ''
          },
          status: 'accepted',
          message: `${workerDoc.name} has accepted and is ready!`
        });
        emitSafe(`user_${farmerId}`, 'userBookingsUpdated', {});
        emitSafe(`user:${farmerId}`, 'userBookingsUpdated', {});

        if (totalAccepted >= bookingReq.requiredWorkers) {
          notify({
            recipientType: 'user',
            recipientId:   farmerId,
            type:          'worker_booking_accepted',
            title:         '✅ Team Ready!',
            message:       `Your team of ${totalAccepted} workers has accepted and is ready for payment.`,
            relatedId:     bookingReq._id,
            relatedType:   'WorkerBookingRequest',
            data: { requestId: bookingReq._id, acceptedCount: totalAccepted, requiredWorkers: bookingReq.requiredWorkers }
          }).catch(() => {});
        }
      }

      return res.json({
        success: true,
        message: action === 'accept' ? 'Team job invitation accepted!' : 'Team job invitation declined.',
        data: { status: newStatus }
      });
    }

    // 2. Try finding in WorkerGroupRequest
    const groupReq = await WorkerGroupRequest.findOne({
      _id: requestId,
      'memberRequests.workerId': workerId
    });

    if (groupReq) {
      if (['cancelled', 'rejected', 'expired'].includes(groupReq.status)) {
        return res.status(410).json({ success: false, message: `This request is no longer active (${groupReq.status}).` });
      }
      if (groupReq.paymentStatus === 'success' || groupReq.status === 'confirmed') {
        return res.status(409).json({ success: false, message: 'Farmer has already completed payment. Invitation expired.' });
      }

      const invite = groupReq.memberRequests.find(m => m.workerId.toString() === workerId);
      if (!invite) {
        return res.status(404).json({ success: false, message: 'Invitation not found for this worker.' });
      }
      if (['accepted', 'member_accepted'].includes(invite.status) && action === 'accept') {
        return res.json({ success: true, message: 'You have already accepted this invitation.', data: groupReq });
      }
      if (['rejected', 'member_rejected'].includes(invite.status)) {
        return res.status(400).json({ success: false, message: 'You have already declined this invitation.' });
      }
      if (action === 'accept') {
        if (workerDoc.isActive === false || workerDoc.isRestricted === true || ['rejected', 'suspended'].includes(workerDoc.approvalStatus)) {
          return res.status(403).json({ success: false, message: 'Your account is not eligible to accept requests.' });
        }
        if (await hasOverdueUnclosedWork(workerId)) {
          return res.status(403).json({ success: false, message: OVERDUE_BLOCK_MSG });
        }
      }

      invite.status = action === 'accept' ? 'accepted' : 'rejected';
      invite.respondedAt = respondedAt;
      await groupReq.save();

      // Real-time to Team Leader
      emitSafe(`worker_${groupReq.teamLeaderId}`, 'team_member_response', {
        requestId: groupReq._id,
        memberId: workerId,
        memberName: workerDoc.name,
        status: action === 'accept' ? 'accepted' : 'declined',
        respondedAt
      });
      emitSafe(`worker_${groupReq.teamLeaderId}`, 'workerJobsUpdated', {});

      // Real-time to Farmer if accepted
      if (action === 'accept') {
        emitSafe(`user_${groupReq.farmerId}`, 'team_member_status_updated', {
          requestId: groupReq._id,
          member: {
            _id: workerId,
            name: workerDoc.name,
            phone: workerDoc.phone,
            rating: workerDoc.rating || 0,
            skills: workerDoc.skills || []
          },
          status: 'accepted',
          message: `${workerDoc.name} has accepted and is ready!`
        });
        emitSafe(`user_${groupReq.farmerId}`, 'userBookingsUpdated', {});
      }

      return res.json({
        success: true,
        message: action === 'accept' ? 'Team job invitation accepted!' : 'Team job invitation declined.',
        data: { status: invite.status }
      });
    }

    return res.status(404).json({ success: false, message: 'Invitation not found for this worker.' });
  } catch (err) {
    console.error('[memberRespondToRequest]', err);
    return res.status(500).json({ success: false, message: 'Failed to process response.' });
  }
};

// â”€â”€â”€ Controller: workerRespondToFarmerRequest (worker-side) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/**
 * PATCH /api/workers/farmer-request/:id/respond
 * Worker accepts or rejects a farmer broadcast request.
 */
exports.workerRespondToFarmerRequest = async (req, res) => {
  try {
    const workerId = req.user._id; // middleware always sets req.user (worker logged in as worker)
    const { action } = req.body;   // 'accept' | 'reject'

    if (!['accept', 'reject'].includes(action)) {
      return res.status(400).json({ success: false, message: 'action must be "accept" or "reject".' });
    }

    let request = await WorkerBookingRequest.findById(req.params.id);

    if (!request) {
      return res.status(404).json({ success: false, message: 'Request not found.' });
    }

    // Authoritative state check. A response is only meaningful while the request is still being filled.
    const RESPONDABLE = ['pending', 'matching', 'awaiting_farmer_confirmation'];
    const expiryEval = isBookingExpired(request);
    const isTerminal = !RESPONDABLE.includes(request.status);

    if (expiryEval.isExpired || isTerminal) {
      // Only requests still being filled may be expired here; a confirmed / in-progress booking is NEVER
      // expired or touched by a worker's response (that used to cancel paid, running jobs).
      if (!isTerminal && expiryEval.isExpired) {
        await expireWorkerBookingRequest(request, expiryEval.reason);
      }

      if (action === 'reject') {
        // Decline on a stale card: idempotently dismiss it for THIS worker only.
        await WorkerBookingRequest.updateOne(
          { _id: request._id, 'dispatchedTo.workerId': workerId },
          { $set: { 'dispatchedTo.$.status': 'rejected', 'dispatchedTo.$.respondedAt': new Date() } }
        );
        return res.json({
          success: true,
          message: 'Booking request is no longer active and has been dismissed from your alerts.',
          isExpired: true
        });
      }

      return res.status(isTerminal && !expiryEval.isExpired ? 409 : 410).json({
        success: false,
        message: isTerminal && !expiryEval.isExpired
          ? `This request is no longer accepting responses (status: ${request.status}).`
          : 'Booking request has expired and can no longer be accepted.',
        isExpired: expiryEval.isExpired
      });
    }

    // Only broadcast requests handled here
    if (!['independent_broadcast', 'team_leader'].includes(request.requestType)) {
      return res.status(400).json({ success: false, message: 'Invalid request type for this endpoint.' });
    }

    // Only an eligible worker may respond (active, approved, unrestricted) — role is enforced by the route guard.
    const respondingWorker = await Worker.findById(workerId).select('isActive isRestricted approvalStatus skills serviceCategories');
    if (!respondingWorker) {
      return res.status(404).json({ success: false, message: 'Worker profile not found.' });
    }
    if (action === 'accept' && (respondingWorker.isActive === false || respondingWorker.isRestricted === true ||
        ['rejected', 'suspended'].includes(respondingWorker.approvalStatus))) {
      return res.status(403).json({ success: false, message: 'Your account is not eligible to accept requests.' });
    }
    if (action === 'accept' && await hasOverdueUnclosedWork(workerId)) {
      return res.status(403).json({ success: false, message: OVERDUE_BLOCK_MSG });
    }

    // Verify this worker was dispatched to; an open-broadcast self-registration must also match the skills.
    let entry = request.dispatchedTo.find(d => d.workerId.toString() === workerId.toString());
    if (!entry && action === 'reject') {
      return res.json({ success: true, message: 'Nothing to decline.', isExpired: false });
    }
    if (!entry) {
      if (!isWorkerSkillMatch(respondingWorker.skills, request.requiredSkills, respondingWorker.serviceCategories)) {
        return res.status(403).json({ success: false, message: 'This request does not match your skills.' });
      }
      await WorkerBookingRequest.updateOne(
        { _id: request._id, 'dispatchedTo.workerId': { $ne: workerId } },
        { $push: { dispatchedTo: { workerId, status: 'pending', respondedAt: null } } }
      );
      request = await WorkerBookingRequest.findById(request._id);
      entry = request.dispatchedTo.find(d => d.workerId.toString() === workerId.toString());
    }

    // Idempotent check: if worker already accepted, return success
    if (entry.status === 'accepted' && action === 'accept') {
      return res.json({ success: true, message: 'You have already accepted this request.', data: request });
    }

    // Idempotent check: if worker already rejected and declines again, return success
    if (entry.status === 'rejected' && action === 'reject') {
      return res.json({ success: true, message: 'You have already declined this request.', data: request });
    }

    const newStatus = action === 'accept' ? 'accepted' : 'rejected';
    
    // Add or update workerOffers if accepted
    let updateObj = {
        $set: {
          'dispatchedTo.$.status':      newStatus,
          'dispatchedTo.$.respondedAt': new Date()
        }
    };
    
    let offersToAdd = [];
    let invitationsToCreate = [];
    let eligibleMembers = [];
    const skippedMembers = [];
    let acceptingWorker = null;
    let offeredRate = 0;

    if (action === 'accept') {
        offeredRate = Number(req.body.offeredRate);
        const maxBudget = Number(request.maxRate || request.farmerOfferedRate || request.minRate || 0);

        if (req.body.offeredRate === undefined || req.body.offeredRate === null || req.body.offeredRate === '' || workerBookingMath.isContractTheka(request)) {
            // a THEKA total is split equally: a worker accepts their share, there is no rate of their own to offer
            offeredRate = maxBudget;
        }
        if (!Number.isFinite(offeredRate) || offeredRate <= 0) {
            return res.status(400).json({ success: false, message: 'Your rate offer must be a positive number.' });
        }

        // Availability is decided BEFORE anything is written (no half-applied acceptance to roll back).
        const busy = request.bookingType === 'DAILY'
          ? await hasDailyConflict(workerId, request.startDate, request.endDate, request._id)
          : await hasTimeConflict(workerId, request.scheduledDate, request.startTime, request.endTime, request._id);
        if (busy) {
          return res.status(409).json({ success: false, message: 'You have a conflicting booking for this time slot. Cannot accept.' });
        }

        // Once the farmer has selected this worker at a price, that price is frozen until the farmer changes the selection
        const frozenRate = (request.financialSnapshot?.workerRates || []).find(r => String(r.workerId) === String(workerId));
        if (frozenRate && (request.selectedWorkerIds || []).map(String).includes(String(workerId)) &&
            Number(frozenRate.offeredRate) !== Number(offeredRate)) {
            return res.status(409).json({
                success: false,
                message: `The farmer has already selected you at ₹${frozenRate.offeredRate}. You can no longer change your rate.`
            });
        }

        // STRICT VALIDATION: Worker cannot exceed Farmer's maximum budget
        if (maxBudget > 0 && offeredRate > maxBudget) {
            return res.status(400).json({
                success: false,
                message: `Your rate offer (₹${offeredRate}) cannot exceed the Farmer's maximum budget of ₹${maxBudget}.`
            });
        }

        const isTeamLeaderReq = request.requestType === 'team_leader' || request.bookingMode === 'TEAM_LEADER';
        acceptingWorker = await Worker.findById(workerId);
        const isLeaderRole = ['TEAM_LEADER', 'team_leader', 'LEADER', 'leader'].includes(String(acceptingWorker?.workerType || ''));
        if (isTeamLeaderReq) {
            if (!isLeaderRole || !acceptingWorker?.teamId) {
                return res.status(403).json({
                    success: false,
                    message: 'Only a Team Leader with an active team can accept a Team Leader request.'
                });
            }
            // Atomic claim: exactly one leader can win the group booking, however many accept at once.
            // A NEW claim restarts the fallback timer: the leader's members get the full priority window from now to
            // answer (the old timer ran from the dispatch and could wipe an accepted leader while members were still
            // answering). The job is taken, so there is no outer wave of leaders any more.
            const membersWindowMs = Math.max(1, Number(request.routingSnapshot?.teamLeaderPriorityMinutes) || 5) * 60 * 1000;
            let claim = await WorkerBookingRequest.updateOne(
                { _id: request._id, status: { $in: RESPONDABLE }, teamLeaderId: null },
                { $set: { teamLeaderId: workerId, teamLeaderFallbackAt: new Date(Date.now() + membersWindowMs), teamLeaderWave2At: null } }
            );
            if (claim.matchedCount === 0) {
                // the same leader answering again keeps the timer it already has
                claim = await WorkerBookingRequest.updateOne(
                    { _id: request._id, status: { $in: RESPONDABLE }, teamLeaderId: workerId },
                    { $set: { teamLeaderId: workerId } }
                );
            }
            if (claim.matchedCount === 0) {
                return res.status(409).json({
                    success: false,
                    message: 'This group booking has already been claimed by another Team Leader.'
                });
            }
        }

        if (isTeamLeaderReq && acceptingWorker && isLeaderRole && acceptingWorker.teamId) {
            // Include Leader himself in workerOffers as accepted
            offersToAdd.push({
                workerId: workerId,
                offeredRate: offeredRate,
                status: 'accepted',
                submittedAt: new Date()
            });

            updateObj['$set']['teamLeaderId'] = workerId;

            // The leader picks exactly which members work this job. Picking them IS their acceptance: the leader
            // answers for the crew (members can still opt out until the farmer pays, see memberRespondToRequest).
            const neededMembersCount = Math.max(0, (request.requiredWorkers || 1) - 1);
            let memberIdsToProcess = [];
            const leaderPicked = Array.isArray(req.body.memberIds) && req.body.memberIds.length > 0;
            if (leaderPicked) {
                memberIdsToProcess = [...new Set(req.body.memberIds.map(String))].filter(id => id !== String(workerId));
                if (!memberIdsToProcess.every(OID)) {
                    return res.status(400).json({ success: false, message: 'Invalid team member selection.' });
                }
                if (memberIdsToProcess.length > neededMembersCount) {
                    return res.status(400).json({ success: false, message: `Select only ${neededMembersCount} team member(s) for this ${request.requiredWorkers}-worker job.` });
                }
            } else {
                // No pick sent (older app): take the first available members, up to the number needed
                if (neededMembersCount > 0) {
                    const fallbackMembers = await Worker.find({
                        teamId: acceptingWorker.teamId,
                        _id: { $ne: workerId },
                        isActive: { $ne: false },
                        isRestricted: { $ne: true },
                        isDeleted: { $ne: true }
                    }).select('_id');
                    memberIdsToProcess = fallbackMembers.map(m => m._id);
                }
            }

            if (memberIdsToProcess.length > 0) {
                const candidates = await Worker.find({
                    _id: { $in: memberIdsToProcess, $ne: workerId },
                    teamId: acceptingWorker.teamId,
                    isActive: { $ne: false },
                    isRestricted: { $ne: true },
                    isDeleted: { $ne: true }
                });

                // keep the leader's order (Worker.find does not)
                const order = new Map(memberIdsToProcess.map((id, i) => [String(id), i]));
                candidates.sort((a, b) => (order.get(String(a._id)) ?? 0) - (order.get(String(b._id)) ?? 0));
                if (leaderPicked && candidates.length < memberIdsToProcess.length) {
                    skippedMembers.push('a member who is no longer active in your team');
                }
                const overdueCrew = await overdueUnclosedWorkerIds(candidates.map(tm => tm._id));

                for (const tm of candidates) {
                    if (eligibleMembers.length >= neededMembersCount) break;
                    if (overdueCrew.has(String(tm._id))) {
                        skippedMembers.push(`${tm.name} (has an unfinished overdue job)`);
                        continue;
                    }
                    // 1. Check online status (offline members are deployable by their leader)
                    const tmStatus = String(tm.status || '').toUpperCase();
                    if (!tm.isOfflineMember && !ONLINE_STATUSES.includes(tmStatus)) {
                        console.log(`[TEAM DISPATCH] Member ${tm._id} (${tm.name}) is not online (${tmStatus}). Skipped.`);
                        skippedMembers.push(`${tm.name} (not online)`);
                        continue;
                    }

                    // 2. Check skill matching (including 'ALL')
                    const skillMatched = isWorkerSkillMatch(tm.skills, request.requiredSkills, tm.serviceCategories);
                    if (!skillMatched) {
                        console.log(`[TEAM DISPATCH] Member ${tm._id} (${tm.name}) skills do not match required skills. Skipped.`);
                        skippedMembers.push(`${tm.name} (skills do not match)`);
                        continue;
                    }

                    // 3. Check time conflicts
                    const hasConflict = request.bookingType === 'DAILY'
                        ? await hasDailyConflict(tm._id, request.startDate, request.endDate, request._id)
                        : await hasTimeConflict(tm._id, request.scheduledDate, request.startTime, request.endTime, request._id);

                    if (hasConflict) {
                        console.log(`[TEAM DISPATCH] Member ${tm._id} (${tm.name}) has time conflict. Skipped.`);
                        skippedMembers.push(`${tm.name} (busy at this time)`);
                        continue;
                    }

                    // Online or offline, a member the leader picked is on the crew straight away.
                    eligibleMembers.push(tm);
                    offersToAdd.push({
                        workerId: tm._id,
                        offeredRate: offeredRate,
                        status: 'accepted',
                        submittedAt: new Date()
                    });
                    invitationsToCreate.push({
                        workerId: tm._id,
                        leaderId: workerId,
                        offeredRate: offeredRate,
                        rateUnit: request.bookingType === 'THEKA' ? 'theka' : (request.rateUnit || (request.bookingType === 'DAILY' ? 'daily' : 'hourly')),
                        status: 'member_accepted',
                        respondedAt: new Date(),
                        invitedAt: new Date()
                    });
                }
            }

            if ((request.requiredWorkers || 1) > 1 && (1 + eligibleMembers.length) < request.requiredWorkers) {
                // release the claim and put back the timers it replaced, so other leaders / the fallback still run
                await WorkerBookingRequest.updateOne(
                    { _id: request._id, teamLeaderId: workerId, status: { $in: RESPONDABLE } },
                    { $set: { teamLeaderId: null, teamLeaderFallbackAt: request.teamLeaderFallbackAt || null, teamLeaderWave2At: request.teamLeaderWave2At || null } }
                );
                const why = leaderPicked && skippedMembers.length ? ` Can't use: ${skippedMembers.join(', ')}. Pick someone else.` : '';
                return res.status(409).json({
                    success: false,
                    message: `Need ${request.requiredWorkers - 1} available team member(s), but only ${eligibleMembers.length} eligible.${why}`
                });
            }

            if (invitationsToCreate.length > 0) {
                updateObj['$push'] = {
                    workerOffers: { $each: offersToAdd },
                    memberInvitations: { $each: invitationsToCreate }
                };
            } else {
                updateObj['$push'] = {
                    workerOffers: { $each: offersToAdd }
                };
            }
        } else {
            offersToAdd.push({
                workerId: workerId,
                offeredRate: offeredRate,
                status: 'pending'
            });
            updateObj['$push'] = {
                workerOffers: { $each: offersToAdd }
            };
        }
    }

    // One offer per worker (never pushed blindly): upsert on accept, mark rejected on decline.
    if (updateObj.$push) {
      delete updateObj.$push.workerOffers;
      if (Object.keys(updateObj.$push).length === 0) delete updateObj.$push;
    }
    if (action === 'accept') {
      for (const o of offersToAdd) {
        const upd = await WorkerBookingRequest.updateOne(
          { _id: request._id, 'workerOffers.workerId': o.workerId },
          { $set: { 'workerOffers.$.offeredRate': o.offeredRate, 'workerOffers.$.status': o.status, 'workerOffers.$.submittedAt': o.submittedAt || new Date() } }
        );
        if (upd.matchedCount === 0) {
          await WorkerBookingRequest.updateOne(
            { _id: request._id, 'workerOffers.workerId': { $ne: o.workerId } },
            { $push: { workerOffers: { workerId: o.workerId, offeredRate: o.offeredRate, status: o.status, submittedAt: o.submittedAt || new Date() } } }
          );
        }
      }
    } else {
      await WorkerBookingRequest.updateOne(
        { _id: request._id },
        { $set: { 'workerOffers.$[o].status': 'rejected' } },
        { arrayFilters: [{ 'o.workerId': workerId }] }
      );
    }

    const applied = await WorkerBookingRequest.updateOne(
      {
        _id: request._id,
        status: { $in: RESPONDABLE },
        'dispatchedTo.workerId': workerId
      },
      updateObj
    );
    if (applied.matchedCount === 0) {
      // the request moved on (cancelled / confirmed / expired) while we were working: undo a leader claim
      if (action === 'accept') {
        await WorkerBookingRequest.updateOne({ _id: request._id, teamLeaderId: workerId, status: { $in: RESPONDABLE } }, { $set: { teamLeaderId: null } });
      }
      return res.status(409).json({ success: false, message: 'This request is no longer accepting responses.' });
    }

    // If team leader dispatched member invitations, send notifications and sockets NOW
    if (action === 'accept' && invitationsToCreate && invitationsToCreate.length > 0) {
      let farmerDoc = null;
      try {
        if (request.farmerId) {
          farmerDoc = await User.findById(request.farmerId).select('name phone profilePicture avatar profilePhoto').lean();
        }
      } catch (e) {}

      const farmerName = farmerDoc?.name || 'Farmer';
      const farmerPhone = farmerDoc?.phone || '';
      const farmerPhoto = farmerDoc?.profilePicture || farmerDoc?.avatar || farmerDoc?.profilePhoto || '';

      for (const tm of eligibleMembers) {
        if (tm.isOfflineMember) {
          // Offline members have no app/phone; skip socket & push notifications
          continue;
        }
        const invitePayload = {
          requestId:    request._id.toString(),
          offerId:      `${request._id}_${tm._id}`,
          requestType:  'TEAM_MEMBER_INVITATION',
          isTeamInvite: true,
          // the leader's pick is the member's acceptance: the alert only tells them, with a "can't make it" option
          status:       'member_accepted',
          alreadyOnCrew: true,
          source:       'WorkerBookingRequest',
          teamLeader: {
            id:     workerId.toString(),
            name:   acceptingWorker.name || 'Team Leader',
            phone:  acceptingWorker.phone || '',
            rating: acceptingWorker.rating || 0
          },
          farmer: {
            id:           request.farmerId.toString(),
            name:         farmerName,
            phone:        farmerPhone,
            profileImage: farmerPhoto
          },
          job: {
            title:        request.workTitle || request.workCategory || 'Farm Work',
            category:     request.workCategory || '',
            description:  request.workDescription || '',
            skills:       request.requiredSkills || [],
            date:         request.bookingType === 'DAILY' ? request.startDate : request.scheduledDate,
            startTime:    request.startTime || '',
            endTime:      request.endTime || '',
            duration:     request.bookingType === 'DAILY' ? `${request.numberOfDays || 1} day(s)` : `${request.durationMinutes || 60} mins`,
            location:     typeof request.location === 'object' && request.location !== null
                            ? [request.location.addressLine1, request.location.city, request.location.state].filter(Boolean).join(', ') || 'Farmer Location'
                            : (request.location || 'Location Provided'),
            bookingType:  request.bookingType || 'HOURLY',
            numberOfDays: request.numberOfDays || null,
            startDate:    request.startDate || null,
            requiredWorkers: request.requiredWorkers || 1
          },
          offeredRate:  offeredRate,
          rateUnit:     request.rateUnit || (request.bookingType === 'DAILY' ? 'daily' : 'hourly'),
          distanceKm:   computeWorkerDistanceKm(tm.location, request.location)
        };

        // 1. Emit dedicated real-time socket events
        emitSafe(`worker_${tm._id}`, 'team_member_invitation', invitePayload);
        emitSafe(`worker_${tm._id}`, 'group_member_request', invitePayload);
        emitSafe(`worker_${tm._id}`, 'workerJobsUpdated', {});

        // 2. Send push notification fallback (FCM)
        sendNotificationToWorker(tm._id, {
          title: '👥 Added to a team job',
          body: `${acceptingWorker.name || 'Your Team Leader'} added you to ${request.workTitle || 'Farm Work'}. Can't make it? Tap to opt out.`,
          channelId: 'booking_alerts',
          sound: 'booking_alert',
          priority: 'high',
          data: {
            type: 'team_member_invitation',
            notificationType: 'team_member_invitation',
            requestId: request._id.toString(),
            bookingId: request._id.toString(),
            workTitle: String(request.workTitle || 'Farm Work'),
            leaderName: String(acceptingWorker.name || 'Team Leader'),
            alreadyOnCrew: 'true',
            link: '/worker/group-requests',
            channelId: 'booking_alerts',
            sound: 'booking_alert',
            isUrgentBooking: 'true'
          }
        }).catch(fcmErr => console.warn('[FCM] Invite notification failed:', fcmErr.message));

        // 3. In-app Notification doc
        Notification.create({
          workerId: tm._id,
          type: 'team_member_invitation',
          title: '👥 Added to a team job',
          message: `${acceptingWorker.name || 'Your Team Leader'} added you to ${request.workTitle || 'Farm Work'}. If you can't make it, opt out from Group Bookings before the farmer pays.`,
          relatedId: request._id,
          relatedType: 'WorkerBookingRequest',
          data: { requestId: request._id }
        }).catch(() => {});
      }

      // Notify Team Leader about dispatch summary
      emitSafe(`worker_${workerId}`, 'team_invitations_dispatched', {
        requestId: request._id,
        dispatchedCount: invitationsToCreate.length
      });
    }

    // Whenever a Team Leader claims the request, withdraw it from all other dispatched Team Leaders
    if (action === 'accept' && (request.requestType === 'team_leader' || request.bookingMode === 'TEAM_LEADER')) {
      await WorkerBookingRequest.updateOne(
        { _id: request._id },
        {
          $set: {
            'dispatchedTo.$[other].status': 'withdrawn'
          }
        },
        {
          arrayFilters: [{ 'other.workerId': { $ne: workerId }, 'other.status': 'pending' }]
        }
      );

      for (const d of (request.dispatchedTo || [])) {
        if (d.workerId && d.workerId.toString() !== workerId.toString()) {
          emitSafe(`worker_${d.workerId}`, 'workerJobsUpdated', {});
          emitSafe(`worker_${d.workerId}`, 'booking_request_taken', { requestId: request._id });
        }
      }
    }

    const updated = await WorkerBookingRequest.findById(request._id);
    const isTeamLeader = updated.bookingMode === 'TEAM_LEADER' || updated.requestType === 'team_leader';

    let acceptedCount = 0;
    let rejectedCount = 0;
    let pendingCount = 0;

    if (isTeamLeader) {
      const claimed = !!updated.teamLeaderId;
      const invs = updated.memberInvitations || [];
      acceptedCount = claimed ? 1 + invs.filter(m => m.status === 'member_accepted').length : 0; // leader + accepted members
      rejectedCount = invs.filter(m => m.status === 'member_rejected').length;
      pendingCount  = claimed
        ? invs.filter(m => m.status === 'member_pending').length
        : updated.dispatchedTo.filter(d => d.status === 'pending').length; // other leaders still deciding
    } else {
      acceptedCount = updated.dispatchedTo.filter(d => d.status === 'accepted').length;
      rejectedCount = updated.dispatchedTo.filter(d => d.status === 'rejected').length;
      pendingCount  = updated.dispatchedTo.filter(d => d.status === 'pending').length;
    }

    // If all dispatched Team Leaders in Wave 0 declined while Wave 2 outer Team Leaders are pending, expand immediately;
    // otherwise fall back to independent workers right away.
    if (action === 'reject' && isTeamLeader && pendingCount === 0 && acceptedCount === 0) {
      if (updated.teamLeaderWave2At && !updated.teamLeaderId) {
        const expandedCount = await expandToWave2TeamLeaders(updated._id, { requireElapsed: false });
        if (expandedCount > 0) {
          return res.json({
            success: true,
            message: 'Successfully rejected the request.',
            data: { acceptedCount: 0, rejectedCount, pendingCount: expandedCount, requiredWorkers: updated.requiredWorkers }
          });
        }
      }
      const switched = await fallbackToIndependentWorkers(updated._id, { reason: 'all_team_leaders_declined' });
      if (switched) {
        return res.json({
          success: true,
          message: 'Successfully rejected the request.',
          data: { acceptedCount: 0, rejectedCount, pendingCount: 0, requiredWorkers: updated.requiredWorkers }
        });
      }
    }

    // Decide the next status from fresh state, then apply it ONLY if the request is still being filled.
    let nextStatus = updated.status;
    let kind = null;
    // An open request (not a direct hire) that is still short and has nobody left to answer is never closed by a
    // decline: it is sent to more workers first (whole search radius). Only if nobody else is free does it stop.
    const canWiden = !isTeamLeader && !updated.workerId && updated.requestType === 'independent_broadcast';
    const short = acceptedCount < updated.requiredWorkers;
    let widened = 0;
    if (canWiden && short && pendingCount === 0) {
      widened = await redispatchIndependent(updated._id, { widen: true });
      pendingCount += widened;
    }
    if (action === 'accept') {
      if (acceptedCount >= updated.requiredWorkers) { nextStatus = 'awaiting_farmer_confirmation'; kind = 'full'; }
      else if (widened > 0) { nextStatus = 'pending'; } // more workers asked; the farmer can already book who accepted
      else if (pendingCount === 0 && !isTeamLeader) { nextStatus = 'awaiting_farmer_confirmation'; kind = 'partial'; }
    } else if (pendingCount === 0) {
      if (acceptedCount > 0) { nextStatus = 'awaiting_farmer_confirmation'; kind = 'partial'; }
      else if (canWiden) { nextStatus = 'matching'; kind = 'searching'; } // stays open: the scheduler keeps looking until it expires
      else { nextStatus = 'rejected'; kind = 'none'; }
    } else if (widened > 0) {
      nextStatus = 'pending';
    }

    const moved = await WorkerBookingRequest.findOneAndUpdate(
      { _id: updated._id, status: { $in: RESPONDABLE } },
      {
        $set: {
          acceptedWorkersCount: acceptedCount,
          rejectedWorkersCount: rejectedCount,
          ...(nextStatus !== updated.status ? { status: nextStatus } : {}),
          ...(nextStatus === 'awaiting_farmer_confirmation' ? { teamLeaderFallbackAt: null } : {})
        },
        // someone accepted: the farmer now gets the longer time to choose and pay (never shortens an existing deadline)
        ...(action === 'accept' ? { $max: { expiresAt: new Date(Date.now() + REQUEST_TTL_MS) } } : {})
      },
      { new: true }
    );
    const statusChanged = !!moved && nextStatus !== updated.status;

    // The farmer is told about EVERY acceptance (who, at what rate, how far) — not only when the crew is full.
    let acceptedLine = '';
    if (action === 'accept') {
      const workerName = acceptingWorker?.name || 'A worker';
      const rateLabel = `₹${offeredRate}/${updated.bookingType === 'DAILY' ? 'day' : (updated.bookingType === 'THEKA' ? 'theka' : 'hr')}`;
      let distLabel = '';
      const coord = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v)); // Number(null) would be 0
      const wLat = coord(acceptingWorker?.location?.lat), wLng = coord(acceptingWorker?.location?.lng);
      const fLat = coord(updated.location?.lat), fLng = coord(updated.location?.lng);
      if ([wLat, wLng, fLat, fLng].every(Number.isFinite)) {
        distLabel = `, ${calculateDistance({ lat: fLat, lng: fLng }, { lat: wLat, lng: wLng }).toFixed(1)} km away`;
      }
      acceptedLine = isTeamLeader
        ? `Team Leader ${workerName} accepted at ${rateLabel}${distLabel} and is assembling the team.`
        : `${workerName} accepted at ${rateLabel}${distLabel}.`;
    }
    const progressData = { requestId: updated._id, acceptedCount, requiredWorkers: updated.requiredWorkers, workerId };

    if (statusChanged && kind === 'full') {
      await notify({
        recipientType: 'user', recipientId: updated.farmerId, type: 'worker_booking_accepted',
        title: '✅ Workers Available!',
        message: `${acceptedLine} ${acceptedCount} of ${updated.requiredWorkers} worker(s) ready for "${updated.workTitle}". Select workers to confirm the booking.`,
        relatedId: updated._id, relatedType: 'WorkerBookingRequest',
        data: progressData
      });
    } else if (statusChanged && kind === 'partial') {
      await notify({
        recipientType: 'user', recipientId: updated.farmerId, type: 'worker_booking_partial',
        title: '⚠️ Partial Worker Availability',
        message: `${acceptedLine ? `${acceptedLine} ` : ''}Only ${acceptedCount} of ${updated.requiredWorkers} requested workers are available for "${updated.workTitle}". You can book them now.`,
        relatedId: updated._id, relatedType: 'WorkerBookingRequest',
        data: progressData
      });
    } else if (statusChanged && kind === 'searching') {
      // Declines are not news for the farmer: the request stays open ("Searching") and they hear once,
      // either when a worker accepts or when the search closes with no workers (workerBookingExpiryService).
    } else if (statusChanged && kind === 'none') {
      await notify({
        recipientType: 'user', recipientId: updated.farmerId, type: 'worker_request_no_match',
        title: '❌ No Workers Available', message: `No workers accepted your request for ${updated.workTitle}. Please try again later.`,
        relatedId: updated._id, relatedType: 'WorkerBookingRequest', data: { requestId: updated._id }
      });
    } else if (action === 'accept' && moved) {
      await notify({
        recipientType: 'user', recipientId: updated.farmerId, type: 'worker_request_accepted',
        title: '👷 Worker Accepted Your Request',
        message: isTeamLeader
          ? `${acceptedLine} You'll be able to select workers once members respond.`
          : `${acceptedLine} ${acceptedCount} of ${updated.requiredWorkers} accepted so far for "${updated.workTitle}". You can select and book now.`,
        relatedId: updated._id, relatedType: 'WorkerBookingRequest',
        data: progressData
      });
    }

    try {
      getIO().to(`user_${updated.farmerId}`).emit('worker_request_progress', {
        requestId: updated._id, acceptedCount, rejectedCount, pendingCount,
        requiredWorkers: updated.requiredWorkers, status: moved ? moved.status : updated.status
      });
    } catch (_) { /* socket not critical */ }

    return res.json({
      success: true,
      message: `Successfully ${action}ed the request.`,
      data: { acceptedCount, rejectedCount, pendingCount, requiredWorkers: updated.requiredWorkers }
    });

  } catch (err) {
    console.error('[workerRespondToFarmerRequest]', err);
    return res.status(500).json({ success: false, message: 'Failed to process response.' });
  }
};

// ─── Controller: farmerConfirmPartial ─────────────────────────────────────

/**
 * POST /api/user/farmer-worker-request/:id/confirm
 * Farmer confirms the partial available worker count and creates bookings.
 */
exports.legacyFarmerConfirmRequest = async (req, res) => {
  try {
    const farmerId = req.user._id;
    const { accept } = req.body; // boolean: true = accept available, false = reject

    const request = await WorkerBookingRequest.findOne({
      _id: req.params.id,
      farmerId,
      status: 'awaiting_farmer_confirmation',
      requestType: { $in: ['independent_broadcast', 'team_leader'] }
    });

    if (!request) {
      return res.status(404).json({
        success: false,
        message: 'Request not found or not in confirmation state.'
      });
    }

    if (request.expiresAt < new Date()) {
      await WorkerBookingRequest.findByIdAndUpdate(request._id, { status: 'expired' });
      return res.status(410).json({ success: false, message: 'This request has expired.' });
    }

    if (accept === false || accept === 'false') {
      // Farmer rejects — cancel everything
      await WorkerBookingRequest.findByIdAndUpdate(request._id, {
        status: 'cancelled',
        rejectionReason: 'Farmer rejected partial availability'
      });

      // Notify accepted workers that request was cancelled
      const acceptedWorkers = request.dispatchedTo.filter(d => d.status === 'accepted');
      for (const entry of acceptedWorkers) {
        await notify({
          recipientType: 'worker',
          recipientId:   entry.workerId,
          type:          'worker_request_cancelled',
          title:         '❌ Request Cancelled',
          message:       `The farmer cancelled the work request for ${request.workTitle}.`,
          relatedId:     request._id,
          relatedType:   'WorkerBookingRequest',
          data: { requestId: request._id }
        });
      }

      return res.json({ success: true, message: 'Request cancelled.' });
    }

    // Farmer accepts partial / available workers
    const acceptedEntries = request.dispatchedTo.filter(d => d.status === 'accepted');
    const stillAvailable = [];

    for (const entry of acceptedEntries) {
      const conflict = await hasTimeConflict(
        entry.workerId, request.scheduledDate, request.startTime, request.endTime, request._id
      );
      if (!conflict) {
        stillAvailable.push(entry.workerId);
      }
    }

    if (stillAvailable.length === 0) {
      await WorkerBookingRequest.findByIdAndUpdate(request._id, {
        status: 'rejected',
        rejectionReason: 'All accepted workers became unavailable'
      });
      return res.status(409).json({
        success: false,
        message: 'Unfortunately, all accepted workers are no longer available. Please create a new request.'
      });
    }

    // Create bookings for all still-available workers
    const legacyParentRef = require('../../utils/bookingRef').requestRef(request._id);
    const bookingDocs = stillAvailable.map((wId, idx) => ({
      bookingNumber: require('../../utils/bookingRef').jobRef(legacyParentRef, idx, stillAvailable.length),
      userId:        farmerId,
      workerId:      wId,
      providerType:  'WORKER',
      workerRequestId: request._id,
      scheduledDate: request.scheduledDate,
      scheduledTime: request.startTime,
      timeSlot: {
        start: request.startTime,
        end:   request.endTime
      },
      serviceName:     request.workTitle,
      serviceCategory: request.workCategory || 'Worker',
      basePrice:    null,
      minRate:      request.minRate,
      maxRate:      request.maxRate || request.minRate,
      finalAmount:  null,
      totalAmount:  null,
      address: {
        addressLine1: request.location?.addressLine1 || request.location?.city || '',
        city:         request.location?.city || '',
        state:        request.location?.state || '',
        pincode:      request.location?.pincode || '',
        lat:          request.location?.lat || null,
        lng:          request.location?.lng || null,
      },
      agreedRate:  request.minRate,
      rateUnit:    request.rateUnit || 'hourly',
      status:      'confirmed',
      paymentMethod: null,
      notes:       `${request.workTitle}: ${request.workDescription || ''}`.substring(0, 500)
    }));

    const createdBookings = await Booking.insertMany(bookingDocs);
    const bookingIds = createdBookings.map(b => b._id);

    // Update request
    await WorkerBookingRequest.findByIdAndUpdate(request._id, {
      status:              'confirmed',
      finalWorkers:        stillAvailable,
      finalBookingIds:     bookingIds,
      farmerAcceptedPartial: stillAvailable.length < request.requiredWorkers,
      acceptedWorkersCount: stillAvailable.length
    });

    // Notify all confirmed workers
    for (const wId of stillAvailable) {
      await notify({
        recipientType: 'worker',
        recipientId:   wId,
        type:          'worker_booking_confirmed',
        title:         '🎉 Booking Confirmed!',
        message:       `Your booking for ${request.workTitle} on ${new Date(request.scheduledDate).toLocaleDateString()} has been confirmed.`,
        relatedId:     request._id,
        relatedType:   'WorkerBookingRequest',
        data: {
          requestId: request._id,
          bookingIds,
          workTitle: request.workTitle,
          scheduledDate: request.scheduledDate,
          startTime: request.startTime,
          endTime: request.endTime
        }
      });
    }

    // Notify workers who were accepted but lost their slot
    const lostWorkers = acceptedEntries
      .filter(e => !stillAvailable.some(id => id.toString() === e.workerId.toString()))
      .map(e => e.workerId);

    for (const wId of lostWorkers) {
      await notify({
        recipientType: 'worker',
        recipientId:   wId,
        type:          'worker_request_slot_lost',
        title:         '⚠️ Booking Slot Lost',
        message:       `Unfortunately, you were not selected for ${request.workTitle} due to availability conflict.`,
        relatedId:     request._id,
        relatedType:   'WorkerBookingRequest',
        data: { requestId: request._id }
      });
    }

    return res.json({
      success:      true,
      message:      `Booking confirmed for ${stillAvailable.length} worker(s).`,
      data: {
        confirmedWorkers: stillAvailable.length,
        bookingIds
      }
    });

  } catch (err) {
    console.error('[farmerConfirmRequest]', err);
    return res.status(500).json({ success: false, message: 'Failed to confirm request.' });
  }
};

// ─── Controller: cancelFarmerRequest ──────────────────────────────────────

const cancelSvc = require('../../services/workerBookingCancelService');

/** Notifications + socket fan-out after a cancellation (shared by the farmer endpoint and the no-show sweeper). */
const announceCancellation = async ({ request, workerIds, refundAmount, wasConfirmed, by = 'farmer' }) => {
  const farmerId = request.farmerId;
  const who = by === 'parent' ? 'because the booking this extra worker was added to was cancelled' : by === 'system' ? 'automatically (the worker did not show up)' : by === 'worker' ? 'because the worker withdrew' : by === 'admin' ? 'by the admin' : 'by the farmer';

  if (wasConfirmed || by === 'admin') {
    await notify({
      recipientType: 'user',
      recipientId: farmerId,
      type: 'booking_cancelled',
      title: refundAmount > 0 ? 'Booking Cancelled & Refunded' : 'Booking Cancelled',
      message: refundAmount > 0
        ? `Your booking for ${request.workTitle} has been cancelled. ₹${refundAmount} has been credited back to your AgroYilt Wallet.`
        : `Your booking for ${request.workTitle} has been cancelled.`,
      relatedId: request._id,
      relatedType: 'WorkerBookingRequest',
      data: { requestId: request._id, refundAmount }
    });
  }

  for (const wId of workerIds) {
    const bookingRef = request.bookingNumber || require('../../utils/bookingRef').requestRef(request._id);
    await notify({
      recipientType: 'worker',
      recipientId: wId,
      type: wasConfirmed ? 'worker_booking_cancelled' : 'worker_request_cancelled',
      title: wasConfirmed ? '❌ Booking Cancelled' : '❌ Request Cancelled',
      message: wasConfirmed
        ? `Booking for ${request.workTitle || 'Worker Service'} has been cancelled ${who}.`
        : `Work request for ${request.workTitle || 'Farm Work'} has been cancelled ${who}.`,
      relatedId: request._id,
      relatedType: 'WorkerBookingRequest',
      data: { requestId: request._id, bookingNumber: bookingRef, workTitle: request.workTitle }
    });

    const cancelPayload = {
      requestId: request._id, bookingId: request._id, workTitle: request.workTitle,
      message: `Booking for "${request.workTitle || 'Worker Service'}" has been cancelled ${who}.`
    };
    for (const room of [`worker_${wId}`, `worker:${wId}`]) {
      if (wasConfirmed) {
        ['worker_booking_cancelled', 'job_cancelled', 'booking_cancelled'].forEach(ev => emitSafe(room, ev, cancelPayload));
      } else {
        ['worker_request_cancelled', 'worker_booking_cancelled'].forEach(ev => emitSafe(room, ev, cancelPayload));
      }
      emitSafe(room, 'worker_booking_update', { requestId: request._id, type: wasConfirmed ? 'worker_booking_cancelled' : 'worker_request_cancelled' });
    }
  }

  const evt = wasConfirmed ? 'worker_booking_cancelled' : 'worker_request_cancelled';
  emitSafe(`booking_req:${request._id}`, evt, { requestId: request._id });
  emitSafe(`farmer_worker_request_${request._id}`, evt, { requestId: request._id });
  emitSafe(`user_${farmerId}`, 'userBookingsUpdated', {});
};
exports.announceCancellation = announceCancellation;

/**
 * DELETE|POST /api/users/farmer-worker-request/:id[/cancel]
 * State change, work-started guard and refund live in workerBookingCancelService (atomic + idempotent).
 */
exports.cancelFarmerRequest = async (req, res) => {
  try {
    const result = await cancelSvc.cancelWorkerBooking({
      requestId: req.params.id, farmerId: req.user._id, actor: 'farmer', actorId: req.user._id, reason: 'Farmer cancelled booking'
    });
    if (!result.ok) {
      return res.status(result.code).json({ success: false, message: result.reason });
    }
    await announceCancellation({ request: result.request, workerIds: result.workerIds, refundAmount: result.refundAmount, wasConfirmed: result.wasConfirmed });

    if (result.wasConfirmed) {
      return res.json({
        success: true,
        message: result.refundAmount > 0
          ? `Booking cancelled. ₹${result.refundAmount} has been refunded to your wallet.`
          : 'Booking cancelled successfully.'
      });
    }
    return res.json({ success: true, message: 'Request cancelled successfully.' });
  } catch (err) {
    console.error('[cancelFarmerRequest]', err);
    return res.status(500).json({ success: false, message: 'Failed to cancel request.' });
  }
};


// ============================================================================
// INDEPENDENT WORKER PAYMENT FLOW
//   select-workers  →  create-payment  →  verify-payment   (or confirm-cash)
// All state changes are atomic (findOneAndUpdate guards); confirmation itself lives in
// services/workerBookingConfirmService.js so verify / cash / webhook share ONE single-shot path.
// ============================================================================
const { createOrder, verifyPayment } = require('../../services/razorpayService');
const { getWorkerFinancialSettings } = require('../../services/workerFinancialService');
const confirmSvc = require('../../services/workerBookingConfirmService');
const workerBookingMath = require('../../utils/workerBookingMath');

const OID = (v) => mongoose.Types.ObjectId.isValid(String(v)) && String(new mongoose.Types.ObjectId(String(v))) === String(v);
const rupeesToPaise = (inr) => Math.round(Number(inr) * 100);
const paiseToRupees = (p) => p / 100;

exports.farmerSelectWorkers = async (req, res) => {
  try {
    const farmerId = req.user._id;
    const raw = req.body.selectedWorkerIds;

    if (!Array.isArray(raw) || raw.length === 0) {
      return res.status(400).json({ success: false, message: 'Please select at least one worker.' });
    }
    if (!raw.every(OID)) {
      return res.status(400).json({ success: false, message: 'selectedWorkerIds must be valid worker ids.' });
    }
    const selectedWorkerIds = [...new Set(raw.map(String))]; // a worker can only be hired once per request

    const request = await WorkerBookingRequest.findOne({
      _id: req.params.id,
      farmerId,
      status: { $in: ['matching', 'awaiting_farmer_confirmation', 'pending'] }
    });

    if (!request) {
      return res.status(404).json({ success: false, message: 'Request not found or not in a selectable state.' });
    }
    if (request.expiresAt < new Date()) {
      return res.status(410).json({ success: false, message: 'This request has expired.' });
    }
    if (['processing', 'success'].includes(request.paymentStatus)) {
      return res.status(409).json({ success: false, message: 'Payment for this request is already in progress or completed.' });
    }
    if (selectedWorkerIds.length > request.requiredWorkers) {
      return res.status(400).json({ success: false, message: `You can select at most ${request.requiredWorkers} worker(s).` });
    }

    // Only workers whose CURRENT response is a live acceptance are selectable.
    const isTeamLeader = request.bookingMode === 'TEAM_LEADER' || request.requestType === 'team_leader';
    const leaderIdStr = request.teamLeaderId ? request.teamLeaderId.toString() : null;
    const acceptedMemberIdStrs = (request.memberInvitations || []).filter(inv => inv.status === 'member_accepted').map(inv => inv.workerId.toString());
    const dispatchAccepted = new Set((request.dispatchedTo || []).filter(d => d.status === 'accepted').map(d => d.workerId.toString()));

    const validWorkerIds = new Set(
      (request.workerOffers || [])
        .filter(offer => {
          if (!['pending', 'selected', 'accepted'].includes(offer.status)) return false;
          const oId = offer.workerId.toString();
          if (isTeamLeader) {
            return (leaderIdStr && oId === leaderIdStr && dispatchAccepted.has(oId)) || acceptedMemberIdStrs.includes(oId);
          }
          return dispatchAccepted.has(oId);
        })
        .map(offer => offer.workerId.toString())
    );
    for (const wId of selectedWorkerIds) {
      if (!validWorkerIds.has(wId)) {
        return res.status(400).json({ success: false, message: 'One or more selected workers are invalid, pending acceptance, or not confirmed.' });
      }
    }

    // Selected workers must still be eligible right now.
    const unavailable = await confirmSvc.validateSelectedWorkers({
      selectedWorkerIds, bookingType: request.bookingType, startDate: request.startDate, endDate: request.endDate,
      scheduledDate: request.scheduledDate, startTime: request.startTime, endTime: request.endTime, _id: request._id
    });
    if (unavailable.length) {
      return res.status(409).json({ success: false, message: 'One or more selected workers are no longer available.', unavailable });
    }

    const settings = await getWorkerFinancialSettings();
    const isDaily = request.bookingType === 'DAILY';
    const isTheka = request.bookingType === 'THEKA';
    // The farmer pays exactly what the selected workers quoted: each worker's own offered rate × the booked time.
    // (The farmer's maximum is kept on the snapshot for reference only; it is no longer reserved.)
    const baseRate = Number(
      isDaily
        ? (request.maxDailyRate || request.minDailyRate || request.maxRate || request.minRate || 0)
        : (request.maxRate || request.minRate || 0)
    );
    const durationMinutes = (!isDaily && !isTheka) ? workerBookingMath.bookedMinutes(request) : null;
    const bookedDays = Number(request.numberOfDays) || 1;
    // a team THEKA is finished by its Team Leader (one End OTP for the team): the leader must be in the team
    if (workerBookingMath.isContractTheka(request) && isTeamLeader && leaderIdStr && !selectedWorkerIds.includes(leaderIdStr)) {
      return res.status(400).json({ success: false, message: 'Keep the Team Leader selected: they finish this theka for the whole team.' });
    }
    // THEKA total: equal shares of it among the workers confirmed now (paise left over go to the Team Leader)
    const contractShares = workerBookingMath.isContractTheka(request)
      ? workerBookingMath.splitContractPaise(workerBookingMath.toP(request.contractTotal), selectedWorkerIds, leaderIdStr)
      : null;
    const workerRates = selectedWorkerIds.map((wId) => {
      const offeredRate = contractShares
        ? workerBookingMath.toINR(contractShares.get(String(wId)))
        : workerBookingMath.rateFor(request, wId, { ignoreFrozen: true });
      const grossPaise = workerBookingMath.workerGrossPaise({
        rate: offeredRate,
        bookingType: request.bookingType || 'HOURLY',
        durationMinutes,
        numberOfDays: bookedDays
      });
      return { workerId: wId, offeredRate, grossAmount: paiseToRupees(grossPaise), _paise: grossPaise };
    });
    const maxWorkerPaise = workerRates.reduce((sum, r) => sum + r._paise, 0);
    const platformRate = Number(settings.workerPlatformChargePercentage) || 0;
    // fee per worker, summed: matches each worker's cash collection and the per-worker booking amount to the paisa
    const platformPaise = workerBookingMath.platformFeeForWorkersPaise(workerRates.map(r => r._paise), platformRate);
    workerRates.forEach((r) => { delete r._paise; });

    // Travel charge (admin: Settings > Travel Charges): road distance from each worker to the farm, fixed now so the
    // farmer pays exactly what is shown. A team booking is one trip: charged once, to the Team Leader.
    let travelCharges = [];
    let travelPaise = 0;
    try {
      const { getTravelRule, computeTravelCharge } = require('../../services/travelChargeService');
      const travelRule = await getTravelRule('worker');
      if (travelRule.enabled) {
        const travellerIds = isTeamLeader ? selectedWorkerIds.filter(id => id === leaderIdStr) : selectedWorkerIds;
        const travellers = await Worker.find({ _id: { $in: travellerIds } }).select('location').lean();
        const results = await Promise.all(travellers.map(async (w) => ({
          workerId: w._id,
          charge: await computeTravelCharge({ role: 'worker', from: w.location, to: request.location, rule: travelRule })
        })));
        travelCharges = results.filter(r => r.charge.applies).map(r => ({
          workerId: r.workerId, distanceKm: r.charge.distanceKm, method: r.charge.method,
          outboundAmount: r.charge.outboundAmount, returnAmount: r.charge.returnAmount, amount: r.charge.total, capped: r.charge.capped
        }));
        travelPaise = travelCharges.reduce((sum, t) => sum + rupeesToPaise(t.amount), 0);
      }
    } catch (travelErr) {
      // never block a booking on a distance lookup: no travel charge is added if it cannot be priced
      console.warn('[farmerSelectWorkers] travel charge skipped:', travelErr.message);
      travelCharges = []; travelPaise = 0;
    }

    const snapshot = {
      maximumBudget: baseRate,
      workerRates, // each selected worker's agreed rate, frozen here
      selectedWorkerCount: selectedWorkerIds.length,
      maximumWorkerAmount: paiseToRupees(maxWorkerPaise), // = Σ agreed rate × time (name kept: refunds read it)
      platformChargeRate: platformRate,
      platformChargeAmount: paiseToRupees(platformPaise),
      totalPayable: paiseToRupees(maxWorkerPaise + platformPaise + travelPaise),
      travelChargeTotal: paiseToRupees(travelPaise),
      travelCharges,
      commissionRate: settings.workerCommissionPercentage,
      currency: 'INR',
      bookingType: request.bookingType || 'HOURLY',
      numberOfDays: isDaily ? (Number(request.numberOfDays) || 1) : null,
      durationMinutes,
      createdAt: new Date()
    };

    // Atomic: only while still selectable and not paying/paid. Any previously created order is detached (a later
    // payment on it is matched by paymentOrders and refunded, never silently accepted at the old price).
    const updated = await WorkerBookingRequest.findOneAndUpdate(
      {
        _id: request._id, farmerId,
        status: { $in: ['matching', 'awaiting_farmer_confirmation', 'pending'] },
        paymentStatus: { $nin: ['processing', 'success'] }
      },
      {
        $set: {
          selectedWorkerIds,
          paymentStatus: 'pending',
          razorpayOrderId: null,
          financialSnapshot: snapshot,
          'workerOffers.$[sel].status': 'selected',
          'workerOffers.$[other].status': 'accepted'
        }
      },
      {
        new: true,
        arrayFilters: [
          { 'sel.workerId': { $in: selectedWorkerIds.map(id => new mongoose.Types.ObjectId(id)) } },
          { 'other.workerId': { $nin: selectedWorkerIds.map(id => new mongoose.Types.ObjectId(id)) }, 'other.status': 'selected' }
        ]
      }
    );
    if (!updated) {
      return res.status(409).json({ success: false, message: 'The request changed while selecting workers. Please retry.' });
    }

    // Tell workers where they stand: newly selected workers hold the slot; workers dropped from a previous
    // selection must not keep believing they were picked.
    const previous = new Set((request.selectedWorkerIds || []).map(String));
    const current = new Set(selectedWorkerIds);
    const dateLabel = isDaily
      ? `${new Date(request.startDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })} (${request.numberOfDays || 1} day${(request.numberOfDays || 1) > 1 ? 's' : ''})`
      : `${new Date(request.scheduledDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}${request.startTime ? `, ${request.startTime}` : ''}`;
    for (const wId of selectedWorkerIds.filter(w => !previous.has(w))) {
      await notify({
        recipientType: 'worker', recipientId: wId, type: 'worker_selected',
        title: '⭐ You have been selected!',
        message: `The farmer selected you for "${request.workTitle}" on ${dateLabel}. You'll get the job as soon as the farmer confirms the booking. Keep this time free.`,
        relatedId: request._id, relatedType: 'WorkerBookingRequest',
        data: { requestId: request._id, link: '/worker/jobs' }
      });
    }
    for (const wId of [...previous].filter(w => !current.has(w))) {
      await notify({
        recipientType: 'worker', recipientId: wId, type: 'worker_selection_changed',
        title: 'Selection updated',
        message: `The farmer changed their selection for "${request.workTitle}". You are not in the current selection.`,
        relatedId: request._id, relatedType: 'WorkerBookingRequest',
        data: { requestId: request._id, link: '/worker/booking-requests' }
      });
    }

    return res.json({
      success: true,
      message: 'Workers selected. Please proceed to payment.',
      data: { financials: updated.financialSnapshot, paymentStatus: updated.paymentStatus }
    });
  } catch (err) {
    console.error('[farmerSelectWorkers]', err);
    return res.status(500).json({ success: false, message: 'Failed to select workers.' });
  }
};

exports.createWorkerBookingPayment = async (req, res) => {
  try {
    const farmerId = req.user._id;
    const request = await WorkerBookingRequest.findOne({
      _id: req.params.id,
      farmerId,
      status: { $in: confirmSvc.SELECTABLE },
      paymentStatus: { $in: ['pending', 'not_started', 'failed'] }
    });

    if (!request) {
      return res.status(404).json({ success: false, message: 'Request not found, not payable, or workers not selected yet.' });
    }
    // Admin-controlled: is this payment method allowed in the booking's area? (Settings > Payment Methods)
    const gate = await require('../../services/paymentMethodService').checkMethod({ type: 'worker', method: 'online', userId: farmerId, address: request.location });
    if (!gate.ok) return res.status(403).json({ success: false, code: 'PAYMENT_METHOD_UNAVAILABLE', message: gate.message, allowed: gate.allowed });
    if (request.expiresAt < new Date()) {
      return res.status(410).json({ success: false, message: 'This request has expired.' });
    }
    if (!Array.isArray(request.selectedWorkerIds) || request.selectedWorkerIds.length === 0 ||
        !request.financialSnapshot || !request.financialSnapshot.totalPayable) {
      return res.status(400).json({ success: false, message: 'Financial snapshot is missing. Please select workers again.' });
    }

    const { totalPayable, currency } = request.financialSnapshot;
    const amountPaise = rupeesToPaise(totalPayable);

    // Reuse the live order for this exact price instead of piling up payable orders.
    const existing = (request.paymentOrders || []).find(o => o.orderId === request.razorpayOrderId && o.amountPaise === amountPaise);
    if (existing) {
      return res.json({
        success: true,
        data: { orderId: existing.orderId, amount: amountPaise, currency: currency || 'INR', key: process.env.RAZORPAY_KEY_ID, financials: request.financialSnapshot }
      });
    }

    const orderRes = await createOrder(totalPayable, currency || 'INR', `req_${request._id}`);
    if (!orderRes.success) {
      return res.status(500).json({ success: false, message: 'Failed to create payment order: ' + (orderRes.error || '') });
    }

    const attached = await WorkerBookingRequest.findOneAndUpdate(
      { _id: request._id, status: { $in: confirmSvc.SELECTABLE }, paymentStatus: { $in: ['pending', 'not_started', 'failed'] } },
      {
        $set: { razorpayOrderId: orderRes.orderId, paymentStatus: 'pending' },
        $push: { paymentOrders: { orderId: orderRes.orderId, amountPaise: Math.round(Number(orderRes.amount) || amountPaise), createdAt: new Date() } }
      },
      { new: true }
    );
    if (!attached) {
      return res.status(409).json({ success: false, message: 'The request changed while creating the order. Please retry.' });
    }

    return res.json({
      success: true,
      data: {
        orderId: orderRes.orderId,
        amount: orderRes.amount,
        currency: orderRes.currency,
        key: process.env.RAZORPAY_KEY_ID,
        financials: request.financialSnapshot
      }
    });
  } catch (err) {
    console.error('[createWorkerBookingPayment]', err);
    return res.status(500).json({ success: false, message: 'Failed to initialize payment.' });
  }
};

/** Notifications that follow a successful confirmation (shared by online + cash). */
const announceConfirmation = async ({ request, assignments, bookings, method }) => {
  const farmerId = request.farmerId;
  const isCash = method === 'cash';
  const isDaily = request.bookingType === 'DAILY';

  for (const a of assignments) {
    await notify({
      recipientType: 'worker',
      recipientId: a.workerId,
      type: 'worker_booking_confirmed',
      title: isCash ? '🎉 Booking Confirmed (Cash on Service)!' : '🎉 Booking Confirmed & Paid!',
      message: isCash
        ? `You have been booked for ${request.workTitle}. Payment will be collected in cash directly from customer upon completion.`
        : `Your booking for ${request.workTitle} has been confirmed. You will earn ₹${a.netEarning}.`,
      relatedId: isCash ? a._id : request._id,
      relatedType: isCash ? 'IndWorkerAssignment' : 'WorkerBookingRequest',
      data: {
        assignmentId: a._id, requestId: request._id, bookingType: request.bookingType,
        paymentMethod: isCash ? 'cash' : 'online',
        scheduledDate: isDaily ? request.startDate : request.scheduledDate, startTime: request.startTime,
        link: `/worker/job/${a._id}`
      }
    });
    // both payment methods: the worker's job list must refresh the moment the job exists
    emitSafe(`worker_${a.workerId}`, 'assignment_confirmed', {
      assignmentId: a._id, requestId: request._id, bookingType: request.bookingType, paymentMethod: isCash ? 'cash' : 'online', serverTimestamp: new Date()
    });
    emitSafe(`worker_${a.workerId}`, 'workerJobsUpdated', {});
  }

  // Workers who accepted but were not booked are released (they were holding this slot); workers who never
  // answered just have the stale alert withdrawn.
  const bookedIds = new Set(assignments.map(a => String(a.workerId)));
  const acceptedIds = new Set([
    ...(request.dispatchedTo || []).filter(d => d.status === 'accepted').map(d => String(d.workerId)),
    ...(request.memberInvitations || []).filter(m => m.status === 'member_accepted').map(m => String(m.workerId))
  ]);
  for (const wId of acceptedIds) {
    if (bookedIds.has(wId)) continue;
    await notify({
      recipientType: 'worker', recipientId: wId, type: 'worker_not_selected',
      title: 'Booking filled',
      message: `The farmer booked other workers for "${request.workTitle}". You are free for this time slot. Thank you for responding!`,
      relatedId: request._id, relatedType: 'WorkerBookingRequest',
      data: { requestId: request._id, link: '/worker/booking-requests' }
    });
  }
  for (const d of (request.dispatchedTo || [])) {
    const wId = String(d.workerId);
    if (d.status !== 'pending' || bookedIds.has(wId)) continue;
    emitSafe(`worker_${wId}`, 'booking_request_taken', { requestId: request._id });
    emitSafe(`worker_${wId}`, 'workerJobsUpdated', {});
  }

  await notify({
    recipientType: 'user',
    recipientId: farmerId,
    type: 'worker_booking_confirmed',
    title: isCash ? '🎉 Worker Booking Confirmed (Cash on Service)!' : '🎉 Worker Booking Confirmed & Paid!',
    message: isCash
      ? `Booking confirmed with ${assignments.length} worker(s) for "${request.workTitle}". Payment will be collected in cash upon work completion.`
      : `Payment successful! ${assignments.length} worker(s) confirmed for "${request.workTitle}".`,
    relatedId: request._id,
    relatedType: 'WorkerBookingRequest',
    data: { requestId: request._id, workTitle: request.workTitle, workerCount: assignments.length, paymentMethod: isCash ? 'cash' : 'online', link: `/user/farmer-worker-request/${request._id}` }
  });

  emitSafe(`booking_req:${request._id}`, 'booking_confirmed', {
    requestId: request._id, assignmentIds: assignments.map(a => a._id), totalWorkers: assignments.length, serverTimestamp: new Date()
  });
  emitSafe(`user_${farmerId}`, 'booking_confirmed', {
    requestId: request._id, assignmentIds: assignments.map(a => a._id), bookingIds: bookings.map(b => b._id),
    status: 'confirmed', paymentMethod: isCash ? 'cash' : 'online', serverTimestamp: new Date()
  });
  emitSafe(`user_${farmerId}`, 'userBookingsUpdated', {});

  try {
    const { notifyWorkerBookingConfirmed } = require('../../services/adminBookingNotifier');
    notifyWorkerBookingConfirmed({
      request,
      workerCount: assignments.length,
      amount: bookings.reduce((sum, b) => sum + (b.totalAmount || 0), 0)
    });
  } catch (adminNotifErr) {
    console.warn('[announceConfirmation] Failed to notify admins:', adminNotifErr.message);
  }
};
exports.announceConfirmation = announceConfirmation;

const sendConfirmResult = (res, result, method) => {
  if (!result.ok) {
    return res.status(result.code || 400).json({ success: false, message: result.reason, refunded: !!result.refunded, ...(result.unavailable ? { unavailable: result.unavailable } : {}) });
  }
  const r = result.request;
  if (result.already) {
    return res.json({
      success: true,
      message: method === 'cash' ? 'Booking already confirmed.' : 'Payment already verified.',
      data: { requestId: r._id, assignmentIds: r.assignmentIds, bookingIds: r.finalBookingIds }
    });
  }
  return res.json({
    success: true,
    message: method === 'cash' ? 'Booking confirmed with Cash on Service.' : 'Payment verified and worker assignments created.',
    data: {
      requestId: r._id,
      assignmentIds: result.assignments.map(a => a._id),
      bookingIds: result.bookings.map(b => b._id),
      ...(method === 'cash' ? { paymentMethod: 'cash', paymentStatus: 'pending', confirmedWorkersCount: result.assignments.length } : {})
    }
  });
};

exports.verifyWorkerBookingPayment = async (req, res) => {
  try {
    const farmerId = req.user._id;
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Payment details are required.' });
    }

    // Authenticity first; an invalid signature never touches booking state.
    if (!verifyPayment(razorpay_order_id, razorpay_payment_id, razorpay_signature)) {
      return res.status(400).json({ success: false, message: 'Payment verification failed.' });
    }

    const result = await confirmSvc.confirmRequest({
      requestId: req.params.id, farmerId, method: 'online', orderId: razorpay_order_id, paymentId: razorpay_payment_id
    });
    if (result.ok && !result.already) {
      await announceConfirmation({ request: result.request, assignments: result.assignments, bookings: result.bookings, method: 'online' });
    }
    return sendConfirmResult(res, result, 'online');
  } catch (err) {
    console.error('[verifyWorkerBookingPayment]', err);
    return res.status(500).json({ success: false, message: 'Payment verification failed: ' + err.message });
  }
};

/**
 * Pay the whole booking from the farmer's wallet (no part payment)
 * POST /api/user/farmer-worker-request/:id/pay-wallet
 */
exports.payWorkerBookingFromWallet = async (req, res) => {
  try {
    const farmerId = req.user._id;
    const reqLoc = await WorkerBookingRequest.findOne({ _id: req.params.id, farmerId }).select('location').lean();
    // Admin-controlled: is this payment method allowed in the booking's area? (Settings > Payment Methods)
    const gate = await require('../../services/paymentMethodService').checkMethod({ type: 'worker', method: 'wallet', userId: farmerId, address: reqLoc?.location || null });
    if (!gate.ok) return res.status(403).json({ success: false, code: 'PAYMENT_METHOD_UNAVAILABLE', message: gate.message, allowed: gate.allowed });

    const result = await confirmSvc.payFromWallet({ requestId: req.params.id, farmerId });
    if (result.ok && !result.already) {
      await announceConfirmation({ request: result.request, assignments: result.assignments, bookings: result.bookings, method: 'online' });
    }
    if (!result.ok && result.insufficient) {
      return res.status(402).json({ success: false, message: result.reason, balance: result.balance, required: result.required });
    }
    const out = sendConfirmResult(res, result, 'online');
    return out;
  } catch (err) {
    console.error('[payWorkerBookingFromWallet]', err);
    return res.status(500).json({ success: false, message: 'Wallet payment failed: ' + err.message });
  }
};

/**
 * Confirm Worker Booking with Cash on Service (Pay on Completion)
 * POST /api/user/farmer-worker-request/:id/confirm-cash
 */
exports.confirmWorkerBookingCash = async (req, res) => {
  try {
    const farmerId = req.user._id;

    const settings = await getWorkerFinancialSettings();
    if (settings.workerCashPaymentEnabled === false) {
      return res.status(403).json({ success: false, message: 'Cash payment is currently disabled.' });
    }

    const reqLoc = await WorkerBookingRequest.findOne({ _id: req.params.id, farmerId }).select('location').lean();
    // Admin-controlled: is this payment method allowed in the booking's area? (Settings > Payment Methods)
    const gate = await require('../../services/paymentMethodService').checkMethod({ type: 'worker', method: 'cash', userId: farmerId, address: reqLoc?.location || null });
    if (!gate.ok) return res.status(403).json({ success: false, code: 'PAYMENT_METHOD_UNAVAILABLE', message: gate.message, allowed: gate.allowed });

    const result = await confirmSvc.confirmRequest({ requestId: req.params.id, farmerId, method: 'cash' });
    if (result.ok && !result.already) {
      await announceConfirmation({ request: result.request, assignments: result.assignments, bookings: result.bookings, method: 'cash' });
    }
    return sendConfirmResult(res, result, 'cash');
  } catch (err) {
    console.error('[confirmWorkerBookingCash]', err);
    return res.status(500).json({ success: false, message: 'Failed to confirm booking with cash: ' + err.message });
  }
};

/**
 * Unified Parent Tracking Data
 * GET /api/user/farmer-worker-request/:id/tracking
 */
exports.getWorkerBookingTrackingData = async (req, res) => {
  try {
    const farmerId = req.user._id;
    const { id } = req.params;

    const request = await WorkerBookingRequest.findOne({
      _id: id,
      farmerId
    })
      .populate({
        path: 'assignmentIds',
        populate: {
          path: 'workerId',
          select: 'name phone profilePicture skills rating averageRating primaryService experience'
        }
      })
      .populate({
        path: 'selectedWorkerIds',
        select: 'name phone profilePicture skills rating averageRating primaryService experience'
      });

    if (!request) {
      return res.status(404).json({ success: false, message: 'Worker booking request not found.' });
    }

    let assignments = await IndWorkerAssignment.find({
      parentRequestId: request._id,
      assignmentStatus: { $ne: 'CANCELLED' }
    }).populate('workerId', 'name phone profilePicture skills rating averageRating primaryService experience');

    // Ensure each active assignment has completion and visit OTPs ready
    for (let assign of assignments) {
      if (assign.bookingType === 'DAILY') {
        const dayIdx = assign.currentDayIndex || 1;
        let dayLog = assign.dailyLogs?.find(l => l.dayNumber === dayIdx);
        if (!dayLog) {
          const rawVisitOtp = Math.floor(1000 + Math.random() * 9000).toString();
          const visitOtpHash = crypto.createHash('sha256').update(rawVisitOtp).digest('hex');
          assign.dailyLogs.push({
            dayNumber: dayIdx,
            date: new Date(),
            journeyStatus: 'NOT_STARTED',
            visitOtpCode: rawVisitOtp,
            visitOtpHash,
            visitOtpStatus: 'PENDING',
            visitOtpExpiresAt: new Date(Date.now() + 48 * 60 * 60 * 1000),
            workStatus: 'NOT_STARTED'
          });
          await assign.save();
          dayLog = assign.dailyLogs?.find(l => l.dayNumber === dayIdx);
        }

        // If today's completion OTP is not generated yet, pre-generate it
        if (dayLog && !dayLog.completionOtpCode && dayLog.workStatus !== 'COMPLETED') {
          const rawCompletionOtp = Math.floor(1000 + Math.random() * 9000).toString();
          dayLog.completionOtpCode = rawCompletionOtp;
          dayLog.completionOtpHash = crypto.createHash('sha256').update(rawCompletionOtp).digest('hex');
          dayLog.completionOtpExpiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000);
          await assign.save();
        }
      } else {
        // HOURLY completion OTP
        if (!assign.completionOtpCode && assign.completionStatus !== 'OTP_VERIFIED') {
          const rawCompletionOtp = Math.floor(1000 + Math.random() * 9000).toString();
          const completionOtpHash = crypto.createHash('sha256').update(rawCompletionOtp).digest('hex');
          assign.completionOtpCode = rawCompletionOtp;
          assign.completionOtpHash = completionOtpHash;
          assign.completionOtpExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
          await assign.save();
        }
      }
    }

    // Fetch extensions for this booking
    const IndWorkerExtension = require('../../models/IndWorkerExtension');
    const extensions = await IndWorkerExtension.find({
      parentRequestId: request._id
    }).populate('workerExtensions.workerId', 'name phone profilePicture').sort({ createdAt: -1 });

    const { buildFarmerPaymentSummary } = require('../../services/workerFinancialService');
    const confirmedExts = (extensions || []).filter(e => e.status === 'CONFIRMED');
    const requestData = request.toObject ? request.toObject() : { ...request };
    requestData.paymentSummary = buildFarmerPaymentSummary(request, assignments, null, confirmedExts);
    requestData.confirmedExtensions = confirmedExts;

    // once the request is over, the farmer no longer gets the workers' phone numbers or exact places
    const { hideContactsIfClosed, isClosedStatus } = require('../../utils/closedBookingPrivacy');
    const closed = isClosedStatus(request.status);
    const plain = (x) => (x && typeof x.toObject === 'function' ? x.toObject() : x);
    return res.json({
      success: true,
      data: {
        request: hideContactsIfClosed(requestData),
        assignments: closed ? (assignments || []).map((a) => hideContactsIfClosed({ ...plain(a), status: request.status })) : assignments,
        extensions: closed ? (extensions || []).map((e) => hideContactsIfClosed({ ...plain(e), status: request.status })) : extensions
      }
    });
  } catch (err) {
    console.error('[getWorkerBookingTrackingData]', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch tracking data: ' + err.message });
  }
};

const { issueOtp: issueFreshOtp, OTP_MAX_REGENERATIONS: MAX_OTP_REGEN } = require('../../utils/otpUtil');
const A_OPEN = { assignmentStatus: 'CONFIRMED', settlementStatus: 'PENDING' };

/** Farmer-only: loads an assignment the caller owns and that is still open. */
const loadOwnedOpenAssignment = (req) =>
  IndWorkerAssignment.findOne({ _id: req.params.assignmentId, parentRequestId: req.params.id, farmerId: req.user._id, ...A_OPEN });

/**
 * Farmer generates the HOURLY completion OTP. Only once the visit is verified and before completion.
 * POST /api/user/farmer-worker-request/:id/assignment/:assignmentId/completion-otp
 */
exports.generateFarmerCompletionOtp = async (req, res) => {
  try {
    const { id, assignmentId } = req.params;
    if (!OID(id) || !OID(assignmentId)) return res.status(404).json({ success: false, message: 'Assignment not found.' });

    const exists = await loadOwnedOpenAssignment(req);
    if (!exists) return res.status(404).json({ success: false, message: 'Assignment not found or no longer open.' });
    if (exists.bookingType === 'DAILY') {
      return exports.generateDailyCompletionOtp(req, res);
    }

    const otp = issueFreshOtp();
    const assignment = await IndWorkerAssignment.findOneAndUpdate(
      // End OTP only once the worker has STOPPED work (submit-proof → workStatus SUBMITTED)
      { _id: assignmentId, parentRequestId: id, farmerId: req.user._id, ...A_OPEN, visitOtpStatus: 'VERIFIED', workStatus: 'SUBMITTED', completionStatus: 'PENDING' },
      { $set: { completionOtpCode: otp.code, completionOtpHash: otp.hash, completionOtpExpiresAt: otp.expiresAt, completionOtpAttempts: 0 } },
      { new: true }
    );
    if (!assignment) {
      return res.status(409).json({ success: false, message: 'The End OTP is available once the worker taps Stop Work.' });
    }

    return res.json({
      success: true,
      message: 'Completion OTP generated successfully.',
      data: { assignmentId: assignment._id, completionOtp: otp.code, expiresAt: otp.expiresAt }
    });
  } catch (err) {
    console.error('[generateFarmerCompletionOtp]', err);
    return res.status(500).json({ success: false, message: 'Failed to generate completion OTP.' });
  }
};


/**
 * Farmer removes / concludes ONE worker.
 *   • not started yet  → the assignment is cancelled and that worker's reserve share is refunded
 *                        (removing the LAST open worker cancels the whole booking, full refund)
 *   • between days     → DAILY worker stops now: settled for the days actually worked, unused days refunded
 *   • mid-day          → DAILY worker finishes today, then stops (settled + refunded on completion)
 *   • HOURLY job already running → not allowed
 * POST /api/user/farmer-worker-request/:id/decrease-worker   Body: { assignmentId, reason }
 */
exports.decreaseWorker = async (req, res) => {
  try {
    const farmerId = req.user._id;
    const { id } = req.params;
    const { assignmentId } = req.body || {};
    const reason = typeof (req.body || {}).reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';

    if (!assignmentId || !OID(assignmentId) || !OID(id)) {
      return res.status(400).json({ success: false, message: 'A valid assignmentId is required' });
    }

    const request = await WorkerBookingRequest.findOne({ _id: id, farmerId });
    if (!request) {
      return res.status(404).json({ success: false, message: 'Worker booking request not found' });
    }
    if (!['confirmed', 'in_progress', 'partially_completed'].includes(request.status)) {
      return res.status(409).json({ success: false, message: `Workers can only be removed from an active booking (status: ${request.status}).` });
    }

    const assignment = await IndWorkerAssignment.findOne({ _id: assignmentId, parentRequestId: request._id, farmerId, assignmentStatus: 'CONFIRMED' });
    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Active assignment not found' });
    }
    if (assignment.settlementStatus !== 'PENDING' || assignment.completionStatus === 'OTP_VERIFIED') {
      return res.status(409).json({ success: false, message: 'This worker has already finished and is being settled.' });
    }
    if (assignment.isDecreased) {
      return res.json({ success: true, message: 'This worker has already been marked as decreased.', data: assignment });
    }
    // team THEKA: the Team Leader finishes the task for the team (one End OTP); without them the job cannot end
    const teamSvc = require('../../services/teamThekaService');
    if (teamSvc.isTeamContract(request) && teamSvc.isLeaderJob(assignment, request)) {
      return res.status(409).json({ success: false, message: 'The Team Leader runs this theka for the whole team and cannot be removed alone. Cancel the booking instead.' });
    }

    const isDaily = assignment.bookingType === 'DAILY';
    const settlementSvc = require('../../services/workerSettlementService');
    const notStarted = isDaily
      ? (!(assignment.workedDays > 0) && assignment.visitOtpStatus !== 'VERIFIED')
      : (assignment.visitOtpStatus !== 'VERIFIED' && assignment.workStatus === 'NOT_STARTED');
    const midDay = isDaily && assignment.visitOtpStatus === 'VERIFIED';

    if (!isDaily && !notStarted) {
      return res.status(409).json({ success: false, message: 'A running hourly job cannot be cut short. Please contact support.' });
    }

    // ── not started: cancel this worker (or the whole booking if they are the last one) ──
    if (notStarted) {
      const open = await IndWorkerAssignment.countDocuments({ parentRequestId: request._id, assignmentStatus: 'CONFIRMED' });
      if (open <= 1) {
        const result = await cancelSvc.cancelWorkerBooking({ requestId: request._id, farmerId, actor: 'farmer', actorId: farmerId, reason: reason || 'Last worker removed by farmer' });
        if (!result.ok) return res.status(result.code).json({ success: false, message: result.reason });
        await announceCancellation({ request: result.request, workerIds: result.workerIds, refundAmount: result.refundAmount, wasConfirmed: true });
        return res.json({ success: true, message: 'The only worker was removed, so the booking was cancelled and refunded.', data: { bookingCancelled: true, refundAmount: result.refundAmount } });
      }

      const cancelled = await IndWorkerAssignment.findOneAndUpdate(
        {
          _id: assignment._id, assignmentStatus: 'CONFIRMED', settlementStatus: 'PENDING', completionStatus: 'PENDING',
          visitOtpStatus: { $ne: 'VERIFIED' }, workedDays: { $in: [0, null] }
        },
        {
          $set: {
            assignmentStatus: 'CANCELLED', cancelledAt: new Date(), cancellationReason: reason || 'Removed by farmer', cancelledBy: 'farmer',
            isDecreased: true, decreasedAt: new Date(), decreaseReason: reason || 'Decreased by farmer'
          },
          $push: { auditLog: { at: new Date(), actor: 'farmer', actorId: farmerId, event: 'removed_before_start', meta: { reason } } }
        },
        { new: true }
      );
      if (!cancelled) {
        return res.status(409).json({ success: false, message: 'The worker has just started; please retry.' });
      }
      if (cancelled.legacyBookingId) await Booking.updateOne({ _id: cancelled.legacyBookingId, status: { $nin: ['completed', 'cancelled'] } }, { $set: { status: 'cancelled', cancellationReason: reason || 'Removed by farmer' } });
      const refund = await settlementSvc.refundWorkerReserveShare(cancelled._id, { actor: 'farmer', actorId: farmerId });

      emitSafe(`booking_req:${request._id}`, 'assignment_decreased', { requestId: request._id, assignmentId: cancelled._id, workerId: cancelled.workerId, isDecreased: true, cancelled: true, serverTimestamp: new Date() });
      await notify({
        recipientType: 'worker', recipientId: cancelled.workerId, type: 'worker_booking_cancelled', title: '❌ Booking Cancelled',
        message: `The farmer has removed you from "${request.workTitle || 'this job'}" before work began.`,
        relatedId: request._id, relatedType: 'WorkerBookingRequest', data: { assignmentId: cancelled._id }
      });
      return res.json({
        success: true,
        message: refund.refundAmount > 0
          ? `Worker removed. ₹${refund.refundAmount} refunded to your wallet.`
          : (require('../../services/teamThekaService').isTeamContract(request)
            // team THEKA: the total is for the whole task, which the rest of the team still does
            ? 'Worker removed. This theka is one price for the whole task, so nothing is refunded: the rest of the team shares the full price.'
            : 'Worker removed.'),
        data: cancelled
      });
    }

    // ── DAILY, work already done on some days ──
    const flagged = await IndWorkerAssignment.findOneAndUpdate(
      { _id: assignment._id, assignmentStatus: 'CONFIRMED', settlementStatus: 'PENDING', isDecreased: { $ne: true } },
      {
        $set: { isDecreased: true, decreasedAt: new Date(), decreaseReason: reason || 'Decreased by farmer' },
        $push: { auditLog: { at: new Date(), actor: 'farmer', actorId: farmerId, event: 'decreased', meta: { reason, midDay } } }
      },
      { new: true }
    );
    if (!flagged) {
      return res.status(409).json({ success: false, message: 'This worker changed state; please retry.' });
    }

    let message = 'Worker marked for decrease. Settlement will occur upon current day completion.';
    let data = flagged;
    if (!midDay) {
      // between days: nothing is running — stop now instead of forcing another paid day
      const wac = require('./workerAssignmentController');
      const fin = await wac._finalizeDecreasedBetweenDays(flagged._id);
      data = fin.assignment || flagged;
      message = 'Worker schedule concluded. Settlement completed for the days worked and unused days were refunded.';
    }

    emitSafe(`booking_req:${request._id}`, 'assignment_decreased', { requestId: request._id, assignmentId: flagged._id, workerId: flagged.workerId, isDecreased: true, decreasedAt: flagged.decreasedAt, serverTimestamp: new Date() });
    await notify({
      recipientType: 'worker', recipientId: flagged.workerId, type: 'worker_decreased', title: 'Booking Update: Schedule Concluded',
      message: midDay
        ? 'The farmer has concluded this job after today. Your current day work will be settled upon today’s completion.'
        : 'The farmer has concluded this job. Your completed days have been settled.',
      relatedId: request._id, relatedType: 'WorkerBookingRequest', data: { assignmentId: flagged._id }
    });

    return res.json({ success: true, message, data });
  } catch (err) {
    console.error('[decreaseWorker]', err);
    return res.status(500).json({ success: false, message: 'Failed to decrease worker: ' + err.message });
  }
};

// ── extra workers: when the new worker can join ────────────────────────────────────────────────────────────────────
const ADDON_LEAD_MINUTES = 15; // the new worker is asked to come this long after the farmer asks (rounded up to 5 minutes)
const ADDON_MIN_HOURLY_MINUTES = 30; // an hourly add-on needs at least this much of the booked slot left
const addOnToMinutes = (hm) => { const [h, m] = String(hm || '00:00').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
const addOnToHm = (mins) => `${String(Math.floor(mins / 60) % 24).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
const addOnJoinMinutes = () => {
  const parts = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  const nowMins = (parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10) % 24) * 60 + parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
  return Math.ceil((nowMins + ADDON_LEAD_MINUTES) / 5) * 5;
};

/**
 * Farmer asks for MORE workers on an active booking.
 * The add-on is its own WorkerBookingRequest (linked via addOnOfRequestId) and goes through the standard
 * dispatch → worker accepts (consent) → farmer selects → pays → confirmed flow. Nothing is assigned or paid
 * implicitly, and the original booking's reserve / refund maths stay untouched.
 * POST /api/user/farmer-worker-request/:id/add-workers
 * Body: { additionalWorkersCount, startDate, numberOfDays, offeredRate, assignedWorkerIds? }
 */
exports.addExtraWorkers = async (req, res) => {
  try {
    const farmerId = req.user._id;
    const { id } = req.params;
    const b = req.body || {};
    if (!OID(id)) return res.status(404).json({ success: false, message: 'Worker booking request not found' });

    const count = Number(b.additionalWorkersCount ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > 50) {
      return res.status(400).json({ success: false, message: 'additionalWorkersCount must be a whole number between 1 and 50.' });
    }

    const parent = await WorkerBookingRequest.findOne({ _id: id, farmerId });
    if (!parent) {
      return res.status(404).json({ success: false, message: 'Worker booking request not found' });
    }
    if (!['confirmed', 'in_progress', 'partially_completed'].includes(parent.status)) {
      return res.status(409).json({ success: false, message: 'Additional workers can only be added to confirmed or in-progress bookings.' });
    }

    if (workerBookingMath.isContractTheka(parent)) {
      return res.status(409).json({ success: false, message: 'This theka is one price for the whole task, so workers cannot be added. The team that took it finishes it.' });
    }
    const isDaily = parent.bookingType === 'DAILY';
    const rate = Number(b.offeredRate) || (isDaily ? (parent.maxDailyRate || parent.minDailyRate) : (parent.maxRate || parent.minRate));
    if (!Number.isFinite(rate) || rate <= 0 || rate > 100000) {
      return res.status(400).json({ success: false, message: 'A valid rate is required.' });
    }

    const open = await WorkerBookingRequest.findOne({ addOnOfRequestId: parent._id, status: { $in: ['pending', 'matching', 'awaiting_farmer_confirmation'] } }).select('_id');
    if (open) {
      return res.status(409).json({ success: false, message: 'An add-on request for this booking is already in progress.', data: { requestId: open._id } });
    }

    // Exclude all workers already assigned or confirmed on the parent booking
    const existingAssignments = await IndWorkerAssignment.find({
      parentRequestId: parent._id,
      assignmentStatus: { $ne: 'CANCELLED' }
    }).select('workerId').lean();

    const parentExcluded = [
      ...(parent.finalWorkers || []).map(String),
      ...(parent.selectedWorkerIds || []).map(String),
      ...existingAssignments.map(a => String(a.workerId))
    ].filter(Boolean);
    const uniqueExcludedWorkerIds = [...new Set(parentExcluded)];

    const body = {
      workCategory: parent.workCategory, workTitle: parent.workTitle, workDescription: parent.workDescription,
      requiredSkills: parent.requiredSkills, additionalInstructions: parent.additionalInstructions,
      requiredWorkers: count, location: parent.location ? (parent.location.toObject ? parent.location.toObject() : parent.location) : undefined,
      excludeWorkerIds: uniqueExcludedWorkerIds,
      addOnOfRequestId: parent._id,
      shiftDurationHours: parent.shiftDurationHours || 9,
      breakDurationHours: parent.breakDurationHours || 1,
      workDurationHours: parent.workDurationHours || 8
    };
    if (isDaily) {
      const days = Number(b.numberOfDays ?? 1);
      if (!Number.isInteger(days) || days < 1 || days > 30) {
        return res.status(400).json({ success: false, message: 'numberOfDays must be a whole number between 1 and 30.' });
      }
      const start = b.startDate ? new Date(b.startDate) : new Date();
      if (isNaN(start.getTime())) return res.status(400).json({ success: false, message: 'Invalid startDate.' });
      // An extra worker for TODAY joins a day that has already begun: the parent's reporting time is long past, so the worker
      // is asked to come in a little while (a short lead, rounded to 5 minutes) instead of at the original time.
      let reportingTime = parent.reportingTime || '09:00';
      if (getIstDateString(start) === getIstDateString(new Date())) {
        const join = addOnJoinMinutes();
        if (join > 23 * 60) {
          return res.status(409).json({ success: false, message: 'It is too late to bring an extra worker in today. Choose tomorrow.' });
        }
        if (join > addOnToMinutes(reportingTime)) reportingTime = addOnToHm(join);
      }
      Object.assign(body, {
        bookingType: 'DAILY',
        startDate: start.toISOString().slice(0, 10),
        numberOfDays: days,
        reportingTime,
        minDailyRate: rate,
        maxDailyRate: rate
      });
    } else {
      // HOURLY: the extra worker joins the same booked slot, but only for the time that is left: they start in a little while
      // (not at the already-passed start time), so the farmer pays only for the remaining hours.
      let startTime = parent.startTime;
      if (getIstDateString(parent.scheduledDate) === getIstDateString(new Date())) {
        const join = addOnJoinMinutes();
        if (join > addOnToMinutes(startTime)) startTime = addOnToHm(join);
      }
      if (addOnToMinutes(parent.endTime) - addOnToMinutes(startTime) < ADDON_MIN_HOURLY_MINUTES) {
        return res.status(409).json({
          success: false,
          message: `Too little of the booked time is left to add a worker (at least ${ADDON_MIN_HOURLY_MINUTES} minutes are needed). Extend the booking first if you need more time.`
        });
      }
      Object.assign(body, {
        bookingType: 'HOURLY', scheduledDate: parent.scheduledDate, startTime, endTime: parent.endTime, minRate: rate, maxRate: rate
      });
    }
    // a single named worker can be targeted; the worker must still ACCEPT (no one is assigned without consent)
    if (Array.isArray(b.assignedWorkerIds) && b.assignedWorkerIds.length === 1 && OID(b.assignedWorkerIds[0])) {
      body.targetedWorkerId = String(b.assignedWorkerIds[0]);
    }

    // reuse the standard creation path (validation, routing, dispatch) through a response shim
    let created = null; let failure = null;
    const shim = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(payload) { if (this.statusCode >= 400 || payload?.success === false) failure = { code: this.statusCode, payload }; else created = payload; return this; }
    };
    await exports.createFarmerRequest({ user: req.user, body }, shim);
    if (failure) return res.status(failure.code).json(failure.payload);

    const childId = created?.data?._id || created?.data?.requestId || created?.data?.id;
    if (childId) {
      // the add-on's number is the original booking's number plus A1, A2...: one glance tells which booking it belongs to
      const earlier = await WorkerBookingRequest.countDocuments({ addOnOfRequestId: parent._id, _id: { $ne: childId } });
      const parentRef = parent.bookingNumber || require('../../utils/bookingRef').requestRef(parent._id);
      await WorkerBookingRequest.updateOne({ _id: childId }, { $set: { addOnOfRequestId: parent._id, bookingNumber: `${parentRef}-A${earlier + 1}` } });
      await WorkerBookingRequest.updateOne({ _id: parent._id }, { $push: { auditLog: { at: new Date(), actor: 'farmer', actorId: farmerId, event: 'add_workers_requested', meta: { requestId: childId, count } } } });
    }

    return res.json({
      success: true,
      message: `Request for ${count} additional worker(s) sent. You will be asked to select workers and pay once they accept.`,
      data: { requestId: childId, parentRequestId: parent._id, additionalWorkersCount: count, rate, bookingType: parent.bookingType, paymentRequired: true }
    });
  } catch (err) {
    console.error('[addExtraWorkers]', err);
    return res.status(500).json({ success: false, message: 'Failed to add extra workers: ' + err.message });
  }
};

/**
 * Farmer retrieves the CURRENT day's visit OTP for a DAILY assignment (creates the day's log if missing).
 * An expired / locked OTP is never silently reused: the farmer must call regenerate-visit-otp.
 * POST /api/user/farmer-worker-request/:id/assignment/:assignmentId/daily-visit-otp
 */
exports.getOrCreateDailyVisitOtp = async (req, res) => {
  try {
    const { id, assignmentId } = req.params;
    if (!OID(id) || !OID(assignmentId)) return res.status(404).json({ success: false, message: 'Assignment not found' });

    const assignment = await loadOwnedOpenAssignment(req);
    if (!assignment) return res.status(404).json({ success: false, message: 'Assignment not found' });
    if (assignment.bookingType !== 'DAILY') {
      return res.status(400).json({ success: false, message: 'This endpoint is for DAILY bookings.' });
    }

    const targetDay = assignment.currentDayIndex || 1; // only the current day; never future / past days
    let log = assignment.dailyLogs?.find(l => l.dayNumber === targetDay);

    if (!log) {
      const otp = issueFreshOtp();
      await IndWorkerAssignment.updateOne(
        { _id: assignmentId, 'dailyLogs.dayNumber': { $ne: targetDay } },
        { $push: { dailyLogs: { dayNumber: targetDay, date: new Date(), journeyStatus: 'NOT_STARTED', visitOtpCode: otp.code, visitOtpHash: otp.hash, visitOtpStatus: 'PENDING', visitOtpExpiresAt: otp.expiresAt, visitOtpAttempts: 0, workStatus: 'NOT_STARTED' } } }
      );
      const fresh = await IndWorkerAssignment.findById(assignmentId);
      log = fresh.dailyLogs.find(l => l.dayNumber === targetDay);
    }

    return res.json({
      success: true,
      data: {
        assignmentId: assignment._id,
        dayNumber: targetDay,
        visitOtp: log.visitOtpStatus === 'VERIFIED' ? null : log.visitOtpCode,
        visitOtpStatus: log.visitOtpStatus,
        expired: !!(log.visitOtpExpiresAt && log.visitOtpExpiresAt <= new Date()),
        expiresAt: log.visitOtpExpiresAt
      }
    });
  } catch (err) {
    console.error('[getOrCreateDailyVisitOtp]', err);
    return res.status(500).json({ success: false, message: 'Failed to retrieve daily visit OTP.' });
  }
};

/**
 * Farmer re-issues the visit OTP (hourly or the current DAILY day) after it expired or the worker got locked out.
 * Capped, and only while the visit has not been verified.
 * POST /api/user/farmer-worker-request/:id/assignment/:assignmentId/regenerate-visit-otp
 */
exports.regenerateVisitOtp = async (req, res) => {
  try {
    const { id, assignmentId } = req.params;
    if (!OID(id) || !OID(assignmentId)) return res.status(404).json({ success: false, message: 'Assignment not found' });

    const assignment = await loadOwnedOpenAssignment(req);
    if (!assignment) return res.status(404).json({ success: false, message: 'Assignment not found or no longer open.' });

    const isDaily = assignment.bookingType === 'DAILY';
    const day = assignment.currentDayIndex || 1;
    const otp = issueFreshOtp();
    const base = { _id: assignmentId, parentRequestId: id, farmerId: req.user._id, ...A_OPEN, visitOtpRegenerations: { $lt: MAX_OTP_REGEN } };

    let updated;
    if (isDaily) {
      updated = await IndWorkerAssignment.findOneAndUpdate(
        { ...base, dailyLogs: { $elemMatch: { dayNumber: day, visitOtpStatus: { $ne: 'VERIFIED' } } } },
        {
          $set: { 'dailyLogs.$.visitOtpCode': otp.code, 'dailyLogs.$.visitOtpHash': otp.hash, 'dailyLogs.$.visitOtpExpiresAt': otp.expiresAt, 'dailyLogs.$.visitOtpAttempts': 0, 'dailyLogs.$.visitOtpStatus': 'PENDING' },
          $inc: { visitOtpRegenerations: 1 }
        },
        { new: true }
      );
    } else {
      updated = await IndWorkerAssignment.findOneAndUpdate(
        { ...base, visitOtpStatus: { $ne: 'VERIFIED' } },
        {
          $set: { visitOtpCode: otp.code, visitOtpHash: otp.hash, visitOtpExpiresAt: otp.expiresAt, visitOtpAttempts: 0, visitOtpStatus: 'PENDING' },
          $inc: { visitOtpRegenerations: 1 }
        },
        { new: true }
      );
    }
    if (!updated) {
      const fresh = await IndWorkerAssignment.findById(assignmentId);
      const capped = fresh && (fresh.visitOtpRegenerations || 0) >= MAX_OTP_REGEN;
      return res.status(capped ? 429 : 409).json({
        success: false,
        message: capped ? 'Visit OTP can no longer be regenerated. Please contact support.' : 'The visit has already been verified.'
      });
    }

    return res.json({
      success: true,
      message: 'A new visit OTP has been generated.',
      data: { assignmentId: updated._id, ...(isDaily ? { dayNumber: day } : {}), visitOtp: otp.code, expiresAt: otp.expiresAt, regenerationsLeft: MAX_OTP_REGEN - updated.visitOtpRegenerations }
    });
  } catch (err) {
    console.error('[regenerateVisitOtp]', err);
    return res.status(500).json({ success: false, message: 'Failed to regenerate visit OTP.' });
  }
};

/**
 * Farmer generates the Completion OTP for the CURRENT day of a DAILY assignment (after that day's visit is verified).
 * POST /api/user/farmer-worker-request/:id/assignment/:assignmentId/daily-completion-otp
 */
exports.generateDailyCompletionOtp = async (req, res) => {
  try {
    const { id, assignmentId } = req.params;
    if (!OID(id) || !OID(assignmentId)) return res.status(404).json({ success: false, message: 'Assignment not found' });

    const assignment = await loadOwnedOpenAssignment(req);
    if (!assignment) return res.status(404).json({ success: false, message: 'Assignment not found' });
    if (assignment.bookingType !== 'DAILY') {
      return res.status(400).json({ success: false, message: 'This endpoint is for DAILY bookings.' });
    }

    const targetDay = assignment.currentDayIndex || 1;
    const otp = issueFreshOtp();
    const updated = await IndWorkerAssignment.findOneAndUpdate(
      {
        _id: assignmentId, parentRequestId: id, farmerId: req.user._id, ...A_OPEN,
        workStatus: 'SUBMITTED', // the worker has stopped today's work
        dailyLogs: { $elemMatch: { dayNumber: targetDay, visitOtpStatus: 'VERIFIED', workStatus: { $ne: 'COMPLETED' } } }
      },
      { $set: { 'dailyLogs.$.completionOtpCode': otp.code, 'dailyLogs.$.completionOtpHash': otp.hash, 'dailyLogs.$.completionOtpExpiresAt': otp.expiresAt, 'dailyLogs.$.completionOtpAttempts': 0 } },
      { new: true }
    );
    if (!updated) {
      return res.status(409).json({ success: false, message: `Day ${targetDay} End OTP is available once the worker taps Stop Work.` });
    }

    return res.json({
      success: true,
      message: `Day ${targetDay} Completion OTP generated.`,
      data: { assignmentId: updated._id, dayNumber: targetDay, completionOtp: otp.code, expiresAt: otp.expiresAt }
    });
  } catch (err) {
    console.error('[generateDailyCompletionOtp]', err);
    return res.status(500).json({ success: false, message: 'Failed to generate completion OTP.' });
  }
};


exports.dispatchWave = dispatchWave;
exports.buildSkillQuery = buildSkillQuery;
exports.normalizeSkills = normalizeSkills;
exports.computeWorkerDistanceKm = computeWorkerDistanceKm;
exports.getAcceptWindowMs = getAcceptWindowMs;
exports.hasTimeConflict = hasTimeConflict;
exports.hasDailyConflict = hasDailyConflict;
exports.parseTimeToMinutes = parseTimeToMinutes;
exports.doTimesOverlap = doTimesOverlap;
exports.isSameCalendarDate = isSameCalendarDate;
exports.getCalendarDateStrings = getCalendarDateStrings;
exports.extractDocTimeRange = extractDocTimeRange;

