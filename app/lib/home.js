// Home view + home commands, stored in a PRIVATE Vercel Blob store (BLOB_READ_WRITE_TOKEN).
// The hub at home pushes the summary/images and polls the command queue (Bearer HOME_PUSH_SECRET).
// The allow-list is household.actions. The hub re-checks every command against the same list
// (hub/bin/home_bridge.py) before touching Home Assistant, so a compromised app can't widen it.
import crypto from 'node:crypto';
import { put, get } from '@vercel/blob';
import { actionsList, REFUSED_DOMAINS, secret } from './household.js';

const SUMMARY = 'home/summary.json';
const QUEUE = 'home/commands.json';
export const camPath = (slug) => `home/cam/${slug}.jpg`;
export const SLUG = /^[a-z0-9_]{1,64}$/;
const EXPIRE_MS = 10 * 60 * 1000; // a command the hub hasn't picked up in 10 min is dropped, never run late
const KEEP = 30;

const onOff = (v) => (v ? 'on' : 'off');
const bool = (v, name) => { if (typeof v !== 'boolean') throw new Error(`${name} must be true or false`); return v; };
const intIn = (v, lo, hi, name) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`${name} must be a whole number from ${lo} to ${hi}`);
  return n;
};
const domainOk = (e) => !REFUSED_DOMAINS.includes(String(e).split('.')[0]);

// One builder per action kind: (action config, params) -> { params (normalised), label }
const KINDS = {
  toggle: (a, p) => { const on = bool(p.on, 'on'); return { params: { on }, label: `${a.label} ${onOff(on)}` }; },
  climate_setpoint: (a, p) => { const value = intIn(p.value, a.min, a.max, 'value'); return { params: { value }, label: `${a.label} to ${value}°` }; },
  irrigation_run: (a, p) => {
    const zone = intIn(p.zone, 1, a.zones.length, 'zone'), minutes = intIn(p.minutes, 1, a.max_minutes, 'minutes');
    return { params: { zone, minutes }, label: `${a.label}: zone ${zone} for ${minutes} min` };
  },
  number_set: (a, p) => { const value = intIn(p.value, a.min, a.max, 'value'); return { params: { value }, label: `${a.label} ${value}${a.unit ? ' ' + a.unit : ''}` }; },
  scene: (a) => ({ params: {}, label: a.label }),
  script: (a) => ({ params: {}, label: a.label }),
};

export function actionById(id) { return actionsList().find((a) => a.id === id) || null; }

export function validate(action, params = {}) {
  const a = typeof action === 'string' ? actionById(action) : null;
  if (!a || !KINDS[a.kind]) throw new Error(`Unknown action. Allowed: ${actionsList().map((x) => x.id).join(', ') || '(none configured)'}`);
  const ents = [...(a.entities || []), ...(a.entity ? [a.entity] : []), ...(a.zones || [])];
  if (!ents.every(domainOk)) throw new Error('That device type is never controllable from here.');
  if (params === null || typeof params !== 'object' || Array.isArray(params)) throw new Error('params must be an object');
  return { action: a.id, ...KINDS[a.kind](a, params) };
}

// Plain-language description of the allow-list for the chat assistant and the analyst.
export function actionHelp() {
  const lines = actionsList().map((a) => {
    switch (a.kind) {
      case 'toggle': return `${a.id} {on: true|false} — ${a.label}`;
      case 'climate_setpoint': return `${a.id} {value: ${a.min}-${a.max}} — ${a.label} set point (only works while it is in heat or cool mode)`;
      case 'irrigation_run': return `${a.id} {zone: 1-${a.zones.length}, minutes: 1-${a.max_minutes}} — ${a.label}`;
      case 'number_set': return `${a.id} {value: ${a.min}-${a.max}} — ${a.label}${a.unit ? ' in ' + a.unit : ''}`;
      default: return `${a.id} {} — ${a.label}`;
    }
  });
  return lines.join('\n') || '(no home actions are configured)';
}
export const needsConfirm = (id) => !!actionById(id)?.confirm;

