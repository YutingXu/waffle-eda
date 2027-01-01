"use strict";

// Polygon Slice, Combine and Subtract unit tests (Issue #239 Task 5).
// Covers winding normalization (CW+CCW without XOR cancellation), slice (straight,
// concave multi-piece, multi-segment polyline, non-zero gap, missed, self-crossing,
// powerPlane, locked, shelved), combine (overlapping, edge-touching, C-shape hole->cutout,
// disjoint, layer/net mismatch, stripped old copper), subtract (notch, bisect, interior
// hole->cutout, full-cover refused, different-net allowed, cutter preserved, non-overlapping,
// locked/shelved), and Waffle.validate(project) on every mutated board.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "spatial", "pcb-appearance", "pcb-pours", "pcb-import", "rules", "polygon-pour", "connectivity", "connectivity-live", "undo-store"]) {
  require(appFile(m + ".js"));
}
if (!globalThis.performance) globalThis.performance = require("node:perf_hooks").performance;

const PP = WafflePolygonPour;
const ok = (c, msg) => assert.ok(c, msg);

function near(a, b, eps, msg) {
  ok(Math.abs(a - b) <= eps, `${msg} (got ${a}, want ${b} ±${eps})`);
}
function ringArea(pts) {
  let s = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) s += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1];
  return s / 2;
}
function flatRingArea(r) {
  let s = 0;
  const n = r.length >> 1;
  for (let i = 0, j = n - 1; i < n; j = i++) s += r[2 * j] * r[2 * i + 1] - r[2 * i] * r[2 * j + 1];
  return s / 2;
}
function regionArea(reg) {
  const rs = PP.rings(reg);
  return Math.abs(flatRingArea(rs[0])) - rs.slice(1).reduce((s, r) => s + Math.abs(flatRingArea(r)), 0);
}
const totalCopper = (doc, id) => (doc.pcbDrawing?.pours || [])
  .filter(r => id == null || r.polygon === id)
  .reduce((s, r) => s + regionArea(r), 0);

const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const rectCW = (x0, y0, x1, y1) => [[x0, y0], [x0, y1], [x1, y1], [x1, y0]];
const via = (id, x, y, net) => ({id, kind: "via", x, y, diameter: .8, drill: .4, layer: "Multi", net});

function makeProject(items, extra = {}) {
  const proj = Waffle.project("PolygonBooleanTest");
  const doc = proj.documents.find(d => d.kind === "pcb") || Waffle.pcb("Board");
  if (!proj.documents.includes(doc)) proj.documents.push(doc);
  doc.grid = 1;
  doc.outline = rect(0, 0, 80, 60);
  doc.items = items;
  Object.assign(doc, extra);
  return proj;
}
const getBoard = proj => proj.documents.find(d => d.kind === "pcb");
function validateProject(project) {
  Waffle.validate(project);
}

// ------------------------------------------------------------ 1. orientPositive
{
  const ccw = rect(0, 0, 10, 10);
  const cw = rectCW(0, 0, 10, 10);
  ok(ringArea(ccw) > 0, "rect helper has positive signed area");
  ok(ringArea(cw) < 0, "rectCW helper has negative signed area");
  ok(ringArea(PP.orientPositive(ccw)) > 0, "orientPositive keeps positive ring");
  ok(ringArea(PP.orientPositive(cw)) > 0, "orientPositive flips negative ring");
  near(ringArea(PP.orientPositive(cw)), 100, 1e-6, "orientPositive preserves area");
  // Flat array & closing duplicate point
  const flatDup = [0, 0, 0, 10, 10, 10, 10, 0, 0, 0];
  const norm = PP.orientPositive(flatDup);
  assert.equal(norm.length, 4, "orientPositive cleans closing duplicate");
  near(ringArea(norm), 100, 1e-6, "orientPositive handles flat CW input");
}

// ----------------------------------- 2. Opposite-winding CW + CCW Combine & Subtract
{
  // Without winding normalization, CW + CCW in booleanMm cancels to 0 (XOR hole in overlap)!
  const pA = PP.make(rect(5, 5, 25, 25), {id: "pA", name: "GND_A", net: "GND", layer: "Top", pourIndex: 0});
  const pB = PP.make(rectCW(15, 5, 35, 25), {id: "pB", name: "GND_B", net: "GND", layer: "Top", pourIndex: 1});
  ok(ringArea(pA.points) > 0 && ringArea(pB.points) < 0, "setup has opposite windings");
  const proj = makeProject([via("v1", 10, 15, "GND"), pA, pB]);
  const doc = getBoard(proj);
  PP.apply(doc, new Map(), {project: proj});

  const res = PP.combinePolygons(doc, new Map(), ["pA", "pB"], {project: proj});
  assert.equal(res.ok, true, "CW + CCW combine succeeds");
  assert.equal(res.primaryId, "pA");
  assert.deepEqual(res.removedIds, ["pB"]);
  assert.equal(res.cutouts.length, 0, "no spurious XOR hole from opposite windings");
  const merged = doc.items.find(i => i.id === "pA");
  ok(merged && !doc.items.some(i => i.id === "pB"), "primary kept, secondary removed");
  near(Math.abs(ringArea(merged.points)), 600, 1e-3, "combined area is 30x20 = 600 mm² (no XOR cancellation)");
  ok(!(doc.pcbDrawing?.pours || []).some(r => r.polygon === "pB"), "old copper for removed pB stripped");
  near(totalCopper(doc, "pA"), 600, 1e-2, "repoured copper covers full 600 mm²");
  validateProject(proj);
}
{
  // Opposite-winding Subtract: CW target minus CCW cutter
  const target = PP.make(rectCW(5, 5, 35, 25), {id: "t1", name: "GND", net: "GND", layer: "Top", pourIndex: 0});
  const cutter = PP.make(rect(20, 10, 40, 20), {id: "c1", name: "VCC", net: "+3V3", layer: "Top", pourIndex: 1});
  const proj = makeProject([via("v1", 10, 15, "GND"), via("v2", 30, 15, "+3V3"), target, cutter]);
  const doc = getBoard(proj);
  PP.apply(doc, new Map(), {project: proj});

  const res = PP.subtractPolygons(doc, new Map(), "t1", ["c1"], {project: proj});
  assert.equal(res.ok, true, "CW target minus CCW cutter succeeds");
  near(Math.abs(ringArea(target.points)), 600 - 150, 1e-3, "subtracted area is 600 - 150 = 450 mm²");
  ok(doc.items.some(i => i.id === "c1"), "cutter preserved");
  validateProject(proj);
}

