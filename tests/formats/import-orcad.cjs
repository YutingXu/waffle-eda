"use strict";
// Reads a real OrCAD Capture design and compares its nets with the netlist Capture writes for it.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
for (const mod of ["model", "sch-semantics", "sch-objects", "hierarchy", "spatial", "net-intent", "zip", "source-file", "import-formats", "sch-curves", "orcad-records", "import-orcad"])
  require(require("../support/app-source-paths.cjs").appFile(mod + ".js"));
const CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
const folder = path.join(__dirname, "../fixtures/orcad/cutiepi"), name = "CutiePi.dsn";
const source = new Uint8Array(fs.readFileSync(path.join(folder, "CutiePi_V2.3-20210409.DSN")));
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
const netsOf = model => WaffleHierarchy.compile(Object.assign(Waffle.project("CutiePi", []), {documents: model.documents, library: model.library}), {defs: new Map(model.library.map(d => [d.id, d]))}).nets;
const pinsOf = net => [...new Set(net.pins.map(p => (p.ref + "." + p.pin.number).toUpperCase()))].sort().join(" ");

const records = [], outputs = [];
const sink = {
  add(kind, status, ref, reason) { records.push({kind, status, ref, reason}); },
  track(kind, status, ref, target, reason) { records.push({kind, status, ref, reason}); },
  produced(kind, ref, target) { outputs.push(target); }
};
const model = read(source, sink);
{
  const expected = new Map();
  let pins;
  const lines = fs.readFileSync(path.join(folder, "pstxnet.dat"), "latin1").split(/\r?\n/);
  lines.forEach((line, i) => {
    if (line === "NET_NAME") expected.set(lines[i + 1].slice(1, -1).toUpperCase(), pins = []);
    else if (line.startsWith("NODE_NAME")) pins.push(line.split(/\s+/).slice(1, 3).join(".").toUpperCase());
  });
  expected.delete("NC");
  const actual = new Map(netsOf(model).map(n => [pinsOf(n), n.name.toUpperCase()])), renamed = [];
  for (const [net, list] of expected) {
    const key = [...new Set(list)].sort().join(" ");
    assert.ok(actual.has(key), net + " joins exactly the pins OrCAD joins");
    if (actual.get(key) !== net) renamed.push(net);
  }
  assert.equal(expected.size, 241);
  // Pins that touch without a wire: OrCAD makes a name for the net, and so does Waffle.
  assert.equal(renamed.length, 5, "nets with another name: " + renamed);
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
{
  // Capture lets a label sit where another net crosses. It names its own wire only.
  const R = WaffleOrcadRecords, open = R.open;
  globalThis.WaffleOrcadRecords = {open(...args) {
    const design = open(...args), {page} = design;
    design.root.pages.length = 1;
    return Object.assign(design, {page: (...a) => Object.assign(page(...a), {parts: [], globals: [], offPage: [], ports: [], busEntries: [], graphics: [], titleBlocks: [], nets: new Map([[1, ["A"]], [2, ["B"]]]),
      wires: [{id: 1, net: 1, a: [100, 200], b: [300, 200], dots: 0, aliases: [{text: "A", at: [200, 200], turn: 0, font: 0}]},
        {id: 2, net: 2, a: [200, 100], b: [200, 300], dots: 0, aliases: [{text: "B", at: [200, 120], turn: 0, font: 0}]},
        {id: 3, net: 3, bus: true, a: [100, 400], b: [300, 400], dots: 0, aliases: [{text: "D[7:0]", at: [100, 400], turn: 0, font: 0}]}]})});
  }};
  const sheet = read(source).documents[0];
  globalThis.WaffleOrcadRecords = R;
  const [a, b, bus] = sheet.items.filter(i => i.kind === "netlabel");
  assert.ok(a.text === "A" && a.x !== 50.8 && a.y === 50.8, "the label moved along its wire, off the crossing");
  assert.deepEqual([b.text, b.x, b.y], ["B", 50.8, 30.48]);
  // Written this way, a connector on the bus joins D7 on another sheet.
  assert.equal(bus.text, "D[7..0]");
}
{
  const library = edit => changed((stream, data) => stream === "Library" ? edit(data) : null);
  // Format 4, which current versions of Capture write, has one more number before the two dates.
  const four = library(b => { b.writeUInt16LE(4, 32); return Buffer.concat([b.subarray(0, 36), Buffer.from([10, 0]), b.subarray(36)]); });
  assert.deepEqual(read(four), read(source), "a format 4 design reads the same");
  assert.throws(() => read(Buffer.from('(pcb "board.dsn" (parser))')), /not an OrCAD Capture design.*Specctra/);
  assert.throws(() => read(library(b => { b.writeUInt16LE(2, 32); return b; })), /old version of OrCAD Capture \(file format 2\./);
  assert.throws(() => read(library(b => { b.write("FILE_FMT_SYENCRYPT", 0, "latin1"); return b; })), /protected by a password/);
  assert.throws(() => read(library(b => b.subarray(0, 60))), /damaged/);
}
console.log("OrCAD import: nets match Capture's own netlist");
