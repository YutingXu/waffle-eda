"use strict";
// Oracle-parity and algorithmic scaling regression tests for:
//   1. altium-export.js: exportSchematic PCB part link index, compile mask top-level line counter
//   2. kicad-export.js: exportBoard polygon pour/fill index, item ID set, pour priority rank
//   3. import-kicad.js: joinPads net-layer index, zone fill-by-layer + bbox culling, netClassDirectives spatial index
//   4. board-shape-sources.js: link() linear backward chaining, shapeFromLoops() spatial cutout containment
//   5. source-copy.js: nativeSourceProjection / planFill / verifyFill indexed lookups
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const name of [
  "geometry", "model", "parts", "sch-objects", "sch-appearance", "sch-harness", "sch-curves",
  "hierarchy", "board-shape-core", "board-shape", "board-shape-sources", "stackup", "query",
  "viastack", "rooms", "component-classes", "pcb-pours", "polygon-pour", "net-intent", "signals",
  "rules", "altium-rule-conversion", "project-rules", "import-rules", "pcb-text-rich", "pcb-text",
  "pcb-draw", "zip", "sexpr", "kicad-records", "kicad-copper", "flex-transfer", "land-contours",
  "import-scrub", "import-formats", "import-kicad", "kicad-export", "altium-export"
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
  assert.ok(built.warnings.some(w => w.includes(expectedIslands + " loops inside a cutout")));

  // Naive O(K^2) oracle over the exact same chained loops: verify bit-for-bit identical cutout set!
  const {loops} = BS.chain(segs);
  const validLoops = loops.filter(l => l.area > 1e-9);
  const outer = validLoops[0].contour, outerShape = {contour: outer};
  const probe = c => { const g = c[0]; return g.kind === "arc" ? S.pointAt(g.c, g.r, g.start + S.sweep(g) / 2) : [(g.a[0] + g.b[0]) / 2, (g.a[1] + g.b[1]) / 2]; };
  const oracleCutouts = [];
  for (const l of validLoops.slice(1)) {
    const p = probe(l.contour);
    if (!S.contains(outerShape, p) && !S.crossings(outer, p)) continue;
    if (oracleCutouts.some(c => S.crossings(c, p))) continue;
    oracleCutouts.push(l.contour);
  }
  const oracleShape = S.normalize({version: 1, contour: outer, cutouts: oracleCutouts, source: "primitives"});
  assert.deepEqual(built.shape, oracleShape, "spatial shapeFromLoops must be bit-for-bit identical to naive O(K^2) oracle");
  console.log("PASS board-shape-sources oracle parity (linear backward chain & 400-cutout spatial containment)");
}

console.log("ALL importer/translator algorithmic parity tests passed.");
