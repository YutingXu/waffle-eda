"use strict";
// Systemic regression suite for MCAD (IDX, IDF, STEP), DXF, and STEP import/export.
// Covers all 16 Track WB6 findings with 100% synthetic designs.
const assert = require("node:assert/strict");
const paths = require("../support/app-source-paths.cjs");
for (const m of [
  "model", "parts", "pcb-appearance", "pcb-pours", "stackup", "board-shape",
  "board-shape-editing", "board-shape-sources", "rigid-flex", "zip",
  "fab-outputs", "step-export", "step-import", "pcb-edit",
  "mcad-xml", "mcad", "mcad-idx", "mcad-idf", "mcad-step", "dxf"
]) require(paths.appFile(m + ".js"));

const A = Waffle, BS = WaffleBoardShape, DXF = WaffleDXF;
const IDX = WaffleIDX, IDF = WaffleIDF, MC = WaffleMCAD;
const STEP = WaffleSTEP, SI = WaffleSTEPImport, MS = WaffleMCADStep;

const dxf = (...sections) => sections.flat().map(([c, v]) => c + "\n" + v).join("\n") + "\n0\nEOF\n";
const sec = (name, ...pairs) => [[0, "SECTION"], [2, name], ...pairs.flat(), [0, "ENDSEC"]];
const header = units => sec("HEADER", [[9, "$ACADVER"], [1, "AC1027"], [9, "$INSUNITS"], [70, units]]);

const IDX_HEAD = (unit = "UNIT_MM") =>
  '<?xml version="1.0"?>\n<foundation:EDMDDataSet ' +
  'xmlns:foundation="http://www.prostep.org/EDMD/3.0/foundation" ' +
  'xmlns:pdm="http://www.prostep.org/EDMD/3.0/pdm" ' +
  'xmlns:d2="http://www.prostep.org/EDMD/3.0/geometry.d2" ' +
  'xmlns:property="http://www.prostep.org/EDMD/3.0/property" ' +
  'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
  "<foundation:Header><foundation:GlobalUnitLength>" + unit + "</foundation:GlobalUnitLength></foundation:Header><foundation:Body>";
const IDX_TAIL = "</foundation:Body></foundation:EDMDDataSet>";
const idxPt = (id, x, y) =>
  '<foundation:CartesianPoint id="' + id + '"><d2:X>' + x + "</d2:X><d2:Y>" + y + "</d2:Y></foundation:CartesianPoint>";

const STEP_WRAP = data =>
  "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION((''),'2;1');\nFILE_NAME('t','',(''),(''),'','','');\nFILE_SCHEMA(('AUTOMOTIVE_DESIGN'));\nENDSEC;\nDATA;\n" +
  "#1=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));\n" + data + "\nENDSEC;\nEND-ISO-10303-21;\n";

function allSegsFinite(entities) {
  for (const e of entities) for (const g of e.segs) {
    if (g.kind === "line") {
      assert.ok(Number.isFinite(g.a[0]) && Number.isFinite(g.a[1]) && Number.isFinite(g.b[0]) && Number.isFinite(g.b[1]), "finite line: " + JSON.stringify(g));
    } else {
      assert.ok(Number.isFinite(g.c[0]) && Number.isFinite(g.c[1]) && Number.isFinite(g.r) && g.r > 0 && Number.isFinite(g.start) && Number.isFinite(g.end), "finite arc: " + JSON.stringify(g));
    }
  }
}

// 1. IDX readComponent must not overflow the JS call stack on large shape arrays (200k shared shapes)
{
  const shapeRefs = "<pdm:Shape>SE1</pdm:Shape>".repeat(200000);
  const xml = IDX_HEAD("UNIT_MM") +
    idxPt("P1", 0, 0) + idxPt("P2", 1, 0) + idxPt("P3", 0, 1) +
    '<foundation:PolyLine id="PL1"><d2:Point>P1</d2:Point><d2:Point>P2</d2:Point><d2:Point>P3</d2:Point></foundation:PolyLine>' +
    '<foundation:CurveSet2d id="CS1"><d2:LowerBound>0</d2:LowerBound><d2:UpperBound>2.5</d2:UpperBound><d2:DetailedGeometricModelElement>PL1</d2:DetailedGeometricModelElement></foundation:CurveSet2d>' +
    '<foundation:ShapeElement id="SE1"><pdm:Inverted>false</pdm:Inverted><pdm:DefiningShape>CS1</pdm:DefiningShape></foundation:ShapeElement>' +
    '<foundation:Item id="IT1" geometryType="COMPONENT"><foundation:Name>U1</foundation:Name><pdm:ItemType>single</pdm:ItemType>' +
    shapeRefs + "</foundation:Item>" + IDX_TAIL;
  const design = IDX.read(xml);
  assert.equal(design.parts.length, 1);
  assert.equal(design.parts[0].height, 2.5);
}

