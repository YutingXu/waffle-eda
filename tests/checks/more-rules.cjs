"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of ["model", "pcb-appearance", "rules", "more-rules", "testpoint-manager"]) require(appFile(m + ".js"));

const R = globalThis.WaffleRules;
const MR = globalThis.WaffleMoreRules;
const TPM = globalThis.WaffleTestpointManager;
const ALL = () => globalThis.WaffleDesignQueryRecord.selector("all");

function makeBoard(items, rulesList, defs = new Map()) {
  const doc = {
    id: "pcb-1", kind: "pcb", name: "TestBoard", grid: 1,
    outline: [[0, 0], [200, 0], [200, 100], [0, 100]],
    items
  };
  const rules = R.create();
  for (const r of rulesList) rules.list.push(r);
  return {doc, defs, rules};
}

// 1. Solder Mask Sliver (including Top/Bottom TH isolation & tentTop: null via default)
{
  const items = [
    {id: "p1", kind: "pad", net: "A", layer: "Top", number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "p2", kind: "pad", net: "B", layer: "Top", number: "2", x: 1.45, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "p3", kind: "pad", net: "C", layer: "Top", number: "3", x: 10, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "p4", kind: "pad", net: "D", layer: "Top", number: "4", x: 11.25, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "p5", kind: "pad", net: "E", layer: "Top", number: "5", x: 20, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "p6", kind: "pad", net: "F", layer: "Top", number: "6", x: 21.15, y: 0, w: 1, h: 1, shape: "rect"},
    // Vias with default solderMask (tentTop: null) stay tented and do NOT trigger false slivers
    {id: "v1", kind: "via", net: "G", layer: "Multi", x: 30, y: 0, diameter: 0.6, drill: 0.3},
    {id: "v2", kind: "via", net: "H", layer: "Multi", x: 30.85, y: 0, diameter: 0.6, drill: 0.3}
  ];
  const rule = {id: "sliver-1", type: "solderMaskSliver", name: "MaskSliver", comment: "", enabled: true, priority: 1, scope: ALL(), min: 0.1};
  const {doc, defs, rules} = makeBoard(items, [rule]);
  const out = R.drc(doc, defs, rules, {types: ["solderMaskSliver"]});
  assert.equal(out.violations.length, 1, "only the 0.0468 mm sliver is flagged; tented vias & gang relief skipped");
  assert.ok(out.violations[0].actual > 0.04 && out.violations[0].actual < 0.05);

  // With flagBridged: true, bridged openings are also flagged
  const b2 = makeBoard(items, [{...rule, flagBridged: true}]);
  assert.equal(R.drc(b2.doc, b2.defs, b2.rules, {types: ["solderMaskSliver"]}).violations.length, 2);
}

// 2. SMT To Corner
{
  const items = [
    {id: "p1", kind: "pad", net: "SIG1", layer: "Top", number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "t1", kind: "track", net: "SIG1", layer: "Top", width: 0.2, points: [[0, 0], [0.55, 0], [0.55, 2]]},
    {id: "p2", kind: "pad", net: "SIG2", layer: "Top", number: "2", x: 10, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "t2", kind: "track", net: "SIG2", layer: "Top", width: 0.2, points: [[10, 0], [11.0, 0], [11.0, 2]]}
  ];
  const rule = {id: "smt-c1", type: "smtToCorner", name: "SMTCorner", comment: "", enabled: true, priority: 1, scope: ALL(), min: 0.15, max: null};
  const {doc, defs, rules} = makeBoard(items, [rule]);
  const out = R.drc(doc, defs, rules, {types: ["smtToCorner"]});
  assert.equal(out.violations.length, 1);
  assert.equal(out.violations[0].id, "t1");
  assert.ok(Math.abs(out.violations[0].actual - 0.05) < 0.01);
}

