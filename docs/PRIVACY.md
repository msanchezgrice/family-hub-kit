# Privacy

This kit runs for one household. The design goal: the family's data stays with the family, cloud services see
the minimum, and children are protected by default.

## Who can see what

- **Sign-in**: only Google accounts in `auth.allowed_emails` (adults). Children have no accounts; the config
  refuses an email address on a child.
- **The web app** stores in a private Vercel Blob store: the latest home summary, outdoor stills (if allowed),
  pet photos from outdoor sightings, the command queue, analyst results, push subscriptions and rate-limit
  counters. Blob objects are private; the app serves images only to signed-in adults.
- **Google** holds the calendar events, to-dos and (optionally) the email. The app uses one refresh token with
  `calendar.events` and `tasks` (and `gmail.send` only if you choose Gmail).

## Cameras

| Camera | Leaves the house? |
|---|---|
| Indoor | **Never.** The hub does not upload indoor stills, the app refuses them, and they are never sent to any model. The wall tablet shows them on the home network only, fetched on demand and not stored. |
| Outdoor, `push_snapshot` not false | A small still (≤ `hub.snapshot_max_px`) is uploaded to the private Blob so adults can see it in the app. |
| Outdoor, `cloud_vision: true` (opt-in, default none) | The analyst sends that still to a vision model via AI Gateway with zero-data-retention routing, and asks it not to describe faces or identify anyone. |

Pet detection runs on the hub computer (YOLO via ONNX Runtime or Apple Vision). A pet photo is uploaded only if
the sighting came from an outdoor camera.

## Kids, audio and video

- The desk helper and projector send a camera frame and the question only when a child asks something.
- Live voice streams audio and video only during a session the child starts, with a visible "live" indicator,
  and stops at the end of the session, when the daily cap is reached, or outside active hours.
- Nothing is recorded. Speech-to-text and text-to-speech route through AI Gateway with zero data retention.
- Prompts know only the children's age band (for example "about 6 to 12"), not names or birthdays.

## Secrets

Vercel env vars for the app; 0600 files in `~/.config/familyhub/` for the hub. Never in `household.json`, never in
git. `scripts/sanitize-check.mjs` (and CI) fail on private IPs, real email addresses, token patterns and home
directory paths.

## Network exposure

The hub opens no inbound ports to the internet: it only makes outbound HTTPS calls to the app. The tablet and wall
pages listen on the home network only; the tablet requires a key. Do not port-forward them.

## Retention

- Home summary and stills: overwritten on every push.
- Command queue: the last 30 commands. Analyst history: the last 40 runs. Daily rollups: one small file per day
  (delete `analysis/days/` in Blob to clear).
- House log: on the hub only; sensor rows kept `house_log.sensor_days` (default 90), whole database capped at
  `house_log.cap_mb`.

## Third parties used (only if the feature is on)

Vercel (hosting, Blob, AI Gateway), Google (sign-in, calendar, tasks, Gmail), Anthropic (chat, desk, analyst
summaries), Google Gemini (projector live voice), Resend (email), web push services of the phone vendors, TRMNL.
Review each provider's terms for your situation.
