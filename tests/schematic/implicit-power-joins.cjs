"use strict";
// Regression tests for issue #280: zero-length implicitNet power join wires
// must move, rotate, mirror, swap, copy/paste, undo and delete with the part
// they belong to without stealing wires shared with stationary contacts.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of [
  "model", "connectivity", "parts", "sch-objects", "hierarchy", "spatial", "placement",
  "undo-store", "pcb-appearance", "sch-appearance", "canvas", "nav-common", "crossprobe",
  "paste-plan", "edit-selection", "paste-special", "selection-clipboard",
  "sch-place", "wire-edit", "sch-author", "sch-similar", "dynamic-symbol", "prefs",
  "smart-guides", "pcb-list", "query", "palette-actions", "legacy-command-contract", "commands-headless",
  "component-swap", "footprint-wizard", "library-panel", "generic-parts",
  "rules", "pcb-edit", "eco", "pin-swap",
  "atrium-api"
]) require(appFile(name + ".js"));

const A = Waffle;
const U = WaffleUndoStore;
const ES = WaffleEditSelection;
const PS = WafflePasteSpecial;
const SC = WaffleSelectionClipboard;
const SP = WaffleSchPlace;
const WE = WaffleWireEdit;
const SA = WaffleSchAuthor;
const SS = WaffleSchSimilar;
const DS = WaffleDynamicSymbol;
const Prefs = WafflePrefs;
const G = WaffleGuides;
const PL = WafflePCBList;
const Q = WaffleQuery;
const XP = WaffleCrossProbe;
const PA = WafflePaletteActions;
const CH = WaffleCommandsHeadless;
const SW = WaffleSwap;
const Lib = WaffleLibrary;
const GP = WaffleGenericParts;
const ECO = WaffleECO;
const PinSwap = WafflePinSwap;

function makeSensorDef() {
  // Mirrors the EAGLE census U1 layout: visible signal pin, single hidden/unwired
  // power pin EP on GND, and two stacked power pins 7 and B1 at the same point on GND.
  return {
    id: "def-sensor",
    name: "Sensor",
    prefix: "U",
    value: "SENSOR",
    symbol: {
      shapes: [{kind: "path", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true}],
      pins: [
        {number: "1", name: "IN", x: -7.62, y: 0, electrical: 0},
        {number: "2", name: "OUT", x: 7.62, y: 0, electrical: 2},
        {number: "EP", name: "GND@1", x: -2.54, y: 7.62, electrical: 7},
        {number: "7", name: "GND@2", x: 2.54, y: 7.62, electrical: 7},
        {number: "B1", name: "GND@2", x: 2.54, y: 7.62, electrical: 7}
      ]
    }
  };
}

function makeFixture() {
  const def = makeSensorDef();
  const project = A.project("ImplicitPower", [def]);
  const doc = project.documents[0];
  const defs = new Map([[def.id, def]]);
  const part = A.instantiate(project, def, [25.4, 25.4]);
  const pinAt = n => A.pins(part, def, "schematic").find(p => p.number === String(n)).at;
  const ep = pinAt("EP"), p7 = pinAt("7"), p1 = pinAt("1");
  const wEp = {id: A.id(), kind: "wire", points: [ep.slice(), ep.slice()], net: "GND", implicitNet: true};
  const w7 = {id: A.id(), kind: "wire", points: [p7.slice(), p7.slice()], net: "GND", implicitNet: true};
  const wIn = {id: A.id(), kind: "wire", points: [[p1[0] - 5.08, p1[1]], p1.slice()], net: "SIG_IN"};
  doc.items.push(part, wEp, w7, wIn);
  const netOf = (item, pin) => A.connectivity(doc, defs).byPin.get(item.id + "/" + pin);
  const implicitWires = () => doc.items.filter(i => A.isImplicitWire(i));
  return {project, doc, defs, def, part, wEp, w7, wIn, pinAt, netOf, implicitWires};
}

// 1. transformPart translation: EAGLE-style stacked + single implicit GND pins follow the part.
{
  const {project, doc, defs, def, part, wEp, w7, pinAt, netOf, implicitWires} = makeFixture();
  const oldEp = pinAt("EP").slice(), old7 = pinAt("7").slice();
  const snapshot = A.clone(doc.items);
  assert.deepEqual([netOf(part, "EP"), netOf(part, "7"), netOf(part, "B1")], ["GND", "GND", "GND"]);

  const moved = A.transformPart(doc, part, def, {x: part.x + 2.54, y: part.y + 5.08}, undefined, {defs});
  assert.ok(moved.includes(wEp) && moved.includes(w7), "transformPart reports moved implicit wires for undo/view hints");
  assert.deepEqual([netOf(part, "EP"), netOf(part, "7"), netOf(part, "B1")], ["GND", "GND", "GND"]);
  assert.equal(netOf(part, "1"), "SIG_IN");
  assert.ok(A.same(wEp.points[0], pinAt("EP")) && A.same(wEp.points[1], pinAt("EP")));
  assert.ok(A.same(w7.points[0], pinAt("7")) && A.same(w7.points[1], pinAt("7")));
  // Confirm no stranded GND wire remains at the old positions.
  assert.ok(!implicitWires().some(w => A.same(w.points[0], oldEp) || A.same(w.points[0], old7)));
  // Dropping another part at the old coordinates must NOT short it to GND.
  const probe = A.instantiate(project, def, [25.4, 25.4]);
  doc.items.push(probe);
  assert.equal(netOf(probe, "EP"), undefined, "old position has no stranded implicit net");
  doc.items.pop();
  A.validate(project);

  // Move back restores original geometry.
  A.transformPart(doc, part, def, {x: 25.4, y: 25.4}, undefined, {defs});
  assert.deepEqual(doc.items, snapshot);
}

// 2. Rotation (including 180° where symmetric pins swap places: signal pin must not hit an old implicit wire).
{
  const symDef = {
    id: "def-sym",
    name: "Sym",
    prefix: "U",
    value: "SYM",
    symbol: {
      shapes: [{kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true}],
      pins: [
        {number: "1", name: "IN", x: -5.08, y: 0, electrical: 0},
        {number: "2", name: "VCC", x: 5.08, y: 0, electrical: 7, hidden: true}
      ]
    }
  };
  const project = A.project("RotateImplicit", [symDef]);
  const doc = project.documents[0], defs = new Map([[symDef.id, symDef]]);
  const part = A.instantiate(project, symDef, [0, 0]);
  const [p1, p2] = A.pins(part, symDef, "schematic").map(p => p.at);
  const wIn = {id: A.id(), kind: "wire", points: [[p1[0] - 5.08, p1[1]], p1.slice()], net: "IN"};
  const wVcc = {id: A.id(), kind: "wire", points: [p2.slice(), p2.slice()], net: "VCC", implicitNet: true};
  doc.items.push(part, wIn, wVcc);
  for (const angle of [90, 180, 270, 0]) {
    const moved = A.transformPart(doc, part, symDef, {angle}, undefined, {defs});
    assert.ok(moved.includes(wVcc), `rotate ${angle}° reports implicit wire`);
    const c = A.connectivity(doc, defs);
    assert.equal(c.byPin.get(part.id + "/1"), "IN", `pin 1 stays on IN at ${angle}°`);
    assert.equal(c.byPin.get(part.id + "/2"), "VCC", `pin 2 stays on VCC at ${angle}°`);
    assert.ok(c.nets.every(n => !n.conflict), `no net conflict at ${angle}°`);
    assert.ok(A.same(wVcc.points[0], A.pins(part, symDef, "schematic")[1].at));
  }
  A.validate(project);
}

// 3. Mirror X and Y via WaffleSchPlace.mirrorItems, plus ensuring an unrelated stationary part's
//    zero-length implicit wire on the same sheet is NOT collapsed to 1 point.
{
  const {project, doc, defs, def, part, wEp, w7, pinAt, netOf} = makeFixture();
  const other = A.instantiate(project, def, [80, 25.4]);
  const oEp = A.pins(other, def, "schematic").find(p => p.number === "EP").at;
  const wOther = {id: A.id(), kind: "wire", points: [oEp.slice(), oEp.slice()], net: "GND", implicitNet: true};
  doc.items.push(other, wOther);

  const touchedX = new Set();
  SP.mirrorItems(doc, defs, new Set([part.id]), "x", undefined, touchedX);
  assert.ok(touchedX.has(wEp) && touchedX.has(w7), "mirror X reports moved implicit wires");
  assert.deepEqual([netOf(part, "EP"), netOf(part, "7"), netOf(part, "B1"), netOf(part, "1")], ["GND", "GND", "GND", "SIG_IN"]);
  assert.ok(A.same(wEp.points[0], pinAt("EP")) && A.same(w7.points[0], pinAt("7")));
  assert.equal(wOther.points.length, 2, "stationary part's zero-length wire retains both points");
  assert.equal(netOf(other, "EP"), "GND", "stationary part keeps its implicit net");
  A.validate(project);

  const touchedY = new Set();
  SP.mirrorItems(doc, defs, new Set([part.id]), "y", undefined, touchedY);
  assert.ok(touchedY.has(wEp) && touchedY.has(w7), "mirror Y reports moved implicit wires");
  assert.deepEqual([netOf(part, "EP"), netOf(part, "7"), netOf(part, "B1"), netOf(part, "1")], ["GND", "GND", "GND", "SIG_IN"]);
  assert.ok(A.same(wEp.points[0], pinAt("EP")) && A.same(w7.points[0], pinAt("7")));
  assert.equal(wOther.points.length, 2);
  A.validate(project);
}

// 4. Live drag via WaffleEditSelection.translation (multi-frame + return to origin + multi-part drag).
{
  const {project, doc, defs, def, part, wEp, w7, pinAt, netOf} = makeFixture();
  const origEp = wEp.points, orig7 = w7.points;
  const drag = ES.translation(doc, defs, [part]);
  assert.ok(drag.affected.includes(wEp) && drag.affected.includes(w7));
  drag.apply(2.54, 0);
  assert.ok(A.same(wEp.points[0], pinAt("EP")) && A.same(w7.points[0], pinAt("7")));
  assert.deepEqual([netOf(part, "EP"), netOf(part, "7"), netOf(part, "B1")], ["GND", "GND", "GND"]);
  drag.apply(5.08, -2.54);
  assert.ok(A.same(wEp.points[0], pinAt("EP")) && A.same(w7.points[0], pinAt("7")));
  assert.deepEqual([netOf(part, "EP"), netOf(part, "7"), netOf(part, "B1")], ["GND", "GND", "GND"]);
  // Dragging back to delta (0, 0) restores exact original arrays.
  drag.apply(0, 0);
  assert.equal(wEp.points, origEp);
  assert.equal(w7.points, orig7);
  drag.finish();
  A.validate(project);

  // Dragging part + a single outgoing wire on the implicit pin moves both the wire end and the implicit wire.
  const ep = pinAt("EP");
  const capWire = {id: A.id(), kind: "wire", points: [ep.slice(), [ep[0], ep[1] + 5.08]]};
  doc.items.push(capWire);
  const drag2 = ES.translation(doc, defs, [part]);
  drag2.apply(2.54, 0);
  drag2.finish();
  assert.ok(A.same(wEp.points[0], pinAt("EP")), "implicit wire follows pin with single outgoing wire");
  assert.ok(A.same(capWire.points[0], pinAt("EP")), "single outgoing wire end follows pin");
  assert.equal(A.connectivity(doc, defs).byWire.get(capWire.id), "GND");
  A.validate(project);
}

