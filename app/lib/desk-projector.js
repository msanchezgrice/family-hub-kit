// Projector surface for the Desk helper (POST /api/desk with surface: 'projector').
// A projector shines down on the desk; a webcam looks down too. One full-resolution still + the kid's
// question go to Claude, which answers out loud and returns "marks" (rings, arrows, boxes, underlines,
// handwritten hints, freehand strokes) in PIXELS of the image as sent. The page maps them through its
// camera->projector homography and draws them on the paper.
//
// Accuracy (the #1 goal) comes from two passes:
//   1. A strong model (Opus 5.5, effort medium) reads the whole page and places the marks.
//   2. For every mark that targets one spot (ring, arrow tip, underline, box) we crop the ORIGINAL image
//      around it server-side (pure-JS JPEG decode with jpeg-js, no native deps), enlarge the crop up to 2x,
//      and send all crops plus the full photo in ONE fast call (Sonnet 5.5, effort low) that returns the
//      precise position inside each crop. Results are mapped back to full-image pixels.
//   Refinement is skipped when pass 1 was slow, and any refinement failure falls back to pass 1.
// Images are sent at <= 2048 px long side, which is inside the model's no-resize limit (2576 px edge,
// 4784 visual tokens), so returned pixel coordinates are in the image as sent with no rescaling.
// Privacy: images, questions and answers are never logged or stored.
import Anthropic from '@anthropic-ai/sdk';
import jpeg from 'jpeg-js';
import { household, deskAgeText } from './household.js';

export const PROJ_MODEL = () => process.env.DESK_PROJECTOR_MODEL || household().desk.projector_model;
export const REFINE_MODEL = () => process.env.DESK_REFINE_MODEL || household().desk.refine_model;
const FALLBACK_OK = /^claude-(sonnet-5-5|opus-5-5|opus-5|fable-5(-\d)?)$/;

export const LIMITS = {
  MAX_IMG_BYTES: 3 * 1024 * 1024, MAX_SIDE: 2048, MAX_MARKS: 6, MAX_TEXT: 40, MAX_LABEL: 24, MAX_PATH: 40,
};
const TYPES = ['ring', 'arrow', 'box', 'underline', 'text', 'path'];
const SIZES = ['small', 'medium', 'large'];
const REFINABLE = new Set(['ring', 'arrow', 'box', 'underline']);

// Time budget (Vercel maxDuration for this route is 60 s).
export const TIMING = {
  PASS1_MS: 42_000,          // pass-1 abort
  REFINE_SKIP_AFTER_MS: 30_000, // pass 1 took longer than this -> no refinement
  DEADLINE_MS: 52_000,       // refinement must finish by this point after the request started
  REFINE_MAX_MS: 18_000,
};
const CROP_MIN = 384, CROP_OUT = 768, CROP_MAX_UP = 2;

const clean = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const nul = (schema) => ({ anyOf: [schema, { type: 'null' }] });

// ------------------------------------------------------------------ pass-1 schema + prompt
// Plain schema: structured outputs reject numeric / length / array-size constraints, so limits live in
// descriptions and are enforced in validateMarks(). additionalProperties:false objects list every
// property as required; optional fields are required-but-nullable.
const POINT = { type: 'object', additionalProperties: false, required: ['x', 'y'], properties: { x: { type: 'number' }, y: { type: 'number' } } };
export const PROJ_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['say', 'marks'],
  properties: {
    say: { type: 'string', description: 'What to say out loud: at most 3 short spoken sentences, no markdown or symbols, numbers said the way a person speaks them.' },
    marks: {
      type: 'array',
      description: 'Up to 6 marks to project onto the desk, most important first. Coordinates are PIXELS in the photo as sent (origin top left). Empty if nothing to mark.',
      items: {
        type: 'object', additionalProperties: false,
        required: ['type', 'x', 'y', 'w', 'h', 'text', 'label', 'size', 'points'],
        properties: {
          type: { type: 'string', enum: TYPES },
          x: nul({ type: 'number' }), y: nul({ type: 'number' }),
          w: nul({ type: 'number' }), h: nul({ type: 'number' }),
          text: nul({ type: 'string' }),
          label: nul({ type: 'string' }),
          size: nul({ type: 'string', enum: SIZES }),
          points: nul({ type: 'array', items: POINT }),
        },
      },
    },
  },
};

