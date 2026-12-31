"use strict";
// Systemic regression suite for Gerber X2/X3 writer, Excellon NC drill,
// output-calls filtering, fab profiles/presets, and board-shape outline tracing.
// 100% synthetic designs; runs in both Node and JavaScriptCore.
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const mem = new Map();
globalThis.localStorage ??= {
  getItem: k => mem.has(k) ? mem.get(k) : null,
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: k => mem.delete(k)
};
for (const m of [
  "model", "parts", "spatial", "stackup", "viastack", "pcb-pours", "pcb-appearance",
  "zip", "vectorize", "pcb-text-rich", "pcb-text", "board-shape", "board-shape-sources",
  "rigid-flex", "altium-rules", "query", "rules", "connectivity", "drc", "polygon-pour",
  "drc-pours", "bom", "variants", "part-body", "fab-outputs", "gerber-components", "fab-presets",
  "packages/fab-outputs/presets/jlcpcb", "fab-profiles", "sexpr", "import-formats",
  "api-calls", "output-calls"
]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));

const {check: checkGerber} = require("./gerber-check.cjs");
const {parseGerber, parseExcellon} = require("./gerber-compare.cjs");
const A = Waffle, F = WaffleFabOutputs, S = WaffleBoardShape, BS = WaffleBoardShapeSources;
const PP = WafflePolygonPour, FP = WaffleFabPresets, Prof = WaffleFabProfiles;
const date = new Date(Date.UTC(2026, 10, 18, 10, 30, 0));

function makeBoard(name = "Synth", w = 50, h = 40) {
  const p = A.project(name, []);
  const doc = p.documents.find(d => d.kind === "pcb");
  doc.name = name;
  doc.outline = [[0, 0], [w, 0], [w, h], [0, h]];
  return {p, doc, defs: () => new Map(p.library.map(d => [d.id, d]))};
}
const findFile = (res, suffix) => res.files.find(f => f.name.endsWith(suffix))?.content;
const assertAllGerbersClean = (res, label, opts = {x2: true}) => {
  const films = res.files.filter(f => f.kind === "gerber" || f.kind === "drillmap" || (f.kind === "components" && f.name.endsWith(".gbr")));
  assert.ok(films.length > 0, label + ": expected Gerber files");
  for (const f of films) {
    const r = checkGerber(f.content, opts);
    assert.deepEqual(r.issues, [], label + " " + f.name + ": " + r.issues.join("; "));
  }
};
function encodePour(layer, net, rings) {
  const unit = .00000254;
  const size = rings.reduce((s, r) => s + 4 + 16 * r.length, 0);
  const v = new DataView(new ArrayBuffer(size));
  let o = 0;
  for (const r of rings) {
    v.setUint32(o, r.length, true); o += 4;
    for (const [x, y] of r) { v.setFloat64(o, x / unit, true); v.setFloat64(o + 8, -y / unit, true); o += 16; }
  }
  let s = "";
  for (const b of new Uint8Array(v.buffer)) s += String.fromCharCode(b);
  const xs = rings[0].map(q => q[0]), ys = rings[0].map(q => q[1]);
  return {layer, net, bounds: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], count: rings.length, data: btoa(s)};
}

// ---- 1. Curved G36/G37 regions & pours: closure, micro-step self-crossings, arc radius mismatch ----
{
  const {p, doc, defs} = makeBoard("CurvedRegions", 40, 30);
  // 6-arc closed contour with 2 nm quantized endpoint drift between consecutive tangent arcs.
  const cx = 10.0000004, cy = 10.0000003, r = 3.0000003;
  const arcs = [];
  for (let i = 0; i < 6; i++) {
    const a0 = i * 60, a1 = (i + 1) * 60;
    // Slight per-arc center/radius jitter (2 nm) mimicking imported curved regions.
    const jx = (i % 2 ? 2e-6 : -1e-6), jy = (i % 3 ? -2e-6 : 1e-6);
    arcs.push({kind: "arc", c: [cx + jx, cy + jy], r: r + (i === 5 ? 3e-6 : 0), start: a0, end: a1, ccw: true});
  }
  const flat = S.flattenContour(arcs);
  doc.items.push({
    id: "r6", kind: "graphic", layer: "Top paste", fill: true, closed: true, width: 0,
    points: flat, regionShape: {version: 1, contour: arcs, cutouts: [], sig: S.signature(flat)}
  });
  // Arc with off-bisector center (|r1 - r2| > 0.005 mm) inside a copper region.
  const badArc = [
    S.line([20, 5], [26, 5]),
    {kind: "arc", c: [26.02, 8], r: 3, start: 90, end: 270, ccw: false},
    S.line([26, 11], [20, 11]),
    S.line([20, 11], [20, 5])
  ];
  const badFlat = S.flattenContour(badArc);
  doc.items.push({
    id: "rbad", kind: "graphic", layer: "Top", net: "GND", fill: true, closed: true, width: 0,
    points: badFlat, regionShape: {version: 1, contour: badArc, cutouts: [], sig: S.signature(badFlat)}
  });
  // Repoured polygon around off-grid circular vias (emits true-arc clearance cutouts).
  doc.items.push(
    {id: "v1", kind: "via", x: 15.123456, y: 20.654321, diameter: .8, drill: .4, layer: "Multi", net: "SIG"},
    {id: "v2", kind: "via", x: 17.777777, y: 20.333333, diameter: .8, drill: .4, layer: "Multi", net: "GND"},
    PP.make([[12, 17], [22, 17], [22, 24], [12, 24]], {id: "p1", net: "GND", layer: "Top"})
  );
  PP.apply(doc, defs(), {project: p});
  for (const opts of [{date}, {date, units: "in", format: "2:6"}]) {
    const res = F.build(p, doc, opts);
    assertAllGerbersClean(res, "curved-regions " + (opts.units || "mm"));
  }
}

