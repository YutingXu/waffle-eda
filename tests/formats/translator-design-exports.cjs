"use strict";
// Public PiDP-11 source and the shipping writer output are independent checks on
// the adapter. The native original, encoded ASCII, KiCad UUIDs and companion
// files must survive the registry/worker boundary without re-serializing them.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for (const name of ["model","project-session","parts","sch-objects","hierarchy","board-shape","board-shape-sources","stackup","net-intent","signals","altium-rules",
  "query","component-classes","rules","pcb-pours","pcb-appearance","pcb-text-rich","pcb-text","pcb-draw","designator-place",
  "altium-ids","source-file","sch-import","pcb-import","sch-patch","pcb-patch","source-copy","sexpr", "import-formats","import-kicad","import-link","io",
  "zip","altium-rule-conversion","altium-export","kicad-export","kicad-schematic","component-families","library-store","library-panel","netlist",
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
  // KiCad gets the words and the size of a text frame. What else it has is named, and the frame is not called kept.
  const source=A.project("Frames"),doc=source.documents[0],frame={kind:"textframe",x:0,y:0,w:20,h:10,text:"Words"}; source.documents=[doc];
  const looks=[{},{fill:"#000080"},{schPaint:{ink:"#ff0000",textInk:"#ffffff"}},{border:false},{fill:"#000080",schPaint:{ink:"#ff0000",textInk:"#ffffff"},border:false}];
  doc.items.push(...looks.map((look,n)=>({id:"frame-"+n,...frame,...look})));
  const says=list=>"Not written of a text frame: "+list+".";
  assert.deepEqual(run("kicad","export",source,{scope:"document",documentId:doc.id}).rows.filter(r=>r.kind==="textframe").map(r=>[r.status,r.reason||""]),[["kept",""],
    ...["fill colour","line and text colour","that it has no border","fill colour, line and text colour, that it has no border"].map(s=>["approximated",says(s)])]);
}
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
  const read = WaffleAltiumIO.read(f.name,f.bytes);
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
const pcb = ascii.files.find(f => f.name.endsWith(".PcbDoc")), reopened = WaffleAltiumIO.read(pcb.name,pcb.bytes);
assert.equal(reopened.documents[0].items.filter(i => i.kind === "part").length,23);
assert.throws(() => run("altium-source-copy","export",{...p,documents:reopened.documents,library:reopened.library},
  {documentId:reopened.documents[0].id,original:board}),/ASCII/);
const justBoard = run("altium","export",p,{provenance,scope:"document",documentId:boardId});
assert.deepEqual(justBoard.files.map(f => f.name),ascii.files.filter(f => /\.pcbdoc$|\.step$/i.test(f.name)).map(f => f.name));
assert.deepEqual(justBoard.files[0].bytes,pcb.bytes);
assert.deepEqual(WaffleKiCad.exportProject(legacy).files.map(f => [f.name,f.content]),
  run("kicad","export",p,{provenance}).files.map(f => [f.name,f.text]));
