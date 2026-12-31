"use strict";
// Reads a real OrCAD Capture design and compares its nets with the netlist Capture writes for it.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
for (const mod of ["model", "sch-semantics", "sch-objects", "hierarchy", "spatial", "net-intent", "zip", "source-file", "import-formats", "sch-curves", "orcad-records", "import-orcad"])
  require(require("../support/app-source-paths.cjs").appFile(mod + ".js"));
const CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
const fixture = (folder, file) => fs.readFileSync(path.join(__dirname, "../fixtures/orcad", folder, file)), name = "CutiePi.dsn";
const source = new Uint8Array(fixture("cutiepi", "CutiePi_V2.3-20210409.DSN"));
const read = (bytes, fidelity) => Waffle.withRevisionIds("a".repeat(64), () => WaffleOrcadImport.read(name, new Uint8Array(bytes), {fidelity}));
// The design with some of its streams changed.
function changed(edit) {
  const c = CFB.read(Buffer.from(source), {type: "buffer"});
  c.FullPaths.forEach((p, i) => {
    const e = c.FileIndex[i], next = e.type === 2 && e.content && edit(p.split("/").slice(1).join("/"), Buffer.from(e.content));
    if (next) { e.content = next; e.size = next.length; }
  });
  return CFB.write(c, {type: "buffer"});
}
const netsOf = model => WaffleHierarchy.compile(Object.assign(Waffle.project("CutiePi", []), {documents: model.documents, library: model.library}), {scope: model.documents[0].netScope, defs: new Map(model.library.map(d => [d.id, d]))}).nets;
const pinsOf = net => [...new Set(net.pins.map(p => (p.ref + "." + p.pin.number).toUpperCase()))].sort().join(" ");

// Every net joins exactly the pins it joins in Capture's own netlist. `renamed` nets are pins that touch without a wire:
// OrCAD makes a name for such a net, and so does Waffle.
function matches(model, netlist, count, renamed) {
  const expected = new Map(), lines = netlist.toString("latin1").split(/\r?\n/);
  let pins;
  lines.forEach((line, i) => {
    if (line === "NET_NAME") expected.set(lines[i + 1].slice(1, -1).toUpperCase(), pins = []);
    else if (line.startsWith("NODE_NAME")) pins.push(line.split(/\s+/).slice(1, 3).join(".").toUpperCase());
  });
  expected.delete("NC");
  const actual = new Map(netsOf(model).map(n => [pinsOf(n), n.name.toUpperCase()])), others = [];
  for (const [net, list] of expected) {
    const key = [...new Set(list)].sort().join(" ");
    assert.ok(actual.has(key), net + " joins exactly the pins OrCAD joins");
    if (actual.get(key) !== net) others.push(net);
  }
  assert.deepEqual([expected.size, others.length], [count, renamed], "nets with another name: " + others);
}

