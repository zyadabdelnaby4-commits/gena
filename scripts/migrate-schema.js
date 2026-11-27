/**
 * Idempotent Firestore schema migration script.
 *
 * Adds new fields required for:
 *  - Priority 1 #2: `flag_approved` (boolean) & `flag_approved_at` (string|null) on `attendance`
 *  - Priority 2 #6: `center_timezone` in `settings`, `check_in_at` / `check_out_at` UTC ISO timestamps on `attendance`
 *
 * Usage:
 *   node scripts/migrate-schema.js          # dry-run (shows planned updates)
 *   node scripts/migrate-schema.js --apply  # applies updates to Firestore
 */
require('dotenv').config();
const dbModule = require('../src/db');
const config = require('../src/config');

const applyChanges = process.argv.includes('--apply');

function toUtcIsoFromLocal(dateStr, timeStr) {
  if (!dateStr || !timeStr) return null;
  const isoCandidate = `${dateStr}T${timeStr.length === 5 ? timeStr + ':00' : timeStr}`;
  const d = new Date(isoCandidate);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

async function migrate() {
  const firestore = dbModule.db;
  if (!firestore) {
    console.error('Firestore is not initialized. Check FIREBASE_SERVICE_ACCOUNT or serviceAccountKey.json.');
    process.exit(1);
  }

  console.log(`Running schema migration (${applyChanges ? 'APPLY' : 'DRY-RUN'})...`);

  // 1. Ensure settings/center_timezone exists
  const tzDoc = await firestore.collection('settings').doc('center_timezone').get();
  if (!tzDoc.exists) {
    console.log(`[settings] Will create center_timezone = "${config.DEFAULT_TIMEZONE}"`);
    if (applyChanges) {
      await firestore.collection('settings').doc('center_timezone').set({ value: config.DEFAULT_TIMEZONE });
    }
  } else {
    console.log(`[settings] center_timezone already set to "${tzDoc.data().value}"`);
  }

  // 2. Backfill attendance records
  const attSnap = await firestore.collection('attendance').get();
  let attUpdates = 0;

  for (const doc of attSnap.docs) {
    const data = doc.data();
    const updates = {};

    if (data.flag_approved === undefined) {
      updates.flag_approved = false;
      updates.flag_approved_at = null;
    }

    if (!data.check_in_at && data.date && data.check_in_time) {
      const checkInIso = toUtcIsoFromLocal(data.date, data.check_in_time);
      if (checkInIso) updates.check_in_at = checkInIso;
    }

    if (!data.check_out_at && data.date && data.check_out_time) {
      const checkOutIso = toUtcIsoFromLocal(data.date, data.check_out_time);
      if (checkOutIso) updates.check_out_at = checkOutIso;
    }

    if (Object.keys(updates).length > 0) {
      attUpdates += 1;
      console.log(`[attendance/${doc.id}] Updates:`, updates);
      if (applyChanges) {
        await doc.ref.update(updates);
      }
    }
  }

  console.log(`Migration summary: ${attUpdates} attendance doc(s) ${applyChanges ? 'updated' : 'need update'}.`);
  process.exit(0);
}

migrate().catch(err => {
  console.error('Migration failed:', err);
  process.exit(1);
});
