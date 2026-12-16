// GET  /api/week?w=YYYY-MM-DD&s=<sig>  -> { week, days, plan, settings, people, schoolDays }
// POST /api/week?w=...&s=...  body { slots, noschool, date } -> saves to the household calendar
import { checkSig } from '../lib/google.js';
import { loadPlan, savePlan, weekOverview, schoolDays } from '../lib/week.js';
import { isAuthed } from '../lib/auth.js';
import { getSettings } from '../lib/settings.js';
import { parentNames, feature } from '../lib/household.js';

export default async function handler(req, res) {
  if (!isAuthed(req)) return res.status(401).json({ error: 'sign in', needPassword: true });
  if (!feature('planner')) return res.status(404).json({ error: 'The planner is turned off.' });
  const url = new URL(req.url, 'http://x');
  const week = url.searchParams.get('w'), sig = url.searchParams.get('s');
  if (!checkSig(week, sig)) return res.status(403).json({ error: 'This link is not valid.' });
  try {
    if (req.method === 'GET') {
      const [days, plan, settings] = await Promise.all([weekOverview(week), loadPlan(week), getSettings()]);
      return res.status(200).json({ week, days, plan, settings, people: parentNames(), schoolDays: schoolDays() });
    }
    if (req.method === 'POST') {
      let body;
      try { body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); } catch { return res.status(400).json({ error: 'Bad request.' }); }
      const plan = await savePlan(week, body);
      return res.status(200).json({ ok: true, plan });
    }
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).end();
  } catch (e) {
    console.error('week api', e?.message);
    return res.status(502).json({ error: 'Could not reach Google Calendar. Try again in a minute.' });
  }
}
