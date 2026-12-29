"use strict";
// Oracle-parity and deterministic scaling regression tests for algorithmic complexity reductions in:
//   - dfm.js (spatial edge indexing for drillEdge/maskSliver, cutout slots, WaffleSpatial grid)
//   - dfa.js (2D WaffleSpatial indexing + memoised matrix lookup + ruleRank)
//   - erc.js (sorted row/col binary search + WaffleSpatial for diagonal wire attachment + bus indexing)
//   - checks-cross.js (Map-indexed board & net lookup in projected())
//   - insights.js / insights-sch.js / insights-pcb.js (netClassesOf inverted index, O(N*L) typoCheck,
//     spatial nearCheck, spatial stubCheck, exact tie-breaking 2D KD-tree decapCheck)
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "model", "parts", "spatial", "pcb-pours", "pcb-appearance", "pcb-text-rich", "pcb-text",
  "designator-place", "board-shape", "hierarchy", "component-classes", "query", "stackup",
  "rules", "viastack", "polygon-pour", "fab-presets", "packages/fab-outputs/presets/jlcpcb",
  "mask-openings", "dfm", "dfa", "sch-objects", "erc", "findings", "cross-findings",
  "checks-cross", "net-intent", "net-intent-index", "insights", "insights-pcb", "insights-sch",
  "undo-store"
]) require(appFile(m + ".js"));

const now = () => (globalThis.performance?.now ? performance.now() : Date.now());
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, (msg || "") + ": " + a + " vs " + b);
// Deterministic PRNG (Mulberry32) so oracle tests are reproducible across Node and JSC.
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// ============================================================================
// 1. DFM: oracle parity (drillEdge, maskSliver, slot) + scaling
// ============================================================================
{
  const D = WaffleDFM, L = WaffleFabPresets.limits("jlcpcb-2l"), segSeg = WaffleGeometry.segmentDistance;
  // Empty and 1-element edge cases.
  const emptyDoc = {id: "e0", kind: "pcb", name: "Empty", outline: [], items: [], rules: WaffleRules.create()};
  assert.equal(D.run(emptyDoc, new Map(), L, {checks: ["drillEdge", "maskSliver", "slot"], maskPolicies: [WaffleMaskOpenings.DEFAULTS]}).issues.length, 0);

  // Curved outline (72 edges) + narrow curved cutout (72 edges) + wide curved cutout (72 edges) + 4-gon narrow cutout + degenerate zero-length edge.
  const circle = (cx, cy, rx, ry, n) => Array.from({length: n}, (_, i) => { const a = 2 * Math.PI * i / n; return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)]; });
  const outline = circle(50, 50, 45, 45, 72);
  const narrowOval = circle(50, 50, 8, 0.25, 72);
  const wideOval = circle(25, 50, 10, 10, 40);
  const narrowRect = [[68, 48], [74, 48], [74, 48.4], [68, 48.4]];
  const items = [
    // Near outer edge (drillEdge + maskSliver)
    {id: "v-edge", kind: "via", x: 94.7, y: 50, diameter: 0.5, drill: 0.3, layer: "Multi", net: "A", maskExpansion: 0},
    // Safe interior
    {id: "v-safe", kind: "via", x: 50, y: 70, diameter: 0.6, drill: 0.3, layer: "Multi", net: "A", maskExpansion: 0},
    // Near narrow cutout edge
    {id: "p-cut", kind: "pad", number: "1", x: 50, y: 50.65, w: 0.8, h: 0.8, shape: "rect", drill: 0.3, layer: "Multi", net: "B", maskExpansion: 0.05},
    // Rotated pad near wide cutout (radius 10 centered at (25, 50) -> right edge at x = 35; 0.05 mm sliver gap)
    {id: "p-rot", kind: "pad", number: "2", x: 35.52, y: 50, w: 0.8, h: 0.4, angle: 35, shape: "rect", drill: 0, layer: "Top", net: "C", maskExpansion: 0.05}
  ];
  const doc = {
    id: "dfm-oracle", kind: "pcb", name: "O", outline, items, rules: WaffleRules.create(),
    boardShape: {
      version: 1,
      contour: WaffleBoardShape.fromPolygon(outline).contour,
      cutouts: [narrowOval, wideOval, narrowRect].map(r => WaffleBoardShape.fromPolygon(r).contour),
      sig: WaffleBoardShape.signature(outline)
    }
  };
  const res = D.run(doc, new Map(), L, {checks: ["drillEdge", "maskSliver", "slot"], maskPolicies: [WaffleMaskOpenings.DEFAULTS]});

  // Naive O(n^2) slot width oracle.
  const cutouts = WaffleBoardShape.holes(doc);
  const oracleSlots = [];
  for (const ring of cutouts) {
    let w = Infinity;
    const n = ring.length;
    for (let i = 0; i < n; i++) for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const d = segSeg(ring[i], ring[(i + 1) % n], ring[j], ring[(j + 1) % n]);
      if (d < w) w = d;
    }
    if (n === 4) w = Math.min(w, Math.hypot(ring[0][0] - ring[1][0], ring[0][1] - ring[1][1]), Math.hypot(ring[1][0] - ring[2][0], ring[1][1] - ring[2][1]));
    if (w + 1e-6 < L.npthSlotMin) oracleSlots.push(w);
  }
  const gotSlots = res.issues.filter(i => i.check === "slot");
  assert.equal(gotSlots.length, oracleSlots.length, "slot count matches naive O(n^2) oracle");
  assert.equal(gotSlots.length, 2, "both narrow oval and narrow rect reported; wide oval quiet");
  for (let i = 0; i < oracleSlots.length; i++) {
    const m = /Board cutout ([0-9.]+) mm wide/.exec(gotSlots[i].text);
    assert.ok(m, "slot width text present: " + gotSlots[i].text);
    assert.ok(Math.abs(parseFloat(m[1]) - oracleSlots[i]) < 0.01, "slot width matches oracle");
  }

  // Naive O(H * E) drillEdge oracle.
  const allRings = [outline, ...cutouts];
  const allEdges = allRings.flatMap(r => r.map((p, i) => D.geometry.feat({edge: true}, [p, r[(i + 1) % r.length]], 0)));
  const oracleDrillEdgeIds = [];
  for (const it of items) {
    if (!(it.drill > 0)) continue;
    const hf = D.geometry.feat({}, [[it.x, it.y]], it.drill / 2);
    let best = Infinity;
    for (const e of allEdges) best = Math.min(best, D.geometry.gap(hf, e));
    if (best + 1e-6 < L.holeToEdge) oracleDrillEdgeIds.push(it.id);
  }
  const gotDrillEdgeIds = res.issues.filter(i => i.check === "drillEdge").map(i => i.id).sort();
  assert.deepEqual(gotDrillEdgeIds, oracleDrillEdgeIds.sort(), "drillEdge matches naive O(H*E) oracle");
  assert.ok(res.issues.some(i => i.check === "maskSliver" && i.id === "p-rot"), "rotated pad maskSliver detected");

  // Deterministic scaling check (N=300 vs N=1200 curved outline + cutout + vias).
  const benchDfm = N => {
    const ol = circle(100, 100, 80, 80, N), cut = circle(100, 100, 10, 0.35, N);
    const its = Array.from({length: N}, (_, i) => ({id: "v" + i, kind: "via", x: 50 + (i % 40) * 2.5, y: 50 + Math.floor(i / 40) * 2.5, diameter: 0.6, drill: 0.3, layer: "Multi", net: "N" + (i % 40), maskExpansion: 0}));
    const d = {id: "bd" + N, kind: "pcb", name: "B", outline: ol, items: its, rules: WaffleRules.create(),
      boardShape: {version: 1, contour: WaffleBoardShape.fromPolygon(ol).contour, cutouts: [WaffleBoardShape.fromPolygon(cut).contour], sig: WaffleBoardShape.signature(ol)}};
    const t0 = now();
    const out = D.run(d, new Map(), L, {checks: ["drillEdge", "maskSliver", "slot"], maskPolicies: [WaffleMaskOpenings.DEFAULTS]});
    return {ms: now() - t0, count: out.issues.length};
  };
  const dSmall = benchDfm(300), dBig = benchDfm(1200);
  assert.ok(dBig.count >= 1 && dBig.ms < 400, "DFM N=1200 stayed fast (" + dBig.ms.toFixed(1) + " ms vs N=300 " + dSmall.ms.toFixed(1) + " ms)");
  console.log("ok - DFM oracle parity + scaling (N=300: " + dSmall.ms.toFixed(1) + " ms, N=1200: " + dBig.ms.toFixed(1) + " ms)");
}

