// The ONE place the app reads household settings and secrets from.
//
// Settings: config/household.json, delivered to Vercel as the env var HOUSEHOLD_CONFIG (the whole JSON).
//   Why an env var and not a bundled file: config/household.json is gitignored (it holds emails and
//   calendar ids), so a git-connected deploy would never see it, and an env var keeps personal data out of
//   the repo and out of build artifacts. It is also the seam for a hosted version: replace loadRaw() with a
//   per-tenant lookup and nothing else changes (see docs/HOSTED.md).
//   Local dev and tests: HOUSEHOLD_CONFIG_FILE=<path>, else ../../config/household.json if present.
// Secrets: environment variables only, read through secret(). Never put a secret in the JSON.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULTS = {
  product_name: 'Family Hub',
  short_name: 'Hub',
  locale: 'en-US',
  units: 'imperial',
  auth: { allowed_emails: [], session_days: 30 },
  google: { calendars: [], holidays_calendar: 'en.usa#holiday@group.v.calendar.google.com', tasks_list: 'Family' },
  planner: {
    school_days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], dropoff_by: '08:30', pickup_by: '15:00',
    date_night: { enabled: true, days: ['Fri', 'Sat'], start: '18:30', end: '22:30' }, helpers: ['Babysitter'],
  },
  weekly_email: { recipients: [], day: 'Sun', send_hour: 8, reminder_hour: 19 },
  home_assistant: { base_url: '', fallback_url: null, weather_entity: null, calendar_entities: [] },
  dashboard: { tiles: [] },
  actions: [],
  cameras: [],
  pets: [],
  features: {
    planner: true, chat: true, push: true, weekly_email: true, analyst: false, desk: true, projector: false,
    trmnl: false, pet_tracker: false, house_log: false, tablet: true, wall_page: false,
  },
  analyst: {
    run_hours: [6, 22], quiet_hours: [22, 7], min_minutes_between_runs: 13, daytime_off: [],
    climate_action: null, purifier_action: null, rain_delay_action: null,
    comfort_setpoint: 68, cold_night_below: 40, cold_inside_below: 62, freeze_below: 34,
    pet_missing_hours: 24, camera_stale_hours: 24,
    vision_model: 'google/gemini-2.5-flash-lite', classifier_model: 'typesafe-ai/jev', summary_model: 'claude-haiku-5-5',
  },
  chat: { model: 'claude-opus-5-5', effort: 'low' },
  desk: {
    age_band: '6-12', modes: ['homework', 'soldering'],
    phone_model: 'claude-sonnet-5-5', projector_model: 'claude-opus-5-5', refine_model: 'claude-sonnet-5-5',
    live_models: ['gemini-4-live', 'gemini-3.8-live', 'gemini-2.5-flash-native-audio-latest'], live_voice: 'Aoede',
    daily_live_minutes: 120, stt_model: 'openai/gpt-4o-mini-transcribe', tts_model: 'openai/tts-1', tts_voice: 'nova',
    audio_zero_data_retention: true,
  },
  projector: { active_from: '07:00', active_to: '21:00', quiet_minutes: 2, greeting: 'spoken' },
};

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
function merge(base, over) {
  if (!isObj(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isObj(base?.[k]) && isObj(v) ? merge(base[k], v) : v;
  return out;
}

function loadRaw() {
  if (process.env.HOUSEHOLD_CONFIG) return JSON.parse(process.env.HOUSEHOLD_CONFIG);
  const file = process.env.HOUSEHOLD_CONFIG_FILE || path.join(HERE, '..', '..', 'config', 'household.json');
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  throw new Error('Household settings missing: set HOUSEHOLD_CONFIG (the JSON of config/household.json).');
}

let cached = null;
// `ctx` is unused in the single-household build. A hosted build would resolve the tenant from it.
export function household(ctx) { // eslint-disable-line no-unused-vars
  if (!cached) cached = normalize(loadRaw());
  return cached;
}
export function setHouseholdForTests(raw) { cached = raw == null ? null : normalize(raw); }

export function normalize(raw) {
  const c = merge(DEFAULTS, raw || {});
  if (!c.timezone) throw new Error('household: timezone is required');
  c.auth.allowed_emails = (c.auth.allowed_emails || []).map((e) => String(e).trim().toLowerCase()).filter(Boolean);
  c.public_url = String(c.public_url || '').replace(/\/+$/, '');
  return c;
}

// Secrets: env only. A hosted build would read the tenant's encrypted secret store here.
export function secret(name, ctx) { // eslint-disable-line no-unused-vars
  const v = process.env[name];
  return v == null || v === '' ? null : v;
}

// ---- convenience views
export const tz = () => household().timezone;
export const productName = () => household().product_name;
export const feature = (name) => !!household().features[name];
export const members = () => household().members || [];
export const adults = () => members().filter((m) => m.role !== 'child');
export const parents = () => members().filter((m) => m.role === 'parent');
export const children = () => members().filter((m) => m.role === 'child');
export const parentNames = () => (parents().length ? parents() : adults()).map((m) => m.name);
export const allowedEmails = () => household().auth.allowed_emails;
export const calendars = () => household().google.calendars || [];
export const writeCalendar = () => (calendars().find((c) => c.write) || calendars().find((c) => c.kind === 'family') || calendars()[0])?.id || null;
export const publicUrl = () => process.env.PUBLIC_URL_OVERRIDE || household().public_url;
export const actionsList = () => household().actions || [];
export const cameras = () => household().cameras || [];
// Outdoor cameras whose stills may be shown on the web dashboard (indoor never).
export const pushableCameras = () => cameras().filter((c) => c.indoor === false && c.push_snapshot !== false);
// Outdoor cameras the human opted in to cloud vision for (default none).
export const cloudVisionCameras = () => cameras().filter((c) => c.indoor === false && c.cloud_vision === true);

// "about 6 to 12": from the children's age bands, else desk.age_band.
export function deskAgeText() {
  const bands = children().map((m) => m.age_band).filter(Boolean).map((b) => b.split('-').map(Number));
  const [lo, hi] = bands.length
    ? [Math.min(...bands.map((b) => b[0])), Math.max(...bands.map((b) => b[1]))]
    : String(household().desk.age_band || '6-12').split('-').map(Number);
  return `about ${lo} to ${hi}`;
}

// What the browser may see. Signed-out: only branding. Signed-in: no emails, no calendar ids, no URLs.
export function publicMeta(authed) {
  const c = household();
  const base = { productName: c.product_name, shortName: c.short_name, locale: c.locale };
  if (!authed) return base;
  return {
    ...base,
    timezone: c.timezone, units: c.units,
    features: c.features,
    parents: parentNames(),
    helpers: c.planner.helpers,
    planner: { schoolDays: c.planner.school_days, dateNight: !!c.planner.date_night?.enabled },
    calendars: [...new Set(calendars().map((x) => x.kind))],
    tiles: (c.dashboard.tiles || []).map((t) => ({ id: t.id, type: t.type, title: t.title })),
    actions: actionsList().map((a) => ({
      id: a.id, label: a.label, kind: a.kind, confirm: !!a.confirm, min: a.min, max: a.max, unit: a.unit,
      presets: a.presets, zones: a.zones ? a.zones.length : undefined, maxMinutes: a.max_minutes,
      entities: a.kind === 'toggle' ? a.entities : (a.entity ? [a.entity] : undefined),
    })),
    pets: (c.pets || []).map((p) => ({ name: p.name, species: p.species })),
    weeklyEmail: { day: c.weekly_email.day, sendHour: c.weekly_email.send_hour, reminderHour: c.weekly_email.reminder_hour },
    quietHours: c.analyst.quiet_hours,
    desk: { modes: c.desk.modes, dailyLiveMinutes: c.desk.daily_live_minutes },
    // keys match the projector page's own settings object so they can seed it directly
    projector: { hoursFrom: c.projector.active_from, hoursTo: c.projector.active_to, quietMin: c.projector.quiet_minutes, greet: c.projector.greeting, capMin: c.desk.daily_live_minutes },
  };
}

// Cross-field checks the JSON schema cannot express. Returns a list of human-readable problems.
export const REFUSED_DOMAINS = ['lock', 'alarm_control_panel', 'cover', 'camera', 'siren', 'valve'];
export function semanticErrors(raw) {
  const errs = [];
  const c = raw || {};
  const ids = new Set();
  for (const a of c.actions || []) {
    if (ids.has(a.id)) errs.push(`actions: duplicate id "${a.id}"`);
    ids.add(a.id);
    const ents = [...(a.entities || []), ...(a.entity ? [a.entity] : []), ...(a.zones || [])];
    for (const e of ents) if (REFUSED_DOMAINS.includes(e.split('.')[0])) errs.push(`actions.${a.id}: ${e} is a ${e.split('.')[0]} entity; locks, alarms, covers, valves and cameras are never controllable from the hub`);
    const need = { toggle: ['entities'], climate_setpoint: ['entity', 'min', 'max'], irrigation_run: ['zones', 'max_minutes', 'service'], number_set: ['entity', 'min', 'max'], scene: ['entity'], script: ['entity'] }[a.kind] || [];
    for (const k of need) if (a[k] == null) errs.push(`actions.${a.id}: kind ${a.kind} needs "${k}"`);
    if (a.min != null && a.max != null && a.min > a.max) errs.push(`actions.${a.id}: min > max`);
    if (a.kind === 'scene' && a.entity && !a.entity.startsWith('scene.')) errs.push(`actions.${a.id}: scene entity must start with scene.`);
    if (a.kind === 'script' && a.entity && !a.entity.startsWith('script.')) errs.push(`actions.${a.id}: script entity must start with script.`);
  }
  const an = c.analyst || {};
  for (const k of ['climate_action', 'purifier_action', 'rain_delay_action']) if (an[k] && !ids.has(an[k])) errs.push(`analyst.${k}: no action with id "${an[k]}"`);
  for (const r of an.daytime_off || []) if (!ids.has(r.action)) errs.push(`analyst.daytime_off: no action with id "${r.action}"`);
  for (const m of c.members || []) {
    if (m.role === 'child' && m.email) errs.push(`members.${m.id}: do not store an email for a child`);
    if (m.role !== 'child' && m.age_band) errs.push(`members.${m.id}: age_band is for children only`);
  }
  const allowed = new Set((c.auth?.allowed_emails || []).map((e) => e.toLowerCase()));
  for (const m of c.members || []) if (m.email && !allowed.has(m.email.toLowerCase())) errs.push(`members.${m.id}: email is not in auth.allowed_emails (they could not sign in)`);
  const cams = c.cameras || [];
  const slugs = new Set();
  for (const cam of cams) {
    if (slugs.has(cam.slug)) errs.push(`cameras: duplicate slug "${cam.slug}"`);
    slugs.add(cam.slug);
    if (cam.indoor && cam.cloud_vision) errs.push(`cameras.${cam.slug}: indoor cameras can never use cloud vision`);
    if (cam.indoor && cam.push_snapshot) errs.push(`cameras.${cam.slug}: indoor camera snapshots never leave the house`);
  }
  const camEnts = new Set(cams.map((x) => x.entity));
  for (const p of c.pets || []) for (const e of p.cameras || []) if (!camEnts.has(e)) errs.push(`pets.${p.name}: camera ${e} is not in cameras[]`);
  const species = (c.pets || []).map((p) => p.species);
  if (new Set(species).size !== species.length) errs.push('pets: one pet per species (the on-device detector cannot tell two cats apart)');
  const writers = (c.google?.calendars || []).filter((x) => x.write);
  if ((c.google?.calendars || []).length && writers.length !== 1) errs.push('google.calendars: mark exactly one calendar with "write": true');
  const tids = new Set();
  for (const t of c.dashboard?.tiles || []) {
    if (tids.has(t.id)) errs.push(`dashboard.tiles: duplicate id "${t.id}"`);
    tids.add(t.id);
    const need = { air: ['sensors'], climate: ['entity'], devices: ['items'], sensors: ['items'], irrigation: ['zones'], network: ['wan_entity'] }[t.type] || [];
    for (const k of need) if (t[k] == null) errs.push(`dashboard.tiles.${t.id}: type ${t.type} needs "${k}"`);
  }
  const f = c.features || {};
  if (f.analyst && !(c.home_assistant?.base_url)) errs.push('features.analyst needs home_assistant (the analyst reads the hub snapshot)');
  if (f.pet_tracker && !(c.pets || []).length) errs.push('features.pet_tracker is on but pets[] is empty');
  if (f.weekly_email && !(c.weekly_email?.recipients || []).length) errs.push('features.weekly_email is on but weekly_email.recipients is empty');
  if ((f.planner || f.chat) && !(c.google?.calendars || []).length) errs.push('features.planner/chat need at least one Google calendar in google.calendars');
  return errs;
}
