"use strict";
// The worker of the Assembly tab from its packaged source, on a real thread: its module lists hold all that its works
// need, raw Format-2 folder bytes decode in the worker, STEP models & enclosures load through assembly.wanted/files,
// given() preserves ERC/waivers parity, a refusal leaves the worker alive, and a cancelled/lost worker behaves cleanly.
require("../support/utc.cjs");
const assert = require("node:assert/strict"), path = require("node:path");
const threads = require("../support/worker-threads.cjs"), app = path.join(__dirname, "../../app/");
const D = require("../support/assembly-demo.cjs");
const N = require("../support/nested-demo.cjs");
N.modules(true);
for (const name of [
  "translator-worker-modules", "worker-source", "shell/prefs-theme-i18n/i18n",
  "packages/translator-worker/import-sidecars", "shared/encoding-crypto/vendor/zipjs-deflate", "kernel/format2/format-2-models", "packages/mcad-dxf/mcad-step",
  "packages/assemblies/assembly-jobs", "shell/loader-workers/worker-pool"
]) require(app + name + ".js");
globalThis.WaffleDiagnostics = {performance: null};
globalThis.WaffleNavHost = {afterWorkspaceGesture: copy => copy()};
threads.install();
require(app + "shell/loader-workers/job-host.js");

const S = WaffleAssembly, F = WaffleFormat2, M = WaffleFormat2Model, FM = WaffleFormat2Models;
const I = WaffleImportSidecars, MS = WaffleMCADStep, Store = WaffleRevisionStore, STEP = WaffleSTEP;
const plain = v => JSON.parse(JSON.stringify(v));

function packDisk(project, {enclosure} = {}) {
  const conv = M.fromEditor(project, {encodeModel: FM.encode});
  const files = new Map(conv.files.map(({path: p, file}) => [p, F.serialize(file)]));
  for (const {path: p, bytes} of [...conv.models, ...conv.assets]) files.set(p, bytes);
  if (enclosure) {
    const bytes = new TextEncoder().encode(enclosure.step), name = enclosure.file || "lid.step";
    const made = I.prepareSync([{
      documents: [enclosure.boardId], names: [name], report: {translator: "step", kinds: []},
      provenance: {files: [{name, bytes, sha256: F.sha256(bytes)}], enclosure: {documentId: enclosure.boardId, digest: MS.digest(enclosure.step), file: name}}
    }]);
    const root = M.parse(files.get(conv.manifestPath), {kind: "project"});
    files.set(conv.manifestPath, F.serialize(F.edit(root, {put: made.refs})));
    for (const [p, data] of made.files) files.set(p, data);
  }
  return {manifestPath: conv.manifestPath, files};
}

function childPayload(disk, rev, {compare = false, working = false} = {}) {
  const manifestBytes = disk.files.get(disk.manifestPath);
  const mf = M.manifest(M.parse(manifestBytes, {kind: "project"}));
  const revs = rev === "working" ? (compare ? [Store.releasedOf(mf.project).at(-1)].filter(Boolean) : []) : [mf.project.revisions.find(r => r.id === rev.id)].filter(Boolean);
  const packs = [...new Map(revs.flatMap(r => mf.revisionPacksOf[r.id] || []).map(p => [p.sha256, p])).values()]
    .map(p => ({sha256: p.sha256, bytes: disk.files.get(M.assetPath(p))}));
  const files = working || compare ? mf.members.filter(m => Object.hasOwn(F.documentSuffix, m.kind) || m.kind === "library" || m.kind === "block")
    .map(m => ({path: m.path, bytes: disk.files.get(m.path)})) : undefined;
  return {manifestPath: disk.manifestPath, manifestBytes, packs, ...(files && {files}), working, ...(compare && {compared: true})};
}

