"use strict";
// Oracle-parity and algorithmic scaling regression tests for fab-outputs:
//   1. WaffleFabOutputs.tidy / fracture / pourOrder (fab-outputs.js)
//   2. WaffleFabProfiles.edgeCheck (fab-profiles.js)
//   3. WaffleGerberParser.compareOutlines (gerber-parse.js)
//   4. WaffleODB.build profile inspection & cutout clustering (odb.js)
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "model", "spatial", "stackup", "rules", "viastack", "parts", "pcb-pours", "pcb-appearance",
  "board-shape", "board-shape-editing", "board-shape-sources", "polygon-pour", "bom", "netlist",
  "variants", "zip", "fab-presets", "packages/fab-outputs/presets/jlcpcb", "fab-profiles",
  "fab-outputs", "gerber-parse", "board-edit", "panel", "shared/encoding-crypto/vendor/zipjs-deflate",
  "odb-eda", "odb",
]) require(appFile(m + ".js"));

const FO = globalThis.WaffleFabOutputs;
const FP = globalThis.WaffleFabProfiles;
const GP = globalThis.WaffleGerberParser;
const ODB = globalThis.WaffleODB;
const W = globalThis.Waffle;

// Deterministic PRNG for reproducible fuzz/parity tests.
function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// ============================================================================
// 1. WaffleFabOutputs.tidy — exact parity against naive O(N^2) reference
// ============================================================================
function naiveTidy(q) {
  const rows = new Map(), cols = new Map();
  const add = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
  for (const p of q) { add(rows, p[1], p[0]); add(cols, p[0], p[1]); }
  const n = q.length, out = [];
  for (let i = 0; i < n; i++) {
    const a = q[i], b = q[(i + 1) % n];
    const k = a[1] === b[1] ? 0 : a[0] === b[0] ? 1 : -1;
    const line = k === 0 ? rows.get(a[1]) : k === 1 ? cols.get(a[0]) : null;
    out.push(a);
    if (!line || line.length < 3) continue;
    const lo = Math.min(a[k], b[k]), hi = Math.max(a[k], b[k]);
    const inside = [...new Set(line.filter(v => v > lo && v < hi))].sort((x, y) => a[k] < b[k] ? x - y : y - x);
    for (const v of inside) out.push(k === 0 ? [v, a[1]] : [a[0], v]);
  }
  const same = (p, r) => p[0] === r[0] && p[1] === r[1], s = [];
  for (const p of out) {
    s.push(p);
    while (s.length >= 3 && same(s.at(-1), s.at(-3))) s.splice(-2, 2);
  }
  for (let changed = true; changed && s.length >= 3;) {
    changed = false;
    if (same(s.at(-2), s[0])) { s.pop(); s.shift(); changed = true; }
    else if (same(s.at(-1), s[1])) { s.shift(); s.shift(); changed = true; }
    else if (same(s.at(-1), s[0])) { s.pop(); changed = true; }
  }
  return s.length === n && out.length === n ? q : s;
}

