"use strict";
// Half-open ring tests, squared point-segment distances, and triangulateRing (grid, CW, slit, subnormal).
const {assert, load, eqTable, ringArea2} = require("../support/kernel-test.cjs");
const G = require("../../app/shared/geometry-graphics/geometry.js"); load("model");
function checkRing(ring, examples) {
  for (const pts of [ring, [...ring].reverse()]) {
    const packed = pts.flat(), view = Float64Array.from([99, 99, ...packed, 99, 99]).subarray(2, packed.length + 2);
    for (const [p, exp] of examples)
      assert.deepEqual([G.inRing(p, pts), G.inRingAt(p[0], p[1], pts), G.inFlatRing(p[0], p[1], packed), G.inFlatRing(p[0], p[1], view)], [exp, exp, exp, exp]);
  }
}
checkRing([[0, 0], [4, 0], [4, 4], [0, 4]], [[[0, 0], true], [[0, 2], true], [[2, 0], true], [[2, 2], true], [[2, 4], false], [[4, 2], false], [[4, 4], false], [[4 + 5e-10, 2], false]]);
checkRing([[0, 0], [4, 0], [4, 1], [4, 1], [1, 1], [1, 4], [0, 4]], [[[0.5, 2], true], [[2, 0.5], true], [[2, 2], false], [[5, 0.5], false]]);
for (const ring of [[], [[1, 1]], [[1, 1], [2, 2]]]) checkRing(ring, [[[1, 1], false], [[1.5, 1.5], false]]);
assert.equal(G.inFlatRing(2, 2, [0, 0, 4, 0, 4, 4, 0, 4, 23]), true);
eqTable(G.pointSegmentDistanceSquared, [[[2, 3, 0, 0, 4, 0], 9], [[-2, 3, 0, 0, 4, 0], 13], [[6, 3, 0, 0, 4, 0], 13], [[2, 3, 4, 0, 0, 0], 9],
  [[2, 1, 1, 1, 1, 1], 1], [[-0, -0, -0, -0, -0, -0], 0], [[1e-160, 1e-160, 0, 0, 1e-160, 0], 1e-320],
  [[1e8 + 0.1, 1e8 + 0.2, 1e8, 1e8, 1e8 + 0.4, 1e8 + 0.4], 0.005000000894069712], [[NaN, 3, 1, 1, 1, 1], NaN], [[1e200, 0, 0, 0, 1e200, 1e200], NaN]]);
assert.deepEqual([G.pointSegmentDistance([2, 3], [0, 0], [4, 0]), G.pointSegmentDistance([-3, 4], [0, 0], [4, 0])], [3, 5]);
// selfCrossing: short (linear) and long (grid) outlines agree across reversals and rotations.
for (const steps of [1, 60, 200]) for (const [dip, depth] of [[-0.3, 0.3], [0, 0], [0.3, 0]]) {
  const side = Array.from({length: steps}, (_, i) => [0, 5 - 5 * i / steps]), ring = [...side, [0, 0], [10, 0], [10, 5], [4, dip], [2, 5]];
  for (const r of [ring, [...ring].reverse(), [...ring.slice(-2), ...ring.slice(0, -2)]]) assert.ok(Math.abs(G.selfCrossing(r) - depth) < 1e-12, steps + " points, " + dip);
}
// triangulateRing: 600-vertex concave comb (CPU-timed to avoid OS preemption flakes), CW, slit & subnormal.
const triArea2 = tris => tris.reduce((s, [a, b, c]) => s + Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])), 0);
const cpuMs = fn => {
  if (typeof globalThis.process?.cpuUsage === "function") { const c0 = globalThis.process.cpuUsage(), o = fn(), d = globalThis.process.cpuUsage(c0); return [(d.user + d.system) / 1000, o]; }
  const t0 = performance.now(), o = fn(); return [performance.now() - t0, o];
};
const comb = [[0, 0]]; for (let i = 0; i < 149; i++) { const x = i * 2 + 1; comb.push([x, 0], [x, 10], [x + 0.5, 10], [x + 0.5, 1]); }
comb.push([300, 0], [300, 12], [0, 12]);
const expArea = Math.abs(ringArea2(comb));
let [elapsed, trisC] = cpuMs(() => Waffle.triangulateRing(comb, undefined, "complete"));
for (let r = 0; elapsed >= 500 && r < 2; r++) elapsed = Math.min(elapsed, cpuMs(() => Waffle.triangulateRing(comb, undefined, "complete"))[0]);
assert.ok(Array.isArray(trisC) && trisC.length === comb.length - 2 && Math.abs(triArea2(trisC) - expArea) <= 1e-6 * expArea && elapsed < 500, `comb: ${elapsed.toFixed(1)} ms`);
const rev = [...comb].reverse(), trisR = Waffle.triangulateRing(rev, undefined, "complete");
const slit = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0], [2, 2], [2, 8], [8, 8], [8, 2], [2, 2]];
const tiny = Array.from({length: 37}, (_, i) => [i / 36 * 1e-309, -Math.sin(i / 36 * Math.PI) * 1e304]).concat([[1e-309, 1e305], [0.5e-309, 0.2e305], [0, 1e305]]);
const tinyArea = Math.abs(ringArea2(tiny)), trisT = Waffle.triangulateRing(tiny, undefined, "complete"), trisP = Waffle.triangulateRing(slit, undefined, "paint");
assert.ok(Array.isArray(trisR) && trisR.length === rev.length - 2 && Math.abs(triArea2(trisR) - expArea) <= 1e-6 * expArea);
assert.ok(Array.isArray(trisP) && trisP.length > 0 && Array.isArray(trisT) && trisT.length === tiny.length - 2 && Math.abs(triArea2(trisT) - tinyArea) <= 1e-6 * tinyArea);
console.log("ok   half-open rings, triangulateRing, and squared point-to-segment geometry");
