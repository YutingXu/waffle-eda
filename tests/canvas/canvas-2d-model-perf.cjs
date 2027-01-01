"use strict";
// Deterministic parity and operation-count regressions for model.js rotation/itemPoints,
// canvas.js contentPrint/snapshot, objectBox, collectBoardLayers, and 2D paintArtwork (#594).
// Run: node tests/canvas/canvas-2d-model-perf.cjs
//      ./scripts/test-jsc.sh canvas-2d-model-perf
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of ["packed-board", "model", "parts", "spatial", "pcb-appearance", "undo-store", "canvas-board-batches", "canvas", "pcb-net-labels"]) {
  require(appFile(m + ".js"));
}
require("../pcb/dense-board.js");

const A = Waffle;
const approx = (a, b, eps = 1e-12, msg = "") => {
  assert.ok(Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= eps, `${msg}: expected ${a} ≈ ${b}`);
};
const approxPts = (got, want, eps = 1e-12, msg = "") => {
  assert.equal(got.length, want.length, `${msg}: point count`);
  for (let i = 0; i < got.length; i++) {
    approx(got[i][0], want[i][0], eps, `${msg}[${i}].x`);
    approx(got[i][1], want[i][1], eps, `${msg}[${i}].y`);
  }
};
const approxBox = (got, want, eps = 1e-12, msg = "") => {
  if (want === null) { assert.equal(got, null, msg); return; }
  assert.ok(Array.isArray(got) && got.length === 4, `${msg}: box`);
  for (let i = 0; i < 4; i++) approx(got[i], want[i], eps, `${msg}[${i}]`);
};

