"use strict";
// Public PiDP-11 source and the shipping writer output are independent checks on
// the adapter. The native original, encoded ASCII, KiCad UUIDs and companion
// files must survive the registry/worker boundary without re-serializing them.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for (const name of ["model","parts","sch-objects","hierarchy","board-shape","board-shape-sources","stackup","net-intent","signals","altium-rules",
  "query","component-classes","rules","pcb-pours","pcb-appearance","pcb-text-rich","pcb-text","pcb-draw","designator-place",
  "altium-ids","source-file","sch-import","pcb-import","sch-patch","pcb-patch","source-copy","sexpr","import-kicad","import-link","io",
  "zip","altium-export","kicad-export","kicad-schematic","component-families","library-store","library-panel","netlist",
  "translator-provenance","translator-exports"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));

for (const name of ["translator-table", "translator-registry", "translator-worker-modules"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
const A = Waffle, X = WaffleTranslatorExports, P = WaffleTranslatorProvenance;
const file = (name,text) => ({name,bytes:Buffer.from(text)});
function run(id, direction, value, options = {}) {
  // Exercise the direct adapter with the same optional modules as its registered worker.
  for (const root of WaffleTranslatorRegistry.get(id).modules[direction]) {
    for (const name of WaffleTranslatorWorkerModules[root]) require(require("../support/app-source-paths.cjs").appFile(name));
  }
  const rows = [], notes = [];
  const fidelity = {add:(kind,status,source,reason,count=1) => {
    assert.ok(source.file && source.object !== "undefined"); rows.push({kind,status,source,reason,count});
  },note:s => notes.push(s)};
  return {...X[id][direction](value,options,fidelity),rows,notes};
}
const fixture = path.join(__dirname,"../fixtures/altium/pidp11-io-expander");
{
  const source=A.project("Connector shapes"),doc=source.documents[0];
  source.documents=[doc];
  for (const [n,io] of [undefined,"unspecified","input","output","bidirectional"].entries()) {
    doc.items.push({id:"connector-"+n,kind:"offsheet",text:"REPEATED",x:n*3,y:4,...(io?{io}:{})});
  }
  const saved=JSON.stringify(source);
  const altium=run("altium","export",source,{scope:"document",documentId:doc.id});
  const drops=altium.rows.filter(r=>r.kind==="Off-sheet connector direction");
  assert.deepEqual(drops.map(r=>r.source.object),[2,3,4].map(n=>doc.id+"/connector-"+n));
  assert.ok(drops.every(r=>r.status==="dropped"&&r.source.file===doc.name&&r.reason.includes("REPEATED")));
  assert.deepEqual(altium.rows.filter(r=>r.kind==="offsheet").map(r=>r.status),["kept","kept","approximated","approximated","approximated"]);
  const kicad=run("kicad","export",source,{scope:"document",documentId:doc.id});
  assert.ok(kicad.rows.filter(r=>r.kind==="offsheet").every(r=>r.status==="kept"));
  assert.equal(JSON.stringify(source),saved);
}
{
  // A hidden power pin off the net named after it (wired elsewhere or via connectTo) is written passive, and its part says so.
  const source=A.project("Hidden power"),doc=source.documents[0];
  source.documents=[doc];
  source.library.push({id:"ldo",name:"LDO",prefix:"U",value:"LDO",symbol:{shapes:[],pins:[{x:-2.54,y:0,number:"1",name:"VIN",electrical:7,hidden:true,connectTo:"+5V"}]},footprint:null});
  doc.items.push({id:"u1",kind:"part",def:"ldo",ref:"U1",value:"LDO",x:0,y:0,angle:0});
  const kicad=run("kicad","export",source,{scope:"document",documentId:doc.id}), row=kicad.rows.find(r=>r.kind==="part");
  assert.equal(row.status,"approximated");assert.match(row.reason,/Hidden power pins .* KiCad passive/);
  assert.match(kicad.files[0].text,/\(pin passive line [^\n]* hide \(name "VIN"/);
}
const name = "PiDP11IOExpander", sch = file(name + ".SchDoc",fs.readFileSync(path.join(fixture,name + ".SchDoc")));
const board = file(name + ".PcbDoc",fs.readFileSync(path.join(fixture,name + ".PcbDoc")));
const p = A.project(name); p.documents = []; p.library = [];
const provenance = {version:1,files:[]};
for (const f of [sch,board]) {
  const read = WaffleIO.read(f.name,f.bytes);
  p.documents.push(...read.documents); p.library.push(...read.library);
  provenance.files.push({...f,sha256:WaffleSourceFile.sha256(f.bytes),documents:read.documents.map(d => d.id),library:read.library.map(d => d.id)});
}
const legacy = A.clone(p);
P.separate(p,provenance);
const sheetId = p.documents[0].id, boardId = p.documents[1].id;
for (const [index,f] of [sch,board].entries()) {
  const opts = {documentId:p.documents[index].id,original:f,provenance};
  const model = A.clone(p);
  for (const doc of model.documents) doc.netScope = "automatic";
  const result = run("altium-source-copy","export",model,opts);
  assert.deepEqual(Buffer.from(result.files[0].bytes),f.bytes);
  assert.equal(result.details.sourceSha256,WaffleSourceFile.sha256(f.bytes));
  assert.deepEqual(result.details.records,[]);
  assert.ok(result.rows.some(r => r.source.file === f.name && r.status === "kept"));
  assert.throws(() => run("altium-source-copy","export",p,{...opts,original:{...f,bytes:new Uint8Array(9)}}),/digest|differ|SHA-256/);
}
const legacyLink = A.clone(legacy);
delete legacyLink.documents[0].sourceSha256;
for (const item of legacyLink.documents[0].items) { delete item.schSource; delete item.sourceRecord; }
const proposal = run("altium-source-copy","export",legacyLink,{documentId:sheetId,original:sch});
assert.equal(proposal.files.length,0); assert.ok(proposal.details.binding.sha256);
const ascii = run("altium","export",p,{provenance});
const control = WaffleAltiumExport.exportProject(legacy);
assert.deepEqual(ascii.files.map(f => f.name),control.files.map(f => f.name));
assert.deepEqual(ascii.files.map(f => Buffer.from(f.bytes)),control.files.map(f => Buffer.from(f.bytes)));
assert.ok(ascii.files.some(f => /\.step$/i.test(f.name)));
assert.ok(ascii.rows.some(r => r.kind === "part" && r.source.file === board.name));
const pcb = ascii.files.find(f => f.name.endsWith(".PcbDoc")), reopened = WaffleIO.read(pcb.name,pcb.bytes);
assert.equal(reopened.documents[0].items.filter(i => i.kind === "part").length,23);
assert.throws(() => run("altium-source-copy","export",{...p,documents:reopened.documents,library:reopened.library},
  {documentId:reopened.documents[0].id,original:board}),/ASCII/);
const justBoard = run("altium","export",p,{provenance,scope:"document",documentId:boardId});
assert.deepEqual(justBoard.files.map(f => f.name),ascii.files.filter(f => /\.pcbdoc$|\.step$/i.test(f.name)).map(f => f.name));
assert.deepEqual(justBoard.files[0].bytes,pcb.bytes);
assert.deepEqual(WaffleKiCad.exportProject(legacy).files.map(f => [f.name,f.content]),
  run("kicad","export",p,{provenance}).files.map(f => [f.name,f.text]));
assert.throws(() => run("kicad","export",p,{documentId:"absent"}),/existing/);
const another = A.clone(p);
another.documents.push({...A.sheet("pcb","Second"),items:[]});
assert.ok(run("kicad","export",another,{provenance}).rows.some(r => r.kind === "PCB document" && r.status === "dropped"));
assert.equal(run("kicad","export",another,{scope:"documents",provenance}).files.filter(f => /\.kicad_pcb$/.test(f.name)).length,2);
const repeated = WaffleParts.example(), firstBoard = repeated.documents.find(d => d.kind === "pcb");
repeated.documents.push({...A.clone(firstBoard),id:"secondary-board"});
const multi = run("kicad","export",repeated,{scope:"documents"});
const originalName = WaffleKiCad.nameFor(firstBoard.name,"");
assert.ok(multi.files.some(f => f.name === originalName + "-2.kicad_pcb"));
assert.equal(JSON.parse(multi.files.find(f => f.name === originalName + "-2.kicad_pro").text).meta.filename,originalName + "-2.kicad_pro");
assert.equal(new Set(multi.files.map(f => f.name)).size,multi.files.length);
const primary = run("kicad","export",repeated,{documentId:firstBoard.id,primaryOnly:true});
assert.deepEqual(primary.files.map(f => f.name),[originalName + ".kicad_pcb"]);
assert.ok(primary.rows.some(r => r.kind === "Rule companion" && r.status === "dropped"));
assert.ok(primary.rows.some(r => r.kind === "Design rule" && r.status === "dropped"));
assert.ok(ascii.rows.some(r => r.kind === "polygon" && r.status === "kept"));
assert.ok(ascii.rows.filter(r => r.kind === "Source design rule").length > 15);
assert.ok(ascii.rows.some(r => r.kind === "STEP body" && r.status === "approximated"));
const sample = WaffleParts.example(), sheet = sample.documents.find(d => d.kind === "schematic");
sheet.items.push({id:"retained-logo-ref",kind:"image",x:1,y:1,w:2,h:2});
for (const id of ["kicad","altium"]) {
  const r = run(id,"export",sample,{documentId:sheet.id});
  assert.ok(r.rows.some(e => e.kind === "image" && e.status === "dropped" && e.source.object.includes("retained-logo-ref")));
  assert.ok(r.rows.some(e => e.kind === "wire" && e.status === "kept"));
}
const project = WaffleParts.example();
for (const format of ["kicad","protel","csv"]) {
  const id = "netlist-" + format, result = run(id,"export",project);
  const f = file(result.files[0].name,result.files[0].text), parsed = WaffleNetlist.parse(f.bytes.toString());
  const imported = run(id,"import",[f]);
  const again = run(id,"export",imported.model,{provenance:imported.provenance});
  const netSig = n => n.nets.map(t => [t.name,t.nodes.map(v => v.ref + "/" + v.pin).sort()]);
  assert.deepEqual(netSig(WaffleNetlist.parse(again.files[0].text)),netSig(parsed),"retained connectivity " + id);
  assert.equal(result.details.connections,parsed.nets.reduce((n,x) => n+x.nodes.length,0));
  assert.equal(imported.provenance.netlist.components,parsed.components.length);
  assert.equal(imported.provenance.files[0].sha256,WaffleSourceFile.sha256(f.bytes));
  const already = run(id,"import",[f],{project:imported.model});
  assert.equal(already.provenance.netlist.components,0);
  assert.ok(!already.provenance.fields.some(r => imported.model.library.some(def => def.id === r.id)));
}
const one = run("netlist-csv","import",[file("One.csv","Net,Designator,Pin,Pin Name\nsolo,R1,1,In\n")]);
assert.ok(one.rows.some(r => r.kind === "Pin connection" && r.status === "dropped" && r.source.object === "solo/R1/1"));
assert.ok(one.rows.some(r => r.kind === "Symbol geometry" && r.status === "approximated" && r.source.object === "R1"));
const badRows = run("netlist-csv","import",[file("Rows.csv","Net,Designator,Pin\n\nN,ZX1,\nN,ZX1,1\nN,ZX2,1\nV,ZX1,1\n")]);
assert.deepEqual(badRows.rows.filter(r => r.kind === "Pin connection" && r.status === "dropped").map(r => r.source.object),["CSV record 3","V/ZX1/1"]);
const badNode = run("netlist-protel","import",[file("Incomplete.net","[\nR1\n]\n(\nN\nR1-1\nmissing-pin\n)\n")]);
assert.ok(badNode.rows.some(r => r.kind === "Pin connection" && r.status === "dropped" && r.source.object === "N/missing-pin"));
const def = A.clone(project.library.find(d => d.footprint));
def.source = {kind:"kicad-symbol",file:"example.kicad_sym",attribution:{credit:"Fixture contributors",licence:"CC0",author:"Fixture author"}};
const step = fs.readFileSync(path.join(__dirname,"../fixtures/mcad/tray.step"),"utf8");
def.model3d = {file:"/fixture/authoring/main.step",stepText:step};
def.footprint.model3d = {file:"C:\\fixture\\authoring\\footprint.step",stepText:step,offset:[1,2,3]};
def.rev = 4;
const relative = {...A.clone(def),id:"relative",model3d:{file:"assets/relative.step",stepText:step}};
const external = {...A.clone(def),id:"external",model3d:{file:"/fixture/external/reference.step"}};
const lib = A.project("Portable",[def,relative,external]);
lib.documents = []; WaffleLibraryStore.hoistAll(lib);
const originalProject = JSON.stringify(lib);
const portable = run("waffle-library","export",lib,{library:{id:"L",name:"Portable",description:"test",tombstones:[{id:"old",rev:3}]}});
const raw = JSON.parse(portable.files[0].text);
assert.deepEqual(raw.defs[0].source,def.source);
assert.deepEqual(raw.defs[0].model3d,{file:"main.step",stepText:step});
assert.deepEqual(raw.defs[0].footprint.model3d,{file:"footprint.step",stepText:step,offset:[1,2,3]});
assert.deepEqual(raw.defs[1].model3d,relative.model3d);
assert.deepEqual(raw.defs[2].model3d,external.model3d);
assert.deepEqual([raw.id,raw.defs[0].id,raw.defs[0].rev],["L",def.id,4]);
assert.equal(JSON.stringify(lib),originalProject);
assert.throws(() => run("waffle-library","export",{...lib,blobs:{} }),/referenced STEP data/);
const broken = {...raw,defs:[{id:def.id},...raw.defs,raw.defs[0]]};
const imported = run("waffle-library","import",[file("Portable.atrlib",JSON.stringify(broken))]);
assert.equal(imported.model.library.length,3); assert.equal(imported.model.documents.length,0);
assert.equal(imported.model.library[0].source,undefined);
assert.deepEqual(imported.rows.filter(r => r.status === "dropped").map(r => r.source.object),["defs[0] "+def.id,"defs[4] "+def.id]);
const round = run("waffle-library","export",imported.model,{provenance:imported.provenance});
assert.deepEqual(JSON.parse(round.files[0].text),raw);
const target = {id:"shared-draft",defs:[]}, nativeDef = imported.model.library[0];
WaffleLibrary.saveToLibrary(target,nativeDef,imported.model,P.toLegacy(imported.model,imported.provenance).library[0]);
assert.equal(target.defs[0].source.attribution.author,"Fixture author");
assert.equal(nativeDef.source,undefined); assert.equal(nativeDef.libraryRef.library,"shared-draft");
{
  const withVariant = A.clone(project);
  withVariant.variants = [{id:"v-lite",name:"Lite",parts:{}}];
  const altiumProject = run("altium","export",withVariant,{scope:"project",usedFeatures:true});
  assert.ok(altiumProject.rows.some(r => r.kind === "Assembly variant" && r.status === "kept"));
  assert.ok(!altiumProject.rows.some(r => r.kind === "Assembly variant" && r.status === "dropped"));
  const kicadProject = run("kicad","export",withVariant,{scope:"project",usedFeatures:true});
  assert.ok(kicadProject.rows.some(r => r.kind === "Assembly variant" && r.status === "dropped"));
}
{
  // #380: compile masks in every schematic writer. KiCad, EAGLE and EasyEDA have none: each writes what a
  // mask covers as WaffleSchObjects.maskedExport plans it and reports it so; Altium writes its own mask.
  // A re-import gives Waffle's nets back, and netlists leave masked parts out, as the BOM does.
  const M = require("../support/compile-mask.cjs"), m = M.maskedSheet(), want = M.nets(m.project, m.doc);
  const reimport = (id, files) => {
    const sources = ["translator-adapters.js", ...WaffleTranslatorRegistry.get(id).modules.import.flatMap(root => WaffleTranslatorWorkerModules[root])];
    for (const name of sources) require(require("../support/app-source-paths.cjs").appFile(name));
    const rows = [], model = WaffleTranslatorAdapters[id].import(files, {}, {add: (kind, status, source, reason) => rows.push({kind, status, source, reason}), note() {}, track() {}, produced() {}}).model;
    return {model, rows};
  };
  const reasons = {R3: /without pins or connections/, w3: /as drawing/, l3: /as drawing/, g3: /as drawing/, c3: /as drawing/,
    j3: /not written/, n3: /not written/, m: /dashed outline/};
  const status = {R3: "approximated", w3: "approximated", l3: "approximated", g3: "approximated", c3: "approximated", j3: "dropped", n3: "dropped", m: "approximated"};
  for (const [id, options, kinds] of [["kicad", {scope: "document", documentId: m.doc.id}], ["eagle", {}], ["easyeda", {}], ["easyeda", {edition: "pro"}], ["altium", {scope: "document", documentId: m.doc.id}]]) {
    const out = run(id, "export", m.project, options), label = id + (options.edition ? " " + options.edition : "");
    const {model: back, rows: readRows} = reimport(id, out.files.map(f => ({name: f.name, bytes: f.bytes ?? Buffer.from(f.text)})));
    const sheet = back.documents.find(d => d.kind === "schematic");
    assert.deepEqual(M.nets(back, sheet), want, label + ": the re-imported nets are Waffle's");
    const rows = new Map(out.rows.filter(r => r.kind === m.doc.items.find(i => i.id === r.source.object.split("/").pop())?.kind)
      .map(r => [r.source.object.split("/").pop(), r]));
    if (id === "altium") {
      // The writer moves the sheet onto Altium's page, so compare the mask with R3.
      const from = (doc, mask) => { const r3 = doc.items.find(i => i.ref === "R3"); return [mask.x - r3.x, mask.y - r3.y, mask.w, mask.h].map(v => +v.toFixed(2) + 0); };
      assert.deepEqual(sheet.items.filter(i => i.kind === "compilemask").map(i => from(sheet, i)), [from(m.doc, m.mask)], "Altium keeps the compile mask");
      assert.deepEqual([...WaffleSchObjects.maskedIds(sheet, new Map(back.library.map(d => [d.id, d])))].map(i => sheet.items.find(x => x.id === i)).map(i => i.ref || i.text || i.kind).sort(),
        ["GND", "NET_A", "NET_C", "R3", "junction", "noerc", "wire"], "and the objects under it stay as they are");
      // Altium's own record (corpus garganturam): LOCATION is the lower left, CORNER the upper right.
      const record = WaffleAltiumExport.exportSchematic(m.project, m.doc).content.split("\r\n").find(l => /^\|RECORD=211\|/.test(l));
      const field = k => Number(new RegExp("\\|" + k + "=(-?\\d+)").exec(record)?.[1]);
      assert.deepEqual([field("LOCATION.X") < field("CORNER.X"), field("LOCATION.Y") < field("CORNER.Y"), /\|COLOR=128\|AREACOLOR=16448250\|/.test(record)], [true, true, true], record);
      const off = A.clone(m.project), offSheet = off.documents.find(d => d.kind === "schematic");
      offSheet.items.find(i => i.kind === "compilemask").enabled = false;
      assert.match(WaffleAltiumExport.exportSchematic(off, offSheet).content, /\|RECORD=211\|[^\r]*\|COLLAPSED=T\|/, "a mask that is off is collapsed");
      assert.equal(rows.get("R3").status, "kept");
      continue;
    }
    // KiCad reads R3 back as an ordinary part and says that KiCad kept it off the BOM and board.
    if (id === "kicad") assert.deepEqual(readRows.filter(r => /off the BOM or board/.test(r.reason || "")).map(r => [r.kind, r.status]), [["part", "approximated"]]);
    if (id === "eagle") assert.deepEqual([...out.files.find(f => /\.sch$/.test(f.name)).text.matchAll(/<part name="([^"]*)"/g)].map(p => p[1]).sort(),
      ["R1", "R2", "R3", "R4", "SUPPLY"], "EAGLE: one supply part, for the live GND port");
    for (const [object, want] of Object.entries(status))
      assert.deepEqual([rows.get(object)?.status, reasons[object].test(rows.get(object)?.reason || "")], [want, true], label + " reports " + object + " " + JSON.stringify(rows.get(object)));
  }
  {
    // EasyEDA Pro names a wire's net with an ATTR row on it. A masked label must not take that name from
    // the live wire that ends where it sits (l3 on w4), and no attribute may name an unwritten object.
    const out = run("easyeda", "export", m.project, {edition: "pro"}), files = WaffleImportFormats.unzip(out.files[0].bytes);
    const rows = [...files.keys()].filter(k => /\.esch$/.test(k)).flatMap(k => WaffleImportFormats.utf8(files.get(k)).split("\n").filter(Boolean).map(l => JSON.parse(l)));
    const written = new Set(rows.filter(r => r[0] !== "ATTR").map(r => r[1]));
    assert.deepEqual(rows.filter(r => r[0] === "ATTR" && r[2] && !written.has(r[2])).map(r => r[3] + "=" + r[4]), [], "every Pro attribute names a written object");
    const nets = new Set(rows.filter(r => r[0] === "ATTR" && r[3] === "NET").map(r => r[2]));
    assert.deepEqual(rows.filter(r => r[0] === "WIRE" && !nets.has(r[1])).length, 0, "every Pro wire has its net");
  }
  for (const format of ["netlist-kicad", "netlist-protel", "netlist-csv"]) {
    const out = run(format, "export", m.project, {source: "schematic"});
    assert.deepEqual(out.rows.filter(r => r.kind === "Component" && r.status === "dropped").map(r => r.source.object.split("/").pop()), ["R3"], format + " leaves out the masked part");
    assert.ok(!/\bR3\b/.test(out.files.map(f => f.text ?? Buffer.from(f.bytes).toString()).join("\n")), format + " does not list R3");
  }
}
console.log("PASS design translators: public PiDP-11 exact source copies, ASCII bytes/STEP files, KiCad UUIDs and scopes, three netlists, attributed portable library, and compile masks in every schematic writer.");
