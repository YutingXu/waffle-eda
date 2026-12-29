"use strict";
const {assert, eq, deq, loadFormat2, utf8} = require("../support/format2-test.cjs");
const {F, M, U} = loadFormat2("shared/geometry-graphics/geometry", "zip", "shared/parsers/altium-records", "translator-precision");
const {exactRows} = require("../support/exact-values.cjs"), P = WaffleTranslatorPrecision, grid = WaffleAltiumRecords.TICK_GRID;
const digest = "0123456789abcdef".repeat(4);
const numbers = [["/points/0/0", 0.0000635, "length"], ["/points/0/1", 0.00000254, "length"], ["/points/1/0", 25.4000025400001, "length"],
  ["/points/1/1", -101.60000254000003, "length"], ["/width", 0.2000003, "length"], ["/shapes/" + digest + "/0/points/0/0", 1e-13, "length"],
  ["/shapes/" + digest + "/1/x", 123456.7890123456, "length"], ["/angle", 12.1234567894, "clockwise"],
  ["/arc/start", 223.86438168412345, "angle"], ["/arc/sweep", -359.99999999999994, "sweep"], ["/ä~1/\u{1F600}", 0.0000001, "length"]];
const pathOf = ptr => ptr.slice(1).split("/").map(s => /^\d+$/.test(s) ? Number(s) : s.replace(/~1/g, "/").replace(/~0/g, "~"));
const write = (g, items = ["t", "u", "\u{1F600}"]) => {
  const w = U.exactWriter(g); for (const id of items) for (const [pr, v, k] of numbers) w.add("b", id, "track", pathOf(pr), v, k); return w.text();
};
const block = write(grid), rowsOf = exactRows(block), twice = U.exactReader(write(grid, ["t", "u", "t"]));
deq([U.exactCount(block), rowsOf.slice(0, numbers.length), exactRows(write()), write().length > block.length, U.exactWriter(grid).text(),
  U.exactReader(block).item("b", "none"), twice.item("b", "t").get("/width"), twice.item("b", "u").get("/width").nativeValue],
[3 * numbers.length, numbers.map(([property, value, kind]) => { const {value: nativeValue, residual} = U.quantity(value, kind);
  return {owner: "b", id: "t", property, recordKind: "track", unit: kind === "length" ? "nm" : "nanodeg", nativeValue,
    numerator: String(BigInt(nativeValue) * BigInt(residual.denominator) + BigInt(residual.numerator)), denominator: residual.denominator}; }),
rowsOf, true, undefined, undefined, null, 200000]);
for (const bad of [block.slice(0, -8), block.replace("x1:33:", "x1:34:"), "x1:broken", "w1:1:AAAA", undefined, "x1:1:AAAA",
  block.replace(/^(x1:\d+:)[0-9a-f]{16}:/, "$1")]) assert.throws(() => U.exactReader(bad), /damaged/);
for (let i = 0; i < block.length; i++) for (const c of "A0f/") if (block[i] !== c) assert.throws(() => U.exactReader(block.slice(0, i) + c + block.slice(i + 1)), /damaged/);
assert.throws(() => U.exactReader("x1:1:" + "A".repeat(64 * 1048576)), {code: "import-record-limit", message: "exact source values of more than 64 MiB"});
for (let i = 0; i < 4000; i++) for (const v of [i * 127 / 50000000, -(i + .5) / 1e6, i / 7, i * 254 / 1e10, i / 1e9, i * 25.4 / 1e13])
  for (const round of [U.length, U.angle, x => U.angle(x, {signed: true})]) deq(round(v), round(String(v)), String(v));

const project = Waffle.project("Grid"), board = project.documents.find(d => d.kind === "pcb");
board.items = [{kind: "track", id: "t", layer: "Top", width: 0.00000254, points: [[0.0000635, 0.00000254], [0.000063, 0]]}];
const exactValues = M.quantize(project, grid), doc = project.documents.find(d => d.kind === "pcb"), [track] = doc.items;
const scope = (id, text, documents = [doc.id]) => ({exactValues: text, files: [], precision: {version: 1, scopeId: id, documents, rows: []}});
const groups = [scope("import", exactValues)], at = (tgt, item = track, g = groups) => { doc.items = [item]; return P.forExport(project, g, tgt).item(doc, item); };
const exactPts = [[0.0000635, 0.00000254], [0.000063, 0]], widened = {...track, width: 0.0002}, swapped = [[0.000003, 0.000064], [0.000063, 0]];
const added = {owner: doc.id, id: "t", recordKind: "track", property: "/points/0/0", unit: "nm", nativeValue: 64, numerator: "-1", denominator: "10",
  fingerprint: F.sha256(utf8(F.canonical({owner: doc.id, id: "t", property: "/points/0/0", value: 64})))};
