# AGENTS.md: setting up a Family Hub

This is the runbook for an AI coding agent (or a patient human) setting up this kit for one household.
Work through the phases in order. Each phase ends with an **exit check**; do not start the next phase until it
passes. When something fails, look in `docs/TROUBLESHOOTING.md` before improvising.

## Hard rules

These apply in every phase. If a step seems to require breaking one, stop and ask the person.

1. **Never type passwords or 2FA codes.** Open the page, tell the person what to do, and wait. That includes
   Google, Vercel, Home Assistant, Apple ID, Wi-Fi, router and camera-vendor sign-ins.
2. **Never print secrets.** Do not `cat`, `echo`, log, paste into chat, or put a secret on a command line where it
   lands in shell history. Move secrets file-to-command with redirection (`vercel env add NAME production < file`)
   or let a tool prompt for them with hidden input (`hub/install.sh` does).
3. **Secrets live only in environment variables (Vercel) or 0600 files** under `~/.config/familyhub/` on the hub.
   Never in `config/household.json`, never in git, never in a chat message, never in a screenshot.
4. **Ask before anything public**: buying or attaching a domain, publishing the Google OAuth app, making a
   repository public, sharing a link outside the household, enabling a webhook that accepts outside traffic.
5. **Indoor camera frames never leave the house.** The hub never uploads indoor stills; the app refuses them.
   Do not add code paths, models or services that send indoor images or audio anywhere.
6. **Outdoor frames go to a cloud model only if the household opted in**, per camera (`cloud_vision: true`).
   The default is no camera.
7. **Kids' audio and video stream only during an active session with a visible indicator** (desk helper,
   projector live mode). No background listening, no recordings kept.
8. **Confirm before any purchase or paid plan** (hardware, domains, Vercel Pro, API credits). State the price.
9. **Do not weaken Home Assistant security.** Do not expose HA to the internet, open router ports, disable
   authentication, or use an owner/admin token when a normal user works. Locks, alarms, garage doors/covers,
   valves, sirens and cameras are not controllable from the hub, by design; do not add them.
10. **The household decides.** When an answer would change what is collected, who can sign in, or what a child
    sees, ask instead of guessing.

## Where things live

| Path | What |
|---|---|
| `config/household.example.json` | Every setting, with neutral example values. Copy to `config/household.json` (gitignored). |
| `config/household.schema.json` | JSON Schema for the settings. `scripts/doctor.mjs` validates against it. |
| `app/` | The web app (Vercel project root). Reads settings from the `HOUSEHOLD_CONFIG` env var. |
| `hub/` | Scripts for the always-on home computer (macOS, launchd). `hub/install.sh` installs them to `~/familyhub`. |
| `scripts/` | `doctor.mjs`, `sanitize-check.mjs`, `get-google-token.mjs`, `household-env.mjs`, `make-icons.mjs`. |
| `.env.example`, `hub/secrets.example/` | The names of every secret and where each comes from. |

## Phase 0: Interview

Goal: a complete `config/household.json`.

1. `cp config/household.example.json config/household.json`
2. Ask the household, in plain words, and fill in:
   - Product name they want on the screen (default "Family Hub") and a short name for the home-screen icon.
   - **Time zone** (required; IANA name such as `America/New_York`), locale, units.
   - Adults: first name, role (`parent` or `adult`), the Google account email each will sign in with.
     Children: first name and an age band (`3-5`, `6-9`, `10-12`, `13-17`). **No email addresses for children.**
   - `auth.allowed_emails`: exactly the adults who may sign in.
   - Which Google calendar is the shared family calendar (the app writes plans there) and, optionally, a kids'
     activities calendar. Calendar ids come from Google Calendar > Settings > the calendar > "Integrate calendar".
   - School days, drop-off and pick-up deadlines, whether they want a date-night prompt, helpers' names.
   - Weekly email: who gets it, which day and hour (local time).
   - Which features they want (see the table in phase 6). Start small; everything can be turned on later.
   - Cameras: for each, indoor or outdoor; whether outdoor stills may appear in the app (`push_snapshot`); whether
     the analyst may send them to a cloud vision model (`cloud_vision`, default false). Pets, if any.
3. Leave `dashboard.tiles` and `actions` as examples for now; phase 5 fills them from real entity ids.

**Exit check:** `node scripts/doctor.mjs --offline` reports no errors (warnings about env vars are expected now).

## Phase 1: Prerequisites and accounts

Needed by everyone:
- A computer that stays on at home: a Mac (mini or laptop on power) running macOS 13+ with `python3` 3.9+
  (`xcode-select --install`). Linux works for the scripts but the installer targets launchd.
