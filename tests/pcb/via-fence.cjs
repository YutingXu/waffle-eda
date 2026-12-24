"use strict";
// Via fencing and stitching: fences along tracks (corners, caps, rows, pairs),
// board-edge and area stitching (pour-aware, verified with connectivity),
// return-path vias, regeneration, staleness, removal and performance.
// Legality is verified with an independent geometry check, not the engine's.
const assert = require("node:assert/strict");
for (const m of ["model", "parts", "spatial", "pcb-appearance", "pcb-pours", "polygon-pour", "connectivity", "stackup", "rules", "rigid-flex", "viastack", "router", "board-shape", "board-shape-editing", "via-fence"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
require("./dense-board.js");
const F = globalThis.WaffleViaFence, PP = globalThis.WafflePolygonPour;
const timer = typeof performance !== "undefined" ? () => performance.now() : typeof preciseTime === "function" ? () => preciseTime() * 1000 : () => Date.now();
const cases = [];
const test = (name, run) => cases.push({name, run});

const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
let nid = 0; const id = () => "t" + (++nid);
const rules = (extra = []) => ({format:"atrium-rules", version:2, units:"mm", list:[
  {id:"c", type:"clearance", name:"Clearance", enabled:true, priority:1, scope:WaffleDesignQueryRecord.selector("all"), scope2:WaffleDesignQueryRecord.selector("all"), gap:.2},
  {id:"h", type:"holeToHole", name:"HoleToHole", enabled:true, priority:1, scope:WaffleDesignQueryRecord.selector("all"), gap:.254},
  {id:"v", type:"viaStyle", name:"RoutingVias", enabled:true, priority:1, scope:WaffleDesignQueryRecord.selector("all"), diameterPreferred:.5, holePreferred:.25, holeMin:.2}, ...extra], defaults:{}, nets:{}});
function board(items, outline = rect(0, 0, 60, 40), extra = {}) { return {id:id(), kind:"pcb", name:"B", grid:.25, items, outline, notes:[], rules:rules(), ...extra}; }
const track = (pts, net, width = .3, layer = "Top") => ({id:id(), kind:"track", points:pts, width, layer, net});
const via = (x, y, net, d = .6, drill = .3) => ({id:id(), kind:"via", x, y, diameter:d, drill, layer:"Multi", net});
const pad = (x, y, w, h, net) => ({id:id(), kind:"pad", x, y, w, h, shape:"rect", layer:"Top", net});
const defs = new Map();

// ---------------------------------------------------------------- independent check
function segDist(p, a, b) { const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy; const t = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0; return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy); }
function copperGap(v, o) {
  const c = [v.x, v.y], r = v.diameter / 2;
  if (o.kind === "track") { let m = Infinity; for (let i = 1; i < o.points.length; i++) m = Math.min(m, segDist(c, o.points[i - 1], o.points[i])); return m - o.width / 2 - r; }
  if (o.kind === "via") return Math.hypot(o.x - v.x, o.y - v.y) - o.diameter / 2 - r;
  if (o.kind === "pad") { const dx = Math.max(0, Math.abs(v.x - o.x) - o.w / 2), dy = Math.max(0, Math.abs(v.y - o.y) - o.h / 2); return Math.hypot(dx, dy) - r; }
  return Infinity;
}
// Worst slack of the added vias: copper clearance (other nets), hole to hole (all), board edge.
function audit(b, added, clr = .2, hh = .254, edge = .2) {
  let worst = Infinity;
  const all = [...b.items.filter(i => !added.includes(i)), ...added];
  for (const v of added) {
    for (const o of all) {
      if (o === v) continue;
      if (o.net !== v.net && (o.kind === "track" || o.kind === "via" || o.kind === "pad")) worst = Math.min(worst, copperGap(v, o) - clr);
      if (o.kind === "via" && o.drill > 0) worst = Math.min(worst, Math.hypot(o.x - v.x, o.y - v.y) - o.drill / 2 - v.drill / 2 - hh);
    }
    let e = Infinity; const ol = b.outline; for (let i = 0; i < ol.length; i++) e = Math.min(e, segDist([v.x, v.y], ol[i], ol[(i + 1) % ol.length]));
    worst = Math.min(worst, e - v.diameter / 2 - edge);
  }
  return worst;
}
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, (msg || "") + " got " + a + " want " + b + " ±" + eps);