// ============================================================================
// 2. DFA: oracle parity (check, check{ids}, drc, liveCheck) + scaling
// ============================================================================
{
  const D = WaffleDFA, rule = D.defaultRule();
  const makeDef = (id, name, w, h, drill = 0) => ({
    id, name, footprint: {
      name,
      shapes: [{kind: "path", style: "package", closed: true, points: [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]]}],
      pads: [{number: "1", x: 0, y: 0, w: Math.min(w, 0.5), h: Math.min(h, 0.5), drill}]
    }
  });
  const defs = new Map([
    ["c0402", makeDef("c0402", "C_0402", 1.0, 0.5)],
    ["r0603", makeDef("r0603", "R_0603", 1.6, 0.8)],
    ["bga", makeDef("bga", "BGA-64", 6.0, 6.0)],
    ["hdr", makeDef("hdr", "PinHeader_1x2", 4.0, 2.0, 1.0)],
    ["bar", makeDef("bar", "CONN_BAR", 30.0, 1.5)]
  ]);
  const defKeys = [...defs.keys()];
  const rand = rng(42);
  const items = [];
  for (let i = 0; i < 65; i++) {
    const def = defKeys[i % defKeys.length];
    items.push({
      id: "P" + i, kind: "part", def, ref: "P" + i,
      x: Math.round(rand() * 35 * 10) / 10,
      y: Math.round(rand() * 35 * 10) / 10,
      angle: [0, 37, 90, 135, 180, 270][i % 6],
      mirror: i % 5 === 0,
      layer: i % 3 === 0 ? "Bottom" : "Top",
      pinNets: {}
    });
  }
  const doc = {id: "dfa-oracle", kind: "pcb", name: "DFA", items, outline: []};

  // Naive O(N^2) oracle using exported D.record, D.gapFor, D.polyGap.
  const recs = items.map(it => D.record(it, defs, rule)).filter(Boolean);
  const oraclePairs = new Map();
  for (let i = 0; i < recs.length; i++) for (let j = i + 1; j < recs.length; j++) {
    const a = recs[i], b = recs[j];
    if (a.side !== b.side && rule.sides !== "both" && !a.tht && !b.tht) continue;
    const req = D.gapFor(rule, a.type, b.type);
    const g = D.polyGap(a.poly, b.poly);
    if (g.d + 1e-6 < req) {
      const k = [a.id, b.id].sort().join("|");
      oraclePairs.set(k, {actual: Math.max(0, g.d), required: req});
    }
  }
  const got = D.check(doc, defs, rule);
  const gotMap = new Map(got.violations.map(v => [[v.id, v.otherId].sort().join("|"), {actual: v.actual, required: v.required}]));
  assert.equal(gotMap.size, oraclePairs.size, "DFA full check matches naive O(N^2) oracle count (" + gotMap.size + " vs " + oraclePairs.size + ")");
  for (const [k, o] of oraclePairs) {
    assert.ok(gotMap.has(k), "missing DFA pair " + k);
    close(gotMap.get(k).actual, o.actual, "actual " + k);
    close(gotMap.get(k).required, o.required, "required " + k);
  }
  // Subset options.ids parity.
  const subset = ["P0", "P5", "P12", "P40"], subSet = new Set(subset);
  const gotSub = D.check(doc, defs, rule, {ids: subset});
  const gotSubKeys = gotSub.violations.map(v => [v.id, v.otherId].sort().join("|")).sort();
  const oracleSubKeys = [...oraclePairs.keys()].filter(k => { const [a, b] = k.split("|"); return subSet.has(a) || subSet.has(b); }).sort();
  assert.deepEqual(gotSubKeys, oracleSubKeys, "DFA check({ids}) matches naive oracle");

  // DRC hook parity.
  const rset = WaffleRules.normalize({...WaffleRules.create(), list: [D.defaultRule()]});
  const drcOut = WaffleRules.drc(doc, defs, rset, {types: ["dfaSpacing"]});
  assert.equal(drcOut.total, oraclePairs.size, "DFA drc hook matches naive oracle");

  // Empty & 1-part edge cases.
  assert.equal(D.check({id: "e", kind: "pcb", items: [], outline: []}, defs, rule).violations.length, 0);
  assert.equal(D.check({id: "e", kind: "pcb", items: [items[0]], outline: []}, defs, rule).violations.length, 0);
  console.log("ok - DFA oracle parity (" + oraclePairs.size + " pairs across rotations/mirroring/sides/wide parts/ids)");
}

