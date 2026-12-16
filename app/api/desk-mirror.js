// Mirror of the projector's marks for the iPad (desk.html "Mirror the desk").
// POST   /api/desk-mirror { image, marks, say, mode, ts }  (projector) -> { ok, etag }
// GET    /api/desk-mirror                                   (viewers)   -> 200 record | 304 (If-None-Match) | 204 nothing
// DELETE /api/desk-mirror                                   (projector) -> 204
// Storage: ONE record (the latest) in the PRIVATE Vercel Blob store, overwritten on every POST. The JPEG is
// kept base64 inside the JSON and is only ever served through this signed-in GET: no public blob URL is
// handed out. A record older than 15 minutes is treated as gone and deleted on the next read or write.
// Privacy: the image and text are never logged.
import { put, get, del } from '@vercel/blob';
import { isAuthed, sessionEmail } from '../lib/auth.js';
import { hit } from '../lib/ratelimit.js';
import { jpegSize } from './desk.js';

export const PATH = 'desk-mirror/latest.json';
export const TTL_MS = 15 * 60e3;
const MAX_IMG_BYTES = 600 * 1024, MAX_SIDE = 1280, MAX_MARKS = 6, MAX_PTS = 40;
const TYPES = new Set(['ring', 'arrow', 'box', 'underline', 'text', 'path']);
const clean = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const f = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(1.05, Math.max(-0.05, v)) * 10000) / 10000 : null);
const pt = (p) => (Array.isArray(p) && p.length === 2 && f(p[0]) != null && f(p[1]) != null ? [f(p[0]), f(p[1])] : null);

// Marks are fractions of the mirrored frame (same shape /api/desk returns). Drops anything malformed.
export function cleanMarks(marks) {
  if (!Array.isArray(marks)) return [];
  const out = [];
  for (const m of marks) {
    if (!m || typeof m !== 'object' || !TYPES.has(m.type)) continue;
    const o = { type: m.type };
    if (m.type === 'path') {
      const pts = (Array.isArray(m.points) ? m.points : []).map(pt).filter(Boolean).slice(0, MAX_PTS);
      if (pts.length < 2) continue;
      o.points = pts;
    } else {
      o.x = f(m.x); o.y = f(m.y);
      if (o.x == null || o.y == null) continue;
      if (m.type === 'box' || m.type === 'underline') { o.w = f(m.w); if (o.w == null || o.w <= 0) continue; }
      if (m.type === 'box') { o.h = f(m.h); if (o.h == null || o.h <= 0) continue; }
      if (m.type === 'arrow' && pt(m.from)) o.from = pt(m.from);
      if (m.type === 'text') { o.text = clean(m.text, 40); if (!o.text) continue; o.size = ['small', 'medium', 'large'].includes(m.size) ? m.size : 'medium'; }
    }
    if (m.label) o.label = clean(m.label, 24);
    out.push(o);
    if (out.length === MAX_MARKS) break;
  }
  return out;
}

export function parseMirror(raw, now = Date.now()) {
  let body = raw;
  if (typeof body === 'string') { try { body = JSON.parse(body || '{}'); } catch { return { error: 'Bad request.' }; } }
  body = body || {};
  if (typeof body.image !== 'string') return { error: 'No picture.' };
  const b64 = body.image.replace(/^data:image\/jpeg;base64,/, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length > Math.ceil(MAX_IMG_BYTES / 3) * 4 + 4) return { error: 'Picture too big.' };
  const size = jpegSize(Buffer.from(b64, 'base64'));
  if (!size || !size.w || !size.h || Math.max(size.w, size.h) > MAX_SIDE) return { error: 'Picture too big.' };
  return {
    image: b64, w: size.w, h: size.h, marks: cleanMarks(body.marks), say: clean(body.say, 600),
    mode: body.mode === 'soldering' ? 'soldering' : 'homework', ts: now,
  };
}

const quote = (e) => (e ? `"${String(e).replace(/^W\/|"/g, '')}"` : null);

export default async function handler(req, res, deps = { put, get, del, hit }) {
  res.setHeader('Cache-Control', 'no-store');
  if (!isAuthed(req)) return res.status(401).json({ needPassword: true });
  const now = deps.now ? deps.now() : Date.now();
  if (req.method === 'POST') {
    if (!(await deps.hit('desk-mirror', sessionEmail(req), 1200, 3600))) return res.status(429).json({ error: 'Too many updates.' });
    const v = parseMirror(req.body, now);
    if (v.error) return res.status(400).json({ error: v.error });
    try {
      const r = await deps.put(PATH, JSON.stringify(v), { access: 'private', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60 });
      return res.status(200).json({ ok: true, etag: quote(r?.etag) });
    } catch (e) {
      console.error('desk-mirror put', JSON.stringify({ err: e?.name }));
      return res.status(502).json({ error: 'Could not share the desk.' });
    }
  }
  if (req.method === 'DELETE') {
    await deps.del(PATH).catch(() => {});
    return res.status(204).end();
  }
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET, POST, DELETE'); return res.status(405).end(); }
  try {
    const inm = req.headers['if-none-match'];
    const r = await deps.get(PATH, { access: 'private', useCache: false, ...(inm ? { ifNoneMatch: String(inm) } : {}) });
    if (!r) return res.status(204).end();
    const age = now - new Date(r.blob?.uploadedAt || 0).getTime();
    if (age > TTL_MS) { await deps.del(PATH).catch(() => {}); return res.status(204).end(); }
    const etag = quote(r.blob?.etag);
    if (etag) res.setHeader('ETag', etag);
    if (r.statusCode === 304) return res.status(304).end();
    const rec = JSON.parse(await new Response(r.stream).text());
    return res.status(200).json(rec);
  } catch (e) {
    if (e?.name === 'BlobNotFoundError' || /not.?found/i.test(e?.message || '')) return res.status(204).end();
    console.error('desk-mirror get', JSON.stringify({ err: e?.name }));
    return res.status(502).json({ error: 'Could not read the desk.' });
  }
}
