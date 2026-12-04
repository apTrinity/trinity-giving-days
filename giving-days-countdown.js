// ─────────────────────────────────────────────────────────────────────────────
// Giving Days countdown clock for emails: GET /countdown.gif
//   Draws an animated GIF that ticks down one second per frame for the next minute, to the end time.
//   In Mailchimp it is just an image:  <img src="https://giving.trinityschoolnyc.org/countdown.gif" ...>
//   Design it with the companion editor (countdown-editor.html), which builds the address for you.
//
//   Options (all optional, all in the address after the ?):
//     end=2026-12-05T05:00:00Z   end time in UTC (default: GD_COUNTDOWN_END on Render, else midnight ET Fri Dec 4, 2026)
//     theme=navy|light|fall|gold starting colours (default navy)
//     bg, box, top, rule, label, num, small, note   a 6-digit colour each, no #, e.g. bg=02193B
//     title=Giving Days end in   the small heading above the boxes
//     note=...                   the line under the boxes (note= with nothing after it hides the line)
//     done=Giving Days has ended heading shown once the time is up
//     units=Days,Hours,Minutes,Seconds   the four labels
//     days=0                     hide the Days box (three boxes only)
//     boxes=0                    no box fills, just numbers and labels
//     font=sans                  Open Sans numbers instead of Lora
//     w=600                      display width: 400, 500 or 600 (the picture is drawn at 2x for sharpness)
//     anim=0                     a still picture instead of a ticking one
//
//   Notes: an email app may keep (cache) the picture, so the clock can show the time as of when the email was delivered.
//   The GIF is cached on the server for 15 seconds so a big send does not redraw it for every open.
// ─────────────────────────────────────────────────────────────────────────────
const path = require('path');
const { createCanvas, GlobalFonts } = require('@napi-rs/canvas');
const { GIFEncoder, quantize, applyPalette } = require('gifenc');

const DEFAULT_END = '2026-12-05T05:00:00Z';   // midnight at the end of Fri Dec 4, 2026 (New York, EST)
const FRAMES = 60;                            // one per second
const S = 2;                                  // drawn at 2x so it is sharp on phones
const BASE_W = 600, BASE_H = 220;

let fontsOk = false;
function loadFonts() {
  if (fontsOk) return;
  const dir = path.join(__dirname, 'public', 'fonts');
  GlobalFonts.registerFromPath(path.join(dir, 'lora-normal-latin.woff2'), 'Lora');
  GlobalFonts.registerFromPath(path.join(dir, 'open-sans-normal-latin.woff2'), 'Open Sans');
  fontsOk = true;
}

const THEMES = {
  navy:  { bg: '02193B', rule: 'FCB104', label: 'FCB104', box: '0B2A55', top: 'FCB104', num: 'FFFFFF', small: 'D7DEEA', note: 'D7DEEA' },
  light: { bg: 'FAFAF7', rule: 'FCB104', label: '8A6A00', box: 'FFFFFF', top: 'FCB104', num: '02193B', small: '666666', note: '666666' },
  fall:  { bg: 'F0CE9C', rule: 'F27E22', label: '02193B', box: 'FBF1DF', top: 'F27E22', num: '02193B', small: '5A4300', note: '02193B' },
  gold:  { bg: 'FCB104', rule: '02193B', label: '02193B', box: '02193B', top: 'FFFFFF', num: 'FFFFFF', small: 'FCB104', note: '02193B' },
};
const COLOR_KEYS = ['bg', 'rule', 'label', 'box', 'top', 'num', 'small', 'note'];

const clean = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max) : '');
const hex = v => (typeof v === 'string' && /^[0-9a-f]{6}$/i.test(v) ? v.toUpperCase() : null);

function parseEnd(q) {
  const raw = (typeof q === 'string' && q) || process.env.GD_COUNTDOWN_END || DEFAULT_END;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : Date.parse(DEFAULT_END);
}

