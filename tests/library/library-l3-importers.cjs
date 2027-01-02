"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), zlib = require("node:zlib");
const {appFile} = require("../support/app-source-paths.cjs");

globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for (const m of [
  "base64", "uuid-v7", "model", "parts", "sch-objects", "hierarchy",
  "board-shape-core", "board-shape", "board-shape-sources", "net-intent", "net-ties", "signals", "altium-rules",
  "pcb-draw", "pcb-appearance", "pcb-text", "pcb-text-rich", "vectorize", "stroke-font",
  "designator-place", "component-classes", "query", "rules", "project-rules",
  "pcb-pours", "polygon-pour", "drc-pours", "stackup", "pdf-fonts", "altium-typefaces", "altium-ids",
  "altium-records", "sha256", "source-file", "zipjs-deflate", "zip",
  "component-families", "library-pairing", "library-store", "library-panel",
  "library-diff", "component-match", "connectivity", "erc", "messages", "eco",
  "pin-swap", "pcb-edit", "sch-import", "pcb-import", "library-import-altium",
  "sexpr", "import-formats", "import-kicad", "import-eagle", "export-eagle", "sch-curves", "orcad-records", "import-orcad", "import-link", "io",
  "mcad-xml", "release-preview", "library-import-dblib", "library-import-kicad",
  "catalogue", "library-sources",
  "resolved-geometry-curves", "resolved-geometry", "geometry-material",
  "land-contours", "mask-openings", "viastack", "fab-outputs", "bom", "variants",
  "sch-appearance", "canvas", "netlist", "kicad-export", "kicad-schematic", "design-reader",
  "translator-table", "translator-registry", "translator-provenance", "format-2-codec", "format-2-units", "format-2-values", "format-2-model", "translator-adapters", "translators"
]) {
  try { require(appFile(m + ".js")); }
  catch { try { require(appFile(m)); } catch { /* optional ui-only deps */ } }
}

const A = globalThis.Waffle;
const enc = s => new TextEncoder().encode(s);

function altiumBinary(streamsList) {
  const cfb = CFB.utils.cfb_new();
  for (const [name, data] of streamsList) CFB.utils.cfb_add(cfb, "/" + name, Array.from(data));
  return new Uint8Array(CFB.write(cfb, {type: "array"}));
}
function recordStream(records) {
  const chunks = [];
  for (const rec of records) {
    if (typeof rec === "string") {
      const payload = Buffer.from(rec + "\0", "latin1");
      const hdr = Buffer.alloc(4);
      hdr.writeUInt32LE(payload.length, 0);
      chunks.push(hdr, payload);
    } else {
      chunks.push(rec);
    }
  }
  return new Uint8Array(Buffer.concat(chunks));
}
function binaryPinFrame(opts) {
  const desc = Buffer.from("", "latin1");
  const name = Buffer.from(opts.name || "", "latin1");
  const des = Buffer.from(opts.number || "", "latin1");
  const body = Buffer.alloc(12 + 1 + desc.length + 13 + 1 + name.length + 1 + des.length);
  body.writeInt32LE(2, 0);
  body.writeInt16LE(opts.part ?? -1, 5);
  body[7] = opts.mode || 0;
  let p = 12;
  body[p++] = desc.length;
  desc.copy(body, p); p += desc.length;
  body[p + 1] = opts.electrical ?? 4;
  body[p + 2] = opts.conglomerate ?? 24;
  body.writeInt16LE(opts.length ?? 20, p + 3);
  body.writeInt16LE(opts.x ?? 0, p + 5);
  body.writeInt16LE(opts.y ?? 0, p + 7);
  body.writeUInt32LE(0, p + 9);
  p += 13;
  body[p++] = name.length; name.copy(body, p); p += name.length;
  body[p++] = des.length; des.copy(body, p); p += des.length;
  const hdr = Buffer.alloc(4);
  hdr[0] = body.length & 0xff;
  hdr[1] = (body.length >> 8) & 0xff;
  hdr[2] = (body.length >> 16) & 0xff;
  hdr[3] = 1; // binary pin record
  return Buffer.concat([hdr, body]);
}
function zlib02(bytes) {
  const z = zlib.deflateSync(bytes);
  return Buffer.concat([Buffer.from([2]), z]);
}
function zipFiles(entries) {
  return globalThis.WaffleZip.create(entries.map(([name, data]) => ({name, data})));
}
const schBinLib = entries => altiumBinary([
  ["FileHeader", recordStream(["|HEADER=Protel for Windows - Schematic Library Editor Binary File Version 5.0|COMPCOUNT=" + entries.length + entries.map(([n], i) => "|LIBREF" + i + "=" + n).join("")])],
  ...entries.map(([n, recs]) => [n + "/Data", recordStream(recs)])
]);
const asciiSchLib = (ref, recs) => [
  "|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=4",
  "|RECORD=1|LIBREFERENCE=" + ref + "|PARTCOUNT=2|DISPLAYMODECOUNT=1|OWNERPARTID=-1|CURRENTPARTID=1",
  ...recs
].join("\r\n");
const asciiPcbLib = (pattern, pads, {board = false, size = 30} = {}) => [
  "|HEADER=Protel for Windows - PCB Library ASCII File Version 1.0",
  ...(board ? ["|RECORD=Board|LAYER=Multi"] : []),
  "|RECORD=Component|PATTERN=" + pattern,
  ...pads.map(([name, x, y = 0]) => `|RECORD=Pad|COMPONENT=0|NAME=${name}|LAYER=Top|SHAPE=Rectangle|X=${x}mil|Y=${y}mil|XSIZE=${size}mil|YSIZE=${size}mil`)
].join("\r\n");
const xlsxInlineSheet = rows => '<?xml version="1.0"?><worksheet><sheetData>' + rows.map((cells, r) =>
  `<row r="${r + 1}">` + cells.map((v, c) => `<c r="${String.fromCharCode(65 + c)}${r + 1}" t="inlineStr"><is><t>${v}</t></is></c>`).join("") + "</row>"
).join("") + "</sheetData></worksheet>";
const rectPad = (number, x, y) => ({number, x, y, w: 1, h: 1, drill: 0, layer: "Top", shape: "rect"});

