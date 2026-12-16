import { test } from 'node:test';
import assert from 'node:assert/strict';
import { example } from './_setup.mjs';
import { validate, actionHelp, bearerOk } from '../lib/home.js';
import { setHouseholdForTests } from '../lib/household.js';
import { acceptedSlugs } from '../api/home.js';

test('toggle, setpoint, irrigation, number and scene actions validate', () => {
  assert.deepEqual(validate('bedroom_lamp', { on: true }).params, { on: true });
  assert.equal(validate('thermostat', { value: 70 }).label, 'Thermostat to 70°');
  assert.deepEqual(validate('water_zone', { zone: 2, minutes: 5 }).params, { zone: 2, minutes: 5 });
  assert.deepEqual(validate('rain_delay', { value: 2 }).params, { value: 2 });
  assert.deepEqual(validate('movie_time', {}).params, {});
});
test('out-of-range and unknown actions are refused', () => {
  assert.throws(() => validate('thermostat', { value: 90 }), /62 to 78/);
  assert.throws(() => validate('water_zone', { zone: 9, minutes: 5 }), /zone/);
  assert.throws(() => validate('water_zone', { zone: 1, minutes: 60 }), /minutes/);
  assert.throws(() => validate('bedroom_lamp', { on: 'yes' }), /true or false/);
  assert.throws(() => validate('open_garage', {}), /Unknown action/);
  assert.throws(() => validate('bedroom_lamp', null), /params/);
});
test('a lock smuggled into the config is still refused at run time', () => {
  const c = example();
  c.actions.push({ id: 'door', label: 'Door', kind: 'toggle', entities: ['lock.front'] });
  setHouseholdForTests(c);
  try { assert.throws(() => validate('door', { on: true }), /never controllable/); }
  finally { setHouseholdForTests(example()); }
});
test('actionHelp lists every allow-listed action', () => {
  const h = actionHelp();
  for (const a of example().actions) assert.ok(h.includes(a.id), a.id);
});
test('hub bearer check', () => {
  assert.equal(bearerOk({ headers: { authorization: 'Bearer test-push-secret' } }), true);
  assert.equal(bearerOk({ headers: { authorization: 'Bearer nope' } }), false);
  assert.equal(bearerOk({ headers: {} }), false);
});
test('only outdoor cameras and pet photos are accepted from the hub', () => {
  const ok = acceptedSlugs();
  assert.ok(ok.has('front_door'));
  assert.ok(ok.has('backyard'));
  assert.ok(ok.has('pet_biscuit'));
  assert.ok(!ok.has('living_room'), 'indoor camera must be refused');
});
