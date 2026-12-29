"use strict";
// The copper of a pour that is deleted, shelved or made a cutout leaves the board with that edit, and comes back with
// Undo; copper without a pour (an import's artwork) stays, is cleared by other nets' pours, and is replaced only by the
// copper of a pour of its net that covers it. Each result is read from the films, the undo journal and a saved project.
const assert = require("node:assert/strict"), path = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["model", "parts", "spatial", "sch-objects", "hierarchy", "board-shape", "stackup", "impedance",
  "pcb-pours", "pcb-appearance", "altium-rules", "pcb-draw", "component-classes", "design-query-record",
  "query", "net-intent", "signals", "rules", "viastack", "polygon-pour", "pour-manager", "net-ties", "connectivity",
  "connectivity-live", "fab-outputs", "edit-summary", "undo-store", "board-edit", "edit-selection", "source-file", "format-2-codec", "format-2-upgrades", "format-2-units", "format-2-values", "link-record", "format-2-model"])
  require(appFile(name + ".js"));

const A = Waffle, P = WafflePolygonPour, Archive = WafflePCBPours, U = WaffleUndoStore, J = WaffleJournal, F = WaffleFabOutputs, M = WaffleFormat2Model;
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]], defs = new Map();
const pour = (id, net, pourIndex, box, more) => ({...P.make(rect(...box), {net, layer: "Top", pourIndex, removeDeadCopper: false, ...more}), id});
function design(items, regions = []) {
  const project = A.project("Copper"), doc = project.documents.find(d => d.kind === "pcb");
  project.documents = [doc];
  doc.outline = rect(0, 0, 60, 40);
  doc.items = items;
  if (regions.length) { doc.pcbDrawing = {annotations: {}, pours: regions}; Archive.storeSignature(doc, defs, project); }
  return {project, doc};
}
const owners = doc => (doc.pcbDrawing?.pours || []).map(r => r.polygon ?? "none");
const stored = doc => JSON.stringify([doc.pcbDrawing, doc.sourcePourSignature, doc.items.map(i => i.copperBasis)]);
// The regions of a Top film: G36 blocks of the Gerber the board's outputs hold.
const film = (doc, project) => {
  const top = F.build(project, doc.id, {date: new Date(0)}).files.find(f => /\.gtl$/i.test(f.name));
  return (top?.content.match(/G36\*/g) || []).length;
};
const nets = (doc, project) => P.outputCopper(doc, defs, {project}).regions.map(r => r.net + ":" + (r.polygon ?? "none"));
globalThis.ATRIUM_UNDO_VERIFY = "throw"; // a change that no hint named to the undo journal fails the edit
// One edit as the editor makes it (editor.js applyEdit): the change, which it names to the journal, and what settles
// after it, which names itself.
function edit(project, doc, change) {
  const history = [], future = [], before = U.mark(project), touched = change();
  WaffleBoardEdit.settle(doc, project, defs, {touched});
  U.checkpoint(history, future, before, "Edit");
  J.touch(project, touched);
  J.sync(project);
  const step = way => { U.jump(history, future, U.mark(J.root()), way); return J.root().documents.find(d => d.id === doc.id); };
  return {undo: () => step(-1), redo: () => step(1)};
}
// Saved as a folder project and opened again.
function reopen(project) {
  const {manifest, files} = M.fromEditor(project, {}), parse = f => M.parse(WaffleFormat2.serialize(f));
  const read = M.manifest(manifest), out = read.project, names = new Map(read.members.map(m => [m.id, m.name]));
  for (const {file} of files) if (file.header.kind === "pcb") out.documents.push(M.document(parse(file), {name: names.get(file.header.id)}));
  return {project: out, doc: out.documents[0]};
}

const cases = [];
const test = (name, run) => cases.push([name, run]);

