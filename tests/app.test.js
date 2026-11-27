const test = require('node:test');
const assert = require('node:assert/strict');
const payroll = require('../src/payroll');
const config = require('../src/config');

test('Priority 1 #3: 8 sessions x 60 calculates exact 480.00 (and handles fractional rates cleanly)', () => {
  assert.equal(payroll.calculateSessionEarnings(8, 60, 'session'), 480);
  assert.equal(payroll.calculateSessionEarnings(3, 67.5, 'session'), 202.5);
  assert.equal(payroll.calculateSessionEarnings(7, 19.99, 'session'), 139.93);
});

test('Priority 1 #3: sumCurrency prevents IEEE 754 floating-point drift', () => {
  assert.equal(payroll.sumCurrency([0.1, 0.2]), 0.3);
  assert.equal(payroll.sumCurrency([60, 60, 60, 70, 60, 66, 60, 60]), 496);
});

test('Priority 1 #3: unpaid attendance uses current admin rate when sessions_count > 0, paid locks snapshot', () => {
  // Reproduces the 8 sessions x 60 showing 448 stale snapshot bug when rate was updated from 56 to 60
  const unpaidStaleLog = {
    sessions_count: 8,
    earnings: 448,
    payment_status: 'unpaid',
    is_fake_gps: 0,
    flag_approved: false
  };
  assert.equal(payroll.getEffectiveAttendanceEarnings(unpaidStaleLog, 60, 'session'), 480);

  const paidLog = {
    sessions_count: 8,
    earnings: 448,
    payment_status: 'paid',
    is_fake_gps: 0,
    flag_approved: false
  };
  assert.equal(payroll.getEffectiveAttendanceEarnings(paidLog, 60, 'session'), 448);
});

test('Priority 1 #2: flagged sessions earn 0 until admin approves', () => {
  const flaggedUnapproved = {
    sessions_count: 8,
    earnings: 480,
    payment_status: 'unpaid',
    is_fake_gps: 1,
    flag_approved: false
  };
  assert.equal(payroll.isUnapprovedFlagged(flaggedUnapproved), true);
  assert.equal(payroll.getEffectiveAttendanceEarnings(flaggedUnapproved, 60, 'session'), 0);

  const flaggedApproved = {
    ...flaggedUnapproved,
    flag_approved: true
  };
  assert.equal(payroll.isUnapprovedFlagged(flaggedApproved), false);
  assert.equal(payroll.getEffectiveAttendanceEarnings(flaggedApproved, 60, 'session'), 480);
});

test('Priority 1 #4: monthly-paid teachers never accrue per-session earnings and payout labels match', () => {
  assert.equal(payroll.calculateSessionEarnings(8, 60, 'monthly'), 0);
  assert.equal(
    payroll.getEffectiveAttendanceEarnings({ sessions_count: 5, earnings: 300, payment_status: 'unpaid', is_fake_gps: 0 }, 60, 'monthly'),
    0
  );
  assert.equal(
    payroll.getEffectiveSlotPrice({ price: 200, payment_status: 'unpaid' }, 60, 'monthly'),
    0
  );
  assert.equal(payroll.formatPaymentType('session'), 'Per Session');
  assert.equal(payroll.formatPaymentType('monthly'), 'Monthly');
});

test('Priority 1 #5: single currency config formats consistently', () => {
  assert.equal(payroll.formatCurrency(480), `${config.CURRENCY_SYMBOL}480.00`);
  assert.equal(payroll.formatCurrency(480, '$'), '$480.00');
});
