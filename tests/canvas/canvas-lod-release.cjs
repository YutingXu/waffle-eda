"use strict";
// The batched board paths (canvas-board-batches.js) are dropped while the GPU draws the board, and
// made again when the 2D canvas next draws them. On a board of thousands of objects, at three zoom
// levels and after an edit: the batched frame after a release draws exactly what it drew before,
// the released chunks hold no path, and the batched layer order is the same.
// Run: node tests/canvas/canvas-lod-release.cjs
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["model", "parts", "spatial", "pcb-appearance", "stackup", "viastack", "pcb-edit", "pcb-pours", "board-shape",
  "path-record", "canvas", "canvas-board-batches", "pcb-net-labels", "pdf", "print"]) require(appFile(name + ".js"));
require("../pcb/dense-board.js");

const {d: doc, defs} = makeWaffleBenchmarkBoard(60);
const rec = WafflePDF.recorder(900, 700), view = WaffleCanvas.create(rec.canvas), I = view.internals();
const frame = scale => {
  rec.list.length = 0;
  view.restoreCamera({cx: 60, cy: 45, scale, referenceScale: scale});
  I.lodForce = true;
  view.render(doc, defs, {layer: "Top", noReuse: true, grid: false, origin: false, showUnrouted: false});
  assert.equal(I.lodUsed, true, "the frame is batched");
  return JSON.stringify(rec.list);
};
const paths = () => { let n = 0; for (const ch of I.cache.lod.chunks.values()) for (const L of ch.layers.values()) for (const cat in L) for (const e of L[cat].values()) if (e.path || e.simple) n++; return n; };
let checked = 0;
for (const step of ["first", "after an edit"]) {
  if (step === "after an edit") { const v = doc.items.find(i => i.kind === "via"); v.x += .5; WaffleCanvas.edited(false); }
  for (const scale of [2, 6, 20]) {
    const before = frame(scale), layers = [...I.cache.lod.layers];
    assert.ok(paths() > 0, "the batched frame holds paths");
    I.releaseBatches();
    assert.equal(paths(), 0, "released chunks hold no path");
    assert.deepEqual([...I.cache.lod.layers], layers, "the batched layers keep their order");
    assert.equal(frame(scale), before, `${step}, at ${scale} px/mm: the frame after a release draws the same`);
    checked++;
  }
}
console.log(`PASS released board batches draw the same when drawn again (${checked} frames, ${doc.items.length} objects, ${I.cache.lod.chunks.size} chunks)`);
