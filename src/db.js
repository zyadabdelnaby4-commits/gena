const admin = require('firebase-admin');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const config = require('./config');
const payroll = require('./payroll');
const timeUtils = require('./timeUtils');
const spoofUtils = require('./spoofUtils');

let serviceAccount;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  try {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  } catch (e) {
    console.error("Failed to parse FIREBASE_SERVICE_ACCOUNT JSON environment variable:", e);
  }
}

if (serviceAccount) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
  console.log("Firebase initialized from FIREBASE_SERVICE_ACCOUNT environment variable.");
} else {
  const localKeyPath = path.resolve(__dirname, '../serviceAccountKey.json');
  if (fs.existsSync(localKeyPath)) {
    admin.initializeApp({
      credential: admin.credential.cert(require(localKeyPath))
    });
    console.log("Firebase initialized from local serviceAccountKey.json.");
  } else {
    // Support firebase local emulator or default credentials if available
    if (process.env.FIREBASE_DATABASE_EMULATOR_HOST) {
      admin.initializeApp({ projectId: "demo-project" });
      console.log("Firebase initialized with emulator mode.");
    } else {
      console.warn("WARNING: No Firebase credentials found. App will fail on DB queries.");
    }
  }
}

const db = admin.apps.length > 0 ? admin.firestore() : null;

// Helper to map document to regular JS object with id field
const mapDoc = (doc) => {
  if (!doc.exists) return null;
  return { id: doc.id, ...doc.data() };
};

// ----------------------------------------------------
// SETTINGS
// ----------------------------------------------------
const getSetting = async (key) => {
  if (!db) return null;
  const doc = await db.collection('settings').doc(key).get();
  return doc.exists ? { key, value: doc.data().value } : null;
};

const updateSetting = async (key, value) => {
  if (!db) return;
  await db.collection('settings').doc(key).set({ value: String(value) });
};

const getSettings = async () => {
  if (!db) {
    return {
      center_lat: 30.0444,
      center_lon: 31.2357,
      center_radius: 100,
      center_timezone: config.DEFAULT_TIMEZONE
    };
  }
  const [latDoc, lonDoc, radDoc, tzDoc] = await Promise.all([
    db.collection('settings').doc('center_lat').get(),
    db.collection('settings').doc('center_lon').get(),
    db.collection('settings').doc('center_radius').get(),
    db.collection('settings').doc('center_timezone').get()
  ]);
  return {
    center_lat: latDoc.exists ? Number(latDoc.data().value) : 30.0444,
    center_lon: lonDoc.exists ? Number(lonDoc.data().value) : 31.2357,
    center_radius: radDoc.exists ? Number(radDoc.data().value) : 100,
    center_timezone: tzDoc.exists ? String(tzDoc.data().value) : config.DEFAULT_TIMEZONE
  };
};

// ----------------------------------------------------
// USERS (ADMIN & TEACHERS)
// ----------------------------------------------------
const getUserById = async (id) => {
  if (!db) return null;
  const doc = await db.collection('users').doc(id).get();
  return mapDoc(doc);
};

const getUserByUsername = async (username) => {
  if (!db) return null;
  const snapshot = await db.collection('users').where('username', '==', username).limit(1).get();
  if (snapshot.empty) return null;
  return mapDoc(snapshot.docs[0]);
};

const createUser = async (data) => {
  if (!db) return { id: null };
  const ref = await db.collection('users').add({
    username: data.username,
    password: data.password,
    role: data.role,
    name: data.name,
    phone: data.phone || '',
    rate_per_session: Number(data.rate_per_session) || 0,
    payment_type: data.payment_type || 'session',
    last_received_payment: data.last_received_payment || null
  });
  return { id: ref.id };
};

const updateUser = async (id, data) => {
  if (!db) return;
  const updates = {};
  if (data.name !== undefined) updates.name = data.name;
  if (data.phone !== undefined) updates.phone = data.phone;
  if (data.rate_per_session !== undefined) updates.rate_per_session = Number(data.rate_per_session);
  if (data.payment_type !== undefined) updates.payment_type = data.payment_type;
  if (data.password !== undefined) updates.password = data.password;
  if (data.last_received_payment !== undefined) updates.last_received_payment = data.last_received_payment;
  
  await db.collection('users').doc(id).update(updates);
};

const deleteUser = async (id) => {
  if (!db) return;
  await db.collection('users').doc(id).delete();
  
  // Cascade delete attendance, adjustments, time_slots, fake_gps_logs
  const batch = db.batch();
  
  const attSnapshot = await db.collection('attendance').where('teacher_id', '==', id).get();
  attSnapshot.docs.forEach(doc => batch.delete(doc.ref));
  
  const adjSnapshot = await db.collection('adjustments').where('teacher_id', '==', id).get();
  adjSnapshot.docs.forEach(doc => batch.delete(doc.ref));

  const slotsSnapshot = await db.collection('time_slots').where('teacher_id', '==', id).get();
  slotsSnapshot.docs.forEach(doc => batch.delete(doc.ref));
  
  const gpsSnapshot = await db.collection('fake_gps_logs').where('teacher_id', '==', id).get();
  gpsSnapshot.docs.forEach(doc => batch.delete(doc.ref));
  
  await batch.commit();
};

