"use strict";
// Regression & parity suite for fast rowBasisSteps / sumBasisSteps / signInkSteps hashing
// and non-blocking live verifying() deferral (issue #717).
// Run: node tests/pcb/pour-signature-fast.cjs
const assert = require("node:assert/strict");
require("../support/follow.cjs").page({runs: true});
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["model", "parts", "spatial", "sch-objects", "hierarchy",
  "board-shape", "stackup", "impedance", "pcb-pours", "pcb-appearance", "pcb-text-rich", "pcb-text",
  "vectorize", "altium-rules", "pcb-draw", "component-classes", "design-query-record",
  "design-query-parser", "design-query-context", "design-query-geometry", "design-query-index",
  "design-query", "query", "net-intent", "signals", "rules", "viastack", "undo-store", "edit-summary",
  "polygon-pour"]) require(appFile(name + ".js"));
require("./dense-board.js");

const A = Waffle, P = WafflePolygonPour, U = WaffleUndoStore, J = WaffleJournal, R = WaffleRules, Q = WaffleDesignQueryRecord;
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const clone = x => JSON.parse(JSON.stringify(x));

// Reference uncached signature via a fresh clone and a clean version-6 / mirror / packed pass.
function freshSignatures(doc, defs, options = {}) {
  return P.polygonSignatures(clone(doc), defs, options);
}
function drainSteps(doc, defs, options, chunk) {
  const g = P.polygonSignatureSteps(doc, defs, options, chunk);
  let r = g.next();
  while (!r.done) r = g.next();
  return r.value;
}
function packBoard(doc) {
  const copy = clone(doc), table = WafflePackedBoard.make();
  copy.items = copy.items.map(row => table.add(row));
  return copy;
}

// 1. Every single field in geometryFields (in exact order) changes the signature, and plain/warm/mirror/packed/sliced agree.
{
  const project = WaffleSignals.attach(A.project("All geometry fields"));
  const doc = project.documents.find(d => d.kind === "pcb"), defs = new Map();
  doc.outline = rect(-10, -10, 60, 60);
  const pour = P.make(rect(0, 0, 50, 50), {id: "p1", layer: "Top", net: "GND", removeDeadCopper: false});
  const baseRow = {id: "probe", kind: "pad", x: 10, y: 10, w: 1, h: 1, shape: "rect", layer: "Top", net: "SIG"};
  doc.items = [baseRow, pour];
  const baseSig = freshSignatures(doc, defs, {project}).p1;

  // Probe every field of geometryFields (except kind/id which are always present and tested by variation below).
  const fieldProbes = [
    ["kind", "via"], ["id", "probe2"], ["x", 10.123456789123], ["y", -0], ["angle", 45],
    ["points", [[5, 5], [15, 15]]], ["points", [[5, 5], [15, 15.123456789123]]], ["points", []],
    ["points", [["not-a-num", 5], [15, 15]]], ["outline", rect(5, 5, 12, 12)],
    ["arc", {kind: "arc", c: [10, 10], r: 3, start: 0, end: 90}], ["fillRect", [5, 5, 8, 8]],
    ["sourcePour", "sp1"], ["number", "2"], ["ref", "R9"], ["slotLength", 1.2], ["slotAngle", 30],
    ["holeOnly", true], ["roundrectRadiusRatio", .25], ["w", 1.5], ["h", 1.5], ["width", .4],
    ["diameter", 1.1], ["drill", .5], ["shape", "oval"], ["layer", "Bottom"], ["fromLayer", "Top"],
    ["toLayer", "Bottom"], ["plated", false], ["net", "VCC"], ["pinNets", {1: "VCC", 2: "GND"}],
    ["closed", true], ["fill", true], ["size", 1.4], ["text", "CU"], ["keepout", true],
    ["cutout", true], ["planeVoid", true], ["keepoutRestrictions", {copper: true}],
    ["stackMode", "custom"], ["padStack", {Top: {w: 1.3, h: 1.3}}], ["backdrill", {diameter: .9}],
    ["tent", {top: true}], ["ipc4761", "II"],
  ];
  for (const [key, val] of fieldProbes) {
    const d = clone(doc), row = d.items[0];
    row[key] = val;
    const sPlain = P.polygonSignatures(d, defs, {project});
    const sWarm = P.polygonSignatures(d, defs, {project});
    const sFresh = freshSignatures(d, defs, {project});
    const sMirror = P.polygonSignatures(clone(d), defs, {project, mirrorSignatures: new WeakMap()});
    const sPacked = P.polygonSignatures(packBoard(d), defs, {project});
    const sPackedMir = P.polygonSignatures(packBoard(d), defs, {project, mirrorSignatures: new WeakMap()});
    const sSliced = drainSteps(clone(d), defs, {project}, 1);
    const sV5 = P.polygonSignatures(clone(d), defs, {project, signatureVersion: 5});
    const sV5Packed = P.polygonSignatures(packBoard(d), defs, {project, signatureVersion: 5});
    assert.deepEqual(sWarm, sPlain, key + ": warm matches plain");
    assert.deepEqual(sFresh, sPlain, key + ": fresh matches plain");
    assert.deepEqual(sMirror, sPlain, key + ": mirror matches plain");
    assert.deepEqual(sPacked, sPlain, key + ": packed matches plain");
    assert.deepEqual(sPackedMir, sPlain, key + ": packed mirror matches plain");
    assert.deepEqual(sSliced, sPlain, key + ": sliced matches plain");
    assert.deepEqual(sV5Packed, sV5, key + ": v5 packed matches v5 plain");
    if (key !== "y") assert.notEqual(sPlain.p1, baseSig, key + " must affect signature");
    // In-place mutation back to original value must be detected by rowWord / sigValid.
    delete row[key];
    if (key in baseRow) row[key] = baseRow[key];
    assert.equal(P.polygonSignatures(d, defs, {project}).p1, baseSig, key + ": restored in place");
  }
  console.log("ok - all 41 geometryFields match across plain, warm, mirror, packed, sliced, v5 and in-place mutation");
}

