// Giving Days progress: which gifts count, who counts as one donor, and how far each challenge has got.
// Tables: gd_gifts, gd_donors (see sql/gd-05, gd-06). Server-side access only.
//
// A gift counts when it is not excluded, falls inside the counting window (gifts_count_from, or the
// campaign start, up to gifts_count_until, or the campaign end), and is a real gift or test gifts are switched on.
// While test gifts are switched on they count whenever they were made (so progress can be tried out
// before the campaign opens). One person (by email) is one donor, however many gifts they make.

const { effectiveTags, qualifies } = require('./giving-days-donors');

// Fetch every row of a query, paging past the project's row limit. `build` returns a fresh query each time.
async function fetchAll(build, pageSize = 900) {
  let all = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await build().range(from, from + pageSize - 1);
    if (error) throw error;
    all = all.concat(data || []);
    if (!data || data.length < pageSize) break;
  }
  return all;
}

// Every gift, newest last, each with its donor record (if any) attached as `_donor`.
async function loadGifts(supabase) {
  const gifts = await fetchAll(() => supabase.from('gd_gifts').select('*').order('created_at').order('id'));
  const ids = [...new Set(gifts.map(g => g.donor_id).filter(Boolean))];
  const donors = {};
  for (let i = 0; i < ids.length; i += 200) {
    const COLS = 'id, re_id, import_tags, tags_added, tags_removed, grades, class_year';
    let { data, error } = await supabase.from('gd_donors').select(COLS + ', addressee, household_re_id').in('id', ids.slice(i, i + 200));
    if (error && error.code === '42703') ({ data, error } = await supabase.from('gd_donors').select(COLS).in('id', ids.slice(i, i + 200)));   // addressee columns not added yet
    if (error) throw error;
    (data || []).forEach(d => { donors[d.id] = d; });
  }
  gifts.forEach(g => { g._donor = g.donor_id ? donors[g.donor_id] || null : null; });
  return gifts;
}

// A gift's tags and where each came from: 'declared' (ticked on the form), 'record' (from the donor
// record, i.e. the RE import or admin edits to the donor) or 'admin' (added to this gift by hand).
function giftTags(g) {
  const src = {};
  (g.declared_tags || []).forEach(t => { src[t] = 'declared'; });
  if (g._donor) effectiveTags(g._donor).forEach(t => { if (!src[t]) src[t] = 'record'; });
  const base = Object.keys(src);
  (g.tags_removed || []).forEach(t => { delete src[t]; });
  (g.tags_added || []).forEach(t => { src[t] = 'admin'; });
  return { tags: Object.keys(src), sources: src, base };
}

// Why a gift does or does not count: 'counts', or 'excluded' / 'test' / 'early' / 'late'.
function countStatus(g, s) {
  if (g.excluded) return 'excluded';
  if (g.is_test) return s.test_gifts_count ? 'counts' : 'test';
  const t = new Date(g.created_at).getTime();
  if (t < new Date(s.gifts_count_from || s.starts_at).getTime()) return 'early';
  if (t >= new Date(s.gifts_count_until || s.ends_at).getTime()) return 'late';
  return 'counts';
}

const personKey = g => (g.email ? 'e:' + g.email.trim().toLowerCase() : 'g:' + g.id);

// Counted gifts grouped by person, each person's tags/grades/class year merged across their gifts.
function people(gifts, settings) {
  const byKey = new Map();
  for (const g of gifts) {
    if (countStatus(g, settings) !== 'counts') continue;
    const k = personKey(g);
    let p = byKey.get(k);
    if (!p) { p = { tags: new Set(), grades: new Set(), class_year: null, gifts: [] }; byKey.set(k, p); }
    giftTags(g).tags.forEach(t => p.tags.add(t));
    (g.grades || []).forEach(x => p.grades.add(x));
    const d = g._donor;
    if (d) (d.grades || []).forEach(x => p.grades.add(x));
    const year = g.class_year != null ? g.class_year : d ? d.class_year : null;
    if (year != null) p.class_year = year;
    p.gifts.push(g);
  }
  return [...byKey.values()].map(p => ({ ...p, tags: [...p.tags], grades: [...p.grades] }));
}

const GROUP_OF = { alumni: 'alumni', alumna: 'alumni', current_parent: 'parents', parent_of_alumni: 'poa', faculty: 'staff', grandparent: 'friends', friend: 'friends' };
const GROUP_ORDER = ['alumni', 'parents', 'poa', 'staff', 'friends'];
const WALL_MAX = 300;

// The donor wall shows the RE Addressee (e.g. "Eric J. Friedman '88", "Joseph Coffey and Eri Nishikawa") when the gift is linked to a donor
// record. A single leading title is dropped ("Mr. John Dorn" -> "John Dorn"); formal couple forms ("Mr. and Mrs. David Krell") are left as RE has them.
const TITLE_ONE = /^(?:Mr|Mrs|Ms|Mx|Miss|Dr|Prof|Rev)\.?\s+(?!and\b)/i;
const cleanAddressee = a => String(a || '').replace(/\s+/g, ' ').trim().replace(TITLE_ONE, '');

