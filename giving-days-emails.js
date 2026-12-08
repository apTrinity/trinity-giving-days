// Giving Days emails: the donor's confirmation/receipt and the staff notification, sent when a gift is saved.
// Sent through Resend from trinityfund@trinityschoolnyc.org (replies go to the same address).
//
// TEST gifts (made in Blackbaud's test mode) never reach donors or the staff list: both emails go only to
// GD_TEST_EMAIL (default: Andrew) with a [TEST] label, so nobody gets a "thank you" for a gift that charged nothing.
// Env: RESEND_API_KEY (required), GD_TEST_EMAIL, GD_STAFF_EMAILS (comma-separated; overrides the default list).

const { Resend } = require('resend');

const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const FROM = 'Trinity Fund <trinityfund@trinityschoolnyc.org>';
const REPLY_TO = 'trinityfund@trinityschoolnyc.org';
const SITE = 'https://giving.trinityschoolnyc.org';
const RE_RECORD_URL = id => `https://app.blackbaud.com/constituent/records/${encodeURIComponent(id)}?envid=p-De4NWbbqzUeno2SrGlrLIQ&svcid=renxt`;

const DEFAULT_STAFF = [
  'abigail.bedrick@trinityschoolnyc.org',
  'andrew.peterson@trinityschoolnyc.org',
  'frances.shafer@trinityschoolnyc.org',
  'migdalia.villanueva@trinityschoolnyc.org',
  'elizabeth.oswald@trinityschoolnyc.org',
  'philip.bien@trinityschoolnyc.org',
  'isabel.wheeler@trinityschoolnyc.org',
];
const staffList = () => (process.env.GD_STAFF_EMAILS ? process.env.GD_STAFF_EMAILS.split(',').map(s => s.trim()).filter(Boolean) : DEFAULT_STAFF);
const testAddress = () => process.env.GD_TEST_EMAIL || 'andrew.peterson@trinityschoolnyc.org';

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const when = d => new Date(d || Date.now()).toLocaleString('en-US', { month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York', timeZoneName: 'short' });

// The Trinity Fund (fiscal) year of a gift, by its New York date: July 1 – June 30, e.g. "2026–2027".
function fundYear(d) {
  const [y, m] = new Date(d || Date.now()).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).split('-').map(Number);
  return m >= 7 ? `${y}–${y + 1}` : `${y - 1}–${y}`;
}

const TAG_LABEL = { alumni: 'Alumni', current_parent: 'Current parent', parent_of_alumni: 'Parent of alumni', faculty: 'Faculty / staff', grandparent: 'Grandparent', friend: 'Friend of Trinity', new_family: 'New family', alumna: 'Alumna' };
function connections(g) {
  const out = [];
  for (const t of g.declared_tags || []) {
    if (t === 'alumni') out.push(g.class_year ? `Alumni, Class of ${g.class_year}` : 'Alumni');
    else if (t === 'current_parent') out.push((g.grades || []).length ? `Current parent, grade${g.grades.length > 1 ? 's' : ''} ${g.grades.join(', ')}` : 'Current parent');
    else if (TAG_LABEL[t]) out.push(TAG_LABEL[t]);
  }
  return out;
}

// ── Personalization ──────────────────────────────────────────────────────────
// The audience text (reunion alumni, senior parents, ...) is the same text the admin edits for the gift form.
const fillText = (t, { first_name, class_year, ly }) => {
  const out = String(t || '').replace(/\{\{\s*(first_name|class_year|ly_gift)\s*\}\}/g, (m, k) =>
    k === 'first_name' ? first_name || '' : k === 'class_year' ? class_year || '' : ly ? '$' + Math.round(ly).toLocaleString('en-US') : '')
    .replace(/^\s*[,;:]\s*/, '').replace(/[ \t]+([,.;:])/g, '$1').replace(/[ \t]{2,}/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return out.charAt(0).toUpperCase() + out.slice(1);
};

// What this donor's gift did: their audience text, the challenges they count toward (with progress), and where their
// class or grade stands. Before the campaign opens none of the campaign numbers are shown (the public page is hidden too).
// deps: { campaign, audiences, audienceFor, qualifies }; profile: { first_name, tags, grades, class_year, ly }.
function buildPersonalization(gift, profile, deps) {
  const out = { audience: null, challenges: [], standing: [] };
  const { campaign, audiences, audienceFor, qualifies } = deps || {};
  if (audiences && audienceFor && qualifies) {
    const a = audienceFor(audiences, profile, qualifies);
    if (a) out.audience = { heading: fillText(a.heading, profile), body: fillText(a.body, profile) };
  }
  if (!campaign || !campaign.settings || Date.now() < new Date(campaign.settings.starts_at).getTime()) return out;
  if (gift.after_campaign) return out;   // after Giving Days: late gifts don't count toward challenges or class/grade totals
  const at = new Date(gift.created_at || Date.now()).getTime();
  for (const c of campaign.challenges || []) {
    if (!qualifies(c, profile)) continue;
    const lo = c.starts_at ? new Date(c.starts_at).getTime() : -Infinity, hi = c.ends_at ? new Date(c.ends_at).getTime() : Infinity;
    if (at < lo || at >= hi) continue;
    const cur = Number(c.current_value), target = Number(c.target), match = c.kind === 'match', done = !match && cur >= target;
    out.challenges.push({
      name: c.name, match, done, pct: Math.max(2, Math.min(100, Math.round(cur / target * 100))),
      prize: match ? target : Number(c.prize || 0),
      line: match ? `${money(cur).replace('.00', '')} of ${money(target).replace('.00', '')} matched`
        : done ? (Number(c.prize) ? `Unlocked! ${money(c.prize).replace('.00', '')} for the Trinity Fund` : `Goal met: ${target} of ${target} ${c.unit || 'donors'}!`)
        : `${cur} of ${target} ${c.unit || 'donors'} · ${target - cur} to go`,
    });
  }
  const wall = campaign.wall || {}, isAlum = (profile.tags || []).some(t => t === 'alumni' || t === 'alumna');
  const classes = wall.classes || {};
  if (isAlum && profile.class_year && classes[profile.class_year]) {
    const n = classes[profile.class_year], rank = 1 + Object.values(classes).filter(v => v > n).length;
    out.standing.push(`Class of ${profile.class_year}: ${n} donor${n === 1 ? '' : 's'} so far, #${rank} among classes`);
  }
  if ((profile.tags || []).includes('current_parent')) {
    for (const gr of profile.grades || []) {
      const n = (wall.grades || {})[gr];
      if (n) out.standing.push(`${gr === 'K' ? 'Kindergarten' : 'Grade ' + gr} parents: ${n} donor${n === 1 ? '' : 's'} so far`);
    }
  }
  return out;
}

const audienceCard = a => !a || (!a.heading && !a.body) ? '' : `
    <div style="margin:4px 0 20px;background-color:#EEF1F6;border-top:4px solid #FCB104;padding:16px 22px 14px;">
      ${a.heading ? `<p style="margin:0 0 6px;font-size:17px;font-weight:bold;color:#02193B;">${esc(a.heading)}</p>` : ''}
      ${a.body ? a.body.split(/\n{2,}/).map((para, i, all) => `<p style="margin:0 0 ${i === all.length - 1 ? 0 : 10}px;font-size:15px;line-height:1.65;color:#333;">${esc(para).replace(/\n/g, '<br>')}</p>`).join('') : ''}
    </div>`;

const impactCard = p => {
  const ch = p.challenges || [], st = p.standing || [];
  if (!ch.length && !st.length) return '';
  const rows = ch.map(c => `
        <div style="margin:0 0 14px;">
          <div style="font-size:15px;font-weight:bold;color:#02193B;">${esc(c.name)}${c.prize && !c.done ? ` <span style="font-weight:normal;color:#787878;font-size:13px;">&middot; ${money(c.prize).replace('.00', '')} ${c.match ? 'match' : 'bonus'}</span>` : ''}</div>
          <table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;margin:6px 0 4px;"><tr>
            <td style="height:8px;background-color:#FCB104;width:${c.pct}%;font-size:0;line-height:0;">&nbsp;</td>
            <td style="height:8px;background-color:#E4E2DC;font-size:0;line-height:0;">&nbsp;</td></tr></table>
          <div style="font-family:Arial,sans-serif;font-size:12px;${c.done ? 'font-weight:bold;color:#02193B;' : 'color:#555;'}">${esc(c.line)}</div>
        </div>`).join('');
  const standing = st.length ? `<div style="font-family:Arial,sans-serif;font-size:13px;color:#02193B;line-height:1.7;${ch.length ? 'border-top:1px solid #E4E2DC;padding-top:10px;' : ''}">${st.map(x => '&#9679; ' + esc(x)).join('<br>')}</div>` : '';
  return `
    <div style="margin:4px 0 22px;background-color:#ffffff;border:1px solid #E4E2DC;border-top:4px solid #FCB104;padding:16px 22px 14px;">
      <div style="font-family:Arial,sans-serif;font-size:11px;font-weight:bold;letter-spacing:.14em;text-transform:uppercase;color:#02193B;padding-bottom:10px;">${ch.length ? 'Your gift counts toward' : 'Where your community stands'}</div>
      ${rows}${standing}
    </div>`;
};

// The receipt's monthly-gift card. Only when the monthly gift was really set up (we hold the donor's saved card); the date is the next payment.
function monthlyReceiptBlock(g) {
  const r = g.recurring;
  if (!r || !r.start_date || ['no_token', 'error'].includes(r.status)) return '';
  const next = dateOnly(r.start_date);
  return `<div style="padding:0 32px 22px;background-color:#ffffff;"><div style="background-color:#F4F2ED;border-top:4px solid #FCB104;padding:18px 22px 20px;">
    <p style="margin:0 0 6px;font-size:17px;font-weight:bold;color:#02193B;">Your monthly gift</p>
    <p style="margin:0;font-size:14px;line-height:1.6;color:#444;">Today's payment was your first. Your next gift of <strong style="color:#02193B;">${money(g.amount)}</strong> will be charged on <strong style="color:#02193B;">${esc(next)}</strong>, and on the same day each month after that until you cancel. To change or cancel your monthly gift at any time, write to <a href="mailto:trinityfund@trinityschoolnyc.org" style="color:#02193B;">trinityfund@trinityschoolnyc.org</a> or call (212) 932-6860.</p>
  </div></div>`;
}

// ── Donor confirmation ───────────────────────────────────────────────────────
// Mirrors the Giving Days page: navy header with the seal and wordmark, white main area with the logo and a
// yellow-highlighted headline, white cards with yellow top edges, yellow button, navy footer with a yellow top edge.
// Email-safe: tables/inline styles, Georgia standing in for the page's Lora, images served from the site.
function renderConfirmation(g, p) {
  p = p || {};
  const amount = money(g.amount), first = esc(g.first_name || 'friend');
  const after = !!g.after_campaign;   // after Giving Days: Trinity Fund wording
  // A monthly gift that was really set up counts at its yearly total (the gift form does the same)
  const rc = g.recurring, monthlySet = !!(rc && rc.start_date && !['no_token', 'error'].includes(rc.status));
  const society = Number(g.amount) * (monthlySet ? 12 : 1) >= 1709
    ? `<p style="margin:0 0 16px;color:#444;">Gifts of $1,709 or more are recognized in the <strong style="color:#02193B;">1709 Society</strong>, and we are delighted to have you among its members.</p>` : '';
  const test = g.is_test
    ? `<div style="background-color:#FCB104;color:#02193B;font-family:Arial,sans-serif;font-size:13px;font-weight:bold;text-align:center;padding:10px 16px;">TEST GIFT. This is a test of the gift confirmation email. Nothing was charged.</div>` : '';
  const matchUrl = 'https://www.trinityschoolnyc.org/support-trinity/matching-gifts';
  const matchCard = g.employer_match
    ? `<div style="background-color:#F4F2ED;border-top:4px solid #FCB104;padding:20px 24px 22px;">
      <p style="margin:0 0 6px;font-size:17px;font-weight:bold;color:#02193B;">Thank you for noting your employer match.</p>
      <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#444;">You let us know that ${g.employer ? `<strong style="color:#02193B;">${esc(g.employer)}</strong>` : 'your employer'} matches gifts, and we are grateful. To complete the match, most employers ask donors to submit a short request. Our matching gifts page explains the steps.</p>
      <a href="${matchUrl}" style="display:inline-block;background-color:#02193B;color:#ffffff;font-family:Arial,sans-serif;font-size:13px;font-weight:bold;letter-spacing:.12em;text-transform:uppercase;padding:14px 26px;text-decoration:none;">How to complete your match &rarr;</a>
    </div>`
    : `<div style="background-color:#F4F2ED;border-top:4px solid #FCB104;padding:20px 24px 24px;">
      <p style="margin:0 0 6px;font-size:17px;font-weight:bold;color:#02193B;">Double your impact with a matching gift.</p>
      <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#444;">Many companies match employee donations to schools like Trinity, so your gift could be worth twice as much at no extra cost to you.</p>
      <a href="${matchUrl}" style="display:inline-block;background-color:#FCB104;color:#02193B;font-family:Arial,sans-serif;font-size:13px;font-weight:bold;letter-spacing:.12em;text-transform:uppercase;padding:14px 26px;text-decoration:none;">Check if your employer matches &rarr;</a>
    </div>`;
  const td = (k, v, bold) => `<tr><td style="padding:9px 18px 9px 0;border-top:1px solid #E4E2DC;color:#787878;font-size:13px;font-family:Arial,sans-serif;">${k}</td><td style="padding:9px 0;border-top:1px solid #E4E2DC;color:#02193B;font-size:14px;${bold ? 'font-weight:bold;' : ''}">${v}</td></tr>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only"></head>
<body style="margin:0;padding:0;background-color:#f0ede8;">
<div style="max-width:600px;margin:0 auto;font-family:Georgia,'Times New Roman',serif;color:#222;background-color:#ffffff;">
  ${test}
  <!-- Header: the page's navy bar with the seal and wordmark -->
  <div style="background-color:#02193B;border-bottom:3px solid #FCB104;padding:12px 24px;">
    <table cellpadding="0" cellspacing="0" align="center" style="border-collapse:collapse;"><tr>
      <td style="padding-right:12px;vertical-align:middle;"><img src="${SITE}/seal-reverse.png" alt="" width="32" height="34" style="display:block;"></td>
      <td style="vertical-align:middle;text-align:left;line-height:1.2;">
        <div style="font-family:Georgia,'Times New Roman',serif;font-size:${after ? 25 : 19}px;font-weight:bold;color:#ffffff;">Trinity <em style="color:#FCB104;">${after ? 'Fund' : 'Giving Days'}</em></div>
        ${after ? '' : `<div style="font-family:Arial,sans-serif;font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:#ffffff;margin-top:3px;">November 30 &ndash; December 4, 2026</div>`}
      </td>
    </tr></table>
  </div>
  <!-- Main (white) -->
  <div style="background-color:#ffffff;padding:30px 32px 6px;text-align:center;">
    ${after ? '' : `<img src="${SITE}/giving-days-email-logo.png" alt="Trinity School Giving Days" width="280" style="display:inline-block;max-width:100%;height:auto;">`}
    <h1 style="margin:${after ? 4 : 22}px 0 0;font-family:Georgia,'Times New Roman',serif;font-size:30px;line-height:1.25;font-weight:bold;color:#02193B;">Thank you, <span style="border-bottom:5px solid #FCB104;">${first}</span>.</h1>
  </div>
  <div style="padding:18px 32px 6px;font-size:16px;line-height:1.7;background-color:#ffffff;">
    ${after ? `
      <p style="margin:0 0 16px;color:#444;">Thank you for your gift of <strong style="color:#02193B;">${amount}</strong> to the ${fundYear(g.created_at)} Trinity Fund. Your generosity means a great deal to our school and helps us continue to provide the very best education for our students.</p>
      ${society}
      ${audienceCard(p.audience)}
      <p style="margin:0 0 16px;color:#444;">Should you have any questions or need assistance regarding your gift, please don't hesitate to contact us at <a href="mailto:trinityfund@trinityschoolnyc.org" style="color:#02193B;">trinityfund@trinityschoolnyc.org</a>.</p>
      <p style="margin:0 0 16px;color:#444;">Again, thank you so much for your support.</p>
      <p style="margin:0 0 4px;color:#444;">Gratefully,</p>
      <p style="margin:0 0 26px;color:#02193B;font-weight:bold;">Oz, Francie, Abigail, Li-An, Migdalia, Philip, Sarah and Andrew<br><span style="font-weight:normal;color:#787878;">Trinity School Advancement Office</span></p>
    ` : `
    <p style="margin:0 0 16px;color:#444;">Thank you for your gift of <strong style="color:#02193B;">${amount}</strong> to the Trinity Fund${after ? '' : ' during Trinity Giving Days'}. Every gift, at every level, supports Trinity students and teachers, and your support means a great deal to our whole community.</p>
    ${society}
    ${audienceCard(p.audience)}${impactCard(p)}
    ${after ? '' : `<p style="margin:0 0 16px;color:#444;">Giving Days run from November 30 to December 4. Follow along as our community comes together at <a href="${SITE}" style="color:#02193B;font-weight:bold;">giving.trinityschoolnyc.org</a>.</p>`}
    <p style="margin:0 0 16px;color:#444;">If you have any questions about your gift, please write to us at <a href="mailto:trinityfund@trinityschoolnyc.org" style="color:#02193B;">trinityfund@trinityschoolnyc.org</a>.</p>
    <p style="margin:0 0 4px;color:#444;">With gratitude,</p>
    <p style="margin:0 0 26px;color:#02193B;font-weight:bold;">Oz, Francie, Abigail, Li-An, Philip, Andrew, Migdalia, Sarah, and Isabel<br><span style="font-weight:normal;color:#787878;">Trinity School Advancement Office</span></p>
    `}
  </div>
  <!-- Gift card: white with a yellow top edge, like the page's cards -->
  <div style="padding:0 32px 22px;background-color:#ffffff;">
    <div style="background-color:#ffffff;border:1px solid #E4E2DC;border-top:4px solid #FCB104;padding:16px 22px 12px;">
      <div style="font-family:Arial,sans-serif;font-size:11px;font-weight:bold;letter-spacing:.14em;text-transform:uppercase;color:#02193B;padding-bottom:8px;">Your gift</div>
      <table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;">
        ${td('Amount', amount, true)}
        ${td('Fund', 'Trinity Fund')}
        ${g.tribute_name ? td({ honor: 'In honor of', memory: 'In memory of', support: 'In support of' }[g.tribute_type] || 'Tribute', esc(g.tribute_name)) : ''}
        ${td('Date', esc(when(g.created_at)))}
        ${td('Transaction ID', esc(g.transaction_id))}
      </table>
    </div>
  </div>
  ${monthlyReceiptBlock(g)}
  <!-- Matching gifts: warm-gray card, yellow top edge. Donors who said their employer matches get an acknowledgement instead of the prompt. -->
  <div style="padding:0 32px 34px;background-color:#ffffff;">
    ${matchCard}
  </div>
  <!-- Footer: navy with a yellow top edge, seal and address like the page -->
  <div style="background-color:#02193B;border-top:4px solid #FCB104;padding:24px 32px 26px;text-align:center;font-family:Arial,sans-serif;">
    <img src="${SITE}/seal-reverse.png" alt="" width="38" height="40" style="display:inline-block;">
    <p style="margin:10px 0 4px;font-family:Georgia,'Times New Roman',serif;font-size:15px;font-weight:bold;color:#ffffff;">Trinity School</p>
    <p style="margin:0 0 14px;font-size:12px;color:#ffffff;">139 West 91st Street &middot; New York, NY 10024</p>
    <p style="margin:0;font-size:11px;color:#ffffff;line-height:1.7;">You received this email because you made a gift to the Trinity Fund.<br>Questions? <a href="mailto:trinityfund@trinityschoolnyc.org" style="color:#FCB104;">trinityfund@trinityschoolnyc.org</a> &middot; (212) 932-6860</p>
  </div>
</div>
</body></html>`;
}

const dateOnly = ymd => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });   // 2027-01-07 -> January 7, 2027
// What staff should know about a monthly gift (giving-days-recurring.js): the first payment is this gift; the rest still has to be set up in RE.
function monthlyStaffText(r, amount) {
  const next = r.start_date ? ', next payment ' + dateOnly(r.start_date) : '';
  const text = {
    ready: 'Yes' + next + '. Ready: open the admin Monthly tab and create it in RE.',
    needs_review: 'Yes' + next + '. Needs the donor\'s RE ID: open the admin Monthly tab, enter it, and create it in RE.',
    creating: 'Yes' + next + '. Being created in RE now.',
    created: 'Yes' + next + '. Created in RE automatically.',
    check_in_re: 'Yes' + next + '. Check RE before trying again (admin Monthly tab).',
    failed: 'Yes' + next + '. Could not be created in RE yet (admin Monthly tab).',
    no_token: 'Chosen, but Blackbaud returned NO saved card. Contact the donor: only this first payment was taken.',
    test: 'Yes (test gift: nothing to set up).',
    error: 'Chosen, but the monthly part could NOT be saved. Contact the donor: only this first payment was taken.',
  }[r.status] || 'Yes';
  return esc(text);
}

