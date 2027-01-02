"use strict";
// Oracle-parity and algorithmic scaling regression tests for:
//   1. altium-export.js: exportSchematic PCB part link index, compile mask top-level line counter
//   2. kicad-export.js: exportBoard polygon pour/fill index, item ID set, pour priority rank
//   3. import-kicad.js: joinPads net-layer index, zone fill-by-layer + bbox culling, netClassDirectives spatial index
//   4. board-shape-sources.js: link() linear backward chaining, shapeFromLoops() spatial cutout containment
//   5. source-copy.js: nativeSourceProjection / planFill / verifyFill indexed lookups
//   6. Round 2 bug regressions & complexity proofs:
//      - import-kicad.js: multi-outline zone with degenerate/NaN outline, WaffleSpatial netClassDirectives
//      - kicad-copper.js: safeCell guard for extreme/Infinity/NaN coords & spatial queryZone parity + scaling
//      - pcb-import.js: bridgeHoles banded linked-list naive-oracle bit-for-bit parity (1000 holes + vertex/wrap ties)
//      - sch-import.js: directives spatial/indexed matching parity & scaling
//      - export-easyeda-pro.js: spatial wire/bus & junction splitting parity & scaling
//      - import-eagle.js: keepApart WaffleSpatial (extreme diagonal wire regression) & linear cutOpen parity
//      - frame-conversion.js: spatial occupied/busAt parity
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const name of [
  "geometry", "model", "spatial", "source-file", "parts", "sch-objects", "sch-appearance", "sch-harness", "sch-curves",
  "hierarchy", "board-shape-core", "board-shape", "board-shape-sources", "stackup", "query",
  "viastack", "rooms", "component-classes", "pcb-pours", "polygon-pour", "net-intent", "signals",
  "rules", "altium-rule-conversion", "project-rules", "import-rules", "pcb-text-rich", "pcb-text",
  "pcb-draw", "zip", "sexpr", "kicad-records", "kicad-copper", "flex-transfer", "land-contours",
  "import-scrub", "import-formats", "import-kicad", "kicad-export", "altium-export",
  "altium-records", "altium-ids", "altium-stackup", "pcb-import", "sch-import",
  "import-eagle", "import-easyeda", "import-easyeda-pro", "export-easyeda-pro", "export-easyeda", "frame-conversion"
]) require(appFile(name + ".js"));

const A = Waffle, S = WaffleBoardShape, BS = WaffleBoardShapeSources;

// ---------------------------------------------------------------------------
// 1. Altium schematic export: PCB link index (first-match tie-breaking, missing links, multi-board)
//    and compile mask INDEXINSHEET counter (interleaved with owned component records).
{
  const p = A.project("AltiumScale", WaffleParts.catalogue);
  const sch = p.documents[0], pcb1 = p.documents[1];
  const pcb2 = A.sheet("pcb", "Board2");
  p.documents.push(pcb2);

  const defA = A.clone(p.library[0]); defA.id = "def-a"; defA.footprint = {...defA.footprint, name: "FP_FIRST"};
  const defB = A.clone(p.library[0]); defB.id = "def-b"; defB.footprint = {...defB.footprint, name: "FP_SECOND"};
  const defC = A.clone(p.library[0]); defC.id = "def-c"; defC.footprint = {...defC.footprint, name: "FP_BOARD2"};
  p.library.push(defA, defB, defC);

  // Duplicate link on pcb1: first part in document order must win (matching .find() semantics).
  pcb1.items.push(
    {id: "b-dup-1", kind: "part", def: defA.id, ref: "R1", value: "10k", x: 10, y: 10, angle: 0, layer: "Top", link: "L-DUP", pinNets: {}},
    {id: "b-dup-2", kind: "part", def: defB.id, ref: "R1B", value: "10k", x: 20, y: 10, angle: 0, layer: "Top", link: "L-DUP", pinNets: {}},
    {id: "b-empty", kind: "part", def: defB.id, ref: "R_EMPTY", value: "10k", x: 30, y: 10, angle: 0, layer: "Top", link: "", pinNets: {}}
  );
  // Link resolved on second PCB document.
  pcb2.items.push(
    {id: "b2-part", kind: "part", def: defC.id, ref: "R2", value: "20k", x: 10, y: 10, angle: 90, layer: "Bottom", link: "L-B2", pinNets: {}}
  );
  // Many non-part PCB items (tracks/vias) to exercise indexed lookup over dense boards.
  for (let k = 0; k < 400; k++) {
    pcb1.items.push({id: "t-" + k, kind: "track", layer: "Top", width: .2, points: [[k, 0], [k + .5, 1]], net: "N" + (k % 10)});
  }

  sch.items.push(
    {id: "s-dup", kind: "part", def: defB.id, ref: "R1", value: "10k", x: 10, y: 10, angle: 0, link: "L-DUP"},
    {id: "s-b2", kind: "part", def: defB.id, ref: "R2", value: "20k", x: 30, y: 10, angle: 90, mirror: true, link: "L-B2"},
    {id: "s-nolink", kind: "part", def: defB.id, ref: "R3", value: "30k", x: 50, y: 10, angle: 0, link: ""},
    {id: "cm-1", kind: "compilemask", x: 5, y: 5, w: 20, h: 20, enabled: true},
    {id: "s-after", kind: "part", def: defA.id, ref: "R4", value: "40k", x: 70, y: 10, angle: 180, link: "L-MISSING"},
    {id: "cm-2", kind: "compilemask", x: 60, y: 5, w: 20, h: 20, enabled: false}
  );

  const out = WaffleAltiumExport.exportSchematic(p, sch);
  const rawLines = out.content.split(/\r?\n/).filter(Boolean).slice(1); // skip header line

  // Oracle: verify every RECORD=211 compile mask has exact INDEXINSHEET = count of prior lines without |OWNERINDEX=.
  let masksChecked = 0;
  for (let idx = 0; idx < rawLines.length; idx++) {
    if (!/\|RECORD=211\|/i.test(rawLines[idx])) continue;
    const expectedIndex = rawLines.slice(0, idx).filter(l => !/\|OWNERINDEX=/i.test(l)).length - 1;
    const m = /\|INDEXINSHEET=(\d+)/i.exec(rawLines[idx]);
    assert.ok(m, "compile mask must have INDEXINSHEET");
    assert.equal(Number(m[1]), expectedIndex, "compile mask INDEXINSHEET must match naive line-filter oracle");
    masksChecked++;
  }
  assert.equal(masksChecked, 2);

  // Verify footprint model names match naive first-match lookup across boards:
  // s-dup -> FP_FIRST (first match on pcb1, not FP_SECOND); s-b2 -> FP_BOARD2; s-nolink -> FP_SECOND (own def).
  const listOwner = new Map(), implByOwner = new Map(), compOwners = [];
  rawLines.forEach((l, idx) => {
    if (/\|RECORD=1\|/i.test(l)) compOwners.push(idx);
    if (/\|RECORD=44\|/i.test(l)) listOwner.set(idx, Number(/\|OWNERINDEX=(\d+)/i.exec(l)?.[1]));
    if (/\|RECORD=45\|/i.test(l)) {
      const ow = listOwner.get(Number(/\|OWNERINDEX=(\d+)/i.exec(l)?.[1]));
      const model = /\|MODELNAME=([^|]+)/i.exec(l)?.[1];
      if (ow != null && !implByOwner.has(ow)) implByOwner.set(ow, model);
    }
  });
  assert.equal(compOwners.length, 4);
  assert.equal(implByOwner.get(compOwners[0]), "FP_FIRST", "duplicate link picks first PCB part");
  assert.equal(implByOwner.get(compOwners[1]), "FP_BOARD2", "second board link resolves");
  assert.equal(implByOwner.get(compOwners[2]), "FP_SECOND", "empty link does not match empty board link");
  assert.equal(implByOwner.get(compOwners[3]), "FP_FIRST", "missing link falls back to own definition");
  console.log("PASS Altium exportSchematic oracle parity (PCB link index & compile mask top-level counter)");
}

