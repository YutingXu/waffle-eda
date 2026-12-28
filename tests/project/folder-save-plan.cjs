"use strict";
// What the app asks a project folder's host for:
//  - the plan of a new folder (the first save of a project, and Save As) installs attachments, then the files that name
//    them, then the manifest. The desktop hosts refuse any other order (#774);
//  - a save after a change of the open revision reads the project again to see whether another window changed it. Library
//    files are read in groups: one by one, a large project's took minutes (#717). A change to one is still found.
// Run: node tests/project/folder-save-plan.cjs
if (!globalThis.process?.versions?.node) return;
const assert = require("node:assert/strict"), path = require("node:path");
const app = path.join(__dirname, "../../app"), paths = require("../support/app-source-paths.cjs");
require("../support/native-cad.cjs");
for (const name of ["zip", "shared/encoding-crypto/vendor/zipjs-deflate", "format-2-models", "format-2-closure", "import-sidecars", "project-archive",
  "browser-project", "folder-project-engine", "revision-store", "folder-project"]) require(paths.appFileFrom(app, name + ".js"));
const F = WaffleFormat2, M = WaffleFormat2Model, E = WaffleFolderProjectEngine;
const utf8 = value => new TextEncoder().encode(value), attachment = p => /^(assets|models)\//.test(p), owner = p => /\.(wsch|wpcb|wlib|wdraw|wpanel)$/.test(p);

function checkOrder(plan, manifest, what) {
  const at = plan.map(row => row.path), lastAttachment = at.findLastIndex(attachment), firstOwner = at.findIndex(owner);
  assert.ok(lastAttachment >= 0 && firstOwner >= 0, what + " has attachments and owners");
  for (const folder of ["assets/", "models/"]) assert.ok(at.some(p => p.startsWith(folder)), what + " has a file under " + folder);
  assert.ok(lastAttachment < firstOwner, what + " installs " + at[lastAttachment] + " before " + at[firstOwner]);
  assert.equal(at.at(-1), manifest, what + " installs the manifest last");
  assert.equal(new Set(at).size, at.length);
}
const image = (id, bytes) => ({id, kind: "image", x: 1, y: 1, w: 5, h: 5, name: id + ".png", src: "data:image/png;base64," + Buffer.from(bytes).toString("base64")});

async function newFolder() {
  const part = {id: "part", name: "Part", symbol: {pins: [], shapes: []}, footprint: {name: "Part", pads: [], shapes: [],
    model3d: {file: "part.step", stepText: "ISO-10303-21;\npart\nEND-ISO-10303-21;"}}};
  const project = Waffle.project("Pictures", [part]);
  project.documents[0].items.push(image("logo", "first image"));
  const engine = E.create(), manifest = "Pictures.waffle";
  await engine.run({op: "convert", project, manifest});
  const {plan} = await engine.run({op: "conversionPlan", extras: [{path: "imports/source.txt", expected: null, text: "kept source"}]});
  checkOrder(plan, manifest, "The first save");
  assert.ok(plan.some(row => row.path === "imports/source.txt"));

  // Save As, with an image placed since the last save: the plan of that save adds an attachment to a folder read owners first.
  const files = plan.map(({path, data}) => ({path, bytes: E.bytesOf({data})}));
  files.sort((a, b) => attachment(a.path) - attachment(b.path));
  const added = utf8("second image"), copied = await E.create().run({op: "copy", files, original: manifest, manifest: "Copy.waffle",
    plan: [{path: "assets/" + F.sha256(added), expected: null, data: E.dataOf(added)}]});
  checkOrder(copied, "Copy.waffle", "Save As");
  assert.deepEqual(copied.map(row => row.path).sort(), [...files.map(row => row.path === manifest ? "Copy.waffle" : row.path), "assets/" + F.sha256(added)].sort());
  for (const row of copied) {
    const was = files.find(file => file.path === (row.path === "Copy.waffle" ? manifest : row.path));
    assert.deepEqual(Buffer.from(E.bytesOf(row)), Buffer.from(was ? was.bytes : added), row.path + " keeps its bytes");
  }
}

