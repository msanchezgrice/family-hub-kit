# CLAUDE.md

Read **AGENTS.md** first. It is the runbook for setting this kit up for a family (phases 0 to 8, each with an
exit check) and lists the hard rules: never type passwords or 2FA codes, never print secrets, secrets only in env
vars or 0600 files, ask before anything public, indoor camera frames never leave the house, confirm purchases,
and do not weaken Home Assistant security.

For a guided setup, use the skill in `.claude/skills/setup-family-hub/`.

Working on the code itself:
- `app/` is the Vercel project (static pages + Node functions). Tests: `cd app && npm test` (no network).
- `hub/` runs on the home computer (Python stdlib, launchd). Syntax: `python3 -m py_compile hub/bin/*.py`.
- Every family-specific value comes from `config/household.json` (gitignored) through `app/lib/household.js`
  (app) or `hub/bin/common.py` (hub). Do not hard-code names, entities, times or time zones.
- Before committing: `node scripts/sanitize-check.mjs` must pass.
