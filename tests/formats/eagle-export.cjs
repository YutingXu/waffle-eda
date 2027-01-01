"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
for (const name of ["model","sch-objects","hierarchy","board-shape","board-shape-sources","net-intent","signals",
  "altium-rules","altium-ids","pcb-draw","component-classes","query","rules","project-rules","pcb-pours","pcb-import","stackup","source-file","sexpr", "import-formats",
  "import-eagle","import-link","io","altium-rule-conversion","import-rules","translator-table","translator-registry","translator-provenance","format-2-codec","format-2-units","format-2-values","format-2-model","translator-adapters",
  "translators","messages","net-ties","erc","export-eagle","translator-exports"]) require(require("../support/app-source-paths.cjs").appFile(name+".js"));
const A = Waffle, T = WaffleTranslators, E = WaffleEagleExport, S = WaffleBoardShape, encoder = new TextEncoder();
const root = path.join(__dirname,"../fixtures/import");
const file = (name,text) => ({name,bytes:encoder.encode(text)});
const data = name => fs.readFileSync(path.join(root,name),"utf8");
const importPair = files => T.import(files,{source_rules:"use"});
const positions = p => p.map(v=>+v.toFixed(4)+0);
const sort = values => values.map(value=>JSON.stringify(value)).sort();
function write(model,provenance,options) {
  const rows = [];
  const out = E.export(model,{provenance,...options},{add(kind,status,source,reason,count=1) {
    assert.ok(source.file && status && kind && count>0);
    if (status !== "kept") assert.ok(reason,kind+" has no explanation");
    rows.push({kind,status,source,reason,count});
  }});
  return {...out,rows};
}
function records(project,doc,kind) {
  const defs = new Map(project.library.map(def=>[def.id,def]));
  if (kind === "part") return sort(doc.items.filter(i=>i.kind === kind).map(i=>[i.ref,i.unit || 1,
    !!i.mirror,i.layer || "",...positions([i.x,i.y,i.angle || 0]),i.value || "",
    sort(A.pins(i,defs.get(i.def),doc.kind).map(p=>[p.number,...positions(p.at),p.w,p.h,p.drill,p.shape,p.layer]))]));
  if (kind === "track" || kind === "wire") return sort(doc.items.filter(i=>i.kind === kind).flatMap(i=>i.points.slice(1).map((p,index)=>
    [i.net,i.layer,i.width,...sort([positions(i.points[index]),positions(p)])])));
  if (kind === "via") return sort(doc.items.filter(i=>i.kind === kind).map(i=>[i.net,...positions([i.x,i.y,i.drill,i.diameter]),i.fromLayer,i.toLayer]));
  if (kind === "polygon") return sort(doc.items.filter(i=>i.kind === kind).map(i=>[i.net,i.layer,i.pourIndex,i.clearance,i.fillMode,
    i.points.map(p=>positions(Array.isArray(p)?p:[p.x,p.y]))]));
  throw Error("Unexpected fixture vector "+kind);
}
const sch = data("demo-eagle.sch").replace("<libraries>", "<description>Example &amp; text</description><libraries>");
const board = data("demo-eagle.brd").replace("<plain>", '<plain><dimension x1="0" y1="0" x2="2" y2="0" x3="1" y3="1" layer="47" width="0.1" textsize="1"/>')
  .replace("<autorouter>", '<autorouter><pass name="Legacy" refer=""><param name="OldSetting" value="1"/></pass>');
const original = importPair([file("Pair.sch",sch),file("Pair.brd",board)]);
const state = original.model, [sheet,second,layout] = state.documents;
assert.deepEqual(state.documents.map(d=>d.kind),["schematic","schematic","pcb"]);
const before = A.clone(state);
const placed = layout.items.find(item=>item.kind === "part" && item.ref === "J1");
const track = layout.items.find(item=>item.kind === "track");
const editedWire = sheet.items.find(item=>item.kind === "wire");
placed.x += 2.54; placed.angle += 90; track.points[1][0] += 0.1524; editedWire.points[1][1] += 0.254;
sheet.items.push({kind:"frame",id:"author-frame",x:0,y:0,w:10,h:10});
const saved = JSON.stringify(state);
const out = write(state,original.provenance,{scope:"project"});
assert.equal(JSON.stringify(state),saved);
assert.deepEqual(out.files.map(f=>f.name),["Pair.sch","Pair.brd"]);
assert.equal(out.details.outputs[0].documentIds.length,2);
assert.match(out.files[0].text,/<description>Example &amp; text<\/description>/);
assert.match(out.files[1].text,/<dimension /);
assert.ok(out.files.every((f,i)=>f.text !== [sch,board][i]));
const droppedFrame = out.rows.filter(r=>r.source.object === "author-frame");
assert.deepEqual(droppedFrame.map(r=>[r.kind,r.status,r.count]),[["frame","dropped",1]]);
assert.deepEqual(out.rows.filter(r=>r.kind === "Original EAGLE pass").map(r=>[r.status,r.count]),[["dropped",1]]);
assert.deepEqual(out.rows.filter(r=>r.kind === "Original EAGLE dimension").map(r=>[r.status,r.count]),[["kept",1]]);
assert.ok(!out.rows.some(r=>r.kind === "Design rule"),"stock rules and rules emitted to EAGLE must not count as source losses");
const exchange = T.export("eagle",state,{scope:"project",provenance:original.provenance});
assert.deepEqual(exchange.files,out.files);
assert.equal(exchange.report.translator,"eagle");
assert.equal(exchange.report.kinds.find(row=>row.kind === "frame").dropped,1);
{
  const Q = WaffleDesignQueryRecord, ruled = A.clone(state);
  const base = ruled.rules.list.find(r=>r.type === "clearance" && Q.toSelector(r.scope)?.kind === "all");
  const pair = {...base,id:"used-typed-rule",scope:Q.selector("net","SIG"),scope2:Q.selector("net","GND"),gap:.55};
  ruled.rules.keys = {...ruled.rules.keys,ruleSets:[{name:"Dormant",enabled:false}]};
  const width = ruled.rules.list.find(r=>r.type === "width" && Q.toSelector(r.scope)?.kind === "all");
  ruled.rules.list.unshift({...width,id:"disabled-width",set:"Dormant",priority:1,min:9});
  ruled.rules.list.push(pair,{...pair,id:"unused-typed-rule",scope:Q.selector("net","UNUSED")},
    {...pair,id:"disabled-pair",set:"Dormant"});
  const report = write(ruled,original.provenance,{scope:"project"});
  assert.deepEqual(report.rows.filter(row=>row.kind === "Design rule").map(row=>[row.source.object,row.status,row.count]),
    [["used-typed-rule","dropped",1]]);
  assert.match(report.files[1].text,/<param name="msWidth" value="0.254mm"\/>/);
}
const read = importPair(out.files.map(f=>file(f.name,f.text))).model, [outSheet,outSecond,outBoard] = read.documents;
assert.deepEqual(read.documents.map(d=>d.kind),state.documents.map(d=>d.kind));
for (const kind of ["part","track","via","polygon"]) assert.deepEqual(records(read,outBoard,kind),records(state,layout,kind),kind);
assert.notDeepEqual(records(read,outBoard,"part"),records(before,before.documents[2],"part"));
assert.notDeepEqual(records(read,outBoard,"track"),records(before,before.documents[2],"track"));
for(const [from,to] of [[sheet,outSheet],[second,outSecond]]) {
  assert.deepEqual(records(read,to,"part"),records(state,from,"part"));
  assert.deepEqual(records(read,to,"wire"),records(state,from,"wire"));
}
assert.notDeepEqual(records(read,outSheet,"wire"),records(before,before.documents[0],"wire"));
assert.deepEqual(S.bounds(S.current(outBoard)).map(v=>+v.toFixed(3)),S.bounds(S.current(layout)).map(v=>+v.toFixed(3)));
assert.equal(S.current(outBoard).cutouts.length,1);
assert.ok(S.current(outBoard).contour.some(s=>s.kind==="arc"));
assert.deepEqual(WaffleRules.stored(outBoard,read).defaults,WaffleRules.stored(layout,state).defaults);
assert.deepEqual(WaffleRules.stored(outBoard,read).nets,WaffleRules.stored(layout,state).nets);
{
  for (const name of ["format-2-codec","format-2-units","format-2-values","format-2-model"]) require(require("../support/app-source-paths.cjs").appFile(name+".js"));
  const M = WaffleFormat2Model, F = WaffleFormat2;
  const imported = importPair([file("Saved.brd",board),file("Other.brd",board)]);
  const edited = imported.model, first = edited.documents.find(d=>d.kind === "pcb");
  const owns = rule=>rule.boards?.includes(first.id);
  const width = edited.rules.list.find(r=>owns(r) && r.origin?.kind === "default" && r.type === "width");
  const ring = edited.rules.list.find(r=>owns(r) && r.type === "annularRing");
  const stock = edited.rules.list.find(r=>owns(r) && r.type === "routingTopology");
  const authored = {...stock,id:A.id()};
  delete authored.origin;
  width.min = .31;
  width.max = .45;
  ring.min = .27;
  edited.rules.list[edited.rules.list.indexOf(stock)] = authored;
  const saved = M.fromEditor({model:edited,provenance:imported.provenance});
  const reopened = M.manifest(M.parse(F.serialize(saved.manifest))).project;
  for (const {file:member} of saved.files) {
    const loaded = M.parse(F.serialize(member));
    if (loaded.header.kind === "library") reopened.library.push(M.library(loaded));
    if (["schematic","pcb"].includes(loaded.header.kind)) reopened.documents.push(M.document(loaded));
  }
  const restored = reopened.rules.list.find(r=>r.id === width.id);
  assert.ok(WaffleUUID.isV7(restored.id));
  assert.deepEqual(restored.origin,width.origin,"the native save retains the stock template identity");
  assert.equal(restored.max,.45);
  const exported = write(reopened,saved.provenance,{scope:"document",documentId:first.id});
  const losses = exported.rows.filter(r=>r.kind === "Design rule").map(r=>[r.source.object,r.status,r.count]);
  assert.deepEqual(sort(losses),sort([[width.id,"approximated",1],[ring.id,"dropped",1],[authored.id,"dropped",1]]));
  assert.match(exported.files[0].text,/<param name="msWidth" value="0.31mm"\/>/);
  assert.ok(exported.rows.some(r=>r.kind === "Original EAGLE dimension" && r.status === "kept"));
  const other = reopened.documents.find(d=>d.kind === "pcb" && d.id !== first.id);
  assert.ok(!write(reopened,saved.provenance,{scope:"document",documentId:other.id}).rows.some(r=>r.kind === "Design rule"));
  const roundTrip = importPair(exported.files.map(f=>file(f.name,f.text))).model;
  const roundTripWidth = roundTrip.rules.list.find(r=>r.type === "width" && WaffleDesignQueryRecord.isAll(r.scope));
  assert.equal(roundTripWidth.min,.31);
  assert.equal(roundTripWidth.max,null);
}
const xml = WaffleEagleImport.parseXML(out.files[0].text);
const sheetItems = node=>node.children.flatMap(child=>[child,...sheetItems(child)]);
const all = sheetItems(xml);
assert.ok(all.some(row=>row.name === "pinref") && all.some(row=>row.name === "connect"));
assert.equal(all.filter(row=>row.name === "instance" && row.attrs.part === "IC1").length,2);
const single = write(state,original.provenance,{scope:"document",documentId:layout.id});
assert.equal(single.files.length,1);
assert.match(single.files[0].name,/\.brd$/);
const schOnly = importPair([file("Only.sch",data("demo-eagle.sch"))]);
const only = write(schOnly.model,schOnly.provenance,{scope:"project"});
assert.deepEqual(only.files.map(f=>f.name),["Only.sch"]);
assert.equal(importPair(only.files.map(f=>file(f.name,f.text))).model.documents.length,2);
const stale = {...original.provenance,files:original.provenance.files.map(member=>({...member,
  bytes:member.name.endsWith(".brd") ? encoder.encode("different bytes") : member.bytes}))};
