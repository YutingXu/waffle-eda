"use strict";

const assert = require("node:assert/strict");
const G = require("../../app/shared/geometry-graphics/geometry.js");

function checkRing(ring, examples) {
  for (const points of [ring, [...ring].reverse()]) {
    const packed = points.flat(), buffer = Float64Array.from([99, 99, ...packed, 99, 99]);
    const view = buffer.subarray(2, buffer.length - 2);
    for (const [p, expected] of examples) {
      assert.equal(G.inRing(p, points), expected);
      assert.equal(G.inRingAt(p[0], p[1], points), expected);
      assert.equal(G.inFlatRing(p[0], p[1], packed), expected);
      assert.equal(G.inFlatRing(p[0], p[1], view), expected);
    }
  }
}

checkRing([[0, 0], [4, 0], [4, 4], [0, 4]], [
  [[0, 0], true], [[0, 2], true], [[2, 0], true], [[2, 2], true],
  [[2, 4], false], [[4, 2], false], [[4, 4], false], [[4 + 5e-10, 2], false]
]);
checkRing([[0, 0], [4, 0], [4, 1], [4, 1], [1, 1], [1, 4], [0, 4]], [
  [[0.5, 2], true], [[2, 0.5], true], [[2, 2], false], [[5, 0.5], false]
]);
for (const ring of [[], [[1, 1]], [[1, 1], [2, 2]]]) checkRing(ring, [[[1, 1], false], [[1.5, 1.5], false]]);
assert.equal(G.inFlatRing(2, 2, [0, 0, 4, 0, 4, 4, 0, 4, 23]), true, "ignore an unmatched final coordinate");

const distance2 = G.pointSegmentDistanceSquared;
for (const [args, expected] of [
  [[2, 3, 0, 0, 4, 0], 9],
  [[-2, 3, 0, 0, 4, 0], 13],
  [[6, 3, 0, 0, 4, 0], 13],
  [[2, 3, 4, 0, 0, 0], 9],
  [[2, 1, 1, 1, 1, 1], 1],
  [[-0, -0, -0, -0, -0, -0], 0],
  [[1e-160, 1e-160, 0, 0, 1e-160, 0], 1e-320],
  // The exact squared distance of these doubles is 0.0050000008940697115988..., rounded here.
  [[1e8 + 0.1, 1e8 + 0.2, 1e8, 1e8, 1e8 + 0.4, 1e8 + 0.4], 0.005000000894069712],
  [[NaN, 3, 1, 1, 1, 1], NaN],
  [[1e200, 0, 0, 0, 1e200, 1e200], NaN]
]) assert.equal(distance2(...args), expected);
assert.equal(G.pointSegmentDistance([2, 3], [0, 0], [4, 0]), 3);
assert.equal(G.pointSegmentDistance([-3, 4], [0, 0], [4, 0]), 5);
// How far an outline crosses itself is the same for a short one, which is gone through, and a long one, which has a grid.
for (const steps of [1, 60, 200]) for (const [dip, depth] of [[-0.3, 0.3], [0, 0], [0.3, 0]]) {
  const side = Array.from({length: steps}, (_, i) => [0, 5 - 5 * i / steps]), ring = [...side, [0, 0], [10, 0], [10, 5], [4, dip], [2, 5]];
  for (const r of [ring, [...ring].reverse(), [...ring.slice(-2), ...ring.slice(0, -2)]]) assert.ok(Math.abs(G.selfCrossing(r) - depth) < 1e-12, steps + " points, " + dip);
}

// triangulateRing: exact area coverage on small, slit, and large concave rings (grid path)
require("../../app/kernel/model/model.js");
{
  const ringArea2 = pts => {
    let s = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      s += a[0] * b[1] - b[0] * a[1];
    }
    return s;
  };
  const triArea2 = tris => tris.reduce((s, [a, b, c]) => s + Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])), 0);
  // 1) Concave comb ring with 600 vertices (exercises uniform spatial grid & cyclic ear sweep)
  const comb = [[0, 0]];
  for (let i = 0; i < 149; i++) {
    const x = i * 2 + 1;
    comb.push([x, 0], [x, 10], [x + 0.5, 10], [x + 0.5, 1]);
  }
  comb.push([300, 0], [300, 12], [0, 12]);
  const expectedArea = Math.abs(ringArea2(comb));
  const t0 = Date.now();
  const trisComplete = Waffle.triangulateRing(comb, undefined, "complete");
  const elapsed = Date.now() - t0;
  assert.ok(Array.isArray(trisComplete) && trisComplete.length === comb.length - 2, "complete mode covers all vertices");
  assert.ok(Math.abs(triArea2(trisComplete) - expectedArea) <= 1e-6 * expectedArea, "complete mode preserves exact area");
  assert.ok(elapsed < 500, `large concave ring triangulated in ${elapsed} ms (expected < 500 ms)`);
  // 2) Reversed (CW) winding produces identical area coverage
  const rev = [...comb].reverse();
  const trisRev = Waffle.triangulateRing(rev, undefined, "complete");
  assert.ok(Array.isArray(trisRev) && trisRev.length === rev.length - 2);
  assert.ok(Math.abs(triArea2(trisRev) - expectedArea) <= 1e-6 * expectedArea);
  // 3) Paint mode recovers slit/bridge contour with duplicate coordinates
  const slit = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0], [2, 2], [2, 8], [8, 8], [8, 2], [2, 2]];
  const trisPaint = Waffle.triangulateRing(slit, undefined, "paint");
  assert.ok(Array.isArray(trisPaint) && trisPaint.length > 0, "paint mode recovers slit ring");
  // 4) Subnormal tiny-span ring where (dim / spanX) overflows to Infinity must fall back safely
  const tiny = [];
  for (let i = 0; i <= 36; i++) {
    const t = i / 36;
    tiny.push([t * 1e-309, -Math.sin(t * Math.PI) * 1e304]);
  }
  tiny.push([1e-309, 1e305], [0.5e-309, 0.2e305], [0, 1e305]);
  const tinyArea = Math.abs(ringArea2(tiny));
  const trisTiny = Waffle.triangulateRing(tiny, undefined, "complete");
  assert.ok(Array.isArray(trisTiny) && trisTiny.length === tiny.length - 2, "tiny-span concave ring triangulates completely");
  assert.ok(Math.abs(triArea2(trisTiny) - tinyArea) <= 1e-6 * tinyArea, "tiny-span concave ring preserves exact area");
}
console.log("ok   half-open rings, triangulateRing, and squared point-to-segment geometry");