// ---- 1. model.js: rotate, world, symbolPoints, itemPoints, pins, bounds, docBounds ----
{
  const refRotate = (p, a) => {
    const r = a * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
    return [p[0] * c - p[1] * s, p[0] * s + p[1] * c];
  };
  const refWorld = (p, item) => {
    const q = refRotate(item.mirror ? [-p[0], p[1]] : p, item.angle || 0);
    return [q[0] + item.x, q[1] + item.y];
  };
  const angles = [-360, -270, -180, -90, -0, 0, 90, 180, 270, 360, 450, 720, 15, 30, 45, 137.5, -62.3];
  const pts = [[0, 0], [3.25, -1.75], [-4.5, 2.125], [100.1, -50.2]];
  for (const a of angles) {
    for (const p of pts) {
      const got = A.rotate(p, a), want = refRotate(p, a);
      approx(got[0], want[0], 1e-12, `rotate(${p},${a}).x`);
      approx(got[1], want[1], 1e-12, `rotate(${p},${a}).y`);
      for (const mirror of [false, true]) {
        const item = {x: 12.5, y: -7.25, angle: a, mirror};
        const wg = A.world(p, item), ww = refWorld(p, item);
        approx(wg[0], ww[0], 1e-12, `world(${p},${a},m=${mirror}).x`);
        approx(wg[1], ww[1], 1e-12, `world(${p},${a},m=${mirror}).y`);
      }
    }
  }
  // Exact NaN / Infinity behavior for rotate(p, a)
  assert.ok(Number.isNaN(A.rotate([1, 2], NaN)[0]) && Number.isNaN(A.rotate([1, 2], NaN)[1]), "rotate(p, NaN) stays NaN");
  assert.ok(Number.isNaN(A.rotate([1, 2], Infinity)[0]), "rotate(p, Infinity) stays NaN");
  assert.deepEqual(A.world([1, 2], {x: 10, y: 20}), [11, 22], "world with missing angle");

  // itemPoints / symbolPoints / pins parity across PCB parts, pads, vias (plain & packed rows)
  const {d: doc, defs} = makeWaffleBenchmarkBoard(24);
  const packed = WafflePackedBoard.make(1);
  const refSymbolPoints = g => {
    const out = [];
    for (const s of g?.shapes || []) {
      if (s.points) out.push(...s.points);
      else if (s.kind === "circle") out.push([s.x - s.r, s.y - s.r], [s.x + s.r, s.y + s.r]);
      else out.push([s.x, s.y]);
    }
    for (const p of g?.pads || []) {
      for (const c of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) out.push(refWorld([c[0] * p.w / 2, c[1] * p.h / 2], p));
    }
    for (const p of g?.pins || []) out.push([p.x, p.y]);
    return out;
  };
  const defR = defs.get("std-r");
  const origShapePt = defR.footprint.shapes[0].points[0].slice();
  for (const item of doc.items.slice(0, 120)) {
    const def = defs.get(item.def);
    const got = A.itemPoints(item, def, "pcb");
    if (item.kind === "part") {
      const g = A.gate(A.geometries(def, "pcb", item), item, 1);
      const want = refSymbolPoints(g).map(p => refWorld(p, item));
      approxPts(got, want, 1e-12, `part ${item.id}`);
      const gotPins = A.pins(item, def, "pcb");
      const wantPins = (g.pins || g.pads || []).map(p => refWorld([p.x, p.y], item));
      approxPts(gotPins.map(p => p.at), wantPins, 1e-12, `pins ${item.id}`);
    } else if (item.kind === "pad" || item.kind === "via") {
      const w = item.w || item.diameter, h = item.h || item.diameter;
      const want = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(c => refWorld([c[0] * w / 2, c[1] * h / 2], item));
      approxPts(got, want, 1e-12, `${item.kind} ${item.id}`);
      const view = packed.add({...item});
      approxPts(A.itemPoints(view, null, "pcb"), want, 1e-12, `packed ${item.kind} ${item.id}`);
      packed.release(view);
    }
  }
  assert.deepEqual(defR.footprint.shapes[0].points[0], origShapePt, "itemPoints never mutates footprint shape points");
  // Arbitrary angle + mirrored schematic part
  const schPart = {id: "p-mir", kind: "part", def: "std-r", x: 15, y: -8, angle: 37.5, mirror: true};
  const schG = A.gate(A.geometries(defR, "schematic", schPart), schPart, defR);
  approxPts(A.itemPoints(schPart, defR, "schematic"), refSymbolPoints(schG).map(p => refWorld(p, schPart)), 1e-12, "mirrored angled schematic part");
  approxPts(A.pins(schPart, defR, "schematic").map(p => p.at), (schG.pins || []).map(p => refWorld([p.x, p.y], schPart)), 1e-12, "mirrored angled schematic pins");

  // docBounds parity
  const refExt = [...(doc.outline || [])];
  for (const item of doc.items) {
    const b = A.bounds(A.itemPoints(item, defs.get(item.def), "pcb"));
    if (b) refExt.push([b[0], b[1]], [b[2], b[3]]);
  }
  approxBox(A.docBounds(doc, defs), A.bounds(refExt), 1e-12, "docBounds");
}

