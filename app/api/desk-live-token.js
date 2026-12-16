// POST /api/desk-live-token { mode, usedMs, attempt } -> { token, model, expiresAt, newSessionBy, wsUrl, attempt, models, capMin, usedMin }
// POST /api/desk-live-token { op: 'usage', usedMs } -> { usedMin, capMin }      (end-of-session report, no token)
// Mints a short-lived Gemini Live EPHEMERAL token for the projector page (lib/desk-live.js). The real
// GEMINI_API_KEY stays here. `attempt` picks the model: 0 = newest (DESK_LIVE_MODEL or gemini-4-live), then
// fallbacks; the page moves to the next attempt if a model refuses the session.
// Daily cap: the page reports its locally counted active milliseconds for today; the household's minutes
// are kept (max of reports) in the private Blob store and minting stops at DESK_LIVE_DAILY_MIN (default 120).
// Privacy: no audio, images or transcripts pass through here; we log model, status and latency only.
import { isAuthed, sessionEmail } from '../lib/auth.js';
import { hit } from '../lib/ratelimit.js';
import { secret, feature } from '../lib/household.js';
import { mintToken, liveModels, LIVE_WS, MODES, DAILY_MIN, MAX_MINTS_PER_DAY, dayKey, readDay, writeDay } from '../lib/desk-live.js';

export default async function handler(req, res, deps = {}) {
  res.setHeader('Cache-Control', 'no-store');
  if (!isAuthed(req)) return res.status(401).json({ needPassword: true });
  if (!feature('projector')) return res.status(404).json({ error: 'The projector is turned off.' });
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).end(); }
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body || '{}'); } catch { return res.status(400).json({ error: 'Bad request.' }); } }
  body = body || {};
  const usedMs = Number(body.usedMs);
  const reportedMin = Number.isFinite(usedMs) && usedMs > 0 ? Math.min(24 * 60, usedMs / 60e3) : 0;
  if (!(await (deps.hit || hit)('desk-live', sessionEmail(req), 120, 3600))) return res.status(429).json({ error: 'Too many live sessions. Try again soon.' });

  const day = dayKey(deps.now ? deps.now() : Date.now());
  const rec = await readDay(day, deps.store);
  const usedMin = Math.max(rec.min, reportedMin);
  const capMin = DAILY_MIN();
  if (body.op === 'usage') {
    if (usedMin > rec.min) await writeDay(day, { ...rec, min: usedMin }, deps.store);
    return res.status(200).json({ usedMin: Math.round(usedMin * 10) / 10, capMin });
  }
  const mode = MODES.includes(body.mode) ? body.mode : 'homework';
  if (usedMin >= capMin) return res.status(429).json({ error: "That's all the live help for today.", capped: true, usedMin, capMin });
  if (rec.mints >= MAX_MINTS_PER_DAY) return res.status(429).json({ error: 'Too many live sessions today.', capped: true, usedMin, capMin });
  const key = deps.key !== undefined ? deps.key : secret('GEMINI_API_KEY');
  if (!key) return res.status(503).json({ error: 'The live helper needs GEMINI_API_KEY in the app settings.' });
  const models = liveModels();
  const attempt = Number.isInteger(body.attempt) ? body.attempt : 0;
  if (attempt < 0 || attempt >= models.length) return res.status(400).json({ error: 'No more live models to try.', exhausted: true });

  const model = models[attempt], t0 = Date.now();
  try {
    const tok = await mintToken({ key, model, mode, fetchImpl: deps.fetch || fetch });
    await writeDay(day, { min: usedMin, mints: rec.mints + 1 }, deps.store);
    console.log(JSON.stringify({ deskLive: { model, attempt, ms: Date.now() - t0, usedMin: Math.round(usedMin) } }));
    return res.status(200).json({ token: tok.token, model, expiresAt: tok.expiresAt, newSessionBy: tok.newSessionBy, wsUrl: LIVE_WS, attempt, models: models.length, capMin, usedMin: Math.round(usedMin * 10) / 10 });
  } catch (e) {
    console.error('desk-live-token', JSON.stringify({ model, attempt, ms: Date.now() - t0, err: e?.name, status: e?.status }));
    if (e?.status === 400 || e?.status === 404) return res.status(502).json({ error: 'That live model is not available.', tryNext: attempt + 1 < models.length });
    if (e?.status === 401 || e?.status === 403) return res.status(503).json({ error: 'The Gemini API key was rejected.' });
    if (e?.status === 429) return res.status(429).json({ error: 'The live helper is busy. Try again in a moment.' });
    return res.status(502).json({ error: "I couldn't start the live helper.", tryNext: attempt + 1 < models.length });
  }
}