// 2. Rich multi-layer board: netted/netless pours, cutouts, keepouts, thermal reliefs, scoped clearance rules,
//    copper text, rotated footprint with pads + copper shapes + unplated hole, Undo/Redo, and rule edits.
{
  const project = WaffleSignals.attach(A.project("Rich parity"));
  const doc = project.documents.find(d => d.kind === "pcb");
  doc.stackup = {layers: [{name: "Top", type: "signal"}, {name: "Inner 1", type: "signal"}, {name: "Inner 2", type: "signal"}, {name: "Bottom", type: "signal"}]};
  doc.outline = rect(0, 0, 80, 60);
  const fpDef = {
    id: "fp-rich", kind: "component", name: "RICH",
    footprint: {
      name: "RICH_FP",
      pads: [
        {number: "1", x: -2, y: 0, w: 1.2, h: 1.2, shape: "rect", layer: "Top", drill: .5, plated: true},
        {number: "2", x: 2, y: 0, w: 1.2, h: 1.2, shape: "circle", layer: "Multi", drill: .6, plated: false},
        {number: "3", x: 0, y: 2, w: 1.0, h: 1.4, shape: "roundrect", roundrectRadiusRatio: .2, layer: "Bottom", padStack: {Top: {w: .8, h: .8}}},
      ],
      shapes: [
        {kind: "path", layer: "Silk", width: .15, points: [[-3, -2], [3, -2]]},
        {kind: "path", layer: "Top", width: .3, points: [[-2, 0], [-2, -1.5]]},
        {kind: "path", layer: "Multi", width: .2, points: [[1, 1], [2, 1]]},
        {kind: "text", layer: "Top", x: -1, y: 3, size: 1, text: "T1"},
      ],
    },
  };
  project.library.push(fpDef);
  const defs = new Map([[fpDef.id, fpDef]]);
  WaffleProjectRules.edit(project, book => {
    const base = book.list.find(r => r.type === "clearance" && Q.isAll(r.scope));
    base.gap = .25; base.priority = 2;
    book.list.push({...base, id: "net-vcc", name: "VCC Clearance", priority: 1, gap: .45, scope: Q.selector("net", "VCC"), scope2: Q.selector("all")});
    const connBase = book.list.find(r => r.type === "polygonConnect");
    if (connBase) book.list.push({...connBase, id: "conn-gnd", name: "GND Relief", enabled: true, priority: 1, scope: Q.selector("net", "GND"), style: "relief"});
  });

  const track = {id: "t1", kind: "track", layer: "Top", net: "VCC", width: .25, points: [[5, 5], [25, 10], [45, 5]]};
  const arcTrack = {id: "ta", kind: "track", layer: "Top", net: "SIG", width: .2, points: [[15, 25], [25, 35]], arc: {kind: "arc", c: [15, 35], r: 10, start: 270, end: 360}};
  const via = {id: "v1", kind: "via", x: 30, y: 20, diameter: .8, drill: .4, layer: "Multi", net: "GND"};
  const unplated = {id: "u1", kind: "pad", x: 40, y: 25, w: 1, h: 1, drill: .8, plated: false, layer: "Multi", net: ""};
  const part = {id: "u2", kind: "part", def: fpDef.id, ref: "U1", layer: "Top", x: 20, y: 20, angle: 37, pinNets: {1: "GND", 2: "VCC", 3: "SIG"}};
  const label = {id: "lbl", kind: "label", layer: "Top", x: 50, y: 12, size: 1.2, text: "REV1"};
  const keepout = {id: "ko", kind: "track", layer: "Top", width: .3, keepout: true, keepoutRestrictions: {copper: true}, points: [[55, 5], [65, 15]]};
  const cutout = P.make(rect(10, 40, 20, 50), {id: "cut1", layer: "Top", cutout: true});
  const pTopGnd = P.make(rect(2, 2, 75, 55), {id: "p-top-gnd", layer: "Top", net: "GND", pourIndex: 0, removeDeadCopper: false});
  const pTopVcc = P.make(rect(40, 2, 78, 55), {id: "p-top-vcc", layer: "Top", net: "VCC", pourIndex: 1, removeDeadCopper: false, fillMode: "hatched"});
  const pInner = P.make(rect(2, 2, 75, 55), {id: "p-in1", layer: "Inner 1", net: "", pourIndex: 2, removeDeadCopper: false});
  const pBot = P.make(rect(2, 2, 75, 55), {id: "p-bot", layer: "Bottom", net: "GND", pourIndex: 3, removeDeadCopper: false});
  doc.items = [track, arcTrack, via, unplated, part, label, keepout, cutout, pTopGnd, pTopVcc, pInner, pBot];

  P.apply(doc, defs, {project});
  U.reset(); J.touch(project); J.sync(project);
  const history = [], future = [];

  const verifyAll = tag => {
    const sLive = P.polygonSignatures(doc, defs, {project});
    const sFresh = freshSignatures(doc, defs, {project});
    const sMir = P.polygonSignatures(clone(doc), defs, {project, mirrorSignatures: new WeakMap()});
    const sPacked = P.polygonSignatures(packBoard(doc), defs, {project, mirrorSignatures: new WeakMap()});
    const sSliced = drainSteps(clone(doc), defs, {project}, 3);
    const sKept = P._internal.signedKept(doc, defs, project);
    assert.deepEqual(sLive, sFresh, tag + ": live vs fresh");
    assert.deepEqual(sMir, sFresh, tag + ": mirror vs fresh");
    assert.deepEqual(sPacked, sFresh, tag + ": packed vs fresh");
    assert.deepEqual(sSliced, sFresh, tag + ": sliced vs fresh");
    if (sKept) assert.deepEqual(sKept.signatures, sFresh, tag + ": keptSigning vs fresh");
    return sFresh;
  };

  const s0 = verifyAll("initial");
  // Edit track, Undo, Redo
  const m1 = U.mark(project);
  J.duringEdit(() => { track.points = [[5, 6], [25, 11], [45, 6]]; });
  U.checkpoint(history, future, m1, "Move track");
  J.record(project, {doc, items: [track]});
  const s1 = verifyAll("after track move");
  assert.notEqual(s1["p-top-gnd"], s0["p-top-gnd"]);

  // Edit part rotation, label text, clearance rule
  const m2 = U.mark(project);
  J.duringEdit(() => { part.angle = 90; label.text = "REV2"; });
  U.checkpoint(history, future, m2, "Rotate part + label");
  J.record(project, {doc, items: [part, label]});
  const s2 = verifyAll("after part+label edit");
  assert.notEqual(s2["p-top-gnd"], s1["p-top-gnd"]);

  const m3 = U.mark(project);
  J.duringEdit(() => { WaffleProjectRules.edit(project, book => { book.list.find(r => r.id === "net-vcc").gap = .6; }); });
  U.checkpoint(history, future, m3, "Rule edit");
  J.record(project);
  const s3 = verifyAll("after rule edit");
  assert.notEqual(s3["p-top-vcc"], s2["p-top-vcc"]);

  assert.ok(U.jump(history, future, U.mark(project), -1)); J.touch(project);
  assert.deepEqual(verifyAll("undo rule"), s2);
  assert.ok(U.jump(history, future, U.mark(project), -1)); J.touch(project);
  assert.deepEqual(verifyAll("undo part+label"), s1);
  assert.ok(U.jump(history, future, U.mark(project), -1)); J.touch(project);
  assert.deepEqual(verifyAll("undo track"), s0);
  assert.ok(U.jump(history, future, U.mark(project), 1)); J.touch(project);
  assert.deepEqual(verifyAll("redo track"), s1);
  U.reset();
  console.log("ok - rich multi-layer board parity across edits, rules, Undo/Redo and keptSigning");
}

