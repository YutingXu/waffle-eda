"use strict";
// Pours on a rigid-flex board (polygon-pour.js layerEnds): a region whose stack lacks the pour's layer ends the
// board for that layer, so the pour ends there with its board clearance, as at the outline.
//   * the films, vias at the border and every fill mode, in the JS core and the Rust/WebAssembly core;
//   * a layer that goes on into the next region pours across the border without a slit;
//   * only a pour that meets such a region signs it: its copper from before reads stale, every other stands;
//   * regions that do not tile the board or cannot be read, and a missing rigid-flex module, are said by the
//     repour, the Pours panel, MCP and every output, for copper filled now and for stored copper;
//   * a cutout just outside the box a pour works in keeps the board clearance too, and only the copper of such a pour,
//     poured here before it did, reads stale;
//   * the design rule check looks for the copper of a pour in such a region, and for its outline before it is poured;
//   * signing a board again reads no region again, and an edit in place is still seen;
//   * the 3D model of a panel holds the copper of its boards, poured or not, turned, mirrored or beside other boards.
// Run: node tests/pcb/pour-regions.cjs, or scripts/test-jsc.sh pour-regions
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const {appFile} = require("../support/app-source-paths.cjs"), {nativeRoundTrip} = require("../support/native-cad.cjs");
for (const m of ["model", "parts", "spatial", "pcb-pours", "pcb-appearance", "pcb-text-rich", "pcb-text", "vectorize", "stackup", "net-intent", "signals", "rules", "viastack", "board-shape",
  "rigid-flex", "polygon-pour", "pour-manager", "zip", "fab-outputs", "bom", "variants", "resolved-geometry", "step-export", "step-import", "board-edit", "panel"]) require(appFile(m + ".js"));
try { require("../../app/engine-core.js"); } catch { /* the JS core */ }
const A = Waffle, P = WafflePolygonPour, S = WaffleStackup, RF = WaffleRigidFlex, engine = globalThis.WaffleEngine?.available ? globalThis.WaffleEngine : null;
const cores = engine ? [["JS", undefined], ["WebAssembly", engine]] : [["JS", undefined]];
const withCore = (core, f) => { const e = globalThis.WaffleEngine; globalThis.WaffleEngine = core; try { return f(); } finally { globalThis.WaffleEngine = e; } };
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]], copy = v => JSON.parse(JSON.stringify(v));
const pour = (id, layer, fields = {}, points = rect(2, 2, 58, 38)) => P.make(points, {id, layer, net: "GND", clearance: .2, removeDeadCopper: false, ...fields});
const via = (id, x, y, net = "GND") => ({id, kind: "via", layer: "Multi", x, y, net, drill: .3, diameter: .6});
// 60 x 40 mm, four copper layers, cut at x = 15 and x = 45 (or along `lines`, or into the rings `stored`); the middle
// holds Inner 1 and Inner 2 alone.
function board(items, {outline = rect(0, 0, 60, 40), stored, lines = [[[15, 0], [15, 40]], [[45, 0], [45, 40]]], flexAt = [[30, 10]], holds = ["Inner 1", "Inner 2"]} = {}) {
  const p = A.project("Rigid-flex"), d = p.documents.find(x => x.kind === "pcb"), s = S.preset(4);
  delete s.derived;
  for (const l of s.layers) if (l.type === "Plane") l.type = "Signal";
  d.outline = outline; d.items = items;
  s.substacks = [{id: "flex", name: "Flex", flex: true, layers: S.flexLayers(holds, s.layers.filter(S.isCopper))}];
  d.stackup = copy(s);
  if (stored) { d.stackup.regions = stored.map((points, k) => ({id: "r" + k, name: "Region " + k, stack: "main", points: copy(points)})); S.touch(d); }
  else for (const [a, b] of lines) assert.ok(RF.splitRegion(d, {a, b}).ok);
  for (const at of flexAt) RF.assignStack(d, RF.regionsResolved(d).regionAt(at).id, "flex");
  return {p, d, defs: new Map(p.library.map(x => [x.id, x]))};
}
const fill = b => { const r = P.apply(b.d, b.defs, {project: b.p, reuse: false}); assert.deepEqual(r.failed || [], []); return r; };
const of = (b, id) => WaffleCopper.regions(b.d).filter(r => r.polygon === id);
const flatArea = q => { let s = 0; for (let i = 0, n = q.length, j = n - 2; i < n; j = i, i += 2) s += q[j] * q[i + 1] - q[i] * q[j + 1]; return Math.abs(s / 2); };
const area = rs => rs.reduce((s, r) => s + P.rings(r).reduce((a, q, k) => a + (k ? -1 : 1) * flatArea(q), 0), 0);
const covers = (rs, x, y) => rs.some(r => P.rings(r).reduce((n, q) => P._internal.pointInRing(x, y, q) > 0 ? !n : n, false));
// Copper of rs inside ring, mm².
const within = (rs, ring) => P.boolean([rs.flatMap(r => P.rings(r)), [ring]], w => w[0] !== 0 && w[1] !== 0)
  .reduce((s, i) => s + flatArea(i.outline.flat()) - i.holes.reduce((a, h) => a + flatArea(h.flat()), 0), 0);
const near = (a, b, e, what) => assert.ok(Math.abs(a - b) <= e, `${what}: ${a}, expected ${b}`);
const sides = ring => ring.map((a, i) => ({kind: "line", a, b: ring[(i + 1) % ring.length]}));
const cutout = (b, ...rings) => { b.d.boardShape = {version: 1, contour: sides(b.d.outline), cutouts: rings.map(sides), sig: WaffleBoardShape.signature(b.d.outline)}; assert.equal(WaffleBoardShape.holes(b.d).length, rings.length); return b; };
const stale = b => P.stale(b.d, b.defs, {project: b.p}).slice().sort();

