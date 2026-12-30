"use strict";
// Systemic regression suite for Format 2 codec, value conversion, quantization,
// board/region shape signature preservation, and MCP folder library saves.
const H = require("../support/format2-test.cjs");
const {assert, eq, deq, ok, load, utf8, fileText, applySplices} = H;
const {F, M, V, U} = H.loadFormat2(
  "shared/geometry-graphics/geometry", "board-shape-core", "board-shape", "board-shape-sources",
  "altium-ids", "altium-records", "pcb-pours", "pcb-import", "io", "pcb-appearance", "spatial",
  "stackup", "polygon-pour", "rigid-flex", "pcb-draw", "pcb-text", "rules", "zip",
  "fab-outputs", "altium-rule-conversion", "altium-export", "translator-precision", "proposal"
);
require("../../mcp/folder-save.js");
const {exactRows} = require("../support/exact-values.cjs");
const S = WaffleBoardShape, P = WaffleProposal, Save = WaffleMCPFolderSave;

function roundTripProject(project) {
  const saved = M.fromEditor(project);
  const files = new Map(saved.files.map(f => [f.path, F.serialize(f.file)]));
  return {saved, files, reopened: M.projectOfFiles(files, saved.manifestPath)};
}

// ---------------------------------------------------------------------------
// 1. Quantization & Format 2 save preserve regionShape.sig, boardShape.sig,
//    and cutoutRegions[i].sig across 0.05 um signature rounding boundaries,
//    including Altium ASCII import -> quantize -> export (with & without provenance).
// ---------------------------------------------------------------------------
{
  const U_TICK = 0.00000254;
  // 19.67 -> pick an Altium tick whose value crosses a 0.05 um (0.00005 mm) midpoint when rounded to 1 nm:
  // tick 5000197 = 12.70050038 mm -> Wait: 5000000 * 2.54e-6 = 12.7 mm.
  // 1968504 * 2.54e-6 = 5.00000016 mm. Let's pick exact tick near 10.00005 mm:
  // 3937027.5 -> tick 3937027 * 2.54e-6 = 10.00004858; tick 3937028 * 2.54e-6 = 10.00005112.
  // Even better: tick 19685236 * 2.54e-6 = 50.00049944 mm (Math.round(*1e4) = 500005)
  // Wait: find exact tick k where Math.round(k*U_TICK*1e4) !== Math.round(Math.round(k*U_TICK*1e6)/1e6 * 1e4):
  let boundaryTick = 0;
  for (let k = 1000; k < 50000; k++) {
    const raw = k * U_TICK, q = Math.round(raw * 1e6) / 1e6;
    if (Math.round(raw * 1e4) !== Math.round(q * 1e4)) { boundaryTick = k; break; }
  }
  assert.ok(boundaryTick > 0, "found an Altium tick that crosses a 0.05 um boundary on 1 nm quantization");
  const bx = boundaryTick * U_TICK;
  const ticks = mm => Math.round(mm / U_TICK);
  // Build an Altium ASCII PcbDoc with a copper Region containing 2 rectangular cutouts
  // and an outer vertex at the boundary tick.
  const asciiPcb = [
    "|RECORD=Board|VERSION=5.00|VX0=0mm|VY0=0mm|VX1=30mm|VY1=0mm|VX2=30mm|VY2=20mm|VX3=0mm|VY3=20mm",
    "|RECORD=Net|ID=0|NAME=GND",
    [
      "|RECORD=Region|LAYER=TOP|NET=0|KIND=0|ISSHAPEBASED=TRUE|SUBPOLYINDEX=-1",
      "MAINCONTOURVERTEXCOUNT=4",
      "MVX0=" + boundaryTick + "|MVY0=" + ticks(2),
      "MVX1=" + ticks(20) + "|MVY1=" + ticks(2),
      "MVX2=" + ticks(20) + "|MVY2=" + ticks(18),
      "MVX3=" + boundaryTick + "|MVY3=" + ticks(18),
      "HOLECOUNT=2",
      "HOLE0VERTEXCOUNT=4|H0VX0=" + ticks(4) + "|H0VY0=" + ticks(4) + "|H0VX1=" + ticks(8) + "|H0VY1=" + ticks(4) + "|H0VX2=" + ticks(8) + "|H0VY2=" + ticks(8) + "|H0VX3=" + ticks(4) + "|H0VY3=" + ticks(8),
      "HOLE1VERTEXCOUNT=4|H1VX0=" + ticks(12) + "|H1VY0=" + ticks(10) + "|H1VX1=" + ticks(16) + "|H1VY1=" + ticks(10) + "|H1VX2=" + ticks(16) + "|H1VY2=" + ticks(14) + "|H1VX3=" + ticks(12) + "|H1VY3=" + ticks(14),
    ].join("|"),
  ].join("\r\n") + "\r\n";

  const parsed = WafflePCB.read("RegionCutouts.PcbDoc", null, asciiPcb);
  const project = Waffle.project("RegionCutouts", parsed.library || []);
  project.documents = parsed.documents;
  const origRegion = parsed.documents[0].items.find(i => i.regionShape);
  ok(origRegion && S.regionOf(origRegion), "pre-quantize regionOf is non-null");
  eq(S.regionOf(origRegion).cutouts.length, 2);

  // Quantize to Format 2 1 nm grid (the exact path translator-adapters.js runs on import).
  const exactValues = M.quantize(project, WaffleAltiumRecords.TICK_GRID);
  const qDoc = project.documents[0];
  const qRegion = qDoc.items.find(i => i.regionShape);
  ok(S.regionOf(qRegion), "post-quantize regionOf stays non-null across 0.05 um boundary");
  eq(S.regionOf(qRegion).cutouts.length, 2);

  // Export to Altium ASCII without provenance AND with provenance precision restoration.
  const plainOut = WaffleAltiumExport.exportBoard(project, qDoc).content;
  assert.match(plainOut, /RECORD=Region[^\r\n]*HOLECOUNT=2/);
  const precScope = [{exactValues, files: [], precision: {version: 1, scopeId: "import", documents: [qDoc.id], rows: []}}];
  const prec = WaffleTranslatorPrecision.forExport(project, precScope, "altium");
  const precRegion = prec.item(qDoc, qRegion);
  ok(S.regionOf(precRegion), "precision-restored Altium export item still resolves regionOf");
  eq(S.regionOf(precRegion).cutouts.length, 2);

  // Also test boardShape.sig, boardShape.cutoutRegions[0].sig, library footprint shapes, and stale sig preservation.
  const outerPts = [[bx, 0], [30, 0], [30, 20], [bx, 20]];
  const holePts = [[5 + bx, 5], [15, 5], [15, 15], [5 + bx, 15]];
  const islandPts = [[8, 8], [12, 8], [12, 12], [8, 12]];
  const linesOf = pts => pts.map((a, i) => ({kind: "line", a, b: pts[(i + 1) % pts.length]}));
  const holeContour = S.orient(linesOf(holePts), false);
  const bsDoc = Waffle.sheet("pcb", "BoardSig");
  bsDoc.outline = outerPts;
  bsDoc.boardShape = {
    version: 1,
    contour: linesOf(outerPts),
    cutouts: [holeContour],
    cutoutRegions: {0: {version: 1, contour: holeContour, cutouts: [linesOf(islandPts)], sig: S.signature(S.flattenContour(holeContour))}},
    sig: S.signature(outerPts),
  };
  const fpShapePts = [[bx, 0], [4, 0], [4, 4], [bx, 4]];
  const fpRegion = {version: 1, contour: linesOf(fpShapePts), cutouts: [linesOf([[1, 1], [3, 1], [3, 3], [1, 3]])], sig: S.signature(fpShapePts)};
  const stalePts = [[bx, 0], [6, 0], [6, 6], [bx, 6]];
  bsDoc.items = [{
    id: "stale-reg", kind: "graphic", layer: "Top", fill: true, closed: true, width: 0, points: stalePts,
    regionShape: {version: 1, contour: linesOf([[0, 0], [1, 0], [1, 1], [0, 1]]), cutouts: [], sig: S.signature([[0, 0], [1, 0], [1, 1], [0, 1]])},
  }];
  const bsProj = Waffle.project("BoardSig", [{
    id: "def-sig", name: "DefSig",
    footprint: {name: "FP", pads: [], shapes: [{kind: "path", layer: "Top", fill: true, closed: true, width: 0, points: fpShapePts, regionShape: fpRegion}]},
    footprints: [{name: "AltFP", pads: [], shapes: [{kind: "path", layer: "Top", fill: true, closed: true, width: 0, points: fpShapePts, regionShape: {...fpRegion}}]}],
  }]);
  bsProj.documents = [bsDoc];

  // Test direct fromEditor -> reopen WITHOUT prior quantize().
  const {reopened: directRe} = roundTripProject(bsProj);
  const directBoard = directRe.documents[0];
  ok(S.fresh(directBoard), "direct fromEditor preserves boardShape.sig across quantization");
  ok(S.cutoutRegion(directBoard.boardShape, 0), "direct fromEditor preserves cutoutRegions[0].sig across quantization");
  ok(S.regionOf(directRe.library[0].footprint.shapes[0]), "direct fromEditor preserves footprint shape regionShape.sig");
  ok(S.regionOf(directRe.library[0].footprints[0].shapes[0]), "direct fromEditor preserves alternate footprint shape regionShape.sig");
  eq(S.regionOf(directBoard.items[0]), null, "pre-existing stale regionShape.sig stays stale after quantization");

  // Test M.quantize() in-place.
  M.quantize(bsProj, WaffleAltiumRecords.TICK_GRID);
  ok(S.fresh(bsProj.documents[0]), "quantize preserves boardShape.sig");
  ok(S.cutoutRegion(bsProj.documents[0].boardShape, 0), "quantize preserves cutoutRegions[0].sig");
  ok(S.regionOf(bsProj.library[0].footprint.shapes[0]), "quantize preserves footprint shape regionShape.sig");
  eq(S.regionOf(bsProj.documents[0].items[0]), null, "quantize does not validate a pre-existing stale sig");
}