// 3. Dense 25.6k board parity (4 poured polygons + 10 overlapping polygons): plain, warm, mirror, packed, sliced.
{
  const {d, defs} = makeWaffleBenchmarkBoard();
  const project = A.project("Dense parity");
  project.documents = [d]; project.library = [...defs.values()];
  d.items.forEach((item, k) => {
    if (item.kind === "part") item.pinNets = {1: "N" + k % 64, 2: "N" + (k + 1) % 64};
    else if (item.kind !== "track") item.net = "N" + k % 64;
  });
  [["Top", "GND", rect(1, 1, 180, 270)], ["Top", "VCC", rect(180, 1, 367, 270)],
    ["Bottom", "GND", rect(1, 1, 367, 140)], ["Bottom", "VCC", rect(1, 140, 367, 270)]]
    .forEach(([layer, net, outline], pourIndex) => d.items.push(P.make(outline, {layer, net, pourIndex, removeDeadCopper: false})));
  const c1 = clone(d);
  const sPlain = P.polygonSignatures(c1, defs, {project});
  const sWarm = P.polygonSignatures(c1, defs, {project});
  const sMirror = P.polygonSignatures(clone(d), defs, {project, mirrorSignatures: new WeakMap()});
  const sPacked = P.polygonSignatures(packBoard(d), defs, {project, mirrorSignatures: new WeakMap()});
  const sSliced = drainSteps(clone(d), defs, {project}, 1500);
  assert.deepEqual(sWarm, sPlain, "dense: warm matches plain");
  assert.deepEqual(sMirror, sPlain, "dense: mirror matches plain");
  assert.deepEqual(sPacked, sPlain, "dense: packed matches plain");
  assert.deepEqual(sSliced, sPlain, "dense: sliced matches plain");
  // Add 6 more overlapping polygons (10 total) and check parity across all modes.
  for (let k = 4; k < 10; k++) {
    d.items.push(P.make(rect(1, 1, 367, 270), {layer: k % 2 ? "Bottom" : "Top", net: "N" + k, pourIndex: k, removeDeadCopper: false}));
  }
  const s10Plain = P.polygonSignatures(clone(d), defs, {project});
  const s10Mir = P.polygonSignatures(clone(d), defs, {project, mirrorSignatures: new WeakMap()});
  const s10Sliced = drainSteps(clone(d), defs, {project}, 1500);
  assert.equal(Object.keys(s10Plain).length, 10);
  assert.deepEqual(s10Mir, s10Plain, "dense 10-poly: mirror matches plain");
  assert.deepEqual(s10Sliced, s10Plain, "dense 10-poly: sliced matches plain");
  console.log("ok - 25.6k dense board (4 and 10 polygons) bit-for-bit parity across plain, warm, mirror, packed, sliced");
}

