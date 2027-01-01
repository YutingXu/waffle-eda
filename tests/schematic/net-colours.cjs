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
  // A band lies over a filled shape that is behind its wire, and goes with a wire that one covers.
  const fill = id => ({id, kind:"graphic", fill:true, points:[[-5, -5], [60, -5], [60, 60], [-5, 60]], schPaint:{fill:"#123456"}}), at = text => [text.indexOf(BLUE), text.lastIndexOf(BLUE), text.indexOf("#123456")];
  top.items.unshift(fill("behind")); const over = at(svg(project, top)); assert.ok(over[2] >= 0 && over[2] < over[0]);
  top.items.push(top.items.shift()); const under = at(svg(project, top)); assert.ok(under[1] >= 0 && under[1] < under[2]);
  top.items.pop();
  assert.ok(marks(coloured).findLastIndex(m => m.includes(BLUE)) < marks(coloured).findIndex(m => m === marks(plain).at(-1)), "the bands are underneath");
  assert.doesNotThrow(() => call("render", {format:"png", document_id:top.id}));
  call("release");
}
{ // Under a compile mask a band is as faint as its wire. The mask takes the wire off its net, so the band goes once the nets are read again.
  const {project, top, defs} = fixture(), wireColors = new Map([["wA", BLUE], ["wB", BLUE]]);
  top.items.push(WaffleSchObjects.make("compilemask", [-2, 0], {w:24, h:10}));
  const rec = WaffleSVGCanvas.create(600, 400), view = WaffleCanvas.create(rec.canvas);
  view.restoreCamera({cx:10, cy:25, scale:6, referenceScale:6, flipped:false});
  view.render(top, defs, {project, wireColors, grid:false, origin:false});
  const bands = rec.svg().match(/<path[^>]*>/g).filter(m => m.includes(BLUE)).map(m => /opacity="0?\.3"/.test(m));
  view.dispose();
  assert.deepEqual(bands, [true, false]);
  assert.deepEqual([...WaffleHierarchy.compile(project, {defs}).byDoc.get(top.id).byWire.keys()], ["wB"]);
}
{ // A PDF in colour has them; in black and white they would be thick lines.
  const {project} = fixture(), size = o => WafflePrint.build(project, {compress:false, ...o}).bytes().length;
  const before = ["color", "mono"].map(color => size({color}));
  project.netColors = {GND:BLUE};
  const after = ["color", "mono"].map(color => size({color}));
  assert.ok(after[0] > before[0]);
  assert.equal(after[1], before[1]);
  assert.equal(size({color:"color", netColours:false}), before[0], "the dialog leaves them out while F5 has them off");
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
{ // The same wires are coloured once the files are read back, whatever their nets are called there.
  const coloured = p => {
    const compiled = WaffleHierarchy.compile(p), out = [];
    for (const i of compiled.instances) for (const [id, c] of N.wireColors(N.wireNets(compiled, i.doc.id, i.id), p.netColors || {})) out.push(c + " " + JSON.stringify(i.doc.items.find(w => w.id === id).points.map(q => q.map(v => Math.round(v * 10)))) + " " + i.doc.name);
    return out.sort();
  };
  const trip = p => WaffleTranslatorAdapters.altium.import(WaffleAltiumExport.exportProject(p).files.filter(f => f.bytes), {}, {add() {}, note() {}, track() {}, produced() {}}).model;
  // An unnamed net is Net-R1-2 here and NetR1_2 there.
  const p = A.project("Unnamed", WaffleParts.catalogue), def = p.library.find(d => d.symbol?.pins?.length === 2), sheet = p.documents.find(d => d.kind === "schematic");
  p.documents = [sheet];
  const [one, two] = def.symbol.pins;
  sheet.items.push(...["R1", "R2"].map((ref, k) => ({id:ref, kind:"part", def:def.id, ref, x:k * 50.8, y:0, angle:0, value:"1"})), {id:"w", kind:"wire", points:[[two.x, two.y], [50.8 + one.x, one.y]]});
  const name = WaffleHierarchy.compile(p).byDoc.get(sheet.id).byWire.get("w"); assert.match(name, /^Net-/);
  p.netColors = {[name]:RED};
  assert.equal(coloured(p).length, 1); assert.deepEqual(coloured(trip(p)).map(c => c.slice(0, 7)), [RED]);
  // Names that differ only in letter case get a number there, and nets of one name on several sheets a suffix.
  const q = A.project("Case", []); q.documents = ["clk", "CLK", "clk"].map((text, k) => { const s = A.sheet("schematic", "S" + k); s.items.push({id:"w" + k, kind:"wire", points:[[0, 0], [20, 0]]}, {id:"n" + k, kind:"netlabel", x:0, y:0, text}); return s; });
  const board = A.sheet("pcb", "Board"); q.documents.push(board);
  board.items.push(...["clk", "CLK", "clk_S2"].map((net, k) => ({id:"t" + k, kind:"track", layer:"Top", width:.2, net, points:[[0, k * 3], [5, k * 3]]})));
  WaffleProjectRules.setNetScope(q, "hierarchical");
  const nets = WaffleHierarchy.compile(q).nets.map(n => n.name); assert.equal(nets.length, 3);
  q.netColors = Object.fromEntries(nets.map((n, k) => [n, [RED, "#00ff00", BLUE][k]]));
  const colours = list => list.map(c => c.slice(0, 7) + c.slice(-3)).sort();
  assert.deepEqual(colours(coloured(trip(q))), colours(coloured(q)));
}
console.log("PASS net colours on schematics: nets of each occurrence, pictures, PDFs and the Altium project file");