// 5. Stationary-contact safety: when two parts share a pin coordinate (or a T-junction meets at the pin),
//    moving one part must NOT steal the implicit wire away from the stationary part/wires.
{
  const {project, doc, defs, def, part, wEp, pinAt, netOf} = makeFixture();
  // Place a second part whose pin 1 sits exactly on part's EP pin coordinate.
  const ep = pinAt("EP");
  const rDef = WaffleParts.catalogue.find(d => d.id === "std-r");
  project.library.push(rDef); defs.set(rDef.id, rDef);
  const r1 = A.instantiate(project, rDef, [ep[0] - rDef.symbol.pins[0].x, ep[1] - rDef.symbol.pins[0].y]);
  doc.items.push(r1);
  assert.ok(A.same(A.pins(r1, rDef, "schematic")[0].at, ep));
  assert.equal(netOf(r1, "1"), "GND");

  // Move `part` away: `wEp` stays at `ep` for stationary `r1`, and a branch spur connects `part` back to `ep`.
  A.transformPart(doc, part, def, {x: part.x + 5.08, y: part.y}, undefined, {defs});
  assert.ok(A.same(wEp.points[0], ep), "shared implicit wire stays with stationary part");
  assert.equal(netOf(r1, "1"), "GND", "stationary part keeps GND");
  assert.equal(netOf(part, "EP"), "GND", "moved part stays on GND via branch spur");
  A.validate(project);
}

// 6. Explicit-wires mode (Properties numeric-fields / AI service / smart-guides with detached copies)
//    moves exclusive implicit wires, refuses to steal shared ones, and preserves unrelated zero-length wires.
{
  const {project, doc, defs, def, part, wEp, w7, pinAt} = makeFixture();
  const rDef = WaffleParts.catalogue.find(d => d.id === "std-r");
  project.library.push(rDef); defs.set(rDef.id, rDef);
  const ep = pinAt("EP");
  // Make wEp shared with stationary R1, while w7 is exclusive to `part`.
  const r1 = A.instantiate(project, rDef, [ep[0] - rDef.symbol.pins[0].x, ep[1] - rDef.symbol.pins[0].y]);
  const unrelatedZero = {id: A.id(), kind: "wire", points: [[100, 100], [100, 100]], net: "OTHER", implicitNet: true};
  doc.items.push(r1, unrelatedZero);

  const copies = [wEp, w7, unrelatedZero].map(w => ({...w}));
  const changed = A.transformPart(doc, {...part}, def, {x: part.x + 2.54}, copies, {defs});
  const byId = new Map(changed.map(i => [i.id, i]));
  assert.ok(!byId.has(wEp.id), "shared implicit wire is not stolen in explicit-wires mode");
  assert.ok(byId.has(w7.id), "exclusive implicit wire moves in explicit-wires mode");
  assert.ok(A.same(byId.get(w7.id).points[0], [pinAt("7")[0] + 2.54, pinAt("7")[1]]));
  assert.equal(copies[2].points.length, 2, "unrelated zero-length wire is not collapsed to 1 point");

  // Also test smart-guides applyPlan (without wiresOf -> uses schematicAttachments with defs).
  const plan = G.alignToGrid(doc, defs, [part.id], 2.54);
  G.applyPlan(doc, defs, {moves: [{id: part.id, dx: 2.54, dy: 0}]});
  assert.ok(A.same(wEp.points[0], ep), "smart-guides keeps shared implicit wire on stationary part");
  assert.ok(A.same(w7.points[0], pinAt("7")), "smart-guides moves exclusive implicit wire");
  assert.ok(plan);
  A.validate(project);
}

// 7. Component swap carries implicitNet wires cleanly without turning them into elbows or 1-point arrays.
{
  const {project, doc, defs, def, part, wEp, w7, pinAt, netOf} = makeFixture();
  const u2 = A.instantiate(project, def, [60.96, 50.8]);
  const u2Ep = A.pins(u2, def, "schematic").find(p => p.number === "EP").at;
  const u2W = {id: A.id(), kind: "wire", points: [u2Ep.slice(), u2Ep.slice()], net: "GND", implicitNet: true};
  doc.items.push(u2, u2W);
  const plan = SW.planSwap(doc, defs, [part.id, u2.id], {anchor: "origin", wiring: "follow"});
  assert.ok(plan.ok, plan.message);
  assert.equal(plan.netsExchanged, false);
  SW.apply(project, plan);
  assert.ok(A.isImplicitWire(wEp) && A.isImplicitWire(w7) && A.isImplicitWire(u2W), "swapped implicit wires stay zero-length");
  assert.ok(A.same(wEp.points[0], pinAt("EP")));
  assert.ok(A.same(w7.points[0], pinAt("7")));
  assert.equal(netOf(part, "EP"), "GND");
  assert.equal(netOf(u2, "EP"), "GND");
  A.validate(project);
}

// 8. Copy / Paste / Duplicate and Cut / Paste carry implicitNet wires cleanly.
{
  const {project, doc, defs, def, part, netOf, implicitWires} = makeFixture();
  const clip = ES.capture(doc, defs, new Set([part.id]), false);
  assert.equal(clip.items.length, 3, "copy captures part + its 2 implicitNet wires");
  const plan = ES.prepare(project, doc, clip, defs);
  const selectedAfter = plan.commit([part.x + 30.48, part.y]);
  assert.equal(selectedAfter.length, 1, "paste selects only the pasted part, not invisible implicit wires");
  const copy = doc.items.find(i => i.id === selectedAfter[0]);
  assert.equal(copy.kind, "part");
  assert.deepEqual([netOf(copy, "EP"), netOf(copy, "7"), netOf(copy, "B1")], ["GND", "GND", "GND"]);
  assert.equal(implicitWires().length, 4);
  A.validate(project);

  // Cut + Paste when lone restores original IDs cleanly.
  const cutClip = ES.capture(doc, defs, new Set([copy.id]), true);
  const drop = new Set([copy.id]);
  for (const w of A.implicitPinWires(doc, defs, [copy], {selected: drop})) drop.add(w.id);
  doc.items = doc.items.filter(i => !drop.has(i.id));
  assert.equal(implicitWires().length, 2, "cut removes lone implicit wires of cut part");
  const restorePlan = ES.prepare(project, doc, cutClip, defs);
  const restoredIds = restorePlan.commit([part.x + 50.8, part.y]);
  assert.deepEqual(restoredIds, [copy.id], "cut + paste restores original part ID");
  assert.equal(implicitWires().length, 4);
  const restored = doc.items.find(i => i.id === copy.id);
  assert.deepEqual([netOf(restored, "EP"), netOf(restored, "7"), netOf(restored, "B1")], ["GND", "GND", "GND"]);
  A.validate(project);
}

// 9. Delete: lone implicitNet wires are removed; shared implicitNet wires stay for remaining parts/wires;
//    and atrium-api remove cleans up lone implicitNet wires too.
{
  const {project, doc, defs, def, part, wEp, w7, pinAt, netOf} = makeFixture();
  // Share wEp with a remaining wire; leave w7 lone on `part`.
  const ep = pinAt("EP");
  const stayWire = {id: A.id(), kind: "wire", points: [ep.slice(), [ep[0], ep[1] + 5.08]]};
  doc.items.push(stayWire);

  const lone = A.implicitPinWires(doc, defs, [part], {selected: new Set([part.id])});
  assert.deepEqual(lone, [w7], "only the lone implicit wire is slated for deletion; shared wEp stays");

  // Also test atrium-api remove via applyOps.
  const res = WaffleAPI.applyOps(project, [{op: "remove", id: part.id}], doc.id);
  assert.equal(res.removed, 1, "API removed count reports explicit op count");
  assert.ok(!doc.items.includes(part), "part deleted");
  assert.ok(!doc.items.includes(w7), "lone implicit wire deleted with part");
  assert.ok(doc.items.includes(wEp), "shared implicit wire preserved for remaining wire");
  assert.equal(A.connectivity(doc, defs).byWire.get(stayWire.id), "GND");
  A.validate(project);
}

// 10. Canvas hit-testing, marquee selection, snapping, and frameContents ignore invisible implicitNet wires.
{
  const hiddenDef = {
    id: "def-hidden-pwr",
    name: "HiddenPwr",
    prefix: "U",
    value: "HPWR",
    symbol: {
      shapes: [{kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true}],
      pins: [
        {number: "1", name: "IN", x: -5.08, y: 0, electrical: 0},
        {number: "2", name: "GND", x: 10.16, y: 10.16, electrical: 7, hidden: true}
      ]
    }
  };
  const project = A.project("CanvasImplicit", [hiddenDef]);
  const doc = project.documents[0], defs = new Map([[hiddenDef.id, hiddenDef]]);
  const part = A.instantiate(project, hiddenDef, [25.4, 25.4]);
  const gndPin = A.pins(part, hiddenDef, "schematic").find(p => p.number === "2").at;
  const wGnd = {id: A.id(), kind: "wire", points: [gndPin.slice(), gndPin.slice()], net: "GND", implicitNet: true};
  const frame = {id: A.id(), kind: "textframe", role: "frame", text: "Block", x: 10, y: 10, w: 40, h: 40};
  doc.items.push(part, wGnd, frame);

  const ctx = new Proxy({save() {}, restore() {}, measureText: t => ({width: String(t).length * 6})}, {get: (o, k) => o[k] ?? (() => {})});
  const view = WaffleCanvas.create({getContext: () => ctx, getBoundingClientRect: () => ({width: 800, height: 600})});
  view.fit(doc, defs);

  assert.equal(view.selectable(wGnd, doc, {}, defs), false, "implicitNet wire is not selectable");
  assert.equal(view.selectable(part, doc, {}, defs), true);
  assert.equal(view.hit(doc, defs, gndPin, {}), null, "hit() ignores invisible implicitNet wire");
  assert.deepEqual(view.hits(doc, defs, gndPin, {}), [], "hits() ignores invisible implicitNet wire");
  const probe = [gndPin[0] + 0.2, gndPin[1] + 0.2];
  const snapped = view.snapPoint(doc, defs, probe, {grid: false});
  assert.ok(A.same(snapped, probe), "snapPoint() does not snap to invisible implicitNet wire");
  const box = [0, 0, 60, 60];
  const inside = view.enclosed(doc, defs, box, {});
  assert.ok(inside.includes(part), "enclosed() includes visible part");
  assert.ok(!inside.includes(wGnd), "enclosed() excludes invisible implicitNet wire");

  const contents = WaffleSchObjects.frameContents(doc, frame, defs);
  assert.ok(contents.includes(part), "frameContents() includes visible part");
  assert.ok(!contents.includes(wGnd), "frameContents() excludes invisible implicitNet wire");
}

// 11. smart-guides: selection() ignores implicitNet wires and applyPlan() never double-moves them.
{
  const {project, doc, defs, def, part, wEp, w7, pinAt, netOf} = makeFixture();
  const u2 = A.instantiate(project, def, [60.96, 25.4]);
  doc.items.push(u2);
  // Including wEp in align/distribute IDs must neither distort bounds nor produce a move for wEp.
  const alignPlan = G.align(doc, defs, [part.id, wEp.id, u2.id], "top");
  assert.ok(!alignPlan.moves.some(m => m.id === wEp.id), "align() skips implicitNet wire");
  const gridPlan = G.alignToGrid(doc, defs, [part.id, wEp.id], 5.08);
  assert.ok(!gridPlan.moves.some(m => m.id === wEp.id), "alignToGrid() skips implicitNet wire");

  // Even if a plan explicitly lists both part and its implicitNet wire, applyPlan must not double-move wEp.
  const touched = new Set();
  G.applyPlan(doc, defs, {moves: [{id: part.id, dx: 2.54, dy: 0}, {id: wEp.id, dx: 2.54, dy: 0}, {id: w7.id, dx: 2.54, dy: 0}]}, null, touched);
  assert.ok(A.same(wEp.points[0], pinAt("EP")), "applyPlan moves wEp once with part (no double-move)");
  assert.ok(A.same(w7.points[0], pinAt("7")), "applyPlan moves w7 once with part (no double-move)");
  assert.ok(touched.has(wEp) && touched.has(w7));
  assert.deepEqual([netOf(part, "EP"), netOf(part, "7")], ["GND", "GND"]);
  A.validate(project);
}

