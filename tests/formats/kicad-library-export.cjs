"use strict";
// KiCad .kicad_sym and .kicad_mod library export & round-trip fidelity tests.
// Covers synthetic multi-unit / De Morgan symbols, all 12 electrical pin types & 9 pin styles,
// rich footprint pad shapes/slots/margins/3D models, real tests/fixtures/kicad/ round-trips,
// and WaffleTranslators integration. Runs under Node and JSC (scripts/test-jsc.sh).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");

for (const f of [
  "model", "parts", "sch-objects", "sch-curves", "hierarchy",
  "board-shape", "board-shape-sources", "pcb-appearance", "pcb-pours",
  "sha256", "source-file", "library-pairing", "library-store", "component-families",
  "zip", "sexpr", "import-formats", "kicad-records", "import-kicad", "library-import-kicad",
  "kicad-export", "kicad-schematic", "kicad-library-export",
  "translator-table", "translator-registry", "translator-provenance", "translator-exports", "translators"
]) {
  require(appFile(f + ".js"));
}

const A = globalThis.Waffle;
const S = globalThis.WaffleSexpr;
const LE = globalThis.WaffleKiCadLibraryExport;
const LI = globalThis.WaffleLibraryImportKiCad;
const near = (a, b, tol = 1e-3) => Math.abs(a - b) <= tol;

// ------------------------------------------------------------------ 1. Rich synthetic .kicad_sym export + round-trip
{
  // KiCad's pin types with the code Waffle has for each, and its pin styles.
  const TYPES = {input: 0, output: 2, bidirectional: 1, tri_state: 5, passive: 4, free: 4, unspecified: 4, power_in: 7, power_out: 7, open_collector: 3, open_emitter: 6, no_connect: 4};
  const STYLES = ["line", "inverted", "clock", "inverted_clock", "input_low", "clock_low", "output_low", "edge_clock_high", "non_logic"];
  const allElecPins = Object.entries(TYPES).map(([kType, electrical], i) => {
    const style = STYLES[i % STYLES.length];
    return {
      x: -7.62, y: -12.7 + i * 2.54, number: String(i + 1), name: "P_" + kType.toUpperCase(),
      electrical, kicadElectrical: kType, kicadPinStyle: style,
      ...(kType === "no_connect" ? {hidden: true} : {})
    };
  });
  // Add cardinal lead segments for each non-hidden pin
  const elecLeads = allElecPins.filter(p => !p.hidden).map(p => ({
    kind: "path", style: "body", points: [[p.x, p.y], [-5.08, p.y]], closed: false, fill: false, width: 0
  }));

  const multiUnitDef = {
    id: "def-multi",
    name: "DUAL_LOGIC",
    prefix: "U",
    value: "74LVC2G00",
    description: "Dual 2-input NAND gate with De Morgan alternate",
    footprintName: "SOIC-8",
    parameters: {
      DATASHEET: "https://example.org/74lvc2g00.pdf",
      Keywords: "nand gate dual",
      "Footprint filters": "SOIC*8*",
      MPN: "SN74LVC2G00DCTR",
      Manufacturer: "TI"
    },
    symbol: {
      parts: 2,
      alternate: true,
      pins: [
        // Unit 1 pins (shared across De Morgan body styles: alt omitted)
        {x: -7.62, y: -2.54, number: "1", name: "A", electrical: 0, part: 1},
        {x: -7.62, y: 2.54, number: "2", name: "B", electrical: 0, part: 1, kicadPinStyle: "clock"},
        {x: 7.62, y: 0, number: "3", name: "Y", electrical: 2, part: 1, kicadPinStyle: "inverted"},
        // Unit 2 pins
        {x: -7.62, y: -2.54, number: "5", name: "A", electrical: 0, part: 2},
        {x: -7.62, y: 2.54, number: "6", name: "B", electrical: 0, part: 2},
        {x: 7.62, y: 0, number: "7", name: "Y", electrical: 2, part: 2},
        // Shared power pins (part 0)
        {x: 0, y: -7.62, number: "8", name: "VCC", electrical: 7, part: 0},
        {x: 0, y: 7.62, number: "4", name: "GND", electrical: 7, part: 0}
      ],
      shapes: [
        // Pin leads
        {kind: "path", style: "body", points: [[-7.62, -2.54], [-5.08, -2.54]], width: 0, part: 1},
        {kind: "path", style: "body", points: [[-7.62, 2.54], [-5.08, 2.54]], width: 0, part: 1},
        {kind: "path", style: "body", points: [[7.62, 0], [5.08, 0]], width: 0, part: 1},
        {kind: "path", style: "body", points: [[0, -7.62], [0, -5.08]], width: 0, part: 0},
        {kind: "path", style: "body", points: [[0, 7.62], [0, 5.08]], width: 0, part: 0},
        // Unit 1 normal body (rectangle + circle + arc + bezier + text)
        {kind: "path", style: "body", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true, fill: true, width: 0.254, part: 1, alt: false},
        {kind: "circle", style: "body", x: 5.588, y: 0, r: 0.508, width: 0.254, part: 1, alt: false},
        {kind: "path", style: "body", points: [[0, -2.54], [2.54, 0], [0, 2.54]], arc: {kind: "arc", c: [0, 0], r: 2.54, start: 90, end: -90, ccw: false}, width: 0.2, part: 1, alt: false},
        {kind: "path", style: "body", points: [[-2, 0], [0, -1.5], [2, 0]], bezier: {controlPoints: [[0, 0], [1, -2], [3, -2], [4, 0]]}, width: 0.15, part: 1, alt: false},
        {kind: "text", style: "body", x: 0, y: 0, text: "&", size: 1.5, part: 1, alt: false},
        // Unit 1 De Morgan alternate body (polyline triangle)
        {kind: "path", style: "body", points: [[-5.08, -5.08], [5.08, 0], [-5.08, 5.08]], closed: true, fill: false, width: 0.254, part: 1, alt: true},
        // Unit 2 body
        {kind: "path", style: "body", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true, fill: true, width: 0.254, part: 2, alt: false}
      ]
    }
  };

  const elecTestDef = {
    id: "def-elec",
    name: "ALL_PIN_TYPES",
    prefix: "IC",
    value: "ALL_PIN_TYPES",
    symbol: {
      pins: allElecPins,
      shapes: [
        ...elecLeads,
        {kind: "path", style: "body", points: [[-5.08, -15.24], [5.08, -15.24], [5.08, 17.78], [-5.08, 17.78]], closed: true, fill: true, width: 0.254}
      ]
    }
  };

  // Duplicate name test
  const dupDef = {
    id: "def-dup",
    name: "ALL_PIN_TYPES",
    prefix: "U",
    value: "DUP",
    symbol: {pins: [{x: 0, y: 0, number: "1", name: "A", electrical: 4}], shapes: []}
  };

  const snap = JSON.stringify([multiUnitDef, elecTestDef, dupDef]);
  const res = LE.exportSymLib([multiUnitDef, elecTestDef, dupDef], {name: "TestSyms"});
  assert.equal(JSON.stringify([multiUnitDef, elecTestDef, dupDef]), snap, "exportSymLib does not mutate inputs");
  assert.equal(res.name, "TestSyms.kicad_sym");
  assert.equal(res.counts.symbols, 3);
  assert.equal(res.counts.pins, 8 + 12 + 1);
  assert.equal(res.content, LE.exportSymLib([multiUnitDef, elecTestDef, dupDef], {name: "TestSyms"}).content, "deterministic .kicad_sym");

  // Verify S-expr structure directly
  const tree = S.parse(res.content);
  assert.equal(tree[0], "kicad_symbol_lib");
  assert.equal(S.val(tree, "version"), "20231120");
  assert.equal(S.val(tree, "generator"), "waffle");
  const syms = S.all(tree, "symbol");
  assert.deepEqual(syms.map(s => s[1]), ["DUAL_LOGIC", "ALL_PIN_TYPES", "ALL_PIN_TYPES_2"]);

  // Verify primitives inside DUAL_LOGIC
  const dualNode = syms[0];
  const dualSubs = S.all(dualNode, "symbol").map(s => s[1]);
  assert.ok(dualSubs.includes("DUAL_LOGIC_1_1"), "normal body unit 1");
  assert.ok(dualSubs.includes("DUAL_LOGIC_1_2"), "De Morgan alternate body unit 1");
  assert.ok(dualSubs.includes("DUAL_LOGIC_1_0"), "shared pins unit 1 across both styles");
  assert.ok(dualSubs.includes("DUAL_LOGIC_0_0"), "shared power pins unit 0");
  const u1Normal = S.all(dualNode, "symbol").find(s => s[1] === "DUAL_LOGIC_1_1");
  assert.equal(S.val(S.one(S.one(u1Normal, "rectangle"), "fill"), "type"), "background", "axis-aligned filled rect exported as (rectangle ...)");
  assert.ok(S.one(u1Normal, "circle"), "circle exported as (circle ...)");
  assert.ok(S.one(u1Normal, "arc"), "arc exported as (arc ...)");
  assert.ok(S.one(u1Normal, "bezier"), "bezier exported as (bezier ...)");
  assert.ok(S.one(u1Normal, "text"), "text exported as (text ...)");

  // Verify all 12 electrical types and 9 graphic styles in ALL_PIN_TYPES
  const elecSub = S.all(syms[1], "symbol").find(s => s[1] === "ALL_PIN_TYPES_1_1");
  const pinNodes = S.all(elecSub, "pin");
  assert.equal(pinNodes.length, 12);
  assert.deepEqual(pinNodes.map(p => p[1]), Object.keys(TYPES));
  for (let i = 0; i < 9; i++) {
    assert.equal(pinNodes[i][2], STYLES[i], "pin style " + STYLES[i]);
  }
  assert.ok(S.flag(pinNodes[11], "hide"), "hidden flag preserved on no_connect pin");
  assert.equal(S.num(S.val(pinNodes[0], "length")), 2.54, "cardinal pin lead trimmed and length preserved");

  // Round-trip through the KiCad library import
  const imported = LI.pair([{name: res.name, text: res.content}]).library;
  assert.equal(imported.length, 3);
  const dualBack = imported.find(d => d.name === "DUAL_LOGIC");
  assert.equal(dualBack.symbol.parts, 2);
  assert.equal(dualBack.symbol.alternate, true);
  assert.equal(dualBack.symbol.pins.length, 8);
  assert.equal(dualBack.description, multiUnitDef.description);
  assert.equal(dualBack.parameters.DATASHEET, "https://example.org/74lvc2g00.pdf");
  assert.equal(dualBack.parameters.MPN, "SN74LVC2G00DCTR");
  assert.equal(dualBack.parameters.Manufacturer, "TI");
  assert.equal(dualBack.parameters.Keywords, "nand gate dual");
  assert.equal(dualBack.parameters["Footprint filters"], "SOIC*8*");
  const elecBack = imported.find(d => d.name === "ALL_PIN_TYPES");
  assert.equal(elecBack.symbol.pins.length, 12);
  assert.deepEqual(Object.fromEntries(elecBack.symbol.pins.map(p => [p.name.slice(2).toLowerCase(), p.electrical])), TYPES);
  assert.equal(elecBack.symbol.pins.find(p => p.name === "P_NO_CONNECT").hidden, true);
  // Second export of imported elecBack: all 12 electrical types and all 9 graphic styles must survive exportSymLib -> import -> exportSymLib
  const elecReExport = LE.exportSymLib([elecBack], {name: "ReExportElec"});
  const elecReTree = S.parse(elecReExport.content);
  const elecReSub = S.all(S.one(elecReTree, "symbol"), "symbol").find(s => s[1] === "ALL_PIN_TYPES_1_1");
  const elecRePins = S.all(elecReSub, "pin");
  assert.equal(elecRePins.length, 12);
  assert.deepEqual(elecRePins.map(p => p[1]), Object.keys(TYPES), "all 12 electrical types survive round-trip");
  for (let i = 0; i < 9; i++) {
    assert.equal(elecRePins[i][2], STYLES[i], "pin style " + STYLES[i] + " survives round-trip");
  }
  console.log("PASS synthetic .kicad_sym export + round-trip (multi-unit, De Morgan, 12 electrical types, 9 styles, all graphic primitives)");
}

