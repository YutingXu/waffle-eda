"use strict";
// WaffleIdle: setTimeout fallback, native requestIdleCallback branch, ATRIUM_DEV overrun reporting & slice deadlines.
const {assert, eq, load, withGlobals} = require("../support/kernel-test.cjs");
globalThis.ATRIUM_DEV = true; const ric = globalThis.requestIdleCallback; delete globalThis.requestIdleCallback;
load("idle"); if (ric) globalThis.requestIdleCallback = ric;
const I = globalThis.WaffleIdle, now = () => globalThis.performance?.now?.() ?? Date.now(), spin = ms => { const t = now(); while (now() - t < ms); };
require("../support/async-suite.cjs")(async () => {
  assert.equal(I.native, false); load("diagnostics");
  const diagnostics = globalThis.WaffleDiagnostics, capture = diagnostics.startPerformance(), timers = new Map(), ran = []; let timerId = 0;
  withGlobals({setTimeout: fn => (timers.set(++timerId, fn), timerId), clearTimeout: id => timers.delete(id)}, () => {
    const only = I.idle(() => ran.push("withdrawn")); assert.equal(timers.size, 1); I.cancel(only); assert.equal(timers.size, 0);
    const hint = I.idle(() => ran.push("hint")); I.idle(() => ran.push("recovery")); I.cancel(hint); assert.equal(timers.size, 1);
    const [id, pump] = timers.entries().next().value; timers.delete(id); pump(); eq([ran, timers.size], [["recovery"], 0]);
  });
  capture.stop(); const row = diagnostics.performanceSnapshot().rows[0];
  eq([row.component, row.operation, row.counts.queued, row.counts.started, row.counts.completed, row.counts.cancelled], ["idle", "idle", 3, 1, 1, 2]);
  const vm = require("node:vm"), fs = require("node:fs"), path = require("node:path"), cbs = new Map();
  const realm = vm.createContext({WaffleDiagnostics: diagnostics, requestIdleCallback: fn => { const id = cbs.size + 1; cbs.set(id, fn); return id; }, cancelIdleCallback: id => cbs.delete(id)});
  for (const f of ["kernel/trace/kernel-host.js", "shell/loader-workers/idle.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "../../app", f), "utf8"), realm);
    if (f.endsWith("kernel-host.js")) realm.WaffleKernelHost.provide("performance", () => diagnostics.performance);
  }
  const native = realm.WaffleIdle, sample = diagnostics.startPerformance(), deadline = {didTimeout: false};
  assert.ok(native.native === true && realm.WaffleKernelHost.get("idle") === native);
  native.cancel(native.idle(() => assert.fail("cancelled ran"))); cbs.get(native.idle(d => assert.equal(d, deadline)))(deadline);
  const failed = native.idle(() => { throw new Error("fixture failure"); }); assert.throws(() => cbs.get(failed)(deadline), /fixture failure/); sample.stop();
  eq(diagnostics.performanceSnapshot().rows[0].counts, {queued: 3, started: 2, ready: 0, visible: 0, durable: 0, completed: 1, cancelled: 1, failed: 1});
  await new Promise(r => I.idle(function overrun() { spin(170); r(); }, {timeout: 5000}));
  assert.ok(I.slow.length === 1 && I.slow[0].ms >= 150 && /overrun/.test(I.slow[0].owner));
  await new Promise(r => I.idle(d => { while (d.timeRemaining() > 1) spin(1); r(); }, {timeout: 5000})); assert.equal(I.slow.length, 1);
  let left = null;
  await new Promise(r => { I.idle(() => spin(30), {timeout: 5000}); I.idle(d => { left = d.didTimeout ? null : d.timeRemaining(); r(); }, {timeout: 5000}); });
  if (left != null) assert.ok(left <= 21, "remaining: " + left);
  console.log("ok - idle-guard");
});