async function run() {
  // ------------------------------------------------------------------
  // 1. Altium .IntLib: CFB + zlib (0x02) + Record 45/46/47/48 + .ckt SPICE
  // ------------------------------------------------------------------
  {
    const schLib = schBinLib([["DUAL_PAD_AMP", [
      "|RECORD=1|LIBREFERENCE=DUAL_PAD_AMP|PARTCOUNT=2|DISPLAYMODECOUNT=1|OWNERPARTID=-1|CURRENTPARTID=1|COMPONENTDESCRIPTION=Mapped AMP",
      binaryPinFrame({part: 1, mode: 0, x: -30, y: 0, name: "IN", number: "A"}),
      binaryPinFrame({part: 1, mode: 0, x: 0, y: 0, name: "OUT", number: "1"}),
      binaryPinFrame({part: 1, mode: 0, x: 30, y: 0, name: "GND", number: "GND"}),
      "|RECORD=44",
      "|RECORD=45|OWNERINDEX=4|MODELNAME=AMP_PKG|MODELTYPE=PCBLIB|ISCURRENT=T",
      "|RECORD=46|OWNERINDEX=5",
      "|RECORD=47|OWNERINDEX=6|DESINTF=A|DESIMPCOUNT=1|DESIMP0=A",
      "|RECORD=47|OWNERINDEX=6|DESINTF=1|DESIMPCOUNT=1|DESIMP0=2",
      "|RECORD=47|OWNERINDEX=6|DESINTF=GND|DESIMPCOUNT=2|DESIMP0=3|DESIMP1=4",
      "|RECORD=45|OWNERINDEX=4|MODELNAME=AMP_SPICE|MODELTYPE=SIM|DATAFILECOUNT=1|MODELDATAFILEENTITY0=amp.ckt|MODELDATAFILEKIND0=SIMModel|ISCURRENT=T",
      "|RECORD=48|OWNERINDEX=10",
      "|RECORD=41|OWNERINDEX=11|NAME=Available Preview Images|TEXT=preview.png",
      "|RECORD=41|OWNERINDEX=11|NAME=GAIN|TEXT=100"
    ]]]);
    const pcbLibBytes = enc(asciiPcbLib("AMP_PKG", [["A", 0], ["2", 50], ["3", 100], ["4", 150]], {board: true, size: 40}));
    const ckt = ".SUBCKT AMP_SPICE IN OUT GND\r\nR1 IN OUT 1k\r\n.ENDS\r\n";
    const intlibBytes = altiumBinary([
      ["Version.Txt", enc("\x00\x02\x00\x00\x00")],
      ["SchLib/0.schlib", zlib02(schLib)],
      ["PCBLib/0.pcblib", zlib02(pcbLibBytes)],
      ["Sim/amp.ckt", zlib02(enc(ckt))]
    ]);

    const res = WaffleAltiumIO.read("Synth.IntLib", intlibBytes);
    assert.equal(res.library.length, 1);
    const def = res.library[0];
    assert.equal(def.source.kind, "altium-intlib");
    assert.equal(def.source.file, "Synth.IntLib");
    assert.match(def.source.sha256, /^[0-9a-f]{64}$/);
    assert.equal(def.source.entry, "DUAL_PAD_AMP");
    assert.equal(def.source.footprint.kind, "altium-intlib");
    assert.deepEqual(def.pinMap, {"1": ["2"], GND: ["3", "4"]}, "1:1 A omitted; swapped 1->2 & split GND->[3,4] kept");
    assert.equal(def.models.length, 1);
    assert.equal(def.models[0].type, "SIM");
    assert.equal(def.models[0].name, "AMP_SPICE");
    assert.deepEqual(def.models[0].parameters, {GAIN: "100"}, "Available Preview Images excluded");
    assert.ok(def.models[0].text.includes(".SUBCKT AMP_SPICE"), "embedded .ckt attached to SIM model");
    assert.equal(res.spiceModels.length, 1);
    const health = WaffleLibraryStore.health([def]);
    assert.ok(!health.issues.some(i => ["unmapped-pin", "unmapped-pad", "count"].includes(i.code)), JSON.stringify(health.issues));
    assert.equal(WaffleLibrary.validateDef(def).ok, true);

    // Translator registry + folder scan / materialise
    const tr = WaffleTranslators.import([{name: "Synth.IntLib", bytes: intlibBytes}]);
    assert.equal(tr.model.library.length, 1);
    assert.deepEqual(tr.model.library[0].pinMap, {"1": ["2"], GND: ["3", "4"]});
    // Beside a design it is where the parts came from: those that the design does not use stay out of the project, and are counted.
    const sheet = {name: "PiDP11IOExpander.SchDoc", bytes: new Uint8Array(fs.readFileSync(path.join(__dirname, "../fixtures/altium/pidp11-io-expander/PiDP11IOExpander.SchDoc")))};
    const alone = WaffleTranslators.import([sheet]), beside = WaffleTranslators.import([sheet, {name: "Synth.IntLib", bytes: intlibBytes}]);
    assert.deepEqual(beside.model.library.map(d => d.name), alone.model.library.map(d => d.name));
    assert.deepEqual(beside.report.kinds.filter(k => k.kind === "Library part").map(k => [k.dropped, k.references[0].source.file]), [[1, "Synth.IntLib"]]);
    // The part that a sheet names as placed from it joins the project, and the project's list of documents says that it was read.
    const user = {name: "User.SchDoc", bytes: enc("|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=2\r\n|RECORD=31\r\n|RECORD=1|LIBREFERENCE=Dual_Pad_Amp|SOURCELIBRARYNAME=C:\\Libs\\SYNTH.IntLib|OWNERPARTID=-1|CURRENTPARTID=1|PARTCOUNT=2|LOCATION.X=10|LOCATION.Y=10\r\n")};
    const used = WaffleTranslators.import([{name: "User.PrjPcb", bytes: enc("[Design]\r\n[Document1]\r\nDocumentPath=User.SchDoc\r\n[Document2]\r\nDocumentPath=Synth.IntLib\r\n")}, user, {name: "Synth.IntLib", bytes: intlibBytes}]);
    const told = kind => { const k = used.report.kinds.find(k => k.kind === kind); return [k.kept, k.dropped]; };
    assert.equal(used.model.library.filter(d => d.name === "DUAL_PAD_AMP" && d.footprint).length, 1);
    assert.deepEqual([told("Library part"), told("Project member")], [[1, 0], [2, 0]]);
    const map = new Map([["Synth.IntLib", {data: intlibBytes, mtime: 10}]]);
    const scan = await WaffleLibrarySources.refresh({id: "int-f", name: "IntFolder"}, WaffleLibrarySources.providers.memory(map), {});
    assert.equal(scan.library.defs.length, 1);
    const mat = await WaffleLibrarySources.materialise(scan.library.defs[0], new Map([["Synth.IntLib", intlibBytes]]), {}, scan.library);
    assert.deepEqual(mat.pinMap, {"1": ["2"], GND: ["3", "4"]});
    assert.ok(WaffleLibrarySources.matchesProvenance(scan.library, def, scan.library.defs[0]));
    console.log("PASS 1: Altium .IntLib unpacking, Record 45/46/47/48 pinMap + SIM model, .ckt SPICE stream, folder indexing");
  }

  // ------------------------------------------------------------------
  // 2. Altium .DbLib / .SVNDbLib (CSV & XLSX + translators)
  // ------------------------------------------------------------------
  {
    const D = WaffleLibraryImportDbLib;
    const dblibIni = [
      "[DatabaseLinks]",
      "DatabaseType=Microsoft Excel",
      "ConnectionString=Provider=Microsoft.ACE.OLEDB.12.0;Data Source=Parts.xlsx;",
      "TableName=Resistors",
      "SingleKeyField=Part Number",
      "[FieldMap1]",
      "FieldName=Part Number",
      "ParameterName=MPN",
      "IsKey=True",
      "[FieldMap2]",
      "FieldName=SymRef",
      "ParameterName=[Library Ref]",
      "[FieldMap3]",
      "FieldName=SymPath",
      "ParameterName=[Library Path]",
      "[FieldMap4]",
      "FieldName=FpRef",
      "ParameterName=[Footprint Ref]",
      "[FieldMap5]",
      "FieldName=FpPath",
      "ParameterName=[Footprint Path]",
      "[FieldMap6]",
      "FieldName=Desc",
      "ParameterName=[Description]",
      "[FieldMap7]",
      "FieldName=Val",
      "ParameterName=[Comment]",
      "[FieldMap8]",
      "FieldName=DS_URL",
      "ParameterName=[ComponentLink1URL]",
      "[FieldMap9]",
      "FieldName=DS_Desc",
      "ParameterName=[ComponentLink1Description]"
    ].join("\r\n");
    const cfg = D.parseDbLib(dblibIni, "Parts.DbLib");
    assert.equal(cfg.keyField, "Part Number");
    assert.equal(cfg.symbolRefField, "SymRef");
    assert.equal(cfg.footprintRefField, "FpRef");
    assert.equal(cfg.links.length, 1);
    assert.equal(cfg.needsExternalExport, false);

    const svnCfg = D.parseDbLib("[SVNDbLib]\nDatabaseType=Microsoft Access\nConnectionString=Data Source=db.mdb;\nSVNRepository=https://svn.example/repo\n[FieldMappings]\nCode=Key\nSym=[Library Ref]\nFp=[Footprint Ref]\n", "Test.SVNDbLib");
    assert.equal(svnCfg.isSvn, true);
    assert.equal(svnCfg.needsExternalExport, true);

    const schLibText = asciiSchLib("RES_BASE", [
      "|RECORD=2|OWNERPARTID=1|PINCONGLOMERATE=24|PINLENGTH=20|LOCATION.X=0|LOCATION.Y=0|NAME=1|DESIGNATOR=1",
      "|RECORD=2|OWNERPARTID=1|PINCONGLOMERATE=24|PINLENGTH=20|LOCATION.X=40|LOCATION.Y=0|NAME=2|DESIGNATOR=2"
    ]);
    const pcbLibText = asciiPcbLib("R0603", [["1", -30], ["2", 30]]);
    const srcFiles = [
      {name: "Passives.SchLib", bytes: enc(schLibText)},
      {name: "Passives.PcbLib", bytes: enc(pcbLibText)}
    ];

    const csvText = 'Part Number,SymRef,SymPath,FpRef,FpPath,Desc,Val,Tolerance,DS_URL,DS_Desc\r\n' +
      'RC0603-10K,RES_BASE,Libs\\Passives.SchLib,R0603,Passives.PcbLib,"10k Resistor, 1%",10k,1%,https://example.com/ds.pdf,Datasheet\r\n';
    const csvParsed = D.parseCsv(csvText);
    const builtCsv = D.buildDefinitions({config: cfg, rows: csvParsed.rows, headers: csvParsed.headers, sourceFiles: srcFiles, fileName: "Parts.DbLib"});
    assert.equal(builtCsv.library.length, 1);
    assert.equal(builtCsv.report.paired, 1);
    const rDef = builtCsv.library[0];
    assert.equal(rDef.name, "RC0603-10K");
    assert.equal(rDef.value, "10k");
    assert.equal(rDef.description, "10k Resistor, 1%");
    assert.equal(rDef.parameters.Tolerance, "1%");
    assert.equal(rDef.parameters.ComponentLink1URL, "https://example.com/ds.pdf");
    assert.equal(rDef.source.kind, "altium-dblib");
    assert.equal(rDef.footprint.pads.length, 2);

    // Synthetic XLSX
    const xlsxBytes = zipFiles([
      ["xl/workbook.xml", '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Resistors" sheetId="1" r:id="rId1"/></sheets></workbook>'],
      ["xl/_rels/workbook.xml.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
      ["xl/sharedStrings.xml", '<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Part Number</t></si><si><t>SymRef</t></si><si><t>FpRef</t></si><si><t>Val</t></si><si><t>RES_BASE</t></si><si><t>R0603</t></si></sst>'],
      ["xl/worksheets/sheet1.xml", '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>RC0603-4K7</t></is></c><c r="B2" t="s"><v>4</v></c><c r="C2" t="s"><v>5</v></c><c r="D2" t="n"><v>4700</v></c></row></sheetData></worksheet>']
    ]);
    const xlsxParsed = D.parseXlsx(xlsxBytes);
    assert.equal(xlsxParsed.sheetName, "Resistors");
    assert.deepEqual(xlsxParsed.rows, [{"Part Number": "RC0603-4K7", SymRef: "RES_BASE", FpRef: "R0603", Val: "4700"}]);
    const trDb = WaffleTranslators.import([
      {name: "Parts.DbLib", bytes: enc(dblibIni)},
      {name: "Parts.xlsx", bytes: xlsxBytes},
      ...srcFiles
    ]);
    assert.equal(trDb.model.library.length, 1);
    assert.equal(trDb.model.library[0].name, "RC0603-4K7");
    assert.equal(trDb.model.library[0].value, "4700");
    console.log("PASS 2: Altium .DbLib / .SVNDbLib CSV + XLSX migration and translators adapter");
  }

  // ------------------------------------------------------------------
  // 3. EAGLE .lbr import + pinMap + componentFamilies + packageFootprint
  // ------------------------------------------------------------------
  {
    const lbrXml = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE eagle SYSTEM "eagle.dtd">
<eagle version="9.6.2">
<drawing><library>
<packages>
  <package name="SOIC8">
    <smd name="1" x="-1.905" y="2.6" dx="0.6" dy="1.5" layer="1" roundness="25"/>
    <smd name="2" x="-0.635" y="2.6" dx="0.6" dy="1.5" layer="1"/>
    <smd name="3" x="0.635" y="2.6" dx="0.6" dy="1.5" layer="1"/>
    <smd name="4" x="1.905" y="2.6" dx="0.6" dy="1.5" layer="1"/>
    <wire x1="-2.5" y1="-1.5" x2="2.5" y2="-1.5" width="0.127" layer="21"/>
  </package>
  <package name="DIP8">
    <pad name="1" x="-3.81" y="1.27" drill="0.8"/>
    <pad name="2" x="-1.27" y="1.27" drill="0.8"/>
    <pad name="3" x="1.27" y="1.27" drill="0.8"/>
    <pad name="4" x="3.81" y="1.27" drill="0.8"/>
  </package>
  <package name="UNUSED_FID">
    <smd name="1" x="0" y="0" dx="1" dy="1" layer="1" stop="yes" cream="no"/>
  </package>
</packages>
<symbols>
  <symbol name="GATE">
    <pin name="IN" x="-7.62" y="0" length="middle" direction="in"/>
    <pin name="GND" x="7.62" y="0" length="middle" direction="pwr" rot="R180"/>
    <wire x1="-2.54" y1="2.54" x2="2.54" y2="2.54" width="0.254" layer="94"/>
  </symbol>
</symbols>
<devicesets>
  <deviceset name="AMP*" prefix="U">
    <description>Split-ground dual variant</description>
    <gates>
      <gate name="G$1" symbol="GATE" x="0" y="0"/>
    </gates>
    <devices>
      <device name="-S" package="SOIC8">
        <connects>
          <connect gate="G$1" pin="IN" pad="1"/>
          <connect gate="G$1" pin="GND" pad="2 3 4"/>
        </connects>
        <technologies>
          <technology name="100"><attribute name="GAIN" value="100"/></technology>
        </technologies>
      </device>
      <device name="-D" package="DIP8">
        <connects>
          <connect gate="G$1" pin="IN" pad="1"/>
          <connect gate="G$1" pin="GND" pad="2 3 4"/>
        </connects>
        <technologies>
          <technology name="100"><attribute name="GAIN" value="100"/></technology>
        </technologies>
      </device>
    </devices>
  </deviceset>
</devicesets>
</library></drawing></eagle>`;

    const res = WaffleEagleImport.readLibrary("Parts.lbr", enc(lbrXml));
    assert.equal(res.library.length, 3, "2 variants + 1 unused footprint");
    assert.equal(res.componentFamilies.length, 1, "deviceset variants grouped into componentFamily");
    assert.equal(res.componentFamilies[0].members.length, 2);
    const soic = res.library.find(d => d.name === "AMP100-S");
    assert.ok(soic);
    assert.equal(soic.symbol.pins.length, 2, "no stacked duplicate pins when pinMap is used");
    assert.deepEqual(soic.pinMap, {"2": ["2", "3", "4"]}, "space-separated connects stored as string[] in def.pinMap");
    assert.equal(soic.source.kind, "eagle-lbr");
    assert.equal(soic.parameters.GAIN, "100");
    assert.equal(WaffleLibraryStore.health([soic]).issues.filter(x => x.level === "error").length, 0);
    assert.ok(res.library.some(d => d.name === "UNUSED_FID" && !d.symbol && d.footprint.pads[0].noPaste));
    const viaRead = WaffleEagleImport.read("Parts.lbr", enc(lbrXml), {utf8: b => new TextDecoder().decode(b)});
    assert.equal(viaRead.library.length, 3);

    // Eagle export round-trips pinMap -> space-separated <connect pad="2 3 4"/>
    const proj = A.project("Exp", [soic]);
    const sch = A.sheet("schematic", "S");
    sch.items.push(A.instantiate(proj, soic, [0, 0]));
    proj.documents = [sch];
    const ex = WaffleEagleExport.export(proj, {file: "out.sch"}, {add() {}, note() {}});
    const xmlOut = ex.files.find(f => f.name.endsWith(".sch")).text;
    assert.ok(/pad="2 3 4"/.test(xmlOut), "exported Eagle schematic preserves space-separated multi-pad connect");

    // Folder indexing for .lbr (deterministic IDs and remapped componentFamilies across rescans)
    const fMap = new Map([["Parts.lbr", {data: lbrXml, mtime: 5}]]);
    const scan = await WaffleLibrarySources.refresh({id: "eag-f", name: "EagleLib"}, WaffleLibrarySources.providers.memory(fMap), {});
    assert.equal(scan.library.defs.length, 3);
    assert.equal(scan.library.componentFamilies.length, 1);
    const lbrDefIds = new Set(scan.library.defs.map(d => d.id));
    assert.ok(scan.library.componentFamilies[0].members.every(m => lbrDefIds.has(m.defId)), "Eagle .lbr family member defIds match deterministic stub IDs");
    const scanAgain = await WaffleLibrarySources.refresh({id: "eag-f", name: "EagleLib"}, WaffleLibrarySources.providers.memory(fMap), {});
    assert.deepEqual(scanAgain.library.defs.map(d => d.id), scan.library.defs.map(d => d.id), "Eagle .lbr re-scan preserves deterministic stub IDs");
    assert.deepEqual(scanAgain.library.componentFamilies, scan.library.componentFamilies, "Eagle .lbr re-scan preserves componentFamilies");
    const mat = await WaffleLibrarySources.materialise(scan.library.defs.find(d => d.name === "AMP100-S"), new Map([["Parts.lbr", enc(lbrXml)]]), {}, scan.library);
    assert.deepEqual(mat.pinMap, {"2": ["2", "3", "4"]});
    console.log("PASS 3: EAGLE .lbr import, packageFootprint, connect->pinMap, componentFamilies, Eagle export round-trip");
  }

  // ------------------------------------------------------------------
  // 4. Altium De Morgan views (same-pos dedup + dm=1 first + moved pins + DISPLAYMODE=1)
  // ------------------------------------------------------------------
  {
    const dmLib = schBinLib([
      ["GATE_SAME", [
        "|RECORD=1|LIBREFERENCE=GATE_SAME|PARTCOUNT=2|DISPLAYMODECOUNT=2|OWNERPARTID=-1|CURRENTPARTID=1",
        // Mode 1 pins before Mode 0 pins at identical positions (real IntLib order)
        binaryPinFrame({part: 1, mode: 1, x: -30, y: 0, name: "A", number: "1"}),
        binaryPinFrame({part: 1, mode: 0, x: -30, y: 0, name: "A", number: "1"}),
        "|RECORD=14|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|LOCATION.X=-20|LOCATION.Y=-20|CORNER.X=20|CORNER.Y=20",
        "|RECORD=8|OWNERPARTID=1|OWNERPARTDISPLAYMODE=1|LOCATION.X=0|LOCATION.Y=0|RADIUS=20|SECONDARYRADIUS=20"
      ]],
      ["GATE_MOVED", [
        "|RECORD=1|LIBREFERENCE=GATE_MOVED|PARTCOUNT=2|DISPLAYMODECOUNT=2|OWNERPARTID=-1|CURRENTPARTID=1",
        binaryPinFrame({part: 1, mode: 0, x: -30, y: 0, name: "A", number: "1"}),
        binaryPinFrame({part: 1, mode: 1, x: -30, y: 20, name: "A", number: "1"}),
        "|RECORD=14|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|LOCATION.X=-20|LOCATION.Y=-20|CORNER.X=20|CORNER.Y=20",
        "|RECORD=14|OWNERPARTID=1|OWNERPARTDISPLAYMODE=1|LOCATION.X=-20|LOCATION.Y=0|CORNER.X=20|CORNER.Y=40"
      ]]
    ]);
    const libRes = WaffleAltiumIO.read("DeMorgan.SchLib", dmLib);
    const sameSym = libRes.library.find(d => d.name === "GATE_SAME");
    assert.equal(sameSym.symbol.alternate, true);
    assert.equal(sameSym.symbol.pins.length, 1, "identical alt pin deduplicated even when dm=1 appears first");
    assert.equal(sameSym.symbol.pins[0].alt, undefined);
    assert.equal(A.gate(sameSym.symbol, {alt: false}).shapes.length, 3, "norm rect + shared pin stem + label");
    assert.equal(A.gate(sameSym.symbol, {alt: true}).shapes.length, 3, "alt circle + shared pin stem + label");
    assert.ok(A.gate(sameSym.symbol, {alt: false}).shapes.some(s => s.kind === "path" && s.closed));
    assert.ok(A.gate(sameSym.symbol, {alt: true}).shapes.some(s => s.kind === "circle"));

    const movedSym = libRes.library.find(d => d.name === "GATE_MOVED");
    assert.equal(movedSym.symbol.alternate, true);
    assert.equal(movedSym.symbol.pins.length, 2, "moved De Morgan pin retains separate alt=false and alt=true pins");
    assert.equal(A.gate(movedSym.symbol, {alt: false}).pins.length, 1);
    assert.equal(A.gate(movedSym.symbol, {alt: true}).pins.length, 1);
    assert.notDeepEqual(A.gate(movedSym.symbol, {alt: false}).pins[0].y, A.gate(movedSym.symbol, {alt: true}).pins[0].y);
    assert.ok(!WaffleLibraryStore.health([movedSym]).issues.some(i => i.code === "duplicate-pin"), "De Morgan moved pins do not trigger duplicate-pin");
    assert.ok(WaffleLibrary.validateDef(movedSym).ok, "validateDef accepts De Morgan moved pins");
    const rebuilt = WaffleLibrary.buildSymbol(WaffleLibrary.symbolModel(movedSym.symbol));
    assert.equal(rebuilt.symbol.pins.filter(p => p.alt === true).length, 1, "symbolModel/buildSymbol round-trips pin.alt");

    // SchDoc placed instance with DISPLAYMODE=1
    const schDoc = [
      "|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=6",
      "|RECORD=31",
      "|RECORD=1|OWNERINDEX=-1|LIBREFERENCE=DM|PARTCOUNT=2|DISPLAYMODECOUNT=2|DISPLAYMODE=1|CURRENTPARTID=1|LOCATION.X=100|LOCATION.Y=100",
      "|RECORD=34|OWNERINDEX=1|NAME=Designator|TEXT=U1|LOCATION.X=100|LOCATION.Y=130",
      "|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|PINCONGLOMERATE=24|PINLENGTH=20|LOCATION.X=80|LOCATION.Y=100|NAME=IN|DESIGNATOR=1",
      "|RECORD=14|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|LOCATION.X=80|LOCATION.Y=80|CORNER.X=120|CORNER.Y=120",
      "|RECORD=14|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=1|LOCATION.X=80|LOCATION.Y=90|CORNER.X=120|CORNER.Y=110"
    ].join("\r\n");
    const docRes = WaffleAltiumIO.read("Sheet.SchDoc", enc(schDoc));
    const placed = docRes.documents[0].items.find(i => i.kind === "part");
    assert.equal(placed.alt, true, "DISPLAYMODE=1 sets item.alt=true");
    console.log("PASS 4: Altium De Morgan normal+alt graphics, dm=1 first dedup, moved pins in gate(), DISPLAYMODE=1, health/editor round-trip");
  }

  // ------------------------------------------------------------------
  // 5. Downstream pinMap end-to-end: ECO, match, families, swap, diff, fab
  // ------------------------------------------------------------------
  {
    const def = {
      id: "def-diode",
      name: "POWER_DIODE",
      prefix: "D",
      value: "PWR_DIODE",
      pinMap: {K: ["1", "2"]},
      symbol: {
        pins: [
          {number: "K", name: "KATHODE", x: -5.08, y: 0, electrical: 4, swapGroup: "D1"},
          {number: "A", name: "ANODE", x: 5.08, y: 0, electrical: 4, swapGroup: "D1"},
          {number: "NC", name: "NC", x: 0, y: 5.08, electrical: 4}
        ],
        shapes: [{kind: "path", style: "body", points: [[-2.54, -2.54], [2.54, 2.54]], closed: true, fill: false}]
      },
      footprint: {
        name: "SOD_3PAD",
        pads: [rectPad("1", -2, 0), rectPad("2", -2, 1.5), rectPad("A", 2, 0)],
        shapes: []
      }
    };
    const withNc = {...def, pinMap: {K: ["1", "2"], NC: []}};
    assert.deepEqual(A.padsForPin(withNc, "K"), ["1", "2"]);
    assert.deepEqual(A.padsForPin(withNc, "A"), ["A"]);
    assert.deepEqual(A.padsForPin(withNc, "NC"), []);
    assert.equal(A.pinForPad(withNc, "2"), "K");
    assert.equal(A.pinForPad(withNc, "A"), "A");
    assert.equal(A.pinForPad(withNc, "99"), null);

    // Health + pairing + component families (addPackage preserves pinMap)
    assert.equal(WaffleLibraryStore.health([withNc]).issues.filter(i => i.level === "error").length, 0);
    assert.equal(WaffleComponentFamilies.pairing(withNc, withNc).ok, true);
    const altFpDef = {
      id: "def-alt-fp", name: "SOD_3PAD_ALT",
      footprint: {name: "SOD_3PAD_ALT", pads: [rectPad("1", -3, 0), rectPad("2", -3, 1.5), rectPad("A", 3, 0)], shapes: []}
    };
    const famProj = A.project("FamProj", [withNc, altFpDef]);
    const pkgVariant = WaffleComponentFamilies.addPackage(famProj, withNc.id, altFpDef.id, {part: "PWR_DIODE"});
    assert.deepEqual(pkgVariant.pinMap, {K: ["1", "2"], NC: []}, "addPackage preserves pinMap");

    // Library diff + impact
    const nextDef = JSON.parse(JSON.stringify(withNc));
    nextDef.pinMap = {K: ["1"], NC: ["2"]};
    assert.ok(WaffleLibraryDiff.compare(withNc, nextDef).fields.some(f => f.key === "Pin map"));

    // ComponentMatch.describe
    const desc = WaffleComponentMatch.describe({id: "p1", def: withNc.id, ref: "D1", value: "PWR", x: 0, y: 0}, withNc);
    assert.equal(desc.pinCount, 3, "pinCount follows mapped pads");

    // ECO v1 + ECO v2 end-to-end (boardPart.pinNets stays keyed by PCB pad number)
    const proj = A.project("PinMapProj", [withNc]);
    const sch = A.sheet("schematic", "Main");
    const pcb = A.sheet("pcb", "Board");
    const sItem = A.instantiate(proj, withNc, [0, 0]);
    const bItem = A.instantiate(proj, withNc, [10, 10]);
    bItem.link = sItem.link; bItem.ref = sItem.ref;
    const kPin = A.pins(sItem, withNc, "schematic").find(p => p.number === "K").at;
    const aPin = A.pins(sItem, withNc, "schematic").find(p => p.number === "A").at;
    sch.items.push(sItem,
      {id: A.id(), kind: "wire", points: [kPin, [kPin[0] - 5, kPin[1]]], net: "VCC_3V3"},
      {id: A.id(), kind: "wire", points: [aPin, [aPin[0] + 5, aPin[1]]], net: "GND"});
    pcb.items.push(bItem);
    proj.documents = [sch, pcb];

    const eco1 = WaffleECO.preview(proj, sch.id, pcb.id);
    assert.equal(eco1.issues.length, 0, JSON.stringify(eco1.issues));
    WaffleECO.apply(proj, eco1.eco);
    assert.deepEqual(bItem.pinNets, {"1": "VCC_3V3", "2": "VCC_3V3", A: "GND"}, "v1 ECO sets mapped PCB pads 1 and 2");

    // Reset board nets and test v2 ECO
    bItem.pinNets = {};
    const eco2 = WaffleECO.plan(proj, {direction: "pcb", board: pcb.id});
    assert.equal(eco2.issues.length, 0, JSON.stringify(eco2.issues));
    WaffleECO.update(proj, {plan: eco2});
    assert.deepEqual(bItem.pinNets, {"1": "VCC_3V3", "2": "VCC_3V3", A: "GND"}, "v2 ECO sets mapped PCB pads 1 and 2");
    const eco2Clean = WaffleECO.plan(proj, {direction: "pcb", board: pcb.id});
    assert.equal(eco2Clean.changes.filter(c => c.action === "padNet").length, 0, "second ECO run reports zero changes");

    // PinSwap end-to-end with 1:1 remapped pins + back-annotation
    const swapDef = {
      id: "def-swap",
      name: "SW_BUF",
      prefix: "U",
      value: "BUF",
      pinMap: {IN1: ["3"], IN2: ["4"]},
      symbol: {
        pins: [
          {number: "IN1", name: "IN1", x: -5.08, y: 2.54, electrical: 0, swapGroup: "G1"},
          {number: "IN2", name: "IN2", x: -5.08, y: -2.54, electrical: 0, swapGroup: "G1"}
        ],
        shapes: []
      },
      footprint: {name: "PKG2", pads: [rectPad("3", 10, 0), rectPad("4", 0, 0)], shapes: []}
    };
    const sProj = A.project("SwapProj", [swapDef]);
    const sSch = A.sheet("schematic", "S"), sPcb = A.sheet("pcb", "B");
    const sU = A.instantiate(sProj, swapDef, [0, 0]), bU = A.instantiate(sProj, swapDef, [0, 0]);
    bU.link = sU.link; bU.ref = sU.ref; bU.pinNets = {"3": "SIG_A", "4": "SIG_B"};
    const in1At = A.pins(sU, swapDef, "schematic").find(p => p.number === "IN1").at;
    const in2At = A.pins(sU, swapDef, "schematic").find(p => p.number === "IN2").at;
    sSch.items.push(sU,
      {id: A.id(), kind: "wire", points: [in1At, [in1At[0] - 5, in1At[1]]], net: "SIG_A"},
      {id: A.id(), kind: "wire", points: [in2At, [in2At[0] - 5, in2At[1]]], net: "SIG_B"});
    sPcb.items.push(bU);
    sProj.documents = [sSch, sPcb];
    assert.deepEqual(WafflePinSwap.peers(swapDef, "3"), ["4"]);
    const sp = WafflePinSwap.planPin(sPcb, new Map([[swapDef.id, swapDef]]), bU.id, "3", "4");
    const swRes = WafflePinSwap.applyPlans(sProj, sPcb, new Map([[swapDef.id, swapDef]]), [sp]);
    assert.equal(bU.pinNets["3"], "SIG_B");
    assert.equal(bU.pinNets["4"], "SIG_A");
    assert.equal(swRes.back.applied, 1, "back-annotated pinSwap to schematic");

    // Fab outputs Gerber X2 .P attribute resolution via pinForPad/padsForPin
    pcb.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
    const fab = WaffleFabOutputs.build(proj, pcb, {x2: true});
    const topGerber = fab.files.find(f => /gtl|Top/i.test(f.name) && f.content);
    assert.ok(topGerber, "generated top copper Gerber");
    assert.ok(topGerber.content.includes("KATHODE"), "Gerber X2 pin attribute resolves mapped pad 1 & 2 to KATHODE");
    console.log("PASS 5: Downstream pinMap across model, pairing, store, families, diff, match, ECO v1/v2, pinSwap, fabOutputs");
  }

  // An alternate footprint has a pin map of its own: every reader of a placed part uses that part's.
  {
    const pads = names => names.map((number, k) => rectPad(number, k * 4, 0));
    const fet = {id: "def-fet", name: "FET", prefix: "Q", value: "FET",
      symbol: {pins: [["1", "G"], ["2", "S"], ["3", "D"]].map(([number, name], k) => ({number, name, x: 0, y: k * 2.54, electrical: 4, ...(k && {swapGroup: "SD"})})), shapes: []},
      footprint: {name: "SOT23", pads: pads(["1", "2", "3"]), shapes: []},
      footprints: [{name: "TO252", pinMap: {1: "1", 2: "3", 3: "4"}, pads: pads(["1", "3", "4"]), shapes: []}]};
    const p = A.project("Alternates", [fet]), [sheet, board] = p.documents, defs = new Map([[fet.id, fet]]);
    const place = (doc, id, ref, x, more) => doc.items.push({id, kind: "part", def: fet.id, ref, x, y: 5, angle: 0, link: ref, ...more});
    for (const [ref, x, more] of [["Q1", 5, {}], ["Q2", 25, {footprintName: "TO252"}]]) place(sheet, "s" + ref, ref, x * 2, more);
    place(board, "bQ1", "Q1", 5, {pinNets: {1: "GATE", 2: "SRC", 3: "DRAIN"}});
    place(board, "bQ2", "Q2", 25, {footprintName: "TO252", pinNets: {1: "GATE", 3: "SRC", 4: "DRAIN"}});
    board.outline = [[0, 0], [45, 0], [45, 20], [0, 20]];
    const named = {Q1: {1: "G", 2: "S", 3: "D"}, Q2: {1: "G", 3: "S", 4: "D"}};
    assert.deepEqual(Object.fromEntries(WaffleNetlist.extract(p, {source: "pcb"}).components.map(c => [c.ref, Object.fromEntries(c.pins.map(q => [q.number, q.name]))])), named, "netlist pin names");
    const flashes = WaffleFabOutputs.analyse(p, board.id, {pourCheck: false}).layers.get("Top").filter(f => f.t === "flash");
    const plotted = {Q1: {}, Q2: {}};
    for (const f of flashes) plotted[f.ref][f.pin] = f.pinName;
    assert.deepEqual(plotted, named, "Gerber pin names");
    assert.deepEqual(WafflePinSwap.planPin(board, defs, "bQ2", "3", "4").pairs, [["3", "4"]]);
    assert.throws(() => WafflePinSwap.planPin(board, defs, "bQ1", "1", "3"), /not swap-equivalent/);
    // EAGLE connects each device's pins to the pads of the package it names, with a board and without one.
    for (const [scope, documents] of [["pair", p.documents], ["schematic alone", [sheet]]]) {
      const text = WaffleEagleExport.export({...p, documents}, {scope: "project"}, {add() {}}).files.find(f => /\.sch$/.test(f.name)).text;
      const devices = Object.fromEntries([...text.matchAll(/<device name="" package="([^"]+)">(.*?)<\/device>/gs)].map(([, pkg, body]) =>
        [pkg, Object.fromEntries([...body.matchAll(/pin="(\w)" pad="(\w+)"/g)].map(m => [m[2], m[1]]))]));
      assert.deepEqual(devices, {SOT23: named.Q1, TO252: named.Q2}, "EAGLE " + scope);
    }
    console.log("PASS 5b: a placed alternate footprint's own pin map, across netlist, Gerber, pin swap and EAGLE");
  }

  // ------------------------------------------------------------------
  // 6. P1/P2 fixes: lazy load, folder stubs, XLSX rels, File>Open, De Morgan render/box/KiCad, PCB netlist pinMap, safety caps
  // ------------------------------------------------------------------
  {
    const S = WaffleLibrarySources, D = WaffleLibraryImportDbLib;

    // 6a. Browser folder load() lazy-load for .intlib, .lbr, and .olb stubs
    const schLibInt = schBinLib([["LZ_PART", [
      "|RECORD=1|LIBREFERENCE=LZ_PART|PARTCOUNT=2|DISPLAYMODECOUNT=1|OWNERPARTID=-1|CURRENTPARTID=1",
      binaryPinFrame({part: 1, mode: 0, x: -20, y: 0, name: "A", number: "1"})
    ]]]);
    const intBytes = altiumBinary([["Version.Txt", enc("\x00\x02\x00\x00\x00")], ["SchLib/0.schlib", zlib02(schLibInt)]]);
    const lbrXml = '<?xml version="1.0"?><eagle version="9.6"><drawing><library><packages><package name="P1"><smd name="1" x="0" y="0" dx="1" dy="1" layer="1"/></package></packages><symbols><symbol name="S1"><pin name="A" x="0" y="0" length="middle"/></symbol></symbols><devicesets><deviceset name="D1" prefix="U"><gates><gate name="G$1" symbol="S1" x="0" y="0"/></gates><devices><device name="" package="P1"><connects><connect gate="G$1" pin="A" pad="1"/></connects></device></devices></deviceset></devicesets></library></drawing></eagle>';
    const olbLazyBytes = new Uint8Array(fs.readFileSync(path.join(__dirname, "../fixtures/orcad/beesafe/GU-MICROPROCESSOR.OLB")));
    const prov = S.providers.memory(new Map([
      ["Lazy.IntLib", {data: intBytes, mtime: 1}],
      ["Lazy.lbr", {data: enc(lbrXml), mtime: 1}],
      ["Lazy.OLB", {data: olbLazyBytes, mtime: 1}]
    ]));
    S.addFolder({id: "lazy-test-folder", name: "LazyFolder"});
    try {
      const scanRes = await S.scan({id: "lazy-test-folder", name: "LazyFolder"}, {provider: prov});
      const intStub = scanRes.library.defs.find(d => d.stub?.kind === "intlib");
      const lbrStub = scanRes.library.defs.find(d => d.stub?.kind === "lbr");
      const olbStub = scanRes.library.defs.find(d => d.stub?.kind === "olb");
      assert.ok(intStub && lbrStub && olbStub);
      const savedAltium = globalThis.WaffleLibraryImportAltium, savedIORead = globalThis.WaffleAltiumIO.read;
      const savedEagle = globalThis.WaffleEagleImport, savedOrcad = globalThis.WaffleOrcadImport, savedLazy = globalThis.WaffleLazy;
      const lazyCalls = [];
      try {
        globalThis.WaffleLibraryImportAltium = undefined;
        globalThis.WaffleAltiumIO.read = undefined;
        globalThis.WaffleEagleImport = undefined;
        globalThis.WaffleLazy = {
          async need(name) {
            lazyCalls.push(name);
            if (name === "WaffleImport") { globalThis.WaffleLibraryImportAltium = savedAltium; globalThis.WaffleAltiumIO.read = savedIORead; return savedAltium; }
            if (name === "WaffleImportFormats") { globalThis.WaffleEagleImport = savedEagle; globalThis.WaffleOrcadImport = savedOrcad; return globalThis.WaffleImportFormats; }
            throw Error("Unexpected lazy request: " + name);
          }
        };
        const intLoaded = await S.load(scanRes.library, intStub.id);
        const lbrLoaded = await S.load(scanRes.library, lbrStub.id);
        globalThis.WaffleOrcadImport = undefined;
        const olbLoaded = await S.load(scanRes.library, olbStub.id);
        assert.deepEqual(lazyCalls, ["WaffleImport", "WaffleImportFormats", "WaffleImportFormats"]);
        assert.ok(intLoaded.symbol.shapes.length > 0);
        assert.ok(lbrLoaded.footprint.pads.length === 1);
        assert.equal(olbLoaded.source?.kind, "orcad-olb");
        assert.ok(olbLoaded.symbol.shapes.length > 0 || olbLoaded.symbol.pins.length > 0);
      } finally {
        globalThis.WaffleLibraryImportAltium = savedAltium;
        globalThis.WaffleAltiumIO.read = savedIORead;
        globalThis.WaffleEagleImport = savedEagle;
        globalThis.WaffleOrcadImport = savedOrcad;
        globalThis.WaffleLazy = savedLazy;
      }
    } finally {
      await S.removeFolder("lazy-test-folder");
    }

    // 6b. DbLib folder-stub materialization via WaffleLibrarySources.load()
    const schText = asciiSchLib("STUB_RES", [
      "|RECORD=14|OWNERPARTID=1|LOCATION.X=-10|LOCATION.Y=-10|CORNER.X=10|CORNER.Y=10",
      "|RECORD=2|OWNERPARTID=1|PINCONGLOMERATE=24|PINLENGTH=20|LOCATION.X=-10|LOCATION.Y=0|NAME=1|DESIGNATOR=1",
      "|RECORD=2|OWNERPARTID=1|PINCONGLOMERATE=24|PINLENGTH=20|LOCATION.X=10|LOCATION.Y=0|NAME=2|DESIGNATOR=2"
    ]);
    const pcbText = asciiPcbLib("STUB_FP", [["1", -30], ["2", 30]]);
    const folderProv = S.providers.memory(new Map([
      ["Libs/Passives.SchLib", {data: enc(schText), mtime: 2}],
      ["Libs/Passives.PcbLib", {data: enc(pcbText), mtime: 2}]
    ]));
    S.addFolder({id: "dblib-stub-folder", name: "DbStubFolder"});
    try {
      const scanRes = await S.scan({id: "dblib-stub-folder", name: "DbStubFolder"}, {provider: folderProv});
      const stubDef = scanRes.library.defs.find(d => d.name === "STUB_RES");
      const stubFpDef = scanRes.library.defs.find(d => d.name === "STUB_FP");
      assert.ok(stubDef?.stub && stubFpDef?.stub, "folder entries start as stubs");
      assert.equal(stubDef.symbol.shapes.length, 0, "stub symbol shapes are initially empty");
      assert.equal(stubFpDef.footprint.pads[0].x, 0, "stub pad coordinates are initially zeroed");
      const csvRows = D.parseCsv("Part Number,Library Ref,Library Path,Footprint Ref,Footprint Path,Comment\nR_STUB,STUB_RES,Passives.SchLib,STUB_FP,Passives.PcbLib,4k7\n");
      const built = await D.buildDefinitionsAsync({rows: csvRows.rows, headers: csvRows.headers, libraries: [scanRes.library], fileName: "Stub.DbLib"});
      assert.equal(built.library.length, 1);
      const matDef = built.library[0];
      assert.ok(matDef.symbol.shapes.length > 0, "materialized DbLib symbol preserves real shapes");
      assert.ok(Math.abs(matDef.footprint.pads[0].x) > 0.5, "materialized DbLib footprint preserves real pad coordinates");
      assert.equal(matDef.source.symbol.file, "Passives.SchLib");
      assert.equal(matDef.source.footprint.file, "Passives.PcbLib");
    } finally {
      await S.removeFolder("dblib-stub-folder");
    }

    // 6c. XLSX relative relationship targets (./worksheets/sheet1.xml, /xl/..., ../worksheets/...)
    const xlsxRelBytes = zipFiles([
      ["xl/workbook.xml", '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="DotRel" sheetId="1" r:id="rId1"/><sheet name="RootRel" sheetId="2" r:id="rId2"/><sheet name="UpRel" sheetId="3" r:id="rId3"/></sheets></workbook>'],
      ["xl/_rels/workbook.xml.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="t" Target="./worksheets/sheet1.xml"/><Relationship Id="rId2" Type="t" Target="/xl/worksheets/sheet2.xml"/><Relationship Id="rId3" Type="t" Target="../worksheets/sheet3.xml"/></Relationships>'],
      ["xl/worksheets/sheet1.xml", xlsxInlineSheet([["Part Number"], ["DOT_OK"]])],
      ["xl/worksheets/sheet2.xml", xlsxInlineSheet([["Part Number"], ["ROOT_OK"]])],
      ["worksheets/sheet3.xml", xlsxInlineSheet([["Part Number"], ["UP_OK"]])]
    ]);
    assert.deepEqual(D.parseXlsx(xlsxRelBytes, {sheet: "DotRel"}).rows, [{"Part Number": "DOT_OK"}]);
    assert.deepEqual(D.parseXlsx(xlsxRelBytes, {sheet: "RootRel"}).rows, [{"Part Number": "ROOT_OK"}]);
    assert.deepEqual(D.parseXlsx(xlsxRelBytes, {sheet: "UpRel"}).rows, [{"Part Number": "UP_OK"}]);

    // 6d. File > Open selection (WaffleDesignReader.read + WaffleTranslatorRegistry.detect)
    const makeFile = (name, bytes) => ({
      name, size: bytes.length,
      slice: (start = 0, end = bytes.length) => ({async arrayBuffer() { return bytes.slice(start, end).buffer; }}),
      async arrayBuffer() { return bytes.slice().buffer; }
    });
    const prevClient = globalThis.WaffleTranslatorClient;
    globalThis.WaffleTranslatorClient = {
      pathOf: f => f.name,
      open: async f => ({name: f.name, bytes: new Uint8Array(await f.arrayBuffer())}),
      detect: async (name, bytes) => WaffleTranslatorRegistry.detect(name, bytes),
      import: async (input, opts) => WaffleTranslators.import(input, opts)
    };
    try {
      const work = {check() {}, cancelled: false};
      const ini = "[DatabaseLinks]\r\nKey=Part Number\r\n[FieldMappings]\r\nSymRef=[Library Ref]\r\nFpRef=[Footprint Ref]\r\n";
      const csvFile = makeFile("Parts.csv", enc("Part Number,SymRef,FpRef\r\nR_OPEN,STUB_RES,STUB_FP\r\n"));
      const tsvFile = makeFile("Parts.tsv", enc("Part Number\tSymRef\tFpRef\r\nR_TSV\tSTUB_RES\tSTUB_FP\r\n"));
      const dbFile = makeFile("Parts.DbLib", enc(ini));
      const schFile = makeFile("Passives.SchLib", enc(schText));
      const pcbFile = makeFile("Passives.PcbLib", enc(pcbText));
      const xlsxOpen = zipFiles([
        ["xl/workbook.xml", '<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'],
        ["xl/_rels/workbook.xml.rels", '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="./worksheets/sheet1.xml"/></Relationships>'],
        ["xl/worksheets/sheet1.xml", xlsxInlineSheet([["Part Number", "SymRef", "FpRef"], ["R_XLSX", "STUB_RES", "STUB_FP"]])]
      ]);
      const xlsxFile = makeFile("Parts.xlsx", xlsxOpen);

      const resCsv = await WaffleDesignReader.read([csvFile, dbFile, schFile, pcbFile], work, () => {});
      assert.equal(resCsv.model.library[0].name, "R_OPEN");
      const resXlsx = await WaffleDesignReader.read([xlsxFile, dbFile, schFile, pcbFile], work, () => {});
      assert.equal(resXlsx.model.library[0].name, "R_XLSX");
      const resTsv = await WaffleDesignReader.read([tsvFile, dbFile, schFile, pcbFile], work, () => {});
      assert.equal(resTsv.model.library[0].name, "R_TSV");
      assert.equal(WaffleTranslatorRegistry.detect("Parts.xlsx", xlsxOpen)?.id, "altium-dblib");
      assert.equal(WaffleTranslatorRegistry.detect("bad.xlsx", enc("not-a-zip")), null);
      await assert.rejects(WaffleDesignReader.read([makeFile("rates.csv", enc("Date,Rate\n2026-01-01,1\n"))], work, () => {}), /Choose a Waffle project/);
    } finally {
      globalThis.WaffleTranslatorClient = prevClient;
    }

    // 6e. De Morgan pin.alt filtering in pinText(), canvas objectBox(), and KiCad schematic export
    const dmMovedLib = schBinLib([["DM_MOVED", [
      "|RECORD=1|LIBREFERENCE=DM_MOVED|PARTCOUNT=2|DISPLAYMODECOUNT=2|OWNERPARTID=-1|CURRENTPARTID=1",
      binaryPinFrame({part: 1, mode: 0, x: -30, y: 0, name: "PIN_N", number: "1"}),
      binaryPinFrame({part: 1, mode: 1, x: -30, y: 200, name: "PIN_ALT", number: "1"}),
      "|RECORD=14|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|LOCATION.X=-20|LOCATION.Y=-20|CORNER.X=20|CORNER.Y=20",
      "|RECORD=14|OWNERPARTID=1|OWNERPARTDISPLAYMODE=1|LOCATION.X=-20|LOCATION.Y=180|CORNER.X=20|CORNER.Y=220"
    ]]]);
    const dmDef = WaffleAltiumIO.read("DM_Moved.SchLib", dmMovedLib).library[0];
    const dmProj = A.project("DMRender", [dmDef]);
    const dmSch = A.sheet("schematic", "Main");
    const normItem = {...A.instantiate(dmProj, dmDef, [0, 0]), alt: false};
    const altItem = {...A.instantiate(dmProj, dmDef, [100, 0]), alt: true};
    dmSch.items.push(normItem, altItem);
    const drawnText = [];
    const mockCtx = {
      save() {}, restore() {}, translate() {}, rotate() {}, scale() {},
      beginPath() {}, moveTo() {}, lineTo() {}, arc() {}, stroke() {}, fill() {},
      fillText(t) { drawnText.push(t); }, strokeStyle: "", fillStyle: "", lineWidth: 1, font: "", textAlign: "left", textBaseline: "bottom"
    };
    WaffleSchAppearance.pinText(mockCtx, normItem, dmDef, 4, false);
    assert.ok(drawnText.includes("PIN_N") && !drawnText.includes("PIN_ALT"), "normal view draws only normal pin text: " + drawnText);
    drawnText.length = 0;
    WaffleSchAppearance.pinText(mockCtx, altItem, dmDef, 4, false);
    assert.ok(drawnText.includes("PIN_ALT") && !drawnText.includes("PIN_N"), "De Morgan view draws only alt pin text: " + drawnText);
    const defsMap = new Map([[dmDef.id, dmDef]]);
    const normBox = WaffleCanvas.schematicArtwork.box(normItem, dmSch, defsMap);
    const altBox = WaffleCanvas.schematicArtwork.box(altItem, dmSch, defsMap);
    assert.ok(normBox[1] > -30 && normBox[3] < 25, "normal objectBox does not expand to moved alt pin (normBox=" + JSON.stringify(normBox) + ")");
    assert.ok(altBox[1] < -50 && normBox[1] > altBox[1] + 25, "alt objectBox covers moved alt pin (altBox=" + JSON.stringify(altBox) + ")");
    const kSchText = WaffleKiCadSchematic.exportSheet({...dmProj, documents: [dmSch]}, dmSch).content;
    assert.ok(/_0_1/.test(kSchText) && /_0_2/.test(kSchText), "KiCad symbol splits moved pin.alt into _1 and _2 body styles");
    assert.match(kSchText, /\(convert 2\)/, "placed De Morgan instance emits (convert 2)");
    const c2At = kSchText.indexOf("(convert 2)");
    const altSymBlock = kSchText.slice(c2At, kSchText.indexOf("(instances", c2At));
    assert.equal((altSymBlock.match(/\(pin "1"/g) || []).length, 1, "placed De Morgan instance emits one pin entry per active view");

    // 6f. PCB WaffleNetlist.extract resolves pinMap via A.pinForPad
    const netDef = {
      id: "def-net-map",
      name: "MAPPED_DIODE",
      prefix: "D",
      value: "DIODE",
      pinMap: {K: ["1", "2"]},
      symbol: {
        pins: [
          {number: "K", name: "KATHODE", x: -5.08, y: 0, electrical: 2},
          {number: "A", name: "ANODE", x: 5.08, y: 0, electrical: 0}
        ],
        shapes: []
      },
      footprint: {name: "PKG_MAP", pads: [rectPad("1", -2, 0), rectPad("2", -2, 1.5), rectPad("A", 2, 0)], shapes: []}
    };
    const netProj = A.project("NetMapProj", [netDef]);
    const netPcb = netProj.documents.find(d => d.kind === "pcb");
    const netPart = A.instantiate(netProj, netDef, [0, 0]);
    netPart.pinNets = {"1": "VCC", "2": "VCC", A: "GND"};
    netPcb.items.push(netPart);
    const extracted = WaffleNetlist.extract(netProj, {source: "pcb"});
    assert.deepEqual(extracted.components[0].pins, [
      {number: "1", name: "KATHODE", type: "output", net: "VCC"},
      {number: "2", name: "KATHODE", type: "output", net: "VCC"},
      {number: "A", name: "ANODE", type: "input", net: "GND"}
    ]);

    // 6g. Safety cap on DESIMPCOUNT / DATAFILECOUNT
    const cappedSchLib = asciiSchLib("CAPPED", [
      "|RECORD=2|OWNERPARTID=1|PINCONGLOMERATE=24|PINLENGTH=20|LOCATION.X=0|LOCATION.Y=0|NAME=1|DESIGNATOR=1",
      "|RECORD=44",
      "|RECORD=45|OWNERINDEX=3|MODELNAME=CAP_FP|MODELTYPE=PCBLIB|ISCURRENT=T|DATAFILECOUNT=1000000000|MODELDATAFILEENTITY0=m.ckt|MODELDATAFILEKIND0=SIM",
      "|RECORD=46|OWNERINDEX=4",
      "|RECORD=47|OWNERINDEX=5|DESINTF=1|DESIMPCOUNT=1000000000|DESIMP0=2"
    ]);
    const cappedRes = WaffleAltiumIO.read("Capped.SchLib", enc(cappedSchLib));
    assert.deepEqual(cappedRes.library[0].pinMap, {"1": ["2"]});

    console.log("PASS 6: P1/P2 fixes (lazy-load, folder stubs, XLSX rels, File>Open, De Morgan render/box/KiCad, PCB netlist pinMap, DESIMPCOUNT cap)");
  }

  // ------------------------------------------------------------------
  // 7. OrCAD Capture .OLB end-to-end: readLibrary, translators, validateDef, health, folder sources, DesignReader
  // Fixtures:
  //   - tests/fixtures/orcad/clay/SYMLIB.OLB: Clay R6 (https://github.com/ah-cog/Clay, commit 31a84237d09eb93affb9b2587ff1d5b9a2b8c6a6, MIT License)
  //   - tests/fixtures/orcad/beesafe/GU-MICROPROCESSOR.OLB: BeeSafe (https://github.com/itsBelinda/ENG5220-2020-Team13, commit 91da5e6f63bc2e210854c9a1289419084503fa7c, MIT License)
  // ------------------------------------------------------------------
  {
    const symlibBytes = new Uint8Array(fs.readFileSync(path.join(__dirname, "../fixtures/orcad/clay/SYMLIB.OLB")));
    const beeBytes = new Uint8Array(fs.readFileSync(path.join(__dirname, "../fixtures/orcad/beesafe/GU-MICROPROCESSOR.OLB")));

    const symRes = WaffleOrcadImport.readLibrary("SYMLIB.OLB", symlibBytes);
    assert.equal(symRes.documents.length, 0);
    assert.equal(symRes.library.length, 39, "SYMLIB.OLB reads 39 packages");
    assert.ok(symRes.library.every(d => d.symbol && d.state === "draft"), "SYMLIB.OLB defs have symbols and state draft");
    assert.ok(symRes.library.every(d => d.source?.kind === "orcad-olb" && d.source?.file === "SYMLIB.OLB" && d.source?.entry),
      "SYMLIB.OLB defs carry orcad-olb provenance");

    const beeRes = WaffleOrcadImport.readLibrary("GU-MICROPROCESSOR.OLB", beeBytes);
    assert.equal(beeRes.documents.length, 0);
    assert.equal(beeRes.library.length, 7, "GU-MICROPROCESSOR.OLB reads 7 packages");
    const frdm = beeRes.library.find(d => d.name === "FRDM-KL25Z-Arduino");
    assert.ok(frdm && frdm.symbol?.alternate === true, "GU-MICROPROCESSOR.OLB preserves .Convert alternate view on FRDM-KL25Z-Arduino");

    // Schema validation + library health
    for (const def of [...symRes.library, ...beeRes.library]) {
      const v = WaffleLibrary.validateDef(def);
      assert.equal(v.ok, true, `${def.name}: ${JSON.stringify(v.errors)}`);
    }
    for (const [label, defs] of [["SYMLIB.OLB", symRes.library], ["GU-MICROPROCESSOR.OLB", beeRes.library]]) {
      const h = WaffleLibraryStore.health(defs);
      assert.deepEqual(h.issues.filter(i => i.level === "error"), [], `${label} health errors`);
    }

    // WaffleTranslators.import
    const trSym = WaffleTranslators.import([{name: "SYMLIB.OLB", bytes: symlibBytes}]);
    assert.equal(trSym.model.documents.length, 0);
    assert.equal(trSym.model.library.length, 39);
    assert.ok(trSym.model.library.every(d => d.symbol && d.state === "draft"));
    const trBee = WaffleTranslators.import([{name: "GU-MICROPROCESSOR.OLB", bytes: beeBytes}]);
    assert.equal(trBee.model.documents.length, 0);
    assert.equal(trBee.model.library.length, 7);
    assert.equal(trBee.model.library.find(d => d.name === "FRDM-KL25Z-Arduino")?.symbol?.alternate, true);

    // Folder indexing, materialisation, and provenance matching
    const olbMap = new Map([
      ["SYMLIB.OLB", {data: symlibBytes, mtime: 10}],
      ["GU-MICROPROCESSOR.OLB", {data: beeBytes, mtime: 10}]
    ]);
    const scan = await WaffleLibrarySources.refresh({id: "olb-f", name: "OrcadFolder"}, WaffleLibrarySources.providers.memory(olbMap), {});
    assert.equal(scan.library.defs.length, 46, "folder scan indexes 39 + 7 .OLB symbols");
    const firstSym = symRes.library[0];
    const symStub = scan.library.defs.find(d => d.stub?.files?.[0] === "SYMLIB.OLB" && (d.stub.entry === firstSym.source.entry || d.name === firstSym.name));
    assert.ok(symStub?.stub && symStub.stub.kind === "olb", "SYMLIB.OLB folder entry is an olb stub");
    const matSym = await WaffleLibrarySources.materialise(symStub, new Map([["SYMLIB.OLB", symlibBytes]]), {}, scan.library);
    assert.equal(matSym.name, firstSym.name);
    assert.equal(matSym.source?.kind, "orcad-olb");
    assert.equal(matSym.state, "draft");
    assert.ok(matSym.symbol.shapes.length > 0 || matSym.symbol.pins.length > 0, "materialised .OLB symbol has geometry or pins");
    assert.ok(WaffleLibrarySources.matchesProvenance(scan.library, firstSym, symStub), "matchesProvenance matches readLibrary def to .OLB stub");
    assert.ok(WaffleLibrarySources.matchesProvenance(scan.library, matSym, symStub), "matchesProvenance matches materialised def to .OLB stub");

    const frdmStub = scan.library.defs.find(d => d.stub?.files?.[0] === "GU-MICROPROCESSOR.OLB" && d.name === "FRDM-KL25Z-Arduino");
    assert.ok(frdmStub?.stub && frdmStub.stub.kind === "olb");
    const matFrdm = await WaffleLibrarySources.materialise(frdmStub, new Map([["GU-MICROPROCESSOR.OLB", beeBytes]]), {}, scan.library);
    assert.equal(matFrdm.symbol?.alternate, true, "materialised FRDM-KL25Z-Arduino preserves .Convert alternate view");
    assert.ok(WaffleLibrarySources.matchesProvenance(scan.library, frdm, frdmStub), "matchesProvenance matches FRDM-KL25Z-Arduino");

    // Re-index stability: scanning SYMLIB.OLB twice from scratch produces identical deterministic stub IDs,
    // keeping libraryStatus() "current" and addFromLibrary() deduplicated.
    const scan2 = await WaffleLibrarySources.refresh({id: "olb-f", name: "OrcadFolder"}, WaffleLibrarySources.providers.memory(olbMap), {});
    assert.deepEqual(scan2.library.defs.map(d => d.id), scan.library.defs.map(d => d.id),
      "re-scanning .OLB from scratch produces identical deterministic stub IDs");
    const olbProj = A.project("OlbStatus");
    const linkedSym = WaffleLibrary.addFromLibrary(scan.library, matSym, olbProj);
    assert.equal(WaffleLibrary.libraryStatus(linkedSym, [scan2.library], olbProj).state, "current",
      "libraryStatus stays current after fresh .OLB re-scan");
    assert.equal(WaffleLibrary.addFromLibrary(scan2.library, matSym, olbProj), linkedSym,
      "addFromLibrary deduplicates after fresh .OLB re-scan");

    // Duplicate entry guard in integrated libraries: neither definition silently overwrites the other
    const origOrcadRead = WaffleOrcadImport.read;
    try {
      const dupBytes = enc("dup-olb");
      WaffleOrcadImport.read = name => ({
        documents: [],
        library: [
          {id: A.id(), name: "DUP_PART", prefix: "U", value: "V1", state: "draft", symbol: {pins: [{number: "1", name: "A", x: 0, y: 0}], shapes: []}, source: {kind: "orcad-olb", file: name, entry: "DUP_PART"}},
          {id: A.id(), name: "DUP_PART", prefix: "U", value: "V2", state: "draft", symbol: {pins: [{number: "1", name: "A", x: 0, y: 0}, {number: "2", name: "B", x: 0, y: 2.54}], shapes: []}, source: {kind: "orcad-olb", file: name, entry: "DUP_PART"}}
        ]
      });
      const dupMap = new Map([["Dup.OLB", {data: dupBytes, mtime: 1}]]);
      const dScan1 = await WaffleLibrarySources.refresh({id: "dup-olb-f", name: "DupFolder"}, WaffleLibrarySources.providers.memory(dupMap), {});
      const dScan2 = await WaffleLibrarySources.refresh({id: "dup-olb-f", name: "DupFolder"}, WaffleLibrarySources.providers.memory(dupMap), {});
      assert.equal(dScan1.library.defs.length, 2);
      assert.equal(new Set(dScan1.library.defs.map(d => d.id)).size, 2, "duplicate entries receive distinct deterministic IDs");
      assert.deepEqual(dScan2.library.defs.map(d => d.id), dScan1.library.defs.map(d => d.id), "duplicate entry IDs are stable across rescans");
      const dupMat0 = WaffleLibrarySources.materialise(dScan1.library.defs[0], new Map([["Dup.OLB", dupBytes]]), {}, dScan1.library);
      const dupMat1 = WaffleLibrarySources.materialise(dScan1.library.defs[1], new Map([["Dup.OLB", dupBytes]]), {}, dScan1.library);
      assert.deepEqual([dupMat0.value, dupMat1.value], ["V1", "V2"], "duplicate entries materialise to their own definitions");
    } finally {
      WaffleOrcadImport.read = origOrcadRead;
    }

    // File > Open selection (WaffleDesignReader.read)
    const makeFile = (name, bytes) => ({
      name, size: bytes.length,
      slice: (start = 0, end = bytes.length) => ({async arrayBuffer() { return bytes.slice(start, end).buffer; }}),
      async arrayBuffer() { return bytes.slice().buffer; }
    });
    const prevClient = globalThis.WaffleTranslatorClient;
    globalThis.WaffleTranslatorClient = {
      pathOf: f => f.name,
      open: async f => ({name: f.name, bytes: new Uint8Array(await f.arrayBuffer())}),
      detect: async (name, bytes) => WaffleTranslatorRegistry.detect(name, bytes),
      import: async (input, opts) => WaffleTranslators.import(input, opts)
    };
    try {
      const work = {check() {}, cancelled: false};
      const readSym = await WaffleDesignReader.read([makeFile("SYMLIB.OLB", symlibBytes)], work, () => {});
      assert.equal(readSym.model.library.length, 39, "WaffleDesignReader.read imports SYMLIB.OLB");
      const readBee = await WaffleDesignReader.read([makeFile("GU-MICROPROCESSOR.OLB", beeBytes)], work, () => {});
      assert.equal(readBee.model.library.length, 7, "WaffleDesignReader.read imports GU-MICROPROCESSOR.OLB");
      await assert.rejects(
        WaffleDesignReader.read([makeFile("bad.olb", enc("not a compound file"))], work, () => {}),
        /not an OrCAD Capture library/i
      );
    } finally {
      globalThis.WaffleTranslatorClient = prevClient;
    }

    console.log("PASS 7: OrCAD Capture .OLB import, validateDef, health, folder indexing/materialise/provenance, and File>Open");
  }
}

require("../support/async-suite.cjs")(run);
