// Upcoming events across the household's Google calendars (+ public holidays), for the dashboard,
// the chat assistant and the house analyst.
import { listEvents, at, addDays, localParts } from './google.js';
import { calendars, household } from './household.js';

export async function upcoming(days = 7) {
  const today = localParts().date;
  const cals = calendars().map((c) => ({ id: c.id, kind: c.kind === 'kids' ? 'kids' : 'family' }));
  const hol = household().google.holidays_calendar;
  if (hol) cals.push({ id: hol, kind: 'holiday' });
  const lists = await Promise.all(cals.map((c) => listEvents(c.id, at(today, '00:00'), at(addDays(today, days), '00:00')).catch(() => [])));
  const out = [];
  lists.forEach((list, i) => {
    for (const e of list) {
      const p = e.extendedProperties?.private || {};
      if (p.fhsettings) continue;
      out.push({
        title: e.summary || '(no title)', loc: e.location || '', kind: p.fh ? 'plan' : cals[i].kind,
        allday: !!e.start.date, start: e.start.date || e.start.dateTime, end: e.end.date || e.end.dateTime,
      });
    }
  });
  return { today, events: out };
}