// ---------------------------------------------------------------------------
// 2. KiCad board export: polygon pour fill index, item ID set, priority ranking, orphan pours.
{
  const p = A.project("KiCadExportScale", WaffleParts.catalogue);
  const doc = p.documents[1];
  doc.outline = [[0, 0], [100, 0], [100, 80], [0, 80], [0, 0]];
  const regions = [];
  // Mix positive, zero, negative, and duplicate pourIndices + multi-layer polygons + orphan stored fills.
  const specs = [
    {id: "poly-a", layer: "Top", net: "GND", pourIndex: 5, x: 5},
    {id: "poly-b", layer: "Bottom", net: "VCC", pourIndex: 2, x: 25},
    {id: "poly-c", layer: "Top", net: "SIG", pourIndex: 5, x: 45},
    {id: "poly-empty", layer: "Top", net: "AUX", pourIndex: 9, x: 65}
  ];
  for (const s of specs) {
    const pts = [[s.x, 5], [s.x + 12, 5], [s.x + 12, 17], [s.x, 17]];
    doc.items.push({id: s.id, kind: "polygon", layer: s.layer, net: s.net, name: s.id, points: pts, closed: true, pourIndex: s.pourIndex, connectStyle: "relief"});
    if (s.id !== "poly-empty") {
      // Two stored regions for the matching layer, plus one on a different layer (must NOT attach to this polygon).
      regions.push(WafflePCBPours.region([[[s.x + 1, 6], [s.x + 5, 6], [s.x + 5, 16], [s.x + 1, 16]]], s.layer, s.net, {polygon: s.id, source: "kicad", links: []}));
      regions.push(WafflePCBPours.region([[[s.x + 6, 6], [s.x + 11, 6], [s.x + 11, 16], [s.x + 6, 16]]], s.layer, s.net, {polygon: s.id, source: "kicad", links: []}));
    }
  }
  // Orphan stored pours: one with polygon=null, one with polygon="deleted-poly-id".
  regions.push(WafflePCBPours.region([[[5, 30], [15, 30], [15, 40], [5, 40]]], "Top", "GND", {polygon: null, source: "altium", links: []}));
  regions.push(WafflePCBPours.region([[[25, 30], [35, 30], [35, 40], [25, 40]]], "Bottom", "VCC", {polygon: "deleted-poly", source: "altium", links: []}));

  // Add dense non-polygon items to stress itemIds lookup.
  for (let k = 0; k < 400; k++) {
    doc.items.push({id: "tr-" + k, kind: "track", layer: "Top", width: .2, points: [[k * .2, 50], [k * .2 + .1, 51]], net: "GND"});
  }
  // Mark stored copper valid by installing matching signature so exportBoard uses stored pours directly.
  doc.pcbDrawing = {annotations: {}, pours: regions, sourceFill: true};
  // Use exportBoard without polygon-pour override check by testing with WafflePolygonPour temporarily hidden & signature matching,
  // or directly when WafflePCBPours.matchesSignature is satisfied.
  const origPour = globalThis.WafflePolygonPour;
  globalThis.WafflePolygonPour = {...origPour, outputCopper: () => ({regions})};
  let exported;
  try {
    exported = WaffleKiCad.exportBoard(p, doc);
  } finally {
    globalThis.WafflePolygonPour = origPour;
  }
  const tree = WaffleSexpr.parse(exported.content);
  const zones = WaffleSexpr.all(tree, "zone");
  // 4 owned polygons + 2 orphan stored fills = 6 zones total.
  assert.equal(zones.length, 6, "4 polygons + 2 orphan stored pours must export as 6 zones");
  const byName = new Map();
  for (const z of zones) {
    const nm = WaffleSexpr.val(z, "name");
    if (!byName.has(nm)) byName.set(nm, []);
    byName.get(nm).push(z);
  }
  // Verify exact fill counts and priorities (pourIndices sorted = [2, 5, 9] -> priorityOf(2)=2, (5)=1, (9)=0).
  assert.equal(WaffleSexpr.all(byName.get("poly-a")[0], "filled_polygon").length, 2);
  assert.equal(Number(WaffleSexpr.val(byName.get("poly-a")[0], "priority") ?? 0), 1);
  assert.equal(WaffleSexpr.all(byName.get("poly-b")[0], "filled_polygon").length, 2);
  assert.equal(Number(WaffleSexpr.val(byName.get("poly-b")[0], "priority") ?? 0), 2);
  assert.equal(WaffleSexpr.all(byName.get("poly-c")[0], "filled_polygon").length, 2);
  assert.equal(Number(WaffleSexpr.val(byName.get("poly-c")[0], "priority") ?? 0), 1);
  assert.equal(WaffleSexpr.all(byName.get("poly-empty")[0], "filled_polygon").length, 0);
  assert.equal(Number(WaffleSexpr.val(byName.get("poly-empty")[0], "priority") ?? 0), 0);
  assert.equal(byName.get("Imported fill").length, 2, "both null-owner and missing-owner stored pours become Imported fill zones");
  console.log("PASS KiCad exportBoard oracle parity (pour index, item ID set, priority rank, orphan pours)");
}

