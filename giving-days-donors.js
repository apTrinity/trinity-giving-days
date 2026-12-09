// Giving Days personalization: random link codes, donor tags, and which challenges a donor counts toward.
// Tables: gd_donors (see sql/gd-05-donors.sql). Server-side access only.
// A personalized link is https://<site>/<6-character code>. Real pages always win over a code
// (this mounts last), and generated codes skip RESERVED.
// NOTE: if you add a page whose path is exactly 6 characters, add it to RESERVED.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';  // 31 characters: no 0/o, 1/i/l
const TOKEN_LEN = 6;
const TOKEN_RE = /^[a-hj-km-np-z2-9]{6}$/i;
// Words that fit the 6-character code shape but are real paths or common scanner probes: never issued as codes, never looked up.
const RESERVED = new Set(['admin', 'parent', 'giving', 'static', 'status', 'assets', 'search', 'backup', 'events', 'thanks', 'secret', 'secure', 'config', 'stream', 'public', 'images', 'upload']);

function makeToken() {
  for (;;) {
    let t = '';
    for (let i = 0; i < TOKEN_LEN; i++) t += ALPHABET[crypto.randomInt(ALPHABET.length)];
    if (!RESERVED.has(t)) return t;
  }
}

// Tags a donor effectively has: import tags plus admin additions, minus admin removals.
function effectiveTags(d) {
  const removed = new Set(d.tags_removed || []);
  return [...new Set([...(d.import_tags || []), ...(d.tags_added || [])])].filter(t => !removed.has(t));
}

// Who-counts rule for challenges and audiences (see sql/gd-03, gd-04, gd-07): any tag AND any grade AND
// class-year range AND (if given) one of the specific class years. Empty = no limit.
function qualifies(c, donor) {
  const tags = donor.tags || [], grades = donor.grades || [], year = donor.class_year;
  if ((c.tags || []).length && !c.tags.some(t => tags.includes(t))) return false;
  if ((c.grades || []).length && !c.grades.some(g => grades.includes(g))) return false;
  if ((c.class_years || []).length && (year == null || !c.class_years.includes(year))) return false;
  const lo = c.class_year_min, hi = c.class_year_max;
  if (lo != null || hi != null) {
    if (year == null) return false;
    if (lo != null && year < lo) return false;
    if (hi != null && year > hi) return false;
  }
  return true;
}

// Wrong-code guesses per visitor: 20 misses in 10 minutes and that visitor is paused.
const misses = new Map();
const MISS_LIMIT = 20, MISS_WINDOW_MS = 10 * 60 * 1000;
const { clientId: visitorId } = require('./giving-days-ratelimit');
// Backstop that does not depend on knowing who is asking: if wrong codes are being tried at a rate no real donors would
// cause (hundreds in ten minutes, from many addresses), personal lookups are slowed to a few a second and the rest get the
// plain page. Gifts are never affected.
let globalMiss = { n: 0, start: Date.now() }, lookupSecond = { n: 0, at: 0 };
const GLOBAL_MISS_LIMIT = parseInt(process.env.GD_GLOBAL_MISS_LIMIT || '500', 10);
function lookupAllowed() {
  const now = Date.now();
  if (now - globalMiss.start > MISS_WINDOW_MS) globalMiss = { n: 0, start: now };
  if (globalMiss.n <= GLOBAL_MISS_LIMIT) return true;
  const sec = Math.floor(now / 1000);
  if (lookupSecond.at !== sec) lookupSecond = { n: 0, at: sec };
  return ++lookupSecond.n <= 5;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of misses) if (now - v.start > MISS_WINDOW_MS) misses.delete(k); }, MISS_WINDOW_MS).unref();
function blocked(id) {
  const m = misses.get(id);
  if (!m) return false;
  if (Date.now() - m.start > MISS_WINDOW_MS) { misses.delete(id); return false; }
  return m.n >= MISS_LIMIT;
}
function recordMiss(id) {
  if (Date.now() - globalMiss.start > MISS_WINDOW_MS) globalMiss = { n: 0, start: Date.now() };
  globalMiss.n++;
  const m = misses.get(id);
  if (!m || Date.now() - m.start > MISS_WINDOW_MS) misses.set(id, { n: 1, start: Date.now() });
  else m.n++;
}

const safeJson = o => JSON.stringify(o).replace(/</g, '\\u003c');