for (const [name, core] of cores) withCore(core, () => {
  // ---- the films and the stored copper stop where the layer stops; Inner 1 runs through in one piece
  {
    const b = board([pour("top", "Top"), pour("in", "Inner 1")]);
    const film = WaffleFabOutputs.build(b.p, b.d, {date: new Date("2025-01-01T00:00:00Z")}).files.find(f => /\.GTL$/.test(f.name)).content;
    const xs = [...film.matchAll(/X(-?\d+)Y(-?\d+)D0[123]/g)].map(m => +m[1] / 1e6);
    assert.ok(xs.length > 7 && !xs.some(x => x > 15 && x < 45), name + ": the top film plots nothing between the rigid parts");
    fill(b);
    near(area(of(b, "top")), 936, .02, name + ": Top holds the two rigid parts alone");
    assert.equal(of(b, "top").length, 2);
    near(area(of(b, "in")), 56 * 36, 1e-6, name + ": Inner 1 is everywhere");
    assert.equal(of(b, "in").length, 1);
  }
  // ---- the board clearance holds from the border, on the layer that ends there
  {
    const b = board([pour("top", "Top", {boardClearance: .5}), pour("in", "Inner 1", {boardClearance: .5})]); fill(b);
    near(area(of(b, "top")), 2 * 12.5 * 36, .02, name + ": Top ends 0.5 mm before the border");
    near(area(of(b, "in")), 56 * 36, 1e-6, name + ": Inner 1 passes it");
  }
  // ---- borders off the grid's directions that meet in the middle of another region's side
  {
    const b = board([pour("top", "Top"), pour("in", "Inner 1"), pour("low", "Bottom")], {lines: [[[13.37, 0], [21.13, 40]], [[41.7, 0], [35.9, 40]], [[0, 11.3], [60, 23.9]]], flexAt: [[30, 5], [30, 35]]});
    assert.ok(RF.regionsResolved(b.d).regions.length === 6 && RF.regionsResolved(b.d).coverage.ok);
    fill(b);
    for (const id of ["top", "low"]) {
      assert.equal(of(b, id).length, 2, name + ": two rigid ends, each one piece over its own border");
      assert.ok(of(b, id).every(r => r.count === 1), "with no slit in it");
      for (const g of RF.regionsResolved(b.d).regions) if (g.flex) near(within(of(b, id), g.points.flat()), 0, 1e-9, name + ": no copper in " + g.name);
    }
    assert.deepEqual([of(b, "in").length, of(b, "in")[0].count], [1, 1]);
    near(area(of(b, "in")), 56 * 36, 1e-6, "Inner 1 over six regions");
  }
  // ---- a cut across a notch, split now and as versions up to 0.8.8 stored it: those regions hold edges that run out
  //      and back over themselves, which are no end of the layer
  const notched = [[0, 0], [25, 0], [25, 6], [33, 6], [33, 0], [60, 0], [60, 40], [0, 40]], turned = copy(notched).reverse();
  for (const [outline, stored] of [[notched], [turned], [turned, [[[0, 3], [0, 40], [60, 40], [60, 3]], [[60, 3], [60, 0], [33, 0], [33, 3], [0, 3]], [[25, 3], [25, 0], [0, 0], [0, 3]], [[33, 3], [33, 6], [25, 6], [25, 3], [0, 3]]]]]) {
    const b = board([pour("top", "Top", {boardClearance: 1}, rect(-1, -1, 61, 41))], {outline, stored, lines: [[[0, 3], [60, 3]]], flexAt: [[50, 1]]});
    assert.equal(fill(b).stats.polygons.top.warning, undefined, "regions that hold every part of the board once leave nothing open");
    // The board without its right foot, 1 mm from every edge: the notch's corners are the only round ones.
    const left = {p: b.p, defs: b.defs, d: {...b.d, stackup: undefined, pcbDrawing: undefined, outline: [[0, 0], [25, 0], [25, 6], [33, 6], [33, 3], [60, 3], [60, 40], [0, 40]]}};
    fill(left);
    near(area(of(b, "top")), area(of(left, "top")), .01, name + ": the copper beside the notch stays");
  }
  // ---- a slanted cut past a notch's corner, split now and as versions up to 0.8.8 stored it: there the edges that run
  //      out and back over themselves are rounded apart
  const slanted = [[8, 14], [1, 20], [2, 24], [14.2, 8.2]].flatMap(([y0, y1]) => [[y0, y1, false], [y0, y1, true]]);
  slanted.push([1, 20, false, [[[34.7368421053, 12], [22, 12], [22, 40], [0, 40], [0, 1]], [[0, 1], [0, 0], [60, 0], [60, 20]], [[60, 20], [60, 40], [40, 40], [40, 13.6666666667], [0, 1]], [[40, 13.6666666667], [40, 12], [34.7368421053, 12], [0, 1]]]],
    [8, 14, false, [[[40, 12], [22, 12], [22, 40], [0, 40], [0, 8]], [[0, 8], [0, 0], [60, 0], [60, 14]], [[60, 14], [60, 40], [40, 40], [40, 12], [0, 8]]]]);
  for (const [y0, y1, turn, stored] of slanted) {
    const at = x => y0 + (y1 - y0) * x / 60, arm = y1 > y0 ? 50 : 10, right = arm === 50, way = ring => turn ? ring.reverse() : ring;
    const outline = way([[0, 0], [60, 0], [60, 40], [40, 40], [40, 12], [22, 12], [22, 40], [0, 40]]), what = `${name}: a cut from ${y0} to ${y1}${turn ? ", outline reversed" : ""}${stored ? ", as stored before" : ""}`;
    const b = board([pour("top", "Top", {boardClearance: .3}, rect(0, 0, 60, 40))], {outline, stored, lines: [[[0, y0], [60, y1]]], flexAt: [[arm, 30]]});
    assert.equal(fill(b).stats.polygons.top.warning, undefined, what);
    assert.equal(of(b, "top").length, 1, what + ": one piece over the regions that hold Top");
    const left = {p: b.p, defs: b.defs, d: {...b.d, stackup: undefined, pcbDrawing: undefined,
      outline: right ? [[0, 0], [60, 0], [60, y1], [40, at(40)], [40, 12], [22, 12], [22, 40], [0, 40]] : [[0, 0], [60, 0], [60, 40], [40, 40], [40, 12], [22, 12], [22, at(22)], [0, y0]]}};
    fill(left);
    near(area(of(b, "top")), area(of(left, "top")), .01, what);
  }
  // ---- two pours that mirror each other on a board drawn around the origin: each has its own end of the layer
  for (const fields of [{}, {boardClearance: .5}]) for (const side of [1, -1]) {
    const right = rect(5, -10, 20, 10), left = right.map(([x, y]) => [-x, side * y]);
    const b = board([pour("left", "Top", fields, left), pour("right", "Top", {...fields, pourIndex: 1}, right)], {outline: rect(-30, -20, 30, 20), lines: [[[0, -20], [0, 20]]], flexAt: [[20, 0]]});
    fill(b);
    assert.deepEqual([area(of(b, "right")), of(b, "right").length], [0, 0], name + ": no copper where the board has no Top");
    near(area(of(b, "left")), 300, 1e-6, name + ": the pour at the other side is whole");
  }
  // ---- a cutout beside the pour's own box: the board clearance holds from it as from one inside the box
  for (const fields of [{}, {neckWidth: .3}, {fillMode: "outline", hatchWidth: .4}]) {
    const b = cutout(board([pour("top", "Top", {boardClearance: 1.1, ...fields}, rect(5, 5, 20, 35)), pour("wide", "Bottom", {boardClearance: 1.1}, rect(5, 5, 40, 35))], {lines: [], flexAt: []}), rect(20.5, 12, 30, 20)); fill(b);
    const what = name + ": a cutout beside the pour, " + JSON.stringify(fields), rs = of(b, "top");
    near(within(rs, rect(19.4, 12, 21, 20).flat()), 0, 1e-9, what);
    if (!Object.keys(fields).length) near(area(rs), within(of(b, "wide"), rect(5, 5, 20, 35).flat()), .002, what + ": the copper of a pour whose box holds the cutout");
    assert.ok(covers(rs, 19.35, 16) && covers(rs, 19.95, 10.5) && covers(rs, 19.95, 21.5), what + ": and the copper goes up to it");
  }
  // ---- thermals and vias at a border: the rigid part's copper and links are those of a board that ends there. A via
  //      centred beyond it has no land on Top: what the copper meets of it is its bore, as an unplated hole
  {
    const at = (x, fields, ends, others = [via("w", 5, 9)]) => {
      const hole = ends && x > 15 ? {id: "v", kind: "pad", layer: "Multi", x, y: 20, net: "", number: "", w: .3, h: .3, drill: .3, shape: "circle", plated: false} : via("v", x, 20);
      const b = board([pour("top", "Top", {viaConnectStyle: "relief", removeDeadCopper: true, ...fields}), hole, ...others]);
      if (ends) { delete b.d.stackup; b.d.outline = rect(0, 0, 15, 40); }
      fill(b); return b;
    };
    for (const fields of [{}, {boardClearance: .3}, {viaConnectStyle: "direct"}, {viaConnectStyle: "none"}]) for (const x of [14.7, 14.95, 15, 15.1, 15.3, 15.6]) {
      const b = at(x, fields), edge = at(x, fields, true), what = `${name}: via at ${x}, ${JSON.stringify(fields)}`;
      near(within(of(b, "top"), rect(15, 0, 45, 40).flat()), 0, 1e-9, what);
      near(area(of(b, "top")), area(of(edge, "top")), .002, what);
      assert.deepEqual(of(b, "top").map(r => r.links), of(edge, "top").map(r => r.links), what);
    }
    const b = at(30, {}, false, []);
    assert.equal(of(b, "top").length, 0, "a via in the flex part alone holds no copper of a layer that is not there");
    assert.deepEqual(stale(b), [], "and the empty pour is current");
  }
  // ---- hatched, outline, necks and internal planes
  {
    const flex = rect(15, 0, 45, 40).flat();
    for (const fields of [{fillMode: "hatched", hatchPitch: 1, hatchWidth: .2, hatchAngle: 45}, {fillMode: "outline", hatchWidth: .4}, {neckWidth: .3}]) {
      const b = board([pour("top", "Top", fields)]); fill(b);
      near(within(of(b, "top"), flex), 0, 1e-9, name + ": " + JSON.stringify(fields));
      if (fields.fillMode !== "hatched") assert.equal(of(b, "top").length, 2);
      if (fields.fillMode === "outline") assert.ok(covers(of(b, "top"), 14.8, 20) && !covers(of(b, "top"), 14.4, 20), "the band runs along the border");
    }
    const b = board([pour("plane", "Inner 1", {powerPlane: {sourceLayer: "PLANE1", pad: {expansion: .2, airGap: .25, width: .25, entries: 4}, via: {expansion: .2, airGap: .25, width: .25, entries: 4}}}, rect(0, 0, 60, 40)), via("v", 30, 20), via("w", 7, 7, "SIG")], {holds: ["Inner 2"]}); fill(b);
    near(within(of(b, "plane"), flex), 0, 1e-9, name + ": a plane ends with its layer");
    assert.ok(area(of(b, "plane")) > 1190);
  }
  // ---- a pour that the Board Outline Clearance rule keeps further from the outline keeps that distance where its layer ends
  {
    const split = x => [rect(0, 0, x, 40), rect(x, 0, 60, 40)], b = board([pour("top", "Top", {}, rect(1, 1, 14, 39))], {stored: split(15)}), R = WaffleRules;
    R.store(b.d, b.p, {...R.create(), list: [{type: "boardOutlineClearance", id: "edge", name: "Edge", enabled: true, priority: 1, gap: 2, scope: {languageVersion: 1, source: "object"}}]});
    fill(b);
    const right = () => Math.max(...of(b, "top").map(r => r.bounds[2]));
    near(right(), 13, .001, name + ": 2 mm from the border, as from the outline");
    assert.deepEqual(stale(b), []);
    split(15.5).forEach((points, k) => { b.d.stackup.regions[k].points = points; }); S.touch(b.d);
    assert.deepEqual(stale(b), ["top"], name + ": the border moved within that distance");
    fill(b); near(right(), 13.5, .001, name + ": the border moved");
    // Regions that leave a strip open within that distance: the pour ends before it, and that is said.
    b.d.stackup.regions[0].points = rect(0, 0, 15.2, 40); b.d.stackup.regions[1].points = rect(15.8, 0, 60, 40); S.touch(b.d);
    fill(b); near(right(), 13.2, .001, name + ": 2 mm from the strip");
    assert.match(P.regionsWarning(b.d, b.defs, {project: b.p}), /where Top is not certain/);
  }
  // ---- a one-layer flex is a substack over the whole board: the layers of the main stack it lacks are nowhere
  for (const fields of [{}, {boardClearance: .5}]) {
    const b = board([pour("top", "Top", fields), pour("in", "Inner 1", fields), pour("low", "Bottom", fields)], {lines: [], holds: ["Inner 1"]});
    assert.ok(Object.values(fill(b).stats.polygons).every(s => !s.warning));
    assert.deepEqual([of(b, "top"), of(b, "low"), stale(b)], [[], [], []], name + ": no copper on layers the board is not made with");
    near(area(of(b, "in")), 56 * 36, .02, name + ": and all of it on its one layer");
  }
  // ---- an outline made larger on every side after the split: the regions follow it, and the copper follows them.
  //      Regions that overlap stay as they are stored: what is in no region is then a ring around them
  for (const twice of [false, true]) {
    const all = rect(-9, -9, 69, 49), b = board([pour("top", "Top", {boardClearance: .5}, all), pour("in", "Inner 1", {boardClearance: .5}, all)], {lines: [[[30, 0], [30, 40]]], flexAt: [[45, 10]]});
    b.d.outline = rect(-5, -5, 65, 45);
    if (twice) for (const q of b.d.stackup.regions.find(g => g.stack === "flex").points) if (q[0] === 30) q[0] = 29;
    S.touch(b.d);
    const made = fill(b).stats.polygons;
    if (!twice) for (const [id, x] of [["top", 29.5], ["in", 64.5]]) {
      near(area(of(b, id)), (x + 4.5) * 49, .02, name + ": the copper follows the outline on " + id);
      assert.equal(made[id].warning, undefined);
    }
    else for (const [id, x] of [["top", 28.5], ["in", 59.5]]) {
      near(area(of(b, id)), (x - .5) * 39, .02, name + ": the regions inside the ring keep their copper on " + id);
      near(within(of(b, id), rect(.5, .5, x, 39.5).flat()), (x - .5) * 39, .02, name + ": and the ring holds none");
      assert.match(made[id].warning, /do not cover the board exactly once/);
    }
  }
});
if (engine) for (const fields of [{}, {boardClearance: .4}, {fillMode: "hatched"}, {fillMode: "outline"}, {neckWidth: .4}]) {
  const made = cores.map(([, core]) => withCore(core, () => { const b = board([pour("top", "Top", fields), via("v", 15.2, 20), via("w", 8, 9, "SIG")], {lines: [[[13.37, 0], [21.13, 40]], [[45, 0], [45, 40]]]}); fill(b); return b.d.pcbDrawing.pours; }));
  assert.deepEqual(made[1], made[0], "both cores store the same copper: " + JSON.stringify(fields));
}
console.log("ok - a pour ends where its layer ends, and passes a border its layer passes (" + cores.map(c => c[0]).join(" and ") + ")");

