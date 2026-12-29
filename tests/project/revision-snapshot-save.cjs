"use strict";
// Revision snapshots (session.designFiles) match saved bytes for refilled pours, unsaved records,
// and in-flight saves; lazy revision store loading, damaged assets, and saved drafts.
if (!globalThis.process?.versions?.node) return; const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const {loadApp, loadWorkerGroup, encode, decode, engineWorker, openFolder, projectFiles, withGlobals, boardOf, settingsOf} = require("../support/project-test.cjs");
require("../support/native-cad.cjs"); loadWorkerGroup("polygon-pour");
loadApp("format-2-closure", "import-sidecars", "project-archive", "browser-project", "folder-project-engine", "folder-project");
const F = WaffleFormat2, M = WaffleFormat2Model, P = WafflePolygonPour, defs = new Map(); const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
function board(doc, name) {
  doc.name = name; doc.outline = rect(0, 0, 92, 40);
  const pour = (sfx, net, pourIndex, ...b) => P.make(rect(...b),
    {id: name + "-" + sfx, net, layer: "Top", pourIndex, removeDeadCopper: false, connectStyle: "relief", reliefAirGap: .12, clearance: .23});
  doc.items = [{id: name + "-pad", kind: "pad", net: "GND", layer: "Top", shape: "rect", x: 41.7, y: 19, w: 2.6, h: 2.6},
    pour("early", "GND", 0, 2, 2, 42, 34), pour("direct", "SIG", 1, 15, 8, 58, 31)];
}
function revisionFixture() {
  const dir = path.join(__dirname, "../fixtures/format-2/revisions"), files = new Map(), manifest = "Revisions.waffle";
  for (const name of [manifest, "Board.wpcb", "Schematic.wsch", ...fs.readdirSync(path.join(dir, "assets")).map(x => "assets/" + x)])
    files.set(name, new Uint8Array(fs.readFileSync(path.join(dir, name))));
  return {files, manifest};
}
async function firstRevisionRead() {
  const {files, manifest} = revisionFixture(), [a, b] = M.manifest(M.parse(files.get(manifest))).project.revisions; files.delete(M.assetPath(a.assets[0]));
  files.set(manifest, encode(decode(files.get(manifest)).replace(b.root, "0".repeat(32)))); const storage = WaffleBrowserProject.create(manifest, files); let loads = 0, session, restore;
  await withGlobals({
    WaffleRevisionStore: undefined, WaffleLazy: {async need(name) {
      assert.equal(name, "WaffleRevisionStore"); if (++loads === 1) throw Error("Module unavailable");
      return globalThis.WaffleRevisionStore = require(path.join(__dirname, "../../app/kernel/model/revision-store.js"));
    }}, WaffleFolderDrafts: {bind(o) { restore = o.restore; }}
  }, async () => {
    try {
      session = await openFolder({...storage, draftScope: "revision-test"}, {host: storage.host, restoreDraft: ({copy}) => copy});
      assert.equal(loads, 0); await assert.rejects(session.revisionStore(), /Module unavailable/); assert.equal(session.project.revisionStore, undefined);
      await Promise.all([session.revisionStore(), session.revisionStore()]); assert.equal(loads, 2);
      assert.match(session.project.revisionsUnavailable.find(r => r.letter === "A").reason, /asset.*missing/);
      assert.match(session.project.revisionsUnavailable.find(r => r.letter === "B").reason, /incomplete/);
      const copy = await restore({rows: [{id: "scratch", kind: "schematic", owner: {id: "scratch", kind: "schematic", items: []}}], originals: []}, true);
      assert.deepEqual(copy.savedRevisions.map(r => r.letter), ["A"]);
    } finally { await session?.close(); }
  });
}
async function renameAndReopen(files, manifest, check) {
  let saved, session; const storage = WaffleBrowserProject.create(manifest, files, {commit(_prev, next) { saved = new Map(next); }});
  await withGlobals({WaffleLazy: {async need(name) { assert.equal(name, "WaffleRevisionStore"); return WaffleRevisionStore; }}}, async () => {
    try {
      session = await openFolder(storage); const p = session.project, settings = M.manifest(M.parse(files.get(manifest))).project;
      session.record([{id: p.id, kind: "project", settings: {...settings, name: "Renamed"}}]); assert.equal(p.revisionStore, undefined);
      const [res, store] = await Promise.all([session.save({all: true}), session.revisionStore()]); assert.equal(res.saved, true); check(p);
      for (const entry of p.revisions) assert.ok(WaffleRevisionStore.readSnapshot(store, entry.root).documents.length);
    } finally { await session?.close(); }
  });
  require("../../mcp/folder-project.js"); const data = name => Buffer.from(saved.get(name).bytes).toString("base64");
  let step = WaffleMCPFolder.run({action: "start", full: true}, data(manifest)); while (step.request) step = WaffleMCPFolder.run({action: "feed"}, data(step.request.path));
  const reopened = JSON.parse(WaffleMCPFolder.run({action: "project"})[1]); assert.equal(reopened.name, "Renamed"); check(reopened); return decode(saved.get(manifest).bytes);
}
async function main() {
  const project = Waffle.project("Snapshot save"), a = boardOf(project), b = Waffle.sheet("pcb", "Second");
  project.documents.push(b); board(a, "First"); board(b, "Second"); WaffleSignals.attach(project); for (const doc of [a, b]) P.apply(doc, defs, {project, reuse: false});
  const {manifestPath, files} = projectFiles(project, {entryDocument: a.id}), storage = WaffleBrowserProject.create(manifestPath, files); let barrier;
  const host = {...storage.host, async folderCommit(req) { if (barrier) { barrier.enter(); await barrier.release; } return storage.host.folderCommit(req); }};
  const session = await openFolder(storage, {host, workerFactory: engineWorker()});
  const read = async list => {
    const {lease} = await host.folderReadLease({grant: storage.grant});
    try { return new Map((await host.folderRead({grant: storage.grant, lease, paths: list})).files.map(f => [f.path, f.bytes])); }
    finally { await host.folderRelease({grant: storage.grant, lease}); }
  };
  const sameAsSaved = async (snap, label) => {
    const disk = await read(snap.files.map(f => f.path));
    for (const f of snap.files) {
      let want = disk.get(f.path); assert.ok(want, label + ": " + f.path); if (f.path === snap.manifestPath) want = F.serialize(M.designManifest(M.parse(want, {kind: "project"})));
      assert.equal(decode(f.bytes), decode(want), label + ": " + f.path);
    }
  };
  const refill = (doc, gap) => {
    const early = doc.items.find(r => r.id === doc.name + "-early"); early.reliefAirGap = gap; session.record([{id: doc.id, kind: "pcb", put: [JSON.stringify(early)]}]);
    P.apply(doc, defs, {project: session.project, derived: true, reuse: false}); assert.deepEqual(P.stale(doc, defs, {project: session.project}), []);
  };
  try {
    for (const doc of project.documents) await session.ensureDocument(doc.id, {purpose: "test"}); const one = session.loadedDocument(a.id), two = session.loadedDocument(b.id);
    refill(one, .85); const pours = await session.designFiles();
    const cert = M.document(M.parse(pours.files.find(f => f.path === session.getDocumentRef(one.id).path).bytes), {name: one.name});
    assert.deepEqual([cert.items.filter(r => r.copperBasis).length, P.stale(cert, defs, {project: session.project}), (await session.save({all: true})).saved], [2, [], true]);
    await sameAsSaved(pours, "pours"); const extra = {...Waffle.sheet("schematic", "Extra")}; session.project.documents.push(extra);
    const def = {id: "snapshot-def", name: "Snapshot def", footprint: {name: "Snap", pads: [{name: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"}], shapes: []}};
    session.project.library.push(def); session.project.revision = {id: "rev-working", letter: "A", status: "draft", date: "2026-12-20"};
    session.record([{id: extra.id, kind: "schematic", owner: extra}, {id: def.id, kind: "library", owner: def},
      {id: session.project.id, kind: "project", settings: settingsOf(session.project)}]);
    const first = await session.designFiles(), again = await session.designFiles();
    assert.deepEqual(again.files.map(f => [f.path, decode(f.bytes)]), first.files.map(f => [f.path, decode(f.bytes)]));
    assert.match(decode(first.files.find(f => f.path === first.manifestPath).bytes), /"key":"revision"/); refill(two, .8); let enter, release;
    const entered = new Promise(r => { enter = r; }); barrier = {enter, release: new Promise(r => { release = r; })}; const saving = session.save({all: true});
    await Promise.race([entered, saving.then(() => { throw Error("Expected the save to be writing."); })]);
    let during; try { during = await session.designFiles(); } finally { release(); barrier = null; }
    assert.equal((await saving).saved, true); await sameAsSaved(during, "during save"); await sameAsSaved(await session.designFiles(), "after save");
    for (const f of first.files.filter(f => /Extra|snapshot-def|\.waffle$/.test(f.path))) assert.equal(decode(during.files.find(g => g.path === f.path).bytes), decode(f.bytes), f.path);
    await firstRevisionRead();
    {
      const {files: df, manifest: dm} = revisionFixture(), damaged = decode(df.get(dm)).replace('"byteLength":13,', ""), row = damaged.split("\n").find(l => l.includes('"letter":"A"'));
      df.set(dm, encode(damaged));
      const saved = await renameAndReopen(df, dm, p => assert.deepEqual([p.revisionsUnavailable.map(x => x.letter), p.revisions.map(x => x.letter)], [["A"], ["B"]]));
      assert.ok(saved.split("\n").includes(row));
    }
    {
      const {files: sf, manifest: sm} = revisionFixture(), orig = M.manifest(M.parse(sf.get(sm))).project;
      sf.set(sm, encode(decode(sf.get(sm)).replaceAll('"status":"released"', '"status":"draft"')));
      await renameAndReopen(sf, sm, p => assert.deepEqual([p.revision.letter, p.revision.status, p.revisions.map(r => [r.id, r.letter, r.status, r.root])],
        ["C", "draft", orig.revisions.map(r => [r.id, r.letter, "draft", r.root])]));
    }
    console.log("revision-snapshot-save: ok");
  } finally { await session.close(); }
}
require("../support/async-suite.cjs")(main);
