// Pledge reminders (admin Pledges tab). Moved here from the Google Sheets tool "trinity-pledge-reminders" (Dec 2026).
//
// 1. Refresh: runs RE query 15639 (GD_PLEDGE_QUERY_ID) and saves one row per open pledge in gd_pledges. Every field
//    the emails need comes from the query itself, so a refresh costs ~3 SKY calls (start job, check job, download)
//    instead of the Sheet's ~6 lookups per donor. The query returns one row per installment per constituency code;
//    rows are folded back into one pledge here.
// 2. Staff set a status on each pledge (Awaiting Status, Send Test, Send in Bulk, Sent, Sent One Off, Hold, Paid) and
//    notes. A refresh never changes those, except: a pledge that leaves the query, or whose amount due this fiscal year
//    drops to $0 after it was tracked, is marked Paid (paid_auto) so the paper trail stays.
// 3. Send: one email per person covering all their "Send in Bulk" pledges (grouped like the Sheet), previewed and
//    editable in the admin first, sent through Resend to Email 1 with Email 2 copied, then an RE Action
//    (Email / Pledge Reminder) is logged on the constituent: 1 SKY call per person.
//    "Send Test" pledges go only to the staff member clicking (marked [TEST]); nothing is logged or changed.
// 4. Log one-off sends: "Sent One Off" pledges with no sent date get the RE Action only (the email went out by hand).
//
// Env: GD_PLEDGE_QUERY_ID (default 15639), PLEDGE_FROM (default "Trinity School Office of Advancement
// <trinityfund@trinityschoolnyc.org>"), RESEND_API_KEY.

const axios = require('axios');
const { parse } = require('csv-parse/sync');
const { Resend } = require('resend');
const { fetchAll } = require('./giving-days-progress');
const { decodeCsv } = require('./giving-days-text');

const STATUSES = ['Awaiting Status', 'Send Test', 'Send in Bulk', 'Sent', 'Sent One Off', 'Hold', 'Paid'];
const FROM = () => process.env.PLEDGE_FROM || 'Trinity School Office of Advancement <trinityfund@trinityschoolnyc.org>';

// Trinity's constituency code hierarchy (RE code table order, Andrew 12/9/2026). A person's primary code is the highest
// one they have. A gift query can't limit itself to the primary code, so we work it out here. Unknown codes rank last.
const CODE_ORDER = ['Trustee', 'Current Parent', 'Alumni', 'Current Grandparent', 'Current Faculty & Staff', 'Former Trustee',
  'Parent of Alumni', 'Grandparent of Alumni', 'Withdrawn Alumni', 'Faculty and Staff Emeriti', 'St Agatha Alumnae',
  'AfterSchool/Athletics/Coaches/Other staff', 'Current Student', 'Current Parent on Leave', 'Current Student on Leave',
  'Withdrawn Parent', 'Withdrawn Grandparent', 'Withdrawn Student', 'Former Faculty & Staff', 'Incoming Trustee',
  'Incoming Parent', 'Incoming Grandparent', 'Incoming Faculty & Staff', 'Incoming Student', 'Friend', 'Widow of Alumni',
  'Organization Contact', '300th Anniversary Special', 'Matching Gift Company or Corporation', 'Company or Corporation',
  'Foundation', 'Estate', 'Trust', 'Not-for-Profit Organization', 'Interschool', 'Peer/Other School', 'Guild School', 'Vendor'];
const ALUMNI_CODES = ['Alumni', 'Withdrawn Alumni', 'St Agatha Alumnae'];
function primaryCode(codes) {
  const rank = c => { const i = CODE_ORDER.findIndex(x => x.toLowerCase() === String(c).toLowerCase()); return i < 0 ? 999 : i; };
  return [...codes].sort((a, b) => rank(a) - rank(b))[0] || '';
}

// ── Small helpers ────────────────────────────────────────────────────────────
const norm = h => String(h || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const money = v => { const n = parseFloat(String(v == null ? '' : v).replace(/[$,\s]/g, '')); return isFinite(n) ? Math.round(n * 100) / 100 : null; };
const txt = v => String(v == null ? '' : v).trim();
// "12/7/2026 12:00:00 AM" or "2026-12-07" -> "2026-12-07"
function isoDate(v) {
  const s = txt(v); let x;
  if ((x = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) return `${x[1]}-${x[2].padStart(2, '0')}-${x[3].padStart(2, '0')}`;
  if ((x = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/))) return `${x[3]}-${x[1].padStart(2, '0')}-${x[2].padStart(2, '0')}`;
  return null;
}
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtMoney = n => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// The fiscal year containing a date (New York time): July 1 – June 30.
function fiscalYear(d = new Date()) {
  const [y, m] = new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).split('-').map(Number);
  const start = m >= 7 ? y : y - 1;
  return { start: `${start}-07-01`, end: `${start + 1}-06-30`, label: `${start}-${start + 1}`, endYear: start + 1 };
}