// ---- the signature: only a pour the regions cut signs them, by what it reads of them
{
  const items = () => [pour("top", "Top"), pour("in", "Inner 1"), pour("left", "Top", {pourIndex: 1}, rect(2, 2, 15, 38)), pour("apart", "Bottom", {boardClearance: .5}, rect(2, 2, 14.5, 38))];
  const plain = board(items(), {lines: [], flexAt: []}), before = P.polygonSignatures(plain.d, plain.defs, {project: plain.p});
  const b = board(items()), signs = () => P.polygonSignatures(b.d, b.defs, {project: b.p}), after = signs();
  for (const id of ["in", "left", "apart"]) assert.equal(after[id], before[id], id + " signs as on a board of one stack");
  assert.notEqual(after.top, before.top);
  // Copper made without the regions, as before they were read: only the pour they cut is stale.
  const old = {...b.d, stackup: undefined}; P.apply(old, b.defs, {project: b.p, reuse: false}); b.d.pcbDrawing = old.pcbDrawing;
  near(area(of(b, "top")), 56 * 36, 1e-6, "the copper from before fills the flex part");
  assert.deepEqual(stale(b), ["top"]);
  fill(b); assert.deepEqual(stale(b), []);
  const saved = nativeRoundTrip(b.p), again = saved.documents.find(x => x.kind === "pcb");
  assert.deepEqual(P.stale(again, b.defs, {project: saved}), [], "saved and opened again, the copper is current");
  RF.addBend(b.d, {a: [30, 0], b: [30, 40]});
  assert.deepEqual(stale(b), [], "a bend line makes no pour stale");
  const move = (from, to) => { for (const g of b.d.stackup.regions) for (const q of g.points) if (q[0] === from) q[0] = to; S.touch(b.d); };
  move(15, 18);
  assert.deepEqual(stale(b), ["top"], "a border that moves away from the other pours");
  fill(b); near(area(of(b, "top")), (16 + 13) * 36, .02, "the pour follows the border");
  move(18, 10);
  assert.deepEqual(stale(b), ["apart", "left", "top"], "a border that moves into them");
  fill(b); near(area(of(b, "left")), 8 * 36, .02, "both pours of the layer follow it"); near(area(of(b, "top")), (8 + 13) * 36, .02, "both pours of the layer follow it");
  RF.assignStack(b.d, RF.regionsResolved(b.d).regionAt([30, 10]).id, "main");
  assert.deepEqual(stale(b), ["apart", "left", "top"], "the region gets the full stack");
  fill(b); near(area(of(b, "top")), 56 * 36, 1e-6, "and its copper");
  // A border moved to its mirrored place, or from 0 to 2: every number that changes does so in its top bits alone.
  for (const [from, to] of [[-10, 10], [10, -10], [0, 2]]) {
    const c = board([pour("top", "Top", {}, rect(-28, -18, 28, 18))], {outline: rect(-30, -20, 30, 20), lines: [[[from, -20], [from, 20]]], flexAt: [[25, 0]]});
    fill(c);
    for (const g of c.d.stackup.regions) for (const q of g.points) if (q[0] === from) q[0] = to;
    S.touch(c.d);
    assert.deepEqual(stale(c), ["top"], `a border from ${from} to ${to}`);
    P.apply(c.d, c.defs, {project: c.p});
    near(area(of(c, "top")), (28 + to) * 36, .02, "Repour All follows it");
  }
  console.log("ok - copper reads stale where the regions change it, and nowhere else");
}

