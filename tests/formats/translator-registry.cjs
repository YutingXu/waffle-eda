"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const app = path.resolve(__dirname,"../../app"), fixture = name => fs.readFileSync(path.join(__dirname,"../fixtures",name));
require("../../app/translator-table.js");
require("../../app/shell/project-io-staging/translator-registry.js");
require("../../app/packages/translator-worker/translators.js");

const R = WaffleTranslatorRegistry, table = JSON.parse(fs.readFileSync(path.join(app,"translators.json"),"utf8"));
assert.deepEqual(R.list(),table);
for (const direction of ["import","export"]) {
  const capable = table.filter(row => row[direction]), extensions = [...new Set(capable.flatMap(row => row.extensions))];
  assert.deepEqual(R.list(direction),capable);
  assert.deepEqual(R.extensions(direction),extensions);
  assert.equal(R.accept(direction),extensions.join(","));
  for (const row of capable) {
    assert.ok(row.modules[direction].length && row.adapter[direction],row.id);
    assert.ok(Object.isFrozen(R.get(row.id)));
  }
}
const detect = (name, value) => R.detect(name,typeof value === "string" ? new TextEncoder().encode(value) : value)?.id;
assert.equal(R.get("legacy"),null);
assert.equal(R.forName("Project.atrium"),null);
assert.ok(!R.extensions().includes(".atrium"));
assert.ok(R.isProject("Project.waffle") && R.isProject("Project.zip") && !R.isProject("Project.atrium"));
assert.throws(()=>WaffleTranslators.export("legacy",{}),/legacy has no export translator/);
assert.equal(detect("renamed.xml",fixture("import/demo-eagle.brd")),"eagle");
assert.equal(detect("renamed.brd",fixture("import/demo.kicad_pcb")),"kicad");
assert.equal(detect("board geometry",fixture("import/root.kicad_sch")),"kicad");
assert.equal(detect("tray",fixture("mcad/tray.step")),"step");
assert.equal(detect("sheet.json",'{"head":{"format":"atrium","docType":"1"},"shape":[]}'),"easyeda");
assert.equal(detect("connections.net","(export (version D))"),"netlist-kicad");
assert.equal(detect("connections.NET","[\nR1\n]"),"netlist-protel");
assert.equal(detect("rates.csv","Date,Rate\n2026-01-01,1"),undefined);
assert.equal(detect("ports.txt","Net,Designator,Pin\nCLK,U1,2"),"netlist-csv");
assert.equal(detect("future.waffle",'{"kind":"project","formatVersion":"2.0"}\n{"id":"one"}'),undefined);
assert.equal(detect("future.waffle",'{"kind":"project","formatVersion":"2.1","format":"waffle"}\n{"id":"one"}'),undefined);
assert.equal(detect("board.dsn",'(pcb "board.dsn" (parser))'),undefined,"Specctra ASCII .dsn is not misclassified as OrCAD");
assert.equal(detect("empty.dsn",new Uint8Array()),undefined,"empty .dsn is not misclassified as OrCAD");
assert.equal(detect("short.dsn",Uint8Array.of(0xd0,0xcf,0x11,0xe0)),undefined,"truncated .dsn header is not misclassified as OrCAD");
assert.equal(detect("DESIGN.DSN",Uint8Array.of(0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1,0,0)),"orcad","CFB .dsn detects as OrCAD");
assert.equal(R.forName("PARTS.OLB").id,"orcad",".olb maps to OrCAD translator");
assert.ok(R.isLibrary("PARTS.OLB"),".olb is recognised as a library extension");
assert.equal(detect("PARTS.OLB",Uint8Array.of(0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1,0,0)),"orcad","CFB .olb detects as OrCAD");
assert.equal(detect("not-cfb.olb","plain text"),undefined,"non-CFB .olb is not misclassified as OrCAD");
assert.equal(detect("empty.olb",new Uint8Array()),undefined,"empty .olb is not misclassified as OrCAD");
assert.equal(detect("short.olb",Uint8Array.of(0xd0,0xcf,0x11,0xe0)),undefined,"truncated .olb header is not misclassified as OrCAD");
assert.match(R.unrecognised("board.dsn").message,/not an OrCAD Capture design.*Specctra.*board\.dsn/);
assert.throws(()=>WaffleTranslators.import([{name:"board.dsn",bytes:new TextEncoder().encode('(pcb "board.dsn" (parser))')}]),
  /not an OrCAD Capture design.*Specctra/);
