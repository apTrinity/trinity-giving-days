// Monthly (recurring) gifts from the Trinity Fund page. Everything here is OFF until GD_RECURRING=on on Render.
//
// How a monthly gift works
//   1. The donor chooses "Monthly" on /give. Blackbaud's checkout takes the first payment and saves the card (isRecurring).
//   2. /api/gd/gift captures that payment as usual (it is an ordinary gift row, imported to RE with the others) and, from the capture
//      response, reads the saved-card token. record() stores the rest of the monthly gift in gd_recurring (sql/gd-28-recurring.sql).
//   3. A recurring gift is created in RE NXT through the Gift API (POST /gift/v1/gifts, type RecurringGift) starting one month after the
//      first payment, with the token and the payment configuration. RE and Blackbaud then charge the card each month, as they do for
//      gifts made on the NXT form. Staff do this from the admin "Monthly" tab; with GD_RECURRING_AUTO=on it is done for donors we can
//      match to an RE record the moment the gift arrives.
//   The first payment is deliberately NOT attached to the RE recurring gift: how Blackbaud records a checkout payment inside a new recurring
//   gift is undocumented for the new checkout and one developer saw a double charge, so the schedule starts next month instead.
//
// The saved-card token is a secret: it is never sent to a browser, never logged, never emailed, and never returned by the admin routes.

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const enabled = () => String(process.env.GD_RECURRING || '').toLowerCase() === 'on';
const autoCreate = () => String(process.env.GD_RECURRING_AUTO || '').toLowerCase() === 'on';

// Looks through a Blackbaud response for the saved-card token: a GUID-shaped value under a key that says "token".
// The capture response's exact field is not documented, so the key names are tried in order of likelihood. Returns { token, key } or null.
function extractToken(data) {
  const found = [];
  const walk = (o, depth, path) => {
    if (!o || typeof o !== 'object' || depth > 3) return;
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === 'string') { if (GUID_RE.test(v) && !/^[0-]+$/.test(v) && /token/i.test(k)) found.push({ key: path + k, leaf: k, token: v }); }
      else walk(v, depth + 1, path + k + '.');
    }
  };
  walk(data, 0, '');
  for (const name of ['account_token', 'accountToken', 'card_token', 'cardToken', 'payment_token', 'paymentToken', 'token']) {
    const hit = found.find(f => f.leaf === name);
    if (hit) return { token: hit.token, key: hit.key };
  }
  return found.length ? { token: found[0].token, key: found[0].key } : null;
}

// The key names (never the values) of a response, for the logs: how we learn what Blackbaud really returns.
function describeKeys(data) {
  const out = [];
  const walk = (o, depth, path) => {
    if (!o || typeof o !== 'object' || depth > 3 || out.length > 60) return;
    for (const [k, v] of Object.entries(o)) {
      out.push(path + k + (v && typeof v === 'object' ? '{}' : ''));
      walk(v, depth + 1, path + k + '.');
    }
  };
  walk(data, 0, '');
  return out;
}

// The date of the first scheduled payment: the same day next month, in New York time, never later than the 28th (so every month has it).
function nextStartDate(from) {
  const ny = new Date(from || Date.now()).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });   // YYYY-MM-DD
  let [y, m, d] = ny.split('-').map(Number);
  m += 1; if (m > 12) { m = 1; y += 1; }
  d = Math.min(d, 28);
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// The Gift API request for a monthly gift (POST /gift/v1/gifts). date and start_date are the same value on purpose: Blackbaud rejects a
// start date earlier than the gift date, which happens when one carries a time and the other does not.
const refText = gift => [gift && gift.tribute_name ? ({ honor: 'In honor of', memory: 'In memory of', support: 'In support of' }[gift.tribute_type] || 'Tribute') + ' ' + gift.tribute_name : '', gift && gift.comments || '']
  .filter(Boolean).join(' | ').replace(/\s+/g, ' ').slice(0, 250);
const nyDate = iso => new Date(iso || Date.now()).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });   // YYYY-MM-DD