{
  const edgeCases = [
    [],
    [[0, 0]],
    [[0, 0], [10, 0]],
    [[0, 0], [10, 0], [5, 10]],
    // Valid axis-aligned rectangle (must return same reference)
    [[0, 0], [100, 0], [100, 50], [0, 50]],
    // Horizontal & vertical cut-in splits in both directions + spikes
    [[0, 0], [100, 0], [100, 100], [0, 100], [0, 50], [30, 50], [30, 80], [70, 80], [70, 20], [30, 20], [30, 50], [0, 50]],
    // Inline nested spike a->b->c->b->a
    [[0, 0], [50, 0], [50, 10], [50, 20], [50, 10], [50, 0], [100, 0], [100, 100], [0, 100]],
    // Wrap-around spikes (all 3 cyclic rules)
    [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0], [10, 0]],
    [[10, 0], [0, 0], [10, 0], [10, 10], [0, 10]],
    [[0, 0], [10, 0], [20, 0], [10, 0], [10, 10], [0, 10], [0, 0]],
    // Zero-length edges and duplicate coordinates
    [[0, 0], [0, 0], [50, 0], [50, 0], [50, 50], [0, 50]],
  ];
  for (const poly of edgeCases) {
    const got = FO.tidy(poly);
    const exp = naiveTidy(poly);
    assert.deepEqual(got, exp, "tidy parity failed on edge case");
    if (exp === poly) assert.equal(got, poly, "tidy must preserve identity on already-tidy contours");
  }

  // Randomized Manhattan contours with shared rows/cols and injected spikes
  const rng = makeRng(0xC0FFEE1);
  for (let trial = 0; trial < 40; trial++) {
    const pts = [];
    let x = 0, y = 0;
    const steps = 10 + (trial % 25);
    for (let i = 0; i < steps; i++) {
      if (i % 2 === 0) x = Math.floor(rng() * 8) * 10;
      else y = Math.floor(rng() * 8) * 10;
      pts.push([x, y]);
      if (rng() < 0.2) {
        const dx = rng() < 0.5 ? 10 : 0, dy = dx ? 0 : 10;
        pts.push([x + dx, y + dy], [x, y]);
      }
    }
    assert.deepEqual(FO.tidy(pts), naiveTidy(pts), `tidy parity failed on trial ${trial}`);
  }

  // Deterministic scaling check: comb polygon with M teeth sharing the same y=0 and y=10 rows
  const makeComb = teeth => {
    const pts = [[0, 100]];
    for (let i = 0; i < teeth; i++) {
      const x0 = i * 4, x1 = x0 + 2;
      pts.push([x0, 0], [x1, 0], [x1, 10], [x0 + 4, 10]);
    }
    pts.push([teeth * 4, 100]);
    return pts;
  };
  const smallComb = makeComb(200);
  assert.deepEqual(FO.tidy(smallComb), naiveTidy(smallComb), "tidy comb parity");
  const bigComb = makeComb(2500); // 10,002 vertices all on y=0 and y=10
  const t0 = Date.now();
  const resBig = FO.tidy(bigComb);
  const dtBig = Date.now() - t0;
  assert.equal(resBig.length, bigComb.length);
  assert.ok(dtBig < 500, `tidy(10k comb) took ${dtBig} ms (expected O(N log N))`);
}

// ============================================================================
// 2. WaffleFabOutputs.fracture (repeated vertices) & pourOrder (chain + cycle)
// ============================================================================
{
  const polyArea = r => {
    let a = 0;
    for (let i = 0, n = r.length; i < n; i++) {
      const p = r[i], q = r[(i + 1) % n];
      a += p[0] * q[1] - q[0] * p[1];
    }
    return Math.abs(a) / 2;
  };
  // Outer rectangle with two holes touching the outline and each other (repeated vertices)
  const outer = [[0, 0], [1000, 0], [1000, 1000], [0, 1000]];
  const h1 = [[0, 200], [500, 200], [500, 500], [0, 500]];
  const h2 = [[500, 500], [800, 500], [800, 800], [500, 800]];
  const pieces = FO.fracture(outer, [h1, h2]);
  assert.ok(Array.isArray(pieces) && pieces.length >= 2, "fracture returned hole-free pieces");
  const totalArea = pieces.reduce((s, r) => s + polyArea(r), 0);
  assert.equal(totalArea, polyArea(outer) - polyArea(h1) - polyArea(h2), "fracture preserved exact area");

  // Overlapping pour chain: K nested/stepped pours on one net where pour i's hole overlaps pour i+1's copper.
  const PP = globalThis.WafflePCBPours;
  const square = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const makeNestedPourProject = count => {
    const regions = [];
    const step = 4;
    const outerHalf = count * step + 10;
    for (let i = 0; i < count; i++) {
      const r = outerHalf - i * step;
      const holeR = r - 1.5;
      const rings = holeR > 1
        ? [square(-r, -r, r, r), square(-holeR, -holeR, holeR, holeR).reverse()]
        : [square(-r, -r, r, r)];
      regions.push(PP.region(rings, "Top", "GND"));
    }
    const pcb = {
      id: "pcb-1", kind: "pcb", name: "NestedPours",
      outline: square(-outerHalf - 2, -outerHalf - 2, outerHalf + 2, outerHalf + 2),
      items: [],
      pcbDrawing: {pours: regions},
    };
    return {name: "NestedPours", library: [], documents: [pcb]};
  };
  const proj16 = makeNestedPourProject(16);
  const model16 = FO.analyse(proj16, proj16.documents[0]);
  const topPours16 = model16.layers.get("Top").filter(f => f.t === "pour");
  assert.equal(topPours16.length, 16, "all 16 overlapping pours preserved");
  // Each enclosing pour has a hole over the next inner pour's copper, so it must be emitted BEFORE the inner pour.
  for (let i = 1; i < topPours16.length; i++) {
    assert.ok(topPours16[i - 1].rings[0][0] < topPours16[i].rings[0][0], "pourOrder emitted enclosing-hole pours before inner copper");
  }
  // Mutual-hole cycle: pour A has 1 hole over B's copper AND B has 2 holes over A's copper.
  const cycA = PP.region([square(0, 0, 20, 20), square(12, 2, 18, 18).reverse()], "Top", "GND");
  const cycB = PP.region([square(10, 0, 30, 20), square(10.5, 4, 11.5, 16).reverse(), square(18.5, 4, 19.5, 16).reverse()], "Top", "GND");
  const cycProj = {
    name: "CyclePours", library: [],
    documents: [{id: "pcb-c", kind: "pcb", name: "CyclePours", outline: square(-2, -2, 32, 22), items: [], pcbDrawing: {pours: [cycA, cycB]}}],
  };
  const cycModel = FO.analyse(cycProj, cycProj.documents[0]);
  const cycPours = cycModel.layers.get("Top").filter(f => f.t === "pour");
  assert.equal(cycPours.length, 2, "cyclic pours both emitted");
  assert.ok(cycPours.some(p => p.cut && p.cut.size > 0), "pourOrder broke mutual-hole cycle via cut");
}

