// Weekly planning email. Vercel cron calls this (GET, Bearer CRON_SECRET).
// weekly_email.cron = "daily" (default, works on Vercel Hobby): app/vercel.json runs it once a day; it sends the
//   plan email on weekly_email.day and, if reminder_hour is set and answers are still missing, a reminder the
//   next day. The send time is the cron's UTC time (set it to roughly the household's morning).
// weekly_email.cron = "hourly" (Vercel Pro): set the schedule to "0 * * * *"; it then sends at the household's
//   local send_hour on `day` and reminder_hour the same day, following daylight-saving changes in any time zone.
// Manual test: GET /api/cron/weekly?force=1&only=me   (sends to the first recipient only)
// Reminder:    add &reminder=1
// Check:       ?check=1 -> {emailEnabled, recipientCount, day, sendHour, reminderHour, now}; sends nothing
import { localParts, nextMonday, sendMail } from '../../lib/google.js';
import { loadPlan, weekOverview, missing } from '../../lib/week.js';
import { weeklyEmail } from '../../lib/email.js';
import { getSettings } from '../../lib/settings.js';
import { household, feature, secret } from '../../lib/household.js';

// Pure: what (if anything) should run at this local time. Exported for tests.
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const nextDay = (d) => DAYS[(DAYS.indexOf(d) + 1) % 7];

export function due(now, cfg) {
  if ((cfg.cron || 'daily') !== 'hourly') {
    if (now.weekday === cfg.day) return 'email';
    if (cfg.reminder_hour != null && now.weekday === nextDay(cfg.day)) return 'reminder';
    return null;
  }
  if (now.weekday !== cfg.day) return null;
  if (now.hour === cfg.send_hour) return 'email';
  if (cfg.reminder_hour != null && now.hour === cfg.reminder_hour) return 'reminder';
  return null;
}

export default async function handler(req, res) {
  const want = secret('CRON_SECRET');
  if (!want || req.headers.authorization !== `Bearer ${want}`) return res.status(401).end();
  const q = new URL(req.url, 'http://x').searchParams;
  const cfg = household().weekly_email, now = localParts();
  if (q.get('check') === '1') {
    try {
      const settings = await getSettings();
      return res.status(200).json({ emailEnabled: !!settings.emailEnabled && feature('weekly_email'), recipientCount: (settings.recipients || []).length,
        cron: cfg.cron || 'daily', day: cfg.day, sendHour: cfg.send_hour, reminderHour: cfg.reminder_hour, now });
    } catch (e) { return res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  }
  const force = q.get('force') === '1';
  const kind = force ? (q.get('reminder') === '1' ? 'reminder' : 'email') : due(now, cfg);
  if (!kind) return res.status(200).json({ skipped: 'not the configured day/hour', now });
  if (!feature('weekly_email') && !force) return res.status(200).json({ skipped: 'weekly_email feature off' });
  const reminder = kind === 'reminder';
  const week = q.get('week') || nextMonday(now.date);
  try {
    const settings = await getSettings();
    if (!force && !settings.emailEnabled) return res.status(200).json({ skipped: 'email turned off in settings' });
    const plan = await loadPlan(week);
    if (reminder && missing(week, plan).length === 0) return res.status(200).json({ skipped: 'all answered', week });
    const days = await weekOverview(week);
    const mail = weeklyEmail(week, days, plan, { reminder, settings });
    const recipients = settings.recipients?.length ? settings.recipients : cfg.recipients;
    const to = q.get('only') === 'me' ? recipients.slice(0, 1) : recipients;
    if (!to.length) return res.status(200).json({ skipped: 'no recipients' });
    const sent = await sendMail({ to, ...mail });
    console.log('weekly sent', { week, reminder, to: to.length, via: sent?.via || 'gmail' });
    return res.status(200).json({ sent: true, week, reminder, recipients: to.length });
  } catch (e) {
    console.error('weekly email failed', e?.message);
    return res.status(500).json({ error: String(e.message || e).slice(0, 300) });
  }
}
