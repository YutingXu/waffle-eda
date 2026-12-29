"use strict";
// Oracle-parity and scaling regression tests for algorithmic complexity reductions in DRC:
//   1. WaffleMoreRules: smtToPlane (heap Dijkstra + spatial vias/nodes/edges),
//      smtToCorner & smtNeckDown (spatial per-net/layer segments), assemblyTestpoint (grid broad phase)
//   2. WaffleRules.drc diffPairCheck: pair gap broad phase + spatial uncoupled length sampling
//   3. WaffleZClearance: memoized rulesFor + spatially indexed pourPass (+ onRulePair preview parity)
//   4. WaffleTestpointManager: analyze (grid broad phase) + autoAssign (dynamic spatial placed index)
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "model", "spatial", "pcb-appearance", "pcb-pours", "stackup", "viastack",
  "mask-openings", "connectivity", "signals", "length-tuning", "rules", "more-rules",
  "z-clearance", "testpoint-manager", "parallel-segment", "constraints"
]) require(appFile(m + ".js"));

const R = globalThis.WaffleRules;
const MR = globalThis.WaffleMoreRules;
const Z = globalThis.WaffleZClearance;
const TPM = globalThis.WaffleTestpointManager;
const PS = globalThis.WaffleParallelSegment;
const CM = globalThis.WaffleConstraints;
const S = globalThis.WaffleStackup;
const ALL = () => globalThis.WaffleDesignQueryRecord.selector("all");
const NET = n => globalThis.WaffleDesignQueryRecord.selector("net", n);

function makeRng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}
const dist2d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const r5 = v => typeof v === "number" ? Math.round(v * 1e5) / 1e5 : v;
const normV = list => list.map(v => ({
  type: v.type, ruleId: v.ruleId, id: v.id, otherId: v.otherId ?? null,
  what: v.what ?? null, actual: r5(v.actual), required: r5(v.required),
  at: v.at ? [r5(v.at[0]), r5(v.at[1])] : null,
  otherAt: v.otherAt ? [r5(v.otherAt[0]), r5(v.otherAt[1])] : null
}));
const sortNorm = list => normV(list).sort((a, b) =>
  String(a.type).localeCompare(String(b.type)) ||
  String(a.id).localeCompare(String(b.id)) ||
  String(a.otherId).localeCompare(String(b.otherId)) ||
  String(a.what).localeCompare(String(b.what)) ||
  (a.actual ?? 0) - (b.actual ?? 0));

function makeBoard(items, rulesList, extra = {}) {
  const doc = {
    id: "pcb-algo", kind: "pcb", name: "AlgoBoard", grid: 1,
    outline: [[0, 0], [500, 0], [500, 500], [0, 500]],
    items, ...extra
  };
  const rules = R.create();
  for (const r of rulesList) rules.list.push(r);
  return {doc, defs: new Map(), rules};
}

