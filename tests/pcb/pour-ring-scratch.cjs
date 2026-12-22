"use strict";
// A preparation writes the rings it hands on at once into one reused scratch (polygon-pour.js
// RING_SCRATCH: rounded and offsetRing with `into`). The scratch must give the ring, arc ids and
// arc table the plain arrays give, for every corner offsetRing makes (round, mitred, the three-point
// square corner of a sharp turn), for repeated, collinear and reversing vertices, and for rings
// longer than the scratch's first size (it grows while a ring is written), and for the short rings
// before and after it grows (their views are kept by length and must follow the longer buffer). A
// ring read from the scratch is a view the next write replaces: each caller copies it before it returns.
const assert = require("node:assert/strict");
for (const name of ["model", "parts", "spatial", "pcb-appearance", "pcb-pours", "board-shape", "polygon-pour"])
  require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
const I = WafflePolygonPour._internal, S = I.ringScratch;
let seed = 7; const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296; };
const same = (label, a, b) => {
  assert.equal(!a, !b, label + ": both or neither give a ring");
  if (!a) return;
  assert.deepEqual(Array.from(a), Array.from(b), label + ": ring");
  assert.deepEqual(a.av ? Array.from(a.av) : null, b.av ? Array.from(b.av) : null, label + ": arc ids");
};
// Random rings: stars with spikes (sharp turns), concave notches, repeated and collinear vertices,
// a point doubling back, and long circles.
function ring(kind) {
  const cx = rnd() * 50, cy = rnd() * 50, out = [];
  if (kind === "circle") { const m = 2500 + Math.floor(rnd() * 3000); for (let k = 0; k < m; k++) { const t = 2 * Math.PI * k / m; out.push(cx + 5 * Math.cos(t), cy + 5 * Math.sin(t)); } return out; }
  const m = 3 + Math.floor(rnd() * 14);
  for (let k = 0; k < m; k++) {
    const t = 2 * Math.PI * k / m, R = k % 2 ? .02 + rnd() * .8 : .5 + rnd() * 3;
    out.push(cx + R * Math.cos(t), cy + R * Math.sin(t));
    const r = rnd();
    if (r < .15) out.push(cx + R * Math.cos(t), cy + R * Math.sin(t));
    else if (r < .25) out.push(cx + 1.6 * R * Math.cos(t), cy + 1.6 * R * Math.sin(t), cx + R * Math.cos(t), cy + R * Math.sin(t));
    else if (r < .32 && k) out.push((out[out.length - 2] + out[out.length - 4]) / 2, (out[out.length - 1] + out[out.length - 3]) / 2);
  }
  return out;
}
let rings = 0, longest = 0;
for (let k = 0; k < 400; k++) {
  const flat = ring(k % 40 === 39 ? "circle" : "star"), d = [.05, .2, .5, 1.3][k % 4], tol = [.0127, .005, .001][k % 3];
  for (const withArcs of [false, true]) {
    const plainSink = withArcs ? [] : null, scratchSink = withArcs ? [] : null;
    const plain = I.offsetRing(flat, d, tol, plainSink), scratch = I.offsetRing(flat, d, tol, scratchSink, S);
    same("offsetRing " + k, scratch, plain);
    assert.deepEqual(scratchSink, plainSink, "offsetRing " + k + ": arc table");
    if (plain) { rings++; longest = Math.max(longest, plain.length); }
  }
}
// rounded: points, segments (track runs, zero-length too) and polygons (pad cores), outer and inner.
for (let k = 0; k < 400; k++) {
  const x = rnd() * 50, y = rnd() * 50, n = [1, 2, 2, 3, 4, 6][k % 6];
  const core = n === 1 ? [[x, y]] : n === 2 ? (k % 5 ? [[x, y], [x + rnd() * 3 - 1.5, y + rnd() * 3 - 1.5]] : [[x, y], [x, y]]) :
    Array.from({length: n}, (_, j) => [x + Math.cos(2 * Math.PI * j / n) * (1 + rnd()), y + Math.sin(2 * Math.PI * j / n) * (1 + rnd())]);
  if (k % 7 === 0 && n > 2) core.reverse();
  const r = [0, .1, .45, 2][k % 4], tol = [.0127, .001][k % 2];
  for (const mode of ["outer", "inner"]) for (const withArcs of [false, true]) {
    const plainSink = withArcs ? [] : null, scratchSink = withArcs ? [] : null;
    same("rounded " + k + " " + mode, I.rounded(core, r, tol, mode, scratchSink, S), I.rounded(core, r, tol, mode, plainSink));
    assert.deepEqual(scratchSink, plainSink, "rounded " + k + ": arc table");
  }
}
assert.ok(longest > 8192, "rings longer than the scratch's first size were written (" + longest + " words)");
// The contract: a scratch ring is replaced by the next write.
const a = I.rounded([[0, 0]], 1, .01, "outer", null, S), first = Array.from(a);
I.rounded([[5, 5]], 1, .01, "outer", null, S);
assert.notDeepEqual(Array.from(a), first, "a scratch ring is a view the next write replaces: callers copy it");
console.log("pour-ring-scratch: " + rings + " offset rings and 3,200 rounded rings equal the plain arrays (longest " + longest + " words)");
