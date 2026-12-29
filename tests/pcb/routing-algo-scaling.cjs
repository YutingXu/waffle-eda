"use strict";
// Oracle-parity and scaling regression tests for algorithmic complexity reductions in
// app/packages/pcb-routing/{router,topology,length-tuning,route-planner}.js.
// Node:  node tests/pcb/routing-algo-scaling.cjs
// JSC:   ./scripts/test-jsc.sh routing-algo-scaling
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/packages/library/parts.js");
require("../../app/packages/insights/net-intent.js");
require("../../app/kernel/model/signals.js");
require("../../app/packages/pcb-routing/router.js");
require("../../app/packages/pcb-routing/diffpair.js");
require("../../app/packages/pcb-routing/topology.js");
require("../../app/packages/pcb-routing/length-tuning.js");
require("../../app/packages/pcb-routing/xsignals.js");
require("../../app/packages/pcb-routing/route-planner.js");
const Commands = require("../support/command-host.cjs");
for (const m of ["connectivity", "legacy-command-contract", "kernel/transactions/proposal", "kernel/transactions/commit", "headless-keeper", "shell/commands-keymap/commands-headless"])
  require(require("../support/app-source-paths.cjs").appFile(m + ".js"));

const R = globalThis.WaffleRouter;
const DP = globalThis.WaffleDiffPair;
const T = globalThis.WaffleTopology;
const L = globalThis.WaffleLength;
const XS = globalThis.WaffleXSignals;
const P = globalThis.WaffleRoutePlanner;
const G = globalThis.WaffleGeometry;

const now = () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now());
const clone = x => JSON.parse(JSON.stringify(x));
let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

// =============================================================================
// 1. WaffleRouter.gloss(): O(T * alpha(T)) keyedUnionFind vs naive O(T^2) oracle
// =============================================================================
function glossMergeOracle(board, defs, o = {}) {
  const C = R.core;
  const rules = C.rulesFor(board, o.rules, o.project, defs);
  const W = C.buildWorld(board, defs, o.holes !== undefined ? !!o.holes : !!rules.holes);
  const ids = o.ids ? new Set(o.ids) : null;
  const tracks = board.items.filter(i => i.kind === "track" && Array.isArray(i.points) && i.points.length >= 2 &&
    !i.locked && !i.arc && !(Array.isArray(i.arcs) && i.arcs.some(Boolean)) &&
    (!ids || ids.has(i.id)) && (!o.net || i.net === o.net) && (!o.layer || i.layer === o.layer));
  const key = p => Math.round(p[0] * 1e5) + "," + Math.round(p[1] * 1e5);
  const work = new Map(tracks.map(t => [t.id, {t, points: t.points.map(p => [p[0], p[1]]), ids: [t.id]}]));
  const remove = new Set();
  const ends = new Map();
  const all = board.items.filter(i => i.kind === "track" && i.points?.length >= 2);
  for (const t of all) for (const p of [t.points[0], t.points[t.points.length - 1]]) {
    const k = t.layer + "|" + key(p);
    if (!ends.has(k)) ends.set(k, []);
    ends.get(k).push(t);
  }
  for (const [k, list] of ends) {
    if (list.length !== 2) continue;
    const [a, b] = list;
    if (a === b || a.net !== b.net || Math.abs(a.width - b.width) > 1e-9 ||
      a.arc || b.arc || !work.has(a.id) || !work.has(b.id) || remove.has(a.id) || remove.has(b.id)) continue;
    const p = k.slice(k.indexOf("|") + 1).split(",").map(n => n / 1e5);
    const li = C.layerIndex(a.layer);
    if (!C.junctionClear(W, p, li, [a, b])) continue;
    const wa = work.get(a.id), wb = work.get(b.id);
    let pa = wa.points, pb = wb.points;
    if (key(pa[0]) === key(p)) pa = pa.slice().reverse();
    if (key(pb[pb.length - 1]) === key(p)) pb = pb.slice().reverse();
    wa.points = [...pa, ...pb.slice(1)];
    wa.ids.push(...wb.ids);
    work.delete(b.id);
    remove.add(b.id);
    // Naive O(T) rewrite of every endpoint bucket per merge (O(T^2) total).
    for (const l2 of ends.values()) {
      for (let i = 0; i < l2.length; i++) if (l2[i] === b) l2[i] = a;
    }
  }
  const round6 = v => Math.round(v * 1e6) / 1e6;
  const modify = [];
  for (const {t, points} of work.values()) {
    const pts = C.simplify(points);
    const changed = pts.length !== t.points.length ||
      pts.some((p, i) => Math.abs(p[0] - t.points[i][0]) > 1e-9 || Math.abs(p[1] - t.points[i][1]) > 1e-9);
    if (changed) modify.push({id: t.id, points: pts.map(p => [round6(p[0]), round6(p[1])])});
  }
  return {add: [], remove: [...remove], modify};
}

test("router.gloss oracle parity on chains, reversals, loops, T-junctions, pads/vias, locks, widths, and empty/1-track", () => {
  const defs = {
    P: {footprint: {pads: [{number: "1", x: 0, y: 0, w: 0.6, h: 0.6, shape: "rect", layers: ["Top"]}]}},
  };
  const outline = [[[-20, -20], [100, -20], [100, 100], [-20, 100]]];
  // Empty and 1-track boards
  for (const items of [[], [{id: "solo", kind: "track", net: "N0", layer: "Top", width: 0.2, points: [[0, 0], [5, 0]]}]]) {
    const doc = {kind: "pcb", outline, items};
    const got = R.gloss(doc, defs, {shortcut: false});
    const exp = glossMergeOracle(doc, defs);
    assert.deepEqual(got, exp);
  }
  // Complex mixed board
  const items = [
    // Chain of 6 segments with mixed orientations (some reversed)
    {id: "c0", kind: "track", net: "C", layer: "Top", width: 0.2, points: [[0, 0], [2, 0]]},
    {id: "c1", kind: "track", net: "C", layer: "Top", width: 0.2, points: [[4, 0], [2, 0]]},
    {id: "c2", kind: "track", net: "C", layer: "Top", width: 0.2, points: [[4, 0], [6, 0]]},
    {id: "c3", kind: "track", net: "C", layer: "Top", width: 0.2, points: [[8, 0], [6, 0]]},
    {id: "c4", kind: "track", net: "C", layer: "Top", width: 0.2, points: [[8, 0], [10, 2]]},
    {id: "c5", kind: "track", net: "C", layer: "Top", width: 0.2, points: [[12, 2], [10, 2]]},
    // Closed loop of 4 segments (must not self-merge last junction)
    {id: "lp0", kind: "track", net: "LP", layer: "Top", width: 0.2, points: [[0, 10], [4, 10]]},
    {id: "lp1", kind: "track", net: "LP", layer: "Top", width: 0.2, points: [[4, 10], [4, 14]]},
    {id: "lp2", kind: "track", net: "LP", layer: "Top", width: 0.2, points: [[4, 14], [0, 14]]},
    {id: "lp3", kind: "track", net: "LP", layer: "Top", width: 0.2, points: [[0, 14], [0, 10]]},
    // T-junction (3 segments meet at [20, 10] -> must not merge)
    {id: "tj0", kind: "track", net: "TJ", layer: "Top", width: 0.2, points: [[16, 10], [20, 10]]},
    {id: "tj1", kind: "track", net: "TJ", layer: "Top", width: 0.2, points: [[20, 10], [24, 10]]},
    {id: "tj2", kind: "track", net: "TJ", layer: "Top", width: 0.2, points: [[20, 10], [20, 14]]},
    // Junction blocked by a pad at [30, 10]
    {id: "u1", kind: "part", ref: "U1", def: "P", x: 30, y: 10, pinNets: {"1": "PB"}},
    {id: "pb0", kind: "track", net: "PB", layer: "Top", width: 0.2, points: [[26, 10], [30, 10]]},
    {id: "pb1", kind: "track", net: "PB", layer: "Top", width: 0.2, points: [[30, 10], [34, 10]]},
    // Junction blocked by a via at [40, 10]
    {id: "v1", kind: "via", net: "VB", x: 40, y: 10, drill: 0.3, dia: 0.6},
    {id: "vb0", kind: "track", net: "VB", layer: "Top", width: 0.2, points: [[36, 10], [40, 10]]},
    {id: "vb1", kind: "track", net: "VB", layer: "Top", width: 0.2, points: [[40, 10], [44, 10]]},
    // Width mismatch, locked track, and layer mismatch
    {id: "w0", kind: "track", net: "WM", layer: "Top", width: 0.2, points: [[0, 20], [4, 20]]},
    {id: "w1", kind: "track", net: "WM", layer: "Top", width: 0.3, points: [[4, 20], [8, 20]]},
    {id: "lk0", kind: "track", net: "LK", layer: "Top", width: 0.2, points: [[12, 20], [16, 20]], locked: true},
    {id: "lk1", kind: "track", net: "LK", layer: "Top", width: 0.2, points: [[16, 20], [20, 20]]},
    {id: "ly0", kind: "track", net: "LY", layer: "Top", width: 0.2, points: [[24, 20], [28, 20]]},
    {id: "ly1", kind: "track", net: "LY", layer: "Bottom", width: 0.2, points: [[28, 20], [32, 20]]},
  ];
  const doc = {kind: "pcb", outline, items};
  const plan = R.gloss(doc, defs, {shortcut: false});
  assert.deepEqual(plan, glossMergeOracle(doc, defs));
  // One gloss joins pieces two by two: a piece that has taken one in is not joined again (the shortcut step is not safe on a longer one).
  assert.deepEqual(plan.remove.filter(id => /^c|^lp/.test(id)).sort(), ["c1", "c3", "c5", "lp1", "lp3"]);
  // Pad/via/T-junction/width/lock/layer blockers still remain unmerged
  for (const id of ["tj0", "tj1", "tj2", "pb0", "pb1", "vb0", "vb1", "w0", "w1", "lk0", "lk1", "ly0", "ly1"]) {
    assert.ok(!plan.remove.includes(id), "blocked segment " + id + " must stay separate");
  }
  // Subset ids filter parity
  const subset = ["c0", "c1", "c2", "c3", "lp0", "lp1"];
  assert.deepEqual(R.gloss(doc, defs, {shortcut: false, ids: subset}), glossMergeOracle(doc, defs, {ids: subset}));
});

