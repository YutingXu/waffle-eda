"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "model", "spatial", "geometry", "pcb-appearance", "land-contours", "resolved-geometry-curves",
  "pcb-draw", "net-intent", "signals", "altium-rules", "component-classes",
  "design-query-record", "calculation-intent", "calculation-core", "note-fields",
  "query-fields", "design-query-parser", "design-query-geometry", "design-query-context",
  "design-query-index", "design-query", "query-exchange",
  "rules", "project-rules", "same-net-clearance", "drc-online"
]) {
  try { require(appFile(m + ".js")); } catch (e) {
    if (m === "resolved-geometry-curves") require("../../app/kernel/geometry/resolved-geometry-curves.js");
    else if (m === "land-contours") require("../../app/kernel/geometry/land-contours.js");
    else if (m === "same-net-clearance") require("../../app/packages/drc/same-net-clearance.js");
    else throw e;
  }
}

const R = globalThis.WaffleRules;
const SN = globalThis.WaffleSameNetClearance;

function makeBoard(items, rulesList) {
  const doc = {
    id: "pcb-1", kind: "pcb", name: "Board", grid: 1,
    outline: [[0, 0], [300, 0], [300, 100], [0, 100]],
    items
  };
  const rules = R.create();
  for (const r of rulesList) rules.list.push(r);
  return {doc, defs: new Map(), rules};
}

const snRule = (props = {}) => ({
  id: "sn-1", type: "sameNetClearance", name: "SameNetClearance_1",
  comment: "", enabled: true, priority: 1,
  scope: globalThis.WaffleDesignQueryRecord.selector("all"),
  scope2: globalThis.WaffleDesignQueryRecord.selector("all"),
  gap: 0.2,
  ...props
});

const track = (id, net, points, width = 0.2, layer = "Top") => ({id, kind: "track", net, layer, width, points});
const via = (id, net, x, y, diameter = 0.6, drill = 0.3) => ({id, kind: "via", net, layer: "Multi", x, y, diameter, drill});
const pad = (id, net, x, y, w = 1, h = 1, layer = "Top") => ({id, kind: "pad", net, layer, number: "1", x, y, w, h, shape: "rect"});

// 1. Connected same-net tracks & pads (gap == 0) are never flagged; near-misses (0 < gap < 0.2) ARE flagged.
{
  const items = [
    pad("p1", "SIG", 0, 0, 1, 1),
    // Connected exiting track (starts inside pad)
    track("t1", "SIG", [[0, 0], [3, 0]], 0.2),
    // Separate track of SAME net running parallel 0.1 mm away (center-to-center 0.3 mm, width 0.2 -> edge gap 0.1 mm < 0.2)
    track("t2", "SIG", [[1, 0.3], [3, 0.3]], 0.2),
    // Track on DIFFERENT net 0.1 mm away (must NOT be flagged by sameNetClearance)
    track("t3", "OTHER", [[1, -0.3], [3, -0.3]], 0.2)
  ];
  const {doc, defs, rules} = makeBoard(items, [snRule({gap: 0.2})]);
  const out = R.drc(doc, defs, rules, {types: ["sameNetClearance"]});
  assert.equal(out.violations.length, 1, "flags only the same-net near-miss");
  assert.equal(out.violations[0].type, "sameNetClearance");
  assert.ok(Math.abs(out.violations[0].actual - 0.1) < 1e-3, "actual gap is 0.1 mm, got " + out.violations[0].actual);
}

// 2. Outgoing dogleg exit from a pad: short stub touching pad + angled continuation moving away is NOT flagged.
{
  const items = [
    pad("p1", "SIG", 0, 0, 1, 1),
    track("t-stub", "SIG", [[0, 0], [0.55, 0]], 0.2),
    track("t-exit", "SIG", [[0.55, 0], [2.5, 1.95]], 0.2)
  ];
  const {doc, defs, rules} = makeBoard(items, [snRule({gap: 0.2})]);
  const out = R.drc(doc, defs, rules, {types: ["sameNetClearance"]});
  assert.equal(out.violations.length, 0, "outgoing pad-exit dogleg must not false-positive");
}