const MARK_GUIDE = `Marks (all coordinates in pixels of the photo as sent; set fields a type does not use to null):
- ring: x,y = the exact centre of the one thing to look at (a digit, a sign, an answer box, a pad). label = optional tag up to 24 characters.
- arrow: x,y = the arrow TIP, touching the thing. points = optional single point [{x,y}] where the tail starts, in empty paper. label optional.
- box: x,y = top-left corner, w,h = width and height of a rectangle that tightly encloses one step, row or region. label optional.
- underline: x,y = left end of the line just under the written thing, w = its length in pixels (horizontal in the photo).
- text: a short written hint (up to 40 characters, e.g. "7 x 3 = ?") in the handwriting font. x,y = where the text starts (left edge, vertical middle). size = small, medium or large. Put it on BLANK paper close to the work it belongs to, never over writing.
- path: a freehand stroke: points = 2 to 40 points along it (e.g. a little carry line, a check mark). label optional.
Use at most 6 marks; usually 1 to 3 is best. Prefer one precise ring or box on the exact spot over several vague ones.`;

const PROJ_COMMON = `You are the Desk helper. A projector shines down onto a kid's desk and a camera looks down at it. You get one photo from that camera plus what the kid just said (from speech recognition, so expect small mistakes). Your words are read aloud, and the marks you return are drawn with light right onto the paper, so a mark in the wrong place points at the wrong thing.
Rules for every reply:
- Talk to a kid: warm, plain words, at most 3 short spoken sentences. No markdown, lists, emoji, LaTeX or math symbols; say numbers and operations in words.
- Look carefully. Read the handwriting and printed text, and find the exact spot before you place a mark. Coordinates must be on the thing itself (the digit, the sign, the step), measured in pixels in the photo as sent; double-check them against what is around that spot.
- The photo is taken from above, so the paper can be rotated in the photo. Still give coordinates in the photo's own pixels. Put text hints near the work they belong to, on blank paper.
- Mark only things you can actually see. Never mark or talk about a person, a hand or a face; avoid marks on hands.
- If the paper is not visible, too blurry, too dark or cut off, say so kindly, say how to fix it (move the page under the light, hold still, more light) and return no marks.
- Stay on the desk task. If asked something unrelated or unsafe, gently steer back.
${MARK_GUIDE}`;

export const projSystem = (mode) => ({
  homework: `${PROJ_COMMON}
Mode: Homework. You are a patient tutor for kids ${deskAgeText()}.
- Work out exactly where they are in the problem: which problem, which column or step.
- Point at the precise digit or step to look at next with a ring, arrow, box or underline. Optionally write one short hint with a text mark in an empty margin.
- Ask exactly one guiding question. Do not just give the final answer.
- Only give the final answer if the kid clearly says they already tried and asks for it; even then, point at where it goes and explain the last step briefly.
- If something is right, say so specifically. If there is a mistake, mark it and ask them to check it instead of fixing it.`,
  soldering: `${PROJ_COMMON}
Mode: Soldering. You are a calm, safety-first soldering coach for a kid working with an adult nearby.
- Safety first when it matters: the iron is very hot (hold it by the handle, put it back in its stand), smoke away from the face, eye protection, wash hands after handling solder.
- One step at a time: mark the exact pad, leg or joint for that step.
- Call out cold joints, bridges, too little solder or legs to trim, and mark them.
- If the iron is on and nobody is holding it safely, or something looks dangerous, say that first.`,
}[mode]);

