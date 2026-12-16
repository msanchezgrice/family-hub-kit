// POST /api/desk { mode, question, image, history } -> { say, points: [{ x, y, label }] }
// POST /api/desk { surface: 'projector', mode, question, image, history } -> { say, marks: [...] }
//   (projector surface: see lib/desk-projector.js; the phone contract below is unchanged)
// POST /api/desk { surface: 'projector', intent: 'locate', mode, image, targets: [{ what, style, label }], hint: { text, near } | null }
//   -> { marks: [...], found: [{ what, found, reason }], hint: 'placed' | 'not placed' | null }   (live tutor tools)
// Desk helper: one still frame from the phone/iPad camera + a spoken question go to Claude,
// which answers in a few spoken sentences and names up to 4 spots in the image to point at.
// x/y in the response are fractions 0..1 of the image that was sent.
// Privacy: images and questions are never logged or stored; we log mode, latency, tokens, point count.
import Anthropic from '@anthropic-ai/sdk';
import { isAuthed, sessionEmail } from '../lib/auth.js';
import { hit } from '../lib/ratelimit.js';
import { handleProjector, handleLocate, LIMITS as PROJ, LOCATE } from '../lib/desk-projector.js';
import { household, feature, deskAgeText, secret } from '../lib/household.js';

// A fast model for voice latency (household desk.phone_model). Override with DESK_MODEL.
const MODEL = () => process.env.DESK_MODEL || household().desk.phone_model;
// Models that accept the server-side refusal fallback (beta). Others are called without it.
const FALLBACK_OK = /^claude-(sonnet-5-5|opus-5-5|opus-5|fable-5(-\d)?)$/;
const MODES = () => new Set(household().desk.modes || ['homework']);
const MAX_Q = 500, MAX_HIST = 4, MAX_IMG_BYTES = 1.5 * 1024 * 1024, MAX_POINTS = 4, MAX_LABEL = 24;
const TIMEOUT_MS = 25_000;
const KID_ERR = 'Hmm, my brain got stuck for a second. Can you ask me again?';

// Structured output schema. Kept plain on purpose: structured outputs reject numeric /
// length / array-size constraints, so the limits live in descriptions and are enforced below.
const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['say', 'points'],
  properties: {
    say: { type: 'string', description: 'What to say out loud to the kid: at most 3 short spoken sentences. No markdown, no lists, no LaTeX or symbols; say math the way a person speaks it ("seven times three").' },
    points: {
      type: 'array',
      description: 'Up to 4 spots in the image the answer refers to, in the order you mention them. Empty if nothing specific to point at.',
      items: {
        type: 'object', additionalProperties: false, required: ['x', 'y', 'label'],
        properties: {
          x: { type: 'number', description: 'Horizontal pixel coordinate in the image as sent (0 = left edge).' },
          y: { type: 'number', description: 'Vertical pixel coordinate in the image as sent (0 = top edge).' },
          label: { type: 'string', description: 'Very short tag shown next to the pointer, at most 24 characters, e.g. "carry the 1" or "pad R3".' },
        },
      },
    },
  },
};

const COMMON = () => `You are the Desk helper on a family's phone or tablet. The camera looks at a kid's desk; you get one still photo plus what the kid just said (from speech recognition, so expect small mistakes). Your reply is read aloud and up to 4 glowing pointers are drawn on the photo at the pixel coordinates you give.
Rules for every reply:
- Talk to a kid: warm, plain words, at most 3 short sentences. No markdown, lists, emoji, LaTeX or math symbols; say numbers and operations in words the way you'd speak them.
- Point only at things you can actually see in this photo, using exact pixel coordinates in the image as sent (origin top left). Put each point right on the thing (the digit, the pad, the leg), not near it. Mention pointed things in the same order as the points. Use no points if nothing specific needs pointing at.
- If the photo is too blurry, too dark, cut off, or doesn't show the work, say so kindly, tell them how to fix it (hold still, more light, move the page into view) and return no points.
- If a person or a face is in the photo, ignore them: never point at or comment on a person or a face.
- Stay on the desk task. If asked something unrelated or unsafe, gently steer back.`;

const system = (mode) => ({
  homework: `${COMMON()}
Mode: Homework. You are a patient tutor for kids ${deskAgeText()}.
- Work out where they are in the problem and point at the exact digit, number or step to look at next.
- Give a hint, then ask exactly one guiding question. Do not hand over the final answer.
- Only give the final answer if the kid clearly says they already tried and asks for the answer; even then, point at where it goes and explain the last step briefly.
- If they got something right, say so specifically. If there's a mistake, point at it and ask them to check it instead of fixing it for them.`,
  soldering: `${COMMON()}
Mode: Soldering. You are a calm, safety-first soldering coach for a kid working with an adult nearby.
- Safety first when it matters: the iron is very hot (hold it by the handle, put it back in its stand), solder smoke should blow away from the face (fan or open window), wear eye protection, wash hands after handling solder.
- Give one step at a time and point at the exact pad, leg or joint for that step.
- Look at visible joints: call out cold joints (dull, lumpy, balled up), bridges (solder connecting two pads), too little solder, or legs that still need trimming, and point at them.
- If the iron is on and nobody is holding it safely, or something looks dangerous, say that first.`,
}[mode]);

