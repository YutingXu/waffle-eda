"use strict";
// The editor's own edits (Delete, Shelve, a drag, Undo, Redo) and the copper of the pour they take away, the moves that
// leave a pour out of date, and a picture of the selection, which holds no copper that is not selected.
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

  // A move on a coarse grid is seen: four moves of 1 or 2 mm of a vertical track, a filled region and a cutout. The move
  // writes the new points into the same object, and the coordinates often differ in their high bits alone.
  {
    const canvas = document.getElementById("canvas"), copy = v => JSON.parse(JSON.stringify(v)), item = () => H.doc().items.find(i => i.id === "o");
    const send = (type, p, more) => {
      const [clientX, clientY] = H.view().worldToScreen(p), e = new window.Event(type, {bubbles: true, cancelable: true});
      canvas.dispatchEvent(Object.assign(e, {button: 0, pointerId: 1, clientX, clientY, ...more}));
    };
    const shapes = {
      track: x => ({kind: "track", layer: "Top", net: "S", width: .25, points: [[x, 0], [x, 6]]}),
      fill: x => ({kind: "track", layer: "Top", net: "S", width: 0, closed: true, fill: true, points: rect(x, 0, x + 2, 6)}),
      cutout: x => ({kind: "polygon", cutout: true, layer: "Top", points: rect(x, 0, x + 2, 6)})};
    const mac = /Mac/.test(globalThis.navigator?.platform || ""), scripts = WaffleAPI.create(H, {extension: {id: "s", permissions: WaffleAPI.SCRIPT_PERMISSIONS}}).api;
    const moves = {
      // Alt takes the whole object along, where a drag would slide the segment.
      drag: (x, dx, inside) => { if (inside) x += 1; send("pointerdown", [x, 3]); send("pointermove", [x + dx / 2, 3], {altKey: true}); send("pointermove", [x + dx, 3], {altKey: true}); send("pointerup", [x + dx, 3]); },
      nudge: (x, dx) => { const e = new window.Event("keydown", {bubbles: true, cancelable: true}), key = dx < 0 ? "ArrowLeft" : "ArrowRight";
        canvas.dispatchEvent(Object.assign(e, {key, code: key, [mac ? "metaKey" : "ctrlKey"]: true})); },
      align: (x, dx) => { H.select(["o", "ref"]); return H.act(dx < 0 ? "align-left" : "align-right"); },
      script: (x, dx) => scripts.transaction("Move", t => t.move("o", dx, 0))};
    // Copper poured from nothing on a copy of the board, whose rows nothing was kept for.
    const fresh = () => { const p = copy(H.project()), d = p.documents.find(d => d.id === H.doc().id), defs = new Map(p.library.map(d => [d.id, d]));
      const stale = P.stale(d, defs, {project: p}).length > 0; P.apply(d, defs, {project: p, reuse: false}); return {stale, film: top(p, d)}; };
    const top = (p, d) => WaffleFabOutputs.build(p, d.id, {date: new Date(0)}).files.find(f => /\.gtl$/i.test(f.name)).content;
    const load = async (shape, x, to) => {
      const project = A.project("Moves"), board = project.documents.find(d => d.kind === "pcb");
      board.grid = Math.abs(to - x); board.outline = rect(-40, -30, 40, 30);
      board.items = [{...P.make(rect(-38, -28, 38, 28), {net: "GND", layer: "Top", removeDeadCopper: false}), id: "p"}, {...shapes[shape](x), id: "o"}, {...shapes[shape](to), id: "ref", points: shapes[shape](to).points.map(([x, y]) => [x, y - 18])}];
      P.apply(board, new Map(project.library.map(d => [d.id, d])), {project});
      await H.replaceProject(project, {force: true, dirty: false});
      await H.selectDocument(board.id);
      H.view().fit(H.doc(), H.defs(), "board"); H.redraw(); H.select(["o"]);
      assert.deepEqual(P.stale(H.doc(), H.defs(), {project: H.project()}), []);
    };
    const missed = [], check = what => {
      const {stale, film} = fresh(), said = P.stale(H.doc(), H.defs(), {project: H.project()}).length > 0;
      if (said !== stale || top(H.project(), H.doc()) !== film) missed.push(what);
    };
    // (x to -x is left out: the stored signature itself reads that move as none.)
    for (const shape in shapes) for (const move in moves) for (const [x, dx] of [[-4, 1], [-2, 1], [4, -1], [2, 2]]) {
      if (shape === "cutout" && move === "drag") continue; // a press inside a cutout can pick the pour
      const what = move + " of a " + shape + " from " + x + " to " + (x + dx);
      await load(shape, x, x + dx);
      await moves[move](x, dx, shape !== "track");
      assert.deepEqual(item().points, shapes[shape](x + dx).points, what);
      check(what);
      await H.act("undo"); check("Undo: " + what);
      assert.deepEqual(P.stale(H.doc(), H.defs(), {project: H.project()}), [], "Undo: " + what);
      await H.act("redo"); check("Redo: " + what);
    }
    assert.deepEqual(missed, []);

    // With live pours on, the pour is filled again after the move.
    await load("track", 4, 3);
    P.live.setMode("live");
    H.select(["o"]); moves.drag(4, -1);
    for (let k = 0; k < 2000 && (k < 5 || P.live.busy); k++) await new Promise(done => setTimeout(done, 2));
    P.live.setMode("manual");
    const live = copy(H.doc()), rings = d => WaffleCopper.regions(d).map(r => P.rings(r).map(q => Array.from(q)));
    P.apply(live, H.defs(), {project: H.project(), reuse: false});
    assert.deepEqual(rings(H.doc()), rings(live), "live pours follow the move");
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
  console.log("copper editor edits: Delete, Shelve and moves, each with Undo and Redo; a picture of the selection");
});
