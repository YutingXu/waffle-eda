"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadScript(ctx, rel) {
  const full = path.join(__dirname, "../../", rel);
  vm.runInContext(fs.readFileSync(full, "utf8"), ctx, {filename: full});
}

const done = (async () => {
  const loggedErrors = [];
  const ctx = vm.createContext({
    console: {...console, error: (...args) => loggedErrors.push(args)},
    AbortController,
    setTimeout,
    clearTimeout,
    Promise,
    Map,
    Set,
    WeakMap
  });
  ctx.globalThis = ctx;
  loadScript(ctx, "app/shell/workbench/project-session.js");
  loadScript(ctx, "app/shell/project-io-staging/leave-project.js");

  const PS = ctx.WaffleProjectSession;
  const Leave = ctx.WaffleLeaveProject;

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

  console.log("PASS project-session: ProjectScope, ProjectCacheStore, ProjectSession dispose, and inactive WaffleLeaveProject");
})();
globalThis.__testDone = done;
done.catch(err => { console.error(err); if (typeof process !== "undefined") process.exitCode = 1; });