test("route_gloss shorts no nets, cuts off no tap and keeps a closed ring", () => {
  const chain = (net, ...pts) => pts.slice(1).map((p, i) => ({id: net + (i + 1), kind: "track", net, layer: "Top", width: .2, points: [pts[i], p]}));
  const via = (net, x, y) => ({id: "v" + net + x + "_" + y, kind: "via", net, x, y, diameter: .4, drill: .2, layer: "Multi"});
  const gloss = (effort, ...items) => {
    const doc = {id: "d", kind: "pcb", name: "Board", outline: [[-20, -20], [30, -20], [30, 30], [-20, 30]], items};
    const project = {id: "p", documents: [doc], library: []}, tracks = items.filter(i => i.kind === "track");
    const state = () => { R.invalidate(doc); const c = WaffleConnectivity.inspectFull(doc, new Map(), {project}); return [c.airwires.length, c.shorts.length]; };
    assert.deepEqual(state(), [0, 0], "routed before");
    const out = Commands.run(project, "route_gloss", {document_id: "d", ids: tracks.map(t => t.id), effort});
    assert.ok(out.merged > 0, "pieces were joined");
    assert.deepEqual(state(), [0, 0], effort + " gloss leaves no open and no short");
    return doc.items.filter(i => i.kind === "track");
  };
  // Two nets side by side: each alone may be straightened into the same free lane.
  gloss("strong", ...chain("A", [4.5, 0], [4.5, -.5], [3, -.5], [1, 1.5], [1, 2]), via("A", 4.5, 0), via("A", 1, 2),
    ...chain("B", [.5, 3.5], [1.5, 4.5], [3, 4.5], [5, 2.5], [5, 1.5], [4.5, 1.5]), via("B", .5, 3.5), via("B", 4.5, 1.5));
  // A tap on the middle piece.
  gloss("strong", ...chain("T", [0, 0], [5, 0], [5, 5], [10, 5]), {id: "tap", kind: "track", net: "T", layer: "Top", width: .2, points: [[5, 2.5], [9, 2.5]]},
    via("T", 0, 0), via("T", 10, 5), via("T", 9, 2.5));
  // A guard ring, at the editor's own effort.
  const ring = gloss("weak", ...chain("R", [0, 0], [10, 0], [10, 10], [0, 10], [0, 0]));
  assert.equal(ring.reduce((sum, t) => sum + R.core.pathLength(t.points), 0), 40, "all four sides are left");
});

test("router.gloss scales linearly on long segment chains", () => {
  const run = N => {
    const items = [];
    for (let i = 0; i < N; i++) {
      items.push({id: "t" + i, kind: "track", net: "N1", layer: "Top", width: 0.2, points: [[i * 2, 0], [(i + 1) * 2, 0]]});
    }
    const doc = {kind: "pcb", outline: [[[-10, -10], [N * 2 + 10, -10], [N * 2 + 10, 10], [-10, 10]]], items};
    const t0 = now();
    const res = R.gloss(doc, {}, {shortcut: false});
    const ms = now() - t0;
    assert.equal(res.remove.length, N / 2, "the pieces are joined two by two");
    return ms;
  };
  run(100); // warm-up
  const tSmall = Math.max(0.2, run(300));
  const tBig = run(3000);
  // 10x N: O(N) grows ~10x, O(N^2) grows ~100x. Allow generous headroom for CI load.
  assert.ok(tBig < Math.max(tSmall * 40, 250), `gloss scaling regressed: 300=${tSmall.toFixed(2)}ms 3000=${tBig.toFixed(2)}ms`);
});

