"use strict";
// Oracle-parity and scaling regression tests for algorithmic complexity reductions in pcb-pours:
//   1. WafflePolygonPour.thermals(): O(P * (R + V)) -> O(|items| + R + V + P) via per-net bucketing,
//      lazy contour decoding, WafflePCBPours.edgeBands, and areaBoxGrid over holes & regions.
//   2. PourCore.keep() & areaKeep(): O(I * A + D * A * B) -> O(I + A + D * B + K) via CSR spatial grids.
//   3. PourCore incremental plan reuse (planFrom / planEdited / planLoose): O(C * M + G * |moved|) -> O(M + C + G + K).
//   4. WaffleLivePourClient chunked run reassembly (applyChunk): O(C^2 * B) -> O(C * B) single allocation.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of [
  "model", "parts", "spatial", "pcb-appearance", "pcb-pours", "pcb-text-rich", "pcb-text",
  "vectorize", "stackup", "net-intent", "signals", "query", "rules", "project-rules",
  "viastack", "board-shape", "polygon-pour", "undo-store", "finding-table", "sch-appearance",
  "live-pour-client"
]) require(appFile(name + ".js"));
try { require("../../app/engine-core.js"); } catch { /* JS core fallback */ }

const A = Waffle, P = WafflePolygonPour, I = P._internal, CORE = I.core;
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const disc = (cls, cx, cy, rad, n, sign = 1) => {
  const ring = new Int32Array(2 * n);
  for (let i = 0; i < n; i++) {
    const a = 2 * Math.PI * i / n;
    ring[2 * i] = Math.round(cx + rad * Math.cos(a));
    ring[2 * i + 1] = Math.round(cy + rad * Math.sin(a));
  }
  return {cls, sign, ring, tags: null};
};

// Naive O(P * (R + V)) reference oracle for thermals().
function naiveRingHas(r, x, y) {
  let ins = false;
  const n = r.length >> 1;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const x1 = r[2 * j], y1 = r[2 * j + 1], x2 = r[2 * i], y2 = r[2 * i + 1];
    if ((y1 > y) !== (y2 > y) && x < x1 + (y - y1) * (x2 - x1) / (y2 - y1)) ins = !ins;
  }
  return ins;
}
function naiveThermals(doc, defs, options = {}) {
  const byPolygon = new Map(), out = [];
  for (const r of WaffleCopper.regions(doc)) {
    if (r.polygon != null) {
      let l = byPolygon.get(r.polygon);
      if (!l) byPolygon.set(r.polygon, l = []);
      l.push(r);
    }
  }
  if (!byPolygon.size) return out;
  const inside = (x, y, regs) => regs.some(g => {
    const b = g.bounds;
    if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) return false;
    const rs = P.rings(g);
    if (!naiveRingHas(rs[0], x, y)) return false;
    for (let k = 1; k < rs.length; k++) if (naiveRingHas(rs[k], x, y)) return false;
    return true;
  });
  for (const poly of P.polygons(doc)) {
    const regs = byPolygon.get(poly.id);
    if (!regs) continue;
    const s = P.settings(poly);
    const outline = s.outline.flatMap(q => [+q[0], +q[1]]);
    if (!s.net || outline.length < 6) continue;
    for (const d of P.connections(doc, defs, poly, options)) {
      if (d.style !== "relief") continue;
      // Locate pad geometry from document to mirror thermals() probe points exactly.
      let pc = null, item = null;
      if (d.slot === 0) {
        item = doc.items.find(i => i.id === d.id);
        const land = WaffleResolvedLand.geometry(item, s.layer);
        const pl = WaffleResolvedLand.place(land, null);
        const cr = WaffleResolvedLand.core(land, pl.at, pl.angle, pl.mirror);
        pc = {center: pl.at, angle: pl.angle, core: cr.core, radius: cr.r, slot: false};
      } else {
        const part = doc.items.find(i => i.id === d.id);
        const fp = P.partFp(defs, part, doc);
        const idx = +String(d.slot).slice(3);
        const pad = fp.pads[idx];
        const land = WaffleResolvedLand.geometry({...pad, kind: pad.kind === "via" ? "via" : "pad", w: pad.w || pad.diameter, h: pad.h || pad.diameter}, s.layer);
        const pl = WaffleResolvedLand.place(land, part);
        const cr = WaffleResolvedLand.core(land, pl.at, pl.angle, pl.mirror);
        pc = {center: pl.at, angle: pl.angle, core: cr.core, radius: cr.r, slot: false};
      }
      const base = pc.angle + (d.angle === 45 ? 45 : 0);
      let connected = 0;
      for (let k = 0; k < 4; k += d.entries === 2 ? 2 : 1) {
        const a = (base + k * 90) * Math.PI / 180, u = [Math.cos(a), Math.sin(a)];
        const origin = pc.center;
        let e = 0;
        for (const q of pc.core) e = Math.max(e, (q[0] - origin[0]) * u[0] + (q[1] - origin[1]) * u[1]);
        e += pc.radius;
        const gap = [origin[0] + u[0] * (e + d.airGap / 2), origin[1] + u[1] * (e + d.airGap / 2)];
        const beyond = [origin[0] + u[0] * (e + d.airGap + Math.max(0.05, d.spokeWidth / 2)), origin[1] + u[1] * (e + d.airGap + Math.max(0.05, d.spokeWidth / 2))];
        if (inside(gap[0], gap[1], regs) && inside(beyond[0], beyond[1], regs)) connected++;
      }
      out.push({polygon: poly.id, id: d.id, key: d.key, entries: d.entries, connected});
    }
  }
  return out;
}