// ------------------------------------------------------------------ 2. Rich synthetic .kicad_mod export + round-trip
{
  const fpDef = {
    id: "def-fp-rich",
    name: "RICH_PKG",
    description: "Rich footprint covering all pad types, shapes, slots, graphics and 3D model",
    parameters: {Keywords: "qfn slot custom"},
    footprint: {
      name: "RICH_PKG",
      pads: [
        // SMD rect, circle, oval, roundrect
        {number: "1", x: -4, y: -2, w: 1.4, h: 0.6, shape: "rect", layer: "Top", maskExpansion: 0.05, pasteExpansion: -0.02},
        {number: "2", x: -4, y: 0, w: 1.0, h: 1.0, shape: "round", layer: "Top"},
        {number: "3", x: -4, y: 2, w: 1.8, h: 0.8, shape: "oval", layer: "Top", angle: 15},
        {number: "4", x: -1.5, y: -2, w: 1.5, h: 0.7, shape: "roundrect", roundrectRadiusRatio: 0.25, layer: "Top", noPaste: true, tent: {top: true}},
        // THT plated round, THT horizontal slot, THT vertical slot
        {number: "5", x: 1.5, y: -2, w: 1.8, h: 1.8, drill: 0.9, shape: "round", plated: true, layer: "Multi"},
        {number: "6", x: 1.5, y: 0.5, w: 2.8, h: 1.6, drill: 0.8, slotLength: 1.8, slotAngle: 0, shape: "oval", plated: true, layer: "Multi"},
        {number: "7", x: 1.5, y: 3.5, w: 1.6, h: 2.8, drill: 0.8, slotLength: 1.8, slotAngle: 90, shape: "oval", plated: true, layer: "Multi"},
        // NPTH mounting hole
        {number: "", x: 5, y: -2, w: 2.2, h: 2.2, drill: 2.2, shape: "round", plated: false, layer: "Multi"},
        // Custom non-parametric L-shaped polygon pad (anchor strictly inside the concave body)
        {number: "8", x: 5, y: 2, w: 2, h: 2, shape: "custom", layer: "Top",
          poly: [[-1, -1], [1, -1], [1, 0.4], [0.4, 0.4], [0.4, 1], [-1, 1]], sourceAnchor: {shape: "rect", w: 0.5, h: 0.5}},
        // Trapezoid custom poly pad -> parametric trapezoid
        {number: "9", x: -1.5, y: 2, w: 2, h: 1.4, shape: "custom", layer: "Top",
          poly: [[-1, 0.7], [1, 0.3], [1, -0.3], [-1, -0.7]]},
        // Film-only stencil aperture
        {number: "", x: 0, y: 0, w: 1.2, h: 1.2, shape: "rect", layer: "Top paste"}
      ],
      shapes: [
        // Silk line
        {kind: "path", layer: "Silk", width: 0.12, points: [[-5, -3.5], [6.5, -3.5]]},
        // Courtyard rectangle
        {kind: "path", layer: "Mechanical 15", width: 0.05, closed: true, points: [[-5.5, -4], [7, -4], [7, 5], [-5.5, 5]]},
        // Fab polygon (pentagon)
        {kind: "path", layer: "Mechanical 13", width: 0.1, closed: true, fill: false, points: [[-2, -2.5], [2, -2.5], [2, 2.5], [-2.5, 2.5], [-2.5, -1.5]]},
        // Silk circle (pin 1 dot)
        {kind: "circle", layer: "Silk", x: -5.2, y: -2, r: 0.25, width: 0.12, fill: true},
        // Silk arc
        {kind: "path", layer: "Silk", width: 0.12, points: [[0, -3.5], [0.5, -3], [1, -3.5]],
          arc: {kind: "arc", c: [0.5, -3.5], r: 0.5, start: 180, end: 0, ccw: true}},
        // Fab user text (.Designator -> ${REFERENCE})
        {kind: "text", layer: "Mechanical 13", x: 0, y: 0, text: ".Designator", size: 0.9, width: 0.15}
      ],
      model3d: {
        file: "${KICAD8_3DMODEL_DIR}/Package_QFP.3dshapes/RICH_PKG.step",
        offset: [0.1, -0.2, 0.05],
        scale: [1, 1, 1],
        rotation: [0, 0, 90]
      }
    }
  };

  const out = LE.exportFootprint(fpDef);
  assert.equal(out.name, "RICH_PKG.kicad_mod");
  assert.equal(out.counts.pads, 11);
  assert.equal(out.counts.models, 1);
  assert.equal(out.content, LE.exportFootprint(fpDef).content, "deterministic .kicad_mod");

  const tree = S.parse(out.content);
  assert.equal(tree[0], "footprint");
  assert.equal(tree[1], "RICH_PKG");
  assert.equal(S.val(tree, "version"), "20240108");
  assert.equal(S.val(tree, "generator"), "waffle");
  assert.deepEqual(S.all(tree, "property").map(p => [p[1], S.val(p, "layer"), S.flag(p, "hide")]),
    [["Reference", "F.SilkS", false], ["Value", "F.Fab", false], ["Datasheet", "F.Fab", true], ["Description", "F.Fab", true]]);
  assert.ok(S.one(tree, "fp_line"), "fp_line emitted");
  assert.ok(S.one(tree, "fp_rect"), "fp_rect emitted for courtyard rectangle");
  assert.ok(S.one(tree, "fp_poly"), "fp_poly emitted for fab pentagon");
  assert.ok(S.one(tree, "fp_circle"), "fp_circle emitted");
  assert.ok(S.one(tree, "fp_arc"), "fp_arc emitted");
  assert.equal(S.one(tree, "fp_text")[2], "${REFERENCE}", ".Designator translated to ${REFERENCE}");
  assert.ok(S.one(tree, "model"), "3D model block emitted");

  const padNodes = S.all(tree, "pad");
  assert.equal(padNodes.length, 11);
  assert.equal(padNodes[0][2], "smd"); assert.equal(padNodes[0][3], "rect");
  assert.equal(padNodes[1][3], "circle");
  assert.equal(padNodes[2][3], "oval");
  assert.equal(padNodes[3][3], "roundrect");
  assert.equal(padNodes[4][2], "thru_hole");
  assert.equal(padNodes[7][2], "np_thru_hole");
  assert.equal(padNodes[8][3], "custom");
  assert.equal(padNodes[9][3], "trapezoid");

  // Round-trip through WaffleLibraryImportKiCad.readFootprint
  const back = LI.readFootprint(out.content, {file: "RICH_PKG.kicad_mod", library: "Custom"});
  const bfp = back.def.footprint;
  assert.equal(bfp.name, "RICH_PKG");
  assert.equal(bfp.pads.length, 11);
  assert.equal(back.def.description, fpDef.description);
  assert.equal(back.def.parameters.Keywords, "qfn slot custom");

  const byNum = num => bfp.pads.find(p => p.number === num);
  assert.equal(byNum("1").shape, "rect");
  assert.ok(near(byNum("1").maskExpansion, 0.05));
  assert.ok(near(byNum("1").pasteExpansion, -0.02));
  assert.equal(byNum("2").shape, "round");
  assert.equal(byNum("3").shape, "oval");
  assert.ok(near(byNum("3").angle, 15));
  assert.equal(byNum("4").shape, "roundrect");
  assert.ok(near(byNum("4").roundrectRadiusRatio, 0.25));
  assert.equal(byNum("4").noPaste, true);
  assert.equal(byNum("4").tent?.top, true);
  assert.equal(byNum("5").layer, "Multi");
  assert.ok(near(byNum("5").drill, 0.9));
  assert.ok(near(byNum("6").slotLength, 1.8));
  assert.ok(near(byNum("7").slotLength, 1.8));
  assert.equal(byNum("7").slotAngle, 90);
  const npth = bfp.pads.find(p => p.plated === false);
  assert.ok(npth && near(npth.drill, 2.2), "NPTH hole survived round-trip");
  assert.equal(byNum("8").shape, "custom");
  assert.equal(byNum("8").poly.length, 6);
  assert.equal(byNum("9").shape, "custom", "trapezoid re-imported as exact custom poly");
  assert.equal(byNum("9").poly.length, 4);
  const stencil = bfp.pads.find(p => p.layer === "Top paste");
  assert.ok(stencil && near(stencil.w, 1.2), "paste-only aperture survived round-trip");

  assert.ok(bfp.model3d, "3D model survived round-trip");
  assert.equal(bfp.model3d.file, fpDef.footprint.model3d.file);
  assert.deepEqual(bfp.model3d.offset, [0.1, -0.2, 0.05]);
  assert.deepEqual(bfp.model3d.rotation, [0, 0, 90]);

  // Multi-footprint exportModLib deduplication + disambiguation + ZIP
  const dupIdentical = {...fpDef, id: "def-fp-same"};
  const dupDistinct = {
    id: "def-fp-diff", name: "RICH_PKG",
    footprint: {name: "RICH_PKG", pads: [{number: "1", x: 0, y: 0, w: 2, h: 2, shape: "rect", layer: "Top"}], shapes: []}
  };
  const modLib = LE.exportModLib([fpDef, dupIdentical, dupDistinct], {name: "MyPkg"});
  assert.equal(modLib.files.length, 2, "identical footprint deduplicated, distinct footprint disambiguated");
  assert.equal(modLib.patternMap.get("def-fp-rich"), "RICH_PKG");
  assert.equal(modLib.patternMap.get("def-fp-same"), "RICH_PKG");
  assert.equal(modLib.patternMap.get("def-fp-diff"), "RICH_PKG_2");
  assert.equal(modLib.files[0].name, "MyPkg.pretty/RICH_PKG.kicad_mod");
  assert.equal(modLib.files[1].name, "MyPkg.pretty/RICH_PKG_2.kicad_mod");
  assert.ok(modLib.bytes instanceof Uint8Array && modLib.bytes.length > 0, "multi-footprint .pretty.zip created");
  console.log("PASS synthetic .kicad_mod export + round-trip (all pad shapes/slots/NPTH/custom/margins, graphics, 3D model, deduplication)");
}