const getAllTeachers = async () => {
  if (!db) return [];
  const snapshot = await db.collection('users')
    .where('role', '==', 'teacher')
    .get();
  const teachers = [];
  snapshot.forEach(doc => teachers.push(mapDoc(doc)));
  teachers.sort((a, b) => a.name.localeCompare(b.name));
  return teachers;
};

// ----------------------------------------------------
// TIME SLOTS / MANUAL BOOKINGS
// ----------------------------------------------------
const createTimeSlot = async (data) => {
  if (!db) return { id: null };
  const ref = await db.collection('time_slots').add({
    teacher_id: data.teacher_id,
    date: data.date,
    start_time: data.start_time,
    end_time: data.end_time || null,
    price: Number(data.price) || 0,
    status: data.status || 'booked', // 'booked' | 'available'
    notes: data.notes || '',
    payment_status: data.payment_status || 'unpaid',
    payment_date: data.payment_date || null,
    created_at: new Date().toISOString()
  });
  return { id: ref.id };
};

const updateTimeSlot = async (id, data) => {
  if (!db) return;
  const updates = {};
  if (data.start_time !== undefined) updates.start_time = data.start_time;
  if (data.end_time !== undefined) updates.end_time = data.end_time;
  if (data.price !== undefined) updates.price = Number(data.price);
  if (data.status !== undefined) updates.status = data.status;
  if (data.notes !== undefined) updates.notes = data.notes;
  if (data.payment_status !== undefined) updates.payment_status = data.payment_status;
  if (data.payment_date !== undefined) updates.payment_date = data.payment_date;
  await db.collection('time_slots').doc(id).update(updates);
};

const deleteTimeSlot = async (id) => {
  if (!db) return;
  await db.collection('time_slots').doc(id).delete();
};

const getTimeSlotsByTeacher = async (teacherId, filters = {}) => {
  if (!db) return [];
  let query = db.collection('time_slots').where('teacher_id', '==', teacherId);
  if (filters.date) query = query.where('date', '==', filters.date);
  const snapshot = await query.get();
  let slots = [];
  snapshot.forEach(doc => slots.push(mapDoc(doc)));
  if (filters.start_date) {
    slots = slots.filter(s => s.date >= filters.start_date);
  }
  if (filters.end_date) {
    slots = slots.filter(s => s.date <= filters.end_date);
  }
  slots.sort((a, b) => {
    if (a.date !== b.date) return b.date.localeCompare(a.date);
    return (a.start_time || '').localeCompare(b.start_time || '');
  });
  return slots;
};

const getAllTimeSlots = async (filters = {}) => {
  if (!db) return [];
  let query = db.collection('time_slots');
  if (filters.teacher_id) query = query.where('teacher_id', '==', filters.teacher_id);
  if (filters.status) query = query.where('status', '==', filters.status);
  if (filters.payment_status) query = query.where('payment_status', '==', filters.payment_status);
  if (filters.date) query = query.where('date', '==', filters.date);

  const [snapshot, usersSnapshot] = await Promise.all([
    query.get(),
    db.collection('users').get()
  ]);

  let slots = [];
  snapshot.forEach(doc => slots.push(mapDoc(doc)));

  if (filters.start_date) slots = slots.filter(s => s.date >= filters.start_date);
  if (filters.end_date) slots = slots.filter(s => s.date <= filters.end_date);

  const usersMap = {};
  usersSnapshot.forEach(doc => { usersMap[doc.id] = doc.data(); });

  slots = slots.map(slot => {
    const teacher = usersMap[slot.teacher_id] || {};
    const paymentType = teacher.payment_type || 'session';
    const effectivePrice = payroll.getEffectiveSlotPrice(slot, teacher.rate_per_session, paymentType);
    return {
      ...slot,
      price: effectivePrice,
      teacher_name: teacher.name || 'Unknown',
      teacher_phone: teacher.phone || '',
      payment_type: paymentType,
      rate_per_session: Number(teacher.rate_per_session) || 0
    };
  });

  slots.sort((a, b) => {
    if (a.date !== b.date) return b.date.localeCompare(a.date);
    return (a.start_time || '').localeCompare(b.start_time || '');
  });
  return slots;
};

const payTimeSlot = async (id, payDate) => {
  if (!db) return;
  await db.collection('time_slots').doc(id).update({
    payment_status: 'paid',
    payment_date: payDate
  });
};

const payAllTeacherTimeSlots = async (teacherId, payDate) => {
  if (!db) return { changes: 0 };
  const snapshot = await db.collection('time_slots')
    .where('teacher_id', '==', teacherId)
    .where('payment_status', '==', 'unpaid')
    .where('status', '==', 'booked')
    .get();
  if (snapshot.empty) return { changes: 0 };
  const batch = db.batch();
  snapshot.docs.forEach(doc => {
    batch.update(doc.ref, { payment_status: 'paid', payment_date: payDate });
  });
  await batch.commit();
  return { changes: snapshot.size };
};

