"use strict";
// A library edit that re-syncs placed parts (WaffleLibrary.updateParts) finishes the schematic wires it
// touched (WaffleWireEdit.finish) for every caller, also those that pass no undo hints (o.touched): the
// MCP create_footprint and create_symbol edits, the symbol wizard's MCP entry point and freezing a dynamic
// connector. Each edit here runs on a part with a wire on a pin, along which an automatic junction no
// longer marks a T; the finish prunes it.
// Fixture: synthetic, built in the test.
const assert = require("node:assert/strict");
for (const m of ["model", "parts", "library-panel", "footprint-wizard", "footprint-editor", "symbol-editor", "sexpr", "symbol-wizard", "dynamic-symbol", "wire-edit"])
  require(require("../support/app-source-paths.cjs").appFile(m));
const A = Waffle, L = WaffleLibrary, WE = WaffleWireEdit, g = 2.54;
const defsOf = p => new Map(p.library.map(d => [d.id, d]));

// A wire from the part's pin `number` away from its body, and an automatic dot on that wire left behind
// when the T's stem went without a finish. Returns a check that the dot is gone.
function orphanDot(p, sch, part, number = "1") {
  const defs = defsOf(p), at = A.pins(part, defs.get(part.def), "schematic").find(x => x.number === number).at;
  const sx = Math.sign(at[0] - part.x) || 1, sy = Math.abs(at[0] - part.x) > Math.abs(at[1] - part.y) ? 0 : Math.sign(at[1] - part.y) || 1;
  const step = sy ? [0, sy * g] : [sx * g, 0], far = k => [at[0] + k * step[0], at[1] + k * step[1]];
  const lead = {id: A.id(), kind: "wire", points: [at.slice(), far(8)]}, stem = {id: A.id(), kind: "wire", points: [far(5), [far(5)[0] + step[1] * 2, far(5)[1] + step[0] * 2]]};
  sch.items.push(lead, stem);
  WE.finish(sch, defs, [lead, stem]);
  const dot = sch.items.find(i => i.kind === "junction" && A.same([i.x, i.y], far(5)));
  assert.ok(dot, "the T has its automatic dot");
  A.takeItems(sch, new Set([stem.id]));
  return label => assert.ok(!sch.items.includes(dot), label + ": the edit finishes the wires of the parts it updated");
}

{
  const p = A.project("Footprint", WaffleParts.catalogue), sch = p.documents.find(d => d.kind === "schematic");
  const made = L.createFootprint(p, {family: "chip", preset: "0603", prefix: "R", value: "1k"}).def;
  const part = A.instantiate(p, made, [20 * g, 20 * g]); sch.items.push(part);
  const gone = orphanDot(p, sch, part);
  L.createFootprint(p, {family: "chip", preset: "0805", replace_def_id: made.id});
  gone("create_footprint over a placed definition");
}
{
  const p = A.project("Symbol", []), sch = p.documents.find(d => d.kind === "schematic");
  const made = L.createSymbol(p, {name: "Reg", pins: "1\tVIN\tpower\n2\tGND\tpower\n3\tVOUT\toutput"}).def;
  const part = A.instantiate(p, made, [20 * g, 20 * g]); sch.items.push(part);
  const gone = orphanDot(p, sch, part);
  L.createSymbol(p, {def_id: made.id, pins: "1\tVIN\tpower\n2\tGND\tpower\n3\tVOUT\toutput\n4\tEN\tinput"});
  gone("create_symbol over a placed definition");
}
{
  const p = A.project("Wizard", WaffleParts.catalogue), sch = p.documents.find(d => d.kind === "schematic"), W = WaffleSymbolWizard;
  const ctx = {mutable: () => p, touched: () => {}};
  const id = W.headless({table: W.SAMPLES.ldo.text, name: "LDO"}, ctx).def_id, made = p.library.find(d => d.id === id);
  const part = A.instantiate(p, made, [20 * g, 20 * g]); sch.items.push(part);
  const gone = orphanDot(p, sch, part);
  W.headless({table: W.SAMPLES.ldo.text, def_id: made.id, layout: "package"}, ctx);
  gone("the symbol wizard's MCP rebuild");
}
{
  const p = A.project("Dynamic", []), sch = p.documents.find(d => d.kind === "schematic"), DS = WaffleDynamicSymbol;
  DS.headless(p, {op: "place", x: 20 * g, y: 20 * g});
  const def = p.library[0], part = sch.items.find(i => i.kind === "part"), x0 = part.x + def.dynamic.body[0];
  sch.items.push({id: A.id(), kind: "wire", points: [[x0 - 2 * g, part.y], [x0, part.y]]});
  DS.headless(p, {op: "settle"});
  const gone = orphanDot(p, sch, part);
  DS.headless(p, {op: "freeze", designator: part.ref});
  gone("freezing a dynamic connector");
}
{
  // Wires passing over a pin end are joined to it and get its dot (#456). A library edit (here as the MCP
  // edits make it, with no undo hints) that moves the pin along one of them takes the dot along: the old one
  // goes, as the crossing left behind is bare, and the pin's new end on the wire gets one.
  const R = WaffleParts.catalogue.find(d => d.id === "std-r"), def = {...A.clone(R), id: "lib-r"};
  const p = A.project("Pass over", [def]), sch = p.documents.find(d => d.kind === "schematic");
  const part = A.instantiate(p, def, [20 * g, 20 * g]); sch.items.push(part);
  const [x, y] = [20 * g - 5.08, 20 * g], H = {id: A.id(), kind: "wire", points: [[x - 2 * g, y], [x + g, y]]}, V = {id: A.id(), kind: "wire", points: [[x, y - 2 * g], [x, y + 2 * g]]};
  sch.items.push(H, V);
  WE.finish(sch, defsOf(p), [H, V]);
  const dots = () => sch.items.filter(i => i.kind === "junction").map(j => [j.x, j.y, j.auto]);
  assert.deepEqual(dots(), [[x, y, true]]);
  const moved = A.clone(def);
  moved.symbol.pins[0].x = -7.62; moved.symbol.shapes[0].points[0] = [-7.62, 0];
  L.replaceDef(p, moved);
  const nets = A.connectivity(sch, defsOf(p)).byWire;
  assert.deepEqual([dots(), nets.get(H.id) === nets.get(V.id)], [[[x - g, y, true]], false], "the dot follows the pin; the crossing it left is bare");
}
{
  // An edit that moves no pin (here the description) places no dot, though a wire passes over a pin end of
  // each placed part, as a file opened without them has it.
  const def = {...A.clone(WaffleParts.catalogue.find(d => d.id === "std-r")), id: "lib-r"}, p = A.project("No-op", [def]), sch = p.documents.find(d => d.kind === "schematic");
  for (let k = 0; k < 3; k++) {
    const part = A.instantiate(p, def, [k * 20 * g, 0]), at = A.pins(part, def, "schematic")[0].at;
    sch.items.push(part, {id: A.id(), kind: "wire", points: [[at[0], at[1] - 3 * g], [at[0], at[1] + 3 * g]]});
  }
  L.replaceDef(p, {...A.clone(def), description: "only the description changed"});
  assert.deepEqual(sch.items.filter(i => i.kind === "junction"), [], "a library edit that moves no pin places no dot");
}
console.log("PASS library edits finish the wires of the parts they update, with or without undo hints");
