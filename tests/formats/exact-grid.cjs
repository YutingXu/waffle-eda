"use strict";
// An import's exact values, in the block it keeps (format-2-units.js exactWriter): an Altium tick is 127/50 nm. Pins
// values on a tick, on a tick plus floating-point noise, off the grid and at a half-nanometre tie, and what every
// exporter reads from it (translator-precision.js forExport).
const assert = require("node:assert/strict");
for (const file of ["shared/geometry-graphics/geometry", "model", "source-file", "sexpr", "format-2-codec", "format-2-units", "format-2-values", "format-2-model",
  "shared/parsers/altium-records", "translator-precision"]) require(require("../support/app-source-paths.cjs").appFile(file + ".js"));
const {exactRows} = require("../support/exact-values.cjs");
const M = WaffleFormat2Model, U = WaffleFormat2Units, P = WaffleTranslatorPrecision, grid = WaffleAltiumRecords.TICK_GRID;
// The block gives every number back as the double it was: on a tick, a floating-point step or several from one, off the
// grid, an angle, under an address with a digest, and under names outside ASCII. The grid only makes it shorter.
const digest = "0123456789abcdef".repeat(4), numbers = [["/points/0/0", 0.0000635, "length"], ["/points/0/1", 0.00000254, "length"],
  ["/points/1/0", 25.4000025400001, "length"], ["/points/1/1", -101.60000254000003, "length"], ["/width", 0.2000003, "length"],
  ["/shapes/" + digest + "/0/points/0/0", 1e-13, "length"], ["/shapes/" + digest + "/1/x", 123456.7890123456, "length"],
  ["/angle", 12.1234567894, "clockwise"], ["/arc/start", 223.86438168412345, "angle"], ["/arc/sweep", -359.99999999999994, "sweep"],
  ["/ä~1/\u{1F600}", 0.0000001, "length"]];
const pathOf = pointer => pointer.slice(1).split("/").map(part => /^\d+$/.test(part) ? Number(part) : part.replace(/~1/g, "/").replace(/~0/g, "~"));
const write = (g, items = ["t", "u", "\u{1F600}"]) => {
  const writer = U.exactWriter(g);
  for (const id of items) for (const [property, value, kind] of numbers) writer.add("b", id, "track", pathOf(property), value, kind);
  return writer.text();
};
const block = write(grid), rowsOf = exactRows(block);
assert.equal(U.exactCount(block), 3 * numbers.length);
assert.deepEqual(rowsOf.slice(0, numbers.length), numbers.map(([property, value, kind]) => {
  const {value:nativeValue, residual} = U.quantity(value, kind);
  return {owner:"b", id:"t", property, recordKind:"track", unit:kind === "length" ? "nm" : "nanodeg", nativeValue,
    numerator:String(BigInt(nativeValue) * BigInt(residual.denominator) + BigInt(residual.numerator)), denominator:residual.denominator};
}));
assert.deepEqual(exactRows(write()), rowsOf, "without a grid the values are the same");
assert.ok(write().length > block.length, "and the block is longer");
assert.equal(U.exactWriter(grid).text(), undefined, "no values, no block");
assert.equal(U.exactReader(block).item("b", "none"), undefined);
// A property given twice is ambiguous, as two rows for it are; an item met again later adds to its values.
const twice = U.exactReader(write(grid, ["t", "u", "t"]));
assert.equal(twice.item("b", "t").get("/width"), null);
assert.equal(twice.item("b", "u").get("/width").nativeValue, 200000);
// Damage and the reader's bounds are errors, never fewer values.
for (const text of [block.slice(0, -8), block.replace("x1:33:", "x1:34:"), "x1:broken", "w1:1:AAAA", undefined, "x1:1:AAAA"])
  assert.throws(() => U.exactReader(text), /The exact source values are damaged/);
// Every changed character is refused, though most still decode, to another value.
for (let i = 0; i < block.length; i++)
  for (const c of "A0f/") if (block[i] !== c) assert.throws(() => U.exactReader(block.slice(0, i) + c + block.slice(i + 1)), /The exact source values are damaged/);
assert.throws(() => U.exactReader(block.replace(/^(x1:\d+:)[0-9a-f]{16}:/, "$1")), /damaged/, "a block without its digest is unreadable");
assert.throws(() => U.exactReader("x1:1:" + "A".repeat(64 * 1048576)), {code:"import-record-limit", message:"exact source values of more than 64 MiB"});

