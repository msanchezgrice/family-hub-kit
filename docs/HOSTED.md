# Hosted version: plan for serving many households

The kit is single-household today, but the code has one seam for tenancy: every household value and every secret
is read through `app/lib/household.js` (`household(ctx)`, `secret(name, ctx)`). This document is the plan for
turning that into a multi-tenant service. Nothing here is built yet.

## Tenants and isolation

- One tenant = one household: id, settings (the same JSON schema), members, secrets, data.
- Resolve the tenant per request from the session (sign-in maps an email to exactly one tenant) or from the hub's
  credential. Pass `ctx = {tenantId}` everywhere `household()` and `secret()` are called; the signatures already
  accept it.
- Data: prefix every Blob path with the tenant id (for example `t/<tenant id>/` in front of the existing paths), or move to a database with a
  tenant column and row-level security. No cross-tenant listing endpoints.
- Per-tenant cron: the weekly route iterates tenants whose local hour matches, with a per-tenant lock.

## Settings and secrets per tenant

- Settings: stored in a database, validated with `config/household.schema.json` + `semanticErrors()` on every
  write, edited through an admin UI instead of a JSON file.
- Secrets: a KMS-encrypted secret store keyed by tenant (Google refresh token, Home Assistant connection, hub
  credential, optional bring-your-own API keys). Never in the settings JSON. `secret(name, ctx)` becomes a lookup.

## Hub pairing

- The household installs the hub and runs `hub/install.sh --pair`. The app shows a one-time code (and QR) that
  expires in 10 minutes; entering it on the hub exchanges it for a per-hub credential (rotatable, revocable from
  the app). This replaces the shared `HOME_PUSH_SECRET`.
- The hub keeps calling out only; still no inbound access to the home.

## Google OAuth

- A single verified OAuth app for the service. `calendar.events`, `tasks` and `gmail.send` are sensitive/restricted
  scopes: plan for Google's OAuth verification (privacy policy, homepage, demo video, possibly a security
  assessment for restricted scopes). Drop `gmail.send` and use a transactional sender to stay out of restricted.
- Store refresh tokens encrypted per tenant; handle revocation (`invalid_grant`) by prompting the adult to
  reconnect.

## Costs, billing and caps

- Model and voice costs are per use. Enforce per-tenant daily caps (chat turns, desk questions, live minutes,
  analyst runs, vision calls) using the existing rate-limit and daily-cap code keyed by tenant.
- Track usage per tenant (AI Gateway reports cost per generation) and bill monthly, or let tenants bring their
  own keys.
- Budgets on AI Gateway per tenant tag; alert at 80%.

## Abuse limits

- Rate limits per tenant and per user on every endpoint (already present per user/IP).
- Image size and dimension limits (already present). Block uploads from unknown hubs.
- Sign-up gating (invite or waitlist), email verification, and a kill switch per tenant.

## Camera and kid data

- Keep the rule: indoor frames never leave the house. The service must not offer indoor cloud features.
- Outdoor cloud vision opt-in per camera, logged with who enabled it and when.
- Children: no accounts, no emails, only age bands. Live sessions only while active with a visible indicator; no
  recording. Review COPPA/GDPR-K obligations for a service where children use the desk helper; obtain verifiable
  parental consent at tenant setup.
- Data export and deletion per tenant (Blob prefix delete + database rows + revoke Google token).

## Code changes needed

1. `household(ctx)` / `secret(name, ctx)`: load from the tenant store with a short cache.
2. `lib/auth.js`: session carries `{email, tenantId}`; allow-list per tenant.
3. All Blob paths: tenant prefix (one helper in `lib/home.js`, `lib/analyst.js`, `lib/ratelimit.js`,
   `lib/push.js`, `lib/desk-live.js`, `api/desk-mirror.js`).
4. `api/home.js`: authenticate the hub by per-hub credential → tenant.
5. Cron: iterate tenants.
6. Admin UI for settings, members, cameras, actions; audit log of changes.
7. Tests: tenant isolation (no read/write across prefixes), per-tenant caps.