// ---- the clearance from a cutout beside a pour: only copper poured here without it reads stale
{
  const c = {boardClearance: 1.1}, ids = ["apart", "beside", "corner", "holds", "none"];
  const b = cutout(board([pour("beside", "Top", c, rect(5, 5, 20, 35)), pour("holds", "Bottom", c, rect(5, 5, 25, 35)), pour("apart", "Inner 1", c, rect(5, 5, 19.3, 35)), pour("none", "Inner 2", {}, rect(5, 5, 20, 35)),
    pour("corner", "Inner 1", {...c, pourIndex: 1}, rect(31, 5, 50, 11))], {lines: [], flexAt: []}), rect(20.5, 12, 30, 20));
  fill(b);
  assert.deepEqual(stale(b), []);
  const drawing = b.d.pcbDrawing, came = {...drawing, pours: drawing.pours.map(r => ({...r, source: "altium"}))}, signs = pcbDrawing => P.polygonSignatures({...b.d, pcbDrawing}, b.defs, {project: b.p});
  // The signatures of a build that kept no such clearance, which are those of copper that came with the board.
  const before = signs(came), now = signs(drawing);
  assert.deepEqual(ids.filter(id => now[id] !== before[id]), ["beside"], "the others are farther from it, hold it in their box, or ask for no clearance");
  const signed = from => { b.d.pcbDrawing = {...from, pourSignatures: before}; for (const i of b.d.items) i.copperBasis = {...i.copperBasis, inputs: before[i.id]}; };
  signed(came); assert.deepEqual(stale(b), [], "copper that came with the board stands");
  signed(drawing); assert.deepEqual(stale(b), ["beside"]);
  P.apply(b.d, b.defs, {project: b.p});
  assert.deepEqual(stale(b), []);
  const saved = nativeRoundTrip(b.p);
  assert.deepEqual(P.stale(saved.documents.find(x => x.kind === "pcb"), b.defs, {project: saved}), [], "saved and opened again, the copper is current");
  console.log("ok - a cutout beside a pour makes that pour's old copper stale, and no other");
}

// ---- a file that names its layers another way: the regions hold the same layers
{
  const b = board([pour("top", "Top"), pour("in", "Inner 1")]), names = {Top: "F.Cu", Bottom: "Bottom Layer", "Inner 1": "Mid-Layer 1", "Inner 2": "In2.Cu"};
  const other = copy(b.p), d = other.documents.find(x => x.kind === "pcb");
  for (const i of d.items) i.layer = names[i.layer];
  for (const stack of [d.stackup, ...d.stackup.substacks]) for (const l of stack.layers) if (l.key) l.key = names[l.key];
  WaffleLayers.readProject(other);
  const old = {p: other, d, defs: b.defs};
  fill(b); fill(old);
  assert.deepEqual(copy(d.pcbDrawing.pours), copy(b.d.pcbDrawing.pours));
  near(area(of(old, "top")), 936, .02, "Top ends at the borders under any name"); assert.deepEqual(stale(old), []);
  console.log("ok - regions read from a file with other layer names hold the same layers");
}

// ---- regions nobody can go by are said, and hold no copper
{
  const said = (change, id = "top") => { const b = board([pour("top", "Top"), pour("in", "Inner 1")]); change(b.d.stackup); S.touch(b.d); const r = fill(b); return {b, warning: r.stats.polygons[id].warning}; };
  assert.equal(said(() => {}).warning, undefined);
  const whole = /do not cover the board exactly once/;
  const gap = said(st => { for (const q of st.regions.find(g => g.points.some(q => q[0] === 60)).points) if (q[0] === 45) q[0] = 50; }, "in");
  assert.match(gap.warning, whole); near(area(of(gap.b, "in")), 51 * 36, .02, "no copper where there is no region");
  const over = said(st => { for (const q of st.regions.find(g => g.stack === "flex").points) if (q[0] === 45) q[0] = 50; });
  assert.match(over.warning, whole); near(area(of(over.b, "top")), (13 + 8) * 36, .02, "nor where one of two regions lacks the layer");
  const lost = said(st => { st.regions.find(g => g.stack === "flex").points = null; }, "in");
  assert.match(lost.warning, whole); near(area(of(lost.b, "in")), 26 * 36, .02, "nor in a region without a shape");
  const unknown = said(st => { st.regions.find(g => g.stack === "flex").stack = "gone"; }, "in");
  assert.match(unknown.warning, whole); near(area(of(unknown.b, "in")), 26 * 36, .02, "nor in a region of a stack the board does not have");
  assert.deepEqual(stale(unknown.b), []);

  // Of regions that hold a part of the board twice, one too far off to be signed does not move the copper either.
  const far = board([pour("top", "Top", {}, rect(2, 2, 58, 11))], {lines: [[[37, 0], [21, 40]], [[0, 26], [60, 25]]], flexAt: [[55, 3]]});
  far.d.stackup.regions.push({id: "twice", name: "Twice", stack: "main", points: rect(5, 32, 9, 36)}); S.touch(far.d); fill(far);
  assert.equal(RF.regionsResolved(far.d).coverage.ok, false);
  const kept = JSON.stringify(of(far, "top"));
  RF.assignStack(far.d, RF.regionsResolved(far.d).regionAt([55, 37]).id, "flex");
  assert.deepEqual(stale(far), []); fill(far);
  assert.equal(JSON.stringify(of(far, "top")), kept, "copper that does not read stale is the copper a repour gives");

  // An outline made longer after the split: the region at that end follows it. A border moved away from the next region leaves a gap.
  const date = new Date("2025-01-01T00:00:00Z"), long = board([pour("in", "Inner 1", {}, rect(2, 2, 78, 38)), pour("left", "Top", {}, rect(2, 2, 12, 38))]), told = [];
  const says = () => WaffleFabOutputs.build(long.p, long.d, {date}).warnings.filter(w => whole.test(w)), rows = () => WafflePourManager.rows(long.d, long.defs, {project: long.p});
  const repour = () => P.repour(long.d, long.defs, {project: long.p}, fn => fn(), m => told.push(m));
  assert.deepEqual(says(), []);
  repour(); assert.deepEqual(told.splice(0), ["Polygon pours repoured"]);
  long.d.outline = rect(0, 0, 80, 40);
  repour(); assert.deepEqual(told.splice(0), ["Polygon pours repoured"]);
  near(area(of(long, "in")), 76 * 36, .02, "the copper follows the outline");
  assert.deepEqual(says(), []);
  for (const q of long.d.stackup.regions.find(g => g.points.some(q => q[0] === 60)).points) if (q[0] === 45) q[0] = 50;
  S.touch(long.d);
  const words = says();
  assert.equal(words.length, 1, "the films filled for the outputs say it");
  assert.match(words[0], /where Inner 1 is not certain/);
  repour(); assert.match(told[0], /^Polygon pours repoured · Warning: .*exactly once/);
  near(area(of(long, "in")), 53 * 36, .02, "no copper in the gap or past the regions");
  repour(); assert.match(told[1], /^Polygon pours are up to date · Warning: .*exactly once/);
  assert.deepEqual(says(), words, "and the films of the stored copper");
  const readme = WaffleFabOutputs.build(long.p, long.d, {date}).files.find(f => /read ?me/i.test(f.name));
  assert.match(readme.content.replace(/\s+/g, " "), whole);
  assert.ok(WaffleSTEP.build(long.p, long.d, {copper: true, date}).notes.some(n => whole.test(n)), "and the STEP file");
  assert.deepEqual(rows().map(r => [r.id, r.warning === words[0]]), [["in", true], ["left", false]], "the Pours panel names the pour it is about");

  const b = board([pour("top", "Top")]), keep = globalThis.WaffleRigidFlex;
  fill(b); b.d.stackup.regions = {}; S.touch(b.d);
  assert.throws(() => WaffleFabOutputs.build(b.p, b.d, {date}), /no outputs were made.*board regions cannot be read/);
  assert.deepEqual(stale(b), ["top"], "regions that cannot be read vouch for no copper");
  const r = P.repourAll(b.d, b.defs, {project: b.p, reuse: false});
  assert.match(r.failed?.[0]?.reason || "", /board regions cannot be read/);
  // Without the module, in a host that cannot load it.
  const c = board([pour("top", "Top")]); fill(c);
  delete globalThis.WaffleRigidFlex;
  globalThis.WaffleLazy = {need: () => Promise.reject(Error("no such module")), needsRuleQuery: () => false};
  try {
    assert.equal(P.inspectCopper(c.d, c.defs, {project: c.p}).reason, "WaffleRigidFlex");
    assert.throws(() => P.apply(c.d, c.defs, {project: c.p}), /rigid-flex module/);
    assert.throws(() => P.outputCopper(c.d, c.defs, {project: c.p}), /rigid-flex module.*No outputs were made/);
  } finally { globalThis.WaffleRigidFlex = keep; delete globalThis.WaffleLazy; }
  assert.deepEqual(stale(c), []);
  console.log("ok - regions that do not tile the board, unreadable regions and a missing module are said");
}

