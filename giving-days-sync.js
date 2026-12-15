// Giving Days sync: keeps gd_donors in step with Raiser's Edge by running a saved RE query (default 648898)
// through the SKY Query API, from inside the server (which owns the Blackbaud login and renews it safely).
//
//   RE query (one row per household)  ->  one gd_donors row per PERSON (a spouse becomes a second person)
//
// Two steps, always: PREVIEW (changes nothing; shows the columns found, who would be added or changed, problems)
// then APPLY. RE owns names, email, class year, last-year gift, Ask A/B (and grades/tags when the query has them).
// The platform owns the personal-link token, tags added or removed in the admin, and every recorded gift;
// a sync never touches those. People who leave the query are marked inactive, never deleted.
// After the Giving Days start, Ask A/B stop syncing for existing donors (GD_SYNC_FREEZE_ASKS=off to disable).
// Needs sql/gd-13-sync.sql for APPLY (adds gd_donors.active, synced_at and giving_ytd). PREVIEW needs nothing new.
// Nightly automatic runs are opt-in: GD_SYNC_SCHEDULE=on (3 a.m. Eastern, apply). Otherwise it is manual only.

const axios = require('axios');
const { parse } = require('csv-parse/sync');
const { decodeCsv } = require('./giving-days-text');
const { TAGS } = require('./giving-days-admin');
const { makeToken } = require('./giving-days-donors');
const { fetchAll } = require('./giving-days-progress');
const { alertStaff } = require('./giving-days-alert');

