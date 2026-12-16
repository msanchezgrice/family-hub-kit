import { test } from 'node:test';
import assert from 'node:assert/strict';
import './_setup.mjs';
import { runRules, finalize, camFindings, sampleOf } from '../lib/analyst.js';

// 2026-01-14 15:00 UTC = 10:00 in America/New_York
const NOW = new Date('2026-01-14T15:00:00Z');
const base = () => ({
  pushedAt: NOW.toISOString(),
  weather: { temp: 30, cond: 'cloudy', daily: [{ d: '2026-01-14', hi: 35, lo: 20, rain: 10, cond: 'cloudy' }, { d: '2026-01-15', hi: 40, lo: 25, rain: 0 }] },
  tiles: {
    climate: { id: 'climate', type: 'climate', title: 'Thermostat', mode: 'off', current: 64, target: null },
    irrigation: { id: 'irrigation', type: 'irrigation', title: 'Sprinklers', zones: [{ n: 1, on: false }], rain_sensor: false, rain_delay: 0 },
    air: { id: 'air', type: 'air', title: 'Indoor air', category: 'good', values: { pm2_5: 4 } },
  },
  controls: { 'light.porch': 'on', 'light.driveway': 'off', 'light.backyard': 'off' },
  pets: [], cameras: [],
});

test('daytime lights, cold night and freeze rules fire', () => {
  const ids = runRules(base(), [], NOW).map((f) => f.id);
  assert.ok(ids.includes('daytime-outdoor_lights'), ids.join());
  assert.ok(ids.includes('thermostat-cold-night'), ids.join());
  assert.ok(ids.includes('sprinklers-freeze'), ids.join());
});
test('suggested actions point at configured action ids', () => {
  const f = runRules(base(), [], NOW).find((x) => x.id === 'sprinklers-freeze');
  assert.equal(f.action.action, 'rain_delay');
});
test('high PM2.5 is urgent and suggests the purifier', () => {
  const s = base(); s.tiles.air.values.pm2_5 = 40;
  const f = runRules(s, [], NOW).find((x) => x.id === 'air-pm25');
  assert.equal(f.severity, 'urgent');
  assert.deepEqual(f.action, { action: 'purifier', params: { on: true } });
});
test('finalize drops invalid actions and never escalates to urgent', () => {
  const { suggestions, dropped } = finalize([
    { id: 'x', title: 'Made up', why: '', severity: 'urgent', action: { action: 'thermostat', params: { value: 99 } } },
    { id: 'air-pm25', title: 'Air', why: '', severity: 'urgent' },
  ], [{ id: 'air-pm25', severity: 'urgent' }]);
  assert.equal(suggestions[0].severity, 'heads-up');
  assert.equal(suggestions[0].action, undefined);
  assert.equal(dropped.length, 1);
  assert.equal(suggestions[1].severity, 'urgent');
});
test('pool gate open with nobody around is urgent', () => {
  const yes = { type: 'boolean', probability: 0.95 }, no = { type: 'boolean', probability: 0.01 };
  const f = camFindings('backyard', 'Back yard', { pool_gate_open: yes, person_at_pool: no, camera_view: { choice: 'ok', probabilities: { ok: 1 } } }, 'desc', 14);
  assert.equal(f.find((x) => x.id === 'cam-poolgate-backyard').severity, 'urgent');
});
test('hourly sample picks values from typed tiles', () => {
  const s = sampleOf(base(), 10);
  assert.equal(s.pm, 4); assert.equal(s.th[0], 'off'); assert.deepEqual(s.on, ['light.porch']);
});
