// House analyst. Runs after a hub push (waitUntil in api/home.js) at most every ~15 min inside
// analyst.run_hours (household time).
// Pipeline, cheapest first:
//   a) deterministic rules over the summary + hourly daily rollups (free)
//   b) OUTDOOR cameras the household opted in to (cameras[].cloud_vision = true, default none): a cheap
//      vision model describes each still, a classifier model answers yes/no questions about it
//   c) a small Claude model turns findings + calendar/to-dos/forecast into <=5 suggestions — only when (a)/(b)
//      found something, or for the first run of the day (morning digest)
// Every suggested action must pass validate() from lib/home.js or it is dropped. Nothing ever auto-runs.
// Blob layout (private):
//   analysis/state.json          run lock + bookkeeping {lastStartedAt, lastOkAt, lastDigestDate, pushed:{id:iso}}
//   analysis/latest.json         last run: suggestions, findings, per-step usage/cost, durations, sent camera slugs
//   analysis/history.json        last 40 runs, compact
//   analysis/dismissed.json      {id: iso} — dismissed suggestion ids are hidden for 24 h
//   analysis/days/YYYY-MM-DD.json  hourly samples + tracking (last image per camera, last pet sightings)
import { generateText, experimental_decide as decide, gateway } from 'ai';
import { readJson, writeJson, readBlob, camPath, validate, actionById, actionHelp } from './home.js';
import { put } from '@vercel/blob';
import Anthropic from '@anthropic-ai/sdk';
import { localParts, addDays, accessToken, clock } from './google.js';
import { upcoming } from './calendar.js';
import { listTodos } from './tasks.js';
import { household, cloudVisionCameras, actionsList } from './household.js';

const cfg = () => household().analyst;
export const VISION_MODEL = () => process.env.ANALYST_VISION_MODEL || cfg().vision_model;
export const CLASSIFIER_MODEL = () => cfg().classifier_model;
// The summary model runs on the app's own Anthropic API key (ANTHROPIC_API_KEY), not the gateway.
export const SUMMARY_MODEL = () => process.env.ANALYST_MODEL || cfg().summary_model;
const SUMMARY_PRICE = { in: 0.10 / 1e6, out: 0.50 / 1e6 }; // USD per token estimate; update for your model
const GW = { gateway: { zeroDataRetention: true } };

