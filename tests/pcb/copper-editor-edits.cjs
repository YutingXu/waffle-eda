"use strict";
// The editor's own edits (Delete, Shelve, a drag, Undo, Redo) and the copper of the pour they take away, and a picture
// of the selection, which holds none that is not selected.
const assert = require("node:assert/strict");
const {setup} = require("../integration/integration.cjs"), {appFile} = require("../support/app-source-paths.cjs");

globalThis.ATRIUM_UNDO_VERIFY = "throw"; // a change that no hint named to the undo journal fails the edit

require("../support/async-suite.cjs")(async () => {
  const {window, document} = await setup({demo: false});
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

  // A drag on a board whose file still holds the copper of a shelved pour: the drop takes that copper along.
  {
    const project = A.project("Left"), board = project.documents.find(d => d.kind === "pcb"), t = {id: "t", kind: "track", layer: "Bottom", net: "", width: .3, points: [[5, 25], [25, 25]]};
    board.outline = rect(0, 0, 60, 40);
    board.items = [["a", 2], ["b", 30]].map(([id, x], pourIndex) => ({...P.make(rect(x, 2, x + 18, 18), {net: "GND", layer: "Top", pourIndex, removeDeadCopper: false}), id}));
    board.items.push(t);
    P.apply(board, new Map(project.library.map(d => [d.id, d])), {project});
    board.items[0].shelved = true;
    await H.replaceProject(project, {force: true, dirty: false});
    await H.selectDocument(board.id);
    H.view().fit(H.doc(), H.defs(), "board"); H.redraw();
    const send = (type, p) => {
      const [clientX, clientY] = H.view().worldToScreen(p), e = new window.Event(type, {bubbles: true, cancelable: true});
      document.getElementById("canvas").dispatchEvent(Object.assign(e, {button: 0, pointerId: 1, clientX, clientY}));
    };
    const track = () => JSON.stringify(H.doc().items.find(i => i.id === "t").points), was = stored(), at = track();
    assert.deepEqual(owners(), ["a", "b"]);
    send("pointerdown", [15, 25]); send("pointermove", [15, 27]); send("pointermove", [15, 28]); send("pointerup", [15, 28]);
    assert.notEqual(track(), at, "the track moved");
    assert.deepEqual(owners(), ["b"], "a drag takes left copper along");
    const after = stored();
    await H.act("undo");
    assert.equal(track(), at);
    assert.equal(stored(), was, "Undo of a drag");
    await H.act("redo");
    assert.equal(stored(), after, "Redo of a drag");
  }

  // Export Selection: a picture of one track holds no copper of the board's pours or of an import's artwork.
  const routes = {}, saved = globalThis.WaffleButter, observer = globalThis.ResizeObserver;
  globalThis.ResizeObserver = undefined; // the picture's surface is not an element, which a browser's refuses
  globalThis.WaffleButter = {...saved, register: (name, handlers) => { routes[name] = handlers; }};
  try { require(appFile("design-drop-service.js")); } finally { globalThis.WaffleButter = saved; }
  await WaffleLazy.need(["WafflePDF"]);
  for (const poured of [false, true]) {
    const project = A.project("Picture"), doc = project.documents.find(d => d.kind === "pcb"), defs = new Map(project.library.map(d => [d.id, d]));
    doc.outline = rect(0, 0, 60, 40);
    doc.items = [{id: "t", kind: "track", layer: "Bottom", net: "X", width: .3, points: [[5, 5], [25, 25]]}];
    doc.pcbDrawing = {annotations: {}, pours: [WafflePCBPours.region([rect(10, 6, 20, 12)], "Top", "GND")]};
    WafflePCBPours.storeSignature(doc, defs, project);
    if (poured) {
      doc.items.push({...P.make(rect(8, 14, 40, 30), {net: "VCC", layer: "Top", pourIndex: 0, removeDeadCopper: false}), id: "g"});
      P.apply(doc, defs, {project});
      assert.deepEqual(doc.pcbDrawing.pours.map(r => r.net), ["GND", "VCC"]);
    }
    const {file} = await routes.drop["export-selection"]({documentId: doc.id, objectIds: ["t"], format: "svg", width: 400}, {project, mode: "write"});
    assert.match(file.data, /<path [^>]*stroke-linecap="round"/, "the track");
    assert.doesNotMatch(file.data, /fill-rule="evenodd"|<text/, "copper that is not selected" + (poured ? ", beside a pour" : ""));
  }
  globalThis.ResizeObserver = observer;
  console.log("copper editor edits: Delete, Shelve and a drag, each with Undo and Redo; a picture of the selection");
});
