"use strict";
// Rust/WebAssembly MVP vs simd128 pour kernels vs JS core: selection, fuzz, dense board, memory retirement & idle trim.
const {assert, eq, load, lcg, rect, benchBoard, withGlobals} = require("../support/kernel-test.cjs");
const mode = globalThis.ATRIUM_ENGINE ?? process.env.ATRIUM_ENGINE;
require("../../app/engine-core.js"); const engine = WaffleEngine;
if (mode === "wasm") assert.ok(engine.available, "Wasm: " + engine.failure);
load("model", "parts", "spatial", "pcb-appearance", "pcb-pours", "board-shape", "polygon-pour");
require("../pcb/dense-board.js"); const PP = WafflePolygonPour;
if (!engine.available) { console.log("engine-simd: Wasm not loaded"); return; }
const simdRuns = WebAssembly.validate(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11));
const simdEnv = globalThis.ATRIUM_ENGINE_SIMD ?? process.env.ATRIUM_ENGINE_SIMD, simdOff = simdEnv === "0" || simdEnv === "off";
const mvp = engine.create("mvp"), simd = engine.create("simd128"), engines = [["mvp", mvp]].concat(simd.available ? [["simd128", simd]] : []);
eq([mvp.available, mvp.variant, engine.variant, simd.available, (engine.workerSource().match(/"[A-Za-z0-9+/=]{1000,}"/g) || []).length],
  [true, "mvp", simdOff ? "mvp" : simdRuns ? "simd128" : "mvp", simdRuns && !simdOff, 1]);
const clean = r => JSON.stringify({islands: r.islands.map(i => ({ring: Array.from(i.ring), tags: Array.from(i.tags), links: i.links,
  holes: i.holes.map(h => ({ring: Array.from(h.ring), tags: Array.from(h.tags)}))})), stats: Object.fromEntries(Object.entries(r.stats).filter(([k]) => !/^t[A-Z]/.test(k)))});
const core = PP._internal.PourCore(), jsSolve = task => withGlobals({WaffleEngine: undefined}, () => core.solve(task));
function same(task, name, withJs) {
  const out = engines.map(([k, e]) => { const r = e.pourSolve(task); assert.ok(r, name + ":" + k); return clean(r); });
  for (let k = 1; k < out.length; k++) assert.equal(out[k], out[0], name); if (withJs) assert.equal(out[0], clean(jsSolve(task)), name + ":js"); return out[0];
}
const random = lcg(0x51d), int = n => Math.floor(random() * n);
const circle = (x, y, r, n) => Int32Array.from({length: 2 * n}, (_, k) => Math.round(k & 1 ? y + r * Math.sin(6.283 * (k >> 1) / n) : x + r * Math.cos(6.283 * (k >> 1) / n)));
function shape(grid) {
  const kind = int(5), x = int(grid), y = int(grid), w = 1 + int(grid / 2), h = 1 + int(grid / 2), ring = [];
  if (kind === 0) ring.push(x, y, x + w, y, x + w, y + h, x, y + h);
  else if (kind === 1) for (let i = 3 + int(5); i > 0; i--) ring.push(int(grid), int(grid));
  else if (kind === 2 || kind === 3) ring.push(...circle(x, y, 1 + int(grid / 3), 6 + int(kind === 3 ? 60 : 10)));
  else ring.push(x, y, x + w, y, x + w, y + 1, x + 1, y + 1, x + 1, y + h, x, y + h);
  return ring.map(v => Math.max(-16777216, Math.min(16777216, v)));
}
let copper = 0;
for (let trial = 0; trial < 300; trial++) {
  const grid = [8, 40, 3000, 2e6, 16777214][trial % 5], K = 6 + int(3), shapes = [{cls: 0, ring: Int32Array.from([0, 0, grid, 0, grid, grid, 0, grid]), sign: 1, tags: null}];
  if (random() < .5) shapes.push({cls: 1, ring: Int32Array.from([-1, -1, grid - 2, -1, grid - 2, grid + 1, -1, grid + 1]), sign: 1, tags: null});
  for (let i = int(trial % 3 ? 16 : 60); i > 0; i--) {
    const ring = Int32Array.from(shape(grid)), tags = random() < .3 ? Int32Array.from({length: ring.length >> 1}, () => random() < .5 ? int(4) : -1) : null;
    shapes.push({cls: [2, 2, 3, 4, 5, 6, 7][int(7)] % K, ring, sign: random() < .8 ? 1 : -1, tags});
  }
  const task = {shapes, K, hasBoard: shapes[1]?.cls === 1, anchors: Array.from({length: int(5)}, () => Int32Array.from(shape(grid))),
    removeDead: random() < .5, minArea: random() < .3 ? grid : 0, minSize: random() < .3 ? 2 : 0};
  if (JSON.parse(same(task, "t" + trial, true)).islands.length) copper++;
}
assert.ok(copper > 80);
const tasks = [], W = 64 * 2.3, H = 64 * 1.72;
const polys = [["Top", "N0", rect(1, 1, W / 2, H - 1)], ["Top", "N1", rect(W / 2, 1, W - 1, H - 1)], ["Bottom", "N0", rect(1, 1, W - 1, H / 2)],
  ["Bottom", "N1", rect(1, H / 2, W - 1, H - 1)], ...Array.from({length: 6}, (_, j) => [j % 2 ? "Top" : "Bottom", "N" + (j + 2), rect(3 + j * 20, 3, 18 + j * 20, 25)])]
  .map(([l, n, o], j) => [l, n, o, {removeDeadCopper: j % 3 === 0, connectStyle: j % 2 ? "relief" : "direct"}]);