// ---------------------------------------------------------------- fences
test("straight line: both sides at rule clearance, pitch, groups, legal", () => {
  const t = track([[10, 20], [50, 20]], "RF", .3);
  const b = board([t]);
  const p = F.plan(b, defs, {kind:"path", source:{trackIds:[t.id]}, params:{net:"GND", pitch:1, ends:"terminate"}});
  // 41 vias per side at 1 mm over 40 mm
  assert.equal(p.add.length, 82, "count " + p.add.length);
  assert.equal(p.stats.skipped, 0);
  const d = .15 + .2 + .25;   // half width + clearance + via radius
  for (const v of p.add) { near(Math.abs(v.y - 20), d, 1e-6, "row offset"); assert.equal(v.net, "GND"); assert.equal(v.diameter, .5); assert.equal(v.drill, .25); assert.ok(/^fence:/.test(v.groupId)); }
  assert.ok(audit(b, p.add) >= -1e-6);
  near(p.stats.largestGap, 1, 1e-6, "gap");
  F.applyPlan(b, p);
  assert.equal(b.viaFences.length, 1);
  const st = F.status(b, defs);
  assert.equal(st[0].vias, 82); assert.equal(st[0].stale, false);
  assert.equal(F.fenceOfSelection(b, new Set(b.items.filter(i => F.fenceOfItem(i)).slice(0, 3).map(i => i.id))), st[0].id);
});
test("caps wrap the free ends; L corner gets a corner via; spacing ≤ pitch along the curve", () => {
  const t = track([[10, 10], [30, 10], [30, 30]], "RF", .3);
  const b = board([t]);
  const p = F.plan(b, defs, {kind:"path", source:{trackIds:[t.id]}, params:{net:"GND", pitch:1, ends:"cap"}});
  const d = .6;
  assert.ok(p.add.some(v => Math.abs(v.x - (10 - d)) < 1e-6 && Math.abs(v.y - 10) < 1e-6), "cap tip at start");
  assert.ok(p.add.some(v => Math.abs(v.x - 30) < 1e-6 && Math.abs(v.y - (30 + d)) < 1e-6), "cap tip at end");
  const c = d / Math.SQRT2;
  assert.ok(p.add.some(v => Math.abs(v.x - (30 + c)) < 1e-6 && Math.abs(v.y - (10 - c)) < 1e-6), "outer corner via on the bisector");
  assert.ok(audit(b, p.add) >= -1e-6);
  // neighbours never further apart than the pitch (closed loop around the stroke)
  for (const v of p.add) { let m = Infinity; for (const w of p.add) if (w !== v) m = Math.min(m, Math.hypot(w.x - v.x, w.y - v.y)); assert.ok(m <= 1 + 1e-6, "neighbour " + m); }
  assert.equal(p.stats.largestGap <= 1 + 1e-6, true);
});
test("ends on a pad of the line's own net stop abreast instead of capping", () => {
  const t = track([[10, 20], [40, 20]], "RF", .3);
  const b = board([t, {...pad(10, 20, 1.2, 1, "RF")}]);
  const p = F.plan(b, defs, {kind:"path", source:{trackIds:[t.id]}, params:{net:"GND", pitch:1, ends:"cap"}});
  assert.ok(!p.add.some(v => v.x < 10 - 1e-6), "no cap at the pad end");
  assert.ok(p.add.some(v => v.x > 40 + .5), "free end is capped");
  assert.ok(audit(b, p.add) >= -1e-6);
});
test("obstacles: other-net pad and via are skipped or nudged, never violated; reasons counted", () => {
  const t = track([[10, 20], [50, 20]], "RF", .3);
  const b = board([t, pad(25, 21.2, 1.5, 1, "SIG"), via(35, 19.3, "SIG2"), via(40, 20.6, "GND")]);
  const p = F.plan(b, defs, {kind:"path", source:{trackIds:[t.id]}, params:{net:"GND", pitch:1, ends:"terminate"}});
  assert.ok(audit(b, p.add) >= -1e-6, "audit " + audit(b, p.add));
  assert.ok(p.stats.skipped + p.stats.nudged > 0);
  assert.ok(Object.keys(p.stats.reasons).length > 0);
  assert.ok(p.preview.skipped.every(s => Number.isFinite(s.x) && s.reason));
  const off = F.plan(b, defs, {kind:"path", source:{trackIds:[t.id]}, params:{net:"GND", pitch:1, ends:"terminate", nudge:false}});
  assert.ok(off.stats.skipped >= p.stats.skipped);
});
test("rows, stagger and row spacing", () => {
  const t = track([[10, 20], [30, 20]], "RF", .3);
  const b = board([t]);
  const p = F.plan(b, defs, {kind:"path", source:{trackIds:[t.id]}, params:{net:"GND", pitch:1, rows:2, rowSpacing:.9, stagger:true, sides:"left", ends:"terminate"}});
  const ys = [...new Set(p.add.map(v => Math.round(Math.abs(v.y - 20) * 1e4) / 1e4))].sort();
  assert.deepEqual(ys, [.6, 1.5]);
  const second = p.add.filter(v => Math.abs(Math.abs(v.y - 20) - 1.5) < 1e-6).map(v => v.x).sort((a, b) => a - b);
  near(second[0], 10.5, 1e-6, "staggered by half a pitch");
  assert.ok(audit(b, p.add) >= -1e-6);
});
test("whole net and T-junction: branches fenced, junction candidates resolved legally", () => {
  const b = board([track([[10, 20], [30, 20]], "RF"), track([[30, 20], [50, 20]], "RF"), track([[30, 20], [30, 35]], "RF"), track([[5, 5], [55, 5]], "OTHER")]);
  const p = F.plan(b, defs, {kind:"path", source:{net:"RF"}, params:{net:"GND", pitch:1}});
  assert.ok(p.add.length > 100);
  assert.ok(audit(b, p.add) >= -1e-6);
  assert.ok(!p.add.some(v => v.y < 6), "only RF is fenced");
});
test("differential pair: outer sides only", () => {
  const b = board([track([[10, 20], [50, 20]], "D_P", .2), track([[10, 20.4], [50, 20.4]], "D_N", .2)]);
  b.rules.diffPairs = [{name:"D", positive:"D_P", negative:"D_N"}];
  const p = F.plan(b, defs, {kind:"path", source:{pair:"D"}, params:{net:"GND", pitch:1, ends:"terminate"}});
  assert.ok(p.add.length >= 80);
  assert.ok(p.add.every(v => v.y < 20 - .3 || v.y > 20.4 + .3), "no via between P and N");
  assert.ok(audit(b, p.add) >= -1e-6);
});
test("λ/20 pitch from the stackup Dk", () => {
  const b = board([track([[10, 20], [50, 20]], "RF", .3)]);
  const s = F.suggestPitch(b, defs, {layer:"Top", width:.3, frequency:10});
  assert.ok(s.pitch > .5 && s.pitch < 1.5, "pitch " + s.pitch);
  near(s.lambda / 20, s.pitch, 1e-5);
  const p = F.plan(b, defs, {kind:"path", source:{net:"RF"}, params:{net:"GND", pitchMode:"lambda", frequency:10}});
  near(p.stats.pitch, s.pitch, 1e-6); assert.ok(p.stats.lambda);
});

