"use strict";
// Regression tests for issue #280: zero-length implicitNet power join wires must move,
// rotate, mirror, swap, copy/paste, undo and delete with their owning part without
// stealing wires shared with stationary contacts.
const assert = require("node:assert/strict");
const WaffleCommandsHeadless = require("../support/command-host.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of [
  "model", "project-session", "connectivity", "parts", "sch-objects", "hierarchy", "spatial", "placement",
  "undo-store", "pcb-appearance", "sch-appearance", "canvas", "counterparts", "nav-common", "crossprobe",
  "paste-plan", "edit-selection", "paste-special", "selection-clipboard",
  "sch-place", "wire-edit", "auto-wire", "sch-author", "sch-similar", "dynamic-symbol", "prefs",
  "smart-guides", "pcb-list", "query", "palette-actions", "legacy-command-contract", "commands-headless",
  "component-swap", "footprint-wizard", "library-panel", "generic-parts",
  "rules", "pcb-edit", "eco", "pin-swap", "proposal", "commit", "headless-keeper", "atrium-api"
]) require(appFile(name + ".js"));

const A = Waffle, U = WaffleUndoStore, J = WaffleJournal, ES = WaffleEditSelection, PS = WafflePasteSpecial, SC = WaffleSelectionClipboard;
const SP = WaffleSchPlace, WE = WaffleWireEdit, SA = WaffleSchAuthor, SS = WaffleSchSimilar, DS = WaffleDynamicSymbol;
const Prefs = WafflePrefs, G = WaffleGuides, PL = WafflePCBList, Q = WaffleQuery, XP = WaffleCounterparts;
const PA = WafflePaletteActions, CH = WaffleCommandsHeadless, SW = WaffleSwap, Lib = WaffleLibrary;
const GP = WaffleGenericParts, ECO = WaffleECO, PinSwap = WafflePinSwap;
const R_DEF = WaffleParts.catalogue.find(d => d.id === "std-r");

const boxShape = (r = 5.08) => ({kind: "path", points: [[-r, -r], [r, -r], [r, r], [-r, r]], closed: true});
const makeDef = (id, pins, {name = id, value = id, r = 5.08, parts, footprint} = {}) => ({
  id, name, prefix: "U", value,
  symbol: {shapes: [boxShape(r)], pins, ...(parts ? {parts} : {})},
  ...(footprint ? {footprint} : {})
});
const impWire = (pt, net) => ({id: A.id(), kind: "wire", points: [pt.slice(), pt.slice()], net, implicitNet: true});
const mkWire = (a, b, net) => ({id: A.id(), kind: "wire", points: [a.slice(), b.slice()], ...(net ? {net} : {})});
const mkNl = (pt, text) => ({id: A.id(), kind: "netlabel", text, x: pt[0], y: pt[1]});
const pinOf = (part, def, n) => A.pins(part, def, "schematic").find(p => p.number === String(n)).at;
const netMap = (doc, defs) => A.connectivity(doc, defs);
const addStatR = (project, doc, defs, at) => {
  project.library.push(R_DEF); defs.set(R_DEF.id, R_DEF);
  const r1 = A.instantiate(project, R_DEF, [at[0] - R_DEF.symbol.pins[0].x, at[1] - R_DEF.symbol.pins[0].y]);
  doc.items.push(r1);
  return r1;
};
const makeView = (doc, defs) => {
  const ctx = new Proxy({save() {}, restore() {}, measureText: t => ({width: String(t).length * 6})}, {get: (o, k) => o[k] ?? (() => {})});
  const view = WaffleCanvas.create({getContext: () => ctx, getBoundingClientRect: () => ({width: 800, height: 600})});
  view.fit(doc, defs);
  return view;
};
function makeSensorDef() {
  return makeDef("def-sensor", [
    {number: "1", name: "IN", x: -7.62, y: 0, electrical: 0},
    {number: "2", name: "OUT", x: 7.62, y: 0, electrical: 2},
    {number: "EP", name: "GND@1", x: -2.54, y: 7.62, electrical: 7},
    {number: "7", name: "GND@2", x: 2.54, y: 7.62, electrical: 7},
    {number: "B1", name: "GND@2", x: 2.54, y: 7.62, electrical: 7}
  ], {name: "Sensor", value: "SENSOR"});
}
function makeFixture() {
  const def = makeSensorDef(), project = A.project("ImplicitPower", [def]), doc = project.documents[0], defs = new Map([[def.id, def]]);
  const part = A.instantiate(project, def, [25.4, 25.4]);
  const pinAt = n => pinOf(part, def, n);
  const ep = pinAt("EP"), p7 = pinAt("7"), p1 = pinAt("1");
  const wEp = impWire(ep, "GND"), w7 = impWire(p7, "GND"), wIn = mkWire([p1[0] - 5.08, p1[1]], p1, "SIG_IN");
  doc.items.push(part, wEp, w7, wIn);
  const netOf = (item, pin) => netMap(doc, defs).byPin.get(item.id + "/" + pin);
  const implicitWires = () => doc.items.filter(i => A.isImplicitWire(i));
  return {project, doc, defs, def, part, wEp, w7, wIn, pinAt, netOf, implicitWires};
}
const TWO_PIN_DEF = (id, name = "PWR", extraPin2 = {electrical: 7, hidden: true}) => makeDef(id, [
  {number: "1", name: "IN", x: -5.08, y: 0, electrical: 0},
  {number: "2", name, x: 5.08, y: 0, ...extraPin2}
], {r: 2.54});

// 1. transformPart translation: EAGLE-style stacked + single implicit GND pins follow the part.
{
  const {project, doc, defs, def, part, wEp, w7, pinAt, netOf, implicitWires} = makeFixture();
  const oldEp = pinAt("EP").slice(), old7 = pinAt("7").slice(), snapshot = A.clone(doc.items);
  assert.deepEqual([netOf(part, "EP"), netOf(part, "7"), netOf(part, "B1")], ["GND", "GND", "GND"]);
  const moved = A.transformPart(doc, part, def, {x: part.x + 2.54, y: part.y + 5.08}, undefined, {defs});
  assert.ok(moved.includes(wEp) && moved.includes(w7));
  assert.deepEqual([netOf(part, "EP"), netOf(part, "7"), netOf(part, "B1"), netOf(part, "1")], ["GND", "GND", "GND", "SIG_IN"]);
  assert.ok(A.same(wEp.points[0], pinAt("EP")) && A.same(wEp.points[1], pinAt("EP")));
  assert.ok(A.same(w7.points[0], pinAt("7")) && A.same(w7.points[1], pinAt("7")));
  assert.ok(!implicitWires().some(w => A.same(w.points[0], oldEp) || A.same(w.points[0], old7)));
  const probe = A.instantiate(project, def, [25.4, 25.4]);
  doc.items.push(probe);
  assert.equal(netOf(probe, "EP"), undefined, "old position has no stranded implicit net");
  doc.items.pop();
  A.validate(project);
  A.transformPart(doc, part, def, {x: 25.4, y: 25.4}, undefined, {defs});
  assert.deepEqual(doc.items, snapshot);
}

// 2. Rotation (including 180° where symmetric pins swap places).
{
  const symDef = TWO_PIN_DEF("def-sym", "VCC");
  const project = A.project("RotateImplicit", [symDef]), doc = project.documents[0], defs = new Map([[symDef.id, symDef]]);
  const part = A.instantiate(project, symDef, [0, 0]), [p1, p2] = A.pins(part, symDef, "schematic").map(p => p.at);
  const wVcc = impWire(p2, "VCC");
  doc.items.push(part, mkWire([p1[0] - 5.08, p1[1]], p1, "IN"), wVcc);
  for (const angle of [90, 180, 270, 0]) {
    assert.ok(A.transformPart(doc, part, symDef, {angle}, undefined, {defs}).includes(wVcc));
    const c = netMap(doc, defs);
    assert.deepEqual([c.byPin.get(part.id + "/1"), c.byPin.get(part.id + "/2")], ["IN", "VCC"]);
    assert.ok(c.nets.every(n => !n.conflict) && A.same(wVcc.points[0], A.pins(part, symDef, "schematic")[1].at));
  }
  A.validate(project);
}

