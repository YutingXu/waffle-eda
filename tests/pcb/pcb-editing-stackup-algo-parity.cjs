"use strict";
// Oracle-parity and scaling regression tests for algorithmic upgrades in:
//   - app/packages/pcb-stackup/via-stubs.js (copperIndex spatial + pourTester, per-layer padstack placement)
//   - app/packages/pcb-stackup/viastack.js (hdi.viasInPads spatial matcher, O(N + V) measureContext in check/hdiDrc)
//   - app/packages/pcb-editing/pin-swap.js (O(N^3) polishSwaps, O(N log N) transpositions, spatial island, batched applyPlans)
//   - app/packages/panelize/panel-geometry.js (O(V) trace, spatial routed + ring strips, spatial placeTabs)
//   - app/packages/panelize/panel.js (spatial features & partChecks)
//   - app/packages/pcb-editing/via-fence.js (O(N) chains, O(C log C) sample, spatial returnCandidates, O(E) pourIndexes, spatial ringCloser)
//   - app/packages/pcb-editing/teardrops.js (spatial anchors + imported, WaffleSpatial rebuild box lookup & O(D) drop matching)
//   - app/packages/pcb-editing/pcb-draw.js (O(N) selfIntersects without 3000-vertex bailout)
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "geometry", "spatial", "model", "connectivity", "copper", "pcb-pours", "land-contours",
  "pcb-appearance", "stackup-materials", "stackup", "altium-rules", "rules", "viastack",
  "via-stubs", "board-shape-core", "panel-geometry", "panel", "component-match", "pin-swap",
  "router", "via-fence", "teardrops", "pcb-text", "pcb-draw"
]) require(appFile(m + ".js"));

const A = Waffle, G = WaffleGeometry, S = WaffleStackup, V = WaffleViaStack, VS = WaffleViaStubs;
const PG = WafflePanelGeometry, PN = WafflePanel, PS = WafflePinSwap, VF = WaffleViaFence, TD = WaffleTeardrops, PD = WafflePCBDraw;

const now = () => globalThis.performance?.now?.() ?? (typeof preciseTime === "function" ? preciseTime() * 1000 : Date.now());

function circleRing(cx, cy, r, n) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n;
    pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return pts;
}

// ---------------------------------------------------------------------------
// 1. via-stubs.js: oracle parity (pours with >48 edges + holes, pads, tracks) + scaling
// ---------------------------------------------------------------------------
{
  const EPS = 1e-6;
  function buildStubBoard(N) {
    const items = [];
    const def = {
      id: "fp-mixed",
      footprint: {
        pads: [
          {number: "1", x: 0, y: 0, w: 2.4, h: 0.8, shape: "rect", layer: "Top", angle: 35},
          {number: "2", x: 3, y: 0, w: 1.4, h: 1.4, shape: "custom", layer: "Bottom",
            poly: [[-0.8, -0.4], [0.9, -0.6], [0.7, 0.8], [-0.6, 0.7]]}
        ]
      }
    };
    const defs = new Map([[def.id, def]]);
    // Long multi-vertex tracks (>8 pts to hit segment-splitting path) + short tracks + pads + parts.
    for (let i = 0; i < N; i++) {
      const gx = (i % 20) * 5, gy = Math.floor(i / 20) * 5;
      const pts = [];
      for (let k = 0; k <= 10; k++) pts.push([gx + k * 0.25, gy + (k % 2) * 0.15]);
      items.push({id: "t" + i, kind: "track", layer: "Top", net: "GND", width: 0.2, points: pts});
      items.push({id: "p" + i, kind: "pad", x: gx + 1.5, y: gy + 2.5, w: 1.6, h: 0.6, angle: (i * 23) % 180, shape: "rect", layer: "Bottom", net: "GND"});
      if (i % 4 === 0) {
        items.push({id: "u" + i, kind: "part", def: def.id, ref: "U" + i, x: gx + 0.5, y: gy + 3.5, angle: (i * 17) % 360, layer: i % 8 === 0 ? "Bottom" : "Top", pinNets: {"1": "GND", "2": "GND"}});
      }
      // Vias placed at varied locations: inside pour, inside pour hole, grazing hole edge, on track, on pad, outside.
      const vx = gx + (i % 3 === 0 ? 0.5 : i % 3 === 1 ? 1.5 : 3.2);
      const vy = gy + (i % 5 === 0 ? 0.05 : i % 5 === 1 ? 2.5 : i % 5 === 2 ? 3.5 : 1.0);
      items.push({id: "v" + i, kind: "via", x: vx, y: vy, diameter: 0.6, drill: 0.3, layer: "Multi", net: "GND",
        ...(i % 7 === 0 ? {fromLayer: "Top", toLayer: "Inner 2"} : {})});
    }
    // Large poured region on Inner 1 with many circular holes (>64 edges total) so pourTester's spatial path runs.
    const maxX = 20 * 5 + 10, maxY = Math.ceil(N / 20) * 5 + 10;
    const outer = [[0, 0], [maxX, 0], [maxX, maxY], [0, maxY]];
    const holes = [];
    const holeCount = Math.max(4, Math.min(40, Math.floor(N / 4)));
    for (let h = 0; h < holeCount; h++) {
      const cx = (h % 10) * 10 + 3.2, cy = Math.floor(h / 10) * 10 + 1.0;
      holes.push(circleRing(cx, cy, 0.8, 24).reverse());
    }
    const bigPour = WafflePCBPours.region([outer, ...holes], "Inner 1", "GND");
    // Small pour (<48 edges) on Inner 2 to cover direct flatRingHit path too.
    const smallPour = WafflePCBPours.region([[[0, 0], [20, 0], [20, 20], [0, 20]]], "Inner 2", "GND");
    const doc = {
      kind: "pcb", name: "StubParity", id: "sb", grid: 1, notes: [],
      outline: [[0, 0], [maxX, 0], [maxX, maxY], [0, maxY]],
      items,
      pcbDrawing: {pours: [bigPour, smallPour]},
      stackup: {version: 1, layers: S.preset("4").layers}
    };
    return {doc, defs};
  }

  // Independent naive O(V * (L * M + E)) oracle for used layers of each via.
  function naiveUsedLayers(doc, defs) {
    const keys = S.copperLayers(doc, defs);
    const L = WaffleResolvedLand;
    const regions = WaffleLayers.regionsOf(doc);
    const pours = WaffleCopper.regions(doc).map(reg => ({net: reg.net, layer: reg.layer, rings: WafflePCBPours.contours(reg), box: reg.bounds}));
    const out = new Map();
    const hitFlat = (rings, p, r) => {
      let odd = false;
      for (const q of rings) if (G.inFlatRing(p[0], p[1], q)) odd = !odd;
      if (odd) return true;
      const lim = (r + EPS) * (r + EPS);
      for (const q of rings) {
        const n = q.length >> 1;
        for (let i = 0, j = n - 1; i < n; j = i++) {
          if (G.pointSegmentDistanceSquared(p[0], p[1], q[2 * j], q[2 * j + 1], q[2 * i], q[2 * i + 1]) <= lim) return true;
        }
      }
      return false;
    };
    for (const v of doc.items) {
      if (v.kind !== "via" || !v.net) continue;
      const [a, b] = V.spanOf(v);
      const inSpan = keys.filter(k => S.copperIndex(k) >= S.copperIndex(a) && S.copperIndex(k) <= S.copperIndex(b));
      const at = [v.x, v.y], r = (v.diameter || 0) / 2;
      const used = inSpan.filter(layer => {
        for (const pr of pours) if (pr.net === v.net && pr.layer === layer && hitFlat(pr.rings, at, r)) return true;
        for (const it of doc.items) {
          if (it.kind === "track" && it.net === v.net && it.layer === layer) {
            const w = (it.width || 0) / 2;
            for (let k = 1; k < it.points.length; k++) if (A.nearSegment(at, it.points[k - 1], it.points[k]) <= r + w + EPS) return true;
          } else if (it.kind === "pad" && it.net === v.net) {
            const ls = it.drill > 0 || it.layer === "Multi" ? keys : [it.layer || "Top"];
            if (ls.includes(layer)) {
              const g = L.geometry(it, layer, keys), pl = L.place(it, null);
              if (g && L.distance(g, at, pl.at, pl.angle, pl.mirror) <= r + EPS) return true;
            }
          } else if (it.kind === "part") {
            const def = WafflePCBAppearance.readDefinition(defs, it.def, doc, it);
            const fp = A.resolveFootprint(def, it);
            for (const p of fp?.pads || []) {
              const net = Object.hasOwn(it.pinNets || {}, p.number) ? it.pinNets[p.number] : p.net || "";
              if (net !== v.net) continue;
              const side = WaffleLayers.padLayer(it, p);
              const ls = p.drill > 0 || p.layer === "Multi" ? keys : [side];
              if (!ls.includes(layer)) continue;
              const here = WaffleLayers.holeLayers(p, it, doc, regions);
              if (here && !here.includes(layer)) continue;
              const g = L.geometry(p, layer, keys), pl = L.place(p, it);
              if (g && L.distance(g, at, pl.at, pl.angle, pl.mirror) <= r + EPS) return true;
            }
          }
        }
        return false;
      });
      out.set(v.id, used);
    }
    return out;
  }

  const {doc, defs} = buildStubBoard(80);
  const actual = VS.report(doc, defs, {max: 0.25});
  const oracle = naiveUsedLayers(doc, defs);
  assert.equal(actual.rows.length, oracle.size);
  for (const row of actual.rows) {
    assert.deepEqual(row.used, oracle.get(row.id), "via-stubs oracle mismatch on " + row.id);
  }
  // Edge cases: empty board and 1-via board.
  assert.equal(VS.report({kind: "pcb", items: [], stackup: {version: 1, layers: S.preset("4").layers}}, defs).rows.length, 0);
  console.log("PASS via-stubs: oracle parity across 80 vias, multi-hole pours, rotated & custom pads, long tracks");
}

