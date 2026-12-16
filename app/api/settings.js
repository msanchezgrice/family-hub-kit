// GET / POST editable settings (signed in)
import { isAuthed } from '../lib/auth.js';
import { getSettings, saveSettings } from '../lib/settings.js';

export default async function handler(req, res) {
  if (!isAuthed(req)) return res.status(401).json({ needPassword: true });
  try {
    if (req.method === 'GET') return res.status(200).json(await getSettings());
    if (req.method === 'POST') {
      const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      return res.status(200).json(await saveSettings(b));
    }
    res.setHeader('Allow', 'GET, POST'); return res.status(405).end();
  } catch (e) {
    console.error("settings", e?.message);
    return res.status(502).json({ error: 'Could not save settings.' });
  }
}