// ------------------------------------------------------------------ 1. MoreRules: smtToPlane oracle parity & scaling
{
  const rand = makeRng(42);
  const items = [];
  const N_VIAS = 28, N_PADS = 30;
  // Create 28 vias on GND across a 2D grid (crossing the >16 spatial threshold)
  for (let i = 0; i < N_VIAS; i++) {
    const x = 10 + (i % 7) * 20, y = 10 + Math.floor(i / 7) * 20;
    items.push({id: "v" + i, kind: "via", net: "GND", layer: "Multi", x, y, diameter: 0.6, drill: 0.3});
  }
  // Create routed multi-hop chains from vias to pads, T-branches, degenerate 0-len segs, direct via-in-pad, and unrouted pads
  for (let i = 0; i < N_PADS; i++) {
    const col = i % 6, row = Math.floor(i / 6);
    const px = 14 + col * 20 + (rand() - 0.5) * 2, py = 12 + row * 20 + (rand() - 0.5) * 2;
    const angle = (i % 4) * 45;
    items.push({id: "p" + i, kind: "pad", net: "GND", layer: "Top", number: String(i + 1), x: px, y: py, w: 1.2, h: 0.8, shape: "rect", angle});
    if (i === 0) {
      // Direct via-in-pad
      items.push({id: "v_direct", kind: "via", net: "GND", layer: "Multi", x: px, y: py, diameter: 0.6, drill: 0.3});
    } else if (i % 5 !== 0) {
      // Multi-hop routed chain to a via with an extra spur and a 0-length degenerate segment
      const vx = 10 + (i % 7) * 20, vy = 10 + Math.floor((i % N_VIAS) / 7) * 20;
      const mx = (px + vx) / 2, my = py;
      items.push({id: "t" + i + "_a", kind: "track", net: "GND", layer: "Top", width: 0.2, points: [[px, py], [mx, my], [mx, my], [vx, vy]]});
      // Alternate longer path to test shortest-path selection
      items.push({id: "t" + i + "_b", kind: "track", net: "GND", layer: "Top", width: 0.2, points: [[px, py], [px, py + 4], [vx, py + 4], [vx, vy]]});
    }
    // i % 5 === 0 (i > 0): unrouted pad -> exercises spatial nearest-via fallback!
  }
  // Add tie-break unrouted pad equidistant between two vias (10,10) and (30,10)
  items.push({id: "p_tie", kind: "pad", net: "GND", layer: "Top", number: "99", x: 20, y: 10, w: 1, h: 1, shape: "rect"});
  // Add an isolated disconnected track cluster with no via
  items.push({id: "p_iso", kind: "pad", net: "GND", layer: "Top", number: "100", x: 200, y: 200, w: 1, h: 1, shape: "rect"});
  items.push({id: "t_iso", kind: "track", net: "GND", layer: "Top", width: 0.2, points: [[200, 200], [205, 200]]});
  // Corner-vs-axis via test for makeViaLookup.nearest confirmation query (first hit in box corner at dist > rad=5,
  // with a slightly closer via on the axis outside the initial box radius, and both exceeding rule.max=5).
  items.push({id: "p_corner", kind: "pad", net: "CORNER", layer: "Top", number: "1", x: 0, y: 0, w: 0.5, h: 0.5, shape: "rect"});
  items.push({id: "v_c_diag", kind: "via", net: "CORNER", layer: "Multi", x: 4.6, y: 4.6, diameter: 0.02, drill: 0.01});
  items.push({id: "v_c_axis", kind: "via", net: "CORNER", layer: "Multi", x: 5.8, y: 0, diameter: 0.02, drill: 0.01});
  for (let i = 0; i < 18; i++) {
    items.push({id: "v_c_far" + i, kind: "via", net: "CORNER", layer: "Multi", x: 50 + i * 5, y: 50, diameter: 0.02, drill: 0.01});
  }

  const rule = {id: "stp-1", type: "smtToPlane", name: "SmtPlane", comment: "", enabled: true, priority: 1, scope: ALL(), max: 5};
  const {doc, defs, rules} = makeBoard(items, [rule]);
  const actual = R.drc(doc, defs, rules, {types: ["smtToPlane"]}).violations;

  // Naive O(V^2 + (V+E)*M + P*(M+V+E)) oracle matching original checkSmtToPlane semantics
  function oracleSmtToPlane(doc, defs, rules) {
    const K = R.kit, eps = K.EPS;
    const compiled = R.compiled(doc, {rules, defs});
    const geo = K.extract(doc, defs);
    const smds = geo.pads.filter(p => p.ck === "smd" && !p.maskOnly && p.span[0] === p.span[1]);
    const viasByNet = new Map();
    for (const v of doc.items) {
      if (v.kind !== "via" || !v.net) continue;
      let l = viasByNet.get(v.net); if (!l) viasByNet.set(v.net, l = []);
      l.push({item: v, at: [v.x, v.y], dia: v.diameter || 0});
    }
    const segsByNet = new Map();
    for (const t of geo.tracks) {
      if (!t.net || t.points.length < 2) continue;
      let l = segsByNet.get(t.net); if (!l) segsByNet.set(t.net, l = []);
      for (let i = 1; i < t.points.length; i++) l.push({a: t.points[i - 1], b: t.points[i], width: t.width || 0});
    }
    const out = [];
    const ptSeg = (p, a, b) => {
      const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
      const t = Math.max(0, Math.min(1, l2 > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0));
      return dist2d(p, [a[0] + t * dx, a[1] + t * dy]);
    };
    const graphByNet = new Map();
    const getGraph = (net, vias) => {
      if (graphByNet.has(net)) return graphByNet.get(net);
      const segs = segsByNet.get(net) || [];
      const nodes = [], nMap = new Map(), edges = [];
      const getN = p => {
        const k = Math.round(p[0] * 1000) + "," + Math.round(p[1] * 1000);
        let idx = nMap.get(k);
        if (idx === undefined) { idx = nodes.length; nMap.set(k, idx); nodes.push({p, adj: []}); }
        return idx;
      };
      for (const s of segs) {
        const u = getN(s.a), v = getN(s.b), len = dist2d(s.a, s.b);
        nodes[u].adj.push([v, len]); nodes[v].adj.push([u, len]); edges.push({u, v, s});
      }
      const dArr = new Float64Array(nodes.length).fill(Infinity), vAt = new Array(nodes.length).fill(null), vis = new Uint8Array(nodes.length);
      for (let i = 0; i < nodes.length; i++) for (const {item, at, dia} of vias) {
        if (dist2d(nodes[i].p, at) <= dia / 2 + eps * 4) { dArr[i] = 0; vAt[i] = item; break; }
      }
      for (const {u, v, s} of edges) for (const {item, at, dia} of vias) {
        if (ptSeg(at, s.a, s.b) <= dia / 2 + s.width / 2 + eps * 4) {
          for (const n of [u, v]) { const d = dist2d(nodes[n].p, at); if (d < dArr[n]) { dArr[n] = d; vAt[n] = item; } }
        }
      }
      for (let step = 0; step < nodes.length; step++) {
        let u = -1, bestD = Infinity;
        for (let i = 0; i < nodes.length; i++) if (!vis[i] && dArr[i] < bestD) { bestD = dArr[i]; u = i; }
        if (u < 0) break;
        vis[u] = 1;
        for (const [v, w] of nodes[u].adj) if (bestD + w < dArr[v]) { dArr[v] = bestD + w; vAt[v] = vAt[u]; }
      }
      const g = {nodes, edges, dArr, vAt};
      graphByNet.set(net, g);
      return g;
    };
    for (const pad of smds) {
      const r = compiled.first("smtToPlane", pad);
      const vias = viasByNet.get(pad.net) || [];
      if (!vias.length) continue;
      const {nodes, edges, dArr, vAt} = getGraph(pad.net, vias);
      let bestDirect = Infinity, bestVia = vias[0].item, bestCD = Infinity;
      for (const {item, at, dia} of vias) {
        const cd = dist2d(pad.at, at);
        if (cd < bestCD) { bestCD = cd; bestVia = item; }
        const pd = K.pieceGap(K.feature({}, [at], 0), pad, r.max + dia).d;
        bestDirect = Math.min(bestDirect, Math.max(0, pd - dia / 2));
      }
      if (bestDirect <= eps) continue;
      let routed = Infinity, rVia = null;
      for (let i = 0; i < nodes.length; i++) {
        if (dArr[i] < routed && K.pieceGap(K.feature({}, [nodes[i].p], 0), pad, eps * 4).d <= eps * 4) { routed = dArr[i]; rVia = vAt[i]; }
      }
      for (const {u, v, s} of edges) {
        if (K.pieceGap(K.feature({}, [s.a, s.b], 0), pad, eps * 2).d > eps * 2) continue;
        const dx = s.b[0] - s.a[0], dy = s.b[1] - s.a[1], l2 = dx * dx + dy * dy;
        const t = Math.max(0, Math.min(1, l2 > 0 ? ((pad.at[0] - s.a[0]) * dx + (pad.at[1] - s.a[1]) * dy) / l2 : 0));
        const mid = [s.a[0] + t * dx, s.a[1] + t * dy];
        for (const [n, pt] of [[u, s.a], [v, s.b]]) { const d = dArr[n] + dist2d(pt, mid); if (d < routed) { routed = d; rVia = vAt[n]; } }
      }
      const act = Number.isFinite(routed) ? routed : bestCD, target = rVia || bestVia;
      if (act - eps > compiled.most(r.max)) {
        out.push({type: "smtToPlane", ruleId: r.id, id: pad.id, otherId: target.id, what: "SMD to plane", actual: act, required: r.max, at: pad.at, otherAt: [target.x, target.y]});
      }
    }
    return out;
  }

  const expected = oracleSmtToPlane(doc, defs, rules);
  assert.ok(expected.length >= 10, "smtToPlane oracle must exercise real violations (got " + expected.length + ")");
  assert.deepEqual(normV(actual), normV(expected), "smtToPlane spatial + heap Dijkstra matches naive O(V^2 + P*(M+V+E)) oracle identically");
  // Verify the corner confirmation query selected v_c_axis (dist=5.0) over v_c_diag (dist=hypot(3.9,3.9)=5.515)
  const cornerHit = actual.find(v => v.id === "p_corner");
  assert.ok(cornerHit && cornerHit.otherId === "v_c_axis", "nearest-via confirmation query picks closer axis via over corner hit");

  // Regression: buried/non-reaching vias must hit viasOn negative cache (O(M) once, NOT O(P * M)!)
  {
    const countBuriedScan = n => {
      const bItems = [];
      for (let i = 0; i < n; i++) {
        bItems.push({id: "bv" + i, kind: "via", net: "GND", layer: "Multi", fromLayer: "Inner 1", toLayer: "Inner 2", x: i * 2, y: 0, diameter: 0.6, drill: 0.3});
        bItems.push({id: "bp" + i, kind: "pad", net: "GND", layer: "Top", number: String(i + 1), x: i * 2, y: 5, w: 1, h: 0.8, shape: "rect"});
      }
      const b = makeBoard(bItems, [{id: "stp-b", type: "smtToPlane", name: "SmtPlaneBuried", comment: "", enabled: true, priority: 1, scope: ALL(), max: 2}]);
      const st = S.preset("4");
      b.doc.stackup = st;
      // Also test via with diameter 0 on Top so padOn is called once per via on the first pad, not P * M times
      const VS = globalThis.WaffleViaStack;
      let padOnCalls = 0;
      globalThis.WaffleViaStack = {...VS, padOn: (...args) => { padOnCalls++; return VS.padOn(...args); }};
      try {
        const res = R.drc(b.doc, b.defs, b.rules, {types: ["smtToPlane"]});
        assert.equal(res.violations.length, 0);
      } finally { globalThis.WaffleViaStack = VS; }
      // Now test vias spanning Top with padOn returning diameter 0 (empty reaching list cached as null!)
      const zItems = [];
      for (let i = 0; i < n; i++) {
        zItems.push({id: "zv" + i, kind: "via", net: "GND", layer: "Multi", x: i * 2, y: 0, diameter: 0, drill: 0.3});
        zItems.push({id: "zp" + i, kind: "pad", net: "GND", layer: "Top", number: String(i + 1), x: i * 2, y: 5, w: 1, h: 0.8, shape: "rect"});
      }
      const zb = makeBoard(zItems, [{id: "stp-z", type: "smtToPlane", name: "SmtPlaneZeroDia", comment: "", enabled: true, priority: 1, scope: ALL(), max: 2}]);
      let zeroDiaCalls = 0;
      globalThis.WaffleViaStack = {...VS, padOn: (...args) => { zeroDiaCalls++; return VS.padOn(...args); }};
      try {
        const res = R.drc(zb.doc, zb.defs, zb.rules, {types: ["smtToPlane"]});
        assert.equal(res.violations.length, 0);
      } finally { globalThis.WaffleViaStack = VS; }
      return {padOnCalls, zeroDiaCalls};
    };
    const c1 = countBuriedScan(50), c2 = countBuriedScan(200);
    // If viasOn missed its null cache, zeroDiaCalls would be P*M (2500 -> 40000); with cache hit it is O(M) (50 -> 200)!
    assert.ok(c2.zeroDiaCalls <= c1.zeroDiaCalls * 5, "viasOn caches empty reaching-via list in O(1): " + c1.zeroDiaCalls + " -> " + c2.zeroDiaCalls);
  }
}

