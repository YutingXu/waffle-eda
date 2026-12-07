"use strict";
// The Rust/WebAssembly polygon pour core (engine/src/pour.rs, WaffleEngine.pourSolve) against the
// JS core (polygon-pour.js PourCore().solve), which stays the fallback:
//   * fuzz: random integer tasks full of crossings, T-junctions, coincident and collinear edges,
//     arc tags, anchors and earlier-pour classes give identical islands and stats;
//   * boards: the Eagle and KiCad demo fixtures, the Altium fixture and a dense board with ten
//     pours give identical pours, so identical fill area, and identical connectivity;
//   * refusals (bad input, coordinates past the core's range) return null, never a wrong answer.
// Run: scripts/test-jsc.sh engine-pour        (ATRIUM_ENGINE=wasm requires the module)
//      node tests/pcb/engine-pour.cjs [--fixtures PATH...]   (real .brd, .kicad_pcb, .PcbDoc boards or folders)
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const mode = globalThis.ATRIUM_ENGINE ?? process.env.ATRIUM_ENGINE;
require("../../app/engine-core.js");
const engine = WaffleEngine;
if (mode === "wasm") assert.ok(engine.available, "Rust/WebAssembly kernels: " + engine.failure);
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for (const f of ["model", "parts", "sch-objects", "hierarchy", "board-shape", "board-shape-sources", "stackup", "viastack", "pcb-appearance", "pcb-pours", "polygon-pour",
  "component-classes", "query", "net-ties", "connectivity", "altium-rules", "rules", "signals", "import-link", "source-file", "sch-import", "pcb-import", "io",
  "sexpr", "import-kicad", "import-eagle", "import-easyeda"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
require("./dense-board.js");
const PP = WafflePolygonPour, enc = new TextEncoder();

if (!engine.available) {
  console.log("engine-pour: the Rust/WebAssembly kernels are not loaded (ATRIUM_ENGINE=" + (mode || "auto") + "); nothing to compare");
  return;
}
// A real Wasm RuntimeError carries a stack for an instance that imports the
// solver's memory. Keep the public bridge alive across garbage-collection jobs.
async function testTrappedEngineMemory(root) {
  const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
  const file = part => path.join(root, part);
  let payload;
  vm.runInNewContext(fs.readFileSync(file("app/engine-mvp.js"), "utf8"), {
    WaffleEngine: {install(kind, bytes) { assert.equal(kind, "mvp"); payload = bytes; }}
  });
  const trap = new WebAssembly.Module(Uint8Array.of(
    0,97,115,109,1,0,0,0,1,4,1,96,0,0,2,13,1,1,101,6,109,101,109,111,114,121,2,0,0,
    3,2,1,0,7,8,1,4,116,114,97,112,0,0,10,5,1,3,0,0,11
  ));
  require(file("app/packages/pcb-pours/polygon-pour.js"));
  const core = WafflePolygonPour._internal.core;
  const task = {shapes:[{cls:0,ring:Int32Array.of(0,0,20,0,20,20,0,20),sign:1,tags:null}],
    K:6,hasBoard:false,anchors:[],removeDead:false,minArea:0,minSize:0};
  const exact = core.solve(task).islands;
  assert(exact.length);
  let trapNext = false, calls = 0, memory, buffer;
  const source = fs.readFileSync(file("engine/bridge.js"), "utf8");
  function factory(tap, fail = () => false) {
    const wrap = (instance, module) => ({exports:tap(instance.exports, module)});
    const wasm = Object.create(WebAssembly);
    Object.defineProperties(wasm, {
      Instance:{value:function(module, imports) {
        if (fail()) throw new WebAssembly.LinkError("injected restart failure");
        return wrap(new WebAssembly.Instance(module, imports), module);
      }},
      instantiate:{value:async function(bytes, imports) {
        const {instance,module} = await WebAssembly.instantiate(bytes, imports);
        return {instance:wrap(instance,module), module};
      }}
    });
    return new Function("WebAssembly", source + "\nreturn createWaffleEngine;")(wasm);
  }
  async function collect() {
    for (let i = 0; i < 12; i++) {
      await new Promise(resolve => setImmediate(resolve));
      global.gc();
    }
  }
  const bridge = factory(exports => {
    const own = exports.memory;
    own.grow(4); // Four logical pages and no large fixture.
    memory = new WeakRef(own);
    return {...exports, pour_solve() {
      calls++;
      if (trapNext) new WebAssembly.Instance(trap, {e:{memory:own}}).exports.trap();
      return exports.pour_solve();
    }};
  })("mvp", payload, "wasm");
  assert(bridge.available);
  assert.deepEqual(bridge.pourSolve(task).islands, exact);
  buffer = new WeakRef(memory.deref().buffer);
  trapNext = true;
  globalThis.WaffleEngine = bridge;
  assert.deepEqual(core.solve(task).islands, exact);
  assert.deepEqual(core.solve(task).islands, exact);
  assert.equal(calls, 2);
  assert.equal(bridge.available, false);
  assert.equal(bridge.workerSource(), "");
  assert.equal(bridge.stats.fallbacks, 1);
  assert.match(bridge.failure, /unreachable/);
  await collect();
  assert.equal(globalThis.WaffleEngine, bridge);
  assert.equal(memory.deref(), undefined, "the trapped engine must release its linear memory");
  assert.equal(buffer.deref(), undefined, "the trapped engine must release its ArrayBuffer");
  assert.match(bridge.failure, /unreachable/);
  let action = "solve", shouldFailRestart = false, failMorph = false;
  const instances = [];
  const retry = factory((exports, module) => {
    const own = exports.memory;
    instances.push({module, memory:new WeakRef(own), initial:own.buffer.byteLength});
    return {...exports,
      in_i32(slot, len) {
        if (action === "grow-input" && slot === 0) own.grow(4096);
        if (failMorph && slot === 1) { own.grow(4096); return 0; }
        return exports.in_i32(slot, len);
      },
      pour_solve() {
        if (action === "grow" || action === "grow-refuse" || action === "grow-invalid") own.grow(4096); // Logical pages without writing the backing.
        if (action === "refuse" || action === "grow-refuse") return -2;
        if (action === "invalid" || action === "grow-invalid") return -1;
        return exports.pour_solve();
      }};
  }, () => shouldFailRestart)("mvp", payload, "wasm", true);
  await retry.ready;
  assert(retry.available);
  globalThis.WaffleEngine = retry;
  action = "solve";
  assert.deepEqual(retry.pourSolve(task).islands, exact);
  assert.equal(instances.length, 1, "small status 0 reuses its instance");
  action = "refuse";
  assert.deepEqual(core.solve(task).islands, exact);
  assert.equal(instances.length, 1, "small status -2 reuses its instance");
  action = "invalid";
  assert.equal(retry.pourSolve(task), null);
  assert.equal(instances.length, 1, "small status -1 reuses its instance");
  action = "grow";
  assert.deepEqual(retry.pourSolve(task).islands, exact);
  assert.equal(instances.length, 2, "a successful oversized solve retires its grown instance");
  assert.equal(instances[0].module, instances[1].module);
  assert.equal(instances[0].initial, instances[1].initial);
  await collect();
  assert.equal(instances[0].memory.deref(), undefined);
  action = "grow-invalid";
  assert.equal(retry.pourSolve(task), null);
  assert.equal(instances.length, 3, "status -1 after oversized growth retires its grown instance");
  await collect();
  assert.equal(instances[1].memory.deref(), undefined);
  failMorph = true;
  action = "solve";
  assert.equal(retry.pourSolve(task), null);
  assert.equal(instances.length, 4, "!pMorph after oversized growth retires its grown instance");
  failMorph = false;
  await collect();
  assert.equal(instances[2].memory.deref(), undefined);
  action = "grow-refuse";
  assert.deepEqual(core.solve(task).islands, exact);
  assert.equal(instances.length, 5, "status -2 retires the grown instance");
  await collect();
  assert.equal(instances[3].memory.deref(), undefined);
  action = "grow-input";
  const invalid = core.pack(task).task;
  invalid.head[2] = -1;
  assert.equal(retry.pourSolve(invalid), null);
  assert.equal(instances.length, 6, "invalid packed geometry after allocation releases the oversized instance");
  await collect();
  assert.equal(instances[4].memory.deref(), undefined);
  action = "grow";
  shouldFailRestart = true;
  assert.deepEqual(retry.pourSolve(task).islands, exact, "restart failure after status 0 still returns the solved islands");
  assert.equal(retry.available, false);
  assert.equal(retry.workerSource(), "");
  assert.match(retry.failure, /injected restart failure/);
  await collect();
  assert.equal(instances[5].memory.deref(), undefined);
  assert.deepEqual(core.solve(task).islands, exact);
}
if (process.versions?.node) {
  const {spawnSync} = require("node:child_process");
  const child = spawnSync(process.execPath, ["--expose-gc", "--eval",
    "(" + testTrappedEngineMemory + ")(process.argv[1]).catch(e=>{console.error(e);process.exitCode=1;})",
    path.resolve(__dirname, "../..")], {encoding:"utf8", timeout:10000});
  assert.equal(child.status, 0, child.stderr || child.error?.message);
}

const withEngine = (on, f) => { globalThis.WaffleEngine = on ? engine : undefined; try { return f(); } finally { globalThis.WaffleEngine = engine; } };
const timing = s => Object.fromEntries(Object.entries(s).filter(([k]) => !/^t[A-Z]/.test(k)));
const clean = r => ({islands: r.islands.map(i => ({ring: Array.from(i.ring), tags: Array.from(i.tags), links: i.links,
  holes: i.holes.map(h => ({ring: Array.from(h.ring), tags: Array.from(h.tags)}))})), stats: timing(r.stats)});

// ---------------------------------------------------------------- 1. core fuzz
let seed = 0x5eed;
const random = () => { seed = (Math.imul(1664525, seed) + 1013904223) >>> 0; return seed / 4294967296; };
const int = n => Math.floor(random() * n);
function shape(grid) {
  const kind = int(4), x = int(grid), y = int(grid), w = 1 + int(grid / 2), h = 1 + int(grid / 2), ring = [];
  if (kind === 0) ring.push(x, y, x + w, y, x + w, y + h, x, y + h);                       // rectangle (shared edges)
  else if (kind === 1) for (let i = 0; i < 3 + int(5); i++) ring.push(int(grid), int(grid)); // random, often self-crossing
  else if (kind === 2) { const n = 6 + int(10), r = 1 + int(grid / 3); for (let i = 0; i < n; i++) ring.push(Math.round(x + r * Math.cos(6.283 * i / n)), Math.round(y + r * Math.sin(6.283 * i / n))); }
  else ring.push(x, y, x + w, y, x + w, y + 1, x + 1, y + 1, x + 1, y + h, x, y + h);       // L shape (reflex vertex)
  return ring;
}
const core = PP._internal.PourCore();
let compared = 0, unresolved = 0, nonEmpty = 0;
for (let trial = 0; trial < 400; trial++) {
  const grid = [8, 40, 3000, 2e6][trial % 4], K = 6 + int(3), shapes = [];
  shapes.push({cls: 0, ring: Int32Array.from([0, 0, grid, 0, grid, grid, 0, grid]), sign: 1, tags: null});
  if (random() < .5) shapes.push({cls: 1, ring: Int32Array.from([-1, -1, grid - 2, -1, grid - 2, grid + 1, -1, grid + 1]), sign: 1, tags: null});
  for (let i = int(14); i > 0; i--) {
    const ring = Int32Array.from(shape(grid)), n = ring.length >> 1;
    const tags = random() < .3 ? Int32Array.from({length: n}, () => random() < .5 ? int(4) : -1) : null;
    shapes.push({cls: [2, 2, 3, 4, 5, 6, 7][int(7)] % K, ring, sign: random() < .8 ? 1 : -1, tags});
  }
  const anchors = Array.from({length: int(4)}, () => Int32Array.from(shape(grid)));
  const task = {shapes, K, hasBoard: shapes[1]?.cls === 1, anchors, removeDead: random() < .5, minArea: random() < .3 ? grid : 0, minSize: random() < .3 ? 2 : 0};
  const js = withEngine(false, () => core.solve(task)), rust = engine.pourSolve(task);
  assert.ok(rust, "trial " + trial + " was refused");
  assert.deepEqual(clean(rust), clean(js), "trial " + trial);
  assert.deepEqual(clean(engine.pourSolve(core.pack(task).task)), clean(rust), "packed worker geometry, trial " + trial);
  compared++; if (js.stats.unresolved) unresolved++; if (js.islands.length) nonEmpty++;
}
assert.ok(nonEmpty > 100, "the fuzz produces copper");
// Refusals: malformed tasks and coordinates past the exact range run the JS core instead.
const square = s => Int32Array.from([0, 0, s, 0, s, s, 0, s]);
const ok = {shapes: [{cls: 0, ring: square(10), sign: 1, tags: null}], K: 6, hasBoard: false, anchors: [], removeDead: false, minArea: 0, minSize: 0};
assert.ok(engine.pourSolve(ok));
for (const bad of [{...ok, K: 3}, {...ok, shapes: [{...ok.shapes[0], cls: 9}]}, {...ok, shapes: [{...ok.shapes[0], ring: [0, 0, 1, 0, 1, 1]}]},
  {...ok, shapes: [{...ok.shapes[0], tags: Int32Array.of(1)}]}, {...ok, shapes: [{...ok.shapes[0], sign: 2}]}, {...ok, shapes: [{...ok.shapes[0], ring: square(2e7)}]},
  {...ok, minArea: NaN}]) assert.equal(engine.pourSolve(bad), null);
// The hook: PourCore().solve uses the module when it is there and the JS core otherwise.
assert.deepEqual(clean(core.solve(ok)), clean(withEngine(false, () => core.solve(ok))));
const packed = core.pack(ok).task;
assert.deepEqual(clean(core.solve(packed)), clean(engine.pourSolve(ok)));
assert.deepEqual(clean(withEngine(false, () => core.solve(packed))), clean(engine.pourSolve(ok)));

// Independent groups share the rounding decision and reassemble in source order.
// Repeated vertices exercise large-input dispatch without needing a large fixture.
{
  const boundary = new Int32Array(2 * 262144);
  boundary.set([200000,0,200000,200000,0,200000],boundary.length-6);
  const ring = (cls, points) => ({cls, sign:1, ring:Int32Array.from(points), tags:null});
  const shapes = [ring(2,[125000,125000,145000,125000,145000,145000,125000,145000]),
    {...ring(0,[]),ring:boundary},
    ring(1,[10754,10119,10972,10090,10539,10071]),
    ring(4,[10558,10084,10920,10126,10602,10305]),
    ring(0,[10559,10084,10921,10126,10603,10305])];
  shapes[0].tags = Int32Array.of(4,-1,-1,5);
  const task = {...ok,shapes,anchors:[square(2)]};
  const expected = engine.pourSolve(task);
  const plan = core.partitionSteps(task,3);
  let result = plan.next();
  while (!result.done) result = plan.next();
  assert.equal(result.value?.length,3,"the production loader exposes the component kernel");
  const steps = core.componentSteps(task,result.value);
  let work = steps.next(), forced = false;
  while (!work.done) {
    forced ||= work.value.some(t=>t.snap);
    work = steps.next(work.value.map(t=>core.solvePiece(core.unpack(core.pack(t).task))));
  }
  assert.ok(forced,"a crossing in one group forces the same snap in the other two");
  assert.deepEqual(clean(work.value),clean(expected),"packed workers retain the global trace, tags, links and counts");
  assert.deepEqual(clean(core.solve(task)),clean(expected),"the synchronous path makes the same decision");

  // The live tile keeps independent boundaries through successive edits. An
  // external winding, a new crossing or a change of source order must still
  // give exactly the same rings, tags, anchor links and stats as a fresh solve.
  const outline = {...shapes[1],ring:boundary.slice(-2048)};
  const [obstacle,,a,b,c] = shapes;
  const before = [obstacle,outline,a,b,c];
  let previous = new WeakMap();
  function edit(shapes,options={}) {
    const t = {...task,shapes,...options}, cache = {previous,next:new WeakMap()};
    const calls = engine.stats.calls, result = core.solve(t,cache), used = engine.stats.calls-calls;
    previous = cache.next;
    assert.deepEqual(clean(result),clean(engine.pourSolve(t)));
    return used;
  }
  const first = edit(before);
  assert.ok(edit(before)<first,"an unchanged group reuses its native boundary");
  edit([c,b,a,outline,obstacle]);
  const join = ring(2,[10700,10000,140000,135000,139900,135100,10600,10100]);
  edit([outline,obstacle,join,a,b,c]);
  edit([outline,obstacle,a]);
  const surround = ring(2,[9700,9700,11500,9700,11500,11300,9700,11300]);
  edit([outline,obstacle,a,surround]);
  edit([outline,obstacle,a,surround],{hasBoard:true});
  edit([outline,obstacle,a,surround],{hasBoard:true,K:7});
  edit([outline,obstacle,a],{anchors:[obstacle.ring],removeDead:true});

  // The exact refill of a board sent whole prepares every shape again, so its cache goes by content
  // (cache.content): copies of the same shapes reuse the solved boundaries, and a changed vertex,
  // tag, class, winding or board flag does not.
  // Every other solve gets the task packed, as a solve worker does (its shapes are then read in place,
  // PourCore unpackLazy): both forms give each shape the same digest, so either finds the other's groups.
  const copy = list => list.map(s => ({...s, ring:s.ring.slice(), tags:s.tags ? s.tags.slice() : null}));
  let kept = new Map(), sends = 0;
  function resent(shapes,options={}) {
    const t = {...task,shapes:copy(shapes),...options}, cache = {previous:kept,next:new Map(),content:true};
    const calls = engine.stats.calls, result = core.solve(sends++ % 2 ? core.pack(t).task : t,cache), used = engine.stats.calls-calls;
    kept = cache.next;
    assert.deepEqual(clean(result),clean(engine.pourSolve(t)));
    return used;
  }
  const cold = resent(before), warm = resent(before);
  assert.ok(warm<cold,"copies of unchanged groups reuse their native boundaries");
  assert.equal(warm,1,"only the trace runs when no group changed");
  resent([c,b,a,outline,obstacle]);
  resent([outline,obstacle,join,a,b,c]);
  const moved = {...a,ring:a.ring.map((v,i)=>i%2?v:v+3)};
  assert.ok(resent([outline,obstacle,moved,b,c])>1,"a moved group is solved again");
  const retagged = {...obstacle,tags:Int32Array.of(4,-1,7,5)};
  assert.ok(resent([retagged,outline,a,b,c])>1,"an edge tag is part of a group's content");
  resent([outline,obstacle,a,surround]);
  resent([outline,obstacle,a,surround],{hasBoard:true});
  resent([outline,obstacle,a,surround],{hasBoard:true,K:7});
  resent([outline,obstacle,a],{anchors:[obstacle.ring],removeDead:true});
}

// A large snap-rounded component a few shapes changed in is solved again only in windows around them
// (PourCore windowPatch): its boundary rows must be the full solve's, row for row and in the same
// order, or it declines. Clusters of discs, slabs and grid-aligned rectangles (shared edges and
// corners) in several classes, with and without a board; one to four shapes move, go or arrive.
{
  let seed = 0xC0FFEE;
  const r = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const disc = (cls, cx, cy, rad, n, tag) => { const ring = new Int32Array(2 * n); for (let i = 0; i < n; i++) { const a = 2 * Math.PI * i / n; ring[2 * i] = Math.round(cx + rad * Math.cos(a)); ring[2 * i + 1] = Math.round(cy + rad * Math.sin(a)); } return {cls, sign: 1, ring, tags: new Int32Array(n).fill(tag)}; };
  const slab = (cls, cx, cy, len, wid, ang) => { const c = Math.cos(ang), q = Math.sin(ang); return {cls, sign: 1, tags: null, ring: Int32Array.from([[-len, -wid], [len, -wid], [len, wid], [-len, wid]].flatMap(([x, y]) => [Math.round(cx + x * c - y * q), Math.round(cy + x * q + y * c)]))}; };
  const boxes = list => { const b = new Int32Array(4 * list.length); list.forEach((sh, k) => { const q = core.boxOf(sh.ring); b.set([q[0], q[1], q[2], q[3]], 4 * k); }); return b; };
  let patched = 0, declined = 0, snapped = 0;
  for (let c = 0; c < 80; c++) {
    const world = c % 4, K = world === 3 ? 8 : 6, hasBoard = world >= 2, G = 64;
    const size = world === 1 ? 20000 + Math.floor(r() * 20000) : 400 + Math.floor(r() * 6000), n = world === 1 ? 150 + Math.floor(r() * 250) : 12 + Math.floor(r() * 70);
    const cls = () => { const v = r(); return K === 8 ? (v < .6 ? 2 : v < .7 ? 3 : v < .8 ? 5 : v < .9 ? 6 : 7) : v < .85 ? 2 : v < .92 ? 3 : 5; };
    const make = () => {
      const v = r(), small = world === 1;
      if (world === 2 && v < .5) { const x = Math.floor(r() * size / G) * G, y = Math.floor(r() * size / G) * G, w = (1 + Math.floor(r() * 4)) * G, h = (1 + Math.floor(r() * 4)) * G; return {cls: cls(), sign: 1, tags: null, ring: Int32Array.from([x, y, x + w, y, x + w, y + h, x, y + h])}; }
      return v < .55 ? disc(cls(), r() * size, r() * size, small ? 40 + r() * 400 : 20 + r() * 120, 8 + Math.floor(r() * 20), Math.floor(r() * 50))
        : slab(cls(), r() * size, r() * size, small ? 200 + r() * 4000 : 40 + r() * size / 2, 8 + r() * (small ? 150 : 40), r() < .3 ? Math.floor(r() * 4) * Math.PI / 2 : r() * Math.PI);
    };
    let shapes = [{cls: 0, sign: 1, tags: null, ring: Int32Array.from([-50, -50, size + 50, -50, size + 50, size + 50, -50, size + 50])}];
    if (hasBoard) shapes.push({cls: 1, sign: 1, tags: null, ring: Int32Array.from([-20, -30, size + 30, -20, size + 20, size + 30, -30, size + 20])});
    const fixed = shapes.length, exterior = new Int32Array(K);
    for (let i = 0; i < n; i++) shapes.push(make());
    const whole = list => engine.pourSolve({shapes: list, K, hasBoard, anchors: [], minArea: 0, minSize: 0}, 2, exterior);
    let old = whole(shapes);
    if (!old || old.metrics[0] !== 13) continue;
    snapped++;
    for (let step = 0; step < 5; step++) {
      const next = shapes.slice();
      for (let q = r() < .7 ? 1 : 2 + Math.floor(r() * 3); q > 0; q--) {
        const kind = r(), at = fixed + Math.floor(r() * (next.length - fixed));
        if (kind < .5 && at < next.length) { const sh = next[at], g = world === 2 && r() < .5 ? G : 1, dx = Math.round((r() - .5) * 60) * g, dy = Math.round((r() - .5) * 60) * g; next[at] = {...sh, ring: sh.ring.map((v, i) => v + (i % 2 ? dy : dx))}; }
        else if (kind < .75 && next.length > fixed + 2) next.splice(at, 1);
        else next.splice(Math.min(at, next.length), 0, make());
      }
      const want = whole(next);
      if (!want || want.metrics[0] !== 13) break;
      const donor = {snapped: old, keys: core.shapeDigests(shapes), boxes: boxes(shapes)};
      const got = core.windowPatch(donor, next, core.shapeDigests(next), boxes(next), exterior, K, hasBoard);
      if (!got) declined++;
      else { patched++; assert.deepEqual(Array.from(got.edges), Array.from(want.edges), "window rows, case " + c + " step " + step); }
      shapes = next; old = want;
    }
  }
  assert.ok(snapped > 60 && patched > 250 && declined < patched / 4, "the windowed solve ran: " + patched + " patched, " + declined + " declined, " + snapped + " snapped clusters");
  console.log("engine-pour: " + patched + " windowed component solves equal full solves row for row (" + declined + " declined)");

  // Before the snap round is settled, a windowed solve needs a witness: a place where the component
  // provably needs that round (findWitnesses). Any set of shapes that keeps the shapes near a witness
  // must still need it in the solver's ordinary mode, whatever goes, moves or arrives elsewhere.
  const touches = (sh, box) => { const g = sh.ring; for (let a = 0; a < g.length; a += 2) { const b = (a + 2) % g.length, x0 = Math.min(g[a], g[b]), x1 = Math.max(g[a], g[b]), y0 = Math.min(g[a + 1], g[b + 1]), y1 = Math.max(g[a + 1], g[b + 1]); if (x0 <= box[2] && x1 >= box[0] && y0 <= box[3] && y1 >= box[1]) return true; } return false; };
  let witnesses = 0, trials = 0, solvesWindowed = {}, edits = 0;
  for (let c = 0; c < 60; c++) {
    const K = 6, hasBoard = false, size = c % 2 ? 9000 + Math.floor(r() * 6000) : 1200 + Math.floor(r() * 5000), n = c % 2 ? 220 + Math.floor(r() * 120) : 70 + Math.floor(r() * 80);
    const make = () => r() < .55 ? disc(2, r() * size, r() * size, 30 + r() * 220, 8 + Math.floor(r() * 20), Math.floor(r() * 50)) : slab(2, r() * size, r() * size, 60 + r() * size / 3, 8 + r() * 60, r() < .3 ? Math.floor(r() * 4) * Math.PI / 2 : r() * Math.PI);
    let shapes = [{cls: 0, sign: 1, tags: null, ring: Int32Array.from([-50, -50, size + 50, -50, size + 50, size + 50, -50, size + 50])}];
    for (let i = 0; i < n; i++) shapes.push(make());
    const ext = new Int32Array(K), ordinary = list => engine.pourSolve({shapes: list, K, hasBoard, anchors: [], minArea: 0, minSize: 0}, 1, ext);
    const first = ordinary(shapes);
    if (first && first.metrics[0] === 13) {
      const W = core.findWitnesses(shapes, boxes(shapes));
      for (let q = 0; q < W.length; q += 4) {
        const box = [W[q], W[q + 1], W[q + 2], W[q + 3]], members = shapes.filter(sh => touches(sh, box));
        witnesses++;
        for (let t = 0; t < 3; t++) {
          const others = t ? shapes.filter(sh => !touches(sh, box) && r() < .5).map(sh => r() < .3 ? {...sh, ring: sh.ring.map((v, i) => v + (i % 2 ? 7 : -5))} : sh).filter(sh => !touches(sh, box)) : [];
          const res = ordinary([...members, ...others]);
          trials++;
          assert.equal(res?.metrics[0], 13, "a witness stands while the shapes near it stay, case " + c);
        }
      }
    }
    // The component cache as the exact refill uses it (copies of the shapes, by content): the islands
    // equal a fresh solve's after each edit, whichever way each component was solved.
    const far = disc(2, 3 * size, 3 * size, 200, 12, 1), stats = {};
    const copy = list => list.map(sh => ({...sh, ring: sh.ring.slice(), tags: sh.tags ? sh.tags.slice() : null}));
    let kept = new Map();
    // Each step moves a shape; later steps also delete one or add one elsewhere in the list, so the
    // shapes after it change places (the cache's kept groups follow shapes by content, not by place).
    for (let step = 0; step < 7; step++) {
      if (step) {
        const at = 1 + Math.floor(r() * (shapes.length - 1)), sh = shapes[at], dx = Math.round((r() - .5) * 80), dy = Math.round((r() - .5) * 80), moved = {...sh, ring: sh.ring.map((v, i) => v + (i % 2 ? dy : dx))};
        shapes = shapes.slice();
        if (step === 4 && shapes.length > 8) shapes.splice(at, 1);
        else if (step === 5) shapes.splice(1 + Math.floor(r() * (shapes.length - 1)), 0, {...moved, ring: moved.ring.map((v, i) => v + (i % 2 ? 37 : -53))});
        else shapes[at] = moved;
        edits++;
      }
      const outline = {cls: 0, sign: 1, tags: null, ring: Int32Array.from([-50, -50, 4 * size, -50, 4 * size, 4 * size, -50, 4 * size])};
      const t = {shapes: copy([outline, ...shapes.slice(1), far]), K, hasBoard, anchors: [], removeDead: false, minArea: 0, minSize: 0}, cache = {previous: kept, next: new Map(), content: true, stats};
      const got = core.solve(t, cache), want = engine.pourSolve(t);
      kept = cache.next;
      assert.deepEqual(clean(got).islands, clean(want).islands, "cached solve, case " + c + " step " + step);
    }
    for (const [k, v] of Object.entries(stats)) solvesWindowed[k] = (solvesWindowed[k] || 0) + v;
  }
  assert.ok(witnesses > 20 && trials > 60, "witnesses were found and tried: " + witnesses);
  assert.ok(solvesWindowed.windowed > 20, "the component cache solved changed components in windows: " + JSON.stringify(solvesWindowed));
  // The cache keeps a pour's groups between solves (PourCore planAgain): obstacles in many separate
  // clusters inside one outline, as a real pour has, then moves (some onto a neighbour, some out of
  // their cluster), deletions and insertions. Only the groups a change reaches are joined again, and
  // the islands must equal a fresh solve's every time.
  {
    const K = 6, plan = {}, pitch = 600, side = 24;
    let obstacles = [];
    for (let i = 0; i < side; i++) for (let j = 0; j < side; j++) {
      const x = 400 + i * pitch, y = 400 + j * pitch;
      obstacles.push(disc(2, x, y, 120, 10, 1));
      if (r() < .4) obstacles.push(disc(2, x + 150, y + 40, 90, 8, 1));
      if (r() < .15) obstacles.push(disc(2, x - 100, y - 160, 110, 9, 1));
    }
    const span = 800 + side * pitch;
    const outline = {cls: 0, sign: 1, tags: null, ring: Int32Array.from([0, 0, span, 0, span, span, 0, span])};
    const copy = list => list.map(sh => ({...sh, ring: sh.ring.slice(), tags: sh.tags ? sh.tags.slice() : null}));
    // A step that moves an obstacle in place sends the task as a solve worker gets it from a mended
    // preparation: with a token, the last task's token as its base and the place that changed
    // (PourCore plannedGroups then hashes and matches that shape alone).
    let kept = new Map(), steps = 0, ring = null, band = null, bandHole = null, pairA = null, pairB = null, pairBridge = null, cover = null, token = 0, changed = null;
    for (let step = 0; step < 60; step++) {
      changed = null;
      if (step) {
        const at = Math.floor(r() * obstacles.length), sh = obstacles[at], kind = step % 5, far = kind === 3;
        const dx = Math.round((r() - .5) * (far ? 3 * pitch : 260)), dy = Math.round((r() - .5) * (far ? 3 * pitch : 260)), moved = {...sh, ring: sh.ring.map((v, i) => v + (i % 2 ? dy : dx))};
        obstacles = obstacles.slice();
        // A wide obstacle comes around whole clusters without touching them (they stand, with a new
        // winding around them), later moves, and goes.
        if (step === 20) obstacles.splice(7, 0, ring = disc(2, 400 + 10 * pitch + 290, 400 + 9 * pitch + 310, 1400, 48, 1));
        else if (step === 30) obstacles[obstacles.indexOf(ring)] = ring = {...ring, ring: ring.ring.map((v, i) => v + (i % 2 ? 2 * pitch : -pitch))};
        else if (step === 45) obstacles.splice(obstacles.indexOf(ring), 1);
        // An annulus comes around a cluster and goes: the copper inside its inner circle is a new
        // island, and the cluster's obstacles, standing, are holes of it and then of the pour again.
        else if (step === 50) obstacles.push(band = disc(2, 400 + 4 * pitch, 400 + 4 * pitch, 1500, 48, 1), bandHole = {...disc(2, 400 + 4 * pitch, 400 + 4 * pitch, 1250, 48, 1), sign: -1});
        else if (step === 55) obstacles = obstacles.filter(o => o !== band && o !== bandHole);
        // Two discs joined by a bar, which goes: their group may be kept in two pieces (loose). A disc
        // comes around one piece without meeting either, in the same edit and in a later one: the
        // winding of the others differs between the pieces, so the plan joins them afresh.
        else if (step === 56) obstacles.push(pairA = disc(2, 7000, 100, 50, 12, 3), pairBridge = slab(2, 7150, 100, 150, 20, 0), pairB = disc(2, 7300, 100, 50, 12, 3));
        else if (step === 57) {obstacles = obstacles.filter(o => o !== pairBridge); obstacles.push(cover = disc(2, 7000, 100, 110, 32, 4));}
        else if (step === 58) {obstacles = obstacles.filter(o => o !== cover); obstacles.push(cover = disc(2, 7300, 100, 112, 32, 4));}
        else if (step === 59) obstacles = obstacles.filter(o => o !== cover);
        else if (sh === ring || sh === band || sh === bandHole || sh === pairA || sh === pairB || sh === pairBridge || sh === cover) continue;
        else if (kind === 1) obstacles.splice(at, 1);
        else if (kind === 2) obstacles.splice(Math.floor(r() * obstacles.length), 0, moved);
        else {obstacles[at] = moved; changed = [at + 1];}
      }
      const t = {shapes: copy([outline, ...obstacles]), K, hasBoard: false, anchors: [], removeDead: false, minArea: 0, minSize: 0}, cache = {previous: kept, next: new Map(), content: true, stats: plan};
      const sent = step % 2 ? core.pack(t).task : {...t};
      sent.token = ++token;
      if (changed) {sent.base = token - 1; sent.changed = Int32Array.from(changed);}
      // Now and then a task is sent and its solve is lost: the next one names it as its base, which
      // the kept plan is not of, so that one is planned as before.
      if (step % 13 === 7) {steps++; continue;}
      const got = core.solve(sent, cache), want = engine.pourSolve(t);
      kept = cache.next; steps++;
      assert.deepEqual(clean(got).islands, clean(want).islands, "kept groups, step " + step);
    }
    assert.ok(plan.planKept >= steps - 6, "the groups were kept between solves: " + JSON.stringify(plan));
    assert.ok(plan.planFollowed >= 20, "plans followed the changed places: " + JSON.stringify(plan));
    assert.ok(plan.planLoose >= 40, "groups a change left were kept, not joined again: " + JSON.stringify(plan));
    console.log("engine-pour: over " + steps + " edits of " + obstacles.length + " clustered obstacles the cache kept its groups " + plan.planKept + " times; islands equal fresh solves");
  }
  // A kept group keeps the content key it was solved under only while its shapes keep their order
  // and its exterior winding: shapes that stand but change places in the task (an item moved in the
  // list) put the group's records in another order. Clusters of three discs, each edge tag its own.
  {
    const K = 6, pitch = 600, side = 8, plan = {};
    let obstacles = [], tag = 0;
    for (let i = 0; i < side; i++) for (let j = 0; j < side; j++) {
      const x = 400 + i * pitch, y = 400 + j * pitch;
      obstacles.push(disc(2, x, y, 120, 10, ++tag), disc(2, x + 150, y + 40, 90, 8, ++tag), disc(2, x - 100, y - 160, 110, 9, ++tag));
    }
    const span = 800 + side * pitch;
    const outline = {cls: 0, sign: 1, tags: null, ring: Int32Array.from([0, 0, span, 0, span, span, 0, span])};
    const copy = list => list.map(sh => ({...sh, ring: sh.ring.slice(), tags: sh.tags ? sh.tags.slice() : null}));
    let kept = new Map();
    for (let step = 0; step < 12; step++) {
      if (step) {
        obstacles = obstacles.slice();
        const at = obstacles.findIndex(sh => sh.tags[0] % 3 === 1 && r() < .1);
        // Two discs of one cluster swap places, or one goes to the end of the list.
        if (step % 2) { const k = obstacles.findIndex(sh => sh.tags[0] === obstacles[at].tags[0] + 2); [obstacles[at], obstacles[k]] = [obstacles[k], obstacles[at]]; }
        else obstacles.push(obstacles.splice(at, 1)[0]);
      }
      const t = {shapes: copy([outline, ...obstacles]), K, hasBoard: false, anchors: [], removeDead: false, minArea: 0, minSize: 0}, cache = {previous: kept, next: new Map(), content: true, stats: plan};
      const got = core.solve(step % 3 ? core.pack(t).task : t, cache), want = engine.pourSolve(t);
      kept = cache.next;
      assert.deepEqual(clean(got).islands, clean(want).islands, "reordered shapes, step " + step);
    }
    assert.ok(plan.planKept >= 10, "the groups were kept between solves: " + JSON.stringify(plan));
  }
  // Stage 2 with island shaping through the cache (PourCore shapedSolve): the copper of a pour among
  // clustered obstacles, less earlier copper, with Remove Necks and with Outlines Only, anchors and
  // Remove Dead Copper. Obstacles move, go and come; some pinch the copper into necks and slivers.
  // Each island's erosion and growth is kept by content and the two overlays by groups, and the
  // islands, their links and their order must equal the one-call solve every time.
  for (const shaping of [1, 2]) {
    const K = 7, counts = {}, pitch = 520, side = 14, span = 800 + side * pitch;
    let obstacles = [];
    for (let i = 0; i < side; i++) for (let j = 0; j < side; j++) {
      const x = 400 + i * pitch, y = 400 + j * pitch;
      obstacles.push(disc(2, x, y, 110 + Math.round(r() * 60), 10, 1));
      if (r() < .5) obstacles.push(disc(2, x + 170 + Math.round(r() * 60), y + 30, 90, 8, 1));
      if (r() < .3) obstacles.push(disc(2, x - 40, y + 230 + Math.round(r() * 50), 100, 9, 1));
    }
    // Bars across the whole pour cut the copper into a dozen islands and more; the copper between a
    // bar and a disc is a neck. One bar stops short, so two of the islands join by a wide passage.
    const bar = (x0, y0, x1, y1) => ({cls: 2, sign: 1, tags: null, ring: Int32Array.from([x0, y0, x1, y0, x1, y1, x0, y1])});
    for (const i of [3, 7, 10]) obstacles.push(bar(400 + i * pitch + 350, -50, 400 + i * pitch + 390, i === 7 ? span - 1300 : span + 50));
    for (const j of [4, 9]) obstacles.push(bar(-50, 400 + j * pitch + 350, span + 50, 400 + j * pitch + 390));
    const outline = {cls: 0, sign: 1, tags: null, ring: Int32Array.from([0, 0, span, 0, span, span, 0, span])};
    // A ring-shaped obstacle clear of the others: the copper inside it is an island within a convex
    // hole of the copper around it. A small obstacle comes and goes in that island; with it there the
    // island has a convex hole of its own, which counts in the outer copper's hole (shapedSolve step
    // 3), so the outer copper's erosion is grown again although the copper itself did not change.
    const well = [disc(2, 7800, 3620, 150, 24, 1), {...disc(2, 7800, 3620, 110, 24, 1), sign: -1}], plug = disc(2, 7800, 3620, 40, 12, 1);
    const earlier = [disc(6, 2 * pitch, 8 * pitch, 900, 40, null), bar(10 * pitch, 5 * pitch, 13 * pitch, 5 * pitch + 700), disc(6, 11 * pitch + 200, 11 * pitch + 300, 500, 24, null)].map(sh => ({...sh, cls: 6, tags: null}));
    const anchors = [];
    for (let i = 0; i < side; i += 2) for (let j = 0; j < side; j += 3) { const x = 400 + i * pitch + 260, y = 400 + j * pitch + 260; anchors.push(Int32Array.from([x, y, x + 30, y, x + 30, y + 30, x, y + 30])); }
    const t = PP._internal.discTemplate(34, 2).t, k = t.length / 2, u = PP._internal.discTemplate(37, 2, k).t;
    const keep = [Int32Array.from([300, 300, 700, 300, 700, 340, 300, 340])];
    const morph = shaping === 1 ? {mode: 1, t, u, keep} : {mode: 2, t, keep};
    const copy = list => list.map(sh => ({...sh, ring: sh.ring.slice(), tags: sh.tags ? sh.tags.slice() : null}));
    let kept = new Map(), steps = 0, islands = 0;
    for (let step = 0; step < 40; step++) {
      if (step) {
        const at = Math.floor(r() * obstacles.length), sh = obstacles[at], kind = step % 5;
        const dx = Math.round((r() - .5) * 300), dy = Math.round((r() - .5) * 300), moved = {...sh, ring: sh.ring.map((v, i) => v + (i % 2 ? dy : dx))};
        obstacles = obstacles.slice();
        if (kind === 1) obstacles.splice(at, 1);
        else if (kind === 2) obstacles.splice(Math.floor(r() * obstacles.length), 0, moved);
        else obstacles[at] = moved;
      }
      // Stage 1's copper, as stage 2 takes it: every ring of its islands in class 0.
      const first = engine.pourSolve({shapes: copy([outline, ...obstacles, ...well, ...(step % 20 >= 10 ? [plug] : [])]), K: 6, hasBoard: false, anchors: [], removeDead: false, minArea: 0, minSize: 0}), shapes = [];
      for (const isl of first.islands) { shapes.push({cls: 0, sign: 1, ring: isl.ring, tags: isl.tags}); for (const h of isl.holes) shapes.push({cls: 0, sign: 1, ring: h.ring, tags: h.tags}); }
      const task = {shapes: [...shapes, ...copy(earlier)], K, hasBoard: false, anchors, removeDead: step % 3 !== 0, minArea: step % 4 === 1 ? 40000 : 0, minSize: 0, morph};
      const cache = {previous: kept, next: new Map(), content: true, stats: counts, witness: false};
      const got = core.solve(task, cache), want = engine.pourSolve(task);
      kept = cache.next; steps++; islands += want.islands.length;
      assert.deepEqual(clean(got).islands, clean(want).islands, "island shaping in kept steps, mode " + shaping + ", step " + step);
      assert.equal(got.stats.passes, want.stats.passes, "the main overlay's passes, step " + step);
    }
    assert.equal(counts.shaped, steps, "every solve went by the kept steps: " + JSON.stringify(counts));
    assert.ok(islands > 8 * steps && counts.eroded < counts.shapedIslands / 4, "most islands kept their erosion: " + JSON.stringify(counts));
    if (shaping === 1) assert.ok(counts.dilated < counts.erodedIslands / 4, "most islands of the erosion kept their growth: " + JSON.stringify(counts));
    console.log("engine-pour: " + (shaping === 1 ? "Remove Necks" : "Outlines Only") + " in kept steps equals the one-call solve over " + steps + " edits (" + islands + " islands; " + JSON.stringify({eroded: counts.eroded, of: counts.shapedIslands, grown: counts.dilated, ofEroded: counts.erodedIslands, planKept: counts.planKept, planJoined: counts.planJoined}) + ")");
  }
  console.log("engine-pour: " + witnesses + " snap witnesses stand in " + trials + " trials; over " + edits + " edits the component cache counted " + JSON.stringify(solvesWindowed));
}

// Island shaping overlays the copper of stage 1, one ring an island, and an edit changes an island's
// ring only near the edit: a long ring changed in one stretch continues its old form (PourCore
// ringEdit), so only its changed edges are a window, and a long ring that meets a window enters the
// window's solve as its edges near it, closed outside the reach (clipMember). Rows equal full solves.
{
  let seed = 0xBEEF;
  const r = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const disc = (cls, cx, cy, rad, n, tag) => { const ring = new Int32Array(2 * n); for (let i = 0; i < n; i++) { const a = 2 * Math.PI * i / n; ring[2 * i] = Math.round(cx + rad * Math.cos(a)); ring[2 * i + 1] = Math.round(cy + rad * Math.sin(a)); } return {cls, sign: 1, ring, tags: new Int32Array(n).fill(tag)}; };
  const boxes = list => { const b = new Int32Array(4 * list.length); list.forEach((sh, k) => { const q = core.boxOf(sh.ring); b.set([q[0], q[1], q[2], q[3]], 4 * k); }); return b; };
  const long = list => { const m = new Map(); list.forEach((sh, i) => { if (sh.ring.length >= 2048) m.set(i, {cls: sh.cls, sign: sh.sign, ring: sh.ring.slice(), tags: sh.tags ? sh.tags.slice() : null}); }); return m; };
  let patched = 0, declined = 0, edits = 0, clipped = 0, why = {};
  for (let c = 0; c < 40; c++) {
    const K = 6, size = 20000, n = 1100 + Math.floor(r() * 900), cx = size / 2, cy = size / 2;
    // A long wavy ring (an island of stage 1) with arc tags on some stretches, and obstacles on its edge.
    const big = new Int32Array(2 * n), tags = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++) { const a = 2 * Math.PI * i / n, rad = 7000 + 900 * Math.sin(7 * a) + 300 * Math.sin(31 * a + c); big[2 * i] = Math.round(cx + rad * Math.cos(a)); big[2 * i + 1] = Math.round(cy + rad * Math.sin(a)); if ((i >> 5) % 3 === 0) tags[i] = i >> 5; }
    // (every third ring clockwise: its detours round a window take whole turns the other way)
    if (c % 3 === 0) { for (let i = 0, j = n - 1; i < j; i++, j--) { for (const q of [0, 1]) { const x = big[2 * i + q]; big[2 * i + q] = big[2 * j + q]; big[2 * j + q] = x; } } }
    let shapes = [{cls: 0, sign: 1, ring: big, tags}];
    // (a second long ring, a hole of the island, crossing nothing: it is a member where a window meets it)
    if (c % 2) shapes.push({cls: 0, sign: 1, ring: disc(0, cx, cy, 2500 + r() * 1500, 1100, -1).ring.reverse().map((v, i, a) => a[i ^ 1]), tags: null});
    const fixed = shapes.length;
    for (let k = 0; k < 160; k++) { const v = Math.floor(r() * n); shapes.push(disc(2, big[2 * v] + (r() - .5) * 400, big[2 * v + 1] + (r() - .5) * 400, 40 + r() * 260, 8 + Math.floor(r() * 16), Math.floor(r() * 30))); }
    const exterior = new Int32Array(K), whole = list => engine.pourSolve({shapes: list, K, hasBoard: false, anchors: [], minArea: 0, minSize: 0}, 2, exterior);
    let old = whole(shapes);
    if (!old || old.metrics[0] !== 13) continue;
    for (let step = 0; step < 6; step++) {
      const next = shapes.slice(), ring = next[0].ring.slice(), t = next[0].tags.slice(), m = ring.length >> 1;
      // The island's ring moves a few vertices in one place (away from its first vertex).
      const at = 8 + Math.floor(r() * (m - 24)), span = 1 + Math.floor(r() * 5), dx = Math.round((r() - .5) * 160), dy = Math.round((r() - .5) * 160);
      for (let v = at; v < at + span; v++) { ring[2 * v] += dx; ring[2 * v + 1] += dy; }
      // (sometimes only an edge's tag changes nearby: an arc taken off one edge)
      if (r() < .3) t[at + span + 2] = t[at + span + 2] === 99 ? -1 : 99;
      next[0] = {...next[0], ring, tags: t};
      if (r() < .4) { const k = fixed + Math.floor(r() * (next.length - fixed)), sh = next[k]; next[k] = {...sh, ring: sh.ring.map((v, i) => v + (i % 2 ? 17 : -23))}; }
      const want = whole(next);
      if (!want || want.metrics[0] !== 13) break;
      const donor = {snapped: old, keys: core.shapeDigests(shapes), boxes: boxes(shapes), long: long(shapes)};
      const got = core.windowPatch(donor, next, core.shapeDigests(next), boxes(next), exterior, K, false);
      if (!got) declined++;
      else { patched++; edits += got.window.edits; clipped += got.window.clipped; assert.deepEqual(Array.from(got.edges), Array.from(want.edges), "edited ring rows, case " + c + " step " + step); }
      shapes = next; old = want;
    }
  }
  assert.ok(patched > 120 && edits >= patched && clipped >= patched && declined < patched / 4, `edited long rings: ${patched} patched (${edits} edits, ${clipped} clipped members), ${declined} declined`);
  console.log(`engine-pour: ${patched} windows over edited long rings equal full solves row for row (${clipped} clipped members, ${declined} declined)`);
}

// ---------------------------------------------------------------- 2. boards
function area(doc) {
  let total = 0;
  for (const r of doc.pcbDrawing?.pours || []) for (const ring of WafflePCBPours.contours(r)) {
    let s = 0; const n = ring.length >> 1;
    for (let i = 0, j = n - 1; i < n; j = i++) s += ring[2 * j] * ring[2 * i + 1] - ring[2 * i] * ring[2 * j + 1];
    total += s / 2;
  }
  return total;
}
function compare(name, load) {
  const source = withEngine(false, load);
  const run = on => withEngine(on, () => {
    // Both engine runs start with the same authored IDs, rules and signals.
    const project = source.project && WaffleSignals.attach(Waffle.clone(source.project));
    const doc = project ? project.documents.find(d => d.id === source.doc.id) : Waffle.clone(source.doc);
    const defs = project ? new Map(project.library.map(d => [d.id, d])) : source.defs;
    const t = Date.now();
    if (doc.pcbDrawing?.sourceFill) PP.adopt(doc, defs);
    PP.apply(doc, defs, {});
    return {pours: JSON.stringify(doc.pcbDrawing?.pours || []), area: area(doc), ms: Date.now() - t, conn: WaffleConnectivity.inspect(doc, defs), n: (doc.pcbDrawing?.pours || []).length};
  });
  const before = engine.stats.fallbacks, js = run(false), rust = run(true);
  assert.equal(engine.stats.fallbacks, before, name + ": no pour task was refused");
  assert.ok(Math.abs(rust.area - js.area) <= 1e-6 * Math.max(1, Math.abs(js.area)), name + ": fill area");
  assert.equal(rust.pours, js.pours, name + ": identical pours");
  assert.deepEqual(rust.conn, js.conn, name + ": identical connectivity");
  console.log("  " + name + ": " + js.n + " regions, identical (JS " + js.ms + " ms, Rust/WebAssembly " + rust.ms + " ms)");
}
const fromFile = (file, bytes) => () => {
  if (/\.pcbdoc$/i.test(file)) {
    const r = WaffleIO.read(path.basename(file), new Uint8Array(bytes)), p = Waffle.project("Board");
    p.documents = r.documents || []; p.library = r.library || []; WaffleImportLink.reconcile(p, p.documents); Waffle.validate(p);
    return {project: p, doc: p.documents.find(d => d.kind === "pcb")};
  }
  const [r] = WaffleImportFormats.readSet([{name: path.basename(file), bytes: new Uint8Array(bytes)}]);
  const p = Waffle.project("Board"); p.documents = r.documents; p.library = r.library; WaffleImportLink.reconcile(p, p.documents); Waffle.validate(p);
  return {project: p, doc: p.documents.find(d => d.kind === "pcb")};
};
const FIX = path.join(__dirname, "../fixtures");
console.log("engine-pour: " + compared + " fuzzed tasks identical (" + unresolved + " unresolved snapping)");
compare("Eagle demo", fromFile("demo-eagle.brd", fs.readFileSync(path.join(FIX, "import", "demo-eagle.brd"))));
compare("KiCad demo", fromFile("demo.kicad_pcb", fs.readFileSync(path.join(FIX, "import", "demo.kicad_pcb"))));
compare("Altium fixture", fromFile("PiDP11IOExpander.PcbDoc", fs.readFileSync(path.join(FIX, "altium", "pidp11-io-expander", "PiDP11IOExpander.PcbDoc"))));
compare("dense board, ten pours", () => {
  const {d, defs} = makeWaffleBenchmarkBoard(48);
  let k = 0;
  for (const i of d.items) { if (i.kind === "part") i.pinNets = {"1": "N" + (k % 16), "2": "N" + ((k + 1) % 16)}; else if (i.kind !== "track") i.net = "N" + (k % 16); k++; }
  const rect = (a, b, c, e) => [[a, b], [c, b], [c, e], [a, e]], W = 48 * 2.3, H = 48 * 1.72;
  const polys = [["Top", "N0", rect(1, 1, W / 2, H - 1)], ["Top", "N1", rect(W / 2, 1, W - 1, H - 1)], ["Bottom", "N0", rect(1, 1, W - 1, H / 2)], ["Bottom", "N1", rect(1, H / 2, W - 1, H - 1)]];
  for (let j = 0; j < 6; j++) polys.push([j % 2 ? "Top" : "Bottom", "N" + (j + 2), rect(3 + j * 15, 3, 14 + j * 15, 20)]);
  polys.forEach(([layer, net, o], j) => d.items.push(PP.make(o, {layer, net, pourIndex: j, removeDeadCopper: j % 3 === 0, connectStyle: j % 2 ? "relief" : "direct"})));
  return {doc: d, defs};
});
// --fixtures PATH...: boards, or folders of boards (folders need Node: the JSC shim cannot list them).
const at = process.argv.indexOf("--fixtures"), given = at < 0 ? [] : process.argv.slice(at + 1);
const walk = f => { try { return fs.readdirSync(f).flatMap(n => walk(path.join(f, n))); } catch { return [f]; } };
for (const f of given.flatMap(walk).filter(f => /\.(brd|kicad_pcb|pcbdoc)$/i.test(f)).sort()) {
  let load;
  try { load = fromFile(f, fs.readFileSync(f)); load(); } catch (e) { console.log("  skip " + path.basename(f) + ": " + e.message); continue; }
  compare(path.basename(f), load);
}
console.log("engine-pour: Rust/WebAssembly pour core matches the JS core");
