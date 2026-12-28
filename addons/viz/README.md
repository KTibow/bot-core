# viz: pictures for every bot

It turns a script, a page, a JSON spec or a code file into a PNG, dark, in the calling bot's own style and colours. It's an
addon of the core that the bots share, written for agents that post pictures to Discord, and it also runs on its own: Node and
a headless Chromium are all it needs. The commands below run in this folder (`addons/viz` in the core) unless they say otherwise.

## Your style

Each bot has one look, and every picture it posts keeps to it. It's `style` in the bot's `viz.json`; the tools read it, so
charts, graphs, bars and sheets come out matching without you doing anything.

| | `sharp` (the default) | `round` |
|---|---|---|
| feels | exact, technical | warm, expressive |
| font | Geist | Google Sans Flex, at its roundest |
| corners and lines | square, thin lines | big radii, thick filled blocks, no rules or baselines |
| type | 700 titles, small labels, some in capitals | bigger and heavier: 850 titles, 28 px and up under them |
| parts of one thing | shades of the bot's colour | neighbouring hues at full strength |
| page | near black, tinted by the bot's colour | neutral black |

Don't mix them: no rounded bars or second typeface in a sharp picture, and no hairlines or small light type in a round
one, since corners and a font alone don't make a picture round. The fonts are there for any bot, but changing a bot's style is its operator's call, and then it changes for everything it draws.
In a page of your own, use `var(--viz-font)`, `var(--viz-radius)` and the `--viz-…` colours, or `.viz-sharp`/`.viz-round` on the root.

## Before drawing

Write down, in a sentence, what the reader should see first. Then pick the shape, the grouping and the colours that show
it. The examples look alike but each does something different, because each has something different to say, so don't carry
a trick over from the last picture.

- **Title:** the finding, in a few plain words, big. What was measured goes under it, small. Labels make sense at first read.
- **Data over names.** The marks carry the statistic, so they're the biggest and brightest things. Names of single points
  are small, thin and grey, there for whoever looks closer.
- **Colour or grey.** Grey is what's expected: the baseline, today's version, everyone else. Colour is what departs from
  it. "Unclear" departs too, so it gets a colour.
- **Which colours.** Up to 3 things: `arc(MINE, n)`, the bot's own colour and what goes with it in its style.
  4 or more: `MANY`, hues you can name in a word, all at one chroma, so each is found at once and none shouts. Things side
  by side in the chart get colours far apart. Never dark fills: dark orange is brown.
- **Space.** Parts of one thing sit 4 px apart (in the round style with small inner corners and big outer ones). A wider gap means a separate
  thing, a dashed outline (`ghost`) something that isn't there. `neck` joins two blocks that are one thing; it's rarely the answer.
- **Redrawing a chart:** keep every number and caveat the old one had.
- Few words. Look at the PNG and fix what overlaps before sending.

## Which kind

| to show | use |
|---|---|
| numbers: compared, over time, parts of a total, scattered | **a chart**, a short script on `charts/chart.mjs` (next section) |
| how things relate: who holds what, a flow | **a graph**, a JSON spec |
| one plain row of bars, quickly | **bars**, a JSON spec |
| a finding with two or three charts and a table | **a sheet**, an HTML page |
| code | the file itself |
| anything else (a map, a donut, a timeline, a matrix) | a chart script with your own SVG, or **a page** placed by hand |

## Charts

```sh
V=/path/to/core/addons/viz   # this folder
sed "s#'../chart.mjs'#'$V/charts/chart.mjs'#" $V/charts/examples/bread.mjs > "$TMPDIR/mine.mjs"   # start from the nearest example
node "$TMPDIR/mine.mjs" "$TMPDIR/mine.html" && node $V/render.mjs "$TMPDIR/mine.html" -o "$TMPDIR/mine.png"
```

The helpers return SVG strings and `save(file, width, height, body)` writes the page. `charts/chart.mjs`: `text`, `title`,
`block` (a bar, its corners by your style), `ghost`, `neck`, `key`, `save`. `charts/colour.mjs` (exported from `chart.mjs` too): `MINE`, `arc`,
`MANY`, `grey(tone)`; each colour is `{bg, on}`, the fill and the text on it.

| `charts/examples/` | shows |
|---|---|
| `bread.mjs` | options against a baseline |
| `page-load.mjs` | parts of a total, shrinking step by step |
| `hourly.mjs` | categories over time |
| `scatter.mjs` | labelled dots, one group picked out |

