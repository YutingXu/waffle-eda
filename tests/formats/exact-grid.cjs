"use strict";
// An import's source grid gives back exact values without a row (format-2-model.js gridResidual): an Altium tick is
// 127/50 nm. Pins the rule on a tick, on a tick plus floating-point noise, off the grid, and at a half-nanometre tie,
// and that every exporter reads the same value through it (translator-precision.js forExport).
const assert = require("node:assert/strict");
for (const file of ["shared/geometry-graphics/geometry", "model", "source-file", "sexpr", "format-2-codec", "format-2-units", "format-2-values", "format-2-model",
  "shared/parsers/altium-records", "translator-precision"]) require(require("../support/app-source-paths.cjs").appFile(file + ".js"));
const M = WaffleFormat2Model, P = WaffleTranslatorPrecision, grid = WaffleAltiumRecords.TICK_GRID;
const row = (nativeValue, numerator, denominator) => ({unit:"nm", nativeValue, numerator:String(numerator), denominator:String(denominator)});
const exact = value => M.exactValue({unit:"nm", value}, undefined, grid);

// On a tick: 1 tick is 2.54 nm, stored as 3 nm with -23/50; 25 ticks are 63.5 nm, a tie stored as 64 (half to even).
assert.equal(M.gridReproduces(grid, row(3, -23, 50)), true);
assert.deepEqual(exact(3), {unit:"nm", numerator:"127", denominator:"50"});
assert.deepEqual(exact(64), {unit:"nm", numerator:"127", denominator:"2"}, "the tie keeps its grid point, 63.5 nm");
assert.equal(exact(63), null, "63 nm is no tick's stored value: it stands as it is");
assert.equal(exact(127), null, "50 ticks are a whole 127 nm: nothing to give back");
// On a tick plus the noise of an importer's arithmetic: the row stays, since an output rounds that double, not the tick.
assert.equal(M.gridReproduces(grid, row(3, -23 * 1e9 + 1, 50 * 1e9)), false, "2e-11 nm from the tick keeps its row");
assert.equal(M.gridReproduces(grid, row(3, -23 * 2e6 + 1, 100 * 1e6)), false, "1e-8 nm from the tick keeps its row");
assert.equal(M.gridReproduces(grid, row(3, -460000 + 1, 1e6)), false, "1e-6 nm from the tick keeps its row");
assert.equal(M.gridReproduces(grid, row(3, -46, 100)), true, "the same tick written with another denominator is the tick");
// Off the grid: a rotated footprint's local coordinate keeps its own row.
assert.equal(M.gridReproduces(grid, row(3, -2299, 5000)), false, "2.5402 nm is 2e-4 nm from the tick");
assert.equal(M.gridReproduces(grid, row(100, 3, 10)), false, "100.3 nm is no tick's");
// A row wins over the rule; a row that no longer matches (the value was edited) leaves the rule.
const proof = {owner:"b", id:"t", recordKind:"track", property:"/width", unit:"nm", nativeValue:3, numerator:"-2299", denominator:"5000"};
proof.fingerprint = WaffleSourceFile.sha256(new TextEncoder().encode(WaffleFormat2.canonical({owner:"b", id:"t", property:"/width", value:3})));
assert.deepEqual(M.exactValue({...proof, value:3}, proof, grid), {unit:"nm", numerator:"12701", denominator:"5000"});
assert.deepEqual(M.exactValue({...proof, value:64}, proof, grid), exact(64));

// Exporters: an imported track whose values are all on the grid keeps no row, only its witness, and takes its grid
// points for Altium, Gerber and KiCad alike.
const project = Waffle.project("Grid"), board = project.documents.find(d => d.kind === "pcb");
board.items = [{kind:"track", id:"t", layer:"Top", width:0.00000254, points:[[0.0000635, 0.00000254], [0.000063, 0]]}];
const {rows, witness} = M.quantize(project, grid), doc = project.documents.find(d => d.kind === "pcb"), [track] = doc.items;
assert.deepEqual(rows, [], "every value is on the grid");
assert.deepEqual(track.points, [[0.000064, 0.000003], [0.000063, 0]], "the import holds the native nanometres");
const scope = (id, w, documents = [doc.id]) => ({exactGrid:grid, exactWitness:w, files:[], precision:{version:1, scopeId:id, documents, rows:[]}});
const groups = [scope("import", witness)];
// The export of one item as the document's own (forExport reads only items the document holds).
const at = (target, item = track, g = groups) => { doc.items = [item]; return P.forExport(project, g, target).item(doc, item); };
assert.deepEqual(at("gerber").points, [[0.0000635, 0.00000254], [0.000063, 0]], "Gerber prints the tie's exact 63.5 nm");
assert.deepEqual(at("altium").points, [[0.0000635, 0.00000254], [0.000063, 0]]);
assert.equal(at("altium").width, 0.00000254);
assert.equal(at("kicad"), track, "KiCad's 1 nm grid holds the stored values");
doc.items = [track];
assert.equal(P.forExport(project, [{...groups[0], exactGrid:undefined}], "gerber"), null, "an import without a grid or rows has no exact values");
assert.equal(P.forExport(project, [{...groups[0], exactWitness:"w1:broken"}], "gerber"), null, "nor one whose witness cannot be read");

