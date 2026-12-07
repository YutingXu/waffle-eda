"use strict";
// Per-via delay by via type (through, blind, buried, microvia, backdrilled,
// overrides/templates) and inter-class Relative Delay rules.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "geometry", "resolved-geometry-curves", "model", "pcb-appearance", "spatial",
  "signals", "design-query-record", "design-query-parser", "design-query-context",
  "design-query-geometry", "design-query", "impedance", "stackup-materials", "stackup",
  "viastack", "land-contours", "rules", "timing-vision", "xsignals", "length-tuning"
]) {
  require(appFile(m + ".js"));
}

const A = Waffle, S = WaffleStackup, VS = WaffleViaStack, R = WaffleRules, T = WaffleTiming, L = WaffleLength;

function makeBoard() {
  const doc = A.sheet("pcb", "TimingTest");
  doc.outline = [[0, 0], [80, 0], [80, 50], [0, 50]];
  doc.stackup = S.preset(8); // Top, Inner 1..6, Bottom
  return doc;
}

// 1. Per-via delay by via type (microvia < blind < through; backdrill reduces stub delay).
{
  const doc = makeBoard();
  // Four identical 10 mm nets differing only in their layer-change via construction:
  // A: laser microvia Top -> Inner 1 (0.25/0.1)
  // B: blind via Top -> Inner 2 (0.45/0.2)
  // C: through via Top -> Inner 2 (un-backdrilled, long bottom stub)
  // D: through via Top -> Inner 2 (backdrilled from bottom to Inner 2)
  // E: full through via Top -> Bottom (0.6/0.3)
  const addNet = (name, y, viaProps, endLayer) => {
    doc.items.push(
      {id:name + "_p1", kind:"pad", x:0, y, w:1, h:1, layer:"Top", number:"1", net:name},
      {id:name + "_t1", kind:"track", points:[[0, y], [5, y]], width:0.15, layer:"Top", net:name},
      {id:name + "_v", kind:"via", x:5, y, diameter:0.6, drill:0.3, layer:"Multi", net:name, ...viaProps},
      {id:name + "_t2", kind:"track", points:[[5, y], [10, y]], width:0.15, layer:endLayer, net:name},
      {id:name + "_p2", kind:"pad", x:10, y, w:1, h:1, layer:endLayer, number:"2", net:name}
    );
  };
  addNet("NET_UVIA", 5, {diameter:0.25, drill:0.1, fromLayer:"Top", toLayer:"Inner 1", microvia:true}, "Inner 1");
  addNet("NET_BLIND", 10, {diameter:0.45, drill:0.2, fromLayer:"Top", toLayer:"Inner 2"}, "Inner 2");
  addNet("NET_THRU_STUB", 15, {diameter:0.6, drill:0.3}, "Inner 2");
  addNet("NET_THRU_BD", 20, {diameter:0.6, drill:0.3, backdrill:{from:"bottom", toLayer:"Inner 2", stubMax:0.1}}, "Inner 2");
  addNet("NET_THRU_FULL", 25, {diameter:0.6, drill:0.3}, "Bottom");

  const m = T.model(doc, new Map());
  const vu = m.via(doc.items.find(i => i.id === "NET_UVIA_v"), "Top", "Inner 1");
  const vb = m.via(doc.items.find(i => i.id === "NET_BLIND_v"), "Top", "Inner 2");
  const vs = m.via(doc.items.find(i => i.id === "NET_THRU_STUB_v"), "Top", "Inner 2");
  const vbd = m.via(doc.items.find(i => i.id === "NET_THRU_BD_v"), "Top", "Inner 2");
  const vf = m.via(doc.items.find(i => i.id === "NET_THRU_FULL_v"), "Top", "Bottom");

  assert.equal(vu.type, "microvia");
  assert.equal(vb.type, "blind");
  assert.equal(vs.type, "through");
  assert.equal(vf.type, "through");
  assert.ok(vu.ps < vb.ps, "microvia delay (" + vu.ps + ") must be less than blind via (" + vb.ps + ")");
  assert.ok(vbd.ps < vs.ps, "backdrilled via (" + vbd.ps + ") must have lower delay than un-backdrilled stub via (" + vs.ps + ")");
  assert.ok(vb.ps < vf.ps, "blind via (" + vb.ps + ") must have lower delay than full through via (" + vf.ps + ")");

  // WaffleLength.netLength() uses the exact per-via transition delay (no flattened global constant!).
  const lU = L.netLength(doc, new Map(), "NET_UVIA");
  const lB = L.netLength(doc, new Map(), "NET_BLIND");
  const lS = L.netLength(doc, new Map(), "NET_THRU_STUB");
  const lBD = L.netLength(doc, new Map(), "NET_THRU_BD");
  assert.ok(lBD.delay < lS.delay, "netLength must reflect backdrill stub reduction");
  assert.ok(lU.delay < lB.delay + 5, "microvia net delay reflects microvia model");
  assert.ok(Math.abs(T.netTiming(doc, new Map(), "NET_BLIND").delay - lB.delay) < 1e-6);

  // Per-via-type override table (board.timing.viaDelays) & template override + cache invalidation.
  const beforeU = L.netLength(doc, new Map(), "NET_UVIA").delay;
  doc.timing = {viaDelays:{microvia:12.5, blind:20, through:35}};
  const afterU = L.netLength(doc, new Map(), "NET_UVIA").delay;
  assert.ok(Math.abs((afterU - beforeU) - (12.5 - vu.ps)) < 1e-4, "board.timing.viaDelays.microvia override applies in netLength");

  // Via template delay override takes priority over generic via type.
  const tpl = VS.addTemplate(doc, {name:"Custom 5ps", diameter:0.25, drill:0.1, fromLayer:"Top", toLayer:"Inner 1", microvia:true, delay:5});
  doc.items.find(i => i.id === "NET_UVIA_v").template = tpl.id;
  const afterTpl = L.netLength(doc, new Map(), "NET_UVIA").delay;
  assert.ok(Math.abs((afterTpl - afterU) - (5 - 12.5)) < 1e-4, "via template delay override applies and invalidates cache");
}