assert.match(R.unrecognised("not-cfb.olb").message,/not an OrCAD Capture library.*not-cfb\.olb/);
assert.throws(()=>WaffleTranslators.import([{name:"not-cfb.olb",bytes:new TextEncoder().encode("plain text")}]),
  /not an OrCAD Capture library/);
const variantLst='(\n\t("Prod"\n\t\t(base R1 R2)\n\t)\n)';
assert.equal(R.forName("Variants.lst").id,"orcad",".lst maps to OrCAD translator");
assert.ok(!R.isLibrary("Variants.lst"),".lst is not a library extension");
assert.equal(R.isCompanion("Variants.lst"),true,".lst is recognised as a companion extension");
assert.equal(detect("Variants.lst",variantLst),"orcad","Cadence Variants.lst S-expression detects as OrCAD");
assert.equal(detect("Variants.lst",'(("AltOnly" (R1 VALUE="10k")))'),"orcad","alternate-only Variants.lst detects as OrCAD");
assert.equal(detect("Variants.lst",'(("V"\0 (base R1)))'),undefined,"binary NUL .lst is rejected");
assert.equal(detect("Variants.lst",'(("V" (base-1 R1)))'),undefined,"non-base clause without alternate is rejected");
assert.equal(detect("Variants.lst",'(("V" (base-1 VALUE="10k")))'),"orcad","base-1 with KEY=VALUE is accepted only as a valid alternate");
assert.equal(R.detect("listing.lst",new TextEncoder().encode("0000: MOV A, B\n")),null,"unrelated .lst text file is not misclassified as OrCAD");
assert.equal(R.detect("empty.lst",new Uint8Array()),null,"empty .lst is not misclassified as OrCAD");
const unrecognisedLst=R.unrecognised("notes.lst");
assert.ok(unrecognisedLst instanceof Error,"unrecognised .lst returns an Error");
assert.match(unrecognisedLst.message,/not an OrCAD Capture variant list \(\.lst\)\. Unrecognised input: notes\.lst/,"unrecognised .lst gives a clean message naming the file");
assert.throws(()=>WaffleTranslators.import([{name:"notes.lst",bytes:new TextEncoder().encode("0000: MOV A, B\n")}]),
  /not an OrCAD Capture variant list \(\.lst\)\. Unrecognised input: notes\.lst/);
assert.equal(R.forName("SHEET.SCHDOC").id,"altium");
assert.ok(R.isLibrary("parts.KICAD_SYM") && R.isProject("power.PrjPcb"));
assert.equal(R.get("odb").import,false);
assert.equal(R.get("odb").export,true);
assert.equal(R.forName("film.gbr"),null);
assert.throws(()=>WaffleTranslators.export("odb",{}),/A project snapshot is required for export/);
assert.throws(()=>WaffleTranslators.export("odb",{},{odbEnabled:false}),/ODB\+\+ output is disabled/);
assert.throws(()=>WaffleTranslators.import([{name:"empty.odb",bytes:new Uint8Array()}]),
  {message:R.get("odb").label + " has no import translator."});