// The first payment, already charged at checkout, recorded as a payment on the recurring gift. It carries the BBMS transaction id and NO saved-card token,
// so it records the payment and cannot charge the card.
function buildFirstPayment(rec, gift, ids, reGiftId) {
  const amount = Number(gift.amount);
  const split = { amount: { value: amount }, fund_id: String(ids.fund_id) };
  if (ids.campaign_id) split.campaign_id = String(ids.campaign_id);
  if (ids.appeal_id) split.appeal_id = String(ids.appeal_id);
  const body = {
    type: 'RecurringGiftPayment',
    constituent_id: String(rec.constituent_id),
    amount: { value: amount },
    date: `${nyDate(gift.created_at)}T00:00:00`,
    gift_splits: [split],
    payments: [{ payment_method: 'CreditCard', bbps_transaction_id: String(gift.transaction_id), bbps_configuration_id: ids.bbps_configuration_id }],
    linked_gifts: [String(reGiftId)],
    is_anonymous: !!rec.anonymous,
    lookup_id: `TFPAY-${String(rec.id).slice(0, 8).toUpperCase()}`,
  };
  const ref = refText(gift);
  if (ref) body.reference = ref;
  return body;
}

function buildReGift(rec, ids, gift) {
  const day = `${rec.start_date}T00:00:00`;
  const amount = Number(rec.amount);
  const ref = refText(gift);
  const split = { amount: { value: amount }, fund_id: String(ids.fund_id) };
  if (ids.campaign_id) split.campaign_id = String(ids.campaign_id);
  if (ids.appeal_id) split.appeal_id = String(ids.appeal_id);
  const body = {
    type: 'RecurringGift',
    constituent_id: String(rec.constituent_id),
    amount: { value: amount },
    date: day,
    post_status: 'DoNotPost',   // RE refuses a recurring gift with any other post status (its payments post as they are charged)
    gift_splits: [split],
    payments: [{ payment_method: 'CreditCard', account_token: rec.account_token, bbps_configuration_id: ids.bbps_configuration_id }],
    recurring_gift_schedule: { frequency: rec.frequency || 'MONTHLY', start_date: day },
    is_anonymous: !!rec.anonymous,
    lookup_id: `TFREC-${String(rec.id).slice(0, 8).toUpperCase()}`,
  };
  if (ref) body.reference = ref;
  return body;
}

let ctx = null;   // { supabase, skyRequest }, set when the routes are mounted
const idCache = new Map();   // "funds|name" -> { id, at }
const CACHE_MS = 60 * 60 * 1000;

async function lookupId(kind, name) {
  const key = kind + '|' + name.toLowerCase();
  const c = idCache.get(key);
  if (c && Date.now() - c.at < CACHE_MS) return c.id;
  const want = name.trim().toLowerCase();
  const match = list => list.find(x => String(x.description || '').trim().toLowerCase() === want) || list.find(x => String(x.lookup_id || '').trim().toLowerCase() === want);
  const fetchList = async q => ((await ctx.skyRequest({ method: 'get', url: `https://api.sky.blackbaud.com/fundraising/v1/${kind}?${q}` })).data || {}).value || [];
  let hit = match(await fetchList(`search_text=${encodeURIComponent(name)}&limit=50`));
  let all = null;
  if (!hit) { all = await fetchList('limit=5000'); hit = match(all); }   // the name may be a lookup ID the search does not cover: look through the whole list
  if (!hit) {
    const near = (all || []).filter(x => /2026|annual|trinity fund|unrest/i.test(`${x.description} ${x.lookup_id}`)).slice(0, 8)
      .map(x => `"${x.description}"${x.lookup_id && x.lookup_id !== x.description ? ` (lookup ID ${x.lookup_id})` : ''}`);
    throw Object.assign(new Error(`Raiser's Edge has no ${kind.replace(/s$/, '')} named "${name}".` + (near.length ? ` Closest: ${near.join('; ')}.` : '') + ' Check the names in Integration settings.'), { definite: true });
  }
  idCache.set(key, { id: String(hit.id), at: Date.now() });
  return String(hit.id);
}

