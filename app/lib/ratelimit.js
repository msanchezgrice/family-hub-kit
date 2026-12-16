// Small fixed-window counters in the private Blob store (rl/<bucket>/<window>.json).
// Approximate (no locking): good enough to stop a script hammering an endpoint.
// `deps` lets tests swap in an in-memory store.
import crypto from 'node:crypto';
import { put, get } from '@vercel/blob';

const h = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 24);

// Returns true if this hit is allowed (and counts it), false once `limit` is reached in the window.
export async function hit(bucket, id, limit, windowSec, deps = { put, get }) {
  const win = Math.floor(Date.now() / 1000 / windowSec);
  const path = `rl/${bucket}/${h(id)}-${win}.json`;
  let n = 0;
  try {
    const r = await deps.get(path, { access: 'private', useCache: false });
    if (r && r.statusCode === 200) n = JSON.parse(await new Response(r.stream).text()).n || 0;
  } catch { /* missing = 0 */ }
  if (n >= limit) return false;
  await deps.put(path, JSON.stringify({ n: n + 1 }), { access: 'private', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60 }).catch(() => {});
  return true;
}

export const clientIp = (req) => String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
