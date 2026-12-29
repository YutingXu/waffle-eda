"use strict";
// Lasso selection (app/packages/editor-tools/lasso.js): fully-inside test for concave outlines, the selection filter, and Shift/Ctrl modes.
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/shared/geometry-graphics/geometry.js");
require("../../app/packages/editor-tools/lasso.js");
const L = globalThis.WaffleLasso;
// A "C" shape: concave on the right.
const C = [[0, 0], [10, 0], [10, 3], [3, 3], [3, 7], [10, 7], [10, 10], [0, 10]];
assert.ok(L.contains(C, [1, 5]) && !L.contains(C, [6, 5]) && L.contains(C, [8, 1]));
assert.ok(L.inside(C, [[1, 1], [8, 1]]), "a track along the bottom arm");
assert.ok(!L.inside(C, [[8, 1], [8, 9]]), "a track that leaves through the notch is not inside");
assert.ok(!L.inside(C, [[1, 1], [11, 1]]));
const notch = [[0, 0], [10, 0], [10, 10], [6, 10], [6, 6], [4, 6], [4, 10], [0, 10]];
assert.ok(L.inside(notch, [[1, 8], [7, 4]]), "a tangent to the concave vertex is not a crossing");
const doc = {kind: "pcb", items: [
  {id: "t1", kind: "track", points: [[1, 1], [8, 1]], width: .2, layer: "Top"},
  {id: "t2", kind: "track", points: [[8, 1], [8, 9]], width: .2, layer: "Top"},
  {id: "v1", kind: "via", x: 1, y: 8, diameter: .6, drill: .3},
  {id: "v2", kind: "via", x: 6, y: 5, diameter: .6, drill: .3},
  {id: "v3", kind: "via", x: 2, y: 5, diameter: .6, drill: .3}]};
const defs = new Map();
assert.deepEqual(L.pick(doc, defs, C).sort(), ["t1", "v1", "v3"]);
assert.deepEqual(L.pick(doc, defs, C, {selectable: i => i.kind !== "via"}), ["t1"], "the selection filter applies");
assert.deepEqual(L.pick(doc, defs, [[0, 0], [1, 0]]), [], "an outline needs three points");
assert.deepEqual(L.combine(["a", "b"], ["c"], "replace"), ["c"]);
assert.deepEqual(L.combine(["a", "b"], ["b", "c"], "add"), ["a", "b", "c"]);
assert.deepEqual(L.combine(["a", "b"], ["b"], "remove"), ["a"]);

