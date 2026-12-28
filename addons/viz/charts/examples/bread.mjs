// four ways to guess tomorrow's bread sales against today's way (made-up data): grey is today, and whatever doesn't beat it stays grey
import { arc, MINE, grey, text, title, block, save, soft, ink } from '../chart.mjs';
const [out] = process.argv.slice(2);
const win = arc(MINE, 1)[0], flat = grey(30);
const R = [['what we do today', 'same as a week ago', [31.5, 18.2, 24.8]], ['average of four weeks', 'same data, no new software', [28.7, 16.9, 25.9]], ['a small model', 'learns from two years of sales', [17.3, 12.2, 20.6]], ['the model + weather', 'needs a nightly forecast, $9 a month', [11.8, 9.5, 13.7]]];
const Hd = [['saturdays', '40 shops'], ['other days', 'same 40 shops'], ['all week', '6 shops it never saw']];
const W = 1680, P = 28, X = 570, S = (W - P - X - 100) / 75.6, at = [X, X + 31.5 * S + 50, X + 49.7 * S + 100], H = 92, G = 14, Y = 252;
let o = title(P, 78, 'guessing bread sales, from free to most work', 'share of guesses that miss by over a quarter. in color if it beats today');
Hd.forEach(([a, b], i) => { o += text(at[i], 196, a, { size: 31, w: 780 }) + text(at[i], 228, b, { size: 25, w: 500, fill: soft }); });
R.forEach(([t, d, v], j) => { const y = Y + j * (H + G); o += text(P, y + 42, t, { size: 35, w: 780 }) + text(P, y + 75, d, { size: 25, w: 500, fill: soft });
  v.forEach((n, i) => { const c = j && n < R[0][2][i] ? win : flat; o += block(at[i], y, n * S, H, c.bg, 18) + text(at[i] + 20, y + H / 2 + 13, n.toFixed(1) + '%', { size: 36, w: 800, fill: c === win ? c.on : ink }); }); });
// today's level, down through the rows it's compared with
Hd.forEach((_, i) => { const x = at[i] + R[0][2][i] * S; o += `<path d="M${x - 1.5} ${Y + H + 6}V${Y + 4 * (H + G) - G}" stroke="${soft}" stroke-width="3" stroke-linecap="round" stroke-dasharray="1 9"/>`; });
save(out, W, Y + 4 * (H + G) + 14, o);