// ----------------------------------------------------
// ATTENDANCE
// ----------------------------------------------------
const createAttendance = async (data) => {
  if (!db) return { id: null };
  const ref = await db.collection('attendance').add({
    teacher_id: data.teacher_id,
    date: data.date,
    check_in_time: data.check_in_time,
    check_out_time: data.check_out_time || null,
    check_in_at: data.check_in_at || new Date().toISOString(),
    check_out_at: data.check_out_at || null,
    check_in_lat: Number(data.check_in_lat),
    check_in_lon: Number(data.check_in_lon),
    check_out_lat: data.check_out_lat !== undefined && data.check_out_lat !== null ? Number(data.check_out_lat) : null,
    check_out_lon: data.check_out_lon !== undefined && data.check_out_lon !== null ? Number(data.check_out_lon) : null,
    sessions_count: Number(data.sessions_count) || 0,
    earnings: payroll.roundCurrency(data.earnings || 0),
    status: data.status || 'present',
    is_fake_gps: Number(data.is_fake_gps) || 0,
    fake_gps_details: data.fake_gps_details || null,
    flag_approved: data.flag_approved !== undefined ? Boolean(data.flag_approved) : false,
    flag_approved_at: data.flag_approved_at || null,
    payment_status: data.payment_status || 'unpaid',
    payment_date: data.payment_date || null,
    check_in_type: data.check_in_type || 'gps'
  });
  return { id: ref.id };
};

const updateAttendance = async (id, data) => {
  if (!db) return;
  const updates = {};
  if (data.check_out_time !== undefined) updates.check_out_time = data.check_out_time;
  if (data.check_out_at !== undefined) updates.check_out_at = data.check_out_at;
  if (data.check_out_lat !== undefined) updates.check_out_lat = data.check_out_lat !== null ? Number(data.check_out_lat) : null;
  if (data.check_out_lon !== undefined) updates.check_out_lon = data.check_out_lon !== null ? Number(data.check_out_lon) : null;
  if (data.sessions_count !== undefined) updates.sessions_count = Number(data.sessions_count);
  if (data.earnings !== undefined) updates.earnings = payroll.roundCurrency(data.earnings);
  if (data.status !== undefined) updates.status = data.status;
  if (data.is_fake_gps !== undefined) updates.is_fake_gps = Number(data.is_fake_gps);
  if (data.fake_gps_details !== undefined) updates.fake_gps_details = data.fake_gps_details;
  if (data.flag_approved !== undefined) updates.flag_approved = Boolean(data.flag_approved);
  if (data.flag_approved_at !== undefined) updates.flag_approved_at = data.flag_approved_at;
  if (data.payment_status !== undefined) updates.payment_status = data.payment_status;
  if (data.payment_date !== undefined) updates.payment_date = data.payment_date;
  
  await db.collection('attendance').doc(id).update(updates);
};

const approveAttendanceFlag = async (id) => {
  if (!db) return;
  await db.collection('attendance').doc(id).update({
    flag_approved: true,
    flag_approved_at: new Date().toISOString()
  });
};

const getActiveAttendance = async (teacherId) => {
  if (!db) return null;
  const snapshot = await db.collection('attendance')
    .where('teacher_id', '==', teacherId)
    .where('status', '==', 'present')
    .limit(1)
    .get();
  if (snapshot.empty) return null;
  return mapDoc(snapshot.docs[0]);
};

const getAttendanceById = async (id) => {
  if (!db) return null;
  const doc = await db.collection('attendance').doc(id).get();
  return mapDoc(doc);
};

const getAttendanceLogs = async (filters = {}) => {
  if (!db) return [];
  let query = db.collection('attendance');
  
  if (filters.teacher_id) {
    query = query.where('teacher_id', '==', filters.teacher_id);
  }
  if (filters.payment_status) {
    query = query.where('payment_status', '==', filters.payment_status);
  }
  if (filters.date) {
    query = query.where('date', '==', filters.date);
  }
  
  const snapshot = await query.get();
  let logs = [];
  snapshot.forEach(doc => logs.push(mapDoc(doc)));
  
  // Date filtering in-memory for start/end dates
  if (filters.start_date) {
    logs = logs.filter(l => l.date >= filters.start_date);
  }
  if (filters.end_date) {
    logs = logs.filter(l => l.date <= filters.end_date);
  }
  
  // Fetch users to join teacher details
  const usersSnapshot = await db.collection('users').get();
  const usersMap = {};
  usersSnapshot.forEach(doc => {
    usersMap[doc.id] = doc.data();
  });
  
  logs = logs.map(log => {
    const teacher = usersMap[log.teacher_id] || {};
    const paymentType = teacher.payment_type || 'session';
    const ratePerSession = Number(teacher.rate_per_session) || 0;
    const effectiveEarnings = payroll.getEffectiveAttendanceEarnings(log, ratePerSession, paymentType);
    return {
      ...log,
      teacher_name: teacher.name || 'Unknown',
      teacher_phone: teacher.phone || '',
      rate_per_session: ratePerSession,
      payment_type: paymentType,
      flag_approved: Boolean(log.flag_approved),
      earnings: effectiveEarnings
    };
  });
  
  // Sort by date DESC, check_in_time DESC
  logs.sort((a, b) => {
    if (a.date !== b.date) {
      return b.date.localeCompare(a.date);
    }
    return (b.check_in_time || '').localeCompare(a.check_in_time || '');
  });
  
  return logs;
};

