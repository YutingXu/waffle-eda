"use strict";
// WaffleGeometry.boxGrid and boxPairs + WaffleSpatial lookups, far-box guards, hot JSC tier & reuse.
const {assert, load, lcg, withGlobals} = require("../support/kernel-test.cjs"), vm = require("node:vm");
require("../../app/engine-core.js"); load("model", "parts", "spatial", "rules"); require("../pcb/dense-board.js");
const {boxGrid, boxPairs} = WaffleGeometry, E = globalThis.WaffleEngine, random = lcg(0x5eed);
const overlaps = (b, q) => b[0] <= q[2] && b[2] >= q[0] && b[1] <= q[3] && b[3] >= q[1];
const embedded = vm.runInContext("(" + WaffleGeometry.create.toString() + ")()", vm.createContext());
assert.deepEqual(Object.keys(embedded), Object.keys(WaffleGeometry.create()));
for (const k of Object.keys(embedded)) assert.ok(k in WaffleGeometry, k);
for (let round = 0; round < 8; round++) {
  const n = 600 + Math.floor(random() * 1500), F = [], w = 20 + random() * 200;
  for (let k = 0; k < n; k++) { const x = random() * w, y = random() * w, s = random() < .02 ? random() * w : random() * 1.5; F.push({k, box: [x, y, x + s * random(), y + s * random()]}); }
  if (round % 3 === 0) F.push({k: n, box: [NaN, 1, 2, 3]}, {k: n + 1, box: [0, 0, Infinity, 4]}, {k: n + 2, box: [5, 5, 4, 4]},
    {k: n + 3, box: [-1, -1, w + 1, w + 1]}, {k: n + 4, box: [1e5, -1e5, 1e5 + 1, -1e5 + 1]});
  if (round % 4 === 1) for (let k = 0; k < 300; k++) F.push({k: F.length, box: [3, 3, 3.01, 3.01]});
  const reach = [.2, .5, 1.3][round % 3], size = [.3, .8, 2][round % 3], boxes = Float64Array.from(F.flatMap(f => f.box)), got = [], want = [], chosen = [], sample = [];
  assert.equal(boxPairs(boxes, size, reach, (i, j) => got.push(i + ">" + j)), got.length);
  withGlobals({WaffleEngine: undefined}, () => WaffleRules.kit.pairs(F, reach, (a, b) => want.push(a.k + ">" + b.k)));
  for (let i = 0, st = Math.max(1, Math.floor(F.length / 1024)); i < F.length; i += st) sample.push(Math.max(F[i].box[2] - F[i].box[0], F[i].box[3] - F[i].box[1]));
  sample.sort((a, b) => a - b);
  boxPairs(boxes, Math.max(sample[Math.floor(sample.length * .75)] || 0, reach, .05), reach, (i, j) => chosen.push(Math.min(i, j) + ">" + Math.max(i, j)));
  assert.deepEqual(chosen, want, "round " + round);
  if (E?.available) assert.deepEqual(Array.from(E.gridPairs(boxes, size, reach), String).join(), got.flatMap(v => v.split(">")).join(), "eng " + round);
}
for (const size of [.5, 3]) {
  const grid = boxGrid(size), live = new Map();
  for (let step = 0; step < 4000; step++) {
    const id = Math.floor(random() * 300);
    if (live.has(id) && random() < .5) { grid.remove(id, ...live.get(id)); live.delete(id); }
    else if (!live.has(id)) {
      const x = (random() - .5) * 60, y = (random() - .5) * 60, s = random() < .1 ? random() * 30 : random() * 2;
      live.set(id, [x, y, x + s, y + s * random()]); grid.insert(id, ...live.get(id));
    }
    if (step % 7) continue;
    const x = (random() - .5) * 80, y = (random() - .5) * 80, s = random() < .2 ? 500 : random() * 10, q = [x, y, x + s, y + s], seen = [];
    grid.query(...q, id => seen.push(id)); assert.equal(new Set(seen).size, seen.length);
    assert.deepEqual(seen.filter(id => overlaps(live.get(id), q)).sort((a, b) => a - b), [...live].filter(([, b]) => overlaps(b, q)).map(([id]) => id).sort((a, b) => a - b));
  }
  for (const [id, b] of live) grid.remove(id, ...b); assert.equal(grid.cells, 0);
}
{ // WaffleSpatial integer-key lookups, dense switch, far-box guards (cold & hot) & clear() reuse.
  const {d} = makeWaffleBenchmarkBoard(40), get = Map.prototype.get;
  const boxes = new Map(d.items.map(i => {
    const [x0, y0, x1, y1] = i.points ? Waffle.bounds(i.points) : [i.x, i.y, i.x, i.y], r = i.points ? i.width / 2 : 1;
    return [i, [x0 - r, y0 - r, x1 + r, y1 + r]];
  }));
  const index = WaffleSpatial.create(d.items, i => boxes.get(i), 4), view = [0, 0, 40, 30], all = [-2, -2, 100, 70];
  let gets = 0, ordered = 0, hits, hitsAll;
  Map.prototype.get = function (k) { gets++; return get.call(this, k); }; try { hits = index.query(view); } finally { Map.prototype.get = get; }
  assert.deepEqual([gets, hits], [0, d.items.filter(i => overlaps(boxes.get(i), view))]);
  const moved = d.items[7]; boxes.set(moved, [500, 500, 501, 501]); index.update(moved);
  const fresh = WaffleSpatial.create(d.items, i => boxes.get(i), 4);
  Map.prototype.get = function (k) { ordered++; return get.call(this, k); }; try { hitsAll = fresh.query(all, d.items); } finally { Map.prototype.get = get; }
  assert.deepEqual([index.query([499, 499, 502, 502]), index.query(view).includes(moved), ordered, hitsAll],
    [[moved], false, d.items.length, d.items.filter(i => overlaps(boxes.get(i), all))]);
  const grid = boxGrid(1), seen = [], got = [], hotSeen = [], hotGot = [], far = Float64Array.of(0, 0, 1, 1, 1e17, 0, 1e17, 1, .5, .5, 2, 2, 1e17, .5, 1e17, 2);
  grid.insert(0, 1, 1, 2, 2);
  for (const box of [[1e18, 0, 1e17, 1], [0, 1e18, 1, 1e17], [1e18, 0, -1e17, 1]])
    for (const step of [() => grid.insert(1, ...box), () => grid.walk(...box, () => {}), () => grid.remove(1, ...box)]) assert.throws(step, RangeError);
  assert.throws(() => grid.insert(1, 1e17, 0, 1e17 + 1, 1), RangeError); assert.throws(() => grid.walk(0, 0, Infinity, 1, () => {}), RangeError);
  for (const q of [[-1e300, -1e300, 1e300, 1e300], [NaN, 0, 3, 3], [1e17, 0, 1e17, 1]]) grid.query(...q, id => seen.push(id));
  boxPairs(far, 1, .1, (i, j) => got.push(i + ">" + j));
  for (let round = 0; round < 3000; round++) {
    const x = round % 97 + .5, b = Float64Array.of(x, x, x + 1.5, x + 1.5, x + .7, x, x + 2.25, x + .5);
    boxPairs(b, 1, .1, () => {}); boxGrid(4).query(x, x, x + 9.5, x + 9.5, () => {}); WaffleSpatial.create([b], v => v, 4).query([x, x, x + 2, x + 2]);
  }
  const g4 = boxGrid(4), pt = {box: [1e17, 1, 1e17, 1]}; g4.insert(0, 1, 1, 2, 2); g4.query(4e17, .5, 4e17 + .5, 1, id => hotSeen.push(id));
  boxPairs(far, 1, .1, (i, j) => hotGot.push(i + ">" + j));
  assert.deepEqual([seen, got, hotSeen, hotGot, WaffleSpatial.create([pt], i => i.box, 4).query([1e17 - 1, 0, 1e17 + 1, 2])], [[0], ["0>2", "1>3"], [], ["0>2", "1>3"], [pt]]);
  const huge = {box: [1e200, 0, 1e200, 0]}, coarse = WaffleSpatial.create([huge], i => i.box, 4), about = [9e199, -1, 1.1e200, 1]; // over 256 levels up
  assert.deepEqual([coarse.query(about), coarse.remove(huge), coarse.query(about)], [[huge], 0, []]);
  const kept = boxGrid(1), allIds = g => { const ids = []; g.walk(-20, -20, 20, 20, i => ids.push(i)); return ids; };
  for (let round = 0; round < 400; round++) {
    kept.clear(); assert.equal(kept.cells, 0);
    const fr = boxGrid(1), bs = Array.from({length: Math.floor(random() * 80)}, () => { const x = random() * 30 - 15, y = random() * 30 - 15; return [x, y, x + random() * 4, y + random() * 4]; });
    for (const g of [kept, fr]) bs.forEach((b, i) => g.insert(i, ...b));
    if (round % 3 === 0) for (const g of [kept, fr]) bs.forEach((b, i) => { if (i % 2) g.remove(i, ...b); });
    assert.deepEqual([allIds(kept), kept.cells], [allIds(fr), fr.cells]);
  }
  const Plain = globalThis.Int32Array; let made = 0;
  withGlobals({Int32Array: class Int32Array extends Plain { constructor(...a) { super(...a); made++; } }}, () => {
    const g = boxGrid(1), fill = () => { made = 0; g.clear(); for (let i = 0; i < 100; i++) g.insert(i, i % 10, i, i % 10 + 3, i + 3); return made; };
    assert.ok(fill() > 0); for (let n = 0; n < 4; n++) assert.equal(fill(), 0);
  });
}
console.log("ok   box grid self-join, queries and WaffleSpatial lookups");