// ---------------------------------------------------------------- regeneration
test("staleness, regenerate as one plan, remove", () => {
  const t = track([[10, 20], [40, 20]], "RF");
  const b = board([t]);
  F.applyPlan(b, F.plan(b, defs, {kind:"path", source:{trackIds:[t.id]}, params:{net:"GND"}}));
  const fid = b.viaFences[0].id, before = b.items.filter(i => F.fenceOfItem(i) === fid).length;
  assert.equal(F.status(b, defs)[0].stale, false);
  t.points = [[10, 20], [40, 25]];
  assert.equal(F.status(b, defs)[0].stale, true);
  const r = F.regenerate(b, defs, null, {staleOnly:true});
  assert.equal(r.remove.length, before);
  F.applyPlan(b, r);
  assert.equal(b.viaFences.length, 1);
  assert.equal(F.status(b, defs)[0].stale, false);
  assert.ok(b.items.filter(i => F.fenceOfItem(i) === fid).some(v => v.y > 22));
  assert.ok(audit(b, b.items.filter(i => F.fenceOfItem(i) === fid)) >= -1e-6);
  F.applyPlan(b, F.removePlan(b, [fid]));
  assert.equal(b.items.filter(i => i.kind === "via").length, 0);
  assert.equal(b.viaFences, undefined);
});

// ---------------------------------------------------------------- edge
test("board edge: inset rows follow arcs and cutouts", () => {
  const BS = WaffleBoardShape;
  const b = board([]);
  const R5 = {style:"radius", size:5}, shape = BS.rect({x:0, y:40, width:60, height:40, corners:{bl:R5, br:R5, tr:R5, tl:R5}});
  BS.apply(b, BS.addCutout(shape, BS.circle(8, [30, 20]).contour));
  assert.ok(BS.fresh(b) && BS.holes(b).length === 1);
  const p = F.plan(b, defs, {kind:"edge", params:{net:"GND", pitch:2}});
  assert.ok(p.add.length > 80, "count " + p.add.length);
  const geo = F._internal.boardGeometry(b);
  const inset = .2 + .25;
  for (const v of p.add) {
    let e = Infinity; for (const ring of [geo.outline, ...geo.cutouts]) for (let i = 0; i < ring.length; i++) e = Math.min(e, segDist([v.x, v.y], ring[i], ring[(i + 1) % ring.length]));
    assert.ok(e >= inset - 1e-4, "edge distance " + e);
  }
  if (geo.cutouts.length) assert.ok(p.add.some(v => Math.hypot(v.x - 30, v.y - 20) < 6), "vias around the cutout");
  assert.ok(audit(b, p.add) >= -1e-6);
});

// ---------------------------------------------------------------- area and pours
test("area stitching is pour-aware and joins the ground copper (connectivity)", () => {
  const sig = track([[5, 20], [55, 20]], "SIG", .3);
  const top = PP.make(rect(2, 2, 58, 38), {net:"GND", layer:"Top"}), bot = PP.make(rect(2, 2, 40, 38), {net:"GND", layer:"Bottom"});
  const b = board([sig, top, bot, via(10, 10, "GND"), track([[10, 10], [10, 4]], "GND", .3, "Bottom")]);
  PP.apply(b, defs, {});
  const p = F.plan(b, defs, {kind:"area", source:{polygonId:top.id}, params:{pitch:3, pattern:"hex"}});
  assert.equal(p.stats.net, "GND");
  assert.ok(p.add.length > 40, "placed " + p.add.length);
  assert.ok(p.add.every(v => v.x < 40), "only where both layers are poured");
  assert.ok(p.add.every(v => Math.abs(v.y - 20) > .15 + .2 + .25 - 1e-6));
  assert.ok(audit(b, p.add) >= -1e-6);
  F.applyPlan(b, p, {defs, repour:true});
  assert.equal(PP.state(b, defs), "source");
  const net = WaffleConnectivity.inspect(b, defs).nets.find(n => n.name === "GND");
  assert.equal(net.islands, 1, "GND connected");
  assert.equal(WaffleConnectivity.inspect(b, defs).shorts.length, 0);
  // Stitch vias avoid other nets' pours
  const vcc = PP.make(rect(45, 25, 58, 38), {net:"VCC", layer:"Top", removeDeadCopper:false});
  const b2 = board([vcc]); PP.apply(b2, defs, {});
  const q = F.plan(b2, defs, {kind:"area", params:{net:"GND", pitch:3, pourLayers:"none"}});
  assert.ok(q.add.length > 50 && q.add.every(v => !(v.x > 45 - .25 && v.x < 58 + .25 && v.y > 25 - .25 && v.y < 38 + .25)) && q.stats.reasons.otherPour > 0);
});