// ------------------------------------------------------------------ validation (pixels in, pixels out)
// Drops malformed marks, clamps to the image, enforces per-type limits. Output is still in pixels.
export function validateMarks(marks, w, h) {
  if (!Array.isArray(marks)) return [];
  const out = [];
  const inside = (x, y) => x >= -0.05 * w && x <= 1.05 * w && y >= -0.05 * h && y <= 1.05 * h;
  const cx = (x) => Math.min(w, Math.max(0, x)), cy = (y) => Math.min(h, Math.max(0, y));
  for (const m of marks) {
    if (!m || typeof m !== 'object' || !TYPES.includes(m.type)) continue;
    const x = num(m.x), y = num(m.y), mw = num(m.w), mh = num(m.h);
    const label = clean(m.label, LIMITS.MAX_LABEL);
    let v = null;
    if (m.type === 'ring') {
      if (x == null || y == null || !inside(x, y)) continue;
      v = { type: 'ring', x: cx(x), y: cy(y), label };
    } else if (m.type === 'arrow') {
      if (x == null || y == null || !inside(x, y)) continue;
      v = { type: 'arrow', x: cx(x), y: cy(y), label };
      const t = Array.isArray(m.points) ? m.points[0] : null;
      if (t && num(t.x) != null && num(t.y) != null && inside(t.x, t.y) && Math.hypot(t.x - x, t.y - y) > 4) v.from = { x: cx(t.x), y: cy(t.y) };
    } else if (m.type === 'box') {
      if (x == null || y == null || mw == null || mh == null || mw <= 0 || mh <= 0) continue;
      const x0 = cx(x), y0 = cy(y), x1 = cx(x + mw), y1 = cy(y + mh);
      if (x1 - x0 < 2 || y1 - y0 < 2) continue;
      v = { type: 'box', x: x0, y: y0, w: x1 - x0, h: y1 - y0, label };
    } else if (m.type === 'underline') {
      if (x == null || y == null || mw == null || mw <= 0 || !inside(x, y)) continue;
      const x0 = cx(x), x1 = cx(x + mw);
      if (x1 - x0 < 2) continue;
      v = { type: 'underline', x: x0, y: cy(y), w: x1 - x0 };
    } else if (m.type === 'text') {
      const text = clean(m.text, LIMITS.MAX_TEXT);
      if (!text || x == null || y == null || !inside(x, y)) continue;
      v = { type: 'text', x: cx(x), y: cy(y), text, size: SIZES.includes(m.size) ? m.size : 'medium' };
    } else if (m.type === 'path') {
      const pts = (Array.isArray(m.points) ? m.points : [])
        .filter((p) => p && num(p.x) != null && num(p.y) != null && inside(p.x, p.y))
        .slice(0, LIMITS.MAX_PATH).map((p) => ({ x: cx(p.x), y: cy(p.y) }));
      if (pts.length < 2) continue;
      v = { type: 'path', points: pts, label };
    }
    if (v) out.push(v);
    if (out.length === LIMITS.MAX_MARKS) break;
  }
  return out;
}

// Pixel marks -> the response shape: every coordinate a 0..1 fraction of the image as sent.
const f4 = (v) => Math.round(Math.min(1, Math.max(0, v)) * 10000) / 10000;
export function marksToFractions(marks, w, h) {
  return marks.map((m) => {
    const o = { type: m.type };
    if (m.type === 'path') o.points = m.points.map((p) => [f4(p.x / w), f4(p.y / h)]);
    else { o.x = f4(m.x / w); o.y = f4(m.y / h); }
    if (m.w != null) o.w = f4(m.w / w);
    if (m.h != null) o.h = f4(m.h / h);
    if (m.from) o.from = [f4(m.from.x / w), f4(m.from.y / h)];
    if (m.text) o.text = m.text;
    if (m.size) o.size = m.size;
    if (m.label) o.label = m.label;
    if (m.refined != null) o.refined = m.refined;
    return o;
  });
}

// ------------------------------------------------------------------ crops (pure JS)
// Crop square around the mark, clamped inside the image. Returns {x0, y0, size, scale, outW, outH}.
export function cropRect(m, w, h) {
  let cx, cy, need;
  if (m.type === 'box') { cx = m.x + m.w / 2; cy = m.y + m.h / 2; need = 1.4 * Math.max(m.w, m.h); }
  else if (m.type === 'underline') { cx = m.x + m.w / 2; cy = m.y; need = 1.5 * m.w; }
  else { cx = m.x; cy = m.y; need = 0; }
  const size = Math.round(Math.min(Math.max(CROP_MIN, need), w, h));
  const x0 = Math.round(Math.min(Math.max(0, cx - size / 2), w - size));
  const y0 = Math.round(Math.min(Math.max(0, cy - size / 2), h - size));
  const scale = Math.min(CROP_MAX_UP, CROP_OUT / size);
  const out = Math.max(16, Math.round(size * scale));
  return { x0, y0, size, scale: out / size, outW: out, outH: out };
}