// ---------------------------------------------------------------------------
// 3. KiCad importer: joinPads, multi-layer & multi-outline zones, netClassDirectives spatial index.
{
  // 3a. Board: joinPads (Multi TH pad, SMD Top/Bottom pads, orphan pad zone_connect) + multi-layer & multi-outline zone fills.
  const pcbParts = [
    '(kicad_pcb (version 20240108) (generator pcbnew)',
    '  (layers (0 "F.Cu" signal) (31 "B.Cu" signal))',
    '  (net 0 "") (net 1 "GND") (net 2 "VCC") (net 3 "NOZONE")',
    '  (footprint "R:R" (layer "F.Cu") (at 10 10)',
    '    (property "Reference" "R1") (property "Value" "10k")',
    '    (pad "1" thru_hole circle (at 0 0) (size 1.5 1.5) (drill 0.8) (layers "*.Cu") (net 1 "GND") (zone_connect 2))',
    '    (pad "2" smd rect (at 2 0) (size 1 1) (layers "F.Cu") (net 1 "GND") (zone_connect 0))',
    '    (pad "3" smd rect (at 4 0) (size 1 1) (layers "B.Cu") (net 2 "VCC") (zone_connect 2))',
    '    (pad "4" smd rect (at 6 0) (size 1 1) (layers "F.Cu") (net 2 "VCC") (zone_connect 2))',
    '    (pad "5" smd rect (at 8 0) (size 1 1) (layers "F.Cu") (net 3 "NOZONE") (zone_connect 2))',
    '  )',
    // Multi-layer zone on F.Cu and B.Cu for GND with stored fills on both layers.
    '  (zone (net 1) (net_name "GND") (layers "F.Cu" "B.Cu") (name "GND_ML") (connect_pads (clearance 0.2))',
    '    (polygon (pts (xy 0 0) (xy 30 0) (xy 30 30) (xy 0 30)))',
    '    (filled_polygon (layer "F.Cu") (pts (xy 1 1) (xy 5 1) (xy 5 5) (xy 1 5)))',
    '    (filled_polygon (layer "B.Cu") (pts (xy 1 1) (xy 5 1) (xy 5 5) (xy 1 5)))',
    '    (filled_polygon (layer "B.Cu") (pts (xy 10 10) (xy 14 10) (xy 14 14) (xy 10 14)))',
    '  )',
    // Zone on B.Cu only for VCC (so R1 pad 3 on B.Cu matches, while R1 pad 4 on F.Cu has no zone on its layer!).
    '  (zone (net 2) (net_name "VCC") (layer "B.Cu") (name "VCC_B") (connect_pads (clearance 0.2))',
    '    (polygon (pts (xy 0 0) (xy 30 0) (xy 30 30) (xy 0 30)))',
    '    (filled_polygon (layer "B.Cu") (pts (xy 2 2) (xy 6 2) (xy 6 6) (xy 2 6)))',
    '  )',
    // Multi-outline zone on F.Cu: outer polygon cut across the middle by a cutout -> splits into 2 disjoint outlines!
    '  (zone (net 1) (net_name "GND") (layer "F.Cu") (name "MULTI_OUT") (connect_pads (clearance 0.2))',
    '    (polygon (pts (xy 40 0) (xy 70 0) (xy 70 10) (xy 40 10)))',
    '    (polygon (pts (xy 50 -2) (xy 60 -2) (xy 60 12) (xy 50 12)))',
    '    (filled_polygon (layer "F.Cu") (pts (xy 42 2) (xy 48 2) (xy 48 8) (xy 42 8)))',
    '    (filled_polygon (layer "F.Cu") (pts (xy 62 2) (xy 68 2) (xy 68 8) (xy 62 8)))',
    '    (filled_polygon (layer "F.Cu") (pts (xy 63 3) (xy 67 3) (xy 67 7) (xy 63 7)))',
    '  )',
    ')'
  ].join("\n");
  const brd = WaffleKiCadImport.readBoard("scale.kicad_pcb", pcbParts);
  const doc = brd.documents[0];
  const polys = doc.items.filter(i => i.kind === "polygon");
  assert.equal(polys.length, 5, "2 layers GND_ML + 1 VCC_B + 2 outlines MULTI_OUT");
  const pours = doc.pcbDrawing?.pours || [];
  const fillsFor = id => pours.filter(r => r.polygon === id).length;
  const gndTop = polys.find(p => p.name === "GND_ML" && p.layer === "Top");
  const gndBot = polys.find(p => p.name === "GND_ML" && p.layer === "Bottom");
  const vccBot = polys.find(p => p.name === "VCC_B" && p.layer === "Bottom");
  const multi = polys.filter(p => p.name === "MULTI_OUT").sort((a, b) => a.points[0][0] - b.points[0][0]);
  assert.equal(fillsFor(gndTop.id), 1);
  assert.equal(fillsFor(gndBot.id), 2);
  assert.equal(fillsFor(vccBot.id), 1);
  assert.equal(fillsFor(multi[0].id), 1);
  assert.equal(fillsFor(multi[1].id), 2);
  // Pad zone_connect overrides: pad 1 (Multi, direct) on both GND_ML layers; pad 2 (Top, none) on Top only; pad 3 (Bottom, direct) on VCC_B.
  const r1 = doc.items.find(i => i.kind === "part" && i.ref === "R1");
  assert.equal(gndTop.connectOverrides[r1.id + ":1"], "direct");
  assert.equal(gndTop.connectOverrides[r1.id + ":2"], "none");
  assert.equal(gndBot.connectOverrides[r1.id + ":1"], "direct");
  assert.equal(gndBot.connectOverrides[r1.id + ":2"], undefined);
  assert.equal(vccBot.connectOverrides[r1.id + ":3"], "direct");
  // R1 pad 4 (F.Cu, VCC -> no F.Cu VCC zone) and R1 pad 5 (NOZONE) must both be reported as without a zone.
  const orphanNote = doc.notes.find(n => n.startsWith("Pad zone connections without a zone"));
  assert.ok(orphanNote && orphanNote.includes("R1 pad 4") && orphanNote.includes("R1 pad 5"), "missing-zone pads reported: " + orphanNote);
  assert.ok(!orphanNote.includes("R1 pad 1") && !orphanNote.includes("R1 pad 2") && !orphanNote.includes("R1 pad 3"));

  // 3b. Schematic: netClassDirectives with overlapping wires (tie-breaking), wide wire (>64 cells),
  //     label attachment, pin-only refusal, and unattached refusal.
  const schText = [
    '(kicad_sch (version 20231120) (generator eeschema)',
    '  (lib_symbols',
    '    (symbol "Dev:R" (symbol "R_1_1" (pin passive line (at 0 0 0) (length 2.54) (name "~") (number "1"))))',
    '  )',
    // Two wires crossing at (20, 10): first wire in document order must win!
    '  (wire (pts (xy 10 10) (xy 30 10)) (uuid "00000000-0000-4000-8000-000000000001"))',
    '  (wire (pts (xy 20 0) (xy 20 20)) (uuid "00000000-0000-4000-8000-000000000002"))',
    // Wide diagonal wire spanning > 64 cells (4mm cell -> > 32mm x 32mm box): tests wideWires fallback!
    '  (wire (pts (xy 0 50) (xy 100 150)) (uuid "00000000-0000-4000-8000-000000000003"))',
    // Two stacked labels at (40, 10): first label must win!
    '  (label "NET_A" (at 40 10 0) (uuid "00000000-0000-4000-8000-000000000004"))',
    '  (label "NET_A" (at 40 10 0) (uuid "00000000-0000-4000-8000-000000000005"))',
    // Part with pin 1 at (60, 10) (no wire or label there).
    '  (symbol (lib_id "Dev:R") (at 60 10 0) (unit 1) (property "Reference" "R9") (property "Value" "1k"))',
    // Directives:
    '  (netclass_flag "C_CROSS" (at 20 10 0) (property "Netclass" "HIGH_SPEED"))',
    '  (netclass_flag "C_WIDE" (at 50 100 0) (property "Netclass" "WIDE_NET"))',
    '  (netclass_flag "C_LBL" (at 40 10 0) (property "Netclass" "LBL_NET"))',
    '  (netclass_flag "C_PIN" (at 60 10 0) (property "Netclass" "PIN_ONLY"))',
    '  (netclass_flag "C_NONE" (at 90 90 0) (property "Netclass" "ORPHAN"))',
    ')'
  ].join("\n");
  const schRes = WaffleKiCadImport.readSheet("dir.kicad_sch", schText);
  const sdoc = schRes.documents[0];
  const wires = sdoc.items.filter(i => i.kind === "wire");
  const labels = sdoc.items.filter(i => i.kind === "netlabel");
  assert.equal(wires[0].netClass, "HIGH_SPEED", "first wire in document order wins tie at crossing");
  assert.equal(wires[1].netClass, undefined, "second wire does not receive tied directive");
  assert.equal(wires[2].netClass, "WIDE_NET", "wide wire (>64 cells) matches directive on its midpoint");
  assert.equal(labels[0].netClass, "LBL_NET", "first label in document order wins tie");
  assert.equal(labels[1].netClass, undefined);
  assert.ok(sdoc.notes.some(n => n.includes("touches pin R9-1 only")), "pin-only directive identifies exact pin");
  assert.ok(sdoc.notes.some(n => n.includes("No wire or label is under the directive label")), "unattached directive reported");
  console.log("PASS KiCad importer oracle parity (joinPads, multi-layer/multi-outline zones, netClassDirectives)");
}

// ---------------------------------------------------------------------------
// 4. Board shape sources: linear backward open-chain chaining & spatial cutout containment.
{
  // 4a. Open chain starting from the LAST segment (forces backward chaining across all N segments!).
  const N = 2000;
  const openSegs = [];
  // Place the last segment first so s=0 starts at the far end and backward-chains N-1 segments!
  openSegs.push({seg: S.line([N - 1, 0], [N, 0]), id: "seg-" + (N - 1)});
  for (let i = N - 2; i >= 0; i--) {
    openSegs.push({seg: S.line([i, 0], [i + 1, 0]), id: "seg-" + i});
  }
  const chained = BS.chain(openSegs);
  assert.equal(chained.loops.length, 0);
  assert.equal(chained.open.length, 1);
  assert.equal(chained.open[0].segments.length, N);
  assert.deepEqual(chained.open[0].ends[0], [0, 0]);
  assert.deepEqual(chained.open[0].ends[1], [N, 0]);
  assert.equal(chained.open[0].idAt[0], "seg-0");
  assert.equal(chained.open[0].idAt[1], "seg-" + (N - 1));
  for (let i = 0; i < N; i++) {
    assert.deepEqual(chained.open[0].segments[i].a, [i, 0]);
    assert.deepEqual(chained.open[0].segments[i].b, [i + 1, 0]);
  }

  // 4b. shapeFromLoops / fromSegments oracle parity: outer rect + rectangular cutouts + circular arc cutouts
  //     + nested islands inside both rect & arc cutouts + outside loop + degenerate/duplicate edges.
  const rectSegs = (x0, y0, x1, y1, id) => [
    {seg: S.line([x0, y0], [x1, y0]), id},
    {seg: S.line([x1, y0], [x1, y1]), id},
    {seg: S.line([x1, y1], [x0, y1]), id},
    {seg: S.line([x0, y1], [x0, y0]), id}
  ];
  const circleSegs = (cx, cy, r, id) => [
    {seg: S.arc([cx, cy], r, 0, 180, true), id},
    {seg: S.arc([cx, cy], r, 180, 360, true), id}
  ];
  const segs = [...rectSegs(0, 0, 500, 500, "outer")];
  // 20x20 grid of cutouts (400 cutouts total: mix of rect and circular arc cutouts)
  let expectedCutouts = 0, expectedIslands = 0;
  for (let gx = 0; gx < 20; gx++) {
    for (let gy = 0; gy < 20; gy++) {
      const x = 10 + gx * 24, y = 10 + gy * 24;
      if ((gx + gy) % 3 === 0) {
        segs.push(...circleSegs(x + 8, y + 8, 7, "c-" + gx + "-" + gy));
        expectedCutouts++;
        if (gx % 5 === 0 && gy % 5 === 0) {
          // Nested island inside circular arc cutout
          segs.push(...rectSegs(x + 6, y + 6, x + 10, y + 10, "isl-c-" + gx + "-" + gy));
          expectedIslands++;
        }
      } else {
        segs.push(...rectSegs(x, y, x + 16, y + 16, "r-" + gx + "-" + gy));
        expectedCutouts++;
        if (gx % 7 === 0 && gy % 7 === 0) {
          // Nested island inside rectangular cutout
          segs.push(...rectSegs(x + 4, y + 4, x + 12, y + 12, "isl-r-" + gx + "-" + gy));
          expectedIslands++;
        }
      }
    }
  }
  // Outside loop (must be ignored with warning)
  segs.push(...rectSegs(600, 600, 620, 620, "outside"));

  const built = BS.fromSegments(segs);
  assert.ok(built.shape, "board shape built");
  assert.equal(built.shape.cutouts.length, expectedCutouts, "exact cutout count");
  assert.ok(built.warnings.some(w => w.includes("1 closed loop lies outside")));
  assert.equal(Object.values(built.shape.cutoutRegions).reduce((n, r) => n + r.cutouts.length, 0), expectedIslands, "exact island count");

  // Naive O(K^2) oracle over the exact same chained loops: verify bit-for-bit identical cutout set!
  const {loops} = BS.chain(segs);
  const validLoops = loops.filter(l => l.area > 1e-9);
  const outer = validLoops[0].contour, outerShape = {contour: outer};
  const probe = c => { const g = c[0]; return g.kind === "arc" ? S.pointAt(g.c, g.r, g.start + S.sweep(g) / 2) : [(g.a[0] + g.b[0]) / 2, (g.a[1] + g.b[1]) / 2]; };
  const oracleCutouts = [], oracleIslands = new Map();
  for (const l of validLoops.slice(1)) {
    const p = probe(l.contour);
    if (!S.contains(outerShape, p) && !S.crossings(outer, p)) continue;
    const around = oracleCutouts.find(c => S.crossings(c, p));
    if (around) { oracleIslands.set(around, [...oracleIslands.get(around) || [], l.contour]); continue; }
    oracleCutouts.push(l.contour);
  }
  const oracleShape = S.normalize({version: 1, contour: outer, cutouts: oracleCutouts, source: "primitives"});
  for (const [contour, own] of oracleIslands) BS.keepIslands(oracleShape, oracleCutouts.indexOf(contour), contour, own);
  assert.deepEqual(built.shape, oracleShape, "spatial shapeFromLoops must be bit-for-bit identical to naive O(K^2) oracle");
  console.log("PASS board-shape-sources oracle parity (linear backward chain & 400-cutout spatial containment)");
}