// ---- 2. Linear pour rings with pinch vertex & coarse-grid foldback ----
{
  const {p, doc, defs} = makeBoard("LinearPours", 40, 30);
  doc.stackup = {version: 1, layers: WaffleStackup.preset("4").layers};
  // Pinch-vertex pour on Inner 1 (visits [15, 15] twice) + foldback-prone oblique pour on Bottom.
  const pinch = [[5, 5], [15, 5], [15, 15], [16, 15.002], [16, 14.998], [15, 15], [15, 25], [5, 25]];
  const oblique = [[5, 5], [25, 5], [25, 20], [15.000015, 12.00001], [15, 12], [15.00001, 12.000005], [5, 20]];
  doc.pcbDrawing = {pours: [encodePour("Inner 1", "GND", [pinch]), encodePour("Bottom", "GND", [oblique])]};
  doc.sourcePourSignature = WafflePCBPours.signature(doc, defs());
  for (const opts of [{date}, {date, units: "in", format: "2:6"}, {date, format: "4:4"}]) {
    const res = F.build(p, doc, opts);
    assertAllGerbersClean(res, "linear-pours " + (opts.format || "4:6"), {x2: true, legacy: opts.format === "4:4"});
  }
}

// ---- 3. Diagonal cut-ins, multi-cut-in vertices, and mixed H/V cut-ins ----
{
  const {p, doc} = makeBoard("CutInPolys", 50, 40);
  // Hollow square encoded as a single fractured polygon with a horizontal cut-in, placed at 15 deg (diagonal cut-in).
  const hollowO = [
    [-4, -4], [4, -4], [4, 0], [2, 0], [2, -2], [-2, -2], [-2, 2], [2, 2], [2, 0], [4, 0], [4, 4], [-4, 4]
  ];
  p.library.push({
    id: "logo", name: "LOGO", footprint: {
      name: "LOGO", pads: [],
      shapes: [{kind: "path", layer: "Silk", fill: true, closed: true, width: 0, points: hollowO}]
    }
  });
  doc.items.push({id: "u1", kind: "part", def: "logo", ref: "G1", x: 15, y: 15, angle: 15, layer: "Top", pinNets: {}});
  // Polygon whose cut-in (30,20)<->(38,20) collides with another contour vertex at (34,20) on the same Y scanline.
  const multiCut = [
    [28, 12], [40, 12], [40, 20], [38, 20], [30, 20],
    [30, 16], [33, 16], [33, 24], [30, 24], [30, 20],
    [38, 20], [40, 20], [40, 28], [34, 28], [34, 20], [33.5, 28], [28, 28]
  ];
  doc.items.push({id: "g2", kind: "graphic", layer: "Silk", fill: true, closed: true, width: 0, points: multiCut});
  const res = F.build(p, doc, {date});
  assertAllGerbersClean(res, "cut-in-polys");
}

