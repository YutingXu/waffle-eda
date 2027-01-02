"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");

require(appFile("gerber-parse.js"));
require(appFile("gerber-diff.js"));
require(appFile("zip.js"));
require(appFile("translator-table.js"));
require(appFile("translator-registry.js"));
require(appFile("drop-receiver.js"));

const P = globalThis.WaffleGerberParser;
const GD = globalThis.WaffleGerberDiff;
const D = globalThis.WaffleDrop;

// 1. Layer auto-classification across Protel/Altium, KiCad, Gerber X2, inner copper, outline, and Excellon drills
const cases = [
  ["Board.GTL", "", "gerber", {pcbLayer: "Top", group: "Copper", polarity: "Positive"}],
  ["Board.GBL", "", "gerber", {pcbLayer: "Bottom", group: "Copper", polarity: "Positive"}],
  ["Board.GTS", "", "gerber", {pcbLayer: "Top mask", group: "Soldermask", polarity: "Negative"}],
  ["Board.GBS", "", "gerber", {pcbLayer: "Bottom mask", group: "Soldermask", polarity: "Negative"}],
  ["Board.GTO", "", "gerber", {pcbLayer: "Silk", group: "Legend", polarity: "Positive"}],
  ["Board.GBO", "", "gerber", {pcbLayer: "Bottom silk", group: "Legend", polarity: "Positive"}],
  ["Board.GTP", "", "gerber", {pcbLayer: "Top paste", group: "Paste", polarity: "Positive"}],
  ["Board.GBP", "", "gerber", {pcbLayer: "Bottom paste", group: "Paste", polarity: "Positive"}],
  ["Board.GM1", "", "gerber", {pcbLayer: "Mechanical", group: "Profile", polarity: "Positive"}],
  ["Board.GKO", "", "gerber", {pcbLayer: "Mechanical", group: "Profile", polarity: "Positive"}],
  ["Board.G1", "", "gerber", {pcbLayer: "Inner 1", group: "Copper", polarity: "Positive"}],
  ["Board.G4", "", "gerber", {pcbLayer: "Inner 4", group: "Copper", polarity: "Positive"}],
  ["Board.GP1", "", "gerber", {pcbLayer: "Plane 1", group: "Copper", polarity: "Negative"}],
  ["Board.GP2", "", "gerber", {pcbLayer: "Plane 2", group: "Copper", polarity: "Negative"}],
  ["Board_pos_plane.GP1", "%TF.FilePolarity,Positive*%\n%FSLAX36Y36*%\n%MOMM*%\nM02*", null,
    {pcbLayer: "Plane 1", group: "Copper", polarity: "Positive"}],
  ["Board.GD1", "", "gerber", {pcbLayer: "Drill drawing", group: "Drillmap", polarity: "Positive"}],
  ["Board.GD2", "", "gerber", {pcbLayer: "Drill drawing", group: "Drillmap", polarity: "Positive"}],
  ["Board-In2_Cu.gbr", "", "gerber", {pcbLayer: "Inner 2", group: "Copper", polarity: "Positive"}],
  ["Board-Edge_Cuts.gbr", "", "gerber", {pcbLayer: "Mechanical", group: "Profile", polarity: "Positive"}],
  ["my_board_outline.gbr", "", "gerber", {pcbLayer: "Mechanical", group: "Profile", polarity: "Positive"}],
  ["Board-PTH.drl", "", "excellon", {pcbLayer: "Drill guide", group: "Drill", polarity: "Positive"}],
  ["Board-NPTH.xln", "", "excellon", {pcbLayer: "Drill drawing", group: "Drill", polarity: "Positive"}],
  ["x2_mask.gbr", "%TF.FileFunction,Soldermask,Top*%\n%TF.FilePolarity,Negative*%\n%FSLAX36Y36*%\n%MOMM*%\nM02*", null,
    {pcbLayer: "Top mask", group: "Soldermask", polarity: "Negative"}],
  ["x2_neg_plane.gbr", "%TF.FileFunction,Copper,L2,Inr,Plane*%\n%TF.FilePolarity,Negative*%\n%FSLAX36Y36*%\n%MOMM*%\nM02*", null,
    {pcbLayer: "Inner 1", group: "Copper", polarity: "Negative"}]
];

for (const [name, text, kind, expect] of cases) {
  const entry = text ? P.parseFile(name, text) : P.classifyLayer(name, null, kind);
  assert.equal(entry.pcbLayer, expect.pcbLayer, `${name} pcbLayer`);
  assert.equal(entry.group, expect.group, `${name} group`);
  assert.equal(entry.polarity, expect.polarity, `${name} polarity`);
}

