// The "Giving Days has ended" page. Once the campaign's end time (gd_settings.ends_at) has passed, the public page
// becomes a thank-you page: the video, the final totals and a Give button that opens the same gift form.
// Campaign content (challenges, leaderboards, donor wall, FAQ) is left out of the HTML, the same way the pre-launch
// teaser does it (see giving-days-shield.js). The wording, video, title card and thank-you section are edited in the admin
// (Campaign settings > After Giving Days) and stored in gd_settings.ended_page (sql/gd-25). /ended always shows it (preview).

const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  mode: 'auto',   // 'auto': switches on at the end time; 'off': never (the campaign page stays up)
  header_sub: 'Thank you for a wonderful Giving Days',
  video_url: '',   // blank = the campaign video (Campaign settings > Vimeo video link)
  card_image: '/thank-you-card.jpg',
  video_title: 'Thank you from Trinity!',
  video_sub: 'Trinity Giving Days 2026',
  kicker: 'Giving Days · Nov 30 – Dec 4',
  headline: 'Thank you, *Trinity!*',
  show_seal: false,   // the Trinity seal (filled, with a check) above the totals; off by default to keep the panel uncrowded
  show_totals: true,
  count_key: 'donors',   // the big number: 'donors' (people) or 'gifts'
  count_label: 'donors',
  raised_label: 'raised for the Trinity Fund',
  body: 'Giving Days has ended, but you can still support the Trinity Fund anytime this year.',
  button: 'Give to the Trinity Fund →',
  note: 'Gifts made by *December 31, 2026* count toward your 2026 tax deduction. Gifts made by *June 30, 2027* count toward the 2026–2027 Trinity Fund.',
  form_title: 'Make your *Trinity Fund* gift',
  thanks_show: true,
  thanks_heading: 'Five days. One community.',
  thanks_body: 'To every parent, alum, parent of alum, grandparent and friend who gave during Giving Days: thank you. Your gifts support Trinity’s teachers, students and programs every day.',
  stats: [{ value: '{gifts}', label: 'Gifts' }, { value: '{classes}', label: 'Alumni classes represented' }, { value: '', label: '' }],
};
// Longest text the admin may save for each field.
const MAX = { header_sub: 80, video_title: 80, video_sub: 80, kicker: 60, headline: 80, count_label: 30, raised_label: 60, body: 300, button: 40, note: 160, form_title: 60, thanks_heading: 80, thanks_body: 600 };

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// *words* in the admin's text are highlighted (yellow); everything else is plain text.
const rich = (s, tag) => esc(s).replace(/\*([^*]+)\*/g, `<${tag}>$1</${tag}>`);
const SEAL = '<div class="prog-fig"><div class="e-wrap"><div class="d-seal" role="img" aria-label="Trinity seal"><div class="d-empty"></div><div class="d-fill" style="height:100%"></div></div><div class="e-check" aria-hidden="true"><svg viewBox="0 0 20 20"><path d="M4 10.5l4 4 8-9" fill="none" stroke="#02193B" stroke-width="3"/></svg></div></div></div>';
const money = n => '$' + Math.round(Number(n) || 0).toLocaleString('en-US');