// 2. IDX unit-scaling overflow under UNIT_M (1e306 * 1000 -> Infinity) must not crash with RangeError or leak Infinity
{
  const xml = IDX_HEAD("UNIT_M") +
    idxPt("P1", "1e306", 0) +
    '<foundation:CircleCenter id="CC1"><d2:CenterPoint>P1</d2:CenterPoint><d2:Diameter><property:Value>1e306</property:Value></d2:Diameter></foundation:CircleCenter>' +
    '<foundation:CurveSet2d id="CS1"><d2:LowerBound><property:Value>-1e306</property:Value></d2:LowerBound><d2:UpperBound><property:Value>1e306</property:Value></d2:UpperBound><d2:DetailedGeometricModelElement>CC1</d2:DetailedGeometricModelElement></foundation:CurveSet2d>' +
    '<foundation:ShapeElement id="SE1"><pdm:Inverted>false</pdm:Inverted><pdm:DefiningShape>CS1</pdm:DefiningShape></foundation:ShapeElement>' +
    '<foundation:Item id="IT1" geometryType="BOARD_OUTLINE"><foundation:Name>B</foundation:Name><pdm:ItemType>single</pdm:ItemType><pdm:Shape>SE1</pdm:Shape></foundation:Item>' +
    '<foundation:Item id="IT2" geometryType="HOLE_NON_PLATED"><foundation:Name>H</foundation:Name><pdm:ItemType>single</pdm:ItemType><pdm:Shape>SE1</pdm:Shape></foundation:Item>' +
    IDX_TAIL;
  const design = IDX.read(xml);
  assert.equal(design.board, null, "overflowing board outline is omitted cleanly");
  assert.equal(design.holes.length, 0, "overflowing hole is omitted cleanly");
  // Finite point with overflowing diameter under UNIT_M also drops cleanly without crashing projectArc.
  const xml2 = IDX_HEAD("UNIT_M") +
    idxPt("P1", 0, 0) +
    '<foundation:CircleCenter id="CC1"><d2:CenterPoint>P1</d2:CenterPoint><d2:Diameter><property:Value>1e306</property:Value></d2:Diameter></foundation:CircleCenter>' +
    '<foundation:CurveSet2d id="CS1"><d2:LowerBound>0</d2:LowerBound><d2:UpperBound>1</d2:UpperBound><d2:DetailedGeometricModelElement>CC1</d2:DetailedGeometricModelElement></foundation:CurveSet2d>' +
    '<foundation:ShapeElement id="SE1"><pdm:Inverted>false</pdm:Inverted><pdm:DefiningShape>CS1</pdm:DefiningShape></foundation:ShapeElement>' +
    '<foundation:Item id="IT1" geometryType="HOLE_NON_PLATED"><foundation:Name>H</foundation:Name><pdm:ItemType>single</pdm:ItemType><pdm:Shape>SE1</pdm:Shape></foundation:Item>' +
    IDX_TAIL;
  const d2 = IDX.read(xml2);
  assert.equal(d2.holes.length, 0, "overflowing circle diameter is omitted cleanly");
}

