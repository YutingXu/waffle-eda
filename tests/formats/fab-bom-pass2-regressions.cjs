"use strict";
// Pass 2 systemic regression suite for Track P2F1 (fab-outputs, bom, drawings, pdf).
// Covers all 35 Pass 2 findings with 100% synthetic designs and inputs.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const name of [
  "uuid-v7", "model", "parts", "spatial", "net-intent", "signals", "net-ties",
  "altium-rules", "component-classes", "connectivity", "pcb-pours", "pcb-appearance",
  "pcb-draw", "sch-appearance", "canvas", "zip", "vectorize", "pcb-text-rich", "pcb-text", "designator-place",
  "stackup", "impedance", "rules", "project-rules", "viastack", "board-shape",
  "board-shape-sources", "board-shape-editing", "rigid-flex", "polygon-pour",
  "drc-pours", "bom", "part-choices", "netlist", "variants", "pick-and-place",
  "fab-presets", "packages/fab-outputs/presets/jlcpcb", "fab-profiles",
  "fab-outputs", "gerber-components", "gerber-parse", "gerber-diff",
  "board-edit", "panel", "shared/encoding-crypto/vendor/zipjs-deflate",
  "odb-eda", "odb", "ipc2581", "ipc356",
  "path-record", "pdf", "drawing-fab", "drawing-templates", "drawing-views", "drawing", "print"
]) require(appFile(name + ".js"));

const isNode = typeof process !== "undefined" && Boolean(process.versions?.node);
const R = isNode ? require("../support/odb-read.cjs") : null;
const G = globalThis;
const A = G.Waffle, S = G.WaffleBoardShape, F = G.WaffleFabOutputs;
const P = G.WaffleGerberParser, GD = G.WaffleGerberDiff;
const ODB = G.WaffleODB, X = G.WaffleIPC2581, I356 = G.WaffleIPC356;
const FP = G.WaffleFabPresets, Prof = G.WaffleFabProfiles, VS = G.WaffleViaStack;
const BOM = G.WaffleBOM, PC = G.WafflePartChoices;
const DR = G.WaffleDrawing, DV = G.WaffleDrawingViews, PR = G.WafflePrint, PDF = G.WafflePDF;
const date = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));

function makeBoard(layers = 2, outline = [[0, 0], [60, 0], [60, 40], [0, 40]], items = [], library = []) {
  const proj = A.project("Pass2Synth", []);
  const doc = proj.documents.find(d => d.kind === "pcb");
  doc.name = "Board";
  doc.outline = outline;
  doc.stackup = G.WaffleStackup.normalize(G.WaffleStackup.preset(layers));
  doc.items = items;
  proj.library.push(...library);
  return {proj, doc, defs: new Map(proj.library.map(d => [d.id, d]))};
}

function buildODB(project, boardId, options = {}) {
  const data = G.WaffleODBData;
  let captured = null;
  G.WaffleODBData = {
    ...data,
    electrical(...args) {
      const writer = data.electrical(...args);
      return {
        ...writer,
        write(out, root) {
          const stats = writer.write(out, root);
          captured = out;
          return stats;
        }
      };
    }
  };
  let built;
  try {
    built = ODB.build(project, boardId, {date, ...options});
  } finally {
    G.WaffleODBData = data;
  }
  const files = new Map();
  for (const [k, v] of captured || []) {
    files.set(k, v == null ? null : typeof v === "string" ? v : new TextDecoder().decode(v));
  }
  return {built, files};
}

function make4LRigidFlex(items = [], library = []) {
  const {proj, doc, defs} = makeBoard(4, [[0, 0], [100, 0], [100, 50], [0, 50]], items, library);
  const st = doc.stackup;
  st.substacks = [{
    id: "flex", name: "Flex", flex: true,
    layers: [
      {type: "Overlay", name: "Top Overlay", thickness: 0},
      {type: "Coverlay", name: "Top Coverlay", material: "Polyimide", thickness: 0.025, dk: 3.3},
      {type: "Signal", name: "Inner 1", key: "Inner 1", thickness: 0.035},
      {type: "Dielectric", name: "Core", material: "Polyimide", thickness: 0.05, dk: 3.3},
      {type: "Signal", name: "Inner 2", key: "Inner 2", thickness: 0.035},
      {type: "Coverlay", name: "Bottom Coverlay", material: "Polyimide", thickness: 0.025, dk: 3.3},
      {type: "Overlay", name: "Bottom Overlay", thickness: 0}
    ]
  }];
  st.regions = [
    {id: "r-rigid", name: "Rigid", stack: "main", points: [[0, 0], [40, 0], [40, 50], [0, 50]]},
    {id: "r-flex", name: "Flex", stack: "flex", points: [[40, 0], [100, 0], [100, 50], [40, 50]]}
  ];
  return {proj, doc, defs};
}

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
}

// =========================================================================
// 1. ODB++ normalizeStepProfile tolerates microscopic (<1e-4 mm^2) union sliver holes (A04)
// =========================================================================
test("T01 ODB++ normalizeStepProfile tolerates micro sliver holes from backtracking outline", () => {
  const outline = [
    [0, 0], [10, 0], [10.02, 0.0005], [10.005, 0.0002], [10.015, 0.0008],
    [10.008, 0.0001], [10.03, 0], [40, 0], [40, 20], [0, 20]
  ];
  const {proj, doc} = makeBoard(2, outline);
  const {built} = buildODB(proj, doc.id);
  assert.ok(built.bytes.length > 0, "ODB++ exports clean outline with micro-backtrack sliver holes");
  if (R) R.read(built.bytes);
  // Real bowtie self-crossing outline must still be rejected.
  const bowtie = makeBoard(2, [[0, 0], [20, 20], [20, 0], [0, 20]]);
  assert.throws(() => ODB.build(bowtie.proj, bowtie.doc.id, {date}), /crosses or touches itself/i);
});

// =========================================================================
// 2. Gerber & Excellon post-arithmetic float64 overflow guard (A14, P0)
// =========================================================================
test("T02 parseGerber & parseExcellon guard all post-arithmetic float64 overflows", () => {
  const nines308 = "9".repeat(308);
  const nines307 = "9".repeat(307);
  const checkFiniteAll = parsed => {
    const finPt = p => Number.isFinite(p[0]) && Number.isFinite(p[1]);
    const checkShape = s => {
      if (s.k === "circle") assert.ok(Number.isFinite(s.x) && Number.isFinite(s.y) && Number.isFinite(s.r));
      else if (s.k === "capsule") assert.ok(Number.isFinite(s.x1) && Number.isFinite(s.y1) && Number.isFinite(s.x2) && Number.isFinite(s.y2) && Number.isFinite(s.r));
      else if (s.k === "arc") assert.ok([s.x1, s.y1, s.x2, s.y2, s.cx, s.cy, s.R, s.a0, s.da, s.r].every(Number.isFinite));
      else if (s.k === "poly") assert.ok(s.rings.every(r => r.every(finPt)));
      else if (s.k === "group") s.shapes.forEach(checkShape);
    };
    for (const s of parsed.shapes) checkShape(s);
    for (const f of parsed.flashes) { assert.ok(Number.isFinite(f.x) && Number.isFinite(f.y)); f.shapes.forEach(checkShape); }
    for (const d of parsed.draws) assert.ok(d.points.every(finPt) && Number.isFinite(d.width));
    for (const r of parsed.regions) assert.ok(r.ring.every(finPt));
    if (parsed.bbox) assert.ok(parsed.bbox.every(Number.isFinite));
  };
  const cases = [
    // G91 incremental accumulation overflow
    `%FSLAX60Y60*%\n%MOMM*%\n%ADD10C,1*%\nD10*\nG91*\nX${nines308}Y0D02*\nX${nines308}Y0D03*\nM02*\n`,
    // G75 G02 arc center overflow
    `%FSLAX60Y60*%\n%MOMM*%\n%ADD10C,1*%\nD10*\nG75*\nX${nines308}Y0D02*\nG02*\nX${nines308}Y0I${nines308}J0D01*\nM02*\n`,
    // %LS scale overflow
    `%FSLAX24Y24*%\n%MOMM*%\n%ADD10C,${nines307}*%\n%LS100*%\nD10*\nX0Y0D03*\nM02*\n`,
    // %SR translation overflow
    `%FSLAX24Y24*%\n%MOMM*%\n%ADD10C,1*%\n%SRX3Y1I${nines308}J0*%\nD10*\nX0Y0D03*\n%SR*%\nM02*\n`,
    // %MOIN * 25.4 %AD scaling overflow
    `%FSLAX24Y24*%\n%MOIN*%\n%ADD10C,${nines307}*%\nD10*\nX0Y0D03*\nM02*\n`,
    // %AB transform overflow
    `%FSLAX60Y60*%\n%MOMM*%\n%ADD10C,1*%\n%ABD11*%\nD10*\nX${nines308}Y0D03*\n%AB*%\nD11*\nX${nines308}Y0D03*\nM02*\n`,
    // Macro primitive overflow
    `%FSLAX24Y24*%\n%MOIN*%\n%AMOV*1,1,${nines307},0,0*%\n%ADD10OV*%\nD10*\nX0Y0D03*\nM02*\n`
  ];
  for (const src of cases) {
    const parsed = P.parseGerber(src);
    checkFiniteAll(parsed);
    assert.ok(parsed.warnings.length > 0, "overflow case must report a warning");
  }
  // Excellon repeat overflow
  const ex = P.parseExcellon(`M48\nMETRIC\nT1C1.0\n%\nT1\nX${nines308}.0Y0.0\nR2X${nines308}.0Y0.0\nM30\n`);
  for (const h of ex.hits) assert.ok(Number.isFinite(h.x) && Number.isFinite(h.y) && Number.isFinite(h.d));
  assert.ok(ex.warnings.length > 0);
});

