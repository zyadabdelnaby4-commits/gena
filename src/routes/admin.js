const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const payroll = require('../payroll');
const timeUtils = require('../timeUtils');
const { requireRole, JWT_SECRET } = require('../middleware/auth');

// Protect all routes with admin-only middleware
router.use(requireRole('admin'));

const getCenterTodayDateString = async () => {
  const settings = await db.getSettings();
  return {
    todayStr: timeUtils.getDateStringInTimezone(new Date(), settings.center_timezone),
    settings
  };
};

// GET /api/admin/dashboard - stats & charts & live presence
router.get('/dashboard', async (req, res) => {
  try {
    const { todayStr, settings } = await getCenterTodayDateString();
    const statsData = await db.getAdminDashboardStats(todayStr, settings.center_timezone);
    res.json({
      success: true,
      ...statsData
    });
  } catch (error) {
    console.error('Admin dashboard stats error:', error);
    res.status(500).json({ success: false, message: 'Server error retrieving dashboard statistics.' });
  }
});

// GET /api/admin/teachers - list all teachers with stats & adjustment calculations
router.get('/teachers', async (req, res) => {
  try {
    const { todayStr } = await getCenterTodayDateString();
    const processedTeachers = await db.getTeachersListWithStats(todayStr);
    res.json({ success: true, teachers: processedTeachers });
  } catch (error) {
    console.error('List teachers error:', error);
    res.status(500).json({ success: false, message: 'Server error retrieving teachers.' });
  }
});

