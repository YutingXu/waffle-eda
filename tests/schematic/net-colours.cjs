"use strict";
// Net colours on schematics: a band of the colour under the wires of the net, in every picture and PDF of a sheet, for
// the occurrence it shows; and their way through an Altium project file.
// node tests/schematic/net-colours.cjs
const assert = require("node:assert/strict"), path = require("node:path");
require("../e2e/modules.cjs").load(path.join(__dirname, "../.."));
require("../../mcp/svg-canvas.js"); require("../../mcp/raster-canvas.js");
const A = Waffle, N = WaffleNetsPanel, BLUE = "#6fa8dc", RED = "#ff0000";

// A sheet placed twice: BUS joins both to the top sheet, and LOCAL is a net of each.
function fixture() {
  const project = A.project("Colours", []), top = project.documents.find(d => d.kind === "schematic"), child = A.sheet("schematic", "Child");
  project.documents.push(child);
  const wire = (id, y, text) => [{id, kind:"wire", points:[[0, y], [20, y]]}, {id:id + "-name", kind:"netlabel", x:0, y, text}];
  child.items.push(...wire("bus", 0, "BUS"), {id:"bus-port", kind:"port", x:20, y:0, text:"BUS", io:"bidirectional"}, ...wire("local", 10, "LOCAL"), {id:"bare", kind:"wire", points:[[0, 30], [20, 30]]});
  ["A", "B"].forEach((name, k) => top.items.push({id:"s" + name, kind:"sheetsymbol", x:20, y:k * 40, w:20, h:20, name, sheet:child.id, entries:[{id:"e" + name, name:"BUS", side:"left", offset:5, io:"bidirectional"}]},
    {id:"w" + name, kind:"wire", points:[[0, k * 40 + 5], [20, k * 40 + 5]]}, {id:"l" + name, kind:"netlabel", x:0, y:k * 40 + 5, text:"GND"}));
  return {project, top, child, defs:new Map()};
}
const call = (op, args, body) => WaffleHeadless(JSON.stringify({op, args}), body);
const svg = (project, doc) => { call("load", {digest:"a"}, JSON.stringify(project)); return call("render", {format:"svg", document_id:doc.id}); };
const strokes = (text, color) => [...text.matchAll(new RegExp(color, "gi"))].length;

{ // Each occurrence of a sheet has its own nets, and a colour belongs to a net name.
  const {project, child, defs} = fixture(), compiled = WaffleHierarchy.compile(project, {defs});
  const both = compiled.instances.filter(i => i.doc === child).map(i => N.wireNets(compiled, child.id, i.id));
  assert.equal(both.length, 2);
  assert.deepEqual(both.map(nets => nets.get("bus")), ["GND", "GND"]);
  const names = both.map(nets => nets.get("local"));
  assert.notEqual(names[0], names[1]);
  assert.deepEqual(both.map(nets => [...N.wireColors(nets, {[names[1]]:RED, GND:BLUE})]), [[["bus", BLUE]], [["bus", BLUE], ["local", RED]]]);
  assert.deepEqual([...N.wireColors(both[0], {GND:"url(x)"})], [], "only a colour is drawn");
  assert.equal(N.wireNets(compiled, "gone", "gone").size, 0);
}
{ // A picture has the bands, and the wires on them as they were.
  const {project, top} = fixture(), plain = svg(project, top);
  project.netColors = {GND:BLUE, ABSENT:RED};
  const coloured = svg(project, top);
  assert.deepEqual([strokes(plain, BLUE), strokes(coloured, BLUE), strokes(coloured, RED)], [0, 2, 0]);
  const marks = text => JSON.parse(JSON.stringify(text)).match(/<path[^>]*>/g) || [];
  const rest = marks(coloured).filter(m => !m.includes(BLUE));
  assert.deepEqual(rest, marks(plain), "nothing else changes");
  assert.ok(marks(coloured).findLastIndex(m => m.includes(BLUE)) < marks(coloured).findIndex(m => m === marks(plain).at(-1)), "the bands are underneath");
  assert.doesNotThrow(() => call("render", {format:"png", document_id:top.id}));
  call("release");
}
{ // A PDF in colour has them; in black and white they would be thick lines.
  const {project} = fixture(), size = o => WafflePrint.build(project, {compress:false, ...o}).bytes().length;
  const before = ["color", "mono"].map(color => size({color}));
  project.netColors = {GND:BLUE};
  const after = ["color", "mono"].map(color => size({color}));
  assert.ok(after[0] > before[0]);
  assert.equal(after[1], before[1]);
}
{ // To an Altium project file and back.
  const {project} = fixture();
  project.netColors = {GND:BLUE, LOCAL:"#000000", "A|B":RED};
  const out = WaffleAltiumExport.exportProject(project), file = out.files.find(f => /\.PrjPcb$/.test(f.name));
  assert.match(file.content, /\[NetInfos\]\r\nNet1=NetName=GND\|NetColor=\$00DCA86F\r\nNet2=NetName=LOCAL\|NetColor=\$00000000\r\n/);
  assert.ok(out.diagnostics.some(d => /colours of these nets were left out.*A\|B/.test(d)));
  assert.deepEqual(WaffleAltiumIO.read(file.name, file.bytes).manifest.netColors, {GND:BLUE, LOCAL:"#000000"});
  // Altium also writes the names of colours.
  const named = WaffleAltiumIO.read("Named.PrjPcb", Buffer.from("[Design]\r\n[Document1]\r\nDocumentPath=Top.SchDoc\r\n[NetInfos]\r\nNet1=NetName=VDD|NetColor=clLime\r\nNet2=NetName=VSS|NetColor=255\r\nNet3=NetName=X|NetColor=clWindow\r\n[Other]\r\nNet4=NetName=Y|NetColor=clRed\r\n"));
  assert.deepEqual(named.manifest.netColors, {VDD:"#00ff00", VSS:RED});
  assert.ok(named.notes.some(n => /Net colours not read.*X\.$/.test(n)));
  delete project.netColors;
  assert.doesNotMatch(WaffleAltiumExport.exportProject(project).files.find(f => /\.PrjPcb$/.test(f.name)).content, /NetInfos/);
}
console.log("PASS net colours on schematics: nets of each occurrence, pictures, PDFs and the Altium project file");
