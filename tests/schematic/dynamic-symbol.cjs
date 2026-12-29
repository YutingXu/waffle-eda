"use strict";
// Dynamic symbols (dynamic-symbol.js): a placeholder connector gains a pin where a wire meets
// its body edge, pins take net-label names, rename and reorder in place, the header footprint
// follows the pin count, and freeze() turns it into a normal library symbol.
// Fixture: synthetic, built in the test.
const assert = require("node:assert/strict");
for (const m of ["model", "parts", "sch-objects", "hierarchy", "rules", "messages", "erc", "library-panel", "footprint-wizard", "dynamic-symbol"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const A = Waffle, DS = WaffleDynamicSymbol;
const defsOf = q => new Map(q.library.map(d => [d.id, d]));
const near = (a, b) => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;

const p = A.project("Dynamic", []), sch = p.documents[0];
const {def, part} = DS.place(p, sch, [20.3, 20.4]);
assert.ok(DS.isDynamic(def) && def.dynamic.pins.length === 0);
assert.deepEqual([part.x, part.y], [20.32, 20.32], "placed on the sheet's 1.27 mm snap grid");
assert.equal(part.ref, "J1");
assert.equal(def.footprint.pads.length, 1, "a one-pin header until pins exist");
A.validate(p);
const wire = (...pts) => { const w = {id: A.id(), kind: "wire", points: pts}; sch.items.push(w); return w; };
const defs = () => new Map(p.library.map(d => [d.id, d]));

// 1. A wire ending on the left edge adds pin 1 there; its net label names it.
const [x0, y0, x1, y1] = def.dynamic.body;
assert.ok(x0 < 0 && y0 < 0 && x1 > 0 && y1 > 0);
const leftX = part.x + x0, rightX = part.x + x1;
wire([5.08, 17.78], [leftX, 17.78]);
sch.items.push({id: A.id(), kind: "netlabel", text: "SDA", x: 7.62, y: 17.78});
assert.equal(DS.settle(p, sch) > 0, true);
assert.equal(def.dynamic.pins.length, 1);
let pin = def.symbol.pins[0];
assert.equal(pin.number, "1"); assert.equal(pin.name, "SDA", "named from the net label");
assert.equal(pin.orientation, "left");
assert.ok(near(A.pins(part, def, "schematic")[0].at, [leftX, 17.78]), "the pin tip sits on the wire end");
assert.equal(A.connectivity(sch, defs()).byPin.get(part.id + "/1"), "SDA", "the wire connects to the new pin");
assert.equal(DS.settle(p, sch), 0, "settling again changes nothing");

// 2. An unlabeled wire on the right edge: sequential name; the footprint tracks the count.
const w2 = wire([rightX, 22.86], [35.56, 22.86]);
DS.settle(p, sch);
assert.deepEqual(def.dynamic.pins.map(x => [x.number, x.name, x.orientation]), [["1", "SDA", "left"], ["2", "2", "right"]]);
assert.equal(def.footprint.pads.length, 2, "1×2 header");
assert.match(def.footprint.name, /^HDRV2/, "IPC wizard header family");
// A label added later renames the auto-named pin.
sch.items.push({id: A.id(), kind: "netlabel", text: "SCL", x: 30.48, y: 22.86});
DS.settle(p, sch);
assert.equal(def.dynamic.pins[1].name, "SCL");
// Wire ends inside the body, at a corner or away from it add nothing.
wire([leftX, part.y + y0], [leftX - 5, part.y + y0]);   // corner
wire([part.x, part.y], [part.x + 1.27, part.y]);       // inside
DS.settle(p, sch);
assert.equal(def.dynamic.pins.length, 2);

// 3. Rename and reorder in place (wires stay where they are).
DS.rename(p, def.id, "2", "CLK");
assert.equal(def.dynamic.pins.find(x => x.number === "2").name, "CLK");
assert.ok(!def.dynamic.pins.find(x => x.number === "2").auto, "a renamed pin keeps its name");
DS.reorder(p, def.id, ["2", "1"]);
assert.deepEqual(def.dynamic.pins.map(x => [x.number, x.name]), [["1", "CLK"], ["2", "SDA"]]);
assert.ok(near([def.dynamic.pins[0].x, def.dynamic.pins[0].y], [x1, 22.86 - part.y]), "the renumbered pin keeps its position");
assert.equal(A.connectivity(sch, defs()).byWire.get(w2.id), "SCL", "the wire is still connected");
DS.setRows(p, def.id, 2);
assert.equal(def.footprint.pads.length, 2); assert.match(def.footprint.name, /2X1/);
A.validate(p);

// 4. Rotated parts: the edge is found in symbol coordinates.
{
  const q = A.project("Rot", []), s = q.documents[0], r = DS.place(q, s, [0, 0], {height: 4});
  r.part.angle = 90;
  // Left edge (x = x0) of a part turned 90° lies along y = x0 in world coordinates.
  const e = A.world([r.def.dynamic.body[0], 0], r.part);
  s.items.push({id: A.id(), kind: "wire", points: [[e[0], e[1] - 5.08], e]});
  DS.settle(q, s);
  assert.equal(r.def.dynamic.pins.length, 1);
  assert.equal(r.def.dynamic.pins[0].orientation, "left");
}

// 5. Many pins grow the body; the pin limit holds.
{
  const q = A.project("Grow", []), s = q.documents[0], r = DS.place(q, s, [0, 0], {height: 2});
  const b0 = r.def.dynamic.body.slice();
  for (let i = 0; i < 6; i++) {
    const b = r.def.dynamic.body, y = b[1] + 2.54 * (i + 1);
    if (y >= b[3]) break;
    s.items.push({id: A.id(), kind: "wire", points: [[b[0] - 5.08, y], [b[0], y]]});
    DS.settle(q, s);
  }
  assert.ok(r.def.dynamic.body[3] > b0[3], "the body grew downward to keep a free slot");
  assert.ok(r.def.dynamic.pins.length >= 2);
}

// 6. Freeze: a normal library symbol with the same pins, through WaffleLibrary.replaceDef.
const frozen = DS.freeze(p, def.id);
assert.equal(frozen.id, def.id);
const lib = p.library.find(d => d.id === def.id);
assert.equal(lib.dynamic, undefined);
assert.equal(lib.name, "Connector 2 pins");
assert.deepEqual(lib.symbol.pins.map(x => [x.number, x.name]), [["1", "CLK"], ["2", "SDA"]]);
assert.equal(WaffleLibrary.validateDef(lib).ok, true, WaffleLibrary.validateDef(lib).errors.join("; "));
assert.equal(A.connectivity(sch, defs()).byPin.get(part.id + "/2"), "SDA", "connections survive the freeze");
DS.settle(p, sch);
assert.equal(lib.symbol.pins.length, 2, "a frozen symbol no longer grows");
assert.throws(() => DS.rename(p, def.id, "1", "X"), /not a dynamic connector/);
A.validate(p);

// 7. Headless (MCP run_command dynamic_symbol / list_dynamic_connectors).
{
  const q = A.project("Headless", []);
  let r = DS.headless(q, {op: "place", x: 10, y: 10});
  assert.equal(r.designator, "J1"); assert.equal(r.dynamic, true);
  const b = q.library[0].dynamic.body;
  q.documents[0].items.push({id: A.id(), kind: "wire", points: [[10 + b[0] - 5, 10.16], [10.16 + b[0], 10.16]]});
  r = DS.headless(q, {op: "settle"});
  assert.equal(r.connectors[0].pins.length, 1);
  r = DS.headless(q, {op: "rename", designator: "J1", number: "1", name: "TX"});
  assert.equal(r.pins[0].name, "TX");
  r = DS.headless(q, {op: "freeze", designator: "J1"});
  assert.equal(r.dynamic, false);
  assert.deepEqual(DS.headless(q, {op: "list"}).connectors, []);
  assert.throws(() => DS.headless(q, {op: "freeze", def_id: "nope"}), /def_id nope is no library definition/);
}

// 8. The sheet's snap grid places the connector and its parts (issue 379); the body keeps its 2.54 mm
// sizes and growth, so pins stay where their wires are. Editor (place) and MCP (headless) share the rule.
{
  const sheet = o => { const q = A.project("Grid", []); Object.assign(q.documents[0], o); q.documents.splice(1, 0, Object.assign(A.sheet("schematic", "Sheet 2"), o)); return q; };
  const pinsAt = (q, part) => A.pins(part, q.library.find(d => d.id === part.def), "schematic").map(x => [x.number, x.at]);
  // A 1.27 mm sheet: the pointer's grid point, not the nearest 2.54 mm one; the edges stay on the sheet grid.
  {
    const q = sheet({grid: 1.27}), s = q.documents[0], {def, part} = DS.place(q, s, [29.3, 31.7]);
    assert.deepEqual([part.x, part.y], [29.21, 31.75], "on the 1.27 mm grid at the pointer");
    // The edges, as the wire tool reaches them: on the sheet grid.
    const left = 24.13, top = 24.13;
    assert.ok(near([part.x + def.dynamic.body[0], part.y + def.dynamic.body[1]], [left, top]));
    // Wires ending on the sheet grid at the left edge, 2.54 mm apart, until the body has grown twice.
    const h0 = def.dynamic.body[3], wires = [];
    for (let k = 1; k <= 7; k++) {
      const w = {id: A.id(), kind: "wire", points: [[left - 7.62, top + 2.54 * k], [left, top + 2.54 * k]]};
      s.items.push(w); wires.push(w);
      const before = pinsAt(q, part);
      DS.settle(q, s);
      assert.equal(def.dynamic.pins.length, k, "wire " + k + " adds a pin");
      assert.deepEqual(pinsAt(q, part).slice(0, before.length), before, "growing moves no pin");
    }
    assert.ok(def.dynamic.body[3] >= h0 + 2 * 2.54 - 1e-9, "the body grew in 2.54 mm steps");
    const net = A.connectivity(s, defsOf(q));
    for (const [i, w] of wires.entries()) assert.equal(net.byPin.get(part.id + "/" + (i + 1)), net.byWire.get(w.id), "wire " + (i + 1) + " stays on its pin");
    assert.deepEqual(WaffleERC.offGrid(s, s.items, defsOf(q)), [], "no off-grid pin or wire");
    const gate = DS.addPart(q, def.id, q.documents[1], [70.0, 31.8]);
    assert.deepEqual([gate.x, gate.y], [69.85, 31.75], "a new part follows the sheet grid too");
  }
  // A 1 mm sheet, and the MCP operations.
  {
    const q = sheet({grid: 1});
    let r = DS.headless(q, {op: "place", x: 33.4, y: 36.8});
    const part = q.documents[0].items.find(i => i.id === r.part_id);
    assert.deepEqual([part.x, part.y], [33, 37], "on the 1 mm grid");
    r = DS.headless(q, {op: "add_part", designator: r.designator, document_id: q.documents[1].id, x: 43.2, y: 37.1});
    const gate = q.documents[1].items.find(i => i.id === r.part_id);
    assert.deepEqual([gate.x, gate.y], [43, 37]);
  }
  // Snap off: the connector goes where the pointer is, as other parts do.
  {
    const q = sheet({grid: 1.27, snapGridOn: false}), {part} = DS.place(q, q.documents[0], [33.37, 37.91]);
    assert.deepEqual([part.x, part.y], [33.37, 37.91]);
  }
  // A connector placed under the old rule (2.54 mm grid) on a 1.27 mm sheet: nothing moves when the sheet is
  // settled again, its next part follows the sheet grid, and a new wire on its edge still adds a pin.
  {
    const q = sheet({grid: 1.27}), s = q.documents[0], {def, part} = DS.place(q, s, [0, 0]);
    Object.assign(part, {x: 30.48, y: 33.02});
    const left = part.x + def.dynamic.body[0], top = part.y + def.dynamic.body[1];
    for (const k of [1, 2]) s.items.push({id: A.id(), kind: "wire", points: [[left - 5.08, top + 2.54 * k], [left, top + 2.54 * k]]});
    DS.settle(q, s);
    const saved = JSON.stringify(q), pins = pinsAt(q, part);
    assert.equal(DS.settle(q, s), 0); assert.equal(JSON.stringify(q), saved, "settling again changes nothing");
    const gate = DS.addPart(q, def.id, q.documents[1], [39.4, 31.7]);
    assert.deepEqual([gate.x, gate.y], [39.37, 31.75]);
    s.items.push({id: A.id(), kind: "wire", points: [[left - 5.08, top + 2.54 * 3 + 1.27], [left, top + 2.54 * 3 + 1.27]]});
    DS.settle(q, s);
    assert.equal(def.dynamic.pins.length, 3, "a wire on the 1.27 mm grid adds a pin");
    assert.deepEqual(pinsAt(q, part).slice(0, 2), pins, "the old pins stay");
  }
}

// The real editor's active- and background-sheet settle paths run in scripts/test-undo-editor.cjs.
require(require("../support/app-source-paths.cjs").appFile("edit-selection.js"));
{
  const q = A.project("Paste dynamic", []), s = q.documents[0];
  const {def, part} = DS.place(q, s, [0, 0], {height:6, width:4});
  const x0 = def.dynamic.body[0];
  s.items.push({id:A.id(), kind:"wire", points:[[part.x + x0 - 5, part.y], [part.x + x0, part.y]]});
  DS.settle(q, s);
  assert.equal(def.dynamic.pins.length, 1);
  const defs = new Map(q.library.map(d => [d.id, d]));
  const clip = WaffleEditSelection.capture(s, defs, new Set([part.id]));
  const plan=WaffleEditSelection.prepare(q,s,clip,defs);
  assert.notEqual(plan.items[0].def,part.def);
  assert.ok(plan.defs.get(plan.items[0].def)?.dynamic);
  plan.commit([30,0]);
  const copy = s.items.find(i => i.kind === "part" && i.id !== part.id);
  const edge = [copy.x + def.dynamic.body[2], copy.y + 2.54];
  s.items.push({id:A.id(), kind:"wire", points:[edge, [edge[0] + 8, edge[1]]]});
  DS.settle(q, s);
  assert.equal(def.dynamic.pins.length, 1, "wiring a pasted copy must not add a pin to the original connector");
  const copiedDef=q.library.find(row=>row.id===copy.def);
  assert.equal(copiedDef.dynamic.pins.length,2);
  assert.equal(copiedDef.footprint.pads.length,2);
  const current=new Map(q.library.map(d=>[d.id,d])), cut=WaffleEditSelection.capture(s,current,new Set([copy.id]),true);
  s.items=s.items.filter(i=>i!==copy);
  const restored=WaffleEditSelection.prepare(q,s,cut,current);
  assert.equal(restored.items[0].id,copy.id);
  assert.equal(restored.items[0].def,copy.def);
  restored.commit([copy.x,copy.y]);
  assert.equal(q.library.length,2);
}

// 9. Dynamic connector body edges as schematic wire snap targets (issue #379, Option A):
// Works on every grid (1.0 mm, 0.5 mm, 1.27 mm, 2.54 mm / 100 mil, and snap OFF), across
// rotations (0/90/180/270), mirroring (flipX & flipY), multi-gate, locked, hidden channels,
// grown body bounds, wire endpoint drag, and headless/MCP addWire.
{
  const {load, mockCanvas} = require("./support/helpers.cjs");
  load(["pcb-appearance", "spatial", "canvas", "wire-edit", "sch-author"]);
  const {view} = mockCanvas();
  const makeSheet = (name, props) => {
    const q = A.project(name, []), s = q.documents[0];
    Object.assign(s, {electricalGrid: 1.016, electricalGridOn: true}, props);
    return {q, s};
  };

  // 9a. 1.0 mm grid: left edge at 27.92 mm is off the 1.0 mm grid, yet wire snapping lands on it
  // with Y aligned to the 1.0 mm grid, and settle() adds a pin there.
  {
    const {q, s} = makeSheet("Snap1mm", {grid: 1.0});
    const {def, part} = DS.place(q, s, [33.4, 36.8]);
    assert.deepEqual([part.x, part.y], [33, 37]);
    const leftX = part.x + def.dynamic.body[0]; // 27.92
    const topY = part.y + def.dynamic.body[1];  // 29.38
    const defs = defsOf(q);
    view.fit(s, defs);

    const p1 = view.snapPoint(s, defs, [leftX - 0.35, 34.2]);
    assert.ok(near(p1, [leftX, 34]), "1.0 mm grid snaps to left body edge with Y on 1 mm grid");
    assert.equal(DS.onEdge(part, def, p1), true);
    s.items.push({id: A.id(), kind: "wire", points: [[15, 34], p1]});
    assert.equal(DS.settle(q, s) > 0, true);
    assert.equal(def.dynamic.pins.length, 1);
    assert.equal(def.dynamic.pins[0].orientation, "left");
    assert.ok(near(A.pins(part, def, "schematic")[0].at, [leftX, 34]));
    assert.equal(A.connectivity(s, defsOf(q)).byPin.get(part.id + "/1"), A.connectivity(s, defsOf(q)).byWire.get(s.items.at(-1).id));

    // Existing pin retains higher priority than body edge when cursor is within capture range of pin 1.
    const nearPin = view.snapPoint(s, defs, [leftX - 0.2, 34.4]);
    assert.ok(near(nearPin, [leftX, 34]), "existing pin wins over body edge");

    // Corner and outside-corner positions do not snap onto corners.
    const onCorner = view.snapPoint(s, defs, [leftX, topY]);
    assert.equal(DS.onEdge(part, def, onCorner), false, "exact corner is not snapped as a body edge");
    const outCorner = view.snapPoint(s, defs, [leftX - 0.4, topY - 0.4]);
    assert.deepEqual(outCorner, [28, 29], "outside corner falls back to grid");

    // Electrical grid OFF disables body-edge magnetic snap (falls back to grid).
    s.electricalGridOn = false;
    assert.deepEqual(view.snapPoint(s, defs, [leftX - 0.35, 36.2]), [28, 36], "electricalGridOn=false disables edge snap");
    s.electricalGridOn = true;

    // dynamicEdge: false disables body-edge snap (used for non-wire placement tools).
    assert.deepEqual(view.snapPoint(s, defs, [leftX - 0.35, 36.2], {dynamicEdge: false}), [28, 36]);

    // Hidden channel item (opts.hide) is skipped.
    assert.deepEqual(view.snapPoint(s, defs, [leftX - 0.35, 36.2], {hide: new Set([part])}), [28, 36]);

    // Locked dynamic connector still accepts wire edge snap and settles cleanly.
    part.locked = true;
    const pLocked = view.snapPoint(s, defs, [leftX - 0.3, 36.1]);
    assert.ok(near(pLocked, [leftX, 36]), "locked dynamic connector edge still snaps");
    s.items.push({id: A.id(), kind: "wire", points: [[15, 36], pLocked]});
    assert.equal(DS.settle(q, s) > 0, true);
    assert.equal(def.dynamic.pins.length, 2);

    // Body growth: wiring near bottom grows the body; the newly grown edge immediately snaps.
    const oldBottom = part.y + def.dynamic.body[3]; // 44.62
    const pNearBot = view.snapPoint(s, defs, [leftX - 0.2, 43.1]);
    assert.ok(near(pNearBot, [leftX, 43]));
    s.items.push({id: A.id(), kind: "wire", points: [[15, 43], pNearBot]});
    DS.settle(q, s);
    assert.ok(part.y + def.dynamic.body[3] > oldBottom + 2, "body grew downward");
    view.invalidate(s, [part]);
    const pGrown = view.snapPoint(s, defsOf(q), [leftX - 0.2, 46.1]);
    assert.ok(near(pGrown, [leftX, 46]), "newly grown edge region snaps immediately");

    // Wire endpoint drag (WaffleWireEdit.begin) onto body edge on 1.0 mm grid.
    const dragWire = {id: A.id(), kind: "wire", points: [[15, 38], [22, 38]]};
    s.items.push(dragWire);
    const snapFn = at => view.snapPoint(s, defsOf(q), at, {grid: true, exclude: dragWire.id});
    const seg = WaffleWireEdit.begin(s, dragWire, defsOf(q), [22, 38], null, {tolerance: 1, snap: snapFn});
    dragWire.points = seg.pointsAt([leftX - 0.3, 38.2], A.snapStep(s));
    assert.ok(near(dragWire.points.at(-1), [leftX, 38]), "wire endpoint drag snaps onto body edge");
    assert.equal(DS.settle(q, s) > 0, true);
    assert.ok(def.dynamic.pins.some(pin => near(A.world([pin.x, pin.y], part), [leftX, 38])));

    // Headless / MCP WaffleSchAuthor.addWire onto body edge on 1.0 mm grid.
    const wExact = WaffleSchAuthor.addWire(q, {sheet: s.id, points: [[15, 40], [leftX, 40]]});
    assert.ok(near(wExact.points.at(-1), [leftX, 40]), "addWire preserves exact dynamic edge point on 1 mm grid");
    const wGrid = WaffleSchAuthor.addWire(q, {sheet: s.id, from: {x: 15, y: 41}, to: {x: 28, y: 41}});
    assert.ok(near(wGrid.points.at(-1), [leftX, 41]), "addWire snaps nearest 1 mm grid endpoint onto dynamic edge");
    const wAway = WaffleSchAuthor.addWire(q, {sheet: s.id, points: [[15, 42], [26, 42]]});
    assert.deepEqual(wAway.points.at(-1), [26, 42], "addWire does not pull endpoints a full grid step away");
    DS.settle(q, s);
    assert.ok(def.dynamic.pins.some(pin => near(A.world([pin.x, pin.y], part), [leftX, 40])));
    assert.ok(def.dynamic.pins.some(pin => near(A.world([pin.x, pin.y], part), [leftX, 41])));

    // Existing wire endpoints and wire segments take priority over nearby dynamic connector edges in addWire.
    {
      const {q: qw, s: sw} = makeSheet("AddWirePriority", {grid: 1.0});
      const {def: dw, part: pw} = DS.place(qw, sw, [33, 37]);
      const lx = pw.x + dw.dynamic.body[0]; // 27.92
      // Existing wire ending at [28, 34] (0.08 mm from left edge) and vertical segment passing through [28, 36].
      sw.items.push(
        {id: A.id(), kind: "wire", points: [[28, 30], [28, 34]]},
        {id: A.id(), kind: "wire", points: [[28, 35], [28, 39]]}
      );
      const joinEnd = WaffleSchAuthor.addWire(qw, {sheet: sw.id, points: [[15, 34], [28, 34]]});
      assert.deepEqual(joinEnd.points.at(-1), [28, 34], "addWire keeps wire-to-wire endpoint join over nearby dynamic edge");
      const joinSeg = WaffleSchAuthor.addWire(qw, {sheet: sw.id, points: [[15, 36], [28, 36]]});
      assert.deepEqual(joinSeg.points.at(-1), [28, 36], "addWire keeps wire-to-wire T-junction over nearby dynamic edge");
      assert.equal(joinSeg.junctions.length, 1, "T-junction created on existing vertical wire");
      assert.equal(DS.settle(qw, sw), 0, "no stray dynamic pin created when joining existing wires");
      assert.equal(dw.dynamic.pins.length, 0);
      // Explicit exact dynamic-edge coordinate still lands on the dynamic connector even beside an existing wire.
      const exactEdge = WaffleSchAuthor.addWire(qw, {sheet: sw.id, points: [[15, 37], [lx, 37]]});
      assert.ok(near(exactEdge.points.at(-1), [lx, 37]), "explicit exact edge point still connects to dynamic connector");
      assert.equal(DS.settle(qw, sw) > 0, true);
      assert.equal(dw.dynamic.pins.length, 1);
    }

    // ERC: connected wires to dynamic pins have zero unconnectedPins on J1.
    const erc = WaffleERC.run(q);
    assert.equal(erc.messages.filter(m => m.check === "unconnectedPins" && m.ref === part.ref).length, 0);
  }

  // 9b. 0.5 mm grid and snap OFF (snapGridOn: false).
  {
    const {q, s} = makeSheet("Snap05mm", {grid: 0.5});
    const {def, part} = DS.place(q, s, [30.2, 40.3]);
    assert.deepEqual([part.x, part.y], [30, 40.5]);
    const leftX = part.x + def.dynamic.body[0]; // 24.92
    const defs = defsOf(q);
    view.fit(s, defs);

    const p05 = view.snapPoint(s, defs, [leftX - 0.25, 38.4]);
    assert.ok(near(p05, [leftX, 38.5]), "0.5 mm grid snaps along edge to 0.5 mm");
    s.items.push({id: A.id(), kind: "wire", points: [[15, 38.5], p05]});
    DS.settle(q, s);
    assert.equal(def.dynamic.pins.length, 1);

    // Snap OFF: cursor coordinate along edge is preserved, snapped perpendicularly onto edge.
    s.snapGridOn = false;
    const pFree = view.snapPoint(s, defsOf(q), [leftX - 0.25, 42.37]);
    assert.ok(near(pFree, [leftX, 42.37]), "snap OFF snaps perpendicularly onto edge at cursor Y");
    s.items.push({id: A.id(), kind: "wire", points: [[15, 42.37], pFree]});
    DS.settle(q, s);
    assert.equal(def.dynamic.pins.length, 2);
    assert.ok(near(A.pins(part, def, "schematic")[1].at, [leftX, 42.37]));
  }

  // 9c. 2.54 mm (100 mil Altium) and 1.27 mm grids: edge snap works mid-way between 2.54 mm grid
  // lines even when electricalGrid (1.016 mm) < half grid step (1.27 mm), and ERC offGrid stays clean.
  for (const grid of [2.54, 1.27]) {
    const {q, s} = makeSheet("Snap" + grid, {grid});
    const {def, part} = DS.place(q, s, [20.32, 20.32]);
    const leftX = part.x + def.dynamic.body[0]; // 15.24
    const defs = defsOf(q);
    view.fit(s, defs);
    // Probe 1.20 mm below y=20.32 (20.32 - 1.20 = 19.12): perpendicular dist 0.1 mm <= 1.016 mm.
    const probeY = grid === 2.54 ? 20.32 - 1.20 : 20.32 - 0.55;
    const expectedY = A.snap(probeY, grid);
    const snapped = view.snapPoint(s, defs, [leftX - 0.1, probeY]);
    assert.ok(near(snapped, [leftX, expectedY]), grid + " mm grid snaps edge mid-span");
    s.items.push({id: A.id(), kind: "wire", points: [[leftX - 5.08, expectedY], snapped]});
    DS.settle(q, s);
    assert.equal(def.dynamic.pins.length, 1);
    assert.deepEqual(WaffleERC.offGrid(s, s.items, defsOf(q)), [], grid + " mm grid stays 0 off-grid in ERC");
  }

  // 9d. All 4 rotations (0/90/180/270) × mirroring (unmirrored & mirrored, covering flipX and flipY) on 1.0 mm grid.
  for (const angle of [0, 90, 180, 270]) {
    for (const mirror of [false, true]) {
      const {q, s} = makeSheet(`Orient_${angle}_${mirror}`, {grid: 1.0});
      const {def, part} = DS.place(q, s, [33, 37]);
      part.angle = angle;
      if (mirror) part.mirror = true;
      const defs = defsOf(q);
      view.fit(s, defs);
      // Probe near the transformed local "left" edge midpoint (perturbed perpendicularly outward by 0.25 mm).
      const mid = A.world([def.dynamic.body[0], 0], part);
      const out = A.world([def.dynamic.body[0] - 0.25, 0.3], part);
      const snapped = view.snapPoint(s, defs, out);
      assert.equal(DS.onEdge(part, def, snapped), true, `angle=${angle} mirror=${mirror} snaps onto edge`);
      s.items.push({id: A.id(), kind: "wire", points: [[mid[0] - 10, mid[1] - 10], snapped]});
      DS.settle(q, s);
      assert.equal(def.dynamic.pins.length, 1, `angle=${angle} mirror=${mirror} adds pin`);
      assert.equal(def.dynamic.pins[0].orientation, "left", `angle=${angle} mirror=${mirror} keeps local left orientation`);
      assert.ok(near(A.pins(part, def, "schematic")[0].at, snapped));
    }
  }

  // 9e. Multi-gate dynamic connector: second gate on Sheet 2 snaps independently on its own sheet grid.
  {
    const {q, s} = makeSheet("MultiGateSnap", {grid: 1.0});
    const s2 = Object.assign(A.sheet("schematic", "Sheet 2"), {grid: 0.5, electricalGrid: 1.016, electricalGridOn: true});
    q.documents.splice(1, 0, s2);
    const {def} = DS.place(q, s, [20, 20]);
    const gate2 = DS.addPart(q, def.id, s2, [40, 40]);
    const rightX = gate2.x + def.dynamic.body[2]; // 45.08
    const defs = defsOf(q);
    view.fit(s2, defs);
    const snapped = view.snapPoint(s2, defs, [rightX + 0.2, 41.4]);
    assert.ok(near(snapped, [rightX, 41.5]), "multi-gate part on Sheet 2 snaps on Sheet 2's 0.5 mm grid");
    s2.items.push({id: A.id(), kind: "wire", points: [snapped, [55, 41.5]]});
    DS.settle(q, s2);
    assert.equal(def.dynamic.pins.length, 1);
    assert.equal(def.dynamic.pins[0].part, 2);
    assert.equal(def.dynamic.pins[0].orientation, "right");
  }
}

console.log("dynamic symbols ok");