// ---- a panel holds the copper of its boards: no pour is filled against the regions of one board in the panel's frame
// What the 3D model of a document holds: the area of each copper layer, and as `board` the material seen from above.
function modelled(project, doc, options = {}) {
  let mesh; const out = {board: 0};
  WaffleSTEP.build(project, doc, {copper: true, components: false, format: "glb", ...options, meshResult: m => mesh = m});
  for (const {name, positions: v, indices} of mesh.parts) {
    const layer = / copper$/.test(name) ? name.replace(" copper", "") : "board";
    for (let i = 0; i < indices.length; i += 3) {
      const [a, b, c] = [0, 1, 2].map(k => v.subarray ? v.subarray(3 * indices[i + k], 3 * indices[i + k] + 3) : v.slice(3 * indices[i + k], 3 * indices[i + k] + 3));
      if (Math.abs(a[2] - b[2]) < 1e-6 && Math.abs(a[2] - c[2]) < 1e-6) out[layer] = (out[layer] || 0) + Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 4;
    }
  }
  return out;
}
for (const [holds, one] of [[["Top", "Bottom"], 2016], [["Inner 1"], 936]]) {
  const b = board([pour("top", "Top")], {holds}), panel = WafflePanel.create(b.p, {board: b.d.id, rows: 2, cols: 2}), options = {copper: true, components: false, timestamp: "2025-01-01T00:00:00"};
  b.p.documents.push(panel);
  const plotted = () => { const {project, doc} = WafflePanel.stepInput(b.p, panel, options); return {...WaffleFabOutputs.stepArtwork(project, doc).copper, top: modelled(project, doc).Top}; };
  const step = () => WafflePanel.step(b.p, panel, options), again = /filled again for this export/;
  const never = plotted(), first = step();
  // (2.3 mm² are the three fiducials on the rails.)
  near(area(never.regions), 4 * one, .1, "a panel of boards never poured"); near(never.top, 4 * one + 2.3, .3, "and in its model"); assert.equal(never.state, "filled");
  assert.ok(first.notes.some(n => again.test(n)));
  assert.equal(b.d.pcbDrawing?.pours, undefined, "the board is not changed");
  fill(b);
  const stored = plotted(), second = step();
  near(area(stored.regions), 4 * one, .1, "a panel of poured boards"); near(stored.top, never.top, 1e-6, "and in its model"); assert.equal(stored.state, "current");
  assert.ok(!second.notes.some(n => again.test(n)));
  assert.deepEqual(second.data, first.data, "the STEP file is the same");
  b.d.stackup.regions[0].stack = "gone"; S.touch(b.d);
  assert.ok(step().notes.some(n => /do not cover the board exactly once/.test(n)), "and it says what a board's regions leave open");
  b.d.stackup.regions = {}; S.touch(b.d);
  assert.ok(step().notes.some(n => /^Copper pours are missing from this file: .*board regions cannot be read/.test(n)));
}
// Regions that cannot be read: the file says that the pours are not in it and why, and holds all other copper and the silkscreen.
{
  const b = board([pour("top", "Top"), {id: "t", kind: "track", layer: "Top", points: [[3, 3], [13, 3]], width: .3, net: "A"}, {id: "s", kind: "graphic", layer: "Silk", points: [[3, 5], [13, 5]], width: .2}], {holds: ["Top", "Bottom"]});
  const panel = WafflePanel.create(b.p, {board: b.d.id, rows: 1, cols: 2, fiducials: {enabled: false}}), options = {copper: true, silk: true, components: false};
  b.p.documents.push(panel); b.d.stackup.regions = {}; S.touch(b.d);
  const flat = WafflePanel.stepInput(b.p, panel, options), outputs = o => [
    ...["step", "glb"].map(format => ["board " + format, 1, modelled(b.p, b.d, {silk: true}), WaffleSTEP.build(b.p, b.d, {...options, ...o, format})]),
    ["panel", 2, modelled(flat.project, flat.doc, {silk: true}), WafflePanel.step(b.p, panel, {...options, ...o})]];
  for (const [what, boards, model, {notes}] of outputs()) {
    near(model.Top, boards * (10 * .3 + Math.PI * .15 ** 2), .05 * boards, what + ": the tracks alone");
    const said = notes.filter(n => /missing from this file/.test(n));
    assert.equal(said.length, 1, what + ": " + notes.join(" "));
    assert.match(said[0], /^Copper pours are missing from this file: GND on Top\. .*board regions cannot be read.* The other copper is in it\.$/, what);
    assert.ok(notes.some(n => /^Copper and silkscreen are separate/.test(n)), what);
  }
  let mesh; WaffleSTEP.build(b.p, b.d, {...options, format: "glb", meshResult: m => mesh = m});
  assert.ok(mesh.parts.some(p => p.name === "Top silkscreen"), "the silkscreen is in the model");
  // Artwork that cannot be read at all is not in the file either, and that is said.
  const keep = globalThis.WaffleFabOutputs;
  globalThis.WaffleFabOutputs = {...keep, stepArtwork() { throw Error("no artwork"); }};
  try {
    for (const [what, , , {notes}] of outputs()) assert.ok(notes.includes("Copper and silkscreen are missing from this file. The board could not be analysed: no artwork"), what + ": " + notes.join(" "));
    for (const [what, , , {notes}] of outputs({silk: false})) assert.ok(notes.includes("Copper is missing from this file. The board could not be analysed: no artwork"), what);
  } finally { globalThis.WaffleFabOutputs = keep; }
}
// Turned, mirrored and mixed boards: each keeps its copper, on the side it shows, and the panel its material.
{
  const wide = rect(0, 0, 60, 20), lines = [[[14, 0], [18, 20]], [[44, 0], [44, 20]]], all = ["Top", "Bottom", "Inner 1", "Inner 2"];
  const make = (name, layers, o) => { const b = board(layers.map(l => pour(l, l, {}, rect(1, 1, (o?.outline || wide)[2][0] - 1, 19))), {outline: wide, lines, ...o}); b.d.name = name; return b; };
  const flex = o => make("Hinge", ["Top", "Bottom", "Inner 1"], {holds: ["Top", "Inner 1"], ...o});
  const plain = layers => { const b = make("Plain", ["Top", "Bottom"]), s = S.preset(layers); delete s.derived; for (const l of s.layers) if (l.type === "Plane") l.type = "Signal"; b.d.stackup = copy(s); return b; };
  const other = () => make("Other", all, {holds: ["Inner 1", "Inner 2"]});
  const differ = /have different layer stacks: .*The model has one build-up, that of Hinge\./;
  for (const [what, first, second, params, words] of [["turned", flex(), null, {rows: 2, cols: 2, rotation: 90}], ["turned in alternate rows", flex(), null, {rows: 2, cols: 1, alternate: "rows"}],
    ["mirrored", flex(), null, {rows: 1, cols: 2, cells: {"0,1": {mirror: true}}}], ["mirrored and turned", flex(), null, {rows: 1, cols: 2, rotation: 270, cells: {"0,0": {mirror: true}}}],
    ["a slot from board to board", flex({outline: rect(0, 0, 40, 20), lines: [[[14, 0], [18, 20]]]}), null, {}],
    ["edge to edge", flex(), null, {rows: 2, cols: 2, spacing: 0, separation: "vscore"}], ["rails all round", flex(), null, {rows: 2, cols: 2, rails: {top: true, bottom: true, left: true, right: true}}],
    ["another flex stack", flex(), other(), {}], ["beside a rigid board", flex(), plain(4), {}], ["after a rigid board of two layers", plain(2), flex(), {}, differ], ["before one", flex(), plain(2), {}, differ]]) {
    const {p} = first;
    if (second) { second.d.id = "second"; p.documents.push(second.d); }
    const panel = WafflePanel.create(p, {board: first.d.id, rows: 1, cols: 2, ...(second && {cells: {"0,1": {board: "second"}}}), fiducials: {enabled: false}, ...params});
    p.documents.push(panel);
    const want = {}, {project, doc} = WafflePanel.stepInput(p, panel, {copper: true, components: false}), got = modelled(project, doc);
    for (const i of WafflePanel.layout(p, panel).instances) for (const [layer, size] of Object.entries(modelled(p, i.board))) if (layer !== "board") want[i.transform.layer(layer)] = (want[i.transform.layer(layer)] || 0) + size;
    assert.equal(RF.regionsResolved(doc).regions.length, doc.stackup.regions.length, what + ": no region runs on into a slot");
    const {board: material, ...copper} = got;
    assert.deepEqual(Object.keys(copper).sort(), Object.keys(want).sort(), what);
    for (const layer of Object.keys(want)) near(copper[layer], want[layer], .1, what + ": " + layer);
    const whole = {...doc, stackup: {...doc.stackup, regions: []}};
    near(material, modelled({...project, documents: project.documents.map(d => d === doc ? whole : d)}, whole).board, material * 1e-3, what + ": the rails, tabs and boards");
    const notes = WafflePanel.step(p, panel, {copper: true, components: false}).notes;
    assert.equal(notes.some(n => (words || /different layer stacks|omitted there/).test(n)), !!words, what + ": " + notes.join(" "));
  }
  // Slanted edges that meet the rails, tabs and slots leave no crumbs and no strips of rounding: a tenth of a micrometre to
  // the two sides of every edge there is the body and there is none.
  const holds = (loops, x, y) => loops.reduce((n, q) => WaffleGeometry.inFlatRing(x, y, q) ? !n : n, false);
  const tapered = {outline: [[0, 0], [36.25, 1.9], [36.25, 24.41], [0, 27.5]], lines: [[[12.17, -1], [12.17, 29]], [[24.33, -1], [24.33, 29]]], flexAt: [[18, 14]]};
  const skewed = {outline: [[0, 3.1], [40.7, 0], [37.3, 20.9], [1.7, 18.3]], lines: [[[14, 0], [18, 21]]]};
  const seven = {outline: [[49.824, 16.337], [39.272, 27.034], [18.557, 28.59], [2.295, 19.884], [5.157, 8.135], [23.137, .411], [43.453, 4.981]], lines: [[[19.08, -1], [19.08, 30]], [[34.06, -1], [34.06, 30]]], flexAt: [[26, 15]]};
  const looped = {outline: [[0, 0], [22, 0], [18, 3], [22, 3], [18.5, 0], [45, 0], [45, 22], [0, 22]], lines: [[[14, -1], [14, 23]], [[30, -1], [30, 23]]], flexAt: [[22, 15]]}; // its outline crosses itself
  const cut = WafflePanel.PRESETS.filter(q => q.params.separation === "mousebite"), milled = [seven, looped].flatMap(shape => cut.map(q => [shape, q.params]));
  for (const [shape, params] of [...[{hole: 0}, {}].flatMap(tabs => [[tapered, {tabs}], [skewed, {tabs, cells: {"1,1": {mirror: true}}, rails: {top: false, bottom: false, left: true, right: true}}], [skewed, {tabs, mill: {radius: 1}}]]), ...milled]) {
    const {p, d} = board([], shape), panel = WafflePanel.create(p, {...copy(params), board: d.id, rows: 2, cols: 2}), what = JSON.stringify([shape.outline, params]);
    p.documents.push(panel);
    const {project, doc} = WafflePanel.stepInput(p, panel, {components: false}), {bodies} = WaffleSTEP.model(project, doc, {components: false}).board;
    for (const {name, prism} of bodies) {
      const loops = prism.loops.map(l => WaffleSTEP.flattenLoop(l, .002));
      assert.ok(flatArea(loops[0]) > .01, name + " is a crumb: " + what);
      for (const q of loops) for (let i = 0, j = q.length - 2; i < q.length; j = i, i += 2) {
        const x = (q[i] + q[j]) / 2, y = (q[i + 1] + q[j + 1]) / 2, dx = q[i] - q[j], dy = q[i + 1] - q[j + 1], k = 1e-4 / Math.hypot(dx, dy);
        if (k < .01) assert.ok(holds(loops, x - dy * k, y + dx * k) && !holds(loops, x + dy * k, y - dx * k), `${name} runs back over itself at ${x}, ${y}: ${what}`);
      }
    }
    assert.ok(WafflePanel.step(p, panel, {components: false, format: "glb"}).data.length, what);
    const read = WaffleSTEPImport.tessellate(WafflePanel.step(p, panel, {components: false}).data);
    assert.ok(read.parts.length && !read.notes?.length, what + ": " + read.notes);
  }
  // Boards made with a substack alone, such as a one-layer flex: the frame has that stack, and a board turned over stays
  // in its plane. A stiffener in the stack is under the boards and not under the frame. A rigid board beside one keeps its
  // own stack, whichever comes first.
  for (const [holds, mirrored] of [[["Inner 1"], false], [["Inner 1"], true], [["Inner 1", "Inner 2"], false], [["Inner 1", "Inner 2"], true]]) {
    const b = make("Tail", all, {holds, lines: []}), preset = WafflePanel.PRESETS.find(q => q.id === "flex-frame");
    const panel = WafflePanel.normalize({...WafflePanel.applyPreset(WafflePanel.create(b.p, {board: b.d.id}).panel, preset.id), rows: 1, cols: 2, cells: {"0,1": {mirror: mirrored}}}), doc = {...WafflePanel.create(b.p, {board: b.d.id}), panel};
    b.d.stackup.substacks[0].layers.push({id: "backing", name: "Backing", type: "Stiffener", material: "FR4", thickness: .2}); S.touch(b.d);
    RF.addStiffener(b.d, {side: "Top", thickness: .2, points: rect(20, 5, 25, 15)}); b.p.documents.push(doc);
    const input = WafflePanel.stepInput(b.p, doc, {copper: true, components: false}), solids = (p, d) => WaffleSTEP.model(p, d, {copper: true, components: false}), what = holds.join(", ") + (mirrored ? ", mirrored" : "");
    const own = solids(b.p, b.d), flat = solids(input.project, input.doc), heights = (m, kind) => [...new Set((kind ? m.layers.filter(l => l.kind === kind).flatMap(l => l.prisms) : m.board.bodies.filter(q => !q.stiffener).map(q => q.prism)).map(q => q.z0.toFixed(5) + " " + q.z1.toFixed(5)))].sort();
    assert.equal(flat.notes.some(n => /copper on one side only, so a mirrored copy/.test(n)), holds.length === 1 && mirrored, what);
    if (holds.length === 1 && mirrored) continue; // no fab can make that one
    const named = word => flat.board.bodies.filter(q => word.test(q.name)).length;
    assert.ok(named(/^Panel frame/), what);
    assert.deepEqual([named(/^Board.* stiffener/), named(/^Panel frame.* stiffener/)], [2, 0], what + ": the stiffener of the stack is under the boards alone");
    assert.deepEqual(heights(flat), heights(own), what + ": the boards and the frame are one sheet");
    assert.deepEqual(heights(flat, "copper"), heights(own, "copper"), what + ": with its copper");
    assert.ok(!flat.notes.some(n => /different layer stacks/.test(n)), what + ": " + flat.notes);
  }
  // Two flex stacks and no rigid part: the copper stays where the drills reach it, and in the planes of the frame if it can.
  for (const [holds, tail, together] of [[["Inner 1", "Inner 2"], ["Inner 1"], true], [["Top", "Inner 1", "Inner 2", "Bottom"], ["Bottom"], false]]) {
    const {p, d} = make("Tail", all, {holds, lines: [[[20, 0], [20, 20]]], flexAt: [[10, 10], [28, 10]]}), what = holds.join(", ") + " and " + tail;
    d.stackup.substacks.push({id: "tail", name: "Tail", flex: true, layers: S.flexLayers(tail, S.get(d).layers.filter(S.isCopper))}); S.touch(d);
    RF.assignStack(d, RF.regionsResolved(d).regionAt([28, 10]).id, "tail");
    const panel = WafflePanel.create(p, {board: d.id, rows: 1, cols: 2, cells: {"0,1": {mirror: true}}}); p.documents.push(panel);
    const input = WafflePanel.stepInput(p, panel, {copper: true}), planes = (p, d) => WaffleSTEP.model(p, d, {copper: true}).layers.filter(l => l.kind === "copper").flatMap(l => l.prisms).map(q => q.z0.toFixed(5));
    const own = new Set(planes(p, d)), flat = planes(input.project, input.doc);
    if (together) assert.ok(flat.every(z => own.has(z)), what + ": " + flat);
    const [low, high] = WaffleGeometryMaterial.datum(d).layers.filter(l => l.kind === "copper").map(l => l.z).reduce(([a, b], z) => [Math.min(a, z[0]), Math.max(b, z[1])], [9, -9]);
    assert.ok(flat.every(z => +z > low - 1e-4 && +z < high), what + ": " + flat);
  }
  for (const order of [0, 1]) {
    const boards = [make("Tail", ["Inner 1"], {holds: ["Inner 1"], lines: []}), make("Plain", ["Top", "Bottom"], {lines: [], flexAt: []})], [first, second] = order ? boards.reverse() : boards;
    first.d.stackup.layers.find(l => l.type === "Dielectric").thickness += order ? .3 : 0; second.d.stackup.layers.find(l => l.type === "Dielectric").thickness += order ? 0 : .3;
    for (const x of [first, second]) S.touch(x.d);
    second.d.id = "second"; first.p.documents.push(second.d);
    const panel = WafflePanel.create(first.p, {board: first.d.id, rows: 1, cols: 2, cells: {"0,1": {board: "second"}}}); first.p.documents.push(panel);
    const input = WafflePanel.stepInput(first.p, panel, {}), {board: flat, notes} = WaffleSTEP.model(input.project, input.doc, {}), thick = m => m.bodies.map(q => q.prism.z1 - q.prism.z0), plain = [first, second][order ? 0 : 1];
    near(Math.max(...thick(flat)), Math.max(...thick(WaffleSTEP.model(first.p, plain.d, {}).board)), 1e-6, "the rigid board has its own thickness");
    assert.ok(!notes.some(n => /different layer stacks/.test(n)), notes.join(" "));
  }
  // Bends and stiffeners go with their boards.
  const b = flex(), panel = WafflePanel.create(b.p, {board: b.d.id, rows: 1, cols: 2, cells: {"0,1": {mirror: true}}});
  RF.addStiffener(b.d, {side: "Top", thickness: .2, points: rect(20, 5, 25, 15)}); RF.addBend(b.d, {a: [36, 0], b: [36, 20], angle: 90, radius: 1}); b.p.documents.push(panel);
  const {doc} = WafflePanel.stepInput(b.p, panel, {}), R = RF.regionsResolved(doc), [one, two] = WafflePanel.layout(b.p, panel).instances.map(i => i.T);
  assert.deepEqual(R.bends.map(x => [x.a, x.angle]), [[one([36, 0]), 90], [two([36, 0]), -90]]);
  assert.deepEqual(R.stiffeners.map(x => [x.points[0], x.side]), [[one([20, 5]), "Top"], [two([20, 5]), "Bottom"]]);
  // Boards of one stack are one solid with their frame, also with a stiffener.
  {
    const {p, d} = plain(4), panel = WafflePanel.create(p, {board: d.id, rows: 1, cols: 2}); p.documents.push(panel);
    RF.addStiffener(d, {side: "Bottom", thickness: .2, points: rect(20, 5, 25, 15)});
    const {project, doc} = WafflePanel.stepInput(p, panel, {components: false}), {bodies} = WaffleSTEP.model(project, doc, {components: false}).board;
    assert.deepEqual([doc.stackup.regions.length, bodies.filter(q => !q.stiffener).length, bodies.filter(q => q.stiffener).length], [0, 1, 2]);
  }
  // Turned over, a flex, its stiffener and a part on it lie as far below the top of the panel as they lay above the bottom
  // of their board, whichever copper layers the flex holds (its dielectric is thinner than that of the rigid parts).
  for (const holds of [["Top"], ["Top", "Inner 1"], ["Inner 1", "Inner 2"], ["Inner 2", "Bottom"], ["Top", "Inner 1", "Inner 2"], ["Top", "Inner 1", "Inner 2", "Bottom"]]) {
    const {p, d} = board([], {outline: wide, lines, holds}), options = {copper: false};
    RF.addStiffener(d, {side: "Top", thickness: .2, points: rect(20, 5, 25, 15)});
    p.library.push({id: "r", name: "R", prefix: "R", footprint: {name: "R", height: 1, pads: [{number: "1", x: 0, y: 0, w: .8, h: 1}], shapes: [{kind: "circle", layer: "F.Fab", x: 0, y: 0, r: .5}]}});
    d.items.push({id: "u", kind: "part", def: "r", ref: "R1", x: 30, y: 10, angle: 0, layer: "Top", pinNets: {}});
    const panel = WafflePanel.create(p, {board: d.id, rows: 1, cols: 2, cells: {"0,1": {mirror: true}}}); p.documents.push(panel);
    const input = WafflePanel.stepInput(p, panel, options), {board: own, parts: [part]} = WaffleSTEP.model(p, d, options), {board: flat, parts} = WaffleSTEP.model(input.project, input.doc, options);
    const z = (list, name) => { const {z0, z1} = list.find(x => x.name === name).prism; return [z0, z1]; }, over = v => own.thickness - v, what = holds.join(", ");
    for (const {name} of own.bodies) {
      const [low, high] = z(own.bodies, name);
      z(flat.bodies, name + "_1").forEach((v, k) => near(v, [low, high][k], 1e-6, what + ": " + name));
      z(flat.bodies, name + "_2").forEach((v, k) => near(v, [over(high), over(low)][k], 1e-6, what + ": " + name + " turned over"));
    }
    const seat = part.placement.origin[2];
    parts.forEach((q, k) => near(q.placement.origin[2], [seat, over(seat)][k], 1e-6, what + ": the part"));
    assert.equal(parts.length, 2);
  }
}
console.log("ok - a panel's STEP file holds the copper of its boards");