// 3. DXF reader must not leak NaN/Infinity from zero-weight rational splines, extreme bulges, or extreme INSERT scales
{
  // (a) zero-weight rational spline
  const sp = DXF.read(dxf(header(4), sec("ENTITIES", [
    [0, "SPLINE"], [8, "0"], [70, 4], [71, 2], [72, 6], [73, 3],
    [40, 0], [40, 0], [40, 0], [40, 1], [40, 1], [40, 1],
    [10, 0], [20, 0], [10, 5], [20, 10], [10, 10], [20, 0],
    [41, 0], [41, 0], [41, 0]
  ])));
  assert.equal(sp.entities.length, 0, "zero-weight rational spline is skipped");
  assert.ok(sp.warnings.some(w => /splines.*malformed/i.test(w)), "warns on malformed zero-weight spline");

  // (b) extreme polyline bulge 1e200
  const bSeg = DXF.bulgeSeg([0, 0], [10, 0], 1e200);
  assert.equal(bSeg.kind, "line", "bulgeSeg falls back to line on 1e200 bulge");
  const poly = DXF.read(dxf(header(4), sec("ENTITIES", [
    [0, "LWPOLYLINE"], [8, "0"], [90, 3], [70, 1],
    [10, 0], [20, 0], [42, "1e200"],
    [10, 10], [20, 0],
    [10, 5], [20, 10]
  ])));
  allSegsFinite(poly.entities);
  assert.ok(poly.entities.length === 1 && poly.entities[0].segs.every(g => g.kind === "line"), "1e200 bulge linearized");

  // (c) extreme INSERT scale 1e200 on CIRCLE block
  const ins = DXF.read(dxf(header(4),
    sec("BLOCKS", [[0, "BLOCK"], [8, "0"], [2, "CBLK"], [10, 0], [20, 0], [0, "CIRCLE"], [8, "0"], [10, 0], [20, 0], [40, 5], [0, "ENDBLK"]]),
    sec("ENTITIES", [[0, "INSERT"], [8, "0"], [2, "CBLK"], [10, 0], [20, 0], [41, "1e200"], [42, "1e200"]])
  ));
  allSegsFinite(ins.entities);
  assert.equal(ins.entities.length, 0, "overflowing INSERT scale is dropped without NaN/Infinity");
}

// 4. IDF reader must not leak Infinity into board.contour or admit negative thickness / non-positive hole diameters
{
  const badEmn =
    ".HEADER\nBOARD_FILE 3.0 \"Test\" 2026/01/01.00:00:00 1\n\"B\" MM\n.END_HEADER\n" +
    ".BOARD_OUTLINE ECAD\n-10.5\n0 0 0 0\n0 1e308 0 0\n0 1e308 1e308 0\n0 0 0 0\n.END_BOARD_OUTLINE\n" +
    ".DRILLED_HOLES\n-5.0 10 -10 NPTH BOARD MTG ECAD\n0 20 -20 NPTH BOARD MTG ECAD\n2.0 30 -30 NPTH BOARD MTG ECAD\n.END_DRILLED_HOLES\n";
  const d = IDF.read(badEmn);
  assert.equal(d.board, null, "negative thickness / 1e308 outline is rejected");
  assert.equal(d.holes.length, 1, "negative and zero hole diameters are omitted");
  assert.equal(d.holes[0].d, 2.0);
  assert.equal(d.scope?.holes, false, "skipped invalid holes disable false removal proposals");

  // Negative thickness with normal coordinates must also be rejected
  const negTh =
    ".HEADER\nBOARD_FILE 3.0 \"Test\" 2026/01/01.00:00:00 1\n\"B\" MM\n.END_HEADER\n" +
    ".BOARD_OUTLINE ECAD\n-10.5\n0 0 0 0\n0 20 0 0\n0 20 20 0\n0 0 20 0\n0 0 0 0\n.END_BOARD_OUTLINE\n";
  assert.equal(IDF.read(negTh).board, null, "negative board thickness is rejected");

  // 1e308 outline coordinates with positive thickness must not leak Infinity into contour
  const hugeCoords =
    ".HEADER\nBOARD_FILE 3.0 \"Test\" 2026/01/01.00:00:00 1\n\"B\" MM\n.END_HEADER\n" +
    ".BOARD_OUTLINE ECAD\n1.6\n0 0 0 0\n0 1e308 0 0\n0 1e308 1e308 0\n0 0 0 0\n.END_BOARD_OUTLINE\n";
  assert.equal(IDF.read(hugeCoords).board, null, "1e308 outline coordinates are rejected cleanly");
}

// 5. WaffleSTEPImport.read(text) must work when the second (limits) argument is omitted
{
  const entities = SI.read("ISO-10303-21;DATA;ENDSEC;END-ISO-10303-21;");
  assert.ok(entities instanceof Map && entities.size === 0, "1-arg WaffleSTEPImport.read succeeds");
  const partial = SI.read("ISO-10303-21;DATA;#1=CARTESIAN_POINT('',(0.,0.,0.));ENDSEC;END-ISO-10303-21;", {entities: 10});
  assert.equal(partial.size, 1, "partial limits merge with LIMITS defaults");
}