// The mailing address a donor typed on the Trinity Fund page's form, as plain lines ("" when none).
function mailingAddress(g) {
  const cityLine = [[g.city, g.state].filter(Boolean).join(', '), g.zip].filter(Boolean).join(' ');
  return [g.address, cityLine, g.country && !/^united states$/i.test(g.country) ? g.country : ''].filter(Boolean).join('\n');
}

// ── Staff notification ───────────────────────────────────────────────────────
function renderStaff(g, donor) {
  const row = (k, v, strong) => `<tr style="border-bottom:1px solid #eee;"><td style="color:#666;width:140px;">${k}</td><td style="color:#222;">${strong ? '<strong>' + v + '</strong>' : v}</td></tr>`;
  const conn = connections(g);
  const known = donor && donor.re_id
    ? `Yes: <a href="${RE_RECORD_URL(donor.re_id)}" style="color:#02193B;">open in Raiser's Edge (${esc(donor.re_id)})</a>` : (g.donor_id ? 'Yes (record linked)' : 'No match found');
  return `<div style="max-width:560px;margin:0 auto;font-family:Arial,sans-serif;font-size:14px;color:#222;background-color:#ffffff;">
  <div style="background-color:#02193B;color:#ffffff;padding:16px 24px;border-bottom:3px solid #FCB104;"><strong style="font-size:16px;color:#ffffff;">New gift: ${g.after_campaign ? 'Trinity Fund (after Giving Days)' : 'Giving Days 2026'}${g.is_test ? ' (TEST)' : ''}</strong></div>
  <div style="padding:20px 24px;"><table cellpadding="7" style="border-collapse:collapse;width:100%;">
    ${row('Donor', esc((g.first_name || '') + ' ' + (g.last_name || '')), true)}
    ${row('Email', esc(g.email || '—'))}
    ${row('Amount', esc(money(g.amount)), true)}
    ${row('Connections', conn.length ? esc(conn.join('; ')) : '—')}
    ${row('In our records', known)}
    ${row('Employer match', g.employer_match ? 'Yes' + (g.employer ? ': ' + esc(g.employer) : ' (employer not named)') + ' — follow up on a matching gift request' : 'No')}
    ${row('Anonymous', g.anonymous ? 'Yes, list as anonymous' : 'No')}
    ${g.tribute_name ? row('Tribute', esc({ honor: 'In honor of', memory: 'In memory of', support: 'In support of' }[g.tribute_type] || 'Tribute') + ' ' + esc(g.tribute_name), true) : ''}
    ${g.comments ? row('Comments', esc(g.comments).replace(/\n/g, '<br>')) : ''}
    ${mailingAddress(g) ? row('Mailing address', esc(mailingAddress(g)).replace(/\n/g, '<br>')) : ''}
    ${g.channel ? row('Made on', 'The Trinity Fund page (trinityschoolnyc.org)') : ''}
    ${g.recurring ? row('Monthly gift', monthlyStaffText(g.recurring, g.amount), true) : ''}
    ${row('Mode', g.is_test ? 'TEST (nothing charged)' : 'Live')}
    ${row('Date', esc(when(g.created_at)))}
    ${row('Transaction ID', esc(g.transaction_id))}
  </table></div></div>`;
}

