"use strict";
// End-to-end verification of WaffleQueryLint, WaffleNoteFields (C1.Field autocomplete &
// inline resolution), and WaffleQueryFilter (shared Design Query Language filter adapter).
const assert = require("assert");
const path = require("path");

const root = path.resolve(__dirname, "../..");
function load(rel) { return require(path.join(root, rel)); }

// Load kernel & query owners in dependency order (same as board_runner.py / lazy.js).
load("app/kernel/model/model.js");
load("app/shared/geometry-graphics/geometry.js");
load("app/kernel/records/note-fields.js");
load("app/packages/calculations/calculation-intent.js");
load("app/packages/calculations/calculation-core.js");
load("app/packages/query/query-fields.js");
load("app/kernel/records/design-query-record.js");
load("app/packages/query/design-query-parser.js");
load("app/packages/query/design-query-geometry.js");
load("app/packages/query/design-query-context.js");
load("app/packages/query/design-query-index.js");
load("app/packages/query/design-query.js");
load("app/packages/query/query-exchange.js");
load("app/packages/query/query-lint.js");
load("app/packages/query/query.js");
load("app/packages/query/query-filter.js");

const Lint = globalThis.WaffleQueryLint;
const Fields = globalThis.WaffleNoteFields;
const Filter = globalThis.WaffleQueryFilter;

function sampleProject() {
  const lib = [
    {
      id: "def-r", name: "Resistor_0603", prefix: "R",
      generic: {family: "resistor"},
      footprint: {name: "R_0603", pads: [{number: "1", x: -0.8, y: 0, w: 0.8, h: 0.9}, {number: "2", x: 0.8, y: 0, w: 0.8, h: 0.9}]},
      parameters: [{name: "Tolerance", value: "1%"}, {name: "Power", value: "0.1W"}]
    },
    {
      id: "def-c", name: "Cap_0603", prefix: "C",
      generic: {family: "capacitor"},
      footprint: {name: "C_0603", pads: [{number: "1", x: -0.8, y: 0, w: 0.8, h: 0.9}, {number: "2", x: 0.8, y: 0, w: 0.8, h: 0.9}]},
      parameters: [{name: "Voltage_Rating", value: "25V"}, {name: "Dielectric", value: "X7R"}]
    }
  ];
  const sch = {
    id: "sch-1", kind: "schematic", name: "Power",
    sheet: {params: {Title: "Power Stage"}},
    items: [
      {id: "p-r1", kind: "part", def: "def-r", ref: "R1", value: "10k", x: 10, y: 10, parameters: {MPN: "RC0603FR-0710KL"}},
      {id: "p-r2", kind: "part", def: "def-r", ref: "R2", value: "1k", x: 30, y: 10},
      {id: "p-c1", kind: "part", def: "def-c", ref: "C1", value: "100nF", x: 50, y: 10, parameters: {Voltage_Rating: "50V"}}
    ]
  };
  const pcb = {
    id: "pcb-1", kind: "pcb", name: "MainBoard",
    outline: [[0, 0], [40, 0], [40, 30], [0, 30]],
    layers: ["Top", "Bottom"],
    items: [
      {id: "b-r1", kind: "part", def: "def-r", ref: "R1", value: "10k", x: 10, y: 10, layer: "Top", pinNets: {"1": "VIN", "2": "GND"}},
      {id: "b-r2", kind: "part", def: "def-r", ref: "R2", value: "1k", x: 20, y: 10, layer: "Bottom", pinNets: {"1": "VIN", "2": "SW"}},
      {id: "b-c1", kind: "part", def: "def-c", ref: "C1", value: "100nF", x: 30, y: 10, layer: "Top", pinNets: {"1": "VIN", "2": "GND"}, parameters: {Voltage_Rating: "50V"}},
      {id: "t-1", kind: "track", net: "VIN", layer: "Top", width: 0.3, points: [[10, 10], [20, 10]]},
      {id: "t-2", kind: "track", net: "GND", layer: "Bottom", width: 0.15, points: [[10, 15], [30, 15]]},
      {id: "v-1", kind: "via", net: "GND", x: 15, y: 15, diameter: 0.6, drill: 0.3}
    ]
  };
  return {
    id: "proj-1",
    name: "BuckDemo",
    revision: {letter: "B"},
    parameters: {Author: "Ada"},
    library: lib,
    documents: [sch, pcb]
  };
}

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log("  ok  " + name);
}