// 3. Mirror X and Y via WaffleSchPlace.transformItems + stationary zero-length wire preservation.
{
  const {project, doc, defs, def, part, wEp, w7, pinAt, netOf} = makeFixture();
  const other = A.instantiate(project, def, [80, 25.4]), wOther = impWire(pinOf(other, def, "EP"), "GND");
  doc.items.push(other, wOther);
  for (const axis of ["x", "y"]) {
    const touched = new Set();
    SP.transformItems(doc, defs, new Set([part.id]), axis, undefined, touched);
    assert.ok(touched.has(wEp) && touched.has(w7));
    assert.deepEqual([netOf(part, "EP"), netOf(part, "7"), netOf(part, "B1"), netOf(part, "1")], ["GND", "GND", "GND", "SIG_IN"]);
    assert.ok(A.same(wEp.points[0], pinAt("EP")) && A.same(w7.points[0], pinAt("7")));
    assert.equal(wOther.points.length, 2);
    assert.equal(netOf(other, "EP"), "GND");
    A.validate(project);
  }
}

// 4. Live drag via WaffleEditSelection.translation (multi-frame + return to origin + single outgoing wire).
{
  const {project, doc, defs, part, wEp, w7, pinAt, netOf} = makeFixture();
  const origEp = wEp.points, orig7 = w7.points, drag = ES.translation(doc, defs, [part]);
  assert.ok(drag.affected.includes(wEp) && drag.affected.includes(w7));
  for (const [dx, dy] of [[2.54, 0], [5.08, -2.54]]) {
    drag.apply(dx, dy);
    assert.ok(A.same(wEp.points[0], pinAt("EP")) && A.same(w7.points[0], pinAt("7")));
    assert.deepEqual([netOf(part, "EP"), netOf(part, "7"), netOf(part, "B1")], ["GND", "GND", "GND"]);
  }
  drag.apply(0, 0);
  assert.ok(wEp.points === origEp && w7.points === orig7);
  drag.finish(); A.validate(project);

  const ep = pinAt("EP"), capWire = mkWire(ep, [ep[0], ep[1] + 5.08]);
  doc.items.push(capWire);
  const drag2 = ES.translation(doc, defs, [part]);
  drag2.apply(2.54, 0); drag2.finish();
  assert.ok(A.same(wEp.points[0], pinAt("EP")) && A.same(capWire.points[0], pinAt("EP")));
  assert.equal(netMap(doc, defs).byWire.get(capWire.id), "GND");
  A.validate(project);
}

// 5. Stationary-contact safety: shared pin coordinate keeps implicit wire on stationary part.
{
  const {project, doc, defs, def, part, wEp, pinAt, netOf} = makeFixture();
  const ep = pinAt("EP"), r1 = addStatR(project, doc, defs, ep);
  assert.ok(A.same(A.pins(r1, R_DEF, "schematic")[0].at, ep) && netOf(r1, "1") === "GND");
  A.transformPart(doc, part, def, {x: part.x + 5.08, y: part.y}, undefined, {defs});
  assert.ok(A.same(wEp.points[0], ep) && netOf(r1, "1") === "GND" && netOf(part, "EP") === "GND");
  A.validate(project);
}

// 6. Explicit-wires mode + smart-guides applyPlan.
{
  const {project, doc, defs, def, part, wEp, w7, pinAt} = makeFixture();
  const ep = pinAt("EP"); addStatR(project, doc, defs, ep);
  const unrelatedZero = impWire([100, 100], "OTHER");
  doc.items.push(unrelatedZero);
  const copies = [wEp, w7, unrelatedZero].map(w => ({...w}));
  const byId = new Map(A.transformPart(doc, {...part}, def, {x: part.x + 2.54}, copies, {defs}).map(i => [i.id, i]));
  assert.ok(!byId.has(wEp.id) && byId.has(w7.id));
  assert.ok(A.same(byId.get(w7.id).points[0], [pinAt("7")[0] + 2.54, pinAt("7")[1]]));
  assert.equal(copies[2].points.length, 2);

  assert.ok(G.alignToGrid(doc, defs, [part.id], 2.54));
  G.applyPlan(doc, defs, {moves: [{id: part.id, dx: 2.54, dy: 0}]});
  assert.ok(A.same(wEp.points[0], ep) && A.same(w7.points[0], pinAt("7")));
  A.validate(project);
}

// 7. Component swap carries implicitNet wires cleanly.
{
  const {project, doc, defs, def, part, wEp, w7, pinAt, netOf} = makeFixture();
  const u2 = A.instantiate(project, def, [60.96, 50.8]), u2W = impWire(pinOf(u2, def, "EP"), "GND");
  doc.items.push(u2, u2W);
  const plan = SW.planSwap(doc, defs, [part.id, u2.id], {anchor: "origin", wiring: "follow"});
  assert.ok(plan.ok && !plan.netsExchanged, plan.message);
  SW.apply(project, plan);
  assert.ok(A.isImplicitWire(wEp) && A.isImplicitWire(w7) && A.isImplicitWire(u2W));
  assert.ok(A.same(wEp.points[0], pinAt("EP")) && A.same(w7.points[0], pinAt("7")));
  assert.deepEqual([netOf(part, "EP"), netOf(u2, "EP")], ["GND", "GND"]);
  A.validate(project);
}

// 8. Copy / Paste / Duplicate and Cut / Paste carry implicitNet wires cleanly.
{
  const {project, doc, defs, part, netOf, implicitWires} = makeFixture();
  const clip = ES.capture(doc, defs, new Set([part.id]), false);
  assert.equal(clip.items.length, 3);
  const selectedAfter = ES.prepare(project, doc, clip, defs).commit([part.x + 30.48, part.y]);
  assert.equal(selectedAfter.length, 1);
  const copy = doc.items.find(i => i.id === selectedAfter[0]);
  assert.equal(copy.kind, "part");
  assert.deepEqual([netOf(copy, "EP"), netOf(copy, "7"), netOf(copy, "B1")], ["GND", "GND", "GND"]);
  assert.equal(implicitWires().length, 4); A.validate(project);

  const cutClip = ES.capture(doc, defs, new Set([copy.id]), true), drop = new Set([copy.id]);
  for (const w of A.implicitPinWires(doc, defs, [copy], {selected: drop})) drop.add(w.id);
  doc.items = doc.items.filter(i => !drop.has(i.id));
  assert.equal(implicitWires().length, 2);
  const restoredIds = ES.prepare(project, doc, cutClip, defs).commit([part.x + 50.8, part.y]);
  assert.deepEqual(restoredIds, [copy.id]);
  assert.equal(implicitWires().length, 4);
  const restored = doc.items.find(i => i.id === copy.id);
  assert.deepEqual([netOf(restored, "EP"), netOf(restored, "7"), netOf(restored, "B1")], ["GND", "GND", "GND"]);
  A.validate(project);
}

// 9. Delete: lone implicitNet wires removed, shared preserved; atrium-api remove too.
{
  const {project, doc, defs, part, wEp, w7, pinAt} = makeFixture();
  const ep = pinAt("EP"), stayWire = mkWire(ep, [ep[0], ep[1] + 5.08]);
  doc.items.push(stayWire);
  assert.deepEqual(A.implicitPinWires(doc, defs, [part], {selected: new Set([part.id])}), [w7]);
  const res = WaffleAPI.applyOps(project, [{op: "remove", id: part.id}], doc.id);
  assert.equal(res.removed, 1);
  assert.ok(!doc.items.includes(part) && !doc.items.includes(w7) && doc.items.includes(wEp));
  assert.equal(netMap(doc, defs).byWire.get(stayWire.id), "GND");
  A.validate(project);
}

