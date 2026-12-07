"use strict";
// Point and ring tests that read only what is near the point (polygon-pour.js PourCore), against the
// scans over every edge they replace:
//   grid       a large island's anchor test through its edge grid (islandTest) is touches()'s answer
//   bands      a long ring's point test and winding through its row bands (pointIn, exteriorAt with a
//              memo, as partitionGroups and the plans cast exterior windings) are pointInRing's and
//              the full scan's
// Small integer coordinates put many points on edges, on vertices and collinear with them.
// Run: node tests/pcb/pour-ray-grids.cjs
const assert = require("node:assert/strict");
for (const f of ["model", "spatial", "pcb-appearance", "pcb-pours", "rules", "board-shape", "polygon-pour"])
  require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const C = WafflePolygonPour._internal.core;
let seed = 0x5EED;
const rnd = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n; };
const box = (x, y, w, h) => [x, y, x + w, y, x + w, y + h, x, y + h];
const diamond = (x, y, r) => [x, y - r, x + r, y, x, y + r, x - r, y];
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };

test("grid: an island's anchor test through its edge grid is touches()'s", () => {
  let tests = 0, grids = 0, yes = 0;
  for (let round = 0; round < 60; round++) {
    const S = 20 + rnd(300), input = [{cls: 0, sign: 1, ring: box(0, 0, S, S)}];
    for (let i = 0, n = 5 + rnd(80); i < n; i++) { const x = rnd(S), y = rnd(S); input.push({cls: 1, sign: 1, ring: rnd(2) ? box(x, y, 1 + rnd((S / 6 | 0) + 1), 1 + rnd((S / 6 | 0) + 1)) : diamond(x, y, 1 + rnd(8))}); }
    for (const isl of C.overlayInt(input, 2, w => w[0] > 0 && w[1] === 0)) {
      const m = {asked: 1};
      for (let k = 0; k < 120; k++) {
        const x = rnd(S + 4) - 2, y = rnd(S + 4) - 2;
        const ring = rnd(3) ? box(x, y, rnd(6), rnd(6)) : rnd(2) ? diamond(x, y, 1 + rnd(4)) : [x, y, x + rnd(9), y + rnd(3), x + rnd(2), y + rnd(9)];
        const a = {ring, box: C.boxOf(ring)}, want = C.touches(a, isl);
        assert.equal(C.islandTest(a, isl, m), want, "anchor " + JSON.stringify(ring) + " on an island with " + isl.holes.length + " holes");
        tests++; yes += want;
      }
      if (m.grid) grids++;
    }
  }
  assert.ok(grids > 50 && yes > 1000 && yes < tests - 1000, `grids ${grids}, ${yes} of ${tests} touch`);
});

test("bands: a long ring's point test and winding through its bands are the full scan's", () => {
  let on = 0;
  for (let round = 0; round < 60; round++) {
    const n = 300 + rnd(2000), S = 50 + rnd(400), pts = [];
    for (let k = 0; k < n; k++) { const a = 2 * Math.PI * k / n, r = S / 4 + rnd(S / 4 | 0); pts.push(Math.round(S / 2 + r * Math.cos(a)), Math.round(S / 2 + r * Math.sin(a))); }
    const ring = Int32Array.from(pts), memo = new Map(), boxes = Int32Array.from(C.boxOf(ring));
    C.pointIn(0, 0, ring, memo); C.pointIn(0, 0, ring, memo);
    for (let k = 0; k < 300; k++) {
      let x, y;
      if (rnd(3)) { x = rnd(S + 4) - 2; y = rnd(S + 4) - 2; }
      else { const v = 2 * rnd(n), u = (v + 2) % ring.length; x = ring[v]; y = ring[v + 1]; if (rnd(2)) { x = (ring[v] + ring[u]) >> 1; y = (ring[v + 1] + ring[u + 1]) >> 1; } }
      const want = C.pointInRing(x, y, ring);
      assert.equal(C.pointIn(x, y, ring, memo), want, `point ${x},${y}`);
      on += want === 0;
      const shapes = [{ring, sign: rnd(2) ? 1 : -1, cls: rnd(2)}], plain = new Int32Array(2), banded = new Int32Array(2);
      C.exteriorAt(shapes, boxes, [0], x, y, () => false, plain, null);
      C.exteriorAt(shapes, boxes, [0], x, y, () => false, banded, memo);
      assert.deepEqual([...banded], [...plain], `winding at ${x},${y}`);
    }
  }
  assert.ok(on > 1000, "points on the ring: " + on);
});

console.log(passed + " pour-ray-grids tests passed");