const payAttendance = async (id, payDate) => {
  if (!db) return;
  await db.collection('attendance').doc(id).update({
    payment_status: 'paid',
    payment_date: payDate
  });
};

const payAllTeacherAttendance = async (teacherId, payDate) => {
  if (!db) return { changes: 0 };
  const snapshot = await db.collection('attendance')
    .where('teacher_id', '==', teacherId)
    .where('payment_status', '==', 'unpaid')
    .get();
  
  if (snapshot.empty) return { changes: 0 };
  
  const batch = db.batch();
  let count = 0;
  snapshot.docs.forEach(doc => {
    const data = doc.data();
    // Never settle unapproved flagged records
    if (payroll.isUnapprovedFlagged(data)) return;
    batch.update(doc.ref, {
      payment_status: 'paid',
      payment_date: payDate
    });
    count += 1;
  });
  if (count > 0) {
    await batch.commit();
  }
  return { changes: count };
};

// ----------------------------------------------------
// ADJUSTMENTS (BONUSES & ADVANCES)
// ----------------------------------------------------
const createAdjustment = async (data) => {
  if (!db) return { id: null };
  const ref = await db.collection('adjustments').add({
    teacher_id: data.teacher_id,
    date: data.date,
    amount: Number(data.amount),
    type: data.type,
    description: data.description || '',
    payment_status: data.payment_status || 'unpaid',
    payment_date: data.payment_date || null
  });
  return { id: ref.id };
};

const getAdjustmentsByTeacher = async (teacherId) => {
  if (!db) return [];
  const snapshot = await db.collection('adjustments')
    .where('teacher_id', '==', teacherId)
    .get();
  const adjustments = [];
  snapshot.forEach(doc => adjustments.push(mapDoc(doc)));
  // Sort by date DESC, id DESC
  adjustments.sort((a, b) => {
    if (a.date !== b.date) {
      return b.date.localeCompare(a.date);
    }
    return b.id.localeCompare(a.id);
  });
  return adjustments;
};

const payAllTeacherAdjustments = async (teacherId, payDate) => {
  if (!db) return { changes: 0 };
  const snapshot = await db.collection('adjustments')
    .where('teacher_id', '==', teacherId)
    .where('payment_status', '==', 'unpaid')
    .get();
  
  if (snapshot.empty) return { changes: 0 };
  
  const batch = db.batch();
  snapshot.docs.forEach(doc => {
    batch.update(doc.ref, {
      payment_status: 'paid',
      payment_date: payDate
    });
  });
  await batch.commit();
  return { changes: snapshot.size };
};

// ----------------------------------------------------
// FAKE GPS LOGS
// ----------------------------------------------------
const createFakeGpsLog = async (data) => {
  if (!db) return { id: null };
  const nowIso = data.timestamp || new Date().toISOString();
  const normalizedReason = spoofUtils.formatSpoofReasonKm(data.reason || '');
  const candidate = {
    teacher_id: data.teacher_id,
    timestamp: nowIso,
    action_type: data.action_type,
    user_lat: data.user_lat !== null && data.user_lat !== undefined ? Number(data.user_lat) : null,
    user_lon: data.user_lon !== null && data.user_lon !== undefined ? Number(data.user_lon) : null,
    center_lat: data.center_lat !== null && data.center_lat !== undefined ? Number(data.center_lat) : null,
    center_lon: data.center_lon !== null && data.center_lon !== undefined ? Number(data.center_lon) : null,
    reason: normalizedReason
  };

  // Dedupe repeated identical attempts within 15 seconds on write
  const windowMs = 15 * 1000;
  const candidateKey = spoofUtils.getSpoofGroupKey(candidate);
  const candidateMs = new Date(nowIso).getTime();
  const existingSnap = await db.collection('fake_gps_logs')
    .where('teacher_id', '==', data.teacher_id)
    .get();

  let matchedDoc = null;
  existingSnap.forEach(doc => {
    const d = doc.data();
    if (spoofUtils.getSpoofGroupKey(d) !== candidateKey) return;
    const prevMs = new Date(d.last_timestamp || d.timestamp || 0).getTime();
    if (Math.abs(candidateMs - prevMs) <= windowMs) {
      matchedDoc = doc;
    }
  });

  if (matchedDoc) {
    const prevCount = Number(matchedDoc.data().attempt_count) || 1;
    await matchedDoc.ref.update({
      last_timestamp: nowIso,
      timestamp: nowIso,
      attempt_count: prevCount + 1
    });
    return { id: matchedDoc.id, deduped: true };
  }

  const ref = await db.collection('fake_gps_logs').add({
    ...candidate,
    attempt_count: 1,
    first_timestamp: nowIso,
    last_timestamp: nowIso
  });
  return { id: ref.id };
};

