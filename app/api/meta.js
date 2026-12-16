// GET /api/meta            -> JSON: branding when signed out; household view (no emails, ids or secrets) when signed in
// GET /api/meta?format=js  -> the same as `window.HUB = {...}` so static pages can read it synchronously
import { isAuthed } from '../lib/auth.js';
import { publicMeta } from '../lib/household.js';

export default function handler(req, res) {
  let authed = false;
  try { authed = isAuthed(req); } catch { authed = false; }
  const meta = { ...publicMeta(authed), signedIn: authed };
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.query?.format === 'manifest') {
    const m = publicMeta(false);
    res.setHeader('Content-Type', 'application/manifest+json');
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.status(200).send(JSON.stringify({
      id: '/', name: m.productName, short_name: m.shortName || m.productName, description: "The family's week, house and to-dos in one place.",
      start_url: '/', scope: '/', display: 'standalone', orientation: 'any', background_color: '#F4F2ED', theme_color: '#F4F2ED',
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/icons/maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
        { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        { src: '/icons/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      ],
    }));
  }
  if (req.query?.format === 'js') {
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    return res.status(200).send(`window.HUB=Object.freeze(${JSON.stringify(meta).replace(/</g, '\\u003c')});`);
  }
  return res.status(200).json(meta);
}
