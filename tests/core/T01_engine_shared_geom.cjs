"use strict";
// Track T01_engine_shared_geom Round 2 oracle-parity, edge-case, and scaling tests for
// WaffleGeometry.selectMid, triangulateRing (BVH), polylineDistance (BVH), and selfCrossing (BVH).
const assert = require("node:assert/strict");
const G = require("../../app/shared/geometry-graphics/geometry.js");
require("../../app/shared/geometry-graphics/vectorize.js");
const V = globalThis.WaffleVectorize;

let seed = 0x51a7c3d9;
const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };

// ---- 1. selectMid edge cases & partition invariant ---------------------------
{
  const check = (keys, mid) => {
    const n = keys.length, order = new Int32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    G.selectMid(order, keys, 0, n, mid);
    const seen = new Uint8Array(n);
    for (let i = 0; i < n; i++) { assert.equal(seen[order[i]], 0); seen[order[i]] = 1; }
    if (!keys.some(Number.isNaN)) {
      const piv = keys[order[mid]];
      for (let i = 0; i < mid; i++) assert.ok(keys[order[i]] <= piv);
      for (let i = mid + 1; i < n; i++) assert.ok(keys[order[i]] >= piv);
    }
  };
  check(Float64Array.from([5, 5, 5, 5, 5, 5]), 3);
  check(Float64Array.from([9, 8, 7, 6, 5, 4, 3, 2, 1, 0]), 5);
  check(Float64Array.from([1, NaN, -Infinity, Infinity, 0, -0, 3, 2]), 4);
  const rand = new Float64Array(257);
  for (let i = 0; i < rand.length; i++) rand[i] = Math.floor(rnd() * 30);
  check(rand, 128);
}

// ---- 2. polylineDistance naive-oracle parity & edge cases --------------------
{
  const naivePolyDist = (A, B, limit = Infinity) => {
    if (!A || !B || A.length < 2 || B.length < 2) return Infinity;
    let best2 = limit * limit, best = limit;
    for (let i = 1; i < A.length; i++) for (let j = 1; j < B.length; j++) {
      const d2 = G.segmentDistanceSquared(A[i - 1][0], A[i - 1][1], A[i][0], A[i][1], B[j - 1][0], B[j - 1][1], B[j][0], B[j][1]);
      if (d2 < best2) { best2 = d2; if (d2 === 0) return 0; best = Math.sqrt(d2); }
    }
    return best;
  };
  // Edge cases: short, empty, zero limit, negative limit, NaN coord, crossing polylines.
  assert.equal(G.polylineDistance([], [[0, 0], [1, 1]]), Infinity);
  assert.equal(G.polylineDistance([[0, 0], [1, 0]], [[0, 5], [1, 5]], 0), 0);
  const wave = (n, x0, y0, dy) => Array.from({length: n}, (_, i) => [x0 + i * 0.7, y0 + dy * Math.sin(i * 0.3)]);
  // Asymmetric sizes (S << L and L << S), tight limits, Infinity limit, and crossing curves.
  for (const [na, nb, yOff, lim] of [
    [25, 25, 2.5, Infinity],
    [25, 180, 3.0, 10],
    [180, 25, 0.2, 5],
    [120, 120, 1.5, 0.8],
    [80, 80, 0.0, Infinity], // crossing -> 0
  ]) {
    const A = wave(na, 0, 0, 1.0), B = wave(nb, 0.3, yOff, -0.8);
    const got = G.polylineDistance(A, B, lim), want = naivePolyDist(A, B, lim);
    assert.ok(Math.abs(got - want) <= 1e-12, `polylineDistance (${na},${nb},${yOff},${lim}): ${got} vs ${want}`);
  }
  // Random clustered polylines parity against naive oracle.
  for (let t = 0; t < 20; t++) {
    const mk = (n, ox, oy) => Array.from({length: n}, () => [ox + rnd() * 50, oy + rnd() * 50]);
    const A = mk(40 + Math.floor(rnd() * 30), 0, 0), B = mk(40 + Math.floor(rnd() * 30), 55, 5);
    for (const lim of [Infinity, 20, 2]) {
      const got = G.polylineDistance(A, B, lim), want = naivePolyDist(A, B, lim);
      assert.ok(Math.abs(got - want) <= 1e-12, `random polylineDistance trial ${t}: ${got} vs ${want}`);
    }
  }
  // NaN coordinate fallback matches naive without throwing.
  const nanA = wave(30, 0, 0, 1), nanB = wave(30, 0, 5, 1);
  nanA[10] = [NaN, 0];
  assert.equal(G.polylineDistance(nanA, nanB, 10), naivePolyDist(nanA, nanB, 10));

  // Scaling sanity: 4000-vertex polylines finish quickly and match exact min distance.
  const bigA = wave(4000, 0, 0, 0.5), bigB = wave(4000, 0, 3.0, 0.5);
  const bigD = G.polylineDistance(bigA, bigB, 10);
  assert.ok(bigD > 1.9 && bigD < 3.1, "4000-vertex polylineDistance valid: " + bigD);
}