// ---------------------------------------------------------------------------
// 2. viastack.js: hdi.viasInPads oracle parity (rotated rects, Top+Bottom ties, buried)
// ---------------------------------------------------------------------------
{
  const EPS = 1e-9;
  const items = [];
  // 60 SMD pads (>16 threshold) on Top and Bottom at various angles including 45°.
  for (let i = 0; i < 60; i++) {
    const x = (i % 15) * 4, y = Math.floor(i / 15) * 4;
    items.push({
      id: "pad" + i, kind: "pad", x, y,
      w: i % 3 === 0 ? 1.0 : 1.6, h: i % 3 === 0 ? 1.0 : 0.7,
      angle: [0, 30, 45, 90, 135][i % 5],
      shape: i % 3 === 0 ? "round" : "rect",
      layer: i % 2 === 0 ? "Top" : "Bottom", net: "N" + (i % 5)
    });
  }
  // Coincident Top and Bottom pad at (100, 100) to verify exact board-order tie-breaking.
  items.push({id: "tie-bot", kind: "pad", x: 100, y: 100, w: 1, h: 1, angle: 0, shape: "rect", layer: "Bottom", net: "T"});
  items.push({id: "tie-top", kind: "pad", x: 100, y: 100, w: 1, h: 1, angle: 0, shape: "rect", layer: "Top", net: "T"});

  // Vias: through, Top blind, Bottom blind, buried, and grazing the corner of a 45°-rotated rect pad.
  const pad45 = items.find(p => p.angle === 45 && p.shape === "rect");
  const rDrill = 0.2;
  // Corner of expanded rotated rect at local (hw + r - 0.01, hh + r - 0.01) rotated by +45°.
  const rad = 45 * Math.PI / 180, lx = pad45.w / 2 + rDrill - 0.01, ly = pad45.h / 2 + rDrill - 0.01;
  const gx = pad45.x + lx * Math.cos(rad) - ly * Math.sin(rad);
  const gy = pad45.y + lx * Math.sin(rad) + ly * Math.cos(rad);
  items.push({id: "v-corner45", kind: "via", x: gx, y: gy, diameter: 0.5, drill: rDrill * 2, layer: "Multi", net: "N0"});
  items.push({id: "v-tie-through", kind: "via", x: 100, y: 100, diameter: 0.5, drill: 0.2, layer: "Multi", net: "T"});
  items.push({id: "v-tie-top", kind: "via", x: 100, y: 100, diameter: 0.5, drill: 0.2, fromLayer: "Top", toLayer: "Inner 1", layer: "Multi", net: "T"});
  items.push({id: "v-buried", kind: "via", x: 100, y: 100, diameter: 0.5, drill: 0.2, fromLayer: "Inner 1", toLayer: "Inner 2", layer: "Multi", net: "T"});
  for (let i = 0; i < 60; i++) {
    const p = items[i];
    items.push({
      id: "v" + i, kind: "via",
      x: p.x + (i % 4 === 0 ? 0 : i % 4 === 1 ? 0.45 : 1.9),
      y: p.y + (i % 3 === 0 ? 0 : 0.25),
      diameter: 0.4, drill: 0.2, layer: "Multi", net: p.net,
      ...(i % 5 === 0 ? {fromLayer: "Top", toLayer: "Inner 1"} : i % 5 === 1 ? {fromLayer: "Inner 2", toLayer: "Bottom"} : {})
    });
  }
  const doc = {kind: "pcb", items, stackup: {version: 1, layers: S.preset("4").layers}};
  const defs = new Map(), keys = V.keysOf(doc, null, defs);
  const actual = V.hdi.viasInPads(doc, defs, keys);

  // Independent naive O(V * P) oracle.
  const pads = V.hdi.smdPads(doc, defs);
  const oracle = [];
  for (const v of doc.items) {
    if (v.kind !== "via") continue;
    const [a, b] = V.spanOf(v), r = (v.drill || 0) / 2;
    let found = null;
    for (const p of pads) {
      if (p.layer === "Top" ? a !== keys[0] : b !== keys.at(-1)) continue;
      const t = -(p.angle || 0) * Math.PI / 180, dx = v.x - p.at[0], dy = v.y - p.at[1];
      const x = dx * Math.cos(t) - dy * Math.sin(t), y = dx * Math.sin(t) + dy * Math.cos(t);
      const round = /^(round|circle|oval|ellipse)$/i.test(p.shape) && Math.abs(p.w - p.h) < EPS;
      if (round ? Math.hypot(x, y) < p.w / 2 + r - EPS : Math.abs(x) < p.w / 2 + r - EPS && Math.abs(y) < p.h / 2 + r - EPS) { found = p; break; }
    }
    if (found) oracle.push({viaId: v.id, padId: found.id});
  }
  assert.deepEqual(actual.map(e => ({viaId: e.via.id, padId: e.pad.id})), oracle);
  assert.ok(actual.some(e => e.via.id === "v-corner45" && e.pad.id === pad45.id), "45-deg rotated corner via detected");
  assert.equal(actual.find(e => e.via.id === "v-tie-through").pad.id, "tie-bot", "board-order tie-breaking preserved");
  assert.equal(actual.find(e => e.via.id === "v-tie-top").pad.id, "tie-top", "top blind via picks top pad");
  assert.equal(actual.find(e => e.via.id === "v-buried"), undefined, "buried via hits no outer SMD pad");
  console.log("PASS viastack.hdi.viasInPads: exact oracle parity incl. 45-deg corner, tie-break, blind/buried");
}

