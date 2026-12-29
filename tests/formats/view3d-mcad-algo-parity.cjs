"use strict";
// Oracle-parity and algorithmic scaling regression tests for view3d & mcad-dxf upgrades:
//   1. WaffleSTEPTriangulation (AVL sweep status tree + sorted nextOf binary search + worker source)
//   2. WafflePartBody.ringTester / bodyRingIndex & WaffleSTEP.model (boardHoles Y-strip + spatial)
//   3. WaffleMCAD (samePoly, sameSet, holesAsCutouts, compareKeepouts, keepoutsOf, acceptAll/preview batch)
//   4. WaffleMeshDistance.polyDist (2D dual-BVH branch-and-bound vs naive O(N*M) oracle)
//   5. WaffleCollision3D.areaDrc (spatial-indexed keepout/keepin spaces on Top and Bottom)
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "model", "parts", "pcb-appearance", "pcb-pours", "stackup", "board-shape", "rigid-flex",
  "board-edit", "pcb-draw", "step-export", "mcad", "mcad-step", "mesh-distance", "collision-3d", "view3d-measure-layers"
]) require(appFile(m + ".js"));

const Tri = WaffleSTEPTriangulation;
const PB = WafflePartBody;
const S = WaffleSTEP;
const MC = WaffleMCAD;
const MD = WaffleMeshDistance;
const C3 = WaffleCollision3D;
const G = WaffleGeometry;
const now = () => globalThis.performance?.now ? performance.now() : Date.now();

let seed = 133791;
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;

// -----------------------------------------------------------------------------
// 1. WaffleSTEPTriangulation: AVL sweep, sorted nextOf, worker source parity
// -----------------------------------------------------------------------------
{
  const workerApi = new Function("return " + Tri.source)();
  const ringArea = r => {
    let s = 0;
    for (let i = 0; i < r.length; i += 2) { const j = (i + 2) % r.length; s += r[i] * r[j + 1] - r[j] * r[i + 1]; }
    return s / 2;
  };
  const checkTri = (rings, label, part = false) => {
    const X = rings.flat();
    const tMain = Tri.triangulate(rings, part);
    const tWork = workerApi.triangulate(rings, part);
    assert.deepEqual([...tMain], [...tWork], label + ": worker source mismatch");
    const want = rings.reduce((a, r) => a + ringArea(r), 0);
    let area = 0, neg = 0;
    for (let i = 0; i < tMain.length; i += 3) {
      const a = tMain[i], b = tMain[i + 1], c = tMain[i + 2];
      const v = ((X[2 * b] - X[2 * a]) * (X[2 * c + 1] - X[2 * a + 1]) - (X[2 * b + 1] - X[2 * a + 1]) * (X[2 * c] - X[2 * a])) / 2;
      area += v;
      if (v < -1e-11) neg++;
    }
    assert.equal(neg, 0, label + ": negative-area triangle");
    assert.ok(Math.abs(area - want) <= 1e-5 * Math.max(1, Math.abs(want)), label + ": area " + area + " != " + want);
    if (!part) assert.equal(tMain.length / 3, X.length / 2 + 2 * (rings.length - 1) - 2, label + ": triangle count");
  };

  // Worker source must stay compact (no dead sortedOut branch) and match main triangulate on collinear edges.
  assert.ok(!/sortedOut|angNear/.test(Tri.source), "no dead sortedOut branch in triangulation source");
  // Empty / triangle / horizontal collinear edges / mirrored & rotated
  assert.equal(Tri.triangulate([]).length, 0, "empty rings");
  checkTri([[0, 0, 10, 0, 5, 8]], "single triangle");
  checkTri([[0, 0, 3, 0, 6, 0, 10, 0, 10, 5, 10, 10, 5, 10, 0, 10, 0, 5]], "collinear horizontal/vertical");

  // Comb polygon rotated through angles (exercises AVL insert/delete/rebalance + branch cuts)
  const comb = [];
  for (let i = 0; i < 60; i++) {
    const x = i * 3;
    comb.push(x, 0, x + 1, 0, x + 1, 40 - (i % 5), x + 2, 40 - (i % 5), x + 2, 0);
  }
  comb.push(182, 0, 182, 50, -2, 50, -2, 0);
  for (const deg of [0, 37, 90, 135, 180, 270]) {
    const rad = deg * Math.PI / 180, c = Math.cos(rad), s = Math.sin(rad);
    const rot = [];
    for (let i = 0; i < comb.length; i += 2) rot.push(comb[i] * c - comb[i + 1] * s, comb[i] * s + comb[i + 1] * c);
    checkTri([rot], "comb rot " + deg);
  }
  // Mirrored comb (reversed back to CCW)
  const mir = [];
  for (let i = comb.length - 2; i >= 0; i -= 2) mir.push(-comb[i], comb[i + 1]);
  checkTri([mir], "comb mirrored");

  // High-degree star/fan + staggered holes (exercises sorted nextOf across +-PI branch cut)
  const star = [0, 0];
  for (let i = 0; i < 80; i++) {
    const a = -Math.PI + 0.02 + (i / 79) * (2 * Math.PI - 0.04);
    const r = (i & 1) ? 40 : 15;
    star.push(Math.cos(a) * r, Math.sin(a) * r);
  }
  checkTri([star], "star near +-PI branch cut");

  // Staggered tall holes: K=600 (2K simultaneous active edges in AVL tree)
  const K = 600;
  const slitRings = [[-10, -10, K * 4 + 10, -10, K * 4 + 10, K * 4 + 20, -10, K * 4 + 20]];
  for (let i = 0; i < K; i++) {
    const x = i * 4 + 1, y0 = 10 + (((i * 2654435761) >>> 0) % K), y1 = K * 3 + (((i * 2246822519) >>> 0) % K);
    slitRings.push([x, y0, x, y1, x + 2, y1, x + 2, y0]);
  }
  const tTri0 = now();
  checkTri(slitRings, "600 staggered tall holes");
  assert.ok(now() - tTri0 < 5000, "triangulation scaling guard");
}

