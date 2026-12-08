"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "model", "design-query-record", "calculation-intent", "calculation-core",
  "note-fields", "query-fields", "design-query-parser", "query-builder"
]) {
  try { require(appFile(m + ".js")); } catch (e) {
    if (m === "query-builder") require("../../app/packages/query/query-builder.js");
    else throw e;
  }
}

const QB = globalThis.WaffleQueryBuilder;
const P = globalThis.WaffleDesignQueryParser;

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
  assert.equal(P.parse(text).ok, true, "serialized query parses cleanly");
}

// 2. OR combinator, negation, and quoted names with spaces
{
  const model = {
    kind: "resistor",
    combinator: "or",
    clauses: [
      {type: "compare", negated: false, field: "value", op: "<=", value: "10", unit: "kΩ"},
      {type: "relation", negated: true, family: "netclass", name: "High Voltage"}
    ]
  };
  const text = QB.serialize(model);
  assert.equal(text, 'resistor where value <= 10 kΩ or not in class "High Voltage"');
  const reparsed = QB.parse(text);
  assert.equal(reparsed.ok, true);
  assert.equal(reparsed.combinator, "or");
  assert.equal(reparsed.clauses[0].unit, "kΩ");
  assert.equal(reparsed.clauses[1].negated, true);
  assert.equal(reparsed.clauses[1].family, "netclass");
  assert.equal(reparsed.clauses[1].name, "High Voltage");
}

// 3. Single membership relation serializes cleanly without redundant `where`
{
  const text = QB.serialize({
    kind: "pad",
    combinator: "and",
    clauses: [{type: "relation", negated: false, family: "net", name: "GND"}]
  });
  assert.equal(text, "pad in net GND");
  assert.equal(P.parse(text).ok, true);
}

// 4. Empty query defaults to object with zero clauses
{
  const empty = QB.parse("");
  assert.equal(empty.ok, true);
  assert.equal(empty.kind, "object");
  assert.deepEqual(empty.clauses, []);
  assert.equal(QB.serialize(empty), "object");
}

// 5. Geometric predicates are NOT exposed as builder relation presets (waiting for #292)
{
  const families = QB.RELATIONS.map(r => r.family);
  assert.ok(!families.includes("polygon"), "polygon geometric predicate waits for #292");
  assert.ok(!families.includes("room"), "room geometric predicate waits for #292");
}

// 6. Complex nested query preserves sub-expressions as raw clauses without loss
{
  const src = "part where (value < 1 kΩ or value > 10 kΩ) and in component U1";
  const parsed = QB.parse(src);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.clauses.length, 2);
  assert.equal(parsed.clauses[0].type, "raw");
  assert.equal(parsed.clauses[1].type, "relation");
  const out = QB.serialize(parsed);
  assert.equal(P.parse(out).ok, true);
}

// 7. Entity extraction from board & project
{
  const doc = {
    id: "pcb-1", kind: "pcb", name: "Board", grid: 1,
    items: [
      {id: "t1", kind: "track", net: "VCC", layer: "Top", width: 0.2, points: [[0, 0], [5, 0]]},
      {id: "p1", kind: "part", ref: "R1", def: "d1", x: 0, y: 0, layer: "Bottom", pinNets: {1: "VCC", 2: "GND"}}
    ]
  };
  const project = {documents: [doc], library: []};
  const ent = QB.entitiesOf(project, doc);
  assert.deepEqual(ent.nets, ["GND", "VCC"]);
  assert.deepEqual(ent.components, ["R1"]);
  assert.ok(ent.layers.includes("Top") && ent.layers.includes("Bottom"));
}

console.log("PASS query builder (parse, serialize, round-trip, negation, quoting, raw preservation, entities)");
