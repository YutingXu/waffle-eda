"use strict";

const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/packages/connectivity/connectivity.js");
require("../../app/packages/drc/rules.js");
require("../../app/packages/pcb-editing/pcb-draw.js");
const {closestSegments, segmentDistance} = WaffleGeometry;

assert.equal(WaffleRules.kit.closestSegments, closestSegments);
function expect(ends, d, pa, pb) {
  assert.equal(segmentDistance(...ends), d);
  assert.deepEqual(closestSegments(...ends), {d,pa,pb});
}
expect([[0,0],[4,0],[1,-2],[1,3]],0,[1,0],[1,0]);
expect([[0,0],[4,0],[4,-2],[4,0]],0,[4,0],[4,0]);
expect([[1,0],[3,0],[-2,0],[8,0]],0,[1,0],[1,0]);
expect([[3,0],[1,0],[-2,0],[8,0]],0,[3,0],[3,0]);
expect([[1,0],[3,0],[0,2],[4,2]],2,[1,0],[1,2]);
expect([[0,0],[4,0],[2,1],[2,2]],1,[2,0],[2,1]);
expect([[1,1],[1,1],[2,1],[2,1]],1,[1,1],[2,1]);
expect([[-0,-0],[-0,-0],[2,1],[2,1]],Math.hypot(2,1),[-0,-0],[2,1]);

const crossing = closestSegments([0,0],[1e-90,0],[5e-91,-1e-90],[5e-91,1e-90]);
assert.equal(crossing.d,0,"Signs detect crossings even when their products underflow");
assert.equal(crossing.pa,crossing.pb,"A strict crossing has a single shared witness");
assert.equal(segmentDistance([0,0],[1e-90,0],[5e-91,-1e-90],[5e-91,1e-90]),0);
const x = 1+5e-10;
expect([[0,0],[1,0],[x,-1],[x,1]],x-1,[1,0],[x,0]);
expect([[0,0],[0,0],[1e200,1e200],[1e200,1e200]],Math.hypot(1e200,1e200),[0,0],[1e200,1e200]);

// The witness gap and the scalar gap are one residual, so they are the same number. Here it is
// also the correctly rounded exact distance, which the constructed witness point misses by an ulp.
const a = [138.47507564350963,119.71270199865103], b = [79.72149373963475,113.79415467381477];
const p = [109.73562067374587,178.4291559830308];
const witness = closestSegments(a,b,p,p), scalar = segmentDistance(a,b,p,p);
assert.equal(witness.pb,p);
assert.equal(witness.d,scalar);
assert.equal(scalar,61.301281456374);
assert.equal(scalar,Waffle.nearSegment(p,a,b));

// Moving a layout by an exact offset leaves every difference of coordinates exact, so a gap
// measured at the clearance limit near the origin gives the same verdict on a board 4 m away.
const grid = 2 ** -20, offsets = [256, 1000.5, 4096, -3000.25];
let seed = 5;
const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const snap = v => Math.round(v / grid) * grid;
const {pointSegmentDistanceSquared, segmentDistanceSquared, pointSegmentDistance} = WaffleGeometry;
for (let k = 0; k < 400; k++) {
  const s0 = [snap(random() * 50), snap(random() * 50)], s1 = [snap(s0[0] + (random() - .5) * 20), snap(s0[1] + (random() - .5) * 20)];
  const t = random(), gap = 0.1 + Math.round(random() * 100) / 1000;
  const dx = s1[0] - s0[0], dy = s1[1] - s0[1], length = Math.hypot(dx, dy);
  const q = [snap(s0[0] + dx * t - dy / length * gap), snap(s0[1] + dy * t + dx / length * gap)];
  const clearance = pointSegmentDistance(q, s0, s1);
  const near = [q, [snap(q[0] + dx / length * 2), snap(q[1] + dy / length * 2)]];
  const limit = segmentDistanceSquared(...near[0], ...near[1], ...s0, ...s1);
  const measured = WafflePCBDraw.featureGap({pts:near}, {pts:[s0, s1]}).d;
  assert.equal(closestSegments(q, q, s0, s1).d, clearance);
  assert.equal(segmentDistance(q, q, s0, s1), clearance);
  for (const o of offsets) {
    const [A, B, Q1, Q2] = [s0, s1, q, near[1]].map(v => [v[0] + o, v[1] - o]);
    const at = `case ${k} at offset ${o} mm`;
    assert.equal(pointSegmentDistance(Q1, A, B), clearance, at);
    assert.equal(closestSegments(Q1, Q1, A, B).d, clearance, at);
    assert.equal(segmentDistance(Q1, Q1, A, B), clearance, at);
    assert.equal(pointSegmentDistanceSquared(...Q1, ...A, ...B), pointSegmentDistanceSquared(...q, ...s0, ...s1), at);
    assert.equal(segmentDistanceSquared(...Q1, ...Q2, ...A, ...B), limit, at);
    assert.equal(WafflePCBDraw.featureGap({pts:[Q1, Q2]}, {pts:[A, B]}).d, measured, at);
  }
}