// POST /api/admin/teachers - Add new teacher
router.post('/teachers', async (req, res) => {
  const { username, password, name, phone, rate_per_session, payment_type } = req.body;

  if (!username || !password || !name || !payment_type) {
    return res.status(400).json({ success: false, message: 'Please fill in all required fields.' });
  }
  if (!['session', 'monthly'].includes(payment_type)) {
    return res.status(400).json({ success: false, message: 'Invalid payout type.' });
  }
  if (payment_type === 'session' && (rate_per_session === undefined || rate_per_session === '' || Number(rate_per_session) < 0)) {
    return res.status(400).json({ success: false, message: 'Valid rate per session is required for Per Session teachers.' });
  }

  try {
    const existing = await db.getUserByUsername(username);
    if (existing) {
      return res.status(400).json({ success: false, message: 'Username is already taken.' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const effectiveRate = payment_type === 'monthly' ? 0 : payroll.roundCurrency(rate_per_session || 0);
    const result = await db.createUser({
      username,
      password: hashedPassword,
      role: 'teacher',
      name,
      phone: phone || '',
      rate_per_session: effectiveRate,
      payment_type
    });

    res.json({ success: true, message: 'Teacher added successfully.', teacherId: result.id });
  } catch (error) {
    console.error('Add teacher error:', error);
    res.status(500).json({ success: false, message: 'Server error adding teacher.' });
  }
});

// PUT /api/admin/teachers/:id - Edit teacher
router.put('/teachers/:id', async (req, res) => {
  const { id } = req.params;
  const { name, phone, rate_per_session, payment_type, password } = req.body;

  if (!name || !payment_type) {
    return res.status(400).json({ success: false, message: 'Please fill in all required fields.' });
  }
  if (!['session', 'monthly'].includes(payment_type)) {
    return res.status(400).json({ success: false, message: 'Invalid payout type.' });
  }
  if (payment_type === 'session' && (rate_per_session === undefined || rate_per_session === '' || Number(rate_per_session) < 0)) {
    return res.status(400).json({ success: false, message: 'Valid rate per session is required for Per Session teachers.' });
  }

  try {
    const teacher = await db.getUserById(id);
    if (!teacher || teacher.role !== 'teacher') {
      return res.status(404).json({ success: false, message: 'Teacher not found.' });
    }

    const effectiveRate = payment_type === 'monthly' ? 0 : payroll.roundCurrency(rate_per_session || 0);
    const updates = {
      name,
      phone: phone || '',
      rate_per_session: effectiveRate,
      payment_type
    };

    if (password && password.trim() !== '') {
      updates.password = await bcrypt.hash(password, 10);
    }

    await db.updateUser(id, updates);
    res.json({ success: true, message: 'Teacher profile updated successfully.' });
  } catch (error) {
    console.error('Update teacher error:', error);
    res.status(500).json({ success: false, message: 'Server error updating teacher.' });
  }
});

// DELETE /api/admin/teachers/:id - Delete teacher
router.delete('/teachers/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const teacher = await db.getUserById(id);
    if (!teacher || teacher.role !== 'teacher') {
      return res.status(404).json({ success: false, message: 'Teacher not found.' });
    }
    await db.deleteUser(id);
    res.json({ success: true, message: 'Teacher deleted successfully.' });
  } catch (error) {
    console.error('Delete teacher error:', error);
    res.status(500).json({ success: false, message: 'Server error deleting teacher.' });
  }
});

// ----------------------------------------------------
// FINANCIAL ADJUSTMENTS: CRUD
// ----------------------------------------------------

// GET /api/admin/teachers/:id/adjustments - Get advances & bonuses ledger
router.get('/teachers/:id/adjustments', async (req, res) => {
  const { id } = req.params;
  try {
    const adjustments = await db.getAdjustmentsByTeacher(id);
    res.json({ success: true, adjustments });
  } catch (error) {
    console.error('Fetch adjustments error:', error);
    res.status(500).json({ success: false, message: 'Error retrieving adjustments.' });
  }
});

// POST /api/admin/teachers/:id/adjustments - Log advance or bonus
router.post('/teachers/:id/adjustments', async (req, res) => {
  const { id } = req.params;
  const { type, amount, description } = req.body;

  if (!type || amount === undefined) {
    return res.status(400).json({ success: false, message: 'Adjustment type and amount are required.' });
  }

  const amt = Number(amount);
  if (isNaN(amt) || amt <= 0) {
    return res.status(400).json({ success: false, message: 'Amount must be a positive number.' });
  }

  // Real value is positive for bonus, negative for advance
  const adjustmentValue = type === 'bonus' ? amt : -amt;

  try {
    const { todayStr } = await getCenterTodayDateString();
    await db.createAdjustment({
      teacher_id: id,
      date: todayStr,
      amount: adjustmentValue,
      type,
      description: description || '',
      payment_status: 'unpaid'
    });

    res.json({ success: true, message: `Successfully added ${type} of ${payroll.formatCurrency(amt)}.` });
  } catch (error) {
    console.error('Add adjustment error:', error);
    res.status(500).json({ success: false, message: 'Error logging financial adjustment.' });
  }
});

// GET /api/admin/settings - geofence location
router.get('/settings', async (req, res) => {
  try {
    const settings = await db.getSettings();
    res.json({
      success: true,
      settings
    });
  } catch (error) {
    console.error('Get settings error:', error);
    res.status(500).json({ success: false, message: 'Server error retrieving settings.' });
  }
});

// POST /api/admin/settings - update geofence location and center timezone
router.post('/settings', async (req, res) => {
  const { center_lat, center_lon, center_radius, center_timezone } = req.body;
  if (center_lat === undefined || center_lon === undefined || center_radius === undefined) {
    return res.status(400).json({ success: false, message: 'All coordinates and radius are required.' });
  }
  if (center_timezone !== undefined && !timeUtils.isValidTimezone(center_timezone)) {
    return res.status(400).json({ success: false, message: 'Invalid IANA timezone identifier.' });
  }

  try {
    const ops = [
      db.updateSetting('center_lat', String(center_lat)),
      db.updateSetting('center_lon', String(center_lon)),
      db.updateSetting('center_radius', String(center_radius))
    ];
    if (center_timezone) {
      ops.push(db.updateSetting('center_timezone', String(center_timezone)));
    }
    await Promise.all(ops);

    res.json({ success: true, message: 'Center location, radius, and timezone updated successfully.' });
  } catch (error) {
    console.error('Update settings error:', error);
    res.status(500).json({ success: false, message: 'Server error updating settings.' });
  }
});

// GET /api/admin/attendance - list attendance logs with advanced filtering options
router.get('/attendance', async (req, res) => {
  const { teacher_id, start_date, end_date, payment_status } = req.query;
  try {
    const filters = {};
    if (teacher_id) filters.teacher_id = teacher_id;
    if (payment_status) filters.payment_status = payment_status;
    if (start_date) filters.start_date = start_date;
    if (end_date) filters.end_date = end_date;

    const logs = await db.getAttendanceLogs(filters);
    res.json({ success: true, logs });
  } catch (error) {
    console.error('Get attendance error:', error);
    res.status(500).json({ success: false, message: 'Server error retrieving attendance logs.' });
  }
});

// POST /api/admin/attendance/:id/approve - approve a flagged attendance record
router.post('/attendance/:id/approve', async (req, res) => {
  const { id } = req.params;
  try {
    const record = await db.getAttendanceById(id);
    if (!record) {
      return res.status(404).json({ success: false, message: 'Attendance record not found.' });
    }

    const teacher = await db.getUserById(record.teacher_id);
    const paymentType = teacher ? teacher.payment_type : 'session';
    const rate = teacher ? Number(teacher.rate_per_session) || 0 : 0;
    const computedEarnings = payroll.calculateSessionEarnings(record.sessions_count || 0, rate, paymentType);

    await db.approveAttendanceFlag(id);
    await db.updateAttendance(id, { earnings: computedEarnings });

    res.json({ success: true, message: 'Flagged session approved successfully.' });
  } catch (error) {
    console.error('Approve attendance flag error:', error);
    res.status(500).json({ success: false, message: 'Server error approving flagged session.' });
  }
});

// POST /api/admin/attendance/:id/pay - pay a single attendance record
router.post('/attendance/:id/pay', async (req, res) => {
  const { id } = req.params;
  const payDate = new Date().toISOString();
  try {
    const record = await db.getAttendanceById(id);
    if (!record) {
      return res.status(404).json({ success: false, message: 'Attendance record not found.' });
    }

    if (payroll.isUnapprovedFlagged(record)) {
      return res.status(400).json({ success: false, message: 'Cannot pay a flagged session until an admin approves it.' });
    }

    const teacher = await db.getUserById(record.teacher_id);
    if (teacher && teacher.payment_type === 'monthly') {
      return res.status(400).json({ success: false, message: 'Monthly-paid teachers do not use per-session payouts.' });
    }

    await db.payAttendance(id, payDate);

    // Also update last_received_payment date in user table for this teacher
    await db.updateUser(record.teacher_id, {
      last_received_payment: payDate.slice(0, 10)
    });

    res.json({ success: true, message: 'Payment recorded successfully.' });
  } catch (error) {
    console.error('Pay attendance error:', error);
    res.status(500).json({ success: false, message: 'Server error marking payment.' });
  }
});

// POST /api/admin/teachers/:id/pay-all - settle all outstanding payments for a teacher
router.post('/teachers/:id/pay-all', async (req, res) => {
  const { id } = req.params;
  const payDate = new Date().toISOString();
  try {
    const teacher = await db.getUserById(id);
    if (!teacher || teacher.role !== 'teacher') {
      return res.status(404).json({ success: false, message: 'Teacher not found.' });
    }

    if (teacher.payment_type === 'monthly') {
      return res.status(400).json({
        success: false,
        message: 'Monthly-paid teachers do not accrue per-session earnings or use per-session settlement.'
      });
    }

    // Retrieve unpaid logs and adjustments to sum totals for response
    const logs = await db.getAttendanceLogs({ teacher_id: id, payment_status: 'unpaid' });
    const adjustments = await db.getAdjustmentsByTeacher(id);
    const unpaidAdjustments = adjustments.filter(a => a.payment_status === 'unpaid');
    const allSlots = await db.getAllTimeSlots({ teacher_id: id, payment_status: 'unpaid', status: 'booked' });

    // Dates that have unpaid manual time slots
    const slotDates = new Set(allSlots.map(s => s.date));

    // Only count eligible (non-flagged or admin-approved) attendance earnings for dates without manual slots
    const attendanceTotal = payroll.sumCurrency(
      logs.map(log => {
        if (slotDates.has(log.date) || payroll.isUnapprovedFlagged(log)) return 0;
        return payroll.getEffectiveAttendanceEarnings(log, teacher.rate_per_session, teacher.payment_type);
      })
    );

    const adjustmentsTotal = payroll.sumCurrency(unpaidAdjustments.map(adj => adj.amount || 0));
    const slotsTotal = payroll.sumCurrency(
      allSlots.map(s => payroll.getEffectiveSlotPrice(s, teacher.rate_per_session, teacher.payment_type))
    );
    const finalAmount = payroll.roundCurrency(attendanceTotal + adjustmentsTotal + slotsTotal);

    // Settle eligible attendance, adjustments & time slots
    const attRes = await db.payAllTeacherAttendance(id, payDate);
    const adjRes = await db.payAllTeacherAdjustments(id, payDate);
    const slotRes = await db.payAllTeacherTimeSlots(id, payDate);
    const totalChanges = attRes.changes + adjRes.changes + slotRes.changes;

    if (totalChanges > 0) {
      await db.updateUser(id, {
        last_received_payment: payDate.slice(0, 10)
      });
    }

    res.json({ 
      success: true, 
      message: `Cleared payouts for ${attRes.changes} attendance, ${adjRes.changes} adjustments, and ${slotRes.changes} session(s). Total: ${payroll.formatCurrency(finalAmount)}`,
      recordsCleared: totalChanges,
      amountPaid: finalAmount
    });
  } catch (error) {
    console.error('Pay all teacher error:', error);
    res.status(500).json({ success: false, message: 'Server error settling payments.' });
  }
});

// GET /api/admin/qr-token - Generate dynamic daily QR token
router.get('/qr-token', async (req, res) => {
  try {
    const { todayStr, settings } = await getCenterTodayDateString();
    
    // Hash based on coordinates, date, and secret
    const token = crypto.createHash('md5')
      .update(`${settings.center_lat}_${settings.center_lon}_${todayStr}_${JWT_SECRET}`)
      .digest('hex');

    res.json({
      success: true,
      token,
      date: todayStr
    });
  } catch (error) {
    console.error('Error generating QR token:', error);
    res.status(500).json({ success: false, message: 'Server error generating QR token.' });
  }
});

// GET /api/admin/fake-gps-logs - fetch spoof logs
router.get('/fake-gps-logs', async (req, res) => {
  try {
    const logs = await db.getFakeGpsLogs();
    res.json({ success: true, logs });
  } catch (error) {
    console.error('Get fake GPS logs error:', error);
    res.status(500).json({ success: false, message: 'Server error fetching verification logs.' });
  }
});

// ----------------------------------------------------
// TIME SLOTS ADMIN MANAGEMENT
// ----------------------------------------------------

// GET /api/admin/time-slots - List all time slots with optional filters
router.get('/time-slots', async (req, res) => {
  const { teacher_id, date, start_date, end_date, status, payment_status } = req.query;
  try {
    const filters = {};
    if (teacher_id) filters.teacher_id = teacher_id;
    if (date) filters.date = date;
    if (start_date) filters.start_date = start_date;
    if (end_date) filters.end_date = end_date;
    if (status) filters.status = status;
    if (payment_status) filters.payment_status = payment_status;
    const slots = await db.getAllTimeSlots(filters);
    res.json({ success: true, slots });
  } catch (error) {
    console.error('Admin get time slots error:', error);
    res.status(500).json({ success: false, message: 'Server error retrieving time slots.' });
  }
});

// POST /api/admin/time-slots - Admin manually adds a booked slot for any teacher
router.post('/time-slots', async (req, res) => {
  const { teacher_id, date, start_time, end_time, price, notes } = req.body;

  if (!teacher_id || !date || !start_time || price === undefined) {
    return res.status(400).json({ success: false, message: 'teacher_id, date, start_time, and price are required.' });
  }

  const priceNum = Number(price);
  if (isNaN(priceNum) || priceNum < 0) {
    return res.status(400).json({ success: false, message: 'Price must be a non-negative number.' });
  }

  try {
    const teacher = await db.getUserById(teacher_id);
    if (!teacher || teacher.role !== 'teacher') {
      return res.status(404).json({ success: false, message: 'Teacher not found.' });
    }
    const effectivePrice = teacher.payment_type === 'monthly' ? 0 : payroll.roundCurrency(priceNum);
    const result = await db.createTimeSlot({
      teacher_id,
      date,
      start_time,
      end_time: end_time || null,
      price: effectivePrice,
      status: 'booked',
      notes: notes || ''
    });
    res.json({ success: true, message: 'Time slot booked successfully.', slotId: result.id });
  } catch (error) {
    console.error('Admin create time slot error:', error);
    res.status(500).json({ success: false, message: 'Server error creating time slot.' });
  }
});

// PUT /api/admin/time-slots/:id - Admin edits any time slot
router.put('/time-slots/:id', async (req, res) => {
  const { id } = req.params;
  const { start_time, end_time, price, status, notes } = req.body;

  if (!start_time || price === undefined) {
    return res.status(400).json({ success: false, message: 'start_time and price are required.' });
  }

  const priceNum = Number(price);
  if (isNaN(priceNum) || priceNum < 0) {
    return res.status(400).json({ success: false, message: 'Price must be a non-negative number.' });
  }

  try {
    await db.updateTimeSlot(id, {
      start_time,
      end_time: end_time || null,
      price: priceNum,
      status: status || 'booked',
      notes: notes || ''
    });
    res.json({ success: true, message: 'Time slot updated successfully.' });
  } catch (error) {
    console.error('Admin update time slot error:', error);
    res.status(500).json({ success: false, message: 'Server error updating time slot.' });
  }
});

// DELETE /api/admin/time-slots/:id - Admin deletes a time slot
router.delete('/time-slots/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await db.deleteTimeSlot(id);
    res.json({ success: true, message: 'Time slot deleted successfully.' });
  } catch (error) {
    console.error('Admin delete time slot error:', error);
    res.status(500).json({ success: false, message: 'Server error deleting time slot.' });
  }
});