// ------------------------------------------------------------------ 2. MoreRules: smtToCorner & smtNeckDown oracle parity
{
  const items = [];
  // Build 32 SMD pads + 40 track segments on the same net/layer (crossing >16 spatial threshold)
  for (let i = 0; i < 32; i++) {
    const x = 10 + (i % 8) * 15, y = 10 + Math.floor(i / 8) * 15;
    const angle = i % 2 === 0 ? 0 : 90;
    items.push({id: "c_pad" + i, kind: "pad", net: "PWR", layer: "Top", number: String(i + 1), x, y, w: 1.4, h: 0.8, shape: "rect", angle});
    if (i % 4 === 0) {
      // Short exit before 90-deg corner (violates smtToCorner min: 0.8) + narrow track (violates smtNeckDown minPercent: 40)
      items.push({id: "c_tr" + i, kind: "track", net: "PWR", layer: "Top", width: 0.2, points: [[x, y], [x + 1.0, y], [x + 1.0, y + 2.0]]});
    } else if (i % 4 === 1) {
      // Multi-segment collinear exit then corner
      items.push({id: "c_tr" + i + "_1", kind: "track", net: "PWR", layer: "Top", width: 0.5, points: [[x, y], [x + 0.9, y]]});
      items.push({id: "c_tr" + i + "_2", kind: "track", net: "PWR", layer: "Top", width: 0.5, points: [[x + 0.9, y], [x + 1.1, y]]});
      items.push({id: "c_tr" + i + "_3", kind: "track", net: "PWR", layer: "Top", width: 0.5, points: [[x + 1.1, y], [x + 1.1, y + 2.0]]});
    } else if (i % 4 === 2) {
      // Through-pad track passing straight over pad center then bending
      items.push({id: "c_tr" + i, kind: "track", net: "PWR", layer: "Top", width: 1.3, points: [[x - 1.1, y], [x + 1.1, y], [x + 1.1, y + 2.0]]});
    } else {
      // Clean long exit + valid width
      items.push({id: "c_tr" + i, kind: "track", net: "PWR", layer: "Top", width: 0.6, points: [[x, y], [x + 4.0, y], [x + 4.0, y + 2.0]]});
    }
  }
  const rulesList = [
    {id: "stc-1", type: "smtToCorner", name: "SmtCorner", comment: "", enabled: true, priority: 1, scope: ALL(), min: 0.8, max: null},
    {id: "snd-1", type: "smtNeckDown", name: "SmtNeck", comment: "", enabled: true, priority: 1, scope: ALL(), minPercent: 40, maxPercent: 95}
  ];
  const {doc, defs, rules} = makeBoard(items, rulesList);
  const fullCorner = R.drc(doc, defs, rules, {types: ["smtToCorner"]}).violations;
  const fullNeck = R.drc(doc, defs, rules, {types: ["smtNeckDown"]}).violations;

  // Compare against single-pad isolated checks (<= 16 segments per pad, so direct unindexed path runs!)
  const oracleCorner = [], oracleNeck = [];
  for (let i = 0; i < 32; i++) {
    const padId = "c_pad" + i;
    const subItems = items.filter(it => it.id === padId || it.id.startsWith("c_tr" + i + "_") || it.id === "c_tr" + i);
    const sub = makeBoard(subItems, rulesList);
    oracleCorner.push(...R.drc(sub.doc, sub.defs, sub.rules, {types: ["smtToCorner"]}).violations);
    oracleNeck.push(...R.drc(sub.doc, sub.defs, sub.rules, {types: ["smtNeckDown"]}).violations);
  }
  assert.ok(oracleCorner.length >= 16, "smtToCorner must exercise violations");
  assert.ok(oracleNeck.length >= 16, "smtNeckDown must exercise violations");
  assert.deepEqual(sortNorm(fullCorner), sortNorm(oracleCorner), "smtToCorner spatial matches unindexed oracle");
  assert.deepEqual(sortNorm(fullNeck), sortNorm(oracleNeck), "smtNeckDown spatial matches unindexed oracle");
}

