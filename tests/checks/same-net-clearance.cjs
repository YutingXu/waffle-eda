"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of ["model", "pcb-appearance", "rules", "same-net-clearance"]) require(appFile(m + ".js"));

const R = globalThis.WaffleRules;
const SN = globalThis.WaffleSameNetClearance;

function makeBoard(items, rulesList, defs = new Map()) {
  const doc = {
    id: "pcb-1", kind: "pcb", name: "Board", grid: 1,
    outline: [[0, 0], [300, 0], [300, 100], [0, 100]],
    items
  };
  const rules = R.create();
  for (const r of rulesList) rules.list.push(r);
  return {doc, defs, rules};
}

const snRule = (props = {}) => ({
  id: "sn-1", type: "sameNetClearance", name: "SameNetClearance_1",
  comment: "", enabled: true, priority: 1,
  scope: globalThis.WaffleDesignQueryRecord.selector("all"),
  scope2: globalThis.WaffleDesignQueryRecord.selector("all"),
  gap: 0.2,
  ...props
});

const track = (id, net, points, width = 0.2, layer = "Top", extra = {}) => ({id, kind: "track", net, layer, width, points, ...extra});
const via = (id, net, x, y, diameter = 0.6, drill = 0.3) => ({id, kind: "via", net, layer: "Multi", x, y, diameter, drill});
const pad = (id, net, x, y, w = 1, h = 1, shape = "rect", layer = "Top") => ({id, kind: "pad", net, layer, number: "1", x, y, w, h, shape});

// 1. Connected same-net tracks & pads (gap == 0) are never flagged; near-misses (0 < gap < 0.2) ARE flagged.
{
  const items = [
    pad("p1", "SIG", 0, 0, 1, 1),
    track("t1", "SIG", [[0, 0], [3, 0]], 0.2),
    track("t2", "SIG", [[1, 0.3], [3, 0.3]], 0.2), // gap = 0.1 mm < 0.2
    track("t3", "OTHER", [[1, -0.3], [3, -0.3]], 0.2)
  ];
  const {doc, defs, rules} = makeBoard(items, [snRule({gap: 0.2})]);
  const out = R.drc(doc, defs, rules, {types: ["sameNetClearance"]});
  assert.equal(out.violations.length, 1, "flags only the same-net near-miss");
  assert.ok(Math.abs(out.violations[0].actual - 0.1) < 1e-3);
}

// 2. Outgoing dogleg exit from rect pad, ROUND pad, and VIA (strictly non-overlapping: 0 < g.d < 0.2)
{
  // Rect pad edge at x=0.5; stub exits to x=0.68 (edge gap from t-exit endpoint to pad = 0.68 - 0.1 - 0.5 = 0.08 > 0!)
  const itemsRect = [
    pad("p1", "SIG", 0, 0, 1, 1, "rect"),
    track("t-stub", "SIG", [[0, 0], [0.68, 0]], 0.2),
    track("t-exit", "SIG", [[0.68, 0], [2.5, 1.82]], 0.2)
  ];
  assert.equal(R.drc(makeBoard(itemsRect, [snRule({gap: 0.2})]).doc, new Map(), makeBoard(itemsRect, [snRule({gap: 0.2})]).rules, {types: ["sameNetClearance"]}).violations.length, 0, "rect pad dogleg exit skipped");

  // Round pad (radius 0.5) + stub to x=0.68 (g.d = 0.08 > 0)
  const itemsRound = [
    pad("p1", "SIG", 0, 0, 1, 1, "round"),
    track("t-stub", "SIG", [[0, 0], [0.68, 0]], 0.2),
    track("t-exit", "SIG", [[0.68, 0], [2.5, 1.82]], 0.2)
  ];
  const bRound = makeBoard(itemsRound, [snRule({gap: 0.2})]);
  assert.equal(R.drc(bRound.doc, bRound.defs, bRound.rules, {types: ["sameNetClearance"]}).violations.length, 0, "round pad dogleg exit skipped");

  // Via (radius 0.3) + stub to x=0.48 (g.d = 0.08 > 0)
  const itemsVia = [
    via("v1", "SIG", 0, 0, 0.6, 0.3),
    track("t-stub", "SIG", [[0, 0], [0.48, 0]], 0.2),
    track("t-exit", "SIG", [[0.48, 0], [2.0, 1.52]], 0.2)
  ];
  const bVia = makeBoard(itemsVia, [snRule({gap: 0.2})]);
  assert.equal(R.drc(bVia.doc, bVia.defs, bVia.rules, {types: ["sameNetClearance"]}).violations.length, 0, "via dogleg exit skipped");
}

