#!/usr/bin/env node
// Family Hub doctor: checks a setup without ever printing a secret value.
//
//   node scripts/doctor.mjs [--config config/household.json] [--offline] [--env-file app/.env.local] [--quiet]
//
// Always (offline too):
//   * the config validates against config/household.schema.json and the cross-field rules (app/lib/household.js)
//   * which app env vars are needed for the features you turned on, and which are present (names only), read from
//     the current environment and, if given, an env file (e.g. one written by `vercel env pull`)
//   * hub secret files in ~/.config/familyhub exist and are mode 0600 (if this is the hub computer)
// Online (default; skipped with --offline):
//   * Home Assistant answers at base_url with the hub token, and every entity named in the config exists
//   * the deployed app answers: /api/meta (branding), /signin (200), /api/dash (401 when signed out)
// --config-only stops after the config checks (used by hub/install.sh).
// Exit code 0 = no errors (warnings allowed), 1 = errors.
import { readFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const KIT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (k) => args.includes(k);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const OFFLINE = flag('--offline'), QUIET = flag('--quiet'), CONFIG_ONLY = flag('--config-only');

let errors = 0, warnings = 0;
const out = (s) => { if (!QUIET) console.log(s); };
const ok = (s) => out(`  ok    ${s}`);
const warn = (s) => { warnings++; console.log(`  warn  ${s}`); };
const fail = (s) => { errors++; console.log(`  FAIL  ${s}`); };
const head = (s) => out(`\n${s}`);

// ---------------------------------------------------------------- config
let cfgPath = opt('--config', path.join(KIT, 'config', 'household.json'));
if (!existsSync(cfgPath)) {
  const ex = path.join(KIT, 'config', 'household.example.json');
  if (opt('--config')) { console.log(`FAIL  no config at ${cfgPath}`); process.exit(1); }
  warn(`no config/household.json yet; checking the example instead (copy it and fill it in)`);
  cfgPath = ex;
}
head(`Config: ${path.relative(process.cwd(), cfgPath) || cfgPath}`);
let cfg;
try { cfg = JSON.parse(readFileSync(cfgPath, 'utf8')); } catch (e) { fail(`not valid JSON: ${e.message}`); process.exit(1); }
const { validate } = await import(pathToFileURL(path.join(KIT, 'app', 'lib', 'schema-lite.js')));
const { semanticErrors, normalize } = await import(pathToFileURL(path.join(KIT, 'app', 'lib', 'household.js')));
const schema = JSON.parse(readFileSync(path.join(KIT, 'config', 'household.schema.json'), 'utf8'));
const sErr = validate(schema, cfg);
sErr.forEach((e) => fail(`schema: ${e}`));
if (!sErr.length) ok('matches household.schema.json');
const xErr = semanticErrors(cfg);
xErr.forEach((e) => fail(e));
if (!xErr.length && !sErr.length) ok('cross-field checks');
try { Intl.DateTimeFormat('en', { timeZone: cfg.timezone }); ok(`timezone ${cfg.timezone}`); } catch { fail(`timezone "${cfg.timezone}" is not a valid IANA zone`); }
if (sErr.length) { console.log(`\n${errors} error(s). Fix the config first.`); process.exit(1); }
const C = normalize(cfg);
const F = C.features;
if (/REPLACE_WITH|example\.com/.test(JSON.stringify(cfg)) && !cfgPath.endsWith('example.json')) warn('the config still contains placeholder values (REPLACE_WITH… or example.com)');

if (CONFIG_ONLY) { console.log(errors ? `${errors} error(s)` : '  config ok'); process.exit(errors ? 1 : 0); }

// ---------------------------------------------------------------- env var names (never values)
head('App environment (names only)');
const envNames = new Set(Object.keys(process.env).filter((k) => process.env[k]));
const envFile = opt('--env-file');
if (envFile) {
  if (!existsSync(envFile)) fail(`env file ${envFile} not found`);
  else for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m && m[2].replace(/^["']|["']$/g, '')) envNames.add(m[1]);
    else if (m) warn(`${m[1]} is empty in ${path.basename(envFile)} (Vercel "sensitive" vars always pull empty; check them in the dashboard instead)`);
  }
}
const need = [
  ['HOUSEHOLD_CONFIG', 'this config as one JSON string (scripts/household-env.mjs)', true],
  ['LINK_SECRET', 'signs sessions and week links (32+ random chars)', true],
  ['GOOGLE_CLIENT_ID', 'Google sign-in + calendar', true],
  ['GOOGLE_CLIENT_SECRET', 'Google sign-in + calendar', true],
  ['GOOGLE_REFRESH_TOKEN', 'calendar/tasks access (scripts/get-google-token.mjs)', true],
  ['BLOB_READ_WRITE_TOKEN', 'private Blob store (home summary, commands, rate limits)', true],
  ['HOME_PUSH_SECRET', 'shared with the hub (~/.config/familyhub/home_push_secret)', true],
  ['CRON_SECRET', 'Vercel cron auth for the weekly email', F.weekly_email],
  ['ANTHROPIC_API_KEY', 'chat, desk helper, analyst summaries', F.chat || F.desk || F.projector || F.analyst],
  ['RESEND_API_KEY', 'weekly email sender (else Gmail send scope)', F.weekly_email],
  ['MAIL_FROM', 'weekly email From address on your verified domain', F.weekly_email],
  ['VAPID_PUBLIC_KEY', 'push alerts (npx web-push generate-vapid-keys)', F.push],
  ['VAPID_PRIVATE_KEY', 'push alerts', F.push],
  ['GEMINI_API_KEY', 'projector live voice', F.projector],
  ['AI_GATEWAY_API_KEY', 'analyst vision + desk speech via AI Gateway (not needed on Vercel with OIDC)', false],
];
const inVercel = !!process.env.VERCEL;
for (const [name, why, required] of need) {
  if (envNames.has(name)) ok(`${name} set`);
  else if (required) (envFile || inVercel ? fail : warn)(`${name} not set here: ${why}`);
}
if (!envFile && !inVercel) out('  (checked this shell only; pass --env-file to check a pulled Vercel env file)');
if (envNames.has('HOUSEHOLD_CONFIG') && process.env.HOUSEHOLD_CONFIG) {
  try { const live = JSON.parse(process.env.HOUSEHOLD_CONFIG); if (JSON.stringify(live) !== JSON.stringify(cfg)) warn('HOUSEHOLD_CONFIG in this shell differs from the config file (re-run scripts/household-env.mjs)'); }
  catch { fail('HOUSEHOLD_CONFIG is not valid JSON'); }
}

// ---------------------------------------------------------------- hub secrets (only meaningful on the hub)
head('Hub secrets (~/.config/familyhub)');
const SEC = path.join(os.homedir(), '.config', 'familyhub');
if (!existsSync(SEC)) out('  (not found: fine if this is not the hub computer)');
else {
  const want = ['ha_token', 'home_push_secret', ...(F.tablet ? ['tablet_key'] : []), ...(F.trmnl ? ['trmnl_webhook'] : [])];
  for (const f of want) {
    const p = path.join(SEC, f);
    if (!existsSync(p)) { fail(`${f} missing (run hub/install.sh)`); continue; }
    const mode = statSync(p).mode & 0o777;
    if (mode & 0o077) fail(`${f} is mode ${mode.toString(8)}; run chmod 600 ${p}`);
    else if (!statSync(p).size) fail(`${f} is empty`);
    else ok(`${f} present, mode 600`);
  }
}

// ---------------------------------------------------------------- online checks
if (OFFLINE) {
  head('Online checks skipped (--offline)');
} else {
  const get = async (url, opts = {}) => {
    const r = await fetch(url, { ...opts, redirect: 'manual', signal: AbortSignal.timeout(8000) });
    return r;
  };
  head(`Home Assistant: ${C.home_assistant.base_url}`);
  const tokPath = path.join(SEC, 'ha_token');
  if (!existsSync(tokPath)) warn('no hub token at ~/.config/familyhub/ha_token; skipping Home Assistant checks');
  else {
    const token = readFileSync(tokPath, 'utf8').trim();
    try {
      const r = await get(`${C.home_assistant.base_url}/api/`, { headers: { Authorization: `Bearer ${token}` } });
      if (r.status === 200) ok('API reachable with the hub token');
      else if (r.status === 401) fail('token rejected (401). Make a new long-lived token in your HA profile.');
      else fail(`unexpected HTTP ${r.status}`);
      if (r.status === 200) {
        const states = new Set((await (await get(`${C.home_assistant.base_url}/api/states`, { headers: { Authorization: `Bearer ${token}` } })).json()).map((s) => s.entity_id));
        const named = new Set();
        const add = (e) => { if (typeof e === 'string' && /^[a-z_]+\.[a-z0-9_]+$/.test(e)) named.add(e); };
        for (const a of C.actions || []) { (a.entities || []).forEach(add); (a.zones || []).forEach(add); add(a.entity); }
        for (const t of C.dashboard?.tiles || []) { add(t.entity); Object.values(t.sensors || {}).forEach(add); (t.items || []).forEach((i) => add(i.entity)); (t.zones || []).forEach(add);
          ['category_entity', 'fan_entity', 'filter_life_entity', 'rain_sensor_entity', 'rain_delay_entity', 'wan_entity', 'down_entity', 'up_entity', 'humidity_entity'].forEach((k) => add(t[k])); }
        for (const c of C.cameras || []) { add(c.entity); add(c.activity_entity); }
        add(C.home_assistant.weather_entity);
        (C.home_assistant.calendar_entities || []).forEach((c) => add(c.entity));
        const missing = [...named].filter((e) => !states.has(e));
        if (missing.length) missing.forEach((e) => fail(`entity not found in Home Assistant: ${e}`));
        else ok(`all ${named.size} configured entities exist`);
      }
    } catch (e) {
      fail(`cannot reach Home Assistant (${e.cause?.code || e.message}). On the hub, check base_url; from elsewhere this is expected.`);
    }
  }
  head(`App: ${C.public_url}`);
  try {
    const m = await get(`${C.public_url}/api/meta`);
    const j = m.ok ? await m.json() : null;
    if (j?.productName) ok(`/api/meta answers (${j.productName})`); else fail(`/api/meta HTTP ${m.status}`);
    if (j && j.productName !== C.product_name) warn(`deployed product name "${j.productName}" differs from the config (redeploy after updating HOUSEHOLD_CONFIG)`);
    const s = await get(`${C.public_url}/signin`);
    if (s.status === 200) ok('/signin 200'); else fail(`/signin HTTP ${s.status}`);
    const d = await get(`${C.public_url}/api/dash`);
    if (d.status === 401) ok('/api/dash requires sign-in (401)'); else fail(`/api/dash returned ${d.status} without a session (expected 401)`);
  } catch (e) {
    fail(`cannot reach the app (${e.cause?.code || e.message})`);
  }
}

console.log(`\n${errors ? `${errors} error(s)` : 'No errors'}${warnings ? `, ${warnings} warning(s)` : ''}.`);
process.exit(errors ? 1 : 0);