// Bilinear resample of an RGBA region -> JPEG base64.
export function cropJpeg(img, r) {
  const { width: W, height: H, data } = img;
  const out = Buffer.alloc(r.outW * r.outH * 4);
  const inv = 1 / r.scale;
  for (let oy = 0; oy < r.outH; oy++) {
    const sy = Math.min(H - 1, Math.max(0, r.y0 + (oy + 0.5) * inv - 0.5));
    const y0 = Math.floor(sy), y1 = Math.min(H - 1, y0 + 1), fy = sy - y0;
    for (let ox = 0; ox < r.outW; ox++) {
      const sx = Math.min(W - 1, Math.max(0, r.x0 + (ox + 0.5) * inv - 0.5));
      const x0 = Math.floor(sx), x1 = Math.min(W - 1, x0 + 1), fx = sx - x0;
      const a = (y0 * W + x0) * 4, b = (y0 * W + x1) * 4, c = (y1 * W + x0) * 4, d = (y1 * W + x1) * 4;
      const o = (oy * r.outW + ox) * 4;
      for (let k = 0; k < 3; k++) {
        out[o + k] = (data[a + k] * (1 - fx) + data[b + k] * fx) * (1 - fy) + (data[c + k] * (1 - fx) + data[d + k] * fx) * fy;
      }
      out[o + 3] = 255;
    }
  }
  return jpeg.encode({ data: out, width: r.outW, height: r.outH }, 90).data.toString('base64');
}

export function decodeJpeg(b64) {
  return jpeg.decode(Buffer.from(b64, 'base64'), { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 256, maxResolutionInMP: 12 });
}

// ------------------------------------------------------------------ refinement
const REFINE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['crops'],
  properties: {
    crops: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['index', 'found', 'x', 'y', 'w', 'h'],
        properties: {
          index: { type: 'integer' },
          found: { type: 'boolean', description: 'false if the target is not visible in this crop' },
          x: nul({ type: 'number' }), y: nul({ type: 'number' }), w: nul({ type: 'number' }), h: nul({ type: 'number' }),
        },
      },
    },
  },
};
const REFINE_SYSTEM = `You fix the exact position of marks that will be projected with light onto a kid's paper. A first pass already chose what to mark; you only make the position precise.
You get the full photo for context, then one enlarged crop per mark. For each crop, find the intended target and give its position in pixels OF THAT CROP (origin top left of the crop):
- ring / arrow: x,y = exact centre of the target character, sign or spot (w,h null).
- underline: x,y = left end of a line just below the target writing, w = its length (h null).
- box: x,y = top-left, w,h = size of a rectangle tightly enclosing the target, with a small margin.
Measure carefully on the crop. If the target is not in the crop, set found false and the numbers null. Return one entry per crop, using its index.`;

function describe(m, r, i) {
  const toCrop = (x, y) => `(${Math.round((x - r.x0) * r.scale)}, ${Math.round((y - r.y0) * r.scale)})`;
  const what = m.desc ? `"${m.desc}"` : m.label ? `"${m.label}"` : 'the thing the answer refers to';
  let first;
  if (m.type === 'box') first = `first-pass box top-left ${toCrop(m.x, m.y)}, size ${Math.round(m.w * r.scale)} x ${Math.round(m.h * r.scale)}`;
  else if (m.type === 'underline') first = `first-pass underline from ${toCrop(m.x, m.y)} length ${Math.round(m.w * r.scale)}`;
  else first = `first-pass ${m.type === 'arrow' ? 'arrow tip' : 'ring centre'} at ${toCrop(m.x, m.y)}`;
  return `Crop ${i}: ${m.type} on ${what}. Crop is ${r.outW} x ${r.outH} px (an enlarged view of the photo region x ${r.x0}-${r.x0 + r.size}, y ${r.y0}-${r.y0 + r.size}); ${first}.`;
}