// 10. Canvas hit-testing, marquee selection, snapping, and frameContents ignore implicitNet wires.
{
  const hiddenDef = makeDef("def-hidden-pwr", [
    {number: "1", name: "IN", x: -5.08, y: 0, electrical: 0},
    {number: "2", name: "GND", x: 10.16, y: 10.16, electrical: 7, hidden: true}
  ], {r: 2.54});
  const project = A.project("CanvasImplicit", [hiddenDef]), doc = project.documents[0], defs = new Map([[hiddenDef.id, hiddenDef]]);
  const part = A.instantiate(project, hiddenDef, [25.4, 25.4]), gndPin = pinOf(part, hiddenDef, "2");
  const wGnd = impWire(gndPin, "GND"), frame = {id: A.id(), kind: "textframe", role: "frame", text: "Block", x: 10, y: 10, w: 40, h: 40};
  doc.items.push(part, wGnd, frame);
  const view = makeView(doc, defs), probe = [gndPin[0] + 0.2, gndPin[1] + 0.2];
  assert.deepEqual([view.selectable(wGnd, doc, {}, defs), view.selectable(part, doc, {}, defs), view.hit(doc, defs, gndPin, {})], [false, true, null]);
  assert.deepEqual(view.hits(doc, defs, gndPin, {}), []);
  assert.ok(A.same(view.snapPoint(doc, defs, probe, {grid: false}), probe));
  const inside = view.enclosed(doc, defs, [0, 0, 60, 60], {});
  assert.ok(inside.includes(part) && !inside.includes(wGnd));
  const contents = WaffleSchObjects.frameContents(doc, frame, defs);
  assert.ok(contents.includes(part) && !contents.includes(wGnd));
}

// 11. smart-guides: selection() ignores implicitNet wires and applyPlan() never double-moves them.
{
  const {project, doc, defs, def, part, wEp, w7, pinAt, netOf} = makeFixture();
  const u2 = A.instantiate(project, def, [60.96, 25.4]); doc.items.push(u2);
  assert.ok(!G.align(doc, defs, [part.id, wEp.id, u2.id], "top").moves.some(m => m.id === wEp.id));
  assert.ok(!G.alignToGrid(doc, defs, [part.id, wEp.id], 5.08).moves.some(m => m.id === wEp.id));
  const touched = new Set();
  G.applyPlan(doc, defs, {moves: [{id: part.id, dx: 2.54, dy: 0}, {id: wEp.id, dx: 2.54, dy: 0}, {id: w7.id, dx: 2.54, dy: 0}]}, touched);
  assert.ok(A.same(wEp.points[0], pinAt("EP")) && A.same(w7.points[0], pinAt("7")) && touched.has(wEp) && touched.has(w7));
  assert.deepEqual([netOf(part, "EP"), netOf(part, "7")], ["GND", "GND"]);
  A.validate(project);
}

// 12. Explicit-wires mode with 2+ outgoing wires, netlabel, mid-span crossing, and options.selected.
{
  const {project, doc, defs, def, part, wEp, pinAt, netOf} = makeFixture();
  const ep = pinAt("EP"), wOut1 = mkWire(ep, [ep[0], ep[1] + 5.08]), wOut2 = mkWire(ep, [ep[0] - 5.08, ep[1]]), nl = mkNl(ep, "GND");
  doc.items.push(wOut1, wOut2, nl);
  assert.ok(A.transformPart(doc, part, def, {x: part.x + 2.54, y: part.y}, [wEp, wOut1, wOut2, nl], {defs}).includes(wEp));
  assert.ok(A.same(wEp.points[0], pinAt("EP")) && A.same([nl.x, nl.y], pinAt("EP")) && netOf(part, "EP") === "GND");

  const ep2 = pinAt("EP"), wCross = mkWire([ep2[0] - 5.08, ep2[1]], [ep2[0] + 5.08, ep2[1]]);
  doc.items.push(wCross);
  assert.ok(!A.transformPart(doc, part, def, {x: part.x + 2.54, y: part.y}, [wEp, wOut1, wOut2, nl, wCross], {defs}).includes(wEp));
  assert.ok(A.same(wEp.points[0], ep2));

  const fSel = makeFixture(), sibling = addStatR(fSel.project, fSel.doc, fSel.defs, fSel.pinAt("7"));
  assert.ok(A.transformPart(fSel.doc, fSel.part, fSel.def, {x: fSel.part.x + 2.54, y: fSel.part.y}, [fSel.w7], {defs: fSel.defs, selected: new Set([fSel.part.id, sibling.id])}).includes(fSel.w7));
  assert.ok(A.same(fSel.w7.points[0], fSel.pinAt("7")));
  A.validate(fSel.project); A.validate(project);
}

// 13. Multi-part transformItems: sequential transform & shared implicit wire at same pin coordinate.
{
  const symDef = TWO_PIN_DEF("def-mirror-pair");
  const project = A.project("MirrorMulti", [symDef]), doc = project.documents[0], defs = new Map([[symDef.id, symDef]]);
  const u1 = A.instantiate(project, symDef, [0, 0]), u2 = A.instantiate(project, symDef, [20.32, 0]);
  const wA = impWire([5.08, 0], "VCC_A"), wB = impWire([25.4, 0], "VCC_B"), touched = new Set();
  doc.items.push(u1, u2, wA, wB);
  SP.transformItems(doc, defs, new Set([u1.id, u2.id]), "x", [10.16, 0], touched);
  assert.ok(touched.has(wA) && touched.has(wB));
  assert.ok(A.same(wA.points[0], A.pins(u1, symDef, "schematic")[1].at) && A.same(wB.points[0], A.pins(u2, symDef, "schematic")[1].at));
  const c = netMap(doc, defs);
  assert.deepEqual([c.byPin.get(u1.id + "/1"), c.byPin.get(u1.id + "/2"), c.byPin.get(u2.id + "/1"), c.byPin.get(u2.id + "/2")], [undefined, "VCC_A", undefined, "VCC_B"]);
  A.validate(project);

  const p2 = A.project("MirrorShared", [symDef]), d2 = p2.documents[0], defs2 = new Map([[symDef.id, symDef]]);
  const a1 = A.instantiate(p2, symDef, [0, 0]), a2 = Object.assign(A.instantiate(p2, symDef, [10.16, 0]), {mirror: true});
  const wShared = impWire([5.08, 0], "VDD"); d2.items.push(a1, a2, wShared);
  assert.ok(A.same(A.pins(a1, symDef, "schematic")[1].at, [5.08, 0]) && A.same(A.pins(a2, symDef, "schematic")[1].at, [5.08, 0]));
  SP.transformItems(d2, defs2, new Set([a1.id, a2.id]), "x", [10.16, 0]);
  assert.ok(A.same(wShared.points[0], [15.24, 0]));
  assert.deepEqual([netMap(d2, defs2).byPin.get(a1.id + "/2"), netMap(d2, defs2).byPin.get(a2.id + "/2")], ["VDD", "VDD"]);
  A.validate(p2);
}

// 14. avoidPinShorts fallback & mirror detour alongside an implicit power pin + pin tag.
{
  const detDef = makeDef("def-detour", [
    {number: "1", name: "A", x: -7.62, y: 0, electrical: 0},
    {number: "2", name: "B", x: 7.62, y: 0, electrical: 2},
    {number: "3", name: "VDD", x: -2.54, y: -7.62, electrical: 7, hidden: true}
  ]);
  const project = A.project("DetourImplicit", [detDef]), doc = project.documents[0], defs = new Map([[detDef.id, detDef]]);
  const u1 = A.instantiate(project, detDef, [25.4, 25.4]), pAt = n => pinOf(u1, detDef, n);
  const p1 = pAt("1"), p2 = pAt("2"), p3 = pAt("3"), wVdd = impWire(p3, "VDD"), nlVdd = mkNl(p3, "VDD");
  doc.items.push(u1, mkWire([p1[0] - 5.08, p1[1]], p1, "SIG_A"), mkWire(p2, [p2[0] + 5.08, p2[1]], "SIG_B"), wVdd, nlVdd);
  SP.transformItems(doc, defs, new Set([u1.id]), "x");
  const c = netMap(doc, defs);
  assert.deepEqual([c.byPin.get(u1.id + "/1"), c.byPin.get(u1.id + "/2"), c.byPin.get(u1.id + "/3")], ["SIG_A", "SIG_B", "VDD"]);
  assert.ok(A.same(wVdd.points[0], pAt("3")) && A.same([nlVdd.x, nlVdd.y], pAt("3")) && c.nets.every(n => !n.conflict));
  A.validate(project);
}