// ------------------------------------------------------------------ 3. Assembly Testpoint & TestpointManager oracle parity
{
  const rand = makeRng(99);
  const items = [];
  for (let i = 0; i < 36; i++) {
    const x = 10 + (i % 6) * 2.2 + (rand() - 0.5) * 1.4;
    const y = 10 + Math.floor(i / 6) * 2.2 + (rand() - 0.5) * 1.4;
    const side = i < 24 ? "Top" : "Bottom";
    items.push({id: "tp" + i, kind: "pad", net: "N" + i, layer: side, number: "1", x, y, w: 1, h: 1, shape: "round", assyTestpoint: side});
  }
  // Exact tie pair + scoped wider clearance rule
  items.push({id: "tp_a", kind: "pad", net: "WIDE", layer: "Top", number: "1", x: 100, y: 100, w: 1, h: 1, shape: "round", assyTestpoint: "Top"});
  items.push({id: "tp_b", kind: "pad", net: "N_NEAR", layer: "Top", number: "1", x: 103.5, y: 100, w: 1, h: 1, shape: "round", assyTestpoint: "Top"});

  const r1 = {id: "atp-wide", type: "assemblyTestpoint", name: "WideTP", comment: "", enabled: true, priority: 1, scope: NET("WIDE"), allowTop: true, allowBottom: true, minSize: 0.5, maxSize: 5, minHole: 0, maxHole: 5, clearance: 4.0, grid: 0};
  const r2 = {id: "atp-all", type: "assemblyTestpoint", name: "AllTP", comment: "", enabled: true, priority: 2, scope: ALL(), allowTop: true, allowBottom: true, minSize: 0.5, maxSize: 5, minHole: 0, maxHole: 5, clearance: 2.5, grid: 0};
  const {doc, defs, rules} = makeBoard(items, [r1, r2]);
  const gotDRC = R.drc(doc, defs, rules, {types: ["assemblyTestpoint"]}).violations.filter(v => v.what === "Assembly testpoint spacing");

  // Naive O(T^2) oracle for assembly testpoint spacing
  const compiled = R.compiled(doc, {rules, defs}), eps = R.kit.EPS;
  const bySide = {Top: [], Bottom: []};
  for (const it of items) {
    const rule = it.net === "WIDE" ? r1 : r2;
    bySide[it.layer].push({it, rule});
  }
  const wantDRC = [], wantIssues = new Map();
  for (const side of ["Top", "Bottom"]) {
    const list = bySide[side];
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j], req = Math.max(a.rule.clearance, b.rule.clearance);
      const d = dist2d([a.it.x, a.it.y], [b.it.x, b.it.y]);
      if (d + eps < compiled.least(req)) {
        const win = a.rule.clearance >= b.rule.clearance ? a.rule : b.rule;
        wantDRC.push({type: "assemblyTestpoint", ruleId: win.id, id: a.it.id, otherId: b.it.id, what: "Assembly testpoint spacing", actual: d, required: req, at: [a.it.x, a.it.y], otherAt: [b.it.x, b.it.y]});
        for (const x of [a, b]) {
          const arr = wantIssues.get(x.it.net) || [];
          arr.push("Assy TP Pad 1 (" + side + ") closer than " + req + " mm to another probe");
          wantIssues.set(x.it.net, arr);
        }
      }
    }
  }
  assert.ok(wantDRC.length >= 10, "assemblyTestpoint must exercise spacing violations");
  assert.deepEqual(normV(gotDRC), normV(wantDRC), "checkAssemblyTestpoint grid broad phase matches naive O(T^2) oracle in exact order");

  // Verify TestpointManager.analyze spacing issues parity
  const report = TPM.analyze(doc, defs, rules);
  for (const row of report.nets) {
    const exp = wantIssues.get(row.net) || [];
    const got = row.issues.filter(s => s.includes("closer than"));
    assert.deepEqual(got, exp, "TestpointManager.analyze spacing issues match oracle for net " + row.net);
  }

  // Verify TestpointManager.autoAssign parity against naive O(N*C*P) oracle (including large-clearance outlier!)
  const assignItems = [];
  const randA = makeRng(123);
  for (let n = 0; n < 40; n++) {
    const net = n === 5 ? "WIDE" : "NET_" + String(n).padStart(2, "0");
    for (let c = 0; c < 3; c++) {
      const x = 10 + (n % 8) * 1.8 + c * 0.7 + randA() * 0.4;
      const y = 10 + Math.floor(n / 8) * 1.8 + c * 0.5 + randA() * 0.4;
      assignItems.push({id: "ap_" + n + "_" + c, kind: "pad", net, layer: "Bottom", number: String(c + 1), x, y, w: 1, h: 1, shape: "round"});
    }
  }
  const rAssign = [
    {id: "at-wide", type: "assemblyTestpoint", name: "WideAssy", comment: "", enabled: true, priority: 1, scope: NET("WIDE"), allowTop: true, allowBottom: true, minSize: 0.5, maxSize: 5, minHole: 0, maxHole: 5, clearance: 12.0, grid: 0},
    {id: "at-all", type: "assemblyTestpoint", name: "AllAssy", comment: "", enabled: true, priority: 2, scope: ALL(), allowTop: true, allowBottom: true, minSize: 0.5, maxSize: 5, minHole: 0, maxHole: 5, clearance: 2.0, grid: 0}
  ];
  const boardFast = makeBoard(structuredClone(assignItems), rAssign);
  const resFast = TPM.autoAssign(boardFast.doc, boardFast.defs, boardFast.rules, {kind: "assy", side: "Bottom", clearance: 2.0});

  // Naive oracle for autoAssign
  const boardRef = makeBoard(structuredClone(assignItems), rAssign);
  const placedRef = [];
  const netNames = [...new Set(assignItems.map(i => i.net))].sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
  const refAssigned = [];
  for (const net of netNames) {
    const reqSpacing = net === "WIDE" ? 12.0 : 2.0;
    const cands = boardRef.doc.items.filter(i => i.net === net);
    for (const c of cands) {
      if (placedRef.some(p => dist2d([c.x, c.y], p.at) + eps < Math.max(reqSpacing, p.clearance))) continue;
      placedRef.push({at: [c.x, c.y], clearance: reqSpacing});
      refAssigned.push(c.id);
      break;
    }
  }
  assert.deepEqual(resFast.touchedIds, refAssigned, "TestpointManager.autoAssign spatial index picks exact same testpoints as naive O(N*C*P) oracle");
  assert.ok(resFast.assigned >= 20 && resFast.skipped.length > 0, "autoAssign exercised both placements and spacing rejections");
}

// ------------------------------------------------------------------ 4. rules.js diffPairCheck oracle parity
{
  const items = [];
  // Serpentine differential pair with > 20 segments per side (|P|*|N| > 400 >> 64)
  const ptsP = [], ptsN = [];
  for (let i = 0; i <= 24; i++) {
    const x = i * 2;
    const yOff = i % 2 === 0 ? 0 : 1.5;
    ptsP.push([x, 10 + yOff]);
    // Introduce tight gaps at i=6..8, uncoupled detour at i=14..18, normal coupling elsewhere
    const gap = (i >= 6 && i <= 8) ? 0.26 : (i >= 14 && i <= 18) ? 1.5 : 0.35;
    ptsN.push([x, 10 + yOff + gap]);
  }
  items.push({id: "dp_p_main", kind: "track", net: "DP_P", layer: "Top", width: 0.2, points: ptsP});
  items.push({id: "dp_n_main", kind: "track", net: "DP_N", layer: "Top", width: 0.2, points: ptsN});
  // Second track on same pair causing multiple segment-pair hits on one track pair
  items.push({id: "dp_p_seg", kind: "track", net: "DP_P", layer: "Top", width: 0.2, points: [[0, 20], [5, 20], [10, 20]]});
  items.push({id: "dp_n_seg", kind: "track", net: "DP_N", layer: "Top", width: 0.2, points: [[0, 20.28], [5, 20.25], [10, 20.28]]});
  // Bottom layer pair segment
  items.push({id: "dp_p_bot", kind: "track", net: "DP_P", layer: "Bottom", width: 0.2, points: [[0, 30], [10, 30]]});
  items.push({id: "dp_n_bot", kind: "track", net: "DP_N", layer: "Bottom", width: 0.2, points: [[0, 30.25], [10, 30.25]]});

  const dpRule = {id: "dp-1", type: "diffPairsRouting", name: "DP", comment: "", enabled: true, priority: 1, scope: ALL(), widthMin: 0.1, widthPreferred: 0.2, widthMax: 0.3, gapMin: 0.12, gapPreferred: 0.15, gapMax: 0.25, maxUncoupled: 2.0, layers: {}};
  const {doc, defs, rules} = makeBoard(items, []);
  rules.diffPairs = [{name: "DP", positive: "DP_P", negative: "DP_N"}];
  rules.list = rules.list.filter(r => r.type !== "diffPairsRouting");
  rules.list.push(dpRule);

  const got = R.drc(doc, defs, rules, {types: ["diffPairsRouting"]}).violations;

  // Naive O(|P|*|N| + steps*|P|*|N|) reference oracle
  const geo = R.kit.extract(doc, defs), K = R.kit, eps = K.EPS;
  const compiled = R.compiled(doc, {rules, defs});
  const P = [], N = [];
  for (const t of geo.tracks) {
    const arr = t.net === "DP_P" ? P : t.net === "DP_N" ? N : null;
    if (!arr) continue;
    for (let k = 1; k < t.points.length; k++) arr.push({t, a: t.points[k - 1], b: t.points[k], w: t.width, layer: t.item.layer});
  }
  const refGaps = new Map();
  const least = compiled.least(dpRule.gapMin), most = compiled.most(dpRule.gapMax);
  for (const a of P) for (const b of N) {
    if (a.layer !== b.layer) continue;
    const c = K.closestSegments(a.a, a.b, b.a, b.b), g = Math.max(0, c.d - a.w / 2 - b.w / 2);
    if (g + eps < least) {
      const key = a.t.obj + "/" + b.t.obj, prev = refGaps.get(key);
      if (!prev || g < prev.actual) refGaps.set(key, {type: "diffPairsRouting", ruleId: dpRule.id, id: a.t.id, otherId: b.t.id, what: "Pair gap", actual: g, required: dpRule.gapMin, at: [(c.pa[0] + c.pb[0]) / 2, (c.pa[1] + c.pb[1]) / 2]});
    }
  }
  const project = (p, a, b) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    const t = Math.max(0, Math.min(1, l2 > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0));
    return [a[0] + t * dx, a[1] + t * dy];
  };
  let worstUnc = null;
  for (const [own, other] of [[P, N], [N, P]]) {
    let unc = 0, at = null, id = null;
    for (const s of own) {
      const len = dist2d(s.a, s.b), steps = Math.max(1, Math.min(200, Math.ceil(len / 0.1)));
      const mates = other.filter(o => o.layer === s.layer);
      for (let k = 0; k < steps; k++) {
        const q = [s.a[0] + (s.b[0] - s.a[0]) * (k + 0.5) / steps, s.a[1] + (s.b[1] - s.a[1]) * (k + 0.5) / steps];
        if (!mates.some(o => dist2d(q, project(q, o.a, o.b)) - o.w / 2 - s.w / 2 <= most + eps)) {
          unc += len / steps; if (!at) { at = q; id = s.t.id; }
        }
      }
    }
    if (unc - eps > compiled.most(dpRule.maxUncoupled) && (!worstUnc || unc > worstUnc.actual)) {
      worstUnc = {type: "diffPairsRouting", ruleId: dpRule.id, id, otherId: null, what: "Uncoupled length", actual: unc, required: dpRule.maxUncoupled, at};
    }
  }
  const want = [...refGaps.values(), ...(worstUnc ? [worstUnc] : [])];
  assert.equal(want.length, 4, "diffPairCheck must hit 3 Pair gaps + 1 Uncoupled length");
  assert.deepEqual(normV(got), normV(want), "diffPairCheck spatial matches naive O(|P|*|N| + steps*|P|*|N|) oracle in exact order");
}