// ── Sending ──────────────────────────────────────────────────────────────────
// Donors' addresses are masked in the logs (a***@gmail.com); staff and system mail show the real address (they are our own).
const maskEmail = e => String(e).replace(/^(.).*(@.*)$/, '$1***$2');

async function send(opts, label) {
  if (!resend) { console.warn(`[GD email] ${label}: RESEND_API_KEY is not set, nothing sent.`); return false; }
  try {
    const { error } = await resend.emails.send({ from: FROM, replyTo: REPLY_TO, ...opts });
    if (error) { console.error(`[GD email] ${label} failed:`, error); return false; }
    const shown = Array.isArray(opts.to) ? opts.to : [opts.to];
    console.log(`[GD email] ${label} sent to ${(String(label).startsWith('confirmation') ? shown.map(maskEmail) : shown).join(', ')}`);
    return true;
  } catch (err) { console.error(`[GD email] ${label} failed:`, err.message || err); return false; }
}

// Both emails for a saved gift. Never throws: the donor's payment is already captured.
async function sendGiftEmails(gift, donor, personal) {
  const test = !!gift.is_test, tag = test ? '[TEST] ' : '';
  const confirmation = gift.email || test
    ? await send({
        to: test ? testAddress() : gift.email,
        subject: tag + 'Thank you for your gift to the Trinity Fund',
        html: renderConfirmation(gift, personal),
      }, 'confirmation')
    : false;
  const staff = await send({
    to: test ? testAddress() : staffList(),
    subject: `[${gift.after_campaign ? 'Trinity Fund' : 'Giving Days'}${test ? ' TEST' : ''}] ${money(gift.amount)} — ${gift.first_name || ''} ${gift.last_name || ''}`.trim(),
    html: renderStaff(gift, donor),
  }, 'staff notification');
  return { confirmation, staff };
}