// ============================================================================
// 3. ERC: graph() oracle parity (horizontal/vertical/diagonal wires) + scaling
// ============================================================================
{
  const A = Waffle, E = WaffleERC;
  // Naive O(W * C) wire-to-coord oracle.
  function oracleGraphNets(doc, defs) {
    const parent = new Map(), coords = new Map(), wires = [];
    const node = p => { const k = A.pointKey(p); if (!parent.has(k)) { parent.set(k, k); coords.set(k, p); } return k; };
    const root = k => { while (parent.get(k) !== k) k = parent.get(k); return k; };
    const join = (a, b) => { const x = root(a), y = root(b); if (x !== y) parent.set(y, x); };
    const touches = new Map();
    for (const i of doc.items) {
      if (i.kind === "wire" && i.points.length > 1) {
        const ks = A.wireVertices(i.points).map(node);
        for (const k of ks.slice(1)) join(ks[0], k);
        wires.push([i, ks[0]]);
      } else if (i.kind === "netlabel") node([i.x, i.y]);
    }
    for (const [w, k] of wires) for (let n = 1; n < w.points.length; n++) {
      const a = w.points[n - 1], b = w.points[n];
      for (const [j, p] of coords) if (A.nearSegment(p, a, b) < 0.00011) {
        join(k, j);
        if (!touches.has(j)) touches.set(j, new Set());
        touches.get(j).add(w.id);
      }
    }
    return {root, touches, coords};
  }

  // Construct dense aligned horizontal row (>16 pts), vertical col (>16 pts), diagonal wires, T-junctions, near-misses (>0.00011).
  const items = [];
  for (let i = 0; i < 30; i++) {
    items.push({id: "wh" + i, kind: "wire", points: [[i * 4, 0], [i * 4 + 3, 0]]});
    items.push({id: "lh" + i, kind: "netlabel", text: "H" + i, x: i * 4 + 1.5, y: 0}); // interior touch on horizontal
    items.push({id: "wv" + i, kind: "wire", points: [[0, 10 + i * 4], [0, 10 + i * 4 + 3]]});
    items.push({id: "lv" + i, kind: "netlabel", text: "V" + i, x: 0, y: 10 + i * 4 + 1.5}); // interior touch on vertical
    items.push({id: "wd" + i, kind: "wire", points: [[10 + i * 4, 10], [10 + i * 4 + 2, 12]]});
    items.push({id: "ld" + i, kind: "netlabel", text: "D" + i, x: 10 + i * 4 + 1, y: 11}); // interior touch on diagonal
  }
  // Exact near-miss just outside 0.00011 tolerance (must NOT join) and inside (<0.00011, MUST join).
  items.push({id: "w-miss", kind: "wire", points: [[200, 200], [210, 210]]});
  items.push({id: "l-miss", kind: "netlabel", text: "MISS", x: 205, y: 205.0005});
  items.push({id: "l-hit", kind: "netlabel", text: "HIT", x: 205, y: 205.00005});
  const doc = {id: "erc-o", kind: "schematic", name: "S", grid: 1.27, items};
  const g = E.graph(doc, new Map()), o = oracleGraphNets(doc, new Map());
  for (const [k] of o.coords) {
    assert.deepEqual([...(g.touches.get(k) || [])].sort(), [...(o.touches.get(k) || [])].sort(), "touches match oracle at " + k);
  }
  assert.equal(g.byWire.get("w-miss"), "HIT", "inside-tolerance diagonal label joins");
  assert.notEqual(g.byWire.get("w-miss"), "MISS", "outside-tolerance diagonal label stays separate");
  // Empty & single-wire edge cases.
  assert.equal(E.graph({id: "e0", kind: "schematic", items: []}, new Map()).wires.length, 0);
  assert.equal(E.graph({id: "e1", kind: "schematic", items: [{id: "w0", kind: "wire", points: [[0, 0], [5, 0]]}]}, new Map()).wires.length, 1);

  // Deterministic scaling check: N=400 vs N=1600 horizontal + diagonal wires.
  const benchErc = N => {
    const its = [];
    for (let i = 0; i < N; i++) {
      its.push({id: "wh" + i, kind: "wire", points: [[i * 5, 0], [i * 5 + 4, 0]]});
      its.push({id: "wd" + i, kind: "wire", points: [[i * 5, 10], [i * 5 + 3, 13]]});
    }
    const d = {id: "es" + N, kind: "schematic", name: "S", grid: 1.27, items: its};
    const t0 = now();
    const gr = E.graph(d, new Map());
    return {ms: now() - t0, wires: gr.wires.length};
  };
  const eSmall = benchErc(400), eBig = benchErc(1600);
  assert.ok(eBig.ms < 250, "ERC graph N=1600 stayed fast (" + eBig.ms.toFixed(1) + " ms vs N=400 " + eSmall.ms.toFixed(1) + " ms)");
  console.log("ok - ERC graph oracle parity + scaling (N=400: " + eSmall.ms.toFixed(1) + " ms, N=1600: " + eBig.ms.toFixed(1) + " ms)");
}