test("area stitching reads each row's outline crossings once and only the edges near a candidate", () => {
  // A 2,000-vertex circle: a copy of the engine loaded with counting geometry calls. Every edge to every
  // candidate was 8,172,000 point-segment distances and 5,219 full ring scans.
  const G = WaffleGeometry, seg = G.pointSegmentDistanceSquared, ring = G.inRingAt, file = require.resolve(require("../support/app-source-paths.cjs").appFile("via-fence.js"));
  let segs = 0, rings = 0, E;
  G.pointSegmentDistanceSquared = (...a) => (segs++, seg(...a)); G.inRingAt = (...a) => (rings++, ring(...a));
  try { delete require.cache[file]; require(file); E = globalThis.WaffleViaFence; } finally { G.pointSegmentDistanceSquared = seg; G.inRingAt = ring; globalThis.WaffleViaFence = F; }
  const n = 2000, outline = Array.from({length: n}, (_, k) => [50 + 50 * Math.cos(2 * Math.PI * k / n), 50 + 50 * Math.sin(2 * Math.PI * k / n)]);
  const p = E.plan({id: id(), kind: "pcb", name: "B", items: [], outline, grid: .1}, defs, {kind: "area", params: {net: "GND", pitch: 1.5, pourLayers: "none", nudge: false}});
  const c = p.stats.candidates, margin = p.add[0].diameter / 2;
  assert.ok(segs <= 2 * c && rings === 0, segs + " distances, " + rings + " ring scans for " + c + " candidates");
  // The candidates are exactly the hex lattice points inside the circle and a via radius from its edge.
  const dist = (x, y) => { let m = Infinity; for (let i = 0, j = n - 1; i < n; j = i++) m = Math.min(m, seg(x, y, ...outline[j], ...outline[i])); return Math.sqrt(m); };
  const dy = 1.5 * Math.sqrt(3) / 2;
  let want = 0;
  for (let y = Math.ceil(0 / dy) * dy, row = 0; y <= 100 + 1e-9; y += dy, row++) {
    const shift = (row & 1) ? .75 : 0;
    for (let x = Math.ceil((0 - shift) / 1.5) * 1.5 + shift; x <= 100 + 1e-9; x += 1.5) if (ring(x, y, outline) && dist(x, y) >= margin) want++;
  }
  assert.equal(c, want);
  assert.ok(p.add.every(v => ring(v.x, v.y, outline) && dist(v.x, v.y) >= margin));
});

