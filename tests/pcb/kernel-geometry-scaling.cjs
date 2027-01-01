"use strict";
// Oracle-parity and large-N regression tests for kernel geometry algorithms:
//   1. WaffleBoardShape: crossingProblem, misplacedCutouts, inCutout, clipOutsideCutouts
//   2. WafflePCBPours: regionLike, regionAgain, copperChange, arcRunsOf (contourEdges)
//   3. WaffleGeometryMaterial: withArcs (via carve), split, places().cut
//   4. WaffleResolvedGeometry: view.bores({bounds}), view.area(key, "finished"), view.layerArea, bulk append sameLayers
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["model", "undo-store", "pcb-appearance", "stackup", "board-shape", "pcb-pours", "rules"])
  require(appFile(name + ".js"));
require("../support/3d-geometry.cjs");

const BS = WaffleBoardShape, P = WafflePCBPours, M = WaffleGeometryMaterial, RG = WaffleResolvedGeometry;
const U = WaffleUndoStore, J = WaffleJournal, WG = WaffleGeometry;

const rectPts = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
const rectSegs = (x, y, w, h) => [
  BS.line([x, y], [x + w, y]),
  BS.line([x + w, y], [x + w, y + h]),
  BS.line([x + w, y + h], [x, y + h]),
  BS.line([x, y + h], [x, y]),
];
const ringEdges = pts => pts.map((p, i) => ({kind: "line", a: p, b: pts[(i + 1) % pts.length]}));
const close = (a, b, eps = 1e-6, msg = "") => assert.ok(Math.abs(a - b) <= eps, (msg ? msg + ": " : "") + a + " != " + b);