// ---- the design rule check: copper in a region without its layer, not the outline that reaches into it
{
  const found = b => WaffleRules.drc(b.d, b.defs, undefined, {project: b.p, types: ["flexLayers"]}).violations.map(v => v.id).sort();
  const old = (b, ids) => { const st = b.d.stackup; delete b.d.stackup; for (const i of b.d.items) i.layer = "Top"; fill(b); b.d.stackup = st; assert.deepEqual(found(b), ids); };
  // Slanted borders, also without board clearance, where the copper ends on them.
  const lines = [[[15, 0], [18.37, 40]], [[45, 0], [41.13, 40]]];
  for (const boardClearance of [0, .5]) {
    const b = board([pour("top", "Top", {boardClearance}), pour("in", "Inner 1", {boardClearance}), pour("gone", "Top", {boardClearance}, rect(25, 5, 35, 9)), pour("shut", "Top", {shelved: true})], {lines});
    assert.deepEqual(found(b), ["gone", "top"], "before it is poured a pour has the outline alone");
    fill(b);
    assert.equal(of(b, "gone").length, 0);
    assert.deepEqual(found(b), [], "the copper ends where its layer ends");
    const region = of(b, "top")[0], stored = b.d.pcbDrawing.pours;
    b.d.pcbDrawing.pours = stored.map(r => r === region ? {...region, data: "AAAA"} : r);
    assert.deepEqual(found(b), ["top"], "copper that cannot be read vouches for nothing");
  }
  // Copper from before the split, across the region and all around one inside it, until it is poured again.
  const across = board([pour("top", "Top")], {lines});
  old(across, ["top"]); fill(across); assert.deepEqual(found(across), []);
  const corner = board([pour("top", "Top", {}, rect(2, 2, 17, 9))], {lines});
  old(corner, ["top"]); fill(corner); assert.deepEqual(found(corner), []);
  const inner = board([pour("top", "Top")], {lines: [], flexAt: []}), [whole] = RF.regions(inner.d);
  inner.d.stackup.regions = [whole, {id: "island", name: "Island", stack: "flex", points: rect(25, 15, 35, 25)}].map(({implicit, ...r}) => r); S.touch(inner.d);
  old(inner, ["top"]); fill(inner);
  assert.ok(!covers(of(inner, "top"), 30, 20) && covers(of(inner, "top"), 10, 20));
  assert.deepEqual(found(inner), []);
  // A stored region that lies in a notch of the board: the copper ends at the board's edge, by the pour's grid, which is
  // coarser on a large board. Copper from before the notch was cut does lie in it.
  for (const size of [1, 21]) {
    const scaled = ring => ring.map(q => q.map(v => v * size)), full = scaled(rect(0, 0, 60, 40));
    const round = scaled(Array.from({length: 25}, (_, i) => [31 + 9 * Math.cos(i * Math.PI / 24), 25 - 9 * Math.sin(i * Math.PI / 24)])), notch = [[40 * size, 40 * size], ...round, [22 * size, 40 * size]];
    const b = board([pour("top", "Top", {}, scaled(rect(4.3, 2.8, 49, 33.4)))], {outline: [...full.slice(0, 3), ...notch, full[3]], lines: [], flexAt: []});
    b.d.stackup.regions = [{id: "board", name: "Board", stack: "main", points: full}, {id: "notch", name: "Notch", stack: "flex", points: notch}]; S.touch(b.d);
    fill(b); assert.deepEqual([stale(b), found(b)], [[], []], "a board of " + 60 * size + " mm");
    b.d.outline = full; old(b, ["top"]);
  }
  // A corner of the region that ends 50 nm short of the middle of the one copper edge in it hides nothing.
  const tip = board([pour("top", "Top", {}, rect(2, 2, 58, 20))], {lines: [], flexAt: []});
  tip.d.stackup.regions = [{id: "board", name: "Board", stack: "main", points: rect(0, 0, 60, 40)}, {id: "vee", name: "Vee", stack: "flex", points: [[20, 30], [20, 15], [30, 19.99995], [40, 15], [40, 30]]}]; S.touch(tip.d);
  old(tip, ["top"]);
}
console.log("ok - the design rule check reads the copper of a pour, not its outline");

