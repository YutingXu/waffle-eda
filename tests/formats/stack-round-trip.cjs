"use strict";
// Every field a layer of the stack can have goes out in each board format and is read back. KEPT names those that return, and
// the rest is lost: a field that the model gains, and a format that keeps less or more, fail here until somebody has decided.
// The census (tests/e2e/census.cjs) asks the same of the files of other programs.
const assert = require("node:assert/strict");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
require("../e2e/modules.cjs").load(require("node:path").join(__dirname, "../.."));
const T = WaffleTranslators, S = WaffleStackup, NOT_DATA = ["source", "orig", "uid"]; // where a layer came from, and the editor's rows

const mask = {type: "Solder Mask", material: "Taiyo PSR-4000", thickness: .021, dk: 3.3, df: .021, dkFreq: 2, dispersion: "djordjevic-sarkar", dkTable: [{fGHz: 1, dk: 3.3, df: .021}, {fGHz: 5, dk: 3.2, df: .022}], materialId: "lpi-blue", color: "#1d4f91"};
const copper = {type: "Signal", thickness: .03, material: "Copper", foil: "HVLP", roughness: {model: "hammerstad", rq: 1.1}};
const plating = {type: "Surface Finish", material: "Immersion gold", thickness: .0002, conductivity: 4e7, rfLossFactor: 1.2};
const layers = [
  {type: "Overlay", name: "Legend A", material: "Ink", thickness: .01, color: "#e3c52b"}, {...mask, name: "Mask A"}, {...plating, name: "Plating A"}, {...copper, name: "Copper A", key: "Top"},
  {type: "Dielectric", name: "Core A", dielectric: "Core", material: "Megtron 6", materialId: "meg6", thickness: 1.2, dk: 3.6, df: .004, dkFreq: 10, dispersion: "djordjevic-sarkar", dkTable: mask.dkTable, color: "Natural", glassStyle: "1080", resinPct: 62},
  {...copper, type: "Plane", name: "Copper B", key: "Bottom"}, {...plating, name: "Plating B"}, {...mask, name: "Mask B"}, {type: "Overlay", name: "Legend B", material: "Ink", thickness: .01, color: "#1a1a1c"}];
const stack = S.normalize({version: 1, layers, drillPairs: []});
for (const k of S.LAYER_KEYS) assert.ok(NOT_DATA.includes(k) || stack.layers.some(l => l[k] != null), "the board sets every field of a layer: " + k);

const KEPT = {
  kicad: {Overlay: "color", "Solder Mask": "color df dk material thickness", "Surface Finish": "material", Signal: "key material thickness", Dielectric: "color df dielectric dk material thickness", Plane: "key material thickness"},
  altium: {"Solder Mask": "dk material thickness", Signal: "key material name thickness", Dielectric: "dielectric dk material thickness"},
  eagle: {Signal: "key material thickness", Dielectric: "dielectric thickness"},
  "easyeda pro": {Signal: "key material thickness", Dielectric: "df dielectric dk material thickness"},
  "easyeda standard": {}
};
for (const [id, options] of [["kicad", {}], ["altium", {}], ["eagle", {}], ["easyeda", {edition: "pro"}], ["easyeda", {edition: "standard"}]]) {
  const project = Waffle.project("Stack"), doc = Waffle.sheet("pcb", "Board");
  doc.outline = [[0, 0], [30, 0], [30, 20], [0, 20]]; doc.stackup = structuredClone(stack); project.documents = [doc];
  const out = T.export(id, project, options), back = T.import(out.files.map(f => ({name: f.name, bytes: f.bytes || new TextEncoder().encode(f.text)})), {source_rules: "use"});
  const got = back.model.documents.find(d => d.kind === "pcb").stackup?.layers || [], name = options.edition ? id + " " + options.edition : id;
  const kept = {};
  for (const l of stack.layers) {
    const g = got.filter(x => x.type === l.type)[stack.layers.filter(x => x.type === l.type).indexOf(l)];
    for (const k of Object.keys(l)) if (!NOT_DATA.includes(k) && k !== "type") (kept[l.type] ||= {})[k] = (kept[l.type][k] ?? true) && !!g && (typeof l[k] === "number" ? Math.abs(g[k] - l[k]) < 1e-4 * l[k] : JSON.stringify(g[k]) === JSON.stringify(l[k]));
  }
  const list = Object.fromEntries(Object.entries(kept).map(([type, own]) => [type, Object.keys(own).filter(k => own[k]).sort().join(" ")]).filter(([, own]) => own));
  if (process.argv.includes("--print")) console.log(name, JSON.stringify(list, null, 1)); else assert.deepEqual(list, KEPT[name], name);
}

// An Altium board imported before its colours were read has none in its stack, and its Altium copy is still the same file.
const fs = require("node:fs"), dir = require("node:path").join(__dirname, "../fixtures/altium/pidp11-io-expander"), file = fs.readdirSync(dir).find(f => /\.PcbDoc$/i.test(f));
const bytes = fs.readFileSync(require("node:path").join(dir, file));
for (const old of [false, true]) {
  const {documents: [board], library} = WaffleIO.read(file, bytes), colors = board.stackup.layers.filter(l => l.color);
  board.sourceName = file;
  assert.equal(colors.length, 4);
  if (old) { for (const l of colors) delete l.color; delete board.sourceStackVersion; }
  assert.deepEqual(Buffer.from(WaffleSourceCopy.prepare(board, library, bytes).bytes), bytes);
}
console.log("PASS the layer stack through KiCad, Altium, EAGLE and EasyEDA files");
