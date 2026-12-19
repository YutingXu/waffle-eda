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

console.log("dynamic symbols ok");
