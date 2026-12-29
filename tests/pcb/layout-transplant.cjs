"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const mod of [
  "uuid-v7", "base64", "copper", "model", "edit-summary", "geometry", "resolved-geometry-curves", "stackup-materials",
  "pcb-appearance", "pcb-pours", "pcb-draw", "pcb-edit", "placement", "rooms",
  "stackup", "impedance", "impedance-plan", "spatial", "net-intent", "signals",
  "component-classes", "design-query-record", "calculation-intent", "design-query-parser",
  "board-shape-core", "board-shape", "design-query-geometry", "note-fields",
  "calculation-records", "calculation-core", "query-fields", "design-query-context",
  "design-query-index", "design-query", "query-exchange", "altium-records", "altium-rules",
  "land-contours", "rules", "project-rules", "rule-scope-demand", "viastack",
  "dfa", "polygon-pour", "net-ties", "connectivity", "electrical-material",
  "pdn", "ipc2152", "si", "sch-objects", "hierarchy", "stroke-font", "vectorize", "pcb-text-rich", "pcb-text",
  "designator-place", "mask-openings", "drc", "waivers", "drc-waivers", "blocks", "autoplace", "router", "teardrops", "fanout", "autorouter",
  "layout-transplant", "ai",
]) {
  require(appFile(mod + ".js"));
}

const A = Waffle;
const LT = WaffleLayoutTransplant;
const STEP_SHA = "a".repeat(64);

// 0. Verify shared WaffleImpedancePlan.parseSpec directly
assert.deepEqual(
  {target: WaffleImpedancePlan.parseSpec("50 se ±10%").target, kind: WaffleImpedancePlan.parseSpec("50 se ±10%").kind, tolerance: WaffleImpedancePlan.parseSpec("50 se ±10%").tolerance},
  {target: 50, kind: "se", tolerance: 10},
);
assert.equal(WaffleImpedancePlan.parseSpec("90 diff ±5%").kind, "diff");
assert.equal(WaffleImpedancePlan.parseSpec("90 diff +/-5%").tolerance, 5);
assert.equal(WaffleImpedancePlan.parseSpec({target: 100, kind: "diff", tolerance: 7}).tolerance, 7);

function makeFootprint(name, pads) {
  return {
    id: A.id(),
    name,
    prefix: name.startsWith("IC") ? "U" : "C",
    value: name,
    symbol: {
      shapes: [{kind: "path", closed: true, points: [[-5, -5], [5, -5], [5, 5], [-5, 5]]}],
      pins: pads.map((p, i) => ({number: String(p.number), name: "P" + p.number, x: i % 2 ? 7.62 : -7.62, y: Math.floor(i / 2) * 2.54, type: "passive"})),
    },
    footprint: {
      name,
      shapes: [{kind: "path", layer: "Top Silk", width: 0.15, closed: true, points: [[-2, -2], [2, -2], [2, 2], [-2, 2]]}],
      pads: pads.map(p => ({shape: "rect", layer: "Top", w: 0.8, h: 0.8, ...p})),
    },
  };
}