// 15. Component swap: 2+ outgoing wires, planLibrary with netlabel, distinct nets ("follow" vs "keep").
{
  const {project, doc, defs, def, part, wEp, pinAt} = makeFixture();
  const u2 = A.instantiate(project, def, [60.96, 50.8]), ep1 = pinAt("EP"), ep2 = pinOf(u2, def, "EP");
  const wU2Ep = impWire(ep2, "VCC_B");
  doc.items.push(u2, mkWire(ep1, [ep1[0], ep1[1] + 5.08]), mkWire(ep1, [ep1[0] - 5.08, ep1[1]]), wU2Ep);

  const followPlan = SW.planSwap(doc, defs, [part.id, u2.id], {anchor: "origin", wiring: "follow"});
  assert.ok(followPlan.ok && !followPlan.netsExchanged, followPlan.message);
  const pFollow = A.clone(project); SW.apply(pFollow, followPlan);
  const dFollow = pFollow.documents[0];
  assert.ok(A.isImplicitWire(dFollow.items.find(i => i.id === wEp.id)) && A.isImplicitWire(dFollow.items.find(i => i.id === wU2Ep.id)));
  assert.deepEqual([netMap(dFollow, defs).byPin.get(part.id + "/EP"), netMap(dFollow, defs).byPin.get(u2.id + "/EP")], ["GND", "VCC_B"]);
  A.validate(pFollow);

  const keepPlan = SW.planSwap(doc, defs, [part.id, u2.id], {anchor: "origin", wiring: "keep"});
  assert.ok(keepPlan.ok && keepPlan.netsExchanged && keepPlan.wires.length === 0);
  const pKeep = A.clone(project); SW.apply(pKeep, keepPlan);
  const dKeep = pKeep.documents[0];
  assert.deepEqual([netMap(dKeep, defs).byPin.get(part.id + "/EP"), netMap(dKeep, defs).byPin.get(u2.id + "/EP")], ["VCC_B", "GND"]);
  A.validate(pKeep);

  const altDef = Object.assign(A.clone(def), {id: "def-sensor-alt", name: "Sensor Alt"});
  altDef.symbol.pins.find(p => p.number === "EP").y = 10.16;
  const pLib = A.project("SwapLib", [def, altDef]), dLib = pLib.documents[0], defsLib = new Map([[def.id, def], [altDef.id, altDef]]);
  const uLib = A.instantiate(pLib, def, [25.4, 25.4]), epLib = pinOf(uLib, def, "EP");
  const wLib = impWire(epLib, "GND"), nlLib = mkNl(epLib, "GND");
  dLib.items.push(uLib, wLib, nlLib);
  const libPlan = SW.planLibrary(dLib, defsLib, uLib.id, altDef.id);
  assert.ok(libPlan.ok, libPlan.message); SW.apply(pLib, libPlan);
  const epAfter = pinOf(uLib, altDef, "EP");
  assert.ok(A.isImplicitWire(wLib) && A.same(wLib.points[0], epAfter) && A.same([nlLib.x, nlLib.y], epAfter));
  assert.equal(netMap(dLib, defsLib).byPin.get(uLib.id + "/EP"), "GND");
  A.validate(pLib);
}

// 16. WaffleWireEdit must not target or stretch implicitNet wires as followers.
{
  const {doc, defs, wEp, pinAt} = makeFixture();
  const ep = pinAt("EP"), wReg = mkWire(ep, [ep[0], ep[1] + 5.08]); doc.items.push(wReg);
  assert.deepEqual([WE.endpointAt(wEp, ep, 1), WE.begin(doc, wEp, defs, ep, null, {tolerance: 1})], [null, null]);
  const session = WE.begin(doc, wReg, defs, ep, null, {tolerance: 1});
  assert.ok(session && !session.followers.some(f => f.wire === wEp));
}

// 17. WaffleSchAuthor.deleteItems cleans up lone implicitNet wires and preserves shared ones.
{
  const {project, doc, defs, part, wEp, w7, pinAt} = makeFixture();
  const ep = pinAt("EP"), stayWire = mkWire(ep, [ep[0], ep[1] + 5.08]); doc.items.push(stayWire);
  assert.equal(SA.deleteItems(project, {document: doc.id, ids: [part.id]}).removed.length, 1);
  assert.ok(!doc.items.includes(part) && !doc.items.includes(w7) && doc.items.includes(wEp));
  assert.equal(netMap(doc, defs).byWire.get(stayWire.id), "GND");
  A.validate(project);
}

// 18. WafflePasteSpecial excludes implicitNet wires from post-paste selection and omits them when keepNets:false.
{
  const {project, doc, defs, part, netOf, implicitWires} = makeFixture();
  const clip = ES.capture(doc, defs, new Set([part.id]), false);
  const keepSel = PS.build(project, doc, clip, defs, {keepNets: true, count: 1}).commit([part.x + 30.48, part.y]);
  assert.equal(keepSel.length, 1);
  const copyKeep = doc.items.find(i => i.id === keepSel[0]);
  assert.deepEqual([copyKeep.kind, netOf(copyKeep, "EP"), netOf(copyKeep, "7"), implicitWires().length], ["part", "GND", "GND", 4]);

  const stripPlan = PS.build(project, doc, clip, defs, {keepNets: false, count: 1});
  assert.ok(!stripPlan.items.some(i => A.isImplicitWire(i)));
  const stripSel = stripPlan.commit([part.x + 60.96, part.y]), copyStrip = doc.items.find(i => i.id === stripSel[0]);
  assert.deepEqual([stripSel.length, netOf(copyStrip, "EP"), implicitWires().length], [1, undefined, 4]);
  assert.ok(!doc.items.some(i => i.kind === "wire" && i.implicitNet && i.net === ""));
  A.validate(project);
}

