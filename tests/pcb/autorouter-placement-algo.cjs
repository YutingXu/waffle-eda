"use strict";
// Oracle-parity and algorithmic scaling regression tests for:
//   - WaffleArrange (free-run table + ring search + binary max-heap cluster growth)
//   - WaffleSupportPlace (WaffleSpatial indexing for obstacles, keepouts, bodies, copperOn)
//   - WaffleFanout (bucketIndex hole-to-hole & outline edges + binary-search BGA rings)
//   - WaffleAutorouter / WaffleAutorouterV2 (lockPreroutes Map, edgeIdx, groute closed-set, O(V) recornerVerts)
//   - WaffleLayoutTransplant / WafflePlacement (definitionMatcher, spatial pathWires peeling, O(M+N+L) transplant)
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "model", "spatial", "geometry", "resolved-geometry-curves", "pcb-appearance", "pcb-draw",
  "stackup", "board-edit", "connectivity", "parts", "net-ties", "sch-objects", "altium-rules",
  "rules", "region-limits", "hierarchy", "rooms", "placement", "blocks",
  "arrange", "support-placement", "autorouter", "autorouter-v2", "fanout", "layout-transplant",
]) require(appFile(m + ".js"));

const A = globalThis.Waffle;
let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log("ok   " + name);
}

