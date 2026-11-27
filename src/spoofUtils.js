/**
 * Format raw distance in meters as kilometers rounded to 1 decimal place.
 */
function formatDistanceKm(meters) {
  const num = Number(meters);
  if (!Number.isFinite(num) || num < 0) return '0.0 km';
  return `${(num / 1000).toFixed(1)} km`;
}

/**
 * Normalize legacy or raw-meter distance strings in spoof log reasons to km (1 decimal).
 */
function formatSpoofReasonKm(reason) {
  if (!reason || typeof reason !== 'string') return '';
  return reason.replace(/Distance:\s*([\d.]+)\s*m\b/gi, (_, meters) => {
    return `Distance: ${formatDistanceKm(Number(meters))}`;
  });
}

/**
 * Build a dedupe key for identical spoof/out-of-range events.
 */
function getSpoofGroupKey(log) {
  const lat = log.user_lat !== null && log.user_lat !== undefined ? Number(log.user_lat).toFixed(4) : '';
  const lon = log.user_lon !== null && log.user_lon !== undefined ? Number(log.user_lon).toFixed(4) : '';
  return `${log.teacher_id || ''}|${log.action_type || ''}|${lat},${lon}|${formatSpoofReasonKm(log.reason || '')}`;
}

/**
 * Group repeated identical out-of-range attempts occurring within `windowSeconds` of each other.
 * Returns logs sorted newest-first with `attempt_count`, `first_timestamp`, and `last_timestamp`.
 */
function groupDuplicateSpoofLogs(logs, windowSeconds = 15) {
  if (!Array.isArray(logs) || logs.length === 0) return [];

  const sorted = [...logs].sort((a, b) => {
    const ta = new Date(a.last_timestamp || a.timestamp || 0).getTime();
    const tb = new Date(b.last_timestamp || b.timestamp || 0).getTime();
    return tb - ta;
  });

  const windowMs = windowSeconds * 1000;
  const grouped = [];

  for (const log of sorted) {
    const normalizedReason = formatSpoofReasonKm(log.reason || '');
    const logLatestTs = log.last_timestamp || log.timestamp || new Date().toISOString();
    const logEarliestTs = log.first_timestamp || log.timestamp || logLatestTs;
    const logMs = new Date(logLatestTs).getTime();
    const count = Number(log.attempt_count) || 1;
    const key = getSpoofGroupKey({ ...log, reason: normalizedReason });

    const match = grouped.find(existing => {
      if (existing._groupKey !== key) return false;
      const existingEarliestMs = new Date(existing.first_timestamp).getTime();
      const existingLatestMs = new Date(existing.last_timestamp).getTime();
      return Math.abs(existingEarliestMs - logMs) <= windowMs || Math.abs(existingLatestMs - logMs) <= windowMs;
    });

    if (match) {
      match.attempt_count += count;
      if (new Date(logEarliestTs).getTime() < new Date(match.first_timestamp).getTime()) {
        match.first_timestamp = logEarliestTs;
      }
      if (logMs > new Date(match.last_timestamp).getTime()) {
        match.last_timestamp = logLatestTs;
        match.timestamp = logLatestTs;
      }
    } else {
      grouped.push({
        ...log,
        reason: normalizedReason,
        timestamp: logLatestTs,
        first_timestamp: logEarliestTs,
        last_timestamp: logLatestTs,
        attempt_count: count,
        _groupKey: key
      });
    }
  }

  return grouped.map(({ _groupKey, ...rest }) => rest);
}

module.exports = {
  formatDistanceKm,
  formatSpoofReasonKm,
  getSpoofGroupKey,
  groupDuplicateSpoofLogs
};
