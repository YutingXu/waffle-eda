"use strict";
// Reopen the bytes from a real Task 27 import after editing the native model.
// The checks of tilde fields and the Pro owner graph inspect the target documents directly.
const assert=require("node:assert/strict"), fs=require("node:fs"), path=require("node:path");
for(const n of ["model","sch-objects","sch-appearance","hierarchy","board-shape","board-shape-sources","net-intent","signals","altium-rules","pcb-draw","component-classes","query","rules","project-rules","pcb-pours","stackup","polygon-pour","altium-ids","source-file","pcb-import","sexpr", "import-formats","import-easyeda-log", "import-easyeda", "import-easyeda-pro","import-link","io","altium-rule-conversion", "import-rules","translator-table","translator-registry","translator-provenance","format-2-codec","format-2-units","format-2-values","format-2-model","translator-adapters","translators","zip","export-easyeda","export-easyeda-standard","export-easyeda-pro"])require(require("../support/app-source-paths.cjs").appFile(n+".js"));
const enc=txt=>WaffleZip.utf8(txt), txt=b=>WaffleImportFormats.utf8(b), fixture=n=>({name:n,bytes:new Uint8Array(fs.readFileSync(path.join(__dirname,"../fixtures/import",n)))}),
  open=files=>WaffleTranslators.import(files.map(f=>({name:f.name,bytes:f.bytes || enc(f.text)})),{source_rules:"use"}),
  copy=v=>JSON.parse(JSON.stringify(v)), close=(a,b)=>assert.ok(Math.abs(a-b)<.0002,a+" must equal "+b);
function save(src,options={}) {
  const report=[], out=WaffleEasyEDAExport.export(src.model,{provenance:src.provenance,...options},{add(kind,status,ref,reason,count=1){assert.ok(ref.file && ref.object && count>=1);if(status!=="kept")assert.ok(reason);report.push({kind,status,ref,reason,count});}});
  return {...out,report};
}
const item=(doc,k)=>doc.items.find(i=>i.kind===k);
const board=p=>p.documents.find(d=>d.kind==="pcb"), sheet=p=>p.documents.find(d=>d.kind==="schematic");
function pins(p,d,ref){
  const i=d.items.find(i=>i.kind==="part" && i.ref===ref);
  return Waffle.pins(i,p.library.find(def=>def.id===i.def),d.kind).map(q=>[String(q.number),q.at]).sort((a,b)=>a[0].localeCompare(b[0]));
}
function equalPins(expected,actual){assert.equal(expected.length,actual.length);for(let j=0;j<expected.length;j++){assert.equal(expected[j][0],actual[j][0]);close(expected[j][1][0],actual[j][1][0]);close(expected[j][1][1],actual[j][1][1]);}}
const stdNames=["demo-easyeda-sch.json","demo-easyeda-pcb.json"],sources=stdNames.map(fixture);
const orig=JSON.parse(txt(sources[1].bytes)),arc=orig.shape.find(s=>s.startsWith("ARC~"));assert.ok(arc);
orig.shape.push("FUTURE_VENDOR_SHAPE~future-row");
sources[1].bytes=enc(JSON.stringify(orig));
// An import holds what its first save reads back (format-2-model.js quantize): EasyEDA's 10 mil units on the
// 1 nm grid and angles in [0, 360), so nothing the project makes changes when it is first saved.
{
  const [imported,reopened]=require("../support/native-cad.cjs").importAndReopened(open(stdNames.map(fixture)));
  assert.deepEqual(imported,reopened,"an EasyEDA Standard project reads back from its first save as imported");
}
// Half of a surrogate pair cannot be saved (format-2-codec.js quote). The import repairs it as its first save
// would, so the import, not a save that finds nothing left to repair, reports it with the save's wording.
{
  const torn=JSON.parse(txt(fixture(stdNames[1]).bytes));
  torn.shape=torn.shape.map(s=>s.startsWith("TEXT~")?s.replace("~EASYEDA~","~EASY\ud800EDA~"):s);
  const r=open([{name:stdNames[1],text:JSON.stringify(torn)}]), note=/^1 character was half of a Unicode pair and saved as \ufffd\.$/;
  assert.ok(board(r.model).items.some(i=>i.text==="EASY\ufffdEDA"),"the import holds the text its save writes");
  assert.ok(r.model.importNotes.some(n=>note.test(n)) && r.provenance.notes.some(n=>note.test(n)),"the import says the text was repaired");
}
const standard=open(sources), b=board(standard.model), sch=sheet(standard.model), v=item(b,"via"), moved=b.items.find(i=>i.ref==="J1");
v.x+=1.27;v.drill=.33;v.net="USB_Ω";moved.x+=2.54;moved.angle+=90;
const stroke=item(b,"track");stroke.width=.32;stroke.points[0][1]+=.508;
const w=item(sch,"wire");w.points[0][0]-=.762;
sch.items.find(i=>i.ref==="R1").value="22kΩ";
b.items=b.items.filter(i=>!(i.kind==="label" && i.text==="EASYEDA"));
b.items.push({id:Waffle.id(),kind:"pad",number:"S1",x:-3.81,y:2.54,w:2,h:1,angle:30,layer:"Multi",drill:.3,slotLength:1.2,slotAngle:45,maskExpansion:.0508,pasteExpansion:-.0254,net:"USB_Ω",shape:"rect",plated:false});
const expectedPins=pins(standard.model,b,"J1"), sf=save(standard), a=sf.files.find(f=>f.name===stdNames[1]), pcb=JSON.parse(a.text);
assert.equal(sf.details.edition,"standard");assert.equal(sf.files.length,2);
assert.equal(pcb.head.docType,"3");assert.equal(pcb.canvas,orig.canvas);assert.ok(pcb.shape.includes(arc));
assert.ok(!pcb.shape.some(s=>s.includes("FUTURE_VENDOR_SHAPE") || s.includes("EASYEDA~")));
assert.ok(!sf.report.some(q=>/flexBuild|stiffener|bendCrossing|annularRing/.test(q.kind)),"implicit migration defaults are absent from the report");
assert.ok(sf.report.some(q=>q.status==="dropped" && /FUTURE_VENDOR_SHAPE/.test(q.reason)));
assert.ok(sf.report.some(q=>q.status==="kept" && q.reason?.includes("Original EasyEDA primitive")));
close(pcb.DRCRULE.Default.viaHoleD*.254,.3048);
const via=pcb.shape.find(s=>s.startsWith("VIA~")).split("~"),origin=pcb.canvas.split("~").slice(16,18).map(Number);
close((via[1]-origin[0])*.254,v.x);close((via[2]-origin[1])*.254,v.y);close(+via[5]*2*.254,.33);assert.equal(via[4],"USB_Ω");
const rawSheet=JSON.parse(sf.files.find(f=>f.name===stdNames[0]).text);
assert.ok(rawSheet.shape.some(t=>t.includes("22kΩ") && t.includes("#@$P~")));
const sb=open(sf.files).model,reloaded=board(sb);Waffle.validate(sb);
equalPins(expectedPins,pins(sb,reloaded,"J1"));close(item(reloaded,"track").width,.32);close(item(sheet(sb),"wire").points[0][0],w.points[0][0]);
const slot=reloaded.items.find(i=>i.number==="S1");close(slot.slotLength,1.2);close(slot.slotAngle,45);close(slot.maskExpansion,.0508);close(slot.pasteExpansion,-.0254);assert.equal(slot.plated,false);
const zipped=WaffleZip.create(sf.files.map(f=>({name:f.name,data:f.text})));
const zipIn=WaffleImportFormats.readSet([{name:"board-easyeda.zip",bytes:zipped}],{formatFor:()=>"easyeda"})[0];
assert.equal(zipIn.documents.length,2);assert.equal(zipIn.documents.find(d=>d.kind==="pcb").items.length,reloaded.items.length);
const tampered={...standard.provenance,files:standard.provenance.files.map(f=>({...f,sha256:"f".repeat(64)}))};
const regenerated=save(standard,{provenance:tampered});
assert.ok(!regenerated.report.some(q=>q.reason?.includes("Original EasyEDA primitive")));
close(item(board(open(regenerated.files).model),"via").x,v.x);
assert.equal(save(standard,{scope:"document",documentId:b.id}).files.length,1);
assert.throws(()=>save(standard,{scope:"document",documentId:"missing"}),/Choose/);
assert.throws(()=>save(standard,{edition:"other"}),/Standard or Pro/);
assert.throws(()=>save(standard,{signal:{aborted:true}}),/cancelled/);
let checks=0;assert.throws(()=>save(standard,{signal:{get aborted(){return ++checks>6;}}}),/cancelled/);
// Saved, reopened and saved again, Standard files stop changing: the ids of new shapes do not depend on
// the ids the reopened file used (they skipped those, so every other save renumbered every shape).
{
  const once=save(open(sf.files)), twice=save(open(once.files));
  assert.deepEqual(twice.files.map(f=>f.text),once.files.map(f=>f.text),"a second save of a reopened Standard file writes the same bytes");
}
// EasyEDA drills a pad through every layer, with a land on each: a drilled pad with its land on one layer comes back on
// Multi, free or a part's, with its hole, and the report of both editions says so. A surface pad keeps its layer.
{
  const p=Waffle.project("Holes"),d={...Waffle.sheet("pcb","Board"),items:[]},pad={number:"1",angle:0,w:1.6,h:1.6,shape:"round"};
  p.documents=[d];
  const layers=["Top","Inner 1","Bottom","Multi"];
  layers.forEach((layer,k)=>{
    p.library.push({id:"h"+k,name:"H"+k,prefix:"H",category:"Test",symbol:{pins:[],shapes:[]},footprint:{shapes:[],pads:[{...pad,layer,x:0,y:0,drill:.8}]}});
    d.items.push({...pad,id:"F"+k,kind:"pad",layer,x:4*k,y:0,drill:.8,plated:k%2===0,net:"A"},{id:"P"+k,kind:"part",def:"h"+k,ref:"H"+k,value:"",x:4*k,y:5,angle:0,layer:"Top",pinNets:{1:"A"}});
  });
  d.items.push({...pad,id:"S",kind:"pad",layer:"Bottom",x:0,y:10,drill:0,net:"A"});
  for(const edition of ["standard","pro"]){
  const out=save({model:p},{edition}),back=open(out.files).model,free=board(back).items.filter(i=>i.kind==="pad");
  assert.deepEqual(free.map(i=>[i.layer,i.drill,i.plated!==false]),[...layers.map((_,k)=>["Multi",.8,k%2===0]),["Bottom",0,true]]);
  assert.deepEqual(board(back).items.filter(i=>i.kind==="part").map(i=>back.library.find(q=>q.id===i.def).footprint.pads.map(q=>[q.layer,q.drill])),layers.map(()=>[["Multi",.8]]));
  assert.deepEqual(out.report.filter(r=>r.kind==="Layer-specific pad shape").map(r=>[r.status,r.ref.object]).sort(),
    [["approximated","F0"],["approximated","F1"],["approximated","F2"],["approximated","P0"],["approximated","P1"],["approximated","P2"]],edition);
  }
}
console.log("PASS edited Standard PCB/schematic, pin positions, origin/drill/slot/rule units, retained original, deleted feature, source loss, source authentication, scoped output, project ZIP and cancellation");