const PFX = process.env.ANALYST_PREFIX || 'analysis/'; // overridable only so tests don't touch the real state
const ST = PFX + 'state.json', LATEST = PFX + 'latest.json', HIST = PFX + 'history.json', DISMISSED = PFX + 'dismissed.json';
const dayPath = (d) => `${PFX}days/${d}.json`;
const H = 3600e3;
const EVERY = () => (cfg().min_minutes_between_runs || 13) * 60e3;
const RETRY = 10 * 60e3;           // a failed/crashed run is retried after 10 min; also the in-flight guard
const PUSH_DEDUP = 12 * H, DISMISS_FOR = 24 * H;
const ON = new Set(['on', 'playing', 'open', 'heat', 'cool']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const hourText = (h) => (h === 0 ? '12 AM' : h < 12 ? h + ' AM' : h === 12 ? '12 PM' : h - 12 + ' PM');
const tile = (s, type) => Object.values(s.tiles || {}).find((t) => t && t.type === type) || null;
const deg = () => '°';
const inHours = (h, [a, b]) => (a <= b ? h >= a && h < b : h >= a || h < b);

// entities of a toggle action that are currently on
const onEntities = (s, a) => (a?.entities || []).filter((e) => ON.has(String((s.controls || {})[e])));

// ETag-guarded read-modify-write. fn(value) returns the new value (or undefined to skip the write).
async function mutate(path, fn, tries = 5) {
  for (let i = 0; i < tries; i++) {
    const { value, etag } = await readJson(path);
    const next = fn(value);
    if (next === undefined) return value;
    try { await writeJson(path, next, etag); return next; }
    catch (e) { if (i === tries - 1) throw e; await sleep(120 + Math.random() * 300); }
  }
}

// ---------------------------------------------------------------- daily rollup (every push; writes once per hour)
export function sampleOf(s, hour) {
  const air = tile(s, 'air')?.values || {}, c = tile(s, 'climate') || {}, w = s.weather || {}, p = tile(s, 'irrigation') || {};
  const pushed = Object.entries(s.images || {}).filter(([, t]) => t === s.pushedAt).map(([k]) => k);
  return {
    h: hour, t: s.pushedAt,
    out: num(w.temp), wx: w.cond || null,
    pm: num(air.pm2_5), voc: num(air.voc), in: num(air.temperature), hum: num(air.humidity),
    th: [c.mode || null, c.action || null, num(c.target), num(c.current)],
    on: Object.entries(s.controls || {}).filter(([, v]) => ON.has(String(v))).map(([e]) => e),
    rd: num(Number(p.rain_delay)), water: (p.zones || []).filter((z) => z.on).map((z) => z.n), rain: !!p.rain_sensor,
    pets: (s.pets || []).filter((x) => x.seen_now).map((x) => x.name),
    cams: pushed,
  };
}
export async function recordRollup(summary, now = new Date()) {
  const { date, hour } = localParts(now);
  const { value, etag } = await readJson(dayPath(date));
  if (value?.samples?.some((x) => x.h === hour)) return { skipped: 'hour already sampled' };
  let track = value?.track;
  if (!track) track = (await readJson(dayPath(addDays(date, -1)))).value?.track || { lastImage: {}, petLast: {} };
  track.petLast = track.petLast || {};
  const smp = sampleOf(summary, hour);
  for (const slug of smp.cams) track.lastImage[slug] = summary.pushedAt;
  for (const pet of summary.pets || []) {
    const sights = (pet.sightings || []).map((x) => Date.parse(x.time)).filter(Number.isFinite);
    if (pet.seen_now) sights.push(Date.parse(summary.pushedAt));
    if (sights.length) {
      const last = new Date(Math.max(...sights)).toISOString();
      if (!track.petLast[pet.name] || last > track.petLast[pet.name]) track.petLast[pet.name] = last;
    }
  }
  const doc = { date, samples: [...(value?.samples || []), smp], track };
  try { await writeJson(dayPath(date), doc, etag); } catch (e) { return { skipped: 'write race: ' + e.message }; }
  return { written: date, hour };
}
async function loadDays(date, n = 8) {
  const ds = Array.from({ length: n }, (_, i) => addDays(date, -i));
  return Promise.all(ds.map((d) => readJson(dayPath(d)).then((r) => r.value).catch(() => null))); // [today, yesterday, …]
}

// ---------------------------------------------------------------- (a) deterministic rules
export function runRules(s, days, now = new Date()) {
  const { hour } = localParts(now);
  const A = cfg();
  const out = [];
  const add = (f) => out.push({ source: 'rule', ...f });
  const w = s.weather || {}, daily = w.daily || [];
  const next2 = daily.slice(0, 2);
  const minLo = Math.min(...next2.map((d) => num(d.lo) ?? Infinity));
  const rainy = next2.some((d) => (num(d.rain) ?? 0) >= 50 || /rain|pouring|lightning|snow|hail/.test(d.cond || ''));
  const track = days[0]?.track || days[1]?.track || { lastImage: {}, petLast: {} };

  // 1. things that are usually off during certain hours (configured in analyst.daytime_off)
  for (const r of A.daytime_off || []) {
    const a = actionById(r.action);
    if (!a || a.kind !== 'toggle' || !inHours(hour, [r.from, r.to])) continue;
    const on = onEntities(s, a);
    if (!on.length) continue;
    const part = a.entities.length > 1 ? ` (${on.length} of ${a.entities.length})` : '';
    add({ id: `daytime-${a.id}`, severity: r.severity || 'info', title: `${a.label}${part} still on`,
      why: `On at ${hourText(hour)}${r.note ? ' — ' + r.note : ''}.`, action: { action: a.id, params: { on: false } } });
  }
  // 2. heating off while a cold night is coming
  const c = tile(s, 'climate');
  const climateAct = A.climate_action ? actionById(A.climate_action) : null;
  if (c && minLo < A.cold_night_below) {
    if (c.mode === 'off' || c.mode === 'cool') {
      add({ id: 'thermostat-cold-night', severity: 'heads-up', title: `Thermostat is ${c.mode} with a low of ${Math.round(minLo)}${deg()} coming`,
        why: `The ${c.title || 'thermostat'} is in ${c.mode} mode. Switch it to heat in its own app — the mode can't be changed from here.` });
    } else if (c.mode === 'heat' && num(c.current) != null && c.current < A.cold_inside_below) {
      add({ id: 'thermostat-cold-inside', severity: 'heads-up', title: `Inside is ${Math.round(c.current)}${deg()} with a ${Math.round(minLo)}${deg()} night coming`,
        why: `Heat is on but set to ${c.target ?? '—'}${deg()}.`,
        action: climateAct ? { action: climateAct.id, params: { value: Math.round(A.comfort_setpoint) } } : undefined });
    }
  }
  // 3. sprinklers not on rain delay while rain or a freeze is forecast
  const p = tile(s, 'irrigation');
  const delayAct = A.rain_delay_action ? actionById(A.rain_delay_action) : null;
  if (p) {
    const delay = Number(p.rain_delay) || 0;
    if (p.rain_delay != null && delay === 0 && (rainy || minLo <= A.freeze_below)) {
      const why = rainy ? 'Rain is in the forecast for today or tomorrow' : `Low of ${Math.round(minLo)}${deg()} — watering before a freeze can ice the yard and pipes`;
      add({ id: minLo <= A.freeze_below ? 'sprinklers-freeze' : 'sprinklers-rain', severity: minLo <= A.freeze_below - 2 ? 'heads-up' : 'info',
        title: 'Pause the sprinklers', why: why + '; there is no rain delay set.', action: delayAct ? { action: delayAct.id, params: { value: Math.min(2, delayAct.max) } } : undefined });
    }
    if ((p.zones || []).some((z) => z.on) && p.rain_sensor) {
      add({ id: 'sprinklers-in-rain', severity: 'heads-up', title: 'Sprinklers are running while it rains', why: 'The rain sensor says it is raining.',
        action: delayAct ? { action: delayAct.id, params: { value: Math.min(1, delayAct.max) } } : undefined });
    }
  }
  // 4. indoor air: thresholds + vs the same hour on previous days
  const air = tile(s, 'air');
  if (air) {
    const a = air.values || {};
    const pm = num(a.pm2_5), voc = num(a.voc);
    const same = days.slice(1).filter(Boolean).flatMap((d) => d.samples || []).filter((x) => Math.abs(x.h - hour) <= 1);
    const median = (k) => { const v = same.map((x) => x[k]).filter((x) => x != null).sort((x, y) => x - y); return v.length >= 3 ? v[Math.floor(v.length / 2)] : null; };
    const pmMed = median('pm'), vocMed = median('voc');
    const purifier = A.purifier_action ? actionById(A.purifier_action) : null;
    const act = purifier && purifier.kind === 'toggle' && !onEntities(s, purifier).length ? { action: purifier.id, params: { on: true } } : undefined;
    const where = air.title || 'indoors';
    if (pm != null && pm >= 35) add({ id: 'air-pm25', severity: 'urgent', title: `Indoor PM2.5 is ${pm}`, why: `That is unhealthy (≥35 µg/m³) — ${where}. Smoke or cooking?`, action: act });
    else if (pm != null && pm >= 12) add({ id: 'air-pm25', severity: 'heads-up', title: `Indoor PM2.5 is ${pm}`, why: `Above the 12 µg/m³ guideline${pmMed != null ? `; usually ~${pmMed} at this hour` : ''}.`, action: act });
    else if (pm != null && pmMed != null && pm >= 8 && pm >= pmMed * 2) add({ id: 'air-pm25-trend', severity: 'info', title: `PM2.5 is up to ${pm}`, why: `About ${Math.round(pm / Math.max(pmMed, 1))}× the usual ${pmMed} at this hour on recent days.`, action: act });
    if (voc != null && vocMed != null && voc >= vocMed * 3 && voc - vocMed >= 0.1) add({ id: 'air-voc-trend', severity: 'info', title: 'VOCs are higher than usual', why: `VOC ${voc} vs ~${vocMed} at this hour on recent days — open a window or run the purifier.`, action: act });
    if (air.category && !['good', 'excellent', 'fair'].includes(String(air.category).toLowerCase()) && pm != null && pm < 12)
      add({ id: 'air-category', severity: 'info', title: `The air sensor rates the air "${air.category}"`, why: `PM2.5 ${pm}, VOC ${voc ?? '—'}.`, action: act });
  }
  // 5. a pet not seen for a while
  for (const pet of s.pets || []) {
    const jl = track.petLast?.[pet.name] ? Date.parse(track.petLast[pet.name]) : null;
    if (jl && now - jl > (A.pet_missing_hours || 24) * H) {
      const slug = pet.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      add({ id: `pet-missing-${slug}`, severity: 'heads-up', title: `${pet.name} hasn't been seen in ${Math.round((now - jl) / H)} h`,
        why: `Last sighting ${clock(new Date(jl))}. Status: ${pet.status || '—'}.` });
    }
  }
  // 6. a camera that has sent no new image for a while (only cameras we have seen an image from)
  const names = Object.fromEntries((s.cameras || []).map((x) => [x.slug, x.name]));
  for (const [slug, iso] of Object.entries(track.lastImage || {})) {
    if (!names[slug]) continue;
    const age = now - Date.parse(iso);
    if (age > (A.camera_stale_hours || 24) * H) add({ id: `cam-stale-${slug}`, severity: 'heads-up', title: `${names[slug]} camera has no new image`, why: `Last image ${Math.round(age / H)} h ago — it may be offline or out of battery.` });
  }
  const net = tile(s, 'network');
  if (net && net.up === false) add({ id: 'internet-down', severity: 'heads-up', title: 'Home internet looks down', why: 'The hub reports the connection as down.' });
  return out;
}

// ---------------------------------------------------------------- usage bookkeeping
function newUsage() { return { calls: 0, inputTokens: 0, outputTokens: 0, ms: 0, generationIds: [], costUsd: null, costedCalls: 0, uncosted: [], errors: 0 }; }
function addUsage(u, r, ms) {
  u.calls++; u.ms += ms;
  u.inputTokens += r?.usage?.inputTokens || 0; u.outputTokens += r?.usage?.outputTokens || 0;
  const g = r?.providerMetadata?.gateway || {};
  if (g.generationId) u.generationIds.push(g.generationId);
  const cost = g.cost ?? g.totalCost, c = cost == null ? NaN : Number(cost);
  if (Number.isFinite(c)) { u.costUsd = (u.costUsd || 0) + c; u.costedCalls++; }
  else if (g.generationId) u.uncosted.push(g.generationId);
}
const errText = (e) => String(e?.message || e).slice(0, 300) + (e?.statusCode ? ` (HTTP ${e.statusCode})` : '');

// ---------------------------------------------------------------- (b) opted-in outdoor cameras: describe -> classify
const isDaytime = (hour) => hour >= 7 && hour < 17;
function camQuestions(cam) {
  const q = {
    package_at_door: { type: 'boolean', instructions: 'Is a package, parcel or delivery box visible at a door, porch or step?' },
    garage_or_gate_open: { type: 'boolean', instructions: 'Is a garage door, side gate or yard gate visibly OPEN?' },
    person_present: { type: 'boolean', instructions: 'Is a person visible?' },
    vehicle_present: { type: 'boolean', instructions: 'Is a car or other vehicle visible?' },
    unexpected_activity: { type: 'boolean', instructions: 'Does anything look out of place for a family home at this time: a person lingering at a door, someone near the pool, a vehicle blocking the driveway, activity at an odd hour? Ordinary parked family cars and empty yards are NOT unexpected.' },
    lights_on_in_daylight: { type: 'boolean', instructions: 'Is it daytime AND is an outdoor light visibly switched on?' },
    camera_view: { type: 'choice', instructions: 'Is the camera view usable? Black-and-white night vision is normal and counts as ok.',
      criteria: { ok: 'Clear, normal view', obstructed: 'Lens blocked or covered (leaves, web, object, dirt)', misaligned: 'Pointing at the sky, ground or a wall — knocked out of position', unusable: 'Too dark, blurry, washed out or frozen to see anything' } },
    hazard: { type: 'boolean', instructions: 'Is anything hazardous visible: fire or smoke, standing/flooding water, fallen tree or branch, downed wire, broken window, ladder left up, a child near water unattended?' },
  };
  if ((cam.tags || []).includes('pool')) {
    q.pool_gate_open = { type: 'boolean', instructions: 'Does the description clearly say the pool gate or pool-fence door is OPEN? False if closed, not mentioned or unclear.' };
    q.person_at_pool = { type: 'boolean', instructions: 'Is someone in the pool or right next to it?' };
  }
  return q;
}
async function describeCam(cam, bytes, hour, usage) {
  const t0 = Date.now();
  const r = await generateText({
    model: VISION_MODEL(), maxOutputTokens: 160, temperature: 0, abortSignal: AbortSignal.timeout(20000), providerOptions: GW,
    messages: [{ role: 'user', content: [
      { type: 'text', text: `Still from the outdoor security camera "${cam.name}" at a family home, ${clock()} (${isDaytime(hour) ? 'daytime' : 'evening/dark'}). In at most 3 short sentences describe what matters for home safety: doors, garage or gates (open/closed), packages, people, vehicles, outdoor lights that are on, any pool and its gate/cover, hazards (water, fire, fallen branches, ladders), and whether the view looks blocked, blurry, too dark or pointed the wrong way. Black-and-white night vision is normal. Do not describe faces or identify anyone.` },
      { type: 'file', data: bytes, mediaType: 'image/jpeg' },
    ] }],
  });
  addUsage(usage, r, Date.now() - t0);
  return r.text.replace(/\s+/g, ' ').trim().slice(0, 600);
}
async function classifyCam(cam, description, s, hour, usage) {
  const t0 = Date.now();
  const r = await decide({
    model: CLASSIFIER_MODEL(),
    state: {
      camera: cam.name, local_time: clock(), daylight: isDaytime(hour),
      weather: s.weather ? `${s.weather.temp}° ${s.weather.cond}` : 'unknown',
      seen_in_image: description,
      instruction: 'Classify this outdoor security-camera still from the description of what was seen. Only answer true when the description supports it.',
    },
    questions: camQuestions(cam),
    abortSignal: AbortSignal.timeout(15000),
    providerOptions: GW,
  });
  addUsage(usage, r, Date.now() - t0);
  return r.answers;
}
const yes = (a, p = 0.7) => a?.type === 'boolean' ? (a.probability ?? 0) >= p : false;
const pick = (a, p = 0.55) => a?.choice && (a.probabilities?.[a.choice] ?? 1) >= p ? a.choice : null;
export function camFindings(slug, name, ans, desc, hour) {
  const out = [], add = (f) => out.push({ source: 'camera', camera: slug, ...f, why: f.why || desc });
  const night = hour >= 21 || hour < 6;
  if (yes(ans.package_at_door)) add({ id: `cam-package-${slug}`, severity: 'heads-up', title: `Package at the ${name.toLowerCase()}` });
  const poolGate = yes(ans.pool_gate_open, 0.8), poolPerson = yes(ans.person_at_pool, 0.7);
  if (yes(ans.garage_or_gate_open, 0.8) && !poolGate) add({ id: `cam-open-${slug}`, severity: night ? 'urgent' : 'heads-up', title: `Gate or garage looks open (${name})` });
  if (yes(ans.unexpected_activity) && (yes(ans.person_present, 0.6) || yes(ans.vehicle_present, 0.6)))
    add({ id: `cam-activity-${slug}`, severity: night ? 'urgent' : 'heads-up', title: `Unexpected ${yes(ans.person_present, 0.6) ? 'person' : 'vehicle'} on the ${name.toLowerCase()} camera` });
  if (yes(ans.lights_on_in_daylight) && isDaytime(hour)) add({ id: `cam-light-${slug}`, severity: 'info', title: `A light looks on in daylight (${name})` });
  const view = pick(ans.camera_view, 0.6);
  if (view && view !== 'ok') add({ id: `cam-view-${slug}`, severity: 'heads-up', title: `${name} camera looks ${view === 'misaligned' ? 'knocked out of position' : view}` });
  if (yes(ans.hazard, 0.85)) add({ id: `cam-hazard-${slug}`, severity: 'urgent', title: `Possible hazard on the ${name.toLowerCase()} camera` });
  else if (yes(ans.hazard, 0.7)) add({ id: `cam-hazard-${slug}`, severity: 'heads-up', title: `Check the ${name.toLowerCase()} camera` });
  // an open pool gate with nobody around is the dangerous case (kids); with people there it's a reminder
  if (poolGate) add({ id: `cam-poolgate-${slug}`, severity: poolPerson ? 'heads-up' : 'urgent', title: poolPerson ? 'Pool gate is open while people are at the pool' : 'Pool gate looks open' });
  if (poolPerson) add({ id: `cam-poolperson-${slug}`, severity: night ? 'urgent' : 'info', title: night ? 'Someone is at the pool after dark' : 'People are at the pool' });
  return out;
}
async function runCameras(s, hour, usageV, usageJ, errors) {
  // Allow-list only: outdoor cameras with cloud_vision: true. Indoor cameras are never pushed to the app at all.
  const allowed = Object.fromEntries(cloudVisionCameras().map((c) => [c.slug, c]));
  const slugs = Object.keys(allowed).filter((slug) => s.images?.[slug] && Date.now() - Date.parse(s.images[slug]) < 2 * H);
  const sent = [], cams = [], findings = [];
  await Promise.all(slugs.map(async (slug) => {
    const cam = allowed[slug];
    if (!cam || cam.indoor !== false || cam.cloud_vision !== true) return; // belt and braces
    const blob = await readBlob(camPath(slug));
    if (!blob) return;
    const bytes = new Uint8Array(await new Response(blob.stream).arrayBuffer());
    let description = null, answers = null;
    try { sent.push(slug); description = await describeCam(cam, bytes, hour, usageV); }
    catch (e) { usageV.errors++; errors.push({ step: 'vision', camera: slug, model: VISION_MODEL(), error: errText(e) }); return; }
    try { answers = await classifyCam(cam, description, s, hour, usageJ); }
    catch (e) { usageJ.errors++; errors.push({ step: 'classifier', camera: slug, model: CLASSIFIER_MODEL(), error: errText(e) }); }
    cams.push({ slug, name: cam.name, description, answers });
    if (answers) findings.push(...camFindings(slug, cam.name, answers, description, hour));
  }));
  return { sent: sent.sort(), cams, findings };
}

// ---------------------------------------------------------------- (c) summary model: findings + context -> <=5 suggestions
// Plain schema on purpose: structured outputs reject minimum/maximum, so limits are enforced by validate().
function suggestionSchema() {
  const ids = actionsList().map((a) => a.id);
  const item = {
    type: 'object', additionalProperties: false, required: ['id', 'title', 'why', 'severity'],
    properties: {
      id: { type: 'string', description: 'The id of the finding this is about, or a short kebab-case id' },
      title: { type: 'string' }, why: { type: 'string' },
      severity: { type: 'string', enum: ['info', 'heads-up', 'urgent'] },
    },
  };
  if (ids.length) {
    item.properties.action = { type: 'object', additionalProperties: false, required: ['action', 'params'],
      properties: { action: { type: 'string', enum: ids }, params: { type: 'object', additionalProperties: false,
        properties: { on: { type: 'boolean' }, value: { type: 'integer' }, zone: { type: 'integer' }, minutes: { type: 'integer' } } } } };
  }
  return { type: 'object', additionalProperties: false, required: ['suggestions'], properties: { suggestions: { type: 'array', items: item } } };
}
function houseBrief(s) {
  const air = tile(s, 'air'), c = tile(s, 'climate') || {}, p = tile(s, 'irrigation') || {};
  return {
    units: household().units,
    weather_now: s.weather ? `${Math.round(s.weather.temp)}° ${s.weather.cond}, ${s.weather.humidity}% humidity` : null,
    forecast: (s.weather?.daily || []).slice(0, 4).map((d) => ({ day: clock(new Date(d.d)).split(',')[0], hi: d.hi, lo: d.lo, cond: d.cond, rain_pct: d.rain })),
    indoor_air: air ? { category: air.category, ...air.values, purifier_fan: air.fan } : null,
    thermostat: { mode: c.mode, action: c.action, current: c.current, target: c.target },
    devices_on: Object.entries(s.controls || {}).filter(([, v]) => ON.has(String(v))).map(([e]) => e),
    sprinklers: { rain_delay_days: Number(p.rain_delay) || 0, watering: (p.zones || []).filter((z) => z.on).map((z) => z.n) },
    pets: (s.pets || []).map((x) => `${x.name}: ${x.status || '—'}`), hub_alerts: s.alerts || [],
  };
}
async function loadContext() {
  const tokenErr = await accessToken().then(() => null, (e) => errText(e));
  const [cal, todos] = await Promise.all([
    tokenErr ? { error: 'calendar: ' + tokenErr, events: [] } : upcoming(2).catch((e) => ({ error: errText(e), events: [] })),
    listTodos().catch((e) => ({ error: errText(e) })),
  ]);
  const today = localParts().date;
  const events = (cal.events || []).filter((e) => String(e.start).slice(0, 10) <= addDays(today, 1))
    .map((e) => ({ title: e.title, when: e.allday ? `${e.start} all day` : clock(new Date(e.start)), where: e.loc || undefined }))
    .slice(0, 15);
  const open = Array.isArray(todos) ? todos.filter((t) => !t.done).slice(0, 12).map((t) => ({ title: t.title, due: t.due || undefined })) : [];
  return { events, todos: open, calendarOk: !cal.error, todosOk: Array.isArray(todos), errors: [cal.error, todos.error].filter(Boolean) };
}
async function runSummary(s, findings, digest, ctx, usage) {
  const t0 = Date.now();
  const client = new Anthropic({ timeout: 45000, maxRetries: 1 });
  // Newer Claude models reject thinking:{type:'disabled'} and forced tool_choice; structured output via
  // output_config.format (json_schema) with low effort is the supported way to get JSON back.
  const r = await client.messages.create({
    model: SUMMARY_MODEL(), max_tokens: 2000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: suggestionSchema() } },
    system: `You are the house analyst on a private family dashboard. Turn the findings below into at most 5 short, practical suggestions for the adults in the house.
Rules:
- One suggestion per real issue; merge duplicates (e.g. a camera "light on" and a rule "lights on"). Most important first.
- Use the finding's id as the suggestion id when it is about a finding.
- severity: "urgent" only for safety or damage risks that need attention within the hour (open pool gate, hazard, unexpected person at night, unhealthy air); "heads-up" for things to deal with today; "info" otherwise.
- title ≤ 60 characters, why ≤ 160 characters, plain and specific. No emojis.
- Add an action only when one of these device commands directly fixes it, with exact params:
${actionHelp()}
- Never invent devices, locks, alarms or people.${digest ? `
- This is the MORNING DIGEST: include one "info" suggestion with id "digest" that summarises today in one line (weather, notable calendar items, due to-dos), even if nothing is wrong.` : ''}`,
    messages: [{ role: 'user', content: JSON.stringify({ now: clock(), findings: findings.map(({ id, severity, title, why, action, camera }) => ({ id, severity, title, why, camera, suggested_action: action })),
      house: houseBrief(s),
      calendar_today_and_tomorrow: ctx.calendarOk ? ctx.events : 'UNAVAILABLE (could not reach Google Calendar) — do not say the day is empty',
      open_todos: ctx.todosOk ? ctx.todos : 'UNAVAILABLE (could not reach the to-do list) — do not say there are none' }) }],
  });
  usage.calls++; usage.ms += Date.now() - t0;
  const inT = r.usage?.input_tokens || 0, outT = r.usage?.output_tokens || 0;
  usage.inputTokens += inT; usage.outputTokens += outT;
  usage.costUsd = (usage.costUsd || 0) + inT * SUMMARY_PRICE.in + outT * SUMMARY_PRICE.out; usage.costedCalls++;
  if (r.stop_reason === 'refusal') throw new Error('summary model refused');
  if (r.stop_reason === 'max_tokens') throw new Error('summary output was cut off');
  const text = r.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return JSON.parse(text).suggestions || [];
}

