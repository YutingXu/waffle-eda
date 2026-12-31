"use strict";
// Multi-project workspace registry, scope rotation, flushParked, native-close queue, and WafflePaneHost helpers.
const assert = require("node:assert/strict"), {vmSandbox, tick} = require("../support/project-test.cjs");
require("../support/async-suite.cjs")(async () => {
  const ctx = vmSandbox(["app/kernel/trace/kernel-host.js", "app/shared/encoding-crypto/uuid-v7.js",
    "app/kernel/records/revision-record.js", "app/kernel/runtime/project-session.js", "app/shell/workbench/workspace.js", "app/shell/workbench/pane-host.js"]);
  const PS = ctx.WaffleProjectSession, WS = ctx.WaffleWorkspace, PH = ctx.WafflePaneHost; let cleared = 0; ctx.WaffleHost = {clearProjectPath() { cleared++; }};
  const s1 = PS.create({name: "Board A", documents: [{id: "a1"}]}, "a1", {dirty: false, fileSession: {folder: {dirty: false}, nativeHost: true}});
  const s2 = PS.create({name: "Board B", documents: [{id: "b1"}]}, "b1", {dirty: true});
  const s3 = PS.create({name: "Board C", documents: [{id: "c1"}]}, "c1", {dirty: false, fileSession: {imported: {id: "imp-c"}}}); const ws = WS.create(s1);
  assert.deepEqual([ws.count(), ws.active(), ws.hasNativeFolder(), ws.hasOtherNativeFolder(), ws.cycleTarget(1)], [1, s1, true, false, null]); ws.pushSession(s2); ws.pushSession(s3);
  assert.deepEqual([ws.count(), ws.active(), ws.hasOtherNativeFolder(), ws.hasNativeBindings(), ws.hasAnyDirty(false), ws.firstReviewImportId(),
    ws.cycleTarget(1), ws.cycleTarget(-1), ws.cycleTarget(-4), ws.adjacentFor(s2), ws.adjacentFor(s3), ws.find(s2.id), ws.find(s1.project)],
    [3, s3, true, true, true, "imp-c", s1, s2, s2, s3, s2, s2, s1]);
  s1.project.id = "copied"; assert.equal(ws.find("copied"), s1); s3.project.id = "copied"; assert.deepEqual([ws.find("copied"), ws.find(s3.project)], [null, s3]);
  s1.project.id = s3.id; assert.equal(ws.find(s3.id), s3); let scopeEvents = 0, disposedScopes = 0, lastDetail = null;
  const off = ws.onProjectScope(scope => { scopeEvents++; scope.add(d => { disposedScopes++; lastDetail = d; }); });
  assert.equal(scopeEvents, 1); const oldScope = s1.scope; ws.projectCache(s1.project, "k", () => ({n: 1})); ws.setActive(s2); const rotated = ws.rotateScope({sameProject: true}); off();
  assert.deepEqual([scopeEvents, disposedScopes, oldScope.disposed, rotated !== oldScope, rotated.disposed, lastDetail], [2, 1, true, true, false, {sameProject: true}]);
  assert.deepEqual(Array.from(ws.explorerProjects(null, false), e => [e.name, e.active, e.dirty]), [["Board A", false, false], ["Board B", true, false], ["Board C", false, false]]);
  s1.fileSession.folder.dirty = true; s1.fileSession.folder.flushDrafts = () => Promise.reject(new Error("disk busy"));
  ctx.WaffleForeignDrafts = {flushParked: () => Promise.reject(new Error("idb busy"))};
  s2.autosave = {hadPending: true}; ctx.WaffleAutosave = {flushSession: () => Promise.reject(new Error("quota"))};
  const reported = []; ws.setActive(s3); ws.flushParked("exit", false, t => reported.push(t)); ws.setActive(s2); ws.flushParked("hidden", true, t => reported.push(t)); await tick();
  assert.deepEqual(reported.sort(), ["Board A: disk busy", "Board A: disk busy", "Board B: quota", "Board C: idb busy"]);
  let r1, r3; const pClose1 = new Promise(r => { r1 = r; }), pClose3 = new Promise(r => { r3 = r; }), p1 = s1.project;
  ws.removeSession(s1); ws.clearProjectCacheIfUnused(p1); assert.equal(ws.projectCache(p1, "k"), undefined);
  ws.disposeSession(s1); ws.trackNativeClose(true, pClose1); ws.removeSession(s2); assert.equal(ws.active(), null);
  ws.setActive(s3); ws.removeSession(s3); ws.disposeSession(s3); ws.trackNativeClose(true, pClose3); assert.deepEqual([ws.hasNativeBindings(), cleared], [false, 0]);
  r1(); await Promise.resolve(); r3(); await ws.awaitNativeClose(); assert.deepEqual([cleared, s1.disposed, s3.disposed], [2, true, true]);
  const sch = {items: [{id: "s-R1", link: "u-r1@ch1"}, {id: "s-C1", link: "u-c1"}]};
  const pcb = {items: [{id: "p-R1", link: "u-r1@ch1"}, {id: "p-R2", link: "u-r1@ch2"}, {id: "p-C1", link: "u-c1"}]};
  assert.deepEqual([[...PH.linkedIds(pcb, sch, new Set(["s-R1"]))], [...PH.linkedIds(sch, sch, new Set(["s-C1"]))],
    PH.clampRatio(.01), PH.clampRatio(.99), PH.clampRatio(NaN)], [["p-R1", "p-R2"], ["s-C1"], .1, .9, .5]);
  console.log("PASS workspace");
});