const regenerated = write(state,stale,{scope:"document",documentId:layout.id});
assert.ok(regenerated.rows.some(r=>r.kind==="Original EAGLE data" && r.status==="dropped"));
assert.doesNotMatch(regenerated.files[0].text,/<dimension /);
const bottom = importPair([file("Mirrored.sch",data("review/eagle-mr90.sch")),file("Mirrored.brd",data("review/eagle-mr90.brd"))]);
const mirrored = importPair(write(bottom.model,bottom.provenance,{scope:"project"}).files.map(f=>file(f.name,f.text)));
for(const [i,d] of bottom.model.documents.entries())
  assert.deepEqual(records(mirrored.model,mirrored.model.documents[i],"part"),records(bottom.model,d,"part"));
const native = A.project("Native");
const [nativeSheet,nativeBoard] = native.documents;
native.library.push({id:"part",name:"Part",prefix:"J",value:"pin",symbol:{pins:[{x:0,y:0,number:"1",name:"PIN",electrical:4}],shapes:[]},
  footprint:{name:"Pin pad",pads:[{x:0,y:0,number:"1",w:1,h:1,shape:"round",layer:"Top",drill:0}],shapes:[]}});
nativeSheet.items.push({id:"connector",kind:"part",def:"part",ref:"J1",value:"pin",x:1,y:2,angle:0});
nativeBoard.items.push({id:"loose-pad",kind:"pad",number:"3",x:4,y:5,w:1.2,h:1.2,shape:"round",layer:"Top",drill:0,net:"SENSE"});
const nativeSingle = write(native,undefined,{scope:"document",documentId:nativeSheet.id});
assert.match(nativeSingle.files[0].text,/<package name="Pin_pad">/);
assert.match(nativeSingle.files[0].text,/<connect gate="G\$1" pin="PIN" pad="1"\/>/);
const padExport = write(native,undefined,{scope:"document",documentId:nativeBoard.id});
assert.match(padExport.files[0].text,/<contactref element="PAD" pad="3"\/>/);
assert.deepEqual(padExport.rows.filter(row=>row.kind === "pad").map(row=>[row.source.object,row.status]),[["loose-pad","approximated"]]);
// An unconnected via is drilled, so the board keeps it: EAGLE vias live in signals, so it gets one
// of its own (named clear of the design's nets). A slot written as a round EAGLE hole is reported.
{
  const free = A.project("Free"), freeBoard = free.documents.find(d=>d.kind === "pcb");
  freeBoard.items.push({id:"bare-via",kind:"via",x:8,y:8,diameter:.6,drill:.3,layer:"Multi",net:""},
    {id:"vcc-via",kind:"via",x:12,y:8,diameter:.6,drill:.3,layer:"Multi",net:"VCC"},
    {id:"named-like-eagle",kind:"track",layer:"Top",width:.2,points:[[1,1],[2,1]],net:"N$1"},
    {id:"slot-hole",kind:"pad",number:"",x:20,y:8,w:4,h:.8,shape:"round",layer:"Multi",drill:.8,slotLength:4,plated:false});
  const brd = write(free,undefined,{scope:"document",documentId:freeBoard.id});
  const text = brd.files[0].text, signals = [...text.matchAll(/<signal name="([^"]*)"[^>]*>([\s\S]*?)<\/signal>/g)];
  const viaIn = name => signals.filter(m=>m[1] === name).map(m=>(m[2].match(/<via /g) || []).length);
  assert.deepEqual(viaIn("VCC"),[1]);
  assert.deepEqual(viaIn("N$2"),[1],"the unconnected via has its own signal");
  assert.match(text,/<via x="8" y="-8" extent="1-16" drill="0.3" diameter="0.6"/);
  const row = id => brd.rows.filter(r=>r.source.object === id).map(r=>[r.status,r.reason]);
  assert.deepEqual(row("bare-via"),[["approximated","The unconnected via is written in a signal of its own."]]);
  assert.deepEqual(row("slot-hole").map(r=>r[0]),["approximated"]);
  const back = importPair(brd.files.map(f=>file(f.name,f.text))).model.documents.find(d=>d.kind === "pcb");
  assert.deepEqual(back.items.filter(i=>i.kind === "via").map(i=>[i.x,i.y,i.net]).sort(),[[12,8,"VCC"],[8,8,"N$2"]]);
}
// Locks: a locked EAGLE element imports as a locked part (the editor's lock), is written back as
// locked="yes" and reads back locked; an unlocked one has no lock; unlocking in Waffle writes none.
{
  const census = fs.readFileSync(path.join(__dirname,"../fixtures/census/eagle/census.brd"),"utf8");
  assert.equal((census.match(/<element [^>]*locked="yes"/g) || []).length,1,"the census board has one locked element");
  const parts = model => model.documents.find(d=>d.kind === "pcb").items.filter(i=>i.kind === "part");
  const locks = model => Object.fromEntries(parts(model).map(i=>[i.ref,Object.hasOwn(i,"locked") ? i.locked : "none"]));
  const imported = importPair([file("census.brd",census)]);
  assert.deepEqual(locks(imported.model),{U1:true,U2:"none",J1:"none"});
  const brd = doc => write(imported.model,imported.provenance,{scope:"document",documentId:doc.id}).files[0].text;
  const board = imported.model.documents.find(d=>d.kind === "pcb");
  const text = brd(board), element = ref => text.match(new RegExp('<element name="'+ref+'"[^>]*>'))?.[0] || "";
  assert.match(element("U1"),/ locked="yes"/);
  assert.doesNotMatch(element("U2")+element("J1"),/locked=/);
  assert.deepEqual(locks(importPair([file("census.brd",text)]).model),{U1:true,U2:"none",J1:"none"},"the lock survives the round trip");
  delete parts(imported.model).find(i=>i.ref === "U1").locked;
  assert.doesNotMatch(brd(board),/locked=/,"an unlocked part is written without a lock");
}
// Pad details the model holds: a roundrect corner with no ratio of its own is the model's default
// (Waffle.padCornerRatio), an SMD's mask opening is on its own side (a bottom tent on a top pad
// leaves it open), a through pad is tented only on both sides, and a full stack is reported.
// Keep-outs go to the EAGLE restrict layer that blocks what they block (Waffle.keepoutBlocks).
{
  const free = A.project("Pads"), board = free.documents.find(d=>d.kind === "pcb");
  free.library.push({id:"fp",name:"FP",footprint:{name:"FP",shapes:[],pads:[
    {number:"1",x:0,y:0,w:.8,h:.95,shape:"roundrect",layer:"Top",drill:0},
    {number:"2",x:2,y:0,w:.8,h:.95,shape:"rect",layer:"Top",drill:0,tent:{bottom:true}},
    {number:"3",x:4,y:0,w:.8,h:.95,shape:"rect",layer:"Top",drill:0,tent:{top:true}},
    {number:"4",x:6,y:0,w:1.6,h:1.6,shape:"round",layer:"Multi",drill:.8,tent:{top:true}},
    {number:"5",x:8,y:0,w:1.6,h:1.6,shape:"round",layer:"Multi",drill:.8,stackMode:"full",padStack:{Top:{w:1.6,h:1.6},"Inner 1":{w:1.2,h:1.2},Bottom:{w:1.6,h:1.6}}}]}});
  const ring = (x,y) => [[x,y],[x+2,y],[x+2,y+2],[x,y+2],[x,y]];
  board.items.push({id:"u1",kind:"part",def:"fp",ref:"U1",value:"",x:10,y:10,angle:0,layer:"Top",pinNets:{}},
    {id:"ko-all",kind:"graphic",layer:"Top",keepout:true,points:ring(0,0),closed:true,fill:true,width:0},
    {id:"ko-via",kind:"graphic",layer:"Top",keepout:true,keepoutRestrictions:1,points:ring(5,0),closed:true,fill:true,width:0},
    {id:"ko-tracks",kind:"graphic",layer:"Keepout",keepoutRestrictions:2,points:ring(10,0),closed:true,fill:true,width:0});
  const out = write(free,undefined,{scope:"document",documentId:board.id}), text = out.files[0].text;
  const smd = name => text.match(new RegExp('<smd name="'+name+'"[^>]*>'))[0], pad = name => text.match(new RegExp('<pad name="'+name+'"[^>]*>'))[0];
  assert.match(smd("1"),/ roundness="36"/,"0.18 of the shorter side, the model's default corner");
  assert.doesNotMatch(smd("2"),/stop=/,"a bottom tent does not cover a top pad");
  assert.match(smd("3"),/ stop="no"/);
  assert.doesNotMatch(pad("4"),/stop=/,"a through pad tented on one side keeps its openings");
  const row = id => out.rows.filter(r=>r.source.object === id).map(r=>[r.status,r.reason]);
  assert.deepEqual(out.rows.filter(r=>r.source.object === "fp/pad/5").map(r=>r.status),["approximated"],"the full stack's inner row is not written");
  assert.deepEqual(row("ko-all"),[["kept",undefined]]);
  assert.match(text,/<polygon width="0" layer="41">\s*<vertex x="0" y="0"\/>/);
  assert.equal(row("ko-via")[0][0],"approximated");
  assert.match(text,/<polygon width="0" layer="43">\s*<vertex x="5" y="0"\/>/,"a via-only keep-out is a via restrict area");
  assert.equal(row("ko-tracks")[0][0],"approximated");
  assert.doesNotMatch(text,/layer="43">\s*<vertex x="10"/,"a track-only keep-out restricts no via");
}

