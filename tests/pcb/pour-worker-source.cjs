"use strict";
// The pour worker's source (polygon-pour.js solveSource) evaluated in a fresh context, as a Worker
// runs it, answering the messages repourParallel posts for a large pour:
//   1. a whole packed task (the path when the pool is busy): the worker partitions it itself
//   2. the partitioned pieces and the reassembly, packed, with the records transferred
// Both give the main thread's copper. Node only (node:vm, structuredClone); scripts/test-jsc.sh skips it.
const assert = require("node:assert/strict"), vm = require("node:vm");
const paths = require("../support/app-source-paths.cjs");
for (const f of ["model", "parts", "sch-objects", "hierarchy", "board-shape", "stackup", "query", "viastack", "rooms", "component-classes", "pcb-pours", "polygon-pour", "rules"])
  require(paths.appFile(f + ".js"));
require("./dense-board.js");
require("../../app/engine-core.js");
const A = Waffle, PP = WafflePolygonPour, core = PP._internal.core;

if (!WaffleEngine.components) {
  console.log("pour-worker-source: skipped (no WebAssembly component kernel: " + (WaffleEngine.failure || WaffleEngine.mode) + ")");
  process.exit(0);
}

// Reach the private worker source through the pool factory.
let source = null;
const pools = globalThis.WaffleWorkerPool;
globalThis.WaffleWorkerPool = {get(name, make) { source = make(); return null; }};
PP._internal.pool();
globalThis.WaffleWorkerPool = pools;
assert.ok(source, "the pour worker source");

const posted = [];
const ctx = {performance, console, Math, WebAssembly, TextDecoder, TextEncoder, atob, btoa, setTimeout, Uint8Array, Int32Array,
  postMessage: (message, transfer = []) => posted.push(structuredClone(message, {transfer}))};
ctx.globalThis = ctx; ctx.self = ctx;
vm.createContext(ctx);
vm.runInContext(source, ctx);
assert.ok(ctx.WaffleEngine?.components, "the worker has the component kernel");
let id = 0;
function post(task, transfer = []) {
  posted.length = 0;
  ctx.onmessage({data: {id: ++id, task: structuredClone(task, {transfer})}});
  const reply = posted.at(-1);
  assert.equal(reply.id, id);
  assert.ok(!reply.error, reply.error);
  return reply.result;
}
const rings = r => JSON.stringify(r.islands.map(i => [Array.from(i.ring), Array.from(i.tags), i.links, i.holes.map(h => [Array.from(h.ring), Array.from(h.tags)])]));

(async () => {
  if (ctx.WaffleEngine.ready) await ctx.WaffleEngine.ready;
  const {d, defs} = makeWaffleBenchmarkBoard(160), p = A.project("P");
  p.documents = [d]; p.library = [...defs.values()];
  d.items.push(PP.make(d.outline, {layer: "Top", net: "GND", pourIndex: 0, removeDeadCopper: false}));
  // The stage-1 task of the pour, as repourParallel hands it to the pool (a busy pool: posted whole).
  let task = null;
  const pool = {size: 1, available: true, busy: 1, run(t, transfer, progress, original) { task = original; return new Promise(() => {}); }};
  const control = {};
  PP.repourParallel(d, defs, {project: p, reuse: false, control}, pool);
  for (let i = 0; i < 400 && !task; i++) await new Promise(r => setTimeout(r, 5));
  control.stopped = true;
  assert.ok(task, "the stage-1 task");
  const vertices = task.shapes.reduce((n, s) => n + s.ring.length / 2, 0);
  assert.ok(vertices >= 262144, "large enough to partition (" + vertices + " vertices)");
  const expected = rings(core.solve(task));

  // 1. Whole and packed, without `unpartitioned`.
  const whole = core.pack(task);
  assert.equal(rings(post(whole.task, whole.transfer)), expected, "the worker's whole solve equals the main thread's");

  // 2. The pieces and the reassembly, posted as run() posts them.
  const plan = core.partitionSteps(task, 4);
  let planned = plan.next();
  while (!planned.done) planned = plan.next();
  assert.ok(planned.value && planned.value.length >= 2, "partitioned into batches");
  const steps = core.componentSteps(task, planned.value);
  let step = steps.next(), moved = 0;
  while (!step.done) step = steps.next(step.value.map(t => {
    const move = typeof t.rebuild === "function", pk = core.pack(t, move);
    if (move) { assert.ok(pk.transfer.includes(t.componentData.buffer), "the records are transferred"); moved++; }
    return post(pk.task, pk.transfer);
  }));
  assert.equal(moved, 1, "one reassembly");
  assert.ok(step.value, "the partitioned solve finished");
  assert.equal(rings(step.value), expected, "the worker's partitioned solve equals the main thread's");
  console.log("pour-worker-source: ok (" + vertices + " vertices, " + planned.value.length + " batches)");
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
