// loading one page, step by step (made-up data). A load's three parts sit tight together, since they're one wait; what a step saved has come off
import { arc, MINE, text, title, block, ghost, key, save, soft } from '../chart.mjs';
const [out] = process.argv.slice(2);
const K = arc(MINE, 3, 76);
const R = [['an ordinary shop page', 'all of it fetched, then drawn', [420, 980, 760]], ['one small script', '30 kB and not 400', [390, 960, 310]], ['ask for fewer rows', 'the first 25 orders', [360, 610, 240]], ['smaller pictures', 'sized for the screen', [210, 600, 150]], ['a faster database', 'same data, newer machine', [205, 270, 145]], ['a server close by', 'in the same city as you', [60, 260, 145]], ['pages built ahead', 'nothing left to look up', [60, 25, 140]], ['words first', 'pictures fill in after', [60, 25, 40]]];
const W = 1680, P = 28, X = 540, G = 4, TX = W - P, S = (W - P - X - 196) / 2160, H = 76, n = (v) => v.toLocaleString('en');
let o = title(P, 78, '2.2 s a page down to 0.13 s', 'one click in, one page of orders out. each step keeps the ones above it') + key(P, 152, [['network', K[0]], ['waiting + reading the data', K[1]], ['drawing', K[2]]]);
o += ghost(P + 812, 152, 260, 56, 28) + text(P + 942, 189, 'the step saved', { size: 27, w: 700, fill: soft, a: 'middle' });
let y = 236, was = 0;
R.forEach(([t, d, v], i) => {
  if (i === 1 || i === 5) { y += 24; o += text(P, y + 30, i === 1 ? 'on any host, measured' : 'on a host you pick, estimated', { size: 28, w: 600, fill: soft }); y += 50; }
  const sum = v.reduce((a, b) => a + b); let x = X;
  o += text(P, y + 34, t, { size: 34, w: 780 }) + text(P, y + 66, d, { size: 25, w: 500, fill: soft });
  v.forEach((m, k) => { const w = Math.max(m * S - G, 7), s = n(m), size = w > s.length * 17 + 12 ? 30 : 25, a = k ? 5 : 20, b = k < 2 ? 5 : 20;
    o += block(x, y, w, H, K[k].bg, [a, b, b, a]);
    if (w > s.length * 14 + 8) o += text(x + w / 2, y + H / 2 + size * .36, s, { size, w: 750, fill: K[k].on, a: 'middle' }); x += w + G; });
  if (was) { const w = Math.max((was - sum) * S - G, 9), s = '−' + n(was - sum); o += ghost(x + 10, y, w, H, 18); o += w > s.length * 15 + 26 ? text(x + 10 + w / 2, y + H / 2 + 10, s, { size: 27, w: 650, fill: soft, a: 'middle' }) : text(x + 10 + w + 12, y + H / 2 + 10, s, { size: 27, w: 650, fill: soft }); }
  o += text(TX, y + H / 2 + 13, n(sum) + ' ms', { size: 36, w: 850, a: 'end' }); was = sum; y += H + 14;
});
y += 22; for (const l of ['measured rows are averages over 25 loads on one phone.', 'the last three are worked out from the host’s own speed tests, so take them as rough.']) { o += text(P, y + 12, l, { size: 25, w: 500, fill: soft }); y += 34; }
save(out, W, y + 12, o);