// The payment was captured but the gift could not be saved: confirm to the donor and tell staff to enter it by hand.
async function sendUnrecordedGiftAlert(gift) {
  const test = !!gift.is_test;
  if (test || gift.email) {
    await send({
      to: test ? testAddress() : gift.email,
      subject: (test ? '[TEST] ' : '') + 'Thank you for your gift to the Trinity Fund',
      html: renderConfirmation(gift),
    }, 'confirmation (unrecorded gift)');
  }
  return send({
    to: testAddress(), // a system failure: developer only, never staff
    subject: `[Giving Days${test ? ' TEST' : ''}] ACTION NEEDED: gift captured but not saved — ${money(gift.amount)}`,
    html: `<div style="font-family:Arial,sans-serif;font-size:14px;max-width:560px;"><p><strong>A payment was captured but could not be saved to the database.</strong> Please add it by hand (Giving Days admin, or the BBMS transaction below).</p>
      <pre style="background:#f6f6f6;padding:12px;white-space:pre-wrap;">${esc(JSON.stringify({ transaction_id: gift.transaction_id, amount: gift.amount, first_name: gift.first_name, last_name: gift.last_name, email: gift.email, anonymous: gift.anonymous, declared_tags: gift.declared_tags, grades: gift.grades, class_year: gift.class_year, address: gift.address, city: gift.city, state: gift.state, zip: gift.zip, country: gift.country, comments: gift.comments, tribute_type: gift.tribute_type, tribute_name: gift.tribute_name, employer_match: gift.employer_match, employer: gift.employer, channel: gift.channel }, null, 2))}</pre></div>`,
  }, 'unrecorded-gift alert');
}