// 2. Archive extraction: recognizes Gerbers, drills, and generic .txt Excellon while ignoring README/BOM
const SAMPLE_GBR = "%FSLAX36Y36*%\n%MOMM*%\n%LPD*%\n%ADD10C,1.0*%\nD10*\nX5000000Y5000000D03*\nM02*\n";
const SAMPLE_DRL = "M48\nMETRIC,TZ\nT01C0.800\n%\nT01\nX005000Y005000\nM30\n";
const fabZip = WaffleZip.create([
  {name: "fab/Board.GTL", data: SAMPLE_GBR},
  {name: "fab/Board.GTS", data: SAMPLE_GBR},
  {name: "fab/Board.GM1", data: SAMPLE_GBR},
  {name: "fab/holes_custom.txt", data: SAMPLE_DRL},
  {name: "fab/README.txt", data: "Order notes: 1.6mm FR4, HASL\n"},
  {name: "__MACOSX/._Board.GTL", data: SAMPLE_GBR}
]);
const extracted = P.extractArchive(fabZip);
const extractedNames = extracted.map(f => f.name).sort();
assert.deepEqual(extractedNames, [
  "fab/Board.GM1",
  "fab/Board.GTL",
  "fab/Board.GTS",
  "fab/holes_custom.txt"
], "extractArchive includes Gerbers and sniffed Excellon .txt while skipping README and __MACOSX");

assert.equal(P.isCamContent("notes.txt", "Just plain notes"), false);
assert.equal(P.isCamContent("holes_custom.txt", SAMPLE_DRL), true);
assert.equal(P.isCamContent("cam_layer.txt", SAMPLE_GBR), true);

// 2b. Strict Excellon .txt sniffing never hijacks Protel/CSV netlists, BOMs, or fab spec notes
assert.equal(P.isExcellonText("METRIC UNITS\nR1,10k,0603\n", "fab_spec.txt"), false);
assert.equal(P.isCamContent("fab_spec.txt", "METRIC UNITS\nT1,GND,C1\nM48 is a screw size\n"), false);
assert.equal(P.isExcellonText("[\nR1\n]\nT1,GND,C1\n", "netlist.txt"), false);
assert.equal(P.isCamContent("netlist.txt", "[\nR1\n]\nT1,GND,C1\n"), false);
assert.equal(P.isExcellonText("INCH,00.0000 ; imperial\nT01F00S00C0.0315\n", "drill_custom.txt"), true);
assert.equal(P.isCamContent("drill_custom.txt", "T1C.0315\n"), true);

// 2b2. CAM_DOC_IGNORE_RE uses word/delimiter boundaries so valid Excellon .txt drill names
// containing substrings like "pos"/"cpl" are accepted while real README/BOM/CPL/POS/notes are ignored
for (const drillName of [
  "PositionSensor-RoundHoles.txt",
  "ExposedPad-Plated.txt",
  "PositiveSupply_drill.txt",
  "ACPL_Isolator_PTH.txt",
  "Board-Non-Plated.txt"
]) {
  assert.equal(P.CAM_DOC_IGNORE_RE.test(drillName), false, `${drillName} must not be matched by CAM_DOC_IGNORE_RE`);
  assert.equal(P.isCamContent(drillName, SAMPLE_DRL), true, `${drillName} accepted as Excellon CAM content`);
  assert.equal(P.isExcellonText(SAMPLE_DRL, drillName), true, `${drillName} recognized as Excellon text`);
}
assert.equal(P.isCamFilename("PositionSensor-RoundHoles.txt"), true);
assert.equal(P.isCamFilename("ExposedPad-Plated.txt"), true);
assert.equal(P.isCamFilename("Board-Non-Plated.txt"), true);
assert.equal(P.isExcellonText("X005000Y005000\n", "Board-Non-Plated.txt"), true);
for (const docName of [
  "README.txt",
  "Board-all-pos.txt",
  "Board_BOM.txt",
  "Board_CPL.txt",
  "fab_notes.txt"
]) {
  assert.equal(P.CAM_DOC_IGNORE_RE.test(docName), true, `${docName} matched by CAM_DOC_IGNORE_RE`);
  assert.equal(P.isCamFilename(docName), false, `${docName} rejected by isCamFilename`);
  assert.equal(P.isCamContent(docName, SAMPLE_DRL), false, `${docName} rejected by isCamContent`);
}
const drillBoundaryZip = WaffleZip.create([
  {name: "cam/PositionSensor-RoundHoles.txt", data: SAMPLE_DRL},
  {name: "cam/ExposedPad-Plated.txt", data: SAMPLE_DRL},
  {name: "cam/PositiveSupply_drill.txt", data: SAMPLE_DRL},
  {name: "cam/ACPL_Isolator_PTH.txt", data: SAMPLE_DRL},
  {name: "cam/Board-Non-Plated.txt", data: SAMPLE_DRL},
  {name: "cam/README.txt", data: SAMPLE_DRL},
  {name: "cam/Board-all-pos.txt", data: SAMPLE_DRL},
  {name: "cam/Board_BOM.txt", data: SAMPLE_DRL},
  {name: "cam/Board_CPL.txt", data: SAMPLE_DRL},
  {name: "cam/fab_notes.txt", data: SAMPLE_DRL}
]);
assert.deepEqual(
  P.extractArchive(drillBoundaryZip).map(f => f.name).sort(),
  [
    "cam/ACPL_Isolator_PTH.txt",
    "cam/Board-Non-Plated.txt",
    "cam/ExposedPad-Plated.txt",
    "cam/PositionSensor-RoundHoles.txt",
    "cam/PositiveSupply_drill.txt"
  ],
  "extractArchive keeps valid Excellon .txt drill files and ignores doc/BOM/CPL/POS/notes .txt files"
);