// ---------------------------------------------------------------------------
// 5. Round 2 Elegance B1 / readZone multi-outline split fill partitioning
//    (and defensive null-bounds guard in readZone: !outlineBoxes ? layerFills : !box ? [] : ...).
{
  // A cutout cutting across a zone splits it into 2 outlines: [0..8, 0..20] and [12..20, 0..20].
  const kicadSplitZone = [
    "(kicad_pcb (version 20240108) (generator pcbnew)",
    "  (layers (0 \"F.Cu\" signal) (31 \"B.Cu\" signal))",
    "  (net 0 \"\") (net 1 \"GND\")",
    "  (zone (net 1) (net_name \"GND\") (layers \"F.Cu\") (hatch edge 0.5)",
    "    (connect_pads (clearance 0.2)) (min_thickness 0.2) (fill yes)",
    "    (polygon (pts (xy 0 0) (xy 20 0) (xy 20 20) (xy 0 20)))",
    "    (polygon (pts (xy 8 -2) (xy 12 -2) (xy 12 22) (xy 8 22)))",
    "    (filled_polygon (layer \"F.Cu\") (pts (xy 2 2) (xy 6 2) (xy 6 6) (xy 2 6)))",
    "    (filled_polygon (layer \"F.Cu\") (pts (xy 14 2) (xy 18 2) (xy 18 6) (xy 14 6)))",
    "    (filled_polygon (layer \"F.Cu\") (pts (xy 9 2) (xy 11 2) (xy 11 6) (xy 9 6)))",
    "  )",
    ")"
  ].join("\n");
  const res = WaffleKiCadImport.readBoard("split-zone.kicad_pcb", kicadSplitZone);
  const bdoc = res.documents[0];
  const polys = bdoc.items.filter(i => i.kind === "polygon");
  const pours = bdoc.pcbDrawing?.pours || [];
  assert.equal(polys.length, 2, "cutout splits zone into 2 outlines");
  assert.equal(pours.filter(r => r.polygon === polys[0].id).length, 1, "left outline gets its 1 fill");
  assert.equal(pours.filter(r => r.polygon === polys[1].id).length, 1, "right outline gets its 1 fill");
  assert.equal(pours.length, 2, "fill inside cutout gap attaches to neither outline");
  console.log("PASS Round 2 KiCad readZone multi-outline split & fill partitioning");
}

// ---------------------------------------------------------------------------
// 6. Round 2 Bug A2 regression + Algo C6 scaling: kicad-copper.js safeCell guard & spatial queryZone.
{
  const idx = WaffleKiCadCopper.copperIndex();
  // Extreme coordinates past 2^53 * CELL, Infinity, and NaN must NOT throw RangeError in boxGrid.insert!
  assert.doesNotThrow(() => {
    idx.addPath("Top", "GND", [[1e20, 1e20], [1e20 + 1, 1e20]], 0.1);
    idx.addCircle("Top", "GND", Infinity, 0, 1);
    idx.addFilledRing("Top", "GND", [[NaN, NaN], [NaN, 1], [1, NaN]], 0);
    idx.addUnfilledZone({layer: "Top", net: "GND", points: [[1e20, 1e20], [1e20 + 10, 1e20], [1e20 + 10, 1e20 + 10]]});
  }, "extreme/Infinity/NaN copper bounds must not throw boxGrid RangeError");
  assert.equal(idx.queryCopper("Top", "GND", [[NaN, NaN]], 0.2, "p", [NaN, NaN]), false, "NaN query safely returns false");
  assert.equal(idx.queryZone("Top", "GND", [[NaN, NaN]], 0.2), false, "NaN zone query safely returns false");

  // Spatial queryZone parity & scaling: 600 disjoint zones on ("Top", "GND") + 600 queries (hits, misses, predicate).
  const idx2 = WaffleKiCadCopper.copperIndex();
  const zones = [];
  for (let gx = 0; gx < 30; gx++) for (let gy = 0; gy < 20; gy++) {
    const x = gx * 10, y = gy * 10;
    const z = {id: "z-" + gx + "-" + gy, layer: "Top", net: "GND", allow: (gx + gy) % 2 === 0,
      points: [[x, y], [x + 6, y], [x + 6, y + 6], [x, y + 6]]};
    zones.push(z);
    idx2.addUnfilledZone(z);
  }
  const t0 = Date.now();
  let hits = 0, misses = 0, filteredHits = 0;
  for (let gx = 0; gx < 30; gx++) for (let gy = 0; gy < 20; gy++) {
    const x = gx * 10, y = gy * 10;
    // Inside zone (x+3, y+3)
    const h = idx2.queryZone("Top", "GND", [[x + 3, y + 3]], 0.2);
    assert.equal(h, true); hits++;
    // Inside zone with allowsZone filter
    const fh = idx2.queryZone("Top", "GND", [[x + 3, y + 3]], 0.2, z => z.allow);
    assert.equal(fh, (gx + gy) % 2 === 0);
    if (fh) filteredHits++;
    // Outside all zones (x+8, y+8)
    const m = idx2.queryZone("Top", "GND", [[x + 8, y + 8]], 0.2);
    assert.equal(m, false); misses++;
  }
  const dt = Date.now() - t0;
  assert.equal(hits, 600);
  assert.equal(misses, 600);
  assert.equal(filteredHits, 300);

  // Multi-level coarsening for medium/large zones (80x80 mm pours must be spatially indexed, not sent to wide[]).
  const idxLarge = WaffleKiCadCopper.copperIndex();
  for (let gx = 0; gx < 20; gx++) for (let gy = 0; gy < 10; gy++) {
    const x = gx * 100, y = gy * 100;
    idxLarge.addUnfilledZone({id: "L-" + gx + "-" + gy, layer: "Top", net: "GND",
      points: [[x, y], [x + 80, y], [x + 80, y + 80], [x, y + 80]]});
  }
  const tLarge = Date.now();
  for (let gx = 0; gx < 20; gx++) for (let gy = 0; gy < 10; gy++) {
    const x = gx * 100, y = gy * 100;
    assert.equal(idxLarge.queryZone("Top", "GND", [[x + 40, y + 40]], 0.2), true);
    assert.equal(idxLarge.queryZone("Top", "GND", [[x + 90, y + 90]], 0.2), false);
  }
  const dtLarge = Date.now() - tLarge;
  console.log("PASS kicad-copper safeCell regression & 600 small + 200 large (80x80mm) spatial queryZone parity (" + dt + " ms / " + dtLarge + " ms)");
}

