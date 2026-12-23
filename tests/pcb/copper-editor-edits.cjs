"use strict";
// The editor's own edits (Delete, Shelve, Undo, Redo) and the copper of the pour they take away.
const assert = require("node:assert/strict");
const {setup} = require("../integration/integration.cjs");

require("../support/async-suite.cjs")(async () => {
  await setup({demo: false});
  await WaffleLazy.need(["WafflePCBEdit", "WafflePolygonPour", "WafflePourManager", "WaffleFabOutputs"]);
  const A = Waffle, H = WaffleNavHost, P = WafflePolygonPour, rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
  P.live.setMode("manual");
  const project = A.project("Copper"), board = project.documents.find(d => d.kind === "pcb");
  board.outline = rect(0, 0, 60, 40);
  board.items = [["a", 2], ["b", 30]].map(([id, x], pourIndex) => ({...P.make(rect(x, 2, x + 18, 18), {net: "GND", layer: "Top", pourIndex, removeDeadCopper: false}), id}));
  P.apply(board, new Map(project.library.map(d => [d.id, d])), {project});
  await H.replaceProject(project, {force: true, dirty: false});
  await H.selectDocument(board.id);
  const stored = () => JSON.stringify([H.doc().pcbDrawing, H.doc().sourcePourSignature, H.doc().items.map(i => i.copperBasis)]);
  const owners = () => (H.doc().pcbDrawing.pours || []).map(r => r.polygon);
  const film = () => (WaffleFabOutputs.build(H.project(), board.id, {date: new Date(0)}).files.find(f => /\.gtl$/i.test(f.name)).content.match(/G36\*/g) || []).length;
  const was = stored();
  assert.equal(film(), 2);
  for (const [name, edit] of [
    ["Delete", () => { H.select(["a"]); H.act("delete"); }],
    // As the Pours panel shelves (pour-manager-ui.js change): the edit names the pour and nothing else.
    ["Shelve", () => { const touched = []; H.edit(() => WafflePourManager.shelve(H.doc(), ["a"], true, touched), undefined, () => [{doc: H.doc(), items: touched}]); }]]) {
    await edit();
    assert.deepEqual(owners(), ["b"], name + " takes the copper along");
    assert.equal(film(), 1, name + " in the film");
    const after = stored();
    await H.act("undo");
    assert.equal(stored(), was, "Undo " + name);
    assert.equal(film(), 2, "Undo " + name + " in the film");
    await H.act("redo");
    assert.equal(stored(), after, "Redo " + name);
    assert.equal(film(), 1, "Redo " + name + " in the film");
    await H.act("undo");
  }
  console.log("copper editor edits: Delete and Shelve, each with Undo and Redo");
});