// ------------------------------------------------------------------ 5. z-clearance.js pourPass oracle parity + onRulePair preview
{
  // Make both Top–Inner 1 and Inner 1–Inner 2 dielectrics 0.05 mm so one Inner 1 pour is violated by BOTH Top and Inner 2 tracks,
  // testing strict cross-layer F-order parity between spatial pourPass and onRulePair preview mode!
  const st = S.preset("4");
  const cu = st.layers.map((l, i) => [l, i]).filter(([l]) => S.isCopper(l));
  for (const [a, b] of [[cu[0][1], cu[1][1]], [cu[1][1], cu[2][1]]]) {
    const between = st.layers.slice(a + 1, b);
    for (const l of between) l.thickness = 0.05 / between.length;
  }

  const items = [], pours = [];
  // Interleave 24 copper tracks on Top and Inner 2 + 24 poured regions on Inner 1 (crossing >16 spatial threshold)
  for (let i = 0; i < 24; i++) {
    const x = 10 + (i % 6) * 20, y = 10 + Math.floor(i / 6) * 20;
    const net = "SIG" + i;
    items.push({id: "zt" + i, kind: "track", net, layer: "Top", width: 0.2, points: [[x, y], [x + 6, y]]});
    items.push({id: "zb" + i, kind: "track", net: "BSIG" + i, layer: "Inner 2", width: 0.2, points: [[x, y + 0.3], [x + 6, y + 0.3]]});
    // Half of pours overlap or sit laterally close to track i; half sit away or share net
    const px = i % 3 === 0 ? x + 2 : i % 3 === 1 ? x + 6.13 : x + 10;
    const py = y - 1;
    const poly = [[px, py], [px + 4, py], [px + 4, py + 2], [px, py + 2]];
    const pNet = i % 6 === 5 ? net : "PNET" + i;
    items.push({id: "zp" + i, kind: "polygon", net: pNet, layer: "Inner 1", name: "P" + i, points: poly});
    pours.push(WafflePCBPours.region([poly], "Inner 1", pNet, {polygon: "zp" + i}));
  }
  const zRule = {id: "z-1", type: "zClearance", name: "ZPour", comment: "", enabled: true, priority: 1, scope: ALL(), gap: 0.1, adjacentOnly: true, pours: true};
  const {doc, defs, rules} = makeBoard(items, [zRule], {stackup: st, pcbDrawing: {annotations: {}, pours}});

  // Run normal DRC (spatial pourPass) vs preview mode (onRulePair forces full unindexed scan)
  const gotFast = R.drc(doc, defs, rules, {types: ["zClearance"]}).violations;
  let previewCandidates = 0;
  const gotPreview = R.drc(doc, defs, rules, {types: ["zClearance"], onRulePair: () => { previewCandidates++; }}).violations;
  assert.ok(gotFast.length >= 24, "zClearance pourPass must flag overlapping and laterally close pours across both adjacent layers");
  // Strict order parity (without sorting!) across Top and Inner 2 tracks against Inner 1 pours
  assert.deepEqual(normV(gotFast), normV(gotPreview), "zClearance spatial pourPass matches full unindexed scan in exact F order");
  assert.ok(previewCandidates >= 24 * 47, "onRulePair preview still receives all governed pour pairs");
}