// Vimeo link -> { id, h }. Unlisted videos have a second part (vimeo.com/123/abc or ?h=abc) that the player needs.
function vimeo(url) {
  const m = String(url || '').match(/vimeo\.com\/(?:video\/)?(\d+)(?:\/([0-9a-f]+))?(?:[^#]*?[?&]h=([0-9a-f]+))?/i);
  return m ? { id: m[1], h: m[2] || m[3] || '' } : null;
}

// What the admin sends, checked. Returns { value } or { error }.
function clean(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'After Giving Days settings are missing.' };
  const out = {};
  out.mode = b.mode === 'off' ? 'off' : 'auto';
  for (const k of Object.keys(MAX)) {
    const v = String(b[k] == null ? '' : b[k]).trim();
    if (v.length > MAX[k]) return { error: `After Giving Days: "${k.replace(/_/g, ' ')}" is too long (${MAX[k]} characters at most).` };
    out[k] = v;
  }
  for (const k of ['button']) if (!out[k]) return { error: 'After Giving Days: the button needs some text.' };
  out.show_seal = b.show_seal === true || b.show_seal === 'true';
  out.count_key = b.count_key === 'gifts' ? 'gifts' : 'donors';
  out.show_totals = b.show_totals === true || b.show_totals === 'true';
  out.thanks_show = b.thanks_show === true || b.thanks_show === 'true';
  const v = String(b.video_url || '').trim();
  if (v && !vimeo(v)) return { error: 'After Giving Days: the video link must be a Vimeo link, like https://vimeo.com/123456789.' };
  out.video_url = v;
  const img = String(b.card_image || '').trim();
  if (img && !/^(\/[\w\-./]+|https:\/\/\S+)$/.test(img)) return { error: 'After Giving Days: the title card image must be a site path (like /thank-you-card.jpg) or an https:// link.' };
  out.card_image = img;
  const stats = Array.isArray(b.stats) ? b.stats.slice(0, 3) : [];
  out.stats = stats.map(s => ({ value: String((s && s.value) || '').trim().slice(0, 20), label: String((s && s.label) || '').trim().slice(0, 40) }));
  return { value: out };
}

let instance = null;
module.exports = function getEnded(supabase) {
  if (instance) return instance;
  let cached = null, cachedAt = 0;
  // Settings for the ended page, merged over the defaults. Cached for 15 seconds.
  async function config() {
    if (cached && Date.now() - cachedAt < 15000) return cached;
    try {
      let r = await supabase.from('gd_settings').select('ends_at, video_url, ended_page').eq('id', 1).single();
      if (r.error && r.error.code === '42703') r = await supabase.from('gd_settings').select('ends_at, video_url').eq('id', 1).single();   // sql/gd-25 not run yet
      if (r.error) throw r.error;
      const saved = r.data.ended_page && typeof r.data.ended_page === 'object' ? r.data.ended_page : {};
      cached = { ...DEFAULTS, ...saved, ends_at: r.data.ends_at, campaign_video: r.data.video_url || '' };
      cachedAt = Date.now();
    } catch (err) {
      if (!cached) throw err;
      cachedAt = Date.now() - 10000;   // a hiccup: keep the last good settings and look again in about 5 seconds
      console.error('giving-days-ended: using the last known settings:', err.message);
    }
    return cached;
  }

  // The settings if this request should get the ended page, else null. force: /ended (always). A failure to read the
  // settings keeps the normal page (the campaign page is the safe side here: it still takes gifts).
  async function activeFor(req, { force = false } = {}) {
    let c;
    try { c = await config(); } catch (err) { console.error('giving-days-ended:', err.message); return null; }
    if (force) return c;
    if (c.mode === 'off' || !c.ends_at) return null;
    return Date.now() >= new Date(c.ends_at).getTime() ? c : null;
  }
  function forget() { cached = null; }

  const fragment = fs.readFileSync(path.join(__dirname, 'public', 'giving-days-ended.html'), 'utf8').replace(/^<!--[\s\S]*?-->\s*/, '');

  // The full page file turned into the ended page. totals: { donors, gifts, raised } or null (numbers left out).
  function apply(html, c, totals) {
    const fill = s => String(s || '').replace(/\{(donors|gifts|raised|classes)\}/g, (_, k) => !totals ? '' : k === 'raised' ? money(totals.raised) : Number(totals[k] || 0).toLocaleString('en-US'));
    const vid = vimeo(c.video_url) || vimeo(c.campaign_video) || { id: '', h: '' };
    const showTotals = c.show_totals && totals;
    const count = showTotals ? Number(totals[c.count_key === 'gifts' ? 'gifts' : 'donors'] || 0).toLocaleString('en-US') : '';
    const stats = (c.stats || []).map(s => ({ value: fill(s.value), label: s.label })).filter(s => s.value || s.label);
    const body = fragment
      .replace('{{CARD}}', c.card_image ? `style="background-image:url('${esc(c.card_image)}')"` : '')
      .replace('{{VIMEO}}', esc(vid.id)).replace('{{VIMEO_H}}', esc(vid.h))
      .replace('{{VIDEO_LABEL}}', esc(c.video_title || 'video'))
      .replace('{{VIDEO_CAP}}', c.video_title || c.video_sub ? `<div class="video-cap"><b>${esc(c.video_title)}</b>${esc(c.video_sub)}</div>` : '')
      .replace('{{KICKER}}', c.kicker ? `<div class="prog-day"><span>${esc(c.kicker)}</span></div>` : '')
      .replace('{{HEADLINE}}', c.headline ? `<h2 class="e-h">${rich(c.headline, 'em')}</h2>` : '')
      .replace('{{PROG_CLASS}}', c.show_seal ? '' : ' noseal')
      .replace('{{SEAL}}', c.show_seal ? SEAL : '')
      .replace('{{TOTALS}}', !showTotals ? '' : c.show_seal
        ? `<div class="prog-nums"><div class="prog-count">${count} <span>${esc(c.count_label)}</span></div>`
          + `<div class="prog-sub"><b>${money(totals.raised)}</b> ${esc(c.raised_label)}</div></div>`
        : `<div class="e-tot"><div><b>${count}</b><span>${esc(c.count_label)}</span></div>`
          + `<div><b>${money(totals.raised)}</b><span>${esc(c.raised_label)}</span></div></div>`)
      .replace('{{BODY}}', c.body ? `<p class="e-copy">${rich(c.body, 'b')}</p>` : '')
      .replace('{{BUTTON}}', esc(c.button))
      .replace('{{NOTE}}', c.note ? `<p class="e-note">${rich(c.note, 'b')}</p>` : '')
      .replace('{{THANKS}}', c.thanks_show && (c.thanks_heading || c.thanks_body || stats.length) ? `<section class="e-thanks" aria-label="Thank you">`
        + (c.thanks_heading ? `<h2>${rich(c.thanks_heading, 'em')}</h2>` : '') + (c.thanks_body ? `<p>${rich(c.thanks_body, 'b')}</p>` : '')
        + (stats.length ? `<div class="e-stats">${stats.map(s => `<div>${esc(s.value)}<span>${esc(s.label)}</span></div>`).join('')}</div>` : '') + '</section>' : '');
    const title = 'Give to the Trinity Fund · Trinity School';
    const desc = 'Thank you for a wonderful Trinity Giving Days. You can still support the Trinity Fund anytime this year.';
    return html
      .replace(/<!--SHIELD:BODY-->[\s\S]*?<!--\/SHIELD:BODY-->/, () => body)
      .replace(/\/\*SHIELD:CUT\*\/[\s\S]*?\/\*\/SHIELD:CUT\*\//, 'const C = [];')
      .replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`)
      .replace(/(<meta property="og:title" content=")[^"]*/, `$1${title}`)
      .replace(/(<meta (?:name="description"|property="og:description") content=")[^"]*/g, `$1${desc}`)
      .replace(/<div class="wordmark-sub">[^<]*<\/div>/, () => `<div class="wordmark-sub">${esc(c.header_sub)}</div>`)
      .replace(/<h1 class="sr-only">[^<]*<\/h1>/, '<h1 class="sr-only">Trinity Giving Days: thank you. Give to the Trinity Fund.</h1>')
      // The gift form: year-round wording instead of Giving Days.
      .replace(/(<div class="gm-title" id="gm-title">)[\s\S]*?(<\/div>)/, (_, a, b) => a + rich(c.form_title || DEFAULTS.form_title, 'em') + b)
      .replace(/Pledges count toward Giving Days challenges! To make a Trinity Fund pledge, please contact the Advancement Office directly before December 4\./g, 'To make a Trinity Fund pledge, please contact the Advancement Office directly.')
      .replace('>Back to Giving Days<', '>Close<')
      .replace(/to Trinity Giving Days\.\\n\\n/g, 'to the Trinity Fund.\\n\\n')
      .replace(/'My Trinity Giving Days Pledge'/g, "'My Trinity Fund Pledge'")
      .replace('Thank you for being a part of Giving Days, ${first}!', 'Thank you for supporting the Trinity Fund, ${first}!');
  }

  instance = { activeFor, apply, config, forget };
  return instance;
};
module.exports.clean = clean;
module.exports.DEFAULTS = DEFAULTS;
module.exports.vimeo = vimeo;