// A gate offset (where EAGLE places a gate when its device is added) has no field: the writer says so.
{
  const pair = ["census.sch","census.brd"].map(n=>file(n,fs.readFileSync(path.join(__dirname,"../fixtures/census/eagle",n),"utf8")));
  const imported = importPair(pair), out = write(imported.model,imported.provenance,{scope:"project"});
  assert.deepEqual(out.rows.filter(r=>r.kind === "Original EAGLE gate offset").map(r=>[r.status,r.count]),[["approximated",1]],"gate B at (25.4, 0)");
  assert.ok(imported.model.documents.some(d=>(d.notes || []).some(t=>/gate offsets/.test(t))),"the import says it too");
}

// The census pair round trip keeps each power pad on one net: U1's GND@1 is an unwired pwr pin (EAGLE
// joins it to GND) whose pad EP is on board signal GND, so the written schematic puts it on GND as well.
// Every written pin on a board signal is on that signal in the schematic, by pin reference or, for a
// pwr pin that no net references, by EAGLE's join to the net named after the pin.
{
  const pair = ["census.sch","census.brd"].map(n=>file(n,fs.readFileSync(path.join(__dirname,"../fixtures/census/eagle",n),"utf8")));
  const imported = importPair(pair), out = write(imported.model,imported.provenance,{scope:"project"});
  const X = name => WaffleEagleImport.parseXML(out.files.find(f=>f.name.endsWith(name)).text);
  const allOf = (node,name) => node.children.flatMap(c=>[...(c.name===name?[c]:[]),...allOf(c,name)]);
  const sch = X(".sch"), brd = X(".brd"), signal = new Map(), wired = new Map();
  for (const s of allOf(brd,"signal")) for (const c of allOf(s,"contactref")) signal.set(c.attrs.element+"/"+c.attrs.pad,s.attrs.name);
  for (const n of allOf(sch,"net")) for (const r of allOf(n,"pinref")) wired.set(r.attrs.part+"/"+r.attrs.gate+"/"+r.attrs.pin,n.attrs.name);
  const sets = new Map(allOf(sch,"deviceset").map(d=>[d.attrs.name,d])), symbols = new Map(allOf(sch,"symbol").map(s=>[s.attrs.name,s]));
  const pads = [];
  for (const part of allOf(sch,"part")) {
    const set = sets.get(part.attrs.deviceset), device = allOf(set,"device").find(d=>(d.attrs.name || "") === (part.attrs.device || ""));
    for (const c of device ? allOf(device,"connect") : []) {
      const gate = allOf(set,"gate").find(g=>g.attrs.name === c.attrs.gate), pin = allOf(symbols.get(gate.attrs.symbol),"pin").find(q=>q.attrs.name === c.attrs.pin);
      const net = wired.get(part.attrs.name+"/"+c.attrs.gate+"/"+c.attrs.pin) ?? (pin.attrs.direction === "pwr" ? c.attrs.pin.replace(/@.*$/,"") : null);
      for (const pad of c.attrs.pad.split(/\s+/)) if (signal.has(part.attrs.name+"/"+pad)) pads.push({pad:part.attrs.name+"/"+pad,direction:pin.attrs.direction,board:signal.get(part.attrs.name+"/"+pad),net});
    }
  }
  const at = pad => pads.find(p=>p.pad === pad);
  assert.deepEqual([at("U1/EP")?.board,at("U1/EP")?.net,at("U1/EP")?.direction],["GND","GND","pwr"],"U1 EP is on GND in the board and the schematic");
  assert.deepEqual([at("U1/1")?.board,at("U1/1")?.net],["VCC","VCC"],"VDD, wired to VCC, stays on VCC");
  // B1 (GND@2 in the source, on no board signal) keeps EAGLE's @n name, so it stays a pwr pin that EAGLE joins to GND.
  const b1 = allOf(sch,"connect").find(c=>c.attrs.pad === "B1"), u1 = sets.get(allOf(sch,"part").find(p=>p.attrs.name === "U1").attrs.deviceset);
  const b1Pin = allOf(symbols.get(allOf(u1,"gate").find(g=>g.attrs.name === b1?.attrs.gate)?.attrs.symbol) || {children:[]},"pin").find(q=>q.attrs.name === b1?.attrs.pin);
  assert.deepEqual([b1?.attrs.pin,b1Pin?.attrs.direction],["GND@2","pwr"],"U1 B1 is written as pwr pin GND@2");
  // SENSE (board) and SENSE_OUT (schematic) are named apart in the census sources themselves.
  assert.deepEqual(pads.filter(p=>p.net?.toUpperCase() !== p.board.toUpperCase()).map(p=>p.pad+" "+p.board+"/"+p.net),["U1/2 SENSE/SENSE_OUT"],"no power pad changes net");
}

