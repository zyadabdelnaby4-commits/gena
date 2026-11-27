const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const db = require('../db');
const payroll = require('../payroll');
const timeUtils = require('../timeUtils');
const spoofUtils = require('../spoofUtils');
const { requireRole, JWT_SECRET } = require('../middleware/auth');

// Protect all routes with teacher-only middleware
router.use(requireRole('teacher'));

// Haversine formula to calculate distance in meters
const calculateDistance = (lat1, lon1, lat2, lon2) => {
  const R = 6371e3;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;

  const a = Math.sin(dp / 2) * Math.sin(dp / 2) +
            Math.cos(p1) * Math.cos(p2) *
            Math.sin(dl / 2) * Math.sin(dl / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c;
};

const getTodayDateString = () => {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

// GET /api/teacher/dashboard - get current stats, geofence center, and active check-in
router.get('/dashboard', async (req, res) => {
  try {
    const teacherId = req.user.id;

    // 1. Get teacher profile & center settings in parallel
    const [profile, settings] = await Promise.all([
      db.getUserById(teacherId),
      db.getSettings()
    ]);

    if (!profile) {
      return res.status(404).json({ success: false, message: 'Teacher profile not found.' });
    }

    const todayStr = timeUtils.getDateStringInTimezone(new Date(), settings.center_timezone);
    const center = {
      lat: settings.center_lat,
      lon: settings.center_lon,
      radius: settings.center_radius,
      timezone: settings.center_timezone
    };

    // 3 & 4. Fetch aggregated stats and active check-in in parallel
    const [stats, activeCheckin] = await Promise.all([
      db.getTeacherStats(teacherId, todayStr),
      db.getActiveAttendance(teacherId)
    ]);

    res.json({
      success: true,
      profile,
      center,
      stats: {
        ...stats,
        lastReceivedPayment: profile.last_received_payment || 'N/A'
      },
      activeCheckin
    });
  } catch (error) {
    console.error('Teacher dashboard error:', error);
    res.status(500).json({ success: false, message: 'Server error retrieving dashboard statistics.' });
  }
});

// POST /api/teacher/check-in - GPS Geofenced check-in
router.post('/check-in', async (req, res) => {
  const { lat, lon, accuracy } = req.body;
  const teacherId = req.user.id;

  if (lat === undefined || lon === undefined) {
    return res.status(400).json({ success: false, message: 'GPS coordinates are required to check in.' });
  }

  try {
    const activeCheckin = await db.getActiveAttendance(teacherId);
    if (activeCheckin) {
      return res.status(400).json({ success: false, message: 'You are already checked in. Please check out first.' });
    }

    const settings = await db.getSettings();
    const centerLat = settings.center_lat;
    const centerLon = settings.center_lon;
    const radiusLimit = settings.center_radius;

    const distance = calculateDistance(lat, lon, centerLat, centerLon);

    if (distance > radiusLimit) {
      const distKmStr = spoofUtils.formatDistanceKm(distance);
      // Log fake GPS attempt (UTC timestamp, distance in km)
      await db.createFakeGpsLog({
        teacher_id: teacherId,
        timestamp: new Date().toISOString(),
        action_type: 'check-in',
        user_lat: lat,
        user_lon: lon,
        center_lat: centerLat,
        center_lon: centerLon,
        reason: `Outside center geofence bounds. Distance: ${distKmStr}`
      });

      return res.status(403).json({
        success: false,
        message: `Check-in denied. You are ${distKmStr} away from the center.`
      });
    }

    if (accuracy && Number(accuracy) > 200) {
      await db.createFakeGpsLog({
        teacher_id: teacherId,
        timestamp: new Date().toISOString(),
        action_type: 'check-in-warning',
        user_lat: lat,
        user_lon: lon,
        center_lat: centerLat,
        center_lon: centerLon,
        reason: `Weak GPS accuracy: ${Math.round(Number(accuracy))}m.`
      });
    }

    const now = new Date();
    const nowUtcIso = now.toISOString();
    const todayStr = timeUtils.getDateStringInTimezone(now, settings.center_timezone);
    const timeStr = timeUtils.getTimeStringInTimezone(now, settings.center_timezone);

    await db.createAttendance({
      teacher_id: teacherId,
      date: todayStr,
      check_in_time: timeStr,
      check_in_at: nowUtcIso,
      check_in_lat: lat,
      check_in_lon: lon,
      status: 'present',
      is_fake_gps: 0,
      check_in_type: 'gps'
    });

    res.json({ success: true, message: 'Checked in successfully.' });
  } catch (error) {
    console.error('Check-in error:', error);
    res.status(500).json({ success: false, message: 'Server error during check-in.' });
  }
});

// POST /api/teacher/check-in/qr - QR Code fallback check-in (bypasses geofence)
router.post('/check-in/qr', async (req, res) => {
  const { qr_token } = req.body;
  const teacherId = req.user.id;

  if (!qr_token) {
    return res.status(400).json({ success: false, message: 'QR Code token is required.' });
  }

  try {
    // 1. Verify not already checked in
    const activeCheckin = await db.getActiveAttendance(teacherId);
    if (activeCheckin) {
      return res.status(400).json({ success: false, message: 'You are already checked in.' });
    }

    // 2. Validate token (Match calculated daily token in center timezone)
    const settings = await db.getSettings();
    const now = new Date();
    const nowUtcIso = now.toISOString();
    const todayStr = timeUtils.getDateStringInTimezone(now, settings.center_timezone);

    const expectedToken = crypto.createHash('md5')
      .update(`${settings.center_lat}_${settings.center_lon}_${todayStr}_${JWT_SECRET}`)
      .digest('hex');

    if (qr_token !== expectedToken) {
      return res.status(403).json({
        success: false,
        message: 'Invalid or expired QR code. Please scan the current code displayed on the admin panel.'
      });
    }

    // 3. Register check-in, setting coordinates to center coordinates as fallback
    const timeStr = timeUtils.getTimeStringInTimezone(now, settings.center_timezone);
    const cLat = settings.center_lat;
    const cLon = settings.center_lon;

    await db.createAttendance({
      teacher_id: teacherId,
      date: todayStr,
      check_in_time: timeStr,
      check_in_at: nowUtcIso,
      check_in_lat: cLat,
      check_in_lon: cLon,
      status: 'present',
      is_fake_gps: 0,
      check_in_type: 'qr_code'
    });

    res.json({
      success: true,
      message: 'Checked in successfully using QR Code.'
    });
  } catch (error) {
    console.error('QR check-in error:', error);
    res.status(500).json({ success: false, message: 'Server error during QR check-in.' });
  }
});

// POST /api/teacher/check-out - GPS Geofenced check-out & session logs
router.post('/check-out', async (req, res) => {
  const { lat, lon, accuracy, sessions_count } = req.body;
  const teacherId = req.user.id;

  if (lat === undefined || lon === undefined || sessions_count === undefined) {
    return res.status(400).json({ success: false, message: 'GPS coordinates and completed sessions count are required.' });
  }

  const sessionsNum = parseInt(sessions_count, 10);
  if (isNaN(sessionsNum) || sessionsNum < 0) {
    return res.status(400).json({ success: false, message: 'Completed sessions count must be a non-negative number.' });
  }

  try {
    const activeRecord = await db.getActiveAttendance(teacherId);
    if (!activeRecord) {
      return res.status(400).json({ success: false, message: 'You have not checked in yet.' });
    }

    const settings = await db.getSettings();
    const centerLat = settings.center_lat;
    const centerLon = settings.center_lon;
    const radiusLimit = settings.center_radius;

    // We check checkout distance
    const checkoutDistance = calculateDistance(lat, lon, centerLat, centerLon);

    if (checkoutDistance > radiusLimit) {
      const distKmStr = spoofUtils.formatDistanceKm(checkoutDistance);
      await db.createFakeGpsLog({
        teacher_id: teacherId,
        timestamp: new Date().toISOString(),
        action_type: 'check-out-denied',
        user_lat: lat,
        user_lon: lon,
        center_lat: centerLat,
        center_lon: centerLon,
        reason: `Check-out denied. Distance: ${distKmStr} from center.`
      });

      return res.status(403).json({
        success: false,
        message: `Check-out denied. You are ${distKmStr} away. You must check out while at the school/center.`
      });
    }

    // Anti-cheat checks (velocity & session times) using UTC timestamps
    let isFakeGps = 0;
    let fakeGpsDetails = [];

    const now = new Date();
    const nowUtcIso = now.toISOString();
    const elapsedMs = timeUtils.getElapsedMsSinceCheckIn(activeRecord, now);
    const elapsedMinutes = elapsedMs / (1000 * 60);

    // Rule A: Fast session submit check
    if (sessionsNum > 0 && elapsedMinutes < 5) {
      isFakeGps = 1;
      fakeGpsDetails.push(`Claimed ${sessionsNum} session(s) in only ${elapsedMinutes.toFixed(1)} minutes.`);
    }

    // Rule B: Impossible travel speed check
    const travelDistance = calculateDistance(
      activeRecord.check_in_lat,
      activeRecord.check_in_lon,
      lat,
      lon
    );
    const elapsedSeconds = elapsedMs / 1000;
    if (elapsedSeconds > 10 && travelDistance > 100) {
      const speedMPS = travelDistance / elapsedSeconds;
      const speedKMPH = speedMPS * 3.6;
      if (speedKMPH > 120) {
        isFakeGps = 1;
        fakeGpsDetails.push(`Impossible transit speed: ${speedKMPH.toFixed(1)} km/h.`);
      }
    }

    // Get rates and enforce payout model (monthly teachers do not accrue per-session earnings)
    const teacherProfile = await db.getUserById(teacherId);
    const calculatedEarnings = isFakeGps
      ? 0
      : payroll.calculateSessionEarnings(
          sessionsNum,
          teacherProfile.rate_per_session,
          teacherProfile.payment_type
        );

    if (isFakeGps) {
      const reasonsJoined = fakeGpsDetails.join(' | ');
      await db.createFakeGpsLog({
        teacher_id: teacherId,
        timestamp: nowUtcIso,
        action_type: 'anti-cheat-flag',
        user_lat: lat,
        user_lon: lon,
        center_lat: centerLat,
        center_lon: centerLon,
        reason: reasonsJoined
      });
    }

    // Update attendance record (UTC ISO timestamp + center-timezone display time)
    const checkoutTimeStr = timeUtils.getTimeStringInTimezone(now, settings.center_timezone);
    await db.updateAttendance(activeRecord.id, {
      check_out_time: checkoutTimeStr,
      check_out_at: nowUtcIso,
      check_out_lat: lat,
      check_out_lon: lon,
      sessions_count: sessionsNum,
      earnings: calculatedEarnings,
      status: 'completed',
      is_fake_gps: isFakeGps,
      fake_gps_details: isFakeGps ? fakeGpsDetails.join(' | ') : null,
      flag_approved: false,
      flag_approved_at: null
    });

    res.json({
      success: true,
      message: 'Checked out successfully.',
      sessionsRecorded: sessionsNum,
      earnings: calculatedEarnings,
      flagged: isFakeGps
    });
  } catch (error) {
    console.error('Check-out error:', error);
    res.status(500).json({ success: false, message: 'Server error during check-out.' });
  }
});

// GET /api/teacher/ledger - Get teacher's own financial adjustments and payments history
router.get('/ledger', async (req, res) => {
  const teacherId = req.user.id;
  try {
    const adjustments = await db.getAdjustmentsByTeacher(teacherId);
    res.json({ success: true, adjustments });
  } catch (error) {
    console.error('Fetch teacher ledger error:', error);
    res.status(500).json({ success: false, message: 'Server error retrieving ledger.' });
  }
});

// ----------------------------------------------------
// TIME SLOTS (MANUAL BOOKINGS)
// ----------------------------------------------------

// GET /api/teacher/time-slots - Get teacher's own time slots
router.get('/time-slots', async (req, res) => {
  const teacherId = req.user.id;
  const { date, start_date, end_date } = req.query;
  try {
    const filters = {};
    if (date) filters.date = date;
    if (start_date) filters.start_date = start_date;
    if (end_date) filters.end_date = end_date;
    const slots = await db.getTimeSlotsByTeacher(teacherId, filters);
    res.json({ success: true, slots });
  } catch (error) {
    console.error('Fetch time slots error:', error);
    res.status(500).json({ success: false, message: 'Server error retrieving time slots.' });
  }
});

// POST /api/teacher/time-slots - Add a manual booked time slot (price enforced from admin-set rate)
router.post('/time-slots', async (req, res) => {
  const teacherId = req.user.id;
  const { date, start_time, end_time, notes } = req.body;

  if (!date || !start_time) {
    return res.status(400).json({ success: false, message: 'Date and start time are required.' });
  }

  try {
    const teacherProfile = await db.getUserById(teacherId);
    if (!teacherProfile) {
      return res.status(404).json({ success: false, message: 'Teacher profile not found.' });
    }

    // Enforce server-side rate: ignore any client-supplied price.
    // Monthly-paid teachers do not accrue per-session earnings.
    const enforcedPrice = teacherProfile.payment_type === 'monthly'
      ? 0
      : payroll.roundCurrency(teacherProfile.rate_per_session || 0);

    const result = await db.createTimeSlot({
      teacher_id: teacherId,
      date,
      start_time,
      end_time: end_time || null,
      price: enforcedPrice,
      status: 'booked',
      notes: notes || ''
    });
    res.json({
      success: true,
      message: 'Time slot booked successfully.',
      slotId: result.id,
      price: enforcedPrice
    });
  } catch (error) {
    console.error('Create time slot error:', error);
    res.status(500).json({ success: false, message: 'Server error creating time slot.' });
  }
});

// PUT /api/teacher/time-slots/:id - Edit a time slot (cannot override admin rate)
router.put('/time-slots/:id', async (req, res) => {
  const teacherId = req.user.id;
  const { id } = req.params;
  const { start_time, end_time, status, notes } = req.body;

  if (!start_time) {
    return res.status(400).json({ success: false, message: 'Start time is required.' });
  }

  try {
    // Ensure the slot belongs to this teacher
    const existing = (await db.getTimeSlotsByTeacher(teacherId)).find(s => s.id === id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Time slot not found.' });
    }

    const teacherProfile = await db.getUserById(teacherId);
    const enforcedPrice = teacherProfile && teacherProfile.payment_type === 'monthly'
      ? 0
      : payroll.roundCurrency(teacherProfile ? teacherProfile.rate_per_session : existing.price);

    await db.updateTimeSlot(id, {
      start_time,
      end_time: end_time || null,
      price: existing.payment_status === 'paid' ? existing.price : enforcedPrice,
      status: status || 'booked',
      notes: notes || ''
    });
    res.json({ success: true, message: 'Time slot updated successfully.' });
  } catch (error) {
    console.error('Update time slot error:', error);
    res.status(500).json({ success: false, message: 'Server error updating time slot.' });
  }
});

// DELETE /api/teacher/time-slots/:id - Delete a time slot
router.delete('/time-slots/:id', async (req, res) => {
  const teacherId = req.user.id;
  const { id } = req.params;
  try {
    const existing = (await db.getTimeSlotsByTeacher(teacherId)).find(s => s.id === id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Time slot not found.' });
    }
    await db.deleteTimeSlot(id);
    res.json({ success: true, message: 'Time slot deleted successfully.' });
  } catch (error) {
    console.error('Delete time slot error:', error);
    res.status(500).json({ success: false, message: 'Server error deleting time slot.' });
  }
});

module.exports = router;