// 12. Explicit-wires mode (transformPart) with 2+ outgoing wires, netlabel, mid-span crossing, and options.selected.
{
  const {project, doc, defs, def, part, wEp, pinAt, netOf} = makeFixture();
  const ep = pinAt("EP");
  // Two outgoing wires both ending on EP.
  const wOut1 = {id: A.id(), kind: "wire", points: [ep.slice(), [ep[0], ep[1] + 5.08]]};
  const wOut2 = {id: A.id(), kind: "wire", points: [ep.slice(), [ep[0] - 5.08, ep[1]]]};
  const nl = {id: A.id(), kind: "netlabel", text: "GND", x: ep[0], y: ep[1]};
  doc.items.push(wOut1, wOut2, nl);

  const moved = A.transformPart(doc, part, def, {x: part.x + 2.54, y: part.y}, [wEp, wOut1, wOut2, nl], {defs});
  assert.ok(moved.includes(wEp), "explicit-wires mode moves implicitNet wire when 2 outgoing wires + netlabel also move off the pin");
  assert.ok(A.same(wEp.points[0], pinAt("EP")));
  assert.ok(A.same([nl.x, nl.y], pinAt("EP")));
  assert.equal(netOf(part, "EP"), "GND");

  // Mid-span crossing wire at EP (wireArms === 2) must still block moving wEp.
  const ep2 = pinAt("EP");
  const wCross = {id: A.id(), kind: "wire", points: [[ep2[0] - 5.08, ep2[1]], [ep2[0] + 5.08, ep2[1]]]};
  doc.items.push(wCross);
  const moved2 = A.transformPart(doc, part, def, {x: part.x + 2.54, y: part.y}, [wEp, wOut1, wOut2, nl, wCross], {defs});
  assert.ok(!moved2.includes(wEp), "mid-span crossing wire (2 arms) blocks stealing implicitNet wire");
  assert.ok(A.same(wEp.points[0], ep2), "wEp stays at mid-span crossing");

  // options.selected excludes sibling moving objects from blocking w7.
  const fSel = makeFixture();
  const p7 = fSel.pinAt("7");
  const rDef = WaffleParts.catalogue.find(d => d.id === "std-r");
  fSel.project.library.push(rDef); fSel.defs.set(rDef.id, rDef);
  const sibling = A.instantiate(fSel.project, rDef, [p7[0] - rDef.symbol.pins[0].x, p7[1] - rDef.symbol.pins[0].y]);
  fSel.doc.items.push(sibling);
  const moved3 = A.transformPart(fSel.doc, fSel.part, fSel.def, {x: fSel.part.x + 2.54, y: fSel.part.y}, [fSel.w7], {defs: fSel.defs, selected: new Set([fSel.part.id, sibling.id])});
  assert.ok(moved3.includes(fSel.w7), "options.selected allows moving implicit wire shared only with sibling selected part");
  assert.ok(A.same(fSel.w7.points[0], fSel.pinAt("7")));
  A.validate(fSel.project);
  A.validate(project);
}

// 13. Multi-part mirrorItems: sequential transform must NOT strand implicit wires, double-move them, or short mirrored pins.
{
  const symDef = {
    id: "def-mirror-pair",
    name: "MirrorPair",
    prefix: "U",
    value: "MP",
    symbol: {
      shapes: [{kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true}],
      pins: [
        {number: "1", name: "IN", x: -5.08, y: 0, electrical: 0},
        {number: "2", name: "PWR", x: 5.08, y: 0, electrical: 7, hidden: true}
      ]
    }
  };
  const project = A.project("MirrorMulti", [symDef]);
  const doc = project.documents[0], defs = new Map([[symDef.id, symDef]]);
  const u1 = A.instantiate(project, symDef, [0, 0]);
  const u2 = A.instantiate(project, symDef, [20.32, 0]);
  const wA = {id: A.id(), kind: "wire", points: [[5.08, 0], [5.08, 0]], net: "VCC_A", implicitNet: true};
  const wB = {id: A.id(), kind: "wire", points: [[25.4, 0], [25.4, 0]], net: "VCC_B", implicitNet: true};
  doc.items.push(u1, u2, wA, wB);

  const touched = new Set();
  SP.mirrorItems(doc, defs, new Set([u1.id, u2.id]), "x", [10.16, 0], touched);
  assert.ok(touched.has(wA) && touched.has(wB), "multi-part mirror reports both moved implicit wires");
  const u1Pins = A.pins(u1, symDef, "schematic"), u2Pins = A.pins(u2, symDef, "schematic");
  assert.ok(A.same(wA.points[0], u1Pins[1].at), "wA follows U1/2 without being double-moved by U2");
  assert.ok(A.same(wB.points[0], u2Pins[1].at), "wB follows U2/2 without being blocked by moved U1");
  const conn = A.connectivity(doc, defs);
  assert.equal(conn.byPin.get(u1.id + "/1"), undefined, "U1/1 is not shorted to VCC_B");
  assert.equal(conn.byPin.get(u1.id + "/2"), "VCC_A", "U1/2 keeps VCC_A");
  assert.equal(conn.byPin.get(u2.id + "/1"), undefined, "U2/1 is not shorted to VCC_A");
  assert.equal(conn.byPin.get(u2.id + "/2"), "VCC_B", "U2/2 keeps VCC_B");
  A.validate(project);

  // Also test mirrorItems when two mirrored parts share an implicit wire at the same pin coordinate.
  const p2 = A.project("MirrorShared", [symDef]);
  const d2 = p2.documents[0], defs2 = new Map([[symDef.id, symDef]]);
  const a1 = A.instantiate(p2, symDef, [0, 0]);
  const a2 = A.instantiate(p2, symDef, [10.16, 0]);
  a2.mirror = true; // a2 pin 2 is also at [5.08, 0]
  const wShared = {id: A.id(), kind: "wire", points: [[5.08, 0], [5.08, 0]], net: "VDD", implicitNet: true};
  d2.items.push(a1, a2, wShared);
  assert.ok(A.same(A.pins(a1, symDef, "schematic")[1].at, [5.08, 0]));
  assert.ok(A.same(A.pins(a2, symDef, "schematic")[1].at, [5.08, 0]));
  SP.mirrorItems(d2, defs2, new Set([a1.id, a2.id]), "x", [10.16, 0]);
  assert.ok(A.same(wShared.points[0], [15.24, 0]), "shared implicit wire moves once with both mirrored parts");
  assert.equal(A.connectivity(d2, defs2).byPin.get(a1.id + "/2"), "VDD");
  assert.equal(A.connectivity(d2, defs2).byPin.get(a2.id + "/2"), "VDD");
  A.validate(p2);
}

// 14. avoidPinShorts fallback & mirror detour alongside an implicit power pin + pin tag on an implicit pin.
{
  const detDef = {
    id: "def-detour",
    name: "DetourIC",
    prefix: "U",
    value: "DET",
    symbol: {
      shapes: [{kind: "path", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true}],
      pins: [
        {number: "1", name: "A", x: -7.62, y: 0, electrical: 0},
        {number: "2", name: "B", x: 7.62, y: 0, electrical: 2},
        {number: "3", name: "VDD", x: -2.54, y: -7.62, electrical: 7, hidden: true}
      ]
    }
  };
  const project = A.project("DetourImplicit", [detDef]);
  const doc = project.documents[0], defs = new Map([[detDef.id, detDef]]);
  const u1 = A.instantiate(project, detDef, [25.4, 25.4]);
  const pinAt = n => A.pins(u1, detDef, "schematic").find(p => p.number === String(n)).at;
  const p1 = pinAt("1"), p2 = pinAt("2"), p3 = pinAt("3");
  const wA = {id: A.id(), kind: "wire", points: [[p1[0] - 5.08, p1[1]], p1.slice()], net: "SIG_A"};
  const wB = {id: A.id(), kind: "wire", points: [p2.slice(), [p2[0] + 5.08, p2[1]]], net: "SIG_B"};
  const wVdd = {id: A.id(), kind: "wire", points: [p3.slice(), p3.slice()], net: "VDD", implicitNet: true};
  const nlVdd = {id: A.id(), kind: "netlabel", text: "VDD", x: p3[0], y: p3[1]};
  doc.items.push(u1, wA, wB, wVdd, nlVdd);

  SP.mirrorItems(doc, defs, new Set([u1.id]), "x");
  const c = A.connectivity(doc, defs);
  assert.equal(c.byPin.get(u1.id + "/1"), "SIG_A", "detour preserves SIG_A");
  assert.equal(c.byPin.get(u1.id + "/2"), "SIG_B", "detour preserves SIG_B");
  assert.equal(c.byPin.get(u1.id + "/3"), "VDD", "implicit VDD and its pinTag follow through detour");
  assert.ok(A.same(wVdd.points[0], pinAt("3")));
  assert.ok(A.same([nlVdd.x, nlVdd.y], pinAt("3")));
  assert.ok(c.nets.every(n => !n.conflict));
  A.validate(project);
}

// 15. Component swap: 2+ outgoing wires, planLibrary with netlabel, distinct nets with wiring "follow" vs "keep".
{
  const {project, doc, defs, def, part, wEp, w7, pinAt, netOf} = makeFixture();
  const u2 = A.instantiate(project, def, [60.96, 50.8]);
  const u2PinAt = n => A.pins(u2, def, "schematic").find(p => p.number === String(n)).at;
  const ep1 = pinAt("EP"), ep2 = u2PinAt("EP");
  // Two outgoing wires on U1/EP and a distinct implicit net VCC_B on U2/EP.
  const wOutA = {id: A.id(), kind: "wire", points: [ep1.slice(), [ep1[0], ep1[1] + 5.08]]};
  const wOutB = {id: A.id(), kind: "wire", points: [ep1.slice(), [ep1[0] - 5.08, ep1[1]]]};
  const wU2Ep = {id: A.id(), kind: "wire", points: [ep2.slice(), ep2.slice()], net: "VCC_B", implicitNet: true};
  doc.items.push(u2, wOutA, wOutB, wU2Ep);

  // Swap with wiring: "follow" keeps each part's own distinct implicit net even with 2 outgoing wires.
  const followPlan = SW.planSwap(doc, defs, [part.id, u2.id], {anchor: "origin", wiring: "follow"});
  assert.ok(followPlan.ok, followPlan.message);
  assert.equal(followPlan.netsExchanged, false);
  const pFollow = A.clone(project);
  SW.apply(pFollow, followPlan);
  const dFollow = pFollow.documents[0];
  const fU1 = dFollow.items.find(i => i.id === part.id), fU2 = dFollow.items.find(i => i.id === u2.id);
  const fWEp = dFollow.items.find(i => i.id === wEp.id), fWU2Ep = dFollow.items.find(i => i.id === wU2Ep.id);
  assert.ok(A.isImplicitWire(fWEp) && A.isImplicitWire(fWU2Ep));
  assert.equal(A.connectivity(dFollow, defs).byPin.get(fU1.id + "/EP"), "GND", "U1 keeps GND across swap with 2 outgoing wires");
  assert.equal(A.connectivity(dFollow, defs).byPin.get(fU2.id + "/EP"), "VCC_B", "U2 keeps VCC_B across swap");
  A.validate(pFollow);

  // Swap with wiring: "keep" leaves wires in place so parts exchange nets.
  const keepPlan = SW.planSwap(doc, defs, [part.id, u2.id], {anchor: "origin", wiring: "keep"});
  assert.ok(keepPlan.ok);
  assert.equal(keepPlan.netsExchanged, true);
  assert.equal(keepPlan.wires.length, 0);
  const pKeep = A.clone(project);
  SW.apply(pKeep, keepPlan);
  const dKeep = pKeep.documents[0];
  assert.equal(A.connectivity(dKeep, defs).byPin.get(part.id + "/EP"), "VCC_B", "wiring:keep exchanges implicit net onto U1");
  assert.equal(A.connectivity(dKeep, defs).byPin.get(u2.id + "/EP"), "GND", "wiring:keep exchanges implicit net onto U2");
  A.validate(pKeep);

  // planLibrary with a netlabel sitting on an implicit pin moves both netlabel and implicit wire.
  const altDef = A.clone(def);
  altDef.id = "def-sensor-alt";
  altDef.name = "Sensor Alt";
  altDef.symbol.pins.find(p => p.number === "EP").y = 10.16;
  const pLib = A.project("SwapLib", [def, altDef]);
  const dLib = pLib.documents[0], defsLib = new Map([[def.id, def], [altDef.id, altDef]]);
  const uLib = A.instantiate(pLib, def, [25.4, 25.4]);
  const epLib = A.pins(uLib, def, "schematic").find(p => p.number === "EP").at;
  const wLib = {id: A.id(), kind: "wire", points: [epLib.slice(), epLib.slice()], net: "GND", implicitNet: true};
  const nlLib = {id: A.id(), kind: "netlabel", text: "GND", x: epLib[0], y: epLib[1]};
  dLib.items.push(uLib, wLib, nlLib);
  const libPlan = SW.planLibrary(dLib, defsLib, uLib.id, altDef.id);
  assert.ok(libPlan.ok, libPlan.message);
  SW.apply(pLib, libPlan);
  const epAfter = A.pins(uLib, altDef, "schematic").find(p => p.number === "EP").at;
  assert.ok(A.isImplicitWire(wLib) && A.same(wLib.points[0], epAfter), "planLibrary moves implicit wire alongside netlabel");
  assert.ok(A.same([nlLib.x, nlLib.y], epAfter));
  assert.equal(A.connectivity(dLib, defsLib).byPin.get(uLib.id + "/EP"), "GND");
  A.validate(pLib);
}