// Edited values keep their stored nanometres, as a row that no longer matches does on main. 18.8 mm is 18,800,000 nm,
// which the tick 18,800,000.5 nm rounds to: the rule would move it, but no import witnessed it.
const moved = {...track, points:[[18.8, 0.000003], [0.000063, 0]]};
assert.deepEqual(at("gerber", moved).points, [[18.8, 0.00000254], [0.000063, 0]], "a moved point stands; its unedited neighbour keeps its tick");
const widened = {...track, width:0.0002};
assert.equal(at("altium", widened).width, 0.0002);
assert.deepEqual(at("gerber", widened).points, [[0.0000635, 0.00000254], [0.000063, 0]], "an edited width leaves the points exact");
// A new item and a pasted copy (a new id) were never imported.
for (const id of ["drawn", "pasted"]) assert.deepEqual(at("gerber", {...track, id}).points, track.points, id + " keeps its stored values");
// An undone edit is imported again: the value is the witnessed one. An item rebuilt under its old id (a footprint
// update, a swap) takes the rule only where its values are the imported ones.
assert.deepEqual(at("gerber", {...track}).points, [[0.0000635, 0.00000254], [0.000063, 0]], "an undone edit takes its tick again");
assert.deepEqual(at("gerber", {...track, points:[[0.000003, 0.000064], [0.000063, 0]]}).points, [[0.000003, 0.000064], [0.000063, 0]],
  "an item rebuilt under its id with other values keeps them, though each is some tick's");
// An item of another kind under the imported id (a track replaced by a via that kept its id) is not the imported one.
const members = M.witnessOf(witness);
assert.equal(members.has(doc.id, "t", "track", "/points/0/0", 64), true, "the imported track's value is witnessed");
assert.equal(members.has(doc.id, "t", "via", "/points/0/0", 64), false, "the same id, property and value of another kind is not");
// Two imports covering one document each answer for their own items.
const other = Waffle.project("Other"), otherBoard = other.documents.find(d => d.kind === "pcb");
otherBoard.id = doc.id; otherBoard.items = [{kind:"track", id:"u", layer:"Top", width:0.00000254, points:[[0.00000254, 0.0000635], [0, 0]]}];
const second = M.quantize(other, grid).witness, both = [...groups, scope("second", second)], [u] = other.documents.find(d => d.kind === "pcb").items;
assert.deepEqual(at("gerber", track, both).points, [[0.0000635, 0.00000254], [0.000063, 0]]);
assert.deepEqual(at("gerber", u, both).points, [[0.00000254, 0.0000635], [0, 0]]);
// A schematic wire drawn at 150 nm, which 59 ticks (149.86 nm) round to, is no import's: KiCad's 100 nm sheet grid keeps it.
const sheet = project.documents.find(d => d.kind === "schematic"), wire = {kind:"wire", id:"w", points:[[0.00015, 0.000064], [0.01885, 0.00025]]};
sheet.items = [wire];
assert.equal(P.forExport(project, [scope("import", witness, [sheet.id])], "kicad").item(sheet, wire), wire);
// Without the witness check the rule would have moved it to 149.86 nm, written 0.0001 mm on the sheet grid.
const witnessed = Waffle.project("Sheet"), drawn = witnessed.documents.find(d => d.kind === "schematic");
drawn.items = [{kind:"wire", id:"w", points:[[0.00014986, 0.000064], [0.01885, 0.00025]]}];
const sheetWitness = M.quantize(witnessed, grid).witness, [imported] = witnessed.documents.find(d => d.kind === "schematic").items;
assert.notEqual(P.forExport(witnessed, [scope("import", sheetWitness, [drawn.id])], "kicad").item(witnessed.documents.find(d => d.kind === "schematic"), imported), imported,
  "an imported wire at 59 ticks does take its tick");
console.log("exact-grid: ok");