function parseOptions(q) {
  q = q || {};
  const theme = THEMES[q.theme] ? q.theme : 'navy';
  const colors = Object.assign({}, THEMES[theme]);
  COLOR_KEYS.forEach(k => { const h = hex(q[k]); if (h) colors[k] = h; });
  const units = typeof q.units === 'string' ? q.units.split(',').map(u => clean(u, 12)) : [];
  const w = [400, 500, 600].includes(parseInt(q.w, 10)) ? parseInt(q.w, 10) : 600;
  return {
    endMs: parseEnd(q.end),
    colors,
    title: 'title' in q ? clean(q.title, 40) : 'GIVING DAYS END IN',
    note: 'note' in q ? clean(q.note, 60) : null,          // null = automatic "Ends at midnight, ..." line
    done: 'done' in q ? clean(q.done, 40) : 'GIVING DAYS HAS ENDED',
    units: [0, 1, 2, 3].map(i => units[i] || ['DAYS', 'HOURS', 'MINUTES', 'SECONDS'][i]),
    showDays: q.days !== '0',
    boxes: q.boxes !== '0',
    sans: q.font === 'sans',
    w,
    anim: q.anim !== '0',
  };
}

function autoNote(endMs) {
  // "Ends at midnight, Friday, December 4" (the day the last minute belongs to, in New York)
  try {
    const d = new Date(endMs - 60 * 1000);
    const day = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric' }).format(d);
    return `Ends at midnight, ${day}`;
  } catch (e) { return 'Ends at midnight'; }
}

function parts(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return { d: Math.floor(total / 86400), h: Math.floor((total % 86400) / 3600), m: Math.floor((total % 3600) / 60), s: total % 60 };
}
const two = n => String(n).padStart(2, '0');
const col = h => '#' + h;

function spaced(ctx, text, cx, y, spacing) {   // centered text with letter spacing
  const chars = [...text];
  const widths = chars.map(c => ctx.measureText(c).width);
  const total = widths.reduce((a, b) => a + b, 0) + spacing * (chars.length - 1);
  let x = cx - total / 2;
  ctx.textAlign = 'left';
  chars.forEach((c, i) => { ctx.fillText(c, x, y); x += widths[i] + spacing; });
}

// Where the boxes sit, in the 600 x 220 drawing space.
function layout(o) {
  const n = o.showDays ? 4 : 3;
  const bw = o.showDays ? 118 : 150, gap = o.showDays ? 12 : 14;
  const left = (BASE_W - (n * bw + (n - 1) * gap)) / 2;
  return { n, bw, gap, left, top: 58, bh: 104 };
}
const labelsFor = o => (o.showDays ? o.units : o.units.slice(1));

// Everything that does not change from second to second.
function drawBase(o, ended, W, H, k) {
  const C = o.colors, L = layout(o);
  const cv = createCanvas(W, H), c = cv.getContext('2d');
  c.scale(k, k);
  c.fillStyle = col(C.bg); c.fillRect(0, 0, BASE_W, BASE_H);
  c.fillStyle = col(C.rule); c.fillRect(0, 0, BASE_W, 6);
  c.textBaseline = 'alphabetic';
  const heading = ended ? o.done : o.title;
  if (heading) { c.fillStyle = col(C.label); c.font = 'bold 12px "Open Sans"'; spaced(c, heading.toUpperCase(), BASE_W / 2, 40, 3.6); }
  labelsFor(o).forEach((lab, i) => {
    const x = L.left + i * (L.bw + L.gap);
    if (o.boxes) { c.fillStyle = col(C.box); c.fillRect(x, L.top, L.bw, L.bh); c.fillStyle = col(C.top); c.fillRect(x, L.top, L.bw, 4); }
    else if (i > 0) { c.fillStyle = col(C.small); c.globalAlpha = 0.35; c.fillRect(x - L.gap / 2, L.top + 8, 1, L.bh - 16); c.globalAlpha = 1; }
    c.fillStyle = col(C.small); c.font = 'bold 11px "Open Sans"';
    spaced(c, lab.toUpperCase(), x + L.bw / 2, L.top + L.bh - 14, 2);
  });
  const note = ended ? 'Thank you, Trinity community.' : (o.note === null ? autoNote(o.endMs) : o.note);
  if (note) { c.fillStyle = col(C.note); c.font = '14px "Open Sans"'; c.textAlign = 'center'; c.fillText(note, BASE_W / 2, 196); }
  return cv;
}

