"use strict";
// The KiCad schematic census rules (tests/e2e/census-kicad-sch.cjs) can fail. Each case imports a
// vendored .kicad_sch design, breaks one held value in the model or one Import Report reference, and
// expects the row that accounts for it to turn from passing to lost.
//
// It also proves that an approximated Import Report entry excuses only the fields its reason names:
// U1's unit 2 carries "Hidden power pins use generated named wires…", which says nothing about its
// mirror, rotation or position, so changing those must still fail.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const root = path.join(__dirname, "../..");
require("../e2e/modules.cjs").load(root);
const Census = require("../e2e/census-kicad-sch.cjs");
const {references} = require("../e2e/census-report.cjs");

const FIXTURES = Object.fromEntries(Census.FIXTURES.map(f => [f.id, f.files.map(p => ({name:path.basename(p), bytes:new Uint8Array(fs.readFileSync(path.join(root, p)))}))]));
const entriesOf = Object.fromEntries(Object.entries(FIXTURES).map(([id, files]) => [id, Census.census(files)]));
const imported = Object.fromEntries(Object.entries(FIXTURES).map(([id, files]) => [id, WaffleTranslators.import(files, {name:id, source_rules:"use"})]));
const rowsOf = (id, result) => new Map(Census.account(entriesOf[id], result).map(r => [r.id, r]));
const clone = v => JSON.parse(JSON.stringify(v));

const sheets = m => m.documents.filter(d => d.kind === "schematic");
const items = m => sheets(m).flatMap(d => d.items);
const part = (m, ref, unit) => items(m).find(i => i.kind === "part" && i.ref === ref && (unit == null || (i.unit || 1) === unit));
const def = (m, it) => m.library.find(d => d.id === it.def);
const first = (m, kind, test = () => true) => items(m).find(i => i.kind === kind && test(i));

// Give one placed symbol's report reference a new status and reason (an unrelated approximation).
function approximate(result, object, reason) {
  for (const row of result.report?.kinds || []) {
    if (!row.references) continue;
    const refs = references(row);
    let touched = false;
    for (const r of refs) if (String(r.object).startsWith(object)) { r.status = "approximated"; r.reason = reason; touched = true; }
    if (touched) row.references = refs.map(({file, object, ...rest}) => ({...rest, source:{file, object}}));
  }
}
const dropReport = (result, kind) => { result.report.kinds = result.report.kinds.filter(k => k.kind !== kind); };
// Take a reason out of the report: what it names then counts as kept.
function unreport(result, pattern) {
  for (const row of result.report?.kinds || []) if (row.references) row.references = references(row).map(({file, object, ...rest}) => ({...rest, source:{file, object}, ...(pattern.test(rest.reason || "") ? {status:"kept", reason:""} : {})}));
}
const hasReason = (result, re) => (result.report?.kinds || []).some(k => references(k).some(r => r.status === "approximated" && re.test(r.reason || "")));

