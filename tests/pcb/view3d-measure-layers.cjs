"use strict";
// 3D measurement snapping, inner copper layers, and plated barrels (view3d-measure-layers.js).
const assert = require("node:assert/strict");
for (const m of [
  "model", "parts", "pcb-appearance", "canvas", "pcb-pours", "stackup", "viastack",
  "board-shape", "rigid-flex", "zip", "bom", "variants", "fab-outputs",
  "step-export", "step-import", "undo-store", "nav-common", "view3d", "view3d-measure-layers"
]) {
  require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
}
require("../support/3d-geometry.cjs");

const A = Waffle, S = WaffleSTEP, V = Waffle3D, M = V.math, ML = WaffleView3DMeasureLayers;
const ST = WaffleStackup, P = WafflePCBPours;
const near = (a, b, e = 1e-4, msg = "") => assert.ok(Math.abs(a - b) <= e, `${msg} (${a} vs ${b}, tol ${e})`);
const vnear = (a, b, e = 1e-4, msg = "") => a.forEach((v, i) => near(v, b[i], e, `${msg}[${i}]`));

function meshBounds(part) {
  const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i < part.positions.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = part.positions[i + k];
      if (v < b[k]) b[k] = v;
      if (v > b[k + 3]) b[k + 3] = v;
    }
  }
  return b;
}

function make4LayerProject() {
  const proj = A.project("FourLayer3D");
  const doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  doc.stackup = ST.preset("4");

  // Component with SMD pads, circular PTH pad, plated slot pad, and NPTH mounting hole.
  const connDef = {
    id: "def-conn",
    name: "CONN-TEST",
    prefix: "J",
    footprint: {
      name: "CONN-TEST",
      height: 3.0,
      shapes: [
        {kind: "path", layer: "Mechanical 13", closed: true, points: [[-4, -2], [4, -2], [4, 2], [-4, 2]]}
      ],
      pads: [
        {number: "1", x: -2, y: 0, w: 1.8, h: 1.8, drill: 1.0, shape: "round", layer: "Multi", plated: true},
        {number: "2", x: 2, y: 0, w: 2.8, h: 1.6, drill: 0.8, slotLength: 2.0, slotAngle: 0, shape: "oval", layer: "Multi", plated: true},
        {number: "MH", x: 0, y: 1.5, w: 1.2, h: 1.2, drill: 1.2, shape: "round", layer: "Multi", plated: false}
      ]
    }
  };
  const smdDef = {
    id: "def-r0603",
    name: "R0603",
    prefix: "R",
    footprint: {
      name: "R0603",
      height: 0.5,
      shapes: [
        {kind: "path", layer: "Mechanical 13", closed: true, points: [[-0.8, -0.4], [0.8, -0.4], [0.8, 0.4], [-0.8, 0.4]]}
      ],
      pads: [
        {number: "1", x: -0.75, y: 0, w: 0.7, h: 0.8, shape: "rect"},
        {number: "2", x: 0.75, y: 0, w: 0.7, h: 0.8, shape: "rect"}
      ]
    }
  };
  proj.library.push(connDef, smdDef);

  doc.items.push(
    {id: "j1", kind: "part", def: "def-conn", ref: "J1", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "VCC", "2": "GND"}},
    {id: "r1", kind: "part", def: "def-r0603", ref: "R1", x: 25, y: 10, angle: 0, layer: "Top", pinNets: {"1": "SIG", "2": "GND"}},
    {id: "r2", kind: "part", def: "def-r0603", ref: "R2", x: 25, y: 20, angle: 0, layer: "Bottom", pinNets: {"1": "SIG2", "2": "GND"}},
    // Through-hole via
    {id: "v-thru", kind: "via", x: 18, y: 10, diameter: 0.8, drill: 0.4, layer: "Multi", net: "SIG"},
    // Blind via Top -> Inner 1
    {id: "v-blind", kind: "via", x: 20, y: 14, diameter: 0.6, drill: 0.25, fromLayer: "Top", toLayer: "Inner 1", layer: "Multi", net: "SIG"},
    // Buried via Inner 1 -> Inner 2
    {id: "v-buried", kind: "via", x: 22, y: 14, diameter: 0.6, drill: 0.25, fromLayer: "Inner 1", toLayer: "Inner 2", layer: "Multi", net: "GND"},
    // Backdrilled via from bottom, stop at Inner 1
    {id: "v-bd-bot", kind: "via", x: 28, y: 15, diameter: 0.9, drill: 0.35, layer: "Multi", net: "HS",
      backdrill: {from: "bottom", toLayer: "Inner 1", stubMax: 0.15, diameter: 0.65}},
    // Backdrilled via from top, stop at Inner 2
    {id: "v-bd-top", kind: "via", x: 31, y: 15, diameter: 0.9, drill: 0.35, layer: "Multi", net: "HS2",
      backdrill: {from: "top", toLayer: "Inner 2", stubMax: 0.12, diameter: 0.65}},
    // NPTH free mounting holes (3 flavors of NPTH)
    {id: "npth-flag", kind: "pad", x: 4, y: 4, w: 3.2, h: 3.2, drill: 2.0, plated: false, layer: "Multi"},
    {id: "npth-mech", kind: "pad", x: 36, y: 4, w: 3.2, h: 3.2, drill: 2.0, layer: "Mechanical"},
    {id: "npth-hole", kind: "hole", x: 4, y: 26, drill: 2.2},
    // Inner 1 straight track & circular arc track
    {id: "t-in1", kind: "track", layer: "Inner 1", width: 0.3, net: "SIG", points: [[5, 18], [15, 18], [15, 22]]},
    {id: "a-in1", kind: "graphic", shape: "arc", layer: "Inner 1", width: 0.25, c: [12, 22], r: 3, start: 0, end: 90, ccw: true},
    // Inner 2 track
    {id: "t-in2", kind: "track", layer: "Inner 2", width: 0.35, net: "PWR", points: [[5, 25], [30, 25]]},
    // Inner 1 standalone pad
    {id: "p-in1", kind: "pad", x: 34, y: 22, w: 1.2, h: 1.2, layer: "Inner 1", shape: "rect"}
  );

  // Inner 2 poured plane region
  doc.pcbDrawing = {
    pours: [
      P.region([[[2, 2], [38, 2], [38, 28], [2, 28]]], "Inner 2", "PWR")
    ]
  };
  return {proj, doc, defs: new Map(proj.library.map(d => [d.id, d]))};
}