// Column names as query 15639 gives them (matched loosely, so small renames in RE don't break the refresh).
const COLS = {
  re_id: ['constituentsystemrecordid'], constituent_id: ['constituentid'], gift_id: ['giftid'], gift_system_id: ['systemrecordid', 'qrecid'],
  name: ['name'], spouse: ['spousename'], gift_date: ['giftdate'], inst_date: ['installmentdatedue'], type: ['gifttype'],
  amount: ['giftamount'], balance: ['giftpledgebalance'], reference: ['giftreference'], campaign: ['campaigndescription'],
  fund: ['funddescription'], appeal: ['appealdescription'], frequency: ['giftinstallmentfrequency'], inst_amount: ['installmentamountdue'],
  inst_balance: ['installmentbalance'], code: ['constituencycode'], addressee: ['primaryaddressee'], salutation: ['primarysalutation'],
  informal: ['informalsalutationsalutationtext', 'informalsalutation'], alum_addressee: ['alumniaddresseesalutationtext', 'alumniaddressee'],
  alum_salutation: ['alumnisalutationsalutationtext', 'alumnisalutation'], email1: ['email1number', 'email1'], email2: ['email2number', 'email2'],
  address: ['preferredaddress'], fundraiser: ['fundraisername'],
  eft: ['eft', 'gifteft', 'eftpledge'],   // "EFT?" = Yes: the pledge is charged automatically, so it never gets a reminder
};
const REQUIRED = ['re_id', 'gift_id', 'inst_date', 'inst_balance'];
const REQUIRED_LABEL = { re_id: 'Constituent System Record ID', gift_id: 'Gift ID', inst_date: 'Installment Date Due', inst_balance: 'Installment Balance' };
function mapColumns(headers) {
  const by = new Map(headers.map(h => [norm(h), h])), out = {};
  for (const [k, names] of Object.entries(COLS)) for (const n of names) if (by.has(n)) { out[k] = by.get(n); break; }
  return out;
}

// Query rows -> one pledge per gift. Pure, so it can be tested without RE.
function foldRows(rows, fy) {
  const cols = mapColumns(rows.length ? Object.keys(rows[0]) : []);
  const missing = REQUIRED.filter(k => !cols[k]);
  if (missing.length) throw new Error('Query 15639 is missing column(s): ' + missing.map(k => REQUIRED_LABEL[k]).join(', ') + '. Found: ' + (rows.length ? Object.keys(rows[0]).join(', ') : 'no rows'));
  const get = (r, k) => (cols[k] ? txt(r[cols[k]]) : '');
  const gifts = new Map();
  for (const r of rows) {
    const id = get(r, 'gift_id'); if (!id) continue;
    let g = gifts.get(id);
    if (!g) {
      g = { gift_id: id, gift_system_id: get(r, 'gift_system_id') || null, constituent_system_id: get(r, 're_id'), constituent_id: get(r, 'constituent_id') || null,
        name: get(r, 'name'), spouse: get(r, 'spouse') || null, gift_date: isoDate(get(r, 'gift_date')), amount: money(get(r, 'amount')), balance: money(get(r, 'balance')),
        reference: get(r, 'reference') || null, campaign: get(r, 'campaign') || null, fund: get(r, 'fund') || null, appeal: get(r, 'appeal') || null,
        frequency: get(r, 'frequency') || null, email1: get(r, 'email1') || null, email2: get(r, 'email2') || null, address: get(r, 'address') || null,
        fundraiser: get(r, 'fundraiser') || null, _raw: { addressee: get(r, 'addressee'), salutation: get(r, 'salutation'), informal: get(r, 'informal'),
          alum_addressee: get(r, 'alum_addressee'), alum_salutation: get(r, 'alum_salutation') }, _codes: new Set(), _inst: new Map() };
      gifts.set(id, g);
    }
    const code = get(r, 'code'); if (code) g._codes.add(code);
    if (/^(y|yes|true|1)$/i.test(get(r, 'eft'))) g._eft = true;
    const d = isoDate(get(r, 'inst_date'));
    if (d) { const inst = { date: d, amount: money(get(r, 'inst_amount')), balance: money(get(r, 'inst_balance')) }; g._inst.set(`${inst.date}|${inst.amount}|${inst.balance}`, inst); }
    // A blank on one row (e.g. no fundraiser) can be filled from another row of the same gift.
    for (const k of ['email1', 'email2', 'address', 'fundraiser', 'spouse', 'appeal', 'reference']) if (!g[k] && get(r, k)) g[k] = get(r, k);
  }
  const out = [];
  for (const g of gifts.values()) {
    const codes = [...g._codes], primary = primaryCode(codes), alum = ALUMNI_CODES.includes(primary);
    const installments = [...g._inst.values()].sort((a, b) => a.date.localeCompare(b.date));
    const fyInst = installments.filter(i => (i.balance || 0) > 0 && i.date >= fy.start && i.date <= fy.end);
    const next = installments.find(i => (i.balance || 0) > 0) || null;
    const raw = g._raw;
    out.push({
      gift_id: g.gift_id, gift_system_id: g.gift_system_id, constituent_system_id: g.constituent_system_id, constituent_id: g.constituent_id,
      name: g.name, spouse: g.spouse, primary_code: primary || null, codes,
      // Alumni: Alumni Addressee + Alumni Salutation. Everyone else: Primary Addressee + Informal Salutation (else Primary Salutation).
      addressee: (alum && raw.alum_addressee) || raw.addressee || g.name,
      salutation: (alum && raw.alum_salutation) || raw.informal || raw.salutation || 'Friend',
      email1: g.email1, email2: g.email2 && g.email2.toLowerCase() !== String(g.email1 || '').toLowerCase() ? g.email2 : null,
      address: g.address, fundraiser: g.fundraiser, gift_date: g.gift_date, amount: g.amount, balance: g.balance,
      due_fy: Math.round(fyInst.reduce((s, i) => s + i.balance, 0) * 100) / 100,
      next_due_date: next ? next.date : null, next_due_amount: next ? next.balance : null,
      frequency: g.frequency, campaign: g.campaign, fund: g.fund, appeal: g.appeal, reference: g.reference, installments,
      auto_pay: !!g._eft,
    });
  }
  // Without the EFT? column every automatic pledge would look like one that needs a reminder: say so loudly.
  out.warnings = cols.eft ? [] : ['Query 15639 has no "EFT?" column, so automatic (EFT) pledges cannot be told apart. Add it back in RE.'];
  return out;
}