// =========================================================================
// 3. Exponential %AB aperture block DAG bounded memory & runtime (A14)
// =========================================================================
test("T03 exponential %AB DAG terminates cleanly with bounded work", () => {
  const buildDag = base => {
    const lines = ["%FSLAX24Y24*%", "%MOMM*%", base];
    for (let k = 11; k <= 35; k++) {
      lines.push(`%ABD${k}*%`, `D${k - 1}*`, "X0Y0D03*", "X10000Y0D03*", "%AB*%");
    }
    lines.push("D35*", "X0Y0D03*", "M02*");
    return lines.join("\n");
  };
  for (const base of ["%ADD10C,0.1*%", "%ABD10*%\n%AB*%"]) {
    const t0 = Date.now();
    const res = P.parseGerber(buildDag(base));
    const dt = Date.now() - t0;
    assert.ok(dt < 2000, `AB DAG took ${dt}ms`);
    assert.ok(res.flashes.length <= 250000, `flashes bounded (${res.flashes.length})`);
    assert.ok(res.warnings.some(w => /flashed too often/i.test(w)), "emits block expansion warning");
  }
});

// =========================================================================
// 4. Pass 1 regression: flattenGroup large-diameter macro quadratic hang (A14)
// =========================================================================
test("T04 flatShapes on large-diameter macro group finishes fast with bounded vertices", () => {
  const src = "%FSLAX24Y24*%\n%MOMM*%\n%AMG*1,1,1000000,0,0*1,0,500000,0,0*%\n%ADD10G*%\nD10*\n" +
    Array.from({length: 50}, (_, i) => `X${i * 10000}Y0D03*`).join("\n") + "\nM02*\n";
  const t0 = Date.now();
  const parsed = P.parseGerber(src);
  const flat = P.flatShapes(parsed.shapes);
  const dt = Date.now() - t0;
  assert.ok(dt < 1000, `flatShapes took ${dt}ms`);
  assert.equal(flat.length, 50);
  for (const s of flat) {
    assert.equal(s.k, "poly");
    assert.equal(s.rings.length, 2, "outer + inner hole ring");
    assert.ok(s.rings[0].length <= 256 && s.rings[1].length <= 256);
    assert.ok(s.rings.every(r => r.every(q => Number.isFinite(q[0]) && Number.isFinite(q[1]))));
  }
});

// =========================================================================
// 5. Excellon R-repeat without selected tool runs in O(1) (A14)
// =========================================================================
test("T05 parseExcellon R-repeat with no tool selected finishes in O(1)", () => {
  const body = "M48\nMETRIC\n%\n" + "R500000X0.1Y0.1\n".repeat(1000) + "M30\n";
  const t0 = Date.now();
  const res = P.parseExcellon(body);
  const dt = Date.now() - t0;
  assert.ok(dt < 200, `Excellon R-repeat took ${dt}ms`);
  assert.equal(res.hits.length, 0);
});

// =========================================================================
// 6. extractArchive, isCamFilename & isFabCamFile keep coverlays, stiffeners, HDI drills, Eagle .G2L/.MIL (A15)
// =========================================================================
test("T06 CAM file detection retains flex films, HDI drills, and Eagle .G2L/.G15L/.MIL", () => {
  for (const fn of [
    "Board.GCT", "Board.GCB", "Board.GSTT", "Board.GSTB",
    "Board-Plated-TOP-IN1.TXT", "Board-Microvia-TOP-IN1.TXT",
    "Board-BackDrill-IN3-BOT.TXT", "Board-ViaFill-TOP-BOT.TXT",
    "Board.G2L", "Board.G15L", "Board.MIL"
  ]) {
    assert.equal(P.isCamFilename(fn), true, fn + " must be accepted by isCamFilename");
  }
  assert.equal(P.isCamFilename("Board-DrillReport.txt"), false);
  assert.equal(P.isCamFilename("Board.gbrjob"), false);
  assert.equal(P.isCamFilename("README.txt"), false);

  const minGbr = "%FSLAX36Y36*%\n%MOMM*%\n%ADD10C,0.5*%\nD10*\nX0Y0D03*\nM02*\n";
  const minDrl = "M48\nMETRIC\nT01C0.300\n%\nT01\nX0Y0\nM30\n";
  const zBytes = G.WaffleZip.create([
    {name: "board.GTL", data: minGbr},
    {name: "board.G2L", data: minGbr},
    {name: "board.G15L", data: minGbr},
    {name: "board.GBL", data: minGbr},
    {name: "board.MIL", data: minGbr},
    {name: "board.GCT", data: minGbr},
    {name: "board.GSTB", data: minGbr},
    {name: "board-Microvia-TOP-IN1.TXT", data: minDrl},
    {name: "board.top", data: minGbr},
    {name: "board-DrillReport.txt", data: "Drill Report\n"},
    {name: "board.gbrjob", data: "{}"}
  ], {date});
  const extracted = P.extractArchive(zBytes).map(f => f.name).sort();
  assert.deepEqual(extracted, [
    "board-Microvia-TOP-IN1.TXT", "board.G15L", "board.G2L", "board.GBL",
    "board.GCT", "board.GSTB", "board.GTL", "board.MIL", "board.top"
  ]);
  assert.equal(P.isFabCamFile({name: "B-Components-Top.gbr", kind: "components", content: minGbr}), true);
  assert.equal(P.isFabCamFile({name: "B.gbrjob", kind: "components", content: "{}"}), false);
  assert.equal(P.isFabCamFile({name: "B-BackDrill-IN2-BOT.TXT", kind: "drill", content: minDrl}), true);
});

// =========================================================================
// 7. Pass 1 regression: Eagle/Fusion 360 RS-274X filename classification & pairing (A15)
// =========================================================================
test("T07 Eagle/Fusion 360 RS-274X filenames classify and pair 1-to-1 with Waffle Gerbers", () => {
  const gbr = "%FSLAX36Y36*%\n%MOMM*%\n%ADD10C,0.5*%\nD10*\nX0Y0D03*\nM02*\n";
  const eagleFiles = [
    ["copper_top_l1.gbr", "Top", "Copper"],
    ["copper_inner_l2.gbr", "Inner 1", "Copper"],
    ["copper_inner_l3.gbr", "Inner 2", "Copper"],
    ["copper_bottom_l4.gbr", "Bottom", "Copper"],
    ["silkscreen_top.gbr", "Silk", "Legend"],
    ["silkscreen_bottom.gbr", "Bottom silk", "Legend"],
    ["soldermask_top.gbr", "Top mask", "Soldermask"],
    ["solderpaste_bottom.gbr", "Bottom paste", "Paste"],
    ["board.G2L", "Inner 1", "Copper"],
    ["board.MIL", "Mechanical", "Profile"],
    ["CuTop.gbr", "Top", "Copper"],
    ["SilkBottom.gbr", "Bottom silk", "Legend"]
  ];
  for (const [name, pcbLayer, group] of eagleFiles) {
    const info = P.classifyLayer(name, null, "gerber");
    assert.equal(info.pcbLayer, pcbLayer, name + " pcbLayer");
    assert.equal(info.group, group, name + " group");
  }
  assert.equal(P.classifyLayer("copper_inner2.gbr", null, "gerber").pcbLayer, "Inner 1");
  assert.equal(P.classifyLayer("copper_inner3.gbr", null, "gerber").pcbLayer, "Inner 2");

  const setA = ["copper_top_l1.gbr", "copper_inner_l2.gbr", "copper_inner_l3.gbr", "copper_bottom_l4.gbr", "silkscreen_top.gbr", "silkscreen_bottom.gbr"]
    .map(n => P.parseFile(n, gbr));
  const setB = ["board.GTL", "board.G1", "board.G2", "board.GBL", "board.GTO", "board.GBO"]
    .map(n => P.parseFile(n, gbr));
  const pairs = GD.pairEntries(setA, setB);
  assert.equal(pairs.length, 6);
  assert.deepEqual(
    pairs.map(p => [p.aName, p.bName]),
    [
      ["copper_top_l1.gbr", "board.GTL"],
      ["copper_inner_l2.gbr", "board.G1"],
      ["copper_inner_l3.gbr", "board.G2"],
      ["copper_bottom_l4.gbr", "board.GBL"],
      ["silkscreen_top.gbr", "board.GTO"],
      ["silkscreen_bottom.gbr", "board.GBO"]
    ]
  );
});

