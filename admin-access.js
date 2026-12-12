// Who can do what in the admin (12/2026): roles, two-step sign-in, the activity log and the Team page.
//
// Roles
//   Owner: everyone on ADMIN_EMAILS (Render). Can do everything, including the Team page.
//          Owners are added only on Render, never from the admin page.
//   Staff: people the Owner adds on the Team page (table admin_team, sql/gd-36-admin-team.sql).
//          Can do ONLY the actions listed in STAFF below. Anything not listed is Owner-only,
//          so a new admin feature stays locked to Owners until it is added here on purpose.
//
// Two-step sign-in: Owners' admin requests need a session that passed the 6-digit app code (Supabase "aal2").
//   Staff sign in with a password only (Andrew's choice, 12/12). On Render, ADMIN_MFA=all asks Staff too;
//   ADMIN_MFA=off turns it off for everyone (emergency only, e.g. a lost phone).

const { clientId } = require('./giving-days-ratelimit');
const { alertStaff } = require('./giving-days-alert');

const A = '/api/admin';
const ID = '[^/]+';
const r = s => new RegExp('^' + A + s + '$');

// Staff: [methods, path]. Matches the table Andrew approved 12/11 (Staff column).
const STAFF = [
  [['GET'], r('/me')],
  // Gifts: view, edit, link, delete. The Gifts page also shows the RE export status (read only).
  [['GET'], r('/gd/gifts')], [['GET'], r('/gd/gifts/unlinked')], [['GET'], r('/gd/sources')],
  [['PUT'], r(`/gd/gifts/${ID}`)], [['PUT'], r(`/gd/gifts/${ID}/link`)], [['DELETE'], r(`/gd/gifts/${ID}`)],
  [['GET'], r('/gd/re-export/status')], [['GET'], r('/gd/re-export/settings')],
  [['GET'], r('/gd/offline/status')],   // the red "gift not on the list" alert at the top of Gifts (read-only; running it stays Owner-only)
  // Monthly gifts: view only
  [['GET'], r('/gd/recurring')],
  // Pledges: everything, including sending reminders and editing the email template
  [['GET', 'PUT', 'POST'], r('/gd/pledges(/.*)?')],
  // Constituents: view (personal-link codes are held back, see giving-days-audiences.js)
  [['GET'], r('/gd/donors')], [['GET'], r('/gd/donors/all')],
  // Giving Days: challenges, audiences, campaign settings, and the preview pass the page uses
  [['GET', 'POST', 'PUT', 'DELETE'], r('/gd/challenges(/.*)?')],
  [['GET', 'POST', 'PUT', 'DELETE'], r('/gd/audiences(/.*)?')],
  [['GET', 'PUT'], r('/gd/settings')],
  [['POST'], r('/gd/preview-pass')],
];

// Reads that take whole lists out of the platform: logged like changes.
const DOWNLOADS = [r('/gd/donors/all'), r('/gd/re-export'), r('/gd/mailchimp/names.csv'), r('/export-re-csv'), r('/households')];

