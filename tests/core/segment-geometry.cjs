"use strict";
// Segment witnesses, scalar gaps, translation invariance, on-axis T-junctions, convex merge & closestEnd.
const {assert, eq, load, lcg31} = require("../support/kernel-test.cjs");
load("model", "connectivity", "rules", "pcb-draw");
const {closestSegments, segmentDistance, pointSegmentDistance, pointSegmentDistanceSquared, segmentDistanceSquared, closestEnd, nearest: found} = WaffleGeometry;
assert.equal(WaffleRules.kit.closestSegments, closestSegments);
const xOff = 1 + 5e-10;
for (const [ends, d, pa, pb] of [
  [[[0, 0], [4, 0], [1, -2], [1, 3]], 0, [1, 0], [1, 0]], [[[0, 0], [4, 0], [4, -2], [4, 0]], 0, [4, 0], [4, 0]],
  [[[1, 0], [3, 0], [-2, 0], [8, 0]], 0, [1, 0], [1, 0]], [[[3, 0], [1, 0], [-2, 0], [8, 0]], 0, [3, 0], [3, 0]],
  [[[1, 0], [3, 0], [0, 2], [4, 2]], 2, [1, 0], [1, 2]], [[[0, 0], [4, 0], [2, 1], [2, 2]], 1, [2, 0], [2, 1]],
  [[[1, 1], [1, 1], [2, 1], [2, 1]], 1, [1, 1], [2, 1]], [[[-0, -0], [-0, -0], [2, 1], [2, 1]], Math.hypot(2, 1), [-0, -0], [2, 1]],
  [[[0, 0], [1, 0], [xOff, -1], [xOff, 1]], xOff - 1, [1, 0], [xOff, 0]], [[[0, 0], [0, 0], [1e200, 1e200], [1e200, 1e200]], Math.hypot(1e200, 1e200), [0, 0], [1e200, 1e200]]
]) { assert.equal(segmentDistance(...ends), d); eq(closestSegments(...ends), {d, pa, pb}); }
const crossing = closestSegments([0, 0], [1e-90, 0], [5e-91, -1e-90], [5e-91, 1e-90]);
const a = [138.47507564350963, 119.71270199865103], b = [79.72149373963475, 113.79415467381477], p = [109.73562067374587, 178.4291559830308];
const witness = closestSegments(a, b, p, p), scalar = segmentDistance(a, b, p, p);
assert.ok(crossing.d === 0 && crossing.pa === crossing.pb && segmentDistance([0, 0], [1e-90, 0], [5e-91, -1e-90], [5e-91, 1e-90]) === 0);
assert.equal(witness.pb, p);
eq([witness.d, scalar, Waffle.nearSegment(p, a, b)], [scalar, 61.301281456374, scalar]);
const grid = 2 ** -20, offsets = [256, 1000.5, 4096, -3000.25], random = lcg31(5, 2147483648), snap = v => Math.round(v / grid) * grid;
for (let k = 0; k < 400; k++) {
  const s0 = [snap(random() * 50), snap(random() * 50)], s1 = [snap(s0[0] + (random() - .5) * 20), snap(s0[1] + (random() - .5) * 20)];
  const t = random(), gap = 0.1 + Math.round(random() * 100) / 1000, dx = s1[0] - s0[0], dy = s1[1] - s0[1], len = Math.hypot(dx, dy);
  const q = [snap(s0[0] + dx * t - dy / len * gap), snap(s0[1] + dy * t + dx / len * gap)], near = [q, [snap(q[0] + dx / len * 2), snap(q[1] + dy / len * 2)]];
  const clearance = pointSegmentDistance(q, s0, s1), limit = segmentDistanceSquared(...near[0], ...near[1], ...s0, ...s1), measured = WafflePCBDraw.featureGap({pts: near}, {pts: [s0, s1]}).d;
  eq([closestSegments(q, q, s0, s1).d, segmentDistance(q, q, s0, s1)], [clearance, clearance]);
  for (const o of offsets) {
    const [A, B, Q1, Q2] = [s0, s1, q, near[1]].map(v => [v[0] + o, v[1] - o]);
    eq([pointSegmentDistance(Q1, A, B), closestSegments(Q1, Q1, A, B).d, segmentDistance(Q1, Q1, A, B),
      pointSegmentDistanceSquared(...Q1, ...A, ...B), segmentDistanceSquared(...Q1, ...Q2, ...A, ...B), WafflePCBDraw.featureGap({pts: [Q1, Q2]}, {pts: [A, B]}).d],
    [clearance, clearance, clearance, pointSegmentDistanceSquared(...q, ...s0, ...s1), limit, measured]);
  }
}
for (let k = 0; k < 2000; k++) {
  const o = [0, 4096.3, -3000.7][k % 3], x0 = o + random() * 50, y0 = o + random() * 50, run = 0.1 + random() * 30, flip = k % 2 === 1, along = x0 + random() * run;
  const [A, B, Q1] = flip ? [[y0, x0], [y0, x0 + run], [y0, along]] : [[x0, y0], [x0 + run, y0], [along, y0]];
  if (!(along > x0 && along < x0 + run)) continue;
  const stub = flip ? [Q1[0] + 1, Q1[1]] : [Q1[0], Q1[1] + 1];
  eq([pointSegmentDistance(Q1, A, B), pointSegmentDistanceSquared(...Q1, ...A, ...B), segmentDistanceSquared(...Q1, ...stub, ...A, ...B), closestSegments(Q1, stub, A, B).d], [0, 0, 0, 0]);
}
const P = [[1, 0], [3, 0]], Q = [[0, 2], [4, 2]], nearest = closestSegments(...P, ...Q), kit = WaffleRules.kit;
const c0 = [0, 0], c1 = [2, 0], c2 = [2, 2], c3 = [0, 2], tris = [[c0, c1, c2], [c2, c3, c0]];
const strictConvex = pts => pts.every((v, i) => WaffleGeometry.orient(v, pts[(i + 1) % pts.length], pts[(i + 2) % pts.length]) > 0);
const beyond = [tris[0], ...Array.from({length: 8}, (_, i) => [[10 + i, 0], [10 + i + .5, 0], [10 + i, 1]]), tris[1]];
assert.equal(closestSegments([7, 0], [9, 0], [7, 2], [9, 2], nearest), nearest);
assert.equal(closestSegments(...P, [0, 4], [4, 4], nearest), nearest);
assert.equal(closestSegments([0, 0], [2, 2], [2, 0], [0, 2], crossing), crossing);
eq([closestSegments([0, 5], [NaN, 5], [0, 0], [10, 0]).d, closestSegments([NaN, 5], [0, 5], [0, 0], [10, 0]).d,
  WafflePCBDraw.featureGap({pts: P}, {pts: Q}), closestSegments(...P, [0, 1], [4, 1], nearest), kit.gap(kit.feature({}, P, 0), kit.feature({}, Q, 0)),
  Waffle.mergeConvex(tris, strictConvex), Waffle.mergeConvex(Waffle.clone(tris), strictConvex), Waffle.mergeConvex(beyond, strictConvex)],
[5, NaN, {d: 2, pa: [1, 0], pb: [1, 2]}, {d: 1, pa: [1, 0], pb: [1, 1]}, {d: 2, at: [1, 1]}, [[c0, c1, c2, c3]], tris, beyond]);
for (const [args, ret, want] of [[[0, 0, 4, 0, 1, -2, 1, 3, Infinity], 5, [0, 1, 0]], [[1, 0, 3, 0, 0, 2, 4, 2, Infinity], 1, [2, 1, 2]],
  [[0, 0, 4, 0, 2, 1, 2, 2, Infinity], 3, [1, 2, 0]], [[0, 0, 4, 0, 2, 1, 2, 2, 1], 0, null], [[0, 0, 4, 0, 2, 1, 2, 2, 1.1], 3, null]]) {
  assert.equal(closestEnd(...args), ret); if (want) eq([...found], want);
}
console.log("segment-geometry: ok");