// =========================================================================
// 8. WaffleGerberDiff.pairEntries never cross-pairs coverlays/stiffeners/Other or HDI drills (A15)
// =========================================================================
test("T08 pairEntries preserves coverlay/stiffener/Other and HDI drill span identity", () => {
  const gbr = ff => `%TF.FileFunction,${ff}*%\n%FSLAX36Y36*%\n%MOMM*%\nM02*\n`;
  const a1 = [
    P.parseFile("B.GCT", gbr("Other,CoverlayTop")),
    P.parseFile("B.GCB", gbr("Other,CoverlayBot")),
    P.parseFile("B.GSTB", gbr("Other,StiffenerBot"))
  ];
  const b1 = [...a1].reverse();
  const pairs1 = GD.pairEntries(a1, b1);
  assert.deepEqual(pairs1.map(p => [p.aName, p.bName]), [["B.GCT", "B.GCT"], ["B.GCB", "B.GCB"], ["B.GSTB", "B.GSTB"]]);

  const drl = ff => `M48\n; #@! TF.FileFunction,${ff}\nMETRIC\nT01C0.200\n%\nT01\nX0Y0\nM30\n`;
  const a2 = [
    P.parseFile("B-Microvia-TOP-IN1.TXT", drl("Plated,1,2,Blind,Drill")),
    P.parseFile("B-Plated.TXT", drl("Plated,1,4,PTH"))
  ];
  const b2 = [...a2].reverse();
  const pairs2 = GD.pairEntries(a2, b2);
  assert.deepEqual(pairs2.map(p => [p.aName, p.bName]), [
    ["B-Microvia-TOP-IN1.TXT", "B-Microvia-TOP-IN1.TXT"],
    ["B-Plated.TXT", "B-Plated.TXT"]
  ]);
  // Unmatched blind drill must never cross-pair with PTH drill
  const pairs3 = GD.pairEntries([a2[0]], [a2[1]]);
  assert.equal(pairs3.length, 2);
  assert.equal(pairs3[0].b, null);
});

// =========================================================================
// 9. layerOf preserves L<n> inner copper index on X2 .gbr and strips Hatched (A15)
// =========================================================================
test("T09 layerOf preserves inner layer index for X2 .gbr and handles Hatched", () => {
  const mk = ff => `%TF.FileFunction,${ff}*%\n%FSLAX36Y36*%\n%MOMM*%\nM02*\n`;
  assert.equal(P.parseFile("a-In1_Cu.gbr", mk("Copper,L2,Inr,Plane")).layer, "Copper,Inner1");
  assert.equal(P.parseFile("a-In2_Cu.gbr", mk("Copper,L3,Inr,Signal")).layer, "Copper,Inner2");
  assert.equal(P.parseFile("a-In3_Cu.gbr", mk("Copper,L4,Inr,Hatched")).layer, "Copper,Inner3");
});

// =========================================================================
// 10. .gbrjob ProjectId strips control characters to match X3 %TF.ProjectId (A15)
// =========================================================================
test("T10 .gbrjob GeneralSpecs.ProjectId strips control chars matching X3 %TF.ProjectId", () => {
  const {proj, doc} = makeBoard(2);
  doc.name = "Board\x07Name\nRev";
  const built = F.build(proj, doc, {date, x3: true, revision: "R1\n\x02"});
  const job = JSON.parse(built.files.find(f => f.name.endsWith(".gbrjob")).content);
  assert.equal(job.GeneralSpecs.ProjectId.Name, "BoardNameRev");
  assert.equal(job.GeneralSpecs.ProjectId.Revision, "R1");
  const compTop = built.files.find(f => f.name.endsWith("-Components-Top.gbr"));
  if (compTop) {
    const parsed = P.parseGerber(compTop.content);
    const [pName, , pRev] = parsed.attributes.file[".ProjectId"].split(",");
    assert.equal(pName, job.GeneralSpecs.ProjectId.Name);
    assert.equal(pRev, job.GeneralSpecs.ProjectId.Revision);
  }
});

// =========================================================================
// 11. WaffleFabProfiles.ofBoard & ofHouse resolve JLCPCB FPC presets & enforce ViaStack checks (A16)
// =========================================================================
test("T11 WaffleFabProfiles resolves FPC presets for ofBoard, ofHouse, and ViaStack.check", () => {
  const {proj, doc, defs} = makeBoard(2);
  FP.apply(proj, doc, "jlcpcb-2l-fpc", {defs});
  doc.items.push({id: "v1", kind: "via", x: 10, y: 10, diameter: 0.6, drill: 0.3, viaInPad: true});
  const ob = Prof.ofBoard(doc);
  assert.ok(ob && ob.id === "jlcpcb-2l-fpc", "ofBoard resolves jlcpcb-2l-fpc");
  assert.equal(ob.viaInPad, false);
  const oh = Prof.ofHouse(doc, "JLCPCB", defs);
  assert.ok(oh && oh.id === "jlcpcb-2l-fpc", "ofHouse resolves jlcpcb-2l-fpc");
  const checks = VS.check(doc, defs, {project: proj});
  assert.ok(checks.some(c => c.code === "capability"), "ViaStack.check flags disallowed viaInPad on FPC");
});

// =========================================================================
// 12. WaffleFabProfiles.ruleRecords preserves pthRing on user profiles (A16)
// =========================================================================
test("T12 user profile preserves pthRing across fromBoard -> applyProfile -> install -> fromBoard", () => {
  const a = makeBoard(4);
  FP.apply(a.proj, a.doc, "jlcpcb-4l", {defs: a.defs});
  const saved = Prof.fromBoard(a.doc, "Custom4L", {project: a.proj});
  assert.equal(saved.pthRing, 0.15);
  const b = makeBoard(4);
  const res = Prof.applyProfile(b.doc, saved, {project: b.proj});
  Prof.install(b.doc, res, b.proj);
  const padRule = G.WaffleRules.query(b.doc, "annularRing", {kind: "pad", net: "", layer: "Multi"}, {project: b.proj});
  assert.equal(padRule.min, 0.15, "pad-scoped annularRing preserves pthRing");
  const saved2 = Prof.fromBoard(b.doc, "Custom4L2", {project: b.proj});
  assert.equal(saved2.pthRing, 0.15, "round-trip fromBoard retains pthRing");
});