// ---------------------------------------------------------------------------
// 2. Lone-surrogate key repair sorts after repair and rejects collisions.
// ---------------------------------------------------------------------------
{
  const rep0 = F.textRepairs();
  // Single lone-surrogate key alongside sibling in U+E000..U+FFFC (U+FF01 > U+D800, but U+FF01 < U+FFFD).
  const orderedDoc = Waffle.sheet("pcb", "SurrogateOrder");
  orderedDoc.items = [{id: "p1", kind: "part", def: "d1", ref: "U1", value: "V", x: 0, y: 0, angle: 0, params: {["k\ud800"]: 1, ["k\uff01"]: 2}}];
  const file = M.createDocument(orderedDoc);
  const bytes = F.serialize(file);
  const parsed = M.parse(bytes);
  deq(Object.keys(parsed.get("p1").params), ["k\uff01", "k\ufffd"]);
  deq(parsed.get("p1").params, {"k\uff01": 2, "k\ufffd": 1});
  eq(F.textRepairs() - rep0, 1);

  // F.written() also orders repaired keys canonically.
  const written = F.written({kind: "part", id: "p1", params: {["k\ud800"]: 1, ["k\uff01"]: 2}});
  deq(Object.keys(written.params), ["k\uff01", "k\ufffd"]);

  // Valid astral surrogate pair is NOT repaired and sorts after BMP U+FF01/U+FFFD.
  const repAstral = F.textRepairs();
  const astral = F.canonical({kind: "test", id: "a", "\u{10000}": 1, "\uff01": 2, "\ud800": 3});
  eq(astral, '{"kind":"test","id":"a","\uff01":2,"\ufffd":3,"\u{10000}":1}');
  eq(F.textRepairs() - repAstral, 1);

  // Colliding repaired keys throw FormatError("invalid-format") without leaking repair count.
  for (const bad of [{["key\ud800A"]: "v1", ["key\ud801A"]: "v2"}, {["key\ud800A"]: "v1", ["key\ufffdA"]: "v2"}]) {
    const before = F.textRepairs();
    const doc = Waffle.sheet("pcb", "Collide");
    doc.items = [{id: "p1", kind: "part", def: "d1", ref: "U1", value: "V", x: 0, y: 0, angle: 0, params: bad}];
    assert.throws(() => F.canonical(bad), e => e instanceof F.FormatError && e.code === "invalid-format" && /collide/i.test(e.message));
    assert.throws(() => F.written({kind: "part", id: "p1", params: bad}), e => e instanceof F.FormatError && e.code === "invalid-format");
    assert.throws(() => M.createDocument(doc), e => e instanceof F.FormatError && e.code === "invalid-format");
    eq(F.textRepairs(), before, "colliding key rejection does not leak textRepairs");
  }

  // rewriteRetained also rejects added keys colliding with an existing repaired key.
  const retText = '{"kind":"pcb","formatVersion":"2.0","id":"b","requires":[]}\n{"kind":"part","id":"p1","params":{"k\ufffd":1},"x-keep":1.500}\n';
  const retFile = M.parse(utf8(retText));
  assert.throws(
    () => F.edit(retFile, {put: [{...retFile.get("p1"), params: {"k\ufffd": 1, ["k\ud800"]: 2}}]}),
    e => e instanceof F.FormatError && e.code === "invalid-format" && /collide/i.test(e.message)
  );
}

