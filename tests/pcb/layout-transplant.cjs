"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const mod of [
  "uuid-v7", "base64", "pour-marker", "model", "edit-summary", "geometry", "resolved-geometry-curves", "stackup-materials",
  "pcb-appearance", "pcb-pours", "pcb-draw", "pcb-edit", "placement", "rooms",
  "stackup", "impedance", "impedance-plan", "spatial", "net-intent", "signals",
  "component-classes", "design-query-record", "calculation-intent", "design-query-parser",
  "board-shape-core", "board-shape", "design-query-geometry", "note-fields",
  "calculation-records", "calculation-core", "query-fields", "design-query-context",
  "design-query-index", "design-query", "query-exchange", "altium-records", "altium-rules",
  "land-contours", "rules", "project-rules", "rule-scope-demand", "viastack",
  "dfa", "polygon-pour", "net-ties", "connectivity", "electrical-material",
  "pdn", "ipc2152", "si", "stroke-font", "vectorize", "pcb-text-rich", "pcb-text",
  "designator-place", "mask-openings", "drc", "waivers", "drc-waivers", "blocks", "autoplace", "router", "fanout", "autorouter",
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
    {id: A.id(), kind: "power", net: "PGND", x: 40, y: 50, style: "gnd", direction: 3},
  );

  // PCB components: U1 at (20, 20), L1 at (28, 20), C1 at (14, 20), plus an unrelated J1 at (70, 50)
  const u1Id = A.id(), swTrackId = A.id();
  pcb.items.push(
    {id: u1Id, kind: "part", def: icDef.id, ref: "U1", value: "LM53603", x: 20, y: 20, angle: 0, link: linkU1, unionId: "union:eval-buck", pinNets: {"1": "VIN", "2": "PGND", "3": "SW", "4": "RF_CLK"}},
    {id: A.id(), kind: "part", def: lDef.id, ref: "L1", value: "4.7uH", x: 28, y: 20, angle: 0, link: linkL1, unionId: "union:eval-buck", pinNets: {"1": "SW", "2": "VOUT"}},
    {id: A.id(), kind: "part", def: cDef.id, ref: "C1", value: "22uF", x: 14, y: 20, angle: 0, link: linkC1, pinNets: {"1": "VIN", "2": "PGND"}},
    {id: A.id(), kind: "part", def: cDef.id, ref: "J1", value: "UNRELATED", x: 70, y: 50, angle: 0, pinNets: {"1": "OTHER1", "2": "OTHER2"}},
  );

  // Critical switching copper, RF 50-ohm trace, circular arc, thermal/stitching vias, teardrop, local pour on Inner 1 + keepout
  const arcSpec = {kind: "arc", c: [24, 23], r: 2, start: 180, end: 90, ccw: false};
  pcb.items.push(
    {id: swTrackId, kind: "track", layer: "Top", net: "SW", width: 0.6, points: [[21.5, 19], [26.5, 20]]},
    {id: A.id(), kind: "track", layer: "Top", net: "VIN", width: 0.3, points: [[13.2, 20], [18.5, 19]]},
    {id: A.id(), kind: "track", layer: "Top", net: "RF_CLK", width: 0.21, points: [[21.5, 21], [27, 21]]},
    {id: A.id(), kind: "track", layer: "Top", net: "SW", width: 0.4, arc: arcSpec, points: A.arcProjection(arcSpec, 15)},
    // Blind stitching via (Top -> Inner 1) + through thermal via in a shared via fence group
    {id: A.id(), kind: "via", net: "PGND", x: 20, y: 22, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Inner 1", groupId: "fence:eval-pgnd"},
    {id: A.id(), kind: "via", net: "PGND", x: 18, y: 22, diameter: 0.6, drill: 0.3, groupId: "fence:eval-pgnd"},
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
assert.equal(block.rules.rules.length, 2, "component-scoped and query-scoped rules extracted");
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

console.log("PASS layout-transplant: extract, ECO bind, instantiate+schematic, rotation/flip, 4L->2L mapping, repour, impedance/IPC-2152/DRC verification, and autoplace/autoroute lock protection");
