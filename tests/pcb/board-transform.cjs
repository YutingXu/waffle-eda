"use strict";
// Rotate and flip act on every kind of board object, through one plan and one apply (pcb-edit.js transformPlan /
// applyTransform). Each kind is checked by itself and all together: four quarter turns and two flips give back the
// same fields, objects on the grid stay on it, and what the fab outputs draw afterwards is what they drew before,
// turned or mirrored, on the layer of the other side.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
globalThis.performance ||= {now: () => Date.now()};
for (const n of ["model", "parts", "sch-objects", "hierarchy", "spatial", "board-shape", "board-shape-editing", "net-intent", "signals", "geometry", "connectivity",
  "pcb-draw", "component-classes", "query", "rules", "more-rules", "project-rules", "pcb-pours", "pcb-appearance", "stackup", "viastack", "polygon-pour", "pcb-text", "bom", "zip",
  "fab-outputs", "diagnostics", "drc-pours", "router", "teardrops", "pcb-edit", "component-swap", "legacy-command-contract", "commands-headless", "view3d-edit", "board-marks", "logo-creator", "length-tuning"]) require(appFile(n + ".js"));
const A = Waffle, E = WafflePCBEdit, D = WafflePCBDraw, S = WaffleBoardShape;
const clone = v => JSON.parse(JSON.stringify(v)), GRID = .5;
let passed = 0;
const test = (name, fn) => { try { fn(); passed++; } catch (e) { e.message = name + ": " + e.message; throw e; } };

const part = (id, extra) => ({id, name: id, prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: id.toUpperCase(), pads: [
  {number: "1", x: 1, y: .5, w: 1, h: .5, angle: 30, shape: "rect", layer: "Top"}, {number: "2", x: -1.5, y: 0, w: 1.2, h: 1, drill: .6, shape: "oval", layer: "Multi"}],
  shapes: [{kind: "path", layer: "Silk", points: [[0, 0], [2, 0], [2, 1]], width: .1}]}, ...extra});
const arc = {c: [5, 5], r: 2, start: 0, end: 90, ccw: true}, tip = {kind: "arc", c: [12, 22], r: 2, start: 90, end: 270, ccw: false};
const contour = [{kind: "line", a: [10, 20], b: [12, 20]}, tip, {kind: "line", a: [12, 24], b: [10, 24]}, {kind: "line", a: [10, 24], b: [10, 20]}];
const nm = points => points.map(p => p.map(v => +v.toFixed(6))), curved = nm(S.flattenContour(contour));
const dim = (id, type, points, o) => ({...D.dimensionItem(type, points, {units: "mm", ...o}), id});
const KINDS = {
  track: [{id: "t", kind: "track", layer: "Top", width: .3, net: "A", points: [[1, 1], [5, 1], [6, 2]]}],
  "inner track": [{id: "it", kind: "track", layer: "Inner 1", width: .3, net: "A", points: [[1, 1], [5, 2]]}],
  "arc track": [{id: "a", kind: "track", layer: "Top", width: .3, net: "A", points: nm(A.arcProjection(arc)), arc}],
  via: [{id: "v", kind: "via", x: 9, y: 9, diameter: .6, drill: .3, net: "A", tent: {top: true}}],
  "blind via": [{id: "bv", kind: "via", x: 12, y: 9, diameter: .6, drill: .3, net: "A", fromLayer: "Top", toLayer: "Inner 1"}],
  "backdrilled via": [{id: "bd", kind: "via", x: 14, y: 9, diameter: .6, drill: .3, net: "A", backdrill: {from: "top", toLayer: "Inner 2", stubMax: .2}}],
  "slotted pad": [{id: "sp", kind: "pad", x: 17, y: 9, w: 2, h: 1.5, drill: .5, slotLength: 1, slotAngle: 30, angle: 20, shape: "oval", layer: "Multi", net: "A"}],
  "stacked pad": [{id: "kp", kind: "pad", x: 21, y: 9, w: 1.5, h: 1.5, drill: .5, angle: 0, shape: "round", layer: "Multi", net: "A", stackMode: "tmb",
    padStack: {Top: {diameter: 1.5}, Mid: {diameter: 1}, Bottom: {diameter: 2}}}],
  "surface pad": [{id: "fp", kind: "pad", x: 25, y: 9, w: 2, h: 1, angle: 30, shape: "rect", layer: "Top", net: "A"}],
  region: [{id: "r", kind: "graphic", closed: true, fill: true, width: 0, layer: "Top", net: "A", points: [[20, 20], [25, 20], [25, 24]]}],
  "curved region": [{id: "cr", kind: "graphic", closed: true, fill: true, width: 0, layer: "Top", net: "A", points: curved,
    regionShape: {version: 1, contour, cutouts: [], sig: S.signature(curved)}}],
  line: [{id: "g", kind: "graphic", layer: "Silk", width: .1, points: [[30, 20], [32, 21]]}],
  "mechanical line": [{id: "m", kind: "graphic", layer: "Mechanical 1", width: .1, points: [[34, 20], [36, 21]]}],
  text: [{id: "x", kind: "label", x: 30, y: 10, angle: 0, size: 1, text: "Fb", layer: "Silk"}],
  "copper text": [{id: "cx", kind: "label", x: 30, y: 14, angle: 90, size: 1, text: "Fb", layer: "Bottom", net: ""}],
  "text with its own lettering": [{id: "ox", kind: "label", x: 34, y: 10, angle: 0, size: 1, text: "Fb", layer: "Silk", mirrored: true}],
  "linear dimension": [dim("dh", "linear", [[40, 10], [46, 12]], {dir: "h", offset: -3}), dim("dv", "linear", [[40, 20], [46, 24]], {dir: "v", offset: 8})],
  "aligned dimension": [dim("da", "aligned", [[40, 30], [46, 32]], {offset: 2})],
  "angular dimension": [dim("dn", "angular", [[50, 10], [54, 10], [50, 14]], {radius: 3})],
  "radial dimension": [dim("dr", "radial", [[50, 20], [52, 20]])],
  teardrop: [{id: "td", kind: "graphic", closed: true, fill: true, width: 0, layer: "Top", net: "A", teardrop: true, teardropTrack: "t", teardropAnchor: "v", points: [[20, 30], [22, 30.5], [22, 29.5]]}],
  "exposed copper": [["icon1", "Top"], ["icon2", "Top mask"]].map(([id, layer]) => ({id, kind: "graphic", closed: true, fill: true, width: 0, layer, groupId: "logo-1", points: [[25, 30], [28, 30], [28, 32]]})),
  component: [{id: "p", kind: "part", def: "d1", ref: "U1", value: "", x: 10, y: 33, angle: 0, refAt: [1, -2], showRef: false, pinNets: {1: "A"}}],
  "turned component": [{id: "q", kind: "part", def: "d1", ref: "U2", value: "", x: 16, y: 33, angle: 37.5, showRef: false, pinNets: {}}]
};
function board(items) {
  const project = A.project("Transform", [part("d1"), part("d2", {})]), doc = project.documents.find(d => d.kind === "pcb");
  Object.assign(doc, {grid: GRID, outline: [[0, 0], [60, 0], [60, 40], [0, 40], [0, 0]], stackup: WaffleStackup.preset(6), items: clone(items)});
  return {project, doc, defs: () => new Map(project.library.map(d => [d.id, d]))};
}
const ids = doc => doc.items.map(i => i.id);
function run(b, op, sel = ids(b.doc)) {
  const plan = E.transformPlan(b.doc, b.defs(), sel, op);
  if (!plan.problem) E.applyTransform(b.doc, b.project, plan, b.defs());
  return plan;
}