// 16. WaffleWireEdit must not target or stretch implicitNet wires as followers.
{
  const {doc, defs, wEp, pinAt} = makeFixture();
  const ep = pinAt("EP");
  const wReg = {id: A.id(), kind: "wire", points: [ep.slice(), [ep[0], ep[1] + 5.08]]};
  doc.items.push(wReg);
  assert.equal(WE.endpointAt(wEp, ep, 1), null, "endpointAt ignores implicitNet wire");
  assert.equal(WE.begin(doc, wEp, defs, ep, null, {tolerance: 1}), null, "begin ignores implicitNet wire");
  const session = WE.begin(doc, wReg, defs, ep, null, {tolerance: 1});
  assert.ok(session, "regular wire endpoint drag begins");
  assert.ok(!session.followers.some(f => f.wire === wEp), "implicitNet wire is never attached as a wire-edit follower");
}

// 17. WaffleSchAuthor.deleteItems cleans up lone implicitNet wires and preserves shared ones.
{
  const {project, doc, defs, part, wEp, w7, pinAt} = makeFixture();
  const ep = pinAt("EP");
  const stayWire = {id: A.id(), kind: "wire", points: [ep.slice(), [ep[0], ep[1] + 5.08]]};
  doc.items.push(stayWire);
  const res = SA.deleteItems(project, {document: doc.id, ids: [part.id]});
  assert.equal(res.removed.length, 1);
  assert.ok(!doc.items.includes(part));
  assert.ok(!doc.items.includes(w7), "deleteItems removes lone implicitNet wire");
  assert.ok(doc.items.includes(wEp), "deleteItems preserves shared implicitNet wire");
  assert.equal(A.connectivity(doc, defs).byWire.get(stayWire.id), "GND");
  A.validate(project);
}

// 18. WafflePasteSpecial excludes implicitNet wires from post-paste selection and omits them when keepNets:false.
{
  const {project, doc, defs, part, netOf, implicitWires} = makeFixture();
  const clip = ES.capture(doc, defs, new Set([part.id]), false);
  const keepPlan = PS.build(project, doc, clip, defs, {keepNets: true, count: 1});
  const keepSel = keepPlan.commit([part.x + 30.48, part.y]);
  assert.equal(keepSel.length, 1, "Paste Special commit returns only visible part ID, not implicitNet wires");
  const copyKeep = doc.items.find(i => i.id === keepSel[0]);
  assert.equal(copyKeep.kind, "part");
  assert.deepEqual([netOf(copyKeep, "EP"), netOf(copyKeep, "7")], ["GND", "GND"]);
  assert.equal(implicitWires().length, 4);

  const stripPlan = PS.build(project, doc, clip, defs, {keepNets: false, count: 1});
  assert.ok(!stripPlan.items.some(i => A.isImplicitWire(i)), "keepNets:false omits implicitNet wires from plan");
  const stripSel = stripPlan.commit([part.x + 60.96, part.y]);
  assert.equal(stripSel.length, 1);
  const copyStrip = doc.items.find(i => i.id === stripSel[0]);
  assert.equal(netOf(copyStrip, "EP"), undefined, "keepNets:false pasted part has no implicit net");
  assert.equal(implicitWires().length, 4, "keepNets:false leaves no blank-net zero-length wires");
  assert.ok(!doc.items.some(i => i.kind === "wire" && i.implicitNet && i.net === ""));
  A.validate(project);
}

// 19. generic-parts.js retarget: normal move, sameNets rollback (with & without regular wire), dropped pin, removed gate.
{
  // 19a. Normal retarget moves implicit wire, and dropped pin deletes lone implicit wire (keeping shared & stacked).
  const oldDef = {
    id: "gp-old",
    name: "Old",
    prefix: "U",
    value: "OLD",
    symbol: {
      shapes: [{kind: "path", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true}],
      pins: [
        {number: "1", name: "IN", x: -7.62, y: 0, electrical: 0},
        {number: "2", name: "GND", x: 0, y: 7.62, electrical: 7, hidden: true},
        {number: "3", name: "AUX", x: 7.62, y: 0, electrical: 7, hidden: true},
        {number: "4", name: "SHD", x: 7.62, y: 2.54, electrical: 7, hidden: true},
        {number: "5", name: "STK1", x: 0, y: -7.62, electrical: 7, hidden: true},
        {number: "6", name: "STK2", x: 0, y: -7.62, electrical: 7, hidden: true}
      ]
    }
  };
  const newDef = {
    id: "gp-new",
    name: "New",
    prefix: "U",
    value: "NEW",
    symbol: {
      shapes: [{kind: "path", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true}],
      pins: [
        {number: "1", name: "IN", x: -7.62, y: 0, electrical: 0},
        {number: "2", name: "GND", x: 0, y: 10.16, electrical: 7, hidden: true}, // moved
        // pins 3 & 4 dropped; pin 6 dropped while stacked pin 5 survives
        {number: "5", name: "STK1", x: 0, y: -7.62, electrical: 7, hidden: true}
      ]
    }
  };
  const project = A.project("GPRetarget", [oldDef]);
  const doc = project.documents[0];
  const u1 = A.instantiate(project, oldDef, [25.4, 25.4]);
  const atOf = (d, n) => A.pins(u1, d, "schematic").find(p => p.number === String(n)).at;
  const p2 = atOf(oldDef, "2"), p3 = atOf(oldDef, "3"), p4 = atOf(oldDef, "4"), p5 = atOf(oldDef, "5");
  const wMove = {id: A.id(), kind: "wire", points: [p2.slice(), p2.slice()], net: "GND", implicitNet: true};
  const wDropLone = {id: A.id(), kind: "wire", points: [p3.slice(), p3.slice()], net: "AUX", implicitNet: true};
  const wDropShared = {id: A.id(), kind: "wire", points: [p4.slice(), p4.slice()], net: "SHD", implicitNet: true};
  const wStay = {id: A.id(), kind: "wire", points: [p4.slice(), [p4[0] + 5.08, p4[1]]]};
  const wStacked = {id: A.id(), kind: "wire", points: [p5.slice(), p5.slice()], net: "VDD", implicitNet: true};
  doc.items.push(u1, wMove, wDropLone, wDropShared, wStay, wStacked);

  GP.retarget(project, u1, newDef);
  const defs = new Map(project.library.map(d => [d.id, d]));
  assert.ok(A.same(wMove.points[0], atOf(newDef, "2")), "retarget moves implicit wire on moved pin");
  assert.ok(!doc.items.includes(wDropLone), "retarget removes lone implicit wire on dropped pin");
  assert.ok(doc.items.includes(wDropShared), "retarget preserves shared implicit wire on dropped pin");
  assert.ok(doc.items.includes(wStacked), "retarget preserves implicit wire when stacked pin survives");
  assert.equal(A.connectivity(doc, defs).byPin.get(u1.id + "/2"), "GND");
  assert.equal(A.connectivity(doc, defs).byPin.get(u1.id + "/5"), "VDD");
  A.validate(project);

  // 19b. sameNets rollback: signal pins swap sides (shorting regular wires) so retarget rolls back
  // regular wires and labels them — moved exclusive implicit wire must NOT be stranded back at old pin.
  const rbOld = {
    id: "rb-old",
    name: "RbOld",
    prefix: "U",
    value: "RB",
    symbol: {
      shapes: [{kind: "path", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true}],
      pins: [
        {number: "1", name: "A", x: -7.62, y: 0, electrical: 0, orientation: "left"},
        {number: "2", name: "B", x: 7.62, y: 0, electrical: 0, orientation: "right"},
        {number: "3", name: "GND", x: 0, y: 7.62, electrical: 7, hidden: true, orientation: "down"},
        {number: "4", name: "VCC", x: 0, y: -7.62, electrical: 7, orientation: "up"}
      ]
    }
  };
  const rbNew = {
    id: "rb-new",
    name: "RbNew",
    prefix: "U",
    value: "RB",
    symbol: {
      shapes: [{kind: "path", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true}],
      pins: [
        {number: "1", name: "A", x: 7.62, y: 2.54, electrical: 0, orientation: "right"},
        {number: "2", name: "B", x: -7.62, y: 2.54, electrical: 0, orientation: "left"},
        {number: "3", name: "GND", x: 0, y: 12.7, electrical: 7, hidden: true, orientation: "down"},
        {number: "4", name: "VCC", x: 0, y: -12.7, electrical: 7, orientation: "up"}
      ]
    }
  };
  const pRb = A.project("GPRollback", [rbOld]);
  const dRb = pRb.documents[0];
  const uRb = A.instantiate(pRb, rbOld, [25.4, 25.4]);
  const rbAt = (d, n) => A.pins(uRb, d, "schematic").find(p => p.number === String(n)).at;
  const r1 = rbAt(rbOld, "1"), r2 = rbAt(rbOld, "2"), r3 = rbAt(rbOld, "3"), r4 = rbAt(rbOld, "4");
  const wSigA = {id: A.id(), kind: "wire", points: [[r1[0] - 5.08, r1[1]], r1.slice()], net: "SIG_A"};
  const wSigB = {id: A.id(), kind: "wire", points: [r2.slice(), [r2[0] + 5.08, r2[1]]], net: "SIG_B"};
  const wImpGnd = {id: A.id(), kind: "wire", points: [r3.slice(), r3.slice()], net: "GND", implicitNet: true};
  const wImpVcc = {id: A.id(), kind: "wire", points: [r4.slice(), r4.slice()], net: "VCC", implicitNet: true};
  const wRegVcc = {id: A.id(), kind: "wire", points: [r4.slice(), [r4[0], r4[1] - 5.08]]};
  dRb.items.push(uRb, wSigA, wSigB, wImpGnd, wImpVcc, wRegVcc);

  const rep = GP.retarget(pRb, uRb, rbNew);
  assert.ok(rep.labelled > 0, "sameNets rollback triggered labelMoved");
  const rbDefs = new Map(pRb.library.map(d => [d.id, d]));
  assert.ok(A.same(wImpGnd.points[0], rbAt(rbNew, "3")), "rollback does not strand exclusive implicit wire at old pin");
  assert.ok(!dRb.items.some(i => i.kind === "netlabel" && A.same([i.x, i.y], r3)), "no stray netlabel left at implicit-only old pin");
  assert.ok(A.same(wImpVcc.points[0], rbAt(rbNew, "4")), "moved implicit wire on pin with regular wire also stays at new pin");
  const rbConn = A.connectivity(dRb, rbDefs);
  assert.equal(rbConn.byPin.get(uRb.id + "/1"), "SIG_A");
  assert.equal(rbConn.byPin.get(uRb.id + "/2"), "SIG_B");
  assert.equal(rbConn.byPin.get(uRb.id + "/3"), "GND");
  assert.equal(rbConn.byPin.get(uRb.id + "/4"), "VCC");
  assert.equal(rbConn.byWire.get(wRegVcc.id), "VCC", "restored regular wire keeps VCC via rollback label");
  A.validate(pRb);

  // 19c. Gate removal deletes lone implicit wire on removed gate and preserves shared one.
  const dualDef = {
    id: "gp-dual",
    name: "Dual",
    prefix: "U",
    value: "DUAL",
    symbol: {
      parts: 2,
      shapes: [{kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true}],
      pins: [
        {number: "1", name: "A1", x: -5.08, y: 0, part: 1, electrical: 0},
        {number: "2", name: "A2", x: -5.08, y: 0, part: 2, electrical: 0},
        {number: "3", name: "GND2", x: 5.08, y: 0, part: 2, electrical: 7, hidden: true}
      ]
    }
  };
  const singleDef = {
    id: "gp-single",
    name: "Single",
    prefix: "U",
    value: "SINGLE",
    symbol: {
      parts: 1,
      shapes: [{kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true}],
      pins: [{number: "1", name: "A1", x: -5.08, y: 0, electrical: 0}]
    }
  };
  const pGate = A.project("GPGate", [dualDef]);
  const dGate = pGate.documents[0];
  const gA = A.instantiate(pGate, dualDef, [10.16, 10.16]); gA.unit = 1; gA.ref = "U1";
  const gB = A.instantiate(pGate, dualDef, [40.64, 10.16]); gB.unit = 2; gB.ref = "U1";
  const gBAt = A.pins(gB, dualDef, "schematic").find(p => p.number === "3").at;
  const wGateImp = {id: A.id(), kind: "wire", points: [gBAt.slice(), gBAt.slice()], net: "GND", implicitNet: true};
  dGate.items.push(gA, gB, wGateImp);
  const gRep = GP.retarget(pGate, gA, singleDef);
  assert.equal(gRep.removedGates, 1);
  assert.ok(!dGate.items.includes(gB), "removed gate deleted");
  assert.ok(!dGate.items.includes(wGateImp), "lone implicit wire on removed gate deleted");
  A.validate(pGate);
}

