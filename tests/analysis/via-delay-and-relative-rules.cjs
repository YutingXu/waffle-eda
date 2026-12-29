"use strict";
// Per-via delay by via type (through, blind, buried, microvia, backdrilled,
// overrides/templates) and inter-class Relative Delay rules.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "geometry", "resolved-geometry-curves", "model", "pcb-appearance", "spatial",
  "signals", "design-query-record", "design-query-parser", "design-query-context",
  "design-query-geometry", "design-query", "impedance", "stackup-materials", "stackup",
  "viastack", "land-contours", "rules", "timing-vision", "xsignals", "length-tuning",
  "source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-model",
  "drc-findings", "checks", "waivers", "drc-waivers"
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

// 3. Buried vias, viaDelays.pairs & viaDelays.templates precedence, project.viaTemplates,
//    WaffleViaStack.applyTemplate, layer index 0, and 3+ layer branched via span merging.
{
  const doc = makeBoard();
  const proj = A.project("ViaProj", []);
  proj.documents = [doc];
  const projTpl = VS.addTemplate(proj, {name:"ProjTpl 6.75ps", diameter:0.35, drill:0.15, fromLayer:"Inner 2", toLayer:"Inner 5", delay:6.75});
  const brdTpl = VS.addTemplate(doc, {name:"BrdTpl 5ps", diameter:0.25, drill:0.1, fromLayer:"Top", toLayer:"Inner 1", microvia:true, delay:5});

  const addSegNet = (name, y, lA, lB, viaProps, midLayer) => {
    doc.items.push(
      {id:name + "_p1", kind:"pad", x:0, y, w:0.8, h:0.8, layer:lA, number:"1", net:name},
      {id:name + "_t1", kind:"track", points:[[0, y], [5, y]], width:0.15, layer:lA, net:name},
      {id:name + "_v", kind:"via", x:5, y, diameter:0.5, drill:0.25, layer:"Multi", net:name, ...viaProps}
    );
    if (midLayer) {
      doc.items.push(
        {id:name + "_t1b", kind:"track", points:[[5, y], [5.5, y]], width:0.15, layer:midLayer, net:name},
        {id:name + "_t2", kind:"track", points:[[5, y], [10, y]], width:0.15, layer:lB, net:name},
        {id:name + "_p2", kind:"pad", x:10, y, w:0.8, h:0.8, layer:lB, number:"2", net:name}
      );
    } else {
      doc.items.push(
        {id:name + "_t2", kind:"track", points:[[5, y], [10, y]], width:0.15, layer:lB, net:name},
        {id:name + "_p2", kind:"pad", x:10, y, w:0.8, h:0.8, layer:lB, number:"2", net:name}
      );
    }
  };
  addSegNet("N_BURIED", 5, "Inner 2", "Inner 5", {diameter:0.4, drill:0.2, fromLayer:"Inner 2", toLayer:"Inner 5", microvia:false});
  addSegNet("N_PROJ_TPL", 10, "Inner 2", "Inner 5", {template:projTpl.id});
  addSegNet("N_STAMPED", 15, "Top", "Inner 1", {});
  addSegNet("N_DIRECT", 20, "Top", "Inner 1", {delay:8.5, fromLayer:"Top", toLayer:"Inner 1"});
  addSegNet("N_PAIR_OVR", 25, "Inner 1", "Inner 4", {fromLayer:"Inner 1", toLayer:"Inner 4"});
  addSegNet("N_TPL_OVR", 30, "Top", "Inner 1", {template:brdTpl.id, fromLayer:"Top", toLayer:"Inner 1"});
  addSegNet("N_BRANCH3", 35, "Top", "Bottom", {diameter:0.6, drill:0.3}, "Inner 1");
  addSegNet("N_PLAIN3", 40, "Top", "Bottom", {diameter:0.6, drill:0.3});

  // WaffleViaStack.applyTemplate stamps delay cleanly.
  const stampedVia = doc.items.find(i => i.id === "N_STAMPED_v");
  VS.applyTemplate(stampedVia, brdTpl);
  assert.equal(stampedVia.delay, 5);

  const mProj = T.model(doc, new Map(), null, proj);
  const vBuried = mProj.via(doc.items.find(i => i.id === "N_BURIED_v"), "Inner 2", "Inner 5");
  assert.equal(vBuried.type, "buried");
  assert.ok(vBuried.ps > 0 && vBuried.source === "model");
  assert.equal(mProj.via(doc.items.find(i => i.id === "N_PROJ_TPL_v")).ps, 6.75, "project.viaTemplates delay applies");
  assert.equal(mProj.via(stampedVia).ps, 5, "applyTemplate delay applies");
  assert.equal(mProj.via(doc.items.find(i => i.id === "N_DIRECT_v")).ps, 8.5, "direct via.delay applies");
  // layer index 0 works cleanly in m.via() without falsy || fallback
  const vLayerZero = mProj.via({x:5, y:5, diameter:0.5, drill:0.25, fromLayer:"Inner 2", toLayer:"Inner 5"}, 0, "Inner 2");
  assert.ok(Math.abs(vLayerZero.length - Math.abs(mProj.zOf("Top") - mProj.zOf("Inner 2"))) < 1e-6, "numeric layer index 0 is not discarded by || fallback");

  // board.timing.viaDelays.pairs & viaDelays.templates override template defaults (never shadowed!)
  doc.timing = {
    viaDelays:{
      pairs:{"Inner 1|Inner 4":9.25},
      templates:{[brdTpl.id]:14.5},
      through:35
    }
  };
  const mOvr = T.model(doc, new Map(), null, proj);
  assert.equal(mOvr.via(doc.items.find(i => i.id === "N_PAIR_OVR_v"), "Inner 1", "Inner 4").ps, 9.25);
  assert.equal(mOvr.via(doc.items.find(i => i.id === "N_TPL_OVR_v"), "Top", "Inner 1").ps, 14.5, "viaDelays.templates overrides template.delay");

  // 3+ layer branched via does NOT double-count 35 ps through override or add phantom stub delay.
  const dBranch = L.netLength(doc, new Map(), "N_BRANCH3", {project:proj}).delay;
  const dPlain = L.netLength(doc, new Map(), "N_PLAIN3", {project:proj}).delay;
  assert.ok(Math.abs(dBranch - dPlain) < 1e-4, "3-layer tapped via delay (" + dBranch + ") must equal direct Top->Bottom (" + dPlain + ") without double-counting");

  // Without viaDelays, full barrel Top->Bottom tapped at Inner 1 must still match Top->Bottom (no phantom stubDelay).
  delete doc.timing;
  const dBranchNoOvr = L.netLength(doc, new Map(), "N_BRANCH3", {project:proj}).delay;
  const dPlainNoOvr = L.netLength(doc, new Map(), "N_PLAIN3", {project:proj}).delay;
  assert.ok(Math.abs(dBranchNoOvr - dPlainNoOvr) < 1e-4, "3-layer tapped via without overrides (" + dBranchNoOvr + ") must have zero phantom stub vs (" + dPlainNoOvr + ")");
}

