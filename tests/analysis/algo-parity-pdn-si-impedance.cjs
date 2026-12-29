"use strict";
// Oracle-parity and scaling regression tests for algorithmic complexity reductions in:
//   1. app/packages/impedance/impedance-checks.js (KD-tree nearest stitch/cap, per-net neck & hole grids)
//   2. app/packages/si/channel-calls.js (spatial boxGrid neighbour track search)
//   3. app/packages/pdn/pdn.js (spatial padHash gridless overlap merge, indexed series BFS, load/part maps)
//   4. app/packages/si/si.js & return-path.js (capsNear grid, returnPaths/hdiChains spatial indexing)
//   5. app/packages/thermal/ipc2152.js (O(1) pre-indexed net-class current map)
// Runs under Node and JavaScriptCore (./scripts/test-jsc.sh algo-parity-pdn-si-impedance).
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of ["model", "rules", "impedance", "stackup", "rigid-flex", "net-intent", "signals", "si", "return-path", "impedance-checks", "pdn", "ipc2152"]) {
  require(appFile(m + ".js"));
}

const EPS = 1e-6;
const r3 = v => Math.round(v * 1000) / 1000 + 0;
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const now = () => (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now());
// Deterministic PRNG (Mulberry32) for reproducible edge-case & scaling fixtures.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================================
// 1. WaffleImpedanceChecks: referenceChangeCheck, walkNecks, referenceCheck
// ============================================================================
{
  const C = WaffleImpedanceChecks;
  const VTop = {width: .2, minWidth: .18, maxWidth: .22, warnMinWidth: .19, warnMaxWidth: .21, window: 5, tolerance: 10,
    geometry: {structure: "microstrip", refTop: null, refBottom: "Inner 1", h: .2}};
  const VBot = {width: .2, minWidth: .18, maxWidth: .22, warnMinWidth: .19, warnMaxWidth: .21, window: 5, tolerance: 10,
    geometry: {structure: "microstrip", refTop: "Inner 2", refBottom: null, h: .2}};
  const values = t => t.layer === "Top" ? VTop : VBot;

  // Naive O(V * (T + S log S + C log C)) oracle for referenceChangeCheck.
  function naiveRefChange({vias, tracks, refNet, stitches = [], caps = []}, {distance = null, capDistance = 5} = {}) {
    const out = [], byNet = new Map();
    for (const t of tracks) { if (!byNet.has(t.net)) byNet.set(t.net, []); byNet.get(t.net).push(t); }
    for (const via of vias) {
      const touching = (byNet.get(via.net) || []).filter(t => {
        const p = t.points || [];
        return p.length && Math.min(dist(p[0], via.at), dist(p[p.length - 1], via.at)) <= (via.r || 0) + t.width / 2 + EPS;
      });
      const layers = new Map();
      for (const t of touching) if (!layers.has(t.layer)) {
        const g = values(t).geometry;
        layers.set(t.layer, {t, layer: g.refBottom || g.refTop, h: g.h});
      }
      const list = [...layers.values()];
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
        const A = list[i], B = list[j];
        if (A.layer === B.layer) continue;
        const na = refNet(A.layer, via.at), nb = refNet(B.layer, via.at);
        if (na == null || nb == null) continue;
        const d = distance > 0 ? distance : 3 * Math.max(A.h, B.h);
        if (na === nb) {
          const near = stitches.filter(s => s.net === na && s.covers(A.layer) && s.covers(B.layer)).map(s => dist(s.at, via.at)).sort((x, y) => x - y)[0];
          if (near != null && near <= d + EPS) continue;
          out.push({id: via.id, need: "via", actual: near != null ? r3(near) : null, required: r3(d)});
        } else {
          const near = caps.filter(c => c.nets.has(na) && c.nets.has(nb)).map(c => dist(c.at, via.at)).sort((x, y) => x - y)[0];
          if (near != null && near <= capDistance + EPS) continue;
          out.push({id: via.id, need: "cap", actual: near != null ? r3(near) : null, required: capDistance});
        }
      }
    }
    return out;
  }

  // Edge cases: empty, 1-element, exact ties, all-collinear duplicates (Quickselect stress), partial-span covers.
  assert.deepEqual(C.referenceChangeCheck({vias: [], tracks: [], values, refNet: () => "GND", stitches: [], caps: []}), []);
  {
    const rand = rng(1337);
    const tracks = [], vias = [], stitches = [], caps = [];
    // Add 40 collinear duplicate stitches at x=10, y=10 (stress KD-tree Quickselect on equal keys).
    for (let i = 0; i < 40; i++) {
      stitches.push({id: "dup" + i, net: "GND", at: [10, 10], covers: k => i === 39 || k === "Inner 1"});
    }
    // Add 500 random GND/PWR stitches, half partial-span.
    for (let i = 0; i < 500; i++) {
      const full = rand() > 0.4;
      stitches.push({id: "s" + i, net: rand() > 0.2 ? "GND" : "3V3", at: [rand() * 100, rand() * 100], covers: k => full || k === "Inner 1"});
    }
    // Add 250 capacitors including exact distance ties.
    caps.push({id: "ctie1", at: [50 + 6, 50], nets: new Set(["GND", "3V3"])});
    caps.push({id: "ctie2", at: [50 - 6, 50], nets: new Set(["GND", "3V3"])});
    for (let i = 0; i < 250; i++) {
      caps.push({id: "c" + i, at: [rand() * 100, rand() * 100], nets: new Set(rand() > 0.3 ? ["GND", "3V3"] : ["GND", "1V8"])});
    }
    // 80 signal vias (mix of GND->GND and GND->3V3, plus one at [50, 50] for exact tie, plus 30 tracks on one net).
    for (let i = 0; i < 80; i++) {
      const x = i === 0 ? 50 : i === 1 ? 10.4 : rand() * 100;
      const y = i === 0 ? 50 : i === 1 ? 10 : rand() * 100;
      const net = i < 30 ? "BUS0" : "SIG" + i;
      vias.push({id: "v" + i, net, at: [x, y], r: .25});
      tracks.push({id: "ta" + i, net, layer: "Top", width: .2, points: [[x - 2, y], [x, y]]});
      tracks.push({id: "tb" + i, net, layer: "Bottom", width: .2, points: [[x, y], [x + 2, y]]});
    }
    const refNet = (k, at) => k === "Inner 1" ? "GND" : (at[0] < 55 ? "3V3" : "GND");
    const got = C.referenceChangeCheck({vias, tracks, values, refNet, stitches, caps}).map(v => ({id: v.id, need: v.need, actual: v.actual, required: v.required}));
    const want = naiveRefChange({vias, tracks, refNet, stitches, caps});
    assert.deepEqual(got, want, "referenceChangeCheck KD-tree matches naive oracle bit-for-bit");
  }

  // Oracle parity for walkNecks / neckCheck on a dense single net with 60 pads & 200 narrow/wide tracks.
  {
    const rand = rng(42);
    const tracks = [], ends = [];
    for (let i = 0; i < 60; i++) {
      const x = i * 5, y = (i % 4) * 5;
      ends.push({id: "P" + i, net: "N1", at: [x, y], r: .25, layer: i % 5 === 0 ? "Bottom" : "Top", label: "P" + i});
      // Narrow chain of 3 segments from pad (total length varies above and below 2.5 mm).
      const segLen = 0.6 + (i % 5) * 0.2;
      tracks.push({id: "n" + i + "_1", net: "N1", layer: "Top", width: .12, points: [[x, y], [x + segLen, y]]});
      tracks.push({id: "n" + i + "_2", net: "N1", layer: "Top", width: .12, points: [[x + segLen, y], [x + 2 * segLen, y]]});
      tracks.push({id: "n" + i + "_3", net: "N1", layer: "Top", width: .12, points: [[x + 2 * segLen, y], [x + 3 * segLen, y]]});
      // Wide continuation + disconnected narrow segment.
      tracks.push({id: "w" + i, net: "N1", layer: "Top", width: .2, points: [[x + 3 * segLen, y], [x + 4.5, y]]});
      tracks.push({id: "f" + i, net: "N1", layer: "Top", width: .12, points: [[x + 4.5, y + 1 + rand()], [x + 4.8, y + 1 + rand()]]});
    }
    // Naive reference neckCheck.
    const naiveNecks = (() => {
      const segs = [];
      for (const t of tracks) {
        const narrow = t.width + EPS < VTop.warnMinWidth;
        for (let k = 1; k < t.points.length; k++) segs.push({t, a: t.points[k - 1], b: t.points[k], len: dist(t.points[k - 1], t.points[k]), narrow, layer: t.layer});
      }
      const key = p => Math.round(p[0] * 1e3) + "," + Math.round(p[1] * 1e3);
      const out = [], neckSet = new Set();
      for (const e of ends) {
        const nodes = new Map();
        for (const s of segs) for (const p of [s.a, s.b]) { const k = key(p); if (!nodes.has(k)) nodes.set(k, []); nodes.get(k).push(s); }
        const seen = new Set(), ids = new Set();
        let length = 0;
        const stack = segs.filter(s => s.narrow && (e.layer == null || e.layer === "Multi" || s.layer === e.layer) && Math.min(dist(s.a, e.at), dist(s.b, e.at)) <= (e.r || 0) + s.t.width / 2 + EPS);
        while (stack.length) {
          const s = stack.pop();
          if (seen.has(s)) continue;
          seen.add(s); length += s.len; ids.add(s.t.id);
          for (const p of [s.a, s.b]) for (const n of nodes.get(key(p)) || []) if (n.narrow && !seen.has(n) && n.layer === s.layer) stack.push(n);
        }
        if (seen.size) {
          if (length > 2.5 + EPS) out.push({end: e.id, actual: r3(length), ids: [...ids].sort()});
          else for (const id of ids) neckSet.add(id);
        }
      }
      return {out, neckSet};
    })();
    const gotOut = C.neckCheck({tracks, ends, values}).map(v => ({end: v.end, actual: v.actual, ids: [...v.ids].sort()}));
    const gotSet = C.neckCheck.necks({tracks, ends, values});
    assert.deepEqual(gotOut, naiveNecks.out, "neckCheck matches naive oracle");
    assert.deepEqual([...gotSet].sort(), [...naiveNecks.neckSet].sort(), "neckCheck.necks matches naive oracle");

    // Regression: coordinates past 2^53 * CELL (e.g. 2e16) must not infinite-loop in makeEndpointGrid.
    const hugeTracks = [];
    for (let i = 0; i < 20; i++) {
      hugeTracks.push({id: "ht" + i, net: "HUGE", layer: "Top", width: .12, points: [[i * 2, 0], [i * 2 + 1, 0]]});
    }
    hugeTracks.push({id: "ht_far", net: "HUGE", layer: "Top", width: .12, points: [[2e16, 0], [2e16, 3]]});
    const hugeEnds = [{id: "HP1", net: "HUGE", at: [2e16, 0], r: .3, layer: "Top", label: "HP1"}];
    const hugeViol = C.neckCheck({tracks: hugeTracks, ends: hugeEnds, values});
    assert.equal(hugeViol.length, 1, "neckCheck terminates cleanly and finds neck at 2e16");
    assert.equal(hugeViol[0].actual, 3);
  }

  // Oracle parity for referenceCheck with 100 ownHoles (spatial hole grid vs brute force).
  {
    const holes = [];
    for (let i = 0; i < 100; i++) holes.push({net: "SIG", at: [i * 2, (i % 5) * 4], r: .3});
    const tracks = [];
    for (let i = 0; i < 20; i++) tracks.push({id: "rt" + i, net: "SIG", layer: "Top", width: .2, points: [[0, i * 4], [60, i * 4]]});
    const copperAt = (_l, x) => x < 10 || x > 14;
    const copperCuts = (_l, ax, _ay, bx, _by, out) => {
      for (const x of [10, 14]) { const t = (x - ax) / (bx - ax); if (t > EPS && t < 1 - EPS) out.push(t); }
    };
    const fastRes = C.referenceCheck({tracks, values, copperAt, copperCuts, holes});
    // Reference using <= 16 holes per track (filtering only holes within 3 mm of that track's y).
    const oracleRes = tracks.flatMap(t => {
      const nearHoles = holes.filter(h => Math.abs(h.at[1] - t.points[0][1]) <= 3);
      return C.referenceCheck({tracks: [t], values, copperAt, copperCuts, holes: nearHoles});
    });
    assert.deepEqual(fastRes.map(x => [x.id, x.actual, x.longest]), oracleRes.map(x => [x.id, x.actual, x.longest]), "referenceCheck hole grid matches oracle");
  }

  // Scaling check for referenceChangeCheck: N=400 vs 4N=1600 stitches & vias (O(V log S) vs old O(V * S log S)).
  {
    const bench = N => {
      const rand = rng(99);
      const vias = [], tracks = [], stitches = [];
      for (let i = 0; i < N; i++) {
        const x = rand() * 200, y = rand() * 200;
        vias.push({id: "v" + i, net: "N" + i, at: [x, y], r: .25});
        tracks.push({id: "a" + i, net: "N" + i, layer: "Top", width: .2, points: [[x - 1, y], [x, y]]});
        tracks.push({id: "b" + i, net: "N" + i, layer: "Bottom", width: .2, points: [[x, y], [x + 1, y]]});
        stitches.push({id: "s" + i, net: "GND", at: [rand() * 200, rand() * 200], covers: () => true});
      }
      const t0 = now();
      const res = C.referenceChangeCheck({vias, tracks, values, refNet: () => "GND", stitches});
      return {ms: now() - t0, count: res.length};
    };
    const r1 = bench(400), r4 = bench(1600);
    assert.ok(r4.ms < 1500, "referenceChangeCheck(1600x1600) stays fast: " + r4.ms.toFixed(1) + " ms");
    console.log("impedance-checks referenceChangeCheck scaling: N=400 " + r1.ms.toFixed(1) + " ms, 4N=1600 " + r4.ms.toFixed(1) + " ms");
  }
}

