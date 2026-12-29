"use strict";
// 3D measurement snapping, inner copper layers, and plated barrels (view3d-measure-layers.js).
const assert = require("node:assert/strict");
for (const m of [
  "model", "parts", "pcb-appearance", "canvas", "pcb-pours", "stackup", "viastack",
  "board-shape", "rigid-flex", "flex-fold", "zip", "bom", "variants", "fab-outputs",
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

  // A barrel that reaches an outer face ends in copper of that face, which solder mask can cover.
  for (const [side, end, z] of [["Top", "z1", top.z1], ["Bottom", "z0", bot.z0]]) {
    const rims = res.parts.find(p => p.kind === "copper" && p.side === side), bounds = meshBounds(rims);
    near(bounds[2], z, 1e-6, side + " rims lie on the copper face"); near(bounds[5], z, 1e-6);
    const at = b => rims.positions.some((v, i) => i % 3 === 0 && Math.hypot(v - b.x, rims.positions[i + 1] - b.y) < b.rOuter + 1e-4);
    for (const b of res.features.barrels) if (!b.endpoints) assert.equal(at(b), Math.abs(b[end] - z) < 1e-5, b.id + " has a rim on " + side + " only if it ends there");
  }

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

  // Where a wall stands on a plate, three triangles share an edge: the two of the plate are one face, whichever comes first.
  const P = [[0, 0, 0], [4, 0, 0], [4, 3, 0], [0, 3, 0], [2, 1.5, 2]], fan = [[0, 2, 4], [0, 1, 2], [0, 2, 3]];
  for (const order of [[0, 1, 2], [1, 0, 2], [1, 2, 0]]) {
    const plate = ML.extractMeshFeatures({batch: {positions: Float32Array.from(P.flat()), indices: Uint32Array.from(order.flatMap(i => fan[i]))}, matrix: Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])});
    assert.equal(plate.faces.length, 2);
    assert.ok(plate.faces.some(f => Math.hypot(...f.point.map((v, k) => v - [2, 1.5, 0][k])) < 1e-6), "the middle of the plate");
  }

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
    tagName: tag, style: {setProperty(k, v) { this[k] = String(v); }, removeProperty(k) { delete this[k]; }}, dataset: {}, children: [], attributes: new Map(), className: "", textContent: "",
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
    remove() { this.isConnected = false; }, focus() {}, contains: () => false, closest: () => null,
    getContext: k => k === "webgl2" ? gl : null
  });
  const run = jobs => { for (let n = 0; n < 400 && jobs.size; n++) for (const [id, fn] of [...jobs]) if (jobs.delete(id)) fn(); };

  install("document", {createElement: elt, createElementNS: (_, t) => elt(t), querySelector: () => null, head: elt(), visibilityState: "visible"});
  install("Option", class { constructor(text, value) { this.text = text; this.value = value; } });
  install("requestAnimationFrame", fn => { frames.set(++seq, fn); return seq; });
  install("cancelAnimationFrame", id => frames.delete(id));
  install("setTimeout", fn => { timers.set(++seq, fn); return seq; });
  install("clearTimeout", id => timers.delete(id));
  install("WafflePower", {visible: () => true, efficient: () => false, onChange: () => () => {}});
  install("ResizeObserver", class { observe() {} disconnect() {} });

  try {
    const {proj, doc} = make4LayerProject();
    let unit = "mm";
    const stage = elt();
    WaffleJournal.record(proj);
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

// ===========================================================================
// 6. Regression suite for PR review findings (1-8)
// ===========================================================================

// 6.1 [HIGH] Opaque 3D measurement rejects occluded back-side targets
{
  const {proj, doc, defs} = make4LayerProject();
  const model = S.model(proj, doc, {copper: false, silk: false});
  const meshed = S.mesh(model);
  const scene = V.buildScene(meshed);
  const elev = ML.computeLayerElevations(doc, defs);
  const bot = elev.copper.get("Bottom");
  const targets = ML.extractSnapTargets(proj, doc, {defs, scene, elevations: elev, includeInner: false});

  // Aim straight down from Top onto Bottom-only SMD pad R2.1 at (24.25, -20).
  // Board top surface hit is at z = elev.substrate[1], so maxDepth = 20 - elev.substrate[1].
  const topSurfaceZ = elev.substrate[1];
  const rayDown = {o: [24.25, -20, 20], d: [0, 0, -1]};
  const maxDepth = 20 - topSurfaceZ;
  const opaqueHit = ML.snapMeasurePoint(targets, {
    ray: rayDown, worldSnapRadius: 0.5, maxDepth, allowOccluded: false,
    fallbackPoint: [24.25, -20, topSurfaceZ], fallbackLabel: "Board surface"
  });
  assert.equal(opaqueHit.snapped, false, "opaque top view must NOT snap through board onto hidden bottom pad R2.1");
  vnear(opaqueHit.point, [24.25, -20, topSurfaceZ], 1e-5, "opaque top view falls back to top board surface");

  // With allowOccluded: true (X-ray mode), the same ray snaps through to R2.1 on Bottom.
  const xrayHit = ML.snapMeasurePoint(targets, {
    ray: rayDown, worldSnapRadius: 0.5, maxDepth, allowOccluded: true,
    fallbackPoint: [24.25, -20, topSurfaceZ]
  });
  assert.equal(xrayHit.snapped, true, "X-ray (allowOccluded: true) snaps through to Bottom pad R2.1");
  assert.match(xrayHit.label, /Pad R2\.1/);
  vnear(xrayHit.point, [24.25, -20, bot.z0], 1e-4);
}

// 6.2 [HIGH] Rigid-flex thin-tail barrel clamping, per-region outlines & fold Z-datum match
{
  const RF = WaffleRigidFlex, F = WaffleFlexFold;
  const doc = A.sheet("pcb", "RigidFlexTest");
  doc.outline = [[0, 0], [100, 0], [100, 30], [0, 30]];
  const st = ST.preset(4); delete st.derived;
  const cu = st.layers.filter(ST.isCopper);
  st.substacks = [{id: "flex", name: "Flex", flex: true, layers: ST.flexLayers(["Top", "Bottom"], cu)}];
  doc.stackup = JSON.parse(JSON.stringify(st));
  ST.splitRegion(doc, {a: [35, -1], b: [35, 31]});
  ST.splitRegion(doc, {a: [65, -1], b: [65, 31]});
  const flexRegRaw = RF.regions(doc).find(g => RF.geometry.inside([50, 15], g.points));
  ST.assignStack(doc, flexRegRaw.id, "flex");
  RF.addBend(doc, {a: [50, 0], b: [50, 30], angle: 90, radius: 3, name: "B1"});
  doc.items.push(
    {id: "v-rigid", kind: "via", x: 15, y: 15, diameter: 0.8, drill: 0.4},
    {id: "v-flex", kind: "via", x: 42, y: 15, diameter: 0.8, drill: 0.4},
    {id: "v-far", kind: "via", x: 85, y: 15, diameter: 0.8, drill: 0.4}
  );
  const proj = {name: "RigidFlexProj", documents: [doc], library: []};
  const model = S.model(proj, doc, {copper: false, silk: false});
  const meshed = S.mesh(model);
  const scene = V.buildScene(meshed);
  scene.thickness = model.board.thickness;

  // Resolve flex region's exact [z0, z1] matching step-export.js
  const R = RF.regionsResolved(doc, new Map());
  const flexInfo = R.regions.find(r => r.flex);
  const {z0: flexZ0, z1: flexZ1} = model.board.bodies.find(b => b.flex).prism;
  assert.ok(flexInfo.thickness < 0.3, "flex tail is thin (~0.2 mm)");

  // A through via in the thin tail joins the tail's own copper (not protruding 1.4 mm), which lies on both faces of its body.
  const barrelRes = ML.buildPlatedBarrelMeshes(proj, doc, {thickness: model.board.thickness});
  const bFlex = barrelRes.features.barrels.find(b => b.id === "v-flex");
  const bRigid = barrelRes.features.barrels.find(b => b.id === "v-rigid");
  assert.ok(bFlex && bRigid);
  vnear([bFlex.z0, bFlex.z1], [flexZ0 - 0.035, flexZ1 + 0.035], 1e-6, "flex tail barrel from copper to copper");
  const pads = S.model(proj, doc, {vias: true, copper: true}).layers.find(l => l.key === "Bottom").prisms.map(p => p.z0);
  vnear([Math.max(...pads), Math.min(...pads)], [bFlex.z0, bRigid.z0], 1e-6, "barrels end at the exported lands");
  assert.ok((bFlex.z1 - bFlex.z0) <= flexInfo.thickness + 1e-5, "flex tail barrel does not protrude into thin air");
  assert.ok((bRigid.z1 - bRigid.z0) > 1.2, "rigid region barrel keeps full rigid thickness");
  // The rim of a barrel lies on the copper face at its hole, and has the colour of the coverlay there.
  assert.ok(flexInfo.coverColor, "the tail has coverlay");
  for (const [side, end] of [["Top", "z1"], ["Bottom", "z0"]]) for (const [b, cover] of [[bFlex, flexInfo.coverColor], [bRigid, null]]) {
    const rims = barrelRes.parts.filter(p => p.kind === "copper" && p.side === side && p.positions.some((x, i) => i % 3 === 0 &&
      Math.hypot(x - b.x, p.positions[i + 1] - b.y) < b.rOuter + 1e-4 && Math.abs(p.positions[i + 2] - b[end]) < 1e-5));
    assert.deepEqual(rims.map(p => p.cover), [cover], b.id + " has one " + side + " rim, in the colour of what covers it");
  }

  // Flat outline snap targets in flex region sit at [flexZ0, flexZ1]
  const flatTargets = ML.extractSnapTargets(proj, doc, {scene, foldT: 0});
  const flexCornerPts = flatTargets.points.filter(p => p.kind === "board-vertex" && Math.abs(p.point[0] - 35) < 1e-4 && Math.abs(p.point[1] - 0) < 1e-4);
  assert.ok(flexCornerPts.some(p => Math.abs(p.point[2] - flexZ0) < 1e-4), "flex region bottom corner snaps at flexZ0");
  assert.ok(flexCornerPts.some(p => Math.abs(p.point[2] - flexZ1) < 1e-4), "flex region top corner snaps at flexZ1");

  // A land under the tail snaps on the tail.
  doc.items.push({id: "p-under", kind: "pad", x: 60, y: 20, w: 1, h: 1, layer: "Bottom", shape: "rect", number: "1"});
  vnear(ML.extractSnapTargets(proj, doc, {scene, foldT: 0}).points.find(p => p.id === "p-under").point, [60, -20, flexZ0 - 0.035], 1e-6, "a land under the flex");
  doc.items.pop();

  // Blind via & partial-span drilled pad outside thin flex region Z span must NOT emit phantom inverted-Z snaps!
  const blindFlexVia = {id: "v-flex-blind-oob", kind: "via", x: 45, y: 15, diameter: 0.6, drill: 0.3, fromLayer: "Inner 2", toLayer: "Bottom"};
  const partialFlexPad = {id: "p-flex-oob", kind: "pad", x: 46, y: 15, w: 1.0, h: 1.0, drill: 0.4, plated: true, fromLayer: "Inner 2", toLayer: "Bottom"};
  doc.items.push(blindFlexVia, partialFlexPad);
  const oobTargets = ML.extractSnapTargets(proj, doc, {scene, foldT: 0, includeInner: true});
  assert.equal(oobTargets.points.filter(p => p.id === "v-flex-blind-oob").length, 0,
    "blind via whose span falls outside flex region Z interval emits 0 snap targets");
  assert.equal(oobTargets.points.filter(p => p.id === "p-flex-oob").length, 0,
    "partial-span drilled pad outside flex region Z interval emits 0 snap targets");
  doc.items.pop(); doc.items.pop();

  // Folded snap targets use exact same thickness datum as WaffleFlexFold.fold(scene)
  const foldedTargets = ML.extractSnapTargets(proj, doc, {scene, foldT: 1});
  const plan = F.plan(doc, new Map(), {thickness: model.board.thickness});
  const elev = ML.computeLayerElevations(doc);
  const farTopExpected = F.pointAt(plan, [85, -15, elev.copper.get("Top").z1], 1).p;
  const farSnap = foldedTargets.points.find(p => p.id === "v-far" && p.layer === "Top");
  assert.ok(farSnap, "folded far via Top snap exists");
  vnear(farSnap.point, farTopExpected, 1e-4, "folded snap point matches rendered mesh fold neutral axis identically");

  // Edges through the bend follow it: a point on the board's side in the middle of the bend lies on one.
  for (const x of [48, 50, 51.5]) {
    const p = F.pointAt(plan, [x, 0, flexZ0], 1).p, off = foldedTargets.edges.filter(e => e.kind === "board-edge").map(e => {
      const d = e.b.map((v, k) => v - e.a[k]), t = Math.max(0, Math.min(1, d.reduce((s, v, k) => s + v * (p[k] - e.a[k]), 0) / d.reduce((s, v) => s + v * v, 0)));
      return Math.hypot(...p.map((v, k) => v - e.a[k] - d[k] * t));
    });
    assert.ok(Math.min(...off) < 0.02, "the nearest edge passes " + Math.min(...off) + " mm from the side of the bent board at x = " + x);
  }
  assert.equal(foldedTargets.points.filter(p => p.kind === "board-vertex").length, flatTargets.points.filter(p => p.kind === "board-vertex").length, "a curved edge has no extra corners");

  // An outline with arcs, as most flex boards have, is measured too.
  const BS = WaffleBoardShape, round = [BS.line([3, 0], [37, 0]), BS.arc([37, 3], 3, 90, 0, false), BS.line([40, 3], [40, 20]), BS.line([40, 20], [0, 20]), BS.line([0, 20], [0, 3]), BS.arc([3, 3], 3, 180, 90, false)];
  const rounded = A.sheet("pcb", "Rounded"); BS.apply(rounded, {contour: round, cutouts: []}, "test");
  // Its corners are the ends of its lines and arcs, each arc offers its centre, and a point on an arc's edge is on the arc.
  const targetsOf = doc => {
    const all = ML.extractSnapTargets({documents: [doc], library: []}, doc, {thickness: 1.6}), at = what => all.points.filter(p => p.label.endsWith(what + " (Top)")).map(p => p.point.slice(0, 2).map(v => +v.toFixed(6) + 0)).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    return {all, corners: at("corner"), centres: at("arc center")};
  };
  const onArc = (all, c, r, deg) => {
    const p = [c[0] + r * Math.cos(deg * Math.PI / 180), -c[1] + r * Math.sin(deg * Math.PI / 180)];
    const hit = ML.snapMeasurePoint(all, {ray: {o: [...p, 30], d: [0, 0, -1]}, worldSnapRadius: 0.3});
    assert.equal(hit.kind, "board-edge"); near(Math.hypot(hit.point[0] - c[0], hit.point[1] + c[1]), r, 1e-6, "on the arc at " + deg + " degrees");
  };
  const shape = targetsOf(rounded);
  assert.deepEqual(shape.corners, [[0, -20], [0, -3], [3, 0], [37, 0], [40, -20], [40, -3]]);
  assert.deepEqual(shape.centres, [[3, -3], [37, -3]]);
  for (const deg of [7, 31, 52, 80]) onArc(shape.all, [37, 3], 3, deg);
  // A round board with a round cutout has no corners at all.
  const disc = A.sheet("pcb", "Disc"), ring = (r, ccw) => [BS.arc([20, 20], r, 0, 180, ccw), BS.arc([20, 20], r, 180, 0, ccw)];
  BS.apply(disc, {contour: ring(15, true), cutouts: [ring(4, false)]}, "test");
  const circles = targetsOf(disc);
  assert.deepEqual([circles.corners, circles.centres], [[], [[20, -20], [20, -20]]]);
  for (const deg of [3, 100, 181, 299]) { onArc(circles.all, [20, 20], 15, deg); onArc(circles.all, [20, 20], 4, deg); }
}

// A body's faces: two leads in one plane are two faces with a centre each, not one with its centre in the air between them.
{
  const box = (x0, x1) => { const P = []; for (const z of [0, 1]) for (const y of [0, 2]) for (const x of [x0, x1]) P.push(x, y, z); return P; };
  const quads = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]].flatMap(([a, b, c, d]) => [a, b, c, a, c, d]);
  const positions = Float32Array.from([...box(0, 1), ...box(9, 10)]), indices = Uint32Array.from([...quads, ...quads.map(i => i + 8)]);
  const {faces} = ML.extractMeshFeatures({id: "u", ref: "U1", matrix: Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), batch: {positions, indices}});
  const top = faces.map(f => f.point).filter(p => Math.abs(p[2] - 1) < 1e-6).sort((a, b) => a[0] - b[0]);
  assert.equal(faces.length, 12);
  assert.equal(top.length, 2); vnear(top[0], [0.5, 1, 1], 1e-6); vnear(top[1], [9.5, 1, 1], 1e-6);
}