const QUERY_ID = () => parseInt(process.env.GD_SYNC_QUERY_ID || '-648898', 10);
const norm = h => String(h || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// The fiscal year being fundraised (July-June), named by the calendar year it STARTS in: 2026 = 26-27. Each July set GD_FY_START_YEAR=2027
// on Render and the giving columns roll forward by name ("26-27 Giving" -> "27-28 Giving", "25-26 TF Cash Total" -> "26-27 TF Cash Total").
const FY_START = () => parseInt(process.env.GD_FY_START_YEAR || '2026', 10);
const fyKey = y => String(y % 100).padStart(2, '0') + String((y + 1) % 100).padStart(2, '0');   // 2025 -> '2526'
const tfCash = back => [fyKey(FY_START() - back) + 'tfcashtotal'];                              // back=1: last year, 2..4: the three years before that

// What each role is called in the query output (compared after lower-casing and dropping punctuation).
// Built for single-row query -648898 (see the column list in the admin's "Test an RE query" card).
const ALIASES = {
  re_id:         ['systemrecordid', 'constituentid', 'recordid', 'queryrecordid'],
  import_id:     ['constituentimportid', 'importid'],   // RE Import ID: what the gift import file needs in its first column (the system record ID will not match)
  spouse_import_id: ['spouseimportid'],
  first:         ['firstname', 'first'],
  nick:          ['preferredname', 'nickname', 'preferredfirstname'],
  last:          ['lastname', 'last'],
  gender:        ['gender'],
  email:         ['email1', 'parent1email', 'email', 'primaryemail'],
  email2:        ['email2'],
  class_year:    ['class', 'classyear', 'classof'],
  spouse_re_id:  ['spousesystemrecordid', 'spouseconstituentid', 'spouserecordid'],
  spouse_first:  ['spousefirstname', 'spousefirst'],
  spouse_nick:   ['spousepreferredname', 'spousenickname'],
  spouse_last:   ['spouselastname', 'spouselast'],
  ly_gift:       ['askly', 'lygift', 'lastyeargift', 'lyask'],
  ask_a:         ['aska'],
  ask_b:         ['askb'],
  current_parent:  ['currentparent'],
  alumni_flag:     ['alumni'],
  faculty:         ['currentfacstaff', 'currentfacultystaff'],
  grandparent:     ['grandparent'],
  parent_of_alumni: ['pal1constituencycode'],
  appeal_code:   ['appealcode'],
  addressee:     ['addressee', 'primaryaddressee', 'householdaddressee'],
  salutation:    ['salutation', 'primarysalutation', 'householdsalutation'],
  alumni_addressee:  ['alumniaddressee'],
  alumni_salutation: ['alumnisalutation'],
  primary_code:  ['primaryconstituencycode', 'primaryconstituentcode', 'primarycode', 'constituentcode'],
  giving_ytd:    [fyKey(FY_START()) + 'giving', 'giving' + fyKey(FY_START()), 'currentyeargiving'],
  giving_ly:     tfCash(1),   // Trinity Fund cash, last fiscal year: decides LYBUNT
  giving_p1:     tfCash(2),   // the three years before that: with last year, decide SYBUNT
  giving_p2:     tfCash(3),
  giving_p3:     tfCash(4),
  last_gift_date: ['lastgiftdate'],   // which half of last year a LYBUNT gave in (July-Dec or Jan-Jun)
  // Lifetime giving, three ways (read by other tools such as Returned Mail through /api/tools/giving; sql/gd-37-lifetime-giving.sql)
  lifetime_af:         ['lifetimeafgiving', 'lifetimeaf', 'totallifetimeafgiving', 'totallifetimeaf'],
  lifetime_restricted: ['lifetimerestricted', 'lifetimerestrictedgiving', 'totallifetimerestricted', 'totallifetimerestrictedgiving'],
  lifetime_events:     ['lifetimeeventtickets', 'lifetimeevents', 'totallifetimeeventtickets', 'totallifetimeevents', 'lifetimetickets', 'totallifetimetickets'],
  deceased:      ['deceased', 'isdeceased'],
  no_solicit:    ['donotsolicit', 'nosolicit'],
};
const ROLE_LABEL = {
  re_id: 'RE ID (person)', import_id: 'Import ID (person)', spouse_import_id: 'Spouse Import ID', first: 'First name', nick: 'Preferred name', last: 'Last name', gender: 'Gender', email: 'Email', email2: 'Email 2 (spouse, parents only)',
  class_year: 'Class year (alumni)', spouse_re_id: 'Spouse RE ID', spouse_first: 'Spouse first name', spouse_nick: 'Spouse preferred name', spouse_last: 'Spouse last name',
  ly_gift: 'Last year\'s gift', ask_a: 'Ask A', ask_b: 'Ask B', current_parent: 'Current Parent flag', alumni_flag: 'Alumni flag', faculty: 'Faculty/Staff flag',
  grandparent: 'Grandparent flag', parent_of_alumni: 'Parent of Alumni / Withdrawn Parent code', appeal_code: 'Appeal Code (NEW FAMILY = new family)', addressee: 'Addressee (household)', salutation: 'Salutation (household)', alumni_addressee: 'Alumni addressee', alumni_salutation: 'Alumni salutation', primary_code: 'Primary Constituent Code', giving_ytd: 'This year\'s giving (26-27)', giving_ly: 'Last year\'s Trinity Fund cash total (25-26)', giving_p1: 'Trinity Fund cash total, 2 years back (24-25)', giving_p2: 'Trinity Fund cash total, 3 years back (23-24)', giving_p3: 'Trinity Fund cash total, 4 years back (22-23)', last_gift_date: 'Last gift date', lifetime_af: 'Lifetime AF giving', lifetime_restricted: 'Lifetime restricted giving', lifetime_events: 'Lifetime event tickets', deceased: 'Deceased', no_solicit: 'Do not solicit', student_classes: 'Student class years (for grades)',
};

function mapHeaders(headers) {
  const roles = {}, used = new Set();
  for (const [role, names] of Object.entries(ALIASES)) {
    const h = headers.find(x => names.includes(norm(x)) && !used.has(x));
    if (h) { roles[role] = h; used.add(h); }
  }
  const sc = headers.filter(h => /^studentclass\d*$/.test(norm(h)));   // Student Class, Student Class_1, _2, _3 ...
  if (sc.length) { roles.student_classes = sc; sc.forEach(h => used.add(h)); }
  return { roles, unmatched: headers.filter(h => !used.has(h)) };
}

const money = v => { const n = parseFloat(String(v == null ? '' : v).replace(/[$,\s]/g, '')); return isFinite(n) && n >= 0 ? n : null; };
const text = v => { const s = String(v == null ? '' : v).trim(); return s || null; };
const yes = v => /^(y|yes|true|1|x)/i.test(String(v == null ? '' : v).trim());
// RE dates arrive as 2026-03-14, 3/14/2026 or "Mar 14, 2026": return 'YYYY-MM-DD', or null when blank or unreadable.
function dateOnly(v) {
  const s = String(v == null ? '' : v).trim(); if (!s) return null;
  let y, m, d, x;
  if ((x = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) { y = +x[1]; m = +x[2]; d = +x[3]; }
  else if ((x = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/))) { m = +x[1]; d = +x[2]; y = +x[3]; if (y < 100) y += 2000; }
  else { const t = new Date(s); if (isNaN(t)) return null; y = t.getFullYear(); m = t.getMonth() + 1; d = t.getDate(); }
  if (!(y >= 1990 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
// RE writes classes as '78 or 1978. Alumni: 27 to 99 are 1927-1999, 00 to 26 are 2000-2026. Students: always 20YY.
function classYear(v, student) {
  const s = String(v == null ? '' : v).trim(); if (!s) return null;
  const four = s.match(/(19|20)\d{2}/);
  let y = four ? parseInt(four[0], 10) : null;
  if (y == null) { const m = s.match(/(\d{2})\D*$/); if (!m) return null; const yy = parseInt(m[1], 10); y = student ? 2000 + yy : (yy >= 27 ? 1900 + yy : 2000 + yy); }
  return y >= 1900 && y <= 2100 ? y : null;
}
// The 2026-27 school year: the class of 2027 is in grade 12, so grade = 12 - (class - 2027); the class of 2039 is K.
const SCHOOL_YEAR_SENIORS = 2027;
function gradeOf(cy) { const g = 12 - (cy - SCHOOL_YEAR_SENIORS); return g === 0 ? 'K' : g >= 1 && g <= 12 ? String(g) : null; }
const gradeSort = (a, b) => (a === 'K' ? 0 : +a) - (b === 'K' ? 0 : +b);

// Primary Constituent Codes that describe ONE person's tie to the school (current or former faculty/staff, alumni, withdrawn alumni).
// With one of these and no household code on the record (current parent, parent of alumni / withdrawn parent, grandparent),
// the spouse is not imported. With any household code, both spouses are.
const INDIVIDUAL_CODE = /^\s*((current|former)\s+)?fac|^\s*(withdrawn\s+)?alumn|^\s*widow of alumn/i;   // faculty/staff (current, former, emeriti), alumni, withdrawn alumni, widow of alumni

// Household rows -> people. Returns { people, issues, examples, notes }.
// Per person (the main constituent): alumni, alumna, faculty tags and class year. Per household (both spouses): current_parent,
// parent_of_alumni, grandparent tags, grades, asks and last year's gift. A spouse who has a row of their own is taken from that row.
function toPeople(rows, roles) {
  const g = (r, role) => (roles[role] ? r[roles[role]] : undefined);
  const people = new Map(), pending = [], codes = new Map(), spouseOf = new Map();
  const issues = { no_id: 0, no_name: 0, no_email: 0, duplicate_id: 0, deceased: 0, no_solicit: 0, spouse_id_missing: 0, spouse_has_own_row: 0,
    withdrawn_alumni: 0, withdrawn_parent: 0, new_family: 0, spouse_skipped_individual: 0, class_year_unreadable: 0, student_class_outside_k12: 0, email2_used: 0, email2_ignored: 0, couples_linked: 0 };
  const examples = { no_email: [], no_id: [], no_name: [], class_year_unreadable: [] };
  const push = (arr, v) => { if (arr.length < 5) arr.push(v); };
  const add = (p, label) => {
    if (!p.re_id) { issues.no_id++; push(examples.no_id, label); return false; }
    if (!p.first_name && !p.last_name) { issues.no_name++; push(examples.no_name, p.re_id); return false; }
    if (people.has(p.re_id)) { issues.duplicate_id++; return false; }
    people.set(p.re_id, p); return true;
  };
  for (const r of rows) {
    if (yes(g(r, 'deceased'))) { issues.deceased++; continue; }
    if (yes(g(r, 'no_solicit'))) { issues.no_solicit++; continue; }
    const id = text(g(r, 're_id'));
    const alumniVal = text(g(r, 'alumni_flag')) || '', palVal = text(g(r, 'parent_of_alumni')) || '';
    const household = new Set();
    if (text(g(r, 'current_parent'))) household.add('current_parent');
    if (palVal) { household.add('parent_of_alumni'); if (/^withdrawn/i.test(palVal)) issues.withdrawn_parent++; }   // Parent of Alumni and Withdrawn Parent both count
    if (/^new family/i.test(text(g(r, 'appeal_code')) || '')) { household.add('new_family'); issues.new_family++; }
    if (text(g(r, 'grandparent'))) household.add('grandparent');
    const gradeSet = new Set();
    for (const h of (roles.student_classes || [])) {
      const cy = classYear(r[h], true); if (cy == null) continue;
      const gr = gradeOf(cy); if (gr) gradeSet.add(gr); else issues.student_class_outside_k12++;
    }
    const grades = [...gradeSet].sort(gradeSort);
    const code = text(g(r, 'primary_code')) || '';
    const individualOnly = !!roles.primary_code && INDIVIDUAL_CODE.test(code) && household.size === 0;
    // Codes with no flag column of their own: a withdrawn grandparent is a grandparent; only the Friend code is a friend (trustees get no tag from being trustees).
    if (/^withdrawn grandparent/i.test(code)) household.add('grandparent');
    if (/^friend/i.test(code)) household.add('friend');
    const own = new Set(household);
    if (alumniVal) { own.add('alumni'); if (/^withdrawn/i.test(alumniVal)) issues.withdrawn_alumni++; if (/^female/i.test(text(g(r, 'gender')) || '')) own.add('alumna'); }
    if (text(g(r, 'faculty'))) own.add('faculty');
    let cy = null;
    if (alumniVal && text(g(r, 'class_year'))) { cy = classYear(g(r, 'class_year'), false); if (cy == null) { issues.class_year_unreadable++; push(examples.class_year_unreadable, `${text(g(r, 'first')) || ''} ${text(g(r, 'last')) || ''}: ${g(r, 'class_year')}`.trim()); } }
    const first = text(g(r, 'nick')) || text(g(r, 'first')), last = text(g(r, 'last'));
    const pos = v => (v != null && v > 0 ? v : null);   // RE writes $0 when there is no ask or no gift last year: treat that as none, so the form shows no $0 button
    const hh = { ly_gift: pos(money(g(r, 'ly_gift'))), ask_a: pos(money(g(r, 'ask_a'))), ask_b: pos(money(g(r, 'ask_b'))), giving_ytd: money(g(r, 'giving_ytd')) };
    // Giving history for LYBUNT / SYBUNT (the same on both spouses). Left undefined when the query lacks the column(s), so a missing column never
    // overwrites what is stored. The earlier years are summed only when all three columns are there, so a deleted column can't shrink the total.
    if (roles.giving_ly) hh.giving_fy_last = money(g(r, 'giving_ly')) || 0;
    if (roles.giving_p1 && roles.giving_p2 && roles.giving_p3) hh.giving_fy_prior = ['giving_p1', 'giving_p2', 'giving_p3'].reduce((t, k) => t + (money(g(r, k)) || 0), 0);
    if (roles.last_gift_date) hh.last_gift_date = dateOnly(g(r, 'last_gift_date'));
    for (const f of ['lifetime_af', 'lifetime_restricted', 'lifetime_events']) if (roles[f]) hh[f] = money(g(r, f)) || 0;
    const email = (text(g(r, 'email')) || '').toLowerCase() || null;
    const names = { addressee: text(g(r, 'addressee')), salutation: text(g(r, 'salutation')), household_re_id: id, appeal_code: text(g(r, 'appeal_code')) };
    const person = { re_id: id, import_id: roles.import_id ? (text(g(r, 'import_id')) || null) : undefined, first_name: first, last_name: last, email, class_year: cy, grades, import_tags: [...own].sort(), ...hh, ...names,
      alumni_addressee: alumniVal ? text(g(r, 'alumni_addressee')) : null, alumni_salutation: alumniVal ? text(g(r, 'alumni_salutation')) : null };
    if (add(person, `row with ${first || ''} ${last || ''}`.trim()) && !email) { issues.no_email++; push(examples.no_email, `${first || ''} ${last || ''} (${id})`.trim()); }
    // Spouse: Email 2 is the spouse's address only for current parents and parents of alumni; for everyone else it is ignored.
    { const sid0 = text(g(r, 'spouse_re_id')); if (id && sid0) spouseOf.set(id, sid0); }   // remembered so two alums who are married can be linked below
    const sFirst = text(g(r, 'spouse_nick')) || text(g(r, 'spouse_first')), sLast = text(g(r, 'spouse_last'));
    if (roles.primary_code && (sFirst || sLast)) { const c = codes.get(code) || { n: 0, skipped: 0 }; c.n++; if (individualOnly) c.skipped++; codes.set(code, c); }
    if ((sFirst || sLast) && individualOnly) { issues.spouse_skipped_individual++; continue; }
    if (sFirst || sLast) {
      const sid = text(g(r, 'spouse_re_id'));
      const parentHousehold = household.has('current_parent') || household.has('parent_of_alumni');
      const e2 = (text(g(r, 'email2')) || '').toLowerCase() || null;
      if (e2) { if (parentHousehold) issues.email2_used++; else issues.email2_ignored++; }
      if (!sid) { issues.spouse_id_missing++; continue; }
      pending.push({ re_id: sid, import_id: roles.spouse_import_id ? (text(g(r, 'spouse_import_id')) || null) : undefined, first_name: sFirst, last_name: sLast || last, email: parentHousehold ? e2 : null, class_year: null, grades, import_tags: [...household].sort(), ...hh, ...names, alumni_addressee: null, alumni_salutation: null });
    }
  }
  for (const sp of pending) {
    if (people.has(sp.re_id)) { issues.spouse_has_own_row++; continue; }   // their own row is richer: keep that one
    if (add(sp, 'spouse') && !sp.email) issues.no_email++;
  }
  // Married alums each have their own record (and their own row). Give a couple one shared household id, so a gift
  // on either record counts for both (used by the Mailchimp "Gave 26-27" tag). Needs both people in the query and
  // the spouse link on at least one side; the smaller RE ID becomes the household id.
  const smaller = (a, b) => (/^\d+$/.test(a) && /^\d+$/.test(b)) ? (Number(a) <= Number(b) ? a : b) : (a <= b ? a : b);
  for (const [a, b] of spouseOf) {
    const pa = people.get(a), pb = people.get(b);
    if (!pa || !pb || a === b) continue;
    if (pa.household_re_id !== a || pb.household_re_id !== b) continue;   // already part of a shared household
    const hid = smaller(a, b);
    pa.household_re_id = hid; pb.household_re_id = hid;
    issues.couples_linked++;
  }
  return { people: [...people.values()], issues, examples, unknownTags: [], codes: [...codes.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 20).map(([code, c]) => ({ code: code || '(blank)', ...c })) };
}

const FIELDS = ['import_id', 'first_name', 'last_name', 'email', 'class_year', 'ly_gift', 'ask_a', 'ask_b', 'giving_ytd', 'grades', 'import_tags', 'addressee', 'salutation', 'alumni_addressee', 'alumni_salutation', 'household_re_id', 'appeal_code', 'giving_fy_last', 'giving_fy_prior', 'last_gift_date',
  'lifetime_af', 'lifetime_restricted', 'lifetime_events'];
// A field is only touched when the query still has the column(s) it comes from. Without this, deleting a column from the RE query
// would blank that field for everyone on the next sync.
const FIELD_ROLES = {
  import_id: ['import_id'],
  first_name: ['first', 'nick'], last_name: ['last'], email: ['email'], class_year: ['class_year'], ly_gift: ['ly_gift'], ask_a: ['ask_a'], ask_b: ['ask_b'],
  giving_ytd: ['giving_ytd'], grades: ['student_classes'], import_tags: ['current_parent', 'alumni_flag'], addressee: ['addressee'], salutation: ['salutation'],
  alumni_addressee: ['alumni_addressee'], alumni_salutation: ['alumni_salutation'], appeal_code: ['appeal_code'],
  giving_fy_last: ['giving_ly'], giving_fy_prior: ['giving_p1', 'giving_p2', 'giving_p3'], last_gift_date: ['last_gift_date'],
  lifetime_af: ['lifetime_af'], lifetime_restricted: ['lifetime_restricted'], lifetime_events: ['lifetime_events'],
};
const fieldInQuery = (f, roles) => !FIELD_ROLES[f] || FIELD_ROLES[f].some(r => roles[r] && (!Array.isArray(roles[r]) || roles[r].length));
// Safety: a sync that would hide more than this share of the active list (min 25 people) stops and asks a person to look.
const maxNewlyInactive = activeCount => Math.max(25, Math.ceil(activeCount * (parseFloat(process.env.GD_SYNC_MAX_INACTIVE_PCT || '5') / 100)));
const BASE_COLS = 'id, re_id, first_name, last_name, email, class_year, ly_gift, ask_a, ask_b, grades, import_tags';
const NEW_COLS = ', giving_ytd, addressee, salutation, alumni_addressee, alumni_salutation, household_re_id, appeal_code';
const IMPORT_COLS = ', import_id';   // sql/gd-22-import-id.sql
const GIVING_COLS = ', giving_fy_last, giving_fy_prior, last_gift_date';   // sql/gd-20-giving-history.sql
const LIFETIME_COLS = ', lifetime_af, lifetime_restricted, lifetime_events';   // sql/gd-37-lifetime-giving.sql
const LIFETIME_FIELDS = ['lifetime_af', 'lifetime_restricted', 'lifetime_events'];
const same = (a, b) => (Array.isArray(a) || Array.isArray(b)) ? JSON.stringify([...(a || [])].sort()) === JSON.stringify([...(b || [])].sort())
  : (a == null && b == null) || (a != null && b != null && String(a) === String(b)) || (typeof a === 'number' && Number(b) === a);

module.exports = function mountGivingDaysSync(app, { supabase, requireAdmin, skyRequest }) {
  let run = { state: 'idle' };      // in-memory status of the latest run
  let previewed = false;            // APPLY is refused until a preview has completed since the server started

  async function runQuery(id) {
    const ex = await skyRequest({ method: 'post', url: 'https://api.sky.blackbaud.com/query/queries/executebyid', params: { product: 'RE', module: 'None' }, data: { id } });
    const jobId = ex.data && ex.data.id;
    if (!jobId) throw new Error('Blackbaud did not return a job for query ' + id);
    const waitMin = Math.max(1, parseInt(process.env.GD_SYNC_QUERY_WAIT_MIN || '15', 10) || 15);   // how long to wait for Blackbaud to finish the query
    for (let i = 0; i < Math.ceil(waitMin * 15); i++) {   // one check every 4 seconds
      await new Promise(r => setTimeout(r, 4000));
      const j = await skyRequest({ method: 'get', url: 'https://api.sky.blackbaud.com/query/jobs/' + jobId, params: { product: 'RE', module: 'None', include_read_url: 1 } });
      const st = j.data && j.data.status;
      if (st === 'Completed') {
        const csv = decodeCsv((await axios.get(j.data.sas_uri, { responseType: 'arraybuffer', timeout: 120000 })).data);
        return parse(csv, { columns: true, skip_empty_lines: true, trim: true, bom: true, relax_column_count: true });
      }
      if (['Failed', 'Cancelled'].includes(st)) throw new Error('The RE query job ' + st.toLowerCase() + '.');
    }
    throw new Error('The RE query took longer than ' + waitMin + ' minutes.');
  }

  async function execute(apply, by) {
    const t0 = Date.now();
    run = { state: 'running', mode: apply ? 'apply' : 'preview', started: new Date().toISOString(), by };
    try {
      const rows = await runQuery(QUERY_ID());
      const headers = rows.length ? Object.keys(rows[0]) : [];
      const { roles, unmatched } = mapHeaders(headers);
      const { people, issues, examples, unknownTags, codes } = toPeople(rows, roles);
      // Columns added by sql/gd-13-sync.sql may not exist yet (a preview works either way): fall back to the older set.
      // The giving-history columns (sql/gd-20) may not exist yet either: then the sync carries on exactly as before, without them.
      let have, givingTable = true;
      // The import_id column (sql/gd-22) may not exist yet either: then the sync carries on without it.
      const importTable = !(await supabase.from('gd_donors').select('import_id').limit(1)).error;
      // The lifetime columns (sql/gd-37) may not exist yet either: then the sync carries on without them.
      const lifetimeTable = !(await supabase.from('gd_donors').select('lifetime_af').limit(1)).error;
      const IMP = (importTable ? IMPORT_COLS : '') + (lifetimeTable ? LIFETIME_COLS : '');
      try { have = await fetchAll(() => supabase.from('gd_donors').select(BASE_COLS + NEW_COLS + GIVING_COLS + IMP).order('id')); }
      catch (e) {
        if (!(e && e.code === '42703')) throw e;
        givingTable = false;
        try { have = await fetchAll(() => supabase.from('gd_donors').select(BASE_COLS + NEW_COLS + IMP).order('id')); }
        catch (e2) { if (e2 && e2.code === '42703') have = await fetchAll(() => supabase.from('gd_donors').select(BASE_COLS + IMP).order('id')); else throw e2; }
      }
      const byId = new Map(have.map(d => [String(d.re_id), d]));
      const seen = new Set(people.map(p => p.re_id));
      const { data: st } = await supabase.from('gd_settings').select('starts_at').eq('id', 1).single();
      const frozen = String(process.env.GD_SYNC_FREEZE_ASKS || 'on').toLowerCase() !== 'off' && st && Date.now() >= new Date(st.starts_at).getTime();
      const fields = FIELDS;
      const adds = [], changes = [], blankKept = { email: 0 };
      for (const p of people) {
        const d = byId.get(p.re_id);
        if (!d) { adds.push(p); continue; }
        const patch = {};
        for (const f of fields) {
          if ((f === 'ask_a' || f === 'ask_b') && frozen) continue;
          if (!fieldInQuery(f, roles)) continue;   // the query no longer returns this column: leave the stored value alone
          if (p[f] === undefined || d[f] === undefined) continue;   // not in the query, or the column is not in the table yet
          if (f === 'email' && !p.email && d.email) { blankKept.email++; continue; }   // never blank out an email we have
          if (!same(p[f], d[f])) patch[f] = p[f];
        }
        if (Object.keys(patch).length) changes.push({ id: d.id, re_id: p.re_id, patch });
      }
      const missing = have.filter(d => !seen.has(String(d.re_id)));
      const activeNow = have.filter(d => d.active !== false);
      const newlyGone = missing.filter(d => d.active !== false);
      const stillBlank = Object.keys(FIELD_ROLES).filter(f => !fieldInQuery(f, roles));
      const changedBy = {};
      for (const c of changes) for (const f of Object.keys(c.patch)) changedBy[f] = (changedBy[f] || 0) + 1;
      const result = {
        query_id: QUERY_ID(), rows: rows.length, people: people.length,
        headers, matched: Object.fromEntries(Object.entries(roles).map(([r, h]) => [ROLE_LABEL[r], h])),
        missing_roles: Object.keys(ALIASES).filter(r => !roles[r]).map(r => ROLE_LABEL[r]), unmatched_columns: unmatched,
        issues, examples, primary_codes: codes, unknown_tags: unknownTags, asks_frozen: !!frozen,
        skipped_fields: stillBlank, giving_history_ready: givingTable, newly_inactive: newlyGone.length, inactive_limit: maxNewlyInactive(activeNow.length),
        would: { add: adds.length, update: changes.length, unchanged: people.length - adds.length - changes.length, missing_from_query: missing.length, missing_demo: missing.filter(d => !/^\d+$/.test(String(d.re_id))).length, changed_fields: changedBy, blank_email_kept: blankKept.email },
        sample: people.slice(0, 5),
        blocking: [!roles.re_id && 'The query has no RE ID column.', !(roles.first || roles.nick) && !roles.last && 'The query has no name columns.', !roles.email && 'The query has no email column.',
          !people.length && 'The query returned no people.',
          newlyGone.length > maxNewlyInactive(activeNow.length) && `${newlyGone.length} people would be marked inactive, more than the safety limit of ${maxNewlyInactive(activeNow.length)} (${process.env.GD_SYNC_MAX_INACTIVE_PCT || '5'}% of the active list). That many usually means the RE query came back short or its filter changed: check the query, then raise GD_SYNC_MAX_INACTIVE_PCT on Render if it is right.`,
        ].filter(Boolean),
      };
      if (!apply) { previewed = true; run = { state: 'done', mode: 'preview', started: run.started, finished: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000), result }; return; }

      if (result.blocking.length) throw new Error('Not applied: ' + result.blocking.join(' '));
      const probe = await supabase.from('gd_donors').select('active, addressee, household_re_id, appeal_code').limit(1);
      if (probe.error) throw new Error('Not applied: run sql/gd-13-sync.sql and sql/gd-15-appeal-code.sql in Supabase first (they add the active, synced_at, giving_ytd, addressee, household and appeal_code columns).');
      const now = new Date().toISOString();
      // New people: a fresh personal-link code each.
      const taken = new Set((await fetchAll(() => supabase.from('gd_donors').select('token').order('id'))).map(d => d.token));
      const fresh = () => { for (;;) { const t = makeToken(); if (!taken.has(t)) { taken.add(t); return t; } } };
      for (let i = 0; i < adds.length; i += 200) {
        const chunk = adds.slice(i, i + 200).map(p => {
          const r = { token: fresh(), re_id: p.re_id, first_name: p.first_name, last_name: p.last_name, email: p.email, class_year: p.class_year, ly_gift: p.ly_gift, ask_a: p.ask_a, ask_b: p.ask_b, giving_ytd: p.giving_ytd, addressee: p.addressee, salutation: p.salutation, alumni_addressee: p.alumni_addressee, alumni_salutation: p.alumni_salutation, household_re_id: p.household_re_id, appeal_code: p.appeal_code, active: true, synced_at: now };
          if (importTable && p.import_id) r.import_id = p.import_id;
          if (givingTable) for (const f of ['giving_fy_last', 'giving_fy_prior', 'last_gift_date']) if (p[f] !== undefined) r[f] = p[f];
          if (lifetimeTable) for (const f of LIFETIME_FIELDS) if (p[f] !== undefined) r[f] = p[f];
          if (p.grades !== undefined) r.grades = p.grades;
          if (p.import_tags !== undefined) r.import_tags = p.import_tags;
          return r;
        });
        const { error } = await supabase.from('gd_donors').insert(chunk);
        if (error) throw error;
      }
      for (let i = 0; i < changes.length; i += 10) {
        await Promise.all(changes.slice(i, i + 10).map(async c => {
          const { error } = await supabase.from('gd_donors').update({ ...c.patch, active: true, synced_at: now, updated_at: now }).eq('id', c.id);
          if (error) throw error;
        }));
      }
      // Everyone seen is active and stamped; everyone who left the query is marked inactive (kept, with their history).
      const seenIds = people.map(p => p.re_id).filter(id => byId.has(id));
      for (let i = 0; i < seenIds.length; i += 200) { const { error } = await supabase.from('gd_donors').update({ active: true, synced_at: now }).in('re_id', seenIds.slice(i, i + 200)); if (error) throw error; }
      const goneIds = missing.map(d => d.re_id);
      for (let i = 0; i < goneIds.length; i += 200) { const { error } = await supabase.from('gd_donors').update({ active: false }).in('re_id', goneIds.slice(i, i + 200)); if (error) throw error; }
      console.log(`[GD sync] applied by ${by}: +${adds.length} new, ${changes.length} updated, ${newlyGone.length} newly inactive (${missing.length} in total are not in the query)${stillBlank.length ? '; columns missing from the query, left alone: ' + stillBlank.join(', ') : ''}`);
      run = { state: 'done', mode: 'apply', started: run.started, finished: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000), result };
    } catch (err) {
      const detail = err.response ? `${err.response.status} ${JSON.stringify(err.response.data || '').slice(0, 200)}` : (err.message || String(err));
      console.error('[GD sync] failed:', detail);
      if (by === 'nightly') alertStaff('Giving Days nightly RE sync did not run', [detail, 'Mailchimp tonight will not run on stale data: it checks that the sync is recent first.']);
      run = { state: 'error', mode: apply ? 'apply' : 'preview', started: run.started, finished: new Date().toISOString(), error: detail };
    }
  }

  app.post('/api/admin/gd/sync/start', requireAdmin, (req, res) => {
    if (run.state === 'running') return res.status(409).json({ error: 'A sync is already running.' });
    const apply = !!(req.body && req.body.apply);
    const now = !!(req.body && req.body.now);   // "Sync now": apply straight away, no preview first
    if (apply && !previewed && !now) return res.status(400).json({ error: 'Run a preview first.' });
    execute(apply, now ? 'admin (sync now)' : 'admin');
    res.status(202).json({ started: true });
  });
  app.get('/api/admin/gd/sync/status', requireAdmin, async (req, res) => {
    // Last successful apply survives restarts: every applied sync stamps synced_at on the donors it saw.
    let last_synced = null;
    try { const { data } = await supabase.from('gd_donors').select('synced_at').not('synced_at', 'is', null).order('synced_at', { ascending: false }).limit(1); last_synced = data && data[0] ? data[0].synced_at : null; } catch (e) {}
    res.json({ ...run, query_id: QUERY_ID(), last_synced, schedule: String(process.env.GD_SYNC_SCHEDULE || '').toLowerCase() === 'on' });
  });

  // Opt-in nightly apply at 3 a.m. Eastern (only after a preview has been run and applied by hand at least once on this server).
  if (require('./sky-instance').backgroundAllowed() && String(process.env.GD_SYNC_SCHEDULE || '').toLowerCase() === 'on') {
    let lastDay = '';
    setInterval(() => {
      const et = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
      const day = et.toISOString().slice(0, 10) + '|' + et.getFullYear() + et.getMonth() + et.getDate();
      if (et.getHours() === 3 && lastDay !== day && run.state !== 'running') { lastDay = day; previewed = true; require('./sky-usage').withSource('job: Giving Days nightly RE sync (3 a.m.)', () => execute(true, 'nightly')); }
    }, 10 * 60 * 1000).unref();
  }
};

module.exports._test = { mapHeaders, toPeople, fieldInQuery, maxNewlyInactive, dateOnly };