// Seeded PRNG for deterministic shuffled/randomized oracle checks.
let seed = 987654321;
const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
const shuffled = arr => {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

// ---------------------------------------------------------------------------
// 1. WaffleBoardShape: crossingProblem, misplacedCutouts, inCutout, clipOutsideCutouts
{
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  // Naive O(N^2) oracle matching the original crossingProblem specification.
  function naiveCrossingProblem(shape, fresh) {
    const E = [], only = fresh && new Set(fresh), name = ci => ci ? "cutout " + ci : "the outline";
    [shape.contour, ...(shape.cutouts || [])].forEach((c, ci) => {
      const start = E.length;
      for (const g of c) {
        const q = g.kind === "arc" ? BS.arcPoints(g) : [BS.roundPoint(g.a), BS.roundPoint(g.b)];
        for (let i = 1; i < q.length; i++) if (dist(q[i - 1], q[i]) > 1e-9) E.push({a: q[i - 1], b: q[i], ci, k: E.length - start, g});
      }
      for (let i = start; i < E.length; i++) E[i].n = E.length - start;
    });
    E.forEach((e, id) => { e.id = id; e.box = [Math.min(e.a[0], e.b[0]), Math.min(e.a[1], e.b[1]), Math.max(e.a[0], e.b[0]), Math.max(e.a[1], e.b[1])]; });
    const side = (a, b, c) => { const v = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]); return Math.abs(v) < 1e-12 ? 0 : Math.sign(v); };
    const near = (p, e) => { const dx = e.b[0] - e.a[0], dy = e.b[1] - e.a[1], t = Math.max(0, Math.min(1, ((p[0] - e.a[0]) * dx + (p[1] - e.a[1]) * dy) / (dx * dx + dy * dy))); return dist(p, [e.a[0] + t * dx, e.a[1] + t * dy]) < 1e-7; };
    const meet = (e, f) => side(e.a, e.b, f.a) * side(e.a, e.b, f.b) < 0 && side(f.a, f.b, e.a) * side(f.a, f.b, e.b) < 0 || near(e.a, f) || near(e.b, f) || near(f.a, e) || near(f.b, e);
    const list = only ? E.filter(e => only.has(e.g)) : E;
    for (const e of list) for (const f of E) {
      if (f.id <= e.id && (!only || only.has(f.g))) continue;
      if (f.ci === e.ci && (Math.abs(f.k - e.k) === 1 || Math.abs(f.k - e.k) === e.n - 1)) continue;
      if (f.box[0] > e.box[2] + 1e-7 || f.box[2] < e.box[0] - 1e-7 || f.box[1] > e.box[3] + 1e-7 || f.box[3] < e.box[1] - 1e-7 || !meet(e, f)) continue;
      const first = name(Math.min(e.ci, f.ci));
      return first[0].toUpperCase() + first.slice(1) + (f.ci === e.ci ? " would cross or touch itself." : " and " + name(Math.max(e.ci, f.ci)) + " would cross or touch.");
    }
    return null;
  }
  function naiveMisplacedCutouts(shape) {
    const cut = shape.cutouts || [];
    const mid = c => { const g = c[0]; return g.kind === "arc" ? BS.pointAt(g.c, g.r, g.start + BS.sweep(g) / 2) : [(g.a[0] + g.b[0]) / 2, (g.a[1] + g.b[1]) / 2]; };
    return cut.map((c, i) => { const p = mid(c); return !BS.crossings(shape.contour, p) || cut.some((o, j) => j !== i && BS.crossings(o, p)) ? i : -1; }).filter(i => i >= 0);
  }

  // Edge cases: empty, single-element, bowtie, touching cutouts, nested cutouts, curved outline (>16 segs), rotated/mirrored.
  const bowtie = {version: 1, contour: [BS.line([0, 0], [10, 10]), BS.line([10, 10], [10, 0]), BS.line([10, 0], [0, 10]), BS.line([0, 10], [0, 0])], cutouts: []};
  const multiCross = {
    version: 1,
    contour: rectSegs(0, 0, 50, 50),
    cutouts: [
      rectSegs(5, 5, 10, 10),
      rectSegs(12, 8, 10, 10), // crosses cutout 1
      rectSegs(45, 20, 10, 10), // crosses outline
      rectSegs(25, 25, 8, 8),
    ],
  };
  const curvedCircle = (cx, cy, r, n = 20) => {
    const segs = [];
    for (let i = 0; i < n; i++) segs.push(BS.arc([cx, cy], r, (360 * i) / n, (360 * (i + 1)) / n, true));
    return segs;
  };
  const curvedNested = {
    version: 1,
    contour: curvedCircle(50, 50, 45, 24),
    cutouts: [
      curvedCircle(30, 50, 12, 20), // valid large curved cutout (>16 segs)
      rectSegs(27, 47, 6, 6), // nested inside cutout 0
      rectSegs(120, 120, 5, 5), // outside outline
      rectSegs(60, 45, 8, 8), // valid
    ],
  };
  const rotPlace = p => {
    const a = 37 * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
    return [-p[0] * c - p[1] * s + 100, -p[0] * s + p[1] * c + 50];
  };
  const mirroredCurved = {
    version: 1,
    contour: BS.placeContour(curvedNested.contour, rotPlace, 37, true),
    cutouts: curvedNested.cutouts.map(c => BS.placeContour(c, rotPlace, 37, true)),
  };

  for (const [label, sh, fresh] of [
    ["empty-cutouts", {version: 1, contour: rectSegs(0, 0, 20, 20), cutouts: []}, undefined],
    ["single-degenerate", {version: 1, contour: [BS.line([0, 0], [0, 0])], cutouts: []}, undefined],
    ["bowtie", bowtie, undefined],
    ["multi-cross-all", multiCross, undefined],
    ["multi-cross-fresh-c3", multiCross, multiCross.cutouts[3]],
    ["multi-cross-fresh-c2", multiCross, multiCross.cutouts[2]],
    ["multi-cross-fresh-c1", multiCross, multiCross.cutouts[1]],
    ["curved-nested", curvedNested, undefined],
    ["mirrored-curved", mirroredCurved, undefined],
  ]) {
    assert.equal(BS.crossingProblem(sh, fresh), naiveCrossingProblem(sh, fresh), "crossingProblem parity: " + label);
    assert.deepEqual(BS.misplacedCutouts(sh), naiveMisplacedCutouts(sh), "misplacedCutouts parity: " + label);
  }

  // Large-N board-shape test: 600 cutouts (including 2 misplaced) + inCutout / clipOutsideCutouts oracle parity.
  const Mcount = 600, cols = 25;
  const bigCutouts = [];
  for (let i = 0; i < Mcount; i++) {
    const c = i % cols, r = (i / cols) | 0;
    bigCutouts.push(rectSegs(2 + c * 5, 2 + r * 5, 3, 3));
  }
  const bigW = cols * 5 + 10;
  const bigShape = {version: 1, contour: rectSegs(0, 0, bigW, bigW), cutouts: bigCutouts};
  assert.equal(BS.crossingProblem(bigShape), null, "600 valid cutouts: no crossing");
  assert.deepEqual(BS.misplacedCutouts(bigShape), [], "600 valid cutouts: none misplaced");

  const doc = {id: "bs", kind: "pcb", outline: BS.flattenContour(bigShape.contour), boardShape: {...bigShape, sig: BS.signature(BS.flattenContour(bigShape.contour))}, items: []};
  const hs = BS.holes(doc);
  const naiveInCutout = p => hs.some(h => BS.polyContains(h, p));
  for (let i = 0; i < 60; i++) {
    const p = [rnd() * bigW, rnd() * bigW];
    assert.equal(BS.inCutout(doc, p, hs), naiveInCutout(p), "inCutout parity sample " + i);
  }
  // Segment crossing a full row of 25 cutouts vs naive clip check.
  const rowPieces = BS.clipOutsideCutouts(doc, [0.5, 3.5], [bigW - 0.5, 3.5], hs);
  assert.equal(rowPieces.length, cols + 1, "segment crossing 25 cutouts splits into 26 runs");
  const clearPieces = BS.clipOutsideCutouts(doc, [0.5, 0.5], [bigW - 0.5, 0.5], hs);
  assert.deepEqual(clearPieces, [[[0.5, 0.5], [bigW - 0.5, 0.5]]], "clear segment stays whole");
  // Mutated caller-owned holes array (append, middle-element replacement, in-place vertex edit) never reads stale cache.
  const customHoles = [rectPts(0, 0, 5, 5), rectPts(20, 0, 5, 5), rectPts(40, 0, 5, 5)];
  assert.equal(BS.inCutout(doc, [2, 2], customHoles), true);
  assert.equal(BS.inCutout(doc, [52, 2], customHoles), false);
  // Replace middle element (preserving length, first, last).
  customHoles[1] = rectPts(50, 0, 5, 5);
  assert.equal(BS.inCutout(doc, [52, 2], customHoles), true, "middle-element mutation on customHoles reflected immediately");
  assert.equal(BS.inCutout(doc, [22, 2], customHoles), false, "replaced middle element no longer matches");
  assert.equal(BS.clipOutsideCutouts(doc, [48, 2], [58, 2], customHoles).length, 2, "clipOutsideCutouts reflects middle-element mutation");
  // Mutate vertices of an existing element in place.
  customHoles[1][0][0] = 60; customHoles[1][1][0] = 65; customHoles[1][2][0] = 65; customHoles[1][3][0] = 60;
  assert.equal(BS.inCutout(doc, [62, 2], customHoles), true, "in-place vertex mutation on customHoles reflected immediately");
  assert.equal(BS.inCutout(doc, [52, 2], customHoles), false, "old vertex location no longer matches");
  customHoles.push(rectPts(10, 10, 5, 5));
  assert.equal(BS.inCutout(doc, [12, 12], customHoles), true, "appended customHoles reflected immediately");

  // Clustered cutouts inside a huge 10000x10000 board with an opposite-corner cutout (BVH stays fast and exact).
  const clustered = [];
  for (let i = 0; i < 400; i++) {
    const c = i % 20, r = (i / 20) | 0;
    clustered.push(rectSegs(2 + c * 2, 2 + r * 2, 1, 1));
  }
  clustered.push(rectSegs(9990, 9990, 5, 5));
  const clusteredShape = {version: 1, contour: rectSegs(0, 0, 10000, 10000), cutouts: clustered};
  assert.equal(BS.crossingProblem(clusteredShape), null, "400 clustered cutouts in 10000x10000 board: no crossing");
  assert.deepEqual(BS.misplacedCutouts(clusteredShape), [], "400 clustered cutouts in 10000x10000 board: none misplaced");
  const clusteredBad = {
    version: 1,
    contour: rectSegs(0, 0, 10000, 10000),
    cutouts: [...clustered, rectSegs(2.2, 2.2, 0.5, 0.5)], // nested inside cutout 0
  };
  assert.deepEqual(BS.misplacedCutouts(clusteredBad), [clustered.length], "clustered nested cutout detected");
  const clusteredCross = {
    version: 1,
    contour: rectSegs(0, 0, 10000, 10000),
    cutouts: [...clustered, rectSegs(2.5, 2.5, 1, 1)], // crosses cutout 0
  };
  assert.equal(BS.crossingProblem(clusteredCross), "Cutout 1 and cutout " + (clustered.length + 1) + " would cross or touch.", "clustered crossing detected");
}