// Every action must pass validate(); invalid ones are dropped (the suggestion stays, without a button).
// The model may merge or soften findings but never escalate: "urgent" (the only level that can push a phone
// alert) is allowed only when a deterministic finding with that id was already urgent.
const normId = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
export function finalize(raw, findings = []) {
  const urgentIds = new Set(findings.filter((f) => f.severity === 'urgent').map((f) => normId(f.id)));
  const seen = new Set(), out = [], dropped = [];
  for (const x of raw) {
    let id = normId(x.id) || 'suggestion';
    while (seen.has(id)) id += '-2';
    seen.add(id);
    let sev = ['info', 'heads-up', 'urgent'].includes(x.severity) ? x.severity : 'info';
    if (sev === 'urgent' && !urgentIds.has(id)) sev = 'heads-up';
    const sg = { id, title: String(x.title || '').slice(0, 90), why: String(x.why || '').slice(0, 240), severity: sev };
    if (x.action && typeof x.action === 'object') {
      const params = Object.fromEntries(Object.entries(x.action.params || {}).filter(([, v]) => v !== null && v !== undefined));
      try { const v = validate(String(x.action.action || ''), params); sg.action = { action: v.action, params: v.params, label: v.label }; }
      catch (e) { dropped.push({ id, action: x.action, error: e.message }); }
    }
    if (sg.title) out.push(sg);
    if (out.length === 5) break;
  }
  return { suggestions: out, dropped };
}
const rank = { urgent: 0, 'heads-up': 1, info: 2 };
const fromFindings = (findings) => findings.slice().sort((a, b) => rank[a.severity] - rank[b.severity]).slice(0, 5)
  .map(({ id, title, why, severity, action }) => ({ id, title, why, severity, action }));