// ============================================================================
// 2. api.simulation.channel: spatial boxGrid neighbour search
// ============================================================================
{
  const savedAPICalls = globalThis.WaffleAPICalls;
  let channelHandler = null;
  globalThis.WaffleAPICalls = {
    register(_owner, _kind, handlers) { channelHandler = handlers["simulation.channel"].run; },
    toPlain: x => JSON.parse(JSON.stringify(x)),
    pinRows: () => [],
    plain: v => !!v && typeof v === "object" && !Array.isArray(v)
  };
  delete require.cache[require.resolve(appFile("channel-calls.js"))];
  require(appFile("channel-calls.js"));
  globalThis.WaffleAPICalls = savedAPICalls;
  assert.ok(typeof channelHandler === "function", "channel handler registered");

  const segD = (p, a, b) => WaffleGeometry.pointSegmentDistance(p, a, b);
  const segD2 = (ax, ay, bx, by, cx, cy, dx, dy) => WaffleGeometry.segmentDistanceSquared(ax, ay, bx, by, cx, cy, dx, dy);
  function naiveNeighbours(items, name, tracks, reach) {
    const own2 = tracks.map(t => ({layer: t.layer, w: t.width, pts: t.points}));
    const close = (t, w) => own2.some(s => s.layer === t.layer && s.pts.some((p, k) => k > 0 && t.points.some((q, j) => {
      const lim = reach + (s.w + w) / 2;
      if (j === 0) return t.points.length === 1 && segD(q, s.pts[k - 1], p) <= lim;
      return segD2(t.points[j - 1][0], t.points[j - 1][1], q[0], q[1], s.pts[k - 1][0], s.pts[k - 1][1], p[0], p[1]) <= lim * lim;
    })));
    const out = [];
    for (const i of items) {
      if (i.kind !== "track" || i.net === name || !i.net || !Array.isArray(i.points)) continue;
      if (close(i, i.width || 0)) out.push(i.id);
    }
    return out;
  }

  const rand = rng(2026);
  const doc = Waffle.sheet("pcb", "ChanBoard");
  doc.outline = [[0, 0], [300, 0], [300, 300], [0, 300]];
  // Own tracks: regular segments + one very long diagonal (> 256 grid cells, exercising `big` list) + wide track.
  const ownTracks = [];
  for (let i = 0; i < 40; i++) {
    const x = i * 6, y = (i % 6) * 20;
    const t = {id: "own" + i, kind: "track", net: "CLK", layer: i % 2 ? "Bottom" : "Top", width: i === 0 ? 1.5 : 0.2, points: [[x, y], [x + 4, y + 3], [x + 7, y + 3]]};
    doc.items.push(t); ownTracks.push({layer: t.layer, width: t.width, points: t.points});
  }
  const longOwn = {id: "ownLong", kind: "track", net: "CLK", layer: "Top", width: 0.2, points: [[0, 280], [280, 280]]};
  doc.items.push(longOwn); ownTracks.push({layer: longOwn.layer, width: longOwn.width, points: longOwn.points});
  // Candidate tracks: 350 random + 1-point degenerate track + crossing X-shape track + track near longOwn.
  doc.items.push({id: "pt1_hit", kind: "track", net: "AGG_PT", layer: "Top", width: 0.2, points: [[2, 1.5]]});
  doc.items.push({id: "pt1_miss", kind: "track", net: "AGG_PT2", layer: "Top", width: 0.2, points: [[200, 150]]});
  doc.items.push({id: "near_long", kind: "track", net: "AGG_L", layer: "Top", width: 0.2, points: [[140, 280.8], [145, 280.8]]});
  // Round 2 regression: crossing segments whose 4 endpoints are all > 5 mm from the other segment (distance 0).
  doc.items.push({id: "cross_x", kind: "track", net: "AGG_X", layer: "Top", width: 0.2, points: [[100, 272], [100, 288]]});
  for (let i = 0; i < 350; i++) {
    const x = rand() * 290, y = rand() * 290;
    doc.items.push({id: "ag" + i, kind: "track", net: "A" + (i % 40), layer: i % 2 ? "Bottom" : "Top", width: 0.15 + rand() * 0.4,
      points: [[x, y], [x + (rand() - 0.5) * 12, y + (rand() - 0.5) * 12]]});
  }
  const res = channelHandler(null, {project: {documents: [doc]}, defs: new Map(), doc}, {net: "CLK", neighbours: 1.5});
  const wantIds = naiveNeighbours(doc.items, "CLK", ownTracks, 1.5);
  assert.equal(res.neighboursTruncated, false, "channel neighbour search should not truncate");
  assert.ok(res.neighbours.some(n => n.id === "cross_x"), "crossing same-layer segment detected as neighbour");
  assert.deepEqual(res.neighbours.map(n => n.id), wantIds, "channel spatial neighbour search matches naive O(N*M) oracle");

  // Round 2 regression: non-finite pts[0] followed by touching pts[1]-pts[2] must still detect neighbour.
  {
    const nb = Waffle.sheet("pcb", "ChanNaN");
    nb.items.push({id: "own1", kind: "track", net: "SIG", layer: "Top", width: 0.2, points: [[0, 0], [10, 0]]});
    nb.items.push({id: "nanAgg", kind: "track", net: "AGG", layer: "Top", width: 0.2, points: [[NaN, 0], [5, 0.2], [5, 10]]});
    const out = channelHandler(null, {project: {documents: [nb]}, defs: new Map(), doc: nb}, {net: "SIG", neighbours: 0.5});
    assert.ok(out.neighbours.some(n => n.id === "nanAgg"), "valid second segment after NaN vertex is still detected");
  }

  // Scaling check: 150 vs 600 own & candidate tracks (4x each = 16x quadratic before).
  const benchChan = N => {
    const b = Waffle.sheet("pcb", "ChanScale");
    const r = rng(7);
    for (let i = 0; i < N; i++) {
      b.items.push({id: "o" + i, kind: "track", net: "SIG", layer: "Top", width: 0.2, points: [[i * 2, (i % 20) * 10], [i * 2 + 1.5, (i % 20) * 10 + 1]]});
      const x = r() * (N * 2), y = r() * 200;
      b.items.push({id: "c" + i, kind: "track", net: "N" + i, layer: "Top", width: 0.2, points: [[x, y], [x + 2, y + 1]]});
    }
    const t0 = now();
    const out = channelHandler(null, {project: {documents: [b]}, defs: new Map(), doc: b}, {net: "SIG", neighbours: 1});
    return {ms: now() - t0, n: out.neighbours.length, trunc: out.neighboursTruncated};
  };
  const c1 = benchChan(150), c4 = benchChan(600);
  assert.equal(c4.trunc, false);
  assert.ok(c4.ms < 1000, "channel(600x600) stays fast: " + c4.ms.toFixed(1) + " ms");
  console.log("channel-calls neighbour scaling: N=150 " + c1.ms.toFixed(1) + " ms, 4N=600 " + c4.ms.toFixed(1) + " ms");
}

