// SKY API call log: records every call this server makes to api.sky.blackbaud.com, and which job or page caused it,
// so /admin-sky-usage.html can show where the monthly call count comes from.
//
// How a call gets its label ("source"):
//   - a web request is labeled by its route, e.g. "web: POST /api/admin/gd/offline/run" (middleware below);
//   - a background job is labeled by withSource('job: ...', fn) where its timer starts it;
//   - anything else is "background (unlabeled)". The caller column (file:line) still says where it came from.
//
// Logging must never slow down or break a real call: rows are queued in memory and written in batches every
// 15 seconds. If Supabase is slow or down, rows wait (up to MAX_QUEUE) and are then dropped, never retried forever.
// Needs sql/gd-31-sky-call-log.sql; until that has been run, logging switches itself off after one warning.

const { AsyncLocalStorage } = require('node:async_hooks');
const os = require('node:os');
const path = require('node:path');

const als = new AsyncLocalStorage();
const FLUSH_MS = 15 * 1000;
const BATCH = 500;
const MAX_QUEUE = 5000;
const KEEP_DAYS = 365;
const INSTANCE = process.env.RENDER ? ('render' + (process.env.RENDER_SERVICE_NAME ? ':' + process.env.RENDER_SERVICE_NAME : '')) : os.hostname();

let supabase = null;
let disabled = String(process.env.SKY_USAGE_LOG || 'on').toLowerCase() === 'off';
let queue = [];
let flushing = false;
let lastWarn = 0;

function warn(msg) {
  if (Date.now() - lastWarn < 10 * 60 * 1000) return;   // at most one warning every 10 minutes
  lastWarn = Date.now();
  console.warn('[sky-usage] ' + msg);
}

// Run fn with a label; every SKY call made inside it (including after awaits) carries that label.
function withSource(source, fn) { return als.run({ source }, fn); }

// Record IDs, GUIDs and other long tokens become {id}, so the same endpoint groups together.
function normalizePath(p) {
  return String(p || '/').split('?')[0].split('/').map(seg => {
    if (!seg) return seg;
    if (/^\d+$/.test(seg)) return '{id}';
    if (/^-\d+$/.test(seg)) return '{id}';
    if (/^[0-9a-f-]{16,}$/i.test(seg)) return '{id}';
    if (seg.length >= 12 && /\d/.test(seg) && /^[A-Za-z0-9_.:-]+$/.test(seg)) return '{id}';
    return seg;
  }).join('/') || '/';
}