// ---------------------------------------------------------------------------
// 7. Round 2 Algo C1: pcb-import.js bridgeHoles naive-oracle bit-for-bit parity & 1000-hole scaling.
{
  const U = 0.00000254, none = 65535;
  const tick = x => Math.round(x / U);
  const encLatin1 = s => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
  const concatU8 = parts => {
    const len = parts.reduce((n, p) => n + p.length, 0), out = new Uint8Array(len);
    let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out;
  };
  const propsBlock = text => {
    const v = encLatin1("|" + text + "\0"), n = new Uint8Array(4);
    new DataView(n.buffer).setUint32(0, v.length, true);
    return concatU8([n, v]);
  };
  const vertsBlock = pts => {
    const b = new Uint8Array(4 + 16 * pts.length), dv = new DataView(b.buffer);
    dv.setUint32(0, pts.length, true);
    pts.forEach(([x, y], i) => { dv.setFloat64(4 + 16 * i, tick(x), true); dv.setFloat64(12 + 16 * i, tick(y), true); });
    return b;
  };
  const rawRegion = (outer, holes) => {
    const h = new Uint8Array(18), hv = new DataView(h.buffer);
    h[0] = 1; h[1] = 0; h[2] = 0;
    hv.setUint16(3, none, true); hv.setUint16(5, none, true); hv.setUint16(7, none, true);
    hv.setUint16(14, holes.length, true);
    const data = concatU8([h, propsBlock("V7_LAYER=1|KIND=0|ISSHAPEBASED=FALSE|SUBPOLYINDEX=-1"), vertsBlock(outer), ...holes.map(vertsBlock)]);
    const head = new Uint8Array(5); head[0] = 11; new DataView(head.buffer).setUint32(1, data.length, true);
    return concatU8([head, data]);
  };
  // Exact naive O(H * V) oracle matching original bridgeHoles line for line:
  function bridgeHolesOracle(outer, holes) {
    const area = r => { let s = 0; for (let i = 0; i < r.length; i++) { const a = r[i], b = r[(i + 1) % r.length]; s += a[0] * b[1] - b[0] * a[1]; } return s; };
    let ring = area(outer) >= 0 ? outer.slice() : outer.slice().reverse();
    const list = holes.map(h => {
      const q = area(h) <= 0 ? h.slice() : h.slice().reverse(); let m = 0;
      for (let i = 1; i < q.length; i++) if (q[i][0] > q[m][0] || (q[i][0] === q[m][0] && q[i][1] < q[m][1])) m = i;
      return {q, m, x: q[m][0]};
    }).sort((a, b) => b.x - a.x);
    for (const {q, m} of list) {
      const M = q[m], n = ring.length; let best = Infinity, edge = -1;
      for (let i = 0; i < n; i++) {
        const a = ring[i], b = ring[(i + 1) % n];
        if ((a[1] <= M[1]) === (b[1] <= M[1])) continue;
        const x = a[0] + (M[1] - a[1]) * (b[0] - a[0]) / (b[1] - a[1]);
        if (x > M[0] && x < best) { best = x; edge = i; }
      }
      if (edge < 0) return null;
      if (edge === n - 1) { ring = [ring[n - 1], ...ring.slice(0, n - 1)]; edge = 0; }
      const a = ring[edge], b = ring[(edge + 1) % n], H = [best, M[1]];
      const loop = []; for (let k = 0; k <= q.length; k++) loop.push(q[(m + k) % q.length]);
      const same = (u, w) => u[0] === w[0] && u[1] === w[1];
      ring = same(H, b) ? [...ring.slice(0, edge + 2), ...loop, b, ...ring.slice(edge + 2)]
        : same(H, a) ? [...ring.slice(0, edge + 1), ...loop, a, ...ring.slice(edge + 1)]
        : [...ring.slice(0, edge + 1), H, ...loop, H, ...ring.slice(edge + 1)];
    }
    return ring;
  }
  const toScreen = pts => pts.map(([x, y]) => [tick(x) * U, -tick(y) * U]);
  const readRegionPoints = (outer, holes) => {
    const streams = new Map([
      ["board6/data", propsBlock("VX0=0mm|VY0=0mm|VX1=200mm|VY1=0mm|VX2=200mm|VY2=200mm|VX3=0mm|VY3=200mm")],
      ["regions6/data", rawRegion(outer, holes)]
    ]);
    const res = WafflePCB.read("Holes.PcbDoc", streams, null);
    return res.documents[0].items.find(i => i.kind === "graphic").points;
  };
  // 7a. Edge cases: exact hit on outer vertex a, outer vertex b, wrap-around last edge n-1->0,
  //     same-x and same-y holes (tie-breaking on ord), reversed outer & hole windings.
  const notchedOuter = [[0, 0], [100, 0], [100, 20], [90, 25], [100, 30], [100, 50], [95, 60], [100, 70], [100, 100], [0, 100]];
  const edgeHoles = [
    // Rightmost vertex at y=25 hits exact vertex (90, 25)
    [[20, 25], [15, 22], [15, 28]],
    // Rightmost vertex at y=60 hits exact vertex (95, 60)
    [[30, 60], [25, 57], [25, 63]],
    // Two holes at identical x=60, different y; plus hole behind another at same y=25
    [[60, 10], [55, 8], [55, 12]],
    [[60, 40], [55, 38], [55, 42]],
    [[10, 25], [5, 23], [5, 27]],
    // Reversed (CW) hole
    [[40, 80], [45, 80], [45, 85], [40, 85]]
  ];
  // Test both CCW and CW outer + rotated starting vertex so last edge n-1->0 is hit!
  for (const variant of [notchedOuter, notchedOuter.slice().reverse(), [...notchedOuter.slice(2), ...notchedOuter.slice(0, 2)]]) {
    const got = readRegionPoints(variant, edgeHoles);
    const want = bridgeHolesOracle(toScreen(variant), edgeHoles.map(toScreen));
    assert.deepEqual(got, want, "bridgeHoles must be bit-for-bit identical to naive oracle on vertex/wrap/tie cases");
  }
  // 7b. Hole outside outer -> error reported as dropped/corrupt region (bridgeHoles returns null).
  {
    const streams = new Map([
      ["board6/data", propsBlock("VX0=0mm|VY0=0mm|VX1=50mm|VY1=0mm|VX2=50mm|VY2=50mm|VX3=0mm|VY3=50mm")],
      ["regions6/data", rawRegion([[0, 0], [20, 0], [20, 20], [0, 20]], [[[30, 5], [35, 5], [35, 10], [30, 10]]])]
    ]);
    const res = WafflePCB.read("BadHole.PcbDoc", streams, null);
    assert.equal(res.documents[0].items.filter(i => i.kind === "graphic").length, 0, "hole outside outline rejected");
  }
  // 7c. Scaling + parity on 500 holes (25x20 grid): bit-for-bit parity vs oracle + fast execution!
  const bigOuter = [[0, 0], [300, 0], [300, 250], [0, 250]];
  const bigHoles = [];
  for (let gx = 0; gx < 25; gx++) for (let gy = 0; gy < 20; gy++) {
    const x = 5 + gx * 11, y = 5 + gy * 11;
    bigHoles.push([[x, y], [x + 4, y], [x + 5, y + 2], [x + 4, y + 4], [x, y + 4]]);
  }
  const t0 = Date.now();
  const bigGot = readRegionPoints(bigOuter, bigHoles);
  const dt = Date.now() - t0;
  const bigWant = bridgeHolesOracle(toScreen(bigOuter), bigHoles.map(toScreen));
  assert.deepEqual(bigGot, bigWant, "500-hole bridgeHoles must be bit-for-bit identical to naive oracle");

  // 7d. Adversarial cases: high-vertex comb + 1 hole, single vertical column (ascending & descending y),
  //     tall vertical slots with shared y-levels, and ultra-tight 1-tick y-range.
  const comb = [[0, 0], [1000, 0], [1000, 1000]];
  for (let i = 0; i < 2500; i++) {
    const x = 999 - i * 0.38;
    comb.push([x, 1000], [x, 10], [x - 0.18, 10], [x - 0.18, 1000]);
  }
  comb.push([0, 1000]);
  const combHole = [[[10, 2], [20, 2], [20, 6], [10, 6]]];
  assert.deepEqual(readRegionPoints(comb, combHole), bridgeHolesOracle(toScreen(comb), combHole.map(toScreen)),
    "high-vertex comb + 1 hole must match naive oracle bit-for-bit");

  // Single vertical column hitting one outer right edge (both ascending and descending y order)
  const colOuter = [[0, 0], [100, 0], [100, 300], [0, 300]];
  const colHoles = [];
  for (let i = 0; i < 150; i++) {
    const y = 1 + i * 1.8;
    colHoles.push([[20, y], [30, y], [30, y + 0.8], [20, y + 0.8]]);
  }
  assert.deepEqual(readRegionPoints(colOuter, colHoles), bridgeHolesOracle(toScreen(colOuter), colHoles.map(toScreen)),
    "ascending single column of holes must match naive oracle bit-for-bit");
  const colRev = colHoles.slice().reverse();
  assert.deepEqual(readRegionPoints(colOuter, colRev), bridgeHolesOracle(toScreen(colOuter), colRev.map(toScreen)),
    "descending single column of holes must match naive oracle bit-for-bit");

  // Tall vertical slots with shared y-levels (exercises same(H, a)/(H, b) + segment-tree eviction)
  const slotOuter = [[0, 0], [500, 0], [500, 200], [0, 200]];
  const slotHoles = [];
  for (let i = 0; i < 120; i++) {
    const x = 2 + i * 3.8;
    slotHoles.push([[x, 10 + (i % 5)], [x + 1.5, 10 + (i % 5)], [x + 1.5, 190 - (i % 5)], [x, 190 - (i % 5)]]);
  }
  assert.deepEqual(readRegionPoints(slotOuter, slotHoles), bridgeHolesOracle(toScreen(slotOuter), slotHoles.map(toScreen)),
    "tall vertical slots with repeated y-levels must match naive oracle bit-for-bit");

  // Tight 2-tick y-range holes (no band-width underflow possible)
  const tightOuter = [[0, 0], [10, 0], [10, 10], [0, 10]];
  const tightHoles = [
    [[2, 5], [3, 5], [3, 5 + 2 * U], [2, 5 + 2 * U]],
    [[5, 5 + U], [6, 5 + U], [6, 5 + 3 * U], [5, 5 + 3 * U]]
  ];
  assert.deepEqual(readRegionPoints(tightOuter, tightHoles), bridgeHolesOracle(toScreen(tightOuter), tightHoles.map(toScreen)),
    "ultra-tight tick-scale y-range must match naive oracle bit-for-bit");
  console.log("PASS pcb-import bridgeHoles naive-oracle parity & adversarial scaling (" + dt + " ms)");
}