// 2b3. Native File > Open does not pass #file-input's full accept list into WaffleHost.open()
const editorSource = fs.readFileSync(appFile("editor.js"), "utf8");
assert.match(editorSource, /function openFilePicker\(extensions\)\{[\s\S]{0,1200}?\bWaffleHost\.open\(extensions\)\.then/, "openFilePicker forwards extensions directly without splitting #file-input accept");

// 2c. #file-input accept attribute includes standard CAM extensions
const indexHtml = fs.readFileSync(path.resolve(__dirname, "../../app/index.html"), "utf8");
const fileInputMatch = /<input id="file-input"[^>]*accept="([^"]+)"/.exec(indexHtml);
assert.ok(fileInputMatch, "#file-input has accept attribute");
const acceptedExts = new Set(fileInputMatch[1].split(",").map(s => s.trim().toLowerCase()));
for (const ext of [".gbr", ".gtl", ".gbl", ".gts", ".gbs", ".gto", ".gbo", ".gtp", ".gbp", ".gko", ".gm1", ".gm9", ".gml", ".gd1", ".gd2", ".gp1", ".gp2", ".g1", ".g9", ".drl", ".xln", ".ncd"]) {
  assert.ok(acceptedExts.has(ext), `#file-input accept includes ${ext}`);
}

// 3. Mirror / Flip camera math in createCamView
const fakeCanvas = {clientWidth: 800, clientHeight: 600, width: 800, height: 600};
const view = P.createCamView(fakeCanvas, {referenceScale: 10});
view.restoreCamera({cx: 10, cy: 5, scale: 10});

const topScreen = view.worldToScreen([15, 5]);
assert.deepEqual(topScreen, [450, 300], "top view places +X to the right of center");
assert.deepEqual(view.screenToWorld(topScreen), [15, 5], "top view screenToWorld roundtrip");

view.setFlipped(true);
assert.equal(view.flipped(), true);
const botScreen = view.worldToScreen([15, 5]);
assert.deepEqual(botScreen, [350, 300], "bottom (mirrored) view mirrors +X to the left of center");
assert.deepEqual(view.screenToWorld(botScreen), [15, 5], "bottom view screenToWorld roundtrip");

// Matrix matches worldToScreen when flipped
if (typeof DOMMatrix === "function") {
  const mat = view.matrix(2);
  const mx = mat.a * 15 + mat.c * 5 + mat.e;
  const my = mat.b * 15 + mat.d * 5 + mat.f;
  assert.ok(Math.abs(mx - botScreen[0] * 2) < 1e-6 && Math.abs(my - botScreen[1] * 2) < 1e-6, "flipped matrix matches worldToScreen * dpr");
}

// Panning right moves the board right on screen in mirrored view too
const beforePan = view.worldToScreen([15, 5])[0];
view.pan(20, 0);
const afterPan = view.worldToScreen([15, 5])[0];
assert.ok(Math.abs((afterPan - beforePan) - 20) < 1e-6, "pan(dx>0) moves features right on screen when flipped");

// Zooming around a screen point keeps that world point fixed under cursor when flipped
const pivot = [260, 210];
const worldBeforeZoom = view.screenToWorld(pivot);
view.zoom(2, pivot);
const worldAfterZoom = view.screenToWorld(pivot);
assert.ok(
  Math.abs(worldAfterZoom[0] - worldBeforeZoom[0]) < 1e-6 &&
  Math.abs(worldAfterZoom[1] - worldBeforeZoom[1]) < 1e-6,
  "zoom keeps cursor world coordinate fixed when flipped"
);