// ---------------------------------------------------------------------------
// 3. MCP folder save routes all library edits through WaffleFormat2Model.libraryEdits:
//    preserves untouched shape UUIDs, survives desktop between() inserts, and
//    preserves 2.1 x-* float extensions byte-for-byte.
// ---------------------------------------------------------------------------
{
  const def = {
    id: "lib-1", name: "PartOne", prefix: "R",
    symbol: {pins: [{number: "1", x: 0, y: 0}], shapes: []},
    footprint: {
      name: "FP1",
      pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"}],
      shapes: [
        {kind: "path", layer: "Silk", width: 0.12, points: [[0, 0], [1, 0]]},
        {kind: "path", layer: "Silk", width: 0.12, points: [[0, 1], [1, 1]]},
      ],
    },
  };
  const proj = Waffle.project("LibSave", [def]);
  const {manifest, manifestPath, files} = M.fromEditor(proj);
  const libEntry = files.find(f => f.file.header.kind === "library");
  const libPath = libEntry.path;
  let libFile = libEntry.file;
  const shapeRows = f => [...f.records()].filter(r => r.kind === "shape").sort((a, b) => F.compare(a.order, b.order));
  const initialShapeIds = shapeRows(libFile).map(r => r.id);
  eq(initialShapeIds.length, 2);

  const makeSaved = (lf, rootFile = manifest) => ({
    root: rootFile,
    manifest: M.manifest(rootFile),
    version: "2.0",
    files: new Map(files.map(f => [f.path, f.path === libPath ? lf : f.file])),
  });
  const projOf = lf => ({...M.manifest(manifest).project, documents: files.filter(f => f.file.header.kind !== "project" && f.file.header.kind !== "library").map(f => M.document(f.file)), library: [M.library(lf)]});

  // (a) Edit def.prefix via WaffleMCPFolderSave.plan: untouched shape UUIDs stay identical.
  const beforeA = projOf(libFile), afterA = structuredClone(beforeA);
  afterA.library[0].prefix = "RN";
  const planA = Save.plan(makeSaved(libFile), beforeA, afterA, manifestPath, P.diff(beforeA, afterA));
  eq(planA.length, 1);
  eq(planA[0].path, libPath);
  const afterFileA = M.parse(utf8(applySplices(F.serialize(libFile), planA[0].edits)));
  deq(shapeRows(afterFileA).map(r => r.id), initialShapeIds, "untouched shape UUIDs preserved on MCP prefix edit");
  eq(M.library(afterFileA).prefix, "RN");

  // (b) Insert a 3rd shape at index 1 via desktop M.libraryEdits (uses between() order key),
  //     then edit def.prefix via WaffleMCPFolderSave.plan.
  const withInsert = structuredClone(M.library(afterFileA));
  withInsert.footprint.shapes.splice(1, 0, {kind: "path", layer: "Silk", width: 0.12, points: [[0, 0.5], [1, 0.5]]});
  libFile = F.applyDelta(afterFileA, M.libraryEdits(afterFileA, withInsert)).file;
  const insertedIds = shapeRows(libFile).map(r => r.id);
  const insertedOrders = shapeRows(libFile).map(r => r.order);
  eq(insertedIds.length, 3);
  const beforeB = projOf(libFile), afterB = structuredClone(beforeB);
  afterB.library[0].prefix = "RP";
  const planB = Save.plan(makeSaved(libFile), beforeB, afterB, manifestPath, P.diff(beforeB, afterB));
  const afterFileB = M.parse(utf8(applySplices(F.serialize(libFile), planB[0].edits)));
  deq(shapeRows(afterFileB).map(r => r.id), insertedIds, "MCP edit after desktop between() insert preserves all shape UUIDs");
  deq(shapeRows(afterFileB).map(r => r.order), insertedOrders, "MCP edit after desktop between() insert preserves all shape order keys");
  eq(M.library(afterFileB).prefix, "RP");

  // (c) .wlib carrying a valid x-* float extension on a shape row: preserved byte-for-byte.
  const extShape = shapeRows(afterFileB)[0];
  const extRaw = fileText(afterFileB)
    .replace(afterFileB.rawRecord(extShape.id), afterFileB.rawRecord(extShape.id).replace(/\}\n$/, ',"x-vendor":1.500}\n'));
  const extLibFile = M.parse(utf8(extRaw));
  const beforeC = projOf(extLibFile), afterC = structuredClone(beforeC);
  afterC.library[0].prefix = "RQ";
  const planC = Save.plan(makeSaved(extLibFile), beforeC, afterC, manifestPath, P.diff(beforeC, afterC));
  const afterTextC = applySplices(utf8(extRaw), planC[0].edits);
  ok(afterTextC.includes('"x-vendor":1.500}'), "x-* float extension on shape row preserved byte-for-byte");
  eq(M.library(M.parse(utf8(afterTextC))).prefix, "RQ");
}