// =========================================================================
// 13. WaffleFabProfiles.compare pthRing ignores Mechanical NPTH, checks padStack mid ring & 0mm breakout (A16)
// =========================================================================
test("T13 compare pthRing ignores Mechanical NPTH, checks inner padStack ring & 0mm breakout", () => {
  // (a) Mechanical NPTH hole -> 0 pthRing warnings
  const bA = makeBoard(4, undefined, [{id: "p1", kind: "pad", x: 10, y: 10, w: 2.0, h: 2.0, drill: 1.8, layer: "Mechanical"}]);
  const cA = Prof.compare(bA.doc, "jlcpcb-4l", {defs: bA.defs, project: bA.proj});
  assert.ok(!cA.capability.some(m => /plated component hole/i.test(m.text)), "Mechanical NPTH not flagged as PTH");

  // (b) Inner-layer padStack mid ring 0.05 mm < 0.15 mm -> flagged
  const bB = makeBoard(4, undefined, [{
    id: "p2", kind: "pad", number: "1", x: 10, y: 10, w: 2.0, h: 2.0, drill: 1.0, layer: "Multi", plated: true,
    stackMode: "tmb", padStack: {Top: {w: 2.0, h: 2.0}, Mid: {w: 1.1, h: 1.1}, Bottom: {w: 2.0, h: 2.0}}
  }]);
  const cB = Prof.compare(bB.doc, "jlcpcb-4l", {defs: bB.defs, project: bB.proj});
  assert.ok(cB.capability.some(m => /plated component hole/i.test(m.text)), "inner padStack 0.05mm ring flagged");

  // (c) Explicitly plated 0mm breakout pad -> flagged
  const bC = makeBoard(4, undefined, [{id: "p3", kind: "pad", number: "1", x: 10, y: 10, w: 1.0, h: 1.0, drill: 1.0, layer: "Multi", plated: true}]);
  const cC = Prof.compare(bC.doc, "jlcpcb-4l", {defs: bC.defs, project: bC.proj});
  assert.ok(cC.capability.some(m => /plated component hole/i.test(m.text)), "explicitly plated 0mm breakout flagged");
});

// =========================================================================
// 14. WaffleFabProfiles.edgeCheck checks internal boardShape cutouts (A16)
// =========================================================================
test("T14 edgeCheck catches copper violating clearance to internal board cutout", () => {
  const {doc, defs} = makeBoard(2, [[0, 0], [60, 0], [60, 40], [0, 40]], [
    {id: "t1", kind: "track", layer: "Top", width: 0.2, points: [[24.85, 16], [24.85, 24]]}
  ]);
  const line = (a, b) => ({kind: "line", a, b});
  doc.boardShape = {
    version: 1,
    contour: [line([0, 0], [60, 0]), line([60, 0], [60, 40]), line([60, 40], [0, 40]), line([0, 40], [0, 0])],
    cutouts: [[line([25, 15], [35, 15]), line([35, 15], [35, 25]), line([35, 25], [25, 25]), line([25, 25], [25, 15])]]
  };
  const issues = Prof.edgeCheck(doc, defs, 0.2);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].id, "t1");
  assert.ok(issues[0].actual < 0.1);
});

// =========================================================================
// 15. Pass 1 regression: sub-LSB collapsed slots agree across .TXT, DrillReport & .GD1 (A16)
// =========================================================================
test("T15 sub-LSB collapsed slot agrees across Excellon .TXT, DrillReport, and GD1", () => {
  const {proj, doc} = makeBoard(2, undefined, [
    {id: "p1", kind: "pad", number: "1", x: 20, y: 20, w: 2.0, h: 2.0, drill: 1.0, slotLength: 1.00005, layer: "Multi", plated: true}
  ]);
  const built = F.build(proj, doc, {date, drillUnits: "mm", drillFormat: "3:3"});
  const drl = built.files.find(f => f.name.endsWith("-Plated.TXT")).content;
  const rep = built.files.find(f => f.name.endsWith("-DrillReport.txt")).content;
  assert.ok(!drl.includes("G85"), "Excellon collapses sub-LSB slot to round hit");
  assert.ok(!/1\.000 x 1\.000 slot/.test(rep), "DrillReport does not list degenerate 1.000 x 1.000 slot");
});