// ---------------------------------------------------------------- cost lookup (best effort)
async function fillCosts(usages) {
  const todo = Object.values(usages).filter((u) => u.uncosted.length);
  if (!todo.length) return;
  await sleep(2500);
  await Promise.all(todo.map(async (u) => {
    const infos = await Promise.allSettled(u.uncosted.map((id) => gateway.getGenerationInfo({ id })));
    for (const x of infos) if (x.status === 'fulfilled' && Number.isFinite(Number(x.value.totalCost))) { u.costUsd = (u.costUsd || 0) + Number(x.value.totalCost); u.costedCalls++; }
    const bad = infos.find((x) => x.status === 'rejected');
    if (bad) u.costError = errText(bad.reason);
  }));
}

// ---------------------------------------------------------------- run + trigger
const sig = (fs) => fs.map((f) => `${f.id}:${f.severity}`).sort().join('|');

export async function analyze(s, { digest = false, now = new Date(), skipContext = false, notify = true, prev = null, fresh = false } = {}) {
  const t0 = Date.now(), { date, hour } = localParts(now);
  const errors = [], durations = {};
  const usage = { vision: { model: VISION_MODEL(), ...newUsage() }, classifier: { model: CLASSIFIER_MODEL(), ...newUsage() }, summary: { model: SUMMARY_MODEL(), ...newUsage() } };

  let t = Date.now();
  const days = await loadDays(date);
  const ruleFindings = runRules(s, days, now);
  durations.rulesMs = Date.now() - t;

  t = Date.now();
  const cam = await runCameras(s, hour, usage.vision, usage.classifier, errors);
  durations.camerasMs = Date.now() - t;

  // a camera "light on" duplicates the rule when a daytime rule already caught it
  const findings = [...ruleFindings, ...cam.findings.filter((f) => !(f.id.startsWith('cam-light-') && ruleFindings.some((r) => r.id.startsWith('daytime-'))))];

  let suggestions = [], dropped = [], modelRan = false, ctxErrors = [], reused = false, context = null;
  if (!fresh && !digest && findings.length && prev?.findings && sig(prev.findings) === sig(findings) && Array.isArray(prev.suggestions)) {
    suggestions = prev.suggestions.filter((x) => x.id !== 'digest'); reused = true;
  } else if (findings.length || digest) {
    t = Date.now();
    const ctx = skipContext ? { events: [], todos: [], calendarOk: false, todosOk: false, errors: [] } : await loadContext();
    ctxErrors = ctx.errors; context = { calendarOk: ctx.calendarOk, todosOk: ctx.todosOk, events: ctx.events.length, todos: ctx.todos.length };
    try { const raw = await runSummary(s, findings, digest, ctx, usage.summary); modelRan = true; ({ suggestions, dropped } = finalize(raw, findings)); }
    catch (e) { usage.summary.errors++; errors.push({ step: 'summary', model: SUMMARY_MODEL(), error: errText(e) }); ({ suggestions, dropped } = finalize(fromFindings(findings), findings)); }
    durations.summaryMs = Date.now() - t;
  }
  const prevDigest = prev?.local?.date === date && (prev.suggestions || []).find((x) => x.id === 'digest');
  if (!digest && prevDigest && !suggestions.some((x) => x.id === 'digest')) suggestions = [prevDigest, ...suggestions];
  await fillCosts(usage).catch(() => {});
  const total = Object.values(usage).reduce((a, u) => ({ calls: a.calls + u.calls, inputTokens: a.inputTokens + u.inputTokens, outputTokens: a.outputTokens + u.outputTokens,
    costUsd: u.costUsd == null ? a.costUsd : (a.costUsd || 0) + u.costUsd }), { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: null });
  durations.totalMs = Date.now() - t0;

  const result = { ranAt: now.toISOString(), local: { date, hour }, digest, modelRan, reused, suggestions, findings,
    context, cameras: cam.cams, sentSlugs: cam.sent, droppedActions: dropped, usage: { ...usage, total }, durations,
    errors: [...errors, ...ctxErrors.map((e) => ({ step: 'context', error: e }))], summaryAt: s.pushedAt };
  if (notify) result.push = await notifyUrgent(result).catch((e) => ({ error: errText(e) }));
  return result;
}