## The renderer

```sh
npm install                       # in this folder, once per machine: elkjs, playwright-core, roughjs, shiki (Playwright's headless shell, or /usr/bin/chromium)
node render.mjs examples/flow.json  -o out/flow.png     # graph, in your bot's colours
node render.mjs examples/bars.json  -o out/bars.png     # bar chart, same style
node render.mjs some/file.ts        -o out/code.png     # code (language from the extension, or --lang)
node render.mjs examples/page.html  -o out/page.png     # a page placed by hand, or the one a chart script wrote
node render.mjs examples/flow.json  -o out/flow-signal.png --theme signal   # black, white and one red
```

A render is one headless Chromium page, a few hundred MB.

| flag | |
|---|---|
| `-o out.png` | output (required). Rendered at `--scale 2` by default |
| `--source '#hex,#hex'` | source colours for this render (see Colours). Env `VIZ_SOURCE` does the same |
| `--theme NAME` | a fixed theme instead of source colours: `signal` (dark), `signal-light`, or the exploration themes `console`, `paper`, `sketch`. Env `VIZ_THEME` sets the default |
| `--lang NAME` | render the input as code in this language (needed for stdin or an odd extension) |
| `--svg out.svg` | also write the SVG |
| `--direction right\|down` | force a layout direction (by default both are tried, see below) |
| `--opts '{"nodeMax":220}'` | engine options: `nodeMax` (max node width, 250, or 360 in the round style), `labelMax` (max edge-label width, 240 or 340), `outcomeBelow`, `elk` (raw ELK options) |
| `-` as the spec path | read the spec from stdin |

Every PNG carries the words it draws in a text chunk (`viz-text`): the bots' `send` reads them, so a diagram goes
through the same check as a message's text. On a bot whose messages are checked, a photo or other
image the checks can't read needs staff to ask for it in tickets and channels the public can see.

The renderer prints the size and which layout it chose, e.g.
`layout: chose RIGHT; tried RIGHT 1396x751 ... | DOWN 1012x1091 ...`.

## Spec

### Graph (`"type": "graph"`)

```jsonc
{
  "type": "graph",
  "title": "how the sound gets to the back row",
  "context": "summer festival · main stage",   // optional muted line under the title; usually leave it out
  "nodes": [
    { "id": "desk", "label": "mixing desk", "sub": "one person, 48 sliders", "kind": "asset" },
    { "id": "main", "label": "main speakers", "sub": ["line 1", "line 2"], "kind": "system", "group": "speakers" }
  ],
  "groups": [ { "id": "speakers", "label": "speakers" } ],    // dotted frame; edges may point at a group id
  "edges": [
    { "from": "band", "to": "desk", "label": "32 cables" },
    { "from": "speakers", "to": "village", "label": "may hear the bass", "tone": "unknown" },
    { "from": "desk", "to": "spare", "label": "same maker", "style": "association" }
  ],
  "outcome": { "label": "outcome", "verdict": "all in time", "tone": "default", "items": ["…", "…"] }
}
```

- **Nodes**: `id`, `label`, `sub` (string or array), `kind`, `group`. Optional: `width` (fixed width), `num` (override the
  tag number), `tag` (override the tag text), `invert: true` (draw like an asset).
- **Edges**: `from`, `to`, `label`, `style` = `solid` (default) | `dashed` | `dotted` | `association`, and
  `tone` = `default` | `evidence` | `unknown` | `warn` | `good` | `muted`.