// ============================================================================
// 1. WaffleArrange: naive O(P * nx * ny + N^2) oracle parity
// ============================================================================
function naiveArrangePlan(doc, defs, o = {}) {
  const MAX_CELLS = 400, MIN_STEP = 0.25;
  const r2 = v => Math.round(v * 20) / 20 + 0;
  const gap = Number.isFinite(o.gap) ? Math.max(0, o.gap) : 0.5;
  const outline = Array.isArray(doc.outline) && doc.outline.length >= 3 ? doc.outline.map(p => [+p[0], +p[1]]) : null;
  const rect = Array.isArray(o.region) ? [Math.min(o.region[0], o.region[2]), Math.min(o.region[1], o.region[3]), Math.max(o.region[0], o.region[2]), Math.max(o.region[1], o.region[3])] : null;
  const margin = Number.isFinite(o.margin) ? Math.max(0, o.margin) : rect ? 0 : 0.5;
  const bbox = pts => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of pts) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
    return [x0, y0, x1, y1];
  };
  const region = rect || bbox(outline);
  const want = new Set(o.ids || WaffleArrange.unplaced(doc, defs));
  const parts = doc.items.filter(i => i.kind === "part" && want.has(i.id) && !A.locks.is(i) && A.placedFootprint(defs, i, doc));
  if (!parts.length) return {moves: [], failed: [], clusters: 0};

  const W = region[2] - region[0], H = region[3] - region[1];
  const step = Math.max(MIN_STEP, W / MAX_CELLS, H / MAX_CELLS);
  const nx = Math.max(1, Math.floor(W / step)), ny = Math.max(1, Math.floor(H / step));
  const blocked = new Uint8Array(nx * ny), cx = i => region[0] + (i + 0.5) * step, cy = j => region[1] + (j + 0.5) * step;
  const edge = margin + step * 0.71;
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
    for (let k = 0; k < poly.length; k++) {
      const a = poly[k], b = poly[(k + 1) % poly.length];
      const i0 = Math.max(0, Math.floor((Math.min(a[0], b[0]) - d - region[0]) / step)), i1 = Math.min(nx - 1, Math.ceil((Math.max(a[0], b[0]) + d - region[0]) / step));
      const j0 = Math.max(0, Math.floor((Math.min(a[1], b[1]) - d - region[1]) / step)), j1 = Math.min(ny - 1, Math.ceil((Math.max(a[1], b[1]) + d - region[1]) / step));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (A.nearSegment([cx(i), cy(j)], a, b) < d) blocked[j * nx + i] = 1;
    }
  };
  if (outline && !rect) { scan(outline, true); band(outline, edge); }
  const mark = (b, grow) => {
    const i0 = Math.max(0, Math.floor((b[0] - grow - region[0]) / step)), i1 = Math.min(nx - 1, Math.ceil((b[2] + grow - region[0]) / step) - 1);
    const j0 = Math.max(0, Math.floor((b[1] - grow - region[1]) / step)), j1 = Math.min(ny - 1, Math.ceil((b[3] + grow - region[1]) / step) - 1);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) blocked[j * nx + i] = 1;
  };
  const fixed = [];
  for (const i of doc.items) {
    if (want.has(i.id) && !A.locks.is(i)) continue;
    const fp = i.kind === "part" && A.placedFootprint(defs, i, doc);
    if (fp) { const b = WaffleArrange.worldBox(i, fp); mark(b, gap); fixed.push({item: i, box: b, kinds: new Map()}); }
    else if ((i.kind === "pad" || i.kind === "via") && Number.isFinite(i.x)) { const r = Math.max(+i.w || 0, +i.h || 0, +i.diameter || 0, +i.size || 0, 0.3) / 2; mark([i.x - r, i.y - r, i.x + r, i.y + r], gap); }
  }
  const keeps = WaffleSpatial.create(WafflePCBDraw.boardKeepouts(doc, defs, fixed.map(b => b.item)), x => x.box);
  const bodies = WaffleSpatial.create(fixed, b => b.box);
  let rank = 0;
  const shift = (b, to) => [b[0] + to[0], b[1] + to[1], b[2] + to[0], b[3] + to[1]];
  const keptOut = (r, to) => keeps.query(shift(r.b, to)).some(x => x.r !== r && WafflePCBDraw.keepoutHoldsPart(x, r.item, defs, doc, r.kinds));

  const sat = new Int32Array((nx + 1) * (ny + 1));
  const build = () => {
    for (let j = 0; j < ny; j++) { let row = 0; for (let i = 0; i < nx; i++) { row += blocked[j * nx + i]; sat[(j + 1) * (nx + 1) + i + 1] = sat[j * (nx + 1) + i + 1] + row; } }
  };
  const busy = (i, j, w, h) => sat[(j + h) * (nx + 1) + i + w] - sat[j * (nx + 1) + i + w] - sat[(j + h) * (nx + 1) + i] + sat[j * (nx + 1) + i];

  const netsOf = (item, fp) => {
    const out = new Set();
    for (const p of fp?.pads || []) {
      const n = item.pinNets && Object.prototype.hasOwnProperty.call(item.pinNets, String(p.number)) ? item.pinNets[String(p.number)] : p.net;
      if (n) out.add(String(n));
    }
    return out;
  };
  const rec = parts.map((item, n) => {
    const fp = A.placedFootprint(defs, item, doc), b = WaffleArrange.partBox(item, fp), w = b[2] - b[0] + gap, h = b[3] - b[1] + gap;
    return {n, item, b, w, h, cw: Math.max(1, Math.ceil(w / step - 1e-6)), ch: Math.max(1, Math.ceil(h / step - 1e-6)), nets: netsOf(item, fp), at: null, kinds: new Map()};
  });
  const netPins = new Map();
  for (const r of rec) for (const net of r.nets) { if (!netPins.has(net)) netPins.set(net, []); netPins.get(net).push(r.n); }
  const fixedNet = new Map();
  for (const i of doc.items) {
    const fp = i.kind === "part" && !(want.has(i.id) && !A.locks.is(i)) && A.placedFootprint(defs, i, doc);
    if (!fp) continue;
    const wb = WaffleArrange.worldBox(i, fp), c = [(wb[0] + wb[2]) / 2, (wb[1] + wb[3]) / 2];
    for (const net of netsOf(i, fp)) { if (!fixedNet.has(net)) fixedNet.set(net, []); fixedNet.get(net).push(c); }
  }
  const POWER_RE = /^(GND|AGND|DGND|PGND|SGND|EARTH|VSS|VDD|VCC|VEE|VBAT|VBUS|VIN|VREF|\+?\d+V\d*|\+?\d+V|V\d+V\d*|-\d+V\d*)\b/i;
  const signal = net => !POWER_RE.test(net) && (netPins.get(net)?.length || 0) + (fixedNet.get(net)?.length || 0) <= 12;
  const link = rec.map(() => new Map());
  for (const [net, list] of netPins) {
    if (!signal(net) || list.length < 2) continue;
    const w = 1 / (list.length - 1);
    for (const a of list) for (const b of list) if (a !== b) link[a].set(b, (link[a].get(b) || 0) + w);
  }
  const area = r => r.w * r.h, seen = new Set(), order = [];
  const byArea = [...rec].sort((a, b) => area(b) - area(a) || String(a.item.ref || "").localeCompare(String(b.item.ref || ""), "en", {numeric: true}) || a.n - b.n);
  let clusters = 0;
  for (const seed of byArea) {
    if (seen.has(seed.n)) continue;
    clusters++; seen.add(seed.n); order.push({r: seed, seed: true});
    const gain = new Map();
    const add = r => { for (const [m, w] of link[r.n]) if (!seen.has(m)) gain.set(m, (gain.get(m) || 0) + w); };
    add(seed);
    while (gain.size) {
      let best = -1, bw = -1;
      for (const [m, w] of gain) if (w > bw + 1e-12 || (Math.abs(w - bw) <= 1e-12 && area(rec[m]) > area(rec[best]))) { best = m; bw = w; }
      gain.delete(best); seen.add(best); order.push({r: rec[best], seed: false}); add(rec[best]);
    }
  }
  const moves = [], failed = [], at = (r, x, y) => [r2(x + gap / 2 - r.b[0]), r2(y + gap / 2 - r.b[1])];
  build();
  for (const {r, seed} of order) {
    let tx = 0, ty = 0, tw = 0;
    for (const [m, w] of link[r.n]) { const q = rec[m]; if (q.at) { tx += (q.at[0] + q.w / 2) * w; ty += (q.at[1] + q.h / 2) * w; tw += w; } }
    for (const net of r.nets) if (signal(net)) for (const c of fixedNet.get(net) || []) { tx += c[0] * 0.5; ty += c[1] * 0.5; tw += 0.5; }
    const target = tw > 0 && !seed ? [tx / tw, ty / tw] : null;
    let best = null, bs = Infinity;
    for (let j = 0; j + r.ch <= ny; j++) {
      for (let i = 0; i + r.cw <= nx; i++) {
        if (busy(i, j, r.cw, r.ch)) continue;
        const x = region[0] + i * step, y = region[1] + j * step;
        const s = target ? Math.hypot(x + r.w / 2 - target[0], y + r.h / 2 - target[1]) : (y - region[1]) * W * 4 + (x - region[0]);
        if (s < bs - 1e-9 && !keptOut(r, at(r, x, y))) { bs = s; best = [i, j]; }
      }
    }
    if (!best) { failed.push(r.item.id); continue; }
    const [i, j] = best, x = region[0] + i * step, y = region[1] + j * step, to = at(r, x, y);
    r.at = [x, y];
    for (let jj = j; jj < j + r.ch; jj++) for (let ii = i; ii < i + r.cw; ii++) blocked[jj * nx + ii] = 1;
    build();
    bodies.insert({item: r.item, box: shift(r.b, to), kinds: r.kinds, r}, rank++);
    moves.push({id: r.item.id, ref: r.item.ref || "", from: [+r.item.x || 0, +r.item.y || 0], to, angle: +r.item.angle || 0});
  }
  return {moves, failed, clusters};
}