const clean = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

// Width/height from a baseline or progressive JPEG (SOFn marker). Returns null if not a JPEG.
export function jpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xFF) { i++; continue; }
    const m = buf[i + 1];
    if (m === 0xFF) { i++; continue; }
    if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
      return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

// Validates the request body. Returns { error } or the cleaned fields.
export function parseBody(raw) {
  let body = raw;
  if (typeof body === 'string') { try { body = JSON.parse(body || '{}'); } catch { return { error: 'Bad request.' }; } }
  body = body || {};
  const mode = body.mode;
  if (!MODES().has(mode)) return { error: 'Pick a mode first.' };
  if (body.intent === 'locate') return parseLocate(body, mode);
  if (typeof body.question !== 'string' || !body.question.trim()) return { error: 'Ask a question first.' };
  if (body.question.length > MAX_Q) return { error: 'That question is too long. Try a shorter one.' };
  if (body.surface != null && body.surface !== 'phone' && body.surface !== 'projector') return { error: 'Bad request.' };
  const surface = body.surface === 'projector' ? 'projector' : 'phone';
  const maxBytes = surface === 'projector' ? PROJ.MAX_IMG_BYTES : MAX_IMG_BYTES;
  if (typeof body.image !== 'string') return { error: 'No picture came through. Try again.' };
  const b64 = body.image.replace(/^data:image\/jpeg;base64,/, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length > Math.ceil(maxBytes / 3) * 4 + 4) return { error: 'That picture is too big or not a JPEG.' };
  const bytes = Buffer.from(b64, 'base64');
  const size = bytes.length <= maxBytes ? jpegSize(bytes) : null;
  if (!size || !size.w || !size.h) return { error: 'That picture is too big or not a JPEG.' };
  if (surface === 'projector' && Math.max(size.w, size.h) > PROJ.MAX_SIDE) return { error: 'That picture is too big or not a JPEG.' };
  if (body.history != null && !Array.isArray(body.history)) return { error: 'Bad request.' };
  const history = (body.history || []).slice(-MAX_HIST)
    .filter((t) => t && typeof t.q === 'string' && typeof t.a === 'string' && t.q.trim() && t.a.trim())
    .map((t) => ({ q: clean(t.q, MAX_Q), a: clean(t.a, 600) }));
  return { mode, surface, question: clean(body.question, MAX_Q), b64, w: size.w, h: size.h, history };
}

// Locate requests (projector only): image limits as for the projector ask; targets and hint validated here.
export function parseLocate(body, mode) {
  if (body.surface !== 'projector') return { error: 'Bad request.' };
  if (typeof body.image !== 'string') return { error: 'No picture came through. Try again.' };
  const b64 = body.image.replace(/^data:image\/jpeg;base64,/, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length > Math.ceil(PROJ.MAX_IMG_BYTES / 3) * 4 + 4) return { error: 'That picture is too big or not a JPEG.' };
  const bytes = Buffer.from(b64, 'base64');
  const size = bytes.length <= PROJ.MAX_IMG_BYTES ? jpegSize(bytes) : null;
  if (!size || !size.w || !size.h || Math.max(size.w, size.h) > PROJ.MAX_SIDE) return { error: 'That picture is too big or not a JPEG.' };
  const ts = body.targets;
  if (!Array.isArray(ts) || ts.length < 1 || ts.length > LOCATE.MAX_TARGETS) return { error: 'Bad targets.' };
  const styles = [...LOCATE.STYLES, ...LOCATE.SHAPES];
  const targets = [];
  for (const t of ts) {
    if (!t || typeof t.what !== 'string' || !t.what.trim() || t.what.length > LOCATE.MAX_WHAT) return { error: 'Bad targets.' };
    if (!styles.includes(t.style)) return { error: 'Bad targets.' };
    if (t.label != null && typeof t.label !== 'string') return { error: 'Bad targets.' };
    targets.push({ what: clean(t.what, LOCATE.MAX_WHAT), style: t.style, label: clean(t.label, MAX_LABEL) });
  }
  let hint = null;
  if (body.hint != null) {
    const h = body.hint;
    if (typeof h !== 'object' || typeof h.text !== 'string' || typeof h.near !== 'string' || !h.text.trim() || !h.near.trim()
      || h.text.length > LOCATE.MAX_HINT || h.near.length > LOCATE.MAX_WHAT) return { error: 'Bad hint.' };
    hint = { text: clean(h.text, LOCATE.MAX_HINT), near: clean(h.near, LOCATE.MAX_WHAT) };
  }
  return { intent: 'locate', mode, surface: 'projector', b64, w: size.w, h: size.h, targets, hint };
}