// 6.3 [HIGH] Direct inner-copper fallback: arc item.c + ccw, pour antipad preservation, mirrored pad angle
{
  // 6.3a: Inner graphic arc with item.c and ccw: true vs ccw: false
  const mkArcDoc = (ccw) => {
    const p = A.project("ArcTest"), d = p.documents.find(x => x.kind === "pcb");
    d.outline = [[0, 0], [30, 0], [30, 30], [0, 30]];
    d.stackup = ST.preset("4");
    d.items.push({id: "arc1", kind: "graphic", shape: "arc", layer: "Inner 1", width: 0.2, c: [12, 22], r: 3, start: 0, end: 90, ccw});
    return {p, d};
  };
  const {p: pCcw, d: dCcw} = mkArcDoc(true);
  const mCcw = ML.buildInnerCopperMeshes(pCcw, dCcw).parts.find(x => x.layerKey === "Inner 1");
  const bCcw = meshBounds(mCcw);
  // ccw: true sweeps 0..90 deg around (12, -22) -> x in [12-0.1, 15+0.1], y_3d in [-22-0.1, -19+0.1]
  assert.ok(bCcw[0] > 11.5 && bCcw[3] < 15.5, `ccw arc X centered around c[0]=12, not 0 (got [${bCcw[0]}, ${bCcw[3]}])`);
  assert.ok(bCcw[1] > -22.5 && bCcw[4] < -18.5, `ccw arc Y centered around -c[1]=-22 (got [${bCcw[1]}, ${bCcw[4]}])`);

  const {p: pCw, d: dCw} = mkArcDoc(false);
  const mCw = ML.buildInnerCopperMeshes(pCw, dCw).parts.find(x => x.layerKey === "Inner 1");
  const bCw = meshBounds(mCw);
  // ccw: false sweeps -270 deg around (12, -22) -> reaches 180 deg (x=9) and 270 deg (y_3d=-25)
  assert.ok(bCw[0] < 9.2 && bCw[1] < -24.8, `cw arc (ccw:false) sweeps 270 deg to (9, -25) (got [${bCw[0]}, ${bCw[1]}])`);

  // 6.3b: Pour antipad preservation (item.kind === "polygon" must NOT paint solid slab over cleared doc.pcbDrawing.pours)
  const pPour = A.project("AntipadTest"), dPour = pPour.documents.find(x => x.kind === "pcb");
  dPour.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  dPour.stackup = ST.preset("4");
  dPour.items.push({id: "poly-in2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[1, 1], [19, 1], [19, 19], [1, 19]]});
  dPour.pcbDrawing = {
    pours: [
      {...P.region([[[1, 1], [19, 1], [19, 19], [1, 19]], [[7, 7], [13, 7], [13, 13], [7, 13]]], "Inner 2", "GND"), polygon: "poly-in2"}
    ]
  };
  const mPour = ML.buildInnerCopperMeshes(pPour, dPour).parts.find(x => x.layerKey === "Inner 2");
  assert.ok(mPour, "Inner 2 pour mesh built");
  // Check that NO triangle in mPour covers the center (10, -10) inside the [7..13]x[-13..-7] antipad cutout!
  const hitAntipad = (() => {
    const P3 = mPour.positions, I3 = mPour.indices;
    const ptInTri2D = (px, py, ax, ay, bx, by, cx, cy) => {
      const s1 = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
      const s2 = (cx - bx) * (py - by) - (cy - by) * (px - bx);
      const s3 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx);
      return (s1 >= -1e-6 && s2 >= -1e-6 && s3 >= -1e-6) || (s1 <= 1e-6 && s2 <= 1e-6 && s3 <= 1e-6);
    };
    for (let t = 0; t < I3.length; t += 3) {
      const i0 = I3[t] * 3, i1 = I3[t + 1] * 3, i2 = I3[t + 2] * 3;
      if (ptInTri2D(10, -10, P3[i0], P3[i0 + 1], P3[i1], P3[i1 + 1], P3[i2], P3[i2 + 1])) return true;
    }
    return false;
  })();
  assert.equal(hitAntipad, false, "polygon antipad cutout at (10, -10) is preserved and NOT obliterated by solid slab");

  // 6.3c: Mirrored parent pad angle matches WafflePCBAppearance.padTurn
  const pMir = A.project("MirrorPadTest"), dMir = pMir.documents.find(x => x.kind === "pcb");
  dMir.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  dMir.stackup = ST.preset("4");
  pMir.library.push({
    id: "def-rot", name: "ROT", prefix: "U",
    footprint: {
      name: "ROT",
      pads: [
        {number: "1", x: 0, y: 0, w: 4, h: 0.8, angle: 30, layer: "Inner 1", shape: "rect"},
        {number: "2", x: 5, y: 0, w: 3, h: 1.2, drill: 0.6, slotLength: 2.0, angle: 30, slotAngle: 15, layer: "Multi", plated: true, shape: "oval"}
      ]
    }
  });
  dMir.items.push({id: "u-mir", kind: "part", def: "def-rot", ref: "U1", x: 10, y: 10, angle: 0, mirror: true, layer: "Bottom"});
  const mMir = ML.buildInnerCopperMeshes(pMir, dMir).parts.find(x => x.layerKey === "Inner 1");
  // Expected corner of pad 1 rotated by padTurn = -30 deg in board Y-down -> +30 deg in 3D Y-up:
  // Long axis (+2, 0) rotated by +30 deg in 3D Y-up -> (10 + 2*cos30, -10 + 2*sin30) = (11.732, -9.0)
  // If mirror were ignored (+30 deg board -> -30 deg 3D), that end would be at (11.732, -11.0)!
  let hasExpectedCorner = false;
  for (let i = 0; i < mMir.positions.length; i += 3) {
    if (mMir.positions[i] > 11.5 && mMir.positions[i + 1] > -9.5) { hasExpectedCorner = true; break; }
  }
  assert.ok(hasExpectedCorner, "mirrored parent negates pad angle matching WafflePCBAppearance.padTurn");

  // Also verify padDrillCore2D fallback without WafflePCBAppearance matches WafflePCBAppearance.padDrillCore
  const savedPCB = globalThis.WafflePCBAppearance;
  const expectedSlot = ML.collectPlatedFeatures(pMir, dMir).barrels[0];
  try {
    globalThis.WafflePCBAppearance = undefined;
    const fallbackSlot = ML.collectPlatedFeatures(pMir, dMir).barrels[0];
    vnear(fallbackSlot.endpoints[0], expectedSlot.endpoints[0], 1e-4, "fallback mirrored slot endpoint 0 matches PCBAppearance");
    vnear(fallbackSlot.endpoints[1], expectedSlot.endpoints[1], 1e-4, "fallback mirrored slot endpoint 1 matches PCBAppearance");
  } finally {
    globalThis.WafflePCBAppearance = savedPCB;
  }
}

// 6.4 [HIGH] Buried/blind inner via snap gating & backdrilled trimmed stub endpoints
{
  const {proj, doc, defs} = make4LayerProject();
  const elev = ML.computeLayerElevations(doc, defs);
  const in1 = elev.copper.get("Inner 1"), in2 = elev.copper.get("Inner 2"), top = elev.copper.get("Top"), bot = elev.copper.get("Bottom");
  const outer = ML.extractSnapTargets(proj, doc, {defs, elevations: elev, includeInner: false, includeBoard: false});
  const inner = ML.extractSnapTargets(proj, doc, {defs, elevations: elev, includeInner: true, includeBoard: false});

  // Buried via (Inner 1 -> Inner 2) must NOT leak into outer-only snap targets
  assert.equal(outer.points.filter(p => p.id === "v-buried").length, 0, "buried via never leaks when includeInner=false");
  assert.ok(inner.points.filter(p => p.id === "v-buried").length >= 2, "buried via appears when includeInner=true");

  // Blind via (Top -> Inner 1) must only expose Top when includeInner=false
  const blindOuter = outer.points.filter(p => p.id === "v-blind");
  assert.deepEqual(blindOuter.map(p => p.layer), ["Top"], "blind via only exposes outer Top end when includeInner=false");

  // Bottom-backdrilled via (drilled away from Bottom up to Inner 1 - 0.15):
  // must NEVER expose stale Bottom.z0 endpoint!
  const bdBotOuter = outer.points.filter(p => p.id === "v-bd-bot");
  assert.deepEqual(bdBotOuter.map(p => p.layer), ["Top"], "bottom-backdrilled via hides drilled-away bottom endpoint");
  const bdBotInner = inner.points.filter(p => p.id === "v-bd-bot");
  assert.ok(!bdBotInner.some(p => Math.abs(p.point[2] - bot.z0) < 1e-3), "no stale Bottom.z0 snap on bottom-backdrilled via");
  assert.ok(bdBotInner.some(p => Math.abs(p.point[2] - (in1.z0 - 0.15)) < 1e-4), "exposes trimmed stub endpoint at Inner 1 z0 - stubMax");

  // Top-backdrilled via (drilled away from Top down to Inner 2 + 0.12):
  // must NEVER expose stale Top.z1 endpoint!
  const bdTopOuter = outer.points.filter(p => p.id === "v-bd-top");
  assert.deepEqual(bdTopOuter.map(p => p.layer), ["Bottom"], "top-backdrilled via hides drilled-away top endpoint");
  const bdTopInner = inner.points.filter(p => p.id === "v-bd-top");
  assert.ok(!bdTopInner.some(p => Math.abs(p.point[2] - top.z1) < 1e-3), "no stale Top.z1 snap on top-backdrilled via");
  assert.ok(bdTopInner.some(p => Math.abs(p.point[2] - (in2.z1 + 0.12)) < 1e-4), "exposes trimmed stub endpoint at Inner 2 z1 + stubMax");
}

// 6.5 [MEDIUM] Watertight barrel mesh, shared wall ring vertices & inset backdrill bore
{
  const p = A.project("WatertightBarrel"), d = p.documents.find(x => x.kind === "pcb");
  d.outline = [[0, 0], [10, 0], [10, 10], [0, 10]];
  d.stackup = ST.preset("4");
  d.items.push({
    id: "v1", kind: "via", x: 5, y: 5, diameter: 0.8, drill: 0.4,
    backdrill: {from: "bottom", toLayer: "Inner 1", stubMax: 0.15, diameter: 0.65}
  });
  const segs = 16;
  const res = ML.buildPlatedBarrelMeshes(p, d, {segments: segs});
  const barrelPart = res.parts.find(x => x.kind === "barrel");
  const bdPart = res.parts.find(x => x.kind === "backdrill-bore");
  const bdFeat = res.features.backdrills[0];

  // Backdrill bore rOuter inset by 0.002 mm inside bd.drill / 2
  near(bdFeat.rOuter, bdFeat.drill / 2 - 0.002, 1e-6, "backdrill bore rOuter inset by 0.002 mm");
  assert.ok(bdFeat.rInner < bdFeat.rOuter, "backdrill bore rInner < rOuter");

  // Shared cylinder wall vertices: 8 * segs total (2*segs outer + 2*segs inner + 2*segs top + 2*segs bot)
  assert.equal(barrelPart.positions.length / 3, 8 * segs, "barrel shares wall ring vertices (8*segs instead of 12*segs)");

  // Verify watertight 2-manifold (every spatial half-edge has an exact opposite twin)
  const checkWatertight = (mesh, name) => {
    const P3 = mesh.positions, I3 = mesh.indices;
    const q = i => Math.round(P3[i * 3] * 1e5) + "," + Math.round(P3[i * 3 + 1] * 1e5) + "," + Math.round(P3[i * 3 + 2] * 1e5);
    const halfEdges = new Map();
    for (let t = 0; t < I3.length; t += 3) {
      const tri = [q(I3[t]), q(I3[t + 1]), q(I3[t + 2])];
      for (let k = 0; k < 3; k++) {
        const key = tri[k] + "->" + tri[(k + 1) % 3];
        halfEdges.set(key, (halfEdges.get(key) || 0) + 1);
      }
    }
    let open = 0;
    for (const [key, count] of halfEdges) {
      const [a, b] = key.split("->");
      if (count !== 1 || halfEdges.get(b + "->" + a) !== 1) open++;
    }
    assert.equal(open, 0, `${name} is watertight 2-manifold (0 open/unmatched half-edges)`);
  };
  checkWatertight(barrelPart, "plated barrel");
  checkWatertight(bdPart, "backdrill bore");
}

// 6.6 [MEDIUM] Zoomed-out STEP AABB snap padding & dense mesh feature extraction budget
{
  // Build a 36-segment cylinder (> 256 vertices so it stays lazy in targets.components)
  const segs = 36, rings = 8; // 36 * 8 = 288 vertices (> 256)
  const pos = [], nor = [], idx = [];
  const r = 2, h = 4;
  for (let ri = 0; ri < rings; ri++) {
    const z = h * ri / (rings - 1);
    for (let s = 0; s < segs; s++) {
      const a = Math.PI * 2 * s / segs;
      pos.push(Math.cos(a) * r, Math.sin(a) * r, z);
      nor.push(Math.cos(a), Math.sin(a), 0);
    }
  }
  for (let ri = 0; ri + 1 < rings; ri++) {
    for (let s = 0; s < segs; s++) {
      const s1 = (s + 1) % segs;
      const a = ri * segs + s, b = ri * segs + s1, c = (ri + 1) * segs + s1, d = (ri + 1) * segs + s;
      idx.push(a, b, c, a, c, d);
    }
  }
  // Cap top & bottom
  const topC = pos.length / 3; pos.push(0, 0, h); nor.push(0, 0, 1);
  const botC = pos.length / 3; pos.push(0, 0, 0); nor.push(0, 0, -1);
  for (let s = 0; s < segs; s++) {
    const s1 = (s + 1) % segs;
    idx.push(topC, (rings - 1) * segs + s, (rings - 1) * segs + s1);
    idx.push(botC, s1, s);
  }
  const bigScene = V.buildScene({
    parts: [{
      kind: "component", id: "c-far", ref: "C_FAR", side: "Top", color: [0.6, 0.6, 0.6],
      matrix: Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 250, -150, 1.6, 1]),
      positions: new Float32Array(pos), normals: new Float32Array(nor), indices: new Uint32Array(idx)
    }]
  });
  // Crease angle threshold (~16 deg): 10 deg longitudinal seams filtered out, top & bottom 90 deg rims kept (2 * 36 = 72 edges)
  const cylFeat = ML.extractMeshFeatures(bigScene.parts[0]);
  assert.equal(cylFeat.edges.length, 2 * segs, "smooth 10 deg cylinder facets filtered out; only 72 rim crease edges kept");

  // Zoomed-out 300 mm board view: cursor 10 px outside AABB (~8 mm in world space > old hardcoded 2 mm)
  const bigTargets = ML.extractSnapTargets({documents: [], library: []}, {kind: "pcb", items: [], outline: []}, {scene: bigScene, includeBoard: false});
  assert.equal(bigTargets.components.length, 1, "dense component deferred to lazy AABB-pruned list");
  const farCam = {target: [150, -100, 0], dist: 650, yaw: -90, pitch: 90, fov: 30};
  const w = 600, vh = 400;
  const farMats = M.matrices(farCam, w / vh, {c: [150, -100, 0], r: 220});
  const rimPt = [252, -150, 5.6]; // rightmost top rim vertex
  const sRim = M.project(farMats.vp, rimPt, w, vh);
  const cursor = [sRim[0] + 10, sRim[1]]; // 10 px outside AABB (~8.7 mm in world space!)
  const farRay = M.ray(farCam, w / vh, cursor[0] / w * 2 - 1, 1 - cursor[1] / vh * 2);
  const zoomedHit = ML.snapMeasurePoint(bigTargets, {
    ray: farRay, vp: farMats.vp, viewport: [w, vh], pointer: cursor, snapRadiusPx: 14
  });
  assert.equal(zoomedHit.snapped, true, "zoomed-out STEP snap succeeds even > 2 mm outside AABB when within snapRadiusPx");
  assert.match(zoomedHit.label, /C_FAR/);

  // Dense 50k-triangle mesh hits fast feature budget without stalling
  const denseN = 50000;
  const dPos = new Float32Array((denseN + 2) * 3);
  const dIdx = new Uint32Array(denseN * 3);
  for (let i = 0; i < denseN + 2; i++) { dPos[i * 3] = (i % 100) * 0.1; dPos[i * 3 + 1] = Math.floor(i / 100) * 0.01; dPos[i * 3 + 2] = (i % 7) * 0.1; }
  for (let t = 0; t < denseN; t++) { dIdx[t * 3] = t; dIdx[t * 3 + 1] = t + 1; dIdx[t * 3 + 2] = t + 2; }
  const t0 = Date.now();
  const denseFeat = ML.extractMeshFeatures({id: "dense", ref: "J_DENSE", matrix: Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), batch: {positions: dPos, indices: dIdx}});
  const elapsed = Date.now() - t0;
  assert.equal(denseFeat.truncated, true, "50k-triangle mesh triggers feature budget");
  assert.ok(denseFeat.vertices.length <= 1024 && denseFeat.edges.length <= 1024 && denseFeat.faces.length <= 256, "50k-triangle features capped cleanly");
  assert.ok(elapsed < 500, `50k-triangle feature extraction stayed fast (${elapsed} ms)`);
}