// =========================================================================
// 16. Excellon omits ; #@! TF.* / TA.* when options.x2 === false (A16)
// =========================================================================
test("T16 drill() omits Gerber X2 comment attributes when options.x2 === false", () => {
  const {proj, doc} = makeBoard(2, undefined, [
    {id: "v1", kind: "via", x: 10, y: 10, diameter: 0.6, drill: 0.3, ipc4761: "VII"},
    {id: "p1", kind: "pad", number: "1", x: 20, y: 10, w: 1.6, h: 1.6, drill: 0.8, layer: "Multi", plated: true}
  ]);
  const built = F.build(proj, doc, {date, x2: false});
  const drl = built.files.find(f => f.name.endsWith("-Plated.TXT")).content;
  assert.ok(!/; #@! TF\./.test(drl), "no TF attributes when x2:false");
  assert.ok(!/; #@! TA\./.test(drl), "no TA attributes when x2:false");
  assert.ok(/;TYPE=PLATED/.test(drl), "plain Excellon metadata preserved");
});

// =========================================================================
// 17. High-coordinate ODB++ shifted BigInt shoelace area & winding (A17)
// =========================================================================
test("T17 ODB++ shifted shoelace prevents 53-bit overflow at high coordinates (1850, 1850)", () => {
  const ox = 1850, oy = 1850;
  const {proj, doc} = makeBoard(2, [[ox, oy], [ox + 20, oy], [ox + 20, oy + 20], [ox, oy + 20]], [
    // Collinear zero-area polygon
    {id: "g-zero", kind: "graphic", layer: "Top", fill: true, closed: true, points: [[ox + 2, oy + 2], [ox + 5, oy + 5], [ox + 8, oy + 8]]},
    // Tiny valid triangle (0.01 mm x 0.005 mm)
    {id: "g-tiny", kind: "graphic", layer: "Top", fill: true, closed: true, points: [[ox + 10, oy + 10], [ox + 10.01, oy + 10], [ox + 10, oy + 10.005]]}
  ]);
  const {built, files} = buildODB(proj, doc.id, {origin: "absolute"});
  if (R) R.read(built.bytes);
  const topFeat = files.get("steps/pcb/layers/top/features") || "";
  assert.equal((topFeat.match(/^OB /gm) || []).length, 1, "zero-area dropped, tiny valid triangle kept");
});

// =========================================================================
// 18. Offset padStack lands in ODB++ eda/data, cadnet, and PKG PINs (A17)
// =========================================================================
test("T18 offset padStack lands link FID C to SNT TOP and avoid duplicate cadnet points", () => {
  const def = {
    id: "off-def", name: "OffsetPart", prefix: "U",
    footprint: {
      name: "FP_OFF",
      pads: [
        {
          number: "1", x: 0, y: 0, w: 1.6, h: 1.6, drill: 0.8, layer: "Multi", plated: true,
          stackMode: "tmb",
          padStack: {
            Top: {w: 3.2, h: 1.6, x: 0.8, y: 0, shape: "obround"},
            Mid: {w: 1.6, h: 1.6, x: 0, y: 0, shape: "circle"},
            Bottom: {w: 3.2, h: 1.6, x: 0.8, y: 0, shape: "obround"}
          }
        },
        {
          number: "2", x: 5, y: 0, w: 1.0, h: 1.0, drill: 0, layer: "Top",
          stackMode: "full",
          padStack: {Top: {w: 2.0, h: 1.2, x: 5.5, y: 0.5, shape: "rect"}}
        }
      ],
      shapes: []
    }
  };
  const {proj, doc} = makeBoard(4, undefined, [
    {id: "u1", kind: "part", def: "off-def", ref: "U1", value: "OFF", x: 20, y: 20, angle: 0, layer: "Top", pinNets: {"1": "N1", "2": "N2"}}
  ], [def]);
  const {built, files} = buildODB(proj, doc.id);
  if (R) R.read(built.bytes);
  const eda = files.get("steps/pcb/eda/data");
  assert.ok(!/SNT TRC/.test(eda), "no offset pad copper leaked into SNT TRC");
  const cadnet = files.get("steps/pcb/netlists/cadnet/netlist");
  const pts = cadnet.split("\n").filter(l => /^\d+ /.test(l));
  assert.equal(pts.length, 2, "exactly 1 B point for PTH + 1 T point for SMD (no 3x PTH duplicates)");
  assert.ok(pts.some(l => / B /.test(l)), "PTH emitted as single B point");
  assert.ok(pts.some(l => / T /.test(l)), "SMD emitted as single T point");
  const compTop = files.get("steps/pcb/layers/comp_+_top/components");
  const smdTopLine = compTop.split("\n").find(l => /^TOP 1 /.test(l));
  const smdCadLine = pts.find(l => / T /.test(l));
  const topXY = smdTopLine.split(" ").slice(2, 4).join(" ");
  const cadXY = smdCadLine.split(" ").slice(2, 4).join(" ");
  assert.equal(topXY, cadXY, "SMD TOP coordinate agrees with cadnet coordinate");
});

// =========================================================================
// 19. Rigid-flex ODB++ cadnet includes flex substack through-vias/pads & flex outer SMD (A17)
// =========================================================================
test("T19 ODB++ rigid-flex cadnet retains flex substack vias/pads and classifies Inner 1 SMD as T", () => {
  const flexDef = {
    id: "flex-part", name: "FlexPart", prefix: "J",
    footprint: {
      name: "FP_FLEX",
      pads: [
        {number: "1", x: 0, y: 0, w: 1.4, h: 1.4, drill: 0.6, layer: "Multi", fromLayer: "Inner 1", toLayer: "Inner 2", plated: true},
        {number: "2", x: 4, y: 0, w: 1.2, h: 1.2, drill: 0, layer: "Inner 1"}
      ],
      shapes: []
    }
  };
  const {proj, doc} = make4LRigidFlex([
    {id: "v-flex", kind: "via", x: 60, y: 25, diameter: 0.6, drill: 0.3, fromLayer: "Inner 1", toLayer: "Inner 2", net: "SIG1"},
    {id: "j1", kind: "part", def: "flex-part", ref: "J1", value: "CONN", x: 75, y: 25, angle: 0, layer: "Top", pinNets: {"1": "SIG1", "2": "SIG2"}}
  ], [flexDef]);
  const {built, files} = buildODB(proj, doc.id);
  if (R) R.read(built.bytes);
  const cadnet = files.get("steps/pcb/netlists/cadnet/netlist");
  const pts = cadnet.split("\n").filter(l => /^\d+ /.test(l));
  assert.equal(pts.length, 3, "flex via, flex THT pad, and flex Inner 1 SMD pad all present in cadnet");
  assert.equal(pts.filter(l => / B /.test(l)).length, 2, "flex via and flex pad are B contacts");
  assert.equal(pts.filter(l => / T /.test(l)).length, 1, "flex Inner 1 SMD pad is T contact, not I");
});

// =========================================================================
// 20. Sub-grid-radius stroked circle in ODB++ emits P flash, not zero-radius A arc (A17)
// =========================================================================
test("T20 sub-grid stroked circle emits P pad flash instead of invalid zero-radius arc", () => {
  const def = {
    id: "micro-c", name: "MicroCircle", prefix: "M",
    footprint: {name: "FP_MC", pads: [], shapes: [{kind: "circle", layer: "Silk", x: 5, y: 5, r: 0.0000004, width: 0.15}]}
  };
  const {proj, doc} = makeBoard(2, undefined, [
    {id: "m1", kind: "part", def: "micro-c", ref: "M1", value: "", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {}}
  ], [def]);
  for (const units of ["mm", "in"]) {
    const {built, files} = buildODB(proj, doc.id, {units});
    if (R) R.read(built.bytes);
    const silk = files.get("steps/pcb/layers/silk_top/features") || "";
    assert.ok(!/^A /m.test(silk), `no zero-radius A arc (${units})`);
    assert.ok(/^P /m.test(silk), `emitted as P flash (${units})`);
  }
});

// =========================================================================
// 21. Untrimmed pin.number in ODB++ binds FIDs to SNT TOP (A17)
// =========================================================================
test("T21 untrimmed pin.number binds copper and drill FIDs to SNT TOP", () => {
  const def = {
    id: "ws-pin", name: "WsPin", prefix: "P",
    footprint: {name: "FP_WS", pads: [{number: " 1 ", x: 0, y: 0, w: 1.6, h: 1.6, drill: 0.8, layer: "Multi", plated: true}], shapes: []}
  };
  const {proj, doc} = makeBoard(2, undefined, [
    {id: "p1", kind: "part", def: "ws-pin", ref: "P1", value: "HDR", x: 20, y: 20, angle: 0, layer: "Top", pinNets: {" 1 ": "SIG", "1": "SIG"}}
  ], [def]);
  const {built, files} = buildODB(proj, doc.id);
  if (R) R.read(built.bytes);
  const eda = files.get("steps/pcb/eda/data");
  assert.ok(!/SNT TRC/.test(eda), "no FIDs leaked into SNT TRC for whitespace pin number");
  assert.ok(/SNT TOP T 0 0\nFID /.test(eda), "SNT TOP has attached FIDs");
});

// =========================================================================
// 22. Collapsed positive outer ring in ODB++ does not emit stray negative holes (A17)
// =========================================================================
test("T22 collapsed sub-grid outer ring emits no orphan negative hole surface or FID C", () => {
  const {proj, doc} = makeBoard(2, undefined, []);
  const model = F.analyse(proj, doc.id);
  model.layers.get("Top").push({
    t: "region", net: "GND",
    points: [[10, 10], [10 + 1e-7, 10], [10, 10 + 1e-7]],
    holes: [[[20, 20], [22, 20], [22, 22], [20, 22]]]
  });
  const {built, files} = buildODB(proj, doc.id, {model});
  if (R) R.read(built.bytes);
  const topFeat = files.get("steps/pcb/layers/top/features") || "";
  assert.ok(!/^S N /m.test(topFeat), "no stray S N surface when outer ring collapses");
  const eda = files.get("steps/pcb/eda/data") || "";
  assert.ok(!/SNT PLN/.test(eda), "no FID C attached to collapsed region");
});

// =========================================================================
// 23. IPC-D-356 keeps SMD pad coincident with same-pin plated drilled pad (A18)
// =========================================================================
test("T23 IPC-D-356 emits both 317 drilled pad and 327 coincident SMD thermal pad", () => {
  const qfn = {
    id: "qfn-ep", name: "QFN", prefix: "U",
    footprint: {
      name: "QFN_EP",
      pads: [
        {number: "EP", x: 0, y: 0, w: 0.6, h: 0.6, drill: 0.35, layer: "Multi", plated: true},
        {number: "EP", x: 0, y: 0, w: 3.2, h: 3.2, drill: 0, layer: "Top"}
      ],
      shapes: []
    }
  };
  const {proj, doc} = makeBoard(2, undefined, [
    {id: "u1", kind: "part", def: "qfn-ep", ref: "U1", value: "IC", x: 20, y: 20, angle: 0, layer: "Top", pinNets: {EP: "GND"}}
  ], [qfn]);
  const out = I356.build(proj, doc.id, {date});
  const lines = out.content.split(/\r?\n/);
  assert.ok(lines.some(l => l.startsWith("317") && l.includes("U1") && l.includes("EP")), "317 thermal via-pad emitted");
  assert.ok(lines.some(l => l.startsWith("327") && l.includes("U1") && l.includes("EP")), "327 coincident SMD thermal pad emitted");
});

// =========================================================================
// 24. IPC-D-356 classifies rigid-flex outer inner vias/pads as through (A00), not buried (A18)
// =========================================================================
test("T24 IPC-D-356 classifies flex substack Inner 1..Inner 2 via as A00 through and keeps with includeBuriedVias:false", () => {
  const {proj, doc} = make4LRigidFlex([
    {id: "v1", kind: "via", x: 65, y: 25, diameter: 0.6, drill: 0.3, fromLayer: "Inner 1", toLayer: "Inner 2", net: "SIG"}
  ]);
  const out = I356.build(proj, doc.id, {date, tentVias: false, includeBuriedVias: false});
  const viaLine = out.content.split(/\r?\n/).find(l => /^317/.test(l) && l.includes("VIA"));
  assert.ok(viaLine, "exposed flex via kept as 317 when includeBuriedVias:false");
  assert.ok(viaLine.includes("A00"), "exposed flex via has A00 dual-side access");
  // Without coverlay over the flex zone, the via is exposed on both sides (S0)
  const bare = make4LRigidFlex([
    {id: "v1", kind: "via", x: 65, y: 25, diameter: 0.6, drill: 0.3, fromLayer: "Inner 1", toLayer: "Inner 2", net: "SIG"}
  ]);
  bare.doc.stackup.substacks[0].layers = bare.doc.stackup.substacks[0].layers.filter(l => l.type !== "Coverlay");
  const outBare = I356.build(bare.proj, bare.doc.id, {date, tentVias: false, includeBuriedVias: false});
  const bareLine = outBare.content.split(/\r?\n/).find(l => /^317/.test(l) && l.includes("VIA"));
  assert.ok(bareLine && bareLine.includes("A00") && bareLine.includes("S0"), `bare flex via emits A00 S0, got: ${bareLine}`);
});

// =========================================================================
// 25. IPC-D-356 findPadFlashOnLayer does not cross-pollute same-(ref,pin) pads (A18)
// =========================================================================
test("T25 IPC-D-356 findPadFlashOnLayer does not fall back to unrelated same-(ref,pin) pad", () => {
  const conn = {
    id: "sh-conn", name: "ShieldConn", prefix: "J",
    footprint: {
      name: "FP_SH",
      pads: [
        {
          number: "SH", x: 0, y: 0, w: 1.6, h: 1.6, drill: 0.8, layer: "Multi", plated: true,
          stackMode: "full",
          padStack: {Top: {w: 1.6, h: 1.6}, Mid: {w: 1.2, h: 1.2}, Bottom: {w: 0, h: 0}},
          maskExpansion: -10
        },
        {number: "SH", x: 12, y: 0, w: 3.0, h: 2.0, drill: 0, layer: "Bottom"}
      ],
      shapes: []
    }
  };
  const {proj, doc} = makeBoard(4, undefined, [
    {id: "j1", kind: "part", def: "sh-conn", ref: "J1", value: "CONN", x: 20, y: 20, angle: 0, layer: "Top", pinNets: {SH: "GND"}}
  ], [conn]);
  const out = I356.build(proj, doc.id, {date});
  const thtLine = out.content.split(/\r?\n/).find(l => l.startsWith("317") && l.includes("J1"));
  assert.ok(thtLine, "317 record emitted");
  assert.ok(thtLine.includes("S3"), `tented THT pad must emit S3, got: ${thtLine}`);
});

// =========================================================================
// 26. IPC-2581 escapes CR/LF/TAB in XML attributes (A18)
// =========================================================================
test("T26 IPC-2581 escapes CR/LF/TAB in XML attributes preventing normalization collisions", () => {
  const rDef = {
    id: "r-esc", name: "Res", prefix: "R", description: "Line1\nLine2\tTab",
    footprint: {name: "R0603", pads: [{number: "1", x: -0.5, y: 0, w: 0.6, h: 0.8, layer: "Top"}, {number: "2", x: 0.5, y: 0, w: 0.6, h: 0.8, layer: "Top"}], shapes: []}
  };
  const {proj, doc} = makeBoard(2, undefined, [
    {id: "r1", kind: "part", def: "r-esc", ref: "R1\nA", value: "10k\t1%", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "NET\nLINE", "2": "GND"}},
    {id: "r2", kind: "part", def: "r-esc", ref: "R1 A", value: "10k 1%", x: 20, y: 10, angle: 0, layer: "Top", pinNets: {"1": "NET LINE", "2": "GND"}}
  ], [rDef]);
  const out = X.build(proj, doc.id, {date});
  assert.ok(out.content.includes("refDes=\"R1&#xA;A\""), "LF escaped as &#xA; in refDes");
  assert.ok(out.content.includes("name=\"NET&#xA;LINE\""), "LF escaped as &#xA; in LogicalNet name");
  assert.ok(out.content.includes("Line1&#xA;Line2&#x9;Tab"), "LF and TAB escaped in description");
  assert.ok(out.content.includes("10k&#x9;1%"), "TAB escaped in value");
  assert.deepEqual(X.check(out.content).errors, []);
});

// =========================================================================
// 27. IPC-2581 excludes paste-only, off-stack, and landless NPTH pads from Package/BOM/LogicalNet (A18)
// =========================================================================
test("T27 IPC-2581 excludes non-copper, off-stack, and landless NPTH pads from Package/BOM/LogicalNet", () => {
  const def = {
    id: "mixed-pads", name: "MixedPads", prefix: "U",
    footprint: {
      name: "FP_MIX",
      pads: [
        {number: "1", x: -2, y: 0, w: 1, h: 1, layer: "Top"},
        {number: "2", x: 2, y: 0, w: 1, h: 1, layer: "Top"},
        {number: "", x: 0, y: 0, w: 1.5, h: 1.5, layer: "Top paste"},
        {number: "3", x: 0, y: 2, w: 1, h: 1, layer: "Inner 1"},
        {number: "", x: 0, y: -2, w: 1.2, h: 1.2, drill: 1.2, plated: false, layer: "Multi"}
      ],
      shapes: []
    }
  };
  const {proj, doc} = makeBoard(2, undefined, [
    {id: "u1", kind: "part", def: "mixed-pads", ref: "U1", value: "IC", x: 20, y: 20, angle: 0, layer: "Top", pinNets: {"1": "N1", "2": "N2", "3": "GHOST"}}
  ], [def]);
  const out = X.build(proj, doc.id, {date});
  assert.deepEqual(X.check(out.content).errors, []);
  const pinMatches = out.content.match(/<Pin number=/g) || [];
  assert.equal(pinMatches.length, 2, "only 2 electrical copper pins emitted in Package");
  assert.ok(out.content.includes("pinCount=\"2\""), "BOM pinCount is 2, not 5");
  assert.ok(!out.content.includes("name=\"GHOST\""), "off-stack pad net omitted from LogicalNet");
});

// =========================================================================
// 28. IPC-2581 resolvePadPin disambiguates coincident QFN pads & stacked duplicate refs (A18)
// =========================================================================
test("T28 IPC-2581 disambiguates coincident QFN pads and stacked duplicate-ref components", () => {
  const qfn = {
    id: "qfn-dup", name: "QFN", prefix: "U",
    footprint: {
      name: "QFN_COINC",
      pads: [
        {number: "EP", x: 0, y: 0, w: 0.6, h: 0.6, drill: 0.35, layer: "Multi", plated: true},
        {number: "EP", x: 0, y: 0, w: 3.2, h: 3.2, drill: 0, layer: "Top"}
      ],
      shapes: []
    }
  };
  const alt = {
    id: "alt-fp", name: "Alt", prefix: "J",
    footprint: {name: "FP_ALT", pads: [{number: "1", x: 0, y: 0, w: 1.5, h: 1.5, layer: "Top"}], shapes: []}
  };
  const {proj, doc} = makeBoard(2, undefined, [
    {id: "u1", kind: "part", def: "qfn-dup", ref: "U1", value: "IC", x: 15, y: 15, angle: 0, layer: "Top", pinNets: {EP: "GND"}},
    {id: "j1a", kind: "part", def: "alt-fp", ref: "J1", value: "A", x: 35, y: 15, angle: 0, layer: "Top", pinNets: {"1": "SIG"}},
    {id: "j1b", kind: "part", def: "alt-fp", ref: "J1", value: "B", x: 35, y: 15, angle: 0, layer: "Top", pinNets: {"1": "SIG"}}
  ], [qfn, alt]);
  const out = X.build(proj, doc.id, {date});
  assert.deepEqual(X.check(out.content).errors, []);
  const topFeat = /<LayerFeature layerRef="TOP"[\s\S]*?<\/LayerFeature>/.exec(out.content)?.[0] || "";
  assert.ok(topFeat.includes("<PinRef componentRef=\"U1\" pin=\"EP\"/>"), "TOP Pad EP linked");
  assert.ok(topFeat.includes("<PinRef componentRef=\"U1\" pin=\"EP'\"/>"), "TOP Pad EP' linked");
  assert.ok(topFeat.includes("<PinRef componentRef=\"J1\" pin=\"1\"/>"), "TOP Pad J1 linked");
  assert.ok(topFeat.includes("<PinRef componentRef=\"J1_2\" pin=\"1\"/>"), "TOP Pad J1_2 linked");
});

// =========================================================================
// 29. IPC-2581 near-zero Xform rotation & degenerate collinear package outline (A18)
// =========================================================================
test("T29 IPC-2581 avoids rotation=360/0 and zero-area collinear package outlines", () => {
  const smd = {
    id: "r-ang", name: "Res", prefix: "R",
    footprint: {name: "R1", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, angle: 1e-5, layer: "Top"}], shapes: []}
  };
  const logo = {
    id: "collinear-logo", name: "Logo", prefix: "G",
    footprint: {name: "LINE_LOGO", pads: [], shapes: [{kind: "path", layer: "Silk", points: [[0, 0], [5, 0]], width: 0.15}]}
  };
  const {proj, doc} = makeBoard(2, undefined, [
    {id: "r1", kind: "part", def: "r-ang", ref: "R1", value: "1k", x: 10, y: 10, angle: -1e-5, layer: "Top", pinNets: {}},
    {id: "r2", kind: "part", def: "r-ang", ref: "R2", value: "1k", x: 20, y: 10, angle: 180.00001, layer: "Bottom", pinNets: {}},
    {id: "g1", kind: "part", def: "collinear-logo", ref: "G1", value: "", x: 30, y: 10, angle: 0, layer: "Top", pinNets: {}}
  ], [smd, logo]);
  const out = X.build(proj, doc.id, {date});
  assert.deepEqual(X.check(out.content).errors, []);
  assert.ok(!/rotation="360"/.test(out.content), "never emits rotation=360");
  assert.ok(!/rotation="0"/.test(out.content), "never emits redundant rotation=0");
  const logoPkg = /<Package name="LINE_LOGO"[\s\S]*?<\/Package>/.exec(out.content)?.[0] || "";
  const ys = [...logoPkg.matchAll(/y="([^"]+)"/g)].map(m => +m[1]);
  assert.ok(Math.max(...ys) - Math.min(...ys) > 0, "collinear 0-pad package outline has non-zero height");
});