// ------------------------------------------------------------------ 3. Real tests/fixtures/kicad/ round-trip
{
  const fixRoot = path.join(__dirname, "../fixtures/kicad");
  const fixtureRelPaths = [
    "Lab_Amp.kicad_sym",
    "Lab_Logic.kicad_symdir/BUF_Test.kicad_sym",
    "Lab_Logic.kicad_symdir/BUF_Test_Alt.kicad_sym",
    "Lab_Package.pretty/R_0603_Test.kicad_mod",
    "Lab_Package.pretty/SOIC-8_Test.kicad_mod",
    "Lab_Package.pretty/SOT-223_Test.kicad_mod",
    "Lab_Package.pretty/TestPad_Test.kicad_mod",
    "Legacy.pretty/DIP-4_Legacy.kicad_mod"
  ];
  const fixtureFiles = fixtureRelPaths.map(rel => ({
    name: path.basename(rel),
    path: rel,
    text: fs.readFileSync(path.join(fixRoot, rel), "utf8")
  }));
  assert.ok(fixtureFiles.length >= 6, "loaded real KiCad library fixtures");

  const imported = LI.pair(fixtureFiles);
  assert.ok(imported.library.length >= 5, "imported real KiCad symbols and footprints");
  const origPaired = imported.report.paired;
  assert.ok(origPaired >= 4, "real fixtures paired symbols with footprints");

  // Export all symbols and footprints from the imported library
  const modOut = LE.exportModLib(imported.library, {name: "RoundTripLab", prettyDir: true});
  const symOut = LE.exportSymLib(imported.library, {
    name: "RoundTripLab",
    patternMap: modOut.patternMap,
    footprintLibrary: modOut.libraryName
  });

  // Re-import the exported .kicad_sym + .pretty/*.kicad_mod via WaffleLibraryImportKiCad.pair
  const reImportFiles = [
    {name: symOut.name, path: symOut.name, text: symOut.content},
    ...modOut.files.map(f => ({name: f.fileName, path: f.name, text: f.content}))
  ];
  const roundTripped = LI.pair(reImportFiles);

  // Every symbol that originally had a paired footprint must re-pair cleanly!
  assert.equal(roundTripped.report.ambiguous.length, 0, "zero ambiguous footprints on round-trip");
  const origWithFp = imported.library.filter(d => d.symbol && d.footprint);
  for (const orig of origWithFp) {
    const back = roundTripped.library.find(d => d.name === orig.name);
    assert.ok(back, "symbol survived round-trip: " + orig.name);
    assert.ok(back.symbol && back.footprint, "paired symbol+footprint survived: " + orig.name);
    assert.equal(back.symbol.pins.length, orig.symbol.pins.length, orig.name + " pin count");
    assert.deepEqual(
      back.symbol.pins.map(p => [p.number, p.name, p.electrical]).sort(),
      orig.symbol.pins.map(p => [p.number, p.name, p.electrical]).sort(),
      orig.name + " pins preserved"
    );
    assert.equal(back.footprint.pads.length, orig.footprint.pads.length, orig.name + " pad count");
    for (const op of orig.footprint.pads) {
      const bp = back.footprint.pads.find(p => p.number === op.number && near(p.x, op.x, 1e-2) && near(p.y, op.y, 1e-2));
      assert.ok(bp, orig.name + " pad " + op.number + " at (" + op.x + "," + op.y + ")");
      assert.ok(near(bp.w, op.w, 1e-2) && near(bp.h, op.h, 1e-2), orig.name + " pad " + op.number + " size");
      assert.ok(near(bp.drill || 0, op.drill || 0, 1e-2), orig.name + " pad " + op.number + " drill");
    }
    if (orig.footprint.model3d) {
      assert.ok(back.footprint.model3d, orig.name + " 3D model preserved");
      assert.equal(back.footprint.model3d.file, orig.footprint.model3d.file, orig.name + " 3D model path");
    }
  }
  console.log("PASS real tests/fixtures/kicad/ round-trip (" + origWithFp.length + " paired components, " + modOut.files.length + " .kicad_mod files, 0 ambiguous)");

  // Double-round-trip idempotence on Lab_Amp.kicad_sym: no pin-name text accumulation
  const labAmpText = fs.readFileSync(path.join(fixRoot, "Lab_Amp.kicad_sym"), "utf8");
  const read = text => LI.pair([{name: "Lab_Amp.kicad_sym", text}]).library;
  const imp1 = read(labAmpText), exp1 = LE.exportSymLib(imp1, {name: "Lab_Amp"}), imp2 = read(exp1.content), exp2 = LE.exportSymLib(imp2, {name: "Lab_Amp"});
  assert.equal(exp1.content, exp2.content, "double round-trip of Lab_Amp.kicad_sym is byte-identical (no duplicate pin-name text)");
  assert.deepEqual(
    imp2.map(d => [d.name, d.symbol.shapes.length, d.symbol.pins.length]),
    imp1.map(d => [d.name, d.symbol.shapes.length, d.symbol.pins.length]),
    "shape and pin counts stay stable across round-trips"
  );
  console.log("PASS double-round-trip idempotence on Lab_Amp.kicad_sym (0 duplicate pin-name graphics)");
}

