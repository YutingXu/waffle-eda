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

function workerFactory() {
  const engine = WaffleFolderProjectEngine.create();
  return {run: (op, message, read, readBatch) => engine.run({op, ...message, read, readBatch}), close() {}};
}

function revisionFixture() {
  const fs = require("node:fs"), dir = path.join(__dirname, "../fixtures/format-2/revisions");
  const files = new Map(), manifest = "Revisions.waffle";
  for (const name of [manifest,"Board.wpcb","Schematic.wsch",...fs.readdirSync(path.join(dir,"assets")).map(x=>"assets/"+x)])
    files.set(name, new Uint8Array(fs.readFileSync(path.join(dir,name))));
  return {files,manifest};
}

async function firstRevisionRead() {
  const {files,manifest} = revisionFixture();
  const [a,b] = M.manifest(M.parse(files.get(manifest))).project.revisions;
  files.delete(M.assetPath(a.assets[0]));
  files.set(manifest, new TextEncoder().encode(text.decode(files.get(manifest)).replace(b.root,"0".repeat(32))));
  const storage = WaffleBrowserProject.create(manifest,files);
  const lazy = globalThis.WaffleLazy, prior = globalThis.WaffleRevisionStore, drafts = globalThis.WaffleFolderDrafts;
  let loads = 0;
  delete globalThis.WaffleRevisionStore;
  globalThis.WaffleLazy = {async need(name) {
    assert.equal(name,"WaffleRevisionStore");
    if (++loads === 1) throw Error("Module unavailable");
    return globalThis.WaffleRevisionStore = require(path.join(app,"kernel/model/revision-store.js"));
  }};
  let session, restore;
  globalThis.WaffleFolderDrafts = {bind(options) { restore = options.restore; }};
  try {
    session = await WaffleFolderProject.open({...storage,draftScope:"revision-test"},{host:storage.host,workerFactory,restoreDraft:({copy})=>copy});
    assert.equal(loads,0,"opening the project does not read frozen revisions");
    await assert.rejects(session.revisionStore(),/Module unavailable/);
    assert.equal(session.project.revisionStore,undefined,"failed load leaves verification retryable");
    await Promise.all([session.revisionStore(),session.revisionStore()]);
    assert.equal(loads,2,"concurrent readers share the retry");
    assert.match(session.project.revisionsUnavailable.find(r=>r.letter==="A").reason,/asset.*missing/);
    assert.match(session.project.revisionsUnavailable.find(r=>r.letter==="B").reason,/incomplete/);
    const copy = await restore({rows:[{id:"scratch",kind:"schematic",owner:{id:"scratch",kind:"schematic",items:[]}}],originals:[]},true);
    assert.deepEqual(copy.savedRevisions.map(r=>r.letter), ["A"], "a separate recovery copy retains only revisions with complete chunks");
  } finally {
    await session?.close();
    globalThis.WaffleFolderDrafts = drafts;
    globalThis.WaffleLazy = lazy;
    globalThis.WaffleRevisionStore = prior;
  }
}

async function renameAndReopen(files, manifest, check) {
  let saved;
  const storage = WaffleBrowserProject.create(manifest,files,{commit(_previous,next){ saved = new Map(next); }});
  const lazy = globalThis.WaffleLazy;
  globalThis.WaffleLazy = {async need(name) { assert.equal(name,"WaffleRevisionStore"); return WaffleRevisionStore; }};
  let session;
  try {
    session = await WaffleFolderProject.open(storage,{host:storage.host,workerFactory});
    const p = session.project, settings = M.manifest(M.parse(files.get(manifest))).project;
    session.record([{id:p.id,kind:"project",settings:{...settings,name:"Renamed"}}]);
    // A cold Save All reads packs inside its own write queue. The viewer waiting on
    // that save must not be the read the save itself waits for.
    assert.equal(p.revisionStore,undefined);
    const [result,store] = await Promise.all([session.save({all:true}),session.revisionStore()]);
    assert.equal(result.saved,true);
    check(p);
    for (const entry of p.revisions) assert.ok(WaffleRevisionStore.readSnapshot(store,entry.root).documents.length);
  } finally {
    await session?.close();
    globalThis.WaffleLazy = lazy;
  }
  // Reopen the desktop save with MCP, which resolves revision asset paths when projecting the project.
  require("../../mcp/folder-project.js");
  const data = name => Buffer.from(saved.get(name).bytes).toString("base64");
  const run = WaffleMCPFolder.run;
  let step = run({action:"start",full:true},data(manifest));
  while (step.request) step = run({action:"feed"},data(step.request.path));
  const reopened = JSON.parse(run({action:"project"})[1]);
  assert.equal(reopened.name,"Renamed");
  check(reopened);
  return text.decode(saved.get(manifest).bytes);
}

async function damagedAsset() {
  const {files,manifest} = revisionFixture();
  const damaged = text.decode(files.get(manifest)).replace('"byteLength":13,','');
  const row = damaged.split("\n").find(line=>line.includes('"letter":"A"'));
  files.set(manifest,new TextEncoder().encode(damaged));
  const saved = await renameAndReopen(files,manifest,p => {
    assert.deepEqual(p.revisionsUnavailable.map(x=>x.letter),["A"]);
    assert.deepEqual(p.revisions.map(x=>x.letter),["B"]);
  });
  assert.ok(saved.split("\n").includes(row),"preserve the damaged revision byte for byte");
}

async function savedDrafts() {
  const {files,manifest} = revisionFixture();
  const original = M.manifest(M.parse(files.get(manifest))).project;
  const drafts = text.decode(files.get(manifest)).replaceAll('"status":"released"', '"status":"draft"');
  files.set(manifest,new TextEncoder().encode(drafts));
  await renameAndReopen(files,manifest,p => {
    assert.equal(p.revision.letter,"C");
    assert.equal(p.revision.status,"draft");
    assert.deepEqual(p.revisions.map(r=>[r.id,r.letter,r.status,r.root]),
      original.revisions.map(r=>[r.id,r.letter,"draft",r.root]), "both saved drafts keep their own snapshots");
  });
}

async function main() {
  const project = Waffle.project("Snapshot save"), a = project.documents.find(row => row.kind === "pcb"), b = Waffle.sheet("pcb", "Second");
  project.documents.push(b);
  board(a, "First"); board(b, "Second");
  WaffleSignals.attach(project);
  for (const doc of [a, b]) P.apply(doc, defs, {project, reuse: false});
  const initial = M.fromEditor(project, {entryDocument: a.id});
  const storage = WaffleBrowserProject.create(initial.manifestPath, new Map(initial.files.map(m => [m.path, F.serialize(m.file)])));
  let barrier;
  const host = {...storage.host, async folderCommit(request) {
    if (barrier) { barrier.enter(); await barrier.release; }
    return storage.host.folderCommit(request);
  }};
  const session = await WaffleFolderProject.open(storage, {host, workerFactory});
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
    await firstRevisionRead();
    await damagedAsset();
    await savedDrafts();
    console.log("revision-snapshot-save: ok");
  } finally { await session.close(); }
}
require("../support/async-suite.cjs")(main);