// Applies refinement results (crop pixels) to pixel marks. Pure; exported for tests.
export function applyRefinement(marks, targets, results) {
  const byIdx = new Map();
  for (const c of Array.isArray(results) ? results : []) if (c && Number.isInteger(c.index)) byIdx.set(c.index, c);
  const out = marks.map((m) => ({ ...m }));
  let moved = 0;
  targets.forEach(({ mi, r }, i) => {
    const m = out[mi];
    const c = byIdx.get(i);
    if (!c || c.found !== true) { m.refined = false; return; }
    const x = num(c.x), y = num(c.y);
    if (x == null || y == null || x < 0 || y < 0 || x > r.outW || y > r.outH) { m.refined = false; return; }
    const px = r.x0 + x / r.scale, py = r.y0 + y / r.scale;
    if (m.type === 'ring' || m.type === 'arrow') {
      const dx = px - m.x, dy = py - m.y;
      m.x = px; m.y = py;
      if (m.from) { m.from = { x: m.from.x + dx, y: m.from.y + dy }; }
    } else if (m.type === 'underline') {
      const ww = num(c.w);
      m.x = px; m.y = py; if (ww != null && ww > 2) m.w = Math.min(ww / r.scale, r.x0 + r.size - px);
    } else if (m.type === 'box') {
      const ww = num(c.w), hh = num(c.h);
      if (ww == null || hh == null || ww < 2 || hh < 2) { m.refined = false; return; }
      m.x = px; m.y = py; m.w = Math.min(ww / r.scale, r.x0 + r.size - px); m.h = Math.min(hh / r.scale, r.y0 + r.size - py);
    }
    m.refined = true; moved++;
  });
  return { marks: out, moved };
}

async function callModel(client, params, timeoutMs) {
  const opts = { signal: AbortSignal.timeout(timeoutMs), maxRetries: 1 };
  return FALLBACK_OK.test(params.model)
    ? client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, opts)
    : client.messages.create(params, opts);
}
const textOf = (r) => r.content.filter((b) => b.type === 'text').map((b) => b.text).pop() || '';

export async function refineMarks(client, v, say, marks, budgetMs, decode = decodeJpeg) {
  const targets = [];
  marks.forEach((m, mi) => { if (REFINABLE.has(m.type)) targets.push({ mi, r: cropRect(m, v.w, v.h) }); });
  if (!targets.length) return { marks, moved: 0, n: 0 };
  const img = decode(v.b64);
  const content = [
    { type: 'text', text: `Full photo, ${v.w} x ${v.h} px, for context. The kid asked: "${v.question}". The helper answered: "${say}"` },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: v.b64 } },
  ];
  targets.forEach(({ mi, r }, i) => {
    content.push({ type: 'text', text: describe(marks[mi], r, i) });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: cropJpeg(img, r) } });
  });
  content.push({ type: 'text', text: `Return the precise position for each of the ${targets.length} crop(s), in that crop's pixels.` });
  const r = await callModel(client, {
    model: REFINE_MODEL(), max_tokens: 2000, system: REFINE_SYSTEM, messages: [{ role: 'user', content }],
    output_config: { effort: 'low', format: { type: 'json_schema', schema: REFINE_SCHEMA } },
  }, budgetMs);
  if (r.stop_reason === 'refusal') return { marks, moved: 0, n: targets.length, usage: r.usage };
  let parsed; try { parsed = JSON.parse(textOf(r)); } catch { parsed = null; }
  const res = applyRefinement(marks, targets, parsed?.crops);
  return { ...res, n: targets.length, usage: r.usage, model: r.model };
}

