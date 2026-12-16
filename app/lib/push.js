// Web Push (VAPID). One private blob per device subscription: push/<sha256(endpoint)>.json.
// Env: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (mailto:…).
import crypto from 'node:crypto';
import { put, get, list, del } from '@vercel/blob';
import { sendNotification } from 'web-push';
import { productName, adults, secret } from './household.js';

const PREFIX = 'push/';
// Only real browser push services — the server POSTs to this URL, so never accept an arbitrary host.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/,
  /^web\.push\.apple\.com$/, /(^|\.)notify\.windows\.com$/, /(^|\.)push\.apple\.com$/];

export const pushConfigured = () => !!(secret('VAPID_PUBLIC_KEY') && secret('VAPID_PRIVATE_KEY'));
export const publicKey = () => secret('VAPID_PUBLIC_KEY') || '';
const vapid = () => ({
  subject: secret('VAPID_SUBJECT') || `mailto:${adults().find((m) => m.email)?.email || 'admin@example.com'}`,
  publicKey: secret('VAPID_PUBLIC_KEY'), privateKey: secret('VAPID_PRIVATE_KEY'),
});
const keyOf = (endpoint) => crypto.createHash('sha256').update(String(endpoint)).digest('hex');
const pathOf = (endpoint) => `${PREFIX}${keyOf(endpoint)}.json`;

export function cleanSubscription(s) {
  if (!s || typeof s !== 'object') throw new Error('subscription required');
  let u; try { u = new URL(String(s.endpoint || '')); } catch { throw new Error('bad endpoint'); }
  if (u.protocol !== 'https:' || !PUSH_HOSTS.some((re) => re.test(u.hostname)) || u.href.length > 1000) throw new Error('unsupported push service');
  const p256dh = String(s.keys?.p256dh || ''), auth = String(s.keys?.auth || '');
  if (!/^[A-Za-z0-9_-]{40,200}$/.test(p256dh) || !/^[A-Za-z0-9_-]{10,100}$/.test(auth)) throw new Error('bad keys');
  return { endpoint: u.href, keys: { p256dh, auth } };
}

export async function saveSubscription(sub, email, ua) {
  const clean = cleanSubscription(sub);
  const rec = { ...clean, email: email || '', ua: String(ua || '').slice(0, 160), created: new Date().toISOString() };
  await put(pathOf(clean.endpoint), JSON.stringify(rec), { access: 'private', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true });
  return { ok: true };
}
export async function removeSubscription(endpoint) {
  await del(pathOf(endpoint)).catch(() => {});
  return { ok: true };
}
async function readSub(pathname) {
  const r = await get(pathname, { access: 'private', useCache: false });
  if (!r || r.statusCode !== 200) return null;
  try { return JSON.parse(await new Response(r.stream).text()); } catch { return null; }
}
export async function findSubscription(endpoint) { return readSub(pathOf(endpoint)); }
export async function listSubscriptions() {
  const { blobs } = await list({ prefix: PREFIX, limit: 100 });
  return (await Promise.all(blobs.map((b) => readSub(b.pathname)))).filter(Boolean);
}

// payload: {title, body, url?, tag?}. Dead subscriptions (404/410) are deleted.
export async function sendPush(subs, payload) {
  if (!pushConfigured()) return { sent: 0, removed: 0, failed: 0, error: 'VAPID keys not set' };
  const out = { sent: 0, removed: 0, failed: 0 };
  const body = JSON.stringify({ title: String(payload.title || productName()).slice(0, 80), body: String(payload.body || '').slice(0, 240),
    url: payload.url || '/#home', tag: payload.tag || undefined });
  await Promise.all(subs.map(async (s) => {
    try {
      await sendNotification({ endpoint: s.endpoint, keys: s.keys }, body, { vapidDetails: vapid(), TTL: 3600, urgency: 'high' });
      out.sent++;
    } catch (e) {
      if (e && (e.statusCode === 404 || e.statusCode === 410)) { await removeSubscription(s.endpoint); out.removed++; }
      else { out.failed++; console.error('push failed', e?.statusCode, String(e?.body || e?.message || e).slice(0, 200)); }
    }
  }));
  return out;
}
