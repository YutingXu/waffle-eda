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
  {...copper, type: "Plane", name: "Copper B", key: "Bottom"}, {...plating, name: "Plating B"}, {...mask, name: "Mask B", color: "#26292e"}, {type: "Overlay", name: "Legend B", material: "Ink", thickness: .01, color: "#1a1a1c"}];
const stack = S.normalize({version: 1, layers, drillPairs: []});
for (const k of S.LAYER_KEYS) assert.ok(NOT_DATA.includes(k) || stack.layers.some(l => l[k] != null), "the board sets every field of a layer: " + k);

// What the export report says of a field that does not return. The names of the layers are the file format's own.
const SAYS = {color: /colours/, material: /material/, dk: /dielectric/, df: /loss tangent|dielectric/, dkFreq: /frequency/, dispersion: /frequency/, dkTable: /frequency/, materialId: /material|frequency/,
  glassStyle: /glass/, resinPct: /resin/, foil: /copper foil/, roughness: /copper foil/, conductivity: /finish/, rfLossFactor: /finish/};
const KEPT = {
  kicad: {Overlay: "color material", "Solder Mask": "color df dk material thickness", "Surface Finish": "material", Signal: "key material thickness", Dielectric: "color df dielectric dk material thickness", Plane: "key material thickness"},
  altium: {Overlay: "color", "Solder Mask": "color dk material thickness", Signal: "key material name thickness", Dielectric: "dielectric dk material thickness"},
  eagle: {Signal: "key material thickness", Dielectric: "dielectric thickness"},
  "easyeda pro": {Signal: "key material name thickness", Dielectric: "df dielectric dk material thickness"},
  "easyeda standard": {Signal: "key material name", Dielectric: "dielectric"}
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
  const says = JSON.stringify(out.report);
  for (const [type, own] of Object.entries(kept)) for (const k of Object.keys(own)) if (!own[k] && SAYS[k]) assert.match(says, type === "Surface Finish" && k === "material" ? /surface finish/ : SAYS[k], name + " says that " + type + "." + k + " is not written");
  if (process.argv.includes("--print")) console.log(name, JSON.stringify(list, null, 1)); else assert.deepEqual(list, KEPT[name], name);
}

assert.match(WaffleStackupMaterials.unwritten({layers: [plating, {...plating, material: "OSP"}]}, ["finish"]), /second surface finish/); // KiCad has one
// Each side has its own colour, also on a board with one copper layer, and a loss tangent goes to its own dielectric.
const colorsOf = doc => { const {mask, silk} = WaffleStackup.boardColors(doc); return {mask, silk, layers: doc.stackup.layers.filter(l => l.color && /Mask|Overlay/.test(l.type)).map(l => l.name + " " + l.color)}; };
const view = "3DCONFIGURATION=`RECORD=Board`CFG3D.TOPSOLDERMASKCOLOR=1`CFG3D.BOTSOLDERMASKCOLOR=512`CFG3D.TOPSILKSCREENCOLOR=196608`CFG3D.BOTSILKSCREENCOLOR=4";
const list = [["Top", 1], ["Dielectric 1", 0, 1, ".01"], ["Mid", 1], ["Dielectric 2", 0, 2, "0,02"], ["Mid 2", 1], ["Dielectric 3", 0, 1, ""], ["Bottom", 1]].map(([name, copper, type, df], k) =>
  "V9_STACK_LAYER" + k + "_NAME=" + name + "|V9_STACK_LAYER" + k + (copper ? "_COPTHICK=1.4mil" : "_DIELTYPE=" + type + "|V9_STACK_LAYER" + k + "_DIELLOSSTANGENT=" + df)).join("|");