// ============================================================================
// 3. WaffleFabProfiles.edgeCheck — exact parity against naive O(F * E) oracle
// ============================================================================
function naiveEdgeCheck(board, defs, limit, cap = 200) {
  const EPS = 1e-9;
  const round = v => Math.round(v * 1e6) / 1e6 + 0;
  const out = [], ol = Array.isArray(board?.outline) ? board.outline : [];
  if (!(limit > 0) || ol.length < 3) return out;
  const segs = ol.map((p, i) => [p, ol[(i + 1) % ol.length]]);
  const segDist = (p, q) => {
    let best = Infinity;
    for (const [a, b] of segs) best = Math.min(best, q ? WaffleGeometry.segmentDistance(p, q, a, b) : W.nearSegment(p, a, b));
    return best;
  };
  const flag = (id, at, gap, what) => {
    if (gap + EPS < limit && out.length < cap) out.push({id, at, actual: round(Math.max(0, gap)), required: limit, what});
  };
  for (const i of board.items || []) {
    if (i.kind === "track" && /^(Top|Bottom|Inner \d+)$/.test(i.layer || "Top") && i.points?.length > 1) {
      let g = Infinity;
      for (let n = 1; n < i.points.length; n++) g = Math.min(g, segDist(i.points[n - 1], i.points[n]));
      flag(i.id, i.points[0], g - (i.width || 0) / 2, "Track");
    } else if (i.kind === "via" || i.kind === "pad") {
      flag(i.id, [i.x, i.y], segDist([i.x, i.y]) - Math.max(i.diameter || 0, i.w || 0, i.h || 0) / 2, i.kind === "via" ? "Via" : "Pad");
    } else if (i.kind === "part") {
      const fp = W.placedFootprint(defs, i, board);
      for (const p of fp?.pads || []) {
        const at = W.world([p.x, p.y], i);
        flag(i.id, at, segDist(at) - Math.max(p.w || 0, p.h || 0) / 2, "Pad " + (i.ref || "") + "-" + (p.number || ""));
      }
    }
  }
  return out;
}

