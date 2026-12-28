// name length against price (made-up data): "instant" names in colour, everyone else grey
import { readFileSync } from 'node:fs';
import { arc, MINE, grey, text, title, block, key, save, soft, faint, ink, page } from '../chart.mjs';
const D = JSON.parse(readFileSync(new URL("scatter.json", import.meta.url))), F = arc(MINE, 1)[0], G = grey(78);
const W = 1680, H = 1180, L = 120, R = 90, T = 230, B = 110, X = (n) => L + 20 + (n - 6) / 19 * (W - L - R - 20), Y = (p) => T + (1 - Math.log(p / 3) / Math.log(200 / 3)) * (H - T - B);
let o = title(28, 78, 'long coffee names are only cheaper because of “instant”', process.argv[3]);
o += key(28, 152, [['“instant” coffees', F], ['everyone else', G]]);
for (const p of [5, 10, 20, 50, 100]) o += `<path d="M${L} ${Y(p)}H${W - 28}" stroke="${grey(18).bg}" stroke-width="2"/>` + text(L - 16, Y(p) + 9, '$' + p, { size: 26, w: 600, fill: soft, a: 'end' });
for (const n of [7, 10, 13, 16, 19, 22, 25]) o += text(X(n), H - B + 44, n, { size: 26, w: 600, fill: soft, a: 'middle' });
o += text((L + W) / 2, H - 22, 'characters in the name →', { size: 27, w: 600, fill: soft, a: 'middle' }) + text(W - 28, 188, '↑ price per kilo', { size: 27, w: 600, fill: soft, a: 'end' });
const side = { 'antigua dark': 'l', 'bourbon rose': 'l', 'instant with chicory root': 'l', 'instant decaf granules': 'b' };
for (const { n, x, y } of D.sort((a, b) => a.y - b.y)) { const c = /instant/.test(n) ? F : G, s = side[n] || 'r', cx = X(x), cy = Y(y);
  o += `<circle cx="${cx}" cy="${cy}" r="23" fill="${c.bg}" stroke="${page}" stroke-width="5"/>` + `<g stroke="${page}" stroke-width="9" stroke-linejoin="round" paint-order="stroke">` + text(s === 'l' ? cx - 34 : s === 'b' ? cx : cx + 34, s === 'b' ? cy + 52 : cy + 7, n, { size: 21, w: 500, fill: faint, a: s === 'l' ? 'end' : s === 'b' ? 'middle' : 'start' }) + '</g>'; }
save(process.argv[2], W, H, o);