// Pixel points -> clamped 0..1 fractions; drops anything malformed or far outside the image.
export function toFractions(points, w, h) {
  if (!Array.isArray(points)) return [];
  const out = [];
  for (const p of points) {
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    if (p.x < -0.05 * w || p.x > 1.05 * w || p.y < -0.05 * h || p.y > 1.05 * h) continue;
    const c = (v) => Math.round(Math.min(1, Math.max(0, v)) * 10000) / 10000;
    out.push({ x: c(p.x / w), y: c(p.y / h), label: clean(p.label, MAX_LABEL) });
    if (out.length === MAX_POINTS) break;
  }
  return out;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!isAuthed(req)) return res.status(401).json({ needPassword: true });
  if (!feature('desk') && !feature('projector')) return res.status(404).json({ error: 'The desk helper is turned off.' });
  if (req.method === 'GET') return res.status(204).end();   // signed-in probe used by /desk on load
  if (req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); return res.status(405).end(); }
  const v = parseBody(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  const [bucket, limit] = v.intent === 'locate' ? ['desk-locate', 400] : ['desk', 150];
  if (!(await hit(bucket, sessionEmail(req), limit, 3600))) {
    return res.status(429).json({ error: "Wow, lots of questions! Let's take a short break and try again in a little while." });
  }
  if (!secret('ANTHROPIC_API_KEY')) return res.status(503).json({ error: 'The desk helper needs a Claude API key (ANTHROPIC_API_KEY) in the app settings.' });
  if (v.intent === 'locate') return handleLocate(req, res, v, { kidErr: KID_ERR });
  if (v.surface === 'projector') return handleProjector(req, res, v, { kidErr: KID_ERR });

  const messages = [];
  for (const t of v.history) messages.push({ role: 'user', content: t.q }, { role: 'assistant', content: t.a });
  messages.push({ role: 'user', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: v.b64 } },
    { type: 'text', text: `Photo size: ${v.w} x ${v.h} pixels (give point coordinates in these pixels).\nThe kid says: "${v.question}"` },
  ] });

  const params = {
    model: MODEL(), max_tokens: 1500, system: system(v.mode), messages,
    // Thinking stays at the model default (adaptive) but low effort skips it on most simple turns.
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
  };
  const useFallback = FALLBACK_OK.test(MODEL());
  const t0 = Date.now();
  const client = new Anthropic();
  try {
    const opts = { signal: AbortSignal.timeout(TIMEOUT_MS), maxRetries: 1 };
    const r = useFallback
      ? await client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, opts)
      : await client.messages.create(params, opts);
    const log = { desk: { mode: v.mode, model: r.model, ms: Date.now() - t0, in: r.usage?.input_tokens, out: r.usage?.output_tokens, stop: r.stop_reason } };
    if (r.stop_reason === 'refusal') {
      console.log(JSON.stringify({ ...log, desk: { ...log.desk, points: 0 } }));
      return res.status(200).json({ say: "I can't help with that one. Let's get back to the desk. What are you working on?", points: [] });
    }
    const text = r.content.filter((b) => b.type === 'text').map((b) => b.text).pop() || '';
    let out;
    try { out = JSON.parse(text); } catch { out = null; }
    if (!out || typeof out.say !== 'string' || !out.say.trim()) {
      console.log(JSON.stringify({ ...log, desk: { ...log.desk, points: 0, bad: true } }));
      return res.status(502).json({ error: KID_ERR });
    }
    const points = toFractions(out.points, v.w, v.h);
    console.log(JSON.stringify({ ...log, desk: { ...log.desk, points: points.length } }));
    return res.status(200).json({ say: clean(out.say, 600), points });
  } catch (e) {
    console.error('desk', JSON.stringify({ mode: v.mode, ms: Date.now() - t0, err: e?.name, status: e?.status }));
    if (e instanceof Anthropic.AuthenticationError) return res.status(503).json({ error: 'The Claude API key was rejected.' });
    if (e instanceof Anthropic.RateLimitError) return res.status(429).json({ error: "I'm a little busy. Try again in a moment!" });
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || e instanceof Anthropic.APIUserAbortError || e instanceof Anthropic.APIConnectionTimeoutError) {
      return res.status(504).json({ error: 'That took too long. Try asking again.' });
    }
    return res.status(502).json({ error: KID_ERR });
  }
}