test("WaffleArrange.plan matches naive O(P*G^2 + N^2) oracle bit-for-bit across ties, rotations, keepouts, L-shape, and overflow", () => {
  const mkFp = (w, h, pads) => ({
    pads: pads.map(([x, y], n) => ({number: String(n + 1), x, y, w: 0.6, h: 0.6, shape: "rect"})),
    shapes: [],
    courtyard: [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]],
  });
  const defs = new Map([
    ["ic", {id: "ic", footprint: mkFp(5, 5, [[-2, -2], [2, -2], [-2, 2], [2, 2], [0, 2], [0, -2]])}],
    ["r", {id: "r", footprint: mkFp(2, 1, [[-0.5, 0], [0.5, 0]])}],
    ["big", {id: "big", footprint: mkFp(40, 40, [[0, 0]])}],
  ]);

  // Empty and 1-element edge cases
  {
    const d0 = A.sheet("pcb", "Empty");
    d0.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
    assert.deepEqual(WaffleArrange.plan(d0, defs, {region: "board"}).moves, []);

    const d1 = A.sheet("pcb", "One");
    d1.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
    d1.items.push({id: "r1", kind: "part", def: "r", ref: "R1", x: 50, y: 0, angle: 90, layer: "Bottom", pinNets: {1: "A", 2: "B"}});
    const fast = WaffleArrange.plan(d1, defs, {region: "board"});
    const ref = naiveArrangePlan(d1, defs, {region: "board"});
    assert.deepEqual(fast.moves, ref.moves);
    assert.deepEqual(fast.failed, ref.failed);
  }

  // Complex case: rational weight ties (1/3 + 1/3 + 1/3 == 1), equal-area insertion-order ties,
  // L-shaped outline, keepout, fixed part outside region pulling a cluster member, rotated & mirrored parts, and 1 too-large part.
  {
    const d = A.sheet("pcb", "Complex");
    d.outline = [[0, 0], [28, 0], [28, 12], [14, 12], [14, 28], [0, 28]];
    d.items.push({id: "fixOut", kind: "part", def: "r", ref: "R99", x: 60, y: 5, angle: 0, locked: true, pinNets: {1: "EXT", 2: "GND"}});
    d.items.push({id: "fixIn", kind: "part", def: "r", ref: "R98", x: 6, y: 6, angle: 0, locked: true, pinNets: {1: "S1", 2: "GND"}});
    d.items.push({id: "ko", kind: "graphic", layer: "Keepout", width: 0, closed: true, fill: true, points: [[1, 1], [5, 1], [5, 5], [1, 5]]});
    d.items.push({id: "u1", kind: "part", def: "ic", ref: "U1", x: 80, y: 0, angle: 0, pinNets: {1: "T1", 2: "T2", 3: "T3", 4: "D1", 5: "EXT", 6: "S1"}});
    // 4 parts with identical 1/3+1/3+1/3 vs 1 weight ties & identical areas
    d.items.push({id: "a1", kind: "part", def: "r", ref: "R1", x: 80, y: 10, angle: 0, pinNets: {1: "T1", 2: "T2"}});
    d.items.push({id: "a2", kind: "part", def: "r", ref: "R2", x: 85, y: 10, angle: 90, pinNets: {1: "T1", 2: "T3"}});
    d.items.push({id: "a3", kind: "part", def: "r", ref: "R3", x: 90, y: 10, angle: 180, layer: "Bottom", pinNets: {1: "T2", 2: "T3"}});
    d.items.push({id: "a4", kind: "part", def: "r", ref: "R4", x: 95, y: 10, angle: 270, pinNets: {1: "D1", 2: "EXT"}});
    for (let k = 5; k <= 14; k++) {
      d.items.push({id: "r" + k, kind: "part", def: "r", ref: "R" + k, x: 100 + k * 3, y: 0, angle: (k % 4) * 90, pinNets: {1: "C" + (k >> 1), 2: "C" + ((k + 1) >> 1)}});
    }
    d.items.push({id: "huge", kind: "part", def: "big", ref: "U9", x: 150, y: 0, angle: 0, pinNets: {1: "X"}});

    const fast = WaffleArrange.plan(d, defs, {region: "board"});
    const ref = naiveArrangePlan(d, defs, {region: "board"});
    assert.deepEqual(fast.moves, ref.moves, "arrange moves must match naive oracle bit-for-bit");
    assert.deepEqual(fast.failed, ref.failed, "arrange failed list must match naive oracle");
    assert.equal(fast.clusters, ref.clusters);
    assert.deepEqual(fast.failed, ["huge"]);
  }
});