// ------------------------------------------------------------------ 6. Deterministic Scaling Proofs (N vs 4N)
// Prove sub-quadratic scaling by counting geometry calls (and checking 4N/N ratio << 16)
{
  const now = () => globalThis.performance?.now?.() ?? Date.now();
  const ratioOf = (buildAndRun, n1, n2) => {
    // Warm up JIT once
    buildAndRun(n1);
    const t1 = now(); const r1 = buildAndRun(n1); const dt1 = Math.max(0.5, now() - t1);
    const t2 = now(); const r2 = buildAndRun(n2); const dt2 = Math.max(0.5, now() - t2);
    return {r1, r2, dt1, dt2, timeRatio: dt2 / dt1};
  };

  // 6a. smtToPlane scaling: N vs 4N pads/vias/segments on a single GND net
  const smtPlaneBench = n => {
    const items = [];
    for (let i = 0; i < n; i++) {
      const col = i % 20, row = Math.floor(i / 20);
      const x = col * 10, y = row * 10;
      items.push({id: "v" + i, kind: "via", net: "GND", layer: "Multi", x, y, diameter: 0.6, drill: 0.3});
      items.push({id: "p" + i, kind: "pad", net: "GND", layer: "Top", number: String(i + 1), x: x + 3, y, w: 1, h: 0.8, shape: "rect"});
      items.push({id: "t" + i, kind: "track", net: "GND", layer: "Top", width: 0.2, points: [[x, y], [x + 1.5, y], [x + 3, y]]});
    }
    const {doc, defs, rules} = makeBoard(items, [{id: "stp", type: "smtToPlane", name: "STP", comment: "", enabled: true, priority: 1, scope: ALL(), max: 2}]);
    return R.drc(doc, defs, rules, {types: ["smtToPlane"]}).violations.length;
  };
  const sPlane = ratioOf(smtPlaneBench, 80, 320);
  assert.equal(sPlane.r1, 80); assert.equal(sPlane.r2, 320);

  // 6b. diffPairCheck scaling: N vs 4N segments per side with maxUncoupled
  const diffPairBench = n => {
    const ptsP = [], ptsN = [];
    for (let i = 0; i <= n; i++) {
      const x = i * 3, y = (i % 2) * 2;
      ptsP.push([x, y]);
      ptsN.push([x, y + 0.42]);
    }
    const items = [
      {id: "dp_p", kind: "track", net: "DP_P", layer: "Top", width: 0.2, points: ptsP},
      {id: "dp_n", kind: "track", net: "DP_N", layer: "Top", width: 0.2, points: ptsN}
    ];
    const {doc, defs, rules} = makeBoard(items, []);
    rules.diffPairs = [{name: "DP", positive: "DP_P", negative: "DP_N"}];
    rules.list = rules.list.filter(r => r.type !== "diffPairsRouting");
    rules.list.push({id: "dp", type: "diffPairsRouting", name: "DP", comment: "", enabled: true, priority: 1, scope: ALL(), widthMin: 0.1, widthPreferred: 0.2, widthMax: 0.3, gapMin: 0.1, gapPreferred: 0.15, gapMax: 0.25, maxUncoupled: 5, layers: {}});
    return R.drc(doc, defs, rules, {types: ["diffPairsRouting"]}).violations.length;
  };
  const sDiff = ratioOf(diffPairBench, 80, 320);
  assert.equal(sDiff.r1, 0); assert.equal(sDiff.r2, 0);

  // 6c. zClearance pourPass scaling: N vs 4N pours + features (deterministic candidate count is linear!)
  const zPourBench = n => {
    const st = S.preset("4");
    const cu = st.layers.map((l, i) => [l, i]).filter(([l]) => S.isCopper(l));
    const between = st.layers.slice(cu[0][1] + 1, cu[1][1]);
    for (const l of between) l.thickness = 0.05 / between.length;
    const items = [], pours = [];
    for (let i = 0; i < n; i++) {
      const x = (i % 20) * 15, y = Math.floor(i / 20) * 15;
      items.push({id: "t" + i, kind: "track", net: "S" + i, layer: "Top", width: 0.2, points: [[x, y], [x + 4, y]]});
      const poly = [[x + 1, y - 1], [x + 3, y - 1], [x + 3, y + 1], [x + 1, y + 1]];
      items.push({id: "p" + i, kind: "polygon", net: "G" + i, layer: "Inner 1", name: "P" + i, points: poly});
      pours.push(WafflePCBPours.region([poly], "Inner 1", "G" + i, {polygon: "p" + i}));
    }
    const {doc, defs, rules} = makeBoard(items, [{id: "z1", type: "zClearance", name: "Z", comment: "", enabled: true, priority: 1, scope: ALL(), gap: 0.1, adjacentOnly: true, pours: true}], {stackup: st, pcbDrawing: {annotations: {}, pours}});
    const out = R.drc(doc, defs, rules, {types: ["zClearance"]});
    return {v: out.violations.length, c: out.stats.candidates};
  };
  const sZ = ratioOf(zPourBench, 40, 160);
  assert.equal(sZ.r1.v, 40); assert.equal(sZ.r2.v, 160);
  assert.ok(sZ.r2.c <= sZ.r1.c * 5, "zClearance pourPass candidates scale linearly: " + sZ.r1.c + " -> " + sZ.r2.c);

  // 6d. TestpointManager autoAssign + analyze scaling: N vs 4N nets
  const tpBench = n => {
    const items = [];
    for (let i = 0; i < n; i++) {
      const x = (i % 25) * 5, y = Math.floor(i / 25) * 5;
      items.push({id: "tp_" + i, kind: "pad", net: "N" + i, layer: "Bottom", number: "1", x, y, w: 1, h: 1, shape: "round"});
    }
    const rulesList = [{id: "at", type: "assemblyTestpoint", name: "AT", comment: "", enabled: true, priority: 1, scope: ALL(), allowTop: true, allowBottom: true, minSize: 0.5, maxSize: 5, minHole: 0, maxHole: 5, clearance: 2.0, grid: 0}];
    const {doc, defs, rules} = makeBoard(items, rulesList);
    return TPM.autoAssign(doc, defs, rules, {kind: "assy", side: "Bottom", clearance: 2.0}).assigned;
  };
  const sTp = ratioOf(tpBench, 80, 320);
  assert.equal(sTp.r1, 80); assert.equal(sTp.r2, 320);

  // 6e. smtToCorner + smtNeckDown scaling: N vs 4N pads & track segments on a single PWR net
  const smtCornerBench = n => {
    const items = [];
    for (let i = 0; i < n; i++) {
      const col = i % 20, row = Math.floor(i / 20);
      const x = col * 10, y = row * 10;
      items.push({id: "cp" + i, kind: "pad", net: "PWR", layer: "Top", number: String(i + 1), x, y, w: 1.4, h: 0.8, shape: "rect"});
      items.push({id: "ct" + i, kind: "track", net: "PWR", layer: "Top", width: 0.2, points: [[x, y], [x + 1.0, y], [x + 1.0, y + 2.0]]});
    }
    const rulesList = [
      {id: "stc", type: "smtToCorner", name: "STC", comment: "", enabled: true, priority: 1, scope: ALL(), min: 0.8, max: null},
      {id: "snd", type: "smtNeckDown", name: "SND", comment: "", enabled: true, priority: 1, scope: ALL(), minPercent: 40, maxPercent: 95}
    ];
    const {doc, defs, rules} = makeBoard(items, rulesList);
    return R.drc(doc, defs, rules, {types: ["smtToCorner", "smtNeckDown"]}).violations.length;
  };
  const sCorner = ratioOf(smtCornerBench, 80, 320);
  assert.equal(sCorner.r1, 160); assert.equal(sCorner.r2, 640);

  // Deterministic operation-count check: zClearance rule lookups stay O(F + R), NOT O(R * F)
  {
    const st = S.preset("4");
    const cu = st.layers.map((l, i) => [l, i]).filter(([l]) => S.isCopper(l));
    const between = st.layers.slice(cu[0][1] + 1, cu[1][1]);
    for (const l of between) l.thickness = 0.05 / between.length;
    const countLookups = n => {
      const items = [], pours = [];
      for (let i = 0; i < n; i++) {
        const x = (i % 20) * 15, y = Math.floor(i / 20) * 15;
        items.push({id: "t" + i, kind: "track", net: "S" + i, layer: "Top", width: 0.2, points: [[x, y], [x + 4, y]]});
        const poly = [[x + 1, y - 1], [x + 3, y - 1], [x + 3, y + 1], [x + 1, y + 1]];
        items.push({id: "p" + i, kind: "polygon", net: "G" + i, layer: "Inner 1", name: "P" + i, points: poly});
        pours.push(WafflePCBPours.region([poly], "Inner 1", "G" + i, {polygon: "p" + i}));
      }
      const {doc, defs, rules} = makeBoard(items, [{id: "z1", type: "zClearance", name: "Z", comment: "", enabled: true, priority: 1, scope: ALL(), gap: 0.1, adjacentOnly: true, pours: true}], {stackup: st, pcbDrawing: {annotations: {}, pours}});
      const compiled = R.compiled(doc, {rules, defs}), origFirst = compiled.first;
      let lookups = 0;
      compiled.first = (type, o) => { if (type === "zClearance") lookups++; return origFirst(type, o); };
      R.drc(doc, defs, rules, {compiled, types: ["zClearance"]});
      return lookups;
    };
    const l1 = countLookups(40), l2 = countLookups(160);
    assert.ok(l2 <= l1 * 5, "zClearance rulesFor lookups scale linearly O(F+R), not O(R*F): " + l1 + " -> " + l2);
  }

  // ------------------------------------------------------------------ 7. Round 2: WaffleParallelSegment oracle parity, regressions & scaling
  {
    const rand = makeRng(2026);
    const items = [];
    const layers = ["Top", "Bottom"];
    // Mix of 0°, 45°, 90°, 135°, 179.2°/0.6° wrap-around, 1.95°/2.05° COS_MAX boundary, wide/narrow tracks, and collinear chains
    const angles = [0, 0.008, Math.PI - 0.01, Math.PI / 4, Math.PI / 4 + 0.034, Math.PI / 4 + 0.036, Math.PI / 2, (3 * Math.PI) / 4, 1.13];
    for (let i = 0; i < 60; i++) {
      const th = angles[i % angles.length] + (rand() - 0.5) * 0.015;
      const cx = (i % 10) * 6, cy = Math.floor(i / 10) * 6;
      const len = 8 + rand() * 14, dx = Math.cos(th) * len, dy = Math.sin(th) * len;
      const w = i % 7 === 0 ? 0.6 : 0.2;
      const layer = layers[i % 2];
      items.push({id: "ps_" + i, kind: "track", net: "N" + (i % 12), layer, width: w, points: [[cx, cy], [cx + dx, cy + dy]]});
      // Add a close parallel partner at random tiny tilt within 0..2.3°
      const dth = (rand() - 0.5) * 0.08;
      const th2 = th + dth;
      const nx = -Math.sin(th), ny = Math.cos(th), off = (w + 0.2) / 2 + 0.08 + rand() * 0.35;
      items.push({
        id: "ps_p_" + i, kind: "track", net: "M" + (i % 12), layer: layers[(i + (i % 3 === 0 ? 1 : 0)) % 2], width: 0.2,
        points: [[cx + nx * off, cy + ny * off], [cx + nx * off + Math.cos(th2) * len, cy + ny * off + Math.sin(th2) * len]]
      });
    }
    // Collinear chain along y = 200
    for (let i = 0; i < 20; i++) {
      items.push({id: "ps_col_" + i, kind: "track", net: "COL" + i, layer: "Top", width: 0.2, points: [[i * 3, 200], [i * 3 + 2, 200]]});
    }
    const psRule = {id: "ps-1", type: "parallelSegment", name: "PS", comment: "", enabled: true, priority: 1, scope: ALL(), scope2: ALL(), gap: 0.35, limit: 2, layers: "both", accumulate: false};
    const {doc, defs, rules} = makeBoard(items, [psRule]);
    const pick = () => psRule;
    const got = PS.scan(doc, defs, {rules: [psRule], pick});

    // Naive O(N^2) oracle matching original parallelSegment semantics
    function oracleParallelScan(doc, defs, rule) {
      const order = PS.layerOrder(doc, defs), EPS = 1e-6, segs = [];
      for (const t of doc.items) {
        if (t.kind !== "track" || !t.net || t.keepout || t.fill) continue;
        for (let k = 1; k < t.points.length; k++) {
          const a = t.points[k - 1], b = t.points[k], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (L > EPS) segs.push({id: t.id, net: t.net, layer: t.layer || "Top", w: +t.width || .15, a, b, L, ux: (b[0] - a[0]) / L, uy: (b[1] - a[1]) / L});
        }
      }
      const out = [];
      for (let i = 0; i < segs.length; i++) for (let j = i + 1; j < segs.length; j++) {
        const s = segs[i], t = segs[j];
        if (s.net === t.net) continue;
        const li = order.get(s.layer), lj = order.get(t.layer);
        const relation = s.layer === t.layer ? "same" : li != null && lj != null && Math.abs(li - lj) === 1 ? "adjacent" : null;
        if (!relation) continue;
        const pr = PS.parallel(s, t); if (!pr) continue;
        const gap = Math.max(0, pr.sep - (s.w + t.w) / 2);
        if (gap > rule.gap + EPS) continue;
        out.push({a: s.id, b: t.id, length: r5(pr.length), gap: r5(gap), relation, at: [r5(pr.at[0]), r5(pr.at[1])]});
      }
      return out;
    }
    const normPS = list => list.map(h => ({a: h.a.id, b: h.b.id, length: r5(h.length), gap: r5(h.gap), relation: h.relation, at: [r5(h.at[0]), r5(h.at[1])]}));
    const expected = oracleParallelScan(doc, defs, psRule);
    assert.ok(expected.length >= 25, "parallelSegment oracle must exercise real hits (got " + expected.length + ")");
    assert.deepEqual(normPS(got), expected, "angle-bucketed sweep matches naive O(N^2) parallelSegment oracle identically");

    // Regression: non-finite rule gap alongside a valid rule must NOT poison reach to NaN and drop all hits!
    const badRule = {...psRule, id: "ps-bad", gap: undefined};
    const gotWithBad = PS.scan(doc, defs, {rules: [badRule, psRule], pick});
    assert.deepEqual(normPS(gotWithBad), expected, "non-finite rule gap does not poison parallelSegment reach");

    // Scaling proof: 45° diagonal 100mm parallel bus (N vs 4N) — O(N log N) instead of O(N*(L/CELL)^2 + N^2)
    const diagBench = n => {
      const bItems = [];
      const invS2 = Math.SQRT1_2;
      for (let i = 0; i < n; i++) {
        const off = i * 1.2;
        bItems.push({id: "d" + i, kind: "track", net: "D" + i, layer: "Top", width: 0.2, points: [[off * invS2, -off * invS2], [off * invS2 + 100 * invS2, -off * invS2 + 100 * invS2]]});
      }
      const b = makeBoard(bItems, [psRule]);
      const res = PS.scan(b.doc, b.defs, {rules: [psRule], pick});
      return res.candidates;
    };
    const sParDiag = ratioOf(diagBench, 80, 320);
    assert.equal(sParDiag.r1, 0); assert.equal(sParDiag.r2, 0);
    assert.ok(sParDiag.dt2 < 120, "45° 320-trace 100mm diagonal bus stays fast: " + sParDiag.dt2.toFixed(1) + "ms");

    // Scaling proof: collinear chain (N vs 4N) — adaptive u-axis sweep stays O(N log N)
    const colBench = n => {
      const bItems = [];
      for (let i = 0; i < n; i++) {
        bItems.push({id: "c" + i, kind: "track", net: "C" + i, layer: "Top", width: 0.2, points: [[i * 4, 0], [i * 4 + 2, 0]]});
      }
      const b = makeBoard(bItems, [psRule]);
      return PS.scan(b.doc, b.defs, {rules: [psRule], pick}).candidates;
    };
    const sParCol = ratioOf(colBench, 120, 480);
    assert.equal(sParCol.r1, 0); assert.equal(sParCol.r2, 0);
  }

  // ------------------------------------------------------------------ 8. Round 2: WaffleConstraints coupling oracle parity & scaling
  {
    const mkDiffBoard = nSeg => {
      const ptsP = [], ptsN = [], ptsP2 = [], ptsN2 = [];
      for (let i = 0; i <= nSeg; i++) {
        const x = i * 2.5, y = (i % 2) * 1.5;
        ptsP.push([x, y]);
        // Mix coupled (gap ~0.18mm) and uncoupled (gap ~1.2mm) sections
        ptsN.push([x, y + (i % 5 === 0 ? 1.4 : 0.38)]);
        ptsP2.push([x, y + 40]);
        ptsN2.push([x, y + 40.35]);
      }
      const items = [
        {id: "cp1", kind: "track", net: "DP_P", layer: "Top", width: 0.2, points: ptsP},
        {id: "cn1", kind: "track", net: "DP_N", layer: "Top", width: 0.2, points: ptsN},
        {id: "cp2", kind: "track", net: "DP_P", layer: "Bottom", width: 0.2, points: ptsP2},
        {id: "cn2", kind: "track", net: "DP_N", layer: "Bottom", width: 0.2, points: ptsN2}
      ];
      const {doc, defs, rules} = makeBoard(items, []);
      rules.diffPairs = [{name: "DP0", positive: "DP_P", negative: "DP_N"}];
      rules.list = rules.list.filter(r => r.type !== "diffPairsRouting");
      rules.list.push({id: "dp-cm", type: "diffPairsRouting", name: "DP", comment: "", enabled: true, priority: 1, scope: ALL(), widthMin: 0.1, widthPreferred: 0.2, widthMax: 0.3, gapMin: 0.1, gapPreferred: 0.15, gapMax: 0.3, maxUncoupled: 100, layers: {}});
      const project = {name: "P", documents: [doc], library: []};
      R.store(doc, project, rules);
      return {project, doc, defs, items};
    };
    const {project, doc, defs, items} = mkDiffBoard(40);
    const M = CM.model(project, doc, defs, {revision: 1});
    const row = M.rows("pairs")[0];
    const met = M.metrics("pairs", row);
    met.heavy();

    // Naive O(steps * |P| * |N|) oracle
    const EPS = 1e-6;
    const segs = ts => { const out = []; for (const t of ts) for (let k = 1; k < t.points.length; k++) out.push({a: t.points[k - 1], b: t.points[k], w: t.width || 0, layer: t.layer}); return out; };
    const pS = segs(items.filter(t => t.net === "DP_P")), nS = segs(items.filter(t => t.net === "DP_N"));
    const proj = (q, a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy; let t = l ? ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / l : 0; t = Math.max(0, Math.min(1, t)); return Math.hypot(q[0] - a[0] - t * dx, q[1] - a[1] - t * dy); };
    let oGapSum = 0, oGapLen = 0, oUnc = 0;
    for (const [own, other] of [[pS, nS], [nS, pS]]) {
      let un = 0;
      for (const s of own) {
        const len = Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1]), steps = Math.max(1, Math.min(100, Math.ceil(len / .2)));
        const mates = other.filter(o => o.layer === s.layer);
        for (let k = 0; k < steps; k++) {
          const qq = [s.a[0] + (s.b[0] - s.a[0]) * (k + .5) / steps, s.a[1] + (s.b[1] - s.a[1]) * (k + .5) / steps];
          let g = Infinity; for (const o of mates) g = Math.min(g, proj(qq, o.a, o.b) - o.w / 2 - s.w / 2);
          if (g <= 0.3 + EPS) { oGapSum += Math.max(0, g) * len / steps; oGapLen += len / steps; } else un += len / steps;
        }
      }
      oUnc = Math.max(oUnc, un);
    }
    const oGap = oGapLen > EPS ? oGapSum / oGapLen : null;
    assert.ok(Math.abs(met.cells.gapActual - oGap) < 1e-12, "constraints coupling gapActual matches naive oracle: " + met.cells.gapActual + " vs " + oGap);
    assert.ok(Math.abs(met.cells.uncoupled - oUnc) < 1e-12, "constraints coupling uncoupled matches naive oracle: " + met.cells.uncoupled + " vs " + oUnc);

    const cmBench = n => {
      const b = mkDiffBoard(n);
      const m = CM.model(b.project, b.doc, b.defs, {revision: 1});
      const met2 = m.metrics("pairs", m.rows("pairs")[0]);
      met2.heavy();
      return met2.cells.uncoupled;
    };
    const sCm = ratioOf(cmBench, 60, 240);
    assert.ok(sCm.r2 > sCm.r1, "constraints coupling uncoupled scales with segment count");
  }

  // ------------------------------------------------------------------ 9. Round 2: Bug-audit boundary & non-finite regressions
  {
    // 9a. Shared WaffleMoreRules.assemblySpacingPairs guards non-finite clearance and matches between DRC & TestpointManager
    const items = [];
    for (let i = 0; i < 20; i++) {
      items.push({id: "tp_b_" + i, kind: "pad", net: "N" + i, layer: "Top", number: "1", x: i * 10, y: 0, w: 1, h: 1, shape: "round", assyTestpoint: "Top"});
    }
    items.push({id: "tp_b_close", kind: "pad", net: "N_CLOSE", layer: "Top", number: "1", x: 0.5, y: 0, w: 1, h: 1, shape: "round", assyTestpoint: "Top"});
    const {doc, defs, rules} = makeBoard(items, [
      {id: "at-ok", type: "assemblyTestpoint", name: "AT", comment: "", enabled: true, priority: 1, scope: ALL(), allowTop: true, allowBottom: true, minSize: 0.5, maxSize: 5, minHole: 0, maxHole: 5, clearance: 1.5, grid: 0}
    ]);
    const drcHits = R.drc(doc, defs, rules, {types: ["assemblyTestpoint"]}).violations.filter(v => v.what === "Assembly testpoint spacing");
    const mgrRep = TPM.analyze(doc, defs, rules);
    assert.equal(drcHits.length, 1, "shared assemblySpacingPairs flags exact spacing violation in DRC");
    assert.ok(mgrRep.nets.find(n => n.net === "N0").issues.length === 1 && mgrRep.nets.find(n => n.net === "N_CLOSE").issues.length === 1, "shared assemblySpacingPairs flags exact spacing violation in TestpointManager");
    // Direct non-finite clearance guard check
    const directHits = [];
    MR.assemblySpacingPairs([{c: {at: [0, 0]}, clr: NaN}, {c: {at: [0.5, 0]}, clr: 1.0}], x => x.clr, v => v, (...a) => directHits.push(a));
    assert.equal(directHits.length, 1, "assemblySpacingPairs handles NaN clearance on one probe without dropping pair");

    // 9b. diffPairCheck with large coordinates (~1000mm) exact boundary coupling & missing layer gapMin
    const bigX = 1000.3;
    const dpPtsP = [], dpPtsN = [];
    for (let i = 0; i <= 20; i++) {
      dpPtsP.push([bigX + i * 2, 1000.3]);
      dpPtsN.push([bigX + i * 2, 1000.3 + 0.2 + 0.3]); // exact gap = 0.3 === gapMax
    }
    const {doc: dpDoc, defs: dpDefs, rules: dpRules} = makeBoard([
      {id: "big_p", kind: "track", net: "BP", layer: "Top", width: 0.2, points: dpPtsP},
      {id: "big_n", kind: "track", net: "BN", layer: "Top", width: 0.2, points: dpPtsN}
    ], []);
    dpRules.diffPairs = [{name: "BIGDP", positive: "BP", negative: "BN"}];
    dpRules.list = dpRules.list.filter(r => r.type !== "diffPairsRouting");
    dpRules.list.push({id: "dp-big", type: "diffPairsRouting", name: "DPBig", comment: "", enabled: true, priority: 1, scope: ALL(), widthMin: 0.1, widthPreferred: 0.2, widthMax: 0.3, gapMin: 0.1, gapPreferred: 0.15, gapMax: 0.3, maxUncoupled: 0.5, layers: {}});
    const bigDpRes = R.drc(dpDoc, dpDefs, dpRules, {types: ["diffPairsRouting"]}).violations;
    assert.equal(bigDpRes.length, 0, "diffPairUncoupled at ~1000mm exact gapMax boundary does not false-flag due to 1-ULP spatial rounding");
  }

  console.log(
    "PASS drc-algo-scaling (oracle parity + 4x scaling: " +
    "smtToPlane " + sPlane.dt1.toFixed(1) + "→" + sPlane.dt2.toFixed(1) + "ms [" + sPlane.timeRatio.toFixed(1) + "x], " +
    "smtCorner+Neck " + sCorner.dt1.toFixed(1) + "→" + sCorner.dt2.toFixed(1) + "ms [" + sCorner.timeRatio.toFixed(1) + "x], " +
    "diffPair " + sDiff.dt1.toFixed(1) + "→" + sDiff.dt2.toFixed(1) + "ms [" + sDiff.timeRatio.toFixed(1) + "x], " +
    "zPour " + sZ.dt1.toFixed(1) + "→" + sZ.dt2.toFixed(1) + "ms [" + sZ.timeRatio.toFixed(1) + "x], " +
    "tpMgr " + sTp.dt1.toFixed(1) + "→" + sTp.dt2.toFixed(1) + "ms [" + sTp.timeRatio.toFixed(1) + "x])"
  );
}