// Folder libraries schema, read-only helpers, immutability and membership invariants.
{
  const fl = R.folderLibraries();
  assert.ok(Object.isFrozen(fl), "folderLibraries() array is frozen");
  const expectedExts = [".schlib", ".pcblib", ".intlib", ".kicad_sym", ".kicad_mod", ".lbr", ".olb", ".atrlib"];
  assert.deepEqual(fl.map(e => e.ext), expectedExts, "folderLibraries() matches canonical schema order");
  for (const entry of fl) {
    assert.ok(Object.isFrozen(entry), entry.ext + " entry is frozen");
    assert.equal(typeof entry.kind, "string");
    assert.ok(entry.kind.length > 0, entry.ext + " has non-empty kind");
    assert.ok(Number.isInteger(entry.maxBytes) && entry.maxBytes > 0 && entry.maxBytes <= R.limits.fileBytes,
      entry.ext + " has positive integer maxBytes <= 256 MiB");
    const row = R.get(entry.translator);
    assert.ok(row && row.import, entry.ext + " belongs to an importable translator");
    assert.ok(row.libraryExtensions.includes(entry.ext), entry.ext + " is in row.libraryExtensions");
    assert.ok(row.extensions.includes(entry.ext), entry.ext + " is in row.extensions");
    assert.ok(Object.isFrozen(row.folderLibraries), row.id + ".folderLibraries is frozen");
    assert.ok(Object.isFrozen(row.folderLibraries[entry.ext]), row.id + ".folderLibraries[" + entry.ext + "] is frozen");
    assert.equal(R.folderLibrary("dir/PART" + entry.ext.toUpperCase()), entry, "folderLibrary matches case-insensitively");
  }
  assert.equal(R.folderLibrary("parts.dblib"), null, "altium-dblib is not a folder library");
  assert.equal(R.folderLibrary("parts.xlsx"), null, ".xlsx is not a folder library");
  assert.equal(R.folderLibrary("sheet.schdoc"), null, "schematic document is not a folder library");
  assert.equal(R.folderLibrary(""), null, "empty name returns null");
  const foreign = R.foreignLibraryExtensions();
  assert.ok(Object.isFrozen(foreign), "foreignLibraryExtensions() is frozen");
  assert.deepEqual(foreign, [".schlib", ".pcblib", ".intlib", ".kicad_sym", ".kicad_mod", ".lbr", ".olb"],
    "foreignLibraryExtensions() includes only design-group folder libraries (excludes .atrlib and altium-dblib)");
  assert.ok(!foreign.includes(".atrlib") && !foreign.includes(".dblib"));
  const foreignAccept = R.foreignLibraryAccept().split(",");
  for (const spelling of [".schlib", ".SchLib", ".PcbLib", ".IntLib", ".kicad_sym", ".kicad_mod", ".lbr", ".LBR", ".olb", ".OLB"])
    assert.ok(foreignAccept.includes(spelling), "foreignLibraryAccept includes " + spelling + " for case-sensitive Linux pickers");
  assert.ok(!foreignAccept.includes(".atrlib") && !foreignAccept.includes(".dblib"));

  // Negative validation: translator-registry.js rejects invalid folderLibraries entries.
  const regSrc = fs.readFileSync(path.join(app, "shell/project-io-staging/translator-registry.js"), "utf8");
  const loadBad = badTable => {
    const prevTable = globalThis.WaffleTranslatorTable, prevReg = globalThis.WaffleTranslatorRegistry;
    try { globalThis.WaffleTranslatorTable = badTable; new Function(regSrc)(); }
    finally { globalThis.WaffleTranslatorTable = prevTable; globalThis.WaffleTranslatorRegistry = prevReg; }
  };
  const baseRow = {id: "t", label: "T", import: true, export: false, extensions: [".foo"], libraryExtensions: [".foo"], modules: {import: ["x"]}};
  assert.throws(() => loadBad([{...baseRow, folderLibraries: {".bar": {kind: "bar", maxBytes: 1024}}}]), /libraryExtensions and extensions/);
  assert.throws(() => loadBad([{...baseRow, libraryExtensions: [], folderLibraries: {".foo": {kind: "foo", maxBytes: 1024}}}]), /libraryExtensions and extensions/);
  assert.throws(() => loadBad([{...baseRow, folderLibraries: {".foo": {kind: "", maxBytes: 1024}}}]), /Invalid folderLibraries entry/);
  assert.throws(() => loadBad([{...baseRow, folderLibraries: {".foo": {kind: "foo", maxBytes: 0}}}]), /Invalid folderLibraries entry/);
  assert.throws(() => loadBad([{...baseRow, folderLibraries: {".foo": {kind: "foo", maxBytes: 1.5}}}]), /Invalid folderLibraries entry/);
  assert.throws(() => loadBad([{...baseRow, folderLibraries: {".foo": {kind: "foo", maxBytes: R.limits.fileBytes + 1}}}]), /Invalid folderLibraries entry/);
  assert.throws(() => loadBad([{...baseRow, folderLibraries: {".foo": {kind: "foo", maxBytes: 1024, accept: [".bar"]}}}]), /Invalid folderLibraries entry/);
  assert.throws(() => loadBad([{...baseRow, folderLibraries: {".foo": {kind: "foo", maxBytes: 1024, accept: ".FOO"}}}]), /Invalid folderLibraries entry/);
}
console.log("PASS shared translator discovery, content signatures, filters and unsupported directions");
