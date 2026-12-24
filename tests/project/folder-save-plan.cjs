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
  "browser-project", "folder-project-engine", "folder-project"]) require(paths.appFileFrom(app, name + ".js"));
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

require("../support/async-suite.cjs")(async () => {
  await newFolder();
  await revisionSave();
  console.log("folder-save-plan: attachments first, manifest last; library files read in groups after a revision change");
});
