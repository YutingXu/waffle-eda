"use strict";
// WaffleGeometry.boxGrid and boxPairs, the uniform grid that WaffleSpatial and one-shot broad phases share.
const assert = require("node:assert/strict");
const vm = require("node:vm");
require("../../app/engine-core.js");
for (const m of ["model", "parts", "spatial", "rules"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
require("../pcb/dense-board.js");
const {boxGrid, boxPairs} = WaffleGeometry, E = globalThis.WaffleEngine;
// Blob workers embed the factory's source alone: it runs in an empty realm and gives the same kit.
const embedded = vm.runInContext("(" + WaffleGeometry.create.toString() + ")()", vm.createContext());
assert.deepEqual(Object.keys(embedded), Object.keys(WaffleGeometry.create()), "the factory closes over nothing");
for (const k of Object.keys(embedded)) assert.ok(k in WaffleGeometry, k + " is on WaffleGeometry too");
let seed = 0x5eed;
const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
const overlaps = (b, q) => b[0] <= q[2] && b[2] >= q[0] && b[1] <= q[3] && b[3] >= q[1];
const withoutEngine = fn => {
  const keep = globalThis.WaffleEngine;
  globalThis.WaffleEngine = undefined;
  try { return fn(); } finally { globalThis.WaffleEngine = keep; }
};

// The self-join visits what the DRC broad phase visits, in its order, on hostile input too.
for (let round = 0; round < 8; round++) {
  const n = 600 + Math.floor(random() * 1500), F = [], w = 20 + random() * 200;
  for (let k = 0; k < n; k++) {
    const x = random() * w, y = random() * w, s = random() < .02 ? random() * w : random() * 1.5;
    F.push({k, box: [x, y, x + s * random(), y + s * random()]});
  }
  if (round % 3 === 0) F.push({k: n, box: [NaN, 1, 2, 3]}, {k: n + 1, box: [0, 0, Infinity, 4]}, {k: n + 2, box: [5, 5, 4, 4]},
    {k: n + 3, box: [-1, -1, w + 1, w + 1]}, {k: n + 4, box: [1e5, -1e5, 1e5 + 1, -1e5 + 1]});
  if (round % 4 === 1) for (let k = 0; k < 300; k++) F.push({k: F.length, box: [3, 3, 3.01, 3.01]});
  const reach = [.2, .5, 1.3][round % 3], size = [.3, .8, 2][round % 3];
  const boxes = Float64Array.from(F.flatMap(f => f.box)), got = [];
  const count = boxPairs(boxes, size, reach, (i, j) => got.push(i + ">" + j));
  assert.equal(count, got.length);
  // rules.js pairs() picks its own cell size; compare against its loop at the size it chose.
  const want = [];
  withoutEngine(() => WaffleRules.kit.pairs(F, reach, (a, b) => want.push(a.k + ">" + b.k)));
  const chosen = [];
  const sample = [], stride = Math.max(1, Math.floor(F.length / 1024));
  for (let i = 0; i < F.length; i += stride) sample.push(Math.max(F[i].box[2] - F[i].box[0], F[i].box[3] - F[i].box[1]));
  sample.sort((a, b) => a - b);
  // (pairs() gives the earlier feature first; here a box over many cells comes first)
  boxPairs(boxes, Math.max(sample[Math.floor(sample.length * .75)] || 0, reach, .05), reach, (i, j) => chosen.push(Math.min(i, j) + ">" + Math.max(i, j)));
  assert.deepEqual(chosen, want, "round " + round + ": the pairs() order");
  if (E?.available) assert.deepEqual(Array.from(E.gridPairs(boxes, size, reach), String).join(), got.flatMap(v => v.split(">")).join(), "round " + round + ": the engine order");
}

// Insert, remove and query agree with a brute-force oracle; removal recomputes cells from the box.
for (const size of [.5, 3]) {
  const grid = boxGrid(size), live = new Map();
  for (let step = 0; step < 4000; step++) {
    const id = Math.floor(random() * 300);
    if (live.has(id) && random() < .5) {
      grid.remove(id, ...live.get(id));
      live.delete(id);
    } else if (!live.has(id)) {
      const x = (random() - .5) * 60, y = (random() - .5) * 60, s = random() < .1 ? random() * 30 : random() * 2;
      live.set(id, [x, y, x + s, y + s * random()]);
      grid.insert(id, ...live.get(id));
    }
    if (step % 7) continue;
    const x = (random() - .5) * 80, y = (random() - .5) * 80, s = random() < .2 ? 500 : random() * 10, q = [x, y, x + s, y + s];
    const seen = [];
    grid.query(...q, id => { seen.push(id); });
    assert.equal(new Set(seen).size, seen.length, "each id once");
    assert.deepEqual(seen.filter(id => overlaps(live.get(id), q)).sort((a, b) => a - b),
      [...live].filter(([, b]) => overlaps(b, q)).map(([id]) => id).sort((a, b) => a - b));
  }
  for (const [id, b] of live) grid.remove(id, ...b);
  assert.equal(grid.cells, 0, "removing every box frees every cell");
}

// A viewport query on the dense board looks cells up by integer keys: no Map lookups, no key strings.
{
  const {d} = makeWaffleBenchmarkBoard(40);
  const box = i => {
    const [x0, y0, x1, y1] = i.points ? Waffle.bounds(i.points) : [i.x, i.y, i.x, i.y], r = i.points ? i.width / 2 : 1;
    return [x0 - r, y0 - r, x1 + r, y1 + r];
  };
  const boxes = new Map(d.items.map(i => [i, box(i)]));
  const index = WaffleSpatial.create(d.items, i => boxes.get(i), 4), view = [0, 0, 40, 30];
  const get = Map.prototype.get;
  let gets = 0;
  Map.prototype.get = function (k) { gets++; return get.call(this, k); };
  let hits;
  try { hits = index.query(view); } finally { Map.prototype.get = get; }
  assert.equal(gets, 0);
  assert.deepEqual(hits, d.items.filter(i => overlaps(boxes.get(i), view)));
  const moved = d.items[7];
  boxes.set(moved, [500, 500, 501, 501]);
  index.update(moved);
  assert.deepEqual(index.query([499, 499, 502, 502]), [moved]);
  assert.equal(index.query(view).includes(moved), false);
  // A dense ordered query switches to one pass over the caller's ordered list (one Map.get per item)
  // once the grid walk has found a quarter of the items: walk() must offer done() after each cell.
  const fresh = WaffleSpatial.create(d.items, i => boxes.get(i), 4), all = [-2, -2, 100, 70];
  let ordered = 0;
  Map.prototype.get = function (k) { ordered++; return get.call(this, k); };
  try { hits = fresh.query(all, d.items); } finally { Map.prototype.get = get; }
  assert.equal(ordered, d.items.length, "the dense switch reads each ordered item once");
  assert.deepEqual(hits, d.items.filter(i => overlaps(boxes.get(i), all)));
}
// A cell bound past 2^53 or infinite would walk for ever (#408's 1e16 hang): the grid refuses to walk it,
// a query tests the stored cells instead, a NaN bound walks no cell, and the self-join meets such a box directly.
{
  const grid = boxGrid(1), seen = [];
  grid.insert(0, 1, 1, 2, 2);
  // (first with the far bound given low, which a grid that did not refuse it would end at once)
  for (const box of [[1e18, 0, 1e17, 1], [0, 1e18, 1, 1e17], [1e18, 0, -1e17, 1]]) for (const step of [() => grid.insert(1, ...box), () => grid.walk(...box, () => {}), () => grid.remove(1, ...box)]) assert.throws(step, RangeError);
  assert.throws(() => grid.insert(1, 1e17, 0, 1e17 + 1, 1), RangeError);
  assert.throws(() => grid.walk(0, 0, Infinity, 1, () => {}), RangeError);
  grid.query(-1e300, -1e300, 1e300, 1e300, id => { seen.push(id); });
  grid.query(NaN, 0, 3, 3, id => { seen.push(id); });
  grid.query(1e17, 0, 1e17, 1, id => { seen.push(id); });
  assert.deepEqual(seen, [0], "a wide far query finds the stored box; a NaN or narrow far one finds nothing");
  const far = Float64Array.of(0, 0, 1, 1, 1e17, 0, 1e17, 1, .5, .5, 2, 2, 1e17, .5, 1e17, 2), got = [];
  boxPairs(far, 1, .1, (i, j) => got.push(i + ">" + j));
  assert.deepEqual(got, ["0>2", "1>3"], "far boxes meet each other directly");
}
// The same refusals once the code is hot. JavaScriptCore's optimizing tiers (the macOS app) answer
// Number.isSafeInteger(Math.floor(x)) with true for any x, so a cell check written that way let a far box
// through to the walk; scripts/test-jsc.sh runs this suite there.
{
  for (let round = 0; round < 3000; round++) {
    const x = round % 97 + .5, boxes = Float64Array.of(x, x, x + 1.5, x + 1.5, x + .7, x, x + 2.25, x + .5);
    boxPairs(boxes, 1, .1, () => {});
    boxGrid(4).query(x, x, x + 9.5, x + 9.5, () => {});
    WaffleSpatial.create([boxes], b => b, 4).query([x, x, x + 2, x + 2]);
  }
  const grid = boxGrid(4), seen = [];
  grid.insert(0, 1, 1, 2, 2);
  grid.query(4e17, .5, 4e17 + .5, 1, id => { seen.push(id); });
  assert.deepEqual(seen, [], "a narrow far query tests the stored cells instead of walking");
  const far = Float64Array.of(0, 0, 1, 1, 1e17, 0, 1e17, 1, .5, .5, 2, 2, 1e17, .5, 1e17, 2), got = [];
  boxPairs(far, 1, .1, (i, j) => got.push(i + ">" + j));
  assert.deepEqual(got, ["0>2", "1>3"], "hot: far boxes meet each other directly");
  const point = {box: [1e17, 1, 1e17, 1]}, index = WaffleSpatial.create([point], item => item.box, 4);
  assert.deepEqual(index.query([1e17 - 1, 0, 1e17 + 1, 2]), [point], "hot: a far box is stored at a coarser size");
  // Polish 1: finite coordinate past 4^256 (~1.3e154) must not overflow itemLevel Uint16Array on remove().
  const huge = {box: [1e200, 0, 1e200, 0]}, hugeIdx = WaffleSpatial.create([huge], item => item.box, 4);
  assert.deepEqual(hugeIdx.query([1e200 - 1e190, -1, 1e200 + 1e190, 1]), [huge], "extreme finite coordinate queries cleanly");
  assert.equal(hugeIdx.remove(huge), 0, "extreme finite coordinate removes without Uint8 level wrap crash");
  assert.deepEqual(hugeIdx.query([1e200 - 1e190, -1, 1e200 + 1e190, 1]), [], "removed extreme coordinate is gone");
}
// An emptied grid answers as a new one, also after boxes were removed, and keeps no id or cell.
{
  const kept = boxGrid(1);
  for (let round = 0; round < 400; round++) {
    kept.clear();
    assert.equal(kept.cells, 0);
    const fresh = boxGrid(1), boxes = Array.from({length: Math.floor(random() * 80)}, () => { const x = random() * 30 - 15, y = random() * 30 - 15; return [x, y, x + random() * 4, y + random() * 4]; });
    for (const grid of [kept, fresh]) boxes.forEach((b, i) => grid.insert(i, ...b));
    if (round % 3 === 0) for (const grid of [kept, fresh]) boxes.forEach((b, i) => { if (i % 2) grid.remove(i, ...b); });
    const all = grid => { const ids = []; grid.walk(-20, -20, 20, 20, i => { ids.push(i); }); return ids; };
    assert.deepEqual(all(kept), all(fresh), "round " + round);
    assert.equal(kept.cells, fresh.cells);
  }
  // Filled again as before, it has room: no array is made.
  const Plain = globalThis.Int32Array;
  let made = 0;
  globalThis.Int32Array = class Int32Array extends Plain { constructor(...a) { super(...a); made++; } };
  try {
    const grid = boxGrid(1), fill = () => { made = 0; grid.clear(); for (let i = 0; i < 100; i++) grid.insert(i, i % 10, i, i % 10 + 3, i + 3); return made; };
    assert.ok(fill() > 0);
    for (let n = 0; n < 4; n++) assert.equal(fill(), 0, "arrays made for what the grid held before");
  } finally { globalThis.Int32Array = Plain; }
}

console.log("ok   box grid self-join, queries and WaffleSpatial lookups");