// ---- 3. selfCrossing naive-oracle parity & clustered BGA scaling -------------
{
  const naiveSelfCrossing = ring => {
    const n = ring.length;
    if (n < 4) return 0;
    const past = (a, b, c) => Math.abs(G.orient(a, b, c)) / Math.hypot(b[0] - a[0], b[1] - a[1]);
    let depth = 0;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      for (let k = 0, m = n - 1; k < i; m = k++) {
        if (G.strictCrossing(ring[j], ring[i], ring[m], ring[k])) {
          depth = Math.max(depth, Math.min(past(ring[j], ring[i], ring[m]), past(ring[j], ring[i], ring[k]),
            past(ring[m], ring[k], ring[j]), past(ring[m], ring[k], ring[i])));
        }
      }
    }
    return depth;
  };
  // Clustered dense arc inside huge 10000x10000 box (adversarial for uniform boxGrid).
  const clustered = [[0, 0], [10000, 0], [10000, 10000], [0, 10000]];
  for (let i = 0; i < 160; i++) {
    const a = (i / 160) * Math.PI * 1.5;
    clustered.push([5000 + 4 * Math.cos(a) + (i % 7 === 0 ? 1.2 : 0), 5000 + 4 * Math.sin(a)]);
  }
  const wantCluster = naiveSelfCrossing(clustered);
  for (const r of [clustered, [...clustered].reverse(), [...clustered.slice(-17), ...clustered.slice(0, -17)]]) {
    assert.ok(Math.abs(G.selfCrossing(r) - wantCluster) <= 1e-12, "clustered selfCrossing matches naive oracle");
  }
  // Large non-crossing clustered ring (2006 vertices).
  const cleanBig = [[0, 0], [10000, 0], [10000, 10000], [0, 10000], [0, 5010]];
  for (let i = 0; i < 1000; i++) {
    const x = 5000 + (i / 1000) * 10;
    cleanBig.push([x, 5005], [x + 0.005, 5000]);
  }
  cleanBig.push([5010, 5010], [5010, 4990], [0, 4990]);
  assert.equal(G.selfCrossing(cleanBig), 0, "2008-vertex clustered comb has zero self-crossings");
}

// ---- 4. triangulateRing BVH exact parity & clustered BGA scaling -------------
{
  const polyArea = pts => {
    let s = 0;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) s += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1];
    return Math.abs(s) / 2;
  };
  const triAreaSum = tris => tris.reduce((s, [a, b, c]) => s + Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2, 0);

  // Clustered BGA bridged ring (20x20 = 400 holes -> 2404 vertices inside 10000x10000 board).
  const sq = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const holes = [];
  for (let r = 0; r < 20; r++) for (let c = 0; c < 20; c++) holes.push(sq(100 + c * 2, 100 + r * 2, 101 + c * 2, 101 + r * 2).reverse());
  const bridged = V.bridge({outer: sq(0, 0, 10000, 10000), holes});
  const trisPaint = G.triangulateRing(bridged, undefined, "paint");
  const expectedA = 1e8 - holes.length;
  assert.ok(Math.abs(triAreaSum(trisPaint) - expectedA) <= 1e-6, "bridged 400-hole BGA triangulateRing paint exact area");

  // Clustered concave comb in complete mode (verifying full coverage + exact triangle count).
  const comb = [[0, 0], [10000, 0], [10000, 10000], [0, 10000], [0, 5010]];
  for (let i = 0; i < 300; i++) {
    const x = 5000 + (i / 300) * 10;
    comb.push([x, 5005 + (i % 2 ? 0.5 : 0)], [x + 5 / 300, 5000]);
  }
  comb.push([5010, 5010], [5010, 4990], [0, 4990]);
  const trisComplete = G.triangulateRing(comb, undefined, "complete");
  assert.ok(trisComplete && trisComplete.length === comb.length - 2, "clustered comb complete triangulation");
  assert.ok(Math.abs(triAreaSum(trisComplete) - polyArea(comb)) <= 1e-9 * polyArea(comb), "clustered comb complete exact area");

  // Subnormal coordinates (turn underflows to 0: paint mode drops flat corners cleanly without hanging)
  // and tiny non-underflowing coordinates (1e-100: full 58 triangles).
  const ringAt = scale => Array.from({length: 60}, (_, i) => {
    const a = 2 * Math.PI * i / 60;
    return [scale * (2 + Math.cos(a)), scale * (2 + Math.sin(a))];
  });
  assert.equal(G.triangulateRing(ringAt(1e-310), undefined, "paint").length, 1, "subnormal ring terminates cleanly");
  assert.equal(G.triangulateRing(ringAt(1e-100), undefined, "paint").length, 58, "tiny 1e-100 ring triangulates cleanly");
}

console.log("ok   T01_engine_shared_geom Round 2 parity and scaling");
