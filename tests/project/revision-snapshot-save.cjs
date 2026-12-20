"use strict";
// A revision's snapshot (the session's designFiles: a Save All planned, never written) is byte for byte what the save
// that follows writes, through the app's folder session and engine (fourth review of #577):
//  - a board whose pours were refilled after an edit (the save's copper certification, captureSavedCopper);
//  - a document and a library definition never saved, and a working revision never saved (new records' IDs are
//    allocated once, so the snapshot and the save agree, and two snapshots agree);
//  - a snapshot taken while a save is in flight (both correct).
// Run: node tests/project/revision-snapshot-save.cjs
if (!globalThis.process?.versions?.node) return;
const assert = require("node:assert/strict");
const path = require("node:path");
const app = path.join(__dirname, "../../app");
require("../support/native-cad.cjs");
require(path.join(app, "translator-worker-modules.js"));
const paths = require("../support/app-source-paths.cjs");
for (const name of WaffleTranslatorWorkerModules["polygon-pour"]) require(paths.appFileFrom(app, name));
for (const name of ["format-2-closure", "import-sidecars", "project-archive", "browser-project", "folder-project-engine", "folder-project"])
  require(paths.appFileFrom(app, name + ".js"));
const F = WaffleFormat2, M = WaffleFormat2Model, P = WafflePolygonPour, defs = new Map();
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const text = new TextDecoder();

function board(doc, name) {
  doc.name = name;
  doc.outline = rect(0, 0, 92, 40);
  const pour = (suffix, net, pourIndex, ...bounds) => P.make(rect(...bounds), {
    id: name + "-" + suffix, net, layer: "Top", pourIndex, removeDeadCopper: false, connectStyle: "relief", reliefAirGap: .12, clearance: .23
  });
  doc.items = [{id: name + "-pad", kind: "pad", net: "GND", layer: "Top", shape: "rect", x: 41.7, y: 19, w: 2.6, h: 2.6},
    pour("early", "GND", 0, 2, 2, 42, 34), pour("direct", "SIG", 1, 15, 8, 58, 31)];
}

async function main() {
  const project = Waffle.project("Snapshot save"), a = project.documents.find(row => row.kind === "pcb"), b = Waffle.sheet("pcb", "Second");
  project.documents.push(b);
  board(a, "First"); board(b, "Second");
  WaffleSignals.attach(project);
  for (const doc of [a, b]) P.apply(doc, defs, {project, reuse: false});
  const initial = M.fromEditor(project, {entryDocument: a.id});
  const storage = WaffleBrowserProject.create(initial.manifestPath, new Map(initial.files.map(m => [m.path, F.serialize(m.file)])));
  const engine = WaffleFolderProjectEngine.create();
  let barrier;
  const host = {...storage.host, async folderCommit(request) {
    if (barrier) { barrier.enter(); await barrier.release; }
    return storage.host.folderCommit(request);
  }};
  const session = await WaffleFolderProject.open(storage, {host, workerFactory: () => ({
    run: (op, message, read, readBatch) => engine.run({op, ...message, read, readBatch}), close() {}
  })});
  const read = async list => {
    const {lease} = await host.folderReadLease({grant: storage.grant});
    try { return new Map((await host.folderRead({grant: storage.grant, lease, paths: list})).files.map(f => [f.path, f.bytes])); }
    finally { await host.folderRelease({grant: storage.grant, lease}); }
  };
  // The snapshot's files against the folder after the save: each member byte for byte, the manifest as a snapshot holds it.
  async function sameAsSaved(snap, label) {
    const disk = await read(snap.files.map(f => f.path));
    for (const f of snap.files) {
      let want = disk.get(f.path);
      assert.ok(want, label + ": " + f.path + " is in the folder");
      if (f.path === snap.manifestPath) want = F.serialize(M.designManifest(M.parse(want, {kind: "project"})));
      assert.equal(text.decode(f.bytes), text.decode(want), label + ": " + f.path + " is what the save wrote");
    }
  }
  function refill(doc, gap) {
    const early = doc.items.find(row => row.id === doc.name + "-early");
    early.reliefAirGap = gap;
    session.record([{id: doc.id, kind: "pcb", put: [JSON.stringify(early)]}]);
    P.apply(doc, defs, {project: session.project, derived: true, reuse: false});
    assert.deepEqual(P.stale(doc, defs, {project: session.project}), []);
  }
  try {
    // (A release reads the whole project first, as the app's Release does.)
    for (const doc of project.documents) await session.ensureDocument(doc.id, {purpose: "test"});
    const one = session.loadedDocument(a.id), two = session.loadedDocument(b.id);
    // ---- pours refilled after an edit: the snapshot carries the copper certification the save writes
    refill(one, .85);
    const pours = await session.designFiles();
    const certified = M.document(M.parse(pours.files.find(f => f.path === session.getDocumentRef(one.id).path).bytes), {name: one.name});
    assert.equal(certified.items.filter(row => row.copperBasis).length, 2, "the snapshot's pours are certified");
    assert.deepEqual(P.stale(certified, defs, {project: session.project}), [], "and current");
    assert.equal((await session.save({all: true})).saved, true);
    await sameAsSaved(pours, "pours");
    // ---- records never saved: a document, a library definition, the working revision
    const extra = {...Waffle.sheet("schematic", "Extra")};
    session.project.documents.push(extra);
    const def = {id: "snapshot-def", name: "Snapshot def", footprint: {name: "Snap", pads: [{name: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"}], shapes: []}};
    session.project.library.push(def);
    session.project.revision = {id: "rev-working", letter: "A", status: "draft", date: "2026-12-20"};
    const {documents, library, blobs, revisionStore, revisionAssets, ...settings} = session.project; void documents; void library; void blobs; void revisionStore; void revisionAssets;
    session.record([{id: extra.id, kind: "schematic", owner: extra}, {id: def.id, kind: "library", owner: def},
      {id: session.project.id, kind: "project", settings: JSON.parse(JSON.stringify(settings))}]);
    const first = await session.designFiles(), again = await session.designFiles();
    assert.deepEqual(again.files.map(f => [f.path, text.decode(f.bytes)]), first.files.map(f => [f.path, text.decode(f.bytes)]), "two snapshots agree");
    assert.match(text.decode(first.files.find(f => f.path === first.manifestPath).bytes), /"key":"revision"/, "the snapshot holds the working revision");
    // ---- a snapshot while a save is in flight
    refill(two, .8);
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    barrier = {enter, release: new Promise(resolve => { release = resolve; })};
    const saving = session.save({all: true});
    await Promise.race([entered, saving.then(() => { throw Error("Expected the save to be writing."); })]);
    let during;
    try { during = await session.designFiles(); } finally { release(); barrier = null; }
    assert.equal((await saving).saved, true);
    await sameAsSaved(during, "a snapshot taken during the save");
    await sameAsSaved(await session.designFiles(), "a snapshot after it");
    for (const f of first.files.filter(f => /Extra|snapshot-def|\.waffle$/.test(f.path)))
      assert.equal(text.decode(during.files.find(g => g.path === f.path).bytes), text.decode(f.bytes), "the new records kept their IDs: " + f.path);
    console.log("revision-snapshot-save: ok");
  } finally { await session.close(); }
}
require("../support/async-suite.cjs")(main);
