#!/usr/bin/env node
// One-time: get the Google refresh token the app uses for Calendar + Tasks (+ optional Gmail send).
//
//   node scripts/get-google-token.mjs path/to/oauth-client.json [--gmail] [--port 8765]
//
// The client JSON is the "OAuth 2.0 Client ID" you download from Google Cloud Console (type "Web application",
// with http://localhost:8765/oauth added as an authorised redirect URI). Sign in as the Google account that
// owns (or can edit) the family calendar. The refresh token is saved to ~/.config/familyhub/google_refresh_token
// (mode 0600) and is never printed. Then load it into the app without printing it:
//   vercel env add GOOGLE_REFRESH_TOKEN production < ~/.config/familyhub/google_refresh_token
// Important: while your OAuth consent screen is in "Testing", Google expires refresh tokens after 7 days.
// Publish the app (consent screen > "In production") before relying on it. See docs/TROUBLESHOOTING.md.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--') && !/^\d+$/.test(a));
if (!file) { console.error('usage: node scripts/get-google-token.mjs path/to/oauth-client.json [--gmail] [--port 8765]'); process.exit(2); }
const pi = args.indexOf('--port');
const PORT = pi >= 0 ? Number(args[pi + 1]) : 8765;
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const client = raw.web || raw.installed;
if (!client?.client_id || !client?.client_secret) { console.error('That file has no client_id/client_secret (download the OAuth client JSON).'); process.exit(2); }
const REDIRECT = `http://localhost:${PORT}/oauth`;
const SCOPES = ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/tasks'];
if (args.includes('--gmail')) SCOPES.push('https://www.googleapis.com/auth/gmail.send');
const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
  client_id: client.client_id, redirect_uri: REDIRECT, response_type: 'code', scope: SCOPES.join(' '),
  access_type: 'offline', prompt: 'consent',
});
console.log('Open this URL in a browser on this computer and approve access:\n\n' + url + '\n');

const srv = http.createServer(async (req, res) => {
  const u = new URL(req.url, REDIRECT);
  if (u.pathname !== '/oauth') { res.writeHead(404).end(); return; }
  const code = u.searchParams.get('code');
  if (!code) { res.writeHead(400).end('No code: ' + (u.searchParams.get('error') || '')); return; }
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: client.client_id, client_secret: client.client_secret, redirect_uri: REDIRECT, grant_type: 'authorization_code' }),
  });
  const j = await r.json();
  if (!j.refresh_token) { res.writeHead(500).end('No refresh token: ' + (j.error_description || j.error)); console.log('FAILED:', j.error); process.exit(1); }
  const dir = path.join(os.homedir(), '.config', 'familyhub');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'google_refresh_token'), j.refresh_token, { mode: 0o600 });
  res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h2 style="font-family:sans-serif">Connected. You can close this tab.</h2>');
  console.log('Saved ~/.config/familyhub/google_refresh_token (scopes: ' + j.scope + ')');
  setTimeout(() => process.exit(0), 300);
});
srv.listen(PORT, '127.0.0.1', () => console.log(`Waiting for Google on ${REDIRECT} …`));
setTimeout(() => { console.log('Timed out after 15 minutes.'); process.exit(2); }, 15 * 60 * 1000);
