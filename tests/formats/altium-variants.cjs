"use strict";
// Altium project variants ([ProjectVariantN] in .PrjPcb): import, reconciliation matching
// (UniqueId -> altiumSourceId with multi-channel Designator disambiguation, fallback ref),
// Kind=0/1/2 + ParamVariation + =Param resolution, Format-2 persistence, BOM parity,
// assemble()/adoptIdentities() wiring, and .PrjPcb export -> re-import round-trip.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of [
  "model", "parts", "sch-objects", "hierarchy", "board-shape", "board-shape-sources", "stackup",
  "net-intent", "signals", "altium-rules", "query", "component-classes", "rules", "project-rules",
  "pcb-pours", "pcb-appearance", "pcb-text-rich", "pcb-text", "pcb-draw", "designator-place",
  "altium-ids", "source-file", "sch-import", "pcb-import", "library-import-altium", "sexpr", "import-formats",
  "import-kicad", "import-eagle", "sch-appearance", "import-link", "io", "altium-rule-conversion", "import-rules",
  "variants", "zip", "bom", "sch-curves", "schematic-output", "altium-export",
  "polygon-pour", "format-2-codec", "format-2-units", "format-2-values", "format-2-model",
  "translator-table", "translator-registry", "translator-provenance", "translator-adapters", "translators",
  "packages/translator-worker/import-worker-client"
]) require(appFile(name + ".js"));

const A = Waffle, V = WaffleVariants, B = WaffleBOM, T = WaffleTranslators, X = WaffleAltiumExport;
const F = WaffleFormat2, M = WaffleFormat2Model, P = WaffleTranslatorProvenance;
const REPORTS = require("../support/altium-reports.cjs");
const encoded = (name, text) => ({name, bytes: new TextEncoder().encode(text)});
const readFile = (dir, name) => ({name, bytes: new Uint8Array(fs.readFileSync(path.join(dir, name)))});

// ---------------------------------------------------------------- 1. PiDP-11 Format-2 + BOM parity
{
  const fixture = path.join(__dirname, "../fixtures/altium/pidp11-io-expander");
  const files = ["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"].map(n => readFile(fixture, n));
  const imported = T.import(files);
  A.validate(imported.model);
  V.validate(imported.model.variants);
  assert.equal(imported.model.variants.length, 1);
  const defVar = imported.model.variants[0];
  assert.equal(defVar.name, "Default");
  assert.ok(imported.provenance.identityBindings.some(row => row[0].includes('"variant"') && row[1] === defVar.id));
  const repeated = T.import(files, {identityBindings: imported.provenance.identityBindings});
  assert.equal(repeated.model.variants[0].id, defVar.id);
  const independent = T.import(files);
  assert.notEqual(independent.model.variants[0].id, defVar.id);
  const resolved = V.resolve(imported.model, defVar.id);
  const unfittedRefs = Object.values(resolved).filter(r => !r.fitted).map(r => r.ref).sort();
  assert.deepEqual(unfittedRefs, ["A0", "A1", "A2", "J2", "R2", "R3"]);

  const vRow = imported.report.kinds.find(r => r.kind === "Assembly variant");
  assert.deepEqual({kept: vRow.kept, approximated: vRow.approximated, dropped: vRow.dropped}, {kept: 1, approximated: 0, dropped: 0});
  const settingsRow = imported.report.kinds.find(r => r.kind === "Project settings");
  assert.ok(!settingsRow?.references?.some(r => /^ProjectVariant\d+$/i.test(r.source?.object || "")));

  // Round-trip through Format-2 manifest & member files
  const saved = M.fromEditor(imported, {entryDocument: imported.model.documents[0].id});
  const mem = new Map(saved.files.map(f => [f.path, F.serialize(f.file)]));
  const root = M.manifest(F.parse(mem.get(saved.manifestPath), {kind: "project"}));
  const reopened = {...root.project, documents: [], library: []};
  for (const ref of root.members) {
    const parsed = F.parse(mem.get(ref.path), {kind: ref.kind, id: ref.id});
    if (ref.kind === "library") reopened.library.push(M.library(parsed));
    else reopened.documents.push(M.document(parsed, {name: ref.name}));
  }
  V.validate(reopened.variants);
  assert.deepEqual(reopened.variants, imported.model.variants);

  // BOM matches Altium's reference BOM on the reopened Format-2 project
  const refBom = REPORTS.reference().bom.rows;
  const head = refBom.findIndex(r => r.includes("Quantity") && r.includes("Manufacturer Part Number"));
  const col = name => refBom[head].indexOf(name);
  const bom = B.build(B.collect(reopened, {variant: "Default"}));
  const byMpn = new Map();
  for (const row of bom.rows || bom) {
    const mpn = String(row.values.mpn ?? "");
    byMpn.set(mpn, (byMpn.get(mpn) || 0) + row.parts.length);
  }
  const expected = new Map();
  for (const r of refBom.slice(head + 1)) {
    if (!/^\d+$/.test(r[col("Quantity")])) continue;
    const mpn = r[col("Manufacturer Part Number")];
    if (["DK-1241", "10024", "06722", "3M 4910 0.5\" X 1\"-25", "MTO", "10129379-904003BLF", "S-1291", "S-8032", "S-16986", "S-22402"].includes(mpn)) continue;
    expected.set(mpn, +r[col("Quantity")]);
  }
  assert.equal(byMpn.size, expected.size);
  for (const [mpn, qty] of expected) assert.equal(byMpn.get(mpn), qty, "BOM qty for " + mpn);
}