// POST /api/admin/time-slots/:id/pay - Pay a single time slot
router.post('/time-slots/:id/pay', async (req, res) => {
  const { id } = req.params;
  const payDate = new Date().toISOString();
  try {
    const all = await db.getAllTimeSlots();
    const slot = all.find(s => s.id === id);
    if (!slot) {
      return res.status(404).json({ success: false, message: 'Time slot not found.' });
    }
    if (slot.payment_type === 'monthly') {
      return res.status(400).json({ success: false, message: 'Monthly-paid teachers do not use per-session payouts.' });
    }
    await db.payTimeSlot(id, payDate);
    res.json({ success: true, message: 'Time slot payment recorded.' });
  } catch (error) {
    console.error('Pay time slot error:', error);
    res.status(500).json({ success: false, message: 'Server error marking payment.' });
  }
});

// POST /api/admin/teachers/:id/pay-all-slots - Settle all unpaid booked slots for a teacher
router.post('/teachers/:id/pay-all-slots', async (req, res) => {
  const { id } = req.params;
  const payDate = new Date().toISOString();
  try {
    const teacher = await db.getUserById(id);
    if (!teacher || teacher.role !== 'teacher') {
      return res.status(404).json({ success: false, message: 'Teacher not found.' });
    }
    if (teacher.payment_type === 'monthly') {
      return res.status(400).json({ success: false, message: 'Monthly-paid teachers do not use per-session payouts.' });
    }
    const result = await db.payAllTeacherTimeSlots(id, payDate);
    res.json({
      success: true,
      message: `Cleared payment for ${result.changes} time slot(s).`,
      recordsCleared: result.changes
    });
  } catch (error) {
    console.error('Pay all time slots error:', error);
    res.status(500).json({ success: false, message: 'Server error settling time slot payments.' });
  }
});

