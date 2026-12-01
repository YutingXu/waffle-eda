"use strict";
// Partitioned pour solves in repourParallel on a worker pool (polygon-pour.js run()): a large
// pour (at least PARTITION threshold input vertices) is cut into independent groups of boundaries,
// solved as pieces on the pool and reassembled. A fake pool runs the pour worker's message logic
// on structured clones of what would be posted (with the transfer list), so it sees exactly what
// a worker would. Checks:
//   ok           the copper is byte-identical to the serial apply(); the reassembled records are
//                transferred, not cloned, and a crash retry rebuilds them identically
//   local-null   pieces answering null fall back to one whole solve, identical copper
//   error-piece  a piece that errors fails only that pour (a second pour still fills)
//   budget       pieces past the budget are cancelled and the pour fails on its budget (no run cancel)
//   gate         two large pours: only one partitions at a time (the first wave included)
// Node only (structuredClone with transfer); scripts/test-jsc.sh skips it.
const assert = require("node:assert/strict");
const paths = require("../support/app-source-paths.cjs");
for (const f of ["model", "parts", "sch-objects", "hierarchy", "board-shape", "stackup", "query", "viastack", "rooms", "component-classes", "pcb-pours", "polygon-pour", "rules"])
  require(paths.appFile(f + ".js"));
require("./dense-board.js");
require("../../app/engine-core.js");
const A = Atrium, PP = AtriumPolygonPour, core = PP._internal.core;

if (!AtriumEngine.components) {
  console.log("pour-partition-pool: skipped (no WebAssembly component kernel: " + (AtriumEngine.failure || AtriumEngine.mode) + ")");
  process.exit(0);
}

// The dense board with every object on a net and one GND pour over the whole outline (about
// 535k input vertices on Top). `extra` adds pours: [layer, net, outline, priority].
function board(extra = []) {
  const {d, defs} = makeAtriumBenchmarkBoard(160), p = A.project("P");
  p.documents = [d]; p.library = [...defs.values()];
  let k = 0;
  for (const i of d.items) { if (i.kind === "part") i.pinNets = {"1": "N" + (k % 16), "2": "N" + ((k + 1) % 16)}; else if (i.kind !== "track") i.net = "N" + (k % 16); k++; }
  d.items.push(PP.make(d.outline, {layer: "Top", net: "GND", pourIndex: 0, removeDeadCopper: false}));
  for (const [layer, net, outline, pourIndex] of extra) d.items.push(PP.make(outline, {layer, net, pourIndex, removeDeadCopper: false}));
  const json = JSON.stringify(p);
  return () => { const q = JSON.parse(json); return {p: q, d: q.documents[0], defs: new Map(q.library.map(x => [x.id, x]))}; };
}
const small = [[10, 10], [30, 10], [30, 25], [10, 25]];
const piece = t => !!(t.groups || t.componentMode);

// Mirrors solveSource's onmessage (the worker): pieces through solvePiece, the rest through solve.
function answer(task) {
  if (piece(task)) return core.solvePiece(task);
  if (task.previewOnly) return null;
  return core.solve(task);
}

function fakePool(mode, log) {
  let busy = 0;
  const pool = {size: 4, available: true, get busy() { return busy; }, run(task, transfer = [], progress, original) {
    const entry = {piece: piece(task), assemble: !!task.componentMode, full: !piece(task) && !task.previewOnly,
      packedBytes: task.packed ? task.head.byteLength + task.data.byteLength : 0, clonedBytes: 0, cancelled: false};
    if (task.componentData) {
      const moved = transfer.includes(task.componentData.buffer);
      entry.recordBytes = task.componentData.byteLength;
      if (!moved) entry.clonedBytes = task.componentData.byteLength;
      entry.moved = moved;
    }
    log.push(entry);
    const input = structuredClone(task, {transfer});
    let settle = null, timer = 0;
    busy++;
    const done = () => { if (settle) { busy--; settle = null; clearTimeout(timer); } };
    const promise = new Promise((ok, no) => {
      settle = {ok, no};
      if (mode === "budget" && entry.piece) return; // a piece that never answers
      timer = setTimeout(() => {
        if (!settle) return;
        const s = settle; done();
        try {
          if (mode === "local-null" && entry.piece) return s.ok(null);
          if (mode === "error-piece" && task.groups) return s.no(Error("worker error in a piece"));
          if (mode === "crash-assemble" && entry.assemble) {
            // The worker crashed: worker-pool.js retries once from the original, without a transfer.
            entry.detached = task.componentData.length === 0;
            const again = typeof original === "function" ? original() : original;
            entry.retryBytes = again.componentData.byteLength;
            return s.ok(answer(structuredClone(again)));
          }
          s.ok(answer(input));
        } catch (e) { s.no(e); }
      }, 0);
    });
    return Object.assign(promise, {cancel() {
      if (!settle) return;
      const s = settle; done(); entry.cancelled = true;
      s.no(Object.assign(Error("cancelled"), {cancelled: true}));
    }});
  }};
  return pool;
}

const pours = d => JSON.stringify(d.pcbDrawing);
async function pooled(copy, mode, options = {}) {
  const c = copy(), log = [];
  const result = await PP.repourParallel(c.d, c.defs, {project: c.p, reuse: false, ...options}, fakePool(mode, log));
  return {c, log, result};
}
function serial(copy) {
  const c = copy();
  PP.apply(c.d, c.defs, {project: c.p, reuse: false});
  return c;
}