// ===========================================================================
// 1. Stackup Z-elevation calculations (2L, 4L, 6L custom, and even fallback)
// ===========================================================================
{
  // 2-layer board
  const p2 = A.project("TwoLayer"), d2 = p2.documents.find(d => d.kind === "pcb");
  d2.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  d2.stackup = ST.preset("2");
  const e2 = ML.computeLayerElevations(d2);
  assert.deepEqual(e2.ordered.map(l => l.key), ["Top", "Bottom"]);
  assert.deepEqual(e2.innerKeys, []);
  near(e2.copper.get("Bottom").z1, 0, 1e-6, "2L Bottom copper top touches z=0");
  assert.ok(e2.copper.get("Bottom").z0 < 0, "2L Bottom copper extends below z=0");
  near(e2.copper.get("Top").z0, e2.substrate[1], 1e-6, "2L Top copper sits on substrate top");
  assert.ok(e2.thickness > 1.0 && e2.thickness < 2.0, "2L substrate thickness ~1.5 mm");

  // 4-layer preset board
  const {doc: d4} = make4LayerProject();
  const e4 = ML.computeLayerElevations(d4);
  assert.deepEqual(e4.ordered.map(l => l.key), ["Top", "Inner 1", "Inner 2", "Bottom"]);
  assert.deepEqual(e4.innerKeys, ["Inner 1", "Inner 2"]);
  const top = e4.copper.get("Top"), in1 = e4.copper.get("Inner 1"), in2 = e4.copper.get("Inner 2"), bot = e4.copper.get("Bottom");
  assert.ok(bot.z1 <= 0 && in2.z0 > 0 && in2.z1 < in1.z0 && in1.z1 < top.z0, "strictly monotonic Z order Bottom < Inner 2 < Inner 1 < Top");
  assert.equal(in1.type, "Plane");
  assert.equal(in2.type, "Plane");

  // 6-layer board with custom dielectric and copper thicknesses
  const p6 = A.project("SixLayerCustom"), d6 = p6.documents.find(d => d.kind === "pcb");
  d6.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  d6.stackup = ST.normalize({
    version: 1,
    layers: [
      {type: "Solder Mask", name: "Top Mask", material: "Solder Resist", thickness: 0.015},
      {type: "Signal", name: "Top", material: "Copper", thickness: 0.070},
      {type: "Dielectric", name: "PP1", material: "FR-4", dielectric: "Prepreg", thickness: 0.15},
      {type: "Plane", name: "GND", material: "Copper", thickness: 0.035},
      {type: "Dielectric", name: "Core1", material: "FR-4", dielectric: "Core", thickness: 0.50},
      {type: "Signal", name: "Sig1", material: "Copper", thickness: 0.018},
      {type: "Dielectric", name: "PP2", material: "FR-4", dielectric: "Prepreg", thickness: 0.20},
      {type: "Signal", name: "Sig2", material: "Copper", thickness: 0.018},
      {type: "Dielectric", name: "Core2", material: "FR-4", dielectric: "Core", thickness: 0.50},
      {type: "Plane", name: "PWR", material: "Copper", thickness: 0.035},
      {type: "Dielectric", name: "PP3", material: "FR-4", dielectric: "Prepreg", thickness: 0.15},
      {type: "Signal", name: "Bottom", material: "Copper", thickness: 0.070},
      {type: "Solder Mask", name: "Bottom Mask", material: "Solder Resist", thickness: 0.015}
    ],
    drillPairs: []
  });
  const e6 = ML.computeLayerElevations(d6);
  assert.deepEqual(e6.innerKeys, ["Inner 1", "Inner 2", "Inner 3", "Inner 4"]);
  // Hand-calculated from bottom of PP3 (z=0):
  // PP3: [0, 0.15], Inner 4 (PWR): [0.15, 0.185], Core2: [0.185, 0.685],
  // Inner 3 (Sig2): [0.685, 0.703], PP2: [0.703, 0.903], Inner 2 (Sig1): [0.903, 0.921],
  // Core1: [0.921, 1.421], Inner 1 (GND): [1.421, 1.456], PP1: [1.456, 1.606],
  // Top: [1.606, 1.676], Bottom: [-0.070, 0]
  near(e6.substrate[1], 1.606, 1e-5, "6L custom substrate thickness");
  near(e6.copper.get("Bottom").z0, -0.070, 1e-5, "6L Bottom z0");
  near(e6.copper.get("Inner 4").z0, 0.150, 1e-5, "6L Inner 4 z0");
  near(e6.copper.get("Inner 4").z1, 0.185, 1e-5, "6L Inner 4 z1");
  near(e6.copper.get("Inner 3").z0, 0.685, 1e-5, "6L Inner 3 z0");
  near(e6.copper.get("Inner 2").z0, 0.903, 1e-5, "6L Inner 2 z0");
  near(e6.copper.get("Inner 1").z0, 1.421, 1e-5, "6L Inner 1 z0");
  near(e6.copper.get("Top").z0, 1.606, 1e-5, "6L Top z0");
  near(e6.copper.get("Top").z1, 1.676, 1e-5, "6L Top z1");

  // Evenly distributed fallback when explicit stackup thicknesses are absent
  const eFallback = ML.computeLayerElevations(
    {kind: "pcb", items: [{kind: "track", layer: "Inner 2", points: [[0, 0], [5, 0]]}]},
    null,
    {forceEvenDistribution: true, boardThickness: 2.4, copperThickness: 0.04}
  );
  assert.equal(eFallback.derived, true);
  assert.deepEqual(eFallback.ordered.map(l => l.key), ["Top", "Inner 1", "Inner 2", "Bottom"]);
  near(eFallback.copper.get("Inner 1").zMid, 1.6, 1e-5, "4L even fallback Inner 1 at 2/3 thickness");
  near(eFallback.copper.get("Inner 2").zMid, 0.8, 1e-5, "4L even fallback Inner 2 at 1/3 thickness");
  near(eFallback.copper.get("Top").z0, 2.4, 1e-5, "4L even fallback Top sits at boardThickness");
  near(eFallback.copper.get("Bottom").z1, 0, 1e-5, "4L even fallback Bottom touches z=0");
}