// ---- signing keeps what it read of the regions, and sees every edit in place
{
  const make = lines => { const b = board([0, 1, 2, 3].map(k => pour("p" + k, k % 2 ? "Top" : "Bottom", {pourIndex: k, boardClearance: .3}, rect(5 + 10 * k, 5, 14 + 10 * k, 35))), lines); fill(b); return b; };
  const b = make(), one = make({lines: [], flexAt: []}), round = Math.round;
  const sign = x => P.polygonSignatures(x.d, x.defs, {project: x.p});
  // (the polygon booleans that find where a layer ends round every point they are given)
  const rounded = f => { let n = 0; Math.round = x => { n++; return round(x); }; try { f(); } finally { Math.round = round; } return n; };
  S.touch(b.d); sign(one);
  const first = rounded(() => sign(b)), again = rounded(() => sign(b)), least = rounded(() => sign(one));
  assert.ok(first > least && again === least, `signing again costs what it does with one region: ${first}, then ${again}, and ${least}`);
  b.d.items[0].points[1][0] += .5;
  const moved = rounded(() => sign(b));
  assert.ok(moved > least && moved - least < (first - least) / 2, `one pour's edit reads the regions for it alone: ${moved} of ${first}`);
  const fresh = () => { const p = copy(b.p); return {p, d: p.documents.find(x => x.kind === "pcb"), defs: b.defs}; };
  const flex = b.d.stackup.regions.find(g => g.stack === "flex");
  for (const [what, edit] of [["a pour's corner", () => { b.d.items[1].points[2][1] -= 1; }], ["a pour's layer", () => { b.d.items[2].layer = "Inner 1"; }],
    ["a pour's board clearance", () => { b.d.items[0].boardClearance = 2; }], ["the outline", () => { b.d.outline[1][0] = b.d.outline[2][0] = 44; }],
    ["a region's border", () => { for (const q of flex.points) if (q[0] === 15) q[0] = 13; S.touch(b.d); }], ["a region's stack", () => { flex.stack = "main"; S.touch(b.d); }]]) {
    const was = sign(b); edit();
    const now = sign(b);
    assert.notDeepEqual(now, was, what); assert.deepEqual(now, sign(fresh()), what + " is seen where it is edited in place");
  }
}
console.log("ok - signing reads the regions once, and again after an edit");

