import { test } from 'node:test';
import assert from 'node:assert/strict';
import './_setup.mjs';
import { sessionCookie, sessionEmail, isAuthed, checkState, stateCookie, newState } from '../lib/auth.js';

const reqWith = (cookie) => ({ headers: { cookie } });
const cookiePart = (set) => set.split(';')[0];

test('an allowed adult gets a valid session', () => {
  const c = cookiePart(sessionCookie('alex@example.com'));
  assert.equal(sessionEmail(reqWith(c)), 'alex@example.com');
});
test('a tampered cookie is rejected', () => {
  const c = cookiePart(sessionCookie('alex@example.com'));
  const [name, val] = c.split('=');
  const [body] = val.split('.');
  assert.equal(isAuthed(reqWith(`${name}=${body}.AAAA`)), false);
  const forged = Buffer.from(JSON.stringify({ e: 'alex@example.com', x: 9e9 })).toString('base64url');
  assert.equal(isAuthed(reqWith(`${name}=${forged}.${val.split('.')[1]}`)), false);
});
test('a session for an email that is no longer allowed is rejected', () => {
  const c = cookiePart(sessionCookie('stranger@example.com'));
  assert.equal(isAuthed(reqWith(c)), false);
});
test('OAuth state cookie round-trip', () => {
  const s = newState();
  const c = cookiePart(stateCookie(s));
  assert.equal(checkState(reqWith(c), s), true);
  assert.equal(checkState(reqWith(c), s + 'x'), false);
  assert.equal(checkState(reqWith(''), s), false);
});
test('a short LINK_SECRET is refused', () => {
  const old = process.env.LINK_SECRET; process.env.LINK_SECRET = 'short';
  try { assert.throws(() => sessionCookie('alex@example.com'), /LINK_SECRET/); } finally { process.env.LINK_SECRET = old; }
});