// ===========================================================================
// 2. Inner-layer copper geometry generation (tracks, arcs, pads, pours/planes)
// ===========================================================================
{
  const {proj, doc, defs} = make4LayerProject();
  const elev = ML.computeLayerElevations(doc, defs);

  // Path A: Direct document fallback (no geometryView)
  const direct = ML.buildInnerCopperMeshes(proj, doc, {defs, elevations: elev});
  assert.equal(direct.parts.length, 2, "builds meshes for Inner 1 and Inner 2");
  const m1 = direct.parts.find(p => p.layerKey === "Inner 1");
  const m2 = direct.parts.find(p => p.layerKey === "Inner 2");
  assert.ok(m1 && m2, "both Inner 1 and Inner 2 meshes present");
  assert.equal(m1.kind, "inner-copper");
  assert.ok(m1.stats.tracks >= 2 && m1.stats.arcs >= 1 && m1.stats.pads >= 1, "Inner 1 includes tracks, arcs, pads");
  assert.ok(m2.stats.pours >= 1 && m2.stats.tracks >= 1, "Inner 2 includes pour/plane and tracks");

  // Verify every inner-layer vertex sits strictly at its exact stackup Z range and has both +Z and -Z caps
  for (const [mesh, key] of [[m1, "Inner 1"], [m2, "Inner 2"]]) {
    const e = elev.copper.get(key), b = meshBounds(mesh);
    near(b[2], e.z0, 1e-5, key + " min Z matches stackup z0");
    near(b[5], e.z1, 1e-5, key + " max Z matches stackup z1");
    let up = 0, down = 0;
    for (let i = 2; i < mesh.normals.length; i += 3) {
      if (mesh.normals[i] > 0.5) up++;
      if (mesh.normals[i] < -0.5) down++;
    }
    assert.ok(up > 0 && down > 0, key + " has both top (+Z) and bottom (-Z) caps for translucent viewing");
  }

  // Hidden inner layer filtering
  const filtered = ML.buildInnerCopperMeshes(proj, doc, {defs, elevations: elev, hiddenLayers: ["Inner 2"]});
  assert.deepEqual(filtered.parts.map(p => p.layerKey), ["Inner 1"], "hiddenLayers omits Inner 2");

  // Path B: Resolved geometry view (exact integration path used by Waffle3D)
  const gView = WaffleResolvedGeometry.read({
    kind: "snapshot", project: proj, root: doc,
    revision: {kind: "snapshot", projectId: proj.id, rootId: doc.id, generation: "inner-test"}
  });
  const resolved = ML.buildInnerCopperMeshes(proj, doc, {defs, geometryView: gView});
  assert.equal(resolved.parts.length, 2, "resolved geometry builds Inner 1 and Inner 2");
  for (const part of resolved.parts) {
    const e = resolved.elevations.copper.get(part.layerKey), b = meshBounds(part);
    near(b[2], e.z0, 1e-5, "resolved " + part.layerKey + " z0");
    near(b[5], e.z1, 1e-5, "resolved " + part.layerKey + " z1");
    assert.ok(part.indices.length > 0 && part.positions.length > 0);
  }
}

