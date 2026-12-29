"use strict";
// ProjectScope, ProjectCacheStore, ProjectSession, WaffleLeaveProject, per-session UndoStore,
// capture/command/hold/mark ownership, draft switching, and putBack. Runs under Node and JSC.
const assert = require("node:assert/strict"), {vmSandbox, clone} = require("../support/project-test.cjs");
require("../support/async-suite.cjs")(async () => {
  const loggedErrors = [];
  const ctx = vmSandbox(["app/kernel/trace/kernel-host.js", "app/shared/encoding-crypto/uuid-v7.js",
    "app/kernel/records/revision-record.js", "app/kernel/runtime/project-session.js", "app/shell/project-io-staging/leave-project.js",
    "app/kernel/journal/fixed-journal.js", "app/kernel/journal/journal.js", "app/kernel/transactions/undo-store.js"], {console: {...console, error: (...a) => loggedErrors.push(a)}});
  const PS = ctx.WaffleProjectSession, Leave = ctx.WaffleLeaveProject, Undo = ctx.WaffleUndoStore, J = ctx.WaffleJournal;

  // 1. ProjectScope, ProjectCacheStore & ProjectSession lifecycle
  {
    const scope = PS.createScope(), order = [], details = []; let aborted = false, late = false; scope.signal.addEventListener("abort", () => { aborted = true; order.push("abort"); });
    scope.add(d => { order.push("first"); details.push(d); }); scope.add(() => { order.push("throwing"); throw new Error("boom"); }); scope.add(() => order.push("removed"))();
    scope.add(() => order.push("last")); assert.deepEqual([scope.disposed, scope.signal.aborted], [false, false]);
    scope.dispose({sameProject: true}); scope.dispose(); scope.add(() => { late = true; });
    assert.deepEqual([scope.disposed, scope.signal.aborted, aborted, order, details, loggedErrors.length, late],
      [true, true, true, ["abort", "last", "throwing", "first"], [{sameProject: true}], 1, true]);
  }
  {
    const caches = PS.createCacheStore(), p1 = {name: "Board A"}, p2 = {name: "Board B"}; let calls = 0; const m1 = caches.get(p1, "markers", () => (++calls, new Map([["s1", 1]])));
    assert.equal(m1, caches.get(p1, "markers", () => (++calls, new Map()))); assert.notEqual(m1, caches.get(p2, "markers", () => (++calls, new Map([["s1", 2]]))));
    assert.deepEqual([calls, caches.has(p1, "markers")], [2, true]); caches.delete(p1, "markers"); caches.clear(p2);
    assert.deepEqual([caches.has(p1, "markers"), caches.has(p2, "markers"), caches.get(null, "k"), caches.get(null, "k", () => 42), caches.delete(null, "k")],
      [false, false, undefined, 42, false]);
  }
  {
    const p = {name: "Amp", documents: [{id: "sch1"}]}, ac = new AbortController();
    let undoDisposed = false, autosaveDisposed = false, scopeDisposed = false, finalizerCalls = 0, nextDisposed = false;
    const s = PS.create(p, "sch1", {dirty: true, revision: 4, authoredRevision: 3, selected: "R1", selectedIds: ["R1", "C1"],
      fileSession: {imported: {id: "imp-1", operation: {controller: ac}}}, undo: {dispose() { undoDisposed = true; }}, autosave: {dispose() { autosaveDisposed = true; }}});
    s.scope.add(() => { scopeDisposed = true; }); assert.ok(ctx.WaffleUUID.isV7(s.id) && PS.create(p, "sch1").id !== s.id && PS.create(p, "sch1", {id: "proj-3"}).id === "proj-3");
    const info = s.info(true); assert.deepEqual([info.name, info.dirty, info.active, info.imported, info.importedId, info.needsForeignReview], ["Amp", true, true, true, "imp-1", true]);
    s.onDispose(() => { finalizerCalls++; }); const oldScope = s.scope, nextScope = s.resetScope({switched: true});
    assert.deepEqual([scopeDisposed, finalizerCalls, oldScope.disposed, nextScope.disposed], [true, 0, true, false]); nextScope.add(() => { nextDisposed = true; }); s.dispose();
    assert.deepEqual([s.disposed, finalizerCalls, nextDisposed, ac.signal.aborted, undoDisposed, autosaveDisposed, s.project, s.selectedIds.size, s.documentViews.size],
      [true, 1, true, true, true, true, null, 0, 0]);
  }

  // 2. WaffleLeaveProject & per-session WaffleUndoStore instances
  {
    const s1 = PS.create({name: "ActiveProj"}, "d1", {dirty: false}), s2 = PS.create({name: "InactiveDirty"}, "d2", {dirty: true, authoredRevision: 7});
    const listeners = new Set(), open = new Map([[s1.id, s1], [s2.id, s2]]), prompted = []; let active = s1, liveRev = 7, activeDraftAsked = false;
    const host = {activeSession: () => active, session: id => open.get(id) || null, project: () => active.project, isDirty: () => active.isDirty(),
      authoredRevision: () => liveRev, on(t, fn) { if (t === "replace") listeners.add(fn); return () => listeners.delete(fn); }};
    const fire = ev => { for (const fn of listeners) fn(ev); };
    const unreg = Leave.draft("test-active-draft", Leave.order.tabs, {state: () => "unsaved-tab", message: () => (activeDraftAsked = true, "Discard?")});
    const t = Leave.begin(host, {session: s2, reason: "close", prompt({dirty, name}) { prompted.push({dirty, name}); return true; }});
    assert.deepEqual([t.inactive, await t.ask(), activeDraftAsked, prompted], [true, true, false, [{dirty: true, name: "InactiveDirty"}]]);
    fire({switched: true}); assert.deepEqual([t.current(), await t.ready()], [true, true]);
    active = s2; liveRev = 8; fire({switched: true}); assert.deepEqual([t.inactive, t.current(), await t.ready(), prompted.length], [false, true, true, 2]);
    s2.project = {...s2.project}; fire({sameProject: true}); active = s1; fire({switched: true}); assert.equal(t.current(), true);
    s2.project = {name: "Replaced"}; fire({switched: true}); assert.equal(t.current(), false); t.cancel(); unreg();
    const exp = PS.create({name: "Exp"}, "e1", {dirty: false, fileSession: {imported: {id: "imp-e", state: "exported"}}});
    assert.deepEqual([exp.needsForeignReview(), exp.info().needsForeignReview], [false, false]); ctx.confirm = () => true; assert.equal(await Leave.confirmSave("Board"), "Don’t Save");
    ctx.confirm = () => false; assert.equal(await Leave.confirmSave(), null);
  }
  {
    const u1 = Undo.create(), u2 = Undo.create(), h1 = [], f1 = [], h2 = [], f2 = [];
    const p1 = {name: "P1", library: [], documents: [{id: "d1", kind: "schematic", items: [{id: "i1", x: 0}]}]};
    const p2 = {name: "P2", library: [], documents: [{id: "d1", kind: "schematic", items: [{id: "i1", x: 10}]}]};
    Undo.use(u1); const m1 = Undo.mark(p1, {current: "d1"}); p1.documents[0].items[0].x = 5; Undo.checkpoint(h1, f1, m1, "Move P1"); J.record(p1); const lv1 = J.libraryVersion();
    Undo.use(u2); const m2 = Undo.mark(p2, {current: "d1"}); p2.documents[0].items[0].x = 25; Undo.checkpoint(h2, f2, m2, "Move P2"); J.record(p2);
    assert.notEqual(lv1, J.libraryVersion()); Undo.use(u1, p1); assert.equal(J.libraryVersion(), lv1);
    Undo.jump(h1, f1, Undo.mark(p1, {current: "d1"}), -1); assert.deepEqual([p1.documents[0].items[0].x, p2.documents[0].items[0].x], [0, 25]);
    const uClean = Undo.create(), pClean = {name: "Clean", library: [], documents: [{id: "c1", kind: "pcb", items: []}]};
    Undo.use(uClean, pClean); const cleanOuter = J.outer(); Undo.use(u2); Undo.use(uClean, pClean); assert.equal(J.outer(), cleanOuter);
    Undo.use(u2); Undo.jump(h2, f2, Undo.mark(p2, {current: "d1"}), -1); assert.equal(p2.documents[0].items[0].x, 10); u2.dispose(); const rec = Undo.use(u2);
    assert.ok(u2.isDisposed() && Undo.currentInstance() !== u2 && !Undo.currentInstance().isDisposed() && rec !== u2 && !rec.isDisposed());
    u1.dispose(); uClean.dispose(); assert.deepEqual([u1.journal.root(), u2.journal.root()], [null, null]);
  }

  // 3. capture, command, mark, holdValue, untitledName, draft switches, hold, unsaved
  {
    const s = PS.create({name: "Source", documents: []}, "d1"); let active = s.id, doc = "d1", authored = 1, folder = {};
    const host = {project: () => s.project, activeProjectId: () => active, session: () => s, folderProject: () => folder, currentId: () => doc, authoredRevision: () => authored};
    const current = PS.capture(host), edit = PS.capture(host, {revision: true}), view = PS.capture(host, {document: true});
    doc = "d2"; assert.deepEqual([view(), current(), edit()], [false, true, true]);
    let board = {id: doc}; s.project.documents.push(board); Object.assign(host, {doc: () => board, defs: () => new Map(), edit: fn => fn()});
    const fixed = PS.command(host), tab = PS.command(host, {document: false}), live = PS.command(host, {live: true}); host.revision = () => 42;
    assert.deepEqual([fixed.authoredRevision(), PS.authoredRevision({revision() { return this.count; }, count: 7}), fixed.edit(() => 42)], [1, 7, 42]);
    const importTarget = PS.capture(host, {document: true}), unchanged = PS.holdValue(() => host.project().documents); assert.ok(importTarget());
    board = {...board}; s.project = {...s.project, documents: [board]};
    assert.deepEqual([importTarget(), current(), PS.capture(host, {document: true, object: false})(), unchanged(), fixed.edit(() => fixed.doc), fixed.project],
      [false, false, true, true, board, s.project]);
    const refused = () => assert.fail("stale edit"); doc = "d3"; const next = {id: doc}; s.project.documents.push(next); host.doc = () => next;
    assert.deepEqual([unchanged(), fixed.edit(refused), fixed.doc, tab.edit(() => tab.doc), live.edit(() => host.doc())], [false, false, board, board, next]);
    {
      const mark = PS.mark(host), other = PS.mark(host);
      assert.deepEqual([mark.own(() => false), mark.current(), mark.own(() => (authored++, "made")), mark.current(), other.current()], [false, true, "made", true, false]);
      const during = PS.mark(host); during.own(() => { authored += 2; });
      mark.own(() => { authored++; }); assert.deepEqual([during.current(), mark.current()], [false, false]); authored = 1;
    }
    const edited = PS.capture(host, {revision: true}), shown = PS.capture(host); authored++; assert.deepEqual([fixed.authoredRevision(), edited(), shown()], [2, false, true]);
    active = "another"; assert.deepEqual([shown(), tab.edit(refused), live.edit(refused)], [false, false, false]);
    active = s.id; s.newProjectEpoch(); assert.deepEqual([shown(), live.edit(refused)], [false, false]);
    const sameSession = PS.capture(host), otherTab = PS.command(host, {document: false});
    s.project = {...s.project}; assert.deepEqual([otherTab.edit(() => otherTab.project), sameSession()], [s.project, false]);
    const sameObject = PS.capture(host); folder = {}; assert.equal(sameObject(), false);
  }
  {
    ctx.document = {}; assert.deepEqual([PS.untitledName(), PS.untitled("Untitled"), PS.untitled("Amplifier")], ["Untitled", true, false]);
    const i18n = {define() {}, t: k => k === "project.untitled" ? "Ohne Titel" : k};
    ctx.WaffleI18n = i18n; ctx.WaffleKernelHost.provide("i18n", i18n); assert.equal(PS.untitledName(), "Ohne Titel");
    ctx.WaffleKernelHost.provide("i18n", null); delete ctx.document; delete ctx.WaffleI18n;
  }
  {
    const s = PS.create({revision: {id: "a", letter: "A"}}, "sheet"), sheet = {id: s.current};
    const host = {project: () => s.project, activeProjectId: () => s.id, session: () => s, doc: () => sheet, defs: () => ({}), edit: () => { throw Error("unexpected"); }};
    const manage = PS.capture(host, {draft: false}), held = PS.holdDraft(host), cmds = [{}, {live: true}, {document: false}].map(o => PS.command(host, o));
    s.project.revision.letter = "AA"; assert.ok(cmds.every(c => c.isCurrent()));
    s.project.revision = {id: "b", letter: "AA"}; assert.deepEqual([held(), manage(), cmds.map(c => c.edit())], [null, true, [false, false, false]]);
    let activeDoc = {id: "d-live-1", kind: "pcb", items: []}; const otherDoc = {id: "d-live-2", kind: "schematic", items: []};
    const sLive = PS.create({id: "p-live", documents: [activeDoc, otherDoc], library: []}, "d-live-1");
    const liveCmd = PS.command({activeProjectId: () => sLive.id, session: id => id === sLive.id ? sLive : null, projectEpoch: () => sLive.projectEpoch,
      project: () => sLive.project, doc: () => activeDoc, defs: () => ({}), edit: fn => fn()}, {live: true});
    activeDoc = otherDoc; assert.equal(liveCmd.doc, otherDoc); sLive.newProjectEpoch(); activeDoc = {id: "d-after-leave", kind: "pcb", items: []}; assert.equal(liveCmd.doc, otherDoc);
  }
  {
    const s = PS.create({name: "Held"}, "d1"), other = PS.create({name: "Other"}, "d2"), open = new Map([[s.id, s], [other.id, other]]);
    const host = {activeProjectId: () => s.id, session: id => open.get(id)}, held = PS.hold(host), first = s.projectEpoch;
    assert.notEqual(s.projectEpoch, other.projectEpoch); s.project = {name: "Held"}; assert.equal(held(), s);
    s.newProjectEpoch(); assert.equal(held(), null); const later = PS.hold(host); s.projectEpoch = first; assert.deepEqual([held(), later()], [s, null]);
    open.delete(s.id); assert.deepEqual([held(), PS.hold({activeProjectId: () => null, session: () => s})()], [null, null]);
    const u = Undo.create(), p = {name: "P", library: [], documents: [{id: "d1", kind: "schematic", items: [{id: "i1", x: 0}]}]}, h = [], f = [];
    Undo.use(u); const m = Undo.mark(p, {current: "d1", projectEpoch: 7}); p.documents[0].items[0].x = 1; Undo.checkpoint(h, f, m, "Open"); J.record(p);
    assert.deepEqual([Undo.jump(h, f, Undo.mark(p, {current: "d1", projectEpoch: 8}), -1).projectEpoch, Undo.jump(h, f, Undo.mark(p, {current: "d1", projectEpoch: 7}), 1).projectEpoch], [7, 8]);
    u.dispose();
  }
  {
    let held = "stroke", dirty = true; const off = Leave.draft("probe-draft", Leave.order.notes, {state: () => held, message: "Discard?"});
    const host = {activeSession: () => null, isDirty: () => dirty, on: () => () => {}};
    assert.deepEqual([Leave.unsaved(host, {settled: true}), Leave.unsaved(host, {reason: "mirror"})], ["probe-draft", null]);
    held = null; assert.deepEqual([Leave.unsaved(host, {settled: true}), Leave.unsaved(host, {prompt: () => true})], [null, "project"]);
    dirty = false; assert.equal(Leave.unsaved(host, {prompt: () => true}), null); off();
  }

  // 4. putBack identity preservation and 20,000-round fuzz
  {
    const {putBack} = PS;
    const live = {id: "p", name: "Board", rules: {gap: .2, by: [[1, 2], [3, 4]]}, library: [{id: "R", pads: [1]}, {id: "C", pads: [2]}],
      documents: [{id: "d", outline: [[0, 0], [9, 9]], items: [{id: "a", x: 1, angle: 0, points: [[0, 0], [1, 1]]},
        {id: "b", x: 2, points: [[2, 2]]}, {id: "c", x: 3}, {kind: "loose", x: 4}]}, {id: "s", items: []}]};
    const was = clone(live), text = JSON.stringify(live), [d, sheet] = live.documents, [a, b, c, loose] = d.items, {items, outline} = d, {rules} = live, [R] = live.library, plan = [[7, 7]];
    a.x = 9; a.angle = 90; a.flipped = true; a.points = b.points = plan; delete b.x; b.x = 2; items.splice(2, 1); items.unshift({id: "new"}); outline.push([5, 5]); R.pads.push(3);
    live.library.reverse(); live.documents.reverse(); live.note = "x"; a.cache = undefined; assert.deepEqual([putBack(live, was), JSON.stringify(live), plan], [live, text, [[7, 7]]]);
    assert.ok(live.documents[0] === d && live.documents[1] === sheet && d.items === items && items[0] === a && items[1] === b && items[2] !== c
      && live.library[0] === R && live.rules === rules && a.points !== b.points && d.outline !== outline && outline.length === 3 && items[3] === loose);
    const [one, two] = d.items = [{id: "t", x: 1}, {id: "t", x: 2}], then = clone(live); two.x = 9; putBack(live, then); assert.ok(d.items[0] === one && d.items[1] === two && two.x === 2);
    d.items = [null, {x: 1}]; const odd = clone(live); d.items.reverse(); putBack(live, odd); assert.deepEqual(clone(d.items), [null, {x: 1}]); let seed = 7;
    const pick = n => (seed = seed * 48271 % 2147483647) % n, times = (n, f) => Array.from({length: pick(n)}, f);
    const val = () => [pick(3), "s", null, [pick(2), [pick(2)]], {u: pick(2)}][pick(5)], fields = () => Object.fromEntries(times(4, () => ["kvwz"[pick(4)], val()]));
    const mem = () => ({...pick(6) ? {id: "i" + pick(5)} : {}, ...fields()});
    const des = () => ({...fields(), id: "p", library: times(4, mem), documents: times(4, () => ({id: "d" + pick(3), ...fields(), ...pick(5) ? {items: times(6, mem)} : {}})), ...fields()});
    for (let k = 0; k < 20000; k++) { const from = des(), to = des(); assert.equal(JSON.stringify(putBack(from, clone(to))), JSON.stringify(to), "round " + k); }
  }
  console.log("PASS project-session");
});