// ============================================================================
// 4. Cross-checks projected(): oracle parity (first-match-wins) + scaling
// ============================================================================
{
  const prevChecks = globalThis.WaffleChecks;
  try {
    const sch = {id: "s1", kind: "schematic", name: "S1", items: []};
    const pcb = {id: "b1", kind: "pcb", name: "B1", items: []};
    const proj = {id: "p1", name: "P", documents: [sch, pcb], library: []};
    // Duplicate net name in graph.nets (first entry must win, matching Array.prototype.find).
    const nets = [
      {name: "DUP", names: new Set(["DUP", "ALIAS_A"]), at: [1, 2], sources: [{item: {id: "l1", x: 1, y: 2}}], pins: []},
      {name: "DUP", names: new Set(["DUP", "ALIAS_B"]), at: [99, 99], sources: [{item: {id: "l2", x: 99, y: 99}}], pins: []},
      {name: "OTHER", names: new Set(["OTHER", "ALIAS_A"]), at: [50, 50], sources: [{item: {id: "l3", x: 50, y: 50}}], pins: []}
    ];
    const viols = [
      {severity: "error", doc: "b1", check: "layout.clearance", objects: [], subject: {net: "DUP"}},
      {severity: "warning", doc: "b1", check: "layout.clearance", objects: [], subject: {net: "ALIAS_A"}},
      {severity: "warning", doc: "b1", check: "layout.clearance", objects: [], subject: {net: "ALIAS_B"}},
      {severity: "error", doc: "missing-board", check: "layout.clearance", objects: [], subject: {net: "DUP"}}
    ];
    let rev = 1;
    globalThis.WaffleChecks = {revision: () => rev, state: () => ({graphs: [{doc: sch, nets}]}), violations: () => viols};
    const badges = WaffleChecksCross.projected({project: () => proj, defs: () => new Map()}, sch);
    const byLabel = new Map(badges.map(b => [b.label, b]));
    assert.deepEqual(byLabel.get("DUP").at, [1, 2], "first graph.nets entry wins for DUP");
    assert.deepEqual(byLabel.get("ALIAS_A").at, [1, 2], "first graph.nets entry wins for ALIAS_A");
    assert.deepEqual(byLabel.get("ALIAS_B").at, [99, 99], "second entry matched for ALIAS_B");
    assert.equal(badges.length, 3);

    // Scaling: N=400 vs N=1600.
    const benchCross = N => {
      rev++;
      const ns = Array.from({length: N}, (_, i) => ({name: "N_" + i, names: new Set(["N_" + i]), at: [i, 0], sources: [{item: {id: "l" + i, x: i, y: 0}}], pins: []}));
      const vs = Array.from({length: N}, (_, i) => ({severity: "error", doc: "b1", check: "layout.clearance", objects: [], subject: {net: "N_" + i}}));
      globalThis.WaffleChecks = {revision: () => rev, state: () => ({graphs: [{doc: sch, nets: ns}]}), violations: () => vs};
      const t0 = now();
      const out = WaffleChecksCross.projected({project: () => proj, defs: () => new Map()}, sch);
      return {ms: now() - t0, n: out.length};
    };
    const cSmall = benchCross(400), cBig = benchCross(1600);
    assert.equal(cBig.n, 1600);
    assert.ok(cBig.ms < 100, "CrossChecks projected N=1600 stayed fast (" + cBig.ms.toFixed(1) + " ms vs N=400 " + cSmall.ms.toFixed(1) + " ms)");
    console.log("ok - CrossChecks projected oracle parity + scaling (N=400: " + cSmall.ms.toFixed(1) + " ms, N=1600: " + cBig.ms.toFixed(1) + " ms)");
  } finally { globalThis.WaffleChecks = prevChecks; }
}