const legacy = "LAYER1NAME=Top|LAYER1NEXT=2|LAYER2NAME=Mid|LAYER2NEXT=3|LAYER3NAME=Mid 2|LAYER3NEXT=32|LAYER32NAME=Bottom|LAYER32NEXT=0";
const [altium] = WafflePCB.read("a.PcbDoc", null, "|RECORD=Board|" + [legacy, list, view].join("|") + "\n").documents;
assert.deepEqual(colorsOf(altium).layers, ["Top Overlay #000003", "Top Solder #010000", "Bottom Solder #000200", "Bottom Overlay #040000"]);
assert.deepEqual(altium.stackup.layers.filter(l => l.type === "Dielectric").map(l => l.df), [.01, .02, undefined]);
assert.deepEqual(WafflePCB.read("a.PcbDoc", null, "|RECORD=Board|" + [legacy, list].join("|") + "\n").documents[0].stackup.layers[3].df, .01);
// Altium's 3D view holds the colours of the mask and the print. A side without one gets the colour it is drawn in, and no view is written without a colour.
const viewOf = change => {
  const project = Waffle.project("Colours"), doc = Waffle.sheet("pcb", "Board"); doc.outline = [[0, 0], [30, 0], [30, 20], [0, 20]]; doc.stackup = structuredClone(stack); project.documents = [doc];
  for (const l of doc.stackup.layers) if (l.type === "Dielectric") delete l.color; else change(l);
  const out = T.export("altium", project, {}), text = new TextDecoder().decode(out.files.find(f => /PcbDoc$/.test(f.name)).bytes);
  return {colors: colorsOf(WafflePCB.read("a.PcbDoc", null, text).documents[0]).layers, view: /\|3DCONFIGTYPE=\.config_3d\|3DCONFIGURATION=`RECORD=Board`[^|]*`CFG3D\.USESYSCOLORSFOR3D=FALSE`[^|]*/.exec(text)?.[0], says: /layer colours/.test(JSON.stringify(out.report))};
};
const whole = viewOf(() => {}), half = viewOf(l => { if (/ B$/.test(l.name)) delete l.color; }), none = viewOf(l => { delete l.color; });
assert.deepEqual(whole.colors.map(c => c.slice(-7)), ["#e3c52b", "#1d4f91", "#26292e", "#1a1a1c"]); assert.equal(whole.says, false);
for (const k of ["SHOWBOARDCORE=TRUE", "SHOWCOMPONENTBODIES=TRUE", "SHOWTOPSILKSCREEN=TRUE", "COPPERCOLOR=", "TOPSOLDERMASKCOLOROPACITY=0.9", "BOARDCORECOLOROPACITY=0.5"]) assert.ok(whole.view.includes("`CFG3D." + k), k);
assert.deepEqual(half.colors.map(c => c.slice(-7)), ["#e3c52b", "#1d4f91", "#1d4f91", "#f0f0f0"]);
assert.deepEqual(none, {colors: [], view: undefined, says: false});
const single = T.import([{name: "b.kicad_pcb", bytes: new TextEncoder().encode(`(kicad_pcb (version 20240108) (generator pcbnew) (general (thickness 1.6)) (paper "A4") (layers (0 "F.Cu" signal) (44 "Edge.Cuts" user))
  (setup (stackup (layer "F.SilkS" (type "Top Silk Screen") (color "Black")) (layer "F.Mask" (type "Top Solder Mask") (color "White") (thickness 0.01)) (layer "F.Cu" (type "copper") (thickness 0.035))
    (layer "dielectric 1" (type "core") (thickness 1.5) (material "FR4")) (copper_finish "OSP"))) (net 0 "")
  (gr_rect (start 0 0) (end 60 50) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts")))`)}], {source_rules: "use"}).model.documents.find(d => d.kind === "pcb");
assert.deepEqual(WaffleStackup.boardColors(single), {...WaffleStackup.boardColors(single), mask: "#e8eaed", finish: "#a8683f"});
assert.equal(WaffleStackup.boardColors(single).silk.Top, "#1a1a1c");

// An Altium board imported before its colours were read has none in its stack, and its Altium copy is still the same file.
const fs = require("node:fs"), dir = require("node:path").join(__dirname, "../fixtures/altium/pidp11-io-expander"), file = fs.readdirSync(dir).find(f => /\.PcbDoc$/i.test(f));
const bytes = fs.readFileSync(require("node:path").join(dir, file));
for (const old of [false, true]) {
  const {documents: [board], library} = WaffleAltiumIO.read(file, bytes), colors = board.stackup.layers.filter(l => l.color);
  board.sourceName = file;
  assert.equal(colors.length, 4);
  if (old) { for (const l of colors) delete l.color; delete board.sourceDetailVersion; }
  assert.deepEqual(Buffer.from(WaffleSourceCopy.prepare(board, library, bytes).bytes), bytes);
  board.stackup.layers.find(l => l.type === "Solder Mask").color = "#123456";
  assert.throws(() => WaffleSourceCopy.prepare(board, library, bytes), /stackup field changed/, "a colour the copy cannot take is refused");
}
console.log("PASS the layer stack through KiCad, Altium, EAGLE and EasyEDA files");