// 20. library-panel.js updateParts: report.rewired does not count implicitNet wires; dropped pin removes lone implicit wire.
{
  const defBefore = {
    id: "lib-upd",
    name: "LibUpd",
    prefix: "U",
    value: "LU",
    symbol: {
      shapes: [{kind: "path", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true}],
      pins: [
        {number: "1", name: "IN", x: -7.62, y: 0, electrical: 0},
        {number: "2", name: "GND", x: 0, y: 7.62, electrical: 7, hidden: true},
        {number: "3", name: "DROP", x: 7.62, y: 0, electrical: 7, hidden: true}
      ]
    }
  };
  const defAfter = A.clone(defBefore);
  defAfter.symbol.pins = [
    {number: "1", name: "IN", x: -10.16, y: 0, electrical: 0},
    {number: "2", name: "GND", x: 0, y: 10.16, electrical: 7, hidden: true}
  ];
  const project = A.project("LibUpdate", [defBefore]);
  const doc = project.documents[0];
  const u1 = A.instantiate(project, defBefore, [25.4, 25.4]);
  const p1 = A.pins(u1, defBefore, "schematic").find(p => p.number === "1").at;
  const p2 = A.pins(u1, defBefore, "schematic").find(p => p.number === "2").at;
  const p3 = A.pins(u1, defBefore, "schematic").find(p => p.number === "3").at;
  const wIn = {id: A.id(), kind: "wire", points: [[p1[0] - 5.08, p1[1]], p1.slice()], net: "SIG"};
  const wGnd = {id: A.id(), kind: "wire", points: [p2.slice(), p2.slice()], net: "GND", implicitNet: true};
  const wDrop = {id: A.id(), kind: "wire", points: [p3.slice(), p3.slice()], net: "OLD_PWR", implicitNet: true};
  doc.items.push(u1, wIn, wGnd, wDrop);

  project.library[0] = defAfter;
  const report = Lib.updateParts(project, defAfter, {oldDef: defBefore});
  assert.equal(report.rewired, 1, "report.rewired counts only the 1 visible wire end, not the implicitNet wire");
  assert.ok(A.same(wGnd.points[0], A.pins(u1, defAfter, "schematic").find(p => p.number === "2").at));
  assert.ok(!doc.items.includes(wDrop), "updateParts removes lone implicit wire on dropped pin");
  A.validate(project);
}

// 21. pin-swap.js: reverse ECO pinSwap moves exclusive implicitNet wires intact (never stretching into visible segments).
{
  const swapDef = {
    id: "def-pinswap",
    name: "SwapPart",
    prefix: "U",
    value: "SWP",
    symbol: {
      shapes: [{kind: "path", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true}],
      pins: [
        {number: "1", name: "P1", x: -7.62, y: -2.54, electrical: 4, swapGroup: "IO"},
        {number: "2", name: "P2", x: -7.62, y: 2.54, electrical: 4, swapGroup: "IO"}
      ]
    },
    footprint: {
      shapes: [],
      pads: [
        {number: "1", x: -2, y: 0, w: 1, h: 1, layer: "Top"},
        {number: "2", x: 2, y: 0, w: 1, h: 1, layer: "Top"}
      ]
    }
  };
  const p = A.project("PinSwapImplicit", [swapDef]);
  const [sch, pcb] = p.documents;
  pcb.outline = [[0, 0], [40, 0], [40, 40], [0, 40]];
  const u1 = A.instantiate(p, swapDef, [25.4, 25.4]);
  const [pin1, pin2] = A.pins(u1, swapDef, "schematic").map(q => q.at);
  const w1 = {id: A.id(), kind: "wire", points: [pin1.slice(), pin1.slice()], net: "NET_A", implicitNet: true};
  const w2 = {id: A.id(), kind: "wire", points: [pin2.slice(), pin2.slice()], net: "NET_B", implicitNet: true};
  sch.items.push(u1, w1, w2);
  ECO.update(p, {direction: "pcb", board: pcb.id});
  const bp = pcb.items.find(i => i.kind === "part" && i.ref === u1.ref);
  assert.equal(bp.pinNets["1"], "NET_A");
  assert.equal(bp.pinNets["2"], "NET_B");

  // Swap pins on the board, then back-annotate to schematic via ECO.
  const plan = PinSwap.planPin(pcb, new Map(p.library.map(d => [d.id, d])), bp.id, "1", "2");
  PinSwap.applyBoard(pcb, new Map(p.library.map(d => [d.id, d])), plan);
  const back = PinSwap.backAnnotate(p, pcb);
  assert.equal(back.applied, 1, "reverse ECO pinSwap succeeds");
  assert.equal(back.failed, 0);
  const afterW1 = sch.items.find(i => i.id === w1.id);
  const afterW2 = sch.items.find(i => i.id === w2.id);
  assert.ok(A.isImplicitWire(afterW1) && A.isImplicitWire(afterW2), "implicitNet wires stay zero-length (never stretched)");
  assert.ok(A.same(afterW1.points[0], pin2) && A.same(afterW2.points[0], pin1));
  const defs = new Map(p.library.map(d => [d.id, d]));
  assert.equal(A.connectivity(sch, defs).byPin.get(u1.id + "/1"), "NET_B");
  assert.equal(A.connectivity(sch, defs).byPin.get(u1.id + "/2"), "NET_A");

  // Shared implicit wire at pin1 must neither be stretched nor stolen by PinSwap.rewire.
  const rDef = WaffleParts.catalogue.find(d => d.id === "std-r");
  p.library.push(rDef); defs.set(rDef.id, rDef);
  const rStat = A.instantiate(p, rDef, [pin1[0] - rDef.symbol.pins[0].x, pin1[1] - rDef.symbol.pins[0].y]);
  sch.items.push(rStat);
  PinSwap.rewire(sch, u1, pin1, pin2, defs);
  const sharedAfter = sch.items.find(i => i.id === w2.id);
  assert.ok(A.isImplicitWire(sharedAfter) && A.same(sharedAfter.points[0], pin1), "shared implicit wire stays zero-length at stationary pin");
  A.validate(p);
}

// 22. Cleanups: selection-clipboard summary, pcb-list rows, model.js validate() on implicitNet.
{
  const {project, doc, defs, part, wEp, w7, wIn} = makeFixture();
  const clip = ES.capture(doc, defs, new Set([part.id]), false);
  const encoded = SC.encode(clip, "tok-1");
  assert.match(encoded.summary, /· 1 object · U1/, "clipboard summary excludes invisible implicitNet wires");

  const wireRows = PL.rows(doc, defs, {kinds: ["wire"]});
  assert.deepEqual(wireRows.map(r => r.id), [wIn.id], "pcb-list excludes implicitNet wires from Wire rows");

  for (const bad of ["true", 1, null, {}]) {
    const badProj = A.clone(project);
    badProj.documents[0].items.find(i => i.id === wEp.id).implicitNet = bad;
    assert.throws(() => A.validate(badProj), "validate() rejects non-boolean implicitNet: " + JSON.stringify(bad));
  }
  const falseProj = A.clone(project);
  falseProj.documents[0].items.find(i => i.id === w7.id).implicitNet = false;
  A.validate(falseProj);
}