require("../support/async-suite.cjs")(async () => {
  const {product, children, host: hostBoard, card: cardBoard, revisions} = D.build(), given = WaffleAssemblyJobs.given(product);
  const held = WaffleJobHost.open({init: () => [{assembly: true, settings: {text: {}}, language: "en", messages: null}]});
  const ask = async (work, input, load = "one") => (await held.run(work, {...input, load}).done).value;

  // 1. Pre-decoded children on real thread: report, refusal keeps worker alive, poses, quantities.
  await ask("assembly.begin", {});
  for (const [key, child] of children) await ask("assembly.child", {keys: [key], owner: child.owner});
  assert.deepEqual(plain((await ask("assembly.report", {product: given})).value.report), plain(S.report(product, children)));
  assert.match((await ask("assembly.edit", {product: given, edits: [{op: "remove", id: "nothing"}]})).refused.message, /There is no row nothing/);
  assert.ok((await ask("assembly.poses", {product: given})).value.matrices instanceof Map, "with the modules of the placement");
  assert.ok((await ask("assembly.quantities", {product: given, build: 2})).value.boards.length > 0, "with the modules of the release");

  // 2. Raw Format-2 folder bytes decoded inside the packaged worker, including compare: true + ladder + keep.
  const hDisk = packDisk(hostBoard), cDisk = packDisk(cardBoard);
  const [hKey, cKey] = [hostBoard, cardBoard].map(b => D.keyOf(product, [...S.read(product).sources.values()].find(s => s.project.id === b.id).id));
  await ask("assembly.begin", {}, "raw");
  assert.equal((await ask("assembly.child", {keys: [hKey], ...childPayload(hDisk, revisions.host, {compare: true})}, "raw")).value.id, hostBoard.id);
  assert.equal((await ask("assembly.child", {keys: [cKey], ...childPayload(cDisk, revisions.card, {compare: true})}, "raw")).value.id, cardBoard.id);
  assert.deepEqual(plain((await ask("assembly.report", {product: given}, "raw")).value.report), plain(S.report(product, children)), "raw Format-2 decoding in worker matches direct report");
  assert.equal((await ask("assembly.ladder", {product: given}, "raw")).value.ready, true, "ladder ready on real thread");
  // assembly.begin with keep preserves kept child without re-sending it.
  await ask("assembly.begin", {keep: [hKey]}, "raw");
  assert.deepEqual((await ask("assembly.needs", {product: given}, "raw")).value.needs.map(n => n.key), [cKey], "keep retains host and asks only for dropped card");

  // 3. STEP .step.gz model + enclosure STEP on real thread through assembly.wanted / assembly.files / assembly.clearance / assembly.meshes.
  const box = (w, d, h) => {
    const doc = {id: "s", kind: "pcb", name: "Box", grid: 1, outline: [[0, 0], [1, 0], [1, 1]], items: [], notes: []};
    const model = STEP.model({name: "Box", documents: [doc], library: []}, "s", {components: false});
    const rect = [[0, 0], [w, 0], [w, d], [0, d]], loop = rect.map((p, i) => ({a: p, b: rect[(i + 1) % 4]}));
    Object.assign(model, {parts: [], layers: []});
    model.board.bodies = [{name: "Solid0", prism: {loops: [loop], z0: 0, z1: h}}];
    return STEP.step(model, {deterministic: true});
  };
  const partStep = box(4, 4, 6), encStep = box(30, 30, 6);
  const postDef = D.component("Post", ["1"]);
  postDef.footprint.model3d = {file: "post.step", stepText: partStep, offset: [0, 0, 0], rotation: [0, 0, 0]};
  const base = D.project("Base", [D.placed(postDef, "U1", 10, 10, {"1": "SIG"})], [postDef], 40);
  D.publish(base, "J1", [D.contact("P1", "signal", D.boardOf(base).items[0].id, "1")]);
  D.boardOf(base).mcad = {enclosure: {name: "lid.step", digest: MS.digest(encStep), bytes: encStep.length, offset: [0, -35, 12], rz: 0, gap: 1}};
  const lid = D.project("Lid", [D.land("1", 10, 10, "SIG")], [], 40);
  D.publish(lid, "J1", [D.contact("P1", "signal", D.boardOf(lid).items[0].id)]);
  const rBase = D.release(base, "A"), rLid = D.release(lid, "A");
  const boxed = Waffle.project("Boxed", []);
  S.edit(boxed, {op: "add_board", name: "Base", project: D.about(base), pcb: D.boardOf(base).id, revision: rBase, variant: null});
  S.edit(boxed, {op: "add_board", name: "Lid", project: D.about(lid), pcb: D.boardOf(lid).id, revision: rLid, variant: null});
  S.edit(boxed, {op: "place", instance: D.idOf(boxed, "instance", "Base"), pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
  S.edit(boxed, {op: "place", instance: D.idOf(boxed, "instance", "Lid"), pose: {datum: null, on: null, at: [0, 0, 14], turn: [0, 0, 0]}});
  const bDisk = packDisk(base, {enclosure: {boardId: D.boardOf(base).id, step: encStep, file: "lid.step"}}), lDisk = packDisk(lid);
  const bKey = D.keyOf(boxed, [...S.read(boxed).sources.values()].find(s => s.project.id === base.id).id);
  const lKey = D.keyOf(boxed, [...S.read(boxed).sources.values()].find(s => s.project.id === lid.id).id);
  const bGiven = WaffleAssemblyJobs.given(boxed);

  await ask("assembly.begin", {}, "step");
  await ask("assembly.child", {keys: [bKey], ...childPayload(bDisk, rBase)}, "step");
  await ask("assembly.child", {keys: [lKey], ...childPayload(lDisk, rLid)}, "step");
  const wanted = (await ask("assembly.wanted", {product: bGiven, use: "shape", variant: null}, "step")).value;
  assert.deepEqual([wanted.models.length, wanted.enclosures.length], [1, 1], "worker asks for child STEP model and enclosure");
  const gz = bDisk.files.get(M.modelPath({sha256: wanted.models[0].sha256, byteLength: wanted.models[0].byteLength, mediaType: M.MEDIA.step}));
  const mf = M.manifest(M.parse(bDisk.files.get(bDisk.manifestPath), {kind: "project"}));
  const impRef = mf.members.find(m => m.kind === "import-index");
  const probed = (await ask("assembly.files", {probeImports: [{ref: impRef, bytes: bDisk.files.get(impRef.path), digests: [wanted.enclosures[0].digest]}]}, "step")).value;
  assert.equal(probed.sources.length, 1, "worker locates enclosure STEP inside import sidecar");
  const loadedFiles = (await ask("assembly.files", {
    files: [{...wanted.models[0], bytes: gz, stored: true, shape: true}],
    enclosures: [{...wanted.enclosures[0], bytes: bDisk.files.get(probed.sources[0].path), sha256: probed.sources[0].sha256, byteLength: probed.sources[0].byteLength}]
  }, "step")).value;
  assert.deepEqual([loadedFiles.learned, loadedFiles.attached, loadedFiles.failed.length], [1, 1, 0]);
  const fit = (await ask("assembly.clearance", {product: bGiven, variant: null}, "step")).value;
  assert.ok(fit.findings.some(f => f.kind === "boards-collide" && /enclosure lid\.step/i.test(f.text)), "worker clearance detects collision with loaded child enclosure");
  const mesh = (await ask("assembly.meshes", {product: bGiven, child: bKey, pcb: D.boardOf(base).id, variant: null}, "step")).value;
  assert.ok(mesh.parts.length > 0 && mesh.parts[0].positions instanceof Float32Array, "worker transfers 3D mesh buffers");
  const mesh2 = (await ask("assembly.meshes", {product: bGiven, child: bKey, pcb: D.boardOf(base).id, variant: null}, "step")).value;
  assert.equal(mesh2.parts.length, mesh.parts.length, "second assembly.meshes call succeeds without detaching cached STEP/enclosure buffers");
  assert.ok(mesh2.parts.every(p => p.positions.length > 0 && p.indices.length > 0), "second assembly.meshes call returns non-empty TypedArrays");
  const fitAfterMeshes = (await ask("assembly.clearance", {product: bGiven, variant: null}, "step")).value;
  assert.ok(fitAfterMeshes.findings.some(f => f.kind === "boards-collide" && /enclosure lid\.step/i.test(f.text)), "clearance after two assembly.meshes calls still detects enclosure collision");

  // 4. Cancellation drops worker state and next call returns "not-loaded".
  const cut = held.run("assembly.report", {product: bGiven, load: "step"});
  cut.cancel();
  await assert.rejects(cut.done);
  assert.equal((await ask("assembly.report", {product: bGiven}, "step")).refused.code, "not-loaded");
  held.close();
  console.log("PASS assembly-worker: report, raw Format-2 decode, STEP models+enclosures, meshes, keep and cancel on a real thread");
}, {exit: true});
