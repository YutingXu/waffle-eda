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
console.log("PASS library edits finish the wires of the parts they update, with or without undo hints");