// 19. generic-parts.js retarget: normal move, sameNets rollback, dropped pin, removed gate.
{
  // 19a. Normal retarget moves implicit wire, dropped pin deletes lone implicit wire (keeping shared & stacked).
  const oldDef = makeDef("gp-old", [
    {number: "1", name: "IN", x: -7.62, y: 0, electrical: 0}, {number: "2", name: "GND", x: 0, y: 7.62, electrical: 7, hidden: true},
    {number: "3", name: "AUX", x: 7.62, y: 0, electrical: 7, hidden: true}, {number: "4", name: "SHD", x: 7.62, y: 2.54, electrical: 7, hidden: true},
    {number: "5", name: "STK1", x: 0, y: -7.62, electrical: 7, hidden: true}, {number: "6", name: "STK2", x: 0, y: -7.62, electrical: 7, hidden: true}
  ]);
  const newDef = makeDef("gp-new", [
    {number: "1", name: "IN", x: -7.62, y: 0, electrical: 0}, {number: "2", name: "GND", x: 0, y: 10.16, electrical: 7, hidden: true},
    {number: "5", name: "STK1", x: 0, y: -7.62, electrical: 7, hidden: true}
  ]);
  const project = A.project("GPRetarget", [oldDef]), doc = project.documents[0], u1 = A.instantiate(project, oldDef, [25.4, 25.4]);
  const p2 = pinOf(u1, oldDef, "2"), p3 = pinOf(u1, oldDef, "3"), p4 = pinOf(u1, oldDef, "4"), p5 = pinOf(u1, oldDef, "5");
  const wMove = impWire(p2, "GND"), wDropLone = impWire(p3, "AUX"), wDropShared = impWire(p4, "SHD"), wStacked = impWire(p5, "VDD");
  doc.items.push(u1, wMove, wDropLone, wDropShared, mkWire(p4, [p4[0] + 5.08, p4[1]]), wStacked);
  GP.retarget(project, u1, newDef);
  const defs = new Map(project.library.map(d => [d.id, d]));
  assert.ok(A.same(wMove.points[0], pinOf(u1, newDef, "2")) && !doc.items.includes(wDropLone) && doc.items.includes(wDropShared) && doc.items.includes(wStacked));
  assert.deepEqual([netMap(doc, defs).byPin.get(u1.id + "/2"), netMap(doc, defs).byPin.get(u1.id + "/5")], ["GND", "VDD"]);
  A.validate(project);

  // 19b. sameNets rollback: exclusive implicit wire stays at new pin without stray netlabel.
  const rbOld = makeDef("rb-old", [
    {number: "1", name: "A", x: -7.62, y: 0, electrical: 0, orientation: "left"}, {number: "2", name: "B", x: 7.62, y: 0, electrical: 0, orientation: "right"},
    {number: "3", name: "GND", x: 0, y: 7.62, electrical: 7, hidden: true, orientation: "down"}, {number: "4", name: "VCC", x: 0, y: -7.62, electrical: 7, orientation: "up"}
  ]);
  const rbNew = makeDef("rb-new", [
    {number: "1", name: "A", x: 7.62, y: 2.54, electrical: 0, orientation: "right"}, {number: "2", name: "B", x: -7.62, y: 2.54, electrical: 0, orientation: "left"},
    {number: "3", name: "GND", x: 0, y: 12.7, electrical: 7, hidden: true, orientation: "down"}, {number: "4", name: "VCC", x: 0, y: -12.7, electrical: 7, orientation: "up"}
  ]);
  const pRb = A.project("GPRollback", [rbOld]), dRb = pRb.documents[0], uRb = A.instantiate(pRb, rbOld, [25.4, 25.4]);
  const r1 = pinOf(uRb, rbOld, "1"), r2 = pinOf(uRb, rbOld, "2"), r3 = pinOf(uRb, rbOld, "3"), r4 = pinOf(uRb, rbOld, "4");
  const wImpGnd = impWire(r3, "GND"), wImpVcc = impWire(r4, "VCC"), wRegVcc = mkWire(r4, [r4[0], r4[1] - 5.08]);
  dRb.items.push(uRb, mkWire([r1[0] - 5.08, r1[1]], r1, "SIG_A"), mkWire(r2, [r2[0] + 5.08, r2[1]], "SIG_B"), wImpGnd, wImpVcc, wRegVcc);
  assert.ok(GP.retarget(pRb, uRb, rbNew).labelled > 0);
  const rbDefs = new Map(pRb.library.map(d => [d.id, d])), rbConn = netMap(dRb, rbDefs);
  assert.ok(A.same(wImpGnd.points[0], pinOf(uRb, rbNew, "3")) && !dRb.items.some(i => i.kind === "netlabel" && A.same([i.x, i.y], r3)));
  assert.ok(A.same(wImpVcc.points[0], pinOf(uRb, rbNew, "4")));
  assert.deepEqual(["1", "2", "3", "4"].map(k => rbConn.byPin.get(uRb.id + "/" + k)), ["SIG_A", "SIG_B", "GND", "VCC"]);
  assert.equal(rbConn.byWire.get(wRegVcc.id), "VCC");
  A.validate(pRb);

  // 19c. Gate removal deletes lone implicit wire on removed gate.
  const dualDef = makeDef("gp-dual", [
    {number: "1", name: "A1", x: -5.08, y: 0, part: 1, electrical: 0},
    {number: "2", name: "A2", x: -5.08, y: 0, part: 2, electrical: 0},
    {number: "3", name: "GND2", x: 5.08, y: 0, part: 2, electrical: 7, hidden: true}
  ], {r: 2.54, parts: 2});
  const singleDef = makeDef("gp-single", [{number: "1", name: "A1", x: -5.08, y: 0, electrical: 0}], {r: 2.54, parts: 1});
  const pGate = A.project("GPGate", [dualDef]), dGate = pGate.documents[0];
  const gA = Object.assign(A.instantiate(pGate, dualDef, [10.16, 10.16]), {unit: 1, ref: "U1"});
  const gB = Object.assign(A.instantiate(pGate, dualDef, [40.64, 10.16]), {unit: 2, ref: "U1"});
  const wGateImp = impWire(pinOf(gB, dualDef, "3"), "GND");
  dGate.items.push(gA, gB, wGateImp);
  assert.equal(GP.retarget(pGate, gA, singleDef).removedGates, 1);
  assert.ok(!dGate.items.includes(gB) && !dGate.items.includes(wGateImp));
  A.validate(pGate);
}

// 20. library-panel.js updateParts: report.rewired ignores implicitNet wires; dropped pin removes lone wire.
{
  const defBefore = makeDef("lib-upd", [
    {number: "1", name: "IN", x: -7.62, y: 0, electrical: 0},
    {number: "2", name: "GND", x: 0, y: 7.62, electrical: 7, hidden: true},
    {number: "3", name: "DROP", x: 7.62, y: 0, electrical: 7, hidden: true}
  ]);
  const defAfter = A.clone(defBefore);
  defAfter.symbol.pins = [{number: "1", name: "IN", x: -10.16, y: 0, electrical: 0}, {number: "2", name: "GND", x: 0, y: 10.16, electrical: 7, hidden: true}];
  const project = A.project("LibUpdate", [defBefore]), doc = project.documents[0], u1 = A.instantiate(project, defBefore, [25.4, 25.4]);
  const p1 = pinOf(u1, defBefore, "1"), wGnd = impWire(pinOf(u1, defBefore, "2"), "GND"), wDrop = impWire(pinOf(u1, defBefore, "3"), "OLD_PWR");
  doc.items.push(u1, mkWire([p1[0] - 5.08, p1[1]], p1, "SIG"), wGnd, wDrop);
  project.library[0] = defAfter;
  assert.equal(Lib.updateParts(project, defAfter, {oldDef: defBefore}).rewired, 1);
  assert.ok(A.same(wGnd.points[0], pinOf(u1, defAfter, "2")) && !doc.items.includes(wDrop));
  A.validate(project);
}

// 21. pin-swap.js: reverse ECO pinSwap moves exclusive implicitNet wires intact and protects shared ones.
{
  const swapDef = makeDef("def-pinswap", [
    {number: "1", name: "P1", x: -7.62, y: -2.54, electrical: 4, swapGroup: "IO"},
    {number: "2", name: "P2", x: -7.62, y: 2.54, electrical: 4, swapGroup: "IO"}
  ], {footprint: {shapes: [], pads: [{number: "1", x: -2, y: 0, w: 1, h: 1, layer: "Top"}, {number: "2", x: 2, y: 0, w: 1, h: 1, layer: "Top"}]}});
  const p = A.project("PinSwapImplicit", [swapDef]), [sch, pcb] = p.documents;
  pcb.outline = [[0, 0], [40, 0], [40, 40], [0, 40]];
  const u1 = A.instantiate(p, swapDef, [25.4, 25.4]), [pin1, pin2] = A.pins(u1, swapDef, "schematic").map(q => q.at);
  const w1 = impWire(pin1, "NET_A"), w2 = impWire(pin2, "NET_B");
  sch.items.push(u1, w1, w2);
  ECO.update(p, {direction: "pcb", board: pcb.id});
  const bp = pcb.items.find(i => i.kind === "part" && i.ref === u1.ref), defs = new Map(p.library.map(d => [d.id, d]));
  assert.deepEqual([bp.pinNets["1"], bp.pinNets["2"]], ["NET_A", "NET_B"]);
  PinSwap.applyBoard(pcb, defs, PinSwap.planPin(pcb, defs, bp.id, "1", "2"));
  const back = PinSwap.backAnnotate(p, pcb);
  assert.deepEqual([back.applied, back.failed], [1, 0]);
  const a1 = sch.items.find(i => i.id === w1.id), a2 = sch.items.find(i => i.id === w2.id);
  assert.ok(A.isImplicitWire(a1) && A.isImplicitWire(a2) && A.same(a1.points[0], pin2) && A.same(a2.points[0], pin1));
  assert.deepEqual([netMap(sch, defs).byPin.get(u1.id + "/1"), netMap(sch, defs).byPin.get(u1.id + "/2")], ["NET_B", "NET_A"]);

  addStatR(p, sch, defs, pin1);
  PinSwap.rewire(sch, u1, pin1, pin2, defs);
  const sharedAfter = sch.items.find(i => i.id === w2.id);
  assert.ok(A.isImplicitWire(sharedAfter) && A.same(sharedAfter.points[0], pin1));
  A.validate(p);
}

