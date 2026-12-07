"use strict";
// Tests for #239 Item 13: Constraint Manager usable from a schematic without a PCB.
// Verifies:
// - model(), rows, metrics, physical/spacing/DFA edits, ECSet templates, CSV export, and MCP headless()
//   all work cleanly when the project has ZERO PCB documents
// - Placed schematic directives feed net classes and diff pairs into schematic-only Constraint Manager
// - All constraints authored on the schematic persist in project.rules / project.signals and
//   automatically carry over when a PCB document is later added to the project.
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/kernel/records/design-query-record.js");
require("../../app/packages/schematic-authoring/sch-objects.js");
require("../../app/kernel/model/hierarchy.js");
require("../../app/kernel/model/signals.js");
require("../../app/packages/drc/rules.js");
require("../../app/kernel/records/project-rules.js");
require("../../app/packages/drc/constraints.js");

const A = globalThis.Waffle;
const S = globalThis.WaffleSchObjects;
const K = globalThis.WaffleConstraints;
const R = globalThis.WaffleRules;

function makeTwoPinDef(id, name, prefix) {
  return {
    id,
    name,
    prefix,
    symbol: {
      pins: [
        {number: "1", name: "1", x: 0, y: 0, len: 2.54, dir: 0, electrical: 4},
        {number: "2", name: "2", x: 10.16, y: 0, len: 2.54, dir: 180, electrical: 4},
      ],
      shapes: [],
    },
    footprint: {
      name: "0603",
      pads: [
        {number: "1", x: -0.8, y: 0, w: 0.8, h: 0.9, layer: "Top"},
        {number: "2", x: 0.8, y: 0, w: 0.8, h: 0.9, layer: "Top"},
      ],
      shapes: [],
    },
  };
}

const rDef = makeTwoPinDef("d-r", "Resistor", "R");
const sheet1 = {
  id: "s-main",
  kind: "schematic",
  name: "Main",
  grid: 2.54,
  outline: [],
  notes: [],
  items: [
    {id: "p1", kind: "part", def: "d-r", ref: "R1", value: "100", x: 0, y: 0, angle: 0},
    {id: "w1", kind: "wire", points: [[0, 0], [-5.08, 0]]},
    {id: "nl1", kind: "netlabel", x: -5.08, y: 0, text: "VCC_5V"},
    {id: "w2", kind: "wire", points: [[10.16, 0], [15.24, 0]]},
    {id: "nl2", kind: "netlabel", x: 15.24, y: 0, text: "SIG_A"},
    // Differential pair wires with placed directives
    {id: "w3", kind: "wire", points: [[0, 10.16], [10.16, 10.16]]},
    {id: "nl3", kind: "netlabel", x: 0, y: 10.16, text: "USB_DP"},
    {id: "w4", kind: "wire", points: [[0, 12.7], [10.16, 12.7]]},
    {id: "nl4", kind: "netlabel", x: 0, y: 12.7, text: "USB_DN"},
    S.make("directive", [-2.54, 0], {directiveKind: "netClass", netClass: "Power"}),
    S.make("directive", [5.08, 10.16], {directiveKind: "diffPair", diffPair: "USB", polarity: 1}),
    S.make("directive", [5.08, 12.7], {directiveKind: "diffPair", diffPair: "USB", polarity: -1}),
  ],
};

const project = {
  format: "atrium",
  version: 1,
  name: "Schematic Only Constraints",
  library: [rDef],
  documents: [sheet1],
};
const defs = new Map(project.library.map(d => [d.id, d]));
A.validate(project);

// 1. Model builds cleanly without any PCB document
assert.equal(project.documents.some(d => d.kind === "pcb"), false);
let M = K.model(project, null, defs);
assert.equal(M.schematicOnly, true);
assert.ok(M.rows("nets").some(r => r.name === "VCC_5V"), "VCC_5V appears in schematic-only rows");
assert.ok(M.rows("nets").some(r => r.name === "SIG_A"), "SIG_A appears in schematic-only rows");
assert.ok(M.rows("classes").some(r => r.name === "Power"), "Placed netClass directive appears in schematic-only Constraint Manager");
assert.ok(M.rows("pairs").some(r => r.name === "USB"), "Placed diffPair directive appears in schematic-only Constraint Manager");

// 2. PCB-only actuals return status:"none" without errors
const vccRow = M.rows("nets").find(r => r.name === "VCC_5V");
const vccMetrics = M.metrics("nets", vccRow);
assert.equal(vccMetrics.status, "none");
assert.equal(vccMetrics.cells.length, null);

// 3. Edit physical constraint on Power net class without a PCB
const powerRow = M.rows("classes").find(r => r.name === "Power");
let set = JSON.parse(JSON.stringify(R.effective(null, project)));
const msg = K.setCell(set, "classes", powerRow, "widthMin", 0.5, M);
assert.match(msg, /Power/);
R.store(null, project, R.validate(R.normalize(set)));
A.validate(project);