// =========================================================================
// 30. Pass 1 regression (P0): BOM keeps physical LDOs/regulators whose pins are all Power (A19)
// =========================================================================
test("T30 BOM keeps physical LDOs with all-power symbol pins while excluding virtual/#PWR symbols", () => {
  const proj = G.WaffleParts.example();
  const [sch, brd] = proj.documents;
  const ldoDef = {
    id: "ldo-sot223", name: "LDO_3V3", prefix: "U",
    symbol: {
      pins: [
        {number: "1", x: 0, y: 0, electrical: 7},
        {number: "2", x: 10, y: 0, electrical: 7, kicadElectrical: "power_out"},
        {number: "3", x: 0, y: 5, electrical: 7}
      ],
      shapes: []
    },
    footprint: {
      name: "SOT-223",
      pads: [
        {number: "1", x: -2.3, y: 0, w: 1.0, h: 2.0, layer: "Top"},
        {number: "2", x: 0, y: 0, w: 1.0, h: 2.0, layer: "Top"},
        {number: "3", x: 2.3, y: 0, w: 1.0, h: 2.0, layer: "Top"}
      ],
      shapes: []
    }
  };
  const pwrDef = {
    id: "pwr-sym", name: "GND", prefix: "#PWR",
    symbol: {pins: [{number: "1", x: 0, y: 0, electrical: 7}], shapes: []}
  };
  proj.library.push(ldoDef, pwrDef);
  sch.items.push(
    {id: "s-ldo", kind: "part", def: "ldo-sot223", ref: "U10", value: "AMS1117-3.3", x: 10, y: 10, angle: 0, link: "lk-ldo", pinNets: {}},
    {id: "s-pwr", kind: "part", def: "pwr-sym", ref: "#PWR99", value: "GND", x: 20, y: 10, angle: 0, virtual: true, pinNets: {}}
  );
  brd.items.push(
    {id: "b-ldo", kind: "part", def: "ldo-sot223", ref: "U10", value: "AMS1117-3.3", x: 25, y: 15, angle: 0, layer: "Top", link: "lk-ldo", pinNets: {}}
  );
  for (const source of ["schematic", "pcb"]) {
    const col = BOM.collect(proj, {source});
    assert.ok(col.parts.some(p => p.ref === "U10"), source + " BOM must include physical LDO U10");
    assert.ok(!col.parts.some(p => p.ref === "#PWR99"), source + " BOM must exclude #PWR99");
  }
});

