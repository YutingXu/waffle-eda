"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "model", "spatial", "geometry", "pcb-appearance", "land-contours", "resolved-geometry-curves",
  "pcb-draw", "net-intent", "signals", "altium-rules", "component-classes",
  "design-query-record", "calculation-intent", "calculation-core", "note-fields",
  "query-fields", "design-query-parser", "design-query-geometry", "design-query-context",
  "design-query-index", "design-query", "query-exchange",
  "rules", "project-rules", "more-rules", "testpoint-manager"
]) {
  try { require(appFile(m + ".js")); } catch (e) {
    if (m === "resolved-geometry-curves") require("../../app/kernel/geometry/resolved-geometry-curves.js");
    else if (m === "land-contours") require("../../app/kernel/geometry/land-contours.js");
    else if (m === "more-rules") require("../../app/packages/drc/more-rules.js");
    else if (m === "testpoint-manager") require("../../app/packages/drc/testpoint-manager.js");
    else throw e;
  }
}

const R = globalThis.WaffleRules;
const MR = globalThis.WaffleMoreRules;
const TPM = globalThis.WaffleTestpointManager;
const ALL = () => globalThis.WaffleDesignQueryRecord.selector("all");

function makeBoard(items, rulesList, defs = new Map()) {
  const doc = {
    id: "pcb-1", kind: "pcb", name: "TestBoard", grid: 1,
    outline: [[0, 0], [100, 0], [100, 100], [0, 100]],
    items
  };
  const rules = R.create();
  for (const r of rulesList) rules.list.push(r);
  return {doc, defs, rules};
}

// 1. Solder Mask Sliver
{
  // Two SMD pads 0.45 mm apart edge-to-edge (centers at x=0 and x=1.45, width 1.0).
  // Default solderMask expansion is 0.1016 mm per side -> mask opening gap = 0.45 - 2*0.1016 = 0.2468 mm (passes 0.1 mm).
  // Two closer SMD pads 0.25 mm apart edge-to-edge (centers at x=10 and x=11.25, width 1.0) -> mask gap = 0.25 - 0.2032 = 0.0468 mm (< 0.1 mm sliver!).
  const items = [
    {id: "p1", kind: "pad", net: "A", layer: "Top", number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "p2", kind: "pad", net: "B", layer: "Top", number: "2", x: 1.45, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "p3", kind: "pad", net: "C", layer: "Top", number: "3", x: 10, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "p4", kind: "pad", net: "D", layer: "Top", number: "4", x: 11.25, y: 0, w: 1, h: 1, shape: "rect"},
    // Bridged (gang relief) pair: edge gap 0.15 mm -> mask gap < 0 (overlapping openings)
    {id: "p5", kind: "pad", net: "E", layer: "Top", number: "5", x: 20, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "p6", kind: "pad", net: "F", layer: "Top", number: "6", x: 21.15, y: 0, w: 1, h: 1, shape: "rect"}
  ];
  const rule = {id: "sliver-1", type: "solderMaskSliver", name: "MaskSliver", comment: "", enabled: true, priority: 1, scope: ALL(), min: 0.1};
  const {doc, defs, rules} = makeBoard(items, [rule]);
  const out = R.drc(doc, defs, rules, {types: ["solderMaskSliver"]});
  assert.equal(out.violations.length, 1, "only the 0.0468 mm sliver is flagged; gang relief is skipped by default");
  assert.ok(out.violations[0].actual > 0.04 && out.violations[0].actual < 0.05);

  // With flagBridged: true, bridged openings are also flagged
  const {doc: doc2, defs: defs2, rules: rules2} = makeBoard(items, [{...rule, flagBridged: true}]);
  const out2 = R.drc(doc2, defs2, rules2, {types: ["solderMaskSliver"]});
  assert.equal(out2.violations.length, 2, "flagBridged reports gang-relieved openings too");
}