// ---- 2. canvas.js: snapshot / contentPrint bit-for-bit parity with reference MurmurHash3 ----
{
  const f64 = new Float64Array(1), u32 = new Uint32Array(f64.buffer);
  const PRINT_SIZE = 1048576, PS = new Int32Array(2);
  const ids = new WeakMap(); let nextId = 0;
  const strPrint = v => {
    let h = v.length ^ 0x7f4a7c15, n = 0;
    for (; n + 1 < v.length; n += 2) h = Math.imul(h ^ (v.charCodeAt(n) | v.charCodeAt(n + 1) << 16), 16777619);
    if (n < v.length) h = Math.imul(h ^ v.charCodeAt(n), 16777619);
    return h ^ h >>> 15;
  };
  const mix = x => {
    x = Math.imul(x, 0xcc9e2d51); x = (x << 15) | (x >>> 17); x = Math.imul(x, 0x1b873593);
    let h = PS[0] ^ x; h = (h << 13) | (h >>> 19); PS[0] = Math.imul(h, 5) + 0xe6546b64;
  };
  const refPrint = (v, depth) => {
    PS[1]++;
    switch (typeof v) {
      case "number": if (v !== v) mix(1); else { f64[0] = v; mix(u32[0] ^ Math.imul(u32[1], 0x9e3779b1)); } return;
      case "string": mix(strPrint(v)); return;
      case "boolean": mix(v ? 4 : 5); return;
      case "undefined": mix(6); return;
      case "object": if (v === null) { mix(7); return; } if (depth <= 12) break;
      default: mix(8); mix(typeof v === "bigint" ? Number(BigInt.asIntN(32, v)) : typeof v === "symbol" ? 12 : (ids.get(v) || (ids.set(v, ++nextId), nextId))); return;
    }
    if (Array.isArray(v)) { PS[1]++; mix(9); mix(v.length); for (let n = 0; n < v.length; n++) refPrint(v[n], depth + 1); return; }
    mix(10);
    for (const k in v) { PS[1]++; mix(strPrint(k)); refPrint(v[k], depth + 1); }
    PS[1]++; mix(11);
  };
  const refSnapshot = i => {
    PS[0] = 0x811c9dc5; PS[1] = 0; refPrint(i, 0);
    const n = PS[1]; let h = PS[0] ^ n;
    h = Math.imul(h ^ h >>> 16, 0x85ebca6b); h = Math.imul(h ^ h >>> 13, 0xc2b2ae35); h ^= h >>> 16;
    return (h >>> 0) * PRINT_SIZE + Math.min(n, PRINT_SIZE - 1);
  };

  const {d: doc} = makeWaffleBenchmarkBoard(30);
  doc.items.forEach((item, k) => {
    if (item.kind === "part") item.pinNets = {1: "N" + k % 64, 2: "N" + (k + 1) % 64};
    else if (item.kind !== "track") item.net = "N" + k % 64;
  });
  for (const item of doc.items) {
    assert.equal(WaffleCanvas.contentPrint(item), refSnapshot(item), `bit-for-bit snapshot parity for ${item.id}`);
  }
  // Edge cases: -0, NaN, null/undefined, sparse arrays, depth 12/13, prototype keys, long strings, bigint, non-object
  let deep11 = {leaf: 1}; for (let k = 0; k < 10; k++) deep11 = {d: k, next: deep11};
  const edgeCases = [
    null, undefined, 0, -0, NaN, "hello", true, false, [1, 2, [3, 4]],
    {id: "e1", kind: "track", points: [[0, -0], [NaN, 1], [2, 3]]},
    {id: "e2", kind: "via", a: null, b: undefined, c: true, d: false, big: 1234567890123456789n},
    {id: "e3", kind: "label", text: "x".repeat(200), ["k".repeat(80)]: "long-key", toString: "v", constructor: "c"},
    JSON.parse('{"id":"e4","kind":"pad","__proto__":{"p":1},"x":0}'),
    {id: "e5", kind: "part", points: [, [1, 2]], bounds: [1, 2, 3, 4], deep11},
  ];
  for (const v of edgeCases) {
    assert.equal(WaffleCanvas.contentPrint(v), refSnapshot(v), `bit-for-bit edge snapshot parity`);
  }
  // Depth > 12 identity: distinct objects differ, same object matches
  const leafA = {x: 1}, leafB = {x: 1};
  const wrap13 = leaf => { let o = leaf; for (let k = 0; k < 13; k++) o = {n: o}; return o; };
  assert.notEqual(WaffleCanvas.contentPrint(wrap13(leafA)), WaffleCanvas.contentPrint(wrap13(leafB)), "depth > 12 distinguishes object identity");
  assert.equal(WaffleCanvas.contentPrint(wrap13(leafA)), WaffleCanvas.contentPrint(wrap13(leafA)), "depth > 12 stable for same object");
}