// ---- the page loads the module on demand: until it is there nothing vouches for the copper, then it reads as it is
require("../support/async-suite.cjs")(async () => {
  const b = board([pour("top", "Top")]), module = globalThis.WaffleRigidFlex, asked = [];
  fill(b);
  delete globalThis.WaffleRigidFlex;
  globalThis.WaffleLazy = {needsRuleQuery: () => false, need: async name => { asked.push(name); globalThis.WaffleRigidFlex = module; }};
  try {
    assert.equal(P.inspectCopper(b.d, b.defs, {project: b.p}).state, "pending");
    assert.equal((await P.settle(b.d, b.defs, {project: b.p})).state, "current");
    assert.deepEqual(asked, ["WaffleRigidFlex"]);
  } finally { globalThis.WaffleRigidFlex = module; delete globalThis.WaffleLazy; }
  console.log("ok - the page loads the module when a board's regions need it");

  // An MCP client pours with what the headless module table loads, and reads the warning.
  const {mcp} = require("./support/copper-truth/host.cjs"), c = board([pour("top", "Top"), pour("in", "Inner 1")]);
  const flex = c.d.stackup.regions.find(g => g.stack === "flex");
  const run = () => { const {result, project} = mcp(c.p, "pour", {document_id: c.d.id, action: "repour"}); return {result, d: project.documents.find(x => x.kind === "pcb")}; };
  const good = run();
  near(area(of(good, "top")), 936, .02, "MCP pours the rigid parts alone");
  assert.ok(good.result.poured.every(r => !r.warning));
  flex.stack = "gone"; S.touch(c.d);
  const {result} = run();
  for (const list of [result.poured, result.pours]) assert.match(list.find(r => r.id === "in").warning, /do not cover the board exactly once/);
  console.log("ok - an MCP client gets the same copper, and the warning");
});