// 2. Relative delay rules between signal classes (net classes + signed offsets + Timing Vision targets).
{
  const doc = makeBoard();
  doc.netClasses = {CLK:["CLK_P"], ADDR:["A0", "A1", "A2"]};
  const route = (net, y, len) => {
    doc.items.push(
      {id:net + "_p1", kind:"pad", x:0, y, w:1, h:1, layer:"Top", number:"1", net},
      {id:net + "_t", kind:"track", points:[[0, y], [len, y]], width:0.15, layer:"Top", net},
      {id:net + "_p2", kind:"pad", x:len, y, w:1, h:1, layer:"Top", number:"2", net}
    );
  };
  // At ~6 ps/mm on Top: 20 mm ≈ 120 ps.
  route("CLK_P", 5, 20);
  route("A0", 10, 21);   // ~+6 ps (inside [-15, +20] ps) -> PASS
  route("A1", 15, 10);   // ~-60 ps (< -15 ps) -> FAIL (too short)
  route("A2", 20, 35);   // ~+90 ps (> +20 ps) -> FAIL (too long)

  const mkRule = (type, name, props) => ({id: "r-" + name, type, name, comment: "", enabled: true, priority: 1, scope: WaffleDesignQueryRecord.selector("all"), ...props});
  const set = R.create();
  set.netClasses = {CLK:["CLK_P"], ADDR:["A0", "A1", "A2"]};
  set.list.push(mkRule("relativeDelay", "ADDR_vs_CLK", {
    scope:WaffleDesignQueryRecord.selector("netclass", "ADDR"),
    scope2:WaffleDesignQueryRecord.selector("netclass", "CLK"),
    minOffset:-15, maxOffset:20, reference:"max"
  }));
  R.validate(set);
  doc.rules = set;

  const res = R.drc(doc, new Map(), set, {types:["relativeDelay"]});
  const badNets = res.violations.map(v => v.title);
  assert.equal(res.violations.length, 2, "Expected 2 relativeDelay violations (A1 too fast, A2 too slow), got: " + JSON.stringify(badNets));
  assert.ok(badNets.some(t => t.includes("Net A1")));
  assert.ok(badNets.some(t => t.includes("Net A2")));
  assert.ok(!badNets.some(t => t.includes("Net A0")), "A0 is within [-15, +20] ps of CLK_P");

  // Timing Vision targets() exposes the relative delay window.
  const tMap = T.targets(doc, new Map());
  assert.equal(tMap.get("A0")?.state, "ok");
  assert.equal(tMap.get("A1")?.state, "short");
  assert.equal(tMap.get("A2")?.state, "long");

  // Validation rejects inverted signed offset range (minOffset > maxOffset).
  const badSet = R.create();
  badSet.list.push(mkRule("relativeDelay", "BadRange", {scope2:WaffleDesignQueryRecord.selector("all"), minOffset:30, maxOffset:10, reference:"max"}));
  assert.throws(() => R.validate(badSet), /must not be less than/);
}

console.log("PASS per-via delay by via type and inter-class relative delay rules.");
