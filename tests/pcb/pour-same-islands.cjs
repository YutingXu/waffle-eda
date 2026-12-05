"use strict";
// A solution's rings come from the engine as views of one copy of its output (engine/bridge.js), and
// a refill keeps a few rings of a solution while dropping the rest (polygon-pour.js sameIslands: an
// unchanged island is the previous island, an unchanged ring of a changed island the previous array).
// What it keeps of the new solution must then own its bytes, or one changed ring would hold the
// whole solution's buffer for as long as it stands.
//   engine     the engine's solution: every ring and tag array a view of one buffer, the content the
//              JS core's (which gives each ring its own buffer)
//   kept       an unchanged island comes back as the previous object; of a changed island, the
//              unchanged rings are the previous arrays and the changed ones own their buffers; an
//              island new altogether owns its buffers; nothing returned reads the solution's buffer
//   own        a solution whose rings own their buffers comes back as it is where nothing matched
//   transfer   the worker sources name each buffer once when they post a solution
const assert = require("node:assert/strict");
const paths = require("../support/app-source-paths.cjs");
for (const f of ["model", "parts", "sch-objects", "hierarchy", "board-shape", "stackup", "query", "viastack", "rooms", "component-classes", "pcb-pours", "polygon-pour", "rules"])
  require(paths.appFile(f + ".js"));
require("./dense-board.js");
require("../../app/engine-core.js");
const A = Waffle, PP = WafflePolygonPour, I = PP._internal, core = I.core;

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
const ringsOf = islands => islands.flatMap(i => [i, ...i.holes]);
const viewOf = (data, from, to) => data.subarray(from, to);
// Islands as views of one buffer: each [ring, tags, links, holes: [[ring, tags]...]] of plain lists.
function packed(spec) {
  const words = [];
  const put = list => { const from = words.length; for (const v of list) words.push(v); return [from, words.length]; };
  const spans = spec.map(([ring, tags, links, holes]) => ({ring: put(ring), tags: put(tags), links, holes: holes.map(([r, t]) => ({ring: put(r), tags: put(t)}))}));
  const data = Int32Array.from([0, ...words, 0]), at = ([a, b]) => viewOf(data, a + 1, b + 1);
  return {data, islands: spans.map(s => ({ring: at(s.ring), tags: at(s.tags), links: s.links.slice(), holes: s.holes.map(h => ({ring: at(h.ring), tags: at(h.tags)}))}))};
}
const square = (x, y, s) => [x, y, x + s, y, x + s, y + s, x, y + s], none = [-1, -1, -1, -1];
const spec = () => [
  [square(0, 0, 100), none, [0], [[square(10, 10, 5), none], [square(30, 30, 5), none], [square(60, 60, 5), [-1, 3, -1, -1]]]],
  [square(200, 0, 50), none, [], []],
  [square(400, 0, 80), none, [1, 2], [[square(410, 10, 9), none]]],
];

if (WaffleEngine.available) test("engine: a solution's rings are views of one buffer, with the JS core's content", () => {
  const {d, defs} = makeWaffleBenchmarkBoard(12), p = A.project("P");
  p.documents = [d]; p.library = [...defs.values()];
  let k = 0;
  for (const i of d.items) { if (i.kind === "part") i.pinNets = {"1": "N" + (k % 5), "2": "GND"}; else if (i.kind !== "track") i.net = k % 7 ? "N" + (k % 5) : "GND"; k++; }
  const pour = PP.make(d.outline, {layer: "Top", net: "GND", pourIndex: 0, removeDeadCopper: false});
  d.items.push(pour);
  const task = I.prepare(d, defs, pour, {project: p}).task, solved = WaffleEngine.pourSolve(task);
  assert.ok(solved && solved.islands.length, "the engine solved the task");
  const all = ringsOf(solved.islands), buffer = all[0].ring.buffer;
  assert.ok(all.length > 20, "a solution with many rings: " + all.length);
  for (const r of all) assert.ok(r.ring.buffer === buffer && r.tags.buffer === buffer, "every ring and tag array is a view of the one buffer");
  for (const i of solved.islands) assert.ok(Array.isArray(i.links), "links are a list");
  // The JS core, without the engine, for the same task.
  const engine = globalThis.WaffleEngine; globalThis.WaffleEngine = undefined;
  let plain; try { plain = core.solve(task); } finally { globalThis.WaffleEngine = engine; }
  const flat = s => core.canonical({islands: s.islands.slice()}).islands.map(i => [Array.from(i.ring), Array.from(i.tags), i.links, i.holes.map(h => [Array.from(h.ring), Array.from(h.tags)])]);
  assert.deepEqual(flat(solved), flat(plain), "the same islands as the JS core gives");
  for (const r of ringsOf(plain.islands)) assert.equal(r.ring.byteLength, r.ring.buffer.byteLength, "the JS core gives each ring its own buffer");
});

