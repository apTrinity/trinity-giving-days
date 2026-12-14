// Read-only lookups for Trinity's other tools (Google Apps Script tools such as Returned Mail), so they can use the nightly
// RE copy in gd_donors instead of running slow RE queries with summary columns.
//
//   POST /api/tools/giving   { ids: ['12345', ...] }  ->  { records: { '12345': { fy_cur, fy_last, fy_prior, last_gift, life_af, life_restricted, life_events, synced_at } } }
//
// Only giving figures for the record IDs asked for: no names, emails or addresses. At most 500 IDs per call.
// Protected by a shared key in the X-Usage-Key header: TOOLS_API_KEY on Render, or SKY_USAGE_INGEST_KEY when that is not set
// (the same key the tools already use to send their SKY calls to the usage report).

const crypto = require('node:crypto');

const MAX_IDS = 500;
const BASE = 're_id, giving_ytd, giving_fy_last, giving_fy_prior, last_gift_date, synced_at';
const LIFETIME = ', lifetime_af, lifetime_restricted, lifetime_events';   // sql/gd-37-lifetime-giving.sql

function keyOk(got) {
  const want = String(process.env.TOOLS_API_KEY || process.env.SKY_USAGE_INGEST_KEY || '');
  if (want.length < 24) return null;   // not set up
  const a = Buffer.from(String(got || '')), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const num = v => (v == null || v === '' ? null : Number(v));

function shape(d) {
  return {
    fy_cur: num(d.giving_ytd), fy_last: num(d.giving_fy_last), fy_prior: num(d.giving_fy_prior), last_gift: d.last_gift_date || null,
    life_af: num(d.lifetime_af), life_restricted: num(d.lifetime_restricted), life_events: num(d.lifetime_events), synced_at: d.synced_at || null,
  };
}

module.exports = function mountToolsApi(app, { supabase }) {
  app.post('/api/tools/giving', async (req, res) => {
    const ok = keyOk(req.get('x-usage-key'));
    if (ok === null) return res.status(503).json({ error: 'Tool lookups are not set up.' });
    if (!ok) return res.status(401).json({ error: 'Not allowed.' });
    const ids = Array.isArray(req.body && req.body.ids) ? [...new Set(req.body.ids.map(String).filter(id => /^\d{1,12}$/.test(id)))] : null;
    if (!ids) return res.status(400).json({ error: 'ids must be a list of RE record IDs.' });
    if (ids.length > MAX_IDS) return res.status(400).json({ error: 'At most ' + MAX_IDS + ' IDs at a time.' });
    if (!ids.length) return res.json({ records: {} });
    let { data, error } = await supabase.from('gd_donors').select(BASE + LIFETIME).in('re_id', ids);
    if (error && error.code === '42703') ({ data, error } = await supabase.from('gd_donors').select(BASE).in('re_id', ids));   // before gd-37 is run
    if (error) { console.warn('[tools-api] giving lookup failed:', error.message); return res.status(500).json({ error: 'Lookup failed.' }); }
    const records = {};
    for (const d of data || []) records[String(d.re_id)] = shape(d);
    res.json({ records });
  });
};

module.exports._test = { keyOk, shape };