// Fund, campaign and appeal ids for the gift: env overrides, else looked up by the same names the RE import file uses.
async function resolveIds() {
  const { data } = await ctx.supabase.from('gd_settings').select('re_import').eq('id', 1).single().then(r => r, () => ({ data: null }));
  const s = { campaign: 'Unrest. Oper.', fund: '2026-2027 Annual', appeal: '', ...((data && data.re_import) || {}) };
  const ids = { bbps_configuration_id: process.env.PAYMENT_CONFIG_ID_LIVE };
  if (!ids.bbps_configuration_id) throw Object.assign(new Error('PAYMENT_CONFIG_ID_LIVE is not set on the server.'), { definite: true });
  ids.fund_id = process.env.GD_RECURRING_FUND_ID || await lookupId('funds', s.fund);
  ids.campaign_id = process.env.GD_RECURRING_CAMPAIGN_ID || (s.campaign ? await lookupId('campaigns', s.campaign) : null);
  ids.appeal_id = process.env.GD_RECURRING_APPEAL_ID || (s.appeal ? await lookupId('appeals', s.appeal) : null);
  return ids;
}

const SAFE_COLUMNS = 'id, gift_id, transaction_id, frequency, amount, start_date, first_name, last_name, email, anonymous, donor_id, constituent_id, status, re_gift_id, note, is_test, created_at, updated_at';   // everything but account_token

// Store the monthly gift that goes with a payment that was just captured. Never throws; returns { id, status, start_date } or null.
async function record(gift, capData, log = console) {
  try {
    const found = extractToken(capData);
    log.log(`[GD] monthly gift requested: capture response fields: ${describeKeys(capData).join(', ') || '(none)'}; saved-card token ${found ? 'found at ' + found.key : 'NOT found'}`);
    let constituent = null;
    if (gift.donor_id) {
      const { data: d } = await ctx.supabase.from('gd_donors').select('re_id, household_re_id').eq('id', gift.donor_id).maybeSingle();
      if (d) constituent = String(d.household_re_id || d.re_id || '') || null;   // credited to the household's main record, as the RE import does
    }
    const status = gift.is_test ? 'test' : !found ? 'no_token' : constituent ? 'ready' : 'needs_review';
    const row = {
      gift_id: gift.id, transaction_id: gift.transaction_id, frequency: 'MONTHLY', amount: gift.amount, start_date: nextStartDate(gift.created_at),
      first_name: gift.first_name || null, last_name: gift.last_name || null, email: gift.email || null, anonymous: !!gift.anonymous,
      donor_id: gift.donor_id || null, constituent_id: constituent, account_token: found ? found.token : null, status, is_test: !!gift.is_test,
      note: !found && !gift.is_test ? 'Blackbaud returned no saved-card token with this payment. Contact the donor to set up the monthly gift another way.' : null,
    };
    const { data, error } = await ctx.supabase.from('gd_recurring').insert(row).select('id').single();
    if (error) throw error;
    await ctx.supabase.from('gd_gifts').update({ recurring_id: data.id }).eq('id', gift.id);
    return { id: data.id, status, start_date: row.start_date };
  } catch (err) {
    log.error('[GD] monthly gift could NOT be saved (the first payment was captured and recorded):', err && err.message || err);
    return null;
  }
}

