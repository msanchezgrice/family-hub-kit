// POST /api/desk-stt { audio: base64, mime } -> { text }
// Speech-to-text fallback for the projector desk helper on browsers without SpeechRecognition
// (e.g. Chromium on a Raspberry Pi). Goes through the Vercel AI Gateway (same auth as lib/analyst.js:
// OIDC on Vercel, AI_GATEWAY_API_KEY elsewhere) with a transcription model. No new vendor keys.
// Privacy: audio and transcripts are never logged or stored; we log size, latency and status only.
import { experimental_transcribe as transcribe } from 'ai';
import { isAuthed, sessionEmail } from '../lib/auth.js';
import { hit } from '../lib/ratelimit.js';
import { household } from '../lib/household.js';

const MODEL = () => process.env.DESK_STT_MODEL || household().desk.stt_model;
const MAX_BYTES = 2 * 1024 * 1024;
const MIMES = /^audio\/(webm|ogg|mp4|mpeg|wav|x-m4a|aac)(;.*)?$/;
// Ask the gateway to route only to zero-data-retention providers (kids' voices). desk.audio_zero_data_retention: false relaxes it.
const GW = () => (household().desk.audio_zero_data_retention === false ? {} : { gateway: { zeroDataRetention: true } });

export function parseAudio(raw) {
  let body = raw;
  if (typeof body === 'string') { try { body = JSON.parse(body || '{}'); } catch { return { error: 'Bad request.' }; } }
  body = body || {};
  const mime = String(body.mime || '').toLowerCase();
  if (!MIMES.test(mime)) return { error: 'Unsupported audio type.' };
  if (typeof body.audio !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(body.audio) || body.audio.length > Math.ceil(MAX_BYTES / 3) * 4 + 4) {
    return { error: 'That recording is too long or not audio.' };
  }
  const bytes = Buffer.from(body.audio, 'base64');
  if (bytes.length < 200 || bytes.length > MAX_BYTES) return { error: 'That recording is too long or not audio.' };
  const seconds = Number(body.seconds);
  if (Number.isFinite(seconds) && seconds > 31) return { error: 'That recording is too long. Keep it under 30 seconds.' };
  return { bytes, mime: mime.split(';')[0] };
}

export default async function handler(req, res, deps = { transcribe }) {
  res.setHeader('Cache-Control', 'no-store');
  if (!isAuthed(req)) return res.status(401).json({ needPassword: true });
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).end(); }
  const v = parseAudio(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  if (!(await hit('desk-stt', sessionEmail(req), 300, 3600))) return res.status(429).json({ error: 'Lots of talking! Take a short break and try again.' });
  const t0 = Date.now();
  try {
    const r = await deps.transcribe({ model: MODEL(), audio: v.bytes, providerOptions: GW(), abortSignal: AbortSignal.timeout(20000), maxRetries: 1 });
    const text = String(r.text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    console.log(JSON.stringify({ deskStt: { model: MODEL(), bytes: v.bytes.length, ms: Date.now() - t0, chars: text.length } }));
    return res.status(200).json({ text });
  } catch (e) {
    console.error('desk-stt', JSON.stringify({ model: MODEL(), ms: Date.now() - t0, err: e?.name, status: e?.statusCode || e?.status }));
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return res.status(504).json({ error: 'That took too long. Try again.' });
    return res.status(502).json({ error: "I couldn't make out what you said. Try again." });
  }
}
