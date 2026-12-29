"use strict";
// Revision snapshot fidelity on every format-2 fixture, legacy/autosave owner IDs,
// copied/relabeled drafts, and release approval preservation.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"); const WaffleCommandsHeadless = require("../support/command-host.cjs");
const {loadApp, clone, fakeStorage, checkThrows} = require("../support/project-test.cjs");
loadApp("uuid-v7", "model", "project-session", "parts", "bom", "zip", "zipjs-deflate", "format-2-models", "translator-provenance",
  "@format2", "format-2-upgrades", "revisions", "@commands", "widget-fallback", "widget-catalogue", "sheet-widgets", "table-data", "table-format", "diff", "nav-common", "autosave");
require("../../mcp/folder-save.js"); const F = WaffleFormat2, M = WaffleFormat2Model, RV = WaffleRevisions, P = WaffleProposal, Save = WaffleMCPFolderSave;
const ROOT = path.join(__dirname, "../fixtures/format-2"); const WINDOW = new Set(["revision", "revisions", "revisionStore", "revisionAssets", "revisionsUnavailable"]);
const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)).map(f => e.name + "/" + f) : [e.name]);
const compare = (p, args, host) => WaffleCommandsHeadless.run(p, "compare_revisions", args, host);
const loadHistory = (p, files, read) => {
  if (!read.revisionPacks.length) return; p.revisionStore = {};
  for (const ref of read.revisionPacks) Object.assign(p.revisionStore, M.revisionPackChunks(files.get(M.assetPath(ref)), ref));
};
const modelled = id => ({id, name: "Modelled", footprint: {name: "Modelled", shapes: [], pads: [{kind: "pad", number: "1", shape: "round", x: 0, y: 0, w: 1, h: 1, layer: "Top"}],
  model3d: {file: "body.step", stepText: "ISO-10303-21;\nEND-ISO-10303-21;\n"}}});
