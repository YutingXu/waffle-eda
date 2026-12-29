"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadScript(ctx, rel) {
  const full = path.join(__dirname, "../../", rel);
  vm.runInContext(fs.readFileSync(full, "utf8"), ctx, {filename: full});
}

require("../support/async-suite.cjs")(async () => {
  const loggedErrors = [];
  const ctx = vm.createContext({
    console: {...console, error: (...args) => loggedErrors.push(args)},
    AbortController,
    crypto: globalThis.crypto, __waffleUUIDSeed: globalThis.__waffleUUIDSeed, // JavaScriptCore has only the seed
    setTimeout,
    clearTimeout,
    Promise,
    Map,
    Set,
    WeakMap
  });
  ctx.globalThis = ctx;
  loadScript(ctx, "app/kernel/trace/kernel-host.js");
  loadScript(ctx, "app/shared/encoding-crypto/uuid-v7.js"); // an eager script the page loads first
  loadScript(ctx, "app/kernel/records/revision-record.js");
  loadScript(ctx, "app/kernel/runtime/project-session.js");
  loadScript(ctx, "app/shell/project-io-staging/leave-project.js");
  loadScript(ctx, "app/kernel/journal/fixed-journal.js");
  loadScript(ctx, "app/kernel/journal/journal.js");
  loadScript(ctx, "app/kernel/transactions/undo-store.js");

  const PS = ctx.WaffleProjectSession;
  const Leave = ctx.WaffleLeaveProject;
  const Undo = ctx.WaffleUndoStore, J = ctx.WaffleJournal;

  // 1. ProjectScope: LIFO disposal, AbortSignal, idempotence, error isolation, late add.
  {
    const scope = PS.createScope();
    const order = [];
    let signalAborted = false;
    scope.signal.addEventListener("abort", () => { signalAborted = true; order.push("abort"); });
    const details = [];
    scope.add(d => { order.push("first"); details.push(d); });
    scope.add(() => { order.push("throwing"); throw new Error("boom"); });
    const removeMid = scope.add(() => order.push("removed"));
    removeMid();
    scope.add(() => order.push("last"));
    assert.equal(scope.disposed, false);
    assert.equal(scope.signal.aborted, false);
    scope.dispose({sameProject: true});
    scope.dispose(); // idempotent
    assert.equal(scope.disposed, true);
    assert.equal(scope.signal.aborted, true);
    assert.equal(signalAborted, true);
    assert.deepEqual(order, ["abort", "last", "throwing", "first"]);
    assert.deepEqual(details, [{sameProject: true}]);
    assert.equal(loggedErrors.length, 1);
    // Late add runs immediately on an already-disposed scope.
    let late = false;
    scope.add(() => { late = true; });
    assert.equal(late, true);
  }

  // 2. ProjectCacheStore: per-project isolation, warm reuse, clear/delete.
  {
    const caches = PS.createCacheStore();
    const p1 = {name: "Board A"}, p2 = {name: "Board B"};
    let calls = 0;
    const m1 = caches.get(p1, "markers", () => { calls++; return new Map([["s1", 1]]); });
    const m1Again = caches.get(p1, "markers", () => { calls++; return new Map(); });
    const m2 = caches.get(p2, "markers", () => { calls++; return new Map([["s1", 2]]); });
    assert.equal(m1, m1Again);
    assert.notEqual(m1, m2);
    assert.equal(calls, 2);
    assert.equal(caches.has(p1, "markers"), true);
    caches.delete(p1, "markers");
    assert.equal(caches.has(p1, "markers"), false);
    caches.clear(p2);
    assert.equal(caches.has(p2, "markers"), false);
    assert.equal(caches.get(null, "k"), undefined);
    assert.equal(caches.get(null, "k", () => 42), 42);
    assert.equal(caches.delete(null, "k"), false);
  }

  // 3. ProjectSession: metadata, scope reset, and dispose cleanup.
  {
    const p = {name: "Amp", documents: [{id: "sch1"}]};
    const ac = new AbortController();
    let undoDisposed = false, autosaveDisposed = false, scopeDisposed = false;
    const s = PS.create(p, "sch1", {
      dirty: true,
      revision: 4,
      authoredRevision: 3,
      selected: "R1",
      selectedIds: ["R1", "C1"],
      fileSession: {imported: {id: "imp-1", operation: {controller: ac}}},
      undo: {dispose() { undoDisposed = true; }},
      autosave: {dispose() { autosaveDisposed = true; }}
    });
    s.scope.add(() => { scopeDisposed = true; });
    // A new session's id is a UUIDv7 (WaffleUUID); a session made with an id keeps it.
    assert.ok(ctx.WaffleUUID.isV7(s.id), "a new session's id is a UUIDv7, not " + s.id);
    assert.notEqual(PS.create(p, "sch1").id, s.id);
    assert.equal(PS.create(p, "sch1", {id: "proj-3"}).id, "proj-3");
    const info = s.info(true);
    assert.equal(info.name, "Amp");
    assert.equal(info.dirty, true);
    assert.equal(info.active, true);
    assert.equal(info.imported, true);
    assert.equal(info.importedId, "imp-1");
    assert.equal(info.needsForeignReview, true);

    let finalizerCalls = 0;
    s.onDispose(() => { finalizerCalls++; });
    const oldScope = s.scope;
    const nextScope = s.resetScope({switched: true});
    assert.equal(scopeDisposed, true);
    assert.equal(finalizerCalls, 0, "resetScope does not invoke onDispose finalizers");
    assert.equal(oldScope.disposed, true);
    assert.equal(nextScope.disposed, false);

    let nextScopeDisposed = false;
    nextScope.add(() => { nextScopeDisposed = true; });
    s.dispose();
    assert.equal(s.disposed, true);
    assert.equal(finalizerCalls, 1);
    assert.equal(nextScopeDisposed, true);
    assert.equal(ac.signal.aborted, true);
    assert.equal(undoDisposed, true);
    assert.equal(autosaveDisposed, true);
    assert.equal(s.project, null);
    assert.equal(s.selectedIds.size, 0);
    assert.equal(s.documentViews.size, 0);
  }

  // 4. WaffleLeaveProject targeting an inactive session:
  //    skips active-only draft prompts, survives other-project replaces, invalidates if target closes.
  {
    const s1 = PS.create({name: "ActiveProj"}, "d1", {dirty: false});
    const s2 = PS.create({name: "InactiveDirty"}, "d2", {dirty: true, authoredRevision: 7});
    const listeners = new Set();
    const open = new Map([[s1.id, s1], [s2.id, s2]]);
    let active = s1, liveRev = 7;
    const host = {
      activeSession: () => active,
      session: id => open.get(id) || null,
      project: () => active.project,
      isDirty: () => active.isDirty(),
      authoredRevision: () => liveRev,
      on(t, fn) { if (t === "replace") listeners.add(fn); return () => listeners.delete(fn); }
    };
    let activeDraftAsked = false;
    const unreg = Leave.draft("test-active-draft", Leave.order.tabs, {
      state: () => "unsaved-tab",
      message: () => { activeDraftAsked = true; return "Discard?"; }
    });
    const prompted = [];
    const t = Leave.begin(host, {
      session: s2,
      reason: "close",
      prompt({dirty, name}) { prompted.push({dirty, name}); return true; }
    });
    assert.equal(t.inactive, true);
    assert.equal(await t.ask(), true);
    assert.equal(activeDraftAsked, false, "inactive leave skips active-only draft participants");
    assert.deepEqual(prompted, [{dirty: true, name: "InactiveDirty"}]);
    // Another project replacing active does NOT invalidate inactive session transaction.
    for (const fn of listeners) fn({switched: true});
    assert.equal(t.current(), true);
    assert.equal(await t.ready(), true);
    // Promoting target session to active (including the real "replace" emission) keeps t current and tracks live edits.
    active = s2; liveRev = 8;
    for (const fn of listeners) fn({switched: true});
    assert.equal(t.inactive, false);
    assert.equal(t.current(), true, "promoting target session to active must not mark transaction stale");
    assert.equal(await t.ready(), true);
    assert.equal(prompted.length, 2, "live revision bump after promotion prompts again");
    // Saving to a new folder reopens the same project under a new object. The next
    // temporary activation must compare against that refreshed object.
    s2.project = {...s2.project};
    for (const fn of listeners) fn({sameProject: true});
    active = s1;
    for (const fn of listeners) fn({switched: true});
    assert.equal(t.current(), true, "returning after a first save keeps the close transaction current");
    // Replacing s2's project object in-place DOES mark t stale.
    s2.project = {name: "Replaced"};
    for (const fn of listeners) fn({switched: true});
    assert.equal(t.current(), false);
    t.cancel();
    unreg();
    // needsForeignReview treats state === "exported" as clean when !dirty.
    const exportedSess = PS.create({name: "Exp"}, "e1", {dirty: false, fileSession: {imported: {id: "imp-e", state: "exported"}}});
    assert.equal(exportedSess.needsForeignReview(), false);
    assert.equal(exportedSess.info().needsForeignReview, false);
    // confirmSave fallback without DOM uses confirm().
    ctx.confirm = () => true;
    assert.equal(await Leave.confirmSave("Board"), "Don’t Save");
    ctx.confirm = () => false;
    assert.equal(await Leave.confirmSave(), null);
  }

  // 5. WaffleUndoStore per-session instances: isolated undo stacks, non-colliding epochs, O(1) use() swap.
  {
    const u1 = Undo.create(), u2 = Undo.create();
    const p1 = {name: "P1", library: [], documents: [{id: "d1", kind: "schematic", items: [{id: "i1", x: 0}]}]};
    const p2 = {name: "P2", library: [], documents: [{id: "d1", kind: "schematic", items: [{id: "i1", x: 10}]}]};
    const h1 = [], f1 = [], h2 = [], f2 = [];

    Undo.use(u1);
    const m1 = Undo.mark(p1, {current: "d1"});
    p1.documents[0].items[0].x = 5;
    Undo.checkpoint(h1, f1, m1, "Move P1");
    J.record(p1);
    const lv1 = J.libraryVersion();

    Undo.use(u2);
    const m2 = Undo.mark(p2, {current: "d1"});
    p2.documents[0].items[0].x = 25;
    Undo.checkpoint(h2, f2, m2, "Move P2");
    J.record(p2);
    const lv2 = J.libraryVersion();
    assert.notEqual(lv1, lv2, "independent undo instances have non-colliding version epochs");

    // Switch back to u1 and undo ONLY p1 (also verify verifiedProject does not wipe populated root).
    Undo.use(u1, p1);
    assert.equal(J.libraryVersion(), lv1, "warm switch back does not bump libraryVersion");
    Undo.jump(h1, f1, Undo.mark(p1, {current: "d1"}), -1);
    assert.equal(p1.documents[0].items[0].x, 0, "u1 undo restored p1 cleanly");
    assert.equal(p2.documents[0].items[0].x, 25, "p2 remained untouched");

    // Clean folder instance (root === null, cleanFolder === pClean) stays warm across use() round-trips.
    const uClean = Undo.create(), pClean = {name: "Clean", library: [], documents: [{id: "c1", kind: "pcb", items: []}]};
    Undo.use(uClean, pClean);
    const cleanOuter = J.outer();
    Undo.use(u2);
    Undo.use(uClean, pClean);
    assert.equal(J.outer(), cleanOuter, "clean native folder instance stays warm without gap() on switch back");

    // Switch back to u2 and undo ONLY p2.
    Undo.use(u2);
    Undo.jump(h2, f2, Undo.mark(p2, {current: "d1"}), -1);
    assert.equal(p2.documents[0].items[0].x, 10, "u2 undo restored p2 cleanly");

    // Disposing the active instance rotates currentInstance(); use(disposed) recovers with a live instance.
    u2.dispose();
    assert.equal(u2.isDisposed(), true);
    assert.notEqual(Undo.currentInstance(), u2);
    assert.equal(Undo.currentInstance().isDisposed(), false);
    const recovered = Undo.use(u2);
    assert.notEqual(recovered, u2);
    assert.equal(recovered.isDisposed(), false);

    u1.dispose();
    uClean.dispose();
    assert.equal(u1.journal.root(), null);
    assert.equal(u2.journal.root(), null);
  }

  // Async results belong to the exact source they read. A panel can remain open
  // through edits while each computation within it watches the authored revision.
  {
    const s = PS.create({name: "Source", documents: []}, "d1");
    let active = s.id, doc = "d1", authored = 1, folder = {};
    const host = {project: () => s.project, activeProjectId: () => active, session: () => s,
      folderProject: () => folder, currentId: () => doc, authoredRevision: () => authored};
    const current = PS.capture(host), edit = PS.capture(host, {revision: true});
    const view = PS.capture(host, {document: true});
    doc = "d2";
    assert.ok(!view() && current() && edit());
    let board = {id: doc};
    s.project.documents.push(board);
    host.doc = () => board;
    host.defs = () => new Map();
    host.edit = fn => fn();
    const fixed = PS.command(host), tab = PS.command(host, {document: false}), live = PS.command(host, {live: true});
    host.revision = () => 42;
    assert.equal(fixed.authoredRevision(), 1, "an incidental redraw does not advance the design");
    assert.equal(PS.authoredRevision({revision() {return this.count;}, count:7}), 7, "a standalone editor can supply one counter");
    assert.equal(fixed.edit(() => 42), 42);
    const importTarget = PS.capture(host, {document: true});
    assert.ok(importTarget());
    // A workspace window's refresh brings the same project as new objects.
    const unchanged = PS.holdValue(() => host.project().documents);
    board = {...board};
    s.project = {...s.project, documents: [board]};
    assert.ok(!importTarget() && !current(), "a result computed from the objects of before is not applied to the new ones");
    assert.ok(PS.capture(host, {document: true, object: false})() && unchanged());
    assert.equal(fixed.edit(() => fixed.doc), board, "a command's document is the one of now");
    assert.equal(fixed.project, s.project);
    const refused = () => assert.fail("must not dispatch a stale edit");
    doc = "d3";
    const next = {id: doc};
    s.project.documents.push(next);
    assert.ok(!unchanged(), "an editor that writes back a whole value sees a change of it");
    host.doc = () => next;
    assert.equal(fixed.edit(refused), false, "a command belongs to the tab it was asked from");
    assert.equal(fixed.doc, board);
    assert.equal(tab.edit(() => tab.doc), board, "project tabs keep their original target across navigation");
    assert.equal(live.edit(() => host.doc()), next, "a live tool goes with the person");
    { // A run's mark: its own edit moves it, and nothing else does.
      const mark = PS.mark(host), other = PS.mark(host);
      assert.equal(mark.own(() => false), false); assert.ok(mark.current(), "an edit that was refused");
      assert.equal(mark.own(() => { authored++; return "made"; }), "made"); assert.ok(mark.current() && !other.current());
      const during = PS.mark(host); during.own(() => { authored += 2; }); assert.ok(!during.current(), "another edit within its own");
      mark.own(() => { authored++; }); assert.ok(!mark.current(), "another edit before its own");
      authored = 1;
    }
    const edited = PS.capture(host, {revision: true}), shown = PS.capture(host);
    authored++;
    assert.equal(fixed.authoredRevision(), 2, "commands read the live authored counter");
    assert.ok(!edited() && shown());
    active = "another";
    assert.ok(!shown());
    assert.equal(tab.edit(refused), false);
    assert.equal(live.edit(refused), false);
    active = s.id;
    s.newProjectEpoch();
    assert.ok(!shown());
    assert.equal(live.edit(refused), false);
    const sameSession = PS.capture(host), otherTab = PS.command(host, {document: false});
    s.project = {...s.project};
    assert.equal(otherTab.edit(() => otherTab.project), s.project);
    assert.ok(!sameSession());
    const sameObject = PS.capture(host);
    folder = {};
    assert.ok(!sameObject());
  }

  // A realm with a document and no translator still names a new project.
  {
    ctx.document = {};
    assert.equal(PS.untitledName(), "Untitled");
    assert.ok(PS.untitled("Untitled") && !PS.untitled("Amplifier"));
    const i18n = {define: () => {}, t: k => k === "project.untitled" ? "Ohne Titel" : k};
    ctx.WaffleI18n = i18n;
    ctx.WaffleKernelHost.provide("i18n", i18n);
    assert.equal(PS.untitledName(), "Ohne Titel");
    ctx.WaffleKernelHost.provide("i18n", null);
    delete ctx.document; delete ctx.WaffleI18n;
  }

  // A switch can install a different draft in the same objects. Neither a
  // fixed result nor an editor that follows Undo may write to the new draft.
  {
    const s = PS.create({revision: {id: "a", letter: "A"}}, "sheet"), sheet = {id: s.current};
    const host = {project: () => s.project, activeProjectId: () => s.id, session: () => s,
      doc: () => sheet, defs: () => ({}), edit: () => { throw Error("unexpected edit"); }};
    const manage = PS.capture(host, {draft: false}), held = PS.holdDraft(host);
    const commands = [{}, {live:true}, {document:false}].map(options => PS.command(host, options));
    s.project.revision.letter = "AA";
    assert.ok(commands.every(c => c.isCurrent()));
    s.project.revision = {id:"b", letter:"AA"};
    assert.equal(held(), null);
    assert.ok(manage(), "the revisions manager follows its project");
    for (const c of commands) assert.equal(c.edit(), false);
    // live: true follows host.doc() when the active tab switches to another document.
    let activeDoc = {id: "d-live-1", kind: "pcb", items: []};
    const otherDoc = {id: "d-live-2", kind: "schematic", items: []};
    const sLive = PS.create({id: "p-live", documents: [activeDoc, otherDoc], library: []}, "d-live-1");
    const liveHost = {activeProjectId: () => sLive.id, session: id => id === sLive.id ? sLive : null, projectEpoch: () => sLive.projectEpoch,
      project: () => sLive.project, doc: () => activeDoc, defs: () => ({}), edit: fn => fn()};
    const liveCmd = PS.command(liveHost, {live: true});
    activeDoc = otherDoc;
    assert.equal(liveCmd.doc, otherDoc, "live command follows tab switch via host.doc()");
    sLive.newProjectEpoch();
    activeDoc = {id: "d-after-leave", kind: "pcb", items: []};
    assert.equal(liveCmd.doc, otherDoc, "live command freezes doc after leaving project/draft");
  }

  // 6. A command that waits on the person holds its project (WaffleProjectSession.hold): the session while it holds
  //    that project (projectEpoch), also under a new object; null once another project takes its place or the session
  //    closes. Undo states keep the epoch of the project they hold, so an undo or redo brings it back.
  {
    const s = PS.create({name: "Held"}, "d1"), other = PS.create({name: "Other"}, "d2");
    const open = new Map([[s.id, s], [other.id, other]]);
    const host = {activeProjectId: () => s.id, session: id => open.get(id)};
    assert.notEqual(s.projectEpoch, other.projectEpoch);
    const held = PS.hold(host), first = s.projectEpoch;
    s.project = {name: "Held"};
    assert.equal(held(), s, "the same project under a new object is still held");
    s.newProjectEpoch();
    assert.equal(held(), null, "another project in the session's place is not");
    const later = PS.hold(host);
    s.projectEpoch = first;
    assert.equal(held(), s, "an undo that brings the project back holds it again");
    assert.equal(later(), null);
    open.delete(s.id);
    assert.equal(held(), null, "a closed project is not held");
    assert.equal(PS.hold({activeProjectId: () => null, session: () => s})(), null, "no project, nothing held");

    const u = Undo.create(), p = {name: "P", library: [], documents: [{id: "d1", kind: "schematic", items: [{id: "i1", x: 0}]}]};
    const h = [], f = [];
    Undo.use(u);
    const m = Undo.mark(p, {current: "d1", projectEpoch: 7});
    p.documents[0].items[0].x = 1;
    Undo.checkpoint(h, f, m, "Open");
    J.record(p);
    assert.equal(Undo.jump(h, f, Undo.mark(p, {current: "d1", projectEpoch: 8}), -1).projectEpoch, 7);
    assert.equal(Undo.jump(h, f, Undo.mark(p, {current: "d1", projectEpoch: 7}), 1).projectEpoch, 8);
    u.dispose();
  }

  // 7. WaffleLeaveProject.unsaved: which participant a switch would ask about unsaved work, asking nobody. A switch
  //    that settled the project's own changes (an undo of an Open) leaves only the drafts.
  {
    let held = "stroke", dirty = true;
    const off = Leave.draft("probe-draft", Leave.order.notes, {state: () => held, message: "Discard?"});
    const host = {activeSession: () => null, isDirty: () => dirty, on: () => () => {}};
    assert.equal(Leave.unsaved(host, {settled: true}), "probe-draft");
    assert.equal(Leave.unsaved(host, {reason: "mirror"}), null, "a same-project replace asks nobody");
    held = null;
    assert.equal(Leave.unsaved(host, {settled: true}), null);
    assert.equal(Leave.unsaved(host, {prompt: () => true}), "project", "an unsettled switch asks about the project's own changes");
    dirty = false;
    assert.equal(Leave.unsaved(host, {prompt: () => true}), null);
    off();
  }

  // putBack: the project is what its earlier text says; the documents, items and definitions still in it are the same objects.
  {
    const {putBack} = ctx.WaffleProjectSession, copy = v => JSON.parse(JSON.stringify(v));
    const make = () => ({id: "p", name: "Board", rules: {gap: .2, by: [[1, 2], [3, 4]]}, library: [{id: "R", pads: [1]}, {id: "C", pads: [2]}], documents: [{id: "d", outline: [[0, 0], [9, 9]], items: [
      {id: "a", x: 1, angle: 0, points: [[0, 0], [1, 1]]}, {id: "b", x: 2, points: [[2, 2]]}, {id: "c", x: 3}, {kind: "loose", x: 4}]}, {id: "s", items: []}]});
    const live = make(), was = copy(live), text = JSON.stringify(live), [d, sheet] = live.documents, [a, b, c, loose] = d.items, {items, outline} = d, {rules} = live, [R] = live.library, plan = [[7, 7]];
    a.x = 9; a.angle = 90; a.flipped = true; a.points = b.points = plan; delete b.x; b.x = 2; items.splice(2, 1); items.unshift({id: "new"}); outline.push([5, 5]); R.pads.push(3); live.library.reverse(); live.documents.reverse(); live.note = "x"; a.cache = undefined;
    assert.equal(putBack(live, was), live);
    assert.equal(JSON.stringify(live), text, "the text, keys in their order");
    assert.ok(live.documents[0] === d && live.documents[1] === sheet && d.items === items && items[0] === a && items[1] === b && items[2] !== c && live.library[0] === R && live.rules === rules, "the same objects; what was deleted comes back as a copy");
    assert.deepEqual(plan, [[7, 7]], "what the edit had put in is not written to"); assert.notEqual(a.points, b.points);
    assert.ok(d.outline !== outline && outline.length === 3, "a field that differs is a new value");
    assert.equal(items[3], loose, "an item without an id is known by its place");
    const twins = [{id: "t", x: 1}, {id: "t", x: 2}], [one, two] = d.items = [...twins], then = copy(live); two.x = 9; putBack(live, then);
    assert.ok(d.items[0] === one && d.items[1] === two && two.x === 2, "two items of one id each stay themselves");
    d.items = [null, {x: 1}]; const odd = copy(live); d.items.reverse(); putBack(live, odd); assert.deepEqual(copy(d.items), [null, {x: 1}]);
    // Any change at all: a small generator of its own, so a failure repeats.
    let seed = 7; const pick = n => (seed = seed * 48271 % 2147483647) % n, times = (n, f) => Array.from({length: pick(n)}, f);
    const value = () => [pick(3), "s", null, [pick(2), [pick(2)]], {u: pick(2)}][pick(5)], fields = () => Object.fromEntries(times(4, () => ["kvwz"[pick(4)], value()]));
    const member = () => ({...pick(6) ? {id: "i" + pick(5)} : {}, ...fields()}), design = () => ({...fields(), id: "p", library: times(4, member), documents: times(4, () => ({id: "d" + pick(3), ...fields(), ...pick(5) ? {items: times(6, member)} : {}})), ...fields()});
    for (let k = 0; k < 20000; k++) { const from = design(), to = design(), want = JSON.stringify(to); assert.equal(JSON.stringify(putBack(from, copy(to))), want, "round " + k); }
  }

  console.log("PASS project-session: ProjectScope, ProjectCacheStore, ProjectSession dispose, inactive WaffleLeaveProject, and per-session UndoStore, held projects, unsaved work, a project put back in place");
});