// 6. STEP export preserves >20,001 straight-vertex copper pour solids (fixed in Wave A resolved-geometry-curves.js, verified end-to-end)
{
  const pts = [];
  const half = 10250;
  for (let i = 0; i < half; i++) pts.push([5 + (90 * i) / half, 10 + (i % 2 ? 0.5 : 0)]);
  for (let i = half - 1; i >= 0; i--) pts.push([5 + (90 * i) / half, 40 - (i % 2 ? 0.5 : 0)]);
  const doc = A.sheet("pcb", "BigPour");
  doc.outline = [[0, 0], [100, 0], [100, 50], [0, 50]];
  doc.items = [{id: "g1", kind: "graphic", layer: "Top", fill: true, closed: true, width: 0, points: pts}];
  const proj = {name: "BigPour", documents: [doc], library: []};
  const model = STEP.model(proj, doc, {copper: true, components: false});
  assert.deepEqual(model.layerWarnings, [], "no curve budget warning on 20,500-vertex straight copper solid");
  assert.equal(model.layers.find(l => l.key === "Top")?.prisms.length, 1, "20,500-vertex copper solid retained");
}

// 7. DXF import must not crash with RangeError on large-bulge LWPOLYLINE or huge-radius CIRCLE
{
  const bulgeText = dxf(header(4), sec("ENTITIES", [
    [0, "LWPOLYLINE"], [8, "0"], [90, 3], [70, 1],
    [10, 0], [20, 0], [42, "100000000"],
    [10, 10], [20, 0],
    [10, 5], [20, 10]
  ]));
  const r1 = DXF.read(bulgeText);
  const p1 = DXF.polylines(r1);
  assert.equal(p1.length, 1);
  assert.ok(p1[0].points.length >= 3);
  const shape1 = BS.fromSegments(DXF.segments(r1));
  assert.equal(shape1.loops, 1, "large-bulge polyline chains cleanly through fromSegments");

  const hugeCircleText = dxf(header(4), sec("ENTITIES", [
    [0, "CIRCLE"], [8, "0"], [10, 0], [20, 0], [40, "100000000"]
  ]));
  const r2 = DXF.read(hugeCircleText);
  const p2 = DXF.polylines(r2);
  assert.equal(p2.length, 1, "huge-radius CIRCLE flattens cleanly in polylines() without RangeError");
  assert.ok(p2[0].points.length > 16 && p2[0].points.length <= 8192);
  const s2 = DXF.segments(r2);
  assert.ok(s2.length > 0 && s2.every(x => x.seg.kind === "line"), "huge-radius CIRCLE linearized safely in segments()");

  // Extreme finite coordinates (>= 1.8e302 where v * 1e6 overflows) must not leak Infinity in segments() or polylines().
  const extremeText = dxf(header(4), sec("ENTITIES", [
    [0, "CIRCLE"], [8, "0"], [10, 0], [20, 0], [40, "1e305"],
    [0, "LINE"], [8, "0"], [10, 0], [20, 0], [11, "1e305"], [21, 0]
  ]));
  const r3 = DXF.read(extremeText);
  for (const s of DXF.segments(r3)) {
    const g = s.seg;
    assert.ok(g.kind === "line"
      ? Number.isFinite(g.a[0]) && Number.isFinite(g.a[1]) && Number.isFinite(g.b[0]) && Number.isFinite(g.b[1])
      : Number.isFinite(g.c[0]) && Number.isFinite(g.c[1]) && Number.isFinite(g.r), "extreme DXF segments stay finite");
  }
  for (const pl of [...DXF.polylines(r3), ...DXF.polylines(r3, {exactArcs: true})]) {
    assert.ok(pl.points.every(p => Number.isFinite(p[0]) && Number.isFinite(p[1])), "extreme DXF polylines stay finite");
  }
  // Scaling a large circle so c ± r overflows must omit cleanly without throwing or leaking Infinity.
  const overflowScale = DXF.read(dxf(header(6), sec("ENTITIES", [[0, "CIRCLE"], [8, "0"], [10, "1e306"], [20, 0], [40, "1e305"]])));
  assert.deepEqual(DXF.segments(overflowScale), [], "overflowing unit-scaled CIRCLE emits no non-finite segments");
  assert.deepEqual(DXF.polylines(overflowScale), [], "overflowing unit-scaled CIRCLE emits no non-finite polylines");
}

