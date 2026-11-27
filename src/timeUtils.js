const config = require('./config');

/**
 * Format a Date or ISO timestamp as YYYY-MM-DD in the given IANA timezone.
 */
function getDateStringInTimezone(dateInput = new Date(), timezone = config.DEFAULT_TIMEZONE) {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(date.getTime())) return '';
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone || config.DEFAULT_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  return formatter.format(date); // YYYY-MM-DD
}

/**
 * Format a Date or ISO timestamp as 24-hour HH:mm:ss in the given IANA timezone.
 */
function getTimeStringInTimezone(dateInput = new Date(), timezone = config.DEFAULT_TIMEZONE) {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone || config.DEFAULT_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(date);

  const map = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }
  const hour = map.hour === '24' ? '00' : map.hour;
  return `${hour}:${map.minute}:${map.second}`;
}

/**
 * Format a Date or ISO timestamp as YYYY-MM-DD HH:mm in the given IANA timezone.
 */
function formatDateTimeInTimezone(dateInput, timezone = config.DEFAULT_TIMEZONE) {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(date.getTime())) return '';
  const d = getDateStringInTimezone(date, timezone);
  const t = getTimeStringInTimezone(date, timezone).slice(0, 5);
  return `${d} ${t}`;
}

/**
 * Validate an IANA timezone string.
 */
function isValidTimezone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Compute elapsed milliseconds between a check-in record and `now` safely using UTC ISO
 * when available, or falling back to date + time strings.
 */
function getElapsedMsSinceCheckIn(activeRecord, now = new Date()) {
  if (!activeRecord) return 0;
  if (activeRecord.check_in_at) {
    const start = new Date(activeRecord.check_in_at);
    if (!Number.isNaN(start.getTime())) {
      return Math.max(0, now.getTime() - start.getTime());
    }
  }
  if (activeRecord.date && activeRecord.check_in_time) {
    const t = activeRecord.check_in_time.length === 5
      ? `${activeRecord.check_in_time}:00`
      : activeRecord.check_in_time;
    const start = new Date(`${activeRecord.date}T${t}`);
    if (!Number.isNaN(start.getTime())) {
      return Math.max(0, now.getTime() - start.getTime());
    }
  }
  return 0;
}

module.exports = {
  getDateStringInTimezone,
  getTimeStringInTimezone,
  formatDateTimeInTimezone,
  isValidTimezone,
  getElapsedMsSinceCheckIn
};
