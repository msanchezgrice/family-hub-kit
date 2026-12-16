// Google sign-in gate. Only emails in household auth.allowed_emails get in.
// Session = HttpOnly cookie "fh_sess" = base64url(JSON{e,x}) + "." + HMAC(LINK_SECRET).
import crypto from 'node:crypto';
import { allowedEmails, household, secret } from './household.js';

const COOKIE = 'fh_sess';
const maxAge = () => 60 * 60 * 24 * (household().auth.session_days || 30);
const key = () => {
  const k = secret('LINK_SECRET');
  if (!k || k.length < 32) throw new Error('LINK_SECRET must be set (32+ random characters).');
  return k;
};
const sig = (s) => crypto.createHmac('sha256', key()).update('sess:v2:' + s).digest('base64url');
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

export const allowed = () => allowedEmails();
const cookieVal = (req, name) => (req.headers.cookie || '').split(/;\s*/).find((p) => p.startsWith(name + '='))?.slice(name.length + 1);

export function sessionEmail(req) {
  const v = cookieVal(req, COOKIE);
  if (!v || !v.includes('.')) return null;
  const [body, mac] = v.split('.');
  if (!eq(mac, sig(body))) return null;
  try {
    const { e, x } = JSON.parse(Buffer.from(body, 'base64url').toString());
    return x > Date.now() / 1000 && allowed().includes(e) ? e : null;
  } catch { return null; }
}
export const isAuthed = (req) => !!sessionEmail(req);

export function sessionCookie(email) {
  const body = Buffer.from(JSON.stringify({ e: email, x: Math.floor(Date.now() / 1000) + maxAge() })).toString('base64url');
  return `${COOKIE}=${body}.${sig(body)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge()}`;
}
export const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

// OAuth state: random nonce in a short-lived cookie, echoed back by Google.
export function newState() { return crypto.randomBytes(18).toString('base64url'); }
export const stateCookie = (s) => `fh_state=${s}; Path=/api/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=600`;
export const checkState = (req, s) => { const c = cookieVal(req, 'fh_state'); return !!c && !!s && eq(c, s); };
