---
name: setup-family-hub
description: Set up the Family Hub kit for a household end to end - interview, accounts, deploy the web app, Google sign-in and calendar, Home Assistant and the hub computer, dashboard tiles and actions, optional features, desk helper and projector, then verify with the doctor. Use when someone asks to install, configure, set up or extend their family hub.
---

# Set up a Family Hub

The full runbook is **AGENTS.md** at the repository root. Follow it phase by phase; do not skip exit checks.
This skill is the short version for keeping your place.

## Before you start
- Read the hard rules in AGENTS.md. In short: the person types every password and 2FA code themselves; never
  print or echo a secret; secrets live only in Vercel env vars or 0600 files under `~/.config/familyhub/`;
  ask before anything becomes public (domains, OAuth publishing, sharing); indoor camera frames never leave the
  house; outdoor frames go to a cloud model only if the household opts in per camera; kids' audio/video streams
  only during an active session with a visible indicator; confirm before any purchase; never weaken Home
  Assistant security (no exposing it to the internet, no admin tokens where a normal user will do).
- Work in the user's copy of this repository. `config/household.json` is gitignored; keep it that way.

## Phases (details and exit checks in AGENTS.md)
0. **Interview**: fill `config/household.json` from `config/household.example.json` with the household's
   answers. Exit: `node scripts/doctor.mjs --offline` has no errors.
1. **Prerequisites and accounts**: Vercel, Google Cloud project, Home Assistant, optional Anthropic / Resend /
   Gemini / TRMNL. Exit: every account the chosen features need exists.
2. **Deploy the app**: Vercel project with root `app/`, private Blob store, env vars from `.env.example`,
   `HOUSEHOLD_CONFIG` via `scripts/household-env.mjs`. Exit: `/api/meta` shows the product name.
3. **Google sign-in and calendar**: OAuth client, consent screen in production, refresh token via
   `scripts/get-google-token.mjs`. Exit: an adult signs in and sees the week.
4. **Home Assistant and the hub**: HA user + token, `hub/install.sh`. Exit: Home tab shows data less than
   15 minutes old.
5. **Tiles and actions**: map real entity ids into `dashboard.tiles` and `actions`. Exit: a toggle round-trips
   from the app to the device and back.
6. **Optional features**: weekly email, chat, push, analyst, pet tracker, TRMNL, wall page, house log.
   Exit: each enabled feature's check in AGENTS.md passes.
7. **Desk helper and projector**. Exit: one homework question answered; projector marks land on target.
8. **Verify**: `node scripts/doctor.mjs` (online) has no errors; walk the checklist in AGENTS.md.

After any config change: re-run `scripts/household-env.mjs` into Vercel and redeploy, and re-run
`hub/install.sh` on the hub.