// =============================================================================
// 2. WaffleTopology: spatial build + binary-heap Dijkstra + Euler tour + netIndex
// =============================================================================
function topologyOracle(doc, defs, net) {
  const EPS = 1e-6, SNAP = 1e-3;
  const r4 = v => Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const items = doc.items || [];
  const nodes = [], key = new Map(), adj = [];
  const node = (x, y, layer, extra) => {
    const k = layer + "|" + Math.round(x / SNAP) + "|" + Math.round(y / SNAP);
    let n = key.get(k); if (n != null) return n;
    n = nodes.length; nodes.push({at: [x, y], layer, ...extra}); adj.push([]); key.set(k, n); return n;
  };
  const edge = (a, b, w, id) => { if (a === b) return; adj[a].push({to: b, w, id}); adj[b].push({to: a, w, id}); };
  const tracks = items.filter(i => i.kind === "track" && i.net === net && Array.isArray(i.points) && i.points.length > 1 && !i.keepout);
  const segs = [], ends = [];
  for (const t of tracks) {
    const lay = t.layer || "Top";
    for (let k = 1; k < t.points.length; k++) segs.push({t, a: t.points[k - 1], b: t.points[k], layer: lay, cuts: [0, 1]});
    ends.push({p: t.points[0], layer: lay}, {p: t.points[t.points.length - 1], layer: lay});
  }
  // Naive O(S * E) T-junction splitting
  for (const s of segs) {
    const dx = s.b[0] - s.a[0], dy = s.b[1] - s.a[1], L2 = dx * dx + dy * dy; if (!(L2 > EPS)) continue;
    const tol = Math.max(SNAP, (+s.t.width || .15) / 2);
    for (const e of ends) {
      if (e.layer !== s.layer) continue;
      const u = ((e.p[0] - s.a[0]) * dx + (e.p[1] - s.a[1]) * dy) / L2;
      if (u <= 1e-6 || u >= 1 - 1e-6) continue;
      if (Math.hypot(s.a[0] + u * dx - e.p[0], s.a[1] + u * dy - e.p[1]) <= tol) s.cuts.push(u);
    }
  }
  for (const s of segs) {
    const us = [...new Set(s.cuts)].sort((x, y) => x - y);
    const pt = u => [s.a[0] + (s.b[0] - s.a[0]) * u, s.a[1] + (s.b[1] - s.a[1]) * u];
    for (let k = 1; k < us.length; k++) {
      const p = pt(us[k - 1]), q = pt(us[k]);
      edge(node(p[0], p[1], s.layer), node(q[0], q[1], s.layer), dist(p, q), s.t.id);
    }
  }
  const trackNodes = nodes.map((_, i) => i);
  // Naive O(N) nearest-node scan
  const near = (p, r, layer, fn) => {
    for (const i of trackNodes) {
      const n = nodes[i];
      if ((layer === "Multi" || n.layer === layer) && dist(n.at, p) <= r) fn(i);
    }
  };
  for (const e of ends) {
    const k = key.get(e.layer + "|" + Math.round(e.p[0] / SNAP) + "|" + Math.round(e.p[1] / SNAP));
    if (k == null) continue;
    near(e.p, .02, e.layer, i => { if (i !== k) edge(k, i, dist(nodes[k].at, nodes[i].at), null); });
  }
  for (const v of items) {
    if (v.kind !== "via" || v.net !== net || !Number.isFinite(v.x)) continue;
    const n = node(v.x, v.y, "via:" + v.id, {via: v.id});
    near([v.x, v.y], (+v.diameter || .6) / 2 + SNAP, "Multi", i => {
      if (globalThis.WaffleResolvedLand.viaOn(v, nodes[i].layer, doc)) edge(n, i, dist(nodes[i].at, [v.x, v.y]), v.id);
    });
  }
  const pads = [], regions = globalThis.WaffleLayers.regionsOf(doc);
  const on = (p, part) => { const here = globalThis.WaffleLayers.holeLayers(p, part, doc, regions); return here && {on: here}; };
  for (const i of items) {
    if (i.kind === "part" && i.pinNets) {
      const hit = Object.entries(i.pinNets).filter(([, n]) => n === net);
      if (!hit.length) continue;
      const def = defs?.[i.def];
      const pins = def ? globalThis.Waffle.pins(i, def, "pcb") : [];
      for (const [num] of hit) {
        const p = pins.find(q => String(q.number) === String(num));
        if (!p) continue;
        pads.push({...on(p, i), ref: i.ref || "", pin: String(num), at: p.at, r: Math.max(+p.w || 0, +p.h || 0, +p.diameter || 0) / 2 || .3, layer: p.drill > 0 ? "Multi" : p.layer || i.layer || "Top", id: i.id, part: i});
      }
    }
  }
  for (const p of pads) {
    p.node = node(p.at[0], p.at[1], "pad:" + p.ref + "." + p.pin + ":" + p.id, {pad: p});
    near(p.at, p.r + SNAP, p.layer, i => {
      if (i !== p.node && !nodes[i].pad && p.on?.includes(nodes[i].layer) !== false) edge(p.node, i, dist(nodes[i].at, p.at), null);
    });
  }
  const src = pads[0];
  // Naive O(V^2) Dijkstra
  const n = nodes.length, d = new Float64Array(n).fill(Infinity), prev = new Int32Array(n).fill(-1), seen = new Uint8Array(n);
  d[src.node] = 0;
  for (let k = 0; k < n; k++) {
    let u = -1, best = Infinity;
    for (let i = 0; i < n; i++) if (!seen[i] && d[i] < best) { best = d[i]; u = i; }
    if (u < 0) break;
    seen[u] = 1;
    for (const e of adj[u]) if (d[u] + e.w < d[e.to] - 1e-12) { d[e.to] = d[u] + e.w; prev[e.to] = u; }
  }
  const path = p => { const out = []; for (let v = p.node; v >= 0; v = prev[v]) out.push(v); return out; };
  const loads = pads.filter(p => p !== src && Number.isFinite(d[p.node]));
  const children = new Map();
  for (const p of loads) {
    const Pth = path(p);
    for (let i = Pth.length - 1; i > 0; i--) {
      if (!children.has(Pth[i])) children.set(Pth[i], new Set());
      children.get(Pth[i]).add(Pth[i - 1]);
    }
  }
  const fork = [...children.entries()].filter(([, c]) => c.size > 1).map(([v]) => v);
  const deepest = v => {
    const c = children.get(v);
    if (!c?.size) return 0;
    let m = 0;
    for (const u of c) m = Math.max(m, d[u] - d[v] + deepest(u));
    return m;
  };
  const junctions = [];
  for (const v of fork) {
    const arms = [...children.get(v)].map(c => ({
      length: r4(d[c] - d[v] + deepest(c)),
      loads: loads.filter(p => path(p).includes(c)).map(p => p.ref + "." + p.pin),
    }));
    junctions.push({at: [...nodes[v].at], distance: r4(d[v]), atSource: v === src.node, arms});
  }
  const far = [...loads].sort((a, b) => d[b.node] - d[a.node])[0];
  const trunkSet = new Set(path(far));
  const loadRows = loads.map(p => {
    let v = p.node;
    while (v >= 0 && !trunkSet.has(v)) v = prev[v];
    const attach = v < 0 ? src.node : v;
    return {ref: p.ref, pin: p.pin, distance: r4(d[p.node]), attach: r4(d[attach]), stub: r4(d[p.node] - d[attach])};
  }).sort((a, b) => a.attach - b.attach || a.distance - b.distance);
  return {junctions, loads: loadRows, trunk: r4(d[far.node])};
}

test("topology.analyze oracle parity on T-junctions, multi-layer vias, rotated/mirrored pads, distance ties, and degeneracy", () => {
  const defs = {
    RECT: {footprint: {pads: [{number: "1", x: 0, y: 0, w: 1.2, h: 0.4, shape: "rect", layers: ["Top"]}]}},
    TH: {footprint: {pads: [{number: "1", x: 0, y: 0, w: 0.8, h: 0.8, drill: 0.4, shape: "circle", layers: ["Top", "Bottom"]}]}},
  };
  // Diamond equal-length tie + T-junction interior split + via transition to Bottom + rotated & mirrored pads + 0-length track
  const items = [
    {id: "u0", kind: "part", ref: "U0", def: "RECT", x: 0, y: 0, angle: 45, pinNets: {"1": "CLK"}},
    {id: "u1", kind: "part", ref: "U1", def: "RECT", x: 10, y: 4, angle: 90, pinNets: {"1": "CLK"}},
    {id: "u2", kind: "part", ref: "U2", def: "RECT", x: 16, y: 0, layer: "Bottom", pinNets: {"1": "CLK"}},
    {id: "u3", kind: "part", ref: "U3", def: "TH", x: 20, y: -4, pinNets: {"1": "CLK"}},
    // Diamond tie: [0,0]->[4,2]->[8,0] and [0,0]->[4,-2]->[8,0] (exact same length)
    {id: "d1", kind: "track", net: "CLK", layer: "Top", width: 0.2, points: [[0, 0], [4, 2], [8, 0]]},
    {id: "d2", kind: "track", net: "CLK", layer: "Top", width: 0.2, points: [[0, 0], [4, -2], [8, 0]]},
    // Degenerate 0-length segment
    {id: "deg", kind: "track", net: "CLK", layer: "Top", width: 0.2, points: [[8, 0], [8, 0]]},
    // Main trunk from [8,0] to [14,0] with interior T-junction at [10,0] going to U1 at [10,4]
    {id: "t1", kind: "track", net: "CLK", layer: "Top", width: 0.2, points: [[8, 0], [14, 0]]},
    {id: "tb", kind: "track", net: "CLK", layer: "Top", width: 0.2, points: [[10, 0], [10, 4]]},
    // Via at [14,0] jumping to Bottom layer for U2 and U3
    {id: "v1", kind: "via", net: "CLK", x: 14, y: 0, drill: 0.3, dia: 0.6},
    {id: "b1", kind: "track", net: "CLK", layer: "Bottom", width: 0.2, points: [[14, 0], [16, 0], [20, 0]]},
    {id: "b2", kind: "track", net: "CLK", layer: "Bottom", width: 0.2, points: [[20, 0], [20, -4]]},
  ];
  const doc = {kind: "pcb", items};
  const got = T.plain(T.analyze(doc, defs, "CLK", {source: "U0"}));
  const exp = topologyOracle(doc, defs, "CLK");
  assert.deepEqual(got.junctions, exp.junctions);
  assert.deepEqual(got.loads.map(({ref, pin, distance, attach, stub}) => ({ref, pin, distance, attach, stub})), exp.loads);
  assert.equal(got.trunk, exp.trunk);

  // Empty, single-pad, and 2-pad unrouted nets
  assert.equal(T.analyze({kind: "pcb", items: []}, defs, "NONE").shape, "point");
  assert.equal(T.analyze({kind: "pcb", items: [items[0]]}, defs, "CLK").shape, "point");
  assert.equal(T.analyze({kind: "pcb", items: [items[0], items[1]]}, defs, "CLK").shape, "unrouted");
});