// 2. SMT To Corner
{
  const items = [
    // SMD pad at (0,0), 1x1 (edge at x=0.5). Track exits straight to x=0.55 (0.05 mm past edge!) then bends 90 deg -> violates min=0.15
    {id: "p1", kind: "pad", net: "SIG1", layer: "Top", number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "t1", kind: "track", net: "SIG1", layer: "Top", width: 0.2, points: [[0, 0], [0.55, 0], [0.55, 2]]},
    // SMD pad at (10,0), 1x1 (edge at x=10.5). Track exits straight to x=11.0 (0.5 mm past edge) then bends -> passes min=0.15
    {id: "p2", kind: "pad", net: "SIG2", layer: "Top", number: "2", x: 10, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "t2", kind: "track", net: "SIG2", layer: "Top", width: 0.2, points: [[10, 0], [11.0, 0], [11.0, 2]]}
  ];
  const rule = {id: "smt-c1", type: "smtToCorner", name: "SMTCorner", comment: "", enabled: true, priority: 1, scope: ALL(), min: 0.15, max: null};
  const {doc, defs, rules} = makeBoard(items, [rule]);
  const out = R.drc(doc, defs, rules, {types: ["smtToCorner"]});
  assert.equal(out.violations.length, 1, "only short exit corner violates smtToCorner");
  assert.equal(out.violations[0].id, "t1");
  assert.ok(Math.abs(out.violations[0].actual - 0.05) < 0.01);
}

// 3. SMT To Plane
{
  const items = [
    {id: "p1", kind: "pad", net: "VCC", layer: "Top", number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "t1", kind: "track", net: "VCC", layer: "Top", width: 0.3, points: [[0, 0], [5, 0]]},
    {id: "v1", kind: "via", net: "VCC", layer: "Multi", x: 5, y: 0, diameter: 0.6, drill: 0.3},
    {id: "p2", kind: "pad", net: "GND", layer: "Top", number: "2", x: 0, y: 10, w: 1, h: 1, shape: "rect"},
    {id: "t2", kind: "track", net: "GND", layer: "Top", width: 0.3, points: [[0, 10], [1, 10]]},
    {id: "v2", kind: "via", net: "GND", layer: "Multi", x: 1, y: 10, diameter: 0.6, drill: 0.3}
  ];
  const rule = {id: "smt-p1", type: "smtToPlane", name: "SMTPlane", comment: "", enabled: true, priority: 1, scope: ALL(), max: 2.0};
  const {doc, defs, rules} = makeBoard(items, [rule]);
  const out = R.drc(doc, defs, rules, {types: ["smtToPlane"]});
  assert.equal(out.violations.length, 1, "VCC pad is 5 mm from via (> 2 mm); GND pad is 1 mm (ok)");
  assert.equal(out.violations[0].id, "p1");
}

// 4. SMT Neck-Down
{
  const items = [
    // Pad width 1.0 mm, track width 0.2 mm (20% < 50% minPercent -> violation!)
    {id: "p1", kind: "pad", net: "N1", layer: "Top", number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"},
    {id: "t1", kind: "track", net: "N1", layer: "Top", width: 0.2, points: [[0, 0], [3, 0]]},
    // Pad width 1.0 mm, track width 0.6 mm (60%, inside 50..100% -> pass!)
    {id: "p2", kind: "pad", net: "N2", layer: "Top", number: "2", x: 0, y: 5, w: 1, h: 1, shape: "rect"},
    {id: "t2", kind: "track", net: "N2", layer: "Top", width: 0.6, points: [[0, 5], [3, 5]]}
  ];
  const rule = {id: "smt-n1", type: "smtNeckDown", name: "SMTNeck", comment: "", enabled: true, priority: 1, scope: ALL(), minPercent: 50, maxPercent: 100};
  const {doc, defs, rules} = makeBoard(items, [rule]);
  const out = R.drc(doc, defs, rules, {types: ["smtNeckDown"]});
  assert.equal(out.violations.length, 1, "20% neck-down flagged, 60% passes");
  assert.equal(out.violations[0].id, "t1");
  assert.equal(out.violations[0].actual, 20);
}

// 5. Via Count + object-kind reads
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
  assert.equal(out.violations.length, 1, "CLK has 3 vias > 2; DATA has 1");
  assert.equal(out.violations[0].actual, 3);
  assert.deepEqual(R.RULE_READS.viaCount, ["via"]);
  assert.deepEqual(MR.affectedTypes(["track"]), ["smtToCorner", "smtToPlane", "smtNeckDown"]);
  assert.ok(MR.affectedTypes(["via"]).includes("viaCount"));
}