// 8. STEP importer must retry planar faces with curved boundaries clearing each other by < default 0.02 mm tolerance
{
  // Outer CIRCLE r = 1.0 mm, inner square rotated 11.25 deg with corners at r = 0.994 mm (0.006 mm clearance)
  const rad = 0.994, base = 11.25 * Math.PI / 180;
  const sq = [0, 1, 2, 3].map(k => {
    const a = base + k * Math.PI / 2;
    return [rad * Math.cos(a), rad * Math.sin(a), 0];
  });
  const pt = (id, [x, y, z]) => `#${id}=CARTESIAN_POINT('',(${x},${y},${z}));`;
  const data = [
    "#10=CARTESIAN_POINT('',(0.,0.,0.));",
    "#11=DIRECTION('',(0.,0.,1.));",
    "#12=DIRECTION('',(1.,0.,0.));",
    "#13=AXIS2_PLACEMENT_3D('',#10,#11,#12);",
    "#14=PLANE('',#13);",
    // Outer circle r = 1.0
    "#20=CIRCLE('',#13,1.0);",
    "#21=CARTESIAN_POINT('',(1.,0.,0.));",
    "#22=VERTEX_POINT('',#21);",
    "#23=EDGE_CURVE('',#22,#22,#20,.T.);",
    "#24=ORIENTED_EDGE('',*,*,#23,.T.);",
    "#25=EDGE_LOOP('',(#24));",
    "#26=FACE_OUTER_BOUND('',#25,.T.);",
    // Inner square hole (clockwise)
    pt(30, sq[0]), pt(31, sq[1]), pt(32, sq[2]), pt(33, sq[3]),
    "#34=VERTEX_POINT('',#30);#35=VERTEX_POINT('',#31);#36=VERTEX_POINT('',#32);#37=VERTEX_POINT('',#33);",
    "#38=DIRECTION('',(" + (sq[1][0] - sq[0][0]) + "," + (sq[1][1] - sq[0][1]) + ",0.));#39=VECTOR('',#38,1.);#40=LINE('',#30,#39);",
    "#41=DIRECTION('',(" + (sq[2][0] - sq[1][0]) + "," + (sq[2][1] - sq[1][1]) + ",0.));#42=VECTOR('',#41,1.);#43=LINE('',#31,#42);",
    "#44=DIRECTION('',(" + (sq[3][0] - sq[2][0]) + "," + (sq[3][1] - sq[2][1]) + ",0.));#45=VECTOR('',#44,1.);#46=LINE('',#32,#45);",
    "#47=DIRECTION('',(" + (sq[0][0] - sq[3][0]) + "," + (sq[0][1] - sq[3][1]) + ",0.));#48=VECTOR('',#47,1.);#49=LINE('',#33,#48);",
    "#50=EDGE_CURVE('',#34,#35,#40,.T.);#51=EDGE_CURVE('',#35,#36,#43,.T.);#52=EDGE_CURVE('',#36,#37,#46,.T.);#53=EDGE_CURVE('',#37,#34,#49,.T.);",
    "#54=ORIENTED_EDGE('',*,*,#50,.F.);#55=ORIENTED_EDGE('',*,*,#53,.F.);#56=ORIENTED_EDGE('',*,*,#52,.F.);#57=ORIENTED_EDGE('',*,*,#51,.F.);",
    "#58=EDGE_LOOP('',(#54,#55,#56,#57));",
    "#59=FACE_BOUND('',#58,.T.);",
    "#60=ADVANCED_FACE('',(#26,#59),#14,.T.);",
    "#61=OPEN_SHELL('',(#60));",
    "#62=SHELL_BASED_SURFACE_MODEL('',(#61));",
    "#63=GEOMETRIC_REPRESENTATION_CONTEXT(3);",
    "#64=SHAPE_REPRESENTATION('',(#62),#63);"
  ].join("\n");
  const res = SI.tessellate(STEP_WRAP(data));
  assert.equal(res.stats.skipped, 0, "tight-clearance curved planar face succeeds at default tolerance");
  assert.equal(res.stats.planar, 1);
  assert.ok(res.stats.triangles > 0);
}

