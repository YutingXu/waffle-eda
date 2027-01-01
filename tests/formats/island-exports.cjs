"use strict";
// A cutout with an island is stored as one outline that is cut in to the island, with the void and the island beside it
// (boardShape.cutoutRegions). KiCad, EAGLE and EasyEDA files hold two closed loops and no line between them: the void is
// there when the file is read back, and the readers say that they leave the island out.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
for (const n of ["model", "sch-objects", "hierarchy", "spatial", "board-shape", "board-shape-sources", "net-intent", "signals", "altium-rules", "altium-ids", "component-classes",
  "query", "pcb-appearance", "pcb-draw", "pcb-pours", "stackup", "viastack", "rules", "project-rules", "polygon-pour", "pcb-text-rich", "pcb-text", "rigid-flex", "flex-fold", "zip",
  "variants", "bom", "erc", "sexpr", "source-file", "pcb-import", "import-formats", "import-kicad", "import-eagle", "import-easyeda-log", "import-easyeda", "import-easyeda-pro", "import-link", "io", "altium-rule-conversion", "import-rules",
  "translator-table", "translator-registry", "translator-provenance", "translator-adapters", "translator-manufacturing", "translators", "kicad-export", "kicad-schematic", "export-eagle",
  "export-easyeda", "export-easyeda-standard", "export-easyeda-pro", "mcad-xml", "mcad", "mcad-idx", "mcad-idf", "format-2-codec", "format-2-units", "format-2-values", "format-2-model"]) require(require("../support/app-source-paths.cjs").appFile(n + ".js"));
const T = WaffleTranslators, S = WaffleBoardShape, enc = new TextEncoder(), sink = {add() {}};
const project = JSON.parse(fs.readFileSync(path.join(__dirname, "../fixtures/compat/projects/v1.5-altium-geometry.waffle"), "utf8"));
const doc = project.documents.find(d => d.kind === "pcb"), shape = doc.boardShape, region = S.cutoutRegion(shape, 0), area = c => Math.abs(S.signedArea(c));
// As pcb-import.js stores it.
shape.cutouts = [S.orient(WaffleBoardShapeSources.cutInContours(region.contour, region.cutouts), false)];
region.sig = S.signature(S.flattenContour(shape.cutouts[0]));
assert.ok(shape.cutouts[0].length > region.contour.length && S.islandNote(S.fresh(doc)));
for (const [name, files] of Object.entries({
  KiCad: [{name: "b.kicad_pcb", text: WaffleKiCad.exportBoard(project, doc).content}],
  EAGLE: WaffleEagleExport.export(project, {}, sink).files,
  "EasyEDA Standard": WaffleEasyEDAExport.export(project, {edition: "standard"}, sink).files,
  "EasyEDA Pro": WaffleEasyEDAExport.export(project, {edition: "pro"}, sink).files
})) {
  const back = T.import(files.map(f => ({name: f.name, bytes: f.bytes || enc.encode(f.text)})), {source_rules: "use"});
  const cutouts = back.model.documents.find(d => d.kind === "pcb").boardShape.cutouts;
  assert.equal(cutouts.length, 1, name + " keeps the void");
  assert.ok(Math.abs(area(cutouts[0]) - area(region.contour)) < .02 * area(region.contour), name + " keeps the size of the void");
  assert.match(JSON.stringify(back.report), /islands are not supported/, name + " says that the island is left out");
}
// IDF, IDX and IPC-2581 have one outline for each cutout and say what becomes of the island. A project of before the cut in
// has the void alone. A change set without the board says nothing.
const date = "2026-01-01T00:00:00Z", board = structuredClone(project), old = structuredClone(project), boardOf = p => p.documents.find(d => d.kind === "pcb");
Object.assign(boardOf(old).boardShape, {cutouts: [region.contour]});
boardOf(old).boardShape.cutoutRegions[0].sig = S.signature(S.flattenContour(region.contour));
for (const [p, says] of [[board, /Islands in cutouts are joined/], [old, /Islands in cutouts are left out/]]) {
  const d = boardOf(p), told = r => assert.match(r.problems.map(x => x.message).join("\n"), says);
  for (const id of ["idf", "idx"]) assert.match(T.export(id, p, {date}).report.notes.join("\n"), says);
  told(WaffleIDF.write(p, d, {date})); told(WaffleIDX.baseline(p, d, {date}));
  d.items.push({id: "hole", kind: "pad", hole: true, x: 3, y: 3, w: 1, h: 1, drill: 1, shape: "circle", net: ""});
  const added = WaffleIDX.changes(p, d, {date, record: false});
  assert.ok(added.stats.added === 1 && !added.stats.changed && !added.problems.length, "a hole alone");
  S.apply(d, S.translate(S.fresh(d), 1, 0));
  told(WaffleIDX.changes(p, d, {date, record: false}));
}
console.log("PASS a cutout with an island in KiCad, EAGLE, EasyEDA, IDF and IDX");