// ------------------------------------------------------------ 3. Slice tests
// 3a. Straight slice (outside-to-outside & edge-to-edge)
{
  const p = PP.make(rect(10, 10, 30, 30), {id: "s1", name: "GND", net: "GND", layer: "Top", pourIndex: 0, connectOverrides: {"v1": "direct"}});
  const proj = makeProject([via("v1", 15, 20, "GND"), via("v2", 25, 20, "GND"), p]);
  const doc = getBoard(proj);
  PP.apply(doc, new Map(), {project: proj});

  // Cut at x = 18 -> left piece width 8 (area 160), right piece width 12 (area 240, larger -> keeps s1)
  const res = PP.slicePolygons(doc, new Map(), [[18, 5], [18, 35]], {project: proj});
  assert.equal(res.ok, true, "straight slice succeeds");
  assert.deepEqual(res.sliced, ["s1"]);
  assert.equal(res.created.length, 1);
  const orig = doc.items.find(i => i.id === "s1");
  const clone = doc.items.find(i => i.id === res.created[0]);
  near(Math.abs(ringArea(orig.points)), 240, 1e-3, "largest piece updates original in place");
  near(Math.abs(ringArea(clone.points)), 160, 1e-3, "smaller piece is cloned");
  assert.equal(orig.name, "GND", "original keeps name");
  assert.equal(clone.name, "GND_2", "clone gets suffixed name");
  assert.equal(clone.net, "GND", "clone keeps net");
  assert.equal(clone.pourIndex, orig.pourIndex, "clone gets adjacent pourIndex");
  assert.deepEqual(clone.connectOverrides, {v1: "direct"}, "clone copies connectOverrides");
  ok(clone.connectOverrides !== orig.connectOverrides, "connectOverrides cloned by value");
  ok(totalCopper(doc, orig.id) > 200 && totalCopper(doc, clone.id) > 120, "both pieces repoured");
  validateProject(proj);
}
// 3b. Edge-to-edge cut (endpoints sitting directly on polygon boundary)
{
  const pieces = PP.slicePolygonPoints(rect(0, 0, 20, 10), [[10, 0], [10, 10]], 0);
  assert.equal(pieces.length, 2, "edge-to-edge cut splits cleanly");
  near(Math.abs(ringArea(pieces[0].outline)) + Math.abs(ringArea(pieces[1].outline)), 200, 1e-3, "edge-to-edge preserves total area");
}
// 3c. Concave U-shape multi-piece slice (1 straight line cuts into 3 pieces)
{
  const uShape = [[0, 0], [30, 0], [30, 20], [20, 20], [20, 8], [10, 8], [10, 20], [0, 20]];
  // Total area = 30*20 - 10*12 = 600 - 120 = 480
  // Horizontal line y = 14 cuts both legs -> 1 top arch (area 30*14 - 10*6 = 360) + 2 bottom leg tips (10*6 = 60 each)
  const pieces = PP.slicePolygonPoints(uShape, [[-5, 14], [35, 14]], 0);
  assert.equal(pieces.length, 3, "concave U-shape splits into 3 pieces");
  const areas = pieces.map(p => Math.abs(ringArea(p.outline))).sort((a, b) => b - a);
  near(areas[0], 360, 1e-2, "top arch area");
  near(areas[1], 60, 1e-2, "leg tip 1 area");
  near(areas[2], 60, 1e-2, "leg tip 2 area");
}
// 3d. Multi-segment L-shaped polyline slice
{
  const pieces = PP.slicePolygonPoints(rect(0, 0, 20, 20), [[10, -5], [10, 10], [25, 10]], 0);
  assert.equal(pieces.length, 2, "L-shaped polyline splits square into 2");
  const areas = pieces.map(p => Math.abs(ringArea(p.outline))).sort((a, b) => b - a);
  near(areas[0], 300, 1e-2, "L-shaped larger piece = 300 mm²");
  near(areas[1], 100, 1e-2, "corner square = 100 mm²");
}
// 3e. Non-zero gap slice (kerf width = 2 mm) & gap wider than polygon refused
{
  const p = PP.make(rect(10, 10, 30, 30), {id: "g1", net: "GND", layer: "Top", pourIndex: 0});
  const proj = makeProject([via("v1", 13, 20, "GND"), via("v2", 27, 20, "GND"), p]);
  const doc = getBoard(proj);
  const res = PP.slicePolygons(doc, new Map(), [[20, 5], [20, 35]], {gap: 2, project: proj});
  assert.equal(res.ok, true, "non-zero gap slice succeeds");
  assert.equal(res.created.length, 1);
  const a1 = Math.abs(ringArea(doc.items.find(i => i.id === "g1").points));
  const a2 = Math.abs(ringArea(doc.items.find(i => i.id === res.created[0]).points));
  near(a1, 180, 1e-2, "half 1 = 9x20 = 180 mm²");
  near(a2, 180, 1e-2, "half 2 = 9x20 = 180 mm²");
  validateProject(proj);

  // Gap wider than polygon (gap = 50 mm on 9 mm wide half) -> refused cleanly, nothing deleted
  const before = JSON.stringify(doc.items);
  const tooWide = PP.slicePolygons(doc, new Map(), [[15, 5], [15, 35]], {ids: ["g1"], gap: 50, project: proj});
  assert.equal(tooWide.ok, false, "gap wider than polygon refused");
  assert.equal(tooWide.reason, "empty");
  assert.equal(JSON.stringify(doc.items), before, "doc untouched when gap consumes polygon");
}
// 3f. Missed cut & self-intersecting cut line
{
  const p = PP.make(rect(10, 10, 30, 30), {id: "m1", net: "GND", layer: "Top"});
  const proj = makeProject([p]);
  const doc = getBoard(proj);
  const snap = JSON.stringify(doc);
  // Line completely outside (even though its infinite extension WOULD pass through y=20!)
  const missed = PP.slicePolygons(doc, new Map(), [[40, 20], [50, 20]], {project: proj});
  assert.equal(missed.ok, false);
  assert.equal(missed.reason, "missed");
  assert.equal(JSON.stringify(doc), snap, "missed cut makes no edits");

  // Line stopping strictly inside polygon (zero gap) -> no split
  const halfIn = PP.slicePolygons(doc, new Map(), [[5, 20], [20, 20]], {project: proj});
  assert.equal(halfIn.ok, false);
  assert.equal(halfIn.reason, "missed");

  // Self-intersecting cut line
  const selfX = PP.slicePolygons(doc, new Map(), [[5, 15], [35, 25], [35, 15], [5, 25]], {project: proj});
  assert.equal(selfX.ok, false);
  assert.equal(selfX.reason, "self-intersecting");
}
// 3g. Power plane split preserves powerPlane metadata
{
  const plane = PP.make(rect(5, 5, 45, 35), {
    id: "pl1", name: "GND_PLANE", net: "GND", layer: "Inner 1", pourIndex: 0,
    powerPlane: {sourceLayer: "PLANE1", pad: {expansion: .5, airGap: .3, width: .25, entries: 4}}
  });
  const proj = makeProject([via("v1", 15, 20, "GND"), via("v2", 35, 20, "GND"), plane], {
    stackup: {layers: [{key: "Top", type: "Signal"}, {key: "Inner 1", type: "Plane"}, {key: "Bottom", type: "Signal"}]}
  });
  const doc = getBoard(proj);
  const res = PP.slicePolygons(doc, new Map(), [[25, 0], [25, 40]], {project: proj});
  assert.equal(res.ok, true, "powerPlane slice succeeds");
  const c = doc.items.find(i => i.id === res.created[0]);
  assert.deepEqual(c.powerPlane, plane.powerPlane, "powerPlane preserved on split piece");
  ok(c.powerPlane !== plane.powerPlane, "powerPlane cloned by value");
  validateProject(proj);
}
// 3h. Locked & shelved slice guards
{
  const lockedPoly = PP.make(rect(5, 5, 25, 25), {id: "lk1", net: "GND", layer: "Top", locked: true});
  const shelvedPoly = PP.make(rect(35, 5, 55, 25), {id: "sh1", net: "GND", layer: "Top", shelved: true});
  const proj = makeProject([via("v1", 40, 15, "GND"), lockedPoly, shelvedPoly]);
  const doc = getBoard(proj);

  const lkRes = PP.slicePolygons(doc, new Map(), [[15, 0], [15, 30]], {project: proj});
  assert.equal(lkRes.ok, false);
  assert.equal(lkRes.reason, "locked");
  assert.deepEqual(lkRes.skippedLocked, ["lk1"]);

  const shRes = PP.slicePolygons(doc, new Map(), [[45, 0], [45, 30]], {project: proj});
  assert.equal(shRes.ok, true, "shelved pour can be sliced");
  const shClone = doc.items.find(i => i.id === shRes.created[0]);
  assert.equal(shelvedPoly.shelved, true, "original stays shelved");
  assert.equal(shClone.shelved, true, "clone stays shelved");
  assert.equal(shRes.repoured.length, 0, "shelved pours are NOT repoured");
  assert.equal(doc.pcbDrawing?.pours, undefined, "no copper generated for shelved pours");
  validateProject(proj);
}
// 3i. Concave U-shape right-arm-only zero-gap slice -> 2 pieces (NOT 3, left arm untouched)
{
  const uPour = [[0, 0], [40, 0], [40, 40], [30, 40], [30, 10], [10, 10], [10, 40], [0, 40]];
  // Total area = 40*40 - 20*30 = 1000. Right arm x in [30,40], y in [10,40].
  // Cut [[25,25],[45,25]] crosses only the right arm -> cap 10*15 = 150, remainder = 850.
  const pieces = PP.slicePolygonPoints(uPour, [[25, 25], [45, 25]], 0);
  assert.equal(pieces.length, 2, "U-shape right-arm zero-gap slice yields 2 pieces, not 3");
  const areas = pieces.map(p => Math.abs(ringArea(p.outline))).sort((a, b) => b - a);
  near(areas[0], 850, 1e-2, "main U-body with untouched left arm = 850 mm²");
  near(areas[1], 150, 1e-2, "sliced right arm cap = 150 mm²");
}
// 3j. U-shape with narrow 0.5 mm bay: gap = 0.2 starting on inner edge must NOT clip left arm
{
  const narrowU = [[0, 0], [20, 0], [20, 40], [10.5, 40], [10.5, 10], [10, 10], [10, 40], [0, 40]];
  // Total area = 20*40 - 0.5*30 = 785. Right arm width = 9.5 (x in [10.5, 20]).
  // Cut starts directly on right arm inner edge at [10.5, 25] to [25, 25], gap = 0.2.
  const pieces = PP.slicePolygonPoints(narrowU, [[10.5, 25], [25, 25]], 0.2);
  assert.equal(pieces.length, 2, "narrow-bay gapped slice starting on inner edge yields 2 pieces");
  const areas = pieces.map(p => Math.abs(ringArea(p.outline))).sort((a, b) => b - a);
  // Right arm cap: 9.5 * 14.9 = 141.55; main U-body: 785 - 9.5 * 15.1 = 641.55 (left arm untouched!).
  near(areas[1], 9.5 * 14.9, 0.2, "right arm cap area");
  near(areas[0], 785 - 9.5 * 15.1, 0.2, "left arm untouched in main body");
}
// 3k. Converging 3-segment keyhole cut with gap = 0 -> 2 pieces (NOT invalid)
{
  const pieces = PP.slicePolygonPoints(rect(0, 0, 20, 20), [[8, -2], [5, 10], [15, 10], [12, -2]], 0);
  assert.equal(pieces.length, 2, "converging 3-segment keyhole cut yields 2 pieces");
  const areas = pieces.map(p => Math.abs(ringArea(p.outline))).sort((a, b) => b - a);
  // Inner trapezoid: base on y=0 from 7.5..12.5 (width 5), top on y=10 from 5..15 (width 10), height 10 -> area 75.
  near(areas[0], 325, 1e-2, "outer polygon area = 325 mm²");
  near(areas[1], 75, 1e-2, "inner keyhole trapezoid area = 75 mm²");
}
// 3l. Tiny positive gaps (gap = 0.02 mm and gap = 1e-9 mm) + clone metadata stripping + exports
{
  const pSmall = PP.slicePolygonPoints(rect(0, 0, 20, 20), [[10, -2], [10, 22]], 0.02);
  assert.equal(pSmall.length, 2, "tiny gap = 0.02 mm splits into 2 pieces");
  near(Math.abs(ringArea(pSmall[0].outline)) + Math.abs(ringArea(pSmall[1].outline)), 400 - 0.02 * 20, 0.05, "gap = 0.02 mm removes 0.4 mm² band");

  const pTiny = PP.slicePolygonPoints(rect(0, 0, 20, 20), [[10, -2], [10, 22]], 1e-9);
  assert.equal(pTiny.length, 2, "sub-2e-6 gap = 1e-9 mm treated as zero-gap and splits into 2 pieces");
  near(Math.abs(ringArea(pTiny[0].outline)) + Math.abs(ringArea(pTiny[1].outline)), 400, 1e-2, "1e-9 mm gap preserves full 400 mm²");

  // Exported geometry helpers
  assert.equal(PP.polylineSelfIntersects([[0, 0], [10, 10], [10, 0], [0, 10]]), true);
  assert.equal(PP.polylineSelfIntersects([[0, 0], [10, 0], [10, 10]]), false);
  assert.equal(PP.pointInPoly(5, 5, rect(0, 0, 10, 10)), 1);
  assert.equal(PP.pointInPoly(0, 5, rect(0, 0, 10, 10)), 0);
  assert.equal(PP.pointInPoly(15, 5, rect(0, 0, 10, 10)), -1);

  // Clone strips import provenance fields
  const src = PP.make(rect(0, 0, 20, 20), {id: "prov1", net: "GND", layer: "Top", kicadUuid: "u-1", altiumSourceId: "a-1", kicadSourceId: "k-1", sourcePourOver: {style: 1, sameNet: true}});
  const proj = makeProject([via("v1", 5, 10, "GND"), via("v2", 15, 10, "GND"), src]);
  const doc = getBoard(proj);
  const res = PP.slicePolygons(doc, new Map(), [[10, -2], [10, 22]], {project: proj});
  assert.equal(res.ok, true);
  const cl = doc.items.find(i => i.id === res.created[0]);
  assert.equal(cl.kicadUuid, undefined);
  assert.equal(cl.altiumSourceId, undefined);
  assert.equal(cl.kicadSourceId, undefined);
  assert.equal(cl.sourcePourOver, undefined);
}