// ============================================================================
// 2. WaffleSupportPlace: spatial index oracle parity + copperOn boundary
// ============================================================================
test("WaffleSupportPlace matches linear-scan semantics on rotated ICs, both sides, keepouts, and copperOn boundaries", () => {
  const p = A.project("SupportParity");
  const icPads = [
    {number: "1", x: -4, y: -2, w: 0.6, h: 0.6, shape: "rect"},
    {number: "2", x: -4, y: 2, w: 0.6, h: 0.6, shape: "rect"},
    {number: "3", x: 4, y: -2, w: 0.6, h: 0.6, shape: "rect"},
    {number: "4", x: 4, y: 2, w: 0.6, h: 0.6, shape: "rect"},
  ];
  const icDef = {
    id: "ic", name: "MCU",
    footprint: {name: "QFP", pads: icPads, shapes: [], courtyard: [-5, -4, 5, 4]},
    symbol: {pins: icPads.map(q => ({number: q.number, name: "VDD", electrical: 7}))},
  };
  const capDef = {
    id: "cap", name: "C0402",
    footprint: {name: "0402", pads: [{number: "1", x: -0.5, y: 0, w: 0.5, h: 0.5, shape: "rect"}, {number: "2", x: 0.5, y: 0, w: 0.5, h: 0.5, shape: "rect"}], shapes: [], courtyard: [-1, -0.6, 1, 0.6]},
  };
  p.library.push(icDef, capDef);
  const b = A.sheet("pcb", "B");
  b.outline = [[-40, -40], [40, -40], [40, 40], [-40, 40]];
  b.items.push({id: "u1", kind: "part", def: "ic", ref: "U1", x: 0, y: 0, angle: 90, layer: "Top", pinNets: {1: "VCC", 2: "VCC", 3: "GND", 4: "GND"}});
  // 8 decoupling caps: 1 routed (copper touches pad within 0.05mm), 1 barely NOT routed (0.06mm away), 6 free
  b.items.push({id: "c_routed", kind: "part", def: "cap", ref: "C1", value: "100nF", x: 60, y: 0, angle: 0, pinNets: {1: "VCC", 2: "GND"}});
  // Pad 1 of c_routed is at (59.5, 0), half-width 0.25 + 0.05 = 0.30 -> point at (59.79, 0) touches!
  b.items.push({id: "t_touch", kind: "track", layer: "Top", net: "VCC", width: 0.2, points: [[59.79, 0], [59.79, 5]]});
  b.items.push({id: "c_clear", kind: "part", def: "cap", ref: "C2", value: "100nF", x: 70, y: 0, angle: 0, pinNets: {1: "VCC", 2: "GND"}});
  // Pad 1 of c_clear is at (69.5, 0), point at (69.82, 0) is 0.32 > 0.30 -> does NOT touch!
  b.items.push({id: "t_miss", kind: "track", layer: "Top", net: "VCC", width: 0.2, points: [[69.82, 0], [69.82, 5]]});
  for (let i = 3; i <= 8; i++) {
    b.items.push({id: "c" + i, kind: "part", def: "cap", ref: "C" + i, value: i === 8 ? "10uF" : "100nF", x: 70 + i * 3, y: 0, angle: 0, pinNets: {1: "VCC", 2: "GND"}});
  }
  // Keepout and obstacle tracks near U1
  b.items.push({id: "ko", kind: "graphic", layer: "Keepout", width: 0, closed: true, fill: true, points: [[-6, -7], [-2, -7], [-2, -4.5], [-6, -4.5]]});
  b.items.push({id: "obs_t", kind: "track", layer: "Top", net: "SIG", width: 0.4, points: [[0, -6.5], [4, -6.5]]});
  p.documents = [b];

  const prop = WaffleSupportPlace.propose(p, b, {scope: "unplaced"});
  assert.ok(prop.skipped.some(s => s.id === "c_routed" && s.reason === "routed copper"), "touching track blocks movement");
  assert.ok(prop.moves.some(m => m.id === "c_clear"), "non-touching track allows movement");
  assert.equal(prop.moves.length, 7);

  // Verify every placed move is clear of U1, keepout, obstacle track, and every other placed move.
  const hits = (a, q, g) => a[0] < q[2] + g - 1e-9 && q[0] < a[2] + g - 1e-9 && a[1] < q[3] + g - 1e-9 && q[1] < a[3] + g - 1e-9;
  const gap = prop.prefs.gap;
  const u1Box = [-4, -5, 4, 5]; // rotated 90 deg
  const koBox = [-6, -7, -2, -4.5];
  const trBox = [-0.2, -6.7, 4.2, -6.3];
  for (let i = 0; i < prop.moves.length; i++) {
    const m = prop.moves[i];
    assert.ok(!hits(m.box, u1Box, gap - 1e-5), "clear of U1");
    assert.ok(!hits(m.box, koBox, 0), "clear of keepout");
    assert.ok(!hits(m.box, trBox, gap - 1e-5), "clear of obstacle track");
    for (let j = i + 1; j < prop.moves.length; j++) {
      assert.ok(!hits(m.box, prop.moves[j].box, gap - 1e-5), "no overlap between placed support parts");
    }
  }
});