// A number rounds as its text does, which takes the exact route: on a grid, at a tie, past fifteen digits and near zero.
for (let i = 0; i < 4000; i++) for (const value of [i * 127 / 50000000, -(i + .5) / 1e6, i / 7, i * 254 / 1e10, i / 1e9, i * 25.4 / 1e13])
  for (const round of [U.length, U.angle, v => U.angle(v, {signed:true})]) assert.deepEqual(round(value), round(String(value)), String(value));

// Exporters: an imported track takes its exact values for Altium, Gerber and KiCad alike.
const project = Waffle.project("Grid"), board = project.documents.find(d => d.kind === "pcb");
board.items = [{kind:"track", id:"t", layer:"Top", width:0.00000254, points:[[0.0000635, 0.00000254], [0.000063, 0]]}];
const exactValues = M.quantize(project, grid), doc = project.documents.find(d => d.kind === "pcb"), [track] = doc.items;
assert.deepEqual(track.points, [[0.000064, 0.000003], [0.000063, 0]], "the import holds the native nanometres");
const scope = (id, text, documents = [doc.id]) => ({exactValues:text, files:[], precision:{version:1, scopeId:id, documents, rows:[]}});
const groups = [scope("import", exactValues)];
// The export of one item as the document's own (forExport reads only items the document holds).
const at = (target, item = track, g = groups) => { doc.items = [item]; return P.forExport(project, g, target).item(doc, item); };
assert.deepEqual(at("gerber").points, [[0.0000635, 0.00000254], [0.000063, 0]], "Gerber prints the tie's exact 63.5 nm");
assert.deepEqual(at("altium").points, [[0.0000635, 0.00000254], [0.000063, 0]]);
assert.equal(at("altium").width, 0.00000254);
assert.equal(at("kicad"), track, "KiCad's 1 nm grid holds the stored values");
doc.items = [track];
assert.equal(P.forExport(project, [{...groups[0], exactValues:undefined}], "gerber"), null, "an import without a block or rows has no exact values");

// Edited values keep their stored nanometres, as a row that no longer matches does on main. 18.8 mm is 18,800,000 nm,
// which the tick 18,800,000.5 nm rounds to, but no import held it.
const moved = {...track, points:[[18.8, 0.000003], [0.000063, 0]]};
assert.deepEqual(at("gerber", moved).points, [[18.8, 0.00000254], [0.000063, 0]], "a moved point stands; its unedited neighbour keeps its tick");
const widened = {...track, width:0.0002};
assert.equal(at("altium", widened).width, 0.0002);
assert.deepEqual(at("gerber", widened).points, [[0.0000635, 0.00000254], [0.000063, 0]], "an edited width leaves the points exact");
// A new item and a pasted copy (a new id) were never imported.
for (const id of ["drawn", "pasted"]) assert.deepEqual(at("gerber", {...track, id}).points, track.points, id + " keeps its stored values");
// An undone edit is imported again: the value is the imported one. An item rebuilt under its old id (a footprint
// update, a swap) takes exact values only where its values are the imported ones.
assert.deepEqual(at("gerber", {...track}).points, [[0.0000635, 0.00000254], [0.000063, 0]], "an undone edit takes its tick again");
assert.deepEqual(at("gerber", {...track, points:[[0.000003, 0.000064], [0.000063, 0]]}).points, [[0.000003, 0.000064], [0.000063, 0]],
  "an item rebuilt under its id with other values keeps them, though each is some tick's");
// An item of another kind under the imported id (a track replaced by a via that kept its id) is not the imported one.
assert.equal(at("altium", {kind:"graphic", id:"t", layer:"Top", width:0.000003, points:track.points}).width, 0.000003, "an item of another kind under the id keeps its values");
// A row that the import's own save added is newer than its block; two imports that claim one field are ambiguous.
const added = {owner:doc.id, id:"t", recordKind:"track", property:"/points/0/0", unit:"nm", nativeValue:64, numerator:"-1", denominator:"10",
  fingerprint:WaffleSourceFile.sha256(new TextEncoder().encode(WaffleFormat2.canonical({owner:doc.id, id:"t", property:"/points/0/0", value:64})))};
