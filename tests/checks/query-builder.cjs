"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "model", "design-query-record", "calculation-intent", "calculation-core",
  "note-fields", "query-fields", "design-query-parser", "design-query-geometry",
  "design-query-context", "design-query-index", "design-query", "query-builder"
]) {
  require(appFile(m + ".js"));
}

const QB = globalThis.WaffleQueryBuilder;
const P = globalThis.WaffleDesignQueryParser;
const Q = globalThis.WaffleDesignQuery;

const compileOk = (src, project = {documents: [], library: []}) => {
  const res = Q.compile(src, {project});
  assert.equal(res.ok, true, "compile failed for `" + src + "`: " + res.diagnostics?.[0]?.message);
};

// 1. Parse and serialize field comparison with unit
{
  const parsed = QB.parse("track where width < 0.2 mm and on layer Top");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.kind, "track");
  assert.equal(parsed.combinator, "and");
  assert.equal(parsed.clauses.length, 2);
  assert.equal(parsed.clauses[0].type, "compare");
  assert.equal(parsed.clauses[0].field, "width");
  assert.equal(parsed.clauses[0].op, "<");
  assert.equal(parsed.clauses[0].value, "0.2");
  assert.equal(parsed.clauses[0].unit, "mm");
  assert.equal(parsed.clauses[1].type, "relation");
  assert.equal(parsed.clauses[1].family, "layer");
  assert.equal(parsed.clauses[1].name, "Top");

  const text = QB.serialize(parsed);
  assert.equal(text, "track where width < 0.2 mm and on layer Top");
  compileOk(text);
}

// 2. OR combinator, negation, and quoted names with spaces/hyphens/dots
{
  const model = {
    kind: "resistor",
    combinator: "or",
    clauses: [
      {type: "compare", negated: false, field: "value", op: "<=", value: "10", unit: "kΩ"},
      {type: "relation", negated: true, family: "netclass", name: "High Voltage"},
      {type: "relation", negated: false, family: "net", name: "VCC-3V3"},
      {type: "relation", negated: false, family: "component", name: "U1.A"}
    ]
  };
  const text = QB.serialize(model);
  assert.equal(text, 'resistor where value <= 10 kΩ or not in class "High Voltage" or in net "VCC-3V3" or in component "U1.A"');
  compileOk(text);
  const reparsed = QB.parse(text);
  assert.equal(reparsed.ok, true);
  assert.equal(reparsed.combinator, "or");
  assert.equal(reparsed.clauses[0].unit, "kΩ");
  assert.equal(reparsed.clauses[1].negated, true);
  assert.equal(reparsed.clauses[2].name, "VCC-3V3");
  assert.equal(reparsed.clauses[3].name, "U1.A");
}

// 3. `like`, `like case`, and text fields always double-quote so WaffleDesignQuery.compile succeeds
{
  const likeText = QB.serialize({
    kind: "part",
    combinator: "and",
    clauses: [
      {type: "compare", negated: false, field: "designator", op: "like", value: "R*", unit: ""},
      {type: "compare", negated: false, field: "footprint", op: "like case", value: "SOIC*", unit: ""}
    ]
  });
  assert.equal(likeText, 'part where designator like "R*" and footprint like case "SOIC*"');
  compileOk(likeText);
  const reparsed = QB.parse(likeText);
  assert.equal(reparsed.clauses[1].op, "like case", "preserves like case operator");

  // Scientific notation & unit alias normalization
  const sci = QB.parse("capacitor where value >= 1e-6 F and value <= 100 uF");
  assert.equal(sci.ok, true);
  assert.equal(sci.clauses[0].value, "1e-6");
  assert.equal(sci.clauses[0].unit, "F");
  assert.equal(sci.clauses[1].unit, "µF");
  compileOk(QB.serialize(sci));
}

// 4. Empty compare clause is skipped (no `width = ""` error flash); boolean flag clauses round-trip
{
  const emptyClauseText = QB.serialize({
    kind: "track",
    combinator: "and",
    clauses: [{type: "compare", negated: false, field: "width", op: "=", value: "", unit: ""}]
  });
  assert.equal(emptyClauseText, "track");
  compileOk(emptyClauseText);

  const flagText = QB.serialize({
    kind: "track",
    combinator: "and",
    clauses: [{type: "boolean", negated: true, field: "locked"}]
  });
  assert.equal(flagText, "track where not locked");
  compileOk(flagText);
}

// 5. Single membership relation serializes cleanly without redundant `where`
{
  const text = QB.serialize({
    kind: "pad",
    combinator: "and",
    clauses: [{type: "relation", negated: false, family: "net", name: "GND"}]
  });
  assert.equal(text, "pad in net GND");
  compileOk(text);
}

// 6. Empty query defaults to object with zero clauses
{
  const empty = QB.parse("");
  assert.equal(empty.ok, true);
  assert.equal(empty.kind, "object");
  assert.deepEqual(empty.clauses, []);
  assert.equal(QB.serialize(empty), "object");
}