for (const [name, change] of [
  ["deleted", (project, doc, item) => WaffleEditSelection.remove(project, doc, defs, [item]).touched],
  ["shelved", (project, doc, item) => { const items = []; WafflePourManager.shelve(doc, [item.id], true, items); return [{doc, items}]; }],
  ["made a cutout", (project, doc, item) => { item.cutout = true; return [{doc, items: [item]}]; }]])
  test("the copper of a pour that is " + name + " goes with the edit and comes back with Undo", () => {
    U.reset();
    const {project, doc} = design([pour("a", "GND", 0, [2, 2, 20, 18]), pour("b", "GND", 1, [30, 2, 50, 18])]);
    P.apply(doc, defs, {project});
    J.touch(project); J.sync(project);
    const was = stored(doc), kept = JSON.stringify(doc.pcbDrawing.pours.filter(r => r.polygon === "b"));
    assert.equal(film(doc, project), 2);
    const step = edit(project, doc, () => change(project, doc, doc.items[0]));
    assert.deepEqual(owners(doc), ["b"]);
    assert.equal(JSON.stringify(doc.pcbDrawing.pours), kept);
    assert.deepEqual(Object.keys(doc.pcbDrawing.pourSignatures), ["b"]);
    assert.deepEqual(doc.items.filter(i => i.copperBasis).map(i => i.id), ["b"], "nor is a basis of it kept");
    assert.deepEqual(P.stale(doc, defs, {project}), [], "the other pour's copper stands");
    assert.equal(film(doc, project), 1);
    const after = stored(doc);
    const undone = step.undo();
    assert.equal(stored(undone), was, "Undo restores the copper, its signatures and its basis");
    assert.equal(film(undone, J.root()), 2);
    const redone = step.redo();
    assert.equal(stored(redone), after);
    const back = reopen(J.root());
    assert.deepEqual(owners(back.doc), ["b"]);
    assert.equal(film(back.doc, back.project), 1);
    U.reset();
  });

test("a file that holds a deleted pour's copper never uses it", () => {
  const {project, doc} = design([pour("a", "GND", 0, [2, 2, 20, 18]), pour("b", "GND", 1, [30, 2, 50, 18])]);
  P.apply(doc, defs, {project});
  doc.items.shift();
  const old = reopen(project);
  assert.deepEqual(owners(old.doc), ["a", "b"], "the file holds the copper");
  assert.equal(film(old.doc, old.project), 1);
  assert.deepEqual(P.inspectCopper(old.doc, defs, {project: old.project}).regions.map(r => r.polygon), ["b"]);
  WaffleBoardEdit.settle(old.doc, old.project, defs);
  assert.deepEqual(owners(old.doc), ["b"], "the next edit drops it");
});

test("the objects are searched once for the owner of left copper, until one is added", () => {
  U.reset();
  const {project, doc} = design([pour("a", "GND", 0, [2, 2, 20, 18]), pour("b", "GND", 1, [30, 2, 50, 18])]);
  P.apply(doc, defs, {project});
  const [gone] = doc.items.splice(0, 1);
  for (let k = 0; k < 50; k++) doc.items.push({id: "t" + k, kind: "track", layer: "Bottom", net: "X", width: .2, points: [[1, k / 2 + 1], [9, k / 2 + 1]]});
  J.touch(project); J.sync(project);
  let reads = 0;
  const id = doc.items[40].id;
  Object.defineProperty(doc.items[40], "id", {configurable: true, enumerable: true, get() { reads++; return id; }});
  const read = () => WaffleCopper.regions(doc).map(r => r.polygon);
  assert.deepEqual(read(), ["b"]);
  assert.ok(reads > 0);
  reads = 0;
  assert.deepEqual(read(), ["b"]);
  assert.equal(reads, 0, "a second read searches nothing");
  doc.items[20] = gone;
  J.touch(project); J.sync(project);
  assert.deepEqual(read(), ["a", "b"], "the pour is back in a list of the same length");
  U.reset();
});