// Oracle parity & scaling regression tests for indexed polygon pick/inside (large freeform outlines).
{
  const G = globalThis.WaffleGeometry;
  function naiveInside(poly, points, segments = true) {
    if (poly.length < 3 || !points.length) return false;
    for (const p of points) if (!G.inRing(p, poly)) return false;
    if (segments && points.length > 1) for (let k = 1; k < points.length; k++)
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) if (G.strictCrossing(points[k - 1], points[k], poly[i], poly[j])) return false;
    return true;
  }
  function naivePick(d, df, poly) {
    const out = [];
    for (const i of d.items) {
      const pts = Waffle.itemPoints(i, df.get(i.def), d.kind) || [];
      if (!pts.length) continue;
      if (naiveInside(poly, pts, !!i.points)) out.push(i.id);
    }
    return out;
  }
  // Concave star polygon with M vertices (has many indentations, horizontal/vertical crossings, tall & short edges).
  function starPoly(M, rOuter = 50, rInner = 22) {
    const poly = [];
    for (let i = 0; i < M; i++) {
      const a = (i / M) * Math.PI * 2;
      const r = i % 2 === 0 ? rOuter : rInner;
      poly.push([Math.cos(a) * r, Math.sin(a) * r]);
    }
    return poly;
  }
  // Deterministic PRNG for parity corpus (vias, short tracks, long tracks crossing notches, boundary-touching points).
  let seed = 0x1234567;
  const rand = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x100000000);
  const items = [];
  for (let i = 0; i < 150; i++) {
    items.push({id: "v" + i, kind: "via", x: (rand() - 0.5) * 110, y: (rand() - 0.5) * 110, diameter: 0.5, drill: 0.25});
  }
  for (let i = 0; i < 150; i++) {
    const x0 = (rand() - 0.5) * 100, y0 = (rand() - 0.5) * 100;
    const x1 = x0 + (rand() - 0.5) * 45, y1 = y0 + (rand() - 0.5) * 45;
    const x2 = x1 + (rand() - 0.5) * 35, y2 = y1 + (rand() - 0.5) * 35;
    items.push({id: "t" + i, kind: "track", points: [[x0, y0], [x1, y1], [x2, y2]], width: 0.2, layer: "Top"});
  }
  // Edge cases: horizontal/vertical segments, vertices on polygon boundary, single-point track, tall comb polygon.
  items.push({id: "horz", kind: "track", points: [[-10, 0], [10, 0]], width: 0.2, layer: "Top"});
  items.push({id: "vert", kind: "track", points: [[0, -10], [0, 10]], width: 0.2, layer: "Top"});
  items.push({id: "longSpan", kind: "track", points: [[-40, -40], [40, 40]], width: 0.2, layer: "Top"});
  const bigDoc = {kind: "pcb", items};
  for (const M of [16, 64, 256]) {
    const poly = starPoly(M);
    // Also test a point right on a polygon vertex and on a horizontal edge.
    const edgeDoc = {kind: "pcb", items: [...items,
      {id: "onVert", kind: "via", x: poly[0][0], y: poly[0][1], diameter: 0.4, drill: 0.2},
      {id: "onMid", kind: "via", x: (poly[0][0] + poly[1][0]) / 2, y: (poly[0][1] + poly[1][1]) / 2, diameter: 0.4, drill: 0.2}]};
    assert.deepEqual(L.pick(edgeDoc, defs, poly), naivePick(edgeDoc, defs, poly), "exact oracle parity on " + M + "-vertex concave star");
  }
  // Comb polygon with very tall vertical edges (exercises tallSlabs & wide grid overflow paths).
  const comb = [[-50, -50], [50, -50]];
  for (let i = 0; i < 20; i++) {
    const x = 48 - i * 4.5;
    comb.push([x, 48], [x - 1.5, 48], [x - 1.5, -40], [x - 3, -40]);
  }
  comb.push([-50, 48]);
  assert.deepEqual(L.pick(bigDoc, defs, comb), naivePick(bigDoc, defs, comb), "exact oracle parity on tall comb polygon");
  // Degenerate flat (zero-height) polygon, NaN coordinates, and empty document.
  const flat = Array.from({length: 20}, (_, i) => [i, 0]);
  assert.deepEqual(L.pick(bigDoc, defs, flat), naivePick(bigDoc, defs, flat), "degenerate flat polygon parity");
  assert.deepEqual(L.pick({kind: "pcb", items: []}, defs, starPoly(32)), []);
  const star32 = starPoly(32);
  const ptsWithNaN = [[0, 0], [1, 1], [2, 2], [3, 3], [NaN, 0], [0, NaN], [4, 4], [5, 5]];
  assert.equal(L.inside(star32, ptsWithNaN, true), naiveInside(star32, ptsWithNaN, true), "NaN point inside() returns false cleanly");
  assert.equal(L.inside(star32, [[NaN, NaN]], false), false, "single NaN point inside() returns false");
  const nanDoc = {kind: "pcb", items: [
    {id: "ok", kind: "via", x: 0, y: 0, diameter: 0.4, drill: 0.2},
    {id: "nanVia", kind: "via", x: NaN, y: 0, diameter: 0.4, drill: 0.2},
    {id: "nanTrack", kind: "track", points: [[0, 0], [NaN, 1]], width: 0.2, layer: "Top"},
    {id: "infTrack", kind: "track", points: [[0, 0], [Infinity, 0]], width: 0.2, layer: "Top"}
  ]};
  assert.deepEqual(L.pick(nanDoc, defs, star32), naivePick(nanDoc, defs, star32), "NaN/Infinity items in pick() parity");
  const polyWithNaN = [...star32.slice(0, 10), [NaN, NaN], ...star32.slice(11)];
  assert.deepEqual(L.pick(nanDoc, defs, polyWithNaN), naivePick(nanDoc, defs, polyWithNaN), "NaN vertex in polygon falls back cleanly");
  // Regression (Round 2): subnormal-span (invSlab = Infinity) and overflow-span (spanY = Infinity) polygons must never produce NaN slab indices or throw.
  const tinyPoly = Array.from({length: 20}, (_, i) => {
    const a = (i / 20) * Math.PI * 2;
    return [(Math.cos(a) + 1) * 1e-320, (Math.sin(a) + 1) * 1e-320];
  });
  const tinyDoc = {kind: "pcb", items: [
    {id: "t0", kind: "via", x: 1e-320, y: 1e-320, diameter: 0.4, drill: 0.2},
    {id: "t1", kind: "track", points: [[0.5e-320, 0.5e-320], [1.5e-320, 1.5e-320]], width: 0.2, layer: "Top"}
  ]};
  assert.deepEqual(L.pick(tinyDoc, defs, tinyPoly), naivePick(tinyDoc, defs, tinyPoly), "subnormal-span polygon parity");
  assert.equal(L.inside(tinyPoly, Array.from({length: 8}, () => [1e-320, 1e-320]), true), naiveInside(tinyPoly, Array.from({length: 8}, () => [1e-320, 1e-320]), true), "subnormal-span inside() parity");
  const hugePoly = Array.from({length: 20}, (_, i) => {
    const a = (i / 20) * Math.PI * 2;
    return [Math.cos(a) * 1e308, Math.sin(a) * 1e308];
  });
  const hugeDoc = {kind: "pcb", items: [
    {id: "h0", kind: "via", x: 0, y: 0, diameter: 0.4, drill: 0.2},
    {id: "h1", kind: "track", points: [[0, 0], [1e10, 1e10]], width: 0.2, layer: "Top"}
  ]};
  assert.deepEqual(L.pick(hugeDoc, defs, hugePoly), naivePick(hugeDoc, defs, hugePoly), "overflow-span polygon parity");
  // Standalone inside() with >= 8 points on >= 16-vertex polygon.
  const longPoly = starPoly(64);
  const innerPath = Array.from({length: 12}, (_, i) => [Math.cos(i * 0.5) * 10, Math.sin(i * 0.5) * 10]);
  const crossingPath = [...innerPath, [45, 0], [0, 45]];
  assert.equal(L.inside(longPoly, innerPath, true), naiveInside(longPoly, innerPath, true));
  assert.equal(L.inside(longPoly, crossingPath, true), naiveInside(longPoly, crossingPath, true));

  // Deterministic scaling proof: strictCrossing calls on interior tracks stay O(1) per segment instead of O(M).
  const interiorTracks = Array.from({length: 200}, (_, i) => {
    const a = (i / 200) * Math.PI * 2;
    const x = Math.cos(a) * 12, y = Math.sin(a) * 12;
    return {id: "in" + i, kind: "track", points: [[x, y], [x + 1, y + 0.5], [x + 0.5, y + 1.5]], width: 0.2, layer: "Top"};
  });
  const scalingDoc = {kind: "pcb", items: interiorTracks};
  const origStrict = G.strictCrossing;
  let crossCalls512 = 0;
  G.strictCrossing = (...a) => (crossCalls512++, origStrict(...a));
  try {
    const picked = L.pick(scalingDoc, defs, starPoly(512));
    assert.equal(picked.length, 200, "all 200 interior tracks selected");
  } finally { G.strictCrossing = origStrict; }
  // Naive O(S * M) would invoke strictCrossing 400 * 512 = 204,800 times.
  assert.ok(crossCalls512 < 500, "indexed strictCrossing calls=" + crossCalls512 + " (naive was 204800)");
}
console.log("PASS lasso: concave outlines, fully-inside segments, selection filter, add/remove modes, oracle parity & scaling");
