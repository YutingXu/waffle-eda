"use strict";
// Scope and acknowledgement of the editor's folder session with the real save planner and native ABI shape.
const assert = require("node:assert/strict"); const H = require("../support/project-test.cjs"), {encode, decode, loadApp, sha256, applySplice, withGlobals, engineWorker} = H;
loadApp("@format2", "format-2-closure", "folder-project-engine", "folder-project", "i18n", "editor-files", "diagnostics");
const F = WaffleFolderProjectEngine, C = WaffleFolderProject, codec = WaffleFormat2; const make = (header, children) => codec.create({formatVersion: "2.0", ...header}, children);
const model = {
  parse: codec.parse, dependencies: WaffleFormat2Model.dependencies, manifestField: WaffleFormat2Model.manifestField, manifestChanges: WaffleFormat2Model.manifestChanges,
  manifest: file => ({project: {id: file.header.id, name: file.header.name, documents: [], library: []}, members: codec.manifestMembers(file), entryDocument: file.header.entryDocument}),
  documentWithDependencies(file, {name}) {
    const items = [...file.records()]; return {owner: {...file.header, name, items}, dependencies: {libraries: items.filter(r => r.kind === "part").map(r => r.def), assets: []}};
  }, library: file => file.header, manifestEdits: (file, project) => project.name === file.header.name ? {} : {header: {...file.header, name: project.name}},
  documentEdits: (_, __, {put, remove}) => ({put, remove}), createDocument: d => make({id: d.id, kind: d.kind}, d.items.slice()), createLibrary: ({id, name}) => make({kind: "library", id, name}, [])
};
const wfOf = (hooks = {}) => engineWorker({codec, model, onBefore: hooks.before, onAfter: hooks.after}), wf = wfOf();
function mock({formatVersion = "2.0"} = {}) {
  const paths = new Map(), reads = [], writes = [], leases = new Set(), staged = new Map(), manifests = new Set(); let next = 0, gate, state, readGate;
  const manifest = "Fixture.waffle", doc = i => "Board " + i + ".wpcb", source = {id: "layout-library", kind: "library", path: "libraries/part.wlib"};
  const owners = Array.from({length: 6}, (_, i) => ({id: "doc-" + (i + 1), kind: "document", docKind: "pcb", name: "Board " + (i + 1), path: doc(i + 1)}));
  paths.set(manifest, codec.serialize(make({kind: "project", id: "project", name: "Fixture", entryDocument: "doc-1", formatVersion}, [...owners, source])));
  paths.set(source.path, codec.serialize(make({kind: "library", id: source.id, name: "Fixture part"}, [])));
  for (const r of owners) paths.set(r.path, codec.serialize(make({kind: "pcb", id: r.id}, [{kind: "part", id: "part-" + r.id, def: source.id, x: 0, y: 0}])));
  const host = {
    async folderReadLease() { const lease = "lease-" + (++next); leases.add(lease); return {lease}; }, async folderRead({lease, paths: req}) {
      assert.ok(leases.has(lease)); reads.push(...req); if (readGate && req.includes(readGate.path)) await readGate.done;
      if (formatVersion !== "2.0" && !manifests.has(lease)) { assert.equal(req[0], manifest); manifests.add(lease); }
      return {files: req.filter(p => paths.has(p)).map(p => ({path: p, bytes: paths.get(p), length: paths.get(p).length, sha256: sha256(paths.get(p))}))};
    }, async folderRelease({lease}) { assert.ok(leases.delete(lease)); }, async folderReadAsset({lease, ownerId, assetToken, assetRef, offset, length}) {
      assert.ok(leases.has(lease)); assert.equal(ownerId, "doc-2");
      const bytes = assetToken ? staged.get(assetToken) : paths.get("assets/" + assetRef.sha256), cut = bytes.subarray(offset, offset + length);
      return {data: F.dataOf(cut), offset, length: cut.length, eof: offset + cut.length === bytes.length};
    }, async folderLocalState({localState: next}) { if (next) state = next; else return state; }, async folderCommit({plan}) {
      writes.push(plan); if (gate) await gate; const result = new Map();
      for (const item of plan) {
        const before = paths.get(item.path); assert.equal(item.expected, before ? sha256(before) : null);
        if (item.remove) result.set(item.path, null);
        else if (item.assetToken) result.set(item.path, staged.get(item.assetToken));
        else if (item.data) result.set(item.path, F.bytesOf(item));
        else { assert.ok(item.splice && item.splice.base === item.expected); result.set(item.path, encode(applySplice(decode(before), item.splice.edits))); }
      }
      for (const [p, b] of result) if (b) paths.set(p, b); else paths.delete(p);
      return {saved: true, transaction: "save-" + writes.length, hashes: Object.fromEntries([...result].map(([p, b]) => [p, b ? sha256(b) : null]))};
    }, async folderClose() { assert.equal(leases.size, 0); }
  };
  return {host, paths, reads, writes, manifest, doc, staged, open: {grant: "root", manifest, name: "Fixture"},
    hold(p) { gate = p; }, holdRead(p) { let rel; readGate = {path: p, done: new Promise(r => { rel = r; })}; return () => { readGate = null; rel(); }; }};
}
const withMock = async (opts, setup, fn) => {
  const m = mock(opts); if (setup) setup(m); const p = await C.open(m.open, {host: m.host, workerFactory: m.wf || wf}); try { await fn(m, p); } finally { await p.close(); }
};
require("../support/async-suite.cjs")(async () => {
  // 1-6: missing library, outside-removed members, truncated library, overlapping closure/nav, manifest read race, outside lib+part+rename.
  await withMock({}, m => {
    const other = {id: "other-library", kind: "library", path: "libraries/other.wlib"}, root = codec.parse(m.paths.get(m.manifest));
    m.paths.set(m.manifest, codec.serialize(codec.create(root.header, [...root.records(), other])));
    m.paths.set(other.path, codec.serialize(make({kind: "library", id: other.id, name: "Other part"}, [])));
    m.paths.set(m.doc(1), codec.serialize(codec.edit(codec.parse(m.paths.get(m.doc(1))), {put: [{kind: "part", id: "d1", ref: "D1", def: other.id, x: 4, y: 0}]})));
    m.paths.delete("libraries/part.wlib");
  }, async (_m, p) => {
    assert.deepEqual([p.project.library.map(d => d.id), p.loadedDocument("doc-1")?.items.filter(i => i.kind === "part").map(i => i.def).sort(), p.initialDiagnostic],
      [["other-library"], ["layout-library", "other-library"], "Board 1.wpcb: part-doc-1 uses library definition layout-library, which is missing from the project folder."]);
    await assert.rejects(p.requireClosure({purpose: "compare"}), /Board 1\.wpcb: part-doc-1 uses library definition layout-library/);
  });
  await withMock({}, null, async (m, p) => {
    const told = [], diagnostics = []; p.on((k, d) => { if (k === "outside") told.push(d); if (k === "diagnostic") diagnostics.push(d.message); });
    for (const id of ["doc-2", "doc-3"]) { await p.ensureDocument(id); p.record([{id, kind: "pcb", put: [{...p.loadedDocument(id).items[0], x: 7}]}]); }
    const root = codec.parse(m.paths.get(m.manifest)), gone = new Set(["layout-library", "doc-1", "doc-2", "doc-3"]);
    m.paths.set(m.manifest, codec.serialize(codec.create(root.header, [...root.records()].filter(r => !gone.has(r.id)))));
    const ps = [m.manifest, "libraries/part.wlib", m.doc(1), m.doc(2), m.doc(3)]; for (const x of ps.slice(1)) m.paths.delete(x); await p.synchronize(ps); await p.synchronize(ps);
    assert.deepEqual([told, diagnostics, p.project.documents.map(d => d.id), p.getDocumentRef("doc-1"), p.documents().map(d => d.id), p.getDocumentRef("layout-library").missing],
      [[{notice: "2 documents were removed from the project outside Waffle: Board 1, part.", edited: [{id: "doc-2", name: "Board 2"}, {id: "doc-3", name: "Board 3"}], conflicts: []}],
        [], ["doc-2", "doc-3"], undefined, ["doc-4", "doc-5", "doc-6", "doc-2", "doc-3"], true]);
    assert.ok(p.project.library.some(d => d.id === "layout-library") && p.conflicts.size === 0);
    p.record([{id: "doc-1", kind: "pcb", put: [{id: "part-doc-1", kind: "part", def: "layout-library", x: 3, y: 0}]}]); assert.equal(p.modified("doc-1"), false);
    const [replaced, notice] = told[0].edited, doc = p.project.documents.find(d => d.id === notice.id), shown = p.project.documents.find(d => d.id === replaced.id);
    p.record([{id: replaced.id, kind: shown.kind, owner: {...shown, items: shown.items.map(i => ({...i, x: 7}))}}]); assert.equal(p.reviewRemoved(replaced), null);
    const pending = p.discardRemoved([notice]); p.record([{id: doc.id, kind: doc.kind, put: [{...doc.items[0], x: 8}]}]);
    assert.deepEqual([await pending, p.modified("doc-3")], [null, true]); const reviewed = p.reviewRemoved(notice); assert.ok(reviewed && reviewed !== notice);
    assert.deepEqual([await p.discardRemoved([reviewed], () => false), await p.discardRemoved([reviewed]), p.project.documents.map(d => d.id)], [null, 1, ["doc-2"]]);
    await p.save({all: true});
    assert.deepEqual([codec.parse(m.paths.get(m.doc(2))).get("part-doc-2").x, codec.parse(m.paths.get(m.manifest)).get("doc-2")?.path,
      !!codec.parse(m.paths.get(m.manifest)).get("layout-library"), m.paths.has(m.doc(3)), p.getDocumentRef("doc-2")?.path, p.dirty], [7, m.doc(2), true, false, m.doc(2), false]);
  });
  await withMock({}, m => { const b = m.paths.get("libraries/part.wlib"); m.paths.set("libraries/part.wlib", b.subarray(0, b.length - 1)); }, async (_m, p) => {
    assert.match(p.initialDiagnostic, /^libraries\/part\.wlib: A native file needs [^:;]*final LF\.$/);
    await assert.rejects(p.requireClosure({purpose: "compare"}), e => {
      assert.match(e.message, /; libraries\/part\.wlib: A native file needs [^:;]*final LF\./); assert.doesNotMatch(e.message, /wpcb: A native file/); return true;
    });
  });
  await withMock({}, null, async (m, p) => {
    const release = m.holdRead(m.doc(2)), closure = p.requireClosure({purpose: "compare"}), nav = p.ensureDocument("doc-2");
    await H.tick(20); release(); const [, owner] = await Promise.all([closure, nav]);
    assert.deepEqual([p.project.documents.filter(d => d.id === "doc-2").length, p.project.documents.find(d => d.id === "doc-2")], [1, owner]);
  });
  let manifestGate = null;
  await withMock({}, m => { m.wf = wfOf({before: async op => { if (op === "manifest" && manifestGate) await manifestGate.done; }}); }, async (m, p) => {
    const root = codec.parse(m.paths.get(m.manifest)); m.paths.set(m.manifest, codec.serialize(codec.create({...root.header, name: "Renamed outside"}, [...root.records()])));
    let release; manifestGate = {done: new Promise(r => { release = r; })}; const reading = p.synchronize([m.manifest]); await H.tick(20);
    p.record([{id: p.project.id, kind: "project", settings: {...p.project, documents: undefined, library: undefined, name: "Named here"}}]);
    p.project.name = "Named here"; release(); manifestGate = null; await reading; assert.deepEqual([p.project.name, p.dirty], ["Named here", true]);
  });
  await withMock({}, null, async (m, p) => withGlobals({WaffleFormat2Model: undefined}, async () => {
    const led = {id: "led", kind: "library", path: "libraries/led.wlib"}, root = codec.parse(m.paths.get(m.manifest));
    m.paths.set(m.manifest, codec.serialize(codec.create({...root.header, name: "Renamed fixture"}, [...root.records(), led])));
    m.paths.set(led.path, codec.serialize(make({kind: "library", id: led.id, name: "LED"}, [])));
    m.paths.set(m.doc(1), codec.serialize(codec.edit(codec.parse(m.paths.get(m.doc(1))), {put: [{kind: "part", id: "d1", def: led.id, x: 4, y: 0}]})));
    await p.synchronize([m.manifest, led.path, m.doc(1)]);
    assert.ok(p.project.name === "Renamed fixture" && p.project.documents[0].items.some(i => i.def === led.id) && p.project.library.some(d => d.id === led.id) && p.ownerReady("doc-1"));
  }));

  // 7. Deferred undo record (`settle`)
  {
    const using = async run => {
      const disk = mock(), replies = new Map(); let waiting = null; const settle = () => { const r = waiting; waiting = null; r?.(); };
      const p = await C.open(disk.open, {host: disk.host, settle, workerFactory: wfOf({after: op => { const fn = replies.get(op); replies.delete(op); fn?.(); }})});
      const board = p.project.documents[0], bp = disk.doc(1), part = () => board.items.find(i => i.id === "part-doc-1");
      const edit = x => { settle(); const next = {...part(), x}; board.items[board.items.indexOf(part())] = next; waiting = () => p.record([{id: board.id, kind: board.kind, put: [next]}]); };
      const written = b => codec.parse(b).get("part-doc-1").x;
      const outside = async y => {
        const f = codec.parse(disk.paths.get(bp)); disk.paths.set(bp, codec.serialize(codec.edit(f, {put: [{...f.get("part-doc-1"), y}]})));
        await p.synchronize([bp]); await p.synchronize([]);
      };
      try { await run({disk, p, board, path: bp, part, edit, written, outside, waits: () => !!waiting, after: (op, fn) => replies.set(op, fn), onDisk: () => written(disk.paths.get(bp))}); }
      finally { await p.close(); }
    };
    await using(async ({p, board, edit, waits, onDisk, disk}) => {
      edit(1); p.documents(); p.loadedDocument(board.id); p.ownerReady(board.id); p.completeFor("project");
      assert.deepEqual([p.recordedDirty, waits(), p.modified(board.id)], [false, true, true]);
      edit(2); await p.save({documentId: board.id}); assert.deepEqual([onDisk(), p.dirty], [2, false]);
      edit(3); let release; disk.hold(new Promise(r => { release = r; })); const wc = disk.writes.length, saving = p.save({all: true});
      while (disk.writes.length === wc) await H.tick(); edit(4); release(); disk.hold(); await saving;
      assert.deepEqual([onDisk(), p.dirty], [3, true]); await p.save({all: true}); assert.equal(onDisk(), 4);
    });
    await using(async ({p, path: bp, edit, written, after}) => {
      edit(1); assert.equal(written(F.bytesOf((await p.copyTo("Copy.waffle")).plan.find(r => r.path === bp))), 1);
      after("copy", () => edit(2)); await assert.rejects(p.copyTo("Copy.waffle"), /changed while preparing the copy/);
    });
    await using(async ({p, board, edit, after}) => {
      await p.requireClosure(); after("savedOwners", () => edit(1)); assert.equal((await p.savedOwners()).has(board.id), false);
      edit(2); await assert.rejects(p.resolveGitOwner(board.id, "", () => [], () => {}), /any edits to this document/);
    });
    await using(async ({p, board, part, edit, after, outside}) => {
      after("finishRead", () => edit(1)); await outside(5); assert.deepEqual([p.conflicts.has(board.id), part().x], [true, 1]);
      after("acceptExternal", () => edit(2)); await assert.rejects(p.resolveConflict(board.id, "disk"), /changed during review/);
      assert.equal(part().x, 2); edit(3); await p.resolveConflict(board.id, "keep"); assert.deepEqual([p.conflicts.size, p.dirty, p.project.documents[0].items[0].x], [0, true, 3]);
    });
    await using(async ({p, board, part, edit, after}) => {
      const putBack = owner => Object.assign(board, owner); edit(1); assert.deepEqual([await p.discardDocument(board.id, putBack), part().x, p.dirty], [true, 0, false]);
      edit(2); after("savedOwner", () => edit(3)); await assert.rejects(p.discardDocument(board.id, putBack), /changed during review/); assert.deepEqual([part().x, p.dirty], [3, true]);
    });
    if (process.versions.node) {
      const fs = require("node:fs"), app = require("node:path").resolve(__dirname, "../../app");
      assert.deepEqual(fs.readdirSync(app, {recursive: true}).filter(f => f.endsWith(".js"))
        .flatMap(f => (fs.readFileSync(app + "/" + f, "utf8").match(/\.recordedDirty\b/g) || []).map(() => f.replaceAll("\\", "/"))), ["shell/workbench/editor.js"]);
    }
    console.log("PASS Save, Save As, a review, a discard and an outside change see an edit whose record waits");
  }

  // 8-10: panel workspaceDocuments, prepareNativeCopy, pending folderLocalState.
  const panel = {kind: "document", docKind: "panel", id: "panel", name: "Assembly", path: "Assembly.wpanel"};
  await withMock({}, m => {
    const orig = codec.parse(m.paths.get(m.manifest)); m.paths.set(m.manifest, codec.serialize(codec.create(orig.header, [...orig.records(), panel])));
    m.paths.set(panel.path, codec.serialize(make({kind: "panel", id: panel.id, panel: {board: "doc-2"}}, [])));
  }, async (_m, project) => {
    const [assembly, source] = await project.workspaceDocuments(panel.id); assert.deepEqual([assembly.id, source.id], [panel.id, "doc-2"]);
    assembly.panel = {board: "doc-3", cells: {"0,1": {board: "doc-4"}}}; project.record([{id: assembly.id, kind: assembly.kind, settings: true}]);
    assert.deepEqual((await project.workspaceDocuments(panel.id)).map(r => r.id), [panel.id, "doc-3", "doc-4"]);
  });
  await withMock({}, null, async (m, p) => {
    const owner = {id: "exact-copy", name: "Future circuit", kind: "pcb", items: []}, fp = "Future circuit.wpcb";
    const bytes = encode(codec.canonical({kind: owner.kind, id: owner.id, formatVersion: "2.0", requires: ["future-overlay"], readerRequires: {"future-overlay": "2.8"}}) + "\r\n");
    const proof = {grant: "selected-source", sha256: sha256(bytes)}, add = {id: owner.id, kind: owner.kind, owner, name: owner.name};
    (await p.prepareNativeCopy(owner, owner.kind, bytes, proof))(); p.record([add]); await p.save({documentId: owner.id});
    assert.deepEqual([m.writes.at(-1)[0], m.paths.get(fp), p.canEdit(owner.id)], [{path: fp, expected: null, data: F.dataOf(bytes), nativeCopy: proof}, bytes, false]);
    p.record([{id: owner.id, kind: owner.kind, deleted: true}]); await p.save({all: true});
    assert.deepEqual([m.writes.at(-1)[0], m.paths.has(fp)], [{path: fp, expected: proof.sha256, remove: true, nativeCopy: proof}, false]);
    p.record([add]); await p.save({documentId: owner.id}); assert.deepEqual(m.paths.get(fp), bytes);
  });
  {
    const view = mock(); let restore; const state = new Promise(r => { restore = r; }); view.host.folderLocalState = () => state;
    const opening = C.open(view.open, {host: view.host, workerFactory: wf}); await H.tick(); const beforeRestore = view.reads.slice();
    restore({activeDocument: "doc-6"}); const restored = await opening;
    try {
      assert.deepEqual([beforeRestore, restored.activeId, view.reads], [[view.manifest], "doc-6", [view.manifest, view.doc(6), "libraries/part.wlib"]]);
      const active = restored.project.documents[0]; await restored.ensureDocument("doc-2"); assert.deepEqual(restored.project.documents.map(d => d.id), ["doc-2", "doc-6"]);
      const complete = await restored.requireClosure({purpose: "comparison"});
      assert.deepEqual([complete.documents.map(d => d.id), complete.documents[5], restored.activeId, restored.dirty],
        [["doc-1", "doc-2", "doc-3", "doc-4", "doc-5", "doc-6"], active, active.id, false]);
    } finally { await restored.close(); }
  }

  // 11. Main session lifecycle: open, activate, save, concurrent save, undo, assets, conflicts, copyTo, restoreMissing, reopen, v2.1, temporary.
  const disk = mock(), acks = []; let p; disk.host.finishedOpening = ok => acks.push(ok);
  await withGlobals({WaffleHost: disk.host}, async () => {
    const folderUI = async () => ({async open(f) { p = await C.open(f, {host: disk.host, workerFactory: wf}); return true; }});
    assert.deepEqual([await WaffleEditorFiles.open([{name: disk.manifest, folderProject: disk.open}], {}, {folderUI, folderContext: () => ({}), info() {}}), acks], [true, []]);
  });
  assert.deepEqual([disk.reads, p.project.documents.length, p.documents().length, p.activeId], [[disk.manifest, disk.doc(1), "libraries/part.wlib"], 1, 6, "doc-1"]);
  await p.activate("doc-2"); assert.deepEqual([disk.reads.slice(-1), p.project.documents.length], [[disk.doc(2)], 2]);
  await p.setView({activeDocument: "doc-2"}); assert.deepEqual([(await p.requireClosure({purpose: "compare"})).documents.length, p.dirty], [6, false]);
  const a = p.project.documents.find(d => d.id === "doc-1"), b = p.project.documents.find(d => d.id === "doc-2"), change = (d, x) => ({id: d.id, kind: d.kind, put: [{...d.items[0], x}]});
  const recording = WaffleDiagnostics.startPerformance(), counts = (c, op) => WaffleDiagnostics.performanceSnapshot().rows.find(r => r.component === c && r.operation === op)?.counts;
  assert.deepEqual([(await p.save()).clean, counts("save", "save")], [true, undefined]); p.record([change(a, 1)]); p.record([change(b, 2)]);
  let resume, posted; const handedOff = new Promise(r => { posted = r; }), hostCommit = disk.host.folderCommit;
  disk.host.folderCommit = payload => { posted(); return hostCommit(payload); }; disk.hold(new Promise(r => { resume = r; }));
  const first = p.save({documentId: a.id}); assert.deepEqual([p.pendingSave, counts("save", "save").queued], [true, 1]);
  p.record([change(a, 3)]); await handedOff; assert.deepEqual([counts("save", "save").ready, counts("save", "save").durable], [1, 0]);
  resume(); await first; disk.host.folderCommit = hostCommit;
  assert.deepEqual([counts("save", "save").durable, p.modified(a.id), p.modified(b.id), disk.writes[0].map(x => x.path), disk.writes[0][0].splice.edits.length],
    [1, true, true, [disk.doc(1)], 1]);
  p.record([change(a, 1)]); await p.save({documentId: a.id}); assert.deepEqual([disk.writes.length, p.modified(a.id), p.modified(b.id)], [1, false, true]);
  disk.host.folderCommit = async () => ({saved: false, error: "busy"}); await assert.rejects(p.save({documentId: b.id}), /busy/); disk.host.folderCommit = hostCommit;
  assert.deepEqual([counts("save", "save").durable, counts("save", "save").failed], [1, 1]);
  p.record([change(a, 4), change(b, 5)], {atomic: true}); assert.deepEqual([(await p.save({documentId: a.id})).needsSaveAll, counts("save", "save").cancelled], [true, 1]);
  await p.save({all: true}); assert.deepEqual(disk.writes[1].map(x => x.path).sort(), [disk.doc(1), disk.doc(2)]);
  const bytes = encode("photo"), assetRef = {sha256: sha256(bytes), mediaType: "image/png", byteLength: bytes.length}, assetPath = "assets/" + assetRef.sha256;
  disk.staged.set("one", bytes); assert.deepEqual((await p.readAsset({ownerId: b.id, assetRef, assetToken: "one"})).bytes, bytes);
  p.stageAttachment({ownerId: b.id, assetRef, assetToken: "one"}); p.record([{id: b.id, kind: b.kind, put: [{id: "asset", kind: "image", asset: assetRef, x: 0, y: 0}]}]);
  await p.save({documentId: b.id});
  assert.deepEqual([disk.writes[2].map(x => x.path), sha256(disk.paths.get(assetPath)), (await p.readAsset({ownerId: b.id, assetRef})).bytes], [[assetPath, disk.doc(2)], assetRef.sha256, bytes]);
  disk.paths.set(disk.doc(2), codec.serialize(codec.edit(codec.parse(disk.paths.get(disk.doc(2))), {put: [{id: "ext", kind: "label", x: 2, y: 0, text: "External"}]})));
  const otherRead = disk.reads.length; p.record([change(b, 6)]); await p.synchronize([disk.doc(2)]);
  assert.deepEqual([counts("project", "sync").completed, disk.reads.slice(otherRead), p.conflicts.has(b.id)], [1, [disk.manifest, disk.doc(2)], true]);
  await assert.rejects(p.save({documentId: b.id}), /resolve/i); assert.equal(counts("save", "save").failed, 2);
  const discard = p.resolveConflict(b.id, "disk"); p.record([change(b, 7)]); await assert.rejects(discard, /changed during review/); assert.ok(p.conflicts.has(b.id));
  p.record([change(b, 6)]); await p.resolveConflict(b.id, "merge");
  const merged = p.project.documents.find(d => d.id === b.id); assert.ok(merged.items.find(i => i.id === b.items[0].id).x === 6 && merged.items.some(i => i.id === "ext"));
  await p.save({documentId: b.id}); assert.deepEqual([disk.writes[3].map(x => x.path), p.metrics().lastSave.rowsEncoded], [[disk.doc(2)], 1]);
  const lease = await p.readLease(), closure = await p.requireClosure({purpose: "zip", saved: true, lease});
  assert.ok(closure.members.some(x => x.path === assetPath) && closure.project.documents.length === 6); await lease.release();
  const earlier = disk.paths.get(disk.doc(2)); p.record([change(b, 32)]);
  const copy = await p.copyTo("Different.waffle"), named = await p.copyTo("Bench copy.waffle", undefined, "Bench copy");
  assert.deepEqual([copy.projectId, copy.plan.some(r => r.path === "Different.waffle"), copy.plan.some(r => r.path === assetPath),
    codec.parse(F.bytesOf(copy.plan.find(r => r.path === disk.doc(2)))).get("part-doc-2").x, disk.paths.get(disk.doc(2)),
    codec.parse(F.bytesOf(copy.plan.find(r => r.path === "Different.waffle"))).header.name,
    codec.parse(F.bytesOf(named.plan.find(r => r.path === "Bench copy.waffle"))).header.name, p.project.name, p.modified(b.id)],
    ["project", true, true, 32, earlier, "Fixture", "Bench copy", "Fixture", true]);
  const missing = disk.doc(3), preserved = disk.paths.get(missing), told = []; const untell = p.on((k, d) => { if (k === "outside") told.push(...d.conflicts.map(c => c.id)); });
  disk.paths.delete(missing); await p.synchronize([missing]); await p.synchronize([missing]); untell(); assert.deepEqual([told, p.conflicts.has("doc-3")], [["doc-3"], true]);
  await assert.rejects(p.restoreMissing("doc-3", earlier), /id|identity/i); assert.equal(disk.paths.has(missing), false);
  assert.ok(await p.restoreMissing("doc-3") && !p.conflicts.has("doc-3")); assert.deepEqual(disk.paths.get(missing), preserved);
  const libPath = "libraries/part.wlib", kept = disk.paths.get(libPath); disk.paths.delete(libPath); await p.synchronize([libPath]);
  assert.ok(p.getDocumentRef("layout-library").missing && p.project.library.some(d => d.id === "layout-library"));
  assert.match(p.conflicts.get("layout-library")?.message ?? "", /^part is missing on disk\./);
  assert.ok(await p.restoreMissing("layout-library")); assert.deepEqual([disk.paths.get(libPath), p.getDocumentRef("layout-library").missing], [kept, undefined]);
  const workspace = {activeDocument: b.id, openTabs: [b.id], split: {doc: a.id, orientation: "right", ratio: 0.6}}; await p.setView(workspace); await p.close();
  const reopenedAt = disk.reads.length, reopened = await C.open(disk.open, {host: disk.host, workerFactory: wf});
  try { assert.deepEqual([reopened.activeId, reopened.localState, disk.reads.slice(reopenedAt)], [b.id, workspace, [disk.manifest, disk.doc(2), "libraries/part.wlib"]]); }
  finally { await reopened.close(); }
  await withMock({formatVersion: "2.1"}, null, async (future, versioned) => {
    assert.deepEqual(future.reads, [future.manifest, future.doc(1), "libraries/part.wlib"]);
    const nav = future.reads.length; await versioned.activate("doc-2"); assert.deepEqual(future.reads.slice(nav), [future.manifest, future.doc(2)]);
    const prev = codec.parse(future.paths.get(future.manifest)); future.paths.set(future.manifest, codec.serialize(codec.edit(prev, {header: {...prev.header, name: "Updated manifest"}})));
    await assert.rejects(versioned.activate("doc-3"), /manifest changed/i); assert.equal(versioned.activeId, "doc-2");
    await versioned.synchronize([future.manifest]); await versioned.activate("doc-3"); assert.equal(versioned.activeId, "doc-3");
  });
  const browser = mock(), temporary = await C.open({...browser.open, temporary: true}, {host: browser.host, workerFactory: wf});
  try {
    const {durable, completed} = counts("save", "save"); temporary.record([change(temporary.project.documents[0], 18)]); await temporary.save();
    assert.deepEqual([counts("save", "save").completed, counts("save", "save").durable], [completed + 1, durable]);
    recording.stop(); const stopped = WaffleDiagnostics.performanceSnapshot();
    temporary.record([change(temporary.project.documents[0], 19)]); await temporary.save(); assert.deepEqual(WaffleDiagnostics.performanceSnapshot(), stopped);
  } finally { await temporary.close(); recording.stop(); }
  // 12. WaffleEditorFiles translator registration inversion and leave-out safety (packages/translator-worker absent).
  {
    const prevReports = WaffleKernelHost.get("importReports");
    const dialogs = [], infos = [], needed = [];
    const leaveLazy = {forAction: () => null, peekAction: () => null, need: async n => { needed.push(n); throw Error("unexpected need: " + n); }};
    const fakeDoc = {createElement: tag => ({tag, textContent: "", setAttribute() {}, remove() {}, style: {setProperty() {}, removeProperty() {}}})};
    const fakeShell = {dialog(o) { dialogs.push(o.title); return {done: Promise.resolve("dismiss")}; }};
    try {
      WaffleEditorFiles.registerDesignOpener(null);
      WaffleEditorFiles.registerImportExporter(null);
      WaffleEditorFiles.registerTranslatorRegistry(null);
      WaffleKernelHost.provide("importReports", null);
      await withGlobals({WaffleLazy: leaveLazy, WaffleShell: fakeShell, document: fakeDoc}, async () => {
        assert.deepEqual(await WaffleEditorFiles.designMemberSuffixes(), [...WaffleEditorFiles.nativeMemberSuffixes],
          "leave-out designMemberSuffixes falls back cleanly to native suffixes");
        const opened = await WaffleEditorFiles.open([{name: "Board.kicad_pcb"}], {}, {host: {}, info: m => infos.push(m)});
        assert.equal(opened, false, "leave-out foreign open returns false without throwing");
        assert.match(infos.at(-1), /not available in this build/i);
        assert.equal(dialogs.at(-1), "Couldn’t open this file");
        await assert.rejects(WaffleEditorFiles.restoreImported({pending: {id: "s1", translator: "kicad", sourceKey: "k"}, model: {name: "M"}, entries: []}, {}),
          /not available in this build/i, "leave-out restoreImported rejects cleanly");
        let seenCanExport = null, choice = "cancel";
        const saveLazy = {
          forAction: () => null,
          peekAction: () => null,
          need: async n => n === "WaffleImportSaveView" ? {async firstSave(v) { seenCanExport = v.canExport; return choice; }} : assert.fail("unexpected " + n)
        };
        const state = {id: "s1", sourceKey: "k", translator: "kicad", formatLabel: "KiCad", canExport: true, sourceFile: {name: "B.kicad_pcb"}, entry: {scopeId: "s1"}, current: () => true, revision: () => 1};
        const saveHost = {project: () => ({name: "M"}), isDirty: () => true, revision: () => 1, info: m => infos.push(m), importSessionChanged() {}};
        await withGlobals({WaffleLazy: saveLazy}, async () => {
          assert.equal(await WaffleEditorFiles.saveImported(state, {}, {host: saveHost}), false);
          assert.equal(seenCanExport, false, "leave-out saveImported advertises canExport=false when exporter is absent");
          choice = "export";
          assert.equal(await WaffleEditorFiles.saveImported(state, {}, {host: saveHost}), false);
          assert.match(infos.at(-1), /Exporting to this format is not available/i);
        });
        assert.deepEqual(needed, []);
      });
      // Registered opener, registry and exporter work without WaffleLazy.need, and re-registering replaces cleanly.
      const calls = [];
      WaffleEditorFiles.registerDesignOpener({async open(sel) { calls.push(["open1", sel[0].name]); return true; }});
      WaffleEditorFiles.registerDesignOpener({async open(sel) { calls.push(["open2", sel[0].name]); return true; }});
      WaffleEditorFiles.registerTranslatorRegistry({list: () => [{group: "design", extensions: [".kicad_pcb", ".kicad_pro"], projectExtensions: [".kicad_pro"]}]});
      WaffleEditorFiles.registerImportExporter({async recall() { calls.push(["recall"]); return true; }, async exportImported() { calls.push(["export"]); return {status: "exported", name: "Out.kicad_pcb", revision: 1}; }});
      await withGlobals({WaffleLazy: leaveLazy, document: fakeDoc}, async () => {
        assert.deepEqual(await WaffleEditorFiles.designMemberSuffixes(), [...WaffleEditorFiles.nativeMemberSuffixes, ".kicad_pcb"]);
        assert.equal(await WaffleEditorFiles.open([{name: "Board.kicad_pcb"}], {}, {host: {}, info: m => infos.push(m)}), true);
      });
      assert.deepEqual(calls, [["open2", "Board.kicad_pcb"]]);
      // Synchronous peekAction resolves an already-loaded registry (for isCompanion) and opener even when register* was never called.
      WaffleEditorFiles.registerDesignOpener(null);
      WaffleEditorFiles.registerImportExporter(null);
      WaffleEditorFiles.registerTranslatorRegistry(null);
      {
        const peekStatus = [], peekDoc = {
          getElementById: () => ({parentNode: true, before() {}}),
          createElement: tag => ({tag, textContent: "", clientWidth: 0, setAttribute() {}, removeAttribute() {}, toggleAttribute() {}, remove() {}, style: {setProperty() {}, removeProperty() {}}})
        };
        const peekLazy = {
          forAction: () => null,
          peekAction: a => a === "open-translator-registry" ? [{isCompanion: n => /\.lst$/i.test(n)}]
            : a === "open-foreign" ? [{async open(sel) { calls.push(["peek-open", sel.map(f => f.name)]); return true; }}] : null,
          need: async n => assert.fail("unexpected need: " + n)
        };
        await withGlobals({WaffleLazy: peekLazy, document: peekDoc}, async () => {
          assert.equal(await WaffleEditorFiles.open([{name: "Variants.lst"}, {name: "MainBoard.dsn"}], {}, {host: {}, info: m => peekStatus.push(m)}), true);
        });
        assert.deepEqual(peekStatus, ["Opening MainBoard…"], "isCompanion skips companion file via synchronous peekAction without registerTranslatorRegistry");
        assert.deepEqual(calls.at(-1), ["peek-open", ["Variants.lst", "MainBoard.dsn"]]);
      }
      // Clearing registrations falls back to WaffleLazy.forAction -> WaffleLazy.need and importReports port.
      const loadedActions = [];
      const installed = [];
      const reportsStub = {installRetained: (a, e) => installed.push([a, e])};
      const regStub = {list: () => [{group: "design", extensions: [".schdoc"], projectExtensions: []}], get: id => id === "altium" ? {id: "altium", group: "design", label: "Altium", export: true} : null};
      const openerStub = {async open(sel) { calls.push(["lazy-open", sel[0].name]); return true; }};
      const actionLazy = {
        forAction: a => ({
          "open-foreign": ["WaffleOpenerStub"],
          "open-translator-registry": ["WaffleRegStub"],
          "import-report": ["WaffleReportsStub"]
        }[a] || null),
        peekAction: () => null,
        need: async mods => {
          loadedActions.push(mods[0]);
          if (mods[0] === "WaffleReportsStub") { WaffleKernelHost.provide("importReports", reportsStub); return [reportsStub]; }
          if (mods[0] === "WaffleRegStub") return [regStub];
          if (mods[0] === "WaffleOpenerStub") return [openerStub];
          throw Error("unexpected " + mods);
        }
      };
      await withGlobals({WaffleLazy: actionLazy, document: fakeDoc}, async () => {
        assert.deepEqual(await WaffleEditorFiles.designMemberSuffixes(), [...WaffleEditorFiles.nativeMemberSuffixes, ".schdoc"]);
        assert.equal(await WaffleEditorFiles.open([{name: "Board.PcbDoc"}], {}, {host: {}, info: m => infos.push(m)}), true);
        let restoredModel = null;
        const ok = await WaffleEditorFiles.restoreImported(
          {pending: {id: "s2", translator: "altium", sourceKey: "altium:1", sourceLabel: "Board.PcbDoc", inputs: [{name: "Board.PcbDoc"}]}, model: {name: "B"}, entries: [{scopeId: "s2"}]},
          {openProject: async m => { restoredModel = m; return true; }, fileSession: () => null, revision: () => 1}
        );
        assert.deepEqual([ok, restoredModel?.name, installed.length, loadedActions],
          [true, "B", 1, ["WaffleRegStub", "WaffleOpenerStub", "WaffleReportsStub", "WaffleRegStub"]]);
      });
    } finally {
      WaffleEditorFiles.registerDesignOpener(null);
      WaffleEditorFiles.registerImportExporter(null);
      WaffleEditorFiles.registerTranslatorRegistry(null);
      WaffleKernelHost.provide("importReports", prevReports);
    }
  }
  console.log("PASS visible-only folder open, six boards, coherent leases, document scope, Undo, concurrent Save, atomic asset and Save All");
});