const other = Waffle.project("Other"), oBrd = other.documents.find(d => d.kind === "pcb"); oBrd.id = doc.id;
oBrd.items = [{kind: "track", id: "u", layer: "Top", width: 0.00000254, points: [[0.00000254, 0.0000635], [0, 0]]}];
const both = [...groups, scope("second", M.quantize(other, grid))], [u] = other.documents.find(d => d.kind === "pcb").items;
deq([track.points, at("gerber").points, at("altium").points, at("altium").width, at("kicad") === track, at("gerber", {...track, points: [[18.8, 0.000003], [0.000063, 0]]}).points,
  at("altium", widened).width, at("gerber", widened).points, at("gerber", {...track, id: "drawn"}).points, at("gerber", {...track, id: "pasted"}).points,
  at("gerber", {...track}).points, at("gerber", {...track, points: swapped}).points, at("altium", {kind: "graphic", id: "t", layer: "Top", width: 0.000003, points: track.points}).width,
  at("gerber", track, [{...groups[0], precision: {...groups[0].precision, rows: [added]}}]).points[0], at("gerber", track, [...groups, scope("again", exactValues)]).points,
  at("gerber", track, both).points, at("gerber", u, both).points],
[[[0.000064, 0.000003], [0.000063, 0]], exactPts, exactPts, 0.00000254, true, [[18.8, 0.00000254], [0.000063, 0]], 0.0002, exactPts, track.points, track.points,
  exactPts, swapped, 0.000003, [0.0000639, 0.00000254], track.points, exactPts, [[0.00000254, 0.0000635], [0, 0]]]);
doc.items = [track]; eq(P.forExport(project, [{...groups[0], exactValues: undefined}], "gerber"), null);
const sheet = project.documents.find(d => d.kind === "schematic"), wire = {kind: "wire", id: "w", points: [[0.00015, 0.000064], [0.01885, 0.00025]]}; sheet.items = [wire];
eq(P.forExport(project, [scope("import", exactValues, [sheet.id])], "kicad").item(sheet, wire), wire);
const witnessed = Waffle.project("Sheet"), drawn = witnessed.documents.find(d => d.kind === "schematic");
drawn.items = [{kind: "wire", id: "w", points: [[0.00014986, 0.000064], [0.01885, 0.00025]]}];
const sheetVals = M.quantize(witnessed, grid), [imp] = witnessed.documents.find(d => d.kind === "schematic").items;
assert.notEqual(P.forExport(witnessed, [scope("import", sheetVals, [drawn.id])], "kicad").item(witnessed.documents.find(d => d.kind === "schematic"), imp), imp);

const shaped = Waffle.project("Shapes"), odd = "a\u2028b";
shaped.library = [{id: "L", name: "L", footprint: {pads: [], shapes: [{kind: "line", options: {[odd]: {width: 1 / 7}}}]}}];
const [shape] = exactRows(M.quantize(shaped)), {value: nm, residual} = U.length(1 / 7);
const canShape = F.canonical({fractions: {[JSON.stringify(["options", odd, "width"])]: [residual, "nm", nm]}, geometry: {kind: "line", options: {[odd]: {width: nm}}}});
const pa = Waffle.project("Arcs"), ba = pa.documents.find(d => d.kind === "pcb"), arc = {kind: "arc", c: [0, 0], r: 1, start: 33.1, end: 90.3, ccw: true};
assert.notEqual(arc.end - arc.start, 57.2);
ba.items = [{kind: "graphic", id: "g", layer: "Silk", width: .1, points: [[1, 0], [0, 1]], arc: {...arc, start: 33.10000000012}}];
pa.library = [{id: "d", name: "D", footprint: {name: "D", pads: [], shapes: [{kind: "path", layer: "Silk", width: .1000000254, points: [[1, 0], [0, 1]], arc}]}}];
const arcRows = exactRows(M.quantize(pa, grid));
deq([shape.property, arcRows.filter(r => r.id === "g").map(r => r.property), [...new Set(arcRows.filter(r => r.id === "d").map(r => r.property.split("/")[3]))], M.fromEditor(pa).residuals],
  ["/footprint/shapes/" + F.sha256(utf8(canShape)) + "/0/options/" + odd + "/width", ["/arc/start", "/arc/sweep"],
    ["b63fabb17ffdd06fbb8f3489945a684ed19ab8d225b2225a02e590914b862970"], []]);
console.log("exact-grid: ok");
