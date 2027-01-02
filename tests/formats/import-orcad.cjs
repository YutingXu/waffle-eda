"use strict";
// Reads real OrCAD Capture designs (.DSN) and symbol libraries (.OLB), comparing design nets with Capture's netlists
// and validating imported library definitions.
// Fixtures (sources, hashes and licences in tests/fixtures/orcad/*/NOTICE and THIRD_PARTY_NOTICES.md):
// CutiePi V2.3 (cutiepi-io/cutiepi-board, BSD-3-Clause; pstxnet.dat via IntelligentElectron/test-fixtures),
// BeeSafe + GU-MICROPROCESSOR.OLB (itsBelinda/ENG5220-2020-Team13, MIT),
// Clay R6 + SYMLIB.OLB (ah-cog/Clay, MIT),
// and POWER.OLB (17doee/Orcad-Allegro-Library, MIT).
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
for (const mod of [
  "model", "sch-semantics", "sch-objects", "sch-appearance", "hierarchy", "multichannel",
  "import-link", "spatial", "net-intent", "signals", "variants", "bom",
  "altium-ids", "pcb-draw", "pcb-pours", "pcb-import", "rules",
  "zip", "source-file", "import-formats", "sch-curves", "orcad-records", "orcad-cis", "import-orcad",
  "library-pairing", "library-panel",
  "format-2-codec", "format-2-units", "format-2-values", "format-2-model",
  "translator-table", "translator-registry", "translator-provenance", "translator-adapters", "translators"
])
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