// What the outputs draw: one row per stroke segment, flashed land, filled outline and hole, with its points.
function drawn({project, doc}) {
  const rows = [], add = (key, points) => rows.push({key, points: points.map(p => [p[0], p[1]])});
  const out = WaffleFabOutputs.analyse(project, doc.id);
  for (const [layer, features] of out.layers) if (!/^Mechanical/.test(layer)) for (const f of features) {
    const key = layer + " " + f.t + " ";
    if (f.t === "stroke") for (let k = 1; k < f.points.length; k++) add(key + f.width.toFixed(4), [f.points[k - 1], f.points[k]]);
    else if (f.t === "flash") {
      const {shape, w, h, angle} = f.pad, side = [[-w / 2, 0], [w / 2, 0], [0, -h / 2], [0, h / 2]];
      add(key + shape, shape === "circle" ? [f.at, f.at] : side.map(v => A.rotate(v, angle)).map(v => [f.at[0] + v[0], f.at[1] + v[1]]));
      if (shape === "circle") rows.at(-1).key += w.toFixed(4);
    } else add(key, f.points || f.contour || f.rings?.flat() || assert.fail("a drawn feature without points: " + JSON.stringify(f).slice(0, 200)));
  }
  for (const h of out.drills) add("hole " + h.d + " " + h.span.join("-"), h.endpoints || [h.at]);
  // Dimension lines. Their lettering, and the leader of a radial one, are laid out to read upright wherever they stand.
  for (const i of doc.items) if (i.dimension && i.dimension.type !== "radial") { const g = D.dimensionGeometry(i, {units: "mm"}); for (const l of g.lines) for (let k = 1; k < l.length; k++) add(i.layer + " dimension", [l[k - 1], l[k]]); for (const a of g.arrows) add(i.layer + " arrow", a); }
  for (const i of doc.items) if (/^Mechanical/.test(i.layer || "") && !i.dimension) add(i.layer, i.points);
  return rows;
}
const sameSet = (a, b) => a.length === b.length && a.every(p => b.some(q => Math.hypot(p[0] - q[0], p[1] - q[1]) < 2e-3)) && b.every(q => a.some(p => Math.hypot(p[0] - q[0], p[1] - q[1]) < 2e-3));
function sameDrawing(actual, expected, what) {
  const left = [...actual];
  for (const e of expected) {
    const k = left.findIndex(a => a.key === e.key && sameSet(a.points, e.points));
    assert.ok(k >= 0, what + ": nothing draws " + JSON.stringify(e) + "; left: " + JSON.stringify(left.filter(a => a.key.split(" ")[0] === e.key.split(" ")[0]).slice(0, 4)));
    left.splice(k, 1);
  }
  assert.deepEqual(left, [], what + ": draws more than before");
}
function movedDrawing(rows, T, layers = 6) {
  const name = key => !T.mirror ? key : key.replace(/^hole (\S+) (\d+)-(\d+)$/, (_, d, a, b) => "hole " + d + " " + (layers - 1 - b) + "-" + (layers - 1 - a))
    .replace(/^(Bottom mask|Top mask|Bottom paste|Top paste|Bottom silk|Silk|Top|Bottom|Inner \d)(?= )/, l => T.layer(l));
  return rows.map(r => ({key: name(r.key), points: r.points.map(T.at)}));
}
const onGrid = i => [...(i.points && !i.arc && !i.regionShape && !i.teardrop ? i.points : []), ...(Number.isFinite(i.x) ? [[i.x, i.y]] : [])];
const coversGrid = (doc, what) => { for (const i of doc.items) for (const p of onGrid(i)) for (const v of p) assert.ok(Math.abs(v / GRID - Math.round(v / GRID)) < 1e-6, what + ": " + i.id + " left the grid at " + p); };