// 22. Cleanups: selection-clipboard summary, pcb-list rows, model.js validate() on implicitNet.
{
  const {project, doc, defs, part, wEp, w7, wIn} = makeFixture();
  assert.match(SC.encode(ES.capture(doc, defs, new Set([part.id]), false), "tok-1").summary, /· 1 object · U1/);
  assert.deepEqual(PL.rows(doc, defs, {kinds: ["wire"]}).map(r => r.id), [wIn.id]);
  for (const bad of ["true", 1, null, {}]) {
    const q = A.clone(project); q.documents[0].items.find(i => i.id === wEp.id).implicitNet = bad;
    assert.throws(() => A.validate(q));
  }
  const okProj = A.clone(project); okProj.documents[0].items.find(i => i.id === w7.id).implicitNet = false;
  A.validate(okProj);
}

// 23. Real WaffleUndoStore with ATRIUM_UNDO_VERIFY = "throw" across move, mirror, drag, delete + undo/redo.
{
  const prevVerify = globalThis.ATRIUM_UNDO_VERIFY;
  globalThis.ATRIUM_UNDO_VERIFY = "throw";
  try {
    const {project, doc, defs, def, part, wEp, w7, pinAt, netOf} = makeFixture();
    const initial = A.clone(project), history = [], future = [];
    const commit = (fn, items) => { const b = U.mark(project), h = fn(); J.record(project, items === null ? undefined : {doc, items: h || items}); U.checkpoint(history, future, b); };
    const jump = d => assert.ok(U.jump(history, future, U.mark(project), d));

    commit(() => A.transformPart(doc, part, def, {x: part.x + 5.08, y: part.y}, undefined, {defs}));
    const afterMove = A.clone(doc.items); assert.ok(A.same(wEp.points[0], pinAt("EP")));
    commit(() => { const t = new Set(); SP.transformItems(doc, defs, new Set([part.id]), "x", undefined, t); return [...t]; });
    const afterMirror = A.clone(doc.items); assert.ok(A.same(wEp.points[0], pinAt("EP")));
    commit(() => { const drag = ES.translation(doc, defs, [part]); drag.apply(2.54, -2.54); drag.finish(); return drag.affected; });
    const afterDrag = A.clone(doc.items); assert.ok(A.same(wEp.points[0], pinAt("EP")));
    commit(() => { const drop = new Set([part.id, ...A.implicitPinWires(doc, defs, [part], {selected: new Set([part.id])}).map(w => w.id)]); doc.items = doc.items.filter(i => !drop.has(i.id)); }, null);
    assert.ok(!doc.items.some(i => i.id === part.id || i.id === wEp.id || i.id === w7.id));

    for (const snap of [afterDrag, afterMirror, afterMove, initial.documents[0].items]) { jump(-1); assert.deepEqual(doc.items, snap); }
    for (const snap of [afterMove, afterMirror, afterDrag]) { jump(1); assert.deepEqual(doc.items, snap); }
    jump(1);
    assert.ok(!doc.items.some(i => i.id === part.id || i.id === wEp.id));
    assert.equal(U.stats().mismatch, 0);
    assert.equal(netOf(part, "EP"), undefined);
  } finally { globalThis.ATRIUM_UNDO_VERIFY = prevVerify; }
}

// 24. atrium-api move/transform/copyOnWrite; shared cut+paste; multi-part drag; 2-arm T-junction; non-implicit zero-length wire.
{
  const {project, doc, def, part, wEp, w7, pinAt} = makeFixture(), origEp = pinAt("EP").slice();
  const draft = {...project, documents: project.documents.map(d => ({...d, items: d.items.slice()}))};
  WaffleAPI.applyOps(draft, [{op: "move", id: part.id, dx: 5.08, dy: 2.54}], doc.id, true);
  const cowDoc = draft.documents[0], cowPart = cowDoc.items.find(i => i.id === part.id), cowEp = cowDoc.items.find(i => i.id === wEp.id);
  assert.ok(A.same(wEp.points[0], origEp) && cowEp !== wEp && A.same(cowEp.points[0], pinOf(cowPart, def, "EP")));
  WaffleAPI.applyOps(project, [{op: "move", id: part.id, dx: 2.54, dy: 0}, {op: "transform", id: part.id, set: {angle: 90}}], doc.id);
  assert.ok(part.angle === 90 && A.same(wEp.points[0], pinAt("EP")) && A.same(w7.points[0], pinAt("7")));
  A.validate(project);

  const fS = makeFixture(), rStat = addStatR(fS.project, fS.doc, fS.defs, fS.pinAt("EP"));
  const cutClip = ES.capture(fS.doc, fS.defs, new Set([fS.part.id]), true);
  const drop = new Set([fS.part.id, ...A.implicitPinWires(fS.doc, fS.defs, [fS.part], {selected: new Set([fS.part.id])}).map(w => w.id)]);
  fS.doc.items = fS.doc.items.filter(i => !drop.has(i.id));
  assert.ok(fS.doc.items.includes(fS.wEp) && !fS.doc.items.includes(fS.w7));
  const pastedId = ES.prepare(fS.project, fS.doc, cutClip, fS.defs).commit([fS.part.x + 30.48, fS.part.y])[0];
  const pasted = fS.doc.items.find(i => i.id === pastedId);
  assert.deepEqual([fS.netOf(rStat, "1"), fS.netOf(pasted, "EP"), fS.netOf(pasted, "7")], ["GND", "GND", "GND"]);
  A.validate(fS.project);

  const fM = makeFixture(), u2 = A.instantiate(fM.project, fM.def, [fM.part.x + 25.4, fM.part.y]), wU2 = impWire(pinOf(u2, fM.def, "EP"), "GND");
  fM.doc.items.push(u2, wU2);
  const mDrag = ES.translation(fM.doc, fM.defs, [fM.part, u2]); mDrag.apply(5.08, 2.54); mDrag.finish();
  assert.ok(A.same(fM.wEp.points[0], fM.pinAt("EP")) && A.same(wU2.points[0], pinOf(u2, fM.def, "EP")));
  A.validate(fM.project);

  const fT = makeFixture(), epT = fT.pinAt("EP"), tWire = mkWire([epT[0] - 5.08, epT[1]], [epT[0] + 5.08, epT[1]]);
  fT.doc.items.push(tWire);
  const tDrag = ES.translation(fT.doc, fT.defs, [fT.part]); tDrag.apply(0, 5.08); tDrag.finish();
  assert.ok(A.same(fT.wEp.points[0], epT) && fT.netOf(fT.part, "EP") === "GND" && netMap(fT.doc, fT.defs).byWire.get(tWire.id) === "GND");
  A.validate(fT.project);

  const fN = makeFixture(), epN = fN.pinAt("EP"), zNonImp = mkWire(epN, epN, "STATIC");
  fN.doc.items.push(zNonImp);
  assert.deepEqual(A.implicitPinWires(fN.doc, fN.defs, [fN.part]), [fN.w7]);
  A.transformPart(fN.doc, fN.part, fN.def, {x: fN.part.x + 2.54}, [zNonImp, fN.wEp], {defs: fN.defs});
  assert.ok(A.same(zNonImp.points[0], epN) && zNonImp.points.length === 2 && A.same(fN.wEp.points[0], epN));
  A.validate(fN.project);
}