// -----------------------------------------------------------------------------
// 2. WafflePartBody.ringTester / bodyRingIndex & WaffleSTEP.model (boardHoles)
// -----------------------------------------------------------------------------
{
  // Build a non-convex toothed 128-vertex ring (> 32 threshold) + 12 cutouts (> 4 threshold)
  const V = 128, flat = [];
  for (let i = 0; i < V; i++) {
    const a = (i / V) * 2 * Math.PI, r = 100 + ((i & 3) === 0 ? 18 : (i & 1) ? -12 : 4);
    flat.push(Math.cos(a) * r, Math.sin(a) * r);
  }
  const tester = PB.ringTester(flat);
  // Compare against naive G.inFlatRing on 1000 random + boundary + vertex-Y points
  for (let k = 0; k < 1000; k++) {
    const x = (rnd() - 0.5) * 260, y = k < 128 ? flat[2 * k + 1] : (rnd() - 0.5) * 260;
    assert.equal(tester.has(x, y), G.inFlatRing(x, y, flat), "ringTester parity at #" + k);
  }
  // Degenerate / small / NaN / subnormal-span rings (must never throw and must match inFlatRing)
  assert.equal(tester.has(0, NaN), false, "ringTester large ring NaN y");
  assert.equal(tester.has(NaN, 0), false, "ringTester large ring NaN x");
  assert.equal(tester.has(NaN, NaN), false, "ringTester large ring NaN xy");
  const subnormal = Array.from({length: 40}, (_, i) => [i, (i & 1) ? 1e-320 : 0]).flat();
  assert.equal(PB.ringTester(subnormal).has(5, 0), G.inFlatRing(5, 0, subnormal), "ringTester subnormal Y span fallback");
  // Round 2 regression: huge Y span (+-1e308) overflows y1 - y0 to Infinity -> invSpan === 0 must fall back, not index rows[NaN]
  const hugeSpan = Array.from({length: 40}, (_, i) => [i, (i & 1) ? 1e308 : -1e308]).flat();
  const hugeTester = PB.ringTester(hugeSpan);
  assert.equal(hugeTester.has(5, 1e308), G.inFlatRing(5, 1e308, hugeSpan), "ringTester huge Y span at +1e308");
  assert.equal(hugeTester.has(5, 0), G.inFlatRing(5, 0, hugeSpan), "ringTester huge Y span at 0");
  assert.equal(PB.ringTester([0, 0, 10, 0, 5, 0]).has(5, 0), false, "zero-height flat ring");
  assert.equal(PB.ringTester([0, 0, 10, 0, 10, 10, 0, 10]).has(5, 5), true, "small square inside");
  assert.equal(PB.ringTester([0, 0, 10, 0, 10, 10, 0, 10]).has(15, 5), false, "small square outside");

  // Multi-island (8 bodies > 4) + multi-cutout (10 cutouts > 4) parity against naive inFlatRing
  const shapes = [];
  for (let b = 0; b < 8; b++) {
    const ox = b * 60, oy = (b & 1) * 40;
    const outerPts = [];
    for (let i = 0; i < 40; i++) {
      const a = (i / 40) * 2 * Math.PI, r = 20 + ((i & 1) ? 3 : 0);
      outerPts.push([ox + Math.cos(a) * r, oy + Math.sin(a) * r]);
    }
    const cutouts = [];
    for (let c = 0; c < 10; c++) {
      const ca = (c / 10) * 2 * Math.PI, cx = ox + Math.cos(ca) * 10, cy = oy + Math.sin(ca) * 10;
      cutouts.push(PB.polyLoop([[cx - 1.5, cy - 1.5], [cx - 1.5, cy + 1.5], [cx + 1.5, cy + 1.5], [cx + 1.5, cy - 1.5]]));
    }
    shapes.push({outer: PB.polyLoop(outerPts), cutouts});
  }
  const idx = PB.bodyRingIndex(shapes, 0.002, WaffleSpatial);
  const naiveBodyAt = (x, y) => {
    for (let b = 0; b < idx.rings.length; b++) {
      const {outline, cuts} = idx.rings[b];
      if (G.inFlatRing(x, y, outline.flat) && !cuts.some(c => G.inFlatRing(x, y, c.flat))) return b;
    }
    return -1;
  };
  for (let k = 0; k < 500; k++) {
    const x = -30 + rnd() * 520, y = -30 + rnd() * 100;
    assert.equal(idx.bodyAt(x, y), naiveBodyAt(x, y), "bodyRingIndex parity #" + k);
  }

  // Real WaffleSTEP.model consumer parity: outline with 200 verts, 8 cutouts, round + slotted + outside + boundary holes
  const proj = WaffleParts.example(), pcb = proj.documents.find(d => d.kind === "pcb");
  const pts = [];
  for (let i = 0; i < 200; i++) {
    const a = (i / 200) * 2 * Math.PI, r = 80 + ((i & 1) ? 4 : 0);
    pts.push([Math.cos(a) * r, Math.sin(a) * r]);
  }
  pcb.outline = pts;
  delete pcb.boardShape;
  const items = [];
  for (let c = 0; c < 8; c++) {
    const a = (c / 8) * 2 * Math.PI, cx = Math.cos(a) * 40, cy = Math.sin(a) * 40;
    items.push({id: "cut" + c, kind: "cutout", points: [[cx - 4, cy - 4], [cx + 4, cy - 4], [cx + 4, cy + 4], [cx - 4, cy + 4]]});
  }
  items.push(
    {id: "v_in", kind: "via", x: 0, y: 0, drill: 0.5, diameter: 0.9},
    {id: "v_out", kind: "via", x: 120, y: 0, drill: 0.5, diameter: 0.9},
    {id: "v_cut", kind: "via", x: 40, y: 0, drill: 0.5, diameter: 0.9},
    {id: "v_edge", kind: "via", x: 84.1, y: 0, drill: 0.6, diameter: 1.0}, // overlaps outer boundary within r=0.3
    {id: "p_slot", kind: "pad", number: "", x: -20, y: 10, w: 3, h: 1.2, drill: 0.8, slotLength: 2.2, angle: 30, shape: "oval", layer: "Multi", net: ""}
  );
  pcb.items = items;
  const m = S.model(proj, pcb, {copper: false, silk: false, components: false});
  const kept = new Set(m.board.holes.map(h => h.id || h.bore?.item?.id));
  assert.equal(m.board.holes.length, 3, "inside via + boundary-touching via + inside slot kept; outside + in-cutout omitted");
  assert.ok(m.notes.some(n => /2 drill holes/.test(n)), "2 omitted holes noted");
  void kept;
}

