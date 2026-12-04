"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

require(appFile("gerber-parse.js"));
require(appFile("gerber-diff.js"));
require(appFile("zip.js"));
require(appFile("sexpr.js"));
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
  ["Board.GM1", "", "gerber", {pcbLayer: "Mechanical 1", group: "Profile", polarity: "Positive"}],
  ["Board.GKO", "", "gerber", {pcbLayer: "Mechanical 1", group: "Profile", polarity: "Positive"}],
  ["Board.G1", "", "gerber", {pcbLayer: "Inner 1", group: "Copper", polarity: "Positive"}],
  ["Board.G4", "", "gerber", {pcbLayer: "Inner 4", group: "Copper", polarity: "Positive"}],
  ["Board-In2_Cu.gbr", "", "gerber", {pcbLayer: "Inner 2", group: "Copper", polarity: "Positive"}],
  ["Board-Edge_Cuts.gbr", "", "gerber", {pcbLayer: "Mechanical 1", group: "Profile", polarity: "Positive"}],
  ["my_board_outline.gbr", "", "gerber", {pcbLayer: "Mechanical 1", group: "Profile", polarity: "Positive"}],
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
for (const name of ["top.gbr", "top.gtl", "bot.gbl", "mask.gts", "outline.gm1", "outline.gm2", "inner.g1", "drill.drl", "drill.xln"]) {
  assert.equal(D.fileMetadata({name, size: 128}).kind, "cam", `${name} classified as cam`);
  assert.equal(D.describe({files: [{name, size: 128}]}, {kind: "workspace"}).route, "open-cam", `${name} routes to open-cam`);
}
assert.equal(
  D.describe({files: [{name: "top.gtl", size: 64}, {name: "drill.drl", size: 64}]}, {kind: "workspace"}).route,
  "open-cam",
  "multi-file fabrication drop routes to open-cam"
);
assert.match(D.unsupportedReason("top.gbr"), /Gerber Viewer/i);

// 5. Gerber Diff multi-pass pairing: unmatched Board.GM1 never steals Board.GTL
const pairs = GD.pairEntries(
  [P.parseFile("Board.GM1", SAMPLE_GBR), P.parseFile("Board.GTL", SAMPLE_GBR), P.parseFile("Board.GBL", SAMPLE_GBR)],
  [P.parseFile("Board.GTL", SAMPLE_GBR)]
);
const gm1Pair = pairs.find(p => p.aName === "Board.GM1");
const gtlPair = pairs.find(p => p.aName === "Board.GTL");
assert.equal(gm1Pair.b, null, "unmatched outline does not steal copper layer with same basename");
assert.equal(gtlPair.bName, "Board.GTL", "Top Copper pairs accurately with Top Copper");

console.log("PASS gerber-viewer-mode unit tests: classification, archive sniffing, mirror/flip camera, drop routing, and diff pairing");
