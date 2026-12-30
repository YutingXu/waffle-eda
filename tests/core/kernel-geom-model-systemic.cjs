"use strict";
// Systemic regression tests for kernel geometry, model mirror, and keepout closure:
// 1. holeOnly:true mounting holes with w > drill classify as NPTH (while preserving plated bare barrels)
// 2. Regular octagon pad chamfer (1 - 1/sqrt(2))*min across profile, holeTakes, expansion, and Gerber output
// 3. Curve point budget separates straight-line throughput from curve subdivision (large copper pours in STEP)
// 4. Component flip swaps paired technical mechanical layers (Fab/CrtYd/Adhes) and labels on KiCad/non-Altium parts
// 5. Closed unfilled keepout polygons include the closing edge in keepoutOutlines and KiCad export
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of [
  "geometry", "polygon-overlay", "kernel-host", "packed-board", "layers", "model", "board-edit",
  "resolved-land", "resolved-geometry-curves", "board-shape-core", "board-shape", "board-shape-sources",
  "spatial", "land-contours", "mask-openings", "copper", "pcb-pours", "net-ties", "signals",
  "stackup", "viastack", "rooms", "rigid-flex", "pcb-appearance", "pcb-text-rich", "pcb-text",
  "pcb-draw", "geometry-material", "resolved-geometry", "part-body", "step-export",
  "sexpr", "kicad-records", "kicad-copper", "kicad-footprint", "import-kicad", "kicad-export",
  "import-formats", "import-eagle", "fab-outputs"
]) require(appFile(name + ".js"));

