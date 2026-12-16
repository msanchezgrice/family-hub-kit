// /api/auth/google   -> redirect to Google sign-in (openid email)
// /api/auth/callback -> verify, check the allow-list, set the session, redirect to "next"
// /api/auth/logout   -> clear the session
// Accounts that are not on the allow-list get no session and land on /signin?denied=1. Nothing is stored about them.
import { newState, stateCookie, checkState, sessionCookie, clearCookie, allowed } from '../../lib/auth.js';
import { publicUrl, secret } from '../../lib/household.js';

const REDIRECT = () => `${publicUrl()}/api/auth/callback`;
const safeNext = (n) => (typeof n === 'string' && /^\/(?!\/)[\w\-./?=&%#]*$/.test(n) ? n : '/');
const CLEAR_TMP = ['fh_state=; Path=/api/auth; Max-Age=0', 'fh_next=; Path=/api/auth; Max-Age=0'];

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const step = url.pathname.split('/').pop();

  if (step === 'google') {
    const state = newState();
    const next = safeNext(url.searchParams.get('next'));
    res.setHeader('Set-Cookie', [stateCookie(state), `fh_next=${encodeURIComponent(next)}; Path=/api/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=600`]);
    const q = new URLSearchParams({ client_id: secret('GOOGLE_CLIENT_ID'), redirect_uri: REDIRECT(), response_type: 'code',
      scope: 'openid email', state, prompt: 'select_account' });
    res.writeHead(302, { Location: 'https://accounts.google.com/o/oauth2/v2/auth?' + q }); return res.end();
  }

  if (step === 'callback') {
    const code = url.searchParams.get('code'), state = url.searchParams.get('state');
    if (!code || !checkState(req, state)) return res.status(400).send('Sign-in expired. Go back and try again.');
    const t = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: secret('GOOGLE_CLIENT_ID'), client_secret: secret('GOOGLE_CLIENT_SECRET'), redirect_uri: REDIRECT(), grant_type: 'authorization_code' }) }).then((r) => r.json());
    if (!t.id_token) return res.status(400).send('Sign-in failed.');
    // Verify the ID token with Google (signature, expiry) and check the audience.
    const info = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(t.id_token)).then((r) => r.json());
    const email = String(info.email || '').toLowerCase();
    if (info.aud !== secret('GOOGLE_CLIENT_ID') || info.email_verified !== 'true' || !email) {
      res.setHeader('Set-Cookie', clearCookie());
      return res.status(403).send('Sign-in failed.');
    }
    if (!allowed().includes(email)) {
      res.setHeader('Set-Cookie', [clearCookie(), ...CLEAR_TMP]);
      res.writeHead(302, { Location: '/signin?denied=1' }); return res.end();
    }
    const next = safeNext(decodeURIComponent((req.headers.cookie || '').match(/fh_next=([^;]+)/)?.[1] || '/'));
    res.setHeader('Set-Cookie', [sessionCookie(email), ...CLEAR_TMP]);
    res.writeHead(302, { Location: next }); return res.end();
  }

  if (step === 'logout') { res.setHeader('Set-Cookie', clearCookie()); res.writeHead(302, { Location: '/signin' }); return res.end(); }
  return res.status(404).end();
}