// 7. Geometric predicates are NOT exposed as builder relation presets (waiting for #292)
{
  const families = QB.RELATIONS.map(r => r.family);
  assert.ok(!families.includes("polygon"), "polygon geometric predicate waits for #292");
  assert.ok(!families.includes("room"), "room geometric predicate waits for #292");
}

// 8. Complex nested query preserves parentheses on raw clauses when combined or negated
{
  const src = "part where (value < 1 kΩ or value > 10 kΩ) and in component U1";
  const parsed = QB.parse(src);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.clauses.length, 2);
  assert.equal(parsed.clauses[0].type, "raw");
  assert.equal(parsed.clauses[1].type, "relation");
  const out = QB.serialize(parsed);
  assert.ok(out.includes("(value < 1 kΩ or value > 10 kΩ)"), "raw sub-expression preserves grouping: " + out);
  compileOk(out);
  const re = P.parse(out);
  assert.equal(re.ok, true);
  assert.equal(re.ast.type, "and", "top-level combinator remains AND, not corrupted to OR");
}

// 9. fieldsForKind comes from WaffleQueryFields (no non-existent fields)
{
  const arcFields = QB.fieldsForKind("arc");
  assert.ok(arcFields.includes("width") && !arcFields.includes("radius"), "arc fields match WaffleQueryFields");
  const polyFields = QB.fieldsForKind("polygon");
  assert.ok(!polyFields.includes("shelved"), "polygon fields match WaffleQueryFields");
}

// 10. Entity extraction from board, schematic, and project
{
  const doc = {
    id: "pcb-1", kind: "pcb", name: "Board", grid: 1,
    items: [
      {id: "t1", kind: "track", net: "VCC", layer: "Top", width: 0.2, points: [[0, 0], [5, 0]]},
      {id: "p1", kind: "part", ref: "R1", def: "d1", x: 0, y: 0, layer: "Bottom", pinNets: {1: "VCC", 2: "GND"}}
    ]
  };
  const sch = {
    id: "sch-1", kind: "schematic", name: "Sheet1",
    items: [
      {id: "nl1", kind: "netlabel", text: "SCL"},
      {id: "pw1", kind: "power", text: "VDD_3V3"},
      {id: "pt1", kind: "port", name: "IRQ_N"},
      {id: "sp1", kind: "part", ref: "U2"}
    ]
  };
  doc.lengthTuning = {xSignals: [{name: "DDR_DQ0", class: "DDR_BYTE0"}]};
  const project = {documents: [sch, doc], library: []};
  const ent = QB.entitiesOf(project, sch);
  assert.ok(ent.nets.includes("GND") && ent.nets.includes("VCC") && ent.nets.includes("SCL") && ent.nets.includes("VDD_3V3") && ent.nets.includes("IRQ_N"), "extracts PCB and schematic netlabel/power/port nets");
  assert.ok(ent.components.includes("R1") && ent.components.includes("U2"), "extracts PCB and schematic components");
  assert.ok(ent.xsignals.includes("DDR_DQ0") && ent.xsignalClasses.includes("DDR_BYTE0"), "extracts xSignals from lengthTuning fallback");
  assert.ok(ent.layers.includes("Top") && ent.layers.includes("Bottom"));
}

// 11. Round-2 fixes: trailing parenthesized raw clauses, complex RHS kept raw, ppm/K unit, stale quoted/unit protection
{
  // Trailing parenthesized sub-expressions keep balanced ')'
  for (const src of [
    "part where not (not locked)",
    "part where (locked and (dnp or fitted)) or plated"
  ]) {
    const p = QB.parse(src);
    assert.equal(p.ok, true, "parsed: " + src);
    const out = QB.serialize(p);
    assert.equal(P.parse(out).ok, true, "balanced re-parse: " + out);
  }

  // Field-ref & arithmetic RHS preserved verbatim as raw (not broken into quoted text)
  for (const src of [
    "track where width < length",
    "track where width < 0.2 mm + 0.1 mm",
    'track where width < rule("MinWidth")'
  ]) {
    const p = QB.parse(src);
    assert.equal(p.ok, true);
    assert.equal(p.clauses[0].type, "raw", "complex RHS stays raw: " + src);
    assert.equal(QB.serialize(p), src, "complex RHS round-trips verbatim: " + src);
  }

  // Builtin compound unit ppm/K round-trips cleanly
  const pTcr = QB.parse("resistor where tcr < 50 ppm/K");
  assert.equal(pTcr.ok, true);
  assert.equal(pTcr.clauses[0].type, "compare");
  assert.equal(pTcr.clauses[0].unit, "ppm/K");
  assert.equal(QB.serialize(pTcr), "resistor where tcr < 50 ppm/K");

  // Stale unit on text field & stale quoted flag on quantity field are safely handled
  assert.equal(QB.serialize({kind: "part", combinator: "and", clauses: [{type: "compare", field: "designator", op: "=", value: "R1", unit: "mm"}]}), 'part where designator = "R1"');
  assert.equal(QB.serialize({kind: "track", combinator: "and", clauses: [{type: "compare", field: "width", op: "<", value: "0.2", unit: "", quoted: true}]}), "track where width < 0.2");
}

console.log("PASS query builder (parse, serialize, compile, round-trip, negation, quoting, raw grouping, fields, entities)");