// 3. Non-adjacent segments of a U-turn (including unequal-width separate tracks) ARE flagged!
{
  const items = [track("u1", "SIG", [[0, 0], [5, 0], [5, 0.28], [0, 0.28]], 0.2)];
  const b = makeBoard(items, [snRule({gap: 0.2})]);
  const out = R.drc(b.doc, b.defs, b.rules, {types: ["sameNetClearance"]});
  assert.equal(out.violations.length, 1, "U-turn non-adjacent segments flagged");
  assert.ok(Math.abs(out.violations[0].actual - 0.08) < 1e-3);

  // Separate unequal-width tracks forming a tight parallel U-turn must NOT be suppressed as outgoing continuation
  const uturnSep = [
    track("s0", "SIG", [[0, 0], [5, 0]], 0.15),
    track("s1", "SIG", [[5, 0], [5, 0.375]], 0.2),
    track("s2", "SIG", [[5, 0.375], [0, 0.375]], 0.4) // gap = 0.375 - 0.075 - 0.2 = 0.10 < 0.2
  ];
  const bu = makeBoard(uturnSep, [snRule({gap: 0.2})]);
  assert.equal(R.drc(bu.doc, bu.defs, bu.rules, {types: ["sameNetClearance"]}).violations.length, 1, "unequal-width parallel U-turn is NOT suppressed");

  // Disabled via checkSameTrack: false
  const bOff = makeBoard(items, [snRule({gap: 0.2, checkSameTrack: false})]);
  assert.equal(R.drc(bOff.doc, bOff.defs, bOff.rules, {types: ["sameNetClearance"]}).violations.length, 0);
}

