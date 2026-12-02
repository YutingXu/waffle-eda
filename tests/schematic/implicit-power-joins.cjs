"use strict";
// Regression tests for issue #280: zero-length implicitNet power join wires
// must move, rotate, mirror, swap, copy/paste, undo and delete with the part
// they belong to without stealing wires shared with stationary contacts.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of [
  "model", "parts", "sch-objects", "spatial", "placement",
  "paste-plan", "edit-selection", "sch-place", "smart-guides",
  "component-swap", "atrium-api"
]) require(appFile(name + ".js"));

const A = Waffle;
const ES = WaffleEditSelection;
const SP = WaffleSchPlace;
const G = WaffleGuides;
const SW = WaffleSwap;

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

console.log("PASS implicit power join wires follow part move, rotate, mirror, drag, swap, copy/paste and delete cleanly");
