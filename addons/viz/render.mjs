#!/usr/bin/env node
// Diagram renderer for every bot (core addon): house-style graphs and bar charts, code, and a page placed by hand.
//   node render.mjs spec.json -o out.png [--theme NAME] [--source '#hex,#hex'] [--scale 2] [--svg out.svg]
//   node render.mjs snippet.ts -o out.png                            (code, highlighted in the bot's colours)
//   node render.mjs page.html -o out.png                             (placed by hand: the house fonts, <div id="art">, window.READY)
// Formats: see README.md. Reads a spec from stdin when the path is "-".
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withPage } from './lib/browser.mjs';
import { sourceColors, sourceTheme, codeTheme, botStyle, botBrand } from './lib/scheme.mjs';
import { deflateSync, crc32 } from 'node:zlib';

/** Every string a spec draws: labels, text, titles, notes. */
function wordsOf(spec) {
  const out = [];
  const skip = new Set(['type', 'id', 'kind', 'tone', 'style', 'fillStyle', 'strokeStyle', 'strokeColor', 'backgroundColor', 'fileId', 'url', 'dataURL', 'mimeType', 'direction', 'endArrowhead', 'startArrowhead', 'textAlign', 'verticalAlign', 'from', 'to', 'containerId', 'group', 'theme']);
  const walk = (v, k) => {
    if (typeof v === 'string') { if (!skip.has(k)) out.push(v); }
    else if (Array.isArray(v)) v.forEach((x) => walk(x, k));
    else if (v && typeof v === 'object') for (const [kk, x] of Object.entries(v)) if (kk !== 'files' && kk !== 'start' && kk !== 'end') walk(x, kk);
  };
  walk(spec, '');
  return out.join('\n');
}

/** The PNG with a compressed text chunk (zTXt) before its end. */
function withText(png, keyword, text) {
  const body = Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0, 0]), deflateSync(Buffer.from(text, 'utf8'))]);
  const type = Buffer.from('zTXt', 'latin1');
  const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([type, body])) >>> 0);
  const iend = png.length - 12; // the IEND chunk is always the last 12 bytes
  return Buffer.concat([png.subarray(0, iend), len, type, body, crc, png.subarray(iend)]);
}

const here = dirname(fileURLToPath(import.meta.url));
/** The house fonts for a page, their URLs made absolute, so that a page can sit in any folder. */
const FONTS = readFileSync(join(here, 'lib/fonts.css'), 'utf8').replaceAll('url("../fonts/', `url("${pathToFileURL(join(here, 'fonts')).href}/`);
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); if (i < 0) return def; const v = args[i + 1]; args.splice(i, 2); return v; };
const out = opt('-o', null) || opt('--out', null);
// the bot's own colours (lib/scheme.mjs): its house style unless a theme is named
const sources = sourceColors(opt('--source', null));
const named = opt('--theme', process.env.VIZ_THEME || null);
const SOURCE = sources && !named ? sourceTheme(sources) : null;
const theme = SOURCE ? 'source' : named || 'signal';
const scale = Number(opt('--scale', '2'));
const svgOut = opt('--svg', null);
const direction = opt('--direction', null);
const lang = opt('--lang', null);
const extra = JSON.parse(opt('--opts', '{}'));
if (args.includes('-h') || args.includes('--help') || !args[0] || !out) {
  console.error("usage: node render.mjs <spec.json|code file|page.html|-> -o <out.png> [--theme signal|signal-light|console|paper|sketch] [--source '#hex,#hex'] [--lang ts] [--scale 2] [--svg out.svg] [--direction down|right] [--opts JSON]\n  default: the bot's own colours (viz.json in its directory), else signal (dark)");
  process.exit(args.includes('-h') || args.includes('--help') ? 0 : 2);
}
// a page placed by hand: an .html file that draws inside <div id="art">, sized by itself, and sets window.READY = true
let PAGE = /\.html?$/i.test(args[0]) ? resolve(args[0]) : null;
// code: any other file that isn't .json, or any file with --lang; drawn by Shiki into a page
const CODE = !PAGE && (lang || (args[0] !== '-' && !/\.json$/i.test(args[0]))) ? readFileSync(args[0], 'utf8') : null;
let spec = null;
if (CODE != null) {
  const { codeToHtml, bundledLanguages } = await import('shiki');
  const want = (lang || extname(args[0]).slice(1)).toLowerCase();
  const html = await codeToHtml(CODE.replace(/\s+$/, ''), { lang: want in bundledLanguages ? want : 'text', theme: SOURCE ? codeTheme(SOURCE.colors) : 'github-dark-default' });
  PAGE = join(tmpdir(), `viz-code-${process.pid}.html`);
  writeFileSync(PAGE, `<!doctype html><meta charset="utf-8"><style>
    body{margin:0;background:transparent} #art{display:inline-block}
    #art pre{margin:0;padding:26px 32px;font:15px/1.6 'JetBrains Mono',monospace;font-variant-ligatures:none;tab-size:2}
    #art code{font:inherit}</style><div id="art">${html}</div><script>window.READY = true</script>`);
} else if (!PAGE) {
  spec = JSON.parse(readFileSync(args[0] === '-' ? 0 : args[0], 'utf8'));
}