const M = "kicad-sch-multi", C = "kicad-sch-census";
const symbolOf = (m, ref) => def(m, part(m, ref)).symbol, pinOf = (m, ref, number) => symbolOf(m, ref).pins.find(p => p.number === number);
const arcs = (m, ref) => symbolOf(m, ref).shapes.filter(s => s.arc);
const L = "kicad-lib-symbols-census", lib = (m, name) => m.library.find(d => d.name === name).symbol, text = (m, t) => lib(m, "REG").shapes.find(s => s.text === t);
const boxAt = (m, x, y) => lib(m, "REG").shapes.find(s => s.points?.length === 5 && s.points[0][0] === x && (y === undefined || s.points[0][1] === y));
const CASES = [
  // placed symbols: position, rotation, mirror axis and the pins they place
  [M, "symbol", m => { part(m, "R1").x += 1.27; }],  // a placed symbol is found by its position
  [M, "symbol.at", m => { part(m, "R2").angle += 90; }],
  [M, "symbol.at", m => { part(m, "R1").mirror = true; }],
  // "mirror y" at 0° is not "mirror x" at 0° (that is "mirror y" at 180°)
  [M, "symbol.mirror", m => { part(m, "U1", 2).angle += 180; }],
  [M, "symbol/pin.number", m => { const p = def(m, part(m, "R1")).symbol.pins.find(q => String(q.number) === "1"); p.y = -p.y; }],
  [M, "symbol.lib_id", m => { def(m, part(m, "R1")).name = "Other"; }],
  [M, "symbol.dnp", m => { for (const i of items(m)) if (i.kind === "part") i.dnp = !i.dnp; }],
  [M, "symbol.in_bom", m => { for (const i of items(m)) if (i.kind === "part") i.excludeFromBOM = !i.excludeFromBOM; }],
  [M, "symbol/property.value", m => { part(m, "R1").value = "CHANGED"; }],
  [M, "symbol/property.at", m => { part(m, "R1").refAt[0] += 1; }],
  // library symbols
  [M, "lib_symbols/symbol/symbol/pin.electrical", m => { def(m, part(m, "R1")).symbol.pins[0].electrical = 2; }],
  [M, "lib_symbols/symbol/symbol/pin.name", m => { for (const p of def(m, part(m, "U1", 1)).symbol.pins) if (p.name === "+") p.name = "P"; }],
  [M, "lib_symbols/symbol/symbol/rectangle", m => { const s = def(m, part(m, "R1")).symbol.shapes.find(x => x.kind === "path" && x.points?.length >= 4); s.points[0][0] += 0.5; }],
  [M, "lib_symbols/symbol/property.value", m => { def(m, part(m, "R1")).parameters.DATASHEET = "elsewhere.pdf"; def(m, part(m, "R1")).prefix = "X"; }],
  // search words, filters and fields of a library symbol
  [C, "lib_symbols/symbol/property.value", m => { delete def(m, part(m, "FL1")).parameters.Keywords; }],
  [C, "lib_symbols/symbol/property.value", m => { def(m, part(m, "FL1")).parameters["Footprint filters"] = "L_*"; }],
  [C, "lib_symbols/symbol.lib_id", m => { delete def(m, part(m, "FL3")).parameters.Keywords; }],  // the second definition of one symbol
  [C, "lib_symbols/symbol/property.value", m => { part(m, "FL1").parameters.Height = "2"; }],
  [C, "lib_symbols/symbol/property.value", (m, r) => dropReport(r, "component-field")],  // "Shelf", which the placed symbol does not have
  // a copy of a library symbol changed in its sheet
  [C, "symbol.lib_name", m => { part(m, "FL3").def = part(m, "FL1").def; }],
  [C, "lib_symbols/symbol/symbol/rectangle", m => { part(m, "FL2").def = part(m, "FL1").def; }],
  [C, "lib_symbols/symbol.lib_id", m => { def(m, part(m, "FL2")).name = "Filter_1"; }],
  // arcs: the circle and its ends, not any path
  [C, "lib_symbols/symbol/symbol/arc", m => { for (const s of arcs(m, "FL1")) delete s.arc; }],
  [C, "lib_symbols/symbol/symbol/arc", m => { arcs(m, "FL1")[0].arc.r += .05; }],
  [C, "lib_symbols/symbol/symbol/arc.mid", m => { const [, top, bottom] = arcs(m, "FL1"); bottom.arc = {...top.arc}; }],  // both halves the same one
  [C, "lib_symbols/symbol/symbol/arc", m => { arcs(m, "FL1")[3].arc.end += 20; }],
  // a pin's bubble, clock wedge and other ends, and its length
  [C, "lib_symbols/symbol/symbol/pin.shape", m => { delete pinOf(m, "FL1", "2").clock; }],
  [C, "lib_symbols/symbol/symbol/pin.shape", m => { pinOf(m, "FL1", "3").clock = true; }],
  [C, "lib_symbols/symbol/symbol/pin.length", m => { pinOf(m, "FL1", "3").length = 5.08; }],
  [C, "lib_symbols/symbol/symbol/text", m => { symbolOf(m, "FL1").shapes.find(s => s.text === "in").y -= .5; }],
  [C, "lib_symbols/symbol/symbol/text.at", m => { symbolOf(m, "FL1").shapes.find(s => s.text === "out").angle = 0; }],
  // a label's net class, and a field it has no place for
  [C, "global_label/property.value", m => { delete first(m, "offsheet").netClass; }],
  [C, "label/property.value", m => { first(m, "netlabel").netClass = "Slow"; }],
  [C, "label/property.name", (m, r) => dropReport(r, "component-field")],
  // a symbol library: the symbols of a sheet, in a file of their own
  ["kicad-lib-symbols", "lib_symbols/symbol", m => { m.library = m.library.filter(d => d.name !== "R_Test"); }],
  ["kicad-lib-symbols", "lib_symbols/symbol.extends", m => { lib(m, "OPA_DUAL_DFN").pins.pop(); }],
  ["kicad-lib-symbols", "lib_symbols/symbol/symbol/pin", m => { lib(m, "LDO_Test").pins[0].y += 1.27; }],
  ["kicad-lib-symbols", "lib_symbols/symbol/property.value", m => { m.library.find(d => d.name === "R_Test").prefix = "X"; }],
  [L, "lib_symbols/symbol.in_bom", m => { delete m.library.find(d => d.name === "REG").excludeFromBOM; }],
  [L, "lib_symbols/symbol.body_styles", m => { delete lib(m, "REG").alternate; }],
  [L, "lib_symbols/symbol/symbol/pin.length", m => { lib(m, "REG").shapes.find(s => s.alt && s.points?.length === 2).points[1][0] = 0; }],  // of the second body style
  [L, "lib_symbols/symbol/symbol/pin", m => { const s = lib(m, "REG"); s.pins = s.pins.filter(p => p.number !== "4"); }],  // one of [3-5]
  [L, "lib_symbols/symbol/symbol/pin.name", m => { for (const p of lib(m, "REG").pins) if (p.number === "1") p.name = "EN/VIN"; }],  // the overbar
  [L, "lib_symbols/symbol/symbol/pin.alternate", m => { for (const p of lib(m, "REG").pins) delete p.kicadAlternates; }],
  [L, "lib_symbols/symbol/symbol/text_box", m => { text(m, "LDO").x -= .9525; }],
  [L, "lib_symbols/symbol/symbol/text_box", m => { text(m, "FB").y += .5; }],
  [L, "lib_symbols/symbol/symbol/text_box.stroke.width", m => { boxAt(m, -2.54).width = .2; }],
  [L, "lib_symbols/symbol/symbol/text_box.stroke.width", m => { const s = lib(m, "REG"); s.shapes.splice(s.shapes.indexOf(boxAt(m, -5.08, 6.35)), 1); }],  // width 0 is KiCad's own line
  [L, "lib_symbols/symbol/symbol/text_box.fill.type", m => { boxAt(m, 3.81).fill = false; }],
  [L, "lib_symbols/symbol/symbol/text_box", m => { const s = lib(m, "REG"); s.shapes = s.shapes.filter(x => x.text !== "bare"); }],
  ...[["polyline", s => s.points?.length === 4], ["rectangle", s => s.points?.length === 5 && s.points[0][0] === -5.08 && s.points[0][1] === -5.08], ["circle", s => s.kind === "circle"], ["arc", s => s.arc], ["bezier", s => s.bezier]].flatMap(([kind, is]) => [
    [L, "lib_symbols/symbol/symbol/" + kind + ".stroke.width", m => { lib(m, "REG").shapes.find(is).width = .5; }],
    ...(kind === "circle" ? [] : [[L, "lib_symbols/symbol/symbol/" + kind + ".fill.type", m => { const s = lib(m, "REG").shapes.find(is); s.fill = !s.fill; }]])]),
  ...[["polyline.stroke.type", "polyline.stroke.color"], ["rectangle.fill.type", "rectangle.fill.color"]].flat().map(field => [L, "lib_symbols/symbol/symbol/" + field, (m, r) => unreport(r, /dash style|line's own colour|colour of the symbol's body/)]),
  [L, "lib_symbols/symbol/symbol/rectangle.stroke.width", (m, r) => unreport(r, /fill without a line/)],
  [L, "lib_symbols/symbol/symbol/text_box.size", m => { const s = lib(m, "REG"); s.shapes = s.shapes.filter(x => x.kind !== "path" || x.points.length !== 5 || x.points[0][0] !== -2.54); }],
  [L, "lib_symbols/symbol/property.at", (m, r) => unreport(r, /value, not its position, font or visibility/i)],
  [L, "lib_symbols/symbol/symbol/rectangle.radius", (m, r) => unreport(r, /rounded corners/i)],
  // sheet objects
  [M, "wire.pts", m => { first(m, "wire").points[0][0] += 1.27; }],
  [M, "label.at", m => { first(m, "netlabel").angle = (first(m, "netlabel").angle || 0) + 90; }],
  [M, "label", m => { first(m, "netlabel").text = "OTHER"; }],  // a label is found by its text and position
  [M, "global_label.shape", m => { first(m, "offsheet").io = "input"; }],
  [M, "junction", m => { first(m, "junction").x += 1; }],
  [M, "no_connect", m => { first(m, "noerc").y += 1; }],
  [M, "bus_entry.size", m => { first(m, "busentry").size += 1; }],
  [M, "sheet.size", m => { first(m, "sheetsymbol").w += 2.54; }],
  [M, "sheet/pin.io", m => { first(m, "sheetsymbol").entries[0].io = "output"; }],
  [M, "hierarchical_label", m => { first(m, "port").y += 1.27; }],
  [M, "text", m => { first(m, "label").text = "changed"; }],
  // Finding: an approximated note on U1 unit 2 ("Hidden power pins use generated named wires…") must not
  // excuse its mirror, rotation or position.
  [M, "symbol.mirror", m => { part(m, "U1", 2).mirror = false; }, r => assert.ok(hasReason(r, /hidden power pins/i), "U1 carries the hidden-power-pin note")],
  [M, "symbol.at", m => { part(m, "U1", 2).angle += 90; }],
  [M, "symbol", m => { part(m, "U1", 2).x += 2.54; }],
  [M, "symbol.unit", m => { part(m, "U1", 2).unit = 1; }],
  // An unrelated approximation on R2's own record excuses nothing either.
  [M, "symbol.at", (m, r) => { approximate(r, "symbol a0000000-0000-4000-8000-0000000000r2 ", "The source symbol is drawn with a native power-port style."); part(m, "R2").angle += 180; }],
];