// Offline (RE) gifts whose donor is not on the Giving Days constituent list, so they could not be recorded. Developer only (not the staff list).
async function sendOfflineUnmatchedAlert(list) {
  const rows = list.map(g => `<tr><td style="padding:4px 10px">${esc(g.name || '(name not in query)')}</td><td style="padding:4px 10px">RE ${esc(g.re_id || '?')}</td><td style="padding:4px 10px">${money(g.amount)}</td><td style="padding:4px 10px">${esc(g.date || '')}</td></tr>`).join('');
  return send({
    to: testAddress(),
    subject: `[Giving Days] ${list.length} offline gift${list.length === 1 ? '' : 's'} from RE could not be matched to a donor`,
    html: `<div style="font-family:Arial,sans-serif;font-size:14px;max-width:600px;"><p><strong>These gifts came from the Raiser's Edge offline gift query, but the donor is not on the Giving Days constituent list, so they are NOT counted yet.</strong> Add or sync the constituent, and the gift is picked up automatically on the next run (within 30 minutes).</p>
      <table style="border-collapse:collapse;font-size:13px">${rows}</table></div>`,
  }, 'offline unmatched alert');
}

// A problem staff or the developer must act on (the payment system is refusing, the Blackbaud login failed). At most one
// email per kind per hour, so a failure that repeats on every gift does not flood anyone. System alerts go ONLY to the
// developer (GD_TEST_EMAIL, default Andrew), never to staff. The `to` argument is kept for old callers and ignored.
const lastAlert = {};
async function sendSystemAlert(subject, html, kind, to) {
  if (Date.now() - (lastAlert[kind] || 0) < 60 * 60 * 1000) return false;
  lastAlert[kind] = Date.now();
  return send({
    to: testAddress(),
    subject: `[Giving Days] ACTION NEEDED: ${subject}`,
    html: `<div style="font-family:Arial,sans-serif;font-size:14px;max-width:560px;">${html}</div>`,
  }, 'system alert: ' + kind);
}

module.exports = { sendSystemAlert, sendOfflineUnmatchedAlert, sendGiftEmails, sendUnrecordedGiftAlert, buildPersonalization, renderConfirmation, renderStaff };