// 25. Design Query (WaffleQuery) & MCP deleteItems({where: "wire"}) exclude implicitNet wires.
{
  const {project, doc, defs, part, wEp, w7, wIn} = makeFixture();
  assert.deepEqual(Q.run(project, doc, "wire").ids, [wIn.id]);
  assert.deepEqual(Q.run(project, doc, "IsWire").ids, [wIn.id]);
  const gnd = Q.run(project, doc, "InNet('GND')");
  assert.ok(!gnd.ids.includes(wEp.id) && !gnd.ids.includes(w7.id) && gnd.subs.some(s => s.ownerId === part.id && s.pin === "EP"));
  assert.deepEqual(SA.deleteItems(project, {document: doc.id, where: "wire"}).removed.map(r => r.id), [wIn.id]);
  assert.ok(doc.items.includes(wEp) && doc.items.includes(w7) && netMap(doc, defs).byPin.get(part.id + "/EP") === "GND");
  A.validate(project);
}

// 26. pin-swap.js rewire(): implicit pin + netlabel, + 2 outgoing wires, and non-implicit zero-length guard.
{
  const swapDef = makeDef("def-pinswap-r2", [
    {number: "1", name: "P1", x: -7.62, y: -2.54, electrical: 4, swapGroup: "IO"},
    {number: "2", name: "P2", x: -7.62, y: 2.54, electrical: 4, swapGroup: "IO"}
  ]);
  const p = A.project("PinSwapR2", [swapDef]), sch = p.documents[0], defs = new Map([[swapDef.id, swapDef]]);
  const u1 = A.instantiate(p, swapDef, [25.4, 25.4]), [pin1, pin2] = A.pins(u1, swapDef, "schematic").map(q => q.at);
  const wImp1 = impWire(pin1, "NET_A"), nl1 = mkNl(pin1, "NET_A"), wImp2 = impWire(pin2, "NET_B");
  sch.items.push(u1, wImp1, nl1, wImp2, mkWire(pin2, [pin2[0] - 5.08, pin2[1]]), mkWire(pin2, [pin2[0], pin2[1] + 5.08]));
  PinSwap.rewire(sch, u1, pin1, pin2, defs);
  const byId = id => sch.items.find(i => i.id === id);
  const afterImp1 = byId(wImp1.id), afterNl1 = byId(nl1.id), afterImp2 = byId(wImp2.id);
  assert.ok(A.isImplicitWire(afterImp1) && A.same(afterImp1.points[0], pin2) && A.same([afterNl1.x, afterNl1.y], pin2));
  assert.ok(A.isImplicitWire(afterImp2) && A.same(afterImp2.points[0], pin1));
  A.validate(p);

  const p2 = A.project("PinSwapZero", [swapDef]), sch2 = p2.documents[0], defs2 = new Map([[swapDef.id, swapDef]]);
  const u2 = A.instantiate(p2, swapDef, [25.4, 25.4]), [q1, q2] = A.pins(u2, swapDef, "schematic").map(q => q.at);
  const wImp = impWire(q1, "NET_A"), wZero = mkWire(q1, q1, "STATIC");
  sch2.items.push(u2, wImp, wZero);
  PinSwap.rewire(sch2, u2, q1, q2, defs2);
  assert.ok(A.same(sch2.items.find(i => i.id === wImp.id).points[0], q1));
  assert.ok(A.same(sch2.items.find(i => i.id === wZero.id).points[0], q1));
  A.validate(p2);
}

// 27. generic-parts.js: removedGates keeps shared implicit wire; sameNets rollback labels split stacked pins.
{
  const dualDef = makeDef("gp-r2-dual", [
    {number: "1", name: "IN1", x: -5.08, y: 0, part: 1, electrical: 0}, {number: "4", name: "GND", x: 5.08, y: 0, part: 1, electrical: 7, hidden: true},
    {number: "2", name: "IN2", x: -5.08, y: 0, part: 2, electrical: 0}, {number: "8", name: "GND2", x: -5.08, y: 0, part: 2, electrical: 7, hidden: true}
  ], {r: 2.54, parts: 2});
  const singleMovedDef = makeDef("gp-r2-single", [
    {number: "1", name: "IN1", x: -5.08, y: 0, electrical: 0}, {number: "4", name: "GND", x: 5.08, y: 5.08, electrical: 7, hidden: true}
  ], {r: 2.54, parts: 1});
  const pG = A.project("GPRemovedGateShared", [dualDef]), dG = pG.documents[0];
  const gA = Object.assign(A.instantiate(pG, dualDef, [10.16, 10.16]), {unit: 1, ref: "U1"});
  const gB = Object.assign(A.instantiate(pG, dualDef, [20.32, 10.16]), {unit: 2, ref: "U1"});
  const sharedAt = pinOf(gA, dualDef, "4"), wShared = impWire(sharedAt, "GND");
  assert.ok(A.same(pinOf(gB, dualDef, "8"), sharedAt));
  dG.items.push(gA, gB, wShared);
  GP.retarget(pG, gA, singleMovedDef);
  assert.ok(!dG.items.includes(gB) && dG.items.includes(wShared) && A.same(wShared.points[0], pinOf(gA, singleMovedDef, "4")));
  assert.equal(netMap(dG, new Map(pG.library.map(d => [d.id, d]))).byPin.get(gA.id + "/4"), "GND");
  A.validate(pG);

  const splitOld = makeDef("gp-split-old", [
    {number: "1", name: "A", x: -7.62, y: 0, electrical: 0, orientation: "left"}, {number: "2", name: "B", x: 7.62, y: 0, electrical: 0, orientation: "right"},
    {number: "7", name: "GND@1", x: 0, y: 7.62, electrical: 7, orientation: "down"}, {number: "B1", name: "GND@2", x: 0, y: 7.62, electrical: 7, orientation: "down"}
  ]);
  const splitNew = makeDef("gp-split-new", [
    {number: "1", name: "A", x: 7.62, y: 2.54, electrical: 0, orientation: "right"}, {number: "2", name: "B", x: -7.62, y: 2.54, electrical: 0, orientation: "left"},
    {number: "7", name: "GND@1", x: -2.54, y: 12.7, electrical: 7, orientation: "down"}, {number: "B1", name: "GND@2", x: 2.54, y: 12.7, electrical: 7, orientation: "down"}
  ]);
  const pS = A.project("GPSplitStacked", [splitOld]), dS = pS.documents[0], uS = A.instantiate(pS, splitOld, [25.4, 25.4]);
  const sp1 = pinOf(uS, splitOld, "1"), sp2 = pinOf(uS, splitOld, "2"), sp7 = pinOf(uS, splitOld, "7");
  dS.items.push(uS, mkWire([sp1[0] - 5.08, sp1[1]], sp1, "SIG_A"), mkWire(sp2, [sp2[0] + 5.08, sp2[1]], "SIG_B"), impWire(sp7, "GND"));
  assert.ok(GP.retarget(pS, uS, splitNew).labelled > 0);
  const sConn = netMap(dS, new Map(pS.library.map(d => [d.id, d])));
  assert.deepEqual([sConn.byPin.get(uS.id + "/7"), sConn.byPin.get(uS.id + "/B1")], ["GND", "GND"]);
  A.validate(pS);
}

