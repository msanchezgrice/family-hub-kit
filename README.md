# Family Hub Kit

Build your own private family hub: the week's calendar, school runs and date night, a shared to-do list, the
house at a glance (air, thermostat, lights, sprinklers, cameras, pets), a few safe one-tap controls, an "Ask"
box, and a homework helper with an optional desk projector. One web app for the adults' phones, one always-on
computer at home, Home Assistant underneath.

It is built to be set up by an AI coding agent with you in the loop: open the repo in Claude Code (or any agent
that reads `AGENTS.md`) and say "set up my family hub".

| Week view | Home view | Desk helper |
|---|---|---|
| ![Week view (placeholder)](docs/screenshots/week.png) | ![Home view (placeholder)](docs/screenshots/home.png) | ![Desk helper (placeholder)](docs/screenshots/desk.png) |

*(Screenshots are placeholders: add your own with demo data, never your real calendar.)*

## How it fits together

```
 phones / laptops                       Vercel (app/)                          home network
 ----------------                       -------------                          ------------
 Google sign-in  ───────────────▶  static pages + Node functions                Home Assistant
 Week · Home · Ask · Desk          ├─ Google Calendar / Tasks (refresh token)      ▲  REST (LAN)
                                    ├─ private Blob: home summary, command queue    │
                                    ├─ Claude (chat, desk, analyst summary)     hub computer (hub/)
                                    ├─ AI Gateway (outdoor vision opt-in, STT/TTS) ├─ home_bridge.py push ──▶ /api/home/push
                                    └─ web push, weekly email (Resend)            ├─ home_bridge.py poll ◀── /api/home/commands
                                              ▲                                    ├─ tablet + wall pages (LAN only)
                                              └──── outbound HTTPS only ───────────┤─ pet tracker (on-device)
                                                                                   └─ house log (SQLite, local)
```

The hub only makes **outbound** HTTPS calls; nothing on your network is exposed to the internet. Details in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Features (each one is a switch in `config/household.json`)

- **planner**: school drop-off/pick-up and an optional date-night prompt, written to your Google Calendar.
- **weekly_email**: a planning email on the day and hour you choose, plus a reminder if answers are missing.
- **chat**: ask about the week, add events and to-dos, run allow-listed home actions.
- **push**: urgent house alerts on phones that installed the web app, with quiet hours.
- **analyst**: rule checks (lights left on, cold night with heat off, sprinklers before rain or a freeze, air
  quality, missing pet, stale camera) and, only for outdoor cameras you opt in, a cloud vision check.
- **desk** / **projector**: a homework and soldering helper that points at the answer, on a phone or projected
  onto the desk, with live voice.
- **pet_tracker**: on-device cat/dog sightings on your own cameras.
- **trmnl**, **wall_page**, **tablet**: the calendar or the full dashboard on screens at home.
- **house_log**: keeps Home Assistant's history longer, locally, with a size cap.

Home controls are an explicit allow-list (toggles, thermostat set point, sprinkler zone runs, number values,
scenes, scripts). Locks, alarms, garage doors, valves, sirens and cameras are refused by design.

## Hardware (generic)

- Home Assistant hardware (a small HA box or a spare computer).
- An always-on Mac for the hub (a mini, or an old laptop on power).
- Whatever Home Assistant already supports in your house: thermostat, air purifier/sensor, smart plugs or
  lights, sprinkler controller, cameras.
- Optional: a wall tablet or paper-like e-ink tablet, a TRMNL display, a small projector + USB webcam for the desk.

See [docs/HARDWARE.md](docs/HARDWARE.md).

## Privacy model, briefly

Indoor camera frames never leave the house. Outdoor stills reach the app only if you allow it per camera, and a
cloud model only if you opt that camera in. Kids' audio and video stream only during a session they started, with
a visible indicator. Only listed adult Google accounts can sign in; children have no accounts and no stored email.
Secrets live in Vercel env vars and 0600 files, never in the repo. Full write-up: [docs/PRIVACY.md](docs/PRIVACY.md).

## What it costs (qualitatively)

- **Free tiers cover the base**: Vercel Hobby, Google Calendar/Tasks APIs, Home Assistant, Resend's free tier.
- **Pay as you go**: Claude for chat, desk and analyst summaries; Gemini for projector live voice; AI Gateway for
  vision and speech. Light family use is typically a few dollars a month; the projector's live mode is the most
  expensive part, which is why it has a daily minutes cap.
- **Vercel Pro** only if you want hourly crons (the weekly email can run on Hobby with a fixed daily schedule).

## Quick start

```bash
cp config/household.example.json config/household.json   # then fill it in (AGENTS.md phase 0)
node scripts/doctor.mjs --offline                         # validate
cd app && npm install && npm test && cd ..                # optional: run the tests
# deploy app/ to Vercel, set env vars from .env.example    (phase 2)
node scripts/household-env.mjs | vercel env add HOUSEHOLD_CONFIG production
hub/install.sh --dry-run && hub/install.sh                # on the home computer (phase 4)
node scripts/doctor.mjs                                   # verify (phase 8)
```

Or just ask your agent to follow [AGENTS.md](AGENTS.md).

## Repository

```
app/       Vercel project: public/ pages, api/ functions, lib/ shared code, test/
hub/       home computer: bin/ Python scripts, web/ LAN pages, swift/ helpers (source), launchd/ templates, install.sh
config/    household.example.json + household.schema.json (your household.json is gitignored)
scripts/   doctor, sanitize-check, get-google-token, household-env, make-icons
docs/      architecture, privacy, hardware, troubleshooting, hosted (multi-household) plan
```

License: MIT.