// ===========================================================================
// 3. Plated barrel mesh generation (through, blind, buried, backdrill, PTH, slot, NPTH)
// ===========================================================================
{
  const {proj, doc, defs} = make4LayerProject();
  const elev = ML.computeLayerElevations(doc, defs);
  const top = elev.copper.get("Top"), in1 = elev.copper.get("Inner 1"), in2 = elev.copper.get("Inner 2"), bot = elev.copper.get("Bottom");

  const res = ML.buildPlatedBarrelMeshes(proj, doc, {defs, elevations: elev, includeInnerAnnularRings: true});
  const barrelPart = res.parts.find(p => p.kind === "barrel");
  const backdrillPart = res.parts.find(p => p.kind === "backdrill-bore");
  assert.ok(barrelPart && barrelPart.indices.length > 0, "emits plated barrel mesh");
  assert.ok(backdrillPart && backdrillPart.indices.length > 0, "emits backdrill unplated clearance bore mesh");

  const byId = new Map(res.features.barrels.map(b => [b.id, b]));
  // Through via: Top.z1 down to Bottom.z0
  const vThru = byId.get("v-thru");
  assert.equal(vThru.kind, "via");
  near(vThru.z0, bot.z0, 1e-5, "through via z0 = Bottom.z0");
  near(vThru.z1, top.z1, 1e-5, "through via z1 = Top.z1");
  assert.ok(vThru.rInner < vThru.drill / 2 && vThru.rOuter > vThru.drill / 2, "hollow cylinder with wall around drill");

  // Blind via: Top -> Inner 1
  const vBlind = byId.get("v-blind");
  assert.equal(vBlind.kind, "blind-via");
  near(vBlind.z0, in1.z0, 1e-5, "blind via stops at Inner 1 z0");
  near(vBlind.z1, top.z1, 1e-5, "blind via starts at Top z1");
  assert.ok(vBlind.z0 > bot.z1, "blind via does not reach Bottom");

  // Buried via: Inner 1 -> Inner 2
  const vBuried = byId.get("v-buried");
  assert.equal(vBuried.kind, "buried-via");
  near(vBuried.z0, in2.z0, 1e-5, "buried via z0 = Inner 2 z0");
  near(vBuried.z1, in1.z1, 1e-5, "buried via z1 = Inner 1 z1");
  assert.ok(vBuried.z0 > 0 && vBuried.z1 < elev.substrate[1], "buried via stays strictly inside substrate");

  // Backdrilled via from bottom (stop at Inner 1, stubMax 0.15)
  const vBdBot = byId.get("v-bd-bot");
  const bdBot = res.features.backdrills.find(b => b.viaId === "v-bd-bot");
  assert.equal(vBdBot.backdrilled, true);
  near(vBdBot.z1, top.z1, 1e-5, "bottom-backdrilled via keeps top copper");
  near(vBdBot.z0, in1.z0 - 0.15, 1e-5, "bottom-backdrilled plated barrel stops at Inner 1 z0 - stubMax");
  assert.ok(bdBot, "emits backdrill clearance bore for bottom backdrill");
  near(bdBot.z0, bot.z0, 1e-5, "bottom backdrill bore starts at Bottom.z0");
  near(bdBot.z1, vBdBot.z0, 1e-5, "bottom backdrill bore meets trimmed plated barrel");
  assert.ok(bdBot.drill > vBdBot.drill, "backdrill clearance bore is wider than signal drill");

  // Backdrilled via from top (stop at Inner 2, stubMax 0.12)
  const vBdTop = byId.get("v-bd-top");
  const bdTop = res.features.backdrills.find(b => b.viaId === "v-bd-top");
  assert.equal(vBdTop.backdrilled, true);
  near(vBdTop.z0, bot.z0, 1e-5, "top-backdrilled via keeps bottom copper");
  near(vBdTop.z1, in2.z1 + 0.12, 1e-5, "top-backdrilled plated barrel stops at Inner 2 z1 + stubMax");
  assert.ok(bdTop, "emits backdrill clearance bore for top backdrill");
  near(bdTop.z0, vBdTop.z1, 1e-5, "top backdrill bore starts at trimmed barrel top");
  near(bdTop.z1, top.z1, 1e-5, "top backdrill bore reaches Top.z1");

  // Circular PTH component pad
  const pthPad = byId.get("j1:1");
  assert.equal(pthPad.kind, "pth-pad");
  near(pthPad.x, 8, 1e-5, "J1.1 world X");
  near(pthPad.y, -10, 1e-5, "J1.1 world 3D Y");
  near(pthPad.z0, bot.z0, 1e-5);
  near(pthPad.z1, top.z1, 1e-5);

  // Plated slot pad (oval/oblong stadium barrel)
  const slotPad = byId.get("j1:2");
  assert.equal(slotPad.kind, "plated-slot");
  assert.equal(res.stats.slots, 1);
  assert.equal(slotPad.endpoints.length, 2, "plated slot has 2 centerline endpoints");
  near(Math.hypot(slotPad.endpoints[1][0] - slotPad.endpoints[0][0], slotPad.endpoints[1][1] - slotPad.endpoints[0][1]), 2.0 - 0.8, 1e-4, "slot centerline length = slotLength - drill");

  // Build slot alone to verify true stadium geometry (aspect ratio > 1, not circular!)
  const slotOnlyProj = A.project("SlotOnly");
  const slotDoc = slotOnlyProj.documents.find(d => d.kind === "pcb");
  slotDoc.outline = [[0, 0], [10, 0], [10, 10], [0, 10]];
  slotDoc.stackup = ST.preset("2");
  slotDoc.items.push({id: "s1", kind: "pad", x: 5, y: 5, w: 3.4, h: 1.6, drill: 0.8, slotLength: 2.6, slotAngle: 0, shape: "oval", layer: "Multi", plated: true});
  const slotMesh = ML.buildPlatedBarrelMeshes(slotOnlyProj, slotDoc).parts[0];
  const sb = meshBounds(slotMesh);
  const spanX = sb[3] - sb[0], spanY = sb[4] - sb[1];
  assert.ok(spanX > 2.55 && spanY < 0.95 && spanX > spanY * 2.5, `plated slot barrel is elongated stadium (${spanX.toFixed(3)} × ${spanY.toFixed(3)} mm)`);

  // NPTH exclusion: all 4 NPTH holes (J1.MH + npth-flag + npth-mech + npth-hole) excluded from plated barrels!
  assert.equal(res.stats.npthExcluded, 4, "all 4 NPTH holes excluded from plated barrel mesh");
  assert.ok(!byId.has("j1:MH") && !byId.has("npth-flag") && !byId.has("npth-mech") && !byId.has("npth-hole"));

  // Check normal consistency on barrel mesh (unit-length normals, non-degenerate triangles)
  const N = barrelPart.normals;
  for (let i = 0; i < N.length; i += 3) {
    near(Math.hypot(N[i], N[i + 1], N[i + 2]), 1, 1e-4, "barrel normals are unit length");
  }
}