async function notifyUrgent(result, now = new Date()) {
  const urgent = result.suggestions.filter((x) => x.severity === 'urgent');
  if (!urgent.length) return { skipped: 'no urgent suggestions' };
  if (!household().features.push) return { skipped: 'push feature off' };
  const { hour } = localParts(now);
  const quiet = cfg().quiet_hours || [22, 7];
  if (inHours(hour, quiet)) return { skipped: `quiet hours (${quiet[0]}:00–${quiet[1]}:00)` };
  const st = (await readJson(ST)).value || {};
  const fresh = urgent.filter((x) => !(st.pushed?.[x.id] && now - Date.parse(st.pushed[x.id]) < PUSH_DEDUP));
  if (!fresh.length) return { skipped: 'already pushed in the last 12 h' };
  const { listSubscriptions, sendPush, pushConfigured } = await import('./push.js');
  if (!pushConfigured()) return { skipped: 'VAPID keys not set' };
  const subs = await listSubscriptions();
  if (!subs.length) return { skipped: 'no subscribed devices' };
  const res = await sendPush(subs, { title: fresh.length === 1 ? fresh[0].title : `${fresh.length} urgent things at home`,
    body: fresh.length === 1 ? fresh[0].why : fresh.map((x) => x.title).join(' · '), url: '/#home', tag: 'hub-urgent' });
  await mutate(ST, (v) => { const n = v || {}; n.pushed = Object.fromEntries(Object.entries(n.pushed || {}).filter(([, iso]) => now - Date.parse(iso) < PUSH_DEDUP));
    for (const x of fresh) n.pushed[x.id] = now.toISOString(); return n; });
  return { ids: fresh.map((x) => x.id), ...res };
}

