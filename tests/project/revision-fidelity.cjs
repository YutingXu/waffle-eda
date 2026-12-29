"use strict";
// A revision's snapshot is the design as a save would leave it (third review of #577), on every format-2 fixture:
//  - the snapshot's files are the saved files with the design's edits written as a save writes them (MCP's planner,
//    mcp/folder-save.js designFiles): nothing renumbered or rewritten that a save would not touch;
//  - Release, then Start from that revision, gives back the design exactly: every document, library, rule and setting
//    (rule IDs included), so a save after it leaves the folder's files byte-identical to a plain save;
//  - a design compares identical with its own revision, including forward-bytes (foreign numbers a full write refuses)
//    and future (a 2.2 project opened read-write);
//  - a save writes every file a revision names, also when the design no longer uses it: an image or a 3D model that was
//    never saved.
// Run: node tests/project/revision-fidelity.cjs
const assert = require("node:assert/strict");
const WaffleCommandsHeadless = require("../support/command-host.cjs");
const fs = require("node:fs");
const path = require("node:path");
for (const m of ["uuid-v7", "model", "project-session", "parts", "bom", "source-file", "zip", "zipjs-deflate", "format-2-models", "translator-provenance", "format-2-codec", "format-2-upgrades",
  "format-2-units", "format-2-values", "format-2-model", "revisions", "proposal", "collab-crdt", "widget-fallback", "widget-catalogue", "sheet-widgets", "table-data",
  "table-format", "diff", "legacy-command-contract", "commit", "headless-keeper", "commands-headless"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
require("../../mcp/folder-save.js");
require("../../app/shell/workbench/nav-common.js");
require("../../app/shell/project-io-staging/autosave.js");
const F = WaffleFormat2, M = WaffleFormat2Model, RV = WaffleRevisions, P = WaffleProposal, Save = WaffleMCPFolderSave;
const ROOT = path.join(__dirname, "../fixtures/format-2");
const clone = v => JSON.parse(JSON.stringify(v));
const WINDOW = new Set(["revision", "revisions", "revisionStore", "revisionAssets", "revisionsUnavailable"]);
const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)).map(f => e.name + "/" + f) : [e.name]);

function loadHistory(p, files, read) {
  if (!read.revisionPacks.length) return;
  p.revisionStore = {};
  for (const ref of read.revisionPacks) Object.assign(p.revisionStore, M.revisionPackChunks(files.get(M.assetPath(ref)), ref));
}

// A definition whose 3D model is in memory only.
const modelled = id => ({id, name: "Modelled", footprint: {name: "Modelled", shapes: [], pads: [{kind: "pad", number: "1", shape: "round", x: 0, y: 0, w: 1, h: 1, layer: "Top"}],
  model3d: {file: "body.step", stepText: "ISO-10303-21;\nEND-ISO-10303-21;\n"}}});

async function recoveredProject() {
  const storage = new Map();
  const autosave = WaffleAutosave.create({indexedDB:null, serializer:null, schedule() {},
    localStorage:{getItem:k => storage.get(k) ?? null, setItem:(k,v) => storage.set(k,v), removeItem:k => storage.delete(k)}});
  let p = JSON.parse(fs.readFileSync(path.join(ROOT, "../compat/projects/v1.4-schematic-canvas.waffle")));
  autosave.attach({project:() => p, isDirty:() => true, revision:() => 1, info() {}, registerAction() {},
    async replaceProject(q) { p = q; return true; }});
  const saved = await autosave.flush();
  p = Waffle.project("Starter");
  assert.ok(await autosave.restore(saved.id));
  Waffle.validate(p);
  return p;
}