const ALL = Object.values(KINDS).flat();
for (const [kind, items] of [...Object.entries(KINDS), ["everything together", ALL]]) test(kind, () => {
  for (const op of [{turn: 90}, {turn: -90}, {mirror: true}]) {
    const b = board(items), before = drawn(b), start = clone(b.doc.items), what = op.mirror ? "flip" : "turn " + op.turn;
    const plan = run(b, op);
    assert.equal(plan.steps.length, items.length, what + " takes every object"); assert.deepEqual(plan.kept, []);
    assert.ok(new Set(plan.steps.map(s => s.T)).size === 1, "one shared centre");
    coversGrid(b.doc, what);
    sameDrawing(drawn(b), movedDrawing(before, plan.steps[0].T), what);
    for (let k = 1; k < (op.mirror ? 2 : 4); k++) run(b, op);
    // A turned object may spell out the angle 0 it had by default.
    const plain = list => clone(list).map(i => { if (!i.angle) delete i.angle; return i; });
    assert.deepEqual(plain(b.doc.items), plain(start), (op.mirror ? "two flips" : "four turns") + " give back the same objects");
  }
});
test("layers of a flip", () => {
  const b = board(ALL); run(b, {mirror: true});
  const at = id => b.doc.items.find(i => i.id === id);
  assert.deepEqual(["t", "it", "icon1", "icon2", "g", "x", "cx", "m", "fp", "p"].map(id => at(id).layer),
    ["Bottom", "Inner 4", "Bottom", "Bottom mask", "Bottom silk", "Bottom silk", "Top", "Mechanical 1", "Bottom", "Bottom"]);
  assert.deepEqual([at("bv").fromLayer, at("bv").toLayer], ["Inner 4", "Bottom"], "a span is stored from the top down");
  assert.equal(at("v").fromLayer, undefined, "a through via stays through");
  assert.equal(at("bd").backdrill.from, "bottom"); assert.equal(at("bd").backdrill.toLayer, "Inner 3");
  assert.deepEqual(at("v").tent, {bottom: true});
  assert.equal("mirrored" in at("x"), false, "lettering follows the layer"); assert.equal(at("ox").mirrored, false);
});
test("one object with one anchor turns about its own origin", () => {
  for (const id of ["v", "sp", "x", "p"]) { const items = ALL.filter(i => i.id === id), b = board(items); run(b, {turn: 90}); assert.deepEqual([b.doc.items[0].x, b.doc.items[0].y], [items[0].x, items[0].y]); }
});
test("an attached dimension stays and says why; with its objects it goes along", () => {
  const items = [{id: "v1", kind: "via", x: 10, y: 10, diameter: .6, drill: .3, net: ""}, {id: "v2", kind: "via", x: 20, y: 10, diameter: .6, drill: .3, net: ""},
    dim("d", "linear", [[10, 10], [20, 10]], {dir: "h", offset: -4, refs: [{id: "v1", at: [10, 10]}, {id: "v2", at: [20, 10]}]})];
  let b = board(items), plan = run(b, {turn: 90}, ["v1", "d"]);
  assert.deepEqual(plan.kept, [{id: "d", kind: "dimension", why: "attached"}]);
  assert.equal(E.transformText(b.doc, plan), "1 object rotated. 1 dimension kept: it is attached to objects outside the selection.");
  b = board(items); plan = run(b, {turn: 90});
  assert.deepEqual(plan.kept, []);
  const v1 = b.doc.items[0], d = b.doc.items[2], was = clone(d);
  assert.deepEqual(d.points[0], [v1.x, v1.y]); assert.equal(d.dimension.dir, "v");
  D.syncDimensions(b.doc); assert.deepEqual(clone(d), was, "the dimension sync finds nothing to correct");
});
test("a board that cannot take the mirror refuses the flip whole", () => {
  const b = board([...KINDS["inner track"], ...KINDS.via]), before = clone(b.doc.items);
  b.doc.stackup.layers.find(l => l.key === "Inner 4").type = "Signal";
  assert.throws(() => E.transform(b.doc, b.project, ids(b.doc), {mirror: true}), /This board cannot take the flip: the layer stack is not symmetric/);
  assert.deepEqual(b.doc.items, before);
});
test("without the layer stack a flip of copper fails instead of passing unchecked", () => {
  const b = board(KINDS["inner track"]), stack = globalThis.WaffleStackup; delete globalThis.WaffleStackup;
  try { assert.throws(() => E.transformPlan(b.doc, b.defs(), ["it"], {mirror: true}), /WaffleStackup/); } finally { globalThis.WaffleStackup = stack; }
});
test("mask cover, IPC sides and testpoints change side on a footprint's pads as on free ones", () => {
  const marks = {tent: {top: true}, ipcSides: "top", fabTestpoint: "Top", assyTestpoint: "Both"}, land = {x: 2, y: 0, w: 1, h: 1, drill: .5, angle: 0, shape: "round", layer: "Multi", ...marks};
  const b = board([{...land, id: "free", kind: "pad", net: "A"}, {...KINDS.component[0], def: "tented"}]);
  b.project.library.push({...part("tented"), footprint: {name: "T", pads: [{...land, number: "1"}], shapes: []}});
  const start = clone(b.doc.items), want = {tent: {bottom: true}, ipcSides: "bottom", fabTestpoint: "Bottom", assyTestpoint: "Both"}, named = p => Object.fromEntries(Object.keys(want).map(k => [k, p[k]]));
  const placed = () => A.placedFootprint(b.defs(), b.doc.items[1], b.doc).pads[0];
  run(b, {mirror: true});
  assert.deepEqual(named(b.doc.items[0]), want); assert.deepEqual(named(placed()), want);
  const mirrored = b.defs().get(b.doc.items[1].def); assert.match(mirrored.mirrorSig, /^p4:/);
  // A mirrored definition stored before its pads changed side is made again.
  mirrored.footprint.pads[0].tent = {top: true}; mirrored.mirrorSig = mirrored.mirrorSig.replace("p4:", "");
  assert.equal(E.refreshMirrors(b.project, {inner: 4}).length, 1); assert.deepEqual(named(placed()), want);
  run(b, {mirror: true}); assert.deepEqual(clone(b.doc.items), start);
});
test("the testpoint marks a component keeps for its pads change side with it", () => {
  const b = board([{...KINDS.component[0], padFabTestpoints: {1: "Top", 2: "Both"}, padAssyTestpoints: {1: "Bottom"}}]), item = b.doc.items[0], start = clone(item);
  run(b, {mirror: true}); assert.deepEqual([b.doc.items[0].padFabTestpoints, b.doc.items[0].padAssyTestpoints], [{1: "Bottom", 2: "Both"}, {1: "Top"}]);
  run(b, {mirror: true}); assert.deepEqual(clone(b.doc.items[0]), start);
});
test("a meander's record goes along with its tracks; without some of them it is dropped and said", () => {
  const L = WaffleLength, tuned = () => {
    const b = board([{id: "t", kind: "track", layer: "Top", width: .2, net: "SIG", points: [[10, 20], [40, 20]]}]);
    L.applyPlan(b.doc, L.tuneNet(b.doc, b.defs(), "SIG", {target: 36, style: "accordion", amplitude: 1, gap: .3}).plan);
    return b;
  };
  for (const op of [{mirror: true}, {turn: 90}, {turn: 30}]) {
    const b = tuned(), old = clone(b.doc.lengthTuning.meanders[0]), plan = run(b, op), [m] = b.doc.lengthTuning.meanders, T = plan.steps[0].T;
    assert.deepEqual(plan.fields, ["lengthTuning"], "for Undo"); assert.equal(m.layer, op.mirror ? "Bottom" : "Top");
    assert.deepEqual([m.source.a, m.source.b], [old.source.a, old.source.b].map(T.at));
    const removed = L.removeMeanderPlan(b.doc, null, {defs: b.defs()}); L.applyPlan(b.doc, removed);
    const ends = b.doc.items.filter(i => i.kind === "track").flatMap(i => [i.points[0], i.points.at(-1)]);
    for (const p of [[10, 20], [40, 20]].map(T.at)) assert.ok(ends.some(q => Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-6), "removing it puts the straight track back where it stands now");
    assert.ok(b.doc.items.every(i => i.layer === m.layer), "and on its layer");
  }
  const b = board([{id: "m1", kind: "track", layer: "Top", width: .2, net: "B", points: [[10, 10], [14, 10], [14, 12]]}, {id: "m2", kind: "track", layer: "Top", width: .2, net: "B", points: [[14, 12], [30, 12]]}]);
  b.doc.lengthTuning = {meanders: [{id: "am", kind: "single", net: "B", layer: "Top", width: .2, source: {origin: "altium", itemIds: ["m1", "m2"], a: [10, 10], b: [30, 12]}, params: {}}]};
  const plan = run(b, {mirror: true}, ["m1"]);
  assert.equal(b.doc.lengthTuning?.meanders, undefined);
  assert.match(E.transformText(b.doc, plan), /1 meander can no longer be retuned: some of its tracks stayed\.$/);
});
test("a linear dimension turned off the axes keeps its value, or stays and says why", () => {
  const straight = dim("d", "linear", [[10, 10], [20, 10]], {dir: "h", offset: -4}), slanted = dim("s", "linear", [[10, 20], [20, 22]], {dir: "h", offset: -4}), value = i => D.dimensionGeometry(i, {units: "mm"}).label;
  const b = board([straight, slanted]), before = value(b.doc.items[0]), far = b.doc.items[0], plan = run(b, {turn: 30});
  assert.equal(value(far), before); assert.equal(far.dimension.type, "aligned");
  const lines = D.dimensionGeometry(straight, {units: "mm"}).lines.flat().map(plan.steps[0].T.at);
  for (const p of D.dimensionGeometry(far, {units: "mm"}).lines.flat()) assert.ok(lines.some(q => Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-3), "the same lines, turned");
  assert.deepEqual(b.doc.items[1], slanted); assert.match(E.transformText(b.doc, plan), /1 dimension kept: it measures along one axis only\.$/);
});
test("a dimension moved together with its objects keeps its offset", () => {
  const b = board([{id: "v1", kind: "via", x: 10, y: 10, diameter: .6, drill: .3, net: ""}, {id: "v2", kind: "via", x: 20, y: 12, diameter: .6, drill: .3, net: ""},
    dim("d", "linear", [[10, 10], [20, 12]], {dir: "h", offset: -4, refs: [{id: "v1"}, {id: "v2"}]})]), d = b.doc.items[2];
  D.syncDimensions(b.doc); for (const i of b.doc.items) A.moveItem(i, 3, 5); D.syncDimensions(b.doc);
  assert.equal(d.dimension.offset, -4); assert.deepEqual(d.points, [[13, 15], [23, 17]]);
});
test("the board, the 3D view and the headless command turn two components alike", () => {
  const items = [...KINDS.component, ...KINDS["turned component"]], sides = [board(items), board(items), board(items)], pose = b => b.doc.items.map(i => [i.x, i.y, i.angle, i.layer]);
  for (const op of [{turn: 90}, {mirror: true}]) {
    run(sides[0], op);
    const v = sides[1], ctx = {doc: v.doc, project: v.project, defsOf: v.defs, edit: fn => { fn(); return true; }, guardLocked: () => true};
    assert.equal((op.mirror ? WaffleView3DEdit.flipParts(ctx, ids(v.doc)) : WaffleView3DEdit.rotateParts(ctx, ids(v.doc), op.turn)).ok, true);
    WaffleCommandsHeadless.run(sides[2].project, op.mirror ? "flip_side" : "rotate", {document_id: sides[2].doc.id, ids: ids(sides[2].doc), ...(op.turn && {angle: op.turn})});
    assert.deepEqual(pose(sides[1]), pose(sides[0]), "3D"); assert.deepEqual(pose(sides[2]), pose(sides[0]), "headless");
  }
});
test("the headless flip takes every kind, names what it kept and leaves no stale teardrop", () => {
  const b = board([{id: "v", kind: "via", x: 20, y: 20, diameter: 1.2, drill: .4, net: "A"}, {id: "t", kind: "track", layer: "Top", width: .2, net: "A", points: [[20, 20], [30, 20]]}]);
  const drops = WaffleTeardrops.plan(b.doc, b.defs(), {project: b.project}); assert.ok(drops.add.length, "the fixture has a teardrop"); b.doc.items.push(...drops.add);
  const flip = sel => WaffleCommandsHeadless.run(b.project, "flip_side", {document_id: b.doc.id, ids: sel}), drop = () => b.doc.items.filter(i => i.teardrop);
  const out = flip(["t"]);
  assert.deepEqual(out.flipped, [{id: "t", kind: "track", layer: "Bottom"}]);
  for (const i of drop()) { assert.equal(i.layer, "Bottom", "the teardrop is on its track's layer"); assert.ok(i.points.some(p => Math.hypot(p[0] - 20, p[1] - 20) < 1.5) || i.points.some(p => Math.hypot(p[0] - 30, p[1] - 20) < 1.5)); }
});