// A link tag from ?src=, for telling QR codes, emails and posts apart. Letters, digits, dash and underscore only.
const SRC_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
// Email security gateways rewrite links and tack "__;!!<code>$" onto the end (ET_HI becomes ET_HI__;!!abc$): keep only what comes before "__;".
const cleanSource = v => { let s = typeof v === 'string' ? v.trim().toLowerCase() : ''; const cut = s.indexOf('__;'); if (cut > 0) s = s.slice(0, cut); return SRC_RE.test(s) ? s : null; };
const BOT_RE = /bot|crawl|spider|slurp|preview|scan|monitor|facebookexternalhit|curl|wget|python|headless/i;

const TAG_KEYS = ['alumni', 'current_parent', 'parent_of_alumni', 'faculty', 'grandparent', 'friend', 'new_family', 'alumna'];
const GRADE_KEYS = ['K', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'];

// A made-up visitor for demos, from /preview?p=<base64url JSON>. Validated field by field; never touches real data.
function demoPersona(raw) {
  if (typeof raw !== 'string' || raw.length > 2000) return null;
  let p;
  try { p = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')); } catch { return null; }
  if (!p || typeof p !== 'object') return null;
  const year = Number(p.class_year), ly = Number(p.ly);
  return {
    first_name: typeof p.first_name === 'string' ? p.first_name.trim().slice(0, 40) : '',
    tags: (Array.isArray(p.tags) ? p.tags : []).filter(t => TAG_KEYS.includes(t)),
    grades: (Array.isArray(p.grades) ? p.grades.map(String) : []).filter(g => GRADE_KEYS.includes(g)),
    class_year: Number.isInteger(year) && year >= 1900 && year <= 2100 ? year : null,
    ly: isFinite(ly) && ly > 0 && ly <= 10000000 ? Math.round(ly) : null,
    leadership: p.leadership === true,
  };
}

// Leadership appeal codes ("1A.) Leadership - No Amounts", "1B.) Leadership - Amounts", with or without "NEW FAMILY - " in front)
const isLeadership = code => /^\s*(new family\s*-\s*)?1[ab]\b/i.test(String(code || ''));

module.exports = function mountGivingDaysDonors(app, { supabase, loadCampaign, audiences }) {
  const shield = require('./giving-days-shield')(supabase);
  const ended = require('./giving-days-ended')(supabase);
  const pageFile = path.join(__dirname, 'public', 'giving-days-v2.html');

  // The page file with the campaign (and, for a personal link, the visitor) written into it, so
  // the page needs no extra round trip. For a personal link this includes the name and email, so the gift form can
  // skip those fields (it shows the email masked), as the parents page does. Made-up demo donors have none.
  // Before launch (the shield, see giving-days-shield.js) the page is a teaser: no campaign data, no audience copy.
  async function renderPage(req, token, persona, opts) {
    let html = fs.readFileSync(pageFile, 'utf8');
    const shieldAt = await shield.activeFor(req, opts);
    if (shieldAt) persona = null;
    // After the campaign (giving-days-ended.js): the thank-you page. Not while the teaser is up, not on /preview (staff keep the full page).
    const endedCfg = shieldAt || (opts && opts.bypass) ? null : await ended.activeFor(req, { force: !!(opts && opts.ended) });
    const data = {};
    let totals = null;
    if (!shieldAt) {
      try {
        const campaign = await loadCampaign();
        if (endedCfg) {   // the ended page shows only the final totals, not the campaign data
          // Same one total as the live page: gift dollars plus every unlocked challenge prize and matched dollar so far.
          const unlocked = ((campaign.challenges) || []).reduce((t, c) => t + (c.mystery ? 0 : c.kind === 'match' ? Number(c.current_value) : Number(c.current_value) >= Number(c.target) ? Number(c.prize || 0) : 0), 0);
          // classes: alumni classes with at least one donor (the {classes} number on the thank-you section).
          totals = campaign.progress ? { ...campaign.progress, raised: Math.round(campaign.progress.raised + unlocked), classes: Object.keys((campaign.wall && campaign.wall.classes) || {}).length } : null;
        }
        else data.campaign = campaign;
      } catch (err) { console.error('giving-days page campaign:', err.message); }
    }
    let known = null;   // null: nobody was looked up; false: a code was tried and is not a donor
    let auds = [];
    // While the teaser is up the audience texts are loaded only for a personal-link visitor (to work out their own message), never shipped to the page.
    if (audiences && (!shieldAt || (token && !persona))) { try { auds = await audiences.loadPublished(); } catch (err) { console.error('giving-days page audiences:', err.message); } }
    if (auds.length && !shieldAt) data.audiences = auds;  // so a visitor without a personal link still sees the text for what they tick on the form
    const finish = me => {
      me.qualifies = ((data.campaign && data.campaign.challenges) || []).filter(c => qualifies(c, me)).map(c => c.id);
      me.audience = audiences ? audiences.audienceFor(auds, me, qualifies) : null;
      data.me = me;
    };
    if (persona) {
      finish({ ...persona, demo: true });
      data.demo = true;
    } else if (token && lookupAllowed()) {   // 2026-11-21: also while the teaser is up, so a personal link from an early-giving email still shows the visitor's own asks
      try {
        const { data: d, error } = await supabase.from('gd_donors')
          .select('first_name, last_name, email, class_year, grades, ly_gift, ask_a, ask_b, appeal_code, import_tags, tags_added, tags_removed').eq('token', token.toLowerCase()).maybeSingle();
        if (error) throw error;   // a database problem is NOT a wrong code: known stays null and no miss is recorded
        known = !!d;
        if (d) {
          finish({ first_name: d.first_name, last_name: d.last_name || '', email: d.email || '', tags: effectiveTags(d), grades: d.grades || [], class_year: d.class_year, ly: d.ly_gift != null ? Number(d.ly_gift) : null,
            ask_a: d.ask_a != null ? Number(d.ask_a) : null, ask_b: d.ask_b != null ? Number(d.ask_b) : null, leadership: isLeadership(d.appeal_code) });
          data.token = token.toLowerCase();  // the visitor's own code, sent back with their gift so it is linked to their record
        }
      } catch (err) { console.error('giving-days page donor:', err.message); }
    }
    // Link tag (?src=): sent back with any gift, and the visit counted. Not for demos, admins or obvious bots.
    const src = cleanSource(req.query && req.query.src);
    if (src) {
      data.src = src;
      if (!persona && !(shield.hasPass && shield.hasPass(req)) && !BOT_RE.test(req.headers['user-agent'] || '')) {
        Promise.resolve(supabase.from('gd_visits').insert({ source: src })).then(r => { if (r && r.error) console.error('giving-days visit:', r.error.message); }, err => console.error('giving-days visit:', err.message));
      }
    }
    html = html.replace('<!--GD_DATA-->', `<script>window.__GD = ${safeJson(data)};</script>`);
    if (shieldAt) html = shield.apply(html, shieldAt);
    else if (endedCfg) html = ended.apply(html, endedCfg, totals);
    return { html, known };
  }

  const send = (res, html) => { res.set('X-Robots-Tag', 'noindex, nofollow'); res.set('Cache-Control', 'no-store'); res.type('html').send(html); };

  // Step-based gift form (?steps=1): after step 1 the page sends the email typed there and gets back who that is, so a visitor on the
  // plain shared link is treated like one on a personal link. Deliberately returns less than a personal link does: no names, no
  // last-year gift, no code. Only tags, grades, class year, personal asks and the audience text. A miss and a database problem
  // both look like "not found" to the page, so the form never tells anyone whether an email is on file.
  const lookupGate = require('./giving-days-ratelimit').limiter(30, 10 * 60 * 1000, 'Too many requests. Please wait a few minutes and try again.');
  app.post('/api/gd/lookup', require('./giving-days-origin').sameOriginOnly, lookupGate, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const none = () => res.json({ found: false });
    const b = req.body || {};
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase().slice(0, 200) : '';
    const first = typeof b.first_name === 'string' ? b.first_name.trim().toLowerCase().slice(0, 100) : '';
    if (!/^\S+@\S+\.\S+$/.test(email) || !lookupAllowed()) return none();
    try {
      // 2026-11-18: the lookup also works while the pre-launch teaser is up, so early givers get their own amounts and message.
      const { data: rows, error } = await supabase.from('gd_donors')
        .select('first_name, class_year, grades, ly_gift, ask_a, ask_b, appeal_code, import_tags, tags_added, tags_removed')
        .ilike('email', email.replace(/[\\%_]/g, '\\$&')).limit(5);
      if (error) throw error;
      if (!rows || !rows.length) return none();
      // Spouses can share one email: prefer the row whose first name was typed; with several rows and no name match, say nothing.
      const d = rows.find(r => String(r.first_name || '').trim().toLowerCase() === first) || (rows.length === 1 ? rows[0] : null);
      if (!d) return none();
      let campaign = null, auds = [];
      try { campaign = await loadCampaign(); } catch (e) { /* the page still works without it */ }
      if (audiences) { try { auds = await audiences.loadPublished(); } catch (e) { /* same */ } }
      const me = { tags: effectiveTags(d), grades: d.grades || [], class_year: d.class_year, ly: d.ly_gift != null ? Number(d.ly_gift) : null, ask_a: d.ask_a != null ? Number(d.ask_a) : null, ask_b: d.ask_b != null ? Number(d.ask_b) : null, leadership: isLeadership(d.appeal_code) };   // ly: last year's gift becomes the first button (never labeled as last year's), the same as on a personal link
      me.audience = audiences ? audiences.audienceFor(auds, me, qualifies) : null;
      me.qualifies = ((campaign && campaign.challenges) || []).filter(c => qualifies(c, me)).map(c => c.id);
      res.json({ found: true, me });
    } catch (err) { console.error('giving-days lookup:', err.message); none(); }
  });

  // The Trinity Fund gift form on its own (public/give.html), made to sit in an iframe on trinityschoolnyc.org in place of the Blackbaud (NXT) form.
  // Same step flow, lookup and gift route as the Giving Days page, but no campaign: it works whatever the campaign dates, the teaser or the ended page.
  // ?t=<code> (a personal link) and ?src=<tag> pass through, so the school's embed can carry them; ?p= is the demo visitor, as on /preview.
  const givePageFile = path.join(__dirname, 'public', 'give.html');
  const giveHandler = (extraFile) => async (req, res) => {
    let html = fs.readFileSync(givePageFile, 'utf8');
    const data = {};
    let auds = [];
    if (audiences) { try { auds = await audiences.loadPublished(); } catch (err) { console.error('give page audiences:', err.message); } }
    if (auds.length) data.audiences = auds;   // the audience text a visitor sees for what they tick on the form
    try { const f = await require('./giving-days-formconfig').loadPublished(supabase); if (f) data.form = f; } catch (err) { /* the built-in form is the fallback */ }   // wording and options set in the admin Form editor
    if (require('./giving-days-recurring').enabled()) data.recurring = true;   // GD_RECURRING=on shows the Monthly choice (giving-days-recurring.js)
    const persona = demoPersona(req.query.p);
    const token = typeof req.query.t === 'string' && TOKEN_RE.test(req.query.t) ? req.query.t : null;
    const id = visitorId(req);
    const finish = me => { me.audience = audiences ? audiences.audienceFor(auds, me, qualifies) : null; data.me = me; };
    if (persona) { finish({ ...persona, demo: true }); data.demo = true; }
    else if (token && !blocked(id) && lookupAllowed()) {
      try {
        const { data: d, error } = await supabase.from('gd_donors')
          .select('first_name, last_name, email, class_year, grades, ly_gift, ask_a, ask_b, appeal_code, import_tags, tags_added, tags_removed').eq('token', token.toLowerCase()).maybeSingle();
        if (error) throw error;   // a database problem is NOT a wrong code
        if (d) {
          finish({ first_name: d.first_name, last_name: d.last_name || '', email: d.email || '', tags: effectiveTags(d), grades: d.grades || [], class_year: d.class_year, ly: d.ly_gift != null ? Number(d.ly_gift) : null,
            ask_a: d.ask_a != null ? Number(d.ask_a) : null, ask_b: d.ask_b != null ? Number(d.ask_b) : null, leadership: isLeadership(d.appeal_code) });
          data.token = token.toLowerCase();
        } else recordMiss(id);
      } catch (err) { console.error('give page donor:', err.message); }
    }
    const src = cleanSource(req.query && req.query.src);
    if (src) {
      data.src = src;
      if (!persona && !BOT_RE.test(req.headers['user-agent'] || '')) {
        Promise.resolve(supabase.from('gd_visits').insert({ source: src })).then(r => { if (r && r.error) console.error('give visit:', r.error.message); }, err => console.error('give visit:', err.message));
      }
    }
    html = html.replace('<!--GD_DATA-->', `<script>window.__GD = ${safeJson(data)};</script>`);
    if (extraFile) {   // a demo variant (see below): extra markup and script added to the end of the page, and kept out of search engines
      html = html.replace('</body>', () => fs.readFileSync(extraFile, 'utf8') + '</body>');
      res.set('X-Robots-Tag', 'noindex, nofollow');
    }
    send(res, html);
  };
  app.get('/give', giveHandler());
  // Demo of a "How would you like to give?" choice (card, check, stock, wire or DAF, pledge) on top of the gift form, to show colleagues.
  // Not linked from anywhere and no payment can start from it; nothing it collects is saved. Remove this line and prototypes/give-ways.html to retire it.
  app.get('/give-ways-demo', giveHandler(path.join(__dirname, 'prototypes', 'give-ways.html')));

  // Old shared address: send it to /preview, keeping a personal-link code if there is one.
  app.get('/preview-v2', (req, res) => {
    const q = new URLSearchParams();
    if (typeof req.query.t === 'string' && TOKEN_RE.test(req.query.t)) q.set('t', req.query.t);
    if (typeof req.query.p === 'string') q.set('p', req.query.p);
    res.redirect(302, '/preview' + (q.toString() ? '?' + q : ''));
  });

  // The public page; /preview?t=<code> previews a personalized visit.
  // PREVIEW_OPEN (2026-11-24): while true, /preview shows the full page to anyone with the link, before launch, and gives that
  // browser the 12-hour pass so the page can load its campaign data. Only /preview is open: /, /<code> and the API stay shielded.
  // To close it again, set this to false (or delete it) and redeploy.
  const PREVIEW_OPEN = true;
  app.get('/preview', async (req, res) => {
    const po = PREVIEW_OPEN ? { bypass: true } : undefined;
    if (po) shield.givePass(res);
    const t = typeof req.query.t === 'string' && TOKEN_RE.test(req.query.t) ? req.query.t : null;
    if (t) {   // /preview?t=<code> shows a real personal page, so it gets the same wrong-code limit as /<code>
      const id = visitorId(req);
      const { html, known } = await renderPage(req, blocked(id) ? null : t, demoPersona(req.query.p), po);
      if (known === false) recordMiss(id);
      return send(res, html);
    }
    send(res, (await renderPage(req, t, demoPersona(req.query.p), po)).html);
  });

  // The pre-launch teaser with no Give buttons and no test-mode banner (for screenshots, designers and the public front door).
  const cleanTeaser = html => html
    .replace('</head>', '<style>#hero-give,#test-flag,.sticky-give,.btn-give{display:none!important}</style></head>')
    .replace(' You can make your gift now.', '');

  // Demo of the pre-launch teaser, shown whether or not the shield is switched on. ?clean=1: no Give buttons or test banner.
  app.get('/prelaunch', async (req, res) => {
    const html = (await renderPage(req, null, null, { force: true })).html;
    send(res, req.query.clean === '1' ? cleanTeaser(html) : html);
  });

  // Preview of the "Giving Days has ended" page, shown whatever the date (the admin's Preview button). ?t=<code> previews a personal link.
  app.get('/ended', async (req, res) => {
    const t = typeof req.query.t === 'string' && TOKEN_RE.test(req.query.t) ? req.query.t : null;
    const id = visitorId(req);
    const { html, known } = await renderPage(req, t && !blocked(id) ? t : null, null, { ended: true });
    if (known === false) recordMiss(id);
    send(res, html);
  });

  // The front door, giving.trinityschoolnyc.org: the clean teaser until the launch time, then the Giving Days page.
  // Link tags work here: giving.trinityschoolnyc.org/?src=qr-flyer
  app.get('/', async (req, res) => {
    const shieldAt = await shield.activeFor(req, { untilLaunch: true });
    const html = (await renderPage(req, null, null, { untilLaunch: true })).html;
    send(res, shieldAt && req.query.clean === '1' ? cleanTeaser(html) : html);   // 2026-11-18: the teaser keeps its Give button (early gifts); ?clean=1 hides it
  });

  // Personal link: /<code>. Registered after every real page, so real pages win.
  app.get('/:code', async (req, res, next) => {
    if (!TOKEN_RE.test(req.params.code) || RESERVED.has(req.params.code.toLowerCase())) return next();
    const id = visitorId(req);
    // A paused address still gets the giving page (so a donor behind a shared network can give), just without a personal lookup.
    const { html, known } = await renderPage(req, blocked(id) ? null : req.params.code);
    if (known === false) recordMiss(id);
    send(res, html);
  });

  // 2026-11-23: a link that is not a real page or a valid personal code (for example a Mailchimp test send, where the merge tag
  // shows as "<< Test pURL >>") goes to the front page instead of "Cannot GET". The ?src= tag is kept so the visit still counts.
  // Only page-looking GET requests: /api, /admin, /auth, /fonts and anything with a file extension still get the normal 404.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (/^\/(api|admin|auth|fonts)(\/|$)/i.test(req.path) || /\.[a-z0-9]{1,6}$/i.test(req.path)) return next();
    const src = cleanSource(req.query && req.query.src);
    res.redirect(302, '/' + (src ? '?src=' + encodeURIComponent(src) : ''));
  });
};

module.exports.makeToken = makeToken;
module.exports.effectiveTags = effectiveTags;
module.exports.qualifies = qualifies;
module.exports.TOKEN_RE = TOKEN_RE;
module.exports.cleanSource = cleanSource;
module.exports.demoPersona = demoPersona;
