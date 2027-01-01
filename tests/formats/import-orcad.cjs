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
// Hand-made pages: each rule that turns a page into nets, with the case that breaks it when it is missing.
{
  const R = WaffleOrcadRecords, placed = {displays: [], pairs: [], turns: 0, mirror: false, name: "", library: "", box: []};
  const HIDDEN = 0, GLOBAL = 0x80, SHOWN = 0x20, SIGNAL = 4, POWER = 7;
  const pin = (name, hot, shape = SHOWN, type = SIGNAL) => ({name, start: [hot[0] - 20, hot[1]], hot, shape, type});
  const symbol = (box, ...pins) => ({box, pins, primitives: [], flags: 1, prefix: "U", pairs: []});
  const pack = (cell, ...sections) => ({prefix: "U", footprint: "", devices: sections.map(numbers => ({cell, pins: numbers.map(n => ({number: n.replace("!", ""), ignored: n.startsWith("!")}))}))});
  const wire = (id, a, b, more) => ({id, net: id, a, b, dots: 0, aliases: [], ...more});
  const label = (text, at) => ({aliases: [{text, at, turn: 0, font: 0}]});
  // A part whose pins are 10 apart and 60 to the right of it. A pin is given as its wire, or 0.
  const part = (id, ref, name, at, wires, device = 0) => ({...placed, id, ref, value: "", block: null, package: name, device, symbol: name + ".Normal", at, box: [...at, at[0] + 40, at[1] + 20],
    pins: wires.map((wire, n) => ({index: n + 1, flagged: !wire, at: [at[0] + 60, at[1] + 10 + n * 10], wire, net: wire}))});
  // Imports pages that hold only the lists a case needs. `nets` are the pins that each net joins.
  function imported(pages, symbols = {}, packages = {}, created = 1) {
    const all = pages.map((page, n) => ({name: "Page" + n, width: 100, height: 100, nets: new Map(), ports: [], offPage: [], titleBlocks: [], wires: [], globals: [], parts: [], busEntries: [], graphics: [], ...page}));
    globalThis.WaffleOrcadRecords = {...R, open: () => ({version: [R.NEWEST, 0], created, fonts: [], text: s => s, root: {name: "S", pages: all.map(p => p.name)}, folders: [], page: (_, name) => all.find(p => p.name === name),
      symbol: (_, name) => symbols[name] || null, package: (_, name) => packages[name] || null})};
    try {
      const model = read([]), items = model.documents.flatMap(d => d.items);
      return {...model, of: kind => items.filter(i => i.kind === kind), nets: Object.fromEntries(netsOf(model).map(n => [n.name, pinsOf(n)]))};
    } finally { globalThis.WaffleOrcadRecords = R; }
  }
  // Two pins, 10 apart, that the part of `part` fits.
  const pair = symbol([0, 0, 40, 20], pin("A", [60, 10]), pin("B", [60, 20]));
  {
    const {of} = imported([{nets: new Map([[1, ["A"]], [2, ["B"]]]), wires: [wire(1, [100, 200], [300, 200], label("A", [200, 200])), wire(2, [200, 100], [200, 300], label("B", [200, 120]))]}]), [a, b] = of("netlabel");
    assert.ok(a.text === "A" && a.x !== 50.8 && a.y === 50.8, "a label that sits where another net crosses moves along its wire");
    assert.deepEqual([b.text, b.x, b.y], ["B", 50.8, 30.48]);
  }
  {
    const {of} = imported([{wires: [wire(3, [100, 400], [300, 400], {bus: true, ...label("D[7:0]", [100, 400])})], busEntries: [{a: [300, 400], b: [310, 410]}]}]), [entry] = of("busentry");
    assert.equal(of("bus").length, 1);
    assert.equal(of("netlabel")[0].text, "D[7..0]", "written this way, a connector on the bus joins D7 on another sheet");
    assert.deepEqual([entry.size, entry.angle], [2.54, 90]);
  }
  {
    // The box of VCC is one step wider than its record counts. OP.Normal has two hidden power pins, and Vcc is global.
    const {of, nets, library} = imported([{nets: new Map([[4, ["VCC"]]]), wires: [wire(4, [500, 500], [600, 500]), wire(5, [160, 610], [900, 610]), wire(8, [50, 600], [100, 600])],
      globals: [{...placed, id: 40, name: "VCC", symbol: "VCC", at: [505, 490], wire: 4}], parts: [part(51, "U1", "OP", [100, 600], [5]), part(52, "U2", "OP", [100, 800], [0])]}],
      {VCC: symbol([0, 0, 30, 10], pin("VCC", [0, 10])), "OP.Normal": symbol([0, 0, 40, 20], pin("IN", [60, 10]), pin("Vcc", [0, 0], GLOBAL, POWER), pin("VSS", [0, 20], HIDDEN, POWER), pin("X", [60, 20]))},
      {OP: pack("OP", ["1", "14", "7", "!9"])});
    assert.deepEqual([of("power")[0].x, of("power")[0].y], [127, 127], "a power symbol is on the wire its record names");
    assert.equal(nets.VCC ?? nets.Vcc, "U1.14 U2.14", "hidden power pins join the net of their name, however it is spelled");
    assert.ok(!("VSS" in nets), "a hidden pin that is not global joins nothing");
    assert.ok(!nets.N00008, "no wire reaches a hidden pin");
    assert.ok(!library[0].symbol.pins.some(p => p.number === "9"), "a pin that the package ignores is left out");
    assert.equal(of("noerc").length, 1, "a no-connect mark on the pin that has one");
  }
  {
    const joined = part(56, "U8", "DUO", [1000, 600], [0, 0]); for (const p of joined.pins) Object.assign(p, {flagged: false, net: 9});
    const {nets} = imported([{nets: new Map([[9, ["VDD"]], [10, ["VDD"]]]), parts: [joined]}], {"DUO.Normal": pair}, {DUO: pack("DUO", ["1", "2"])});
    assert.equal(nets.VDD_9, "U8.1 U8.2", "power pins that OrCAD joins without a wire, and another net of that name");
  }
  {
    const page = {nets: new Map([[1, ["A"]]]), wires: [wire(1, [100, 200], [300, 200], label("A", [200, 200]))]};
    const {nets} = imported([page, {...page, parts: [part(71, "U7", "DUO", [40, 190], [1, 0])]}], {"DUO.Normal": pair}, {DUO: pack("DUO", ["1", "2"])});
    assert.deepEqual([nets.A, nets.A_Page1], ["", "U7.1"], "a label joins its own sheet only");
  }
  {
    const links = (ref, created) => imported([{parts: [part(51, ref, "DUO", [0, 0], [0, 0])]}], {"DUO.Normal": pair}, {DUO: pack("DUO", ["1", "2"])}, created).of("part")[0].link;
    assert.equal(links("U1", 1), links("U2", 1), "a part keeps its link, and so its place on a board, when the design is annotated again");
    assert.notEqual(links("U1", 1), links("U1", 2), "a record of another design is another part");
  }
  {
    const joined = part(56, "U8", "DUO", [1000, 600], [0, 0]); Object.assign(joined.pins[0], {flagged: false, net: 4});
    const {nets, notes} = imported([{nets: new Map([[4, ["VCC"]]]), wires: [wire(4, [60, 10], [90, 10], label("VCC", [70, 10]))], parts: [joined, part(57, "U9", "DUO", [0, 0], [4, 0])]}], {"DUO.Normal": pair}, {DUO: pack("DUO", ["1", "2"])});
    assert.equal(nets.VCC, "U8.1 U9.1", "a power pin that OrCAD joins to a wire elsewhere");
    assert.deepEqual(notes, []);
  }
  {
    // Two symbols of a package that is missing from the design. Their hidden pins are drawn at one place.
    const hidden = name => pin(name, [0, 0], GLOBAL, POWER), {nets, library, notes} = imported([{parts: [part(51, "U1", "LOST", [0, 0], [0]), {...part(52, "U2", "LOST", [0, 200], [0]), symbol: "OTHER.Normal"}]}],
      {"LOST.Normal": symbol([0, 0, 40, 20], pin("A", [60, 10]), hidden("VCC"), hidden("GND")), "OTHER.Normal": symbol([0, 0, 40, 20], pin("B", [60, 10]))});
    assert.deepEqual([nets.VCC, nets.GND], ["U1.2", "U1.3"], "hidden pins at one place are not joined");
    assert.equal(library.length, 2, "each symbol is its own");
    assert.match(notes.join(), /without a number.*LOST/);
  }
  {
    // The pin's record names a wire that ends one step away from it.
    const {notes} = imported([{wires: [wire(5, [60, 20], [90, 20])], parts: [part(51, "U1", "DUO", [0, 0], [5, 0])]}], {"DUO.Normal": pair}, {DUO: pack("DUO", ["1", "2"])});
    assert.match(notes.join(), /not on the wire.*Page0/);
  }
  {
    const {of, nets} = imported([{wires: [1, 2, 3, 4].map(n => wire(n, [60, n * 100 + 10 * (n % 2 ? 1 : 2)], [90, n * 100 + 10 * (n % 2 ? 1 : 2)])),
      parts: [part(51, "U1", "DUAL", [0, 100], [1, 0]), part(52, "U1", "DUAL", [0, 200], [0, 2], 1), part(53, "U1", "DUO", [0, 300], [3, 0]), part(54, "U1", "DUAL", [0, 500], [0, 0])]}],
      {"DUO.Normal": pair}, {DUO: pack("DUO", ["1", "2"]), DUAL: pack("DUO", ["1", ""], ["2", ""])});
    const [first, second, ...others] = of("part");
    assert.ok(first.link === second.link && first.unit === 1 && second.unit === 2, "two sections of one package are one part");
    assert.equal(new Set([first, ...others].map(p => p.link)).size, 3, "another part with the same designator is not");
    assert.equal(nets.N00002, "U1.4", "a pin without a number takes no number of another section");
  }
  {
    const {nets, notes} = imported([{wires: [wire(5, [60, 10], [90, 10]), wire(7, [60, 20], [90, 20])], parts: [part(54, "U9", "ODD", [0, 0], [5, 7])]}], {"ODD.Normal": symbol([0, 0, 40, 20], pin("A", [60, 10]), pin("B", [60, 30]))}, {ODD: pack("ODD", ["1", "2"])});
    assert.deepEqual([nets.N00005, nets.N00007], ["U9.1", "U9.2"], "a part whose symbol does not fit its pins keeps its nets");
    assert.match(notes.join(), /drawn as boxes/);
  }
  {
    const {of, notes} = imported([{parts: [{...part(60, "B1", "", [1000, 100], []), block: symbol([0, 0, 200, 100], pin("IN", [200, 50])), pins: [{index: 1, at: [1200, 150], wire: 0, net: 0}]}]}]);
    assert.deepEqual(of("sheetsymbol")[0].entries.map(e => [e.name, e.side, e.offset]), [["IN", "right", 12.7]]);
    assert.match(notes.join(), /hierarchical blocks are not imported yet.*B1/);
  }
  {
    // Two pixels of 24 bits, stored blue first.
    const data = Buffer.alloc(56); [40, 2, 1, 1 | 24 << 16].forEach((v, i) => data.writeUInt32LE(v, i * 4)); data.set([0, 0, 255, 255, 0, 0], 40);
    const {of} = imported([{graphics: [{kind: "bitmap", a: [0, 0], b: [100, 50], data}]}]), png = Buffer.from(of("image")[0].src.split(",")[1], "base64");
    assert.deepEqual([...WaffleZip.inflateZlib(png.subarray(41, 41 + new DataView(png.buffer, png.byteOffset).getUint32(33)))], [0, 255, 0, 0, 0, 0, 255], "a red and a blue pixel");
  }
}
{
  const library = edit => changed((stream, data) => stream === "Library" ? edit(data) : null);
  // Format 4, which current versions of Capture write, has one more number before the two dates.
  const four = library(b => { b.writeUInt16LE(4, 32); return Buffer.concat([b.subarray(0, 36), Buffer.from([10, 0]), b.subarray(36)]); });
  assert.deepEqual(read(four), read(source), "a format 4 design reads the same");
  const five = library(b => { b.writeUInt16LE(5, 32); return Buffer.concat([b.subarray(0, 36), Buffer.from([10, 0]), b.subarray(36)]); });
  assert.match(read(five).notes.join(), /newer file format \(5\..*Check its nets/);
  // A record that is damaged, and a list at the end that this version of Waffle does not read.
  const mark = "\xff\xe4\x5c\x39", page = "/Pages/" + model.documents[0].name;
  for (const damage of [b => { const s = b.toString("latin1"); b[s.lastIndexOf(mark, s.lastIndexOf(mark) - 1)] = 0; }, b => { b[b.length - 1] = 1; }]) {
    const damaged = read(changed((stream, data) => stream.endsWith(page) ? (damage(data), data) : null));
    assert.deepEqual(damaged.notes, ["Unreadable records left out on sheet " + model.documents[0].name + ". Check its nets"]);
  }
  assert.throws(() => read(Buffer.from('(pcb "board.dsn" (parser))')), /not an OrCAD Capture design.*Specctra/);
  assert.throws(() => read(library(b => { b.writeUInt16LE(2, 32); return b; })), /old version of OrCAD Capture \(file format 2\./);
  assert.throws(() => read(library(b => { b.write("FILE_FMT_SYENCRYPT", 0, "latin1"); return b; })), /protected by a password/);
  assert.throws(() => read(library(b => b.subarray(0, 60))), /damaged/);
}
console.log("OrCAD import: nets match Capture's own netlist");
