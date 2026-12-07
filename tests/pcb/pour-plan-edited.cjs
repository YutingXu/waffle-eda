"use strict";
// A content cache's groups when a long ring changes in a stretch (polygon-pour.js PourCore
// ringEdits, planEdited): the copper of an earlier step as one long ring with obstacles along it and
// clusters inside and out, as stage 2 sees a pour. Each step pushes one or two stretches of the ring
// in or out (onto obstacles, off them), and moves, adds or removes obstacles near the stretch: some
// join the ring's group, some come around an obstacle without touching it, one that stood on the ring
// goes. Now and then the ring starts at another vertex, or a second long ring changes too. The plan
// keeps the ring's group, and the islands equal a fresh solve's every step, with and without island
// shaping (Remove Necks).
// Run: ATRIUM_ENGINE=wasm node tests/pcb/pour-plan-edited.cjs
const assert = require("node:assert/strict");
const mode = globalThis.ATRIUM_ENGINE ?? process.env.ATRIUM_ENGINE;
require("../../app/engine-core.js");
const engine = WaffleEngine;
if (mode === "wasm") assert.ok(engine.available, "Rust/WebAssembly kernels: " + engine.failure);
for (const f of ["model", "spatial", "pcb-appearance", "pcb-pours", "rules", "board-shape", "polygon-pour"])
  require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
if (!engine.available) { console.log("pour-plan-edited: the Rust/WebAssembly kernels are not loaded; nothing to compare"); return; }
const PP = WafflePolygonPour, core = PP._internal.core;
let seed = 0x91A2;
const r = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const disc = (cls, cx, cy, rad, n, sign = 1) => { const ring = new Int32Array(2 * n); for (let i = 0; i < n; i++) { const a = 2 * Math.PI * i / n; ring[2 * i] = Math.round(cx + rad * Math.cos(a)); ring[2 * i + 1] = Math.round(cy + rad * Math.sin(a)); } return {cls, sign, ring, tags: null}; };
const clean = x => x.islands.map(i => ({ring: Array.from(i.ring), tags: Array.from(i.tags), links: i.links, holes: i.holes.map(h => ({ring: Array.from(h.ring), tags: Array.from(h.tags)}))}));
const copy = list => list.map(sh => ({...sh, ring: sh.ring.slice(), tags: sh.tags ? sh.tags.slice() : null}));
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };

// A wavy ring of n vertices round (cx, cy), radius R, as polar offsets (edited in place by `push`).
function wavy(cx, cy, R, n, cls) {
  const rad = Float64Array.from({length: n}, (_, v) => R + 0.04 * R * Math.sin(7 * 2 * Math.PI * v / n) + 0.02 * R * Math.sin(23 * 2 * Math.PI * v / n));
  return {cx, cy, n, rad, cls, start: 0, tag: Int32Array.from({length: n}, (_, v) => 100 + (v >> 6))};
}
const shapeOf = w => {
  const ring = new Int32Array(2 * w.n), tags = new Int32Array(w.n);
  for (let k = 0; k < w.n; k++) { const v = (k + w.start) % w.n, a = 2 * Math.PI * v / w.n; ring[2 * k] = Math.round(w.cx + w.rad[v] * Math.cos(a)); ring[2 * k + 1] = Math.round(w.cy + w.rad[v] * Math.sin(a)); tags[k] = w.tag[v]; }
  return {cls: w.cls, sign: 1, ring, tags};
};
const pointOf = (w, v, dr = 0) => { const a = 2 * Math.PI * v / w.n; return [w.cx + (w.rad[v] + dr) * Math.cos(a), w.cy + (w.rad[v] + dr) * Math.sin(a)]; };
// A stretch of L vertices from v pushed out (d > 0) or in, smoothly.
function push(w, v, L, d) { for (let k = 0; k < L; k++) w.rad[(v + k) % w.n] += d * Math.sin(Math.PI * (k + 0.5) / L); }