// ---- 4. cutInContours() rightward arc bulge on hole contour ----
{
  // Outer rectangle [0, 20] x [0, 20] with a hole whose rightmost edge is a circular arc
  // from (5, 8) to (5, 12) bulging rightward through (7.2, 10) (center (5.2, 10), r = sqrt(4.04) ≈ 2.01).
  const outer = [S.line([0, 0], [20, 0]), S.line([20, 0], [20, 20]), S.line([20, 20], [0, 20]), S.line([0, 20], [0, 0])];
  const rArc = Math.hypot(0.2, 2);
  const a0 = Math.atan2(10 - 12, 5 - 5.2) * 180 / Math.PI;
  const a1 = Math.atan2(10 - 8, 5 - 5.2) * 180 / Math.PI;
  const hole = [
    S.line([3, 8], [5, 8]),
    {kind: "arc", c: [5.2, 10], r: rArc, start: a1, end: a0, ccw: false},
    S.line([5, 12], [3, 12]),
    S.line([3, 12], [3, 8])
  ];
  const joined = BS.cutInContours(outer, [hole]);
  assert.ok(joined && joined.length > 0, "cutInContours splits rightward arc bulge at angle 0");
  // Emit as a copper region and verify Gerber X2 checker reports 0 self-crossings.
  const {p, doc} = makeBoard("ArcHoleCutIn", 30, 30);
  const outerFlat = S.flattenContour(outer);
  doc.items.push({
    id: "r1", kind: "graphic", layer: "Top", net: "GND", fill: true, closed: true, width: 0,
    points: outerFlat, regionShape: {version: 1, contour: outer, cutouts: [hole], sig: S.signature(outerFlat)}
  });
  const res = F.build(p, doc, {date});
  assertAllGerbersClean(res, "arc-hole-cutin");
}

// ---- 5. Shallow / huge-radius curved tracks do not overflow Gerber 4:6 ----
{
  const {p, doc} = makeBoard("ShallowArcs", 30, 20);
  // Nearly collinear 16 mm arc: radius ~ 3.2e6 mm (center y ~ -3,199,994 mm, well past 4:6 limit of 10,000 mm).
  const hugeArc = WaffleGeometry.arcFrom3([2, 6], [10, 6.00001], [18, 6]);
  assert.ok(hugeArc && hugeArc.r > 1e5, "synthetic arc has huge radius");
  doc.items.push({
    id: "t1", kind: "track", layer: "Top", net: "SIG", width: .2,
    points: [[2, 6], [10, 6.00001], [18, 6]], arc: hugeArc
  });
  // Shallow 0.001 deg curved wire (r ~ 229,183 mm) with 2-point polyline.
  const shallowArc = WaffleGeometry.arcFromChord([5, 10], [9, 14], 0.001);
  doc.items.push({
    id: "t2", kind: "track", layer: "Top", net: "SIG2", width: .2,
    points: [[5, 10], [9, 14]], arc: shallowArc
  });
  const res = F.build(p, doc, {date});
  assertAllGerbersClean(res, "shallow-arcs");
  assert.ok(parseGerber(findFile(res, ".GTL")).draws.length >= 2, "both shallow arc tracks plotted as chords");
}

