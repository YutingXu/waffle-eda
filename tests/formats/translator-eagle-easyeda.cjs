"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
for (const mod of ["model", "board-shape","board-shape-sources", "stackup", "sexpr", "import-formats", "import-eagle", "import-easyeda-log", "import-easyeda", "import-easyeda-pro"]) require(require("../support/app-source-paths.cjs").appFile(mod + ".js"));
const source = name => new Uint8Array(fs.readFileSync(path.join(__dirname, "../fixtures/import", name)));
const encode = text => new TextEncoder().encode(text), decode = bytes => new TextDecoder().decode(bytes);
const io = WaffleImportFormats;
function run(name, bytes, reader) {
  const records = [], outputs = [];
  const sink = {
    add(kind, status, ref, reason) { records.push({kind, status, ref, reason}); },
    track(kind, status, ref, target, reason) { records.push({kind, status, ref, target, reason}); },
    produced(kind, ref, target) { outputs.push({kind, ref, target}); }
  };
  function read(fidelity) {
    io.resetBudget();
    return Waffle.withRevisionIds("a".repeat(64), () => reader.read(name, bytes, {utf8: io.utf8, unzip: io.unzip, fidelity}));
  }
  const plain = read(), actual = read(sink);
  assert.deepEqual(actual, plain, name + " produced the same editable model with and without the report");
  const emitted = new Set(outputs.map(o => o.target));
  assert.equal(emitted.size, outputs.length, name + " produced each object once");
  for (const doc of actual.documents) for (const item of doc.items) assert.ok(emitted.delete(item), name + " must map " + item.kind);
  assert.equal(emitted.size, 0);
  assert.equal(new Set(records.map(r => r.ref.object)).size, records.length, name + " counted a source location twice");
  for (const r of [...records, ...outputs]) { assert.equal(r.ref.file, name); assert.ok(r.ref.object); }
  for (const r of records) { assert.ok(["kept", "approximated", "dropped"].includes(r.status)); if (r.status !== "kept") assert.ok(r.reason); }
  return {records, outputs, actual};
}
const E = WaffleEagleImport, Q = WaffleEasyEDAImport;
for (const name of ["demo-eagle.brd", "demo-eagle.sch", "demo-easyeda-pcb.json", "demo-easyeda-sch.json", "demo-easyeda.epro", "eprj3/sch/Main/Input.esch2", "eprj3/pcb/Main board.epcb2"]) {
  const {records, outputs} = run(name, source(name), name.startsWith("demo-eagle") ? E : Q);
  assert.ok(records.length && outputs.length);
  const total = status => records.filter(r => r.status === status).length;
  console.log(name, total("kept") + " kept, " + total("approximated") + " approximated, " + total("dropped") + " dropped; " + outputs.length + " editable objects");
}
{
  // Curved copper (kept as a true arc), an unrouted airwire, an unreferenced library pad and an
  // unfamiliar drawing element all have independent locations in the original XML.
  const xml = '<eagle><drawing><board><plain><futureGraphic/></plain><libraries><library name="parts"><packages><package name="unused"><pad name="1" drill="0.4"/></package></packages></library></libraries><signals><signal name="N"><wire x1="0" y1="0" x2="5" y2="0" width="0.2" layer="1"/><wire x1="5" y1="0" x2="8" y2="2" width="0.2" layer="1" curve="90"/><wire layer="19"/></signal></signals></board></drawing></eagle>';
  const {records, outputs, actual} = run("Arc.brd", encode(xml), E);
  const wires = records.filter(r => r.kind === "wire");
  assert.deepEqual(wires.map(r => r.status), ["kept", "kept", "dropped"]);
  const arc = actual.documents[0].items.find(i => i.kind === "track" && i.arc)?.arc;
  assert.ok(arc && Math.abs(Waffle.arcSweep(arc) - 90) < 1e-9 && Waffle.pathArc(actual.documents[0].items.find(i => i.arc)), "the curved wire is a 90 degree arc");
  assert.ok(records.some(r => r.kind === "Other Eagle element" && r.status === "dropped" && r.reason.includes("futureGraphic")));
  assert.ok(records.some(r => r.kind === "pad" && r.status === "dropped"));
  for (const r of records) assert.ok(xml.slice(Number(r.ref.object.split(" ").at(-1))).startsWith(r.ref.object.split("> ")[0]));
  assert.deepEqual(outputs.map(r => r.ref.object), wires.slice(0, 2).map(r => r.ref.object));
}
{
  const sheet = JSON.parse(decode(source("demo-easyeda-sch.json")));
  sheet.shape[0] += "#@$UNUSED_SYMBOL_FIELD~value";
  sheet.shape.push("FUTURE_SHAPE~1~2");
  const {records} = run("Design.json", encode(JSON.stringify({schematics: [{title: "Sheet", dataStr: JSON.stringify(sheet)}]})), Q);
  const row = kind => records.find(r => r.kind === kind || r.reason?.includes(kind));
  assert.equal(row("FUTURE_SHAPE").status, "dropped"); assert.match(row("FUTURE_SHAPE").ref.object, /^\$\.schematics\[0\]\.dataStr\.shape\[/);
  assert.equal(row("UNUSED_SYMBOL_FIELD").status, "dropped"); assert.match(row("UNUSED_SYMBOL_FIELD").ref.object, /#@\$\d+$/);
  assert.ok(records.some(r => r.kind === "P" && r.status === "kept"));
}
{
  const pro = '\n["DOCTYPE","PCB"]\n["ARC","a",null,"N",1,0,0,10,10,45,3]\n["FUTURE","f"]\n["COMPONENT","c",0,1,10,10,0,{}]\n';
  const {records, actual: proActual} = run("line.epcb", encode(pro), Q);
  assert.deepEqual(records.map(r => [r.ref.object, r.status]).sort(), [["line 3", "kept"], ["line 4", "dropped"], ["line 5", "approximated"]]);
  assert.ok(Waffle.pathArc(proActual.documents[0].items.find(i => i.kind === "track")), "Pro copper ARC is kept as a true arc");
  const zipped = run("Demo.epro", source("demo-easyeda.epro"), Q);
  assert.ok(zipped.records.some(r => r.ref.object === "README.txt" && r.status === "dropped"));
  assert.ok(zipped.records.some(r => r.ref.object.startsWith("SYMBOL/sym1.esym#line ") && r.kind === "PIN" && r.status === "approximated"));
  assert.ok(zipped.records.some(r => r.ref.object.startsWith("FOOTPRINT/fp1.efoo#line ") && r.kind === "PAD" && r.status === "kept"));
  for (const o of zipped.outputs) assert.match(o.ref.object, /^(?:PCB|SHEET)\/.+#line \d+$/);
}

{
  const xml = '<eagle><drawing><board><libraries><library name="lib"><packages><package name="P"><smd name="bad" x="0" y="0" dx="0" dy="1" layer="1"/></package></packages></library></libraries><elements><element name="R1" library="lib" package="P" x="0" y="0"/></elements></board></drawing></eagle>';
  const {records, actual} = run("Incomplete.brd", encode(xml), E);
  const pad = records.find(r => r.kind === "smd").target;
  assert.strictEqual(actual.library[0].footprint.pads[0], pad);
  io.scrub(actual);
  assert.equal(actual.library[0].footprint.pads.length, 0);
}

// Part parameters survive import: every Eagle technology attribute becomes a device parameter and a
// part's own attribute rows become its placement values; every EasyEDA c_para attribute that is not
// the prefix, value, footprint or symbol name becomes a parameter. Names keep their source spelling.
{
  const sch = decode(source("demo-eagle.sch"))
    // The first technology list is the R deviceset's 0603 device.
    .replace('<technologies><technology name=""/></technologies>',
      '<technologies><technology name=""><attribute name="MPN" value="RC0603FR-0710KL"/><attribute name="Manufacturer" value="Yageo"/><attribute name="Tolerance" value="1%" constant="no"/></technology></technologies>')
    .replace('<part name="R2" library="atrium-test" deviceset="R" device="0603" value="1k"/>',
      '<part name="R2" library="atrium-test" deviceset="R" device="0603" value="1k"><attribute name="Tolerance" value="0.1%"/><attribute name="DNP" value="yes"/><attribute name="NAME" value="R2"/></part>');
  const {records, actual} = run("demo-eagle.sch", encode(sch), E);
  const part = ref => actual.documents[0].items.find(i => i.kind === "part" && i.ref === ref);
  const def = ref => actual.library.find(d => d.id === part(ref).def);
  assert.deepEqual(def("R1").parameters, {MPN: "RC0603FR-0710KL", Manufacturer: "Yageo", Tolerance: "1%"});
  assert.equal(part("R1").parameters, undefined, "a part with no attribute rows inherits the device's values");
  assert.deepEqual(part("R2").parameters, {Tolerance: "0.1%", DNP: "yes"}, "part rows override, placeholders stay out");
  assert.equal(def("R2"), def("R1"));
  assert.ok(!records.some(r => r.kind === "attribute" && r.status === "dropped"), "imported attributes are not reported as dropped");
}
// Two technologies of one device are two definitions, told apart by name and parameters.
{
  const sch = decode(source("demo-eagle.sch"))
    .replace('<technologies><technology name=""/></technologies>',
      '<technologies><technology name=""><attribute name="Power" value="0.1W"/></technology><technology name="HP"><attribute name="Power" value="0.25W"/></technology></technologies>')
    .replace('<part name="R3" library="atrium-test" deviceset="R" device="0603" value="22k"/>', '<part name="R3" library="atrium-test" deviceset="R" device="0603" technology="HP" value="22k"/>');
  const {actual} = run("demo-eagle.sch", encode(sch), E);
  const def = ref => actual.library.find(d => d.id === actual.documents.flatMap(doc => doc.items).find(i => i.kind === "part" && i.ref === ref).def);
  assert.notEqual(def("R3"), def("R1"));
  assert.deepEqual([def("R1").name, def("R1").parameters], ["R0603", {Power: "0.1W"}]);
  assert.deepEqual([def("R3").name, def("R3").parameters], ["R0603 HP", {Power: "0.25W"}]);
}
{
  const sch = decode(source("demo-easyeda-sch.json")).replace("value`10k`Manufacturer`Acme`",
    "value`10k`Manufacturer`Acme`Manufacturer Part`RC0603FR-0710KL`Supplier`LCSC`Supplier Part`C25804`Tolerance`1%`Power`0.1W`nameAlias`Res`Contributor`LCSC`");
  const {actual} = run("demo-easyeda-sch.json", encode(sch), Q);
  const r1 = actual.documents[0].items.find(i => i.kind === "part" && i.ref === "R1");
  assert.deepEqual(r1.parameters, {Manufacturer: "Acme", "Manufacturer Part": "RC0603FR-0710KL", Supplier: "LCSC", "Supplier Part": "C25804", Tolerance: "1%", Power: "0.1W"},
    "the library author (Contributor) and the structural fields are not part parameters");
}
{
  const data = {head: {docType: "3"}, shape: ["PAD~OVAL~100~100~12~6~11~~1~1.5~~30~~8~bad_pts~Y~p1"]};
  const {records, actual} = run("bad-slot.json", encode(JSON.stringify(data)), Q);
  const pad = actual.documents[0].items.find(i => i.kind === "pad");
  assert.ok(pad && pad.slotLength > pad.drill);
  assert.deepEqual(records.map(r => [r.kind, r.status]), [["PAD", "approximated"]]);
}