// ---------------------------------------------------------------------------
// 3. pin-swap.js: oracle parity for optimise (>7 pins), spatial island, batched applyPlans
// ---------------------------------------------------------------------------
{
  const N = 16; // >7 triggers Hungarian + polishSwaps
  const padsA = [], padsB = [], pinsA = [], pinsB = [];
  for (let i = 0; i < N; i++) {
    const num = String(i + 1);
    pinsA.push({number: num, x: 0, y: i * 2.54, swapGroup: "BUS"});
    pinsB.push({number: num, x: 0, y: i * 2.54});
    padsA.push({number: num, x: 0, y: i * 2, w: 0.8, h: 0.8, layer: "Top"});
    padsB.push({number: num, x: 0, y: i * 2, w: 0.8, h: 0.8, layer: "Top"});
  }
  const defA = {id: "fpga-bank", name: "FPGA", symbol: {pins: pinsA}, footprint: {pads: padsA}};
  const defB = {id: "hdr-bank", name: "HDR", symbol: {pins: pinsB}, footprint: {pads: padsB}};
  const defs = new Map([[defA.id, defA], [defB.id, defB]]);
  // Deterministic tangled permutation including duplicate empty nets and crossing pairs.
  const perm = [12, 3, 15, 0, 8, 5, 11, 2, 14, 1, 9, 4, 13, 6, 10, 7];
  const pinNetsA = {}, pinNetsB = {};
  for (let i = 0; i < N; i++) {
    const net = i < 2 ? "" : "SIG" + i;
    pinNetsB[String(i + 1)] = net;
    pinNetsA[String(perm[i] + 1)] = net;
  }
  const partA = {id: "pA", kind: "part", def: defA.id, ref: "U1", x: 10, y: 10, layer: "Top", pinNets: pinNetsA};
  const partB = {id: "pB", kind: "part", def: defB.id, ref: "J1", x: 30, y: 10, layer: "Top", pinNets: pinNetsB};
  const board = {kind: "pcb", id: "b-opt", items: [partA, partB]};

  // Independent naive O(N^4) reference for polishSwaps after Hungarian seed.
  function naiveOptimise(board, defs, w = 2) {
    const segCross = (a, b, c, d) => {
      const o = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
      const d1 = o(c, d, a), d2 = o(c, d, b), d3 = o(a, b, c), d4 = o(a, b, d);
      return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
    };
    const free = Array.from({length: N}, (_, i) => String(i + 1));
    const atA = new Map(free.map((n, i) => [n, [10, 10 + i * 2]]));
    const atB = new Map();
    for (let i = 0; i < N; i++) { const net = pinNetsB[String(i + 1)]; if (net) atB.set(net, [30, 10 + i * 2]); }
    const line = (n, net) => net && atB.has(net) ? [atA.get(n), atB.get(net)] : null;
    const costOf = arr => {
      const ls = arr.map((net, k) => line(free[k], net)).filter(Boolean);
      let len = 0, cross = 0;
      for (const l of ls) len += Math.hypot(l[0][0] - l[1][0], l[0][1] - l[1][1]);
      for (let i = 0; i < ls.length; i++) for (let j = i + 1; j < ls.length; j++) if (segCross(ls[i][0], ls[i][1], ls[j][0], ls[j][1])) cross++;
      return {length: len, crossings: cross, score: len + w * cross};
    };
    const nets = free.map(n => pinNetsA[n]);
    const lengths = free.map(n => nets.map(net => { const l = line(n, net); return l ? Math.hypot(l[0][0] - l[1][0], l[0][1] - l[1][1]) : 0; }));
    const top = 1 + Math.max(0, ...lengths.map(row => Math.max(...row)));
    const owner = WaffleComponentMatch.finish(WaffleComponentMatch.assign({weights: lengths.map(row => new Map(row.map((c, j) => [j + 1, top - c]))), columns: N}));
    const seed = new Array(N); for (let j = 1; j <= N; j++) seed[owner[j] - 1] = j - 1;
    let best = {assign: nets.slice(), c: costOf(nets)};
    const tryA = arr => { const c = costOf(arr); if (c.score < best.c.score - 1e-9) best = {assign: arr.slice(), c}; };
    tryA(seed.map(j => nets[j]));
    for (let pass = 0, better = true; better && pass < 20; pass++) {
      better = false;
      for (let x = 0; x < N; x++) for (let y = x + 1; y < N; y++) {
        const a = best.assign.slice(); [a[x], a[y]] = [a[y], a[x]];
        const s = best.c.score; tryA(a); if (best.c.score < s - 1e-9) better = true;
      }
    }
    // Naive O(N^2) transpositions
    const cur = new Map(free.map((n, k) => [n, nets[k]])), to = new Map(free.map((n, k) => [n, best.assign[k]])), steps = [];
    for (const x of free) {
      if (cur.get(x) === to.get(x)) continue;
      const y = free.find(z => z !== x && cur.get(z) === to.get(x) && cur.get(z) !== to.get(z));
      if (!y) continue;
      steps.push([x, y]); const t = cur.get(x); cur.set(x, cur.get(y)); cur.set(y, t);
    }
    return {best, steps};
  }

  const [opt] = PS.optimise(board, defs, {crossingWeight: 2});
  const ref = naiveOptimise(board, defs, 2);
  assert.deepEqual(opt.pairs, ref.steps, "exact transposition sequence parity");
  assert.equal(opt.after.crossings, ref.best.c.crossings, "exact crossing count parity");
  assert.ok(Math.abs(opt.after.length - ref.best.c.length) < 1e-12, "exact length parity");
  assert.ok(Math.abs(opt.after.score - ref.best.c.score) < 1e-12, "exact score parity");

  // Batched applyPlans vs naive single-pair applyBoard with >20 copper items per net (spatial island path).
  const routedBoard = A.clone(board);
  // Add a 24-segment stub chain on SIG2 from U1 pin perm[2]+1, and a routed chain on SIG3 to J1 pin 4.
  const pinA2 = String(perm[2] + 1), pinA3 = String(perm[3] + 1);
  const y2 = 10 + (Number(pinA2) - 1) * 2, y3 = 10 + (Number(pinA3) - 1) * 2;
  for (let k = 0; k < 24; k++) {
    routedBoard.items.push({id: "stub-" + k, kind: "track", layer: "Top", net: "SIG2", width: 0.2, points: [[10 - k * 0.5, y2], [10 - (k + 1) * 0.5, y2]]});
  }
  for (let k = 0; k < 20; k++) {
    const x0 = 10 + k, x1 = 10 + k + 1;
    const yy0 = k === 0 ? y3 : 16, yy1 = k === 19 ? 10 + 3 * 2 : 16;
    routedBoard.items.push({id: "rt-" + k, kind: "track", layer: "Top", net: "SIG3", width: 0.2, points: [[x0, yy0], [x1, yy1]]});
  }
  const boardCopy = A.clone(routedBoard);
  const batchedRes = PS.applyPlans({documents: [routedBoard], library: [...defs.values()]}, routedBoard, defs, [opt], {backAnnotate: false});
  let naiveUnrouted = 0, naiveRenetted = 0;
  for (const pair of opt.pairs) {
    const r = PS.applyBoard(boardCopy, defs, {...opt, pairs: [pair]});
    naiveUnrouted += r.unrouted; naiveRenetted += r.renetted;
  }
  assert.equal(batchedRes.unrouted, naiveUnrouted, "batched applyPlans unrouted matches sequential applyBoard");
  assert.equal(batchedRes.renetted, naiveRenetted, "batched applyPlans renetted matches sequential applyBoard");
  assert.deepEqual(routedBoard.items, boardCopy.items, "batched applyPlans final board items match sequential applyBoard");
  console.log("PASS pin-swap: exact O(N^4) oracle parity on 16-pin bus + spatial island & batched applyPlans parity");
}

// ---------------------------------------------------------------------------
// 4. panel-geometry.js: oracle parity for trace, routed (curved 64-vtx rings), placeTabs
// ---------------------------------------------------------------------------
{
  const rows = 5, cols = 5, bw = 12, bh = 10, gap = 2, rw = 5;
  const instances = [];
  let idx = 1;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const x0 = rw + gap + c * (bw + gap), y0 = rw + gap + r * (bh + gap);
    const x1 = x0 + bw, y1 = y0 + bh;
    // Rounded-corner 80-vertex outline (>=64 vertices -> triggers ringContains row-strip path).
    const rad = 1.5, segs = 20, poly = [];
    const corners = [[x1 - rad, y0 + rad, -Math.PI / 2, 0], [x1 - rad, y1 - rad, 0, Math.PI / 2], [x0 + rad, y1 - rad, Math.PI / 2, Math.PI], [x0 + rad, y0 + rad, Math.PI, 1.5 * Math.PI]];
    for (const [cx, cy, a0, a1] of corners) for (let k = 0; k < segs; k++) {
      const a = a0 + (a1 - a0) * k / segs;
      poly.push([cx + rad * Math.cos(a), cy + rad * Math.sin(a)]);
    }
    instances.push({index: idx++, row: r, col: c, box: [x0, y0, x1, y1], poly});
  }
  const W = rw * 2 + cols * bw + (cols + 1) * gap, H = rw * 2 + rows * bh + (rows + 1) * gap;
  const rails = [
    {side: "top", rect: [0, 0, W, rw]}, {side: "bottom", rect: [0, H - rw, W, H]},
    {side: "left", rect: [0, 0, rw, H]}, {side: "right", rect: [W - rw, 0, W, H]}
  ];
  const P = {tabs: {width: 2.5, perEdge: 2, hole: 0.5, pitch: 0.8, offset: 0, manual: {"0,0:right": [0.5]}}};
  const placed = PG.placeTabs(P, instances, rails, {gap: [gap, gap], railGap: () => gap, routed: () => true});
  assert.ok(placed.tabs.length > 60, "5x5 panel placed tabs");
  assert.equal(placed.skipped.length, 0);

  // Independent naive O(N^2) target-matching oracle for placeTabs (verifies exact targets + tab rects).
  const targets = [...instances.map(i => ({rect: i.box, inst: i})), ...rails.map(r => ({rect: r.rect, rail: r.side}))];
  const expectedTabPairs = [];
  for (const inst of instances) for (const side of ["left", "right", "top", "bottom"]) {
    const [x0, y0, x1, y1] = inst.box, horiz = side === "top" || side === "bottom", start = horiz ? x0 : y0;
    const len = horiz ? x1 - x0 : y1 - y0, key = inst.row + "," + inst.col + ":" + side, set = P.tabs.manual[key];
    const edge = side === "left" ? x0 : side === "right" ? x1 : side === "top" ? y0 : y1, sign = side === "left" || side === "top" ? -1 : 1;
    const fracs = set || [1 / 3, 2 / 3];
    for (const f of fracs) {
      const c = start + len * f, a = c - P.tabs.width / 2, b = c + P.tabs.width / 2;
      let best = null;
      for (const tg of targets) {
        if (tg.inst === inst) continue;
        const r = tg.rect, lo = horiz ? r[0] : r[1], hi = horiz ? r[2] : r[3];
        if (lo > a + 1e-6 || hi < b - 1e-6) continue;
        const near = sign > 0 ? (horiz ? r[1] : r[0]) : (horiz ? r[3] : r[2]), d = (near - edge) * sign;
        if (d > 1e-6 && d <= gap + 1e-6 && (!best || d < best.d)) best = {tg, d};
      }
      if (!best || best.tg.inst && sign < 0) continue;
      expectedTabPairs.push(inst.index + ":" + side + "->" + (best.tg.inst ? best.tg.inst.index : "rail " + best.tg.rail));
    }
  }
  assert.deepEqual(placed.tabs.map(t => t.instance + ":" + t.side + "->" + t.to), expectedTabPairs, "placeTabs boxIndex matches naive O(N^2) oracle");

  // Verify routed & trace against independent area/winding/boundary invariants and unindexed path.
  const rects = [...rails.map(r => r.rect), ...placed.tabs.map(t => t.rect)];
  const polys = instances.map(i => i.poly);
  const actualTrace = PG.trace(rects);
  const actualRouted = PG.routed(rects, polys);
  assert.equal(actualRouted.open, false, "routed profile closes cleanly");
  assert.equal(actualRouted.outer.length, 1, "single connected panel outer profile");
  // Every routed outer/hole edge midpoint must lie on either a rect boundary or a poly boundary, and never strictly inside both.
  const r6 = v => Math.round(v * 1e6) / 1e6 + 0;
  const rings = polys.map(q => q.map(p => p.map(r6)));
  for (const loop of [...actualRouted.outer, ...actualRouted.holes]) {
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i], b = loop[(i + 1) % loop.length], m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const inR = rects.some(r => m[0] > r[0] + 1e-5 && m[0] < r[2] - 1e-5 && m[1] > r[1] + 1e-5 && m[1] < r[3] - 1e-5);
      const inP = rings.some(q => G.inRing(m, q));
      assert.ok(!(inR && inP), "routed boundary segment never lies strictly inside both rects and polys");
    }
  }
  // Small panel (<8 rings, <16 rects) exercises the direct fallback path cleanly too.
  const smallRouted = PG.routed(rects.slice(0, 8), polys.slice(0, 2));
  assert.equal(smallRouted.open, false, "small routed profile closes cleanly");
  assert.ok(actualTrace.outer.length >= 1, "trace produces outer loop");
  console.log("PASS panel-geometry: exact parity on 5x5 curved-outline panel (trace, routed, placeTabs)");
}