(async () => {
  const one = board([["Bottom", "GND", small, 1]]);
  const reference = serial(one);
  assert.equal(JSON.stringify(PP.failures?.(reference.d) || {}), "{}", "the serial fill succeeds");

  // ok: partitioned, identical, the reassembled records are moved to the worker.
  {
    const {c, log, result} = await pooled(one, "ok");
    assert.deepEqual(result.failed, []);
    PP.apply(c.d, c.defs, {project: c.p, result});
    assert.equal(pours(c.d), pours(reference.d), "partitioned copper equals the serial apply");
    const pieces = log.filter(e => e.piece && !e.assemble), assemble = log.filter(e => e.assemble);
    assert.ok(pieces.length >= 2, "the large pour was partitioned (" + pieces.length + " pieces)");
    assert.equal(assemble.length, 1);
    assert.ok(assemble[0].moved && assemble[0].clonedBytes === 0 && assemble[0].recordBytes > 0,
      "the reassembled records are transferred, not cloned");
    const sum = key => log.reduce((n, e) => n + (e[key] || 0), 0);
    console.log("ok: jobs " + log.length + ", pieces " + pieces.length + ", packed " + sum("packedBytes") + " B, cloned " + sum("clonedBytes") +
      " B, records moved " + assemble[0].recordBytes + " B");
  }
  // A crash in the assemble job: the retry rebuilds the same records (the first post detached them).
  {
    const {c, log, result} = await pooled(one, "crash-assemble");
    const assemble = log.find(e => e.assemble);
    assert.ok(assemble.detached, "the first post transferred the records");
    assert.equal(assemble.retryBytes, assemble.recordBytes, "the retry rebuilt every record");
    PP.apply(c.d, c.defs, {project: c.p, result});
    assert.equal(pours(c.d), pours(reference.d), "crash retry copper equals the serial apply");
  }
  // local-null: no exact component result, so the whole task solves in one job.
  {
    const {c, log, result} = await pooled(one, "local-null");
    assert.deepEqual(result.failed, []);
    assert.ok(log.some(e => e.piece), "pieces were tried");
    assert.ok(log.filter(e => e.piece).every(e => !e.assemble), "no reassembly after a null piece");
    PP.apply(c.d, c.defs, {project: c.p, result});
    assert.equal(pours(c.d), pours(reference.d), "unpartitioned fallback equals the serial apply");
  }
  // error-piece: that pour fails, the other pour fills.
  {
    const {c, result} = await pooled(one, "error-piece");
    assert.equal(result.failed.length, 1, JSON.stringify(result.failed));
    assert.equal(result.failed[0].layer, "Top");
    assert.match(result.failed[0].reason, /worker error in a piece/);
    const bottom = result.regions.filter(r => r.layer === "Bottom");
    assert.ok(bottom.length > 0, "the other pour still has copper");
    assert.deepEqual(JSON.stringify(bottom), JSON.stringify(reference.d.pcbDrawing.pours.filter(r => r.layer === "Bottom")));
  }
  // budget: pieces that never answer are cancelled when the pour's budget runs out.
  {
    const {log, result} = await pooled(one, "budget", {budgetMs: 1500});
    assert.ok(result, "a budget failure does not cancel the run");
    assert.equal(result.failed.length, 1, JSON.stringify(result.failed));
    assert.match(result.failed[0].reason, /took longer than/);
    const pieces = log.filter(e => e.piece);
    assert.ok(pieces.length >= 1 && pieces.every(e => e.cancelled), "every piece in flight was cancelled");
    assert.ok(result.regions.some(r => r.layer === "Bottom"), "the other pour still fills");
  }
  // gate: two large pours (stage 1 of both is dispatched in the first wave). Only one partitions
  // at a time; the other solves whole. Count partition plans in flight through the core.
  {
    const two = board([["Top", "N1", one().d.outline, 1]]);
    const ref = serial(two);
    const plan = core.partitionSteps, steps = core.componentSteps;
    // Only the dispatcher's plans (several workers) count: a whole task posted to a worker may
    // still solve its groups one after another there (nativeSolve, one worker), in this process.
    let active = 0, most = 0, plans = 0;
    const mine = new Set(), end = task => { if (mine.delete(task)) active--; };
    core.partitionSteps = function* (task, workers, ...rest) {
      if (workers >= 2) { plans++; active++; most = Math.max(most, active); mine.add(task); }
      const value = yield* plan.call(this, task, workers, ...rest);
      if (!value) end(task);
      return value;
    };
    core.componentSteps = function* (task, ...rest) {
      try { return yield* steps.call(this, task, ...rest); } finally { end(task); }
    };
    try {
      const {c, result} = await pooled(two, "ok");
      assert.deepEqual(result.failed, []);
      PP.apply(c.d, c.defs, {project: c.p, result});
      assert.equal(pours(c.d), pours(ref.d), "two large pours equal the serial apply");
    } finally { core.partitionSteps = plan; core.componentSteps = steps; }
    assert.ok(plans >= 1, "a large pour partitioned");
    assert.equal(most, 1, "only one large pour partitions at a time (" + plans + " plans)");
  }
  console.log("pour-partition-pool: ok");
})().catch(e => { console.error(e); process.exit(1); });