// GET /api/admin/reports/csv - Export CSV report
router.get('/reports/csv', async (req, res) => {
  try {
    const [logs, settings] = await Promise.all([db.getAttendanceLogs(), db.getSettings()]);
    const tz = settings.center_timezone || config.DEFAULT_TIMEZONE;

    // Build CSV content
    let csv = `Date,Teacher Name,Phone,Check In,Check Out,Sessions,Earnings (${config.CURRENCY_SYMBOL}),Spoof Flagged,Payment Status,Payment Date\n`;
    
    logs.forEach(log => {
      const name = `"${log.teacher_name.replace(/"/g, '""')}"`;
      const date = log.date;
      const phone = log.teacher_phone || '';
      const checkIn = log.check_in_at ? timeUtils.getTimeStringInTimezone(log.check_in_at, tz).slice(0, 5) : (log.check_in_time || '').slice(0, 5);
      const checkOut = log.check_out_at ? timeUtils.getTimeStringInTimezone(log.check_out_at, tz).slice(0, 5) : (log.check_out_time || '').slice(0, 5);
      const sessions = log.sessions_count || 0;
      const earnings = log.earnings || 0;
      const spoof = log.is_fake_gps ? (log.flag_approved ? 'APPROVED' : 'YES') : 'NO';
      const payStatus = log.payment_status;
      const payDate = log.payment_date ? timeUtils.formatDateTimeInTimezone(log.payment_date, tz) : '';

      csv += `${date},${name},${phone},${checkIn},${checkOut},${sessions},${earnings},${spoof},${payStatus},${payDate}\n`;
    });

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename=teacher_earnings_report.csv');
    res.status(200).send(csv);
  } catch (error) {
    console.error('CSV export error:', error);
    res.status(500).json({ success: false, message: 'Server error generating CSV report.' });
  }
});

module.exports = router;
