"use strict";
// A content cache's kept groups (polygon-pour.js PourCore planAgain) where a ring that is not part of
// a group separates shapes the group holds. The cell join (joinCells) puts shapes that share a grid
// cell in one group however far apart they are in it, and a join over few shapes spread wide (an
// edit that changes shapes far apart) has wide cells. Every ring outside a group must wind the same
// over all its shapes, or the group's one exterior winding is wrong for some of them:
//   across   two discs that come in one edit, one inside a keepout and one outside it, close, with a
//            third far away: joined over one wide cell, the keepout between them
//   around   a ring that comes round one obstacle of a group without nearing it or the others
// With a plan kept loose (stage 1) and joined again (stage 2), the islands equal a fresh solve's.
// Run: ATRIUM_ENGINE=wasm node tests/pcb/pour-plan-separated.cjs
const assert = require("node:assert/strict");
const mode = globalThis.ATRIUM_ENGINE ?? process.env.ATRIUM_ENGINE;
require("../../app/engine-core.js");
const engine = WaffleEngine;
if (mode === "wasm") assert.ok(engine.available, "Rust/WebAssembly kernels: " + engine.failure);
for (const f of ["model", "spatial", "pcb-appearance", "pcb-pours", "rules", "board-shape", "polygon-pour"])
  require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
if (!engine.available) { console.log("pour-plan-separated: the Rust/WebAssembly kernels are not loaded; nothing to compare"); return; }
const core = WafflePolygonPour._internal.core;
const disc = (cls, cx, cy, rad, n, sign = 1) => { const ring = new Int32Array(2 * n); for (let i = 0; i < n; i++) { const a = 2 * Math.PI * i / n; ring[2 * i] = Math.round(cx + rad * Math.cos(a)); ring[2 * i + 1] = Math.round(cy + rad * Math.sin(a)); } return {cls, sign, ring, tags: null}; };
const clean = x => x.islands.map(i => ({ring: Array.from(i.ring), tags: Array.from(i.tags), links: i.links, holes: i.holes.map(h => ({ring: Array.from(h.ring), tags: Array.from(h.tags)}))}));
const copy = list => list.map(sh => ({...sh, ring: sh.ring.slice(), tags: sh.tags ? sh.tags.slice() : null}));
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };

// A pour outline of n vertices round (C, C) with obstacles inside; edit(step, obstacles, r) returns
// the next obstacles. Each step's islands are compared with a fresh solve's.
function run(label, witness, seed, edit, extra = []) {
  const r = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const n = 1600, R = 20000, C = 30000, outline = new Int32Array(2 * n);
  for (let v = 0; v < n; v++) { const a = 2 * Math.PI * v / n, rad = R + 800 * Math.sin(7 * a); outline[2 * v] = Math.round(C + rad * Math.cos(a)); outline[2 * v + 1] = Math.round(C + rad * Math.sin(a)); }
  let obstacles = [];
  for (let i = 0; i < 300; i++) { const a = r() * 2 * Math.PI, d = 2000 + r() * 16000; obstacles.push(disc(2, C + d * Math.cos(a), C + d * Math.sin(a), 80 + r() * 150, 10)); }
  obstacles.push(...extra);
  let kept = new Map(), stats = {};
  for (let step = 0; step < 30; step++) {
    if (step) obstacles = edit(step, obstacles.slice(), r);
    const t = {shapes: copy([{cls: 0, sign: 1, ring: outline, tags: null}, ...obstacles]), K: 6, hasBoard: false, anchors: [], removeDead: false, minArea: 0, minSize: 0};
    const cache = {previous: kept, next: new Map(), content: true, stats, witness};
    const got = core.solve(t, cache), want = engine.pourSolve(t);
    kept = cache.next;
    assert.deepEqual(clean(got), clean(want), label + ", step " + step);
  }
  return stats;
}
const C = 30000;
const put = (list, o, r) => list.splice(Math.floor(r() * (list.length + 1)), 0, o);

for (const witness of [undefined, false]) {
  const kind = witness === false ? "joined again" : "kept loose";
  test("discs that come either side of a keepout, " + kind, () => {
    const keepout = disc(2, C + 9000, C, 3000, 64);
    const s = run("across, " + kind, witness, 0x77, (step, list, r) => {
      const a = r() * 2 * Math.PI, f = r() * 2 * Math.PI;
      for (const o of [disc(2, C + 9000 + 2500 * Math.cos(a), C + 2500 * Math.sin(a), 60, 10), disc(2, C + 9000 + 3200 * Math.cos(a), C + 3200 * Math.sin(a), 60, 10), disc(2, C + 15000 * Math.cos(f), C + 15000 * Math.sin(f), 60, 10)]) put(list, o, r);
      return list;
    }, [keepout]);
    // (a step whose two discs share a cell across the keepout is joined afresh)
    assert.ok(s.planKept >= 12, "the plan was kept: " + JSON.stringify(s));
  });
  test("a ring that comes round one obstacle of a group, " + kind, () => {
    // Pairs of small discs a few hundred units apart: one wide cell may join a pair.
    const pairs = [];
    for (let i = 0; i < 60; i++) { const x = C - 15000 + (i % 10) * 3000, y = C - 9000 + Math.floor(i / 10) * 3000; pairs.push(disc(2, x, y, 30, 8), disc(2, x + 140 + (i % 7) * 20, y, 30, 8)); }
    let at = 0;
    const s = run("around, " + kind, witness, 0x99, (step, list, r) => {
      // A ring round the first disc of a pair, 40 clear of it and of the second; the last one goes.
      // Every other step the ring has a notch the second disc sits in: the whole pair is in the ring's
      // box, one disc inside the ring and one outside.
      const i = at++ % 60, p = pairs[2 * i], q = pairs[2 * i + 1], b = core.boxOf(p.ring), cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
      const e = core.boxOf(q.ring), mx = (e[0] + e[2]) / 2;
      const prev = list.findIndex(o => o.around);
      if (prev >= 0) list.splice(prev, 1);
      const notched = {cls: 2, sign: 1, tags: null, ring: Int32Array.from([cx - 72, cy - 150, mx + 150, cy - 150, mx + 150, cy + 72, mx + 72, cy + 72, mx + 72, cy - 72, mx - 72, cy - 72, mx - 72, cy + 72, cx - 72, cy + 72].map(Math.round))};
      put(list, {...(step % 2 ? disc(2, cx, cy, 72, 16) : notched), around: true}, r);
      return list;
    }, pairs);
    assert.ok(s.planKept >= 20, "the plan was kept: " + JSON.stringify(s));
  });
}
console.log(passed + " passed");