test("a part of a board has the copper of the whole board, and so has a board sent without its objects", () => {
  const {project, doc} = design([pour("a", "GND", 0, [2, 2, 20, 18], {layer: "Inner 2"}), pour("b", "GND", 1, [30, 2, 50, 18]), {id: "v", kind: "via", layer: "Multi", net: "X", x: 25, y: 5, diameter: .8, drill: .4}]);
  P.apply(doc, defs, {project});
  const near = [doc.items[2]], keys = WaffleStackup.copperLayers(doc, defs), {items, ...sent} = doc; void items;
  assert.ok(keys.includes("Inner 2"));
  for (const board of [doc, sent]) {
    const part = WaffleCopper.part(board, near);
    assert.equal(WaffleCopper.regions(part), doc.pcbDrawing.pours);
    assert.equal(WaffleCopper.regions(WaffleCopper.part(part, [])), doc.pcbDrawing.pours, "a part of a part too");
    assert.deepEqual(WaffleStackup.copperLayers(part, defs), keys);
  }
  doc.items.shift();
  assert.deepEqual(owners(doc), ["a", "b"]);
  assert.deepEqual(WaffleCopper.regions(WaffleCopper.part(doc, near)).map(r => r.polygon), ["b"], "left copper is left out of a part as well");
});

test("imported copper beside a pour of its net stays, on the board and in the films", () => {
  const art = Archive.region([rect(40, 5, 50, 15)], "Top", "GND");
  const {project, doc} = design([pour("a", "GND", 0, [2, 2, 20, 18])], [art]);
  assert.deepEqual(nets(doc, project), ["GND:none", "GND:a"], "the films hold it before the pour is filled");
  assert.equal(film(doc, project), 2);
  const r = P.apply(doc, defs, {project});
  assert.equal(r.droppedImported || 0, 0);
  assert.equal(doc.pcbDrawing.pours[0], art);
  assert.equal(P.inspectCopper(doc, defs, {project}).state, "current");
  assert.equal(P.outputCopper(doc, defs, {project}).imported.fresh, true, "a repour changes no object the import brought");
  doc.items.push({id: "t", kind: "track", layer: "Bottom", net: "X", width: .3, points: [[1, 30], [9, 30]]});
  assert.equal(P.inspectCopper(doc, defs, {project}).state, "current", "an edit elsewhere leaves artwork as it is");
  P.apply(doc, defs, {project});
  assert.deepEqual(owners(doc), ["none", "a"]);
  assert.equal(P.outputCopper(doc, defs, {project}).imported.fresh, false, "and the outputs still say that the board has changed since");
});

test("a pour of another net clears imported copper", () => {
  const art = Archive.region([rect(8, 6, 14, 12)], "Top", "VCC");
  const {project, doc} = design([pour("a", "GND", 0, [2, 2, 20, 18]), pour("far", "GND", 1, [30, 2, 50, 18])], [art]);
  P.apply(doc, defs, {project});
  const [kept, solid] = doc.pcbDrawing.pours;
  assert.equal(kept, art);
  const rings = r => Archive.contours(r).map(c => Array.from({length: c.length / 2}, (_, i) => [c[2 * i], c[2 * i + 1]]));
  assert.equal(P.intersection([rings(art)[0]], rings(solid)).length, 0, "no copper of the pour lies on it");
  assert.equal(rings(solid).length, 2, "the pour has a hole around it");
});

test("a stored fill that lies over imported copper reads stale, and no other pour does", () => {
  const items = () => [pour("a", "GND", 0, [2, 2, 20, 18]), pour("far", "GND", 1, [30, 2, 50, 18])];
  const {project, doc} = design(items());
  P.apply(doc, defs, {project});
  const solid = JSON.stringify(doc.pcbDrawing.pours.map(r => [r.polygon, r.data]));
  doc.pcbDrawing.pours.unshift(Archive.region([rect(8, 6, 14, 12)], "Top", "VCC"));
  const {project: q, doc: d} = reopen(project);
  assert.deepEqual(P.stale(d, defs, {project: q}), [d.items[0].id]);
  P.apply(d, defs, {project: q, only: P.stale(d, defs, {project: q})});
  assert.deepEqual(P.stale(d, defs, {project: q}), []);
  assert.notEqual(JSON.stringify(d.pcbDrawing.pours.filter(r => r.polygon).map(r => [r.polygon, r.data])), solid);
});