// ---------------------------------------------------------------------------
// 4. WaffleFormat2Values.nativeField rejects float geometry in all active containers
//    while still allowing unknown future containers and x-* extensions.
// ---------------------------------------------------------------------------
{
  const pcbHeader = '{"kind":"pcb","formatVersion":"2.0","id":"b1","requires":[]}\n';
  const drawHeader = '{"kind":"drawing","formatVersion":"2.0","id":"d1","requires":[]}\n';
  const libHeader = '{"kind":"library","formatVersion":"2.0","id":"l1","name":"L","requires":[]}\n';
  const badFiles = [
    ["boardShape.contour.r", pcbHeader + '{"kind":"documentSettings","id":"s1","value":{"boardShape":{"contour":[{"kind":"arc","c":[0,0],"r":5.5,"start":0,"sweep":90000000000}],"cutouts":[],"version":1}}}\n'],
    ["boardShape.cutoutRegions.0.contour.r", pcbHeader + '{"kind":"documentSettings","id":"s1","value":{"boardShape":{"contour":[],"cutouts":[],"cutoutRegions":{"0":{"contour":[{"kind":"arc","c":[0,0],"r":2.5,"start":0,"sweep":90000000000}],"cutouts":[],"version":1}},"version":1}}}\n'],
    ["stackup.bends.radius", pcbHeader + '{"kind":"documentSettings","id":"s1","value":{"stackup":{"bends":[{"id":"f1","angle":90000000000,"radius":1.5}]}}}\n'],
    ["stackup.bends.angle", pcbHeader + '{"kind":"documentSettings","id":"s1","value":{"stackup":{"bends":[{"id":"f1","angle":90.5,"radius":1500000}]}}}\n'],
    ["stackup.regions.thickness", pcbHeader + '{"kind":"documentSettings","id":"s1","value":{"stackup":{"regions":[{"id":"r1","thickness":1.6}]}}}\n'],
    ["stackup.stiffeners.thickness", pcbHeader + '{"kind":"documentSettings","id":"s1","value":{"stackup":{"stiffeners":[{"id":"st1","thickness":0.5}]}}}\n'],
    ["drawing.dimensions.start", drawHeader + '{"kind":"documentSettings","id":"s1","value":{"drawing":{"dimensions":[{"id":"dm1","start":[1.5,0]}]}}}\n'],
    ["drawing.views.at", drawHeader + '{"kind":"documentSettings","id":"s1","value":{"drawing":{"views":[{"id":"v1","at":[1.5,2.5]}]}}}\n'],
    ["part.model3d.offset", pcbHeader + '{"kind":"part","id":"p1","at":[0,0],"model3d":{"offset":[1.5,0,0]}}\n'],
    ["part.model3d.rotation", pcbHeader + '{"kind":"part","id":"p1","at":[0,0],"model3d":{"rotation":[0,0,90.5]}}\n'],
    ["library.footprints.pads.x", libHeader + '{"kind":"librarySettings","id":"s1","value":{"footprints":[{"pads":[{"x":1.5}]}]}}\n'],
    ["library.symbol.pins.x", libHeader + '{"kind":"librarySettings","id":"s1","value":{"symbol":{"pins":[{"x":1.5}]}}}\n'],
    ["pad.padStack.Top.w", libHeader + '{"kind":"pad","id":"p1","value":{"padStack":{"Top":{"w":1.5}}}}\n'],
    ["item.dimension.offset", pcbHeader + '{"kind":"graphic","id":"g1","points":[[0,0],[1000000,0]],"dimension":{"offset":1.5}}\n'],
    ["item.schPaint.parameters.at", '{"kind":"schematic","formatVersion":"2.0","id":"sc1","requires":[]}\n{"kind":"part","id":"p1","at":[0,0],"schPaint":{"parameters":{"MPN":{"at":[1.5,2.5]}}}}\n'],
    ["item.schPaint.parameters.notes.at", '{"kind":"schematic","formatVersion":"2.0","id":"sc1","requires":[]}\n{"kind":"part","id":"p1","at":[0,0],"schPaint":{"parameters":{"notes":{"at":[1.5,2.5]}}}}\n'],
    ["lengthTuning.meanders.params.gap", pcbHeader + '{"kind":"documentSettings","id":"s1","value":{"lengthTuning":{"meanders":[{"id":"m1","params":{"gap":0.5,"pitch":1000000}}]}}}\n'],
    ["viaFences.params.pitch", pcbHeader + '{"kind":"documentSettings","id":"s1","value":{"viaFences":[{"id":"f1","params":{"pitch":1.5,"spacing":500000}}]}}\n'],
  ];
  for (const [label, src] of badFiles) {
    assert.throws(() => M.parse(utf8(src)), e => e instanceof F.FormatError && /exact safe integer/.test(e.message), label);
  }
  // Forward-compatible unknown container and x-* extension float still accepted.
  const okFuture = pcbHeader + '{"kind":"documentSettings","id":"s1","value":{"grid":250000,"unrecognizedFuture":{"r":5.5},"x-vendor":{"radius":1.5}}}\n';
  ok(M.parse(utf8(okFuture)).retainsSyntax, "unknown future container and x-* float remain accepted");
}