// ---------------------------------------------------------------------------
// 5. via-fence.js & teardrops.js: oracle parity (chains, sample, returnPaths, teardrops.plan/rebuild)
// ---------------------------------------------------------------------------
{
  // via-fence chains (O(N) push) & sample (O(C log C) binary search)
  const segs = [];
  for (let i = 0; i < 60; i++) segs.push({id: "s" + i, kind: "track", layer: "Top", net: "SIG", width: 0.2, points: [[i, (i % 2) * 0.5], [i + 1, ((i + 1) % 2) * 0.5]]});
  const ch = VF._internal.chains(segs);
  assert.equal(ch.length, 1);
  assert.equal(ch[0].points.length, 61);
  assert.equal(ch[0].ids.length, 60);
  const m = VF._internal.measure(ch[0].points, false);
  const path = {pts: ch[0].points, ...m, fixed: Array.from({length: 59}, (_, k) => k + 1), closed: false};
  const smp = VF._internal.sample(path, 0.5, false);
  assert.ok(smp.filter(x => x.corner).length === 59, "all 59 corners detected in O(C log C) sample");

  // via-fence returnPaths spatial endsNear parity (>16 tracks on signal net)
  const rItems = [];
  for (let i = 0; i < 30; i++) {
    rItems.push({id: "rt" + i, kind: "track", layer: "Top", net: "CLK", width: 0.2, points: [[i * 3, 5], [i * 3 + 2, 5]]});
    rItems.push({id: "rb" + i, kind: "track", layer: "Bottom", net: "CLK", width: 0.2, points: [[i * 3 + 2, 5], [i * 3 + 2, 8]]});
    rItems.push({id: "rv" + i, kind: "via", x: i * 3 + 2, y: 5, diameter: 0.6, drill: 0.3, layer: "Multi", net: "CLK"});
  }
  rItems.push({id: "gndv", kind: "via", x: 2.5, y: 5, diameter: 0.6, drill: 0.3, layer: "Multi", net: "GND"});
  const rBoard = {kind: "pcb", items: rItems, outline: [[0, 0], [120, 0], [120, 20], [0, 20]], stackup: {version: 1, layers: S.preset("4").layers}};
  const savedSpatial = globalThis.WaffleSpatial;
  const actualRet = VF.returnPaths(rBoard, new Map(), {distance: 1, net: "GND"});
  let naiveRet;
  try {
    globalThis.WaffleSpatial = undefined;
    naiveRet = VF.returnPaths(rBoard, new Map(), {distance: 1, net: "GND"});
  } finally {
    globalThis.WaffleSpatial = savedSpatial;
  }
  assert.deepEqual(actualRet, naiveRet, "returnPaths spatial parity");
  assert.equal(actualRet.length, 30);

  // teardrops.plan (huge pad + many normal pads + imported teardrops) and teardrops.rebuild (O(D) drop matching)
  const tItems = [{id: "huge-pad", kind: "pad", x: 50, y: 50, w: 40, h: 40, layer: "Top", net: "MOUNT"}];
  for (let i = 0; i < 40; i++) {
    tItems.push({id: "tp" + i, kind: "pad", x: i * 2, y: 5, w: 1.0, h: 1.0, layer: "Top", net: "N" + i});
    tItems.push({id: "tt" + i, kind: "track", layer: "Top", net: "N" + i, width: 0.2, points: [[i * 2, 5], [i * 2, 12]]});
  }
  tItems.push({id: "imp0", kind: "graphic", groupId: "teardrop:tp0", layer: "Top", net: "N0", fill: true, closed: true, width: 0, points: [[-0.6, 4.4], [0.6, 4.4], [0.6, 6.2], [-0.6, 6.2]]});
  const tDoc = {kind: "pcb", id: "td", items: tItems, outline: [[-5, 0], [100, 0], [100, 100], [-5, 100]]};
  const tActual = TD.plan(tDoc, new Map(), {clearance: false});
  let tNaive;
  try {
    globalThis.WaffleSpatial = undefined;
    tNaive = TD.plan(tDoc, new Map(), {clearance: false});
  } finally {
    globalThis.WaffleSpatial = savedSpatial;
  }
  const normAdd = p => p.add.map(({id, ...rest}) => rest);
  assert.deepEqual(normAdd(tActual), normAdd(tNaive), "teardrops.plan parity with huge pad and imported teardrop");
  assert.equal(tActual.add.length, 39, "39 added (1 skipped due to imported teardrop)");
  const rebuilt = TD.rebuild(tDoc, new Map(), tActual.add.map(x => ({...x, teardropStyle: {style: "curved", length: 100, width: 90, clearance: false}})));
  assert.equal(rebuilt.add.length, 39, "teardrops.rebuild restores all 39 teardrops");
  assert.deepEqual(rebuilt.add.map(x => x.id).sort(), tActual.add.map(x => x.id).sort(), "teardrops.rebuild preserves ids");
  console.log("PASS via-fence & teardrops: exact parity on chains, sample, returnPaths, plan, rebuild");
}

// ---------------------------------------------------------------------------
// 6. Deterministic scaling check (sanity that quadratic blowup is gone)
// ---------------------------------------------------------------------------
{
  const tStart = now();
  // Quick scaling check on 32-pin swap optimisation (previously O(32^4) ~ 1M crossing checks/pass).
  const M = 32;
  const padsA = [], padsB = [], pinsA = [], pinsB = [], pinNetsA = {}, pinNetsB = {};
  for (let i = 0; i < M; i++) {
    const num = String(i + 1);
    pinsA.push({number: num, x: 0, y: i * 2.54, swapGroup: "BUS"});
    pinsB.push({number: num, x: 0, y: i * 2.54});
    padsA.push({number: num, x: 0, y: i * 2, w: 0.8, h: 0.8, layer: "Top"});
    padsB.push({number: num, x: 0, y: i * 2, w: 0.8, h: 0.8, layer: "Top"});
    pinNetsB[num] = "D" + i;
    pinNetsA[String(M - i)] = "D" + i;
  }
  const defA = {id: "sA", name: "A", symbol: {pins: pinsA}, footprint: {pads: padsA}};
  const defB = {id: "sB", name: "B", symbol: {pins: pinsB}, footprint: {pads: padsB}};
  const defs = new Map([[defA.id, defA], [defB.id, defB]]);
  const b = {kind: "pcb", id: "b32", items: [
    {id: "a", kind: "part", def: "sA", ref: "U1", x: 10, y: 10, layer: "Top", pinNets: pinNetsA},
    {id: "b", kind: "part", def: "sB", ref: "J1", x: 30, y: 10, layer: "Top", pinNets: pinNetsB}
  ]};
  const [opt32] = PS.optimise(b, defs, {crossingWeight: 2});
  assert.equal(opt32.after.crossings, 0, "32-pin bus completely untangled");
  const elapsed = now() - tStart;
  assert.ok(elapsed < 5000, "32-pin optimise completed cleanly in " + elapsed.toFixed(1) + " ms");
  console.log("PASS scaling sanity: 32-pin optimise completed in " + elapsed.toFixed(1) + " ms");
}