// 4. Multi-pad footprint: ignoreFootprintPadPairs true vs false (full === incremental parity)
{
  const def = {
    id: "fp-2pad", name: "DualPad",
    footprint: {
      name: "DualPad", shapes: [],
      pads: [
        {number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"},
        {number: "2", x: 1.1, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"} // edge gap = 0.1 < 0.2
      ]
    }
  };
  const defs = new Map([[def.id, def]]);
  const part = {id: "u1", kind: "part", ref: "U1", def: def.id, x: 10, y: 10, layer: "Top", angle: 0, pinNets: {1: "GND", 2: "GND"}};
  const bIgn = makeBoard([part], [snRule({gap: 0.2, ignoreFootprintPadPairs: true})], defs);
  assert.equal(R.drc(bIgn.doc, defs, bIgn.rules, {types: ["sameNetClearance"]}).violations.length, 0);

  const bCheck = makeBoard([part], [snRule({gap: 0.2, ignoreFootprintPadPairs: false})], defs);
  const fullV = R.drc(bCheck.doc, defs, bCheck.rules, {types: ["sameNetClearance"]}).violations;
  const incV = SN.create().update(bCheck.doc, defs, bCheck.rules, null).violations;
  assert.equal(fullV.length, 1, "full DRC flags same-footprint pads when ignoreFootprintPadPairs=false");
  assert.equal(incV.length, 1, "incremental DRC matches full DRC on same-footprint pads");
}

// 5. Object-kind clearance matrix override
{
  const items = [via("v1", "GND", 0, 0, 0.6, 0.3), via("v2", "GND", 0.75, 0, 0.6, 0.3)];
  const b = makeBoard(items, [snRule({gap: 0.1, objects: {"via-via": 0.25}})]);
  const out = R.drc(b.doc, b.defs, b.rules, {types: ["sameNetClearance"]});
  assert.equal(out.violations.length, 1);
  assert.equal(out.violations[0].required, 0.25);
}

// 6. Incremental engine: locality on 200-segment net + bridge insertion/deletion parity + silk skip
{
  const items = [];
  for (let i = 0; i < 200; i++) items.push(track("seg-" + i, "BIG_NET", [[i * 2, 0], [i * 2 + 1, 0]], 0.2));
  const {doc, defs, rules} = makeBoard(items, [snRule({gap: 0.2})]);
  const inc = SN.create();
  assert.equal(inc.update(doc, defs, rules, null).violations.length, 0);

  // Move seg-100 close to seg-101
  const target = doc.items[100];
  target.points = [[200, 0], [201.7, 0]];
  const res = inc.update(doc, defs, rules, {ids: new Set(["seg-100"]), items: new Map([["seg-100", target]])});
  assert.equal(res.mode, "incremental");
  assert.equal(res.checkedItems, 1);
  assert.ok(res.checkedNeighbors <= 4, "checked only immediate spatial neighbours (" + res.checkedNeighbors + ")");
  assert.equal(res.violations.length, 1);
  assert.equal(R.drc(doc, defs, rules, {types: ["sameNetClearance"]}).violations.length, 1);

  // Move back -> clears incrementally
  target.points = [[200, 0], [201, 0]];
  assert.equal(inc.update(doc, defs, rules, {ids: new Set(["seg-100"]), items: new Map([["seg-100", target]])}).violations.length, 0);

  // Silk graphic edit returns mode: "none"
  const silk = {id: "g-1", kind: "graphic", layer: "Silk", width: 0.1, points: [[0, 10], [5, 10]]};
  doc.items.push(silk);
  const resSilk = inc.update(doc, defs, rules, {ids: new Set(["g-1"]), items: new Map([["g-1", silk]])});
  assert.equal(resSilk.mode, "none");
  assert.equal(resSilk.checkedNeighbors, 0);

  // Bridge insertion & deletion parity: pad + non-touching exit track (violation) -> insert connecting stub (clears!) -> remove stub (re-flags!)
  const bBridge = makeBoard([
    pad("bp1", "BNET", 0, 0, 1, 1, "round"),
    track("bexit", "BNET", [[0.68, 0], [2.5, 1.82]], 0.2)
  ], [snRule({gap: 0.2})]);
  const incB = SN.create();
  assert.equal(incB.update(bBridge.doc, bBridge.defs, bBridge.rules, null).violations.length, 1);
  const stub = track("bstub", "BNET", [[0, 0], [0.68, 0]], 0.2);
  bBridge.doc.items.push(stub);
  const afterInsert = incB.update(bBridge.doc, bBridge.defs, bBridge.rules, {ids: new Set(["bstub"]), items: new Map([["bstub", stub]])});
  assert.equal(afterInsert.violations.length, 0, "inserting bridge stub clears violation incrementally");
  assert.equal(R.drc(bBridge.doc, bBridge.defs, bBridge.rules, {types: ["sameNetClearance"]}).violations.length, 0);

  bBridge.doc.items.pop();
  const afterDelete = incB.update(bBridge.doc, bBridge.defs, bBridge.rules, {ids: new Set(["bstub"]), items: new Map()});
  assert.equal(afterDelete.violations.length, 1, "deleting bridge stub restores violation incrementally");
}

// 7. Round-2 geometry cases: arcs, rounded corners, pad->arc, multi-vertex straight polylines,
//    parallel-to-flat-pad-edge overshoot, shallow hairpin U-turn, non-overlapping layers
{
  const runArc = (items, opts) => {
    const b = makeBoard(items, [snRule(opts)]);
    return R.drc(b.doc, b.defs, b.rules, {types: ["sameNetClearance"]}).violations;
  };
  const mkArc = (id, arc, width = 0.15) => ({id, kind: "track", net: "N1", layer: "Top", width, points: globalThis.Waffle.arcProjection(arc), arc});
  // Bare 90° copper arc: no self false positive
  const q90 = {kind: "arc", c: [0, 0], r: 1, start: 90, end: 0, ccw: false};
  assert.ok(globalThis.WaffleGeometryCurves.pathPoints(mkArc("a1", q90), 0.001).length > 10, "arc tessellates into >10 chords");
  assert.equal(runArc([mkArc("a1", q90)], {gap: 0.3}).length, 0, "bare 90-deg copper arc has no self FP");

  // Rounded 90° corner (track -> arc -> track): no false positive
  const q90Pts = globalThis.Waffle.arcProjection(q90);
  assert.equal(runArc([
    {id: "t1", kind: "track", net: "N1", layer: "Top", width: 0.15, points: [[-3, q90Pts[0][1]], q90Pts[0]]},
    mkArc("a1", q90),
    {id: "t2", kind: "track", net: "N1", layer: "Top", width: 0.15, points: [q90Pts[q90Pts.length - 1], [q90Pts[q90Pts.length - 1][0], 3]]}
  ], {gap: 0.25}).length, 0, "rounded 90-deg corner has no FP");

  // Pad -> arc exit: no false positive
  assert.equal(runArc([
    {id: "p1", kind: "pad", net: "N1", layer: "Top", x: q90Pts[0][0], y: q90Pts[0][1], w: 0.6, h: 0.6, shape: "round"},
    mkArc("a1", q90)
  ], {gap: 0.25}).length, 0, "pad -> arc exit has no FP");

  // >180° C-arc with close open ends MUST be flagged
  const cArc = {kind: "arc", c: [0, 0], r: 0.5, start: 15, end: 345, ccw: true};
  assert.equal(runArc([mkArc("c1", cArc)], {gap: 0.25}).length, 1, ">180-deg C-arc with close ends is flagged");

  // Multi-vertex straight polyline with short segments (< gap): no self false positive
  assert.equal(runArc([
    {id: "ts", kind: "track", net: "N1", layer: "Top", width: 0.1, points: [[10, 0], [10.15, 0], [10.30, 0], [10.45, 0], [10.60, 0]]}
  ], {gap: 0.3}).length, 0, "multi-vertex straight polyline has no self FP");

  // 90° turn running parallel along a short flat pad edge MUST be flagged (no probe overshoot)
  assert.equal(runArc([
    {id: "p1", kind: "pad", net: "N1", layer: "Top", x: 0, y: 0, w: 1.0, h: 0.3, shape: "rect"},
    {id: "s1", kind: "track", net: "N1", layer: "Top", width: 0.2, points: [[0, 0], [0.68, 0]]},
    {id: "e1", kind: "track", net: "N1", layer: "Top", width: 0.2, points: [[0.68, 0], [0.68, 2.0]]}
  ], {gap: 0.5}).length, 1, "90-deg turn parallel to short flat pad edge is flagged");

  // Shallow 4.6° hairpin U-turn MUST be flagged
  assert.equal(runArc([
    {id: "t1", kind: "track", net: "N1", layer: "Top", width: 0.2, points: [[0, 0], [5, 0]]},
    {id: "s1", kind: "track", net: "N1", layer: "Top", width: 0.2, points: [[5, 0], [5, 0.3]]},
    {id: "t2", kind: "track", net: "N1", layer: "Top", width: 0.2, points: [[5, 0.3], [0, 0.7]]}
  ], {gap: 0.2}).length, 1, "shallow hairpin U-turn is flagged");

  // Non-overlapping copper layers (Top vs Bottom) are never flagged
  assert.equal(runArc([
    {id: "top1", kind: "track", net: "N1", layer: "Top", width: 0.2, points: [[0, 0], [5, 0]]},
    {id: "bot1", kind: "track", net: "N1", layer: "Bottom", width: 0.2, points: [[0, 0.25], [5, 0.25]]}
  ], {gap: 0.2}).length, 0, "Top vs Bottom same-net tracks do not collide");
}

// 8. READS declaration and rulesReadingKinds
{
  assert.ok(Array.isArray(R.RULE_READS.sameNetClearance));
  assert.deepEqual(R.rulesReadingKinds(["sameNetClearance", "viaCount"], new Set(["track"])), ["sameNetClearance"]);
}

console.log("PASS same-net clearance (full, incremental locality, arcs, dogleg, flat-edge, hairpin, U-turn, footprint pads, bridge insert/delete, matrix, kind filtering)");
