// Editable settings (the Settings drawer) live in one hidden all-day event on the household's writable
// calendar (Jan 1 2000), tagged extendedProperties.private.fhsettings=1, JSON in the description. No database.
// Defaults come from config/household.json (planner + weekly_email).
import { WRITE_CAL, listEvents, insertEvent, patchEvent } from './google.js';
import { household, productName } from './household.js';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export function defaults() {
  const c = household();
  return {
    emailEnabled: !!c.features.weekly_email,
    recipients: c.weekly_email.recipients || [],
    dropoffBy: c.planner.dropoff_by,
    pickupBy: c.planner.pickup_by,
    dateNights: c.planner.date_night?.enabled ? (c.planner.date_night.days || []) : [],
    sitters: c.planner.helpers || [],
  };
}

async function findEvent() {
  const evs = await listEvents(WRITE_CAL(), '1999-12-31T00:00:00Z', '2000-01-03T00:00:00Z',
    { privateExtendedProperty: 'fhsettings=1' }).catch(() => []);
  return evs[0] || null;
}

export async function getSettings() {
  const ev = await findEvent();
  let saved = {};
  try { saved = ev?.description ? JSON.parse(ev.description) : {}; } catch { saved = {}; }
  return { ...defaults(), ...saved };
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export function cleanSettings(input, base = defaults()) {
  const s = { ...base };
  if (typeof input.emailEnabled === 'boolean') s.emailEnabled = input.emailEnabled;
  if (Array.isArray(input.recipients)) {
    const r = input.recipients.map((x) => String(x).trim()).filter((x) => EMAIL.test(x)).slice(0, 4);
    if (r.length) s.recipients = r;
  }
  for (const k of ['dropoffBy', 'pickupBy']) if (HHMM.test(input[k] || '')) s[k] = input[k];
  if (Array.isArray(input.dateNights)) s.dateNights = input.dateNights.filter((x) => WEEKDAYS.includes(x));
  if (Array.isArray(input.sitters)) s.sitters = input.sitters.map((x) => String(x).replace(/[<>\n]/g, '').trim().slice(0, 30)).filter(Boolean).slice(0, 8);
  return s;
}

export async function saveSettings(input) {
  const current = await getSettings();
  const next = cleanSettings(input, current);
  const ev = await findEvent();
  const body = {
    summary: `${productName()} settings (do not delete)`,
    description: JSON.stringify(next),
    start: { date: '2000-01-01' }, end: { date: '2000-01-02' },
    transparency: 'transparent', visibility: 'private',
    extendedProperties: { private: { fhsettings: '1' } },
  };
  if (ev) await patchEvent(WRITE_CAL(), ev.id, body); else await insertEvent(WRITE_CAL(), body);
  return next;
}