// ------------------------------------------------------------ 4. Combine tests
// 4a. Edge-touching polygons combine into 1
{
  const a = PP.make(rect(5, 5, 20, 20), {id: "e1", net: "GND", layer: "Top", pourIndex: 0});
  const b = PP.make(rect(20, 5, 35, 20), {id: "e2", net: "GND", layer: "Top", pourIndex: 1});
  const proj = makeProject([via("v1", 10, 10, "GND"), a, b]);
  const doc = getBoard(proj);
  PP.apply(doc, new Map(), {project: proj});

  const res = PP.combinePolygons(doc, new Map(), ["e1", "e2"], {primaryId: "e2", project: proj});
  assert.equal(res.ok, true, "edge-touching combine succeeds");
  assert.equal(res.primaryId, "e2", "explicit primaryId inherited");
  assert.deepEqual(res.removedIds, ["e1"]);
  near(Math.abs(ringArea(doc.items.find(i => i.id === "e2").points)), 450, 1e-2, "edge-touching area = 30x15 = 450");
  ok(!(doc.pcbDrawing?.pours || []).some(r => r.polygon === "e1"), "removed pour copper stripped");
  validateProject(proj);
}
// 4b. C-shape + closing bar -> interior hole emitted as cutout: true
{
  const cShape = PP.make([[5, 5], [25, 5], [25, 10], [10, 10], [10, 20], [25, 20], [25, 25], [5, 25]], {id: "c1", net: "GND", layer: "Top", pourIndex: 0});
  const bar = PP.make(rect(20, 5, 25, 25), {id: "bar", net: "GND", layer: "Top", pourIndex: 1});
  const proj = makeProject([via("v1", 7, 7, "GND"), cShape, bar]);
  const doc = getBoard(proj);
  PP.apply(doc, new Map(), {project: proj});

  const res = PP.combinePolygons(doc, new Map(), ["c1", "bar"], {project: proj});
  assert.equal(res.ok, true, "C-shape + bar combine succeeds");
  assert.equal(res.cutouts.length, 1, "interior hole emitted as cutout");
  const cut = doc.items.find(i => i.id === res.cutouts[0]);
  assert.equal(cut.kind, "polygon");
  assert.equal(cut.cutout, true);
  assert.equal(cut.layer, "Top");
  assert.equal(cut.closed, true);
  assert.equal(cut.width, 0);
  near(Math.abs(ringArea(cut.points)), 100, 1e-2, "hole cutout is 10x10 = 100 mm²");
  // Outer ring is 20x20 = 400; with 10x10 cutout, poured copper is ~300 mm²
  near(totalCopper(doc, "c1"), 300, 1, "repoured copper excludes emitted hole cutout");
  validateProject(proj);
}
// 4c. Combine guards: disjoint, layer mismatch, net mismatch, locked
{
  const a = PP.make(rect(5, 5, 15, 15), {id: "a", net: "GND", layer: "Top"});
  const bDisjoint = PP.make(rect(30, 5, 40, 15), {id: "b", net: "GND", layer: "Top"});
  const cLayer = PP.make(rect(10, 5, 20, 15), {id: "c", net: "GND", layer: "Bottom"});
  const dNet = PP.make(rect(10, 5, 20, 15), {id: "d", net: "+3V3", layer: "Top"});
  const eLocked = PP.make(rect(10, 5, 20, 15), {id: "e", net: "GND", layer: "Top", locked: true});
  const proj = makeProject([a, bDisjoint, cLayer, dNet, eLocked]);
  const doc = getBoard(proj);
  const snap = JSON.stringify(doc.items);

  assert.equal(PP.combinePolygons(doc, new Map(), ["a", "b"], {project: proj}).reason, "disjoint");
  assert.equal(PP.combinePolygons(doc, new Map(), ["a", "c"], {project: proj}).reason, "layer-mismatch");
  assert.equal(PP.combinePolygons(doc, new Map(), ["a", "d"], {project: proj}).reason, "net-mismatch");
  assert.equal(PP.combinePolygons(doc, new Map(), ["a", "e"], {project: proj}).reason, "locked");
  assert.equal(JSON.stringify(doc.items), snap, "failed combines leave document untouched");
}
// 4d. Combine forming a hole around another pour on the same layer splits into hole-free pieces (preserves interior pour copper!)
{
  const cShape = PP.make([[5, 5], [35, 5], [35, 12], [12, 12], [12, 28], [35, 28], [35, 35], [5, 35]], {id: "c2", name: "GND", net: "GND", layer: "Top", pourIndex: 0});
  const bar = PP.make(rect(28, 5, 35, 35), {id: "bar2", net: "GND", layer: "Top", pourIndex: 1});
  const inner = PP.make(rect(15, 15, 25, 25), {id: "in3v3", name: "3V3", net: "+3V3", layer: "Top", pourIndex: 2});
  const proj = makeProject([via("v1", 8, 8, "GND"), via("v2", 32, 32, "GND"), via("v3", 20, 20, "+3V3"), cShape, bar, inner]);
  const doc = getBoard(proj);
  PP.apply(doc, new Map(), {project: proj});

  const res = PP.combinePolygons(doc, new Map(), ["c2", "bar2"], {project: proj});
  assert.equal(res.ok, true, "combine around existing pour succeeds");
  assert.equal(res.cutouts.length, 0, "does not emit layer-wide cutout over overlapping interior pour");
  ok(res.created.length >= 1, "splits holed combined outline into hole-free pieces");
  ok(totalCopper(doc, "in3v3") > 50, "interior +3V3 pour copper preserved");
  ok(totalCopper(doc, "c2") > 0, "combined primary GND piece has copper");
  validateProject(proj);
}