const getFakeGpsLogs = async () => {
  if (!db) return [];
  const [snapshot, usersSnapshot] = await Promise.all([
    db.collection('fake_gps_logs').get(),
    db.collection('users').get()
  ]);

  let logs = [];
  snapshot.forEach(doc => logs.push(mapDoc(doc)));
  
  const usersMap = {};
  usersSnapshot.forEach(doc => {
    usersMap[doc.id] = doc.data();
  });
  
  logs = logs.map(log => ({
    ...log,
    teacher_name: usersMap[log.teacher_id]?.name || 'Unknown',
    teacher_phone: usersMap[log.teacher_id]?.phone || ''
  }));
  
  return spoofUtils.groupDuplicateSpoofLogs(logs, 15);
};

// ----------------------------------------------------
// HIGH-LEVEL AGGREGATED STATS HELPERS
// ----------------------------------------------------
const getTeacherStats = async (teacherId, todayStr) => {
  if (!db) return {
    todayEarnings: 0, todaySessions: 0,
    monthlyEarnings: 0, monthlySessions: 0,
    yearlyEarnings: 0, yearlySessions: 0
  };
  
  const [teacherDoc, attSnapshot, adjSnapshot, slotsSnapshot] = await Promise.all([
    db.collection('users').doc(teacherId).get(),
    db.collection('attendance').where('teacher_id', '==', teacherId).get(),
    db.collection('adjustments').where('teacher_id', '==', teacherId).get(),
    db.collection('time_slots').where('teacher_id', '==', teacherId).where('status', '==', 'booked').get()
  ]);

  const teacherData = teacherDoc.exists ? teacherDoc.data() : {};
  const paymentType = teacherData.payment_type || 'session';
  const teacherRate = Number(teacherData.rate_per_session) || 0;

  const todayMonth = todayStr.slice(0, 7);
  const todayYear = todayStr.slice(0, 4);

  // Group manual time slots by date
  const slotsByDate = {};
  slotsSnapshot.forEach(doc => {
    const data = doc.data();
    if (!slotsByDate[data.date]) slotsByDate[data.date] = [];
    slotsByDate[data.date].push(data);
  });
  
  let todayEarnings = 0;
  let todaySessions = 0;
  let monthlyEarnings = 0;
  let monthlySessions = 0;
  let yearlyEarnings = 0;
  let yearlySessions = 0;
  
  // 1. Process manual time slots first (primary source for lectures & admin-enforced prices)
  for (const [date, daySlots] of Object.entries(slotsByDate)) {
    const dayEarnings = paymentType === 'monthly'
      ? 0
      : payroll.sumCurrency(daySlots.map(s => payroll.getEffectiveSlotPrice(s, teacherRate, paymentType)));
    const dayCount = daySlots.length;

    if (date === todayStr) {
      todayEarnings = payroll.roundCurrency(todayEarnings + dayEarnings);
      todaySessions += dayCount;
    }
    if (date.startsWith(todayMonth)) {
      monthlyEarnings = payroll.roundCurrency(monthlyEarnings + dayEarnings);
      monthlySessions += dayCount;
    }
    if (date.startsWith(todayYear)) {
      yearlyEarnings = payroll.roundCurrency(yearlyEarnings + dayEarnings);
      yearlySessions += dayCount;
    }
  }

  // 2. Process attendance records (only for dates with NO manual time slots; exclude unapproved flagged)
  attSnapshot.forEach(doc => {
    const data = doc.data();
    if (slotsByDate[data.date] && slotsByDate[data.date].length > 0) {
      return;
    }
    if (payroll.isUnapprovedFlagged(data)) {
      return;
    }

    const effectiveEarnings = payroll.getEffectiveAttendanceEarnings(data, teacherRate, paymentType);
    const sessions = Number(data.sessions_count) || 0;

    const isToday = data.date === todayStr;
    const isThisMonth = data.date.startsWith(todayMonth);
    const isThisYear = data.date.startsWith(todayYear);
    
    if (isToday) {
      todayEarnings = payroll.roundCurrency(todayEarnings + effectiveEarnings);
      todaySessions += sessions;
    }
    if (isThisMonth) {
      monthlyEarnings = payroll.roundCurrency(monthlyEarnings + effectiveEarnings);
      monthlySessions += sessions;
    }
    if (isThisYear) {
      yearlyEarnings = payroll.roundCurrency(yearlyEarnings + effectiveEarnings);
      yearlySessions += sessions;
    }
  });
  
  // 3. Process financial adjustments (bonuses and advances)
  adjSnapshot.forEach(doc => {
    const data = doc.data();
    const amt = payroll.roundCurrency(data.amount || 0);
    const isToday = data.date === todayStr;
    const isThisMonth = data.date.startsWith(todayMonth);
    const isThisYear = data.date.startsWith(todayYear);
    
    if (isToday) todayEarnings = payroll.roundCurrency(todayEarnings + amt);
    if (isThisMonth) monthlyEarnings = payroll.roundCurrency(monthlyEarnings + amt);
    if (isThisYear) yearlyEarnings = payroll.roundCurrency(yearlyEarnings + amt);
  });

  return {
    todayEarnings,
    todaySessions,
    monthlyEarnings,
    monthlySessions,
    yearlyEarnings,
    yearlySessions
  };
};