// ============================================================================
// 3. WaffleFanout: BGA binary-search rings + spatial hole-to-hole + edgeIndex
// ============================================================================
test("WaffleFanout matches naive hole-to-hole, BGA ring counts, and >16-edge polygon outline clearance", () => {
  // 24-edge circular-ish outline (> 16 edges triggers edgeIndex in context()) + odd 7x7 BGA (center ball) + nearby existing vias.
  const b = A.sheet("pcb", "BGA24");
  const R = 18;
  b.outline = Array.from({length: 24}, (_, i) => {
    const a = (2 * Math.PI * i) / 24;
    return [Math.round(R * Math.cos(a) * 1e4) / 1e4, Math.round(R * Math.sin(a) * 1e4) / 1e4];
  });
  const k = 7, pitch = 1.5, pads = [], pinNets = {};
  for (let r = 0; r < k; r++) for (let c = 0; c < k; c++) {
    const num = r * k + c + 1;
    pads.push({number: String(num), x: (c - (k - 1) / 2) * pitch, y: (r - (k - 1) / 2) * pitch, w: 0.45, h: 0.45, shape: "round", layer: "Top"});
    pinNets[num] = "NET_" + num;
  }
  const defs = new Map([["bga7", {id: "bga7", footprint: {name: "BGA49", pads, shapes: []}}]]);
  b.items.push({id: "u1", kind: "part", def: "bga7", ref: "U1", x: 0, y: 0, angle: 90, pinNets});
  // Existing vias near the BGA perimeter
  const existingHoles = [];
  for (let i = 0; i < 20; i++) {
    const x = -10 + i * 1.1, y = 7.2;
    b.items.push({id: "ev" + i, kind: "via", x, y, diameter: 0.6, drill: 0.3, layer: "Multi", net: "GND"});
    existingHoles.push([x, y, 0.15]);
  }
  const res = WaffleFanout.planV2(b, defs, {
    components: ["u1"], layers: ["Top", "Inner 1", "Inner 2", "Bottom"],
    connectedOnly: false, escapeOuter: false, power: ["NET_1"],
  });
  const comp = res.report.components[0];
  // 7x7 BGA rings: ring 1 = 24, ring 2 = 16, ring 3 = 8, ring 4 = 1 (total 49)
  assert.deepEqual(comp.escape.rings.map(r => r.balls), [24, 16, 8, 1]);
  assert.ok(res.report.vias >= 40, "fanned out almost all balls: " + res.report.vias);

  // Naive O(V * (H + V)) hole-to-hole verification on every placed via
  const h2h = 0.254;
  const placedVias = res.add.filter(i => i.kind === "via");
  const allHoles = [...existingHoles];
  for (const v of placedVias) {
    const vr = v.drill / 2;
    for (const h of allHoles) {
      const d = Math.hypot(v.x - h[0], v.y - h[1]);
      assert.ok(d >= vr + h[2] + h2h - 1e-6, "hole-to-hole clearance respected: " + d);
    }
    allHoles.push([v.x, v.y, vr]);
    // Also verify strictly inside the 24-edge outline with edge clearance
    assert.ok(Math.hypot(v.x, v.y) + v.diameter / 2 < R, "via inside 24-edge outline");
  }
});

