"use strict";
// Reads a real OrCAD Capture design and compares its nets with the netlist Capture writes for it.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
for (const mod of ["model", "sch-semantics", "sch-objects", "hierarchy", "multichannel", "import-link", "spatial", "net-intent", "zip", "source-file", "import-formats", "sch-curves", "orcad-records", "import-orcad"])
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
function matches(model, netlist, count, renamed, apart = []) {
  const expected = new Map(), lines = netlist.toString("latin1").split(/\r?\n/);
  let pins;
  lines.forEach((line, i) => {
    if (line === "NET_NAME") expected.set(lines[i + 1].slice(1, -1).toUpperCase(), pins = []);
    else if (line.startsWith("NODE_NAME")) pins.push(line.split(/\s+/).slice(1, 3).join(".").toUpperCase());
  });
  for (const net of ["NC", ...apart]) expected.delete(net);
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
// A design whose blocks have their sheets in nine other files, opened together.
{
  const files = ["12RGB_IS31FL3236", "CLAYR6", "ESP8266EX", "I2C_SUPPORT", "LM3658_BATTERY_CHARGER", "MK64FN1M0VLL12", "MPU9250", "NRF24L01P", "PIEZO", "TPS61201"]
    .map(f => ({name: f + ".DSN", bytes: new Uint8Array(fixture("clay", f + ".DSN"))}));
  const open = list => { const results = Waffle.withRevisionIds("a".repeat(64), () => WaffleImportFormats.readSet(list)); return {documents: results.flatMap(r => r.documents), library: results.flatMap(r => r.library), notes: results.flatMap(r => r.notes)}; };
  for (const list of [files, [...files].reverse()]) {
    const clay = open(list);
    // Other names: 23 that the netlist cuts at 31 characters, 4 of nets with two names, and 1 that OrCAD makes up.
    // VDD_RTC is one pin, which its package ignores.
    matches(clay, fixture("clay", "pstxnet.dat"), 163, 28, ["VDD_RTC"]);
    assert.deepEqual(clay.notes, []);
  }
  assert.equal(WaffleImportLink.namingFile(open(files).documents, files).name, "CLAYR6.DSN", "the design at the top names the project");
  const alone = open(files.filter(f => f.name === "CLAYR6.DSN"));
  assert.equal(alone.notes.length, 9);
  assert.ok(alone.notes.includes("Blocks without their sheets: IMU. Its sheets are in MPU9250.DSN. Open both files together."));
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
  const pin = (name, hot, shape = SHOWN, type = SIGNAL) => ({name, start: [hot[0] - 20, hot[1]], hot, shape, type, displays: []});
  const symbol = (box, ...pins) => ({box, pins, primitives: [], flags: 1, prefix: "U", pairs: []});
  const pack = (cell, ...sections) => ({prefix: "U", footprint: "", devices: sections.map(numbers => ({cell, pins: numbers.map(n => ({number: n.replace("!", ""), ignored: n.startsWith("!")}))}))});
  const wire = (id, a, b, more) => ({id, net: id, a, b, dots: 0, aliases: [], displays: [], pairs: [], width: 3, style: 5, ...more});
  const label = (text, at) => ({aliases: [{text, at, turn: 0, font: 0}]});
  // A part whose pins are 10 apart and 60 to the right of it. A pin is given as its wire, or 0.
  const part = (id, ref, name, at, wires, device = 0) => ({...placed, id, ref, value: "", block: null, package: name, device, symbol: name + ".Normal", at, box: [...at, at[0] + 40, at[1] + 20],
    pins: wires.map((wire, n) => ({index: n + 1, flagged: !wire, at: [at[0] + 60, at[1] + 10 + n * 10], wire, net: wire, displays: []}))});
  // A design whose pages hold only the lists a case needs. `below` has the pages of other schematics by name, and `tree` the occurrences.
  function design(pages, symbols = {}, packages = {}, {created = 1, below = {}, tree = [], named = [], objects = new Map(), ...more} = {}) {
    const empty = {width: 100, height: 100, nets: new Map(), ports: [], offPage: [], titleBlocks: [], wires: [], globals: [], parts: [], busEntries: [], graphics: [], checkMarks: [], titled: true, plain: true};
    const folders = new Map(Object.entries({S: pages, ...below}).map(([name, list]) => [name, {name, pages: list.map((_, n) => "Page" + n), list: list.map((page, n) => ({name: "Page" + n, ...empty, ...page, parts: (page.parts || []).map(p => ({...p}))}))}]));
    return {version: [R.NEWEST, 0], created, fonts: [], slots: [], text: s => s, root: folders.get("S"), folders, page: (f, name) => f.list.find(p => p.name === name), occurrences: () => ({named, objects, children: tree.map(o => o)}),
      symbol: (_, name) => symbols[name] || null, package: (_, name) => packages[name] || null, ...more};
  }
  // Opens designs together, by file name. `nets` are the pins that each net joins, and `reasons` what the import report says of each kind of object.
  function opened(designs) {
    const reasons = new Map(), tell = (kind, reason) => { if (reason) reasons.set(kind, [...reasons.get(kind) || [], reason]); }, fidelity = {add: (kind, status, ref, reason) => tell(kind, reason), track: (kind, status, ref, items, reason) => tell(kind, reason)};
    const files = Object.keys(designs).map((name, n) => ({name, bytes: Uint8Array.of(n)}));
    globalThis.WaffleOrcadRecords = {...R, open: bytes => designs[files[bytes[0]].name]};
    try {
      const results = Waffle.withRevisionIds("a".repeat(64), () => WaffleImportFormats.readSet(files, {fidelity}));
      const model = {documents: results.flatMap(r => r.documents), library: results.flatMap(r => r.library), notes: results.flatMap(r => r.notes)}, items = model.documents.flatMap(d => d.items);
      return {...model, reasons: {get: kind => reasons.get(kind)?.join(" ")}, of: kind => items.filter(i => i.kind === kind), nets: Object.fromEntries(netsOf(model).map(n => [n.name, pinsOf(n)]))};
    } finally { globalThis.WaffleOrcadRecords = R; }
  }
  const imported = (...args) => opened({"CutiePi.dsn": design(...args)});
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
    const links = (ref, created) => imported([{parts: [part(51, ref, "DUO", [0, 0], [0, 0])]}], {"DUO.Normal": pair}, {DUO: pack("DUO", ["1", "2"])}, {created}).of("part")[0].link;
    assert.equal(links("U1", 1), links("U2", 1), "a part keeps its link, and so its place on a board, when the design is annotated again");
    assert.notEqual(links("U1", 1), links("U1", 2), "a record of another design is another part");
  }
  {
    const shorted = {"SIX.Normal": {...symbol([0, 0, 40, 40], pin("VDD", [60, 10]), pin("VDD1", [60, 20]), pin("GND", [60, 30]), pin("TAB", [60, 40])), pairs: [["PACK_SHORT", "(Vdd,VDD1)(GND,PAD)"]]}};
    const page = {nets: new Map([[1, ["VCC"]]]), wires: [wire(1, [60, 10], [90, 10], label("VCC", [70, 10]))], parts: [part(58, "U3", "SIX", [0, 0], [1, 0, 0, 0])]};
    assert.equal(imported([page], shorted, {SIX: pack("SIX", ["1", "!2", "3", "!4"])}).nets.VCC, "U3.1 U3.2", "a pin that the package joins to another inside is on its net");
    const sections = imported([page], shorted, {SIX: pack("SIX", ["1", "!2", "3", "!4"], ["5", "6", "7", "8"])});
    assert.equal(sections.nets.VCC, "U3.1", "a section leaves out a pin that another one has");
  }
  // Blocks. BUF has a port, a part on each of two pages, and a connector that joins the two.
  {
    const symbols = {"DUO.Normal": pair, PORT: symbol([0, 0, 10, 10], pin("P", [0, 0]))}, packages = {DUO: pack("DUO", ["1", "2"])};
    const at = (id, name, [x, y], wire) => ({...placed, id, name, symbol: "PORT", at: [x, y], wire, type: 0});
    const block = (id, ref, schematic, wires, file = "") => ({...part(id, ref, "", [0, id * 10], wires), block: symbol([0, 0, 60, 20], pin("IN", [60, 10])), file, schematic});
    const first = {nets: new Map([[11, ["IN"]], [12, ["X"]]]), wires: [wire(11, [60, 10], [90, 10]), wire(12, [60, 20], [90, 20])], ports: [at(20, "IN", [90, 10], 11)], offPage: [at(21, "X", [90, 20], 12)], parts: [part(30, "R?", "DUO", [0, 0], [11, 12])]};
    const second = {nets: new Map([[12, ["X"]], [13, ["LOCAL"]]]), wires: [wire(12, [60, 10], [90, 10]), wire(13, [60, 20], [90, 20], label("LOCAL", [70, 20]))], offPage: [at(22, "X", [90, 10], 12)], parts: [part(31, "R?", "DUO", [0, 0], [12, 13])]};
    const root = {nets: new Map([[1, ["A"]], [2, ["B"]]]), wires: [wire(1, [60, 1010], [90, 1010], label("A", [70, 1010])), wire(2, [60, 2010], [90, 2010], label("B", [70, 2010]))], parts: [block(100, "BLK?", "BUF", [1]), block(200, "BLK?", "BUF", [2])]};
    const occurrence = (of, ref, ...children) => ({of, ref, values: [], numbers: new Map(), pinNames: [], named: [], objects: new Map(), children});
    const tree = [occurrence(100, "BUF1", occurrence(30, "R1"), occurrence(31, "R2")), occurrence(200, "BUF2", occurrence(30, "R11"), occurrence(31, "R12"))];
    const made = imported([root], symbols, packages, {below: {BUF: [first, second], OLD: [first]}, tree}), joined = Object.values(made.nets).sort();
    assert.deepEqual([made.nets.A, made.nets.B], ["R1.1", "R11.1"], "a port joins the wire at its own placement's block");
    assert.ok(joined.includes("R1.2 R2.1") && joined.includes("R11.2 R12.1"), "a connector joins the pages of one placement only");
    assert.ok(joined.includes("R2.2") && joined.includes("R12.2"), "a label in a block stays in its placement");
    assert.deepEqual(made.documents.map(d => d.name), ["Page0", "BUF", "BUF - Page0", "BUF - Page1"]);
    assert.deepEqual(made.of("sheetsymbol").map(s => s.name), ["BUF1", "BUF2", "BUF - Page0", "BUF - Page1"]);
    assert.deepEqual(made.notes, ["Schematics that the design does not use left out: OLD"]);
    const twice = imported([root], symbols, packages, {below: {BUF: [first, {...first, parts: [{...first.parts[0], id: 32}]}]}, tree: [occurrence(100, "BUF1", occurrence(30, "R1"), occurrence(32, "R2"))]});
    assert.ok(twice.nets.A.includes("R1.1") && twice.nets.A.includes("R2.1"), "a port of two pages joins both");
    assert.deepEqual(twice.documents[1].items.filter(i => i.text === "IN").map(i => i.kind), ["port", "netlabel"], "and is one port on the sheet that holds them");
    const single = imported([root], symbols, packages, {below: {BUF: [first]}, tree});
    assert.ok(Object.values(single.nets).includes("R1.2") && Object.values(single.nets).includes("R11.2"), "a connector in a block of one page too");
    const plain = imported([root], symbols, packages, {below: {BUF: [{...first, offPage: []}]}, tree: [occurrence(100, ""), occurrence(200, "")]});
    assert.equal(plain.documents.length, 2, "a block of one page without connectors is that page");
    assert.ok(!plain.of("part")[0].instanceRefs && plain.of("part")[0].ref === "R?", "a part without a designator of its own keeps the drawn one");
    const ids = imported([{parts: [part(30, "U1", "DUO", [0, 0], [0, 0]), block(100, "B", "BUF", [0])]}], symbols, packages, {below: {BUF: [second, first]}}).of("part").map(p => p.link);
    assert.equal(new Set(ids).size, 3, "records of two schematics with one id are two parts");
    // TOP has a block in MID, and that one a block in LOW.
    const chain = (order, more = {}) => { const all = {"TOP.DSN": design([{parts: [block(100, "M", "S", [0], "..\\mid\\MID.DSN")]}], symbols, packages, {tree: [occurrence(100, "M1", occurrence(200, "L1", {...occurrence(30, "R7"), values: [["Value", "top"]]}))]}),
      "MID.DSN": design([{parts: [block(200, "L", "S", [0], "LOW.DSN")]}], symbols, packages, {tree: [occurrence(200, "L9", occurrence(30, "R9"))]}), "LOW.DSN": design([{...first, offPage: []}], symbols, packages, {tree: [occurrence(30, "R8")]}), ...more};
      return opened(Object.fromEntries(order.map(f => [f, all[f]]))); };
    for (const order of [["TOP.DSN", "MID.DSN", "LOW.DSN"], ["LOW.DSN", "MID.DSN", "TOP.DSN"]]) {
      const {of, documents} = chain(order);
      assert.deepEqual([of("part")[0].ref, of("part")[0].value], ["R7", "top"], "the design at the top says what the parts of a lower file are");
      assert.deepEqual(documents.map(d => d.name).sort(), ["LOW", "MID", "Page0"]);
    }
    const twins = chain(["TOP.DSN", "a/MID.DSN", "b/mid.dsn"], {"a/MID.DSN": design([{}]), "b/mid.dsn": design([{}])});
    assert.deepEqual(twins.notes, ["Blocks without their sheets: M. Its sheets are in MID.DSN, and several of the opened files have that name."]);
    const own = (of, ref, footprint) => ({...occurrence(of, ref), values: [["PCB Footprint", footprint], ["Value", "4k7"], ["Maker", "ACME"]]});
    const valued = imported([{parts: [part(30, "U1", "DUO", [0, 0], [0, 0])]}], symbols, packages, {tree: [own(30, "U1", "RC0402")]}), [u1] = valued.of("part");
    assert.deepEqual([valued.library.find(d => d.id === u1.def)?.footprintName, u1.value, u1.parameters.Maker], ["RC0402", "4k7", "ACME"], "a part has the properties of its placement");
    const differing = imported([root], symbols, packages, {below: {BUF: [{...first, offPage: []}]}, tree: [occurrence(100, "BUF1", own(30, "R1", "RC0402")), occurrence(200, "BUF2", own(30, "R11", "RC0603"))]});
    assert.deepEqual(differing.notes, ["Parts whose placements have different properties, which have those of one placement: R11"]);
    const numbered = imported([{parts: [part(30, "U1", "DUO", [0, 0], [0, 0])]}], symbols, packages, {tree: [{...occurrence(30, "U4"), numbers: new Map([[0, "2"], [1, "1"]])}]});
    assert.deepEqual([numbered.notes, numbered.library[0].symbol.pins.map(p => p.number)], [[], ["2", "1"]], "a part has the pin numbers of its placement");
    // The ids of two schematics can be equal. What is said of one of them changes nothing of the other.
    const two = imported([{parts: [{...part(30, "U1", "DUO", [0, 0], [0, 0]), value: "root"}, block(100, "B", "BUF", [0])]}], symbols, packages, {below: {BUF: [{parts: [part(30, "R?", "DUO", [0, 0], [0, 0])]}]},
      tree: [occurrence(100, "B", {...own(30, "R5", "RC0402"), numbers: new Map([[0, "2"], [1, "1"]])}), occurrence(30, "U3")]});
    assert.deepEqual(two.of("part").map(p => [p.ref, p.value, two.library.find(d => d.id === p.def).symbol.pins.map(n => n.number).join()]), [["U3", "root", "1,2"], ["R5", "4k7", "2,1"]], "a part in a block and one beside it with the same id");
    // Two placements of one section of a package, each with the numbers of another one.
    const halves = {HALF: pack("DUO", ["1", "2"], ["3", "4"])}, numbers = (...list) => ({numbers: new Map(list.map((n, i) => [i, n]))});
    const half = (...says) => imported([{wires: [1, 2].map(n => wire(n, [60, n * 100 + 10], [90, n * 100 + 10])), parts: [part(51, "U?", "HALF", [0, 100], [1, 0]), part(52, "U?", "HALF", [0, 200], [2, 0])]}], {...symbols, "HALF.Normal": pair}, halves, {tree: says.map((more, n) => ({...occurrence(51 + n, "U1"), ...more}))});
    const annotated = half({}, numbers("3", "4")), strange = half({}, numbers("8", "9"));
    assert.deepEqual([annotated.nets, annotated.of("part").map(p => p.unit), annotated.notes], [{N00001: "U1.1", N00002: "U1.3"}, [1, 2], []], "the section with the numbers that Capture shows");
    assert.deepEqual(strange.notes, ["Pin numbers that no section of the package has are not kept. Check the nets of U1"]);
    assert.match(strange.reasons.get("Part"), /pin numbers that no section of its package has\. Check its nets/);
    const renumbered = imported([{parts: [part(30, "U1", "DUO", [0, 0], [0, 0])]}], symbols, {DUO: pack("DUO", ["1", ""])}, {tree: [{...occurrence(30, "U1"), ...numbers("2")}]}).library[0].symbol.pins.map(p => p.number);
    assert.equal(new Set(renumbered).size, 2, "a pin without a number takes none that an occurrence gives to another one");
    // What is cleared stays so, and what Capture shows in place of the page's own is named.
    const bare = {...part(30, "U1", "DUO", [0, 0], [0, 0]), value: "1k", pairs: [["PCB Footprint", "RC0402"], ["Maker", "ACME"]]}, foot = {DUO: {...packages.DUO, footprint: "LIB"}};
    const cleared = imported([{parts: [bare]}], symbols, foot, {tree: [{...occurrence(30, "U1"), values: [["PCB Footprint", ""], ["Maker", ""], ["Value", "2k"]]}]}), [item] = cleared.of("part");
    assert.deepEqual([cleared.library[0].footprintName, item.parameters?.Maker, item.value], ["", undefined, "2k"], "a footprint and a property that a placement clears");
    assert.match(cleared.reasons.get("Part"), /does not show: PCB Footprint, Maker, Value\./);
    const title = {...placed, id: 9, symbol: "T", at: [0, 0], pairs: [["Title", "Board"], ["Doc", "D1"]], displays: ["Title", "Doc", "Page Number"].map(name => ({name, at: [0, 0], font: 0, turn: 0, colour: 48, mode: 1, hold: 1}))};
    const titled = imported([{titleBlocks: [title]}], {T: symbol([0, 0, 100, 50])}, {}, {objects: new Map([[9, {values: [["Doc", ""], ["Page Number", "7"]]}]])});
    assert.deepEqual([titled.documents[0].parameters, titled.of("label").map(i => i.text)], [{Title: "Board", "Page Number": "7"}, ["Board", "7"]], "a title block shows what its placement says");
    // A sheet that is placed twice. An occurrence without a designator has the one that is drawn on the page.
    const sheet = {...first, offPage: [], parts: [{...part(30, "R9", "DUO", [0, 0], [11, 0]), value: "page"}]}, says = (ref, value) => ({...occurrence(30, ref), values: value ? [["Value", value]] : []});
    const placing = (one, two) => { const {nets, of} = imported([root], symbols, packages, {below: {BUF: [sheet]}, tree: [occurrence(100, "", one), two && occurrence(200, "", two)].filter(Boolean)}), [item] = of("part"); return [nets.A, nets.B, item.ref, item.value]; };
    assert.deepEqual(placing(says("R1"), says("")), ["R1.1", "R9.1", "R1", "page"], "the second placement is as drawn");
    assert.deepEqual(placing(says(""), says("R2")), ["R9.1", "R2.1", "R9", "page"], "the first placement is as drawn");
    assert.deepEqual(placing(says("R1")), ["R1.1", "R9.1", "R1", "page"], "a placement that the design says nothing of is as drawn");
    const turned = imported([root], symbols, packages, {below: {BUF: [sheet]}, tree: [occurrence(200, "", says("R2", "2k")), occurrence(100, "", says("R1", "1k"))]});
    assert.deepEqual([turned.nets.A, turned.nets.B, turned.of("part")[0].ref, turned.of("part")[0].value], ["R1.1", "R2.1", "R2", "2k"], "the designator and the value are of one placement");
    // Two designs at the top that share a file, opened together.
    const opens = (file, schematic, ...refs) => design([{...root, parts: refs.map((_, n) => block((n + 1) * 100, "B" + n, schematic, [n + 1], file))}], symbols, packages, {created: refs.length + 1, tree: refs.map((ref, n) => occurrence((n + 1) * 100, "", occurrence(30, ref)))});
    const shared = opened({"T1.DSN": opens("LOW.DSN", "S", "R1", "R2"), "T2.DSN": opens("LOW.DSN", "S", "R5"), "LOW.DSN": design([{...sheet, ports: []}], symbols, packages, {created: 9, tree: [occurrence(30, "R8")]})});
    assert.deepEqual([...new Set(netsOf(shared).flatMap(n => n.pins.filter(p => p.pin.number === "1").map(p => p.ref)))].sort(), ["R1", "R2", "R5"], "each design gives the parts of a shared file its own designators");
    assert.match(imported([{}], {}, {}, {tree: null}).notes.join(), /^The list of designators in the design cannot be read/);
    const broken = [block(100, "A", "NONE", [0]), block(200, "B", "S", [0]), block(300, "C", "S", [0], "C:\\x\\other.dsn")];
    assert.deepEqual(imported([{parts: broken}], symbols).notes, ["A. The design has no schematic NONE.", "C. Its sheets are in other.dsn. Open both files together.", "B. Its schematic contains itself."].map(s => "Blocks without their sheets: " + s));
    // A schematic that the root of its own file does not use.
    for (const list of [{"TOP.DSN": opens("LOW.DSN", "LIB", "R1"), "LOW.DSN": design([{}], symbols, packages, {below: {LIB: [sheet]}})}, {"TOP.DSN": opens("x\\TOP.DSN", "LIB", "R1")}]) {
      const own = list["TOP.DSN"]; if (!list["LOW.DSN"]) own.folders.set("LIB", design([], symbols, packages, {below: {LIB: [sheet]}}).folders.get("LIB"));
      const reached = opened(list);
      assert.deepEqual([reached.nets.A, reached.notes], ["R1.1", []], "a block opens a schematic that nothing else uses");
    }
    const missing = opened({"TOP.DSN": opens("LOW.DSN", "NONE", "R1"), "LOW.DSN": design([{}])});
    assert.deepEqual(missing.notes, ["Blocks without their sheets: B0. LOW.DSN has no schematic NONE."]); assert.match(missing.reasons.get("Hierarchical block"), /LOW\.DSN has no schematic NONE/);
    const torn = design([{}], symbols, packages, {below: {LIB: [sheet]}}), {page} = torn; torn.page = (f, name) => { if (f.name === "LIB") throw Error("torn"); return page(f, name); };
    for (const order of [["TOP.DSN", "LOW.DSN"], ["LOW.DSN", "TOP.DSN"]])
      assert.throws(() => opened(Object.fromEntries(order.map(f => [f, f === "LOW.DSN" ? torn : opens("LOW.DSN", "LIB", "R1")]))), /^Error: LOW\.DSN — torn/, "the file with the damage is named");
    const loop = opened({"A.DSN": opens("B.DSN", "S", "R1"), "B.DSN": opens("A.DSN", "S", "R2")});
    assert.deepEqual(loop.notes, ["Blocks without their sheets: B0. Its schematic contains itself."], "a loop through two files");
    assert.match(loop.reasons.get("Hierarchical block"), /contains itself/);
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
    const {of} = imported([{parts: [{...part(60, "B1", "", [1000, 100], []), file: "", schematic: "", block: symbol([0, 0, 200, 100], pin("IN", [200, 50])), pins: [{index: 1, at: [1200, 150], wire: 0, net: 0, displays: []}]}]}]);
    assert.deepEqual(of("sheetsymbol")[0].entries.map(e => [e.name, e.side, e.offset]), [["IN", "right", 12.7]]);
  }
  {
    // Two pixels of 24 bits, stored blue first.
    const data = Buffer.alloc(56); [40, 2, 1, 1 | 24 << 16].forEach((v, i) => data.writeUInt32LE(v, i * 4)); data.set([0, 0, 255, 255, 0, 0], 40);
    const {of} = imported([{graphics: [{kind: "bitmap", a: [0, 0], b: [100, 50], data}]}]), png = Buffer.from(of("image")[0].src.split(",")[1], "base64");
    assert.deepEqual([...WaffleZip.inflateZlib(png.subarray(41, 41 + new DataView(png.buffer, png.byteOffset).getUint32(33)))], [0, 255, 0, 0, 0, 0, 255], "a red and a blue pixel");
  }
  // What Capture shows of a page, beyond its nets. Each case is a loss that the census (tests/e2e/census-orcad.cjs) is for.
  const RED = 8, text = (name, mode, more) => ({name, at: [10, 20], font: 0, turn: 0, colour: 48, mode, hold: 1, ...more}), one = part(51, "U1", "DUO", [0, 0], [0, 0]);
  const duo = [{"DUO.Normal": pair}, {DUO: pack("DUO", ["1", "2"])}], fonts = [{family: "Arial", size: 9}, {family: "Courier", size: 10, bold: true, underline: true}, {family: "Times", size: 8, struck: true}];
  const slots = Object.assign([], {10: 2, 12: 2, 13: 1, 14: 1});
  {
    const late = {named: [{kind: "Net", name: "VCC", values: [["Width", "20"]]}], tree: [{of: 51, ref: "R7", values: [["Value set", "late"]], numbers: new Map([[1, "9"]]), children: []}]};
    const {of, nets, reasons, library} = imported([{wires: [wire(5, [60, 20], [90, 20])], parts: [part(51, "R1", "DUO", [0, 0], [0, 5])]}], ...duo, late);
    assert.deepEqual([of("part")[0].ref, of("part")[0].parameters, library[0].symbol.pins.map(p => p.number), nets.N00005], ["R7", {"Value set": "late"}, ["1", "9"], "R7.9"], "what an occurrence says stands in place of what its page says");
    assert.match(reasons.get("Net"), /not kept: Width/);
  }
  {
    const named = {aliases: [{text: "A", at: [20, 0], turn: 0, font: 0, colour: RED}]}, line = {kind: "line", a: [0, 50], b: [50, 50], width: 2, colour: RED};
    const {of} = imported([{wires: [wire(1, [0, 0], [90, 0], {colour: RED, width: 2, ...named}), wire(2, [0, 30], [90, 30])], graphics: [line, {kind: "rect", a: [0, 60], b: [50, 90], fill: 0, colour: RED}, {kind: "text", at: [0, 100], a: [0, 100], b: [50, 110], font: 0, text: "note"}]}], {}, {}, {fonts, slots});
    const [thick, plain] = of("wire"), [label] = of("netlabel"), [drawn, filled] = of("graphic");
    assert.deepEqual([thick.schPaint, plain.schPaint], [{ink: "#ff0000", width: .508}, undefined], "a wire keeps its colour and width");
    assert.deepEqual([drawn.schPaint, filled.schPaint.fill], [{ink: "#ff0000", width: .508}, "#ff0000"], "a drawing keeps its colour");
    assert.deepEqual([label.schPaint.family, label.schPaint.bold, label.schPaint.underline, label.schPaint.ink, label.size], ["Courier", true, true, "#ff0000", 2.54], "a label has the design's font for labels");
    assert.equal(of("label")[0].schPaint.family, "Arial", "and a text the one for texts");
  }
  {
    const quiet = {...pair, pins: [{...pair.pins[0], displays: [text("Name", 0)]}, {...pair.pins[1], displays: [text("Number", 0)]}]}, grouped = pack("DUO", ["1", "2"]);
    grouped.devices[0].pins[0].group = 3; grouped.devices[0].pins[1].group = R.NO_GROUP;
    const own = part(52, "U2", "DUO", [200, 0], [0, 0]); own.pins[0].displays = [text("Number", 0)];
    const {library} = imported([{parts: [one, own]}], {"DUO.Normal": quiet}, {DUO: grouped}), hidden = library.map(d => d.symbol.pins.map(p => [!!p.hideName, !!p.hideNumber]));
    assert.deepEqual(hidden, [[[true, false], [false, true]], [[false, true], [false, true]]], "a pin hides its own name or number, and a placed pin's word goes first");
    assert.deepEqual(library[0].symbol.pins.map(p => p.swapGroup), ["3", undefined], "pins that can be swapped");
  }
  {
    const shown = {...one, pairs: [["Rating", "5V"], ["Maker", "M"]], displays: [text("Value", 2, {colour: RED}), text("Rating", 1), text("Maker", 3), text("Empty", 1)], value: "10k"};
    const {of, reasons} = imported([{parts: [shown]}], ...duo, {fonts, slots}), [item] = of("part"), {value, parameters} = item.schPaint;
    assert.deepEqual([value.caption, value.ink, value.family, parameters.Rating.caption], ["Value", "#ff0000", "Courier", undefined], "a text shows the name of its property when Capture does");
    assert.match(reasons.get("Part"), /only the name of Maker.*Empty has no value/);
  }
  {
    const symbols = {"DUO.Normal": {...pair, value: "LIB", pairs: [["Maker", "M"], ["Grade", "A"]]}}, {of, library} = imported([{parts: [{...one, value: "10k", pairs: [["Maker", ""], ["Unset", ""]]}]}], symbols, duo[1]);
    assert.deepEqual([library[0].value, library[0].parameters, of("part")[0].parameters], ["LIB", {Maker: "M", Grade: "A"}, {Maker: ""}], "a part that clears a property of its library has none");
  }
  {
    const block = {...placed, id: 9, symbol: "T", at: [0, 0], pairs: [["Title", "Board"], ["Hidden", "yes"]], displays: [text("Title", 1)]}, symbols = {T: symbol([0, 0, 100, 50])};
    const [shown, hidden] = [true, false].map(titled => imported([{titled, titleBlocks: [block]}], symbols));
    assert.deepEqual([shown.documents[0].parameters, shown.of("label").map(i => i.text)], [{Title: "Board", Hidden: "yes"}, ["Board"]], "the sheet has the properties of its title block");
    assert.equal(hidden.of("label").length, 0);
    assert.match(hidden.reasons.get("Title block"), /page hides it/);
  }
  {
    const wires = [wire(1, [0, 0], [90, 0], {style: 1, pairs: [["Length", "5"]], displays: [text("Length", 1)]})], box = {kind: "rect", a: [0, 60], b: [50, 90], fill: 2, hatch: 1};
    const {reasons} = imported([{wires, graphics: [box, {kind: "text", at: [0, 100], a: [0, 100], b: [50, 110], font: 0, text: "\u00b5\u00e7"}], checkMarks: [{message: "Bad"}], zones: true, plain: false, parts: [{...one, marked: true, colour: RED, showsPower: true}]}], ...duo), has = (kind, ...tests) => { for (const t of tests) assert.match(reasons.get(kind) || "", t, kind); };
    has("Wire", /dash style/, /not kept: Length/, /not shown/); has("Drawing", /hatched/); has("Check mark", /Bad/); has("Page settings", /zones/, /border lines/); has("Text", /alphabet/);
    const blue = {"DUO.Normal": {...pair, colour: RED, pins: [{...pair.pins[0], bus: true}, pair.pins[1]]}, T: {...symbol([0, 0, 100, 50]), colour: RED}};
    const painted = imported([{parts: [one], titleBlocks: [{...placed, id: 9, symbol: "T", at: [0, 0]}]}], blue, duo[1]);
    assert.match(painted.reasons.get("Part"), /colour of its symbol is not kept.*bus pins/); assert.match(painted.reasons.get("Title block"), /colour of its symbol/); assert.equal(painted.reasons.get("Text"), undefined, "a design with only ASCII letters");
    has("Part", /mark on its designator/, /colour/, /shows its power pins/);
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
  // A placed pin without a number is the one that its place tells. When another pin has that number, it is one that none has.
  {
    const design = WaffleOrcadRecords.open(source, () => {}), parts = model.documents.flatMap(({name}) => design.page(design.root, name, () => {}).parts.map(q => ({name, q})));
    const {name, q} = parts.find(({q}) => q.pins.length === 2 && q.pins.every(p => p.wire)), made = m => m.documents.flatMap(d => d.items).find(i => i.kind === "part" && i.ref === q.ref);
    const record = ({index, flagged, at, wire}) => { const b = Buffer.alloc(10); [flagged ? -index : index, ...at].forEach((v, i) => b.writeInt16LE(v, i * 2)); b.writeUInt32LE(wire, 6); return b; };
    const words = (...list) => { const said = [], m = read(changed((stream, data) => { if (!stream.endsWith("/Pages/" + name)) return null; const at = q.pins.map(p => data.indexOf(record(p))); list.forEach((w, n) => { assert.ok(at[n] > 0); data.writeInt16LE(w, at[n]); }); return data; }),
      {add() {}, track: (kind, status, ref, items, reason) => said.push(reason || "")}); return {m, said: said.join(" "), nets: netsOf(m).map(pinsOf).filter(s => s.includes(q.ref + ".")).sort()}; };
    const nets = netsOf(model).map(pinsOf).filter(s => s.includes(q.ref + ".")).sort(), first = words(0, 2), taken = words(2, 0);
    assert.deepEqual([made(first.m), first.nets], [made(model), nets], "the part is as it is without the damage");
    assert.deepEqual(first.m.notes, ["Damaged pins on sheet " + name + ", known only by their place. Check the nets of " + q.ref]);
    assert.match(first.said, /record of a pin is damaged/);
    assert.equal(taken.m.library.find(d => d.id === made(taken.m).def).symbol.pins.length, 2, "both pins are there");
    assert.match(taken.m.notes.join(), /Damaged pins/);
  }
  // A part of a record that says it has no length.
  const endless = read(changed((stream, data) => { const at = data.indexOf("1 9 Reference "); return stream.includes("/Pages/") && at > 0 ? (data.writeUInt32LE(0, at - 12), data) : null; }));
  assert.match(endless.notes.join(), /Unreadable records left out/);
  assert.throws(() => read(Buffer.from('(pcb "board.dsn" (parser))')), /not an OrCAD Capture design.*Specctra/);
  assert.throws(() => read(library(b => { b.writeUInt16LE(2, 32); return b; })), /old version of OrCAD Capture \(file format 2\./);
  assert.throws(() => read(library(b => { b.write("FILE_FMT_SYENCRYPT", 0, "latin1"); return b; })), /protected by a password/);
  assert.throws(() => read(library(b => b.subarray(0, 60))), /damaged/);
}
// PR-A F5: Multi-file linking, hierarchy, settle(), unloop(), cover(), annotate(), link() & path normalization.
{
  const R = WaffleOrcadRecords, placed = {displays: [], pairs: [], turns: 0, mirror: false, name: "", library: "", box: []};
  const pin = (name, hot) => ({name, start: [hot[0] - 20, hot[1]], hot, shape: 0x20, type: 4, displays: []});
  const symbol = (box, ...pins) => ({box, pins, primitives: [], flags: 1, prefix: "U", pairs: []});
  const pack = (cell, ...sections) => ({prefix: "U", footprint: "", devices: sections.map(numbers => ({cell, pins: numbers.map(n => ({number: n, ignored: false}))}))});
  const wire = (id, a, b, more) => ({id, net: id, a, b, dots: 0, aliases: [], displays: [], pairs: [], width: 3, style: 5, ...more});
  const label = (text, at) => ({aliases: [{text, at, turn: 0, font: 0}]});
  const pair = symbol([0, 0, 40, 20], pin("A", [60, 10]), pin("B", [60, 20]));
  const symbols = {"DUO.Normal": pair, "DUAL.Normal": pair, PORT: symbol([0, 0, 10, 10], pin("P", [0, 0]))};
  const packages = {DUO: pack("DUO", ["1", "2"]), DUAL: pack("DUO", ["1", "2"], ["3", "4"])};
  const part = (id, ref, name, at, wires, device = 0) => ({...placed, id, ref, value: "", block: null, package: name, device, symbol: name + ".Normal", at, box: [...at, at[0] + 40, at[1] + 20],
    pins: wires.map((w, n) => ({index: n + 1, flagged: !w, at: [at[0] + 60, at[1] + 10 + n * 10], wire: w, net: w, displays: []}))});
  const block = (id, ref, schematic, wires, file = "") => ({...part(id, ref, "", [0, id * 10], wires), block: symbol([0, 0, 60, 20], pin("IN", [60, 10])), file, schematic});
  const port = (id, name, [x, y], w, type = 0) => ({...placed, id, name, symbol: "PORT", at: [x, y], wire: w, type});
  const occ = (of, ref, ...children) => ({of, ref, values: [], numbers: new Map(), pinNames: [], named: [], objects: new Map(), children});
  function design(pages, {created = 1, below = {}, tree = [], pageNames = null, occFn = null, pageFn = null} = {}) {
    const empty = {width: 100, height: 100, nets: new Map(), ports: [], offPage: [], titleBlocks: [], wires: [], globals: [], parts: [], busEntries: [], graphics: [], checkMarks: [], titled: true, plain: true};
    const folders = new Map(Object.entries({S: pages, ...below}).map(([fname, list]) => {
      const names = pageNames?.[fname] || list.map((_, n) => "Page" + n);
      return [fname.toUpperCase(), {name: fname, pages: [...names], list: list.map((p, n) => ({name: names[n] || "Page" + n, ...empty, ...p, parts: (p.parts || []).map(q => ({...q}))}))}];
    }));
    const readPage = (f, pname) => f.list.find(p => p.name.toUpperCase() === String(pname).toUpperCase());
    return {version: [R.NEWEST, 0], created, fonts: [], slots: [], text: s => s, root: folders.get("S"), folders,
      page: pageFn ? (f, pname) => pageFn(f, pname, readPage) : readPage,
      occurrences: occFn || (() => ({named: [], objects: new Map(), children: tree.map(o => o)})),
      symbol: (_, sname) => symbols[sname] || null, package: (_, pname) => packages[pname] || null};
  }
  function openSet(makers, extraFiles = []) {
    const reasons = new Map(), tell = (kind, reason) => { if (reason) reasons.set(kind, [...reasons.get(kind) || [], reason]); };
    const fidelity = {add: (kind, status, ref, reason) => tell(kind, reason), track: (kind, status, ref, items, reason) => tell(kind, reason)};
    const files = [...Object.keys(makers).map((n, i) => ({name: n, bytes: Uint8Array.of(i)})), ...extraFiles];
    globalThis.WaffleOrcadRecords = {...R, open: bytes => makers[files[bytes[0]].name]()};
    try {
      const results = Waffle.withRevisionIds("a".repeat(64), () => WaffleImportFormats.readSet(files, {fidelity}));
      const model = {documents: results.flatMap(r => r.documents), library: results.flatMap(r => r.library), notes: results.flatMap(r => r.notes)}, items = model.documents.flatMap(d => d.items);
      return {...model, results, reasons: {get: kind => reasons.get(kind)?.join(" ")}, of: kind => items.filter(i => i.kind === kind), nets: Object.fromEntries(netsOf(model).map(n => [n.name, pinsOf(n)]))};
    } finally { globalThis.WaffleOrcadRecords = R; }
  }

  // 1a & 1b: Partial failure in opened() unlinks sibling blocks, stops dead-design queue items, and prunes orphaned non-root schematics.
  {
    const makeTop = () => design([{parts: [part(5, "R1", "DUO", [0, 0], [0, 0]), block(1, "B1", "SUB1", [], "other.dsn"), block(2, "B2", "SUB2", [], "other.dsn")]}]);
    const makeOther = () => design([{}], {created: 2, below: {
      SUB1: [{parts: [block(10, "B3", "HELPER", [], "third.dsn"), block(11, "B4", "SUB2", [], "other.dsn"), block(12, "B5", "HELPER2", [], "third.dsn")]}],
      SUB2: [{}]
    }, pageFn: (f, pname, base) => { if (f.name === "SUB2") throw Error("damaged SUB2"); return base(f, pname); }});
    const makeThird = () => design([{parts: [part(6, "R2", "DUO", [0, 0], [0, 0])]}], {created: 3, below: {HELPER: [{parts: [block(20, "B6", "SUB2", [], "other.dsn")]}], HELPER2: [{}]}});
    const makers = {"top.dsn": makeTop, "other.dsn": makeOther, "third.dsn": makeThird};
    const files = Object.keys(makers).map((n, i) => ({name: n, bytes: Uint8Array.of(i)}));
    globalThis.WaffleOrcadRecords = {...R, open: bytes => makers[files[bytes[0]].name]()};
    try {
      assert.throws(() => Waffle.withRevisionIds("a".repeat(64), () => WaffleImportFormats.readSet(files)), /other\.dsn — damaged SUB2/);
      const topRes = Waffle.withRevisionIds("a".repeat(64), () => WaffleOrcadImport.read("top.dsn", files[0].bytes, {file: files[0], files}));
      const thirdRes = Waffle.withRevisionIds("a".repeat(64), () => WaffleOrcadImport.read("third.dsn", files[2].bytes, {file: files[2], files}));
      WaffleOrcadImport.link([topRes, thirdRes]);
      assert.equal(topRes.documents.flatMap(d => d.items).filter(i => i.kind === "sheetsymbol").every(s => !s.sheet), true, "both sibling blocks to damaged file are unlinked");
      assert.ok(topRes.notes.some(n => /B1.*cannot be read/.test(n)) && topRes.notes.some(n => /B2.*cannot be read/.test(n)), "both blocks are named in notes");
      assert.ok(topRes.documents[0].items.find(i => i.kind === "part").link, "surviving top part has a non-empty link");
      assert.equal(thirdRes.documents.length, 1, "orphaned non-root schematics opened only by failed design are pruned");
      assert.ok(!thirdRes.notes.some(n => /cannot be read/.test(n)), "pruned orphan emits no stale failure note");
    } finally { globalThis.WaffleOrcadRecords = R; }
  }

  // 1c: link() with partial results still annotates joined designs so item.link is never left empty.
  {
    const makers = {
      "top.dsn": () => design([{parts: [part(5, "R?", "DUO", [0, 0], [0, 0]), block(1, "B1", "S", [], "sub.dsn")]}], {tree: [occ(5, "R10")]}),
      "sub.dsn": () => design([{parts: [part(6, "R2", "DUO", [0, 0], [0, 0])]}], {created: 2})
    };
    const files = Object.keys(makers).map((n, i) => ({name: n, bytes: Uint8Array.of(i)}));
    globalThis.WaffleOrcadRecords = {...R, open: bytes => makers[files[bytes[0]].name]()};
    try {
      const topRes = Waffle.withRevisionIds("a".repeat(64), () => WaffleOrcadImport.read("top.dsn", files[0].bytes, {file: files[0], files}));
      WaffleOrcadImport.link([topRes]);
      const p = topRes.documents[0].items.find(i => i.kind === "part");
      assert.equal(p.ref, "R10", "partial link() still annotates top design");
      assert.ok(p.link && p.link.startsWith("orcad-"), "partial link() populates item.link");
    } finally { globalThis.WaffleOrcadRecords = R; }
  }

  // 2: Acyclic TOP.S -> SUB.LIB -> SUB.S (non-root schematic opening its own file's root, single- and multi-page).
  for (const subRootPages of [[{nets: new Map([[11, ["IN"]]]), wires: [wire(11, [60, 10], [90, 10])], ports: [port(20, "IN", [90, 10], 11)], parts: [part(30, "R?", "DUO", [0, 0], [11, 0])]}],
    [{nets: new Map([[11, ["IN"]]]), wires: [wire(11, [60, 10], [90, 10])], ports: [port(20, "IN", [90, 10], 11)], parts: [part(30, "R?", "DUO", [0, 0], [11, 0])]}, {}]]) {
    const made = openSet({
      "TOP.DSN": () => design([{nets: new Map([[1, ["SIG"]]]), wires: [wire(1, [60, 1010], [90, 1010], label("SIG", [70, 1010]))], parts: [block(100, "B1", "LIB", [1], "SUB.DSN")]}],
        {tree: [occ(100, "B1", occ(200, "B2", occ(30, "R7")))]}),
      "SUB.DSN": () => design(subRootPages, {created: 2,
        below: {LIB: [{nets: new Map([[2, ["IN"]]]), wires: [wire(2, [60, 2010], [90, 2010])], ports: [port(21, "IN", [90, 2010], 2)], parts: [block(200, "B2", "S", [2])]}]},
        tree: [occ(30, "R99")]})
    });
    assert.equal(made.nets.SIG, "R7.1", "TOP.S -> SUB.LIB -> SUB.S links cleanly and uses TOP occurrences");
    assert.deepEqual(made.notes, [], "no spurious notes for acyclic TOP.S -> SUB.LIB -> SUB.S");
  }

  // 3: unloop() root-first traversal breaks back-edge SUB.LIB -> TOP.S in either file order, and iterative traversal handles deep chains.
  for (const order of [["TOP.DSN", "SUB.DSN"], ["SUB.DSN", "TOP.DSN"]]) {
    const defs = {
      "TOP.DSN": () => design([{parts: [block(100, "B1", "LIB", [], "SUB.DSN")]}]),
      "SUB.DSN": () => design([{}], {created: 2, below: {LIB: [{parts: [block(200, "B2", "S", [], "TOP.DSN")]}]}})
    };
    const made = openSet(Object.fromEntries(order.map(k => [k, defs[k]])));
    assert.deepEqual(made.notes, ["Blocks without their sheets: B2. Its schematic contains itself."], "root-first unloop breaks SUB.LIB -> TOP.S regardless of order");
  }
  {
    const below = {};
    for (let i = 1; i <= 400; i++) below["S" + i] = [{parts: i < 400 ? [block(i + 1, "B" + i, "S" + (i + 1), [])] : [part(999, "R1", "DUO", [0, 0], [0, 0])]}];
    const deep = openSet({"DEEP.DSN": () => design([{parts: [block(1, "B0", "S1", [])]}], {below})});
    assert.equal(deep.documents.length, 401, "iterative open/reach/unloop/settle handles 400-deep hierarchy");
    assert.equal(deep.of("part")[0].ref, "R1");
  }

  // 4: Duplicate folder.pages dedupe, O(1) title(), sheet cap, and prepare() rethrowing RangeError / fatal.
  {
    const dup = openSet({"DUP.DSN": () => design([{}, {}, {}], {pageNames: {S: ["Page1", "page1", "PAGE1"]}})});
    assert.equal(dup.documents.length, 1, "duplicate case-insensitive pages are opened once");
    assert.ok(dup.notes.some(n => /Duplicate page entries/.test(n)), "duplicate pages are noted");
    const capped = openSet;
    assert.throws(() => capped({"BIG.DSN": () => design(Array.from({length: 2049}, () => ({})))}), /more sheets than Waffle imports at once/, "sheet cap rejects > 2048 sheets");
    const below = {};
    for (let i = 0; i < 150; i++) below["C" + i] = [{}, {}];
    const rootParts = Array.from({length: 150}, (_, i) => block(i + 1, "B" + i, "C" + i, []));
    const sameNames = openSet({"MANY.DSN": () => design([{parts: rootParts}], {below, pageNames: {S: ["X"], ...Object.fromEntries(Object.keys(below).map(k => [k, ["P", "Q"]]))}})});
    assert.equal(sameNames.documents.length, 1 + 150 * 3, "O(1) title() handles many sheets cleanly");
    assert.throws(() => openSet({"RNG.DSN": () => design([{}], {occFn: () => { throw new RangeError("stack"); }})}), /malformed or too complex/, "prepare() rethrows RangeError from occurrences()");
    assert.throws(() => openSet({"FAT.DSN": () => design([{}], {occFn: () => { throw WaffleImportFormats.fatal("too big"); }})}), /too big/, "prepare() rethrows fatal errors from occurrences()");
  }

  // 5: settle() omitted-occurrence discrepancies, canonical comparison, and stale child-file leak prevention.
  {
    const subPage = {parts: [{...part(30, "R9", "DUO", [0, 0], [0, 0]), value: "page"}]};
    const rootTwo = {parts: [block(100, "B1", "BUF", []), block(200, "B2", "BUF", [])]};
    // 5a: placement 1 overrides Value, placement 2 omits part 30 (and another case omits B2 completely).
    for (const tree of [[occ(100, "B1", {...occ(30, "R1"), values: [["Value", "4k7"]]}), occ(200, "B2")],
      [occ(100, "B1", {...occ(30, "R1"), values: [["Value", "4k7"]]})]]) {
      const m = openSet({"T.DSN": () => design([rootTwo], {below: {BUF: [subPage]}, tree})});
      assert.ok(m.notes.some(n => /different properties/.test(n)), "omitted placement triggers property discrepancy note");
      assert.match(m.reasons.get("Part") || "", /different values or pin numbers/);
    }
    const pinDiff = openSet({"T.DSN": () => design([rootTwo], {below: {BUF: [subPage]}, tree: [occ(100, "B1", {...occ(30, "R1"), numbers: new Map([[0, "2"], [1, "1"]])}), occ(200, "B2")]})});
    assert.ok(pinDiff.notes.some(n => /different pin numbers/.test(n)), "omitted placement triggers pin-number discrepancy note");
    // 5b: canonical key-order-independent comparison produces no false discrepancy note.
    const canon = openSet({"T.DSN": () => design([rootTwo], {below: {BUF: [subPage]}, tree: [
      occ(100, "B1", {...occ(30, "R1"), values: [["Value", "4k7"], ["Maker", "ACME"]], numbers: new Map([[0, "2"], [1, "1"]])}),
      occ(200, "B2", {...occ(30, "R2"), values: [["Maker", "ACME"], ["Value", "4k7"]], numbers: new Map([[1, "1"], [0, "2"]])})
    ]})});
    assert.deepEqual(canon.notes, [], "reordered values/numbers produce no false discrepancy");
    // 5c: stale child-file occurrences never overwrite top-omitted overrides or trigger false rename warnings.
    const noLeak = openSet({
      "TOP.DSN": () => design([{parts: [block(100, "B1", "S", [], "LOW.DSN")]}], {tree: [occ(100, "B1", occ(200, "TOP_SUB"))]}),
      "LOW.DSN": () => design([{parts: [{...part(30, "R9", "DUO", [0, 0], [0, 0]), value: "page"}, block(200, "SUB_B", "LEAF", [])]}], {
        created: 2, below: {LEAF: [{}]},
        tree: [{...occ(30, "R_STALE"), values: [["Value", "stale_99k"]]}, occ(200, "LOW_SUB")]
      })
    });
    const r = noLeak.of("part")[0];
    assert.deepEqual([r.ref, r.value], ["R9", "page"], "stale child-file occurrence does not overwrite top-omitted part");
    assert.ok(!(noLeak.reasons.get("Hierarchical block") || "").includes("another name"), "stale child-file occurrence does not trigger false rename");
  }

  // 6a: cover() merges port IO within a page and across pages.
  {
    const p0 = {wires: [wire(1, [0, 0], [30, 0]), wire(2, [0, 20], [30, 20]), wire(3, [0, 40], [30, 40]), wire(4, [0, 60], [30, 60])],
      ports: [port(10, "P1", [0, 0], 1, 0), port(11, "P1", [30, 0], 1, 2), port(12, "P2", [0, 20], 2, 3), port(13, "P2", [30, 20], 2, 2), port(14, "P3", [0, 40], 3, 0), port(15, "P4", [0, 60], 4, 3)]};
    const p1 = {wires: [wire(5, [0, 40], [30, 40]), wire(6, [0, 60], [30, 60])],
      ports: [port(16, "P3", [0, 40], 5, 2), port(17, "P4", [0, 60], 6, 0)]};
    const made = openSet({"COV.DSN": () => design([{parts: [block(100, "B1", "SUB", [])]}], {below: {SUB: [p0, p1]}})});
    const covDoc = made.documents.find(d => d.name === "SUB");
    const covPorts = Object.fromEntries(covDoc.items.filter(i => i.kind === "port").map(i => [i.text, i.io]));
    const [sym0, sym1] = covDoc.items.filter(i => i.kind === "sheetsymbol");
    const entries0 = Object.fromEntries(sym0.entries.map(e => [e.name, e.io]));
    const entries1 = Object.fromEntries(sym1.entries.map(e => [e.name, e.io]));
    assert.deepEqual(entries0, {P1: "bidirectional", P2: "output", P3: "input", P4: "unspecified"}, "per-page port IO merges duplicates");
    assert.deepEqual(entries1, {P3: "output", P4: "input"});
    assert.deepEqual(covPorts, {P1: "bidirectional", P2: "output", P3: "bidirectional", P4: "input"}, "cover port IO merges across pages");
  }

  // 6b & 6c: annotate() symmetric instanceRefs & first annotated ref; link(folders) grouping, collisions, disambiguator, and repeated sheets.
  {
    const rootTwo = {parts: [block(100, "B1", "BUF", []), block(200, "B2", "BUF", [])]};
    const sym = openSet({"SYM.DSN": () => design([rootTwo], {below: {BUF: [{parts: [part(30, "R?", "DUO", [0, 0], [0, 0])]}]}, tree: [occ(100, "B1"), occ(200, "B2", occ(30, "R2"))]})});
    const rp = sym.of("part")[0];
    assert.equal(rp.ref, "R2", "first annotated placement sets item.ref");
    assert.deepEqual(Object.values(rp.instanceRefs).sort(), ["R2", "R?"], "instanceRefs is populated symmetrically across placements");

    // Ref collision with different package in between + case-insensitive matching.
    const col = openSet({"COL.DSN": () => design([{parts: [part(51, "u1", "DUAL", [0, 0], [0, 0], 0), part(52, "U1", "DUO", [0, 100], [0, 0], 0), part(53, "U1", "DUAL", [0, 200], [0, 0], 1)]}])});
    const [a, b, c] = col.of("part");
    assert.equal(a.link, c.link, "ref collision with another package does not break multi-section link");
    assert.notEqual(a.link, b.link, "different package with same ref keeps its own link");

    // Per-file disambiguator when two files share identical `created` timestamp and part id.
    const sameCreated = openSet({"A.DSN": () => design([{parts: [part(51, "U1", "DUO", [0, 0], [0, 0])]}], {created: 1}),
      "B.DSN": () => design([{parts: [part(51, "U1", "DUO", [0, 0], [0, 0])]}], {created: 1})});
    const [pa, pb] = sameCreated.of("part");
    assert.notEqual(pa.link, pb.link, "parts in different files with same created timestamp and id get distinct links");

    // Repeated-sheet link sharing: matching multi-page instanceRefs share link; diverging or root-vs-repeated do not.
    const rep = openSet({"REP.DSN": () => design([{parts: [part(10, "U1", "DUAL", [0, 0], [0, 0], 0), block(100, "B1", "CH", []), block(200, "B2", "CH", [])]}], {
      below: {CH: [{parts: [part(30, "U?", "DUAL", [0, 0], [0, 0], 0), part(32, "U?", "DUAL", [0, 100], [0, 0], 1)]},
        {parts: [part(31, "U?", "DUAL", [0, 0], [0, 0], 1)]}]},
      tree: [occ(10, "U1"), occ(100, "B1", occ(30, "U1"), occ(31, "U1"), occ(32, "U1")), occ(200, "B2", occ(30, "U2"), occ(31, "U2"), occ(32, "U3"))]
    })});
    const [rootU1, chA, chBad, chB] = rep.of("part");
    assert.equal(chA.link, chB.link, "sections on same repeated schematic with matching instanceRefs across pages share a link");
    assert.notEqual(chA.link, chBad.link, "sections whose instanceRefs diverge on placement 2 do not share a link");
    assert.notEqual(rootU1.link, chA.link, "part on root sheet does not share a link with repeated-sheet part");
  }

  // 7: q.away.file path normalization & filtering `others` to .dsn.
  {
    const sub = () => design([{parts: [part(30, "R1", "DUO", [0, 0], [0, 0])]}], {created: 2});
    for (const raw of ["C:SUB.DSN", "C:\\dir\\SUB.DSN\\", "\x01C:/dir/SUB.DSN/\x7f"]) {
      const m = openSet({"TOP.DSN": () => design([{parts: [block(100, "B1", "S", [], raw)]}]), "SUB.DSN": sub});
      assert.deepEqual(m.notes, [], "normalized path " + JSON.stringify(raw) + " links cleanly");
      assert.ok(m.of("sheetsymbol")[0].sheet, "block linked for " + JSON.stringify(raw));
    }
    for (const bad of ["C:\\", "///", "\x00\x1f"]) {
      const m = openSet({"TOP.DSN": () => design([{parts: [block(100, "B1", "S", [], bad)]}])});
      assert.ok(m.notes.some(n => /Blocks without their sheets: B1\./.test(n)), "empty normalized path " + JSON.stringify(bad) + " is unlinked, not resolved internally");
      assert.equal(m.of("sheetsymbol")[0].sheet, "");
    }
    {
      const top = design([{parts: [block(100, "B1", "S", [], "notes.txt")]}]);
      const files = [{name: "TOP.DSN", bytes: Uint8Array.of(0)}, {name: "notes.txt", bytes: Uint8Array.of(9)}];
      globalThis.WaffleOrcadRecords = {...R, open: () => top};
      try {
        const res = Waffle.withRevisionIds("a".repeat(64), () => WaffleOrcadImport.read("TOP.DSN", files[0].bytes, {file: files[0], files}));
        assert.ok(res.notes.some(n => /Open both files together/.test(n)), "non-.dsn companion files are ignored when matching others");
      } finally { globalThis.WaffleOrcadRecords = R; }
    }
  }
}
console.log("OrCAD import: nets match Capture's own netlist");
