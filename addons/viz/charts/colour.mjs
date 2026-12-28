// Data colours. Chroma is an axis of its own: grey is the expected (real, today, the rest), colour is what departs from it.
// Up to 3 things: `arc`, neighbouring hues around one source, each at the most vivid tone it has that stands out on the page.
// 4 or more: `MANY`, named hues at one chroma.
import { Hct, argbFromHex, hexFromArgb } from '../lib/mcu.js';
import { sourceColors, schemeColors, botStyle } from '../lib/scheme.mjs';
/** The calling bot's own colour: the first source in its viz.json, or $VIZ_SOURCE. */
export const MINE = sourceColors()?.[0] ?? '#ff5a36';
export const ROUND = botStyle() === 'round';
const S = sourceColors() ? schemeColors(sourceColors()) : null;
export const page = S?.surface ?? '#0b0b0d', ink = S?.onSurface ?? '#f4f4f6', soft = S?.onSurfaceVariant ?? '#b4b4bc', faint = S?.outline ?? '#77777f';
const hex = (h, c, t) => hexFromArgb(Hct.from((h + 360) % 360, c, t).toInt());
/** A hue at its peak chroma, no darker than `min` (dark orange is brown, dark yellow is mud). */
export const vivid = (hue, min = 60) => { let best = { chroma: 0 }; for (let t = min; t <= 92; t++) { const c = Hct.from((hue + 360) % 360, 200, t); if (c.chroma > best.chroma) best = { chroma: c.chroma, tone: t }; }
  return { hue: (hue + 360) % 360, ...best, bg: hex(hue, best.chroma, best.tone), on: hex(hue, 40, best.tone > 58 ? 12 : 98) }; };
export const hueOf = (h) => Hct.fromInt(argbFromHex(h)).hue;
/** The source itself, or its peak when it's darker than `min`. */
const own = (source, min) => { const c = Hct.fromInt(argbFromHex(source)); return c.tone < min ? vivid(c.hue, min) : { hue: c.hue, chroma: c.chroma, tone: c.tone, bg: source, on: hex(c.hue, 40, 12) }; };
/** n shades of one hue, light to deep: how the sharp style tells parts apart. */
const shades = (source, n) => Array.from({ length: n }, (_, i) => { const h = hueOf(source), t = n > 1 ? 86 - i * (46 / (n - 1)) : 66; return { bg: hex(h, 200, t), on: hex(h, 40, t > 55 ? 8 : 98) }; });
/** The colours of up to 3 things. Round: neighbours around a source, `span` degrees end to end. Sharp: shades of it. Keep it to 110 or so: wider, and the ends stop looking related. */
export const arc = (source, n, span = 110, min = 60) => !ROUND ? shades(source, n) : Array.from({ length: n }, (_, i) => { const d = n > 1 ? (i / (n - 1) - .5) * span : 0; return d ? vivid(hueOf(source) + d, min) : own(source, min); });
/** 4 or more things: hues you can name in a word, all at the same chroma (OKLCH 0.15) so none shouts, each at a lightness that
 *  suits it (yellow light, blue darker), which also tells them apart. Hues 55, 250, 350, 100, 150, 302. */
export const MANY = Object.fromEntries(Object.entries({ orange: '#f08d40', blue: '#449df0', pink: '#db6ea5', yellow: '#e8d34f', green: '#84ee9d', purple: '#aa7fe4' })
  .map(([k, bg]) => [k, { bg, on: hex(hueOf(bg), 30, 12) }]));
const GH = ROUND ? 285 : hueOf(MINE), GC = ROUND ? 3 : 10; // the sharp style's greys lean towards its source, like its page
/** The greys: `tone` 0 (the page) to 100. */
export const grey = (tone) => ({ bg: hex(GH, GC, tone), on: hex(GH, GC, tone > 55 ? 10 : 80) });