// Create the RE recurring gift for one stored monthly gift. Safe against a double click and against an unclear answer from Blackbaud:
// the row is claimed first, and after an answer we cannot read (timeout, server error) it is parked as check_in_re for a person to look in RE.
async function createInRE(id, constituentOverride) {
  const claim = await ctx.supabase.from('gd_recurring').update({ status: 'creating', updated_at: new Date().toISOString(), ...(constituentOverride ? { constituent_id: String(constituentOverride) } : {}) })
    .eq('id', id).in('status', ['ready', 'needs_review', 'failed']).select('*').maybeSingle();
  if (claim.error) throw claim.error;
  const rec = claim.data;
  if (!rec) return { ok: false, code: 409, error: 'This monthly gift is not waiting to be created (it may already be created, or in progress).' };
  const set = async v => ctx.supabase.from('gd_recurring').update({ ...v, updated_at: new Date().toISOString() }).eq('id', id);
  if (rec.is_test) { await set({ status: 'test' }); return { ok: false, code: 400, error: 'This was a test gift: there is nothing to create in RE.' }; }
  if (!rec.account_token) { await set({ status: 'no_token' }); return { ok: false, code: 400, error: 'There is no saved card for this gift.' }; }
  if (!/^\d{1,12}$/.test(String(rec.constituent_id || ''))) { await set({ status: 'needs_review' }); return { ok: false, code: 400, error: 'Enter the donor\'s Raiser\'s Edge ID (the number in the record\'s address) first.' }; }
  let ids;
  try { ids = await resolveIds(); } catch (err) { await set({ status: 'failed', note: String(err.message || err).slice(0, 300) }); return { ok: false, code: 502, error: String(err.message || err).slice(0, 300) }; }
  let gift = null;
  if (rec.gift_id) { const g = await ctx.supabase.from('gd_gifts').select('tribute_type, tribute_name, comments').eq('id', rec.gift_id).maybeSingle(); gift = g.data || null; }
  try {
    const r = await ctx.skyRequest({ method: 'post', url: 'https://api.sky.blackbaud.com/gift/v1/gifts', data: buildReGift(rec, ids, gift), headers: { 'Content-Type': 'application/json' } });
    const reId = r.data && (r.data.id || r.data.gift_id) ? String(r.data.id || r.data.gift_id) : null;
    await set({ status: 'created', re_gift_id: reId, note: reId ? null : 'Created in RE, but Blackbaud did not return the gift id. Look for lookup ID ' + buildReGift(rec, ids, null).lookup_id + '.' });
    console.log(`[GD] RE recurring gift created for monthly gift ${id} (RE gift ${reId || 'id not returned'})`);
    // Second step, in the same click: record the first payment (already charged) on the new recurring gift. If it cannot be done the recurring gift stays
    // created, the row says why, and the "Record first payment in RE" button stays for a retry.
    let first = null;
    if (reId) {
      try { first = await recordFirstPayment(id); }
      catch (e) { first = { ok: false, code: 500, error: 'The first payment could not be recorded.' }; console.error('[GD] first payment step failed:', e && e.message || e); }
    }
    return { ok: true, re_gift_id: reId, first_payment: first ? { ok: !!first.ok, error: first.ok ? null : first.error } : null };
  } catch (err) {
    const st = err.response && err.response.status;
    const d = err.response && err.response.data;
    const msg = String((d && (d.message || d.error_name || (Array.isArray(d) && d[0] && d[0].message))) || err.message || 'unknown').slice(0, 300);
    // A clear refusal (4xx other than a time-out) means nothing was created: safe to fix and try again. Anything else is unclear.
    const definite = !!st && st >= 400 && st < 500 && st !== 408;
    await set({ status: definite ? 'failed' : 'check_in_re', note: definite ? msg : `Blackbaud's answer could not be read (${st || 'no answer'}). Look in RE for lookup ID ${buildReGift(rec, { fund_id: 0 }, null).lookup_id} before trying again. ${msg}` });
    console.error(`[GD] RE recurring gift for monthly gift ${id} not confirmed:`, st || 'no answer', msg);
    return { ok: false, code: definite ? 422 : 502, error: definite ? msg : 'Blackbaud did not answer clearly. Check Raiser\'s Edge for the gift before trying again.' };
  }
}

