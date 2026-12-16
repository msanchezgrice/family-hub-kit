#!/usr/bin/env node
// Fails (exit 1) if the repository contains anything that looks personal or secret:
//   private-range IP addresses, e-mail addresses outside example.com/.org/.net, API-key/token patterns,
//   private keys, absolute home-directory paths, VPN tailnet host names.
// CI runs it on every push. Run it yourself before you publish a fork:  node scripts/sanitize-check.mjs
// Matches are printed masked, so the output is safe to share.
// Patterns are assembled from pieces so this file does not match itself.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', '.git', '.vercel', '.next', 'petenv', '__pycache__']);
const SKIP_FILES = new Set(['package-lock.json']);
const BINARY = /\.(png|jpe?g|gif|webp|ico|onnx|pdf|zip|gz|db|sqlite)$/i;
const IGNORED_FILES = [/^config\/household\.json$/, /^\.env/, /(^|\/)\.env/]; // gitignored, never committed

const dot = '\\.';
const oct = '\\d{1,3}';
const ip = (...head) => new RegExp('\\b' + head.join(dot) + dot + [oct, oct].join(dot) + '\\b');
const RULES = [
  ['private IPv4 (10/8)', new RegExp('\\b' + ['10', oct, oct, oct].join(dot) + '\\b')],
  ['private IPv4 (192.168/16)', ip('192', '168')],
  ['private IPv4 (172.16/12)', ip('172', '(?:1[6-9]|2\\d|3[01])')],
  ['carrier-grade NAT / VPN IPv4 range', ip('100', '(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])')],
  ['VPN tailnet host', new RegExp('\\b[a-z0-9-]+' + dot + 'ts' + dot + 'net\\b', 'i')],
  ['tailnet name', new RegExp('\\btail' + '[a-f0-9]{4,}\\b')],
  ['home directory path', new RegExp('(?<![A-Za-z0-9_.-])/(?:' + 'Users' + '|home)/(?!runner\\b|<)[A-Za-z0-9._-]+')],
  ['Anthropic key', new RegExp('sk-' + 'ant-[A-Za-z0-9_-]{8,}')],
  ['OpenAI-style key', new RegExp('\\bsk-' + '(?:proj-)?[A-Za-z0-9]{20,}')],
  ['GitHub token', new RegExp('\\b(?:gh' + '[pousr]_[A-Za-z0-9]{20,}|github' + '_pat_[A-Za-z0-9_]{20,})')],
  ['AWS key id', new RegExp('\\bAK' + 'IA[0-9A-Z]{16}\\b')],
  ['Google API key', new RegExp('\\bAI' + 'za[0-9A-Za-z_-]{30,}')],
  ['Google OAuth token', new RegExp('\\bya' + '29\\.[0-9A-Za-z_-]{20,}|\\b1//' + '0[0-9A-Za-z_-]{20,}')],
  ['Google client secret', new RegExp('\\bGOC' + 'SPX-[0-9A-Za-z_-]{10,}')],
  ['Slack token', new RegExp('\\bxox' + '[abprs]-[0-9A-Za-z-]{10,}')],
  ['Resend key', new RegExp('\\bre' + '_[A-Za-z0-9]{8,}_[A-Za-z0-9]{8,}')],
  ['Vercel Blob token', new RegExp('vercel' + '_blob_rw_[A-Za-z0-9_]{10,}')],
  ['private key block', new RegExp('-----BEGIN [A-Z ]*PRIVATE' + ' KEY-----')],
  ['JWT', new RegExp('\\beyJ[A-Za-z0-9_-]{15,}\\.eyJ[A-Za-z0-9_-]{15,}\\.')],
];
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const EMAIL_OK = [
  /@example\.(com|org|net)$/i,
  /^REPLACE_WITH[A-Z_]*@group\.calendar\.google\.com$/,        // placeholder calendar id
  /^holiday@group\.v\.calendar\.google\.com$/,                  // Google's public holiday calendars (xx.country#holiday@…)
  /^noreply@anthropic\.com$/,                                   // commit attribution trailer
  /^[a-z0-9.-]+@[a-z0-9.-]+\.(png|jpe?g|svg|webp)$/i,           // asset@2x.png style names
];

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = path.join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) yield* walk(p);
    else if (!BINARY.test(name) && !SKIP_FILES.has(name) && st.size < 2_000_000) yield p;
  }
}
const mask = (s) => (s.length <= 6 ? '*'.repeat(s.length) : s.slice(0, 3) + '…' + s.slice(-2));

let hits = 0, files = 0;
for (const file of walk(ROOT)) {
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  if (IGNORED_FILES.some((r) => r.test(rel))) continue;
  files++;
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    for (const [what, re] of RULES) {
      const m = line.match(re);
      if (m) { hits++; console.log(`${rel}:${i + 1}  ${what}  [${mask(m[0])}]`); }
    }
    for (const m of line.matchAll(EMAIL)) {
      if (!EMAIL_OK.some((r) => r.test(m[0]))) { hits++; console.log(`${rel}:${i + 1}  e-mail address  [${mask(m[0])}]`); }
    }
  });
}
if (hits) {
  console.log(`\nsanitize-check: ${hits} finding(s) in ${files} files. Replace them with placeholders (example.com, homeassistant.local, ~/).`);
  process.exit(1);
}
console.log(`sanitize-check: ${files} files clean.`);