// ---------------------------------------------------------------- side changes outside the flip command
// Every surface pad of a component is on the copper of the side the component is on, in the Gerbers and for DRC.
function padsOnSide(b, ref, side) {
  const item = b.doc.items.find(i => i.ref === ref), out = WaffleFabOutputs.analyse(b.project, b.doc.id), defs = b.defs();
  assert.equal(item.layer || "Top", side, ref + "'s side");
  const seen = WaffleRules.kit.extract(b.doc, defs, {}).pads.concat(WaffleRules.kit.extract(b.doc, defs, {}).copper).filter(f => f.component === ref && f.padKind === "smd");
  assert.ok(seen.length); for (const f of seen) assert.equal(f.layer, side, ref + " pad " + f.pin + " for DRC");
  const pad = seen[0], on = l => out.layers.get(l).some(f => f.t === "flash" && f.use !== "via" && Math.hypot(f.at[0] - pad.at[0], f.at[1] - pad.at[1]) < 1e-4);
  assert.deepEqual([on("Top"), on("Bottom")], [side === "Top", side === "Bottom"], ref + " pad 1 in the Gerbers");
}
const twoSided = () => { const b = board([...KINDS.component, {...KINDS["turned component"][0], id: "q", x: 30}]); run(b, {mirror: true, about: "each"}, ["q"]); return b; };
test("a component swap across the board puts both components' pads on their new side", () => {
  for (const headless of [false, true]) for (const anchor of ["centroid", "origin"]) {
    const b = twoSided(); padsOnSide(b, "U1", "Top"); padsOnSide(b, "U2", "Bottom");
    if (headless) WaffleCommandsHeadless.run(b.project, "swap_components", {document_id: b.doc.id, ids: ["p", "q"], anchor});
    else WaffleSwap.apply(b.project, WaffleSwap.planSwap(b.doc, b.defs(), ["p", "q"], {anchor}));
    padsOnSide(b, "U1", "Bottom"); padsOnSide(b, "U2", "Top");
    assert.equal(b.doc.items[1].def, "d1", "back on Top it is the library's own definition");
  }
});
test("a new footprint or library part on a Bottom component stays on Bottom copper", () => {
  for (const plan of ["planVariant", "planLibrary"]) {
    const b = twoSided(), p = WaffleSwap[plan](b.doc, b.defs(), "q", "d2", {project: b.project});
    assert.equal(p.ok, true, p.message); WaffleSwap.apply(b.project, p);
    padsOnSide(b, "U2", "Bottom"); assert.equal(b.defs().get(b.doc.items[1].def).mirrorOf, "d2");
  }
  const b = twoSided(); WaffleCommandsHeadless.run(b.project, "swap_footprint", {document_id: b.doc.id, ids: ["q"], def_id: "d2"}); padsOnSide(b, "U2", "Bottom");
});
test("a replacement through-hole part with a mark on the bottom silk still faces the side it is put on", () => {
  const hole = (number, x) => ({number, x, y: 0, w: 1.7, h: 1.7, drill: 1, shape: "round", layer: "Multi"}), line = (layer, y) => ({kind: "path", layer, points: [[-1, y], [4, y]], width: .15});
  for (const plan of ["planVariant", "planLibrary"]) for (const side of ["Top", "Bottom"]) {
    const b = board(KINDS.component); b.project.library.push({...part("th"), footprint: {name: "TH", pads: [hole("1", 0), hole("2", 2.54)], shapes: [line("Silk", -1), line("Bottom silk", 1)]}});
    if (side === "Bottom") run(b, {mirror: true, about: "each"});
    const p = WaffleSwap[plan](b.doc, b.defs(), "p", "th", {project: b.project}); assert.equal(p.ok, true, p.message); WaffleSwap.apply(b.project, p);
    const fp = A.placedFootprint(b.defs(), b.doc.items[0], b.doc);
    assert.equal(fp.pads[1].x, side === "Top" ? 2.54 : -2.54, side); assert.deepEqual(fp.shapes.map(s => s.layer), side === "Top" ? ["Silk", "Bottom silk"] : ["Bottom silk", "Silk"]);
  }
});