// The census board saved as EAGLE reads back with what the import held: keep-outs on their restrict
// layers (not copper), the pour cutout, pad and via lands with their restring stacks, tenting, paste,
// corner ratios, via shapes, do-not-populate, part labels and curved copper as arcs. One oblong pad
// (J1.3, an offset pad the import centres) does not share the board's long-pad ratio and is written round.
{
  const census = fs.readFileSync(path.join(__dirname,"../fixtures/census/eagle/census.brd"),"utf8");
  const first = importPair([file("census.brd",census)]), board = first.model.documents.find(d=>d.kind === "pcb");
  const out = write(first.model,first.provenance,{scope:"document",documentId:board.id}), text = out.files[0].text;
  assert.doesNotMatch(text,/<polygon width="0" layer="(1|16)">/,"no keep-out is written as copper");
  assert.match(text,/<polygon width="0" layer="16" pour="cutout">/);
  assert.match(text,/<param name="rvPadBottom" value="0.35"\/>/,"the bottom restring that sizes the stacked lands is kept");
  assert.match(text,/<param name="psElongationLong" value="80"\/>/);
  const again = importPair([file("census.brd",text)]).model, back = again.documents.find(d=>d.kind === "pcb");
  const r4 = v => typeof v === "number" ? Math.round(v*1e4)/1e4 : v;
  const keep = o => JSON.parse(JSON.stringify(o,(k,v)=>["id","def","sourceName","link","pinNets","value"].includes(k) ? undefined : r4(v)));
  const of = (doc,kind,pick) => doc.items.filter(i=>i.kind === kind).map(pick).map(v=>JSON.stringify(keep(v))).sort();
  const keepouts = i => ({layer:i.layer,keepout:i.keepout,restrictions:i.keepoutRestrictions,points:i.points});
  assert.deepEqual(of(back,"graphic",i=>i).filter(t=>/keepout|Restrictions/.test(t)),of(board,"graphic",i=>i).filter(t=>/keepout|Restrictions/.test(t)),"keep-outs");
  assert.equal(of(back,"graphic",keepouts).filter(t=>/"keepout":true|restrictions/.test(t)).length,3,"tRestrict, bRestrict and vRestrict");
  assert.deepEqual(of(back,"polygon",i=>({layer:i.layer,cutout:!!i.cutout,net:i.net,points:i.points})),of(board,"polygon",i=>({layer:i.layer,cutout:!!i.cutout,net:i.net,points:i.points})),"pours and the cutout");
  const via = i => ({x:i.x,y:i.y,diameter:i.diameter,drill:i.drill,stackMode:i.stackMode,padStack:i.padStack,shape:i.shape,tent:i.tent});
  assert.deepEqual(of(back,"via",via),of(board,"via",via),"via lands, shapes and tenting");
  const track = i => ({layer:i.layer,net:i.net,width:i.width,arc:i.arc ? {c:i.arc.c,r:i.arc.r,sweep:Waffle.arcSweep(i.arc)} : null,ends:[i.points[0],i.points.at(-1)]});
  assert.deepEqual(of(back,"track",track),of(board,"track",track),"tracks and arcs");
  const defsOf = model => new Map(model.library.map(d=>[d.id,d]));
  const parts = (model,doc) => Object.fromEntries(doc.items.filter(i=>i.kind === "part").map(i=>[i.ref,{dnp:!!i.dnp,locked:!!i.locked,
    // The labels that are drawn: a field with no label is written hidden, so nothing else appears.
    labels:keep((i.boardLabels || []).filter(l=>l.field === "ref" ? i.showRef !== false : i.showValue !== false).map(l=>({field:l.field,at:l.at,angle:l.angle,size:l.size,layer:l.layer,width:l.width,justify:l.justify,mirrored:l.mirrored}))),
    pads:keep(defsOf(model).get(i.def).footprint.pads.map(p=>({n:p.number,w:p.w,h:p.h,shape:p.shape,tent:p.tent,noPaste:p.noPaste,ratio:p.roundrectRadiusRatio,stack:p.padStack})))}]));
  const want = parts(first.model,board), have = parts(again,back);
  for (const ref of Object.keys(want)) {
    assert.deepEqual(have[ref],want[ref],ref);
  }
  assert.deepEqual([want.J1.pads.find(p=>p.n === "3").shape,have.J1.pads.find(p=>p.n === "3").shape],["oval","oval"]);
  assert.equal(out.rows.filter(r=>r.kind === "Footprint pad" && r.status === "approximated").length,0,"offset pad now round-trips natively via shape=offset and psElongationOffset");
}
{
  const p = A.project("EagleOracles"), [sDoc,bDoc] = p.documents;
  p.library.push({
    id:"dual",name:"DUAL",prefix:"U",value:"OP2",
    symbol:{parts:2,shapes:[{kind:"path",points:[[-2.54,-2.54],[2.54,-2.54],[2.54,2.54],[-2.54,2.54]],closed:true,part:0}],pins:[
      {x:-5.08,y:0,number:"1",name:"IN1",part:1,electrical:0},
      {x:5.08,y:0,number:"2",name:"OUT1",part:1,electrical:2},
      {x:-5.08,y:0,number:"3",name:"IN2",part:2,electrical:0},
      {x:5.08,y:0,number:"4",name:"OUT2",part:2,electrical:2},
      {x:0,y:-5.08,number:"5",name:"VCC",part:0,electrical:7},
      {x:0,y:5.08,number:"6",name:"GND",electrical:7}
    ]},
    footprint:{name:"SOIC6",pads:[
      {number:"1",x:-2,y:-1,w:.6,h:.6,shape:"rect",layer:"Top",drill:0},
      {number:"2",x:-2,y:0,w:.6,h:.6,shape:"rect",layer:"Top",drill:0},
      {number:"3",x:-2,y:1,w:.6,h:.6,shape:"rect",layer:"Top",drill:0},
      {number:"4",x:2,y:1,w:.6,h:.6,shape:"rect",layer:"Top",drill:0},
      {number:"5",x:2,y:0,w:.6,h:.6,shape:"rect",layer:"Top",drill:0},
      {number:"6",x:2,y:-1,w:.6,h:.6,shape:"rect",layer:"Top",drill:0}
    ],shapes:[{kind:"text",x:1,y:2,text:"PIN1",size:1,angle:30,layer:"Silk",style:"silk"}]}
  });
  sDoc.items.push(
    {id:"vcc",kind:"power",text:"VCC",style:"bar",x:0,y:0},
    {id:"gnd",kind:"power",text:"GND",style:"gnd",x:10,y:0},
    {id:"u1-a",kind:"part",def:"dual",ref:"U1",value:"OP2",unit:1,x:20,y:0,angle:0},
    {id:"u1-b",kind:"part",def:"dual",ref:"U1",value:"OP2",unit:2,x:40,y:0,angle:0}
  );
  bDoc.items.push(
    {id:"u1-top-mir",kind:"part",def:"dual",ref:"U1",value:"OP2",x:10,y:10,angle:90,layer:"Top",mirror:true,pinNets:{}},
    {id:"u2-bot-fb",kind:"part",def:"dual",ref:"U2",value:"OP2",x:30,y:10,angle:90,layer:"Bottom",refAt:[1,2],valueAt:[-1,-2],pinNets:{}}
  );
  const exp = write(p,undefined,{scope:"project"});
  const schXml = WaffleEagleImport.parseXML(exp.files.find(f=>f.name.endsWith(".sch")).text);
  const brdXml = WaffleEagleImport.parseXML(exp.files.find(f=>f.name.endsWith(".brd")).text);
  const allOf = (node,name) => node.children.flatMap(c=>[...(c.name===name?[c]:[]),...allOf(c,name)]);
  const symByName = name => allOf(schXml,"symbol").find(s=>s.attrs.name===name);
  const vccSyms = allOf(schXml,"symbol").filter(s=>s.attrs.name.startsWith("VCC-supply"));
  const gndSyms = allOf(schXml,"symbol").filter(s=>s.attrs.name.startsWith("GND-supply"));
  assert.equal(vccSyms.length,1);assert.equal(gndSyms.length,1);
  assert.ok(allOf(vccSyms[0],"wire").every(w=>+w.attrs.y1>=0 && +w.attrs.y2>=0) && allOf(vccSyms[0],"wire").some(w=>+w.attrs.y2===2.54));
  assert.ok(allOf(gndSyms[0],"wire").every(w=>+w.attrs.y1<=0 && +w.attrs.y2<=0) && allOf(gndSyms[0],"wire").some(w=>+w.attrs.y2===-3.81));
  const dualSet = allOf(schXml,"deviceset").find(d=>d.attrs.name==="DUAL");
  const connects = allOf(dualSet,"connect");
  const pads = connects.map(c=>c.attrs.pad);
  assert.equal(connects.length,6);assert.equal(new Set(pads).size,pads.length,"zero duplicate pad connects in multi-gate device");
  assert.deepEqual(connects.filter(c=>c.attrs.pad==="5"||c.attrs.pad==="6").map(c=>c.attrs.gate),["P","P"],"shared pins connect through the power gate");
  const u1Elem = allOf(brdXml,"element").find(e=>e.attrs.name==="U1");
  const u1Pkg = allOf(brdXml,"package").find(k=>k.attrs.name===u1Elem.attrs.package);
  const silkText = allOf(u1Pkg,"text").find(t=>t.attrs.layer==="21");
  assert.ok(silkText && !/M/.test(silkText.attrs.rot),"Top mirrored footprint silkscreen text has no MR flag");
  assert.equal(silkText.attrs.rot,"R330");
  const u2Elem = allOf(brdXml,"element").find(e=>e.attrs.name==="U2");
  const u2Attrs = allOf(u2Elem,"attribute");
  assert.equal(u2Attrs.find(a=>a.attrs.name==="NAME").attrs.layer,"26");
  assert.equal(u2Attrs.find(a=>a.attrs.name==="NAME").attrs.rot,"MR90");
  assert.equal(u2Attrs.find(a=>a.attrs.name==="VALUE").attrs.layer,"28");
  assert.equal(u2Attrs.find(a=>a.attrs.name==="VALUE").attrs.rot,"MR90");
  const rt = importPair(exp.files.map(f=>file(f.name,f.text))).model, [rtSch,rtBrd] = rt.documents;
  assert.equal(rtSch.items.filter(i=>i.kind==="power").length,2);
  assert.equal(rtSch.items.filter(i=>i.kind==="part").length,2);
  const rtU1 = rtBrd.items.find(i=>i.ref==="U1"), rtU1Def = rt.library.find(d=>d.id===rtU1.def);
  const rtSilk = rtU1Def.footprint.shapes.find(s=>s.kind==="text");
  assert.equal(rtSilk.mirrored,false);assert.equal(rtSilk.angle,30);
  const rtU2 = rtBrd.items.find(i=>i.ref==="U2");
  assert.ok(rtU2.boardLabels.every(l=>l.mirrored===true && (l.angle+rtU2.angle)%360===90));
  // EAGLE counts a bottom element from its package turned over left to right, a file's own drawing from the other half turn.
  assert.equal(u2Elem.attrs.rot,"MR270");
  const pins = (doc,library,ref) => { const i = doc.items.find(i=>i.kind==="part"&&i.ref===ref), f = library.find(d=>d.id===i.def).footprint; return f.pads.map(q=>[q.number,...A.world([q.x,q.y],i).map(v=>+v.toFixed(4))]); };
  assert.deepEqual(pins(rtBrd,rt.library,"U2"),pins(bDoc,p.library,"U2"));
  const powerGate = allOf(dualSet,"gate").find(g=>g.attrs.name==="P");
  assert.equal(powerGate.attrs.addlevel,"request");
  assert.deepEqual(symByName(powerGate.attrs.symbol).children.map(c=>[c.name,c.attrs.name,c.attrs.direction]),[["pin","VCC","pas"],["pin","GND","pas"]],"power gate symbol holds only the shared pins (unwired, so written passive)");
  assert.ok(allOf(dualSet,"gate").filter(g=>g.attrs.name!=="P").every(g=>allOf(symByName(g.attrs.symbol),"pin").every(n=>!["VCC","GND"].includes(n.attrs.name))));
  const instAt = (part,gate) => allOf(schXml,"instance").find(n=>n.attrs.part===part && n.attrs.gate===gate);
  assert.deepEqual(["x","y","rot"].map(k=>instAt("U1","P").attrs[k]),["x","y","rot"].map(k=>instAt("U1","G$1").attrs[k]),"unwired power gate is placed on the first gate");
  const rtDual = rt.library.find(d=>d.id===rtSch.items.find(i=>i.kind==="part").def);
  assert.equal(rtDual.symbol.parts,2);
  assert.deepEqual(rtDual.symbol.pins.filter(q=>q.number==="5"||q.number==="6").map(q=>q.part ?? 0),[0,0],"shared pins import back shared");
}
{
  // A shared pin wired on gate 2 only: the power gate goes with gate 2 and the pin reference exists.
  const dual = {
    id:"dual",name:"DUAL",prefix:"U",value:"OP2",
    symbol:{parts:2,shapes:[{kind:"path",points:[[-2.54,-2.54],[2.54,-2.54],[2.54,2.54],[-2.54,2.54]],closed:true}],pins:[
      {x:-5.08,y:0,number:"1",name:"IN1",part:1,electrical:0},{x:5.08,y:0,number:"2",name:"OUT1",part:1,electrical:2},
      {x:-5.08,y:0,number:"3",name:"IN2",part:2,electrical:0},{x:5.08,y:0,number:"4",name:"OUT2",part:2,electrical:2},
      {x:0,y:-5.08,number:"5",name:"VCC",electrical:7},{x:0,y:5.08,number:"6",name:"GND",electrical:7}]},
    footprint:{name:"SOIC6",pads:["1","2","3","4","5","6"].map((number,k)=>({number,x:k<3?-2:2,y:k%3-1,w:.6,h:.6,shape:"rect",layer:"Top",drill:0})),shapes:[]}
  };
  const build = gndOnGate1 => {
    const p = A.project("EagleShared"), sDoc = p.documents[0];
    p.library.push(structuredClone(dual));
    sDoc.items.push(
      {id:"u1-a",kind:"part",def:"dual",ref:"U1",value:"OP2",unit:1,x:20,y:0,angle:0},
      {id:"u1-b",kind:"part",def:"dual",ref:"U1",value:"OP2",unit:2,x:40,y:0,angle:0},
      {id:"vcc",kind:"power",text:"VCC",style:"bar",x:40,y:-10},
      {id:"w-vcc",kind:"wire",points:[[40,-5.08],[40,-10]]},
      ...(gndOnGate1 ? [{id:"gnd",kind:"power",text:"GND",style:"gnd",x:20,y:10},{id:"w-gnd",kind:"wire",points:[[20,5.08],[20,10]]}] : []));
    assert.equal(A.connectivity(sDoc,new Map(p.library.map(d=>[d.id,d]))).byPin.get("u1-b/5"),"VCC");
    const out = write(p,undefined,{scope:"project"}), text = out.files.find(f=>f.name.endsWith(".sch")).text;
    const xml = WaffleEagleImport.parseXML(text);
    const allOf = (node,name) => node.children.flatMap(c=>[...(c.name===name?[c]:[]),...allOf(c,name)]);
    const net = name => allOf(xml,"net").find(n=>n.attrs.name===name);
    const instAt = gate => allOf(xml,"instance").find(n=>n.attrs.part==="U1" && n.attrs.gate===gate);
    return {p,out,text,xml,allOf,net,instAt};
  };
  {
    const {out,text,allOf,net,instAt} = build(false);
    assert.deepEqual(allOf(net("VCC"),"pinref").map(r=>[r.attrs.part,r.attrs.gate,r.attrs.pin]).filter(r=>r[0]==="U1"),[["U1","P","VCC"]],"pinref for the gate-2 shared pin");
    assert.ok(allOf(net("VCC"),"wire").length,"the VCC net keeps its wire");
    assert.deepEqual(["x","y","rot"].map(k=>instAt("P").attrs[k]),["x","y","rot"].map(k=>instAt("G$2").attrs[k]),"power gate is placed on the gate that wires it");
    assert.ok(!out.rows.some(r=>r.kind==="Pin connection"),"a host-gate shared pin needs no loss row");
    const rt = importPair([file("Shared.sch",text)]).model, rtSch = rt.documents[0], defs = new Map(rt.library.map(d=>[d.id,d]));
    const gate2 = rtSch.items.find(i=>i.kind==="part" && i.unit===2);
    assert.equal(rtSch.items.filter(i=>i.kind==="part").length,2);
    assert.equal(A.connectivity(rtSch,defs).byPin.get(gate2.id+"/5"),"VCC","the gate-2 shared pin is still on VCC after import");
  }
  {
    const {out,allOf,net,instAt} = build(true);
    assert.deepEqual(allOf(net("VCC"),"pinref").filter(r=>r.attrs.part==="U1").map(r=>r.attrs.gate+"/"+r.attrs.pin),["P/VCC"]);
    assert.deepEqual(allOf(net("GND"),"pinref").filter(r=>r.attrs.part==="U1").map(r=>r.attrs.gate+"/"+r.attrs.pin),["P/GND"]);
    assert.ok(instAt("P"));
    const row = out.rows.find(r=>r.kind==="Pin connection");
    assert.equal(row?.status,"approximated","a shared pin wired away from the power gate is reported");
    assert.ok(!out.rows.some(r=>r.kind==="Pin connection" && r.status==="dropped"));
  }
}
{
  // EAGLE joins a pwr pin that no net references, shown or hidden, to the net named after the pin as it
  // is written in the file; a pin reference keeps a pwr pin on its own net (EAGLE's own boards put such a
  // pin's pad on the wired net). Waffle keeps a power pin on whatever net it is wired to.
  const POWER = /Power pins not on the net named after the pin/;
  const allOf = (node,name) => node.children.flatMap(c=>[...(c.name===name?[c]:[]),...allOf(c,name)]);
  const build = (def,wired) => {
    const p = A.project("EaglePowerPins"), sDoc = p.documents[0];
    p.library.push(def);
    sDoc.items.push(
      {id:"u1",kind:"part",def:def.id,ref:"U1",value:"REG",x:0,y:0,angle:0},
      {id:"u2",kind:"part",def:def.id,ref:"U2",value:"REG",x:40,y:0,angle:0});
    const defs = new Map(p.library.map(d=>[d.id,d]));
    for (const [id,n,net] of wired) {
      const at = A.pins(sDoc.items.find(i=>i.id===id),defs.get(def.id),"schematic").find(q=>q.number===n).at;
      sDoc.items.push({id:id+"-w"+n,kind:"wire",net,points:[at,[at[0],at[1]-5.08]]});
    }
    const out = write(p,undefined,{scope:"document",documentId:sDoc.id}), text = out.files[0].text, xml = WaffleEagleImport.parseXML(text);
    const dirsOf = ref => {
      const part = allOf(xml,"part").find(n=>n.attrs.name===ref);
      const set = allOf(xml,"deviceset").find(n=>n.attrs.name===part.attrs.deviceset);
      const sym = allOf(xml,"symbol").find(n=>n.attrs.name===allOf(set,"gate")[0].attrs.symbol);
      return Object.fromEntries(allOf(sym,"pin").map(n=>[n.attrs.name,n.attrs.direction]));
    };
    return {out,text,dirsOf};
  };
  const pins = [["VCC",true],["VDD",true],["VOUT",false],["VIN",false],["VDD/IO",false],["vbat",true],["GND",false],["GND",false]]
    .map(([name,hidden],k)=>({x:2.54*k,y:0,number:String(k+1),name,electrical:7,...(hidden ? {hidden} : {})}));
  const reg = {id:"reg",name:"REG",prefix:"U",value:"REG",symbol:{shapes:[],pins},
    footprint:{name:"REG8",pads:pins.map((q,k)=>({number:q.number,x:k,y:0,w:.6,h:.6,shape:"rect",layer:"Top",drill:0})),shapes:[]}};
  // U1: hidden VCC on +5V, hidden VDD unwired (implicitly connects to VDD), visible VOUT unwired, visible VIN on +12V, VDD/IO on VDD/IO (EAGLE names keep
  //     a slash), hidden vbat on VBAT (EAGLE ignores case), GND on GND, and the second GND pin (written
  //     GND@2, which EAGLE shows and joins as GND) on GND_2.
  // U2: every pin on the net named after the pin as it is written, less an @n suffix: both GND pins on GND.
  const {out,text,dirsOf} = build(reg,[["u1","1","+5V"],["u1","4","+12V"],["u1","5","VDD/IO"],["u1","6","VBAT"],["u1","7","GND"],["u1","8","GND_2"],
    ["u2","1","VCC"],["u2","2","VDD"],["u2","3","VOUT"],["u2","4","VIN"],["u2","5","VDD/IO"],["u2","6","vbat"],["u2","7","GND"],["u2","8","GND"]]);
  assert.deepEqual(dirsOf("U1"),{VCC:"pwr",VDD:"pwr",VOUT:"pas",VIN:"pwr","VDD/IO":"pwr",vbat:"pwr",GND:"pwr","GND@2":"pwr"},
    "power pins wired to any net stay pwr (the pin reference keeps them there); only the unwired visible VOUT exports as passive; unwired hidden VDD connects implicitly to VDD");
  assert.deepEqual(dirsOf("U2"),{VCC:"pwr",VDD:"pwr",VOUT:"pwr",VIN:"pwr","VDD/IO":"pwr",vbat:"pwr",GND:"pwr","GND@2":"pwr"},
    "power pins on the net named after their written name stay pwr; a repeated pin name takes EAGLE's @n suffix; a slash is kept");
  assert.ok(out.rows.some(r=>r.source.object==="u1" && r.status==="approximated" && POWER.test(r.reason)),"export report records the demoted power pins on the part");
  assert.ok(!out.rows.some(r=>r.source.object==="u2" && POWER.test(r.reason)),"a part with every power pin on its own net needs no row");
  assert.ok(out.rows.some(r=>r.source.object==="reg/G$1/pin/3" && r.status==="approximated" && POWER.test(r.reason)),
    "export report records the demoted visible power pin 3");
  assert.ok(!out.rows.some(r=>r.source.object==="reg/G$1/pin/4" && POWER.test(r.reason || "")),"VIN, wired to +12V, is not demoted");
  const rt = importPair([file("PowerPins.sch",text)]).model, rtSch = rt.documents[0], rtDefs = new Map(rt.library.map(d=>[d.id,d]));
  const rtU1 = rtSch.items.find(i=>i.kind==="part" && i.ref==="U1"), rtNets = A.connectivity(rtSch,rtDefs).byPin;
  assert.deepEqual(["1","4","8"].map(n=>rtNets.get(rtU1.id+"/"+n)),["+5V","+12V","GND_2"],"wired power pins stay on their nets without shorting to the pin's name");
  assert.equal(rtSch.items.filter(i=>i.kind==="part").map(i=>rtDefs.get(i.def)).flatMap(d=>d.symbol.pins).filter(q=>q.electrical === 7).length,15,
    "every power pin but U1's unwired VOUT reads back as a power pin");
  // A part with no pads writes its pins under their numbers: wired, a power pin stays pwr on any net.
  const bare = build({...structuredClone(reg),id:"bare",footprint:null},[["u1","1","VCC"],["u2","1","1"]]);
  assert.equal(bare.dirsOf("U1")["1"],"pwr","a pin written under its number and wired stays pwr");
  assert.equal(bare.dirsOf("U2")["1"],"pwr","a pin written under its number stays pwr on the net of that number");

  // Unplaced gate with power pins: only gate 1 is placed, so gate 2's VCC/GND are disconnected in Waffle
  // and must be demoted to passive so EAGLE does not join them to global nets.
  {
    const p = A.project("EagleUnplacedPowerGate"), sDoc = p.documents[0];
    p.library.push({
      id:"gated",name:"GATED",prefix:"U",value:"IC",
      symbol:{parts:2,shapes:[],pins:[
        {x:-5.08,y:0,number:"1",name:"IN",part:1,electrical:0},
        {x:5.08,y:0,number:"2",name:"OUT",part:1,electrical:2},
        {x:0,y:-5.08,number:"3",name:"VCC",part:2,electrical:7},
        {x:0,y:5.08,number:"4",name:"GND",part:2,electrical:7}
      ]},
      footprint:{name:"SO4",pads:["1","2","3","4"].map((number,k)=>({number,x:k,y:0,w:.6,h:.6,shape:"rect",layer:"Top",drill:0})),shapes:[]}
    });
    sDoc.items.push({id:"u1-a",kind:"part",def:"gated",ref:"U1",value:"IC",unit:1,x:0,y:0,angle:0});
    const out = write(p,undefined,{scope:"document",documentId:sDoc.id}), xml = WaffleEagleImport.parseXML(out.files[0].text);
    const part = allOf(xml,"part").find(n=>n.attrs.name==="U1");
    const set = allOf(xml,"deviceset").find(n=>n.attrs.name===part.attrs.deviceset);
    const g2 = allOf(set,"gate").find(g=>g.attrs.name==="G$2");
    const g2Sym = allOf(xml,"symbol").find(s=>s.attrs.name===g2.attrs.symbol);
    assert.deepEqual(Object.fromEntries(allOf(g2Sym,"pin").map(n=>[n.attrs.name,n.attrs.direction])),{VCC:"pas",GND:"pas"},
      "unplaced gate power pins export as passive so EAGLE does not silently join them");
    assert.ok(out.rows.some(r=>r.source.object==="u1-a" && r.status==="approximated" && POWER.test(r.reason)));
    const rtRows = [];
    WaffleImportFormats.readSet([file("UnplacedGate.sch",out.files[0].text)],{fidelity:{add:(kind,status,source,reason)=>rtRows.push({kind,status,source,reason})}});
    assert.ok(!rtRows.some(r=>/not placed/.test(r.reason || "")),"demoted unplaced gate triggers no EAGLE global-net join on import");
  }

  // Duplicate unannotated refs (U? -> U? and U?_2) partition into separate EAGLE parts before deciding
  // which power pins stay pwr, so each part's wiring is evaluated on its own placed gates only.
  {
    const sharedDef = {
      id:"dualu",name:"DUALU",prefix:"U",value:"OP2",
      symbol:{parts:2,shapes:[],pins:[
        {x:-5.08,y:0,number:"1",name:"IN1",part:1,electrical:0},
        {x:-5.08,y:0,number:"2",name:"IN2",part:2,electrical:0},
        {x:0,y:-5.08,number:"3",name:"VCC",part:0,electrical:7}
      ]},
      footprint:{name:"SO3",pads:["1","2","3"].map((number,k)=>({number,x:k,y:0,w:.6,h:.6,shape:"rect",layer:"Top",drill:0})),shapes:[]}
    };
    const runDup = secondNet => {
      const p = A.project("EagleDupRef"), sDoc = p.documents[0];
      p.library.push(structuredClone(sharedDef));
      sDoc.items.push(
        {id:"ua",kind:"part",def:"dualu",ref:"U?",value:"OP2",unit:1,x:0,y:0,angle:0},
        {id:"ub",kind:"part",def:"dualu",ref:"U?",value:"OP2",unit:1,x:40,y:0,angle:0},
        {id:"w1",kind:"wire",net:"VCC",points:[[0,-5.08],[0,-10.16]]},
        ...(secondNet ? [{id:"w2",kind:"wire",net:secondNet,points:[[40,-5.08],[40,-10.16]]}] : []));
      const out = write(p,undefined,{scope:"document",documentId:sDoc.id}), text = out.files[0].text, xml = WaffleEagleImport.parseXML(text);
      const powerDir = ref => {
        const part = allOf(xml,"part").find(n=>n.attrs.name===ref);
        const set = allOf(xml,"deviceset").find(n=>n.attrs.name===part.attrs.deviceset);
        const gate = allOf(set,"gate").find(g=>g.attrs.name==="P");
        const sym = allOf(xml,"symbol").find(s=>s.attrs.name===gate.attrs.symbol);
        return allOf(sym,"pin").find(n=>n.attrs.name==="VCC").attrs.direction;
      };
      return {out,text,powerDir};
    };
    // Case 1: U? #1 wires shared VCC to VCC; U? #2 leaves VCC unwired.
    const unwired = runDup(null);
    assert.equal(unwired.powerDir("U?"),"pwr","first U? keeps VCC as pwr");
    assert.equal(unwired.powerDir("U?_2"),"pas","second U? (unwired VCC) demotes VCC to passive instead of shorting to VCC");
    assert.ok(!unwired.out.rows.some(r=>r.source.object==="ua" && POWER.test(r.reason)),"first U? is not flagged");
    const rtUnwired = importPair([file("DupUnwired.sch",unwired.text)]).model, rtUSch = rtUnwired.documents[0], rtUDefs = new Map(rtUnwired.library.map(d=>[d.id,d]));
    const rtUC = A.connectivity(rtUSch,rtUDefs);
    assert.equal(rtUC.byPin.get(rtUSch.items.find(i=>i.kind==="part" && i.ref==="U?").id+"/3"),"VCC");
    assert.equal(rtUC.byPin.get(rtUSch.items.find(i=>i.kind==="part" && i.ref==="U?_2").id+"/3"),undefined,"second U? stays unwired on round trip");
    // Case 2: U? #1 wires shared VCC to VCC; U? #2 wires shared VCC to +5V.
    const diff = runDup("+5V");
    assert.equal(diff.powerDir("U?"),"pwr","first U? is not wrongly demoted when second U? wires VCC to +5V");
    assert.equal(diff.powerDir("U?_2"),"pwr","second U? on +5V keeps VCC pwr: its pin reference keeps it on +5V");
    assert.ok(!diff.out.rows.some(r=>r.source.object==="ua" && POWER.test(r.reason)),"first U? gets no power-pin warning");
    const rtDiff = importPair([file("DupDiff.sch",diff.text)]).model, rtDSch = rtDiff.documents[0], rtDDefs = new Map(rtDiff.library.map(d=>[d.id,d]));
    const rtDC = A.connectivity(rtDSch,rtDDefs);
    assert.equal(rtDC.byPin.get(rtDSch.items.find(i=>i.kind==="part" && i.ref==="U?").id+"/3"),"VCC");
    assert.equal(rtDC.byPin.get(rtDSch.items.find(i=>i.kind==="part" && i.ref==="U?_2").id+"/3"),"+5V");
  }
}
// What used to change on its way through Waffle and back to EAGLE: a curved silk line (written as
// sampled segments), a copper rectangle (written as a polygon, which EAGLE pours), technology and part
// attributes (dropped), a no-connect pin (written passive), a slash in a package name (written "_"), and
// an element or gate drawing no name or value (given EAGLE's >NAME and >VALUE placeholders, then hidden
// NAME and VALUE attributes, which read back as hidden labels the source did not have).
{
  const keepSch = sch.replace(/R0603/g,"R-EU_0603/10").replace('<technologies><technology name=""/></technologies>',
    '<technologies><technology name=""><attribute name="MPN" value="RC0603FR-0710KL"/></technology></technologies>')
    .replace('<part name="R1" library="atrium-test" deviceset="R" device="0603" value="10k"/>',
      '<part name="R1" library="atrium-test" deviceset="R" device="0603" value="10k"><attribute name="TOLERANCE" value="1%"/></part>')
    .replace('<pin name="2" x="5.08" y="0" visible="off" length="short" direction="pas"','<pin name="2" x="5.08" y="0" visible="off" length="short" direction="nc"');
  const keepBrd = board.replace(/R0603/g,"R-EU_0603/10").replace("<plain>",
    '<plain><wire x1="0" y1="0" x2="10" y2="0" width="0.2" layer="21" curve="90"/><rectangle x1="1" y1="1" x2="3" y2="2" layer="1"/>');
  const first = importPair([file("Keep.sch",keepSch),file("Keep.brd",keepBrd)]).model;
  const [keptSch,keptBrd] = write(first,undefined,{scope:"project"}).files.map(f=>f.text);
  const plain = keptBrd.slice(keptBrd.indexOf("<plain>"),keptBrd.indexOf("</plain>"));
  assert.deepEqual([...plain.matchAll(/<wire [^>]*layer="21"[^>]*>/g)].map(m=>[/x2="([^"]+)"/.exec(m[0])[1],Math.round(+/curve="([^"]+)"/.exec(m[0])?.[1])]),
    [["10",90]],"a curved silk line is one curved wire");
  assert.match(plain,/<rectangle x1="1" y1="-?1" x2="3" y2="-?2" layer="1"\/>|<rectangle x1="3" y1="-?2" x2="1" y2="-?1" layer="1"\/>/,"a copper rectangle stays a rectangle");
  assert.ok(!/<polygon [^>]*layer="1"/.test(plain),"no copper polygon (a pour) is written for it");
  assert.match(keptSch,/<technology name="">\s*<attribute name="MPN" value="RC0603FR-0710KL"\/>/,"the device's technology attribute is written");
  assert.match(keptSch,/<part name="R1" [^>]*>\s*<attribute name="TOLERANCE" value="1%"\/>/,"the part's own attribute is written");
  assert.match(keptSch,/<pin name="2" [^>]*direction="nc"/,"a no-connect pin stays nc");
  assert.match(keptBrd,/<package name="R-EU_0603\/10">/,"a slash in a package name is kept");
  const keptXml = WaffleEagleImport.parseXML(keptBrd), allOf = (node,name) => node.children.flatMap(c=>[...(c.name===name?[c]:[]),...allOf(c,name)]);
  const j1 = allOf(keptXml,"element").find(e=>e.attrs.name === "J1"), j1Package = allOf(keptXml,"package").find(p=>p.attrs.name === j1.attrs.package);
  assert.deepEqual([j1.children.length,allOf(j1Package,"text").map(t=>t.text)],[0,[]],
    "an element whose package draws no name or value shows none in EAGLE either: no attribute, no placeholder in its package");
  const again = importPair([file("Keep.sch",keptSch),file("Keep.brd",keptBrd)]).model;
  const labelsOf = model => {
    const part = model.documents.at(-1).items.find(i=>i.kind==="part" && i.ref==="J1");
    return [part.refAt,part.valueAt,part.showRef,part.showValue,part.boardLabels,part.hiddenBoardLabels];
  };
  assert.deepEqual(labelsOf(again),labelsOf(first),"and it reads back with no labels, shown or hidden");
  const r1 = again.documents[0].items.find(i=>i.kind==="part" && i.ref==="R1"), r1Def = again.library.find(d=>d.id===r1.def);
  assert.equal(r1.parameters?.TOLERANCE,"1%","the part attribute reads back on the part");
  assert.equal(r1Def.parameters?.MPN,"RC0603FR-0710KL","the technology attribute reads back on the device");
  const amp = first.documents[0].items.find(i=>i.kind==="part" && i.ref==="IC1");
  assert.equal(amp.showValue,false,"a gate whose symbol has no >VALUE shows no value");
  assert.ok(!/<attribute name="VALUE"[^>]*display="value"/.test(/<instance part="IC1"[^>]*>[\s\S]*?<\/instance>/.exec(keptSch)?.[0] || ""),"and none is added on export");
  assert.deepEqual(again.documents.at(-1).items.filter(i=>i.kind==="graphic" && i.layer==="Silk").length,1,"the curved line reads back as one line");
}
// Signals are written in the order the source file had them (the order its copper imported in), not
// the order the first element's pads name their nets: a round trip keeps the board's items, and so the
// pours a fabrication note lists, in order.
{
  const signals = board.slice(board.indexOf("<signal "),board.indexOf("</signals>")), sig = signals.slice(0,signals.indexOf("</signal>")+9);
  const swapped = board.replace(signals,signals.slice(sig.length).replace(/^\s*/,"")+"\n"+sig+"\n");
  const first = importPair([file("Order.brd",swapped)]), text = write(first.model,first.provenance,{scope:"project"}).files[0].text;
  assert.deepEqual([...text.matchAll(/<signal name="([^"]+)"/g)].map(m=>m[1]),["GND","SIG"],"GND, first in the source, is written first");
  const order = model => model.documents[0].items.filter(i=>i.net).map(i=>i.kind+" "+i.net);
  assert.deepEqual(order(importPair([file("Order.brd",text)]).model),order(first.model),"and the copper reads back in the order it was imported");
}
// A package keeps its name: one placed on both sides is written once (the import holds a definition per
// side), and two packages of one name from different source libraries go to libraries of their own, as
// EAGLE names a package once per library. Both used to come back renamed R0603_2.
{
  const other = '<library name="other"><packages><package name="R0603"><smd name="1" x="-0.75" y="0" dx="0.8" dy="0.9" layer="1"/>' +
    '<smd name="2" x="0.75" y="0" dx="0.8" dy="0.9" layer="1"/></package></packages></library>';
  const brd = board.replace("</libraries>",other+"</libraries>").replace("</elements>",
    '<element name="R2" library="atrium-test" package="R0603" value="1k" x="10" y="20" rot="MR90"/>' +
    '<element name="R3" library="other" package="R0603" value="2k" x="10" y="25"/></elements>');
  const first = importPair([file("Shelf.brd",brd)]).model, text = write(first,undefined,{scope:"project"}).files[0].text;
  const xml = WaffleEagleImport.parseXML(text), allOf = (node,name) => node.children.flatMap(c=>[...(c.name===name?[c]:[]),...allOf(c,name)]);
  assert.deepEqual(allOf(xml,"library").map(l=>l.attrs.name+": "+allOf(l,"package").map(p=>p.attrs.name).join(" ")),["Waffle: R0603 HDR2","Waffle_2: R0603"],
    "R0603 is written once for R1 and R2, and the other library's R0603 in a library of its own");
  assert.deepEqual(allOf(xml,"element").map(e=>e.attrs.name+" "+e.attrs.library+"/"+e.attrs.package),["R1 Waffle/R0603","J1 Waffle/HDR2","R2 Waffle/R0603","R3 Waffle_2/R0603"]);
  const names = model => model.documents[0].items.filter(i=>i.kind === "part").map(i=>i.ref+" "+model.library.find(d=>d.id === i.def).name);
  assert.deepEqual(names(importPair([file("Shelf.brd",text)]).model),names(first),"every part reads back with its package's name");
}
// Pins used to be written as invisible points, so a pin read back with no length, no line, the wrong
// side, no bubble or wedge and both labels hidden. Each pin keeps its length, side, function and labels.
{
  const pins = [["A",-7.62,0,"middle","","dot","pin"],["B",0,7.62,"long","R270","clk","pad"],["C",7.62,0,"short","R180","dotclk",""],
    ["D",0,-7.62,"point","R90","","off"],["E",-7.62,-5.08,"short","","",""]];
  const pinSch = '<?xml version="1.0"?><eagle version="9.6.2"><drawing><schematic><libraries><library name="L"><symbols><symbol name="S">' +
    '<wire x1="-2.54" y1="-2.54" x2="2.54" y2="2.54" width="0.254" layer="94"/>' +
    pins.map(([name,x,y,length,rot,fn,vis])=>'<pin name="'+name+'" x="'+x+'" y="'+y+'" length="'+length+'"'+(rot ? ' rot="'+rot+'"' : "")+(fn ? ' function="'+fn+'"' : "")+(vis ? ' visible="'+vis+'"' : "")+"/>").join("") +
    '<text x="0" y="5" size="1.778" layer="95">&gt;NAME</text></symbol></symbols><devicesets><deviceset name="S"><gates><gate name="G$1" symbol="S" x="0" y="0"/></gates>' +
    '<devices><device name=""><technologies><technology name=""/></technologies></device></devices></deviceset></devicesets></library></libraries>' +
    '<parts><part name="U1" library="L" deviceset="S" device=""/></parts><sheets><sheet><instances><instance part="U1" gate="G$1" x="50.8" y="50.8"/></instances></sheet></sheets></schematic></drawing></eagle>';
  const symbolOf = model => {
    const part = model.documents[0].items.find(i=>i.kind==="part" && i.ref==="U1"), {symbol} = model.library.find(d=>d.id===part.def);
    return JSON.parse(JSON.stringify(symbol,(key,value)=>key === "id" || key === "nativeId" || key === "nativeIdOwner" ? undefined : value));
  };
  const first = importPair([file("Pins.sch",pinSch)]).model, out = write(first,undefined,{scope:"project"}).files[0].text;
  assert.deepEqual([...out.matchAll(/<pin name="(\w)"[^>]*>/g)].map(m=>m[1]+" "+["length","rot","function","visible"].map(k=>new RegExp(k+'="(\\w+)"').exec(m[0])?.[1] || "-").join(" ")),
    ["A middle - dot pin","B long R270 clk pad","C short R180 dotclk -","D point R90 - off","E short - - -"],"each pin is written with its length, rotation, function and visible labels");
  assert.deepEqual(symbolOf(importPair([file("Pins.sch",out)]).model),symbolOf(first),"and reads back to the same symbol: pins, their lines, bubbles, wedges and names, in order");
}
// An import holds what its first save reads back (format-2-model.js quantize): the sampled points of a
// curved wire on the 1 nm grid, so nothing a board makes changes when it is first saved.
{
  const board = data("demo-eagle.brd").replace("<plain>", '<plain><wire x1="35" y1="5" x2="38.1" y2="8.3" width="0.254" layer="21" curve="-77.3"/>');
  const [imported, reopened] = require("../support/native-cad.cjs").importAndReopened(importPair([file("demo-eagle.brd", board)]));
  assert.deepEqual(imported, reopened, "an EAGLE board reads back from its first save as imported");
}
console.log("PASS EAGLE XML pair and single-source export, live edits, net references, mirrored pads, outlines, classes, locks, lands, keep-outs and exact loss rows");

// A shelved pour has no copper and EAGLE would fill it, a shelved cutout still cuts the pours, and filled copper that no pour makes is reported.
{
  const p = Waffle.project("Pours"), d = p.documents.find(d=>d.kind === "pcb"), ring = x => [[x,0],[x+5,0],[x+5,5],[x,5]];
  d.items = [{id:"live",x:0},{id:"shelved",x:10,shelved:true},{id:"cutout",x:30,shelved:true,cutout:true}].map(({x,...fields})=>({kind:"polygon",layer:"Top",net:"GND",closed:true,points:ring(x),...fields}));
  d.pcbDrawing = {annotations:{},pours:[WafflePCBPours.region([ring(20)],"Top","GND")]};
  const {files,rows} = write(p,undefined,{scope:"document",documentId:d.id});
  assert.deepEqual(files[0].text.match(/<polygon [^>]*layer="1"[^>]*>/g).map(tag=>/pour="(\w+)"/.exec(tag)[1]).sort(),["cutout","solid"]);
  assert.deepEqual(rows.filter(r=>r.source.object === "shelved" || r.kind === "Filled copper region").map(r=>[r.kind,r.status,r.count]),
    [["polygon","dropped",1],["Filled copper region","dropped",1]]);
}

// EAGLE has no layer for most mechanical layers (KiCad's User.1 is Mechanical 32): each takes a layer of the designer's own,
// 100 and up, with its name. No two merge, and the report says where each went.
{
  const p = Waffle.project("Mechanical"), d = p.documents.find(d=>d.kind === "pcb"), keys = [2,17,19,20,21,31,32].map(n=>"Mechanical "+n);
  d.items = keys.map((layer,i)=>({id:"g"+i,kind:"graphic",layer,width:.1,points:[[0,i],[3+i,i]]}));
  d.layerNames = {"Mechanical 32":"F.Stiffener"};
  p.library = [{id:"f",name:"F",footprint:{name:"F",pads:[],shapes:[{kind:"path",layer:"Mechanical 32",width:.1,points:[[0,0],[9,0]]}]}}];
  d.items.push({id:"u",kind:"part",def:"f",ref:"U1",x:20,y:20,angle:0,layer:"Bottom"});
  const {files,rows} = write(p,undefined,{scope:"document",documentId:d.id}), text = files[0].text;
  const name = n => new RegExp('<layer number="'+n+'" name="([^"]+)"').exec(text)?.[1], lines = [...text.matchAll(/<wire [^>]*width="0.1" layer="(\d+)"/g)].map(m=>+m[1]);
  assert.equal(new Set(lines).size,keys.length,"a layer each, and the footprint's drawing is on the board's F.Stiffener");
  assert.deepEqual([...new Set(lines)].map(name).sort(),["F.Stiffener","Mechanical 19","Mechanical 2","Mechanical 20","Mechanical 21","Mechanical 31","tGlue"]);
  assert.ok(!rows.some(r=>r.status === "dropped"));
  assert.equal(rows.filter(r=>r.kind === "Mechanical layer").length,6);
  assert.ok(rows.some(r=>/^Mechanical 32 "F\.Stiffener" is on EAGLE layer 1\d\d in the file\.$/.test(r.reason)));
  const back = importPair([file("Mechanical.brd",text)]).model.documents.find(d=>d.kind === "pcb");
  assert.equal(new Set(back.items.filter(i=>i.kind === "graphic").map(i=>i.layer)).size,keys.length);
  assert.ok(Object.values(back.layerNames).includes("F.Stiffener"));
}
// The package and the device set have their descriptions. An object's own mask or paste opening is reported, each once, where the
// file's design rules do not make the same one: EAGLE's 4 mil and none, or the board's own rules when they are written.
{
  const p = A.project("Openings",[]), b = A.sheet("pcb","Openings"), s = A.sheet("schematic","Openings");
  p.documents = [s,b];
  p.library = [{id:"f",name:"F",description:"The part",prefix:"U",symbol:{pins:[],shapes:[{kind:"path",points:[[0,0],[5,0]],width:.1}]},footprint:{name:"F",description:"The <package>",
    pads:[{number:"1",x:0,y:0,w:1,h:1,shape:"rect",layer:"Top",maskExpansion:.1},
      {number:"2",x:2,y:0,w:1,h:1,shape:"rect",layer:"Top",maskExpansion:.1016,pasteExpansion:0},{number:"3",x:4,y:0,w:1,h:1,shape:"rect",layer:"Top",maskExpansion:.3,tent:{top:true}},
      {number:"4",x:6,y:0,w:1,h:1,shape:"rect",layer:"Top",pasteExpansion:-.5,noPaste:true},{number:"5",x:8,y:0,w:1,h:1,shape:"rect",layer:"Top",pasteExpansion:-.1},
      // On the bottom one cover is the pad's own side and the other is not; a drilled pad has one setting for both sides; vias are written tented.
      ...[{bottom:true},{top:true}].map((tent,i)=>({number:String(6+i),x:10+2*i,y:0,w:1,h:1,shape:"rect",layer:"Bottom",maskExpansion:.3,tent})),
      {number:"8",x:14,y:0,w:1.6,h:1.6,drill:.8,shape:"round",layer:"Multi",tent:{top:true}},
      {kind:"via",number:"8",x:16,y:0,diameter:.6,drill:.3,maskExpansion:.1016},{kind:"via",number:"8",x:18,y:0,diameter:.6,drill:.3,tent:{top:false,bottom:true}}],shapes:[{kind:"path",layer:"Top",width:.2,points:[[0,0],[9,0]],pasteExpansion:0}]}}];
  b.items = [{id:"u",kind:"part",def:"f",ref:"U1",x:20,y:20,angle:0,layer:"Top"},{id:"t",kind:"track",layer:"Top",width:.2,points:[[0,0],[1,0]],maskExpansion:.05},{id:"n",kind:"track",layer:"Top",width:.2,points:[[0,1],[1,1]]},
    ...[["c",.3,true],["o",.3,false],["e",.1016,false]].map(([id,maskExpansion,top],i)=>({id,kind:"via",x:i,y:5,diameter:.6,drill:.3,maskExpansion,tent:{top,bottom:top}})),
    {id:"w",kind:"via",x:5,y:5,diameter:.6,drill:.3,maskExpansion:.1016},{id:"h",kind:"via",x:6,y:5,diameter:.6,drill:.3,maskExpansion:.1016,tent:{top:true}}];
  s.items = [{id:"v",kind:"part",def:"f",ref:"U1",x:20,y:20,angle:0}];
  const {files,rows} = write(p,undefined,{scope:"project"}), brd = files.find(f=>/\.brd$/.test(f.name)).text, schematic = files.find(f=>/\.sch$/.test(f.name)).text;
  assert.match(brd,/<package name="F">\s*<description>The &lt;package&gt;<\/description>/);
  assert.match(schematic,/<deviceset [^>]*>\s*<description>The part<\/description>/);
  const openings = list => list.filter(r=>r.kind === "Mask or paste opening").map(r=>r.source.object+" "+r.status);
  assert.deepEqual(openings(rows),["f/pad/1","f/pad/5","f/pad/7","f/pad/8","f/pad/9","f/shape/1","t","o","w","h"].map(id=>id+(id === "f/pad/8" ? " approximated" : " dropped")));
  assert.deepEqual(rows.filter(r=>r.kind === "via" && /one-sided/.test(r.reason)).map(r=>r.source.object),["u/pad/10"]);
  p.rules = WaffleRules.migrate(null);
  for (const [type,expansion] of [["solderMask",.3],["pasteMask",-.1]]) p.rules.list.find(r=>r.type === type).expansion = expansion;
  assert.deepEqual(openings(write(p,undefined,{scope:"project"}).rows),["f/pad/1","f/pad/2","f/pad/8","f/pad/9","f/shape/1","t","e","w","h"].map(id=>id+(id === "f/pad/8" ? " approximated" : " dropped")));
}
