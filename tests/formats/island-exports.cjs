"use strict";
// A cutout with an island is stored as one outline that is cut in to the island, with the void and the island beside it
// (boardShape.cutoutRegions). KiCad, EAGLE and EasyEDA files hold two closed loops and no line between them; IDF and IDX
// have one outline for each cutout. The void and the island come back from every one of them.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
for (const n of ["model", "sch-objects", "hierarchy", "spatial", "board-shape", "board-shape-sources", "net-intent", "signals", "altium-rules", "altium-ids", "component-classes",
  "query", "pcb-appearance", "pcb-draw", "pcb-pours", "stackup", "viastack", "rules", "project-rules", "polygon-pour", "pcb-text-rich", "pcb-text", "rigid-flex", "flex-fold", "zip",
  "variants", "bom", "erc", "sexpr", "source-file", "pcb-import", "import-formats", "import-kicad", "import-eagle", "import-easyeda-log", "import-easyeda", "import-link", "io", "altium-rule-conversion", "import-rules",
  "translator-table", "translator-registry", "translator-provenance", "translator-adapters", "translator-manufacturing", "translators", "kicad-export", "kicad-schematic", "export-eagle",
  "export-easyeda", "export-easyeda-standard", "export-easyeda-pro", "mcad-xml", "mcad", "mcad-idx", "mcad-idf", "format-2-codec", "format-2-units", "format-2-values", "format-2-model"]) require(require("../support/app-source-paths.cjs").appFile(n + ".js"));
const T = WaffleTranslators, S = WaffleBoardShape, enc = new TextEncoder(), sink = {add() {}};
const project = JSON.parse(fs.readFileSync(path.join(__dirname, "../fixtures/compat/projects/v1.5-altium-geometry.waffle"), "utf8"));
const doc = project.documents.find(d => d.kind === "pcb"), shape = doc.boardShape, region = S.cutoutRegion(shape, 0), area = c => Math.abs(S.signedArea(c));
// As pcb-import.js stores it.
shape.cutouts = [S.orient(WaffleBoardShapeSources.cutInContours(region.contour, region.cutouts), false)];
region.sig = S.signature(S.flattenContour(shape.cutouts[0]));
assert.ok(shape.cutouts[0].length > region.contour.length && S.islandNote(S.fresh(doc)));
// The board has one cutout, `wider` mm² larger than the void, and the island in it, cut in to it.
function kept(d, name, wider = 0) {
  const now = S.fresh(d), r = now && S.cutoutRegion(now, 0), near = (a, b) => Math.abs(a - b) < .02 * b;
  assert.ok(now?.cutouts.length === 1 && r?.cutouts.length === 1, name + " keeps the void and the island");
  assert.ok(near(area(r.contour), area(region.contour) + wider) && near(area(r.cutouts[0]), area(region.cutouts[0])), name + " keeps their sizes");
  assert.ok(near(area(now.cutouts[0]), area(r.contour) - area(r.cutouts[0])), name + " keeps the island's material");
}
for (const [name, files] of Object.entries({
  KiCad: [{name: "b.kicad_pcb", text: WaffleKiCad.exportBoard(project, doc).content}],
  EAGLE: WaffleEagleExport.export(project, {}, sink).files,
  "EasyEDA Standard": WaffleEasyEDAExport.export(project, {edition: "standard"}, sink).files,
  "EasyEDA Pro": WaffleEasyEDAExport.export(project, {edition: "pro"}, sink).files
})) {
  const back = T.import(files.map(f => ({name: f.name, bytes: f.bytes || enc.encode(f.text)})), {source_rules: "use"});
  kept(back.model.documents.find(d => d.kind === "pcb"), name);
  assert.doesNotMatch(JSON.stringify(back.report), /inside a cutout/, name);
}
// IDF and IDX say what becomes of the island. A project of before the cut in has the void alone beside the record. A change
// set without the board says nothing.
const date = "2026-01-01T00:00:00Z", board = structuredClone(project), old = structuredClone(project), boardOf = p => p.documents.find(d => d.kind === "pcb");
Object.assign(boardOf(old).boardShape, {cutouts: [region.contour]});
boardOf(old).boardShape.cutoutRegions[0].sig = S.signature(S.flattenContour(region.contour));
for (const p of [board, old]) {
  const says = /Islands in cutouts are joined/, d = boardOf(p), told = r => assert.match(r.problems.map(x => x.message).join("\n"), says);
  for (const id of ["idf", "idx"]) assert.match(T.export(id, p, {date}).report.notes.join("\n"), says);
  told(WaffleIDF.write(p, d, {date})); told(WaffleIDX.baseline(p, d, {date}));
  d.items.push({id: "hole", kind: "pad", hole: true, x: 3, y: 3, w: 1, h: 1, drill: 1, shape: "circle", net: ""});
  const added = WaffleIDX.changes(p, d, {date, record: false});
  assert.ok(added.stats.added === 1 && !added.stats.changed && !added.problems.length, "a hole alone");
  S.apply(d, S.translate(S.fresh(d), 1, 0));
  told(WaffleIDX.changes(p, d, {date, record: false}));
}
// A cutout that the mechanical design makes larger keeps its island; one that comes back without it says so.
for (const [name, before] of [["IDF", board], ["IDX", board], ["IDF", old], ["IDX", old]]) {
  const p = structuredClone(before), d = boardOf(p), M = WaffleMCAD, [x0, y0, , y1] = S.contourBounds(region.contour);
  const read = () => name === "IDF" ? WaffleIDF.read(WaffleIDF.write(p, d, {date}).emn.text) : WaffleIDX.read(WaffleIDX.baseline(p, d, {date}).text);
  const boardChange = design => M.compare(p, d, design).find(c => c.kind === "outline");
  assert.equal(boardChange(read()), undefined, name + " changes nothing");
  // The file's coordinates start at the board's origin.
  const empty = read(), grown = read(), dx = Math.min(...empty.board.outline.map(q => q[0])), dy = Math.min(...empty.board.outline.map(q => q[1]));
  const cut = b => b.cutouts.findIndex(c => Math.min(...c.map(q => q[0])) === x0 + dx);
  for (const {board: b} of [empty, grown]) { b.cutouts = [b.cutouts[cut(b)]]; b.cutoutContours = undefined; }
  empty.board.cutouts = [S.flattenContour(region.contour).map(q => [q[0] + dx, q[1] + dy])];
  grown.board.cutouts = [grown.board.cutouts[0].map(q => q[0] === x0 + dx ? [q[0] - .5, q[1]] : q)];
  grown.board.cutouts[0].push(...grown.board.cutouts[0].splice(0, 6)); // another start point
  assert.match(boardChange(empty).label, /1 cutout, 1 island removed/);
  const change = boardChange(grown);
  assert.ok(change && !/removed/.test(change.label), name + " offers the change");
  M.apply(p, d, change); kept(d, name + " after a change", .5 * (y1 - y0));
}
console.log("PASS a cutout with an island in KiCad, EAGLE, EasyEDA, IDF and IDX");
