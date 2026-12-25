"use strict";
// The key of a solve's input (polygon-pour.js areaInputs) against the arcs of that solve. A kept shape names
// its arcs by their numbers in the solve's table, and its words never change; the table is made again at every
// refill. So a key remembered with the shape would stand for arcs it no longer has: each solve makes it again.
// Here the same kept shapes go through tables that give their numbers other arcs, the same arcs under the same
// numbers, and more arcs after them, and their groups are those of shapes no solve has seen.
// Run: node tests/pcb/pour-area-input-keys.cjs
const assert = require("node:assert/strict");
for (const f of ["model", "spatial", "pcb-appearance", "pcb-pours", "rules", "board-shape", "polygon-pour"])
  require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const I = WafflePolygonPour._internal, C = I.core;

const page = new Int16Array(4096), boxes = new Float64Array(4);let at = 0;
const keep = ({x, tags, cls = 2, sign = 1}) => {
  const words = C.packKept(Int32Array.of(x, 0, x + 50, 0, x + 50, 50, x, 50), tags && Int32Array.from(tags)), o = at;
  page.set(words, o); at += words.length;
  return new C.KeptShape(page, o, 8, cls, sign, !!tags, boxes, 0);
};
// Two on one arc each, one on both, one on none; the first again; and it with another class, sign and place.
const list = [{x: 0, tags: [0, -1, 0, -1]}, {x: 0, tags: [1, -1, 1, -1]}, {x: 90, tags: [0, 1, 1, 0]}, {x: 180, tags: null},
  {x: 0, tags: [0, -1, 0, -1]}, {x: 0, tags: [0, -1, 0, -1], cls: 3}, {x: 0, tags: [0, -1, 0, -1], sign: -1}, {x: 0, tags: [-1, 0, -1, 0]}];
const kept = list.map(keep), a = [10, 20, 5], b = [30, 40, 6], c = [50, 60, 7];
const read = (shapes, ...arcs) => { const i = I.areaInputs({shapes}, Float64Array.from(arcs.flat())); return {inputs: i, keys: i.records.map(q => [...i.groups].find(([, g]) => g.includes(q))[0])}; };
const seen = [];
for (const [label, ...arcs] of [["first", a, b], ["the same table", a, b], ["arcs after them", a, b, c], ["the numbers changed about", b, a], ["another arc under one number", a, c],
  ["another radius", a, [30, 40, 6.5]], ["both numbers one circle", a, a], ["the first table again", a, b]]) {
  const now = read(kept, ...arcs), fresh = read(list.map(keep), ...arcs);
  assert.deepEqual(now.keys, fresh.keys, label + ": the keys of shapes not seen before");
  assert.equal(now.keys[0], now.keys[4], label + ": equal shapes have one key");
  assert.equal(now.keys[0] === now.keys[1], label === "both numbers one circle", label + ": two arcs are two inputs");
  assert.equal(new Set([0, 2, 3, 5, 6, 7].map(k => now.keys[k])).size, 6, label + ": ring, class, sign and place of the arcs");
  // Inputs under one key are the same input, in this solve and between it and the ones before.
  for (const old of seen) now.inputs.groups.forEach((g, key) => (old.groups.get(key) || []).forEach(q => assert.ok(I.areaSameInput(q, g[0], old.arcs, now.inputs.arcs), label + ": one key, one input")));
  seen.push(now.inputs);
}
const [first, , , about, other] = seen.map(i => i.records.map(q => [...i.groups].find(([, g]) => g.includes(q))[0]));
assert.deepEqual([about[0], about[1]], [first[1], first[0]], "with the numbers changed about each has the other's key");
assert.ok(other[0] === first[0] && other[1] !== first[1] && other[3] === first[3], "only a shape on the arc that changed has another key");
// What is remembered of a kept shape says nothing of any solve's arcs.
assert.deepEqual(Object.keys(kept[0].info).sort(), ["box", "h1", "h2", "tagged"]);
console.log("PASS pour-area-input-keys: a kept shape's key follows the arcs of each solve");