function proGraph(bytes) {
  const files=WaffleImportFormats.unzip(bytes), manifest=JSON.parse(txt(files.get("project.json")));
  const rows=n=>txt(files.get(n)).trim().split(/\r?\n/).map(s=>JSON.parse(s));
  for(const [id,s] of Object.entries(manifest.schematics))for(const page of s.sheets)assert.equal(rows("SHEET/"+id+"/"+page.id+".esch")[0][1],"SCH");
  for(const id of Object.keys(manifest.pcbs))assert.equal(rows("PCB/"+id+".epcb")[0][1],"PCB");
  for(const [id,d] of Object.entries(manifest.devices)){assert.ok(id);if(d.attributes.Symbol)assert.ok(files.has("SYMBOL/"+d.attributes.Symbol+".esym"));if(d.attributes.Footprint)assert.ok(files.has("FOOTPRINT/"+d.attributes.Footprint+".efoo"));}
  for(const bd of Object.values(manifest.boards)){if(bd.schematic)assert.ok(manifest.schematics[bd.schematic]);if(bd.pcb)assert.ok(manifest.pcbs[bd.pcb]);}
  const boardFiles=[...files.keys()].filter(n=>n.endsWith(".epcb")).map(rows),sheetFiles=[...files.keys()].filter(n=>n.endsWith(".esch")).map(rows);
  for(const b of boardFiles){
    const placed=new Set(b.filter(r=>r[0]==="COMPONENT").map(r=>r[1])), footprints=new Map(b.filter(r=>r[0]==="ATTR" && r[7]==="Footprint").map(r=>[r[3],r[8]])),nets=new Set(b.filter(r=>r[0]==="NET").map(r=>r[1]));
    for(const r of b.filter(r=>r[0]==="PAD_NET")){assert.ok(placed.has(r[1]) && nets.has(r[3]));const lands=rows("FOOTPRINT/"+footprints.get(r[1])+".efoo");assert.ok(lands.some(p=>p[0]==="PAD" && p[1]===r[4] && p[5]===r[2]));}
  }
  return {manifest,boardFiles,sheetFiles,files,rows};
}
const pro=open([fixture("demo-easyeda.epro")]), pb=board(pro.model), ps=sheet(pro.model), pv=item(pb,"via"), placement=item(pb,"part"), sym=item(ps,"part"), track=item(pb,"track");
pv.y+=2.54;pv.diameter+=.127;pv.net="RADIO_Ω";placement.x-=3.81;placement.layer="Bottom";placement.angle=-90;placement.pinNets["1"]="EDITED";
sym.mirror=true;sym.angle=90;sym.value="changed Ω";sym.parameters={Tolerance:"2%"};sym.showValue=false;
track.width=.305;track.points[1][0]+=.127;
const pw=item(ps,"wire");pw.points[0][0]+=1.27;pw.net="CONNECT_1";
ps.items.push({id:Waffle.id(),kind:"netlabel",x:pw.points[0][0],y:pw.points[0][1],text:pw.net});
ps.items.push({id:Waffle.id(),kind:"bus",points:[[5.08,-2.54],[10.16,-2.54]],net:"A[0..3]"});
ps.items.push({id:Waffle.id(),kind:"label",x:-5.08,y:5.08,text:"Edited 電",size:1.778});
const pexp=save(pro), graph=proGraph(pexp.files[0].bytes);
assert.equal(pexp.files.length,1);assert.equal(pexp.details.edition,"pro");assert.ok(pexp.files[0].name.endsWith(".epro"));
const rawP=graph.boardFiles[0].find(r=>r[0]==="COMPONENT"), devP=graph.boardFiles[0].find(r=>r[0]==="ATTR" && r[3]===rawP[1] && r[7]==="Device");
const rawS=graph.sheetFiles[0].find(r=>r[0]==="ATTR" && r[3]==="Designator" && r[4]===placement.ref)[2];
const sAttrs=Object.fromEntries(graph.sheetFiles[0].filter(r=>r[0]==="ATTR" && r[2]===rawS).map(r=>[r[3],r[4]]));
assert.equal(devP[8],sAttrs.Device);assert.equal(rawP[7]["Unique ID"],sAttrs["Unique ID"]);
const gate=graph.sheetFiles[0].find(r=>r[0]==="COMPONENT" && r[1]===rawS)[2];
assert.ok(graph.rows("SYMBOL/"+sAttrs.Symbol+".esym").some(r=>r[0]==="PART" && r[1]===gate));
const rawVia=graph.boardFiles[0].find(r=>r[0]==="VIA" && r[3]===pv.net);
close(rawVia[5]*.0254,pv.x);close(-rawVia[6]*.0254,pv.y);close(rawVia[8]*.0254,pv.diameter);
assert.ok(graph.sheetFiles[0].some(r=>r[0]==="WIRE" && r[2][0][0]===pw.points[0][0]/.254));
const pr=open(pexp.files).model;Waffle.validate(pr);
const revivedB=board(pr),revivedS=sheet(pr),rp=revivedB.items.find(i=>i.ref===placement.ref),rs=revivedS.items.find(i=>i.ref===sym.ref);
assert.equal(rp.layer,"Bottom");assert.equal(rp.pinNets["1"],"EDITED");assert.equal(rs.value,"changed Ω");assert.equal(rs.parameters.Tolerance,"2%");assert.equal(rs.showValue,false);
equalPins(pins(pro.model,pb,placement.ref),pins(pr,revivedB,placement.ref));equalPins(pins(pro.model,ps,sym.ref),pins(pr,revivedS,sym.ref));
assert.ok(revivedS.items.some(i=>i.kind==="netlabel" && i.text===pw.net));assert.ok(revivedS.items.some(i=>i.kind==="bus" && i.net==="A[0..3]"));assert.ok(revivedS.items.some(i=>i.kind==="label" && i.text==="Edited 電"));
const mixed=copy(standard.model);
mixed.documents.push(copy(ps));
const legacy=WaffleTranslatorProvenance.toLegacy(mixed,[standard.provenance,pro.provenance]);
legacy.documents.at(-1).sourceEncoding="easyeda-pro";legacy.documents[0].sourceEncoding="easyeda-standard";
assert.throws(()=>save({model:legacy}),/both editions/);
const converted=save({model:legacy},{edition:"standard"});assert.equal(converted.report.filter(x=>x.kind==="EasyEDA document edition" && x.status==="approximated").length,1);
const cross=save(standard,{scope:"document",documentId:b.id,edition:"pro"}), editedSlot=board(open(cross.files).model).items.find(i=>i.number==="S1");
close(editedSlot.slotLength,1.2);close(editedSlot.slotAngle,45);close(editedSlot.maskExpansion,.0508);close(editedSlot.pasteExpansion,-.0254);assert.equal(editedSlot.plated,false);
const native=copy(standard.model);assert.equal(save({model:native},{edition:"pro",scope:"documents"}).files.length,2);
const one=save(pro,{scope:"document",documentId:ps.id}),selfContained=proGraph(one.files[0].bytes);assert.equal(selfContained.boardFiles.length,0);assert.equal(selfContained.sheetFiles.length,1);
assert.ok(Object.keys(selfContained.manifest.symbols).length>0);
// Saved again, a part read from Pro keeps its Unique ID (it was renewed on every save), and a footprint
// polyline stays one POLY (it was split into a LINE per segment, which reads back as that many shapes).
{
  const uid=g=>{const k=g.sheetFiles[0].find(r=>r[0]==="ATTR" && r[3]==="Designator" && r[4]===placement.ref)[2];return g.sheetFiles[0].find(r=>r[0]==="ATTR" && r[2]===k && r[3]==="Unique ID")[4];};
  const reopened=open(pexp.files);
  assert.equal(uid(proGraph(save(reopened).files[0].bytes)),uid(graph),"the Unique ID survives a second save");
  const drawn=copy(pro.model), part=item(board(drawn),"part"), def=drawn.library.find(d=>d.id===part.def);
  def.footprint.shapes.push({kind:"path",layer:"Silk",style:"silk",points:[[0,0],[2.54,0],[2.54,2.54],[0,2.54]],closed:false,width:.254});
  const out=proGraph(save({model:drawn},{edition:"pro"}).files[0].bytes);
  const fid=out.boardFiles[0].find(r=>r[0]==="ATTR" && r[3]===out.boardFiles[0].find(c=>c[0]==="COMPONENT")[1] && r[7]==="Footprint")[8];
  const silk=out.rows("FOOTPRINT/"+fid+".efoo").filter(r=>(r[0]==="POLY" || r[0]==="LINE") && r[4]===3);
  assert.deepEqual(silk.filter(r=>JSON.stringify(r).includes("100")).map(r=>[r[0],r[0]==="POLY"?r[6].length:0]),[["POLY",9]],"one POLY of four points");
}
// A reopened, unchanged Pro project saves to the same bytes. File names and uuids came from the random
// ids of the documents and library entries, and the ids of new primitives skipped those the reopened
// file used, so every save renamed every file and renumbered every primitive. A board saved on its own
// has no schematic to carry its components' Unique IDs: they come from the board it was read from.
// (The first save names unnamed wires by their net and the footprint each device uses, so the project
// is saved once before the comparison.)
{
  const at={date:new Date(0)}, fresh=open(save(open([fixture("demo-easyeda.epro")]),at).files);
  const once=save(fresh,at), twice=save(open(once.files),at);
  assert.deepEqual(twice.files.map(f=>[f.name,[...f.bytes]]),once.files.map(f=>[f.name,[...f.bytes]]),"a second save of a reopened Pro project writes the same bytes");
  const alone=save(fresh,{...at,scope:"document",documentId:board(fresh.model).id}), again=save(open(alone.files),at);
  assert.deepEqual([...again.files[0].bytes],[...alone.files[0].bytes],"and so does a board saved on its own");
}
console.log("PASS edited Pro project and selected sheet, package owners, linked devices and footprint-pad-net references, mil/inch axes, named wires/buses, Unicode, mirrored symbol pins and bottom footprints");
{
  const p=Waffle.project("EasyEDAOracles"), sDoc=sheet(p), bDoc=board(p);
  p.library.push({
    id:"dual",name:"DUAL_OP",prefix:"U",value:"LM358",
    symbol:{parts:2,shapes:[],pins:[
      {x:-2.54,y:0,number:"1",name:"OUTA",part:1,electrical:2},
      {x:2.54,y:0,number:"3",name:"INA+",part:1,electrical:0},
      {x:-2.54,y:0,number:"7",name:"OUTB",part:2,electrical:2},
      {x:2.54,y:0,number:"5",name:"INB+",part:2,electrical:0},
      {x:0,y:-2.54,number:"8",name:"VCC",part:0,electrical:7},
      {x:0,y:2.54,number:"9",name:"NC",part:0,electrical:4}
    ]},
    footprint:{name:"KO_PKG",pads:[{x:0,y:0,number:"1",w:1,h:1,shape:"rect",layer:"Top",drill:0}],
      shapes:[{kind:"path",points:[[1,1],[3,1],[3,3],[1,3]],layer:"Top",keepout:true,fill:true,closed:true}]}
  });
  sDoc.items.push(
    {id:"g1",kind:"part",def:"dual",ref:"U1",value:"LM358",part:1,x:0,y:0,angle:0},
    {id:"g2",kind:"part",def:"dual",ref:"U1",value:"LM358",part:2,x:20,y:0,angle:0}
  );
  bDoc.items.push(
    {id:"u1-pcb",kind:"part",def:"dual",ref:"U1",value:"LM358",x:0,y:0,angle:0,layer:"Top",pinNets:{}},
    {id:"ko-layer",kind:"graphic",layer:"Keepout",closed:true,width:.1,points:[[0,0],[5,0],[5,5],[0,5]]},
    {id:"ko-top",kind:"graphic",layer:"Top",keepout:true,fill:true,closed:true,width:0,points:[[10,0],[15,0],[15,5],[10,5]]},
    {id:"ko-open",kind:"graphic",layer:"Keepout",closed:false,width:.1,points:[[20,0],[25,0]]},
    {id:"ko-kind",kind:"keepout",points:[[30,0],[35,0],[35,5],[30,5]]},
    {id:"ko-kind-bottom",kind:"keepout",layer:"Bottom",points:[[40,0],[45,0],[45,5],[40,5]]}
  );
  const std=save({model:p},{edition:"standard"}), stdSch=JSON.parse(std.files.find(f=>f.name.endsWith("Schematic.json") || JSON.parse(f.text).head.docType==="1").text);
  const stdPcb=JSON.parse(std.files.find(f=>JSON.parse(f.text).head.docType==="3").text);
  const stdLibs=stdSch.shape.filter(s=>s.startsWith("LIB~"));
  assert.equal(stdLibs.length,2);
  assert.ok(stdLibs.some(s=>s.includes("T~P~") && s.includes("~U1.1~")) && stdLibs.some(s=>s.includes("T~P~") && s.includes("~U1.2~")));
  assert.ok(stdLibs.some(s=>s.includes("P~show~2~7~")),"Gate 2 pin 7 exported when item.part===2 without item.unit");
  assert.ok(stdLibs.every(s=>s.includes("P~show~4~8~")),"Power pin electrical 7 exports as EasyEDA type 4");
  assert.ok(stdLibs.every(s=>s.includes("P~show~0~9~")),"Passive pin exports as EasyEDA Undefined (0)");
  assert.ok(!std.report.some(r=>r.kind==="Symbol pin" && r.status!=="kept"));
  const stdCutouts=stdPcb.shape.filter(s=>s.startsWith("SOLIDREGION~") && s.includes("~cutout~"));
  assert.equal(stdCutouts.length,4,"closed Keepout, Top keepout and keepout items export as cutout SOLIDREGIONs");
  // SOLIDREGION~layer~net~path~type~id: the raw layer field. All-layer keepouts sit on Multi-Layer (11).
  // In board X order: ko-layer (Keepout), ko-top (Top), ko-kind (no layer), ko-kind-bottom (Bottom).
  const startX=s=>+/^M\s*(-?[\d.]+)/.exec(s.split("~")[3])[1];
  assert.deepEqual(stdCutouts.slice().sort((a,b)=>startX(a)-startX(b)).map(s=>s.split("~")[1]),["11","1","11","2"]);
  assert.ok(!stdPcb.shape.some(s=>s.includes("~solid~")),"keepouts never export as solid copper fills");
  assert.ok(!stdPcb.shape.some(s=>s.startsWith("TRACK~")),"non-closed keepout is not emitted as copper track");
  assert.equal(std.report.find(r=>r.ref.object==="ko-layer").status,"approximated");
  assert.equal(std.report.find(r=>r.ref.object==="ko-top").status,"approximated");
  assert.equal(std.report.find(r=>r.ref.object==="ko-open").status,"dropped");
  for(const koId of ["ko-kind","ko-kind-bottom"])assert.equal(std.report.find(r=>r.ref.object===koId).status,"approximated");
  assert.ok(stdPcb.shape.find(s=>s.startsWith("LIB~")).includes("~cutout~") && !stdPcb.shape.find(s=>s.startsWith("LIB~")).includes("~solid~"));
  assert.deepEqual(stdPcb.shape.find(s=>s.startsWith("LIB~")).split("#@$").filter(s=>s.startsWith("SOLIDREGION~")).map(s=>s.split("~")[1]),["1"],"Top footprint keepout keeps TopLayer");
  assert.equal(std.report.find(r=>r.kind==="Footprint artwork").status,"approximated");
  const stdRe=open(std.files).model, stdReSch=sheet(stdRe), stdRePcb=board(stdRe);
  assert.equal(stdReSch.items.filter(i=>i.kind==="part").length,2);
  assert.ok(stdReSch.items.some(i=>i.kind==="part" && i.unit===2));
  assert.ok(Waffle.pins(stdReSch.items.find(i=>i.unit===2),stdRe.library.find(d=>d.id===stdReSch.items.find(x=>x.unit===2).def),"schematic").some(q=>q.number==="7"));
  assert.ok(stdReSch.items.every(i=>Waffle.pins(i,stdRe.library.find(d=>d.id===i.def),"schematic").find(q=>q.number==="8").electrical===7));
  assert.ok(stdReSch.items.every(i=>Waffle.pins(i,stdRe.library.find(d=>d.id===i.def),"schematic").find(q=>q.number==="9").electrical===4),"EasyEDA Undefined imports as passive, not power");
  const stdAgain=save({model:stdRe},{edition:"standard"}), againSch=JSON.parse(stdAgain.files.find(f=>JSON.parse(f.text).head.docType==="1").text);
  const againLibs=againSch.shape.filter(s=>s.startsWith("LIB~"));
  assert.ok(againLibs.length && againLibs.every(s=>s.includes("P~show~0~9~") && s.includes("P~show~4~8~")),"Undefined stays Undefined and Power stays Power over a second round trip");
  assert.equal(stdRePcb.items.filter(i=>i.kind==="graphic" && (i.layer==="Keepout" || i.keepout===true)).length,4,"board keepouts round-trip as keepout regions");
  assert.deepEqual(stdRePcb.items.filter(i=>i.kind==="graphic" && (i.layer==="Keepout" || i.keepout===true)).map(i=>i.layer).sort(),["Bottom","Keepout","Keepout","Top"],"single-layer copper cutouts keep their layer while Multi cutouts map to Keepout");
  assert.equal(stdRe.library.find(d=>d.id===stdRePcb.items.find(i=>i.kind==="part").def).footprint.shapes.filter(s=>s.layer==="Top" && s.keepout===true).length,1,"Top footprint keepout round-trips as Top copper keepout shape");

  const proOut=save({model:p},{edition:"pro"}), pg=proGraph(proOut.files[0].bytes);
  const symName=[...pg.files.keys()].find(n=>n.startsWith("SYMBOL/"));
  const symRows=pg.rows(symName), pin8=symRows.find((r,idx)=>r[0]==="PIN" && symRows[idx+1]?.[4]==="8");
  assert.equal(pin8[3],4,"Pro PIN electrical type 7 exports as 4");
  const pin9=symRows.find((r,idx)=>r[0]==="PIN" && symRows[idx+1]?.[4]==="9");
  assert.equal(pin9[3],0,"Pro PIN passive exports as Undefined (0)");
  assert.equal(pg.sheetFiles[0].filter(r=>r[0]==="COMPONENT").length,2);
  assert.ok(pg.sheetFiles[0].some(r=>r[0]==="COMPONENT" && String(r[2]).endsWith(".2")),"Pro gate 2 uses .2 when item.part===2");
  assert.ok(!pg.boardFiles[0].some(r=>["FILL","LINE","POLY"].includes(r[0])),"Pro board never emits FILL/LINE/POLY for keepouts");
  const fooName=[...pg.files.keys()].find(n=>n.startsWith("FOOTPRINT/"));
  assert.ok(!pg.rows(fooName).some(r=>["FILL","LINE","POLY"].includes(r[0])),"Pro footprint never emits FILL/LINE/POLY for keepouts");
  assert.equal(pg.boardFiles[0].filter(r=>r[0]==="REGION").length,4,"Pro board exports closed keepouts as REGION");
  assert.equal(pg.rows(fooName).filter(r=>r[0]==="REGION").length,1,"Pro footprint exports closed keepout as REGION");
  for(const koId of ["ko-layer","ko-top","ko-kind","ko-kind-bottom"])assert.equal(proOut.report.find(r=>r.ref.object===koId).status,"approximated");
  assert.equal(proOut.report.find(r=>r.ref.object==="ko-open").status,"dropped");
  assert.equal(proOut.report.find(r=>r.kind==="Footprint artwork").status,"approximated");
  const proRe=open(proOut.files).model, proReSch=sheet(proRe);
  assert.equal(proReSch.items.filter(i=>i.kind==="part").length,2);
  assert.ok(proReSch.items.some(i=>i.kind==="part" && i.unit===2));
  assert.ok(Waffle.pins(proReSch.items.find(i=>i.unit===2),proRe.library.find(d=>d.id===proReSch.items.find(x=>x.unit===2).def),"schematic").some(q=>q.number==="7"));
  const proPin=n=>Waffle.pins(proReSch.items[0],proRe.library.find(d=>d.id===proReSch.items.find(i=>i.kind==="part").def),"schematic").find(q=>q.number===n).electrical;
  assert.deepEqual([proPin("8"),proPin("9")],[7,4],"Pro Power and Undefined pins import as power and passive");
  console.log("PASS EasyEDA power pins (type 4), item.part multi-unit gates, and keepout cutouts/drops in Standard & Pro");
}