function makeFourLayerEvalKit() {
  const p = A.project("TI_Buck_EvalKit");
  const sch = p.documents.find(d => d.kind === "schematic");
  const pcb = p.documents.find(d => d.kind === "pcb");
  pcb.outline = [[0, 0], [80, 0], [80, 60], [0, 60]];

  // 4-layer 2 oz stackup with 0.12 mm prepreg (50 ohm microstrip is ~0.21 mm wide on Top!).
  pcb.stackup = {
    version: 1,
    layers: [
      {type: "Overlay", name: "Top Overlay", material: "", thickness: 0},
      {type: "Solder Mask", name: "Top Solder", material: "Solder Resist", thickness: 0.015, dk: 3.5},
      {type: "Signal", name: "Top Layer", material: "Copper", thickness: 0.07, key: "Top"},       // 2 oz
      {type: "Dielectric", name: "Prepreg 1", material: "FR-4", thickness: 0.12, dielectric: "Prepreg", dk: 4.2, df: 0.02},
      {type: "Plane", name: "GND", material: "Copper", thickness: 0.035, key: "Inner 1"},
      {type: "Dielectric", name: "Core", material: "FR-4", thickness: 1.0, dielectric: "Core", dk: 4.6, df: 0.02},
      {type: "Plane", name: "PWR", material: "Copper", thickness: 0.035, key: "Inner 2"},
      {type: "Dielectric", name: "Prepreg 2", material: "FR-4", thickness: 0.12, dielectric: "Prepreg", dk: 4.2, df: 0.02},
      {type: "Signal", name: "Bottom Layer", material: "Copper", thickness: 0.07, key: "Bottom"}, // 2 oz
      {type: "Solder Mask", name: "Bottom Solder", material: "Solder Resist", thickness: 0.015, dk: 3.5},
      {type: "Overlay", name: "Bottom Overlay", material: "", thickness: 0},
    ],
    drillPairs: [{from: "Top", to: "Inner 1"}],
  };

  const icDef = makeFootprint("IC_BUCK", [
    {number: "1", x: -1.5, y: -1},
    {number: "2", x: -1.5, y: 1},
    {number: "3", x: 1.5, y: -1},
    {number: "4", x: 1.5, y: 1},
  ]);
  icDef.footprint.model3d = {sha256: STEP_SHA, name: "IC_BUCK.step"};
  p.blobs = {[STEP_SHA]: "ISO-10303-21;STEP-IC-BUCK"};
  const lDef = makeFootprint("IND_4X4", [
    {number: "1", x: -1.5, y: 0},
    {number: "2", x: 1.5, y: 0},
  ]);
  const cDef = makeFootprint("C0603", [
    {number: "1", x: -0.8, y: 0},
    {number: "2", x: 0.8, y: 0},
  ]);
  p.library.push(icDef, lDef, cDef);

  const linkU1 = A.id(), linkL1 = A.id(), linkC1 = A.id();
  // Schematic sub-circuit
  sch.items.push(
    {id: A.id(), kind: "part", def: icDef.id, ref: "U1", value: "LM53603", x: 40, y: 40, angle: 0, link: linkU1},
    {id: A.id(), kind: "part", def: lDef.id, ref: "L1", value: "4.7uH", x: 60, y: 40, angle: 0, link: linkL1},
    {id: A.id(), kind: "part", def: cDef.id, ref: "C1", value: "22uF", x: 20, y: 40, angle: 0, link: linkC1},
    {id: A.id(), kind: "wire", points: [[47.62, 40], [52.38, 40]]},
    {id: A.id(), kind: "netlabel", text: "SW", x: 50, y: 40, angle: 0},
    {id: A.id(), kind: "power", text: "PGND", net: "PGND", x: 32.38, y: 42.54, style: "gnd", direction: 3},
  );

  // PCB components: U1 at (20, 20), L1 at (28, 20), C1 at (14, 20), plus an unrelated J1 at (70, 50)
  const u1Id = A.id(), swTrackId = A.id();
  pcb.items.push(
    {id: u1Id, kind: "part", def: icDef.id, ref: "U1", value: "LM53603", x: 20, y: 20, angle: 0, link: linkU1, unionId: "union:eval-buck", pinNets: {"1": "VIN", "2": "PGND", "3": "SW", "4": "RF_CLK"}},
    {id: A.id(), kind: "part", def: lDef.id, ref: "L1", value: "4.7uH", x: 28, y: 20, angle: 0, link: linkL1, unionId: "union:eval-buck", pinNets: {"1": "SW", "2": "VOUT"},
      bodies3d: [{type: "step", layer: "Mechanical 1", side: "Top", ownerSide: "Top", sourceRecord: "1", identifier: "coil", modelId: "coil", at: [0, 0], angle: 0, dz: 0, minZ: 0, maxZ: 3, rotation: [0, 0, 0], rings: []}]},
    {id: A.id(), kind: "part", def: cDef.id, ref: "C1", value: "22uF", x: 14, y: 20, angle: 0, link: linkC1, pinNets: {"1": "VIN", "2": "PGND"}},
    {id: A.id(), kind: "part", def: cDef.id, ref: "J1", value: "UNRELATED", x: 70, y: 50, angle: 0, pinNets: {"1": "OTHER1", "2": "OTHER2"}},
  );

  pcb.bodyModels = [{id: "coil", file: "coil.step", stepText: "ISO-10303-21;COIL"}, {id: "another", file: "a.step", stepText: "ISO-10303-21;OTHER"}];
  // Critical switching copper, RF 50-ohm trace, circular arc, thermal/stitching vias, teardrop, local pour on Inner 1 + keepout
  const arcSpec = {kind: "arc", c: [24, 23], r: 2, start: 180, end: 90, ccw: false};
  pcb.items.push(
    {id: swTrackId, kind: "track", layer: "Top", net: "SW", width: 0.6, points: [[21.5, 19], [26.5, 20]]},
    {id: A.id(), kind: "track", layer: "Top", net: "VIN", width: 0.3, points: [[13.2, 20], [18.5, 19]]},
    {id: A.id(), kind: "track", layer: "Top", net: "RF_CLK", width: 0.21, points: [[21.5, 21], [27, 21]]},
    {id: A.id(), kind: "track", layer: "Top", net: "SW", width: 0.4, arc: arcSpec, points: A.arcProjection(arcSpec, 15)},
    // Blind stitching via (Top -> Inner 1) + through thermal via in a shared via fence group
    {id: A.id(), kind: "via", net: "PGND", x: 20, y: 22, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Inner 1", groupId: "fence:eval-pgnd"},
    {id: A.id(), kind: "via", net: "PGND", x: 18, y: 22, diameter: 0.6, drill: 0.3, backdrill: {top: {toLayer: "Inner 1", stubMax: 0.2}, bottom: {toLayer: "Inner 1"}}, groupId: "fence:eval-pgnd"},
    // Local power pour on Inner 1 (powerPlane) + local pour on Top + teardrop on SW/U1:3
    {id: A.id(), kind: "polygon", layer: "Inner 1", net: "PGND", points: [[12, 17], [30, 17], [30, 24], [12, 24]],
      powerPlane: {sourceLayer: "PLANE1"}},
    {id: A.id(), kind: "polygon", layer: "Top", net: "SW", points: [[22, 18], [26, 18], [26, 20.5], [22, 20.5]]},
    {id: A.id(), kind: "polygon", layer: "Top", net: "SW", teardrop: true, teardropTrack: swTrackId, teardropAnchor: u1Id + ":3",
      groupId: "teardrop:eval-sw", points: [[21.2, 18.7], [22.1, 19.0], [21.2, 19.3]]},
    // Keepout under inductor
    {id: A.id(), kind: "graphic", layer: "Keep-Out", keepout: true, width: 0.1, closed: true, points: [[26.5, 18.5], [29.5, 18.5], [29.5, 21.5], [26.5, 21.5]]},
  );

  // Add local net class + component/query-scoped rules + signal with 50 ohm impedance spec
  const rules = A.clone(WaffleRules.effective(pcb, p));
  rules.netClasses = {POWER_SW: ["SW", "VIN"]};
  rules.diffPairs = [];
  rules.list.push(
    {id: A.id(), type: "clearance", name: "U1_Keep", enabled: true, priority: 1, scope: {kind: "component", value: "U1"}, scope2: {kind: "all"}, min: 0.2},
    {id: A.id(), type: "clearance", name: "SW_Query", enabled: true, priority: 2, scope: {languageVersion: 1, source: 'object where net.name = "SW" or net.name = "SW_AUX" or component.designator = "U1"'}, scope2: {kind: "all"}, min: 0.25},
    {id: A.id(), type: "clearance", name: "SW_Layer", enabled: true, priority: 3, scope: {languageVersion: 1, source: 'object where net.name = "SW" and (on layer "Mid-Layer 1" or on layer In1.Cu)'}, scope2: {kind: "all"}, min: 0.25},
  );
  WaffleRules.store(pcb, p, rules);
  p.signals = {
    version: 1,
    signals: [{id: "sig-rf", name: "RF_CLK", kind: "single", legs: [{nets: ["RF_CLK"]}], impedance: {target: 50, kind: "se", tolerance: 10}, tags: []}],
    tags: [],
  };

  A.validate(p);
  return p;
}

function makeTwoLayerTargetBoard() {
  const p = A.project("MyProduct_2Layer");
  const pcb = p.documents.find(d => d.kind === "pcb");
  pcb.outline = [[0, 0], [100, 0], [100, 80], [0, 80]];
  // Standard 2-layer 1 oz 1.6 mm board
  pcb.stackup = WaffleStackup.preset("2");

  const icDef = makeFootprint("IC_BUCK", [
    {number: "1", x: -1.5, y: -1},
    {number: "2", x: -1.5, y: 1},
    {number: "3", x: 1.5, y: -1},
    {number: "4", x: 1.5, y: 1},
  ]);
  const lDef = makeFootprint("IND_4X4", [
    {number: "1", x: -1.5, y: 0},
    {number: "2", x: 1.5, y: 0},
  ]);
  const cDef = makeFootprint("C0603", [
    {number: "1", x: -0.8, y: 0},
    {number: "2", x: 0.8, y: 0},
  ]);
  p.library.push(icDef, lDef, cDef);

  // ECO-placed footprints waiting for layout transplant, plus an unlocked MCU to test autoplace/autoroute
  pcb.items.push(
    {id: A.id(), kind: "part", def: icDef.id, ref: "U4", value: "LM53603", x: 5, y: 5, angle: 0, pinNets: {"1": "+24V", "2": "GND", "3": "BUCK_SW", "4": "CLK_50"}},
    {id: A.id(), kind: "part", def: lDef.id, ref: "L2", value: "4.7uH", x: 5, y: 15, angle: 0, pinNets: {"1": "BUCK_SW", "2": "+5V"}},
    {id: A.id(), kind: "part", def: cDef.id, ref: "C10", value: "22uF", x: 5, y: 25, angle: 0, pinNets: {"1": "+24V", "2": "GND"}},
    {id: A.id(), kind: "part", def: cDef.id, ref: "R99", value: "10k", x: 85, y: 65, angle: 0, pinNets: {"1": "+5V", "2": "GND"}},
  );
  A.validate(p);
  return p;
}

// 1. Extract critical block from 4-layer eval kit (with schematic sub-circuit)
const evalKit = makeFourLayerEvalKit();
const block = LT.extract(evalKit, {
  components: ["U1", "L1", "C1"],
  anchor_component: "U1",
  name: "Buck_5V",
  include_schematic: true,
});
assert.equal(block.format, "waffle-block");
assert.equal(block.version, 2);
assert.equal(block.counts.parts, 3, "only selected 3 parts extracted (not J1)");
assert.equal(block.counts.tracks, 4, "switching, VIN, RF_CLK, and arc track extracted");
assert.equal(block.counts.arcs, 1, "arc preserved");
assert.equal(block.counts.vias, 2, "blind + thermal stitching vias extracted");
assert.equal(block.counts.polygons, 3, "Inner 1, Top, and teardrop polygons extracted");
assert.equal(block.counts.keepouts, 1, "inductor keepout extracted");
assert.ok(block.layersUsed.includes("Inner 1"));
assert.ok(block.schematic && block.schematic.items.some(i => i.kind === "part" && i.ref === "U1"));
assert.equal(block.rules.impedanceSpecs.length, 1, "RF_CLK 50-ohm signal spec extracted");
assert.equal(block.rules.rules.length, 3, "component-scoped and query-scoped rules extracted");
assert.deepEqual(block.bodyModels, [{id: "coil", file: "coil.step", stepText: "ISO-10303-21;COIL"}], "the model of a part's own body comes along, and no other");
assert.equal(block.blobs?.[STEP_SHA], "ISO-10303-21;STEP-IC-BUCK", "3D STEP blob extracted with block");

// 1b. Copper selection takes only the selected parts' nets plus, when asked, vias on pour or plane nets,
// in every mode and whatever the item order. R1 sits on A and GND; R2 has no GND pin.
function makeNetFilterBoard(pinNets, order, extra = []) {
  const p = A.project("NetFilter");
  const pcb = p.documents.find(d => d.kind === "pcb");
  pcb.outline = [[0, 0], [100, 0], [100, 80], [0, 80]];
  const def = makeFootprint("C0603", [{number: "1", x: -1, y: 0}, {number: "2", x: 1, y: 0}]);
  p.library.push(def);
  pcb.items.push({id: A.id(), kind: "part", def: def.id, ref: "R1", value: "1k", x: 20, y: 20, angle: 0, pinNets});
  const via = {id: A.id(), kind: "via", net: "SD1", x: 21, y: 21.5, diameter: 0.5, drill: 0.25};
  const track = {id: A.id(), kind: "track", layer: "Bottom", net: "SD1", width: 0.2, points: [[21, 21.5], [21, 60]]};
  pcb.items.push(
    ...(order === "via-first" ? [via, track] : [track, via]),
    {id: A.id(), kind: "track", layer: "Top", net: "OTHER", width: 0.2, points: [[19, 21.2], [19.5, 21.2]]},
    {id: A.id(), kind: "track", layer: "Top", net: "A", width: 0.2, points: [[19, 19.2], [19.5, 19.2]]},
    {id: A.id(), kind: "track", layer: "Top", net: "A", width: 0.2, points: [[19, 20], [5, 20]]},
    {id: A.id(), kind: "via", net: "GND", x: 19, y: 18.5, diameter: 0.5, drill: 0.25},
    ...extra,
  );
  return p;
}
const copperOf = b => b.items.filter(i => i.kind === "track" || i.kind === "via").map(i => i.kind + ":" + i.net).sort().join(" ");
const gndPour = () => ({id: A.id(), kind: "polygon", layer: "Bottom", net: "GND", points: [[0, 0], [100, 0], [100, 80], [0, 80]]});
const expectNets = {
  strict: "track:A via:GND",
  region: "track:A via:GND",
  connected: "track:A track:A via:GND",
};
for (const mode of ["strict", "region", "connected"]) {
  for (const stitch of [true, false]) {
    const run = (pinNets, order, extra) => LT.extract(makeNetFilterBoard(pinNets, order, extra), {components: ["R1"], include_copper: mode, include_stitching_vias: stitch});
    const own = run({"1": "A", "2": "GND"}, "via-first", [gndPour()]);
    assert.equal(copperOf(own), expectNets[mode], mode + " stitch=" + stitch + ": own-net copper only, GND via kept");
    assert.deepEqual(own.nets, ["A", "GND"], mode + " stitch=" + stitch + ": block nets are the selected nets");
    const swapped = run({"1": "A", "2": "GND"}, "track-first", [gndPour()]);
    assert.equal(copperOf(swapped), copperOf(own), mode + " stitch=" + stitch + ": via-first and track-first agree");
    assert.deepEqual(swapped.nets, own.nets);
    const stitchVia = stitch ? " via:GND" : "";
    const viaGnd = expectNets[mode].replace(" via:GND", "");
    const pour = run({"1": "A", "2": "B"}, "via-first", [gndPour()]);
    assert.equal(copperOf(pour), viaGnd + stitchVia, mode + " stitch=" + stitch + ": GND via on a pour net is a stitching via");
    assert.deepEqual(pour.nets, stitch ? ["A", "B", "GND"] : ["A", "B"]);
    const bare = run({"1": "A", "2": "B"}, "track-first");
    assert.equal(copperOf(bare), viaGnd, mode + " stitch=" + stitch + ": a via on a net with no pour or plane is not stitching");
  }
}
{
  // A negative Plane layer named after the net makes it a plane net.
  const p = makeNetFilterBoard({"1": "A", "2": "B"}, "via-first");
  p.documents.find(d => d.kind === "pcb").stackup = A.clone(evalKit.documents.find(d => d.kind === "pcb").stackup);
  const b = LT.extract(p, {components: ["R1"], include_copper: "strict"});
  assert.equal(copperOf(b), "track:A via:GND", "GND via on the GND plane is a stitching via");
}

// 2. Transplant onto 2-layer target WITHOUT layer_map fails with actionable message
const targetFail = makeTwoLayerTargetBoard();
assert.throws(
  () => LT.transplant(targetFail, block, {at: [40, 35]}),
  /Inner 1.*layer_map/,
);

// What hung off a footprint the transplant binds goes with it: its teardrop is not left behind, and its dimension measures
// from where it is. A dimension of the block stands on the copies of its objects, also on the board it was taken from.
{
  const target = makeTwoLayerTargetBoard(), pcb = target.documents.find(d => d.kind === "pcb"), defs = new Map(target.library.map(d => [d.id, d]));
  const u4 = pcb.items.find(i => i.ref === "U4"), pad = A.placedFootprint(defs, u4, pcb).pads[0], at = A.world([pad.x, pad.y], u4);
  const net = u4.pinNets[pad.number], far = [at[0] - 2.5, at[1]], dim = (id, points, refs) => ({...WafflePCBDraw.dimensionItem("aligned", points, {offset: -2, refs}), id});
  pcb.items.push({id: "stub", kind: "track", points: [at, far], width: .2, layer: "Top", net}, {id: "end", kind: "via", x: far[0], y: far[1], diameter: .6, drill: .3, net, layer: "Multi"});
  pcb.items.push(...WaffleTeardrops.plan(pcb, defs, {}).add.filter(i => i.teardropAnchor.startsWith(u4.id)), dim("dim", [[u4.x, u4.y], far], [{id: u4.id}, {id: "end"}]));
  assert.ok(pcb.items.some(i => i.teardrop), "the footprint has a teardrop to leave behind");
  LT.transplant(target, block, {at: [45, 35], component_map: {U1: "U4", L1: "L2", C1: "C10"}, layer_map: {"Inner 1": "Bottom"}, verify: false});
  const now = new Map(target.library.map(d => [d.id, d])), d = pcb.items.find(i => i.id === "dim");
  assert.deepEqual(WaffleRules.staleTeardrops(pcb, now), []); assert.deepEqual(d.points, [[u4.x, u4.y], far]);
  const again = LT.extract(target, {document_id: pcb.id, components: ["U4"], region: undefined});
  again.items.push({...A.clone(d), dimension: {...d.dimension, refs: [{id: again.items.find(i => i.kind === "part").id}, null]}});
  LT.transplant(target, again, {at: [70, 20], bind_existing: false, unmapped_nets: "skip", verify: false});
  const copy = pcb.items.filter(i => i.dimension).at(-1), on = pcb.items.find(i => i.id === copy.dimension.refs[0].id);
  assert.ok(copy !== d && on.kind === "part" && on !== u4, "the copied dimension stands on the copied part"); assert.deepEqual(copy.points[0], [on.x, on.y]);
}

// 3. Transplant Mode A: Bind to existing ECO footprints + 90 deg rotation + 4L->2L layer_map + save_to_project_blocks + verification!
const targetBind = makeTwoLayerTargetBoard();
const reportBind = LT.transplant(targetBind, block, {
  at: [45, 35],
  rotation: 90,
  component_map: {U1: "U4", L1: "L2", C1: "C10"},
  layer_map: {"Inner 1": "Bottom"},
  lock: true,
  create_room: true,
  room_name: "Buck_5V_Locked",
  currents: {VIN: 3.5}, // 0.3 mm trace at 1 oz copper carrying 3.5 A must fail IPC-2152 at 10 C!
  save_to_project_blocks: true,
  verify: true,
});

const targetPcb = targetBind.documents.find(d => d.kind === "pcb");
A.validate(targetBind);
assert.equal(reportBind.counts.parts_bound, 3);
assert.equal(reportBind.counts.parts_created, 0);
assert.equal(reportBind.counts.collapsed_vias, 0, "Top->Inner 1 mapped to Top->Bottom stays valid span");
assert.equal(reportBind.untrusted_design_text.net_mapping.SW, "BUCK_SW", "auto-inferred from bound pads");
assert.equal(reportBind.untrusted_design_text.net_mapping.VIN, "+24V", "auto-inferred from bound pads");
assert.equal(reportBind.untrusted_design_text.net_mapping.PGND, "GND", "auto-inferred from bound pads");
assert.equal(reportBind.untrusted_design_text.net_mapping.RF_CLK, "CLK_50", "auto-inferred from bound pads");

// Verify WafflePastePlan parity: 3D STEP blob, unionId/groupId prefix preservation, teardrop ID remapping
assert.equal(targetBind.blobs?.[STEP_SHA], "ISO-10303-21;STEP-IC-BUCK", "3D STEP blob carried into target project");
const u4 = targetPcb.items.find(i => i.kind === "part" && i.ref === "U4");
const l2 = targetPcb.items.find(i => i.kind === "part" && i.ref === "L2");
assert.ok(u4.unionId && u4.unionId.startsWith("union:") && u4.unionId !== "union:eval-buck", "unionId re-keyed with prefix");
assert.equal(u4.unionId, l2.unionId, "bound union members keep shared unionId");
const gndVias = targetPcb.items.filter(i => i.kind === "via" && i.net === "GND");
assert.equal(gndVias.length, 2);
assert.ok(gndVias[0].groupId && gndVias[0].groupId.startsWith("fence:") && gndVias[0].groupId !== "fence:eval-pgnd", "fence groupId re-keyed with prefix");
assert.equal(gndVias[0].groupId, gndVias[1].groupId, "via fence stays grouped");
assert.deepEqual(gndVias.map(v => v.backdrill), [undefined, {from: "top", toLayer: "Bottom", stubMax: 0.2}], "a backdrill follows the layer map");
const swTrack = targetPcb.items.find(i => i.kind === "track" && i.net === "BUCK_SW" && !i.arc);
const tdPoly = targetPcb.items.find(i => i.kind === "polygon" && i.teardrop === true);
assert.ok(tdPoly, "teardrop polygon transplanted");
assert.equal(tdPoly.teardropTrack, swTrack.id, "teardropTrack remapped to new target track ID");
assert.equal(tdPoly.teardropAnchor, u4.id + ":3", "teardropAnchor remapped to bound U4 ID + pad");
assert.ok(tdPoly.groupId && tdPoly.groupId.startsWith("teardrop:") && tdPoly.groupId !== "teardrop:eval-sw");

// Verify component-scoped & token-aware query-scoped rules remapped cleanly without corrupting SW_AUX!
const targetRules = WaffleRules.effective(targetPcb, targetBind);
const compRule = targetRules.list.find(r => /U1_Keep/.test(r.name || ""));
const queryRule = targetRules.list.find(r => /SW_Query/.test(r.name || ""));
assert.ok(compRule && compRule.scope?.source === 'object where component.designator = "U4"', "component rule remapped U1 -> U4");
assert.ok(queryRule && typeof queryRule.scope?.source === "string", "query rule imported");
assert.equal(
  queryRule.scope.source,
  'object where net.name = "BUCK_SW" or net.name = "SW_AUX" or component.designator = "U4"',
  "token-aware query remapping replaces exact quoted literals only",
);
assert.equal(targetRules.list.find(r => /SW_Layer/.test(r.name || "")).scope.source, 'object where net.name = "BUCK_SW" and (on layer "Bottom" or on layer Bottom)', "a layer goes where it is mapped by any of its names");

// Verify exact 90 deg rotation around anchor U1 -> U4 at (45, 35)
assert.deepEqual([u4.x, u4.y, u4.angle, u4.locked], [45, 35, 90, true]);
// L1 was at (+8, 0) relative to U1; rotated 90 deg CCW (Y-down): (0, +8) -> (45, 43)
assert.deepEqual([l2.x, l2.y, l2.angle, l2.locked], [45, 43, 90, true]);

// Verify Inner 1 polygon was mapped to Bottom, stripped of powerPlane, and repoured!
const bottomPour = targetPcb.items.find(i => i.kind === "polygon" && i.layer === "Bottom" && i.net === "GND");
assert.ok(bottomPour && !bottomPour.powerPlane && bottomPour.locked === true);
assert.equal(reportBind.pours.repoured, 3);

// Verify locked room was created
assert.equal(reportBind.room.name, "Buck_5V_Locked");
assert.equal(reportBind.room.locked, true);
assert.equal(targetPcb.rooms.length, 1);

// Verify automatic re-verification caught BOTH the broken 50-ohm RF trace, real-copper SI, AND copper-weight/current-capacity issues!
assert.equal(reportBind.verification.ok, false);
assert.ok(reportBind.verification.stackup_warnings.some(w => /Copper weight reduced/.test(w)), "flags 2 oz -> 1 oz copper weight drop");
assert.ok(reportBind.verification.stackup_warnings.some(w => /Dielectric\/reference change/.test(w)), "flags dielectric height shift");
assert.equal(reportBind.verification.impedance.checked, 1);
assert.equal(reportBind.verification.impedance.failing, 1, "0.21 mm trace on 2-layer 1.5 mm core breaks 50 ohm spec");
assert.equal(reportBind.verification.impedance.items[0].net, "CLK_50");
assert.equal(reportBind.verification.impedance.items[0].within_tolerance, false);
assert.ok(reportBind.verification.impedance.items[0].actual_z_ohm > 100, "2-layer microstrip Z0 > 100 ohm");
assert.ok(reportBind.verification.impedance.items[0].recommended_width_mm > 2, "recommends wide ~2.8 mm trace for 50 ohm on 2-layer");
assert.equal(reportBind.verification.si.checked, true, "real-copper WaffleSI verification ran");
assert.ok(reportBind.verification.si.nets >= 1, "WaffleSI analyzed transplanted nets");
assert.ok(reportBind.verification.current_capacity.failing >= 1, "3.5 A on 0.3 mm 1 oz trace fails IPC-2152");
assert.equal(reportBind.verification.drc.checked, true);
assert.equal(reportBind.verification.drc.block_waived, 0);

// Verify project.layoutBlocks (lossless waffle-block v2) persistence & reverse transplant
assert.ok(reportBind.saved_block && reportBind.saved_block.id && reportBind.saved_block.name === "Buck_5V");
assert.equal(reportBind.saved_block.format, "waffle-block");
assert.equal(reportBind.saved_block.version, 2);
assert.equal(targetBind.layoutBlocks.length, 1);
const savedAtriumBlock = targetBind.layoutBlocks[0];
assert.equal(savedAtriumBlock.format, "waffle-block");
assert.equal(savedAtriumBlock.version, 2);
assert.ok(savedAtriumBlock.items.some(i => i.kind === "polygon"), "waffle-block v2 retains copper pours losslessly");
assert.ok(savedAtriumBlock.stackup && savedAtriumBlock.rules, "waffle-block v2 retains stackup and local rules");
WaffleBlocks.validate(savedAtriumBlock);
const targetFromSaved = makeTwoLayerTargetBoard();
const reportFromSaved = LT.transplant(targetFromSaved, savedAtriumBlock, {
  at: [45, 45],
  bind_existing: false,
  create_missing: true,
  layer_map: {"Inner 1": "Bottom"},
  verify: true,
});
{
  const board = targetFromSaved.documents.find(d => d.kind === "pcb"), [body] = board.items.find(i => i.bodies3d).bodies3d;
  assert.equal(board.bodyModels.find(m => m.id === body.modelId).stepText, "ISO-10303-21;COIL", "a saved block still has the STEP model of its part's own body");
}
A.validate(targetFromSaved);
assert.equal(reportFromSaved.counts.parts_created, 3, "transplanting directly from waffle-block v2 creates all 3 parts");
assert.equal(reportFromSaved.counts.tracks, 4);
assert.equal(reportFromSaved.counts.vias, 2);
assert.equal(reportFromSaved.counts.polygons, 3, "saved waffle-block v2 preserves pours on reuse");

// 6. Test schematic sheet extraction selector
const sheetName = evalKit.documents.find(d => d.kind === "schematic").name;
const bySheet = LT.extract(evalKit, {sheet: sheetName, include_schematic: true});
assert.equal(bySheet.counts.parts, 3, "sheet selector resolves all 3 linked PCB parts (excluding unrelated J1)");

// 7. Test footprint geometry, pin-number, and mount-type compatibility checks
const fpSmd = makeFootprint("SOIC-4", [
  {number: "1", x: -1.5, y: -1, w: 0.8, h: 0.8},
  {number: "2", x: -1.5, y: 1, w: 0.8, h: 0.8},
  {number: "3", x: 1.5, y: -1, w: 0.8, h: 0.8},
  {number: "4", x: 1.5, y: 1, w: 0.8, h: 0.8},
]);
const fpBigTht = makeFootprint("DIP-4", [
  {number: "1", x: -5, y: -2, w: 1.6, h: 1.6, drill: 0.8, layer: "Multi"},
  {number: "2", x: -5, y: 2, w: 1.6, h: 1.6, drill: 0.8, layer: "Multi"},
  {number: "3", x: 5, y: -2, w: 1.6, h: 1.6, drill: 0.8, layer: "Multi"},
  {number: "A", x: 5, y: 2, w: 1.6, h: 1.6, drill: 0.8, layer: "Multi"},
]);
const cmpBad = LT.compareFootprints(fpSmd, fpBigTht);
assert.equal(cmpBad.match, false);
assert.ok(cmpBad.reasons.includes("pin_numbers"));
assert.ok(cmpBad.reasons.includes("mount_type"));
assert.ok(cmpBad.reasons.includes("pad_geometry"));

// 8. Test opt-in adapt_impedance_widths: true adapts 50 ohm trace to 2-layer stackup
const targetAdapt = makeTwoLayerTargetBoard();
const reportAdapt = LT.transplant(targetAdapt, block, {
  at: [45, 35],
  component_map: {U1: "U4", L1: "L2", C1: "C10"},
  layer_map: {"Inner 1": "Bottom"},
  adapt_impedance_widths: true,
  verify: true,
});
A.validate(targetAdapt);
assert.equal(reportAdapt.adapted_traces.length, 1, "adapted the out-of-tolerance 50 ohm CLK_50 trace");
assert.equal(reportAdapt.adapted_traces[0].net, "CLK_50");
assert.ok(reportAdapt.adapted_traces[0].new_width_mm > 2, "widened trace for 2-layer 50 ohm");
assert.equal(reportAdapt.verification.impedance.failing, 0, "adapted trace now meets 50 ohm ±10% spec");

// 9. Test WaffleAI proposal verification summary & workspace/full-trust MCP client generator
const verBanner = WaffleAI.verificationSummary({tool: "transplant_layout_block", summary: reportBind});
assert.equal(verBanner.ok, false);
assert.equal(verBanner.tone, "warning");
assert.ok(verBanner.lines.some(l => /Buck_5V/.test(l)));
assert.ok(verBanner.lines.some(l => /Impedance CLK_50/.test(l)));
assert.ok(verBanner.lines.some(l => /Current \+24V/.test(l)));
const fullClients = WaffleAI.clients({serverPath: "/opt/waffle/mcp/server.py", projectPath: "", workspaceRoot: "/work/boards", access: "full"});
assert.ok(fullClients[0].text.includes("--workspace-root") && fullClients[0].text.includes("--trust") && fullClients[0].text.includes("full"));

// Verify shared drcOf callback + WaffleDRCWaivers splitting
const targetWaiver = makeTwoLayerTargetBoard();
const fakeViolation = {type: "clearance", ruleName: "TestRule", title: "Test clearance", id: null, otherId: null, actual: 0.05, required: 0.2, at: [45, 35]};
const wReport = LT.transplant(targetWaiver, block, {
  at: [45, 35],
  component_map: {U1: "U4", L1: "L2", C1: "C10"},
  layer_map: {"Inner 1": "Bottom"},
  verify: true,
  drcOf(doc) {
    const t = doc.items.find(i => i.kind === "track" && i.net === "BUCK_SW");
    const v = {...fakeViolation, id: t.id};
    WaffleDRCWaivers.add(doc, v, {note: "Approved eval-kit exception"});
    return {violations: [v], total: 1};
  },
});
assert.equal(wReport.verification.drc.checked, true);
assert.equal(wReport.verification.drc.block_violations, 0, "waived violation excluded from active block_violations");
assert.equal(wReport.verification.drc.block_waived, 1, "waived violation counted in block_waived");

// 4. Verify autoplace and autorouter respect locked room, locked parts, and locked copper!
const beforeU4 = [u4.x, u4.y, u4.angle];
const beforeL2 = [l2.x, l2.y, l2.angle];
const lockedTrackIds = new Set(targetPcb.items.filter(i => i.kind === "track" && i.locked).map(i => i.id));
assert.equal(lockedTrackIds.size, 4);
const unlockedIds = WaffleAutorouter.unlockedRoutes(targetPcb, null);
for (const id of lockedTrackIds) assert.ok(!unlockedIds.includes(id), "autorouter will not rip up locked block track");

const placeRes = WaffleAutoplace.headless(
  {document_id: targetPcb.id, scope: "all", mode: "proposal", seed: 1, constraints: {rip_up: true}},
  {project: () => targetBind, mutable: () => targetBind, board: () => targetPcb, defsOf: p => new Map(p.library.map(d => [d.id, d])), touched: () => {}, page: items => ({items})},
);
assert.ok(placeRes.locked >= 3, "autoplace reports locked block parts");
assert.deepEqual([u4.x, u4.y, u4.angle], beforeU4, "U4 stayed locked in place during autoplace");
assert.deepEqual([l2.x, l2.y, l2.angle], beforeL2, "L2 stayed locked in place during autoplace");

// 5. Transplant Mode B: Instantiate new parts + Bottom side flip + schematic sub-sheet without collisions!
const targetNew = makeTwoLayerTargetBoard();
const reportNew = LT.transplant(targetNew, block, {
  at: [60, 40],
  rotation: 180,
  side: "Bottom",
  bind_existing: false,
  create_missing: true,
  net_map: {VIN: "+24V", PGND: "GND"},
  net_prefix: "BUCK2_",
  auto_map_layers: true,
  instantiate_schematic: true,
  verify: true,
});
A.validate(targetNew);
assert.equal(reportNew.counts.parts_bound, 0);
assert.equal(reportNew.counts.parts_created, 3);

// 10. Regression checks for reviewer findings: native rule bindings remap, slotted pad single-rotation, pinout swap detection, multi-selector rejection.
assert.throws(() => LT.extract(evalKit, {components: ["U1"], sheet: "Buck Power"}), /only one selector/i);
assert.throws(() => LT.extract(evalKit, {hasQuery: true, queryMatches: []}), /Query matched no PCB objects/i);
const slotPad = {kind: "pad", id: "sp1", x: 1, y: 0, w: 2, h: 1, angle: 0, slotAngle: 15, drill: 0.5, slotLength: 1.0, layer: "Multi", net: "PGND"};
const miniBlock = A.clone(block);
miniBlock.items.push(slotPad);
miniBlock.rules.rules.push({
  id: "r-native-bindings",
  name: "ShortenScopeRule",
  type: "clearance",
  enabled: true,
  priority: 1,
  min: 0.25,
  scope: {
    languageVersion: 1,
    source: 'object in net "BUCK_SW_LONG_NAME"',
    bindings: [{id: "b1", name: "BUCK_SW_LONG_NAME", span: [15, 34], target: {docId: "old-doc", itemId: "old-item"}}],
  },
  scope2: {languageVersion: 1, source: "object"},
});
const tReg = makeTwoLayerTargetBoard();
const rReg = LT.transplant(tReg, miniBlock, {
  at: [50, 40],
  rotation: 90,
  net_map: {BUCK_SW_LONG_NAME: "SW"},
  layer_map: {"Inner 1": "Bottom"},
  bind_existing: false,
  create_missing: true,
});
A.validate(tReg);
const placedSlot = tReg.documents.find(d => d.kind === "pcb").items.find(i => i.kind === "pad" && i.slotLength === 1.0);
assert.ok(placedSlot, "slotted pad transplanted");
assert.equal(placedSlot.angle, 90, "slotted pad angle rotated by 90 deg");
assert.equal(placedSlot.slotAngle, 15, "slotted pad slotAngle NOT double-rotated");
const importedShortRule = (tReg.rules?.list || []).find(r => /ShortenScopeRule/.test(r.name || ""));
assert.ok(importedShortRule, "native scoped rule imported cleanly after shrinking net literal");
assert.equal(importedShortRule.scope.bindings, undefined, "stale source-project bindings stripped");
assert.ok(importedShortRule.scope.source.includes('"SW"'), "native scope net literal remapped");

// Pinout swap check in compareFootprints
const sotA = {id: "da", footprint: {pads: [{number: "1", x: -1, y: -1, w: 0.6, h: 0.6}, {number: "2", x: 1, y: -1, w: 0.6, h: 0.6}, {number: "3", x: 0, y: 2, w: 0.6, h: 0.6}]}};
const sotSwapped = {id: "db", footprint: {pads: [{number: "1", x: -1, y: -1, w: 0.6, h: 0.6}, {number: "3", x: 1, y: -1, w: 0.6, h: 0.6}, {number: "2", x: 0, y: 2, w: 0.6, h: 0.6}]}};
const swapCmp = LT.compareFootprints(sotA, sotSwapped);
assert.equal(swapCmp.match, false, "swapped pinout detected");
assert.ok(swapCmp.reasons.includes("pinout_positions"), swapCmp.reasons);
assert.equal(reportNew.counts.schematic_parts, 3);
assert.equal(reportNew.counts.schematic_wires, 1);
assert.ok(reportNew.schematic && reportNew.schematic.document_id);
// All 3 created PCB parts should be on Bottom side and linked to the new schematic sheet's parts!
const newSheet = targetNew.documents.find(d => d.id === reportNew.schematic.document_id);
const newPcb = targetNew.documents.find(d => d.kind === "pcb");
const newSchParts = newSheet.items.filter(i => i.kind === "part");
assert.equal(newSchParts.length, 3);
for (const sp of newSchParts) {
  const bp = newPcb.items.find(i => i.kind === "part" && i.ref === sp.ref);
  assert.ok(bp, "matching PCB part created for " + sp.ref);
  assert.equal(bp.link, sp.link, "schematic and PCB part share link ID");
  assert.equal(bp.layer, "Bottom", "side=Bottom flipped component onto Bottom side");
}
// Unmapped net SW got isolated prefix BUCK2_SW on both PCB and schematic label
assert.equal(reportNew.untrusted_design_text.net_mapping.SW, "BUCK2_SW");
assert.ok(newSheet.items.some(i => i.kind === "netlabel" && i.text === "BUCK2_SW"), "schematic netlabel remapped");
assert.ok(newSheet.items.some(i => i.kind === "power" && i.net === "GND"), "schematic power port remapped");

// 11. The schematic sub-circuit follows the selected pins' wires on every sheet. U1 and R1 are on the first
// sheet, U2 (spelt u2, unlinked) on a second; C5 has no symbol. U1 pin 1 runs a 22 mm stub to a label, past
// the old 12.7 mm window; the unselected R9's stub sits inside that window and stays out. A rail drawn as wire
// joins R1 to the label RAIL; its tap to R9 leads nowhere the block keeps. The MCU sheet's R1 is linked to R7.
function makeSchematicBoard() {
  const p = A.project("SchBlock");
  const sheetA = p.documents.find(d => d.kind === "schematic");
  const sheetB = A.sheet("schematic", "MCU");
  p.documents.push(sheetB);
  const pcb = p.documents.find(d => d.kind === "pcb");
  pcb.outline = [[0, 0], [100, 0], [100, 80], [0, 80]];
  const ic = makeFootprint("IC_X", [{number: "1", x: -1.5, y: -1}, {number: "2", x: -1.5, y: 1}, {number: "3", x: 1.5, y: -1}, {number: "4", x: 1.5, y: 1}]);
  const two = makeFootprint("C0603", [{number: "1", x: -0.8, y: 0}, {number: "2", x: 0.8, y: 0}]);
  p.library.push(ic, two);
  const lU1 = A.id(), lR1 = A.id(), lR9 = A.id(), lR7 = A.id();
  sheetA.items.push(
    {id: A.id(), kind: "part", def: ic.id, ref: "U1", value: "IC", x: 50, y: 50, angle: 0, link: lU1},
    {id: A.id(), kind: "part", def: two.id, ref: "R1", value: "1k", x: 80, y: 50, angle: 0, link: lR1},
    {id: A.id(), kind: "part", def: two.id, ref: "R9", value: "1k", x: 50, y: 65, angle: 0, link: lR9},
    {id: A.id(), kind: "wire", points: [[57.62, 50], [72.38, 50]]},
    {id: A.id(), kind: "wire", points: [[42.38, 50], [20, 50]]},
    {id: A.id(), kind: "netlabel", text: "LONG", x: 20, y: 50, angle: 0},
    {id: A.id(), kind: "busentry", x: 30, y: 50},
    {id: A.id(), kind: "power", text: "GND", x: 42.38, y: 52.54, style: "gnd", direction: 3},
    {id: A.id(), kind: "noerc", x: 57.62, y: 52.54},
    {id: A.id(), kind: "wire", points: [[57.62, 65], [62, 65]]},
    {id: A.id(), kind: "netlabel", text: "R9NET", x: 62, y: 65, angle: 0},
    {id: A.id(), kind: "port", text: "MID", io: "bidirectional", x: 65, y: 50},
    {id: A.id(), kind: "wire", points: [[20, 80], [95, 80]]},
    {id: A.id(), kind: "wire", points: [[87.62, 50], [87.62, 80]]},
    {id: A.id(), kind: "wire", points: [[42.38, 65], [42.38, 80]]},
    {id: A.id(), kind: "netlabel", text: "RAIL", x: 95, y: 80, angle: 0},
  );
  sheetB.items.push(
    {id: A.id(), kind: "part", def: ic.id, ref: "u2", value: "MCU", x: 50, y: 50, angle: 0},
    {id: A.id(), kind: "wire", points: [[42.38, 50], [30, 50]]},
    {id: A.id(), kind: "netlabel", text: "LONG", x: 30, y: 50, angle: 0},
    {id: A.id(), kind: "power", text: "GND", x: 42.38, y: 52.54, style: "gnd", direction: 3},
    {id: A.id(), kind: "part", def: two.id, ref: "R1", value: "1k", x: 80, y: 50, angle: 0, link: lR7},
    {id: A.id(), kind: "wire", points: [[87.62, 50], [95, 50]]},
    {id: A.id(), kind: "netlabel", text: "DECOY", x: 95, y: 50, angle: 0},
  );
  pcb.items.push(
    {id: A.id(), kind: "part", def: ic.id, ref: "U1", value: "IC", x: 20, y: 20, angle: 0, link: lU1, pinNets: {"1": "LONG", "2": "MID", "3": "GND", "4": ""}},
    {id: A.id(), kind: "part", def: two.id, ref: "R1", value: "1k", x: 30, y: 20, angle: 0, link: lR1, pinNets: {"1": "MID", "2": "RAIL"}},
    {id: A.id(), kind: "part", def: ic.id, ref: "U2", value: "MCU", x: 40, y: 20, angle: 0, pinNets: {"1": "LONG", "2": "", "3": "GND", "4": ""}},
    {id: A.id(), kind: "part", def: two.id, ref: "C5", value: "1u", x: 50, y: 20, angle: 0, pinNets: {"1": "GND", "2": ""}},
    {id: A.id(), kind: "part", def: two.id, ref: "R9", value: "1k", x: 60, y: 40, angle: 0, link: lR9, pinNets: {"1": "RAIL", "2": "R9NET"}},
    {id: A.id(), kind: "part", def: two.id, ref: "R7", value: "1k", x: 70, y: 40, angle: 0, link: lR7, pinNets: {"1": "", "2": "DECOY"}},
  );
  A.validate(p);
  return p;
}
const schBoard = makeSchematicBoard();
const schBlock = LT.extract(schBoard, {components: ["U1", "R1", "U2", "C5"], include_schematic: true, name: "Controller"});
const schOf = kind => schBlock.schematic.items.filter(i => i.kind === kind);
assert.deepEqual(schOf("part").map(i => i._blockRef).sort(), ["R1", "U1", "U2"], "symbols on both sheets, u2 matched case-insensitively, R9 and R7's R1 left out");
assert.equal(schOf("wire").length, 5, "U1-R1 wire, U1's long stub, U2's stub, the rail and R1's tap; not R9's stub or tap");
assert.deepEqual(schOf("netlabel").map(i => i.text).sort(), ["LONG", "LONG", "RAIL"], "both ends of LONG and RAIL; not R9NET or DECOY");
assert.deepEqual(schOf("port").map(i => i.text), ["MID"]);
assert.equal(schOf("power").length, 2, "GND ports on U1 and U2 pins");
assert.equal(schOf("noerc").length, 1, "No ERC marker on U1 pin 4");
assert.equal(schOf("busentry").length, 0, "bus entries are not carried");
assert.deepEqual(schBlock.schematic.sourceSheets.map(s => s.name), [sheetNameOf(schBoard, 0), "MCU"]);
const [placedA, placedB] = schBlock.schematic.sourceSheets;
assert.ok(placedB.at[0] >= placedA.at[0] + placedA.size[0], "the second sheet's content sits beside the first");
const schSummary = LT.summarizeBlock(schBlock);
assert.deepEqual(schSummary.schematic, {parts_expected: 4, parts_found: 3, parts_missing: 1, wires_attached: 6, wires_captured: 5, sheets: 2, skipped: {busentry: 1}});
assert.deepEqual(schSummary.untrusted_design_text.schematic.missing, ["C5"]);
assert.deepEqual(schSummary.untrusted_design_text.schematic.sheets.map(s => s.parts), [["R1", "U1"], ["U2"]]);
assert.ok(schSummary.warnings.some(w => /1 of 4 selected parts/.test(w)), schSummary.warnings);
assert.ok(schSummary.warnings.some(w => /busentry/.test(w)), schSummary.warnings);
const schTarget = A.project("SchTarget");
schTarget.documents.find(d => d.kind === "pcb").outline = [[0, 0], [100, 0], [100, 80], [0, 80]];
const schReport = LT.transplant(schTarget, schBlock, {at: [50, 40], bind_existing: false, instantiate_schematic: true, verify: false});
A.validate(schTarget);
assert.equal(schReport.counts.schematic_parts, 3);
assert.deepEqual(schReport.untrusted_design_text.unlinked_parts, [schReport.untrusted_design_text.component_mapping.C5], "the created C5 has no symbol");
assert.ok(schReport.warnings.some(w => /no schematic symbol/.test(w)), schReport.warnings);
const targetSheet = schTarget.documents.find(d => d.id === schReport.schematic.document_id), mapped = schReport.untrusted_design_text.net_mapping;
assert.deepEqual(targetSheet.items.filter(i => i.kind === "port").map(i => i.text), [mapped.MID], "a port takes its net's new name, as the labels do");
assert.ok(targetSheet.items.filter(i => i.kind === "netlabel").every(i => i.text === mapped.LONG || i.text === mapped.RAIL));
function sheetNameOf(project, n) { return project.documents.filter(d => d.kind === "schematic")[n].name; }

// 12. Verification is ok only when its checks ran. With every net skipped, SI has nothing to check; DRC decides.
const verifyBlock = LT.extract(makeNetFilterBoard({"1": "A", "2": "B"}, "via-first"), {components: ["R1"]});
const verifyRun = drcOf => {
  const t = A.project("VerifyTarget");
  t.documents.find(d => d.kind === "pcb").outline = [[0, 0], [100, 0], [100, 80], [0, 80]];
  return LT.transplant(t, verifyBlock, {at: [50, 40], unmapped_nets: "skip", drcOf}).verification;
};
assert.equal(verifyRun(() => ({violations: [], total: 0})).ok, true, "clean DRC that ran");
const noDrc = verifyRun(() => null);
assert.equal(noDrc.drc.checked, false);
assert.equal(noDrc.ok, false, "a DRC that did not run is not a pass");
const thrown = verifyRun(() => { throw Error("engine gone"); });
assert.equal(thrown.ok, false);
assert.ok(thrown.warnings.some(w => /DRC/.test(w) && /engine gone/.test(w)), thrown.warnings);

// 13. A block is saved to the project without a transplant; replace overwrites the block of the same name.
const store = A.project("Store");
const first = LT.saveToProject(store, schBlock, false);
const second = LT.saveToProject(store, schBlock, false);
assert.deepEqual([first.name, second.name, first.replaced, second.replaced], ["Controller", "Controller (2)", false, false]);
const edited = A.clone(schBlock);
edited.items = edited.items.filter(i => i.kind === "part");
const third = LT.saveToProject(store, edited, true);
assert.deepEqual([third.id, third.name, third.replaced], [first.id, "Controller", true]);
assert.equal(store.layoutBlocks.length, 2);
assert.equal(store.layoutBlocks[0].items.length, edited.items.length, "the stored block is the new one");
WaffleBlocks.validate(store.layoutBlocks[0]);
const replacedByTransplant = LT.transplant(store, verifyBlock, {at: [50, 40], save_to_project_blocks: true, replace: true, verify: false});
assert.equal(replacedByTransplant.saved_block.replaced, false, "no block of that name yet");
assert.equal(LT.transplant(store, verifyBlock, {at: [50, 40], save_to_project_blocks: true, replace: true, verify: false}).saved_block.replaced, true);
assert.equal(store.layoutBlocks.length, 3);

// 14. A repeated sheet gives each selected channel part its own copy of the channel's symbol and circuitry.
{
  const p = A.project("Channels");
  const top = p.documents.find(d => d.kind === "schematic"), child = A.sheet("schematic", "Channel");
  p.documents.push(child);
  p.documents.find(d => d.kind === "pcb").outline = [[0, 0], [100, 0], [100, 80], [0, 80]];
  const two = makeFootprint("C0603", [{number: "1", x: -0.8, y: 0}, {number: "2", x: 0.8, y: 0}]);
  p.library.push(two);
  const symId = A.id(), lR5 = A.id();
  top.items.push({id: symId, kind: "sheetsymbol", x: 10, y: 10, w: 20, h: 10, name: "Repeat(CH,1,2)", sheet: child.id, entries: []});
  child.items.push(
    {id: A.id(), kind: "part", def: two.id, ref: "R5", value: "1k", x: 50, y: 50, angle: 0, link: lR5},
    {id: A.id(), kind: "wire", points: [[42.38, 50], [30, 50]]},
    {id: A.id(), kind: "netlabel", text: "CHNET", x: 30, y: 50, angle: 0},
  );
  for (const n of [1, 2]) {
    p.documents.find(d => d.kind === "pcb").items.push({id: A.id(), kind: "part", def: two.id, ref: "R5_CH" + n, value: "1k", x: 10 * n, y: 20, angle: 0,
      link: lR5 + "@" + top.id + "/" + symId + "#" + (n - 1), sourceLink: lR5, pinNets: {"1": "CHNET", "2": ""}});
  }
  A.validate(p);
  const b = LT.extract(p, {components: ["R5_CH1", "R5_CH2"], include_schematic: true});
  assert.deepEqual(b.schematic.items.filter(i => i.kind === "part").map(i => i._blockRef).sort(), ["R5_CH1", "R5_CH2"], "one symbol per channel part");
  assert.equal(b.schematic.items.filter(i => i.kind === "wire").length, 2);
  const t = A.project("ChannelTarget");
  const r = LT.transplant(t, b, {at: [50, 40], bind_existing: false, instantiate_schematic: true, verify: false});
  assert.deepEqual(r.untrusted_design_text.unlinked_parts, []);
}

// 15. Sheet-local labels of the same name on two sheets (flat scope) are two nets in the source and stay two
// in the block: each label takes its net's compiled name.
{
  const p = A.project("Local");
  const sheetA = p.documents.find(d => d.kind === "schematic"), sheetB = A.sheet("schematic", "Second");
  p.documents.push(sheetB);
  p.documents.find(d => d.kind === "pcb").outline = [[0, 0], [100, 0], [100, 80], [0, 80]];
  const two = makeFootprint("C0603", [{number: "1", x: -0.8, y: 0}, {number: "2", x: 0.8, y: 0}]);
  p.library.push(two);
  WaffleProjectRules.setNetScope(p, "flat");
  const links = [A.id(), A.id()];
  [sheetA, sheetB].forEach((sheet, k) => sheet.items.push(
    {id: A.id(), kind: "part", def: two.id, ref: "R" + (k + 1), value: "1k", x: 50, y: 50, angle: 0, link: links[k]},
    {id: A.id(), kind: "wire", points: [[42.38, 50], [30, 50]]},
    {id: A.id(), kind: "netlabel", text: "FB", x: 30, y: 50, angle: 0},
  ));
  for (const k of [0, 1]) p.documents.find(d => d.kind === "pcb").items.push({id: A.id(), kind: "part", def: two.id, ref: "R" + (k + 1), value: "1k",
    x: 10 + 10 * k, y: 20, angle: 0, link: links[k], pinNets: {"1": k ? "FB_Second" : "FB", "2": ""}});
  A.validate(p);
  const b = LT.extract(p, {components: ["R1", "R2"], include_schematic: true});
  assert.deepEqual(b.schematic.items.filter(i => i.kind === "netlabel").map(i => i.text).sort(), ["FB", "FB_Second"], "two local FB nets stay two");
}

// 16. A check that applies and could not run fails ok; a check whose result was not needed does not.
{
  const ipc = globalThis.WaffleIPC2152;
  delete globalThis.WaffleIPC2152;
  try {
    const t = A.project("NoIPC");
    t.documents.find(d => d.kind === "pcb").outline = [[0, 0], [100, 0], [100, 80], [0, 80]];
    const v = LT.transplant(t, verifyBlock, {at: [50, 40], unmapped_nets: "skip", currents: {A: 1}, drcOf: () => ({violations: [], total: 0})}).verification;
    assert.equal(v.ok, false, "requested current check that could not run");
    assert.ok(v.warnings.some(w => /IPC-2152/.test(w)), v.warnings);
  } finally { globalThis.WaffleIPC2152 = ipc; }
  const plan = globalThis.WaffleImpedancePlan;
  globalThis.WaffleImpedancePlan = {...plan, plan() { throw Error("planner down"); }};
  try {
    const v = LT.transplant(makeTwoLayerTargetBoard(), block, {at: [45, 35], component_map: {U1: "U4", L1: "L2", C1: "C10"}, layer_map: {"Inner 1": "Bottom"},
      drcOf: () => ({violations: [], total: 0})}).verification;
    assert.ok(v.impedance.items.every(x => x.actual_z_ohm != null), "the measured impedance decides every row");
    assert.ok(!v.warnings.some(w => /Impedance/.test(w)), v.warnings);
  } finally { globalThis.WaffleImpedancePlan = plan; }
}

// 17. Saving names blocks as the saved_block lookup finds them: replace matches the name in any case.
{
  const s = A.project("Case");
  const a = LT.saveToProject(s, verifyBlock, false);
  const renamed = {...A.clone(verifyBlock), name: verifyBlock.name.toUpperCase()};
  const r = LT.saveToProject(s, renamed, true);
  assert.deepEqual([r.replaced, r.id, s.layoutBlocks.length], [true, a.id, 1]);
  assert.equal(WaffleBlocks.find(s, verifyBlock.name.toLowerCase()).id, a.id);
  assert.equal(WaffleBlocks.store(s, A.clone(s.layoutBlocks[0]), true), true, "store says it replaced");
}

// 18. A selected pin whose wires reach only objects a block cannot carry keeps its stub and its net's compiled
// name on a label, and the summary names those objects. U1 pin 1 runs to a bus entry, pin 3 to the sheet entry
// D0. U1 pin 2 meets R1 at a T whose third branch runs to the unselected R9: that branch leads nowhere the block
// keeps. A power port that touches nothing sits beside U1 and stays out.
{
  const p = A.project("Stops");
  const top = p.documents.find(d => d.kind === "schematic"), child = A.sheet("schematic", "Bus");
  p.documents.push(child);
  p.documents.find(d => d.kind === "pcb").outline = [[0, 0], [100, 0], [100, 80], [0, 80]];
  const ic = makeFootprint("IC_X", [{number: "1", x: -1.5, y: -1}, {number: "2", x: -1.5, y: 1}, {number: "3", x: 1.5, y: -1}, {number: "4", x: 1.5, y: 1}]);
  const two = makeFootprint("C0603", [{number: "1", x: -0.8, y: 0}, {number: "2", x: 0.8, y: 0}]);
  p.library.push(ic, two);
  const lU1 = A.id(), lR1 = A.id(), lR9 = A.id();
  child.items.push({id: A.id(), kind: "port", text: "D0", io: "bidirectional", x: 10, y: 10});
  top.items.push(
    {id: A.id(), kind: "part", def: ic.id, ref: "U1", value: "IC", x: 50, y: 50, angle: 0, link: lU1},
    {id: A.id(), kind: "part", def: two.id, ref: "R1", value: "1k", x: 80, y: 50, angle: 0, link: lR1},
    {id: A.id(), kind: "part", def: two.id, ref: "R9", value: "1k", x: 80, y: 70, angle: 0, link: lR9},
    {id: A.id(), kind: "wire", points: [[42.38, 50], [30, 50]]},
    {id: A.id(), kind: "busentry", x: 30, y: 50},
    {id: A.id(), kind: "bus", points: [[32.54, 47.46], [32.54, 30]]},
    {id: A.id(), kind: "sheetsymbol", x: 0, y: 40, w: 15, h: 20, name: "Bus", sheet: child.id, entries: [{id: A.id(), name: "D0", side: "right", offset: 12.54, io: "bidirectional"}]},
    {id: A.id(), kind: "wire", points: [[42.38, 52.54], [15, 52.54]]},
    {id: A.id(), kind: "wire", points: [[57.62, 50], [65, 50]]},
    {id: A.id(), kind: "wire", points: [[65, 50], [72.38, 50]]},
    {id: A.id(), kind: "wire", points: [[65, 50], [65, 70], [72.38, 70]]},
    {id: A.id(), kind: "junction", x: 65, y: 50},
    {id: A.id(), kind: "power", text: "GND", x: 50, y: 58, style: "gnd", direction: 3},
  );
  const names = WaffleHierarchy.compile(p, {defs: new Map(p.library.map(d => [d.id, d]))}).byDoc.get(top.id).byPin;
  const u1 = top.items[0], pinNet = n => names.get(u1.id + "/" + n);
  assert.equal(pinNet(3), "D0");
  p.documents.find(d => d.kind === "pcb").items.push(
    {id: A.id(), kind: "part", def: ic.id, ref: "U1", value: "IC", x: 20, y: 20, angle: 0, link: lU1, pinNets: {"1": pinNet(1), "2": pinNet(2), "3": "D0", "4": ""}},
    {id: A.id(), kind: "part", def: two.id, ref: "R1", value: "1k", x: 30, y: 20, angle: 0, link: lR1, pinNets: {"1": pinNet(2), "2": ""}},
    {id: A.id(), kind: "part", def: two.id, ref: "R9", value: "1k", x: 40, y: 20, angle: 0, link: lR9, pinNets: {"1": pinNet(2), "2": ""}},
  );
  A.validate(p);
  const b = LT.extract(p, {components: ["U1", "R1"], include_schematic: true});
  const of = kind => b.schematic.items.filter(i => i.kind === kind);
  assert.equal(of("wire").length, 4, "both stubs, U1 to the T and the T to R1; not the branch to R9");
  assert.deepEqual(of("netlabel").map(i => i.text).sort(), [pinNet(1), "D0"].sort(), "each stub ends in a label with its net's compiled name");
  const stubEnd = of("wire").find(w => w.points.some(q => of("netlabel").some(l => l.text === "D0" && A.pointKey(q) === A.pointKey([l.x, l.y]))));
  assert.ok(stubEnd, "the D0 label sits on its stub");
  assert.equal(of("power").length, 0, "a floating power port beside U1 stays out");
  assert.deepEqual([of("busentry").length, of("sheetsymbol").length, of("bus").length], [0, 0, 0]);
  const s = LT.summarizeBlock(b);
  assert.deepEqual(s.schematic.skipped, {busentry: 1, sheetsymbol: 1});
  assert.ok(s.warnings.some(w => /1 busentry, 1 sheetsymbol/.test(w)), s.warnings);
  const t = A.project("StopsTarget");
  t.documents.find(d => d.kind === "pcb").outline = [[0, 0], [100, 0], [100, 80], [0, 80]];
  const r = LT.transplant(t, b, {at: [50, 40], bind_existing: false, instantiate_schematic: true, verify: false});
  A.validate(t);
  const placed = t.documents.find(d => d.id === r.schematic.document_id);
  assert.ok(placed.items.some(i => i.kind === "netlabel" && i.text === r.untrusted_design_text.net_mapping.D0), "the label follows the net's new name");
}

// 12. A created part on the other side is the source's part put through the placement: its own X mirror, mask cover and
// testpoint marks included, on a mirrored definition linked to the library's, so a later flip goes back to that one.
{
  const board = (name, items) => {
    const p = A.project(name, [{id: "d", name: "d", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "F", shapes: [], pads: [
      {number: "1", x: 1, y: .5, w: 1, h: .5, angle: 30, shape: "rect", layer: "Top"}, {number: "2", x: -2, y: 0, w: 1, h: 1, drill: .5, shape: "round", layer: "Multi", tent: {top: true}}]}}]);
    const d = p.documents.find(x => x.kind === "pcb");
    Object.assign(d, {outline: [[0, 0], [60, 0], [60, 60], [0, 60]], stackup: WaffleStackup.preset(4), items});
    return {p, d, pads: i => {
      const placed = A.placedFootprint(new Map(p.library.map(x => [x.id, x])), i, d);
      return placed.pads.map(q => ({number: q.number, at: A.world([q.x, q.y], i), layer: q.layer, tent: q.tent}));
    }};
  };
  for (const mirror of [false, true]) {
    const a = board("From", [{id: "x", kind: "part", def: "d", ref: "U1", value: "", x: 20, y: 20, angle: 15, pinNets: {}, padFabTestpoints: {1: "Top"}, ...(mirror && {mirror: true})}]), b = board("To", []);
    b.p.library = [];
    LT.transplant(b.p, LT.extract(a.p, {document_id: a.d.id, region: [0, 0, 60, 60], include_rules: false}), {document_id: b.d.id, side: "Bottom", rotation: 30, at: [30, 30], repour: false, import_rules: false, verify: false, lock: false});
    const part = b.d.items.find(i => i.kind === "part"), T = A.boardTransform([20, 20], [part.x, part.y], 30, true, 2), def = b.p.library.find(x => x.id === part.def);
    const got = b.pads(part), want = a.pads(a.d.items[0]).map(q => ({...q, at: T.at(q.at), layer: T.layer(q.layer), tent: q.tent && {bottom: true}})), rest = ({at, ...q}) => q;
    assert.deepEqual(got.map(rest), want.map(rest), "own mirror: " + mirror);
    for (const [k, q] of got.entries()) assert.ok(Math.hypot(q.at[0] - want[k].at[0], q.at[1] - want[k].at[1]) < 1e-3, "own mirror: " + mirror + ", pad " + q.number + " at " + q.at);
    assert.equal(part.layer, "Bottom"); assert.deepEqual(part.padFabTestpoints, {1: "Bottom"});
    assert.ok(def.mirrorOf && def.mirrorSig, "linked to the library's definition");
    WaffleBoardEdit.flip(b.d, b.p, [part.id]); assert.equal(part.def, def.mirrorOf);
  }
  // Onto a part the board has: of an imported board, whose bottom footprint is turned over top to bottom, or of this one.
  for (const from of ["flipped", "imported"]) for (const to of ["flipped", "imported"]) for (const side of ["Top", "Bottom"]) {
    const make = (name, how) => {
      const b = board(name, [{id: "x" + name, kind: "part", def: "d", ref: "U1", value: "", x: 20, y: 20, angle: 15, pinNets: {}}]), i = b.d.items[0], d = b.p.library[0], f = A.pcbMirror.footprint(d.footprint);
      if (how === "flipped") WaffleBoardEdit.flip(b.d, b.p, [i.id]);
      else { d.footprint = {...f, pads: f.pads.map(q => ({...q, x: 0 - q.x, y: 0 - q.y, angle: ((q.angle || 0) + 180) % 360}))}; Object.assign(i, {layer: "Bottom", angle: 140}); }
      return b;
    };
    const a = make("A", from), b = make("B", to), was = a.pads(a.d.items[0]);
    LT.transplant(b.p, LT.extract(a.p, {document_id: a.d.id, region: [0, 0, 60, 60], include_rules: false}), {document_id: b.d.id, component_map: {U1: "U1"}, side, rotation: 30, at: [30, 30], repour: false, import_rules: false, verify: false, lock: false});
    const part = b.d.items.find(i => i.kind === "part"), T = A.boardTransform([20, 20], [part.x, part.y], 30, side === "Bottom", 2);
    for (const [k, q] of b.pads(part).entries()) { const want = T.at(was[k].at); assert.ok(Math.hypot(q.at[0] - want[0], q.at[1] - want[1]) < 1e-3, from + " onto " + to + ", " + side + ": pad " + q.number + " at " + q.at + " for " + want); }
  }
}

console.log("PASS layout-transplant: extract, ECO bind, instantiate+schematic, rotation/flip, 4L->2L mapping, repour, impedance/IPC-2152/DRC verification, and autoplace/autoroute lock protection");