// ---------------------------------------------------------------- return paths
test("return-path check and fixer", () => {
  const sv = via(30, 20, "SIG");
  const b = board([track([[10, 20], [30, 20]], "SIG", .2, "Top"), track([[30, 20], [50, 20]], "SIG", .2, "Bottom"), sv, via(40, 30, "GND"), track([[40, 30], [45, 30]], "GND")]);
  let c = F.returnPaths(b, defs, {net:"GND", distance:1});
  assert.equal(c.length, 1); assert.equal(c[0].ok, false);
  assert.equal(F.returnPathCheck(b, defs, {referenceNets:["GND"], distance:1}).length, 1);
  const p = F.plan(b, defs, {kind:"return", params:{net:"GND", distance:1, count:2}});
  assert.equal(p.add.length, 2);
  for (const v of p.add) assert.ok(Math.hypot(v.x - 30, v.y - 20) <= 1 + 1e-9);
  assert.ok(audit(b, p.add) >= -1e-6);
  F.applyPlan(b, p);
  c = F.returnPaths(b, defs, {net:"GND", distance:1});
  assert.ok(c.every(x => x.ok));
  // Same reference plane on both layers (default name, VCC, or with logo/shelved polygon): no return via needed.
  const b2 = board([track([[10, 20], [30, 20]], "SIG", .2, "Top"), track([[30, 20], [50, 20]], "SIG", .2, "Inner 2"), via(30, 20, "SIG")]);
  b2.stackup = WaffleStackup.build(["Signal", "Plane", "Signal", "Signal"]);
  assert.equal(F.returnPaths(b2, defs, {net:"GND"}).length, 0);
  const bVccShared = board([track([[10, 20], [30, 20]], "SIG", .2, "Top"), track([[30, 20], [50, 20]], "SIG", .2, "Inner 2"), via(30, 20, "SIG"), pad(5, 5, .8, .8, "VCC")]);
  bVccShared.stackup = WaffleStackup.build(["Signal", "Plane", "Signal", "Signal"], [, "VCC"]);
  assert.equal(F.returnPaths(bVccShared, defs, {net:"GND"}).length, 0, "shared VCC plane needs no GND return via");
  const bLogo = board([track([[10, 20], [30, 20]], "SIG", .2, "Top"), track([[30, 20], [50, 20]], "SIG", .2, "Inner 2"), via(30, 20, "SIG"),
    {id:id(), kind:"polygon", layer:"Inner 1", net:"", points:rect(2, 2, 6, 6)}]);
  bLogo.stackup = WaffleStackup.build(["Signal", "Plane", "Signal", "Signal"], [, "GND"]);
  assert.equal(F.returnPaths(bLogo, defs, {net:"GND"}).length, 0, "net-less polygon (logo) does not remove Plane reference");
  // Unpoured GND polygon on a Signal layer does not count as poured copper (positive-pour behavior preserved).
  const bUnpouredSig = board([track([[10, 20], [30, 20]], "SIG", .2, "Top"), track([[30, 20], [50, 20]], "SIG", .2, "Inner 2"), via(30, 20, "SIG"),
    {id:id(), kind:"polygon", layer:"Inner 1", net:"GND", points:rect(0, 0, 60, 40)}]);
  bUnpouredSig.stackup = WaffleStackup.build(["Signal", "Signal", "Signal", "Signal"]);
  assert.equal(F.returnPaths(bUnpouredSig, defs, {net:"GND"}).length, 1, "unpoured Signal polygon is not treated as poured plane");
  // Stitching between two different Plane layers: VCC planes do not match GND, and layerNames resolves against board nets.
  const bTwo = board([track([[10, 20], [30, 20]], "SIG", .2, "Top"), track([[30, 20], [50, 20]], "SIG", .2, "Bottom"), via(30, 20, "SIG"), pad(5, 5, .8, .8, "VCC"), via(30.4, 20, "GND")]);
  bTwo.stackup = WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"], [, "VCC", "VCC"]);
  assert.deepEqual(F.returnPaths(bTwo, defs, {net:"VCC", distance:1}).map(x => [x.ok, x.refLayers]), [[false, ["Inner 1", "Inner 2"]]], "GND via does not stitch VCC planes");
  assert.deepEqual(F.returnPaths(bTwo, defs, {net:"GND", distance:1}), [], "GND return-path check does not flag or stitch VCC planes");
  // Mixed GND / VCC planes are not stitchable by a GND via (and a single-plane blind via does not falsely pass).
  const bMixed = board([track([[10, 20], [30, 20]], "SIG", .2, "Top"), track([[30, 20], [50, 20]], "SIG", .2, "Bottom"), via(30, 20, "SIG"),
    pad(5, 5, .8, .8, "VCC"), {...via(30.4, 20, "GND"), fromLayer:"Top", toLayer:"Inner 1"}]);
  bMixed.stackup = WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"], [, "GND", "VCC"]);
  assert.deepEqual(F.returnPaths(bMixed, defs, {net:"GND", distance:1}), [], "mixed GND/VCC planes are skipped by GND via stitching");
  const bNames = board([track([[10, 20], [30, 20]], "SIG", .2, "Top"), track([[30, 20], [50, 20]], "SIG", .2, "Bottom"), via(30, 20, "SIG"), pad(5, 5, .8, .8, "GND")]);
  bNames.stackup = WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"]);
  bNames.layerNames = {"Inner 1": "GND Plane", "Inner 2": "GND_Plane"};
  assert.deepEqual(F.returnPaths(bNames, defs, {net:"GND", distance:1}).map(x => x.refLayers), [["Inner 1", "Inner 2"]]);
  // Blind/buried return vias: a blind via not reaching all c.refLayers does not count as stitching.
  const bSpan = board([track([[10, 20], [30, 20]], "SIG", .2, "Top"), track([[30, 20], [50, 20]], "SIG", .2, "Bottom"), via(30, 20, "SIG"),
    {...via(30.4, 20, "GND"), fromLayer:"Top", toLayer:"Inner 1"}]);
  bSpan.stackup = WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"], [, "GND", "GND"]);
  assert.deepEqual(F.returnPaths(bSpan, defs, {net:"GND", distance:1}).map(x => [x.ok, x.nearest]), [[false, null]], "Top..Inner 1 blind via does not stitch Inner 2");
  bSpan.items.push({...via(30.5, 20, "GND"), fromLayer:"Inner 1", toLayer:"Inner 2"});
  assert.deepEqual(F.returnPaths(bSpan, defs, {net:"GND", distance:1}).map(x => [x.ok, x.nearest]), [[true, 0.5]], "Inner 1..Inner 2 buried via stitches both planes");
  // Unpoured powerPlane polygon on a Plane layer overrides layer label for refLayers when switching planes (and partially poured splits keep unpoured splits).
  const bPolyPlane = board([track([[10, 20], [30, 20]], "SIG", .2, "Top"), track([[30, 20], [50, 20]], "SIG", .2, "Bottom"), via(30, 20, "SIG"),
    {id:id(), kind:"polygon", layer:"Inner 1", net:"VCC", points:rect(0, 0, 60, 40), powerPlane:{sourceLayer:"PLANE1"}},
    {id:id(), kind:"polygon", layer:"Inner 2", net:"VCC", points:rect(0, 0, 60, 40), powerPlane:{sourceLayer:"PLANE2"}}]);
  bPolyPlane.stackup = WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"], [, "GND", "GND"]);
  assert.deepEqual(F.returnPaths(bPolyPlane, defs, {net:"VCC"}).map(x => x.refLayers), [["Inner 1", "Inner 2"]], "powerPlane polygons supply VCC refLayers");
  assert.deepEqual(F.returnPaths(bPolyPlane, defs, {net:"GND"}), [], "VCC powerPlane polygons override GND layer labels");
  const bPartialSplit = board([track([[10, 20], [30, 20]], "SIG", .2, "Top"), track([[30, 20], [50, 20]], "SIG", .2, "Bottom"), via(30, 20, "SIG"),
    {id:"spVcc", kind:"polygon", layer:"Inner 1", net:"VCC", points:rect(0, 0, 20, 40), powerPlane:{sourceLayer:"PLANE1"}},
    {id:"spGnd", kind:"polygon", layer:"Inner 1", net:"GND", points:rect(20, 0, 60, 40), powerPlane:{sourceLayer:"PLANE1"}}]);
  bPartialSplit.stackup = WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"], [, "Plane 1", "GND"]);
  bPartialSplit.pcbDrawing = {pours: [{layer:"Inner 1", net:"VCC", polygon:"spVcc", count:0, data:"", bounds:[0, 0, 20, 40]}]};
  assert.deepEqual(F.returnPaths(bPartialSplit, defs, {net:"GND"}).map(x => x.refLayers), [["Inner 1", "Inner 2"]], "partially poured split plane preserves unpoured GND split");
  // Single-plane blind/buried return via must NOT falsely satisfy a transition whose other side lacks a matched ref layer.
  const bHalfUnassigned = board([track([[10, 20], [30, 20]], "SIG", .2, "Top"), track([[30, 20], [50, 20]], "SIG", .2, "Bottom"), via(30, 20, "SIG"),
    {...via(30.4, 20, "GND"), fromLayer:"Top", toLayer:"Inner 1"}]);
  bHalfUnassigned.stackup = WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"], [, "GND", "Plane 2"]);
  assert.deepEqual(F.returnPaths(bHalfUnassigned, defs, {net:"GND", distance:1}).map(x => [x.ok, x.nearest]), [[false, null]], "Top..Inner 1 blind via does not satisfy Top->Bottom when Inner 2 is unassigned");
  bHalfUnassigned.items.push(via(30.5, 20, "GND"));
  assert.deepEqual(F.returnPaths(bHalfUnassigned, defs, {net:"GND", distance:1}).map(x => [x.ok, x.nearest]), [[true, 0.5]], "through-hole GND via satisfies Top->Bottom");

  const bHalfPoured = board([track([[10, 20], [30, 20]], "SIG", .2, "Top"), track([[30, 20], [50, 20]], "SIG", .2, "Bottom"), via(30, 20, "SIG"),
    {...via(30.4, 20, "GND"), fromLayer:"Top", toLayer:"Inner 1"}]);
  bHalfPoured.stackup = WaffleStackup.build(["Signal", "Signal", "Signal", "Signal"]);
  bHalfPoured.pcbDrawing = {pours: [{layer:"Inner 1", net:"GND", count:0, data:"", bounds:[0, 0, 60, 40]}]};
  assert.deepEqual(F.returnPaths(bHalfPoured, defs, {net:"GND", distance:1}).map(x => [x.ok, x.nearest]), [], "with no pour on Inner 2, Top and Bottom both return in the Inner 1 pour: no layer change to stitch");

  const b6L = board([track([[10, 20], [30, 20]], "SIG", .2, "Inner 2"), track([[30, 20], [50, 20]], "SIG", .2, "Bottom"), via(30, 20, "SIG"),
    {...via(30.4, 20, "GND"), fromLayer:"Inner 1", toLayer:"Inner 3"}]);
  b6L.stackup = WaffleStackup.build(["Signal", "Plane", "Signal", "Plane", "Plane", "Signal"], [, "GND", , "GND", "Plane 4"]);
  assert.deepEqual(F.returnPaths(b6L, defs, {net:"GND", distance:1}).map(x => [x.ok, x.nearest]), [[false, null]], "Inner 1..Inner 3 buried via does not satisfy Inner 2->Bottom when Inner 4 is unassigned");
  b6L.items.push({...via(30.5, 20, "GND"), fromLayer:"Inner 3", toLayer:"Inner 4"});
  assert.deepEqual(F.returnPaths(b6L, defs, {net:"GND", distance:1}).map(x => [x.ok, x.nearest]), [[true, 0.5]], "Inner 3..Inner 4 buried via bridges Inner 2 and Bottom planes");

  // Stripline between an unassigned Plane and an otherNet (VCC) Plane must not accept a GND via terminating at the VCC plane.
  const b6LOther = board([track([[10, 20], [30, 20]], "SIG", .2, "Inner 2"), track([[30, 20], [50, 20]], "SIG", .2, "Bottom"), via(30, 20, "SIG"),
    pad(5, 5, .8, .8, "VCC"), {...via(30.4, 20, "GND"), fromLayer:"Inner 3", toLayer:"Inner 4"}]);
  b6LOther.stackup = WaffleStackup.build(["Signal", "Plane", "Signal", "Plane", "Plane", "Signal"], [, "Plane 1", , "VCC", "GND"]);
  assert.deepEqual(F.returnPaths(b6LOther, defs, {net:"GND", distance:1}).map(x => [x.ok, x.nearest]), [[false, null]], "buried GND via stopping at VCC plane does not satisfy Inner 2->Bottom");
  b6LOther.items.push({...via(30.5, 20, "GND"), fromLayer:"Inner 1", toLayer:"Inner 4"});
  assert.deepEqual(F.returnPaths(b6LOther, defs, {net:"GND", distance:1}).map(x => [x.ok, x.nearest]), [[true, 0.5]], "buried GND via spanning Inner 1..Inner 4 satisfies Inner 2->Bottom");

  // Multi-parenthesized plane names resolve against board nets, and return-path signature detects layerNames / via span edits.
  const bMultiParen = board([track([[10, 20], [30, 20]], "SIG", .2, "Top"), track([[30, 20], [50, 20]], "SIG", .2, "Bottom"), via(30, 20, "SIG"), pad(5, 5, .8, .8, "GND")]);
  bMultiParen.stackup = WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"], [, "Inner 1 (L2) (GND)", "Inner 2 (L3) (GND)"]);
  assert.deepEqual(F.returnPaths(bMultiParen, defs, {net:"GND", distance:1}).map(x => x.refLayers), [["Inner 1", "Inner 2"]], "multi-parenthesized plane labels resolve GND");
  F.applyPlan(bMultiParen, F.plan(bMultiParen, defs, {kind:"return", params:{net:"GND", distance:1}}));
  assert.equal(F.status(bMultiParen, defs)[0].stale, false);
  bMultiParen.layerNames = {"Inner 1": "VCC"};
  assert.equal(F.status(bMultiParen, defs)[0].stale, true, "layerNames change marks return fence stale");
});