// 4. Relative delay: reference "min" & "mean", multi-rule priority precedence (claimedNets),
//    and xSignal / mixed net-xSignal relativeDelay DRC + Timing Vision targets + sessionTarget.
{
  const doc = makeBoard();
  doc.netClasses = {CLK:["CLK_FAST", "CLK_SLOW"], DATA:["D_MIN", "D_PRIORITY"]};
  const addLine = (net, y, len) => {
    doc.items.push(
      {id:net + "_p1", kind:"pad", x:0, y, w:0.8, h:0.8, layer:"Top", number:"1", net},
      {id:net + "_t", kind:"track", points:[[0, y], [len, y]], width:0.15, layer:"Top", net},
      {id:net + "_p2", kind:"pad", x:len, y, w:0.8, h:0.8, layer:"Top", number:"2", net}
    );
  };
  addLine("CLK_FAST", 5, 10);   // ~60 ps
  addLine("CLK_SLOW", 10, 30);  // ~180 ps
  addLine("D_MIN", 15, 11);     // ~66 ps (within [-10, +20] of CLK_FAST=60 ps)
  addLine("D_PRIORITY", 20, 29);// ~174 ps (+114 ps vs min, inside hi-prio [-20, +130])

  const set = R.create();
  set.netClasses = doc.netClasses;
  // Rule priority 1: D_PRIORITY gets wide window [-20, +130] vs CLK min.
  set.list.push(
    {id:"r_prio1", type:"relativeDelay", name:"Prio1", comment:"", enabled:true, priority:1,
      scope:WaffleDesignQueryRecord.selector("net", "D_PRIORITY"),
      scope2:WaffleDesignQueryRecord.selector("netclass", "CLK"),
      minOffset:-20, maxOffset:130, reference:"min"},
    {id:"r_prio2", type:"relativeDelay", name:"Prio2", comment:"", enabled:true, priority:2,
      scope:WaffleDesignQueryRecord.selector("netclass", "DATA"),
      scope2:WaffleDesignQueryRecord.selector("netclass", "CLK"),
      minOffset:-10, maxOffset:20, reference:"min"}
  );
  R.validate(set);
  doc.rules = set;

  const drcMin = R.drc(doc, new Map(), set, {types:["relativeDelay"]});
  assert.equal(drcMin.violations.length, 0, "D_PRIORITY passes under Prio1 and is claimed so Prio2 does not report a conflict");
  const tMin = T.targets(doc, new Map());
  assert.equal(tMin.get("D_MIN")?.state, "ok");
  assert.equal(tMin.get("D_PRIORITY")?.state, "ok");

  // reference: "mean" of CLK (average ~120 ps): D_MIN (~66 ps) is ~-54 ps (< -10) -> FAIL.
  set.list.find(r => r.id === "r_prio2").reference = "mean";
  const drcMean = R.drc(doc, new Map(), set, {types:["relativeDelay"]});
  assert.equal(drcMean.violations.length, 1);
  assert.ok(drcMean.violations[0].title.includes("D_MIN"));
  assert.equal(T.targets(doc, new Map()).get("D_MIN")?.state, "short");

  // A net answers to the highest-priority rule whose scopes both match. With the priorities the other
  // way round, D_PRIORITY (+114 ps) answers to the narrow DATA rule and fails it; a rule above both
  // whose reference scope names no net on the board takes none.
  const prio1 = set.list.find(r => r.id === "r_prio1"), prio2 = set.list.find(r => r.id === "r_prio2");
  prio2.reference = "min";
  const fails = () => R.drc(doc, new Map(), set, {types:["relativeDelay"]}).violations.map(v => [v.net, v.ruleId]);
  [prio1.priority, prio2.priority] = [3, 2];
  assert.deepEqual(fails(), [["D_PRIORITY", "r_prio2"]], "the DATA rule comes first");
  set.list.push({id:"r_none", type:"relativeDelay", name:"NoReference", comment:"", enabled:true, priority:1,
    scope:WaffleDesignQueryRecord.selector("net", "D_PRIORITY"), scope2:WaffleDesignQueryRecord.selector("net", "CLK_NONE"),
    minOffset:-20, maxOffset:130, reference:"min"});
  assert.deepEqual(fails(), [["D_PRIORITY", "r_prio2"]], "a rule whose second scope matches nothing takes no net");
  set.list.pop();
  [prio1.priority, prio2.priority] = [1, 2];
  assert.deepEqual(fails(), [], "the D_PRIORITY rule comes first");

  // xSignal-scoped and mixed xSignal / net-class relativeDelay rules.
  const xDoc = makeBoard();
  xDoc.netClasses = {REF:["CLK_N"]};
  xDoc.items.push(
    {id:"U1", kind:"part", def:"IC", x:5, y:10, ref:"U1", pinNets:{"1":"D1A", "2":"CLK_N"}},
    {id:"R1", kind:"part", def:"RES", x:15, y:10, ref:"R1", pinNets:{"1":"D1A", "2":"D1B"}},
    {id:"U2", kind:"part", def:"IC", x:30, y:10, ref:"U2", pinNets:{"1":"D1B", "2":"CLK_N"}},
    {id:"xt1", kind:"track", points:[[5, 10], [15, 10]], width:0.15, layer:"Top", net:"D1A"},
    {id:"xt2", kind:"track", points:[[15, 10], [30, 10]], width:0.15, layer:"Top", net:"D1B"},
    {id:"xt3", kind:"track", points:[[5, 15], [50, 15]], width:0.15, layer:"Top", net:"CLK_N"}
  );
  const defs = new Map([
    ["IC", {id:"IC", kind:"component", name:"IC", footprint:{pads:[
      {number:"1", x:0, y:0, w:0.8, h:0.8, layer:"Top", shape:"rect"},
      {number:"2", x:0, y:5, w:0.8, h:0.8, layer:"Top", shape:"rect"}
    ]}}],
    ["RES", {id:"RES", kind:"component", name:"RES", prefix:"R", seriesPins:[["1", "2"]], footprint:{pads:[
      {number:"1", x:0, y:0, w:0.6, h:0.6, layer:"Top", shape:"rect"},
      {number:"2", x:0, y:0, w:0.6, h:0.6, layer:"Top", shape:"rect"}
    ]}}]
  ]);
  const xProj = A.project("XsRelProj", [...defs.values()]);
  xProj.documents = [xDoc];
  WaffleSignals.applyClasses(xProj, xDoc, {
    xSignals:[{name:"XS_DATA", from:{ref:"U1", pin:"1"}, to:{ref:"U2", pin:"1"}}],
    xSignalClasses:{X_DATA:["XS_DATA"]}
  });
  const xSet = R.create();
  xSet.netClasses = {REF:["CLK_N"]};
  xSet.list.push({
    id:"rx_mix", type:"relativeDelay", name:"XS_vs_NetCLK", comment:"", enabled:true, priority:1,
    scope:WaffleDesignQueryRecord.selector("xsignalclass", "X_DATA"),
    scope2:WaffleDesignQueryRecord.selector("netclass", "REF"),
    minOffset:-10, maxOffset:10, reference:"max"
  });
  R.store(xDoc, xProj, xSet);
  const compiledRel = R.compiled(xDoc, {project:xProj}).byType.relativeDelay[0];
  assert.equal(R.isXsScope(compiledRel), true, "mixed xSignal + net relativeDelay must route to XS_SCOPE");
  const mixDrc = R.drc(xDoc, defs, R.stored(xDoc, xProj), {types:["relativeDelay"], project:xProj});
  assert.equal(mixDrc.violations.length, 1, "mixed xSignal vs netclass relativeDelay detects violation");
  assert.ok(mixDrc.violations[0].xSignal === "XS_DATA");
  assert.ok(mixDrc.violations[0].id && Array.isArray(mixDrc.violations[0].at), "relativeDelay xSignal violation locates first track via WaffleXSignals.firstAt");
  const xTargets = T.targets(xDoc, defs, {project:xProj});
  assert.equal(xTargets.get("D1B")?.state, "short");
  const sessTgt = T.sessionTarget(xDoc, defs, {net:"D1B", mode:"single", o:{project:xProj}});
  assert.ok(sessTgt && sessTgt.targetDelay > 0, "sessionTarget returns targetDelay for xSignal-scoped relativeDelay rule");
}