// ===========================================================================
// 4. 3D measurement snapping & exact 3D distance readout
// ===========================================================================
{
  const {proj, doc, defs} = make4LayerProject();
  const model = S.model(proj, doc, {copper: false, silk: false});
  const meshed = S.mesh(model);
  const scene = V.buildScene(meshed);
  const elev = ML.computeLayerElevations(doc, defs);
  const top = elev.copper.get("Top"), in1 = elev.copper.get("Inner 1"), bot = elev.copper.get("Bottom");

  // Extract snap targets with inner layers disabled vs enabled
  const targetsOuter = ML.extractSnapTargets(proj, doc, {defs, scene, elevations: elev, includeInner: false});
  const targetsInner = ML.extractSnapTargets(proj, doc, {defs, scene, elevations: elev, includeInner: true});
  assert.ok(targetsOuter.stats.pads > 0 && targetsOuter.stats.vias > 0 && targetsOuter.stats.holes > 0);
  assert.ok(targetsOuter.stats.boardVertices >= 8 && targetsOuter.stats.boardEdges >= 8);
  assert.ok(targetsOuter.stats.bodyVertices > 0 && targetsOuter.stats.bodyEdges > 0 && targetsOuter.stats.bodyFaces > 0);
  assert.ok(targetsInner.stats.pads > targetsOuter.stats.pads && targetsInner.stats.vias > targetsOuter.stats.vias,
    "enabling includeInner adds inner-layer pad and via center targets");

  // Snap to Top SMD pad center (R1.1 at board (24.25, 10) -> 3D (24.25, -10, Top.z1))
  const padHit = ML.snapMeasurePoint(targetsOuter, {
    ray: {o: [24.30, -10.05, 20], d: [0, 0, -1]},
    worldSnapRadius: 0.5
  });
  assert.equal(padHit.snapped, true);
  assert.equal(padHit.kind, "pad");
  assert.match(padHit.label, /Pad R1\.1/);
  vnear(padHit.point, [24.25, -10, top.z1], 1e-4, "snaps to exact R1.1 pad center");

  // Snap to Bottom SMD pad center (R2.1 at board (24.25, 20) -> 3D (24.25, -20, Bottom.z0)) from below
  const botPadHit = ML.snapMeasurePoint(targetsOuter, {
    ray: {o: [24.22, -20.03, -20], d: [0, 0, 1]},
    worldSnapRadius: 0.5
  });
  assert.equal(botPadHit.snapped, true);
  assert.equal(botPadHit.kind, "pad");
  assert.match(botPadHit.label, /Pad R2\.1/);
  vnear(botPadHit.point, [24.25, -20, bot.z0], 1e-4, "snaps to exact R2.1 Bottom pad center");

  // Snap to Via center (v-thru at board (18, 10) -> 3D (18, -10, Top.z1))
  const viaHit = ML.snapMeasurePoint(targetsOuter, {
    ray: {o: [18.1, -10.08, 20], d: [0, 0, -1]},
    worldSnapRadius: 0.5
  });
  assert.equal(viaHit.snapped, true);
  assert.equal(viaHit.kind, "via");
  vnear(viaHit.point, [18, -10, top.z1], 1e-4, "snaps to exact via top rim center");

  // Snap to Buried via inner rim center when includeInner is enabled
  const buriedHit = ML.snapMeasurePoint(targetsInner, {
    ray: {o: [22.02, -14.01, 20], d: [0, 0, -1]},
    worldSnapRadius: 0.3
  });
  assert.equal(buriedHit.snapped, true);
  assert.equal(buriedHit.kind, "via");
  vnear(buriedHit.point, [22, -14, in1.z1], 1e-4, "snaps to buried via Inner 1 rim center");

  // Snap to Board corner (origin (0, 0, substrateTop))
  const cornerHit = ML.snapMeasurePoint(targetsOuter, {
    ray: {o: [0.08, -0.05, 20], d: [0, 0, -1]},
    worldSnapRadius: 0.5
  });
  assert.equal(cornerHit.snapped, true);
  assert.equal(cornerHit.kind, "board-vertex");
  assert.match(cornerHit.label, /Board corner/);
  vnear(cornerHit.point, [0, 0, elev.substrate[1]], 1e-4, "snaps to exact board corner");

  // Snap to Board edge (midpoint along top edge y=0, x=20)
  const edgeHit = ML.snapMeasurePoint(targetsOuter, {
    ray: {o: [20, -0.1, 20], d: [0, 0, -1]},
    worldSnapRadius: 0.5
  });
  assert.equal(edgeHit.snapped, true);
  assert.equal(edgeHit.kind, "board-edge");
  assert.match(edgeHit.label, /Board edge/);
  vnear(edgeHit.point, [20, 0, elev.substrate[1]], 1e-4, "snaps to closest point on board edge");

  // Snap to Component body vertex (J1 box top-right corner: center (10, -10), half-extents (4, 2), top Z = top.z1 + 3.0)
  const j1Inst = scene.parts.find(p => p.ref === "J1");
  assert.ok(j1Inst, "J1 component instance exists");
  const bodyVertHit = ML.snapMeasurePoint(targetsOuter, {
    ray: {o: [j1Inst.box[3] - 0.03, j1Inst.box[4] - 0.02, 20], d: [0, 0, -1]},
    worldSnapRadius: 0.4
  });
  assert.equal(bodyVertHit.snapped, true);
  assert.equal(bodyVertHit.kind, "body-vertex");
  assert.match(bodyVertHit.label, /J1 vertex/);
  vnear(bodyVertHit.point, [j1Inst.box[3], j1Inst.box[4], j1Inst.box[5]], 1e-3, "snaps to J1 body top corner vertex");

  // Component body feature extraction: a box has exactly 8 vertices, 12 crease edges (no flat diagonals), 6 face centers
  const j1Feat = ML.extractMeshFeatures(j1Inst);
  assert.equal(j1Feat.vertices.length, 8, "box component has 8 unique vertices");
  assert.equal(j1Feat.edges.length, 12, "box component has 12 true crease edges (no triangulation diagonals)");
  assert.equal(j1Feat.faces.length, 6, "box component has 6 planar face centers");

  // Snap to Component body top face center
  const j1TopCenter = [(j1Inst.box[0] + j1Inst.box[3]) / 2, (j1Inst.box[1] + j1Inst.box[4]) / 2, j1Inst.box[5]];
  const faceHit = ML.snapMeasurePoint(targetsOuter, {
    ray: {o: [j1TopCenter[0] + 0.04, j1TopCenter[1] - 0.04, 20], d: [0, 0, -1]},
    worldSnapRadius: 0.4,
    maxDepth: 20 - j1TopCenter[2] // opaque body top surface depth
  });
  assert.equal(faceHit.snapped, true);
  assert.equal(faceHit.kind, "body-face");
  assert.match(faceHit.label, /J1 face center/);
  vnear(faceHit.point, j1TopCenter, 1e-3, "snaps to J1 top face center");

  // Snap to tessellated STEP mesh vertex
  const stepBoxProj = A.project("STEPBox"), stepBoxDoc = stepBoxProj.documents.find(d => d.kind === "pcb");
  stepBoxDoc.outline = [[0, 0], [4, 0], [4, 3], [0, 3]];
  stepBoxDoc.stackup = ST.preset("2");
  const stepText = S.export(stepBoxProj, stepBoxDoc, {deterministic: true});
  const tess = WaffleSTEPImport.ensure(stepText);
  assert.ok(tess.parts.length > 0, "STEP model tessellated");
  const stepScene = V.buildScene({
    parts: tess.parts.map(g => ({
      kind: "component", id: "u-step", ref: "U_STEP", side: "Top",
      color: g.color, matrix: Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, -5, 1.6, 1]),
      positions: g.positions, normals: g.normals, indices: g.indices
    }))
  });
  const stepTargets = ML.extractSnapTargets(stepBoxProj, {kind: "pcb", items: [], outline: []}, {scene: stepScene, includeBoard: false});
  const stepInst = stepScene.parts[0];
  const stepVertHit = ML.snapMeasurePoint(stepTargets, {
    ray: {o: [stepInst.box[0] + 0.02, stepInst.box[1] + 0.02, 20], d: [0, 0, -1]},
    worldSnapRadius: 0.4
  });
  assert.equal(stepVertHit.snapped, true);
  assert.equal(stepVertHit.kind, "body-vertex");
  assert.match(stepVertHit.label, /U_STEP vertex/);

  // Priority & snap radius checks:
  // Put a pad center and a board corner within snap radius -> pad center (priority 1) beats board corner (priority 2)
  const priTargets = {
    points: [
      {point: [10, 0, 1.6], kind: "board-vertex", priority: ML.SNAP_PRIORITY["board-vertex"], label: "Board corner"},
      {point: [10.15, 0, 1.6], kind: "pad", priority: ML.SNAP_PRIORITY.pad, label: "Pad U1.1"}
    ],
    edges: []
  };
  const priHit = ML.snapMeasurePoint(priTargets, {ray: {o: [10.02, 0, 10], d: [0, 0, -1]}, worldSnapRadius: 0.4});
  assert.equal(priHit.kind, "pad", "pad center (priority 1) beats board vertex (priority 2) within snap radius");
  // Outside snap radius -> falls back to surface point
  const missHit = ML.snapMeasurePoint(priTargets, {
    ray: {o: [15, 0, 10], d: [0, 0, -1]}, worldSnapRadius: 0.4, fallbackPoint: [15, 0, 1.6]
  });
  assert.equal(missHit.snapped, false);
  assert.equal(missHit.kind, "surface");
  vnear(missHit.point, [15, 0, 1.6], 1e-6);

  // Disabled snapping (free pick / Alt modifier) -> returns raw fallback even directly on pad center
  const freeHit = ML.snapMeasurePoint(priTargets, {
    ray: {o: [10.15, 0, 10], d: [0, 0, -1]}, worldSnapRadius: 0.4, fallbackPoint: [10.11, 0.02, 1.6], enabled: false
  });
  assert.equal(freeHit.snapped, false);
  vnear(freeHit.point, [10.11, 0.02, 1.6], 1e-6, "disabled snap preserves exact free-pick point");

  // Section clip plane hides targets beyond clip plane
  const clippedHit = ML.snapMeasurePoint(priTargets, {
    ray: {o: [10.15, 0, 10], d: [0, 0, -1]}, worldSnapRadius: 0.4,
    clip: {n: [1, 0, 0], d: 9.0}, fallbackPoint: null
  });
  assert.equal(clippedHit.snapped, false, "clipped targets are ignored");

  // Screen-space snapping with real camera projection
  const cam = M.cameraFor(scene.box, 1.5, M.TOP, 30);
  const mats = M.matrices(cam, 1.5, scene.sphere);
  const w = 600, h = 400;
  const viaScreen = M.project(mats.vp, [18, -10, top.z1], w, h);
  const cursorNear = [viaScreen[0] + 5, viaScreen[1] - 4]; // ~6.4 px away, within default 14 px snap radius
  const screenRay = M.ray(cam, w / h, cursorNear[0] / w * 2 - 1, 1 - cursorNear[1] / h * 2);
  const screenHit = ML.snapMeasurePoint(targetsOuter, {
    ray: screenRay, vp: mats.vp, viewport: [w, h], pointer: cursorNear, snapRadiusPx: 14
  });
  assert.equal(screenHit.snapped, true);
  assert.equal(screenHit.kind, "via");
  vnear(screenHit.point, [18, -10, top.z1], 1e-4, "screen-space snap locks to via within 14 px");

  // Exact 3D Euclidean distance, ΔX, ΔY, ΔZ in mm and mil
  const mMm = ML.computeMeasurement([1, 2, 0], [4, 6, 12], "mm");
  near(mMm.d, 13, 1e-9, "3-4-12 Pythagorean quadruple d=13 mm");
  near(mMm.dx, 3, 1e-9);
  near(mMm.dy, 4, 1e-9);
  near(mMm.dz, 12, 1e-9);
  near(mMm.dxy, 5, 1e-9);
  assert.equal(mMm.shortText, "13.000 mm");
  assert.equal(mMm.text, "Distance 13.000 mm · ΔX 3.000 · ΔY 4.000 · ΔZ 12.000");

  const mMil = ML.computeMeasurement([0, 0, 0], [2.54, 0, 0.254], "mil");
  near(mMil.d, Math.hypot(2.54, 0.254), 1e-9);
  assert.equal(mMil.unit, "mil");
  assert.equal(mMil.formatted.dx, "100.00");
  assert.equal(mMil.formatted.dz, "10.00");
  assert.match(mMil.text, /^Distance 100\.50 mil · ΔX 100\.00 · ΔY 0\.00 · ΔZ 10\.00$/);
}

