// Google Calendar + Gmail helpers (plain fetch, no SDK).
// Secrets (env): GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN (one household Google account
// that can edit the family calendar; see scripts/get-google-token.mjs).
import crypto from 'node:crypto';
import { tz, calendars, writeCalendar, household, productName, publicUrl, secret } from './household.js';

export const TZ = () => tz();
export const WRITE_CAL = () => writeCalendar();
export const calendarIds = (kind) => calendars().filter((c) => !kind || c.kind === kind).map((c) => c.id);

let cached = { token: null, exp: 0 };
export async function accessToken() {
  if (cached.token && Date.now() < cached.exp - 60_000) return cached.token;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: secret('GOOGLE_CLIENT_ID'),
      client_secret: secret('GOOGLE_CLIENT_SECRET'),
      refresh_token: secret('GOOGLE_REFRESH_TOKEN'),
      grant_type: 'refresh_token',
    }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error('google token: ' + (j.error_description || j.error || r.status));
  cached = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return cached.token;
}

async function g(url, opts = {}) {
  const r = await fetch(url, {
    ...opts,
    headers: { Authorization: 'Bearer ' + (await accessToken()), 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (r.status === 204) return null;
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`google ${r.status}: ${j.error?.message || JSON.stringify(j).slice(0, 200)}`);
  return j;
}

const CAL = 'https://www.googleapis.com/calendar/v3/calendars/';
export const listEvents = (calId, timeMin, timeMax, extra = {}) =>
  g(CAL + encodeURIComponent(calId) + '/events?' + new URLSearchParams({
    timeMin, timeMax, singleEvents: 'true', orderBy: 'startTime', maxResults: '250', timeZone: TZ(), ...extra,
  })).then((j) => j.items || []);
export const insertEvent = (calId, ev) => g(CAL + encodeURIComponent(calId) + '/events', { method: 'POST', body: JSON.stringify(ev) });
export const patchEvent = (calId, id, ev) => g(CAL + encodeURIComponent(calId) + '/events/' + id, { method: 'PATCH', body: JSON.stringify(ev) });
export const deleteEvent = (calId, id) => g(CAL + encodeURIComponent(calId) + '/events/' + id, { method: 'DELETE' });

// Family emails go out through Resend from your own domain so they arrive as normal inbound mail
// (Gmail hides mail you send to yourself from notifications). Falls back to the Gmail API if Resend
// is not configured or fails (needs the gmail.send scope on the refresh token).
export async function sendMail(msg) {
  const key = secret('RESEND_API_KEY'), addr = (secret('MAIL_FROM') || '').match(/[^<\s]+@[^>\s]+/)?.[0];
  if (key && addr) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: `${productName()} <${addr}>`, to: msg.to, subject: msg.subject, html: msg.html, text: msg.text }),
        signal: AbortSignal.timeout(10000),
      });
      if (r.ok) return { via: 'resend', ...(await r.json().catch(() => ({}))) };
      console.error('resend send failed', r.status, (await r.text().catch(() => '')).slice(0, 300));
    } catch (e) { console.error('resend send failed', e); }
  }
  return sendGmail(msg);
}

async function sendGmail({ to, subject, html, text }) {
  const b = 'fh' + crypto.randomBytes(8).toString('hex');
  const enc = (s) => '=?UTF-8?B?' + Buffer.from(s).toString('base64') + '?=';
  const mime = [
    `To: ${to.join(', ')}`,
    `Subject: ${enc(subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${b}"`,
    '',
    `--${b}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', Buffer.from(text).toString('base64'),
    `--${b}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', Buffer.from(html).toString('base64'),
    `--${b}--`, '',
  ].join('\r\n');
  return g('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST', body: JSON.stringify({ raw: Buffer.from(mime).toString('base64url') }),
  });
}

// ---- date helpers (all dates are YYYY-MM-DD in the household time zone)
export function localParts(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: TZ(), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false, weekday: 'short',
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24, weekday: p.weekday };
}
export function addDays(ymd, n) {
  const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}
export function nextMonday(ymd) {
  const dow = new Date(ymd + 'T12:00:00Z').getUTCDay(); // 0=Sun
  return addDays(ymd, ((8 - dow) % 7) || 7);
}
export const mondayOf = (ymd) => { const d = new Date(ymd + 'T12:00:00Z').getUTCDay(); return addDays(ymd, d === 0 ? -6 : 1 - d); };
export function dayLabel(ymd, opts = { weekday: 'long', month: 'short', day: 'numeric' }) {
  return new Date(ymd + 'T12:00:00Z').toLocaleDateString(household().locale, { ...opts, timeZone: 'UTC' });
}
// Offset (e.g. "-05:00") of the household time zone on a given day, for building RFC3339 times.
export function tzOffset(ymd) {
  const d = new Date(ymd + 'T12:00:00Z');
  const s = new Intl.DateTimeFormat('en-US', { timeZone: TZ(), timeZoneName: 'longOffset' }).format(d);
  if (/GMT$/.test(s)) return '+00:00';
  const m = s.match(/GMT([+-]\d{2}:\d{2})/);
  return m ? m[1] : '+00:00';
}
export const at = (ymd, hhmm) => `${ymd}T${hhmm}:00${tzOffset(ymd)}`;
export const clock = (d = new Date()) => d.toLocaleString(household().locale, { timeZone: TZ(), weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function sign(week) {
  return crypto.createHmac('sha256', secret('LINK_SECRET')).update('week:' + week).digest('base64url').slice(0, 22);
}
export function checkSig(week, sig) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(week || '') || typeof sig !== 'string') return false;
  const a = Buffer.from(sign(week)), b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
export const weekUrl = (week) => `${publicUrl()}/week?w=${week}&s=${sign(week)}`;