// =========================================================================
// 31. BOM planEdit/applyChanges persist sourcing edits on items with partChoices (A19)
// =========================================================================
test("T31 BOM planEdit/applyChanges persist sourcing edits with stored partChoices", () => {
  const proj = G.WaffleParts.example();
  const [sch] = proj.documents;
  const r1 = sch.items.find(i => i.kind === "part" && i.ref === "R1");
  PC.set(r1, [{mpn: "OLD-MPN", manufacturer: "OldMfr", status: "preferred"}]);
  let col = BOM.collect(proj, {source: "schematic"});
  let entry = col.parts.find(p => p.ref === "R1");
  BOM.applyChanges(proj, BOM.planEdit([entry], "mpn", "NEW-MPN"));
  col = BOM.collect(proj, {source: "schematic"});
  assert.equal(col.parts.find(p => p.ref === "R1").mpn, "NEW-MPN");

  // Simultaneous supplier + supplierPn edit (as bom-ui.js 'Use' button does)
  entry = col.parts.find(p => p.ref === "R1");
  BOM.applyChanges(proj, [...BOM.planEdit([entry], "supplier", "DigiKey"), ...BOM.planEdit([entry], "supplierPn", "DK-123")]);
  col = BOM.collect(proj, {source: "schematic"});
  entry = col.parts.find(p => p.ref === "R1");
  assert.equal(entry.supplier, "DigiKey");
  assert.equal(entry.supplierPn, "DK-123");

  // All do-not-use item partChoices: editing MPN promotes/adds a preferred choice
  PC.set(r1, [{mpn: "BAD-MPN", manufacturer: "BadMfr", status: "do-not-use"}]);
  col = BOM.collect(proj, {source: "schematic"});
  entry = col.parts.find(p => p.ref === "R1");
  assert.equal(entry.mpn, "");
  BOM.applyChanges(proj, BOM.planEdit([entry], "mpn", "GOOD-MPN"));
  col = BOM.collect(proj, {source: "schematic"});
  assert.equal(col.parts.find(p => p.ref === "R1").mpn, "GOOD-MPN");

  // Manufacturer edit matching an existing alternate promotes it without creating duplicates
  PC.set(r1, [
    {mpn: "DUP-1", manufacturer: "MfrA", supplier: "SupA", status: "preferred"},
    {mpn: "DUP-1", manufacturer: "MfrB", supplier: "SupB", status: "alternate"}
  ]);
  col = BOM.collect(proj, {source: "schematic"});
  entry = col.parts.find(p => p.ref === "R1");
  BOM.applyChanges(proj, BOM.planEdit([entry], "manufacturer", "MfrB"));
  assert.doesNotThrow(() => PC.validate(r1.partChoices), "manufacturer edit produces valid non-duplicate partChoices");
  col = BOM.collect(proj, {source: "schematic"});
  entry = col.parts.find(p => p.ref === "R1");
  assert.equal(entry.manufacturer, "MfrB");
  assert.equal(entry.supplier, "SupB");

  // Batching MPN clear + supplier edit in one applyChanges call does not crash
  PC.set(r1, [{mpn: "ONLY-1", manufacturer: "MfrA", status: "preferred"}]);
  col = BOM.collect(proj, {source: "schematic"});
  entry = col.parts.find(p => p.ref === "R1");
  BOM.applyChanges(proj, [...BOM.planEdit([entry], "mpn", ""), ...BOM.planEdit([entry], "supplier", "Mouser")]);
  assert.equal(r1.partChoices, undefined, "clearing sole MPN removes partChoices without throwing");
  col = BOM.collect(proj, {source: "schematic"});
  assert.equal(col.parts.find(p => p.ref === "R1").supplier, "Mouser");

  // Batching MPN promotion + supplier edit in either order updates the promoted primary cleanly
  for (const reverse of [false, true]) {
    PC.set(r1, [
      {mpn: "DNU-0", manufacturer: "MfrA", status: "do-not-use"},
      {mpn: "PRI-1", manufacturer: "MfrA", supplier: "OldSup", status: "preferred"},
      {mpn: "ALT-2", manufacturer: "MfrA", supplier: "AltSup", status: "alternate"}
    ]);
    col = BOM.collect(proj, {source: "schematic"});
    entry = col.parts.find(p => p.ref === "R1");
    const mpnEd = BOM.planEdit([entry], "mpn", "ALT-2");
    const supEd = BOM.planEdit([entry], "supplier", "NewSup");
    BOM.applyChanges(proj, reverse ? [...supEd, ...mpnEd] : [...mpnEd, ...supEd]);
    assert.doesNotThrow(() => PC.validate(r1.partChoices));
    col = BOM.collect(proj, {source: "schematic"});
    entry = col.parts.find(p => p.ref === "R1");
    assert.equal(entry.mpn, "ALT-2");
    assert.equal(entry.supplier, "NewSup");
    assert.equal(r1.partChoices.find(c => c.mpn === "DNU-0").supplier, undefined, "DNU entry untouched");
    assert.equal(r1.partChoices.find(c => c.mpn === "PRI-1").supplier, "OldSup", "demoted entry keeps original supplier");
  }

  // Raw partChoices lacking id with non-sequential rank still accept sourcing edits
  r1.partChoices = [{mpn: "LEGACY-1", supplier: "OldSup", rank: 5, status: "preferred"}];
  col = BOM.collect(proj, {source: "schematic"});
  entry = col.parts.find(p => p.ref === "R1");
  BOM.applyChanges(proj, BOM.planEdit([entry], "supplier", "LegacyNewSup"));
  col = BOM.collect(proj, {source: "schematic"});
  assert.equal(col.parts.find(p => p.ref === "R1").supplier, "LegacyNewSup");

  // Def-level all do-not-use must not wipe explicit instance-level parameter override
  const r2 = sch.items.find(i => i.kind === "part" && i.ref === "R2");
  if (r2) {
    const def2 = proj.library.find(d => d.id === r2.def);
    delete r2.partChoices;
    PC.set(def2, [{mpn: "DEF-BAD", status: "do-not-use"}], {syncPrimary: false});
    r2.parameters = {...(r2.parameters || {}), MPN: "INST-OVERRIDE"};
    col = BOM.collect(proj, {source: "schematic"});
    assert.equal(col.parts.find(p => p.ref === "R2").mpn, "INST-OVERRIDE");
  }
});

