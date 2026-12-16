// POST /api/desk-tts { text } -> audio/mpeg
// Text-to-speech fallback for the projector desk helper when the browser has no speechSynthesis voices
// (common on Raspberry Pi Chromium). Vercel AI Gateway speech model (same auth as lib/analyst.js).
// Privacy: the text and audio are never logged or stored; we log length, latency and status only.
import { experimental_generateSpeech as generateSpeech } from 'ai';
import { isAuthed, sessionEmail } from '../lib/auth.js';
import { hit } from '../lib/ratelimit.js';
import { household } from '../lib/household.js';

const MODEL = () => process.env.DESK_TTS_MODEL || household().desk.tts_model;
const VOICE = () => process.env.DESK_TTS_VOICE || household().desk.tts_voice;
const MAX_TEXT = 400;
const GW = () => (household().desk.audio_zero_data_retention === false ? {} : { gateway: { zeroDataRetention: true } });

export function parseText(raw) {
  let body = raw;
  if (typeof body === 'string') { try { body = JSON.parse(body || '{}'); } catch { return { error: 'Bad request.' }; } }
  const text = typeof body?.text === 'string' ? body.text.replace(/\s+/g, ' ').trim() : '';
  if (!text) return { error: 'Nothing to say.' };
  if (text.length > MAX_TEXT) return { error: 'That is too long to read out.' };
  return { text };
}

export default async function handler(req, res, deps = { generateSpeech }) {
  res.setHeader('Cache-Control', 'no-store');
  if (!isAuthed(req)) return res.status(401).json({ needPassword: true });
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).end(); }
  const v = parseText(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  if (!(await hit('desk-tts', sessionEmail(req), 300, 3600))) return res.status(429).json({ error: 'Too many requests. Try again soon.' });
  const t0 = Date.now();
  try {
    const r = await deps.generateSpeech({ model: MODEL(), text: v.text, voice: VOICE(), outputFormat: 'mp3', providerOptions: GW(), abortSignal: AbortSignal.timeout(20000), maxRetries: 1 });
    const buf = Buffer.from(r.audio.uint8Array);
    console.log(JSON.stringify({ deskTts: { model: MODEL(), chars: v.text.length, bytes: buf.length, ms: Date.now() - t0 } }));
    res.setHeader('Content-Type', r.audio.mediaType || 'audio/mpeg');
    return res.status(200).send(buf);
  } catch (e) {
    console.error('desk-tts', JSON.stringify({ model: MODEL(), ms: Date.now() - t0, err: e?.name, status: e?.statusCode || e?.status }));
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return res.status(504).json({ error: 'That took too long.' });
    return res.status(502).json({ error: 'Speech is not available right now.' });
  }
}