test("topology.drc indexed batch matches per-net unindexed analysis exactly", () => {
  const defs = {P: {footprint: {pads: [{number: "1", x: 0, y: 0, w: 0.6, h: 0.6, shape: "rect", layers: ["Top"]}]}}};
  const items = [], rules = [], byNet = new Map();
  for (let m = 0; m < 12; m++) {
    const net = "SIG" + m;
    items.push({id: "a" + m, kind: "part", ref: "U" + m + "A", def: "P", x: 0, y: m * 5, pinNets: {"1": net}});
    items.push({id: "b" + m, kind: "part", ref: "U" + m + "B", def: "P", x: 10, y: m * 5 + (m % 2 ? 3 : 0), pinNets: {"1": net}});
    items.push({id: "c" + m, kind: "part", ref: "U" + m + "C", def: "P", x: 20, y: m * 5, pinNets: {"1": net}});
    items.push({id: "t" + m, kind: "track", net, layer: "Top", width: 0.2, points: [[0, m * 5], [10, m * 5], [20, m * 5]]});
    if (m % 2) items.push({id: "s" + m, kind: "track", net, layer: "Top", width: 0.2, points: [[10, m * 5], [10, m * 5 + 3]]});
    const r = {id: "r" + m, topology: "daisyChainSimple", maxStub: 1, ruleName: "R" + m};
    rules.push(r);
    byNet.set(net, r);
  }
  const doc = {kind: "pcb", items};
  const indexedFlags = [], notes = [];
  T.drc(doc, defs, {R: {byType: {routingTopology: rules}, first: (_t, ctx) => byNet.get(ctx.net) || null, most: v => v}, flag: (r, f) => indexedFlags.push({r: r.id, f}), notes});
  assert.equal(indexedFlags.length, 6, "odd nets with 3mm stubs should all flag");
  // Compare every net against fresh unindexed analyze + check
  const directFlags = [];
  for (let m = 0; m < 12; m++) {
    const net = "SIG" + m, r = byNet.get(net);
    const a = T.analyze(doc, defs, net, {maxStub: r.maxStub});
    for (const v of T.check(a, r.topology, r, x => x)) directFlags.push({net, kind: v.kind, actual: v.actual});
  }
  assert.equal(indexedFlags.length, directFlags.length);
  for (let i = 0; i < directFlags.length; i++) {
    assert.equal(indexedFlags[i].f.kind, directFlags[i].kind);
    assert.equal(indexedFlags[i].f.actual, directFlags[i].actual);
  }
});

test("topology.analyze scales sub-quadratically on branched trees", () => {
  const defs = {P: {footprint: {pads: [{number: "1", x: 0, y: 0, w: 0.6, h: 0.6, shape: "rect", layers: ["Top"]}]}}};
  const make = S => {
    const items = [{id: "drv", kind: "part", ref: "U0", def: "P", x: 0, y: 0, pinNets: {"1": "CLK"}}];
    for (let i = 0; i < S; i++) {
      items.push({id: "m" + i, kind: "track", net: "CLK", layer: "Top", width: 0.2, points: [[i * 2, 0], [(i + 1) * 2, 0]]});
      if (i % 4 === 2) {
        items.push({id: "b" + i, kind: "track", net: "CLK", layer: "Top", width: 0.2, points: [[i * 2, 0], [i * 2, 4]]});
        items.push({id: "ld" + i, kind: "part", ref: "U" + i, def: "P", x: i * 2, y: 4, pinNets: {"1": "CLK"}});
      }
    }
    return {kind: "pcb", items};
  };
  T.analyze(make(80), defs, "CLK"); // warm-up
  const d1 = make(150), d2 = make(900);
  const t0 = now(), r1 = T.analyze(d1, defs, "CLK"), ms1 = Math.max(0.2, now() - t0);
  const t1 = now(), r2 = T.analyze(d2, defs, "CLK"), ms2 = now() - t1;
  assert.equal(r1.loads.length, 37);
  assert.equal(r2.loads.length, 225);
  assert.equal(r2.junctions.length, 224);
  // 6x S: O(S^2 + F*L*V) grows > 50x; O(S log S) grows ~6-10x.
  assert.ok(ms2 < Math.max(ms1 * 25, 250), `topology scaling regressed: 150=${ms1.toFixed(2)}ms 900=${ms2.toFixed(2)}ms`);
});

// =============================================================================
// 3. WaffleLength: via-in-pad spatial index, meanderBoardIndex, discoverXSignals
// =============================================================================
test("length.xSignalLength via-to-pad spatial index matches unindexed threshold on rotated, mirrored, and blind vias", () => {
  const defs = {
    RECT: {footprint: {pads: [{number: "1", x: 0, y: 0, w: 2.0, h: 0.6, shape: "rect", layer: "Top"}]}},
    OVAL: {footprint: {pads: [{number: "1", x: 0, y: 0, w: 1.6, h: 0.6, shape: "oval", layer: "Top"}]}},
  };
  const makeBoard = extraPads => {
    const items = [
      // Start pad rotated 45 deg, via sits near rotated corner (inside rotated pad, would miss unrotated box!)
      {id: "p0", kind: "part", ref: "U0", def: "RECT", x: 0, y: 0, angle: 45, pinNets: {"1": "S"}},
      {id: "v0", kind: "via", net: "S", x: 0.6, y: 0.6, drill: 0.25, diameter: 0.5},
      // Track on Bottom connecting v0 -> v1 (via-in-pad to mirrored Bottom oval pad U1)
      {id: "tb", kind: "track", net: "S", layer: "Bottom", width: 0.2, points: [[0.6, 0.6], [10.5, 0]]},
      {id: "v1", kind: "via", net: "S", x: 10.5, y: 0, drill: 0.25, diameter: 0.5},
      {id: "p1", kind: "part", ref: "U1", def: "OVAL", x: 10, y: 0, layer: "Bottom", pinNets: {"1": "S"}},
      // Blind via on Top-Inner 1 that must NOT connect to Bottom-only pad U2
      {id: "p2", kind: "part", ref: "U2", def: "RECT", x: 20, y: 0, layer: "Bottom", pinNets: {"1": "S"}},
      {id: "v2", kind: "via", net: "S", x: 20, y: 0, drill: 0.2, diameter: 0.4, fromLayer: "Top", toLayer: "Inner 1"},
    ];
    for (let i = 0; i < extraPads; i++) {
      items.push({id: "x" + i, kind: "part", ref: "X" + i, def: "RECT", x: 50 + i * 3, y: 10, angle: (i * 37) % 180, pinNets: {"1": "S"}});
    }
    return {kind: "pcb", items};
  };
  // Compare below spatial threshold (pads <= 24) vs above spatial threshold (pads > 24)
  const small = makeBoard(0);
  const large = makeBoard(40);
  const rSmall = L.xSignalLength(small, defs, {name: "A", from: {ref: "U0", pin: "1"}, to: {ref: "U1", pin: "1"}});
  const rLarge = L.xSignalLength(large, defs, {name: "A", from: {ref: "U0", pin: "1"}, to: {ref: "U1", pin: "1"}});
  assert.equal(rSmall.unrouted, false);
  assert.deepEqual(rLarge, rSmall);
  // Blind via must still leave U2 unrouted on both small and large boards
  const uSmall = L.xSignalLength(small, defs, {name: "B", from: {ref: "U0", pin: "1"}, to: {ref: "U2", pin: "1"}});
  const uLarge = L.xSignalLength(large, defs, {name: "B", from: {ref: "U0", pin: "1"}, to: {ref: "U2", pin: "1"}});
  assert.equal(uSmall.unrouted, true);
  assert.equal(uLarge.unrouted, true);
});

