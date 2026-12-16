// Shared test setup: load the example household config and fake (non-secret) env values. No network.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { setHouseholdForTests } from '../lib/household.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const EXAMPLE_PATH = path.join(here, '..', '..', 'config', 'household.example.json');
export const SCHEMA_PATH = path.join(here, '..', '..', 'config', 'household.schema.json');
export const example = () => JSON.parse(readFileSync(EXAMPLE_PATH, 'utf8'));
export const schema = () => JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));

process.env.LINK_SECRET = 'test-link-secret-0123456789abcdef0123456789';
process.env.HOME_PUSH_SECRET = 'test-push-secret';
setHouseholdForTests(example());

// In-memory stand-in for @vercel/blob get/put (only what the code under test uses).
export function memBlob() {
  const m = new Map();
  return {
    map: m,
    async get(p) { if (!m.has(p)) return null; return { statusCode: 200, stream: new Response(m.get(p)).body, blob: { etag: '"x"' } }; },
    async put(p, body) { m.set(p, typeof body === 'string' ? body : Buffer.from(body)); return { pathname: p }; },
    async del(p) { m.delete(p); },
  };
}
export function fakeRes() {
  const r = { statusCode: 200, headers: {}, body: undefined, ended: false };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; r.ended = true; return r; };
  r.send = (b) => { r.body = b; r.ended = true; return r; };
  r.end = () => { r.ended = true; return r; };
  r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
  r.writeHead = (c, h) => { r.statusCode = c; Object.assign(r.headers, h); return r; };
  return r;
}