console.log("Query lint, C1.Field resolution, and WaffleQueryFilter tests:");

test("WaffleQueryLint: clean native query has no errors or warnings", () => {
  const project = sampleProject(), pcb = project.documents[1];
  const r = Lint.lint('track where on layer "Top" and width < 0.25 mm', {project, doc: pcb});
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.errors, 0);
  assert.strictEqual(r.warnings, 0);
});

test("WaffleQueryLint: detects syntax errors without bogus classic tip", () => {
  const project = sampleProject(), pcb = project.documents[1];
  const r = Lint.lint("track where width <", {project, doc: pcb});
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors >= 1);
  assert.ok(!r.issues.some(i => i.code === "classic-syntax"), JSON.stringify(r.issues));
});

test("WaffleQueryLint: detects contradictory numeric bounds across units and nested and", () => {
  const project = sampleProject(), pcb = project.documents[1];
  const r = Lint.lint("track where width > 1 mm and width < 500 um", {project, doc: pcb});
  assert.strictEqual(r.ok, true);
  assert.ok(r.issues.some(i => i.code === "contradictory-bounds"), "expected contradictory-bounds: " + JSON.stringify(r.issues));

  const nested = Lint.lint('track where (width > 1 mm and on layer "Top") and width < 0.5 mm', {project, doc: pcb});
  assert.ok(nested.issues.some(i => i.code === "contradictory-bounds"), "expected nested contradictory-bounds: " + JSON.stringify(nested.issues));

  // Multi-layer objects (vias, pads) may legitimately span Top and Bottom without warning.
  const viaLayers = Lint.lint('via where on layer "Top" and on layer "Bottom"', {project, doc: pcb});
  assert.ok(!viaLayers.issues.some(i => i.code === "contradictory-layer"), JSON.stringify(viaLayers.issues));
});

test("WaffleQueryLint: detects impossible negative length bound", () => {
  const project = sampleProject(), pcb = project.documents[1];
  const r = Lint.lint("track where width < -0.1 mm", {project, doc: pcb});
  assert.ok(r.issues.some(i => i.code === "always-false"), JSON.stringify(r.issues));
});

test("WaffleQueryLint: detects contradictory layers, nets, and X and not X", () => {
  const project = sampleProject(), pcb = project.documents[1];
  const r1 = Lint.lint('track where on layer "Top" and on layer "Bottom"', {project, doc: pcb});
  assert.ok(r1.issues.some(i => i.code === "contradictory-layer"), JSON.stringify(r1.issues));

  const r2 = Lint.lint("track where locked and not locked", {project, doc: pcb});
  assert.ok(r2.issues.some(i => i.code === "contradiction"), JSON.stringify(r2.issues));

  const r3 = Lint.lint('track where in net "VIN" and in net "GND"', {project, doc: pcb});
  assert.ok(r3.issues.some(i => i.code === "contradictory-net"), JSON.stringify(r3.issues));
});

test("WaffleQueryLint: detects duplicate clauses, double negation, broad edit scope, classic syntax tip", () => {
  const project = sampleProject(), pcb = project.documents[1];
  const rDup = Lint.lint("track where width < 0.2 mm and width < 0.2 mm", {project, doc: pcb});
  assert.ok(rDup.issues.some(i => i.code === "duplicate-clause"), JSON.stringify(rDup.issues));

  const rNeg = Lint.lint("track where not not locked", {project, doc: pcb});
  assert.ok(rNeg.issues.some(i => i.code === "redundant-not"), JSON.stringify(rNeg.issues));

  const rEdit = Lint.lint("object", {project, doc: pcb, context: "edit"});
  assert.ok(rEdit.issues.some(i => i.code === "broad-edit-scope"), JSON.stringify(rEdit.issues));

  const rClassic = Lint.lint("IsTrack And OnLayer('Top')", {project, doc: pcb});
  assert.ok(rClassic.issues.some(i => i.code === "classic-syntax"), JSON.stringify(rClassic.issues));
});