const records = [], outputs = [];
const sink = {
  add(kind, status, ref, reason) { records.push({kind, status, ref, reason}); },
  track(kind, status, ref, target, reason) { records.push({kind, status, ref, reason}); },
  produced(kind, ref, target) { outputs.push(target); }
};
const model = read(source, sink);
matches(model, fixture("cutiepi", "pstxnet.dat"), 241, 5);
{
  const bees = read(fixture("beesafe", "BEESAFE.DSN"));
  matches(bees, fixture("beesafe", "pstxnet.dat"), 38, 17);
  assert.deepEqual(bees.notes, []);
  for (const d of bees.documents) for (const text of ["SARA-G350 Raspberry PI Hat", "A4", "Wednesday, March 18, 2020"])
    assert.ok(d.items.some(i => i.kind === "label" && i.text === text), "the title block shows " + text);
}
{
  assert.deepEqual(read(source), model, "the same model with and without the report");
  assert.equal(new Set(outputs).size, outputs.length, "each object is reported once");
  const left = new Set(outputs);
  for (const d of model.documents) for (const i of d.items) assert.ok(left.delete(i), "the report names every " + i.kind);
  assert.equal(left.size, 0);
  assert.equal(new Set(records.map(r => r.ref.object)).size, records.length, "each source object is counted once");
  for (const r of records) assert.ok(r.status === "kept" || r.reason, r.kind);
  assert.deepEqual(model.documents.map(d => d.name), [...model.documents.map(d => d.name)].sort(), "sheets are in the order Capture shows them");
  assert.deepEqual(model.notes, []);
}
// One hand-made page: each rule that turns a page into nets, with the case that breaks it when it is missing.
{
  const R = WaffleOrcadRecords, none = {displays: [], pairs: [], turns: 0, mirror: false, name: "", library: "lib"};
  const pin = (name, hot, shape = 0x20, type = 4) => ({name, start: [hot[0] - 20, hot[1]], hot, shape, type});
  const symbol = (box, pins) => ({box, pins, primitives: [], flags: 1, prefix: "U", pairs: []});
  // VCC's box is one step wider than its record counts. GATE.Normal has two hidden power pins: Vcc, which is global, and VSS.
  const symbols = {VCC: symbol([0, 0, 30, 10], [pin("VCC", [0, 10])]),
    "GATE.Normal": symbol([0, 0, 40, 20], [pin("IN", [60, 10]), pin("Vcc", [0, 0], 0x80, 7), pin("VSS", [0, 20], 0, 7), pin("X", [60, 20])]),
    "ODD.Normal": symbol([0, 0, 40, 20], [pin("A", [60, 10]), pin("B", [60, 30])])};
  const packages = {DUAL: {prefix: "U", footprint: "", devices: ["1", "2"].map(number => ({cell: "GATE", pins: [{number}, {number: "14"}, {number: "7"}, {number: "9", ignored: true}]}))},
    LONE: {prefix: "U", footprint: "", devices: [{cell: "GATE", pins: [{number: "2"}, {number: ""}]}]},
    ODD: {prefix: "U", footprint: "", devices: [{cell: "ODD", pins: [{number: "1"}, {number: "2"}]}]}};
  const part = (id, ref, pack, device, at, ...wires) => ({...none, id, ref, value: "", block: null, package: pack, device, symbol: (pack === "ODD" ? "ODD" : "GATE") + ".Normal", at, box: [...at, at[0] + 40, at[1] + 20],
    pins: wires.map((wire, n) => ({index: n + 1, flagged: !wire, at: [at[0] + 60, at[1] + 10 + n * 10], wire, net: wire}))});
  const wire = (id, a, b, ...aliases) => ({id, net: id, a, b, dots: 0, aliases: aliases.map(([text, at]) => ({text, at, turn: 0, font: 0}))});
  const pixels = Buffer.alloc(56); [40, 2, 1, 1 | 24 << 16].forEach((v, i) => pixels.writeUInt32LE(v, i * 4)); pixels.set([0, 0, 255, 255, 0, 0], 40);
  const page = {name: "Main", width: 100, height: 100, nets: new Map([[1, ["A"]], [2, ["B"]], [4, ["VCC"]], [9, ["VDD"]], [10, ["VDD"]]]), ports: [], offPage: [], titleBlocks: [],
    wires: [wire(1, [100, 200], [300, 200], ["A", [200, 200]]), wire(2, [200, 100], [200, 300], ["B", [200, 120]]), {...wire(3, [100, 400], [300, 400], ["D[7:0]", [100, 400]]), bus: true},
      wire(4, [500, 500], [600, 500]), wire(5, [160, 610], [900, 610]), wire(6, [260, 710], [900, 710]), wire(7, [900, 620], [950, 620]), wire(8, [50, 600], [100, 600])],
    globals: [{...none, id: 40, name: "VCC", symbol: "VCC", at: [505, 490], box: [], wire: 4}],
    parts: [part(51, "U1", "DUAL", 0, [100, 600], 5), part(52, "U1", "DUAL", 1, [100, 650], 0), part(53, "U1", "LONE", 0, [200, 700], 6),
      part(54, "U9", "ODD", 0, [840, 600], 5, 7), part(55, "U1", "DUAL", 0, [100, 800]),
      {...part(56, "U8", "ODD", 0, [1000, 600]), pins: [1, 2].map(index => ({index, flagged: false, at: [1060, 600 + index * 10], wire: 0, net: 9}))},
      {...none, id: 60, ref: "B1", symbol: "", at: [1000, 100], box: [], block: symbol([0, 0, 200, 100], [pin("IN", [200, 50])]), pins: [{index: 1, at: [1200, 150], wire: 0, net: 0}]}],
    busEntries: [{a: [300, 400], b: [310, 410]}], graphics: [{kind: "bitmap", a: [0, 0], b: [100, 50], data: pixels}]};
  const other = {...page, name: "Other", wires: [wire(1, [100, 200], [300, 200], ["A", [200, 200]])], nets: new Map([[1, ["A"]]]), globals: [], busEntries: [], graphics: [],
    parts: [part(71, "U7", "LONE", 0, [40, 190], 1)]};
  let made;
  globalThis.WaffleOrcadRecords = {...R, open: (...args) => ({...R.open(...args), root: {name: "S", pages: ["Main", "Other"]}, folders: [], text: s => s, page: (_, name) => name === "Main" ? page : other,
    symbol: (_, view) => symbols[view] || null, package: (_, pack) => packages[pack] || null, copy: () => null})};
  try { made = read(source); } finally { globalThis.WaffleOrcadRecords = R; }
  const items = made.documents[0].items, of = kind => items.filter(i => i.kind === kind), [a, b, bus] = of("netlabel");
  assert.ok(a.text === "A" && a.x !== 50.8 && a.y === 50.8, "a label that sits where another net crosses moves along its wire");
  assert.deepEqual([b.text, b.x, b.y], ["B", 50.8, 30.48]);
  // Written this way, a connector on the bus joins D7 on another sheet.
  assert.equal(bus.text, "D[7..0]");
  assert.deepEqual([of("power")[0].x, of("power")[0].y], [127, 127], "a power symbol is on the wire its record names");
  // The first spelling of a name stands for all. Pin 3 has no number of its own, and its position is another pin's number.
  const nets = new Map(netsOf(made).map(n => [n.name, pinsOf(n)]));
  assert.equal(of("power")[0].text, "Vcc");
  assert.equal(nets.get("Vcc"), "U1.14 U1.3 U7.3", "hidden power pins join the net of their name, however it is spelled");
  assert.ok(!nets.has("VSS"), "a hidden pin that is not global joins nothing");
  assert.ok(!nets.get("N00008"), "no wire reaches a hidden pin");
  assert.ok(!made.library.some(d => d.symbol.pins.some(p => p.number === "9")), "a pin that the package ignores is left out");
  assert.equal(nets.get("VDD_9"), "U8.1 U8.2", "power pins that OrCAD joins without a wire, and another net of that name");
  assert.deepEqual([nets.get("A"), nets.get("A_Other")], ["", "U7.2"], "a label joins its own sheet only");
  const links = of("part").map(p => p.link);
  assert.deepEqual(of("part").slice(0, 3).map(p => p.unit), [1, 2, undefined]);
  assert.equal(links[0], links[1], "two sections of one package are one part");
  assert.equal(new Set(links).size, 5, "another part with the same designator is not");
  assert.deepEqual([nets.get("N00005"), nets.get("N00007")], ["U1.1 U9.1", "U9.2"], "a part whose symbol does not fit its pins keeps its nets");
  assert.deepEqual([of("bus").length, of("noerc").length], [1, 1]);
  assert.deepEqual([of("busentry")[0].size, of("busentry")[0].angle], [2.54, 90]);
  assert.deepEqual(of("sheetsymbol")[0].entries.map(e => [e.name, e.side, e.offset]), [["IN", "right", 12.7]]);
  const png = Buffer.from(of("image")[0].src.split(",")[1], "base64");
  assert.deepEqual([...WaffleZip.inflateZlib(png.subarray(41, 41 + png.readUInt32BE(33)))], [0, 255, 0, 0, 0, 0, 255], "a red and a blue pixel");
  assert.equal(made.notes.length, 3, made.notes.join("; "));
}
{
  const library = edit => changed((stream, data) => stream === "Library" ? edit(data) : null);
  // Format 4, which current versions of Capture write, has one more number before the two dates.
  const four = library(b => { b.writeUInt16LE(4, 32); return Buffer.concat([b.subarray(0, 36), Buffer.from([10, 0]), b.subarray(36)]); });
  assert.deepEqual(read(four), read(source), "a format 4 design reads the same");
  const five = library(b => { b.writeUInt16LE(5, 32); return Buffer.concat([b.subarray(0, 36), Buffer.from([10, 0]), b.subarray(36)]); });
  assert.match(read(five).notes.join(), /newer file format \(5\..*Check its nets/);
  // A record that is damaged, and a list at the end that this version of Waffle does not read.
  const mark = Buffer.from([0xff, 0xe4, 0x5c, 0x39]), page = "/Pages/" + model.documents[0].name;
  for (const damage of [b => { b[b.lastIndexOf(mark, b.lastIndexOf(mark) - 1)] = 0; }, b => { b[b.length - 1] = 1; }]) {
    const damaged = read(changed((stream, data) => stream.endsWith(page) ? (damage(data), data) : null));
    assert.deepEqual(damaged.notes, ["Unreadable records left out on sheet " + model.documents[0].name + ". Check its nets"]);
  }
  assert.throws(() => read(Buffer.from('(pcb "board.dsn" (parser))')), /not an OrCAD Capture design.*Specctra/);
  assert.throws(() => read(library(b => { b.writeUInt16LE(2, 32); return b; })), /old version of OrCAD Capture \(file format 2\./);
  assert.throws(() => read(library(b => { b.write("FILE_FMT_SYENCRYPT", 0, "latin1"); return b; })), /protected by a password/);
  assert.throws(() => read(library(b => b.subarray(0, 60))), /damaged/);
}
console.log("OrCAD import: nets match Capture's own netlist");