const getAdminDashboardStats = async (todayStr, centerTimezone = config.DEFAULT_TIMEZONE) => {
  if (!db) return {
    stats: { presentToday: 0, sessionsToday: 0, earningsToday: 0, earningsMonth: 0, earningsYear: 0 },
    charts: { topTeachers: [], trend: [] },
    livePresence: []
  };

  const todayMonth = todayStr.slice(0, 7);
  const todayYear = todayStr.slice(0, 4);

  const [snapshot, slotsSnapshot, adjSnapshot, usersSnapshot] = await Promise.all([
    db.collection('attendance').get(),
    db.collection('time_slots').where('status', '==', 'booked').get(),
    db.collection('adjustments').get(),
    db.collection('users').get()
  ]);

  const attLogs = [];
  snapshot.forEach(doc => attLogs.push(mapDoc(doc)));

  const slotsList = [];
  slotsSnapshot.forEach(doc => slotsList.push(mapDoc(doc)));

  const adjList = [];
  adjSnapshot.forEach(doc => adjList.push(mapDoc(doc)));

  const usersMap = {};
  usersSnapshot.forEach(doc => {
    usersMap[doc.id] = doc.data();
  });

  const uniqueTeachersToday = new Set();
  let sessionsToday = 0;
  let earningsToday = 0;
  let earningsMonth = 0;
  let earningsYear = 0;
  
  const topTeachersMap = {};
  const livePresence = [];

  const slotsByTeacherDate = {};
  slotsList.forEach(slot => {
    const key = `${slot.teacher_id}_${slot.date}`;
    if (!slotsByTeacherDate[key]) slotsByTeacherDate[key] = [];
    slotsByTeacherDate[key].push(slot);
  });

  // 1. Process attendance records
  attLogs.forEach(log => {
    const isToday = log.date === todayStr;
    const isThisMonth = log.date.startsWith(todayMonth);
    const isThisYear = log.date.startsWith(todayYear);
    const teacher = usersMap[log.teacher_id] || {};
    const paymentType = teacher.payment_type || 'session';
    const teacherRate = Number(teacher.rate_per_session) || 0;

    if (isToday) {
      uniqueTeachersToday.add(log.teacher_id);
      
      if (log.status === 'present') {
        livePresence.push({
          teacher_id: log.teacher_id,
          name: teacher.name || 'Unknown',
          phone: teacher.phone || '',
          check_in_time: log.check_in_time,
          check_in_at: log.check_in_at || null,
          check_in_type: log.check_in_type || 'gps'
        });
      }
    }

    const key = `${log.teacher_id}_${log.date}`;
    const hasManualSlots = slotsByTeacherDate[key] && slotsByTeacherDate[key].length > 0;

    if (!hasManualSlots && !payroll.isUnapprovedFlagged(log)) {
      const sess = Number(log.sessions_count) || 0;
      const earn = payroll.getEffectiveAttendanceEarnings(log, teacherRate, paymentType);

      if (isToday) {
        sessionsToday += sess;
        earningsToday = payroll.roundCurrency(earningsToday + earn);
      }
      if (isThisMonth) {
        earningsMonth = payroll.roundCurrency(earningsMonth + earn);
        if (teacher.role === 'teacher') {
          if (!topTeachersMap[log.teacher_id]) {
            topTeachersMap[log.teacher_id] = {
              name: teacher.name || 'Unknown',
              total_sessions: 0,
              days_present: 0
            };
          }
          topTeachersMap[log.teacher_id].total_sessions += sess;
          topTeachersMap[log.teacher_id].days_present += 1;
        }
      }
      if (isThisYear) {
        earningsYear = payroll.roundCurrency(earningsYear + earn);
      }
    }
  });

  // 2. Process manual time slots
  slotsList.forEach(slot => {
    const isToday = slot.date === todayStr;
    const isThisMonth = slot.date.startsWith(todayMonth);
    const isThisYear = slot.date.startsWith(todayYear);
    const teacher = usersMap[slot.teacher_id] || {};
    const paymentType = teacher.payment_type || 'session';
    const teacherRate = Number(teacher.rate_per_session) || 0;
    const price = payroll.getEffectiveSlotPrice(slot, teacherRate, paymentType);

    if (isToday) {
      sessionsToday += 1;
      earningsToday = payroll.roundCurrency(earningsToday + price);
    }

    if (isThisMonth) {
      earningsMonth = payroll.roundCurrency(earningsMonth + price);
      if (teacher.role === 'teacher') {
        if (!topTeachersMap[slot.teacher_id]) {
          topTeachersMap[slot.teacher_id] = {
            name: teacher.name || 'Unknown',
            total_sessions: 0,
            days_present: 0
          };
        }
        topTeachersMap[slot.teacher_id].total_sessions += 1;
      }
    }

    if (isThisYear) {
      earningsYear = payroll.roundCurrency(earningsYear + price);
    }
  });

  // 3. Process adjustments (bonuses and advances)
  adjList.forEach(adj => {
    const isToday = adj.date === todayStr;
    const isThisMonth = adj.date.startsWith(todayMonth);
    const isThisYear = adj.date.startsWith(todayYear);
    const amt = payroll.roundCurrency(adj.amount || 0);

    if (isToday) earningsToday = payroll.roundCurrency(earningsToday + amt);
    if (isThisMonth) earningsMonth = payroll.roundCurrency(earningsMonth + amt);
    if (isThisYear) earningsYear = payroll.roundCurrency(earningsYear + amt);
  });

  const topTeachers = Object.values(topTeachersMap)
    .sort((a, b) => b.total_sessions - a.total_sessions)
    .slice(0, 6);

  const last7DaysTrend = [];
  const nowMs = Date.now();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(nowMs - i * 24 * 60 * 60 * 1000);
    const dateStr = timeUtils.getDateStringInTimezone(d, centerTimezone);
    const count = attLogs.filter(l => l.date === dateStr).length;
    last7DaysTrend.push({
      date: dateStr.slice(5),
      count: count
    });
  }

  return {
    stats: {
      presentToday: uniqueTeachersToday.size,
      sessionsToday,
      earningsToday,
      earningsMonth,
      earningsYear
    },
    charts: {
      topTeachers,
      trend: last7DaysTrend
    },
    livePresence
  };
};

