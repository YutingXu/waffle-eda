"use strict";
// Altium export fidelity and library export tests (Part of #239 / #279):
//   1. .PcbDoc export keeps STEP bodies (native model3d & hoisted blobs), custom pads,
//      dimensions (linear, aligned, radial, angular), via stacks (TMB & full), backdrills,
//      component classes and internal plane layers.
//   2. Binary .SchLib and .PcbLib export (MS-CFB), including multi-part symbols, De Morgan
//      alternate views, pin swap groups, pin maps, SPICE/IBIS models, long SectionKeys names,
//      slotted/roundrect/TMB/custom pads, regions, keepouts, extruded & embedded STEP bodies,
//      and paired round-trip through WaffleAltiumIO + WaffleLibraryImportAltium + WaffleTranslators.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const appFile = require("../support/app-source-paths.cjs").appFile;
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
require("../../app/shared/encoding-crypto/vendor/zipjs-deflate.js");
for (const name of [
  "model", "parts", "sch-objects", "sch-curves", "hierarchy", "board-shape", "board-shape-sources",
  "stackup", "query", "viastack", "rooms", "component-classes", "pcb-pours", "polygon-pour",
  "net-intent", "signals", "rules", "project-rules", "altium-rule-conversion", "import-rules", "pcb-text-rich", "pcb-text",
  "pcb-draw", "pcb-appearance", "zip", "sha256", "base64", "library-pairing", "library-store",
  "import-link", "source-file", "sch-import", "altium-rules", "pcb-import", "library-import-altium",
  "sexpr", "import-formats", "io", "altium-library-export", "sch-appearance", "altium-export",
  "translator-table", "translator-registry", "translator-provenance", "translator-exports", "translators"
]) require(appFile(name + ".js"));
const oracle = require("../e2e/altium-oracle.cjs");
const A = Waffle, X = WaffleAltiumExport;
const near = (a, b, tol = 2e-4) => Math.abs(a - b) <= tol;
const nearP = (p, q, tol = 2e-4) => near(p[0], q[0], tol) && near(p[1], q[1], tol);
const CFB_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const sampleStep = fs.readFileSync(path.join(__dirname, "../fixtures/mcad/tray.step"), "utf8");