assert.deepEqual(at("gerber", track, [{...groups[0], precision:{...groups[0].precision, rows:[added]}}]).points[0], [0.0000639, 0.00000254]);
assert.deepEqual(at("gerber", track, [...groups, scope("again", exactValues)]).points, track.points);
// Two imports covering one document each answer for their own items.
const other = Waffle.project("Other"), otherBoard = other.documents.find(d => d.kind === "pcb");
otherBoard.id = doc.id; otherBoard.items = [{kind:"track", id:"u", layer:"Top", width:0.00000254, points:[[0.00000254, 0.0000635], [0, 0]]}];
const second = M.quantize(other, grid), both = [...groups, scope("second", second)], [u] = other.documents.find(d => d.kind === "pcb").items;
assert.deepEqual(at("gerber", track, both).points, [[0.0000635, 0.00000254], [0.000063, 0]]);
assert.deepEqual(at("gerber", u, both).points, [[0.00000254, 0.0000635], [0, 0]]);
// A schematic wire drawn at 150 nm, which 59 ticks (149.86 nm) round to, is no import's: KiCad's 100 nm sheet grid keeps it.
const sheet = project.documents.find(d => d.kind === "schematic"), wire = {kind:"wire", id:"w", points:[[0.00015, 0.000064], [0.01885, 0.00025]]};
sheet.items = [wire];
assert.equal(P.forExport(project, [scope("import", exactValues, [sheet.id])], "kicad").item(sheet, wire), wire);
// A wire imported at 59 ticks takes its 149.86 nm, written 0.0001 mm on the sheet grid.
const witnessed = Waffle.project("Sheet"), drawn = witnessed.documents.find(d => d.kind === "schematic");
drawn.items = [{kind:"wire", id:"w", points:[[0.00014986, 0.000064], [0.01885, 0.00025]]}];
const sheetValues = M.quantize(witnessed, grid), [imported] = witnessed.documents.find(d => d.kind === "schematic").items;
assert.notEqual(P.forExport(witnessed, [scope("import", sheetValues, [drawn.id])], "kicad").item(witnessed.documents.find(d => d.kind === "schematic"), imported), imported,
  "an imported wire at 59 ticks does take its tick");
// A library shape without an id is addressed by the digest of its canonical text, whose keys escape U+2028 as its strings do.
const shaped = Waffle.project("Shapes"), odd = "a\u2028b";
shaped.library = [{id:"L", name:"L", footprint:{pads:[], shapes:[{kind:"line", options:{[odd]:{width:1 / 7}}}]}}];
const [shape] = exactRows(M.quantize(shaped)), {value:nm, residual} = U.length(1 / 7);
const canonicalShape = WaffleFormat2.canonical({fractions:{[JSON.stringify(["options", odd, "width"])]:[residual, "nm", nm]},
  geometry:{kind:"line", options:{[odd]:{width:nm}}}});
assert.equal(shape.property, "/footprint/shapes/" + WaffleFormat2.sha256(new TextEncoder().encode(canonicalShape)) + "/0/options/" + odd + "/width");
// The sweep of an arc is the difference of its two angles, with a rounding error. A save stores no exact value for that.
// A shape's address is made over it, so it stays as earlier builds made it: they are in saved imports.
{
  const p = Waffle.project("Arcs"), b = p.documents.find(d => d.kind === "pcb"), arc = {kind:"arc", c:[0, 0], r:1, start:33.1, end:90.3, ccw:true};
  assert.notEqual(arc.end - arc.start, 57.2);
  b.items = [{kind:"graphic", id:"g", layer:"Silk", width:.1, points:[[1, 0], [0, 1]], arc:{...arc, start:33.10000000012}}];
  p.library = [{id:"d", name:"D", footprint:{name:"D", pads:[], shapes:[{kind:"path", layer:"Silk", width:.1000000254, points:[[1, 0], [0, 1]], arc}]}}];
  const rows = exactRows(M.quantize(p, grid));
  assert.deepEqual(rows.filter(r => r.id === "g").map(r => r.property), ["/arc/start", "/arc/sweep"]);
  assert.deepEqual([...new Set(rows.filter(r => r.id === "d").map(r => r.property.split("/")[3]))], ["b63fabb17ffdd06fbb8f3489945a684ed19ab8d225b2225a02e590914b862970"]);
  assert.deepEqual(M.fromEditor(p).residuals, []);
}
console.log("exact-grid: ok");
