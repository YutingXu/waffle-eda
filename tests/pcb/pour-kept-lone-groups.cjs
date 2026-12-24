"use strict";
// A kept group of one shape is a small number instead of its boundary records (polygon-pour.js PourCore
// loneCode): each solve makes the records again from the shape. Every step here solves a task through a
// kept cache twice, and both give the records (word for word, in order), the islands and the counts of a
// solve with nothing kept. The groups: rings of either direction and sign, with and without arc tags,
// copper in the hole of an obstacle, shapes with no boundary of the copper on them; in the ordinary split
// and in the snap round, which a ring that crosses itself brings for every group, and back. A group
// whose records are not its ring's edges keeps them, and so does one that says the snap round is needed,
// and every new kind of metrics once the table of them is full.
// Run: ATRIUM_ENGINE=wasm node tests/pcb/pour-kept-lone-groups.cjs
const assert = require("node:assert/strict");
const mode = globalThis.ATRIUM_ENGINE ?? process.env.ATRIUM_ENGINE;
require("../../app/engine-core.js");
const engine = WaffleEngine;
if (mode === "wasm") assert.ok(engine.available, "Rust/WebAssembly kernels: " + engine.failure);
for (const f of ["model", "spatial", "pcb-appearance", "pcb-pours", "rules", "board-shape", "polygon-pour"])
  require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
if (!engine.available) { console.log("pour-kept-lone-groups: the Rust/WebAssembly kernels are not loaded; nothing is kept"); return; }
const core = WafflePolygonPour._internal.core;
let seed = 0x10E;
const r = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const int = n => Math.floor(r() * n);
const disc = (cls, cx, cy, rad, n, {sign = 1, back = false, tags = null} = {}) => {
  const at = Array.from({length: n}, (_, i) => 2 * Math.PI * (back ? n - i : i) / n);
  return {cls, sign, tags, ring: Int32Array.from(at.flatMap(a => [Math.round(cx + rad * Math.cos(a)), Math.round(cy + rad * Math.sin(a))]))};
};
const tagsOf = n => Int32Array.from({length: n}, () => r() < .3 ? -1 : int(40));

// A solve through `kept` (none: by groups too, but by the shape objects, so no number is made): what it
// gives, the records it traces, and its engine calls. With `rays` set, each group solved has a ray count of its own.
let rays = 0;
function solve(shapes, kept) {
  const task = {shapes: shapes.map(s => ({...s, ring: s.ring.slice(), tags: s.tags && s.tags.slice()})), K: 6, hasBoard: false, anchors: [], removeDead: false, minArea: 0, minSize: 0};
  const {pourSolve} = engine; let rows = null, calls = 0, out;
  globalThis.WaffleEngine = Object.create(engine, {pourSolve: {value: (t, m, data) => { calls++; if (m === 3) rows = data.slice(); const res = pourSolve(t, m, data); if (rays && res && m < 3) res.metrics[4] = ++rays; return res; }}});
  // (packed, as a solve worker gets it)
  try { out = kept ? core.keptSolve(core.pack(task).task, kept, "p:1", {}) : core.solve(task, {previous: new WeakMap(), next: new WeakMap()}); } finally { globalThis.WaffleEngine = engine; }
  const {tSolve, ...stats} = out.stats;
  assert.ok(rows, "the task was solved by groups");
  return {rows, stats, calls, islands: out.islands, whole: pourSolve(task).islands};
}
const kept = new Map(), forms = {ordinary: new Set(), snap: new Set()};
const same = (a, b, label) => {
  assert.deepEqual(a.rows, b.rows, label + ": the records"); assert.deepEqual(a.islands, b.islands, label + ": the islands"); assert.deepEqual(a.stats, b.stats, label + ": the counts");
};
function step(label, shapes) {
  const cold = solve(shapes, null), first = solve(shapes, kept), again = solve(shapes, kept);
  assert.deepEqual(cold.islands, cold.whole, label + ": the islands of one sweep");
  same(first, cold, label); same(again, cold, label + ", again");
  // (and once a try whether a group of a few shapes needs the snap round)
  assert.ok(again.calls <= 2, label + ": only the trace runs when no group changed: " + again.calls + " calls");
  const map = kept.get("p:1"), lone = map.plan.groups.filter(g => g.indices.length === 1).map(g => map.get(g.key)), codes = lone.filter(e => typeof e === "number");
  for (const c of codes) { forms.ordinary.add(c & 3); forms.snap.add(c >>> 15 & 3); }
  return {codes: codes.length, lone: lone.length, multi: map.plan.groups.length - lone.length, entries: lone.filter(e => typeof e !== "number"), snap: cold.stats.passes === 13, calls: first.calls};
}

// Shapes far apart on a grid inside the outline, so that nearly each is a group of its own.
const N = 12, pitch = 3000, span = N * pitch;
const outline = {cls: 0, sign: 1, tags: tagsOf(4), ring: Int32Array.of(0, 0, span, 0, span, span, 0, span)};
const cells = [];
for (let i = 0; i < N * N; i++) {
  const x = i % N * pitch + pitch / 2, y = Math.floor(i / N) * pitch + pitch / 2, n = 3 + int(30), of = () => ({sign: r() < .5 ? 1 : -1, back: r() < .5, tags: r() < .6 ? tagsOf(n) : null});
  cells.push([disc(2 + int(2), x, y, 900 + int(200), n, of())]);
  // Inside it: the same class the other way round (a hole with copper in it), and one with nothing changing over it.
  if (i % 3 === 0) { const [o] = cells[i]; cells[i].push(disc(o.cls, x, y, 250, n, {sign: -o.sign, back: i % 2 > 0, tags: tagsOf(n)})); }
  if (i % 3 === 1) cells[i].push(disc(2, x, y, 200, n, of()));
}
const shapesOf = () => [outline, ...cells.flat()];