// ---- blob helpers
export async function readJson(path) {
  const r = await get(path, { access: 'private', useCache: false });
  if (!r || r.statusCode !== 200) return { value: null, etag: null };
  // get() can return a weak ETag (W/"…") which never satisfies ifMatch on put(); use the strong form.
  return { value: JSON.parse(await new Response(r.stream).text()), etag: r.blob.etag ? r.blob.etag.replace(/^W\//, '') : null };
}
export const writeJson = (path, obj, etag) => put(path, JSON.stringify(obj), {
  access: 'private', contentType: 'application/json', addRandomSuffix: false,
  allowOverwrite: !!etag, ...(etag ? { ifMatch: etag } : {}), cacheControlMaxAge: 60,
});
export async function readBlob(path) {
  const r = await get(path, { access: 'private', useCache: false });
  return r && r.statusCode === 200 ? r : null;
}

export async function saveSummary(summary) { await put(SUMMARY, JSON.stringify(summary), { access: 'private', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60 }); }
export async function loadSummary() { return (await readJson(SUMMARY)).value; }
export async function saveImage(slug, buf) {
  await put(camPath(slug), buf, { access: 'private', contentType: 'image/jpeg', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60 });
}

// Read-modify-write of the queue with an ETag guard so two writers never clobber each other.
async function mutateQueue(fn) {
  for (let i = 0; i < 6; i++) {
    const { value, etag } = await readJson(QUEUE);
    const q = value && Array.isArray(value.items) ? value : { items: [] };
    const out = fn(q);
    q.items = q.items.slice(-KEEP);
    try { await writeJson(QUEUE, q, etag); return out; }
    catch (e) { if (i === 5) throw e; await new Promise((r) => setTimeout(r, 150 + Math.random() * 300)); }
  }
}
const expire = (q, now) => { for (const c of q.items) if (c.status === 'queued' && now - Date.parse(c.created) > EXPIRE_MS) { c.status = 'expired'; c.updated = new Date(now).toISOString(); c.result = 'Home hub did not pick it up in time'; } };
const pub = (c) => ({ id: c.id, action: c.action, params: c.params, label: c.label, status: c.status, created: c.created, updated: c.updated, result: c.result || '', by: c.by || '' });

export async function queueCommand(action, params, by) {
  const v = validate(action, params);
  const now = new Date().toISOString();
  const cmd = { id: crypto.randomBytes(8).toString('hex'), ...v, status: 'queued', created: now, updated: now, by: by || '' };
  await mutateQueue((q) => { q.items.push(cmd); });
  return pub(cmd);
}
export async function recentCommands(n = 10) {
  const { value } = await readJson(QUEUE);
  const items = (value?.items || []).slice(-n).reverse();
  const now = Date.now();
  for (const c of items) if (c.status === 'queued' && now - Date.parse(c.created) > EXPIRE_MS) c.status = 'expired';
  return items.map(pub);
}
// Hub polls: hand over queued commands (marking them sent) and expire stale ones.
export async function claimCommands() {
  const { value } = await readJson(QUEUE);
  if (!value?.items?.some((c) => c.status === 'queued')) return []; // common case: one read, no write
  return mutateQueue((q) => {
    const now = Date.now(); expire(q, now);
    const out = [];
    for (const c of q.items) if (c.status === 'queued') { c.status = 'sent'; c.updated = new Date(now).toISOString(); out.push({ id: c.id, action: c.action, params: c.params, created: c.created }); }
    return out;
  });
}
export async function reportResult(id, ok, message) {
  return mutateQueue((q) => {
    const c = q.items.find((x) => x.id === id);
    if (!c) return false;
    c.status = ok ? 'done' : 'failed'; c.result = String(message || '').slice(0, 300); c.updated = new Date().toISOString();
    return true;
  });
}

export function bearerOk(req) {
  const want = secret('HOME_PUSH_SECRET') || '';
  const got = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!want || !got) return false;
  const a = crypto.createHash('sha256').update(want).digest(), b = crypto.createHash('sha256').update(got).digest();
  return crypto.timingSafeEqual(a, b);
}