// ------------------------------------------------------------------ 3b. Malformed / non-finite geometry hardening
{
  const malformedSym = {
    id: "def-bad-sym",
    name: "BAD_SYM",
    prefix: "U",
    value: "BAD_SYM",
    symbol: {
      pins: [
        {x: -5.08, y: 0, number: "1", name: "OK", electrical: 0, length: 2.54, angle: NaN, nameSize: NaN, numberSize: -1},
        {x: NaN, y: 0, number: "2", name: "NAN_PIN", electrical: 0},
        {x: Infinity, y: 0, number: "3", name: "INF_PIN", electrical: 0},
        {x: 1e9, y: 0, number: "4", name: "OOR_PIN", electrical: 0}
      ],
      shapes: [
        {kind: "path", width: NaN, points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true},
        {kind: "path", width: 0.2, points: [[NaN, 0], [1, 1]]},
        {kind: "circle", x: 0, y: 0, r: NaN, width: 0.1},
        {kind: "circle", x: Infinity, y: 0, r: 1, width: 0.1},
        {kind: "text", x: 0, y: 0, text: "OK_TXT", size: NaN, angle: NaN},
        {kind: "text", x: NaN, y: 0, text: "BAD_TXT", size: 1.27}
      ]
    }
  };
  const symBadOut = LE.exportSymLib([malformedSym], {name: "BadSym"});
  assert.doesNotMatch(symBadOut.content, /\b(NaN|Infinity|undefined)\b/, "symbol output never contains NaN, Infinity, or undefined");
  assert.equal(S.parse(symBadOut.content)[0], "kicad_symbol_lib");
  assert.equal(symBadOut.counts.pins, 1, "only valid pin emitted");
  assert.ok(symBadOut.counts.shapes >= 2, "valid rect and text emitted");
  assert.ok(symBadOut.diagnostics.length >= 3, "malformed items reported in diagnostics");

  const malformedFp = {
    id: "def-bad-fp",
    name: "BAD_FP",
    footprint: {
      name: "BAD_FP",
      pads: [
        {number: "1", x: 0, y: 0, w: 1.2, h: 0.8, shape: "roundrect", roundrectRadiusRatio: NaN, angle: NaN, layer: "Top", maskExpansion: NaN, pasteExpansion: Infinity},
        {number: "2", x: NaN, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"},
        {number: "3", x: 2, y: 0, w: NaN, h: 1, shape: "rect", layer: "Top"},
        {number: "4", x: 4, y: 0, w: 1, h: 1, drill: NaN, shape: "round", layer: "Multi"}
      ],
      shapes: [
        {kind: "path", layer: "Silk", width: NaN, points: [[-1, -1], [1, -1]]},
        {kind: "path", layer: "Silk", width: 0.12, points: [[NaN, 0], [1, 0]]},
        {kind: "circle", layer: "Silk", x: 0, y: 0, r: NaN, width: 0.12},
        {kind: "text", layer: "F.Fab", x: 0, y: 0, text: "OK", size: NaN, width: NaN, angle: NaN},
        {kind: "text", layer: "F.Fab", x: Infinity, y: 0, text: "BAD", size: 1}
      ],
      model3d: {file: "part.step", offset: [NaN, 0, Infinity], scale: [NaN, 1, 1], rotation: [0, undefined, NaN]}
    }
  };
  const fpBadOut = LE.exportFootprint(malformedFp);
  assert.doesNotMatch(fpBadOut.content, /\b(NaN|Infinity|undefined)\b/, "footprint output never contains NaN, Infinity, or undefined");
  assert.equal(S.parse(fpBadOut.content)[0], "footprint");
  assert.equal(fpBadOut.counts.pads, 1, "only valid pad emitted");
  assert.equal(fpBadOut.counts.models, 1, "3D model sanitized without NaN");
  assert.ok(fpBadOut.diagnostics.length >= 3, "malformed footprint items reported in diagnostics");
  console.log("PASS malformed/non-finite geometry hardening (0 NaN/Infinity/undefined in .kicad_sym and .kicad_mod)");
}

// ------------------------------------------------------------------ 4. WaffleTranslators integration (kicad-sym, kicad-mod, libraries)
{
  const example = WaffleParts.example();
  const symRes = WaffleTranslators.export("kicad", example, {scope: "kicad-sym", name: "ExampleLib"});
  assert.equal(symRes.files.length, 1);
  assert.equal(symRes.files[0].name, "ExampleLib.kicad_sym");
  assert.ok(symRes.files[0].text.startsWith("(kicad_symbol_lib"));
  assert.ok(symRes.details.counts.symbols > 0);
  assert.ok(symRes.report.kinds.some(k => k.kind === "Library symbol" && k.kept > 0));

  const modRes = WaffleTranslators.export("kicad", example, {scope: "kicad-mod", name: "ExampleLib"});
  assert.ok(modRes.files.length >= 1);
  assert.ok(modRes.files.every(f => f.name.endsWith(".kicad_mod") && f.text.startsWith("(footprint ")));
  assert.ok(modRes.report.kinds.some(k => k.kind === "Library footprint" && k.kept > 0));

  const bothRes = WaffleTranslators.export("kicad", example, {scope: "libraries", name: "ExampleLib"});
  assert.ok(bothRes.files.some(f => f.name === "ExampleLib.kicad_sym"));
  assert.ok(bothRes.files.some(f => f.name.startsWith("ExampleLib.pretty/") && f.name.endsWith(".kicad_mod")));

  // Re-import the WaffleTranslators libraries output directly!
  const paired = LI.pair(bothRes.files.map(f => ({name: f.name.split("/").pop(), path: f.name, text: f.text})));
  assert.ok(paired.report.paired > 0, "WaffleTranslators libraries output pairs cleanly");
  assert.equal(paired.report.unmatched.length, 0, "zero unmatched footprints in WaffleTranslators libraries output");

  console.log("PASS WaffleTranslators KiCad library export (kicad-sym, kicad-mod, libraries) + re-import pairing");
}

// ------------------------------------------------------------------ 5. alternate footprints, display modes, paste apertures, 3D bodies and part-swap groups
{
  // W1 alternate footprints in .kicad_mod library export & translator-exports.js
  const fpSoic = {
    name: "SOIC-8",
    pads: [
      {number: "1", x: -2.5, y: -1, w: 1.5, h: 0.6, shape: "rect", layer: "Top"},
      {number: "2", x: 2.5, y: 1, w: 1.5, h: 0.6, shape: "rect", layer: "Top"}
    ],
    shapes: []
  };
  const fpQfn = {
    name: "QFN-16",
    pads: [
      {number: "1", x: -1.5, y: -0.5, w: 0.8, h: 0.3, shape: "roundrect", layer: "Top"},
      {number: "2", x: 1.5, y: 0.5, w: 0.8, h: 0.3, shape: "roundrect", layer: "Top"},
      {number: "17", x: 0, y: 0, w: 2.0, h: 2.0, shape: "rect", layer: "Top"}
    ],
    shapes: []
  };
  const multiFpDef = {
    id: "def-multifp",
    name: "MULTI_FP_IC",
    prefix: "U",
    value: "MULTI_FP_IC",
    footprint: fpSoic,
    footprints: [fpSoic, fpQfn],
    activeFootprint: "SOIC-8",
    symbol: {
      pins: [{x: -5.08, y: 0, number: "1", name: "IN", electrical: 0}, {x: 5.08, y: 0, number: "2", name: "OUT", electrical: 2}],
      shapes: []
    }
  };
  const altsOnlyDef = {
    id: "def-alts-only",
    name: "ALTS_ONLY",
    prefix: "U",
    value: "ALTS_ONLY",
    footprints: [{name: "DFN-6", pads: [{number: "1", x: 0, y: 0, w: 0.5, h: 0.5, shape: "rect", layer: "Top"}], shapes: []}],
    symbol: {pins: [{x: 0, y: 0, number: "1", name: "A", electrical: 4}], shapes: []}
  };
  const modOut = LE.exportModLib([multiFpDef, altsOnlyDef], {name: "MultiFpLib"});
  assert.deepEqual(modOut.files.map(f => f.pattern).sort(), ["DFN-6", "QFN-16", "SOIC-8"], "exports primary and all alternate footprints");
  assert.equal(modOut.patternMap.get("def-multifp"), "SOIC-8", "defToPattern maps to active/primary footprint");
  assert.equal(modOut.patternMap.get("def-alts-only"), "DFN-6", "defToPattern handles footprints-only def");
  const symOut = LE.exportSymLib([multiFpDef, altsOnlyDef], {name: "MultiFpLib", patternMap: modOut.patternMap, footprintLibrary: "MultiFpLib"});
  assert.match(symOut.content, /\(property "Footprint" "MultiFpLib:SOIC-8"/, "exportSymLib uses primary footprint mapping");
  const singleAlt = LE.exportFootprint(multiFpDef, {footprint: fpQfn});
  assert.equal(singleAlt.pattern, "QFN-16", "exportFootprint supports options.footprint");
  assert.equal(singleAlt.counts.pads, 3);
  const altsOnlyProj = A.project("AltsOnly", [altsOnlyDef]);
  const trLibs = WaffleTranslators.export("kicad", altsOnlyProj, {scope: "libraries", name: "AltsOnly"});
  assert.ok(trLibs.files.some(f => f.name.endsWith("DFN-6.kicad_mod")), "translator-exports detects d.footprints without d.footprint");

  // W4 multi-display-mode symbols (>2 modes) in .kicad_sym, and pin.partSwapGroup diagnostic & fidelity
  const dmDef = {
    id: "def-dm",
    name: "MULTI_MODE_SYM",
    prefix: "U",
    value: "MULTI_MODE_SYM",
    symbol: {
      displayModes: ["Normal", "De Morgan", "IEEE"],
      pins: [
        {x: -5.08, y: -2.54, number: "1", name: "A", electrical: 0, displayMode: 0, partSwapGroup: "1"},
        {x: -5.08, y: 2.54, number: "1", name: "A_ALT", electrical: 0, displayMode: 1, partSwapGroup: "0"},
        {x: -7.62, y: 0, number: "1", name: "A_IEEE", electrical: 0, displayMode: 2},
        {x: 5.08, y: 0, number: "2", name: "Y", electrical: 2}
      ],
      shapes: [
        {kind: "path", style: "body", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true, width: 0.2, displayMode: 0},
        {kind: "path", style: "body", points: [[-2.54, -2.54], [2.54, 0], [-2.54, 2.54]], closed: true, width: 0.2, displayMode: 1},
        {kind: "circle", style: "body", x: 0, y: 0, r: 2.54, width: 0.2, displayMode: 2}
      ]
    }
  };
  const dmFeatures = [];
  const dmRes = LE.exportSymLib([dmDef], {name: "DisplayModes", onFeature: (kind, status, object, reason) => dmFeatures.push({kind, status, object, reason})});
  assert.ok(dmRes.content.includes('(symbol "MULTI_MODE_SYM_1_0"'), "shared mode -> style 0");
  assert.ok(dmRes.content.includes('(symbol "MULTI_MODE_SYM_1_1"'), "displayMode 0 -> style 1");
  assert.ok(dmRes.content.includes('(symbol "MULTI_MODE_SYM_1_2"'), "displayMode 1 -> style 2");
  assert.ok(!dmRes.content.includes("A_IEEE"), "displayMode >= 2 pin omitted");
  assert.ok(!dmRes.content.includes("(circle "), "displayMode >= 2 shape omitted");
  assert.equal(dmRes.counts.pins, 3, "3 exported pins (mode 0, mode 1, shared)");
  assert.ok(dmRes.diagnostics.some(d => /at most 2 symbol body styles/i.test(d)), "diagnostic for >2 display modes");
  assert.ok(dmFeatures.some(f => f.kind === "Pin" && f.status === "dropped" && /at most 2 symbol body styles/i.test(f.reason || "")), "dropped feature for mode >= 2 pin");
  assert.ok(dmRes.diagnostics.some(d => /Pin part-swap groups have no KiCad schematic counterpart and were omitted\./.test(d)), "partSwapGroup diagnostic emitted");
  assert.equal(dmFeatures.find(f => f.object === "def-dm/Pin[0] 1")?.status, "approximated", "non-zero partSwapGroup marked approximated");
  assert.equal(dmFeatures.find(f => f.object === "def-dm/Pin[1] 1")?.status, "kept", "partSwapGroup '0' stays kept");
  assert.equal(dmFeatures.find(f => f.object === "def-dm/Pin[3] 2")?.status, "kept", "unset partSwapGroup stays kept");

  // W3 pad.pasteApertures and fp.bodies3d in .kicad_mod library export
  const pasteAnd3dDef = {
    id: "def-w3",
    name: "QFN_EP_3D",
    prefix: "U",
    value: "QFN_EP_3D",
    footprint: {
      name: "QFN_EP_3D",
      pads: [
        {
          number: "EP", x: 1, y: 2, w: 4, h: 4, shape: "rect", layer: "Top", angle: 90,
          pasteApertures: [
            {x: -1, y: 0, w: 1.2, h: 2.0},
            {x: 1, y: 0, w: 1.2, h: 2.0}
          ]
        },
        {
          number: "B1", x: 0, y: 0, w: 2, h: 2, shape: "rect", layer: "Bottom",
          pasteApertures: [{x: 0.25, y: -0.25, w: 0.8, h: 0.8}]
        }
      ],
      shapes: [],
      model3d: {file: "primary.step", offset: [1, -2, 0.5], rotation: [0, 0, 90]},
      bodyModels: [
        {id: "m1", file: "primary.step"},
        {id: "m2", assetId: "a2"},
        {id: "a2", file: "shield.step"}
      ],
      bodies3d: [
        {type: "step", modelId: "m1", at: [1, 2], dz: 0.5, rotation: [0, 0, 90]},
        {type: "step", modelId: "m2", at: [3, -4], minZ: 0.25, rotation: [10, 20, 30]},
        {type: "extruded", at: [0, 0], minZ: 0, maxZ: 1.5, rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]]}
      ]
    }
  };
  const w3Features = [];
  const w3Out = LE.exportFootprint(pasteAnd3dDef, {onFeature: (kind, status, object, reason) => w3Features.push({kind, status, object, reason})});
  const w3Parsed = S.parse(w3Out.content);
  const w3Pads = S.all(w3Parsed, "pad");
  assert.equal(w3Pads.length, 5, "2 copper pads + 3 paste-only aperture pads");
  const epCopper = w3Pads.find(p => p[1] === "EP");
  const epLayers = S.one(epCopper, "layers").slice(1);
  assert.ok(epLayers.includes("F.Cu") && epLayers.includes("F.Mask") && !epLayers.includes("F.Paste"), "F.Paste suppressed on copper pad with pasteApertures");
  const fPastePads = w3Pads.filter(p => p[1] === "" && S.one(p, "layers").slice(1).join(",") === "F.Paste");
  assert.equal(fPastePads.length, 2, "2 F.Paste aperture pads emitted");
  // Pad at (1, 2) rotated 90 deg CW: local (-1, 0) -> (0, -1) => (1, 1); local (1, 0) -> (0, 1) => (1, 3)
  const fPasteCoords = fPastePads.map(p => [Number(S.one(p, "at")[1]), Number(S.one(p, "at")[2])]).sort((a, b) => a[1] - b[1]);
  assert.ok(near(fPasteCoords[0][0], 1) && near(fPasteCoords[0][1], 1), "rotated paste aperture 0 position");
  assert.ok(near(fPasteCoords[1][0], 1) && near(fPasteCoords[1][1], 3), "rotated paste aperture 1 position");
  const bCopper = w3Pads.find(p => p[1] === "B1");
  const bLayers = S.one(bCopper, "layers").slice(1);
  assert.ok(bLayers.includes("B.Cu") && bLayers.includes("B.Mask") && !bLayers.includes("B.Paste"), "B.Paste suppressed on bottom copper pad with pasteApertures");
  assert.equal(w3Pads.filter(p => p[1] === "" && S.one(p, "layers").slice(1).join(",") === "B.Paste").length, 1, "1 B.Paste aperture pad emitted");

  const w3Models = S.all(w3Parsed, "model");
  assert.equal(w3Models.length, 2, "deduped primary.step + second shield.step from bodies3d");
  const shieldModel = w3Models.find(m => m[1] === "${KIPRJMOD}/shield.step");
  assert.ok(shieldModel, "followed asset.assetId in bodyModels");
  const shieldOff = S.one(S.one(shieldModel, "offset"), "xyz").slice(1).map(Number);
  assert.deepEqual(shieldOff, [3, 4, 0.25], "negated b.at[1] and read minZ fallback");
  assert.ok(w3Out.diagnostics.some(d => /Non-STEP 3D body/i.test(d)), "diagnostic for omitted non-STEP bodies3d");
  assert.ok(w3Features.some(f => f.kind === "3D body" && f.status === "dropped"), "onFeature dropped for non-STEP body");

  // canonicalFootprintSig distinguishes differing bodies3d
  const bodyA = {id: "bA", name: "SAME_FP", footprint: {name: "SAME_FP", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: [], bodies3d: [{type: "step", file: "a.step", at: [0, 0], dz: 0}]}};
  const bodyB = {id: "bB", name: "SAME_FP", footprint: {name: "SAME_FP", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: [], bodies3d: [{type: "step", file: "b.step", at: [0, 0], dz: 1}]}};
  assert.equal(LE.exportModLib([bodyA, bodyB]).counts.footprints, 2, "footprints with different bodies3d are not collapsed");
  console.log("PASS KiCad library export (alternate footprints, displayModes, pasteApertures, bodies3d, partSwapGroup)");
}

