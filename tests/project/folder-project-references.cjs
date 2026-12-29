"use strict"; const assert = require("node:assert/strict"), {loadApp, encode} = require("../support/project-test.cjs");
loadApp("source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-model", "folder-project-engine");
const F = WaffleFormat2, M = WaffleFormat2Model, E = WaffleFolderProjectEngine;
const board = {id: "board", kind: "pcb", name: "Signal board", path: "Signal board.wpcb"}, docIds = ["sheet-a", "sheet-b", "sheet-c", "sheet-d"];
const library = {kind: "library", id: "device", path: "libraries/device.wlib"}, asset = {sha256: "a".repeat(64), byteLength: 20, mediaType: "font/otf"};
const makeManifest = v => F.create({kind: "project", formatVersion: v, id: "project", name: "Links"},
  [{...board, kind: "document", docKind: "pcb"}, library, ...docIds.map(id => ({kind: "document", docKind: "schematic", id, name: id, path: id + ".wsch"}))]);
const manifest = makeManifest("2.0"), rec = (path, bytes) => ({path, bytes, length: bytes.length}), make = (rows, v = "2.0") => F.create({kind: "pcb", id: board.id, formatVersion: v}, rows);
const placement = {kind: "part", id: "placement", def: library.id, at: [0, 0]}, item = {kind: "label", id: "label", at: [0, 0], text: 'héllo "docId": in a label'};
require("../support/async-suite.cjs")(async () => {
  const engine = E.create(), loadM = m => engine.run({op: "manifest", record: rec("project.waffle", F.serialize(m))});
  const read = (file, install = true) => engine.run({op: "owner", record: rec(board.path, F.serialize(file)), ref: board, install});
  await loadM(manifest); const basic = make([placement, item]); assert.deepEqual((await read(basic)).deps, {definitions: [library.id], documents: [], assets: []});
  const nested = {...item, metadata: {notes: [docIds.map((id, i) => ({[["board", "sheet", "docId", "documentId"][i]]: id})), {asset}, {}], ownerOnly: board.id}};
  assert.deepEqual((await read(make([placement, nested]))).deps, {definitions: [library.id], documents: docIds, assets: [asset]});
  const future = make([placement, item, {kind: "future-only", id: "opaque", documentId: docIds[0], asset}], "2.1"); await assert.rejects(read(future), e => e.code === "invalid-member");
  await loadM(makeManifest("2.1")); const fv = await read(future); assert.deepEqual([fv.deps, fv.owner.items.length], [{definitions: [library.id], documents: [], assets: []}, 2]);
  await loadM(manifest); await read(basic); await read(make([placement, {...item, text: "external"}]), false);
  const merged = await engine.run({op: "resolveExternal", id: board.id, choice: "merge",
    change: {id: board.id, kind: board.kind, remove: [], put: [{kind: "part", id: placement.id, x: 0, y: 0, def: library.id, local: {documentId: docIds[2], asset}}]}});
  assert.deepEqual(merged.deps, {definitions: [library.id], documents: [docIds[2]], assets: [asset]}); const text = F.decodeText(F.serialize(basic));
  for (const bytes of [new Uint8Array([255, 10]), encode("\uFEFF" + text), encode(text.replace('"kind"', '"\\u006bind"'))]) {
    let orig; try { M.parse(bytes, {kind: board.kind, id: board.id}); } catch (e) { orig = e; } assert.ok(orig);
    await assert.rejects(engine.run({op: "owner", record: rec(board.path, bytes), ref: board}), e => e.code === orig.code && e.message === orig.message);
  }
  const custom = E.create(F, {...M, documentWithDependencies(file, opts) { const v = M.documentWithDependencies(file, opts); v.owner.selection = {documentId: docIds[1]}; return v; }});
  await custom.run({op: "manifest", record: rec("project.waffle", F.serialize(manifest))});
  assert.deepEqual((await custom.run({op: "owner", record: rec(board.path, F.serialize(basic)), ref: board})).deps.documents, [docIds[1]]);
  assert.deepEqual((await engine.run({op: "owner", record: rec(board.path, encode(text.replace(/\n/g, "\r\n"))), ref: board})).deps, {definitions: [library.id], documents: [], assets: []});
  console.log("PASS verified document links, typed library dependencies, external merges and unchanged UTF-8 checks");
});