// ---------------------------------------------------------------------------
// 2. WafflePCBPours: regionLike, regionAgain, copperChange, arcRunsOf
{
  const N = 800;
  const makeRegions = (dx = 0) => Array.from({length: N}, (_, i) => {
    const x = (i % 40) * 4 + dx, y = ((i / 40) | 0) * 4;
    return P.regionLike(null, [rectPts(x, y, 2, 2)], "Top", "GND", {polygon: "p1", links: []});
  });

  // regionAgain: shuffled order, duplicate references, field mismatch, external mutation.
  const priorA = makeRegions();
  const orderA = shuffled(priorA);
  for (let i = 0; i < N; i++) {
    const got = P.regionAgain(priorA, orderA[i], {polygon: "p1", links: []}, {links: true});
    assert.equal(got, orderA[i], "regionAgain returns exact object " + i);
  }
  assert.equal(priorA.length, 0, "regionAgain consumes all prior entries");

  // Duplicate references in prior.
  const dupR = P.regionLike(null, [rectPts(0, 0, 3, 3)], "Top", "GND", {polygon: "p1", links: []});
  const otherR = P.regionLike(null, [rectPts(10, 0, 3, 3)], "Top", "GND", {polygon: "p1", links: []});
  const dupPrior = [dupR, otherR, dupR];
  assert.equal(P.regionAgain(dupPrior, dupR, {polygon: "p1", links: []}, {links: true}), dupR);
  assert.equal(dupPrior.length, 2);
  assert.equal(P.regionAgain(dupPrior, dupR, {polygon: "p1", links: []}, {links: true}), dupR);
  assert.equal(dupPrior.length, 1);
  assert.equal(P.regionAgain(dupPrior, dupR, {polygon: "p1", links: []}, {links: true}), null);
  assert.equal(P.regionAgain(dupPrior, otherR, {polygon: "p1", links: []}, {links: true}), otherR);
  assert.equal(dupPrior.length, 0);

  // regionLike: shuffled order matches exact prior objects and skips unreadable prior entries.
  const priorB = makeRegions();
  const badPrior = {layer: "Top", net: "GND", count: 1, data: "not-valid-base64!!!", polygon: "p1", links: []};
  priorB.splice(10, 0, badPrior);
  const idxOrder = shuffled(Array.from({length: N}, (_, i) => i));
  const keptSet = new Set();
  for (const i of idxOrder) {
    const x = (i % 40) * 4, y = ((i / 40) | 0) * 4;
    const matched = P.regionLike(priorB, [rectPts(x, y, 2, 2)], "Top", "GND", {polygon: "p1", links: []});
    assert.ok(!keptSet.has(matched), "each prior region returned at most once");
    keptSet.add(matched);
  }
  assert.deepEqual(priorB, [badPrior], "only unreadable prior remains");

  // Order preservation & middle-element mutation on caller-owned `prior` array.
  const ordA = P.regionLike(null, [rectPts(0, 0, 2, 2)], "Top", "GND", {polygon: "ord", links: []});
  const ordB = P.regionLike(null, [rectPts(5, 0, 2, 2)], "Top", "GND", {polygon: "ord", links: []});
  const ordC = P.regionLike(null, [rectPts(10, 0, 2, 2)], "Top", "GND", {polygon: "ord", links: []});
  const ordD = P.regionLike(null, [rectPts(15, 0, 2, 2)], "Top", "GND", {polygon: "ord", links: []});
  const ordPrior = [ordA, ordB, ordC];
  assert.equal(P.regionAgain(ordPrior, ordA, {polygon: "ord", links: []}, {links: true}), ordA);
  assert.deepEqual(ordPrior, [ordB, ordC], "regionAgain preserves exact remaining prior order");
  ordPrior[1] = ordD;
  assert.equal(P.regionAgain(ordPrior, ordD, {polygon: "ord", links: []}, {links: true}), ordD, "regionAgain sees middle-element mutation in prior");
  assert.deepEqual(ordPrior, [ordB]);
  ordPrior.push(ordC);
  ordPrior[1] = ordD;
  assert.equal(P.regionLike(ordPrior, [rectPts(15, 0, 2, 2)], "Top", "GND", {polygon: "ord", links: []}), ordD, "regionLike sees middle-element mutation in prior");
  assert.deepEqual(ordPrior, [ordB]);

  // copperChange: reversed identical (copper-held, text-held, mixed), modified subset, duplicate rings.
  const a1 = makeRegions(0), b1 = shuffled(makeRegions(0));
  assert.equal(P.copperChange(a1, b1).same, true, "copperChange reversed copper-held identical");

  // Text-held copies vs copper-held (mixed representation).
  const textA = a1.slice(0, 60).map(r => ({...r, data: r.data}));
  const textB = shuffled(a1.slice(0, 60).map(r => ({...r, data: r.data})));
  assert.equal(P.copperChange(textA, textB).same, true, "copperChange text-held identical");
  assert.equal(P.copperChange(textA, shuffled(a1.slice(0, 60))).same, true, "copperChange mixed text vs copper identical");
  assert.equal(P.copperChange(shuffled(a1.slice(0, 60)), textA).same, true, "copperChange mixed copper vs text identical");

  // Regression: text-held `before` vs mixed [text-held, copper-held] `after` must NOT resurrect cancelled regions.
  const m1 = P.regionLike(null, [rectPts(0, 0, 5, 5)], "Top", "GND", {polygon: "mix", links: []});
  const m2 = P.regionLike(null, [rectPts(10, 0, 5, 5)], "Top", "GND", {polygon: "mix", links: []});
  const t1 = {...m1, data: m1.data}, t2 = {...m2, data: m2.data}, t1Copy = {...m1, data: m1.data};
  const mixSame = P.copperChange([t1, t2], [t1Copy, m2]);
  assert.equal(mixSame.same, true, "text-held before vs [text-held, copper-held] identical after has no diff");
  assert.deepEqual(mixSame.changes, []);
  const m2Changed = P.regionLike(null, [rectPts(10, 0, 6, 5)], "Top", "GND", {polygon: "mix", links: []});
  const mixDiff = P.copperChange([t1, t2], [t1Copy, m2Changed]);
  assert.equal(mixDiff.same, false);
  assert.equal(mixDiff.changes.length, 1);
  // Only m2's changed region (x in [10, 16]) is reported — cancelled t1 ([0, 5]) must NOT reappear.
  assert.ok(mixDiff.changes[0].boxes.every(b => b[0] >= 9.9), "cancelled text region t1 not resurrected on textOnly->false transition");

  // Duplicate identical rings/runs on both sides (verifies O(1) side-0/side-1 stack cancellation).
  const sameSq = () => P.regionLike(null, [rectPts(0, 0, 5, 5)], "Top", "GND", {polygon: "dup", links: []});
  const dBefore = Array.from({length: 50}, sameSq);
  const dAfter = Array.from({length: 50}, sameSq);
  assert.equal(P.copperChange(dBefore, dAfter).same, true, "50 duplicate identical regions cancel cleanly");
  dAfter.push(P.regionLike(null, [rectPts(20, 20, 4, 4)], "Top", "GND", {polygon: "dup", links: []}));
  const dRes = P.copperChange(dBefore, dAfter);
  assert.equal(dRes.same, false);
  assert.equal(dRes.changes.length, 1);
  assert.deepEqual(dRes.changes[0].boxes.map(b => b.map(v => +v.toFixed(4))), [[20, 20, 24, 24]]);

  // arcRunsOf unsorted + duplicate-first last-wins parity via contourEdges.
  const arcPoly = [];
  for (let i = 0; i < 120; i++) {
    const a = (i * 2 * Math.PI) / 120;
    arcPoly.push([10 * Math.cos(a), -10 * Math.sin(a)]);
  }
  const sortedArcs = [], unsortedArcs = [];
  for (let i = 0; i < 40; i++) {
    const f = i * 3, l = f + 2;
    sortedArcs.push(0, f, l, 0, 0);
  }
  // Build unsorted version with an earlier overwritten duplicate for first=6.
  unsortedArcs.push(0, 6, 8, 999, 999);
  for (let i = 39; i >= 0; i--) {
    const f = i * 3, l = f + 2;
    unsortedArcs.push(0, f, l, 0, 0);
  }
  const rSorted = P.regionLike(null, [arcPoly], "Top", "GND", {polygon: "a", arcs: sortedArcs});
  const rUnsorted = {...P.regionLike(null, [arcPoly], "Top", "GND", {polygon: "a"}), arcs: unsortedArcs};
  assert.deepEqual(P.contourEdges(rUnsorted), P.contourEdges(rSorted), "unsorted arcRunsOf with duplicate first matches sorted oracle");
}