// 3. SMT To Plane (including far via > 60 mm without null-deref crash!)
{
  const items = [
    {id: "p1", kind: "pad", net: "VCC", layer: "Top", number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "t1", kind: "track", net: "VCC", layer: "Top", width: 0.3, points: [[0, 0], [5, 0]]},
    {id: "v1", kind: "via", net: "VCC", layer: "Multi", x: 5, y: 0, diameter: 0.6, drill: 0.3},
    {id: "p2", kind: "pad", net: "GND", layer: "Top", number: "2", x: 0, y: 10, w: 1, h: 1, shape: "rect"},
    {id: "t2", kind: "track", net: "GND", layer: "Top", width: 0.3, points: [[0, 10], [1, 10]]},
    {id: "v2", kind: "via", net: "GND", layer: "Multi", x: 1, y: 10, diameter: 0.6, drill: 0.3},
    // Far via 90 mm away (must report violation, not crash!)
    {id: "p3", kind: "pad", net: "FAR", layer: "Top", number: "3", x: 0, y: 20, w: 1, h: 1, shape: "rect"},
    {id: "v3", kind: "via", net: "FAR", layer: "Multi", x: 90, y: 20, diameter: 0.6, drill: 0.3}
  ];
  const rule = {id: "smt-p1", type: "smtToPlane", name: "SMTPlane", comment: "", enabled: true, priority: 1, scope: ALL(), max: 2.0};
  const {doc, defs, rules} = makeBoard(items, [rule]);
  const out = R.drc(doc, defs, rules, {types: ["smtToPlane"]});
  assert.equal(out.violations.length, 2, "VCC (5 mm) and FAR (90 mm) flagged; GND (1 mm) passes");
}

// 4. SMT Neck-Down (respects entry-edge orientation on rectangular pads)
{
  const items = [
    {id: "p1", kind: "pad", net: "N1", layer: "Top", number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "t1", kind: "track", net: "N1", layer: "Top", width: 0.2, points: [[0, 0], [3, 0]]}, // 20% < 50%
    // Rectangular pad 2.0 wide x 0.5 high; track enters from top along Y (entry edge width = 2.0 mm -> 0.8/2.0 = 40% vs 160% naive)
    {id: "p2", kind: "pad", net: "N2", layer: "Top", number: "2", x: 0, y: 5, w: 2.0, h: 0.5, shape: "rect"},
    {id: "t2", kind: "track", net: "N2", layer: "Top", width: 1.2, points: [[0, 5], [0, 8]]} // 60% of 2.0 mm edge -> PASS!
  ];
  const rule = {id: "smt-n1", type: "smtNeckDown", name: "SMTNeck", comment: "", enabled: true, priority: 1, scope: ALL(), minPercent: 50, maxPercent: 100};
  const {doc, defs, rules} = makeBoard(items, [rule]);
  const out = R.drc(doc, defs, rules, {types: ["smtNeckDown"]});
  assert.equal(out.violations.length, 1, "only 20% neck-down flagged; 1.2 mm into 2.0 mm edge passes");
  assert.equal(out.violations[0].id, "t1");
}

// 5. Via Count + object-kind reads + NET_WIDE placement
{
  const items = [
    {id: "v1", kind: "via", net: "CLK", layer: "Multi", x: 0, y: 0, diameter: 0.6, drill: 0.3},
    {id: "v2", kind: "via", net: "CLK", layer: "Multi", x: 2, y: 0, diameter: 0.6, drill: 0.3},
    {id: "v3", kind: "via", net: "CLK", layer: "Multi", x: 4, y: 0, diameter: 0.6, drill: 0.3},
    {id: "v4", kind: "via", net: "DATA", layer: "Multi", x: 0, y: 5, diameter: 0.6, drill: 0.3}
  ];
  const rule = {id: "vc-1", type: "viaCount", name: "Max2Vias", comment: "", enabled: true, priority: 1, scope: ALL(), max: 2};
  const {doc, defs, rules} = makeBoard(items, [rule]);
  const out = R.drc(doc, defs, rules, {types: ["viaCount"]});
  assert.equal(out.violations.length, 1);
  assert.equal(out.violations[0].actual, 3);
  assert.ok(R.NET_WIDE.has("viaCount") && R.NET_WIDE.has("smtToPlane") && R.NET_WIDE.has("fabricationTestpointUsage"));
  assert.deepEqual(R.RULE_READS.viaCount, ["via"]);
  assert.ok(MR.affectedTypes(["via"]).includes("viaCount"));
}