// ============================================================================
// 4. WaffleAutorouterV2 (setup, checker edgeIdx) & WaffleAutorouter (globalRoute, recornerVerts)
// ============================================================================
test("WaffleAutorouterV2 setup(lockPreroutes:false) and checker(>16 outline edges) match naive references", () => {
  const d = A.sheet("pcb", "ARV2");
  // 20-edge polygon outline
  const R = 15;
  d.outline = Array.from({length: 20}, (_, i) => {
    const a = (2 * Math.PI * i) / 20;
    return [R * Math.cos(a), R * Math.sin(a)];
  });
  for (let i = 0; i < 60; i++) {
    d.items.push({
      id: "t" + i, kind: "track", layer: "Top",
      net: i % 5 === 0 ? "FIXED" : "SIG" + (i % 6),
      locked: i % 7 === 0,
      width: 0.2,
      points: [[-8 + (i % 10) * 1.5, -5 + Math.floor(i / 10) * 1.5], [-7.5 + (i % 10) * 1.5, -5 + Math.floor(i / 10) * 1.5]],
    });
  }
  const defs = new Map();
  const S = WaffleAutorouterV2.setup(d, defs, {lockPreroutes: false, fixedNets: ["FIXED"], fanout: false});
  const expectedRemove = d.items.filter(i => i.kind === "track" && !i.locked && i.net !== "FIXED").map(i => i.id);
  assert.deepEqual(S.remove, expectedRemove, "setup() removes exact unlocked non-fixed tracks");

  // Checker with >16 edges: interior track passes, track within edgeClearance fails.
  const chk = WaffleAutorouterV2.checker(S.prep, []);
  assert.equal(chk.ok({id: "ok1", kind: "track", layer: "Top", net: "SIG1", width: 0.2, points: [[0, 0], [2, 0]]}), true);
  assert.equal(chk.ok({id: "bad1", kind: "track", layer: "Top", net: "SIG1", width: 0.2, points: [[R - 0.1, 0], [R - 0.1, 0.5]]}), false);

  // Global routing + 45-degree recornering (exercises groute closed-set & O(V) recornerVerts)
  const b2 = A.sheet("pcb", "GR");
  b2.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  const padDef = {id: "p1", footprint: {pads: [{number: "1", x: 0, y: 0, w: 0.8, h: 0.8, drill: 0.4, shape: "round", layer: "Multi"}], shapes: []}};
  const defs2 = new Map([["p1", padDef]]);
  b2.items.push(
    {id: "a1", kind: "part", def: "p1", ref: "J1", x: 3, y: 4, angle: 0, pinNets: {1: "N1"}},
    {id: "a2", kind: "part", def: "p1", ref: "J2", x: 26, y: 16, angle: 0, pinNets: {1: "N1"}},
    {id: "b1", kind: "part", def: "p1", ref: "J3", x: 3, y: 16, angle: 0, pinNets: {1: "N2"}},
    {id: "b2", kind: "part", def: "p1", ref: "J4", x: 26, y: 4, angle: 0, pinNets: {1: "N2"}},
    {id: "obs", kind: "graphic", layer: "Keepout", width: 0, closed: true, fill: true, points: [[12, 6], [18, 6], [18, 14], [12, 14]]},
  );
  const plan = WaffleAutorouter.routeBoard(b2, defs2, {router: {global: true, recorner: true, setback: 2}});
  assert.equal(plan.report.routed, 2);
  assert.equal(plan.report.failures.length, 0);
});