// ------------------------------------------------------------ 5. Subtract tests
// 5a. Notch & different-net allowed & cutter preserved
{
  const target = PP.make(rect(5, 5, 35, 35), {id: "gnd", name: "GND", net: "GND", layer: "Top", pourIndex: 0});
  const cutter = PP.make(rect(25, 15, 45, 25), {id: "pwr", name: "3V3", net: "+3V3", layer: "Top", pourIndex: 1, locked: true});
  const proj = makeProject([via("v1", 10, 10, "GND"), via("v2", 38, 20, "+3V3"), target, cutter]);
  const doc = getBoard(proj);
  PP.apply(doc, new Map(), {project: proj});

  const res = PP.subtractPolygons(doc, new Map(), "gnd", ["pwr"], {project: proj});
  assert.equal(res.ok, true, "different-net subtract with locked cutter succeeds");
  assert.equal(res.created.length, 0);
  assert.equal(res.cutouts.length, 0);
  near(Math.abs(ringArea(target.points)), 900 - 100, 1e-2, "notch removes 10x10 = 100 mm²");
  assert.deepEqual(cutter.points, rect(25, 15, 45, 25), "cutter outline untouched");
  validateProject(proj);
}
// 5b. Bisect (cutter splits target into 2 pieces)
{
  const target = PP.make(rect(5, 5, 45, 25), {id: "t", name: "GND", net: "GND", layer: "Top", pourIndex: 0});
  const cutter = PP.make(rect(20, 0, 26, 30), {id: "cut", net: "+5V", layer: "Top", pourIndex: 1});
  const proj = makeProject([via("v1", 10, 15, "GND"), via("v2", 38, 15, "GND"), target, cutter]);
  const doc = getBoard(proj);
  PP.apply(doc, new Map(), {project: proj});

  const res = PP.subtractPolygons(doc, new Map(), "t", ["cut"], {project: proj});
  assert.equal(res.ok, true, "bisecting subtract succeeds");
  assert.equal(res.created.length, 1, "creates second polygon piece");
  const clone = doc.items.find(i => i.id === res.created[0]);
  // Right half x: 26..45 -> width 19, area 380 (larger -> keeps id "t"); left half x: 5..20 -> width 15, area 300
  near(Math.abs(ringArea(target.points)), 380, 1e-2, "larger half keeps target id");
  near(Math.abs(ringArea(clone.points)), 300, 1e-2, "smaller half cloned");
  assert.equal(clone.name, "GND_2");
  ok(doc.items.some(i => i.id === "cut"), "cutter preserved");
  validateProject(proj);
}
// 5c. Interior hole -> splits into hole-free pieces (does NOT emit layer-wide cutout that erases cutter copper)
{
  const target = PP.make(rect(5, 5, 45, 45), {id: "outer", name: "GND", net: "GND", layer: "Top", pourIndex: 0});
  const cutter = PP.make(rect(15, 15, 25, 25), {id: "inner", name: "3V3", net: "+3V3", layer: "Top", pourIndex: 1});
  const proj = makeProject([via("v1", 8, 8, "GND"), via("v2", 38, 38, "GND"), via("v3", 20, 20, "+3V3"), target, cutter]);
  const doc = getBoard(proj);
  PP.apply(doc, new Map(), {project: proj});

  const res = PP.subtractPolygons(doc, new Map(), "outer", ["inner"], {project: proj});
  assert.equal(res.ok, true, "interior hole subtract succeeds");
  assert.equal(res.cutouts.length, 0, "emits no layer-wide cutout over cutter");
  ok(res.created.length >= 1, "splits holed outer pour into hole-free polygon pieces");
  const outerPieces = res.resultIds.map(id => doc.items.find(i => i.id === id));
  const sumArea = outerPieces.reduce((s, p) => s + Math.abs(ringArea(p.points)), 0);
  near(sumArea, 1600 - 100, 1e-2, "split outer pieces cover exact 1500 mm² area");
  ok(doc.items.some(i => i.id === "inner"), "cutter preserved");
  ok(totalCopper(doc, "inner") > 0, "interior cutter pour keeps its copper after subtraction");
  ok(totalCopper(doc, "outer") > 0, "outer target pour keeps its copper after subtraction");
  validateProject(proj);
}
// 5d. Subtract guards: full-cover refused, non-overlapping, layer mismatch, locked target
{
  const small = PP.make(rect(10, 10, 20, 20), {id: "sm", net: "GND", layer: "Top"});
  const cover = PP.make(rect(5, 5, 25, 25), {id: "cov", net: "+3V3", layer: "Top"});
  const far = PP.make(rect(50, 10, 60, 20), {id: "far", net: "+3V3", layer: "Top"});
  const bot = PP.make(rect(10, 10, 25, 25), {id: "bot", net: "+3V3", layer: "Bottom"});
  const locked = PP.make(rect(10, 10, 25, 25), {id: "lk", net: "GND", layer: "Top", locked: true});
  const proj = makeProject([small, cover, far, bot, locked]);
  const doc = getBoard(proj);
  const snap = JSON.stringify(doc.items);

  assert.equal(PP.subtractPolygons(doc, new Map(), "sm", ["cov"], {project: proj}).reason, "empty");
  assert.equal(PP.subtractPolygons(doc, new Map(), "sm", ["far"], {project: proj}).reason, "no-overlap");
  assert.equal(PP.subtractPolygons(doc, new Map(), "sm", ["bot"], {project: proj}).reason, "layer-mismatch");
  assert.equal(PP.subtractPolygons(doc, new Map(), "lk", ["cov"], {project: proj}).reason, "locked");
  assert.equal(JSON.stringify(doc.items), snap, "failed subtracts leave document untouched");
}

// ------------------------------------------------------------ 6. Slice interior hole must NOT erase unrelated overlapping pours
{
  // 6a. Targeted slice (opts.ids) producing an interior hole over an unrelated overlapping pour on the same layer
  const outer = PP.make(rect(5, 5, 55, 55), {id: "outer", name: "GND", net: "GND", layer: "Top", pourIndex: 1});
  const inner = PP.make(rect(20, 20, 40, 40), {id: "inner", name: "3V3", net: "+3V3", layer: "Top", pourIndex: 0});
  const proj = makeProject([via("v1", 8, 8, "GND"), via("v2", 52, 52, "GND"), via("v3", 30, 30, "+3V3"), outer, inner]);
  const doc = getBoard(proj);
  PP.apply(doc, new Map(), {project: proj});
  const innerBefore = totalCopper(doc, "inner");
  ok(innerBefore > 350, "inner +3V3 pour has full copper before slice");

  const res = PP.slicePolygons(doc, new Map(), [[22, 30], [38, 30]], {ids: ["outer"], gap: 2, project: proj});
  assert.equal(res.ok, true, "interior gapped slice succeeds");
  assert.equal(res.cutouts.length, 0, "slice must not emit layer-wide cutout over unrelated overlapping pour");
  near(totalCopper(doc, "inner"), innerBefore, 1e-2, "unrelated overlapping +3V3 pour keeps 100% of its copper");
  ok(res.created.length >= 1, "holed sliced polygon split into hole-free pieces");
  assert.equal(WaffleConnectivity.inspectFull(doc, new Map(), {project: proj}).airwires.length, 0, "Test 6a: 0 airwires in inspectFull across touching split pieces");
  assert.equal(WaffleConnectivity.inspect(doc, new Map(), undefined, {project: proj}).airwires.length, 0, "Test 6a: 0 airwires in live inspect across touching split pieces");
  assert.equal(WaffleRules.checkBoard(doc, new Map(), WaffleRules.defaults(), {project: proj}).violations.filter(v => v.type === "unrouted").length, 0, "Test 6a: 0 UnRoutedNet violations in DRC");
  validateProject(proj);

  // 6b. Locked overlapping pour on the same layer is skipped and must NOT be erased by a cutout from slicing outer
  const outer2 = PP.make(rect(5, 5, 55, 55), {id: "outer2", name: "GND", net: "GND", layer: "Top", pourIndex: 1});
  const lockedInner = PP.make(rect(20, 20, 40, 40), {id: "lockedInner", name: "5V", net: "+5V", layer: "Top", pourIndex: 0, locked: true});
  const proj2 = makeProject([via("v1", 8, 8, "GND"), via("v2", 52, 52, "GND"), via("v3", 30, 30, "+5V"), outer2, lockedInner]);
  const doc2 = getBoard(proj2);
  PP.apply(doc2, new Map(), {project: proj2});
  const lockedBefore = totalCopper(doc2, "lockedInner");
  const res2 = PP.slicePolygons(doc2, new Map(), [[22, 30], [38, 30]], {gap: 2, project: proj2});
  assert.equal(res2.ok, true, "unlocked outer sliced while locked inner skipped");
  assert.deepEqual(res2.skippedLocked, ["lockedInner"]);
  assert.equal(res2.cutouts.length, 0, "no layer-wide cutout emitted over locked overlapping pour");
  near(totalCopper(doc2, "lockedInner"), lockedBefore, 1e-2, "locked overlapping pour keeps 100% of its copper");
  validateProject(proj2);
}