test("length.meanderStatus indexed batch matches single-meander unindexed oracle across all source kinds", () => {
  const items = [
    {id: "t1", kind: "track", net: "N1", layer: "Top", width: 0.2, points: [[0, 0], [2, 0], [2, 1], [4, 1]]},
    {id: "t2", kind: "track", net: "N2", layer: "Top", width: 0.2, points: [[0, 5], [3, 5]]},
    {id: "t2p", kind: "track", net: "N2_N", layer: "Top", width: 0.2, points: [[0, 6], [3, 6]]},
    {id: "t3", kind: "track", net: "N3", layer: "Top", width: 0.2, groupId: "meander:m3", points: [[0, 10], [4, 10]]},
    {id: "t4", kind: "track", net: "N4", layer: "Top", width: 0.2, unionId: "u4", points: [[0, 15], [4, 15]]},
  ];
  const meanders = [
    {id: "m1", net: "N1", layer: "Top", source: {itemIds: ["t1"]}, sig: "stale"},
    {id: "m2", net: "N2", layer: "Top", source: {trackId: "t2", partnerTrackId: "t2p"}, sig: ""},
    {id: "m3", net: "N3", layer: "Top", source: {}, sig: ""},
    {id: "m4", net: "N4", layer: "Top", source: {unionId: "u4"}, sig: ""},
    {id: "m5", net: "N5", layer: "Top", source: {itemIds: ["missing"]}, sig: "abc"},
  ];
  const doc = {kind: "pcb", items, lengthTuning: {meanders}};
  // Set fresh signature on m2 and m3
  meanders[1].sig = L.meanderSignature(doc, null, meanders[1]);
  meanders[2].sig = L.meanderSignature(doc, null, meanders[2]);
  const batch = L.meanderStatus(doc);
  const oracle = meanders.map(m => L.meanderStatus(doc, null, {ids: [m.id]})[0]);
  assert.deepEqual(batch, oracle);
  assert.equal(batch[0].stale, true);
  assert.equal(batch[1].stale, false);
  assert.equal(batch[2].stale, false);
  assert.equal(batch[4].stale, true);
});

test("length.discoverXSignals oracle parity on direct, multi-hop series, power nets, unrouted, and multi-pin nets", () => {
  const defs = {
    IC: {footprint: {pads: [1, 2, 3, 4, 5, 6].map(k => ({number: String(k), x: k * 2, y: 0, w: 0.5, h: 0.5, shape: "rect", layers: ["Top"]}))}},
    R: {footprint: {pads: [
      {number: "1", x: 0, y: 0, w: 0.5, h: 0.5, shape: "rect", layers: ["Top"]},
      {number: "2", x: 2, y: 0, w: 0.5, h: 0.5, shape: "rect", layers: ["Top"]},
    ]}},
  };
  const items = [
    // U1 -> U2:
    // pin 1: direct net D0 to U2.1
    // pin 2: 1-hop series R1 to U2.2
    // pin 3: 2-hop series R2 -> R3 to U2.3
    // pin 4: series R4 netlist-connected to U2.4, but second track unrouted -> must NOT be emitted
    // pin 5: power net GND shared with U2.5 -> must NOT be emitted
    // pin 6: shared net M0 connected to TWO pins of U2? No, pin 6 -> R5 -> net M1 connected to U2.6
    {id: "u1", kind: "part", ref: "U1", def: "IC", x: 0, y: 0, pinNets: {"1": "D0", "2": "S1A", "3": "S2A", "4": "UA", "5": "GND", "6": "B1"}},
    {id: "u2", kind: "part", ref: "U2", def: "IC", x: 0, y: 20, pinNets: {"1": "D0", "2": "S1B", "3": "S2C", "4": "UB", "5": "GND", "6": "B2"}},
    {id: "r1", kind: "part", ref: "R1", def: "R", x: 4, y: 10, pinNets: {"1": "S1A", "2": "S1B"}},
    {id: "r2", kind: "part", ref: "R2", def: "R", x: 6, y: 7, pinNets: {"1": "S2A", "2": "S2B"}},
    {id: "r3", kind: "part", ref: "R3", def: "R", x: 6, y: 13, pinNets: {"1": "S2B", "2": "S2C"}},
    {id: "r4", kind: "part", ref: "R4", def: "R", x: 8, y: 10, pinNets: {"1": "UA", "2": "UB"}},
    {id: "r5", kind: "part", ref: "R5", def: "R", x: 12, y: 10, pinNets: {"1": "B1", "2": "B2"}},
    // Copper tracks
    {id: "t0", kind: "track", net: "D0", layer: "Top", width: 0.2, points: [[2, 0], [2, 20]]},
    {id: "t1a", kind: "track", net: "S1A", layer: "Top", width: 0.2, points: [[4, 0], [4, 10]]},
    {id: "t1b", kind: "track", net: "S1B", layer: "Top", width: 0.2, points: [[6, 10], [4, 20]]},
    {id: "t2a", kind: "track", net: "S2A", layer: "Top", width: 0.2, points: [[6, 0], [6, 7]]},
    {id: "t2b", kind: "track", net: "S2B", layer: "Top", width: 0.2, points: [[8, 7], [6, 13]]},
    {id: "t2c", kind: "track", net: "S2C", layer: "Top", width: 0.2, points: [[8, 13], [6, 20]]},
    {id: "t4a", kind: "track", net: "UA", layer: "Top", width: 0.2, points: [[8, 0], [8, 10]]},
    // UB intentionally unrouted!
    {id: "tgnd", kind: "track", net: "GND", layer: "Top", width: 0.2, points: [[10, 0], [10, 20]]},
    {id: "t6a", kind: "track", net: "B1", layer: "Top", width: 0.2, points: [[12, 0], [12, 10]]},
    {id: "t6b", kind: "track", net: "B2", layer: "Top", width: 0.2, points: [[14, 10], [12, 20]]},
  ];
  const doc = {kind: "pcb", items};
  // Brute-force O(P1 * P2) oracle calling xSignalLength on every non-power pin pair
  const isPower = n => /^(GND|AGND|DGND|PGND|VSS|VCC|VDD|VEE|VBAT|VBUS|3V3|5V|12V)/i.test(n || "");
  const brute = opts => {
    const out = [];
    for (const [pin, net] of Object.entries(items[0].pinNets)) {
      if (!net || isPower(net)) continue;
      for (const [pin2, net2] of Object.entries(items[1].pinNets)) {
        if (!net2 || isPower(net2)) continue;
        const r = L.xSignalLength(doc, defs, {from: {ref: "U1", pin}, to: {ref: "U2", pin: pin2}}, opts);
        if (!r.unrouted) out.push({name: (opts?.prefix || "U1_U2_") + net2, from: {ref: "U1", pin}, to: {ref: "U2", pin: pin2}, ...(r.through?.length ? {through: r.through} : {})});
      }
    }
    return out;
  };
  const got = L.discoverXSignals(doc, defs, "U1", "U2");
  assert.deepEqual(got, brute({}));
  assert.equal(got.length, 4); // pins 1, 2, 3, 6 (not 4 unrouted, not 5 GND)
  // Also verify custom prefix option
  const gotPref = L.discoverXSignals(doc, defs, "U1", "U2", {prefix: "BUS_"});
  assert.deepEqual(gotPref, brute({prefix: "BUS_"}));
  assert.equal(gotPref[0].name, "BUS_D0");
  // Mutating the board between calls under default opts={} must not serve stale buckets
  const docMut = clone(doc);
  assert.equal(L.discoverXSignals(docMut, defs, "U1", "U2").length, 4);
  docMut.items = docMut.items.filter(i => i.id !== "t1b");
  assert.equal(L.discoverXSignals(docMut, defs, "U1", "U2").length, 3);
});