async function recoveredProject() {
  const autosave = WaffleAutosave.create({indexedDB: null, serializer: null, schedule() {}, localStorage: fakeStorage()});
  let p = JSON.parse(fs.readFileSync(path.join(ROOT, "../compat/projects/v1.4-schematic-canvas.waffle")));
  autosave.attach({project: () => p, isDirty: () => true, revision: () => 1, info() {}, registerAction() {}, async replaceProject(q) { p = q; return true; }});
  const saved = await autosave.flush(); p = Waffle.project("Starter"); assert.ok(await autosave.restore(saved.id)); Waffle.validate(p); return p;
}
require("../support/async-suite.cjs")(async () => {
  // Failed folder provider does not leak; "working" ID/letter collision; ID shadowing letter
  const first = Waffle.project("First", []), second = Waffle.project("Second", []), a = RV.freeze(first), b = RV.freeze(second);
  const closed = {designFiles() { throw Error("First folder closed"); }};
  assert.ok(compare(first, {before: a.id, after: a.id}, closed).identical && compare(second, {before: b.id}).identical);
  assert.throws(() => compare(first, {before: "working", after: a.id}, closed), /First folder closed/);
  for (const collision of ["id", "letter"]) {
    const p = WaffleParts.example(); RV.start(p, {letter: collision === "letter" ? "WORKING" : "A"}); if (collision === "id") p.revision.id = "working";
    const saved = RV.freeze(p); RV.newFrom(p); p.documents[0].items.find(i => i.ref === "U1").dnp = true; Waffle.validate(p);
    assert.deepEqual([RV.find(p, "working"), RV.bom(p).parts, RV.bom(p, {revision: saved}).parts], [saved, 6, 7]);
    checkThrows([[() => RV.bom(p, {revision: "working"}), /ambiguous/], [() => compare(p, {before: "working"}), /ambiguous/], [() => RV.newFrom(p, "working"), /ambiguous/]]);
    assert.ok(!compare(p, {before: saved}).identical); RV.newFrom(p, saved); assert.equal(RV.bom(p).parts, 7);
  }
  {
    const p = WaffleParts.example(); RV.start(p); p.revision.id = "B";
    const r1 = RV.freeze(p); RV.newFrom(p); const r2 = RV.freeze(p), stale = {...r2, id: r1.id}; RV.newFrom(p); const before = clone(p);
    assert.deepEqual([RV.find(p, "B"), RV.find(p, {letter: "B", root: r2.root})], [r1, r2]);
    checkThrows([() => RV.find(p, {letter: "B", root: r1.root}), () => RV.bom(p, {revision: stale}), () => compare(p, {before: stale}),
      () => RV.newFrom(p, stale), () => RV.setStatus(p, stale, "obsolete")].map(f => [f, /snapshot/]));
    assert.deepEqual(p, before);
  }

  // Foreign chunks, bad files/timestamps, autosave-recovered legacy projects without project ID
  const draft = Waffle.project("First", []), swapped = clone(draft), pin = RV.freeze(swapped), renamed = clone(swapped); renamed.name = "Renamed";
  const select = (project, id = pin.id) => WaffleProjectSelection.resolve({project: first}, {release: true,
    children: s => s.path.length ? [] : [{id: "card", project, revision: id, variant: null}]})[1];
  assert.equal(select(renamed).source.id, draft.id); pin.root = b.root; Object.assign(swapped.revisionStore, second.revisionStore); Waffle.validate(swapped);
  const mismatch = /different project/, proposal = P.build(draft, swapped).proposal; const files = M.revisionFiles(RV.frozenDesign(second, b.date)), untouched = clone(draft);
  checkThrows([[() => select(swapped), mismatch], [() => compare(swapped, {before: pin.id, after: pin.id}), mismatch],
    [() => P.inspect(proposal, draft), mismatch], [() => P.applyChecked(draft, proposal, {validate: Waffle.validate}), mismatch],
    [() => RV.freeze(draft, {files}), mismatch], [() => RV.freeze(draft, {files: {...files, manifestPath: "Absent.waffle"}}), /missing its project manifest/],
    [() => RV.freeze(draft, {time: "broken"}), RangeError]]);
  assert.deepEqual(draft, untouched); RV.start(draft, {notes: "keep"}); assert.throws(() => RV.freeze(draft, {files, notes: "oops"}), mismatch); assert.equal(draft.revision.notes, "keep");
  const ids = new Set();
  for (const release of [true, false]) {
    const p = await recoveredProject(); assert.equal(p.id, undefined); if (!release) RV.start(p);
    p.documents[0].items.push({id: "image", kind: "image", x: 0, y: 0, w: 5, h: 5, name: "logo.png", src: "data:image/png;base64,bG9nbw=="}); p.library.push(modelled("modelled"));
    const before = clone(p), save = opts => release ? RV.freeze(p, opts) : RV.newFrom(p, undefined, opts);
    checkThrows([[() => save({files}), mismatch], [() => save({files: {...files, manifestPath: "Absent.waffle"}}), /missing its project manifest/]]); assert.deepEqual(p, before); save();
    if (!release) { p.documents[0].items.pop(); p.library.pop(); }
    const entry = p.revisions[0], conv = M.fromEditor(p), disk = new Map(conv.files.map(({path: fp, file}) => [fp, F.serialize(file)]));
    for (const asset of [...conv.assets, ...conv.models]) disk.set(asset.path, asset.bytes); const named = M.revisionAssetPaths([entry]);
    assert.deepEqual([named.map(f => f.split("/")[0]).sort(), named.filter(f => !disk.has(f))], [["assets", "models"], []]);
    const reopened = M.projectOfFiles(disk, conv.manifestPath); loadHistory(reopened, disk, M.manifest(conv.manifest));
    Waffle.validate(reopened); RV.checkSnapshots(reopened, reopened.revisionStore, {});
    assert.deepEqual([RV.designOf(reopened, entry).id, reopened.id, M.fromEditor(reopened).manifest.header.id, WaffleRevisionRecord.locked(reopened)], [reopened.id, p.id, p.id, release]);
    ids.add(p.id); assert.throws(() => M.fromEditor(reopened, {projectId: Waffle.id()}), /original project ID/); delete p.id;
    const old = RV.encode(M.revisionFiles({...before, revision: RV.designOf(reopened, entry).revision})); entry.root = old.root; p.revisionStore = Object.fromEntries(old.chunks);
    if (!release) p.documents[0].name = "Unsaved edits"; const unbound = clone(p);
    checkThrows([[() => M.fromEditor(p), /original project ID/], [() => P.applyChecked(p, P.build(p, {...p, id: Waffle.id()}).proposal, {validate: Waffle.validate}), /project ID/],
      ...(!release ? [[() => RV.freeze(p), /project ID is missing/], [() => RV.freezeEntry(p, entry), /project ID is missing/]] : [])]);
    assert.deepEqual(p, unbound);
  }
  assert.equal(ids.size, 2);

  // Duplicate manifest chunks, wrong letter root, unversioned snapshots, copied two-window drafts/releases, legacy ID-less read, nested "revision" key
  const own = M.revisionFiles(RV.frozenDesign(draft, b.date)); own.files.push({...files.files.find(f => f.path === files.manifestPath), path: own.manifestPath});
  const dup = RV.encode(own), dupPrj = clone(renamed); dupPrj.revisions[0].root = dup.root; dupPrj.revisionStore = Object.fromEntries(dup.chunks);
  assert.throws(() => select(dupPrj), /duplicate.*manifest/i); RV.checkSnapshots(dupPrj, dupPrj.revisionStore, {}); assert.ok(dupPrj.revisionsUnavailable?.length);
  assert.throws(() => RV.freeze(draft, {files: own}), /duplicate.*manifest/i); const wrongLetter = clone(renamed); RV.newFrom(wrongLetter); wrongLetter.documents[0].name = "Edited";
  const previous = clone(wrongLetter), later = RV.freeze(wrongLetter); assert.equal(select(wrongLetter, later.id).source.revision.letter, "B");
  later.root = wrongLetter.revisions[0].root; Waffle.validate(wrongLetter);
  checkThrows([() => select(wrongLetter, later.id), () => RV.compare(wrongLetter, pin.id, later.id),
    () => P.inspect(P.build(previous, wrongLetter).proposal, previous), () => RV.newFrom(wrongLetter, later)].map(f => [f, /Rev B.*Rev A/]));
  RV.checkSnapshots(swapped, swapped.revisionStore, {}); assert.match(swapped.revisionsUnavailable[0].reason, mismatch);
  for (const revision of [undefined, {letter: "A"}, {letter: "A", status: "released"}]) {
    const q = clone(renamed), snap = RV.encode(M.revisionFiles({...untouched, revision})); q.revisions[0].root = snap.root; q.revisionStore = Object.fromEntries(snap.chunks);
    if (revision?.status) assert.equal(select(q).source.revision.letter, "A"); else assert.throws(() => select(q), /not released/);
  }
  {
    const p = WaffleParts.example(), orig = RV.start(p); p.documents[0].name = "Unsaved in the other window"; RV.newFrom(p);
    const [entry] = p.revisions; Object.assign(entry, {id: Waffle.id(), letter: "C", from: orig.letter, fromId: orig.id}); const oldRoot = entry.root, before = clone(p);
    assert.equal(RV.designOf(p, entry).documents[0].name, "Unsaved in the other window");
    checkThrows([[() => RV.designOf({...p, revisions: [{...entry, fromId: "other"}]}, entry), /frozen copy/], [() => RV.freezeEntry(p, entry), /Open Rev C.*review.*before releasing/]]);
    assert.deepEqual(p, before); RV.switchTo(p, entry); assert.deepEqual([p.revision.id, p.documents[0].name], [entry.id, "Unsaved in the other window"]);
    const rel = RV.freeze(p); assert.ok(rel.root !== oldRoot && select(p, rel.id).source.revision.id === entry.id);
  }
  {
    const p = WaffleParts.example(); p.documents[0].name = "Copied release"; const entry = RV.freeze(p, {notes: "original"}); RV.newFrom(p); p.documents[0].name = "Local edits";
    Object.assign(entry, {id: Waffle.id(), letter: "C", from: entry.letter, fromId: entry.id});
    checkThrows([[() => select(p, entry.id), /Start from/], [() => RV.compare(p, entry), /Start from/]]);
    for (const patch of [{fromId: "wrong"}, {from: "Other"}, {notes: "edited"}, {date: "2000-01-01"}]) {
      const q = clone(p); Object.assign(q.revisions[0], patch); assert.throws(() => RV.newFrom(q, entry), /frozen copy/); assert.equal(q.revisions.length, 1);
    }
    const d = RV.newFrom(p, entry); assert.ok(d.status === "draft" && d.id !== entry.id);
    assert.deepEqual([p.documents[0].name, RV.designOf(p, "B").documents[0].name], ["Copied release", "Local edits"]); assert.throws(() => select(p, entry.id), /Start from/);
    assert.equal(select(p, RV.freeze(p).id).source.revision.id, p.revision.id);
  }
  const legacy = clone(renamed); delete legacy.id; assert.equal(RV.designOf(legacy, pin.id).id, draft.id);
  {
    const project = Waffle.project("Demo", []); RV.start(project); project.parameters = {key: "revision", Fab: "Vendor A"};
    const edited = clone(project); edited.parameters.Fab = "Vendor B"; RV.freeze(edited); const {proposal: prop} = P.build(project, edited), orig = clone(project);
    assert.throws(() => P.applyChecked(project, {...prop, ops: prop.ops.filter(P.revisionEdit)}, {validate: Waffle.validate}), /does not match its frozen copy/);
    assert.deepEqual(project, orig); assert.ok(RV.keepDraft(project, M.revisionFiles(project), {also: [M.revisionFiles(RV.frozenDesign(edited))]}));
  }

  // Every format-2 fixture: snapshot bytes == saved bytes, Start from / park-reopen fidelity, opaque & model preservation, drafts relabel
  const fixtures = JSON.parse(fs.readFileSync(path.join(ROOT, "projects.json"), "utf8")), seen = [], opaqueSeen = [];
  for (const {directory, manifest} of fixtures) {
    const dir = path.join(ROOT, directory), fMap = new Map(walk(dir).map(f => [f, new Uint8Array(fs.readFileSync(path.join(dir, f)))]));
    const root = M.parse(fMap.get(manifest), {kind: "project"}); if (root.readOnly) { seen.push(directory + " (read-only)"); continue; }
    const read = M.manifest(root), members = new Map();
    for (const ref of read.members) if (fMap.has(ref.path) && (F.documentSuffix[ref.kind] || ref.kind === "library" || ref.kind === "block"))
      members.set(ref.path, M.parse(fMap.get(ref.path), {kind: ref.kind, id: ref.id}));
    const opaque = new Map(read.members.filter(ref => ref.kind === "opaque" && fMap.has(ref.path)).map(ref => [ref.path, fMap.get(ref.path)]));
    const saved = {root, manifest: read, version: "fidelity", files: members, opaque,
      packIndex: read.revisionPacks.map(ref => ({ref, hashes: Object.keys(M.revisionPackChunks(fMap.get(M.assetPath(ref)), ref))}))};
    let before = M.projectOfFiles(fMap, manifest); if (read.releases.length) before.releaseDescriptors = M.releaseDescriptors(read.releases);
    before = clone(before); loadHistory(before, fMap, read); const designFiles = p => Save.designFiles(saved, before, p, manifest), p = clone(before);
    if (!RV.working(p) || WaffleRevisionRecord.locked(p)) RV.newFrom(p, null, {letter: RV.nextLetter(p)});
    const planned = designFiles(p), ownSnap = RV.snapshot(p, RV.frozenDesign(p, "2026-12-20"), null, planned);
    for (const f of ownSnap.files) if (f.path !== manifest) assert.deepEqual(Buffer.from(f.bytes), Buffer.from(fMap.get(f.path)), directory + ": " + f.path);
    const held = new Set(ownSnap.files.map(f => f.path));
    for (const ref of read.members) if (ref.kind !== "import-index" && fMap.has(ref.path)) assert.ok(held.has(ref.path), directory + ": " + ref.path);
    if (opaque.size) opaqueSeen.push(directory + " (" + [...opaque.keys()].join(", ") + ")"); const toApprove = clone(p), draftId = RV.working(p).id;
    const entry = RV.freeze(p, {date: "2026-12-20", time: 1, files: planned, checks: [{id: "drc", status: "pass"}]}); if (draftId) assert.equal(entry.id, draftId);
    const relProp = P.build(toApprove, p).proposal; P.inspect(relProp, toApprove); assert.deepEqual(P.prepare(toApprove, relProp, Waffle.validate).project, p);
    P.applyReviewed(toApprove, relProp, {edit: fn => fn()}); assert.deepEqual(toApprove, p);
    RV.checkWorkingRelease(toApprove); RV.setStatus(toApprove, entry.id, "obsolete"); RV.checkWorkingRelease(toApprove); assert.ok(compare(p, {before: entry.id}, {designFiles}).identical);
    RV.newFrom(p, entry.id, {letter: RV.nextLetter(p)});
    const assertRestored = (prj, label) => {
      const rest = clone(prj); for (const k of WINDOW) { if (before[k] === undefined) delete rest[k]; else rest[k] = before[k]; }
      const ops = P.diff(before, rest); assert.deepEqual(ops.map(o => o.target + " " + (o.path || []).join(".") + " " + (o.id || "")), [], directory + ": " + label);
      assert.deepEqual(Save.plan(saved, before, rest, manifest, ops), [], directory + ": save after " + label);
    };
    assertRestored(p, "Start from"); const q = clone(before); if (!RV.working(q) || WaffleRevisionRecord.locked(q)) RV.newFrom(q, null, {letter: RV.nextLetter(q)});
    const parked = RV.working(q); RV.newFrom(q, null, {files: designFiles(q)});
    const parkedId = RV.find(q, parked.letter).id; assert.ok(parkedId && (!parked.id || parkedId === parked.id));
    RV.switchTo(q, parked.letter, {files: designFiles(q)}); assert.equal(RV.working(q).id, parkedId); assertRestored(q, "Reopening parked draft");
    if (!root.newer) {
      const r = clone(before); if (!RV.working(r) || WaffleRevisionRecord.locked(r)) RV.newFrom(r, null, {letter: RV.nextLetter(r)});
      r.library.push(modelled(Waffle.id())); RV.newFrom(r, null, {files: designFiles(r)}); r.library.pop();
      const writes = new Set(Save.plan(saved, before, r, manifest, P.diff(before, r)).map(e => e.path)), names = M.revisionAssetPaths(r.revisions);
      assert.ok(names.some(f => f.startsWith("models/") && !fMap.has(f))); assert.deepEqual(names.filter(f => !fMap.has(f) && !writes.has(f)), []);
    }
    if (directory === "drafts") {
      const prj = clone(read.project), {id, root: origRoot} = RV.find(prj, "B"); RV.relabel(prj, id, "B.1"); const edited = F.edit(root, M.manifestEdits(root, prj));
      const settingIds = f => [...f.records()].filter(r => r.kind === "projectSetting").map(r => [r.key, r.id]); assert.deepEqual(settingIds(edited), settingIds(root));
      const reopened = M.projectOfFiles(new Map(fMap).set(manifest, F.serialize(edited)), manifest); reopened.revisionStore = {...before.revisionStore};
      assert.deepEqual([RV.find(reopened, "B.1").root, RV.designOf(reopened, id).revision.id, RV.designOf(reopened, id).revision.letter], [origRoot, id, "B.1"]);
      const sw = clone(reopened); RV.find(sw, id).root = RV.find(sw, "A").root; assert.throws(() => RV.designOf(sw, id), /draft/i);
      RV.switchTo(reopened, id, {files: designFiles(reopened)});
      assert.deepEqual([reopened.revision.id, reopened.revision.letter, reopened.revision.fromId, RV.find(reopened, "C").id, RV.nextLetter(reopened)],
        [id, "B.1", RV.find(before, "A").id, before.revision.id, "E"]);
    }
    seen.push(directory);
  }
  for (const name of ["forward-bytes", "future", "workshop", "notebook", "query-parameter", "drafts", "revision-without-status"]) assert.ok(seen.includes(name));
  assert.ok(opaqueSeen.some(x => x.startsWith("future"))); console.log("revision-fidelity: ok (" + seen.join(", ") + ")");
}, {exit: true});