// Plain-English names for the activity log (first match wins; anything else shows its address).
const LABELS = [
  ['POST', r('/gd/pledges/send'), 'Sent pledge reminders'],
  ['POST', r('/gd/pledges/log-one-off'), 'Logged a one-off pledge reminder'],
  ['POST', r('/gd/pledges/refresh'), 'Refreshed pledges from RE'],
  ['PUT', r('/gd/pledges/template'), 'Edited the pledge reminder email'],
  ['PUT', r('/gd/pledges'), 'Changed a pledge'],
  ['PUT', r(`/gd/gifts/${ID}/link`), 'Linked a gift to a donor'],
  ['PUT', r(`/gd/gifts/${ID}`), 'Edited a gift'],
  ['DELETE', r(`/gd/gifts/${ID}`), 'Deleted a gift'],
  ['DELETE', r('/gd/test-gifts'), 'Deleted all test gifts'],
  ['POST', r('/gd/re-export/mark'), 'Marked gifts as in RE'],
  ['PUT', r('/gd/re-export/settings'), 'Changed RE export settings'],
  ['GET', r('/gd/re-export'), 'Downloaded the RE gift export'],
  ['POST', r(`/gd/recurring/${ID}/create`), 'Created a monthly gift in RE'],
  ['POST', r(`/gd/recurring/${ID}/first-payment`), 'Added a monthly first payment in RE'],
  ['PUT', r(`/gd/recurring/${ID}`), 'Changed a monthly gift'],
  ['GET', r('/gd/donors/all'), 'Opened the full constituent list'],
  ['PUT', r(`/gd/donors/${ID}`), 'Edited a constituent'],
  ['PUT', r('/gd/form-config'), 'Published Trinity Fund form changes'],
  ['POST', r('/gd/challenges'), 'Added a challenge'], ['PUT', r('/gd/challenges/order'), 'Reordered challenges'],
  ['PUT', r(`/gd/challenges/${ID}`), 'Edited a challenge'], ['DELETE', r(`/gd/challenges/${ID}`), 'Deleted a challenge'],
  ['POST', r('/gd/audiences'), 'Added an audience'], ['PUT', r('/gd/audiences/order'), 'Reordered audiences'],
  ['PUT', r(`/gd/audiences/${ID}`), 'Edited an audience'], ['DELETE', r(`/gd/audiences/${ID}`), 'Deleted an audience'],
  ['PUT', r('/gd/settings'), 'Changed campaign settings'],
  ['POST', r('/gd/sync/start'), 'Ran the RE sync'],
  ['POST', r('/gd/offline/start'), 'Ran the offline gifts check'],
  ['POST', r('/gd/mailchimp/apply'), 'Applied Mailchimp tags'],
  ['POST', r('/gd/mailchimp/quick'), 'Ran a quick Mailchimp update'],
  ['GET', r('/gd/mailchimp/names.csv'), 'Downloaded the Mailchimp names list'],
  ['POST', r('/gd/query-test/start'), 'Ran a query test'],
  ['POST', r('/team'), 'Added a team member'],
  ['DELETE', r(`/team/${ID}`), 'Removed a team member'],
  ['POST', r(`/team/${ID}/link`), 'Sent a new password link'],
];
const SKIP_LOG = [r('/gd/preview-pass'), r('/gd/pledges/preview'), r('/gd/pledges/template/preview'), r('/gd/mailchimp/preview')];   // previews change nothing