test("length.discoverXSignals and meanderStatus scale linearly", () => {
  // discoverXSignals scaling
  const runXS = count => {
    const pads = [], pinNetsA = {}, pinNetsB = {};
    for (let i = 0; i < count; i++) {
      pads.push({number: String(i + 1), x: i, y: 0, w: 0.5, h: 0.5, shape: "rect", layers: ["Top"]});
      pinNetsA[String(i + 1)] = "NA" + i;
      pinNetsB[String(i + 1)] = "NB" + i;
    }
    const defs = {
      IC: {footprint: {pads}},
      R: {footprint: {pads: [{number: "1", x: 0, y: 0, w: 0.5, h: 0.5, shape: "rect", layers: ["Top"]}, {number: "2", x: 2, y: 0, w: 0.5, h: 0.5, shape: "rect", layers: ["Top"]}]}},
    };
    const items = [
      {id: "u1", kind: "part", ref: "U1", def: "IC", x: 0, y: 0, pinNets: pinNetsA},
      {id: "u2", kind: "part", ref: "U2", def: "IC", x: 0, y: 20, pinNets: pinNetsB},
    ];
    for (let i = 0; i < count; i++) {
      items.push({id: "r" + i, kind: "part", ref: "R" + i, def: "R", x: i, y: 10, pinNets: {"1": "NA" + i, "2": "NB" + i}});
      items.push({id: "ta" + i, kind: "track", net: "NA" + i, layer: "Top", width: 0.2, points: [[i, 0], [i, 10]]});
      items.push({id: "tb" + i, kind: "track", net: "NB" + i, layer: "Top", width: 0.2, points: [[i + 2, 10], [i, 20]]});
    }
    // Add 5 * count background items so O(K * N) re-bucketing under default opts={} blows up quadratically.
    for (let b = 0; b < count * 5; b++) {
      items.push({id: "bg" + b, kind: "track", net: "BG" + (b % 40), layer: "Top", width: 0.2, points: [[b, 30], [b + 0.5, 30]]});
    }
    const doc = {kind: "pcb", items};
    const t0 = now();
    const res = L.discoverXSignals(doc, defs, "U1", "U2");
    const ms = now() - t0;
    assert.equal(res.length, count);
    return ms;
  };
  runXS(16); // warm-up
  const xs1 = Math.max(0.5, runXS(24));
  const xs2 = runXS(240);
  // 10x K and 10x N: uncached O(K * N) grows ~45-100x; single-bucket reuse grows ~10x.
  assert.ok(xs2 < Math.max(xs1 * 25, 250), `discoverXSignals scaling regressed: 24=${xs1.toFixed(2)}ms 240=${xs2.toFixed(2)}ms`);

  // meanderStatus scaling
  const runMS = M => {
    const items = [];
    for (let i = 0; i < 1000; i++) items.push({id: "bg" + i, kind: "track", net: "BG" + (i % 50), layer: "Top", width: 0.2, points: [[i, 10], [i + 0.5, 10]]});
    const meanders = [];
    for (let m = 0; m < M; m++) {
      const id = "mt" + m;
      items.push({id, kind: "track", net: "M" + m, layer: "Top", width: 0.2, points: [[m * 3, 0], [m * 3 + 1, 0], [m * 3 + 1, 1], [m * 3 + 2, 1]]});
      meanders.push({id: "md" + m, net: "M" + m, layer: "Top", source: {itemIds: [id]}, sig: "old"});
    }
    const doc = {kind: "pcb", items, lengthTuning: {meanders}};
    const t0 = now();
    const res = L.meanderStatus(doc);
    const ms = now() - t0;
    assert.equal(res.length, M);
    return ms;
  };
  runMS(20);
  const ms1 = Math.max(0.1, runMS(30));
  const ms2 = runMS(300);
  assert.ok(ms2 < Math.max(ms1 * 20, 100), `meanderStatus scaling regressed: 30=${ms1.toFixed(2)}ms 300=${ms2.toFixed(2)}ms`);
});

// =============================================================================
// 4. WaffleRoutePlanner.mergeVias(): spatial buckets + vertex grid vs O(V^2 + K*N)
// =============================================================================
function mergeViasOracle(doc, keepIds, project, defs) {
  let gap = 0.254;
  try { const r = globalThis.WaffleRules?.query?.(doc, "holeToHole", {project}); if (Number.isFinite(r?.gap)) gap = r.gap; } catch { /* default */ }
  const vias = doc.items.filter(i => i.kind === "via" && !keepIds.has(i.id) && i.net);
  const gone = new Set();
  const C = R.core;
  const rules = C.rulesFor(doc, {}, project, defs);
  const W = C.buildWorld(doc, defs, !!rules.holes);
  const degenerate = pts => !pts || pts.length < 2 || (pts.length === 2 && Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]) < 1e-6);
  let merged = 0;
  for (let i = 0; i < vias.length; i++) {
    const a = vias[i]; if (gone.has(a.id)) continue;
    for (let j = i + 1; j < vias.length; j++) {
      const b = vias[j];
      if (b.net !== a.net || gone.has(b.id) || (b.fromLayer || a.fromLayer) && (b.fromLayer !== a.fromLayer || b.toLayer !== a.toLayer)) continue;
      if (Math.hypot(a.x - b.x, a.y - b.y) - (+a.drill || 0) / 2 - (+b.drill || 0) / 2 >= gap - 1e-6) continue;
      const edits = [];
      let legal = true;
      for (const t of doc.items) {
        if (t.kind !== "track" || t.net !== a.net || keepIds.has(t.id) || !Array.isArray(t.points) || t.points.length < 2) continue;
        let hit = false;
        const moved = t.points.map(p => {
          if (Math.hypot(p[0] - b.x, p[1] - b.y) < 1e-6) { hit = true; return [a.x, a.y]; }
          return [p[0], p[1]];
        });
        if (!hit) continue;
        const simp = G.simplifyPolyline(moved);
        const pts = degenerate(simp) ? null : simp;
        if (pts) {
          const res = R.check(W, rules, {net: t.net, layer: t.layer, width: t.width, points: pts, selfOwner: W.ownerById.get(t.id)});
          if (!res.ok || !pts.every(p => C.insideOutline(W, p[0], p[1]))) { legal = false; break; }
        }
        edits.push({t, pts, fallback: simp});
      }
      if (!legal) continue;
      for (const e of edits) e.t.points = e.pts || e.fallback;
      R.updateWorld(W, {
        remove: [b.id, ...edits.filter(e => !e.pts).map(e => e.t.id)],
        modify: edits.filter(e => e.pts).map(e => ({id: e.t.id, points: e.pts})),
        add: [],
      }, defs);
      gone.add(b.id);
      merged++;
    }
  }
  if (gone.size) doc.items = doc.items.filter(i => !gone.has(i.id) && !(i.kind === "track" && !keepIds.has(i.id) && degenerate(i.points)));
  return merged;
}

test("routePlanner.mergeVias oracle parity on clusters, negative coords, blind spans, blockers, keepIds, and degeneracy", () => {
  const outline = [[[-30, -30], [100, -30], [100, 50], [-30, 50]]];
  // Empty and 1-via boards
  for (const items of [[], [{id: "v0", kind: "via", net: "A", x: 0, y: 0, drill: 0.3, dia: 0.6}]]) {
    const d1 = {kind: "pcb", outline, items: clone(items)}, d2 = {kind: "pcb", outline, items: clone(items)};
    assert.equal(P.mergeVias(d1, new Set(), null, {}), mergeViasOracle(d2, new Set(), null, {}));
    assert.deepEqual(d1.items, d2.items);
  }
  // Build > 20 vias on net A (triggers WaffleSpatial bucket > 16) plus edge cases
  const items = [
    // 3-via cluster at negative coordinates with a bridging track that collapses to degenerate
    {id: "v_neg0", kind: "via", net: "A", x: -10, y: -5, drill: 0.3, dia: 0.6},
    {id: "v_neg1", kind: "via", net: "A", x: -9.85, y: -5, drill: 0.3, dia: 0.6},
    {id: "v_neg2", kind: "via", net: "A", x: -9.75, y: -5, drill: 0.3, dia: 0.6},
    {id: "t_bridge", kind: "track", net: "A", layer: "Top", width: 0.2, points: [[-10, -5], [-9.85, -5]]},
    {id: "t_tail", kind: "track", net: "A", layer: "Top", width: 0.2, points: [[-9.75, -5], [-9.75, -1]]},
    // Different net right next to a same-position via of net A -> must NOT merge
    {id: "v_diff_a", kind: "via", net: "A", x: -15, y: -5, drill: 0.3, dia: 0.6},
    {id: "v_diff_b", kind: "via", net: "B", x: -15, y: -4.85, drill: 0.3, dia: 0.6},
    // Blind vias: matching span merges, mismatched span does not
    {id: "vb0", kind: "via", net: "A", x: 0, y: 10, drill: 0.2, dia: 0.45, fromLayer: "Top", toLayer: "In1"},
    {id: "vb1", kind: "via", net: "A", x: 0.15, y: 10, drill: 0.2, dia: 0.45, fromLayer: "Top", toLayer: "In1"},
    {id: "vb2", kind: "via", net: "A", x: 0.08, y: 10.05, drill: 0.2, dia: 0.45, fromLayer: "Top", toLayer: "In2"},
    // Merge blocked by an obstacle track of net BLK between v_blk0 and v_blk1's track relocation
    {id: "v_blk0", kind: "via", net: "A", x: 10, y: 10, drill: 0.3, dia: 0.6},
    {id: "v_blk1", kind: "via", net: "A", x: 10.4, y: 10, drill: 0.3, dia: 0.6},
    {id: "t_blk_obs", kind: "track", net: "BLK", layer: "Top", width: 0.2, points: [[10.2, 11], [10.2, 15]]},
    {id: "t_blk_mov", kind: "track", net: "A", layer: "Top", width: 0.2, points: [[10.4, 10], [10.4, 14]]},
    // Pre-existing via in keepIds must not be touched
    {id: "v_keep", kind: "via", net: "A", x: 20, y: 10, drill: 0.3, dia: 0.6},
    {id: "v_near_keep", kind: "via", net: "A", x: 20.1, y: 10, drill: 0.3, dia: 0.6},
    // Mixed large-drill via + small via just inside hole-to-hole gap (r_a=2.0, r_b=0.15, dist=2.35 -> edge gap 0.20 < 0.254)
    {id: "v_big", kind: "via", net: "A", x: 20, y: 30, drill: 4.0, dia: 5.0},
    {id: "v_big_near", kind: "via", net: "A", x: 22.35, y: 30, drill: 0.3, dia: 0.6},
    {id: "t_big_near", kind: "track", net: "A", layer: "Top", width: 0.2, points: [[22.35, 30], [22.35, 35]]},
    // Same pair in reverse order (small via first, big via second -> verifies spatial box overlap without maxDrill)
    {id: "v_small_first", kind: "via", net: "A", x: 40, y: 30, drill: 0.3, dia: 0.6},
    {id: "v_big_second", kind: "via", net: "A", x: 42.35, y: 30, drill: 4.0, dia: 5.0},
    {id: "t_big_second", kind: "track", net: "A", layer: "Top", width: 0.2, points: [[42.35, 30], [42.35, 35]]},
  ];
  // Add 20 more spaced vias on net A with occasional merge pairs to engage spatial indexing
  for (let i = 0; i < 20; i++) {
    const x = 30 + i * 3;
    items.push({id: "vs" + i, kind: "via", net: "A", x, y: 0, drill: 0.3, dia: 0.6});
    items.push({id: "ts" + i, kind: "track", net: "A", layer: "Top", width: 0.2, points: [[x, 0], [x, 4]]});
    if (i % 5 === 0) {
      items.push({id: "vs" + i + "b", kind: "via", net: "A", x: x + 0.15, y: 0, drill: 0.3, dia: 0.6});
      items.push({id: "ts" + i + "b", kind: "track", net: "A", layer: "Top", width: 0.2, points: [[x + 0.15, 0], [x + 0.15, -4]]});
    }
  }
  const keepIds = new Set(["v_keep"]);
  const d1 = {kind: "pcb", outline, items: clone(items)};
  const d2 = {kind: "pcb", outline, items: clone(items)};
  const m1 = P.mergeVias(d1, keepIds, null, {});
  const m2 = mergeViasOracle(d2, keepIds, null, {});
  assert.equal(m1, m2);
  assert.ok(m1 >= 7, "expected cluster, blind, and spaced pairs to merge");
  assert.deepEqual(d1.items, d2.items);
});