// ── Email template ───────────────────────────────────────────────────────────
// Staff edit the wording, subject, links and special funds in the admin (Pledges → More → Edit email template).
// The saved template is gd_settings.pledge_template (sql/gd-35-pledge-template.sql); anything blank, and a database
// without the column, falls back to DEFAULT_TEMPLATE, which is the wording carried over from the Sheet's template.gs.
//
// Text is plain text with three marks: a blank line starts a new paragraph, *bold*, and [link text](https://…).
// {tokens} fill in per email: {salutation}, {fy} (e.g. 2026-27), {senior_year} (e.g. 2027), and the links
// {give_link}, {venmo_link}, {stock_link}. Everything is HTML-escaped before the marks are applied.
//
// Special funds: a pledge whose fund matches one (first 40 characters, since RE query output cuts descriptions there)
// is shown under that fund's label, linked to its page. Funds with the same label are added together into one line.
// "only_with_label" funds join their label only when the person also has another fund with that label (an Annual
// Fund pledge is folded into the senior gift only for senior parents); otherwise they're listed on their own.
const DEFAULT_TEMPLATE = {
  subject: 'A Reminder About Your Pledge to Trinity School',
  opening: "Dear {salutation},\n\nThank you again for your {fy} pledge to Trinity School. Your support is deeply appreciated.\n\nTrinity's fiscal year closes on June 30th, and a summary of your commitment can be found below.",
  due_label: 'Total due by June 30th:',
  after: "Please [click here]({give_link}) to make your gift online or you can Venmo us [@TrinityFund]({venmo_link}). To make a gift of stock, please [click here]({stock_link}). If you'd like instructions for wiring your gift, please let us know by return email. If you are mailing a check, it can be made out to Trinity School and mailed to us at:",
  address: 'Trinity School Advancement Office\n139 West 91st Street\nNew York, NY 10024',
  closing: 'Thank you, again, for your generosity and support.\n\nGratefully,\n\n*The Trinity Advancement Office*',
  give_url: 'https://www.trinityschoolnyc.org/support-trinity/the-trinity-fund?utm_source=link&utm_medium=email&utm_campaign=pledge-reminder',
  venmo_url: 'https://account.venmo.com/u/trinityfund',
  stock_url: 'https://www.trinityschoolnyc.org/support-trinity/making-a-stock-gift',
  funds: [
    { fund: 'Trinity Class of {senior_year} Financial Aid Endowment', label: 'The Families of the Class of {senior_year} Gift', url: 'https://www.trinityschoolnyc.org/support-trinity/senior-class-gift' },
    { fund: '{fy} Annual Fund', label: 'The Families of the Class of {senior_year} Gift', url: 'https://www.trinityschoolnyc.org/support-trinity/senior-class-gift', only_with_label: true },
    { fund: 'RGI - Annual Fund {fy}', label: 'Reunion Giving Initiative', url: 'https://www.trinityschoolnyc.org/support-trinity/reunion-giving-initiative' },
    { fund: 'RGI - Reunion Initiative for Financial Aid Endowment', label: 'Reunion Giving Initiative', url: 'https://www.trinityschoolnyc.org/support-trinity/reunion-giving-initiative' },
    { fund: 'Myles B. Amend Endowment for Financial Aid', label: 'Myles B. Amend Endowment for Financial Aid', url: 'https://www.trinityschoolnyc.org/the-myles-b-amend-endowment-for-financial-aid' },
  ],
};
// RE query output cuts descriptions at 40 characters, so funds are compared on their first 40 characters.
const same40 = (a, b) => txt(a).slice(0, 40).trim().toLowerCase() === txt(b).slice(0, 40).trim().toLowerCase();
const TPL_TEXT = { subject: 200, opening: 3000, due_label: 120, after: 3000, address: 500, closing: 1500 };
const TPL_URLS = ['give_url', 'venmo_url', 'stock_url'];
const MAX_FUNDS = 30;
const keepLines = (v, max) => typeof v === 'string' ? v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
const okUrl = v => { const u = keepLines(v, 600).replace(/\s/g, ''); return /^https:\/\/[^\s"'<>]+$/i.test(u) ? u : ''; };

// Anything an admin page sends, made safe and complete: blanks and bad links fall back to the default.
function sanitizeTemplate(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const out = {};
  for (const [k, max] of Object.entries(TPL_TEXT)) out[k] = keepLines(src[k], max) || DEFAULT_TEMPLATE[k];
  out.subject = out.subject.replace(/\s+/g, ' ');
  for (const k of TPL_URLS) out[k] = okUrl(src[k]) || DEFAULT_TEMPLATE[k];
  out.funds = Array.isArray(src.funds)
    ? src.funds.slice(0, MAX_FUNDS).map(f => ({ fund: keepLines(f && f.fund, 120).replace(/\s+/g, ' '), label: keepLines(f && f.label, 150).replace(/\s+/g, ' '), url: okUrl(f && f.url), ...(f && f.only_with_label ? { only_with_label: true } : {}) }))
      .filter(f => f.fund && f.label)
    : DEFAULT_TEMPLATE.funds.map(f => ({ ...f }));
  return out;
}
const sameTemplate = (a, b) => JSON.stringify(sanitizeTemplate(a)) === JSON.stringify(sanitizeTemplate(b));

const fill = (t, vars) => String(t).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
// Plain text with the three marks -> safe HTML. Tokens are filled first so [click here]({give_link}) becomes a link.
function renderText(t, vars, { paragraphs = true, pStyle = '' } = {}) {
  const escT = v => String(v == null ? '' : v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));   // apostrophes stay as they are
  let h = fill(escT(t), Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, escT(v)])));
  h = h.replace(/\[([^\]\n]+)\]\((https:\/\/[^)\s]+|mailto:[^)\s]+)\)/g, (m, label, url) => `<a href="${url}">${label}</a>`);
  h = h.replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>');
  if (!paragraphs) return h.replace(/\n/g, '<br>');
  return h.split(/\n\s*\n/).map(x => x.trim()).filter(Boolean).map(x => `<p${pStyle ? ` style="${pStyle}"` : ''}>${x.replace(/\n/g, '<br>')}</p>`).join('\n  ');
}

