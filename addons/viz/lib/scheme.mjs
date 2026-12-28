// A bot's own colours: Material 3's CMF scheme (2026 spec) from the bot's source colours, dark.
// CMF keeps the brand: primaryContainer comes out as the source itself, surfaces are only faintly tinted, the second
// source (if any) becomes tertiary, and the error hue is picked to stay clear of both sources.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hct, argbFromHex, hexFromArgb, SchemeCmf, MaterialDynamicColors } from './mcu.js';

/** The calling bot's source colours: `--source`/$VIZ_SOURCE ("#hex,#hex"), else `source` in viz.json in the bot's
 *  directory ($AGENT_ROOT, which the core sets for every session). Null when the bot has none. */
export function sourceColors(flag) {
  const list = flag || process.env.VIZ_SOURCE;
  if (list) return list.split(',').map((s) => s.trim()).filter(Boolean);
  return botFile().source ?? null;
}

/** The bot's viz.json, or {}. */
function botFile() {
  const file = process.env.AGENT_ROOT && join(process.env.AGENT_ROOT, 'viz.json');
  return file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
}

const ROLES = ['primary', 'onPrimary', 'primaryContainer', 'onPrimaryContainer', 'secondary', 'onSecondary', 'secondaryContainer', 'onSecondaryContainer',
  'tertiary', 'onTertiary', 'tertiaryContainer', 'onTertiaryContainer', 'error', 'onError', 'errorContainer', 'onErrorContainer',
  'surface', 'surfaceContainerLowest', 'surfaceContainerLow', 'surfaceContainer', 'surfaceContainerHigh', 'surfaceContainerHighest',
  'onSurface', 'onSurfaceVariant', 'outline', 'outlineVariant'];

/** How the bot's pictures look: `style` in its viz.json (or $VIZ_STYLE). `sharp` is exact: Geist, square corners, thin lines, a page tinted
 *  by its source. `round` is warm: Google Sans Flex, big corners, heavy type, a neutral black page. */
export const botStyle = () => (process.env.VIZ_STYLE || botFile().style) === 'round' ? 'round' : 'sharp';

/** The name `console`, `paper` and `sketch` print above a title: `brand` in the bot's viz.json (or $VIZ_BRAND). None without one. */
export const botBrand = () => process.env.VIZ_BRAND ?? botFile().brand ?? '';

/** The neutrals of the round style: on a tinted dark page, orange reads as brown. */
const NEUTRAL = { surface: '#0b0b0d', surfaceContainerLowest: '#070709', surfaceContainerLow: '#18171a', surfaceContainer: '#1c1b1e', surfaceContainerHigh: '#242326', surfaceContainerHighest: '#313033',
  onSurface: '#f4f4f6', onSurfaceVariant: '#b4b4bc', outline: '#888689', outlineVariant: '#4c4b4e' };

/** Every role of the scheme, as hex. Roles the bot sets itself (`colors` in viz.json) replace the scheme's when the sources are its own. */
export function schemeColors(sources) {
  const scheme = new SchemeCmf(sources.map((h) => Hct.fromInt(argbFromHex(h))), true, 0);
  const M = new MaterialDynamicColors();
  const bot = botFile(), own = bot.colors && String(bot.source) === String(sources) ? bot.colors : {};
  return { ...Object.fromEntries(ROLES.map((r) => [r, hexFromArgb(M[r]().getArgb(scheme))])), ...(botStyle() === 'round' ? NEUTRAL : {}), ...own };
}

/** The house style (`signal`) in the bot's colours: primary marks what's highlighted or proven, error what's unknown or wrong. */
export function sourceTheme(sources) {
  const c = schemeColors(sources), round = botStyle() === 'round', font = round ? 'Google Sans Flex' : 'Geist';
  return {
    swiss: true, dark: true, round,
    bg: c.surface, panel: c.surface, line: c.surfaceContainerHighest, grid: c.surfaceContainerLow,
    ink: c.onSurface, ink2: c.onSurfaceVariant, muted: c.outline, sig: c.error,
    hatchBg: c.surfaceContainerLow, hatchFg: c.outlineVariant, bar: c.outlineVariant,
    sans: font, mono: font,
    tones: { default: c.onSurface, evidence: c.primary, unknown: c.error, muted: c.outline, warn: c.error, good: c.primary },
    colors: c,
  };
}

/** A Shiki theme in the same colours: keywords primary, strings and numbers tertiary, calls and types secondary. */
export function codeTheme(c) {
  return {
    name: 'viz-source', type: 'dark',
    colors: { 'editor.background': c.surfaceContainer, 'editor.foreground': c.onSurface },
    tokenColors: [
      { settings: { foreground: c.onSurface } },
      { scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: c.outline, fontStyle: 'italic' } },
      { scope: ['keyword', 'storage', 'keyword.operator.new', 'keyword.control', 'variable.language'], settings: { foreground: c.primary } },
      { scope: ['string', 'constant.numeric', 'constant.language', 'constant.character', 'markup.inline.raw'], settings: { foreground: c.tertiary } },
      { scope: ['entity.name.function', 'support.function', 'entity.name.type', 'entity.name.class', 'support.type', 'support.class', 'entity.other.attribute-name'], settings: { foreground: c.secondary } },
      { scope: ['entity.name.tag', 'meta.tag'], settings: { foreground: c.primary } },
      { scope: ['invalid', 'markup.deleted'], settings: { foreground: c.error } },
      { scope: ['markup.inserted'], settings: { foreground: c.primary } },
    ],
  };
}
