"use strict";
// An import's source grid gives back exact values without a row (format-2-model.js gridResidual): an Altium tick is
// 127/50 nm. Pins the rule on a tick, on a tick plus floating-point noise, off the grid, and at a half-nanometre tie,
// and that every exporter reads the same value through it (translator-precision.js forExport).
const assert = require("node:assert/strict");
for (const file of ["model", "source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-model",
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
// On a tick plus the noise of an importer's arithmetic, up to 1e-6 nm: the tick.
assert.equal(M.gridReproduces(grid, row(3, -23 * 1e9 + 1, 50 * 1e9)), true);
assert.equal(M.gridReproduces(grid, row(3, -23 * 2e6 + 1, 100 * 1e6)), true, "1e-8 nm from the tick");
assert.equal(M.gridReproduces(grid, row(3, -460000 + 1, 1e6)), true, "1e-6 nm from the tick: the bound");
assert.equal(M.gridReproduces(grid, row(3, -460000 + 2, 1e6)), false, "2e-6 nm from the tick is off the grid");
// Off the grid: a rotated footprint's local coordinate keeps its own row.
assert.equal(M.gridReproduces(grid, row(3, -2299, 5000)), false, "2.5402 nm is 2e-4 nm from the tick");
assert.equal(M.gridReproduces(grid, row(100, 3, 10)), false, "100.3 nm is no tick's");
// A row wins over the rule; a row that no longer matches (the value was edited) leaves the rule.
const proof = {owner:"b", id:"t", recordKind:"track", property:"/width", unit:"nm", nativeValue:3, numerator:"-2299", denominator:"5000"};
proof.fingerprint = WaffleSourceFile.sha256(new TextEncoder().encode(WaffleFormat2.canonical({owner:"b", id:"t", property:"/width", value:3})));
assert.deepEqual(M.exactValue({...proof, value:3}, proof, grid), {unit:"nm", numerator:"12701", denominator:"5000"});
assert.deepEqual(M.exactValue({...proof, value:64}, proof, grid), exact(64));

// Exporters: a track with no rows at all takes its grid points, for Altium, Gerber and KiCad alike.
const track = {kind:"track", id:"t", layer:"Top", width:0.000003, points:[[0.000064, 0.000003], [0.000063, 0]]};
const project = {id:"p", documents:[{id:"b", kind:"pcb", items:[track]}], library:[], rules:{list:[]}};
const groups = [{exactGrid:grid, files:[], precision:{version:1, scopeId:"import", documents:["b"], rows:[]}}];
const at = target => P.forExport(project, groups, target).item(project.documents[0], track);
assert.deepEqual(at("gerber").points, [[0.0000635, 0.00000254], [0.000063, 0]], "Gerber prints the tie's exact 63.5 nm");
assert.deepEqual(at("altium").points, [[0.0000635, 0.00000254], [0.000063, 0]]);
assert.equal(at("altium").width, 0.00000254);
assert.equal(at("kicad"), track, "KiCad's 1 nm grid holds the stored values");
assert.equal(P.forExport(project, [{...groups[0], exactGrid:undefined}], "gerber"), null, "an import without a grid or rows has no exact values");
console.log("exact-grid: ok");