// Imported symbol arcs and Béziers and footprint arcs stay exact curves: the export writes the
// source's own arc, bezier and fp_arc records, not the sampled points.
{
  const records = (tree, tag, out = []) => {
    if (Array.isArray(tree)) { if (tree[0] === tag) out.push(tree); for (const k of tree) records(k, tag, out); }
    return out;
  };
  // The same arc: the same middle and the same two ends, in either order (a symbol arc has no direction).
  const ends = n => ["start", "mid", "end"].map(k => S.one(n, k).slice(1, 3).map(Number)), at = (p, q) => near(p[0], q[0], 1e-4) && near(p[1], q[1], 1e-4);
  const sameArc = (a, b) => { const [s, m, e] = ends(a), [s2, m2, e2] = ends(b); return at(m, m2) && (at(s, s2) && at(e, e2) || at(s, e2) && at(e, s2)); };
  const symText = `(kicad_symbol_lib (version 20220914) (generator test)
 (symbol "CURVY" (in_bom yes) (on_board yes)
  (property "Reference" "U" (at 0 0 0) (effects (font (size 1.27 1.27))))
  (property "Value" "CURVY" (at 0 0 0) (effects (font (size 1.27 1.27))))
  (symbol "CURVY_1_1"
   (arc (start 2.54 0) (mid 0 2.54) (end -2.54 0) (stroke (width 0.254) (type default)) (fill (type none)))
   (arc (start 5.08 -2.54) (mid 3.5921 -6.1321) (end 0 -7.62) (stroke (width 0.254) (type default)) (fill (type none)))
   (bezier (pts (xy 0 0) (xy 1 2) (xy 3 2) (xy 4 0)) (stroke (width 0.254) (type default)) (fill (type none)))
   (pin input line (at -5.08 0 0) (length 2.54) (name "A" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27))))))))`;
  const def = LI.pair([{name: "c.kicad_sym", text: symText}]).library[0], paths = def.symbol.shapes.filter(s => s.kind === "path" && !s.pinArt && s.points.length > 2);
  const C = globalThis.WaffleSchCurves;
  assert.deepEqual(paths.map(s => !!C.arc(s) + "," + !!C.bezier(s)), ["true,false", "true,false", "false,true"], "symbol arcs and the bezier are exact curves");
  const src = S.parse(symText), out = S.parse(LE.exportSymLib([def], {name: "c"}).content);
  assert.equal(records(out, "polyline").length, 0, "no sampled polylines");
  const [arcs, srcArcs] = [records(out, "arc"), records(src, "arc")];
  assert.equal(arcs.length, 2);
  for (const a of srcArcs) assert.ok(arcs.some(b => sameArc(a, b)), "symbol arc " + JSON.stringify(a.slice(1, 4)));
  assert.deepEqual(records(out, "bezier").map(b => S.all(S.one(b, "pts"), "xy").map(p => p.slice(1).map(Number))), [[[0, 0], [1, 2], [3, 2], [4, 0]]], "the bezier's control points");

  // The 2020 form (centre, radius and angles) is the same exact arc.
  const radiusForm = LI.pair([{name: "r.kicad_sym", text: `(kicad_symbol_lib (version 20200908) (generator test) (symbol "R" (property "Reference" "U" (at 0 0 0)) (symbol "R_1_1"
   (arc (start 2 0) (end 0 2) (radius (at 0 0) (length 2) (angles 0 90)) (stroke (width 0.254)) (fill (type none))))))`}]).library[0];
  assert.ok(C.arc(radiusForm.symbol.shapes.find(s => s.kind === "path")), "a radius-form arc is exact");
  for (const [a0, a1] of [[0, 330], [10, 355], [-90, 269], [45, 44]]) {
    const def = LI.pair([{name: "r.kicad_sym", text: `(kicad_symbol_lib (version 20200908) (generator test) (symbol "R" (property "Reference" "U" (at 0 0 0)) (symbol "R_1_1"
   (arc (start 0 0) (end 0 0) (radius (at 1 2) (length 3) (angles ${a0} ${a1})) (stroke (width 0.254)) (fill (type none))))))`}]).library[0];
    const g = C.arc(def.symbol.shapes.find(s => s.kind === "path"));
    assert.ok(g && g.x === 1 && g.y === -2 && g.r === 3, "a radius-form arc from " + a0 + " to " + a1 + " is exact");
    assert.ok(Math.abs(g.end - g.start - (((a1 - a0) % 360 + 360) % 360)) < 1e-9, "and keeps its sweep");
  }
  assert.ok(sameArc(records(S.parse(LE.exportSymLib([radiusForm], {name: "r"}).content), "arc")[0], ["arc", ["start", "2", "0"], ["mid", "1.4142", "1.4142"], ["end", "0", "2"]]));

  const modText = `(footprint "ARCY" (version 20221018) (generator test) (layer "F.Cu")
 (fp_arc (start -1 0) (mid 0 -1) (end 1 0) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
 (fp_arc (start -50 0) (mid 0 -50) (end 50 0) (stroke (width 0.12) (type solid)) (layer "F.Fab"))
 (fp_arc (start 3 3) (mid 2.1213 5.1213) (end 0 6) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
 (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Paste" "F.Mask")))`;
  const fp = LI.readFootprint(modText, {file: "ARCY.kicad_mod", library: "X"}), fdef = fp.def || fp;
  assert.ok(fdef.footprint.shapes.filter(s => s.kind === "path").every(s => A.pathArc(s)), "footprint arcs are exact");
  const fout = S.parse(LE.exportFootprint(fdef, {}).content);
  assert.equal(records(fout, "fp_line").length + records(fout, "fp_poly").length, 0, "no sampled lines");
  const fArcs = records(fout, "fp_arc");
  assert.equal(fArcs.length, 3);
  for (const a of records(S.parse(modText), "fp_arc")) assert.ok(fArcs.some(b => sameArc(a, b)), "fp_arc " + JSON.stringify(a.slice(1, 4)));
  console.log("PASS imported KiCad symbol and footprint curves export as the same arcs and Béziers");
}