// ===========================================================================
// 5. Waffle3D viewer integration (inner layers, barrels, X-ray, snapped measure)
// ===========================================================================
{
  const restored = new Map(), frames = new Map(), timers = new Map();
  let seq = 0;
  const install = (name, value) => {
    if (!restored.has(name)) restored.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    globalThis[name] = value;
  };
  const consts = new Proxy({}, {get: (_, k) => typeof k === "string" ? k : undefined});
  const gl = new Proxy({
    createBuffer: () => ({}), deleteBuffer() {}, createShader: () => ({}), deleteShader() {},
    createProgram: () => ({}), deleteProgram() {}, getShaderParameter: () => true, getProgramParameter: () => true,
    isContextLost: () => false, getUniformLocation: () => 1, getParameter: k => k === "STENCIL_BITS" ? 8 : 0,
    getContextAttributes: () => ({stencil: true}), getExtension: () => ({loseContext() {}}),
    createVertexArray: () => ({}), deleteVertexArray() {}, bindVertexArray() {},
    bindBuffer() {}, enableVertexAttribArray() {}, vertexAttribDivisor() {}, vertexAttribPointer() {},
    bufferData() {}, bufferSubData() {}, drawElementsInstanced() {}
  }, {get: (t, k) => k in t ? t[k] : typeof k === "string" && /^[A-Z_0-9]+$/.test(k) ? consts[k] : () => {}});

  const elt = (tag = "div") => ({
    tagName: tag, style: {}, dataset: {}, children: [], attributes: new Map(), className: "", textContent: "",
    isConnected: true, clientWidth: 600, clientHeight: 400, hidden: false,
    classList: {toggle() {}, add() {}, remove() {}},
    get firstChild() { return this.children[0] || null; },
    get lastChild() { return this.children.at(-1) || null; },
    append(...c) { this.children.push(...c); },
    replaceChildren(...c) { this.children = c; },
    insertBefore(n) { this.children.unshift(n); },
    setAttribute(k, v) { this.attributes.set(k, String(v)); },
    getAttribute(k) { return this.attributes.get(k) ?? null; },
    removeAttribute(k) { this.attributes.delete(k); },
    querySelector: () => null, addEventListener() {}, removeEventListener() {},
    remove() { this.isConnected = false; }, focus() {}, contains: () => false,
    getContext: k => k === "webgl2" ? gl : null
  });
  const run = jobs => { for (let n = 0; n < 400 && jobs.size; n++) for (const [id, fn] of [...jobs]) if (jobs.delete(id)) fn(); };

  install("document", {createElement: elt, createElementNS: (_, t) => elt(t), querySelector: () => null, head: elt(), visibilityState: "visible"});
  install("requestAnimationFrame", fn => { frames.set(++seq, fn); return seq; });
  install("cancelAnimationFrame", id => frames.delete(id));
  install("setTimeout", fn => { timers.set(++seq, fn); return seq; });
  install("clearTimeout", id => timers.delete(id));
  install("WafflePower", {visible: () => true, onChange: () => () => {}});
  install("ResizeObserver", class { observe() {} disconnect() {} });

  try {
    const {proj, doc} = make4LayerProject();
    let unit = "mm";
    const stage = elt();
    WaffleUndoStore.record(proj);
    const v = V.open({doc, stage, project: proj, revision: () => 1, units: () => unit});
    run(timers); run(frames);

    const sc = v.scene();
    assert.ok(sc.hasLayers, "3D scene built layers");
    const kinds = new Set(sc.batches.map(b => b.kind));
    assert.ok(kinds.has("inner-copper"), "3D scene includes inner-copper batches");
    assert.ok(kinds.has("barrel"), "3D scene includes plated barrel batch");
    assert.ok(kinds.has("backdrill-bore"), "3D scene includes backdrill clearance bore batch");

    // X-ray toggle makes board translucent while inner copper and barrels stay opaque
    v.setOption("xray", true);
    v.renderNow();
    const boardBatch = sc.batches.find(b => b.kind === "board");
    const barrelBatch = sc.batches.find(b => b.kind === "barrel");
    const innerBatch = sc.batches.find(b => b.kind === "inner-copper");
    assert.equal(boardBatch.translucent, true, "X-ray makes board substrate translucent");
    assert.equal(barrelBatch.translucent, false, "plated barrels stay opaque in X-ray");
    assert.equal(innerBatch.translucent, false, "inner copper stays opaque in X-ray");

    // Measurement snapping inside Waffle3D viewer (mm and mil)
    v.command("view3d-top"); v.renderNow();
    v.toggleMeasure(true);
    const m = v.lastMatrices;
    const elev = ML.computeLayerElevations(doc, new Map(proj.library.map(d => [d.id, d])));
    const topZ = elev.copper.get("Top").z1;
    const sVia = M.project(m.vp, [18, -10, topZ], 600, 400);
    const sPad = M.project(m.vp, [24.25, -10, topZ], 600, 400);
    v.measureClick(sVia[0] + 2, sVia[1] - 2);
    v.measureClick(sPad[0] - 2, sPad[1] + 2);
    const ms = v.measureState();
    assert.equal(ms.points.length, 2, "two snapped points recorded");
    vnear(ms.points[0], [18, -10, topZ], 1e-3, "viewer snapped first click to via center");
    vnear(ms.points[1], [24.25, -10, topZ], 1e-3, "viewer snapped second click to R1.1 pad center");
    const hud = v.root.children.find(c => c.className === "v3d-hud");
    assert.match(hud.textContent, /Distance 6\.250 mm/, "HUD shows exact snapped distance in mm");

    // Switch display units to mil and re-render
    unit = "mil";
    v.toggleMeasure(true);
    v.measureClick(sVia[0], sVia[1]);
    v.measureClick(sPad[0], sPad[1]);
    assert.match(hud.textContent, /mil/, "HUD switches measurement readout to mil");

    v.close();
    run(timers);
  } finally {
    V.close();
    WaffleUndoStore.reset();
    for (const [name, desc] of restored) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete globalThis[name];
    }
  }
}

console.log("PASS view3d-measure-layers: stackup Z elevations, inner copper layers, plated/blind/buried/backdrilled/slotted barrels, NPTH exclusion, 3D snapping and viewer integration.");