function buildEmailHtml(salutation, pledges, fy, tpl = DEFAULT_TEMPLATE) {
  const t = sanitizeTemplate(tpl);
  const base = { fy: fy.label, senior_year: String(fy.endYear) };
  const funds = t.funds.map(f => ({ ...f, fund: fill(f.fund, base), label: fill(f.label, base) }));
  const groups = {}, conditional = [], regular = [];
  for (const p of pledges) {
    const fund = p.fund || p.campaign || 'Trinity School';
    const f = funds.find(x => same40(x.fund, fund));
    if (!f) regular.push(p);
    else if (f.only_with_label) conditional.push({ p, f });
    else (groups[f.label] = groups[f.label] || { label: f.label, url: f.url, due: 0 }).due += Number(p.due_fy || 0);
  }
  for (const { p, f } of conditional) { if (groups[f.label]) groups[f.label].due += Number(p.due_fy || 0); else regular.push(p); }
  const gv = Object.values(groups);
  const vars = { ...base, salutation: salutation || 'Friend', give_link: gv.length === 1 && !regular.length && gv[0].url ? gv[0].url : t.give_url, venmo_link: t.venmo_url, stock_link: t.stock_url };
  const due = esc(fill(t.due_label, vars));
  const block = (title, amount) => `
      <div style="padding:12px 0;border-bottom:1px solid #e8e8e8;">
        <div style="font-weight:bold;font-size:14px;">${title}</div>
        <div style="margin-top:4px;">${due} <strong>${fmtMoney(amount)}</strong></div>
      </div>`;
  const blocks = gv.map(g => block(g.url ? `<a href="${esc(g.url)}" style="color:#333;">${esc(g.label)}</a>` : esc(g.label), g.due))
    .concat(regular.map(p => block(esc(p.fund || p.campaign || 'Trinity School'), p.due_fy)));
  return `<!DOCTYPE html>
<html>
<body style="font-family:Arial,sans-serif;font-size:14px;color:#333;max-width:600px;margin:0 auto;padding:24px;">

  ${renderText(t.opening, vars)}

  <div style="margin:20px 0;border-top:1px solid #e8e8e8;">
    ${blocks.join('')}
  </div>

  ${renderText(t.after, vars)}

  <p style="margin-left:20px;">
    ${renderText(t.address, vars, { paragraphs: false })}
  </p>

  ${renderText(t.closing, vars)}

</body>
</html>`;
}

// One email per person for the given pledges (all of one status). Pure.
function buildEmails(pledges, fy, tpl = DEFAULT_TEMPLATE) {
  const t = sanitizeTemplate(tpl), subject = fill(t.subject, { fy: fy.label, senior_year: String(fy.endYear) });
  const byPerson = new Map();
  for (const p of pledges) { if (!byPerson.has(p.constituent_system_id)) byPerson.set(p.constituent_system_id, []); byPerson.get(p.constituent_system_id).push(p); }
  const emails = [], skipped = [];
  for (const [cid, ps] of byPerson) {
    const first = ps[0];
    if (!first.email1) { skipped.push({ constituent_system_id: cid, name: first.name, gift_ids: ps.map(p => p.gift_id), reason: 'No Email 1 in RE' }); continue; }
    emails.push({ constituent_system_id: cid, constituent_id: first.constituent_id, name: first.name, salutation: first.salutation,
      to: first.email1, cc: first.email2 || null, subject, gift_ids: ps.map(p => p.gift_id),
      summary: ps.map(p => ({ fund: p.fund || p.campaign || 'Trinity School', due_fy: p.due_fy })),
      total_due: Math.round(ps.reduce((s, p) => s + Number(p.due_fy || 0), 0) * 100) / 100,
      html: buildEmailHtml(first.salutation, ps, fy, t) });
  }
  emails.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return { emails, skipped };
}

// When the automatic refresh should run, for a New York date/time: 'night' (2 a.m. daily), 'day' (8 a.m.–6 p.m.
// Monday–Friday, hourly mode only) or null.
const scheduleMode = () => { const v = String(process.env.GD_PLEDGE_SCHEDULE || 'hourly').trim().toLowerCase(); return ['off', 'nightly', 'hourly'].includes(v) ? v : 'hourly'; };
function scheduleSlot(et, mode) {
  if (mode === 'off') return null;
  const h = et.getHours(), dow = et.getDay();
  if (h === 2) return 'night';
  if (mode === 'hourly' && dow >= 1 && dow <= 5 && h >= 8 && h <= 18) return 'day';
  return null;
}