// ---- 3. canvas.js: objectBox, drawPad/drawBoard fast paths, deterministic ctxCalls, LOD & invalidation ----
{
  const {d: doc, defs} = makeWaffleBenchmarkBoard(40);
  doc.items.forEach((item, k) => {
    if (item.kind === "part") item.pinNets = {1: "N" + k % 64, 2: "N" + (k + 1) % 64};
    else if (item.kind !== "track") item.net = "N" + k % 64;
  });
  // Add edge-case pads (slotted, tented, 45deg, unrotated roundrect, custom poly, padStack)
  const extraPads = [
    {id: "p-rr", kind: "pad", x: 10, y: 10, w: 1.2, h: 0.8, angle: 0, layer: "Top", shape: "roundrect"},
    {id: "p-el", kind: "pad", x: 12, y: 10, w: 1.4, h: 0.7, angle: 0, layer: "Top", shape: "ellipse"},
    {id: "p-slot", kind: "pad", x: 14, y: 10, w: 2.0, h: 1.0, drill: 0.5, slotLength: 1.4, slotAngle: 30, angle: 0, layer: "Multi", shape: "obround"},
    {id: "p-tent", kind: "via", x: 16, y: 10, diameter: 0.6, drill: 0.8, tent: true, layer: "Multi"},
    {id: "p-poly", kind: "pad", x: 18, y: 10, w: 1, h: 1, angle: 25, layer: "Top", shape: "custom", poly: [[-1, -0.5], [1, -0.5], [0.5, 1], [-0.5, 1]]},
    {id: "p-stack", kind: "pad", x: 20, y: 10, w: 1, h: 1, drill: 0.4, layer: "Multi", stackMode: "full", padStack: {Top: {w: 2.2, h: 1.4, shape: "rect"}, Bottom: {w: 1.2, h: 1.2, shape: "circle"}}},
  ];
  doc.items.push(...extraPads);

  const noop = () => {};
  let ctxCalls = {};
  const makeCtx = () => ({
    globalAlpha: 1, strokeStyle: "", fillStyle: "", lineWidth: 1, lineCap: "butt", lineJoin: "miter", font: "", textAlign: "left", textBaseline: "alphabetic",
    save: () => { ctxCalls.save = (ctxCalls.save || 0) + 1; },
    restore: () => { ctxCalls.restore = (ctxCalls.restore || 0) + 1; },
    setTransform: noop,
    translate: () => { ctxCalls.translate = (ctxCalls.translate || 0) + 1; },
    rotate: () => { ctxCalls.rotate = (ctxCalls.rotate || 0) + 1; },
    scale: noop, beginPath: noop, moveTo: noop, lineTo: noop, closePath: noop, arc: noop, ellipse: noop, rect: noop, roundRect: noop,
    fill: () => { ctxCalls.fill = (ctxCalls.fill || 0) + 1; },
    stroke: () => { ctxCalls.stroke = (ctxCalls.stroke || 0) + 1; },
    fillRect: noop, clearRect: noop, clip: noop, setLineDash: noop, fillText: noop, strokeText: noop,
    measureText: () => ({width: 10}), getTransform: () => ({a: 1, b: 0, c: 0, d: 1, e: 0, f: 0})
  });

  const canvas = {isConnected: true, width: 1200, height: 800, getContext: () => makeCtx(), getBoundingClientRect: () => ({width: 1200, height: 800})};
  const view = WaffleCanvas.create(canvas);
  view.fit(doc, defs, "board");
  const I = view.internals();

  // Verify objectBox parity for vias/pads against A.bounds(A.itemPoints(...)) + drill overhang
  for (const item of doc.items) {
    if (item.kind !== "pad" && item.kind !== "via") continue;
    if (item.padStack || item.poly || (item.drill > 0 && item.slotLength > item.drill)) continue;
    const got = I.itemBox(doc, defs, item);
    const land = A.bounds(A.itemPoints(item, null, "pcb"));
    const r = (item.drill || 0) * (item.tent ? 0.6 : 0.5);
    const want = [Math.min(land[0], item.x - r), Math.min(land[1], item.y - r), Math.max(land[2], item.x + r), Math.max(land[3], item.y + r)];
    approxBox(got, want, 1e-12, `objectBox ${item.id}`);
  }

  // Deterministic 2D render metrics (1606 items: 1066 tracks, 267 vias, 134 rotated pads, 133 parts + 6 extra pads)
  ctxCalls = {};
  view.render(doc, defs, {noReuse: true});
  assert.equal(ctxCalls.save, ctxCalls.restore, "balanced ctx.save / ctx.restore");
  // Without fast paths, 1066 tracks + 267 vias + 266 footprint roundrect pads alone add ~1600+ saves (>2200 total).
  assert.ok(ctxCalls.save < 750, `expected < 750 ctx.save calls on 1606-item 2D board, got ${ctxCalls.save}`);
  assert.ok(ctxCalls.translate < 750, `expected < 750 ctx.translate calls on 1606-item 2D board, got ${ctxCalls.translate}`);
  // At overview scale (default ref labels sub-threshold), part labels skip save/restore too.
  view.zoom(0.25);
  ctxCalls = {};
  view.render(doc, defs, {noReuse: true});
  assert.equal(ctxCalls.save, ctxCalls.restore, "balanced ctx.save / ctx.restore at overview zoom");
  assert.ok(ctxCalls.save < 580, `expected < 580 ctx.save calls at overview zoom, got ${ctxCalls.save}`);
  view.fit(doc, defs, "board");

  // Verify cache invalidation on in-place edit, undo, and document switch
  const scene0 = I.sync(doc, defs);
  const track = doc.items.find(i => i.kind === "track");
  const oldX = track.points[0][0];
  track.points[0][0] = oldX + 1.5;
  WaffleCanvas.edited(false);
  const scene1 = I.sync(doc, defs);
  assert.equal(scene1.delta?.changed.length, 1, "in-place track point mutation detected by snapshot");
  assert.equal(scene1.delta.changed[0], track);

  // Undo back to original coordinate
  track.points[0][0] = oldX;
  WaffleCanvas.edited(false);
  const scene2 = I.sync(doc, defs);
  assert.equal(scene2.delta?.changed.length, 1, "undo track point mutation detected by snapshot");
  assert.equal(scene2.prints.get(track), WaffleCanvas.contentPrint(track), "snapshot matches fresh print after undo");

  // Document switch rebuilds cleanly
  const other = A.sheet("pcb", "Other");
  other.items.push({id: "v1", kind: "via", x: 5, y: 6, diameter: 0.8, drill: 0.4, layer: "Multi"});
  const sceneOther = I.sync(other, defs);
  assert.equal(sceneOther.doc, other);
  assert.equal(sceneOther.prints.size, 1);
  approxBox(sceneOther.boxes.get(other.items[0]), [4.6, 5.6, 5.4, 6.4], 1e-12, "other doc via box");

  // Paint order parity with and without LOD batches (using lightweight Path2D mock)
  const prevP2D = globalThis.Path2D, prevDM = globalThis.DOMMatrix;
  try {
    globalThis.DOMMatrix = class DOMMatrix {};
    globalThis.Path2D = class Path2D { moveTo(){} lineTo(){} closePath(){} arc(){} ellipse(){} rect(){} roundRect(){} addPath(){} };
    const noLodOrder = I.paintOrder(doc, defs, {});
    I.lodForce = true;
    const lodOrder = I.paintOrder(doc, defs, {});
    assert.deepEqual(lodOrder, noLodOrder, "paintOrder with LOD matches unbatched paintOrder");
    // Also verify zoomed-in paintOrder and selected part
    view.zoom(10);
    I.lodForce = false;
    const zoomNoLod = I.paintOrder(doc, defs, {selected: doc.items.find(i => i.kind === "part").id});
    I.lodForce = true;
    const zoomLod = I.paintOrder(doc, defs, {selected: doc.items.find(i => i.kind === "part").id});
    assert.deepEqual(zoomLod, zoomNoLod, "zoomed paintOrder with selection matches");
  } finally {
    I.lodForce = null;
    globalThis.Path2D = prevP2D;
    globalThis.DOMMatrix = prevDM;
  }
}

console.log("PASS canvas-2d-model-perf: model rotation/itemPoints, bit-for-bit contentPrint, objectBox, 2D drawBoard save/restore reduction, and LOD order parity");