// 5. Format 2 manifest round-trip preserves relativeDelay (twoScopeRules).
{
  const doc = makeBoard();
  const proj = A.project("F2RelProj", []);
  proj.documents = [doc];
  const set = R.create();
  set.netClasses = {CLK:["CLK_P"], ADDR:["A0"]};
  set.list.push({
    id:"rf2", type:"relativeDelay", name:"F2_Rel", comment:"", enabled:true, priority:1,
    scope:WaffleDesignQueryRecord.selector("netclass", "ADDR"),
    scope2:WaffleDesignQueryRecord.selector("netclass", "CLK"),
    minOffset:-15, maxOffset:25, reference:"max"
  });
  R.store(doc, proj, set);
  const mf = WaffleFormat2Model.createManifest(proj);
  const {project: restored} = WaffleFormat2Model.manifest(mf);
  const rBack = restored.rules.list.find(r => r.type === "relativeDelay");
  assert.ok(rBack && rBack.scope && rBack.scope2 && rBack.minOffset === -15 && rBack.maxOffset === 25, "Format 2 read-back preserves relativeDelay two-scope rule");
}

// 6. Signed "ps" relativeDelay waivers: negative minimum-offset waiver stays "holds" when improved and turns "stale" when worse.
{
  const doc = makeBoard();
  doc.netClasses = {CLK:["CLK_P"], ADDR:["A1"]};
  doc.items.push(
    {id:"c1", kind:"pad", x:0, y:5, w:0.8, h:0.8, layer:"Top", number:"1", net:"CLK_P"},
    {id:"ct", kind:"track", points:[[0, 5], [20, 5]], width:0.15, layer:"Top", net:"CLK_P"},
    {id:"c2", kind:"pad", x:20, y:5, w:0.8, h:0.8, layer:"Top", number:"2", net:"CLK_P"},
    {id:"a1", kind:"pad", x:0, y:10, w:0.8, h:0.8, layer:"Top", number:"1", net:"A1"},
    {id:"at", kind:"track", points:[[0, 10], [10, 10]], width:0.15, layer:"Top", net:"A1"},
    {id:"a2", kind:"pad", x:10, y:10, w:0.8, h:0.8, layer:"Top", number:"2", net:"A1"}
  );
  const proj = A.project("WaiveProj", []);
  proj.documents = [doc];
  const v0 = {
    type:"relativeDelay", ruleName:"ADDR_vs_CLK", ruleId:"r1", net:"A1", id:"at",
    title:"Net A1: relative delay -60.0 ps (< -15.0 ps)",
    delay:{actual:-60, required:-15, limit:"min"}
  };
  const unified = WaffleDRCFindings.fromDRC(v0, doc);
  assert.equal(unified.measure?.unit, "ps");
  const w = WaffleWaivers.waive(proj, WaffleDRCFindings.fromDRC(v0, doc), {doc, note:"accepted skew", holds:"while-not-worse"});
  assert.equal(w.measure?.unit, "ps");
  // Lengthen A1 track (mutating its geometry): improved (-60 -> -30 ps) must stay "holds", not turn stale due to geometry change!
  doc.items.find(i => i.id === "at").points = [[0, 10], [15, 10]];
  const vImproved = {...v0, delay:{actual:-30, required:-15, limit:"min"}};
  const matchImproved = WaffleWaivers.match(proj, [WaffleDRCFindings.fromDRC(vImproved, doc)], {doc});
  assert.equal(matchImproved.states.get(w.id), "holds", "signed negative ps waiver improved (-60 -> -30) stays holds despite track edit");
  const vWorse = {...v0, delay:{actual:-70, required:-15, limit:"min"}};
  const matchWorse = WaffleWaivers.match(proj, [WaffleDRCFindings.fromDRC(vWorse, doc)], {doc});
  assert.equal(matchWorse.states.get(w.id), "stale", "signed negative ps waiver worsened (-60 -> -70) becomes stale");
}