const envOwners = () => (process.env.ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const mfaMode = () => String(process.env.ADMIN_MFA || '').trim().toLowerCase();
const mfaRequired = (role = 'owner') => mfaMode() === 'all' || (mfaMode() !== 'off' && role === 'owner');
// Which addresses can be added as Staff. Comma-separated; the first is the one shown on the page.
const domains = () => (process.env.ADMIN_EMAIL_DOMAIN || 'trinityschoolnyc.org').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const domain = () => domains()[0];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const labelFor = (method, path) => (LABELS.find(([m, re]) => m === method && re.test(path)) || [, , `${method} ${path.replace(A + '/', '')}`])[2];

module.exports = function makeAccess({ supabase, authClient }) {
  // ── Team list, cached 30 s; every change on the Team page clears it, so removals bite at once ──
  let cache = { at: 0, map: null };
  async function teamMap() {
    if (cache.map && Date.now() - cache.at < 30000) return cache.map;
    const { data, error } = await supabase.from('admin_team').select('email, role').is('removed_at', null);
    if (error) {
      if (error.code === '42P01') { cache = { at: Date.now(), map: new Map() }; return cache.map; }   // sql/gd-36 not run yet: Render owners only
      throw error;
    }
    cache = { at: Date.now(), map: new Map(data.map(t => [t.email, t.role])) };
    return cache.map;
  }
  const forget = () => { cache.map = null; };

  // 'owner', 'staff' or null (not allowed in). If the team list cannot be read, only Render owners get in.
  async function roleFor(email) {
    if (!email) return null;
    if (envOwners().includes(email)) return 'owner';
    try { return (await teamMap()).get(email) || null; }
    catch (e) { console.error('[admin auth] team list could not be read:', e.message); return null; }
  }

  function allowed(role, method, path) {
    if (role === 'owner') return true;
    if (role !== 'staff') return false;
    return STAFF.some(([ms, re]) => ms.includes(method) && re.test(path));
  }

  // The session token is already verified by Supabase (getUser) before this runs; this only reads its "aal" claim.
  function mfaOk(jwt, role) {
    if (!mfaRequired(role)) return true;
    try { return JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString('utf8')).aal === 'aal2'; }
    catch { return false; }
  }

  // ── Activity log ──
  function record(entry) {
    supabase.from('admin_activity').insert(entry).then(
      ({ error }) => { if (error && error.code !== '42P01') console.warn('[admin activity] not saved:', error.message); },
      e => console.warn('[admin activity] not saved:', e.message));
  }
  function detailFor(req) {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const bits = [];
    const id = (req.path.match(new RegExp('^' + A + '/(?:gd/)?[a-z-]+/([^/]+)')) || [])[1];
    if (id && !['order', 'template', 'status', 'settings', 'unlinked', 'all', 'start'].includes(id)) bits.push('#' + decodeURIComponent(id));
    for (const [k, v] of Object.entries(b)) if (Array.isArray(v)) bits.push(`${v.length} ${k.replace(/_/g, ' ')}`);
    if (req.path.startsWith(A + '/team') && b.email) bits.push(String(b.email).toLowerCase());
    return bits.join(', ').slice(0, 300) || null;
  }
  // Called by requireAdmin once a request is let in: logs every change and every full-list download when it finishes.
  function track(req, res, email, role) {
    if (SKIP_LOG.some(re => re.test(req.path))) return;
    if (req.method === 'GET' && !DOWNLOADS.some(re => re.test(req.path))) return;
    res.on('finish', () => record({ email, role, action: labelFor(req.method, req.path), detail: detailFor(req), status: res.statusCode, ip: clientId(req) }));
  }
  function refused(req, email, role) {
    record({ email, role, action: 'Refused: ' + labelFor(req.method, req.path), detail: detailFor(req), status: 403, ip: clientId(req) });
  }

  // ── Team page helpers ──
  async function authUsers() {
    const out = [];
    for (let page = 1; page <= 10; page++) {
      const { data, error } = await authClient.auth.admin.listUsers({ page, perPage: 1000 });
      if (error) throw error;
      out.push(...data.users);
      if (data.users.length < 1000) break;
    }
    return out;
  }
  const userByEmail = async email => (await authUsers()).find(u => String(u.email || '').toLowerCase() === email) || null;

  // A one-time link that signs the person in and lets them set a password. New people get an invite;
  // people who already have a login (re-added, or forgot their password) get a password-reset link.
  async function makeLink(email, redirectTo) {
    let { data, error } = await authClient.auth.admin.generateLink({ type: 'invite', email, options: { redirectTo } });
    if (error && /already|registered|exists/i.test(error.message || '')) {
      ({ data, error } = await authClient.auth.admin.generateLink({ type: 'recovery', email, options: { redirectTo } }));
    }
    if (error) throw error;
    return data.properties.action_link;
  }
  async function emailLink(to, link, by, isNew) {
    if (!process.env.RESEND_API_KEY) throw new Error('RESEND_API_KEY is not set, so the email could not be sent.');
    const { Resend } = require('resend');
    const subject = isNew ? 'You have been added to the Trinity giving admin' : 'Set your password for the Trinity giving admin';
    const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#222">
<p>${isNew ? `${esc(by)} has added you to the Trinity giving admin as <b>Staff</b>.` : `${esc(by)} sent you a link to set your password for the Trinity giving admin.`}</p>
<p><a href="${esc(link)}" style="display:inline-block;background:#172853;color:#fff;padding:12px 20px;text-decoration:none;font-weight:bold">Set your password</a></p>
<p>After that, sign in at the same page with your email and the password you chose.</p>
<p style="color:#666;font-size:13px">The link works once and expires after about an hour. If it has stopped working, ask ${esc(by)} to send a new one from the Team page. If you were not expecting this email, you can ignore it.</p>
</div>`;
    const { error } = await new Resend(process.env.RESEND_API_KEY).emails.send({ from: 'Trinity Fund <trinityfund@trinityschoolnyc.org>', to: [to], subject, html });
    if (error) throw new Error(error.message || 'The email could not be sent.');
  }
  const redirectFor = req => {
    const host = req.get('host') || '';
    return `${/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? 'http' : 'https'}://${host}/admin-giving-days.html`;
  };
  const tell = (subject, lines) => alertStaff(subject, [...lines, `When: ${new Date().toLocaleString('en-US', { timeZone: 'America/New_York' })} (New York)`,
    "If this wasn't you or someone you expected, open the Team page, remove them, and change your password."]);

  function mount(app, requireAdmin) {
    const fail = (res, err, status = 500) => {
      console.error('[admin team]', err.message || err);
      res.status(status).json({ error: status === 500 ? 'Something went wrong. Please try again.' : err.message });
    };

    // Who am I: the page uses it to show only the sections this role can use.
    app.get(A + '/me', requireAdmin, (req, res) => res.json({ email: req.user.email, role: req.adminRole, mfa: mfaRequired(req.adminRole) }));

    // Team list: Render owners first, then Staff (current, then removed).
    app.get(A + '/team', requireAdmin, async (req, res) => {
      try {
        const { data, error } = await supabase.from('admin_team').select('*').order('added_at', { ascending: false });
        if (error && error.code === '42P01') return res.status(503).json({ error: 'Run sql/gd-36-admin-team.sql in Supabase first.' });
        if (error) throw error;
        let users = [];
        try { users = await authUsers(); } catch (e) { console.warn('[admin team] could not read logins:', e.message); }
        // The user list doesn't include two-step factors, so ask for each listed person's factors.
        const twoStep = async u => {
          try {
            const { data: f, error: fe } = await authClient.auth.admin.mfa.listFactors({ userId: u.id });
            if (fe) throw fe;
            return (f.factors || []).some(x => x.status === 'verified');
          } catch (e) { console.warn('[admin team] could not read two-step status:', e.message); return null; }
        };
        const roleOf = email => envOwners().includes(email) ? 'owner' : ((data || []).find(t => t.email === email) || {}).role;
        const login = async email => {
          const u = users.find(x => String(x.email || '').toLowerCase() === email);
          if (!u) return { has_login: false };
          return { has_login: true, two_step_needed: mfaRequired(roleOf(email)), last_sign_in_at: u.last_sign_in_at || null, two_step: await twoStep(u),
            locked: !!(u.banned_until && new Date(u.banned_until) > new Date()) };
        };
        const owners = await Promise.all(envOwners().map(async email => ({ email, role: 'owner', source: 'render', ...(await login(email)) })));
        const team = await Promise.all((data || []).filter(t => !envOwners().includes(t.email))
          .map(async t => ({ email: t.email, role: t.role, source: 'team', added_by: t.added_by, added_at: t.added_at, removed_at: t.removed_at, removed_by: t.removed_by, ...(await login(t.email)) })));
        res.json({ members: [...owners, ...team], domain: domain(), mfa: mfaRequired() });
      } catch (err) { fail(res, err); }
    });

    // Add (or re-add) a Staff member and email them a link to set a password.
    app.post(A + '/team', requireAdmin, async (req, res) => {
      const email = String((req.body || {}).email || '').trim().toLowerCase();
      const by = req.user.email;
      if (!EMAIL_RE.test(email) || email.length > 200) return res.status(400).json({ error: 'That does not look like an email address.' });
      if (!domains().some(d => email.endsWith('@' + d))) return res.status(400).json({ error: `Only @${domain()} addresses can be added.` });
      if (envOwners().includes(email)) return res.status(400).json({ error: 'That person is already an Owner (set on Render).' });
      try {
        const { error } = await supabase.from('admin_team').upsert({ email, role: 'staff', added_by: by, added_at: new Date().toISOString(), removed_at: null, removed_by: null }, { onConflict: 'email' });
        if (error && error.code === '42P01') return res.status(503).json({ error: 'Run sql/gd-36-admin-team.sql in Supabase first.' });
        if (error) throw error;
        forget();
        const existing = await userByEmail(email);
        if (existing && existing.banned_until) await authClient.auth.admin.updateUserById(existing.id, { ban_duration: 'none' });   // removed before: unlock the login
        let emailed = true, note = '';
        try { await emailLink(email, await makeLink(email, redirectFor(req)), by, true); }
        catch (e) { emailed = false; note = e.message; console.error('[admin team] invite email failed:', e.message); }
        tell(`Admin team: ${email} was added as Staff`, [`Added by: ${by}`]);
        res.json({ ok: true, emailed, note });
      } catch (err) { fail(res, err); }
    });

    // Send a fresh set-password link (expired invite, or a forgotten password).
    app.post(A + `/team/:email/link`, requireAdmin, async (req, res) => {
      const email = String(req.params.email || '').toLowerCase();
      try {
        const { data } = await supabase.from('admin_team').select('email').eq('email', email).is('removed_at', null).maybeSingle();
        if (!data) return res.status(404).json({ error: 'That person is not on the team.' });
        await emailLink(email, await makeLink(email, redirectFor(req)), req.user.email, false);
        res.json({ ok: true });
      } catch (err) { fail(res, err); }
    });

    // Remove: off the list at once, and their login is locked.
    app.delete(A + `/team/:email`, requireAdmin, async (req, res) => {
      const email = String(req.params.email || '').toLowerCase();
      const by = req.user.email;
      if (envOwners().includes(email)) return res.status(400).json({ error: 'Owners are removed on Render (ADMIN_EMAILS), not here.' });
      try {
        const { data, error } = await supabase.from('admin_team').update({ removed_at: new Date().toISOString(), removed_by: by }).eq('email', email).is('removed_at', null).select('email');
        if (error) throw error;
        if (!data || !data.length) return res.status(404).json({ error: 'That person is not on the team.' });
        forget();
        let locked = true;
        try {
          const u = await userByEmail(email);
          if (u) { const { error: banErr } = await authClient.auth.admin.updateUserById(u.id, { ban_duration: '876000h' }); if (banErr) throw banErr; }
        } catch (e) { locked = false; console.error('[admin team] could not lock login for', email, e.message); }
        tell(`Admin team: ${email} was removed`, [`Removed by: ${by}`, locked ? 'Their login is locked.' : 'Their login could NOT be locked (they are still refused, because they are off the list).']);
        res.json({ ok: true, locked });
      } catch (err) { fail(res, err); }
    });

    // Activity log: newest first.
    app.get(A + '/activity', requireAdmin, async (req, res) => {
      const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 200));
      try {
        const { data, error } = await supabase.from('admin_activity').select('at, email, role, action, detail, status').order('at', { ascending: false }).limit(limit);
        if (error && error.code === '42P01') return res.json({ rows: [], needsSql: true });
        if (error) throw error;
        res.json({ rows: data });
      } catch (err) { fail(res, err); }
    });
  }

  return { roleFor, allowed, mfaOk, track, refused, mount, mfaRequired };
};

module.exports.STAFF = STAFF;
module.exports.labelFor = labelFor;