// 23. Real WaffleUndoStore with ATRIUM_UNDO_VERIFY = "throw" across move, mirror, drag, and delete + undo/redo.
{
  const prevVerify = globalThis.ATRIUM_UNDO_VERIFY;
  globalThis.ATRIUM_UNDO_VERIFY = "throw";
  try {
    const {project, doc, defs, def, part, wEp, w7, pinAt, netOf} = makeFixture();
    const initial = A.clone(project);
    const history = [], future = [];
    const commit = (fn, items) => {
      const before = U.mark(project);
      const hint = fn();
      U.record(project, items === null ? undefined : {doc, items: hint || items});
      U.checkpoint(history, future, before);
    };
    const jump = delta => {
      const next = U.jump(history, future, U.mark(project), delta);
      assert.ok(next, "undo/redo jump succeeded");
    };

    // Move
    commit(() => A.transformPart(doc, part, def, {x: part.x + 5.08, y: part.y}, undefined, {defs}));
    const afterMove = A.clone(doc.items);
    assert.ok(A.same(wEp.points[0], pinAt("EP")));

    // Mirror
    commit(() => {
      const t = new Set();
      SP.mirrorItems(doc, defs, new Set([part.id]), "x", undefined, t);
      return [...t];
    });
    const afterMirror = A.clone(doc.items);
    assert.ok(A.same(wEp.points[0], pinAt("EP")));

    // Live drag
    commit(() => {
      const drag = ES.translation(doc, defs, [part]);
      drag.apply(2.54, -2.54);
      drag.finish();
      return drag.affected;
    });
    const afterDrag = A.clone(doc.items);
    assert.ok(A.same(wEp.points[0], pinAt("EP")));

    // Delete (structural change)
    commit(() => {
      const drop = new Set([part.id]);
      for (const w of A.implicitPinWires(doc, defs, [part], {selected: drop})) drop.add(w.id);
      doc.items = doc.items.filter(i => !drop.has(i.id));
    }, null);
    assert.ok(!doc.items.some(i => i.id === part.id || i.id === wEp.id || i.id === w7.id));

    // Undo all 4 steps and redo all 4 steps
    jump(-1); assert.deepEqual(doc.items, afterDrag, "undo delete restores part + implicit wires");
    jump(-1); assert.deepEqual(doc.items, afterMirror, "undo drag restores mirror state");
    jump(-1); assert.deepEqual(doc.items, afterMove, "undo mirror restores move state");
    jump(-1); assert.deepEqual(doc.items, initial.documents[0].items, "undo move restores initial state");
    jump(1); assert.deepEqual(doc.items, afterMove, "redo move");
    jump(1); assert.deepEqual(doc.items, afterMirror, "redo mirror");
    jump(1); assert.deepEqual(doc.items, afterDrag, "redo drag");
    jump(1); assert.ok(!doc.items.some(i => i.id === part.id || i.id === wEp.id), "redo delete");
    assert.equal(U.stats().mismatch, 0, "zero undo verification mismatches");
    assert.equal(netOf(part, "EP"), undefined);
  } finally {
    globalThis.ATRIUM_UNDO_VERIFY = prevVerify;
  }
}

// 24. atrium-api move, transform, and copyOnWrite; shared cut+paste; multi-part drag; 2-arm T-junction; non-implicit zero-length wire.
{
  // 24a. atrium-api move, transform, and copyOnWrite.
  const {project, doc, defs, def, part, wEp, w7, pinAt} = makeFixture();
  const origEp = pinAt("EP").slice();
  const draft = {...project, documents: project.documents.map(d => ({...d, items: d.items.slice()}))};
  WaffleAPI.applyOps(draft, [{op: "move", id: part.id, dx: 5.08, dy: 2.54}], doc.id, true);
  assert.ok(A.same(wEp.points[0], origEp), "copyOnWrite does not mutate original implicit wire object");
  const cowDoc = draft.documents[0];
  const cowPart = cowDoc.items.find(i => i.id === part.id);
  const cowEp = cowDoc.items.find(i => i.id === wEp.id);
  assert.notEqual(cowEp, wEp, "copyOnWrite replaces implicit wire with a fresh object");
  const cowPinEp = A.pins(cowPart, def, "schematic").find(p => p.number === "EP").at;
  assert.ok(A.same(cowEp.points[0], cowPinEp), "copyOnWrite move updates implicit wire in draft project");

  WaffleAPI.applyOps(project, [{op: "move", id: part.id, dx: 2.54, dy: 0}, {op: "transform", id: part.id, set: {angle: 90}}], doc.id);
  assert.equal(part.angle, 90, "atrium-api transform actually rotated the part");
  assert.ok(A.same(wEp.points[0], pinAt("EP")), "atrium-api move + transform moves & rotates implicit wire with part");
  assert.ok(A.same(w7.points[0], pinAt("7")));
  A.validate(project);

  // 24b. Shared cut+paste keeps original implicit wire on stationary part and creates a fresh copy for pasted part.
  const fShared = makeFixture();
  const rDef = WaffleParts.catalogue.find(d => d.id === "std-r");
  fShared.project.library.push(rDef); fShared.defs.set(rDef.id, rDef);
  const epS = fShared.pinAt("EP");
  const rStat = A.instantiate(fShared.project, rDef, [epS[0] - rDef.symbol.pins[0].x, epS[1] - rDef.symbol.pins[0].y]);
  fShared.doc.items.push(rStat);
  const cutClip = ES.capture(fShared.doc, fShared.defs, new Set([fShared.part.id]), true);
  const drop = new Set([fShared.part.id]);
  for (const w of A.implicitPinWires(fShared.doc, fShared.defs, [fShared.part], {selected: drop})) drop.add(w.id);
  fShared.doc.items = fShared.doc.items.filter(i => !drop.has(i.id));
  assert.ok(fShared.doc.items.includes(fShared.wEp), "shared implicit wire stays for stationary R1 after cut");
  assert.ok(!fShared.doc.items.includes(fShared.w7), "lone implicit wire deleted on cut");
  const pastePlan = ES.prepare(fShared.project, fShared.doc, cutClip, fShared.defs);
  const pastedIds = pastePlan.commit([fShared.part.x + 30.48, fShared.part.y]);
  const pastedPart = fShared.doc.items.find(i => i.id === pastedIds[0]);
  assert.equal(fShared.netOf(rStat, "1"), "GND", "stationary R1 keeps GND");
  assert.equal(fShared.netOf(pastedPart, "EP"), "GND", "pasted part gets its own GND implicit wire");
  assert.equal(fShared.netOf(pastedPart, "7"), "GND");
  A.validate(fShared.project);

  // 24c. Multi-part drag moves exclusive and mutually-shared implicit wires together.
  const fMulti = makeFixture();
  const u2 = A.instantiate(fMulti.project, fMulti.def, [fMulti.part.x + 25.4, fMulti.part.y]);
  const u2Ep = A.pins(u2, fMulti.def, "schematic").find(p => p.number === "EP").at;
  const wU2 = {id: A.id(), kind: "wire", points: [u2Ep.slice(), u2Ep.slice()], net: "GND", implicitNet: true};
  fMulti.doc.items.push(u2, wU2);
  const mDrag = ES.translation(fMulti.doc, fMulti.defs, [fMulti.part, u2]);
  mDrag.apply(5.08, 2.54);
  mDrag.finish();
  assert.ok(A.same(fMulti.wEp.points[0], fMulti.pinAt("EP")));
  assert.ok(A.same(wU2.points[0], A.pins(u2, fMulti.def, "schematic").find(p => p.number === "EP").at));
  A.validate(fMulti.project);

  // 24d. 2-arm T-junction on an implicit pin: dragging leaves implicit wire at T-junction and creates branch spur.
  const fT = makeFixture();
  const epT = fT.pinAt("EP");
  const tWire = {id: A.id(), kind: "wire", points: [[epT[0] - 5.08, epT[1]], [epT[0] + 5.08, epT[1]]]};
  fT.doc.items.push(tWire);
  const tDrag = ES.translation(fT.doc, fT.defs, [fT.part]);
  tDrag.apply(0, 5.08);
  tDrag.finish();
  assert.ok(A.same(fT.wEp.points[0], epT), "implicit wire stays at 2-arm T-junction");
  assert.equal(fT.netOf(fT.part, "EP"), "GND", "moved part remains connected to GND via branch spur");
  assert.equal(A.connectivity(fT.doc, fT.defs).byWire.get(tWire.id), "GND", "T-junction wire keeps GND");
  A.validate(fT.project);

  // 24e. Non-implicit zero-length wire on a moving pin stays stationary, keeps 2 points, and is never deleted.
  const fNonImp = makeFixture();
  const epN = fNonImp.pinAt("EP");
  const zNonImp = {id: A.id(), kind: "wire", points: [epN.slice(), epN.slice()], net: "STATIC"};
  fNonImp.doc.items.push(zNonImp);
  assert.deepEqual(A.implicitPinWires(fNonImp.doc, fNonImp.defs, [fNonImp.part]), [fNonImp.w7], "non-implicit zero-length wire blocks deleting co-located implicit wire and is never deleted itself");
  A.transformPart(fNonImp.doc, fNonImp.part, fNonImp.def, {x: fNonImp.part.x + 2.54}, [zNonImp, fNonImp.wEp], {defs: fNonImp.defs});
  assert.ok(A.same(zNonImp.points[0], epN) && zNonImp.points.length === 2, "non-implicit zero-length wire stays stationary with 2 points");
  assert.ok(A.same(fNonImp.wEp.points[0], epN), "co-located implicit wire is not stolen away from non-implicit zero-length wire");
  A.validate(fNonImp.project);
}

// 25. Design Query (WaffleQuery) & MCP deleteItems({where: "wire"}) exclude invisible implicitNet wires while keeping net membership intact.
{
  const {project, doc, defs, part, wEp, w7, wIn} = makeFixture();
  assert.deepEqual(Q.run(project, doc, "wire").ids, [wIn.id], "WaffleQuery 'wire' excludes invisible implicitNet wires");
  assert.deepEqual(Q.run(project, doc, "IsWire").ids, [wIn.id], "WaffleQuery 'IsWire' excludes invisible implicitNet wires");
  const gndMatch = Q.run(project, doc, "InNet('GND')");
  assert.ok(!gndMatch.ids.includes(wEp.id) && !gndMatch.ids.includes(w7.id), "InNet('GND') omits invisible implicitNet wire parent rows");
  assert.ok(gndMatch.subs.some(s => s.ownerId === part.id && s.pin === "EP"), "InNet('GND') still finds pins connected via implicitNet wires");
  const delRes = SA.deleteItems(project, {document: doc.id, where: "wire"});
  assert.deepEqual(delRes.removed.map(r => r.id), [wIn.id], "deleteItems({where: 'wire'}) deletes only visible wires");
  assert.ok(doc.items.includes(wEp) && doc.items.includes(w7), "implicitNet wires survive deleteItems({where: 'wire'})");
  assert.equal(A.connectivity(doc, defs).byPin.get(part.id + "/EP"), "GND");
  A.validate(project);
}

