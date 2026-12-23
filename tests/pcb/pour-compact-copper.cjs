"use strict";
// Poured copper is held packed (pcb-pours.js packRun): the whole numbers of the solver's grid, which give the stored
// doubles again bit for bit, in under half the bytes. Copper off that grid keeps its bytes. What is read from it
// (decoded rings, the coordinates a later pour clears) is made for its reader and let go.
const assert = require("node:assert/strict");
require("node:v8").setFlagsFromString("--expose-gc");
const gc = require("node:vm").runInNewContext("gc");
// Every list of doubles the modules make, as long as something holds it.
const made = [], Doubles = Float64Array;
globalThis.Float64Array = class Float64Array extends Doubles { constructor(...a) { super(...a); if (this.length > 5) made.push(new WeakRef(this)); } static get [Symbol.species]() { return Doubles; } };
const timers = [], real = globalThis.setTimeout, realNow = Date.now;
let clock = 1e6;
Date.now = () => clock; globalThis.setTimeout = fn => { timers.push(fn); return {unref() {}}; };
for (const f of ["model", "parts", "spatial", "board-shape", "stackup", "pcb-pours", "pcb-appearance", "net-intent", "signals", "query", "rules",
  "project-rules", "viastack", "polygon-pour", "undo-store"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const C = WafflePCBPours, P = WafflePolygonPour, I = P._internal, A = Waffle, unit = .00000254;
let seed = 11;
const r = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const runsOf = region => C.copperRuns(C.copperOf(region)), held = region => runsOf(region).reduce((n, run) => n + run.bytes.length, 0);
const LIMIT = 1.6e7;
// Rings of 3 to 70 vertices (each side of a block's end) from a few microns to the whole of the grid.
// (with sides of 2^16 and 2^24 less one and exactly, where a number takes a byte more).
const ringsIn = () => [Int32Array.of(-LIMIT, -LIMIT, LIMIT, -LIMIT, LIMIT, LIMIT, 0, 1234567, -LIMIT, LIMIT),
  ...[65535, 65536, 16777215, 16777216].flatMap(d => [Int32Array.of(7, 9, 7 + d, 9, 8, 10), Int32Array.of(7, 9, 7, 9 + d, 8, 10)]), ...Array.from({length: 1500}, (_, k) => {
  const n = 3 + k % 68, R = 10 ** (1 + r() * 6), x = (r() - .5) * LIMIT, y = (r() - .5) * LIMIT;
  return Int32Array.from({length: 2 * n}, (_, i) => i & 1 ? y + R * Math.sin(i - 1) : x + R * Math.cos(i));
})];
const stored = (ring, {S, ox, oy}) => Array.from(ring, (v, i) => v / S + (i & 1 ? oy : ox));
const FRAMES = [{S: 1e5, ox: 12.345, oy: -7.89}, {S: 1e5, ox: 0, oy: -0}, {S: 1e5, ox: .1 + .2, oy: -1 / 3}, {S: 43210.123, ox: 155.5, oy: 3}];
const last = [];
for (const frame of FRAMES) {
  const rings = ringsIn(), region = C.regionLike([], rings, "Top", "A", {arcs: [3, 0, 2, 1.5, 2.5]}, frame), runs = runsOf(region);
  const plain = C.region(rings.map(ring => stored(ring, frame)), "Top", "A");
  assert.ok(runs.length > 10 && runs.every(run => run.frame), "copper on the grid is packed");
  assert.ok(held(region) < .5 * C.copperOf(region).bytes);
  assert.equal(C.copperOf(region).size, held(region) + 40, "its size is what it holds");
  assert.ok(region.data === plain.data, "its text is the one of the same doubles stored as they are");
  assert.equal(C.dataLength(region), plain.data.length);
  const rows = C.contours(region), same = C.contours(plain);
  assert.ok(rows.length === same.length && rows.every((xy, k) => xy.every((v, i) => Object.is(v, same[k][i]))), "and so are its decoded rings");
  const at = C.storedRings(region), Q = new Doubles(200), E = new Doubles(4);
  same.forEach((xy, z) => {
    const n = xy.length / 2; assert.equal(at.ring(z, Q), n); assert.deepEqual([...Q.subarray(0, 2 * n + 2)], [...xy, xy[0], xy[1]]);
    for (let i = 0; i < n; i++) { at.edge(at.start[z] + i, E); const j = (i + 1) % n; assert.deepEqual([...E], [xy[2 * i], xy[2 * i + 1], xy[2 * j], xy[2 * j + 1]]); }
  });
  // To a worker as it is held, to a recovery draft as its stored bytes; both give the copper back.
  const sent = structuredClone(runs.map(C.runMessage)), drafts = runs.map(C.runRecord), ids = sent.map(run => run.id);
  assert.ok(sent.reduce((n, run) => n + run.bytes.length, 0) === held(region));
  assert.ok(drafts.every(run => !("frame" in run)) && C.copperText(drafts) === plain.data);
  const back = C.fromRuns(C.fieldsOf(region), ids.map(id => "x" + id), new Map(sent.map(run => ["x" + run.id, run])));
  assert.ok(C.copperOf(back) === C.copperOf(region), "the same copper is one object again");
  // The same rings from a caller that knows no grid, or another, are the same runs, whichever came first.
  const [k0, k1] = [rings.map(ring => stored(ring, frame)), rings.slice(0, 700).map(ring => stored(ring, frame).map(v => v + 1))];
  assert.ok(C.copperOf(C.regionLike([], k0, "Top", "A", {arcs: [3, 0, 2, 1.5, 2.5]})) === C.copperOf(region));
  const first = C.regionLike([], k1, "Top", "A"), then = C.regionLike([], k1, "Top", "A", {}, {S: 1, ox: 0, oy: 0});
  assert.ok(runsOf(first).every(run => !run.frame) && C.copperOf(then) === C.copperOf(first), "copper off the grid keeps its bytes");
  assert.equal(held(first), C.copperOf(first).bytes);
  assert.ok(C.regionLike([region], rings, "Top", "A", {arcs: [3, 0, 2, 1.5, 2.5]}, frame) === region, "a pour's own copper again is its region");
  last.push(region, first);
}
{
  // One coordinate a hair off the grid: the run it is in keeps its bytes, the others are packed.
  const frame = FRAMES[0], rings = ringsIn().map(ring => Array.from(ring)); rings[900][3] += 1e-6;
  const region = C.regionLike([], rings, "Top", "B", {}, frame);
  assert.equal(runsOf(region).filter(run => !run.frame).length, 1);
  assert.ok(region.data === C.region(rings.map(ring => stored(ring, frame)), "Top", "B").data);
  // (an x coordinate as well as a y: each half of the check keeps its run's bytes)
  const both = ringsIn().map(ring => Array.from(ring)); both[900][3] += 1e-6; both[20][2] += 1e-6;
  const two = C.regionLike([], both, "Top", "B", {}, frame);
  assert.equal(runsOf(two).filter(run => !run.frame).length, 2);
  assert.ok(two.data === C.region(both.map(ring => stored(ring, frame)), "Top", "B").data);
  const zero = [[-0, -0, 5, 0, 5, 5]], signed = C.regionLike([], zero, "Top", "B", {}, {S: 1, ox: -0, oy: -0});
  assert.ok(!runsOf(signed)[0].frame && signed.data === C.region(zero, "Top", "B").data, "a zero keeps its sign");
}

// ---- a board with a pour that clears the copper of an earlier one
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const project = A.project("Compact"), doc = project.documents.find(d => d.kind === "pcb"), defs = new Map();
const pour = (id, points, settings) => Object.assign(P.make(points, {layer: "Top", ...settings}), {id});
doc.outline = rect(0, 0, 80, 40);
doc.items = [pour("p", rect(10, 8, 50, 32), {net: "GND", removeDeadCopper: false}), pour("q", rect(1, 1, 79, 39), {net: "VCC", pourIndex: 1, removeDeadCopper: false})];
for (let k = 0; k < 200; k++) doc.items.push({id: "v" + k, kind: "via", layer: "Multi", net: "S" + k % 7, x: 2 + k % 25 * 3, y: 2 + Math.floor(k / 25) * 4.5, diameter: .8, drill: .3});
doc.items.push({id: "wide", kind: "via", layer: "Multi", net: "S1", x: 20, y: 20, diameter: 7, drill: .3});   // q pours inside the hole p leaves round it
doc.pcbDrawing = {annotations: {}};
const area = {sessions: new Map(), dirtyBoxes: null, changedItems: null};
const refill = () => { const result = P.repourAll(doc, defs, {project, reuse: false, area}); P.apply(doc, defs, {project, result}); return result; };
const exact = label => { const full = P.repourAll(doc, defs, {project, reuse: false}); assert.equal(JSON.stringify(doc.pcbDrawing.pours), JSON.stringify(full.regions), label + ": the copper equals a full repour"); };
const change = (ids, boxes) => { area.changedItems = new Set(ids); area.dirtyBoxes = boxes; };
const alive = list => list.filter(w => w.deref()).length;
const tick = () => new Promise(done => setImmediate(done)), collect = async () => { for (let k = 0; k < 3; k++) { await tick(); gc(); } };
const pass = () => { clock += 5000; while (timers.length) timers.shift()(); };
// The lists of doubles that are the coordinates of a region's first ring.
const ringLists = region => {
  const at = C.storedRings(region), xy = new Doubles(2 * at.start[1]), n = at.ring(0, xy);
  return made.filter(w => { const a = w.deref(); return a && a.length === 2 * n && a[0] === xy[0] && a[1] === xy[1]; });
};

require("../support/async-suite.cjs")(async () => {
  try {
    refill(); exact("first");
    const outer = doc.pcbDrawing.pours.find(x => x.polygon === "p");
    const box = I.itemBox(doc.items.find(i => i.id === "v99"), defs);
    doc.items.find(i => i.id === "v99").x += .3; change(["v99"], [box, I.itemBox(doc.items.find(i => i.id === "v99"), defs)]);
    let stats = refill().stats.polygons.q.preparedOffsets; exact("a via moved");
    assert.ok(stats.reused > 0);
    const now = doc.pcbDrawing.pours.find(x => x.polygon === "p"), lists = ringLists(now);
    pass(); await collect();
    assert.ok(lists.length > 0, "the ring was read");
    assert.equal(alive(lists), 0, "nothing holds the coordinates a later pour cleared, nor a decoded ring");
    assert.ok(outer && runsOf(now).every(run => run.frame));
    // Its offsets stand all the same.
    change([], []); const q = area.sessions.get("q"); q.last = null; q.prepared = null;
    stats = refill().stats.polygons.q.preparedOffsets; exact("refilled again");
    assert.ok(stats.rebuilt === 0 && stats.reused > 0, "every offset of the earlier copper is kept: " + JSON.stringify(stats));

    // Earlier copper this session did not pour (a session let go, or another thread's): read from its runs, and its
    // offsets are kept by them, not by the decoded rings.
    const copy = structuredClone(doc.pcbDrawing.pours.map(x => ({f: C.fieldsOf(x), runs: runsOf(x).map(C.runMessage)})));
    doc.pcbDrawing.pours = copy.map(({f, runs}) => C.fromRuns(f, runs.map(x => x.id), new Map(runs.map(x => [x.id, x]))));
    const p = doc.items[0], w = doc.items.find(i => i.id === "v24"), only = () => { P.apply(doc, defs, {project, result: P.repourAll(doc, defs, {project, reuse: false, area, only: ["q"]})}); };
    area.sessions.clear(); change([], []); only(); exact("from runs");
    pass(); await collect();
    const at = I.itemBox(w, defs); w.y += .2; change(["v24"], [at, I.itemBox(w, defs)]);
    const again = P.repourAll(doc, defs, {project, reuse: false, area, only: ["q"]}); P.apply(doc, defs, {project, result: again}); exact("from runs, a via moved");
    assert.ok(again.stats.polygons.q.preparedOffsets.rebuilt === 0, "the rings were let go, their offsets not: " + JSON.stringify(again.stats.polygons.q.preparedOffsets));

    // The earlier pour moved whole: the same integer rings, about another centre.
    doc.items = doc.items.filter(i => i.kind !== "via"); area.sessions.clear(); change(null, null); area.changedItems = null; refill(); exact("no vias");
    const was = I.itemBox(p, defs); p.points = p.points.map(([x, y]) => [x + 7, y + 1]); change(["p"], [was, I.itemBox(p, defs)]); refill(); exact("the earlier pour moved");
  } finally { Date.now = realNow; globalThis.setTimeout = real; }
  console.log("PASS pour-compact-copper: packed copper reads back bit for bit, and nothing holds what was read from it");
});