// ------------------------------------------------------------------ 1. .PcbDoc export fidelity
{
  const p = A.project("FidelityBoard");
  const board = p.documents.find(d => d.kind === "pcb");
  board.outline = [[0, 0], [80, 0], [80, 60], [0, 60]];

  // 6-layer stackup with TWO internal Plane layers interleaved with TWO internal Signal layers
  board.stackup = {
    version: 1,
    layers: [
      {type: "Overlay", name: "Top Overlay", material: "", thickness: 0},
      {type: "Solder Mask", name: "Top Solder", material: "Solder Resist", thickness: .01016, dk: 3.5},
      {type: "Signal", name: "Top Layer", material: "Copper", thickness: .035, key: "Top"},
      {type: "Dielectric", name: "Dielectric 1", material: "FR-4", thickness: .2, dielectric: "Prepreg", dk: 4.4},
      {type: "Plane", name: "GND Plane", material: "Copper", thickness: .035, key: "Inner 1", pullback: .5, planeNet: "GND"},
      {type: "Dielectric", name: "Dielectric 2", material: "FR-4", thickness: .4, dielectric: "Core", dk: 4.6},
      {type: "Signal", name: "Inner Signal 1", material: "Copper", thickness: .035, key: "Inner 2"},
      {type: "Dielectric", name: "Dielectric 3", material: "FR-4", thickness: .4, dielectric: "Prepreg", dk: 4.4},
      {type: "Plane", name: "PWR Plane", material: "Copper", thickness: .035, key: "Inner 3", pullback: .35, planeNet: "3V3"},
      {type: "Dielectric", name: "Dielectric 4", material: "FR-4", thickness: .4, dielectric: "Core", dk: 4.6},
      {type: "Signal", name: "Inner Signal 2", material: "Copper", thickness: .035, key: "Inner 4"},
      {type: "Dielectric", name: "Dielectric 5", material: "FR-4", thickness: .2, dielectric: "Prepreg", dk: 4.4},
      {type: "Signal", name: "Bottom Layer", material: "Copper", thickness: .035, key: "Bottom"},
      {type: "Solder Mask", name: "Bottom Solder", material: "Solder Resist", thickness: .01016, dk: 3.5},
      {type: "Overlay", name: "Bottom Overlay", material: "", thickness: 0}
    ],
    drillPairs: [{from: "Top", to: "Inner 1"}, {from: "Top", to: "Bottom"}]
  };

  // Split plane polygons on the authored Plane layers + a plane void
  board.items.push(
    {id: "plane-gnd", kind: "polygon", layer: "Inner 1", net: "GND", name: "GND_PLANE", points: [[1, 1], [79, 1], [79, 59], [1, 59]], boardClearance: .5},
    {id: "plane-3v3", kind: "polygon", layer: "Inner 3", net: "3V3", name: "PWR_3V3", points: [[1, 1], [40, 1], [40, 59], [1, 59]], boardClearance: .35},
    {id: "plane-void", kind: "graphic", layer: "Inner 1", planeVoid: true, keepout: true, width: .25, points: [[10, 10], [20, 10], [20, 20]]}
  );

  // Component with L-shaped SMD custom pad, through-hole custom pad, full-stack pad, footprint dimension, and hoisted STEP model3d
  const lPoly = [[-1.5, -1.5], [1.5, -1.5], [1.5, -0.3], [-0.3, -0.3], [-0.3, 1.5], [-1.5, 1.5]];
  const thPoly = [[-1.2, -1.0], [1.2, -1.0], [1.5, 0], [1.2, 1.0], [-1.2, 1.0]];
  const defCustom = {
    id: "def-custom", name: "CustomIC", prefix: "U", value: "CustomIC",
    parameters: {ComponentClass: "AnalogFrontEnd"},
    model3d: {file: "tray.step", stepText: sampleStep, offset: [0.5, -0.25, 0.1], rotation: [0, 0, 90], height: 2.2},
    footprint: {
      name: "CUSTOM_FP",
      pads: [
        {number: "1", x: -4, y: 0, w: 3, h: 3, shape: "custom", poly: lPoly, layer: "Top", angle: 15, maskExpansion: .05, pasteExpansion: -.02},
        {number: "2", x: 4, y: 0, w: 2.7, h: 2, shape: "custom", poly: thPoly, drill: .8, layer: "Multi", plated: true},
        {number: "3", x: 0, y: 4, w: 1.8, h: 1.8, drill: .6, shape: "round", layer: "Multi", stackMode: "full",
          padStack: {Top: {w: 1.8, h: 1.8, shape: "round"}, "Inner 2": {w: 1.4, h: 1.4, shape: "rect"}, "Inner 4": {w: 1.3, h: 1.3, shape: "round"}, Bottom: {w: 1.6, h: 1.6, shape: "round"}}}
      ],
      shapes: [{kind: "path", style: "silk", layer: "Silk", width: .15, closed: true, points: [[-6, -5], [6, -5], [6, 5], [-6, 5]]}]
    }
  };
  p.library.push(defCustom);
  // Hoist model3d into project.blobs to verify blob resolution in exportProject/exportBoard.
  const hoisted = WaffleLibraryStore.hoistAll(p);
  assert.equal(hoisted.models, 1, "model3d hoisted to project.blobs");
  assert.ok(defCustom.model3d.sha256 && !defCustom.model3d.stepText);

  board.items.push(
    {id: "u1", kind: "part", def: defCustom.id, ref: "U1", value: "CustomIC", x: 25, y: 25, angle: 90, layer: "Top", pinNets: {"1": "GND", "2": "3V3", "3": "SIG"}},
    {id: "u2", kind: "part", def: defCustom.id, ref: "U2", value: "CustomIC", x: 55, y: 25, angle: 0, layer: "Bottom", pinNets: {"1": "GND", "2": "3V3", "3": "SIG"}}
  );

  // Via stacks (TMB, full, blind/microvia, backdrill, IPC-4761)
  board.items.push(
    {id: "v-tmb", kind: "via", x: 15, y: 40, diameter: .8, drill: .3, layer: "Multi", net: "SIG", shape: "octagon",
      stackMode: "tmb", padStack: {Top: {diameter: .8}, Mid: {diameter: .65, shape: "rect"}, Bottom: {diameter: .75}},
      ipc4761: "VII", ipcSides: "both", viaInPad: true},
    {id: "v-full", kind: "via", x: 20, y: 40, diameter: .9, drill: .35, layer: "Multi", net: "GND",
      stackMode: "full", padStack: {Top: {diameter: .9}, "Inner 2": {diameter: .7}, "Inner 4": {diameter: .6}, Bottom: {diameter: .85}}},
    {id: "v-blind", kind: "via", x: 25, y: 40, diameter: .45, drill: .15, layer: "Multi", fromLayer: "Top", toLayer: "Inner 1", net: "SIG", microvia: true},
    {id: "v-bd", kind: "via", x: 30, y: 40, diameter: .7, drill: .3, layer: "Multi", net: "SIG",
      backdrill: {from: "bottom", toLayer: "Inner 1", stubMax: .25, diameter: .5}}
  );

  // Dimensions (all 4 types: linear H/V, aligned, radial, angular)
  board.items.push(
    WafflePCBDraw.dimensionItem("linear", [[0, 0], [80, 0]], {dir: "h", offset: -6, units: "mm", precision: 2, textHeight: 1.2, layer: "Mechanical 2"}),
    WafflePCBDraw.dimensionItem("linear", [[80, 0], [80, 60]], {dir: "v", offset: 6, units: "mil", precision: 1, textHeight: 1.0, layer: "Mechanical 2"}),
    WafflePCBDraw.dimensionItem("aligned", [[10, 10], [30, 25]], {offset: -4, units: "mm", precision: 2, textHeight: 1.0, layer: "Mechanical 2"}),
    WafflePCBDraw.dimensionItem("radial", [[40, 30], [45, 30]], {units: "mm", precision: 2, textHeight: 1.0, layer: "Mechanical 2"}),
    WafflePCBDraw.dimensionItem("angular", [[40, 45], [50, 45], [40, 55]], {radius: 7, reflex: true, precision: 1, textHeight: 1.0, layer: "Mechanical 2"})
  );

  // Component classes (user-defined + parameter-driven AnalogFrontEnd)
  board.componentClasses = {Drivers: ["U1", "U2"], Primary: ["U1"]};

  const frozen = JSON.stringify(p);
  const out = X.exportProject(p);
  assert.equal(JSON.stringify(p), frozen, "exportProject must not mutate project");

  const pcbFile = out.files.find(f => /\.pcbdoc$/i.test(f.name));
  const stepSidecars = out.files.filter(f => /\.step$/i.test(f.name));
  assert.equal(stepSidecars.length, 1, "one deduplicated STEP sidecar emitted for hoisted model3d");
  assert.equal(stepSidecars[0].content, sampleStep);

  const pcbText = pcbFile.content;
  // Planes: LAYER39 & LAYER40 with pullback & net names, no mid-layer fallback warning
  assert.match(pcbText, /\|LAYER39NAME=GND Plane\|/);
  assert.match(pcbText, /\|LAYER39PULLBACKDISTANCE=/);
  assert.match(pcbText, /\|PLANE1NETNAME=GND\|/);
  assert.match(pcbText, /\|LAYER40NAME=PWR Plane\|/);
  assert.match(pcbText, /\|PLANE2NETNAME=3V3\|/);
  assert.match(pcbText, /\|RECORD=Polygon\|[^\r\n]*\|LAYER=PLANE1\|POLYGONTYPE=Split Plane\|/);
  assert.match(pcbText, /\|RECORD=Polygon\|[^\r\n]*\|LAYER=PLANE2\|POLYGONTYPE=Split Plane\|/);
  assert.ok(!out.diagnostics.some(m => /Plane layers export as signal/.test(m)), "no plane fallback warning");

  // Custom pads: companion Regions emitted, no rectangle-approximation warning
  assert.match(pcbText, /\|WAFFLE\.CUSTOMPAD=cp1\|/);
  assert.ok(!out.diagnostics.some(m => /Custom-shaped pads export as rectangles/.test(m)), "no custom pad approximation warning");

  // Dimensions: 5 native RECORD=Dimension records, zero exploded-dimension warning
  assert.equal(pcbText.match(/\|RECORD=Dimension\|/g)?.length, 5, "all 5 dimensions written as RECORD=Dimension");
  assert.ok(!out.diagnostics.some(m => /Dimensions export as lines and text/.test(m)), "no dimension explosion warning");

  // Via stacks & backdrills: real Altium LAYERPAIR* + backdrill fields, zero nominal-diameter warning
  assert.match(pcbText, /\|LAYERPAIR\d+LOW=TOP\|LAYERPAIR\d+HIGH=PLANE1\|/);
  assert.match(pcbText, /\|BACKDRILLPAIRCOUNT=1\|BACKDRILLPAIR0FROM=Bottom\|BACKDRILLPAIR0TOLAYER=PLANE1\|/);
  assert.match(pcbText, /\|DIAMETERSTACKMODE=1\|/);
  assert.match(pcbText, /\|SOLDERMASKEXPANSIONMODE=Manual\|SOLDERMASKEXPANSION_MANUAL=[^|]+\|PASTEMASKEXPANSIONMODE=Manual\|PASTEMASKEXPANSION_MANUAL=/,
    "manual expansions use the property names Altium writes");
  assert.match(pcbText, /\|DIAMETERSTACKMODE=2\|/);
  assert.match(pcbText, /\|BACKDRILL=TRUE\|BACKDRILLFROM=Bottom\|BACKDRILLTOLAYER=PLANE1\|/);
  assert.ok(!out.diagnostics.some(m => /Via stacks \(per-layer lands, back-drill\) export at the nominal diameter/.test(m)), "no via stack loss warning");

  // Component classes (KIND=1): Drivers, Primary, and parameter-driven AnalogFrontEnd
  assert.match(pcbText, /\|RECORD=Class\|NAME=Drivers\|KIND=1\|SUPERCLASS=FALSE\|M0=U1\|M1=U2\|/);
  assert.match(pcbText, /\|RECORD=Class\|NAME=Primary\|KIND=1\|SUPERCLASS=FALSE\|M0=U1\|/);
  assert.match(pcbText, /\|RECORD=Class\|NAME=AnalogFrontEnd\|KIND=1\|SUPERCLASS=FALSE\|M0=U1\|M1=U2\|/);

  // STEP bodies: 2 ComponentBody records referencing the sidecar with 36-char GUID MODELID
  assert.equal(pcbText.match(/\|RECORD=ComponentBody\|/g)?.length, 2, "two STEP ComponentBody records");
  assert.match(pcbText, /\|MODEL\.MODELTYPE=1\|/);
  assert.match(pcbText, /\|MODELID=\{[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\}\|/);

  // Independent oracle check on the ASCII .PcbDoc
  const parsedOracle = oracle.readBoard(pcbFile.bytes);
  assert.equal(parsedOracle.components.length, 2);
  assert.equal(parsedOracle.vias.length, 4);
  assert.ok(parsedOracle.regions.length >= 6, "oracle sees custom pad copper regions");

  // Full Waffle re-import round trip
  const backRead = WaffleAltiumIO.read(pcbFile.name, pcbFile.bytes);
  const back = backRead.documents[0];
  const backDefs = new Map(backRead.library.map(d => [d.id, d]));

  // Verify plane layers round-tripped
  const backPlanes = back.stackup.layers.filter(l => l.type === "Plane");
  assert.equal(backPlanes.length, 2, "both internal plane layers preserved");
  assert.equal(backPlanes[0].planeNet, "GND");
  assert.ok(near(backPlanes[0].pullback, .5, 1e-3));
  assert.equal(backPlanes[1].planeNet, "3V3");
  assert.ok(near(backPlanes[1].pullback, .35, 1e-3));
  assert.equal(back.items.filter(i => i.kind === "polygon" && i.powerPlane).length, 2, "both split plane polygons preserved");
  assert.equal(back.stackup.drillPairs.some(pr => pr.from === "Top" && pr.to === "Inner 1"), true, "non-through drill pair preserved");

  // Verify custom pads round-tripped without duplicate stray graphics
  const backU1 = back.items.find(i => i.kind === "part" && i.ref === "U1");
  const backU1Fp = backDefs.get(backU1.def).footprint;
  const backPad1 = backU1Fp.pads.find(q => q.number === "1");
  const backPad2 = backU1Fp.pads.find(q => q.number === "2");
  const backPad3 = backU1Fp.pads.find(q => q.number === "3");
  assert.equal(backPad1.shape, "custom", "SMD custom pad round-trips as custom");
  assert.equal(backPad1.poly.length, lPoly.length);
  lPoly.forEach((pt, idx) => assert.ok(nearP(backPad1.poly[idx], pt, 1e-3), "SMD custom pad vertex " + idx));
  assert.equal(backPad2.shape, "custom", "TH custom pad round-trips as custom");
  assert.equal(backPad2.plotLand, undefined, "TH custom pad does not leak plotLand: true");
  assert.equal(backPad2.poly.length, thPoly.length);
  assert.ok(near(backPad2.drill, .8, 1e-3));
  assert.equal(backPad3.stackMode, "full", "full padstack pad round-trips");
  assert.ok(near(backPad3.padStack["Inner 2"].w, 1.4, 1e-3), "full padstack Inner 2 preserved");
  assert.ok(near(backPad3.padStack["Inner 4"].w, 1.3, 1e-3), "full padstack Inner 4 preserved");
  assert.ok(!backU1Fp.shapes.some(s => s.fill), "no duplicate stray copper region left on footprint");

  // Verify dimensions round-tripped
  const backDims = back.items.filter(i => i.kind === "graphic" && i.dimension);
  assert.equal(backDims.length, 5, "all 5 dimensions round-trip");
  assert.deepEqual(backDims.map(d => d.dimension.type).sort(), ["aligned", "angular", "linear", "linear", "radial"]);
  const backAng = backDims.find(d => d.dimension.type === "angular");
  assert.equal(backAng.dimension.reflex, true);
  assert.ok(near(backAng.dimension.radius, 7, 1e-3));

  // Verify via stacks & backdrills round-tripped
  const backVias = back.items.filter(i => i.kind === "via");
  const backTmb = backVias.find(v => v.stackMode === "tmb");
  assert.ok(backTmb && backTmb.shape === "octagon" && backTmb.ipc4761 === "VII" && backTmb.viaInPad === true);
  assert.ok(near(backTmb.padStack.Mid.diameter, .65, 1e-3) && backTmb.padStack.Mid.shape === "rect");
  const backFull = backVias.find(v => v.stackMode === "full");
  assert.ok(backFull && near(backFull.padStack["Inner 2"].diameter, .7, 1e-3) && near(backFull.padStack["Inner 4"].diameter, .6, 1e-3));
  const backBlind = backVias.find(v => v.microvia === true);
  assert.ok(backBlind && backBlind.fromLayer === "Top" && backBlind.toLayer === "Inner 1");
  const backBd = backVias.find(v => v.backdrill);
  assert.ok(backBd && backBd.backdrill.from === "bottom" && backBd.backdrill.toLayer === "Inner 1");
  assert.ok(near(backBd.backdrill.diameter, .5, 1e-3) && near(backBd.backdrill.stubMax, .25, 1e-3));

  // Verify component classes round-tripped
  assert.deepEqual(back.componentClasses.Drivers, ["U1", "U2"]);
  assert.deepEqual(back.componentClasses.Primary, ["U1"]);
  assert.deepEqual(back.componentClasses.AnalogFrontEnd, ["U1", "U2"]);

  // Verify STEP bodies round-tripped on both Top and Bottom parts
  assert.equal(back.items.filter(i => i.kind === "part" && i.bodies3d?.length === 1).length, 2);
  assert.equal(back.bodyModels.length, 1);
  assert.equal(back.bodyModels[0].file, "tray.step");

  console.log("PASS .PcbDoc export fidelity: STEP bodies (hoisted model3d), custom pads, 5 dimensions, via stacks, backdrills, component classes, and 2 internal planes round-trip cleanly");
}

// ------------------------------------------------------------------ 2. Binary .SchLib & .PcbLib export
{
  const p = A.project("LibSuite");
  const customPoly = [[-1, -1], [1, -1], [1, 0], [0, 0], [0, 1], [-1, 1]];
  const longName = "VeryLongComponentName/With:Special*Chars_Exceeding31Bytes_01";
  const longFp = "FP_LongFootprintName/With:Invalid*CFB_Chars_Exceeding31Bytes";

  const def1 = {
    id: "comp-1", name: longName, description: "Dual gate op-amp with De Morgan & SPICE",
    prefix: "U", value: "OPA2333", componentKind: "standardNoBom",
    footprintName: longFp,
    pinMap: {"1": ["1", "9"], "2": ["2"]},
    parameters: {MPN: "OPA2333AIDR", Manufacturer: "TI", Datasheet: "https://example.com/opa2333.pdf"},
    models: [{
      type: "SIM", name: "OPA2333_SIM", current: true, description: "SPICE macro model",
      dataFiles: [{entity: "OPA2333.ckt", kind: "CKT"}],
      pinMap: {"1": ["IN+"], "2": ["IN-"], "3": ["OUT"]},
      parameters: {KIND: "General", SUBKIND: "Spice Subcircuit", NETLIST: "@DESIGNATOR %1 %2 %3 @MODEL"}
    }],
    symbol: {
      parts: 2, alternate: true,
      pins: [
        {number: "1", name: "IN+", x: -7.62, y: -2.54, electrical: 0, part: 1, swapGroup: "IN"},
        {number: "2", name: "IN-", x: -7.62, y: 2.54, electrical: 0, part: 1, swapGroup: "IN"},
        {number: "3", name: "OUT", x: 7.62, y: 0, electrical: 2, part: 1},
        {number: "5", name: "IN+B", x: -7.62, y: -2.54, electrical: 0, part: 2, swapGroup: "INB"},
        {number: "6", name: "IN-B", x: -7.62, y: 2.54, electrical: 0, part: 2, swapGroup: "INB"},
        {number: "7", name: "OUTB", x: 7.62, y: 0, electrical: 2, part: 2},
        {number: "4", name: "GND", x: 0, y: 5.08, electrical: 7, part: 0, hidden: true},
        {number: "8", name: "VCC", x: 0, y: -5.08, electrical: 7, part: 0}
      ],
      shapes: [
        {kind: "path", style: "body", closed: true, fill: true, part: 1, alt: false, points: [[-5.08, -5.08], [5.08, 0], [-5.08, 5.08]]},
        {kind: "path", style: "body", closed: true, fill: true, part: 1, alt: true, points: [[-5.08, -3.81], [5.08, -3.81], [5.08, 3.81], [-5.08, 3.81]]},
        {kind: "path", style: "body", closed: true, fill: true, part: 2, alt: false, points: [[-5.08, -5.08], [5.08, 0], [-5.08, 5.08]]},
        {kind: "path", style: "pin", part: 1, points: [[-7.62, -2.54], [-5.08, -2.54]]},
        {kind: "circle", x: 0, y: 0, r: 1.27, part: 1, alt: true},
        {kind: "text", x: 0, y: -6.35, text: "AMP", part: 1}
      ]
    },
    model3d: {file: "tray.step", stepText: sampleStep, offset: [0.2, 0.3, 0.1], rotation: [0, 0, 45], height: 1.75},
    footprint: {
      name: longFp, description: "Custom SOIC with slot, roundrect, custom pad & STEP", height: 1.75,
      pads: [
        {number: "1", x: -2.5, y: -1.905, w: 1.5, h: 0.6, shape: "roundrect", roundrectRadiusRatio: .25, layer: "Top", maskExpansion: .05, pasteExpansion: -.03},
        {number: "2", x: -2.5, y: -0.635, w: 2.0, h: 1.2, drill: .6, slotLength: 1.2, slotAngle: 90, shape: "round", layer: "Multi", plated: true},
        {number: "3", x: -2.5, y: 0.635, w: 1.6, h: 1.6, drill: .7, shape: "round", layer: "Multi", stackMode: "tmb",
          padStack: {Top: {w: 1.6, h: 1.6, shape: "round"}, Mid: {w: 1.2, h: 1.2, shape: "rect"}, Bottom: {w: 1.5, h: 1.5, shape: "round"}}},
        {number: "4", x: 2.5, y: 0, w: 2, h: 2, shape: "custom", poly: customPoly, layer: "Top"},
        {kind: "via", number: "", x: 0, y: 0, w: .6, h: .6, diameter: .6, drill: .3, layer: "Multi", fromLayer: "Top", toLayer: "Bottom"}
      ],
      shapes: [
        {kind: "path", style: "silk", layer: "Silk", width: .15, closed: true, points: [[-3.5, -3], [3.5, -3], [3.5, 3], [-3.5, 3]]},
        {kind: "circle", x: -3.2, y: -2.6, r: .2, layer: "Silk", width: .12},
        {kind: "path", layer: "Keepout", fill: true, closed: true, width: 0, points: [[-1, -1], [1, -1], [1, 1], [-1, 1]]},
        {kind: "text", x: 0, y: -3.8, text: "U?", size: 1.0, layer: "Silk", font: "truetype", family: "Arial", bold: true}
      ]
    }
  };
  const def2 = {
    id: "comp-2", name: "NetTie_0402", prefix: "NT", value: "NetTie", componentKind: "netTie",
    footprintName: "NT_0402",
    symbol: {
      pins: [{number: "1", name: "A", x: -2.54, y: 0, electrical: 4}, {number: "2", name: "B", x: 2.54, y: 0, electrical: 4}],
      shapes: [{kind: "path", style: "body", points: [[-2.54, 0], [2.54, 0]]}]
    },
    footprint: {
      name: "NT_0402",
      pads: [{number: "1", x: -0.5, y: 0, w: 0.5, h: 0.6, shape: "rect", layer: "Top"}, {number: "2", x: 0.5, y: 0, w: 0.5, h: 0.6, shape: "rect", layer: "Top"}],
      shapes: [{kind: "path", layer: "Top", fill: true, closed: true, width: 0, points: [[-0.3, -0.15], [0.3, -0.15], [0.3, 0.15], [-0.3, 0.15]]}]
    }
  };
  p.library = [def1, def2];
  WaffleLibraryStore.hoistAll(p);

  // Export binary .SchLib
  const schLib = X.exportSchLib(p, {name: "TestParts"});
  assert.equal(schLib.name, "TestParts.SchLib");
  assert.deepEqual([...schLib.bytes.slice(0, 8)], CFB_MAGIC, ".SchLib is a valid MS-CFB binary file");
  assert.equal(schLib.counts.components, 2);
  assert.equal(schLib.counts.pins, 18, "8 shared De Morgan pins emit in both display modes (16) + 2 NetTie pins");
  const schStreams = WaffleAltiumIO.streams(schLib.bytes);
  assert.ok(schStreams.has("fileheader") && schStreams.has("storage") && schStreams.has("sectionkeys"), ".SchLib has FileHeader, Storage, and SectionKeys");

  // Re-import .SchLib via WaffleAltiumIO
  const schBack = WaffleAltiumIO.read(schLib.name, schLib.bytes);
  assert.equal(schBack.library.length, 2, "both symbols re-imported");
  const s1 = schBack.library.find(d => d.name === longName);
  assert.ok(s1, "long/sanitized component name preserved via LIBREFERENCE");
  assert.equal(s1.symbol.parts, 2, "multi-part count preserved");
  assert.equal(s1.symbol.alternate, true, "De Morgan alternate flag preserved");
  assert.equal(s1.symbol.pins.length, 8, "all 8 pins preserved");
  assert.equal(s1.symbol.pins.find(q => q.number === "1").swapGroup, "IN", "binary pin SWAPIDPIN preserved");
  assert.equal(s1.symbol.pins.find(q => q.number === "4").hidden, true, "hidden pin flag preserved");
  assert.equal(s1.componentKind, "standardNoBom");
  assert.ok([...schStreams.values()].some(b => Buffer.from(b).includes("|COMPONENTKIND=0|COMPONENTKINDVERSION2=5|")), "in the field Altium reads this type from");
  assert.equal(s1.footprintName, longFp);
  assert.deepEqual(s1.pinMap, {"1": ["1", "9"]});
  assert.equal(s1.models.length, 1, "SIM model preserved");
  assert.equal(s1.models[0].type, "SIM");
  assert.equal(s1.models[0].name, "OPA2333_SIM");
  assert.deepEqual(s1.models[0].dataFiles, [{entity: "OPA2333.ckt", kind: "CKT"}]);
  assert.deepEqual(s1.models[0].pinMap, {"1": ["IN+"], "2": ["IN-"], "3": ["OUT"]});
  assert.equal(s1.models[0].parameters.SUBKIND, "Spice Subcircuit");
  const s2 = schBack.library.find(d => d.name === "NetTie_0402");
  assert.ok(s2 && s2.componentKind === "netTie" && s2.symbol.netTie === true);

  // Export binary .PcbLib
  const pcbLib = X.exportPcbLib(p, {name: "TestParts"});
  assert.equal(pcbLib.name, "TestParts.PcbLib");
  assert.deepEqual([...pcbLib.bytes.slice(0, 8)], CFB_MAGIC, ".PcbLib is a valid MS-CFB binary file");
  assert.equal(pcbLib.counts.footprints, 2);
  assert.equal(pcbLib.counts.models, 1, "1 embedded STEP model written");
  const pcbStreams = WaffleAltiumIO.streams(pcbLib.bytes);
  assert.equal(pcbStreams.get("fileheader").length, 53, "exact 53-byte PcbLib FileHeader");
  assert.ok(pcbStreams.has("library/data") && pcbStreams.has("library/models/data") && pcbStreams.has("library/models/0") && pcbStreams.has("sectionkeys"));

  // Re-import .PcbLib via WaffleAltiumIO
  const pcbBack = WaffleAltiumIO.read(pcbLib.name, pcbLib.bytes);
  assert.equal(pcbBack.library.length, 2, "both footprints re-imported");
  const f1 = pcbBack.library.find(d => d.footprint.name === longFp);
  assert.ok(f1, "long/sanitized footprint pattern name preserved");
  assert.ok(near(f1.footprint.height, 1.75, 1e-3), "footprint height preserved");
  assert.equal(f1.footprint.pads.length, 5, "4 pads + 1 footprint via preserved");
  const fpPad1 = f1.footprint.pads.find(q => q.number === "1");
  assert.equal(fpPad1.shape, "roundrect");
  assert.ok(near(fpPad1.roundrectRadiusRatio, .25, 1e-3));
  assert.ok(near(fpPad1.maskExpansion, .05, 1e-3) && near(fpPad1.pasteExpansion, -.03, 1e-3));
  const fpPad2 = f1.footprint.pads.find(q => q.number === "2");
  assert.ok(near(fpPad2.drill, .6, 1e-3) && near(fpPad2.slotLength, 1.2, 1e-3));
  const fpPad3 = f1.footprint.pads.find(q => q.number === "3");
  assert.equal(fpPad3.stackMode, "tmb");
  assert.ok(near(fpPad3.padStack.Mid.w, 1.2, 1e-3));
  const fpPad4 = f1.footprint.pads.find(q => q.number === "4");
  assert.equal(fpPad4.shape, "custom", "custom pad round-trips in binary .PcbLib");
  assert.equal(fpPad4.poly.length, customPoly.length);
  assert.equal(f1.footprint.bodies3d.length, 1, "embedded 3D STEP body preserved in .PcbLib");
  assert.equal(f1.footprint.bodyModels.length, 1);
  assert.equal(WaffleImportFormats.stepText(f1.footprint.bodyModels[0]), sampleStep, "embedded zlib STEP payload inflates bit-for-bit identically");

  // Paired import via WaffleLibraryImportAltium
  const paired = WaffleLibraryImportAltium.pair([
    {name: schLib.name, sha256: WaffleSourceFile.sha256(schLib.bytes), library: schBack.library},
    {name: pcbLib.name, sha256: WaffleSourceFile.sha256(pcbLib.bytes), library: pcbBack.library}
  ]);
  assert.equal(paired.report.paired, 2, "both exported symbols pair back with their exported footprints");
  assert.equal(paired.report.unmatched.length, 0);

  // Translator dispatch via WaffleTranslators (schlib, pcblib, libraries scopes)
  const trSch = WaffleTranslators.export("altium", p, {scope: "schlib", name: "DispatchLib"});
  assert.equal(trSch.files.length, 1);
  assert.equal(trSch.files[0].name, "DispatchLib.SchLib");
  assert.ok(!trSch.report.kinds.some(k => k.kind === "Pad" || k.kind === "3D body"), "SchLib fidelity excludes Pads and 3D bodies");
  const trPcb = WaffleTranslators.export("altium", p, {scope: "pcblib", name: "DispatchLib"});
  assert.equal(trPcb.files.length, 1);
  assert.equal(trPcb.files[0].name, "DispatchLib.PcbLib");
  assert.ok(!trPcb.report.kinds.some(k => k.kind === "Pin"), "PcbLib fidelity excludes Pins");
  assert.ok(trPcb.report.kinds.some(k => k.kind === "3D body" && k.kept > 0), "PcbLib fidelity tracks native model3d");
  const trBoth = WaffleTranslators.export("altium", p, {scope: "libraries", name: "DispatchLib"});
  assert.equal(trBoth.files.length, 2);
  assert.deepEqual(trBoth.files.map(f => f.name), ["DispatchLib.SchLib", "DispatchLib.PcbLib"]);
  assert.equal(trBoth.details.counts.components, 2, "libraries scope merges SchLib counts");
  assert.equal(trBoth.details.counts.footprints, 2, "libraries scope merges PcbLib counts");

  console.log("PASS binary .SchLib and .PcbLib export: multi-part, De Morgan, SWAPIDPIN, SIM models, pinMap, SectionKeys, custom/slot/roundrect/TMB pads, embedded zlib STEP, paired round-trip, and translator dispatch");
}

// ------------------------------------------------------------------ 2b. PcbLib record layouts
// Every footprint primitive is written in a layout Altium Designer writes. The sizes are the geometry
// blocks counted on 39 real PcbDoc and PcbLib files (26 boards, 13 libraries); the PcbDoc patch writes
// the same records. The independent reader (tests/e2e/altium-oracle.cjs) reads the primitives back.
{
  const ALTIUM_SIZES = {1: [56, 60], 3: [209, 241, 299, 316, 321, 325, 343, 351, 613], 4: [45, 49], 5: [230, 232, 240, 252], 6: [46, 50]};
  const PAD_GEOM = [120, 180, 186, 202, 236], PAD_DETAILS = [0, 596, 628, 651];
  const BLOCKS = {1: 1, 2: 6, 3: 1, 4: 1, 5: 2, 6: 1, 11: 1, 12: 1};
  const pad = {number: "1", x: -2, y: 0, w: 1, h: .8, shape: "rect", layer: "Top"};
  const arcPath = (arc, style) => ({kind: "path", ...style, arc, points: [A.arcPoint(arc, arc.start), A.arcPoint(arc, arc.end)]});
  const fp = {
    name: "EVERY_PRIMITIVE",
    pads: [
      pad,
      {...pad, number: "2", x: -1, shape: "roundrect", roundrectRadiusRatio: .25, maskExpansion: .05},
      {...pad, number: "3", x: 0, w: 1.6, h: 1.2, drill: .6, slotLength: 1.1, slotAngle: 90, shape: "oval", layer: "Multi"},
      {...pad, number: "4", x: 1, w: 1.4, h: 1.4, drill: .7, layer: "Multi", stackMode: "tmb",
        padStack: {Top: {w: 1.4, h: 1.4, shape: "round"}, Mid: {w: 1, h: 1, shape: "rect"}, Bottom: {w: 1.2, h: 1.2, shape: "roundrect", roundrectRadiusRatio: .2}}},
      {...pad, number: "5", x: 2, w: 1.4, h: 1.4, drill: .7, layer: "Multi", stackMode: "full",
        padStack: {Top: {w: 1.4, h: 1.4, shape: "round"}, "Inner 1": {w: 1.1, h: 1.1, shape: "round"}, Bottom: {w: 1.3, h: 1.3, shape: "round"}}},
      {...pad, number: "6", x: 3, y: 2, w: 2, h: 2, maskExpansion: .05, shape: "custom", poly: [[-1, -1], [1, -1], [1, 0], [0, 0], [0, 1], [-1, 1]]},
      {...pad, number: "7", x: 3, y: -2, drill: .8, holeOnly: true, plated: false, layer: "Multi"},
      {kind: "via", number: "", x: 0, y: 2, diameter: .6, drill: .3, fromLayer: "Top", toLayer: "Bottom", maskExpansion: .02}
    ],
    shapes: [
      {kind: "path", layer: "Silk", width: .15, points: [[-3, -3], [3, -3]]},
      {kind: "path", layer: "Keepout", keepout: true, keepoutRestrictions: 3, width: .2, points: [[-3, 3], [3, 3]]},
      {kind: "circle", layer: "Silk", width: .12, x: -3, y: 2, r: .4},
      arcPath({kind: "arc", c: [0, 0], r: 2, start: 0, end: 90, ccw: true}, {layer: "Silk", width: .1}),
      arcPath({kind: "arc", c: [0, 0], r: 1, start: 0, end: 90, ccw: true}, {layer: "Keepout", keepout: true, keepoutRestrictions: 5, width: .1}),
      {kind: "path", layer: "Top", style: "body", closed: true, fill: true, fillRect: true, width: .05, points: [[-1, 4], [1, 4], [1, 5], [-1, 5]]},
      {kind: "text", layer: "Silk", text: "STROKE", x: 0, y: -4, size: 1},
      {kind: "text", layer: "Silk", text: "TTF", x: 0, y: -5.5, size: 1, font: "truetype", family: "Arial", italic: true, justify: "center"}
    ]
  };
  const lib = X.exportPcbLib([{id: "every", name: "EVERY_PRIMITIVE", footprint: fp}], {name: "Layouts"});
  const files = oracle.compoundFile(lib.bytes);
  const data = [...files].find(([k]) => /^every_primitive\/data$/.test(k))?.[1];
  assert.ok(data, "footprint Data stream present");
  const records = oracle.binaryRecords(data.subarray(4 + new DataView(data.buffer, data.byteOffset).getUint32(0, true)), t => BLOCKS[t] || 0);
  const kinds = {};
  for (const {type, blocks} of records) {
    kinds[type] = (kinds[type] || 0) + 1;
    if (type === 2) {
      assert.ok(PAD_GEOM.includes(blocks[4].length), "pad geometry block of " + blocks[4].length + " bytes is a size Altium writes");
      assert.ok(PAD_DETAILS.includes(blocks[5].length), "pad details block of " + blocks[5].length + " bytes is a size Altium writes");
    } else if (ALTIUM_SIZES[type]) {
      assert.ok(ALTIUM_SIZES[type].includes(blocks[0].length), "record type " + type + " block of " + blocks[0].length + " bytes is a size Altium writes");
      const v7 = {1: 52, 4: 41, 5: 226, 6: 42}[type];
      if (v7) assert.notEqual(new DataView(blocks[0].buffer, blocks[0].byteOffset).getUint32(v7, true), 0, "record type " + type + " carries its V7 layer id");
    }
  }
  // A rounded rectangle is round (1) in the older shape bytes, as in every Altium file counted: a rectangle
  // there makes other readers draw square corners. Its own shape and corner are in the details block.
  const olderShapes = records.filter(r => r.type === 2).map(r => [...r.blocks[4].subarray(49, 52)]);
  assert.deepEqual([olderShapes[0], olderShapes[1], olderShapes[3]], [[2, 2, 2], [1, 1, 1], [1, 2, 1]]);
  assert.match(Buffer.from(records.find(r => r.type === 11).blocks[0]).toString("latin1"), /\|SOLDERMASKEXPANSIONMODE=Manual\|SOLDERMASKEXPANSION_MANUAL=/);
  assert.deepEqual(kinds, {1: 3, 2: 7, 3: 1, 4: 2, 5: 2, 6: 1, 11: 1}, "every primitive kind written once per source primitive");

  // The independent reader and Waffle's importer read the same primitives the model holds (Altium is Y up).
  const byType = t => oracle.writeRecords(records.filter(r => r.type === t));
  const read = oracle.readStreams(new Map([["tracks6/data", byType(4)], ["arcs6/data", byType(1)], ["vias6/data", byType(3)], ["fills6/data", byType(6)], ["pads6/data", byType(2)]]));
  const back = WaffleAltiumIO.read(lib.name, lib.bytes).library[0].footprint;
  assert.deepEqual(read.tracks.map(t => [t.layer, t.keepout, +t.x1.toFixed(4), +t.y1.toFixed(4), +t.x2.toFixed(4), +t.y2.toFixed(4), +t.width.toFixed(4)]),
    [["top-overlay", false, -3, 3, 3, 3, .15], ["keepout", true, -3, -3, 3, -3, .2]]);
  assert.deepEqual(read.arcs.map(a => [a.layer, a.keepout, +a.cx.toFixed(4), +a.cy.toFixed(4), +a.r.toFixed(4), a.start, a.end, +a.width.toFixed(4)]),
    [["top-overlay", false, -3, -2, .4, 0, 360, .12], ["top-overlay", false, 0, 0, 2, 0, 90, .1], ["keepout", true, 0, 0, 1, 0, 90, .1]]);
  assert.deepEqual(read.vias.map(v => [+v.x.toFixed(4), +v.y.toFixed(4), +v.diameter.toFixed(4), +v.drill.toFixed(4), v.from, v.to]), [[0, -2, .6, .3, "top", "bottom"]]);
  assert.deepEqual(read.fills.map(f => [f.layer, +f.x1.toFixed(4), +f.y1.toFixed(4), +f.x2.toFixed(4), +f.y2.toFixed(4)]), [["top", -1, -5, 1, -4]]);
  const oraclePads = read.pads.map(q => [q.name, +q.x.toFixed(4), +(-q.y).toFixed(4), +q.drill.toFixed(4), q.mode, q.stack.top.shape, +q.stack.top.w.toFixed(4), +q.stack.bottom.w.toFixed(4)]);
  assert.deepEqual(oraclePads, [["1", -2, 0, 0, 0, "rect", 1, 1], ["2", -1, 0, 0, 0, "roundrect", 1, 1], ["3", 0, 0, .6, 0, "round", 1.6, 1.6],
    ["4", 1, 0, .7, 1, "round", 1.4, 1.2], ["5", 2, 0, .7, 1, "round", 1.4, 1.3], ["6", 3, 2, 0, 0, "round", 0, 0], ["7", 3, -2, .8, 0, "rect", 0, 0]]);
  assert.equal(read.pads.find(q => q.name === "3").slot?.length.toFixed(4), "1.1000", "slot read by the independent reader");
  const waffleRows = back.pads.filter(q => q.kind !== "via").map(q => [q.number, +q.x.toFixed(4), +q.y.toFixed(4)]).sort();
  assert.deepEqual(waffleRows, oraclePads.map(r => r.slice(0, 3)).sort(), "Waffle and the independent reader place the same pads");
  assert.equal(back.pads.filter(q => q.kind === "via").length, 1);
  assert.deepEqual(back.shapes.filter(q => q.kind === "text" || q.kind === "label").map(q => [q.text, q.font || "stroke", +q.x.toFixed(4)]), [["STROKE", "stroke", 0], ["TTF", "truetype", 0]], "both texts read back");
  console.log("PASS PcbLib primitive records use Altium's layouts and read back identically through the independent reader");
}

// A shape's drawn edge is copper of its own: a library and a board hold it as lines and arcs on the shape. Lines of no
// width, justified and bottom-side text, and the copper of a drilled custom pad on inner layers stay as they are.
{
  const S = WaffleBoardShape, contour = [{kind: "line", a: [0, 0], b: [4, 0]}, {kind: "arc", c: [2, 0], r: 2, start: 0, end: 180, ccw: true}], round = S.flattenContour(contour);
  const edge = {kind: "path", layer: "Top", width: .4, fill: true, closed: true, strokeOutline: true};
  const footprint = {name: "EDGES", pads: [{number: "1", x: 0, y: 20, w: 2, h: 2, drill: .5, layer: "Multi", shape: "custom", poly: [[-1, -1], [1, -1], [0, 1]]},
    {number: "2", x: 5, y: 20, w: 2, h: 1, layer: "Top", shape: "roundrect", roundrectRadiusRatio: .123}, {number: "3", x: 9, y: 20, w: 2, h: 1, layer: "Top", shape: "trapezoid"}], shapes: [
    {...edge, points: round, regionShape: {version: 1, contour, cutouts: [], sig: S.signature(round)}},
    {...edge, points: [[10, 0], [14, 0], [12, 3]]},
    {kind: "circle", layer: "Top", x: 20, y: 0, r: 1, width: .2, fill: true},
    {kind: "path", layer: "Silk", width: 0, points: [[0, 5], [2, 5]]},
    {kind: "text", layer: "Bottom silk", text: "BOT", x: 0, y: 8, size: 1, width: .1},
    {kind: "text", layer: "Silk", text: "RIGHT", x: 0, y: 10, size: 1, width: .1, align: "right"}
  ]};
  const project = A.project("Edges"), board = project.documents.find(d => d.kind === "pcb"), copper = ["Top", "Inner 1", "Inner 2", "Bottom"];
  board.stackup = {version: 1, drillPairs: [], layers: copper.flatMap((key, k) => [...k ? [{type: "Dielectric", name: "D", material: "FR-4", thickness: .3, dielectric: "Core", dk: 4.5}] : [], {key, type: "Signal", name: key, material: "Copper", thickness: .035}])};
  project.library.push({id: "edges", name: "EDGES", prefix: "U", value: "", footprint});
  board.items.push({id: "u1", kind: "part", def: "edges", ref: "U1", value: "E", x: 30, y: 30, angle: 0, layer: "Top", pinNets: {}});
  const lib = X.exportPcbLib(project.library, {name: "Edges", project}), read = WaffleAltiumIO.read(lib.name, lib.bytes).library[0].footprint;
  const file = X.exportBoard(project, board), back = WaffleAltiumIO.read(file.name, file.bytes).library[0].footprint;
  const drawn = fp => fp.shapes.filter(s => s.layer === "Top" && !s.fill && s.points && s.r == null).map(s => (s.arc ? "arc " : "line ") + s.width.toFixed(2)).sort();
  assert.deepEqual(drawn(read), ["arc 0.40", ...Array(4).fill("line 0.40")]);
  assert.deepEqual(drawn(back).filter(s => s.endsWith("0.40")), drawn(read));
  // A filled circle is a filled shape in both, not a ring.
  for (const fp of [read, back]) A.bounds(fp.shapes.find(s => s.fill && A.bounds(s.points)[0] > 18).points).forEach((v, k) => assert.ok(Math.abs(v - [18.9, -1.1, 21.1, 1.1][k]) < .005));
  for (const fp of [read, back]) {
    assert.equal(fp.shapes.find(s => s.layer === "Silk" && s.points).width, 0);
    const [bottom, right] = ["BOT", "RIGHT"].map(t => fp.shapes.find(s => s.text === t));
    assert.deepEqual([bottom.mirrored, right.justify, Math.abs(+right.x.toFixed(3))], [true, "bottom-right", 0]);
  }
  const regions = Buffer.concat([...oracle.compoundFile(lib.bytes)].map(([, bytes]) => Buffer.from(bytes))).toString("latin1");
  assert.deepEqual([...regions.matchAll(/V7_LAYER=(\w+)[^\0]*?WAFFLE\.CUSTOMPAD=/g)].map(m => m[1]), ["TOP", "MID1", "MID2", "BOTTOM"]);
  for (const note of [/whole percent/, /Custom-shaped pads export as rectangles/]) assert.ok(lib.diagnostics.some(n => note.test(n)), String(note));
}

// ------------------------------------------------------------------ 2c. Library parameters, footprint descriptions and dots
// A symbol keeps its Comment, its Value and an empty parameter, and each footprint link its
// description; a footprint keeps a dot (a stroke that starts and ends on one spot, a zero-length
// track in Altium).
{
  const def = {id: "mezz", name: "MEZZ", prefix: "J", value: "*", parameters: {Comment: "100P MEZZ", Value: "*", Tolerance: ""},
    footprintName: "DF40", footprintModels: [{name: "DF40", description: "Mezzanine, 100 contacts"}, {name: "DF40_L", description: "Mezzanine, least"}],
    symbol: {pins: [{number: "1", name: "A", x: 0, y: 0}], shapes: [{kind: "path", points: [[0, 0], [2.54, 0]]}]},
    footprint: {name: "DF40", pads: [{number: "1", x: 0, y: 0, w: 1, h: .8, shape: "rect", layer: "Top"}],
      shapes: [{kind: "path", layer: "Top", width: .125, points: [[1, 1], [1, 1]]}, {kind: "path", layer: "Silk", width: .1, points: [[2, 2], [2.000035, 2]]}]}};
  const sym = WaffleAltiumIO.read("Mezz.SchLib", X.exportSchLib([def], {name: "Mezz"}).bytes).library[0];
  assert.equal(sym.value, "*");
  assert.deepEqual({...sym.parameters}, {Comment: "100P MEZZ", Value: "*", Tolerance: ""}, "Comment, Value and the empty parameter");
  assert.deepEqual(sym.footprintModels.map(m => [m.name, m.description]), [["DF40", "Mezzanine, 100 contacts"], ["DF40_L", "Mezzanine, least"]]);
  const fp = WaffleAltiumIO.read("Mezz.PcbLib", X.exportPcbLib([def], {name: "Mezz"}).bytes).library[0].footprint;
  assert.deepEqual(fp.shapes.filter(q => q.kind === "path").map(q => [q.layer, q.points.length, +q.width.toFixed(3)]), [["Top", 2, .125], ["Silk", 2, .1]], "both dots are written");
  console.log("PASS library export keeps Comment, Value, empty parameters, footprint descriptions and dots");
}

// ------------------------------------------------------------------ 2c2. Pin names and numbers show as on the sheet
// Waffle.pinTextShown sets PINCONGLOMERATE's name (8) and designator (16) bits in SchLib and SchDoc: the stored
// pin text decides, a part with none shows none, an Altium original keeps its own, and a KiCad import's drawn
// names are written on the pins only.
{
  for (const f of ["library-panel", "footprint-packages", "footprint-wizard", "starter-library", "kicad-records", "import-kicad", "library-import-kicad"]) require(appFile(f + ".js"));
  const viaSchLib = def => WaffleAltiumIO.read("T.SchLib", X.exportSchLib([def], {name: "T"}).bytes).library[0];
  const flags = def => def.symbol.pins.map(p => [p.number, p.showName !== false, p.showDesignator !== false]);
  const viaSchDoc = def => {
    const p = A.project("T", [def]);
    p.documents[0].items.push({id: "i", kind: "part", def: def.id, ref: "X1", value: "", x: 50.8, y: 50.8, angle: 0, pinNets: {}});
    return X.exportSchematic(p, p.documents[0]).content.match(/PINCONGLOMERATE=\d+/g).map(f => +f.slice(16) & 24);
  };
  const resistor = WaffleStarterLibrary.defs().find(d => /^Resistor/.test(d.name));
  assert.deepEqual(flags(viaSchLib(resistor)), [["1", false, true], ["2", false, true]], "starter resistor: numbers shown, names hidden");
  assert.deepEqual(viaSchDoc(resistor), [16, 16], "and in a SchDoc");
  const made = {id: "made", name: "Made", prefix: "U", ...WaffleLibrary.buildSymbol({shapes: [], pins: [
    {number: "1", name: "HID", x: -7.62, y: 0, orientation: "left", length: 2.54, hideName: true},
    {number: "2", name: "VIS", x: 7.62, y: 0, orientation: "right", length: 2.54, hideNumber: true}]})};
  const back = viaSchLib(made);
  assert.deepEqual(flags(back), [["1", false, true], ["2", true, false]], "Symbol Editor hidden name and hidden number");
  assert.deepEqual(viaSchDoc(made), [16, 8], "and in a SchDoc");
  assert.deepEqual(flags(viaSchLib(back)), flags(back), "an Altium original keeps them through another round trip");
  back.schDrawing.pins[0].name = "HID";
  assert.deepEqual(flags(viaSchLib(back))[0], ["1", true, true], "a name shown since it was read is written shown");
  assert.deepEqual(viaSchDoc(WaffleParts.catalogue.find(d => d.id === "std-r")), [0, 0], "a part with no pin text shows none");
  const font = "(effects (font (size 1.27 1.27)))";
  const kicad = WaffleLibraryImportKiCad.pair([{name: "K.kicad_sym", text: `(kicad_symbol_lib (version 20231120) (generator test)
 (symbol "K" (pin_numbers hide) (pin_names (offset 0.508)) (in_bom yes) (on_board yes) (property "Reference" "U" (at 0 0 0) ${font})
  (symbol "K_1_1" (pin input line (at -7.62 0 0) (length 2.54) (name "IN" ${font}) (number "1" ${font})))))`}]).library[0];
  const kBack = viaSchLib(kicad);
  assert.deepEqual(flags(kBack), [["1", true, false]], "a KiCad import keeps its own flags");
  assert.equal(kBack.symbol.shapes.filter(s => s.kind === "text" && !s.schPaint?.pinNameFallback).length, 0, "its drawn name is not written twice");
  // A library has one font for all pins: another font or a margin is reported, for a name or number that shows.
  const font2 = {family: "Courier", size: 3}, text = (own = {}) => ({start: [-2, 0], end: [-5, 0], direction: [1, 0], name: "IN", number: "1", ...own});
  const lead = (id, pin, pins, pinFont) => ({id, name: id, prefix: "U", symbol: {shapes: [], pins: [{number: "1", name: "IN", electrical: 0, x: -5, y: 0, length: 2.54, orientation: "left", ...pin}]},
    schDrawing: {...pinFont && {pinFont}, pins}});
  const noted = (...defs) => { const p = A.project("Fonts"); p.library = defs; return WaffleTranslators.export("altium", p, {scope: "schlib", name: "Fonts"}).report.notes.filter(n => /^Pin names and numbers with another font/.test(n)).length; };
  const first = lead("a", {}, [text()], font2);
  for (const [why, want, ...defs] of [["one font", 0, first, lead("b", {}, [text()], font2)], ["no font", 1, first, lead("b", {}, [text()])], ["hidden pin", 0, first, lead("b", {hidden: true}, [])],
    ["nameFont", 1, lead("a", {}, [text({nameFont: font2})])], ["numberFont", 1, lead("a", {}, [text({numberFont: font2})])], ["numberMargin", 1, lead("a", {}, [text({numberMargin: 1})])],
    ["a name that is not shown", 0, lead("a", {}, [text({name: "", nameFont: font2, nameMargin: 1})])], ["a number that is not shown", 0, lead("a", {}, [text({number: "", numberFont: font2, numberMargin: 1})])]])
    assert.equal(noted(...defs), want, why);
  console.log("PASS pin names and numbers export as the sheet shows them; Altium and KiCad originals keep their own");
}

// ------------------------------------------------------------------ 2d. STEP sidecars through a re-import
// A sidecar is copied byte for byte, also when its bytes are not UTF-8 (a GB2312 product name),
// and the project lists the sidecars in one order whichever part first used each.
{
  const [head, tail] = sampleStep.split("FILE_NAME('");
  const gb = Buffer.concat([Buffer.from(head + "FILE_NAME('"), Buffer.from([0xb5, 0xe7, 0xd7, 0xe8]), Buffer.from(tail)]);
  const p = A.project("Sidecars"), b = p.documents.find(d => d.kind === "pcb");
  b.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  p.library = [{id: "r", name: "R0402", prefix: "R", value: "R", footprint: {name: "R0402", pads: [{number: "1", x: 0, y: 0, w: .5, h: .5, shape: "rect", layer: "Top"}], shapes: []}}];
  const part = (id, x, model3d) => ({id, kind: "part", def: "r", ref: id.toUpperCase(), value: "1k", x, y: 10, angle: 0, layer: "Top", pinNets: {}, model3d});
  b.items = [part("r2", 10, {file: "zz.step", zlib: require("node:zlib").deflateSync(gb).toString("base64")}), part("r1", 20, {file: "aa.step", stepText: sampleStep})];
  const sidecars = exp => exp.files.filter(f => /\.step$/i.test(f.name)).map(f => [f.name, Buffer.from(f.bytes)]);
  const want = [["aa.step", Buffer.from(sampleStep)], ["zz.step", gb]];
  const first = X.exportProject(p);
  assert.deepEqual(sidecars(first), want, "sidecars by name, bytes as given");
  for (const m of ["altium-ids", "format-2-codec", "format-2-units", "format-2-values", "format-2-model", "translator-adapters"]) require(appFile(m + ".js"));
  const again = WaffleTranslators.import(first.files.map(f => ({name: f.name, bytes: f.bytes})), {translator: "altium", name: "Sidecars"}).model;
  assert.deepEqual(sidecars(X.exportProject(again)), want, "the re-import keeps each sidecar's bytes");
  console.log("PASS STEP sidecars keep their bytes and order through a re-import");
}

// ------------------------------------------------------------------ 3. Deep regressions: 3D transforms, arcs, WideStrings, binary SectionKeys, PlanesQfn & PiDP-11
{
  // 3a. Bottom-side model3d (flip x & flip y) and mirror=true 3D placement equivalence via WaffleSTEP.model
  for (const m of ["step-import", "rigid-flex", "flex-fold", "fab-outputs", "step-export", "polygon-pour"]) {
    try { require(appFile(m + ".js")); } catch { /* already loaded */ }
  }
  const p3 = A.project("Model3DTransforms");
  const b3 = p3.documents.find(d => d.kind === "pcb");
  b3.outline = [[0, 0], [50, 0], [50, 40], [0, 40]];
  const mkDef = (id, name, flip) => ({
    id, name, prefix: "U", value: name,
    model3d: {file: "box.step", stepText: sampleStep, offset: [1.5, 2.5, 0.4], rotation: [10, 20, 30], flip, height: 2},
    footprint: {name, pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: []}
  });
  p3.library = [mkDef("d-top", "FP_TOP", "x"), mkDef("d-botx", "FP_BOTX", "x"), mkDef("d-boty", "FP_BOTY", "y")];
  b3.items = [
    {id: "i-top", kind: "part", def: "d-top", ref: "U1", value: "T", x: 10, y: 10, angle: 30, layer: "Top", pinNets: {}},
    {id: "i-botx", kind: "part", def: "d-botx", ref: "U2", value: "BX", x: 25, y: 15, angle: 90, layer: "Bottom", pinNets: {}},
    {id: "i-boty", kind: "part", def: "d-boty", ref: "U3", value: "BY", x: 35, y: 20, angle: 45, layer: "Bottom", pinNets: {}},
    {id: "i-mir", kind: "part", def: "d-top", ref: "U4", value: "M", x: 15, y: 30, angle: 0, layer: "Top", mirror: true, pinNets: {}}
  ];
  const sceneBefore = WaffleSTEP.model(p3, b3, {generated: false});
  const exp3 = X.exportProject(p3);
  const pcb3 = exp3.files.find(f => /\.pcbdoc$/i.test(f.name));
  const step3 = exp3.files.find(f => /\.step$/i.test(f.name));
  const back3 = WaffleAltiumIO.read(pcb3.name, pcb3.bytes);
  const backDoc3 = back3.documents[0];
  for (const a of backDoc3.bodyModels || []) a.stepText = step3.content;
  const p3Back = {...A.project("Back"), documents: [backDoc3], library: back3.library};
  const sceneAfter = WaffleSTEP.model(p3Back, backDoc3, {generated: false});
  const boardDx = backDoc3.outline[0][0] - b3.outline[0][0];
  const boardDy = -(backDoc3.outline[0][1] - b3.outline[0][1]);
  const topDz = sceneAfter.board.thickness - sceneBefore.board.thickness;
  for (const ref of ["U1", "U2", "U3", "U4"]) {
    const a = sceneBefore.parts.find(x => x.ref === ref), b = sceneAfter.parts.find(x => x.ref === ref);
    assert.ok(a && b, "3D scene part present for " + ref);
    const side = b3.items.find(x => x.ref === ref).layer === "Bottom" ? "Bottom" : "Top";
    const dz = side === "Top" ? topDz : 0;
    const tx = (pl, v) => [
      pl.matrix[0] * v[0] + pl.matrix[4] * v[1] + pl.matrix[8] * v[2] + pl.matrix[12],
      pl.matrix[1] * v[0] + pl.matrix[5] * v[1] + pl.matrix[9] * v[2] + pl.matrix[13],
      pl.matrix[2] * v[0] + pl.matrix[6] * v[1] + pl.matrix[10] * v[2] + pl.matrix[14]
    ];
    for (const pt of [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
      const wA = tx(a.placement, tx(a.model.placement, pt));
      const wB = tx(b.placement, tx(b.model.placement, pt));
      const expected = [wA[0] + boardDx, wA[1] + boardDy, wA[2] + dz];
      for (let k = 0; k < 3; k++) assert.ok(near(expected[k], wB[k], 2e-3), ref + " 3D transform mismatch axis " + k + ": " + expected + " vs " + wB);
    }
  }

  // 3b. .SchLib curveRec arc sign fix, pinNameFallback double round-trip idempotence, string pin.electrical, binary PcbLib SectionKeys & Unicode WideStrings
  const arcSym = {
    id: "arc-sym", name: "ArcAndTextSym", prefix: "U", value: "ARC",
    symbol: {
      pins: [
        {number: "1", name: "OUT", x: -5.08, y: 0, electrical: "output"},
        {number: "2", name: "VCC", x: 5.08, y: 0, electrical: "power"}
      ],
      shapes: [
        {kind: "path", style: "body", points: [[0, -2.54], [2.54, 0], [0, 2.54]], arc: {x: 0, y: 0, r: 2.54, start: -90, end: 90}},
        {kind: "text", x: 0, y: 0, text: "OUT", schPaint: {pinNameFallback: true}}
      ]
    },
    footprint: {
      name: "VeryLongUnicodeFP_Exceeding31Chars_12345",
      pads: [
        {number: "1", x: 0, y: 0, w: 0, h: 0, drill: 1.0, holeOnly: true, plated: false, layer: "Multi"},
        {number: "2", x: 3, y: 0, w: 2, h: 2, shape: "custom", poly: [[0.5, -0.5], [2.5, -0.5], [2.5, 0.5], [0.5, 0.5]], layer: "Top"}
      ],
      shapes: [
        {kind: "text", x: 0, y: -2, text: "First Ω", size: 1, layer: "Silk"},
        {kind: "text", x: 0, y: 2, text: "Second µF 🔥", size: 1, layer: "Silk"},
        {kind: "text", x: 0, y: 0, text: ".Designator", size: 0.8, layer: "Mechanical 13"},
        {kind: "path", points: [[-1, -1], [1, -1], [1, 1], [-1, 1]], layer: "Top", closed: true, fill: true, maskExpansion: 0.08, pasteExpansion: -0.04}
      ]
    }
  };
  const schArc1 = X.exportSchLib([arcSym], {name: "ArcLib"});
  const schArcRead1 = WaffleAltiumIO.read(schArc1.name, schArc1.bytes);
  const sArc1 = schArcRead1.library[0];
  assert.equal(sArc1.symbol.pins.find(q => q.number === "1").electrical, 2, "string electrical 'output' -> 2");
  assert.equal(sArc1.symbol.pins.find(q => q.number === "2").electrical, 7, "string electrical 'power' -> 7");
  const arcShape = sArc1.symbol.shapes.find(s => s.arc);
  assert.ok(arcShape, "symbol arc exported via curveRec as RECORD=12 and re-imported with arc");
  const arcPts = arcShape.points || [];
  assert.ok(arcPts.every(pt => pt[0] >= -1e-6) && arcPts.some(pt => pt[0] > 2.5), "cardinal symbol arc stays on +X semicircle (+2.54, 0), not mirrored (-2.54, 0)");
  // Double round-trip must not accumulate pinNameFallback texts
  const schArc2 = X.exportSchLib(schArcRead1.library, {name: "ArcLib"});
  const schArcRead2 = WaffleAltiumIO.read(schArc2.name, schArc2.bytes);
  assert.equal(
    schArcRead2.library[0].symbol.shapes.filter(s => s.kind === "text").length,
    schArcRead1.library[0].symbol.shapes.filter(s => s.kind === "text").length,
    "double round-trip does not duplicate pinNameFallback texts"
  );

  const pcbUni = X.exportPcbLib([arcSym], {name: "UniLib"});
  const uniStreams = WaffleAltiumIO.streams(pcbUni.bytes);
  const skBytes = uniStreams.get("sectionkeys");
  assert.ok(skBytes && skBytes.length >= 8, "binary PcbLib SectionKeys present");
  assert.equal(new DataView(skBytes.buffer, skBytes.byteOffset, skBytes.byteLength).getUint32(0, true), 1, "PcbLib SectionKeys starts with u32 count");
  const uniBack = WaffleAltiumIO.read(pcbUni.name, pcbUni.bytes);
  const ufp = uniBack.library[0].footprint;
  assert.equal(ufp.pads.length, 2, "holeOnly (w=0,h=0,drill>0) and origin-outside custom pad both survive");
  assert.equal(ufp.pads[0].holeOnly, true);
  assert.equal(ufp.pads[1].shape, "custom");
  const texts = ufp.shapes.filter(s => s.kind === "text").map(s => s.text).sort();
  assert.deepEqual(texts, [".Designator", "First Ω", "Second µF 🔥"], "multi-text astral Unicode WideStrings and .Designator assembly text survive .PcbLib round-trip");
  const maskedReg = ufp.shapes.find(s => s.fill && s.layer === "Top");
  assert.ok(maskedReg && near(maskedReg.maskExpansion, 0.08, 1e-3) && near(maskedReg.pasteExpansion, -0.04, 1e-3), "footprint region maskExpansion/pasteExpansion survive .PcbLib round-trip");

  // 3c. PlanesQfn.PcbDoc after pour: zero false "Filled copper region: dropped"
  const qfnBytes = fs.readFileSync(path.join(__dirname, "../fixtures/altium/planes-qfn/PlanesQfn.PcbDoc"));
  const qfnImp = WaffleAltiumIO.read("PlanesQfn.PcbDoc", qfnBytes);
  const qfnProj = {...A.project("Qfn"), documents: qfnImp.documents, library: qfnImp.library};
  WafflePolygonPour.apply(qfnProj.documents[0], new Map(qfnProj.library.map(d => [d.id, d])), {project: qfnProj});
  const qfnExp = WaffleTranslators.export("altium", qfnProj, {scope: "document", documentId: qfnProj.documents[0].id});
  const qfnDropped = qfnExp.report.kinds.find(k => k.kind === "Filled copper region")?.dropped || 0;
  assert.equal(qfnDropped, 0, "poured plane copper does not report false dropped region");

  // An import that uses the file's own rules fills its internal planes too: a plane that is left unfilled opens its whole net.
  const qfnRule = Buffer.from("|RECORD=Rule|RULEKIND=Width|NAME=Width|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|MINLIMIT=4mil|MAXLIMIT=100mil|PREFEREDWIDTH=8mil\r\n");
  const qfnRuled = WaffleTranslators.import([{name: "PlanesQfn.PcbDoc", bytes: Buffer.concat([qfnBytes, qfnRule])}], {name: "Qfn", source_rules: "use"});
  const qfnBoard = qfnRuled.model.documents.find(d => d.kind === "pcb"), qfnPlane = qfnBoard.items.find(i => i.powerPlane);
  assert.ok(qfnRuled.report.kinds.find(k => k.kind === "Design rule").kept, "the file has a rule of its own");
  assert.ok(WaffleCopper.regions(qfnBoard).some(r => r.polygon === qfnPlane.id), "the imported internal plane is filled");

  // 3d. Imported binary PiDP11IOExpander.PcbDoc -> .PcbLib preserves 3D bodies and deduplicates footprints to exact 8 unique physical footprints
  const pidpBytes = fs.readFileSync(path.join(__dirname, "../fixtures/altium/pidp11-io-expander/PiDP11IOExpander.PcbDoc"));
  const pidpImp = WaffleAltiumIO.read("PiDP11IOExpander.PcbDoc", pidpBytes);
  const pidpProj = {...A.project("PiDP11"), documents: pidpImp.documents, library: pidpImp.library};
  const pidpLib = X.exportPcbLib(pidpProj, {name: "PiDP11"});
  assert.equal(pidpLib.counts.footprints, 8, "PiDP-11 footprints deduplicate cleanly to exact 8 physical footprints (got " + pidpLib.counts.footprints + ")");
  assert.ok(pidpLib.counts.bodies3d > 0 && pidpLib.counts.models > 0, "PiDP-11 .PcbLib preserves board-placed 3D bodies and embedded STEP models");

  // 3e. Codec hardening, zlibCompress real Deflate, V7 layer IDs, rotated footprint dimensions, per-instance model3d, corrupt zlib,
  //     duplicate powerPlane sourceLayer, derived LAYERPAIR, UTF-8 ASCII PcbDoc, SchLib showName/pin-lead/RECORD=45, PcbLib non-CP1252 SectionKeys, Bottom/mirrorOf bodies, and fidelity accuracy.
  const AR = WaffleAltiumRecords;
  assert.equal(AR.v7LayerId(55), 0x0103000c);
  assert.equal(AR.v7LayerId(56), 0x0103000d);
  assert.equal(AR.v7LayerId(73), 0x0103000e);
  assert.equal(AR.v7LayerId(74), 0x0103000f);
  assert.equal(AR.v7LayerId(39), 0x01010001);
  assert.equal(AR.pinElectricalCode("constructor"), 4);
  assert.equal(AR.DIM_UNIT_FROM_ALTIUM["constructor"], undefined);
  assert.equal(AR.decodeWideText(AR.encodeWideText("A Ω 🔥🚀 B")), "A Ω 🔥🚀 B");
  assert.equal(AR.delphiFloat(NaN), " 0.00000000000000E+0000");
  assert.ok(/4\.94065645841247E-0324/.test(AR.delphiFloat(5e-324)));
  assert.throws(() => AR.binaryFrame(new Uint8Array(0x1000000)), /16 MiB/);
  assert.equal(AR.inscribedPadSize([[0, -1], [2, -1], [2, 1], [0, 1]], 2, 2, 0), 0, "origin on polygon edge gives 0 anchor");

  // Real zlib compression via WaffleZipDeflate
  const repStep = new TextEncoder().encode("ISO-10303-21;\n" + "DATA; /* repeated step body content */\n".repeat(400) + "END-ISO-10303-21;\n");
  const zOut = WaffleAltiumLibraryExport.zlibCompress(repStep);
  assert.ok(zOut.length < repStep.length / 4, "zlibCompress uses real Deflate compression (" + zOut.length + " vs " + repStep.length + ")");
  assert.deepEqual(Buffer.from(require("zlib").inflateSync(zOut)), Buffer.from(repStep));

  // Footprint-owned linear dimension on 90°/270° rotated footprints + aligned dimension sign + duplicate powerPlane + derived LAYERPAIR + per-instance model3d + corrupt zlib + UTF-8 classes
  const p4 = A.project("Round2Edge");
  const fpDimDef = {
    id: "d-dim", name: "FP_Ω", prefix: "U", value: "D",
    footprint: {
      name: "FP_Ω",
      pads: [
        {number: "1", x: 0, y: 0, w: 1, h: 1, drill: 0.6, layer: "Multi"},
        {number: "2", x: 3, y: 0, shape: "custom", poly: [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]], layer: "Top"}
      ],
      shapes: [
        {kind: "path", layer: "Mechanical 2", width: 0.1, points: [[0, 0], [10, 0]], dimension: {type: "linear", dir: "h", offset: -4, textHeight: 1, units: "mm"}},
        {kind: "path", layer: "Mechanical 2", width: 0.1, points: [[0, 0], [10, 0]], dimension: {type: "aligned", offset: 3, textHeight: 1, units: "mm"}}
      ]
    }
  };
  p4.library.push(fpDimDef);
  const b4 = p4.documents.find(d => d.kind === "pcb");
  b4.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
  b4.componentClasses = {"Класс1": ["U1", "U2"]};
  b4.items = [
    {id: "p-90", kind: "part", def: "d-dim", ref: "U1", value: "A", x: 15, y: 15, angle: 90, layer: "Top", pinNets: {"1": "NET_Ω"},
      model3d: {file: "shared.step", stepText: sampleStep + "\n/* A */"}},
    {id: "p-270", kind: "part", def: "d-dim", ref: "U2", value: "B", x: 40, y: 15, angle: 270, layer: "Top", pinNets: {"1": "NET_Ω"},
      model3d: {file: "shared.step", stepText: sampleStep + "\n/* B */"}},
    {id: "p-badz", kind: "part", def: "d-dim", ref: "U3", value: "C", x: 30, y: 30, angle: 0, layer: "Top", pinNets: {},
      model3d: {file: "bad.step", zlib: "not-valid-zlib!!!"}},
    {id: "v-blind", kind: "via", x: 20, y: 20, diameter: 0.5, drill: 0.2, fromLayer: "Top", toLayer: "Inner 1", net: "NET_Ω"},
    {id: "v-thru", kind: "via", x: 25, y: 20, diameter: 0.6, drill: 0.3, net: "NET_Ω", backdrill: {from: "bottom", toLayer: "Inner 1", stubMax: 0.2}},
    {id: "pl1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[2, 2], [58, 2], [58, 38], [2, 38]], closed: true, powerPlane: {sourceLayer: "PLANE1"}},
    {id: "pl2", kind: "polygon", layer: "Inner 2", net: "VCC", points: [[2, 2], [58, 2], [58, 38], [2, 38]], closed: true, powerPlane: {sourceLayer: "PLANE1"}}
  ];
  const exp4 = X.exportProject(p4);
  const pcb4 = exp4.files.find(f => /\.pcbdoc$/i.test(f.name));
  assert.ok(!/LAYER39NEXT=39(?:\||$)/m.test(pcb4.content), "duplicate powerPlane.sourceLayer does not emit LAYER39NEXT=39 self-loop");
  assert.ok(/LAYER=PLANE1\|POLYGONTYPE=Split Plane/.test(pcb4.content) && /LAYER=PLANE2\|POLYGONTYPE=Split Plane/.test(pcb4.content), "duplicate powerPlane.sourceLayer remaps second plane polygon to LAYER=PLANE2");
  assert.ok(/LAYERPAIR\d+LOW=TOP\|LAYERPAIR\d+HIGH=BOTTOM/.test(pcb4.content), "derived stackup keeps TOP..BOTTOM LAYERPAIR alongside blind via");
  assert.ok(/HEIGHT=118\.1102mil/.test(pcb4.content), "aligned dimension offset +3mm exports positive HEIGHT (+118.11mil)");
  const step4Files = exp4.files.filter(f => /\.step$/i.test(f.name));
  assert.equal(step4Files.length, 2, "per-instance model3d overrides with same filename emit 2 distinct STEP sidecars");
  const back4 = WaffleAltiumIO.read(pcb4.name, pcb4.bytes);
  const bd4 = back4.documents[0];
  const backPlanes4 = bd4.items.filter(i => i.kind === "polygon").sort((a, b) => a.layer.localeCompare(b.layer));
  assert.deepEqual(backPlanes4.map(z => [z.layer, z.net]), [["Inner 1", "GND"], ["Inner 2", "VCC"]], "remapped duplicate powerPlane polygons re-import onto separate inner layers");
  assert.ok(bd4.componentClasses && Array.isArray(bd4.componentClasses["Класс1"]), "UTF-8 ASCII component class survives round-trip");
  const u1Back = bd4.items.find(i => i.ref === "U1"), u2Back = bd4.items.find(i => i.ref === "U2");
  assert.equal(u1Back.pinNets["1"], "NET_Ω", "UTF-8 ASCII net survives round-trip");
  assert.notEqual(u1Back.bodies3d[0].modelId, u2Back.bodies3d[0].modelId, "per-instance model3d overrides get distinct MODELIDs");
  const u1Def = back4.library.find(d => d.id === u1Back.def);
  const u1Lin = u1Def.footprint.shapes.find(s => s.dimension?.type === "linear");
  assert.equal(u1Lin.dimension.dir, "h", "90°-rotated footprint linear dimension keeps local dir='h'");
  assert.ok(near(u1Lin.dimension.offset, -4, 1e-2), "90°-rotated footprint linear dimension keeps local offset=-4");
  const u1Geom = WafflePCBDraw.dimensionGeometry(u1Lin);
  assert.ok(near(u1Geom.value, 10, 1e-2), "90°-rotated footprint linear dimension does not collapse to 0mm");
  const vThruBack = bd4.items.find(i => i.kind === "via" && i.backdrill);
  assert.equal(vThruBack.backdrill.diameter, undefined, "omitted backdrill.diameter does not mutate on re-import");
  assert.equal(u1Def.footprint.pads.length, 2, "custom pad with omitted w/h is not dropped");

  // Schematic-only project emits 0 STEP sidecars
  const pSchOnly = A.project("SchOnly");
  pSchOnly.documents = pSchOnly.documents.filter(d => d.kind === "schematic");
  pSchOnly.library.push({id: "d-sch-m3", name: "R1", prefix: "R", value: "10k", symbol: {pins: [{number: "1", x: 0, y: 0}], shapes: []}, model3d: {file: "r.step", stepText: sampleStep}});
  pSchOnly.documents[0].items.push({id: "i-r1", kind: "part", def: "d-sch-m3", ref: "R1", value: "10k", x: 10, y: 10, angle: 0});
  const expSchOnly = X.exportProject(pSchOnly);
  assert.equal(expSchOnly.files.filter(f => /\.step$/i.test(f.name)).length, 0, "schematic-only project emits no orphan STEP sidecars");

  // .SchLib showName:false, overlapping pin leads (no zero-length leak), disambiguated RECORD=45, array-input patternMap sync
  const schDefs = [
    {
      id: "sd-1", name: "CompA", prefix: "R", value: "1k", footprintName: "DUP_FP",
      symbol: {
        pins: [
          {number: "1", name: "A", x: 5.08, y: 0, showName: false, showDesignator: false},
          {number: "2", name: "B", x: 5.08, y: 0, showName: false}
        ],
        shapes: [
          {kind: "path", points: [[2.54, 0], [5.08, 0]], schPaint: {ink: "#000000", width: 0.254}},
          {kind: "path", points: [[2.54, 0], [5.08, 0]], schPaint: {ink: "#000000", width: 0.254}},
          {kind: "path", points: [[5.08, -2.54], [5.08, 0]], schPaint: {ink: "#800000", width: 0.254}}
        ]
      },
      footprint: {name: "DUP_FP", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top"}], shapes: []}
    },
    {
      id: "sd-2", name: "CompB", prefix: "R", value: "2k", footprintName: "DUP_FP",
      symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
      footprint: {name: "DUP_FP", pads: [{number: "1", x: 0, y: 0, w: 2, h: 2, layer: "Top"}], shapes: []}
    }
  ];
  const sLib1 = X.exportSchLib(schDefs, {name: "SyncLib"});
  const sRead1 = WaffleAltiumIO.read(sLib1.name, sLib1.bytes);
  const compA1 = sRead1.library.find(d => d.name === "CompA");
  const compB1 = sRead1.library.find(d => d.name === "CompB");
  assert.equal(compA1.symbol.pins[0].showName, false, "pin showName:false survives .SchLib round-trip");
  assert.equal(compA1.symbol.pins[0].showDesignator, false, "pin showDesignator:false survives .SchLib round-trip");
  assert.equal(compA1.symbol.shapes.filter(s => s.kind === "text").length, 0, "showName:false emits 0 pinNameFallback texts");
  const sLib2 = X.exportSchLib(sRead1.library, {name: "SyncLib"});
  const sRead2 = WaffleAltiumIO.read(sLib2.name, sLib2.bytes);
  assert.equal(sRead2.library[0].symbol.shapes.length, compA1.symbol.shapes.length, "overlapping pin leads do not leak zero-length paths across round-trips");
  assert.equal(compB1.footprintName, "DUP_FP_2", "array-input exportSchLib syncs disambiguated footprint name");
  const compB45s = (compB1.models || []).filter(m => /^pcblib$/i.test(m.type || ""));
  assert.ok(!compB1.footprints && compB45s.length <= 1, "no spurious second RECORD=45 emitted on disambiguated footprint");

  // .PcbLib non-CP1252 footprint name uses pure ASCII CFB key + SectionKeys, Bottom & mirrorOf 3D bodies, fidelity accuracy
  const p5 = A.project("PcbLibEdge");
  p5.library.push(
    {
      id: "fp-cjk", name: "基板_Ω_テスト", prefix: "U", value: "CJK",
      footprint: {
        name: "基板_Ω_テスト",
        pads: [
          {number: "1", x: 0, y: 0, w: 1.2, h: 0.8, shape: "roundrect", roundrectRadiusRatio: 0.25, layer: "Top"},
          {number: "2", x: 2, y: 0, w: 0, h: 0, layer: "Top"} // invalid skipped pad for fidelity check
        ],
        shapes: []
      }
    },
    {
      id: "fp-bot-orig", name: "BotOrig", prefix: "U", value: "B",
      footprint: {name: "BotOrig", pads: [{number: "1", x: 1, y: 2, w: 1, h: 1, layer: "Bottom"}], shapes: []}
    },
    {
      id: "fp-top-orig", name: "TopOrig", prefix: "U", value: "T",
      footprint: {name: "TopOrig", pads: [{number: "1", x: 1, y: 2, w: 1, h: 1, layer: "Top"}], shapes: []}
    },
    {
      id: "fp-top-mir", name: "TopOrig", prefix: "U", value: "T", mirrorOf: "fp-top-orig",
      footprint: {name: "TopOrig", pads: [{number: "1", x: -1, y: 2, w: 1, h: 1, layer: "Bottom"}], shapes: []}
    }
  );
  const b5 = p5.documents.find(d => d.kind === "pcb");
  b5.items = [
    {id: "i-bot", kind: "part", def: "fp-bot-orig", ref: "U1", value: "B", x: 10, y: 10, angle: 0, layer: "Bottom", pinNets: {},
      bodies3d: [{type: "extruded", layer: "Mechanical 13", side: "Bottom", ownerSide: "Bottom", at: [1, 2], angle: 0, minZ: 0, maxZ: 1, rings: [[[0, 1], [2, 1], [2, 3], [0, 3]]]}]},
    {id: "i-mir", kind: "part", def: "fp-top-mir", ref: "U2", value: "T", x: 20, y: 10, angle: 0, layer: "Bottom", pinNets: {},
      bodies3d: [{type: "extruded", layer: "Mechanical 13", side: "Bottom", ownerSide: "Bottom", at: [-1, 2], angle: 0, minZ: 0, maxZ: 1, rings: [[[-2, 1], [0, 1], [0, 3], [-2, 3]]]}]}
  ];
  const pcb5Exp = WaffleTranslators.export("altium", p5, {scope: "pcblib"});
  const pcb5File = pcb5Exp.files[0];
  const pcb5Streams = WaffleAltiumIO.streams(pcb5File.bytes);
  assert.ok(pcb5Streams.has("sectionkeys"), "non-CP1252 footprint name registers ASCII storage key in SectionKeys");
  for (const k of pcb5Streams.keys()) if (k !== "\u0001sh33tj5") assert.ok(/^[\x20-\x7e/]+$/.test(k), "CFB stream path is pure ASCII: " + k);
  const pcb5Back = WaffleAltiumIO.read(pcb5File.name, pcb5File.bytes);
  const cjkBack = pcb5Back.library.find(d => d.footprint.name === "基板_Ω_テスト");
  assert.ok(cjkBack && cjkBack.footprint.pads[0].shape === "roundrect", "non-CP1252 footprint & roundrect pad survive round-trip");
  // The library's own list holds Windows-1252 only, and readers look the footprint up by that name (KiCad gives up
  // the whole library when it differs), so one plain spelling stands everywhere. The name itself starts the description.
  const cjkName = "U+57FAU+677F_U+03A9_U+30C6U+30B9U+30C8";
  const holds = (bytes, text) => Buffer.from(bytes).toString("latin1").includes(Buffer.from(text).toString("latin1"));
  for (const [k, v] of pcb5Streams) if (/^(library\/|sectionkeys|[^/]*\/(parameters|data)$)/.test(k)) assert.ok(!holds(v, "%UTF8%PATTERN"), k);
  assert.ok(holds(pcb5Streams.get("library/data"), cjkName));
  assert.ok(pcb5Exp.report.notes.some(n => n.includes("\"基板_Ω_テスト\" is named \"" + cjkName + "\"")), "the notes name the new spelling");
  const wideName = Array.from("基板_Ω_テスト", ch => ch.charCodeAt(0)).join(",");
  assert.ok([...pcb5Streams.values()].some(v => holds(v, "|UNICODE__DESCRIPTION=" + wideName + "|UNICODE=EXISTS")), "the description is written as Altium's binary PCB records hold such text");
  // A reader that keeps only Altium's own field still has the name.
  const own = Buffer.from(Buffer.from(pcb5File.bytes).toString("latin1").replaceAll("%UTF8%DESCRIPTION", "%NONE%DESCRIPTION"), "latin1");
  assert.ok(WaffleAltiumIO.read(pcb5File.name, own).library.some(d => d.footprint.name === "基板_Ω_テスト"));
  const sch5 = X.exportSchLib([{...p5.library[0], symbol: {pins: [{number: "1", name: "A", x: 0, y: 0}], shapes: []}}], {name: "Sync"});
  assert.ok([...WaffleAltiumIO.streams(sch5.bytes).values()].some(v => holds(v, "|MODELNAME=" + cjkName + "|")), "the symbol library links to the footprint by the plain name");
  assert.equal(WaffleAltiumIO.read(sch5.name, sch5.bytes).library[0].footprintName, "基板_Ω_テスト", "and is read back with the footprint's own name");
  const botBack = pcb5Back.library.find(d => d.footprint.name === "BotOrig");
  // A library footprint is drawn as seen from the top, also one whose only part lies on the bottom of an imported board.
  const botPad = botBack.footprint.pads[0], botBody = botBack.footprint.bodies3d[0];
  assert.deepEqual([botPad.layer, botBody.side], ["Top", "Top"], "imported Bottom-side PcbDoc -> PcbLib turns pad and body back together");
  assert.ok(nearP([botPad.x, botPad.y], [1, -2], 1e-2) && nearP(botBody.at, [1, -2], 1e-2), "the body stays over its pad");
  const topBack = pcb5Back.library.find(d => d.footprint.name === "TopOrig");
  assert.equal(topBack.footprint.bodies3d.length, 1, "mirrorOf Bottom-only placement preserves 3D body on canonical Top footprint");
  assert.equal(topBack.footprint.bodies3d[0].side, "Top", "mirrorOf body is X-reflected back to Top");
  assert.ok(nearP(topBack.footprint.bodies3d[0].at, [1, 2], 1e-2), "mirrorOf body origin X-reflected from (-1,2) to (+1,2)");
  const padFidelity = pcb5Exp.report.kinds.find(k => k.kind === "Pad");
  assert.equal(padFidelity.dropped, 1, "translator fidelity accurately marks skipped invalid pad as dropped");

  // 3f. Round-2 polish regressions: trailing 0xA0 UTF-8, case-insensitive %utf8%, ASCII Fill mask, native/omitted-dir rotated linear dims,
  //     Waffle-flipped mirrorOf ownerSide, duplicate STEP modelId, Bottom STEP dedup sign, inline model3d dedup, Keep-Out+keepout, hidden pin lead.
  for (const s of ["3Π", "angle∠", "无", "Р"]) {
    const raw = AR.encodeCp1252(AR.record([["NAME", s]]), true);
    assert.equal(AR.asciiPropertyRecord(AR.decodeCp1252(raw), true, true).NAME, s, "asciiPropertyRecord preserves trailing 0xA0 UTF-8: " + s);
  }
  const lowerUtf8 = new TextEncoder().encode("|NAME=?|%utf8%NAME=Ω|");
  assert.ok(AR.textLine(lowerUtf8).includes("=Ω"), "textLine decodes lowercase %utf8%");
  assert.ok(AR.decodeAsciiUtf8Line(AR.decodeCp1252(lowerUtf8)).includes("=Ω"), "decodeAsciiUtf8Line decodes lowercase %utf8%");
  assert.ok(AR.inscribedPadSize([[-0.004, -1], [2, -1], [2, 1], [-0.004, 1]], 2, 2, 0) <= 0.004 * 2, "inscribedPadSize stays strictly inside polygon for small minDist");

  const fillMaskRead = WafflePCB.read("fill-mask.pcbdoc", null,
    "|RECORD=Board|VX0=0mil|VY0=0mil|VX1=100mil|VY1=0mil|VX2=100mil|VY2=100mil|VX3=0mil|VY3=100mil|\n" +
    "|RECORD=Fill|LAYER=TOP|X1=0mil|Y1=0mil|X2=100mil|Y2=100mil|ROTATION=0|SOLDERMASKEXPANSION_MODE=Manual|SOLDERMASKEXPANSION_MANUAL=4mil|");
  assert.ok(near(fillMaskRead.documents[0].items[0].maskExpansion, 0.1016, 1e-4), "ASCII RECORD=Fill preserves manual maskExpansion");

  // Native (stripped WAFFLE.DIM*) linear dimensions across 0/90/180/270 and omitted dim.dir at 90°
  for (const rotAngle of [0, 90, 180, 270]) {
    for (const dir of ["h", "v"]) {
      const pn = A.project("NativeDim");
      pn.library.push({
        id: "dn", name: "DN", prefix: "U", value: "D",
        footprint: {
          name: "DN", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top"}],
          shapes: [
            {kind: "path", layer: "Mechanical 2", width: 0.1, points: dir === "h" ? [[0, 0], [10, 0]] : [[0, 0], [0, 10]], dimension: {type: "linear", dir, offset: -4, textHeight: 1, units: "mm"}},
            {kind: "path", layer: "Mechanical 2", width: 0.1, points: [[0, 0], [10, 0]], dimension: {type: "linear", offset: -4, textHeight: 1, units: "mm"}}
          ]
        }
      });
      const bn = pn.documents.find(d => d.kind === "pcb");
      bn.outline = [[0, 0], [40, 0], [40, 40], [0, 40]];
      bn.items = [{id: "in", kind: "part", def: "dn", ref: "U1", value: "D", x: 20, y: 20, angle: rotAngle, layer: "Top", pinNets: {}}];
      const expN = X.exportBoard(pn, bn);
      // Full round-trip with omitted dim.dir
      const fullBack = WafflePCB.read("n.pcbdoc", null, expN.content);
      const fullShapes = fullBack.library[0].footprint.shapes.filter(s => s.dimension);
      assert.equal(fullShapes[1].dimension.dir, "h", "omitted dim.dir keeps local 'h' at angle=" + rotAngle);
      assert.ok(near(WafflePCBDraw.dimensionGeometry(fullShapes[1]).value, 10, 1e-2), "omitted dim.dir keeps 10mm at angle=" + rotAngle);
      // Stripped WAFFLE.DIM* native Altium import
      const stripped = expN.content.replace(/\|WAFFLE\.DIM[^|\r\n]*/g, "");
      const natBack = WafflePCB.read("n-nat.pcbdoc", null, stripped);
      const natDim = natBack.library[0].footprint.shapes.find(s => s.dimension).dimension;
      assert.equal(natDim.dir, dir, "stripped native linear dim dir matches at angle=" + rotAngle + " dir=" + dir);
      assert.ok(near(natDim.offset, -4, 1e-2), "stripped native linear dim offset matches at angle=" + rotAngle + " dir=" + dir + " (got " + natDim.offset + ")");
    }
  }

  // .PcbLib: Waffle-flipped mirrorOf with ownerSide:"Top", duplicate STEP modelId, Bottom STEP dedup sign, inline model3d dedup, Keep-Out+keepout
  const p6 = A.project("PcbLibRound2");
  const dupGuid = "{11111111-1111-1111-1111-111111111111}";
  const ring1 = [[[-1, -1], [1, -1], [1, 1], [-1, 1]]];
  p6.library.push(
    {id: "flip-orig", name: "FlipOrig", prefix: "U", value: "F", footprint: {name: "FlipOrig", pads: [{number: "1", x: 2, y: 0, w: 1, h: 1, layer: "Top"}], shapes: [{kind: "path", points: [[-2, 0], [2, 0]], layer: "Keep-Out", keepout: true, keepoutRestrictions: 3, width: 0.2}]}},
    {id: "flip-mir", name: "FlipOrig", prefix: "U", value: "F", mirrorOf: "flip-orig", footprint: {name: "FlipOrig", pads: [{number: "1", x: -2, y: 0, w: 1, h: 1, layer: "Bottom"}], shapes: []}},
    {id: "sm1", name: "SM1", prefix: "U", value: "1", footprint: {name: "SM1", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top"}], shapes: [],
      bodies3d: [{type: "step", side: "Top", at: [0, 0], angle: 0, rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 1, modelId: dupGuid, rings: ring1}],
      bodyModels: [{id: dupGuid, file: "a.step", stepText: sampleStep + "\n/* MODEL A */"}]}},
    {id: "sm2", name: "SM2", prefix: "U", value: "2", footprint: {name: "SM2", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top"}], shapes: [],
      bodies3d: [{type: "step", side: "Top", at: [0, 0], angle: 0, rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 1, modelId: dupGuid, rings: ring1}],
      bodyModels: [{id: dupGuid, file: "b.step", stepText: sampleStep + "\n/* MODEL B */"}]}},
    {id: "bot-a", name: "BOT_STEP", prefix: "U", value: "A", footprint: {name: "BOT_STEP", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Bottom"}], shapes: [],
      bodies3d: [{type: "step", side: "Bottom", at: [0, 0], angle: 90, rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 1, modelId: "{22222222-2222-2222-2222-222222222222}", rings: ring1}]}},
    {id: "bot-b", name: "BOT_STEP", prefix: "U", value: "B", footprint: {name: "BOT_STEP", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Bottom"}], shapes: [],
      bodies3d: [{type: "step", side: "Bottom", at: [0, 0], angle: 0, rotation: [0, 0, 90], dz: 0, minZ: 0, maxZ: 1, modelId: "{22222222-2222-2222-2222-222222222222}", rings: ring1}]}},
    {id: "inl-a", name: "INL_FP", prefix: "U", value: "A", footprint: {name: "INL_FP", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top"}], shapes: []}, model3d: {file: "box.step", stepText: sampleStep + "\n/* INL A */"}},
    {id: "inl-b", name: "INL_FP", prefix: "U", value: "B", footprint: {name: "INL_FP", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top"}], shapes: []}, model3d: {file: "box.step", stepText: sampleStep + "\n/* INL B */"}}
  );
  const b6 = p6.documents.find(d => d.kind === "pcb");
  b6.items = [
    {id: "i-flip", kind: "part", def: "flip-mir", ref: "U1", value: "F", x: 10, y: 10, angle: 0, layer: "Bottom", pinNets: {},
      bodies3d: [{type: "extruded", layer: "Mechanical 13", side: "Top", ownerSide: "Top", at: [2, 0], angle: 30, minZ: 0, maxZ: 1, rings: ring1}]}
  ];
  const pcb6 = X.exportPcbLib(p6, {name: "Round2Lib"});
  assert.equal(pcb6.counts.footprints, 7, "Bottom STEP 180°-apart & distinct inline model3d footprints do not falsely deduplicate");
  const back6 = WaffleAltiumIO.read(pcb6.name, pcb6.bytes);
  const flipBack = back6.library.find(d => d.footprint.name === "FlipOrig").footprint;
  assert.equal(flipBack.bodies3d[0].side, "Top", "Waffle-flipped mirrorOf body with ownerSide:'Top' stays on Top");
  assert.ok(nearP(flipBack.bodies3d[0].at, [2, 0], 1e-2), "Waffle-flipped mirrorOf body with ownerSide:'Top' stays at (+2, 0)");
  assert.ok(flipBack.shapes.some(s => s.layer === "Keepout" && s.keepoutRestrictions === 3), "Keep-Out + keepout:true graphic survives .PcbLib export");
  const sm1Back = back6.library.find(d => d.footprint.name === "SM1").footprint;
  const sm2Back = back6.library.find(d => d.footprint.name === "SM2").footprint;
  assert.notEqual(sm1Back.bodies3d[0].modelId, sm2Back.bodies3d[0].modelId, "distinct STEP payloads with colliding b.modelId get distinct IDs in Library/Models/Data");

  // Hidden .SchLib pin does not steal visible pin's lead
  const hidSym = {
    id: "hid-sym", name: "HidPinSym", prefix: "U", value: "H",
    symbol: {
      pins: [
        {number: "5", name: "GND", x: -5.08, y: 0, hidden: true},
        {number: "6", name: "SIG", x: -5.08, y: 0, hidden: false}
      ],
      shapes: [{kind: "path", points: [[-2.54, 0], [-5.08, 0]], schPaint: {ink: "#000000", width: 0.254}}]
    }
  };
  const hidRead = WaffleAltiumIO.read("hid.SchLib", X.exportSchLib([hidSym]).bytes);
  // The colour of a net's copper is written.
  const tinted = A.project("Tinted"), tintedBoard = tinted.documents.find(d => d.kind === "pcb");
  tintedBoard.items.push(...["A", "B"].map((net, k) => ({id: "t" + k, kind: "track", points: [[0, k], [5, k]], width: .2, layer: "Top", net}))); tintedBoard.netColors = {A: "#12ab00"};
  const tintedFile = X.exportBoard(tinted, tintedBoard);
  assert.deepEqual(WaffleAltiumIO.read(tintedFile.name, tintedFile.bytes).documents[0].netColors, {A: "#12ab00"});
  // Black is 0, which a library leaves out as a sheet does: it is written and read as black.
  const dark = {id: "dark", name: "Dark", prefix: "U", value: "", symbol: {pins: [], shapes: [{kind: "path", points: [[0, 0], [5.08, 2.54]], schPaint: {ink: "#000000", width: 0.254}}]}};
  const bytesOf = X.exportSchLib([dark]).bytes, inks = bytes => WaffleAltiumIO.read("Dark.SchLib", bytes).library[0].symbol.shapes.map(s => s.schPaint.ink);
  const without = CFB.read(bytesOf, {type: "array"}), at = without.FullPaths.findIndex(p => /Dark\/Data$/.test(p)), data = Buffer.from(without.FileIndex[at].content).toString("latin1");
  assert.match(data, /\|COLOR=0(?=[|\0])/);
  without.FileIndex[at].content = Buffer.from(data.replace(/\|COLOR=0(?=[|\0])/, "|C=00000"), "latin1");
  assert.deepEqual([bytesOf, new Uint8Array(CFB.write(without, {type: "buffer"}))].map(inks), [["#000000"], ["#000000"]]);
  assert.equal(hidRead.library[0].symbol.shapes.filter(s => s.kind === "path").length, 1, "visible pin retains its lead when overlapping hidden pin precedes it");

  // Round-3 polish checks: Bottom-side TH (no Bottom silk) keeps its body over its pins, same-named footprints with colliding b.modelId + distinct bodyModels do not false-dedup, empty-ring STEP does not embed orphan stream
  const p7 = A.project("Round3Edge");
  p7.library.push(
    {id: "bot-th", name: "BotTH", prefix: "J", value: "TH", footprint: {name: "BotTH", pads: [{number: "1", x: 2.54, y: 0, w: 1.8, h: 1.8, drill: 1.0, layer: "Multi"}], shapes: []}},
    {id: "same-a", name: "SAME_FP", prefix: "U", value: "A", footprint: {name: "SAME_FP", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top"}], shapes: [],
      bodies3d: [{type: "step", side: "Top", at: [0, 0], angle: 0, rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 1, modelId: dupGuid, rings: ring1}],
      bodyModels: [{id: dupGuid, file: "a.step", stepText: sampleStep + "\n/* SAME A */"}]}},
    {id: "same-b", name: "SAME_FP", prefix: "U", value: "B", footprint: {name: "SAME_FP", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top"}], shapes: [],
      bodies3d: [{type: "step", side: "Top", at: [0, 0], angle: 0, rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 1, modelId: dupGuid, rings: ring1}],
      bodyModels: [{id: dupGuid, file: "b.step", stepText: sampleStep + "\n/* SAME B */"}]}},
    {id: "empty-ring", name: "EmptyRingFP", prefix: "U", value: "E", footprint: {name: "EmptyRingFP", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top"}], shapes: [],
      bodies3d: [{type: "step", side: "Top", at: [0, 0], angle: 0, rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 1, modelId: "{33333333-3333-3333-3333-333333333333}", rings: []}],
      bodyModels: [{id: "{33333333-3333-3333-3333-333333333333}", file: "orphan.step", stepText: sampleStep + "\n/* ORPHAN */"}]}}
  );
  const b7 = p7.documents.find(d => d.kind === "pcb");
  b7.items = [{id: "i-bot-th", kind: "part", def: "bot-th", ref: "J1", value: "TH", x: 10, y: 10, angle: 0, layer: "Bottom", pinNets: {},
    bodies3d: [{type: "extruded", layer: "Mechanical 13", side: "Bottom", ownerSide: "Bottom", at: [2.54, 0], angle: 0, minZ: 0, maxZ: 2, rings: ring1}]}];
  const pcb7 = X.exportPcbLib(p7, {name: "Round3Lib"});
  assert.equal(pcb7.counts.footprints, 4, "same-named footprints with colliding b.modelId + distinct bodyModels do not false-dedup");
  assert.equal(pcb7.counts.models, 2, "empty-ring STEP body does not embed an orphan model stream");
  const back7 = WaffleAltiumIO.read(pcb7.name, pcb7.bytes);
  const botThBack = back7.library.find(d => d.footprint.name === "BotTH").footprint;
  assert.equal(botThBack.bodies3d[0].side, "Top", "Bottom-side TH footprint without Bottom silk is drawn as seen from the top, its 3D body too");
  assert.ok(nearP(botThBack.bodies3d[0].at, [2.54, 0], 1e-2), "Bottom-side TH footprint does not X-reflect 3D body away from its pins");

  // 3g. Round-2 Reviewer B regressions (B3: ASCII export resolveFootprint/displayModes/RECORD=45; B6: PcbLib primary model3d/height gating & footprints-only defs)
  {
    const pB = A.project("Round2BExport");
    const stepPrim = sampleStep + "\n/* PRIMARY_STEP */";
    const stepAlt = sampleStep + "\n/* ALT_STEP */";
    const multiDef = {
      id: "b3-multi", name: "MULTI_IC", prefix: "U", value: "IC1",
      height: 4.5,
      model3d: {file: "primary.step", stepText: stepPrim},
      footprintName: "FP_PRIM",
      footprintModels: [{name: "FP_MOD_ONLY", description: "Extra model option"}],
      symbol: {
        displayModes: ["Normal", "De Morgan", "IEC"],
        pins: [
          {number: "1", name: "IN", x: -5.08, y: 0, electrical: "input"},
          {number: "2", name: "OUT", x: 5.08, y: 0, electrical: "output", displayMode: 2}
        ],
        shapes: [
          {kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true, fill: true, displayMode: 0},
          {kind: "path", points: [[-2.54, -2.54], [2.54, 0], [-2.54, 2.54]], closed: true, fill: true, displayMode: 2}
        ]
      },
      footprint: {
        name: "FP_PRIM",
        pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top", net: "PRIM_ONLY_NET"}],
        shapes: []
      },
      footprints: [
        {
          name: "FP_PRIM",
          pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top", net: "PRIM_ONLY_NET"}],
          shapes: []
        },
        {
          name: "FP_ALT",
          height: 1.2,
          model3d: {file: "alt.step", stepText: stepAlt},
          pads: [
            {number: "1", x: -2, y: 0, w: 1.2, h: 0.8, layer: "Top", net: "ALT_PAD_NET"},
            {kind: "via", x: 0, y: 0, diameter: 0.5, drill: 0.2, fromLayer: "Top", toLayer: "Inner 1"}
          ],
          shapes: [{kind: "path", points: [[-1, -1], [1, -1]], width: 0.15, layer: "Inner 2", net: "ALT_SHAPE_NET"}]
        }
      ]
    };
    const fpsOnlyDef = {
      id: "b6-fps-only", name: "FPS_ONLY_COMP", prefix: "R", value: "1k",
      footprints: [{name: "ONLY_FP_0603", pads: [{number: "1", x: 0, y: 0, w: 0.8, h: 0.8, layer: "Top"}], shapes: []}]
    };
    const noAltModelDef = {
      id: "b6-leak-check", name: "LEAK_CHECK", prefix: "U", value: "L",
      height: 5.0,
      model3d: {file: "prim-only.step", stepText: stepPrim + "\n/* LEAK */"},
      footprint: {name: "LEAK_PRIM", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top"}], shapes: []},
      footprints: [
        {name: "LEAK_PRIM", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top"}], shapes: []},
        {name: "LEAK_ALT", pads: [{number: "1", x: 0, y: 0, w: 2, h: 2, layer: "Top"}], shapes: []}
      ]
    };
    pB.library.push(multiDef, fpsOnlyDef);
    const schB = pB.documents.find(d => d.kind === "schematic");
    const pcbB = pB.documents.find(d => d.kind === "pcb");
    pcbB.outline = [[0, 0], [50, 0], [50, 40], [0, 40]];
    schB.items.push({
      id: "s-u1", kind: "part", def: "b3-multi", ref: "U1", value: "IC1",
      footprintName: "FP_ALT", displayMode: 2, x: 20, y: 20, angle: 0
    });
    pcbB.items.push(
      {id: "b-u1", kind: "part", def: "b3-multi", ref: "U1", value: "IC1", footprintName: "FP_ALT", x: 20, y: 20, angle: 0, layer: "Top", pinNets: {}},
      {id: "b-r1", kind: "part", def: "b6-fps-only", ref: "R1", value: "1k", x: 35, y: 20, angle: 0, layer: "Top", pinNets: {}}
    );
    const expB = X.exportProject(pB);
    const schFile = expB.files.find(f => /\.schdoc$/i.test(f.name));
    const pcbFile = expB.files.find(f => /\.pcbdoc$/i.test(f.name));
    const stepFiles = expB.files.filter(f => /\.step$/i.test(f.name));
    // B3 Schematic assertions
    assert.ok(/DISPLAYMODECOUNT=3/.test(schFile.content), "B3 exportSchematic emits DISPLAYMODECOUNT=3 for displayModes");
    assert.ok(/DISPLAYMODE=2/.test(schFile.content), "B3 exportSchematic emits DISPLAYMODE=2");
    assert.ok(/OWNERPARTDISPLAYMODE=2/.test(schFile.content), "B3 exportSchematic tags pins & shapes with OWNERPARTDISPLAYMODE=2");
    assert.ok(expB.diagnostics.some(d => /De Morgan \(alternate\) symbol views/i.test(d)), "B3 exportSchematic reports alternate view diagnostic for displayModes.length > 1");
    assert.ok(/MODELNAME=FP_ALT\|MODELTYPE=PCBLIB\|[^\r\n]*ISCURRENT=T/.test(schFile.content), "B3 exportSchematic marks resolved footprint ISCURRENT=T");
    assert.ok(/MODELNAME=FP_PRIM\|MODELTYPE=PCBLIB/.test(schFile.content) && /MODELNAME=FP_MOD_ONLY\|MODELTYPE=PCBLIB/.test(schFile.content), "B3 exportSchematic emits alternate PCBLIB RECORD=45 entries");
    // B3 Board & Project assertions
    assert.ok(/PATTERN=FP_ALT/.test(pcbFile.content), "B3 exportBoard resolves alternate footprint PATTERN=FP_ALT");
    assert.ok(/PATTERN=ONLY_FP_0603/.test(pcbFile.content), "B3 exportBoard resolves footprints-only def");
    assert.ok(/NAME=ALT_PAD_NET/.test(pcbFile.content) && /NAME=ALT_SHAPE_NET/.test(pcbFile.content), "B3 exportBoard collects nets from resolved alternate footprint");
    assert.ok(!/NAME=PRIM_ONLY_NET/.test(pcbFile.content), "B3 exportBoard does not emit unused primary footprint net");
    assert.ok(/LAYERPAIR\d+LOW=TOP\|LAYERPAIR\d+HIGH=MID1/.test(pcbFile.content), "B3 exportBoard collects drill pairs from resolved alternate footprint");
    assert.equal(stepFiles.length, 1, "B3 exportProject collects STEP sidecar from resolved alternate footprint only");
    assert.equal(stepFiles[0].name, "alt.step", "B3 exportProject uses alternate fp.model3d without leaking def.model3d");

    // B6 PcbLib assertions: footprints-only def + no def.model3d / def.height leak onto alternates
    const pcbLibOnly = X.exportPcbLib([fpsOnlyDef], {name: "FpsOnlyLib"});
    assert.equal(pcbLibOnly.counts.footprints, 1, "B6 exportPcbLib accepts def.footprints-only definitions");
    const pcbLibOnlyBack = WaffleAltiumIO.read(pcbLibOnly.name, pcbLibOnly.bytes);
    assert.equal(pcbLibOnlyBack.library[0].footprint.name, "ONLY_FP_0603");

    const pcbLibLeak = X.exportPcbLib([noAltModelDef], {name: "LeakLib"});
    assert.equal(pcbLibLeak.counts.footprints, 2, "B6 exports both primary and alternate footprints");
    assert.equal(pcbLibLeak.counts.bodies3d, 1, "B6 def.model3d does not leak onto alternate footprint");
    const leakBack = WaffleAltiumIO.read(pcbLibLeak.name, pcbLibLeak.bytes);
    const leakPrim = leakBack.library.find(d => d.footprint.name === "LEAK_PRIM").footprint;
    const leakAlt = leakBack.library.find(d => d.footprint.name === "LEAK_ALT").footprint;
    assert.equal(leakPrim.bodies3d?.length, 1, "B6 primary footprint keeps def.model3d body");
    assert.ok(near(leakPrim.height, 5.0, 1e-2), "B6 primary footprint keeps def.height");
    assert.ok(!leakAlt.bodies3d?.length, "B6 alternate footprint has no leaked def.model3d body");
    assert.ok(!leakAlt.height, "B6 alternate footprint has no leaked def.height");
  }

  console.log("PASS deep regressions + round-2 fixes + round-2/3 reviewer checks");
}

// One footprint has one name in the board, the schematic and both libraries, as Altium and KiCad find it by that: numbered
// where two share it or differ in case only, at most 255 bytes, in Windows-1252. The full name is read back from each.
{
  const long = "x".repeat(300), names = ["基板", "SAME", "SAME", "Case", "CASE", long + "A", long + "B"];
  const project = A.project("Names"), board = project.documents.find(d => d.kind === "pcb"), sheet = project.documents.find(d => d.kind === "schematic");
  board.outline = [[0, 0], [90, 0], [90, 50], [0, 50]];
  names.forEach((name, k) => {
    project.library.push({id: "d" + k, name: "PART" + k, prefix: "U", value: "", symbol: {pins: [{number: "1", name: "A", x: 0, y: 0}], shapes: []},
      footprint: {name, pads: [{number: "1", x: 0, y: 0, w: 1 + k / 10, h: 1, shape: "rect", layer: "Top"}], shapes: []}});
    for (const d of [board, sheet]) d.items.push({id: d.id + k, kind: "part", def: "d" + k, ref: "U" + k, value: "v", link: "l" + k, x: 10 + 10 * k, y: 10, angle: 0, ...(d === board ? {layer: "Top", pinNets: {}} : {})});
  });
  const pcb = X.exportBoard(project, board), sch = X.exportSchematic(project, sheet), all = X.exportProject(project);
  const pcbLib = X.exportPcbLib(project, {name: "Names"}), schLib = X.exportSchLib(project, {name: "Names"});
  const found = (text, key) => [...text.matchAll(new RegExp("\\|" + key + "=([^|\\r\\n\\0]*)", "g"))].map(m => m[1]);
  const inBoard = found(pcb.content, "PATTERN"), full = ["基板", "SAME", "SAME_2", "Case", "CASE_2", ...names.slice(5)];
  assert.deepEqual(inBoard.slice(0, 5), ["U+57FAU+677F", "SAME", "SAME_2", "Case", "CASE_2"]);
  assert.equal(new Set(inBoard).size, names.length);
  assert.ok(inBoard.every(name => name.length <= 255));
  const file = ext => all.files.find(f => f.name.endsWith(ext)).content, inside = lib => [...WaffleAltiumIO.streams(lib.bytes).values()].map(v => Buffer.from(v).toString("latin1")).join("");
  for (const other of [found(file(".PcbDoc"), "PATTERN"), found(sch.content, "MODELNAME"), found(file(".SchDoc"), "MODELNAME"), found(inside(schLib), "MODELNAME"), found(inside(pcbLib), "PATTERN")])
    assert.deepEqual([...other].sort(), [...inBoard].sort());
  for (const [out, read] of [[pcb, d => d.footprint.name], [pcbLib, d => d.footprint.name], [sch, d => d.footprintName], [schLib, d => d.footprintName]])
    assert.deepEqual(WaffleAltiumIO.read(out.name, out.bytes).library.map(read).sort(), [...full].sort());
  assert.ok(all.diagnostics.some(n => n.includes("\"基板\" is named \"U+57FAU+677F\"")));
  // A text board of an earlier version has the name in its own field.
  const line = "|RECORD=Component|ID=0|LAYER=TOP|X=0mil|Y=0mil|ROTATION=0|PATTERN=??|%UTF8%PATTERN=" + Buffer.from("基板").toString("latin1") + "|SOURCEDESIGNATOR=U1\r\n|RECORD=Pad|COMPONENT=0|NAME=1|LAYER=TOP|X=0mil|Y=0mil|XSIZE=40mil|YSIZE=40mil|SHAPE=RECTANGLE|HOLESIZE=0mil|ROTATION=0\r\n";
  assert.equal(WafflePCB.read("Old.PcbDoc", null, line).library[0].footprint.name, "基板");
}

// A board file holds a footprint for every part. Exported again, each part keeps its name, which the user's own library
// has. Copies that differ in what belongs to the part are one footprint of the library; of others the one of most
// parts has the plain name. A footprint made in Waffle is numbered beside them, alike in all files.
{
  // The same land pattern as a file holds it for one part: on either side, with a line drawn from either end.
  const copyOf = (k, {below = false, reversed = false, w = 1, mask, tent, bodies3d} = {}) => {
    const s = below ? -1 : 1, line = [[-2, s * 1], [2, s * 1]], side = below ? "Bottom" : "Top", silk = below ? "Bottom silk" : "Silk";
    return {id: "d" + k, name: "CHIP", prefix: "R", value: "", sourceName: "Old.PcbDoc", footprint: {name: "CHIP", ...(bodies3d && {bodies3d}),
      pads: [["1", -1, .25], ["2", 1, -.25]].map(([number, x, y]) => ({number, x, y: s * y, w, h: .8, shape: "rect", angle: below ? 180 : 0, layer: side, ...(mask && {maskExpansion: mask}), ...(tent && {tent})})),
      shapes: [{kind: "path", layer: silk, width: .1, points: reversed ? line.reverse() : line},
        {kind: "text", layer: below ? "Mechanical 3" : "Mechanical 2", text: ".Designator", x: k / 10, y: 0, size: 1, width: .1, angle: k * 90}]}};
  };
  const body = [{id: "b", type: "extruded", side: "Top", ownerSide: "Top", at: [0, 0], angle: 0, rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 1, rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]]}];
  const project = A.project("Again"), board = project.documents.find(d => d.kind === "pcb");
  board.sourceName = "Old.PcbDoc"; board.outline = [[0, 0], [90, 0], [90, 50], [0, 50]];
  const copies = [{w: 1.4}, {}, {reversed: true}, {below: true}, {mask: .1}, {bodies3d: body}];
  project.library.push(...copies.map((c, k) => copyOf(k, c)));
  copies.forEach((c, k) => board.items.push({id: "p" + k, kind: "part", def: "d" + k, ref: "R" + k, value: "v", x: 10 + 8 * k, y: 10, angle: 0, layer: c.below ? "Bottom" : "Top", pinNets: {}}));
  const patterns = file => [...file.content.matchAll(/\|PATTERN=([^|\r\n]*)/g)].map(m => m[1]);
  const out = X.exportBoard(project, board), lib = X.exportPcbLib(project, {name: "Again"});
  assert.deepEqual(patterns(out), copies.map(() => "CHIP"));
  assert.ok(!out.diagnostics.some(n => /is named/.test(n)));
  const read = WaffleAltiumIO.read(lib.name, lib.bytes).library.map(d => [d.footprint.name, +d.footprint.pads[0].w.toFixed(3)]).sort();
  assert.deepEqual(read, [["CHIP", 1], ["CHIP_2", 1.4]], "the footprint of most parts is the library's");
  assert.ok(lib.diagnostics.some(n => /^Parts with the footprint "CHIP" differ\..* and 1 other as "CHIP_2"\.$/.test(n)), lib.diagnostics.join("\n"));
  assert.deepEqual(copies.map((c, k) => lib.patternMap.get("d" + k)), ["CHIP_2", ...copies.slice(1).map(() => "CHIP")]);
  // The same land pattern made in Waffle is that footprint; another one of the name is numbered.
  for (const [w, name] of [[1, "CHIP"], [1.8, "CHIP_3"]]) {
    const {sourceName, ...made} = copyOf(9, {w});
    made.footprint.shapes[1].angle = 0;
    const more = {...project, library: [...project.library, made], documents: project.documents.map(d => d === board ? {...board, items: [...board.items, {...board.items[1], id: "p9", def: "d9", ref: "R9", x: 80}]} : d)};
    assert.equal(patterns(X.exportBoard(more, more.documents.find(d => d.kind === "pcb"))).at(-1), name);
    assert.equal(X.exportPcbLib(more, {name: "Again"}).patternMap.get("d9"), name);
  }
  // The library has the mask, paste and tenting that most parts use, whichever side those lie on, and says so.
  const libraryOf = list => {
    const one = {...project, library: list.map((c, k) => ({...copyOf(k, c), ...c.def})), documents: [{...board, items: list.map((c, k) => ({...board.items[0], id: "p" + k, def: "d" + k, ref: "R" + k, layer: c.below ? "Bottom" : "Top"}))}]};
    const made = X.exportPcbLib(one, {name: "Again"});
    return {one, made, read: WaffleAltiumIO.read(made.name, made.bytes).library.map(d => d.footprint)};
  };
  const settings = list => {
    const {made, read} = libraryOf(list);
    assert.equal(read.length, 1);
    return [read[0].pads.map(p => p.maskExpansion == null ? null : +p.maskExpansion.toFixed(3)), read[0].pads[0].layer, made.diagnostics.filter(n => /^Parts with the footprint "CHIP" have different solder mask, paste mask or tenting settings\./.test(n)).length];
  };
  assert.deepEqual(settings([{mask: .1}, {mask: .2}, {mask: .2}]), [[.2, .2], "Top", 1]);
  assert.deepEqual(settings([{mask: .1}, {mask: .2, below: true}, {mask: .2, below: true}]), [[.2, .2], "Top", 1]);
  assert.deepEqual(settings([{mask: .1}, {}, {}]), [[null, null], "Top", 1]);
  assert.deepEqual(settings([{mask: .1, below: true}, {mask: .2, below: true}, {mask: .2, below: true}]), [[.2, .2], "Top", 1]);
  assert.deepEqual(settings([{mask: .2}, {mask: .2, below: true}]), [[.2, .2], "Top", 0]);
  // Tenting changes sides with the part.
  const covered = [{}, {below: true, tent: {bottom: true}}, {below: true, tent: {bottom: true}}];
  assert.deepEqual(libraryOf(covered).read[0].pads.map(p => [!!p.tent?.top, !!p.tent?.bottom]), [[true, false], [true, false]]);
  // Lines through the same points are one only when they join them alike, from either end.
  const drawn = (...points) => ({def: {footprint: {...copyOf(0).footprint, shapes: [{kind: "path", layer: "Silk", width: .1, points}]}}});
  const [a, b, c, d] = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  assert.equal(libraryOf([drawn(a, b, c, d), drawn(d, c, b, a)]).read.length, 1);
  assert.equal(libraryOf([drawn(a, b, c, d), drawn(a, b, d, c)]).read.length, 2, "a box is not a Z");
  // A region is its outline and its holes, however its plain polygon is cut open to reach them.
  const ring = (list, dx = 0) => list.map((q, k) => ({kind: "line", a: [q[0] + dx, q[1]], b: [list[(k + 1) % 4][0] + dx, list[(k + 1) % 4][1]]}));
  const region = (cutouts, points = [a, b, c, d]) => ({def: {footprint: {...copyOf(0).footprint, shapes: [{kind: "path", layer: "Top", width: 0, closed: true, fill: true, points,
    regionShape: {version: 1, contour: ring([a, b, c, d]), cutouts, sig: WaffleBoardShape.signature(points)}}]}}});
  const small = [a, b, c, d].map(q => q.map(v => v / 4)), cut = [[1, .25], [.25, .25], [-.25, .25], [-.25, -.25], [.25, -.25], [.25, .25], [1, .25]];
  assert.equal(libraryOf([region([ring(small)]), region([ring(small, .5)])]).read.length, 2, "a hole in another place");
  assert.equal(libraryOf([region([ring(small)]), region([])]).read.length, 2, "a hole or none");
  assert.equal(libraryOf([region([ring(small)]), region([ring(small)], [a, b, ...cut, c, d]), region([ring([...small.slice(2), ...small.slice(0, 2)])])]).read.length, 1);
  // Footprints of one name from two library files: the board names the one its part has in the library.
  const two = libraryOf([{def: {sourceName: "One.PcbLib"}}, {w: 1.4, def: {sourceName: "Two.PcbLib"}}]);
  assert.deepEqual(["d0", "d1"].map(id => two.made.patternMap.get(id)), ["CHIP", "CHIP_2"]);
  assert.deepEqual(patterns(X.exportBoard(two.one, two.one.documents[0])), ["CHIP", "CHIP_2"]);
}

// A footprint via keeps its land on each layer in the library, and a pad its corner on each layer in a text board.
{
  const lands = {Top: {diameter: .8}, Mid: {diameter: .5}, Bottom: {diameter: .9}}, row = (shape, ratio) => ({w: 2, h: 1.6, shape, ...(ratio && {roundrectRadiusRatio: ratio})});
  const pads = [{number: "1", x: 5, y: 0, w: 2, h: 1.6, drill: .6, layer: "Multi", shape: "roundrect", roundrectRadiusRatio: .25, stackMode: "tmb", padStack: {Top: row("roundrect", .1), Mid: row("round"), Bottom: row("roundrect", .4)}},
    {kind: "via", x: 0, y: 0, diameter: .9, drill: .3, fromLayer: "Top", toLayer: "Bottom", stackMode: "tmb", padStack: lands}];
  const project = A.project("Stacks"), board = project.documents.find(d => d.kind === "pcb");
  project.library.push({id: "s", name: "S", prefix: "U", value: "", footprint: {name: "S", pads, shapes: []}});
  board.items.push({id: "u", kind: "part", def: "s", ref: "U1", value: "v", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {}});
  const lib = X.exportPcbLib(project, {name: "Stacks"}), text = X.exportBoard(project, board);
  const [inLib, inText] = [lib, text].map(o => WaffleAltiumIO.read(o.name, o.bytes).library[0].footprint.pads);
  for (const read of [inLib, inText]) {
    const via = read.find(p => p.kind === "via"), pad = read.find(p => p.number === "1");
    assert.deepEqual(Object.values(via.padStack).map(l => +l.diameter.toFixed(3)), [.8, .5, .9]);
    assert.deepEqual([pad.padStack.Top, pad.padStack.Bottom].map(l => l.roundrectRadiusRatio), [.1, .4]);
  }
  assert.ok(!lib.diagnostics.some(n => /via/i.test(n)));
}

// Binary .SchLib FileHeader grid & display unit round-trip (#379): preserves imported SchLib grid
// metadata, project sheet grid/units, and explicit options, falling back to Altium 100 mil / mm defaults.
{
  const readFileHeader = bytes => {
    const fh = WaffleAltiumIO.streams(bytes).get("fileheader");
    const fr = WaffleAltiumRecords.frame(fh, 0, 4, ["a", "b"]);
    return WaffleAltiumRecords.propertyRecord(fr.payload, true, false);
  };
  const bareDef = {id: "g1", name: "GridSym", prefix: "U", value: "SYM",
    symbol: {pins: [{number: "1", name: "A", x: -5.08, y: 0}], shapes: []}};

  // 1. Bare symbol array with no grid metadata falls back cleanly to Altium defaults (100 mil, snap on, mm).
  const defExp = X.exportSchLib([bareDef], {name: "Defaults"});
  const defRec = readFileHeader(defExp.bytes);
  assert.deepEqual([defRec.SNAPGRIDON, defRec.SNAPGRIDSIZE, defRec.VISIBLEGRIDON, defRec.VISIBLEGRIDSIZE, defRec.DISPLAY_UNIT],
    ["T", "10", "T", "10", "4"], "unset SchLib grid falls back to Altium 100 mil / mm defaults");

  // 2. Project with custom metric 1.0 mm grid, snap OFF, 2.0 mm visible grid, mil display units.
  const proj = A.project("GridProj", [bareDef]);
  proj.units = "mil";
  const sh = proj.documents.find(d => d.kind === "schematic");
  sh.grid = 1.0; sh.snapGridOn = false; sh.visibleGrid = 2.0;
  const projExp = X.exportSchLib(proj, {name: "ProjGrid"});
  const projRec = readFileHeader(projExp.bytes);
  assert.deepEqual([projRec.SNAPGRIDON, projRec.SNAPGRIDSIZE, projRec.SNAPGRIDSIZE_FRAC, projRec.VISIBLEGRIDON, projRec.VISIBLEGRIDSIZE, projRec.VISIBLEGRIDSIZE_FRAC, projRec.DISPLAY_UNIT],
    [undefined, "3", "93701", "T", "7", "87402", "0"], "project metric grid, snap off, visible grid and mil unit exported");

  // 3. Re-import preserves schLibGrid on both the result and each symbol, and re-exporting round-trips losslessly.
  const back = WaffleAltiumIO.read(projExp.name, projExp.bytes);
  assert.ok(back.schLibGrid && Math.abs(back.schLibGrid.grid - 1.0) < 3e-6);
  assert.equal(back.schLibGrid.snapGridOn, false);
  assert.ok(Math.abs(back.schLibGrid.visibleGrid - 2.0) < 3e-6);
  assert.equal(back.schLibGrid.visibleGridOn, true);
  assert.equal(back.schLibGrid.displayUnit, 0);
  assert.deepEqual(back.library[0].schLibGrid, back.schLibGrid);

  const rtExp = X.exportSchLib(back.library, {name: "RoundTripGrid"});
  const rtRec = readFileHeader(rtExp.bytes);
  assert.deepEqual([rtRec.SNAPGRIDON, rtRec.SNAPGRIDSIZE, rtRec.SNAPGRIDSIZE_FRAC, rtRec.VISIBLEGRIDON, rtRec.VISIBLEGRIDSIZE, rtRec.VISIBLEGRIDSIZE_FRAC, rtRec.DISPLAY_UNIT],
    [undefined, "3", "93701", "T", "7", "87402", "0"], "imported SchLib grid metadata round-trips identically");

  // 4. ASCII SchLib with custom grid & visible grid off, and minimal ASCII SchLib without grid fields.
  const asciiCustom = [
    "|HEADER=Protel for Windows - Schematic Library Editor Ascii File Version 5.0|WEIGHT=2|MINORVERSION=9|SNAPGRIDON=T|SNAPGRIDSIZE=5|VISIBLEGRIDSIZE=20|DISPLAY_UNIT=0",
    "|RECORD=1|LIBREFERENCE=ASC1|PARTCOUNT=2|CURRENTPARTID=1|DISPLAYMODECOUNT=1",
    "|RECORD=2|OWNERINDEX=0|OWNERPARTID=1|LOCATION.X=0|LOCATION.Y=0|PINLENGTH=10|NAME=P1|DESIGNATOR=1"
  ].join("\r\n");
  const ascBack = WaffleAltiumIO.read("Custom.SchLib", WaffleAltiumRecords.encodeCp1252(asciiCustom));
  assert.deepEqual(ascBack.schLibGrid, {grid: 1.27, snapGridOn: true, visibleGrid: 5.08, visibleGridOn: false, displayUnit: 0});
  const ascRtRec = readFileHeader(X.exportSchLib(ascBack.library, {name: "AscRt"}).bytes);
  assert.deepEqual([ascRtRec.SNAPGRIDON, ascRtRec.SNAPGRIDSIZE, ascRtRec.VISIBLEGRIDON, ascRtRec.VISIBLEGRIDSIZE, ascRtRec.DISPLAY_UNIT],
    ["T", "5", undefined, "20", "0"], "ASCII SchLib grid metadata round-trips into binary SchLib");

  const asciiBare = [
    "|HEADER=Protel for Windows - Schematic Library Editor Ascii File Version 5.0|WEIGHT=2|MINORVERSION=9",
    "|RECORD=1|LIBREFERENCE=BARE1|PARTCOUNT=2|CURRENTPARTID=1|DISPLAYMODECOUNT=1",
    "|RECORD=2|OWNERINDEX=0|OWNERPARTID=1|LOCATION.X=0|LOCATION.Y=0|PINLENGTH=10|NAME=P1|DESIGNATOR=1"
  ].join("\r\n");
  const bareBack = WaffleAltiumIO.read("Bare.SchLib", WaffleAltiumRecords.encodeCp1252(asciiBare));
  assert.equal(bareBack.schLibGrid, undefined, "minimal ASCII SchLib without grid fields leaves schLibGrid unset");
  const bareRtRec = readFileHeader(X.exportSchLib(bareBack.library, {name: "BareRt"}).bytes);
  assert.deepEqual([bareRtRec.SNAPGRIDON, bareRtRec.SNAPGRIDSIZE, bareRtRec.VISIBLEGRIDON, bareRtRec.VISIBLEGRIDSIZE, bareRtRec.DISPLAY_UNIT],
    ["T", "10", "T", "10", "4"]);

  // 5. Explicit export options override imported metadata and project settings.
  const optExp = X.exportSchLib(back.library, {name: "OptGrid", grid: 0.5, snapGridOn: true, visibleGrid: 2.54, visibleGridOn: false, displayUnit: 4});
  const optRec = readFileHeader(optExp.bytes);
  assert.deepEqual([optRec.SNAPGRIDON, optRec.SNAPGRIDSIZE, optRec.SNAPGRIDSIZE_FRAC, optRec.VISIBLEGRIDON, optRec.VISIBLEGRIDSIZE, optRec.DISPLAY_UNIT],
    ["T", "1", "96850", undefined, "10", "4"], "explicit options override imported SchLib grid");

  // 6. A metric project containing an imported mil SchLib symbol uses the project's sheet grid/units
  // (not the imported symbol's def.schLibGrid), and falls back to sheet.schRestored.sheet for visible grid.
  const vendorAscii = [
    "|HEADER=Protel for Windows - Schematic Library Editor Ascii File Version 5.0|WEIGHT=2|MINORVERSION=9|SNAPGRIDON=T|SNAPGRIDSIZE=10|VISIBLEGRIDON=T|VISIBLEGRIDSIZE=10|DISPLAY_UNIT=0",
    "|RECORD=1|LIBREFERENCE=VEND1|PARTCOUNT=2|CURRENTPARTID=1|DISPLAYMODECOUNT=1",
    "|RECORD=2|OWNERINDEX=0|OWNERPARTID=1|LOCATION.X=0|LOCATION.Y=0|PINLENGTH=10|NAME=P1|DESIGNATOR=1"
  ].join("\r\n");
  const vendorRead = WaffleAltiumIO.read("Vendor.SchLib", WaffleAltiumRecords.encodeCp1252(vendorAscii));
  assert.deepEqual(vendorRead.library[0].schLibGrid, {grid: 2.54, snapGridOn: true, visibleGrid: 2.54, visibleGridOn: true, displayUnit: 0});
  const mixedProj = A.project("MetricWithVendor", [vendorRead.library[0], bareDef]);
  const mixedSheet = mixedProj.documents.find(d => d.kind === "schematic");
  mixedSheet.grid = 1.0;
  mixedSheet.schRestored = {sheet: {grid: 5.08, showGrid: false}};
  const mixedRec = readFileHeader(X.exportSchLib(mixedProj, {name: "MixedLib"}).bytes);
  assert.deepEqual([mixedRec.SNAPGRIDON, mixedRec.SNAPGRIDSIZE, mixedRec.SNAPGRIDSIZE_FRAC, mixedRec.VISIBLEGRIDON, mixedRec.VISIBLEGRIDSIZE, mixedRec.DISPLAY_UNIT],
    ["T", "3", "93701", undefined, "20", "4"], "project sheet grid, schRestored.sheet visible grid, and mm unit win over an imported symbol's schLibGrid");
  // Standalone export of the same imported symbol array still preserves its imported SchLib grid & mil unit.
  const standaloneRec = readFileHeader(X.exportSchLib(vendorRead.library, {name: "VendorOnly"}).bytes);
  assert.deepEqual([standaloneRec.SNAPGRIDON, standaloneRec.SNAPGRIDSIZE, standaloneRec.VISIBLEGRIDON, standaloneRec.VISIBLEGRIDSIZE, standaloneRec.DISPLAY_UNIT],
    ["T", "10", "T", "10", "0"], "standalone SchLib export preserves imported def.schLibGrid");
  console.log("PASS .SchLib FileHeader snap/visible grid and DISPLAY_UNIT round-trip");
}