test("DRC: Return Path Vias rule (when rules.js carries the patch)", () => {
  if (!WaffleRules.types.returnPathVia) { console.log("  (skipped: rules.js without the returnPathVia patch)"); return; }
  const b = board([track([[10, 20], [30, 20]], "SIG", .2, "Top"), track([[30, 20], [50, 20]], "SIG", .2, "Bottom"), via(30, 20, "SIG"), via(40, 30, "GND"), track([[40, 30], [45, 30]], "GND")]);
  const list = rules([{id:"rp", type:"returnPathVia", name:"ReturnPathVias", enabled:true, priority:1, scope:WaffleDesignQueryRecord.selector("all"), scope2:WaffleDesignQueryRecord.selector("net", "GND"), distance:1}]).list;
  b.rules = {format:"atrium-rules", version:2, units:"mm", list, defaults:{}, nets:{}};
  let out = WaffleRules.drc(b, defs, b.rules, {types:["returnPathVia"]});
  assert.equal(out.total, 1); assert.equal(out.violations[0].type, "returnPathVia");
  F.applyPlan(b, F.plan(b, defs, {kind:"return", params:{net:"GND", distance:1}}));
  out = WaffleRules.drc(b, defs, b.rules, {types:["returnPathVia"]});
  assert.equal(out.total, 0);
  // Not active by default: standard rule sets carry no Return Path Vias rule.
  assert.equal(WaffleRules.migrate(WaffleRules.defaults()).list.filter(r => r.type === "returnPathVia").length, 0);
});