async function revisionSave() {
  const PARTS = 150, library = Array.from({length: PARTS}, (_, n) => ({id: "part-" + n, name: "Part " + n, symbol: {pins: [], shapes: []}, footprint: {name: "P" + n, pads: [], shapes: []}}));
  const project = Waffle.project("Many parts", library), board = project.documents.find(d => d.kind === "pcb");
  board.items = library.map((def, n) => ({id: "u" + n, kind: "part", ref: "U" + n, value: "", def: def.id, x: n, y: 1, angle: 0, layer: "Top", pinNets: {}}));
  const m = M.fromEditor(project, {entryDocument: board.id});
  const storage = WaffleBrowserProject.create(m.manifestPath, new Map(m.files.map(row => [row.path, F.serialize(row.file)])), {temporary: false});
  const reads = [];
  const host = {...storage.host, folderRead(q) { reads.push(q.paths); return storage.host.folderRead(q); }};
  const engine = E.create();
  const session = await WaffleFolderProject.open(storage, {host, workerFactory: () =>
    ({run: (op, message, read, readBatch) => engine.run({op, ...message, read, readBatch}), close() {}})});
  try {
    await session.requireClosure({purpose: "release"});
    const p = session.project, libraries = m.files.map(row => row.path).filter(p => p.endsWith(".wlib"));
    const revise = async letter => {
      p.revision = {...p.revision, letter};
      session.record([{id: p.id, kind: "project", settings: {...p, documents: undefined, library: undefined}}]);
      reads.length = 0;
      const result = await session.save({all: true});
      assert.equal(result.saved, true);
      return reads.filter(paths => paths.some(p => p.endsWith(".wlib")));
    };
    const calls = await revise("B"), seen = new Set(calls.flat().filter(p => p.endsWith(".wlib")));
    assert.equal(seen.size, libraries.length, "the save still compares every library file with the folder's");
    assert.ok(calls.length <= Math.ceil(PARTS / 64) + 1, calls.length + " reads for " + PARTS + " library files");
    assert.ok(calls.every(paths => paths.length <= 64 && !paths.some(p => /\.w(sch|pcb)$/.test(p))), "a document is not read together with library files");

    // Another window changes the last library file: the save finds it and reads it in, and the next one leaves
    // it as that window saved it.
    const last = libraries.at(-1), bytesOf = file => { const {lease} = storage.host.folderReadLease({grant: storage.grant});
      return storage.host.folderRead({grant: storage.grant, lease, paths: [file]}).files[0].bytes; };
    const before = bytesOf(last), name = M.library(M.parse(before)).name;
    const next = utf8(new TextDecoder().decode(before).replaceAll('"' + name + '"', '"Changed outside"'));
    assert.notDeepEqual(next, before);
    storage.host.folderCommit({grant: storage.grant, projectId: p.id, manifest: m.manifestPath, plan: [{path: last, expected: F.sha256(before), data: E.dataOf(next)}]});
    await assert.rejects(revise("C"), {code: "followed"}, "the save says that it reads the other window's change");
    for (let n = 0; n < 200 && !p.library.some(def => def.name === "Changed outside"); n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(p.library.some(def => def.name === "Changed outside"), "the change is in this window");
    await revise("C");
    assert.deepEqual(Buffer.from(bytesOf(last)), Buffer.from(next), "the other window's change is still in the folder");
  } finally { await session.close(); }
}

async function batchedRevisionPackReads() {
  const COUNT = 75;
  const project = Waffle.project("Many packs");
  const base = M.fromEditor(project, {entryDocument: project.documents[0].id});
  const files = new Map(base.files.map(row => [row.path, F.serialize(row.file)]));
  const revisionPacks = {}, revisions = [];
  for (let i = 0; i < COUNT; i++) {
    const assetBytes = utf8("revision-asset-" + i), assetSha = F.sha256(assetBytes);
    files.set("assets/" + assetSha, assetBytes);
    const assetRef = {sha256: assetSha, byteLength: assetBytes.length, mediaType: "image/png"};
    const enc = WaffleRevisionStore.encode({
      manifestPath: base.manifestPath,
      files: [{path: base.manifestPath, bytes: files.get(base.manifestPath)}, {path: "extra-" + i + ".txt", bytes: utf8("rev-body-" + i)}]
    });
    const staged = {payloads: new Map(), models: new Map()};
    const [pack] = M.stageRevisionPacks(staged, [...enc.chunks]);
    const packPath = "assets/" + pack.ref.sha256;
    files.set(packPath, staged.payloads.get(packPath).bytes);
    const id = "rev-" + i;
    revisions.push({id, letter: "R" + i, status: "released", root: enc.root, assets: [assetRef]});
    revisionPacks[id] = [pack.ref];
  }
  project.revisions = revisions;
  const root = F.applyDelta(base.manifest, M.manifestEdits(base.manifest, project, {revisionPacks})).file;
  files.set(base.manifestPath, F.serialize(root));

  async function loadWith(mutateHost, mutateFiles) {
    const disk = new Map(files);
    mutateFiles?.(disk);
    const storage = WaffleBrowserProject.create(base.manifestPath, disk, {temporary: false});
    const reads = [];
    const baseHost = {...storage.host, folderRead(q) { reads.push(q.paths); return storage.host.folderRead(q); }};
    const host = mutateHost ? mutateHost(baseHost, storage.host) : baseHost;
    const engine = E.create();
    const session = await WaffleFolderProject.open(storage, {host, workerFactory: () =>
      ({run: (op, message, read, readBatch) => engine.run({op, ...message, read, readBatch}), close() {}})});
    try {
      const store = await session.revisionStore();
      return {store, reads, unavailable: session.project.revisionsUnavailable || []};
    } finally { await session.close(); }
  }

  // Happy path: 75 packs + 75 assets read in bounded batches (<= ceil(75/64) each), never 150 sequential calls.
  const happy = await loadWith();
  assert.deepEqual(happy.unavailable, [], "all 75 revisions load cleanly");
  const packPaths = new Set(Object.values(revisionPacks).flat().map(r => "assets/" + r.sha256));
  const assetPaths = new Set(revisions.map(r => "assets/" + r.assets[0].sha256));
  const packCalls = happy.reads.filter(p => p.some(x => packPaths.has(x)));
  const assetCalls = happy.reads.filter(p => p.some(x => assetPaths.has(x)));
  assert.ok(packCalls.length <= Math.ceil(COUNT / 64), "packs batched: " + packCalls.length + " calls for " + COUNT + " packs");
  assert.ok(assetCalls.length <= Math.ceil(COUNT / 64), "assets batched: " + assetCalls.length + " calls for " + COUNT + " assets");
  assert.ok(packCalls.every(p => p.length <= 64) && assetCalls.every(p => p.length <= 64));

  // Fault isolation: 1 missing pack, 1 damaged pack (host conflict), 1 missing revision asset.
  const missingPackPath = "assets/" + revisionPacks["rev-5"][0].sha256;
  const damagedPackPath = "assets/" + revisionPacks["rev-40"][0].sha256;
  const missingAssetPath = "assets/" + revisions[70].assets[0].sha256;
  const isolated = await loadWith(
    (baseHost) => ({...baseHost, folderRead(q) {
      if (q.paths.includes(damagedPackPath)) throw Object.assign(Error("The asset name differs from its bytes."), {state: "conflict"});
      return baseHost.folderRead(q);
    }}),
    disk => { disk.delete(missingPackPath); disk.delete(missingAssetPath); }
  );
  const byId = new Map(isolated.unavailable.map(x => [x.id, x]));
  assert.equal(byId.size, 3, "only the 3 affected revisions are unavailable");
  assert.match(byId.get("rev-5").reason, /missing/i);
  assert.match(byId.get("rev-40").reason, /damaged/i);
  assert.match(byId.get("rev-70").reason, /asset.*missing/i);

  // Host byte-cap simulation: refuse any read batch with > 16 paths; binary split recovers cleanly under the same lease.
  const capped = await loadWith(baseHost => ({...baseHost, folderRead(q) {
    if (q.paths.length > 16) throw Error("The read request exceeds the host byte limit.");
    return baseHost.folderRead(q);
  }}));
  assert.deepEqual(capped.unavailable, [], "byte-cap fallback loads all 75 revisions cleanly");

  // Lease-level error: expired read lease rethrows in 1 call (no binary-split storm) and marks no revision unavailable.
  {
    const storage = WaffleBrowserProject.create(base.manifestPath, new Map(files), {temporary: false});
    let packAttempts = 0;
    const host = {...storage.host, folderRead(q) {
      if (q.paths.some(p => packPaths.has(p))) {
        packAttempts++;
        throw Error("The browser project read lease has expired.");
      }
      return storage.host.folderRead(q);
    }};
    const engine = E.create();
    const session = await WaffleFolderProject.open(storage, {host, workerFactory: () =>
      ({run: (op, message, read, readBatch) => engine.run({op, ...message, read, readBatch}), close() {}})});
    try {
      await assert.rejects(session.revisionStore(), /read lease has expired/);
      assert.equal(packAttempts, 1, "expired lease aborts on the first call without splitting");
      assert.equal(session.project.revisionsUnavailable, undefined, "expired lease marks no revision unavailable");
    } finally { await session.close(); }
  }
}

function settingsCloneAvoidsCopperMaterialization() {
  let reads = 0;
  const region = {polygon: "p1", layer: "Top", net: "GND", count: 1};
  Object.defineProperty(region, "data", {enumerable: true, get() { reads++; return "AAAA"; }});
  const doc = {
    id: "b1", kind: "pcb", name: "Board", grid: 0.25, items: [{id: "i1", kind: "track"}],
    pcbDrawing: {annotations: {note: "ok"}, pours: [region], pourSignatureVersion: 4, pourSignatures: {p1: "h1"}, pourBoardSignatures: {p1: "h2"}}
  };
  const snap = WaffleFolderProject.documentSettings(doc);
  assert.equal(reads, 0, "documentSettings never invokes poured region .data getters");
  assert.equal("items" in snap, false, "items omitted");
  assert.equal(snap.pcbDrawing.pours[0], region, "poured region kept by reference");
  assert.notEqual(snap.pcbDrawing.pours, doc.pcbDrawing.pours, "pours array shallow-copied");
  assert.equal("pourSignatures" in snap.pcbDrawing, false, "transient pourSignatures omitted");
  assert.equal("pourBoardSignatures" in snap.pcbDrawing, false, "transient pourBoardSignatures omitted");
  assert.equal("pourSignatureVersion" in snap.pcbDrawing, false, "transient pourSignatureVersion omitted");
  assert.deepEqual(snap.pcbDrawing.annotations, {note: "ok"});
  snap.pcbDrawing.annotations.note = "mutated";
  assert.equal(doc.pcbDrawing.annotations.note, "ok", "non-copper settings are deep-copied");

  // Own "__proto__" keys and toJSON() -> undefined match JSON.parse(JSON.stringify(...)) exactly.
  const protoDoc = JSON.parse('{"id":"b2","kind":"pcb","__proto__":{"retained":1},"nested":{"__proto__":{"deep":2}},"pcbDrawing":["not-an-object"]}');
  protoDoc.dropMe = {toJSON() { return undefined; }};
  protoDoc.list = [{toJSON() { return undefined; }}, {toJSON() { return {ok: true}; }}];
  const docSnap = WaffleFolderProject.documentSettings(protoDoc);
  assert.equal(Object.getPrototypeOf(docSnap), Object.prototype, "documentSettings does not mutate prototype");
  assert.equal(Object.hasOwn(docSnap, "__proto__"), true, "documentSettings preserves own __proto__");
  assert.deepEqual(docSnap["__proto__"], {retained: 1});
  assert.equal(Object.hasOwn(docSnap.nested, "__proto__"), true, "nested own __proto__ preserved");
  assert.deepEqual(docSnap.nested["__proto__"], {deep: 2});
  assert.equal("dropMe" in docSnap, false, "toJSON() -> undefined omits object key");
  assert.deepEqual(docSnap.list, [null, {ok: true}], "toJSON() -> undefined becomes null in arrays");
  assert.deepEqual(docSnap.pcbDrawing, ["not-an-object"], "non-plain array pcbDrawing is preserved");

  const protoProj = JSON.parse('{"id":"p1","name":"P","__proto__":{"ext":3},"documents":[],"library":[]}');
  protoProj.omitByToJson = {toJSON() { return undefined; }};
  const projSnap = WaffleFolderProject.projectSettings(protoProj);
  assert.equal(Object.getPrototypeOf(projSnap), Object.prototype, "projectSettings does not mutate prototype");
  assert.equal(Object.hasOwn(projSnap, "__proto__"), true, "projectSettings preserves own __proto__");
  assert.deepEqual(projSnap["__proto__"], {ext: 3});
  assert.equal("omitByToJson" in projSnap, false, "projectSettings omits keys where toJSON() returns undefined");
}

require("../support/async-suite.cjs")(async () => {
  await newFolder();
  await revisionSave();
  await batchedRevisionPackReads();
  settingsCloneAvoidsCopperMaterialization();
  console.log("folder-save-plan: attachments first, manifest last; library files and revision packs read in groups; settings clone avoids copper materialization");
});