withGlobals({WaffleEngine: {pourSolve: t => (tasks.push(t), null)}}, () => { const {d, defs} = benchBoard(64, polys); PP.apply(d, defs, {}); });
assert.ok(tasks.length >= 8); tasks.forEach((t, n) => same(t, "d" + n, true));
const mkTask = (c, v, G = 4e6) => ({shapes: [{cls: 0, ring: Int32Array.from([0, 0, G, 0, G, G, 0, G]), sign: 1, tags: null},
  ...Array.from({length: c}, (_, i) => ({cls: 2 + i % 4, ring: circle((i * 7919) % G, (i * 104729) % G, 20000, v), sign: -1, tags: null}))],
K: 6, hasBoard: false, anchors: [], removeDead: false, minArea: 0, minSize: 0});
{
  const e = engine.create("mvp"), t = mkTask(2000, 400), first = e.pourSolve(t);
  assert.ok(first && e.stats.retired === 1 && e.available && e.memoryBytes <= 32 * 1024 * 1024 && clean(e.pourSolve(t)) === clean(first) && e.stats.retired === 2);
  e.pourSolve(tasks[0]); e.pourSolve(tasks[0]); assert.equal(e.stats.retired, 2);
}
{
  const armed = [], FLOOR = 2 * 1024 * 1024, MAX = 32 * 1024 * 1024, t = mkTask(200, 200), sq = {...t, shapes: t.shapes.slice(0, 1)};
  const boxes = Float64Array.from({length: 4 * 60000}, (_, k) => (k >> 2) % 3000 * 10 + (k & 2 ? 9 : 0));
  const nets = [Array.from({length: 40000}, (_, i) => [{kind: "pad", anchors: [{at: [i % 200, i / 200 | 0], id: i, label: "", key: "pad-key-" + i}]}])];
  const kicadBytes = new TextEncoder().encode("(kicad_pcb (version 20240108) " +
    Array.from({length: 12000}, (_, i) => `(segment (start ${i} 0) (end ${i} 1) (width 0.2) (layer "F.Cu") (net 1))`).join(" ") + ")");
  const calls = {
    pourSolve: e => clean(e.pourSolve(t)),
    gridPairs: e => e.gridPairs(boxes, 1000, 0).join(),
    airwires: e => JSON.stringify(e.airwires(nets, ["N"])),
    kicadParse: e => { const r = e.kicadParse(kicadBytes, 3); return r._kPools.segsU32.length + ":" + r._kPools.segsF64.length; }
  };
  let collected = false, unrefs = 0; const fire = () => { assert.equal(armed.length, 1); armed.pop().run(); };
  withGlobals({WeakRef: class { constructor(v) { this.value = v; } deref() { return collected ? undefined : this.value; } },
    clearTimeout: () => {}, setTimeout: (run, ms) => (armed.push({run, ms}), {unref() { unrefs++; }})}, () => {
    for (const [name, call] of Object.entries(calls)) {
      const e = engine.create("mvp"); e.pourSolve(sq); assert.ok(e.memoryBytes <= FLOOR && !armed.length, name);
      const first = call(e), grown = e.memoryBytes; assert.ok(grown > FLOOR && grown <= MAX, name);
      call(e); assert.ok(armed.length === 1 && armed[0].ms === 2000 && unrefs > 0, name);
      call(e); fire(); assert.equal(e.stats.retired, 0, name); fire();
      assert.ok(e.stats.retired === 1 && e.available && e.memoryBytes <= FLOOR && !armed.length && call(e) === first, name);
      fire(); eq([e.stats.retired, armed.length], [1, 0], name); collected = true; call(e); fire(); collected = false; assert.equal(e.stats.retired, 2, name);
    }
    const e1 = engine.create("mvp"), Inst = WebAssembly.Instance, f1 = calls.pourSolve(e1), g1 = e1.memoryBytes;
    WebAssembly.Instance = function () { throw RangeError("out of memory"); }; try { fire(); } finally { WebAssembly.Instance = Inst; }
    assert.ok(e1.stats.retired === 0 && e1.available && e1.memoryBytes === g1 && calls.pourSolve(e1) === f1); fire(); assert.equal(e1.stats.retired, 1);
    const e2 = engine.create("mvp"); calls.pourSolve(e2); assert.equal(e2.pourSolve({get shapes() { throw RangeError("out of memory"); }}), null);
    assert.equal(e2.available, false); fire(); assert.equal(armed.length, 0);
    globalThis.clearTimeout = undefined; const pl = engine.create("mvp"); assert.ok(calls.pourSolve(pl) === calls.pourSolve(pl) && pl.stats.fallbacks === 0 && !armed.length);
  });
}
console.log("engine-simd: ok");
