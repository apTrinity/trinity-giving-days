// Public gift and lookup routes: accept them only when they come from OUR OWN page (the Giving Days page or /give).
// A donor's browser always says where a request comes from; a script posting straight to the route usually does not. This keeps the
// lazy automated traffic out without asking donors for anything. It is not a lock (a determined script can copy the headers), so it
// sits alongside Blackbaud's own checks, the rate limits and the alerts in giving-days-watch.js.
//
// A request passes when, in this order:
//   1. Sec-Fetch-Site is present (every current browser sends it and a page cannot change it): it must be "same-origin".
//      This includes the form framed inside trinityschoolnyc.org, because its requests come from our own page inside the frame.
//   2. Otherwise Origin is present: its host must be one of ours.
//   3. Otherwise Referer is present: its host must be one of ours.
//   4. With none of the three, it is not a browser page: refused.
//
// GD_ORIGIN_CHECK on Render switches it without a deploy: "enforce" (default), "log" (only log what would be refused), "off".

const watch = require('./giving-days-watch');

const OWN_HOSTS = ['giving.trinityschoolnyc.org', 'trinity-giving-days.onrender.com'];
const mode = () => { const m = String(process.env.GD_ORIGIN_CHECK || 'enforce').toLowerCase(); return m === 'log' || m === 'off' ? m : 'enforce'; };
const hostOf = u => { try { return new URL(u).host.toLowerCase(); } catch (e) { return ''; } };

// Why this request is not from our page, or '' when it is.
function refusal(req) {
  const h = req.headers || {};
  const ours = new Set([...OWN_HOSTS, process.env.RENDER_EXTERNAL_HOSTNAME, h.host, h['x-forwarded-host']].filter(Boolean).map(x => String(x).split(',')[0].trim().toLowerCase()));
  const site = String(h['sec-fetch-site'] || '').toLowerCase();
  if (site) return site === 'same-origin' ? '' : `fetched from ${site}`;
  if (h.origin) { const o = hostOf(h.origin); return o && ours.has(o) ? '' : `origin ${String(h.origin).slice(0, 80)}`; }
  if (h.referer) { const r = hostOf(h.referer); return r && ours.has(r) ? '' : `referer ${String(h.referer).slice(0, 80)}`; }
  return 'no origin information';
}

function sameOriginOnly(req, res, next) {
  const m = mode();
  if (m === 'off') return next();
  const why = refusal(req);
  if (!why) return next();
  try { watch.originRefused(req, why); } catch (e) { /* a watcher must never break a request */ }
  if (m === 'log') { console.warn(`[GD] origin check (log only): would refuse ${req.method} ${req.path}: ${why}`); return next(); }
  console.warn(`[GD] origin check refused ${req.method} ${req.path}: ${why}`);
  return res.status(403).json({ error: 'This request could not be accepted.' });
}

module.exports = { sameOriginOnly, refusal };