// ---------------------------------------------------------------- 2. Kind 0/1/2, =Param, hierarchical UID, multi-channel, standalone params, security & merge
{
  const schText = [
    "|HEADER=Protel for Windows - Schematic Capture Binary File Version 5.0",
    "|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial|SHEETSTYLE=0",
    "|RECORD=1|LIBREFERENCE=Res|COMPONENTDESCRIPTION=Base R|PARTCOUNT=2|DISPLAYMODECOUNT=1|CURRENTPARTID=1|LOCATION.X=100|LOCATION.Y=100|UNIQUEID=UIDR1AAA|DESIGNITEMID=Res",
    "|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|ELECTRICAL=4|PINCONGLOMERATE=8|PINLENGTH=10|LOCATION.X=100|LOCATION.Y=100|NAME=1|DESIGNATOR=1",
    "|RECORD=34|OWNERINDEX=1|OWNERPARTID=-1|TEXT=R1|NAME=Designator",
    "|RECORD=41|OWNERINDEX=1|OWNERPARTID=-1|TEXT=10k|NAME=Comment",
    "|RECORD=41|OWNERINDEX=1|OWNERPARTID=-1|TEXT=BaseCapVal|NAME=BaseNote",
    "|RECORD=1|LIBREFERENCE=Cap|COMPONENTDESCRIPTION=Base C|PARTCOUNT=2|DISPLAYMODECOUNT=1|CURRENTPARTID=1|LOCATION.X=200|LOCATION.Y=100|UNIQUEID=UIDC1BBB|DESIGNITEMID=Cap",
    "|RECORD=2|OWNERINDEX=6|OWNERPARTID=1|ELECTRICAL=4|PINCONGLOMERATE=8|PINLENGTH=10|LOCATION.X=200|LOCATION.Y=100|NAME=1|DESIGNATOR=1",
    "|RECORD=34|OWNERINDEX=6|OWNERPARTID=-1|TEXT=C1|NAME=Designator",
    "|RECORD=41|OWNERINDEX=6|OWNERPARTID=-1|TEXT=100nF|NAME=Comment",
    "|RECORD=1|LIBREFERENCE=Res|COMPONENTDESCRIPTION=Base R2|PARTCOUNT=2|DISPLAYMODECOUNT=1|CURRENTPARTID=1|LOCATION.X=300|LOCATION.Y=100|UNIQUEID=UIDR2CCC|DESIGNITEMID=Res",
    "|RECORD=2|OWNERINDEX=10|OWNERPARTID=1|ELECTRICAL=4|PINCONGLOMERATE=8|PINLENGTH=10|LOCATION.X=300|LOCATION.Y=100|NAME=1|DESIGNATOR=1",
    "|RECORD=34|OWNERINDEX=10|OWNERPARTID=-1|TEXT=R2|NAME=Designator",
    "|RECORD=41|OWNERINDEX=10|OWNERPARTID=-1|TEXT=1k|NAME=Comment",
    "|RECORD=1|LIBREFERENCE=Res|COMPONENTDESCRIPTION=Base R3|PARTCOUNT=2|DISPLAYMODECOUNT=1|CURRENTPARTID=1|LOCATION.X=400|LOCATION.Y=100|UNIQUEID=UIDR3DDD|DESIGNITEMID=Res",
    "|RECORD=2|OWNERINDEX=14|OWNERPARTID=1|ELECTRICAL=4|PINCONGLOMERATE=8|PINLENGTH=10|LOCATION.X=400|LOCATION.Y=100|NAME=1|DESIGNATOR=1",
    "|RECORD=34|OWNERINDEX=14|OWNERPARTID=-1|TEXT=R3|NAME=Designator",
    "|RECORD=41|OWNERINDEX=14|OWNERPARTID=-1|TEXT=4.7k|NAME=Comment"
  ].join("\n");

  const prjText = [
    "[Design]",
    "Version=1.0",
    "[Document1]",
    "DocumentPath=Sheet.SchDoc",
    "[ProjectVariant1]",
    "UniqueID=VAR-1",
    "Description=PowerStage",
    "AllowFabrication=1",
    "Variation1=Designator=R1|UniqueId=\\SHEET1\\UIDR1AAA|Kind=2|AlternatePart==Resistance",
    "Variation2=Designator=C1|UniqueId=\\SHEET1\\UIDC1BBB|Kind=1|AlternatePart=",
    "Variation3=Designator=R2|UniqueId=\\SHEET1\\UIDR2CCC|Kind=0|AlternatePart=",
    "Variation4=Designator=R3|UniqueId=|Kind=2|AlternatePart=",
    "ParamVariation1=ParameterName=Comment|VariantValue==Resistance",
    "ParamDesignator1=R1",
    "ParamVariation2=ParameterName=Resistance|VariantValue=22k",
    "ParamDesignator2=R1",
    "ParamVariation3=ParameterName=__proto__|VariantValue=polluted",
    "ParamDesignator3=R1",
    "ParamVariation4=ParameterName=constructor|VariantValue=bad",
    "ParamDesignator4=R1",
    "ParamVariation5=ParameterName=Supplier|VariantValue=ACME",
    "ParamDesignator5=R2",
    "[ProjectVariant2]",
    "Description=",
    "Variation1=Designator=R1|UniqueId=\\UIDR1AAA|Kind=2|AlternatePart==BaseNote",
    "ParamVariation1=ParameterName=Tolerance|VariantValue=0.5%",
    "ParamDesignator1=R1",
    "ParamVariation2=ParameterName=Note|VariantValue=Standalone",
    "ParamDesignator2=R3",
    "ParamUniqueId2=\\UIDR3DDD"
  ].join("\n");

  const res = T.import([encoded("Test.PrjPcb", prjText), encoded("Sheet.SchDoc", schText)]);
  A.validate(res.model);
  V.validate(res.model.variants);
  assert.equal(({}).polluted, undefined);
  assert.equal(res.model.variants.length, 2);
  const [v1, v2] = res.model.variants;
  assert.equal(v1.name, "PowerStage");
  assert.equal(v2.name, "Variant 2");
  const keyOfRef = r => {
    const item = res.model.documents[0].items.find(i => i.kind === "part" && i.ref === r);
    return item.link || item.id;
  };
  assert.deepEqual(v1.parts[keyOfRef("R1")], {alternate: {value: "22k", params: {Resistance: "22k"}}});
  assert.deepEqual(v1.parts[keyOfRef("C1")], {fitted: false});
  assert.deepEqual(v1.parts[keyOfRef("R2")], {fitted: true, params: {Supplier: "ACME"}});
  assert.deepEqual(v1.parts[keyOfRef("R3")], {fitted: true}); // Kind=2 with neither value nor params
  assert.deepEqual(v2.parts[keyOfRef("R1")], {alternate: {value: "BaseCapVal", params: {Tolerance: "0.5%"}}});
  assert.deepEqual(v2.parts[keyOfRef("R3")], {params: {Note: "Standalone"}});

  // Multi-channel disambiguation when two parts share altiumSourceId, plus unmatched fidelity & pre-existing merge
  const multiProj = A.clone(res.model);
  const sheet = multiProj.documents[0];
  const r1Item = sheet.items.find(i => i.kind === "part" && i.ref === "R1");
  const ch1 = {...A.clone(r1Item), id: A.id(), link: A.id(), ref: "R1_CH1", altiumSourceId: r1Item.altiumSourceId};
  const ch2 = {...A.clone(r1Item), id: A.id(), link: A.id(), ref: "R1_CH2", altiumSourceId: r1Item.altiumSourceId};
  sheet.items.push(ch1, ch2);
  const sinkRows = [];
  const sink = {add: (k, s, src, reason) => sinkRows.push({k, s, src, reason})};
  const out = WaffleImportLink.applyVariants(multiProj, {
    name: "Test",
    variants: [{
      name: "PowerStage", // collides case-insensitively with existing v1 -> deduplicated
      variations: [
        {designator: "r1_ch2", uniqueId: "\\CH2\\UIDR1AAA", kind: 1, alternatePart: ""},
        {designator: "MISSING99", uniqueId: "\\NOPE", kind: 1, alternatePart: ""}
      ],
      paramVariations: []
    }]
  }, sink, "Test.PrjPcb");
  assert.equal(out.variants, 1);
  assert.equal(out.unmatched, 1);
  const added = multiProj.variants[2];
  assert.equal(added.name, "PowerStage 2");
  assert.deepEqual(added.parts[ch2.link], {fitted: false});
  assert.equal(added.parts[ch1.link], undefined);
  assert.equal(sinkRows[0].s, "approximated");
  assert.match(sinkRows[0].reason, /MISSING99/);
  V.validate(multiProj.variants);

  // Empty/null-only manifest.variants with WaffleVariants loaded does not throw
  const nullVarProj = A.project("Test");
  const nullRes = WaffleImportLink.applyVariants(nullVarProj, {name: "Test", variants: [null]});
  assert.equal(nullRes.variants, 0);
  assert.equal(nullVarProj.variants, undefined);

  // Mixed-case parameter precedence in =Param resolution (item.parameters overrides def.parameters regardless of case)
  const caseDef = {id: "case-def", name: "CaseR", parameters: {Resistance: "10k"}, symbol: {pins: [], shapes: []}};
  const caseProj = A.project("CasePrecedence", [caseDef]);
  const caseItem = {id: "case-r1", kind: "part", def: caseDef.id, ref: "R1", value: "10k", x: 0, y: 0, parameters: {resistance: "4.7k"}};
  caseProj.documents[0].items.push(caseItem);
  WaffleImportLink.applyVariants(caseProj, {
    name: "CasePrecedence",
    variants: [{name: "MixedCase", variations: [{designator: "R1", uniqueId: "", kind: 2, alternatePart: "=RESISTANCE"}], paramVariations: []}]
  });
  assert.deepEqual(caseProj.variants[0].parts["case-r1"], {alternate: {value: "4.7k"}});
}