// ---------------------------------------------------------------------------
// 5. User parameter dictionaries keep string types and raw numbers untouched,
//    while schPaint.parameters keeps geometric encoding.
// ---------------------------------------------------------------------------
{
  const proj = Waffle.project("ParamTypes", [{
    id: "d1", name: "R", prefix: "R",
    parameters: {dk: "4.4", df: "0.02", opacity: "1", roundrectRadiusRatio: "0.25", tempRise: "20", angle: 360},
    symbol: {pins: [], shapes: []},
    footprint: {name: "R", pads: [], shapes: []},
  }]);
  proj.parameters = {dk: "4.4", df: "0.02", tempRise: "20", opacity: "1", infiniteScale: "0.5", angle: 360, x: 1.5};
  proj.documents[0].sheet = {size: "A4", params: {dk: "4.4", tempRise: "20"}};
  proj.documents[0].parameters = {dk: "4.4", opacity: "0.75"};
  proj.documents[0].items.push({
    id: "u1", kind: "part", def: "d1", ref: "R1", value: "10k", x: 5, y: 5, angle: 0,
    params: {df: "0.015", dk: "4.2", angle: 360},
    parameters: {dk: "4.4", df: "0.02", islandAreaThreshold: "0.25", opacity: "1"},
    schPaint: {parameters: {MPN: {at: [1.27, 2.54], size: 1.8, text: "RC0603"}}},
  });
  const {saved, reopened} = roundTripProject(proj);
  for (const [k, v] of Object.entries(proj.parameters)) assert.strictEqual(reopened.parameters[k], v, "project.parameters." + k);
  const sch = reopened.documents[0], u1 = sch.items[0], d1 = reopened.library[0];
  assert.strictEqual(sch.sheet.params.dk, "4.4");
  assert.strictEqual(sch.sheet.params.tempRise, "20");
  assert.strictEqual(sch.parameters.dk, "4.4");
  assert.strictEqual(sch.parameters.opacity, "0.75");
  assert.strictEqual(u1.params.df, "0.015");
  assert.strictEqual(u1.params.dk, "4.2");
  assert.strictEqual(u1.params.angle, 360);
  assert.strictEqual(u1.parameters.dk, "4.4");
  assert.strictEqual(u1.parameters.df, "0.02");
  assert.strictEqual(u1.parameters.islandAreaThreshold, "0.25");
  assert.strictEqual(u1.parameters.opacity, "1");
  assert.strictEqual(d1.parameters.dk, "4.4");
  assert.strictEqual(d1.parameters.roundrectRadiusRatio, "0.25");
  assert.strictEqual(d1.parameters.angle, 360);
  // schPaint.parameters still encodes/decodes geometry in integer nm — including when parameter
  // names match nonGeometryOwners ("notes", "fields", "properties", "params", "parameters") or "paint".
  const schFile = saved.files.find(f => f.file.header.kind === "schematic").file;
  deq(schFile.get("u1").schPaint.parameters.MPN.at, [1270000, 2540000]);
  eq(schFile.get("u1").schPaint.parameters.MPN.size, 1800000);
  deq(u1.schPaint.parameters.MPN.at, [1.27, 2.54]);
  eq(u1.schPaint.parameters.MPN.size, 1.8);

  const trickyNames = ["notes", "fields", "properties", "params", "parameters", "paint", "schPaint"];
  const preWa6PaintParams = Object.fromEntries(trickyNames.map(k => [k, {at: [1270000, 2540000], size: 1800000, angle: 270000000000, text: k}]));
  const decodedPaint = V.decode({schPaint: {parameters: preWa6PaintParams}});
  const decodedRestored = V.decode({schRestored: {items: {u1: {paint: {parameters: preWa6PaintParams}}}}});
  for (const k of trickyNames) {
    deq(decodedPaint.schPaint.parameters[k], {at: [1.27, 2.54], size: 1.8, angle: 90, text: k}, "pre-WA6 schPaint.parameters." + k);
    deq(decodedRestored.schRestored.items.u1.paint.parameters[k], {at: [1.27, 2.54], size: 1.8, angle: 90, text: k}, "pre-WA6 schRestored paint.parameters." + k);
  }
  const encodedPaint = H.clone(V.encode({schPaint: {parameters: Object.fromEntries(trickyNames.map(k => [k, {at: [2, 3], size: 2, angle: 90, text: k}]))}}));
  for (const k of trickyNames) {
    deq(encodedPaint.schPaint.parameters[k], {at: [2000000, 3000000], size: 2000000, angle: 270000000000, text: k}, "encode schPaint.parameters." + k);
  }

  // Format 2.0 backwards-compatibility: board.lengthTuning.meanders[*].params and board.viaFences[*].params
  // store physical lengths (gap, pitch, diameter, drill, spacing, offset) as integer nm.
  const preWa6Board = V.decode({
    lengthTuning: {version: 1, groups: [], targets: {}, meanders: [{id: "m1", params: {style: "mitered", gap: 500000, pitch: 1000000}}]},
    viaFences: [{id: "f1", kind: "path", params: {diameter: 600000, drill: 300000, pitch: 1500000, spacing: 500000, offset: 250000}}],
  });
  deq(preWa6Board.lengthTuning.meanders[0].params, {style: "mitered", gap: 0.5, pitch: 1}, "pre-WA6 lengthTuning.meanders[*].params decodes nm to mm");
  deq(preWa6Board.viaFences[0].params, {diameter: 0.6, drill: 0.3, pitch: 1.5, spacing: 0.5, offset: 0.25}, "pre-WA6 viaFences[*].params decodes nm to mm");
  const encodedBoard = H.clone(V.encode(preWa6Board));
  deq(encodedBoard.lengthTuning.meanders[0].params, {style: "mitered", gap: 500000, pitch: 1000000}, "encode lengthTuning.meanders[*].params writes integer nm");
  deq(encodedBoard.viaFences[0].params, {diameter: 600000, drill: 300000, pitch: 1500000, spacing: 500000, offset: 250000}, "encode viaFences[*].params writes integer nm");
}