// 6.7 & 6.8 [MEDIUM/LOW] Cached inner/barrel rebuilds, yielding, visibility gating, live Q unit toggle, chips focus & stiffener X-ray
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

  const elt = (tag = "div") => {
    const node = {
      tagName: tag, style: {setProperty(k, v) { this[k] = String(v); }, removeProperty(k) { delete this[k]; }}, dataset: {}, children: [], attributes: new Map(), className: "", textContent: "",
      isConnected: true, clientWidth: 600, clientHeight: 400, hidden: false,
      classList: {toggle() {}, add() {}, remove() {}},
      get firstChild() { return this.children[0] || null; },
      get lastChild() { return this.children.at(-1) || null; },
      append(...c) { this.children.push(...c); },
      add(opt) { this.children.push(opt); },
      replaceChildren(...c) { this.children = c; },
      insertBefore(n) { this.children.unshift(n); },
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
      getAttribute(k) { return this.attributes.get(k) ?? null; },
      hasAttribute(k) { return this.attributes.has(k); },
      removeAttribute(k) { this.attributes.delete(k); },
      querySelector(sel) {
        const find = n => {
          for (const ch of n.children || []) {
            if (sel.startsWith(".") && String(ch.className || "").split(/\s+/).includes(sel.slice(1))) return ch;
            const m = /^\[data-v3d-control="([^"]+)"\]$/.exec(sel);
            if (m && ch.dataset?.v3dControl === m[1]) return ch;
            const sub = find(ch);
            if (sub) return sub;
          }
          return null;
        };
        return find(node);
      },
      addEventListener(type, fn) { if (type === "click") this.click = fn; }, removeEventListener() {},
      remove() { this.isConnected = false; }, focus() {}, contains: () => false, closest: () => null,
      getContext: k => k === "webgl2" ? gl : null
    };
    return node;
  };
  const run = jobs => { for (let n = 0; n < 400 && jobs.size; n++) for (const [id, fn] of [...jobs]) if (jobs.delete(id)) fn(); };

  install("document", {createElement: elt, createElementNS: (_, t) => elt(t), querySelector: () => null, head: elt(), visibilityState: "visible"});
  install("Option", class { constructor(text, value) { this.text = text; this.value = value; } });
  install("requestAnimationFrame", fn => { frames.set(++seq, fn); return seq; });
  install("cancelAnimationFrame", id => frames.delete(id));
  install("setTimeout", fn => { timers.set(++seq, fn); return seq; });
  install("clearTimeout", id => timers.delete(id));
  install("WafflePower", {visible: () => true, efficient: () => false, onChange: () => () => {}});
  install("ResizeObserver", class { observe() {} disconnect() {} });
  // The options popover is built by the UI kit; it loads against this document, with the shell's button and close.
  const button = text => Object.assign(elt("button"), {textContent: text ?? ""});
  install("WaffleUI", {nativeButton: text => button(text), closeButton: () => button("×"), badge: text => button(text), statusLine: text => button(text), labelBy() {}, nameTables() {}});
  const kitPath = require("../support/app-source-paths.cjs").appFile("kit.js");
  delete require.cache[require.resolve(kitPath)];
  install("WaffleUIKit", undefined);
  require(kitPath);

  try {
    const {proj, doc} = make4LayerProject();
    // Add a stiffener via a rigid-flex substack? Or test stiffener batch translucency directly via a rigid-flex board with stiffener.
    let unit = "mm", rev = 1;
    const stage = elt();
    WaffleJournal.record(proj);
    const v = V.open({doc, stage, project: proj, revision: () => rev, units: () => unit});
    run(timers); run(frames);

    // Cache check: outer-only SMD edit preserves Inner 1, Inner 2 and __barrels__ mesh array identities!
    const c1 = V.meshFor(proj, doc, rev, true);
    const in1Before = c1.layerMeshes.get("Inner 1").parts[0].positions;
    const in2Before = c1.layerMeshes.get("Inner 2").parts[0].positions;
    const barBefore = c1.layerMeshes.get("__barrels__").parts[0].positions;

    const hist = [], future = [];
    const applyEdit = (fn, label) => {
      const mark = WaffleUndoStore.mark(proj);
      fn();
      WaffleUndoStore.checkpoint(hist, future, mark, label);
      WaffleJournal.record(proj);
      rev++;
    };

    // Move outer-only SMD resistor R1 (no bores, no inner copper)
    applyEdit(() => {
      const r1 = doc.items.find(i => i.id === "r1");
      r1.x += 1;
    }, "move R1");
    const c2 = V.meshFor(proj, doc, rev, true);
    assert.strictEqual(c2.layerMeshes.get("Inner 1").parts[0].positions, in1Before, "outer SMD edit reuses cached Inner 1 mesh");
    assert.strictEqual(c2.layerMeshes.get("Inner 2").parts[0].positions, in2Before, "outer SMD edit reuses cached Inner 2 mesh");
    assert.strictEqual(c2.layerMeshes.get("__barrels__").parts[0].positions, barBefore, "outer SMD edit reuses cached plated barrels");

    // Edit Inner 1 track only: Inner 1 rebuilds, Inner 2 and __barrels__ stay cached!
    applyEdit(() => {
      const t1 = doc.items.find(i => i.id === "t-in1");
      t1.points[1][0] += 1;
    }, "edit Inner 1 track");
    const c3 = V.meshFor(proj, doc, rev, true);
    assert.notStrictEqual(c3.layerMeshes.get("Inner 1").parts[0].positions, in1Before, "Inner 1 track edit rebuilds Inner 1");
    assert.strictEqual(c3.layerMeshes.get("Inner 2").parts[0].positions, in2Before, "Inner 1 edit keeps cached Inner 2");
    assert.strictEqual(c3.layerMeshes.get("__barrels__").parts[0].positions, barBefore, "Inner 1 edit keeps cached barrels");

    // Yielding check: innerCopperSteps & barrelSteps both honor pause()
    let innerYields = 0;
    const ig = ML.innerCopperSteps(proj, doc, {}, () => true);
    while (!ig.next().done) innerYields++;
    assert.ok(innerYields > 0, "innerCopperSteps yields when pause() is true");
    let barrelYields = 0;
    const bg = ML.barrelSteps(proj, doc, {}, () => true);
    while (!bg.next().done) barrelYields++;
    assert.ok(barrelYields >= 2, "barrelSteps yields during backdrill loop when pause() is true");

    // wantLayers gated on opt.copper && opt.innerLayers, AND snapCache invalidates on standalone SMD pad edit!
    v.setOption("copper", false);
    v.setOption("silk", false);
    v.setOption("barrels", false);
    v.setOption("innerLayers", true);
    assert.equal(v.wantLayers(), false, "wantLayers is false when copper=false, silk=false, barrels=false even if innerLayers=true");
    v.command("view3d-top"); v.renderNow();
    const smdPad = {id: "pad-smd-standalone", kind: "pad", x: 6, y: 24, w: 1.2, h: 1.2, layer: "Top", shape: "rect"};
    applyEdit(() => { doc.items.push(smdPad); }, "add standalone SMD pad");
    v.refresh();
    const smdTopZ = ML.computeLayerElevations(doc, new Map(proj.library.map(d => [d.id, d]))).copper.get("Top").z1;
    const scrPad1 = M.project(v.lastMatrices.vp, [6, -24, smdTopZ], 600, 400);
    const snapPad1 = v.snapAt(scrPad1[0], scrPad1[1]);
    assert.equal(snapPad1.snapped, true, "snaps to standalone SMD pad when wantLayers() is false");
    vnear(snapPad1.point, [6, -24, smdTopZ], 1e-3, "initial standalone SMD pad snap position");
    const sceneBeforePadEdit = v.scene();
    applyEdit(() => { smdPad.x = 12; }, "move standalone SMD pad");
    v.refresh();
    assert.strictEqual(v.scene(), sceneBeforePadEdit, "scene object reused when wantLayers() is false and only standalone SMD pad moved");
    const scrPad2 = M.project(v.lastMatrices.vp, [12, -24, smdTopZ], 600, 400);
    const snapPad2 = v.snapAt(scrPad2[0], scrPad2[1]);
    assert.equal(snapPad2.snapped, true, "snapCache invalidates on built.revision change and snaps to moved SMD pad");
    vnear(snapPad2.point, [12, -24, smdTopZ], 1e-3, "moved standalone SMD pad snap reflects updated x=12");
    applyEdit(() => { doc.items = doc.items.filter(i => i.id !== "pad-smd-standalone"); }, "remove standalone SMD pad");
    v.refresh();
    v.setOption("copper", true);
    v.setOption("barrels", true);
    run(timers); run(frames);

    // Hidden board excludes board outline snaps
    v.command("view3d-top"); v.renderNow();
    v.setOption("board", false); v.renderNow();
    const cornerScr = M.project(v.lastMatrices.vp, [0, 0, ML.computeLayerElevations(doc).substrate[1]], 600, 400);
    const hiddenBoardSnap = v.snapAt(cornerScr[0], cornerScr[1]);
    assert.notEqual(hiddenBoardSnap.kind, "board-vertex", "hidden board does not snap to board corners");
    v.setOption("board", true); v.renderNow();

    // Inner-layer chips carry data-v3d-control for focus preservation & Section slider formats in current units
    v.setClip("x", 20);
    v.togglePop(true);
    const pop = v.root.children.find(c => String(c.className).includes("v3d-pop"));
    assert.ok(pop.querySelector('[data-v3d-control="inner-Inner 1"]'), "Inner 1 chip carries data-v3d-control");
    assert.ok(pop.querySelector('[data-v3d-control="inner-Inner 2"]'), "Inner 2 chip carries data-v3d-control");
    // The section slider's value (K.slider's output).
    const output = node => {
      for (const ch of node.children || []) {
        if (ch.children?.some(c => c.getAttribute?.("aria-label") === "Section position")) return ch.children.find(c => c.tagName === "output");
        const sub = output(ch); if (sub) return sub;
      }
      return null;
    };
    const numOutMm = output(pop);
    assert.match(numOutMm.value, /mm$/, "Section slider formats in mm");

    // Live Q unit toggle redraws BOTH HUD and measurement SVG overlay + Section slider without re-clicking
    v.setClip(null);
    v.toggleMeasure(true);
    const elev = ML.computeLayerElevations(doc, new Map(proj.library.map(d => [d.id, d])));
    const topZ = elev.copper.get("Top").z1;
    const sVia = M.project(v.lastMatrices.vp, [18, -10, topZ], 600, 400);
    const sPad = M.project(v.lastMatrices.vp, [25.25, -10, topZ], 600, 400); // R1 moved +1 in X
    v.measureClick(sVia[0], sVia[1]);
    v.measureClick(sPad[0], sPad[1]);
    v.renderNow();
    const svg = v.root.children.find(c => c.getAttribute("class") === "v3d-overlay");
    const hud = v.root.children.find(c => c.className === "v3d-hud");
    assert.match(hud.textContent, /mm/, "initial HUD in mm");
    assert.ok(svg.children.some(c => /mm/.test(c.textContent)), "initial SVG overlay in mm");
    // Toggle unit live (simulating Q key -> Waffle3D.refresh())
    v.setClip("x", 20);
    unit = "mil";
    v.refresh();
    assert.match(hud.textContent, /mil/, "live unit toggle updates HUD to mil");
    assert.ok(svg.children.some(c => /mil/.test(c.textContent)), "live unit toggle redraws SVG measurement overlay in mil");
    assert.match(output(pop).value, /mil$/, "live unit toggle updates open Section slider to mil");
    v.setClip(null);

    // Stiffener turns translucent in X-ray mode
    const sc = v.scene();
    const fakeStiff = {
      kind: "stiffener", name: "FR4 stiffener", side: "Bottom", color: [0.5, 0.5, 0.4],
      matrix: Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      box: [0, -10, -0.2, 10, 0, 0]
    };
    const stiffBatch = {kind: "stiffener", instances: [fakeStiff], positions: new Float32Array(9), normals: new Float32Array(9), indices: new Uint32Array([0, 1, 2]), gl: {count: 0, cap: 0}};
    sc.batches.push(stiffBatch);
    v.setOption("xray", false); v.renderNow();
    assert.equal(stiffBatch.translucent, false, "stiffener opaque when xray=false");
    v.setOption("xray", true); v.renderNow();
    assert.equal(stiffBatch.translucent, true, "stiffener becomes translucent when xray=true");
    assert.ok(fakeStiff.rgba[3] < 0.5, "stiffener alpha uses boardAlpha in X-ray mode");
    v.setOption("xray", false);
    v.close();
    run(timers); run(frames);

    // Inner layers are hidden on the board they were hidden on, in all its views, and not kept in the app's options.
    const open = (proj, doc) => { const view = V.open({doc, stage: elt(), project: proj, revision: () => 1}); run(timers); run(frames); view.renderNow(); return view; };
    const inner = view => [...new Set(view.scene().batches.filter(b => b.kind === "inner-copper" && b.gl.count).flatMap(b => b.instances.map(x => x.layerKey)))].sort();
    const stored = new Map([["atrium-3d-v1", JSON.stringify({hiddenInnerLayers: ["Inner 1"]})]]);
    install("localStorage", {getItem: k => stored.get(k) ?? null, setItem: (k, s) => stored.set(k, s), removeItem: k => stored.delete(k)});
    const other = make4LayerProject(), one = open(proj, doc), again = open(proj, doc), two = open(other.proj, other.doc);
    assert.deepEqual([inner(one), inner(two)], [["Inner 1", "Inner 2"], ["Inner 1", "Inner 2"]], "a choice stored for every board is not used");
    one.togglePop(true);
    one.root.children.find(c => String(c.className).includes("v3d-pop")).querySelector('[data-v3d-control="inner-Inner 2"]').click();
    run(timers); run(frames);
    assert.deepEqual([inner(one), inner(again)], [["Inner 1"], ["Inner 1"]]);
    two.setOption("edge", false); two.renderNow();
    assert.deepEqual(inner(two), ["Inner 1", "Inner 2"]);
    assert.equal(JSON.parse(stored.get("atrium-3d-v1")).hiddenInnerLayers, undefined);
    for (const view of [one, again, two]) view.close();
    const later = open(proj, doc);
    assert.deepEqual(inner(later), ["Inner 1"], "opened again, the board has the layers it was left with");
    later.close();

    // Snapping goes by them too, also when a layer is hidden after the pointer was there.
    {
      const {proj: p4, doc: d4} = make4LayerProject(), view = open(p4, d4);
      view.setOption("xray", true); view.camera({pitch: 20}); view.renderNow();
      const seen = key => { const t = ML.extractSnapTargets(p4, d4, {includeInner: true, includeComponents: false}).points.find(p => p.kind === "via" && p.layer === key); return view.snapAt(...M.project(view.lastMatrices.vp, t.point, 600, 400)).target?.layer; };
      view.zoom?.(0.05, ...M.project(view.lastMatrices.vp, [18, -10, 0.8], 600, 400)); view.renderNow();
      assert.deepEqual([seen("Inner 1"), seen("Inner 2")], ["Inner 1", "Inner 2"]);
      view.togglePop(true);
      view.root.children.find(c => String(c.className).includes("v3d-pop")).querySelector('[data-v3d-control="inner-Inner 2"]').click();
      assert.equal(seen("Inner 1"), "Inner 1"); assert.notEqual(seen("Inner 2"), "Inner 2", "a hidden layer is not measured to");
      view.setOption("xray", false); view.close();
    }

    // A pad on the far side of a thin flex is behind it: the point measured is the one under the pointer.
    for (const [thickness, pitch] of [[0.05, 85], [0.05, 45], [0.3, 85], [0.3, 45]]) {
      const thin = A.project("Thin"), board = thin.documents.find(d => d.kind === "pcb");
      board.outline = [[0, 0], [40, 0], [40, 20], [0, 20]]; board.stackup = ST.build(["Signal", "Signal"]);
      board.stackup.layers.find(l => l.type === "Dielectric").thickness = thickness;
      board.items.push({id: "p", kind: "pad", x: 20, y: 10, w: 1, h: 1, layer: "Bottom", shape: "rect"});
      const view = open(thin, board);
      view.camera({pitch}); view.renderNow();
      const pad = ML.extractSnapTargets(thin, board, {includeComponents: false}).points.find(p => p.kind === "pad");
      const aim = () => view.snapAt(...M.project(view.lastMatrices.vp, pad.point, 600, 400));
      const seen = aim();
      assert.equal(seen.snapped, false, thickness + " mm at " + pitch + " degrees snaps to " + seen.label);
      assert.ok(seen.point[2] > pad.point[2] + thickness, "the top of the board");
      view.setOption("xray", true); view.renderNow();
      assert.equal(aim().kind, "pad", "X-ray reaches it");
      view.setOption("xray", false); view.camera({pitch: -pitch}); view.renderNow();
      assert.equal(aim().kind, "pad", "from its own side too");
      // It is in view through a translucent board, without the board, and where a section takes away what stands before it.
      view.camera({pitch}); view.renderNow(); assert.equal(aim().snapped, false);
      for (const [name, value, back] of [["boardOpacity", 0.5, 1], ["board", false, true]]) {
        view.setOption(name, value); view.renderNow(); assert.equal(aim().kind, "pad", name + " " + value);
        view.setOption(name, back); view.renderNow(); assert.equal(aim().snapped, false);
      }
      if (thickness === 0.3 && pitch === 45) {
        view.camera({yaw: 0}); view.setClip("x", 20.05); view.renderNow();
        assert.equal(aim().kind, "pad", "through the section"); view.setClip("x", 30); view.renderNow(); assert.equal(aim().snapped, false, "the section is elsewhere");
        view.setClip(null);
      }
      // A stiffener over the pad hides it from its own side.
      view.camera({pitch: -pitch}); view.renderNow(); assert.equal(aim().kind, "pad");
      const z = pad.point[2] - 0.1, positions = Float32Array.from([15, -15, z, 25, -15, z, 25, -5, z, 15, -5, z]), stiffener = {kind: "stiffener", positions, normals: new Float32Array(12), indices: Uint32Array.of(0, 1, 2, 0, 2, 3)};
      stiffener.instances = [{kind: "stiffener", batch: stiffener, box: [15, -15, z, 25, -5, z], matrix: Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)}];
      view.scene().batches.push(stiffener);
      assert.equal(aim().snapped, false, "behind a stiffener");
      view.close();
    }

    // However many targets the board hides, the one in view is found, and the board is gone through once for all of them.
    {
      const thin = A.project("Many"), board = thin.documents.find(d => d.kind === "pcb");
      board.outline = [[0, 0], [40, 0], [40, 20], [0, 20]]; board.stackup = ST.build(["Signal", "Signal"]);
      board.stackup.layers.find(l => l.type === "Dielectric").thickness = 0.1;
      for (let i = 0; i < 60; i++) board.items.push({id: "p" + i, kind: "pad", x: 19 + i % 20 * 0.1, y: 0.1 + Math.floor(i / 20) * 0.1, w: 0.05, h: 0.05, layer: "Top", shape: "rect"});
      const view = open(thin, board);
      view.command("view3d-bottom"); view.camera({pitch: -80}); view.renderNow();
      let reads = 0;
      const most = view.scene().batches.filter(b => b.kind === "board").sort((a, b) => b.indices.length - a.indices.length)[0], {indices} = most;
      Object.defineProperty(most, "indices", {get() { reads++; return indices; }, configurable: true});
      const seen = view.snapAt(...M.project(view.lastMatrices.vp, [20, 0, 0], 600, 400));
      assert.match(seen.label, /^Board edge \(Bottom\)$/);
      assert.ok(reads <= 2, "the board was read " + reads + " times: for the point under the pointer, and for what it hides");
      view.close();
    }

    // The point taken on a round outline is on the arc, not on a chord of its picture; so too on the regions of a rigid-flex board.
    for (const split of [false, true]) {
      const p = A.project("Round"), board = p.documents.find(d => d.kind === "pcb"), BS = WaffleBoardShape;
      board.stackup = JSON.parse(JSON.stringify(ST.preset("4"))); delete board.stackup.derived;
      BS.apply(board, {contour: [BS.line([0, 0], [30, 0]), BS.arc([30, 10], 10, -90, 90, true), BS.line([30, 20], [0, 20]), BS.line([0, 20], [0, 0])], cutouts: []}, "test");
      if (split) {
        board.stackup.substacks = [{id: "flex", name: "Flex", flex: true, layers: ST.flexLayers(["Top", "Bottom"], board.stackup.layers.filter(ST.isCopper))}];
        ST.splitRegion(board, {a: [15, -1], b: [15, 21]});
        ST.assignStack(board, WaffleRigidFlex.regions(board).find(g => WaffleRigidFlex.geometry.inside([30, 10], g.points)).id, "flex");
      }
      const view = open(p, board);
      view.command("view3d-top"); view.renderNow();
      const top = ML.extractSnapTargets(p, board).edges.filter(e => e.layer === "Top" && e.on && e.a[0] > 31);
      assert.ok(top.length > 3, "the arc is known as one");
      for (const e of top.slice(1, 4)) {
        const hit = view.snapAt(...M.project(view.lastMatrices.vp, [0, 1, 2].map(k => (e.a[k] + e.b[k]) / 2), 600, 400));
        assert.equal(hit.kind, "board-edge"); near(Math.hypot(hit.point[0] - 30, hit.point[1] + 10), 10, 1e-6, "on the arc" + (split ? " of a region" : ""));
      }
      view.close();
    }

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

