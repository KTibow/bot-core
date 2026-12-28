/* The viz engine. Runs inside the Chromium page (lib/canvas.html).
 * Takes a JSON spec + theme name, lays graphs out with ELK, places edge labels itself,
 * draws one <svg>. Exposes window.SV.render(spec, themeName, opts) -> Promise<{width,height,info}>.
 * `opts.brand` is the name console, paper and sketch print at the top left, unless the spec has its own `brand`.
 */
(() => {
  const NS = 'http://www.w3.org/2000/svg';

  // ---------------------------------------------------------------- themes
  // Every colour the renderer uses lives here. README documents the hex values.
  // "swiss" themes (signal, signal-light) are the house style: one typeface, ink + grey + one signal red.
  const THEMES = {
    signal: {
      swiss: true, dark: true,
      bg: '#0B0B0C', panel: '#0B0B0C', line: '#2A2A2D', grid: '#161618',
      ink: '#F4F4F4', ink2: '#D2D2D2', muted: '#8E8E93', sig: '#FF4A26',
      hatchBg: '#141416', hatchFg: '#3C3C40', bar: '#4A4A4F',
      sans: 'Geist', mono: 'Geist',
      tones: { default: '#F4F4F4', evidence: '#F4F4F4', unknown: '#FF4A26', muted: '#8E8E93', warn: '#FF4A26', good: '#F4F4F4' },
    },
    'signal-light': {
      swiss: true, dark: false,
      bg: '#FFFFFF', panel: '#FFFFFF', line: '#E6E6E6', grid: '#F2F2F2',
      ink: '#000000', ink2: '#222222', muted: '#767676', sig: '#FF2A00',
      hatchBg: '#F2F2F2', hatchFg: '#BDBDBD', bar: '#C4C4C4',
      sans: 'Geist', mono: 'Geist',
      tones: { default: '#000000', evidence: '#000000', unknown: '#FF2A00', muted: '#767676', warn: '#FF2A00', good: '#000000' },
    },
    // exploration themes (colour-coded kinds), kept as options
    console: {
      dark: true,
      bg: '#111315', panel: '#16191C', line: '#2C3137', grid: '#1A1D21',
      ink: '#ECEEF0', ink2: '#B7BDC4', muted: '#858C95',
      sans: 'Space Grotesk', mono: 'JetBrains Mono',
      kinds: {
        reporter: '#6EA8FE', asset: '#FFD23F', exposure: '#FF9E3D', seller: '#B79CFF',
        banned: '#7D848C', evidence: '#3DDC97', unknown: '#FF4D4F', neutral: '#9AA1A9',
        system: '#5ED3F3', money: '#3DDC97',
      },
      tones: { default: '#A4ABB3', evidence: '#3DDC97', unknown: '#FF4D4F', muted: '#6F7680', warn: '#FF9E3D', good: '#3DDC97' },
      fillMix: 0.09, strokeMix: 0.55,
    },
    paper: {
      dark: false,
      bg: '#F4F5F7', panel: '#FFFFFF', line: '#D5D8DD', grid: '#E9EBEE',
      ink: '#0E1013', ink2: '#3A3F46', muted: '#6B717A',
      sans: 'Space Grotesk', mono: 'JetBrains Mono',
      kinds: {
        reporter: '#1F5BD8', asset: '#B98900', exposure: '#D35F00', seller: '#6A3FD0',
        banned: '#6B7280', evidence: '#0B8A57', unknown: '#E0201B', neutral: '#5B616A',
        system: '#0A7EA4', money: '#0B8A57',
      },
      tones: { default: '#3A3F46', evidence: '#0B8A57', unknown: '#E0201B', muted: '#8A9099', warn: '#D35F00', good: '#0B8A57' },
      fillMix: 0.07, strokeMix: 0.75,
    },
    sketch: {
      dark: false, rough: true,
      bg: '#FFFFFF', panel: '#FFFFFF', line: '#C9D3E3', grid: '#E3EAF5',
      ink: '#14181F', ink2: '#3B4250', muted: '#6A7383',
      sans: 'Instrument Serif', mono: 'JetBrains Mono', titleSize: 44, labelFont: 'Instrument Serif', labelSize: 25,
      kinds: {
        reporter: '#1F5BD8', asset: '#C79200', exposure: '#E06A00', seller: '#7B3FE4',
        banned: '#6B7280', evidence: '#0B8A57', unknown: '#E0201B', neutral: '#5B616A',
        system: '#0A7EA4', money: '#0B8A57',
      },
      tones: { default: '#14181F', evidence: '#0B8A57', unknown: '#E0201B', muted: '#6A7383', warn: '#E06A00', good: '#0B8A57' },
      fillMix: 0.16, strokeMix: 1,
    },
  };

  // ---------------------------------------------------------------- helpers
  const hex = (c) => { const n = parseInt(c.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
  const mix = (a, b, t) => { const A = hex(a), B = hex(b); return '#' + A.map((v, i) => Math.round(v * t + B[i] * (1 - t)).toString(16).padStart(2, '0')).join(''); };
  const el = (tag, attrs = {}, parent) => {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) e.setAttribute(k, v);
    if (parent) parent.appendChild(e);
    return e;
  };
  const ctx = document.createElement('canvas').getContext('2d');
  const fontStr = (f) => `${f.style || 'normal'} ${f.weight || 400} ${f.size}px "${f.family}"`;
  // letter-spacing (em) is not seen by measureText, so add it per character
  const measure = (text, f) => { ctx.font = typeof f === 'string' ? f : fontStr(f); return ctx.measureText(text).width + (f.ls ? f.ls * f.size * [...text].length : 0); };
  function wrap(text, f, maxW) {
    const out = [];
    for (const para of String(text).split('\n')) {
      const words = para.split(/ +/);
      let line = '';
      for (const w of words) {
        const t = line ? line + ' ' + w : w;
        if (!line || measure(t, f) <= maxW) line = t;
        else { out.push(line); line = w; }
      }
      out.push(line);
    }
    // avoid a lone short last word ("orphan") when there is room to rebalance
    if (out.length > 1) {
      const last = out[out.length - 1];
      if (last.split(' ').length === 1 && out[out.length - 2].split(' ').length > 2) {
        const prev = out[out.length - 2].split(' ');
        const moved = prev.pop() + ' ' + last;
        if (measure(moved, f) <= maxW) { out[out.length - 2] = prev.join(' '); out[out.length - 1] = moved; }
      }
    }
    return out;
  }
  /** Small labels are capitals in every style but the round one. */
  const caps = (s, T) => (T.round ? s : s.toUpperCase());
  const widest = (lines, f) => Math.max(0, ...lines.map((l) => measure(l, f)));
  function text(parent, x, y, lines, f, fill, attrs = {}) {
    const t = el('text', { x, y, fill, 'font-family': `"${f.family}"`, 'font-size': f.size, 'font-weight': f.weight || 400, 'font-style': f.style, 'letter-spacing': f.ls ? `${f.ls}em` : undefined, ...attrs }, parent);
    (Array.isArray(lines) ? lines : [lines]).forEach((l, i) => {
      const s = el('tspan', { x, dy: i ? f.lh : 0 }, t); s.textContent = l;
    });
    return t;
  }

  // Primitive drawing that the sketch theme swaps for rough.js strokes.
  function prims(svg, T) {
    if (T.rough && window.rough) {
      const rc = window.rough.svg(svg);
      let seed = 7;
      const o = (x) => ({ seed: seed++, roughness: 1.1, bowing: 0.6, strokeWidth: 1.6, ...x });
      return {
        rect: (g, x, y, w, h, a) => {
          const n = rc.rectangle(x, y, w, h, o({ stroke: a.stroke || 'none', fill: a.hatch ? (a.hatchColor || a.stroke) : (a.fill !== 'none' ? a.fill : undefined), fillStyle: a.hatch ? 'hachure' : 'solid', hachureGap: 8, fillWeight: 0.9, strokeLineDash: a.dash, strokeWidth: a.sw || 1.6 }));
          g.appendChild(n); return n;
        },
        path: (g, d, a) => {
          const n = rc.path(d, o({ stroke: a.stroke, strokeWidth: a.sw || 1.8, strokeLineDash: a.dash, roughness: 0.9 }));
          g.appendChild(n); return n;
        },
      };
    }
    return {
      rect: (g, x, y, w, h, a) => el('rect', { x, y, width: w, height: h, rx: a.rx ?? 3, fill: a.hatch ? 'url(#hatch)' : (a.fill || 'none'), stroke: a.stroke || 'none', 'stroke-width': a.sw || 1.5, 'stroke-dasharray': a.dash ? a.dash.join(' ') : undefined }, g),
      path: (g, d, a) => el('path', { d, fill: 'none', stroke: a.stroke, 'stroke-width': a.sw || 1.75, 'stroke-dasharray': a.dash ? a.dash.join(' ') : undefined, 'stroke-linecap': a.dash && a.dash[0] < 2 ? 'round' : 'butt', 'stroke-linejoin': a.r === 0 ? 'miter' : 'round' }, g),
    };
  }

  // Orthogonal polyline -> path with rounded bends (r = 0 gives square corners)
  function roundedPath(pts, r = 9) {
    let d = `M${pts[0].x},${pts[0].y}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const p = pts[i - 1], c = pts[i], n = pts[i + 1];
      const d1 = Math.hypot(c.x - p.x, c.y - p.y), d2 = Math.hypot(n.x - c.x, n.y - c.y);
      const rr = Math.min(r, d1 / 2, d2 / 2);
      if (rr < 0.5) { d += ` L${c.x},${c.y}`; continue; }
      const a = { x: c.x - ((c.x - p.x) / d1) * rr, y: c.y - ((c.y - p.y) / d1) * rr };
      const b = { x: c.x + ((n.x - c.x) / d2) * rr, y: c.y + ((n.y - c.y) / d2) * rr };
      d += ` L${a.x},${a.y} Q${c.x},${c.y} ${b.x},${b.y}`;
    }
    const L = pts[pts.length - 1];
    return d + ` L${L.x},${L.y}`;
  }

  // ---------------------------------------------------------------- fonts per theme
  function fonts(T) {
    // the round style: the sizes and weights of charts/chart.mjs, so a diagram and a chart look like one hand
    if (T.round) {
      const f = (size, weight, lh) => ({ family: T.sans, size, weight, lh });
      return { num: f(104, 850, 104), title: f(54, 850, 60), brand: f(28, 500, 34), tag: f(22, 650, 28), label: f(31, 780, 36), sub: f(24, 500, 30), edge: f(24, 600, 30), edgeB: f(24, 720, 30),
        outTag: f(28, 780, 34), verdict: f(28, 780, 34), out: f(26, 500, 35), outNum: f(44, 850, 44), legend: f(24, 600, 30), axis: f(28, 650, 32), value: f(34, 780, 38), q: f(22, 850, 24) };
    }
    if (T.swiss) {
      const G = T.sans;
      return {
        num: { family: G, size: 104, weight: 800, ls: -0.04, lh: 104 },
        title: { family: G, size: 44, weight: 700, ls: -0.02, lh: 48 },
        brand: { family: G, size: 14, weight: 600, ls: 0.14, lh: 18 },
        tag: { family: G, size: 14, weight: 600, ls: 0.08, lh: 18 },
        label: { family: G, size: 24, weight: 700, ls: -0.01, lh: 28 },
        sub: { family: G, size: 18, weight: 400, lh: 23 },
        edge: { family: G, size: 17, weight: 500, lh: 21 },
        edgeB: { family: G, size: 17, weight: 650, lh: 21 },
        outTag: { family: G, size: 14, weight: 700, ls: 0.14, lh: 18 },
        verdict: { family: G, size: 15, weight: 800, ls: 0.14, lh: 18 },
        out: { family: G, size: 18.5, weight: 400, lh: 25 },
        outNum: { family: G, size: 40, weight: 800, lh: 40 },
        legend: { family: G, size: 14, weight: 600, ls: 0.08, lh: 18 },
        axis: { family: G, size: 16, weight: 500, lh: 18 },
        value: { family: G, size: 18, weight: 700, lh: 20 },
        q: { family: G, size: 19, weight: 800, lh: 20 },
      };
    }
    const S = T.sans, M = T.mono;
    const serif = S === 'Instrument Serif';
    return {
      brand: { family: M, size: 13, weight: 500, ls: 0.16, lh: 16 },
      title: { family: T.titleFont || S, size: T.titleSize || 36, weight: T.titleWeight || 600, lh: 42 },
      idTag: { family: M, size: 22, weight: 700, lh: 26 },
      tag: { family: M, size: 13, weight: 600, ls: 0.12, lh: 16 },
      label: { family: T.labelFont || S, size: T.labelSize || 22, weight: T.labelFont ? 400 : 600, lh: (T.labelSize || 22) + 5 },
      sub: { family: serif ? M : S, size: serif ? 15.5 : 17.5, weight: 400, lh: 22 },
      edge: { family: M, size: 15.5, weight: 500, lh: 20 },
      edgeB: { family: M, size: 15.5, weight: 600, lh: 20 },
      outTag: { family: M, size: 14, weight: 700, ls: 0.14, lh: 18 },
      verdict: { family: M, size: 14, weight: 700, ls: 0.1, lh: 18 },
      out: { family: serif ? M : S, size: serif ? 16.5 : 19, weight: 400, lh: 26 },
      legend: { family: M, size: 13.5, weight: 500, lh: 18 },
      axis: { family: M, size: 15, weight: 500, lh: 18 },
      value: { family: M, size: 17, weight: 600, lh: 20 },
      q: { family: M, size: 16, weight: 800, lh: 20 },
    };
  }

  // ---------------------------------------------------------------- geometry
  const overlap = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const segHits = (r, p, q) => Math.max(p.x, q.x) >= r.x && Math.min(p.x, q.x) <= r.x + r.w && Math.max(p.y, q.y) >= r.y && Math.min(p.y, q.y) <= r.y + r.h;
  const inflate = (r, d) => ({ x: r.x - d, y: r.y - d, w: r.w + 2 * d, h: r.h + 2 * d });

  // ---------------------------------------------------------------- graph
  async function renderGraph(spec, T, F, opts) {
    const kc = (k) => (T.kinds ? T.kinds[k] || T.kinds.neutral : T.ink);
    const PAD = T.round ? { x: 26, top: 20, bottom: 23 } : T.swiss ? { x: 16, top: 14, bottom: 16 } : { x: 18, top: 14, bottom: 16 };
    const NODE_MAX = opts.nodeMax || spec.nodeMax || (T.round ? 360 : 250), NODE_MIN = T.swiss ? 150 : 170;
    const LABEL_MAX = opts.labelMax || (T.round ? 340 : 240);
    const numbered = T.swiss && spec.numbered === true;

    // --- measure nodes
    const nodes = new Map();
    spec.nodes.forEach((n, i) => {
      const subs = n.sub == null ? [] : Array.isArray(n.sub) ? n.sub : [n.sub];
      const inner = (n.width || NODE_MAX) - 2 * PAD.x;
      const kindTag = caps(T.swiss ? n.tag || '' : n.tag || n.kind || '', T);
      const tag = numbered ? `${String(n.num ?? i + 1).padStart(2, '0')}  ${kindTag}` : kindTag;
      const L = wrap(n.label, F.label, inner);
      const S = subs.flatMap((s) => wrap(s, F.sub, inner));
      const tagW = measure(tag, F.tag) + (T.swiss ? 0 : 22);
      const w = n.width || Math.max(NODE_MIN, Math.ceil(Math.max(widest(L, F.label), widest(S, F.sub), tagW) + 2 * PAD.x));
      const h = PAD.top + (tag ? F.tag.lh + 8 : 0) + L.length * F.label.lh + (S.length ? 6 + S.length * F.sub.lh : 0) + PAD.bottom;
      nodes.set(n.id, { ...n, tag, L, S, w, h: Math.ceil(h) });
    });
    const groups = new Map((spec.groups || []).map((g) => [g.id, { ...g, tag: caps(g.label || '', T) }]));

    // --- edges (labels are placed after layout, not by ELK: ELK label dummies make layouts very wide)
    const edges = (spec.edges || []).map((e, i) => {
      let label = e.label || '';
      const tone = e.tone || (e.style === 'association' ? 'muted' : 'default');
      const q = tone === 'unknown';
      if (q) label = label.replace(/^\?\s*/, '');
      const lf = tone === 'evidence' || tone === 'unknown' || tone === 'warn' ? F.edgeB : F.edge;
      return { ...e, i, id: 'e' + i, tone, q, label, lf };
    });

    // --- layout candidates: try RIGHT and DOWN, keep the one that fills a 16:9 box best
    const forced = spec.direction || opts.direction;
    const dirs = forced ? [forced.toUpperCase()] : ['RIGHT', 'DOWN'];
    const tried = [];
    let best = null;
    for (const dir of dirs) {
      let btw = (dir === 'RIGHT' ? 70 : 56) + (T.round ? 14 : 0);
      let cand;
      const elkLab = new Set();
      for (let pass = 0; pass < 4; pass++) {
        const lay = await layoutOnce(dir, btw, elkLab);
        const pl = placeLabels(lay, dir);
        cand = { dir, btw, lay, pl, elk: elkLab.size };
        if (!pl.bad || pass === 3) break;
        // first let ELK reserve room for the labels that did not fit, then widen the layer gaps
        const fresh = pl.badEdges.filter((id) => !elkLab.has(id));
        if (fresh.length) fresh.forEach((id) => elkLab.add(id)); else btw += 40;
      }
      cand.page = composePage(cand);
      cand.score = Math.min(1600 / cand.page.W, 900 / cand.page.H) - (cand.pl.bad ? 0.2 : 0);
      tried.push(`${dir} ${cand.page.W}x${cand.page.H} btw=${cand.btw} elkLabels=${cand.elk} bad=${cand.pl.bad}${cand.pl.badIds.length ? '[' + cand.pl.badIds.join(',') + ']' : ''} score=${cand.score.toFixed(3)}`);
      if (!best || cand.score > best.score + 1e-6) best = cand;
    }

    function elkLabel(e) {
      const qw = e.q ? (T.round ? 36 : 30) : 0;
      const lines = wrap(e.label, e.lf, 170 - qw);
      return { id: e.id + 'l', text: e.label, lines, width: Math.ceil(widest(lines, e.lf) + qw + 12), height: lines.length * e.lf.lh + 8 };
    }
    async function layoutOnce(dir, btw, elkLab = new Set()) {
      const elkNode = (n) => ({ id: n.id, width: n.w, height: n.h });
      const rootChildren = [];
      const gChildren = new Map([...groups.keys()].map((k) => [k, []]));
      for (const n of nodes.values()) (n.group && gChildren.has(n.group) ? gChildren.get(n.group) : rootChildren).push(elkNode(n));
      for (const [gid] of groups) rootChildren.push({
        id: gid, children: gChildren.get(gid),
        layoutOptions: { 'elk.padding': T.round ? `[top=${F.tag.lh + 32},left=24,bottom=24,right=24]` : `[top=${F.tag.lh + 26},left=16,bottom=16,right=16]`, 'elk.spacing.nodeNode': T.round ? 28 : 24 },
      });
      const graph = {
        id: 'root',
        layoutOptions: {
          'elk.algorithm': 'layered',
          'elk.direction': dir,
          'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
          'elk.edgeRouting': 'ORTHOGONAL',
          'elk.layered.spacing.nodeNodeBetweenLayers': btw,
          'elk.layered.spacing.edgeNodeBetweenLayers': Math.round(btw / 2.6),
          'elk.layered.spacing.edgeEdgeBetweenLayers': 16,
          'elk.spacing.nodeNode': dir === 'RIGHT' ? 44 : 40,
          'elk.spacing.edgeNode': 26,
          'elk.spacing.edgeEdge': 20,
          'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
          'elk.layered.crossingMinimization.semiInteractive': 'true',
          'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
          'elk.layered.thoroughness': 30,
          'elk.layered.mergeEdges': 'false',
          'elk.edgeLabels.placement': 'CENTER',
          'elk.spacing.edgeLabel': 6,
          ...(opts.elk || {}), ...(spec.elk || {}),
        },
        children: rootChildren,
        edges: edges.map((e) => ({
          id: e.id, sources: [e.from], targets: [e.to],
          labels: elkLab.has(e.id) ? [elkLabel(e)] : undefined,
          layoutOptions: e.style === 'association' ? { 'elk.layered.priority.direction': 0 } : {},
        })),
      };
      const out = await new ELK().layout(graph);
      const abs = new Map();
      const walk = (n, ox, oy) => {
        const x = ox + (n.x || 0), y = oy + (n.y || 0);
        abs.set(n.id, { x, y, w: n.width, h: n.height });
        (n.children || []).forEach((c) => walk(c, x, y));
      };
      walk(out, 0, 0);
      const routes = new Map(), fixed = new Map();
      for (const e of edges) {
        const oe = out.edges.find((x) => x.id === e.id);
        if (!oe || !oe.sections) continue;
        let off = { x: 0, y: 0 };
        if (oe.container && oe.container !== 'root' && abs.get(oe.container)) off = abs.get(oe.container);
        if (elkLab.has(e.id) && oe.labels && oe.labels[0]) {
          const L = oe.labels[0], m = elkLabel(e);
          fixed.set(e.id, { r: { x: L.x + off.x, y: L.y + off.y, w: m.width, h: m.height }, lines: m.lines, c: 0 });
        }
        routes.set(e.id, oe.sections.map((s) => [s.startPoint, ...(s.bendPoints || []), s.endPoint].map((p) => ({ x: p.x + off.x, y: p.y + off.y }))));
      }
      const segs = [];
      for (const [id, secs] of routes) for (const pts of secs) for (let k = 1; k < pts.length; k++) segs.push({ id, p: pts[k - 1], q: pts[k] });
      // group tags: slide along the top band to a gap between crossing edges, else mask them
      const gtags = new Map();
      for (const [gid, g] of groups) {
        const a = abs.get(gid); if (!a || !g.tag) continue;
        const tw = measure(g.tag, F.tag) + 8, y0 = a.y + (T.round ? 14 : 8), y1 = y0 + 6 + F.tag.lh;
        const blocked = segs.filter(({ p, q }) => Math.max(p.y, q.y) >= y0 && Math.min(p.y, q.y) <= y1 && Math.max(p.x, q.x) >= a.x && Math.min(p.x, q.x) <= a.x + a.w)
          .map(({ p, q }) => [Math.min(p.x, q.x) - 8, Math.max(p.x, q.x) + 8]).sort((u, v) => u[0] - v[0]);
        const inset = T.round ? 26 : 14;
        let x = a.x + inset, ok = false;
        for (const [b0, b1] of [...blocked, [a.x + a.w - 12, 1e9]]) { if (b0 - x >= tw) { ok = true; break; } x = Math.max(x, b1); }
        if (!ok) x = a.x + inset;
        gtags.set(gid, { x, y: y0, w: tw, h: y1 - y0, mask: !ok });
      }
      return { out, abs, routes, segs, gtags, fixed, gw: out.width, gh: out.height };
    }

    // Place each edge label beside one of its own segments, scoring overlaps with nodes,
    // other labels, group tags and crossings with other edges. Longest labels go first.
    function placeLabels(lay, dir) {
      const nodeRects = [...nodes.keys()].map((id) => inflate(lay.abs.get(id), 6));
      const groupRects = [...groups.keys()].map((id) => lay.abs.get(id)).filter(Boolean);
      const tagRects = [...lay.gtags.values()].map((r) => inflate(r, 2));
      const placed = new Map();
      const taken = [];
      let bad = 0; const badIds = [], badEdges = [];
      for (const [id, f] of lay.fixed) { placed.set(id, f); taken.push(f.r); }
      const order = edges.filter((e) => e.label && lay.routes.has(e.id) && !lay.fixed.has(e.id)).sort((a, b) => b.label.length - a.label.length);
      for (const e of order) {
        const own = lay.routes.get(e.id).flatMap((pts) => pts.slice(1).map((q, k) => ({ p: pts[k], q })));
        const others = lay.segs.filter((s) => s.id !== e.id);
        const qw = e.q ? (T.round ? 36 : 30) : 0;
        const widths = new Set([LABEL_MAX, 180, 130]);
        for (const s of own) { const L = Math.abs(s.q.x - s.p.x); if (L > 160) widths.add(Math.min(L - 24, 560)); }
        let bestC = null;
        for (const ww of widths) {
          const lines = wrap(e.label, e.lf, ww - qw);
          const w = Math.ceil(widest(lines, e.lf) + qw + 12), h = lines.length * e.lf.lh + 8;
          for (const s of own) {
            const horiz = Math.abs(s.p.y - s.q.y) < 0.5;
            const len = Math.hypot(s.q.x - s.p.x, s.q.y - s.p.y);
            if (len < 14) continue;
            const pos = [];
            if (horiz) {
              const x0 = Math.min(s.p.x, s.q.x), x1 = Math.max(s.p.x, s.q.x), y = s.p.y;
              const xs = [(x0 + x1) / 2 - w / 2, x0 + 8, x1 - 8 - w]; for (let x = x0 + 8; x < x1 - 8 - w; x += 20) xs.push(x);
              for (const x of xs) for (const yy of [y - h - 5, y + 6]) pos.push({ x, y: yy });
            } else {
              const y0 = Math.min(s.p.y, s.q.y), y1 = Math.max(s.p.y, s.q.y), x = s.p.x;
              const ys = [(y0 + y1) / 2 - h / 2, y0 + 8, y1 - 8 - h]; for (let yy = y0 + 8; yy < y1 - 8 - h; yy += 20) ys.push(yy);
              for (const yy of ys) for (const xx of [x + 8, x - 8 - w]) pos.push({ x: xx, y: yy });
            }
            for (const p of pos) {
              const r = { x: p.x, y: p.y, w, h };
              let c = 0;
              for (const n of nodeRects) { const o = overlap(r, n); if (o) c += 5000 + o * 4; }
              for (const t of taken) { const o = overlap(inflate(r, 4), t); if (o) c += 5000 + o * 4; }
              for (const t of tagRects) if (overlap(r, t)) c += 3000;
              for (const o of others) if (segHits(inflate(r, 2), o.p, o.q)) c += 1500;
              for (const o of own) if (o !== s && segHits(inflate(r, -2), o.p, o.q)) c += 250;
              for (const g of groupRects) { const o = overlap(r, g); if (o > 0 && o < w * h - 1) c += 400; }
              // stay near the drawing; prefer few lines and long anchor segments
              const outX = Math.max(0, -r.x, r.x + r.w - lay.gw), outY = Math.max(0, -r.y, r.y + r.h - lay.gh);
              c += (outX + outY) * 3 + lines.length * 14 - Math.min(len, 400) * 0.15;
              if (horiz && w > len + 10) c += (w - len) * 0.6;
              if (!bestC || c < bestC.c) bestC = { c, r, lines, seg: s };
            }
          }
        }
        if (!bestC) continue;
        if (bestC.c >= 1400) { bad++; badEdges.push(e.id); badIds.push(e.label.slice(0, 18) + '=' + Math.round(bestC.c)); }
        placed.set(e.id, bestC);
        taken.push(bestC.r);
      }
      return { placed, bad, badIds, badEdges };
    }

    function composePage(cand) {
      const { lay, pl } = cand;
      // drawing bbox includes labels that stick out of the ELK box
      let bx0 = 0, by0 = 0, bx1 = lay.gw, by1 = lay.gh;
      for (const { r } of pl.placed.values()) { bx0 = Math.min(bx0, r.x); by0 = Math.min(by0, r.y); bx1 = Math.max(bx1, r.x + r.w); by1 = Math.max(by1, r.y + r.h); }
      const gw = bx1 - bx0, gh = by1 - by0;
      const M = T.swiss ? 56 : 44;
      const head = headerMeasure(spec, T, F);
      const side = !!spec.outcome && gh > gw * 0.78 && !opts.outcomeBelow;
      const legendItems = legendFor(spec, edges, T);
      const outW = side ? 380 : Math.max(gw, 900);
      const ob = spec.outcome ? measureOutcome(spec.outcome, T, F, outW, side) : null;
      const graphTop = M + head.h + (T.swiss ? 36 : 26);
      const contentW = side ? gw + 48 + outW : Math.max(gw, outW, head.w);
      const legendH = legendItems.length && !side ? 50 : 0;
      const sideLegendH = side && legendItems.length ? 30 + legendItems.length * 28 : 0;
      const bodyH = side ? Math.max(gh, ob.h + sideLegendH) : gh + (ob ? 36 + ob.h : 0);
      return {
        M, head, side, legendItems, outW, ob, graphTop, contentW, gw, gh, bx0, by0,
        W: Math.ceil(contentW + 2 * M), H: Math.ceil(graphTop + bodyH + legendH + M - 6),
      };
    }

    // ---------------------------------------------------------------- draw the chosen layout
    const { lay, pl, page } = best;
    const { M, side, legendItems, outW, ob, graphTop, contentW, gw, gh, W, H } = page;
    const svg = el('svg', { xmlns: NS, width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    const P = prims(svg, T);
    const defs = el('defs', {}, svg);
    const hp = el('pattern', { id: 'hatch', width: 7, height: 7, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }, defs);
    el('rect', { width: 7, height: 7, fill: T.swiss ? T.hatchBg : mix(T.kinds.banned, T.bg, 0.10) }, hp);
    el('line', { x1: 0, y1: 0, x2: 0, y2: 7, stroke: T.swiss ? T.hatchFg : mix(T.kinds.banned, T.bg, 0.35), 'stroke-width': 2 }, hp);
    el('rect', { width: W, height: H, fill: T.bg }, svg);
    if (T.dark && !T.swiss) drawDots(svg, W, H, T);
    if (T.rough) drawGraphPaper(svg, W, H, T);
    drawHeader(svg, spec, T, F, M, M, W - 2 * M);

    const gx = M - page.bx0 + (side ? 0 : Math.max(0, (contentW - gw) / 2)), gy = graphTop - page.by0;
    const G = el('g', { transform: `translate(${gx},${gy})` }, svg);
    const Lg = el('g', {}, G), Le = el('g', {}, G), Ln = el('g', {}, G), Ll = el('g', {}, G);

    // groups
    for (const [gid, g] of groups) {
      const a = lay.abs.get(gid); if (!a) continue;
      if (T.swiss) el('rect', { x: a.x, y: a.y, width: a.w, height: a.h, rx: T.round ? 40 : undefined, fill: T.round ? T.colors.surfaceContainerLow : 'none', stroke: T.round ? 'none' : T.muted, 'stroke-width': 1.5, 'stroke-dasharray': '2 5', 'stroke-linecap': 'round' }, Lg);
      else P.rect(Lg, a.x, a.y, a.w, a.h, { stroke: mix(T.muted, T.bg, 0.6), fill: T.dark ? mix(T.ink, T.bg, 0.025) : mix(T.ink, T.bg, 0.02), dash: [2, 5], sw: 1.5, rx: 6 });
      const t = lay.gtags.get(gid);
      if (t) {
        if (t.mask) el('rect', { x: t.x - 4, y: t.y, width: t.w + 4, height: t.h, fill: T.round ? T.colors.surfaceContainerLow : T.bg }, Ll);
        text(Ll, t.x + 2, t.y + 6 + F.tag.size, g.tag, F.tag, T.muted);
      }
    }
    // nodes
    for (const n of nodes.values()) {
      const a = lay.abs.get(n.id);
      if (T.swiss) drawSwissNode(Ln, n, a, T, F, PAD);
      else drawColourNode(Ln, P, n, a, T, F, PAD, kc);
    }
    // edges
    for (const e of edges) {
      const secs = lay.routes.get(e.id); if (!secs) continue;
      const col = T.tones[e.tone] || T.tones.default;
      const assoc = e.style === 'association';
      const heavy = e.tone === 'evidence' || e.tone === 'good';
      const sw = T.round ? (heavy ? 13 : e.tone === 'unknown' ? 7 : assoc ? 6 : 7) : T.swiss ? (heavy ? 5 : e.tone === 'unknown' ? 3.5 : assoc ? 2.5 : 2) : (e.tone === 'unknown' || heavy ? 2.25 : assoc ? 2 : 1.75);
      const dash = assoc ? [0.5, T.round ? 13 : 6] : e.tone === 'unknown' ? (T.round ? [8, 15] : T.swiss ? [10, 7] : [8, 6]) : e.style === 'dashed' ? (T.round ? [8, 15] : [7, 5]) : e.style === 'dotted' ? [0.5, T.round ? 14 : 6] : null;
      const hl = T.round ? (heavy ? 27 : 20) : T.swiss ? (heavy ? 18 : e.tone === 'unknown' ? 15 : 12) : 13, hw = T.round ? (heavy ? 16 : 12) : T.swiss ? (heavy ? 10 : e.tone === 'unknown' ? 8 : 6) : 6.5;
      for (const pts0 of secs) {
        // A final segment shorter than the arrowhead makes the head sit on the bend and graze the box side
        // instead of pointing into it. Pull the last bend back so the head always has a straight run of its own
        // length plus a little into the box.
        const pts = pts0.map((p) => ({ ...p }));
        if (!assoc && pts.length >= 4) {
          const n = pts.length, E = pts[n - 1], A = pts[n - 2], B = pts[n - 3];
          const L = Math.hypot(E.x - A.x, E.y - A.y), need = hl + (T.round ? 22 : 12);
          if (L > 0 && L < need) {
            const ux0 = (E.x - A.x) / L, uy0 = (E.y - A.y) / L;
            const nx = E.x - ux0 * need, ny = E.y - uy0 * need;
            if (Math.abs(ux0) > Math.abs(uy0)) { A.x = nx; if (Math.abs(B.x - pts0[n - 2].x) < 0.5) B.x = nx; }
            else { A.y = ny; if (Math.abs(B.y - pts0[n - 2].y) < 0.5) B.y = ny; }
          }
        }
        const end = pts[pts.length - 1], pre = pts[pts.length - 2];
        const len = Math.hypot(end.x - pre.x, end.y - pre.y) || 1;
        const ux = (end.x - pre.x) / len, uy = (end.y - pre.y) / len;
        // the rounded head's outline reaches past its tip, and the boxes are drawn over it: stop short of the box
        if (T.round && !assoc) { const back = heavy ? 13 : 10; end.x -= ux * back; end.y -= uy * back; }
        const drawPts = pts.map((p) => ({ ...p }));
        if (!assoc) drawPts[drawPts.length - 1] = { x: end.x - ux * (hl - 2), y: end.y - uy * (hl - 2) };
        const r = T.round ? 28 : T.swiss ? 0 : 9;
        if (T.swiss) el('path', { d: roundedPath(drawPts, r), fill: 'none', stroke: col, 'stroke-width': sw, 'stroke-dasharray': dash ? dash.join(' ') : undefined, 'stroke-linecap': T.round || assoc || e.style === 'dotted' ? 'round' : 'butt', 'stroke-linejoin': T.round ? 'round' : 'miter' }, Le);
        else P.path(Le, roundedPath(drawPts, r), { stroke: col, sw, dash });
        if (assoc && T.round) {
          // no rings: the dots run into the boxes
        } else if (assoc) {
          for (const p of [pts[0], end]) el('circle', { cx: p.x, cy: p.y, r: T.swiss ? 4.5 : 4, fill: T.bg, stroke: col, 'stroke-width': 2 }, Le);
        } else if (T.swiss) {
          const bx = end.x - ux * hl, by = end.y - uy * hl;
          el('path', { d: `M${end.x},${end.y} L${bx - uy * hw},${by + ux * hw} L${bx + uy * hw},${by - ux * hw} Z`, fill: col, ...(T.round ? { stroke: col, 'stroke-width': heavy ? 12 : 9, 'stroke-linejoin': 'round' } : {}) }, Le);
        } else {
          const bx = end.x - ux * hl, by = end.y - uy * hl;
          el('path', { d: `M${end.x},${end.y} L${bx - uy * hw},${by + ux * hw} L${end.x - ux * hl * 0.72},${end.y - uy * hl * 0.72} L${bx + uy * hw},${by - ux * hw} Z`, fill: col }, Le);
        }
      }
      // label
      const p = pl.placed.get(e.id);
      if (p) {
        const { r, lines } = p;
        el('rect', { x: r.x, y: r.y, width: r.w, height: r.h, fill: T.bg, rx: T.round ? 10 : undefined, opacity: T.swiss ? 1 : 0.94 }, Ll);
        let tx = r.x + 6;
        if (e.q) {
          const cy = r.y + Math.min(r.h, 34) / 2 + 1;
          el('circle', { cx: tx + 12, cy, r: T.round ? 15 : 12.5, fill: col }, Ll);
          text(Ll, tx + 12, cy + (T.round ? 7.5 : 6.5), '?', F.q, T.bg, { 'text-anchor': 'middle' });
          tx += T.round ? 36 : 30;
        }
        const lcol = assoc || e.tone === 'muted' ? T.muted : e.tone === 'default' ? T.ink2 : col;
        text(Ll, tx, r.y + 4 + e.lf.size * 0.95, lines, e.lf, lcol);
      }
    }

    // outcome + legend
    if (ob) {
      const ox = side ? M + gw + 48 : M, oy = side ? graphTop : graphTop + gh + 36;
      drawOutcome(svg, P, spec.outcome, T, F, ox, oy, side ? outW : contentW, side);
    }
    if (legendItems.length) {
      if (side) drawLegend(svg, legendItems, T, F, M + gw + 48, graphTop + ob.h + 40, true);
      else drawLegend(svg, legendItems, T, F, M, H - M + 4);
    }
    return { svg, info: { chosen: `${best.dir}`, tried } };
  }

  function drawSwissNode(g, n, a, T, F, PAD) {
    const banned = n.kind === 'banned', invert = n.kind === 'asset' || n.invert, unknown = n.kind === 'unknown', strong = n.kind === 'evidence';
    const block = T.round && !invert && !banned; // the round style's boxes are filled blocks with no outline
    const fill = invert ? T.ink : banned ? 'url(#hatch)' : block ? (strong ? T.colors.primary : T.colors.surfaceContainerHighest) : T.bg;
    const stroke = banned ? T.muted : unknown ? T.sig : block ? 'none' : T.ink;
    el('rect', { x: a.x, y: a.y, width: a.w, height: a.h, rx: T.round ? 28 : undefined, fill, stroke, 'stroke-width': banned ? 2 : strong ? 4.5 : 2.5, 'stroke-dasharray': banned || unknown ? '6 4' : undefined }, g);
    const fg = block && strong ? T.colors.onPrimary : invert ? T.bg : banned ? mix(T.ink, T.bg, 0.78) : T.ink;
    const tagC = unknown ? T.sig : invert ? mix(T.bg, T.ink, 0.72) : T.muted;
    const subC = block && strong ? T.colors.onPrimary : invert ? mix(T.bg, T.ink, 0.85) : banned ? mix(T.ink2, T.bg, 0.75) : T.ink2;
    let y = a.y + PAD.top;
    if (n.tag) { text(g, a.x + PAD.x, y + F.tag.size, n.tag, F.tag, tagC); y += F.tag.lh + 8; }
    text(g, a.x + PAD.x, y + F.label.size * 0.9, n.L, F.label, fg);
    y += n.L.length * F.label.lh;
    if (n.S.length) text(g, a.x + PAD.x, y + 6 + F.sub.size * 0.92, n.S, F.sub, subC);
  }

  function drawColourNode(g, P, n, a, T, F, PAD, kc) {
    const c = kc(n.kind);
    const banned = n.kind === 'banned';
    const fill = banned ? null : mix(c, T.panel, T.fillMix);
    P.rect(g, a.x, a.y, a.w, a.h, { fill: fill || T.panel, hatch: banned, hatchColor: banned ? mix(c, T.bg, 0.45) : undefined, stroke: mix(c, T.bg, T.strokeMix), sw: 1.5, rx: 3 });
    if (!T.rough) el('rect', { x: a.x, y: a.y, width: 5, height: a.h, fill: c }, g);
    let y = a.y + PAD.top;
    if (n.tag) {
      el('rect', { x: a.x + PAD.x, y: y + 2, width: 9, height: 9, fill: banned ? 'none' : c, stroke: c, 'stroke-width': 1.5 }, g);
      text(g, a.x + PAD.x + 16, y + F.tag.size - 1, n.tag, F.tag, c);
      y += F.tag.lh + 8;
    }
    text(g, a.x + PAD.x, y + F.label.size * 0.9, n.L, F.label, T.ink);
    y += n.L.length * F.label.lh;
    if (n.S.length) text(g, a.x + PAD.x, y + 6 + F.sub.size * 0.92, n.S, F.sub, T.ink2);
  }

  function legendFor(spec, edges, T) {
    if (spec.legend === false || (T.swiss && spec.legend !== true)) return [];
    const items = [];
    const has = (f) => edges.some(f);
    const up = (s) => (T.swiss ? caps(s, T) : s);
    if (has((e) => e.style !== 'association' && e.tone === 'default' && e.style !== 'dashed')) items.push({ t: up('flow'), col: T.tones.default, sw: 2 });
    if (has((e) => e.tone === 'evidence')) items.push({ t: up('evidence'), col: T.tones.evidence, sw: T.swiss ? 5 : 2.25 });
    if (has((e) => e.tone === 'unknown')) items.push({ t: up(T.swiss ? 'unknown' : 'unknown / unproven'), col: T.tones.unknown, dash: true, sw: T.swiss ? 3.5 : 2.25 });
    if (has((e) => e.style === 'dashed' && e.tone !== 'unknown')) items.push({ t: up('informal'), col: T.tones.default, dash: true, sw: 2 });
    if (has((e) => e.style === 'association')) items.push({ t: up('association, not a flow'), col: T.tones.muted, assoc: true });
    return items;
  }
  function drawLegend(svg, items, T, F, x, y, vertical) {
    const g = el('g', {}, svg);
    let cx = x;
    for (const it of items) {
      if (vertical) cx = x;
      if (it.assoc) {
        el('line', { x1: cx + 4, x2: cx + 32, y1: y, y2: y, stroke: it.col, 'stroke-width': T.swiss ? 2.5 : 2, 'stroke-dasharray': '0.5 6', 'stroke-linecap': 'round' }, g);
        for (const px of [cx + 4, cx + 32]) el('circle', { cx: px, cy: y, r: 4, fill: T.bg, stroke: it.col, 'stroke-width': 2 }, g);
      } else {
        const hl = it.sw >= 5 ? 13 : 10, hw = it.sw >= 5 ? 7 : 5;
        el('line', { x1: cx, x2: cx + 36 - hl + 1, y1: y, y2: y, stroke: it.col, 'stroke-width': it.sw || 2, 'stroke-dasharray': it.dash ? '7 5' : undefined }, g);
        el('path', { d: `M${cx + 36},${y} l${-hl},${-hw} l0,${2 * hw} z`, fill: it.col }, g);
      }
      text(g, cx + 48, y + 5, it.t, F.legend, T.muted);
      if (vertical) y += 28; else cx += 48 + measure(it.t, F.legend) + 34;
    }
  }

  // ---------------------------------------------------------------- header
  function headerMeasure(spec, T, F) {
    if (T.swiss) {
      const nw = spec.id ? measure(spec.id, F.num) + 34 : 0;
      const tl = wrap(spec.title || '', F.title, 1000);
      return { h: Math.max(spec.id ? 112 : 0, tl.length * F.title.lh + (spec.context ? (T.round ? 50 : 44) : 8)) + 14, w: nw + widest(tl, F.title), nw, tl };
    }
    const tl = wrap(spec.title || '', F.title, 1100);
    return { h: (topLine(spec) ? 22 : -14) + tl.length * F.title.lh + 4, w: (spec.id ? measure(spec.id, F.idTag) + 40 : 0) + widest(tl, F.title) };
  }
  /** Whether console, paper and sketch have anything for the line above the title: the brand on the left, the context on the right. */
  const topLine = (spec) => !!(spec.brand || spec.context);
  function drawHeader(svg, spec, T, F, x, y, w) {
    const g = el('g', {}, svg);
    if (T.swiss) {
      const m = headerMeasure(spec, T, F);
      if (spec.id) text(g, x - 5, y + 84, spec.id, F.num, T.ink);
      const tx = x + m.nw;
      const ty = y + (T.round ? 42 : spec.id ? 38 : 32);
      text(g, tx, ty, m.tl, F.title, T.ink);
      if (spec.context) text(g, tx + (T.round ? 0 : 2), ty + (m.tl.length - 1) * F.title.lh + (T.round ? 46 : 36), spec.context, { ...F.brand, ls: T.round ? 0 : 0.02 }, T.round ? T.ink2 : T.muted);
      return;
    }
    if (spec.brand) {
      el('rect', { x, y: y + 2, width: 10, height: 10, fill: T.ink }, g);
      el('rect', { x: x + 4, y: y + 6, width: 10, height: 10, fill: 'none', stroke: T.ink, 'stroke-width': 1.5 }, g);
      text(g, x + 24, y + 14, spec.brand.toUpperCase(), F.brand, T.ink);
    }
    if (spec.context) text(g, x + w, y + 14, spec.context.toUpperCase(), { ...F.brand, ls: 0.12 }, T.muted, { 'text-anchor': 'end' });
    if (topLine(spec)) el('line', { x1: x, x2: x + w, y1: y + 26, y2: y + 26, stroke: T.line, 'stroke-width': 1 }, g);
    let tx = x; const ty = topLine(spec) ? y + 40 : y + 4;
    if (spec.id) {
      const iw = measure(spec.id, F.idTag) + 20;
      el('rect', { x: tx, y: ty + 4, width: iw, height: 36, fill: T.ink }, g);
      text(g, tx + 10, ty + 30, spec.id, F.idTag, T.bg);
      tx += iw + 16;
    }
    text(g, tx, ty + 33, wrap(spec.title || '', F.title, 1100), F.title, T.ink, { 'letter-spacing': '-0.01em' });
  }

  // ---------------------------------------------------------------- outcome
  // swiss: a 2px rule, OUTCOME / verdict, then numbered columns (or a stack when narrow)
  function measureOutcome(o, T, F, w, stacked) {
    const items = o.items || [];
    if (T.swiss) {
      const cols = stacked || items.length < 2 || w / items.length < 260 ? 1 : items.length;
      const gap = 36, cw = (w - (cols - 1) * gap) / cols;
      const wrapped = items.map((s) => wrap(s, F.out, cw - 8));
      let h;
      const head = o.label || o.verdict ? 54 : 24;
      if (cols === 1) h = head + wrapped.reduce((a, l) => a + Math.max(l.length * F.out.lh, 34) + 16, 0);
      else h = head + Math.max(...wrapped.map((l) => Math.max(l.length * F.out.lh, 36))) + 6;
      return { w, h, items: wrapped, cols, cw, gap };
    }
    const inner = w - 2 * 22 - 34;
    const wrapped = items.map((s) => wrap(s, F.out, inner));
    const h = 18 + F.outTag.lh + 14 + wrapped.reduce((a, l) => a + l.length * F.out.lh + 10, 0) + 8;
    return { w, h, items: wrapped };
  }
  function drawOutcome(svg, P, o, T, F, x, y, w, stacked) {
    const m = measureOutcome(o, T, F, w, stacked);
    const g = el('g', {}, svg);
    const tag = caps(o.label || 'outcome', T);
    if (T.swiss) {
      if (!T.round) el('rect', { x, y, width: w, height: 1, fill: T.line }, g);
      if (o.label) text(g, x, y + 30, tag, F.outTag, T.ink);
      if (o.verdict) text(g, x + w, y + 30, caps(o.verdict, T), F.verdict, o.tone === 'unknown' || o.tone === 'warn' ? T.sig : T.ink, { 'text-anchor': 'end' });
      const hd = o.label || o.verdict ? 54 : 24;
      let cy = y + hd;
      m.items.forEach((lines, i) => {
        const cx = m.cols === 1 ? x : x + i * (m.cw + m.gap);
        const top = m.cols === 1 ? cy : y + hd;
        text(g, cx, top + F.out.size * 0.9, lines, F.out, T.ink2);
        if (m.cols === 1) cy += Math.max(lines.length * F.out.lh, 34) + 16;
      });
      return;
    }
    P.rect(g, x, y, w, m.h, { fill: T.dark ? mix(T.ink, T.bg, 0.035) : T.panel, stroke: T.line, sw: 1.25, rx: 3 });
    if (!T.rough) el('rect', { x, y, width: w, height: 4, fill: T.ink }, g);
    text(g, x + 22, y + 18 + F.outTag.size, tag, F.outTag, T.ink);
    if (o.verdict) {
      const v = o.verdict.toUpperCase();
      const vw = measure(v, F.verdict) + 24;
      el('rect', { x: x + w - 22 - vw, y: y + 14, width: vw, height: 26, fill: 'none', stroke: T.ink, 'stroke-width': 1.5, rx: 2 }, g);
      text(g, x + w - 22 - vw / 2, y + 14 + 18, v, F.verdict, T.ink, { 'text-anchor': 'middle' });
    }
    let cy = y + 18 + F.outTag.lh + 14;
    m.items.forEach((lines, i) => {
      text(g, x + 22, cy + F.out.size * 0.9, String(i + 1).padStart(2, '0'), { ...F.outTag, size: 15, ls: 0 }, T.muted);
      text(g, x + 22 + 34, cy + F.out.size * 0.9, lines, F.out, T.ink);
      cy += lines.length * F.out.lh + 10;
    });
  }

  function drawDots(svg, W, H, T) {
    const defs = svg.querySelector('defs');
    const p = el('pattern', { id: 'dots', width: 24, height: 24, patternUnits: 'userSpaceOnUse' }, defs);
    el('circle', { cx: 1, cy: 1, r: 1, fill: T.grid }, p);
    el('rect', { width: W, height: H, fill: 'url(#dots)' }, svg);
  }
  function drawGraphPaper(svg, W, H, T) {
    const g = el('g', {}, svg);
    for (let x = 0; x < W; x += 24) el('line', { x1: x, x2: x, y1: 0, y2: H, stroke: x % 120 ? T.grid : mix(T.line, T.bg, 0.6), 'stroke-width': 1 }, g);
    for (let y = 0; y < H; y += 24) el('line', { x1: 0, x2: W, y1: y, y2: y, stroke: y % 120 ? T.grid : mix(T.line, T.bg, 0.6), 'stroke-width': 1 }, g);
  }

  // ---------------------------------------------------------------- bar / timeline chart
  function renderBars(spec, T, F) {
    const svg = el('svg', { xmlns: NS });
    const P = prims(svg, T);
    el('defs', {}, svg);
    const vals = spec.values.map(Number);
    const n = vals.length;
    const labels = spec.labels || timeLabels(spec.start, spec.step || 30, n);
    const M = T.swiss ? 56 : 44, W = spec.width || (T.swiss ? 1280 : 1040);
    const head = headerMeasure(spec, T, F);
    const top = M + head.h + (T.round && !spec.unit && !spec.total ? 12 : 70);
    const plotH = spec.height || (T.swiss ? 420 : 380);
    const axisL = T.colors ? 0 : 80, plotW = W - 2 * M - axisL;
    const notes = spec.notes || [];
    const noteBlock = notes.length ? measureOutcome({ items: notes }, T, F, W - 2 * M) : null;
    const H = top + plotH + (T.round ? 54 : 66) + (T.round && spec.xlabel ? 40 : 0) + (noteBlock ? noteBlock.h + 24 : 0) + M - 10;
    svg.setAttribute('width', W); svg.setAttribute('height', H); svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    el('rect', { width: W, height: H, fill: T.bg }, svg);
    if (T.dark && !T.swiss) drawDots(svg, W, H, T);
    if (T.rough) drawGraphPaper(svg, W, H, T);
    drawHeader(svg, spec, T, F, M, M, W - 2 * M);
    const max = niceMax(Math.max(...vals));
    const x0 = M + axisL, y0 = top + plotH;
    const g = el('g', {}, svg);
    const ticks = 4;
    // every bar carries its value, so a bot's own style draws no scale: its lines ran through the values
    if (T.colors) { if (!T.round) el('line', { x1: x0, x2: x0 + plotW, y1: y0, y2: y0, stroke: T.ink, 'stroke-width': 2 }, g); }
    else for (let i = 0; i <= ticks; i++) {
      const v = (max / ticks) * i, y = y0 - (v / max) * plotH;
      el('line', { x1: x0, x2: x0 + plotW, y1: y, y2: y, stroke: i ? T.line : T.ink, 'stroke-width': i ? 1 : T.swiss ? 2 : 1.5, 'stroke-dasharray': i && !T.swiss ? '2 4' : undefined }, g);
      text(g, x0 - 14, y + 5, fmt(v), F.axis, T.muted, { 'text-anchor': 'end' });
    }
    const lab = T.swiss ? F.legend : F.tag;
    if (spec.unit) text(g, T.colors ? x0 : x0 - 14, top - 30, caps(spec.unit, T), lab, T.muted, { 'text-anchor': T.colors ? 'start' : 'end' });
    const slot = plotW / n, bw = T.round ? Math.min(200, slot - Math.min(12, slot * 0.14)) : Math.min(T.swiss ? 96 : 64, slot * 0.62);
    const peak = vals.indexOf(Math.max(...vals));
    const hi = T.swiss ? spec.highlight ?? -1 : spec.highlight ?? peak;
    const tone = T.tones[spec.tone || 'evidence'] || T.tones.evidence;
    const rest = T.colors && hi < 0 ? T.colors.primary : T.swiss ? T.bar : mix(T.ink, T.bg, T.dark ? 0.42 : 0.30);
    vals.forEach((v, i) => {
      const h = (v / max) * plotH, x = T.round ? x0 + (slot + (slot - bw) / Math.max(1, n - 1)) * i : x0 + slot * i + (slot - bw) / 2;
      const on = i === hi;
      P.rect(g, x, y0 - h, bw, h, { fill: on ? tone : rest, stroke: T.rough ? (on ? tone : T.ink2) : 'none', rx: T.round ? Math.min(30, bw * 0.3, h / 2) : 0, sw: 1.4 });
      // round: the value sits in its bar when it fits
      const inside = T.round && h >= 64 && measure(fmt(v), F.value) <= bw - 20, full = on || rest === T.colors?.primary;
      text(g, x + bw / 2, inside ? y0 - h + 46 : y0 - h - (T.round ? 14 : 12), fmt(v), F.value, inside ? (full ? T.colors.onPrimary : T.ink) : on ? tone : T.ink2, { 'text-anchor': 'middle' });
      text(g, x + bw / 2, y0 + (T.round ? 42 : 28), labels[i], F.axis, on ? T.ink : T.ink2, { 'text-anchor': 'middle', 'font-weight': on ? (T.round ? 780 : 700) : undefined });
    });
    if (spec.xlabel) text(g, x0 + plotW, y0 + (T.round ? 86 : 58), caps(spec.xlabel, T), lab, T.muted, { 'text-anchor': 'end' });
    if (T.swiss ? spec.total === true : spec.total !== false) {
      const tot = vals.reduce((a, b) => a + b, 0);
      text(g, x0 + plotW, top - 30, caps(`${T.round ? 'total' : 'TOTAL'} ${fmt(tot)}${spec.unit ? ' ' + spec.unit : ''}`, T), T.swiss ? F.verdict : F.tag, T.ink, { 'text-anchor': 'end' });
    }
    if (noteBlock) drawOutcome(svg, P, { label: spec.notesLabel, items: notes }, T, F, M, y0 + 82, W - 2 * M);
    return { svg, info: {} };
  }
  const fmt = (v) => (Math.abs(v) >= 10000 ? (v / 1000).toFixed(v % 1000 ? 1 : 0) + 'k' : Math.round(v).toLocaleString('en-US'));
  function niceMax(v) { const p = Math.pow(10, Math.floor(Math.log10(v))); for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p; return v; }
  function timeLabels(start, step, n) {
    if (!start) return Array.from({ length: n }, (_, i) => String(i + 1));
    const m = /^(\d{1,2}):(\d{2})(Z?)$/.exec(start); if (!m) return Array.from({ length: n }, (_, i) => String(i + 1));
    const base = +m[1] * 60 + +m[2];
    return Array.from({ length: n }, (_, i) => { const t = (base + i * step) % 1440; return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}${m[3]}`; });
  }

  // ---------------------------------------------------------------- entry
  async function render(spec, themeName = 'signal', opts = {}) {
    // a theme object: the house style in a bot's own colours (lib/scheme.mjs)
    const T = typeof themeName === 'object' ? themeName : THEMES[themeName];
    if (!T) throw new Error(`unknown theme ${themeName}; have ${Object.keys(THEMES).join(', ')}`);
    spec = { ...spec, brand: spec.brand ?? opts.brand };
    const F = fonts(T);
    await Promise.all(Object.values(F).map((f) => document.fonts.load(fontStr(f), 'Aa…→≈')));
    const { svg, info } = spec.type === 'bars' ? renderBars(spec, T, F) : await renderGraph(spec, T, F, opts);
    const root = document.getElementById('root');
    root.innerHTML = '';
    root.appendChild(svg);
    document.body.style.background = T.bg;
    return { width: +svg.getAttribute('width'), height: +svg.getAttribute('height'), info };
  }
  window.SV = { render, THEMES };
})();
