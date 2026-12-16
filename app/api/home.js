// Home view + device commands. Routed by vercel.json rewrites (?op=…):
//   POST /api/home/push              Bearer HOME_PUSH_SECRET  {summary, images:{slug: base64 jpeg}}  (hub, every few min)
//   GET  /api/home/commands          Bearer                    -> {commands:[…]} queued ones, now marked sent (hub poller)
//   POST /api/home/commands/result   Bearer                    {id, ok, message}
//   GET  /api/home/summary           signed in                 -> latest summary + recent commands
//   GET  /api/home/cam/<slug>        signed in                 -> JPEG
//   GET  /api/home/command           signed in                 -> {commands:[recent]}
//   POST /api/home/command           signed in                 {action, params} -> queued command
//   GET  /api/home/analysis          signed in                 -> latest house-analyst suggestions (dismissed ones hidden)
//   POST /api/home/analysis/dismiss  signed in                 {id}
//   POST /api/home/analyze           Bearer                    run the analyst now (?force=1 ignores the time gates)
// Images: only OUTDOOR cameras listed in household.cameras (push_snapshot not false) and pet photos are accepted.
// Indoor camera frames are never sent here by the hub, and are refused if they are.
import { waitUntil } from '@vercel/functions';
import { isAuthed, sessionEmail } from '../lib/auth.js';
import { bearerOk, saveSummary, saveImage, loadSummary, readBlob, camPath, SLUG,
  queueCommand, recentCommands, claimCommands, reportResult } from '../lib/home.js';
import { afterPush, loadAnalysis, dismiss } from '../lib/analyst.js';
import { pushableCameras, household } from '../lib/household.js';

// the analyst runs inside the push invocation via waitUntil, so it needs headroom
export const config = { maxDuration: 180 };
const body = (req) => (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}));
const noStore = (res) => res.setHeader('Cache-Control', 'no-store');
const petSlug = (name) => 'pet_' + String(name).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

export function acceptedSlugs() {
  return new Set([...pushableCameras().map((c) => c.slug), ...(household().pets || []).map((p) => petSlug(p.name))]);
}

export default async function handler(req, res) {
  const op = String(req.query.op || '');
  noStore(res);
  try {
    // ---- hub side (shared secret)
    if (op === 'push' || op === 'commands' || op === 'result' || op === 'analyze') {
      if (!bearerOk(req)) return res.status(401).json({ error: 'unauthorised' });
      if (op === 'push') {
        if (req.method !== 'POST') return res.status(405).end();
        const b = body(req);
        if (!b.summary || typeof b.summary !== 'object') return res.status(400).json({ error: 'summary required' });
        const ok = acceptedSlugs();
        const imgs = Object.entries(b.images || {}).filter(([k, v]) => SLUG.test(k) && ok.has(k) && typeof v === 'string').slice(0, 16);
        const refused = Object.keys(b.images || {}).filter((k) => !ok.has(k));
        if (refused.length) console.warn('home push: refused images for unlisted or indoor slugs', refused.length);
        const saved = [];
        await Promise.all(imgs.map(async ([slug, b64]) => {
          const buf = Buffer.from(b64, 'base64');
          if (buf.length < 100 || buf.length > 1_500_000 || buf[0] !== 0xff || buf[1] !== 0xd8) return; // JPEG only
          await saveImage(slug, buf); saved.push(slug);
        }));
        const pushedAt = new Date().toISOString();
        const summary = { ...b.summary, pushedAt, images: { ...(b.summary.images || {}), ...Object.fromEntries(saved.map((s) => [s, pushedAt])) } };
        await saveSummary(summary);
        // respond to the hub right away; rollup + (maybe) analysis continue in the background
        waitUntil(afterPush(summary).then((r) => console.log('analyst', JSON.stringify(r))).catch((e) => console.error('analyst', e?.message)));
        return res.status(200).json({ ok: true, images: saved.length, refused: refused.length });
      }
      if (op === 'analyze') {
        if (req.method !== 'POST') return res.status(405).end();
        const s = await loadSummary();
        if (!s) return res.status(404).json({ error: 'no summary yet' });
        return res.status(200).json(await afterPush(s, { force: req.query.force === '1' }));
      }
      if (op === 'commands') {
        if (req.method !== 'GET') return res.status(405).end();
        return res.status(200).json({ commands: await claimCommands() });
      }
      if (req.method !== 'POST') return res.status(405).end();
      const b = body(req);
      if (typeof b.id !== 'string') return res.status(400).json({ error: 'id required' });
      return res.status(200).json({ ok: await reportResult(b.id, !!b.ok, b.message) });
    }

    // ---- household side (Google sign-in)
    if (!isAuthed(req)) return res.status(401).json({ needPassword: true });
    if (op === 'summary') {
      const [s, commands] = await Promise.all([loadSummary(), recentCommands(10)]);
      return res.status(200).json({ summary: s, commands });
    }
    if (op === 'analysis') return res.status(200).json(await loadAnalysis());
    if (op === 'dismiss') {
      if (req.method !== 'POST') return res.status(405).end();
      try { return res.status(200).json(await dismiss(String(body(req).id || ''))); }
      catch (e) { if (e.message === 'bad id') return res.status(400).json({ error: e.message }); throw e; }
    }
    if (op === 'cam') {
      const slug = String(req.query.name || '');
      if (!SLUG.test(slug) || !acceptedSlugs().has(slug)) return res.status(400).json({ error: 'bad name' });
      const r = await readBlob(camPath(slug));
      if (!r) return res.status(404).json({ error: 'no image' });
      const buf = Buffer.from(await new Response(r.stream).arrayBuffer());
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=60');
      return res.status(200).send(buf);
    }
    if (op === 'command') {
      if (req.method === 'GET') return res.status(200).json({ commands: await recentCommands(10) });
      if (req.method !== 'POST') return res.status(405).end();
      const b = body(req);
      try {
        const cmd = await queueCommand(String(b.action || ''), b.params || {}, sessionEmail(req));
        return res.status(200).json({ command: cmd });
      } catch (e) {
        if (/must be|Unknown action|params|never controllable/.test(e.message)) return res.status(400).json({ error: e.message });
        throw e;
      }
    }
    return res.status(404).json({ error: 'not found' });
  } catch (e) {
    console.error('home', op, e?.message);
    return res.status(502).json({ error: 'Home data is unavailable right now.' });
  }
}