// Record the first payment (already charged at checkout) as the first payment of the RE recurring gift. Never charges: no card token is sent.
// The gift's "already in RE" marker (re_synced_at) is claimed first, so the same payment is never recorded twice and never also goes out in the gift import.
async function recordFirstPayment(id) {
  const { data: rec, error } = await ctx.supabase.from('gd_recurring').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!rec || rec.status !== 'created' || !rec.re_gift_id) return { ok: false, code: 409, error: 'The recurring gift has to be created in RE first.' };
  if (rec.is_test) return { ok: false, code: 400, error: 'This was a test gift.' };
  const { data: gift, error: ge } = await ctx.supabase.from('gd_gifts').select('id, transaction_id, amount, created_at, tribute_type, tribute_name, comments, re_synced_at').eq('id', rec.gift_id).maybeSingle();
  if (ge) throw ge;
  if (!gift || !gift.transaction_id) return { ok: false, code: 400, error: 'The first payment could not be found.' };
  if (gift.re_synced_at) return { ok: false, code: 409, error: 'This payment is already marked as in Raiser\'s Edge (recorded before, or sent with a gift import).' };
  const claim = await ctx.supabase.from('gd_gifts').update({ re_synced_at: new Date().toISOString() }).eq('id', gift.id).is('re_synced_at', null).select('id').maybeSingle();
  if (claim.error) throw claim.error;
  if (!claim.data) return { ok: false, code: 409, error: 'This payment is already being recorded.' };
  const release = () => ctx.supabase.from('gd_gifts').update({ re_synced_at: null }).eq('id', gift.id);
  const note = text => ctx.supabase.from('gd_recurring').update({ note: text, updated_at: new Date().toISOString() }).eq('id', id);
  let ids;
  const again = ' Use the "Record first payment in RE" button to try again.';
  try { ids = await resolveIds(); } catch (err) { await release(); const m = String(err.message || err).slice(0, 300); await note('First payment not recorded yet: ' + m + again); return { ok: false, code: 502, error: m }; }
  const body = buildFirstPayment(rec, gift, ids, rec.re_gift_id);
  try {
    const r = await ctx.skyRequest({ method: 'post', url: 'https://api.sky.blackbaud.com/gift/v1/gifts', data: body, headers: { 'Content-Type': 'application/json' } });
    const payId = r.data && (r.data.id || r.data.gift_id) ? String(r.data.id || r.data.gift_id) : null;
    await note(`First payment recorded in RE${payId ? ' (RE gift ' + payId + ')' : ''}.`);
    console.log(`[GD] first payment recorded on RE recurring gift ${rec.re_gift_id} for monthly gift ${id}${payId ? ' (RE gift ' + payId + ')' : ''}`);
    return { ok: true, re_payment_id: payId };
  } catch (err) {
    const st = err.response && err.response.status;
    const d = err.response && err.response.data;
    const msg = String((d && (d.message || d.error_name || (Array.isArray(d) && d[0] && d[0].message))) || err.message || 'unknown').slice(0, 300);
    const definite = !!st && st >= 400 && st < 500 && st !== 408;
    if (definite) { await release(); await note('First payment not recorded yet: ' + msg + again); console.error(`[GD] first payment for monthly gift ${id} refused by RE:`, st, msg); return { ok: false, code: 422, error: msg }; }
    // Unclear answer: keep the marker (so it is not also imported) and tell staff to look.
    await note(`The answer for recording the first payment could not be read (${st || 'no answer'}). Look in RE for lookup ID ${body.lookup_id} before doing anything else. ${msg}`);
    console.error(`[GD] first payment for monthly gift ${id} not confirmed:`, st || 'no answer', msg);
    return { ok: false, code: 502, error: 'Blackbaud did not answer clearly. Check Raiser\'s Edge for the payment (lookup ID ' + body.lookup_id + ') before doing anything else.' };
  }
}