// 6. Testpoint rules + Testpoint Manager (analyze, autoAssign, usage DRC, assembly style, clear, csv)
{
  const items = [
    {id: "v1", kind: "via", net: "NET1", layer: "Multi", x: 10, y: 10, diameter: 1.0, drill: 0.4},
    {id: "v2", kind: "via", net: "NET2", layer: "Multi", x: 20, y: 10, diameter: 1.0, drill: 0.4},
    {id: "p1", kind: "pad", net: "NET3", layer: "Bottom", number: "1", x: 30, y: 10, w: 1.2, h: 1.2, shape: "round"}
  ];
  const usageRule = {id: "fpu-1", type: "fabricationTestpointUsage", name: "FabTPUsage", comment: "", enabled: true, priority: 1, scope: ALL(), required: true, minCount: 1, allowTop: true, allowBottom: true, singleSided: false};
  const styleRule = {id: "fp-1", type: "fabricationTestpoint", name: "FabTPStyle", comment: "", enabled: true, priority: 1, scope: ALL(), minSize: 0.8, preferredSize: 1.0, maxSize: 2.0, minHole: 0, preferredHole: null, maxHole: 1.0, allowTop: true, allowBottom: true};
  const {doc, defs, rules} = makeBoard(items, [usageRule, styleRule]);

  // Initially 0 of 3 nets covered -> 3 fabricationTestpointUsage violations
  const before = R.drc(doc, defs, rules, {types: ["fabricationTestpointUsage", "fabricationTestpoint"]});
  assert.equal(before.violations.length, 3, "all 3 nets missing fab testpoint");

  const rep0 = TPM.analyze(doc, defs, rules);
  assert.equal(rep0.summary.totalNets, 3);
  assert.equal(rep0.summary.fabCovered, 0);

  // Auto-assign assigns all 3 in one edit batch
  const assigned = TPM.autoAssign(doc, defs, rules, {kind: "fab", side: "Bottom"});
  assert.equal(assigned.assigned, 3);
  assert.equal(assigned.skipped.length, 0);
  assert.equal(assigned.touched.length, 3);
  assert.equal(assigned.report.summary.fabCovered, 3);
  assert.equal(assigned.report.summary.fabPercent, 100);

  // DRC now passes completely!
  const after = R.drc(doc, defs, rules, {types: ["fabricationTestpointUsage", "fabricationTestpoint"]});
  assert.equal(after.violations.length, 0, "all 3 nets now satisfy fab testpoint usage & style");

  // CSV export includes all 3 nets
  const csv = TPM.csv(assigned.report);
  assert.ok(csv.includes("NET1,Fabrication") && csv.includes("NET2,Fabrication") && csv.includes("NET3,Fabrication"));

  // Assembly testpoint style spacing check (bottom-only ICT fixture: allowTop: false)
  const assyRule = {id: "ap-1", type: "assemblyTestpoint", name: "AssyStyle", comment: "", enabled: true, priority: 1, scope: ALL(), minSize: 0.8, preferredSize: null, maxSize: 2.0, minHole: 0, preferredHole: null, maxHole: 1.0, grid: 0, clearance: 15, allowTop: false, allowBottom: true};
  rules.list.push(assyRule);
  TPM.autoAssign(doc, defs, rules, {kind: "assy", side: "Bottom"});
  // With 15 mm probe spacing on Bottom only, NET1 (x=10) and NET3 (x=30) can be assigned (20 mm apart), NET2 (x=20) is skipped!
  const repAssy = TPM.analyze(doc, defs, rules);
  assert.equal(repAssy.summary.assyCovered, 2, "autoAssign respects bottom-only probe-to-probe spacing rule");

  // Clear restores uncovered state
  const cleared = TPM.clear(doc, {kind: "both"});
  assert.equal(cleared.cleared, 5);
  assert.equal(TPM.analyze(doc, defs, rules).summary.fabCovered, 0);
}

console.log("PASS more rules (solderMaskSliver, smtToCorner, smtToPlane, smtNeckDown, viaCount, testpoints & manager)");