const getTeachersListWithStats = async (todayStr) => {
  if (!db) return [];

  const todayMonth = todayStr.slice(0, 7);
  const todayYear = todayStr.slice(0, 4);

  const [teachers, attSnapshot, adjSnapshot, slotsSnapshot] = await Promise.all([
    getAllTeachers(),
    db.collection('attendance').get(),
    db.collection('adjustments').get(),
    db.collection('time_slots').where('status', '==', 'booked').get()
  ]);

  const attLogs = [];
  attSnapshot.forEach(doc => attLogs.push(mapDoc(doc)));

  const adjustments = [];
  adjSnapshot.forEach(doc => adjustments.push(mapDoc(doc)));

  const slots = [];
  slotsSnapshot.forEach(doc => slots.push(mapDoc(doc)));

  return teachers.map(t => {
    const paymentType = t.payment_type || 'session';
    const teacherRate = Number(t.rate_per_session) || 0;
    let total_attendance_days = 0;
    let total_sessions = 0;
    let unpaid_attendance = 0;
    let unpaid_adjustments = 0;
    let unpaid_slots = 0;
    let paid_attendance = 0;
    let paid_adjustments = 0;
    let paid_slots = 0;
    let earnings_today = 0;
    let earnings_month = 0;
    let earnings_year = 0;

    const teacherSlotDates = new Set();
    slots.forEach(slot => {
      if (slot.teacher_id === t.id) {
        teacherSlotDates.add(slot.date);
      }
    });

    attLogs.forEach(log => {
      if (log.teacher_id === t.id) {
        total_attendance_days += 1;
        
        if (!teacherSlotDates.has(log.date) && !payroll.isUnapprovedFlagged(log)) {
          total_sessions += Number(log.sessions_count) || 0;
          const earnings = payroll.getEffectiveAttendanceEarnings(log, teacherRate, paymentType);
          if (log.payment_status === 'unpaid') {
            unpaid_attendance = payroll.roundCurrency(unpaid_attendance + earnings);
          } else if (log.payment_status === 'paid') {
            paid_attendance = payroll.roundCurrency(paid_attendance + earnings);
          }

          if (log.date === todayStr) earnings_today = payroll.roundCurrency(earnings_today + earnings);
          if (log.date.startsWith(todayMonth)) earnings_month = payroll.roundCurrency(earnings_month + earnings);
          if (log.date.startsWith(todayYear)) earnings_year = payroll.roundCurrency(earnings_year + earnings);
        }
      }
    });

    adjustments.forEach(adj => {
      if (adj.teacher_id === t.id) {
        const amount = payroll.roundCurrency(adj.amount || 0);
        if (adj.payment_status === 'unpaid') {
          unpaid_adjustments = payroll.roundCurrency(unpaid_adjustments + amount);
        } else if (adj.payment_status === 'paid') {
          paid_adjustments = payroll.roundCurrency(paid_adjustments + amount);
        }

        if (adj.date === todayStr) earnings_today = payroll.roundCurrency(earnings_today + amount);
        if (adj.date.startsWith(todayMonth)) earnings_month = payroll.roundCurrency(earnings_month + amount);
        if (adj.date.startsWith(todayYear)) earnings_year = payroll.roundCurrency(earnings_year + amount);
      }
    });

    slots.forEach(slot => {
      if (slot.teacher_id === t.id) {
        const price = payroll.getEffectiveSlotPrice(slot, teacherRate, paymentType);
        total_sessions += 1;

        if (slot.payment_status === 'unpaid') {
          unpaid_slots = payroll.roundCurrency(unpaid_slots + price);
        } else if (slot.payment_status === 'paid') {
          paid_slots = payroll.roundCurrency(paid_slots + price);
        }

        if (slot.date === todayStr) earnings_today = payroll.roundCurrency(earnings_today + price);
        if (slot.date.startsWith(todayMonth)) earnings_month = payroll.roundCurrency(earnings_month + price);
        if (slot.date.startsWith(todayYear)) earnings_year = payroll.roundCurrency(earnings_year + price);
      }
    });

    const unpaidNet = payroll.roundCurrency(unpaid_attendance + unpaid_adjustments + unpaid_slots);
    const paidNet = payroll.roundCurrency(paid_attendance + paid_adjustments + paid_slots);

    return {
      id: t.id,
      username: t.username,
      name: t.name,
      phone: t.phone,
      rate_per_session: teacherRate,
      payment_type: paymentType,
      last_received_payment: t.last_received_payment,
      total_attendance_days,
      total_sessions,
      unpaid_earnings: unpaidNet >= 0 ? unpaidNet : 0,
      raw_unpaid_earnings: unpaidNet,
      paid_earnings: paidNet,
      earnings_today,
      earnings_month,
      earnings_year
    };
  });
};