test("only the copper of a pour of its net that covers it replaces imported copper", () => {
  const inside = Archive.region([rect(8, 6, 14, 12)], "Top", "GND"), across = Archive.region([rect(18, 6, 26, 12)], "Top", "GND");
  const other = Archive.region([rect(8, 6, 14, 12)], "Bottom", "GND");
  const {project, doc} = design([pour("a", "GND", 0, [2, 2, 20, 18])], [inside, across, other]);
  const r = P.apply(doc, defs, {project});
  assert.equal(r.droppedImported, 1);
  assert.deepEqual(doc.pcbDrawing.pours.filter(x => x.polygon == null), [across, other]);
  assert.deepEqual(P.stale(doc, defs, {project}), []);
});

// Artwork of GND inside the outline of a GND pour whose copper does not cover it.
const track = (id, y) => ({id, kind: "track", layer: "Top", net: "SIG", width: .2, points: [[1, y], [29, y]]});
const cutout = box => ({id: "k", kind: "polygon", cutout: true, closed: true, layer: "Top", points: rect(...box)});
for (const [name, box, items] of [
  ["between two tracks where the pour has no room", [12, 9.9, 18, 10.1], [track("x", 9.7), track("y", 10.3)]],
  ["in a cutout of the pour", [8, 6, 14, 12], [cutout([7, 5, 15, 13])]],
  ["inside a pour that ends without copper", [8, 6, 14, 12], [cutout([-1, -1, 31, 21])]]])
  test("imported copper stays " + name, () => {
    const art = Archive.region([rect(...box)], "Top", "GND");
    const {project, doc} = design([pour("a", "GND", 0, [0, 0, 30, 20]), ...items], [art]);
    assert.ok(nets(doc, project).includes("GND:none"), "the films hold it");
    assert.equal(P.apply(doc, defs, {project}).droppedImported, 0);
    assert.equal(doc.pcbDrawing.pours[0], art);
    assert.equal(P.current(doc, defs, {project}), true);
  });

for (const [first, second] of [["VCC", "GND"], ["GND", "VCC"]])
  test("imported copper stays where a pour of another net clears it, and one repour is enough: " + first + " first", () => {
    const box = {VCC: [1, 1, 40, 30], GND: [2, 2, 20, 18]}, art = Archive.region([rect(8, 6, 14, 12)], "Top", "GND");
    const {project, doc} = design([pour("p", first, 0, box[first]), pour("q", second, 1, box[second])], [art]);
    assert.ok(nets(doc, project).includes("GND:none"), "the films hold it before the pours are filled");
    P.apply(doc, defs, {project});
    assert.deepEqual(P.stale(doc, defs, {project}), []);
    assert.equal(P.current(doc, defs, {project}), true, "one Repour All ends current");
    const once = JSON.stringify(doc.pcbDrawing.pours);
    P.apply(doc, defs, {project});
    assert.equal(JSON.stringify(doc.pcbDrawing.pours), once);
    assert.equal(doc.pcbDrawing.pours[0], art);
  });

test("a save that rounds the board leaves imported copper as fresh as it was", () => {
  const items = () => [pour("a", "GND", 0, [2, 2, 50, 38]), {id: "t", kind: "track", layer: "Bottom", net: "X", width: .3, points: [[1.12345678, 30], [9, 30]]}];
  const fresh = (doc, project) => P.outputCopper(doc, defs, {project}).imported.fresh;
  for (const moved of ["", "before the repour", "after it"]) {
    const {project, doc} = design(items(), [Archive.region([rect(30, 20, 34, 24)], "Top", "VCC")]);
    const move = when => { if (moved === when) doc.items[1].points[1][1] = 31; };
    move("before the repour");
    P.apply(doc, defs, {project});
    move("after it");
    assert.equal(fresh(doc, project), !moved);
    const back = reopen(project);
    assert.notEqual(back.doc.items.find(i => i.kind === "track").points[0][0], 1.12345678, "the file rounds the coordinate");
    assert.equal(fresh(back.doc, back.project), !moved);
  }
});