test("routePlanner.mergeVias scales linearly on large single-net via sets", () => {
  const run = V => {
    const items = [];
    for (let i = 0; i < V; i++) {
      const x = Math.floor(i / 2) * 3 + (i % 2 === 1 && i % 10 === 1 ? 0.1 : i % 2 === 1 ? 1.5 : 0);
      items.push({id: "v" + i, kind: "via", net: "SIG", x, y: 0, drill: 0.3, dia: 0.6});
      items.push({id: "t" + i, kind: "track", net: "SIG", layer: "Top", width: 0.2, points: [[x, 0], [x, 3]]});
    }
    const doc = {kind: "pcb", outline: [[[-10, -10], [V * 2 + 10, -10], [V * 2 + 10, 10], [-10, 10]]], items};
    const t0 = now();
    const m = P.mergeVias(doc, new Set(), null, {});
    const ms = now() - t0;
    assert.equal(m, V / 10);
    return ms;
  };
  run(100);
  const t1 = Math.max(0.5, run(200));
  const t2 = run(2000);
  // 10x V: O(V^2 + K*N) grows ~40-100x; indexed grows ~6-10x.
  assert.ok(t2 < Math.max(t1 * 25, 250), `mergeVias scaling regressed: 200=${t1.toFixed(2)}ms 2000=${t2.toFixed(2)}ms`);
});

// =============================================================================
// 5. Round 2 regressions & complexity upgrades:
//    - length-tuning.js graphSteps T-junction spatial fix & wide-track via reach
//    - xsignals.js measure / drc / ruleGroups / discover scaling & parity
//    - diffpair.js retrace / gloss / minGap / partnerSeg scaling & parity
//    - topology.js analyze + check O(V + L) on shared deep off-trunk branches
//    - route-planner.js mergeVias edge cases (negative/non-finite drill & coords)
// =============================================================================
test("length.netLength T-junction spatial index matches naive across cell boundary and wide-track vias", () => {
  // Regression 1: wide free track end (width=1.0, nhw=0.5) landing at x=2.05 beside thin main track
  // at x=1.85 (width=0.1) across the 2 mm cell boundary (x=2.0). Previously segCells missed it when sa > 32.
  const pads = [
    {id: "p1", kind: "pad", net: "N1", x: 0, y: 0, w: 0.6, h: 0.6, layer: "Top"},
    {id: "p2", kind: "pad", net: "N1", x: 5, y: 10, w: 0.6, h: 0.6, layer: "Top"},
  ];
  const branch = {id: "t1", kind: "track", net: "N1", layer: "Top", width: 1.0, points: [[2.05, 10], [5, 10]]};
  const segPts = [[0, 0], [1.85, 0]];
  for (let i = 1; i <= 36; i++) segPts.push([1.85, i * 0.5]);
  const docBig = {kind: "pcb", items: [...pads, {id: "t0", kind: "track", net: "N1", layer: "Top", width: 0.1, points: segPts}, branch]};
  const docSmall = {kind: "pcb", items: [...pads, {id: "t0", kind: "track", net: "N1", layer: "Top", width: 0.1, points: [[0, 0], [1.85, 0], [1.85, 18]]}, branch]};
  const rBig = L.netLength(docBig, new Map(), "N1");
  const rSmall = L.netLength(docSmall, new Map(), "N1");
  assert.equal(rBig.unrouted, false);
  assert.equal(rBig.mode, "path");
  assert.equal(rBig.islands, 1);
  assert.ok(Math.abs(rBig.length - rSmall.length) < 1e-6, `big=${rBig.length} small=${rSmall.length}`);

  // Regression 2: via touching a wide track (width=5.0 -> nhw*0.5=1.25 > 1.0) with >48 vertices (pointGrid active).
  const widePts = [];
  for (let i = 0; i <= 55; i++) widePts.push([i * 0.5, 0]);
  const docWide = {
    kind: "pcb",
    items: [
      {id: "wp1", kind: "pad", net: "W", x: 0, y: 0, w: 0.6, h: 0.6, layer: "Top"},
      {id: "wp2", kind: "pad", net: "W", x: 27.5, y: 5, w: 0.6, h: 0.6, layer: "Bottom"},
      {id: "wt1", kind: "track", net: "W", layer: "Top", width: 5.0, points: widePts},
      // Via at y = 1.4 from track centerline (r=0.3, nhw*0.5=1.25 -> r+1.25=1.55 >= 1.4, but r+1=1.3 < 1.4!)
      {id: "wv1", kind: "via", net: "W", x: 27.5, y: 1.4, diameter: 0.6, drill: 0.3},
      {id: "wt2", kind: "track", net: "W", layer: "Bottom", width: 0.5, points: [[27.5, 1.4], [27.5, 5]]},
    ],
  };
  const rWide = L.netLength(docWide, new Map(), "W");
  assert.equal(rWide.unrouted, false, "wide track via must connect when vertexCount > 48");
  assert.equal(rWide.mode, "path");
  assert.equal(rWide.islands, 1);
});