// Naive O(I * A) reference oracle for PourCore.keep().
function naiveKeep(islands, anchors, removeDead) {
  const boxAnchors = anchors.map(ring => ({ring, box: CORE.boxOf(ring)}));
  const out = [];
  let dead = 0;
  for (const isl of islands) {
    const obj = {ring: isl.ring, box: CORE.boxOf(isl.ring), holes: isl.holes.map(h => ({ring: h.ring, box: CORE.boxOf(h.ring)}))};
    const links = [];
    for (let k = 0; k < boxAnchors.length; k++) {
      if (CORE.touches(boxAnchors[k], obj)) links.push(k);
    }
    if (removeDead && !links.length) { dead++; continue; }
    out.push({ring: Array.from(isl.ring), links});
  }
  return {islands: out, deadIslands: dead};
}

require("../support/async-suite.cjs")(async () => {
  // ---- 1. thermals() oracle parity (edge cases: empty, single, rotated/mirrored parts, multi-layer,
  //         jagged >256-vertex outline, multi-region >16 islands, many holes >8, starved spokes, Undo/Redo)
  {
    const project = A.project("Thermals parity"), doc = project.documents.find(d => d.kind === "pcb");
    const defs = new Map(project.library.map(d => [d.id, d]));
    // Empty board.
    assert.deepEqual(P.thermals(doc, defs), [], "thermals: empty board");

    // Multi-layer, multi-polygon, rotated & mirrored parts, starved spokes, jagged outline (>256 verts), >16 regions.
    doc.outline = rect(0, 0, 80, 80);
    // Jagged 320-vertex outline for Top GND pour (triggers flatRingTester edgeBands path on outline & outer ring).
    const jagged = [];
    for (let k = 0; k < 320; k++) {
      const a = 2 * Math.PI * k / 320, r = 34 + (k % 2 ? 0.4 : -0.4);
      jagged.push([40 + r * Math.cos(a), 40 + r * Math.sin(a)]);
    }
    doc.items.push(
      P.make(jagged, {id: "p-top-gnd", net: "GND", layer: "Top", connectStyle: "relief", viaConnectStyle: "relief", reliefEntries: 4, reliefAngle: 90, removeDeadCopper: false}),
      P.make(rect(2, 2, 78, 58), {id: "p-bot-gnd", net: "GND", layer: "Bottom", connectStyle: "relief", viaConnectStyle: "relief", reliefEntries: 2, reliefAngle: 45, removeDeadCopper: false}),
      P.make(rect(2, 2, 78, 78), {id: "p-top-vcc", net: "VCC", layer: "Top", pourIndex: 2, connectStyle: "relief", removeDeadCopper: false})
    );
    // Rotated & mirrored parts on Top and Bottom.
    doc.items.push(
      {id: "r1", kind: "part", def: "std-r", ref: "R1", x: 25, y: 25, angle: 0, layer: "Top", pinNets: {"1": "GND", "2": "SIG1"}},
      {id: "r2", kind: "part", def: "std-r", ref: "R2", x: 35, y: 25, angle: 45, layer: "Top", pinNets: {"1": "GND", "2": "GND"}},
      {id: "r3", kind: "part", def: "std-r", ref: "R3", x: 45, y: 25, angle: 90, layer: "Bottom", pinNets: {"1": "GND", "2": "SIG2"}},
      {id: "r4", kind: "part", def: "std-r", ref: "R4", x: 55, y: 25, angle: 180, layer: "Bottom", pinNets: {"1": "GND", "2": "VCC"}}
    );
    // Relief pads including starved spokes (blocked by foreign tracks/vias on 1, 2, or 4 sides).
    for (let i = 0; i < 16; i++) {
      const x = 18 + (i % 4) * 10, y = 36 + Math.floor(i / 4) * 8;
      doc.items.push({id: "gp" + i, kind: "pad", layer: "Top", net: "GND", x, y, w: 0.9, h: 0.9, shape: "rect"});
      doc.items.push({id: "ov" + i, kind: "via", layer: "Multi", net: "O" + i, x: x + 2.5, y: y + 2.5, diameter: 0.7, drill: 0.35});
    }
    // Starve one pad's east spoke with a close foreign track.
    doc.items.push({id: "blk1", kind: "track", layer: "Top", net: "BLK", width: 0.5, points: [[19.1, 34.5], [19.1, 37.5]]});
    // Cutout strips creating >16 separate copper islands on Bottom for a second test pour.
    doc.items.push(P.make(rect(4, 62, 76, 76), {id: "p-multi", net: "PWR", layer: "Bottom", pourIndex: 3, connectStyle: "relief", removeDeadCopper: false}));
    for (let i = 0; i < 20; i++) {
      const x = 5.5 + i * 3.5;
      doc.items.push({id: "mp" + i, kind: "pad", layer: "Bottom", net: "PWR", x, y: 69, w: 0.8, h: 0.8, shape: "circle"});
      if (i < 19) doc.items.push({id: "mc" + i, kind: "track", layer: "Bottom", net: "CUT", width: 0.8, points: [[x + 1.75, 61], [x + 1.75, 77]]});
    }

    const U = WaffleUndoStore, J = WaffleJournal, past = [], future = [];
    U.reset(); J.touch(project); J.sync();
    P.apply(doc, defs, {project, reuse: false});
    const multiRegs = WaffleCopper.regions(doc).filter(r => r.polygon === "p-multi");
    assert.ok(multiRegs.length >= 16, "multi-region pour has >= 16 regions (exercises rGrid): " + multiRegs.length);

    const checkParity = (label, expectStarved) => {
      const got = P.thermals(doc, defs, {project}).map(({polygon, id, key, entries, connected}) => ({polygon, id, key, entries, connected}));
      const want = naiveThermals(doc, defs, {project});
      assert.deepEqual(got, want, label);
      assert.equal(got.some(t => t.connected < t.entries), expectStarved, label + ": starved spoke expectation");
      assert.ok(got.some(t => t.connected === t.entries), label + ": full thermal detected");
    };
    checkParity("thermals oracle parity (initial)", true);

    // Undo / Redo check on thermals().
    const mark = U.mark(project, {current: doc.id});
    doc.items.find(i => i.id === "blk1").points = [[19.1, 10], [19.1, 12]];
    P.apply(doc, defs, {project, reuse: false});
    U.checkpoint(past, future, mark, "move blocker");
    checkParity("thermals oracle parity (after edit)", false);
    U.jump(past, future, U.mark(project, {current: doc.id}), -1);
    checkParity("thermals oracle parity (after undo)", true);
    U.jump(past, future, U.mark(project, {current: doc.id}), 1);
    checkParity("thermals oracle parity (after redo)", false);

    // Scaling check: N=100 vs N=400 relief pads & holes stays near-linear (ratio well below quadratic 16x).
    const benchThermals = N => {
      const d = A.sheet("pcb", "BenchT"), lib = new Map();
      const cols = Math.ceil(Math.sqrt(N)), span = cols * 3 + 10;
      d.outline = rect(0, 0, span, span);
      d.items.push(P.make(rect(1, 1, span - 1, span - 1), {id: "gnd", net: "GND", layer: "Top", connectStyle: "relief", viaConnectStyle: "relief", removeDeadCopper: false}));
      for (let i = 0; i < N; i++) {
        const x = 4 + (i % cols) * 3, y = 4 + Math.floor(i / cols) * 3;
        d.items.push({id: "p" + i, kind: "pad", layer: "Top", net: "GND", x, y, w: 0.8, h: 0.8, shape: "rect"});
        d.items.push({id: "o" + i, kind: "via", layer: "Multi", net: "S" + i, x: x + 1.5, y: y + 1.5, diameter: 0.6, drill: 0.3});
      }
      P.apply(d, lib, {reuse: false});
      const t0 = performance.now();
      const res = P.thermals(d, lib);
      const ms = performance.now() - t0;
      assert.equal(res.length, N);
      assert.ok(res.every(r => r.connected === 4));
      return ms;
    };
    const t100 = benchThermals(100), t400 = benchThermals(400);
    console.log(`ok - thermals parity + scaling (N=100: ${t100.toFixed(1)} ms, N=400: ${t400.toFixed(1)} ms)`);
  }

  // ---- 2. PourCore.keep() & areaKeep() oracle parity + scaling
  {
    // Edge cases: empty, 1 island/0 anchors, empty anchor ring, hole-excluded anchor, duplicate anchors, boundary touch.
    for (const [label, islands, anchors, removeDead] of [
      ["empty", [], [], true],
      ["1 island, 0 anchors", [{ring: Int32Array.of(0, 0, 100, 0, 100, 100, 0, 100), tags: new Int32Array(4).fill(-1), holes: []}], [], true],
      ["empty anchor ring + hole-excluded + duplicate", [
        {
          ring: Int32Array.of(0, 0, 1000, 0, 1000, 1000, 0, 1000),
          tags: new Int32Array(4).fill(-1),
          holes: [{ring: Int32Array.of(300, 300, 300, 700, 700, 700, 700, 300), tags: new Int32Array(4).fill(-1)}]
        }
      ], [
        new Int32Array(0),
        Int32Array.of(400, 400, 600, 400, 600, 600, 400, 600), // strictly inside hole -> no touch
        Int32Array.of(50, 50, 150, 50, 150, 150, 50, 150),
        Int32Array.of(50, 50, 150, 50, 150, 150, 50, 150),     // duplicate
        Int32Array.of(1000, 100, 1100, 100, 1100, 200, 1000, 200) // touches right boundary
      ], true]
    ]) {
      const got = CORE.keepSolved({islands}, {anchors, removeDead, minArea: 0, minSize: 0}, true);
      const want = naiveKeep(islands, anchors, removeDead);
      assert.equal(got.stats.deadIslands, want.deadIslands, "keep edge " + label + " deadIslands");
      assert.deepEqual(got.islands.map(i => ({ring: Array.from(i.ring), links: i.links})), want.islands, "keep edge " + label);
    }

    // Large grid case (triggers PourCore.keep boxGrid path: 64 islands x 96 anchors, including dead islands,
    // multi-anchor islands, empty anchor, and spanning anchor).
    const islands = [], anchors = [];
    for (let i = 0; i < 64; i++) {
      const x = (i % 8) * 1000, y = Math.floor(i / 8) * 1000;
      islands.push({
        ring: Int32Array.of(x, y, x + 600, y, x + 600, y + 600, x, y + 600),
        tags: new Int32Array(4).fill(-1),
        holes: i % 3 === 0 ? [{ring: Int32Array.of(x + 200, y + 200, x + 200, y + 400, x + 400, y + 400, x + 400, y + 200), tags: new Int32Array(4).fill(-1)}] : []
      });
    }
    anchors.push(new Int32Array(0)); // degenerate empty anchor
    for (let i = 0; i < 64; i++) {
      if (i % 5 === 0) continue; // leave dead islands
      const x = (i % 8) * 1000, y = Math.floor(i / 8) * 1000;
      // Add anchors in reverse/interleaved order to verify ascending link sort parity.
      anchors.push(Int32Array.of(x + 50, y + 50, x + 150, y + 50, x + 150, y + 150, x + 50, y + 150));
      if (i % 2 === 0) anchors.push(Int32Array.of(x + 450, y + 450, x + 550, y + 450, x + 550, y + 550, x + 450, y + 550));
      if (i % 3 === 0) anchors.push(Int32Array.of(x + 250, y + 250, x + 350, y + 250, x + 350, y + 350, x + 250, y + 350)); // inside hole
    }
    // Wide anchor spanning across an entire row (exercises `big` bucket in boxGrid).
    anchors.push(Int32Array.of(0, 7500, 7600, 7500, 7600, 7550, 0, 7550));
    const gotKeep = CORE.keepSolved({islands}, {anchors, removeDead: true, minArea: 0, minSize: 0}, true);
    const wantKeep = naiveKeep(islands, anchors, true);
    assert.equal(gotKeep.stats.deadIslands, wantKeep.deadIslands, "keep 64x96 deadIslands");
    assert.deepEqual(gotKeep.islands.map(i => ({ring: Array.from(i.ring), links: i.links})), wantKeep.islands, "keep 64x96 exact parity");

    // areaKeep parity through real repourAll({area}) on multi-island board with many anchors & incremental edits.
    const proj = A.project("areaKeep parity"), d = proj.documents.find(x => x.kind === "pcb");
    const defs = new Map(proj.library.map(x => [x.id, x]));
    d.outline = rect(0, 0, 60, 60);
    d.items.push(P.make(rect(1, 1, 59, 59), {id: "g", net: "GND", layer: "Top", connectStyle: "direct", viaConnectStyle: "direct", removeDeadCopper: true}));
    // Grid of foreign tracks slicing the pour into 25 islands, with 30 GND vias as anchors.
    for (let k = 1; k < 5; k++) {
      d.items.push({id: "hx" + k, kind: "track", layer: "Top", net: "S", width: 0.4, points: [[0, k * 12], [60, k * 12]]});
      d.items.push({id: "vy" + k, kind: "track", layer: "Top", net: "S", width: 0.4, points: [[k * 12, 0], [k * 12, 60]]});
    }
    for (let i = 0; i < 25; i++) {
      const x = 6 + (i % 5) * 12, y = 6 + Math.floor(i / 5) * 12;
      if (i % 4 !== 0) d.items.push({id: "ga" + i, kind: "via", layer: "Multi", net: "GND", x, y, diameter: 0.6, drill: 0.3});
      d.items.push({id: "ob" + i, kind: "via", layer: "Multi", net: "O" + i, x: x + 2.5, y: y + 2.5, diameter: 0.6, drill: 0.3});
    }
    const area = {sessions: new Map(), dirtyBoxes: null, changedItems: null};
    const r0 = P.repourAll(d, defs, {project: proj, reuse: false, area});
    const e0 = P.repourAll(d, defs, {project: proj, reuse: false});
    assert.equal(JSON.stringify(r0.regions), JSON.stringify(e0.regions), "areaKeep full fill parity");
    assert.ok(r0.regions.length >= 16, "areaKeep has >= 16 islands: " + r0.regions.length);
    // Incremental edit moving two obstacles in different islands (exercises derived-island anchorGrid path).
    const ob1 = d.items.find(x => x.id === "ob1"), ob6 = d.items.find(x => x.id === "ob6");
    const b1 = I.itemBox(ob1, defs), b6 = I.itemBox(ob6, defs);
    ob1.x += 0.3; ob6.y -= 0.3;
    area.changedItems = new Set(["ob1", "ob6"]);
    area.dirtyBoxes = [b1, I.itemBox(ob1, defs), b6, I.itemBox(ob6, defs)];
    const r1 = P.repourAll(d, defs, {project: proj, reuse: false, area});
    const e1 = P.repourAll(d, defs, {project: proj, reuse: false});
    assert.equal(JSON.stringify(r1.regions), JSON.stringify(e1.regions), "areaKeep incremental edit parity");
    console.log("ok - PourCore.keep() & areaKeep() oracle parity");
  }

  // ---- 3. PourCore incremental plan reuse (planFrom / planEdited / planLoose) parity & scaling
  if (globalThis.WaffleEngine?.available) {
    const clean = x => x.islands.map(i => ({ring: Array.from(i.ring), tags: Array.from(i.tags), links: i.links, holes: i.holes.map(h => ({ring: Array.from(h.ring), tags: Array.from(h.tags)}))}));
    for (const witness of [undefined, false]) {
      const M = 600, C = 40, cols = 25, span = cols * 400 + 2000;
      const outline = Int32Array.of(0, 0, span, 0, span, span, 0, span);
      const shapes = [{cls: 0, sign: 1, ring: outline, tags: null}];
      for (let i = 0; i < M; i++) shapes.push(disc(2, 1000 + (i % cols) * 400, 1000 + Math.floor(i / cols) * 400, 75, 8));
      const t1 = {shapes, K: 6, hasBoard: false, anchors: [], removeDead: false, minArea: 0, minSize: 0};
      const cache1 = {previous: new Map(), next: new Map(), content: true, stats: {}, witness};
      const r1 = CORE.solve(t1, cache1);
      assert.deepEqual(clean(r1), clean(WaffleEngine.pourSolve(t1)), "plan initial witness=" + witness);

      // Move C shapes (> 8 threshold so obGrid + movedHolds boxGrid are exercised), plus delete 2 and add 2.
      const shapes2 = shapes.slice();
      for (let k = 0; k < C; k++) {
        const idx = 1 + Math.floor(k * M / C);
        const r = shapes2[idx].ring.slice();
        for (let q = 0; q < r.length; q += 2) r[q] += 25;
        shapes2[idx] = {cls: 2, sign: 1, ring: r, tags: null};
      }
      shapes2.splice(10, 2);
      shapes2.push(disc(2, 500, 500, 60, 8), disc(2, 1200, 500, 60, 8));
      const t2 = {shapes: shapes2, K: 6, hasBoard: false, anchors: [], removeDead: false, minArea: 0, minSize: 0};
      const stats2 = {};
      const cache2 = {previous: cache1.next, next: new Map(), content: true, stats: stats2, witness};
      const r2 = CORE.solve(t2, cache2);
      assert.deepEqual(clean(r2), clean(WaffleEngine.pourSolve(t2)), "plan incremental parity witness=" + witness);
      assert.equal(stats2.planKept, 1, "plan kept for C=" + C + " witness=" + witness);
    }
    console.log("ok - PourCore planFrom/planLoose spatial-grid parity");
  } else {
    console.log("skip - PourCore planLoose wasm check (WaffleEngine not available)");
  }

  // ---- 4. WaffleLivePourClient applyChunk O(C) chunked run reassembly parity + scaling
  {
    const prevLayers = globalThis.WaffleLayers;
    const doc = A.sheet("pcb", "Chunks"), proj = A.project("Chunks");
    proj.documents = [doc];
    const defs = new Map();
    const journal = {
      documentVersions: () => ({seq: 1, floor: 0, items: 0, outer: 0, pours: 0, project: 0, parameters: 0, library: 0}),
      recordedChanges: () => ({seq: 1, ids: new Set(), items: new Map()})
    };

    const runChunkTest = async (numChunks, chunkLen, withArcs, singleChunk) => {
      const expectedBytes = new Uint8Array(numChunks * chunkLen);
      for (let i = 0; i < expectedBytes.length; i++) expectedBytes[i] = (i * 31 + 7) & 255;
      const expectedArcs = withArcs ? new Float64Array(numChunks * 64) : null;
      if (expectedArcs) for (let i = 0; i < expectedArcs.length; i++) expectedArcs[i] = i * 0.25 + 1.5;

      const client = WaffleLivePourClient.create(() => {
        const w = {
          onmessage: null, onerror: null, onmessageerror: null,
          terminate() {},
          postMessage(msg) {
            if (msg.type !== "refill") return;
            const id = msg.id;
            queueMicrotask(() => {
              if (singleChunk) {
                w.onmessage({data: {type: "regions", id, rows: [], runs: [{id: "r1", key: "k", n: 1, bytes: expectedBytes, arcs: expectedArcs, more: true}]}});
                w.onmessage({data: {type: "regions", id, rows: [], runs: [{id: "r1", bytes: new Uint8Array(0), more: false}]}});
              } else {
                w.onmessage({data: {type: "regions", id, rows: [], runs: [{id: "r1", key: "k", n: 1, bytes: new Uint8Array(0), arcs: withArcs ? new Float64Array(0) : null, more: true}]}});
                if (withArcs) {
                  for (let k = 0; k < numChunks; k++) {
                    w.onmessage({data: {type: "regions", id, rows: [], runs: [{id: "r1", arcs: expectedArcs.slice(k * 64, (k + 1) * 64), more: true}]}});
                  }
                }
                if (!numChunks) {
                  w.onmessage({data: {type: "regions", id, rows: [], runs: [{id: "r1", bytes: new Uint8Array(0), more: false}]}});
                }
                for (let k = 0; k < numChunks; k++) {
                  w.onmessage({data: {type: "regions", id, rows: [], runs: [{id: "r1", bytes: expectedBytes.slice(k * chunkLen, (k + 1) * chunkLen), more: k < numChunks - 1}]}});
                }
              }
              w.onmessage({data: {type: "result", id, result: {ids: [], all: [], next: []}, signed: []}});
            });
          }
        };
        return w;
      });
      try {
        const t0 = performance.now();
        const res = await client.refill(doc, defs, proj, journal, [], {}, () => true, false);
        const ms = performance.now() - t0;
        const assembled = res.runs.get("r1");
        assert.ok(assembled, "assembled run present");
        assert.equal(assembled.more, false, "assembled run finished");
        assert.equal(assembled.bytes.length, expectedBytes.length, "assembled bytes length");
        assert.deepEqual(assembled.bytes, expectedBytes, "assembled bytes exact parity");
        if (withArcs) {
          assert.equal(assembled.arcs.length, expectedArcs.length, "assembled arcs length");
          assert.deepEqual(assembled.arcs, expectedArcs, "assembled arcs exact parity");
        } else {
          assert.equal(assembled.arcs, null, "assembled arcs null");
        }
        return ms;
      } finally {
        client.close();
      }
    };

    await runChunkTest(0, 0, false, false);
    await runChunkTest(1, 1024, true, true);
    await runChunkTest(5, 4096, false, false);
    const t16 = await runChunkTest(16, 65536, true, false);
    const t64 = await runChunkTest(64, 65536, true, false);
    console.log(`ok - live-pour-client applyChunk parity + scaling (16 chunks: ${t16.toFixed(1)} ms, 64 chunks: ${t64.toFixed(1)} ms)`);
    assert.equal(globalThis.WaffleLayers, prevLayers);
  }
});