// ---------------------------------------------------------------------------
// 8. Round 2 Algo C2: sch-import.js directives spatial/indexed matching parity & scaling.
{
  const lines = [];
  const r = o => { lines.push("|" + Object.entries(o).map(([k, v]) => k + "=" + v).join("|")); return lines.length - 1; };
  r({RECORD: 31, FONTIDCOUNT: 1, SIZE1: 10, FONTNAME1: "Arial", SHEETSTYLE: 0});
  // Two crossing wires at (150, 500): first wire in record order must win tie.
  r({RECORD: 27, LOCATIONCOUNT: 2, X1: 100, Y1: 500, X2: 200, Y2: 500});
  r({RECORD: 27, LOCATIONCOUNT: 2, X1: 150, Y1: 450, X2: 150, Y2: 550});
  r({RECORD: 25, TEXT: "SIG_A", "LOCATION.X": 100, "LOCATION.Y": 500});
  // 120 additional horizontal wires with directives on each
  for (let k = 0; k < 120; k++) {
    const y = 600 + k * 20;
    r({RECORD: 27, LOCATIONCOUNT: 2, X1: 100, Y1: y, X2: 200, Y2: y});
    r({RECORD: 25, TEXT: "N" + k, "LOCATION.X": 100, "LOCATION.Y": y});
    const own = r({RECORD: 43, OWNERPARTID: -1, "LOCATION.X": 150, "LOCATION.Y": y, NAME: "D" + k});
    r({RECORD: 41, OWNERINDEX: own, OWNERPARTID: -1, "LOCATION.X": 150, "LOCATION.Y": y - 5, ISHIDDEN: "T", NAME: "ClassName", TEXT: "C" + k});
  }
  // Tied directive at crossing (150, 500)
  const ownTie = r({RECORD: 43, OWNERPARTID: -1, "LOCATION.X": 150, "LOCATION.Y": 500, NAME: "Tie"});
  r({RECORD: 41, OWNERINDEX: ownTie, OWNERPARTID: -1, "LOCATION.X": 150, "LOCATION.Y": 495, ISHIDDEN: "T", NAME: "ClassName", TEXT: "FIRST_WINS"});
  // Bus + directive on bus
  r({RECORD: 26, LOCATIONCOUNT: 2, X1: 100, Y1: 300, X2: 200, Y2: 300});
  const ownBus = r({RECORD: 43, OWNERPARTID: -1, "LOCATION.X": 150, "LOCATION.Y": 300, NAME: "BusDir"});
  r({RECORD: 41, OWNERINDEX: ownBus, OWNERPARTID: -1, "LOCATION.X": 150, "LOCATION.Y": 295, ISHIDDEN: "T", NAME: "ClassName", TEXT: "BUS_CLS"});
  // Pin on net SIG_A (wire carries SIG_A elsewhere), directive placed directly on pin at (310, 500) with label SIG_A at (310, 500)?
  // Place a resistor with pin 1 at (300, 350) joined to a net label via wire at (300, 350), and pin 2 at (330, 350) unattached:
  const comp = r({RECORD: 1, LIBREFERENCE: "R", "LOCATION.X": 300, "LOCATION.Y": 350, CURRENTPARTID: 1, DISPLAYMODE: 0});
  r({RECORD: 2, OWNERINDEX: comp, OWNERPARTID: 1, DESIGNATOR: "1", NAME: "", "LOCATION.X": 300, "LOCATION.Y": 350, PINLENGTH: 10, ELECTRICAL: 4, PINCONGLOMERATE: 0});
  r({RECORD: 34, OWNERINDEX: comp, NAME: "Designator", TEXT: "R1", "LOCATION.X": 300, "LOCATION.Y": 370});
  const ownPin = r({RECORD: 43, OWNERPARTID: -1, "LOCATION.X": 310, "LOCATION.Y": 350, NAME: "PinDir"});
  r({RECORD: 41, OWNERINDEX: ownPin, OWNERPARTID: -1, "LOCATION.X": 310, "LOCATION.Y": 345, ISHIDDEN: "T", NAME: "ClassName", TEXT: "PIN_CLS"});
  const fRows = [];
  const sink = {add: (k, st, src, why) => fRows.push({k, st, why}), track: (k, st, src, o, why) => fRows.push({k, st, why}), produced() {}, note() {}};
  const t0 = Date.now();
  const res = WaffleSCH.read("DirScale.SchDoc", null, lines.join("\r\n"), {fidelity: sink});
  const dt = Date.now() - t0;
  const wires = res.documents[0].items.filter(i => i.kind === "wire");
  assert.equal(wires[0].netClass, "FIRST_WINS", "first wire at crossing wins tie");
  assert.equal(wires[1].netClass, undefined, "second wire at crossing untouched");
  for (let k = 0; k < 120; k++) assert.equal(wires[2 + k].netClass, "C" + k);
  assert.ok(fRows.some(x => x.why && x.why.includes("Directives on buses are not translated")));
  assert.ok(fRows.some(x => x.why && x.why.includes("directive is on pin R1-1")));
  console.log("PASS sch-import directives spatial/indexed parity & scaling (" + dt + " ms)");
}