test("xsignals.measure scales linearly and matches per-xSignal xSignalLength oracle", () => {
  const build = count => {
    const pads = [], pinNetsA = {}, pinNetsB = {}, xSignals = [];
    for (let i = 0; i < count; i++) {
      pads.push({number: String(i + 1), x: i, y: 0, w: 0.5, h: 0.5, shape: "rect", layers: ["Top"]});
      pinNetsA[String(i + 1)] = "XA" + i;
      pinNetsB[String(i + 1)] = "XB" + i;
      xSignals.push({name: "XS_" + i, from: {ref: "U1", pin: String(i + 1)}, to: {ref: "U2", pin: String(i + 1)}, through: ["R" + i], nets: ["XA" + i, "XB" + i]});
    }
    const defs = {
      IC: {footprint: {pads}},
      R: {footprint: {pads: [{number: "1", x: 0, y: 0, w: 0.5, h: 0.5, shape: "rect", layers: ["Top"]}, {number: "2", x: 2, y: 0, w: 0.5, h: 0.5, shape: "rect", layers: ["Top"]}]}},
    };
    const items = [
      {id: "u1", kind: "part", ref: "U1", def: "IC", x: 0, y: 0, pinNets: pinNetsA},
      {id: "u2", kind: "part", ref: "U2", def: "IC", x: 0, y: 20, pinNets: pinNetsB},
    ];
    for (let i = 0; i < count; i++) {
      items.push({id: "r" + i, kind: "part", ref: "R" + i, def: "R", x: i, y: 10, pinNets: {"1": "XA" + i, "2": "XB" + i}});
      items.push({id: "ta" + i, kind: "track", net: "XA" + i, layer: "Top", width: 0.2, points: [[i, 0], [i, 10]]});
      items.push({id: "tb" + i, kind: "track", net: "XB" + i, layer: "Top", width: 0.2, points: [[i + 2, 10], [i, 20]]});
    }
    for (let b = 0; b < count * 8; b++) {
      items.push({id: "bg" + b, kind: "track", net: "BG" + (b % 40), layer: "Top", width: 0.2, points: [[b, 30], [b + 0.5, 30]]});
    }
    const doc = {id: "pcb1", kind: "pcb", items};
    const proj = {documents: [doc], library: Object.entries(defs).map(([id, d]) => ({id, ...d}))};
    globalThis.WaffleSignals.applyClasses(proj, doc, {xSignals, xSignalClasses: {BUS: xSignals.map(x => x.name)}});
    return {doc, defs, proj, xSignals};
  };
  // Oracle parity on 16 xSignals
  {
    const {doc, defs, proj, xSignals} = build(16);
    const got = XS.measure(doc, defs, {project: proj});
    assert.equal(got.length, 16);
    for (let i = 0; i < 16; i++) {
      const exp = L.xSignalLength(doc, defs, xSignals[i], {project: proj});
      assert.equal(got[i].routed, !exp.unrouted);
      assert.ok(Math.abs(got[i].length - exp.length) < 1e-9);
      assert.ok(Math.abs(got[i].delay - exp.delay) < 1e-9);
    }
    // Also verify firstAt(doc, nets, routingIndex) matches unindexed firstAt on board item order
    const idx = L.routingIndex(doc, defs, {project: proj});
    assert.deepEqual(XS.firstAt(doc, ["XB5", "XA5"], idx), XS.firstAt(doc, ["XB5", "XA5"]));
    assert.deepEqual(XS.firstAt(doc, ["NO_SUCH_NET"], idx), null);
  }
  const run = count => {
    const {doc, defs, proj} = build(count);
    const t0 = now();
    const res = XS.measure(doc, defs, {project: proj});
    const ms = now() - t0;
    assert.equal(res.length, count);
    assert.ok(res.every(r => r.routed && r.length > 20));
    return ms;
  };
  run(12);
  const t1 = Math.max(0.5, run(24));
  const t2 = run(240);
  // 10x X and 10x N: uncached O(X * N) grows ~60-100x; indexed grows ~8-12x.
  assert.ok(t2 < Math.max(t1 * 25, 300), `xsignals.measure scaling regressed: 24=${t1.toFixed(2)}ms 240=${t2.toFixed(2)}ms`);
});

test("diffpair.retrace and gloss oracle parity and scaling on multi-segment pairs", () => {
  const outline = [[[-10, -20], [500, -20], [500, 120], [-10, 120]]];
  // Build a multi-segment horizontal + vertical + diagonal pair (exceeds spatial threshold > 16 segments)
  const makePairBoard = (segCount, pairCount = 1) => {
    const items = [], diffPairs = [];
    for (let p = 0; p < pairCount; p++) {
      const yBase = p * 8, Pname = `DP${p}_P`, Nname = `DP${p}_N`;
      diffPairs.push({name: `DP${p}`, positive: Pname, negative: Nname});
      const ptsP = [], ptsN = [];
      for (let i = 0; i <= segCount; i++) {
        const x = i * 2;
        const dy = (i % 4 === 2 || i % 4 === 3) ? 1.5 : 0;
        ptsP.push([x, yBase + dy]);
        ptsN.push([x, yBase + dy + 0.5]); // center-to-center 0.5, width 0.2 -> gap 0.3
      }
      items.push({id: `tp_${p}`, kind: "track", net: Pname, layer: "Top", width: 0.2, points: ptsP});
      items.push({id: `tn_${p}`, kind: "track", net: Nname, layer: "Top", width: 0.2, points: ptsN});
    }
    return {kind: "pcb", outline, diffPairs, items};
  };
  // Verify retrace works cleanly and keeps pairGap within target on 40-segment pair (triggers WaffleSpatial & minGap sweep)
  const board40 = makePairBoard(40, 1);
  const res = DP.retrace(board40, {}, {pair: "DP0", gap: 0.2, rules: {clearance: 0.15}});
  assert.equal(res.ok, true, "retrace failed: " + JSON.stringify(res.failed));
  assert.ok(res.runs > 0);
  assert.ok(res.modify.length === 2);
  assert.ok(res.pairGap >= 0.19 - 1e-4 && res.pairGap <= 0.31, "pairGap=" + res.pairGap);

  // Verify retrace with many pairs passed via ids scales linearly (no O(K * N) pairs() or board.items.find())
  const runMultiPair = Pcnt => {
    const b = makePairBoard(4, Pcnt);
    // Add background items to expose O(P * N) full-board scans
    for (let i = 0; i < Pcnt * 10; i++) {
      b.items.push({id: "bg" + i, kind: "track", net: "BG" + (i % 20), layer: "Bottom", width: 0.2, points: [[i, 80], [i + 1, 80]]});
    }
    const ids = [];
    for (let p = 0; p < Pcnt; p++) ids.push(`tp_${p}`, `tn_${p}`);
    const t0 = now();
    const r = DP.retrace(b, {}, {ids, gap: 0.25, rules: {clearance: 0.15}});
    const ms = now() - t0;
    assert.equal(r.ok, true);
    assert.equal(r.modify.length, Pcnt * 2);
    return ms;
  };
  runMultiPair(6);
  const rp1 = Math.max(0.5, runMultiPair(10));
  const rp2 = runMultiPair(80);
  assert.ok(rp2 < Math.max(rp1 * 25, 300), `diffpair.retrace multi-pair scaling regressed: 10=${rp1.toFixed(2)}ms 80=${rp2.toFixed(2)}ms`);

  // Verify single-pair long polyline retrace scales sub-quadratically (minGap sweep + partnerSeg spatial)
  const runLongPair = S => {
    const b = makePairBoard(S, 1);
    const t0 = now();
    const r = DP.retrace(b, {}, {pair: "DP0", gap: 0.2, rules: {clearance: 0.15}});
    const ms = now() - t0;
    assert.equal(r.ok, true);
    return ms;
  };
  runLongPair(20);
  const lp1 = Math.max(0.5, runLongPair(40));
  const lp2 = runLongPair(400);
  assert.ok(lp2 < Math.max(lp1 * 30, 350), `diffpair.retrace long-pair scaling regressed: 40=${lp1.toFixed(2)}ms 400=${lp2.toFixed(2)}ms`);
});

test("routePlanner.mergeVias handles non-finite coords and negative drill safely", () => {
  const outline = [[[-20, -20], [50, -20], [50, 50], [-20, 50]]];
  const items = [
    {id: "v_nan", kind: "via", net: "A", x: NaN, y: 0, drill: 0.3, dia: 0.6},
    {id: "v_neg", kind: "via", net: "A", x: 0, y: 0, drill: -0.2, dia: 0.6},
    {id: "v_ok1", kind: "via", net: "A", x: 0.1, y: 0, drill: 0.3, dia: 0.6},
  ];
  // Pad > 16 vias so WaffleSpatial path runs
  for (let i = 0; i < 20; i++) items.push({id: "vx" + i, kind: "via", net: "A", x: 5 + i * 2, y: 0, drill: 0.3, dia: 0.6});
  const doc = {kind: "pcb", outline, items};
  assert.doesNotThrow(() => P.mergeVias(doc, new Set(), null, {}));
});

console.log("PASS " + passed + " routing-algo-scaling tests");
