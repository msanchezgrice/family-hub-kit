// GET /api/dash -> everything the Week view shows (signed in).
import { isAuthed } from '../lib/auth.js';
import { addDays, localParts, nextMonday, weekUrl, mondayOf } from '../lib/google.js';
import { upcoming } from '../lib/calendar.js';
import { listTodos } from '../lib/tasks.js';
import { getSettings } from '../lib/settings.js';
import { feature, secret } from '../lib/household.js';

export default async function handler(req, res) {
  if (!isAuthed(req)) return res.status(401).json({ needPassword: true });
  try {
    const now = localParts();
    const [cal, todos, settings] = await Promise.all([upcoming(7), listTodos().catch((e) => ({ error: String(e.message) })), getSettings()]);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      ...cal, todos, settings,
      links: { thisWeek: weekUrl(mondayOf(now.date)), nextWeek: weekUrl(nextMonday(now.date)) },
      chat: feature('chat') && !!secret('ANTHROPIC_API_KEY'),
      tomorrow: addDays(now.date, 1),
    });
  } catch (e) {
    console.error('dash', e);
    return res.status(502).json({ error: 'Could not reach Google. Try again in a minute.' });
  }
}