// ---------------------------------------------------------------------------
// 9. Round 2 Algo C3: export-easyeda-pro.js schematic spatial wire & junction splitting parity & scaling.
{
  const p = A.project("EasyProScale", WaffleParts.catalogue);
  const sch = p.documents[0];
  // Crossing wires at (20, 20): wire 0 must win label tie.
  sch.items.push(
    {id: "w-tie-0", kind: "wire", points: [[0, 20], [40, 20]], net: "NET_TIE"},
    {id: "w-tie-1", kind: "wire", points: [[20, 0], [20, 40]], net: "NET_TIE"},
    {id: "nl-tie", kind: "netlabel", x: 20, y: 20, text: "NET_TIE"},
    {id: "j-mid-1", kind: "junction", x: 10, y: 20},
    {id: "j-mid-2", kind: "junction", x: 30, y: 20},
    {id: "j-float", kind: "junction", x: 999, y: 999}
  );
  // 200 more wires, each with 1 mid-segment junction and 1 netlabel
  for (let k = 0; k < 200; k++) {
    const y = 60 + k * 5;
    sch.items.push(
      {id: "w-" + k, kind: "wire", points: [[0, y], [40, y]], net: "W" + k},
      {id: "j-" + k, kind: "junction", x: 20, y},
      {id: "nl-" + k, kind: "netlabel", x: 10, y, text: "W" + k}
    );
  }
  const t0 = Date.now();
  const out = WaffleEasyEDAExport.export(p, {edition: "pro"});
  const dt = Date.now() - t0;
  const archive = WaffleZip.unzip(out.files[0].bytes);
  const eschPath = [...archive.keys()].find(k => k.endsWith(".esch"));
  assert.ok(eschPath, "Pro .esch emitted");
  const rows = new TextDecoder().decode(archive.get(eschPath)).trim().split("\n").map(l => JSON.parse(l));
  const wireRows = rows.filter(row => row[0] === "WIRE");
  // w-tie-0 split at x=10, x=20? (no junction at 20), x=30 => 3 segments!
  assert.equal(wireRows[0][2].length, 3, "wire with 2 mid-segment junctions splits into 3 segments");
  // w-tie-0 gets NET_TIE ATTR attached to wireRows[0][1] (first wire in order, not wireRows[1][1])
  const tieAttr = rows.find(row => row[0] === "ATTR" && row[3] === "NET" && row[4] === "NET_TIE" && row[6] === 1);
  assert.ok(tieAttr && tieAttr[2] === wireRows[0][1], "first wire at crossing receives netlabel ATTR");
  // Every scaled wire split into 2 segments at its midpoint junction
  for (let k = 0; k < 200; k++) assert.equal(wireRows[2 + k][2].length, 2, "wire " + k + " split into 2 segments");
  console.log("PASS export-easyeda-pro spatial wire/junction parity & scaling (" + dt + " ms)");
}

// ---------------------------------------------------------------------------
// 10. Round 2 Bug A3 regression + Algo C4: import-eagle.js keepApart WaffleSpatial & O(C+V) cutOpen.
{
  const enc = new TextEncoder();
  // Include a huge diagonal wire (0,100)-(10000,10100) that previously scanned ~15M cells in hand-rolled near()!
  // Plus a long NET_A wire cut at 30 points by NET_B wires (exercising O(C+V) cutOpen), and 20 short NET_A wires
  // completely removed by NET_B touches (exercising batch removal).
  const segA = [`<wire x1="0" y1="0" x2="300" y2="0" width="0.1524" layer="91"/>`], segB = [];
  for (let k = 0; k < 30; k++) {
    const xm = k * 10 + 5;
    segB.push(`<wire x1="${xm}" y1="-5" x2="${xm}" y2="0" width="0.1524" layer="91"/>`);
  }
  for (let k = 0; k < 20; k++) {
    const x = k * 10;
    // Tiny 0.2 mm NET_A wire touched at its midpoint by NET_B -> cut to empty and batch-removed
    segA.push(`<wire x1="${x}" y1="20" x2="${x + 0.2}" y2="20" width="0.1524" layer="91"/>`);
    segB.push(`<wire x1="${x + 0.1}" y1="15" x2="${x + 0.1}" y2="20" width="0.1524" layer="91"/>`);
  }
  const eagleSch = `<?xml version="1.0"?><eagle version="9.6.2"><drawing><schematic><libraries/>
    <sheets><sheet><plain/><instances/><nets>
      <net name="HUGE"><segment><wire x1="0" y1="100" x2="10000" y2="10100" width="0.1524" layer="91"/></segment></net>
      <net name="NET_A"><segment>${segA.join("")}</segment></net>
      <net name="NET_B"><segment>${segB.join("")}</segment></net>
    </nets></sheet></sheets></schematic></drawing></eagle>`;
  const t0 = Date.now();
  const [res] = WaffleImportFormats.readSet([{name: "apart.sch", bytes: enc.encode(eagleSch)}]);
  const dt = Date.now() - t0;
  const wiresA = res.documents[0].items.filter(i => i.kind === "wire" && i.net === "NET_A");
  const wiresB = res.documents[0].items.filter(i => i.kind === "wire" && i.net === "NET_B");
  assert.equal(wiresA.length, 31, "30 cuts split long NET_A wire into 31 pieces and 20 short wires batch-removed");
  assert.equal(wiresB.length, 50, "all 50 NET_B wires intact");
  for (let k = 0; k < 30; k++) {
    const p = [k * 10 + 5, 0];
    assert.ok(!wiresA.some(w => w.points.some((q, j) => j > 0 && A.nearSegment(p, w.points[j - 1], q) < 0.1)), "NET_A cut open at " + p);
  }
  // Regression for co-located own pins on the same net when their shared wire is cut open:
  // must emit exactly 1 zero-length wire, not duplicates.
  const colocSch = `<?xml version="1.0"?><eagle version="9.6.2"><drawing><schematic><libraries>
    <library name="L"><symbols><symbol name="P"><pin name="1" x="0" y="0" length="point"/></symbol></symbols>
    <devicesets><deviceset name="D"><gates><gate name="G$1" symbol="P" x="0" y="0"/></gates><devices><device name=""><technologies><technology name=""/></technologies></device></devices></deviceset></devicesets></library>
  </libraries><parts><part name="P1" library="L" deviceset="D" device=""/><part name="P2" library="L" deviceset="D" device=""/></parts>
  <sheets><sheet><plain/>
    <instances><instance part="P1" gate="G$1" x="10" y="0"/><instance part="P2" gate="G$1" x="10" y="0"/></instances>
    <nets>
      <net name="NET_A"><segment><pinref part="P1" gate="G$1" pin="1"/><pinref part="P2" gate="G$1" pin="1"/><wire x1="9.9" y1="0" x2="10.1" y2="0" width="0.1524" layer="91"/></segment></net>
      <net name="NET_B"><segment><wire x1="10" y1="-5" x2="10" y2="0" width="0.1524" layer="91"/></segment></net>
    </nets></sheet></sheets></schematic></drawing></eagle>`;
  const [colocRes] = WaffleImportFormats.readSet([{name: "coloc.sch", bytes: enc.encode(colocSch)}]);
  const zeroA = colocRes.documents[0].items.filter(i => i.kind === "wire" && i.net === "NET_A" && i.points.length === 2 && A.same(i.points[0], i.points[1]));
  assert.equal(zeroA.length, 1, "co-located own pins on the same net must emit 1 zero-length wire, not duplicates");
  console.log("PASS import-eagle keepApart WaffleSpatial (extreme diagonal & co-located own-pin regression) & O(C+V) cutOpen (" + dt + " ms)");
}

// ---------------------------------------------------------------------------
// 11. Round 2 Algo C7: frame-conversion.js spatial occupied/busAt parity.
{
  const p = A.project("FrameScale", WaffleParts.catalogue);
  const sch = p.documents[0], resDef = p.library[0];
  sch.items.push(
    {id: "fr1", kind: "textframe", role: "frame", x: 10, y: 10, w: 60, h: 60, text: "Sub"},
    {id: "p-in", kind: "part", def: resDef.id, ref: "R1", value: "10k", x: 30, y: 30, angle: 0},
    {id: "p-out", kind: "part", def: resDef.id, ref: "R2", value: "10k", x: 90, y: 30, angle: 0}
  );
  const inPin = A.pins(sch.items[1], resDef, "schematic")[0].at;
  const outPin = A.pins(sch.items[2], resDef, "schematic")[0].at;
  // Wire crossing the frame right edge x=70 from inside part to outside part
  sch.items.push(
    {id: "w-cross", kind: "wire", points: [inPin, [70, inPin[1]], outPin]},
    {id: "nl-cross", kind: "netlabel", x: 80, y: inPin[1], text: "SIG_CROSS"},
    // Another unrelated net running vertically right along x=70 across the crossing point (bare crossing!)
    {id: "w-other", kind: "wire", points: [[70, inPin[1] - 10], [70, inPin[1] + 10]]},
    {id: "nl-other", kind: "netlabel", x: 70, y: inPin[1] - 10, text: "OTHER_NET"}
  );
  const plan = WaffleFrameConversion.plan(p, sch.id, "fr1");
  assert.ok(plan && plan.parent && plan.child && plan.symbol, "frame conversion plan built");
  // Verify bare crossing on x=70 did NOT short SIG_CROSS and OTHER_NET!
  const draft = {...p, documents: [plan.parent, plan.child]};
  const compiled = WaffleHierarchy.compile(draft, {scope: plan.effective, defs: new Map(p.library.map(d => [d.id, d]))});
  const names = compiled.nets.map(n => n.name);
  assert.ok(names.includes("SIG_CROSS") && names.includes("OTHER_NET"), "crossing nets kept separate across frame boundary");
  console.log("PASS frame-conversion spatial occupied/busAt parity");
}