function run(label, shaping) {
  const K = 6, stats = {};
  const big = wavy(30000, 30000, 20000, 1600, 0), second = wavy(30000, 30000, 4000, 1200, 0);
  let obstacles = [];
  // On the ring (straddling it: they join its group), inside, outside, and inside the second ring.
  for (let i = 0; i < 80; i++) { const [x, y] = pointOf(big, (i * 20 + 7) % big.n); obstacles.push(disc(2, x, y, 150 + Math.round(r() * 80), 10)); }
  // Just inside it: holes of the copper a few units from its edge (in the ring's group when shaped).
  for (let i = 0; i < 80; i++) { const [x, y] = pointOf(big, (i * 20 + 17) % big.n, -72); obstacles.push(disc(2, x, y, 60, 12)); }
  // Near it, in groups of their own, for a stretch to be pushed onto.
  for (let i = 0; i < 120; i++) { const [x, y] = pointOf(big, Math.floor(r() * big.n), (r() < .5 ? -1 : 1) * (170 + r() * 450)); obstacles.push(disc(2, x, y, 50 + Math.round(r() * 50), 8)); }
  for (let i = 0; i < 120; i++) { const a = r() * 2 * Math.PI, d = 6000 + r() * 12000; obstacles.push(disc(2, 30000 + d * Math.cos(a), 30000 + d * Math.sin(a), 100 + Math.round(r() * 200), 8 + Math.floor(r() * 6))); }
  for (let i = 0; i < 40; i++) { const a = r() * 2 * Math.PI, d = 23000 + r() * 4000; obstacles.push(disc(2, 30000 + d * Math.cos(a), 30000 + d * Math.sin(a), 120 + Math.round(r() * 120), 9)); }
  for (let i = 0; i < 30; i++) { const [x, y] = pointOf(second, (i * 40 + 3) % second.n); obstacles.push(disc(2, x, y, 120, 8)); }
  const keepSecond = shaping === 0;
  let morph = null;
  if (shaping) { const t = PP._internal.discTemplate(34, 2).t, k = t.length / 2, u = PP._internal.discTemplate(37, 2, k).t; morph = {mode: 1, t, u, keep: []}; }
  let kept = new Map(), steps = 0;
  for (let step = 0; step < 40; step++) {
    if (step) {
      obstacles = obstacles.slice();
      const v = Math.floor(r() * big.n), L = 3 + Math.floor(r() * 40), d = (r() < .5 ? -1 : 1) * (60 + Math.round(r() * 700));
      push(big, v, L, d);
      if (step % 7 === 3) push(big, (v + 200 + Math.floor(r() * 400)) % big.n, 5 + Math.floor(r() * 20), -d);
      if (step % 9 === 5) big.start = Math.floor(r() * big.n);
      if (keepSecond && step % 4 === 2) push(second, Math.floor(r() * second.n), 4 + Math.floor(r() * 30), (r() < .5 ? -1 : 1) * (80 + Math.round(r() * 300)));
      const [x, y] = pointOf(big, (v + (L >> 1)) % big.n), near = (dx, dy) => [x + dx * (r() - .5), y + dy * (r() - .5)];
      const kind = step % 5;
      if (kind === 0) { const [a, b] = near(1600, 1600); obstacles.splice(Math.floor(r() * obstacles.length), 0, disc(2, a, b, 120 + Math.round(r() * 200), 10)); }
      else if (kind === 1) { const at = obstacles.findIndex(o => Math.hypot(o.ring[0] - x, o.ring[1] - y) < 2500); if (at >= 0) { const dx = Math.round((r() - .5) * 600), dy = Math.round((r() - .5) * 600); obstacles[at] = {...obstacles[at], ring: obstacles[at].ring.map((c, i) => c + (i % 2 ? dy : dx))}; } }
      else if (kind === 2) { const at = obstacles.findIndex((o, i) => i < 80 && Math.hypot(o.ring[0] - x, o.ring[1] - y) < 4000); if (at >= 0) obstacles.splice(at, 1); }
      else if (kind === 3) {
        // A ring that comes round an obstacle near the stretch without touching it, or an annulus.
        const at = obstacles.findIndex(o => Math.hypot(o.ring[0] - x, o.ring[1] - y) < 3000 && o.ring.length <= 28);
        if (at >= 0) { const o = obstacles[at], b = core.boxOf(o.ring), cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2, rad = Math.max(b[2] - b[0], b[3] - b[1]); obstacles.push(disc(2, cx, cy, rad + 90, 24), {...disc(2, cx, cy, rad + 40, 24), sign: -1}); }
      } else {
        // Two discs on either side of the ring, clear of it, and one across the pour: joined again
        // over cells as wide as the change, the two may share one with the ring between them.
        const u = (v + L + 30) % big.n, [ax, ay] = pointOf(big, u, -260), [bx, by] = pointOf(big, u, 260), [cx, cy] = pointOf(big, (u + (big.n >> 1)) % big.n, -900);
        for (const o of [disc(2, ax, ay, 90, 10), disc(2, bx, by, 90, 10), disc(2, cx, cy, 90, 10)]) obstacles.splice(Math.floor(r() * (obstacles.length + 1)), 0, o);
      }
    }
    const shapes = [shapeOf(big), ...(keepSecond ? [shapeOf(second)] : []), ...obstacles];
    const t = {shapes: copy(shapes), K, hasBoard: false, anchors: [], removeDead: false, minArea: 0, minSize: 0};
    if (morph) t.morph = morph;
    const cache = {previous: kept, next: new Map(), content: true, stats, witness: false};
    const got = core.solve(t, cache), want = engine.pourSolve(t);
    kept = cache.next; steps++;
    assert.deepEqual(clean(got), clean(want), label + ", step " + step);
  }
  console.log("  " + label + ": " + steps + " steps " + JSON.stringify(Object.fromEntries(Object.entries(stats).filter(([k]) => /^plan|^shaped|window/.test(k)))));
  return stats;
}

test("an edited long ring keeps its group, and the islands equal a fresh solve's", () => {
  const s = run("plain", 0);
  assert.ok(s.planEdited >= 30, "the plan followed the ring's edits: " + JSON.stringify(s));
});
test("with island shaping, every overlay's plan follows the edits", () => {
  const s = run("Remove Necks", 1);
  assert.ok(s.shaped >= 39 && s.planEdited >= 60, "the kept steps followed the edits: " + JSON.stringify(s));
});
console.log(passed + " passed");