module.exports = function mountPledges(app, { supabase, requireAdmin, skyRequest }) {
  const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
  const queryId = () => parseInt(process.env.GD_PLEDGE_QUERY_ID || '15639', 10);
  const noAutoPayColumn = err => err && /auto_pay/.test(err.message || '') && (err.code === '42703' || err.code === 'PGRST204' || /column/i.test(err.message || ''));
  const missingTable = err => err && (err.code === '42P01' || err.code === 'PGRST205' || /gd_pledge/.test(err.message || ''));
  const who = req => (req.user && req.user.email) || 'admin';
  const label = (source, fn) => require('./sky-usage').withSource(source, fn);
  let refresh = { state: 'idle' }, sending = { state: 'idle' };

  async function runQuery(id) {
    const ex = await skyRequest({ method: 'post', url: 'https://api.sky.blackbaud.com/query/queries/executebyid', params: { product: 'RE', module: 'None' }, data: { id } });
    const jobId = ex.data && ex.data.id;
    if (!jobId) throw new Error('Blackbaud did not return a job for query ' + id);
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 4000));
      const j = await skyRequest({ method: 'get', url: 'https://api.sky.blackbaud.com/query/jobs/' + jobId, params: { product: 'RE', module: 'None', include_read_url: 1 } });
      const st = j.data && j.data.status;
      if (st === 'Completed') {
        const csv = decodeCsv((await axios.get(j.data.sas_uri, { responseType: 'arraybuffer', timeout: 120000 })).data);
        return parse(csv, { columns: true, skip_empty_lines: true, trim: true, bom: true, relax_column_count: true });
      }
      if (['Failed', 'Cancelled'].includes(st)) throw new Error('The RE query job ' + st.toLowerCase() + '.');
    }
    throw new Error('The RE query took longer than 4 minutes.');
  }

  async function doRefresh(by) {
    const t0 = Date.now(), fy = fiscalYear();
    refresh = { state: 'running', started: new Date().toISOString(), by };
    try {
      const rows = await runQuery(queryId());
      // Safety: an empty result would mark every tracked pledge Paid. Refuse instead.
      if (!rows.length) throw new Error('Query ' + queryId() + ' returned no rows. Nothing was changed (check the query in RE).');
      const pledges = foldRows(rows, fy);
      const existing = await fetchAll(() => supabase.from('gd_pledges').select('gift_id, status, paid_auto, in_query, due_fy').order('gift_id'));
      const have = new Map(existing.map(p => [p.gift_id, p]));
      const now = new Date().toISOString();
      const seen = new Set(pledges.map(p => p.gift_id));
      const tracked = existing.filter(p => p.in_query);
      const vanished = tracked.filter(p => !seen.has(p.gift_id));
      // Safety: if most tracked pledges vanished at once, the query has probably changed; don't mark them all Paid.
      if (tracked.length >= 20 && vanished.length > tracked.length / 2) throw new Error(`${vanished.length} of ${tracked.length} pledges are no longer in query ${queryId()}. That looks like a query change, not payments, so nothing was changed.`);
      let added = 0, paidNow = 0, reopened = 0;
      const upserts = pledges.map(p => {
        const cur = have.get(p.gift_id), row = { ...p, in_query: true, refreshed_at: now };
        if (!cur) added++;
        // Had something due and now has nothing due this fiscal year: paid (the Sheet did the same).
        else if (p.due_fy <= 0 && Number(cur.due_fy) > 0 && !['Paid', 'Hold'].includes(cur.status)) { row.status = 'Paid'; row.paid_auto = true; paidNow++; }
        else if (p.due_fy > 0 && cur.status === 'Paid' && cur.paid_auto) { row.status = 'Awaiting Status'; row.paid_auto = false; reopened++; }
        return row;
      });
      const warnings = [...(pledges.warnings || [])];
      let rowsOut = upserts;
      for (let i = 0; i < rowsOut.length; i += 200) {
        let { error } = await supabase.from('gd_pledges').upsert(rowsOut.slice(i, i + 200), { onConflict: 'gift_id' });
        // Before sql/gd-34 is run the table has no auto_pay column: save everything else, and sending stays blocked.
        if (error && noAutoPayColumn(error)) {
          rowsOut = rowsOut.map(({ auto_pay, ...rest }) => rest);
          warnings.push('Run sql/gd-34-pledge-auto-pay.sql in Supabase: until then automatic (EFT) pledges are not marked, and sending is blocked.');
          ({ error } = await supabase.from('gd_pledges').upsert(rowsOut.slice(i, i + 200), { onConflict: 'gift_id' }));
        }
        if (error) throw error;
      }
      for (const v of vanished) {
        const upd = { in_query: false, refreshed_at: now };
        if (!['Paid', 'Hold'].includes(v.status)) { upd.status = 'Paid'; upd.paid_auto = true; }
        const { error } = await supabase.from('gd_pledges').update(upd).eq('gift_id', v.gift_id);
        if (error) throw error;
      }
      refresh = { state: 'done', finished: now, by, seconds: Math.round((Date.now() - t0) / 1000), rows: rows.length, pledges: pledges.length, auto_pay: pledges.filter(p => p.auto_pay).length, added, paid: paidNow + vanished.length, reopened, fy: fy.label, warnings };
      console.log('[pledges] refresh', JSON.stringify(refresh));
    } catch (err) {
      refresh = { state: 'error', finished: new Date().toISOString(), by, error: missingTable(err) ? 'Run sql/gd-33-pledge-reminders.sql in Supabase first.' : (err.message || String(err)) };
      console.error('[pledges] refresh failed:', refresh.error);
    }
  }

  // RE Action on the constituent, same fields the Sheet used. 1 SKY call.
  async function logAction(constituentSystemId, giftIds, subject) {
    const at = new Date().toISOString();
    await skyRequest({ method: 'post', url: 'https://api.sky.blackbaud.com/constituent/v1/actions', data: {
      constituent_id: String(constituentSystemId), category: 'Email', type: 'Pledge Reminder', date: at, completed: true, completed_date: at,
      direction: 'Outbound', summary: subject, description: `Pledge reminder email sent for ${giftIds.length} pledge(s). Gift ID(s): ${giftIds.join(', ')}` } });
  }

  // Pledges with this status that can be reminded. Automatic (EFT) pledges are always left out; if the auto_pay
  // column doesn't exist yet (sql/gd-34 not run) nothing is returned for real sends, so no auto-pay donor gets an email.
  async function loadByStatus(status, { test = false } = {}) {
    const { data, error } = await supabase.from('gd_pledges').select('*').eq('status', status).eq('in_query', true);
    if (error) throw error;
    const rows = data || [];
    if (rows.length && !('auto_pay' in rows[0]) && !test) throw new Error('Run sql/gd-34-pledge-auto-pay.sql in Supabase first (then refresh), so automatic (EFT) pledges are left out of reminders.');
    return rows.filter(p => !p.auto_pay);
  }

  // The saved email template, or the default when none is saved or sql/gd-35 hasn't been run.
  const noTemplateColumn = err => err && /pledge_template/.test(err.message || '');
  async function loadTemplate() {
    const { data, error } = await supabase.from('gd_settings').select('pledge_template').eq('id', 1).single();
    if (error) { if (noTemplateColumn(error)) return { template: sanitizeTemplate(DEFAULT_TEMPLATE), custom: false, needs_sql: true }; throw error; }
    const saved = data && data.pledge_template;
    return { template: sanitizeTemplate(saved || DEFAULT_TEMPLATE), custom: !!saved, saved_at: saved && saved._saved_at, saved_by: saved && saved._saved_by };
  }

  // ── Routes ──────────────────────────────────────────────────────────────────
  app.get('/api/admin/gd/pledges/template', requireAdmin, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json({ ...(await loadTemplate()), defaults: sanitizeTemplate(DEFAULT_TEMPLATE), fy: fiscalYear() }); } catch (err) { res.status(500).json({ error: err.message }); }
  });
  // Save. A template that matches the default is stored as "none", so later changes to the default reach it.
  app.put('/api/admin/gd/pledges/template', requireAdmin, async (req, res) => {
    const next = sanitizeTemplate(req.body && req.body.template);
    const isDefault = sameTemplate(next, DEFAULT_TEMPLATE);
    const { error } = await supabase.from('gd_settings').update({ pledge_template: isDefault ? null : { ...next, _saved_at: new Date().toISOString(), _saved_by: who(req) } }).eq('id', 1);
    if (error) return res.status(noTemplateColumn(error) ? 409 : 500).json({ error: noTemplateColumn(error) ? 'Run sql/gd-35-pledge-template.sql in Supabase first.' : error.message });
    console.log('[GD] Pledge reminder template', isDefault ? 'reset to the original' : 'saved', 'by', who(req));
    res.json({ ok: true, template: next, custom: !isDefault });
  });
  // Preview an unsaved template for one person's open pledges (or a made-up donor). Nothing is saved or sent.
  app.post('/api/admin/gd/pledges/template/preview', requireAdmin, async (req, res) => {
    try {
      const fy = fiscalYear(), cid = req.body && req.body.constituent_system_id;
      let ps = [];
      if (cid) {
        const { data } = await supabase.from('gd_pledges').select('*').eq('constituent_system_id', String(cid)).eq('in_query', true);
        ps = (data || []).filter(p => Number(p.due_fy) > 0);
      }
      if (!ps.length) ps = [
        { constituent_system_id: 'sample', name: 'Sample Donor', salutation: 'Sample', email1: 'sample@example.org', fund: `${fy.label} Annual Fund`, due_fy: 2500, gift_id: 's1' },
        { constituent_system_id: 'sample', name: 'Sample Donor', salutation: 'Sample', email1: 'sample@example.org', fund: 'Myles B. Amend Endowment for Financial Aid', due_fy: 1000, gift_id: 's2' },
      ];
      const e = buildEmails(ps.map(p => ({ ...p, email1: p.email1 || 'none@example.org' })), fy, req.body && req.body.template).emails[0];
      res.json({ subject: e.subject, html: e.html, name: e.name });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/admin/gd/pledges', requireAdmin, async (req, res) => {
    try {
      const items = await fetchAll(() => supabase.from('gd_pledges').select('*').order('name').order('gift_id'));
      res.json({ items, statuses: STATUSES, fy: fiscalYear(), query_id: queryId(), refresh, sending, email_on: !!resend, from: FROM(), schedule: scheduleMode(), last_auto: lastAuto });
    } catch (err) {
      if (missingTable(err)) return res.json({ needs_sql: true, items: [], statuses: STATUSES, fy: fiscalYear(), query_id: queryId(), refresh, sending, email_on: !!resend, from: FROM(), schedule: scheduleMode(), last_auto: lastAuto });
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/admin/gd/pledges/refresh', requireAdmin, (req, res) => {
    if (refresh.state === 'running') return res.status(409).json({ error: 'A refresh is already running.' });
    if (sending.state === 'running') return res.status(409).json({ error: 'Emails are being sent; refresh when that finishes.' });
    const by = who(req);
    label('admin: pledge reminders refresh', () => doRefresh(by));
    res.json({ started: true });
  });

  // Status and notes. Body: { gift_ids: [...], status?, notes? } (notes only with one gift).
  app.put('/api/admin/gd/pledges', requireAdmin, async (req, res) => {
    const ids = Array.isArray(req.body && req.body.gift_ids) ? req.body.gift_ids.map(String).slice(0, 1000) : [];
    if (!ids.length) return res.status(400).json({ error: 'No pledges chosen.' });
    const upd = {};
    if (req.body.status !== undefined) {
      if (!STATUSES.includes(req.body.status)) return res.status(400).json({ error: 'Unknown status.' });
      upd.status = req.body.status; upd.paid_auto = false;
    }
    if (req.body.notes !== undefined) { if (ids.length !== 1) return res.status(400).json({ error: 'Notes are saved one pledge at a time.' }); upd.notes = String(req.body.notes || '').slice(0, 2000) || null; }
    if (!Object.keys(upd).length) return res.status(400).json({ error: 'Nothing to change.' });
    const { error } = await supabase.from('gd_pledges').update(upd).in('gift_id', ids);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true, updated: ids.length });
  });

  // The emails that would go out: mode 'bulk' (Send in Bulk) or 'test' (Send Test). Nothing is sent.
  app.post('/api/admin/gd/pledges/preview', requireAdmin, async (req, res) => {
    try {
      const mode = req.body && req.body.mode === 'test' ? 'test' : 'bulk';
      const pledges = await loadByStatus(mode === 'test' ? 'Send Test' : 'Send in Bulk', { test: mode === 'test' });
      const out = buildEmails(pledges, fiscalYear(), (await loadTemplate()).template);
      if (mode === 'test') out.emails.forEach(e => { e.real_to = e.to; e.real_cc = e.cc; e.to = who(req); e.cc = null; e.subject = '[TEST] ' + e.subject; });
      res.json({ mode, ...out });
    } catch (err) { res.status(500).json({ error: missingTable(err) ? 'Run sql/gd-33-pledge-reminders.sql in Supabase first.' : err.message }); }
  });

  // Send. Body: { mode, emails: [{ constituent_system_id, gift_ids, html }] } (html as edited in the preview).
  // Recipients come from the database, never from the browser; each gift must still have the matching status.
  app.post('/api/admin/gd/pledges/send', requireAdmin, async (req, res) => {
    if (!resend) return res.status(503).json({ error: 'RESEND_API_KEY is not set on the server, so no email can be sent.' });
    if (sending.state === 'running') return res.status(409).json({ error: 'Emails are already being sent.' });
    if (refresh.state === 'running') return res.status(409).json({ error: 'Wait for the refresh to finish first.' });
    const mode = req.body && req.body.mode === 'test' ? 'test' : 'bulk';
    const asked = Array.isArray(req.body && req.body.emails) ? req.body.emails.slice(0, 1000) : [];
    if (!asked.length) return res.status(400).json({ error: 'No emails to send.' });
    let pledges;
    try { pledges = await loadByStatus(mode === 'test' ? 'Send Test' : 'Send in Bulk', { test: mode === 'test' }); } catch (err) { return res.status(500).json({ error: err.message }); }
    let tpl;
    try { tpl = (await loadTemplate()).template; } catch (err) { return res.status(500).json({ error: err.message }); }
    const fy = fiscalYear(), byGift = new Map(pledges.map(p => [p.gift_id, p]));
    const jobs = [];
    for (const a of asked) {
      const ps = (Array.isArray(a.gift_ids) ? a.gift_ids : []).map(String).map(id => byGift.get(id)).filter(p => p && p.constituent_system_id === String(a.constituent_system_id));
      if (!ps.length) continue;
      const built = buildEmails(ps, fy, tpl).emails[0]; if (!built) continue;
      const html = typeof a.html === 'string' && a.html.trim() ? a.html.slice(0, 200000) : built.html;
      jobs.push({ ...built, html });
    }
    if (!jobs.length) return res.status(400).json({ error: 'None of these pledges still have the status "' + (mode === 'test' ? 'Send Test' : 'Send in Bulk') + '". Refresh the list.' });
    const by = who(req);
    sending = { state: 'running', mode, by, started: new Date().toISOString(), total: jobs.length, sent: 0, failed: 0, actions_failed: 0, errors: [] };
    res.json({ started: true, total: jobs.length });
    label('admin: pledge reminders send', async () => {
      for (const j of jobs) {
        const test = mode === 'test';
        const to = test ? by : j.to, cc = test ? null : j.cc, subject = test ? '[TEST] ' + j.subject : j.subject;
        const log = { by, constituent_system_id: j.constituent_system_id, gift_ids: j.gift_ids, to_email: to, cc_email: cc, subject, html: j.html, is_test: test };
        try {
          const { error } = await resend.emails.send({ from: FROM(), to, ...(cc ? { cc } : {}), ...(by.includes('@') ? { replyTo: by } : {}), subject, html: j.html });
          if (error) throw new Error(error.message || JSON.stringify(error));
          log.ok = true; sending.sent++;
          if (!test) {
            const now = new Date().toISOString();
            await supabase.from('gd_pledges').update({ status: 'Sent', sent_at: now, sent_by: by }).in('gift_id', j.gift_ids);
            try { await logAction(j.constituent_system_id, j.gift_ids, 'Pledge Reminder — Sent in Bulk'); log.action_ok = true;
              await supabase.from('gd_pledges').update({ action_logged_at: new Date().toISOString() }).in('gift_id', j.gift_ids); }
            catch (e) { log.action_ok = false; log.action_error = (e.response && JSON.stringify(e.response.data)) || e.message; sending.actions_failed++; }
          }
        } catch (e) { log.ok = false; log.error = e.message || String(e); sending.failed++; sending.errors.push(`${j.name}: ${log.error}`); }
        await supabase.from('gd_pledge_sends').insert(log).then(() => {}, () => {});
        await new Promise(r => setTimeout(r, 600));   // Resend allows ~2 emails a second
      }
      sending = { ...sending, state: 'done', finished: new Date().toISOString() };
      console.log('[pledges] send', JSON.stringify({ ...sending, errors: sending.errors.length }));
    }).catch(e => { sending = { ...sending, state: 'error', error: e.message }; });
  });

  // Reminders sent to one person (details window), newest first.
  app.get('/api/admin/gd/pledges/sends', requireAdmin, async (req, res) => {
    const cid = String(req.query.constituent || '');
    if (!/^\d{1,12}$/.test(cid)) return res.status(400).json({ error: 'Missing constituent.' });
    const { data, error } = await supabase.from('gd_pledge_sends').select('id, at, by, gift_ids, to_email, cc_email, subject, html, is_test, ok, error, action_ok, action_error')
      .eq('constituent_system_id', cid).order('at', { ascending: false }).limit(50);
    if (error) return res.status(missingTable(error) ? 200 : 500).json(missingTable(error) ? { items: [] } : { error: error.message });
    res.json({ items: data || [] });
  });

  // The newest refresh saved in the database (survives restarts, unlike `refresh`).
  async function lastRefreshed() {
    try { const { data } = await supabase.from('gd_pledges').select('refreshed_at').order('refreshed_at', { ascending: false }).limit(1); return data && data[0] ? data[0].refreshed_at : null; } catch (e) { return null; }
  }
  app.get('/api/admin/gd/pledges/status', requireAdmin, async (req, res) => res.json({ refresh, sending, schedule: scheduleMode(), last_auto: lastAuto, last_refreshed: await lastRefreshed() }));

  // ── Automatic refresh ───────────────────────────────────────────────────────
  // GD_PLEDGE_SCHEDULE: hourly (default) = every night at 2 a.m. Eastern plus every hour 8 a.m.–6 p.m. on weekdays;
  // nightly = 2 a.m. only; off. Each run is ~3 SKY calls (start the query, check it, download), so hourly is about
  // 36 calls a weekday. Runs only on the server allowed to do background work (Render), never on a laptop copy.
  // Never sends email by itself: sending is always a person clicking Send.
  let lastAuto = null, lastSlot = '', lastAlert = { msg: '', at: 0 };
  if (require('./sky-instance').backgroundAllowed() && scheduleMode() !== 'off') {
    setInterval(async () => {
      const et = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
      const slot = scheduleSlot(et, scheduleMode());
      const key = et.toDateString() + ' ' + et.getHours();
      if (!slot || key === lastSlot || refresh.state === 'running' || sending.state === 'running') return;
      lastSlot = key;
      await label(slot === 'night' ? 'job: pledge reminders nightly refresh (2 a.m.)' : 'job: pledge reminders hourly refresh (weekdays 8–6)', () => doRefresh('automatic'));
      lastAuto = { at: new Date().toISOString(), ok: refresh.state === 'done', error: refresh.error || null, slot };
      // Email the developer when an automatic refresh fails: once per new error, or again after 12 hours. Not before the SQL is run.
      if (refresh.state === 'error' && !/gd-33/.test(refresh.error || '') && (refresh.error !== lastAlert.msg || Date.now() - lastAlert.at > 12 * 3600 * 1000)) {
        lastAlert = { msg: refresh.error, at: Date.now() };
        require('./giving-days-alert').alertStaff('[Giving platform] Pledge reminders: automatic refresh failed',
          ['The automatic refresh of pledges from RE query ' + queryId() + ' failed:', refresh.error, '', 'Nothing was changed. See the Pledges tab of the admin page (or Integration settings).']);
      }
    }, 5 * 60 * 1000).unref();
  }

  // "Sent One Off" pledges with no sent date: log the RE Action only (the email went out by hand). 1 SKY call per person.
  app.post('/api/admin/gd/pledges/log-one-off', requireAdmin, async (req, res) => {
    try {
      const pledges = (await loadByStatus('Sent One Off')).filter(p => !p.sent_at);
      if (!pledges.length) return res.json({ logged: 0, failed: 0, note: 'No "Sent One Off" pledges are waiting to be logged.' });
      const byPerson = new Map();
      for (const p of pledges) { if (!byPerson.has(p.constituent_system_id)) byPerson.set(p.constituent_system_id, []); byPerson.get(p.constituent_system_id).push(p); }
      const by = who(req); let logged = 0, failed = 0; const errors = [];
      await label('admin: pledge reminders log one-off', async () => {
        for (const [cid, ps] of byPerson) {
          const ids = ps.map(p => p.gift_id), now = new Date().toISOString();
          try {
            await logAction(cid, ids, 'Pledge Reminder — Sent One Off');
            await supabase.from('gd_pledges').update({ sent_at: now, sent_by: by, action_logged_at: now }).in('gift_id', ids);
            logged++;
          } catch (e) { failed++; errors.push(`${ps[0].name}: ${(e.response && JSON.stringify(e.response.data)) || e.message}`); }
        }
      });
      res.json({ logged, failed, errors });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });
};

module.exports._test = { foldRows, buildEmails, buildEmailHtml, sanitizeTemplate, DEFAULT_TEMPLATE, fiscalYear, primaryCode, mapColumns, scheduleSlot };
