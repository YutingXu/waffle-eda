"use strict";
// Census board (tests/support/census-board.cjs): covers every board item kind/group and resolved pad/via land geometry.
const {assert, eq, load} = require("../support/kernel-test.cjs"), {census, kinds, groups, offBoard} = require("../support/census-board.cjs");
const {project, board, partial} = census(), has = new Set(board.items.map(i => i.kind));
assert.ok(kinds().length > 20 && offBoard.every(k => kinds().includes(k)));
eq([kinds().filter(k => !has.has(k)), Object.keys(groups).filter(name => !board.items.some(groups[name]))], [offBoard, []]);
assert.ok(new Set(board.items.map(({id, x, y, ref, points, ...rest}) => JSON.stringify([rest, points?.length], (_, v) => v === undefined ? "undefined" : v))).size > board.items.length - 12);
const at = project.documents.indexOf(board), one = items => ({...project, documents: project.documents.with(at, {...board, items})});
Waffle.validate(structuredClone(one(board.items.filter(i => !partial.has(i.id)))));
for (const id of partial) assert.throws(() => Waffle.validate(structuredClone(one(board.items.filter(i => i.id === id)))));
for (const kind of offBoard) assert.throws(() => Waffle.validate(structuredClone(one([{id: "a", kind, x: 1, y: 1}]))));
load("viastack", "pcb-appearance");
const A = WafflePCBAppearance, L = WaffleResolvedLand, packed = WafflePackedBoard.make(1);
let lands = 0, none = 0;
for (const row of board.items.filter(i => i.kind === "pad" || i.kind === "via")) for (const layer of [null, "Top", "Inner 1", "Inner 2", "Bottom"]) {
  const whole = {...L.effective(row, layer)}, want = whole.holeOnly ? null : A.padGeometry(whole);
  for (const p of [row, packed.add(row)]) assert.deepEqual(L.geometry(p, layer), want, row.id + " on " + layer);
  if (want) lands++; else none++;
}
assert.ok(lands > 100 && none > 10);
console.log("census board: " + board.items.length + " rows of " + has.size + " kinds");