test("WaffleQueryLint: live entity checks suggest closest net/component", () => {
  const project = sampleProject(), pcb = project.documents[1];
  const rNet = Lint.lint('track in net "GNDD"', {project, doc: pcb});
  const netIssue = rNet.issues.find(i => i.code === "unknown-reference");
  assert.ok(netIssue, JSON.stringify(rNet.issues));
  assert.ok(netIssue.suggestions?.includes("GND"), JSON.stringify(netIssue));

  const rComp = Lint.lint('pad in component "R9"', {project, doc: pcb});
  const compIssue = rComp.issues.find(i => i.code === "unknown-reference");
  assert.ok(compIssue, JSON.stringify(rComp.issues));
  assert.ok(compIssue.suggestions?.includes("R1") || compIssue.suggestions?.includes("R2"), JSON.stringify(compIssue));
});

test("WaffleNoteFields: dotTrigger and completeForOwner return part fields", () => {
  const project = sampleProject(), sch = project.documents[0];
  const trig = Fields.dotTrigger("Rated at C1.Vol");
  assert.deepStrictEqual(trig, {owner: "C1", fieldPrefix: "Vol", length: 6});

  const all = Fields.completeForOwner(project, sch, "C1", "");
  assert.ok(all.some(r => r.expression === "C1.Value" && r.detail === "100nF"), JSON.stringify(all));
  assert.ok(all.some(r => r.expression === "C1.Voltage_Rating" && r.detail === "50V"), JSON.stringify(all));
  assert.ok(all.some(r => r.expression === "C1.Footprint" && r.detail === "C_0603"), JSON.stringify(all));

  const filtered = Fields.completeForOwner(project, sch, "C1", "Vol");
  assert.strictEqual(filtered.length, 1);
  assert.strictEqual(filtered[0].expression, "C1.Voltage_Rating");
  assert.strictEqual(filtered[0].detail, "50V");
});

test("WaffleNoteFields: resolveInlineText resolves C1.Field and {C1.Field} safely without false rewrites", () => {
  const project = sampleProject(), sch = project.documents[0];
  const out = Fields.resolveInlineText(
    "Cap C1 is C1.Value ({C1.Voltage_Rating}, {C1.Dielectric}) rev project.Revision — pin U1.1 v1.0",
    project, sch
  );
  assert.strictEqual(out, "Cap C1 is 100nF (50V, X7R) rev B — pin U1.1 v1.0");

  // Filenames, emails, paths, qualified bad sheets, ${VARS}, math, and unbraced geometric fields are untouched
  const safe = "project.Name.zip project.Author@example.com project.Name/export NonExistent::C1.Value ${REFERENCE} $V_{out}$ C1.X";
  assert.strictEqual(Fields.resolveInlineText(safe, project, sch), safe);
  assert.strictEqual(Lint.lintInlineText("${REFERENCE} $V_{out}$ project.Name.zip", project, sch).issues.length, 0);
});

test("WaffleQueryLint: lintFieldRef and lintInlineText catch bad part/field refs with suggestions", () => {
  const project = sampleProject(), sch = project.documents[0];
  const good = Lint.lintFieldRef("C1.Voltage_Rating", project, sch);
  assert.strictEqual(good.ok, true);
  assert.strictEqual(good.issues.length, 0);

  const typoField = Lint.lintFieldRef("C1.Voltge_Rating", project, sch);
  assert.strictEqual(typoField.ok, false, JSON.stringify(typoField));
  assert.strictEqual(typoField.issues[0].code, "unknown-field");
  assert.ok(typoField.issues[0].suggestions?.includes("C1.Voltage_Rating"), JSON.stringify(typoField.issues[0]));

  const typoPart = Lint.lintFieldRef("C9.Value", project, sch);
  assert.strictEqual(typoPart.ok, false, JSON.stringify(typoPart));
  assert.strictEqual(typoPart.issues[0].code, "unknown-target");
  assert.ok(typoPart.issues[0].suggestions?.some(s => /^c1\.value$/i.test(s)), JSON.stringify(typoPart.issues[0]));

  const inline = Lint.lintInlineText("Check {C1.Voltge_Rating} and C1.Value", project, sch);
  assert.strictEqual(inline.ok, false, JSON.stringify(inline));
  assert.strictEqual(inline.issues.length, 1);
  assert.ok(inline.issues[0].suggestions?.includes("C1.Voltage_Rating"), JSON.stringify(inline.issues[0]));
});