test("Return Path Vias selects physical signal vias and reference nets independently", () => {
  const large = via(30, 20, "SIG", .8), small = via(30, 10, "SIG", .6);
  const items = [large, small, via(33, 20, "RETURN"), via(30.5, 20, "GND")];
  for (const v of [large, small]) items.push(track([[10, v.y], [30, v.y]], "SIG", .2, "Top"), track([[30, v.y], [50, v.y]], "SIG", .2, "Bottom"));
  const b = board(items);
  const r = {id:"rp", type:"returnPathVia", name:"Reference", enabled:true, priority:1, distance:1,
    scope:WaffleDesignQueryRecord.create("via where diameter >= 0.8 mm"), scope2:WaffleDesignQueryRecord.create('net where name = "RETURN"')};
  const check = scope2 => WaffleRules.drc(b, defs, rules([{...r, scope2}]), {types:["returnPathVia"]}).violations;
  const failed = check(r.scope2);
  assert.deepEqual(failed.map(v => v.id), [large.id]);
  assert.equal(failed[0].actual, 3); assert.equal(failed[0].required, 1);
  assert.deepEqual(check(WaffleDesignQueryRecord.selector("all")), [], "the nearby ground via meets the default reference");
});

test("Return Path Vias: a via answers to the highest-priority rule whose scopes match", () => {
  const signal = via(30, 20, "SIG");
  const b = board([signal, via(33, 20, "GND"), track([[10, 20], [30, 20]], "SIG", .2, "Top"), track([[30, 20], [50, 20]], "SIG", .2, "Bottom")]);
  const rule = (id, priority, distance, scope, net = "GND") => ({id, type:"returnPathVia", name:id, enabled:true, priority, distance,
    scope:WaffleDesignQueryRecord.create(scope), scope2:WaffleDesignQueryRecord.selector("net", net)});
  const found = list => WaffleRules.drc(b, defs, rules(list), {types:["returnPathVia"]}).violations.map(v => [v.id, v.ruleId]);
  // Both rules take the via; the near one asks for a return via within 1 mm, the far one within 5 mm.
  const near = p => rule("near", p, 1, "via"), far = p => rule("far", p, 5, "via where diameter >= 0.5 mm");
  assert.deepEqual(found([near(2), far(1)]), [], "the far rule comes first, and the via meets it");
  assert.deepEqual(found([near(1), far(2)]), [[signal.id, "near"]], "the near rule comes first, and the via fails it");
  // A rule whose reference scope names no net on the board takes no via.
  assert.deepEqual(found([rule("none", 1, 1, "via", "NONE"), far(2)]), [], "the far rule applies");
});