// ---------------------------------------------------------------- 3. WaffleImport.assemble & adoptIdentities
{
  const fixture = path.join(__dirname, "../fixtures/altium/pidp11-io-expander");
  const files = ["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"].map(n => readFile(fixture, n));
  const read = files.map(f => WaffleAltiumIO.read(f.name, f.bytes));
  const assembled = WaffleImport.assemble(read, files, A.project("Open"), null, false);
  assert.equal(assembled.after.variants.length, 1);
  assert.equal(assembled.after.variants[0].name, "Default");
  assert.equal(Object.keys(assembled.after.variants[0].parts).length, 6);

  // adoptIdentities on a project that already has variants + activeVariant
  const proj = A.project("PreVariants");
  proj.variants = [{id: "legacy-var-1", name: "Lite", parts: {}}];
  proj.activeVariant = "legacy-var-1";
  const prov = {version: 1, files: [{name: "P.waffle", sha256: "abc", documents: proj.documents.map(d => d.id), library: []}]};
  P.adoptIdentities(proj, prov);
  assert.ok(WaffleUUID.isV7(proj.variants[0].id));
  assert.notEqual(proj.variants[0].id, "legacy-var-1");
  assert.equal(proj.activeVariant, proj.variants[0].id);
}

// ---------------------------------------------------------------- 4. .PrjPcb export -> re-import round-trip
{
  const baseDef = A.clone(WaffleParts.example().library.find(d => d.id === "std-r"));
  Object.assign(baseDef, {description: "10k 0603", parameters: {MPN: "RES-10K"}});
  const altDef = {...A.clone(baseDef), id: "alt-res", value: "20k", description: "20k 0603", parameters: {MPN: "RES-20K"}};
  const project = A.project("Variant Roundtrip", [baseDef, altDef]);
  const [sheet, board] = project.documents;
  for (const [n, ref] of [[1, "R1"], [2, "R2"], [3, "R3"], [4, "R4"]]) {
    const inst = A.instantiate(project, baseDef, [n * 10, 10], 0, {ref, link: "link-" + ref});
    sheet.items.push(inst);
    board.items.push({...inst, id: A.id(), layer: "Top"});
  }
  project.variants = [
    {id: "v-a", name: "Build A", parts: {
      "link-R1": {fitted: false},
      "link-R2": {fitted: true, params: {Note: "Keep"}},
      "link-R3": {alternate: {def: altDef.id, value: "20k 0.1%", params: {Tolerance: "0.1%"}}},
      "link-R4": {params: {Custom: "ABC"}}
    }},
    {id: "v-b", name: "Empty Variant", parts: {}}
  ];
  A.validate(project);
  V.validate(project.variants);

  const exported = X.exportProject(project);
  const prjFile = exported.files.find(f => /\.prjpcb$/i.test(f.name));
  assert.match(prjFile.content, /\[ProjectVariant1\]/);
  assert.match(prjFile.content, /\[ProjectVariant2\]/);

  const reimported = T.import(exported.files.map(f => ({name: f.name, bytes: f.bytes})));
  A.validate(reimported.model);
  V.validate(reimported.model.variants);
  assert.equal(reimported.model.variants.length, 2);
  const [ra, rb] = reimported.model.variants;
  assert.equal(ra.name, "Build A");
  assert.equal(rb.name, "Empty Variant");
  assert.deepEqual(rb.parts, {});

  const keyFor = ref => {
    const item = reimported.model.documents.find(d => d.kind === "schematic").items.find(i => i.kind === "part" && i.ref === ref);
    return item.link || item.id;
  };
  assert.deepEqual(ra.parts[keyFor("R1")], {fitted: false});
  assert.deepEqual(ra.parts[keyFor("R2")], {fitted: true, params: {Note: "Keep"}});
  assert.deepEqual(ra.parts[keyFor("R3")], {alternate: {value: "20k 0.1%", params: {Description: "20k 0603", MPN: "RES-20K", Tolerance: "0.1%"}}});
  assert.deepEqual(ra.parts[keyFor("R4")], {params: {Custom: "ABC"}});

  const bomOut = B.collect(reimported.model, {variant: "Build A"});
  assert.ok(!bomOut.parts.some(p => p.ref === "R1"));
  assert.equal(bomOut.parts.find(p => p.ref === "R3").mpn, "RES-20K");
}

console.log("PASS altium-variants: PiDP-11 Format-2/BOM, Kind=0/1/2/=Param/hierarchical/multi-channel, security, assemble/provenance, and PrjPcb round-trip");