- Top level, optional: `direction` (`right`/`down`), `nodeMax`, `elk` (raw ELK layout options).
- In `signal` everything decorative is off by default: no tag numbers (`numbered: true` to add), no automatic kind
  tags (set a node's `tag` if it says something), no legend (`legend: true`), no brand line (only `console`, `paper` and
  `sketch` print one: the `brand` in `viz.json`, or the spec's own). `outcome` is optional and
  usually belongs in the message instead. Every element has to answer something the message doesn't.

### Bars (`"type": "bars"`)

```json
{ "type": "bars", "id": "B2", "title": "bikes per half hour", "context": "harbour bridge · Tuesday",
  "values": [310, 890, 2460, 3720, 1980, 1150, 1240], "start": "06:30Z", "step": 30,
  "unit": "bikes", "xlabel": "half hour starting (UTC)" }
```

`values` (required); `labels` or `start` (`HH:MM`, optional `Z`) + `step` (minutes); `unit`; `xlabel`;
`highlight` (bar index: that one in colour, the rest grey; without it every bar takes the bot's colour); `tone` (highlight colour, default `evidence`); `notes` (array of
strings) with `notesLabel`; `total: true` shows the total; `width`, `height` (plot height).

### Code (any file that isn't `.json` or `.html`, or `--lang`)

```sh
node render.mjs src/worker.ts -o out.png
sed -n 40,80p big.py | node render.mjs - --lang python -o out.png
```

Shiki (TextMate grammars, as VS Code), set in JetBrains Mono 15px with ligatures off, on the source scheme:
keywords in primary, strings and numbers in tertiary, functions and types in secondary, comments in outline. Keep it
to what the message is about, 60 lines or so; the picture is as tall as the code. Without source colours it uses
`github-dark-default`.

### A page (`page.html`), placed by hand

```sh
node render.mjs examples/page.html -o out/page.png    # <div id="art"> is screenshotted at 2x
```

For what the other kinds don't draw: several charts side by side, a donut, a tree map, a timeline, a matrix. The page is
an `.html` file that draws inside `<div id="art">`, with its own width and height and its own background (the body's
margin is 0). What the renderer does with it:

- With source colours, sets every scheme role on `:root` as a CSS variable, `--viz-<role>` in kebab case
  (`var(--viz-surface)`, `--viz-on-surface`, `--viz-primary`, `--viz-error`, `--viz-tertiary`, `--viz-outline-variant`, …),
  so a page drawn in them matches the bot's diagrams. Give each a fallback (`var(--viz-surface, #0B0B0C)`).
- Loads it, adds the house fonts (`lib/fonts.css`), loads each by hand, then dispatches `vizfonts` on `window`: text is
  measurable only after that, so a page that checks itself does so on that event. `font-family: var(--viz-font)` is enough.
- Waits for `window.READY === true` (30 s at most), then screenshots `#art` at `--scale`.
- Puts every text node under `#art`, in order, into the PNG's `viz-text` chunk, as with the other kinds.
- Prints each string in `window.PROBLEMS` as `page: …`, and renders all the same: a page reports what it found wrong with
  itself, and the agent reads the output before posting.

`examples/page.html` is a worked example with the check in it: a `text` with `data-max="240"` must fit that width, and one
with `data-clear="id,id"` must not touch the boxes of those elements. Close every `<defs>`: what sits in an open one is not
drawn, though its text still measures. A page with many labels is best written by a script, so its rows are read once.

### A sheet: a finding with its charts and numbers

`<div id="art" class="sheet">` gets `lib/sheet.css`, the look for any page that is more than one chart. It replaced boxed
dashboards, which look like a screenshot of a web page. `examples/sheet.html` is one to copy. It has
styles for `h1`, `.lede`, `section`, `.two` (two columns), `h2` with a `p` under it, `table`, and SVG text, plus the colours
`--a` (the accent, the bot's primary), `--on-a`, `--g1` to `--g3` (greys for everything else), `--ink`, `--soft`, `--dim`, `--rule`.

- The title is the finding, in a sentence, big. What the data is goes in the line under it.
- One accent, on the one thing the title is about, everywhere it appears. The rest is grey. No colour per series.
- No cards, borders, pills or shadows. Space and type size make the groups; thin rules only between table rows, and in the round style filled rows instead (`class="hi"` on every cell colours one).
- Label bars and dots directly, so there's no legend. Bars are thick, with your style's corners.
- Three charts at most, and only the rows and columns the finding needs. The rest goes in a file or an interactive page.
- Leave controls (tabs, sliders, checkboxes) out of a picture: nobody can click them.

## Colours: each bot's source

A bot's pictures are drawn from its own source colours: `viz.json` in the bot's directory,

```json
{ "style": "round", "source": ["#b86200", "#bbc3ff"] }
```

plus, if a bot wants it, `"colors": { "surface": "#0b0b0d", … }`: scheme roles it sets itself, which replace the scheme's in
its own renders, and `"brand": "NAME"`: the name `console`, `paper` and `sketch` print above the title (env `VIZ_BRAND`
overrides it; without one they print none). The file is found through `AGENT_ROOT` (core sets it to the bot's directory for every session), so it works wherever the shell has
`cd`'d. `--source` or `VIZ_SOURCE` override it; `--theme` skips it. With no source anywhere, `signal` (below) is used.

The scheme is Material's `SchemeCmf` (the 2026 spec), dark: one source, or two, where the second becomes tertiary. CMF
picks an error hue that clears both sources. It comes from Material Color Utilities' main branch, vendored as
`lib/mcu.js` because npm (0.4.0) doesn't have it yet; `lib/scheme.mjs` builds it and maps it onto the house style:

| house role | scheme role |
|---|---|
| background | `surface` |
| ink (text, boxes, flow edges) | `onSurface` |
| secondary text | `onSurfaceVariant` |
| muted (tags, associations) | `outline` |
| **highlight**: `evidence`/`good` edges, highlighted bars | `primary` |
| **flag**: `unknown`/`warn`, the ? roundel | `error` |
| rules / gridlines | `surfaceContainerHighest` / `surfaceContainerLow` |
| bars beside a highlighted one, banned hatch | `outlineVariant` |

The round style swaps the tinted backgrounds, text and rules for neutral greys (`NEUTRAL` in `lib/scheme.mjs`), since orange on
a tinted dark page reads as brown. Highlight and flag differ in colour as well as in line: what's proven is the bot's own colour, what isn't is CMF's
error. The dashes, weights and roundel stay as below, so a picture still reads in greyscale. Pick a source from the
bot's avatar; a second one is for an operator's or brand colour it should carry.

## House style: `signal`

The fallback with no source, and the style the source themes are built on. Swiss, one typeface, black and white plus
one signal red. Red means only one thing: **unknown / not proven**. **Always dark**: never
`signal-light` or the light exploration themes, whoever the picture is for.

| role | `signal` (dark) | `signal-light` |
|---|---|---|
| background | `#0B0B0C` | `#FFFFFF` |
| ink (text, boxes, flow + evidence edges) | `#F4F4F4` | `#000000` |
| secondary text (subs, plain edge labels) | `#D2D2D2` | `#222222` |
| muted (tags, associations, meta line) | `#8E8E93` | `#767676` |
| signal red (unknown / warn) | `#FF4A26` | `#FF2A00` |
| rules / gridlines | `#2A2A2D` | `#E6E6E6` |
| non-highlighted bars | `#4A4A4F` | `#C4C4C4` |
| banned hatch (bg / stripe) | `#141416` / `#3C3C40` | `#F2F2F2` / `#BDBDBD` |

**Type scale** (CSS px at 1×, rendered at 2×)

| use | size / weight | notes |
|---|---|---|
| diagram id (`id`) | 104 / 800 | tracking −0.04em |
| title | 44 / 700 | |
| node label | 24 / 700 | |
| node sub | 18 / 400 | |
| edge label | 17 / 500 | 17 / 650 for evidence, unknown, warn |
| outcome text | 18.5 / 400 | numerals 40 / 800 |
| tags, meta, legend | 14 / 600–700 | uppercase, tracking 0.08–0.14em |
| bar values / axis | 18 / 700, 16 / 500 | |

**Edge tones**

| tone / style | drawn as | means |
|---|---|---|
| `default` | 2px ink line, small arrow | a flow, something happened |
| `evidence` (or `good`) | 5px ink line, big arrow, bold label | what we actually observed / proof |
| `unknown` | 3.5px red dashes, red **?** roundel on the label | suspected, not proven |
| `warn` | 2px red line, bold red label | a risk or problem we know about |
| `style: dashed` | 2px dashes | informal |
| `style: association` | grey dotted line, open circles at both ends, no arrow | a connection, *not* a flow |

**Node kinds**: a node shows a tag only if its `tag` is set (other themes add numbered kind tags). `asset`, the thing it's all about, is inverted (solid ink box),
`banned`, out of use or shut out, is hatched and dimmed with a dashed border, `unknown` gets a red dashed border, `evidence` gets a heavy border.
Any other kind is a plain box. `console`, `paper` and `sketch` show the kind as the tag when `tag` isn't set, and have a colour each for
`reporter`, `seller`, `exposure`, `system` and `money`.

**Layout**: elkjs layered, orthogonal routing. Both RIGHT and DOWN are laid out and the one that fills a 16:9 box best
wins (RIGHT nearly always). Edge labels are not given to ELK; they are placed afterwards next to their own edge,
scored against nodes, other labels, group tags and crossings. A label that can't be placed cleanly gets space
reserved by ELK in a second pass.

## Legibility rules (Discord)

Discord's inline preview is about 550 px wide, so text shrinks by 550 / page width. `examples/flow.json` is 1396 CSS px
wide in the sharp style, so in the preview a 24px node label shows at ~9.5 px; people have to click to read it. To keep the preview
readable:

- ≤ 6–7 nodes, labels ≤ 4 words; put detail in `sub` and the outcome, not in edge labels.
- Edge labels ≤ ~8 words. Long labels force wider layer gaps.
- Use plain words for what happened, not internal error names.
- Split a big story into two diagrams rather than one dense one.
- A page can hold several charts in one picture, with dividers between them, but past about 900 CSS px wide its small type needs the full view, so say that in the message.

## House rules (for anything an agent posts)

Agents read this before drawing. People take in a picture faster than prose, but only a clean one.

- The house style, in both styles: dark, near-white ink, one colour for what's proven and one
  for what's unknown. Those come from the bot's source colours; without them it's `signal`'s white and red.
- About 7 nodes with short labels, since Discord shows images small.
- Every element has to answer something the message doesn't: no numbering, kind tags, legends, totals or context lines
  unless they do.
- Labels say what happened in plain words, not our internal error or field names: an arrow that says "refused
  as duplicate" only confuses.
- AGENTS.md's rules hold too: only what the message may say; check the PNG before posting.
- When checking it, fix wrapping too: each `sub` line is one short fact that fits on one line. Raise
  `--opts '{"nodeMax":400}'` if needed, since wrapped sub lines run together with the next fact at the same spacing.
- Dark stays dark: white on black is the house style. On a filled cell, every
  line in it takes the fill's own text colour. On the signal red that is black: never white or grey. In a page drawn in source colours, text on `--viz-primary` is `--viz-on-primary`, and so on.
- A hand-laid page needs its text measured, not `scrollWidth`: that equals the element's own width when a `nowrap` line runs past
  its box, so a check on it passes while the text sticks out. Measure a `Range` over each element's contents against the box's inner
  edge, on `vizfonts`, and leave what's over in `window.PROBLEMS`:

  ```js
  window.PROBLEMS = [...document.querySelectorAll('.box, .box > *')].flatMap((e) => {   // the elements that hold text
    const r = document.createRange(); r.selectNodeContents(e);
    const over = Math.max(0, ...[...r.getClientRects()].map((q) => q.right)) - (e.getBoundingClientRect().right - parseFloat(getComputedStyle(e).paddingRight));
    return over > 1 ? [`${Math.round(over)}px past its box: "${e.textContent.trim().slice(0, 40)}"`] : [];
  });
  ```
- Add up what the picture says before posting it. A reader who checks the numbers finds what was left out: when a picture
  shows 900 in and 700 out, say where the other 200 went, however small the part.
- When a label is a guess, show the evidence behind it so the reader can judge.
- An overview or a map is charts with few words, never rows of sentences set in a picture: a flow, a donut, a tree map,
  a line with dates, bars. The sentences stay in a file beside the picture: whoever asks for a picture
  doesn't want to read a table of forty rows set as an image.
- Matplotlib only for what a chart script really can't do (a heatmap of thousands of cells), in the same colours and font
  (`fonts/`).

## Fonts and licences

All fonts are under SIL OFL 1.1; licence texts are in `fonts/OFL-*.txt`.

| font | used by |
|---|---|
| Geist (variable) | the sharp style, `signal`, `signal-light` |
| Google Sans Flex (variable: weight 1-1000, width 25-151%, optical size; pinned at its roundest) | the round style |
| JetBrains Mono | code; `console`, `paper`, `sketch` |
| Space Grotesk | `console`, `paper`, `sketch` |
| Instrument Serif (regular) | `sketch` titles/labels |
| IBM Plex Mono (400–700) | pages that name it |

## Files

- `render.mjs`: the CLI. `lib/engine.js`: themes, layout, drawing. `lib/scheme.mjs`: source colours → scheme → theme
  and code theme; `lib/mcu.js`: Material Color Utilities (vendored, see Colours; Apache-2.0, `lib/mcu.LICENSE.txt`). `lib/canvas.html`, `lib/fonts.css`,
  `lib/browser.mjs`: page + Chromium plumbing.
- `charts/`: the chart helpers and their examples (all made-up data). `lib/sheet.css`: the style for sheets.
- `examples/`: `flow.json` (graph), `bars.json` (bars), `page.html` (a page placed by hand), `sheet.html` (a sheet).
- `out/`: where the commands above put their PNGs (2×); git ignores it.
