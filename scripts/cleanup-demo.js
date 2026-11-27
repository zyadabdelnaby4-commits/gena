/**
 * Cleanup script to remove seeded demo teacher accounts (`teacher1` / `John Doe`)
 * and their associated records (`attendance`, `adjustments`, `time_slots`, `fake_gps_logs`).
 *
 * Defaults to DRY-RUN so it never modifies production data unless explicitly confirmed.
 *
 * Usage:
 *   node scripts/cleanup-demo.js           # dry-run: lists matching demo accounts
 *   node scripts/cleanup-demo.js --confirm # permanently deletes matching demo accounts
 */
require('dotenv').config();
const dbModule = require('../src/db');

const isConfirmed = process.argv.includes('--confirm');

const DEMO_USERNAMES = new Set(['teacher1']);
const DEMO_NAMES = new Set(['John Doe']);

async function runCleanup() {
  const firestore = dbModule.db;
  if (!firestore) {
    console.error('Firestore is not initialized. Check FIREBASE_SERVICE_ACCOUNT or serviceAccountKey.json.');
    process.exit(1);
  }

  console.log(`Running demo account cleanup (${isConfirmed ? 'CONFIRMED DELETE' : 'DRY-RUN'})...`);

  const usersSnap = await firestore.collection('users').get();
  const demoUsers = [];

  usersSnap.forEach(doc => {
    const data = doc.data();
    if (
      data.role === 'teacher' &&
      (DEMO_USERNAMES.has(String(data.username || '').trim()) || DEMO_NAMES.has(String(data.name || '').trim()))
    ) {
      demoUsers.push({ id: doc.id, ...data });
    }
  });

  if (demoUsers.length === 0) {
    console.log('No demo teacher accounts (teacher1 / John Doe) found.');
    process.exit(0);
  }

  for (const user of demoUsers) {
    console.log(`Found demo account: id=${user.id}, username="${user.username}", name="${user.name}"`);
    if (isConfirmed) {
      await dbModule.deleteUser(user.id);
      console.log(`Deleted demo account ${user.id} and its cascaded records.`);
    }
  }

  if (!isConfirmed) {
    console.log('Dry-run complete. Re-run with --confirm to remove the listed account(s).');
  }
  process.exit(0);
}

runCleanup().catch(err => {
  console.error('Cleanup failed:', err);
  process.exit(1);
});
