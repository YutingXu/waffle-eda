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
  "pcb-draw", "component-classes", "query", "rules", "project-rules", "pcb-pours", "pcb-appearance", "stackup", "viastack", "polygon-pour", "pcb-text", "bom", "zip",
  "fab-outputs", "diagnostics", "drc-pours", "router", "teardrops", "pcb-edit", "component-swap", "legacy-command-contract", "commands-headless", "view3d-edit", "board-marks", "logo-creator"]) require(appFile(n + ".js"));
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
  assert.deepEqual([at("bv").fromLayer, at("bv").toLayer].sort(), ["Bottom", "Inner 4"]);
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
console.log("board-transform: " + passed + " checks passed");
