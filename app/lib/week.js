// The weekly plan: drop-off / pick-up each school day + an optional date night, stored as events on the
// household's writable calendar, tagged extendedProperties.private {fh: <monday>, slot}.
import { getSettings } from './settings.js';
import { WRITE_CAL, listEvents, insertEvent, patchEvent, deleteEvent, addDays, at, dayLabel, TZ } from './google.js';
import { household, calendars } from './household.js';

const DOW = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
export const schoolDays = () => (household().planner.school_days || []).map((d) => DOW[d]).filter((n) => n != null).sort();
const dateNight = () => household().planner.date_night || {};

const clean = (s, n = 40) => String(s || '').replace(/[\r\n<>]/g, ' ').trim().slice(0, n);

// Read this week's answers back out of the calendar.
export async function loadPlan(week) {
  const evs = await listEvents(WRITE_CAL(), at(week, '00:00'), at(addDays(week, 7), '00:00'),
    { privateExtendedProperty: 'fh=' + week });
  const plan = { slots: {}, date: null };
  for (const e of evs) {
    const p = e.extendedProperties?.private || {};
    if (p.slot === 'date') plan.date = { day: p.day, cover: p.who || '', id: e.id };
    else if (p.slot) plan.slots[p.slot] = { who: p.who || '', id: e.id };
  }
  return plan;
}

// answers: { slots: { 'dropoff-YYYY-MM-DD': '<name>' | '' , ...}, noschool: { 'YYYY-MM-DD': true },
//            date: { day: 'YYYY-MM-DD' | '', cover: '<name>' } }
const minus30 = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); const t = Math.max(0, h * 60 + m - 30); return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };
export async function savePlan(week, answers) {
  const [current, st] = await Promise.all([loadPlan(week), getSettings()]);
  const cal = WRITE_CAL();
  const DROP = { start: minus30(st.dropoffBy), end: st.dropoffBy, label: 'Drop-off' }, PICK = { start: minus30(st.pickupBy), end: st.pickupBy, label: 'Pick-up' };
  const ops = [];
  const tag = (slot, extra = {}) => ({ private: { fh: week, slot, ...extra } });

  for (const off of schoolDays()) {
    const day = addDays(week, off);
    const ns = `noschool-${day}`, noSchool = !!answers.noschool?.[day], hadNs = current.slots[ns];
    if (noSchool && !hadNs) ops.push(insertEvent(cal, {
      summary: 'No school', start: { date: day }, end: { date: addDays(day, 1) },
      transparency: 'transparent', extendedProperties: tag(ns, { who: 'none' }) }));
    if (!noSchool && hadNs) ops.push(deleteEvent(cal, hadNs.id));
    for (const [kind, spec] of [['dropoff', DROP], ['pickup', PICK]]) {
      const slot = `${kind}-${day}`;
      const who = noSchool ? '' : clean(answers.slots?.[slot]);
      const have = current.slots[slot];
      if (!who) { if (have) ops.push(deleteEvent(cal, have.id)); continue; }
      const body = {
        summary: `${spec.label}: ${who}`,
        start: { dateTime: at(day, spec.start) }, end: { dateTime: at(day, spec.end) },
        description: `${spec.label} by ${spec.end}. Set from the weekly plan.`,
        transparency: 'transparent', extendedProperties: tag(slot, { who }),
      };
      if (!have) ops.push(insertEvent(cal, body));
      else if (have.who !== who) ops.push(patchEvent(cal, have.id, body));
    }
  }

  const dn = dateNight();
  const d = answers.date || {};
  const day = dn.enabled !== false && /^\d{4}-\d{2}-\d{2}$/.test(d.day || '') ? d.day : null;
  const cover = clean(d.cover);
  if (!day) { if (current.date) ops.push(deleteEvent(cal, current.date.id)); }
  else {
    const body = {
      summary: cover ? `Date night (${cover} covering)` : 'Date night',
      start: { dateTime: at(day, dn.start || '18:30') }, end: { dateTime: at(day, dn.end || '22:30') },
      description: cover ? `Kids covered by ${cover}.` : 'Who covers the kids: not set yet.',
      extendedProperties: tag('date', { day, who: cover }),
    };
    if (!current.date) ops.push(insertEvent(cal, body));
    else if (current.date.day !== day || current.date.cover !== cover) ops.push(patchEvent(cal, current.date.id, body));
  }
  await Promise.all(ops);
  return loadPlan(week);
}

// What's already on the calendars that week (for context in the email/page).
export async function weekOverview(week) {
  const cals = calendars();
  const lists = await Promise.all(cals.map((c) =>
    listEvents(c.id, at(week, '00:00'), at(addDays(week, 7), '00:00')).catch(() => [])));
  const days = [];
  for (let i = 0; i < 7; i++) {
    const ymd = addDays(week, i);
    const items = [];
    lists.forEach((list, ci) => {
      const kind = cals[ci].kind === 'kids' ? 'kids' : 'family';
      for (const e of list) {
        const p = e.extendedProperties?.private || {};
        if (p.fh || p.fhsettings) continue; // our own plan events are shown separately
        const allDay = !!e.start.date;
        const s = allDay ? e.start.date : e.start.dateTime.slice(0, 10);
        const en = allDay ? e.end.date : e.end.dateTime.slice(0, 10);
        const on = allDay ? (s <= ymd && en > ymd) : s === ymd;
        if (!on) continue;
        const time = allDay ? 'All day' : new Date(e.start.dateTime).toLocaleTimeString(household().locale, { hour: 'numeric', minute: '2-digit', timeZone: TZ() });
        items.push({ time, title: e.summary || '(no title)', kind, allDay, sort: allDay ? '' : e.start.dateTime });
      }
    });
    items.sort((a, b) => (a.sort > b.sort ? 1 : -1));
    days.push({ ymd, label: dayLabel(ymd), short: dayLabel(ymd, { weekday: 'short' }), items });
  }
  return days;
}

export function missing(week, plan) {
  const out = [];
  for (const off of schoolDays()) {
    const day = addDays(week, off);
    if (plan.slots[`noschool-${day}`]) continue;
    for (const k of ['dropoff', 'pickup']) if (!plan.slots[`${k}-${day}`]) out.push(`${k}-${day}`);
  }
  return out;
}