// ----------------------------------------------------
// DATABASE SEEDING / INITIALIZATION
// ----------------------------------------------------
const initDB = async () => {
  if (!db) {
    console.warn("WARNING: Cannot initialize database. Firebase db instance is null. Please configure FIREBASE_SERVICE_ACCOUNT in Vercel environment variables.");
    return;
  }
  try {
    const centerLat = await getSetting('center_lat');
    if (!centerLat) {
      await updateSetting('center_lat', '30.0444');
      await updateSetting('center_lon', '31.2357');
      await updateSetting('center_radius', '100');
      console.log("Seeded default settings in Firestore.");
    }

    const centerTz = await getSetting('center_timezone');
    if (!centerTz) {
      await updateSetting('center_timezone', config.DEFAULT_TIMEZONE);
      console.log(`Seeded default center_timezone (${config.DEFAULT_TIMEZONE}) in Firestore.`);
    }

    const adminUser = await getUserByUsername('admin');
    if (!adminUser) {
      const hashedAdminPassword = await bcrypt.hash('admin123', 10);
      await createUser({
        username: 'admin',
        password: hashedAdminPassword,
        role: 'admin',
        name: 'System Administrator',
        phone: '01000000000',
        rate_per_session: 0,
        payment_type: 'monthly'
      });
      console.log("Seeded default admin in Firestore.");
    }

    if (process.env.SEED_DEMO_DATA === 'true') {
      const testTeacher = await getUserByUsername('teacher1');
      if (!testTeacher) {
        const hashedTeacherPassword = await bcrypt.hash('teacher123', 10);
        await createUser({
          username: 'teacher1',
          password: hashedTeacherPassword,
          role: 'teacher',
          name: 'John Doe',
          phone: '01234567890',
          rate_per_session: 150.00,
          payment_type: 'session'
        });
        console.log("Seeded default test teacher in Firestore.");
      }
    }

    console.log("Database initialized successfully!");
  } catch (error) {
    console.error("Error initializing database:", error);
  }
};

module.exports = {
  db,
  getSetting,
  updateSetting,
  getSettings,
  getUserById,
  getUserByUsername,
  createUser,
  updateUser,
  deleteUser,
  getAllTeachers,
  createAttendance,
  updateAttendance,
  approveAttendanceFlag,
  getActiveAttendance,
  getAttendanceById,
  getAttendanceLogs,
  payAttendance,
  payAllTeacherAttendance,
  createAdjustment,
  getAdjustmentsByTeacher,
  payAllTeacherAdjustments,
  createFakeGpsLog,
  getFakeGpsLogs,
  getTeacherStats,
  getAdminDashboardStats,
  getTeachersListWithStats,
  createTimeSlot,
  updateTimeSlot,
  deleteTimeSlot,
  getTimeSlotsByTeacher,
  getAllTimeSlots,
  payTimeSlot,
  payAllTeacherTimeSlots,
  initDB
};