// ---------------------------------------------------------------------------
// 6. Sub-nanodegree arcs do not explode into 360-degree full circles.
// ---------------------------------------------------------------------------
{
  const proj = Waffle.project("TinyArcs");
  const board = proj.documents.find(d => d.kind === "pcb");
  board.items = [
    {id: "t-ccw", kind: "track", layer: "Top", width: 0.2, points: [[20, 15], [20, 15]], arc: {kind: "arc", c: [15, 15], r: 5, start: 10, end: 10.0000000004, ccw: true}},
    {id: "t-cw", kind: "track", layer: "Top", width: 0.2, points: [[20, 15], [20, 15]], arc: {kind: "arc", c: [15, 15], r: 5, start: 10, end: 9.9999999996, ccw: false}},
    {id: "t-full-ccw", kind: "track", layer: "Top", width: 0.2, points: [[20, 15], [20, 15]], arc: {kind: "arc", c: [15, 15], r: 5, start: 10, end: 10, ccw: true}},
    {id: "t-full-cw", kind: "track", layer: "Top", width: 0.2, points: [[20, 15], [20, 15]], arc: {kind: "arc", c: [15, 15], r: 5, start: 10, end: 10, ccw: false}},
    {id: "t-almost-full", kind: "track", layer: "Top", width: 0.2, points: [[20, 15], [20, 15]], arc: {kind: "arc", c: [15, 15], r: 5, start: 10, end: 9.9999999999, ccw: true}},
  ];
  const {saved, reopened} = roundTripProject(proj);
  const pcbFile = saved.files.find(f => f.file.header.kind === "pcb").file;
  eq(pcbFile.get("t-ccw").arc.sweep, 1, "tiny CCW arc clamps to +1 nanodeg instead of +360 deg");
  eq(pcbFile.get("t-cw").arc.sweep, -1, "tiny CW arc clamps to -1 nanodeg instead of -360 deg");
  eq(pcbFile.get("t-full-ccw").arc.sweep, 360000000000, "exact CCW full circle stays +360 deg");
  eq(pcbFile.get("t-full-cw").arc.sweep, -360000000000, "exact CW full circle stays -360 deg");
  eq(pcbFile.get("t-almost-full").arc.sweep, 360000000000, "nearly full circle rounds to +360 deg");

  const rBoard = reopened.documents.find(d => d.kind === "pcb");
  const rCcw = rBoard.items.find(i => i.id === "t-ccw").arc;
  const rCw = rBoard.items.find(i => i.id === "t-cw").arc;
  eq(rCcw.ccw, true);
  eq(rCw.ccw, false);
  ok(Math.abs(S.sweep(rCcw)) < 2e-9, "decoded tiny CCW arc does not expand to 360 deg");
  ok(Math.abs(S.sweep(rCw)) < 2e-9, "decoded tiny CW arc does not expand to 360 deg");
  // Second round-trip is idempotent.
  const second = M.fromEditor(reopened).files.find(f => f.file.header.kind === "pcb").file;
  eq(second.get("t-ccw").arc.sweep, 1);
  eq(second.get("t-cw").arc.sweep, -1);
}

