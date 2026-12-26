"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of ["model", "pcb-appearance", "rules", "viastack", "mask-openings", "more-rules", "testpoint-manager"]) require(appFile(m + ".js"));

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

  // Via openings are the export's (WaffleMaskOpenings): a via's own expansion does not open it, its own
  // tenting or a mask rule does.
  const pair = extra => [0, .65].map((x, i) => ({id: "w" + i, kind: "via", net: "N" + i, layer: "Multi", x, y: 50, diameter: .6, drill: .3, maskExpansion: 0, ...extra}));
  const slivers = (vias, mask = {}) => {
    const b = makeBoard(vias, [rule]);
    Object.assign(b.rules.list.find(r => r.type === "solderMask"), mask);
    return R.drc(b.doc, b.defs, b.rules, {types: ["solderMaskSliver"]}).violations.length;
  };
  assert.equal(slivers(pair({})), 0, "the export tents vias with no tent flag");
  assert.equal(slivers(pair({tent: {top: false, bottom: false}})), 2, "own tenting opens both faces");
  assert.equal(slivers(pair({}), {tentTop: false}), 1, "a mask rule opens the top face");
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
  // Pads of one net on two sides: the blind via beside them serves the top one only.
  const sides = makeBoard([
    ...["Top", "Bottom"].map(layer => ({id: layer, kind: "pad", net: "VCC", layer, number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"})),
    {id: "blind", kind: "via", net: "VCC", layer: "Multi", fromLayer: "Top", toLayer: "Inner 1", x: 1, y: 0, diameter: 0.6, drill: 0.3},
    {id: "through", kind: "via", net: "VCC", layer: "Multi", x: 20, y: 0, diameter: 0.6, drill: 0.3}
  ], [rule]);
  // (With the via stacks' module, which says itself where a via has a land, and without it.)
  const stacks = globalThis.WaffleViaStack;
  assert.ok(stacks);
  for (const VS of [stacks, undefined]) {
    globalThis.WaffleViaStack = VS;
    assert.deepEqual(R.drc(sides.doc, sides.defs, sides.rules, {types: ["smtToPlane"]}).violations.map(v => [v.id, v.otherId, v.actual]), [["Bottom", "through", 20]]);
  }
  globalThis.WaffleViaStack = stacks;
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

// 7. Round-2 fixes: pad-edge bend, through-pad track, interior stub neck-down, net-name query scope,
//    assemblyTestpoint DRC (spacing + tented + holeOnly), asymmetric clearance parity in TPM
{
  // smtToCorner: pad-edge bend (exitDist = 0) and through-pad track
  const cRule = {id: "sc-edge", type: "smtToCorner", name: "EdgeCorner", comment: "", enabled: true, priority: 1, scope: ALL(), min: 0.2, max: null};
  const bEdge = makeBoard([
    {id: "p1", kind: "pad", net: "N1", layer: "Top", x: 0, y: 0, w: 1.0, h: 1.0, shape: "rect"},
    {id: "t1", kind: "track", net: "N1", layer: "Top", width: 0.2, points: [[0, 0], [0.5, 0], [0.5, 2]]}
  ], [cRule]);
  assert.equal(R.drc(bEdge.doc, bEdge.defs, bEdge.rules, {types: ["smtToCorner"]}).violations.length, 1, "pad-edge bend (exitDist=0) is flagged");

  const bThru = makeBoard([
    {id: "p1", kind: "pad", net: "N1", layer: "Top", x: 5, y: 0, w: 1.0, h: 1.0, shape: "rect"},
    {id: "t1", kind: "track", net: "N1", layer: "Top", width: 0.2, points: [[0, 0], [5.55, 0], [5.55, 2]]}
  ], [cRule]);
  assert.equal(R.drc(bThru.doc, bThru.defs, bThru.rules, {types: ["smtToCorner"]}).violations.length, 1, "through-pad track bending 0.05 mm past pad is flagged");

  // smtNeckDown: wholly-interior stub along wrong axis must NOT suppress the real exiting segment
  const nRule = {id: "sn-stub", type: "smtNeckDown", name: "NeckStub", comment: "", enabled: true, priority: 1, scope: ALL(), minPercent: 50, maxPercent: 100};
  const bStub = makeBoard([
    {id: "p1", kind: "pad", net: "N1", layer: "Top", x: 0, y: 0, w: 2.0, h: 0.5, shape: "rect"},
    // Stub runs horizontally inside pad (entry edge would be h=0.5 -> 0.4/0.5 = 80% ok),
    // then exits vertically across long w=2.0 edge (0.4/2.0 = 20% < 50% -> MUST flag!)
    {id: "t1", kind: "track", net: "N1", layer: "Top", width: 0.4, points: [[-0.2, 0], [0.2, 0], [0.2, 2.0]]}
  ], [nRule]);
  assert.equal(R.drc(bStub.doc, bStub.defs, bStub.rules, {types: ["smtNeckDown"]}).violations.length, 1, "interior stub does not hide exiting neck-down");

  // viaCount with `net where name like "CLK*"` scope (requires `name: net` on net subject)
  const vcScoped = {
    id: "vc-q", type: "viaCount", name: "ClkViaMax", comment: "", enabled: true, priority: 1,
    scope: globalThis.WaffleDesignQueryRecord.fromText ? globalThis.WaffleDesignQueryRecord.fromText('net where name like "CLK*"') : {languageVersion: 1, source: 'net where name like "CLK*"'},
    max: 1
  };
  const bVc = makeBoard([
    {id: "v1", kind: "via", net: "CLK_A", layer: "Multi", x: 1, y: 1, diameter: 0.6, drill: 0.3},
    {id: "v2", kind: "via", net: "CLK_A", layer: "Multi", x: 2, y: 1, diameter: 0.6, drill: 0.3},
    {id: "v3", kind: "via", net: "DATA_0", layer: "Multi", x: 3, y: 1, diameter: 0.6, drill: 0.3},
    {id: "v4", kind: "via", net: "DATA_0", layer: "Multi", x: 4, y: 1, diameter: 0.6, drill: 0.3}
  ], [vcScoped]);
  const vcRes = R.drc(bVc.doc, bVc.defs, bVc.rules, {types: ["viaCount"]});
  assert.equal(vcRes.violations.length, 1, "viaCount matches `net where name like \"CLK*\"`");
  assert.ok(vcRes.violations[0].title.includes("CLK_A"));

  // assemblyTestpoint DRC (spacing + tented) + holeOnly excluded from candidates + asymmetric clearance in TPM
  const aClear2 = {id: "ap-a", type: "assemblyTestpoint", name: "AssyA", comment: "", enabled: true, priority: 1, scope: globalThis.WaffleDesignQueryRecord.selector("net", "NETA"), minSize: 0.5, preferredSize: null, maxSize: 2.0, minHole: 0, preferredHole: null, maxHole: 1.0, grid: 0, clearance: 5, allowTop: true, allowBottom: true};
  const aClear0 = {id: "ap-b", type: "assemblyTestpoint", name: "AssyB", comment: "", enabled: true, priority: 2, scope: ALL(), minSize: 0.5, preferredSize: null, maxSize: 2.0, minHole: 0, preferredHole: null, maxHole: 1.0, grid: 0, clearance: 0, allowTop: true, allowBottom: true};
  const bAssy = makeBoard([
    {id: "va", kind: "via", net: "NETA", layer: "Multi", x: 0, y: 0, diameter: 1.0, drill: 0.4, assyTestpoint: "Bottom"},
    {id: "vb", kind: "via", net: "NETB", layer: "Multi", x: 2, y: 0, diameter: 1.0, drill: 0.4, assyTestpoint: "Bottom"},
    {id: "vh", kind: "pad", net: "NETH", layer: "Multi", x: 20, y: 0, w: 1.0, h: 1.0, drill: 0.8, holeOnly: true}
  ], [aClear2, aClear0]);
  assert.equal(R.drc(bAssy.doc, bAssy.defs, bAssy.rules, {types: ["assemblyTestpoint"]}).violations.length, 1, "assemblyTestpoint DRC flags asymmetric spacing");
  const repAssy = TPM.analyze(bAssy.doc, bAssy.defs, bAssy.rules);
  assert.ok(repAssy.summary.violations >= 2, "TPM.analyze catches asymmetric clearance (5 mm vs 0 mm)");
  const netH = repAssy.nets.find(n => n.net === "NETH");
  assert.equal(netH.candidates[0].sides.length, 0, "holeOnly pad has no testpoint sides");

  // 8. acuteAngle & 9. viasUnderSmd smoke checks
  const aaRule = {id: "aa-1", type: "acuteAngle", name: "AA", comment: "", enabled: true, priority: 1, scope: ALL(), minAngle: 90};
  const vipRule = {id: "vip-1", type: "viasUnderSmd", name: "VIP", comment: "", enabled: true, priority: 1, scope: ALL(), allowed: false, allowFilled: true};
  const bAV = makeBoard([
    {id: "t1", kind: "track", net: "N1", layer: "Top", width: 0.2, points: [[0, 0], [10, 0], [5, 5]]},
    {id: "p1", kind: "pad", net: "N1", layer: "Top", x: 20, y: 0, w: 2.0, h: 2.0, shape: "rect"},
    {id: "vPlain", kind: "via", net: "N1", layer: "Multi", x: 20, y: 0, diameter: 0.5, drill: 0.25},
    {id: "vFilled", kind: "via", net: "N1", layer: "Multi", x: 20.5, y: 0, diameter: 0.5, drill: 0.25, ipc4761: "VII", viaInPad: true}
  ], [aaRule, vipRule]);
  const avRes = R.drc(bAV.doc, bAV.defs, bAV.rules, {types: ["acuteAngle", "viasUnderSmd"]});
  assert.deepEqual(avRes.violations.map(v => [v.type, v.id]), [["acuteAngle", "t1"], ["viasUnderSmd", "vPlain"]]);
  vipRule.allowFilled = false;
  assert.equal(R.drc(bAV.doc, bAV.defs, bAV.rules, {types: ["viasUnderSmd"]}).violations.length, 2, "strict viasUnderSmd catches filled via too");
}

console.log("PASS more rules (solderMaskSliver, smtToCorner, smtToPlane, smtNeckDown, viaCount, testpoints, acuteAngle, viasUnderSmd & manager)");