// PR-A F1: Binary framing, CFB container, import-formats.js & import-scrub.js regressions
{
  const library = edit => changed((stream, data) => stream === "Library" ? edit(data) : null);

  // 1. Full 8-byte CFB signature & WaffleSourceFile error mapping
  assert.throws(() => WaffleOrcadRecords.open(Uint8Array.of(0xd0, 0xcf, 0, 0, 0, 0, 0, 0, 0, 0), () => {}), /not an OrCAD Capture design.*Specctra/);
  assert.throws(() => WaffleOrcadRecords.open(Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0), () => {}), /not an OrCAD Capture design.*Specctra/);
  assert.throws(() => WaffleOrcadRecords.open(source.subarray(0, 1024), () => {}), /This OrCAD design is damaged:/);

  // 2. Design vs library kind check happens BEFORE version/body parsing
  {
    const olbV2 = library(() => {
      const out = Buffer.alloc(40);
      out.write("OrCAD Windows Library           ", 0, "latin1");
      out.writeUInt16LE(2, 32); // old version 2 + truncated body
      return out;
    });
    assert.throws(() => WaffleOrcadRecords.open(new Uint8Array(olbV2), () => {}), /OrCAD library \(\.olb\), not a design/);
    assert.throws(() => WaffleOrcadImport.read("old.olb", new Uint8Array(olbV2)), /old version of OrCAD Capture \(file format 2\./);
    const dsnV2 = library(() => {
      const out = Buffer.alloc(40);
      out.write("OrCAD Windows Design            ", 0, "latin1");
      out.writeUInt16LE(2, 32);
      return out;
    });
    assert.throws(() => WaffleOrcadRecords.openLibrary(new Uint8Array(dsnV2), () => {}), /OrCAD design \(\.dsn\), not a library/);
    assert.throws(() => WaffleOrcadImport.read("wrong.olb", source), /OrCAD design \(\.dsn\), not a library/);
  }

  // 3. String-table count bound: count > (c.end - c.at) / 3
  assert.throws(() => read(library(b => {
    const count = Math.floor(b.length / 2); // < b.length, but > (c.end - c.at) / 3
    // Walk to the string table count in CutiePi's Library stream (v3)
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let at = 32 + 4 + 4 + 8;
    const fonts = Math.max(0, v.getUint16(at, true) - 1); at += 2 + fonts * 60;
    const slots = v.getUint16(at, true); at += 2 + slots * 2 + 8;
    for (let i = 0; i < 8; i++) at += 2 + v.getUint16(at, true) + 1;
    at += 156;
    b.writeUInt32LE(count, at);
    return b;
  })), /text table is too long/);

  // 4. extension(c) bounded sub-cursor: entry size exceeding extension len cannot steal payload bytes
  {
    const stole = read(changed((stream, data) => {
      const at = data.indexOf("1 9 Reference ");
      if (!stream.includes("/Pages/") || at <= 0) return null;
      // Extension entry starts at at - 12: [u32 size][u32 kind=2][u32 0][text...]. Oversize it past extension end.
      data.writeUInt32LE(0x200, at - 12);
      return data;
    }));
    assert.match(stole.notes.join(), /Unreadable records left out/);
  }

  // 5. occurrences(): backward rewind, OOB pastLists, and recursion depth cap
  {
    const rewind = changed((stream, data) => stream.endsWith("/Hierarchy/Hierarchy") ? (data.writeUInt32LE(0, 1), data) : null);
    assert.throws(() => WaffleOrcadRecords.open(rewind, () => {}).occurrences(), /damaged/);
    const oob = changed((stream, data) => stream.endsWith("/Hierarchy/Hierarchy") ? (data.writeUInt32LE(0x7fffffff, 1), data) : null);
    assert.throws(() => WaffleOrcadRecords.open(oob, () => {}).occurrences(), /damaged/);
    // Synthesize a 260-deep Hierarchy stream (each node has 0 properties, 0 lists, 1 child)
    const emptyProps = Buffer.from([1, 11, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0xff, 0xe4, 0x5c, 0x39, 0, 0, 0, 0]);
    const chunks = [];
    // Root header: pastLists(1 + u32(19) + 4) -> empty text (3) + skip(7) + ports(2) + nets(2) + obj16(2) + obj32(4) = 20 bytes
    const rootHdr = Buffer.alloc(9 + 20 + 2);
    rootHdr.writeUInt32LE(20, 1); rootHdr.writeUInt16LE(1, 29); // 1 child
    chunks.push(rootHdr);
    for (let d = 0; d < 260; d++) {
      // Child node: emptyProps (20) + skip(4) + u32 of (4) + pastLists(9) + text(3)+text(3)+u32(4)+pins(2)+nets(2)+obj16(2)+obj32(4) [=20 bytes] + childCount(2)
      const body = Buffer.alloc(4 + 4 + 9 + 20 + 2);
      body.writeUInt32LE(20, 9); // pastLists len = 20
      body.writeUInt16LE(d < 259 ? 1 : 0, 37);
      chunks.push(emptyProps, body);
    }
    const deepHier = changed((stream) => stream.endsWith("/Hierarchy/Hierarchy") ? Buffer.concat(chunks) : null);
    assert.throws(() => WaffleOrcadRecords.open(deepHier, () => {}).occurrences(), /hierarchy is too deep/);
  }

  // 6. Cache: empty Cache stream & damaged type-6 (CELL) record skipped via attempt()
  {
    const emptyCache = changed((stream) => stream === "Cache" ? Buffer.alloc(0) : null);
    const d = WaffleOrcadRecords.open(emptyCache, () => {});
    assert.equal(d.symbol(0, "ANY"), null);

    // Build a minimal Cache stream with 1 damaged type-6 (CELL) record in table 0, 0 in tables 1-4
    const parts = [
      Buffer.from([1, 0]), // table 0: 1 group
      Buffer.from([1, 0, 65, 0]), // name "A"
      Buffer.from([1, 0]), // 1 library entry
      Buffer.from([1, 0, 76, 0]), // library "L"
      Buffer.alloc(8), // skip 8
      Buffer.from([6, 0]), // type = 6 (CELL)
      // Framed record: type=6, len=12, zero=0; body has type=6, count=0, bad preamble=0xdeadbeef
      Buffer.from([6, 12, 0, 0, 0, 0, 0, 0, 0, 6, 0, 0, 0xef, 0xbe, 0xad, 0xde, 0, 0, 0, 0, 0]),
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]) // tables 1..4 empty
    ];
    let lostCount = 0;
    const damagedCell = changed((stream) => stream === "Cache" ? Buffer.concat(parts) : null);
    WaffleOrcadRecords.open(damagedCell, () => { lostCount++; });
    assert.equal(lostCount, 1, "damaged type-6 CELL record is counted via attempt() without throwing");
  }

  // 7. definitionKey case-insensitivity (.OLB vs .olb)
  {
    const lowerOlb = changed((stream, data) => {
      if (stream !== "Cache") return null;
      const s = data.toString("latin1");
      assert.ok(s.includes(".OLB"), "fixture Cache contains .OLB");
      return Buffer.from(s.replaceAll(".OLB", ".olb"), "latin1");
    });
    const m = read(lowerOlb);
    matches(m, fixture("cutiepi", "pstxnet.dat"), 241, 5);
    assert.deepEqual(m.notes, []);
  }

  // 8. page() fallback lookup by embedded logical name & missing page damaged error
  {
    const c = CFB.read(Buffer.from(source), {type: "buffer"});
    const pageIdx = c.FullPaths.findIndex(p => /\/Pages\//i.test(p) && c.FileIndex[c.FullPaths.indexOf(p)]?.type === 2);
    assert.ok(pageIdx > 0);
    c.FileIndex[pageIdx].name = "MANGLED_LONG_STREAM_01";
    const renamed = CFB.write(c, {type: "buffer"});
    const m = read(renamed);
    matches(m, fixture("cutiepi", "pstxnet.dat"), 241, 5);
    assert.deepEqual(m.notes, []);

    const d = WaffleOrcadRecords.open(source, () => {});
    assert.throws(() => d.page(d.root, "NO_SUCH_PAGE_XYZ", () => {}), /a page is missing: NO_SUCH_PAGE_XYZ/);
  }

  // 9. pageSettings() & font() finite positive bounds
  {
    const badDims = changed((stream, data) => {
      if (!stream.includes("/Pages/")) return null;
      // Locate pageSettings after name & sizeName texts inside the page record
      const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
      let at = 0;
      while (at + 9 <= data.length && data[at] === data[0] && v.getUint32(at + 5, true) === 0) at += 9;
      at += 1; const pairs = v.getInt16(at, true); at += 2 + pairs * 8 + 4;
      at += 4 + v.getUint32(at, true); // extension
      at += 2 + v.getUint16(at, true) + 1; // name
      at += 2 + v.getUint16(at, true) + 1; // sizeName
      data.writeUInt32LE(0, at + 0x18); // width = 0
      data.writeUInt32LE(0xffffffff, at + 0x1c); // height = absurd > 1e6 mm
      return data;
    });
    const d = WaffleOrcadRecords.open(badDims, () => {}), pg = d.page(d.root, d.root.pages[0], () => {});
    assert.deepEqual([pg.width, pg.height], [297, 210], "invalid page dimensions fall back to A4");

    const badFont = library(b => {
      const at = 32 + 4 + 4 + 8 + 2; // first LOGFONT lfHeight
      b.writeInt32LE(0x7fffffff, at);
      return b;
    });
    const df = WaffleOrcadRecords.open(badFont, () => {});
    assert.equal(df.fonts[0].size, 9, "absurd LOGFONT height falls back to 9");
  }

  // 10. import-formats.js: put() prototype-pollution guards, readSet() pre-pass size limits & link() error formatting
  {
    const target = {};
    for (const bad of ["__proto__", "constructor", "prototype"]) {
      assert.equal(WaffleImportFormats.put(target, bad, "x"), false, "put rejects " + bad);
      assert.equal(Object.hasOwn(target, bad), false);
    }
    assert.equal(WaffleImportFormats.put(target, "safe", "ok"), true);
    assert.equal(target.safe, "ok");

    // Pre-pass MAX_FILE check stops BEFORE any importer.read() / opened(together) runs
    const R = WaffleOrcadRecords;
    let openedCalls = 0;
    globalThis.WaffleOrcadRecords = {...R, open(...args) { openedCalls++; return R.open(...args); }};
    try {
      const fakeHuge = Object.create(Uint8Array.prototype, {length: {value: 256 * 1024 * 1024 + 1}});
      assert.throws(() => WaffleImportFormats.readSet([{name: "a.dsn", bytes: source}, {name: "huge.dsn", bytes: fakeHuge}]), /larger than 256 MB/);
      assert.equal(openedCalls, 0, "MAX_FILE pre-pass rejects before opening earlier files");
      const fakeHalfGb = Object.create(Uint8Array.prototype, {length: {value: 250 * 1024 * 1024}});
      assert.throws(() => WaffleImportFormats.readSet([
        {name: "a.dsn", bytes: source}, {name: "b.dsn", bytes: fakeHalfGb}, {name: "c.dsn", bytes: fakeHalfGb},
        {name: "d.dsn", bytes: fakeHalfGb}, {name: "e.dsn", bytes: fakeHalfGb}, {name: "f.dsn", bytes: fakeHalfGb}
      ]), /larger than 1 GB in total/);
      assert.equal(openedCalls, 0, "MAX_SET pre-pass rejects before opening earlier files");
    } finally { globalThis.WaffleOrcadRecords = R; }

    // h.link() RangeError / TypeError converted to formatted ordinary Error
    const origLink = WaffleOrcadImport.link;
    try {
      WaffleOrcadImport.link = () => { throw new TypeError("missing link field"); };
      assert.throws(() => WaffleImportFormats.readSet([{name: "a.dsn", bytes: source}]), err => err.constructor === Error && /damaged: a required value is missing or malformed/.test(err.message));
      WaffleOrcadImport.link = () => { throw new RangeError("too deep"); };
      assert.throws(() => WaffleImportFormats.readSet([{name: "a.dsn", bytes: source}]), err => err.constructor === Error && /malformed or too complex \(too deep\)/.test(err.message));
    } finally { WaffleOrcadImport.link = origLink; }
  }

  // 11. import-scrub.js: doc.schDrawing & i.schPaint validation/scrubbing
  {
    const doc = Object.assign(Waffle.sheet("schematic", "S1"), {
      schDrawing: {width: 0, height: 1e7, grid: -5, frame: "not-array"},
      items: [
        {id: "i1", kind: "label", x: 10, y: 20, text: "hi", size: 2, schPaint: {size: 1e5, angle: NaN}},
        {id: "i2", kind: "part", def: "d1", ref: "U1", value: "10k", x: 0, y: 0, schPaint: {
          ref: {size: -2, text: 123},
          value: {size: 2.5, text: "10k"},
          parameters: {
            good: {at: [1, 2], text: "ACME", size: 2},
            badSize: {at: [1, 2], text: "ok", size: 2e4},
            badText: {at: [1, 2], text: 999, size: 2},
            badAt: {at: [NaN, 2], text: "bad", size: 2}
          }
        }}
      ]
    });
    const lib = [{id: "d1", name: "R", symbol: {shapes: [{kind: "text", x: 0, y: 0, text: "T", schPaint: {size: 1e5}}], pins: []}}];
    const scrubbed = WaffleImportScrub.scrub({documents: [doc], library: lib, notes: []});
    assert.deepEqual([doc.schDrawing.width, doc.schDrawing.height, doc.schDrawing.grid, doc.schDrawing.frame], [297, 210, doc.grid, []]);
    assert.equal(doc.items[0].schPaint.size, undefined);
    assert.equal(doc.items[0].schPaint.angle, undefined);
    assert.equal(doc.items[1].schPaint.ref.size, undefined);
    assert.equal(doc.items[1].schPaint.ref.text, undefined);
    assert.equal(doc.items[1].schPaint.value.size, 2.5);
    assert.deepEqual(Object.keys(doc.items[1].schPaint.parameters).sort(), ["badSize", "good"]);
    assert.equal(doc.items[1].schPaint.parameters.badSize.size, undefined);
    assert.equal(lib[0].symbol.shapes[0].schPaint.size, undefined);
    Waffle.validate(Object.assign(Waffle.project("Scrubbed", []), {documents: scrubbed.documents, library: scrubbed.library}));
  }
}
// PR-A F3: geometry budget, BMP/picture safety, prototype guards, title block modes, bus entries, sheet bounds and sheetsymbol rounding.
{
  const R = WaffleOrcadRecords;
  const placed = {displays: [], pairs: [], turns: 0, mirror: false, name: "", library: "", box: []};
  const emptyPage = {width: 100, height: 100, nets: new Map(), ports: [], offPage: [], titleBlocks: [], wires: [], globals: [], parts: [], busEntries: [], graphics: [], checkMarks: [], titled: true, plain: true};
  function runF3(pages, symbols = {}, packages = {}) {
    const records = [], fidelity = {
      add(kind, status, ref, reason) { records.push({kind, status, ref, reason}); },
      track(kind, status, ref, items, reason) { records.push({kind, status, ref, reason}); }
    };
    const list = pages.map((page, n) => ({name: "Page" + n, ...emptyPage, ...page, parts: (page.parts || []).map(p => ({...p}))}));
    const folder = {name: "S", pages: list.map(p => p.name), list};
    const stub = {version: [R.NEWEST, 0], created: 1, fonts: [], slots: [], text: s => s, root: folder, folders: new Map([["S", folder]]),
      page: (f, n) => f.list.find(p => p.name === n), occurrences: () => ({named: [], objects: new Map(), children: []}),
      symbol: (_, n) => symbols[n] || null, package: (_, n) => packages[n] || null};
    globalThis.WaffleOrcadRecords = {...R, open: () => stub};
    try {
      const [res] = Waffle.withRevisionIds("a".repeat(64), () => WaffleImportFormats.readSet([{name: "F3.dsn", bytes: Uint8Array.of(0)}], {fidelity}));
      const project = Object.assign(Waffle.project("F3", []), {documents: res.documents, library: res.library});
      Waffle.validate(project);
      return {...res, records, items: res.documents.flatMap(d => d.items)};
    } finally { globalThis.WaffleOrcadRecords = R; }
  }
  const bmpHeader = (w, h, bits, {planes = 1, colours = 0, extra = 0} = {}) => {
    const pal = bits > 8 ? 0 : (colours || (1 << bits)) * 4;
    const stride = Math.ceil((w * bits) / 32) * 4;
    const b = Buffer.alloc(40 + pal + stride * Math.abs(h) + extra);
    b.writeUInt32LE(40, 0); b.writeInt32LE(w, 4); b.writeInt32LE(h, 8);
    b.writeUInt16LE(planes, 12); b.writeUInt16LE(bits, 14); b.writeUInt32LE(colours, 32);
    return {b, start: 40 + pal, stride};
  };
  // 1. BMP stride overflow, biPlanes, vertical step, output-size pre-check, degenerate box, picture >6e6 cap, palette OOB & scalar RGB averaging.
  {
    const overflow = Buffer.alloc(64);
    overflow.writeUInt32LE(40, 0); overflow.writeInt32LE(0x04000001, 4); overflow.writeInt32LE(1, 8);
    overflow.writeUInt16LE(1, 12); overflow.writeUInt16LE(32, 14);
    assert.equal(runF3([{graphics: [{kind: "bitmap", a: [0, 0], b: [100, 100], data: overflow}]}]).items.length, 0, "32-bit stride shift overflow is rejected");

    const badPlanes = bmpHeader(2, 1, 24, {planes: 2});
    assert.equal(runF3([{graphics: [{kind: "bitmap", a: [0, 0], b: [100, 100], data: badPlanes.b}]}]).items.length, 0, "biPlanes !== 1 is rejected");

    // Tall 1-bpp BMP: step must consider vertical box inches (1 inch -> 300 px -> step 4 -> H=300, W=2).
    const tall = bmpHeader(8, 1200, 1);
    tall.b.set([0, 0, 0, 0, 255, 255, 255, 0], 40);
    const tallItems = runF3([{graphics: [{kind: "bitmap", a: [0, 0], b: [100, 100], data: tall.b}]}]).items;
    assert.equal(tallItems.length, 1);
    const tallPng = Buffer.from(tallItems[0].src.split(",")[1], "base64"), tallView = new DataView(tallPng.buffer, tallPng.byteOffset, tallPng.byteLength);
    assert.deepEqual([tallView.getUint32(16), tallView.getUint32(20)], [2, 300], "step downsamples using vertical inches too");

    // 1-bpp BMP whose output exceeds 5.8e6 raw bytes (1600x1600x3 = 7.68 MB) is rejected before decoding/encoding.
    const huge1bpp = bmpHeader(1600, 1600, 1);
    // Degenerate box & oversized CI_IMAGE must also skip WaffleBase64.encode.
    const tiny = bmpHeader(2, 1, 24);
    const hugeCi = Buffer.alloc(14 + 7 + 6000001);
    hugeCi.write("~~CI_IMAGE~~", 0, "latin1"); hugeCi[13] = 7; hugeCi.write("6000001", 14, "latin1"); hugeCi[21] = 0x89;
    let encodedCalls = 0;
    const origEncode = WaffleBase64.encode;
    const origB64 = globalThis.WaffleBase64;
    globalThis.WaffleBase64 = {...origB64, encode(x) { encodedCalls++; return origEncode(x); }};
    try {
      assert.equal(runF3([{graphics: [
        {kind: "bitmap", a: [0, 0], b: [1000, 1000], data: huge1bpp.b},
        {kind: "bitmap", a: [10, 10], b: [10, 50], data: tiny.b},
        {kind: "bitmap", a: [0, 0], b: [100, 100], data: hugeCi}
      ]}]).items.length, 0, "oversized 1-bpp BMP, zero-area box and >6 MB CI_IMAGE are rejected");
      assert.equal(encodedCalls, 0, "WaffleBase64.encode is not called for rejected pictures");
    } finally { globalThis.WaffleBase64 = origB64; }

    // 8-bpp BMP with biClrUsed = 1 and out-of-range palette index 255 does not read out of bounds.
    const palOob = bmpHeader(1, 1, 8, {colours: 1});
    palOob.b.set([10, 20, 30, 0], 40); palOob.b[palOob.start] = 255;
    const palItems = runF3([{graphics: [{kind: "bitmap", a: [0, 0], b: [100, 100], data: palOob.b}]}]).items;
    assert.equal(palItems.length, 1);
    const palPng = Buffer.from(palItems[0].src.split(",")[1], "base64"), palView = new DataView(palPng.buffer, palPng.byteOffset, palPng.byteLength);
    assert.deepEqual([...WaffleZip.inflateZlib(palPng.subarray(41, 41 + palView.getUint32(33)))], [0, 30, 20, 10], "palette OOB index safely clamps to entry 0");
  }
  // 2. Geometry budget (F().spend) in shapes() and bitmap().
  {
    const origSpend = WaffleImportFormats.spend;
    const counts = [];
    WaffleImportFormats.spend = n => { counts.push(n); return origSpend(n); };
    try {
      const tinyBmp = bmpHeader(16, 8, 24);
      runF3([{graphics: [
        {kind: "line", a: [0, 0], b: [10, 10]},
        {kind: "rect", a: [0, 0], b: [10, 10]},
        {kind: "polyline", points: [[0, 0], [10, 0], [10, 10]]},
        {kind: "polygon", points: [[0, 0], [10, 0], [10, 10]]},
        {kind: "bezier", points: [[0, 0], [10, 0], [10, 10], [20, 10]]},
        {kind: "text", at: [0, 0], a: [0, 0], b: [50, 30], font: 0, text: "a\nb\nc"},
        {kind: "bitmap", a: [0, 0], b: [100, 100], data: tinyBmp.b}
      ]}]);
    } finally { WaffleImportFormats.spend = origSpend; }
    assert.deepEqual(counts, [2, 5, 3, 4, 17, 3, 2], "shapes() and bitmap() spend geometry budget for every primitive kind");

    // Hostile bezier exceeds budget BEFORE bezierPoints() allocates millions of points.
    const bigBezier = Array.from({length: 125001 * 3 + 1}, (_, i) => [i, 0]);
    assert.throws(() => runF3([{graphics: [{kind: "bezier", points: bigBezier}]}]), /more geometry than Waffle imports at once/);
    assert.throws(() => runF3([{graphics: [{kind: "text", at: [0, 0], a: [0, 0], b: [10, 10], font: 0, text: "\n".repeat(2000000)}]}]), /more geometry than Waffle imports at once/);
  }
  // 3. Prototype lookup on def.parameters[key] and key guard before out.paramShow ||= {}.
  {
    const pin = (name, hot) => ({name, start: [hot[0] - 20, hot[1]], hot, shape: 0x20, type: 4, displays: []});
    const sym = {box: [0, 0, 40, 20], pins: [pin("A", [60, 10])], primitives: [], flags: 1, prefix: "U", pairs: []};
    const pack = {prefix: "U", footprint: "", devices: [{cell: "P", pins: [{number: "1", ignored: false}]}]};
    const disp = name => ({name, at: [0, 0], font: 0, turn: 0, colour: 48, mode: 1, hold: 1});
    const p1 = {...placed, id: 1, ref: "U1", value: "V", block: null, package: "P", device: 0, symbol: "P.Normal", at: [0, 0], box: [0, 0, 40, 20],
      pins: [{index: 1, flagged: false, at: [60, 10], wire: 0, net: 0, displays: []}],
      pairs: [["__proto__", "bad"], ["constructor", "bad"], ["prototype", "bad"]],
      displays: ["toString", "valueOf", "__proto__", "constructor", "prototype"].map(disp)};
    const res = runF3([{parts: [p1]}], {"P.Normal": sym}, {P: pack});
    const [partItem] = res.items.filter(i => i.kind === "part");
    assert.equal(partItem.paramShow, undefined, "invalid or prototype keys do not create an empty paramShow");
    assert.equal(partItem.schPaint?.parameters, undefined, "prototype methods are not read from def.parameters");

    // Own property named "toString" on def.parameters is still respected.
    const symOwn = {...sym, pairs: [["toString", "custom"]]};
    const p2 = {...p1, id: 2, pairs: [], displays: [disp("toString")]};
    const resOwn = runF3([{parts: [p2]}], {"P.Normal": symOwn}, {P: pack});
    assert.equal(resOwn.items.find(i => i.kind === "part").schPaint.parameters.toString.text, "custom");
  }
  // 4. Title block display d.mode >= 5 does not throw TypeError and records a reason.
  {
    const tb = {...placed, id: 9, symbol: "T", at: [0, 0], pairs: [["Title", "Board"]],
      displays: [{name: "Title", at: [0, 0], font: 0, turn: 0, colour: 48, mode: 1, hold: 1},
        {name: "Title", at: [0, 10], font: 0, turn: 0, colour: 48, mode: 5, hold: 1},
        {name: "Title", at: [0, 20], font: 0, turn: 0, colour: 48, mode: 255, hold: 1}]};
    const res = runF3([{titleBlocks: [tb]}], {T: {box: [0, 0, 100, 50], pins: [], primitives: [], flags: 1, prefix: "", pairs: []}});
    assert.deepEqual(res.items.filter(i => i.kind === "label").map(i => i.text), ["Board"]);
    const tbRec = res.records.find(r => r.kind === "Title block");
    assert.equal(tbRec.status, "approximated");
    assert.match(tbRec.reason, /unknown display mode/);
  }
  // 5. Zero-length busentry skipped with reason & duplicate e.a source IDs stay unique.
  {
    const res = runF3([{busEntries: [{a: [300, 400], b: [300, 400]}, {a: [300, 400], b: [310, 410]}, {a: [300, 400], b: [290, 410]}]}]);
    const entries = res.items.filter(i => i.kind === "busentry");
    assert.equal(entries.length, 2, "zero-length bus entry is omitted");
    assert.ok(entries.every(e => e.size > 0));
    const busRecs = res.records.filter(r => r.kind === "Bus entry");
    assert.equal(busRecs.length, 3);
    assert.equal(new Set(busRecs.map(r => r.ref.object)).size, 3, "bus entries sharing e.a have distinct source IDs");
    assert.equal(busRecs[0].status, "dropped");
    assert.equal(busRecs[0].reason, "The bus entry has zero length.");
  }
  // 6. blank() clamps/falls back corrupt pageSettings dimensions so Waffle.validate() passes.
  {
    const res = runF3([{width: 0, height: -50}, {width: NaN, height: Infinity}, {width: 1e9, height: 1e-9}, {width: 200, height: 150}]);
    assert.deepEqual(res.documents.map(d => [d.schDrawing.width, d.schDrawing.height]),
      [[279.4, 215.9], [279.4, 215.9], [279.4, 215.9], [200, 150]], "corrupt page dimensions fall back to default A-size");
  }
  // 7. sheetsymbol w/h are rounded via r6() so IEEE-754 subtraction noise is eliminated.
  {
    const blk = {...placed, id: 60, ref: "B1", value: "", package: "", device: 0, symbol: "", at: [200, 200], box: [200, 200, 300, 300],
      file: "", schematic: "", block: {box: [0, 0, 100, 100], pins: [], primitives: [], flags: 1, prefix: "", pairs: []}, pins: []};
    const [sym] = runF3([{parts: [blk]}]).items.filter(i => i.kind === "sheetsymbol");
    assert.strictEqual(sym.w, 25.4, "sheetsymbol w has no IEEE-754 noise");
    assert.strictEqual(sym.h, 25.4, "sheetsymbol h has no IEEE-754 noise");
  }
}
// PR-A F4:
{
  const R = WaffleOrcadRecords, placed = {displays: [], pairs: [], turns: 0, mirror: false, name: "", library: "", box: []};
  const HIDDEN = 0, GLOBAL = 0x80, SHOWN = 0x20, SIGNAL = 4, POWER = 7;
  const pin = (name, hot, shape = SHOWN, type = SIGNAL) => ({name, start: [hot[0] - 20, hot[1]], hot, shape, type, displays: []});
  const symbol = (box, ...pins) => ({box, pins, primitives: [], flags: 1, prefix: "U", pairs: []});
  const pack = (cell, ...sections) => ({prefix: "U", footprint: "", devices: sections.map(numbers => ({cell, pins: numbers.map(n => ({number: n.replace("!", ""), ignored: n.startsWith("!")}))}))});
  const wire = (id, a, b, more) => ({id, net: id, a, b, dots: 0, aliases: [], displays: [], pairs: [], width: 3, style: 5, ...more});
  const label = (text, at) => ({aliases: [{text, at, turn: 0, font: 0}]});
  const part = (id, ref, name, at, wires, device = 0) => ({...placed, id, ref, value: "", block: null, package: name, device, symbol: name + ".Normal", at, box: [...at, at[0] + 40, at[1] + 20],
    pins: wires.map((w, n) => ({index: n + 1, flagged: !w, at: [at[0] + 60, at[1] + 10 + n * 10], wire: w, net: w, displays: []}))});
  const pair = symbol([0, 0, 40, 20], pin("A", [60, 10]), pin("B", [60, 20]));
  const conn = (id, name, [x, y], wireId, sym = "PORT") => ({...placed, id, name, symbol: sym, at: [x, y], wire: wireId, type: 0});
  const block = (id, ref, schematic, wires, pinName, file = "") => ({...part(id, ref, "", [0, id * 10], wires), block: symbol([0, 0, 60, 20], pin(pinName, [60, 10])), file, schematic});
  const occurrence = (of, ref, ...children) => ({of, ref, values: [], numbers: new Map(), pinNames: [], named: [], objects: new Map(), children});
  function design(pages, symbols = {}, packages = {}, {created = 1, below = {}, tree = [], named = [], objects = new Map(), ...more} = {}) {
    const empty = {width: 100, height: 100, nets: new Map(), ports: [], offPage: [], titleBlocks: [], wires: [], globals: [], parts: [], busEntries: [], graphics: [], checkMarks: [], titled: true, plain: true};
    const folders = new Map(Object.entries({S: pages, ...below}).map(([n, list]) => [n, {name: n, pages: list.map((_, k) => "Page" + k), list: list.map((p, k) => ({name: "Page" + k, ...empty, ...p, parts: (p.parts || []).map(x => ({...x}))}))}]));
    return {version: [R.NEWEST, 0], created, fonts: [], slots: [], text: s => s, root: folders.get("S"), folders, page: (f, n) => f.list.find(p => p.name === n), occurrences: () => ({named, objects, children: tree.map(o => o)}),
      symbol: (_, n) => symbols[n] || null, package: (_, n) => packages[n] || null, ...more};
  }
  function opened(designs) {
    const reasons = new Map(), tell = (kind, reason) => { if (reason) reasons.set(kind, [...reasons.get(kind) || [], reason]); }, fidelity = {add: (k, s, r, why) => tell(k, why), track: (k, s, r, i, why) => tell(k, why), reject() {}};
    const files = Object.keys(designs).map((n, k) => ({name: n, bytes: Uint8Array.of(k)}));
    globalThis.WaffleOrcadRecords = {...R, open: bytes => designs[files[bytes[0]].name]};
    try {
      const results = Waffle.withRevisionIds("a".repeat(64), () => WaffleImportFormats.readSet(files, {fidelity}));
      const m = {documents: results.flatMap(r => r.documents), library: results.flatMap(r => r.library), notes: results.flatMap(r => r.notes)}, items = m.documents.flatMap(d => d.items);
      Waffle.validate(Object.assign(Waffle.project("F4", []), {documents: m.documents, library: m.library}));
      return {...m, reasons: {get: kind => reasons.get(kind)?.join(" ")}, of: kind => items.filter(i => i.kind === kind), nets: Object.fromEntries(netsOf(m).map(n => [n.name, pinsOf(n)]))};
    } finally { globalThis.WaffleOrcadRecords = R; }
  }
  const imported = (...args) => opened({"F4.dsn": design(...args)});
  const PORT = symbol([0, 0, 10, 10], pin("P", [0, 0]));

  // 1. Shared cross-file spelling map (GND/Gnd and SDA/sda fold across .DSN files).
  {
    const syms = {"DUO.Normal": pair, PORT, GND: symbol([0, 0, 10, 10], pin("GND", [0, 0]))}, pkgs = {DUO: pack("DUO", ["1", "2"])};
    const top = design([{nets: new Map([[1, ["GND"]], [2, ["SDA"]]]),
      wires: [wire(1, [60, 10], [90, 10]), wire(2, [60, 20], [90, 20], label("SDA", [70, 20])), wire(3, [60, 1010], [90, 1010], label("SDA", [70, 1010]))],
      globals: [conn(10, "GND", [90, 10], 1, "GND")],
      parts: [part(20, "U1", "DUO", [0, 0], [1, 2]), block(100, "SUB1", "S", [3], "SDA", "SUB.DSN")]}], syms, pkgs, {created: 1, tree: [occurrence(20, "U1"), occurrence(100, "SUB1", occurrence(30, "U2"))]});
    const sub = design([{nets: new Map([[1, ["Gnd"]], [2, ["sda"]]]),
      wires: [wire(1, [60, 10], [90, 10]), wire(2, [60, 20], [90, 20])],
      globals: [conn(11, "Gnd", [90, 10], 1, "GND")], ports: [conn(12, "sda", [90, 20], 2)],
      parts: [part(30, "U2", "DUO", [0, 0], [1, 2])]}], syms, pkgs, {created: 2, tree: [occurrence(30, "U2")]});
    const {nets} = opened({"TOP.DSN": top, "SUB.DSN": sub});
    assert.equal(nets.GND, "U1.1 U2.1", "cross-file power symbols GND and Gnd share one spelling and join");
    assert.equal(nets.SDA, "U1.2 U2.2", "cross-file block entry SDA and port sda share one spelling and join");
  }

  // 2. Compound/spaced buses, bus/tap case canonicalization (both orders), and font() size bound.
  {
    const busWires = [
      wire(1, [0, 10], [100, 10], {bus: true, ...label("A[31:0],B[7:0]", [10, 10])}),
      wire(2, [0, 20], [100, 20], {bus: true, ...label("A[7:0], WR, RD", [10, 20])}),
      wire(3, [0, 30], [100, 30], {bus: true, ...label("CLK,DATA", [10, 30])}),
      wire(4, [0, 40], [100, 40], {bus: true, ...label("D[7 : 0]", [10, 40])}),
      wire(5, [0, 50], [100, 50], {bus: true, ...label("E[ 3 - 0 ]", [10, 50])}),
      wire(6, [0, 60], [100, 60], {bus: true, ...label("F[ 1 .. 0 ]", [10, 60])})
    ];
    const {of} = imported([{wires: busWires, graphics: [{kind: "text", at: [0, 80], a: [0, 80], b: [50, 90], font: 1, text: "huge"}]}], {}, {}, {fonts: [{family: "Arial", size: 1e9}, {family: "Arial", size: 0}]});
    assert.deepEqual(of("netlabel").map(l => l.text), ["{A[31..0],B[7..0]}", "{A[7..0],WR,RD}", "{CLK,DATA}", "D[7..0]", "E[3..0]", "F[1..0]"], "compound and spaced OrCAD buses convert to Waffle syntax");
    assert.equal(of("label")[0].size, 2.286, "out-of-range LOGFONT size clamps to 9 OrCAD units");
  }
  {
    // Bus first (data[7:0]), tap DATA0 and sub-bus DATA[3:0] later -> all fold to lowercase "data".
    const syms = {"DUO.Normal": pair, PORT}, pkgs = {DUO: pack("DUO", ["1", "2"])};
    const p0 = {nets: new Map([[1, ["data[7:0]"]], [2, ["DATA0"]], [3, ["DATA[3:0]"]]]),
      wires: [wire(1, [0, 10], [90, 10], {bus: true, ...label("data[7:0]", [10, 10])}), wire(2, [60, 110], [90, 110], label("DATA0", [70, 110])), wire(3, [0, 50], [90, 50], {bus: true, ...label("DATA[3:0]", [10, 50])})],
      offPage: [conn(10, "data[7:0]", [90, 10], 1)], parts: [part(20, "U1", "DUO", [0, 100], [2, 0])]};
    const p1 = {nets: new Map([[1, ["DATA[7:0]"]], [2, ["Data0"]]]),
      wires: [wire(1, [0, 10], [90, 10], {bus: true}), wire(2, [60, 110], [90, 110], label("Data0", [70, 110]))],
      offPage: [conn(11, "DATA[7:0]", [90, 10], 1)], parts: [part(21, "U2", "DUO", [0, 100], [2, 0])]};
    const m1 = imported([p0, p1], syms, pkgs);
    assert.equal(m1.of("netlabel").find(l => l.text.toLowerCase() === "data[3..0]").text, "data[3..0]", "sub-bus adopts bus prefix case");
    assert.equal(m1.nets.data0, "U1.1 U2.1", "tap wire DATA0 connects across pages through bus data[7:0]");
    // Tap first (ADDR0), bus addr[3:0] and compound bus addr[3:0],wr later -> pre-seeded bus declarations unify spelling across all taps.
    const q0 = {nets: new Map([[1, ["ADDR0"]], [2, ["WR"]], [3, ["addr[3:0],wr"]]]),
      wires: [wire(1, [60, 10], [90, 10], label("ADDR0", [70, 10])), wire(2, [60, 20], [90, 20], label("WR", [70, 20])), wire(3, [0, 80], [90, 80], {bus: true})],
      offPage: [conn(12, "addr[3:0],wr", [90, 80], 3)], parts: [part(22, "U1", "DUO", [0, 0], [1, 2])]};
    const q1 = {nets: new Map([[1, ["addr0"]], [2, ["wr"]], [3, ["ADDR[3:0],WR"]]]),
      wires: [wire(1, [60, 10], [90, 10], label("addr0", [70, 10])), wire(2, [60, 20], [90, 20], label("wr", [70, 20])), wire(3, [0, 80], [90, 80], {bus: true})],
      offPage: [conn(13, "ADDR[3:0],WR", [90, 80], 3)], parts: [part(23, "U2", "DUO", [0, 0], [1, 2])]};
    const m2 = imported([q0, q1], syms, pkgs);
    assert.equal(m2.nets.addr0, "U1.1 U2.1", "pre-seeded bus addr[3:0] unifies earlier tap ADDR0 and later addr0");
    assert.equal(m2.nets.wr, "U1.2 U2.2", "compound bus member wr joins WR across pages");
  }

  // 3. clear() wire-label fixes: zero-length, 5-unit, <5-unit, and extreme i32 wire cap.
  {
    const t0 = Date.now();
    const {of} = imported([{wires: [
      wire(1, [100, 100], [100, 100], label("ZERO", [100, 100])),
      wire(2, [100, 200], [105, 200], label("FIVE", [100, 200])),
      wire(3, [100, 190], [100, 210]),
      wire(4, [200, 200], [203, 200], label("THREE", [200, 200])),
      wire(5, [200, 190], [200, 210]),
      wire(6, [-2e9, 500], [2e9, 500], label("HUGE", [0, 500])),
      wire(7, [0, 490], [0, 510])
    ]}]);
    assert.ok(Date.now() - t0 < 2000, "clear() caps iterations on huge wires");
    const byText = Object.fromEntries(of("netlabel").map(l => [l.text, l]));
    assert.ok(Number.isFinite(byText.ZERO.x) && Number.isFinite(byText.ZERO.y), "zero-length wire produces finite label coordinates");
    assert.ok(byText.FIVE.x > 25.4, "5-unit wire moves label off crossing despite IEEE-754 rounding");
    assert.ok(byText.THREE.x > 50.8, "<5-unit wire moves label off crossing using fallback steps");
    assert.ok(byText.HUGE.x !== 0, "huge wire moves label off crossing without hanging");
  }

  // 4. Multi-section packages: shared power pins, .Normal+.Convert alt views, heterogeneous props, out-of-range device, ownPins hidden override, dotless symbol.
  {
    // Homogeneous 2-section op-amp with shared hidden VCC (pin 8) and GND (pin 4) + .Normal and .Convert views.
    const opNorm = {...symbol([0, 0, 40, 20], pin("IN", [60, 10]), pin("OUT", [60, 20]), pin("VCC", [0, 0], GLOBAL, POWER), pin("GND", [0, 20], GLOBAL, POWER)), primitives: [{kind: "rect", a: [0, 0], b: [40, 20], fill: 1}]};
    const opConv = {...symbol([0, 0, 40, 20], pin("IN", [60, 10]), pin("OUT", [60, 20]), pin("VCC", [0, 0], GLOBAL, POWER), pin("GND", [0, 20], GLOBAL, POWER)), primitives: [{kind: "line", a: [0, 0], b: [40, 20]}]};
    const opPack = pack("OP", ["1", "2", "8", "4"], ["5", "6", "8", "4"]);
    const pA = part(10, "U1", "OP", [0, 0], [1, 0], 0), pB = {...part(11, "U1", "OP", [0, 100], [2, 0], 1), symbol: "OP.Convert"};
    const m = imported([{nets: new Map([[1, ["SIGA"]], [2, ["SIGB"]]]), wires: [wire(1, [60, 10], [90, 10], label("SIGA", [70, 10])), wire(2, [60, 110], [90, 110], label("SIGB", [70, 110]))], parts: [pA, pB]}],
      {"OP.Normal": opNorm, "OP.Convert": opConv}, {OP: opPack});
    assert.equal(m.library.length, 1, ".Normal and .Convert of one package share a single library definition");
    const def = m.library[0], [u1a, u1b] = m.of("part");
    assert.equal(def.symbol.alternate, true, "definition marks alternate display mode");
    assert.ok(!u1a.alt && u1b.alt === true, ".Convert placement sets alt: true while .Normal omits it");
    // Shared pins 8 and 4 appear once per mode with no part property (no duplicate pin numbers in same mode!).
    const normPins = def.symbol.pins.filter(p => p.alt === false), convPins = def.symbol.pins.filter(p => p.alt === true);
    assert.deepEqual(normPins.map(p => [p.number, p.part]), [["1", 1], ["2", 1], ["8", undefined], ["4", undefined], ["5", 2], ["6", 2]], "shared power pins emitted once without part");
    assert.deepEqual(convPins.map(p => [p.number, p.part]), [["1", 1], ["2", 1], ["8", undefined], ["4", undefined], ["5", 2], ["6", 2]], ".Convert shares the same pin structure");
    assert.equal(new Set(normPins.map(p => p.number)).size, normPins.length, "no duplicate pin numbers in Normal mode");
    assert.equal(new Set(convPins.map(p => p.number)).size, convPins.length, "no duplicate pin numbers in Convert mode");
    assert.deepEqual(Waffle.gate(def.symbol, u1a).pins.map(p => p.number), ["1", "2", "8", "4"], "unit 1 Normal gate exposes its pins plus shared power");
    assert.deepEqual(Waffle.gate(def.symbol, u1b).pins.map(p => p.number), ["8", "4", "5", "6"], "unit 2 Convert gate exposes its pins plus shared power");
    assert.equal(m.nets.VCC, "U1.8"); assert.equal(m.nets.GND, "U1.4");
    assert.equal(m.nets.SIGA, "U1.1"); assert.equal(m.nets.SIGB, "U1.5");
  }
  {
    // Heterogeneous package: section 0 has .Normal + .Convert + footprint/value/props; section 1 has only .Normal + extra prop; visited section 1 first!
    const hetA = {...pair, value: "MCU", pairs: [["PCB Footprint", "LQFP64"], ["Maker", "Acme"], ["Rev", "A"]]};
    const hetAConv = {...pair, primitives: [{kind: "line", a: [0, 0], b: [40, 20]}]};
    const hetB = {...pair, value: "", pairs: [["Maker", "Other"], ["Power", "3V3"]]};
    const hetPack = {prefix: "U", footprint: "", devices: [{cell: "HETA", unit: "A", pins: [{number: "1"}, {number: "2"}]}, {cell: "HETB", unit: "B", pins: [{number: "3"}, {number: "4"}]}]};
    const q1 = {...part(10, "U1", "HET", [0, 0], [0, 0], 1), symbol: "HETB.Normal"}, q0 = {...part(11, "U1", "HET", [0, 100], [0, 0], 0), symbol: "HETA.Convert"};
    const m = imported([{parts: [q1, q0]}], {"HETA.Normal": hetA, "HETA.Convert": hetAConv, "HETB.Normal": hetB}, {HET: hetPack});
    const def = m.library[0];
    assert.equal(def.footprintName, "LQFP64", "heterogeneous footprint prefers section 0 even when section 1 is visited first");
    assert.equal(def.value, "MCU", "heterogeneous value prefers section 0");
    assert.deepEqual(def.parameters, {Maker: "Acme", Rev: "A", Power: "3V3"}, "heterogeneous properties merge across sections preferring section 0");
    assert.equal(def.symbol.alternate, true);
    assert.equal(Waffle.gate(def.symbol, {unit: 2, alt: true}).pins.map(p => p.number).join(), "3,4", "section lacking .Convert falls back to .Normal in alt mode");
  }
  {
    // Out-of-range q.device warns and falls back to stand-in box keeping nets.
    const m = imported([{nets: new Map([[1, ["NET1"]]]), wires: [wire(1, [60, 10], [90, 10], label("NET1", [70, 10]))], parts: [part(10, "U9", "DUAL", [0, 0], [1, 0], 5)]}],
      {"DUAL.Normal": pair}, {DUAL: pack("DUAL", ["1", "2"], ["3", "4"])});
    assert.match(m.notes.join(), /section out of range.*U9/i);
    assert.match(m.reasons.get("Part"), /section number is outside its package/i);
    assert.equal(m.of("part")[0].unit, undefined, "out-of-range stand-in box omits invalid unit");
    assert.equal(m.nets.NET1, "U9.1", "out-of-range stand-in box keeps its nets");
  }
  {
    // ownPins() occurrence override on hidden pin not in q.pins, and dotless q.symbol.
    const sym = symbol([0, 0, 40, 20], pin("IN", [60, 10]), pin("VCC", [0, 0], GLOBAL, POWER));
    const q = {...part(30, "U1", "ONE", [0, 0], [0]), symbol: "PLAIN"};
    const m = imported([{parts: [q]}], {PLAIN: sym}, {ONE: pack("PLAIN", ["1", "14"])}, {tree: [{...occurrence(30, "U1"), numbers: new Map([[1, "16"]])}]});
    assert.equal(m.nets.VCC, "U1.16", "occurrence pin-number override applies to hidden pins absent from q.pins");
    const mDotless = imported([{nets: new Map([[1, ["SIG"]]]), wires: [wire(1, [60, 10], [90, 10], label("SIG", [70, 10]))], parts: [{...part(31, "U2", "", [0, 0], [1]), symbol: "PLAIN"}]}], {PLAIN: sym});
    assert.equal(mDotless.library[0].name, "PLAIN", "dotless symbol keeps its full name");
    assert.equal(mDotless.nets.SIG, "U2.1");
  }

  // 5. drawnAs() stand-in box fixes: monotonic standIn counter, hidden global power preservation, dense pins (no OOM).
  {
    // Two schematics both with id: 30 falling back to stand-in boxes with different pin layouts do not collide.
    const syms = {PORT}, root = {nets: new Map([[1, ["A"]]]), wires: [wire(1, [60, 10], [90, 10], label("A", [70, 10]))],
      parts: [part(30, "U1", "MISS", [0, 0], [1, 0]), block(100, "B1", "SUB", [0], "P")]};
    const sub = {nets: new Map([[2, ["B"]]]), wires: [wire(2, [60, 30], [90, 30], label("B", [70, 30]))], ports: [conn(10, "P", [0, 0], 0)],
      parts: [{...part(30, "U2", "MISS", [0, 0], [2]), pins: [{index: 1, flagged: false, at: [60, 30], wire: 2, net: 2, displays: []}]}]};
    const m = imported([root], syms, {}, {below: {SUB: [sub]}});
    assert.equal(m.library.length, 2, "stand-in boxes with the same id in different schematics do not collide");
    assert.equal(m.nets.A, "U1.1"); assert.equal(m.nets.B, "U2.1");
  }
  {
    // Hidden global power pin preserved when fits() fails and falls back to stand-in box.
    const badSym = symbol([0, 0, 40, 20], pin("A", [60, 10]), pin("B", [60, 40]), pin("VCC", [0, 0], GLOBAL, POWER));
    const m = imported([{nets: new Map([[1, ["N1"]]]), wires: [wire(1, [60, 10], [90, 10], label("N1", [70, 10]))], parts: [part(10, "U5", "BAD", [0, 0], [1, 0])]}],
      {"BAD.Normal": badSym}, {BAD: pack("BAD", ["1", "2", "14"])});
    assert.equal(m.nets.N1, "U5.1"); assert.equal(m.nets.VCC, "U5.14", "stand-in box preserves hidden global power pins from own.pins");
    // Dense stand-in pins for huge pin index (no 32768-element sparse array).
    const sparsePart = {...part(11, "U6", "NONE", [0, 0], []), pins: [{index: 32768, flagged: false, at: [60, 10], wire: 1, net: 1, displays: []}]};
    const mDense = imported([{nets: new Map([[1, ["BIG"]]]), wires: [wire(1, [60, 10], [90, 10], label("BIG", [70, 10]))], parts: [sparsePart]}]);
    assert.equal(mDense.library[0].symbol.pins.length, 1, "stand-in box stores pins densely even for p.index = 32768");
    assert.equal(mDense.nets.BIG, "U6.1");
  }

  // 6. Hidden-pin micro-grid (251 pins strictly inside box, zero collisions, length 0) & PACK_SHORT to hidden global power pin.
  {
    const manyPins = Array.from({length: 251}, (_, i) => pin("P" + i, [0, 0], GLOBAL, POWER));
    const bigSym = symbol([0, 0, 40, 20], ...manyPins);
    const bigPack = pack("BIG", manyPins.map((_, i) => String(i + 1)));
    const m = imported([{nets: new Map([[1, ["EDGE"]]]), wires: [wire(1, [40, 0], [40, 20], label("EDGE", [40, 10]))], parts: [part(10, "U1", "BIG", [0, 0], [])]}], {"BIG.Normal": bigSym}, {BIG: bigPack});
    const pins = m.library[0].symbol.pins;
    assert.equal(pins.length, 251);
    assert.equal(new Set(pins.map(p => Waffle.pointKey([p.x, p.y]))).size, 251, "all 251 hidden pins have distinct coordinates");
    for (const p of pins) {
      assert.equal(p.length, 0, "hidden pins have length 0");
      assert.ok(p.x > 0 && p.x < 40 * .254 && p.y > 0 && p.y < 20 * .254, "hidden pin stays strictly inside view.box");
    }
    assert.equal(m.nets.EDGE, "", "no hidden pin escapes onto perimeter wire");
    assert.equal(m.nets.P0, "U1.1"); assert.equal(m.nets.P250, "U1.251");
  }
  {
    // PACK_SHORT pairing ignored pin with hidden global power pin + instance placed.get("PACK_SHORT") + occurrence pin number.
    const sym = symbol([0, 0, 40, 20], pin("GND", [0, 0], GLOBAL, POWER), pin("TAB", [0, 10], SHOWN, SIGNAL));
    const q = {...part(40, "U3", "REG", [0, 0], []), pairs: [["PACK_SHORT", "(gnd,TAB)"]]};
    const m = imported([{parts: [q]}], {"REG.Normal": sym}, {REG: pack("REG", ["1", "!2"])},
      {tree: [{...occurrence(40, "U3"), numbers: new Map([[1, "20"]])}]});
    const tab = m.library[0].symbol.pins.find(p => p.number === "20");
    assert.ok(tab && tab.electrical === 7 && tab.name === "GND" && tab.length === 0, "PACK_SHORT ignored pin paired with hidden global power pin becomes hidden global power pin inside box");
    assert.equal(m.nets.GND, "U3.1 U3.20", "ignored PACK_SHORT pin joins hidden global power net with occurrence pin number");
  }

  // 7. Visible unwired global power pins, joinedPins() case-insensitive taken & TOUCHED, ownNames() collision, multi-page root ports & port+off-page pairs.
  {
    // Visible unwired global power pin alone on Page0 connects to Page1 power symbol VCC.
    const visSym = symbol([0, 0, 40, 20], pin("VCC", [60, 10], SHOWN | GLOBAL, POWER), pin("OUT", [60, 20]));
    const p0 = {nets: new Map([[4, ["VCC"]]]), parts: [{...part(10, "U1", "VIS", [0, 0], [0, 0]), pins: [{index: 1, flagged: false, at: [60, 10], wire: 0, net: 4, displays: []}, {index: 2, flagged: false, at: [60, 20], wire: 0, net: 0, displays: []}]}]};
    const p1 = {nets: new Map([[5, ["VCC"]]]), wires: [wire(5, [60, 10], [90, 10])], globals: [conn(20, "VCC", [90, 10], 5, "VCC")], parts: [part(11, "U2", "DUO", [0, 0], [5, 0])]};
    const m = imported([p0, p1], {"VIS.Normal": visSym, "DUO.Normal": pair, VCC: symbol([0, 0, 10, 10], pin("VCC", [0, 0]))}, {VIS: pack("VIS", ["1", "2"]), DUO: pack("DUO", ["1", "2"])});
    assert.equal(m.nets.VCC, "U1.1 U2.1", "visible unwired global power pin alone on a sheet connects across sheets in hierarchical scope");
  }
  {
    // joinedPins() case-insensitive taken & TOUCHED pin net in wired, plus ownNames() collision avoidance with explicit "n00001".
    const j1 = part(50, "U1", "DUO", [0, 0], [0, 0]);
    Object.assign(j1.pins[0], {flagged: false, net: 9}); Object.assign(j1.pins[1], {flagged: false, net: 9});
    const t1 = part(51, "U2", "DUO", [200, 0], [0, 0]), t2 = part(52, "U3", "DUO", [400, 0], [0, 0]);
    Object.assign(t1.pins[0], {flagged: false, wire: R.TOUCHED, net: 11});
    Object.assign(t2.pins[0], {flagged: false, wire: 0, net: 11});
    const m = imported([{
      nets: new Map([[9, ["VDD"]], [10, ["vdd"]], [11, ["V33"]], [2, ["n00001"]]]),
      wires: [wire(1, [60, 310], [90, 310]), wire(2, [60, 320], [90, 320], label("n00001", [70, 320]))],
      globals: [conn(60, "V33", [260, 10], 0, "VCC")],
      parts: [j1, t1, t2, part(53, "U4", "DUO", [0, 300], [1, 2])]
    }], {"DUO.Normal": pair, VCC: symbol([0, 0, 10, 10], pin("VCC", [0, 0]))}, {DUO: pack("DUO", ["1", "2"])});
    assert.equal(m.nets.VDD_9, "U1.1 U1.2", "joinedPins() compares taken net names case-insensitively");
    assert.equal(m.nets.V33, "U2.1 U3.1", "joinedPins() includes TOUCHED pin nets in wired");
    assert.equal(m.nets.n00001, "U4.2", "ownNames() does not collide auto-generated N00001 with explicit n00001");
    assert.equal(m.nets.N00001_1, "U4.1", "ownNames() disambiguates colliding auto-generated name");
  }
  {
    // Multi-page root schematic ports & same-folder port+off-page pairs (both root and multi-placement child block).
    const syms = {"DUO.Normal": pair, PORT}, pkgs = {DUO: pack("DUO", ["1", "2"])};
    const r0 = {nets: new Map([[1, ["CLK"]], [2, ["SIG"]]]), wires: [wire(1, [60, 10], [90, 10]), wire(2, [60, 20], [90, 20])],
      ports: [conn(10, "CLK", [90, 10], 1), conn(11, "SIG", [90, 20], 2)], parts: [part(20, "U1", "DUO", [0, 0], [1, 2])]};
    const r1 = {nets: new Map([[1, ["CLK"]], [2, ["SIG"]]]), wires: [wire(1, [60, 10], [90, 10]), wire(2, [60, 20], [90, 20])],
      ports: [conn(12, "CLK", [90, 10], 1)], offPage: [conn(13, "SIG", [90, 20], 2)], parts: [part(21, "U2", "DUO", [0, 0], [1, 2])]};
    const mRoot = imported([r0, r1], syms, pkgs);
    assert.equal(mRoot.nets.CLK, "U1.1 U2.1", "multi-page root schematic ports join under hierarchical scope");
    assert.equal(mRoot.nets.SIG, "U1.2 U2.2", "root schematic port and off-page connector of the same name join");
    // Child schematic placed twice: Page0 has port SIG, Page1 has off-page SIG -> each placement joins internally and stays isolated.
    const sub0 = {nets: new Map([[1, ["SIG"]]]), wires: [wire(1, [60, 10], [90, 10])], ports: [conn(10, "SIG", [90, 10], 1)], parts: [part(30, "R?", "DUO", [0, 0], [1, 0])]};
    const sub1 = {nets: new Map([[1, ["SIG"]]]), wires: [wire(1, [60, 10], [90, 10])], offPage: [conn(11, "SIG", [90, 10], 1)], parts: [part(31, "R?", "DUO", [0, 0], [1, 0])]};
    const top = {nets: new Map([[1, ["A"]], [2, ["B"]]]), wires: [wire(1, [60, 1010], [90, 1010], label("A", [70, 1010])), wire(2, [60, 2010], [90, 2010], label("B", [70, 2010]))],
      parts: [block(100, "BLK1", "SUB", [1], "SIG"), block(200, "BLK2", "SUB", [2], "SIG")]};
    const tree = [occurrence(100, "BLK1", occurrence(30, "R1"), occurrence(31, "R2")), occurrence(200, "BLK2", occurrence(30, "R11"), occurrence(31, "R12"))];
    const mChild = imported([top], syms, pkgs, {below: {SUB: [sub0, sub1]}, tree});
    assert.equal(mChild.nets.A, "R1.1 R2.1", "child schematic port joins same-folder off-page connector in placement 1");
    assert.equal(mChild.nets.B, "R11.1 R12.1", "child schematic port joins same-folder off-page connector in placement 2 without cross-talk");
  }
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
// PR-A Review Fixes (R5–R10)
{
  const R = WaffleOrcadRecords, placed = {displays: [], pairs: [], turns: 0, mirror: false, name: "", library: "", box: []};
  const HIDDEN = 0, GLOBAL = 0x80, SHOWN = 0x20, SIGNAL = 4, POWER = 7;
  const pin = (name, hot, shape = SHOWN, type = SIGNAL) => ({name, start: [hot[0] - 20, hot[1]], hot, shape, type, displays: []});
  const symbol = (box, ...pins) => ({box, pins, primitives: [], flags: 1, prefix: "U", pairs: []});
  const pack = (cell, ...sections) => ({prefix: "U", footprint: "", devices: sections.map(numbers => ({cell, pins: numbers.map(n => ({number: n.replace("!", ""), ignored: n.startsWith("!")}))}))});
  const wire = (id, a, b, more) => ({id, net: id, a, b, dots: 0, aliases: [], displays: [], pairs: [], width: 3, style: 5, ...more});
  const label = (text, at) => ({aliases: [{text, at, turn: 0, font: 0}]});
  const part = (id, ref, name, at, wires, device = 0) => ({...placed, id, ref, value: "", block: null, package: name, device, symbol: name + ".Normal", at, box: [...at, at[0] + 40, at[1] + 20],
    pins: wires.map((w, n) => ({index: n + 1, flagged: !w, at: [at[0] + 60, at[1] + 10 + n * 10], wire: w, net: w, displays: []}))});
  const conn = (id, name, [x, y], wireId, sym = "PORT") => ({...placed, id, name, symbol: sym, at: [x, y], wire: wireId, type: 0});
  const block = (id, ref, schematic, wires, file = "") => ({...part(id, ref, "", [0, id * 10], wires), block: symbol([0, 0, 60, 20], pin("IN", [60, 10])), file, schematic});
  const pair = symbol([0, 0, 40, 20], pin("A", [60, 10]), pin("B", [60, 20]));
  const PORT = symbol([0, 0, 10, 10], pin("P", [0, 0]));
  function design(pages, symbols = {}, packages = {}, {created = 1, below = {}, tree = [], pageFn = null, occFn = null} = {}) {
    const empty = {width: 100, height: 100, nets: new Map(), ports: [], offPage: [], titleBlocks: [], wires: [], globals: [], parts: [], busEntries: [], graphics: [], checkMarks: [], titled: true, plain: true};
    const folders = new Map(Object.entries({S: pages, ...below}).map(([n, list]) => [n.toUpperCase(), {name: n, pages: list.map((_, k) => "Page" + k), list: list.map((p, k) => ({name: "Page" + k, ...empty, ...p, parts: (p.parts || []).map(x => ({...x}))}))}]));
    const readPage = (f, pn) => f.list.find(p => p.name === pn);
    return {version: [R.NEWEST, 0], created, fonts: [], slots: [], text: s => s, root: folders.get("S"), folders,
      page: pageFn ? (f, pn) => pageFn(f, pn, readPage) : readPage,
      occurrences: occFn || (() => ({named: [], objects: new Map(), children: tree.map(o => o)})),
      symbol: (_, n) => symbols[n] || null, package: (_, n) => packages[n] || null};
  }
  function run(makers, {fidelity: wantFidelity = true, compileNets = true} = {}) {
    const reasons = new Map(), tell = (k, r) => { if (r) reasons.set(k, [...reasons.get(k) || [], r]); };
    const fidelity = wantFidelity ? {add: (k, s, r, why) => tell(k, why), track: (k, s, r, i, why) => tell(k, why)} : null;
    const files = Object.keys(makers).map((n, i) => ({name: n, bytes: Uint8Array.of(i)}));
    globalThis.WaffleOrcadRecords = {...R, open: bytes => makers[files[bytes[0]].name]()};
    try {
      const results = Waffle.withRevisionIds("a".repeat(64), () => WaffleImportFormats.readSet(files, fidelity ? {fidelity} : {}));
      const m = {documents: results.flatMap(r => r.documents), library: results.flatMap(r => r.library), notes: results.flatMap(r => r.notes)}, items = m.documents.flatMap(d => d.items);
      Waffle.validate(Object.assign(Waffle.project("RevFix", []), {documents: m.documents, library: m.library}));
      return {...m, reasons: {get: k => reasons.get(k)?.join(" ")}, of: k => items.filter(i => i.kind === k), nets: compileNets ? Object.fromEntries(netsOf(m).map(n => [n.name, pinsOf(n)])) : {}};
    } finally { globalThis.WaffleOrcadRecords = R; }
  }
  const one = (...args) => run({"RF.dsn": () => design(...args)});

  // 1. Image memoization across repeated title blocks, CI_IMAGE spend + total byte cap, non-ASCII walk, titleBlock NaN mode.
  {
    const bmp = Buffer.alloc(48); bmp.writeUInt32LE(40, 0); bmp.writeInt32LE(2, 4); bmp.writeInt32LE(1, 8); bmp.writeUInt16LE(1, 12); bmp.writeUInt16LE(24, 14);
    const tbSym = {...symbol([0, 0, 100, 50]), primitives: [{kind: "bitmap", a: [0, 0], b: [50, 50], data: bmp}]};
    const tb = {...placed, id: 9, symbol: "TB", at: [0, 0], displays: [{name: "Title", at: [0, 0], font: 0, turn: 0, colour: 48, mode: NaN, hold: 1}]};
    let encodeCalls = 0;
    const origB64 = globalThis.WaffleBase64, origEncode = origB64.encode;
    globalThis.WaffleBase64 = {...origB64, encode(x) { encodeCalls++; return origEncode(x); }};
    try {
      const m = one(Array.from({length: 10}, () => ({titleBlocks: [tb]})), {TB: tbSym});
      const imgs = m.of("image");
      assert.equal(imgs.length, 10);
      assert.equal(encodeCalls, 1, "repeated title-block bitmap is encoded only once");
      assert.ok(imgs.every(i => i.src === imgs[0].src), "memoized images share one string reference");
      assert.match(m.reasons.get("Title block") || "", /unknown display mode/, "NaN display mode reports unknown display mode");
      assert.equal(m.reasons.get("Text"), undefined, "base64 src does not trigger non-ASCII warning");
    } finally { globalThis.WaffleBase64 = origB64; }

    const makeCi = payloadLen => {
      const lenStr = String(payloadLen), b = Buffer.alloc(14 + lenStr.length + payloadLen);
      b.write("~~CI_IMAGE~~", 0, "latin1"); b[13] = lenStr.length; b.write(lenStr, 14, "latin1");
      b[14 + lenStr.length] = 0x89; return b;
    };
    const ci1k = makeCi(1024), origSpend = WaffleImportFormats.spend;
    let spent = 0;
    WaffleImportFormats.spend = n => { spent += n; return origSpend(n); };
    try { one([{graphics: [{kind: "bitmap", a: [0, 0], b: [100, 100], data: ci1k}]}]); }
    finally { WaffleImportFormats.spend = origSpend; }
    assert.equal(spent, Math.ceil(1024 / 64), "CI_IMAGE charges F().spend before base64 encoding");

    const ci5m = makeCi(5000000);
    assert.throws(() => one(Array.from({length: 6}, () => ({graphics: [{kind: "bitmap", a: [0, 0], b: [100, 100], data: ci5m}]}))),
      /more image data than Waffle imports at once/, "total image-byte cap stops repeated 5 MB images");
  }

  // 2. netNormalizer: mixed-case taps before bus, out-of-range tap before sub-bus, digit-ending prefix, {X[7:0]}, SPI{MOSI,MISO}, ~{CS}.
  {
    const syms = {"DUO.Normal": pair, PORT}, pkgs = {DUO: pack("DUO", ["1", "2"])};
    // Mixed-case Data0 & DATA1 before data[7:0] both unify to data0 & data1 and join Page1.
    const p0 = {nets: new Map([[1, ["Data0"]], [2, ["DATA1"]], [3, ["data[7:0]"]]]),
      wires: [wire(1, [60, 10], [90, 10], label("Data0", [70, 10])), wire(2, [60, 20], [90, 20], label("DATA1", [70, 20])), wire(3, [0, 80], [90, 80], {bus: true, ...label("data[7:0]", [10, 80])})],
      offPage: [conn(10, "data[7:0]", [90, 80], 3)], parts: [part(20, "U1", "DUO", [0, 0], [1, 2])]};
    const p1 = {nets: new Map([[1, ["data0"]], [2, ["data1"]], [3, ["DATA[7:0]"]]]),
      wires: [wire(1, [60, 10], [90, 10], label("data0", [70, 10])), wire(2, [60, 20], [90, 20], label("data1", [70, 20])), wire(3, [0, 80], [90, 80], {bus: true})],
      offPage: [conn(11, "DATA[7:0]", [90, 80], 3)], parts: [part(21, "U2", "DUO", [0, 0], [1, 2])]};
    const mMix = one([p0, p1], syms, pkgs);
    assert.deepEqual([mMix.nets.data0, mMix.nets.data1], ["U1.1 U2.1", "U1.2 U2.2"], "mixed-case scalar taps before bus unify to bus spelling");

    // Out-of-range tap DATA5 before sub-bus data[3:0] on Page0 joins data[7:0] on Page1.
    const o0 = {nets: new Map([[1, ["DATA5"]], [2, ["data[3:0]"]]]),
      wires: [wire(1, [60, 10], [90, 10], label("DATA5", [70, 10])), wire(2, [0, 80], [90, 80], {bus: true, ...label("data[3:0]", [10, 80])})],
      offPage: [conn(10, "data[7:0]", [90, 80], 2)], parts: [part(20, "U1", "DUO", [0, 0], [1, 0])]};
    const o1 = {nets: new Map([[1, ["data5"]]]),
      wires: [wire(1, [60, 10], [90, 10], label("data5", [70, 10]))],
      offPage: [conn(11, "DATA[7:0]", [90, 80], 0)], parts: [part(21, "U2", "DUO", [0, 0], [1, 0])]};
    const mOor = one([o0, o1], syms, pkgs);
    assert.equal(mOor.nets.data5, "U1.1 U2.1", "out-of-range tap DATA5 before sub-bus data[3:0] folds to data5");

    // Digit-ending bus prefix D1[7:4] + tap d14/d18, braced single range {X[7:0]}, {CLK}, SPI{MOSI,MISO}, ~{CS}.
    const mSyn = one([{wires: [
      wire(1, [0, 10], [100, 10], {bus: true, ...label("D1[7:4]", [10, 10])}),
      wire(2, [0, 20], [100, 20], label("d14", [10, 20])),
      wire(3, [0, 30], [100, 30], label("d18", [10, 30])),
      wire(4, [0, 40], [100, 40], {bus: true, ...label("{X[7:0]}", [10, 40])}),
      wire(5, [0, 50], [100, 50], {bus: true, ...label("{CLK}", [10, 50])}),
      wire(6, [0, 60], [100, 60], {bus: true, ...label("SPI{MOSI, MISO}", [10, 60])}),
      wire(7, [0, 70], [100, 70], {bus: true, ...label("spi{mosi,miso}", [10, 70])}),
      wire(8, [0, 80], [100, 80], label("~{CS}", [10, 80]))
    ]}]);
    assert.deepEqual(mSyn.of("netlabel").map(l => l.text),
      ["D1[7..4]", "D14", "D18", "X[7..0]", "{CLK}", "SPI{MOSI,MISO}", "SPI{MOSI,MISO}", "~{CS}"],
      "digit-ending bus prefix, single braced range unwrap, prefixed bus groups, and markup preserved");
  }

  // 3. wireClearer sub-step search on long wires & wire-vs-bus filtering; joinedPins TOUCHED global power & suffix loop; ownNames bus member reservation & offPage fallback.
  {
    // Comb of vertical wires every 5 units along a 20-unit horizontal wire -> fractional sub-step finds clear gap!
    const comb = [wire(1, [0, 100], [20, 100], label("COMB", [10, 100])),
      ...[0, 5, 10, 15, 20].map((x, i) => wire(10 + i, [x, 90], [x, 110])),
      // Scalar wire crossing a bus at label point [10, 200] -> should NOT displace scalar label.
      wire(20, [0, 200], [40, 200], label("SIG", [10, 200])),
      wire(21, [10, 190], [10, 210], {bus: true})];
    const mW = one([{wires: comb}]);
    const labels = Object.fromEntries(mW.of("netlabel").map(l => [l.text, l]));
    assert.ok(labels.COMB.x !== 10 * .254 && labels.COMB.x % (5 * .254) !== 0, "fractional sub-step clears dense 5-unit comb on long wire");
    assert.equal(labels.SIG.x, 10 * .254, "bus crossing does not displace scalar netlabel");

    // Visible global power pin with TOUCHED wire joins across sheets; taken name increments past VDD_9 to VDD_10; ownNames avoids bus member N00001.
    const visPow = symbol([0, 0, 40, 20], pin("VCC", [60, 10], SHOWN | GLOBAL, POWER), pin("B", [60, 20]));
    const uTouch = part(10, "U1", "VP", [0, 0], [0, 0]);
    Object.assign(uTouch.pins[0], {flagged: false, wire: R.TOUCHED, net: 4});
    const uPeer = part(11, "U2", "DUO", [0, 0], [0, 0]);
    Object.assign(uPeer.pins[0], {flagged: false, wire: R.TOUCHED, net: 4});
    const uCol = part(12, "U3", "DUO", [200, 0], [0, 0]);
    Object.assign(uCol.pins[0], {flagged: false, net: 9}); Object.assign(uCol.pins[1], {flagged: false, net: 9});
    const pg0 = {nets: new Map([[4, ["VCC"]], [9, ["VDD"]], [10, ["VDD"]], [11, ["VDD_9"]], [2, ["N0000[1:0]"]]]),
      wires: [wire(1, [60, 310], [90, 310]), wire(2, [0, 400], [90, 400], {bus: true, ...label("N0000[1:0]", [10, 400])})],
      parts: [uTouch, uPeer, uCol, part(13, "U4", "DUO", [0, 300], [1, 0])]};
    const pg1 = {nets: new Map([[5, ["VCC"]]]), wires: [wire(5, [60, 10], [90, 10])],
      globals: [conn(20, "VCC", [90, 10], 5, "VCC")], parts: [part(14, "U5", "DUO", [0, 0], [5, 0])]};
    const mJ = one([pg0, pg1], {"VP.Normal": visPow, "DUO.Normal": pair, VCC: symbol([0, 0, 10, 10], pin("VCC", [0, 0]))}, {VP: pack("VP", ["1", "2"]), DUO: pack("DUO", ["1", "2"])});
    assert.equal(mJ.nets.VCC, "U1.1 U2.1 U5.1", "visible global power pin with TOUCHED wire joins across sheets");
    assert.equal(mJ.nets.VDD_10, "U3.1 U3.2", "joinedPins increments suffix past existing VDD_9");
    assert.equal(mJ.nets.N00001_1, "U4.1", "ownNames reserves expanded bus members so N00001 does not short N0000[1:0]");
  }

  // 4. Multi-section sharedPinSet (heterogeneous coords, missing viewList[0], 2-of-3 subset, hidden-vs-visible), .CONVERT, PACK_SHORT hidden non-global, hiddenGrid w=0, netNaming.
  {
    // Heterogeneous visible coords on shared pin number "1" -> NOT hoisted!
    const symA = symbol([0, 0, 40, 20], pin("A", [60, 10]), pin("B", [60, 20]));
    const symB = symbol([0, 0, 40, 20], pin("A", [60, 20]), pin("C", [60, 10]));
    const hetPk = {prefix: "U", footprint: "", devices: [{cell: "SA", pins: [{number: "1"}, {number: "2"}]}, {cell: "SB", pins: [{number: "1"}, {number: "3"}]}]};
    const mHet = one([{parts: [{...part(1, "U1", "H", [0, 0], [0, 0], 0), symbol: "SA.Normal"}]}], {"SA.Normal": symA, "SB.Normal": symB}, {H: hetPk});
    assert.deepEqual(mHet.library[0].symbol.pins.filter(p => p.number === "1").map(p => [p.part, p.y]), [[1, 2.54], [2, 5.08]], "heterogeneous visible pins with differing coords are not hoisted");

    // 3-section package: section 0 missing view (null), sections 1 & 2 share hidden global pin 14 -> hoisted once via emittedShared!
    const symP = symbol([0, 0, 40, 20], pin("X", [60, 10]), pin("VCC", [0, 0], GLOBAL, POWER));
    const triPk = {prefix: "U", footprint: "", devices: [{cell: "MISS", pins: [{number: "1"}]}, {cell: "SP", pins: [{number: "2"}, {number: "14"}]}, {cell: "SP", pins: [{number: "3"}, {number: "14"}]}]};
    const mTri = one([{parts: [{...part(2, "U2", "T", [0, 0], [0], 1), symbol: "SP.Normal"}]}], {"SP.Normal": symP}, {T: triPk});
    const p14 = mTri.library[0].symbol.pins.filter(p => p.number === "14");
    assert.equal(p14.length, 1, "shared hidden global pin emitted once even when viewList[0] is missing");
    assert.equal(p14[0].part, undefined, "2-of-3 shared hidden global pin hoisted to unit-0");
    assert.equal(mTri.nets.VCC, "U2.14");

    // Hidden vs visible mismatch on pin 8 -> NOT hoisted.
    const symVis8 = symbol([0, 0, 40, 20], pin("IN", [60, 10]), pin("VCC", [60, 20], SHOWN | GLOBAL, POWER));
    const symHid8 = symbol([0, 0, 40, 20], pin("IN", [60, 10]), pin("VCC", [0, 0], GLOBAL, POWER));
    const hvPk = {prefix: "U", footprint: "", devices: [{cell: "V8", pins: [{number: "1"}, {number: "8"}]}, {cell: "H8", pins: [{number: "2"}, {number: "8"}]}]};
    const mHV = one([{parts: [{...part(3, "U3", "HV", [0, 0], [0, 0], 0), symbol: "V8.Normal"}]}], {"V8.Normal": symVis8, "H8.Normal": symHid8}, {HV: hvPk});
    assert.deepEqual(mHV.library[0].symbol.pins.filter(p => p.number === "8").map(p => [p.part, !!p.hidden]), [[1, false], [2, true]], "hidden-vs-visible pin mismatch is not hoisted");

    // Uppercase .CONVERT view normalized case-insensitively.
    const mConv = one([{parts: [{...part(4, "U4", "DUO", [0, 0], [0, 0]), symbol: "DUO.CONVERT"}]}], {"DUO.Normal": pair, "DUO.CONVERT": pair}, {DUO: pack("DUO", ["1", "2"])});
    assert.equal(mConv.library[0].symbol.alternate, true, "uppercase .CONVERT sets alternate mode");
    assert.equal(mConv.of("part")[0].alt, true, "uppercase .CONVERT placement sets alt: true");

    // PACK_SHORT targeting hidden non-global pin places ignored pin inside box (not at drawn.hot) + hiddenGrid w=0 off-grid + netNaming: "orcad".
    const hngSym = {...symbol([0, 0, 40, 20], pin("NC1", [40, 10], HIDDEN, SIGNAL), pin("NC2", [40, 20], SHOWN, SIGNAL)), pairs: [["PACK_SHORT", "(NC1,NC2)"]]};
    const zeroSym = symbol([0, 0, 0, 0], pin("VCC", [0, 0], GLOBAL, POWER));
    const mHng = one([{nets: new Map([[1, ["EDGE"]]]), wires: [wire(1, [40, 0], [40, 20], label("EDGE", [40, 10]))],
      parts: [part(5, "U5", "HNG", [0, 0], []), part(6, "U6", "ZBOX", [100, 0], [])]}],
      {"HNG.Normal": hngSym, "ZBOX.Normal": zeroSym}, {HNG: pack("HNG", ["1", "!2"]), ZBOX: pack("ZBOX", ["1"])});
    const hngPins = mHng.library.find(d => d.name === "HNG").symbol.pins;
    const nc1 = hngPins.find(p => p.number === "1"), nc2 = hngPins.find(p => p.number === "2");
    assert.deepEqual([nc2.x, nc2.y], [nc1.x, nc1.y], "PACK_SHORT ignored pin placed at drawn's hidden-grid point");
    assert.ok(nc2.x > 0 && nc2.x < 40 * .254 && nc2.y > 0 && nc2.y < 20 * .254, "PACK_SHORT ignored pin targeting hidden non-global stays strictly inside box");
    assert.equal(mHng.nets.EDGE, "", "hidden non-global PACK_SHORT pin does not short onto perimeter wire");
    const zPin = mHng.library.find(d => d.name === "ZBOX").symbol.pins[0];
    assert.ok(zPin.x > 0 && zPin.y > 0, "hiddenGrid with w=0 places hidden pin off-grid at lo + 0.17");
    assert.ok(mHng.documents.every(d => d.netNaming === "orcad"), "OrCAD schematic documents persist netNaming: 'orcad'");
  }

  // 5. settle() 25-level diamond DAG speed, prune() orphan re-open, and budget rollback/recomputation.
  {
    // 25-level diamond DAG: each level has 2 blocks pointing to the next level, empty tree -> must finish fast!
    const below = {};
    for (let i = 1; i <= 25; i++) {
      below["D" + i] = [{parts: i < 25 ? [block(i * 10 + 1, "A" + i, "D" + (i + 1), []), block(i * 10 + 2, "B" + i, "D" + (i + 1), [])] : [part(999, "R1", "DUO", [0, 0], [0, 0])]}];
    }
    const t0 = Date.now();
    const mDag = run({"DAG.dsn": () => design([{parts: [block(1, "A0", "D1", []), block(2, "B0", "D1", [])]}], {"DUO.Normal": pair}, {DUO: pack("DUO", ["1", "2"])}, {below})}, {compileNets: false});
    assert.ok(Date.now() - t0 < 2000, "25-level diamond DAG settles without exponential hang");
    assert.equal(mDag.documents.length, 26);

    // prune(false) clears q.away.child so a pruned orphan re-opened by another surviving file links cleanly!
    const makers = {
      "bad.dsn": () => design([{parts: [block(1, "B1", "HELPER", [], "mid.dsn"), block(2, "B2", "BROKEN", [], "bad.dsn")]}], {}, {}, {
        created: 1, below: {BROKEN: [{}]}, pageFn: (f, pn, base) => { if (f.name === "BROKEN") throw Error("boom"); return base(f, pn); }
      }),
      "good.dsn": () => design([{parts: [block(10, "G1", "HELPER", [], "mid.dsn")]}], {}, {}, {created: 2}),
      "mid.dsn": () => design([{}], {}, {}, {created: 3, below: {HELPER: [{parts: [block(20, "M1", "LEAF", [], "leaf.dsn")]}]}}),
      "leaf.dsn": () => design([{}], {"DUO.Normal": pair}, {DUO: pack("DUO", ["1", "2"])}, {created: 4, below: {LEAF: [{parts: [part(30, "R1", "DUO", [0, 0], [0, 0])]}]}})
    };
    const files = Object.keys(makers).map((n, i) => ({name: n, bytes: Uint8Array.of(i)}));
    globalThis.WaffleOrcadRecords = {...R, open: bytes => makers[files[bytes[0]].name]()};
    try {
      const goodRes = Waffle.withRevisionIds("a".repeat(64), () => WaffleOrcadImport.read("good.dsn", files[1].bytes, {file: files[1], files}));
      const midRes = Waffle.withRevisionIds("a".repeat(64), () => WaffleOrcadImport.read("mid.dsn", files[2].bytes, {file: files[2], files}));
      const leafRes = Waffle.withRevisionIds("a".repeat(64), () => WaffleOrcadImport.read("leaf.dsn", files[3].bytes, {file: files[3], files}));
      WaffleOrcadImport.link([goodRes, midRes, leafRes]);
      assert.ok(leafRes.documents.some(d => d.items.some(i => i.kind === "part" && i.ref === "R1")), "pruned orphan re-opened by surviving file links without TypeError");
    } finally { globalThis.WaffleOrcadRecords = R; }

    // Budget rollback on prepare() failure & recomputation after evicting failed cross-file design.
    const bMakers = {
      "fail1.dsn": () => design(Array.from({length: 1500}, () => ({})), {}, {}, {created: 1, occFn: () => { throw WaffleImportFormats.fatal("bad occ"); }}),
      "ok1.dsn": () => design(Array.from({length: 1200}, () => ({})), {}, {}, {created: 2})
    };
    const bFiles = Object.keys(bMakers).map((n, i) => ({name: n, bytes: Uint8Array.of(i)}));
    globalThis.WaffleOrcadRecords = {...R, open: bytes => bMakers[bFiles[bytes[0]].name]()};
    try {
      const okRes = Waffle.withRevisionIds("a".repeat(64), () => WaffleOrcadImport.read("ok1.dsn", bFiles[1].bytes, {file: bFiles[1], files: bFiles}));
      assert.equal(okRes.documents.length, 1200, "prepare() failure rolls back sheet budget for subsequent files");
    } finally { globalThis.WaffleOrcadRecords = R; }

    const eMakers = {
      "top1.dsn": () => design([{parts: [block(1, "B1", "BIG", [], "evict.dsn"), block(2, "B2", "BAD", [], "evict.dsn")]}], {}, {}, {created: 1}),
      "evict.dsn": () => design(Array.from({length: 1000}, () => ({})), {}, {}, {created: 2, below: {BIG: Array.from({length: 500}, () => ({})), BAD: [{}]},
        pageFn: (f, pn, base) => { if (f.name === "BAD") throw Error("corrupt"); return base(f, pn); }}),
      "top2.dsn": () => design([{parts: [block(3, "B3", "MORE", [], "survive.dsn")]}], {}, {}, {created: 3}),
      "survive.dsn": () => design([{}], {}, {}, {created: 4, below: {MORE: Array.from({length: 1000}, () => ({}))}})
    };
    const eFiles = Object.keys(eMakers).map((n, i) => ({name: n, bytes: Uint8Array.of(i)}));
    globalThis.WaffleOrcadRecords = {...R, open: bytes => eMakers[eFiles[bytes[0]].name]()};
    try {
      const sRes = Waffle.withRevisionIds("a".repeat(64), () => WaffleOrcadImport.read("survive.dsn", eFiles[3].bytes, {file: eFiles[3], files: eFiles}));
      assert.equal(sRes.documents.length, 1001 + 1, "evicting failed cross-file design frees its sheets from budget");
    } finally { globalThis.WaffleOrcadRecords = R; }
  }
}
// PR-B F1: Styling, Geometry, Properties, Fidelity Sink & Performance/Memory
{
  const R = WaffleOrcadRecords, placed = {displays: [], pairs: [], turns: 0, mirror: false, name: "", library: "", box: []};
  const SHOWN = 0x20, SIGNAL = 4;
  const pin = (name, hot, shape = SHOWN, type = SIGNAL) => ({name, start: [hot[0] - 20, hot[1]], hot, shape, type, displays: [], pairs: []});
  const symbol = (box, ...pins) => ({box, pins, primitives: [], flags: 1, prefix: "U", pairs: []});
  const pack = (cell, ...sections) => ({prefix: "U", footprint: "", devices: sections.map(numbers => ({cell, pins: numbers.map(n => ({number: n.replace("!", ""), ignored: n.startsWith("!")}))}))});
  const wire = (id, a, b, more) => ({id, net: id, a, b, dots: 0, aliases: [], displays: [], pairs: [], width: 3, style: 5, ...more});
  const label = (text, at) => ({aliases: [{text, at, turn: 0, font: 0}]});
  const part = (id, ref, name, at, wires, device = 0) => ({...placed, id, ref, value: "", block: null, package: name, device, symbol: name + ".Normal", at, box: [...at, at[0] + 40, at[1] + 20],
    pins: wires.map((w, n) => ({index: n + 1, flagged: !w, at: [at[0] + 60, at[1] + 10 + n * 10], wire: w, net: w, displays: [], pairs: []}))});
  const conn = (id, name, [x, y], wireId, sym = "PORT", extra = {}) => ({...placed, id, name, symbol: sym, at: [x, y], wire: wireId, type: 0, ...extra});
  const block = (id, ref, schematic, wires, file = "", blkExtra = {}) => ({...part(id, ref, "", [0, id * 10], wires), block: {...symbol([0, 0, 60, 20], pin("IN", [60, 10])), ...blkExtra}, file, schematic});
  const pair = symbol([0, 0, 40, 20], pin("A", [60, 10]), pin("B", [60, 20]));
  const PORT = symbol([0, 0, 10, 10], pin("P", [0, 0]));
  const disp = (name, mode = 1, extra = {}) => ({name, at: [0, 0], font: 0, turn: 0, colour: 48, mode, hold: 1, ...extra});
  const occ = (of, ref, more = {}) => ({of, ref, values: [], numbers: new Map(), pinNames: [], named: [], objects: new Map(), children: [], ...more});
  function design(pages, symbols = {}, packages = {}, {created = 1, below = {}, tree = [], named = [], objects = new Map(), fonts = [], slots = []} = {}) {
    const empty = {width: 100, height: 100, nets: new Map(), ports: [], offPage: [], titleBlocks: [], wires: [], globals: [], parts: [], busEntries: [], graphics: [], checkMarks: [], titled: true, plain: true};
    const folders = new Map(Object.entries({S: pages, ...below}).map(([n, list]) => [n.toUpperCase(), {name: n, pages: list.map((_, k) => "Page" + k), list: list.map((p, k) => ({name: "Page" + k, ...empty, ...p, parts: (p.parts || []).map(x => ({...x}))}))}]));
    return {version: [R.NEWEST, 0], created, fonts, slots, text: s => s, root: folders.get("S"), folders,
      page: (f, pn) => f.list.find(p => p.name === pn),
      occurrences: () => ({named, objects, children: tree.map(o => o)}),
      symbol: (_, n) => symbols[n] || null, package: (_, n) => packages[n] || null};
  }
  function run(makers, {compileNets = true} = {}) {
    const rows = [], produced = [];
    const fidelity = {
      add(kind, status, ref, reason) { rows.push({kind, status, ref, reason}); },
      track(kind, status, ref, items, reason) { rows.push({kind, status, ref, reason}); },
      produced(kind, ref, item) { produced.push({kind, ref, item}); }
    };
    const files = Object.keys(makers).map((n, i) => ({name: n, bytes: Uint8Array.of(i)}));
    globalThis.WaffleOrcadRecords = {...R, open: bytes => makers[files[bytes[0]].name]()};
    try {
      const results = Waffle.withRevisionIds("a".repeat(64), () => WaffleImportFormats.readSet(files, {fidelity}));
      const m = {documents: results.flatMap(r => r.documents), library: results.flatMap(r => r.library), notes: results.flatMap(r => r.notes)}, items = m.documents.flatMap(d => d.items);
      Waffle.validate(Object.assign(Waffle.project("F1", []), {documents: m.documents, library: m.library}));
      return {...m, rows, produced, of: k => items.filter(i => i.kind === k), nets: compileNets ? Object.fromEntries(netsOf(m).map(n => [n.name, pinsOf(n)])) : {}};
    } finally { globalThis.WaffleOrcadRecords = R; }
  }
  const one = (...args) => run({"F1.dsn": () => design(...args)});

  // 1. Case-insensitive property merging, canonical display spelling, VALUE/LibOnly shadowing, display lookup, and trimming.
  {
    const libSym = {...pair, value: " 4k7 ", pairs: [["LibOnly", "FromLib"], ["Vendor", "LibV"]]};
    const libPkg = {...pack("DUO", ["1", "2"]), footprint: " RC0402 "};
    const p1 = {...part(1, "R1", "DUO", [0, 0], [0, 0]), value: " 10k ", pairs: [["Maker", "Old"], ["Note", "Hi"]],
      displays: [disp("maker", 1), disp("vendor", 1), disp("libonly", 1)]};
    const p2 = {...part(2, "R2", "DUO", [100, 0], [0, 0]), value: " 10k ", pairs: []};
    const m = one([{parts: [p1, p2]}], {"DUO.Normal": libSym}, {DUO: libPkg}, {
      tree: [
        occ(1, "R1", {values: [["MAKER", "New"], ["VALUE", " 22k "], ["libonly", ""]]}),
        occ(2, "R2", {values: [["Value", "10k"]]})
      ]
    });
    const r1 = m.of("part").find(p => p.ref === "R1"), r2 = m.of("part").find(p => p.ref === "R2");
    const def = m.library.find(d => d.id === r1.def);
    assert.equal(def.footprintName, "RC0402", "pack.footprint is trimmed");
    assert.equal(def.value, "4k7", "own.value is trimmed");
    assert.equal(r1.value, "22k", "uppercase VALUE updates item.value");
    assert.equal(r1.parameters.VALUE, undefined, "uppercase VALUE does not leak into parameters");
    assert.equal(r1.parameters.Maker, "New", "MAKER occurrence overrides Maker with canonical spelling");
    assert.equal(r1.parameters.MAKER, undefined, "no duplicate MAKER key in parameters");
    assert.equal(def.parameters.LibOnly, "FromLib");
    assert.equal(r1.parameters.LibOnly, "", "clearing ['libonly', ''] shadows def.parameters.LibOnly");
    assert.equal(r1.paramShow.Maker, true, "display 'maker' resolves 'Maker'/'MAKER'");
    assert.equal(r1.schPaint.parameters.Maker.text, "New");
    assert.equal(r1.paramShow.Vendor, true, "display 'vendor' resolves inherited 'Vendor'");
    assert.equal(r1.paramShow.LibOnly, undefined, "cleared 'libonly' is not shown");
    assert.equal(r2.value, "10k", "text(q.value) is trimmed");
    const r2Row = m.rows.find(r => r.kind === "Part" && r.ref.object.includes("R2"));
    assert.ok(!/does not show/.test(r2Row.reason || ""), "trimmed q.value matches occurrence without false replaced() warning");
  }

  // 2. Geometry & Bitmaps: multiline text turns 2/3, DIB biClrUsed on 24-bit & invalid <=8-bit, origin() pinless box.
  {
    const f10 = [{family: "Arial", size: 10, bold: false, italic: false, underline: false, struck: false}];
    const mkTxt = (turns, at) => ({kind: "text", a: at, b: [at[0] + 40, at[1] + 40], at, font: 1, colour: 48, turns, text: "L0\nL1\nL2"});
    const m = one([{graphics: [mkTxt(2, [100, 100]), mkTxt(3, [200, 100])]}], {}, {}, {fonts: f10});
    const labels = m.of("label");
    const t2 = labels.filter(l => l.schPaint.angle === 180), t3 = labels.filter(l => l.schPaint.angle === 90);
    assert.equal(t2.length, 3);
    assert.ok(t2.every(l => l.y >= 25.4 - 1e-6), "turns=2 multiline text stays inside top-left box (y >= q.y)");
    assert.deepEqual(t2.map(l => l.y), [30.48, 27.94, 25.4]);
    assert.equal(t3.length, 3);
    assert.ok(t3.every(l => l.x >= 50.8 - 1e-6), "turns=3 multiline text stays inside top-left box (x >= q.x)");
    assert.deepEqual(t3.map(l => l.x), [55.88, 53.34, 50.8]);

    // 24-bit DIB with biClrUsed = 2 (8-byte optional palette table before pixel data [B=10, G=20, R=30]).
    const dib24 = new Uint8Array(40 + 8 + 4), v24 = new DataView(dib24.buffer);
    v24.setUint32(0, 40, true); v24.setInt32(4, 1, true); v24.setInt32(8, 1, true); v24.setUint16(12, 1, true); v24.setUint16(14, 24, true); v24.setUint32(32, 2, true);
    dib24.set([0xaa, 0xbb, 0xcc, 0, 0xdd, 0xee, 0xff, 0], 40); // palette entries (must be skipped)
    dib24.set([10, 20, 30, 0], 48); // real 1x1 BGR pixel
    // 8-bit DIB with biClrUsed = 257 (> 256) -> rejected!
    const bad8 = new Uint8Array(40 + 257 * 4 + 4), vb8 = new DataView(bad8.buffer);
    vb8.setUint32(0, 40, true); vb8.setInt32(4, 1, true); vb8.setInt32(8, 1, true); vb8.setUint16(12, 1, true); vb8.setUint16(14, 8, true); vb8.setUint32(32, 257, true);
    // 8-bit DIB with biClrUsed = 2 and pixel idx = 5 (>= colours) -> clamps safely to entry 0.
    const idx8 = new Uint8Array(40 + 8 + 4), vi8 = new DataView(idx8.buffer);
    vi8.setUint32(0, 40, true); vi8.setInt32(4, 1, true); vi8.setInt32(8, 1, true); vi8.setUint16(12, 1, true); vi8.setUint16(14, 8, true); vi8.setUint32(32, 2, true);
    idx8.set([11, 22, 33, 0, 44, 55, 66, 0], 40); idx8[48] = 5;
    const mBmp = one([{graphics: [
      {kind: "bitmap", a: [0, 0], b: [10, 10], data: dib24},
      {kind: "bitmap", a: [20, 0], b: [30, 10], data: bad8},
      {kind: "bitmap", a: [40, 0], b: [50, 10], data: idx8}
    ]}]);
    const imgs = mBmp.of("image");
    assert.equal(imgs.length, 2, "24-bit DIB with biClrUsed and clamped 8-bit DIB decode; over-large 8-bit biClrUsed is rejected");
    const pngBytes = WaffleBase64.decode(imgs[0].src.split(",")[1]);
    // Uncompressed zlib in storedZlib puts filter byte 0 then RGB [30, 20, 10] right before zlib adler32 + IDAT crc + IEND (20 bytes from end).
    const rgbOff = pngBytes.length - 20 - 3;
    assert.deepEqual([...pngBytes.subarray(rgbOff, rgbOff + 3)], [30, 20, 10], "24-bit DIB skips biClrUsed palette table to read real pixel RGB");

    // Pinless symbol origin() with x1 > 0, y1 > 0 (and reversed box) under turns = 2 does not double-count lo.
    const symA = {...symbol([20, 30, 60, 80]), primitives: [{kind: "rect", a: [20, 30], b: [60, 80], fill: 1}]};
    const symB = {...symbol([60, 80, 20, 30]), primitives: [{kind: "rect", a: [20, 30], b: [60, 80], fill: 1}]};
    const mOrig = one([{titleBlocks: [
      {...placed, id: 1, symbol: "SA", at: [100, 100], turns: 2, displays: []},
      {...placed, id: 2, symbol: "SB", at: [100, 100], turns: 2, displays: []}
    ]}], {SA: symA, SB: symB});
    const rects = mOrig.of("graphic");
    assert.equal(rects.length, 2);
    // origin = [100 - (-60), 100 - (-80)] = [160, 180]; rect [20,30]..[60,80] rotated 180 -> [100,100]..[140,150] (in mm: [25.4,25.4]..[35.56,38.1]).
    const xs = rects[0].points.map(p => p[0]), ys = rects[0].points.map(p => p[1]);
    assert.deepEqual([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)], [25.4, 35.56, 25.4, 38.1], "origin() pinless symbol with x1>0,y1>0 does not double-count lo");
    assert.deepEqual(rects[1].points, rects[0].points, "origin() normalizes reversed box coordinates");
  }

  // 3. Title blocks (cleared built-ins, rotation/mirror/colour/bitmap, SLOT.title LOOKS, 0-item dropped reason),
  //    part display modes 2/3/4 empty handling, connector showName, UNDRAWN losses, block() unkept, cover() sink & bus port merge, Occurrences/{net,port}.
  {
    const fonts = [
      {family: "Arial", size: 9, bold: false, italic: false, underline: false, struck: false},
      {family: "Arial", size: 9, bold: false, italic: false, underline: false, struck: true}
    ];
    const slots = Array(15).fill(1); slots[14] = 2; // SLOT.title = 14 is struck, SLOT.comment = 13 is NOT struck!
    const dib1 = new Uint8Array(44), vd1 = new DataView(dib1.buffer);
    vd1.setUint32(0, 40, true); vd1.setInt32(4, 1, true); vd1.setInt32(8, 1, true); vd1.setUint16(12, 1, true); vd1.setUint16(14, 24, true);
    const tbSym = {...symbol([0, 0, 100, 50]), primitives: [
      {kind: "text", a: [0, 0], b: [50, 10], at: [10, 10], font: 0, colour: 48, text: "HEAD"},
      {kind: "bitmap", a: [0, 0], b: [10, 10], data: dib1},
      {kind: "ole"}
    ]};
    const tbEmpty = symbol([0, 0, 50, 20]);
    const tb1 = {...placed, id: 10, symbol: "TB", at: [0, 0], turns: 1, colour: 8, pairs: [["Title", "MyBoard"]],
      displays: [disp("Page Number", 1), disp("Title", 1)]};
    const tb2 = {...placed, id: 11, symbol: "TBE", at: [0, 0], displays: []};
    const tbMir = {...placed, id: 12, symbol: "TBM", at: [0, 0], mirror: true, displays: []};
    const mTb = one([{titleBlocks: [tb1, tb2, tbMir]}],
      {TB: tbSym, TBE: tbEmpty, TBM: {...symbol([0, 0, 50, 20]), primitives: [{kind: "text", a: [0, 0], b: [20, 10], at: [0, 0], font: 1, colour: 48, text: "MIR"}]}},
      {}, {fonts, slots, objects: new Map([[10, {values: [["Page Number", ""]]}]])});
    assert.equal(mTb.documents[0].parameters.Title, "MyBoard");
    assert.equal(mTb.documents[0].parameters["Page Number"], undefined, "empty cleared title-block property omitted from doc.parameters");
    assert.ok(!mTb.of("label").some(l => l.text === "1"), "cleared built-in Page Number stays cleared instead of reverting to 1");
    const head = mTb.of("label").find(l => l.text === "HEAD");
    assert.equal(head.schPaint.angle, 270, "rotated title-block text primitive gets rotated angle");
    assert.equal(head.schPaint.align, "left");
    const mir = mTb.of("label").find(l => l.text === "MIR");
    assert.equal(mir.schPaint.align, "right", "mirrored title-block text gets mirrored alignment");
    const r10 = mTb.rows.find(r => r.kind === "Title block" && r.ref.object.endsWith("10"));
    assert.match(r10.reason, /colour is not kept/, "title block reports q.colour");
    assert.match(r10.reason, /struck out/, "LOOKS uses SLOT.title for title-block text");
    assert.match(r10.reason, /rotated or mirrored picture/, "rotated title-block bitmap is reported");
    assert.match(r10.reason, /Embedded objects/, "dropped OLE primitive in title block is reported");
    const r11 = mTb.rows.find(r => r.kind === "Title block" && r.ref.object.endsWith("11"));
    assert.equal(r11.status, "dropped");
    assert.ok(r11.reason && r11.reason.length > 0, "0-item visible title block never has undefined reason");

    // Part display modes 2/3/4 empty handling, UNDRAWN in part symbols, connector showName, block() unkept.
    const symUndrawn = {...pair, primitives: [{kind: "bitmap", a: [0, 0], b: [10, 10], data: dib1}, {kind: "unknown"}]};
    const pEmpty = {...part(20, "U1", "UN", [0, 0], [0, 0]), value: "", displays: [
      disp("Value", 3), disp("Empty3", 3), disp("Empty4", 4), disp("Ref", 4)
    ]};
    const pRefEmpty = {...part(21, "", "UN", [100, 0], [0, 0]), value: "", displays: [disp("Reference", 2), disp("Value", 4)]};
    const mDisp = one([{
      wires: [wire(1, [0, 100], [100, 100]), wire(2, [0, 120], [100, 120]), wire(3, [0, 140], [100, 140])],
      parts: [pEmpty, pRefEmpty, block(30, "B1", "SUB", [0], "", {pairs: [["BlkSymProp", "v1"]], pins: [{...pin("IN", [60, 10]), pairs: [["BlkPinSymProp", "v2"]]}]})],
      globals: [
        conn(40, "VCC", [0, 100], 1, "PWR", {displays: [disp("Other", 1)]}),
        conn(41, "GND", [100, 100], 1, "PWR", {displays: [disp("name", 1)]})
      ],
      ports: [conn(42, "P1", [0, 120], 2, "PORT", {displays: [disp("Other", 1)]})]
    }], {"UN.Normal": symUndrawn, PWR: PORT, PORT}, {UN: pack("UN", ["1", "2"])}, {below: {SUB: [{}]}});
    const rU1 = mDisp.rows.find(r => r.kind === "Part" && r.ref.object.includes("U1"));
    assert.match(rU1.reason, /Pictures in its symbol/, "UNDRAWN bitmap reported in part symbol losses");
    assert.match(rU1.reason, /Unknown drawings in its symbol/, "UNDRAWN unknown reported in part symbol losses");
    assert.match(rU1.reason, /Value has no value/, "empty Value with mode=3 reports cannot be drawn");
    assert.match(rU1.reason, /Empty3 has no value/, "empty param with mode=3 reports cannot be drawn");
    assert.ok(!/shows only the name/.test(rU1.reason), "empty mode=3 does not emit false 'value is shown too'");
    assert.ok(!/Empty4/.test(rU1.reason), "empty mode=4 is intentionally hidden with no warning");
    const rRef = mDisp.rows.find(r => r.kind === "Part" && r.ref.object.endsWith(" 21"));
    assert.match(rRef.reason, /Reference has no value/, "empty Reference with mode=2 reports cannot be drawn");
    assert.ok(!/Value has no value/.test(rRef.reason), "empty Value with mode=4 emits no warning");
    const pwrs = mDisp.of("power");
    assert.equal(pwrs.find(p => p.text === "VCC").showName, false, "power symbol showName ignores non-Name visible display");
    assert.equal(pwrs.find(p => p.text === "GND").showName, true, "power symbol showName matches Name case-insensitively");
    const rPort = mDisp.rows.find(r => r.kind === "Port" && r.ref.object.includes("P1"));
    assert.match(rPort.reason, /Capture hides its name/, "port with only non-Name visible display reports hidden name");
    const rBlk = mDisp.rows.find(r => r.kind === "Hierarchical block");
    assert.match(rBlk.reason, /BlkSymProp/, "block() reports unkept(q.block)");
    assert.match(rBlk.reason, /BlkPinSymProp/, "block() reports pinsUnkept(q.block.pins)");

    // cover() sink.produced completeness + reversed/sub-range bus port merging (single-file & cross-file link)
    // + Occurrences/{net,port} approximated under top file & merged across placements in settle()!
    const busBlk = (id, ref, sch, wires, file = "") => ({...part(id, ref, "", [0, id * 10], wires), block: symbol([0, 0, 60, 20], pin("D[3:0]", [60, 10])), file, schematic: sch});
    const subP0 = {nets: new Map([[1, ["D[1:0]"]], [2, ["D0"]]]),
      wires: [wire(1, [0, 10], [60, 10], {bus: true}), wire(2, [60, 20], [90, 20], label("D0", [70, 20]))],
      ports: [conn(10, "D[1:0]", [0, 10], 1, "PORT", {type: 0})], parts: [part(11, "R1", "DUO", [0, 10], [2, 0])]};
    const subP1 = {nets: new Map([[1, ["D[0:1]"]], [2, ["D[3:0]"]], [3, ["D2"]]]),
      wires: [wire(1, [0, 10], [60, 10], {bus: true}), wire(2, [0, 40], [60, 40], {bus: true}), wire(3, [60, 20], [90, 20], label("D2", [70, 20]))],
      ports: [conn(12, "D[0:1]", [0, 10], 1, "PORT", {type: 2}), conn(13, "D[3:0]", [0, 40], 2, "PORT", {type: 0})],
      parts: [part(14, "R2", "DUO", [0, 10], [3, 0])]};
    const topPage = {nets: new Map([[1, ["D[3:0]"]], [2, ["D0"]], [3, ["D2"]]]),
      wires: [wire(1, [60, 1010], [90, 1010], {bus: true}), wire(2, [60, 20], [90, 20], label("D0", [70, 20])), wire(3, [60, 30], [90, 30], label("D2", [70, 30]))],
      parts: [busBlk(100, "B1", "S", [1], "LOW.DSN"), busBlk(200, "B2", "S", [0], "LOW.DSN"), part(50, "U0", "DUO", [0, 10], [2, 3])]};
    const mMulti = run({
      "TOP.DSN": () => design([topPage], {"DUO.Normal": pair, PORT}, {DUO: pack("DUO", ["1", "2"])}, {
        created: 10,
        tree: [
          occ(100, "B1", {named: []}), // first placement has empty named
          occ(200, "B2", {named: [{kind: "Net", name: "D0", values: [["Diff", "1"]]}, {kind: "Port", name: "D[3:0]", values: [["Class", "BUS"]]}]})
        ]
      }),
      "LOW.DSN": () => design([subP0, subP1], {"DUO.Normal": pair, PORT}, {DUO: pack("DUO", ["1", "2"])}, {created: 20})
    });
    const coverDoc = mMulti.documents.find(d => d.name === "LOW");
    assert.ok(coverDoc, "cross-file multi-page schematic has cover sheet");
    const coverPorts = coverDoc.items.filter(i => i.kind === "port");
    assert.equal(coverPorts.length, 1, "reversed & sub-range bus ports merge onto a single synthesized port on cover sheet");
    assert.equal(coverPorts[0].text, "D[3..0]");
    assert.equal(coverPorts[0].io, "bidirectional", "merged bus port merges input+output IO to bidirectional");
    const producedSet = new Set(mMulti.produced.map(p => p.item));
    for (const d of mMulti.documents) for (const i of d.items) assert.ok(producedSet.has(i), "sink.produced covers every item including cover sheet " + d.name + " " + i.kind);
    assert.ok(mMulti.nets.D0.includes("U0.1") && mMulti.nets.D0.includes("R1.1"), "D0 connects through merged cover bus port");
    assert.ok(mMulti.nets.D2.includes("U0.2") && mMulti.nets.D2.includes("R2.1"), "D2 connects through merged cover bus port");
    const occNet = mMulti.rows.find(r => r.kind === "Net" && r.ref.object === "Net D0");
    const occPort = mMulti.rows.find(r => r.kind === "Port" && r.ref.object === "Port D[3:0]");
    assert.deepEqual([occNet?.status, occNet?.ref.file], ["approximated", "TOP.DSN"], "multi-file Occurrences/net emitted as approximated under owning top file");
    assert.deepEqual([occPort?.status, occPort?.ref.file], ["approximated", "TOP.DSN"], "multi-file Occurrences/port emitted as approximated under owning top file");
  }

  // 4. Performance & Memory: joinedPins O(N) on 400 pins/nets + link() cleanup in finally.
  {
    const nets = new Map(), parts = [];
    for (let i = 1; i <= 400; i++) {
      nets.set(i, [i <= 2 ? "DUP" : "NET_" + i]);
      const q = part(i, "U" + i, "DUO", [i * 100, 0], [0, 0]);
      Object.assign(q.pins[0], {flagged: false, net: 1});
      Object.assign(q.pins[1], {flagged: false, net: i});
      parts.push(q);
    }
    const t0 = Date.now();
    const mPerf = one([{nets, parts}], {"DUO.Normal": pair}, {DUO: pack("DUO", ["1", "2"])});
    assert.ok(Date.now() - t0 < 2000, "joinedPins handles 400-pin net & 400 nets in linear time");
    assert.ok(mPerf.of("netlabel").some(l => l.text === "DUP_1"), "joinedPins detects duplicate net name via frequency map");
    assert.doesNotThrow(() => WaffleOrcadImport.link([{documents: mPerf.documents}]), "link() safely handles single-file results not stored in designs");
  }

  // 5. PR-B Review Fixes (Track B-Fix-1)
  {
    const f10 = [{family: "Arial", size: 10, bold: false, italic: false, underline: false, struck: false}];
    // [R1 HIGH] Empty q.ref with non-empty occurrence q.placed.ref preserves Reference display.
    {
      const pOccRef = {...part(1, "", "DUO", [0, 0], [0, 0]), value: "10k", displays: [disp("Reference", 1)]};
      const m = one([{parts: [pOccRef]}], {"DUO.Normal": pair}, {DUO: pack("DUO", ["1", "2"])}, {
        tree: [occ(1, "R99")]
      });
      const [item] = m.of("part");
      assert.equal(item.ref, "R99");
      assert.equal(item.showRef, true, "empty q.ref with non-empty q.placed.ref keeps Reference visible");
      assert.ok(item.schPaint?.ref, "Reference paint is populated");
      const row = m.rows.find(r => r.kind === "Part");
      assert.ok(!/Reference has no value/.test(row?.reason || ""), "no false Reference has no value warning");
    }

    // [R2 HIGH] Title-block multiline text stays inside transformed box & keeps row order for all 8 (mirror, turns) combos.
    {
      const tbSym = {...symbol([0, 0, 120, 80]), primitives: [
        {kind: "rect", a: [0, 0], b: [120, 80], fill: 1},
        {kind: "text", a: [20, 20], b: [90, 60], at: [20, 20], font: 1, colour: 48, text: "L0\nL1\nL2"}
      ]};
      for (const mirror of [false, true]) for (const turns of [0, 1, 2, 3]) {
        const tb = {...placed, id: 10 + (mirror ? 4 : 0) + turns, symbol: "TBMULTI", at: [100, 100], mirror, turns, displays: []};
        const m = one([{titleBlocks: [tb]}], {TBMULTI: tbSym}, {}, {fonts: f10});
        const [rect] = m.of("graphic");
        const xs = rect.points.map(p => p[0]), ys = rect.points.map(p => p[1]);
        const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
        const labels = m.of("label");
        assert.equal(labels.length, 3, `mirror=${mirror} turns=${turns} emits 3 lines`);
        for (const lbl of labels) {
          const quad = WaffleSchAppearance.textQuad(lbl.text, [lbl.x, lbl.y], lbl.schPaint);
          for (const [qx, qy] of quad) {
            assert.ok(qx >= minX - 1e-6 && qx <= maxX + 1e-6 && qy >= minY - 1e-6 && qy <= maxY + 1e-6,
              `mirror=${mirror} turns=${turns} line ${lbl.text} quad [${qx},${qy}] inside box [${minX},${minY}]..[${maxX},${maxY}]`);
          }
        }
        const [l0, l1, l2] = ["L0", "L1", "L2"].map(t => labels.find(l => l.text === t));
        const [sx, sy] = Waffle.rotate([0, l0.size], (turns * 270) % 360);
        assert.ok(Math.abs((l1.x - l0.x) - sx) < 1e-5 && Math.abs((l1.y - l0.y) - sy) < 1e-5,
          `mirror=${mirror} turns=${turns} preserves L0->L1 row order`);
        assert.ok(Math.abs((l2.x - l1.x) - sx) < 1e-5 && Math.abs((l2.y - l1.y) - sy) < 1e-5,
          `mirror=${mirror} turns=${turns} preserves L1->L2 row order`);
      }
    }

    // [R1 MEDIUM] Validate d.mode in applyPartDisplays and showsName; check badKey on resolved paramKey and titleBlock.
    {
      const pBad = {...part(1, "U1", "DUO", [0, 0], [0, 0]), value: "10k",
        pairs: [["Note", "Hi"], ["constructor", "bad"]],
        displays: [disp("Note", 9), disp("Value", -1), disp("CONSTRUCTOR", 3, {hold: 2})]};
      const tbForbid = {...placed, id: 9, symbol: "TBF", at: [0, 0],
        pairs: [["__proto__", "x"], ["constructor", "y"]], displays: []};
      const m = one([{
        wires: [wire(1, [0, 100], [100, 100]), wire(2, [0, 120], [100, 120])],
        parts: [pBad],
        globals: [conn(40, "VCC", [0, 100], 1, "PWR", {displays: [disp("Name", 9), disp("Name", -1)]})],
        ports: [conn(42, "P1", [0, 120], 2, "PORT", {displays: [disp("Name", 9)]})],
        titleBlocks: [tbForbid]
      }], {"DUO.Normal": pair, PWR: PORT, PORT, TBF: symbol([0, 0, 50, 20])}, {DUO: pack("DUO", ["1", "2"])});
      const [u1] = m.of("part");
      assert.equal(u1.showValue, false, "mode=-1 does not show Value");
      assert.equal(u1.paramShow, undefined, "unknown mode and forbidden resolved paramKey do not initialize paramShow");
      assert.equal(u1.schPaint?.parameters, undefined, "forbidden resolved paramKey does not initialize schPaint.parameters");
      const rU1 = m.rows.find(r => r.kind === "Part");
      assert.match(rU1.reason, /Note uses an unknown display mode/, "part unknown mode=9 reported");
      assert.match(rU1.reason, /Value uses an unknown display mode/, "part unknown mode=-1 reported");
      assert.match(rU1.reason, /CONSTRUCTOR cannot be kept as a parameter/, "forbidden resolved paramKey reported");
      assert.ok(!/shows only the name of CONSTRUCTOR/.test(rU1.reason), "forbidden paramKey skips mode=3 reason");
      assert.ok(!/another point than its top left/.test(rU1.reason), "forbidden paramKey skips HELD reason");
      assert.equal(m.of("power")[0].showName, false, "showsName rejects invalid d.mode 9 and -1 on power symbol");
      assert.match(m.rows.find(r => r.kind === "Port").reason, /Capture hides its name/, "showsName rejects invalid d.mode on port");
      assert.equal(m.documents[0].parameters, undefined, "titleBlock skips forbidden keys before initializing doc.parameters");
    }

    // [R1 LOW] replaced(q) empty q.value, PCB Footprint canonical key, settle() trimmed comparison; [R3 LOW] titleBlock empty-with-colour & block() merged unkept.
    {
      const pRep = {...part(1, "R1", "DUO", [0, 0], [0, 0]), value: "",
        pairs: [["Value", "10k"], ["PCB Footprint", "SOIC8"]],
        displays: [disp("pcb footprint", 1)]};
      const blkBoth = {...block(30, "B1", "SUB", [0], "", {pairs: [["SymProp", "v2"], ["instprop", "dup"]]}), pairs: [["InstProp", "v1"]]};
      const blk2 = block(31, "B2", "SUB", [0]);
      const tbCol = {...placed, id: 15, symbol: "TBC", at: [0, 0], colour: 8, displays: []};
      const tbOle = {...placed, id: 16, symbol: "TBO", at: [0, 0], colour: 8, displays: []};
      const m = one([{parts: [pRep, blkBoth, blk2], titleBlocks: [tbCol, tbOle]}],
        {"DUO.Normal": pair, TBC: symbol([0, 0, 50, 20]), TBO: {...symbol([0, 0, 50, 20]), primitives: [{kind: "ole"}]}},
        {DUO: pack("DUO", ["1", "2"])}, {
          below: {SUB: [{parts: [part(50, "C1", "DUO", [0, 0], [0, 0])]}]},
          tree: [
            occ(1, "R1", {values: [["Value", "22k"]]}),
            occ(30, "B1", {children: [occ(50, "C1", {values: [["Note", " 10u "]]})]}),
            occ(31, "B2", {children: [occ(50, "C2", {values: [["NOTE", "10u"]]})]})
          ]
        });
      const r1 = m.of("part").find(p => p.ref === "R1");
      assert.equal(r1.paramShow["PCB Footprint"], true, "PCB Footprint display canonicalizes key casing");
      assert.equal(r1.schPaint.parameters["PCB Footprint"].text, "SOIC8");
      const rR1 = m.rows.find(r => r.kind === "Part" && r.ref.object.includes("R1"));
      assert.match(rR1.reason, /other values that Capture does not show: Value/, "empty q.value does not wipe page-pair Value in replaced()");
      assert.ok(!m.notes.some(n => /different properties/.test(n)), "settle() trims string values before comparing across placements");
      const rCol = m.rows.find(r => r.kind === "Title block" && r.ref.object.endsWith("15"));
      assert.match(rCol.reason, /colour is not kept.*nothing to draw/, "empty titleBlock with colour loss still explains nothing to draw");
      const rOle = m.rows.find(r => r.kind === "Title block" && r.ref.object.endsWith("16"));
      assert.match(rOle.reason, /Embedded objects/, "OLE-only titleBlock reports UNDRAWN loss");
      assert.ok(!/nothing to draw/.test(rOle.reason), "OLE-only titleBlock does not also add generic nothing-to-draw");
      const rBlk = m.rows.find(r => r.kind === "Hierarchical block" && r.ref.object.includes("B1"));
      assert.equal((rBlk.reason.match(/Its properties are not kept:/g) || []).length, 1, "block() merges unkept properties from q and q.block into one sentence");
      assert.match(rBlk.reason, /Its properties are not kept: InstProp, SymProp\./, "merged block() unkept properties deduplicate case-insensitively");
    }
  }
}