// ---------------------------------------------------------------- rigid-flex
test("fences keep out of flex regions and away from bends, by the Flex Via Keepout rule of the stitch net", () => {
  const S = WaffleStackup, st = S.preset(4); delete st.derived;
  st.substacks = [{id:"flex", name:"Flex", flex:true, layers:S.flexLayers(["Top", "Bottom"], st.layers.filter(S.isCopper))}];
  st.bends = [{id:"b", name:"Fold", a:[45, 0], b:[45, 40], angle:90, radius:1, width:2}];
  const xs = (regions, params = {}, allowInFlex = false) => {
    const b = board([track([[10, 20], [50, 20]], "RF")]);
    b.stackup = {...JSON.parse(JSON.stringify(st)), regions:regions.map(([stack, points], i) => ({id:"r" + i, name:stack, stack, points}))};
    b.rules = rules([{...WaffleRules.create().list.find(r => r.type === "flexVias"), allowInFlex}]);
    const p = F.plan(b, defs, {kind:"path", source:{net:"RF"}, params:{net:"GND", nudge:false, ...params}});
    assert.ok(p.add.length > 20);
    return {flex:p.add.filter(v => v.x > 24.7 && v.x < 35.3).length, bend:p.add.filter(v => Math.abs(v.x - 45) < 2.1).length, refused:p.stats.reasons.flex || 0};
  };
  const mixed = [["main", rect(0, 0, 25, 40)], ["flex", rect(25, 0, 35, 40)], ["main", rect(35, 0, 60, 40)]];
  const out = xs(mixed);
  assert.deepEqual([out.flex, out.bend, out.refused > 0], [0, 0, true]);
  // An all-flex board has nowhere else to put a via, so only its bends keep vias away.
  const all = xs([["flex", rect(0, 0, 60, 40)]]);
  assert.ok(all.flex > 0); assert.equal(all.bend, 0);
  const free = xs(mixed, {avoidFlex:false});
  assert.ok(free.flex > 0 && free.bend > 0);
  const allowed = xs(mixed, {}, true);
  assert.ok(allowed.flex > 0); assert.equal(allowed.bend, 0);
});

test("keep-outs stop fence and stitch vias only when they restrict vias (Waffle.keepoutBlocks)", () => {
  for (const m of ["pcb-draw"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const run = (kind, restrictions) => {
    const t = track([[10, 20], [50, 20]], "RF", .3);
    const items = [t];
    if (restrictions !== undefined) items.push({id:"ko", kind:"graphic", layer:"Keepout", width:0, closed:true, fill:true, points:rect(0, 0, 30, 40), keepoutRestrictions:restrictions});
    const b = board(items);
    const p = F.plan(b, defs, kind === "path" ? {kind:"path", source:{trackIds:[t.id]}, params:{net:"GND", pitch:1, ends:"terminate", nudge:false}}
      : {kind:"area", params:{net:"GND", pitch:3, pourLayers:"none"}});
    b.items.push(...p.add);
    return {placed:p.add.length, inside:p.add.filter(v => v.x < 30).length, rows:WafflePCBDraw.keepoutViolations(b, defs, {limit:Infinity}).filter(v => p.add.some(a => a.id === v.id))};
  };
  for (const kind of ["path", "area"]) {
    const free = run(kind);
    assert.ok(free.inside > 0, kind + ": vias fall where the keep-out goes");
    // A track-only keep-out lets the vias through: the same vias as without it.
    const tracks = run(kind, Waffle.keepoutBits.track);
    assert.equal(tracks.placed, free.placed, kind + ": a track-only keep-out stops no via");
    assert.deepEqual(tracks.rows, [], kind);
    // A via keep-out keeps them all out.
    const vias = run(kind, Waffle.keepoutBits.via);
    assert.equal(vias.inside, 0, kind + ": no via in a via keep-out");
    assert.ok(vias.placed > 0, kind);
    assert.deepEqual(vias.rows, [], kind);
  }
});

// ---------------------------------------------------------------- performance
test("dense board: fencing a 200 mm net at 1 mm pitch, both sides, takes the measured work", () => {
  const {d, defs: dd} = makeWaffleBenchmarkBoard();
  let k = 0; for (const i of d.items) if (i.kind === "via" || i.kind === "track") i.net = "N" + (k++ % 400);
  // A 200 mm meandering net through the dense area.
  const pts = [[5, 30.1]]; for (let i = 1; i <= 8; i++) pts.push([5 + i * 20, i % 2 ? 30.1 : 60.3]);
  const rf = track(pts, "RF", .25); d.items.push(rf); d.rules = rules();
  const t0 = timer(); WaffleRouter.world(d, dd, {revision:"bench"}); const build = timer() - t0;
  const runs = [];
  let p;
  for (let i = 0; i < 5; i++) { const c = WaffleRouter.core.clock(); p = F.plan(d, dd, {kind:"path", source:{net:"RF"}, params:{net:"GND", pitch:1}}, {revision:"bench"}); runs.push(WaffleRouter.core.clock() - c); }
  runs.sort((a, b) => a - b);
  const len = pts.slice(1).reduce((s, q, i) => s + Math.hypot(q[0] - pts[i][0], q[1] - pts[i][1]), 0);
  console.log("  dense " + d.items.length + " items, net " + len.toFixed(0) + " mm: world build " + build.toFixed(1) + " ms (cached afterwards), fence median " + runs[2].toFixed(1) + " ms of work, best " + runs[0].toFixed(1) + "; " + p.stats.candidates + " candidates, " + p.stats.placed + " placed, " + p.stats.skipped + " skipped, " + p.stats.nudged + " nudged");
  assert.ok(len >= 200);
  // Work is counted, not timed: a band of 1.5x either side of the measured 2.4 ms fails when the clock stops counting too.
  assert.ok(runs[2] > 2.4 / 1.5 && runs[2] < 2.4 * 1.5, "fence " + runs[2] + " ms of work");
});

let failed = 0;
for (const c of cases) {
  try { c.run(); console.log("PASS " + c.name); }
  catch (e) { failed++; console.log("FAIL " + c.name + "\n  " + (e && e.message) + "\n" + (e && e.stack || "")); }
}
if (failed) { if (typeof process !== "undefined") process.exitCode = 1; throw Error(failed + " via-fence test(s) failed"); }