// ------------------------------------------------------------------ handler for the projector surface
export async function handleProjector(req, res, v, { kidErr, now = Date.now } = {}) {
  const messages = [];
  for (const t of v.history) messages.push({ role: 'user', content: t.q }, { role: 'assistant', content: t.a });
  messages.push({ role: 'user', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: v.b64 } },
    { type: 'text', text: `Photo size: ${v.w} x ${v.h} pixels (all mark coordinates in these pixels, origin top left).\nThe kid says: "${v.question}"` },
  ] });
  const t0 = now();
  const client = new Anthropic();
  const log = { surface: 'projector', mode: v.mode };
  try {
    const r = await callModel(client, {
      model: PROJ_MODEL(), max_tokens: 6000, system: projSystem(v.mode), messages,
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: PROJ_SCHEMA } },
    }, TIMING.PASS1_MS);
    const ms1 = now() - t0;
    Object.assign(log, { model: r.model, ms1, in: r.usage?.input_tokens, out: r.usage?.output_tokens, stop: r.stop_reason });
    if (r.stop_reason === 'refusal') {
      console.log(JSON.stringify({ desk: { ...log, marks: 0 } }));
      return res.status(200).json({ say: "I can't help with that one. Let's get back to the desk. What are you working on?", marks: [] });
    }
    let out; try { out = JSON.parse(textOf(r)); } catch { out = null; }
    if (!out || typeof out.say !== 'string' || !out.say.trim()) {
      console.log(JSON.stringify({ desk: { ...log, marks: 0, bad: true } }));
      return res.status(502).json({ error: kidErr });
    }
    const say = clean(out.say, 600);
    let marks = validateMarks(out.marks, v.w, v.h);
    let refine = 'none';
    if (marks.some((m) => REFINABLE.has(m.type))) {
      const left = Math.min(TIMING.REFINE_MAX_MS, TIMING.DEADLINE_MS - ms1);
      if (ms1 > TIMING.REFINE_SKIP_AFTER_MS || left < 4000 || process.env.DESK_REFINE === '0') refine = 'skipped';
      else {
        try {
          const rr = await refineMarks(client, v, say, marks, left);
          marks = rr.marks; refine = `${rr.moved}/${rr.n}`;
          Object.assign(log, { rmodel: rr.model, rin: rr.usage?.input_tokens, rout: rr.usage?.output_tokens });
        } catch (e) { refine = 'failed:' + (e?.name || 'err'); }
      }
    }
    Object.assign(log, { ms: now() - t0, marks: marks.length, refine });
    console.log(JSON.stringify({ desk: log }));
    return res.status(200).json({ say, marks: marksToFractions(marks, v.w, v.h), refine, image: { w: v.w, h: v.h } });
  } catch (e) {
    console.error('desk', JSON.stringify({ ...log, ms: now() - t0, err: e?.name, status: e?.status }));
    if (e instanceof Anthropic.AuthenticationError) return res.status(503).json({ error: 'The Claude API key was rejected.' });
    if (e instanceof Anthropic.RateLimitError) return res.status(429).json({ error: "I'm a little busy. Try again in a moment!" });
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || e instanceof Anthropic.APIUserAbortError || e instanceof Anthropic.APIConnectionTimeoutError) {
      return res.status(504).json({ error: 'That took too long. Try asking again.' });
    }
    return res.status(502).json({ error: kidErr });
  }
}

// ================================================================== intent: 'locate' (projector surface only)
// Used by the live tutor (Gemini Live) through its show_marks / draw_path tools: the live model says WHAT to
// point at in words; this finds WHERE with the same two passes as above (Opus finds a tight bounding box per
// target, Sonnet refines each box on an enlarged crop), then turns each box into the requested mark style.
// No tutoring and no "say": the live model does the talking.
export const LOCATE = { MAX_TARGETS: 4, MAX_WHAT: 120, MAX_HINT: 40, STYLES: ['ring', 'arrow', 'box', 'underline'], SHAPES: ['check', 'cross', 'carry_line', 'circle_around'] };
export const LOCATE_MODEL = () => process.env.DESK_LOCATE_MODEL || PROJ_MODEL();
const LOCATE_EFFORT = () => (['low', 'medium', 'high'].includes(process.env.DESK_LOCATE_EFFORT) ? process.env.DESK_LOCATE_EFFORT : 'low');

export const LOCATE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['items', 'hint'],
  properties: {
    items: {
      type: 'array', description: 'One entry per numbered target, using its index.',
      items: {
        type: 'object', additionalProperties: false, required: ['index', 'found', 'reason', 'x', 'y', 'w', 'h'],
        properties: {
          index: { type: 'integer' },
          found: { type: 'boolean', description: 'true only if this exact thing is clearly visible in the photo' },
          reason: nul({ type: 'string', description: 'If not found: a few words why, e.g. "no problem 4 on this page". Else null.' }),
          x: nul({ type: 'number' }), y: nul({ type: 'number' }), w: nul({ type: 'number' }), h: nul({ type: 'number' }),
        },
      },
    },
    hint: nul({
      type: 'object', additionalProperties: false, required: ['found', 'x', 'y'],
      properties: { found: { type: 'boolean' }, x: nul({ type: 'number' }), y: nul({ type: 'number' }) },
    }),
  },
};
export const LOCATE_SYSTEM = `You find exact things on a photo of a kid's desk so they can be pointed at with light from a projector. A camera looks straight down at the desk; the paper can be rotated in the photo.
For each numbered target description, find that ONE exact thing (a digit, a sign, a word, an answer space, a step, a row, a pad or a leg) and return a tight bounding box around it: x,y = top-left corner, w,h = width and height, in pixels of the photo as sent (origin top left). Read the printed text and the handwriting carefully and double-check the box against what is around it; a box on the wrong digit points the kid at the wrong thing.
If a target is not visible, is ambiguous, or the paper is blurry, cut off or too dark, set found false, the numbers null, and give a short reason.
Never box a person, a face or a hand.
If a hint is requested, choose where its handwritten text should START (x = left edge, y = vertical middle) on BLANK paper right next to the named thing, never over writing, leaving room for the given number of characters written about as tall as the printed digits. If there is no blank space nearby, set found false. If no hint is requested, return hint null.`;