// ------------------------------------------------------------ 7. Single-pour interior gapped slice keeps 1 polygon, dead-copper & connectivity
{
  // 7a. Single anchor + removeDeadCopper: true must keep ~100% copper (not bisect and erase 50%)
  const single = PP.make(rect(5, 5, 55, 55), {id: "sp1", name: "GND", net: "GND", layer: "Top", pourIndex: 0, removeDeadCopper: true});
  const proj = makeProject([via("v1", 10, 10, "GND"), single]);
  const doc = getBoard(proj);
  PP.apply(doc, new Map(), {project: proj});
  const before = totalCopper(doc, "sp1");
  near(before, 2500, 1, "initial single-pour copper is 50x50 = 2500 mm²");

  const res = PP.slicePolygons(doc, new Map(), [[22, 30], [38, 30]], {gap: 2, project: proj});
  assert.equal(res.ok, true, "single-pour interior gapped slice succeeds");
  assert.equal(res.created.length, 0, "single-pour interior slice does not bisect when no other pour overlaps the hole");
  assert.equal(res.cutouts.length, 1, "emits one hole cutout when no other pour overlaps");
  const after = totalCopper(doc, "sp1");
  // Slot hole is ~16x2 + pi*1^2 ~= 35.14 mm², so remaining copper must be ~2465 mm² (not ~1230 mm²!)
  ok(after > 2400 && after < 2480, `single-anchor removeDeadCopper keeps ~100% connected copper minus slot (got ${after.toFixed(1)})`);
  validateProject(proj);

  // 7b. Two anchors on opposite sides of the interior cut keep 0 airwires in WaffleConnectivity.inspect
  const dual = PP.make(rect(5, 5, 55, 55), {id: "sp2", name: "GND", net: "GND", layer: "Top", pourIndex: 0, removeDeadCopper: true});
  const proj2 = makeProject([via("v1", 10, 10, "GND"), via("v2", 50, 50, "GND"), dual]);
  const doc2 = getBoard(proj2);
  PP.apply(doc2, new Map(), {project: proj2});
  assert.equal(WaffleConnectivity.inspect(doc2, new Map(), undefined, {project: proj2}).airwires.length, 0, "0 airwires before interior slice");
  const res2 = PP.slicePolygons(doc2, new Map(), [[22, 30], [38, 30]], {gap: 2, project: proj2});
  assert.equal(res2.ok, true);
  assert.equal(res2.created.length, 0);
  assert.equal(res2.cutouts.length, 1);
  assert.equal(WaffleConnectivity.inspect(doc2, new Map(), undefined, {project: proj2}).airwires.length, 0, "0 airwires after single-pour interior slice");
  validateProject(proj2);
}

// ------------------------------------------------------------ 8. Unsplit-hole fallback refuses cleanly instead of dropping holes
{
  // 35 diagonal staggered decreasing interior cutters (no single x or y line hits two holes)
  // force splitHoledIsland past depth > 32, leaving unsplit holes.
  const target = PP.make(rect(0, 0, 220, 220), {id: "big", name: "GND", net: "GND", layer: "Top", pourIndex: 0});
  const cutters = [];
  for (let i = 0; i < 35; i++) {
    const x0 = 4 + i * 5.8, y0 = 4 + i * 5.8, w = 3.4 - i * 0.05, h = 2.4 - i * 0.03;
    cutters.push(PP.make(rect(x0, y0, x0 + w, y0 + h), {id: "c" + i, net: "+3V3", layer: "Top", pourIndex: i + 1}));
  }
  const proj = makeProject([via("v1", 2, 2, "GND"), target, ...cutters]);
  const doc = getBoard(proj);
  doc.outline = rect(0, 0, 240, 240);
  const snap = JSON.stringify(doc.items);
  const res = PP.subtractPolygons(doc, new Map(), "big", cutters.map(c => c.id), {project: proj});
  assert.equal(res.ok, false, "unsplit holed result must not silently drop remaining holes");
  assert.equal(res.reason, "split-failed");
  assert.equal(JSON.stringify(doc.items), snap, "document untouched on split-failed");
}