const plain = step("ordinary", shapesOf());
assert.ok(!plain.snap && plain.codes === plain.lone && plain.codes > 200 && plain.calls > plain.codes, "every group of one shape is a number: " + plain.codes + " of " + plain.lone);
assert.deepEqual([...forms.ordinary].sort(), [1, 2, 3], "none, as it is and turned round");
assert.deepEqual([...forms.snap], [0]);

// One shape moves: the others are found again.
cells[7] = cells[7].map(s => ({...s, ring: s.ring.map(v => v + 5)}));
assert.ok(step("one moved", shapesOf()).calls <= 1 + cells[7].length, "only the moved ones were solved");
// The same rings with other tags are other groups.
cells[8] = cells[8].map(s => ({...s, tags: tagsOf(s.ring.length / 2)}));
step("other tags", shapesOf());

// Groups whose records are not their ring's edges: a vertex given twice, and an edge walked there and back; a
// ring that ends on its first vertex, whose records are its other edges in order; and one that does that and whose notch
// also touches its own bottom edge, so that the records are as many as the edges but not the same.
const odds = [[0, 0, 500, 0, 500, 0, 500, 500, 900, 500, 500, 500, 0, 500], [0, 0, 500, 0, 500, 500, 0, 500, 0, 0], [0, 500, 0, 0, 600, 0, 600, 500, 400, 500, 300, 0, 200, 500, 0, 500]];
odds.forEach((ring, k) => { const at = 30 + k; cells[at] = [{cls: 2, sign: 1, tags: null, ring: Int32Array.from(ring.map((v, i) => v + (i % 2 ? Math.floor(at / N) : at % N) * pitch + 700))}]; });
const odd = step("rings with a vertex twice", shapesOf());
assert.equal(odd.codes, odd.lone - 3, "the three groups keep their records");
assert.deepEqual(odd.entries.map(e => e.ordinary.edges.length / 6).sort(), [4, 4, 8], "four records of seven edges, four of five, eight of eight");

// A ring that crosses itself where the split does not settle: every group goes through the snap round, and the
// ring's entry says so. (One in the copper, then one outside the outline, which has no records.)
const knots = [11 * pitch + 1000, -5000].map(o => ({cls: 2, sign: 1, tags: null, ring: Int32Array.from({length: 160}, () => o + int(90))})), corner = cells[N * N - 1];
for (const knot of knots) {
  cells[N * N - 1] = [knot];
  const s = step("snap round", shapesOf());
  assert.ok(s.snap && s.codes === s.lone - 1 - odds.length && s.entries.filter(e => e.natural).length === 1, "the ring says that the round is needed: " + s.codes + " numbers of " + s.lone);
}
assert.deepEqual([...forms.snap].sort(), [0, 1, 2, 3]);
cells[9] = cells[9].map(s => ({...s, ring: s.ring.map(v => v - 4)}));
assert.ok(step("one moved in the snap round", shapesOf()).snap);
// Without it the ordinary split serves again, and the round once more when it is back.
cells[N * N - 1] = corner;
const back = step("without the ring", shapesOf());
assert.ok(!back.snap && back.calls <= 3 + back.multi, "the ordinary splits are still known: " + back.calls + " calls");
cells[N * N - 1] = [knots[0]];
assert.ok(step("with it again", shapesOf()).snap);
// In another order the groups are the same ones.
cells.reverse();
assert.ok(step("another order", shapesOf()).calls < 5, "nothing is solved again");

// More kinds of metrics than a number has room for (8,191): the groups after them keep their records, in the
// ordinary split, and in the snap round the ones that were numbers too.
const M = 96, full = [{...outline, ring: outline.ring.map(v => v / span * M * 1000)}];
for (let i = 0; i < M * M; i++) { const x = i % M * 1000 + 200, y = Math.floor(i / M) * 1000 + 200; full.push({cls: 2, sign: 1, tags: null, ring: Int32Array.of(x, y, x + 600, y, x + 600, y + 600, x, y + 600)}); }
rays = 1;
for (const shapes of [full, [...full, knots[1]]]) {
  const cold = solve(shapes, null), first = solve(shapes, kept), again = solve(shapes, kept), entries = [...kept.get("p:1").values()], codes = entries.filter(e => typeof e === "number");
  same(again, first, "a full table"); assert.deepEqual(first.rows, cold.rows); assert.deepEqual(first.islands, cold.islands);
  assert.ok(again.calls <= 2, "every group was kept: " + again.calls + " calls");
  if (shapes === full) assert.ok(Math.max(...codes.map(c => c >>> 2)) === 8191 && codes.length > 8000 && entries.length > codes.length, codes.length + " numbers of " + entries.length);
  else assert.ok(first.stats.passes === 13 && !codes.length, "no number in the snap round: " + codes.length);
}
console.log("PASS pour-kept-lone-groups: " + plain.codes + " groups of one shape kept as numbers");
