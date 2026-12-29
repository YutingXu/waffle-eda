"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// Arrange Within Board / Room / Rectangle (Tools › Component placement), as in Altium.
// A simple, fast packer: it puts the chosen footprints inside the board outline (or a room's
// polygon, or a picked rectangle) without overlapping each other or the footprints already there.
// It is not the placement optimiser (autoplace.js); with {optimise:true} and WaffleAutoplace
// loaded, the packed result is handed to autoplace as the start for one short proposal.
//
//   WaffleArrange.plan(doc, defs, {ids, region:"board"|[x0,y0,x1,y1], polygon:[[x,y],...], gap, margin, project})
//       -> {moves:[{id, ref, from:[x,y], to:[x,y]}], failed:[id], region:[x0,y0,x1,y1], clusters, ms}
//   WaffleArrange.arrange(doc, defs, opts)   plan + apply in place; returns the plan plus {moved}
//   WaffleArrange.unplaced(doc, defs)        ids of unlocked parts whose courtyard is not inside the outline
//   WaffleArrange.command(action, ctx)       editor entry: "arrange-board" | "arrange-room" | "arrange-rect"
//
// Method.
//   1. Boxes: each footprint's courtyard (or pads and shapes when it has none) rotated to its
//      angle, mirrored for the bottom side, grown by half the gap.
//   2. Clusters: parts joined by signal nets (power and ground nets, and nets with more than 12
//      pins, are ignored) form clusters; a cluster is ordered from its largest part outwards,
//      strongest connection first, so each part has placed neighbours to sit next to.
//   3. Packing on a grid (at most 400 × 400 cells, at least 0.25 mm): cells outside the outline,
//      within the margin of its edge, in a cutout or under a fixed footprint are blocked. A
//      per-row horizontal free-run table (updated only on modified rows) lets scans skip blocked
//      runs directly, finds the first reading-order spot for seeds, and expands rings around the
//      target for cluster members.
//   4. Keep-outs, as the DRC reads them (WafflePCBDraw.boardKeepouts) and as auto placement checks a position: a spot
//      is skipped when a keep-out there holds the part off (keepoutHoldsPart), or when one of the part's own
//      keep-outs would hold off a footprint already there or cover free copper it restricts (keepoutCopperTest).
// Deterministic: no randomness, fixed iteration order. DOM-free except command().
globalThis.WaffleArrange = (() => {
  const A = () => globalThis.Waffle;
  const fail = m => { throw Error(m); };
  const Draw = () => globalThis.WafflePCBDraw || fail("Arrange needs the board drawing module (pcb-draw.js) for keep-outs.");
  const EPS = 1e-9, MAX_CELLS = 400, MIN_STEP = 0.25;
  // net-intent.js (isSupply) when loaded; this regex is the fallback for one release (docs/design/net-intent.md §15).
  const POWER_RE = /^(GND|AGND|DGND|PGND|SGND|EARTH|VSS|VDD|VCC|VEE|VBAT|VBUS|VIN|VREF|\+?\d+V\d*|\+?\d+V|V\d+V\d*|-\d+V\d*)\b/i;
  const POWER = {test: n => { const N = globalThis.WaffleNetIntent; return N?.isSupply ? N.isSupply(String(n ?? "")) : POWER_RE.test(n); }};
  const now = () => (globalThis.performance?.now ? performance.now() : Date.now());
  const r2 = v => Math.round(v * 20) / 20 + 0; // 0.05 mm, as ECO places

  function bbox(pts) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pts || []) { if (!Array.isArray(p)) continue; x0 = Math.min(x0, +p[0]); y0 = Math.min(y0, +p[1]); x1 = Math.max(x1, +p[0]); y1 = Math.max(y1, +p[1]); }
    return x0 <= x1 && y0 <= y1 ? [x0, y0, x1, y1] : null;
  }
  const insidePoly = globalThis.WaffleGeometry.inRingAt;
  function edgeDist(p, poly) { let d = Infinity; for (let i = 0; i < poly.length; i++) d = Math.min(d, A().nearSegment(p, poly[i], poly[(i + 1) % poly.length])); return d; }
  const defsOf = (defs, project) => defs instanceof Map ? defs : new Map((project?.library || []).map(d => [d.id, d]));

  // The footprint's local box: courtyard when it has one, else pads, pins and shapes.
  function localBox(fp) {
    const court = Array.isArray(fp?.courtyard) ? fp.courtyard.filter(p => Array.isArray(p)) : [];
    const shapes = (fp?.shapes || []).filter(s => /courtyard/i.test(String(s.layer || "")));
    const pts = court.length ? court : shapes.length ? shapes.flatMap(s => s.points || (s.kind === "circle" ? [[s.x - s.r, s.y - s.r], [s.x + s.r, s.y + s.r]] : [[s.x, s.y]])) : (A()?.symbolPoints?.(fp) || []);
    return bbox(pts) || bbox(A()?.symbolPoints?.(fp) || []) || [-0.5, -0.5, 0.5, 0.5];
  }
  // The box of a part's placed footprint (Waffle.placedFootprint) relative to its origin at its angle and side.
  function partBox(item, fp) {
    const [x0, y0, x1, y1] = localBox(fp), origin = {x: 0, y: 0, angle: item.angle, mirror: item.mirror};
    const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(p => A().world(p, origin));
    return bbox(pts);
  }
  const worldBox = (item, fp) => { const b = partBox(item, fp), x = +item.x || 0, y = +item.y || 0; return [b[0] + x, b[1] + y, b[2] + x, b[3] + y]; };

  function outlineOf(doc) { return Array.isArray(doc?.outline) && doc.outline.length >= 3 ? doc.outline.map(p => [+p[0], +p[1]]) : null; }
  function cutoutsOf(doc) {
    try { if (doc.boardShape && globalThis.WaffleBoardShape?.flatten) return WaffleBoardShape.flatten(doc.boardShape).cutouts || []; } catch { /* no shape */ }
    return [];
  }
  function within(b, outline, margin) {
    const q = [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]];
    if (!q.every(([x, y]) => insidePoly(x, y, outline))) return false;
    for (const [x, y] of outline) if (x > b[0] + EPS && x < b[2] - EPS && y > b[1] + EPS && y < b[3] - EPS) return false;
    return !margin || q.every(p => edgeDist(p, outline) >= margin - 1e-6);
  }
  /** Unlocked parts whose courtyard is not inside the board outline (all parts when there is none). */
  function unplaced(doc, defs, project) {
    const D = defsOf(defs, project), outline = outlineOf(doc);
    return (doc?.items || []).filter(i => {
      const fp = i.kind === "part" && !A().locks.is(i) && Waffle.placedFootprint(D, i, doc);
      return !!fp && (!outline || !within(worldBox(i, fp), outline, 0));
    }).map(i => i.id);
  }

  // Nets per part (pad number -> net), signal nets only.
  function netsOf(item, fp) {
    const out = new Set();
    for (const p of fp?.pads || []) {
      const n = item.pinNets && Object.prototype.hasOwnProperty.call(item.pinNets, String(p.number)) ? item.pinNets[String(p.number)] : p.net;
      if (n) out.add(String(n));
    }
    return out;
  }

  // Exact cluster growth order via a binary max-heap on (exact LCM-scaled weight, area, -insertionOrder).
  // Signal net weights are sums of 1/d for d in 1..11 (LCM = 27720), so nw * 27720 is an exact integer.
  function orderClusters(rec, link, area) {
    const seen = new Set(), order = [];
    const byArea = [...rec].sort((a, b) => area(b) - area(a) || String(a.item.ref || "").localeCompare(String(b.item.ref || ""), "en", {numeric: true}) || a.n - b.n);
    const areas = rec.map(area), heap = [];
    const better = (a, b) => a.q !== b.q ? a.q > b.q : a.a !== b.a ? a.a > b.a : a.s < b.s;
    const push = item => {
      let i = heap.length; heap.push(item);
      while (i > 0) { const p = (i - 1) >> 1; if (!better(item, heap[p])) break; heap[i] = heap[p]; i = p; }
      heap[i] = item;
    };
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        let i = 0;
        for (;;) {
          let c = 2 * i + 1; if (c >= heap.length) break;
          if (c + 1 < heap.length && better(heap[c + 1], heap[c])) c++;
          if (!better(heap[c], last)) break;
          heap[i] = heap[c]; i = c;
        }
        heap[i] = last;
      }
      return top;
    };
    let clusters = 0;
    for (const seed of byArea) {
      if (seen.has(seed.n)) continue;
      clusters++; seen.add(seed.n); order.push({r: seed, seed: true});
      const gain = new Map(), seq = new Map();
      let nextSeq = 0;
      heap.length = 0;
      const add = r => {
        for (const [m, w] of link[r.n]) {
          if (seen.has(m)) continue;
          if (!seq.has(m)) seq.set(m, nextSeq++);
          const nw = (gain.get(m) || 0) + w;
          gain.set(m, nw);
          push({m, w: nw, q: Math.round(nw * 27720), a: areas[m], s: seq.get(m)});
        }
      };
      add(seed);
      while (heap.length) {
        const top = pop();
        if (seen.has(top.m) || gain.get(top.m) !== top.w) continue;
        gain.delete(top.m); seen.add(top.m); order.push({r: rec[top.m], seed: false}); add(rec[top.m]);
      }
    }
    return {order, clusters};
  }
  // Find best grid cell for `r`: reading-order first free cell for seeds; expanding ring + tight sub-box for targets.
  function findGridSpot(G, r, target, at, keptOut) {
    const {nx, ny, region, step, rowMax, busySkip} = G;
    const maxI = nx - r.cw, maxJ = ny - r.ch;
    if (maxI < 0 || maxJ < 0) return null;
    if (!target) {
      outer: for (let j = 0; j <= maxJ; j++) {
        for (let jj = j; jj < j + r.ch; jj++) if (rowMax[jj] < r.cw) { j = jj; continue outer; }
        const y = region[1] + j * step;
        for (let i = 0; i <= maxI; ) {
          const sk = busySkip(i, j, r.cw, r.ch);
          if (sk) { i += sk; continue; }
          const x = region[0] + i * step;
          if (!keptOut(r, at(r, x, y))) return [i, j];
          i++;
        }
      }
      return null;
    }
    const tx = target[0] - r.w / 2, ty = target[1] - r.h / 2;
    const fi = (tx - region[0]) / step, fj = (ty - region[1]) / step;
    if (!Number.isFinite(fi) || !Number.isFinite(fj)) return null;
    const ci = Math.max(0, Math.min(maxI, Math.round(fi))), cj = Math.max(0, Math.min(maxJ, Math.round(fj)));
    let ub = Infinity;
    const maxRad = Math.max(ci, maxI - ci, cj, maxJ - cj);
    const rowFits = j => { for (let jj = j; jj < j + r.ch; jj++) if (rowMax[jj] < r.cw) return false; return true; };
    const checkEdgeRow = (j, iLo, iHi) => {
      if (j < 0 || j > maxJ || !rowFits(j)) return false;
      const y = region[1] + j * step;
      for (let i = iLo; i <= iHi; ) {
        const sk = busySkip(i, j, r.cw, r.ch);
        if (sk) { i += sk; continue; }
        const x = region[0] + i * step;
        if (!keptOut(r, at(r, x, y))) { ub = Math.hypot(x + r.w / 2 - target[0], y + r.h / 2 - target[1]); return true; }
        i++;
      }
      return false;
    };
    const checkEdgeCol = (i, jLo, jHi) => {
      if (i < 0 || i > maxI) return false;
      const x = region[0] + i * step;
      for (let j = jLo; j <= jHi; j++) {
        if (rowMax[j] < r.cw || busySkip(i, j, r.cw, r.ch)) continue;
        const y = region[1] + j * step;
        if (!keptOut(r, at(r, x, y))) { ub = Math.hypot(x + r.w / 2 - target[0], y + r.h / 2 - target[1]); return true; }
      }
      return false;
    };
    for (let rad = 0; rad <= maxRad && ub === Infinity; rad++) {
      if (rad === 0) { checkEdgeCol(ci, cj, cj); continue; }
      const iLo = Math.max(0, ci - rad), iHi = Math.min(maxI, ci + rad);
      const jLo = Math.max(0, cj - rad + 1), jHi = Math.min(maxJ, cj + rad - 1);
      if (checkEdgeRow(cj - rad, iLo, iHi) || checkEdgeRow(cj + rad, iLo, iHi)) break;
      if (checkEdgeCol(ci - rad, jLo, jHi) || checkEdgeCol(ci + rad, jLo, jHi)) break;
    }
    if (ub === Infinity) return null;
    let radCells = Math.ceil(ub / step) + 1, bs = Infinity, best = null;
    let j0 = Math.max(0, Math.floor(fj - radCells)), j1 = Math.min(maxJ, Math.ceil(fj + radCells));
    let i0 = Math.max(0, Math.floor(fi - radCells)), i1 = Math.min(maxI, Math.ceil(fi + radCells));
    outerT: for (let j = j0; j <= j1; j++) {
      for (let jj = j; jj < j + r.ch; jj++) if (rowMax[jj] < r.cw) { j = jj; continue outerT; }
      const y = region[1] + j * step, dy = y + r.h / 2 - target[1];
      if (Math.abs(dy) >= bs + 1e-9) continue;
      for (let i = i0; i <= i1; ) {
        const sk = busySkip(i, j, r.cw, r.ch);
        if (sk) { i += sk; continue; }
        const x = region[0] + i * step;
        const s = Math.hypot(x + r.w / 2 - target[0], dy);
        if (s < bs - 1e-9 && !keptOut(r, at(r, x, y))) {
          bs = s; best = [i, j];
          const nr = Math.ceil(bs / step) + 1;
          if (nr < radCells) {
            radCells = nr;
            j1 = Math.min(j1, Math.ceil(fj + radCells));
            i0 = Math.max(i0, Math.floor(fi - radCells));
            i1 = Math.min(i1, Math.ceil(fi + radCells));
          }
        }
        i++;
      }
    }
    return best;
  }

  function plan(doc, defs, o = {}) {
    const t0 = now();
    if (!doc || doc.kind !== "pcb") throw Error("Open a board layout to arrange components.");
    const D = defsOf(defs, o.project), gap = Number.isFinite(o.gap) ? Math.max(0, o.gap) : 0.5;
    // o.polygon (a room) is a further limit: inside it and inside the board, clear of the board's cutouts.
    const poly = Array.isArray(o.polygon) && o.polygon.length >= 3 ? o.polygon.map(p => [+p[0], +p[1]]) : null;
    const outline = outlineOf(doc), rect = !poly && Array.isArray(o.region) ? [Math.min(o.region[0], o.region[2]), Math.min(o.region[1], o.region[3]), Math.max(o.region[0], o.region[2]), Math.max(o.region[1], o.region[3])] : null;
    if (!rect && !poly && !outline) throw Error("Set the board shape first (Design › Board shape), or use Arrange within rectangle.");
    if (rect && (rect[2] - rect[0] < 0.5 || rect[3] - rect[1] < 0.5)) throw Error("The rectangle is too small.");
    // margin: from the room's edge (default 0) or the board's (default 0.5, also the board edge's margin in a room).
    const margin = Number.isFinite(o.margin) ? Math.max(0, o.margin) : rect || poly ? 0 : 0.5;
    const region = rect || bbox(poly || outline);
    const want = new Set(o.ids || unplaced(doc, D));
    const parts = doc.items.filter(i => i.kind === "part" && want.has(i.id) && !A().locks.is(i) && Waffle.placedFootprint(D, i, doc));
    const locked = doc.items.filter(i => i.kind === "part" && want.has(i.id) && A().locks.is(i)).map(i => i.id);
    if (!parts.length) return {moves: [], failed: [], locked, region, clusters: 0, ms: Math.round(now() - t0)};

    // Grid.
    const W = region[2] - region[0], H = region[3] - region[1];
    const step = Math.max(MIN_STEP, W / MAX_CELLS, H / MAX_CELLS), nx = Math.max(1, Math.floor(W / step)), ny = Math.max(1, Math.floor(H / step));
    const blocked = new Uint8Array(nx * ny), cx = i => region[0] + (i + 0.5) * step, cy = j => region[1] + (j + 0.5) * step;
    // Board mode: cells outside the board, too near its edge, or in a cutout. A rectangle may lie
    // anywhere (a staging area beside the board, as in Altium), so only footprints block it.
    const cuts = rect ? [] : cutoutsOf(doc), edge = margin + step * 0.71;
    // Scanline fill (even-odd) per row: O(rows × edges), then a band along each edge.
    const scan = (poly, inside) => {
      for (let j = 0; j < ny; j++) {
        const y = cy(j), xs = [];
        for (let k = 0, m = poly.length - 1; k < poly.length; m = k++) {
          const [x0, y0] = poly[m], [x1, y1] = poly[k];
          if ((y0 > y) !== (y1 > y)) xs.push(x0 + (y - y0) * (x1 - x0) / (y1 - y0));
        }
        xs.sort((a, b) => a - b);
        let k = 0;
        for (let i = 0; i < nx; i++) {
          const x = cx(i);
          while (k < xs.length && xs[k] <= x) k++;
          if ((k % 2 === 1) !== inside) blocked[j * nx + i] = 1;
        }
      }
    };
    const band = (poly, d) => {
      const {nearSegment} = A();
      for (let k = 0; k < poly.length; k++) {
        const a = poly[k], b = poly[(k + 1) % poly.length];
        const i0 = Math.max(0, Math.floor((Math.min(a[0], b[0]) - d - region[0]) / step)), i1 = Math.min(nx - 1, Math.ceil((Math.max(a[0], b[0]) + d - region[0]) / step));
        const j0 = Math.max(0, Math.floor((Math.min(a[1], b[1]) - d - region[1]) / step)), j1 = Math.min(ny - 1, Math.ceil((Math.max(a[1], b[1]) + d - region[1]) / step));
        for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (nearSegment([cx(i), cy(j)], a, b) < d) blocked[j * nx + i] = 1;
      }
    };
    if (outline && !rect) { scan(outline, true); band(outline, poly ? 0.5 + step * 0.71 : edge); }
    if (poly) { scan(poly, true); band(poly, edge); }
    for (const c of cuts) if (Array.isArray(c) && c.length >= 3) { scan(c, false); band(c, step * 0.71); }
    const mark = (b, grow) => {
      const i0 = Math.max(0, Math.floor((b[0] - grow - region[0]) / step)), i1 = Math.min(nx - 1, Math.ceil((b[2] + grow - region[0]) / step) - 1);
      const j0 = Math.max(0, Math.floor((b[1] - grow - region[1]) / step)), j1 = Math.min(ny - 1, Math.ceil((b[3] + grow - region[1]) / step) - 1);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) blocked[j * nx + i] = 1;
    };
    // Fixed footprints, free pads and vias (mounting holes) are obstacles.
    const fixed = [];
    for (const i of doc.items) {
      if (want.has(i.id) && !A().locks.is(i)) continue;
      const fp = i.kind === "part" && Waffle.placedFootprint(D, i, doc);
      if (fp) { const b = worldBox(i, fp); mark(b, gap); fixed.push({item: i, box: b, kinds: new Map()}); }
      else if ((i.kind === "pad" || i.kind === "via") && Number.isFinite(i.x)) { const r = Math.max(+i.w || 0, +i.h || 0, +i.diameter || 0, +i.size || 0, 0.3) / 2; mark([i.x - r, i.y - r, i.x + r, i.y + r], gap); }
    }
    // Keep-outs that stay put (the board's and those in the fixed footprints) and the footprints a keep-out can hold
    // off, by position (WaffleSpatial); a placed part adds its footprint and its own keep-outs where it goes.
    const keeps = WaffleSpatial.create(Draw().boardKeepouts(doc, D, fixed.map(b => b.item)), x => x.box), bodies = WaffleSpatial.create(fixed, b => b.box);
    let rank = 0, copper = null;
    const shift = (b, to) => [b[0] + to[0], b[1] + to[1], b[2] + to[0], b[3] + to[1]];
    const keptOut = (r, to) => {
      if (keeps.query(shift(r.b, to)).some(x => x.r !== r && Draw().keepoutHoldsPart(x, r.item, D, doc, r.kinds))) return true;
      return r.keeps.some(k => { const kb = shift(k.box, to);
        return bodies.query(kb).some(b => b.r !== r && Draw().keepoutHoldsPart(k, b.item, D, doc, b.kinds)) || (copper ??= Draw().keepoutCopperTest(doc, D))(k.k, k.layers, kb); });
    };
    // Per-row horizontal free-run table: freeRight[j * nx + i] = consecutive free cells from (i, j) rightwards;
    // rowMax[j] = longest free run in row j. Only the ch modified rows are rebuilt after each placement.
    const freeRight = new Uint16Array(nx * ny), rowMax = new Uint16Array(ny);
    const rebuildRow = j => {
      const row = j * nx;
      let run = 0, mx = 0;
      for (let i = nx - 1; i >= 0; i--) {
        run = blocked[row + i] ? 0 : run + 1;
        freeRight[row + i] = run;
        if (run > mx) mx = run;
      }
      rowMax[j] = mx;
    };
    const busySkip = (i, j, cw, ch) => {
      for (let jj = j; jj < j + ch; jj++) {
        const run = freeRight[jj * nx + i];
        if (run < cw) return run + 1;
      }
      return 0;
    };
    const gridCtx = {nx, ny, region, step, rowMax, busySkip};

    // Parts, nets and clusters.
    const rec = parts.map((item, n) => {
      const def = D.get(item.def), fp = Waffle.placedFootprint(D, item, doc), b = partBox(item, fp), w = b[2] - b[0] + gap, h = b[3] - b[1] + gap;
      // Its own keep-outs, where its footprint puts them about its origin (the angle and side stay).
      const keeps = Draw().footprintKeepouts({...item, x: 0, y: 0}, D, doc).map(x => ({k: x.k, layers: x.layers, box: x.box}));
      return {n, item, def, b, w, h, cw: Math.max(1, Math.ceil(w / step - 1e-6)), ch: Math.max(1, Math.ceil(h / step - 1e-6)), nets: netsOf(item, fp), at: null, keeps, kinds: new Map()};
    });
    const netPins = new Map();
    for (const r of rec) for (const net of r.nets) { if (!netPins.has(net)) netPins.set(net, []); netPins.get(net).push(r.n); }
    // Fixed parts on the same nets pull too (their centres).
    const fixedNet = new Map();
    for (const i of doc.items) {
      const fp = i.kind === "part" && !(want.has(i.id) && !A().locks.is(i)) && Waffle.placedFootprint(D, i, doc);
      if (!fp) continue;
      const wb = worldBox(i, fp), c = [(wb[0] + wb[2]) / 2, (wb[1] + wb[3]) / 2];
      for (const net of netsOf(i, fp)) { if (!fixedNet.has(net)) fixedNet.set(net, []); fixedNet.get(net).push(c); }
    }
    const signal = net => !POWER.test(net) && (netPins.get(net)?.length || 0) + (fixedNet.get(net)?.length || 0) <= 12;
    const link = rec.map(() => new Map());
    for (const [net, list] of netPins) {
      if (!signal(net) || list.length < 2) continue;
      const w = 1 / (list.length - 1);
      for (const a of list) for (const b of list) if (a !== b) link[a].set(b, (link[a].get(b) || 0) + w);
    }
    // Order: clusters by size of their largest part; inside one, grow from the largest part.
    const {order, clusters} = orderClusters(rec, link, r => r.w * r.h);

    // Pack. A part whose box starts at cell corner (x, y) has its origin at at(r, x, y).
    const moves = [], failed = [], at = (r, x, y) => [r2(x + gap / 2 - r.b[0]), r2(y + gap / 2 - r.b[1])];
    for (let j = 0; j < ny; j++) rebuildRow(j);
    for (const {r, seed} of order) {
      // Target: neighbours' weighted centre (placed parts and fixed parts on shared nets).
      let tx = 0, ty = 0, tw = 0;
      for (const [m, w] of link[r.n]) { const q = rec[m]; if (q.at) { tx += (q.at[0] + q.w / 2) * w; ty += (q.at[1] + q.h / 2) * w; tw += w; } }
      for (const net of r.nets) if (signal(net)) for (const c of fixedNet.get(net) || []) { tx += c[0] * 0.5; ty += c[1] * 0.5; tw += 0.5; }
      const target = tw > 0 && !seed ? [tx / tw, ty / tw] : null;
      const best = findGridSpot(gridCtx, r, target, at, keptOut);
      if (!best) { failed.push(r.item.id); continue; }
      const [i, j] = best, x = region[0] + i * step, y = region[1] + j * step, to = at(r, x, y);
      r.at = [x, y];
      for (let jj = j; jj < j + r.ch; jj++) {
        const row = jj * nx;
        for (let ii = i; ii < i + r.cw; ii++) blocked[row + ii] = 1;
        rebuildRow(jj);
      }
      bodies.insert({item: r.item, box: shift(r.b, to), kinds: r.kinds, r}, rank++);
      for (const k of r.keeps) keeps.insert({...k, box: shift(k.box, to), r}, rank++);
      moves.push({id: r.item.id, ref: r.item.ref || "", from: [+r.item.x || 0, +r.item.y || 0], to, angle: +r.item.angle || 0});
    }
    return {moves, failed, locked, region, clusters, grid: step, ms: Math.round(now() - t0)};
  }

  /** Plan and apply in place (the caller wraps it in one undo step). */
  function arrange(doc, defs, o = {}) {
    const D = defsOf(defs, o.project), p = plan(doc, D, o);
    let optimised = false;
    WaffleBoardEdit.place(doc, o.project, p.moves.map(m => ({id: m.id, to: {x: m.to[0], y: m.to[1]}})), D);
    // Optional: autoplace refines the packed result (one short proposal, scope selected).
    const P = globalThis.WaffleAutoplace;
    if (o.optimise && !o.polygon && P?.propose && outlineOf(doc) && p.moves.length) {
      try {
        const res = P.propose(o.project, doc, D, {scope: "selected", components: p.moves.map(m => m.id), alternatives: 1, timeLimitMs: o.timeLimitMs || 800,
          constraints: Array.isArray(o.region) ? {region: p.region} : {}});
        const alt = res.alternatives?.[0];
        if (alt?.moves?.length) { P.applyMoves(doc, o.project, alt.moves, D); optimised = true; }
      } catch { /* the packed result stands */ }
    }
    return {...p, moved: p.moves.length, optimised};
  }
  const plural = (n, w) => globalThis.WaffleI18n?.plural?.(n, w) ?? n + " " + w + (n === 1 ? "" : "s");
  function summary(r, where) {
    if (!r.moves.length && !r.failed.length) return r.locked?.length ? "Locked components are not moved." : "Nothing to arrange: every component is already inside the board. Select components to rearrange them.";
    return "Arranged " + plural(r.moved ?? r.moves.length, "component") + " " + where + (r.failed.length ? " · " + r.failed.length + " did not fit" : "") + (r.locked?.length ? " · " + r.locked.length + " locked" : "") + (r.optimised ? " · refined by Auto Place" : "") + ".";
  }

  // Editor entry. ctx: {doc, defs, project, selection:[ids], edit, info, pickPoint, select}.
  async function command(action, ctx) {
    const doc = ctx.doc, D = defsOf(ctx.defs, ctx.project);
    const chosen = (ctx.selection || []).filter(id => doc.items.some(i => i.id === id && i.kind === "part"));
    const ids = chosen.length ? chosen : unplaced(doc, D);
    const run = (o, where, list = ids) => {
      let r = null;
      // Both packing and its optional refinement move only the chosen board footprints.
      // A refused edit (another draft, a locked part) has already said why.
      try { if (ctx.edit(() => { r = arrange(doc, D, {...o, ids: list, project: ctx.project}); }, undefined, [{doc, items: list}]) === false) return null; }
      catch (e) { ctx.info(e.message); return null; }
      ctx.info(summary(r, where));
      if (r.moves.length) ctx.select?.(r.moves.map(m => m.id));
      return r;
    };
    if (action === "arrange-board") {
      if (!outlineOf(doc)) { ctx.info("Set the board shape first (Design › Board shape), or use Arrange within rectangle."); return null; }
      if (!ids.length) { ctx.info("Nothing to arrange: every component is already inside the board. Select components to rearrange them."); return null; }
      return run({region: "board"}, "inside the board");
    }
    // Arrange Within Room: the selection's room, else the room clicked (WaffleRooms.roomFor); its contents
    // are packed inside its polygon and the board.
    if (action === "arrange-room") {
      const R = globalThis.WaffleRooms;
      if (!R?.list(doc).length) { ctx.info("This board has no rooms. Place one with Design › Rooms › Place rectangular room."); return null; }
      let room = R.roomFor(doc, {selection: chosen});
      if (!room) {
        if (!ctx.pickPoint) { ctx.info("Arrange within room needs the board canvas."); return null; }
        const p = await ctx.pickPoint("Arrange within room: click inside a room. Escape cancels.");
        if (!p) return null;
        room = R.roomFor(doc, {point: p});
      }
      if (!room) { ctx.info("No room there."); return null; }
      const members = R.contents(doc, room).map(i => i.id);
      if (!members.length) { ctx.info("Room " + room.name + " has no components."); return null; }
      return run({polygon: room.points}, "inside room " + room.name, members);
    }
    if (action === "arrange-rect") {
      if (!ctx.pickPoint) { ctx.info("Arrange within rectangle needs the board canvas."); return null; }
      const a = await ctx.pickPoint("Arrange within rectangle: click the first corner (" + plural(ids.length, "component") + ").");
      if (!a) return null;
      const b = await ctx.pickPoint("Click the opposite corner.");
      if (!b) return null;
      return run({region: [a[0], a[1], b[0], b[1]]}, "inside the rectangle");
    }
    return null;
  }
  return Object.freeze({plan, arrange, unplaced, command, summary, partBox, worldBox});
})();