test("kept: what stays of a partly changed solution owns its bytes", () => {
  const before = packed(spec()), previous = I.sameIslands(before.islands, null);
  assert.equal(previous, before.islands, "nothing to compare with: the list as it is");
  // The next solution: island 0 with one hole moved, island 1 unchanged, island 2 gone, a new island.
  const next = spec();
  next[0][3][1] = [square(31, 30, 5), none];
  next[2] = [square(600, 0, 40), none, [3], [[square(605, 5, 4), none]]];
  const now = packed(next), out = I.sameIslands(now.islands, previous);
  assert.equal(out.length, 3);
  assert.equal(out[1], previous[1], "an unchanged island is the previous object");
  assert.notEqual(out[0], previous[0], "a changed island is a new record");
  assert.equal(out[0].ring, previous[0].ring, "its unchanged outer ring is the previous array");
  assert.equal(out[0].tags, previous[0].tags);
  assert.equal(out[0].holes[0].ring, previous[0].holes[0].ring, "an unchanged hole is the previous array");
  assert.equal(out[0].holes[2].tags, previous[0].holes[2].tags, "with its tags");
  assert.deepEqual(Array.from(out[0].holes[1].ring), square(31, 30, 5), "the changed hole has the new content");
  assert.deepEqual(Array.from(out[2].ring), square(600, 0, 40), "the new island has its content");
  assert.deepEqual(out[2].links, [3]);
  for (const r of ringsOf(out)) for (const a of [r.ring, r.tags]) assert.notEqual(a.buffer, now.data.buffer, "nothing returned reads the new solution's buffer");
  for (const a of [out[0].holes[1].ring, out[0].holes[1].tags, out[2].ring, out[2].tags, out[2].holes[0].ring]) assert.equal(a.byteLength, a.buffer.byteLength, "a kept new ring owns its buffer");
  // Given again, the result is the previous list's objects throughout.
  const again = packed(next), same = I.sameIslands(again.islands, out);
  same.forEach((isl, k) => assert.equal(isl, out[k], "the same solution again is the previous islands"));
});

test("own: rings that own their buffers come back as they are where nothing matched", () => {
  const lone = list => list.map(([ring, tags, links, holes]) => ({ring: Int32Array.from(ring), tags: Int32Array.from(tags), links, holes: holes.map(([r, t]) => ({ring: Int32Array.from(r), tags: Int32Array.from(t)}))}));
  const previous = lone(spec()), next = spec();
  next[1] = [square(900, 900, 7), none, [], []];
  const now = lone(next), out = I.sameIslands(now, previous);
  assert.equal(out[0], previous[0]);
  assert.equal(out[1], now[1], "a new island of its own arrays is the island given");
  assert.equal(out[2], previous[2]);
});

test("transfer: the worker sources name each buffer once", () => {
  const source = I.stickySolveSource(), at = source.lastIndexOf("const bufs=");
  assert.ok(at > 0, "the solve worker source has bufs");
  const bufs = new Function(source.slice(at, source.indexOf("\n", at)) + "return bufs;")();
  const shared = packed(spec()), list = bufs({islands: shared.islands});
  assert.deepEqual(list, [shared.data.buffer], "one buffer for a solution of views");
  if (typeof structuredClone === "function") structuredClone({islands: shared.islands}, {transfer: list});
  const lone = spec().map(([ring, tags, links, holes]) => ({ring: Int32Array.from(ring), tags: Int32Array.from(tags), links, holes: holes.map(([r, t]) => ({ring: Int32Array.from(r), tags: Int32Array.from(t)}))}));
  assert.equal(bufs({islands: lone}).length, 2 * ringsOf(lone).length, "a buffer for each array where each owns one");
});

console.log(passed + " pour-same-islands tests passed");
