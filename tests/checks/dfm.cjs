"use strict";
// DFM Check (app/packages/dfm-dfa/dfm.js) against JLCPCB preset limits: every check finds a crafted fault
// (positive) and stays quiet on the same board built correctly (negative). Also the Messages rows, the release gate and the speed on a large board.
// Run: scripts/test-jsc.sh dfm   (or node tests/checks/dfm.cjs)
const assert = require("node:assert/strict");
const {cpuNow: now, retryTiming} = require("../analysis/timing-check.js");
for (const m of ["model", "parts", "spatial", "pcb-pours", "pcb-appearance", "pcb-text-rich", "pcb-text", "designator-place", "board-shape", "hierarchy", "component-classes", "query", "stackup", "rules", "viastack",
  "polygon-pour", "fab-presets", "packages/fab-outputs/presets/jlcpcb", "diagnostics", "dfm"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const D = WaffleDFM, FP = WaffleFabPresets, PP = WafflePolygonPour;
const L = FP.limits("jlcpcb-2l");
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
// The preset's mask rule opens pads 1:1, as on a board the preset was applied to: DFM reads the openings the export plots.
const presetRules = () => { const r = WaffleRules.create(); r.list.find(x => x.type === "solderMask").expansion = L.maskExpansion; return r; };
const board = (items, extra = {}) => ({id: "b", kind: "pcb", name: "DFM", items, outline: rect(0, 0, 50, 40), grid: .25, notes: [], rules: presetRules(), ...extra});
const track = (id, points, net = "A", width = .25, layer = "Top") => ({id, kind: "track", points, width, layer, net});
const via = (id, x, y, diameter = .6, drill = .3, net = "A") => ({id, kind: "via", x, y, diameter, drill, layer: "Multi", net});
const closeVias = () => [via("v1", 10, 10), via("v2", 10.65, 10, .6, .3, "B")].map(v => ({...v, maskExpansion: 0}));
const smd = (id, x, y, w = 1, h = 1, net = "A") => ({id, kind: "pad", number: "1", x, y, w, h, shape: "rect", layer: "Top", net});
const tht = (id, x, y, w, drill, net = "A", plated = true) => ({id, kind: "pad", number: "1", x, y, w, h: w, shape: "round", layer: "Multi", drill, net, plated});
const run = (items, check, extra, o = {}) => D.run(board(items, extra), new Map(), L, {checks: [check], ...o}).issues.filter(i => i.check === check);
const pair = (check, bad, good, extra, o) => {
  const p = run(bad, check, extra, o), n = run(good, check, extra, o);
  assert.ok(p.length > 0, check + ": the fault is found");
  assert.equal(n.length, 0, check + ": no false positive: " + JSON.stringify(n.map(i => i.text)));
  for (const i of p) { assert.ok(i.fix && i.title, check + " has a title and a fix"); assert.ok(i.at, check + " has a location"); }
  return p;
};

// ---- the limits come from the preset data (with sources)
assert.equal(L.track, .1); assert.equal(L.npthMin, .5); assert.equal(L.vScoreClearance, .4); assert.equal(L.pthRing, .18);
assert.equal(FP.limits("jlcpcb-4l").track, .0889, "multilayer track: 3.5 mil");

// 1. acid traps: a 45° corner (tight) against a 135° corner.
pair("acid", [track("t", [[5, 5], [15, 5], [7, 10]])], [track("t", [[5, 5], [15, 5], [22, 12]])]);
//    and a T-junction meeting at 45°
pair("acid", [track("a", [[5, 20], [25, 20]]), track("b", [[15, 20], [25, 30]], "A")], [track("a", [[5, 20], [25, 20]]), track("b", [[15, 20], [15, 30]], "A")]);
// 2. copper slivers: a 0.05 mm copper line.
{
  const recording = WaffleDiagnostics.startPerformance();
  try {
    pair("sliver", [track("t", [[5, 5], [15, 5]], "A", .05)], [track("t", [[5, 5], [15, 5]], "A", .2)]);
    const row = WaffleDiagnostics.performanceSnapshot().rows.find(row => row.component === "dfm" && row.operation === "check");
    assert.equal(row.counts.started, 2);
    assert.equal(row.counts.completed, 2, "a real finding is still a successfully run check");
    assert.ok(Number.isFinite(row.runP95));
  } finally { recording.stop(); }
}
// 3. annular ring: via ring 0.04 (< 0.05), PTH ring 0.1 (< 0.18); good: 0.3/0.6 via, 1.0/1.8 pad.
pair("ring", [via("v", 10, 10, .38, .3)], [via("v", 10, 10, .6, .3)]);
const ring = pair("ring", [tht("p", 10, 10, 1.2, 1)], [tht("p", 10, 10, 1.8, 1)]);
assert.equal(ring[0].level, "error");
// Fabrication uses the nominal PTH size. DRC measures the smallest actual land.
{
  const p=tht("stack",10,10,1.8,.8);
  p.stackMode="full";p.padStack={Top:{w:1.02}};
  assert.equal(run([p],"ring").length,0,"good nominal fabrication ring");
  const holes=WaffleRules.kit.extract(board([p]),new Map(),{physical:true}).holes;
  assert.ok(Math.abs(holes[0].ring-.11)<1e-9,"actual copper ring takes the narrower Top row");
}
//    at drill tolerance: ring 0.12 meets no minimum here but breaks out at +0.13 / ±0.075.
const tol = run([tht("p", 10, 10, 1.24, 1)], "ring", {}, {});
assert.equal(D.run(board([tht("p", 10, 10, 1.24, 1)]), new Map(), {...L, pthRing: .1}, {checks: ["ring"]}).issues[0].level, "warning", "breakout at tolerance is a warning");
assert.ok(tol.length);
//    a slotted pad: the ring is what the slot leaves of the land (the DRC's annular ring), not (min(w, h) - drill) / 2.
{
  const slot = {...tht("s", 10, 10, 2, .8), shape: "rect", slotLength: 2.2};
  const bad = run([slot], "ring");
  assert.equal(bad[0]?.actual, 0, "the slot breaks out of the land");
  assert.equal(WaffleRules.drc(board([slot]), new Map(), WaffleRules.create(), {types: ["annularRing"]}).violations[0].actual, 0, "as the DRC");
  assert.equal(run([{...slot, slotLength: 1.4}], "ring").length, 0);
}
// 4. silkscreen over a pad, and silk far from it.
const silk = (id, pts) => ({id, kind: "graphic", layer: "Silk", points: pts, width: .2});
pair("silkPad", [smd("p", 10, 10), silk("s", [[9, 10], [11, 10]])], [smd("p", 10, 10), silk("s", [[9, 12], [11, 12]])]);
{
  const S=WaffleBoardShape, outer=rect(8,8,14,14), hole=rect(10,10,12,12);
  const legend={...silk("fill",outer),fill:true,width:0,
    regionShape:{version:1,contour:S.fromPolygon(outer).contour,cutouts:[S.fromPolygon(hole).contour],sig:S.signature(outer)}};
  const findings=run([legend,smd("ink",9,11),smd("counter",11,11)],"silkPad");
  assert.deepEqual(findings.map(issue=>[issue.id,issue.otherId,issue.actual]),[["fill","ink",0]],"filled ink surrounds a clear counter");
  assert.deepEqual(run([{...legend,polarity:"clear"},smd("ink",9,11)],"silkPad"),[],"clear-only artwork adds no ink");
}
// 5. mask web: SMD pads 0.05 mm apart (web below 0.1 mm); good at 0.5 mm.
pair("maskWeb", [smd("p1", 10, 10), {...smd("p2", 11.05, 10), net: "B"}], [smd("p1", 10, 10), {...smd("p2", 11.5, 10), net: "B"}]);
{
  const open={top:false,bottom:false};
  const blind={...via("blind",10,10),fromLayer:"Inner 1",toLayer:"Bottom",maskExpansion:0,tent:open};
  const plated={...via("plated",10.65,10),maskExpansion:0,tent:open};
  const findings=run([blind,plated],"maskWeb");
  assert.deepEqual(findings.map(issue=>[issue.maskSide,Math.round(issue.actual*100)]),[["bottom",5]],"the blind via opens only on its occupied outer face");
  assert.deepEqual(run([{...blind,tent:{bottom:true}},plated],"maskWeb"),[],"explicit physical tenting covers the opening");
}
//    a via with no tent flag is covered as the Gerber export covers it, unless the output settings or a
//    mask rule open it; each finding names what decided the opening.
{
  const near=closeVias(), sides=found=>found.map(issue=>issue.maskSide).sort();
  assert.deepEqual(run(near,"maskWeb"),[],"the export's default tents both vias");
  const exported=run(near,"maskWeb",{},{maskPolicies:[{...WaffleMaskOpenings.DEFAULTS,tentVias:false}]});
  assert.deepEqual(sides(exported),["bottom","top"],"output settings that open vias");
  assert.match(exported[0].text,/the Gerber output setting/);
  const rules=WaffleRules.create();
  rules.list.push({...rules.list.find(rule=>rule.type==="solderMask"),id:"open",name:"Open vias",priority:0,tentTop:false,tentBottom:false});
  const ruled=run(near,"maskWeb",{rules});
  assert.deepEqual(sides(ruled),["bottom","top"],"a mask rule that opens vias");
  assert.match(ruled[0].text,/Via by rule “Open vias”/);
  assert.match(run(near.map(v=>({...v,tent:{top:false,bottom:false}})),"maskWeb")[0].text,/the via's own tenting/);
}
//    mask sliver: an opening 0.05 mm from the board edge.
pair("maskSliver", [smd("p", 49.45, 10)], [smd("p", 45, 10)]);
//    trace near a mask opening (0.05 mm < 0.09 mm).
pair("maskTrace", [smd("p", 10, 10), track("t", [[10.5 + .05 + .125, 5], [10.5 + .05 + .125, 15]], "B")], [smd("p", 10, 10), track("t", [[11.5, 5], [11.5, 15]], "B")]);
// 6. drill to copper: via hole 0.1 mm from another net's track (< 0.2); good at 0.5 mm.
pair("drillCopper", [via("v", 10, 10, .6, .3), track("t", [[10.15 + .1 + .125, 5], [10.15 + .1 + .125, 15]], "B")],
  [via("v", 10, 10, .6, .3), track("t", [[11.2, 5], [11.2, 15]], "B")]);
//    the via's own net touching it is fine
assert.equal(run([via("v", 10, 10), track("t", [[10, 10], [20, 10]], "A")], "drillCopper").length, 0);
//    copper wholly inside a hole is measured to the hole wall, as the DRC's bore: a track on a slot's centreline
//    is 0.9 mm from the wall; one crossing the wall meets the drill.
{
  const slotted = {...tht("p", 10, 10, 3, 2), w: 7, shape: "rect", slotLength: 5};
  assert.equal(run([slotted, track("t", [[9, 10], [11, 10]], "B", .2)], "drillCopper").length, 0, "0.9 mm to the slot wall");
  assert.match(run([slotted, track("t", [[11, 9], [11, 11]], "B", .2)], "drillCopper")[0]?.text || "", /: 0 mm/);
  assert.equal(run([via("v", 10, 10, 2, 1.4), smd("p", 10, 10, .2, .2, "B")], "drillCopper").length, 0, "inside a round hole");
}
//    a back-drilled via has no land beyond its stop layer (WaffleViaStack.padOn, as the DRC).
{
  const four = {stackup: {version: 1, layers: WaffleStackup.preset("4").layers}};
  const drilled = {...via("v", 10, 10, .6, .3), fromLayer: "Top", toLayer: "Bottom", backdrill: {from: "bottom", toLayer: "Inner 1", stubMax: .1}};
  const blind = {...via("b", 10.55, 10, .2, .2, "B"), fromLayer: "Inner 2", toLayer: "Bottom"};
  assert.equal(run([drilled, blind], "drillCopper", four).length, 0, "no land left on Inner 2 or Bottom");
  assert.equal(run([{...drilled, backdrill: undefined}, blind], "drillCopper", four).length, 1);
}
//    an unplated hole's land is copper of its pad's net (as the DRC and connectivity): a via hole 0.1 mm from
//    a GND mounting hole's ring is too close unless it is on GND; with no net it is copper all the same.
{
  const mh = tht("mh", 20, 20, 6, 3.2, "GND", false), near = net => via("v", 23.25, 20, .6, .3, net);
  assert.deepEqual(run([mh, near("VCC")], "drillCopper").map(i => i.text), ["Via hole to Pad 1 (GND): 0.1 mm, minimum 0.2 mm."]);
  assert.equal(run([mh, near("GND")], "drillCopper").length, 0, "its own net");
  assert.equal(run([{...mh, net: ""}, near("VCC")], "drillCopper").length, 1, "a netless land");
  assert.equal(run([{...mh, w: 3.2, h: 3.2}, near("VCC")], "drillCopper").length, 0, "no land left around the drill");
}
//    drill to edge: a hole 0.2 mm from the board edge.
pair("drillEdge", [tht("p", 49.3, 20, 1.6, 1)], [tht("p", 45, 20, 1.6, 1)]);
//    pad hole to hole: 0.3 mm apart (< 0.45).
pair("holeToHole", [tht("p1", 10, 10, 1.2, .8), {...tht("p2", 11.1, 10, 1.2, .8), id: "p2"}], [tht("p1", 10, 10, 1.6, .8), {...tht("p2", 12.54, 10, 1.6, .8), id: "p2"}]);
// 7. min hole: a 0.4 mm NPTH (< 0.5) and a 0.1 mm plated hole (< 0.15).
pair("minHole", [tht("n", 10, 10, .4, .4, "", false)], [tht("n", 10, 10, .6, .6, "", false)]);
pair("minHole", [via("v", 10, 10, .4, .1)], [via("v", 10, 10, .45, .2)]);
// 8. unplated slot: a 0.6 mm wide routed cutout (< 1.0 mm).
const BS = WaffleBoardShape, withCutout = w => { const o = rect(0, 0, 50, 40), s = BS.fromPolygon(o); s.cutouts = [BS.fromPolygon(rect(20, 10, 20 + w, 30)).contour]; return {outline: o, boardShape: s}; };
assert.equal(BS.holes(board([], withCutout(.6))).length, 1, "the cutout is read");
{
  const p = D.run(board([], withCutout(.6)), new Map(), L, {checks: ["slot"]}).issues, n = D.run(board([], withCutout(3)), new Map(), L, {checks: ["slot"]}).issues;
  assert.equal(p.length, 1); assert.equal(n.length, 0); assert.match(p[0].text, /0\.6 mm wide/);
  //    the width is from wall to wall: a curve, a corner and the material beside a cutout are no slot; an island makes one.
  const width = (...rings) => {
    const all = [rings, rings.map(r => Array.isArray(r[0]) ? r.toReversed() : BS.orient(r, true)), rings.map(r => Array.isArray(r[0]) ? r : BS.orient(r, false))].map(measured);
    assert.ok(all.every(w => w === all[0]), "the same drawn either way round: " + all);
    return all[0];
  };
  const measured = rings => {
    const o = rect(0, 0, 50, 40), s = BS.fromPolygon(o), [contour, ...cutouts] = rings.map(r => Array.isArray(r[0]) ? BS.fromPolygon(r).contour : r);
    s.cutouts = [contour]; s.cutoutRegions = {0: {version: 1, contour, cutouts, sig: BS.signature(BS.flattenContour(contour))}};
    const found = D.run(board([], {outline: o, boardShape: s}), new Map(), L, {checks: ["slot"]}).issues;
    return found.length ? +/cutout ([\d.]+) mm/.exec(found[0].text)[1] : null;
  };
  const arc = (c, r, start, end) => ({kind: "arc", c, r, start, end, ccw: true});
  const circle = d => [arc([25, 20], d / 2, 0, 180), arc([25, 20], d / 2, 180, 360)], near = (got, want) => assert.ok(Math.abs(got - want) < .02, got + " is not " + want);
  for (const d of [1, 10, 38]) assert.equal(width(circle(d)), null, "a round cutout " + d + " mm across");
  near(width(circle(.6)), .6);
  const chamfered = [[10.3, 10], [29.7, 10], [30, 10.3], [30, 29.7], [29.7, 30], [10.3, 30], [10, 29.7], [10, 10.3]];
  assert.equal(width(chamfered), null, "small corners");
  assert.equal(width([[10, 10], [30, 10], [30, 30], [10, 30], [10, 20.5], [20, 20.5], [20, 20], [10, 20]]), null, "0.5 mm of material between two arms");
  assert.equal(width(rect(10, 10, 30, 30), rect(20, 20, 20.3, 20.3)), null, "a small island");
  near(width(rect(10, 10, 30, 30), rect(10.6, 15, 25, 25)), .6);
  near(width(circle(20), circle(19)), .5);
  near(width([[10, 10], [30, 11.25], [30, 11.75], [10, 13]]), .5);
  near(width([[10, 10], [30, 10], [30, 20], [20.4, 20], [20, 28], [19.6, 20], [10, 20]]), .8);
  assert.equal(width([[10, 10], [10.3, 10], [30, 10], [30, 21.5]]), null, "a sharp corner, with a point more on its side");
  assert.equal(width([[14.768, 16.098], [14.452, 16.094], [13.582, 11.451], [10.872, 15.004], [10.177, 16.696], [14.257, 17.057]]), null, "a corner beside a small end wall");
  near(width([[11.1, 13.1], [15.5, 10.6], [10.2, 12.2], [11.8, 14.5], [13.2, 13.8], [15, 13.5], [13.2, 12.5]]), .22);
  near(width([[10, 10], [20, 14.8], [30, 10], [30, 20], [20, 15.2], [10, 20]]), .4);
  near(width([[10, 10], [30, 10], [30, 20], [22, 20], [20, 10.4], [18, 20], [10, 20]]), .4);
}
// 9. starved thermals: other-net tracks cut three of four spokes (as tests/pcb/polygon-connect.cjs).
{
  const make = cut => {
    const tp = {id: "tp", kind: "pad", number: "1", x: 20, y: 20, w: 1.6, h: 1.6, drill: .9, shape: "round", layer: "Multi", net: "GND"};
    const cuts = cut ? [[[16, 19.0], [24, 19.0]], [[16, 21.0], [24, 21.0]], [[21.0, 16], [21.0, 24]]].map((p, i) => track("c" + i, p, "SIG" + i, .2)) : [];
    const poly = PP.make(rect(2, 2, 48, 38), {net: "GND", connectStyle: "relief", removeDeadCopper: false});
    const doc = board([tp, ...cuts, via("va", 10, 10, .6, .3, "GND"), poly], {rules: WaffleRules.create()});
    PP.apply(doc, new Map());
    return doc;
  };
  const p = D.run(make(true), new Map(), L, {checks: ["thermal"]}).issues, n = D.run(make(false), new Map(), L, {checks: ["thermal"]}).issues;
  assert.equal(p.length, 1); assert.equal(p[0].id, "tp"); assert.match(p[0].text, /1 of 4 relief spokes/); assert.equal(n.length, 0);
}
// 10. panel: copper 0.2 mm from a V-score line (< 0.4); mouse bites use the bite edge clearance.
{
  const panel = sep => ({documents: [{id: "b"}, {id: "pn", kind: "panel", name: "Panel", items: [], panel: {version: 1, board: "b", separation: sep, tabs: {hole: .5}}}]});
  const bad = [track("t", [[5, 39.6], [40, 39.6]], "A", .2)], good = [track("t", [[5, 38], [40, 38]], "A", .2)];
  const p = D.run(board(bad), new Map(), L, {checks: ["panel"], project: panel("vscore")}).issues, n = D.run(board(good), new Map(), L, {checks: ["panel"], project: panel("vscore")}).issues;
  assert.equal(p.length, 1); assert.equal(p[0].level, "error"); assert.match(p[0].text, /V-score/); assert.equal(n.length, 0);
  assert.equal(D.run(board(bad), new Map(), L, {checks: ["panel"]}).issues.length, 0, "no panel, no panel check");
  const mb = D.run(board(bad), new Map(), L, {checks: ["panel"], project: panel("mousebite")});
  assert.equal(mb.issues[0].level, "warning"); assert.ok(mb.notes.some(t => /tabs/.test(t)));
}
// 10b. panel with single gaps scored or routed (cuts): each board edge is judged by the gap it faces (WafflePanel.boardEdges).
{
  require(require("../support/app-source-paths.cjs").appFile("panel.js"));
  const off = {top: false, bottom: false, left: false, right: false, width: 5};
  const mixed = (b, o) => ({documents: [b, {id: "pn", kind: "panel", name: "Panel", items: [], panel: {version: 1, board: "b", tabs: {hole: .5}, spacing: 2, rails: off, ...o}}]});
  const at = (b, o, limits = L) => D.run(b, new Map(), limits, {checks: ["panel"], project: mixed(b, o)}).issues;
  // Row gap scored on a routed panel: copper 0.3 mm from the bottom edge is a V-score error, with or without a mouse-bite clearance.
  const bottom = board([track("t", [[5, 39.6], [40, 39.6]], "A", .2)]), scored = {rows: 2, cols: 2, separation: "mousebite", cuts: {"y:0": "vscore"}};
  for (const limits of [L, {...L, mouseBiteClearance: undefined}]) {
    const i = at(bottom, scored, limits);
    assert.equal(i.length, 1); assert.equal(i[0].level, "error"); assert.match(i[0].text, /0\.3 mm from the V-score line/);
  }
  const incomplete = {rows: 1, cols: 2, separation: "vscore", board: "missing", cells: {"0,1": {board: "dfm"}}};
  assert.equal(at(bottom, incomplete).length, 1, "a cell named by case-insensitive board name remains checkable beside a missing board");
  assert.deepEqual(at(bottom, {...incomplete, board: bottom.id, cells: {"0,0": {skip: true}, "0,1": {board: "missing"}}}), [], "unused default");
  // Column gap routed on a scored panel: the right edge needs the mouse-bite clearance (0.2 + 0.5 / 2), never the V-score one.
  const right = d => board([track("t", [[50 - d - .1, 5], [50 - d - .1, 30]], "A", .2)]), routed = {rows: 1, cols: 2, separation: "vscore", cuts: {"x:0": "mousebite"}};
  const near = at(right(.42), routed);
  assert.equal(near.length, 1); assert.equal(near[0].level, "warning"); assert.match(near[0].text, /0\.42 mm from the mouse-bite edge.*minimum 0\.45/);
  const closer = at(right(.3), routed);
  assert.equal(closer.length, 1); assert.equal(closer[0].level, "warning"); assert.match(closer[0].text, /mouse-bite edge/);
  // Its only gap routed, that panel is routed throughout; the 2 x 2 one scores only the row gap.
  assert.deepEqual(WafflePanel.boardEdges(mixed(bottom, routed), "pn", "b"), {top: ["mousebite"], right: ["mousebite"], bottom: ["mousebite"], left: ["mousebite"]});
  assert.deepEqual(WafflePanel.boardEdges(mixed(bottom, scored), "pn", "b"), {top: ["mousebite", "vscore"], right: ["mousebite"], bottom: ["vscore", "mousebite"], left: ["mousebite"]});
}
// 11. small text: 0.8 mm text (< 1.0); stroke thinner than 1:6.
const label = (id, size, width) => ({id, kind: "label", layer: "Silk", text: "R1", x: 10, y: 10, size, ...(width ? {width} : {})});
pair("text", [label("l", .8)], [label("l", 1.2, .2)]);
pair("text", [label("l", 1.2, .16)], [label("l", 1.2, .25)]);
pair("text", [silk("s", [[5, 5], [10, 5]]), {id: "s2", kind: "graphic", layer: "Silk", points: [[5, 8], [10, 8]], width: .1}], [silk("s", [[5, 5], [10, 5]])]);

// ---- every check id has a positive case above
const covered = ["acid", "sliver", "ring", "silkPad", "maskWeb", "maskSliver", "maskTrace", "drillCopper", "drillEdge", "holeToHole", "minHole", "slot", "thermal", "panel", "text"];
assert.deepEqual(D.CHECKS.map(c => c.id).sort(), [...covered].sort());

// ---- footprints: pads of a placed part, rotated
{
  const defs = new Map([["r", {id: "r", footprint: {pads: [{number: "1", x: -.5, y: 0, w: .95, h: .6, shape: "rect"}, {number: "2", x: .5, y: 0, w: .95, h: .6, shape: "rect"}], shapes: [{kind: "line", layer: "Silk", points: [[-.5, 0], [.5, 0]], width: .2}]}}]]);
  const doc = board([{id: "u", kind: "part", ref: "R1", def: "r", x: 10, y: 10, angle: 90, layer: "Top", pinNets: {1: "A", 2: "B"}}]);
  const r = D.run(doc, defs, L, {checks: ["silkPad", "maskWeb"]});
  assert.ok(r.issues.some(i => i.check === "silkPad"), "footprint silk over its pads");
  assert.ok(r.issues.some(i => i.check === "maskWeb" && /R1-1/.test(i.text) && /R1-2/.test(i.text)), "web between pads of a part: " + JSON.stringify(r.issues.map(i => i.text)));
}

// Native annotation visibility and placement are read again on each run.
{
  const sourceRecord="components6/data#2", part={id:"body",kind:"part",ref:"F2",value:"Hidden",def:"empty",x:10,y:10,sourceRecord,showValue:false};
  const defs=new Map([["empty",{id:"empty",footprint:{pads:[],shapes:[]}}]]);
  const ref={field:"ref",at:[4,2],angle:0,size:.8,width:.2,layer:"Bottom silk"};
  const annotations={[sourceRecord]:[ref,{...ref,field:"value",at:[5,2]}]};
  const doc=board([part],{pcbDrawing:{annotations}}), options={checks:["text"]};
  const before=D.run(doc,defs,L,options);
  assert.equal(before.issues.length,1,"the source ref is visible and the source value is hidden");
  assert.match(before.issues[0].text,/F2/);
  assert.deepEqual(D.run(doc,defs,L,options).issues,before.issues);
  ref.at=[7,2];
  const after=D.run(doc,defs,L,options);
  assert.deepEqual(after.issues[0].at,[before.issues[0].at[0]+3,before.issues[0].at[1]]);
  assert.deepEqual(D.run(board([part]),defs,L,{checks:["text"]}).issues,[],"the generated default reference follows existing DFM policy");
  part.designator={x:0,y:0,angle:0,height:.8};
  const managed=D.run(doc,defs,L,options).issues;
  assert.equal(managed.length,1,"the managed designator replaces the source reference");
  assert.match(managed[0].text,/F2/);
  assert.ok(managed[0].at[0]<after.issues[0].at[0]);
}

// ---- rule selections, shared footprint edits and shape-only requests
{
  const pad = {number: "1", x: 0, y: 0, w: 1.2, h: 1.2, drill: .3, layer: "Multi"};
  const defs = new Map([["pkg", {id: "pkg", footprint: {pads: [pad], shapes: []}}]]);
  const placed = id => ({id, kind: "part", ref: id, x: id === "P1" ? 10 : 20, y: 10, def: "pkg"});
  const doc = board([placed("P1"), placed("P2"), track("thin", [[2, 2], [4, 2]], "A", .05)], withCutout(.6));
  const check = checks => D.run(doc, defs, L, {checks});
  assert.equal(check(["sliver"]).byCheck.sliver, 1);
  assert.deepEqual(check(["minHole"]).issues, [], "a narrower check excludes the previous rule's findings");
  pad.drill = .05;
  assert.equal(check(["minHole"]).byCheck.minHole, 2, "both placements follow an in-place footprint edit");
  assert.equal(check(["minHole", "sliver"]).byCheck.sliver, 1);
  const shape = {...doc, get items() { throw Error("shape-only checks traversed board items"); }};
  const noLibrary = {get library() { throw Error("shape-only checks traversed the library"); }};
  const contour = D.run(shape, null, L, {project: noLibrary, checks: ["slot", "thermal"]});
  assert.equal(contour.byCheck.slot, 1);
  pad.drill = .3;
  assert.equal(check(undefined).byCheck.minHole, undefined, "restoring the footprint clears its issues");
}

// ---- Messages rows: zoom-to object and point, the fix in the text, a summary row
{
  const doc = board([via("v", 10, 10, .38, .3)]), r = D.run(doc, new Map(), L, {});
  const rows = D.messages(r, doc);
  const e = rows.find(m => m.class === "Error");
  assert.equal(e.objectId, "v"); assert.deepEqual(e.point, [10, 10]); assert.match(e.text, /Fix: /); assert.match(e.source, /^DFM · /);
  assert.match(rows.at(-1).text, /Limits from JLCPCB 2-layer \(cheapest\)/);
}

// ---- a flexible board without a recorded preset is checked against the flexible one
{
  const flex = FP.get("jlcpcb-2l-fpc"), doc = board([], {stackup: {version: 1, main: flex.stackup.main, layers: flex.stackup.layers}});
  const project = {documents: [doc], library: []}, set = {package: {mode: "vendor", vendor: "JLCPCB"}};
  assert.equal(D.limitsFor(project, doc, set).preset, "jlcpcb-2l-fpc");
  assert.equal(D.limitsFor(project, {...doc, stackup: undefined}, set).preset, "jlcpcb-2l");
}
// ---- release gate: only with a preset (or a vendor package), fail on errors
{
  const check = (id, label, status, summary, items = [], fix = null) => ({id, label, status, summary, items, fix});
  const project = {documents: [board([via("v", 10, 10, .38, .3)])], library: []};
  assert.equal(D.releaseGate(project, {name: "x", outputs: []}, check), null, "no preset, no gate");
  const g = D.releaseGate(project, {name: "x", package: {mode: "vendor", vendor: "JLCPCB"}, outputs: []}, check);
  assert.equal(g.id, "dfm"); assert.equal(g.status, "fail"); assert.equal(g.items[0].target.id, "v"); assert.equal(g.fix.action, "dfm-check");
  project.documents[0].fabPreset = FP.recordOf(FP.get("jlcpcb-2l"));
  project.documents[0].items = [via("v", 10, 10, .6, .3)];
  assert.equal(D.releaseGate(project, {name: "x", outputs: []}, check).status, "pass");
  assert.equal(D.releaseGate(project, {name: "x", gates: {dfm: false}, outputs: []}, check), null, "the gate can be turned off");

  // A 0.16 mm ring clears the four-layer minimum but fails the two-layer minimum.
  const source = (id, preset) => board([tht("pad", 10, 10, .92, .6)], {id, name: id, fabPreset: FP.recordOf(FP.get(preset))});
  const unused = source("unused", "jlcpcb-2l"), first = source("first", "jlcpcb-4l"), second = source("second", "jlcpcb-2l");
  const panel = {id: "panel", kind: "panel", name: "Array", panel: {board: unused.id, rows: 1, cols: 3,
    cells: {"0,0": {board: first.id}, "0,1": {board: second.id}, "0,2": {board: second.id}}}};
  const mixed = {documents: [unused, first, second, panel], library: []};
  const gate = outputs => D.releaseGate(mixed, {panel: "Array", outputs}, check).items.map(i => i.target.doc);
  assert.deepEqual(gate(), ["second"], "only effective sources, once each and with their own limits");
  assert.throws(() => D.releaseGate(mixed, {name: "Saved", panel: "Array"}, check), /no panel Array/);
  for (const m of ["fab-outputs", "output-jobs"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  assert.deepEqual(gate([{kind: "gerber", options: {profileOnly: true}}]), ["second"], "non-mask checks still apply without mask films");
  delete first.fabPreset;
  assert.deepEqual(gate([]), ["second"], "a source without a preset cannot suppress the others");

  // The same board can ship alone, scored or routed. Only stand-alone DFM considers all panels.
  const edge = source("edge", "jlcpcb-2l");
  edge.items = [track("t", [[5, 39.6], [40, 39.6]], "A", .2)];
  const array = (id, separation) => ({id, kind: "panel", name: id, panel: {board: edge.id, rows: 2, cols: 1, separation}});
  const shared = {documents: [edge, array("old", "vscore"), array("current", "mousebite")], library: []};
  const release = set => D.releaseGate(shared, set, check);
  assert.equal(release({panel: "old"}).status, "fail");
  for (const outputs of [undefined, [{kind: "gerber"}]]) {
    const routed = release({panel: "current", outputs});
    assert.equal(routed.status, "warn");
    assert.match(routed.items[0].text, /mouse-bite edge of panel current/);
  }
  assert.equal(release({board: edge.id}).status, "pass");
  assert.match(D.run(edge, null, L, {project: shared, checks: ["panel"]}).issues[0].text, /panel old/);

  mixed.outputJobs = [{name: "Opened", panel: panel.id, outputs: [{kind: "gerber", options: {tentVias: false}}]}];
  for (const doc of [unused, second]) {
    doc.items = closeVias();
    const web = D.run(doc, null, L, {project: mixed, checks: ["maskWeb"]});
    assert.equal(web.issues.length, doc === second ? 2 : 0, "stand-alone checks use the panel films only for effective sources");
  }
}

// ---- speed on a 20k-object board (spatial index)
{
  const items = [];
  for (let i = 0; i < 100; i++) for (let j = 0; j < 100; j++) {
    items.push(via("v" + i + "_" + j, 2 + i * 1.4, 2 + j * 1.4, .6, .3, "N" + i));
    items.push(track("t" + i + "_" + j, [[2 + i * 1.4, 2 + j * 1.4], [2.5 + i * 1.4, 2.5 + j * 1.4]], "N" + i, .2));
  }
  const doc = board(items, {outline: rect(0, 0, 145, 145)});
  const {issues, took} = retryTiming(() => {
    const from = now(), {issues} = D.run(doc, new Map(), L);
    return {issues, took: now() - from};
  }, ({took}) => took < 8000 ? "" : "DFM took " + took.toFixed(1) + " ms (budget < 8000 ms)");
  console.log("dfm: 20000 objects, " + issues.length + " issues, " + took.toFixed(1) + " ms");
}
console.log("dfm: ok");
// ---- P0-8: poured copper in drillCopper & maskTrace, pour slivers in [min/2, min), and headless 4-layer preset
{
  const reg = (net, box, layer = "Top", polygon = null) => WafflePCBPours.region([rect(...box)], layer, net, polygon ? {polygon} : {});
  // 1. Pour sliver with mean width in [min/2, min): 0.075 mm × 20 mm strip has 2*A/P ≈ 0.0747 mm (L.track = 0.1 mm).
  assert.equal(run([], "sliver", {pcbDrawing: {pours: [reg("GND", [5, 5, 25, 5.075])]}}).length, 1, "sliver in [min/2, min) is flagged");
  assert.equal(run([], "sliver", {pcbDrawing: {pours: [reg("GND", [5, 5, 25, 5.25])]}}).length, 0, "wide pour is not a sliver");
  // 2. drillCopper includes poured copper (outer, inner, plated same-net skip, NPTH all-nets check).
  // Via at (10, 10) drill 0.3 (radius 0.15), L.viaToTrack = 0.2 -> pour edge at x=10.25 is 0.1 mm from hole wall (< 0.2).
  assert.equal(run([via("v", 10, 10, .6, .3, "A")], "drillCopper", {pcbDrawing: {pours: [reg("B", [10.25, 8, 15, 12])]}}).length, 1, "via hole too close to other-net pour");
  assert.equal(run([via("v", 10, 10, .6, .3, "A")], "drillCopper", {pcbDrawing: {pours: [reg("B", [10.6, 8, 15, 12])]}}).length, 0, "via hole clear of other-net pour");
  assert.equal(run([via("v", 10, 10, .6, .3, "A")], "drillCopper", {pcbDrawing: {pours: [reg("A", [10.25, 8, 15, 12])]}}).length, 0, "plated via ignores same-net pour");
  assert.equal(run([tht("np", 10, 10, 1, 1, "A", false)], "drillCopper", {pcbDrawing: {pours: [reg("A", [10.55, 8, 15, 12])]}}).length, 1, "NPTH hole checks same-net pour too");
  // Antipad hole inside a large pour (>32 segments): via centered in a clearing stays clear if gap >= limit, flagged if too tight.
  const circle = (cx, cy, r, n = 40) => Array.from({length: n}, (_, i) => [cx + r * Math.cos(2 * Math.PI * i / n), cy + r * Math.sin(2 * Math.PI * i / n)]);
  const bigPour = r => WafflePCBPours.region([rect(2, 2, 48, 38), circle(10, 10, r, 40)], "Inner 1", "B", {});
  const fourL = {stackup: {version: 1, layers: WaffleStackup.preset("4").layers}};
  assert.equal(run([via("v", 10, 10, .6, .3, "A")], "drillCopper", {...fourL, pcbDrawing: {pours: [bigPour(.25)]}}).length, 1, "inner pour antipad too tight around via");
  assert.equal(run([via("v", 10, 10, .6, .3, "A")], "drillCopper", {...fourL, pcbDrawing: {pours: [bigPour(.6)]}}).length, 0, "inner pour antipad with sufficient clearance");
  // 3. maskTrace includes poured copper on the opening's face (L.maskToTrace = 0.09, pad at (10,10) 1×1 -> opening edge at 10.5).
  assert.equal(run([smd("p", 10, 10, 1, 1, "A")], "maskTrace", {pcbDrawing: {pours: [reg("B", [10.55, 8, 15, 12])]}}).length, 1, "other-net pour too close to mask opening");
  assert.equal(run([smd("p", 10, 10, 1, 1, "A")], "maskTrace", {pcbDrawing: {pours: [reg("B", [10.8, 8, 15, 12])]}}).length, 0, "other-net pour clear of mask opening");
  assert.equal(run([smd("p", 10, 10, 1, 1, "A")], "maskTrace", {pcbDrawing: {pours: [reg("A", [10.55, 8, 15, 12])]}}).length, 0, "same-net pour ignored by maskTrace");
  // 4. MCP headless() uses actual copper layer count (4-layer board -> 4-layer preset).
  const b4 = board([], {id: "b4", stackup: {version: 1, layers: WaffleStackup.preset("4").layers}});
  const h4 = D.headless({document_id: "b4", checks: ["minHole"]}, {project: () => ({documents: [b4], library: []})});
  assert.equal(h4.preset, "jlcpcb-4l", "headless() selects 4-layer preset for 4-layer board");
  // 5. Review 3 #4: large pours (>32 vertices) use edgeBands.inside() instead of linear inFlatRing scan,
  // and inner-layer pours work alongside outer-layer pours across drills() -> mask().
  {
    const origEB = WafflePCBPours.edgeBands, origInFlat = WaffleGeometry.inFlatRing;
    let ebCalls = 0, flatCalls = 0;
    WafflePCBPours.edgeBands = (...a) => { ebCalls++; return origEB(...a); };
    WaffleGeometry.inFlatRing = (...a) => { flatCalls++; return origInFlat(...a); };
    try {
      const topBig = WafflePCBPours.region([rect(2, 2, 48, 38), circle(20, 20, .8, 40)], "Top", "B", {});
      const innerBig = bigPour(.25);
      const bBoth = board([via("v1", 10, 10, .6, .3, "A"), via("v2", 30, 30, .6, .3, "A"), smd("p1", 20, 20, 1, 1, "A")],
        {...fourL, pcbDrawing: {pours: [innerBig, topBig]}});
      const res = D.run(bBoth, new Map(), L, {checks: ["drillCopper", "maskTrace"]});
      assert.ok(ebCalls >= 2, "edgeBands is built for large inner and outer pours (>32 vertices)");
      assert.equal(flatCalls, 0, "large pours use edgeBands.inside() rather than linear inFlatRing");
      assert.equal(res.issues.filter(i => i.check === "drillCopper").length, 2, "both antipad-tight via and inside-pour via are flagged");
    } finally {
      WafflePCBPours.edgeBands = origEB;
      WaffleGeometry.inFlatRing = origInFlat;
    }
  }
  console.log("dfm P0-8: ok");
}
// ---- Auditor 4 #8: slivers() and panels() surface contour decode errors and missing WafflePCBPours.contours
{
  const reg = WafflePCBPours.region([rect(.1, 1, 10, 10)], "Top", "GND", {});
  const panelDoc = {id: "pan1", kind: "panel", name: "Arr", panel: {board: "b-err", rows: 2, cols: 1, separation: "vscore"}};
  const docErr = board([], {id: "b-err", pcbDrawing: {pours: [reg]}});
  const projErr = {documents: [docErr, panelDoc], library: []};
  const origContours = WafflePCBPours.contours;
  try {
    // 1. Contour decode error in slivers() and panels() surfaces in notes & errors, and fails headless().
    WafflePCBPours.contours = () => { throw Error("corrupt contour"); };
    const rSliv = D.run(docErr, new Map(), L, {checks: ["sliver"]});
    assert.ok(rSliv.errors.some(e => e.includes("corrupt contour")), "slivers() surfaces contour decode error in errors: " + JSON.stringify(rSliv.errors));
    assert.ok(rSliv.notes.some(n => n.includes("corrupt contour")), "slivers() surfaces contour decode error in notes");

    const rPan = D.run(docErr, new Map(), L, {project: projErr, checks: ["panel"]});
    assert.ok(rPan.errors.some(e => e.includes("corrupt contour")), "panels() surfaces contour decode error in errors: " + JSON.stringify(rPan.errors));
    assert.ok(rPan.notes.some(n => n.includes("corrupt contour")), "panels() surfaces contour decode error in notes");

    const hSliv = D.headless({document_id: "b-err", checks: ["sliver"]}, {project: () => projErr});
    assert.equal(hSliv.passed, false, "headless() fails when slivers() hits contour decode error");

    // 2. Missing WafflePCBPours.contours in panels() surfaces cleanly in notes.
    WafflePCBPours.contours = undefined;
    const rPanNoPours = D.run(docErr, new Map(), L, {project: projErr, checks: ["panel"]});
    assert.ok(rPanNoPours.notes.some(n => /pour module is not loaded/i.test(n)), "panels() notes missing WafflePCBPours.contours: " + JSON.stringify(rPanNoPours.notes));
  } finally {
    WafflePCBPours.contours = origContours;
  }
  console.log("dfm contour errors: ok");
}
