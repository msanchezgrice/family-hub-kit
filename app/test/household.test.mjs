import { test } from 'node:test';
import assert from 'node:assert/strict';
import { example, schema } from './_setup.mjs';
import { validate } from '../lib/schema-lite.js';
import { semanticErrors, setHouseholdForTests, deskAgeText, publicMeta, pushableCameras, cloudVisionCameras, parentNames, tz } from '../lib/household.js';

test('example config validates against the JSON schema', () => {
  assert.deepEqual(validate(schema(), example()), []);
});
test('example config passes the semantic checks', () => {
  assert.deepEqual(semanticErrors(example()), []);
});
test('schema rejects unknown keys and a missing timezone', () => {
  const c = example(); delete c.timezone; c.surprise = 1;
  const errs = validate(schema(), c).join('\n');
  assert.match(errs, /timezone/);
  assert.match(errs, /surprise/);
});
test('semantic checks refuse locks, child emails and indoor cloud vision', () => {
  const c = example();
  c.actions.push({ id: 'front_lock', label: 'Front lock', kind: 'toggle', entities: ['lock.front_door'] });
  c.members.find((m) => m.role === 'child').email = 'kid@example.com';
  c.cameras.find((x) => x.indoor).cloud_vision = true;
  const errs = semanticErrors(c).join('\n');
  assert.match(errs, /lock\.front_door/);
  assert.match(errs, /do not store an email for a child/);
  assert.match(errs, /indoor/i);
});
test('derived views', () => {
  setHouseholdForTests(example());
  assert.equal(tz(), 'America/New_York');
  assert.deepEqual(parentNames(), ['Alex', 'Sam']);
  assert.equal(deskAgeText(), 'about 6 to 12');
  assert.deepEqual(pushableCameras().map((c) => c.slug), ['front_door', 'backyard']);
  assert.deepEqual(cloudVisionCameras(), []);
});
test('public meta never leaks emails or calendar ids', () => {
  const s = JSON.stringify(publicMeta(true)) + JSON.stringify(publicMeta(false));
  assert.doesNotMatch(s, /@/);
  assert.doesNotMatch(s, /calendar\.google\.com/);
  assert.deepEqual(Object.keys(publicMeta(false)).sort(), ['locale', 'productName', 'shortName']);
});