// ---- 6. Control-character-only component designators, pins, and pin names ----
{
  const {p, doc} = makeBoard("CtrlAttrs", 30, 20);
  p.library.push(
    {
      id: "ctrl", name: "CTRL",
      symbol: {pins: [{number: "\x07", name: "\x0b"}], shapes: []},
      footprint: {name: "CTRL", pads: [{number: "\x07", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: []}
    },
    {
      id: "ctrlpin", name: "CTRLPIN",
      symbol: {pins: [{number: "1", name: "\x0b"}], shapes: []},
      footprint: {name: "CTRLPIN", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: []}
    }
  );
  doc.items.push(
    {id: "p1", kind: "part", def: "ctrl", ref: "\x01\n", value: "X", x: 8, y: 10, angle: 0, layer: "Top", pinNets: {"\x07": "\x02"}},
    {id: "p2", kind: "part", def: "ctrlpin", ref: "U1", value: "Y", x: 18, y: 10, angle: 0, layer: "Top", pinNets: {"1": "VCC"}}
  );
  const res = F.build(p, doc, {date, x3: true});
  assertAllGerbersClean(res, "ctrl-attrs");
  const gtl = findFile(res, ".GTL"), comp = findFile(res, "-Components-Top.gbr");
  assert.doesNotMatch(gtl, /%TO\.C,\*%/);
  assert.doesNotMatch(gtl, /%TO\.P,[^*]*,\*%/);
  assert.match(gtl, /%TO\.P,U1,1\*%/);
  assert.match(comp, /%TO\.C,UNNAMED\*%/);
  assert.doesNotMatch(comp, /%TO\.P,UNNAMED,\*%/);
  assert.match(comp, /%TO\.P,U1,1\*%/);
}

// ---- 7. padCode() & stroke/arc/circle sub-LSB dimensions in inch output ----
{
  const {p, doc} = makeBoard("TinyInchPads", 30, 20);
  doc.items.push(
    {id: "p1", kind: "pad", number: "1", x: 5, y: 5, w: 1.0, h: 0.00001, shape: "rect", layer: "Top", net: "A"},
    {id: "p2", kind: "pad", number: "2", x: 10, y: 5, w: 1.0, h: 0.5, shape: "roundrect", roundrectRadiusRatio: 0.00001, angle: 30, layer: "Top", net: "B"},
    {id: "t1", kind: "track", layer: "Top", net: "A", width: 0.00001, points: [[2, 12], [8, 12]]},
    {id: "a1", kind: "track", layer: "Top", net: "A", width: 0.00001, points: [[10, 12], [12, 14], [14, 12]], arc: WaffleGeometry.arcFrom3([10, 12], [12, 14], [14, 12])},
    {id: "c1", kind: "graphic", layer: "Silk", width: 0.00001, kind2: "c", points: [], fill: false}
  );
  // Add a tiny-width stroked circle via footprint shape so f.t === "circle" exercises strokeVal.
  p.library.push({id: "tinycirc", name: "TC", footprint: {name: "TC", pads: [], shapes: [{kind: "circle", layer: "Silk", x: 0, y: 0, r: 1, width: 0.00001}]}});
  doc.items.push({id: "ptc", kind: "part", def: "tinycirc", ref: "M1", x: 20, y: 12, angle: 0, layer: "Top", pinNets: {}});
  const res = F.build(p, doc, {date, units: "in", format: "2:6"});
  assertAllGerbersClean(res, "tiny-inch-pads");
  const gtl = findFile(res, ".GTL"), gto = findFile(res, ".GTO");
  assert.doesNotMatch(gtl, /%ADD\d+[RO],[^*]*X0\*%/, "no zero height R/O aperture");
  assert.doesNotMatch(gtl, /%ADD\d+C,0\*%/, "no zero-width circular stroke/arc aperture");
  assert.doesNotMatch(gto, /%ADD\d+C,0\*%/, "no zero-width circle graphic aperture");
  assert.doesNotMatch(gtl, /^1,1,0,/m, "no zero-diameter circle macro primitive");
}

// ---- 8. x2:false (including x2:false + x3:true), .gbrjob Ucamco MaterialStackup, X3 TF.ProjectId ----
{
  const {p, doc} = makeBoard("X2AndJob", 40, 30);
  doc.stackup = {version: 1, layers: WaffleStackup.preset("4").layers};
  doc.items.push({id: "v1", kind: "via", x: 10, y: 10, diameter: .6, drill: .3, layer: "Multi", net: "GND"});
  const plain = F.build(p, doc, {date, x2: false});
  const gtlPlain = findFile(plain, ".GTL"), gd1Plain = findFile(plain, ".GD1"), readmePlain = findFile(plain, "Readme.txt");
  assert.doesNotMatch(gtlPlain, /^%T[FAOD]/m, "x2:false strips all X2 attributes from .GTL");
  assert.doesNotMatch(gd1Plain, /^%T[FAOD]/m, "x2:false strips all X2 attributes from .GD1");
  assert.match(readmePlain, /Gerber: RS-274X, millimetres/, "Readme reflects RS-274X without X2");
  assert.doesNotMatch(readmePlain, /with X2 attributes/);

  // x2:false + x3:true via direct build() suppresses X3 component files with a clear warning.
  const noX3 = F.build(p, doc, {date, x2: false, x3: true});
  assert.ok(!noX3.files.some(f => f.kind === "components"), "x2:false suppresses X3 component files in direct build()");
  assert.ok(noX3.warnings.some(w => /component files were left out/i.test(w)), "x2:false + x3:true emits warning");
  assert.match(findFile(noX3, "Readme.txt"), /component files were left out/i);

  const x3Res = F.build(p, doc, {date, x3: true});
  const job = JSON.parse(findFile(x3Res, ".gbrjob"));
  assert.ok(Array.isArray(job.MaterialStackup) && job.MaterialStackup.length >= 7, ".gbrjob includes MaterialStackup for stored stackup");
  assert.equal(job.MaterialStackup.filter(l => l.Type === "Copper").length, 4);
  assert.equal(job.MaterialStackup.filter(l => l.Type === "Legend").length, 2, "Ucamco Type 'Legend' for overlays");
  assert.equal(job.MaterialStackup.filter(l => l.Type === "SolderMask").length, 2, "Ucamco Type 'SolderMask' for solder masks");
  assert.ok(job.MaterialStackup.some(l => l.Type === "Dielectric" && l.Thickness > 0));
  const compTop = findFile(x3Res, "-Components-Top.gbr");
  const pid = job.GeneralSpecs.ProjectId;
  assert.ok(compTop.includes("%TF.ProjectId," + F.x2Field(pid.Name) + "," + F.x2Field(pid.GUID) + "," + F.x2Field(pid.Revision) + "*%"),
    "X3 component file emits %TF.ProjectId matching .gbrjob");

  // Flex board with Coverlay emits Ucamco Type 'CoverLay', and control-char-only board name falls back to 'Board'.
  const {p: fp, doc: fdoc, defs: fdefs} = makeBoard("\x01\n", 40, 20);
  FP.apply(fp, fdoc, "jlcpcb-2l-fpc", {defs: fdefs()});
  const flexX3 = F.build(fp, fdoc, {date, x3: true});
  assertAllGerbersClean(flexX3, "flex-ctrl-name-x3");
  const flexJob = JSON.parse(findFile(flexX3, ".gbrjob"));
  assert.equal(flexJob.GeneralSpecs.ProjectId.Name, "Board");
  assert.equal(flexJob.MaterialStackup.filter(l => l.Type === "CoverLay").length, 2, "Ucamco Type 'CoverLay' for coverlays");
  assert.match(findFile(flexX3, "-Components-Top.gbr"), /^%TF\.ProjectId,Board,[0-9a-f-]+,[^*]*\*%$/m);
}

// ---- 9. omitIsolatedLands for rectangular, obround, and slotted THT pads ----
{
  const {p, doc} = makeBoard("UnusedMidPads", 50, 30);
  doc.stackup = {version: 1, layers: WaffleStackup.preset("4").layers};
  doc.items.push(
    {id: "v1", kind: "via", x: 10, y: 10, diameter: .8, drill: .4, layer: "Multi", net: "N1"},
    {id: "pRect", kind: "pad", number: "1", x: 20, y: 10, w: 1.4, h: 1.4, shape: "rect", drill: .8, layer: "Multi", plated: true, net: "N2"},
    {id: "pSlot", kind: "pad", number: "2", x: 30, y: 10, w: 1.5, h: 0.9, shape: "oval", drill: .5, slotLength: .9, layer: "Multi", plated: true, net: "N3"},
    {id: "pConn", kind: "pad", number: "3", x: 40, y: 10, w: 1.4, h: 1.4, shape: "rect", drill: .8, layer: "Multi", plated: true, net: "N4"},
    {id: "tConn", kind: "track", layer: "Inner 1", net: "N4", width: .25, points: [[40, 10], [45, 10]]}
  );
  const res = F.build(p, doc, {date, origin: "absolute", omitUnconnectedMidLayerPads: true});
  const g1 = parseGerber(findFile(res, ".G1")).flashes.map(f => f.x);
  assert.deepEqual(g1, [40], "Inner 1 omits isolated circular, rect, and slotted THT lands, keeping connected rect land");
  assert.deepEqual(parseGerber(findFile(res, ".G2")).flashes, [], "Inner 2 omits all four isolated lands");
}

// ---- 10. Excellon NC drill: backdrill Math.min stub, finiteness/range, sub-LSB drill, zero-length G85, Invalid Date ----
{
  const {p, doc} = makeBoard("ExcellonChecks", 40, 30);
  doc.stackup = {version: 1, layers: WaffleStackup.preset("6").layers};
  doc.items.push(
    {id: "v1", kind: "via", x: 10, y: 10, diameter: .7, drill: .3, layer: "Multi", net: "HS1",
      backdrill: {from: "bottom", toLayer: "Inner 2", diameter: .5, stubMax: .10}},
    {id: "v2", kind: "via", x: 15, y: 10, diameter: .7, drill: .3, layer: "Multi", net: "HS2",
      backdrill: {from: "bottom", toLayer: "Inner 2", diameter: .5, stubMax: .35}}
  );
  const res = F.build(p, doc, {date});
  const bd = findFile(res, "-BackDrill-IN3-BOT.TXT");
  assert.match(bd, /;BACKDRILL=from bottom; keep Inner 2; max stub 0\.1 mm/, "backdrill header uses tightest (Math.min) max stub");
  assert.match(findFile(res, "-DrillReport.txt"), /stub 0\.1\b/, "drill report uses tightest (Math.min) max stub");
  assert.doesNotMatch(bd, /max stub 0\.35/);

  // Decimal finiteness / scientific notation / Infinity guards.
  const makeBad = item => {
    const b = makeBoard("BadDrill", 40, 30);
    b.doc.items.push(item);
    return b;
  };
  for (const [label, item] of [
    ["NaN coord", {id: "v", kind: "via", x: NaN, y: 5, diameter: .6, drill: .3, layer: "Multi"}],
    ["Infinity coord", {id: "v", kind: "via", x: 5, y: Infinity, diameter: .6, drill: .3, layer: "Multi"}],
    ["huge coord", {id: "v", kind: "via", x: 1e22, y: 5, diameter: .6, drill: .3, layer: "Multi"}],
    ["Infinity drill", {id: "v", kind: "via", x: 5, y: 5, diameter: .6, drill: Infinity, layer: "Multi"}]
  ]) {
    const b = makeBad(item);
    const model = F.analyse(b.p, b.doc);
    const [group] = F.drillGroups(model);
    assert.throws(() => F.drill(model, group, F.settle({date, drillFormat: "decimal"})), /drill|finite|format/i, label + " must throw");
  }
  {
    const b = makeBad({id: "p", kind: "pad", number: "1", x: 5, y: 5, w: 2, h: 1, shape: "oval", drill: .5, slotLength: 1.5, layer: "Multi"});
    const model = F.analyse(b.p, b.doc);
    const badGroup = {...F.drillGroups(model)[0], hits: [{...F.drillGroups(model)[0].hits[0], endpoints: [[NaN, 5], [6, 5]]}]};
    assert.throws(() => F.drill(model, badGroup, F.settle({date, drillFormat: "decimal"})), /finite/i, "NaN slot endpoint must throw");
  }

  // Sub-resolution drill diameter (< 0.0005 mm in mm or < 0.00127 mm in inches) must not emit C0.000 / C0.0000.
  {
    const b = makeBad({id: "v", kind: "via", x: 5, y: 5, diameter: .5, drill: 0.0004, layer: "Multi"});
    const model = F.analyse(b.p, b.doc), [group] = F.drillGroups(model);
    assert.throws(() => F.drillTools(group, F.settle({date, drillUnits: "mm"})), /drill diameter/i);
  }
  {
    const b = makeBad({id: "v", kind: "via", x: 5, y: 5, diameter: .5, drill: 0.001, layer: "Multi"});
    const model = F.analyse(b.p, b.doc), [group] = F.drillGroups(model);
    assert.throws(() => F.drillTools(group, F.settle({date, drillUnits: "in"})), /drill diameter/i);
  }

  // Sub-resolution slot collapses to a plain round drill hit (no degenerate zero-length G85).
  {
    const b = makeBad({id: "s", kind: "pad", number: "1", x: 10, y: 10, w: 2, h: 2, shape: "oval", drill: 1.0, slotLength: 1.00005, layer: "Multi"});
    for (const opts of [{date, drillUnits: "mm", drillFormat: "3:3"}, {date, drillUnits: "in", drillFormat: "2:4"}]) {
      const out = F.build(b.p, b.doc, opts), txt = findFile(out, "-Plated.TXT");
      assert.doesNotMatch(txt, /G85/, "zero-length slot collapsed to round hit in " + opts.drillFormat);
      assert.equal(parseExcellon(txt).hits.length, 1);
    }
  }

  // Single-layer flex substack drillReport has no negative dielectric depth.
  {
    const {p: fp, doc: fd} = makeBoard("OneLayerFlex", 60, 20);
    const st = WaffleStackup.preset(4); delete st.derived;
    const cu = st.layers.filter(WaffleStackup.isCopper);
    st.substacks = [{id: "f1", name: "Flex 1L", flex: true, layers: WaffleStackup.flexLayers(["Inner 1"], cu)}];
    fd.stackup = JSON.parse(JSON.stringify(st));
    WaffleStackup.splitRegion(fd, {a: [30, 0], b: [30, 20]});
    const fReg = WaffleRigidFlex.regions(fd).find(g => WaffleRigidFlex.geometry.inside([45, 10], g.points));
    WaffleStackup.assignStack(fd, fReg.id, "f1");
    fd.items.push({id: "v1", kind: "via", x: 45, y: 10, diameter: .6, drill: .3, fromLayer: "Top", toLayer: "Inner 1", microvia: true, net: "S"});
    const report = findFile(F.build(fp, fd, {date}), "-DrillReport.txt");
    assert.doesNotMatch(report, /aspect ratio -|over -/, "drill report never prints negative depth or aspect ratio");
  }

  // Invalid Date throws in settle().
  assert.throws(() => F.settle({date: new Date("invalid")}), /valid Date/i);
}

// ---- 11. output-calls.js filters by f.kind, independent of board name ----
{
  for (const name of ["DrillTest", "CopperBoard", "MaskBoard"]) {
    const {p, doc, defs} = makeBoard(name, 30, 20);
    doc.items.push({id: "v1", kind: "via", x: 10, y: 10, diameter: .6, drill: .3, layer: "Multi", net: "GND"});
    const g = WaffleAPICalls.compute("outputs.gerber", {document: doc.id, options: {date}}, {project: p, defs: defs()});
    const d = WaffleAPICalls.compute("outputs.drill", {document: doc.id, options: {date}}, {project: p, defs: defs()});
    assert.ok(g.files.length >= 4, name + ": outputs.gerber returns Gerber layers");
    assert.ok(g.files.every(f => f.kind === "gerber"), name + ": outputs.gerber contains only kind==='gerber'");
    assert.ok(d.files.length >= 3, name + ": outputs.drill returns drill/drillmap/drillreport");
    assert.ok(d.files.every(f => f.kind === "drill" || f.kind === "drillmap" || f.kind === "drillreport"),
      name + ": outputs.drill contains only drill kinds");
  }
}

// ---- 12. Fab Profiles & Presets: compare() silkToSilk + free PTH pad, fromBoard() fabPreset, outputLayout ----
{
  const {p, doc} = makeBoard("FabProfileCheck", 50, 40);
  doc.items.push({id: "free-pth", kind: "pad", number: "1", x: 20, y: 20, w: 1.2, h: 1.2, drill: 1.0, shape: "round", layer: "Multi", plated: true});
  const plan = Prof.applyProfile(doc, "jlcpcb-2l", {mode: "replace", project: p});
  Prof.install(doc, plan, p);
  const cmp = Prof.compare(doc, "jlcpcb-2l", {project: p});
  assert.deepEqual(cmp.rows.filter(r => r.status !== "ok"), [], "installed jlcpcb-2l profile satisfies all compare() rows");
  assert.ok(cmp.capability.some(c => /1 plated component hole has an annular ring below 0\.18 mm \(smallest 0\.1 mm\)/.test(c.text)),
    "standalone board PTH pad triggers pthRing warning");

  // fromBoard() preserves fabPreset edgeClearance, maxAspect, and pthRing.
  const {p: p4, doc: d4, defs: defs4} = makeBoard("PresetFromBoard", 50, 40);
  FP.apply(p4, d4, "jlcpcb-4l", {defs: defs4()});
  const saved = Prof.fromBoard(d4, "Saved JLC 4L", {project: p4, defs: defs4()});
  assert.equal(saved.edgeClearance, 0.2);
  assert.equal(saved.maxAspect, 10);
  assert.equal(saved.pthRing, 0.15);

  // When the user explicitly edits pad annular ring to equal via annular ring, fromBoard() must not resurrect base pthRing.
  const editedRules = WaffleRules.migrate(WaffleRules.stored(d4, p4));
  for (const r of editedRules.list) if (r.type === "annularRing") r.min = 0.13;
  WaffleRules.store(d4, p4, editedRules);
  const editedSaved = Prof.fromBoard(d4, "Edited JLC 4L", {project: p4, defs: defs4()});
  assert.equal(editedSaved.annularRing, 0.13);
  assert.equal(editedSaved.pthRing, undefined, "explicitly equalized pad annular ring does not resurrect base pthRing");

  // outputLayout agreement between WaffleFabPresets and WaffleFabProfiles.
  const presetLayout = FP.outputLayout("JLCPCB"), profileLayout = Prof.outputLayout("JLCPCB");
  assert.equal(presetLayout.coverlayMask, true);
  assert.equal(profileLayout.coverlayMask, true);
  assert.equal(presetLayout.stiffeners.length, profileLayout.stiffeners.length);
  const fpcSet = FP.releaseSet("jlcpcb-2l-fpc");
  assert.equal(fpcSet.outputs.find(o => o.kind === "gerber").options.coverlayMask, true);
}

// ---- 13. Board outline chaining: stray open marks, overlapping collinear edges, 0.015 mm gap ----
{
  const trace = WaffleImportFormats.geom.setOutline;
  // (a) Closed 50x30 rounded-corner outline + 10x10 interior cutout + stray open tick outside.
  const rounded = S.rect({x: 0, y: 30, width: 50, height: 30, corners: {bl: {style: "radius", size: 2}, br: {style: "radius", size: 2}, tr: {style: "radius", size: 2}, tl: {style: "radius", size: 2}}});
  const edges = [];
  for (const g of rounded.contour) {
    if (g.kind === "line") edges.push({kind: "line", a: g.a, b: g.b});
    else edges.push({kind: "arc", a: S.head(g), m: S.pointAt(g.c, g.r, g.start + S.sweep(g) / 2), b: S.tail(g)});
  }
  edges.push(
    {kind: "line", a: [20, 10], b: [30, 10]}, {kind: "line", a: [30, 10], b: [30, 20]},
    {kind: "line", a: [30, 20], b: [20, 20]}, {kind: "line", a: [20, 20], b: [20, 10]},
    {kind: "line", a: [-5, 0], b: [-2, 0]} // stray open tick outside board
  );
  const docA = {};
  trace(docA, edges);
  assert.ok(docA.boardShape, "stray open tick outside board does not discard doc.boardShape");
  assert.equal(docA.boardShape.contour.filter(g => g.kind === "arc").length, 4, "corner arcs retained");
  assert.equal(docA.boardShape.cutouts.length, 1, "interior cutout retained");

  // (a2) Stray horizontal dimension line strictly above board extending past both left and right edges keeps doc.boardShape.
  const docA2 = {};
  trace(docA2, [...edges.slice(0, -1), {kind: "line", a: [-5, -5], b: [55, -5]}]);
  assert.ok(docA2.boardShape, "stray horizontal line above board does not discard doc.boardShape");
  assert.equal(docA2.boardShape.cutouts.length, 1, "interior cutout retained with stray horizontal line");

  // (b) Overlapping collinear wires along bottom edge: exact horizontal, sub-micron tilt, rho bucket boundary (>256 open ends), and net-zero count change.
  const docB = {};
  trace(docB, [
    {kind: "line", a: [0, 0], b: [14, 0]},
    {kind: "line", a: [8, 0], b: [20, 0.0001]}, // slight tilt across horizontal angle boundary
    {kind: "line", a: [20, 0.0001], b: [20, 10]},
    {kind: "line", a: [20, 10], b: [0, 10]},
    {kind: "line", a: [0, 10], b: [0, 0]}
  ]);
  assert.ok(docB.boardShape && docB.outline.length >= 4, "tilted overlapping horizontal wires recover closed boardShape");
  assert.ok(Math.abs(S.area(docB.boardShape) - 200) < 0.01);

  // Net-zero segment count change after split + dedup (bottom edge splits +1, top edge full+half overlap dedups -1).
  const docB2 = {};
  trace(docB2, [
    {kind: "line", a: [0, 0], b: [14, 0]},
    {kind: "line", a: [8, 0], b: [20, 0]},
    {kind: "line", a: [20, 0], b: [20, 10]},
    {kind: "line", a: [20, 10], b: [0, 10]},
    {kind: "line", a: [10, 10], b: [0, 10]}, // redundant half overlapping top edge
    {kind: "line", a: [0, 10], b: [0, 0]}
  ]);
  assert.ok(docB2.boardShape && Math.abs(S.area(docB2.boardShape) - 200) < 1e-6, "net-zero split/dedup count change still re-links and closes");

  // Parallel overlap straddling a rho bucket boundary (y = 10.009 vs y = 10.011, tol = 0.01) with >256 open ends bypassing T-junction pass.
  const manyOpen = [
    {seg: S.line([0, 0], [20, 0]), id: "b"},
    {seg: S.line([20, 0], [20, 10.011]), id: "r"},
    {seg: S.line([20, 10.011], [6, 10.011]), id: "t1"},
    {seg: S.line([14, 10.009], [0, 10.009]), id: "t2"},
    {seg: S.line([0, 10.009], [0, 0]), id: "l"}
  ];
  for (let k = 0; k < 140; k++) manyOpen.push({seg: S.line([40 + k * 2, 0], [40 + k * 2, 1]), id: "s" + k});
  const chainedBoundary = BS.chain(manyOpen, {tolerance: 0.01});
  assert.equal(chainedBoundary.loops.length, 1, "rho bucket-boundary overlap closes even with >256 open ends");
  assert.ok(Math.abs(chainedBoundary.loops[0].area - 200.2) < 0.1);

  // (c) 0.015 mm corner rounding gap bridged automatically on import.
  const docC = {};
  const wC = trace(docC, [
    {kind: "line", a: [0, 0], b: [20, 0]},
    {kind: "line", a: [20, 0.015], b: [20, 10]},
    {kind: "line", a: [20, 10], b: [0, 10]},
    {kind: "line", a: [0, 10], b: [0, 0]}
  ]);
  assert.ok(docC.boardShape && docC.outline.length >= 4, "0.015 mm corner gap recovers closed boardShape");
  assert.ok(wC.some(m => /gap.*closed/i.test(m)), "bridged gap is reported in notes");
}

console.log("PASS fab-gerber-excellon-systemic: all 13 systemic regression groups passed");