// A point on an axis-parallel track, here or 4 m away, is at 0 exactly: a T-junction touches.
for (let k = 0; k < 2000; k++) {
  const o = [0, 4096.3, -3000.7][k % 3], x0 = o + random() * 50, y0 = o + random() * 50, run = 0.1 + random() * 30;
  const flip = k % 2 === 1, along = x0 + random() * run;
  const [A, B, Q1] = flip ? [[y0, x0], [y0, x0 + run], [y0, along]] : [[x0, y0], [x0 + run, y0], [along, y0]];
  if (!(along > x0 && along < x0 + run)) continue;
  const at = `on-axis case ${k}`, stub = flip ? [Q1[0] + 1, Q1[1]] : [Q1[0], Q1[1] + 1];
  assert.equal(pointSegmentDistance(Q1, A, B), 0, at);
  assert.equal(pointSegmentDistanceSquared(...Q1, ...A, ...B), 0, at);
  assert.equal(segmentDistanceSquared(...Q1, ...stub, ...A, ...B), 0, at);
  assert.equal(closestSegments(Q1, stub, A, B).d, 0, at);
}
// A NaN gap does not replace a measured one.
assert.equal(closestSegments([0,5],[NaN,5],[0,0],[10,0]).d, 5);
// Nor does a number replace a NaN gap met first.
assert.equal(closestSegments([NaN,5],[0,5],[0,0],[10,0]).d, NaN);

const P = [[1,0],[3,0]], Q = [[0,2],[4,2]];
assert.deepEqual(WafflePCBDraw.featureGap({pts:P},{pts:Q}),{d:2,pa:[1,0],pb:[1,2]});
const nearest = closestSegments(...P,...Q);
assert.equal(closestSegments([7,0],[9,0],[7,2],[9,2],nearest),nearest,"Equal gaps keep the earlier edge pair");
assert.equal(closestSegments(...P,[0,4],[4,4],nearest),nearest);
assert.deepEqual(closestSegments(...P,[0,1],[4,1],nearest),{d:1,pa:[1,0],pb:[1,1]});
assert.equal(closestSegments([0,0],[2,2],[2,0],[0,2],crossing),crossing);
const kit = WaffleRules.kit;
assert.deepEqual(kit.gap(kit.feature({},P,0),kit.feature({},Q,0)),{d:2,at:[1,1]});

const c0 = [0,0], c1 = [2,0], c2 = [2,2], c3 = [0,2];
const triangles = [[c0,c1,c2],[c2,c3,c0]];
const strictConvex = points => points.every((v,i) =>
  WaffleGeometry.orient(v,points[(i+1)%points.length],points[(i+2)%points.length]) > 0);
assert.deepEqual(Waffle.mergeConvex(triangles,strictConvex),[[c0,c1,c2,c3]]);
assert.deepEqual(Waffle.mergeConvex(Waffle.clone(triangles),strictConvex),triangles,"Equal coordinates do not establish shared vertices");
const distant = Array.from({length:8},(_,i) => [[10+i,0],[10+i+.5,0],[10+i,1]]);
const beyond = [triangles[0],...distant,triangles[1]];
assert.deepEqual(Waffle.mergeConvex(beyond,strictConvex),beyond,"Only the eight most recent pieces are considered");

console.log("Segment witnesses, scalar gaps, PCB Measure, DRC and convex merge contracts passed.");

// closestEnd: the same answer on numbers. Which end is closest (p, q, r, s; 5 a crossing; 0 none nearer than asked).
const {closestEnd, nearest: found} = WaffleGeometry;
assert.equal(closestEnd(0,0,4,0, 1,-2,1,3, Infinity),5);
assert.deepEqual([...found],[0,1,0]);
assert.equal(closestEnd(1,0,3,0, 0,2,4,2, Infinity),1);
assert.deepEqual([...found],[2,1,2]);
assert.equal(closestEnd(0,0,4,0, 2,1,2,2, Infinity),3);
assert.deepEqual([...found],[1,2,0]);
assert.equal(closestEnd(0,0,4,0, 2,1,2,2, 1),0,"no nearer than what is known");
assert.equal(closestEnd(0,0,4,0, 2,1,2,2, 1.1),3);