// 6. Testpoint rules + Testpoint Manager (part.padFabTestpoints checked by DRC + Bottom part pad sides + singleSided)
{
  const fpDef = {
    id: "def-tp", name: "BottomSMD",
    footprint: {name: "BottomSMD", shapes: [], pads: [{number: "1", x: 0, y: 0, w: 1.0, h: 1.0, shape: "round", layer: "Bottom"}]}
  };
  const defs = new Map([[fpDef.id, fpDef]]);
  const items = [
    {id: "v1", kind: "via", net: "NET1", layer: "Multi", x: 10, y: 10, diameter: 1.0, drill: 0.4},
    {id: "v2", kind: "via", net: "NET2", layer: "Multi", x: 20, y: 10, diameter: 1.0, drill: 0.4},
    // Bottom-side part with Bottom pad must NOT be double-flipped to Top!
    {id: "u1", kind: "part", ref: "TP1", def: fpDef.id, x: 30, y: 10, layer: "Bottom", angle: 0, pinNets: {1: "NET3"}}
  ];
  const usageRule = {id: "fpu-1", type: "fabricationTestpointUsage", name: "FabTPUsage", comment: "", enabled: true, priority: 1, scope: ALL(), required: true, minCount: 1, allowTop: false, allowBottom: true, singleSided: true};
  const styleRule = {id: "fp-1", type: "fabricationTestpoint", name: "FabTPStyle", comment: "", enabled: true, priority: 1, scope: ALL(), minSize: 0.8, preferredSize: 1.0, maxSize: 2.0, minHole: 0, preferredHole: null, maxHole: 1.0, allowTop: false, allowBottom: true};
  const {doc, rules} = makeBoard(items, [usageRule, styleRule], defs);

  // Auto-assign assigns all 3 on Bottom (including Bottom part pad via part.padFabTestpoints!)
  const assigned = TPM.autoAssign(doc, defs, rules, {kind: "fab", side: "Bottom"});
  assert.equal(assigned.assigned, 3);
  assert.equal(items[2].padFabTestpoints["1"], "Bottom", "Bottom component pad assigned on Bottom (not double-flipped)");

  // DRC validates both usage AND fabricationTestpoint style on part.padFabTestpoints!
  assert.equal(R.drc(doc, defs, rules, {types: ["fabricationTestpointUsage", "fabricationTestpoint"]}).violations.length, 0);

  // If style minSize is raised above 1.0 mm, part.padFabTestpoints MUST trigger fabricationTestpoint DRC!
  styleRule.minSize = 1.5;
  const styleFail = R.drc(doc, defs, rules, {types: ["fabricationTestpoint"]});
  assert.equal(styleFail.violations.length, 3, "fabricationTestpoint checks via AND part.padFabTestpoints lands");
  styleRule.minSize = 0.8;

  // CSV export includes all 3 nets
  const csv = TPM.csv(assigned.report);
  assert.ok(csv.includes("NET1,Fabrication") && csv.includes("NET2,Fabrication") && csv.includes("NET3,Fabrication"));

  // Assembly spacing check (bottom-only)
  const assyRule = {id: "ap-1", type: "assemblyTestpoint", name: "AssyStyle", comment: "", enabled: true, priority: 1, scope: ALL(), minSize: 0.8, preferredSize: null, maxSize: 2.0, minHole: 0, preferredHole: null, maxHole: 1.0, grid: 0, clearance: 15, allowTop: false, allowBottom: true};
  rules.list.push(assyRule);
  TPM.autoAssign(doc, defs, rules, {kind: "assy", side: "Bottom"});
  assert.equal(TPM.analyze(doc, defs, rules).summary.assyCovered, 2);

  // model.js validates part.padFabTestpoints & part.padAssyTestpoints
  const baseProj = globalThis.Waffle.project("TPTest");
  const validBoard = baseProj.documents.find(d => d.kind === "pcb");
  const partCopy = Object.assign({value: "TP", rotation: 0}, structuredClone(doc.items.find(i => i.kind === "part")));
  validBoard.items = [partCopy];
  baseProj.library.push({id: fpDef.id, name: fpDef.name, footprint: {shapes: [], pads: fpDef.footprint.pads.map(p => ({shape: "rect", ...p}))}});
  globalThis.Waffle.validate(baseProj);
  const badProj = structuredClone(baseProj);
  badProj.documents.find(d => d.kind === "pcb").items[0].padFabTestpoints = {"1": "Sideways"};
  assert.throws(() => globalThis.Waffle.validate(badProj), "rejects invalid padFabTestpoints side");

  const cleared = TPM.clear(doc, {kind: "both"});
  assert.equal(cleared.cleared, 5);
  assert.equal(TPM.analyze(doc, defs, rules).summary.fabCovered, 0);
}

console.log("PASS more rules (solderMaskSliver, smtToCorner, smtToPlane, smtNeckDown, viaCount, testpoints & manager)");