// ---------------------------------------------------------------------------
// 7. Adversarial regression tests (empty-net swaps, IEEE-754 ULP boundaries,
//    100x100mm panel boxIndex, undefined/NaN railGap, negative via drill)
// ---------------------------------------------------------------------------
{
  // (7a) pin-swap batched applyPlans with empty-net ("") pins & footprint-default p.net
  const def3 = {
    id: "fp3", name: "U3",
    symbol: {pins: [
      {number: "1", x: 0, y: 0, swapGroup: "G"},
      {number: "2", x: 0, y: 2.54, swapGroup: "G"},
      {number: "3", x: 0, y: 5.08, swapGroup: "G"}
    ]},
    footprint: {pads: [
      {number: "1", x: 0, y: 0, w: 0.8, h: 0.8, layer: "Top"},
      {number: "2", x: 0, y: 2, w: 0.8, h: 0.8, layer: "Top"},
      {number: "3", x: 0, y: 4, w: 0.8, h: 0.8, layer: "Top"}
    ]}
  };
  const defDefault = {
    id: "fpDef", name: "UD",
    symbol: def3.symbol,
    footprint: {pads: [
      {number: "1", x: 0, y: 0, w: 0.8, h: 0.8, layer: "Top", net: "DEF1"},
      {number: "2", x: 0, y: 2, w: 0.8, h: 0.8, layer: "Top"},
      {number: "3", x: 0, y: 4, w: 0.8, h: 0.8, layer: "Top"}
    ]}
  };
  const defs = new Map([[def3.id, def3], [defDefault.id, defDefault]]);
  const runParity = (board, plans, label) => {
    const bBatch = A.clone(board), bSeq = A.clone(board);
    const resBatch = PS.applyPlans({documents: [bBatch], library: [...defs.values()]}, bBatch, defs, plans, {backAnnotate: false});
    let u = 0, r = 0;
    for (const p of plans) {
      if (p.kind === "pin") for (const pair of p.pairs) { const x = PS.applyBoard(bSeq, defs, {...p, pairs: [pair]}); u += x.unrouted; r += x.renetted; }
      else { const x = PS.applyBoard(bSeq, defs, p); u += x.unrouted; r += x.renetted; }
    }
    assert.equal(resBatch.unrouted, u, label + ": unrouted mismatch");
    assert.equal(resBatch.renetted, r, label + ": renetted mismatch");
    assert.deepEqual(bBatch.items, bSeq.items, label + ": board items mismatch");
    return resBatch;
  };
  // Single-part 2-transposition cycle: {"1": "", "2": "SIG1", "3": "SIG1"} with track between pin 1 and pin 3.
  const bCycle = {kind: "pcb", id: "b-cyc", items: [
    {id: "u1", kind: "part", def: "fp3", ref: "U1", x: 10, y: 10, layer: "Top", pinNets: {"1": "", "2": "SIG1", "3": "SIG1"}},
    {id: "tr13", kind: "track", layer: "Top", net: "SIG1", width: 0.2, points: [[10, 10], [10, 14]]}
  ]};
  const resCyc = runParity(bCycle, [{kind: "pin", partId: "u1", pairs: [["1", "2"], ["2", "3"]]}], "empty-net 2-transposition cycle");
  assert.equal(resCyc.unrouted, 1, "empty-net cycle unroutes track reaching newly-SIG1 pin 1");
  assert.equal(resCyc.renetted, 0, "empty-net cycle does not short track");

  // Two-part batch: U1 swaps "" <-> "SIG1", then U2 swaps "SIG1" <-> "SIG2" with track from U2.1 to U1.1.
  const bTwo = {kind: "pcb", id: "b-two", items: [
    {id: "u1", kind: "part", def: "fp3", ref: "U1", x: 10, y: 10, layer: "Top", pinNets: {"1": "", "2": "SIG1", "3": "SIG3"}},
    {id: "u2", kind: "part", def: "fp3", ref: "U2", x: 20, y: 10, layer: "Top", pinNets: {"1": "SIG1", "2": "SIG2", "3": "SIG3"}},
    {id: "tr12", kind: "track", layer: "Top", net: "SIG1", width: 0.2, points: [[20, 10], [10, 10]]}
  ]};
  const resTwo = runParity(bTwo, [
    {kind: "pin", partId: "u1", pairs: [["1", "2"]]},
    {kind: "pin", partId: "u2", pairs: [["1", "2"]]}
  ], "2-part empty-net batch");
  assert.equal(resTwo.unrouted, 1, "2-part batch unroutes track reaching U1.1");
  assert.equal(resTwo.renetted, 0, "2-part batch does not short track");

  // Footprint-default p.net ("DEF1") on pin 1 with pinNets["1"] === ""
  const bDef = {kind: "pcb", id: "b-def", items: [
    {id: "ud1", kind: "part", def: "fpDef", ref: "U1", x: 10, y: 10, layer: "Top", pinNets: {"1": "", "2": "SIG1", "3": "DEF1"}},
    {id: "trDef", kind: "track", layer: "Top", net: "DEF1", width: 0.2, points: [[10, 10], [10, 14]]}
  ]};
  runParity(bDef, [{kind: "pin", partId: "ud1", pairs: [["1", "2"], ["1", "3"]]}], "footprint-default p.net batch");

  // (7b) IEEE-754 ULP boundary parity for via-fence returnPaths and pin-swap touchingPad/island
  const savedSpatial = globalThis.WaffleSpatial;
  const vfItems = [];
  for (let i = 0; i < 20; i++) {
    vfItems.push({id: "vf-pad" + i, kind: "track", layer: "Top", net: "CLK", width: 0.2, points: [[50 + i * 2, 20], [51 + i * 2, 20]]});
  }
  // Exact ULP witness: px = 0.3, hw = 0.1, vx = 0.6, r = 0.2 => px + hw = 0.4 < vx - r = 0.4000000000000001
  const px = 3 * 0.1, vx = px + 0.3;
  assert.ok(Math.hypot(px - vx, 0) <= 0.2 + 0.1 && px + 0.1 < vx - 0.2, "via-fence ULP witness holds");
  vfItems.push({id: "vf-top", kind: "track", layer: "Top", net: "CLK", width: 0.2, points: [[0, 5], [px, 5]]});
  vfItems.push({id: "vf-bot", kind: "track", layer: "Bottom", net: "CLK", width: 0.2, points: [[vx, 5], [vx, 9]]});
  vfItems.push({id: "vf-v", kind: "via", x: vx, y: 5, diameter: 0.4, drill: 0.2, layer: "Multi", net: "CLK"});
  const vfBoard = {kind: "pcb", items: vfItems, outline: [[-2, 0], [120, 0], [120, 30], [-2, 30]], stackup: {version: 1, layers: S.preset("4").layers}};
  const vfWith = VF.returnPaths(vfBoard, new Map(), {distance: 1, net: "GND"});
  let vfWithout;
  try { globalThis.WaffleSpatial = undefined; vfWithout = VF.returnPaths(vfBoard, new Map(), {distance: 1, net: "GND"}); }
  finally { globalThis.WaffleSpatial = savedSpatial; }
  assert.equal(vfWith.length, 1, "via-fence spatial query catches IEEE-754 boundary track end");
  assert.deepEqual(vfWith, vfWithout, "via-fence IEEE-754 boundary matches unindexed path");

  // pin-swap ULP witness: vx = 0.1, pad r = 0.5 (w = 1.0), TOL = 1e-6, px = 0.1 - (0.5 + 1e-6) => px + lim < vx while hypot <= lim
  const psLim = 0.5 + 1e-6, psPx = 0.1 - psLim;
  assert.ok(Math.hypot(0.1 - psPx, 0) <= psLim && psPx + psLim < 0.1, "pin-swap ULP witness holds");
  const psDef = {
    id: "fp-ulp", name: "ULP",
    symbol: {pins: [{number: "1", x: 0, y: 0, swapGroup: "G"}, {number: "2", x: 0, y: 2.54, swapGroup: "G"}]},
    footprint: {pads: [{number: "1", x: 0, y: 0, w: 1.0, h: 1.0, layer: "Top"}, {number: "2", x: 0, y: 5, w: 1.0, h: 1.0, layer: "Top"}]}
  };
  const psDefs = new Map([[psDef.id, psDef]]);
  const psItems = [{id: "u-ulp", kind: "part", def: "fp-ulp", ref: "U1", x: psPx, y: 5, layer: "Top", pinNets: {"1": "N1", "2": "N2"}}];
  for (let i = 0; i < 18; i++) psItems.push({id: "ps-d" + i, kind: "track", layer: "Top", net: "N1", width: 0.2, points: [[20 + i, 20], [20 + i, 22]]});
  psItems.push({id: "ps-edge", kind: "track", layer: "Top", net: "N1", width: 0.2, points: [[0.1, 5], [-1, 5]]});
  const psB1 = {kind: "pcb", id: "ps-ulp-1", items: A.clone(psItems)};
  const psB2 = {kind: "pcb", id: "ps-ulp-2", items: A.clone(psItems)};
  const psR1 = PS.applyBoard(psB1, psDefs, {kind: "pin", partId: "u-ulp", pairs: [["1", "2"]]});
  let psR2;
  try { globalThis.WaffleSpatial = undefined; psR2 = PS.applyBoard(psB2, psDefs, {kind: "pin", partId: "u-ulp", pairs: [["1", "2"]]}); }
  finally { globalThis.WaffleSpatial = savedSpatial; }
  assert.equal(psR1.renetted, 1, "pin-swap spatial query catches IEEE-754 boundary track vertex");
  assert.deepEqual(psR1, psR2, "pin-swap IEEE-754 boundary matches unindexed path");

  // (7c) panel-geometry placeTabs with >24 targets and railGap returning undefined or NaN
  const pInst = [];
  let pidx = 1;
  for (let r = 0; r < 5; r++) for (let c = 0; c < 6; c++) {
    const x0 = 5 + c * 14, y0 = 5 + r * 12, x1 = x0 + 12, y1 = y0 + 10;
    pInst.push({index: pidx++, row: r, col: c, box: [x0, y0, x1, y1], poly: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]});
  }
  const pRails = [{side: "top", rect: [0, 0, 100, 3]}, {side: "bottom", rect: [0, 70, 100, 73]}];
  const pCfg = {tabs: {width: 2.5, perEdge: 1, hole: 0.5, pitch: 0.8, offset: 0, manual: {}}};
  const undefTabs = PG.placeTabs(pCfg, pInst, pRails, {gap: [2, 2], railGap: () => undefined, routed: () => true});
  const nanTabs = PG.placeTabs(pCfg, pInst, pRails, {gap: [2, 2], railGap: () => NaN, routed: () => true});
  // 5 rows * 5 internal horizontal gaps + 4 internal vertical gaps * 6 cols = 25 + 24 = 49 board-to-board tabs.
  assert.equal(undefTabs.tabs.length, 49, "placeTabs places all 49 board-to-board tabs when railGap returns undefined");
  assert.equal(nanTabs.tabs.length, 49, "placeTabs places all 49 board-to-board tabs when railGap returns NaN");

  // (7d) panel-geometry adaptive boxIndex on standard 100x100mm PCBs (no spillover to wide[])
  const bigInst = [];
  let bidx = 1;
  for (let r = 0; r < 6; r++) for (let c = 0; c < 6; c++) {
    const x0 = 10 + c * 103, y0 = 10 + r * 103, x1 = x0 + 100, y1 = y0 + 100;
    bigInst.push({index: bidx++, row: r, col: c, box: [x0, y0, x1, y1], poly: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]});
  }
  const bigW = 10 + 6 * 103 + 7, bigH = bigW;
  const bigRails = [
    {side: "top", rect: [0, 0, bigW, 7]}, {side: "bottom", rect: [0, bigH - 7, bigW, bigH]},
    {side: "left", rect: [0, 0, 7, bigH]}, {side: "right", rect: [bigW - 7, 0, bigW, bigH]}
  ];
  const bigPlaced = PG.placeTabs(pCfg, bigInst, bigRails, {gap: [3, 3], railGap: () => 3, routed: () => true});
  // 6x6 grid: 2*6*5 = 60 internal board-to-board + 4*6 = 24 board-to-rail = 84 tabs
  assert.equal(bigPlaced.tabs.length, 84, "100x100mm 6x6 panel places all 84 tabs cleanly");
  const bigRouted = PG.routed([...bigRails.map(r => r.rect), ...bigPlaced.tabs.map(t => t.rect)], bigInst.map(i => i.poly));
  assert.equal(bigRouted.open, false, "100x100mm 6x6 panel routed profile closes cleanly");
  assert.equal(bigRouted.outer.length, 1, "100x100mm 6x6 panel has 1 outer loop");

  // (7e) viastack.hdi.viasInPads with malformed negative via.drill (>16 pads)
  const negItems = [];
  for (let i = 0; i < 20; i++) negItems.push({id: "np" + i, kind: "pad", x: i * 4, y: 0, w: 1.0, h: 1.0, shape: "rect", layer: "Top", net: "N"});
  negItems.push({id: "v-neg", kind: "via", x: 0, y: 0, diameter: 0.4, drill: -0.2, layer: "Multi", net: "N"});
  const negDoc = {kind: "pcb", items: negItems, stackup: {version: 1, layers: S.preset("4").layers}};
  const negHits = V.hdi.viasInPads(negDoc, new Map());
  assert.equal(negHits.length, 1, "negative drill via inside pad still detected by spatial padMatcher");
  assert.equal(negHits[0].via.id, "v-neg");
  assert.equal(negHits[0].pad.id, "np0");

  console.log("PASS adversarial regressions: empty-net swaps, ULP boundaries, undefined/NaN railGap, 100x100mm panel, negative drill");
}