// 26. pin-swap.js rewire(): handles implicit pin + netlabel, implicit pin + 2 outgoing wires, and refuses to steal from non-implicit zero-length wire.
{
  const swapDef = {
    id: "def-pinswap-r2",
    name: "SwapPartR2",
    prefix: "U",
    value: "SWPR2",
    symbol: {
      shapes: [{kind: "path", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true}],
      pins: [
        {number: "1", name: "P1", x: -7.62, y: -2.54, electrical: 4, swapGroup: "IO"},
        {number: "2", name: "P2", x: -7.62, y: 2.54, electrical: 4, swapGroup: "IO"}
      ]
    }
  };
  // 26a. Implicit wire + netlabel at pin1, and implicit wire + 2 outgoing wires at pin2.
  const p = A.project("PinSwapR2", [swapDef]);
  const sch = p.documents[0], defs = new Map([[swapDef.id, swapDef]]);
  const u1 = A.instantiate(p, swapDef, [25.4, 25.4]);
  const [pin1, pin2] = A.pins(u1, swapDef, "schematic").map(q => q.at);
  const wImp1 = {id: A.id(), kind: "wire", points: [pin1.slice(), pin1.slice()], net: "NET_A", implicitNet: true};
  const nl1 = {id: A.id(), kind: "netlabel", text: "NET_A", x: pin1[0], y: pin1[1]};
  const wImp2 = {id: A.id(), kind: "wire", points: [pin2.slice(), pin2.slice()], net: "NET_B", implicitNet: true};
  const wOutA = {id: A.id(), kind: "wire", points: [pin2.slice(), [pin2[0] - 5.08, pin2[1]]]};
  const wOutB = {id: A.id(), kind: "wire", points: [pin2.slice(), [pin2[0], pin2[1] + 5.08]]};
  sch.items.push(u1, wImp1, nl1, wImp2, wOutA, wOutB);
  PinSwap.rewire(sch, u1, pin1, pin2, defs);
  const afterImp1 = sch.items.find(i => i.id === wImp1.id);
  const afterNl1 = sch.items.find(i => i.id === nl1.id);
  const afterImp2 = sch.items.find(i => i.id === wImp2.id);
  assert.ok(A.isImplicitWire(afterImp1) && A.same(afterImp1.points[0], pin2), "pin-swap moves implicit wire with netlabel");
  assert.ok(A.same([afterNl1.x, afterNl1.y], pin2));
  assert.ok(A.isImplicitWire(afterImp2) && A.same(afterImp2.points[0], pin1), "pin-swap moves implicit wire with 2 outgoing wires");
  A.validate(p);

  // 26b. Stationary non-implicit zero-length wire at pin1 blocks stealing co-located implicit wire.
  const p2 = A.project("PinSwapZero", [swapDef]);
  const sch2 = p2.documents[0], defs2 = new Map([[swapDef.id, swapDef]]);
  const u2 = A.instantiate(p2, swapDef, [25.4, 25.4]);
  const [q1, q2] = A.pins(u2, swapDef, "schematic").map(q => q.at);
  const wImp = {id: A.id(), kind: "wire", points: [q1.slice(), q1.slice()], net: "NET_A", implicitNet: true};
  const wZero = {id: A.id(), kind: "wire", points: [q1.slice(), q1.slice()], net: "STATIC"};
  sch2.items.push(u2, wImp, wZero);
  PinSwap.rewire(sch2, u2, q1, q2, defs2);
  assert.ok(A.same(sch2.items.find(i => i.id === wImp.id).points[0], q1), "pin-swap refuses to steal implicit wire sharing a non-implicit zero-length wire");
  assert.ok(A.same(sch2.items.find(i => i.id === wZero.id).points[0], q1));
  A.validate(p2);
}

// 27. generic-parts.js: removedGates keeps shared implicit wire needed by surviving gate's moved pin; sameNets rollback labels split stacked pins.
{
  // 27a. Removed gate shares pin coordinate with surviving gate's moved pin.
  const dualDef = {
    id: "gp-r2-dual",
    name: "DualR2",
    prefix: "U",
    value: "DUAL",
    symbol: {
      parts: 2,
      shapes: [{kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true}],
      pins: [
        {number: "1", name: "IN1", x: -5.08, y: 0, part: 1, electrical: 0},
        {number: "4", name: "GND", x: 5.08, y: 0, part: 1, electrical: 7, hidden: true},
        {number: "2", name: "IN2", x: -5.08, y: 0, part: 2, electrical: 0},
        {number: "8", name: "GND2", x: -5.08, y: 0, part: 2, electrical: 7, hidden: true}
      ]
    }
  };
  const singleMovedDef = {
    id: "gp-r2-single",
    name: "SingleR2",
    prefix: "U",
    value: "SINGLE",
    symbol: {
      parts: 1,
      shapes: [{kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true}],
      pins: [
        {number: "1", name: "IN1", x: -5.08, y: 0, electrical: 0},
        {number: "4", name: "GND", x: 5.08, y: 5.08, electrical: 7, hidden: true} // moved from (5.08, 0)
      ]
    }
  };
  const pG = A.project("GPRemovedGateShared", [dualDef]);
  const dG = pG.documents[0];
  const gA = A.instantiate(pG, dualDef, [10.16, 10.16]); gA.unit = 1; gA.ref = "U1";
  const gB = A.instantiate(pG, dualDef, [20.32, 10.16]); gB.unit = 2; gB.ref = "U1";
  // gA pin 4 is at [15.24, 10.16]; gB pin 8 is ALSO at [15.24, 10.16].
  const sharedAt = A.pins(gA, dualDef, "schematic").find(p => p.number === "4").at;
  assert.ok(A.same(A.pins(gB, dualDef, "schematic").find(p => p.number === "8").at, sharedAt));
  const wShared = {id: A.id(), kind: "wire", points: [sharedAt.slice(), sharedAt.slice()], net: "GND", implicitNet: true};
  dG.items.push(gA, gB, wShared);
  GP.retarget(pG, gA, singleMovedDef);
  assert.ok(!dG.items.includes(gB), "removed gate deleted");
  assert.ok(dG.items.includes(wShared), "shared implicit wire preserved for surviving gate's moved pin");
  assert.ok(A.same(wShared.points[0], A.pins(gA, singleMovedDef, "schematic").find(p => p.number === "4").at));
  assert.equal(A.connectivity(dG, new Map(pG.library.map(d => [d.id, d]))).byPin.get(gA.id + "/4"), "GND");
  A.validate(pG);

  // 27b. Split stacked pins during sameNets rollback: pin 7 and B1 start stacked at (0, 7.62) and split to two destinations.
  const splitOld = {
    id: "gp-split-old",
    name: "SplitOld",
    prefix: "U",
    value: "SO",
    symbol: {
      shapes: [{kind: "path", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true}],
      pins: [
        {number: "1", name: "A", x: -7.62, y: 0, electrical: 0, orientation: "left"},
        {number: "2", name: "B", x: 7.62, y: 0, electrical: 0, orientation: "right"},
        {number: "7", name: "GND@1", x: 0, y: 7.62, electrical: 7, orientation: "down"},
        {number: "B1", name: "GND@2", x: 0, y: 7.62, electrical: 7, orientation: "down"}
      ]
    }
  };
  const splitNew = {
    id: "gp-split-new",
    name: "SplitNew",
    prefix: "U",
    value: "SN",
    symbol: {
      shapes: [{kind: "path", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true}],
      pins: [
        {number: "1", name: "A", x: 7.62, y: 2.54, electrical: 0, orientation: "right"},
        {number: "2", name: "B", x: -7.62, y: 2.54, electrical: 0, orientation: "left"},
        {number: "7", name: "GND@1", x: -2.54, y: 12.7, electrical: 7, orientation: "down"},
        {number: "B1", name: "GND@2", x: 2.54, y: 12.7, electrical: 7, orientation: "down"}
      ]
    }
  };
  const pS = A.project("GPSplitStacked", [splitOld]);
  const dS = pS.documents[0];
  const uS = A.instantiate(pS, splitOld, [25.4, 25.4]);
  const sAt = (d, n) => A.pins(uS, d, "schematic").find(p => p.number === String(n)).at;
  const sp1 = sAt(splitOld, "1"), sp2 = sAt(splitOld, "2"), sp7 = sAt(splitOld, "7");
  const wA = {id: A.id(), kind: "wire", points: [[sp1[0] - 5.08, sp1[1]], sp1.slice()], net: "SIG_A"};
  const wB = {id: A.id(), kind: "wire", points: [sp2.slice(), [sp2[0] + 5.08, sp2[1]]], net: "SIG_B"};
  const wStk = {id: A.id(), kind: "wire", points: [sp7.slice(), sp7.slice()], net: "GND", implicitNet: true};
  dS.items.push(uS, wA, wB, wStk);
  const sRep = GP.retarget(pS, uS, splitNew);
  assert.ok(sRep.labelled > 0, "sameNets rollback ran");
  const sConn = A.connectivity(dS, new Map(pS.library.map(d => [d.id, d])));
  assert.equal(sConn.byPin.get(uS.id + "/7"), "GND", "split stacked pin 7 keeps GND after rollback");
  assert.equal(sConn.byPin.get(uS.id + "/B1"), "GND", "split stacked pin B1 keeps GND after rollback");
  A.validate(pS);
}

// 28. schematicAttachments & implicitExclusive treat stationary non-implicit zero-length wires as stationary contacts for all maxArms.
{
  const {project, doc, defs, def, part, wEp, pinAt, netOf} = makeFixture();
  const ep = pinAt("EP");
  const zStat = {id: A.id(), kind: "wire", points: [ep.slice(), ep.slice()], net: "STATIC"};
  doc.items.push(zStat);
  assert.equal(A.implicitExclusive(doc, defs, ep, new Set([part.id]), null, 1), false, "implicitExclusive(maxArms=1) rejects stationary non-implicit zero-length wire");
  assert.equal(A.implicitExclusive(doc, defs, ep, new Set([part.id]), null, 0), false, "implicitExclusive(maxArms=0) rejects stationary non-implicit zero-length wire");
  const drag = ES.translation(doc, defs, [part]);
  drag.apply(5.08, 0);
  drag.finish();
  assert.ok(A.same(wEp.points[0], ep), "schematicAttachments does not steal implicit wire from stationary non-implicit zero-length wire");
  assert.ok(A.same(zStat.points[0], ep));
  assert.ok(netOf(part, "EP"), "moved part remains connected via branch spur");
  A.validate(project);
}