// 9. STEP importer CONICAL_SURFACE must not collapse UV domain when extreme-height vertex lies near apex
{
  const semi = Math.atan(500);
  const data = [
    "#10=CARTESIAN_POINT('',(0.,0.,0.));",
    "#11=DIRECTION('',(0.,0.,1.));",
    "#12=DIRECTION('',(1.,0.,0.));",
    "#13=AXIS2_PLACEMENT_3D('',#10,#11,#12);",
    "#14=CONICAL_SURFACE('',#13,5.0," + semi + ");",
    "#20=CIRCLE('',#13,5.0);",
    "#21=CARTESIAN_POINT('',(5.,0.,0.));",
    "#22=CARTESIAN_POINT('',(0.,5.,0.));",
    "#23=CARTESIAN_POINT('',(1e-15,0.,0.01));",
    "#24=VERTEX_POINT('',#21);#25=VERTEX_POINT('',#22);#26=VERTEX_POINT('',#23);",
    "#27=DIRECTION('',(0.,-5.,0.01));#28=VECTOR('',#27,1.);#29=LINE('',#22,#28);",
    "#30=DIRECTION('',(5.,0.,-0.01));#31=VECTOR('',#30,1.);#32=LINE('',#23,#31);",
    "#33=EDGE_CURVE('',#24,#25,#20,.T.);",
    "#34=EDGE_CURVE('',#25,#26,#29,.T.);",
    "#35=EDGE_CURVE('',#26,#24,#32,.T.);",
    "#36=ORIENTED_EDGE('',*,*,#33,.T.);#37=ORIENTED_EDGE('',*,*,#34,.T.);#38=ORIENTED_EDGE('',*,*,#35,.T.);",
    "#39=EDGE_LOOP('',(#36,#37,#38));",
    "#40=FACE_OUTER_BOUND('',#39,.T.);",
    "#41=ADVANCED_FACE('',(#40),#14,.T.);",
    "#42=OPEN_SHELL('',(#41));",
    "#43=SHELL_BASED_SURFACE_MODEL('',(#42));",
    "#44=GEOMETRIC_REPRESENTATION_CONTEXT(3);",
    "#45=SHAPE_REPRESENTATION('',(#43),#44);"
  ].join("\n");
  const res = SI.tessellate(STEP_WRAP(data));
  assert.equal(res.stats.skipped, 0, "shallow apex cone tessellates cleanly");
  assert.ok(res.parts.length === 1 && res.stats.triangles > 0 && res.stats.triangles < 200, "well-formed apex cone mesh (" + res.stats.triangles + " tris)");
  // Verify every triangle's geometric winding agrees with its vertex normals (no inverted/folded triangles).
  const {positions: P, normals: N, indices: I} = res.parts[0];
  let inverted = 0, positive = 0;
  for (let i = 0; i < I.length; i += 3) {
    const a = I[i] * 3, b = I[i + 1] * 3, c = I[i + 2] * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const gx = uy * vz - uz * vy, gy = uz * vx - ux * vz, gz = ux * vy - uy * vx;
    const nx = N[a] + N[b] + N[c], ny = N[a + 1] + N[b + 1] + N[c + 1], nz = N[a + 2] + N[b + 2] + N[c + 2];
    const align = gx * nx + gy * ny + gz * nz;
    if (align < -1e-9) inverted++;
    else if (align > 1e-9) positive++;
  }
  assert.equal(inverted, 0, "no inverted/folded triangles on apex cone");
  assert.equal(positive, res.stats.triangles, "all apex cone triangles have outward winding");
}

// 10. IDF reader must honor TNM length units in .emp library files (1e-5 mm)
{
  const emn =
    ".HEADER\nBOARD_FILE 3.0 \"Test\" 2026/01/01.00:00:00 1\n\"B\" MM\n.END_HEADER\n" +
    ".PLACEMENT\n\"PKG\" \"P1\" \"U1\"\n10 -10 0 0 TOP PLACED\n.END_PLACEMENT\n";
  const emp =
    ".HEADER\nLIBRARY_FILE 3.0 \"Test\" 2026/01/01.00:00:00 1\n.END_HEADER\n" +
    ".ELECTRICAL\n\"PKG\" \"P1\" TNM 150000\n0 0 0 0\n0 100000 0 0\n0 100000 100000 0\n0 0 0 0\n.END_ELECTRICAL\n";
  const d = IDF.read(emn, emp);
  assert.equal(d.parts.length, 1);
  assert.ok(Math.abs(d.parts[0].height - 1.5) < 1e-9, "TNM height 150000 -> 1.5 mm, got " + d.parts[0].height);
}

