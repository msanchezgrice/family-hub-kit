import { test } from 'node:test';
import assert from 'node:assert/strict';
import './_setup.mjs';
import { due } from '../api/cron/weekly.js';
import { localParts } from '../lib/google.js';
import { setHouseholdForTests } from '../lib/household.js';
import { example } from './_setup.mjs';

const cfg = { cron: 'hourly', day: 'Sun', send_hour: 8, reminder_hour: 19 };
test('hourly mode: sends only at the configured local hour', () => {
  assert.equal(due({ weekday: 'Sun', hour: 8 }, cfg), 'email');
  assert.equal(due({ weekday: 'Sun', hour: 19 }, cfg), 'reminder');
  assert.equal(due({ weekday: 'Sun', hour: 9 }, cfg), null);
  assert.equal(due({ weekday: 'Mon', hour: 8 }, cfg), null);
  assert.equal(due({ weekday: 'Sun', hour: 19 }, { ...cfg, reminder_hour: null }), null);
});
test('local time follows the household time zone across DST', () => {
  // US DST starts 2026-03-08: 08:00 local is 13:00 UTC before, 12:00 UTC after
  assert.equal(localParts(new Date('2026-03-01T13:00:00Z')).hour, 8);
  assert.equal(localParts(new Date('2026-03-08T12:00:00Z')).hour, 8);
  const c = example(); c.timezone = 'Europe/Berlin'; setHouseholdForTests(c);
  try { assert.equal(localParts(new Date('2026-03-01T07:00:00Z')).hour, 8); } finally { setHouseholdForTests(example()); }
});

test('daily mode (default): plan email on the day, reminder the next day only when enabled', () => {
  const cfg = { day: 'Sun', send_hour: 8, reminder_hour: 19 };
  assert.equal(due({ weekday: 'Sun', hour: 13 }, cfg), 'email');
  assert.equal(due({ weekday: 'Mon', hour: 13 }, cfg), 'reminder');
  assert.equal(due({ weekday: 'Tue', hour: 13 }, cfg), null);
  assert.equal(due({ weekday: 'Mon', hour: 13 }, { ...cfg, reminder_hour: null }), null);
  assert.equal(due({ weekday: 'Sat', hour: 13 }, { ...cfg, day: 'Sat', cron: 'daily' }), 'email');
});
