const config = require('./config');

/**
 * Round a numeric currency amount safely to 2 decimal places,
 * avoiding IEEE 754 floating-point drift (e.g. 0.1 + 0.2).
 */
function roundCurrency(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

/**
 * Sum an array of numeric amounts with safe 2-decimal rounding.
 */
function sumCurrency(amounts) {
  let total = 0;
  for (const amt of amounts) {
    total = roundCurrency(total + roundCurrency(amt));
  }
  return total;
}

/**
 * Format a numeric amount using the single configured currency symbol.
 */
function formatCurrency(amount, symbol = config.CURRENCY_SYMBOL) {
  return `${symbol}${roundCurrency(amount).toFixed(2)}`;
}

/**
 * Standardize payout type display names across admin and teacher portals.
 */
function formatPaymentType(paymentType) {
  return paymentType === 'monthly'
    ? config.PAYOUT_TYPES.monthly
    : config.PAYOUT_TYPES.session;
}

/**
 * Compute earnings for a given session count, admin rate, and payout model.
 * Monthly-paid teachers never accrue per-session earnings.
 */
function calculateSessionEarnings(sessionsCount, ratePerSession, paymentType = 'session') {
  if (paymentType === 'monthly') return 0;
  const count = Number(sessionsCount);
  const rate = Number(ratePerSession);
  if (!Number.isFinite(count) || count <= 0) return 0;
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  // Convert rate to integer cents/minor units first to avoid binary float multiplication errors
  const rateCents = Math.round((rate + Number.EPSILON) * 100);
  return roundCurrency((count * rateCents) / 100);
}

/**
 * Determine if an attendance record is currently blocked by an unapproved spoof/cheat flag.
 */
function isUnapprovedFlagged(record) {
  if (!record) return false;
  return Number(record.is_fake_gps) === 1 && record.flag_approved !== true;
}

/**
 * Determine the effective earnings of an attendance record:
 * - Unapproved flagged records earn 0 until an admin approves them.
 * - Monthly-paid teachers earn 0 per session.
 * - Paid records preserve their locked historical earnings.
 * - Unpaid per-session records use the teacher's current admin-set rate when sessions_count > 0
 *   so rate updates or previous snapshot discrepancies never diverge from sessions * rate.
 */
function getEffectiveAttendanceEarnings(record, teacherRate, paymentType = 'session') {
  if (!record) return 0;
  if (paymentType === 'monthly') return 0;
  if (isUnapprovedFlagged(record)) return 0;

  if (record.payment_status === 'paid') {
    return roundCurrency(record.earnings || 0);
  }

  const sessions = Number(record.sessions_count) || 0;
  if (sessions > 0) {
    return calculateSessionEarnings(sessions, teacherRate, paymentType);
  }
  return roundCurrency(record.earnings || 0);
}

/**
 * Determine the effective price of a manual time-slot session.
 */
function getEffectiveSlotPrice(slot, teacherRate, paymentType = 'session') {
  if (!slot) return 0;
  if (paymentType === 'monthly') return 0;
  if (slot.payment_status === 'paid') {
    return roundCurrency(slot.price || 0);
  }
  const price = Number(slot.price);
  if (Number.isFinite(price) && price >= 0) {
    return roundCurrency(price);
  }
  return roundCurrency(teacherRate || 0);
}

module.exports = {
  roundCurrency,
  sumCurrency,
  formatCurrency,
  formatPaymentType,
  calculateSessionEarnings,
  isUnapprovedFlagged,
  getEffectiveAttendanceEarnings,
  getEffectiveSlotPrice
};