// ---------------------------------------------------------------------------
// 3. WaffleGeometryMaterial: withArcs (via carve), split, places().cut
{
  // Large arcs (CW, CCW, full circle, crossing 0/180 deg) carved by notches.
  for (const R of [25, 150, 400]) {
    for (const cw of [false, true]) {
      const s1 = cw ? {kind: "arc", center: [0, 0], radius: R, start: 10, sweep: -180} : {kind: "arc", center: [0, 0], radius: R, start: 10, sweep: 180};
      const s2 = cw ? {kind: "arc", center: [0, 0], radius: R, start: 190, sweep: -180} : {kind: "arc", center: [0, 0], radius: R, start: 190, sweep: 180};
      const notch1 = [{kind: "arc", center: [R, 0], radius: 2, start: 0, sweep: 180}, {kind: "arc", center: [R, 0], radius: 2, start: 180, sweep: 180}];
      const notch2 = [{kind: "arc", center: [-R, 0], radius: 2, start: 0, sweep: 180}, {kind: "arc", center: [-R, 0], radius: 2, start: 180, sweep: 180}];
      const res = M.carve([{outer: [s1, s2], holes: []}], [notch1, notch2]);
      assert.equal(res.length, 1, `carve R=${R} cw=${cw}: 1 island`);
      const arcCount = res[0].outer.filter(e => e.kind === "arc").length;
      assert.ok(arcCount >= 4, `carve R=${R} cw=${cw}: restored exact arcs (${arcCount})`);
      const pts = WaffleGeometryCurves.project(res[0].outer, 0.002, {closed: true}).slice(0, -1);
      const area = Math.abs(BS.polyArea(pts));
      const expected = Math.PI * R * R - Math.PI * 4; // two semicircular notches remove ~pi*r^2 total
      close(area, expected, R * 0.05, `carve R=${R} cw=${cw} area`);
    }
  }

  // split(): oracle parity with many holes (H=200) and >16 cut rings (exercises cutIndex & homeLocator).
  const W = 120, holes = [];
  for (let i = 0; i < 200; i++) {
    const c = i % 20, r = (i / 20) | 0;
    holes.push(ringEdges(rectPts(3 + c * 5.5, 3 + r * 11, 2, 2)));
  }
  const bigArea = [{outer: ringEdges(rectPts(0, 0, W, W)), holes}];
  // 20 disjoint vertical cut strips across the board (>16 so cutIndex activates).
  const cutStrips = Array.from({length: 20}, (_, k) => rectPts(1 + k * 6, -2, 3, W + 4));
  const [ins, outs] = M.split(bigArea, cutStrips);
  const totalArea = list => list.reduce((sum, isl) => {
    const o = Math.abs(BS.polyArea(WaffleGeometryCurves.project(isl.outer, 0.002, {closed: true}).slice(0, -1)));
    const h = isl.holes.reduce((hs, hole) => hs + Math.abs(BS.polyArea(WaffleGeometryCurves.project(hole, 0.002, {closed: true}).slice(0, -1))), 0);
    return sum + o - h;
  }, 0);
  close(totalArea(ins) + totalArea(outs), W * W - 200 * 4, 0.5, "split preserves total area with 200 holes and 20 cut rings");
  assert.ok(ins.length >= 20 && outs.length >= 20, "split produces all strip islands");

  // places().cut: N=1000 islands across 2 flex stacks (including boundary-crossing islands).
  const r1 = {stack: "main", flex: false, copper: ["Top"], layers: [{key: "Top", type: "Signal", z0: 0, z1: 0.035}, {type: "Dielectric", z0: 0.035, z1: 1.5}], zTop: 0, zBottom: 1.5, points: rectPts(0, 0, 500, 250)};
  const r2 = {stack: "flex", flex: true, copper: ["Top"], layers: [{key: "Top", type: "Signal", z0: 0.5, z1: 0.535}, {type: "Dielectric", z0: 0.535, z1: 0.7}], zTop: 0.5, zBottom: 0.7, points: rectPts(0, 250, 500, 250)};
  const RF = {flexBoard: true, split: true, made: "main", regions: [r1, r2], stiffeners: [], regionAt: p => p[1] < 250 ? r1 : r2};
  const pl = M.places(RF, {top: 1.5, copper: new Map([["Top", [1.465, 1.5]]]), substrate: [0, 1.465]});
  const islands = Array.from({length: 1000}, (_, i) => {
    const x = 5 + (i % 50) * 9, y = 5 + ((i / 50) | 0) * 24;
    return {outer: ringEdges(rectPts(x, y, 2, 2)), holes: []};
  });
  const cutRes = pl.cut(islands, s => s.copper.get("Top"));
  assert.equal(cutRes.length, 2, "places.cut groups islands into 2 height bands");
  const cutCount = cutRes.reduce((n, entry) => n + entry.area.length, 0);
  assert.equal(cutCount, 1000, "places.cut keeps all 1000 islands");
}