// 7. Regressions: switchable footprintName in readFootprint & fallback triangulation without WaffleSTEP
{
  const proj = A.project("SwitchableFP3D");
  const doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  doc.stackup = ST.preset("4");
  const multiDef = {
    id: "def-multi-fp", name: "MULTI", prefix: "J",
    footprint: {name: "FP_DEFAULT", pads: [{number: "1", x: 0, y: 0, w: 1.6, h: 1.6, drill: 0.8, shape: "round", layer: "Multi", plated: true}], shapes: []},
    footprints: [
      {name: "FP_DEFAULT", pads: [{number: "1", x: 0, y: 0, w: 1.6, h: 1.6, drill: 0.8, shape: "round", layer: "Multi", plated: true}], shapes: []},
      {name: "FP_ALT", pads: [{number: "1", x: 8, y: 0, w: 2.0, h: 2.0, drill: 1.0, shape: "round", layer: "Multi", plated: true}], shapes: []}
    ]
  };
  proj.library.push(multiDef);
  doc.items.push(
    {id: "j-alt", kind: "part", def: "def-multi-fp", footprintName: "FP_ALT", ref: "J1", x: 10, y: 15, angle: 0, layer: "Top", pinNets: {"1": "SIG"}},
    {id: "poly-in1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[2, 2], [38, 2], [38, 28], [2, 28]]}
  );
  const defs = new Map(proj.library.map(d => [d.id, d]));

  // 7a. Switchable footprintName resolves FP_ALT barrel at x = 10 + 8 = 18 (not default x = 10)
  const pf = ML.collectPlatedFeatures(proj, doc, {defs});
  assert.equal(pf.barrels.length, 1);
  near(pf.barrels[0].x, 18, 1e-4, "switchable footprintName resolves alternate PTH barrel X");
  near(pf.barrels[0].drill, 1.0, 1e-4, "switchable footprintName resolves alternate PTH drill");

  // 7b. Fallback triangulation when WaffleSTEP is absent must emit valid full-area triangles for solids, polygons with holes, and annular vias
  const savedSTEP = globalThis.WaffleSTEP;
  try {
    globalThis.WaffleSTEP = undefined;
    const topCapMetrics = part => {
      const {positions: p, normals: n, indices: idx} = part;
      const vCount = p.length / 3;
      let topTris = 0, topArea = 0;
      for (let i = 0; i < idx.length; i += 3) {
        const a = idx[i], b = idx[i + 1], c = idx[i + 2];
        assert.ok(a < vCount && b < vCount && c < vCount && a !== b && b !== c && a !== c, "fallback triangle indices must be valid and distinct");
        if (n[a * 3 + 2] > 0.5 && n[b * 3 + 2] > 0.5 && n[c * 3 + 2] > 0.5) {
          topTris++;
          const ax = p[a * 3], ay = p[a * 3 + 1], bx = p[b * 3], by = p[b * 3 + 1], cx = p[c * 3], cy = p[c * 3 + 1];
          topArea += 0.5 * ((bx - ax) * (cy - ay) - (by - ay) * (cx - ax));
        }
      }
      return {topTris, topArea};
    };
    const inner = ML.buildInnerCopperMeshes(proj, doc, {defs});
    const in1Part = inner.parts.find(p => p.layerKey === "Inner 1");
    assert.ok(in1Part && in1Part.indices.length >= 6, "fallback triangulation emits inner copper triangles without WaffleSTEP");
    assert.ok(in1Part.indices.some(idx => idx > 0), "fallback triangulation indices must not collapse to all zeros");
    topCapMetrics(in1Part);

    // Polygon with centered square cutout + second triangle cutout (plane antipads) and annular through-via pad
    const holeProj = A.project("FallbackHoles3D");
    const holeDoc = holeProj.documents.find(d => d.kind === "pcb");
    holeDoc.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
    holeDoc.stackup = ST.preset("4");
    holeDoc.items.push(
      {
        id: "plane-cutouts", kind: "polygon", layer: "Inner 1", net: "GND",
        points: [[0, 0], [40, 0], [40, 30], [0, 30]],
        holes: [
          [[14, 10], [26, 10], [26, 20], [14, 20]],       // centered 12x10 rectangle (120 mm^2)
          [[4, 4], [10, 4], [7, 10]]                       // 6x6/2 = 18 mm^2 triangle hole
        ]
      },
      {id: "via-annular", kind: "via", x: 20, y: 15, diameter: 1.0, drill: 0.4, fromLayer: "Top", toLayer: "Bottom", net: "SIG"}
    );
    const planeOnly = ML.buildInnerCopperMeshes(holeProj, holeDoc, {layerKeys: ["Inner 1"], includeVias: false, includePads: false});
    const planeStats = topCapMetrics(planeOnly.parts[0]);
    // 4 outer + 4 rect hole + 3 tri hole + 2*2 bridge verts - 2 = 13 top-cap triangles; area = 1200 - 120 - 18 = 1062 mm^2
    assert.equal(planeStats.topTris, 13, "polygon with 2 cutouts emits full 13 top-cap triangles without WaffleSTEP");
    near(planeStats.topArea, 1062, 1e-4, "polygon with 2 cutouts preserves exact net copper area");

    const viaOnly = ML.buildInnerCopperMeshes(holeProj, holeDoc, {layerKeys: ["Inner 2"], includePours: false, includePads: false});
    const viaStats = topCapMetrics(viaOnly.parts[0]);
    // 20-gon outer pad + 16-gon drill hole -> 20 + 16 = 36 top-cap triangles
    const expectedViaArea = 20 * 0.5 * 0.5 * 0.5 * Math.sin(2 * Math.PI / 20) - 16 * 0.5 * 0.2 * 0.2 * Math.sin(2 * Math.PI / 16);
    assert.equal(viaStats.topTris, 36, "annular through-via emits full 36 top-cap triangles without WaffleSTEP");
    near(viaStats.topArea, expectedViaArea, 1e-5, "annular through-via preserves exact annular area");
  } finally {
    globalThis.WaffleSTEP = savedSTEP;
  }
}

// The document builder (no ResolvedGeometry) draws a pad on an inner layer with its pad stack's Mid row, as
// WaffleResolvedLand.effective resolves it, not with the outer-layer size. It called
// WafflePCBAppearance.effectivePad, which that module never exported, so every pad took its outer size.
{
  const proj = A.project("PadStack3D"), doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  doc.stackup = ST.preset("4");
  doc.items.push({id: "ps", kind: "pad", x: 20, y: 15, w: 1.0, h: 1.0, drill: 0.4, plated: true, layer: "Multi", shape: "round",
    stackMode: "tmb", padStack: {Mid: {w: 3.0, h: 3.0, shape: "round"}}});
  const part = ML.buildInnerCopperMeshes(proj, doc, {layerKeys: ["Inner 1"], includeVias: false, includePours: false}).parts.find(x => x.layerKey === "Inner 1");
  assert.ok(part, "the inner layer has a mesh for the pad");
  const b = meshBounds(part);
  near(b[3] - b[0], 3.0, 1e-3, "the pad on Inner 1 is drawn with its pad stack's Mid row (3 mm), not its outer size (1 mm)");
}

console.log("PASS view3d-measure-layers: stackup Z elevations, inner copper layers, plated/blind/buried/backdrilled/slotted barrels, NPTH exclusion, 3D snapping, viewer integration and all PR review regressions.");