test("a refill on the live worker keeps imported copper", () => {
  const art = Archive.region([rect(8, 6, 14, 12)], "Top", "VCC");
  const {project, doc} = design([pour("a", "GND", 0, [2, 2, 20, 18])], [art]);
  P.apply(doc, defs, {project});
  const expected = JSON.parse(JSON.stringify(doc));
  doc.items.push({id: "v", kind: "via", layer: "Multi", net: "X", x: 5, y: 5, diameter: .8, drill: .4});
  expected.items = JSON.parse(JSON.stringify(doc.items));
  const run = P._internal.liveWorkerSteps(doc, defs, {project, known: new Set(["a"]), failed: {}});
  let r = run.next(), solved;
  while (!r.done) { solved = r.value?.task ? P._internal.core.solve(r.value.task) : undefined; r = run.next(solved); }
  assert.deepEqual(r.value.ids, ["a"], "the worker takes the board");
  P.apply(expected, defs, {project: {...project, documents: [expected]}});
  assert.equal(r.value.drawing.pours[0], art);
  assert.equal(JSON.stringify(r.value.drawing.pours), JSON.stringify(expected.pcbDrawing.pours));
  assert.deepEqual(r.value.drawing.pourSignatures, expected.pcbDrawing.pourSignatures);
});

// The worker that converts a design to a folder project loads the pour engine by itself: the stamp it writes is the
// one of the board as saved, whose coordinates are rounded to the file's grid and whose rules get ids.
test("a folder conversion keeps imported copper verified", async () => {
  if (!globalThis.process?.versions?.node) return; // Worker threads are unavailable in the JSC test shim.
  const {Worker} = require("node:worker_threads"), folder = path.dirname(appFile("folder-project-worker.js"));
  const worker = new Worker(require.resolve("../workers/import-worker.cjs"), {workerData: {folder, source: 'importScripts("folder-project-worker.js");'}});
  let sent = 0;
  const ask = (op, message) => new Promise((resolve, reject) => {
    const requestId = ++sent;
    worker.on("error", reject);
    worker.on("message", m => { if (m.requestId === requestId && m.ok !== undefined) m.ok ? resolve(m.result) : reject(Error(m.error)); });
    worker.postMessage({...message, op, requestId});
  });
  const {project, doc} = design([{id: "t", kind: "track", layer: "Top", net: "A", width: .2, points: [[9.12345678, 3], [9, 6]]}],
    [Archive.region([rect(20, 3, 30, 9)], "Top", "GND")]);
  assert.equal(Archive.matchesSignature(doc, defs, project), true);
  try {
    await ask("convert", {project, manifest: "Copper.waffle", entryDocument: doc.id});
    const {plan} = await ask("conversionPlan", {}), read = end => M.parse(new Uint8Array(Buffer.from(plan.find(f => f.path.endsWith(end)).data, "base64")));
    const back = M.manifest(read(".waffle")).project, board = M.document(read(".wpcb"), {name: doc.name});
    back.documents = [board];
    assert.notEqual(board.items[0].points[0][0], 9.12345678, "the file rounds the coordinate");
    assert.equal(P.inspectCopper(board, defs, {project: back}).imported.fresh, true);
  } finally { await worker.terminate(); }
});

require("../support/async-suite.cjs")(async () => {
  let failed = 0;
  for (const [name, run] of cases) {
    try { await run(); console.log("ok " + name); }
    catch (e) { failed++; console.log("FAIL " + name + "\n  " + String(e.stack || e).split("\n").slice(0, 12).join("\n  ")); }
  }
  if (failed) throw Error(failed + " of " + cases.length + " failed");
  console.log("copper writer: " + cases.length + " passed");
});