// ============================================================================
// 5. Insights: typoCheck, nearCheck, stubCheck, decapCheck, netClassesOf parity + scaling + Undo/Redo
// ============================================================================
{
  const I = WaffleInsights, S = WaffleInsightsSch;

  // 5a. typoCheck oracle parity across all 4 typo classes + edge cases + multi-sheet locality.
  {
    const names = [
      "GND", "GDN", "GGND", "GNX", "GND", // swap, double, letter-from-KNOWN, duplicate
      "VCC3V3", "VCC_3V3", "vcc-3v3",     // separators
      "3V3", "V33",                        // digit+letter swap
      "USB_DP", "USB_DM", "D0", "D1",     // non-typos (P/N, digits)
      "FOOO_BAR", "FOO_BAR",              // triple letter double
      "CLK_MAIN", "CLK_MIAN",             // general adjacent swap
      "AB", "BA"                           // short 2-char swap
    ];
    const s1Items = names.slice(0, 14).map((text, i) => ({id: "l1_" + i, kind: "netlabel", text, x: i * 5, y: 0}));
    const s2Items = names.slice(14).map((text, i) => ({id: "l2_" + i, kind: "netlabel", text, x: i * 5, y: 0}));
    // Extra occurrences on s2 to test usage count tie-breaking & cross-sheet locality.
    s2Items.push({id: "l2_gnd", kind: "netlabel", text: "GND", x: 0, y: 10});
    s2Items.push({id: "l2_clk", kind: "netlabel", text: "CLK_MAIN", x: 5, y: 10});
    const s1 = {id: "s1", kind: "schematic", name: "S1", grid: 1.27, items: s1Items};
    const s2 = {id: "s2", kind: "schematic", name: "S2", grid: 1.27, items: s2Items};
    const proj = {name: "Typo", documents: [s1, s2], library: []};

    // Naive O(N^2) oracle using exported S.typoKind.
    const KNOWN = new Set(["GND", "AGND", "DGND", "PGND", "SGND", "CGND", "GNDA", "GNDD", "VSS", "VSSA", "VDD", "VDDA", "VDDIO", "VCC", "VCCA", "VCCIO", "VEE", "VBUS", "VBAT", "VIN", "VOUT", "VREF",
      "3V3", "5V", "12V", "1V8", "2V5", "1V2", "+3V3", "+5V", "+12V", "+1V8", "+3.3V", "+5V0", "VCC3V3", "VCC_3V3", "VCC5V", "VDD_3V3"]);
    function oracleTypo(doc) {
      const nameMap = new Map();
      for (const sh of [s1, s2]) for (const it of sh.items) {
        if (!nameMap.has(it.text)) nameMap.set(it.text, []);
        nameMap.get(it.text).push({item: it, sheet: sh});
      }
      const list = [...nameMap.keys()], out = [];
      const uses = n => nameMap.get(n).length;
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
        if (!S.typoKind(list[i], list[j])) continue;
        let [rare, common] = uses(list[i]) <= uses(list[j]) ? [list[i], list[j]] : [list[j], list[i]];
        if (uses(rare) === uses(common) && KNOWN.has(rare.toUpperCase()) && !KNOWN.has(common.toUpperCase())) [rare, common] = [common, rare];
        const here = nameMap.get(rare).filter(l => l.sheet === doc);
        if (!here.length) continue;
        out.push("typo|" + rare + "|" + common);
      }
      return out.sort();
    }
    for (const sh of [s1, s2]) {
      const got = I.analyze(proj, sh, new Map(), {checks: ["netTypo"]}).insights.map(x => x.sig).sort();
      assert.deepEqual(got, oracleTypo(sh), "typoCheck matches naive O(N^2) oracle on " + sh.id);
    }

    // Isolated scaling N=500 vs N=2000 same-length net names.
    const benchTypo = N => {
      const its = Array.from({length: N}, (_, i) => ({id: "n" + i, kind: "netlabel", text: "SIG_NAME_" + String(i).padStart(4, "0"), x: i * 5, y: 0}));
      its.push({id: "ntyp", kind: "netlabel", text: "SIG_NMAE_0001", x: 0, y: 10});
      const d = {id: "ts" + N, kind: "schematic", name: "S", grid: 1.27, items: its};
      const ctx = I.context({name: "P", documents: [d], library: []}, d, new Map());
      I.check("floatingInput").run(ctx);
      const t0 = now();
      const hits = I.check("netTypo").run(ctx);
      return {ms: now() - t0, hits: hits.length};
    };
    const tSmall = benchTypo(500), tBig = benchTypo(2000);
    assert.equal(tBig.hits, 1);
    assert.ok(tBig.ms < 100, "typoCheck N=2000 stayed fast (" + tBig.ms.toFixed(1) + " ms vs N=500 " + tSmall.ms.toFixed(1) + " ms)");
    console.log("ok - Insights typoCheck oracle parity + scaling (N=500: " + tSmall.ms.toFixed(1) + " ms, N=2000: " + tBig.ms.toFixed(1) + " ms)");
  }

  // 5b. nearCheck oracle parity (including exact distance ties & T-junction wire exclusion).
  {
    const sym = {id: "u", name: "U", symbol: {pins: [{number: "1", x: 0, y: 0, electrical: 4}, {number: "2", x: 2.54, y: 0, electrical: 4}]}};
    const defs = new Map([["u", sym]]);
    const items = [];
    for (let i = 0; i < 25; i++) {
      const x = (i % 5) * 15, y = Math.floor(i / 5) * 15;
      items.push({id: "U" + i, kind: "part", def: "u", ref: "U" + i, x, y, angle: 0});
      // Wire ending 0.25 mm short of pin 1
      items.push({id: "wn" + i, kind: "wire", points: [[x - 5, y], [x - 0.25, y]]});
    }
    // Exact distance tie: wire end equidistant (0.3 mm) from two pins on U_TIE1 and U_TIE2 -> first pin in doc order must win.
    items.push({id: "UT1", kind: "part", def: "u", ref: "UT1", x: 100, y: 100, angle: 0});
    items.push({id: "UT2", kind: "part", def: "u", ref: "UT2", x: 100.6, y: 100, angle: 0});
    items.push({id: "w-tie", kind: "wire", points: [[100.3, 95], [100.3, 100]]});
    // Wire ending on interior of another wire (T-junction) near a pin -> counts as connected, NOT reported.
    items.push({id: "w-trunk", kind: "wire", points: [[110, 100], [120, 100]]});
    items.push({id: "w-tee", kind: "wire", points: [[115, 95], [115, 100]]});
    items.push({id: "UT3", kind: "part", def: "u", ref: "UT3", x: 115.2, y: 100, angle: 0});
    const doc = {id: "sn1", kind: "schematic", name: "S", grid: 1.27, items};
    const proj = {name: "Near", documents: [doc], library: [sym]};
    const got = I.analyze(proj, doc, defs, {checks: ["wireNearPin"]}).insights;
    assert.equal(got.length, 26, "25 near wires + 1 tie wire; T-junction wire excluded");
    const tie = got.find(x => x.objects.includes("w-tie"));
    assert.ok(tie && tie.objects.includes("UT1"), "exact distance tie picks first pin in document order (UT1)");
    assert.ok(!got.some(x => x.objects.includes("w-tee")), "T-junction wire excluded");
    console.log("ok - Insights nearCheck oracle parity (ties + T-junctions)");
  }

  // 5c. stubCheck oracle parity (first host in document order + stops + layers) + scaling.
  {
    const items = [];
    // 25 tracks on Top + 2 overlapping hosts at [10, 0] to verify exact document-order tie-break.
    items.push({id: "hostA", kind: "track", layer: "Top", width: 0.2, net: "CLK_SYS", points: [[0, 0], [20, 0]]});
    items.push({id: "hostB", kind: "track", layer: "Top", width: 0.2, net: "CLK_SYS", points: [[5, -5], [15, 5]]});
    items.push({id: "stub1", kind: "track", layer: "Top", width: 0.2, net: "CLK_SYS", points: [[10, 0], [10, 4]]});
    // Stub on Bottom layer (must NOT match Top host).
    items.push({id: "stubBot", kind: "track", layer: "Bottom", width: 0.2, net: "CLK_SYS", points: [[10, 0], [10, 4]]});
    // Stub whose tee point has a via stop (must NOT report; far end [16, 4] is off hostB).
    items.push({id: "stubStop", kind: "track", layer: "Top", width: 0.2, net: "CLK_SYS", points: [[16, 0], [16, 4]]});
    items.push({id: "vStop", kind: "via", x: 16, y: 0, diameter: 0.6, drill: 0.3, layer: "Multi", net: "CLK_SYS"});
    for (let i = 0; i < 20; i++) {
      items.push({id: "v" + i, kind: "via", x: 100 + i * 2, y: 0, diameter: 0.6, drill: 0.3, layer: "Multi", net: "CLK_SYS"});
      items.push({id: "t" + i, kind: "track", layer: "Top", width: 0.2, net: "CLK_SYS", points: [[30 + i * 3, 0], [30 + i * 3 + 2, 0]]});
    }
    const doc = {id: "bs1", kind: "pcb", name: "B", items, outline: [[0, -10], [160, -10], [160, 20], [0, 20]]};
    const got = I.analyze({name: "P", documents: [doc], library: []}, doc, new Map(), {checks: ["stub"]}).insights;
    assert.equal(got.length, 1, "only stub1 reported");
    assert.deepEqual(got[0].objects, ["stub1", "hostA"], "first matching host in document order wins");

    // Scaling N=800 vs N=3200 tracks on one HS net.
    const benchStub = N => {
      const its = Array.from({length: N}, (_, i) => ({id: "t" + i, kind: "track", layer: "Top", width: 0.2, net: "CLK_MAIN", points: [[i * 2, 0], [i * 2 + 1.8, 0]]}));
      its.push({id: "ts", kind: "track", layer: "Top", width: 0.2, net: "CLK_MAIN", points: [[1, 0], [1, 5]]});
      const d = {id: "bs" + N, kind: "pcb", name: "B", items: its, outline: [[0, -10], [N * 2 + 10, -10], [N * 2 + 10, 20], [0, 20]]};
      const r = I.analyze({name: "P", documents: [d], library: []}, d, new Map(), {checks: ["stub"]});
      return {ms: r.ran[0].ms, n: r.insights.length};
    };
    const sSmall = benchStub(800), sBig = benchStub(3200);
    assert.equal(sBig.n, 1);
    assert.ok(sBig.ms < 100, "stubCheck N=3200 stayed fast (" + sBig.ms.toFixed(1) + " ms vs N=800 " + sSmall.ms.toFixed(1) + " ms)");
    console.log("ok - Insights stubCheck oracle parity + scaling (N=800: " + sSmall.ms.toFixed(1) + " ms, N=3200: " + sBig.ms.toFixed(1) + " ms)");
  }

  // 5d. decapCheck KD-tree exact oracle parity (collinear, duplicates, equidistant ties) + scaling.
  {
    const icDef = {id: "ic", name: "IC", footprint: {pads: Array.from({length: 12}, (_, k) => ({number: String(k + 1), x: (k % 4) * 3, y: Math.floor(k / 4) * 3, w: 0.5, h: 0.5}))}};
    const capDef = {id: "cap", name: "CAP", footprint: {pads: [{number: "1", x: 0, y: 0, w: 0.5, h: 0.5}, {number: "2", x: 1, y: 0, w: 0.5, h: 0.5}]}};
    const defs = new Map([["ic", icDef], ["cap", capDef]]);
    const rand = rng(99);
    const items = [
      {id: "U1", kind: "part", def: "ic", ref: "U1", x: 0, y: 0, angle: 0, pinNets: Object.fromEntries(Array.from({length: 12}, (_, k) => [String(k + 1), "3V3"]))},
      {id: "U2", kind: "part", def: "ic", ref: "U2", x: 50, y: 50, angle: 0, pinNets: Object.fromEntries(Array.from({length: 12}, (_, k) => [String(k + 1), "3V3"]))},
      // Equidistant caps at (10, 0) and (-10, 0) from (0, 0), plus duplicate coordinates.
      {id: "C1", kind: "part", def: "cap", ref: "C1", x: 10, y: 0, angle: 0, pinNets: {1: "3V3", 2: "GND"}},
      {id: "C2", kind: "part", def: "cap", ref: "C2", x: -10, y: 0, angle: 0, pinNets: {1: "3V3", 2: "GND"}},
      {id: "C3", kind: "part", def: "cap", ref: "C3", x: 10, y: 0, angle: 0, pinNets: {1: "3V3", 2: "GND"}}
    ];
    for (let i = 4; i <= 40; i++) {
      items.push({id: "C" + i, kind: "part", def: "cap", ref: "C" + i, x: Math.round(rand() * 80), y: Math.round(rand() * 80), angle: 0, pinNets: {1: "3V3", 2: "GND"}});
    }
    const doc = {id: "bd1", kind: "pcb", name: "B", items, outline: []};
    const proj = {name: "P", documents: [doc], library: [icDef, capDef]};
    const got = I.analyze(proj, doc, defs, {checks: ["decap"]}).insights;

    // Naive O(P * C) oracle.
    const ctx = I.context(proj, doc, defs);
    const caps = items.filter(i => /^C\d/.test(i.ref)).map(part => ({part, pad: ctx.partPads(part)[0]}));
    const oracle = [];
    for (const part of items.filter(i => /^U\d/.test(i.ref))) {
      let worst = null;
      for (const pin of ctx.partPads(part)) {
        let best = null;
        for (const c of caps) { const d = ctx.dist(pin.at, c.pad.at); if (!best || d < best.d) best = {d, c}; }
        if (best && (!worst || best.d > worst.d)) worst = {...best, pin};
      }
      if (worst && worst.d > 5) oracle.push([part.id, worst.c.part.id, Math.round(worst.d * 1000) / 1000]);
    }
    assert.deepEqual(got.map(x => [x.objects[0], x.objects[1], Math.round(x.value * 1000) / 1000]).sort(), oracle.sort(), "decapCheck KD-tree matches naive O(P*C) oracle identically");
    console.log("ok - Insights decapCheck KD-tree exact oracle parity (" + got.length + " findings)");
  }

  // 5e. ctx.netClassesOf inverted index parity (duplicates, multi-class, unknown) + scaling.
  {
    const rules = WaffleRules.create();
    rules.netClasses = {ClassA: ["N1", "N2"], ClassB: ["N2", "N3"], HighSpeed: ["N3"]};
    const items = ["N1", "N2", "N3"].map((net, i) => ({id: "t" + i, kind: "track", layer: "Top", width: 0.2, net, points: [[i * 2, 0], [i * 2 + 1, 0]]}));
    const doc = {id: "nc1", kind: "pcb", name: "B", items};
    const proj = {name: "P", documents: [doc], library: []};
    WaffleRules.store(doc, proj, rules);
    const ctx = I.context(proj, doc, new Map());
    assert.deepEqual(ctx.netClassesOf("N1"), ["ClassA"]);
    assert.deepEqual(ctx.netClassesOf("N2"), ["ClassA", "ClassB"]);
    assert.deepEqual(ctx.netClassesOf("N3"), ["ClassB", "HighSpeed"]);
    assert.deepEqual(ctx.netClassesOf("UNKNOWN"), []);
    assert.equal(ctx.highSpeed("N3"), true);
    assert.equal(ctx.highSpeed("N1"), false);
    const benchNc = N => {
      const ns = Array.from({length: N}, (_, i) => "NET_" + i);
      const r = WaffleRules.create();
      r.netClasses = {All: ns, GroupA: ns.slice(0, N >> 1), GroupB: ns.slice(N >> 1)};
      const d = {id: "nc" + N, kind: "pcb", name: "B", items: ns.map((net, i) => ({id: "t" + i, kind: "track", layer: "Top", width: 0.2, net, points: [[i, 0], [i + 0.5, 0]]}))};
      const pr = {name: "P", documents: [d], library: []};
      WaffleRules.store(d, pr, r);
      const c = I.context(pr, d, new Map());
      c.netClassMap;
      const t0 = now();
      for (const n of ns) c.netClassesOf(n);
      return now() - t0;
    };
    const ncSmall = benchNc(400), ncBig = benchNc(1600);
    assert.ok(ncBig < 50, "netClassesOf N=1600 stayed fast (" + ncBig.toFixed(1) + " ms vs N=400 " + ncSmall.toFixed(1) + " ms)");
    console.log("ok - Insights ctx.netClassesOf inverted index parity + scaling (N=400: " + ncSmall.toFixed(1) + " ms, N=1600: " + ncBig.toFixed(1) + " ms)");
  }

  // 5f. Undo/Redo + incremental parity on upgraded PCB checks (stub).
  {
    const U = WaffleUndoStore, J = WaffleJournal;
    const items = Array.from({length: 15}, (_, i) => ({id: "t" + i, kind: "track", layer: "Top", width: 0.2, net: "CLK_A", points: [[i * 4, 0], [i * 4 + 3.5, 0]]}));
    const doc = {id: "u1", kind: "pcb", name: "B", items, outline: [[0, -10], [80, -10], [80, 20], [0, 20]]};
    const proj = {name: "U", documents: [doc], library: []};
    U.reset(); U.prime();
    const history = [U.mark(proj)], future = [];
    const eng = I.engine(), run = () => { const it = eng.update(proj, doc, new Map(), {store: J}, {prefs: false, checks: ["stub"]}); let r; do r = it.next(); while (!r.done); return r.value; };
    try {
      assert.equal(run().insights.length, 0);
      // Add stub track.
      const stub = {id: "ts", kind: "track", layer: "Top", width: 0.2, net: "CLK_A", points: [[1.5, 0], [1.5, 4]]};
      doc.items.push(stub);
      J.record(proj, {doc, items: [stub]});
      history.push(U.mark(proj));
      const afterAdd = run();
      assert.equal(afterAdd.mode, "incremental");
      assert.deepEqual(afterAdd.insights.map(x => x.objects), I.analyze(proj, doc, new Map(), {checks: ["stub"]}).insights.map(x => x.objects));
      assert.equal(afterAdd.insights.length, 1);
      // Undo.
      assert.ok(U.jump(history, future, history.pop(), -1));
      J.record(proj);
      const afterUndo = run();
      assert.equal(afterUndo.mode, "incremental");
      assert.equal(afterUndo.insights.length, 0);
      assert.deepEqual(afterUndo.insights, I.analyze(proj, doc, new Map(), {checks: ["stub"]}).insights);
      // Redo.
      assert.ok(U.jump(history, future, U.mark(proj), 1));
      J.record(proj);
      const afterRedo = run();
      assert.equal(afterRedo.mode, "incremental");
      assert.equal(afterRedo.insights.length, 1);
      assert.deepEqual(afterRedo.insights.map(x => x.objects), I.analyze(proj, doc, new Map(), {checks: ["stub"]}).insights.map(x => x.objects));
      console.log("ok - Incremental + Undo/Redo parity for upgraded checks");
    } finally { U.reset(); }
  }
}

console.log("PASS algo-dfm-erc-insights: all oracle-parity and scaling tests passed");
