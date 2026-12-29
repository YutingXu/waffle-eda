"use strict"; if (!globalThis.process?.versions?.node) return; const assert = require("node:assert/strict"), H = require("../support/project-test.cjs");
require("../support/native-cad.cjs"); H.loadWorkerGroup("polygon-pour");
H.loadApp("format-2-closure", "import-sidecars", "project-archive", "browser-project", "folder-project-engine", "folder-project");
const F = WaffleFormat2, M = WaffleFormat2Model, P = WafflePolygonPour, defs = new Map();
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]], packed = rs => rs.map(r => [r.polygon, r.layer, r.net, r.data, r.count, r.arcs || null]);
function board(doc, name) {
  doc.name = name; doc.outline = rect(0, 0, 92, 40);
  const pour = (s, net, pourIndex, ...b) => P.make(rect(...b),
    {id: name + "-" + s, net, layer: "Top", pourIndex, removeDeadCopper: false, connectStyle: "relief", reliefAirGap: .12, clearance: .23});
  doc.items = [{id: name + "-pad", kind: "pad", net: "GND", layer: "Top", shape: "rect", x: 41.7, y: 19, w: 2.6, h: 2.6},
    pour("early", "GND", 0, 2, 2, 42, 34), pour("direct", "SIG", 1, 15, 8, 58, 31), pour("independent", "ISOLATED", 2, 75, 4, 89, 33)];
}
async function main() {
  const project = Waffle.project("Native Save copper"), a = H.boardOf(project), b = Waffle.sheet("pcb", "Second");
  project.documents.push(b); board(a, "First"); board(b, "Second"); WaffleSignals.attach(project); for (const doc of [a, b]) P.apply(doc, defs, {project, reuse: false});
  const initial = M.fromEditor(project, {entryDocument: a.id}), byPath = new Map(initial.files.map(m => [m.path, m.file]));
  const aPath = M.manifest(initial.manifest).members.find(m => m.id === a.id).path, extension = {text: "Retain this native record field"};
  byPath.set(aPath, F.applyDelta(byPath.get(aPath), {put: [{...byPath.get(aPath).get("First-direct"), "x-qa": extension}]}).file);
  const storage = WaffleBrowserProject.create(initial.manifestPath, new Map([...byPath].map(([n, f]) => [n, F.serialize(f)]))); const commits = []; let barrier;
  const host = {...storage.host, async folderCommit(req) {
    commits.push(req.plan.map(r => r.path)); if (barrier) { barrier.enter(); await barrier.release; } return storage.host.folderCommit(req);
  }};
  const session = await H.openFolder(storage, {host});
  const bytes = async id => {
    const {lease} = await host.folderReadLease({grant: storage.grant});
    try { return (await host.folderRead({grant: storage.grant, lease, paths: [session.getDocumentRef(id).path]})).files[0].bytes; }
    finally { await host.folderRelease({grant: storage.grant, lease}); }
  };
  const edit = (doc, gap) => {
    const early = doc.items.find(r => r.id === doc.name + "-early"); early.reliefAirGap = gap; session.record([{id: doc.id, kind: "pcb", put: [JSON.stringify(early)]}]);
    P.apply(doc, defs, {project: session.project, derived: true, reuse: false}); assert.deepEqual(P.stale(doc, defs, {project: session.project}), []);
  };
  const checkSaved = (data, doc, gap, expected, stale = []) => {
    const file = M.parse(data), saved = M.document(file, {name: doc.name});
    assert.deepEqual([saved.items.find(r => r.id === doc.name + "-early").reliefAirGap, packed(saved.pcbDrawing.pours),
      P.stale(saved, defs, {project: session.project}), saved.items.filter(r => r.copperBasis).length], [gap, expected, stale, 3 - stale.length]);
    if (doc.id === a.id) assert.deepEqual(file.get("First-direct")["x-qa"], extension);
  };
  try {
    await session.ensureDocument(b.id, {purpose: "test"}); const one = session.loadedDocument(a.id), two = session.loadedDocument(b.id), oldTwo = await bytes(two.id);
    edit(one, .85); edit(two, .80); const first = packed(one.pcbDrawing.pours);
    let enter, release; const entered = new Promise(r => { enter = r; }); barrier = {enter, release: new Promise(r => { release = r; })}; const saving = session.save({documentId: one.id});
    await Promise.race([entered, saving.then(() => { throw Error("Expected an active PCB write."); })]); try { edit(one, .95); } finally { release(); barrier = null; }
    assert.equal((await saving).saved, true); checkSaved(await bytes(one.id), one, .85, first);
    assert.deepEqual([await bytes(two.id), commits[0].length, (await session.save({all: true})).saved], [oldTwo, 1, true]);
    const finalOne = await bytes(one.id), finalTwo = await bytes(two.id);
    checkSaved(finalOne, one, .95, packed(one.pcbDrawing.pours)); checkSaved(finalTwo, two, .80, packed(two.pcbDrawing.pours));
    assert.deepEqual([commits[1].length, (await session.save({all: true})).clean, commits.length, await bytes(one.id), await bytes(two.id)], [2, true, 2, finalOne, finalTwo]);
    const early = one.items.find(r => r.id === "First-early"), independent = one.items.find(r => r.id === "First-independent"); early.reliefAirGap = .28; independent.reliefAirGap = .75;
    session.record([{id: one.id, kind: "pcb", put: [JSON.stringify(early), JSON.stringify(independent)]}]);
    P.apply(one, defs, {project: session.project, only: ["First-early", "First-direct"], derived: true, reuse: false});
    const stale = ["First-independent"]; assert.deepEqual(P.stale(one, defs, {project: session.project}), stale);
    assert.notDeepEqual(packed(M.document(M.parse(finalOne)).pcbDrawing.pours).find(r => r[0] === "First-direct"), packed(one.pcbDrawing.pours).find(r => r[0] === "First-direct"));
    assert.equal((await session.save({documentId: one.id})).saved, true); checkSaved(await bytes(one.id), one, .28, packed(one.pcbDrawing.pours), stale);
    const pad = one.items.find(r => r.id === "First-pad"); pad.name = "Display only"; session.record([{id: one.id, kind: "pcb", put: [JSON.stringify(pad)]}]);
    await H.withGlobals({WafflePolygonPour: {...P, stale() { assert.fail("an unchanged accepted fill needs no rescan"); }}}, async () =>
      assert.equal((await session.save({documentId: one.id})).saved, true));
    checkSaved(await bytes(one.id), one, .28, packed(one.pcbDrawing.pours), stale);
    one.grid = .4; const {items, ...settings} = one; void items; session.record([{id: one.id, kind: "pcb", settings}]);
    assert.equal((await session.save({documentId: one.id})).saved, true);
    const afterSettings = await bytes(one.id); checkSaved(afterSettings, one, .28, packed(one.pcbDrawing.pours), stale);
    assert.deepEqual(WaffleCopper.unverified(M.document(M.parse(afterSettings)).pcbDrawing), stale);
    // #247 & #717: captureSavedCopper skips JSON.stringify on pours, isolates in-flight mutations, and ignores sub-nm bounds noise.
    one.items.push({id: "First-via-arc", kind: "via", net: "SIG", layer: "Multi", x: 20.25, y: 15.75, diameter: 1.6, drill: 0.8});
    session.record([{id: one.id, kind: "pcb", put: [JSON.stringify(one.items.at(-1))]}]);
    P.apply(one, defs, {project: session.project, derived: true, reuse: false});
    assert.ok(one.pcbDrawing.pours.some(r => r.arcs?.length >= 5), "repoured board carries true arcs");
    const snapExpected = packed(one.pcbDrawing.pours).map(row => row.map(x => Array.isArray(x) ? x.slice() : x));
    const pourDataStrings = new Set(one.pcbDrawing.pours.map(r => r.data)), origStringify = JSON.stringify; let stringifiedPours = false;
    JSON.stringify = function(v, ...rest) {
      if (v === one.pcbDrawing?.pours || (v && typeof v === "object" && (v.pours === one.pcbDrawing?.pours || pourDataStrings.has(v.data)))) stringifiedPours = true;
      return origStringify.call(this, v, ...rest);
    };
    let isoEnter, isoRelease, isoSaving; const isoEntered = new Promise(r => { isoEnter = r; });
    barrier = {enter: isoEnter, release: new Promise(r => { isoRelease = r; })};
    try {
      isoSaving = session.save({documentId: one.id});
      await Promise.race([isoEntered, isoSaving.then(() => { throw Error("Expected an active PCB write."); })]);
    } finally { JSON.stringify = origStringify; }
    assert.equal(stringifiedPours, false, "captureSavedCopper must not JSON.stringify pcbDrawing.pours (#247)");
    const savedRegions = one.pcbDrawing.pours, savedNet = savedRegions[0].net, savedBound0 = savedRegions[0].bounds?.[0];
    const arcRegion = savedRegions.find(r => r.arcs?.length), savedArc0 = arcRegion?.arcs?.[0];
    try {
      savedRegions[0].net = "MUTATED_IN_FLIGHT"; if (savedRegions[0].bounds) savedRegions[0].bounds[0] = -9999;
      if (arcRegion?.arcs) arcRegion.arcs[0] = 99999; savedRegions.push({...savedRegions[0], net: "EXTRA_IN_FLIGHT"});
      one.pcbDrawing.annotations = {...one.pcbDrawing.annotations, inFlight: "mutated"}; one.grid = 9.99;
    } finally { isoRelease(); barrier = null; }
    assert.equal((await isoSaving).saved, true);
    const isoSaved = M.document(M.parse(await bytes(one.id)), {name: one.name});
    assert.deepEqual(packed(isoSaved.pcbDrawing.pours), snapExpected, "in-flight mutations do not leak into saved copper");
    assert.deepEqual([isoSaved.grid, isoSaved.pcbDrawing.annotations?.inFlight], [0.4, undefined]);
    savedRegions.pop(); savedRegions[0].net = savedNet; if (savedRegions[0].bounds) savedRegions[0].bounds[0] = savedBound0 + 1e-10;
    if (arcRegion?.arcs) arcRegion.arcs[0] = savedArc0; delete one.pcbDrawing.annotations.inFlight; one.grid = 0.5;
    const {items: _items2, ...settings2} = one; void _items2; session.record([{id: one.id, kind: "pcb", settings: settings2}]);
    const beforeGridBytes = await bytes(one.id); assert.equal((await session.save({documentId: one.id})).saved, true);
    const beforeLines = new TextDecoder().decode(beforeGridBytes).trimEnd().split("\n");
    const changedLines = new TextDecoder().decode(await bytes(one.id)).trimEnd().split("\n").filter((l, i) => l !== beforeLines[i]);
    assert.equal(changedLines.length, 1); assert.equal(JSON.parse(changedLines[0]).kind, "documentSettings");
    one.pcbDrawing = {...one.pcbDrawing, pours: null, unverified: ["First-early"]}; one.grid = 0.6;
    const {items: _items3, ...settings3} = one; void _items3; session.record([{id: one.id, kind: "pcb", settings: settings3}]);
    assert.equal((await session.save({documentId: one.id})).saved, true);
    assert.equal(M.document(M.parse(await bytes(one.id)), {name: one.name}).pcbDrawing.pours, null);
    console.log("Native pour Save retains a coherent revision, writes only selected boards, and keeps quiet saves byte-identical.");
  } finally { await session.close(); }
}
require("../support/async-suite.cjs")(main);
