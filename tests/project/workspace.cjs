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
  const ctx = vm.createContext({
    console,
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
  loadScript(ctx, "app/shell/workbench/workspace.js");
  loadScript(ctx, "app/shell/workbench/pane-host.js");

  const PS = ctx.WaffleProjectSession;
  const WS = ctx.WaffleWorkspace;
  const PH = ctx.WafflePaneHost;

  // 1. Multi-project lifecycle, cycling, adjacency, dirty & native binding queries.
  const s1 = PS.create({name: "Board A", documents: [{id: "a1"}]}, "a1", {dirty: false, fileSession: {folder: {dirty: false}, nativeHost: true}});
  const s2 = PS.create({name: "Board B", documents: [{id: "b1"}]}, "b1", {dirty: true});
  const s3 = PS.create({name: "Board C", documents: [{id: "c1"}]}, "c1", {dirty: false, fileSession: {imported: {id: "imp-c"}}});
  ctx.WaffleHost = {clearProjectPath() { cleared++; }};
  let cleared = 0;

  const ws = WS.create(s1);
  assert.equal(ws.count(), 1);
  assert.equal(ws.active(), s1);
  assert.equal(ws.hasNativeFolder(), true);
  assert.equal(ws.hasOtherNativeFolder(), false);
  assert.equal(ws.cycleTarget(1), null);

  ws.pushSession(s2);
  ws.pushSession(s3);
  assert.equal(ws.count(), 3);
  assert.equal(ws.active(), s3);
  assert.equal(ws.hasOtherNativeFolder(), true);
  assert.equal(ws.hasNativeBindings(), true);
  assert.equal(ws.hasAnyDirty(false), true);
  assert.equal(ws.firstReviewImportId(), "imp-c");
  assert.equal(ws.cycleTarget(1), s1);
  assert.equal(ws.cycleTarget(-1), s2);
  assert.equal(ws.cycleTarget(-4), s2, "negative steps exceeding list length wrap cleanly");
  assert.equal(ws.adjacentFor(s2), s3);
  assert.equal(ws.adjacentFor(s3), s2);
  assert.equal(ws.find(s2.id), s2);
  assert.equal(ws.find(s1.project), s1);
  s1.project.id = "copied";
  assert.equal(ws.find("copied"), s1);
  s3.project.id = "copied";
  assert.equal(ws.find("copied"), null, "an ambiguous project ID cannot identify a session to close or edit");
  assert.equal(ws.find(s3.project), s3);
  s1.project.id = s3.id;
  assert.equal(ws.find(s3.id), s3, "a session ID always wins over another project's ID");

  // 2. Workspace scope rotation, cache-clear-if-unused, explorerProjects, active removal & rejected flushParked.
  let scopeEvents = 0, disposedScopes = 0, lastDetail = null;
  const off = ws.onProjectScope(scope => {
    scopeEvents++;
    scope.add(d => { disposedScopes++; lastDetail = d; });
  });
  assert.equal(scopeEvents, 1);
  const oldScope = s1.scope;
  ws.projectCache(s1.project, "k", () => ({n: 1}));
  ws.setActive(s2);
  const rotated = ws.rotateScope({sameProject: true});
  assert.equal(scopeEvents, 2);
  assert.equal(disposedScopes, 1);
  assert.equal(oldScope.disposed, true);
  assert.notEqual(rotated, oldScope);
  assert.equal(rotated.disposed, false);
  assert.deepEqual(lastDetail, {sameProject: true});
  off();
  assert.deepEqual(Array.from(ws.explorerProjects(null, false), e => [e.name, e.active, e.dirty]), [
    ["Board A", false, false], ["Board B", true, false], ["Board C", false, false]
  ]);
  // flushParked reports a parked project's failed write on the status line, by its name, from the folder, foreign
  // and autosave branches.
  s1.fileSession.folder.dirty = true;
  s1.fileSession.folder.flushDrafts = () => Promise.reject(new Error("disk busy"));
  ctx.WaffleForeignDrafts = {flushParked: () => Promise.reject(new Error("idb busy"))};
  s2.autosave = {hadPending: true};
  ctx.WaffleAutosave = {flushSession: () => Promise.reject(new Error("quota"))};
  const reported = [];
  ws.setActive(s3);
  ws.flushParked("exit", false, text => reported.push(text));
  ws.setActive(s2);
  ws.flushParked("hidden", true, text => reported.push(text));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(reported.sort(), ["Board A: disk busy", "Board A: disk busy", "Board B: quota", "Board C: idb busy"]);

  // 3. Async native-close tracking, active removal clearing active(), and clearProjectCacheIfUnused.
  let resolveClose1, resolveClose3;
  const pClose1 = new Promise(r => { resolveClose1 = r; });
  const pClose3 = new Promise(r => { resolveClose3 = r; });
  const p1 = s1.project;
  ws.removeSession(s1);
  ws.clearProjectCacheIfUnused(p1);
  assert.equal(ws.projectCache(p1, "k"), undefined, "unused project cache cleared");
  ws.disposeSession(s1);
  ws.trackNativeClose(true, pClose1);
  ws.removeSession(s2);
  assert.equal(ws.active(), null, "removing active session clears workspace.active()");
  ws.setActive(s3);
  ws.removeSession(s3);
  ws.disposeSession(s3);
  ws.trackNativeClose(true, pClose3);
  assert.equal(ws.hasNativeBindings(), false);
  assert.equal(cleared, 0, "clearProjectPath waits until async closers settle");
  resolveClose1();
  await Promise.resolve();
  resolveClose3();
  await ws.awaitNativeClose();
  assert.equal(cleared, 2, "both closers settled cleanly with no remaining native bindings");
  assert.equal(s1.disposed, true);
  assert.equal(s3.disposed, true);

  // 4. WafflePaneHost pure helpers (linkedIds, clampRatio).
  const sch = {items: [{id: "s-R1", link: "u-r1@ch1"}, {id: "s-C1", link: "u-c1"}]};
  const pcb = {items: [{id: "p-R1", link: "u-r1@ch1"}, {id: "p-R2", link: "u-r1@ch2"}, {id: "p-C1", link: "u-c1"}]};
  assert.deepEqual([...PH.linkedIds(pcb, sch, new Set(["s-R1"]))], ["p-R1", "p-R2"]);
  assert.deepEqual([...PH.linkedIds(sch, sch, new Set(["s-C1"]))], ["s-C1"]);
  assert.equal(PH.clampRatio(0.01), 0.1);
  assert.equal(PH.clampRatio(0.99), 0.9);
  assert.equal(PH.clampRatio(NaN), 0.5);

  console.log("PASS workspace: multi-project registry, scope rotation, native-close queue, cache isolation, and pane helpers");
});
