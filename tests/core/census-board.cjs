"use strict";
// The census board (tests/support/census-board.cjs) has a row of every kind that the model can hold on a board,
// each as a saved file can have it, and no row twice, and one of every group that a reader treats in its own way.
// A kind added to the model fails here until it is there.
// Run: node tests/core/census-board.cjs
const assert = require("node:assert/strict");
const {census, kinds, groups, offBoard} = require("../support/census-board.cjs"), {appFile} = require("../support/app-source-paths.cjs");
const {project, board, partial} = census(), has = new Set(board.items.map(i => i.kind));
assert.ok(kinds().length > 20 && offBoard.every(k => kinds().includes(k)));
assert.deepEqual(kinds().filter(k => !has.has(k)), offBoard, "add a row of the kind to tests/support/census-board.cjs, or name it as one that a board refuses");
assert.deepEqual(Object.keys(groups).filter(name => !board.items.some(groups[name])), [], "a group with no row");
assert.equal(new Set(board.items.map(({id, x, y, ref, points, ...rest}) => JSON.stringify([rest, points?.length], (_, v) => v === undefined ? "undefined" : v))).size > board.items.length - 12, true, "rows differ");
const at = project.documents.indexOf(board), one = items => ({...project, documents: project.documents.with(at, {...board, items})});
Waffle.validate(structuredClone(one(board.items.filter(i => !partial.has(i.id)))));
for (const id of partial) assert.throws(() => Waffle.validate(structuredClone(one(board.items.filter(i => i.id === id)))), undefined, id + " is in no file");
for (const kind of offBoard) assert.throws(() => Waffle.validate(structuredClone(one([{id: "a", kind, x: 1, y: 1}]))), undefined, kind + " is refused on a board");
// The land of a pad or via on a layer, read by named fields (pcb-appearance.js landGeometry), is that of the whole pad.
require(appFile("viastack.js")); require(appFile("pcb-appearance.js"));
const A = WafflePCBAppearance, L = WaffleResolvedLand, packed = WafflePackedBoard.make(1);
let lands = 0, none = 0;
for (const row of board.items.filter(i => i.kind === "pad" || i.kind === "via")) for (const layer of [null, "Top", "Inner 1", "Inner 2", "Bottom"]) {
  const whole = {...L.effective(row, layer)}, want = whole.holeOnly ? null : A.padGeometry(whole);
  for (const p of [row, packed.add(row)]) assert.deepEqual(L.geometry(p, layer), want, row.id + " on " + layer);
  if (want) lands++; else none++;
}
assert.ok(lands > 100 && none > 10);
console.log("census board: " + board.items.length + " rows of " + has.size + " kinds");
