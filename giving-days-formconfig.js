// Form editor for the Trinity Fund gift form (public/give.html): what staff may change without a developer.
//
// The published settings live in gd_settings.form_config (sql/gd-30-form-config.sql) and are put into the page the same way the rest of its
// data is (window.__GD.form). Anything not set falls back to the wording and options built into give.html, so an empty config is today's
// form, and so is a database that has not had the SQL run. The editor can change wording, the preset amounts, and which optional parts show.
// It cannot touch payment, validation or where data goes in Raiser's Edge, and the server still enforces its own limits (minimum gift, etc.).
//
// Text is only ever plain text: the form writes it with textContent, and sanitize() also trims it, caps its length and drops anything unknown.

const TEXT_LIMITS = {
  intro_title: 120, intro_text: 300,
  address_label: 80, address_hint: 160,
  comments_label: 80, comments_hint: 80,
  tribute_check: 140, anon_check: 140,
  thanks_text: 400,
};
const SHOW_KEYS = ['levels', 'connection', 'address', 'comments', 'tribute', 'anonymous', 'match'];
const TRIBUTE_KEYS = ['honor', 'memory'];
const MIN_AMOUNT = 5, MAX_AMOUNT = 1000000, MAX_AMOUNTS = 10, HISTORY = 20;

const clean = (v, max) => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';

// Turns anything an admin page sends into a config the form can trust. Unknown keys are dropped; blanks mean "use the built-in wording".
function sanitize(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const out = {};
  const amountList = a => Array.isArray(a) ? [...new Set(a.map(Number).filter(n => Number.isFinite(n) && n >= MIN_AMOUNT && n <= MAX_AMOUNT).map(n => Math.round(n * 100) / 100))].sort((x, y) => x - y).slice(0, MAX_AMOUNTS) : [];
  const once = amountList(src.amounts), monthly = amountList(src.amounts_monthly);
  if (once.length) out.amounts = once;
  if (monthly.length) out.amounts_monthly = monthly;   // blank = a monthly gift offers the same amounts as a one-time gift
  if (src.other === false) out.other = false;
  const pre = {}, preNum = v => { const n = Number(v); return v !== null && v !== '' && Number.isFinite(n) && n >= MIN_AMOUNT && n <= MAX_AMOUNT ? Math.round(n * 100) / 100 : null; };
  const preOnce = src.preselect && preNum(src.preselect.once), preMonthly = src.preselect && preNum(src.preselect.monthly);
  if (preOnce) pre.once = preOnce;
  if (preMonthly) pre.monthly = preMonthly;   // the amount chosen when a visitor with no suggested amounts arrives; blank = nothing chosen
  if (Object.keys(pre).length) out.preselect = pre;
  const text = {};
  for (const [k, max] of Object.entries(TEXT_LIMITS)) { const v = clean(src.text && src.text[k], max); if (v) text[k] = v; }
  if (Object.keys(text).length) out.text = text;
  const show = {};
  for (const k of SHOW_KEYS) if (src.show && src.show[k] === false) show[k] = false;   // only "hidden" is stored; everything else shows
  if (Object.keys(show).length) out.show = show;
  if (src.address_required === true && show.address !== false) out.address_required = true;
  if (src.levels_start === 'closed' && show.levels !== false) out.levels_start = 'closed';   // the giving-levels panel starts closed (open is the built-in)
  const tt = {};
  for (const k of TRIBUTE_KEYS) {
    const t = src.tribute_types && src.tribute_types[k];
    if (!t || typeof t !== 'object') continue;
    const e = {};
    if (t.on === false) e.on = false;
    const label = clean(t.label, 40);
    if (label) e.label = label;
    if (Object.keys(e).length) tt[k] = e;
  }
  if (Object.keys(tt).length) out.tribute_types = tt;
  return out;
}

const same = (a, b) => JSON.stringify(a || {}) === JSON.stringify(b || {});
const missingColumn = err => !!err && (err.code === '42703' || /form_config/.test(err.message || ''));

let cache = null;   // the published config, kept for a short while so every page view does not read the database
const TTL = 20 * 1000;
// The published config for the public form, or null (use the built-in form). Never throws: a database problem must not break the page.
async function loadPublished(supabase) {
  if (cache && Date.now() - cache.at < TTL) return cache.config;
  try {
    const { data, error } = await supabase.from('gd_settings').select('form_config').eq('id', 1).single();
    if (error) throw error;
    const config = data && data.form_config ? sanitize(data.form_config) : null;
    cache = { at: Date.now(), config: config && Object.keys(config).length ? config : null };
    return cache.config;
  } catch (err) {
    if (!missingColumn(err)) console.error('form config:', err.message);
    cache = { at: Date.now() - TTL + 5000, config: null };   // try again in 5 seconds
    return null;
  }
}

module.exports = (app, { supabase, requireAdmin }) => {
  // The published config and its history. needs_sql: true until sql/gd-30 has been run.
  app.get('/api/admin/gd/form-config', requireAdmin, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { data, error } = await supabase.from('gd_settings').select('form_config, form_config_history').eq('id', 1).single();
    if (error) {
      if (missingColumn(error)) return res.json({ needs_sql: true, config: {}, history: [] });
      return res.status(500).json({ error: error.message });
    }
    res.json({ config: sanitize(data && data.form_config), history: Array.isArray(data && data.form_config_history) ? data.form_config_history : [] });
  });

  // Publish: the previous published version goes onto the history (newest first, 20 kept), then the new one goes live.
  app.put('/api/admin/gd/form-config', requireAdmin, async (req, res) => {
    const next = sanitize(req.body && req.body.config);
    const { data: row, error } = await supabase.from('gd_settings').select('form_config, form_config_history').eq('id', 1).single();
    if (error) return res.status(missingColumn(error) ? 409 : 500).json({ error: missingColumn(error) ? 'Run sql/gd-30-form-config.sql in Supabase first.' : error.message });
    const before = sanitize(row && row.form_config);
    if (same(before, next)) return res.json({ ok: true, unchanged: true, config: next, history: row.form_config_history || [] });
    let history = Array.isArray(row.form_config_history) ? row.form_config_history : [];
    history = [{ at: new Date().toISOString(), by: (req.user && req.user.email) || '', config: before }, ...history].slice(0, HISTORY);
    const { error: e2 } = await supabase.from('gd_settings').update({ form_config: Object.keys(next).length ? next : null, form_config_history: history }).eq('id', 1);
    if (e2) return res.status(500).json({ error: e2.message });
    cache = null;
    console.log('[GD] Trinity Fund form settings published by', (req.user && req.user.email) || 'unknown');
    res.json({ ok: true, config: next, history });
  });
};
module.exports.loadPublished = loadPublished;
module.exports.sanitize = sanitize;
