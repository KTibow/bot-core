// why trains were late, hour by hour (made-up data): grey is on time, every colour is something else
import { readFileSync } from 'node:fs';
import { MANY, grey, text, title, block, ghost, key, save, soft, faint } from '../chart.mjs';
const [out] = process.argv.slice(2);
const D = JSON.parse(readFileSync(new URL('./hourly.json', import.meta.url)));
const fine = grey(24), { orange: broken, yellow: crew, green: weather, blue: signals, pink: unclear } = MANY;
const L = ['harbour', 'airport', 'riverside', 'old town', 'university', 'hilltop', 'lake shore', 'quarry', 'forest', 'valley'];
const K = { 'on time': fine, unclear, weather, signals, 'no crew': crew, 'broken train': broken }, order = Object.keys(K), closed = new Set(['hilltop', 'lake shore', 'quarry']);
const W = 1680, X = 222, P = 28, G = 4, cw = (W - X - P + G) / D.ts.length, ch = 82, Y = 282, R = 20, r = 5;
let o = title(P, 78, 'why the trains ran late, line by line', '5 trains an hour on each line, gaps are hours without any');
o += key(P, 152, [['on time', fine], ['signals', signals], ['broken train', broken], ['no crew', crew], ['weather', weather], ['unclear', unclear]]);
D.ts.forEach((t, i) => { const h = Number(t.slice(11, 13)); if (h % 3 === 1) o += text(X + i * cw + (cw - G) / 2, Y - 18, (h % 12 || 12) + (h < 12 ? 'am' : 'pm'), { size: 23, w: 550, fill: soft, a: 'middle' }); });
let y = Y;
L.forEach((n, j) => {
  if (j === 5) y += 26;
  o += text(P, y + ch / 2 + 11, n, { size: 32, w: 750 });
  const cells = D.ts.map((t) => { const c = {}; for (const q of D.by[n + '|' + t] || []) if (q !== 'no train') { const k = K[q] ? q : 'unclear'; c[k] = (c[k] || 0) + 1; }
    let b = y + ch; return order.filter((k) => c[k]).map((k, a) => { const h = c[k] * ch / 5, s = { k, t: b - h, b: b - (a ? G : 0) }; b -= h; return s; }); });
  // an hour is one column; rounding is big only where a run of hours starts or stops
  cells.forEach((c, i) => { const L0 = !cells[i - 1]?.length, R0 = !cells[i + 1]?.length; c.forEach((s, a) => { const top = a === c.length - 1, bot = !a; o += block(X + i * cw, s.t, cw - G, s.b - s.t, K[s.k].bg, [L0 && top ? R : r, R0 && top ? R : r, R0 && bot ? R : r, L0 && bot ? R : r]); }); });
  if (closed.has(n)) { const i = cells.findLastIndex((c) => c.length) + 1, x = X + i * cw, w = W - P - x; o += ghost(x, y, w, ch, R) + text(x + w / 2, y + ch / 2 + 9, 'closed', { size: 27, fill: soft, a: 'middle' }); }
  y += ch + 10;
});
save(out, W, y + 18, o);