// 29. Multi-part smart-guides.applyPlan() handles pin overlap between sequentially moved parts without blocking or double-moving implicit wires.
{
  const symDef = {
    id: "def-guides-pair",
    name: "GuidesPair",
    prefix: "U",
    value: "GP",
    symbol: {
      shapes: [{kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true}],
      pins: [
        {number: "1", name: "IN", x: -5.08, y: 0, electrical: 0},
        {number: "2", name: "PWR", x: 5.08, y: 0, electrical: 7, hidden: true}
      ]
    }
  };
  for (const useWiresOf of [false, true]) {
    const project = A.project("GuidesOverlap", [symDef]);
    const doc = project.documents[0], defs = new Map([[symDef.id, symDef]]);
    // Move both parts right by 15.24 so u1's moved pin 2 + wA ([5.08,0] -> [20.32,0]) lands directly
    // on u2's old pin 2 ([20.32,0]) before u2 moves to [30.48,0].
    const u1 = A.instantiate(project, symDef, [0, 0]);
    const u2 = A.instantiate(project, symDef, [15.24, 0]);
    const wA = {id: A.id(), kind: "wire", points: [[5.08, 0], [5.08, 0]], net: "VCC_A", implicitNet: true};
    const wB = {id: A.id(), kind: "wire", points: [[20.32, 0], [20.32, 0]], net: "VCC_B", implicitNet: true};
    doc.items.push(u1, u2, wA, wB);
    const wiresOf = useWiresOf ? () => doc.items.filter(i => i.kind === "wire") : null;
    G.applyPlan(doc, defs, {moves: [{id: u1.id, dx: 15.24, dy: 0}, {id: u2.id, dx: 15.24, dy: 0}]}, wiresOf);
    assert.ok(A.same(wA.points[0], A.pins(u1, symDef, "schematic")[1].at), `wA follows u1 (wiresOf=${useWiresOf})`);
    assert.ok(A.same(wB.points[0], A.pins(u2, symDef, "schematic")[1].at), `wB follows u2 without double-move or block (wiresOf=${useWiresOf})`);
    const c = A.connectivity(doc, defs);
    assert.equal(c.byPin.get(u1.id + "/2"), "VCC_A");
    assert.equal(c.byPin.get(u2.id + "/2"), "VCC_B");
    assert.equal(c.byPin.get(u1.id + "/1"), undefined);
    assert.equal(c.byPin.get(u2.id + "/1"), undefined);
    A.validate(project);
  }

  // (b) Shared pin + implicitNet wire with different deltas preserves GND on BOTH U1 and U2.
  {
    const project = A.project("GuidesSharedImplicitDiff", [symDef]);
    const doc = project.documents[0], defs = new Map([[symDef.id, symDef]]);
    const u1 = A.instantiate(project, symDef, [0, 0]);
    const u2 = A.instantiate(project, symDef, [10.16, 0]);
    u2.mirror = true; // u1 pin 2 and u2 pin 2 both sit at [5.08, 0]
    const wShared = {id: A.id(), kind: "wire", points: [[5.08, 0], [5.08, 0]], net: "GND", implicitNet: true};
    doc.items.push(u1, u2, wShared);
    assert.ok(A.same(A.pins(u1, symDef, "schematic")[1].at, [5.08, 0]));
    assert.ok(A.same(A.pins(u2, symDef, "schematic")[1].at, [5.08, 0]));
    G.applyPlan(doc, defs, {moves: [{id: u1.id, dx: -5.08, dy: 0}, {id: u2.id, dx: 5.08, dy: 0}]});
    const c = A.connectivity(doc, defs);
    assert.equal(c.byPin.get(u1.id + "/2"), "GND", "different-delta applyPlan keeps GND on U1");
    assert.equal(c.byPin.get(u2.id + "/2"), "GND", "different-delta applyPlan keeps GND on U2");
    A.validate(project);
  }

  // (c) Shared pin + regular wire with different deltas preserves SIG on BOTH U1 and U2.
  {
    const project = A.project("GuidesSharedWireDiff", [symDef]);
    const doc = project.documents[0], defs = new Map([[symDef.id, symDef]]);
    const u1 = A.instantiate(project, symDef, [0, 0]);
    const u2 = A.instantiate(project, symDef, [10.16, 0]);
    u2.mirror = true; // u1 pin 2 and u2 pin 2 both sit at [5.08, 0]
    const wSig = {id: A.id(), kind: "wire", points: [[5.08, 0], [5.08, 7.62]], net: "SIG"};
    doc.items.push(u1, u2, wSig);
    G.applyPlan(doc, defs, {moves: [{id: u1.id, dx: -5.08, dy: 0}, {id: u2.id, dx: 5.08, dy: 0}]});
    const c = A.connectivity(doc, defs);
    assert.equal(c.byPin.get(u1.id + "/2"), "SIG", "different-delta applyPlan keeps regular wire SIG on U1");
    assert.equal(c.byPin.get(u2.id + "/2"), "SIG", "different-delta applyPlan keeps regular wire SIG on U2");
    A.validate(project);
  }

  // (d) Shared pin with identical deltas moves cleanly together without a spurious branch spur.
  {
    const project = A.project("GuidesSharedSameDelta", [symDef]);
    const doc = project.documents[0], defs = new Map([[symDef.id, symDef]]);
    const u1 = A.instantiate(project, symDef, [0, 0]);
    const u2 = A.instantiate(project, symDef, [10.16, 0]);
    u2.mirror = true; // both pin 2s at [5.08, 0]
    const wShared = {id: A.id(), kind: "wire", points: [[5.08, 0], [5.08, 0]], net: "GND", implicitNet: true};
    doc.items.push(u1, u2, wShared);
    const itemsBefore = doc.items.length;
    G.applyPlan(doc, defs, {moves: [{id: u1.id, dx: 5.08, dy: 0}, {id: u2.id, dx: 5.08, dy: 0}]});
    assert.equal(doc.items.length, itemsBefore, "identical-delta applyPlan creates no spurious branch spur");
    assert.ok(A.same(wShared.points[0], [10.16, 0]));
    const c = A.connectivity(doc, defs);
    assert.equal(c.byPin.get(u1.id + "/2"), "GND");
    assert.equal(c.byPin.get(u2.id + "/2"), "GND");
    A.validate(project);
  }
}

// 30. Multi-part mirrorItems() carries netlabels cleanly across swapping pins (both with and without implicit wires).
{
  const symDef = {
    id: "def-mirror-tags",
    name: "MirrorTags",
    prefix: "U",
    value: "MT",
    symbol: {
      shapes: [{kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true}],
      pins: [
        {number: "1", name: "IN", x: -5.08, y: 0, electrical: 0},
        {number: "2", name: "OUT", x: 5.08, y: 0, electrical: 2}
      ]
    }
  };
  for (const withImplicit of [false, true]) {
    const project = A.project("MirrorTags", [symDef]);
    const doc = project.documents[0], defs = new Map([[symDef.id, symDef]]);
    const u1 = A.instantiate(project, symDef, [0, 0]);
    const u2 = A.instantiate(project, symDef, [20.32, 0]);
    const nl1 = {id: A.id(), kind: "netlabel", text: "SIG_A", x: 5.08, y: 0};
    const nl2 = {id: A.id(), kind: "netlabel", text: "SIG_B", x: 25.4, y: 0};
    doc.items.push(u1, u2, nl1, nl2);
    if (withImplicit) {
      doc.items.push({id: A.id(), kind: "wire", points: [[5.08, 0], [5.08, 0]], net: "SIG_A", implicitNet: true});
      doc.items.push({id: A.id(), kind: "wire", points: [[25.4, 0], [25.4, 0]], net: "SIG_B", implicitNet: true});
    }
    SP.mirrorItems(doc, defs, new Set([u1.id, u2.id]), "x", [10.16, 0]);
    const c = A.connectivity(doc, defs);
    assert.equal(c.byPin.get(u1.id + "/2"), "SIG_A", `U1/2 keeps SIG_A (withImplicit=${withImplicit})`);
    assert.equal(c.byPin.get(u2.id + "/2"), "SIG_B", `U2/2 keeps SIG_B (withImplicit=${withImplicit})`);
    assert.equal(c.byPin.get(u1.id + "/1"), undefined, `U1/1 not shorted (withImplicit=${withImplicit})`);
    assert.equal(c.byPin.get(u2.id + "/1"), undefined, `U2/1 not shorted (withImplicit=${withImplicit})`);
    A.validate(project);
  }
}

// 31. CrossProbe, PaletteActions, CommandsHeadless duplicate, SchSimilar, Prefs autoJunctions, and DynamicSymbol settle ignore implicitNet wires.
{
  const {project, doc, defs, def, part, wEp, w7, wIn, pinAt} = makeFixture();
  // CrossProbe.netObjects & compiledNetMembers exclude invisible implicitNet wires (including via net.sources).
  const gndObjs = XP.netObjects(doc, defs, "GND");
  assert.ok(!gndObjs.ids.includes(wEp.id) && !gndObjs.ids.includes(w7.id), "CrossProbe.netObjects excludes implicitNet wires");
  assert.ok(gndObjs.box, "CrossProbe.netObjects still computes pin bounds for GND");
  const compiled = WaffleHierarchy.compile(project);
  const gndCompiled = compiled.nets.find(n => n.name === "GND");
  assert.ok(gndCompiled, "compiled hierarchy contains GND net");
  const members = XP.compiledNetMembers(gndCompiled);
  for (const instMap of members.values()) for (const m of instMap.values()) {
    assert.ok(!m.ids.has(wEp.id) && !m.ids.has(w7.id), "compiledNetMembers excludes implicitNet wires from both net.wires and net.sources");
  }

  // PaletteActions.context does not treat an implicitNet wire as a dangling wire end (including on a hidden pin),
  // nor let it suppress a real dangling end.
  const ep = pinAt("EP");
  const ctx = new Proxy({save() {}, restore() {}, measureText: t => ({width: String(t).length * 6})}, {get: (o, k) => o[k] ?? (() => {})});
  const view = WaffleCanvas.create({getContext: () => ctx, getBoundingClientRect: () => ({width: 800, height: 600})});
  view.fit(doc, defs);
  const mockHost = {doc: () => doc, defs: () => defs, view: () => view, hitAt: () => null, snapAt: p => p, highlight: () => ""};
  const palCtx = PA.context(mockHost, {kind: "schematic", point: ep});
  assert.equal(palCtx.dangling, false, "implicitNet wire on visible pin is not flagged as dangling");
  const hidDef = {
    id: "def-pal-hidden",
    name: "PalHidden",
    prefix: "U",
    value: "PH",
    symbol: {
      shapes: [{kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true}],
      pins: [{number: "1", name: "VDD", x: 5.08, y: 0, electrical: 7, hidden: true}]
    }
  };
  project.library.push(hidDef); defs.set(hidDef.id, hidDef);
  const hidPart = A.instantiate(project, hidDef, [100, 100]);
  const hidPin = A.pins(hidPart, hidDef, "schematic")[0].at;
  const hidImp = {id: A.id(), kind: "wire", points: [hidPin.slice(), hidPin.slice()], net: "VDD", implicitNet: true};
  const dangWire = {id: A.id(), kind: "wire", points: [[80, 80], [90, 80]]};
  const dangImp = {id: A.id(), kind: "wire", points: [[90, 80], [90, 80]], net: "GND", implicitNet: true};
  doc.items.push(hidPart, hidImp, dangWire, dangImp);
  const view2 = WaffleCanvas.create({getContext: () => ctx, getBoundingClientRect: () => ({width: 800, height: 600})});
  view2.fit(doc, defs);
  const mockHost2 = {doc: () => doc, defs: () => defs, view: () => view2, hitAt: () => null, snapAt: p => p, highlight: () => ""};
  const palCtxHid = PA.context(mockHost2, {kind: "schematic", point: hidPin});
  assert.equal(palCtxHid.dangling, false, "implicitNet wire on hidden power pin is not flagged as dangling");
  const palCtx2 = PA.context(mockHost2, {kind: "schematic", point: [90, 80]});
  assert.equal(palCtx2.dangling, true, "implicitNet wire does not mask a real dangling wire end");
  doc.items.splice(doc.items.length - 4, 4);

  // CommandsHeadless duplicate excludes implicitNet wires from reported count/items while still copying them onto the duplicated part.
  const dupRes = CH.run(project, "duplicate", {document_id: doc.id, ids: [part.id], dx: 30.48, dy: 0});
  assert.equal(dupRes.added, 1, "headless duplicate counts only the 1 visible part");
  assert.equal(dupRes.items.length, 1);
  const dupPart = doc.items.find(i => i.id === dupRes.items[0].id);
  assert.equal(A.connectivity(doc, defs).byPin.get(dupPart.id + "/EP"), "GND", "headless duplicate still carries implicitNet wires to copied part");

  // SchSimilar.find excludes implicitNet wires when searching for similar wires.
  const sim = SS.find(project, doc, defs, wIn, {net: "any"});
  assert.deepEqual(sim.map(h => h.id), [wIn.id], "SchSimilar.find excludes implicitNet wires");

  // Prefs.junctions ignores implicitNet wires when placing auto-junctions.
  const crossWire = {id: A.id(), kind: "wire", points: [[ep[0] - 5.08, ep[1]], [ep[0] + 5.08, ep[1]]]};
  doc.items.push(crossWire);
  const prevAuto = Prefs.get("schematic.autoJunctions");
  Prefs.set("schematic.autoJunctions", true);
  try {
    const addedJ = Prefs.junctions(doc, crossWire);
    assert.equal(addedJ.length, 0, "autoJunctions ignores implicitNet wires on a crossing wire");
  } finally {
    Prefs.set("schematic.autoJunctions", prevAuto);
    doc.items.pop();
  }

  // DynamicSymbol.settle ignores implicitNet wires touching a dynamic body edge.
  const pDyn = A.project("DynImplicit", []);
  const dDyn = pDyn.documents[0];
  const {def: dynDef, part: dynPart} = DS.place(pDyn, dDyn, [25.4, 25.4]);
  const pinsBefore = dynDef.dynamic.pins.length;
  const edgePt = A.world([dynDef.dynamic.body[0], 0], dynPart);
  dDyn.items.push({id: A.id(), kind: "wire", points: [edgePt.slice(), edgePt.slice()], net: "GND", implicitNet: true});
  assert.equal(DS.settle(pDyn, dDyn), 0, "DynamicSymbol.settle ignores implicitNet wires on body edge");
  assert.equal(dynDef.dynamic.pins.length, pinsBefore);
  A.validate(project);
}

console.log("PASS implicit power join wires follow part move, rotate, mirror, drag, swap, copy/paste and delete cleanly");