{
  const makeCircleOutline = (edges, radius = 50) => {
    const ol = [];
    for (let i = 0; i < edges; i++) {
      const a = 2 * Math.PI * i / edges;
      ol.push([radius * Math.cos(a), radius * Math.sin(a)]);
    }
    return ol;
  };
  const def = {
    id: "pkg1", name: "DualPad",
    footprint: {
      name: "DualPad",
      pads: [
        {number: "1", x: -1.5, y: 0, w: 1.2, h: 0.8, shape: "rect", layer: "Top"},
        {number: "2", x: 1.5, y: 0, w: 1.2, h: 0.8, shape: "rect", layer: "Top"},
      ],
      shapes: [],
    },
  };
  const defs = new Map([[def.id, def]]);

  const rng = makeRng(0xED6E2026);
  const items = [];
  for (let i = 0; i < 120; i++) {
    const ang = rng() * 2 * Math.PI;
    // Mix deep interior (r=5..40) and near-edge (r=48.5..50.2) features
    const rad = i % 4 === 0 ? 48.2 + rng() * 2.0 : 5 + rng() * 38;
    const x = rad * Math.cos(ang), y = rad * Math.sin(ang);
    if (i % 3 === 0) {
      const a2 = ang + (rng() - 0.5) * 0.25;
      const r2 = rad + (rng() - 0.5) * 3;
      items.push({
        id: "t" + i, kind: "track", layer: i % 6 === 0 ? "Bottom" : "Top", width: 0.25,
        points: [[x, y], [r2 * Math.cos(a2), r2 * Math.sin(a2)], [x * 0.7, y * 0.7]],
      });
    } else if (i % 3 === 1) {
      items.push({id: "v" + i, kind: i % 2 ? "via" : "pad", x, y, diameter: 0.6, w: 0.8, h: 0.5, layer: "Top"});
    } else {
      items.push({id: "u" + i, kind: "part", def: "pkg1", ref: "U" + i, x, y, angle: (i * 37) % 360, mirror: i % 2 === 0, layer: i % 4 === 0 ? "Bottom" : "Top"});
    }
  }
  // Non-copper track must be ignored
  items.push({id: "silk1", kind: "track", layer: "Silk", width: 0.2, points: [[49.9, 0], [50, 0]]});

  const board = {outline: makeCircleOutline(128, 50), items};
  for (const limit of [0, 0.3, 0.8, 2.0]) {
    for (const cap of [0, 5, 200]) {
      assert.deepEqual(FP.edgeCheck(board, defs, limit, cap), naiveEdgeCheck(board, defs, limit, cap),
        `edgeCheck parity failed for limit=${limit} cap=${cap}`);
    }
  }
  // Degenerate cases: empty outline, <3 outline, non-finite outline point
  assert.deepEqual(FP.edgeCheck({outline: [], items}, defs, 0.5), []);
  assert.deepEqual(FP.edgeCheck({outline: [[0, 0], [10, 0]], items}, defs, 0.5), []);
  const badBoard = {outline: [...makeCircleOutline(24, 50), [NaN, 0]], items: items.slice(0, 10)};
  assert.deepEqual(FP.edgeCheck(badBoard, defs, 0.5), naiveEdgeCheck(badBoard, defs, 0.5));

  // Round 2 regression: track starting deep inside board whose final endpoint nears or crosses the edge
  {
    const rectOutline = [[0, 0], [100, 0], [100, 60], [0, 60]];
    const endNear = {id: "t-end", kind: "track", layer: "Top", width: 0.2, points: [[50, 30], [99.8, 30]]};
    const crossEdge = {id: "t-cross", kind: "track", layer: "Top", width: 0.2, points: [[50, 20], [120, 20]]};
    const safeTrack = {id: "t-safe", kind: "track", layer: "Top", width: 0.2, points: [[20, 30], [80, 30]]};
    const nanTrack = {id: "t-nan", kind: "track", layer: "Top", width: 0.2, points: [[50, 30], [NaN, 30]]};
    const rBoard = {outline: rectOutline, items: [endNear, crossEdge, safeTrack, nanTrack]};
    const got = FP.edgeCheck(rBoard, defs, 0.5);
    assert.deepEqual(got, naiveEdgeCheck(rBoard, defs, 0.5), "edgeCheck detects near-ending and crossing tracks");
    assert.deepEqual(got.map(x => [x.id, x.actual]), [["t-end", 0.1], ["t-cross", 0]], "exact gap for near-end and crossing tracks");
    // Same regression on a >16-edge outline so the WaffleSpatial path is exercised too
    const cBoard = {outline: makeCircleOutline(64, 50), items: [
      {id: "c-end", kind: "track", layer: "Top", width: 0.2, points: [[0, 0], [49.75, 0]]},
      {id: "c-cross", kind: "track", layer: "Top", width: 0.2, points: [[0, 0], [60, 0]]},
    ]};
    const cGot = FP.edgeCheck(cBoard, defs, 0.5);
    assert.deepEqual(cGot, naiveEdgeCheck(cBoard, defs, 0.5), "spatial edgeCheck detects near-end and crossing tracks");
    assert.equal(cGot.length, 2);
    assert.equal(cGot[1].actual, 0);
  }

  // Scaling check: 256-edge curved outline with 3,000 tracks/vias
  const largeItems = [];
  for (let i = 0; i < 3000; i++) {
    const a = (i * 2.399963) % (2 * Math.PI);
    const r = 5 + (i % 40);
    largeItems.push({id: "lt" + i, kind: "track", layer: "Top", width: 0.2, points: [[r * Math.cos(a), r * Math.sin(a)], [(r + 1) * Math.cos(a), (r + 1) * Math.sin(a)]]});
  }
  const largeBoard = {outline: makeCircleOutline(256, 50), items: largeItems};
  const t0 = Date.now();
  const largeRes = FP.edgeCheck(largeBoard, defs, 0.5);
  const dtLarge = Date.now() - t0;
  assert.deepEqual(largeRes, []);
  assert.ok(dtLarge < 500, `edgeCheck(256 outline x 3000 tracks) took ${dtLarge} ms`);
}