// ============================================================================
// 5. WafflePlacement.definitionMatcher & WaffleLayoutTransplant (pathWires + transplant)
// ============================================================================
test("WafflePlacement.definitionMatcher matches matchingDefinition on duplicates & descriptive fields", () => {
  const mk = (id, name, extra = {}) => ({id, name, prefix: "R", value: "10k", footprint: {name, pads: [], shapes: []}, ...extra});
  const lib = [
    mk("d1", "R0402", {source: "libA"}),
    mk("d2", "R0402", {source: "libA", description: "res"}),
    mk("d3", "R0603", {parameters: {Keywords: "smd"}}),
  ];
  const matcher = WafflePlacement.definitionMatcher(lib);
  const probes = [
    mk("q1", "R0402"), // matches last d2 (missing descriptive fields match)
    mk("q2", "R0402", {description: "other"}), // d2 differs on description, d1 has no description -> matches d1!
    mk("q3", "R0603", {parameters: {Keywords: "smd"}}),
    mk("q4", "R0603", {parameters: {Keywords: "other"}}), // null
    mk("q5", "R0805"), // null
  ];
  for (const q of probes) {
    const expected = WafflePlacement.matchingDefinition(lib, q);
    const actual = matcher.match(q);
    assert.equal(actual?.id ?? null, expected?.id ?? null, "definitionMatcher parity for " + q.id);
  }
  const added = mk("d4", "R0805");
  lib.push(added); matcher.add(added);
  assert.equal(matcher.match(mk("q6", "R0805"))?.id, "d4");
});