// 4. Live-mode verifying() defers cold signature scan off pcb draw and wakes redraw when refill finishes.
require("../support/async-suite.cjs")(async () => {
  const project = WaffleSignals.attach(A.project("Verifying deferral"));
  const doc = project.documents.find(d => d.kind === "pcb"), defs = new Map();
  doc.outline = rect(0, 0, 40, 30);
  const via = {id: "v1", kind: "via", x: 10, y: 10, diameter: .8, drill: .4, layer: "Multi", net: "GND"};
  const pour = P.make(rect(2, 2, 35, 25), {id: "p1", layer: "Top", net: "GND", removeDeadCopper: false});
  doc.items = [via, pour];
  P.apply(doc, defs, {project});

  // Simulate reopening saved board with current copper (no stateMemo, no live.cache).
  const reopened = clone(project), board = reopened.documents.find(d => d.kind === "pcb");
  let revision = 0, redraws = 0, syncSignings = 0;
  const host = {
    project: () => reopened, doc: () => board, defs: () => defs, revision: () => revision,
    isDirty: () => false, info() {}, registerAction() {}, invalidate() {},
    redraw() { redraws++; }, on: () => () => {}, selection: () => [], drag: () => null,
    derive(fn) { fn(); revision++; }
  };
  const prevHost = globalThis.WaffleNavHost;
  const realSign = globalThis.WafflePCBPours.signScopeLayers;
  globalThis.WafflePCBPours = {...globalThis.WafflePCBPours, signScopeLayers(...args) { syncSignings++; return realSign(...args); }};
  try {
    P.live.reset();
    globalThis.WaffleNavHost = host;
    WaffleFollowHost.attach(host);
    P.live.useWorker(false);
    P.live.setMode("live");
    P.live.attach(host);

    // Clear any cached state as after adopt/showProject, then call verifying() as pcb draw does.
    syncSignings = 0; redraws = 0;
    const first = P.verifying(board, defs);
    assert.equal(first, true, "verifying() defers cold live board to background refill");
    assert.equal(syncSignings, 0, "verifying() performs ZERO synchronous signature scans on pcb draw");

    // Wait for the background refill (refillInPage) to verify copper and wake redraw.
    for (let k = 0; k < 200 && redraws === 0; k++) await new Promise(r => setTimeout(r, 10));
    assert.ok(redraws > 0, "background refill wakes redraw after verifying current copper");

    // Now on the redraw, verifying() hits live.cache (fromLive) with ZERO synchronous signature scans!
    syncSignings = 0;
    const after = P.verifying(board, defs);
    assert.equal(after, false, "verifying() returns false once refill confirmed copper is current");
    assert.equal(syncSignings, 0, "post-refill verifying() hits live.cache with ZERO signature scans");

    // Also verify switching to manual mode while waiting clears the wait and wakes redraw.
    const reopened2 = clone(project), board2 = reopened2.documents.find(d => d.kind === "pcb");
    const host2 = {...host, project: () => reopened2, doc: () => board2};
    P.live.reset();
    globalThis.WaffleNavHost = host2;
    WaffleFollowHost.attach(host2);
    P.live.useWorker(false);
    P.live.setMode("live");
    P.live.attach(host2);
    redraws = 0;
    assert.equal(P.verifying(board2, defs), true);
    P.live.setMode("manual");
    assert.ok(redraws > 0, "switching to manual mode while verifying wakes redraw");
    assert.equal(P.verifying(board2, defs), false, "manual mode inspects synchronously and sees current copper");
  } finally {
    globalThis.WafflePCBPours = {...globalThis.WafflePCBPours, signScopeLayers: realSign};
    P.live.reset();
    globalThis.WaffleNavHost = prevHost;
  }
  console.log("ok - live verifying() defers synchronous signature scan off pcb draw and wakes redraw");

  // 5. regionWords LRU/allBounds, signHoleSteps readsLayer, sharedTable.ink & V5/V6 non-clobber, and pcb-pours hashing boundaries.
  {
    const Pc = WafflePCBPours;
    // 5a. sortKeys boundary (16 vs 17 reverse-sorted keys) and mixTaggedStr multi-digit lengths (0, 1, 9, 10, 99, 100).
    for (const n of [0, 1, 15, 16, 17, 32]) {
      const ks = Array.from({length: n}, (_, i) => "k" + String(n - i).padStart(2, "0")), got = ks.slice();
      Pc.sortKeys(got);
      assert.deepEqual(got, ks.slice().sort(), "sortKeys parity at n=" + n);
    }
    for (const len of [0, 1, 9, 10, 99, 100]) {
      const s = "a".repeat(len), wA = new Int32Array([2166136261, 5381]), wB = new Int32Array([2166136261, 5381]);
      Pc.mixTaggedStr(wA, s);
      Pc.mixStr(wB, "s" + len + ":" + s);
      assert.deepEqual([...wA], [...wB], "mixTaggedStr matches mixStr at length " + len);
    }
    // 5b. regionWords: 75 overlapping pours (past old 64-entry LRU cliff), exact rb[1] === ay0 & rb[0] === ax0 boundary (falsifying > vs >=), old=true/false, corrupt r.data, and in-place invalidation.
    const rProj = A.project("RegionWordsLRU"), rBoard = rProj.documents.find(d => d.kind === "pcb");
    rBoard.outline = rect(0, 0, 140, 140);
    const bigPoly = P.make(rect(1, 1, 139, 139), {id: "p-big", net: "GND", layer: "Top", priority: 0, removeDeadCopper: false});
    const smallPolys = [];
    for (let i = 0; i < 75; i++) {
      const gx = 10 + (i % 10) * 11, gy = 10 + Math.floor(i / 10) * 11;
      smallPolys.push(P.make(rect(gx, gy, gx + 8, gy + 8), {id: "p-s-" + i, net: "N" + (i % 3), layer: "Top", priority: i + 1, removeDeadCopper: false}));
    }
    // p-wrap populates entry.full (strictly encloses exactRegion with occupied=false); p-touch has area=[ax0, ay0, ...] matching exactRegion's [rb[0], rb[1]] exactly so occupied=true!
    const wrapPoly = P.make(rect(2, 2, 138, 138), {id: "p-wrap", net: "VCC", layer: "Top", priority: 79, removeDeadCopper: false});
    const touchPoly = P.make(rect(20, 20, 120, 120), {id: "p-touch", net: "VCC", layer: "Top", priority: 80, removeDeadCopper: false});
    rBoard.items = [bigPoly, ...smallPolys, wrapPoly, touchPoly];
    const rDefs = new Map();
    P.apply(rBoard, rDefs, {project: rProj, reuse: false});
    let touchBasis = null;
    P.polygonSignatures(rBoard, rDefs, {project: rProj, keepBasis: b => { touchBasis = b; }});
    const touchArea = touchBasis.find(b => b.p.id === "p-touch").area;
    const exactRegion = Pc.region([rect(touchArea[0], touchArea[1], touchArea[0] + 5, touchArea[1] + 5)], "Top", "GND");
    exactRegion.polygon = "p-big";
    rBoard.pcbDrawing.pours.push(exactRegion);
    const shared = {}, mirror = new WeakMap();
    const sV6a = P.polygonSignatures(rBoard, rDefs, {project: rProj, sharedTable: shared, mirrorSignatures: mirror});
    const sV6b = P.polygonSignatures(rBoard, rDefs, {project: rProj, sharedTable: shared, mirrorSignatures: mirror});
    const sFresh = freshSignatures(rBoard, rDefs, {project: rProj});
    assert.deepEqual(sV6a, sFresh, "75-pour regionWords V6 pass 1 (with rb[1]===ay0 boundary) matches fresh");
    assert.deepEqual(sV6b, sFresh, "75-pour regionWords V6 pass 2 (warm cache) matches fresh");
    // V5 pass (old=true) isolation from V6 full cache.
    const sV5 = P.polygonSignatures(rBoard, rDefs, {project: rProj, signatureVersion: 5});
    assert.deepEqual(sV5, freshSignatures(rBoard, rDefs, {project: rProj, signatureVersion: 5}), "regionWords V5 matches fresh V5");
    // In-place mutation of region invalidates regionHashes entry.
    const origNet = exactRegion.net;
    exactRegion.net = "MUTATED_NET";
    const sMut = P.polygonSignatures(rBoard, rDefs, {project: rProj});
    assert.deepEqual(sMut, freshSignatures(rBoard, rDefs, {project: rProj}), "in-place region mutation invalidates regionWords cache");
    exactRegion.net = origNet;
    // Corrupt r.data falls back cleanly.
    const corruptRegion = {layer: "Top", net: "GND", polygon: "p-big", bounds: [6, 6, 10, 10], count: 1, data: "not-valid-base64!!!"};
    rBoard.pcbDrawing.pours.push(corruptRegion);
    assert.deepEqual(P.polygonSignatures(rBoard, rDefs, {project: rProj}), freshSignatures(rBoard, rDefs, {project: rProj}), "corrupt region data matches fresh");
    rBoard.pcbDrawing.pours.pop();
    // 5c. heldSteps V5/V6 non-clobber on sharedTable (pass mirrorSignatures so rowBasisSteps genuinely populates sharedMix.version === 6 and V5 fallback must preserve it!).
    const mixedBoard = clone(rBoard);
    mixedBoard.pcbDrawing.pourSignatures = {"p-s-0": sV5["p-s-0"], "p-s-1": sV6a["p-s-1"]};
    mixedBoard.pcbDrawing.pourSignatureVersion = 5;
    const sharedMix = {}, mirrorMix = new WeakMap();
    const mixPass1 = P.polygonSignatures(mixedBoard, rDefs, {project: rProj, sharedTable: sharedMix, mirrorSignatures: mirrorMix});
    assert.equal(sharedMix.version, 6, "V6 pass populates sharedMix.version=6 and V5 fallback inside heldSteps must not overwrite it to 5");
    const mixPass2 = P.polygonSignatures(mixedBoard, rDefs, {boardOnly: true, sharedTable: sharedMix, mirrorSignatures: mirrorMix});
    assert.equal(sharedMix.version, 6, "boardOnly pass preserves sharedMix.version=6");
    assert.deepEqual(mixPass1, freshSignatures(mixedBoard, rDefs, {project: rProj}), "mixed V5/V6 pass 1 matches fresh");
    assert.deepEqual(mixPass2, freshSignatures(mixedBoard, rDefs, {boardOnly: true}), "mixed V5/V6 boardOnly pass 2 matches fresh");
    // 5d. signHoleSteps readsLayer (single-layer drilled pad -> bare hole on opposite layer) + sharedTable.ink (copper label with static vs dynamic {project.name}).
    for (const dynamicText of [false, true]) {
      for (const layerRule of [false, true]) {
        const hProj = A.project("HoleAndInk"), hBoard = clone(hProj.documents.find(d => d.kind === "pcb"));
        hBoard.outline = rect(0, 0, 30, 30);
        hBoard.items = [
          {id: "pad-h", kind: "pad", x: 10, y: 10, w: 2, h: 2, drill: 1, shape: "circle", layer: "Top", net: "VCC"},
          {id: "txt-1", kind: "label", layer: "Bottom", x: 15, y: 15, angle: 0, size: 1.5, text: dynamicText ? "{project.name}" : "STATIC"},
          P.make(rect(1, 1, 29, 29), {id: "poly-h", net: "GND", layer: "Bottom", removeDeadCopper: false}),
        ];
        hProj.rules = R.create();
        for (const r of hProj.rules.list) if (r.type === "clearance") r.priority = 5;
        hProj.rules.list.unshift({id: "cl-test", type: "clearance", name: "Test", comment: "", enabled: true, priority: 1, gap: 0.4,
          scope: layerRule ? {languageVersion: 1, source: "object where outerLayer"} : Q.selector("net", "VCC"), scope2: Q.selector("all")});
        const sh = {}, mir = new WeakMap(), hDefs = new Map();
        const sigProj = P.polygonSignatures(hBoard, hDefs, {project: hProj, sharedTable: sh, mirrorSignatures: mir});
        assert.equal(sh.holes.size, 1, "single-layer drilled pad populates sh.holes");
        assert.equal(sh.ink.rows.size, 1, "copper label populates sh.ink.rows");
        assert.equal(sh.ink.fields, dynamicText, "sh.ink.fields reflects dynamic vs static label text");
        assert.equal(sh.ink.project, hProj, "sh.ink.project records hProj on project pass");
        const inkBeforeBoardOnly = sh.ink;
        const sigBoard = P.polygonSignatures(hBoard, hDefs, {boardOnly: true, sharedTable: sh, mirrorSignatures: mir});
        if (!dynamicText) assert.equal(sh.ink, inkBeforeBoardOnly, "static copper label reuses sh.ink across boardOnly pass");
        else { assert.notEqual(sh.ink, inkBeforeBoardOnly, "dynamic copper label recomputes sh.ink on boardOnly pass"); assert.equal(sh.ink.project, undefined); }
        assert.deepEqual(sigProj, freshSignatures(hBoard, hDefs, {project: hProj}), "hole/ink project parity dyn=" + dynamicText + " layer=" + layerRule);
        assert.deepEqual(sigBoard, freshSignatures(hBoard, hDefs, {boardOnly: true}), "hole/ink boardOnly parity dyn=" + dynamicText + " layer=" + layerRule);
      }
    }
    console.log("ok - regionWords LRU/allBounds, heldSteps V5/V6 non-clobber, signHoleSteps readsLayer, sharedTable.ink, and hashing boundaries");
  }
});