// ------------------------------------------------------------ .OLB symbol library import (real fixtures + synthetic)
{
  const readLib = (fileName, bytes, fidelity) => Waffle.withRevisionIds("a".repeat(64), () => WaffleOrcadImport.read(fileName, new Uint8Array(bytes), {fidelity}));
  const readLibDirect = (fileName, bytes, fidelity) => Waffle.withRevisionIds("a".repeat(64), () => WaffleOrcadImport.readLibrary(fileName, new Uint8Array(bytes), {fidelity}));
  const makeSink = () => {
    const rows = [], produced = [];
    return {
      rows, produced,
      sink: {
        add(kind, status, ref, reason) { rows.push({kind, status, ref, reason}); },
        track(kind, status, ref, target, reason) { rows.push({kind, status, ref, target, reason}); },
        produced(kind, ref, item) { produced.push({kind, ref, item}); }
      }
    };
  };
  const assertAllValid = (defs, label) => {
    for (const def of defs) {
      const v = WaffleLibrary.validateDef(def, {footprintWarnings: false});
      assert.deepEqual(v.errors, [], label + " / " + def.name + " validateDef errors: " + v.errors.join("; "));
    }
  };

  // 1. Real fixture: Clay SYMLIB.OLB (MIT, ah-cog/Clay) — 39 packages including 100-pin LPC1768
  {
    const raw = fixture("clay", "SYMLIB.OLB"), {rows, sink} = makeSink();
    const res = readLib("SYMLIB.OLB", raw, sink);
    assert.deepEqual(res.documents, []);
    assert.deepEqual(res.notes, []);
    assert.equal(res.library.length, 39, "all 39 SYMLIB.OLB packages imported");
    assert.equal(rows.filter(r => r.kind === "Package").length, 39, "all 39 packages tracked in fidelity");
    assertAllValid(res.library, "SYMLIB.OLB");
    const expectedSha = WaffleSourceFile.sha256(raw);
    for (const def of res.library) {
      assert.equal(def.state, "draft");
      assert.deepEqual(def.source, {kind: "orcad-olb", file: "SYMLIB.OLB", sha256: expectedSha, entry: def.name});
      assert.equal(def.sourceName, "SYMLIB.OLB");
    }
    const lpc = res.library.find(d => d.name === "LPC1768");
    assert.ok(lpc, "LPC1768 imported");
    assert.equal(lpc.symbol.pins.length, 100, "LPC1768 has 100 pins");
    assert.equal(lpc.footprintName, "LQFP100_SOT407-1");
    assert.equal(lpc.prefix, "U");
    assert.equal(lpc.symbol.pins.find(p => p.number === "4")?.name, "T\\R\\S\\T\\", "overbar pin name preserved");
    assert.equal(lpc.symbol.pins.find(p => p.number === "17")?.name, "R\\E\\S\\E\\T\\", "RESET overbar preserved");
    // Routing via peekKind when filename does not end in .olb
    const viaPeek = readLib("SYMLIB.bin", raw);
    assert.equal(viaPeek.library.length, 39, "read() routes .OLB by header even without .olb extension");
    const direct = readLibDirect("SYMLIB.OLB", raw);
    assert.equal(direct.library.length, 39, "readLibrary() imports all 39 packages");
  }

  // 2. Real fixture: BeeSafe GU-MICROPROCESSOR.OLB (MIT, itsBelinda/ENG5220-2020-Team13) — 7 packages + .Convert alternate
  {
    const raw = fixture("beesafe", "GU-MICROPROCESSOR.OLB"), {rows, sink} = makeSink();
    const res = readLib("GU-MICROPROCESSOR.OLB", raw, sink);
    assert.deepEqual(res.documents, []);
    assert.deepEqual(res.notes, []);
    assert.equal(res.library.length, 7, "all 7 GU-MICROPROCESSOR.OLB packages imported");
    assert.equal(rows.filter(r => r.kind === "Package").length, 7);
    assertAllValid(res.library, "GU-MICROPROCESSOR.OLB");
    const frdm = res.library.find(d => d.name === "FRDM-KL25Z-Arduino");
    assert.ok(frdm, "FRDM-KL25Z-Arduino imported");
    assert.equal(frdm.symbol.alternate, true, "FRDM-KL25Z-Arduino has .Convert alternate view");
    assert.equal(frdm.symbol.pins.filter(p => p.alt === false).length, 32, ".Normal pins");
    assert.equal(frdm.symbol.pins.filter(p => p.alt === true).length, 32, ".Convert pins");
    assert.ok(frdm.symbol.shapes.some(s => s.alt === false), ".Normal shapes present");
    assert.ok(frdm.symbol.shapes.some(s => s.alt === true), ".Convert shapes present");
  }

  // 3. Real fixture: POWER.OLB (MIT, 17doee/Orcad-Allegro-Library) — GlobalSymbol power symbols
  {
    const raw = fixture("power", "POWER.OLB"), {rows, sink} = makeSink();
    const res = readLib("POWER.OLB", raw, sink);
    assert.deepEqual(res.documents, []);
    assert.deepEqual(res.notes, []);
    assert.deepEqual(res.library.map(d => d.name), ["GND_POWER", "VSS"]);
    assert.equal(rows.filter(r => r.kind === "Power symbol").length, 2);
    assertAllValid(res.library, "POWER.OLB");
    const pwrSha = WaffleSourceFile.sha256(raw);
    for (const def of res.library) {
      assert.equal(def.prefix, "PWR");
      assert.equal(def.category, "Power");
      assert.equal(def.state, "draft");
      assert.deepEqual(def.source, {kind: "orcad-olb", file: "POWER.OLB", sha256: pwrSha, entry: def.name});
      assert.ok(def.symbol.shapes.length >= 3, def.name + " has graphic shapes");
      assert.equal(def.symbol.pins.length, 1, def.name + " has 1 power pin");
      assert.equal(def.symbol.pins[0].electrical, 7);
      assert.equal(def.symbol.pins[0].connectTo, def.name);
    }
  }

  // 4. Synthetic .OLB binary builder + comprehensive edge-case tests
  {
    const R = WaffleOrcadRecords;
    assert.equal(R.unescapeStreamName("A\x02B\x03C"), "A/B:C", "unescapeStreamName restores / and :");

    const u8 = n => Buffer.from([n & 0xff]);
    const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16LE(n, 0); return b; };
    const i16 = n => { const b = Buffer.alloc(2); b.writeInt16LE(n, 0); return b; };
    const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0, 0); return b; };
    const i32 = n => { const b = Buffer.alloc(4); b.writeInt32LE(n, 0); return b; };
    const str = s => { const buf = Buffer.from(s, "latin1"); return Buffer.concat([u16(buf.length), buf, u8(0)]); };
    const frame = (type, body, pairs = []) => {
      const pairBufs = pairs.map(([k, v]) => Buffer.concat([u32(k), u32(v)]));
      const inner = Buffer.concat([u8(type), i16(pairs.length), ...pairBufs, u32(0x395ce4ff), u32(0), body]);
      return Buffer.concat([u8(type), u32(inner.length), u32(0), inner]);
    };
    const encRect = (x1, y1, x2, y2) => {
      const body = Buffer.concat([i32(x1), i32(y1), i32(x2), i32(y2), u32(0), u32(0), u32(1), u32(0)]);
      return Buffer.concat([u8(40), u8(0), u32(body.length), u32(0), body]);
    };
    const encPin = ({name, start, hot, shape = 0x20, type = 4, bus = false, pairs = []}) =>
      frame(bus ? 27 : 26, Buffer.concat([str(name), i32(start[0]), i32(start[1]), i32(hot[0]), i32(hot[1]), u16(shape), u16(0), u32(type), u32(0), u16(0)]), pairs);
    const encSymbol = ({type = R.VIEW, name, box = [0, 0, 40, 40], pins = [], primitives = [encRect(0, 0, 40, 40)], prefix = "U", value = "", flags = 1, pairs = [], colour = 48}) => {
      const base = Buffer.concat([
        str(name), str(""), u32(colour),
        u16(primitives.length), ...primitives,
        i16(box[0]), i16(box[1]), i16(box[2]), i16(box[3]),
        u16(pins.length), ...pins.map(p => p ? encPin(p) : u8(0)),
        u16(0) // displays
      ]);
      const tail = type === R.VIEW ? Buffer.concat([str(""), str(""), str(prefix), str(value), u16(flags)]) : Buffer.alloc(0);
      return frame(type, Buffer.concat([base, tail]), pairs);
    };
    const encDevice = ({unit = "A", cell, pins = []}) => {
      const pinBufs = pins.map(p => p === null ? i16(-1) : Buffer.concat([str(p.number), u8((p.ignored ? 0x80 : 0) | ((p.group ?? R.NO_GROUP) & 0x7f))]));
      return frame(32, Buffer.concat([str(unit), str(cell), u16(pins.length), ...pinBufs]));
    };
    const encPackage = ({name, prefix = "U", footprint = "", devices = [], pairs = []}) =>
      frame(31, Buffer.concat([str(name), str(""), str(prefix), str(""), str(footprint), u16(devices.length), ...devices.map(encDevice)]), pairs);
    const encPartCell = ({name, views = []}) =>
      frame(6, Buffer.concat([str(name), str(""), u16(views.length), ...views.map(str)]));
    const encPkgStream = ({cells, pkg}) => Buffer.concat([
      u16(cells.length),
      ...cells.flatMap(({name, views}) => [encPartCell({name, views: views.map(v => v.name)}), u16(views.length), ...views.map(encSymbol)]),
      encPackage(pkg)
    ]);
    const encLibraryStream = ({header = "OrCAD Windows Library          \0", major = 3, minor = 2, strings = [""], aliases = []}) => {
      const head = Buffer.alloc(32); head.write(header, 0, "latin1");
      return Buffer.concat([
        head, u16(major), u16(minor),
        ...(major > 3 ? [u16(0)] : []),
        u32(1000), Buffer.alloc(8),
        u16(1), // 0 fonts
        u16(0), Buffer.alloc(8),
        ...Array.from({length: 8}, () => str("")),
        Buffer.alloc(156),
        u32(strings.length), ...strings.map(str),
        u16(aliases.length), ...aliases.flatMap(([a, t]) => [str(a), str(t)])
      ]);
    };
    const buildOlb = (libStream, extraStreams = {}) => {
      const c = CFB.utils.cfb_new();
      CFB.utils.cfb_add(c, "/Library", libStream);
      for (const [p, data] of Object.entries(extraStreams)) CFB.utils.cfb_add(c, "/" + p, data);
      return new Uint8Array(CFB.write(c, {type: "buffer"}));
    };

    // Build one rich synthetic .OLB covering homogeneous, heterogeneous, aliases, 0xffff empty slot,
    // PACK_SHORT, duplicate pin numbers, non-power Symbols/*, _pDboPackage_Copy_, and a corrupt sibling stream.
    const strings = ["", "PACK_SHORT", "(GND,GND2)", "Description", "Quad NAND", "Maker", "ACME\u00e9"];
    const S_PACK_SHORT = 1, S_SHORT_VAL = 2, S_DESC = 3, S_DESC_VAL = 4, S_MAKER = 5, S_MAKER_VAL = 6;
    const SHOWN = 0x20, GLOBAL = 0x80, POWER = 7;

    // A. Homogeneous 4-section package with shared hidden global VCC (14) and GND (7)
    const quadView = {
      name: "QUAD_NAND.Normal", value: "74HC00", prefix: "U",
      pairs: [[S_DESC, S_DESC_VAL], [S_MAKER, S_MAKER_VAL]],
      pins: [
        {name: "A", start: [0, 10], hot: [-20, 10]},
        {name: "B", start: [0, 30], hot: [-20, 30]},
        {name: "Y", start: [40, 20], hot: [60, 20]},
        {name: "VCC", start: [20, 0], hot: [20, 0], shape: GLOBAL, type: POWER},
        {name: "GND", start: [20, 40], hot: [20, 40], shape: GLOBAL, type: POWER}
      ]
    };
    const quadPkg = encPkgStream({
      cells: [{name: "QUAD_NAND", views: [quadView]}],
      pkg: {
        name: "QUAD_NAND", prefix: "U?", footprint: "SOIC14",
        devices: [
          {unit: "A", cell: "quad_nand", pins: [{number: "1"}, {number: "2"}, {number: "3"}, {number: "14"}, {number: "7"}]},
          {unit: "B", cell: "QUAD_NAND", pins: [{number: "4"}, {number: "5"}, {number: "6"}, {number: "14"}, {number: "7"}]},
          {unit: "C", cell: "Quad_Nand", pins: [{number: "9"}, {number: "10"}, {number: "8"}, {number: "14"}, {number: "7"}]},
          {unit: "D", cell: "QUAD_NAND", pins: [{number: "12"}, {number: "13"}, {number: "11"}, {number: "14"}, {number: "7"}]}
        ]
      }
    });

    // B. Heterogeneous 2-section package with cells in REVERSE order of devices + case-insensitive cell match
    const hetCellA = {name: "HET_A.Normal", pins: [{name: "IN", start: [0, 10], hot: [-20, 10]}]};
    const hetCellB = {name: "HET_B.Normal", pins: [{name: "OUT", start: [40, 10], hot: [60, 10]}, {name: "EN", start: [40, 30], hot: [60, 30]}]};
    const hetPkg = encPkgStream({
      cells: [{name: "HET_B", views: [hetCellB]}, {name: "HET_A", views: [hetCellA]}],
      pkg: {
        name: "HET_IC", prefix: "123", // invalid prefix sanitized to "U"
        devices: [
          {unit: "A", cell: "het_a", pins: [{number: "1"}]},
          {unit: "B", cell: "HET_B", pins: [{number: "2"}, {number: "3"}]}
        ]
      }
    });

    // C. 0xffff empty pin slot in device(c) preserving positional alignment with view.pins
    const emptySlotPkg = encPkgStream({
      cells: [{name: "EMPTY_SLOT", views: [{
        name: "EMPTY_SLOT.Normal",
        pins: [
          {name: "P1", start: [0, 10], hot: [-20, 10]},
          {name: "GAP", start: [0, 20], hot: [-20, 20]},
          {name: "P3", start: [0, 30], hot: [-20, 30]}
        ]
      }]}],
      pkg: {
        name: "EMPTY_SLOT", prefix: "J",
        devices: [{unit: "A", cell: "EMPTY_SLOT", pins: [{number: "1"}, null, {number: "3"}]}]
      }
    });

    // D. PACK_SHORT joining ignored pin GND2 to drawn pin GND
    const shortPkg = encPkgStream({
      cells: [{name: "SHORT_PART", views: [{
        name: "SHORT_PART.Normal", pairs: [[S_PACK_SHORT, S_SHORT_VAL]],
        pins: [
          {name: "GND", start: [0, 10], hot: [-20, 10]},
          {name: "GND2", start: [0, 20], hot: [-20, 20]},
          {name: "OUT", start: [40, 10], hot: [60, 10]}
        ]
      }]}],
      pkg: {
        name: "SHORT_PART", prefix: "U",
        devices: [{unit: "A", cell: "SHORT_PART", pins: [{number: "1"}, {number: "2", ignored: true}, {number: "3"}]}]
      }
    });

    // E. Duplicate pin number in same section (deduplicated so validateDef passes)
    const dupPinPkg = encPkgStream({
      cells: [{name: "DUP_PIN", views: [{
        name: "DUP_PIN.Normal",
        pins: [
          {name: "A", start: [0, 10], hot: [-20, 10]},
          {name: "B", start: [0, 30], hot: [-20, 30]}
        ]
      }]}],
      pkg: {
        name: "DUP_PIN", prefix: "U",
        devices: [{unit: "A", cell: "DUP_PIN", pins: [{number: "1"}, {number: "1"}]}]
      }
    });

    const synthOlb = buildOlb(
      encLibraryStream({
        strings,
        aliases: [
          ["74LS00", "quad_nand"],   // target has distinct value "74HC00" -> keeps "74HC00"
          ["EMPTY_COPY", "EMPTY_SLOT"], // target has value === name -> updated to "EMPTY_COPY"
          ["ORPHAN_ALIAS", "NO_SUCH_PKG"]
        ]
      }),
      {
        "Packages/QUAD_NAND": quadPkg,
        "Packages/HET_IC": hetPkg,
        "Packages/EMPTY_SLOT": emptySlotPkg,
        "Packages/SHORT_PART": shortPkg,
        "Packages/DUP_PIN": dupPinPkg,
        "Packages/QUAD_NAND_pDboPackage_Copy_1": Buffer.from("unframed garbage copy stream"),
        "Packages/BROKEN_PKG": Buffer.from([1, 0, 99, 99]),
        "Symbols/$Types$": Buffer.from([0, 0]),
        "Symbols/PORT_IN": encSymbol({type: R.PORT, name: "PORT_IN"}),
        "Symbols/OFF_R": encSymbol({type: R.OFFPAGE, name: "OFF_R"}),
        "Symbols/TB_A4": encSymbol({type: R.TITLEBLOCK, name: "TB_A4"}),
        "Symbols/ERC_WARN": encSymbol({type: R.ERC, name: "ERC_WARN"}),
        "Symbols/BM_1": encSymbol({type: R.BOOKMARK, name: "BM_1"}),
        "Symbols/PS_1": encSymbol({type: R.PINSHAPE, name: "PS_1"})
      }
    );

    const {rows, sink} = makeSink();
    const res = readLib("SYNTH.OLB", synthOlb, sink);
    assertAllValid(res.library, "SYNTH.OLB");

    // Homogeneous 4-section package
    const quad = res.library.find(d => d.name === "QUAD_NAND");
    assert.ok(quad, "QUAD_NAND imported");
    assert.equal(quad.symbol.parts, 4, "4 homogeneous sections");
    assert.equal(quad.prefix, "U", "U? sanitized to U");
    assert.equal(quad.description, "Quad NAND");
    assert.equal(quad.footprintName, "SOIC14");
    assert.equal(quad.parameters.Maker, "ACME\u00e9");
    const shared14 = quad.symbol.pins.filter(p => p.number === "14");
    const shared7 = quad.symbol.pins.filter(p => p.number === "7");
    assert.equal(shared14.length, 1, "shared VCC pin 14 hoisted once");
    assert.equal(shared14[0].part, undefined, "shared VCC pin has no gate tag");
    assert.equal(shared7.length, 1, "shared GND pin 7 hoisted once");
    assert.equal(shared7[0].part, undefined, "shared GND pin has no gate tag");
    assert.equal(quad.symbol.pins.filter(p => p.part === 1).length, 3, "gate A has 3 signal pins");
    assert.equal(quad.symbol.pins.filter(p => p.part === 4).length, 3, "gate D has 3 signal pins");

    // Heterogeneous reverse-cell package
    const het = res.library.find(d => d.name === "HET_IC");
    assert.ok(het, "HET_IC imported");
    assert.equal(het.prefix, "U", "invalid numeric prefix falls back to U");
    assert.equal(het.symbol.parts, 2);
    assert.deepEqual(het.symbol.pins.filter(p => p.part === 1).map(p => p.name), ["IN"], "section 1 matched HET_A");
    assert.deepEqual(het.symbol.pins.filter(p => p.part === 2).map(p => p.name), ["OUT", "EN"], "section 2 matched HET_B");

    // Aliases
    const a1 = res.library.find(d => d.name === "74LS00");
    assert.ok(a1 && a1.id !== quad.id, "alias 74LS00 cloned with fresh id");
    assert.equal(a1.value, "74HC00", "alias keeps target's distinct value");
    assert.equal(a1.source.kind, "orcad-olb");
    assert.equal(a1.source.file, "SYNTH.OLB");
    assert.equal(a1.source.entry, "74LS00");
    assert.match(a1.source.sha256, /^[0-9a-f]{64}$/);
    const a2 = res.library.find(d => d.name === "EMPTY_COPY");
    assert.ok(a2, "alias EMPTY_COPY imported");
    assert.equal(a2.value, "EMPTY_COPY", "alias updates value when target value === target name");
    const orphan = rows.find(r => r.kind === "Part alias" && r.ref.object === "ORPHAN_ALIAS");
    assert.equal(orphan?.status, "dropped", "missing-target alias reported as dropped");
    assert.match(orphan?.reason || "", /NO_SUCH_PKG.*missing/);

    // 0xffff empty pin slot
    const emptySlot = res.library.find(d => d.name === "EMPTY_SLOT");
    assert.deepEqual(emptySlot.symbol.pins.map(p => [p.number, p.name]), [["1", "P1"], ["3", "P3"]], "0xffff empty slot ignored while preserving pin alignment");

    // PACK_SHORT
    const sp = res.library.find(d => d.name === "SHORT_PART");
    const gnd = sp.symbol.pins.find(p => p.number === "1"), gnd2 = sp.symbol.pins.find(p => p.number === "2");
    assert.ok(gnd && gnd2 && gnd2.hidden && gnd2.x === gnd.x && gnd2.y === gnd.y, "PACK_SHORT places ignored pin 2 at drawn pin 1");

    // Duplicate pin deduplication
    const dup = res.library.find(d => d.name === "DUP_PIN");
    assert.deepEqual(dup.symbol.pins.map(p => p.number), ["1", "1_2"], "duplicate pin renamed cleanly");
    assert.match(rows.find(r => r.kind === "Package" && r.ref.object === "DUP_PIN")?.reason || "", /Duplicate pin number 1 was renamed to 1_2/);

    // Non-power Symbols/* reported explicitly as notApplicable (zero silent drops)
    for (const [kind, obj] of [
      ["Port symbol", "PORT_IN"], ["Off-page connector", "OFF_R"], ["Title block", "TB_A4"],
      ["ERC marker", "ERC_WARN"], ["Bookmark symbol", "BM_1"], ["Pin shape", "PS_1"]
    ]) {
      const row = rows.find(r => r.kind === kind && r.ref.object === obj);
      assert.equal(row?.status, "notApplicable", kind + " " + obj + " reported as notApplicable");
      assert.ok(row?.reason, kind + " " + obj + " explains why");
    }

    // Corrupt sibling stream counted in lost without aborting valid packages; _pDboPackage_Copy_ skipped cleanly
    const brokenRow = rows.find(r => r.kind === "Record" && r.ref.object === "Packages/BROKEN_PKG");
    assert.equal(brokenRow?.status, "dropped", "corrupt sibling package stream reported as dropped record");
    assert.ok(!rows.some(r => String(r.ref.object || "").includes("_pDboPackage_Copy_")), "_pDboPackage_Copy_ skipped without errors");
    assert.ok(rows.some(r => r.kind === "Text" && r.status === "approximated"), "non-ASCII text in .OLB reported");

    // Error handling: password-protected, v2, truncated Library stream, corrupt CFB
    const enc1 = buildOlb(encLibraryStream({header: "FILE_FMT_SYENCRYPT             \0"}));
    const enc2 = buildOlb(encLibraryStream({header: "0123456789012345678901FILE_FMT_S"}));
    assert.throws(() => readLib("LOCKED.OLB", enc1), /protected by a password/);
    assert.throws(() => readLib("LOCKED.OLB", enc2), /protected by a password/);
    const v2 = buildOlb(encLibraryStream({major: 2, minor: 0}));
    assert.throws(() => readLib("OLD.OLB", v2), /old version of OrCAD Capture \(file format 2\.0\)/);
    const trunc = buildOlb(encLibraryStream({}).subarray(0, 60));
    assert.throws(() => readLib("TRUNC.OLB", trunc), /OrCAD library is damaged/);
    assert.throws(() => readLib("NOT.OLB", new Uint8Array([1, 2, 3, 4])), /not an OrCAD Capture library/);
    assert.throws(() => readLib("BADCFB.OLB", synthOlb.subarray(0, 512)), /OrCAD library is damaged/);

    // Review regressions (OLB-R1..R4)
    // 1. .OLB renamed to .dsn throws library-not-design error via read()
    assert.throws(() => readLib("RENAMED.dsn", fixture("power", "POWER.OLB")), /This is an OrCAD library \(\.olb\), not a design\./);

    // 2. Non-ASCII .OLB filename does not trigger false Text/approximated warning
    {
      const {rows: r2, sink: s2} = makeSink();
      const pwr = readLib("caf\u00e9_POWER.OLB", fixture("power", "POWER.OLB"), s2);
      assert.equal(pwr.library.length, 2);
      assert.ok(!r2.some(r => r.kind === "Text" && r.status === "approximated"), "non-ASCII .OLB filename does not trigger false Text warning");
    }

    // 3. Wrong record types in Packages/* and Symbols/* are counted in lost (never silently accepted)
    {
      const badPkg = Buffer.concat([u16(0), encSymbol({type: R.VIEW, name: "NOT_A_PKG"})]);
      const badCell = Buffer.concat([u16(1), encSymbol({type: R.VIEW, name: "NOT_A_CELL"}), u16(0), encPackage({name: "BAD_CELL_PKG"})]);
      const badView = Buffer.concat([u16(1), encPartCell({name: "V", views: ["V.Normal"]}), u16(1), encPackage({name: "NOT_A_VIEW"}), encPackage({name: "BAD_VIEW_PKG", devices: [{unit: "A", cell: "V", pins: []}]})]);
      const badSym = encPackage({name: "NOT_A_SYM"});
      const badOlb = buildOlb(encLibraryStream({strings: [""]}), {
        "Packages/WRONG_PKG": badPkg, "Packages/WRONG_CELL": badCell, "Packages/WRONG_VIEW": badView, "Symbols/WRONG_SYM": badSym
      });
      const {rows: rb, sink: sb} = makeSink();
      const resBad = readLibDirect("WRONG.OLB", badOlb, sb);
      assert.equal(resBad.library.length, 0, "misaligned record types do not emit bogus definitions");
      for (const p of ["Packages/WRONG_PKG", "Packages/WRONG_CELL", "Packages/WRONG_VIEW", "Symbols/WRONG_SYM"])
        assert.ok(rb.some(r => r.kind === "Record" && r.status === "dropped" && r.ref.object === p), p + " counted in lost");
    }

    // 4. Out-of-range i32 coordinate scrubbed by readLibrary() directly and passes validateDef()
    {
      const hugePkg = encPkgStream({
        cells: [{name: "HUGE_COORD", views: [{
          name: "HUGE_COORD.Normal",
          primitives: [encRect(0, 0, 40, 40), encRect(0, 0, 0x40000000, 40)],
          pins: [
            {name: "OK", start: [0, 10], hot: [-20, 10]},
            {name: "FAR", start: [0, 20], hot: [0x40000000, 20]}
          ]
        }]}],
        pkg: {name: "HUGE_COORD", prefix: "U", devices: [{unit: "A", cell: "HUGE_COORD", pins: [{number: "1"}, {number: "2"}]}]}
      });
      const resHuge = readLibDirect("HUGE.OLB", buildOlb(encLibraryStream({strings: [""]}), {"Packages/HUGE_COORD": hugePkg}));
      assertAllValid(resHuge.library, "HUGE.OLB");
      assert.deepEqual(resHuge.library[0].symbol.pins.map(p => p.number), ["1"], "out-of-range pin scrubbed");
      assert.ok(resHuge.notes.some(n => /invalid coordinates/.test(n)), "scrub note recorded");
    }

    // 5. Collisions across Packages/*, Aliases, and Symbols/* + approximated alias inheritance + dedupPins + cleanups
    {
      const s = ["", "PACK_SHORT", "(GND,GND2)", "Value", "10k_PROP", "   ", "BLANK_VAL"];
      const gndPkg = name => encPkgStream({
        cells: [{name: "G", views: [{name: "G.Normal", pins: [{name: "P", start: [0, 10], hot: [-20, 10]}]}]}],
        pkg: {name, prefix: "U", devices: [{unit: "A", cell: "G", pins: [{number: "1"}]}]}
      });
      // PACK_SHORT hidden pin before visible pin with same number "1" -> schDrawing.pins stays synchronized
      const shortDupPkg = encPkgStream({
        cells: [{name: "SD", views: [{
          name: "SD.Normal", pairs: [[1, 2], [3, 4], [5, 6]],
          pins: [
            {name: "GND2", start: [0, 20], hot: [-20, 20]},
            {name: "GND", start: [0, 10], hot: [-20, 10]}
          ]
        }]}],
        pkg: {name: "   ", prefix: "U", devices: [{unit: "A", cell: "SD", pins: [{number: "1", ignored: true}, {number: "1"}]}]}
      });
      // Multi-section .Normal + .Convert with duplicate pin "1" in Gate A and shared power pin "1_2"
      const multiNorm = {
        name: "M.Normal",
        pins: [
          {name: "A", start: [0, 10], hot: [-20, 10]},
          {name: "B", start: [0, 30], hot: [-20, 30]},
          {name: "VCC", start: [20, 0], hot: [20, 0], shape: GLOBAL, type: POWER}
        ]
      };
      const multiConv = {...multiNorm, name: "M.Convert"};
      const multiDupPkg = encPkgStream({
        cells: [{name: "M", views: [multiNorm, multiConv]}],
        pkg: {
          name: "MULTI_DUP", prefix: "U",
          devices: [
            {unit: "A", cell: "M", pins: [{number: "1"}, {number: "1"}, {number: "1_2"}]},
            {unit: "B", cell: "M", pins: [{number: "2"}, {number: "3"}, {number: "1_2"}]}
          ]
        }
      });
      // Heterogeneous package where section A has only .Normal and section B has only .Convert -> hasAlt must be false
      const splitAltPkg = encPkgStream({
        cells: [
          {name: "SA", views: [{name: "SA.Normal", pins: [{name: "A", start: [0, 10], hot: [-20, 10]}]}]},
          {name: "SB", views: [{name: "SB.Convert", pins: [{name: "B", start: [0, 10], hot: [-20, 10]}]}]}
        ],
        pkg: {name: "SPLIT_ALT", prefix: "U", devices: [{unit: "A", cell: "SA", pins: [{number: "1"}]}, {unit: "B", cell: "SB", pins: [{number: "2"}]}]}
      });
      const colOlb = buildOlb(
        encLibraryStream({
          strings: s,
          aliases: [
            ["MULTI_ALIAS", "MULTI_DUP"],
            ["GND", "SPLIT_ALT"] // collides with Packages/GND
          ]
        }),
        {
          "Packages/GND": gndPkg("GND"),
          "Packages/GND_DUP": gndPkg("gnd"),
          "Packages/SHORT_DUP": shortDupPkg,
          "Packages/MULTI_DUP": multiDupPkg,
          "Packages/SPLIT_ALT": splitAltPkg,
          "Symbols/GND": encSymbol({type: R.GLOBAL, name: "GND", pins: [{name: "GND", start: [0, 10], hot: [0, 0]}]})
        }
      );
      const {rows: rc, sink: sc} = makeSink();
      const resCol = readLibDirect("COLLIDE.OLB", colOlb, sc);
      assertAllValid(resCol.library, "COLLIDE.OLB");
      const entries = resCol.library.map(d => d.source.entry.toUpperCase());
      assert.equal(new Set(entries).size, entries.length, "all source.entry values are case-insensitively unique");
      const pwrGnd = resCol.library.find(d => d.category === "Power");
      assert.equal(pwrGnd.name, "GND (Power)", "colliding Symbols/GND disambiguated cleanly");
      assert.equal(pwrGnd.source.entry, "GND (Power)");
      assert.equal(pwrGnd.symbol.pins[0].connectTo, "GND", "disambiguated power symbol keeps original net name");

      // PACK_SHORT duplicate pin keeps schDrawing.pins synchronized + whitespace name/param/value cleanups
      const sd = resCol.library.find(d => d.name === "SHORT_DUP");
      assert.ok(sd, "whitespace-only pack.name falls back to streamName");
      assert.equal(sd.value, "10k_PROP", "inherits Value property when view.value is empty");
      assert.equal(Object.keys(sd.parameters).some(k => !k.trim()), false, "blank property keys skipped");
      const visPin = sd.symbol.pins.find(p => !p.hidden);
      assert.equal(visPin.number, "1_2", "visible pin renamed to 1_2");
      assert.deepEqual(sd.schDrawing.pins.map(t => t.number), ["1_2"], "schDrawing.pins stays synchronized with visible pin");

      // Multi-section duplicate avoids shared pin "1_2" and stays identical across .Normal and .Convert
      const md = resCol.library.find(d => d.name === "MULTI_DUP");
      const gateANorm = md.symbol.pins.filter(p => p.part === 1 && p.alt === false).map(p => p.number);
      const gateAConv = md.symbol.pins.filter(p => p.part === 1 && p.alt === true).map(p => p.number);
      assert.deepEqual(gateANorm, ["1", "1_3"], "gate-local duplicate skips shared power pin 1_2");
      assert.deepEqual(gateAConv, ["1", "1_3"], ".Convert matches .Normal duplicate numbering");

      // Alias inherits approximated status & reason; colliding alias adds to notes
      const aliasRow = rc.find(r => r.kind === "Part alias" && r.ref.object === "MULTI_ALIAS");
      assert.equal(aliasRow?.status, "approximated", "alias of approximated package inherits approximated status");
      assert.match(aliasRow?.reason || "", /Duplicate pin number 1 was renamed to 1_3/);
      assert.ok(resCol.notes.some(n => /Part aliases skipped.*GND/.test(n)), "colliding alias recorded in notes");

      // Split .Normal/.Convert across different sections does not set alternate
      const sa = resCol.library.find(d => d.name === "SPLIT_ALT");
      assert.equal(sa.symbol.alternate, undefined, "hasAlt requires same section to have both .Normal and .Convert");
    }

    // 6. Alias budget enforcement stops extreme alias amplification
    {
      const manyPins = Array.from({length: 500}, (_, i) => ({name: "P" + i, start: [0, i * 10], hot: [-20, i * 10]}));
      const manyRects = Array.from({length: 500}, (_, i) => encRect(0, i * 10, 40, i * 10 + 5));
      const bigPkg = encPkgStream({
        cells: [{name: "BIG", views: [{name: "BIG.Normal", primitives: manyRects, pins: manyPins}]}],
        pkg: {name: "BIG", prefix: "U", devices: [{unit: "A", cell: "BIG", pins: manyPins.map((_, i) => ({number: String(i + 1)}))}]}
      });
      const aliases = Array.from({length: 750}, (_, i) => ["BIG_A_" + i, "BIG"]);
      const bombOlb = buildOlb(encLibraryStream({strings: [""], aliases}), {"Packages/BIG": bigPkg});
      WaffleImportFormats.resetBudget();
      try {
        assert.throws(() => readLibDirect("BOMB.OLB", bombOlb), /more geometry than Waffle imports/);
      } finally {
        WaffleImportFormats.resetBudget();
      }
    }
  }
}