// 28. schematicAttachments & implicitExclusive reject stationary non-implicit zero-length wires for all maxArms.
{
  const {project, doc, defs, part, wEp, pinAt, netOf} = makeFixture();
  const ep = pinAt("EP"), zStat = mkWire(ep, ep, "STATIC"); doc.items.push(zStat);
  assert.equal(A.implicitExclusive(doc, defs, ep, new Set([part.id]), null, 1), false);
  assert.equal(A.implicitExclusive(doc, defs, ep, new Set([part.id]), null, 0), false);
  const drag = ES.translation(doc, defs, [part]); drag.apply(5.08, 0); drag.finish();
  assert.ok(A.same(wEp.points[0], ep) && A.same(zStat.points[0], ep) && netOf(part, "EP"));
  A.validate(project);
}

// 29. Multi-part smart-guides.applyPlan(): pin overlap, shared pin different/same deltas.
{
  const symDef = TWO_PIN_DEF("def-guides-pair");
  {
    const project = A.project("GuidesOverlap", [symDef]), doc = project.documents[0], defs = new Map([[symDef.id, symDef]]);
    const u1 = A.instantiate(project, symDef, [0, 0]), u2 = A.instantiate(project, symDef, [15.24, 0]);
    const wA = impWire([5.08, 0], "VCC_A"), wB = impWire([20.32, 0], "VCC_B");
    doc.items.push(u1, u2, wA, wB);
    G.applyPlan(doc, defs, {moves: [{id: u1.id, dx: 15.24, dy: 0}, {id: u2.id, dx: 15.24, dy: 0}]});
    assert.ok(A.same(wA.points[0], A.pins(u1, symDef, "schematic")[1].at) && A.same(wB.points[0], A.pins(u2, symDef, "schematic")[1].at));
    const c = netMap(doc, defs);
    assert.deepEqual([c.byPin.get(u1.id + "/2"), c.byPin.get(u2.id + "/2"), c.byPin.get(u1.id + "/1"), c.byPin.get(u2.id + "/1")], ["VCC_A", "VCC_B", undefined, undefined]);
    A.validate(project);
  }
  const sharedCase = (name, wireItem, dx1, dx2, expectedNet, expectNoSpur) => {
    const project = A.project(name, [symDef]), doc = project.documents[0], defs = new Map([[symDef.id, symDef]]);
    const u1 = A.instantiate(project, symDef, [0, 0]), u2 = Object.assign(A.instantiate(project, symDef, [10.16, 0]), {mirror: true});
    doc.items.push(u1, u2, wireItem);
    const before = doc.items.length;
    G.applyPlan(doc, defs, {moves: [{id: u1.id, dx: dx1, dy: 0}, {id: u2.id, dx: dx2, dy: 0}]});
    if (expectNoSpur) { assert.equal(doc.items.length, before); assert.ok(A.same(wireItem.points[0], [10.16, 0])); }
    const c = netMap(doc, defs);
    assert.deepEqual([c.byPin.get(u1.id + "/2"), c.byPin.get(u2.id + "/2")], [expectedNet, expectedNet]);
    A.validate(project);
  };
  sharedCase("GuidesSharedImplicitDiff", impWire([5.08, 0], "GND"), -5.08, 5.08, "GND", false);
  sharedCase("GuidesSharedWireDiff", mkWire([5.08, 0], [5.08, 7.62], "SIG"), -5.08, 5.08, "SIG", false);
  sharedCase("GuidesSharedSameDelta", impWire([5.08, 0], "GND"), 5.08, 5.08, "GND", true);
}

// 30. Multi-part transformItems() carries netlabels cleanly across swapping pins.
{
  const symDef = TWO_PIN_DEF("def-mirror-tags", "OUT", {electrical: 2});
  for (const withImplicit of [false, true]) {
    const project = A.project("MirrorTags", [symDef]), doc = project.documents[0], defs = new Map([[symDef.id, symDef]]);
    const u1 = A.instantiate(project, symDef, [0, 0]), u2 = A.instantiate(project, symDef, [20.32, 0]);
    doc.items.push(u1, u2, mkNl([5.08, 0], "SIG_A"), mkNl([25.4, 0], "SIG_B"), ...(withImplicit ? [impWire([5.08, 0], "SIG_A"), impWire([25.4, 0], "SIG_B")] : []));
    SP.transformItems(doc, defs, new Set([u1.id, u2.id]), "x", [10.16, 0]);
    const c = netMap(doc, defs);
    assert.deepEqual([c.byPin.get(u1.id + "/2"), c.byPin.get(u2.id + "/2"), c.byPin.get(u1.id + "/1"), c.byPin.get(u2.id + "/1")], ["SIG_A", "SIG_B", undefined, undefined]);
    A.validate(project);
  }
}

// 31. CrossProbe, PaletteActions, CommandsHeadless duplicate, SchSimilar, Prefs autoJunctions, and DynamicSymbol settle.
{
  const {project, doc, defs, part, wEp, w7, wIn, pinAt} = makeFixture(), ep = pinAt("EP");
  const gndObjs = XP.netObjects(doc, defs, "GND");
  assert.ok(!gndObjs.ids.includes(wEp.id) && !gndObjs.ids.includes(w7.id) && gndObjs.box);
  const gndCompiled = WaffleHierarchy.compile(project).nets.find(n => n.name === "GND");
  assert.ok(gndCompiled);
  for (const instMap of XP.compiledNetMembers(gndCompiled).values()) for (const m of instMap.values()) assert.ok(!m.ids.has(wEp.id) && !m.ids.has(w7.id));

  const mockHost = v => ({project: () => project, doc: () => doc, defs: () => defs, view: () => v, hitAt: () => null, snapAt: p => p, highlight: () => ""});
  assert.equal(PA.context(mockHost(makeView(doc, defs)), {kind: "schematic", point: ep}).dangling, false);
  const hidDef = makeDef("def-pal-hidden", [{number: "1", name: "VDD", x: 5.08, y: 0, electrical: 7, hidden: true}], {r: 2.54});
  project.library.push(hidDef); defs.set(hidDef.id, hidDef);
  const hidPart = A.instantiate(project, hidDef, [100, 100]), hidPin = A.pins(hidPart, hidDef, "schematic")[0].at;
  doc.items.push(hidPart, impWire(hidPin, "VDD"), mkWire([80, 80], [90, 80]), impWire([90, 80], "GND"));
  const h2 = mockHost(makeView(doc, defs));
  assert.deepEqual([PA.context(h2, {kind: "schematic", point: hidPin}).dangling, PA.context(h2, {kind: "schematic", point: [90, 80]}).dangling], [false, true]);
  doc.items.splice(doc.items.length - 4, 4);

  const dupRes = CH.run(project, "duplicate", {document_id: doc.id, ids: [part.id], dx: 30.48, dy: 0});
  assert.deepEqual([dupRes.added, dupRes.items.length], [1, 1]);
  assert.equal(netMap(doc, defs).byPin.get(dupRes.items[0].id + "/EP"), "GND");
  assert.deepEqual(SS.find(project, doc, defs, wIn, {net: "any"}).map(h => h.id), [wIn.id]);

  const crossWire = mkWire([ep[0] - 5.08, ep[1]], [ep[0] + 5.08, ep[1]]), prevAuto = Prefs.get("schematic.autoJunctions");
  doc.items.push(crossWire); Prefs.set("schematic.autoJunctions", true);
  try { assert.equal(Prefs.junctions(doc, crossWire).length, 0); }
  finally { Prefs.set("schematic.autoJunctions", prevAuto); doc.items.pop(); }

  const pDyn = A.project("DynImplicit", []), dDyn = pDyn.documents[0], {def: dynDef, part: dynPart} = DS.place(pDyn, dDyn, [25.4, 25.4]);
  const pinsBefore = dynDef.dynamic.pins.length;
  dDyn.items.push(impWire(A.world([dynDef.dynamic.body[0], 0], dynPart), "GND"));
  assert.deepEqual([DS.settle(pDyn, dDyn), dynDef.dynamic.pins.length], [0, pinsBefore]);
  A.validate(project);
}

console.log("PASS implicit power join wires follow part move, rotate, mirror, drag, swap, copy/paste and delete cleanly");