// ------------------------------------------------------------------ KiCad 8 and later open the footprint, and it saves the same
// A text that turns with its footprint writes "unlocked" inside its position: KiCad 8 and later read a
// bare word after (at …) as (unlocked yes|no) and refuse the file. An arc's middle is written as one a
// reader fits back to itself; this arc's moved by the last digit on every round trip.
{
  const modText = `(footprint "TURNS" (version 20221018) (generator test) (layer "F.Cu")
 (fp_text user "\${REFERENCE}" (at 0 0.5 unlocked) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
 (fp_text user "KEY" (at 0 -0.5 90 unlocked) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
 (fp_arc (start 0.71016 1.955766) (mid -0.141759 1.807899) (end -0.799363 1.246484) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
 (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Paste" "F.Mask")))`;
  const save = text => LE.exportFootprint(LI.readFootprint(text, {file: "TURNS.kicad_mod", library: "X"}).def, {}).content;
  const first = save(modText), second = save(first), third = save(second);
  const texts = S.all(S.parse(first), "fp_text").filter(t => t[1] === "user");
  assert.deepEqual(texts.map(t => S.one(t, "at").slice(1)), [["0", "0.5", "unlocked"], ["0", "-0.5", "90", "unlocked"]], "unlocked inside the position");
  assert.doesNotMatch(first, /\) unlocked/, "never a bare word after the position");
  assert.equal(third, second, "saved again, the same footprint");
  assert.equal(second, first, "the same from its first save");
  console.log("PASS KiCad footprint text that turns with its footprint, and arcs that save the same each time");
}

