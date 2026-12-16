#!/usr/bin/env node
// Validates config/household.json and prints it as ONE line of JSON, ready for the HOUSEHOLD_CONFIG env var.
// The config holds names and e-mail addresses but no secrets. Pipe it straight into Vercel:
//
//   node scripts/household-env.mjs | vercel env add HOUSEHOLD_CONFIG production
//   (to replace an existing value: vercel env rm HOUSEHOLD_CONFIG production -y, then the line above)
//
// Options: --config <path>   (default config/household.json)
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const KIT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const i = process.argv.indexOf('--config');
const file = i >= 0 ? process.argv[i + 1] : path.join(KIT, 'config', 'household.json');
const cfg = JSON.parse(readFileSync(file, 'utf8'));
const { validate } = await import(pathToFileURL(path.join(KIT, 'app', 'lib', 'schema-lite.js')));
const { semanticErrors } = await import(pathToFileURL(path.join(KIT, 'app', 'lib', 'household.js')));
const errs = [...validate(JSON.parse(readFileSync(path.join(KIT, 'config', 'household.schema.json'), 'utf8')), cfg), ...semanticErrors(cfg)];
if (errs.length) { console.error('Config has problems; fix them first:\n  ' + errs.join('\n  ')); process.exit(1); }
const line = JSON.stringify(cfg);
if (line.length > 60000) { console.error('Config is too large for one env var (64 KB limit).'); process.exit(1); }
process.stdout.write(line);
if (process.stdout.isTTY) process.stdout.write('\n');