await withPage(async (page) => {
  if (PAGE) {
    await page.goto(pathToFileURL(PAGE).href);
    await page.addStyleTag({ content: FONTS });
    await page.evaluate((css) => { const s = document.createElement('style'); s.textContent = css; document.head.prepend(s); }, readFileSync(join(here, 'lib/sheet.css'), 'utf8')); // for <div id="art" class="sheet">; first, so the page's own rules win ties
    // the bot's colours as CSS variables, --viz-<role> (--viz-primary, --viz-surface, ...); write var(--viz-surface, #0B0B0C)
    if (SOURCE) await page.addStyleTag({ content: `:root{${Object.entries(SOURCE.colors).map(([k, v]) => `--viz-${k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())}:${v}`).join(';')}}` });
    // the bot's style: a class on the root, and --viz-font and --viz-radius
    await page.addStyleTag({ content: `:root{--viz-font:"${botStyle() === 'round' ? 'Google Sans Flex' : 'Geist'}";--viz-radius:${botStyle() === 'round' ? 22 : 0}px}` });
    await page.evaluate((c) => document.documentElement.classList.add(c), `viz-${botStyle()}`);
    // the fonts go in once the page has loaded: each is loaded by hand, then `vizfonts` tells a page that measures its text to draw
    await page.evaluate(async () => {
      await Promise.all([...document.fonts].map((f) => f.load('AaBb 0123 →∞·')));
      await document.fonts.ready;
      window.dispatchEvent(new Event('vizfonts'));
    });
    await page.waitForFunction(() => window.READY === true, null, { timeout: 30000 });
    // what the page found wrong with itself (a label wider than its box, two labels touching), for the agent to fix before posting
    for (const problem of await page.evaluate(() => window.PROBLEMS ?? [])) console.error(`page: ${problem}`);
    const box = await page.$eval('#art', (e) => { const r = e.getBoundingClientRect(); return { w: Math.ceil(r.width), h: Math.ceil(r.height) }; });
    await page.setViewportSize({ width: box.w, height: box.h });
    await (await page.$('#art')).screenshot({ path: resolve(out), omitBackground: false });
    // every text node under #art, in order: the words of the page, for the same check
    const words = await page.evaluate(() => {
      const walker = document.createTreeWalker(document.getElementById('art'), NodeFilter.SHOW_TEXT);
      const lines = []; let node;
      while ((node = walker.nextNode())) { const t = node.textContent.trim(); if (t) lines.push(t); }
      return lines.join('\n');
    });
    writeFileSync(resolve(out), withText(readFileSync(resolve(out)), 'viz-text', words));
    console.log(`${out} ${box.w * scale}x${box.h * scale} (${CODE != null ? 'code' : 'page'}${SOURCE ? `, source ${sources.join(' + ')}` : ''})`);
    return;
  }
  await page.goto(pathToFileURL(join(here, 'lib/canvas.html')).href);
  const size = await page.evaluate(([s, t, o]) => window.SV.render(s, t, o), [spec, SOURCE ?? theme, { brand: botBrand(), ...(direction ? { direction } : {}), ...extra }]);
  await page.setViewportSize({ width: Math.ceil(size.width), height: Math.ceil(size.height) });
  const svg = await page.$('#root svg');
  await svg.screenshot({ path: resolve(out), omitBackground: false });
  // the words in the picture, as a PNG text chunk: the bots' send check reads them, since it can't read pixels
  writeFileSync(resolve(out), withText(readFileSync(resolve(out)), 'viz-text', wordsOf(spec)));
  if (svgOut) writeFileSync(svgOut, await page.$eval('#root', (r) => r.innerHTML));
  console.log(`${out} ${size.width * scale}x${size.height * scale} (${SOURCE ? `source ${sources.join(' + ')}` : theme})`);
  if (size.info && size.info.tried) console.log(`layout: chose ${size.info.chosen}; tried ${size.info.tried.join(' | ')}`);
}, { scale });
if (CODE != null) unlinkSync(PAGE);
