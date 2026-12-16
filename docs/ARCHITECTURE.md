# Architecture

## Pieces

| Piece | Runs on | Talks to |
|---|---|---|
| Web app (`app/`) | Vercel: static pages in `public/`, Node functions in `api/` | Google Calendar/Tasks/Gmail, private Vercel Blob, Anthropic, AI Gateway, Gemini (token minting only), Resend, Web Push |
| Hub (`hub/`) | An always-on Mac at home, launchd agents | Home Assistant (LAN REST API), the web app (outbound HTTPS only), TRMNL webhook |
| Home Assistant | Your HA box | Your devices and their integrations |

## Settings flow

```
config/household.json  (one file, gitignored, no secrets)
   │
   ├─ scripts/household-env.mjs ──▶ Vercel env HOUSEHOLD_CONFIG ──▶ app/lib/household.js (household(), feature(), …)
   │                                                                    └─ /api/meta → window.HUB in the pages
   └─ hub/install.sh copies it ──▶ ~/familyhub/config/household.json ──▶ hub/bin/common.py (config(), feature(), …)

secrets: Vercel env vars (app)  ·  ~/.config/familyhub/<name> 0600 files (hub)
```

The app reads its settings at runtime from `HOUSEHOLD_CONFIG` (falling back to `HOUSEHOLD_CONFIG_FILE`, then
`../config/household.json` for local development). Every module goes through `app/lib/household.js`; nothing
else hard-codes household values. Secrets go through `secret(name)` in the same module, which is the seam for a
hosted, multi-household version (see `HOSTED.md`).

The browser never receives emails, calendar ids, URLs or entity lists it does not need: `/api/meta` returns only
branding when signed out, and only names, feature switches, action labels and limits when signed in.

## Sign-in

Google OAuth (`openid email`) → the email must be in `auth.allowed_emails` → an HttpOnly, Secure, SameSite=Lax
cookie `fh_sess` holding `{email, expiry}` plus an HMAC (`LINK_SECRET`). Every request re-checks the allow-list,
so removing an email revokes access at once. The weekly-plan links are also HMAC-signed.

## Home data flow

1. Every `hub.push_interval_sec` the hub builds a **summary** from HA and POSTs it with small outdoor stills to
   `/api/home/push` (Bearer `HOME_PUSH_SECRET`). The app stores it in private Blob and responds immediately; the
   house analyst then runs in the background (`waitUntil`) at most every ~15 minutes inside `analyst.run_hours`.
2. Adults tap a pill or chat asks for an action → `/api/home/command` validates it against `household.actions`
   and appends it to a Blob queue (ETag-guarded read-modify-write so concurrent writers never clobber).
3. Every `hub.poll_interval_sec` the hub claims queued commands, **re-validates each against its own copy of the
   allow-list**, calls the HA service, reads the device state back and reports the result. Commands older than
   10 minutes are dropped, never run late.

### Home summary shape

```json
{
  "now": "ISO time", "pushedAt": "ISO (set by the app)",
  "weather": {"cond": "cloudy", "temp": 54, "unit": "°F", "humidity": 60, "wind": 5,
              "daily": [{"d": "ISO", "hi": 60, "lo": 41, "cond": "rainy", "rain": 70}]},
  "tiles": {
    "air":        {"type": "air", "title": "...", "category": "good", "values": {"pm2_5": 3, "voc": 0.1, "temperature": 70, "humidity": 41}, "fan": "off", "filter_life": 80},
    "climate":    {"type": "climate", "title": "...", "mode": "heat", "action": "idle", "current": 68, "target": 68},
    "bedrooms":   {"type": "devices", "title": "...", "items": [{"label": "...", "entity": "light.x", "state": "on"}]},
    "energy":     {"type": "sensors", "title": "...", "items": [{"label": "Power", "value": 7.2, "unit": "kW"}]},
    "irrigation": {"type": "irrigation", "title": "...", "zones": [{"n": 1, "on": false}], "rain_sensor": false, "rain_delay": 0},
    "network":    {"type": "network", "title": "...", "up": true, "down_mbps": 300, "up_mbps": 20}
  },
  "controls": {"light.porch": "off"},
  "cameras": [{"slug": "front_door", "name": "Front door", "indoor": false, "last": "ISO or null"}],
  "pets": [{"name": "...", "species": "cat", "status": "...", "sightings": [], "seen_now": false, "has_photo": false}],
  "net": {"up": true}, "alerts": ["..."], "history": {"air": {"pm2_5": [["ISO", 3]]}},
  "images": {"front_door": "ISO of the stored still"}
}
```

The same tile renderer (`app/public/tiles.js`) draws these on the web app and on the wall tablet.

### Action kinds

| kind | params | Home Assistant call |
|---|---|---|
| `toggle` | `{on}` | `<domain>.turn_on/turn_off` (media players: `media_play/media_stop`), all listed entities |
| `climate_setpoint` | `{value}` within min..max | `climate.set_temperature`; refused unless the thermostat is in heat or cool |
| `irrigation_run` | `{zone, minutes}` | the configured `service` with `{entity_id: zone, duration: minutes}`; the controller times the run |
| `number_set` | `{value}` within min..max | `number.set_value` |
| `scene` / `script` | `{}` | `scene.turn_on` / `script.turn_on` |

Refused domains (app and hub): `lock`, `alarm_control_panel`, `cover`, `camera`, `siren`, `valve`.

## House analyst

Cheapest first: deterministic rules over the summary and hourly rollups (free) → for outdoor cameras with
`cloud_vision: true` only, a small vision model describes the still and a classifier answers yes/no questions →
a small Claude model writes at most five suggestions, only when something was found or for the first run of the
day. Every suggested action must pass the same validator or it is dropped. The model can soften a finding but
never escalate it to "urgent", which is the only level that sends a push alert (outside quiet hours, deduplicated
for 12 hours). Nothing runs automatically.

## Desk helper and projector

- Phone/tablet: a JPEG plus a question → Claude returns an answer and marks in pixel space → validated, clamped
  and converted to 0..1 fractions. Speech in and out goes through AI Gateway with zero-data-retention routing.
- Projector: the page calibrates a homography between the webcam and the projected image, asks Claude for marks,
  optionally refines each mark on a zoomed crop (locate/refine), and projects them. Live voice: the app mints a
  single-use, short-lived Gemini Live token whose setup (model, system prompt, tools) is locked server-side; only
  `sessionResumption` is left unlocked. A daily minutes cap is kept in Blob. Rate limits protect every endpoint.

## Hub jobs (launchd, rendered by `hub/install.sh`)

| Agent | Schedule | Feature |
|---|---|---|
| `home-push` | every `hub.push_interval_sec` | always |
| `home-commands` | every `hub.poll_interval_sec` | always |
| `house-log` | hourly | `house_log` |
| `pet-tracker` | every `pet_tracker.interval_sec` | `pet_tracker` |
| `trmnl-feed` | every `trmnl.interval_sec` | `trmnl` |
| `tablet`, `wall-page` | kept alive | `tablet`, `wall_page` |
| `projector-kiosk` | kept alive | `projector` |

On Linux, run the same commands from systemd timers/services; `common.py` has no macOS dependency except `sips`
for resizing (stills are sent unresized without it) and the Swift helpers.
