// Web Push for "Alerts on this device". Routed by vercel.json rewrites (?op=…), all signed in:
//   GET    /api/push/key        -> {publicKey}  (VAPID application server key)
//   POST   /api/push/subscribe  {subscription}  store this device
//   DELETE /api/push/subscribe  {endpoint}      forget this device
//   POST   /api/push/test       {endpoint}      send a test alert to this device only
import { productName } from '../lib/household.js';
import { isAuthed, sessionEmail } from '../lib/auth.js';
import { pushConfigured, publicKey, saveSubscription, removeSubscription, findSubscription, sendPush } from '../lib/push.js';

const body = (req) => (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}));

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!isAuthed(req)) return res.status(401).json({ needPassword: true });
  const op = String(req.query.op || '');
  if (!pushConfigured()) return res.status(503).json({ error: 'Alerts are not set up on the server yet.' });
  try {
    if (op === 'key' && req.method === 'GET') return res.status(200).json({ publicKey: publicKey() });
    if (op === 'subscribe' && req.method === 'POST') {
      try { return res.status(200).json(await saveSubscription(body(req).subscription, sessionEmail(req), req.headers['user-agent'])); }
      catch (e) { return res.status(400).json({ error: e.message }); }
    }
    if (op === 'subscribe' && req.method === 'DELETE') {
      const endpoint = String(body(req).endpoint || '');
      if (!endpoint) return res.status(400).json({ error: 'endpoint required' });
      return res.status(200).json(await removeSubscription(endpoint));
    }
    if (op === 'test' && req.method === 'POST') {
      const sub = await findSubscription(String(body(req).endpoint || ''));
      if (!sub) return res.status(404).json({ error: 'This device is not subscribed. Turn alerts off and on again.' });
      const r = await sendPush([sub], { title: productName(), body: 'Test alert — urgent house suggestions will show up like this.', url: '/#home', tag: 'hub-test' });
      if (!r.sent) return res.status(502).json({ error: r.removed ? 'This device unsubscribed itself. Turn alerts on again.' : 'The push service refused the alert.', ...r });
      return res.status(200).json(r);
    }
    return res.status(404).json({ error: 'not found' });
  } catch (e) {
    console.error('push', op, e);
    return res.status(502).json({ error: 'Alerts are unavailable right now.' });
  }
}