// ------------------------------------------------------------ 9. Same-net pour anchoring, touching connectivity, regionShape & shelved drop
{
  const checkConnected = (doc, proj, label) => {
    const full = WaffleConnectivity.inspectFull(doc, new Map(), {project: proj});
    const live = WaffleConnectivity.inspect(doc, new Map(), undefined, {project: proj});
    assert.equal(full.airwires.length, 0, label + ": 0 airwires in inspectFull");
    assert.equal(live.airwires.length, 0, label + ": 0 airwires in live inspect");
    // Also exercise connectivity-live overlay path with WaffleJournal
    const U = WaffleUndoStore, J = WaffleJournal;
    U.reset();
    U.mark(proj);
    J.touch(proj);
    const liveJ = WaffleConnectivity.inspect(doc, new Map(), J, {project: proj});
    assert.equal(liveJ.airwires.length, 0, label + ": 0 airwires in live overlay with journal");
    U.reset();
    const unrouted = WaffleRules.checkBoard(doc, new Map(), WaffleRules.defaults(), {project: proj}).violations.filter(v => v.type === "unrouted");
    assert.equal(unrouted.length, 0, label + ": 0 UnRoutedNet DRC violations");
  };

  // 9a. 1-anchor slicePolygons over overlapping pour (anchor in EITHER half) keeps ~100% connected GND copper
  for (const [label, vx, vy] of [["bottom-left", 8, 8], ["top-right", 52, 52]]) {
    const outer = PP.make(rect(5, 5, 55, 55), {id: "outer", name: "GND", net: "GND", layer: "Top", pourIndex: 1, removeDeadCopper: true});
    const inner = PP.make(rect(20, 20, 40, 40), {id: "inner", name: "3V3", net: "+3V3", layer: "Top", pourIndex: 0, removeDeadCopper: true});
    const proj = makeProject([via("v1", vx, vy, "GND"), via("v3", 30, 30, "+3V3"), outer, inner]);
    const doc = getBoard(proj);
    PP.apply(doc, new Map(), {project: proj});
    const gndBefore = totalCopper(doc, "outer");
    const res = PP.slicePolygons(doc, new Map(), [[22, 30], [38, 30]], {ids: ["outer"], gap: 2, project: proj});
    assert.equal(res.ok, true, "9a " + label + " slice ok");
    const gndAfter = res.resultIds.reduce((s, id) => s + totalCopper(doc, id), 0);
    ok(gndAfter > gndBefore * 0.95, `9a ${label}: 1-anchor slice keeps ~100% GND copper (got ${gndAfter.toFixed(1)} vs before ${gndBefore.toFixed(1)})`);
    assert.deepEqual(PP.stale(doc, new Map(), {project: proj}), [], "9a " + label + ": fresh after slice");
    validateProject(proj);
  }

  // 9b. 1-anchor combinePolygons over overlapping pour (anchor in EITHER half) keeps ~100% copper + 2-anchor connectivity
  for (const [label, vx, vy] of [["bottom-left", 8, 8], ["top-right", 32, 32]]) {
    const cShape = PP.make([[5, 5], [35, 5], [35, 12], [12, 12], [12, 28], [35, 28], [35, 35], [5, 35]], {id: "c2", name: "GND", net: "GND", layer: "Top", pourIndex: 1, removeDeadCopper: true});
    const bar = PP.make(rect(28, 5, 35, 35), {id: "bar2", net: "GND", layer: "Top", pourIndex: 2, removeDeadCopper: true});
    const inner = PP.make(rect(15, 15, 25, 25), {id: "in3v3", name: "3V3", net: "+3V3", layer: "Top", pourIndex: 0, removeDeadCopper: true});
    const proj = makeProject([via("v1", vx, vy, "GND"), via("v3", 20, 20, "+3V3"), cShape, bar, inner]);
    const doc = getBoard(proj);
    PP.apply(doc, new Map(), {project: proj});
    const res = PP.combinePolygons(doc, new Map(), ["c2", "bar2"], {project: proj});
    assert.equal(res.ok, true, "9b " + label + " combine ok");
    const gndAfter = res.resultIds.reduce((s, id) => s + totalCopper(doc, id), 0);
    // Outer 30x30=900 minus inner 16x16=256 -> ~644 mm²
    ok(gndAfter > 600, `9b ${label}: 1-anchor combine keeps ~100% GND copper (got ${gndAfter.toFixed(1)})`);
    assert.deepEqual(PP.stale(doc, new Map(), {project: proj}), [], "9b " + label + ": fresh after combine");
    validateProject(proj);
  }
  {
    const cShape = PP.make([[5, 5], [35, 5], [35, 12], [12, 12], [12, 28], [35, 28], [35, 35], [5, 35]], {id: "c2", name: "GND", net: "GND", layer: "Top", pourIndex: 1});
    const bar = PP.make(rect(28, 5, 35, 35), {id: "bar2", net: "GND", layer: "Top", pourIndex: 2});
    const inner = PP.make(rect(15, 15, 25, 25), {id: "in3v3", name: "3V3", net: "+3V3", layer: "Top", pourIndex: 0});
    const proj = makeProject([via("v1", 8, 8, "GND"), via("v2", 32, 32, "GND"), via("v3", 20, 20, "+3V3"), cShape, bar, inner]);
    const doc = getBoard(proj);
    PP.apply(doc, new Map(), {project: proj});
    const res = PP.combinePolygons(doc, new Map(), ["c2", "bar2"], {project: proj});
    assert.equal(res.ok, true);
    checkConnected(doc, proj, "9b combinePolygons 2-anchor");
  }

  // 9c. 1-anchor subtractPolygons over interior cutter (anchor in smaller OR larger half) + 2-anchor connectivity
  for (const [label, vx, vy] of [["smaller-half", 8, 8], ["larger-half", 38, 38]]) {
    const target = PP.make(rect(5, 5, 45, 45), {id: "outer", name: "GND", net: "GND", layer: "Top", pourIndex: 0, removeDeadCopper: true});
    const cutter = PP.make(rect(15, 15, 25, 25), {id: "inner", name: "3V3", net: "+3V3", layer: "Top", pourIndex: 1, removeDeadCopper: true});
    const proj = makeProject([via("v1", vx, vy, "GND"), via("v3", 20, 20, "+3V3"), target, cutter]);
    const doc = getBoard(proj);
    PP.apply(doc, new Map(), {project: proj});
    const res = PP.subtractPolygons(doc, new Map(), "outer", ["inner"], {project: proj});
    assert.equal(res.ok, true, "9c " + label + " subtract ok");
    const gndAfter = res.resultIds.reduce((s, id) => s + totalCopper(doc, id), 0);
    // 40x40 - 10x10 = 1500 mm²
    ok(gndAfter > 1450, `9c ${label}: 1-anchor subtract keeps ~100% GND copper (got ${gndAfter.toFixed(1)})`);
    assert.deepEqual(PP.stale(doc, new Map(), {project: proj}), [], "9c " + label + ": fresh after subtract");
    validateProject(proj);
  }
  {
    const target = PP.make(rect(5, 5, 45, 45), {id: "outer", name: "GND", net: "GND", layer: "Top", pourIndex: 0});
    const cutter = PP.make(rect(15, 15, 25, 25), {id: "inner", name: "3V3", net: "+3V3", layer: "Top", pourIndex: 1});
    const proj = makeProject([via("v1", 8, 8, "GND"), via("v2", 38, 38, "GND"), via("v3", 20, 20, "+3V3"), target, cutter]);
    const doc = getBoard(proj);
    PP.apply(doc, new Map(), {project: proj});
    const res = PP.subtractPolygons(doc, new Map(), "outer", ["inner"], {project: proj});
    assert.equal(res.ok, true);
    checkConnected(doc, proj, "9c subtractPolygons 2-anchor");
  }

  // 9d. Manually drawn touching/overlapping same-net pours: 1-anchor (both orders), 3-pour bridge, isolated dead copper still removed
  for (const [label, vx, vy] of [["anchor-in-first", 10, 15], ["anchor-in-second", 30, 15]]) {
    const pA = PP.make(rect(5, 5, 22, 25), {id: "pA", net: "GND", layer: "Top", pourIndex: 0, removeDeadCopper: true});
    const pB = PP.make(rect(18, 5, 35, 25), {id: "pB", net: "GND", layer: "Top", pourIndex: 1, removeDeadCopper: true});
    const pIso = PP.make(rect(50, 5, 65, 25), {id: "pIso", net: "GND", layer: "Top", pourIndex: 2, removeDeadCopper: true});
    const proj = makeProject([via("v1", vx, vy, "GND"), pA, pB, pIso]);
    const doc = getBoard(proj);
    PP.apply(doc, new Map(), {project: proj});
    ok(totalCopper(doc, "pA") > 300, "9d " + label + ": pA keeps copper");
    ok(totalCopper(doc, "pB") > 300, "9d " + label + ": pB keeps copper");
    assert.equal(totalCopper(doc, "pIso"), 0, "9d " + label + ": genuinely isolated dead pour still removed");
    assert.deepEqual(PP.stale(doc, new Map(), {project: proj}), [], "9d " + label + ": fresh");
    // Delete the sole anchor via -> repouring the anchored pour takes in the dependent same-net pour, stale without its copper!
    doc.items = doc.items.filter(i => i.id !== "v1");
    const anchoredId = vx < 20 ? "pA" : "pB", otherId = vx < 20 ? "pB" : "pA";
    const poured = doc.pcbDrawing.pours;
    doc.pcbDrawing.pours = poured.filter(r => r.polygon !== anchoredId);
    ok(PP.stale(doc, new Map(), {project: proj}).includes(otherId), "9d " + label + ": dependent same-net pour becomes stale when anchor copper disappears");
    doc.pcbDrawing.pours = poured;
    PP.apply(doc, new Map(), {project: proj, only: [anchoredId]});
    assert.equal(totalCopper(doc, anchoredId), 0, "9d " + label + ": anchored pour empties after via deleted");
    assert.equal(totalCopper(doc, otherId), 0, "9d " + label + ": dependent pour also empties on repour");
  }
  {
    // 3-pour touching chain: p1 (via v1) touches p2 (no via) touches p3 (via v2) -> 0 airwires & 0 DRC unrouted!
    const p1 = PP.make(rect(5, 5, 20, 20), {id: "p1", net: "GND", layer: "Top", pourIndex: 0, removeDeadCopper: true});
    const p2 = PP.make(rect(20, 5, 35, 20), {id: "p2", net: "GND", layer: "Top", pourIndex: 1, removeDeadCopper: true});
    const p3 = PP.make(rect(35, 5, 50, 20), {id: "p3", net: "GND", layer: "Top", pourIndex: 2, removeDeadCopper: true});
    const proj = makeProject([via("v1", 10, 12, "GND"), via("v2", 45, 12, "GND"), p1, p2, p3]);
    const doc = getBoard(proj);
    PP.apply(doc, new Map(), {project: proj});
    ok(totalCopper(doc, "p2") > 200, "9d chain: middle 0-via bridging pour keeps copper");
    checkConnected(doc, proj, "9d 3-pour touching chain");
    // Separate p3 by 0.5 mm -> now disconnected (1 airwire)
    p3.points = rect(35.5, 5, 50, 20);
    PP.apply(doc, new Map(), {project: proj});
    assert.equal(WaffleConnectivity.inspectFull(doc, new Map(), {project: proj}).airwires.length, 1, "9d separated same-net pours keep 1 airwire");
    assert.equal(WaffleConnectivity.inspect(doc, new Map(), undefined, {project: proj}).airwires.length, 1, "9d separated same-net pours keep 1 airwire (live)");
  }
  {
    // Island sitting strictly inside a cutout/hole of an earlier same-net pour must NOT be falsely anchored!
    const outer = PP.make(rect(5, 5, 45, 45), {id: "holed", net: "GND", layer: "Top", pourIndex: 0, removeDeadCopper: true});
    const cut = {id: "cut", kind: "polygon", cutout: true, layer: "Top", points: rect(15, 15, 35, 35), closed: true, width: 0};
    const trapped = PP.make(rect(20, 20, 30, 30), {id: "trapped", net: "GND", layer: "Top", pourIndex: 1, removeDeadCopper: true});
    const proj = makeProject([via("v1", 8, 8, "GND"), outer, cut, trapped]);
    const doc = getBoard(proj);
    // Remove cutout from trapped test by using an other-net blocker ring instead: a cutout cuts trapped too.
    // Instead, make outer have a hole by clearing a +3V3 ring or use a track box around trapped!
    doc.items = [
      via("v1", 8, 8, "GND"),
      {id: "ring", kind: "track", layer: "Top", net: "OTHER", width: 1, closed: true, points: rect(16, 16, 34, 34)},
      outer, trapped
    ];
    PP.apply(doc, new Map(), {project: proj});
    ok(totalCopper(doc, "holed") > 1000, "9d holed outer keeps its copper");
    assert.equal(totalCopper(doc, "trapped"), 0, "9d isolated same-net pour inside hole of outer pour is still removed as dead copper");
  }

  // 9e. Stale regionShape deleted on slice/combine/subtract & shelved primary combine drops removed pour copper
  {
    const fakeShape = {contour: [{kind: "line", a: [5, 5], b: [25, 5]}], cutouts: []};
    const p1 = PP.make(rect(5, 5, 25, 25), {id: "rs1", net: "GND", layer: "Top", pourIndex: 0});
    p1.regionShape = fakeShape;
    const proj = makeProject([via("v1", 10, 15, "GND"), via("v2", 20, 15, "GND"), p1]);
    const doc = getBoard(proj);
    const sRes = PP.slicePolygons(doc, new Map(), [[15, 0], [15, 30]], {project: proj});
    assert.equal(sRes.ok, true);
    assert.equal(p1.regionShape, undefined, "slicePolygons clears stale regionShape on primary");
    assert.equal(doc.items.find(i => i.id === sRes.created[0]).regionShape, undefined, "slicePolygons clears regionShape on clone");

    // Shelved primary + unshelved poured secondary in combinePolygons must drop secondary's copper from pcbDrawing.pours
    const shPrimary = PP.make(rect(5, 5, 25, 25), {id: "shP", net: "GND", layer: "Top", pourIndex: 0, shelved: true});
    shPrimary.regionShape = fakeShape;
    const unshelved = PP.make(rect(15, 5, 35, 25), {id: "unS", net: "GND", layer: "Top", pourIndex: 1, shelved: false});
    const proj2 = makeProject([via("v1", 25, 15, "GND"), shPrimary, unshelved]);
    const doc2 = getBoard(proj2);
    PP.apply(doc2, new Map(), {project: proj2});
    ok((doc2.pcbDrawing?.pours || []).some(r => r.polygon === "unS"), "unshelved secondary has copper before combine");
    const cRes = PP.combinePolygons(doc2, new Map(), ["shP", "unS"], {primaryId: "shP", project: proj2});
    assert.equal(cRes.ok, true);
    assert.equal(shPrimary.regionShape, undefined, "combinePolygons clears stale regionShape on primary");
    assert.ok(!(doc2.pcbDrawing?.pours || []).some(r => r.polygon === "unS"), "combinePolygons with shelved primary drops removed unshelved pour copper");
    assert.equal(doc2.pcbDrawing?.pourSignatures?.unS, undefined, "combinePolygons with shelved primary drops removed pour signature");

    // subtractPolygons clears stale regionShape
    const subT = PP.make(rect(5, 5, 35, 35), {id: "subT", net: "GND", layer: "Top", pourIndex: 0});
    subT.regionShape = fakeShape;
    const subC = PP.make(rect(20, 10, 40, 20), {id: "subC", net: "+3V3", layer: "Top", pourIndex: 1});
    const proj3 = makeProject([via("v1", 10, 10, "GND"), via("v2", 30, 15, "+3V3"), subT, subC]);
    const doc3 = getBoard(proj3);
    const subRes = PP.subtractPolygons(doc3, new Map(), "subT", ["subC"], {project: proj3});
    assert.equal(subRes.ok, true);
    assert.equal(subT.regionShape, undefined, "subtractPolygons clears stale regionShape on target");
  }

  // 9f. Live-refill (area.sessions) must still revive an earlier standing same-net pour via nextSameNetRevival
  {
    const p1 = PP.make(rect(5, 5, 25, 25), {id: "p1", net: "GND", layer: "Top", pourIndex: 0, removeDeadCopper: true});
    const p2 = PP.make(rect(20, 5, 40, 25), {id: "p2", net: "GND", layer: "Top", pourIndex: 1, removeDeadCopper: true});
    const proj = makeProject([p1, p2]);
    const doc = getBoard(proj);
    const sessions = new Map();
    const r0 = PP.repourAll(doc, new Map(), {project: proj, area: {sessions, seq: 1, narrowed: true}});
    assert.equal((r0.regions || []).filter(r => r.polygon === "p1").length, 0, "9f cold p1 empty");
    assert.equal((r0.regions || []).filter(r => r.polygon === "p2").length, 0, "9f cold p2 empty");
    const v = via("v2", 35, 15, "GND");
    doc.items.push(v);
    const since = () => ({ids: new Set(["v2"]), rows: [v], boxes: [[34, 14, 36, 16]]});
    const r1 = PP.repourAll(doc, new Map(), {project: proj, area: {sessions, seq: 2, narrowed: true, since}});
    assert.equal((r1.regions || []).filter(r => r.polygon === "p2").length, 1, "9f live-refill p2 fills");
    assert.equal((r1.regions || []).filter(r => r.polygon === "p1").length, 1, "9f live-refill revives earlier standing p1");
  }

  // 9g. Warm reuse cache (rc) partial repour must not serve stale copper for downstream ungrounded same-net chain
  {
    const pA = PP.make(rect(5, 5, 20, 20), {id: "pA", net: "GND", layer: "Top", pourIndex: 0, removeDeadCopper: true});
    const pB = PP.make(rect(18, 5, 35, 20), {id: "pB", net: "GND", layer: "Top", pourIndex: 1, removeDeadCopper: true});
    const pC = PP.make(rect(33, 5, 50, 20), {id: "pC", net: "GND", layer: "Top", pourIndex: 2, removeDeadCopper: true});
    const proj = makeProject([via("vA", 10, 12, "GND"), pA, pB, pC]);
    const doc = getBoard(proj);
    PP.apply(doc, new Map(), {project: proj});
    assert.equal((doc.pcbDrawing?.pours || []).filter(r => r.polygon === "pC").length, 1, "9g initial pC fills");
    doc.items = doc.items.filter(i => i.id !== "vA");
    const partial = PP.repourAll(doc, new Map(), {project: proj, only: ["pA", "pC"]});
    assert.equal((partial.regions || []).filter(r => r.polygon === "pA").length, 0, "9g partial repour clears pA");
    assert.equal((partial.regions || []).filter(r => r.polygon === "pC").length, 0, "9g warm rc partial repour clears ungrounded pC");
  }

  // 9h. Copper that a pour keeps though it is dead holds an island of another pour only while it is itself joined to the net,
  // in every pour order; when it loses the net far away, the island it held reads stale.
  for (const [k, e, a] of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const pour = (id, x0, x1, pourIndex, removeDeadCopper) => PP.make(rect(x0, 5, x1, 20), {id, net: "GND", layer: "Top", pourIndex, removeDeadCopper});
    const proj = makeProject([via("v", 45, 12, "GND"), pour("keeps", 18, 35, k, false), pour("end", 5, 20, e, true), pour("anchored", 33, 50, a, true)]);
    const doc = getBoard(proj), order = "9h order " + [k, e, a] + ": ";
    PP.apply(doc, new Map(), {project: proj});
    ok(totalCopper(doc, "end") > 200, order + "held through the pour that keeps dead copper");
    assert.deepEqual(PP.stale(doc, new Map(), {project: proj}), [], order + "fresh");
    doc.items = doc.items.filter(i => i.id !== "v");
    const poured = doc.pcbDrawing.pours;
    doc.pcbDrawing.pours = poured.filter(r => r.polygon !== "anchored");
    ok(PP.stale(doc, new Map(), {project: proj}).includes("end"), order + "the island reads stale once nothing it hangs on reaches the net");
    doc.pcbDrawing.pours = poured;
    PP.apply(doc, new Map(), {project: proj, only: ["anchored"]});
    assert.deepEqual([totalCopper(doc, "end"), PP.stale(doc, new Map(), {project: proj})], [0, []], order + "refilling the pour it hung on takes it in");
    PP.apply(doc, new Map(), {project: proj});
    assert.deepEqual([totalCopper(doc, "end"), totalCopper(doc, "anchored"), totalCopper(doc, "keeps") > 200], [0, 0, true], order + "dead islands go, kept dead copper stays");
    assert.deepEqual(PP.stale(doc, new Map(), {project: proj}), [], order + "fresh after the refill");
  }
}