// file:line of the first frame outside skyRequest / this file: the code that asked for the call.
// Must be called synchronously at the top of skyRequest, before any await.
function callerOf() {
  const lines = String(new Error().stack || '').split('\n').slice(1);
  for (const l of lines) {
    if (/sky-usage\.js|skyRequest|node:internal|node_modules|processTicksAndRejections/.test(l)) continue;
    const m = l.match(/\(?([^\s()]+):(\d+):\d+\)?\s*$/);
    if (!m) continue;
    const fn = (l.match(/at (?:async )?([^\s(]+) \(/) || [])[1];
    return path.basename(m[1]) + ':' + m[2] + (fn && fn !== '<anonymous>' ? ' ' + fn : '');
  }
  return null;
}

// Wrap one HTTP call to Blackbaud. send() performs it and returns its promise.
async function track(config, { caller, payments }, send) {
  const t0 = Date.now();
  let status = null;
  try {
    const res = await send();
    status = res?.status ?? 200;
    return res;
  } catch (err) {
    status = err?.response?.status ?? null;
    throw err;
  } finally {
    try { record(config, { caller, payments, status, ms: Date.now() - t0 }); } catch (e) { /* never break the call */ }
  }
}

function record(config, { caller, payments, status, ms }) {
  if (disabled || !supabase) return;
  let u;
  try { u = new URL(config.url); } catch (e) { return; }
  if (!/(^|\.)api\.sky\.blackbaud\.com$/i.test(u.hostname)) return;   // only SKY API calls count toward the quota
  const store = als.getStore();
  queue.push({
    at: new Date().toISOString(),
    app: 'giving-platform',
    source: (store && store.source) || 'background (unlabeled)',
    caller,
    method: String(config.method || 'get').toUpperCase(),
    endpoint: normalizePath(u.pathname),
    api: payments || /^\/payments\//.test(u.pathname) ? 'payments' : 'standard',
    status,
    ms,
    instance: INSTANCE,
  });
  if (queue.length > MAX_QUEUE) { queue.splice(0, queue.length - MAX_QUEUE); warn('queue full; dropped the oldest rows'); }
  if (queue.length >= BATCH) flush();
}

async function flush() {
  if (flushing || disabled || !supabase || !queue.length) return;
  flushing = true;
  const rows = queue.splice(0, BATCH);
  try {
    const { error } = await supabase.from('sky_call_log').insert(rows);
    if (error) {
      if (error.code === '42P01' || error.code === 'PGRST205' || /sky_call_log/.test(error.message || '') && /not find|does not exist/.test(error.message || '')) {
        disabled = true; queue = [];
        console.warn('[sky-usage] table sky_call_log not found; logging is off until sql/gd-31-sky-call-log.sql is run and the server restarts.');
      } else { queue.unshift(...rows); warn('could not save call log: ' + error.message); }
    }
  } catch (e) {
    queue.unshift(...rows); warn('could not save call log: ' + e.message);
  } finally {
    if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
    flushing = false;
  }
}

async function prune() {
  if (disabled || !supabase) return;
  try {
    const cutoff = new Date(Date.now() - KEEP_DAYS * 86400000).toISOString();
    const { error } = await supabase.from('sky_call_log').delete().lt('at', cutoff);
    if (error) warn('could not prune old rows: ' + error.message);
  } catch (e) { warn('could not prune old rows: ' + e.message); }
}

// Checks and shapes the rows another tool sends to /api/sky-usage/ingest.
// Body: { app: 'returned-mail', label: 'Returned Mail', rows: [{ at, source, method, url, status, ms }] }, at most 300 rows.
// Only api.sky.blackbaud.com URLs are kept; the label goes in front of each source so the report shows which tool it was.
const INGEST_MAX = 300;
function ingestRows(body) {
  const b = body || {};
  const appName = String(b.app || '');
  if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(appName)) throw new Error('app must be a short lowercase name, e.g. returned-mail.');
  const label = String(b.label || appName).replace(/[^\w .&()'-]/g, '').trim().slice(0, 40) || appName;
  if (!Array.isArray(b.rows)) throw new Error('rows must be a list.');
  if (b.rows.length > INGEST_MAX) throw new Error('At most ' + INGEST_MAX + ' rows at a time.');
  const now = Date.now();
  return b.rows.map(r => {
    r = r || {};
    let u; try { u = new URL(String(r.url || '')); } catch (e) { return null; }
    if (u.protocol !== 'https:' || !/(^|\.)api\.sky\.blackbaud\.com$/i.test(u.hostname)) return null;
    const method = String(r.method || 'GET').toUpperCase();
    if (!/^(GET|POST|PUT|PATCH|DELETE)$/.test(method)) return null;
    let at = Date.parse(r.at);
    if (!(at > now - 7 * 86400000 && at < now + 5 * 60000)) at = now;   // missing, odd or old times count as now
    const status = Number.isInteger(r.status) && r.status >= 100 && r.status <= 599 ? r.status : null;
    const ms = Number.isFinite(r.ms) ? Math.max(0, Math.min(600000, Math.round(r.ms))) : null;
    const source = String(r.source || 'unlabeled').replace(/[^\w .:/&()'-]/g, '').trim().slice(0, 60) || 'unlabeled';
    return {
      at: new Date(at).toISOString(), app: appName, source: label + ': ' + source, caller: null,
      method, endpoint: normalizePath(u.pathname), api: /^\/payments\//.test(u.pathname) ? 'payments' : 'standard',
      status, ms, instance: 'apps-script',
    };
  }).filter(Boolean);
}

// Express middleware: label every web request by its route. Mount after express.json().
function requestLabeler(req, res, next) {
  als.run({ source: 'web: ' + req.method + ' ' + normalizePath(req.path) }, next);
}

// Start the flush timer and admin routes. Call once, after supabase and requireAdmin exist.
function mount(app, { supabase: sb, requireAdmin, backgroundAllowed }) {
  supabase = sb;
  setInterval(flush, FLUSH_MS).unref();
  if (backgroundAllowed()) { setTimeout(prune, 5 * 60 * 1000).unref(); setInterval(prune, 24 * 3600 * 1000).unref(); }
  // Up to 15 seconds of rows still in memory are lost when a deploy replaces this copy; that is fine for a usage log.

  // Other tools that call SKY with their own sign-in (Google Apps Script tools such as Returned Mail) send their calls here,
  // so this one report covers every tool. Needs SKY_USAGE_INGEST_KEY on Render; the tool sends the same key in X-Usage-Key.
  app.post('/api/sky-usage/ingest', async (req, res) => {
    const want = String(process.env.SKY_USAGE_INGEST_KEY || '');
    const got = String(req.get('x-usage-key') || '');
    if (want.length < 24) return res.status(503).json({ error: 'Usage ingest is not set up.' });
    const a = Buffer.from(got), b = Buffer.from(want);
    if (a.length !== b.length || !require('node:crypto').timingSafeEqual(a, b)) return res.status(401).json({ error: 'Not allowed.' });
    if (disabled || !supabase) return res.status(503).json({ error: 'Call logging is off.' });
    let rows;
    try { rows = ingestRows(req.body); } catch (e) { return res.status(400).json({ error: e.message }); }
    if (!rows.length) return res.json({ saved: 0 });
    const { error } = await supabase.from('sky_call_log').insert(rows);
    if (error) { warn('could not save ingested calls: ' + error.message); return res.status(500).json({ error: 'Could not save.' }); }
    res.json({ saved: rows.length });
  });

  app.get('/api/admin/sky-usage', requireAdmin, async (req, res) => {
    // ?hours=N gives an hourly chart over the last N hours (the tables then cover the same whole days); otherwise ?days=N, daily.
    const hours = req.query.hours ? Math.max(1, Math.min(336, parseInt(req.query.hours, 10) || 24)) : null;
    const days = hours ? Math.ceil(hours / 24) : Math.max(1, Math.min(366, parseInt(req.query.days, 10) || 30));
    await flush().catch(() => {});   // include the calls still waiting in memory
    const [sum, hourly] = await Promise.all([
      supabase.rpc('sky_usage_summary', { p_days: days }),
      hours ? supabase.rpc('sky_usage_hourly', { p_hours: hours }) : Promise.resolve({ data: null, error: null }),
    ]);
    const error = sum.error || hourly.error;
    if (error) {
      const msg = error.message || '';
      return res.status(500).json({ error: /sky_usage_hourly/.test(msg) ? 'The hourly view has not been set up yet: run sql/gd-32-sky-usage-hourly.sql in Supabase.'
        : /sky_usage_summary|sky_call_log/.test(msg) ? 'The call log has not been set up yet: run sql/gd-31-sky-call-log.sql in Supabase.' : msg });
    }
    res.json({ ...sum.data, days, hours, hourly: hourly.data, logging: !disabled, queued: queue.length, instance: INSTANCE });
  });
}

module.exports = { withSource, callerOf, track, requestLabeler, mount, flush, _test: { normalizePath, ingestRows } };