const bbox = (m) => ({ x: m.x, y: m.y, w: m.w, h: m.h });
// One located bounding box (pixels) -> pixel marks of the requested style. Pure; exported for tests.
export function marksFromBox(b, style, label, w, h) {
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2, s = Math.max(b.h, 0.02 * Math.min(w, h));
  const lab = clean(label, LIMITS.MAX_LABEL);
  switch (style) {
    case 'ring': return [{ type: 'ring', x: cx, y: cy, label: lab }];
    case 'arrow': return [{ type: 'arrow', x: b.x, y: cy, label: lab }];   // tip at the left edge; the page picks the tail
    case 'box': return [{ type: 'box', ...bbox(b), label: lab }];
    case 'underline': return [{ type: 'underline', x: b.x, y: b.y + b.h + Math.max(3, 0.12 * b.h), w: b.w }];
    case 'check': { const x0 = b.x + b.w + 0.35 * s; return [{ type: 'path', points: [{ x: x0, y: cy }, { x: x0 + 0.3 * s, y: cy + 0.4 * s }, { x: x0 + 0.95 * s, y: cy - 0.55 * s }], label: lab }]; }
    case 'cross': {
      const p = 0.15 * s;
      return [{ type: 'path', points: [{ x: b.x - p, y: b.y - p }, { x: b.x + b.w + p, y: b.y + b.h + p }], label: lab },
        { type: 'path', points: [{ x: b.x + b.w + p, y: b.y - p }, { x: b.x - p, y: b.y + b.h + p }], label: '' }];
    }
    case 'carry_line': return [{ type: 'path', points: [{ x: b.x, y: b.y - 0.3 * s }, { x: b.x + b.w, y: b.y - 0.3 * s }], label: lab }];
    case 'circle_around': {
      const rx = b.w / 2 + 0.3 * s, ry = b.h / 2 + 0.3 * s, pts = [];
      for (let k = 0; k <= 24; k++) { const a = -Math.PI / 2 + (k / 24) * Math.PI * 2.08; pts.push({ x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) }); }
      return [{ type: 'path', points: pts, label: lab }];
    }
    default: return [];
  }
}

// Model items -> found list + pixel boxes (clamped). Pure; exported for tests.
export function readLocate(out, targets, w, h) {
  const byIdx = new Map();
  for (const it of Array.isArray(out?.items) ? out.items : []) if (it && Number.isInteger(it.index)) byIdx.set(it.index, it);
  const cx = (x) => Math.min(w, Math.max(0, x)), cy = (y) => Math.min(h, Math.max(0, y));
  return targets.map((t, i) => {
    const it = byIdx.get(i);
    const x = num(it?.x), y = num(it?.y), bw = num(it?.w), bh = num(it?.h);
    if (!it || it.found !== true || x == null || y == null || bw == null || bh == null || bw <= 0 || bh <= 0
      || x > 1.05 * w || y > 1.05 * h || x + bw < -0.05 * w || y + bh < -0.05 * h) {
      return { what: t.what, found: false, reason: clean(it?.reason, 80) || 'not found' };
    }
    const x0 = cx(x), y0 = cy(y), x1 = cx(x + bw), y1 = cy(y + bh);
    if (x1 - x0 < 2 || y1 - y0 < 2) return { what: t.what, found: false, reason: 'not found' };
    return { what: t.what, found: true, box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } };
  });
}