module.exports = function mountGivingDaysRecurring(app, { supabase, requireAdmin, skyRequest }) {
  ctx = { supabase, skyRequest };
  const fail = (res, err) => { console.error('giving-days-recurring:', err && err.message || err); res.status(500).json({ error: 'Something went wrong. Please try again.' }); };
  const missingTable = err => err && (err.code === '42P01' || err.code === 'PGRST205' || /gd_recurring/.test(err.message || ''));

  // Admin: every monthly gift (never with its token), and whether the form is taking them.
  app.get('/api/admin/gd/recurring', requireAdmin, async (req, res) => {
    try {
      const { data, error } = await supabase.from('gd_recurring').select(SAFE_COLUMNS).order('created_at', { ascending: false }).limit(500);
      if (error) { if (missingTable(error)) return res.json({ enabled: enabled(), auto: autoCreate(), items: [], needs_sql: true }); throw error; }
      const items = data || [];
      // For created rows: is the first payment already in RE (recorded on the recurring gift, or sent with a gift import)?
      const giftIds = items.filter(i => i.status === 'created' && i.gift_id).map(i => i.gift_id);
      if (giftIds.length) {
        const g = await supabase.from('gd_gifts').select('id, re_synced_at').in('id', giftIds);
        const synced = new Map(((g && g.data) || []).map(x => [x.id, !!x.re_synced_at]));
        items.forEach(i => { if (synced.has(i.gift_id)) i.first_payment_in_re = synced.get(i.gift_id); });
      }
      res.json({ enabled: enabled(), auto: autoCreate(), items });
    } catch (err) { fail(res, err); }
  });

  // Admin: record the first (already charged) payment on the RE recurring gift. Does not charge the card.
  app.post('/api/admin/gd/recurring/:id/first-payment', requireAdmin, async (req, res) => {
    const id = String(req.params.id || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'Not a valid id.' });
    try {
      const r = await recordFirstPayment(id);
      if (!r.ok) return res.status(r.code || 500).json({ error: r.error });
      res.json({ ok: true, re_payment_id: r.re_payment_id });
    } catch (err) { fail(res, err); }
  });

  // Admin: create the RE recurring gift (optionally with the donor's RE id typed by staff for an unmatched donor).
  app.post('/api/admin/gd/recurring/:id/create', requireAdmin, async (req, res) => {
    const id = String(req.params.id || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'Not a valid id.' });
    const typed = req.body && req.body.constituent_id != null ? String(req.body.constituent_id).trim() : '';
    if (typed && !/^\d{1,12}$/.test(typed)) return res.status(400).json({ error: 'The Raiser\'s Edge ID is a number, like 12345.' });
    try {
      const r = await createInRE(id, typed || null);
      if (!r.ok) return res.status(r.code || 500).json({ error: r.error });
      res.json({ ok: true, re_gift_id: r.re_gift_id, first_payment: r.first_payment });
    } catch (err) { fail(res, err); }
  });

  // Admin: small corrections. action: 'cancel' (the donor changed their mind before it was created), 'created' (a person found it in RE; re_gift_id optional),
  // 'retry' (a person checked RE and it is not there), 'constituent' (save the donor's RE id).
  app.put('/api/admin/gd/recurring/:id', requireAdmin, async (req, res) => {
    const id = String(req.params.id || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'Not a valid id.' });
    const b = req.body || {};
    const now = new Date().toISOString();
    try {
      let upd = null, from = null;
      if (b.action === 'cancel') { upd = { status: 'cancelled', note: String(b.note || 'Cancelled by staff.').slice(0, 300) }; from = ['ready', 'needs_review', 'failed', 'no_token', 'check_in_re']; }
      else if (b.action === 'created') { upd = { status: 'created', re_gift_id: b.re_gift_id ? String(b.re_gift_id).slice(0, 40) : null, note: 'Confirmed in RE by staff.' }; from = ['check_in_re', 'failed']; }
      else if (b.action === 'retry') { upd = { status: 'ready', note: null }; from = ['check_in_re']; }
      else if (b.action === 'constituent') {
        const c = String(b.constituent_id || '').trim();
        if (!/^\d{1,12}$/.test(c)) return res.status(400).json({ error: 'The Raiser\'s Edge ID is a number, like 12345.' });
        upd = { constituent_id: c, status: 'ready' }; from = ['needs_review', 'ready', 'failed'];
      } else return res.status(400).json({ error: 'Unknown action.' });
      const { data, error } = await supabase.from('gd_recurring').update({ ...upd, updated_at: now }).eq('id', id).in('status', from).select(SAFE_COLUMNS).maybeSingle();
      if (error) throw error;
      if (!data) return res.status(409).json({ error: 'That monthly gift is not in a state where this can be done.' });
      res.json({ ok: true, item: data });
    } catch (err) { fail(res, err); }
  });
};

module.exports.enabled = enabled;
module.exports.autoCreate = autoCreate;
module.exports.record = record;
module.exports.createInRE = createInRE;
module.exports.extractToken = extractToken;
module.exports.lookupId = lookupId;   // for tests
module.exports.describeKeys = describeKeys;
module.exports.nextStartDate = nextStartDate;
module.exports.buildReGift = buildReGift;
module.exports.buildFirstPayment = buildFirstPayment;
module.exports.recordFirstPayment = recordFirstPayment;