// ============================================================================
// 4. WaffleGerberParser.compareOutlines — exact parity against naive O(S * |Q|)
// ============================================================================
function naiveSegDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}
function naiveCompareOutlines(ref, out, step = 0.05) {
  const strokes = parsed => GP.flatShapes(parsed.shapes).filter(s => s.k === "capsule");
  const segsOf = parsed => strokes(parsed).filter(s => s.dark).map(s => [[s.x1, s.y1], [s.x2, s.y2]]);
  const A = segsOf(ref), B = segsOf(out);
  const one = (P, Q) => {
    let max = 0;
    for (const [a, b] of P) {
      const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
      for (let k = 0; k <= n; k++) {
        const p = [a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n];
        let d = Infinity;
        for (const [c, e] of Q) d = Math.min(d, naiveSegDist(p, c, e));
        max = Math.max(max, d);
      }
    }
    return max;
  };
  const box = segs => segs.length
    ? segs.flat().reduce((b, p) => [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity])
    : null;
  const len = segs => segs.reduce((s, [a, b]) => s + Math.hypot(b[0] - a[0], b[1] - a[1]), 0);
  return {
    refBox: box(A), outBox: box(B), refLength: len(A), outLength: len(B),
    maxDev: Math.max(one(A, B), one(B, A)),
    refWidth: strokes(ref)[0]?.r * 2 || 0, outWidth: strokes(out)[0]?.r * 2 || 0,
  };
}