// Lock: state.json is claimed with an ETag (ifMatch) write, or create-only when it doesn't exist yet,
// so two pushes landing together can't both start a run.
async function claim(now, force) {
  const { value, etag } = await readJson(ST);
  const st = value || {};
  const since = (k) => (st[k] ? now - Date.parse(st[k]) : Infinity);
  if (!force && (since('lastOkAt') < EVERY() || since('lastStartedAt') < RETRY)) return null;
  const next = { ...st, lastStartedAt: now.toISOString() };
  try { await writeJson(ST, next, etag); } catch { return null; }
  return next;
}

// Called (via waitUntil) after every push. Cheap when there's nothing to do: one or two blob reads.
export async function afterPush(summary, { now = new Date(), force = false } = {}) {
  const out = {};
  out.rollup = await recordRollup(summary, now).catch((e) => ({ error: errText(e) }));
  if (!household().features.analyst) { out.analysis = { skipped: 'analyst feature off' }; return out; }
  const { date, hour } = localParts(now);
  const [from, to] = cfg().run_hours || [6, 22];
  if (!force && !inHours(hour, [from, to])) { out.analysis = { skipped: `outside ${from}:00–${to}:00` }; return out; }
  const st = await claim(now, force);
  if (!st) { out.analysis = { skipped: 'ran recently or another run is in progress' }; return out; }
  const digest = st.lastDigestDate !== date;
  try {
    const prev = (await readJson(LATEST).catch(() => ({ value: null }))).value;
    const result = await analyze(summary, { digest, now, prev, fresh: force });
    await put(LATEST, JSON.stringify(result), { access: 'private', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60 });
    await mutate(HIST, (v) => ({ runs: [...(v?.runs || []), {
      ranAt: result.ranAt, digest, findings: result.findings.map((f) => f.id), suggestions: result.suggestions.map((x) => `${x.severity}:${x.title}`),
      sentSlugs: result.sentSlugs, tokens: { in: result.usage.total.inputTokens, out: result.usage.total.outputTokens }, costUsd: result.usage.total.costUsd,
      ms: result.durations.totalMs, errors: result.errors.length } ].slice(-40) }));
    const failed = result.errors.some((e) => e.step === 'summary') || (result.sentSlugs.length && !result.cameras.length);
    await mutate(ST, (v) => ({ ...(v || {}), lastOkAt: failed ? (v?.lastOkAt || null) : result.ranAt, lastRunAt: result.ranAt,
      lastError: failed ? result.errors[0] : null, ...(digest && result.modelRan ? { lastDigestDate: date } : {}) }));
    out.analysis = { ranAt: result.ranAt, suggestions: result.suggestions.length, findings: result.findings.length, errors: result.errors.length, push: result.push };
  } catch (e) {
    await mutate(ST, (v) => ({ ...(v || {}), lastError: { step: 'run', error: errText(e), at: now.toISOString() } })).catch(() => {});
    out.analysis = { error: errText(e) };
  }
  return out;
}