// ============================================================================
// 3. WafflePDN: gridless overlapping lumps & series discovery parity + scaling
// ============================================================================
{
  const rectRing = (cx, cy, w, h) => Float64Array.from([cx - w / 2, cy - h / 2, cx + w / 2, cy - h / 2, cx + w / 2, cy + h / 2, cx - w / 2, cy + h / 2]);
  const makeGridlessJob = P => {
    const pads = [], tracks = [];
    // Source at x=0, sink at x=(P-1)*2; every 5th pad has an overlapping via-in-pad (duplicate/offset inside ring),
    // and chains of narrow tracks join consecutive pads along a gridless layer (no area copper shapes).
    for (let i = 0; i < P; i++) {
      const x = i * 2, y = (i % 10) * 3;
      pads.push({layers: [0], ring: rectRing(x, y, 0.8, 0.8), x, y, lead: false, barrel: false, drill: 0, term: i === 0 ? 0 : i === P - 1 ? 1 : -1, via: false});
      if (i > 0) {
        const px = (i - 1) * 2, py = ((i - 1) % 10) * 3;
        tracks.push({layer: 0, pts: Float64Array.from([px, py, x, y]), w: 0.1});
      }
      if (i % 5 === 0) {
        // Overlapping via shifted inside the pad ring (must merge into the same node!).
        pads.push({layers: [0], ring: rectRing(x + 0.15, y - 0.1, 0.3, 0.3), x: x + 0.15, y: y - 0.1, lead: false, barrel: false, drill: 0.2, term: -1, via: true});
      }
    }
    return {
      rho: WafflePDN.rhoAt(25), plating: 0.025, maxCells: 1e6, minPitch: 0.05, tol: 1e-10, maxIter: 10000,
      layers: [{key: "Top", t: 0.035, zMid: 0}],
      shapes: [], tracks, pads,
      terms: [{kind: "source", i: 0}, {kind: "sink", i: 0.5}]
    };
  };

  // Oracle parity: overlapping pads on gridless layer merge identically to O(P^2) union-find.
  const jSmall = makeGridlessJob(30);
  const resSmall = WafflePDN.solve(jSmall);
  assert.equal(resSmall.ok, true);
  // Every overlapping pair (pad + via-in-pad) must have identical voltage (merged into 1 node).
  for (let i = 0; i < jSmall.pads.length - 1; i++) {
    if (jSmall.pads[i + 1].via) {
      assert.equal(resSmall.pads[i].u[0], resSmall.pads[i + 1].u[0], "via-in-pad merged into exact same node at pad " + i);
    }
  }
  // Exact merged node count matches naive O(P^2) union-find over the pads.
  {
    const n = jSmall.pads.length, par = Int32Array.from({length: n}, (_, i) => i);
    const find = x => { while (par[x] !== x) x = par[x] = par[par[x]]; return x; };
    const {inside} = WaffleCopperSolver.core;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      const a = jSmall.pads[i], b = jSmall.pads[j];
      if (inside(a.x, a.y, b.ring) || inside(b.x, b.y, a.ring)) { const ra = find(i), rb = find(j); if (ra !== rb) par[Math.max(ra, rb)] = Math.min(ra, rb); }
    }
    const roots = new Set();
    for (let i = 0; i < n; i++) roots.add(find(i));
    assert.equal(roots.size, 30, "all 6 via-in-pad pairs merged cleanly to 30 unique nodes");
    assert.equal(resSmall.stats.nodes, 30, "solver produced exact expected node count");
  }

  // Scaling check on gridless pads: P=250 vs 4P=1000.
  const t0 = now(); WafflePDN.solve(makeGridlessJob(250)); const m1 = now() - t0;
  const t1 = now(); WafflePDN.solve(makeGridlessJob(1000)); const m4 = now() - t1;
  assert.ok(m4 < 2000, "PDN gridless 1000 pads stays fast: " + m4.toFixed(1) + " ms");
  console.log("pdn gridless overlap scaling: P=250 " + m1.toFixed(1) + " ms, 4P=1000 " + m4.toFixed(1) + " ms");
}