// ------------------------------------------------------------------ Pin names and numbers show as on the sheet
// Waffle.pinTextShown: the stored pin text decides (a starter part, a Symbol Editor symbol), a part with none
// shows none (std-r), and a KiCad original keeps its own hide flags, with its name text written once.
{
  for (const f of ["library-panel", "footprint-packages", "footprint-wizard", "starter-library"]) require(appFile(f + ".js"));
  const shown = def => S.all(S.parse(LE.exportSymLib([def]).content), "symbol").flatMap(s => S.all(s, "symbol")).flatMap(u => S.all(u, "pin"))
    .map(p => [S.one(p, "number")[1], !S.flag(S.one(S.one(p, "name"), "effects"), "hide"), !S.flag(S.one(S.one(p, "number"), "effects"), "hide")]);
  const flags = def => def.symbol.pins.map(p => [p.number, !p.hideName, !p.hideNumber]);
  const resistor = WaffleStarterLibrary.defs().find(d => /^Resistor/.test(d.name));
  assert.deepEqual(shown(resistor), [["1", false, true], ["2", false, true]], "starter resistor: numbers shown, names hidden");
  const built = WaffleLibrary.buildSymbol({shapes: [], pins: [
    {number: "1", name: "HID", x: -7.62, y: 0, orientation: "left", length: 2.54, hideName: true},
    {number: "2", name: "VIS", x: 7.62, y: 0, orientation: "right", length: 2.54, hideNumber: true}]});
  const made = {id: "made", name: "Made", prefix: "U", ...built};
  assert.deepEqual(shown(made), [["1", false, true], ["2", true, false]], "Symbol Editor hidden name and hidden number");
  const back = LI.pair([{name: "Made.kicad_sym", text: LE.exportSymLib([made]).content}]).library[0];
  assert.deepEqual(flags(back), [["1", false, true], ["2", true, false]], "read back with the same flags");
  assert.deepEqual(shown(back), shown(made), "and written again the same");
  assert.deepEqual(shown(WaffleParts.catalogue.find(d => d.id === "std-r")), [["1", false, false], ["2", false, false]], "a part with no pin text shows none");

  const font = "(effects (font (size 1.27 1.27)))", hide = "(effects (font (size 1.27 1.27)) hide)";
  const original = LI.pair([{name: "Orig.kicad_sym", text: `(kicad_symbol_lib (version 20231120) (generator test)
 (symbol "MIX" (pin_names (offset 0.508)) (in_bom yes) (on_board yes) (property "Reference" "U" (at 0 0 0) ${font})
  (symbol "MIX_1_1" (rectangle (start -5.08 5.08) (end 5.08 -5.08) (stroke (width 0)) (fill (type none)))
   (pin input line (at -7.62 2.54 0) (length 2.54) (name "A" ${hide}) (number "1" ${font}))
   (pin input line (at -7.62 0 0) (length 2.54) (name "B" ${font}) (number "2" ${hide}))
   (pin input line (at -7.62 -2.54 0) (length 2.54) (name "C" ${font}) (number "3" ${font}))))
 (symbol "NONE" (pin_numbers hide) (pin_names (offset 0) hide) (in_bom yes) (on_board yes) (property "Reference" "R" (at 0 0 0) ${font})
  (symbol "NONE_1_1" (pin passive line (at -5.08 0 0) (length 2.54) (name "X" ${font}) (number "1" ${font})))))`}]).library;
  const [mix, none] = original;
  assert.deepEqual(flags(mix), [["1", false, true], ["2", true, false], ["3", true, true]], "a KiCad original's per-pin hide is read");
  assert.deepEqual(Waffle.shownPinText(mix).map(t => [t.name, t.number]), [["", "1"], ["B", ""], ["C", "3"]], "only its shown names and numbers are drawn");
  assert.deepEqual(shown(mix), flags(mix), "and written back as the original");
  assert.equal(S.all(S.parse(LE.exportSymLib([mix]).content), "symbol").flatMap(s => S.all(s, "symbol")).flatMap(u => S.all(u, "text")).length, 0, "its drawn names are not written twice");
  assert.deepEqual(flags(none), [["1", false, false]], "pin_names hide and pin_numbers hide set every pin's flags");
  assert.match(LE.exportSymLib([none]).content, /\(pin_numbers hide\)[\s\S]*\(pin_names \(offset 0\) hide\)/, "and are written back");
  console.log("PASS pin names and numbers export as the sheet shows them; KiCad originals keep their own");
}

// ------------------------------------------------------------------ Faults KiCad finds in a written footprint
// The records are the board writer's (kicad-footprint.js, tests/formats/kicad-export.cjs); these are a library file's own.
{
  const mod = (footprint, def = {}) => { const r = LE.exportFootprint({id: "d", name: "Probe", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "Probe", pads: [], shapes: [], ...footprint}, ...def}); return {...r, tree: S.parse(r.content)}; };
  const box = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
  { // Keep-outs and polygon cut-outs are rule areas in the footprint's own coordinates, never copper.
    const r = mod({shapes: [{kind: "path", layer: "Top", keepout: true, points: box(1, 1, 4, 2), closed: true, fill: true, width: .05}, {kind: "path", layer: "Multi", cutout: true, points: box(6, 0, 2, 2), closed: true, width: .05}]});
    const zones = S.all(r.tree, "zone");
    assert.equal(S.all(r.tree, "fp_poly").length + S.all(r.tree, "fp_rect").length, 0);
    assert.deepEqual(zones.map(z => (S.one(z, "layer") || S.one(z, "layers")).slice(1)), [["F.Cu"], ["*.Cu"]]);
    assert.deepEqual(S.all(S.one(S.one(zones[0], "polygon"), "pts"), "xy").map(c => c.slice(1).map(Number)), box(1, 1, 4, 2));
  }
  { // A pad stack is KiCad 9's; other footprints keep today's version.
    const pad = {kind: "pad", number: "1", x: 0, y: 0, shape: "round", w: 3, h: 3, drill: 1, angle: 0, layer: "Multi"}, row = w => ({w, h: w, shape: "round"});
    const r = mod({pads: [{...pad, stackMode: "tmb", padStack: {Top: row(3), Mid: row(1.5), Bottom: row(2)}}]});
    assert.match(r.content, /\(padstack \(mode front_inner_back\) \(layer "Inner" \(shape circle\) \(size 1.5 1.5\)\) \(layer "B.Cu" \(shape circle\) \(size 2 2\)\)\)/);
    assert.equal(S.one(r.tree, "version")[1], "20241229");
    assert.ok(r.diagnostics.some(d => /need KiCad 9 or later.*Probe/.test(d)));
    assert.equal(S.one(mod({pads: [pad]}).tree, "version")[1], "20240108");
    const rect = {w: 3, h: 1.4, shape: "rect"}, slot = mod({pads: [{...pad, slotLength: 1.6, slotAngle: 30, stackMode: "tmb", padStack: {Top: row(3), Mid: rect, Bottom: rect}}]});
    assert.match(slot.content, /\(layer "Inner" \(shape custom\)/, "a rectangle keeps its angle in a pad turned to fit its slot");
    const high = mod({shapes: [{kind: "path", layer: "Mechanical 25", points: [[0, 0], [2, 0]], width: .1}]});
    assert.ok(S.one(high.tree, "version")[1] === "20241229" && high.diagnostics.some(d => /drawings on User\.10 or above/.test(d)), "KiCad 8 has nine user layers");
  }
  console.log("PASS footprint keep-outs, cut-outs and pad stacks in a library file");
}