// ---------------------------------------------------------------- read side (dashboard)
export async function loadAnalysis(now = new Date()) {
  const [{ value: latest }, { value: dis }] = await Promise.all([readJson(LATEST), readJson(DISMISSED)]);
  if (!latest) return { analysis: null };
  const hidden = new Set(Object.entries(dis || {}).filter(([, iso]) => now - Date.parse(iso) < DISMISS_FOR).map(([id]) => id));
  return { analysis: {
    ranAt: latest.ranAt, digest: latest.digest,
    suggestions: (latest.suggestions || []).filter((x) => !hidden.has(x.id)),
    dismissed: (latest.suggestions || []).filter((x) => hidden.has(x.id)).length,
    findings: (latest.findings || []).length,
    usage: { calls: latest.usage?.total?.calls ?? 0, inputTokens: latest.usage?.total?.inputTokens ?? 0, outputTokens: latest.usage?.total?.outputTokens ?? 0, costUsd: latest.usage?.total?.costUsd ?? null },
    errors: (latest.errors || []).length,
  } };
}
export async function dismiss(id, now = new Date()) {
  if (!/^[a-z0-9-]{1,64}$/.test(String(id || ''))) throw new Error('bad id');
  await mutate(DISMISSED, (v) => {
    const keep = Object.fromEntries(Object.entries(v || {}).filter(([, iso]) => now - Date.parse(iso) < 2 * DISMISS_FOR));
    keep[id] = now.toISOString(); return keep;
  });
  return { ok: true };
}
