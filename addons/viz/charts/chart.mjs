// Drawing helpers for a chart page: they return SVG strings, `save` writes the page that ../render.mjs shoots.
import { writeFileSync } from 'node:fs';
import { page, ink, soft, faint, grey, ROUND } from './colour.mjs';
export * from './colour.mjs';
const e = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
export const text = (x, y, t, { size = 30, w = 650, fill = ink, a = 'start' } = {}) => `<text x="${x}" y="${y}" font-size="${size}" font-weight="${ROUND ? w : Math.max(400, Math.min(700, w - 50))}"${size > 40 && !ROUND ? ' letter-spacing="-.02em"' : ''} fill="${fill}" text-anchor="${a}">${e(t)}</text>`;
export const title = (x, y, t, sub) => text(x, y, t, { size: 54, w: 850 }) + (sub ? text(x, y + 46, sub, { size: 28, w: 500, fill: soft }) : '');
/** A filled block. `r` (the sharp style ignores it) is one radius or [top left, top right, bottom right, bottom left]. */
export const block = (x, y, w, h, fill, r = 20) => { const m = Math.min(w, h) / 2, [a, b, c, d] = (Array.isArray(r) ? r : [r, r, r, r]).map((v) => ROUND ? Math.min(v, m) : 0);
  return `<path fill="${fill}" d="M${x + a} ${y}H${x + w - b}A${b} ${b} 0 0 1 ${x + w} ${y + b}V${y + h - c}A${c} ${c} 0 0 1 ${x + w - c} ${y + h}H${x + d}A${d} ${d} 0 0 1 ${x} ${y + h - d}V${y + a}A${a} ${a} 0 0 1 ${x + a} ${y}Z"/>`; };
/** A dashed outline: something that isn't there (gone, saved). */
export const ghost = (x, y, w, h, r = 20, stroke = faint) => `<rect x="${x + 1.5}" y="${y + 1.5}" width="${w - 3}" height="${h - 3}" rx="${ROUND ? Math.min(r, w / 2, h / 2) - 1 : 0}" fill="none" stroke="${stroke}" stroke-width="3" stroke-dasharray="8 7"/>`;
/** A bridge across the gap x0..x1 between two blocks that are one thing. */
export const neck = (x0, x1, yc, t, fill) => { if (!ROUND) return block(x0 - .6, yc - t / 2, x1 - x0 + 1.2, t, fill); const r = (x1 - x0) / 2, a = yc - t / 2 - r, b = yc + t / 2 + r; return `<path d="M${x0 - .6} ${a}H${x0}A${r} ${r} 0 0 0 ${x1} ${a}H${x1 + .6}V${b}H${x1}A${r} ${r} 0 0 0 ${x0} ${b}H${x0 - .6}Z" fill="${fill}"/>`; };
export const key = (x, y, items, size = 27) => { let o = ''; for (const [t, c] of items) { const w = t.length * size * .5 + 56; o += block(x, y, w, 56, c.bg, 28) + text(x + w / 2, y + 37, t, { size, fill: c.on, a: 'middle', w: 700 }); x += w + 10; } return o; };
export const save = (file, W, H, body) => writeFileSync(file, `<!doctype html><meta charset=utf-8><style>body{margin:0}#art{width:${W}px;height:${H}px}svg{display:block;font-family:"${ROUND ? 'Google Sans Flex' : 'Geist'}",sans-serif}</style><div id=art><svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="${page}"/>${body}</svg></div><script>addEventListener('vizfonts',()=>{window.READY=true})</script>`);