// =========================================================================
// 32. Print drill drawing paginates >34 rows and includes Details column (A19)
// =========================================================================
test("T32 Print drill drawing paginates 42 drill sizes and emits backdrill/slot Details", () => {
  const items = [];
  for (let i = 0; i < 42; i++) {
    const d = +(0.20 + i * 0.05).toFixed(2);
    items.push({id: "h" + i, kind: "pad", number: String(i + 1), x: 5 + (i % 10) * 5, y: 5 + Math.floor(i / 10) * 5, w: d + 0.4, h: d + 0.4, drill: d, layer: "Multi", plated: true});
  }
  items.push(
    {id: "sl1", kind: "pad", number: "S1", x: 50, y: 30, w: 3.0, h: 1.8, drill: 1.0, slotLength: 2.4, slotAngle: 45, layer: "Multi", plated: true},
    {id: "bd1", kind: "via", x: 55, y: 35, diameter: 0.9, drill: 0.3, backdrill: {from: "bottom", toLayer: "Inner 1", stubMax: 0.2, diameter: 0.55}}
  );
  const {proj, doc} = makeBoard(4, [[0, 0], [65, 0], [65, 45], [0, 45]], items);
  const built = PR.build(proj, {documents: [doc.id], layerSets: ["drill"], paper: "A4", date});
  assert.ok(built.pages.length >= 2, "42+ drill rows paginate onto continuation pages");
  const allText = built.pages.flatMap(p => p.list.filter(op => op.k === "t").map(op => op.u)).join("\n");
  for (let i = 0; i < 42; i++) {
    const dStr = (0.20 + i * 0.05).toFixed(3);
    assert.ok(allText.includes(dStr), `drill size ${dStr} present across paginated pages`);
  }
  assert.ok(allText.includes("45°"), "slot angle detail emitted");
  assert.ok(/Stop L2.*stub/.test(allText), "backdrill stop/stub detail emitted");
});

// =========================================================================
// 33. Drawings section view intersects slots as capsules & clips blind/buried vias to Z-span (A19)
// =========================================================================
test("T33 Drawing section view cuts slots as capsules and clips partial-span vias to Z-span", () => {
  const {proj, doc} = makeBoard(4, [[0, 0], [60, 0], [60, 30], [0, 30]], [
    {id: "v-blind", kind: "via", x: 20, y: 15, diameter: 0.7, drill: 0.4, fromLayer: "Top", toLayer: "Inner 1"},
    {id: "v-buried", kind: "via", x: 30, y: 15, diameter: 0.7, drill: 0.4, fromLayer: "Inner 1", toLayer: "Inner 2"},
    {id: "p-slot", kind: "pad", number: "1", x: 45, y: 15, w: 4.5, h: 2.0, drill: 1.0, slotLength: 3.5, slotAngle: 0, layer: "Multi", plated: true}
  ]);
  const drw = DR.create(proj, {board: doc.id, name: "SecTest", date});
  const boardView = drw.drawing.views.find(v => v.type === "board");
  const res = DR.apply(proj, drw, [{op: "add_view", type: "section", parent: boardView.id, a: [0, 15], b: [60, 15], x: 30, y: 200}]);
  const secView = drw.drawing.views.find(v => v.id === res[0].id);
  const ctx = DR.contextFor(proj, drw, {date});
  const sec = DV.sectionOf(secView, ctx);
  const slotCut = sec.cuts.find(c => Math.abs((c.t0 + c.t1) / 2 - 45) < 0.1);
  assert.ok(slotCut, "slot cut found");
  assert.ok(Math.abs((slotCut.t1 - slotCut.t0) - 3.5) < 1e-4, `slot cut width is 3.5mm, got ${slotCut.t1 - slotCut.t0}`);
  assert.equal(slotCut.through, true);
  const blindCut = sec.cuts.find(c => Math.abs((c.t0 + c.t1) / 2 - 20) < 0.1);
  const buriedCut = sec.cuts.find(c => Math.abs((c.t0 + c.t1) / 2 - 30) < 0.1);
  assert.equal(blindCut.through, false);
  assert.ok(blindCut.z0 === 0 && blindCut.z1 < sec.T, "blind via clipped to top..Inner 1");
  assert.equal(buriedCut.through, false);
  assert.ok(buriedCut.z0 > 0 && buriedCut.z1 < sec.T, "buried via clipped to Inner 1..Inner 2");
  // Neither blind nor buried via splits full-thickness S.solid at x=20 or x=30
  assert.ok(sec.solid.some(([s0, s1]) => s0 < 19 && s1 > 31), "partial vias do not punch through S.solid");
});

// =========================================================================
// 34. WaffleFabOutputs.assembly() skips thermalVia pads (A19)
// =========================================================================
test("T34 WaffleFabOutputs.assembly skips thermalVia pads in SVG and fallback bbox", () => {
  const def = {
    id: "tv-part", name: "TvPart", prefix: "U",
    footprint: {
      name: "FP_TV",
      pads: [
        {number: "1", x: -1, y: 0, w: 0.8, h: 0.8, layer: "Top"},
        {number: "2", x: 1, y: 0, w: 0.8, h: 0.8, layer: "Top"},
        {number: "T", thermalVia: true, x: 5, y: 0, w: 0.6, h: 0.6, drill: 0.3, layer: "Multi", plated: true}
      ],
      shapes: []
    }
  };
  const {proj, doc} = makeBoard(2, undefined, [
    {id: "u1", kind: "part", def: "tv-part", ref: "U1", value: "IC", x: 20, y: 20, angle: 0, layer: "Top", pinNets: {}}
  ], [def]);
  const model = F.analyse(proj, doc.id);
  const svg = F.assembly(model, "Top", F.settle({date})).content;
  const padsBlock = /<g id="pads"[^>]*>([\s\S]*?)<\/g>/.exec(svg)?.[1] || "";
  const padPolys = padsBlock.match(/<polygon|<path/g) || [];
  assert.equal(padPolys.length, 2, "thermalVia pad excluded from <g id='pads'>");
});

// =========================================================================
// 35. PDF/SVG coordinate formatter guards extreme finite coordinates (A19)
// =========================================================================
test("T35 WafflePDF document and svg never emit Infinity for extreme finite coords", () => {
  const rec = PDF.recorder(200, 200);
  rec.ctx.beginPath();
  rec.ctx.moveTo(1e307, 10);
  rec.ctx.lineTo(10, 10);
  rec.ctx.stroke();
  // Also test raw pre-recorded path and text ops directly against PDF.document() and PDF.svg()
  const rawList = [
    {k: "p", d: [0, 1e307, 10, 1, 10, 10], c: [0, 0, 0, 1], a: 1, w: 1, cap: "butt", join: "miter", clip: null},
    {k: "t", f: "H", s: "Hi", u: "Hi", m: [10, 0, 0, 10, 1e305, 10], c: [0, 0, 0, 1], a: 1, sw: 0, clip: null}
  ];
  for (const list of [rec.list, rawList]) {
    const doc = PDF.document({compress: false});
    doc.page(200, 200, list);
    const pdfText = new TextDecoder("latin1").decode(doc.bytes({compress: false}));
    assert.ok(!/\bInfinity\b|\bNaN\b/.test(pdfText), "PDF stream has no Infinity/NaN");
    const svgText = PDF.svg(200, 200, list);
    assert.ok(!/\bInfinity\b|\bNaN\b/.test(svgText), "SVG has no Infinity/NaN");
  }
});

console.log(`PASS fab-bom-pass2-regressions (${passed}/35 Pass 2 systemic regressions verified)`);
