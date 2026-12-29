"use strict";
// Save plan ordering (attachments -> owners -> manifest) and batched library reads on revision save.
if (!globalThis.process?.versions?.node) return; const assert = require("node:assert/strict"); require("../support/native-cad.cjs"); const H = require("../support/project-test.cjs");
H.loadApp("zip", "shared/encoding-crypto/vendor/zipjs-deflate", "format-2-models", "format-2-closure",
  "import-sidecars", "project-archive", "browser-project", "folder-project-engine", "folder-project");
const F = WaffleFormat2, M = WaffleFormat2Model, E = WaffleFolderProjectEngine;
const attachment = p => /^(assets|models)\//.test(p), owner = p => /\.(wsch|wpcb|wlib|wdraw|wpanel)$/.test(p);
function checkOrder(plan, manifest, what) {
  const at = plan.map(r => r.path), lastA = at.findLastIndex(attachment), firstO = at.findIndex(owner);
  assert.ok(lastA >= 0 && firstO >= 0 && lastA < firstO && at.at(-1) === manifest && new Set(at).size === at.length, what);
  for (const folder of ["assets/", "models/"]) assert.ok(at.some(p => p.startsWith(folder)), what + " " + folder);
}
async function newFolder() {
  const part = {id: "part", name: "Part", symbol: {pins: [], shapes: []},
    footprint: {name: "Part", pads: [], shapes: [], model3d: {file: "part.step", stepText: "ISO-10303-21;\npart\nEND-ISO-10303-21;"}}};
  const project = Waffle.project("Pictures", [part]);
  project.documents[0].items.push({id: "logo", kind: "image", x: 1, y: 1, w: 5, h: 5, name: "logo.png", src: "data:image/png;base64," + Buffer.from("first image").toString("base64")});
  const engine = E.create(), manifest = "Pictures.waffle"; await engine.run({op: "convert", project, manifest});
  const {plan} = await engine.run({op: "conversionPlan", extras: [{path: "imports/source.txt", expected: null, text: "kept source"}]});
  checkOrder(plan, manifest, "The first save"); assert.ok(plan.some(r => r.path === "imports/source.txt"));
  const files = plan.map(({path, data}) => ({path, bytes: E.bytesOf({data})})).sort((a, b) => attachment(a.path) - attachment(b.path));
  const added = H.encode("second image"), addedPath = "assets/" + F.sha256(added);
  const copied = await E.create().run({op: "copy", files, original: manifest, manifest: "Copy.waffle", plan: [{path: addedPath, expected: null, data: E.dataOf(added)}]});
  checkOrder(copied, "Copy.waffle", "Save As"); assert.deepEqual(copied.map(r => r.path).sort(), [...files.map(r => r.path === manifest ? "Copy.waffle" : r.path), addedPath].sort());
  for (const row of copied) {
    const was = files.find(f => f.path === (row.path === "Copy.waffle" ? manifest : row.path));
    assert.deepEqual(Buffer.from(E.bytesOf(row)), Buffer.from(was ? was.bytes : added), row.path);
  }
}
async function revisionSave() {
  const PARTS = 150, library = Array.from({length: PARTS}, (_, n) => ({id: "part-" + n, name: "Part " + n, symbol: {pins: [], shapes: []}, footprint: {name: "P" + n, pads: [], shapes: []}}));
  const project = Waffle.project("Many parts", library), board = H.boardOf(project);
  board.items = library.map((def, n) => ({id: "u" + n, kind: "part", ref: "U" + n, value: "", def: def.id, x: n, y: 1, angle: 0, layer: "Top", pinNets: {}}));
  const {folder: storage, files, manifestPath} = H.folderFromProject(project, {entryDocument: board.id}), reads = [];
  const session = await H.openFolder(storage, {host: {...storage.host, folderRead(q) { reads.push(q.paths); return storage.host.folderRead(q); }}});
  try {
    await session.requireClosure({purpose: "release"}); const p = session.project, libraries = [...files.keys()].filter(k => k.endsWith(".wlib"));
    const revise = async letter => {
      p.revision = {...p.revision, letter}; session.record([{id: p.id, kind: "project", settings: {...p, documents: undefined, library: undefined}}]);
      reads.length = 0; assert.equal((await session.save({all: true})).saved, true); return reads.filter(ps => ps.some(k => k.endsWith(".wlib")));
    };
    const calls = await revise("B"); assert.equal(new Set(calls.flat().filter(k => k.endsWith(".wlib"))).size, libraries.length);
    assert.ok(calls.length <= Math.ceil(PARTS / 64) + 1 && calls.every(ps => ps.length <= 64 && !ps.some(k => /\.w(sch|pcb)$/.test(k))));
    const last = libraries.at(-1), bytesOf = file =>
      storage.host.folderRead({grant: storage.grant, lease: storage.host.folderReadLease({grant: storage.grant}).lease, paths: [file]}).files[0].bytes;
    const before = bytesOf(last), next = H.encode(H.decode(before).replaceAll('"' + M.library(M.parse(before)).name + '"', '"Changed outside"')); assert.notDeepEqual(next, before);
    storage.host.folderCommit({grant: storage.grant, projectId: p.id, manifest: manifestPath, plan: [{path: last, expected: F.sha256(before), data: E.dataOf(next)}]});
    await assert.rejects(revise("C"), {code: "followed"}); await H.until(() => p.library.some(d => d.name === "Changed outside"), "library updated", 2000, 10);
    await revise("C"); assert.deepEqual(Buffer.from(bytesOf(last)), Buffer.from(next));
  } finally { await session.close(); }
}
require("../support/async-suite.cjs")(async () => {
  await newFolder(); await revisionSave(); console.log("folder-save-plan: attachments first, manifest last; library files read in groups after a revision change");
});