// ------------------------------------------------------------------ CIS VariantStore, Variants.lst, and ASSY_OPT=DNP
{
  const enc = new TextEncoder();
  const u8 = n => Buffer.from([n & 0xff]);
  const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16LE(n, 0); return b; };
  const i16 = n => { const b = Buffer.alloc(2); b.writeInt16LE(n, 0); return b; };
  const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0, 0); return b; };
  const i32 = n => { const b = Buffer.alloc(4); b.writeInt32LE(n, 0); return b; };
  const pstr = s => { const buf = Buffer.from(s, "latin1"); return Buffer.concat([u16(buf.length), buf, u8(0)]); };
  const lenPayload = s => { const buf = Buffer.from(s, "latin1"); return Buffer.concat([u32(buf.length), buf]); };
  const allPartsOf = m => m.documents.flatMap(d => d.items).filter(i => i.kind === "part");
  const partByRef = (m, ref) => allPartsOf(m).find(p => p.ref === ref);
  const withStreams = (baseBytes, extra) => {
    const c = CFB.read(Buffer.from(baseBytes), {type: "buffer"});
    for (const [p, data] of Object.entries(extra)) CFB.utils.cfb_add(c, "/" + p, data);
    return new Uint8Array(CFB.write(c, {type: "buffer"}));
  };
  const beeBytes = new Uint8Array(fixture("beesafe", "BEESAFE.DSN"));
  const clayBytes = new Uint8Array(fixture("clay", "CLAYR6.DSN"));

  // 1. occ.id exposed on occurrences() nodes (BEESAFE.DSN & CLAYR6.DSN)
  {
    const walkOccs = (node, out = []) => {
      for (const ch of node.children || []) { out.push(ch); walkOccs(ch, out); }
      return out;
    };
    const beeDesign = WaffleOrcadRecords.open(beeBytes);
    const beeOccs = walkOccs(beeDesign.occurrences());
    assert.ok(beeOccs.length >= 47, "BEESAFE.DSN exposes part occurrences");
    for (const o of beeOccs) {
      assert.equal(typeof o.id, "number", "every occurrence exposes numeric occ.id");
      assert.ok(Number.isInteger(o.id) && o.id >= 0, "occ.id is a non-negative integer");
    }
    const beeIds = new Set(beeOccs.map(o => o.id));
    for (const expectedId of [27, 57, 379]) assert.ok(beeIds.has(expectedId), "BEESAFE occurrences include occ.id " + expectedId);

    // CLAYR6.DSN empty CIS (0xFB BOMDataStream, 0-len GroupsDataStream, magic 900 VariantNames)
    const clayDesign = WaffleOrcadRecords.open(clayBytes);
    const clayOccs = walkOccs(clayDesign.occurrences());
    assert.ok(clayOccs.length > 0 && clayOccs.every(o => Number.isInteger(o.id) && o.id >= 0), "CLAYR6 occurrences expose integer occ.id");
    assert.ok(clayDesign.cis(), "CLAYR6 design.cis() parses empty 0xFB CIS streams cleanly");
    const clayImp = WaffleTranslators.import([{name: "CLAYR6.DSN", bytes: clayBytes}], {name: "CLAYR6"});
    assert.equal(clayImp.model.variants?.length || 0, 0, "CLAYR6 empty 0xFB CIS store produces no assembly variants");
  }

  // 2. Populated CIS/VariantStore/* (matching j401/j2032 binary layouts: Common + DNP + stale occId + independent UpdateStorageGroupDataStream & SchematicInfoStorage paths)
  {
    // On BEESAFE.DSN (page SARA-G3):
    //   occId 27  = R14 (partId 66526) -> Section 0 DNP
    //   occId 57  = U3  (partId 66770) -> Common (fitted)
    //   occId 379 = C4  (partId 81231) -> Section 1 covered ONLY by UpdateStorageGroupDataStream (with UNDEFINED sentinels)
    //   occId 45  = R5  (partId 66546) -> Section 1 covered ONLY by SchematicInfoStorage
    //   occId 999999                   -> stale deleted occId
    const cisDsn = withStreams(beeBytes, {
      "CIS/VariantStore/VariantNames": Buffer.concat([u32(900), u32(2), pstr("Base_BOM"), pstr("Lite_BOM"), pstr("Lite_BOM")]),
      "CIS/VariantStore/BOM/BOMDataStream": lenPayload("2\xf9Base_BOM\xf9Lite_BOM"),
      "CIS/VariantStore/BOM/Base_BOM/Base_BOM": lenPayload("1\xf9Common"),
      "CIS/VariantStore/BOM/Base_BOM/BOMAmbugity": lenPayload("0"),
      "CIS/VariantStore/BOM/Base_BOM/BOMPartData": lenPayload("2\xf927\xf957"),
      "CIS/VariantStore/BOM/Lite_BOM/Lite_BOM": lenPayload("2\xf9Common\xf9DNP_Opt"),
      "CIS/VariantStore/BOM/Lite_BOM/BOMAmbugity": u32(0),
      "CIS/VariantStore/BOM/Lite_BOM/BOMPartData": lenPayload("1\xf957"),
      "CIS/VariantStore/Groups/GroupsDataStream": lenPayload("Common\xb00\xb0\xb0DNP_Opt\xb00\xb0\xb0"),
      "CIS/VariantStore/Groups/Common/Common": lenPayload("0\xb0\xb057~0\xb0"),
      "CIS/VariantStore/Groups/DNP_Opt/DNP_Opt": lenPayload("1\xb027~0\xb0999999~0\xb0\xb0379~0\xb045~0\xb0"),
      "CIS/VariantStore/Groups/DNP_Opt/UpdateStorageGroupDataStream": lenPayload("379\xb0Value^Tolerance^MPN^Description\xc01uF^5%^UNDEFINED^UNDEFINED~"),
      "CIS/CISSchematicStore/CISSchematicStream": Buffer.concat([u32(1), pstr("RaspberryPi_Hat")]),
      "Views/RaspberryPi_Hat/CISSchematic/VariantOCCStorage/VariantOCCStream": Buffer.concat([u32(0), u32(0)]),
      "Views/RaspberryPi_Hat/CISSchematic/SchematicInfoStorage/SchematicInfoStream": Buffer.concat([u32(1), pstr("SARA-G3")]),
      "Views/RaspberryPi_Hat/CISSchematic/SchematicInfoStorage/SARA-G3": Buffer.concat([
        u32(1), u32(66546), u32(1), pstr("DNP_Opt"), u32(1), pstr("2"),
        u32(1), u32(3), pstr("Value"), pstr("Manufacturer"), pstr("Note"), u32(3), pstr("4.7k"), pstr("Vishay"), pstr("UNDEFINED"), u32(1)
      ])
    });

    const imp = WaffleTranslators.import([{name: "BEESAFE_CIS.DSN", bytes: cisDsn}], {name: "BEESAFE_CIS"});
    const m = imp.model;
    assert.ok(Array.isArray(m.variants) && m.variants.length === 2, "populated CIS BOM variants imported into model.variants");
    const baseVar = m.variants.find(v => v.name === "Base_BOM");
    const liteVar = m.variants.find(v => v.name === "Lite_BOM");
    assert.ok(baseVar && liteVar, "both Base_BOM and Lite_BOM exist");

    const r14 = partByRef(m, "R14"), u3 = partByRef(m, "U3"), c4 = partByRef(m, "C4"), r5 = partByRef(m, "R5");
    assert.ok(r14?.link && u3?.link && c4?.link && r5?.link, "target parts exist with links");
    assert.deepEqual(baseVar.parts, {}, "Base_BOM has no part overrides");
    assert.deepEqual(liteVar.parts[r14.link], {fitted: false}, "Section 0 live occId 27 (R14) is fitted=false in Lite_BOM");
    assert.equal(liteVar.parts[u3.link], undefined, "Common part U3 has no override in Lite_BOM");
    assert.deepEqual(liteVar.parts[c4.link], {alternate: {value: "1uF", params: {Tolerance: "5%"}}}, "UpdateStorageGroupDataStream-only Section 1 part C4 keeps exact alternate without UNDEFINED");
    assert.deepEqual(liteVar.parts[r5.link], {alternate: {value: "4.7k", params: {Manufacturer: "Vishay"}}}, "SchematicInfoStorage-only Section 1 part R5 keeps exact alternate without UNDEFINED");
    assert.ok(!JSON.stringify(liteVar).includes("UNDEFINED"), "UNDEFINED sentinels do not leak into imported variant");
    assert.ok((m.importNotes || []).some(n => /Lite_BOM.*1 occurrence not found in the schematic/.test(n)), "stale occId 999999 note recorded in importNotes");

    // Verify through WaffleVariants.apply()
    const appliedLite = WaffleVariants.apply(m, "Lite_BOM");
    assert.equal(partByRef(appliedLite, "R14").dnp, true, "WaffleVariants.apply marks R14 dnp=true in Lite_BOM");
    assert.notEqual(partByRef(appliedLite, "U3").dnp, true, "WaffleVariants.apply keeps U3 fitted in Lite_BOM");
    const appliedC4 = partByRef(appliedLite, "C4");
    assert.notEqual(appliedC4.dnp, true, "UpdateStorageGroupDataStream Section 1 part C4 remains fitted in Lite_BOM");
    assert.equal(appliedC4.value, "1uF", "Section 1 alternate VALUE applied to C4");
    assert.equal(appliedC4.parameters?.Tolerance, "5%", "Section 1 alternate Tolerance parameter applied to C4");
    assert.equal(appliedC4.parameters?.MPN, undefined, "UNDEFINED sentinel MPN not applied to C4");
    assert.equal(appliedC4.parameters?.Description, undefined, "UNDEFINED sentinel Description not applied to C4");
    const appliedR5 = partByRef(appliedLite, "R5");
    assert.notEqual(appliedR5.dnp, true, "SchematicInfoStorage Section 1 part R5 remains fitted in Lite_BOM");
    assert.equal(appliedR5.value, "4.7k", "SchematicInfoStorage alternate VALUE applied to R5");
    assert.equal(appliedR5.parameters?.Manufacturer, "Vishay", "SchematicInfoStorage alternate Manufacturer applied to R5");
    assert.equal(appliedR5.parameters?.Note, undefined, "UNDEFINED sentinel Note not applied to R5");
    const appliedBase = WaffleVariants.apply(m, "Base_BOM");
    assert.notEqual(partByRef(appliedBase, "R14").dnp, true, "WaffleVariants.apply keeps R14 fitted in Base_BOM");
  }

  // 3. Hierarchical repeated-block .DSN with per-occurrence occ.id CIS variant override (link@instId)
  {
    const frameN = (type, n, body, pairs = []) => {
      const preamble = Buffer.concat([u8(type), i16(pairs.length), ...pairs.flatMap(([k, v]) => [u32(k), u32(v)]), u32(0x395ce4ff), u32(0)]);
      const prefixes = [];
      for (let i = 0; i < n; i++) {
        const len = i === n - 1 ? preamble.length : (n - 1 - i) * 9 + preamble.length + body.length;
        prefixes.push(u8(type), u32(len), u32(0));
      }
      return Buffer.concat([...prefixes, preamble, body]);
    };
    const bare1 = (type, body) => Buffer.concat([u8(type), u32(body.length), u32(0), body]);
    const pageSettingsBuf = () => {
      const b = Buffer.alloc(156);
      b.writeUInt32LE(10000, 0x18); b.writeUInt32LE(8000, 0x1c); b.writeUInt32LE(100, 0x20);
      b.writeUInt32LE(48, 0x34); b.writeUInt32LE(1, 0x5c);
      b.writeUInt32LE(1, 0x80); b.writeUInt32LE(1, 0x84); b.writeUInt32LE(1, 0x90); b.writeUInt32LE(1, 0x94);
      return b;
    };
    const encPinDef = (nm, start, hot) => frameN(26, 2, Buffer.concat([pstr(nm), i32(start[0]), i32(start[1]), i32(hot[0]), i32(hot[1]), u16(0x20), u16(0), u32(4), u32(0), u16(0)]));
    const encViewSym = (nm, box, pins, prefix = "R", value = "") => frameN(24, 5, Buffer.concat([
      pstr(nm), pstr(""), u32(48), u16(0),
      i16(box[0]), i16(box[1]), i16(box[2]), i16(box[3]),
      u16(pins.length), ...pins, u16(0),
      pstr(""), pstr(""), pstr(prefix), pstr(value), u16(1)
    ]));
    const encPlacedBase = (type, n, {name: nm = 0, lib = 0, sym = "", id, box, at, symKind}, tail) => frameN(type, n, Buffer.concat([
      u32(nm), u32(lib), pstr(sym), u32(id),
      i16(box[1]), i16(box[0]), i16(box[3]), i16(box[2]),
      i16(at[0]), i16(at[1]), u16(48), u8(type), u8(0),
      u16(0), u8(symKind), tail
    ]));
    const encPage = (nm, parts) => {
      const lists = Array.from({length: 14}, (_, i) => i === 5 ? Buffer.concat([u16(parts.length), ...parts]) : u16(0));
      return frameN(10, 2, Buffer.concat([pstr(nm), pstr("A4"), pageSettingsBuf(), ...lists]));
    };
    const encFolder = (nm, pages) => Buffer.concat([frameN(9, 1, Buffer.alloc(0)), pstr(nm), u32(300), u16(pages.length), ...pages.map(pstr), u16(0), u16(0), u32(0)]);
    const encOccNode = ({id, obj, contents = "", ref = "", desig = 0, children = []}) => Buffer.concat([
      frameN(67, 1, Buffer.alloc(0)), u32(id), u32(obj),
      bare1(67, Buffer.concat([pstr(contents), pstr(ref), u32(desig), u16(0), u16(0), u16(0), u32(0)])),
      u16(children.length), ...children
    ]);
    const strings = ["", "RES", "1k", "CH", "R1", "R2", "BLK1", "BLK2"];
    const head = Buffer.alloc(32); head.write("OrCAD Windows Design            ", 0, "latin1");
    const font = Buffer.alloc(60); font.writeInt32LE(-9, 0); font.write("Arial\0", 28, "latin1");
    const libStream = Buffer.concat([
      head, u16(3), u16(2), u32(1700000000), u32(1700000000), u32(0),
      u16(2), font, u16(0), u32(0), u32(0),
      ...Array.from({length: 8}, () => pstr("")),
      pageSettingsBuf(), u32(strings.length), ...strings.map(pstr),
      u16(0), u32(0), u32(200), pstr("TOP")
    ]);
    const resView = encViewSym("RES.Normal", [0, 0, 40, 20], [encPinDef("1", [40, 10], [60, 10]), encPinDef("2", [40, 20], [60, 20])], "R", "1k");
    const resCell = frameN(6, 3, Buffer.concat([pstr("RES"), pstr(""), u16(1), pstr("RES.Normal")]));
    const resDev = frameN(32, 2, Buffer.concat([pstr("A"), pstr("RES"), u16(2), pstr("1"), u8(0x7f), pstr("2"), u8(0x7f)]));
    const resPkg = frameN(31, 3, Buffer.concat([pstr("RES"), pstr(""), pstr("R"), pstr(""), pstr("R0603"), u16(1), resDev]));
    const cacheStream = Buffer.concat([
      u16(0), u16(0),
      u16(1), pstr("RES.Normal"), u16(1), pstr(""), u32(1), u32(1), u16(24), resView,
      u16(1), pstr("RES"), u16(1), pstr(""), u32(2), u32(2), u16(6), resCell,
      u16(1), pstr("RES"), u16(1), pstr(""), u32(3), u32(3), u16(31), resPkg
    ]);
    const encBlock = (id, ref, at) => encPlacedBase(12, 3, {id, box: [at[0], at[1], at[0] + 60, at[1] + 40], at, symKind: 24}, Buffer.concat([
      encViewSym("", [0, 0, 60, 40], [], "", ""),
      pstr(ref), u32(3), u32(0), u32(3), u16(0), u16(0)
    ]));
    const encPlacedPin = (ord, at) => frameN(16, 2, Buffer.concat([i16(ord), i16(at[0]), i16(at[1]), u32(0), u32(0), u16(0)]));
    const encPart = (id, ref, at) => encPlacedBase(13, 4, {name: 1, sym: "RES.Normal", id, box: [at[0], at[1], at[0] + 40, at[1] + 20], at, symKind: 24}, Buffer.concat([
      pstr(ref), u32(2), u32(0), u32(0), u16(0),
      u16(2), encPlacedPin(1, [at[0] + 60, at[1] + 10]), encPlacedPin(2, [at[0] + 60, at[1] + 20]),
      pstr("RES"), u16(0)
    ]));
    const hierStream = Buffer.concat([
      bare1(66, Buffer.concat([pstr("TOP"), u32(0), u16(0), u8(0), u16(0), u16(0), u16(0), u32(0)])),
      u16(2),
      encOccNode({id: 50, obj: 100, contents: "CH", ref: "BLK1", desig: 6, children: [encOccNode({id: 101, obj: 10, ref: "R?", desig: 4})]}),
      encOccNode({id: 51, obj: 200, contents: "CH", ref: "BLK2", desig: 7, children: [encOccNode({id: 102, obj: 10, ref: "R?", desig: 5})]})
    ]);
    const c = CFB.utils.cfb_new();
    for (const [p, data] of Object.entries({
      "Library": libStream, "Cache": cacheStream,
      "Views/TOP/Schematic": encFolder("TOP", ["P1"]),
      "Views/TOP/Pages/P1": encPage("P1", [encBlock(100, "BLK1", [100, 100]), encBlock(200, "BLK2", [100, 200])]),
      "Views/CH/Schematic": encFolder("CH", ["C1"]),
      "Views/CH/Pages/C1": encPage("C1", [encPart(10, "R?", [100, 100])]),
      "Views/TOP/Hierarchy/Hierarchy": hierStream,
      "CIS/VariantStore/VariantNames": Buffer.concat([u32(900), u32(1), pstr("Ch1Only"), pstr("Ch1Only")]),
      "CIS/VariantStore/BOM/BOMDataStream": lenPayload("1\xf9Ch1Only"),
      "CIS/VariantStore/BOM/Ch1Only/Ch1Only": lenPayload("1\xf9DropCh2"),
      "CIS/VariantStore/Groups/GroupsDataStream": lenPayload("DropCh2\xb00\xb0\xb0"),
      "CIS/VariantStore/Groups/DropCh2/DropCh2": lenPayload("0\xb0102~0\xb0")
    })) CFB.utils.cfb_add(c, "/" + p, data);
    const repeatDsn = new Uint8Array(CFB.write(c, {type: "buffer"}));

    const repImp = WaffleTranslators.import([{name: "REPEAT_CIS.DSN", bytes: repeatDsn}], {name: "REPEAT_CIS"});
    const rPart = allPartsOf(repImp.model)[0];
    assert.ok(rPart?.link && rPart.instanceRefs, "repeated-block part has link and instanceRefs");
    const inst1 = Object.entries(rPart.instanceRefs).find(([, r]) => r === "R1")?.[0];
    const inst2 = Object.entries(rPart.instanceRefs).find(([, r]) => r === "R2")?.[0];
    assert.ok(inst1 && inst2 && inst1 !== inst2, "distinct hierarchy instances for R1 and R2");
    const chVar = repImp.model.variants?.find(v => v.name === "Ch1Only");
    assert.ok(chVar, "Ch1Only variant imported from repeated-block CIS store");
    assert.equal(chVar.parts[rPart.link + "@" + inst2]?.fitted, false, "occ.id 102 (R2) maps to link@inst2 with fitted=false");
    assert.equal(chVar.parts[rPart.link + "@" + inst1], undefined, "occ.id 101 (R1) remains unfettered/fitted");
    assert.equal(chVar.parts[rPart.link], undefined, "per-occurrence override does not mark base link DNP");
  }

  // 4. Companion Variants.lst opened with .DSN (CRLF, tab indent, ="\r\n\t\t  wrap quirk, standalone ) line, (base ...),
  //    alternate VALUE + PART_NUMBER + TOLERANCE, dropped PCB Footprint warning, and standalone Variants.lst warning)
  {
    const variantsLstText = [
      "(",
      "\t(\"Base_Build\"",
      "\t\t(base",
      "\t\t\tR14 U3 C4",
      "\t\t\tR2 R5",
      "\t\t)",
      "\t)",
      "\t(\"Alt_Build\"",
      "\t\t(base",
      "\t\t\tR14 U3 C4",
      "\t\t)",
      "\t\t(R2 VALUE=\"4.7k\" PART_NUMBER=\"",
      "\t\t RC0402FR-074K7L\"",
      "\t\t TOLERANCE=\"1%\" \"PCB Footprint\"=\"R0603\"",
      "\t\t)",
      "\t)",
      ")",
      ""
    ].join("\r\n");
    const lstBytes = enc.encode(variantsLstText);

    const imp = WaffleTranslators.import([
      {name: "BEESAFE.DSN", bytes: beeBytes},
      {name: "Variants.lst", bytes: lstBytes}
    ], {name: "BEESAFE_LST"});
    const m = imp.model;
    const baseBuild = m.variants?.find(v => v.name === "Base_Build");
    const altBuild = m.variants?.find(v => v.name === "Alt_Build");
    assert.ok(baseBuild && altBuild, "Variants.lst variants imported alongside .DSN");

    const r14 = partByRef(m, "R14"), r5 = partByRef(m, "R5"), r2 = partByRef(m, "R2");
    assert.equal(altBuild.parts[r5.link]?.fitted, false, "part omitted from (base ...) is fitted=false");
    assert.notEqual(altBuild.parts[r14.link]?.fitted, false, "part listed in (base ...) stays fitted");
    assert.equal(altBuild.parts[r2.link]?.alternate?.value, "4.7k", "alternate VALUE imported");
    assert.equal(altBuild.parts[r2.link]?.alternate?.params?.PART_NUMBER, "RC0402FR-074K7L", "wrapped =\"\\r\\n\\t\\t  PART_NUMBER unwrapped cleanly");
    assert.equal(altBuild.parts[r2.link]?.alternate?.params?.TOLERANCE, "1%", "alternate TOLERANCE imported");
    assert.equal(altBuild.parts[r2.link]?.alternate?.params?.["PCB Footprint"], undefined, "PCB Footprint change is not stored in variant params");

    const appliedAlt = WaffleVariants.apply(m, "Alt_Build");
    assert.equal(partByRef(appliedAlt, "R5").dnp, true, "WaffleVariants.apply marks R5 DNP in Alt_Build");
    assert.notEqual(partByRef(appliedAlt, "R14").dnp, true, "WaffleVariants.apply keeps R14 fitted in Alt_Build");
    assert.equal(partByRef(appliedAlt, "R2").value, "4.7k", "WaffleVariants.apply updates R2 value");
    assert.equal(partByRef(appliedAlt, "R2").parameters?.PART_NUMBER, "RC0402FR-074K7L", "WaffleVariants.apply updates R2 PART_NUMBER");
    assert.equal(partByRef(appliedAlt, "R2").parameters?.TOLERANCE, "1%", "WaffleVariants.apply updates R2 TOLERANCE");

    const fpWarnInReport = imp.report.kinds.some(k => (k.approximated || 0) > 0 && k.references?.some(r => /PCB Footprint|footprint/i.test(r.reason || "")));
    const fpWarnInNotes = [...(m.importNotes || []), ...(imp.report.notes || [])].some(n => /PCB Footprint|footprint/i.test(n));
    assert.ok(fpWarnInReport, "dropped PCB Footprint recorded as approximated fidelity warning");
    assert.ok(fpWarnInNotes, "dropped PCB Footprint recorded in import notes");

    // Standalone Variants.lst without .DSN: direct read returns empty + warning + dropped row; translator import throws.
    const standaloneRows = [];
    const standaloneRes = WaffleOrcadImport.read("Variants.lst", lstBytes, {
      fidelity: {add(kind, status, ref, reason) { standaloneRows.push({kind, status, ref, reason}); }}
    });
    assert.deepEqual([standaloneRes.documents.length, standaloneRes.library.length], [0, 0], "standalone Variants.lst produces no documents or library");
    assert.match(standaloneRes.notes.join(" "), /Open Variants\.lst together with its OrCAD \.DSN schematic/i);
    assert.ok(standaloneRows.some(r => r.status === "dropped"), "standalone Variants.lst records dropped fidelity row");
    assert.throws(
      () => WaffleTranslators.import([{name: "Variants.lst", bytes: lstBytes}]),
      /Open Variants\.lst together with its OrCAD \.DSN schematic/i,
      "standalone Variants.lst through WaffleTranslators.import throws guidance"
    );
  }

  // 5. CutiePi_V2.3-20210409.DSN: 39 ASSY_OPT=DNP parts recognized by Waffle.partParameters.doNotPopulate, 10K_NC stays fitted
  {
    const cutieDefs = new Map(model.library.map(d => [d.id, d]));
    const cutieParts = allPartsOf(model);
    const assyDnp = cutieParts.filter(p => p.parameters?.ASSY_OPT === "DNP");
    assert.equal(assyDnp.length, 39, "CutiePi has 39 ASSY_OPT=DNP parts");
    const cutieProj = Object.assign(Waffle.project("CutiePi", []), {documents: model.documents, library: model.library});
    const fits = WaffleVariants.includer(cutieProj, null, cutieDefs);
    for (const p of assyDnp) {
      assert.equal(Waffle.partParameters.doNotPopulate(p, p.value, null, cutieDefs.get(p.def)), true, p.ref + " ASSY_OPT=DNP recognized by doNotPopulate");
      assert.equal(fits(p), false, p.ref + " ASSY_OPT=DNP excluded by WaffleVariants.includer");
    }
    const nc10k = cutieParts.filter(p => p.value === "10K_NC" && p.parameters?.ASSY_OPT !== "DNP");
    assert.ok(nc10k.length > 0, "CutiePi has 10K_NC parts without ASSY_OPT=DNP");
    for (const p of nc10k) {
      assert.equal(Waffle.partParameters.doNotPopulate(p, p.value, null, cutieDefs.get(p.def)), false, p.ref + " 10K_NC stays fitted in doNotPopulate");
      assert.equal(fits(p), true, p.ref + " 10K_NC stays fitted in WaffleVariants.includer");
    }
  }

  // 6. Corrupt/truncated CIS streams (isolated, schematic still imports) and malformed Variants.lst error handling
  {
    const cleanImp = WaffleTranslators.import([{name: "BEESAFE.DSN", bytes: beeBytes}], {name: "CLEAN"});
    const cleanCount = allPartsOf(cleanImp.model).length;
    const droppedCisCount = report => WaffleTranslatorRegistry
      .referencePage(report, {kind: "Record", status: "dropped"}).items
      .filter(r => r.source?.object === "CIS")
      .reduce((sum, r) => sum + (r.count || 0), 0);
    assert.equal(droppedCisCount(cleanImp.report), 0, "clean BEESAFE.DSN has 0 dropped CIS records");

    const corruptCisDsn = withStreams(beeBytes, {
      "CIS/VariantStore/VariantNames": Buffer.from([1, 2]),
      "CIS/VariantStore/BOM/BOMDataStream": Buffer.from([0xff, 0xff, 0xff, 0x7f]),
      "CIS/VariantStore/Groups/GroupsDataStream": lenPayload("Bad\xb00\xb0\xb0"),
      "CIS/VariantStore/Groups/Bad/Bad": Buffer.from([10, 0, 0, 0, 65]),
      "CIS/CISSchematicStore/CISSchematicStream": Buffer.concat([u32(1), pstr("RaspberryPi_Hat")]),
      "Views/RaspberryPi_Hat/CISSchematic/SchematicInfoStorage/SchematicInfoStream": Buffer.concat([u32(1), pstr("SARA-G3")]),
      "Views/RaspberryPi_Hat/CISSchematic/SchematicInfoStorage/SARA-G3": Buffer.from([5, 0, 0, 0])
    });
    const corruptImp = WaffleTranslators.import([{name: "BEESAFE_CORRUPT_CIS.DSN", bytes: corruptCisDsn}], {name: "BEESAFE_CORRUPT_CIS"});
    assert.equal(allPartsOf(corruptImp.model).length, cleanCount, "corrupt CIS streams are isolated and schematic still imports all parts");
    assert.equal(corruptImp.model.variants?.length || 0, 0, "corrupt CIS streams produce 0 variants");
    assert.equal(droppedCisCount(corruptImp.report), 4, "all 4 corrupt CIS leaf streams report dropped Record object CIS with count 4");
    const corruptNotes = corruptImp.model.importNotes || [];
    assert.ok(corruptNotes.some(n => /Unreadable CIS variant records left out/.test(n)), "corrupt CIS streams report CIS-specific note");
    assert.ok(!corruptNotes.some(n => /Unreadable symbols left out/.test(n)), "corrupt CIS streams are not misreported as Symbols");

    assert.throws(
      () => WaffleOrcadCis.parseVariantsLst("Broken.lst", "(\r\n\t(\"Broken\"\r\n\t\t(base R14\r\n"),
      /This Variants\.lst file is malformed:/,
      "unbalanced parens in Variants.lst throws malformed error"
    );
    assert.throws(
      () => WaffleOrcadCis.parseVariantsLst("Broken.lst", "(\r\n\t(\"Broken\"\r\n\t\t(base R14)\r\n\t\t(R2 VALUE=\"10k)\r\n\t)\r\n)"),
      /This Variants\.lst file is malformed:/,
      "unclosed quote in Variants.lst throws malformed error"
    );
    assert.throws(
      () => WaffleOrcadImport.read("other.lst", Buffer.from("plain text not a variant list\r\n")),
      /This is not an OrCAD Capture variant list \(\.lst\)\./,
      "non-variant .lst throws not-a-Variants.lst error"
    );
  }

  // 7. CutiePi + Variants.lst ("FullBuild" (base <all refs>)) overrides all 39 ASSY_OPT=DNP parts to fitted
  {
    const allCutieRefs = [...new Set(allPartsOf(model).map(p => p.ref).filter(Boolean))];
    const fullLst = enc.encode('(\r\n\t("FullBuild"\r\n\t\t(base ' + allCutieRefs.join(" ") + ')\r\n\t)\r\n)\r\n');
    const fullImp = WaffleTranslators.import([
      {name: "CutiePi_V2.3-20210409.DSN", bytes: source},
      {name: "Variants.lst", bytes: fullLst}
    ], {name: "CutiePi_Full"});
    const fullProj = fullImp.model;
    assert.equal(Object.values(WaffleVariants.resolve(fullProj, null)).filter(r => !r.fitted).length, 39, "base CutiePi has 39 DNP parts in WaffleVariants.resolve");
    assert.equal(Object.values(WaffleVariants.resolve(fullProj, "FullBuild")).filter(r => !r.fitted).length, 0, "FullBuild overrides all 39 ASSY_OPT=DNP parts to fitted in WaffleVariants.resolve");
    assert.equal(WaffleBOM.collect(fullProj, {variant: null}).dnp.length, 39, "base CutiePi BOM reports 39 DNP parts");
    assert.equal(WaffleBOM.collect(fullProj, {variant: "FullBuild"}).dnp.length, 0, "FullBuild BOM reports 0 DNP parts");
  }

  // 8. Companion Variants.lst: VALUE + COMMENT preservation, and [.lst, .DSN] ordering (project name & fidelity attribution)
  {
    const commentLst = enc.encode('(\r\n\t("LowNoise"\r\n\t\t(base R14 U3 C4)\r\n\t\t(R2 VALUE="4.7k" COMMENT="Low noise")\r\n\t)\r\n)\r\n');
    const lstFirstImp = WaffleTranslators.import([
      {name: "Variants.lst", bytes: commentLst},
      {name: "BEESAFE.DSN", bytes: beeBytes}
    ]);
    assert.equal(lstFirstImp.model.name, "BEESAFE", "[Variants.lst, BEESAFE.DSN] names the project BEESAFE, not Variants");
    const lnVar = lstFirstImp.model.variants?.find(v => v.name === "LowNoise");
    assert.ok(lnVar, "LowNoise variant imported when Variants.lst precedes .DSN");
    const r2 = partByRef(lstFirstImp.model, "R2");
    assert.ok(r2?.link, "R2 exists with link");
    assert.equal(lnVar.parts[r2.link]?.alternate?.value, "4.7k", "COMMENT does not clobber VALUE in Variants.lst alternate");
    assert.equal(lnVar.parts[r2.link]?.alternate?.params?.COMMENT, "Low noise", "COMMENT is preserved in alternate.params");
    const appliedLn = WaffleVariants.apply(lstFirstImp.model, "LowNoise");
    assert.equal(partByRef(appliedLn, "R2").value, "4.7k", "applied R2 keeps VALUE 4.7k");
    assert.equal(partByRef(appliedLn, "R2").parameters?.COMMENT, "Low noise", "applied R2 keeps COMMENT Low noise");
    const avRefs = WaffleTranslatorRegistry.referencePage(lstFirstImp.report, {kind: "Assembly variant"}).items;
    assert.ok(avRefs.length >= 1, "Assembly variant fidelity rows emitted");
    assert.ok(avRefs.every(r => r.source?.file === "Variants.lst"), "Assembly variant fidelity rows are attributed to Variants.lst");
  }

  // 9. Direct WaffleOrcadCis.fromDesign checks and isVariantsLst vs WaffleTranslatorRegistry.detect parity
  {
    const runCis = (cisData, occIdToRef, allRefs) => {
      const rows = [], notes = WaffleImportFormats.notebook();
      const fidelity = {add(kind, status, ref, reason) { rows.push({kind, status, ref, reason}); }};
      const variants = WaffleOrcadCis.fromDesign({cis: () => cisData}, occIdToRef, allRefs, {fidelity, file: "TEST.DSN", notes});
      return {variants, rows, notes: notes.list()};
    };

    // Missing group warning
    {
      const res = runCis(
        {boms: [{name: "V_Miss", groups: ["MissingGrp"]}], groups: new Map(), pageInfos: new Map()},
        new Map([[1, {ref: "R1", partId: 10}]]), ["R1"]
      );
      assert.equal(res.variants.length, 1);
      assert.ok(res.rows.some(r => r.kind === "Assembly variant" && r.status === "approximated" && /MissingGrp/.test(r.reason || "")), "missing group adds approximated fidelity row");
      assert.ok(res.notes.some(n => /MissingGrp/.test(n)), "missing group adds note");
    }

    // Subgroup warning
    {
      const res = runCis(
        {
          boms: [{name: "V_Sub", groups: ["ParentGrp"]}],
          groups: new Map([["ParentGrp", {name: "ParentGrp", subgroups: ["ChildSub"], notPresent: [], present: [], updates: []}]]),
          pageInfos: new Map()
        },
        new Map([[1, {ref: "R1", partId: 10}]]), ["R1"]
      );
      assert.equal(res.variants.length, 1);
      assert.ok(res.rows.some(r => r.kind === "Assembly variant" && r.status === "approximated" && /ChildSub|subgroup/i.test(r.reason || "")), "subgroup adds approximated fidelity row");
      assert.ok(res.notes.some(n => /ChildSub|subgroup/i.test(n)), "subgroup adds note");
    }

    // Multi-group conflict warning (two groups in one BOM both target R1)
    {
      const g1 = {name: "GrpDnp", subgroups: [], notPresent: [{occId: 1, subIndex: 0}], present: [], updates: []};
      const g2 = {name: "GrpAlt", subgroups: [], notPresent: [], present: [{occId: 1, subIndex: 0}],
        updates: [{occId: 1, props: new Map([["Value", "4.7k"]])}]};
      const res = runCis(
        {boms: [{name: "V_Conflict", groups: ["GrpDnp", "GrpAlt"]}], groups: new Map([["GrpDnp", g1], ["GrpAlt", g2]]), pageInfos: new Map()},
        new Map([[1, {ref: "R1", partId: 10}]]), ["R1"]
      );
      assert.equal(res.variants.length, 1);
      assert.ok(res.rows.some(r => r.kind === "Assembly variant" && r.status === "approximated" && /R1/.test(r.reason || "")), "multi-group conflict adds approximated fidelity row naming R1");
      assert.ok(res.notes.some(n => /R1/.test(n)), "multi-group conflict adds note naming R1");
    }

    // Split multi-section IC DNP keeps the IC fitted with warning while single-section R1 still becomes DNP
    {
      const grp = {name: "SplitOpt", subgroups: [], notPresent: [{occId: 10, subIndex: 0}, {occId: 20, subIndex: 0}], present: [], updates: []};
      const common = {name: "Common", subgroups: [], notPresent: [], present: [{occId: 11, subIndex: 0}], updates: []};
      const res = runCis(
        {boms: [{name: "V_Split", groups: ["Common", "SplitOpt"]}], groups: new Map([["Common", common], ["SplitOpt", grp]]), pageInfos: new Map()},
        new Map([[10, {ref: "U1", partId: 100}], [11, {ref: "U1", partId: 101}], [20, {ref: "R1", partId: 200}]]),
        ["U1", "R1"]
      );
      assert.equal(res.variants.length, 1);
      assert.ok(!res.variants[0].variations.some(v => v.designator === "U1" && v.kind === 1), "split multi-section IC U1 stays fitted (not marked DNP)");
      assert.ok(res.variants[0].variations.some(v => v.designator === "R1" && v.kind === 1), "single-section R1 in same group still marked DNP");
      assert.ok(res.rows.some(r => r.kind === "Assembly variant" && r.status === "approximated" && /U1/.test(r.reason || "")), "split multi-section IC DNP adds approximated fidelity warning naming U1");
      assert.ok(res.notes.some(n => /U1/.test(n)), "split multi-section IC DNP adds note naming U1");
    }

    // isVariantsLst vs WaffleTranslatorRegistry.detect parity across alternate-only, all-DNP, whitespace, control-byte, and non-variant .lst inputs
    const parityCases = [
      ["standard (base ...)", '(\r\n\t("Prod"\r\n\t\t(base R1 R2)\r\n\t)\r\n)', true],
      ["alternate-only", '(("AltOnly" (R1 VALUE="10k")))', true],
      ["all-DNP empty clause", '(("AllDnp"))', true],
      ["all-DNP empty base", '(("AllDnp" (base)))', true],
      ["whitespace & BOM", '\uFEFF  \r\n\t(  ( "Spaced" ( base R1 ) ) )', true],
      ["NUL control byte", '(("V"\0 (base R1)))', false],
      ["SOH control byte", '(("V"\x01 (base R1)))', false],
      ["base-1 without alternate", '(("V" (base-1 R1)))', false],
      ["base-1 valid alternate", '(("V" (base-1 VALUE="10k")))', true],
      ["plain text listing", "0000: MOV A, B\n", false],
      ["empty", "", false]
    ];
    for (const [label, text, expected] of parityCases) {
      const raw = enc.encode(text);
      const cisOk = WaffleOrcadCis.isVariantsLst(raw);
      const regOk = WaffleTranslatorRegistry.detect("Variants.lst", raw)?.id === "orcad";
      assert.equal(cisOk, expected, "isVariantsLst: " + label);
      assert.equal(regOk, expected, "WaffleTranslatorRegistry.detect: " + label);
      assert.equal(cisOk, regOk, "isVariantsLst matches WaffleTranslatorRegistry.detect: " + label);
    }
  }
}
console.log("OrCAD import: nets match Capture's own netlist");