{
  const makeOutlineParsed = (pts, r = 0.05) => {
    const shapes = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      shapes.push({k: "capsule", x1: a[0], y1: a[1], x2: b[0], y2: b[1], r, dark: true});
    }
    return {shapes};
  };
  const makeStar = (n, r0, r1, dx = 0, dy = 0, rot = 0) => {
    const pts = [];
    for (let i = 0; i < n; i++) {
      const a = 2 * Math.PI * i / n + rot;
      const rad = i % 2 === 0 ? r0 : r1;
      pts.push([dx + rad * Math.cos(a), dy + rad * Math.sin(a)]);
    }
    return pts;
  };
  const assertOutlineParity = (ref, out, step, label) => {
    const got = GP.compareOutlines(ref, out, step);
    const exp = naiveCompareOutlines(ref, out, step);
    assert.deepEqual(got.refBox, exp.refBox, label + " refBox");
    assert.deepEqual(got.outBox, exp.outBox, label + " outBox");
    assert.equal(got.refWidth, exp.refWidth, label + " refWidth");
    assert.equal(got.outWidth, exp.outWidth, label + " outWidth");
    assert.ok(Math.abs(got.refLength - exp.refLength) <= 1e-12, label + " refLength");
    assert.ok(Math.abs(got.outLength - exp.outLength) <= 1e-12, label + " outLength");
    if (!Number.isFinite(exp.maxDev)) assert.equal(got.maxDev, exp.maxDev, label + " maxDev inf");
    else assert.ok(Math.abs(got.maxDev - exp.maxDev) <= 1e-12, `${label} maxDev ${got.maxDev} vs ${exp.maxDev}`);
  };

  const empty = {shapes: []};
  const star60 = makeOutlineParsed(makeStar(60, 20, 18));
  const star60Shift = makeOutlineParsed(makeStar(60, 20, 18, 45, -30, 0.03));
  const star60Perturb = makeOutlineParsed(makeStar(60, 20.15, 17.9, 0.05, -0.02, 0.01));
  // Degenerate: duplicate & zero-length segments + exponentially spaced segments
  const degen = {
    shapes: [
      {k: "capsule", x1: 0, y1: 0, x2: 0, y2: 0, r: 0.05, dark: true},
      {k: "capsule", x1: 0, y1: 0, x2: 0, y2: 0, r: 0.05, dark: true},
      ...Array.from({length: 30}, (_, i) => ({k: "capsule", x1: 2 ** (i / 4), y1: 0, x2: 2 ** ((i + 1) / 4), y2: 0.1 * i, r: 0.05, dark: true})),
    ],
  };

  assertOutlineParity(empty, empty, 0.2, "both empty");
  assertOutlineParity(star60, empty, 0.2, "out empty");
  assertOutlineParity(empty, star60, 0.2, "ref empty");
  assertOutlineParity(star60, star60, 0.2, "identical");
  assertOutlineParity(star60, star60Shift, 0.2, "far shifted");
  assertOutlineParity(star60, star60Perturb, 0.1, "perturbed");
  assertOutlineParity(degen, star60, 0.5, "degenerate + exponential");

  // Regression: NaN/non-finite segment coordinates must terminate cleanly and match naive oracle
  const nanOutline = {
    shapes: [
      ...Array.from({length: 12}, (_, i) => ({k: "capsule", x1: i, y1: 0, x2: i + 1, y2: 1, r: 0.05, dark: true})),
      {k: "capsule", x1: NaN, y1: NaN, x2: NaN, y2: NaN, r: 0.05, dark: true},
    ],
  };
  const nanGot = GP.compareOutlines(star60, nanOutline, 1.0);
  const nanExp = naiveCompareOutlines(star60, nanOutline, 1.0);
  assert.ok(Number.isNaN(nanGot.maxDev) && Number.isNaN(nanExp.maxDev), "compareOutlines handles NaN segments without hanging");

  // Regression: subnormal d*d underflow (0 < d < 1e-162) must not prune an exact-0 coincident segment
  const shared10 = Array.from({length: 10}, (_, i) => ({k: "capsule", x1: 10 + i, y1: 10, x2: 11 + i, y2: 10, r: 0.05, dark: true}));
  const underflowRef = {
    shapes: [
      ...shared10,
      {k: "capsule", x1: 0, y1: 0, x2: 0, y2: 0, r: 0.05, dark: true},
      {k: "capsule", x1: 0, y1: 1e-180, x2: 0, y2: 1e-180, r: 0.05, dark: true},
    ],
  };
  const underflowOut = {
    shapes: [
      ...shared10,
      {k: "capsule", x1: 0, y1: 1e-180, x2: 0, y2: 1e-180, r: 0.05, dark: true},
      {k: "capsule", x1: 0, y1: 0, x2: 0, y2: 0, r: 0.05, dark: true},
    ],
  };
  assert.equal(GP.compareOutlines(underflowRef, underflowOut, 1.0).maxDev, 0,
    "compareOutlines finds exact-0 segment even after visiting a 1e-180 segment");

  // Round 2 regression: huge finite coordinates (~1e308) must not overflow BVH centroid/pivot to Infinity
  const hugeA = {shapes: Array.from({length: 16}, (_, i) => {
    const v = 1e308 - i * 1e294;
    return {k: "capsule", x1: v, y1: v, x2: v, y2: v, r: 0.05, dark: true};
  })};
  const hugeRes = GP.compareOutlines(hugeA, hugeA, 1);
  assert.equal(hugeRes.maxDev, 0, "compareOutlines handles ~1e308 coordinates without centroid overflow");

  // Round 2 regression: ULP boundary where boxDist2(dx^2+dy^2) rounds slightly above best^2
  {
    const ulpRef = {shapes: [{k: "capsule", x1: 0, y1: 0, x2: 0, y2: 0, r: 0.05, dark: true}]};
    const eps = 1 - 1e-15;
    const ulpOut = {
      shapes: [
        ...Array.from({length: 12}, (_, i) => ({k: "capsule", x1: 100 + i, y1: 100, x2: 101 + i, y2: 100, r: 0.05, dark: true})),
        {k: "capsule", x1: 1, y1: 1, x2: 1, y2: 1, r: 0.05, dark: true},
        {k: "capsule", x1: eps, y1: eps, x2: eps, y2: eps, r: 0.05, dark: true},
      ],
    };
    const got = GP.compareOutlines(ulpRef, ulpOut, 1.0);
    const exp = naiveCompareOutlines(ulpRef, ulpOut, 1.0);
    assert.equal(got.maxDev, exp.maxDev, "nearestSegDist does not falsely prune at 1-ULP boundary");
  }

  // Scaling check: 600-segment curved outline comparison
  const bigA = makeOutlineParsed(makeStar(600, 40, 39.5));
  const bigB = makeOutlineParsed(makeStar(600, 40.05, 39.48, 0.02, -0.01));
  const t0 = Date.now();
  const res = GP.compareOutlines(bigA, bigB, 0.05);
  const dt = Date.now() - t0;
  assert.ok(res.maxDev > 0 && res.maxDev < 0.2, "big compareOutlines dev in expected range");
  assert.ok(dt < 500, `compareOutlines(600 segs) took ${dt} ms`);

  // Round 2: pathDeviation unified on BVH — oracle parity (with accept & cap) + long diagonal scaling
  {
    const naivePathDeviation = (refSegs, outSegs, {step = 0.01, cap = 1, accept} = {}) => {
      let max = 0, at = null, beyond = 0, samples = 0;
      for (const s of refSegs) {
        const [a, b] = s.seg, n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
        for (let k = 0; k <= n; k++) {
          const p = [a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n];
          let d = Infinity;
          for (const o of outSegs) {
            if (accept && !accept(s, o)) continue;
            const v = naiveSegDist(p, o.seg[0], o.seg[1]);
            if (v <= cap && v < d) d = v;
          }
          samples++;
          if (d > max) { max = d; at = p; }
          if (d > 0.001) beyond++;
        }
      }
      return {max, at, samples, beyond1um: beyond};
    };
    const rng = makeRng(0xB74D001);
    const refSegs = [], outSegs = [];
    for (let i = 0; i < 40; i++) {
      const x0 = rng() * 50, y0 = rng() * 50, x1 = x0 + (rng() - 0.5) * 6, y1 = y0 + (rng() - 0.5) * 6;
      const w = i % 2 === 0 ? 0.2 : 0.35;
      refSegs.push({seg: [[x0, y0], [x1, y1]], w});
      outSegs.push({seg: [[x0 + (rng() - 0.5) * 0.12, y0 + (rng() - 0.5) * 0.12], [x1 + (rng() - 0.5) * 0.12, y1 + (rng() - 0.5) * 0.12]], w});
    }
    const accept = (a, b) => Math.abs(a.w - b.w) <= 0.001;
    for (const cap of [0.05, 0.5, 2.0]) {
      const got = GP.pathDeviation(refSegs, outSegs, {step: 0.25, cap, accept});
      const exp = naivePathDeviation(refSegs, outSegs, {step: 0.25, cap, accept});
      assert.equal(got.samples, exp.samples, "pathDeviation samples cap=" + cap);
      assert.equal(got.beyond1um, exp.beyond1um, "pathDeviation beyond1um cap=" + cap);
      if (!Number.isFinite(exp.max)) assert.equal(got.max, exp.max, "pathDeviation inf cap=" + cap);
      else assert.ok(Math.abs(got.max - exp.max) <= 1e-12, `pathDeviation max cap=${cap}: ${got.max} vs ${exp.max}`);
    }
    // Long 200mm diagonal segments: old segGrid(cell=0.1) would allocate 4,000,000+ Map entries per segment!
    const diagA = Array.from({length: 20}, (_, i) => ({seg: [[0, i * 0.5], [200, 200 + i * 0.5]], w: 0.2}));
    const diagB = Array.from({length: 20}, (_, i) => ({seg: [[0.01, i * 0.5], [200.01, 200 + i * 0.5]], w: 0.2}));
    const td = Date.now();
    const dRes = GP.pathDeviation(diagA, diagB, {step: 1.0, cap: 1, accept});
    const dMs = Date.now() - td;
    assert.ok(dRes.max < 0.015, "diagonal pathDeviation accurate: " + dRes.max);
    assert.ok(dMs < 500, `diagonal pathDeviation took ${dMs} ms`);
  }
}