// 11. WaffleMCADStep.boardFromStep must NOT classify regular hexagonal or octagonal cutouts as round holes
{
  for (const sides of [6, 8]) {
    const doc = A.sheet("pcb", "PolyCut" + sides);
    const outer = [BS.line([0, 0], [30, 0]), BS.line([30, 0], [30, 30]), BS.line([30, 30], [0, 30]), BS.line([0, 30], [0, 0])];
    const r = 2.5, verts = Array.from({length: sides}, (_, k) => [15 + r * Math.cos(2 * Math.PI * k / sides), 15 + r * Math.sin(2 * Math.PI * k / sides)]);
    const cutout = verts.map((p, k) => BS.line(p, verts[(k + 1) % sides]));
    BS.apply(doc, {contour: outer, cutouts: [cutout]}, "test");
    // Also add a genuine Ø3.2 mm round hole to confirm round holes still classify as holes.
    doc.items.push({id: "h1", kind: "pad", number: "", x: 5, y: 5, w: 3.2, h: 3.2, drill: 3.2, shape: "round", layer: "Multi", net: "", plated: false});
    const proj = {name: "PolyCut", documents: [doc], library: []};
    const stepText = STEP.export(proj, doc, {deterministic: true, components: false});
    const des = MS.boardFromStep(stepText);
    assert.equal(des.board.cutouts.length, 1, sides + "-gon stays a board cutout");
    assert.equal(des.holes.length, 1, sides + "-gon is not misclassified as a round hole (only real Ø3.2 hole remains)");
    assert.ok(Math.abs(des.holes[0].d - 3.2) < 0.05);
  }
}

// 12. WaffleDXF.write must NOT collapse non-360° or opposite-winding closed concentric arcs into CIRCLE
{
  const backAndForth = DXF.write([{
    layer: "TEST",
    segs: [BS.arc([10, 10], 5, 0, 90, true), BS.arc([10, 10], 5, 90, 0, false)],
    closed: true
  }]);
  assert.doesNotMatch(backAndForth, /\n0\nCIRCLE\n/, "opposite-winding 90 deg arcs do not collapse to CIRCLE");

  const halfTurn = DXF.write([{
    layer: "TEST",
    segs: [BS.arc([10, 10], 5, 0, 90, true), BS.arc([10, 10], 5, 90, 180, true)],
    closed: true
  }]);
  assert.doesNotMatch(halfTurn, /\n0\nCIRCLE\n/, "two 90 deg arcs summing to 180 deg do not collapse to CIRCLE");

  const realCircle = DXF.write([{
    layer: "TEST",
    segs: [BS.arc([10, 10], 5, 0, 180, true), BS.arc([10, 10], 5, 180, 360, true)],
    closed: true
  }]);
  assert.match(realCircle, /\n0\nCIRCLE\n/, "two 180 deg same-winding arcs still collapse to CIRCLE");
}

// 13. WaffleDXF.exportBoard and layersOf must export board-level circle items and graphic regionShape cutouts/arcs
{
  const doc = A.sheet("pcb", "CircleAndRegion");
  doc.outline = [[0, 0], [30, 0], [30, 30], [0, 30]];
  const sqOuter = [BS.line([5, 5], [20, 5]), BS.line([20, 5], [20, 20]), BS.line([20, 20], [5, 20]), BS.line([5, 20], [5, 5])];
  const holeCircle = [BS.arc([12, 12], 2, 0, 360, true)];
  const flatOuter = BS.flattenContour(sqOuter);
  const regionShape = {version: 1, sig: BS.signature(flatOuter), contour: sqOuter, cutouts: [holeCircle]};
  doc.items = [
    {id: "c1", kind: "circle", layer: "Silk", x: 25, y: 25, r: 1.5, width: 0.15},
    {id: "r1", kind: "graphic", layer: "Silk", fill: true, closed: true, width: 0, points: flatOuter, regionShape}
  ];
  const defs = new Map();
  const layers = DXF.layersOf(doc, defs);
  assert.deepEqual(layers.find(l => l.name === "Silk"), {name: "Silk", count: 2}, "layersOf counts board-level circle + graphic");
  const exported = DXF.exportBoard(doc, defs, {layers: ["Silk"], outline: false});
  const reread = DXF.read(exported.text);
  assert.equal(reread.entities.length, 3, "exports board circle, region outer contour, and region cutout circle");
  const circles = reread.entities.filter(e => e.type === "CIRCLE");
  assert.equal(circles.length, 2, "both board-level circle and circular region cutout exported as CIRCLE");
}