export async function handleLocate(req, res, v, { kidErr, now = Date.now } = {}) {
  const lines = v.targets.map((t, i) => `${i}. ${t.what}`);
  const hintLine = v.hint ? `Hint: "${v.hint.text}" (${v.hint.text.length} characters), to be written next to: ${v.hint.near}` : 'No hint requested.';
  const messages = [{ role: 'user', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: v.b64 } },
    { type: 'text', text: `Photo size: ${v.w} x ${v.h} pixels (all coordinates in these pixels, origin top left).\nTargets:\n${lines.join('\n')}\n${hintLine}` },
  ] }];
  const t0 = now();
  const client = new Anthropic();
  const log = { surface: 'projector', intent: 'locate', n: v.targets.length };
  try {
    const r = await callModel(client, {
      model: LOCATE_MODEL(), max_tokens: 3000, system: LOCATE_SYSTEM, messages,
      output_config: { effort: LOCATE_EFFORT(), format: { type: 'json_schema', schema: LOCATE_SCHEMA } },
    }, TIMING.PASS1_MS);
    const ms1 = now() - t0;
    Object.assign(log, { model: r.model, ms1, in: r.usage?.input_tokens, out: r.usage?.output_tokens, stop: r.stop_reason });
    if (r.stop_reason === 'refusal') {
      console.log(JSON.stringify({ desk: { ...log, found: 0 } }));
      return res.status(200).json({ marks: [], found: v.targets.map((t) => ({ what: t.what, found: false, reason: 'cannot point at that' })), hint: v.hint ? 'not placed' : null, refine: 'none', image: { w: v.w, h: v.h } });
    }
    let out; try { out = JSON.parse(textOf(r)); } catch { out = null; }
    if (!out) { console.log(JSON.stringify({ desk: { ...log, bad: true } })); return res.status(502).json({ error: kidErr }); }
    let found = readLocate(out, v.targets, v.w, v.h);
    // refine every found box on an enlarged crop (same pass 2 as the ask path)
    let refine = 'none';
    const boxes = [], owners = [];
    found.forEach((f, i) => { if (f.found) { boxes.push({ type: 'box', ...f.box, label: '', desc: v.targets[i].what }); owners.push(i); } });
    if (boxes.length) {
      const left = Math.min(TIMING.REFINE_MAX_MS, TIMING.DEADLINE_MS - ms1);
      if (ms1 > TIMING.REFINE_SKIP_AFTER_MS || left < 4000 || process.env.DESK_REFINE === '0') refine = 'skipped';
      else {
        try {
          const rv = { ...v, question: `Point at: ${v.targets.map((t) => t.what).join('; ')}` };
          const rr = await refineMarks(client, rv, '(pointing only)', boxes, left);
          rr.marks.forEach((m, k) => { found[owners[k]].box = bbox(m); });
          refine = `${rr.moved}/${rr.n}`;
          Object.assign(log, { rmodel: rr.model, rin: rr.usage?.input_tokens, rout: rr.usage?.output_tokens });
        } catch (e) { refine = 'failed:' + (e?.name || 'err'); }
      }
    }
    let px = [];
    found.forEach((f, i) => { if (f.found) px.push(...marksFromBox(f.box, v.targets[i].style, v.targets[i].label, v.w, v.h)); });
    let hint = null;
    if (v.hint) {
      const hx = num(out.hint?.x), hy = num(out.hint?.y);
      if (out.hint?.found === true && hx != null && hy != null) { px.push({ type: 'text', x: hx, y: hy, text: v.hint.text, size: 'medium' }); hint = 'placed'; }
      else hint = 'not placed';
    }
    const marks = validateMarks(px, v.w, v.h);   // clamps + caps at MAX_MARKS
    found = found.map(({ box, ...f }) => f);
    Object.assign(log, { ms: now() - t0, found: found.filter((f) => f.found).length, marks: marks.length, refine });
    console.log(JSON.stringify({ desk: log }));
    return res.status(200).json({ marks: marksToFractions(marks, v.w, v.h), found, hint, refine, image: { w: v.w, h: v.h } });
  } catch (e) {
    console.error('desk', JSON.stringify({ ...log, ms: now() - t0, err: e?.name, status: e?.status }));
    if (e instanceof Anthropic.AuthenticationError) return res.status(503).json({ error: 'The Claude API key was rejected.' });
    if (e instanceof Anthropic.RateLimitError) return res.status(429).json({ error: "I'm a little busy. Try again in a moment!" });
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || e instanceof Anthropic.APIUserAbortError || e instanceof Anthropic.APIConnectionTimeoutError) {
      return res.status(504).json({ error: 'That took too long. Try asking again.' });
    }
    return res.status(502).json({ error: kidErr });
  }
}