const A = Waffle, L = WaffleResolvedLand, C = WaffleGeometryCurves, LC = WaffleLandContours;
const near = (a, b, tol = 1e-6, msg = "") => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);
const polyArea = pts => Math.abs(pts.reduce((s, p, i) => { const q = pts[(i + 1) % pts.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0) / 2);

// 1. holeOnly:true NPTH classification in WaffleResolvedLand.padPlated & Excellon output
{
  const mhFree = {id: "mh1", kind: "pad", layer: "Multi", x: 10, y: 10, w: 5, h: 5, drill: 3.2, shape: "round", holeOnly: true};
  const mhPartPad = {number: "", x: 0, y: 0, w: 4, h: 4, drill: 2.5, shape: "round", holeOnly: true, layer: "Multi"};
  const mhPlated = {id: "mh2", kind: "pad", layer: "Multi", x: 20, y: 10, w: 3.2, h: 3.2, drill: 3.2, shape: "round", holeOnly: true, plated: true};
  const bareBarrel = {id: "bb1", kind: "pad", layer: "Multi", x: 30, y: 10, w: 0.8, h: 0.8, drill: 0.8, shape: "round", holeOnly: true, number: "1", net: "GND"};

  assert.equal(L.padPlated(mhFree, null), false, "free holeOnly pad with w > drill and no plated/number/net is NPTH");
  assert.equal(L.padPlated(mhPartPad, {layer: "Top", pinNets: {}}), false, "footprint holeOnly mounting hole with w > drill is NPTH");
  assert.equal(L.padPlated(mhPlated, null), true, "explicit plated:true holeOnly pad remains PTH");
  assert.equal(L.padPlated(bareBarrel, null), true, "numbered net-bearing bare-barrel holeOnly pad remains PTH");

  const proj = A.project("NPTHHoleOnly", []);
  const doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [40, 0], [40, 20], [0, 20]];
  proj.library.push({
    id: "mh-def", name: "MH", category: "Test", prefix: "H", value: "",
    symbol: {pins: [], shapes: []}, footprint: {name: "MH", pads: [mhPartPad], shapes: []}
  });
  doc.items = [
    mhFree,
    {id: "h1", kind: "part", def: "mh-def", ref: "H1", value: "", x: 15, y: 10, angle: 0, pinNets: {}}
  ];
  const fab = WaffleFabOutputs.build(proj, doc, {date: new Date(2026, 0, 1)});
  const npth = fab.files.find(f => f.name.endsWith("-NonPlated.TXT"));
  const pth = fab.files.find(f => f.name.endsWith("-Plated.TXT"));
  assert.ok(npth, "NonPlated.TXT drill file is generated");
  assert.equal(pth, undefined, "no Plated.TXT drill file when all holes are holeOnly NPTH");
  assert.match(npth.content, /C3\.200\b/, "3.2 mm holeOnly mounting hole is in NonPlated.TXT");
  assert.match(npth.content, /C2\.500\b/, "2.5 mm footprint holeOnly mounting hole is in NonPlated.TXT");
  console.log("PASS 1: holeOnly NPTH classification and Excellon output");
}

// 2. Regular octagon pad chamfer (1 - 1/sqrt(2)) * min across profile, holeTakes, expansion, and Eagle -> Gerber
{
  const w = 2.54, wantT = w * (1 - Math.SQRT1_2), wantSide = w * (Math.SQRT2 - 1), wantArea = 2 * (Math.SQRT2 - 1) * w * w;
  const prof = L.profile("octagon", w, w, 0);
  near(prof.t, wantT, 1e-12, "regular octagon chamfer t");
  const poly = L.padPolygon(prof);
  assert.equal(poly.length, 8);
  for (let i = 0; i < 8; i++) {
    const a = poly[i], b = poly[(i + 1) % 8];
    near(Math.hypot(b[0] - a[0], b[1] - a[1]), wantSide, 1e-12, "equal octagon side " + i);
  }
  near(polyArea(poly), wantArea, 1e-12, "regular octagon area");

  const exp = LC.expand(prof, 0.1);
  near(exp.w, w + 0.2, 1e-12, "expanded width");
  near(exp.t, (w + 0.2) * (1 - Math.SQRT1_2), 1e-12, "expanded octagon stays regular");

  // Regular octagon circumdiameter is w / cos(22.5 deg) ~= 1.08239 * w (vs old 1.11803 * w).
  const circumD = w / Math.cos(Math.PI / 8);
  const octPad = {kind: "pad", layer: "Multi", x: 0, y: 0, w, h: w, shape: "octagon", number: "1", plated: true};
  assert.equal(L.taken({...octPad, drill: circumD + 0.002}, {...octPad, drill: circumD + 0.002}), true, "drill past regular octagon circumdiameter takes land");
  assert.equal(L.taken({...octPad, drill: circumD - 0.002}, {...octPad, drill: circumD - 0.002}), false, "drill inside regular octagon circumdiameter leaves corners");

  // End-to-end synthetic Eagle .brd import -> Gerber GTL aperture macro polygon check
  const brd = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE eagle SYSTEM "eagle.dtd">
<eagle version="9.6.2"><drawing><board>
<plain><wire x1="0" y1="0" x2="20" y2="0" width="0.1" layer="20"/><wire x1="20" y1="0" x2="20" y2="20" width="0.1" layer="20"/>
<wire x1="20" y1="20" x2="0" y2="20" width="0.1" layer="20"/><wire x1="0" y1="20" x2="0" y2="0" width="0.1" layer="20"/></plain>
<libraries><library name="L"><packages><package name="OCT1"><pad name="1" x="0" y="0" drill="1.0" diameter="2.54" shape="octagon"/></package></packages></library></libraries>
<elements><element name="J1" library="L" package="OCT1" value="J" x="10" y="10"/></elements>
<signals><signal name="S1"><contactref element="J1" pad="1"/></signal></signals>
</board></drawing></eagle>`;
  const imp = WaffleEagleImport.read("oct.brd", brd, {});
  const proj = A.project("OctEagle", imp.library);
  proj.documents = imp.documents;
  const gtl = WaffleFabOutputs.build(proj, imp.documents[0], {date: new Date(2026, 0, 1)}).files.find(f => f.name.endsWith(".GTL")).content;
  const macro = /4,1,8,([-\d.,]+),0\*/.exec(gtl);
  assert.ok(macro, "Gerber GTL emits an 8-vertex octagon aperture macro");
  const nums = macro[1].split(",").map(Number);
  const gPts = [];
  for (let i = 0; i < 16; i += 2) gPts.push([nums[i], nums[i + 1]]);
  near(polyArea(gPts), wantArea, 1e-3, "Gerber GTL octagon area matches regular octagon");
  console.log("PASS 2: regular octagon pad chamfer across kernel, expansion, holeTakes, and Gerber GTL");
}

// 3. Curve point budget separates straight-line vertex throughput from curve subdivision (STEP copper pour)
{
  // 20,500-vertex serrated straight-line ring (exceeds MAX_POINTS=20001 for curved points, but has 0 arcs)
  const N = 10250, pts = [];
  for (let i = 0; i < N; i++) {
    const x0 = 2 + (i / N) * 16, x1 = 2 + ((i + 0.5) / N) * 16;
    pts.push([+x0.toFixed(6), 2], [+x1.toFixed(6), 2.2]);
  }
  pts.push([18, 18], [2, 18]);
  assert.ok(pts.length > 20001, "test ring has > 20,001 vertices");
  const edges = pts.map((p, i) => ({kind: "line", a: p, b: pts[(i + 1) % pts.length]}));
  const projected = C.project(edges, 0.001, {closed: true});
  assert.equal(projected.length, pts.length + 1, "line-only contour > 20,001 vertices projects without hitting curve budget");

  // Mixed contour: > 20,001 straight vertices plus a small arc still succeeds
  const mixStart = pts.at(-1), mixEnd = [2, 16];
  const mixEdges = [
    ...pts.slice(0, -1).map((p, i) => ({kind: "line", a: p, b: pts[i + 1]})),
    {kind: "line", a: mixStart, b: mixEnd},
    {kind: "arc", center: [4, 16], radius: 2, start: 180, sweep: -90},
    {kind: "line", a: [4, 14], b: pts[0]}
  ];
  assert.ok(C.project(mixEdges, 0.01).length > 20001, "mixed large straight ring + small arc projects cleanly");

  // Pure curve subdivision over MAX_POINTS still throws RangeError
  assert.throws(
    () => C.project([{kind: "arc", center: [0, 0], radius: 1e7, start: 0, sweep: 90}], 0.001),
    /Curve point budget exceeded/,
    "huge curve subdivision still enforces curve point budget"
  );

  // Real STEP export consumer: large straight-vertex copper pour with a drill hole (forces material slice -> project)
  const proj = A.project("LargePourSTEP", []);
  const doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  doc.items = [
    {id: "p1", kind: "polygon", name: "BigPour", layer: "Top", net: "GND", points: [[2, 2], [18, 2], [18, 18], [2, 18]]},
    {id: "v1", kind: "via", layer: "Multi", net: "SIG", x: 10, y: 10, diameter: 0.8, drill: 0.4}
  ];
  doc.pcbDrawing = {pours: [WafflePCBPours.region([pts], "Top", "GND", {polygon: "p1"})]};
  WafflePCBPours.storeSignature(doc, new Map(), proj);
  const step = WaffleSTEP.model(proj, doc, {copper: true, components: false});
  const topCu = step.layers.find(l => l.key === "Top");
  assert.ok(topCu && topCu.prisms.length > 0, "Top copper layer retains the >20,001-vertex pour solid");
  assert.ok(
    !(step.layerWarnings || []).some(w => /Curve point budget exceeded/.test(w)),
    "STEP export reports no curve point budget warning: " + JSON.stringify(step.layerWarnings)
  );
  console.log("PASS 3: curve point budget separates line throughput from curve subdivision in STEP export");
}

// 4. Component flip swaps paired technical mechanical layers (F.CrtYd/F.Fab/F.Adhes) & labels on KiCad parts
{
  const kicadSrc = `(kicad_pcb (version 20221018) (generator pcbnew)
  (general (thickness 1.6))
  (layers
    (0 "F.Cu" signal) (31 "B.Cu" signal)
    (32 "B.Adhes" user) (33 "F.Adhes" user)
    (34 "B.Paste" user) (35 "F.Paste" user)
    (36 "B.SilkS" user) (37 "F.SilkS" user)
    (38 "B.Mask" user) (39 "F.Mask" user)
    (44 "Edge.Cuts" user)
    (46 "B.CrtYd" user) (47 "F.CrtYd" user)
    (48 "B.Fab" user) (49 "F.Fab" user)
  )
  (net 0 "") (net 1 "SIG")
  (gr_rect (start 0 0) (end 30 20) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
  (footprint "Pkg:R0603" (layer "F.Cu") (at 15 10)
    (fp_text reference "R1" (at 0 -2) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
    (fp_text value "10k" (at 0 2) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
    (fp_text user "FABTXT" (at 0 0) (layer "F.Fab") (effects (font (size 0.8 0.8) (thickness 0.1))))
    (fp_line (start -1 -0.5) (end 1 -0.5) (stroke (width 0.1) (type solid)) (layer "F.Fab"))
    (fp_line (start -1.5 -1) (end 1.5 -1) (stroke (width 0.05) (type solid)) (layer "F.CrtYd"))
    (fp_line (start -0.5 0) (end 0.5 0) (stroke (width 0.1) (type solid)) (layer "F.Adhes"))
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (net 1 "SIG"))
    (pad "2" smd rect (at 0.8 0) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask"))
  )
)`;
  const imp = WaffleKiCadImport.readBoard("flip-test.kicad_pcb", kicadSrc);
  const proj = A.project("KiCadFlip", imp.library);
  proj.documents = imp.documents;
  const board = proj.documents[0];
  const part = board.items.find(i => i.kind === "part" && i.ref === "R1");
  assert.ok(part, "imported R1 component");

  // Flip Top -> Bottom
  WaffleBoardEdit.flip(board, proj, [part.id]);
  assert.equal(part.layer, "Bottom");
  const botDef = proj.library.find(d => d.id === part.def);
  const botShapeLayers = botDef.footprint.shapes.map(s => s.layer).filter(Boolean);
  assert.ok(botShapeLayers.includes("Mechanical 16"), "courtyard flipped from Mechanical 15 to Mechanical 16");
  assert.ok(botShapeLayers.includes("Mechanical 18"), "adhesive flipped from Mechanical 17 to Mechanical 18");
  assert.ok(botShapeLayers.includes("Mechanical 14"), "fab text flipped from Mechanical 13 to Mechanical 14");
  assert.ok(!botShapeLayers.some(l => /^Mechanical (13|15|17)$/.test(l)), "no front-side mechanical layers remain: " + botShapeLayers.join(","));

  const allBotLabels = [...(part.boardLabels || []), ...(part.hiddenBoardLabels || [])];
  assert.equal(allBotLabels.find(l => l.field === "ref")?.layer, "Bottom silk", "ref label flipped to Bottom silk");
  assert.equal(allBotLabels.find(l => l.field === "value")?.layer, "Mechanical 14", "value label flipped to Mechanical 14 (B.Fab)");

  // Export to KiCad and inspect the B.Cu footprint block
  const exported = WaffleKiCad.exportBoard(proj, board).content;
  const fpMatch = /\(footprint\s+"[^"]+"\s+\(layer\s+"B\.Cu"\)[\s\S]*?\n\)/.exec(exported);
  assert.ok(fpMatch, "exported KiCad contains B.Cu footprint");
  const fpText = fpMatch[0];
  assert.ok(fpText.includes('(layer "B.CrtYd")'), "exported B.Cu footprint courtyard is on B.CrtYd");
  assert.ok(fpText.includes('(layer "B.Fab")'), "exported B.Cu footprint fab outline and text are on B.Fab");
  assert.ok(fpText.includes('(layer "B.Adhes")'), "exported B.Cu footprint adhesive is on B.Adhes");
  assert.ok(fpText.includes('(layer "B.SilkS")'), "exported B.Cu footprint ref is on B.SilkS");
  assert.ok(!/\(layer\s+"F\.(CrtYd|Fab|Adhes|SilkS)"\)/.test(fpText), "no F.CrtYd/F.Fab/F.Adhes/F.SilkS left on flipped B.Cu footprint:\n" + fpText);

  // Flip back Bottom -> Top
  WaffleBoardEdit.flip(board, proj, [part.id]);
  assert.equal(part.layer, undefined, "flipped back to Top");
  const topAgain = WaffleKiCad.exportBoard(proj, board).content;
  assert.ok(topAgain.includes('(layer "F.CrtYd")') && topAgain.includes('(layer "F.Fab")') && topAgain.includes('(layer "F.Adhes")'), "round-trip flip restores front layers");

  // Altium PCB footprints (category "PCB footprints" + components6/data#0) preserve unpaired Mechanical 13/15
  const altDef = {
    id: "alt-def", name: "ALT", category: "PCB footprints", prefix: "U", value: "",
    footprint: {name: "ALT", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top"}], shapes: [{kind: "path", layer: "Mechanical 15", points: [[0, 0], [1, 0]], width: 0.1}]}
  };
  const altMir = A.pcbMirror.mirrored(altDef, 0);
  assert.equal(altMir.footprint.shapes[0].layer, "Mechanical 15", "Altium footprint keeps unpaired Mechanical 15");
  const altPart = {kind: "part", sourceRecord: "components6/data#0", boardLabels: [{field: "value", at: [1, 0], angle: 0, size: 1, layer: "Mechanical 13", mirrored: false}]};
  A.pcbMirror.partText(altPart, 0);
  assert.equal(altPart.boardLabels[0].layer, "Mechanical 13", "Altium binary component label keeps unpaired Mechanical 13");
  console.log("PASS 4: KiCad component flip swaps Fab/CrtYd/Adhes graphics and labels while preserving Altium semantics");
}

// 5. Closed unfilled keepout polygons include closing edge in keepoutOutlines and KiCad export
{
  const pts = [[2, 2], [8, 2], [8, 7], [2, 7]];
  const closedKo = {id: "ko1", kind: "graphic", layer: "Top", keepout: true, keepoutRestrictions: 6, points: pts, closed: true, width: 0.1};
  const bands = WafflePCBDraw.keepoutOutlines(closedKo);
  assert.equal(bands.length, 4, "4-vertex closed unfilled keepout produces 4 edge bands");
  const coversClosingMid = bands.some(ring => WaffleGeometry.inRing([2, 4.5], ring));
  assert.ok(coversClosingMid, "closing edge (2,7)->(2,2) is covered by a keepout band");

  // Already-closed vertex list (first vertex repeated at end) does not duplicate the closing band
  const repeatedKo = {...closedKo, points: [...pts, [2, 2]]};
  assert.equal(WafflePCBDraw.keepoutOutlines(repeatedKo).length, 4, "repeated closing vertex produces 4 bands without duplicate");

  // Open keepout still produces N-1 = 3 bands
  const openKo = {...closedKo, closed: false};
  assert.equal(WafflePCBDraw.keepoutOutlines(openKo).length, 3, "open 4-vertex keepout produces 3 bands");

  // KiCad export emits 4 keepout rule-area zones covering the closing edge
  const proj = A.project("KeepoutClosure", []);
  const doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [12, 0], [12, 10], [0, 10]];
  doc.items = [closedKo];
  const kicadOut = WaffleKiCad.exportBoard(proj, doc).content;
  const parsed = WaffleSexpr.parse(kicadOut);
  const zones = parsed.filter(n => Array.isArray(n) && n[0] === "zone" && n.some(c => Array.isArray(c) && c[0] === "keepout"));
  assert.equal(zones.length, 4, "KiCad export writes 4 keepout rule areas for closed 4-vertex unfilled keepout");
  const zonePolys = zones.map(z => {
    const poly = z.find(c => Array.isArray(c) && c[0] === "polygon");
    const ptsNode = poly.find(c => Array.isArray(c) && c[0] === "pts");
    return ptsNode.slice(1).filter(c => Array.isArray(c) && c[0] === "xy").map(c => [+c[1], +c[2]]);
  });
  assert.ok(zonePolys.some(ring => WaffleGeometry.inRing([2, 4.5], ring)), "exported KiCad rule areas cover closing edge (2,7)->(2,2)");
  console.log("PASS 5: closed unfilled keepout polygons cover closing edge in keepoutOutlines and KiCad export");
}

console.log("ALL KERNEL-GEOM-MODEL SYSTEMIC TESTS PASSED.");
