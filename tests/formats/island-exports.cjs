"use strict";
// A cutout with an island is stored as one outline that is cut in to the island, with the void and the island beside it
// (boardShape.cutoutRegions). KiCad, EAGLE and EasyEDA files hold two closed loops and no line between them; IDF and IDX
// have one outline for each cutout. The void and the island come back from every one of them.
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
// Islands through file after file, on a board made of closed loops.
{
  const M = WaffleMCAD, rect = (x0, y0, x1, y1) => S.polySegments([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], true), circle = r => [S.arc([20, 20], r, 0, 0, true)];
  const made = loops => {
    const d = Waffle.sheet("pcb", "b"), r = S.shapeFromLoops(loops.map(contour => ({contour, area: area(contour)})).sort((a, b) => b.area - a.area), "x");
    S.apply(d, r.shape, "x");
    return {d, p: {version: 1, name: "p", documents: [d], library: []}, warnings: r.warnings};
  };
  const board = rect(0, 0, 60, 50), islands = d => S.cutoutRegion(S.fresh(d), 0)?.cutouts.length || 0;
  const files = {IDF: (p, d) => WaffleIDF.read(WaffleIDF.write(p, d, {date}).emn.text), IDX: (p, d) => WaffleIDX.read(WaffleIDX.baseline(p, d, {date}).text)};
  const outline = (p, d, design) => M.compare(p, d, design).find(c => c.kind === "outline");
  const moved = (design, points = c => c) => { design.board.cutouts = design.board.cutouts.map(c => points(c).map(([x, y]) => [x + .5, y])); design.board.cutoutContours = undefined; return design; };
  for (const [name, read] of Object.entries(files)) {
    // One arc of 360 degrees is a whole loop in the board, and a part of the line in the file.
    const {d, p} = made([board, circle(15), circle(3)]), want = Math.PI * (15 * 15 - 3 * 3), held = read(p, d).board.cutouts[0];
    assert.ok(Math.abs(area(S.polySegments(held, true)) - want) < .01 * want, name + " has the round island");
    assert.equal(outline(p, d, read(p, d)), undefined, name + " changes nothing");
    for (let n = 1; n <= 3; n++) { M.apply(p, d, outline(p, d, moved(read(p, d)))); assert.equal(islands(d), 1, name + " keeps the island in update " + n); assert.equal(outline(p, d, read(p, d)), undefined); }
    // A tool merges the line to the island with the island's own edge.
    const q = made([board, rect(5, 5, 35, 35), rect(18, 18, 22, 22)]), straight = c => c.filter((b, i) => { const a = c.at(i - 1), e = c[(i + 1) % c.length]; return (b[0] - a[0]) * (e[1] - b[1]) !== (b[1] - a[1]) * (e[0] - b[0]) || (b[0] - a[0]) * (e[0] - b[0]) + (b[1] - a[1]) * (e[1] - b[1]) < 0; });
    const sent = read(q.p, q.d), change = outline(q.p, q.d, moved(sent, straight));
    assert.ok(!/removed/.test(change.label)); M.apply(q.p, q.d, change); assert.equal(islands(q.d), 1, name + " finds the island on a merged line");
    sent.board.cutouts = []; assert.match(outline(q.p, q.d, sent).label, /\(0 cutouts\)$/);
  }
  // A STEP file has the island as a body of its own. A proposal of before the cut in has the cutout alone on both sides.
  const {d, p} = made([board, rect(5, 5, 35, 35), rect(18, 18, 22, 22)]), design = files.IDF(p, d), void_ = [[5, 5], [35, 5], [35, 35], [5, 35]];
  const flip = design.board.cutouts[0].some(q => q[1] < 0) ? -1 : 1, alone = [void_.map(([x, y]) => [x, y * flip])];
  design.board.cutouts = alone; design.board.cutoutContours = undefined;
  assert.match(outline(p, d, design).label, /island removed/);
  assert.equal(outline(p, d, {...design, source: "step"}), undefined, "STEP");
  const wide = d.outline.map(([x, y]) => [x === 60 ? 62 : x, y]);
  M.apply(p, d, {kind: "outline", before: {outline: d.outline, cutouts: alone}, after: {outline: wide, cutouts: alone}});
  assert.equal(islands(d), 1, "an older proposal leaves the island");
  const two = made([board, rect(5, 5, 35, 35), rect(18, 18, 22, 22), rect(40, 5, 50, 15)]), less = files.IDF(two.p, two.d);
  less.board.cutouts = alone; less.board.cutoutContours = undefined;
  assert.match(outline(two.p, two.d, less).label, /\(1 cutout, 1 island removed\)/);
  assert.match(outline(two.p, two.d, {...less, source: "step", board: {...less.board, cutouts: alone.map(c => c.map(([x, y]) => [x + 1, y]))}}).label, /1 island would go: islands are not read/);
  // The cutout is moved so far that the place of its island is outside it, and one with an island is filled in beside a C-shaped island.
  const far = files.IDF(two.p, two.d); far.board.cutouts = [alone[0].map(([x, y]) => [x + 18, y]), ...far.board.cutouts.slice(1)]; far.board.cutoutContours = undefined;
  assert.match(outline(two.p, two.d, far).label, /1 island removed/);
  const c = [[10, 10], [30, 10], [30, 14], [14, 14], [14, 26], [30, 26], [30, 30], [10, 30]].map((p, i, l) => S.line(p, l[(i + 1) % l.length]));
  const both = made([board, rect(5, 5, 35, 35), c, rect(40, 5, 55, 20), rect(45, 10, 50, 15)]), filled = files.IDF(both.p, both.d);
  assert.equal(filled.board.cutouts.length, 2);
  filled.board.cutouts = filled.board.cutouts.filter(r => Math.min(...r.map(p => p[0])) < 20); filled.board.cutoutContours = undefined;
  assert.doesNotMatch(outline(both.p, both.d, filled).label, /island/);
  // Two cutouts become one without their islands.
  const pair = made([board, rect(5, 5, 20, 20), rect(10, 10, 14, 14), rect(25, 5, 40, 20), rect(30, 10, 34, 14)]), one = files.IDF(pair.p, pair.d);
  one.board.cutouts = [[[5, 5], [40, 5], [40, 20], [5, 20]]]; one.board.cutoutContours = undefined;
  assert.match(outline(pair.p, pair.d, one).label, /2 islands removed/);
  // The line to the island and the line back end a rounding step apart, as they do where a file states its arcs.
  const ring = S.cutInContours(rect(0, 0, 30, 20), [[S.arc([15, 10], 3, 0, 180, true), S.arc([15, 10], 3, 180, 0, true)]]), by = (p, d) => [p[0] + d, p[1]];
  for (const d of [0, 4e-6, 4.5e-6, 4.8e-6, 9e-6]) assert.equal(S.cutApart(ring.map(g => g.kind === "line" ? {...g, a: by(g.a, d), b: by(g.b, d + 1e-6)} : {...g, c: by(g.c, d)}))?.cutouts.length, 1, "ends " + d);
  assert.match(made([board, circle(2), [S.arc([20, 21], 2, 0, 180, true), S.arc([20, 21], 2, 180, 0, true)]]).warnings[0], /was ignored/);
  // A hole drawn twice is one hole. Many loops in a frame are read in one pass: 2000 took half a minute.
  const twice = made([board, circle(1.6), circle(1.59)]);
  assert.ok(islands(twice.d) === 0 && /drawn twice/.test(twice.warnings));
  const many = Array.from({length: 2000}, (_, i) => [S.arc([15 + i % 45 * 20, 15 + Math.floor(i / 45) * 20], 3, 0, 0, true)]), start = performance.now();
  assert.equal(islands(made([rect(0, 0, 1000, 1000), rect(5, 5, 995, 995), ...many]).d), 2000);
  assert.ok(performance.now() - start < 5000, "2000 islands");
}
console.log("PASS a cutout with an island in KiCad, EAGLE, EasyEDA, IDF and IDX");