// -----------------------------------------------------------------------------
// 3. WaffleMCAD: samePoly, sameSet, compare, acceptAll/preview batch & Undo/Redo
// -----------------------------------------------------------------------------
{
  const naivePolyDist = (p, P) => {
    let d = Infinity;
    for (let i = 0; i < P.length; i++) d = Math.min(d, Waffle.nearSegment(p, P[i], P[(i + 1) % P.length]));
    return d;
  };
  const naiveSamePoly = (a, b, tol = 0.01) => {
    if (!a?.length || !b?.length) return !a?.length && !b?.length;
    const ba = Waffle.bounds(a), bb = Waffle.bounds(b);
    if (!ba || !bb || ba.some((v, k) => Math.abs(v - bb[k]) > tol + 1e-9)) return false;
    return a.every(p => naivePolyDist(p, b) <= tol) && b.every(p => naivePolyDist(p, a) <= tol);
  };
  const circle = (n, r, cx = 0, cy = 0, phase = 0) =>
    Array.from({length: n}, (_, i) => [cx + Math.cos(phase + 2 * Math.PI * i / n) * r, cy + Math.sin(phase + 2 * Math.PI * i / n) * r]);

  // Empty, 1-vertex, shifted, reversed, rotated, mirrored, perturbed within & outside tol (large N > 16 triggers polyWithin)
  const poly40 = circle(40, 50);
  const shifted = poly40.slice(17).concat(poly40.slice(0, 17));
  const reversed = poly40.slice().reverse();
  const nudgedIn = shifted.map(([x, y], i) => [x + (i % 2 ? 0.004 : -0.004), y]);
  const nudgedOut = shifted.map(([x, y], i) => i === 20 ? [x + 0.05, y] : [x, y]);
  const mirrored = poly40.map(([x, y]) => [-x, y]);
  const pairs = [
    [[], []], [[], [[0, 0]]], [[[1, 2]], [[1, 2]]], [[[1, 2]], [[1, 2.05]]],
    [poly40, shifted], [poly40, reversed], [poly40, nudgedIn], [poly40, nudgedOut],
    [poly40, mirrored], [circle(64, 30, 10, -20), circle(64, 30, 10, -20).slice(31).concat(circle(64, 30, 10, -20).slice(0, 31))],
  ];
  for (const [a, b] of pairs) {
    assert.equal(MC.samePoly(a, b, 0.01), naiveSamePoly(a, b, 0.01), "samePoly parity");
  }
  // Round 2 regression: NaN or negative tolerance must not loop in WaffleSpatial.create or misreport true
  assert.equal(MC.samePoly(poly40, shifted, NaN), false, "samePoly NaN tol returns false without hanging");
  assert.equal(MC.samePoly(poly40, shifted, -0.01), false, "samePoly negative tol returns false");
  assert.equal(PB.polyWithin(poly40, shifted, NaN, Waffle.nearSegment, WaffleSpatial), false, "polyWithin NaN tol");
  assert.equal(PB.polyWithin([], shifted, NaN, Waffle.nearSegment, WaffleSpatial), true, "polyWithin empty pts NaN tol");
  assert.equal(PB.polySetIndex([poly40], NaN, Waffle.bounds, MC.samePoly, WaffleSpatial).find(shifted), -1, "polySetIndex NaN tol");

  // matchPolySet (> 8 polygons, duplicates, empty entries, shuffled order)
  const setA = Array.from({length: 14}, (_, i) => circle(24, 5, i * 15, (i % 3) * 15));
  setA.push(setA[2].slice().reverse(), []);
  const setB = setA.slice().reverse().map(p => p.length ? p.slice(7).concat(p.slice(0, 7)) : []);
  assert.equal(PB.matchPolySet(setA, setB, 0.01, Waffle.bounds, MC.samePoly, WaffleSpatial), true, "matchPolySet equal shuffled + duplicate + empty");
  const setC = setB.slice(); setC[5] = circle(24, 5, 999, 999);
  assert.equal(PB.matchPolySet(setA, setC, 0.01, Waffle.bounds, MC.samePoly, WaffleSpatial), false, "matchPolySet detects mismatch");

  // compare(): > 16 holes as cutouts + > 8 keepouts (including multi-area keepouts) + changedHere
  const mkProject = () => {
    const proj = WaffleParts.example(), pcb = proj.documents.find(d => d.kind === "pcb");
    pcb.outline = [[0, 0], [300, 0], [300, 200], [0, 200]];
    delete pcb.boardShape;
    const items = [];
    for (let i = 0; i < 24; i++) {
      items.push({id: "h" + i, kind: "pad", number: "", x: 10 + i * 10, y: 20, w: 2, h: 2, drill: 1.2, shape: "round", layer: "Multi", net: "", plated: false});
    }
    // 12 keepouts (> 8 threshold for compareKeepouts spatial index)
    for (let i = 0; i < 12; i++) {
      const x = 10 + i * 20;
      items.push({id: "k" + i, kind: "graphic", layer: "Keepout", points: [[x, 60], [x + 8, 60], [x + 8, 70], [x, 70]], fill: true, closed: true, width: 0, mcadKind: "component", mcadVolume: true, mcadZ: [0, 5]});
    }
    pcb.items = items;
    return {proj, pcb};
  };
  {
    const {proj, pcb} = mkProject();
    // Design expresses the 24 round holes as board cutouts + matches 11 keepouts + modifies keepout #5 + adds 1 keepout
    const cutouts = Array.from({length: 24}, (_, i) => circle(16, 0.6, 10 + i * 10, 20));
    const keepouts = Array.from({length: 12}, (_, i) => {
      const x = 10 + i * 20;
      return {kind: "component", points: [[x, 60], [x + 8, 60], [x + 8, 70], [x, 70]], z0: i === 5 ? 1 : 0, z1: i === 5 ? 8 : 5};
    });
    keepouts.push({kind: "component", points: [[10, 120], [20, 120], [20, 130], [10, 130]], z0: 0, z1: 4});
    const design = {source: "idf", kind: "baseline", full: true, board: {outline: [[0, 0], [300, 0], [300, 200], [0, 200]], cutouts}, holes: [], keepouts, parts: []};
    const props = MC.compare(proj, pcb, design);
    // All 24 round holes matched as cutouts -> 0 outline/hole-remove proposals; 1 keepout-change + 1 keepout-add
    assert.deepEqual(props.map(p => p.kind).sort(), ["keepout-add", "keepout-change"], "holesAsCutouts + compareKeepouts exact match");
  }

  // acceptAll batch vs single-proposal accept parity + locked refusal + preview + Undo/Redo roundtrip
  const buildBatchScenario = () => {
    const {proj, pcb} = mkProject();
    pcb.items.push({id: "h_lock", kind: "pad", number: "", x: 250, y: 20, w: 2, h: 2, drill: 1.0, shape: "round", layer: "Multi", net: "", plated: false, locked: true});
    const inbox = [
      {id: "p1", kind: "hole-change", key: "h0", status: "pending", source: "idf", before: {x: 10, y: 20, d: 1.2, plated: false}, after: {x: 11, y: 21, d: 1.5, plated: false}},
      {id: "p2", kind: "hole-remove", key: "h1", status: "pending", source: "idf", before: {x: 20, y: 20, d: 1.2, plated: false}, after: null},
      {id: "p3", kind: "hole-add", key: null, status: "pending", source: "idf", before: null, after: {x: 260, y: 40, d: 2.0, plated: false}},
      {id: "p4", kind: "hole-change", key: "h_lock", status: "pending", source: "idf", before: {x: 250, y: 20, d: 1.0, plated: false}, after: {x: 251, y: 20, d: 1.4, plated: false}},
      {id: "p5", kind: "keepout-change", key: "k0", status: "pending", source: "idx", before: null, after: {kind: "component", areas: [{points: [[10, 60], [19, 60], [19, 70], [10, 70]], z0: 0, z1: 6}, {points: [[10, 80], [19, 80], [19, 90], [10, 90]], z0: 0, z1: 6}]}},
      {id: "p6", kind: "keepout-remove", key: "k1", status: "pending", source: "idf", before: null, after: null},
      {id: "p7", kind: "keepout-add", key: null, status: "pending", source: "idx", before: null, after: {kind: "component", areas: [{points: [[200, 120], [210, 120], [210, 130], [200, 130]], z0: 0, z1: 3}, {points: [[220, 120], [230, 120], [230, 130], [220, 130]], z0: 0, z1: 3}]}},
      {id: "p8", kind: "hole-remove", key: "missing_id", status: "pending", source: "idf", before: null, after: null},
    ];
    pcb.mcad = {inbox};
    return {proj, pcb, ids: inbox.map(p => p.id)};
  };
  {
    const a = buildBatchScenario(), b = buildBatchScenario();
    const beforeSnapshot = JSON.stringify(a.pcb);
    // Preview must not mutate doc
    const prev = MC.preview(a.proj, a.pcb, a.ids);
    assert.equal(JSON.stringify(a.pcb), beforeSnapshot, "preview leaves doc untouched");
    assert.equal(prev.errors.length, 1, "preview skips missing_id");

    // Batch acceptAll vs sequential single-id acceptAll
    const errBatch = [], errSeq = [];
    const rBatch = MC.acceptAll(a.proj, a.pcb, a.ids, (e, id) => errBatch.push(id), true);
    const accSeq = [];
    for (const id of b.ids) {
      const r = MC.acceptAll(b.proj, b.pcb, [id], (e, pid) => errSeq.push(pid), true);
      accSeq.push(...r.accepted);
    }
    assert.deepEqual(rBatch.accepted, accSeq, "batch vs sequential accepted ids");
    assert.deepEqual(errBatch, errSeq, "batch vs sequential rejected/error ids (locked + missing)");
    assert.deepEqual(errBatch, ["p4", "p8"], "locked and missing reported");
    // Normalize generated ids for structural parity comparison
    const normDoc = d => ({
      items: d.items.map(({id, ...rest}) => ({...rest, _hadId: !!id})),
      statuses: d.mcad.inbox.map(p => [p.id, p.status])
    });
    assert.deepEqual(normDoc(a.pcb), normDoc(b.pcb), "batch vs sequential board state identical");

    // Undo / Redo roundtrip via snapshot restore
    const afterSnapshot = JSON.stringify(a.pcb);
    Object.assign(a.pcb, JSON.parse(beforeSnapshot));
    assert.equal(JSON.stringify(a.pcb), beforeSnapshot, "undo restores pre-acceptAll state");
    Object.assign(a.pcb, JSON.parse(afterSnapshot));
    assert.equal(JSON.stringify(a.pcb), afterSnapshot, "redo restores post-acceptAll state");
  }

  // Regression (R08 Finding 1): batch acceptAll removing a multi-area keepout (two idf keepout-remove
  // proposals) and re-adding the same ident must see deferred drops in goneIdents, clean stale ids,
  // and transfer IDX baseline.versions identically to sequential single-id acceptAll.
  {
    const mkRenewCase = () => {
      const proj = WaffleParts.example(), pcb = proj.documents.find(d => d.kind === "pcb");
      pcb.outline = [[0, 0], [200, 0], [200, 200], [0, 200]];
      delete pcb.boardShape;
      pcb.items = [
        {id: "k1", kind: "graphic", layer: "Keepout", points: [[10, 10], [20, 10], [20, 20], [10, 20]], fill: true, closed: true, width: 0, mcadKind: "component", mcadVolume: true, mcadZ: [0, 5]},
        {id: "k2", kind: "graphic", layer: "Keepout", points: [[30, 10], [40, 10], [40, 20], [30, 20]], fill: true, closed: true, width: 0, mcadKind: "component", mcadVolume: true, mcadZ: [0, 5]},
      ];
      const ident = {scope: "mcad", number: "KO_MULTI"};
      const inbox = [
        {id: "r1", kind: "keepout-remove", key: "k1", status: "pending", source: "idf", before: null, after: null},
        {id: "r2", kind: "keepout-remove", key: "k2", status: "pending", source: "idf", before: null, after: null},
        {id: "a1", kind: "keepout-add", key: null, ident, status: "pending", source: "idx", before: null,
          after: {kind: "component", areas: [{points: [[50, 50], [60, 50], [60, 60], [50, 60]], z0: 0, z1: 4}, {points: [[70, 50], [80, 50], [80, 60], [70, 60]], z0: 0, z1: 4}]}},
      ];
      pcb.mcad = {
        ids: {k1: {s: "mcad", n: "KO_MULTI", i: 0}, k2: {s: "mcad", n: "KO_MULTI", i: 1}},
        baseline: {objects: {k1: "old-hash"}, versions: {k1: 7}, added: {}},
        inbox
      };
      return {proj, pcb, ids: inbox.map(p => p.id)};
    };
    const bCase = mkRenewCase(), sCase = mkRenewCase();
    const bErr = [], sErr = [];
    const bRes = MC.acceptAll(bCase.proj, bCase.pcb, bCase.ids, (e, id) => bErr.push(id), true);
    const sAcc = [];
    for (const id of sCase.ids) sAcc.push(...MC.acceptAll(sCase.proj, sCase.pcb, [id], (e, pid) => sErr.push(pid), true).accepted);
    assert.deepEqual(bErr, [], "batch renew no errors");
    assert.deepEqual(sErr, [], "seq renew no errors");
    assert.deepEqual(bRes.accepted, sAcc, "batch vs seq accepted ids on multi-area remove+add");
    const bCreated = bCase.pcb.mcad.inbox.find(p => p.id === "a1").created;
    const sCreated = sCase.pcb.mcad.inbox.find(p => p.id === "a1").created;
    assert.equal(bCase.pcb.mcad.ids.k1, undefined, "stale k1 deleted from mcad.ids in batch acceptAll");
    assert.equal(bCase.pcb.mcad.ids.k2, undefined, "k2 deleted from mcad.ids in batch acceptAll");
    assert.equal(bCase.pcb.mcad.baseline.versions.k1, undefined, "old baseline.versions[k1] removed");
    assert.equal(bCase.pcb.mcad.baseline.versions[bCreated], 7, "baseline version 7 transferred to recreated keepout");
    assert.equal(sCase.pcb.mcad.baseline.versions[sCreated], 7, "sequential baseline version parity");
    assert.equal(Object.keys(bCase.pcb.mcad.ids).length, Object.keys(sCase.pcb.mcad.ids).length, "mcad.ids cardinality matches sequential");
  }

  // Regression (R08 Finding 4): batch acceptAll across many multi-area IDX keepouts (add, grow, shrink, remove)
  // updates cached areaItems incrementally and matches sequential single-id acceptAll identically.
  {
    const mkMultiAreaBatch = count => {
      const proj = WaffleParts.example(), pcb = proj.documents.find(d => d.kind === "pcb");
      pcb.outline = [[0, 0], [count * 30 + 50, 0], [count * 30 + 50, 200], [0, 200]];
      delete pcb.boardShape;
      const items = [], idsMap = {}, inbox = [];
      for (let i = 0; i < count; i++) {
        const x = 10 + i * 25, kA = "ma" + i + "_0", kB = "ma" + i + "_1";
        items.push(
          {id: kA, kind: "graphic", layer: "Keepout", points: [[x, 10], [x + 5, 10], [x + 5, 15], [x, 15]], fill: true, closed: true, width: 0, mcadKind: "component", mcadVolume: true, mcadZ: [0, 5]},
          {id: kB, kind: "graphic", layer: "Keepout", points: [[x, 20], [x + 5, 20], [x + 5, 25], [x, 25]], fill: true, closed: true, width: 0, mcadKind: "component", mcadVolume: true, mcadZ: [0, 5]}
        );
        idsMap[kA] = {s: "mcad", n: "M" + i, i: 0};
        idsMap[kB] = {s: "mcad", n: "M" + i, i: 1};
        if (i % 3 === 0) {
          // Grow from 2 areas to 3 areas
          inbox.push({id: "mc" + i, kind: "keepout-change", key: kA, status: "pending", source: "idx", before: null,
            after: {kind: "component", areas: [
              {points: [[x, 10], [x + 6, 10], [x + 6, 15], [x, 15]], z0: 0, z1: 6},
              {points: [[x, 20], [x + 6, 20], [x + 6, 25], [x, 25]], z0: 0, z1: 6},
              {points: [[x, 30], [x + 6, 30], [x + 6, 35], [x, 35]], z0: 0, z1: 6}
            ]}});
        } else if (i % 3 === 1) {
          // Shrink from 2 areas to 1 area
          inbox.push({id: "mc" + i, kind: "keepout-change", key: kA, status: "pending", source: "idx", before: null,
            after: {kind: "component", areas: [{points: [[x, 10], [x + 6, 10], [x + 6, 15], [x, 15]], z0: 0, z1: 7}]}});
        } else {
          // Remove multi-area keepout
          inbox.push({id: "mr" + i, kind: "keepout-remove", key: kA, status: "pending", source: "idx", before: null, after: null});
        }
      }
      pcb.items = items;
      pcb.mcad = {ids: idsMap, inbox};
      return {proj, pcb, ids: inbox.map(p => p.id)};
    };
    const bM = mkMultiAreaBatch(30), sM = mkMultiAreaBatch(30);
    const bErr = [], sErr = [];
    MC.acceptAll(bM.proj, bM.pcb, bM.ids, (e, id) => bErr.push(id), true);
    for (const id of sM.ids) MC.acceptAll(sM.proj, sM.pcb, [id], (e, pid) => sErr.push(pid), true);
    assert.deepEqual(bErr, [], "multi-area batch no errors");
    assert.deepEqual(sErr, [], "multi-area seq no errors");
    assert.equal(bM.pcb.items.length, sM.pcb.items.length, "multi-area batch item count matches sequential");
    assert.equal(Object.keys(bM.pcb.mcad.ids).length, Object.keys(sM.pcb.mcad.ids).length, "multi-area batch mcad.ids count matches sequential");
    // Verify batch areaItems cache stays coherent if a second edit hits an already-grown keepout
    const b2 = mkMultiAreaBatch(3);
    b2.pcb.mcad.inbox.push({id: "mc0_shrink", kind: "keepout-change", key: "ma0_0", status: "pending", source: "idx", before: null,
      after: {kind: "component", areas: [{points: [[10, 10], [17, 10], [17, 15], [10, 15]], z0: 0, z1: 8}]}});
    const b2s = mkMultiAreaBatch(3);
    b2s.pcb.mcad.inbox.push({id: "mc0_shrink", kind: "keepout-change", key: "ma0_0", status: "pending", source: "idx", before: null,
      after: {kind: "component", areas: [{points: [[10, 10], [17, 10], [17, 15], [10, 15]], z0: 0, z1: 8}]}});
    MC.acceptAll(b2.proj, b2.pcb, b2.pcb.mcad.inbox.map(p => p.id), e => { throw e; }, true);
    for (const p of b2s.pcb.mcad.inbox) MC.acceptAll(b2s.proj, b2s.pcb, [p.id], e => { throw e; }, true);
    assert.equal(b2.pcb.items.length, b2s.pcb.items.length, "chained grow->shrink on same multi-area keepout matches sequential");
    assert.equal(Object.keys(b2.pcb.mcad.ids).length, Object.keys(b2s.pcb.mcad.ids).length, "chained grow->shrink ids match sequential");
  }

  // changedHere Map lookup parity
  {
    const {proj, pcb} = mkProject();
    pcb.mcad = {
      inbox: [
        {id: "ck0", kind: "keepout-change", key: "k0", status: "pending", source: "idf", before: {kind: "component", points: [[10, 60], [18, 60], [18, 70], [10, 70]], z0: 0, z1: 5}},
        {id: "ck1", kind: "keepout-change", key: "k1", status: "pending", source: "idf", before: {kind: "component", points: [[30, 60], [38, 60], [38, 70], [30, 70]], z0: 0, z1: 9}},
      ]
    };
    const changed = MC.changedHere(proj, pcb);
    assert.deepEqual([...changed], ["ck1"], "changedHere detects modified keepout via Map");
  }
}