require("../support/async-suite.cjs")(async () => {
  // A failed request must not leave its folder provider installed for the next session.
  const first = Waffle.project("First", []), second = Waffle.project("Second", []);
  const a = RV.freeze(first), b = RV.freeze(second);
  const closed = {designFiles() { throw Error("First folder closed"); }};
  const compare = (p, args, host) => WaffleCommandsHeadless.run(p, "compare_revisions", args, host);
  assert.ok(compare(first, {before: a.id, after: a.id}, closed).identical);
  assert.throws(() => compare(first, {before: "working", after: a.id}, closed), /First folder closed/);
  assert.ok(compare(second, {before: b.id}).identical);

  // "working" can be a native ID or a literal label. Explicit revision records remain unambiguous.
  for (const collision of ["id", "letter"]) {
    const p = WaffleParts.example();
    RV.start(p, {letter:collision === "letter" ? "WORKING" : "A"});
    if (collision === "id") p.revision.id = "working";
    const saved = RV.freeze(p);
    RV.newFrom(p);
    p.documents[0].items.find(item => item.ref === "U1").dnp = true;
    Waffle.validate(p);
    assert.equal(RV.find(p, "working"), saved);
    assert.equal(RV.bom(p).parts, 6);
    assert.equal(RV.bom(p, {revision:saved}).parts, 7);
    assert.throws(() => RV.bom(p, {revision:"working"}), /ambiguous/);
    assert.throws(() => compare(p, {before:"working"}), /ambiguous/);
    assert.ok(!compare(p, {before:saved}).identical);
    assert.throws(() => RV.newFrom(p, "working"), /ambiguous/);
    RV.newFrom(p, saved);
    assert.equal(RV.bom(p).parts, 7);
  }

  // The first ID shadows the second letter. Explicit records still have to match their own root.
  {
    const p = WaffleParts.example();
    RV.start(p);
    p.revision.id = "B";
    const first = RV.freeze(p);
    RV.newFrom(p);
    const second = RV.freeze(p), stale = {...second, id:first.id};
    RV.newFrom(p);
    const before = clone(p);
    assert.equal(RV.find(p, "B"), first);
    assert.equal(RV.find(p, {letter:"B", root:second.root}), second);
    assert.throws(() => RV.find(p, {letter:"B", root:first.root}), /snapshot/);
    assert.throws(() => RV.bom(p, {revision:stale}), /snapshot/);
    assert.throws(() => compare(p, {before:stale}), /snapshot/);
    assert.throws(() => RV.newFrom(p, stale), /snapshot/);
    assert.throws(() => RV.setStatus(p, stale, "obsolete"), /snapshot/);
    assert.deepEqual(p, before);
  }

  // Valid chunks from another project must not satisfy an ID-only release pin or a proposal.
  const draft = Waffle.project("First", []), swapped = clone(draft), pin = RV.freeze(swapped);
  const select = (project, id = pin.id) => WaffleProjectSelection.resolve({project: first}, {release: true,
    children: s => s.path.length ? [] : [{id:"card", project, revision:id, variant:null}]})[1];
  const renamed = clone(swapped);
  renamed.name = "Renamed";
  assert.equal(select(renamed).source.id, draft.id, "a renamed copy still owns its snapshots");
  pin.root = b.root;
  Object.assign(swapped.revisionStore, second.revisionStore);
  Waffle.validate(swapped);
  const mismatch = /different project/;
  assert.throws(() => select(swapped), mismatch);
  assert.throws(() => compare(swapped, {before:pin.id, after:pin.id}), mismatch);
  const proposal = P.build(draft, swapped).proposal;
  assert.throws(() => P.inspect(proposal, draft), mismatch);
  assert.throws(() => P.applyChecked(draft, proposal, {validate:Waffle.validate}), mismatch);
  const files = M.revisionFiles(RV.frozenDesign(second, b.date));
  const untouched = clone(draft);
  assert.throws(() => RV.freeze(draft, {files}), mismatch);
  assert.throws(() => RV.freeze(draft, {files:{...files,manifestPath:"Absent.waffle"}}), /missing its project manifest/);
  assert.deepEqual(draft, untouched, "a failed release does not start revision tracking");
  assert.throws(() => RV.freeze(draft, {time:"broken"}), RangeError);
  assert.deepEqual(draft, untouched, "a rejected timestamp cannot lock the project or add chunks");
  RV.start(draft, {notes:"keep"});
  assert.throws(() => RV.freeze(draft, {files, notes:"oops"}), mismatch);
  assert.equal(draft.revision.notes, "keep");

  // Autosave can restore an older design without a project ID. Its first release or park must survive first save.
  const ids = new Set();
  for (const release of [true, false]) {
    const p = await recoveredProject();
    assert.equal(p.id, undefined);
    if (!release) RV.start(p);
    p.documents[0].items.push({id: "image", kind: "image", x: 0, y: 0, w: 5, h: 5, name: "logo.png", src: "data:image/png;base64,bG9nbw=="});
    p.library.push(modelled("modelled"));
    const before = clone(p);
    const save = options => release ? RV.freeze(p, options) : RV.newFrom(p, undefined, options);
    assert.throws(() => save({files}), mismatch);
    assert.throws(() => save({files:{...files, manifestPath:"Absent.waffle"}}), /missing its project manifest/);
    assert.deepEqual(p, before);
    save();
    if (!release) { p.documents[0].items.pop(); p.library.pop(); }
    const entry = p.revisions[0], conv = M.fromEditor(p);
    const disk = new Map(conv.files.map(({path, file}) => [path, F.serialize(file)]));
    for (const asset of [...conv.assets, ...conv.models]) disk.set(asset.path, asset.bytes);
    const named = M.revisionAssetPaths([entry]);
    assert.deepEqual(named.map(f => f.split("/")[0]).sort(), ["assets", "models"]);
    assert.deepEqual(named.filter(f => !disk.has(f)), [], "the first save writes every file its revision names");
    const reopened = M.projectOfFiles(disk, conv.manifestPath);
    loadHistory(reopened, disk, M.manifest(conv.manifest));
    Waffle.validate(reopened);
    RV.checkSnapshots(reopened, reopened.revisionStore, {});
    assert.equal(RV.designOf(reopened, entry).id, reopened.id);
    assert.equal(reopened.id, p.id);
    assert.equal(M.fromEditor(reopened).manifest.header.id, p.id);
    assert.equal(WaffleRevisionRecord.locked(reopened), release);
    ids.add(p.id);
    assert.throws(() => M.fromEditor(reopened, {projectId:Waffle.id()}), /original project ID/);

    // Recreate a pre-fix autosave with a seeded snapshot and no owner. A guessed ID would orphan its history.
    delete p.id;
    const old = RV.encode(M.revisionFiles({...before, revision:RV.designOf(reopened, entry).revision}));
    entry.root = old.root;
    p.revisionStore = Object.fromEntries(old.chunks);
    if (!release) p.documents[0].name = "Unsaved edits";
    const unbound = clone(p);
    assert.throws(() => M.fromEditor(p), /original project ID/);
    const rebound = {...p, id: Waffle.id()};
    assert.throws(() => P.applyChecked(p, P.build(p, rebound).proposal, {validate: Waffle.validate}), /project ID/);
    if (!release) {
      assert.throws(() => RV.freeze(p), /project ID is missing/);
      assert.throws(() => RV.freezeEntry(p, entry), /project ID is missing/);
    }
    assert.deepEqual(p, unbound);
  }
  assert.equal(ids.size, 2);

  // Two valid manifest chunks under one path must never disagree between listing and selection.
  const own = M.revisionFiles(RV.frozenDesign(draft, b.date));
  const other = files.files.find(f => f.path === files.manifestPath);
  own.files.push({...other, path:own.manifestPath});
  const duplicate = RV.encode(own), duplicateProject = clone(renamed);
  duplicateProject.revisions[0].root = duplicate.root;
  duplicateProject.revisionStore = Object.fromEntries(duplicate.chunks);
  assert.throws(() => select(duplicateProject), /duplicate.*manifest/i);
  RV.checkSnapshots(duplicateProject, duplicateProject.revisionStore, {});
  assert.ok(duplicateProject.revisionsUnavailable?.length);
  assert.throws(() => RV.freeze(draft, {files:own}), /duplicate.*manifest/i);
  const wrongLetter = clone(renamed);
  RV.newFrom(wrongLetter);
  wrongLetter.documents[0].name = "Edited";
  const previous = clone(wrongLetter), later = RV.freeze(wrongLetter);
  assert.equal(select(wrongLetter, later.id).source.revision.letter, "B");
  later.root = wrongLetter.revisions[0].root;
  Waffle.validate(wrongLetter);
  assert.throws(() => select(wrongLetter, later.id), /Rev B.*Rev A/);
  assert.throws(() => RV.compare(wrongLetter, pin.id, later.id), /Rev B.*Rev A/);
  assert.throws(() => P.inspect(P.build(previous, wrongLetter).proposal, previous), /Rev B.*Rev A/);
  assert.throws(() => RV.newFrom(wrongLetter, later), /Rev B.*Rev A/, "an existing parent's root cannot masquerade as a copied release");
  RV.checkSnapshots(swapped, swapped.revisionStore, {});
  assert.match(swapped.revisionsUnavailable[0].reason, mismatch);

  // An unversioned snapshot is readable as a design but cannot stand in for a release.
  for (const revision of [undefined, {letter:"A"}, {letter:"A", status:"released"}]) {
    const q = clone(renamed), entry = q.revisions[0];
    const snap = RV.encode(M.revisionFiles({...untouched, revision}));
    entry.root = snap.root;
    q.revisionStore = Object.fromEntries(snap.chunks);
    if (revision?.status) assert.equal(select(q).source.revision.letter, "A", "old releases without a revision ID remain valid");
    else assert.throws(() => select(q), /not released/);
  }

  // Earlier two-window saves copied the index record under a fresh ID while keeping the old draft's root.
  {
    const p = WaffleParts.example(), original = RV.start(p);
    p.documents[0].name = "Unsaved in the other window";
    RV.newFrom(p);
    const [entry] = p.revisions;
    Object.assign(entry, {id:Waffle.id(), letter:"C", from:original.letter, fromId:original.id});
    const oldRoot = entry.root;
    assert.equal(RV.designOf(p, entry).documents[0].name, "Unsaved in the other window");
    assert.throws(() => RV.designOf({...p, revisions:[{...entry, fromId:"other"}]}, entry), /frozen copy/);
    const before = clone(p);
    assert.throws(() => RV.freezeEntry(p, entry), /Open Rev C.*review.*before releasing/);
    assert.deepEqual(p, before, "the unreviewed copy stays parked");
    RV.switchTo(p, entry);
    assert.equal(p.revision.id, entry.id);
    assert.equal(p.documents[0].name, "Unsaved in the other window");
    const released = RV.freeze(p);
    assert.notEqual(released.root, oldRoot);
    assert.equal(select(p, released.id).source.revision.id, entry.id);
  }

  // A release copied the same way can seed a draft for inspection. Its old ID cannot satisfy a release pin.
  {
    const p = WaffleParts.example();
    p.documents[0].name = "Copied release";
    const entry = RV.freeze(p, {notes:"original"});
    RV.newFrom(p);
    p.documents[0].name = "Local edits";
    Object.assign(entry, {id:Waffle.id(), letter:"C", from:entry.letter, fromId:entry.id});
    assert.throws(() => select(p, entry.id), /Start from/);
    assert.throws(() => RV.compare(p, entry), /Start from/);
    for (const patch of [{fromId:"wrong"}, {from:"Other"}, {notes:"edited"}, {date:"2000-01-01"}]) {
      const q = clone(p);
      Object.assign(q.revisions[0], patch);
      assert.throws(() => RV.newFrom(q, entry), /frozen copy/);
      assert.equal(q.revisions.length, 1);
    }
    const draft = RV.newFrom(p, entry);
    assert.equal(draft.status, "draft");
    assert.notEqual(draft.id, entry.id);
    assert.equal(p.documents[0].name, "Copied release");
    assert.equal(RV.designOf(p, "B").documents[0].name, "Local edits");
    assert.throws(() => select(p, entry.id), /Start from/);
    const released = RV.freeze(p);
    assert.equal(select(p, released.id).source.revision.id, released.id);
  }

  const legacy = clone(renamed);
  delete legacy.id;
  assert.equal(RV.designOf(legacy, pin.id).id, draft.id, "older projects without an ID can still read their snapshots");

  // A nested key called "revision" is still part of the design, both for approval and for keeping unsaved work.
  {
    const project = Waffle.project("Demo", []);
    RV.start(project);
    project.parameters = {key:"revision", Fab:"Vendor A"};
    const edited = clone(project);
    edited.parameters.Fab = "Vendor B";
    RV.freeze(edited);
    const {proposal} = P.build(project, edited), original = clone(project);
    const release = {...proposal, ops: proposal.ops.filter(P.revisionEdit)};
    assert.throws(() => P.applyChecked(project, release, {validate:Waffle.validate}), /does not match its frozen copy/);
    assert.deepEqual(project, original);
    assert.ok(RV.keepDraft(project, M.revisionFiles(project), {also:[M.revisionFiles(RV.frozenDesign(edited))]}));
  }
  const fixtures = JSON.parse(fs.readFileSync(path.join(ROOT, "projects.json"), "utf8"));
  const seen = [], opaqueSeen = [];
  for (const {directory, manifest} of fixtures) {
    const dir = path.join(ROOT, directory), files = new Map(walk(dir).map(f => [f, new Uint8Array(fs.readFileSync(path.join(dir, f)))]));
    const root = M.parse(files.get(manifest), {kind: "project"});
    if (root.readOnly) { seen.push(directory + " (read-only here: no release)"); continue; }
    const read = M.manifest(root), members = new Map();
    for (const ref of read.members) if (files.has(ref.path) && (F.documentSuffix[ref.kind] || ref.kind === "library" || ref.kind === "block"))
      members.set(ref.path, M.parse(files.get(ref.path), {kind: ref.kind, id: ref.id}));
    const opaque = new Map(read.members.filter(ref => ref.kind === "opaque" && files.has(ref.path)).map(ref => [ref.path, files.get(ref.path)]));
    const saved = {root, manifest: read, version: "fidelity", files: members, opaque,
      packIndex: read.revisionPacks.map(ref => ({ref, hashes: Object.keys(M.revisionPackChunks(files.get(M.assetPath(ref)), ref))}))};
    let before = M.projectOfFiles(files, manifest);
    if (read.releases.length) before.releaseDescriptors = M.releaseDescriptors(read.releases);
    before = clone(before); // (as a session holds it: plain JSON)
    loadHistory(before, files, read);
    const designFiles = p => Save.designFiles(saved, before, p, manifest);
    const p = clone(before);
    if (!RV.working(p) || WaffleRevisionRecord.locked(p)) RV.newFrom(p, null, {letter: RV.nextLetter(p)});
    // The snapshot of the design as saved is the saved files (the manifest less its history rows and with the
    // revision record it is frozen as).
    const planned = designFiles(p), own = RV.snapshot(p, RV.frozenDesign(p, "2026-12-20"), null, planned);
    for (const f of own.files) if (f.path !== manifest) assert.deepEqual(Buffer.from(f.bytes), Buffer.from(files.get(f.path)), directory + ": " + f.path + " is the saved file");
    // No part of the design is left out: every member, of a kind this build knows or not (opaque, carried as saved).
    const held = new Set(own.files.map(f => f.path));
    for (const ref of read.members) if (ref.kind !== "import-index" && files.has(ref.path)) assert.ok(held.has(ref.path), directory + ": the snapshot holds " + ref.path);
    if (opaque.size) opaqueSeen.push(directory + " (" + [...opaque.keys()].join(", ") + ")");
    const toApprove = clone(p), draftId = RV.working(p).id;
    const entry = RV.freeze(p, {date: "2026-12-20", time: 1, files: planned, checks: [{id: "drc", status: "pass"}]});
    if (draftId) assert.equal(entry.id, draftId, directory + ": release keeps the draft ID");
    // Release approval sees the same editor projection even for members a first save cannot rewrite.
    const release = P.build(toApprove, p).proposal;
    P.inspect(release, toApprove);
    const prepared = P.prepare(toApprove, release, Waffle.validate);
    assert.deepEqual(prepared.project, p, directory + ": preparation preserves the saved projection");
    // Applied as reviewed, so the release may lock it. prepare has checked the projection above (members a first save
    // cannot rewrite, which the editor's full validation would normalize), so this applies it as prepare's apply does.
    P.applyReviewed(toApprove, release, {edit: fn => fn()});
    assert.deepEqual(toApprove, p, directory + ": approval preserves all native snapshot chunks");
    RV.checkWorkingRelease(toApprove);
    RV.setStatus(toApprove, entry.id, "obsolete");
    RV.checkWorkingRelease(toApprove);
    // It compares identical with the working design.
    const c = WaffleCommandsHeadless.run(p, "compare_revisions", {before: entry.id}, {designFiles});
    assert.ok(c.identical, directory + ": a revision compares identical with its design");
    // Start from it: the design comes back exactly, so a save writes only the revision records.
    RV.newFrom(p, entry.id, {letter: RV.nextLetter(p)});
    function assertRestored(project, label) {
      const restored = clone(project);
      for (const k of WINDOW) { if (before[k] === undefined) delete restored[k]; else restored[k] = before[k]; }
      const ops = P.diff(before, restored);
      if (ops.length && process.env.FIDELITY_TRACE) console.log(directory, JSON.stringify(ops).slice(0, 600));
      assert.deepEqual(ops.map(o => o.target + " " + (o.path || []).join(".") + " " + (o.id || "")), [], directory + ": " + label + " gives the design back exactly");
      assert.deepEqual(Save.plan(saved, before, restored, manifest, ops), [], directory + ": and a save after it writes nothing else");
    }
    assertRestored(p, "Start from");

    // Park the open draft, then open it again using the same native planner as a release.
    const q = clone(before);
    if (!RV.working(q) || WaffleRevisionRecord.locked(q)) RV.newFrom(q, null, {letter: RV.nextLetter(q)});
    const parked = RV.working(q);
    RV.newFrom(q, null, {files: designFiles(q)});
    const parkedId = RV.find(q, parked.letter).id;
    assert.ok(parkedId, "older drafts receive an ID when first parked");
    if (parked.id) assert.equal(parkedId, parked.id);
    RV.switchTo(q, parked.letter, {files: designFiles(q)});
    assert.equal(RV.working(q).id, parkedId, directory + ": reopening keeps the draft ID");
    assertRestored(q, "Reopening a parked draft");

    // (A newer project refuses the new definition.)
    if (!root.newer) {
      const r = clone(before), definition = modelled(Waffle.id());
      if (!RV.working(r) || WaffleRevisionRecord.locked(r)) RV.newFrom(r, null, {letter: RV.nextLetter(r)});
      r.library.push(definition);
      RV.newFrom(r, null, {files: designFiles(r)});
      r.library.pop();
      const writes = new Set(Save.plan(saved, before, r, manifest, P.diff(before, r)).map(e => e.path)), names = M.revisionAssetPaths(r.revisions);
      assert.ok(names.some(f => f.startsWith("models/") && !files.has(f)), directory + ": the parked draft names the model");
      assert.deepEqual(names.filter(f => !files.has(f) && !writes.has(f)), [], directory + ": the save writes every file its revisions name");
    }

    if (directory === "drafts") {
      // Relabel the parked draft in its native setting. Its packed manifest still has the old label.
      const project = clone(read.project), {id, root: original} = RV.find(project, "B");
      RV.relabel(project, id, "B.1");
      const edited = F.edit(root, M.manifestEdits(root, project));
      const settingIds = file => [...file.records()].filter(r => r.kind === "projectSetting").map(r => [r.key, r.id]);
      assert.deepEqual(settingIds(edited), settingIds(root));
      const reopened = M.projectOfFiles(new Map(files).set(manifest, F.serialize(edited)), manifest);
      reopened.revisionStore = {...before.revisionStore};
      assert.equal(RV.find(reopened, "B.1").root, original);
      const relabelled = RV.designOf(reopened, id).revision;
      assert.deepEqual([relabelled.id, relabelled.letter], [id, "B.1"]);
      const swapped = clone(reopened);
      RV.find(swapped, id).root = RV.find(swapped, "A").root;
      assert.throws(() => RV.designOf(swapped, id), /draft/i, "a released parent is not the parked draft");
      RV.switchTo(reopened, id, {files: designFiles(reopened)});
      assert.deepEqual([reopened.revision.id, reopened.revision.letter, reopened.revision.fromId], [id, "B.1", RV.find(before, "A").id]);
      assert.equal(RV.find(reopened, "C").id, before.revision.id);
      assert.equal(RV.nextLetter(reopened), "E", "the deleted draft's label stays issued");
    }
    seen.push(directory);
  }
  for (const name of ["forward-bytes", "future", "workshop", "notebook", "query-parameter", "drafts", "revision-without-status"]) assert.ok(seen.includes(name), name + " is covered");
  assert.ok(opaqueSeen.some(x => x.startsWith("future")), "a fixture with an opaque member is covered: " + opaqueSeen.join("; "));
  console.log("revision-fidelity: ok (" + seen.join(", ") + ")");
}, {exit: true});