test("WaffleQueryFilter: distinguishes plain text vs Design Query and filters items, parts, and nets", () => {
  const project = sampleProject(), pcb = project.documents[1];
  const defs = new Map(project.library.map(d => [d.id, d]));

  // Plain substring search & EDA strings stay in text mode without false positives
  for (const s of ["R1", "GND", "100nF", "!RESET", "not fitted", "R1=10K", "connector", "like"]) {
    assert.strictEqual(Filter.looksLikeQuery(s), false, "expected plain text for " + s);
  }
  const plain = Filter.compile("GND", project, pcb, {defs});
  assert.strictEqual(plain.mode, "text");
  assert.strictEqual(plain.matchesNet("GND"), true);
  assert.strictEqual(plain.matchesNet("VIN"), false);

  // Native Design Query on tracks (domain: nets populates touched nets; domain: items avoids cross-domain net pollution)
  const narrowTracksNet = Filter.compile("track where width < 0.2 mm", project, pcb, {defs, domain: "nets"});
  assert.strictEqual(narrowTracksNet.mode, "query");
  assert.strictEqual(narrowTracksNet.matchesItem({id: "t-2"}), true);
  assert.strictEqual(narrowTracksNet.matchesItem({id: "t-1"}), false);
  assert.strictEqual(narrowTracksNet.matchesNet("GND"), true);
  assert.strictEqual(narrowTracksNet.matchesNet("VIN"), false);

  const partOnly = Filter.compile('part where designator = "R1"', project, pcb, {defs, domain: "items"});
  assert.strictEqual(partOnly.mode, "query");
  assert.strictEqual(partOnly.matchesPart("R1"), true);
  assert.strictEqual(partOnly.matchesNet("VIN"), false);

  // Native Design Query on parts with unit-aware value comparison
  const bigRes = Filter.compile("resistor where value >= 5 kΩ", project, pcb, {defs});
  assert.strictEqual(bigRes.mode, "query");
  assert.strictEqual(bigRes.matchesPart("R1"), true);
  assert.strictEqual(bigRes.matchesPart("R2"), false);
  assert.strictEqual(bigRes.matchesPart("C1"), false);

  // Classic Altium syntax works seamlessly too
  const vias = Filter.compile("IsVia", project, pcb, {defs, domain: "nets"});
  assert.strictEqual(vias.mode, "query");
  assert.strictEqual(vias.matchesItem({id: "v-1"}), true);
  assert.strictEqual(vias.matchesItem({id: "t-1"}), false);
  assert.strictEqual(vias.matchesNet("GND"), true);

  // Explicit '=' prefix forces query mode (and error mode on broken explicit queries)
  const explicit = Filter.compile("=capacitor", project, pcb, {defs});
  assert.strictEqual(explicit.mode, "query");
  assert.strictEqual(explicit.matchesPart("C1"), true);
  assert.strictEqual(explicit.matchesPart("R1"), false);

  const brokenExplicit = Filter.compile("=track where width <", project, pcb, {defs});
  assert.strictEqual(brokenExplicit.mode, "error");
  assert.ok(brokenExplicit.error);
  assert.strictEqual(brokenExplicit.matchesItem({id: "t-1"}), false);

  // Unprefixed incomplete query falls back gracefully to text mode instead of zero-match lock
  const unprefixedBroken = Filter.compile("track where width <", project, pcb, {defs});
  assert.strictEqual(unprefixedBroken.mode, "text");
});

console.log("All " + passed + " tests passed.");