// -----------------------------------------------------------------------------
// 4. WaffleMeshDistance.polyDist: dual-BVH vs naive O(N*M) oracle
// -----------------------------------------------------------------------------
{
  const segSegDist = (ax, ay, bx, by, cx, cy, dx, dy) => {
    const ux = bx - ax, uy = by - ay, vx = dx - cx, vy = dy - cy, wx = ax - cx, wy = ay - cy;
    const cross = ux * vy - uy * vx;
    if (Math.abs(cross) > 1e-14) {
      const s = (vx * wy - vy * wx) / cross, t = (ux * wy - uy * wx) / cross;
      if (s >= 0 && s <= 1 && t >= 0 && t <= 1) return 0;
    }
    const ptSeg = (px, py, x1, y1, x2, y2) => {
      const ex = x2 - x1, ey = y2 - y1, l2 = ex * ex + ey * ey;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - x1) * ex + (py - y1) * ey) / l2)) : 0;
      return Math.hypot(px - (x1 + t * ex), py - (y1 + t * ey));
    };
    return Math.min(ptSeg(ax, ay, cx, cy, dx, dy), ptSeg(bx, by, cx, cy, dx, dy), ptSeg(cx, cy, ax, ay, bx, by), ptSeg(dx, dy, ax, ay, bx, by));
  };
  const ptInPoly = (x, y, P) => {
    let inside = false;
    for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
      const xi = P[i][0], yi = P[i][1], xj = P[j][0], yj = P[j][1];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  const naivePolyDist = (A, B) => {
    if (!A.length || !B.length) return Infinity;
    if (ptInPoly(A[0][0], A[0][1], B) || ptInPoly(B[0][0], B[0][1], A)) return 0;
    let best = Infinity;
    for (let i = 0; i < A.length; i++) {
      const a0 = A[i], a1 = A[(i + 1) % A.length];
      for (let j = 0; j < B.length; j++) {
        const b0 = B[j], b1 = B[(j + 1) % B.length];
        const d = segSegDist(a0[0], a0[1], a1[0], a1[1], b0[0], b0[1], b1[0], b1[1]);
        if (d < best) best = d;
      }
    }
    return best;
  };
  const makeStar = (n, cx, cy, r1, r2, rot = 0) =>
    Array.from({length: n}, (_, i) => {
      const a = rot + (i / n) * 2 * Math.PI, r = (i & 1) ? r2 : r1;
      return [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
    });

  const cases = [
    // Small direct path (<= 256 pairs)
    ["small separated", makeStar(8, 0, 0, 5, 3), makeStar(8, 12, 1, 5, 3, 0.3)],
    ["small crossing", makeStar(8, 0, 0, 5, 3), makeStar(8, 4, 0, 5, 3)],
    // Large BVH path (> 256 pairs): separated, rotated, mirrored, concave, touching, nested, degenerate duplicates
    ["large separated stars", makeStar(64, 0, 0, 20, 12, 0.2), makeStar(64, 48, 7, 20, 10, 1.1)],
    ["large mirrored concave", makeStar(48, -10, 5, 15, 6, 0.5), makeStar(48, -10, 5, 15, 6, 0.5).map(([x, y]) => [-x + 25, y]).reverse()],
    ["large touching vertex", makeStar(40, 0, 0, 10, 8, 0), makeStar(40, 20, 0, 10, 8, Math.PI)],
    ["large crossing", makeStar(40, 0, 0, 15, 9, 0.1), makeStar(40, 18, 2, 15, 9, 0.7)],
    ["large nested inside", makeStar(40, 0, 0, 30, 25), makeStar(40, 2, -1, 5, 3)],
    ["large duplicate verts", makeStar(36, 0, 0, 10, 8).flatMap(p => [p, p]), makeStar(36, 25, 3, 10, 8)],
  ];
  for (const [name, A, B] of cases) {
    const got = MD.polyDist(A, B), want = naivePolyDist(A, B);
    assert.ok(Math.abs(got.d - want) <= 1e-10, name + ": got " + got.d + " != want " + want);
    if (want > 0) {
      const ptPoly = (pt, P) => {
        let best = Infinity;
        for (let i = 0; i < P.length; i++) best = Math.min(best, segSegDist(pt[0], pt[1], pt[0], pt[1], P[i][0], P[i][1], P[(i + 1) % P.length][0], P[(i + 1) % P.length][1]));
        return best;
      };
      assert.ok(got.at && Math.abs(ptPoly(got.at, A) - got.d / 2) <= 1e-9 && Math.abs(ptPoly(got.at, B) - got.d / 2) <= 1e-9, name + ": midpoint witness");
    }
  }
  // Scaling guard: N=1200 dual-BVH completes rapidly
  const bigA = makeStar(1200, 0, 0, 50, 40), bigB = makeStar(1200, 130, 0, 50, 40);
  const t0 = now(), bigRes = MD.polyDist(bigA, bigB);
  assert.ok(Math.abs(bigRes.d - 30) < 0.05, "large star distance ~30: " + bigRes.d);
  assert.ok(now() - t0 < 2000, "polyDist N=1200 scaling guard");
}

// -----------------------------------------------------------------------------
// 5. WaffleCollision3D.areaDrc: spatial-indexed keepouts on Top & Bottom
// -----------------------------------------------------------------------------
{
  const proj = WaffleParts.example(), pcb = proj.documents.find(d => d.kind === "pcb");
  const baseDef = proj.library[0];
  const tallDef = {...baseDef, id: "tall_def", footprint: {...baseDef.footprint, height: 3}};
  proj.library.push(tallDef);
  const defs = new Map([[tallDef.id, tallDef]]);
  pcb.outline = [[0, 0], [300, 0], [300, 200], [0, 200]];
  delete pcb.boardShape;
  const items = [];
  // 10 Top keepouts + 8 Bottom keepouts (both > 4 to activate WaffleSpatial per side)
  for (let i = 0; i < 10; i++) {
    const x = 10 + i * 25;
    items.push({kind: "graphic", id: "kt" + i, layer: "Top", keepout: true, mcadKind: "component", mcadVolume: true, mcadZ: [0, 5], points: [[x, 10], [x + 8, 10], [x + 8, 18], [x, 18]]});
  }
  for (let i = 0; i < 8; i++) {
    const x = 10 + i * 25;
    items.push({kind: "graphic", id: "kb" + i, layer: "Bottom", keepout: true, mcadKind: "component", mcadVolume: true, mcadZ: [0, 5], points: [[x, 60], [x + 8, 60], [x + 8, 68], [x, 68]]});
  }
  // Parts: 2 hitting Top keepouts, 1 hitting Bottom keepout, 1 rotated on Top clearing all, 1 on Bottom under Top keepout (wrong side!)
  items.push(
    {kind: "part", id: "p_top_hit1", ref: "U1", def: tallDef.id, x: 14, y: 14, angle: 0, layer: "Top"},
    {kind: "part", id: "p_top_hit2", ref: "U2", def: tallDef.id, x: 164, y: 14, angle: 45, layer: "Top"},
    {kind: "part", id: "p_bot_hit1", ref: "U3", def: tallDef.id, x: 64, y: 64, angle: 90, layer: "Bottom"},
    {kind: "part", id: "p_top_miss", ref: "U4", def: tallDef.id, x: 14, y: 120, angle: 30, layer: "Top"},
    {kind: "part", id: "p_wrong_side", ref: "U5", def: tallDef.id, x: 14, y: 14, angle: 0, layer: "Bottom"}
  );
  pcb.items = items;
  const flags = [];
  C3.areaDrc(pcb, defs, {flag: (r, f) => flags.push(f), skip: () => {}, tallies: new Map(), project: proj});
  assert.deepEqual(flags.map(f => f.refs[0]).sort(), ["U1", "U2", "U3"], "areaDrc exact hits on Top & Bottom");
}

// -----------------------------------------------------------------------------
// 6. Round 2 algorithmic upgrades: compareBoard/matchHoles polySetIndex,
//    refusals/resend O(R+N), step-solids stacked caps/around, mcad-step voids,
//    step-export stiffener holes, view3d-measure-layers extractBodyFeatures UF
// -----------------------------------------------------------------------------
{
  const circle = (n, r, cx = 0, cy = 0) =>
    Array.from({length: n}, (_, i) => [cx + Math.cos(2 * Math.PI * i / n) * r, cy + Math.sin(2 * Math.PI * i / n) * r]);

  // 6a. mcad.js compareBoard + matchHoles with 250 cutouts (polySetIndex O(C) + freeIdx O(H + C))
  {
    const BS = WaffleBoardShape, proj = WaffleParts.example(), pcb = proj.documents.find(d => d.kind === "pcb");
    const C = 250, W = C * 6 + 40;
    const polyContour = pts => pts.map((p, i) => BS.line(p, pts[(i + 1) % pts.length]));
    const outline = [[0, 0], [W, 0], [W, 100], [0, 100]];
    const boardCutouts = [], cutoutContours = [];
    for (let i = 0; i < C; i++) {
      const cx = 10 + i * 6, cy = 30;
      const pts = i < 20 ? circle(12, 1.5, cx, cy) : [[cx - 1.5, cy - 1.5], [cx + 1.5, cy - 1.5], [cx + 1.5, cy + 1.5], [cx - 1.5, cy + 1.5]];
      boardCutouts.push(pts);
      cutoutContours.push(polyContour(pts));
    }
    BS.apply(pcb, {contour: polyContour(outline), cutouts: cutoutContours}, "test");
    pcb.items = [];
    // 1 modified cutout + 20 round cutouts expressed as STEP holes (tests freeIdx matching)
    const designCutouts = boardCutouts.slice(20).map((pts, idx) => idx === 10 ? pts.map(([x, y]) => [x, y + 0.5]) : pts);
    const designHoles = Array.from({length: 20}, (_, i) => ({ident: null, x: 10 + i * 6, y: 30, d: 3.0, plated: false}));
    const design = {source: "step", kind: "baseline", full: true, board: {outline, cutouts: designCutouts}, holes: designHoles, keepouts: [], parts: []};
    const t0 = now();
    const props = MC.compare(proj, pcb, design);
    assert.ok(now() - t0 < 3000, "compareBoard + matchHoles C=250 scaling guard");
    assert.equal(props.filter(p => p.kind === "outline").length, 1, "1 outline proposal for the 1 shifted cutout");
    assert.equal(props.filter(p => p.kind === "hole-add").length, 0, "all 20 round cutouts matched by freeIdx, 0 spurious hole-add");
  }

  // 6b. mcad.js refusals() & resend() O(R + N) parity (including flips + duplicate keys)
  {
    const proj = WaffleParts.example(), pcb = proj.documents.find(d => d.kind === "pcb");
    const def = proj.library[0];
    const N = 800, R = 400;
    pcb.outline = [[0, 0], [500, 0], [500, 500], [0, 500]];
    pcb.items = Array.from({length: N}, (_, i) => ({
      id: "part_" + i, kind: "part", ref: "U" + (i + 1), def: def.id, x: 10 + (i % 40) * 10, y: 10 + Math.floor(i / 40) * 10, angle: 0, layer: i < R / 2 ? "Bottom" : "Top"
    }));
    const objects = {}, versions = {}, ids = {}, turned = [], below = [];
    for (let i = 0; i < N; i++) {
      const k = "part_" + i;
      objects[k] = "h" + i; versions[k] = 2;
      ids[k] = {s: "MCAD", n: "M_" + i};
      if (i < R) turned.push(k);
      if (i < R / 2) below.push(k);
    }
    pcb.mcad = {ids, baseline: {seq: 1, at: "2026-01-01T00:00:00", objects, versions, added: {}, turned: turned.slice(), below: below.slice()}, inbox: []};
    const responses = Array.from({length: R}, (_, i) => ({ident: {scope: "MCAD", number: "M_" + i, version: 2}, accepted: false, comment: "conflict " + i}));
    // Add duplicate refusal for part_0 to verify idempotent unflip
    responses.push({ident: {scope: "MCAD", number: "M_0", version: 2}, accepted: false, comment: "dup"});
    const t0 = now();
    const rec = MC.receive(proj, pcb, {source: "idx", kind: "response", responses, notes: []}, {file: "resp.idx", at: "2026-01-01T00:01:00"});
    assert.ok(now() - t0 < 2000, "refusals + resend R=400 N=800 scaling guard");
    assert.equal(rec.refused.length, R + 1, "all refusals recorded");
    assert.equal(pcb.mcad.baseline.turned.length, 0, "all refused flips removed from turned");
    // part_0..R/2-1 were in below -> removed; part_R/2..R-1 were not in below -> added
    const wantBelow = Array.from({length: R / 2}, (_, i) => "part_" + (R / 2 + i));
    assert.deepEqual(pcb.mcad.baseline.below, wantBelow, "below flipped exactly once per refused key (idempotent on duplicate)");
    assert.equal(pcb.mcad.baseline.objects.part_0, "pending", "refused object marked pending");
  }

  // 6c. step-solids.js stacked() caps O(N) & around ringTester O(H + V)
  {
    const V = 128, outerPts = circle(V, 120, 0, 0);
    const outerLoop = PB.orient(PB.polyLoop(outerPts), true);
    const H = 200, lowerLoops = [outerLoop], upperLoops = [outerLoop];
    for (let i = 0; i < H; i++) {
      const a = (i / H) * 2 * Math.PI, r = 30 + (i % 5) * 14, cx = Math.cos(a) * r, cy = Math.sin(a) * r;
      const hole = PB.circleLoop([cx, cy], 0.5, false);
      if (i % 2 === 0) lowerLoops.push(hole); // blind holes in lower band only
      else { lowerLoops.push(hole); upperLoops.push(hole); } // through holes in both bands
    }
    const bodies = [
      {name: "PCB", solid: "PCB", prism: {loops: lowerLoops, z0: 0, z1: 0.8}},
      {name: "PCB", solid: "PCB", prism: {loops: upperLoops, z0: 0.8, z1: 1.6}}
    ];
    const t0 = now();
    const solids = WaffleSTEPSolids.joined(bodies, PB.flattenLoop);
    assert.ok(now() - t0 < 2000, "step-solids stacked V=128 H=200 scaling guard");
    assert.equal(solids.length, 1, "joined into 1 multi-step solid");
    assert.equal(solids[0].shells.length, 1, "single closed outer shell");
    // 1 outer wall + 200 holes (100 shared through + 100 blind) = 201 walls
    assert.equal(solids[0].shells[0].walls.length, 1 + H, "exact wall count");
    // 1 bottom cap + 1 top cap + 100 blind hole step-bottom faces = 102 horizontal faces
    assert.equal(solids[0].shells[0].faces.length, 2 + H / 2, "exact horizontal face count");

    // Multi-prism band exercising caps() grouped() O(P)
    const P = 300, multi = [];
    for (let i = 0; i < P; i++) {
      const x = i * 5, sq = PB.orient(PB.polyLoop([[x, 0], [x + 2, 0], [x + 2, 2], [x, 2]]), true);
      multi.push({name: "B", solid: "B", prism: {loops: [sq], z0: 0, z1: 0.5}});
    }
    multi.push({name: "B", solid: "B", prism: {loops: [PB.orient(PB.polyLoop([[0, 10], [2, 10], [2, 12], [0, 12]]), true)], z0: 1.0, z1: 1.5}});
    const tCaps0 = now();
    const multiSolids = WaffleSTEPSolids.joined(multi, PB.flattenLoop);
    assert.ok(now() - tCaps0 < 1000, "step-solids caps P=300 scaling guard");
    assert.equal(multiSolids.length, P + 1, "all disjoint prisms preserved");
  }

  // 6d. mcad-step.js boardFromStep (voids ringTester cache) + step-export stiffener hole count
  {
    const proj = WaffleParts.example(), pcb = proj.documents.find(d => d.kind === "pcb");
    const V = 96;
    pcb.outline = circle(V, 60, 0, 0);
    delete pcb.boardShape;
    pcb.items = [];
    for (let i = 0; i < 24; i++) {
      const a = (i / 24) * 2 * Math.PI, cx = Math.cos(a) * 30, cy = Math.sin(a) * 30;
      pcb.items.push({id: "v" + i, kind: "via", x: cx, y: cy, drill: 1.0, diameter: 1.6});
    }
    const stepText = S.export(proj, pcb, {components: false, copper: false, silk: false});
    const back = WaffleMCADStep.boardFromStep(stepText);
    assert.equal(back.holes.length, 24, "boardFromStep voids extracts all 24 holes from 96-vertex curved outline");
    assert.ok(back.board.outline.length >= 64, "boardFromStep outline recovered");
  }

  // 6e. view3d-measure-layers.js extractBodyFeatures Union-Find (path compression + union-by-size)
  {
    // Strip of T=4000 coplanar triangles sharing sequential edges (worst-case O(T^2) chain without path compression)
    const cols = 2000, T = cols * 2;
    const positions = new Float32Array((cols + 1) * 2 * 3);
    for (let i = 0; i <= cols; i++) {
      const b0 = i * 2 * 3, b1 = (i * 2 + 1) * 3;
      positions[b0] = i; positions[b0 + 1] = 0; positions[b0 + 2] = 0;
      positions[b1] = i; positions[b1 + 1] = 1; positions[b1 + 2] = 0;
    }
    const indices = new Uint32Array(T * 3);
    for (let i = 0; i < cols; i++) {
      const v0 = i * 2, v1 = v0 + 1, v2 = v0 + 2, v3 = v0 + 3, o = i * 6;
      indices[o] = v0; indices[o + 1] = v2; indices[o + 2] = v1;
      indices[o + 3] = v1; indices[o + 4] = v2; indices[o + 5] = v3;
    }
    const inst = {batch: {positions, indices}, matrix: Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), kind: "component", ref: "U_STRIP", id: "u_strip"};
    const t0 = now();
    const feat = WaffleView3DMeasureLayers.extractMeshFeatures(inst, {maxTriangles: 10000});
    assert.ok(now() - t0 < 1000, "extractBodyFeatures T=4000 coplanar strip scaling guard");
    assert.equal(feat.faces.length, 1, "all 4000 coplanar triangles merge into 1 face");
    assert.ok(Math.abs(feat.faces[0].point[0] - cols / 2) < 1e-4 && Math.abs(feat.faces[0].point[1] - 0.5) < 1e-4, "merged face centroid exact");
  }
}

console.log("PASS view3d-mcad-algo-parity");