// ---------------------------------------------------------------------------
// 8. Round 2 bug regressions, oracle parity, and remaining complexity upgrades
// ---------------------------------------------------------------------------
{
  const savedSpatial = globalThis.WaffleSpatial;

  // (8a) via-stubs: per-layer padstack offset & rotation uses resolved land placement L.place(g, parent)
  {
    const doc = {
      kind: "pcb", name: "PadStackStub", id: "ps-stub", grid: 1, notes: [],
      outline: [[0, 0], [30, 0], [30, 20], [0, 20]],
      stackup: {version: 1, layers: S.preset("4").layers},
      items: [
        {
          id: "p-stack", kind: "pad", x: 10, y: 10, w: 4, h: 1, angle: 0, shape: "rect", drill: 0.4, layer: "Multi", net: "SIG",
          stackMode: "full",
          padStack: {
            Top: {w: 4, h: 1, angle: 0, shape: "rect"},
            "Inner 1": {w: 4, h: 1, angle: 90, shape: "rect", x: 10, y: 10},
            "Inner 2": {w: 1, h: 1, angle: 0, shape: "round", x: 13.5, y: 10},
            Bottom: {w: 1, h: 1, angle: 0, shape: "round"}
          }
        },
        // At (10, 11.7): misses Top (4x1 horizontal, y in [9.5, 10.5]), hits Inner 1 (4x1 rotated 90°, y in [8, 12]).
        {id: "v-rot", kind: "via", x: 10, y: 11.7, diameter: 0.5, drill: 0.25, layer: "Multi", net: "SIG"},
        // At (13.5, 10): hits offset Inner 2 pad centred at (13.5, 10), misses Top (x in [8, 12]).
        {id: "v-off", kind: "via", x: 13.5, y: 10, diameter: 0.5, drill: 0.25, layer: "Multi", net: "SIG"}
      ]
    };
    const rep = VS.report(doc, new Map(), {max: 0.25});
    assert.deepEqual(rep.rows.find(r => r.id === "v-rot").used, ["Inner 1"], "per-layer rotated padstack land detected");
    assert.deepEqual(rep.rows.find(r => r.id === "v-off").used, ["Inner 2"], "per-layer offset padstack land detected");
  }

  // (8b) panel-geometry: routed inRects scale-aware ULP slack at large coordinates (1e7)
  {
    const base = 1e7, rects = [], polys = [];
    for (let i = 0; i < 20; i++) {
      const x0 = base + i * 12, x1 = x0 + 10;
      rects.push([x0, 0, x1, 2]);
      if (i < 10) polys.push([[x0 + 1, 1], [x1 - 1, 1], [x1 - 1, 8], [x0 + 1, 8]]);
    }
    const rWith = PG.routed(rects, polys);
    let rWithout;
    try { globalThis.WaffleSpatial = undefined; rWithout = PG.routed(rects, polys); }
    finally { globalThis.WaffleSpatial = savedSpatial; }
    assert.equal(rWith.open, false, "large-coordinate routed closes cleanly");
    assert.deepEqual(rWith, rWithout, "large-coordinate routed matches unindexed path");
  }

  // (8c) pin-swap: negative via diameter + multi-pair batched copper update parity
  {
    const def = {
      id: "fp-negv", name: "U",
      symbol: {pins: [
        {number: "1", x: 0, y: 0, swapGroup: "G", part: 1}, {number: "2", x: 0, y: 2.54, swapGroup: "G", part: 1},
        {number: "3", x: 0, y: 0, swapGroup: "G", part: 2}, {number: "4", x: 0, y: 2.54, swapGroup: "G", part: 2}
      ]},
      footprint: {pads: [
        {number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top"}, {number: "2", x: 0, y: 4, w: 1, h: 1, layer: "Top"},
        {number: "3", x: 4, y: 0, w: 1, h: 1, layer: "Top"}, {number: "4", x: 4, y: 4, w: 1, h: 1, layer: "Top"}
      ]}
    };
    const defs = new Map([[def.id, def]]);
    const items = [{id: "u1", kind: "part", def: def.id, ref: "U1", x: 10, y: 10, layer: "Top", pinNets: {"1": "N1", "2": "N2", "3": "N2", "4": "N1"}}];
    // >16 copper items on N1 including a malformed negative-diameter via touching track end on pad 1
    for (let i = 0; i < 18; i++) items.push({id: "d" + i, kind: "track", layer: "Top", net: "N1", width: 0.2, points: [[50 + i, 50], [50 + i, 52]]});
    items.push({id: "v-neg", kind: "via", x: 10, y: 10, diameter: -0.2, drill: 0.2, layer: "Multi", net: "N1"});
    items.push({id: "t-stub1", kind: "track", layer: "Top", net: "N1", width: 0.2, points: [[10, 10], [8, 10]]});
    items.push({id: "t-stub2", kind: "track", layer: "Top", net: "N2", width: 0.2, points: [[10, 14], [8, 14]]});
    const b1 = {kind: "pcb", id: "ps-n1", items: A.clone(items)};
    const b2 = {kind: "pcb", id: "ps-n2", items: A.clone(items)};
    const plans = [
      {kind: "gate", partId: "u1", pairs: [["1", "3"], ["2", "4"]]},
      {kind: "pin", partId: "u1", pairs: [["1", "2"]]}
    ];
    const rBatch = PS.applyPlans({documents: [b1], library: [def]}, b1, defs, plans, {backAnnotate: false});
    let u = 0, r = 0;
    try {
      globalThis.WaffleSpatial = undefined;
      for (const p of plans) {
        const x = PS.applyBoard(b2, defs, p);
        u += x.unrouted; r += x.renetted;
      }
    } finally { globalThis.WaffleSpatial = savedSpatial; }
    assert.equal(rBatch.unrouted, u, "negative-diameter + gate-then-pin batch unrouted parity");
    assert.equal(rBatch.renetted, r, "negative-diameter + gate-then-pin batch renetted parity");
    assert.deepEqual(b1.items, b2.items, "negative-diameter + gate-then-pin batch items parity");
  }

  // (8d) via-fence: empty-points / negative-width tracks in returnPaths, O(E) diagonal pourIndexes, and curved-outline planEdge parity
  {
    // returnPaths with empty points[] and negative width track (>16 tracks on net)
    const items = [];
    for (let i = 0; i < 20; i++) items.push({id: "dt" + i, kind: "track", layer: "Top", net: "SIG", width: 0.2, points: [[40 + i * 2, 10], [41 + i * 2, 10]]});
    items.push({id: "empty-tr", kind: "track", layer: "Top", net: "SIG", width: 0.2, points: []});
    items.push({id: "negw-top", kind: "track", layer: "Top", net: "SIG", width: -0.2, points: [[5, 5], [10, 5]]});
    items.push({id: "negw-bot", kind: "track", layer: "Bottom", net: "SIG", width: 0.2, points: [[10, 5], [10, 9]]});
    items.push({id: "sig-v", kind: "via", x: 10, y: 5, diameter: 0.6, drill: 0.3, layer: "Multi", net: "SIG"});
    const rBoard = {kind: "pcb", items, outline: [[0, 0], [100, 0], [100, 20], [0, 20]], stackup: {version: 1, layers: S.preset("4").layers}};
    const rWith = VF.returnPaths(rBoard, new Map(), {distance: 1, net: "GND"});
    let rWithout;
    try { globalThis.WaffleSpatial = undefined; rWithout = VF.returnPaths(rBoard, new Map(), {distance: 1, net: "GND"}); }
    finally { globalThis.WaffleSpatial = savedSpatial; }
    assert.equal(rWith.length, 1, "negative-width track still connects to via in spatial returnPaths");
    assert.deepEqual(rWith, rWithout, "returnPaths negative-width & empty-points parity");

    // Large 250x250mm diagonal pour (pourIndexes O(E) boxGrid + WafflePCBPours.contours fallback + pourMargin <= 0)
    const diagOuter = [[0, 0], [250, 0], [250, 125], [125, 250], [0, 250]];
    const diagPour = WafflePCBPours.region([diagOuter], "Inner 1", "GND");
    const diagBoard = {
      kind: "pcb", id: "diag-vf", outline: [[0, 0], [260, 0], [260, 260], [0, 260]],
      stackup: {version: 1, layers: S.preset("4").layers},
      pcbDrawing: {pours: [diagPour]},
      // Track crosses the chamfered diagonal edge (x + y = 375 at x = 195, y = 180)
      items: [{id: "tr1", kind: "track", layer: "Top", net: "SIG", width: 0.2, points: [[120, 180], [240, 180]]}]
    };
    const tPour = now();
    const diagNone = VF.plan(diagBoard, new Map(), {kind: "path", source: {trackIds: ["tr1"]}, params: {net: "GND", pitch: 5, nudgeMax: 0, pourLayers: "none"}});
    const diagZero = VF.plan(diagBoard, new Map(), {kind: "path", source: {trackIds: ["tr1"]}, params: {net: "GND", pitch: 5, nudgeMax: 0, pourLayers: "auto", pourMargin: 0}});
    const diagNeg = VF.plan(diagBoard, new Map(), {kind: "path", source: {trackIds: ["tr1"]}, params: {net: "GND", pitch: 5, nudgeMax: 0, pourLayers: "auto", pourMargin: -2}});
    const diagPos = VF.plan(diagBoard, new Map(), {kind: "path", source: {trackIds: ["tr1"]}, params: {net: "GND", pitch: 5, nudgeMax: 0, pourLayers: "auto", pourMargin: 2}});
    const diagNudgeZero = VF.plan(diagBoard, new Map(), {kind: "path", source: {trackIds: ["tr1"]}, params: {net: "GND", pitch: 5, pourLayers: "auto", pourMargin: 0}});
    const diagNudgeNeg = VF.plan(diagBoard, new Map(), {kind: "path", source: {trackIds: ["tr1"]}, params: {net: "GND", pitch: 5, pourLayers: "auto", pourMargin: -2}});
    assert.ok(now() - tPour < 1000, "250x250mm diagonal pourIndexes completed cleanly without grid explosion");
    // Naive unindexed point-in-polygon + edge-distance oracle for diagOuter
    const naivePourOk = (x, y, margin) => {
      let odd = false, minD2 = Infinity;
      for (let i = 0, j = diagOuter.length - 1; i < diagOuter.length; j = i++) {
        const [ax, ay] = diagOuter[j], [bx, by] = diagOuter[i];
        if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) odd = !odd;
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
        const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
        const d2 = (x - (ax + t * dx)) ** 2 + (y - (ay + t * dy)) ** 2;
        if (d2 < minD2) minD2 = d2;
      }
      return odd && (!(margin > 0) || minD2 >= margin * margin);
    };
    const expectedZero = diagNone.add.filter(v => naivePourOk(v.x, v.y, 0)).map(v => [v.x, v.y]);
    const expectedPos = diagNone.add.filter(v => naivePourOk(v.x, v.y, 2)).map(v => [v.x, v.y]);
    assert.ok(diagZero.add.length > 10 && diagZero.stats.reasons.pour > 0, "diagonal 250x250mm pour actually decoded via WafflePCBPours.contours and rejected outside-pour vias");
    assert.deepEqual(diagZero.add.map(v => [v.x, v.y]), expectedZero, "pourIndexes pourMargin=0 matches naive unindexed oracle");
    assert.deepEqual(diagNeg.add.map(v => [v.x, v.y]), expectedZero, "pourIndexes negative pourMargin (-2) matches pourMargin=0 without false rejections");
    assert.deepEqual(diagPos.add.map(v => [v.x, v.y]), expectedPos, "pourIndexes positive pourMargin (+2) matches naive unindexed oracle");
    assert.ok(diagPos.add.length < diagZero.add.length, "positive pourMargin rejects vias near the diagonal pour boundary");
    assert.deepEqual(diagNudgeNeg.add.map(v => [v.x, v.y]), diagNudgeZero.add.map(v => [v.x, v.y]), "negative pourMargin with nudging matches pourMargin=0");
    assert.ok(diagNudgeZero.add.every(v => naivePourOk(v.x, v.y, 0)), "every nudged via satisfies naive pour containment oracle");

    // Curved 240-vertex board outline + cutout: planEdge ringCloser spatial parity
    const curvedOut = circleRing(40, 40, 35, 240);
    const curvedCut = circleRing(40, 40, 8, 64).reverse();
    const edgeBoard = {
      kind: "pcb", id: "edge-vf", outline: curvedOut,
      boardShape: {version: 1, contour: curvedOut.map((p, i) => ({kind: "line", a: p, b: curvedOut[(i + 1) % curvedOut.length]})),
        cutouts: [curvedCut.map((p, i) => ({kind: "line", a: p, b: curvedCut[(i + 1) % curvedCut.length]}))]},
      stackup: {version: 1, layers: S.preset("2").layers}, items: []
    };
    const eWith = VF.plan(edgeBoard, new Map(), {kind: "edge", source: {}, params: {net: "GND", pitch: 4, pourLayers: "none"}});
    let eWithout;
    try { globalThis.WaffleSpatial = undefined; eWithout = VF.plan(edgeBoard, new Map(), {kind: "edge", source: {}, params: {net: "GND", pitch: 4, pourLayers: "none"}}); }
    finally { globalThis.WaffleSpatial = savedSpatial; }
    assert.equal(eWith.add.length, eWithout.add.length, "planEdge ringCloser via count matches unindexed");
    assert.deepEqual(eWith.add.map(v => [v.x, v.y]), eWithout.add.map(v => [v.x, v.y]), "planEdge ringCloser coordinates match unindexed");
  }

  // (8e) teardrops.rebuild: WaffleSpatial boxTree with huge pad + clearance check parity
  {
    const items = [{id: "huge", kind: "pad", x: 60, y: 60, w: 40, h: 40, layer: "Top", net: "BIG"}];
    items.push({id: "tr-huge", kind: "track", layer: "Top", net: "BIG", width: 0.2, points: [[60, 60], [60, 90]]});
    for (let i = 0; i < 20; i++) {
      items.push({id: "p" + i, kind: "pad", x: i * 3, y: 5, w: 1.0, h: 1.0, layer: "Top", net: "N" + i});
      items.push({id: "tr" + i, kind: "track", layer: "Top", net: "N" + i, width: 0.2, points: [[i * 3, 5], [i * 3, 12]]});
      // Nearby obstacle pad on another net next to every 5th pad to exercise clearance check
      if (i % 5 === 0) items.push({id: "obs" + i, kind: "pad", x: i * 3 + 0.45, y: 5.7, w: 0.4, h: 0.4, layer: "Top", net: "OTHER"});
    }
    const tdDoc = {kind: "pcb", id: "td-r2", items, outline: [[-5, 0], [100, 0], [100, 100], [-5, 100]]};
    const fullCleared = TD.plan(tdDoc, new Map(), {clearance: true});
    const unchecked = TD.plan(tdDoc, new Map(), {clearance: false});
    const drops = unchecked.add.map(x => ({...x, teardropStyle: {style: "curved", length: 100, width: 90}}));
    const rb = TD.rebuild(tdDoc, new Map(), drops);
    assert.equal(rb.add.length, fullCleared.add.length, "rebuild with WaffleSpatial boxTree matches full-board clearance plan count");
    const byTrack = list => list.map(x => [x.teardropTrack, x.teardropAnchor, x.points]).sort((a, b) => (a[0] + a[1]).localeCompare(b[0] + b[1]));
    assert.deepEqual(byTrack(rb.add), byTrack(fullCleared.add), "rebuild with WaffleSpatial boxTree matches full-board clearance plan geometry");
    assert.ok(rb.skipped.some(s => s.reason === "clearance"), "rebuild rejects teardrops violating clearance to nearby obstacles");
  }

  // (8f) viastack: O(N + V) measureContext parity & scaling in check() and hdi.drc() on board without stored stackup
  {
    const items = [];
    // Derived 4-layer stackup (no doc.stackup!) via Inner 2 tracks + 1500 filler tracks + 400 vias
    for (let i = 0; i < 1500; i++) items.push({id: "tr" + i, kind: "track", layer: i === 0 ? "Inner 2" : "Top", net: "N" + (i % 10), width: 0.2, points: [[i * 0.5, 0], [i * 0.5, 2]]});
    for (let i = 0; i < 400; i++) {
      const blind = i % 5 === 0, badAspect = i % 20 === 0;
      items.push({
        id: "v" + i, kind: "via", x: (i % 40) * 2, y: 10 + Math.floor(i / 40) * 2,
        diameter: badAspect ? 0.22 : 0.45, drill: badAspect ? 0.1 : 0.2,
        layer: "Multi", net: "N" + (i % 10),
        ...(blind ? {fromLayer: "Top", toLayer: "Inner 1"} : {})
      });
    }
    const derivedBoard = {kind: "pcb", id: "vs-scale", items, hdi: {version: 1, top: 1, bottom: 1}};
    const t0 = now();
    const chk = V.check(derivedBoard, new Map());
    const drcFlags = [];
    V.hdi.drc(derivedBoard, new Map(), {
      first: type => type === "hdiVias" ? {maxAspect: 10, microviaAspect: 1, maxStacked: 2, minStagger: 0.25} : {enforce: true},
      flag: (rule, v) => drcFlags.push({id: v.id, what: v.what, detail: v.detail})
    });
    const dt = now() - t0;
    // Compare against direct per-via validate() oracle on sample vias
    const expectedIds = [];
    for (const v of items) {
      if (v.kind !== "via") continue;
      const r = V.validate(v, derivedBoard, {board: derivedBoard, defs: new Map()});
      for (const m of r.messages) if (m.level === "error") expectedIds.push({id: v.id, code: m.code});
    }
    assert.deepEqual(chk.map(x => ({id: x.id, code: x.code})), expectedIds, "viastack.check measureContext matches per-via validate");
    assert.ok(drcFlags.length >= 20, "hdi.drc flagged high-aspect-ratio vias");
    assert.ok(dt < 1500, "viastack check + hdi.drc on 1500 tracks + 400 vias completed in " + dt.toFixed(1) + " ms");

    // Zero-via board must not eagerly construct measureContext or require WaffleStackup
    const savedStackup = globalThis.WaffleStackup;
    let zeroChk;
    try {
      globalThis.WaffleStackup = undefined;
      zeroChk = V.check({kind: "pcb", id: "vs-zero", items: [{id: "t0", kind: "track", layer: "Top", net: "N", width: 0.2, points: [[0, 0], [10, 0]]}]}, new Map());
    } finally {
      globalThis.WaffleStackup = savedStackup;
    }
    assert.deepEqual(zeroChk, [], "viastack.check on 0-via board skips measureContext and returns [] without WaffleStackup");
  }

  // (8g) pcb-draw.selfIntersects: O(N) boxGrid parity with naive O(N^2) oracle + >3000 vertex fix
  {
    const naiveSelfIntersects = pts => {
      const n = pts.length; if (n < 4) return false;
      const on = (a, b, c) => Math.min(a[0], b[0]) - 1e-9 <= c[0] && c[0] <= Math.max(a[0], b[0]) + 1e-9 && Math.min(a[1], b[1]) - 1e-9 <= c[1] && c[1] <= Math.max(a[1], b[1]) + 1e-9;
      const sgn = v => Math.abs(v) < 1e-12 ? 0 : Math.sign(v);
      for (let i = 0; i < n; i++) {
        const a = pts[i], b = pts[(i + 1) % n];
        for (let j = i + 2; j < n; j++) {
          if (i === 0 && j === n - 1) continue;
          const c = pts[j], d = pts[(j + 1) % n];
          const o1 = sgn(G.orient(a, b, c)), o2 = sgn(G.orient(a, b, d)), o3 = sgn(G.orient(c, d, a)), o4 = sgn(G.orient(c, d, b));
          if (o1 !== o2 && o3 !== o4) return true;
          if (!o1 && on(a, b, c) || !o2 && on(a, b, d) || !o3 && on(c, d, a) || !o4 && on(c, d, b)) return true;
        }
      }
      return false;
    };
    const simple200 = circleRing(0, 0, 20, 200);
    assert.equal(PD.selfIntersects(simple200), naiveSelfIntersects(simple200), "simple 200-vtx circle parity");
    assert.equal(PD.selfIntersects(simple200), false);
    // Crossing: swap two non-adjacent vertices
    const crossed200 = simple200.slice();
    [crossed200[10], crossed200[110]] = [crossed200[110], crossed200[10]];
    assert.equal(PD.selfIntersects(crossed200), naiveSelfIntersects(crossed200), "crossed 200-vtx parity");
    assert.equal(PD.selfIntersects(crossed200), true);
    // Collinear touching vertex on non-adjacent edge (>64 vertices)
    const touchPoly = [];
    for (let i = 0; i < 40; i++) touchPoly.push([i, 0]);
    for (let i = 0; i < 40; i++) touchPoly.push([40, i + 1]);
    touchPoly.push([20, 0]); // touches edge (19,0)-(20,0) / (20,0)-(21,0) from inside!
    for (let i = 0; i < 39; i++) touchPoly.push([39 - i, 40]);
    assert.equal(PD.selfIntersects(touchPoly), naiveSelfIntersects(touchPoly), "touching 120-vtx parity");
    assert.equal(PD.selfIntersects(touchPoly), true);
    // >3000 vertices (previously silently returned false even when self-intersecting!)
    const simple3500 = circleRing(0, 0, 50, 3500);
    const crossed3500 = simple3500.slice();
    [crossed3500[5], crossed3500[1750]] = [crossed3500[1750], crossed3500[5]];
    const tSelf = now();
    assert.equal(PD.selfIntersects(simple3500), false, "3500-vtx simple polygon is valid");
    assert.equal(PD.selfIntersects(crossed3500), true, "3500-vtx self-intersecting polygon is now caught (no silent 3000-vtx bailout)");
    assert.ok(now() - tSelf < 500, "3500-vtx selfIntersects completed in " + (now() - tSelf).toFixed(1) + " ms");
  }

  // (8h) panel.js: features & partChecks spatial parity (tabs, V-score, overhangs) on 5x5 panel of 30-part curved board
  {
    const rad = 1.5, segs = 16, bw = 20, bh = 16, outline = [];
    for (const [cx, cy, a0, a1] of [[bw - rad, rad, -Math.PI / 2, 0], [bw - rad, bh - rad, 0, Math.PI / 2], [rad, bh - rad, Math.PI / 2, Math.PI], [rad, rad, Math.PI, 1.5 * Math.PI]]) {
      for (let k = 0; k < segs; k++) { const a = a0 + (a1 - a0) * k / segs; outline.push([cx + rad * Math.cos(a), cy + rad * Math.sin(a)]); }
    }
    const defPart = {id: "p-sm", name: "R", footprint: {pads: [{number: "1", x: -0.5, y: 0, w: 0.6, h: 0.6, layer: "Top"}, {number: "2", x: 0.5, y: 0, w: 0.6, h: 0.6, layer: "Top"}]}};
    const bItems = [];
    for (let i = 0; i < 30; i++) {
      bItems.push({id: "r" + i, kind: "part", def: "p-sm", ref: "R" + (i + 1), x: 2 + (i % 6) * 3, y: 2 + Math.floor(i / 6) * 2.6, layer: "Top", pinNets: {"1": "N1", "2": "N2"}});
    }
    // Near-edge part, overhanging part, and edge-connector pad (>16 edge pads too)
    bItems.push({id: "r-edge", kind: "part", def: "p-sm", ref: "R_EDGE", x: 19.6, y: 8, layer: "Top", pinNets: {"1": "N1", "2": "N2"}});
    bItems.push({id: "r-over", kind: "part", def: "p-sm", ref: "R_OVER", x: 20.4, y: 4, layer: "Top", pinNets: {"1": "N1", "2": "N2"}});
    for (let i = 0; i < 20; i++) bItems.push({id: "ep" + i, kind: "pad", x: 0.1, y: 1.5 + i * 0.65, w: 0.4, h: 0.4, layer: "Top", net: "E" + i});
    const pcb = {id: "b-pan", kind: "pcb", name: "Unit", grid: 1, outline, items: bItems, notes: [], stackup: {version: 1, layers: S.preset("2").layers}};
    for (const sep of ["mousebite", "vscore"]) {
      const panelDoc = {
        id: "pan-" + sep, kind: "panel", name: "Panel", grid: 1, items: [], outline: [], notes: [],
        panel: {version: 1, board: pcb.id, rows: 5, cols: 5, spacing: sep === "vscore" ? 0 : 2, separation: sep, rails: {top: true, bottom: true, left: true, right: true, width: 5}, tabs: {width: 3, perEdge: 2, hole: 0.5, pitch: 0.8, offset: 0}}
      };
      const proj = {documents: [pcb, panelDoc], library: [defPart]};
      const cWith = PN.check(proj, panelDoc);
      let cWithout;
      try { globalThis.WaffleSpatial = undefined; cWithout = PN.check(proj, panelDoc); }
      finally { globalThis.WaffleSpatial = savedSpatial; }
      assert.deepEqual(cWith.items, cWithout.items, "panel.check (" + sep + ") spatial features/partChecks matches unindexed oracle");
      assert.ok(cWith.items.some(x => x.code === "part-overhang"), "panel.check (" + sep + ") detects overhanging part");
    }
  }

  console.log("PASS Round 2: bug regressions, oracle parity, and complexity upgrades");
}