// ---------------------------------------------------------------------------
// 4. WaffleResolvedGeometry: bores({bounds}), area(finished), layerArea, preview, bulk append sameLayers
{
  const project = Waffle.project("Resolved scaling", []), board = project.documents.find(d => d.kind === "pcb");
  board.outline = rectPts(0, 0, 200, 200);
  // Add 400 vias, a slotted pad, and a rotated+mirrored part with pads.
  const fpDef = {
    id: "def_test", name: "TEST_FP", kind: "component",
    footprint: {
      pads: [
        {number: "1", x: -1, y: 0, w: 1.2, h: 1.2, drill: 0.6, shape: "round", layer: "Multi"},
        {number: "2", x: 1, y: 0, w: 1.6, h: 1.0, drill: 0.5, slotLength: 1.0, slotAngle: 90, shape: "obround", layer: "Multi"},
      ],
      shapes: [],
    },
  };
  project.library.push(fpDef);
  for (let i = 0; i < 400; i++) {
    const x = 5 + (i % 25) * 4, y = 5 + ((i / 25) | 0) * 4;
    board.items.push({id: "v" + i, kind: "via", x, y, diameter: 0.9, drill: 0.4, fromLayer: "Top", toLayer: "Bottom", net: "GND"});
  }
  board.items.push({id: "u1", kind: "part", def: "def_test", ref: "U1", x: 150, y: 150, angle: 45, mirror: true, layer: "Bottom", pinNets: {"1": "GND", "2": "VCC"}});
  board.items.push({id: "t1", kind: "track", layer: "Top", net: "GND", width: 0.4, points: [[4, 5], [20, 5]]});

  const view = RG.read({kind: "snapshot", project, root: board, revision: {kind: "snapshot", projectId: project.id, rootId: board.id, generation: "1"}});
  const allBores = [...view.bores()];
  assert.equal(allBores.length, 402, "all 400 vias + 2 part pads resolved");

  // Exact order & result parity between indexed view.bores({crossesLayer, bounds}) and unfiltered scan.
  const topLayer = view.layers.find(l => l.name === "Top");
  const testBoxes = [
    [0, 0, 15, 15],
    [40, 40, 65, 65],
    [145, 145, 155, 155],
    [180, 180, 195, 195], // empty box
  ];
  for (const box of testBoxes) {
    const got = [...view.bores({crossesLayer: "Top", bounds: box})];
    const expected = allBores.filter(b => {
      const bb = M.cutterBounds(b);
      return M.overlapsZ(b.z, topLayer.z) && bb[0] <= box[2] && bb[2] >= box[0] && bb[1] <= box[3] && bb[3] >= box[1];
    });
    assert.deepEqual(got, expected, "view.bores({bounds}) matches exact authored order & membership");
  }

  // view.area(key, "finished") parity against direct material.featureArea with naive filtered bores.
  const topFeats = [...view.features({layer: "Top"})];
  for (let i = 0; i < topFeats.length; i += 17) {
    const f = topFeats[i];
    const got = view.area(f.key, "finished");
    const naiveBores = allBores.filter(b => {
      const bb = M.cutterBounds(b);
      return M.overlapsZ(b.z, topLayer.z) && bb[0] <= f.bounds[2] && bb[2] >= f.bounds[0] && bb[1] <= f.bounds[3] && bb[3] >= f.bounds[1];
    });
    const exp = M.featureArea(f, naiveBores, "finished", {layers: view.layers});
    assert.deepEqual(got, exp, "view.area(finished) parity for feature " + i);
  }

  // view.layerArea("Top", "finished", box) parity.
  const clipBox = [3, 3, 22, 11];
  const gotLayer = view.layerArea("Top", "finished", clipBox);
  const clipFeats = [...view.features({layer: "Top", bounds: clipBox})].filter(f => f.key.role !== "keepout");
  const expLayer = M.layerArea(clipFeats, allBores, "Top", "finished", clipBox, undefined, {layers: view.layers});
  assert.deepEqual(gotLayer, expLayer, "view.layerArea(finished, bounds) parity");

  // Preview overlay isolates its bore index from the base view.
  const movedVia = {...board.items[0], x: 190, y: 190};
  const pv = RG.preview(view, [{kind: "item", owner: {documentId: board.id, instancePath: [], kind: "item", id: "v0"}, value: movedVia}]);
  assert.equal([...view.bores({bounds: [188, 188, 192, 192]})].length, 0, "base view bore index unchanged");
  assert.equal([...pv.bores({bounds: [188, 188, 192, 192]})].length, 1, "preview view bore index sees moved via");

  // Editor journal + Undo/Redo bulk append (>16 items on custom layer exercises sameLayers Set path).
  const edProj = Waffle.project("Bulk append", []), edBoard = edProj.documents.find(d => d.kind === "pcb");
  edBoard.outline = rectPts(0, 0, 100, 100);
  edBoard.items.push({id: "m0", kind: "graphic", layer: "Mechanical 1", width: 0.1, points: [[1, 1], [5, 1]]});
  const history = [], future = [], cursor = () => U.mark(edProj, {current: edBoard.id});
  J.sync(edProj);
  const v0 = RG.read({kind: "editor", project: edProj, root: edBoard}), rev0 = v0.revision;
  const before = cursor();
  const added = [];
  for (let i = 1; i <= 30; i++) {
    const it = {id: "m" + i, kind: "graphic", layer: "Mechanical 1", width: 0.1, points: [[1, 1 + i], [5, 1 + i]]};
    edBoard.items.push(it);
    added.push(it);
  }
  U.checkpoint(history, future, before);
  J.record(edProj, {doc: edBoard, items: added});
  const v1 = RG.read({kind: "editor", project: edProj, root: edBoard});
  const snap1 = RG.read({kind: "snapshot", project: edProj, root: edBoard, revision: v1.revision});
  assert.deepEqual([...v1.features()], [...snap1.features()], "bulk append editor view matches snapshot");
  assert.equal(v1.changes(rev0).kind, "incremental", "bulk append on existing custom layer stays incremental");
  U.jump(history, future, cursor(), -1);
  J.touch(edProj, null, true);
  const vUndo = RG.read({kind: "editor", project: edProj, root: edBoard});
  const snapUndo = RG.read({kind: "snapshot", project: edProj, root: edBoard, revision: vUndo.revision});
  assert.deepEqual([...vUndo.features()], [...snapUndo.features()], "undo after bulk append matches snapshot");

  // Regression: viewBoreIndex() must never cache live-dragged coordinates or serve stale pre-drag bounds during a drag.
  const dragProj = Waffle.project("Live drag bores", []), dragBoard = dragProj.documents.find(d => d.kind === "pcb");
  dragBoard.outline = rectPts(0, 0, 100, 100);
  const dragVia = {id: "dv1", kind: "via", x: 10, y: 10, diameter: 0.9, drill: 0.4, fromLayer: "Top", toLayer: "Bottom", net: "GND"};
  dragBoard.items.push(dragVia);
  J.sync(dragProj);
  let dragState = null;
  const prevEditor = WaffleKernelHost.provide("editor", {project: () => dragProj, drag: () => dragState});
  try {
    // Case A: query during active liveDrag, then cancel drag (restore in place without bumping journal).
    const vDrag0 = RG.read({kind: "editor", project: dragProj, root: dragBoard});
    dragState = {before: true};
    dragVia.x = 80; dragVia.y = 80;
    assert.equal([...vDrag0.bores({bounds: [78, 78, 82, 82]})].length, 1, "active liveDrag sees dragged bore position");
    assert.equal([...vDrag0.bores({bounds: [8, 8, 12, 12]})].length, 0, "active liveDrag does not match resting position");
    // Cancel drag: restore coordinates without recording journal edit.
    dragVia.x = 10; dragVia.y = 10;
    dragState = null;
    const vRestored = RG.read({kind: "editor", project: dragProj, root: dragBoard});
    assert.equal(vRestored, vDrag0, "same binding.view reused after cancelled drag");
    assert.equal([...vRestored.bores({bounds: [8, 8, 12, 12]})].length, 1, "cancelled drag restores resting bore bounds");
    assert.equal([...vRestored.bores({bounds: [78, 78, 82, 82]})].length, 0, "cancelled drag leaves no stale dragged bore");
    // Case B: boreIndex is now cached at resting (10,10); a new liveDrag matches unfiltered vRestored.bores() and never corrupts boreIndex.
    dragState = {before: true};
    dragVia.x = 70; dragVia.y = 70;
    const unfilteredDuringDrag = [...vRestored.bores()];
    const expectedAt10 = unfilteredDuringDrag.filter(b => b.cutter.at[0] === 10 && b.cutter.at[1] === 10).length;
    const expectedAt70 = unfilteredDuringDrag.filter(b => b.cutter.at[0] === 70 && b.cutter.at[1] === 70).length;
    assert.equal([...vRestored.bores({bounds: [8, 8, 12, 12]})].length, expectedAt10, "bounded bores matches unfiltered bores at resting box during drag");
    assert.equal([...vRestored.bores({bounds: [68, 68, 72, 72]})].length, expectedAt70, "bounded bores matches unfiltered bores at dragged box during drag");
    dragVia.x = 10; dragVia.y = 10;
    dragState = null;
    assert.equal([...vRestored.bores({bounds: [8, 8, 12, 12]})].length, 1, "resting boreIndex intact after second cancelled drag");
    assert.equal([...vRestored.bores({bounds: [68, 68, 72, 72]})].length, 0, "no stale dragged bore after second cancelled drag");
  } finally {
    WaffleKernelHost.provide("editor", prevEditor);
  }

  // Non-copper finished queries (Silk/mask/empty layer) match film without resolving unnecessary bores.
  board.items.push({id: "gSilk", kind: "graphic", layer: "Silk", width: 0.15, points: [[1, 1], [10, 1]]});
  const silkView = RG.read({kind: "snapshot", project, root: board, revision: {kind: "snapshot", projectId: project.id, rootId: board.id, generation: "2"}});
  const silkFeat = [...silkView.features({layer: "Silk"})][0];
  assert.deepEqual(silkView.area(silkFeat.key, "finished"), silkView.area(silkFeat.key, "film"), "non-copper area(finished) equals film");
  assert.deepEqual(silkView.layerArea("Silk", "finished"), silkView.layerArea("Silk", "film"), "non-copper layerArea(finished) equals film");
  assert.deepEqual(silkView.layerArea("Bottom", "finished", [190, 190, 195, 195]), [], "empty copper region layerArea(finished) returns empty");
}