// 3. Non-adjacent segments of a U-turn polyline track ARE flagged when gap < rule; consecutive segments are NOT.
{
  const items = [
    track("u1", "SIG", [[0, 0], [5, 0], [5, 0.28], [0, 0.28]], 0.2)
  ];
  const {doc, defs, rules} = makeBoard(items, [snRule({gap: 0.2})]);
  const out = R.drc(doc, defs, rules, {types: ["sameNetClearance"]});
  assert.equal(out.violations.length, 1, "U-turn non-adjacent segments flagged (gap 0.08 < 0.2)");
  assert.ok(Math.abs(out.violations[0].actual - 0.08) < 1e-3);

  // Disabled via checkSameTrack: false
  const {doc: doc2, defs: defs2, rules: rules2} = makeBoard(items, [snRule({gap: 0.2, checkSameTrack: false})]);
  const out2 = R.drc(doc2, defs2, rules2, {types: ["sameNetClearance"]});
  assert.equal(out2.violations.length, 0, "checkSameTrack=false skips self-track checks");
}

// 4. Object-kind clearance matrix override works on sameNetClearance.
{
  const items = [
    via("v1", "GND", 0, 0, 0.6, 0.3),
    via("v2", "GND", 0.75, 0, 0.6, 0.3) // edge gap = 0.75 - 0.6 = 0.15 mm
  ];
  const {doc, defs, rules} = makeBoard(items, [snRule({gap: 0.1, objects: {"via-via": 0.25}})]);
  const out = R.drc(doc, defs, rules, {types: ["sameNetClearance"]});
  assert.equal(out.violations.length, 1, "via-via matrix cell overrides base gap");
  assert.equal(out.violations[0].required, 0.25);
}

// 5. Incremental engine: editing 1 segment on a 200-segment net checks ONLY that object and its local spatial neighbours,
//    NEVER walking the entire net, and matches full DRC identically!
{
  const items = [];
  // Create 200 spaced-out tracks on the same net "BIG_NET" along X = 0..400
  for (let i = 0; i < 200; i++) {
    items.push(track("seg-" + i, "BIG_NET", [[i * 2, 0], [i * 2 + 1, 0]], 0.2));
  }
  const {doc, defs, rules} = makeBoard(items, [snRule({gap: 0.2})]);
  const inc = SN.create();
  const initial = inc.update(doc, defs, rules, null);
  assert.equal(initial.mode, "full");
  assert.equal(initial.violations.length, 0);

  // Move seg-100 close to seg-101 (gap = 0.1 mm)
  const target = doc.items[100];
  target.points = [[200, 0], [201.7, 0]]; // seg-101 starts at x=202; center gap = 0.3, edge gap = 0.1 < 0.2
  const res = inc.update(doc, defs, rules, {ids: new Set(["seg-100"]), items: new Map([["seg-100", target]])});
  assert.equal(res.mode, "incremental");
  assert.equal(res.checkedItems, 1, "only 1 changed item re-extracted");
  assert.ok(res.checkedNeighbors <= 4, "checked only immediate spatial neighbours (" + res.checkedNeighbors + "), never all 200 net segments");
  assert.equal(res.violations.length, 1, "detected the new same-net clearance violation");
  assert.ok(Math.abs(res.violations[0].actual - 0.1) < 1e-3);

  // Verify incremental equals full DRC
  const full = R.drc(doc, defs, rules, {types: ["sameNetClearance"]});
  assert.equal(full.violations.length, res.violations.length);

  // Move seg-100 back to safe gap -> violation clears incrementally
  target.points = [[200, 0], [201, 0]];
  const res2 = inc.update(doc, defs, rules, {ids: new Set(["seg-100"]), items: new Map([["seg-100", target]])});
  assert.equal(res2.mode, "incremental");
  assert.equal(res2.violations.length, 0, "violation cleared incrementally");

  // Editing an unrelated silk graphic skips sameNetClearance completely (mode: none)
  const silk = {id: "g-1", kind: "graphic", layer: "Silk", width: 0.1, points: [[0, 10], [5, 10]]};
  doc.items.push(silk);
  const res3 = inc.update(doc, defs, rules, {ids: new Set(["g-1"]), items: new Map([["g-1", silk]])});
  assert.equal(res3.checkedNeighbors, 0);
}

// 6. Verify READS declaration and rulesReadingKinds filtering
{
  assert.ok(Array.isArray(R.RULE_READS.sameNetClearance));
  assert.ok(R.RULE_READS.sameNetClearance.includes("track"));
  const kept = R.rulesReadingKinds(["sameNetClearance", "viaCount"], new Set(["track"]));
  assert.deepEqual(kept, ["sameNetClearance"], "track edit skips viaCount (which reads only vias)");
}

console.log("PASS same-net clearance (full, incremental locality, dogleg, U-turn, matrix, kind filtering)");