function drawFrame(c, base, o, p, W, H, k) {   // `c` is one canvas context reused for every frame (a fresh canvas per frame piled up hundreds of MB)
  const C = o.colors, L = layout(o);
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.drawImage(base, 0, 0);
  c.scale(k, k);
  c.fillStyle = col(C.num); c.font = o.sans ? 'bold 52px "Open Sans"' : 'bold 56px Lora'; c.textAlign = 'center'; c.textBaseline = 'alphabetic';
  const vals = o.showDays ? [p.d, p.h, p.m, p.s] : [p.d * 24 + p.h, p.m, p.s];   // without the Days box, hours run past 24
  vals.forEach((v, i) => c.fillText(two(v), L.left + i * (L.bw + L.gap) + L.bw / 2, L.top + 66));
  return c.getImageData(0, 0, W, H).data;
}

async function build(o, nowMs) {
  loadFonts();
  const k = S * o.w / BASE_W, W = Math.round(BASE_W * k), H = Math.round(BASE_H * k);
  const ended = o.endMs - nowMs <= 0;
  const base = drawBase(o, ended, W, H, k);
  const gif = GIFEncoder();
  const nFrames = (ended || !o.anim) ? 1 : FRAMES;
  // One frame at a time: draw it, turn it into palette indexes, write it, let go of it. (Holding all 60 full-size frames at once
  // took about 400 MB per picture and ran the 512 MB server out of memory on 12/4.)
  const cv = createCanvas(W, H), ctx = cv.getContext('2d');
  let pal = null, TI = 0, prev = null;
  for (let i = 0; i < nFrames; i++) {
    const d = drawFrame(ctx, base, o, parts(o.endMs - (nowMs + i * 1000)), W, H, k);
    if (!pal) { pal = quantize(d, 63); pal.push([255, 0, 255]); TI = pal.length - 1; }   // last entry is the "see-through" colour for unchanged pixels
    const idx = applyPalette(d, pal);
    let out = idx;
    if (prev) { out = new Uint8Array(idx.length); for (let j = 0; j < idx.length; j++) out[j] = idx[j] === prev[j] ? TI : idx[j]; }
    gif.writeFrame(out, W, H, prev
      ? { palette: pal, delay: 1000, transparent: true, transparentIndex: TI, dispose: 1 }
      : { palette: pal, delay: 1000, repeat: nFrames > 1 ? 0 : -1, dispose: 1 });
    prev = idx;
    if (i % 4 === 3) await new Promise(r => setImmediate(r));   // let Node release the finished frames' pixel memory (it only does so between turns of the event loop)
  }
  gif.finish();
  return Buffer.from(gif.bytes());
}

const cache = new Map();   // key -> buffer
const building = new Map();   // key -> promise: everyone asking for the same picture at once shares one build
let queue = Promise.resolve();   // pictures are built one at a time, so a burst of different ones cannot pile up in memory together

module.exports = function mountCountdown(app) {
  app.get('/countdown.gif', async (req, res) => {
    try {
      const o = parseOptions(req.query);
      const now = Date.now();
      const slot = Math.floor(now / 15000);                     // same picture for everyone within the same 15 seconds
      const key = JSON.stringify([o, slot]);
      let buf = cache.get(key);
      if (!buf) {
        let p = building.get(key);
        if (!p) {
          p = queue.then(() => build(o, slot * 15000));
          queue = p.catch(() => {});
          building.set(key, p);
          p.then(() => building.delete(key), () => building.delete(key));
        }
        buf = await p;
        cache.set(key, buf);
        if (cache.size > 24) cache.delete(cache.keys().next().value);
      }
      res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0', 'X-Robots-Tag': 'noindex', 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' });
      res.send(buf);
    } catch (e) {
      console.error('countdown.gif failed:', e && e.message);
      res.status(500).type('text/plain').send('countdown unavailable');
    }
  });
};
module.exports._build = build;
module.exports._parse = parseOptions;
