"use strict"; const assert = require("node:assert/strict"); const H = require("../support/project-test.cjs");
const {clone, loadApp, withGlobals, boardOf, track, wire, shelf, captureRestore, engineWorker, folderFromProject, openFolder, recordSettings} = H; H.ensureUUID();
if (!globalThis.WaffleFolderDrafts) loadApp("folder-drafts");
const D = globalThis.WaffleFolderDrafts, flush = s => s.flushDrafts({required: true}), sync = s => s.synchronize([], true), saveAll = s => s.save({all: true});
globalThis.WaffleLazy ??= {forContent: () => null, forProject: async () => {}};
async function restoreLayoutBlocks() {
  loadApp("i18n", "model", "project-session", "@format2", "leave-project", "folder-project", "folder-project-ui"); const A = Waffle, saved = A.project("Draft layout");
  const block = name => ({id: A.id(), format: "atrium-block", version: 1, name, size: [3, 2], library: [], items: [track("track", 1, {points: [[.5, 1], [2.5, 1]], net: "SIG"})]});
  const a = block("Saved block"), b = block("Saved owner"); saved.layoutBlocks = [a, b]; const bare = A.clone(saved), session = {project: saved}; let replaced;
  const host = {project: () => saved, edit: fn => fn(), replaceProject: async copy => (replaced = copy, true), markUnsaved() { assert.fail("original active"); }};
  const restore = await captureRestore(host, () => session), {documents, library, blobs, ...settings} = saved;
  const bundle = {header: {settings: {value: {...settings, notes: "From draft", layoutBlocks: [{...a, name: "Edited block"}, b]}}},
    rows: [{id: b.id, kind: "block", owner: {...b, name: "Edited owner"}}], originals: []};
  const names = v => v.layoutBlocks.map(r => r.name), origEdit = host.edit;
  host.edit = () => false; assert.equal(await restore({separate: false, session, bundle}), false); assert.deepEqual(saved, bare);
  host.edit = origEdit; assert.equal(await restore({separate: false, session, bundle}), true);
  assert.deepEqual([saved.notes, names(saved), await restore({separate: true, session, bundle: A.clone(bundle), copy: {project: bare}}), names(replaced)],
    ["From draft", ["Edited block", "Edited owner"], null, ["Edited block", "Edited owner"]]);
  for (const result of [saved, replaced]) {
    const layout = WaffleFormat2Model.fromEditor(result).files.find(r => r.path.endsWith("Edited block.wblock"));
    assert.ok(layout && WaffleFormat2Model.block(WaffleFormat2Model.parse(WaffleFormat2.serialize(layout.file), {kind: "block"})).name === "Edited block");
  }
}
async function recoverRevisions() {
  loadApp("i18n", "model", "@revisions", "leave-project", "folder-project", "folder-project-ui");
  const A = Waffle, RV = WaffleRevisions, saved = Object.assign(A.project("Draft revisions"), {id: "p1"});
  RV.start(saved, {letter: "A", date: "2026-12-01"}); RV.freeze(saved, {date: "2026-12-01", time: 1});
  const drafted = A.clone(saved); RV.setStatus(drafted, "A", "obsolete"); RV.newFrom(drafted, null, {date: "2026-12-02"});
  drafted.documents[1].items.push(track("t1", 0, {net: "N"})); RV.freeze(drafted, {date: "2026-12-02", time: 2}); const savedRevisions = A.clone(saved.revisions);
  for (const [lost, why] of [[false, "holds chunks"], [true, "chunks gone"]]) {
    const {documents, library, blobs, revisionStore, ...settings} = A.clone(drafted);
    const chunks = Object.fromEntries(Object.entries(revisionStore).filter(([h]) => !saved.revisionStore[h])); if (lost) delete chunks[Object.keys(chunks)[0]];
    const bundle = {header: {settings: {value: {...settings, revisionStore: chunks}}}, rows: [], originals: []};
    const project = A.clone(saved), session = {project, savedRevisions: () => A.clone(savedRevisions), revisionStore: async () => project.revisionStore};
    const notes = []; let revision = 0;
    const host = {project: () => project, revision: () => revision, edit: fn => fn(), info: m => notes.push(m), replaceProject: async () => true, markUnsaved() {}};
    const restore = await captureRestore(host, () => session); assert.equal(await restore({separate: false, session, bundle}), false); assert.deepEqual(project, saved);
    RV.newFrom(project, null); const pending = restore({separate: false, session, bundle}); revision++;
    assert.deepEqual([await pending, project.revisions, await restore({separate: false, session, bundle})], [false, savedRevisions, true], why);
    assert.deepEqual([project.revisions.map(r => r.letter + " " + r.status), RV.canon({...project.revisions[0], status: "released"}), notes],
      [lost ? ["A obsolete"] : ["A obsolete", "B released"], RV.canon(savedRevisions[0]),
        lost ? ["Rev B is a draft again: its frozen copy could not be read. The other changes are recovered."] : []], why);
    RV.packPlan(project, []); WaffleFormat2Model.fromEditor(project);
    if (lost) {
      const copy = {project: A.project("Copy")}, store = WaffleRevisionStore; notes.length = 0;
      await withGlobals({WaffleRevisionStore: undefined, WaffleRevisions: undefined,
        WaffleLazy: {async need(n) { assert.equal(n, "WaffleRevisionStore"); return globalThis.WaffleRevisionStore = store; }}}, async () => {
        const b = {...bundle, header: {settings: {value: {...settings, revisions: [settings.revisions[1]], revisionStore: {}}}}};
        await restore({separate: true, session, bundle: b, copy}); assert.deepEqual(copy.project.revisions, []); assert.match(notes.at(-1), /Recovered without Rev B/);
      });
    }
  }
}
async function recoverReleasedDraft(letter, expected, issued) {
  loadApp("@folder"); const design = Waffle.project("Private edit"), store = shelf(), RV = WaffleRevisionStore, board = boardOf(design);
  RV.start(design, {letter, notes: "Initial notes"}); let active, recovered;
  const restoreDraft = await captureRestore({project: () => active.project, edit: () => assert.fail("stale edit"), replaceProject: async p => (recovered = p, true)}, () => active);
  const files = (project, prev) => {
    const m = WaffleFormat2Model.fromEditor(project, {manifestPath: "Board.waffle", entryDocument: board.id}), src = new Map(prev);
    for (const r of m.files) if (r.path === m.manifestPath || !src.has(r.path)) src.set(r.path, WaffleFormat2.serialize(r.file)); for (const a of m.assets) src.set(a.path, a.bytes);
    return src;
  };
  const open = src => {
    const f = WaffleBrowserProject.create("Board.waffle", src); return openFolder({...f, draftScope: "same folder", temporary: false}, {host: f.host, draftStore: store, restoreDraft});
  };
  const source = files(design), writer = await open(source), reader = await open(source), item = track("private", 0, {net: "N"});
  writer.project.documents.find(d => d.id === board.id).items.push(item); writer.record([{id: board.id, kind: "pcb", put: [item]}]);
  if (issued) { RV.relabel(design, "working", issued); RV.relabel(design, "working", letter); } RV.freeze(design); const released = await open(files(design, source));
  try {
    for (const settings of [false, true]) {
      if (settings) { RV.setNotes(writer.project, "Private notes"); recordSettings(writer); } await flush(writer); active = reader;
      const [offer] = await reader.listDrafts(), id = reader.project.revision.id; assert.deepEqual([offer.state, released.project.revision.id], ["matches", id]);
      reader.project.revision.id = "another-id"; await assert.rejects(reader.resolveDraft(offer, "restore"), /separately/); reader.project.revision.id = id;
      active = released; assert.equal((await released.listDrafts())[0].state, "changed");
      await assert.rejects(released.resolveDraft(offer, "restore"), /separately/); assert.equal(released.dirty, false);
      await released.resolveDraft(offer, "separate"); Waffle.validate(recovered);
      assert.deepEqual([recovered.revision.status, recovered.revision.letter, recovered.revision.from, recovered.revision.fromId, recovered.revision.notes,
        recovered.revision.id !== id, recovered.documents.find(d => d.id === board.id).items.some(i => i.id === item.id), recovered.revisions],
        ["draft", expected, design.revision.letter, id, settings ? "Private notes" : "Initial notes", true, true, released.project.revisions]);
      const reopened = await open(files(recovered));
      try {
        assert.deepEqual(reopened.project.revision, recovered.revision); await reopened.revisionStore(); RV.newFrom(reopened.project, null);
        assert.deepEqual([reopened.project.revisions[0], reopened.project.revisions[1].status], [released.project.revisions[0], "draft"]);
      } finally { await reopened.close(); }
      assert.ok(writer.modified(board.id));
      if (settings) { offer.head.settings.value.revision.id = "different"; assert.equal((await reader.listDrafts())[0].state, "changed"); offer.head.settings.value.revision.id = id; }
      delete offer.head.workingId; assert.equal((await reader.listDrafts())[0].state, "changed");
    }
  } finally { for (const s of [writer, reader, released]) await s.close(); }
}
async function discardAndHeldChunks() {
  loadApp("@folder", "revision-store"); const design = Waffle.project("Private discard"), store = shelf(), board = boardOf(design);
  const {folder} = folderFromProject(design, {entryDocument: board.id, draftScope: "discard during draft"}); let during;
  const session = await openFolder(folder, {draftStore: store, workerFactory: engineWorker({
    onAfter: async op => { if (op === "draftOwners" && during) { const r = during; during = null; await r(); } }
  })});
  try {
    const live = session.project.documents.find(d => d.id === board.id), item = track("discarded"); live.items.push(item); session.record([{id: board.id, kind: "pcb", put: [item]}]);
    during = async () => {
      const ok = await session.discardDocument(board.id, () => { live.items.splice(live.items.indexOf(item), 1); session.record([{id: board.id, kind: "pcb", remove: [item.id]}]); return true; });
      assert.equal(ok, true);
    };
    await flush(session); assert.deepEqual([during, session.dirty, [...store.data.values()].flatMap(e => [...e.members.keys()])], [null, false, []]);
  } finally { await session.close(); }
  const RV = WaffleRevisionStore, d2 = Waffle.project("Held chunks"), b2 = boardOf(d2), s2 = shelf(), {folder: f2} = folderFromProject(d2, {entryDocument: b2.id});
  const open = async drafted => {
    const s = await openFolder(drafted ? {...f2, draftScope: "held chunks"} : f2, {draftStore: drafted ? s2 : undefined});
    await s.requireClosure({purpose: "test"}); await s.revisionStore(); return s;
  };
  const change = (s, fn) => { fn(s.project); recordSettings(s); }, one = await open(false); change(one, p => RV.start(p, {}));
  for (let n = 0; n < 2; n++) { const files = await one.designFiles(); change(one, p => RV.newFrom(p, null, {files})); } await saveAll(one);
  const two = await open(true), [a, b] = RV.list(two.project).filter(r => r.id !== two.project.revision.id);
  try {
    change(two, p => RV.freezeEntry(p, a.id)); const unsaved = Object.keys(two.project.revisionStore).filter(h => !(one.project.revisionStore || {})[h]); assert.ok(unsaved.length);
    change(one, p => RV.freezeEntry(p, b.id)); await saveAll(one); await sync(two); assert.ok(!two.project.revisionStore && two.dirty); await flush(two);
    const kept = Object.keys([...s2.data.values()][0].head.settings.value.revisionStore || {}); assert.deepEqual(unsaved.filter(h => !kept.includes(h)), []);
  } finally { await two.close(); await one.close(); }
}
async function restoredSheetSavedElsewhereThenUndone() {
  loadApp("@folder", "revision-store"); const design = Waffle.project("Unread deleted sheet"), board = boardOf(design);
  const {folder} = folderFromProject(design, {entryDocument: board.id, draftScope: "unread-deleted-869"}); const host = {...folder.host, folderClose() {}}, store = shelf();
  async function openWin() {
    let session, undoFn, redoFn, recovered;
    const rec = (docs, defs, deleted, restored) => session.record([
      ...docs.map(d => deleted ? {id: d.id, kind: d.kind, deleted: true} : {id: d.id, kind: d.kind, owner: clone(d), name: d.name, deleted: false}),
      ...defs.map(d => deleted ? {id: d.id, kind: "library", deleted: true} : {id: d.id, kind: "library", owner: clone(d), name: d.name, deleted: false})
    ], {atomic: true, ...(restored && {restored: true})});
    const restoreDraft = await captureRestore({project: () => session.project, info() {}, markUnsaved() {}, touchedAll: null, replaceProject: async p => (recovered = p, true), edit(fn) {
        const pd = new Set(session.project.documents.map(d => d.id)), pl = new Set(session.project.library.map(d => d.id)); fn();
        const addD = session.project.documents.filter(d => !pd.has(d.id)).map(clone), addL = session.project.library.filter(d => !pl.has(d.id)).map(clone); rec(addD, addL, false, false);
        undoFn = () => {
          for (const [l, xs] of [[session.project.documents, addD], [session.project.library, addL]])
            for (const x of xs) { const i = l.findIndex(y => y.id === x.id); if (i >= 0) l.splice(i, 1); }
          rec(addD, addL, true, true);
        };
        redoFn = () => { for (const d of addD) session.project.documents.push(clone(d)); for (const d of addL) session.project.library.push(clone(d)); rec(addD, addL, false, true); };
        return true;
      }}, () => session);
    session = await openFolder(folder, {host, draftStore: store, restoreDraft}); await session.requireClosure({purpose: "test"});
    return {session, undo: () => undoFn(), redo: () => redoFn(), get recovered() { return recovered; }};
  }
  const w1 = await openWin(), w2 = await openWin(), makeSheet = (id, name, ...items) => ({...Waffle.sheet("schematic", name), id, items});
  const docOf = (w, id) => w.session.project.documents.find(d => d.id === id);
  const publishAndRestore = async (w, sheet, defs = []) => {
    for (const def of defs) w2.session.project.library.push(def); w2.session.project.documents.push(sheet);
    w2.session.record([...defs.map(d => ({id: d.id, kind: "library", owner: clone(d), name: d.name, deleted: false})),
      {id: sheet.id, kind: "schematic", owner: clone(sheet), name: sheet.name, deleted: false}], {atomic: true});
    await flush(w2.session); const offer = (await w.session.listDrafts()).find(o => o.head.rows.some(r => r.id === sheet.id));
    assert.equal(offer.state, "matches"); await w.session.resolveDraft(offer, "restore");
  };
  try {
    const s2 = makeSheet("sheet-2-869", "Sheet 2", wire("w1", 0, {points: [[0, 0], [10, 0]]})); await publishAndRestore(w1, s2); assert.ok(docOf(w1, s2.id));
    const w2Wire = wire("w2", 0, {points: [[10, 0], [20, 0]]}); s2.items.push(w2Wire); w2.session.record([{id: s2.id, kind: "schematic", put: [clone(w2Wire)]}]);
    assert.equal((await saveAll(w2.session)).saved, true); await sync(w1.session); assert.ok(w1.session.conflicts.has(s2.id));
    await w1.session.requireClosure({purpose: "test"}); assert.ok(w1.session.conflicts.has(s2.id)); w1.undo(); assert.ok(!docOf(w1, s2.id) && w1.session.modified(s2.id));
    const t = track("t-after-undo", 0, {points: [[0, 0], [4, 0]]}); docOf(w1, board.id).items.push(t); w1.session.record([{id: board.id, kind: "pcb", put: [clone(t)]}]);
    await flush(w1.session); assert.ok(w1.session.draftMetrics().error === null && w1.session.draftMetrics().writes >= 1 && !docOf(w1, s2.id) && w1.session.modified(s2.id));
    assert.ok(!(await w1.session.designFiles()).files.some(f => f.path === "Sheet 2.wsch")); await assert.rejects(saveAll(w1.session), /Resolve the changed file before saving/);
    await assert.rejects(w1.session.copyTo("Copy.waffle"), /Sheet 2\.wsch changed on disk/);
    assert.deepEqual((await w2.session.requireClosure({saved: true, purpose: "test"})).project.documents.find(d => d.id === s2.id)?.items.map(i => i.id).sort(), ["w1", "w2"]);
    const visitor = await openWin();
    try {
      const [o] = await visitor.session.listDrafts(); assert.equal(o.state, "changed");
      await visitor.session.resolveDraft(o, "separate"); assert.ok(visitor.recovered.documents.find(d => d.id === board.id).items.some(i => i.id === t.id));
    } finally { await visitor.session.close(); }
    w1.redo(); const w3Wire = wire("w3", 5); docOf(w1, s2.id).items.push(w3Wire); w1.session.record([{id: s2.id, kind: "schematic", put: [clone(w3Wire)]}]);
    await flush(w1.session); assert.equal(w1.session.draftMetrics().error, null); w1.undo(); await flush(w1.session); assert.equal(w1.session.draftMetrics().error, null);
    await w1.session.resolveConflict(s2.id, "disk");
    assert.deepEqual([w1.session.conflicts.size, docOf(w1, s2.id).items.map(i => i.id).sort(), (await saveAll(w1.session)).saved], [0, ["w1", "w2"], true]);
    assert.ok((await w1.session.copyTo("Copy.waffle")).plan.some(p => p.path === "Sheet 2.wsch"));
    const w3 = await openWin(), s3 = makeSheet("sheet-3-869", "Sheet 3", wire("w10", 0, {points: [[0, 0], [6, 0]]}));
    try {
      await publishAndRestore(w3, s3); assert.equal((await saveAll(w2.session)).saved, true); await sync(w3.session); w3.undo(); w3.redo();
      const lw = wire("w11", 4, {points: [[0, 4], [4, 4]]}); docOf(w3, s3.id).items.push(lw); w3.session.record([{id: s3.id, kind: "schematic", put: [clone(lw)]}]);
      await w3.session.resolveConflict(s3.id, "keep"); assert.equal((await saveAll(w3.session)).saved, true);
      assert.ok((await w2.session.requireClosure({saved: true, purpose: "test"})).project.documents.find(d => d.id === s3.id).items.some(i => i.id === "w11"));
    } finally { await w3.session.close(); }
    const w4 = await openWin(), def4 = {id: "def-part-869", name: "Part 869", symbol: {shapes: [], pins: [{x: 0, y: 0, number: "1"}]},
      footprint: {name: "Part 869", shapes: [], pads: [{kind: "pad", number: "1", shape: "round", x: 0, y: 0, w: 1, h: 1, layer: "Top"}]}};
    const s4 = makeSheet("sheet-4-869", "Sheet 4", {id: "u-869", kind: "part", ref: "U99", value: "", def: def4.id, x: 1, y: 1, angle: 0, layer: "Top", pinNets: {}});
    try {
      await sync(w2.session); await publishAndRestore(w4, s4, [def4]); assert.equal((await saveAll(w2.session)).saved, true);
      await sync(w4.session); w4.undo(); await flush(w4.session); assert.equal(w4.session.draftMetrics().error, null);
      await w4.session.requireClosure({purpose: "release"}); assert.ok(!(await w4.session.designFiles()).files.some(f => f.path === "Sheet 4.wsch" || f.path.includes(def4.id)));
    } finally { await w4.session.close(); }
    for (const [id, name, mode] of [["sheet-5-869", "Sheet 5", "copy"], ["sheet-6-869", "Sheet 6", "manifest"]]) {
      const w = await openWin(), s = makeSheet(id, name, wire("w-" + id));
      try {
        await sync(w2.session); await publishAndRestore(w, s); assert.equal((await saveAll(w2.session)).saved, true);
        w.undo(); await sync(w.session); assert.equal(w.session.conflicts.size, 0); w.redo(); w.undo(); assert.equal(w.session.conflicts.size, 0);
        if (mode === "copy") {
          const surfaced = new Promise(res => { const off = w.session.on((ev, d) => { if (ev === "outside" && d.conflicts?.some(c => c.id === id)) { off(); res(true); } }); });
          await assert.rejects(w.session.copyTo("Copy.waffle"), /Sheet 5\.wsch changed on disk/); assert.equal(await surfaced, true);
        } else {
          w2.session.project.notes = "Manifest bump"; recordSettings(w2.session); assert.equal((await saveAll(w2.session)).saved, true);
          await w.session.synchronize([w.session.manifestPath], false);
        }
        assert.ok(w.session.conflicts.has(id));
      } finally { await w.session.close(); }
    }
  } finally { await w1.session.close(); await w2.session.close(); }
}
async function draftFailureWarningAndDiagnostics() {
  loadApp("@folder", "folder-project-ui");
  const design = Waffle.project("Draft warning"), board = boardOf(design), {folder} = folderFromProject(design, {entryDocument: board.id, draftScope: "draft-warning-869"});
  const store = shelf(), warnings = [], owners = [], hiddenOwners = []; let hides = 0, activeSession = null, adoptClose = null, lazyResolve = null;
  const recoverMock = {warning(_a, _h, t, o) { warnings.push(t); owners.push(o); }, hideWarning(o) { hides++; hiddenOwners.push(o); }}, prevLazy = globalThis.WaffleLazy;
  await withGlobals({document: {body: {}, visibilityState: "visible", addEventListener() {}, removeEventListener() {}}, WaffleRecover: recoverMock,
    WaffleLazy: {...prevLazy, boardRenderers: () => []}, WaffleUndoStore: {onAuthored: () => () => {}, reconcile: () => 0},
    WaffleJournal: {currentInstance: () => ({settleLater() {}})}, requestAnimationFrame: () => 0}, async () => {
    try {
      const host = {project: () => activeSession?.project, revision: () => 0, authoredRevision: () => 0, isStarter: () => true, isDirty: () => false,
        fileSession: () => ({}), info() {}, act() {}, prepareWorkbench: async () => {}};
      const ctx = {project: () => activeSession?.project, current: () => activeSession?.activeId, host: () => host, session: () => activeSession,
        derived: () => false, info() {}, dirty() {}, pending() {}, saving() {}, updated() {}, explorer() {}, outside: fn => fn(),
        leave: () => ({ask: async () => true, current: () => true, ready: async () => true, commit() {}, cancel() {}}),
        adopt(session, close) { activeSession = session; adoptClose = close; }};
      const prevFP = WaffleFolderProject;
      await withGlobals({WaffleFolderProject: {...prevFP, open: (f, opts) => prevFP.open(f, {...opts, draftStore: store, workerFactory: engineWorker()})}}, async () => {
        assert.equal(await WaffleFolderProjectUI.open({...folder, host: {...folder.host, folderAdopt: async () => true}}, ctx), true);
      });
      const session = activeSession, live = session.project.documents.find(d => d.id === board.id);
      const edit = id => { const t = track(id, 0, {points: [[0, 0], [3, 0]]}); live.items.push(t); session.record([{id: board.id, kind: "pcb", put: [t]}]); };
      const beforeCount = WaffleDiagnostics.failures().autosaveFailures; store.fail = "Storage quota exceeded"; edit("t-fail-1");
      await assert.rejects(flush(session), /Storage quota exceeded/);
      assert.deepEqual([WaffleDiagnostics.failures().autosaveFailures, warnings.length, owners[0]], [beforeCount + 1, 1, session]);
      assert.match(warnings[0], /Storage quota exceeded/); edit("t-fail-2"); await assert.rejects(flush(session), /Storage quota exceeded/);
      assert.deepEqual([WaffleDiagnostics.failures().autosaveFailures, warnings.length], [beforeCount + 1, 1]);
      const parkedEvents = [], offPark = session.on((ev, d) => { if (ev === "draft-error") parkedEvents.push(d); });
      session.setParked(true); assert.deepEqual([hides, hiddenOwners.at(-1), parkedEvents.at(-1)?.parked], [1, session, true]);
      session.setParked(false); offPark(); assert.equal(warnings.length, 2); assert.match(warnings[1], /Storage quota exceeded/);
      store.fail = null; await flush(session); assert.deepEqual([hides, hiddenOwners.at(-1), session.draftMetrics().error], [2, session, null]);
      store.fail = "Temporary full"; edit("t-fail-park"); await assert.rejects(flush(session), /Temporary full/);
      const unparkEvents = [], offUnpark = session.on((ev, d) => { if (ev === "draft-error") unparkEvents.push(d); });
      session.setParked(true); const hidesAfterPark = hides; store.fail = null; await flush(session);
      session.setParked(false); offUnpark(); assert.deepEqual([unparkEvents.at(-1), hides], [{message: null, unparked: true}, hidesAfterPark]); delete globalThis.WaffleRecover;
      globalThis.WaffleLazy = {...prevLazy, need: n => n === "WaffleRecover" ? new Promise(r => { lazyResolve = r; }) : prevLazy.need(n)};
      store.fail = "Disk locked"; edit("t-fail-3"); await assert.rejects(flush(session), /Disk locked/);
      const beforeClose = warnings.length; await adoptClose(); activeSession = null; lazyResolve?.(recoverMock); await Promise.resolve(); assert.equal(warnings.length, beforeClose);
      const children = [], makeEl = (tag, text, cls) => ({tag, textContent: text ?? "", className: cls || "", dataset: {}, children: [], isConnected: false, setAttribute() {}, classList: {add() {}},
        append(...xs) { for (const x of xs) { this.children.push(x); if (this.isConnected) x.isConnected = true; } },
        remove() { this.isConnected = false; const i = children.indexOf(this); if (i >= 0) children.splice(i, 1); }, querySelector(sel) {
          const c = sel.slice(1), walk = n => (n.className || "").split(" ").includes(c) ? n : n.children.map(walk).find(Boolean) || null; return walk(this);
        }});
      await withGlobals({document: {body: {append(n) { n.isConnected = true; children.push(n); }}}, WaffleNavCommon: {el: makeEl},
        WaffleToast: {notice(node, old) { old?.remove(); if (node) document.body.append(node); }},
        WaffleUIKit: {button: (text, {run}) => Object.assign(makeEl("button", text), {onclick: run}), notice({text, actions}) {
          const node = makeEl("div"), foot = makeEl("div"); foot.append(...actions); node.append(makeEl("div", text, "ui-notice-text"), foot); return node;
        }}}, () => {
        const rp = require("../support/app-source-paths.cjs").appFile("recover.js"); delete require.cache[require.resolve(rp)]; require(rp);
        const R = globalThis.WaffleRecover, autoO = {id: "autosave"}, foldO = {id: "folder"}, bar1 = R.warning({}, host, "Autosave quota full", autoO);
        const msg = () => bar1.querySelector(".ui-notice-text").textContent;
        assert.deepEqual([msg(), children.length], ["Autosave quota full", 1]); R.hideWarning(foldO); assert.deepEqual([msg(), children.length], ["Autosave quota full", 1]);
        R.warning({}, host, "Folder draft failed", foldO); assert.equal(msg(), "Folder draft failed"); R.hideWarning(autoO); assert.deepEqual([msg(), children.length], ["Folder draft failed", 1]);
        R.warning({}, host, "Autosave quota full again", autoO); R.warning({}, host, "Folder draft failed again", foldO); assert.equal(msg(), "Folder draft failed again");
        R.hideWarning(foldO); assert.deepEqual([msg(), children.length], ["Autosave quota full again", 1]); const acted = [];
        withGlobals({WaffleProjectWindowClient: {isMirror: () => true}}, () => {
          const mb = R.warning({}, {...host, act: a => acted.push(a)}, "Detached draft failed", foldO);
          mb.children.at(-1).children.find(b => b.textContent === "Recover…").onclick(); assert.deepEqual(acted, ["recover"]);
        });
        bar1.children.at(-1).children.find(b => b.textContent === "Close").onclick({type: "click"}); assert.equal(children.length, 0);
      });
    } finally { if (activeSession) await activeSession.close().catch(() => {}); }
  });
}
async function main() {
  loadApp("diagnostics"); const recording = WaffleDiagnostics.startPerformance(), counts = c => WaffleDiagnostics.performanceSnapshot().rows.find(r => r.component === c)?.counts;
  const store = shelf(), disk = new Map([["s1", "original"]]), diagnostics = []; let seq = 0;
  function win(scope = "physical folder one") {
    const rows = new Map(), work = new Map(), visited = [], acks = new Map(); let recovery;
    const editor = D.bind({scope, projectId: "copyable-id", store, diagnose: e => diagnostics.push(e), cursor: () => ({rows: [...rows.values()], current: () => true}),
      snapshot: async ch => { visited.push(ch.map(x => x.id)); return {rows: ch.map(r => ({...r, owner: {id: r.id, working: r.desiredHash}, originals: []})), assets: []}; },
      classify: async h => h.rows.every(r => r.desiredHash === disk.get(r.id)) ? "saved" : h.rows.every(r => !rows.has(r.id) && r.baseHash === disk.get(r.id)) ? "matches" : "changed",
      restore: (b, sep) => {
        recovery = b; if (sep) return; for (const r of b.rows) put(r.id, r.owner.working); const cap = [...rows.values()]; return () => cap.every(r => (acks.get(r.id) || 0) >= r.seq);
      }});
    const put = (id, v) => { work.set(id, v); rows.set(id, {id, seq: ++seq, baseHash: disk.get(id), desiredHash: v}); editor.changed(); };
    const saved = id => { const r = rows.get(id); disk.set(id, r.desiredHash); acks.set(id, r.seq); rows.delete(id); editor.changed(true); };
    return {editor, put, saved, rows, work, visited, get recovery() { return recovery; }};
  }
  const a = win(), b = win(), copy = win("equally named different directory"); assert.deepEqual(a.editor.metrics(), {writes: 0, pending: false, error: undefined});
  a.put("s1", "A"); b.put("s1", "B"); await Promise.all([a.editor.flush(), b.editor.flush()]);
  assert.deepEqual([counts("autosave").completed, counts("autosave").durable, store.data.size, a.rows.size, disk.get("s1"), await copy.editor.list(), copy.editor.metrics().writes],
    [2, 0, 2, 1, "original", [], 0]);
  const afterCrash = win(); let offers = await afterCrash.editor.list();
  assert.deepEqual([offers.map(o => o.state), offers[0].head.writer !== offers[1].head.writer], [["matches", "matches"], true]);
  await afterCrash.editor.decide(offers[0], "keep"); assert.equal(store.data.size, 2);
  a.put("s1", "newer A"); await a.editor.flush(); const offered = v => offers.find(o => o.head.rows[0].desiredHash === v);
  await assert.rejects(afterCrash.editor.decide(offered("A"), "discard"), /stale/); offers = await afterCrash.editor.list(); await afterCrash.editor.decide(offered("newer A"), "restore");
  assert.deepEqual([afterCrash.work.get("s1"), counts("project").completed, disk.get("s1"), store.data.size], ["newer A", 1, "original", 2]);
  afterCrash.saved("s1"); await afterCrash.editor.flush(); assert.equal(store.data.size, 1); offers = await afterCrash.editor.list(); assert.equal(offers[0].state, "changed");
  await assert.rejects(afterCrash.editor.decide(offers[0], "restore"), /separately/); assert.equal(counts("project").cancelled, 1);
  await afterCrash.editor.decide(offers[0], "separate"); assert.deepEqual([afterCrash.recovery.rows[0].owner.working, disk.get("s1"), store.data.size], ["B", "newer A", 1]);
  await afterCrash.editor.decide(offers[0], "discard"); assert.equal(store.data.size, 0); b.put("s1", "after discard"); await b.editor.flush(); assert.equal(store.data.size, 1);
  b.put("s2", "unsaved sibling"); await b.editor.flush(); assert.deepEqual(b.visited.at(-1), ["s2"]);
  b.rows.set("s1", {...b.rows.get("s1"), baseHash: "acknowledged predecessor"}); b.editor.changed(true); await b.editor.flush();
  assert.deepEqual([b.visited.at(-1), [...store.data.values()][0].head.rows.find(r => r.id === "s1").baseHash], [["s1"], "acknowledged predecessor"]);
  const fail0 = WaffleDiagnostics.failures().autosaveFailures; b.put("s1", "quota failure"); store.fail = "Private store is full"; await assert.rejects(b.editor.flush(), /full/);
  assert.deepEqual([diagnostics.length, b.rows.size, WaffleDiagnostics.failures().autosaveFailures, counts("autosave").failed,
    [...store.data.values()][0].head.rows.find(r => r.id === "s1").desiredHash], [1, 2, fail0 + 1, 1, "after discard"]);
  store.fail = null; await b.editor.flush();
  assert.deepEqual([[...store.data.values()][0].head.rows.find(r => r.id === "s1").desiredHash, b.editor.metrics().pending, b.editor.metrics().error], ["quota failure", false, null]);
  b.saved("s2"); await b.editor.flush(); assert.deepEqual([...store.data.values()][0].head.rows.map(r => r.id), ["s1"]);
  await Promise.all([a, b, afterCrash, copy].map(w => w.editor.close()));
  await withGlobals({WafflePref: {get: (n, fb) => n === "general.autosave" ? false : fb}}, async () => {
    const writer = win("detached recovery"), reopened = win("detached recovery"), before = disk.get("s1");
    writer.put("s1", "acknowledged detached edit"); await writer.editor.flush(); assert.equal(writer.editor.metrics().writes, 0);
    await writer.editor.checkpoint(); const [offer] = await reopened.editor.list(); assert.equal(offer.state, "matches");
    await reopened.editor.decide(offer, "restore"); assert.deepEqual([reopened.work.get("s1"), disk.get("s1")], ["acknowledged detached edit", before]);
    writer.saved("s1"); await writer.editor.checkpoint(); assert.deepEqual([await reopened.editor.list(), writer.editor.metrics().writes], [[], 2]);
    await Promise.all([writer.editor.close(), reopened.editor.close()]);
  });
  let now = 0; const timers = [], clock = Date.now, quiet = win("efficiency");
  try {
    await withGlobals({setTimeout: (f, ms) => (timers.push(ms), timers.length), clearTimeout() {}, WafflePower: {delay: ms => ms * 2}}, async () => {
      Date.now = () => now; assert.equal(timers.length, 0); quiet.put("s3", "one"); assert.equal(timers.at(-1), 3000);
      now = 19500; quiet.put("s3", "two"); assert.equal(timers.at(-1), 500); await quiet.editor.flush(); assert.deepEqual([quiet.editor.metrics().pending, timers], [false, [3000, 500]]);
    });
  } finally { Date.now = clock; await quiet.editor.close(); }
  recording.stop(); await restoreLayoutBlocks(); await recoverRevisions();
  for (const args of [["A", "B"], ["A", "E", "D"], ["REV-9999", "A"], ["99999999", "A"]]) await recoverReleasedDraft(...args);
  await discardAndHeldChunks(); await restoredSheetSavedElsewhereThenUndone(); await draftFailureWarningAndDiagnostics(); await settingsAsASaveWritesThem();
  console.log("PASS private per-window draft lifecycle, durable acknowledgement, covered owners, conflicting bases, live-tab retirement, failed storage and copy isolation");
}
// What the editor holds of a project's settings is not what its file has: lengths are decimals in millimetres, and a field
// can be undefined. A draft with a change of them is offered in the next session and restores, once a save wrote the same
// it is not offered any more, and a draft that cannot be compared is offered with the reason, beside the others.
async function settingsAsASaveWritesThem() {
  const fs=require("node:fs"), path=require("node:path"), M=WaffleFormat2Model, notes="Kept in the draft";
  loadApp("rules","browser-project","@revisions","folder-project");
  const ruled=Waffle.project("Decimal rules");
  ruled.rules=WaffleRules.normalize({list:[WaffleRules.make("width","Width",{min:.2,preferred:.25,max:2.54})]});
  ruled.outputJobs=[{id:"job",name:"Job",outputs:[{id:"o",kind:"pdf",name:"PDF",options:{scale:.75}}]}];
  WaffleRevisionStore.start(ruled,{letter:"A"}); WaffleRevisionStore.freeze(ruled); WaffleRevisionStore.newFrom(ruled,null);
  const made=M.fromEditor(ruled,{}), files=new Map([...made.files.map(row=>[row.path,WaffleFormat2.serialize(row.file)]),...made.assets.map(a=>[a.path,a.bytes])]);
  // (A project with a release of an older Waffle: its letter is undefined in the editor.)
  const dir=path.join(__dirname,"../fixtures/format-2/instrument"), read=name=>new Uint8Array(fs.readFileSync(path.join(dir,name)));
  const released=M.manifest(M.parse(read("Instrument.waffle"))).members.map(ref=>ref.path);
  for (const [manifestPath,design] of [[made.manifestPath,files],["Instrument.waffle",new Map(["Instrument.waffle",...released].map(name=>[name,read(name)]))]]) {
    const folder=Object.assign(WaffleBrowserProject.create(manifestPath,design,{temporary:false}),{draftScope:"decimals"}), store=shelf(), sessions=[];
    const open=async () => {
      const w={}, host={project:()=>w.session.project,info(){},markUnsaved(){},edit(fn) {
        fn();
        w.session.record(w.session.project.documents.map(d=>({id:d.id,kind:d.kind,put:d.items.map(clone)})).concat({id:w.session.project.id,kind:"project",settings:WaffleFolderProject.projectSettings(w.session.project)}),{atomic:true});
        return true;
      }};
      const restoreDraft=await captureRestore(host,()=>w.session);
      w.session=await openFolder(folder,{host:{...folder.host,folderClose(){}},draftStore:store,restoreDraft});
      for (const d of w.session.documents()) await w.session.ensureDocument(d.id,{purpose:"test"});
      sessions.push(w.session);
      return Object.assign(w,{host,meaning:()=>clone({...WaffleFolderProject.projectSettings(w.session.project),documents:w.session.project.documents})});
    };
    try {
      const lost=await open();
      lost.host.edit(() => {
        const p=lost.session.project, sheet=p.documents.find(d=>d.kind==="schematic");
        sheet.items.push({id:"wire-1",kind:"wire",points:[[2.54,2.54],[5.08,2.54]]});
        p.notes=notes;
      });
      await lost.session.flushDrafts({required:true});
      const [draft]=[...store.data.values()], next=await open(), [offer,...more]=await next.session.listDrafts();
      assert.deepEqual([offer?.state,more.length],["matches",0],"the draft is offered");
      // A later draft that is damaged hides nothing, and says what is wrong with it.
      const head={...clone(draft.head),writer:"damaged",stamp:"damaged",written:draft.head.written+1,rows:null};
      store.data.set("damaged",{head,members:new Map(),originals:new Map()});
      const offers=await next.session.listDrafts();
      assert.deepEqual(offers.map(o=>[o.head.writer,o.state]),[["damaged","changed"],[draft.head.writer,"matches"]]);
      assert.ok(offers[0].fault && !offers[1].fault);
      store.data.delete("damaged");
      // Settings that a save refuses are kept by their draft alone.
      const {value}=draft.head.settings;
      draft.head.settings.value={...value,savedViews:[{id:"no view"}]};
      assert.equal((await next.session.listDrafts())[0]?.state,"matches");
      draft.head.settings.value=value;
      await next.session.resolveDraft(offer,"restore");
      assert.equal(next.session.project.notes,notes);
      assert.deepEqual(next.meaning(),lost.meaning(),"the draft restores what was lost");
      const kept=new Map(store.data);
      assert.ok((await next.session.save({all:true})).saved);
      await next.session.flushDrafts();
      assert.equal(store.data.size,0,"the save retires the draft");
      // The same draft again: everything in it is in the folder now.
      for (const [key,entry] of kept) store.data.set(key,entry);
      assert.deepEqual((await (await open()).session.listDrafts()).map(o=>o.state),[],"what is saved is not offered");
    } finally { for (const session of sessions) await session.close(); }
  }
}
module.exports = {shelf, captureRestore};
if (require.main === module) require("../support/async-suite.cjs")(main);