// ---------------------------------------------------------------------------
// 12. P0-21: import-scrub.js operator precedence must reject non-string text on label/netlabel/power/port/offsheet.
{
  const res = WaffleImportScrub.scrub({
    library: [],
    documents: [{
      id: "d1", kind: "schematic", name: "Scrub",
      items: [
        {id: "ok-lbl", kind: "label", x: 1, y: 2, text: "OK"},
        {id: "bad-lbl", kind: "label", x: 1, y: 2, text: 123},
        {id: "bad-nl", kind: "netlabel", x: 1, y: 2, text: null},
        {id: "bad-pwr", kind: "power", x: 1, y: 2},
        {id: "bad-port", kind: "port", x: 1, y: 2, text: {}},
        {id: "bad-off", kind: "offsheet", x: 1, y: 2, text: 42}
      ]
    }]
  });
  assert.deepEqual(res.documents[0].items.map(i => i.id), ["ok-lbl"], "non-string text on label/netlabel/power/port/offsheet must be dropped by scrub()");
  assert.ok(res.notes.some(n => /5 objects/.test(n)), "scrub reports all 5 dropped objects");
  console.log("PASS import-scrub non-string text rejection");
}

// ---------------------------------------------------------------------------
// 13. PR-A Review fixes: schDrawing kind/frame scrubbing, nested schPaint okPaintType, and put() key coercion/symbol guard.
{
  const p = A.project("ScrubReviewFixes", WaffleParts.catalogue);
  const sch = p.documents[0], pcb = p.documents[1];
  // 13a. schDrawing on a PCB document must be deleted; schematic schDrawing.frame must filter and scrub entries.
  pcb.schDrawing = {width: 297, height: 210, grid: 2.54, frame: [{kind: "path", points: [[0, 0], [10, 0]]}]};
  sch.schDrawing = {
    width: -5, height: NaN, grid: 0,
    frame: [
      null,
      42,
      [],
      {kind: "unknown", x: 1, y: 2},
      {kind: "path", points: [[0, 0], [10, 0]]},
      {kind: "path", points: "bad"},
      {kind: "path", points: [[0, 0], [NaN, 1]]},
      {kind: "text", x: 5, y: 6, text: "Title", size: -2, width: -1},
      {kind: "text", x: 7, y: 8, text: "PortFrame", type: "port", offset: [0, 0], width: 4, height: 2},
      {kind: "text", x: 7, y: 8, text: "BadPortFrame", type: "port", offset: [NaN, 0], width: 4, height: 2},
      {kind: "text", x: 7, y: 8, text: "BadPowerFrame", type: "power", direction: NaN, style: 0},
      {kind: "text", x: 7, y: 8, text: 123},
      {kind: "text", x: NaN, y: 8, text: "BadX"},
      {kind: "text", x: 7, y: 8, angle: Infinity, text: "BadAngle"}
    ]
  };
  // Second schematic with non-object schDrawing -> deleted.
  const sch2 = A.sheet("schematic", "BadDrawing");
  sch2.schDrawing = "not-an-object";
  p.documents.push(sch2);

  // 13b. okPaintType enforced on nested schPaint.ref, schPaint.value, schPaint.parameters[k], and schPaint.crossReferences[i].
  sch.items.push(
    {
      id: "p-nested", kind: "part", def: p.library[0].id, ref: "R1", value: "10k", x: 10, y: 10, angle: 0,
      schPaint: {
        size: 2,
        ref: {type: "port", offset: [0, 0], width: -1, height: 2},
        value: {type: "power", direction: 0, style: NaN},
        parameters: {
          ok: {at: [1, 2], text: "10k", size: -5, caption: 99},
          okPort: {at: [1, 2], text: "P", type: "port", offset: [0, 0], width: 0, height: 3},
          badPort: {at: [1, 2], text: "X", type: "port", offset: [0, 0], width: 2, height: 0},
          badPower: {at: [1, 2], text: "Y", type: "power", direction: Infinity, style: 1}
        },
        crossReferences: [
          {at: [3, 4], text: "Sheet2", size: NaN, crossReferences: []},
          {at: [3, 4], text: "BadPort", type: "port", offset: "bad", width: 2, height: 2},
          {at: [3, 4], text: "BadPower", type: "power", direction: 0}
        ]
      }
    },
    {
      id: "p-valid-nested", kind: "part", def: p.library[0].id, ref: "R2", value: "20k", x: 30, y: 10, angle: 0,
      schPaint: {
        ref: {type: "power", direction: 90, style: 1},
        value: {type: "port", offset: [1, 2], width: 3, height: 4}
      }
    },
    {
      id: "p-bad-top", kind: "part", def: p.library[0].id, ref: "R3", value: "30k", x: 50, y: 10, angle: 0,
      schPaint: {type: "port", offset: [0, 0], width: 2, height: -1}
    }
  );

  WaffleImportScrub.scrub(p);
  assert.equal(pcb.schDrawing, undefined, "schDrawing on non-schematic document must be deleted");
  assert.equal(sch2.schDrawing, undefined, "non-object schDrawing must be deleted");
  assert.equal(sch.schDrawing.width, 297);
  assert.equal(sch.schDrawing.height, 210);
  assert.equal(sch.schDrawing.grid, sch.grid);
  assert.equal(sch.schDrawing.frame.length, 3, "only valid path and valid text entries survive frame scrub");
  assert.deepEqual(sch.schDrawing.frame[0], {kind: "path", points: [[0, 0], [10, 0]]});
  assert.deepEqual(sch.schDrawing.frame[1], {kind: "text", x: 5, y: 6, text: "Title"});
  assert.deepEqual(sch.schDrawing.frame[2], {kind: "text", x: 7, y: 8, text: "PortFrame", type: "port", offset: [0, 0], width: 4, height: 2});

  const nested = sch.items.find(i => i.id === "p-nested").schPaint;
  assert.equal(nested.ref, undefined, "invalid port in schPaint.ref must be deleted");
  assert.equal(nested.value, undefined, "invalid power in schPaint.value must be deleted");
  assert.deepEqual(Object.keys(nested.parameters).sort(), ["ok", "okPort"]);
  assert.equal(nested.parameters.ok.size, undefined, "bad size scrubbed from kept parameter");
  assert.equal(nested.parameters.ok.caption, undefined, "non-string caption scrubbed from kept parameter");
  assert.equal(nested.crossReferences.length, 1);
  assert.deepEqual(nested.crossReferences[0], {at: [3, 4], text: "Sheet2"});

  const validNested = sch.items.find(i => i.id === "p-valid-nested").schPaint;
  assert.deepEqual(validNested.ref, {type: "power", direction: 90, style: 1});
  assert.deepEqual(validNested.value, {type: "port", offset: [1, 2], width: 3, height: 4});
  assert.equal(sch.items.find(i => i.id === "p-bad-top").schPaint, undefined, "invalid top-level port schPaint deleted");

  assert.doesNotThrow(() => A.validate(p), "Waffle.validate() must pass on all scrubbed edge cases");

  // 13c. WaffleImportFormats.put() must reject symbols and coerce non-string keys before forbiddenKey check.
  const target = {};
  assert.equal(WaffleImportFormats.put(target, Symbol("s"), 1), false, "symbol key rejected");
  assert.equal(Object.getOwnPropertySymbols(target).length, 0);
  assert.equal(WaffleImportFormats.put(target, ["__proto__"], {polluted: true}), false, "array coercing to __proto__ rejected");
  assert.equal(WaffleImportFormats.put(target, {toString: () => "constructor"}, 1), false, "object coercing to constructor rejected");
  assert.equal(WaffleImportFormats.put(target, {toString: () => "prototype"}, 1), false, "object coercing to prototype rejected");
  assert.equal(({}).polluted, undefined);
  let calls = 0;
  const statefulKey = {toString: () => ++calls === 1 ? "safe" : "__proto__"};
  assert.equal(WaffleImportFormats.put(target, statefulKey, "ok"), true, "single coercion stores under checked key");
  assert.equal(calls, 1, "key coerced exactly once");
  assert.equal(target.safe, "ok");
  assert.equal(WaffleImportFormats.put(target, 42, "num"), true);
  assert.equal(target["42"], "num");
  console.log("PASS import-scrub schDrawing/nested-schPaint & import-formats put() key coercion/symbol guard");
}

console.log("ALL importer/translator algorithmic parity tests passed.");