- Home Assistant on the home network (Home Assistant Green/Yellow, or HA OS on a spare machine), with the
  integrations for the devices the household wants on the dashboard.
- Node.js 24 on the setup computer, and the Vercel CLI (`npm i -g vercel`).
- A Vercel account (Hobby works; see the cron note in phase 6). The person signs in themselves: `vercel login`.
- A Google account that owns or can edit the family calendar, and a Google Cloud project (free).

Per feature (only if chosen):
- `chat`, `desk`, `projector`, `analyst`: an Anthropic API key.
- `weekly_email`: a Resend account with a verified sending domain (or the Gmail send scope; see troubleshooting).
- `projector`: a Gemini API key, a small projector and a USB webcam.
- `analyst` vision and desk speech: Vercel AI Gateway (automatic on Vercel via OIDC).
- `trmnl`: a TRMNL device and a private plugin.

**Exit check:** for each enabled feature, the account exists and the person can sign in to it. No keys have been
pasted into chat.

## Phase 2: Deploy the app

1. Create the Vercel project from this repository with **Root Directory = `app`** (dashboard), or
   `cd app && vercel link`. Ask before choosing a public domain; the default `*.vercel.app` URL is fine.
2. Storage: create a **private** Vercel Blob store and connect it to the project (adds `BLOB_READ_WRITE_TOKEN`).
3. Put the final URL in `config/household.json` as `public_url`.
4. Env vars (names in `.env.example`). Generate random ones without printing them, for example:
   `openssl rand -base64 48 | tr -d '\n' | vercel env add LINK_SECRET production`
   Same for `CRON_SECRET` and `HOME_PUSH_SECRET` (or let `hub/install.sh` generate the hub secret and load it from
   the file). Keys from other services: the person pastes them at the `vercel env add` prompt or in the dashboard.
5. Settings: `node scripts/household-env.mjs | vercel env add HOUSEHOLD_CONFIG production`
6. Deploy: `cd app && vercel --prod`.

**Exit check:** `curl -s <public_url>/api/meta` returns `{"productName": "<their name>", ...}` and
`<public_url>/` shows the sign-in page.

## Phase 3: Google sign-in and calendar

1. Google Cloud Console > APIs & Services: enable **Google Calendar API** and **Google Tasks API** (and Gmail API
   only if they will send the weekly email through Gmail).
2. OAuth consent screen: External, app name = their product name, add the adults as test users while setting up.
   Scopes: `openid`, `email`, `calendar.events`, `tasks` (`gmail.send` optional).
3. Credentials > OAuth client ID > **Web application**. Authorised redirect URIs:
   `<public_url>/api/auth/callback` and `http://localhost:8765/oauth`. Download the client JSON to a private
   place (not the repo). Load the id and secret into Vercel (person pastes at the prompt).
4. Refresh token: `node scripts/get-google-token.mjs ~/Downloads/client.json` (add `--gmail` if needed). The
   person approves in the browser. Then `vercel env add GOOGLE_REFRESH_TOKEN production < ~/.config/familyhub/google_refresh_token`.
5. **Publish the OAuth app to production** (ask first; it is a public action). In Testing mode Google expires the
   refresh token after 7 days and the calendar silently stops working. Sensitive scopes show an "unverified app"
   screen for a personal project; that is expected for a household's own app.
6. Redeploy.

**Exit check:** each adult signs in at `<public_url>`; someone not in `allowed_emails` lands on
"not on this household's list"; the Week view shows real events; adding a to-do works.

## Phase 4: Home Assistant and the hub

1. In Home Assistant, create a user for the hub (not an owner/admin unless an integration requires it), sign in as
   it once, and create a long-lived access token. The person copies it; do not display it.
2. On the hub computer: clone the repository, copy the same `config/household.json` into `config/`, then run
   `hub/install.sh --dry-run` and read the plan with the person. Then `hub/install.sh`. It asks for the HA token
   (hidden input), generates or asks for the hub secret and tablet key, renders and loads the launchd agents.
3. If `HOME_PUSH_SECRET` was generated by the installer:
   `vercel env add HOME_PUSH_SECRET production < ~/.config/familyhub/home_push_secret`, then redeploy.
4. Allow local-network access if macOS asks (System Settings > Privacy & Security > Local Network).

**Exit check:** within 10 minutes the app's Home tab shows weather and tiles with "Updated N min ago";
`~/familyhub/state/logs/bridge.log` shows `push: ok`.

## Phase 5: Tiles and actions

1. List entities: in HA, Settings > Devices & services > Entities (or `node scripts/doctor.mjs` online lists the
   ones it cannot find). Map them into `dashboard.tiles` (types: `air`, `climate`, `devices`, `sensors`,
   `irrigation`, `network`) and `actions` (kinds: `toggle`, `climate_setpoint`, `irrigation_run`,
   `number_set`, `scene`, `script`). Use the household's own names for labels.