// ---------------------------------------------------------------------------
// 7. WaffleFormat2Model.quantize() is idempotent on arcs (no bogus float64
//    sweep residuals in exactValues), while real sweep residuals still record.
// ---------------------------------------------------------------------------
{
  const proj = Waffle.project("ArcQuantizeIdempotent", [{
    id: "d-arc", name: "ArcDef",
    symbol: {pins: [], shapes: []},
    footprint: {name: "ArcFP", pads: [], shapes: [
      {kind: "path", layer: "Silk", width: 0.1, points: [[1, 0], [0, 1]], arc: {kind: "arc", c: [0, 0], r: 1, start: 33.1, end: 90.3, ccw: true}},
    ]},
  }]);
  const board = proj.documents.find(d => d.kind === "pcb");
  board.boardShape = {
    version: 1,
    contour: [{kind: "arc", c: [10, 10], r: 5, start: 12.345678912, end: 79.449270762, ccw: true}],
    cutouts: [],
  };
  board.items = [
    {id: "a1", kind: "graphic", layer: "Silk", width: 0.1, points: [[1, 0], [0, 1]], arc: {kind: "arc", c: [0, 0], r: 1, start: 33.1, end: 90.3, ccw: true}},
  ];
  const {reopened} = roundTripProject(proj);
  eq(M.fromEditor(reopened).residuals.length, 0);
  eq(M.quantize(reopened), undefined, "quantize on reopened arcs produces zero bogus sweep residuals");
  eq(M.quantize(reopened), undefined, "second quantize on arcs remains idempotent");

  // Real non-rounding sweep residual (> 0.001 nanodeg) is still recorded.
  const offProj = Waffle.project("ArcRealResidual");
  offProj.documents.find(d => d.kind === "pcb").items = [
    {id: "a-real", kind: "graphic", layer: "Silk", width: 0.1, points: [[1, 0], [0, 1]], arc: {kind: "arc", c: [0, 0], r: 1, start: 33.10000000012, end: 90.3, ccw: true}},
  ];
  const rows = exactRows(M.quantize(offProj, WaffleAltiumRecords.TICK_GRID));
  deq(rows.map(r => r.property), ["/arc/start", "/arc/sweep"]);
}

console.log("format2-codec-systemic: all 7 systemic invariants passed");
