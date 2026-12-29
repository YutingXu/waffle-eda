"use strict";
// Oracle-parity and scaling tests for WafflePolygonOverlay.core().islands() (STR 2D BVH),
// including worker source() parity.
const assert = require("node:assert/strict");
const O = require("../../app/shared/geometry-graphics/polygon-overlay.js");
const core = O.core();

function rect(x0, y0, x1, y1, cw = false) {
  return cw ? [x0, y0, x0, y1, x1, y1, x1, y0] : [x0, y0, x1, y0, x1, y1, x0, y1];
}

function naiveIslands(rings) {
  const outers = [], holes = [];
  for (const {ring: r, tags} of rings) {
    const a = core.area2(r) / 2, e = {ring: r, tags, area: Math.abs(a), box: core.boxOf(r), holes: []};
    (a > 0 ? outers : holes).push(e);
  }
  const memo = new Map();
  for (const h of holes) {
    let best = null;
    for (const o of outers) {
      if (o.area <= h.area || !core.contains(o.box, h.box) || (best && o.area >= best.area)) continue;
      let side = 0;
      for (let i = 0; i < h.ring.length && !side; i += 2) side = core.pointIn(h.ring[i], h.ring[i + 1], o.ring, memo);
      if (side >= 0) best = o;
    }
    if (best) best.holes.push(h);
  }
  return outers;
}

const sig = out => out.map(o => [o.ring, o.holes.map(h => h.ring)]);

// 1. Edge cases: empty, single outer, 0 holes, nested concentric, equal-area ties, clustered BGA.
assert.deepEqual(core.islands([]), []);
assert.equal(core.islands([{ring: rect(0, 0, 10, 10), tags: [0, 0, 0, 0]}]).length, 1);

{
  const rings = [];
  // Giant board outer + concentric nested rings.
  rings.push({ring: rect(0, 0, 100000, 100000), tags: [-1, -1, -1, -1]});
  rings.push({ring: rect(1000, 1000, 99000, 99000, true), tags: [-1, -1, -1, -1]});
  rings.push({ring: rect(2000, 2000, 98000, 98000), tags: [-1, -1, -1, -1]});
  // Equal-area duplicate outers: tie-breaking must assign the hole to the FIRST outer.
  rings.push({ring: rect(10, 10, 60, 60), tags: [-1, -1, -1, -1]});
  rings.push({ring: rect(10, 10, 60, 60), tags: [-1, -1, -1, -1]});
  rings.push({ring: rect(20, 20, 40, 40, true), tags: [-1, -1, -1, -1]});
  // Dense BGA cluster of 80 outers + 80 holes inside a tiny corner of the giant board.
  for (let i = 0; i < 80; i++) {
    const x = 5000 + (i % 10) * 20, y = 5000 + Math.floor(i / 10) * 20;
    rings.push({ring: rect(x, y, x + 16, y + 16), tags: [-1, -1, -1, -1]});
    rings.push({ring: rect(x + 3, y + 3, x + 13, y + 13, true), tags: [-1, -1, -1, -1]});
    if (i % 4 === 0) rings.push({ring: rect(x + 6, y + 6, x + 10, y + 10), tags: [-1, -1, -1, -1]});
  }
  const got = core.islands(rings), want = naiveIslands(rings);
  assert.deepEqual(sig(got), sig(want), "BVH islands() must match naive O(H*O) oracle identically");

  // Worker source() parity: evaluate source() in a clean scope and compare.
  const prev = globalThis.WafflePolygonOverlay;
  try {
    const workerOverlay = new Function(O.source() + "\nreturn globalThis.WafflePolygonOverlay;")();
    assert.deepEqual(sig(workerOverlay.core().islands(rings)), sig(want), "worker source() islands() matches oracle");
  } finally {
    globalThis.WafflePolygonOverlay = prev;
  }
}

// 2. Scaling & aspect-ratio check: 2000 disjoint outer+hole pairs (2D grid + shuffled 1D vertical column).
{
  const rings = [];
  for (let i = 0; i < 2000; i++) {
    const x = (i % 50) * 20, y = Math.floor(i / 50) * 20;
    rings.push({ring: rect(x, y, x + 16, y + 16), tags: [-1, -1, -1, -1]});
    rings.push({ring: rect(x + 4, y + 4, x + 12, y + 12, true), tags: [-1, -1, -1, -1]});
  }
  const res = core.islands(rings);
  assert.equal(res.length, 2000);
  assert.ok(res.every(o => o.holes.length === 1), "every outer gets its own hole");

  // Shuffled 1D vertical column (all centroids share cx): median-split BVH must split on Y and match oracle.
  const idxs = Array.from({length: 500}, (_, i) => i);
  let seed = 0x9e3779b9;
  for (let i = idxs.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = seed % (i + 1);
    const t = idxs[i]; idxs[i] = idxs[j]; idxs[j] = t;
  }
  const col = [];
  for (const i of idxs) {
    const y = i * 20;
    col.push({ring: rect(0, y, 16, y + 16), tags: [-1, -1, -1, -1]});
    col.push({ring: rect(4, y + 4, 12, y + 12, true), tags: [-1, -1, -1, -1]});
  }
  const gotCol = core.islands(col);
  assert.deepEqual(sig(gotCol), sig(naiveIslands(col)), "shuffled 1D vertical column islands() matches oracle");

  // Concentric rings (coincident centroids + nested containment): must split on area, prune via [minA, maxA],
  // preserve first-index tie-breaking, and match oracle + worker source().
  const conc = [];
  for (let i = 0; i < 400; i++) {
    const s = (400 - i) * 10;
    conc.push({ring: rect(-s, -s, s, s, i % 2 === 1), tags: [-1, -1, -1, -1]});
  }
  const gotConc = core.islands(conc), wantConc = naiveIslands(conc);
  assert.equal(gotConc.length, 200);
  assert.deepEqual(sig(gotConc), sig(wantConc), "concentric rings islands() matches oracle");
  const prev = globalThis.WafflePolygonOverlay;
  try {
    const workerOverlay = new Function(O.source() + "\nreturn globalThis.WafflePolygonOverlay;")();
    assert.deepEqual(sig(workerOverlay.core().islands(conc)), sig(wantConc), "worker source() concentric islands() matches oracle");
  } finally {
    globalThis.WafflePolygonOverlay = prev;
  }

  // Larger concentric scaling check (2000 rings = 1000 outers + 1000 holes).
  const bigConc = [];
  for (let i = 0; i < 2000; i++) {
    const s = (2000 - i) * 10;
    bigConc.push({ring: rect(-s, -s, s, s, i % 2 === 1), tags: [-1, -1, -1, -1]});
  }
  const bigRes = core.islands(bigConc);
  assert.equal(bigRes.length, 1000);
  assert.ok(bigRes.every(o => o.holes.length === 1), "every concentric outer gets its exact immediate inner hole");
}

console.log("ok   polygon-overlay islands BVH parity and worker source");