// ---------------------------------------------------------------- the exposed-copper mark of issue 600
test("a flipped exposed-copper mark is in the bottom Gerbers and clears a pour", () => {
  let mark; WaffleLogo.workflows["waffle-icon-copper"].open({place: items => { mark = items; }});
  for (const i of mark) A.moveItem(i, 20, 20);
  const b = board([...mark, {...WafflePolygonPour.make([[2, 2], [50, 2], [50, 38], [2, 38]], {net: "GND", layer: "Bottom", pourIndex: 0, removeDeadCopper: false}), id: "pour"}]);
  const rules = WaffleRules.defaults(), verify = () => WaffleDRCPours.verify(b.doc, b.defs(), rules).violations.map(v => v.otherId);
  const refill = () => { b.doc.pcbDrawing = {pours: WafflePolygonPour.repourAll(b.doc, b.defs(), {reuse: false}).regions}; };
  refill(); assert.deepEqual(verify(), []);
  run(b, {mirror: true}, mark.map(i => i.id));
  const layers = WaffleFabOutputs.analyse(b.project, b.doc.id).layers, regions = l => layers.get(l).filter(f => f.t === "region").length, n = mark.length / 2;
  assert.deepEqual(["Top", "Top mask", "Bottom", "Bottom mask"].map(regions), [0, 0, n, n]);
  assert.ok(verify().some(id => mark.some(i => i.id === id)), "the old fill runs under the flipped mark, and the check sees it");
  refill(); assert.deepEqual(verify(), [], "the refilled pour clears it");
});
// ---------------------------------------------------------------- plain moves (issue 621)
for (const n of ["edit-selection", "rooms", "smart-guides", "drag-reroute", "proposal", "atrium-api"]) require(appFile(n + ".js"));
const STEP = [3.5, -1.25];
const near = (a, b, what) => assert.deepEqual(JSON.parse(JSON.stringify(a, (_, v) => typeof v === "number" ? +v.toFixed(5) + 0 : v)), JSON.parse(JSON.stringify(b, (_, v) => typeof v === "number" ? +v.toFixed(5) + 0 : v)), what);
test("a move gives every kind the fields the shared transform gives it", () => {
  const T = A.boardTransform([0, 0], STEP);
  for (const [kind, items] of Object.entries(KINDS)) for (const item of clone(items)) {
    const want = A.transformItem(item, T, WafflePCBAppearance.boardLayer), from = clone(item);
    A.moveItem(item, ...STEP); near(item, want, kind);
    const held = clone(from); A.moveItem(held, ...STEP, from); near(held, want, kind + ", from its mark");
  }
});
// A net with a meander, tuned by this editor (its own track) or read from Altium (two tracks of a union), and a via away from it.
const other = {id: "o", kind: "via", x: 50, y: 5, diameter: .6, drill: .3, net: "B"};
function tunedBoard() {
  const b = board([{id: "t", kind: "track", layer: "Top", width: .2, net: "SIG", points: [[10, 20], [40, 20]]}, other]);
  WaffleLength.applyPlan(b.doc, WaffleLength.tuneNet(b.doc, b.defs(), "SIG", {target: 36, style: "accordion", amplitude: 1, gap: .3}).plan);
  return b;
}
function pairBoard() {
  const b = board([{id: "m1", kind: "track", layer: "Top", width: .2, net: "B", points: [[10, 10], [14, 10], [14, 12]]}, {id: "m2", kind: "track", layer: "Top", width: .2, net: "B", points: [[14, 12], [30, 12]]}, other]);
  b.doc.lengthTuning = {meanders: [{id: "am", kind: "single", net: "B", layer: "Top", width: .2, source: {origin: "altium", itemIds: ["m1", "m2"], a: [10, 10], b: [30, 12]}, params: {}}]};
  return b;
}
const tracksOf = b => b.doc.items.filter(i => i.kind === "track").map(i => i.id), recordOf = b => b.doc.lengthTuning?.meanders?.[0];
const script = b => WaffleAPI.headless(b.project, {extension: {id: "script", permissions: WaffleAPI.SCRIPT_PERMISSIONS}});
// way: moves these tracks of the board by STEP, and returns the board as it is then.
const WAYS = {
  room: (b, ids) => {
    const room = {id: "room", name: "R", layer: "Top", points: [[0, 0], [45, 0], [45, 30], [0, 30]]};
    b.doc.rooms = [room];
    WaffleRooms.applyMove(b.doc, {room: "room", dx: STEP[0], dy: STEP[1], parts: [], copper: ids, skipped: []}, b.defs()); return b.doc;
  },
  align: (b, ids) => { WaffleGuides.applyPlan(b.doc, b.defs(), {moves: ids.map(id => ({id, dx: STEP[0], dy: STEP[1]}))}); return b.doc; },
  "script, small": (b, ids) => { const h = script(b); h.api.transaction("Move", tx => { for (const id of ids) tx.move(id, ...STEP); }); assert.equal(h.steps.length, 1); return h.project.documents.find(d => d.id === b.doc.id); },
  "script, in two steps with another edit": (b, ids) => { const h = script(b); h.api.transaction("Move", tx => { tx.update("o", {drill: .2}); for (const id of ids) { tx.move(id, STEP[0], 0); tx.move(id, 0, STEP[1]); } }); assert.equal(h.steps.length, 1); return h.project.documents.find(d => d.id === b.doc.id); },
  "assistant proposal": (b, ids) => { WaffleAPI.applyOps(b.project, ids.map(id => ({op: "move", id, dx: STEP[0], dy: STEP[1]})), b.doc.id); return b.doc; }
};
for (const [way, go] of Object.entries(WAYS)) test("a meander's record moves with its tracks: " + way, () => {
  for (const make of [tunedBoard, pairBoard]) {
    const b = make(), was = clone(recordOf(b)), doc = go(b, tracksOf(b)), at = p => [p[0] + STEP[0], p[1] + STEP[1]], now = doc.lengthTuning.meanders[0];
    near([now.source.a, now.source.b], [was.source.a, was.source.b].map(at));
    if (make === pairBoard) continue;
    const ends = [[10, 20], [40, 20]].map(at);
    WaffleLength.applyPlan(doc, WaffleLength.removeMeanderPlan(doc, null, {defs: b.defs()}));
    const left = doc.items.filter(i => i.kind === "track").flatMap(i => [i.points[0], i.points.at(-1)]);
    for (const p of ends) assert.ok(left.some(q => Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-6), "removing it puts the straight track where it stands now");
  }
  const b = pairBoard(), elsewhere = clone(recordOf(b));
  assert.deepEqual(go(b, ["o"]).lengthTuning.meanders, [elsewhere], "a move of something else leaves it");
  const c = pairBoard(); assert.equal(go(c, ["m1"]).lengthTuning?.meanders, undefined, "without one of its tracks it no longer describes its copper");
});
test("a turn in the hand starts from where the drag began: every field a move changes goes back, and returns", () => {
  const bend = {id: "bend", kind: "track", layer: "Top", width: .2, net: "N", points: nm(A.arcProjection(tip)), arc: tip};
  const items = clone([...Object.values(KINDS).flat(), bend]), b = board(items), ids = b.doc.items.map(i => i.id), began = clone(b.doc.items);
  for (const i of b.doc.items) A.moveItem(i, ...STEP);
  const moved = clone(b.doc.items), back = WaffleRouter.core.atDragStart(b.doc, b.defs(), ids, STEP, []);
  const same = (x, y, what) => {
    if (typeof y === "number") assert.ok(Math.abs(x - y) < 1e-9, what + ": " + x + ", began at " + y);
    else if (y && typeof y === "object") { assert.deepEqual(Object.keys(x), Object.keys(y), what); for (const k in y) same(x[k], y[k], what + "." + k); }
    else assert.equal(x, y, what);
  };
  for (const [k, i] of b.doc.items.entries()) same(i, began[k], i.id);
  back(); assert.deepEqual(clone(b.doc.items), moved);
});
test("finding the meanders a move concerns reads the board once, however many nets are tuned", () => {
  const reads = (objects, meanders) => {
    let n = 0;
    const items = Array.from({length: objects}, (_, k) => ({kind: "track", get id() { n++; return "t" + k; }, get groupId() { n++; return k % 9 ? undefined : "meander:m" + k; }}));
    const doc = {items, lengthTuning: {meanders: Array.from({length: meanders}, (_, k) => ({id: "m" + k, source: {trackId: "t" + k, a: [0, 0], b: [1, 0]}}))}};
    assert.deepEqual(A.moveMeanders(doc, [["t0", 1, 0]]), {dropped: 0}); assert.deepEqual(doc.lengthTuning.meanders[0].source.a, [1, 0]); return n;
  };
  assert.ok(reads(1000, 1) <= 2000); assert.equal(reads(1000, 200), reads(1000, 1));
});
test("a script's move that is declined leaves the record of the open project alone", () => {
  const b = pairBoard(), before = clone(b.project);
  WaffleAPI.headless(b.project, {extension: {id: "script", permissions: {"read:project": true, "propose:edits": true}}, approve: () => false}).api.transaction("Move", tx => { for (const id of ["m1", "m2"]) tx.move(id, ...STEP); });
  assert.deepEqual(clone(b.project), before);
});
test("tracks between two dragged parts move whole: an arc with its centre, a meander with its shape", () => {
  const bend = {kind: "arc", c: [20, 18], r: 2, start: 0, end: 90, ccw: true};
  const pads = [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], def = {id: "one", name: "ONE", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {pads, shapes: []}};
  const points = nm(A.arcProjection(bend)), [from, to] = [points[0], points.at(-1)], at = (id, p) => ({id, kind: "part", def: "one", ref: id, value: "", x: p[0], y: p[1], angle: 0, pinNets: {1: "N"}});
  for (const R of [WaffleRouter, WaffleDragReroute]) {
    const b = board([at("U1", from), at("U2", to), {id: "arc", kind: "track", layer: "Top", width: .2, net: "N", points, arc: bend}]); b.project.library.push(def);
    const s = R.dragSession(b.doc, b.defs(), ["U1", "U2"], {}); assert.deepEqual([...s.carried], ["arc"]);
    s.move(STEP); WaffleRouter.apply(b.doc, s.commit());
    const track = b.doc.items.find(i => i.id === "arc"); near(track.arc.c, [23.5, 16.75]); assert.ok(A.pathArc(track), "still a true arc");
    const alone = board([{...b.doc.items.find(i => i.id === "arc"), points, arc: bend}]), t = R.dragSession(alone.doc, alone.defs(), ["arc"], {});
    t.move(STEP); WaffleRouter.apply(alone.doc, t.commit()); near(alone.doc.items[0].arc.c, [23.5, 16.75], "the dragged arc track itself");
  }
  // Other copper where the meander lands: a walk around it would lose the tuned length.
  const b = tunedBoard(); b.project.library.push(def);
  b.doc.items.push(at("U1", [10, 20]), at("U2", [40, 20]), {id: "x", kind: "via", x: 25, y: 14, diameter: 1, drill: .4, net: "Z"});
  for (const i of b.doc.items) if (i.kind === "part") i.pinNets = {1: "SIG"};
  const was = new Map(b.doc.items.filter(i => i.kind === "track").map(i => [i.id, clone(i.points)])), s = WaffleDragReroute.dragSession(b.doc, b.defs(), ["U1", "U2"], {});
  s.move([0, -6]); const plan = s.commit(); WaffleRouter.apply(b.doc, plan);
  for (const [id, points] of was) near(b.doc.items.find(i => i.id === id).points, points.map(p => [p[0], p[1] - 6]));
  assert.equal(plan.status, "violation", "and the clash is said");
});
console.log("board-transform: " + passed + " checks passed");
