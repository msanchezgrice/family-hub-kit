import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memBlob, fakeRes } from './_setup.mjs';
import { jpegSize, toFractions, parseBody } from '../api/desk.js';
import { validateMarks, marksToFractions, cropRect } from '../lib/desk-projector.js';
import { lockMask, liveSetup, mintToken } from '../lib/desk-live.js';
import { hit } from '../lib/ratelimit.js';
import liveToken from '../api/desk-live-token.js';
import { sessionCookie } from '../lib/auth.js';
import { setHouseholdForTests } from '../lib/household.js';
import { example } from './_setup.mjs';

// Smallest useful JPEG header: SOI + SOF0 with h=30, w=40.
const JPEG = Buffer.from([0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0x00, 0x1E, 0x00, 0x28, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xFF, 0xD9]);

test('jpegSize reads width and height', () => {
  assert.deepEqual(jpegSize(JPEG), { h: 30, w: 40 });
  assert.equal(jpegSize(Buffer.from('not a jpeg')), null);
});
test('parseBody validates mode, question and image', () => {
  assert.match(parseBody({ mode: 'nope' }).error, /mode/);
  assert.match(parseBody({ mode: 'homework', question: '' }).error, /question/);
  const ok = parseBody({ mode: 'homework', question: 'What is 7x8?', image: JPEG.toString('base64') });
  assert.equal(ok.w, 40); assert.equal(ok.h, 30);
});
test('toFractions clamps and drops far-off points', () => {
  const f = toFractions([{ x: 20, y: 15 }, { x: 41, y: 31 }, { x: 999, y: 1 }], 40, 30);
  assert.deepEqual(f.map((p) => [p.x, p.y]), [[0.5, 0.5], [1, 1]]);
});
test('validateMarks keeps good marks and clamps them', () => {
  const v = validateMarks([{ type: 'ring', x: 10, y: 10 }, { type: 'box', x: 30, y: 20, w: 50, h: 50 }, { type: 'laser' }], 40, 30);
  assert.equal(v.length, 2);
  assert.equal(v[1].w, 10);
  const fr = marksToFractions(v, 40, 30);
  assert.equal(fr[0].x, 0.25);
});
test('cropRect stays inside the image', () => {
  const r = cropRect({ type: 'ring', x: 1, y: 1 }, 400, 300);
  assert.ok(r.x0 >= 0 && r.y0 >= 0 && r.x0 + r.size <= 400 && r.y0 + r.size <= 300);
});
test('live token locks everything except sessionResumption', () => {
  const setup = liveSetup('gemini-test', 'homework');
  const { sessionResumption, ...locked } = setup;
  const mask = lockMask(locked);
  assert.doesNotMatch(mask, /session_resumption/);
  assert.match(mask, /system_instruction/);
  assert.match(setup.systemInstruction.parts[0].text, /about 6 to 12/);
});
test('mintToken posts a locked setup and returns the token name', async () => {
  let sent;
  const fetchImpl = async (url, opts) => { sent = JSON.parse(opts.body); return { ok: true, json: async () => ({ name: 'auth_tokens/abc' }) }; };
  const t = await mintToken({ key: 'k', model: 'gemini-test', mode: 'homework', fetchImpl });
  assert.equal(t.token, 'auth_tokens/abc');
  assert.equal(sent.uses, 1);
  assert.equal(sent.bidiGenerateContentSetup.sessionResumption, undefined);
});
test('rate limit counts per window with an injected store', async () => {
  const b = memBlob();
  assert.equal(await hit('t', 'id', 2, 3600, b), true);
  assert.equal(await hit('t', 'id', 2, 3600, b), true);
  assert.equal(await hit('t', 'id', 2, 3600, b), false);
});
test('live-token endpoint: signed-out is 401, feature off is 404', async () => {
  const res = fakeRes();
  await liveToken({ method: 'POST', headers: {}, body: {} }, res, {});
  assert.equal(res.statusCode, 401);
  const res2 = fakeRes();
  const cookie = sessionCookie('alex@example.com').split(';')[0];
  await liveToken({ method: 'POST', headers: { cookie }, body: {} }, res2, {});
  assert.equal(res2.statusCode, 404); // projector is off in the example config
  const c = example(); c.features.projector = true; setHouseholdForTests(c);
  try {
    const res3 = fakeRes();
    await liveToken({ method: 'POST', headers: { cookie }, body: { mode: 'homework' } }, res3, { key: '', hit: async () => true, store: memBlob() });
    assert.equal(res3.statusCode, 503); // no Gemini key configured
  } finally { setHouseholdForTests(example()); }
});