const baseline = Object.fromEntries(Object.keys(FIXTURES).map(id => [id, rowsOf(id, imported[id])]));
for (const [id, rows] of Object.entries(baseline)) {
  const failing = [...rows.values()].filter(r => r.gating && !r.pass).map(r => r.id + " " + (r.detail || [])[0]);
  assert.deepEqual(failing, [], id + ": every KiCad schematic census row is accounted for");
  assert.ok(!imported[id].report.kinds.some(k => references(k).some(r => /invalid geometry/.test(r.reason || ""))), id + ": no record is reported as damaged");
}
for (const [id, row, breakIt, before] of CASES) {
  assert.ok(baseline[id].get(row)?.pass, id + " " + row + " passes before the change");
  const broken = clone(imported[id]);
  if (before) before(broken);
  breakIt(broken.model, broken);
  const after = rowsOf(id, broken).get(row);
  assert.ok(after && !after.pass && after.metric.lost > 0, id + " " + row + " rejects the broken value: " + JSON.stringify(after?.metric) + " " + breakIt);
}
// Imported again, a project keeps the ids it had, given after its sheets are linked. A part below a sheet that is
// itself placed twice names its placements by whole paths of ids, which must follow.
{
  const id = n => "dddddddd-0000-4000-8000-00000000000" + n;
  const sheet = (n, file) => `(sheet (at ${40 * n} 50) (size 20 20) (uuid "${id(n)}") (property "Sheetname" "S${n}" (at 0 0 0)) (property "Sheetfile" "${file}" (at 0 0 0)))`;
  const files = Object.entries({top: sheet(1, "mid.kicad_sch") + sheet(2, "mid.kicad_sch"), mid: sheet(3, "leaf.kicad_sch"),
    leaf: `(symbol (lib_id "T:R") (at 50 50 0) (unit 1) (uuid "${id(4)}") (property "Reference" "R1" (at 0 0 0)) (property "Value" "1k" (at 0 0 0)) (instances (project "top"
      (path "/${id(5)}/${id(1)}/${id(3)}" (reference "R1") (unit 1)) (path "/${id(5)}/${id(2)}/${id(3)}" (reference "R2") (unit 1)))))`})
    .map(([name, body], n) => ({name: name + ".kicad_sch", bytes: new TextEncoder().encode(`(kicad_sch (version 20250114) (uuid "${id(5 + n)}") (lib_symbols (symbol "T:R" (symbol "R_1_1"
      (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))))) ${body})`)}));
  const read = identityBindings => WaffleTranslators.import(files, {name: "nested", source_rules: "use", identityBindings}), first = read(), again = read(first.provenance.identityBindings);
  assert.equal(part(again.model, "R1").id, part(first.model, "R1").id);
  for (const {model} of [first, again]) {
    const placed = WaffleHierarchy.instances(model).instances.filter(i => i.doc.name === "leaf");
    assert.deepEqual(placed.map(i => part(model, "R1").instanceRefs[i.id]), ["R1", "R2"]);
  }
}

console.log("PASS KiCad schematic census rules: every row accounted for; " + CASES.length + " rules each reject a broken value");