// 7. R2 regressions: unified relativeDelay priority claiming across net & XS_SCOPE rules,
//    relativeTargetsFor() failing-net override of passing xSignal, modulesFor() WaffleLength,
//    and timing-vision.js WaffleViaStack fallbacks (array backdrill & numeric layers).
{
  const addNetLine = (doc, net, y, len) => {
    doc.items.push(
      {id:net + "_p1", kind:"pad", x:0, y, w:0.8, h:0.8, layer:"Top", number:"1", net},
      {id:net + "_t", kind:"track", points:[[0, y], [len, y]], width:0.15, layer:"Top", net},
      {id:net + "_p2", kind:"pad", x:len, y, w:0.8, h:0.8, layer:"Top", number:"2", net}
    );
  };

  // 7a. Mixed XS_SCOPE (via scope2) vs pure-net relativeDelay priority claiming in DRC
  const defs = new Map([
    ["IC", {id:"IC", kind:"component", name:"IC", footprint:{pads:[
      {number:"1", x:0, y:0, w:0.8, h:0.8, layer:"Top", shape:"rect"}
    ]}}]
  ]);
  const buildPrioCase = (xsFirst) => {
    const doc = makeBoard();
    doc.netClasses = {DATA:["D_ONLY"], NET_CLK:["N_CLK"]};
    doc.items.push(
      {id:"U1", kind:"part", def:"IC", x:0, y:5, ref:"U1", pinNets:{"1":"XS_C"}},
      {id:"U2", kind:"part", def:"IC", x:20, y:5, ref:"U2", pinNets:{"1":"XS_C"}},
      {id:"xt", kind:"track", points:[[0, 5], [20, 5]], width:0.15, layer:"Top", net:"XS_C"}
    );
    addNetLine(doc, "D_ONLY", 10, 20);  // matches XS_C (20 mm)
    addNetLine(doc, "N_CLK", 15, 40);   // far slower than D_ONLY
    const proj = A.project("MixedPrio", [...defs.values()]);
    proj.documents = [doc];
    WaffleSignals.applyClasses(proj, doc, {
      xSignals:[{name:"XS_CLK", from:{ref:"U1", pin:"1"}, to:{ref:"U2", pin:"1"}}],
      xSignalClasses:{X_CLK:["XS_CLK"]}
    });
    const set = R.create();
    set.netClasses = doc.netClasses;
    const rMix = {
      id:"r_mix", type:"relativeDelay", name:"PrioMix", comment:"", enabled:true, priority:xsFirst ? 1 : 2,
      scope:WaffleDesignQueryRecord.selector("net", "D_ONLY"),
      scope2:WaffleDesignQueryRecord.selector("xsignalclass", "X_CLK"),
      minOffset:-5, maxOffset:5, reference:"max"
    };
    const rPure = {
      id:"r_pure", type:"relativeDelay", name:"PrioPure", comment:"", enabled:true, priority:xsFirst ? 2 : 1,
      scope:WaffleDesignQueryRecord.selector("netclass", "DATA"),
      scope2:WaffleDesignQueryRecord.selector("netclass", "NET_CLK"),
      minOffset:-5, maxOffset:5, reference:"max"
    };
    set.list.push(rMix, rPure);
    R.store(doc, proj, set);
    return {doc, proj, set:R.stored(doc, proj)};
  };

  // Case 1: Priority 1 is passing mixed rule (InNet vs InxSignalClass) -> D_ONLY is claimed, so Priority 2 failing pure-net rule must NOT fire
  const c1 = buildPrioCase(true);
  const drc1 = R.drc(c1.doc, defs, c1.set, {types:["relativeDelay"], project:c1.proj});
  assert.equal(drc1.violations.length, 0, "Prio1 mixed rule claims D_ONLY before Prio2 pure-net rule: " + JSON.stringify(drc1.violations));
  assert.equal(T.targets(c1.doc, defs, {project:c1.proj}).get("D_ONLY")?.state, "ok");

  // Case 2: Reverse priority — Priority 1 pure-net rule fails and claims D_ONLY so Priority 2 mixed rule does not double-flag
  const c2 = buildPrioCase(false);
  const drc2 = R.drc(c2.doc, defs, c2.set, {types:["relativeDelay"], project:c2.proj});
  assert.equal(drc2.violations.length, 1);
  assert.equal(drc2.violations[0].ruleId, "r_pure");

  // 7b. relativeTargetsFor() overrides passing Priority-1 xSignal entry with failing Priority-2 net entry
  {
    const doc = makeBoard();
    doc.netClasses = {REF1:["R1_CLK"], REF2:["R2_CLK"]};
    const xDefs = new Map([
      ["IC", {id:"IC", kind:"component", name:"IC", footprint:{pads:[
        {number:"1", x:0, y:0, w:0.8, h:0.8, layer:"Top", shape:"rect"}
      ]}}],
      ["RES", {id:"RES", kind:"component", name:"RES", prefix:"R", seriesPins:[["1", "2"]], footprint:{pads:[
        {number:"1", x:0, y:0, w:0.5, h:0.5, layer:"Top", shape:"rect"},
        {number:"2", x:0, y:0, w:0.5, h:0.5, layer:"Top", shape:"rect"}
      ]}}]
    ]);
    doc.items.push(
      {id:"U1", kind:"part", def:"IC", x:0, y:5, ref:"U1", pinNets:{"1":"D1A"}},
      {id:"R1", kind:"part", def:"RES", x:10, y:5, ref:"R1", pinNets:{"1":"D1A", "2":"D1B"}},
      {id:"U2", kind:"part", def:"IC", x:20, y:5, ref:"U2", pinNets:{"1":"D1B"}},
      {id:"tA", kind:"track", points:[[0, 5], [10, 5]], width:0.15, layer:"Top", net:"D1A"},
      {id:"tB", kind:"track", points:[[10, 5], [20, 5]], width:0.15, layer:"Top", net:"D1B"}
    );
    addNetLine(doc, "R1_CLK", 15, 20); // matches XS_DATA (20 mm) -> Prio1 PASS
    addNetLine(doc, "R2_CLK", 20, 45); // much longer than D1B (10 mm) -> Prio2 FAIL
    const proj = A.project("XsNetOverride", [...xDefs.values()]);
    proj.documents = [doc];
    WaffleSignals.applyClasses(proj, doc, {
      xSignals:[{name:"XS_DATA", from:{ref:"U1", pin:"1"}, to:{ref:"U2", pin:"1"}}],
      xSignalClasses:{X_DATA:["XS_DATA"]}
    });
    const set = R.create();
    set.netClasses = doc.netClasses;
    set.list.push(
      {id:"rx_ok", type:"relativeDelay", name:"Prio1_XS_OK", comment:"", enabled:true, priority:1,
        scope:WaffleDesignQueryRecord.selector("xsignalclass", "X_DATA"),
        scope2:WaffleDesignQueryRecord.selector("netclass", "REF1"),
        minOffset:-15, maxOffset:15, reference:"max"},
      {id:"rn_fail", type:"relativeDelay", name:"Prio2_Net_FAIL", comment:"", enabled:true, priority:2,
        scope:WaffleDesignQueryRecord.selector("net", "D1B"),
        scope2:WaffleDesignQueryRecord.selector("netclass", "REF2"),
        minOffset:-5, maxOffset:5, reference:"max"}
    );
    R.store(doc, proj, set);
    const drcRes = R.drc(doc, xDefs, R.stored(doc, proj), {types:["relativeDelay"], project:proj});
    assert.equal(drcRes.violations.length, 1);
    assert.equal(drcRes.violations[0].ruleId, "rn_fail");
    const tMap = T.targets(doc, xDefs, {project:proj});
    assert.equal(tMap.get("D1B")?.state, "short", "failing net-scoped relativeDelay rule overrides passing xSignal entry in Timing Vision");
    assert.equal(tMap.get("D1A")?.state, "ok");
  }

  // 7c. modulesFor() requires WaffleLength for timing and XS_SCOPE rules
  {
    const savedL = globalThis.WaffleLength, savedLazy = globalThis.WaffleLazy;
    try {
      delete globalThis.WaffleLength;
      globalThis.WaffleLazy = {modules: () => ["WaffleTiming", "WaffleXSignals", "WaffleLength"]};
      for (const rule of [
        {type:"delay", enabled:true, scope:WaffleDesignQueryRecord.selector("all")},
        {type:"matchedDelays", enabled:true, scope:WaffleDesignQueryRecord.selector("all")},
        {type:"relativeDelay", enabled:true, scope:WaffleDesignQueryRecord.selector("all"), scope2:WaffleDesignQueryRecord.selector("all")},
        {type:"length", enabled:true, scope:WaffleDesignQueryRecord.selector("xsignalclass", "X")}
      ]) {
        const mods = R.modulesFor({list:[rule]});
        assert.ok(mods.includes("WaffleLength"), "modulesFor includes WaffleLength for " + rule.type);
      }
    } finally {
      globalThis.WaffleLength = savedL;
      if (savedLazy === undefined) delete globalThis.WaffleLazy;
      else globalThis.WaffleLazy = savedLazy;
    }
  }

  // 7d. timing-vision.js delegates backdrills to Waffle.backdrillsOf when WaffleViaStack is absent
  {
    const doc = makeBoard();
    const viaObjBd = {id:"v_obj", kind:"via", x:5, y:5, diameter:0.6, drill:0.3, backdrill:{from:"bottom", toLayer:"Inner 2", stubMax:0.1}};
    const viaArrBd = {id:"v_arr", kind:"via", x:5, y:10, diameter:0.6, drill:0.3, backdrill:[{side:"bottom", toLayer:"Inner 2", stubMax:0.1}]};
    const viaBadBd = {id:"v_bad", kind:"via", x:5, y:12, diameter:0.6, drill:0.3, backdrill:{from:"bottom", toLayer:2, stubMax:0.1}};
    const viaNoBd = {id:"v_none", kind:"via", x:5, y:14, diameter:0.6, drill:0.3};
    const viaNumBlind = {id:"v_num", kind:"via", x:5, y:15, diameter:0.45, drill:0.2, fromLayer:1, toLayer:127};
    const mWithVS = T.model(doc, new Map());
    const psObjWithVS = mWithVS.via(viaObjBd, "Top", "Inner 2").ps;
    const psNoBdWithVS = mWithVS.via(viaNoBd, "Top", "Inner 2").ps;
    const psBadWithVS = mWithVS.via(viaBadBd, "Top", "Inner 2").ps;
    assert.ok(Math.abs(psBadWithVS - psNoBdWithVS) < 1e-6, "WaffleViaStack ignores non-copper numeric backdrill.toLayer");
    const savedVS = globalThis.WaffleViaStack;
    const prevVS = WaffleKernelHost.provide("viaStack", null);
    try {
      delete globalThis.WaffleViaStack;
      const docNoVS = makeBoard();
      const mNoVS = T.model(docNoVS, new Map());
      assert.equal(mNoVS.via(viaNumBlind, 1, 127).type, "blind", "numeric layer 1..127 classifies as blind without WaffleViaStack");
      const psArrNoVS = mNoVS.via(viaArrBd, "Top", "Inner 2").ps;
      assert.ok(Math.abs(psArrNoVS - psObjWithVS) < 1e-6, "array backdrill without WaffleViaStack (" + psArrNoVS + ") matches WaffleViaStack (" + psObjWithVS + ")");
      const psBadNoVS = mNoVS.via(viaBadBd, "Top", "Inner 2").ps;
      assert.ok(Math.abs(psBadNoVS - psNoBdWithVS) < 1e-6, "without WaffleViaStack, timing-vision delegates to Waffle.backdrillsOf and rejects invalid numeric toLayer");
    } finally {
      globalThis.WaffleViaStack = savedVS;
      WaffleKernelHost.provide("viaStack", prevVS);
    }
  }
}

console.log("PASS per-via delay by via type and inter-class relative delay rules.");