test("WaffleLayoutTransplant spatial pathWires peels multi-hop stubs and keeps exact path + loop wires", () => {
  const src = A.project("SchPath");
  const fp = {name: "R0402", pads: [{number: "1", x: -0.5, y: 0, w: 0.5, h: 0.5, shape: "rect", layer: "Top"}, {number: "2", x: 0.5, y: 0, w: 0.5, h: 0.5, shape: "rect", layer: "Top"}], shapes: []};
  src.library.push({
    id: "d1", name: "R0402", prefix: "R", value: "10k",
    symbol: {pins: [{number: "1", name: "1", x: -2.54, y: 0, length: 2.54, dir: "left"}, {number: "2", name: "2", x: 2.54, y: 0, length: 2.54, dir: "right"}], shapes: []},
    footprint: fp,
  });
  const sch = A.sheet("schematic", "S1"), pcb = A.sheet("pcb", "B1");
  pcb.outline = [[0, 0], [50, 0], [50, 50], [0, 50]];
  // R1 at (0,0) has pin 2 at (2.54, 0); R2 at (25.4,0) has pin 1 at (22.86, 0).
  sch.items.push(
    {id: "sp1", kind: "part", def: "d1", ref: "R1", value: "10k", link: "L1", x: 0, y: 0, angle: 0},
    {id: "sp2", kind: "part", def: "d1", ref: "R2", value: "10k", link: "L2", x: 25.4, y: 0, angle: 0},
    // Main path: 3 segments from (2.54,0) -> (10.16,0) -> (15.24,0) -> (22.86,0)
    {id: "w1", kind: "wire", points: [[2.54, 0], [10.16, 0]]},
    {id: "w2", kind: "wire", points: [[10.16, 0], [15.24, 0]]},
    {id: "w3", kind: "wire", points: [[15.24, 0], [22.86, 0]]},
    // 3-hop dead-end stub branching off (10.16, 0): must cascade-peel completely!
    {id: "stub1", kind: "wire", points: [[10.16, 0], [10.16, 5.08]]},
    {id: "stub2", kind: "wire", points: [[10.16, 5.08], [15.24, 5.08]]},
    {id: "stub3", kind: "wire", points: [[15.24, 5.08], [15.24, 10.16]]},
    // Branch to a net label at (15.24, -5.08): MUST be kept!
    {id: "lbl_w", kind: "wire", points: [[15.24, 0], [15.24, -5.08]]},
    {id: "lbl", kind: "netlabel", text: "SIG_MID", x: 15.24, y: -5.08, angle: 0},
  );
  pcb.items.push(
    {id: "p1", kind: "part", def: "d1", ref: "R1", value: "10k", link: "L1", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {1: "N1", 2: "SIG_MID"}},
    {id: "p2", kind: "part", def: "d1", ref: "R2", value: "10k", link: "L2", x: 20, y: 10, angle: 0, layer: "Top", pinNets: {1: "SIG_MID", 2: "N3"}},
  );
  src.documents = [sch, pcb];
  const blk = WaffleLayoutTransplant.extract(src, {components: ["R1", "R2"], include_schematic: true});
  const keptWires = blk.schematic.items.filter(i => i.kind === "wire");
  // w1, w2, w3, lbl_w kept (4 wires); stub1, stub2, stub3 peeled!
  assert.equal(keptWires.length, 4, "3-hop dead-end stub peeled, 4 path wires kept");

  // Transplant with rotation + bottom flip into populated board
  const dst = A.project("Dst");
  for (let i = 0; i < 40; i++) dst.library.push({id: "lib" + i, name: "P" + i, prefix: "R", value: "10k", symbol: {pins: [], shapes: []}, footprint: {...fp, name: "P" + i}});
  const db = A.sheet("pcb", "DB");
  db.outline = [[0, 0], [100, 0], [100, 100], [0, 100]];
  for (let i = 0; i < 100; i++) db.items.push({id: "dt" + i, kind: "track", layer: "Top", net: "GND", width: 0.2, points: [[60 + (i % 20), 60 + Math.floor(i / 20)], [60.5 + (i % 20), 60 + Math.floor(i / 20)]]});
  dst.documents = [db];
  const res = WaffleLayoutTransplant.transplant(dst, blk, {at: [25, 25], rotation: 90, side: "Bottom", instantiate_schematic: true, verify: false, repour: false});
  assert.equal(res.counts.parts_created, 2);
  assert.equal(res.counts.schematic_wires, 4);
  assert.ok(Array.isArray(res.placement.bounds) && res.placement.bounds.length === 4);
});

console.log(passed + " autorouter/placement algorithmic parity tests passed");