// ------------------------------------------------------------------ Faults KiCad finds in a written library
{
  const pad = (number, x, more) => ({kind: "pad", number, x, y: 0, w: 1, h: 1, shape: "rect", angle: 0, layer: "Top", ...more});
  const pin = (number, y, more) => ({number, name: number, x: 0, y, hidden: false, ...more});
  const part = (name, pins, footprint, more) => ({id: name, name, prefix: "U", symbol: {pins, shapes: []}, footprint: {name, shapes: [], ...footprint}, ...more});
  const lib = (defs, options) => LE.exportModLib(defs, {name: "Lib", prettyDir: true, looseFiles: true, ...options});
  const numbers = text => S.all(S.parse(text), "pad").map(p => p[1]);
  const symbols = defs => { const r = LE.exportSymLib(defs, {name: "Lib"}); return {...r, tree: S.parse(r.content)}; };
  const field = (tree, name, key) => S.all(S.all(tree, "symbol").find(s => s[1] === name), "property").find(p => p[1] === key)?.[2];
  // With KICAD_CLI, KiCad itself opens what was written.
  function opens(files) {
    if (!process.env.KICAD_CLI) return;
    const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "waffle-kicad-lib-"));
    try {
      for (const [name, content] of files) { fs.mkdirSync(path.dirname(path.join(dir, name)), {recursive: true}); fs.writeFileSync(path.join(dir, name), content); }
      const [first] = files[0][0].split("/"), kind = first.endsWith(".pretty") ? "fp" : "sym";
      const r = require("node:child_process").spawnSync(process.env.KICAD_CLI, [kind, "upgrade", "--force", "-o", path.join(dir, "out" + path.extname(first)), path.join(dir, first)], {encoding: "utf8"});
      assert.ok(r.status === 0 && !/unable|error/i.test(r.stdout + r.stderr), r.stdout + r.stderr);
    } finally { fs.rmSync(dir, {recursive: true, force: true}); }
  }
  { // KiCad joins pins and pads by number: a pin map's pads take the number of their pin.
    const pads = ["1", "2", "3", "4", "MP"].map((n, i) => pad(n, i * 2)), pins = ["G", "S", "D"].map((n, i) => pin(n, i * 2.54));
    const fet = part("FET", pins, {pads}, {pinMap: {G: "1", S: ["2", "3"], D: "4"}}), r = lib([fet, part("PLAIN", [pin("1", 0)], {name: "FET", pads})]);
    assert.deepEqual(numbers(r.files[0].content), ["G", "S", "S", "D", "MP"]);
    assert.deepEqual(r.files.map(f => f.pattern), ["FET", "FET_2"], "the same pads with other numbers are another footprint");
    assert.deepEqual(numbers(r.files[1].content), ["1", "2", "3", "4", "MP"]);
    assert.ok(r.diagnostics.some(d => /numbered after the symbol pins.*\(FET\)/.test(d)), r.diagnostics.join("\n"));
    opens(r.files.map(f => [f.name, f.content]));
    const swapped = lib([part("SW", [pin("1", 0), pin("2", 2.54), pin("3", 5.08)], {pads: pads.slice(0, 3)}, {pinMap: {1: "2", 2: "2", 3: []}})]);
    assert.deepEqual(numbers(swapped.files[0].content), ["", "1", ""], "a pad no pin is mapped to does not join the pin of its number");
    assert.ok(swapped.diagnostics.some(d => /only the first is joined/.test(d)));
  }
  { // KiCad reads neither < nor > in a symbol's name: one of them stops the whole library.
    const r = symbols([part("a>b<c", [pin("1", 0)], {pads: []}), part("GOOD", [pin("1", 0)], {pads: []})]);
    assert.deepEqual(S.all(r.tree, "symbol").map(s => s[1]), ["a_b_c", "GOOD"]);
    opens([[r.name, r.content]]);
    assert.ok(r.diagnostics.some(d => /were replaced.*\(a_b_c\)/.test(d)));
  }
  { // A name's overline is KiCad's markup, an empty unit is still a unit, and KiCad's own fields are not written twice.
    const r = symbols([part("BARS", [pin("1", 0, {name: "R\\S\\T\\/W", part: 1}), pin("2", 2.54, {name: "\\CS", part: 1})], {pads: []}, {value: "V", excludeFromBOM: true, parameters: {VALUE: "other", Vendor: "X"}})].map(d => ({...d, symbol: {...d.symbol, parts: 3}})));
    const units = S.all(S.all(r.tree, "symbol")[0], "symbol");
    assert.deepEqual(S.all(units[0], "pin").map(p => S.one(p, "name")[1]), ["~{RST}/W", "~{CS}"]);
    assert.deepEqual(units.map(u => u[1]), ["BARS_1_1", "BARS_2_1", "BARS_3_1"]);
    assert.equal(S.one(S.all(r.tree, "symbol")[0], "in_bom")[1], "no");
    opens([[r.name, r.content]]);
    assert.equal(field(r.tree, "BARS", "VALUE"), undefined, "KiCad reads VALUE as the value itself");
    assert.equal(field(r.tree, "BARS", "Vendor"), "X");
    assert.ok(r.diagnostics.some(d => /left out: VALUE\./.test(d)));
  }
  { // The Footprint field names a library: the one the footprint came from, or the one this project exports.
    const from = (name, entry) => part(name, [pin("1", 0)], {name: "SOT", pads: [pad("1", name.length)]}, entry ? {source: {kind: "kicad-symbol", footprint: {entry}}} : {});
    const r = symbols([from("A", "Package_SO:SOT"), from("OWN")]);
    assert.equal(field(r.tree, "A", "Footprint"), "Package_SO:SOT");
    assert.equal(field(r.tree, "OWN", "Footprint"), "Lib:SOT_2");
    assert.ok(r.diagnostics.some(d => /in the library Lib:/.test(d)));
  }
  { // Mounted as most copper pads are, with the groups of a net tie.
    const attr = (pads, more = {}) => { const t = S.parse(lib([part("P", [], {pads, ...more})]).files[0].content); return [S.one(t, "attr")?.slice(1), S.one(t, "net_tie_pad_groups")?.slice(1)]; };
    const hole = (n, x) => pad(n, x, {drill: .5, layer: "Multi"});
    assert.deepEqual(attr([pad("1", 0), pad("2", 2), hole("2", 2)]), [["smd"], undefined], "a thermal via does not make a surface part through-hole");
    assert.deepEqual(attr([hole("1", 0), hole("2", 2)]), [["through_hole"], undefined]);
    assert.deepEqual(attr([pad("", 0, {drill: 1, layer: "Multi", plated: false})]), [undefined, undefined]);
    assert.deepEqual(attr([pad("1", 0), pad("2", 2)], {netTie: true}), [["smd"], ["1,2"]]);
  }
  { // Text without an alignment stands on its lower left corner, as the board writer has it.
    const t = S.parse(lib([part("T", [], {pads: [pad("1", 0)], shapes: [{kind: "text", text: "H", x: 0, y: 0, size: 1, width: .1, layer: "Silk"}, {kind: "text", text: "C", x: 0, y: 0, size: 1, width: .1, align: "center", layer: "Silk"}]})]).files[0].content);
    assert.deepEqual(S.all(t, "fp_text").map(x => S.one(S.one(x, "effects"), "justify")?.slice(1)), [["left", "bottom"], ["bottom"]]);
  }
  { // KiCad turns a model the other way round; a body's own angle adds to its rotation; the files travel in the library's folder.
    const step = "ISO-10303-21;\nHEADER;\nENDSEC;\nEND-ISO-10303-21;\n", xyz = (m, k) => S.one(S.one(m, k), "xyz").slice(1).map(Number), model = f => S.one(S.parse(f.content), "model");
    const body = {type: "step", side: "Top", modelId: "a", at: [1, -2], dz: .5, rotation: [10, 20, 30], angle: 25, rings: [[[0, 0], [1, 0], [1, 1]]], minZ: 0, maxZ: 1};
    const defs = [part("NAMED", [], {pads: [pad("1", 0)], model3d: {file: "C:\\x\\m.stp", stepText: step, offset: [1, 2, .5], rotation: [0, 0, 30]}}),
      part("BODY", [], {pads: [pad("1", 0)], bodyModels: [{id: "a", file: "m.step", stepText: step + " "}], bodies3d: [body, {...body, side: "Bottom"}]}),
      part("LINKED", [], {pads: [pad("1", 0)], model3d: {file: "${KICAD9_3DMODEL_DIR}/R.3dshapes/R.step", offset: [0, 0, 0], rotation: [0, 0, 0]}})];
    const r = lib(defs), [named, turned, linked] = r.files;
    assert.deepEqual([model(named)[1], xyz(model(named), "offset"), xyz(model(named), "rotate")], ["${KIPRJMOD}/Lib.3dshapes/m.step", [1, 2, .5], [0, 0, -30]]);
    assert.deepEqual([model(turned)[1], xyz(model(turned), "offset"), xyz(model(turned), "rotate")], ["${KIPRJMOD}/Lib.3dshapes/m_2.step", [1, 2, .5], [-10, -20, -55]]);
    assert.equal(S.all(S.parse(turned.content), "model").length, 1);
    assert.equal(model(linked)[1], defs[2].footprint.model3d.file, "a model in KiCad's own folders stays a link");
    assert.deepEqual(r.files.slice(3).map(f => [f.name, new TextDecoder().decode(f.bytes)]), [["Lib.3dshapes/m.step", step], ["Lib.3dshapes/m_2.step", step + " "]]);
    assert.ok(r.diagnostics.some(d => /folder Lib\.3dshapes/.test(d)) && r.diagnostics.some(d => /other side of the board.*\(BODY\)/.test(d)));
    const back = LI.readFootprint(named.content, {file: "NAMED.kicad_mod"}).def.footprint.model3d;
    assert.deepEqual([back.offset, back.rotation], [[1, 2, .5], [0, 0, 30]], "read back in Waffle's convention");
    const single = LE.exportFootprint(defs[0]);
    assert.equal(model(single)[1], defs[0].footprint.model3d.file);
    assert.ok(single.diagnostics.some(d => /not part of a single \.kicad_mod file.*\(NAMED\)/.test(d)));
  }
  {
    const open = {id: "O", name: "O", pins: [], symbol: {lines: [], pins: []}, footprint: {name: "OPEN", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"}],
      shapes: [{kind: "line", layer: "Top", width: .5, points: [[0, 0], [3, 0]], maskExpansion: .1}]}}, r = LE.exportFootprint(open);
    assert.match(r.content, /\(layers "F\.Cu" "F\.Mask"\) \(solder_mask_margin 0\.1\)/, "the mask opens along a line of the footprint");
    assert.match(r.content, /\(version 20241229\)/); assert.ok(r.diagnostics.some(d => /mask openings.*KiCad 9.*\(OPEN\)/.test(d)), r.diagnostics.join("\n"));
    assert.equal(LI.readFootprint(r.content, {file: "OPEN.kicad_mod"}).def.footprint.shapes.find(s => s.points && s.layer === "Top").maskExpansion, .1);
  }
  {
    const fp = (name, description) => ({name, description, pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: []}), first = fp("A", "First"), def = {id: "D", name: "D", description: "Part", footprint: first, footprints: [first, fp("B", "Second"), fp("C")]};
    assert.deepEqual(LE.exportModLib([def]).files.map(f => S.val(S.parse(f.content), "descr")), ["First", "Second", "Part"], "each footprint has its own description");
  }
  console.log("PASS pin maps, names, attributes, footprint links and 3D models of a written library");
}

// The notes of a library export reach the user.
require("../support/async-suite.cjs")(async () => {
  const saved = {}, stub = {WaffleTranslatorClient: {export: async () => ({files: [{name: "L.kicad_sym", text: "(x)"}], details: {name: "L.kicad_sym", diagnostics: ["Something was left out."]}})},
    WaffleLazy: {need: async name => ({WaffleEditorFiles: {report: (...sheet) => { shown.push(sheet); }}})[name]}};
  const shown = [], told = [];
  for (const [k, v] of Object.entries(stub)) { saved[k] = globalThis[k]; globalThis[k] = v; }
  try {
    require(appFile("project-session.js"));
    require(appFile("kicad-library-ui.js"));
    await globalThis.WaffleKiCadLibraryUI.exportLibrary({project: () => stub, revision: () => 1, exportFile: async () => true, info: m => told.push(m)});
  } finally { for (const k of Object.keys(stub)) if (saved[k] === undefined) delete globalThis[k]; else globalThis[k] = saved[k]; }
  assert.deepEqual(told, ["Exported L.kicad_sym"]);
  assert.deepEqual(shown, [[["Something was left out."], "Export notes"]]);
  console.log("PASS library export notes are shown");
});