M = K.model(project, null, defs);
const vccMetrics2 = M.metrics("nets", M.rows("nets").find(r => r.name === "VCC_5V"));
assert.equal(vccMetrics2.cells.widthMin, 0.5, "VCC_5V inherits 0.5mm widthMin from Power class");

// 4. Edit clearance spacing matrix & DFA package matrix without a PCB
set = JSON.parse(JSON.stringify(R.effective(null, project)));
K.setSpacing(set, "Power", "All", 0.35);
K.setDfa(set, {a: "0603", b: "0603", gap: 0.25});
R.store(null, project, R.validate(R.normalize(set)));
A.validate(project);

M = K.model(project, null, defs);
assert.equal(M.spacing().cell("Power", "All").gap, 0.35, "Spacing matrix persists without PCB");

// 5. ECSet template creation & application without a PCB
set = JSON.parse(JSON.stringify(R.effective(null, project)));
const made = K.createTemplate(set, "PowerSet", {net: "VCC_5V"}, M);
assert.ok(made.rules.length >= 1, "createTemplate works without a PCB");
const ap = K.applyTemplate(set, "PowerSet", ["SIG_A"]);
assert.equal(ap.added, 1, "applyTemplate works without a PCB");
R.store(null, project, R.validate(R.normalize(set)));

// 6. CSV export & MCP headless API work without a PCB
M = K.model(project, null, defs);
const csv = K.csv(M, "nets");
assert.match(csv, /VCC_5V/);
assert.match(csv, /SIG_A/);

const H = {
  project: () => project,
  mutable: () => project,
  board: () => null,
  defsOf: () => defs,
  touched: () => {},
  page: (items, a) => ({items: items.slice(a.offset || 0, (a.offset || 0) + (a.limit || 50)), total: items.length}),
};
const mcpList = K.headless({action: "list", tab: "nets"}, H);
assert.equal(mcpList.schematic_only, true);
assert.ok(mcpList.items.some(r => r.name === "VCC_5V"));
const mcpSet = K.headless({action: "set", tab: "nets", name: "SIG_A", key: "widthMin", value: "0.22"}, H);
assert.ok(mcpSet.ok !== false);
M = K.model(project, null, defs);
assert.equal(M.metrics("nets", M.rows("nets").find(r => r.name === "SIG_A")).cells.widthMin, 0.22);

// 7. Continuity: adding a PCB document later automatically inherits ALL schematic-authored rules!
const pcb = {
  id: "b-main",
  kind: "pcb",
  name: "Board",
  grid: 0.5,
  outline: [[0, 0], [50, 0], [50, 50], [0, 50]],
  notes: [],
  items: [
    {id: "bp1", kind: "part", def: "d-r", ref: "R1", value: "100", x: 10, y: 10, angle: 0, pinNets: {"1": "VCC_5V", "2": "SIG_A"}},
    {id: "t1", kind: "track", layer: "Top", width: 0.18, net: "SIG_A", points: [[10, 10], [20, 10]]}, // violates 0.22mm widthMin!
  ],
};
project.documents.push(pcb);
A.validate(project);

const effRules = R.effective(pcb, project);
const drc = R.check(pcb, defs, effRules, {project});
assert.ok(drc.issues.some(v => v.rule === "trackWidth" && /SIG_A/.test(v.title || "") && v.required === 0.22),
  "PCB added later immediately enforces widthMin=0.22mm authored in schematic-only Constraint Manager! Got: " + JSON.stringify(drc.issues));
assert.ok(drc.issues.some(v => v.rule === "clearance" && v.required === 0.35 && /PowerSet/.test(v.source || "")),
  "PCB added later also enforces PowerSet ECSet clearance=0.35mm authored in schematic-only Constraint Manager!");

// 8. Regression: storing project-wide rules (board == null) on a multi-board project preserves per-board boardKeys
const pcb2 = {id: "b-second", kind: "pcb", name: "Board2", grid: 0.5, outline: [[0, 0], [20, 0], [20, 20], [0, 20]], notes: [], items: []};
project.documents.push(pcb2);
WaffleProjectRules.edit(project, b => {
  b.boardKeys = {"b-second": {netCurrents: {VCC_5V: 3.5}}};
});
R.store(null, project, R.effective(null, project));
assert.deepEqual(project.rules.boardKeys?.["b-second"], {netCurrents: {VCC_5V: 3.5}},
  "Storing project-wide rules with board==null must preserve per-board boardKeys in multi-board projects");

console.log("PASS constraints-schematic: schematic-only Constraint Manager (model, edits, spacing, DFA, templates, CSV, MCP, PCB carryover)");