// 14. IDF reader must skip component-associated NPTH mounting pegs (type MTG) so moving the part does not leak free holes
{
  const doc = A.sheet("pcb", "SwitchBoard");
  doc.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  const swDef = {
    id: "sw", name: "SW", prefix: "SW",
    footprint: {
      name: "SW_PEG", height: 2,
      pads: [
        {number: "1", x: -2, y: 0, w: 1.2, h: 1.2, drill: 0.6, plated: true},
        {number: "PEG1", x: 0, y: -3, w: 1.5, h: 1.5, drill: 1.5, plated: false},
        {number: "PEG2", x: 0, y: 3, w: 1.5, h: 1.5, drill: 1.5, plated: false}
      ]
    }
  };
  doc.items = [
    {id: "pSW1", kind: "part", def: "sw", ref: "SW1", x: 15, y: 15, angle: 0},
    {id: "hFree", kind: "pad", number: "", x: 5, y: 5, w: 3.2, h: 3.2, drill: 3.2, shape: "round", layer: "Multi", net: "", plated: false}
  ];
  const proj = {name: "SwitchProj", documents: [doc], library: [swDef]};
  const w = IDF.write(proj, doc, {date: "2026-11-19T12:00:00Z"});
  assert.match(w.emn.text, /1\.5 15 -12 NPTH "SW1" MTG ECAD/, "writer emits component NPTH mounting peg");
  // Move SW1 in .PLACEMENT without moving its ECAD-owned MTG peg records
  const movedEmn = w.emn.text.replace("15 -15 0 0 TOP PLACED", "25 -15 0 0 TOP PLACED");
  const parsed = IDF.read(movedEmn, w.emp.text);
  assert.equal(parsed.holes.length, 1, "component-associated MTG pegs are skipped; only free BOARD hole remains");
  const props = MC.compare(proj, doc, parsed);
  assert.deepEqual(props.map(p => p.kind), ["place"], "only the component move is proposed, no spurious hole-add");
}

// 15. IDF writer warns when sanitizing double quotes in RefDes, and round-trip compare matches cleanly
{
  const doc = A.sheet("pcb", "QuotedRef");
  doc.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  const def = {id: "r", name: "R", prefix: "R", footprint: {name: "R0603", height: 0.5, pads: [{number: "1", x: -0.7, y: 0, w: 0.8, h: 0.8}, {number: "2", x: 0.7, y: 0, w: 0.8, h: 0.8}]}};
  doc.items = [{id: "p1", kind: "part", def: "r", ref: 'R"1"', x: 10, y: 10, angle: 0}];
  const proj = {name: "QuotedProj", documents: [doc], library: [def]};
  const w = IDF.write(proj, doc, {date: "2026-11-19T12:00:00Z"});
  assert.ok(w.problems && w.problems.some(p => /R"1"/.test(p.message)), "IDF writer reports RefDes quote rewrite warning");
  const readBack = IDF.read(w.emn.text, w.emp.text);
  assert.deepEqual(MC.compare(proj, doc, readBack).map(x => x.label), [], "round-trip compare matches sanitized RefDes with 0 spurious proposals");
}

// 16. STEP export cleanly skips zero-area degenerate collinear drawing polygons without emitting copper solid warnings
{
  const doc = A.sheet("pcb", "DegeneratePoly");
  doc.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  doc.items = [
    {id: "collinear", kind: "graphic", layer: "Top", fill: true, closed: true, width: 0, points: [[1, 1], [5, 1], [3, 1]]},
    {id: "diag", kind: "graphic", layer: "Top", fill: true, closed: true, width: 0, points: [[2, 2], [6, 6], [4, 4]]},
    {id: "valid", kind: "graphic", layer: "Top", fill: true, closed: true, width: 0, points: [[10, 10], [15, 10], [15, 15], [10, 15]]}
  ];
  const proj = {name: "DegenerateProj", documents: [doc], library: []};
  const model = STEP.model(proj, doc, {copper: true, components: false});
  assert.deepEqual(model.layerWarnings, [], "no spurious warnings on collinear zero-area polygons");
  assert.equal(model.layers.find(l => l.key === "Top")?.prisms.length, 1, "valid filled polygon is kept while collinear ones are skipped");
}

console.log("mcad-dxf-step-systemic ok");