async function usedRulesInFirstSave() {
  for(const n of ["i18n","i18n-core","import-export","design-query-record","format-2-codec","format-2-units","format-2-values","format-2-model","import-sidecars"])require(require("../support/app-source-paths.cjs").appFile(n+".js"));
  const cleanup=require("../support/import-worker.cjs")({client:true});
  const C=WaffleTranslatorClient, E=WaffleImportExport, M=WaffleFormat2Model;
  const prepare=(src,edition="standard",provenance=src.provenance)=>E.prepare({format:"easyeda",edition,project:src.model,provenance});
  const features=plan=>plan.report.kinds.filter(k=>k.kind.startsWith("Board rule "));
  const table=plan=>JSON.parse(plan.files[0].text).DRCRULE?.Default || {};
  function projected(src){
    const storage=M.fromEditor(src.model),project=M.manifest(storage.manifest).project;
    for(const {file} of storage.files){
      const read=M.parse(WaffleFormat2.serialize(file));
      if(read.header.kind==="library")project.library.push(M.library(read));
      if(["schematic","pcb"].includes(read.header.kind))project.documents.push(M.document(read));
    }
    return {...src,model:project};
  }
  try{
    const source={name:"one-board.json",bytes:enc(JSON.stringify({head:{docType:"3"},shape:[],DRCRULE:{Default:{clearance:.2/.254}}}))};
    const src=await C.import([source]), rules=src.provenance.classRuleDefaults[0].rules;
    assert.deepEqual(Array.from(rules).filter(r=>r.explicit).map(r=>r.type),["clearance"]);
    const observations=src.provenance.classRuleDefaults;
    const old={...src.provenance,classRuleDefaults:[]};
    const thin={...src.provenance,files:src.provenance.files.map(f=>({...f,bytes:undefined}))};
    // This test transport passes VM values directly. Recreate the host-side structured clone.
    const hostProvenance=copy(src.provenance);
    hostProvenance.files.forEach((f,i)=>{f.bytes=new Uint8Array(src.provenance.files[i].bytes);});
    const entry={scopeId:"easyeda-rule-check",adopted:true,names:[source.name],documents:Array.from(src.model.documents,d=>d.id),report:copy(src.report),provenance:hostProvenance};
    const sidecars=await WaffleImportSidecars.prepare([entry]),ref=sidecars.refs[0];
    const restored=WaffleImportSidecars.restore(WaffleImportSidecars.parse(sidecars.files.get(ref.path),ref)).provenance;
    assert.deepEqual(copy(restored.classRuleDefaults),copy(observations));
    const reopened=projected(src);
    const importedClearance=reopened.model.rules.list.find(r=>r.type==="clearance");
    assert.ok(WaffleUUID.isV7(importedClearance.id));
    assert.deepEqual(copy(importedClearance.origin),{kind:"default",key:"clearance-1"});
    const importedWidth=reopened.model.rules.list.find(r=>r.type==="width");
    assert.equal(importedWidth.scope.source,"object");close(importedWidth.min,.25);
    assert.equal(importedWidth.max,null,"the imported minimum leaves the maximum unset");
    for(const evidence of [src.provenance,old,thin,restored]){
      const only=await prepare(reopened,"standard",evidence), rows=features(only);
      assert.deepEqual(Object.keys(table(only)),["clearance"]);close(table(only).clearance*.254,.2);
      assert.deepEqual(Array.from(rows,r=>[r.kind,r.kept,r.approximated,r.dropped]),[["Board rule clearance",1,0,0]]);
      const intoPro=await prepare(reopened,"pro",evidence);
      assert.equal(intoPro.report.kinds.find(k=>k.kind==="Board design rules").approximated,1);
    }
    const all=await C.import([fixture("demo-easyeda-pcb.json")]),real=await prepare(all);
    assert.deepEqual(Object.keys(table(real)).sort(),["clearance","trackWidth","viaHoleD","viaHoleDiameter"]);
    assert.equal(features(real).reduce((n,r)=>n+r.kept,0),3);assert.ok(features(real).every(r=>r.dropped===0));
    const authored=projected(src),width=authored.model.rules.list.find(r=>r.type==="width");
    width.min=.15; // A deliberate edit back to the native stock value, distinct from inherited .25.
    const emitted=await prepare(authored);
    assert.deepEqual(Object.keys(table(emitted)).sort(),["clearance","trackWidth"]);close(table(emitted).trackWidth*.254,.15);
    const limited=projected(src), bounded=limited.model.rules.list.find(r=>r.type==="width");
    bounded.min=.31;bounded.max=.45;
    const savedLimit=projected(limited), limitedPlan=await prepare(savedLimit);
    close(savedLimit.model.rules.list.find(r=>r.type==="width").max,.45);
    close(table(limitedPlan).trackWidth*.254,.31);
    assert.equal(features(limitedPlan).find(k=>k.kind==="Board rule width").approximated,1,"Standard loses an authored maximum even though the minimum is written");
    const limitedRoundTrip=await C.import(limitedPlan.files.map(f=>({name:f.name,bytes:enc(f.text)})));
    const widthRoundTrip=limitedRoundTrip.model.rules.list.find(r=>r.type==="width");
    close(widthRoundTrip.min,.31);assert.equal(widthRoundTrip.max,null);
    const rename=projected(src),alias=rename.model.rules.list.find(r=>r.type==="width");
    alias.id="board-width-authored";alias.name="Prototype width";
    const aliased=await prepare(rename);
    close(table(aliased).trackWidth*.254,.25);assert.equal(features(aliased).find(k=>k.kind==="Board rule width").approximated,1);
    const disabled=projected(src),switchedOff=disabled.model.rules.list.find(r=>r.type==="width");
    switchedOff.enabled=false;switchedOff.name="Disabled evaluated width";
    const disabledPlan=await prepare(disabled);assert.equal(features(disabledPlan).find(k=>k.kind==="Board rule width").dropped,1);
    assert.ok(!Object.hasOwn(table(disabledPlan),"trackWidth"));
    const additional=projected(src),native=additional.model.rules.list.find(r=>r.type==="width");
    additional.model.rules.list.push({...native,id:"explicit-identical",name:"Equal stock but explicit",priority:2,min:.15});
    const shadowed=await prepare(additional);
    assert.equal(features(shadowed).find(k=>k.kind==="Board rule width").dropped,1);
    assert.ok(!Object.hasOwn(table(shadowed),"trackWidth"),"a shadowed rule must not replace the effective width");
    const noRules=await C.import([{...source,bytes:enc(JSON.stringify({head:{docType:"3"},shape:[],DRCRULE:{Default:{}}}))}]);
    assert.deepEqual(Object.keys(table(await prepare(noRules))),[]);
    assert.equal((await prepare(noRules,"pro")).report.kinds.some(k=>k.kind==="Board design rules"),false);
    assert.equal(observations,src.provenance.classRuleDefaults);
    console.log("PASS actual first Save counts only sourced or authored EasyEDA rule dimensions, using typed scopes, historical source and native storage reopens");
  }finally{cleanup();}
}
// A pour cutout is a hole, shelved or not, a shelved pour has no copper, and filled copper that no pour makes is reported.
{
  const p=Waffle.project("Pours"), d=board(p), square=(x,fields)=>({kind:"polygon",layer:"Top",net:"GND",closed:true,points:[[x,0],[x+5,0],[x+5,5],[x,5]],...fields});
  d.items=[square(0,{id:"live"}),square(10,{id:"cutout",cutout:true}),square(40,{id:"shelvedCutout",cutout:true,shelved:true}),square(20,{id:"shelved",shelved:true})];
  d.pcbDrawing={annotations:{},pours:[WafflePCBPours.region([[[30,0],[35,0],[35,5],[30,5]]],"Top","GND")]};
  const row=(out,id)=>out.report.find(r=>r.ref.object===id), std=save({model:p},{edition:"standard"}), pro=save({model:p},{edition:"pro"});
  const shapes=JSON.parse(std.files.find(f=>JSON.parse(f.text).head.docType==="3").text).shape.map(s=>s.split("~"));
  assert.deepEqual(shapes.filter(s=>["COPPERAREA","SOLIDREGION"].includes(s[0])).map(s=>[s[0],s[0]==="COPPERAREA"?s[2]:s[1],s[0]==="COPPERAREA"?s[3]:s[4]]),[["COPPERAREA","1","GND"],["SOLIDREGION","1","cutout"],["SOLIDREGION","1","cutout"]]);
  assert.equal(proGraph(pro.files[0].bytes).boardFiles[0].filter(r=>r[0]==="POUR").length,1);
  assert.equal(proGraph(pro.files[0].bytes).boardFiles[0].filter(r=>r[0]==="REGION").length,2);
  for(const id of ["cutout","shelvedCutout"]) assert.deepEqual([row(std,id).status,row(pro,id).status,row(pro,id).reason],["approximated","approximated",row(pro,"cutout").reason]);
  for(const out of [std,pro]) {
    assert.match(row(out,"shelved").reason,/no copper/);assert.equal(row(out,"shelved").status,"dropped");
    assert.deepEqual(out.report.filter(r=>r.kind==="Filled copper region").map(r=>r.status),["dropped"]);
  }
  assert.equal(d.items.length,4,"the design keeps its shelved pour");
}
// Pin names and numbers show where EasyEDA shows them, on any side of the symbol and however the part is placed,
// and a save writes them on the pin: reading it back finds the same pins and no second text.
for(const len of [10,0]){
  const rows=a=>enc(a.map(r=>JSON.stringify(r)).join("\n")), sides=[["1","IN",-30,0,0,1,1],["2","OUT",30,0,180,0,1],["3","VCC",0,30,270,1,0],["4","GND",0,-30,90,1,1],["5","NC",30,10,180,0,0]];
  const symbol=[["DOCTYPE","SYMBOL","1.1"],["HEAD",{symbolType:2}],["PART","IC.1",{}],["RECT","r",-20,20,20,-20,0,0,0,"st",0],...sides.flatMap(([number,name,x,y,rot,showName,showNumber])=>[
    ["PIN","p"+number,1,null,x,y,len,rot,null,0,0,1],["ATTR","n"+number,"p"+number,"Pin Number",number,0,showNumber,x,y,0,"st",0],["ATTR","m"+number,"p"+number,"Pin Name",name,0,showName,x,y,0,"st",0]])];
  const places=[["U1",0,0],["U2",90,0],["U3",0,1],["U4",90,1]];
  const source=WaffleZip.create([{name:"project.json",data:enc(JSON.stringify({schematics:{s:{name:"S",sheets:[{name:"P1",id:1}]}},pcbs:{},boards:{},symbols:{ic:{title:"IC",type:2}},footprints:{},devices:{d:{title:"IC",attributes:{Symbol:"ic"}}}}))},
    {name:"SYMBOL/ic.esym",data:rows(symbol)},{name:"SHEET/s/1.esch",data:rows([["DOCTYPE","SCH","1.1"],...places.flatMap(([ref,angle,mirror],k)=>[
      ["COMPONENT","c"+k,"IC.1",200*k,0,angle,mirror,{},0],["ATTR","r"+k,"c"+k,"Designator",ref],["ATTR","d"+k,"c"+k,"Device","d"]])])}],{date:new Date(2000,0,1)});
  // What the sheet paints for one placed part: each text with the point it is drawn at, its side and its turn.
  function painted(model,ref) {
    const part=sheet(model).items.find(i=>i.ref===ref), out=[];let at,turn=0;
    const ctx={save(){turn=0;},restore(){},translate(x,y){at=[x,y];},rotate(a){turn=a;},scale(){},setTransform(){},fillRect(){},measureText:s=>({width:s.length}),
      fillText(text){out.push([text,Math.round((at[0]-part.x)*100)/100+0,Math.round((at[1]-part.y)*100)/100+0,this.textAlign,Math.round(turn*180/Math.PI)+0].join(" "));}};
    WaffleSchAppearance.pinText(ctx,part,model.library.find(d=>d.id===part.def),10,false);
    return out.sort();
  }
  const drawing=model=>{const def=model.library.find(d=>d.id===sheet(model).items.find(i=>i.ref==="U1").def),r=n=>Math.round(n*1e3)/1e3+0;return {
    pins:def.symbol.pins.map(p=>[p.number,p.name,r(p.x),r(p.y),p.orientation,r(p.length),!!p.hideName,!!p.hideNumber]).sort(),shapes:def.symbol.shapes.length,texts:def.symbol.shapes.filter(s=>s.kind==="text").length};};
  const first=open([{name:"ic.epro",bytes:source}]).model, want=drawing(first), refs=places.map(p=>p[0]), shown=refs.map(ref=>painted(first,ref));
  if(len)assert.deepEqual(want.pins,[["1","IN",-7.62,0,"left",2.54,false,false],["2","OUT",7.62,0,"right",2.54,true,false],["3","VCC",0,-7.62,"up",2.54,false,true],
    ["4","GND",0,7.62,"down",2.54,false,false],["5","NC",7.62,-2.54,"right",2.54,true,true]]);
  else assert.deepEqual(want.pins.map(p=>p[4]),["left","right","up","down","right"],"a pin with no line points where its rotation says");
  assert.deepEqual([want.shapes,want.texts],[len?6:1,0],"a body and one line per pin");
  // Text, x, y, alignment, turn: names start .6 mm inside the body end, numbers sit over the middle of the pin.
  if(len)assert.deepEqual(shown,[
    ["1 -6.35 -0.25 center 0","2 6.35 -0.25 center 0","4 -0.25 6.35 center -90","GND 0 4.48 left -90","IN -4.48 0 left 0","VCC 0 -4.48 right -90"],
    ["1 -0.25 6.35 center -90","2 -0.25 -6.35 center -90","4 6.35 -0.25 center 0","GND 4.48 0 right 0","IN 0 4.48 left -90","VCC -4.48 0 left 0"],
    ["1 6.35 -0.25 center 0","2 -6.35 -0.25 center 0","4 -0.25 6.35 center -90","GND 0 4.48 left -90","IN 4.48 0 right 0","VCC 0 -4.48 right -90"],
    ["1 -0.25 6.35 center -90","2 -0.25 -6.35 center -90","4 -6.35 -0.25 center 0","GND -4.48 0 left 0","IN 0 4.48 left -90","VCC 4.48 0 right 0"]]);
  for(const edition of ["pro","standard"]) {
    let model=first,files;
    for(let pass=0;pass<2;pass++) {
      const next=save({model},{edition}).files;
      model=open(next).model;
      assert.deepEqual(refs.map(ref=>painted(model,ref)),shown,edition+" pass "+pass+" shows the same pin text");
      const got=drawing(model);
      assert.deepEqual([got.shapes,got.texts],[want.shapes,want.texts],edition+" pass "+pass+" adds no text or line");
      assert.deepEqual(got.pins,want.pins);
      files=next;
    }
    if(edition==="pro"){
      const members=WaffleImportFormats.unzip(files[0].bytes), sym=txt(members.get([...members.keys()].find(k=>k.startsWith("SYMBOL/")))).trim().split("\n").map(r=>JSON.parse(r));
      assert.ok(!sym.some(r=>r[0]==="TEXT"));
      assert.deepEqual(sym.filter(r=>r[0]==="ATTR" && r[3]==="NAME").map(r=>[r[4],r[6]]),sides.map(p=>[p[1],p[5]]));
      assert.deepEqual(sym.filter(r=>r[0]==="PIN").map(r=>[r[6],(r[7]+360)%360]),sides.map(p=>[len,p[4]]));
    }
  }
  console.log("PASS EasyEDA pin names and numbers ("+(len?"pin lines":"no pin lines")+"): four sides, hidden text, rotated and mirrored parts, and two Pro and Standard round trips");
}
// Mechanical layers EasyEDA has none for: Pro takes one of its custom layers for each, with the name; Standard has only
// its Mechanical layer, which they share, and the report says so. A custom layer read from Pro keeps its number.
{
  const p=Waffle.project("Mechanical"),d=p.documents.find(d=>d.kind==="pcb"),keys=[2,17,19,20,21,31,32].map(n=>"Mechanical "+n);
  d.outline=[[0,0],[40,0],[40,40],[0,40]];
  d.items=keys.map((layer,i)=>({id:"g"+i,kind:"graphic",layer,width:.1,points:[[1,1+i],[4+i,1+i]]}));
  d.layerNames={"Mechanical 32":"F.Stiffener"};
  p.library=[{id:"f",name:"F",prefix:"U",footprint:{name:"F",pads:[],shapes:[{kind:"path",layer:"Mechanical 32",width:.1,points:[[0,0],[9,0]]}]}}];
  d.items.push({id:"u",kind:"part",def:"f",ref:"U1",x:20,y:20,angle:0,layer:"Top"});
  const scope={scope:"document",documentId:d.id}, drawn=m=>m.items.filter(i=>i.kind==="graphic"), told=r=>r.report.filter(x=>x.kind==="Mechanical layer").map(x=>x.reason);
  const pro=save({model:p},{edition:"pro",...scope}), read=open(pro.files), back=board(read.model);
  assert.ok(!pro.report.some(r=>r.status==="dropped" && /graphic|artwork/i.test(r.kind)));
  assert.equal(new Set(drawn(back).map(i=>i.layer)).size,keys.length);
  assert.ok(Object.values(back.layerNames).includes("F.Stiffener"));
  const stiffener=Object.keys(back.layerNames).find(k=>back.layerNames[k]==="F.Stiffener");
  assert.ok(read.model.library.some(def=>def.footprint?.shapes?.some(s=>s.layer===stiffener)),"the footprint's drawing is on the same layer");
  assert.equal(told(pro).length,keys.length);
  assert.ok(told(pro).some(s=>/^Mechanical 32 "F\.Stiffener" is on EasyEDA layer \d+ in the file\.$/.test(s)));
  // One line moved: the others are the file's own records, and every line stays on its layer.
  const rows=out=>[...WaffleImportFormats.unzip(out.files[0].bytes)].filter(([k])=>k.startsWith("PCB/")).flatMap(([,v])=>txt(v).trim().split("\n").map(r=>JSON.parse(r)));
  drawn(back).at(-1).points[0][0]+=1;
  const again=save(read,{edition:"pro",scope:"document",documentId:back.id}), at=out=>rows(out).filter(r=>r[0]==="LINE").map(r=>r[4]).sort(), table=out=>rows(out).filter(r=>r[0]==="LAYER" && r[2]==="CUSTOM").map(r=>r.slice(1,4).join()).sort();
  assert.deepEqual([at(again),table(again),told(again)],[at(pro),table(pro),[]]);
  // Layers 13 and 14 are the editor's own; INNER_n is an inner copper layer, 15 to 46.
  const own=structuredClone(p), plan=own.documents.find(x=>x.id===d.id);plan.items=["Mechanical","Mechanical 16","Inner 1"].map((layer,i)=>({id:"o"+i,kind:"graphic",layer,width:.1,points:[[1,1+i],[4,1+i]]}));
  const titles=new Map(rows(save({model:own},{edition:"pro",...scope})).filter(r=>r[0]==="LAYER").map(r=>[r[1],r[2]]));
  assert.deepEqual([13,14,15].map(n=>titles.get(n)),["DOCUMENT","MECHANICAL","INNER_1"]);
  const std=save({model:p},{edition:"standard",...scope});
  assert.deepEqual(told(std),["Mechanical 2, Mechanical 17, Mechanical 19, Mechanical 20, Mechanical 21, Mechanical 31, Mechanical 32 \"F.Stiffener\" share EasyEDA's Mechanical layer 15 in the file."]);
  assert.equal(drawn(board(open(std.files).model)).length,keys.length);
  console.log("PASS EasyEDA mechanical layers: a custom layer each in Pro, one shared layer in Standard");
}
require("../support/async-suite.cjs")(usedRulesInFirstSave);