require("../support/async-suite.cjs")(async () => {
  const layout = doc => (doc.pcbDrawing?.pours || []).map(r => r.polygon + " " + r.bounds.join(",") + " " + WafflePCBPours.contours(r).map(c => c.join(",")).join(";")).sort();
  const pooled = async (doc, project) => layout({pcbDrawing: {pours: (await PP.repourParallel(doc, new Map(), {project, reuse: false}, null)).regions}});

  // The live refill, job after job until it asks for no more: the pours each job took. next: what the worker's last job
  // left for this one, none at an edit; without it every job takes in all it has to.
  const live = (doc, project, next) => {
    const jobs = [], failed = {};
    for (let v; (!v || v.next.length) && jobs.length < 9;) {
      const steps = PP._internal.liveWorkerSteps(doc, new Map(), {project, known: new Set(), failed, area: {sessions: new Map(), next}, mirrorSignatures: new WeakMap()});
      let x = steps.next();
      while (!x.done) x = steps.next(x.value?.task && PP._internal.core.solve(x.value.task));
      v = x.value; jobs.push(v.ids); next &&= v.next;
      for (const f of v.failed) failed[f.id] = {sig: v.signatures[f.id]};
      doc.pcbDrawing = v.drawing; WaffleCopper.setUnverified(doc.pcbDrawing, v.unverified);
    }
    return jobs;
  };

  // 9i. Two pours whose islands hold each other in a zigzag from one via: each comes back, however many there are, in both
  // pour orders and in the pooled run, and refilling one pour alone changes nothing.
  for (const rows of [3, 4, 9]) for (const [a, b] of [[0, 1], [1, 0]]) {
    const top = 5 + 3 * rows, items = [via("v", 10, 6.5, "GND")];
    // Walls of another net, by turns from the left past the middle and from the right past it.
    for (let i = 1; i < rows; i++) items.push({id: "wall" + i, kind: "track", layer: "Top", net: "W" + i, width: .3, points: i % 2 ? [[2, 5 + 3 * i], [45, 5 + 3 * i]] : [[35, 5 + 3 * i], [78, 5 + 3 * i]]});
    items.push(PP.make(rect(5, 5, 40.5, top), {id: "A", net: "GND", layer: "Top", pourIndex: a}), PP.make(rect(39.5, 5, 75, top), {id: "B", net: "GND", layer: "Top", pourIndex: b}));
    const project = makeProject(items), doc = getBoard(project), what = "9i " + rows + " rows, order " + [a, b] + ": ";
    doc.outline = rect(0, 0, 80, 60);
    PP.apply(doc, new Map(), {project});
    const full = layout(doc), islands = id => doc.pcbDrawing.pours.filter(r => r.polygon === id).length;
    assert.deepEqual([islands("A"), islands("B")], [Math.floor(rows / 2) + 1, Math.ceil(rows / 2)], what + "every island of the chain is there");
    assert.deepEqual(PP.stale(doc, new Map(), {project}), [], what + "fresh");
    assert.deepEqual(await pooled(doc, project), full, what + "the pooled run pours the same");
    for (const only of ["A", "B"]) { PP.apply(doc, new Map(), {project, only: [only]}); assert.deepEqual(layout(doc), full, what + "refilling " + only + " alone changes nothing"); }
    // The via comes when the pours are filled: only the one it lies in reads stale.
    doc.items = items.slice(1);
    PP.apply(doc, new Map(), {project});
    assert.deepEqual(layout(doc), [], what + "no via, no copper");
    doc.items.push(items[0]);
    assert.deepEqual(layout({pcbDrawing: {pours: PP.outputCopper(doc, new Map(), {project}).regions}}), full, what + "outputs without a refill have every island");
    assert.deepEqual([live(doc, project), layout(doc)], [[a ? ["B", "A"] : ["A", "B"]], full], what + "one live job fills them all");
    // In the worker the pour under the edit comes first, by itself, then all of them.
    doc.items = items.slice(1);
    PP.apply(doc, new Map(), {project});
    doc.items.push(items[0]);
    assert.deepEqual([live(doc, project, []), layout(doc)], [[["A"], a ? ["B", "A"] : ["A", "B"]], full], what + "or two, the edit's own pour first");
    // A pour that goes to another layer leaves the ones it held.
    doc.items = doc.items.map(i => i.id === "A" ? {...i, layer: "Bottom"} : i);
    assert.deepEqual(PP.stale(doc, new Map(), {project}), ["A"], what + "a moved pour is stale");
    PP.apply(doc, new Map(), {project, only: ["A"]});
    assert.deepEqual([PP.stale(doc, new Map(), {project}), islands("B")], [[], 0], what + "its refill takes in the one it left");
  }

  // 9j. With "held" there, V is cut in two and its upper part goes, W then runs down through "holds" and cuts it off from
  // "held"; without it, V cuts W and "holds" reaches "held" again. No copper is right: the pours fail and read stale.
  {
    const pour = (id, net, pourIndex, points) => PP.make(points, {id, net, layer: "Top", pourIndex});
    const project = makeProject([via("v", 15, -6, "V"), via("w", 25, 27, "W"), via("g", 35, 5, "G"),
      pour("held", "G", 0, rect(10, 0, 20, 10)), pour("v", "V", 1, [[13, -8], [17, -8], [17, 12], [30, 12], [30, 16], [13, 16]]),
      pour("w", "W", 2, rect(24, -5, 26, 30)), pour("holds", "G", 3, rect(19.9, 0, 40, 10))]), doc = getBoard(project), all = ["held", "v", "w", "holds"];
    doc.outline = rect(-20, -20, 60, 60);
    const result = PP.apply(doc, new Map(), {project});
    assert.deepEqual([result.failed.map(f => f.id), PP.stale(doc, new Map(), {project})], [all, all], "9j: pours that never agree fail, and read stale");
    assert.throws(() => PP.outputCopper(doc, new Map(), {project}), /^Error: 4 pours \(G on Top, V on Top, W on Top, …\) could not be filled, so no outputs were made: .* Turn off Remove dead copper for the first of them and repour/, "9j: the outputs name them, and say what to do");
    doc.items[3].removeDeadCopper = false;
    assert.deepEqual(PP.repourAll(doc, new Map(), {project}).failed, [], "9j: and that helps");
    doc.items[3].removeDeadCopper = true;
    assert.deepEqual((await PP.repourParallel(doc, new Map(), {project, reuse: false}, null)).failed, result.failed, "9j: the pooled run says the same");
    doc.items = doc.items.filter(i => i.kind !== "via" || i.id !== "v");
    assert.deepEqual([PP.apply(doc, new Map(), {project}).failed, PP.stale(doc, new Map(), {project})], [[], []], "9j: they pour once they agree");
    const before = layout(doc);
    doc.items.push(via("v", 15, -6, "V"));
    assert.deepEqual([live(doc, project), layout(doc), PP.stale(doc, new Map(), {project})], [[all], before, all], "9j: the live refill ends, and leaves the copper there was");
    doc.items.pop();
    PP.apply(doc, new Map(), {project});
    doc.items.push(via("v", 15, -6, "V"));
    assert.deepEqual([live(doc, project, []), PP.stale(doc, new Map(), {project})], [[["v"], all], all], "9j: it ends after the edit's own pour too");
  }

  // 9k. A pour moved to where it holds an island that another dropped before: what was remembered of that one (the reuse
  // book, the live refill's sessions) brings the island back.
  for (const sessions of [null, new Map()]) {
    const bridge = y => PP.make(rect(28, y, 42, y + 20), {id: "bridge", net: "GND", layer: "Top", pourIndex: 1});
    const project = makeProject([via("v", 10, 8, "GND"), {id: "wall", kind: "track", layer: "Top", net: "W", width: .3, points: [[2, 15], [33, 15]]},
      PP.make(rect(5, 5, 30, 25), {id: "cut", net: "GND", layer: "Top", pourIndex: 0}), bridge(-14)]), doc = getBoard(project), what = "9k " + (sessions ? "sessions: " : "reuse: ");
    doc.outline = rect(0, -20, 60, 60);
    let seq = 0;
    const refill = (rows = []) => {
      const boxes = rows.map(() => [0, -20, 60, 60]), ids = new Set(rows.map(r => r.id));
      PP.apply(doc, new Map(), {project, ...(sessions ? {reuse: false, area: {sessions, seq: ++seq, narrowed: true, changedItems: ids, dirtyBoxes: boxes, since: () => ({ids, rows, boxes})}} : {})});
      return doc.pcbDrawing.pours.filter(r => r.polygon === "cut").length;
    };
    assert.equal(refill(), 1, what + "the part beyond the wall is dead");
    doc.items[3] = bridge(5);
    assert.equal(refill([doc.items[3]]), 2, what + "the moved pour holds it");
  }

  // 9l. "held" is one snake cut into islands, each of which "holds" reaches only once the one before it has cut V: a round
  // for each row, and the copper settles however few pours there are.
  {
    const rows = 9, left = [[14.5, 0]], right = [[15.5, 0]], items = [via("g", 15, 2, "G")];
    const wall = (id, ...points) => ({id, kind: "track", layer: "Top", net: "W", width: .3, points});
    for (let i = 0; i < rows; i++) {
      const y = 8 * i, last = i === rows - 1;
      left.push([14.5, y + 6], [last ? 5 : 4.5, y + 6]); right.push([15.5, y + 7], [last ? 5 : 5.5, y + 7]);
      if (!last) { left.push([4.5, y + 9.5], [14.5, y + 9.5]); right.push([5.5, y + 8.5], [15.5, y + 8.5]); }
      items.push(wall("left" + i, [-4, y + 7.5], [4, y + 7.5]), wall("right" + i, [6, y + 7.5], [44, y + 7.5]), wall("cut" + i, [10, y + 5.7], [10, y + 7.3]), via("v" + i, 28, y + 3.5, "V"));
    }
    const pour = (id, net, pourIndex, clearance, points) => PP.make(points, {id, net, layer: "Top", pourIndex, clearance});
    items.push(pour("held", "G", 0, .2, [...left, ...right.reverse()]), pour("v", "V", 1, 1.2, rect(0, -1, 31, 8 * rows)), pour("holds", "G", 2, 1.2, rect(0, -1, 31, 8 * rows)));
    const project = makeProject(items), doc = getBoard(project), islands = () => ["held", "v", "holds"].map(id => (doc.pcbDrawing.pours || []).filter(r => r.polygon === id).length);
    doc.outline = rect(-5, -5, 45, 8 * rows + 10);
    assert.deepEqual([PP.apply(doc, new Map(), {project}).failed, islands(), PP.stale(doc, new Map(), {project})], [[], [rows + 1, rows, rows], []], "9l: every island comes back");
    const full = layout(doc);
    assert.deepEqual(await pooled(doc, project), full, "9l: the pooled run pours the same");
    doc.pcbDrawing = {annotations: {}, sourceFill: "pour"};
    await PP.adoptAsync(doc, new Map(), {project});
    assert.deepEqual(layout(doc), full, "9l: and the first fill of an import");
  }

  // 9m. "near" reads the copper of "small" and comes out as it was: the plane over both is filled once. The stored order of
  // two pours that hold a third is read with their copper.
  {
    const pour = (id, net, pourIndex, points) => PP.make(points, {id, net, layer: "Top", pourIndex});
    const project = makeProject([via("s", 12, 12, "S"), via("n", 25, 12, "N"), via("p", 45, 12, "P"), via("x", 19, 14, "X"),
      pour("small", "S", 0, rect(10, 10, 20, 20)), pour("near", "N", 1, rect(21, 10, 30, 20)), pour("plane", "P", 2, rect(2, 2, 50, 30))]), doc = getBoard(project);
    doc.outline = rect(0, 0, 52, 32);
    PP.apply(doc, new Map(), {project});
    doc.items[3] = via("x", 19, 15, "X");
    const solved = [], stale = PP.stale(doc, new Map(), {project});
    const result = await PP.repourParallel(doc, new Map(), {project, reuse: false, only: ["small", "plane"], onSolving: (id, stage) => solved.push(id + stage)}, null);
    assert.deepEqual([stale.filter(id => id !== "near"), result.only, solved.filter(id => id === "plane1").length], [["small", "plane"], ["small", "near", "plane"], 1], "9m: the plane is filled once");
  }
  {
    const pour = (id, pourIndex, x) => PP.make(rect(x, 5, x + 20, 25), {id, net: "GND", layer: "Top", pourIndex});
    const project = makeProject([via("v", 8, 15, "GND"), via("w", 52, 15, "GND"), pour("left", 0, 5), pour("right", 1, 35), pour("middle", 2, 20)]), doc = getBoard(project);
    PP.apply(doc, new Map(), {project});
    doc.items[2] = pour("left", 1, 5); doc.items[3] = pour("right", 0, 35);
    assert.deepEqual(PP.stale(doc, new Map(), {project}), ["right", "left"], "9m: the two that changed places are stale");
    PP.apply(doc, new Map(), {project, only: ["left"]});
    assert.deepEqual(PP.stale(doc, new Map(), {project}), ["right"], "9m: refilling one leaves no more stale than there were");
  }

  console.log("PASS polygon-boolean-actions: orientPositive, CW+CCW, slice, combine, subtract, validation");
});