// ---------------------------------------------------------------------------
// 5. Round 2 regressions & scaling: copperChange >125k buckets, clipPolyline custom holes,
//    carve >24 islands/holes order, WaffleLandContours acuteAngles & joinedToNet
{
  // Regression: copperChangeOf must not spread g.oldBuckets.values() onto the JS call stack (RangeError at >65k JSC / >125k V8).
  const BIG_BUCKETS = 130000;
  const seedReg = P.region([rectPts(0, 0, 1, 1)], "Top", "GND", {polygon: "stack"});
  const bigA = new Array(BIG_BUCKETS), bigB = new Array(BIG_BUCKETS);
  for (let i = 0; i < BIG_BUCKETS; i++) {
    const d = seedReg.data + i;
    bigA[i] = {layer: "Top", net: "GND", polygon: "stack", count: 1, data: d};
    bigB[i] = {layer: "Top", net: "GND", polygon: "stack", count: 1, data: d};
  }
  const bigRes = P.copperChange(bigA, bigB);
  assert.equal(bigRes.same, true, "copperChange handles 130k distinct buckets without call-stack overflow");
  assert.deepEqual(bigRes.changes, []);

  // Regression: clipPolyline with caller-supplied custom holes (>16 holes) builds temporary index once and sees subsequent mutations.
  const customMany = Array.from({length: 40}, (_, i) => rectPts(2 + i * 5, 2, 3, 3));
  const polyPts = Array.from({length: 41}, (_, i) => [0.5 + i * 5, 3.5]);
  const dummyDoc = {id: "cp", kind: "pcb", outline: rectPts(0, 0, 220, 10), items: []};
  const polyRuns = BS.clipPolyline(dummyDoc, polyPts, customMany);
  assert.equal(polyRuns.length, 41, "clipPolyline splits 40-segment polyline across 40 custom holes");
  customMany[0] = rectPts(500, 500, 2, 2); // mutate after clipPolyline — must not read stale temp index
  const polyRuns2 = BS.clipPolyline(dummyDoc, polyPts, customMany);
  assert.equal(polyRuns2.length, 40, "clipPolyline sees mutation to caller-supplied holes on next call");

  // Regression: carve() with >24 islands & >24 holes passes monotonic order to promoted WaffleSpatial tree.
  const manyIslands = Array.from({length: 30}, (_, i) => ({
    outer: ringEdges(rectPts(i * 10, 0, 8, 8)),
    holes: [],
  }));
  const manyCuts = [];
  for (let i = 0; i < 30; i++) {
    manyCuts.push([{kind: "arc", center: [i * 10 + 4, 4], radius: 1, start: 0, sweep: 180}, {kind: "arc", center: [i * 10 + 4, 4], radius: 1, start: 180, sweep: 180}]);
  }
  const carved30 = M.carve(manyIslands, manyCuts);
  assert.equal(carved30.length, 30, "carve keeps all 30 islands after spatial tree promotion (>24)");
  assert.ok(carved30.every(isl => isl.holes.length === 1), "each of the 30 islands receives its exact hole");
  // Big single island with 30 circular cuts (>24 holes inside one island -> promotes into.own spatial tree).
  const oneBig = [{outer: ringEdges(rectPts(0, 0, 320, 20)), holes: []}];
  const carvedOne = M.carve(oneBig, manyCuts);
  assert.equal(carvedOne.length, 1);
  assert.equal(carvedOne[0].holes.length, 30, "single island retains all 30 carved holes after own-tree promotion");

  // withArcs edge cases: start near 360 deg wrap, negative full sweep, quarter arc.
  const wrapArc = {kind: "arc", center: [0, 0], radius: 100, start: 359.9999, sweep: -360};
  const wrapNotch = [{kind: "arc", center: [100, 0], radius: 2, start: 0, sweep: 180}, {kind: "arc", center: [100, 0], radius: 2, start: 180, sweep: 180}];
  const wrapCarved = M.carve([{outer: [wrapArc], holes: []}], [wrapNotch]);
  assert.equal(wrapCarved.length, 1);
  assert.ok(wrapCarved[0].outer.some(e => e.kind === "arc" && Math.abs(e.radius - 100) < 1e-3), "withArcs restores arc across 359.9999/-360 wrap");

  // WaffleLandContours.acuteAngles: multi-level boxGrid oracle parity + large-N diagonal/long-track scaling + NaN safety.
  const LC = WaffleLandContours;
  const diagTracks = [];
  // 20 disjoint pairs of long 45-deg diagonal tracks (>24mm -> previously overflowed 64-cell 2mm grid into O(N^2) bigSegs),
  // with acute junctions at alternating pairs + a 200mm horizontal track + an arc crossing.
  for (let i = 0; i < 20; i++) {
    const ox = i * 60;
    diagTracks.push({id: "dA" + i, kind: "track", layer: "Top", net: "SIG", width: 0.2, points: [[ox, 0], [ox + 25, 25]]});
    if (i % 2 === 0) diagTracks.push({id: "dB" + i, kind: "track", layer: "Top", net: "SIG", width: 0.2, points: [[ox + 25, 25], [ox + 5, 25]]}); // 45 deg junction
  }
  diagTracks.push({id: "hLong", kind: "track", layer: "Top", net: "SIG", width: 0.2, points: [[0, 60], [250, 60]]});
  diagTracks.push({id: "hCross", kind: "track", layer: "Top", net: "SIG", width: 0.2, points: [[120, 50], [140, 70]]}); // 45 deg crossing with hLong
  const diagHits = LC.acuteAngles(diagTracks, {limit: 90});
  assert.equal(diagHits.filter(h => h.kind === "junction").length, 11, "multi-level grid catches all 10 diagonal junctions + 1 long-track crossing");
  // Oracle parity: each connected pair run alone (<= 16 segs linear path) produces identical junction set.
  const expectedPairs = new Set();
  for (let i = 0; i < 20; i += 2) expectedPairs.add("dA" + i + "," + "dB" + i);
  expectedPairs.add("hCross,hLong");
  const gotPairs = new Set(diagHits.filter(h => h.kind === "junction").map(h => h.objects.join(",")));
  assert.deepEqual(gotPairs, expectedPairs, "multi-level acuteAngles matches exact pair oracle");
  // NaN coordinate robustness (must not loop infinitely or throw).
  const nanTracks = [...diagTracks.slice(0, 18), {id: "tNaN", kind: "track", layer: "Top", net: "SIG", width: 0.2, points: [[NaN, 0], [10, 0]]}];
  assert.doesNotThrow(() => LC.acuteAngles(nanTracks, {limit: 90}), "acuteAngles handles NaN segment cleanly");
  // Large-N scaling: 2000 disjoint 30mm diagonal tracks stay fast (O(N) via multi-level boxGrid).
  const bigDiag = Array.from({length: 2000}, (_, i) => ({
    id: "bd" + i, kind: "track", layer: "Top", net: "BUS", width: 0.2, points: [[i * 50, 0], [i * 50 + 25, 25]],
  }));
  assert.equal(LC.acuteAngles(bigDiag, {limit: 90}).length, 0, "2000 disjoint long diagonal tracks have 0 acute junctions");

  // WaffleLandContours.joinedToNet: indexed lookup parity with many copper shapes.
  const manyShapes = [], manyPads = [];
  for (let i = 0; i < 60; i++) {
    manyPads.push({number: String(i + 1), x: i * 4, y: 0, w: 1.5, h: 1.5, shape: "rect", layer: "Top"});
    manyShapes.push({kind: "graphic", layer: "Top", width: 0.2, points: [[i * 4, 0], [i * 4, 2]]});
  }
  const jDef = {id: "def_j", name: "J_FP", kind: "component", footprint: {pads: manyPads, shapes: manyShapes}};
  const jPart = {id: "pj1", kind: "part", def: "def_j", ref: "U9", x: 0, y: 0, angle: 0, layer: "Top",
    pinNets: Object.fromEntries(manyPads.map((p, i) => [p.number, i % 2 === 0 ? "GND" : "VCC"]))};
  const jDoc = {id: "jd", kind: "pcb", outline: rectPts(-10, -10, 300, 30), items: [jPart]};
  const jDefs = new Map([[jDef.id, jDef]]);
  const jFn = LC.joinedToNet(jPart, jDefs, jDoc);
  for (let i = 0; i < 60; i++) {
    const net = i % 2 === 0 ? "GND" : "VCC";
    assert.equal(jFn({...manyShapes[i], net}, i, "Top"), true, "joinedToNet true for matching pad net " + i);
    assert.equal(jFn({...manyShapes[i], net: "OTHER"}, i, "Top"), false, "joinedToNet false for non-matching net " + i);
  }
}

console.log("PASS kernel-geometry-scaling: oracle parity and large-N checks OK");