// ============================================================================
// 5. WaffleODB.build — profile ring inspection & cutout cluster BFS
// ============================================================================
{
  const S = globalThis.WaffleBoardShape;
  const rectSegs = (x0, y0, x1, y1) => S.polySegments([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], true);
  const makeCutoutProject = cutouts => {
    const outline = [[0, 0], [120, 0], [120, 120], [0, 120]];
    const pcb = {
      id: "pcb-odb", kind: "pcb", name: "CutoutBoard",
      outline,
      boardShape: S.normalize({version: 1, contour: S.polySegments(outline, true), cutouts, sig: S.signature(outline)}),
      items: [
        {id: "t1", kind: "track", layer: "Top", net: "SIG", width: 0.25, points: [[5, 5], [115, 5]]},
      ],
    };
    return {project: {name: "CutoutBoard", library: [], documents: [pcb]}, pcb};
  };

  // (a) Many non-intersecting circular arc cutouts (flatten at 0.0005 mm into thousands of chords!)
  const manyCutouts = [];
  for (let gx = 0; gx < 6; gx++) {
    for (let gy = 0; gy < 6; gy++) {
      manyCutouts.push([S.arc([15 + gx * 18, 15 + gy * 18], 3, 0, 0, false)]);
    }
  }
  const {project: pMany, pcb: bMany} = makeCutoutProject(manyCutouts);
  const t0 = Date.now();
  const outMany = ODB.build(pMany, bMany, {units: "mm", date: new Date("2026-01-01T00:00:00Z")});
  const dtMany = Date.now() - t0;
  assert.ok(outMany.bytes.length > 0, "ODB build with 36 arc cutouts succeeded");
  assert.equal(outMany.warnings.length, 0, "36 clean arc cutouts produce no warnings");
  assert.ok(dtMany < 1500, `ODB build with 36 arc cutouts took ${dtMany} ms`);

  // Inch units parity check
  const outInch = ODB.build(pMany, bMany, {units: "in", date: new Date("2026-01-01T00:00:00Z")});
  assert.ok(outInch.bytes.length > 0 && outInch.warnings.length === 0, "ODB inch-unit build succeeded cleanly");

  // (b) Intersecting interior cutouts -> routed to profile_rout with warning
  const overlapCutouts = [rectSegs(20, 20, 40, 40), rectSegs(35, 25, 55, 45)];
  const {project: pOv, pcb: bOv} = makeCutoutProject(overlapCutouts);
  const outOv = ODB.build(pOv, bOv, {units: "mm", date: new Date("2026-01-01T00:00:00Z")});
  assert.ok(outOv.warnings.some(w => /Intersecting cutout paths/.test(w)), "intersecting interior cutouts warn and route");

  // (c) Cutout chain touching the board outline (tests addCutoutCluster BFS traversal)
  const chainCutouts = [
    rectSegs(0, 40, 20, 60),   // meets left outline edge
    rectSegs(15, 45, 35, 65),  // overlaps cutout 0
    rectSegs(30, 50, 50, 70),  // overlaps cutout 1
    rectSegs(80, 80, 95, 95),  // isolated interior cutout
  ];
  const {project: pChain, pcb: bChain} = makeCutoutProject(chainCutouts);
  const outChain = ODB.build(pChain, bChain, {units: "mm", date: new Date("2026-01-01T00:00:00Z")});
  assert.ok(outChain.bytes.length > 0, "chained edge cutouts normalized via addCutoutCluster BFS");

  // (d) Cutout completely outside board outline -> must throw
  const {project: pOut, pcb: bOut} = makeCutoutProject([rectSegs(150, 150, 160, 160)]);
  assert.throws(() => ODB.build(pOut, bOut, {units: "mm"}), /outside|inside/i);

  // (e) Mixed-scale regression: long straight slots + dense tiny arc cutouts in one corner
  const mixedOutline = [[0, 0], [1000, 0], [1000, 1000], [0, 1000]];
  const mixedCutouts = [];
  for (let i = 0; i < 30; i++) mixedCutouts.push(rectSegs(50, 100 + i * 28, 950, 104 + i * 28));
  for (let i = 0; i < 36; i++) mixedCutouts.push([S.arc([10 + (i % 6) * 4, 10 + Math.floor(i / 6) * 4], 1.2, 0, 0, false)]);
  const mixedPcb = {
    id: "pcb-mixed", kind: "pcb", name: "MixedScale",
    outline: mixedOutline,
    boardShape: S.normalize({version: 1, contour: S.polySegments(mixedOutline, true), cutouts: mixedCutouts, sig: S.signature(mixedOutline)}),
    items: [],
  };
  const tMixed = Date.now();
  const outMixed = ODB.build({name: "MixedScale", library: [], documents: [mixedPcb]}, mixedPcb, {units: "mm", date: new Date("2026-01-01T00:00:00Z")});
  const dtMixed = Date.now() - tMixed;
  assert.ok(outMixed.bytes.length > 0 && outMixed.warnings.length === 0, "mixed-scale ODB build clean");
  assert.ok(dtMixed < 1500, `mixed-scale ODB build took ${dtMixed} ms`);
}

console.log("PASS fab-algo-parity: tidy, fracture, pourOrder, edgeCheck, compareOutlines, and ODB profile inspection");