// ============================================================================
// 4. WaffleSI & WaffleReturnPath: capsNear, returnPaths, hdiChains, antipads
// ============================================================================
{
  const b = Waffle.sheet("pcb", "SIParity");
  b.outline = [[0, 0], [160, 0], [160, 120], [0, 120]];
  b.stackup = WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"]);
  b.layerNames = {"Inner 1": "GND", "Inner 2": "3V3"};
  b.items.push(
    {id: "pg", kind: "pad", layer: "Top", net: "GND", x: 1, y: 1, w: 1, h: 1, shape: "round"},
    {id: "p3", kind: "pad", layer: "Top", net: "3V3", x: 3, y: 1, w: 1, h: 1, shape: "round"}
  );
  // Add 120 capacitors across the board, including exact distance tie at (20+2, 20) and (20-2, 20).
  b.items.push({id: "capTie1", kind: "part", ref: "C901", x: 22, y: 20, pinNets: {"1": "GND", "2": "3V3"}});
  b.items.push({id: "capTie2", kind: "part", ref: "C902", x: 18, y: 20, pinNets: {"1": "GND", "2": "3V3"}});
  const rand = rng(555);
  for (let i = 0; i < 120; i++) {
    let x = rand() * 155, y = rand() * 115;
    if (Math.hypot(x - 20, y - 20) < 3) x += 10;
    b.items.push({id: "cap" + i, kind: "part", ref: "C" + (i + 1), x, y,
      pinNets: i % 3 === 0 ? {"1": "GND", "2": "3V3"} : {"1": "GND", "2": "5V"}});
  }
  // Net "CLK" with 30 vias and 60 track segments across Top & Bottom (including escape stubs).
  for (let i = 0; i < 30; i++) {
    const x = i === 0 ? 20 : 8 + (i % 10) * 14, y = i === 0 ? 20 : 12 + Math.floor(i / 10) * 30;
    b.items.push({id: "t_top_" + i, kind: "track", net: "CLK", layer: "Top", width: 0.2, points: [[x - 4, y], [x, y]]});
    b.items.push({id: "v_" + i, kind: "via", net: "CLK", x, y, diameter: 0.6, drill: 0.3});
    b.items.push({id: "t_bot_" + i, kind: "track", net: "CLK", layer: "Bottom", width: 0.2, points: [[x, y], [x + 4, y]]});
  }
  // Staggered + stacked HDI microvia chains on net "HDI" (>16 partial vias to exercise spatial path in hdiChains).
  for (let i = 0; i < 20; i++) {
    const x = 10 + i * 7, y = 100;
    b.items.push({id: "hvA" + i, kind: "via", net: "HDI", x, y, diameter: 0.3, drill: 0.15, fromLayer: "Top", toLayer: "Inner 1"});
    const dx = i % 2 === 0 ? 0 : 1.0; // stacked on even, staggered on odd
    b.items.push({id: "hvB" + i, kind: "via", net: "HDI", x: x + dx, y, diameter: 0.3, drill: 0.15, fromLayer: "Inner 1", toLayer: "Bottom"});
    if (dx > 0) b.items.push({id: "hjog" + i, kind: "track", net: "HDI", layer: "Inner 1", width: 0.15, points: [[x, y], [x + dx, y]]});
    b.items.push({id: "ht" + i, kind: "track", net: "HDI", layer: "Top", width: 0.2, points: [[x - 2, y], [x, y]]});
    b.items.push({id: "hb" + i, kind: "track", net: "HDI", layer: "Bottom", width: 0.2, points: [[x + dx, y], [x + dx + 2, y]]});
  }

  const ctx = WaffleSI.context(b, new Map());
  const rep = WaffleSI.analyze(b, new Map(), {context: ctx, nets: ["CLK", "HDI"]});
  // Oracle check for CLK returns: exact capacitor selection including exact tie at (20, 20) -> C901 (first in board order).
  const clkVias = rep.returns.filter(r => r.net === "CLK");
  assert.equal(clkVias.length, 30);
  const v0 = clkVias.find(r => r.via === "v_0");
  assert.equal(v0.kind, "capacitor");
  assert.equal(v0.by, "C901", "exact distance tie picks first capacitor in board order");
  // Compare every CLK return row against naive linear scan over ctx.caps.
  for (const row of clkVias) {
    let best = null;
    for (const c of ctx.caps) {
      if (!c.nets.has("GND") || !c.nets.has("3V3")) continue;
      const d = dist(c.at, row.at);
      if (d <= ctx.opts.capRadius + 1e-9 && (!best || d < best.d)) best = {d, ref: c.ref};
    }
    if (best) {
      assert.equal(row.kind, "capacitor");
      assert.equal(row.by, best.ref);
      assert.ok(Math.abs(row.distance - Math.round(best.d * 1e4) / 1e4) <= 1e-4);
    } else {
      assert.equal(row.kind, "net-change");
    }
  }
  // Verify HDI chains: all 20 pairs grouped into 20 chains (10 stacked, 10 staggered).
  const hdiRet = rep.returns.filter(r => r.net === "HDI");
  assert.equal(hdiRet.length, 20, "each stacked/staggered partial-via pair collapses to one layer change");
  assert.equal(hdiRet.filter(r => r.chain?.kind === "stacked").length, 10);
  assert.equal(hdiRet.filter(r => r.chain?.kind === "staggered").length, 10);

  // Verify live return-path uses capsNear identically.
  const live = WaffleReturnPath.evaluateLive(b, new Map(), {
    net: "CLK_LIVE",
    preview: {
      layer: "Bottom", width: 0.2,
      preview: [
        {points: [[16, 20], [20, 20]], width: 0.2, layer: "Top", net: "CLK_LIVE"},
        {points: [[20, 20], [24, 20]], width: 0.2, layer: "Bottom", net: "CLK_LIVE", head: true}
      ],
      vias: [{x: 20, y: 20, diameter: 0.6, net: "CLK_LIVE"}]
    }
  });
  assert.equal(live.vias.length, 1);
  assert.equal(live.vias[0].kind, "capacitor");
  assert.equal(live.vias[0].status, "ok");

  // Regression: hdiChains with vs.length > 16 and u.r === undefined / NaN must match <= 16 branch.
  {
    const mkPartialVias = count => {
      const vs = [
        {id: "svA", net: "STAG", at: [10, 10], r: undefined, span: [0, 1]},
        {id: "svB", net: "STAG", at: [11, 10], r: NaN, span: [1, 2]}
      ];
      for (let i = 0; i < count; i++) vs.push({id: "padV" + i, net: "STAG", at: [50 + i * 5, 50], r: 0.2, span: [0, 1]});
      return vs;
    };
    const tracksAt = (v, li) => li === 1 && (v.id === "svA" || v.id === "svB") ? new Set(["jog1"]) : new Set();
    const chSmall = WaffleSI.hdiChains(ctx, "STAG", [], {vias: mkPartialVias(2), tracksAt});
    const chLarge = WaffleSI.hdiChains(ctx, "STAG", [], {vias: mkPartialVias(20), tracksAt});
    assert.equal(chSmall.size, 2, "<= 16 chains staggered pair with undefined/NaN r");
    assert.equal(chLarge.size, 2, "> 16 chains identical staggered pair with undefined/NaN r");
    assert.equal(chLarge.get(chLarge.keys().next().value).kind, "staggered");
  }

  // Regression: makeCapQuery keeps unsafe-cell capacitors (> 2^53 * CAPCELL) in fallback list.
  {
    const caps = [];
    for (let i = 0; i < 20; i++) caps.push({id: "nc" + i, ref: "C" + i, at: [i * 10, 0], nets: new Set(["GND", "3V3"])});
    caps.push({id: "hugeC", ref: "C_HUGE", at: [2e17, 0], nets: new Set(["GND", "3V3"])});
    const q = WaffleSI.makeCapQuery(caps), seen = [];
    q([2e17, 0], 5, (c, i) => seen.push(i));
    assert.ok(seen.includes(20), "makeCapQuery visits out-of-range capacitor via fallback list");
  }

  // Round 2 regression: return-path.js makeBoxIndex handles huge (>256 cells) and out-of-range (2e16) keepout obstacles without hanging,
  // and suggest() scales O(V) via WeakMap viaById instead of O(V^2) ctx.vias.find.
  {
    const rb = Waffle.sheet("pcb", "RPBoxAndScale");
    rb.outline = [[0, 0], [500, 0], [500, 500], [0, 500]];
    rb.stackup = WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"]);
    rb.layerNames = {"Inner 1": "GND", "Inner 2": "GND"};
    // Huge 400x400 keepout polygon (> 256 cells, exercised via big fallback) covering x in [10, 60], y in [10, 60]
    rb.items.push({id: "koBig", kind: "polygon", layer: "Top", keepout: true, keepoutVias: true,
      points: [[10, 10], [60, 10], [60, 410], [10, 410]]});
    // Out-of-range keepout polygon at 2e16 (must not infinite-loop!)
    rb.items.push({id: "koHugeCoord", kind: "polygon", layer: "Top", keepout: true, keepoutVias: true,
      points: [[2e16, 0], [2e16 + 10, 0], [2e16 + 10, 10], [2e16, 10]]});
    const lctx = WaffleReturnPath.liveContext(rb, new Map(), {revision: 1});
    // Point inside koBig must be denied for stitching via suggestion.
    const blocked = WaffleReturnPath.suggest(lctx, {via: "vx", at: [35, 35], from: "Top", to: "Bottom",
      refsFrom: [{layer: "Inner 1", net: "GND"}], refsTo: [{layer: "Inner 2", net: "GND"}]});
    assert.equal(blocked, null, "huge keepout polygon in big fallback still blocks stitching via");
    // Point outside koBig must succeed cleanly.
    const free = WaffleReturnPath.suggest(lctx, {via: "vy", at: [200, 200], from: "Top", to: "Bottom",
      refsFrom: [{layer: "Inner 1", net: "GND"}], refsTo: [{layer: "Inner 2", net: "GND"}]});
    assert.ok(free && free.kind === "via" && free.net === "GND", "clear point outside huge keepout gets stitching via");

    // suggest() scaling with V=250 vs 4V=1000 vias (O(V) via WeakMap viaById vs old O(V^2)).
    const benchSuggest = V => {
      const d = Waffle.sheet("pcb", "SuggestScale");
      d.outline = [[0, 0], [500, 0], [500, 500], [0, 500]];
      d.stackup = WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"]);
      d.layerNames = {"Inner 1": "GND", "Inner 2": "GND"};
      const rows = [];
      for (let i = 0; i < V; i++) {
        const x = 5 + (i % 40) * 10, y = 5 + Math.floor(i / 40) * 10;
        d.items.push({id: "sv" + i, kind: "via", net: "S" + i, x, y, diameter: 0.6, drill: 0.3});
        rows.push({via: "sv" + i, at: [x, y], from: "Top", to: "Bottom",
          refsFrom: [{layer: "Inner 1", net: "GND"}], refsTo: [{layer: "Inner 2", net: "GND"}]});
      }
      const c = WaffleReturnPath.liveContext(d, new Map(), {revision: 1});
      const t0 = now();
      let ok = 0;
      for (const r of rows) if (WaffleReturnPath.suggest(c, r)) ok++;
      return {ms: now() - t0, ok};
    };
    const s1 = benchSuggest(250), s4 = benchSuggest(1000);
    assert.equal(s4.ok, 1000);
    assert.ok(s4.ms < 1500, "return-path suggest(1000 vias) stays fast: " + s4.ms.toFixed(1) + " ms");
    console.log("return-path suggest scaling: V=250 " + s1.ms.toFixed(1) + " ms, 4V=1000 " + s4.ms.toFixed(1) + " ms");
  }

  // Round 2 regression: evaluateLive with long multi-segment route preview (O(S) pre-grouped vs O(S^2)).
  {
    const mkPreview = S => {
      const pts = [];
      for (let i = 0; i <= S; i++) pts.push([5 + (i % 25) * 4, 5 + Math.floor(i / 25) * 4]);
      return {net: "LONG_LIVE", preview: {layer: "Top", width: 0.2, preview: [{points: pts, width: 0.2, layer: "Top", net: "LONG_LIVE"}], vias: []}};
    };
    const t0 = now(); const e1 = WaffleReturnPath.evaluateLive(b, new Map(), mkPreview(80), {revision: 2}); const m1 = now() - t0;
    const t1 = now(); const e4 = WaffleReturnPath.evaluateLive(b, new Map(), mkPreview(320), {revision: 2}); const m4 = now() - t1;
    assert.ok(e1 && e4, "evaluateLive succeeds for 80 and 320 segment previews");
    assert.ok(m4 < 1500, "evaluateLive(320 segs) stays fast: " + m4.toFixed(1) + " ms");
    console.log("return-path evaluateLive scaling: S=80 " + m1.toFixed(1) + " ms, 4S=320 " + m4.toFixed(1) + " ms");
  }

  // Round 2 regression: WaffleSI.kept() K.net() spatial viasTouchingSegs & feed (>16 vias & >16 segments) matches full analyzeNet.
  {
    const kb = Waffle.sheet("pcb", "SIKeptParity");
    kb.outline = [[0, 0], [200, 0], [200, 120], [0, 120]];
    kb.stackup = WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"]);
    kb.layerNames = {"Inner 1": "GND", "Inner 2": "GND"};
    kb.items.push({id: "kgnd", kind: "pad", layer: "Top", net: "GND", x: 1, y: 1, w: 1, h: 1, shape: "round"});
    for (let i = 0; i < 25; i++) {
      const x = 8 + (i % 10) * 18, y = 12 + Math.floor(i / 10) * 30;
      kb.items.push(
        {id: "kt_" + i, kind: "track", net: "BIG", layer: "Top", width: 0.2, points: [[x - 4, y], [x, y]]},
        {id: "kv_" + i, kind: "via", net: "BIG", x, y, diameter: 0.6, drill: 0.3},
        {id: "kb_" + i, kind: "track", net: "BIG", layer: "Bottom", width: 0.2, points: [[x, y], [x + 4, y]]}
      );
    }
    const K = WaffleSI.kept(kb, new Map(), {suggest: WaffleReturnPath.suggest});
    K.start(kb.items);
    const rankMap = new Map(kb.items.map((it, idx) => [it, idx]));
    const view = {
      rank: it => rankMap.get(it) ?? -1,
      has: n => n === "BIG" || n === "GND",
      netItems: n => kb.items.filter(i => i.net === n),
      itemsIn: (boxes, keep, kinds) => kb.items.filter(i => (!kinds || kinds.includes(i.kind)) && (!keep || keep(i)))
    };
    const drainGen = it => { let r = it.next(); while (!r.done) r = it.next(); return r.value; };
    const keptRes = drainGen(K.net(view, "BIG"));
    const fullRes = WaffleSI.analyzeNet(kb, "BIG");
    assert.equal(keptRes.returns.length, fullRes.returns.filter(r => r.status !== "ok").length, "kept K.net() matches full analyzeNet return-path findings on >16 vias/segs");
    assert.deepEqual(keptRes.returns.map(r => [r.via, r.kind, r.status]), fullRes.returns.filter(r => r.status !== "ok").map(r => [r.via, r.kind, r.status]));
  }

  // Round 2 regression: pdn.js analyzeAC / planeCapacitance multi-layer + report fallback without loadBindings.
  {
    const pb = Waffle.sheet("pcb", "PDNACMulti");
    pb.outline = [[0, 0], [80, 0], [80, 60], [0, 60]];
    pb.stackup = WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"]);
    pb.layerNames = {"Inner 1": "GND", "Inner 2": "3V3"};
    const defs = new Map();
    defs.set("fp2", {id: "fp2", name: "FP2", footprint: {pads: [
      {number: "1", x: -1, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"},
      {number: "2", x: 1, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}
    ]}});
    pb.items.push(
      {id: "src1", kind: "part", ref: "J1", def: "fp2", x: 5, y: 5, pinNets: {"1": "3V3", "2": "GND"}},
      {id: "c1", kind: "part", ref: "C1", def: "fp2", value: "100nF", x: 15, y: 5, pinNets: {"1": "3V3", "2": "GND"}},
      {id: "cut1", kind: "polygon", layer: "Multi", cutout: true, points: [[30, 20], [40, 20], [40, 30], [30, 30]]}
    );
    const loads = [];
    for (let i = 0; i < 40; i++) {
      const ref = "U" + (i + 1);
      pb.items.push({id: "u" + i, kind: "part", ref, def: "fp2", x: 10 + (i % 10) * 6, y: 15 + Math.floor(i / 10) * 8, pinNets: {"1": "3V3", "2": "GND"}});
      loads.push({ref, pins: ["1"], current: 0.05, mode: "per-pin"});
    }
    const netSetup = {id: "r1", net: "3V3", voltage: 3.3, source: {ref: "J1", pins: ["1"]}, loads, returnNet: "GND"};
    const ac = WafflePDN.analyzeAC(pb, defs, netSetup, {});
    // Inter-plane area is 80*60 - 10*10 (Multi cutout) = 4700 mm^2 on both Inner 1 (GND) and Inner 2 (3V3).
    assert.equal(ac.plane.areaMM2, 4700, "planeCapacitance accounts for Multi cutout accurately");
    assert.ok(ac.plane.cF > 0, "planeCapacitance computes positive capacitance");
    assert.ok(Math.abs(WafflePDN.netCurrent(pb, defs, netSetup) - 40 * 0.05) < 1e-12, "netCurrent with per-pin loads matches");
    // Verify report() fallback path when loadBindings is absent (legacy result shape).
    const mockSupply = {
      ok: true, pitch: 0.1, power: 0.01, seriesPower: 0, layers: [], pads: [{u: [0]}, {u: [0.02], sections: []}], series: [], notes: [], stats: {},
      terms: [{u: 0, i: 1, reached: true}, {u: 0.02, i: 1, reached: true}],
      meta: {net: "3V3", nets: ["3V3"], notes: [], ids: {pads: [{at: [5, 5]}, {at: [10, 15]}]}, padOfTerm: [0, 1],
        terms: [{kind: "source", ref: "J1", pin: "1", load: -1, i: 0}, {kind: "sink", ref: "U1", pin: "1", load: 0, i: 1}]}
    };
    const rep = WafflePDN.report({id: "r1", net: "3V3", voltage: 3.3, source: {ref: "J1"}, loads: [{ref: "U1", current: 1}]}, {}, mockSupply, null);
    assert.deepEqual(rep.loads[0].at, [10, 15], "report() fallback firstSink index finds exact pad coordinates");
  }
}

// ============================================================================
// 5. WaffleIPC2152: pre-indexed classCurrentMap parity
// ============================================================================
{
  const b = Waffle.sheet("pcb", "IPCClassParity");
  b.outline = [[0, 0], [100, 0], [100, 50], [0, 50]];
  const rules = WaffleRules.create();
  rules.netClasses = {};
  rules.classCurrents = {};
  rules.netCurrents = {NET_0: 3.5}; // explicit net current overrides class current
  for (let c = 0; c < 15; c++) {
    const members = [];
    for (let k = 0; k < 20; k++) members.push("NET_" + ((c * 10 + k) % 120)); // overlapping classes!
    rules.netClasses["CLS_" + c] = members;
    rules.classCurrents["CLS_" + c] = 0.5 + c * 0.25;
  }
  b.rules = rules;
  for (let i = 0; i < 120; i++) {
    b.items.push({id: "t" + i, kind: "track", net: "NET_" + i, layer: "Top", width: 0.5, points: [[0, i * 0.4], [10, i * 0.4]]});
  }
  const rep = WaffleIPC2152.check(b, new Map(), {source: "rule", max_rise: 10});
  assert.equal(rep.rows.length, 120);
  // Compare every net's required current against naive O(classes * members) lookup.
  for (const row of rep.rows) {
    let want = rules.netCurrents[row.net] || 0;
    if (!want) {
      for (const [cls, members] of Object.entries(rules.netClasses)) {
        if (members.includes(row.net) && rules.classCurrents[cls] > want) want = rules.classCurrents[cls];
      }
    }
    assert.equal(row.current, want, "class current mismatch on " + row.net);
  }
}

console.log("PASS algo-parity-pdn-si-impedance: oracle parity & scaling verified across impedance-checks, channel-calls, pdn, si, return-path, ipc2152.");