2. Mark anything that heats, waters or costs money with `"confirm": true`.
3. Do not add locks, alarm panels, covers (garage doors), valves, sirens or cameras as actions. The validator
   refuses them in both the app and the hub.
4. Push the config: `scripts/household-env.mjs` into Vercel (replace the old value), redeploy, re-run
   `hub/install.sh` on the hub.

**Exit check:** `node scripts/doctor.mjs` reports every configured entity exists; tapping a toggle pill shows
"queued", then "done" within about a minute, and the device really changed.

## Phase 6: Optional features

| Switch | What it adds | Needs | Exit check |
|---|---|---|---|
| `planner` | School runs + date night planner, weekly-plan page | Google calendar | Plan a week from `/week`; events appear on the family calendar |
| `weekly_email` | The planning email + reminder | `RESEND_API_KEY`, `MAIL_FROM`, `CRON_SECRET` | `GET /api/cron/weekly?check=1` with the cron bearer shows the configured day/hour; `?force=1&only=me` delivers to the first recipient's inbox (not spam) |
| `chat` | "Ask" box that reads and edits the calendar, to-dos and allow-listed devices | `ANTHROPIC_API_KEY` | "What's on tomorrow?" answers from the real calendar |
| `push` | Urgent alerts on phones (installed web app) | VAPID keys | "Send test alert" in Settings arrives |
| `analyst` | Rules + optional outdoor vision + suggestions on the Home tab | `ANTHROPIC_API_KEY`, AI Gateway | `POST /api/home/analyze?force=1` with the hub bearer returns suggestions or "nothing needs attention" |
| `pet_tracker` | On-device pet sightings | macOS; a YOLO ONNX model or the Apple Vision helper | `~/familyhub/state/pet_<name>.json` updates during active hours |
| `trmnl` | Calendar on a TRMNL e-paper screen | TRMNL webhook | `DRY_RUN=1 python3 ~/familyhub/bin/push_trmnl.py` prints the week; the device shows it |
| `wall_page` | Calendar-only page for a paper-like tablet on the home network | nothing | `http://<hub>.local:8080/` shows the week |
| `tablet` | Full wall dashboard on the home network | tablet key | `http://<hub>.local:8081/?k=…` opened once on the tablet shows tiles and cameras |
| `house_log` | Keeps HA's history longer than HA's own ~10 days, locally, capped | nothing | `sqlite3 ~/familyhub/state/house.db "select count(*) from events"` grows hourly |

The weekly email defaults to `weekly_email.cron: "daily"`, which works on Vercel Hobby: `app/vercel.json` runs the
route once a day (`0 13 * * *`, 13:00 UTC, so adjust it to the household's morning). It sends the plan on `day` and, if
`reminder_hour` is set and answers are missing, a reminder the next day. On Vercel Pro you can set `cron: "hourly"`
and the schedule to `0 * * * *` for exact local send and reminder hours that follow daylight saving.

## Phase 7: Desk helper and projector

- `desk` (phone or tablet camera): sign in on the device, open `/desk`, pick a mode, point at the work, ask.
  The kid-facing prompts use the children's age bands from the config.
- `projector`: a small projector above the desk + a USB webcam on the hub. Open `/projector` in the kiosk
  (the `projector-kiosk` agent does it automatically when a second display is connected), run the calibration,
  set active hours and the daily cap. Live voice uses an ephemeral Gemini token minted per session; a visible
  indicator shows while the microphone and camera stream. Some webcams only appear while the vendor's camera app
  is running; see troubleshooting.

**Exit check:** one homework question answered on a phone; on the projector, a "circle the answer" mark lands on
the right spot after calibration; the live indicator turns off when the session ends.

## Phase 8: Verification

1. `node scripts/doctor.mjs` (online, from the hub computer) reports no errors.
2. Walk through as each adult: sign in, Week view, plan a week, to-do, Home tab, one action, sign out.
3. As a non-household Google account: sign-in is refused.
4. Signed out: `/api/dash`, `/api/home/summary` and `/api/home/cam/<slug>` all return 401.
5. Indoor cameras: confirm none appear in the app and `bridge.log` shows `refused=0` (the hub never sent one).
6. `node scripts/sanitize-check.mjs` passes on their fork before they push it anywhere.
7. Write down for the household (in their password manager, not in the repo) where each secret lives and how to
   rotate it: re-run `hub/install.sh` after deleting a file in `~/.config/familyhub/`, and update the Vercel env.

When all of this passes, the setup is done.