assert.throws(() => run("kicad","export",p,{documentId:"absent"}),/has no schematic sheet or PCB layout absent\./);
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
assert.ok(primary.rows.some(r => r.kind === "Rules file" && r.status === "dropped"));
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
{
  // An earlier board's name must not shadow the requested board ID.
  const q = A.clone(project), mixed = q.documents.find(d => d.kind === "pcb");
  mixed.name = "card";
  const bare = {...A.sheet("pcb","Bare"),id:"card"};
  q.documents.push(bare);
  const pad = {kind:"pad",id:"test-point",number:"TP1",x:0,y:0,w:1,h:1,shape:"round",layer:"Top",net:"SENSE"};
  bare.items.push(pad,{...pad,id:"floating",x:2,net:""});
  const extracted = WaffleNetlist.extract(q,{source:"pcb",board:"card"});
  assert.equal(extracted.document,bare.id);
  assert.deepEqual(extracted.components,[]);
  assert.deepEqual(extracted.nets,[]);
  assert.equal(extracted.issues.length,1);
  assert.match(extracted.issues[0],/TP1.*test-point.*SENSE/);
  const valid = WaffleNetlist.extract(q,{source:"pcb"});
  assert.ok(valid.nets.length);
  const shared = {...pad,id:"shared",net:valid.nets[0].name};
  mixed.items.push(shared);
  for (const format of ["kicad","protel","csv"]) {
    const id = "netlist-" + format;
    for (const [board,item,expected] of [[bare,pad,extracted],[mixed,shared,valid]]) {
      const out = run(id,"export",q,{source:"pcb",documentId:board.id});
      assert.equal(out.details.document_id,board.id);
      assert.equal(out.files[0].text,WaffleNetlist[format](expected));
      const drops = out.rows.filter(r => r.kind === "Pin connection" && r.status === "dropped");
      assert.deepEqual(drops.map(r => r.source.object),[board.id + "/" + item.id]);
      assert.ok(drops[0].reason.includes(item.net));
      assert.deepEqual(out.details.diagnostics,[drops[0].reason]);
    }
    assert.throws(() => run(id,"export",q,{source:"pcb",board:"absent"}),/No board/);
  }
  const parsed = WaffleNetlist.parse(WaffleNetlist.csv(valid));
  assert.equal(WaffleNetlist.importInto(A.clone(q),parsed,{board:"card"}).board_id,bare.id);
  mixed.name = bare.name;
  assert.throws(() => run("netlist-csv","export",q,{documentId:"Bare"}),/ambiguous/i);
}
const one = run("netlist-csv","import",[file("One.csv","Net,Designator,Pin,Pin Name\nsolo,R1,1,In\n")]);
assert.ok(one.rows.some(r => r.kind === "Pin connection" && r.status === "dropped" && r.source.object === "solo/R1/1"));
assert.ok(one.rows.some(r => r.kind === "Symbol geometry" && r.status === "approximated" && r.source.object === "R1"));
const badRows = run("netlist-csv","import",[file("Rows.csv","Net,Designator,Pin\n\nN,ZX1\nN,ZX1,1\nN,ZX2,1\nV,ZX1,1\n")]);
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
  // The colours of nets go to Altium only. The others say for how many nets they are left out.
  const board = withVariant.documents.find(d => d.kind === "pcb"), sheet = withVariant.documents.find(d => d.kind === "schematic"); board.netColors = {A:"#ff0000", B:"#000000"}; withVariant.netColors = {A:"#00ff00"};
  const colours = (id, options) => run(id,"export",withVariant,options).rows.filter(r => r.kind === "Net colour").map(r => [r.status, r.count]);
  assert.deepEqual([colours("altium",{scope:"project"}), colours("kicad",{scope:"project"}), colours("eagle",{scope:"project"}), colours("easyeda",{scope:"project"}),
    colours("kicad",{scope:"document",documentId:board.id}), colours("kicad",{scope:"document",documentId:sheet.id}),
    colours("altium",{scope:"document",documentId:board.id}), colours("altium",{scope:"document",documentId:sheet.id})],
    [[], ...Array(3).fill([["dropped", 1], ["dropped", 2]]), [["dropped", 2]], [["dropped", 1]], [], [["dropped", 1]]]);
}
{
  // #380: compile masks in every schematic writer. KiCad, EAGLE and EasyEDA have none: each writes what a
  // mask covers as WaffleSchObjects.maskedExport plans it and reports it so; Altium writes its own mask.
  // A re-import gives Waffle's nets back, and netlists leave masked parts out, as the BOM does.
  const M = require("../support/compile-mask.cjs"), m = M.maskedSheet(), want = M.nets(m.project, m.doc);
  const reimport = (id, files) => {
    const sources = ["translator-adapters.js", ...WaffleTranslatorRegistry.get(id).modules.import.flatMap(root => WaffleTranslatorWorkerModules[root])];
    for (const name of sources) require(require("../support/app-source-paths.cjs").appFile(name));
    return WaffleTranslatorAdapters[id].import(files, {}, {add() {}, note() {}, track() {}, produced() {}}).model;
  };
  const reasons = {R3: /without pins or connections/, w3: /as drawing/, l3: /as drawing/, g3: /as drawing/, c3: /as drawing/, o3: /as drawing/,
    b3: /as drawing/, e3: /as drawing/, j3: /not written/, n3: /not written/, m: /dashed outline/};
  const status = Object.fromEntries(Object.keys(reasons).map(k => [k, /^[jn]3$/.test(k) ? "dropped" : "approximated"]));
  // Each format's own dashed line: the mask's outline, four sides or one closed shape.
  const dashed = {
    kicad: files => (files[0].text.match(/\(polyline \(pts(?: \(xy [^)]*\)){5}\) \(stroke \(width [^)]*\) \(type dash\)\)/g) || []).length,
    eagle: files => (files.find(f => /\.sch$/.test(f.name)).text.match(/<wire [^>]*style="shortdash"\/>/g) || []).length / 4,
    easyeda: files => (files[0].text.match(/"PG~[^~"]*~#[0-9a-f]+~[^~"]*~1~/gi) || []).length,
    "easyeda pro": files => { const rows = proRows(files); return rows.some(r => r[0] === "LINESTYLE" && r[1] === "st3" && r[3] === 1) ? rows.filter(r => r[0] === "POLY" && r[4] === "st3").length : 0; }};
  const proRows = (files, kind = /\.esch$/) => { const z = WaffleImportFormats.unzip(files[0].bytes);
    return [...z.keys()].filter(k => kind.test(k)).flatMap(k => WaffleImportFormats.utf8(z.get(k)).split("\n").filter(Boolean).map(l => JSON.parse(l))); };
  for (const [id, options, kinds] of [["kicad", {scope: "document", documentId: m.doc.id}], ["eagle", {}], ["easyeda", {}], ["easyeda", {edition: "pro"}], ["altium", {scope: "document", documentId: m.doc.id}]]) {
    const out = run(id, "export", m.project, options), label = id + (options.edition ? " " + options.edition : "");
    const back = reimport(id, out.files.map(f => ({name: f.name, bytes: f.bytes ?? Buffer.from(f.text)})));
    const sheet = back.documents.find(d => d.kind === "schematic");
    assert.deepEqual(M.nets(back, sheet), want, label + ": the re-imported nets are Waffle's");
    const rows = new Map(out.rows.filter(r => r.kind === m.doc.items.find(i => i.id === r.source.object.split("/").pop())?.kind)
      .map(r => [r.source.object.split("/").pop(), r]));
    // R3 has no live unit: KiCad takes it off the BOM and board, the other formats cannot and say so.
    if (id !== "altium") assert.match(rows.get("R3")?.reason || "", id === "kicad" ? /KiCad leaves it off the BOM, board and simulation\./ : /stays on the BOM/, label + ": what is true of R3");
    if (id === "altium") {
      // The writer moves the sheet onto Altium's page, so compare the mask with R3.
      const from = (doc, mask) => { const r3 = doc.items.find(i => i.ref === "R3"); return [mask.x - r3.x, mask.y - r3.y, mask.w, mask.h].map(v => +v.toFixed(2) + 0); };
      assert.deepEqual(sheet.items.filter(i => i.kind === "compilemask").map(i => from(sheet, i)), [from(m.doc, m.mask)], "Altium keeps the compile mask");
      assert.deepEqual([...WaffleSchObjects.maskedIds(sheet, new Map(back.library.map(d => [d.id, d])))].map(i => sheet.items.find(x => x.id === i)).map(i => i.ref || i.text || i.kind).sort(),
        ["GND", "NET_A", "NET_A", "NET_C", "R3", "bus", "busentry", "junction", "junction", "noerc", "wire"], "and the objects under it stay as they are");
      // Altium's own record (corpus garganturam): IndexInSheet counts the sheet's objects before it, the owner
      // part is -1, LOCATION is the lower left and CORNER the upper right.
      const lines = WaffleAltiumExport.exportSchematic(m.project, m.doc).content.split("\r\n"), at = lines.findIndex(l => /^\|RECORD=211\|/.test(l)), record = lines[at];
      const field = k => Number(new RegExp("\\|" + k + "=(-?\\d+)").exec(record)?.[1]);
      const before = lines.slice(0, at).filter(l => /^\|RECORD=/.test(l) && !/^\|RECORD=31\|/.test(l) && !/\|OWNERINDEX=/.test(l)).length;
      assert.deepEqual([/^\|RECORD=211\|INDEXINSHEET=\d+\|OWNERPARTID=-1\|UNIQUEID=/.test(record), field("INDEXINSHEET"), field("LOCATION.X") < field("CORNER.X"),
        field("LOCATION.Y") < field("CORNER.Y"), /\|COLOR=128\|AREACOLOR=16448250(\||$)/.test(record)], [true, before, true, true, true], record);
      assert.match(rows.get("m").reason || "", /no caption; the caption was dropped/, "Altium says that the caption is dropped");
      const off = A.clone(m.project), offSheet = off.documents.find(d => d.kind === "schematic");
      offSheet.items.find(i => i.kind === "compilemask").enabled = false;
      assert.match(WaffleAltiumExport.exportSchematic(off, offSheet).content, /\|RECORD=211\|[^\r]*\|COLLAPSED=T(\||\r)/, "a mask that is off is collapsed");
      assert.equal(rows.get("R3").status, "kept");
      continue;
    }
    assert.equal(dashed[label](out.files), 1, label + ": the mask is one dashed outline");
    if (id === "eagle") {
      const sch = out.files.find(f => /\.sch$/.test(f.name)).text;
      assert.deepEqual([...sch.matchAll(/<part name="([^"]*)"/g)].map(p => p[1]).sort(), ["R1", "R2", "R3", "R4", "R5", "R6", "SUPPLY"], "EAGLE: one supply part, for the live GND port");
      assert.deepEqual([...sch.matchAll(/<text [^>]*layer="(\d+)"[^>]*>(GND|NET_A|NET_C|Not fitted)<\/text>/g)].map(t => t[1] + " " + t[2]).sort(),
        ["97 GND", "97 NET_A", "97 NET_A", "97 NET_C", "97 Not fitted"], "EAGLE: masked labels and the caption are text on the Info layer");
    }
    for (const [object, want] of Object.entries(status))
      assert.deepEqual([rows.get(object)?.status, reasons[object].test(rows.get(object)?.reason || "")], [want, true], label + " reports " + object + " " + JSON.stringify(rows.get(object)));
  }
  {
    // A switched-off mask covers nothing: what lies under it is written as usual, and the outline is drawn
    // with the caption the editor shows. A sheet without a mask is written without a dashed line style.
    const off = A.clone(m.project), offSheet = off.documents.find(d => d.kind === "schematic");
    offSheet.items.find(i => i.kind === "compilemask").enabled = false;
    const bare = A.clone(m.project), bareSheet = bare.documents.find(d => d.kind === "schematic");
    bareSheet.items = bareSheet.items.filter(i => i.kind !== "compilemask");
    for (const [id, options] of [["kicad", {scope: "document", documentId: offSheet.id}], ["eagle", {}], ["easyeda", {}], ["easyeda", {edition: "pro"}]]) {
      const out = run(id, "export", off, options), label = id + (options.edition ? " " + options.edition : "") + ", mask off";
      const text = options.edition ? JSON.stringify(proRows(out.files)) : out.files.map(f => f.text ?? "").join("\n");
      assert.deepEqual([dashed[id + (options.edition ? " " + options.edition : "")](out.files), text.includes("Not fitted (off)")], [1, true], label + ": the outline, captioned as off");
      const back = reimport(id, out.files.map(f => ({name: f.name, bytes: f.bytes ?? Buffer.from(f.text)})));
      assert.deepEqual(M.nets(back, back.documents.find(d => d.kind === "schematic")), M.nets(off, offSheet), label + ": the objects under it are live");
    }
    const bareRows = proRows(run("easyeda", "export", bare, {edition: "pro"}).files);
    assert.ok(!bareRows.some(r => r[0] === "LINESTYLE" && r[1] === "st3"), "EasyEDA Pro writes the dashed style only for a mask");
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
    assert.deepEqual(out.rows.filter(r => r.kind === "Component" && r.status === "dropped").map(r => r.source.object.split("/").pop() + ": " + r.reason),
      ["R3: The component is inside a compile mask, which leaves it out of the compiled design."], format + " leaves out the masked part and says why");
    assert.ok(!/\bR3\b/.test(out.files.map(f => f.text ?? Buffer.from(f.bytes).toString()).join("\n")), format + " does not list R3");
  }
  {
    // A sheet symbol inside a mask: Waffle still compiles its child sheet and cuts only the entries. A
    // two-unit part with one unit masked, on one sheet or two: every unit is written from one definition
    // without that unit's pins.
    // shared: U1 has hidden power pins every unit shares, which stay connected through unit A. gone: every unit
    // of U1 masked, on two sheets, so U1 has no pins at all.
    const H = M.maskedHierarchy(), U = M.maskedUnits(), split = M.maskedUnits({split: true}).project;
    const shared = M.maskedUnits({shared: true}).project, gone = M.maskedUnits({split: true, shared: true, all: true}).project;
    split.name = "Units on two sheets"; shared.name = "Shared pins"; gone.name = "No live unit";
    const files = out => out.files.map(f => ({name: f.name, bytes: f.bytes ?? Buffer.from(f.text)}));
    const writers = [["kicad", {scope: "project"}], ["eagle", {}], ["easyeda", {}], ["easyeda", {edition: "pro"}], ["altium", {scope: "project"}]];
    for (const project of [H.project, U.project, split, shared, gone]) for (const [id, options] of writers) {
      const out = run(id, "export", project, options), label = project.name + " " + id + (options.edition ? " " + options.edition : "");
      const back = M.projectNets(reimport(id, files(out)));
      // EasyEDA Standard reads a unit on a sheet of its own back as a part U1.1, without a mask as well.
      if ((project === split || project === gone) && id === "easyeda" && !options.edition) assert.deepEqual(back.filter(n => /\bU1(\.\d)?\.[34]\b/.test(n)), [], label + ": unit B's pins are on no net");
      else assert.deepEqual(back, M.projectNets(project), label + ": the re-imported netlist is Waffle's");
      const row = object => out.rows.find(r => ["part", "sheetsymbol"].includes(r.kind) && r.source?.object?.split("/").pop() === object);
      // Only the mask is dashed: the masked sheet symbol's outline is closed, not dashed.
      if (project === H.project && (id === "eagle" || options.edition)) assert.equal(dashed[id + (options.edition ? " pro" : "")](out.files), 1, label + ": one dashed outline");
      if (project === H.project) assert.match(row("S1")?.reason || "", {kicad: /without its entries.*child sheet is still compiled/, altium: /^$/}[id] || /drawn, with its entries as text\. This format has no sheet symbols: the child sheet's ports join nets by name/, label + " reports S1");
      if (project !== H.project && id !== "altium") assert.match(row("u1b")?.reason || "", /without pins or connections/, label + " reports the masked unit");
      // U1 has a live unit on the other sheet, so it is on the BOM and board.
      if (project === split && id !== "altium") assert.doesNotMatch(row("u1b")?.reason || "", /BOM/, label + ": U1 is still on the BOM");
      if (project === gone && id !== "altium") for (const unit of ["u1a", "u1b"])
        assert.match(row(unit)?.reason || "", id === "kicad" ? /KiCad leaves it off the BOM, board and simulation/ : /stays on the BOM/, label + ": what is true of " + unit);
      if (project === gone && id === "kicad") for (const f of out.files.filter(f => /\.kicad_sch$/.test(f.name) && f.name !== "Board layout.kicad_sch"))
        assert.deepEqual([...f.text.matchAll(/\(lib_id "[^"]*Dual[^"]*"\)[\s\S]*?\(in_bom (\w+)\)\s*\(on_board (\w+)\)/g)].map(x => x[1] + " " + x[2]), ["no no"], label + " " + f.name + ": U1 is off the BOM and board");
      // The units of U1 are one EAGLE part and one Pro device on either sheet.
      if (project === split && id === "eagle") assert.deepEqual([...out.files.find(f => /\.sch$/.test(f.name)).text.matchAll(/<part name="(U[^"]*)"/g)].map(p => p[1]), ["U1"], label + ": one part U1");
      // A part with a live unit keeps its board link: one device on both sides; one with none is not linked.
      if (project !== H.project && options.edition) {
        // A schematic ATTR row is [ATTR, id, owner, key, value]; a board one [ATTR, id, 0, owner, layer, x, y, key, value].
        const devices = kind => { const rows = proRows(out.files, kind), board = kind.test(".epcb");
          const attr = (k, name) => { const r = rows.find(r => r[0] === "ATTR" && (board ? r[3] === k && r[7] === name : r[2] === k && r[3] === name)); return r?.[board ? 8 : 4]; };
          return rows.filter(r => r[0] === "COMPONENT" && attr(r[1], "Designator") === "U1").map(r => attr(r[1], "Device")); };
        const sch = devices(/\.esch$/), [board] = devices(/\.epcb$/);
        assert.deepEqual([sch.length, new Set(sch).size, sch[0] === board], [2, 1, project !== gone], label + ": both units of U1 from one device, " + (project === gone ? "not" : "") + " the board's");
      }
      // Two masks on one Altium sheet are two objects.
      if (project === gone && id === "altium") {
        const both = M.maskedUnits({shared: true, all: true}), lines = WaffleAltiumExport.exportSchematic(both.project, both.doc).content.split("\r\n");
        const ids = lines.filter(l => /^\|RECORD=211\|/.test(l)).map(l => /\|UNIQUEID=(\w+)/.exec(l)[1]);
        assert.deepEqual([ids.length, new Set(ids).size], [2, 2], "Altium: each mask its own UniqueID");
      }
    }
    // EAGLE writes U1 as one part, both gates from one device, and reports what it changed besides the mask.
    const turned = A.clone(U.project);
    turned.documents.find(d => d.kind === "schematic").items.find(i => i.id === "u1b").angle = 1;
    const out = run("eagle", "export", turned, {}), sch = out.files.find(f => /\.sch$/.test(f.name)).text;
    assert.deepEqual([...sch.matchAll(/<instance part="([^"]*)" gate="([^"]*)"/g)].map(i => i[1] + " " + i[2]).filter(i => /^U/.test(i)), ["U1 G$1", "U1 G$2"], "EAGLE: one part U1");
    assert.match(out.rows.find(r => r.kind === "part" && r.source?.object?.endsWith("u1b")).reason, /without pins or connections.*90-degree steps/, "EAGLE gives both reasons");
  }
  {
    // The pins each unit of the KiCad library symbol a reference is written with: {unit: [pin numbers]}.
    const kicadUnits = (project, ref) => {
      const text = run("kicad", "export", project, {scope: "project"}).files.filter(f => /\.kicad_sch$/.test(f.name)).map(f => f.text).join("\n");
      // A variant drawn differently from its definition is placed by lib_name, the name of its lib_symbols entry.
      const m = new RegExp('(?:\\(lib_name "([^"]+)"\\) )?\\(lib_id "([^"]+)"\\)(?:(?!\\(lib_id )[^])*?\\(property "Reference" "' + ref + '"').exec(text);
      const id = m[1] ?? m[2], name = m[1] ?? m[2].split(":")[1], out = {};
      const lib = text.slice(text.indexOf('(symbol "' + id + '"'));
      for (const m of lib.matchAll(new RegExp('\\(symbol "' + name + '_(\\d+)_\\d+"([^]*?)(?=\\(symbol "|$)', "g"))) {
        const pins = [...m[2].matchAll(/\(number "([^"]+)"/g)].map(x => x[1]).sort();
        if (pins.length) out[m[1]] = pins;
        if (m[2].includes("(symbol \"" + id)) break;
      }
      return out;
    };
    // A three-unit part with visible shared pins (no part number) and unit 2 masked: units 1 and 3 each get the
    // shared pins. U2, a second reference of the same definition, has unit 3 masked and is placed without a
    // unit number on unit 1, which is unit 1; U3, placed without a unit number, is masked; U4 is masked on the
    // unit placed without a number and live on unit 2.
    const p = A.project("Three units", WaffleParts.catalogue), doc = p.documents.find(d => d.kind === "schematic");
    const res = p.library.find(d => d.symbol?.pins?.length === 2 && /^R/.test(d.prefix || "")), [p1, p2] = res.symbol.pins;
    const tri = {...structuredClone(res), id: "tri", name: "Tri", prefix: "U", unitCount: 3};
    tri.symbol.pins = [1, 2, 3].flatMap(u => [{...p1, number: String(2 * u - 1), part: u}, {...p2, number: String(2 * u), part: u}])
      .concat([{...p1, y: (p1.y || 0) - 5.08, number: "7", name: "VCC"}, {...p2, y: (p2.y || 0) - 5.08, number: "8", name: "GND"}]);
    tri.symbol.shapes = (tri.symbol.shapes || []).flatMap(g => [1, 2, 3].map(part => ({...g, part})));
    p.library.push(tri);
    const put = (id, ref, x, y, unit) => doc.items.push({id, kind: "part", def: "tri", ref, value: "v", x, y, angle: 0, ...(unit ? {unit} : {})});
    put("a1", "U1", 25.4, 25.4, 1); put("a2", "U1", 25.4, 50.8, 2); put("a3", "U1", 25.4, 76.2, 3);
    put("b1", "U2", 76.2, 25.4); put("b3", "U2", 76.2, 76.2, 3); put("c1", "U3", 127, 25.4); put("d1", "U4", 177.8, 25.4); put("d2", "U4", 177.8, 50.8, 2);
    const box = (id, x, y) => doc.items.push({id, kind: "compilemask", x: x - 10, y: y - 6, w: 20, h: 12});
    box("m2", 25.4, 50.8); box("m3", 76.2, 76.2); box("m4", 127, 25.4); box("m5", 177.8, 25.4);
    assert.deepEqual([...WaffleSchObjects.maskedIds(doc, new Map(p.library.map(d => [d.id, d])))].sort(), ["a2", "b3", "c1", "d1"], "the masks cover U1 unit 2, U2 unit 3, U3 and U4 unit 1");
    assert.deepEqual(kicadUnits(p, "U1"), {1: ["1", "2", "7", "8"], 3: ["5", "6", "7", "8"]}, "U1: the shared pins on both live units");
    assert.deepEqual(kicadUnits(p, "U2"), {1: ["1", "2", "7", "8"], 2: ["3", "4", "7", "8"]}, "U2: its own masked unit, unit 3, and the unit placed without a number is unit 1");
    assert.deepEqual(kicadUnits(p, "U3"), {}, "U3: masked, placed without a unit number, so no pins at all");
    assert.deepEqual(kicadUnits(p, "U4"), {2: ["3", "4", "7", "8"], 3: ["5", "6", "7", "8"]}, "U4: the unit placed without a number is the masked unit 1");
    // The plan belongs to one export: a definition whose pins change in place is written as it is now.
    tri.symbol.pins.find(q => q.number === "1").number = "9";
    assert.deepEqual(kicadUnits(p, "U1")[1], ["2", "7", "8", "9"], "the next export takes the changed pin");
  }
  {
    // A netlist leaves out an unannotated part for being unannotated, on a sheet with a mask as well.
    const q = A.clone(m.project), sheet = q.documents.find(d => d.kind === "schematic");
    sheet.items.push({...sheet.items.find(i => i.ref === "R1"), id: "loose", ref: "R?", y: -40});
    const rows = run("netlist-kicad", "export", q, {source: "schematic"}).rows.filter(r => r.kind === "Component" && r.status === "dropped");
    assert.deepEqual(rows.map(r => r.source.object.split("/").pop() + ": " + /compile mask/.test(r.reason)).sort(), ["R3: true", "loose: false"], "the compile-mask reason is the masked part's only");
  }
  {
    // One plan per export: each writer searches a sheet with a mask once, and a sheet without one never, at 20
    // and 40 sheets. maskedIds asks the undo store for the sheet's version once per run.
    const had = globalThis.WaffleJournal;
    let runs = 0;
    globalThis.WaffleJournal = {documentVersions(d) { if (d.kind === "schematic") runs++; return null; }};
    const sheets = (n, mask) => {
      const q = A.project("Sheets", WaffleParts.catalogue), res = q.library.find(d => d.symbol?.pins?.length === 2 && /^R/.test(d.prefix || ""));
      for (let k = 0; k < n; k++) {
        const d = k ? A.sheet("schematic", "S" + k) : q.documents.find(x => x.kind === "schematic");
        if (k) q.documents.push(d);
        d.items.push({id: "r" + k, kind: "part", def: res.id, ref: "R" + (k + 1), value: "1k", x: 50, y: 50, angle: 0});
        if (mask) d.items.push({id: "m" + k, kind: "compilemask", x: 40, y: 40, w: 20, h: 12});
      }
      return q;
    };
    const count = (id, options, q) => { runs = 0; run(id, "export", q, options); return runs; };
    try {
      for (const [id, options] of [["kicad", {scope: "project"}], ["eagle", {}], ["easyeda", {}], ["easyeda", {edition: "pro"}]]) for (const n of [20, 40])
        assert.equal(count(id, options, sheets(n, true)) - count(id, options, sheets(n, false)), n, id + (options.edition ? " pro" : "") + ", " + n + " sheets: one search per masked sheet");
    } finally { if (had) globalThis.WaffleJournal = had; else delete globalThis.WaffleJournal; }
  }
}
{
  const q = A.clone(project), child = q.documents[0], top = A.sheet("schematic","Top");
  q.documents.unshift(top);
  for (const id of ["netlist-csv","netlist-kicad","netlist-protel"]) {
    const empty = run(id,"export",q,{documentId:top.id});
    assert.equal(empty.details.document_id,top.id);
    assert.deepEqual(empty.details.scope,[top.id]);
    assert.deepEqual(empty.details.sheets,[top.id]);
    assert.deepEqual(empty.details.counts,{components:0,nets:0,connections:0});
    assert.deepEqual(empty.rows,[]);
    if (id === "netlist-csv") assert.equal(empty.files[0].text,"Net,Designator,Pin,Pin Name\r\n");
    assert.throws(() => run(id,"export",q,{scope:"document"}),/Choose an existing/);
  }
  // Compile all instances to preserve channel names, then list only the selected sheet's parts.
  top.items.push(WaffleSchObjects.make("sheetsymbol",[40,0],{name:"Repeat(CH,1,2)",sheet:child.id}),
    {...child.items.find(i => i.kind === "part" && i.ref === "R1"),id:"top-part",ref:"R99",link:"top-link"});
  const all = run("netlist-kicad","export",q,{source:"schematic"});
  const selected = run("netlist-kicad","export",q,{source:"auto",documentId:child.name});
  const refs = result => WaffleNetlist.parse(result.files[0].text).components.map(c => c.ref);
  const allRefs = refs(all), selectedRefs = refs(selected);
  assert.ok(allRefs.includes("R99"));
  assert.deepEqual(selectedRefs,allRefs.filter(ref => ref !== "R99"));
  assert.ok(selectedRefs.includes("R1_CH2"));
  assert.equal(selected.details.document_id,child.id);
}
{
  // Source pcb with a sheet names the boards there are, or says the project has none.
  const q = A.project("Sheets only"), sheet = q.documents.find(d => d.kind === "schematic");
  const pcbNetlist = () => run("netlist-kicad", "export", q, {documentId: sheet.id, source: "pcb"});
  assert.throws(pcbNetlist, /name a board \(Board layout\)/);
  q.documents = q.documents.filter(d => d.kind !== "pcb");
  assert.throws(pcbNetlist, e => /the project has no board layout/.test(e.message) && !/\(\)/.test(e.message), "no empty board list");
}
// Switching boards does not revise the project. Check the actual menu action at each async boundary.
async function importOnBoard(change) {
  const q = A.project("Import"), [sheet,a] = q.documents, b = A.sheet("pcb","Other");
  q.documents.push(b);
  const actions = {}, imports = [], eco = [], messages = [];
  let doc = change === "none" ? sheet : a, revision = 0, reports = 0;
  WaffleNetlist.attach({
    project:()=>q, doc:()=>doc, revision:()=>revision, info:m=>messages.push(m),
    registerAction:(id,fn)=>{ actions[id] = fn; },
    edit(fn) { if (change === "refused") return false; fn(); revision++; },
    selectDocument(id) { doc = q.documents.find(d => d.id === id); if (change === "select") revision++; },
    showImportReport() { reports++; if (change === "report") doc = b; },
    act(id) { eco.push([id,doc.id]); },
    pickFile:async () => file("One.csv","Net,Designator,Pin\nsolo,R1,1\n")
  });
  globalThis.WaffleTranslatorClient = {open:async f => f,async import(files,options) {
    imports.push(options.documentId);
    const result = run("netlist-csv","import",files,options);
    if (change === "translator") doc = b;
    return result;
  }};
  const pending = actions["import-netlist"]();
  if (change === "chooser") doc = b;
  await pending;
  if (change === "timer") doc = b;
  await new Promise(resolve => setTimeout(resolve,0));
  assert.deepEqual(imports,change === "chooser" ? [] : [change === "none" ? undefined : a.id]);
  const stale = change === "chooser" || change === "translator";
  assert.equal(revision,stale || change === "refused" ? 0 : change === "select" ? 2 : 1);
  assert.equal(reports,["report","timer","none"].includes(change) ? 1 : 0);
  if (stale) assert.match(messages[0],/document changed/i);
  assert.deepEqual(eco,change === "none" ? [["eco",a.id]] : []);
}
require("../support/async-suite.cjs")(async () => {
  // Rigid-flex data has no field in any of these files. Each export names what is lost, once, and draws the
  // region outlines and bend lines where the writer has a drawing layer for them.
  {
    for (const name of ["rigid-flex","impedance","viastack","fab-presets","packages/fab-outputs/presets/jlcpcb","fab-profiles","prefs","templates"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
    const project = await WaffleTemplates.build("rigid-flex",{name:"Rigid-flex",starter:false}), board = project.documents.find(d => d.kind === "pcb"), st = board.stackup;
    const held = "1 substack (Flex, flex), 3 board regions (Right rigid, Flex tail, Left rigid), 1 bend line (Bend 1), 2 coverlay layers, 2 adhesive layers. ";
    const scope = {scope:"document",documentId:board.id}, lossOf = r => r.rows.filter(x => x.kind === "Rigid-flex data");
    for (const [id,tool,options] of [["altium","Altium",scope],["kicad","KiCad",scope],["eagle","EAGLE",scope],["easyeda","EasyEDA",scope],["easyeda","EasyEDA",{...scope,edition:"pro"}]]) {
      const out = run(id,"export",project,options), lost = lossOf(out);
      assert.deepEqual(lost.map(x => [x.status,x.reason.split("Give ")[0]]),[["dropped","Rigid-flex data the " + tool + " file does not hold: " + held]],id);
      const layer = {altium:"Mechanical 15",kicad:"Dwgs.User"}[id];
      if (!layer) continue;
      assert.deepEqual(out.notes.filter(n => n.includes("Rigid-flex data")).map(n => n.slice(n.indexOf("Rigid-flex data"))),[lost[0].reason + " Their outlines and bend lines are drawn on " + layer + " for reference."]);
      const f = out.files[0], back = (id === "kicad" ? WaffleImportFormats.read(f.name,Buffer.from(f.text)) : WaffleAltiumIO.read(f.name,f.bytes)).documents[0];
      const drawn = back.items.filter(i => i.layer === (id === "kicad" ? "Mechanical" : "Mechanical 15")), texts = drawn.flatMap(i => i.text ? [i.text] : []);
      assert.deepEqual(texts.sort(),["Bend 1: 90 deg, R3 mm","Flex tail: Flex","Left rigid: Rigid","Right rigid: Rigid"],id);
      // Region outlines and the bend at x 50, wherever the file's own origin puts the board.
      const x0 = A.bounds(back.outline)[0], xs = new Set(drawn.flatMap(i => i.points || []).map(q => +(q[0] - x0).toFixed(3)));
      assert.deepEqual([...xs].sort((a,b) => a - b),[0,35,50,65,100],id);
    }
    // The drawing follows an outline changed after the regions were split, and shows a stiffener's own outline.
    {
      const grown = A.clone(project), b = grown.documents.find(d => d.kind === "pcb"), [bx0,by0,bx1,by1] = A.bounds(b.outline);
      b.outline = [[bx0,by0],[bx1+10,by0],[bx1+10,by1],[bx0,by1]]; delete b.boardShape;
      WaffleRigidFlex.addStiffener(b,{name:"Tab",side:"Top",thickness:.2,points:[[bx0+1,by0+1],[bx0+6,by0+1],[bx0+6,by0+4],[bx0+1,by0+4]]});
      const out = run("kicad","export",grown,scope), back = WaffleImportFormats.read(out.files[0].name,Buffer.from(out.files[0].text)).documents[0];
      const drawn = back.items.filter(i => i.layer === "Mechanical"), x0 = A.bounds(back.outline)[0], xs = drawn.flatMap(i => i.points || []).map(q => +(q[0] - x0).toFixed(3));
      assert.equal(Math.max(...xs),110); assert.ok(xs.includes(1) && xs.includes(6)); assert.ok(drawn.some(i => i.text === "Tab: Top stiffener"));
    }
    // A flex main stack: KiCad's stackup names its materials, so the polyimide core arrives whole.
    const core = S => S.layers.find(l => l.type === "Dielectric"), flex = A.clone(project), d = flex.documents.find(x => x.kind === "pcb");
    d.items = [];
    d.stackup = WaffleStackup.normalize({version:1,main:{name:"All flex",flex:true},layers:WaffleStackup.flexLayers(["Top","Bottom"],[]),stiffeners:[{id:"s",name:"FR-4 tab",side:"Top",material:"FR-4",thickness:.2,points:[[1,1],[5,1],[5,4],[1,4]]}]});
    const out = run("kicad","export",flex,scope), back = WaffleImportFormats.read("Flex.kicad_pcb",Buffer.from(out.files[0].text)).documents[0].stackup;
    const pick = l => [l.material,l.thickness,l.dk,l.df,l.dielectric];
    assert.deepEqual(pick(core(back)),pick(core(d.stackup)));
    assert.equal(core(back).material,"Polyimide");
    assert.equal(back.main,undefined,"KiCad has no flex setting to read back");
    assert.match(lossOf(out)[0].reason,/hold: the flex setting of the main stack \(All flex\), 1 stiffener \(FR-4 tab\), 2 coverlay layers, 2 adhesive layers\./);
    // A board without rigid-flex data says nothing about it.
    delete d.stackup;
    for (const id of ["altium","kicad","eagle","easyeda"]) { const r = run(id,"export",flex,scope); assert.deepEqual([lossOf(r),r.notes.filter(n => /Rigid-flex data/.test(n))],[[],[]],id); }
  }
  for (const change of ["chooser","translator","refused","select","report","timer","none"]) await importOnBoard(change);
  console.log("PASS design translators: public PiDP-11 exact source copies, ASCII bytes/STEP files, KiCad UUIDs and scopes, three netlists, attributed portable library, and compile masks in every schematic writer.");
});