// 4. Drop receiver accepts fabrication files & routes to open-cam
for (const name of ["top.gbr", "top.gtl", "bot.gbl", "mask.gts", "outline.gm1", "outline.gm2", "inner.g1", "plane.gp2", "drillmap.gd2", "drill.drl", "drill.xln", "drill.ncd"]) {
  assert.equal(D.fileMetadata({name, size: 128}).kind, "cam", `${name} classified as cam`);
  assert.equal(D.describe({files: [{name, size: 128}]}, {kind: "workspace"}).route, "open-cam", `${name} routes to open-cam`);
}
assert.equal(
  D.describe({files: [{name: "top.gtl", size: 64}, {name: "drill.drl", size: 64}]}, {kind: "workspace"}).route,
  "open-cam",
  "multi-file fabrication drop routes to open-cam"
);
assert.match(D.unsupportedReason("top.gbr"), /Reports › Gerber viewer/);
assert.doesNotMatch(D.unsupportedReason("top.gbr"), /Gerber Overlay/i);

// 5. Gerber Diff multi-pass pairing: unmatched Board.GM1 never steals Board.GTL
const pairs = GD.pairEntries(
  [P.parseFile("Board.GM1", SAMPLE_GBR), P.parseFile("Board.GTL", SAMPLE_GBR), P.parseFile("Board.GBL", SAMPLE_GBR)],
  [P.parseFile("Board.GTL", SAMPLE_GBR)]
);
const gm1Pair = pairs.find(p => p.aName === "Board.GM1");
const gtlPair = pairs.find(p => p.aName === "Board.GTL");
assert.equal(gm1Pair.b, null, "unmatched outline does not steal copper layer with same basename");
assert.equal(gtlPair.bName, "Board.GTL", "Top Copper pairs accurately with Top Copper");

// 6. Standalone load-order safety: viewer/diff/overlay evaluate cleanly before gerber-parse.js
const sandbox = { console, setTimeout, clearTimeout };
sandbox.globalThis = sandbox;
for (const mod of ["gerber-view.js", "gerber-diff.js", "gerber-overlay.js"]) {
  new Function("globalThis", fs.readFileSync(appFile(mod), "utf8"))(sandbox);
}
assert.ok(sandbox.WaffleGerberViewer && sandbox.WaffleGerberDiff && sandbox.WaffleGerberOverlay, "CAM UI modules load cleanly without WaffleGerberParser");

require("../support/async-suite.cjs")(async () => {
  // Suspend before mount. Replacement opens a copy with identical saved IDs.
  const board = {id:"pcb",kind:"pcb"}, source = {id:"project",documents:[board]};
  let active = source, selected = board, revision = 0, resume, opens = 0;
  for (const mod of ["kernel-host.js", "revision-record.js", "project-session.js", "gerber-parse.js"])
    new Function("globalThis", fs.readFileSync(appFile(mod), "utf8"))(sandbox);
  sandbox.WaffleNavHost = {project:()=>active, doc:()=>selected, authoredRevision:()=>revision, watchFocus:()=>()=>false};
  sandbox.WaffleLazy = {need:()=>new Promise(resolve=>{resume=resolve;})};
  sandbox.WaffleDocViews = {open(){opens++;}};
  const overlay = sandbox.WaffleGerberOverlay;
  for (const open of [()=>sandbox.WaffleGerberViewer.open({fromPcb:true}), ()=>sandbox.WaffleGerberDiff.open({vsPcb:true})]) {
    for (const change of ["none", "document", "revision", "same IDs"]) {
      active=source; selected=board; opens=0;
      const pending=open();
      if (change==="document") selected={...board,id:"other"};
      if (change==="revision") revision++;
      if (change==="same IDs") { selected={...board}; active={...source,documents:[selected]}; }
      resume();
      await pending;
      assert.equal(opens,change==="none"?1:0,change);
    }
  }
  const entry=P.parseFile("Board.GTL",SAMPLE_GBR);
  for (const change of [true,false]) {
    active=source; selected=board;
    const pending=overlay.loadRawFiles([entry]);
    if (change) { selected={...board}; active={...source,documents:[selected]}; }
    await pending;
    assert.equal(overlay.state().active,!change,"parsing cannot reactivate a replaced project's overlay");
  }
  console.log("PASS gerber-viewer-mode: classification, archives, camera, routing, diff pairing, load order and delayed CAM launches");
});