// The name the wall would show for one gift: a hand-set display name, else the donor's Addressee, else the name typed on the form.
// `parts.override` is false for the "default" (what it shows without a hand-set name), which the admin gift window offers as the reset.
function giftWallName(g, withOverride = true) {
  if (withOverride && g.display_name && String(g.display_name).trim()) return String(g.display_name).trim();
  const d = g._donor;
  if (d && d.addressee && String(d.addressee).trim()) return cleanAddressee(d.addressee);
  const who = [g.first_name, g.last_name].filter(Boolean).join(' ');
  if (!who) return 'Anonymous';
  const t = giftTags(g).tags;
  const year = g.class_year != null ? g.class_year : d ? d.class_year : null;
  return who + ((t.includes('alumni') || t.includes('alumna')) && year ? ' \u2019' + String(year).slice(-2) : '');
}

// What the public page shows: donors per alumni class and parent grade, per group, and the recent-donor wall.
function buildWall(ppl) {
  const classes = {}, grades = {}, groups = { alumni: 0, parents: 0, poa: 0, staff: 0, friends: 0 };
  const recent = [], seenHousehold = new Set();
  // The wall goes by when a gift arrived here (added_at), not its gift date: an offline gift is dated by RE
  // but should appear where it landed, alongside online gifts. Counting still follows created_at.
  const arrived = g => g.added_at || g.created_at;
  const latest = p => p.gifts.reduce((a, g) => (arrived(g) > arrived(a) ? g : a));
  // Newest first, so a household that gave twice (two spouses, two emails) is listed once, at its latest gift
  const ordered = ppl.slice().sort((a, b) => {
    const t = p => arrived(latest(p));
    return t(a) < t(b) ? 1 : t(a) > t(b) ? -1 : 0;
  });
  for (const p of ordered) {
    const mine = new Set(p.tags.map(t => GROUP_OF[t]).filter(Boolean));
    if (!mine.size) mine.add('friends');
    mine.forEach(g => { groups[g]++; });
    if (p.class_year != null && (p.tags.includes('alumni') || p.tags.includes('alumna'))) classes[p.class_year] = (classes[p.class_year] || 0) + 1;
    if (p.tags.includes('current_parent')) p.grades.forEach(g => { grades[g] = (grades[g] || 0) + 1; });
    const last = latest(p);
    const donor = [...p.gifts].reverse().map(g => g._donor).find(d => d && d.addressee && String(d.addressee).trim());
    const group = GROUP_ORDER.find(g => mine.has(g));
    if (last.anonymous) { recent.push({ name: 'Anonymous', group, at: arrived(last) }); continue; }
    const hand = [...p.gifts].reverse().find(g => g.display_name && String(g.display_name).trim());
    let name;
    if (hand) name = String(hand.display_name).trim();   // set by hand in the admin: shown as typed, and not merged with a household
    else if (donor) {
      if (donor.household_re_id) { if (seenHousehold.has(donor.household_re_id)) continue; seenHousehold.add(donor.household_re_id); }
      name = cleanAddressee(donor.addressee);   // already carries the class year when there is one
    } else {
      const who = [last.first_name, last.last_name].filter(Boolean).join(' ');
      name = !who ? 'Anonymous' : who + (mine.has('alumni') && p.class_year ? ' \u2019' + String(p.class_year).slice(-2) : '');
    }
    recent.push({ name, group, at: arrived(last) });
  }
  recent.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return { total: ppl.length, classes, grades, groups, donors: recent.slice(0, WALL_MAX) };
}

// Progress for the whole campaign and for each challenge. `challenges` need id, kind, target and the rule fields.
function compute(gifts, settings, challenges) {
  const ppl = people(gifts, settings);
  const progress = {
    donors: ppl.length,
    gifts: ppl.reduce((t, p) => t + p.gifts.length, 0),   // every counted gift, however many one person made
    raised: ppl.reduce((t, p) => t + p.gifts.reduce((s, g) => s + Number(g.amount), 0), 0),
  };
  const values = {};
  for (const c of challenges) {
    const lo = c.starts_at ? new Date(c.starts_at).getTime() : -Infinity;
    // A challenge with no end of its own stops at the campaign end, so gifts counted after the close (gifts_count_until) don't move it.
    const end = c.ends_at || settings.ends_at, hi = end ? new Date(end).getTime() : Infinity;
    // Test gifts ignore a challenge's window as well, for the same reason they ignore the campaign's.
    const inWindow = g => g.is_test || (new Date(g.created_at).getTime() >= lo && new Date(g.created_at).getTime() < hi);
    let donors = 0, dollars = 0;
    for (const p of ppl) {
      if (!qualifies(c, p)) continue;
      const mine = p.gifts.filter(inWindow);
      if (!mine.length) continue;
      donors += c.counts_gifts ? mine.length : 1;   // "new gifts" challenges count every gift; the rest count each person once
      dollars += mine.reduce((s, g) => s + Number(g.amount), 0);
    }
    values[c.id] = c.kind === 'match' ? Math.min(Number(c.target), dollars) : donors;
  }
  return { progress, values, wall: buildWall(ppl) };
}

// Gifts are cached briefly so a busy page does not re-read them on every visit; saving or editing a gift clears it.
const TTL_MS = 10 * 1000;
let cache = { at: 0, gifts: null };
function invalidate() { cache = { at: 0, gifts: null }; }
async function cachedGifts(supabase) {
  if (!cache.gifts || Date.now() - cache.at > TTL_MS) cache = { at: Date.now(), gifts: await loadGifts(supabase) };
  return cache.gifts;
}

async function computeProgress(supabase, settings, challenges) {
  return compute(await cachedGifts(supabase), settings, challenges);
}

module.exports = { fetchAll, loadGifts, giftTags, giftWallName, countStatus, compute, computeProgress, invalidate };
