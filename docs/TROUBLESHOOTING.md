# Troubleshooting

Check outputs before changing code: `~/familyhub/state/logs/*.log|.err`, `vercel logs`, and
`node scripts/doctor.mjs`.

## Hub and launchd

**A launchd job fails with "no route to host" / "network is unreachable" but the same command works in Terminal.**
macOS grants local-network access to a launchd job only after something in it has touched the LAN. The rendered
plists therefore run `/bin/sh -c "/usr/bin/curl -s -m5 -o /dev/null <HA_URL>/ ; /usr/bin/python3 …"`. Keep that
form if you edit a plist by hand. Also approve the prompt in System Settings > Privacy & Security > Local Network.

**Home Assistant history only goes back about 10 days.** That is the HA recorder's default `purge_keep_days`.
Turn on `house_log` to keep a longer, capped copy on the hub.

**Nest camera snapshots time out.** Cloud cameras often fail live snapshots. Set `event_image_fallback` on the
camera (the event entity + device id) to use the latest motion-event thumbnail. For Nest events to exist at all,
the event (Pub/Sub) setting must be enabled for your project in Google's Device Access console.

**The webcam does not appear in the browser.** Some webcams only enumerate while the vendor's camera app is
running. Leave it running (hidden) on the hub.

**The hub feels slow while the projector is on.** Sharing a 4K screen to the projector costs a lot of GPU. Use the
projector as a separate display at its native resolution.

## Google

**Calendar stops working after about a week.** While the OAuth consent screen is in "Testing", Google expires
refresh tokens after 7 days. Publish the app (consent screen > Publish app), then run
`scripts/get-google-token.mjs` again and update `GOOGLE_REFRESH_TOKEN`.

**"Google hasn't verified this app."** Expected for a household's own project with sensitive scopes. The adults
can continue through "Advanced". Verification is only needed if you host this for other households (see HOSTED.md).

**The weekly email never arrives when sent from your own Gmail to yourself.** Gmail files self-sent mail silently
(no notification, sometimes only in Sent). Use a transactional sender (Resend, with `MAIL_FROM` on a domain you
verified) so it arrives as a normal inbox message.

## Vercel

**`vercel env pull` gives empty values.** Variables marked "Sensitive" always pull back empty. That is by design;
check behaviour at runtime (or names with `doctor.mjs --env-file`) instead of trusting the pulled file.

**The weekly email does not send.** Vercel cron sends GET with `Authorization: Bearer $CRON_SECRET`. The default
`weekly_email.cron: "daily"` runs once a day (fine on Hobby) and sends on `day`; check that the household's `day`
matches and that the vercel.json UTC time is when you expect. For exact local hours use Pro with `cron: "hourly"`.
`GET /api/cron/weekly?check=1` (with the bearer) shows the day/hour the app thinks is configured.

**Config changes do not show up.** `HOUSEHOLD_CONFIG` is read at runtime but env changes need a new deployment:
update the variable, then `vercel --prod` (or redeploy in the dashboard).

## Models

**Structured output returns 400 "minimum/maximum not supported".** Strict tool and JSON schemas reject numeric
limit keywords. Keep schemas plain and enforce limits in code (the app's validators do).

**400 with forced `tool_choice` or `thinking: {type: "disabled"}` on newer Claude models.** Use
`output_config: {format: {type: "json_schema", schema}}` with a low effort setting to get JSON back instead.

**Gemini Live: the session will not resume, or token minting fails with a field-mask error.** The ephemeral token
locks the setup fields. Leave `sessionResumption` out of both the locked setup and the `fieldMask`; the client
supplies its resumption handle.

**The live helper misreads handwriting.** Streaming about one frame per second reads handwriting far better than a
single still. Keep live video on while the child writes.
