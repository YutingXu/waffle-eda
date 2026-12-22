"use strict";
// WaffleAPI v1 and headless scripting. Runs in Node (node tests/core/atrium-api.cjs)
// and under JavaScriptCore with a CommonJS shim.
const assert=require("node:assert/strict");
require("../../app/kernel/model/model.js");require("../../app/packages/library/parts.js");require("../../app/kernel/model/spatial.js");require("../../app/packages/drc/altium-rules.js");
require("../../app/packages/drc/rules.js");require("../../app/packages/connectivity/connectivity.js");require("../../app/shared/encoding-crypto/zip.js");require("../../app/packages/bom/bom.js");require("../../app/packages/pcb-routing/length-tuning.js");
require("../../app/packages/schematic-authoring/sch-appearance.js");require("../../app/packages/pcb-editing/pcb-appearance.js");require("../../app/packages/pcb-stackup/stackup.js");
for(const m of ["sch-objects","wire-edit","auto-wire"])require("../../app/packages/schematic-authoring/"+m+".js");
require("../../app/shell/workbench/edit-selection.js");require("../../app/packages/schematic-authoring/sch-place.js");require("../../app/packages/pcb-editing/pcb-edit.js");
require("../../app/kernel/transactions/proposal.js");require("../../app/kernel/runtime/atrium-api.js");require("../../app/shell/commands-keymap/scripting.js");
require("../../app/kernel/runtime/project-session.js");
const A=Waffle,API=WaffleAPI,S=WaffleScripting;
const base=WaffleParts.example(),board=base.documents.find(d=>d.kind==="pcb"),sheet=base.documents.find(d=>d.kind==="schematic");
const ref=(p,doc,r)=>p.documents.find(d=>d.id===doc.id).items.find(i=>i.ref===r);
const frozen=JSON.stringify(base);

// ------------------------------------------------------------------ reads
let h=API.headless(A.clone(base),{extension:{id:"script",permissions:{...API.SCRIPT_PERMISSIONS,"ui:command":true}}}),api=h.api;
assert.equal(api.version,1);
const info=api.project.info();
assert.equal(info.documents.length,2);assert.equal(info.activeDocument,board.id,"a PCB is active by default");assert.equal(info.apiVersion,1);
const parts=api.items.list({kind:"part",fields:["ref"]});
assert.equal(parts.length,7);assert.deepEqual(Object.keys(parts[0]),["ref"],"fields project the copy");
assert.equal(api.items.list({doc:sheet.id,kind:"wire"}).length,7);
assert.equal(api.items.count({kinds:["track","via"]}),21);
assert.equal(api.items.list({kind:"part",limit:2,offset:1}).length,2);
// parts.list is items.list with the kind fixed: the same rows, whatever kind the filter names.
assert.deepEqual(api.parts.list({fields:["ref"]}),parts);assert.deepEqual(api.parts.list({kinds:["track"],limit:2,offset:1}),api.items.list({kind:"part",limit:2,offset:1}));
const track=board.items.find(i=>i.kind==="track");
assert.equal(api.items.get(track.id).document,board.id);
assert.equal(api.items.list({where:{net:"VIN"},kind:"track"}).length,board.items.filter(i=>i.kind==="track"&&i.net==="VIN").length);
// Reads are copies: mutating them never reaches the project.
const copy=api.items.get(track.id);copy.points[0][0]=999;copy.net="HACK";
assert.equal(h.project.documents[1].items.find(i=>i.id===track.id).net,track.net);
assert.notEqual(api.items.get(track.id).points[0][0],999);
const nets=api.nets.list();
assert.ok(nets.some(n=>n.name==="GND"&&n.objects>3));
assert.ok(api.nets.list({doc:sheet.id}).some(n=>n.name==="FILTER"));
assert.ok(api.nets.items("VIN",{fields:["id","kind"]}).some(i=>i.kind==="track"));
// A sheet net's items are every net tag on it (Waffle.connectivity byTag): power ports, ports and off-sheet connectors too,
// and a net label whose name lost a naming conflict.
{
  require("../../app/packages/schematic-authoring/sch-objects.js");
  const p=A.clone(base),s=p.documents.find(d=>d.id===sheet.id);
  const O=WaffleSchObjects,tag=(kind,x,text)=>({...O.make(kind,[x,0],{text}),id:kind+"-"+text});
  s.items.push({...A.clone(s.items.find(i=>i.kind==="wire")),id:"w-clk",points:[[200,0],[220,0]]},{...A.clone(s.items.find(i=>i.kind==="netlabel")),id:"netlabel-CLK",x:200,y:0,text:"CLK"},
    tag("power",205,"CLK"),tag("port",210,"CLK"),tag("offsheet",215,"CLK"),{...A.clone(s.items.find(i=>i.kind==="netlabel")),id:"netlabel-CLK_ALT",x:220,y:0,text:"CLK_ALT"});
  const tags=API.headless(p,{extension:{id:"script",permissions:API.SCRIPT_PERMISSIONS}}).api.nets.items("CLK",{doc:s.id,fields:["id"]}).map(i=>i.id).sort();
  assert.deepEqual(tags,["netlabel-CLK","netlabel-CLK_ALT","offsheet-CLK","port-CLK","power-CLK","w-clk"],"nets.items lists every net tag on a sheet net");
}
const u1=ref(base,board,"U1"),pins=api.parts.pins(u1.id);
assert.equal(pins.length,5);assert.ok(pins.every(p=>Number.isFinite(p.x)&&typeof p.net==="string"));
assert.equal(pins.find(p=>p.number==="2").net,"GND");
const near=api.query.spatial([3.5,10.7,4.1,11.3],{fields:["id","kind","ref"]});
assert.ok(near.some(i=>i.ref==="J1"));assert.ok(near.some(i=>i.kind==="track"));
assert.ok(!near.some(i=>i.ref==="J2"),"far objects are excluded");
assert.deepEqual(api.query.spatial([500,500,501,501]),[]);
assert.throws(()=>api.query.spatial([0,0,1]),/expects/);
assert.ok(api.layers.list().copper.includes("Top"));
api.selection.set([u1.id]);assert.deepEqual(api.selection.get(),[u1.id]);
assert.equal(api.selection.items({fields:["ref"]})[0].ref,"U1");
assert.equal(api.units.get(),"mm");
assert.ok(Math.abs(api.units.parse("10mil")-0.254)<1e-9);assert.equal(api.units.format(0.254,"mil"),"10 mil");
assert.equal(api.units.format(0.254,"th"),"10 mil");
assert.equal(api.units.parse(api.units.format(0.254,"mil")),0.254);
assert.equal(Waffle.units.format(20.7,"mm",2,{fixed:true}),"20.70 mm");
assert.equal(Waffle.units.format(22,"mm"),"22 mm");
assert.equal(Waffle.units.parse("22mm"),22);
assert.equal(Waffle.units.parse("22 mm"),22);
assert.ok(api.geometry.pointInPolygon([5,5],board.outline));assert.ok(!api.geometry.pointInPolygon([50,5],board.outline));
assert.equal(api.geometry.length([[0,0],[3,4],[3,10]]),11);
assert.equal(api.defs.list().length,base.library.length);assert.equal(api.defs.get(u1.def).id,u1.def);
assert.equal(api.documents.active().id,board.id);api.documents.activate(sheet.id);assert.equal(api.documents.active().kind,"schematic");api.documents.activate(board.id);
assert.throws(()=>api.documents.get("missing"),/Unknown document/);

// ---------------------------------------------------------------- netlist
const nl=api.project.netlist();
assert.equal(nl.components.length,7);assert.ok(nl.components.every(c=>c.pins.every(p=>p.net)));
assert.ok(nl.nets.find(n=>n.name==="FILTER").pins.includes("R1.2"));
const spice=api.project.netlist({format:"spice"}).text;
assert.match(spice,/^\* /);assert.match(spice,/\n\.end\n$/);assert.match(spice,/^R1 VIN FILTER \S+$/m);
assert.ok(!/GND/.test(spice.split("\n").filter(l=>/^C\d/.test(l)).join(" ")),"ground nets become node 0");
assert.throws(()=>api.project.netlist({format:"edif"}),/json and spice/);
// A component on an alternate footprint lists that footprint, not the definition's default.
{
  const p=A.clone(base),s=p.documents.find(d=>d.id===sheet.id),r1=s.items.find(i=>i.ref==="R1"),def=p.library.find(d=>d.id===r1.def);
  def.footprints=[def.footprint,{...def.footprint,name:"R_ALT"}];r1.footprintName="R_ALT";
  const row=API.headless(p,{extension:{id:"script",permissions:API.SCRIPT_PERMISSIONS}}).api.project.netlist().components.find(c=>c.ref==="R1");
  assert.equal(row.footprint,"R_ALT");
}
assert.match(spice,/^C1 FILTER 0 10n$/m,"unit letters are dropped: SPICE reads F as femto");

// A small, repeated board move produces the full-diff oracle in document/item order.
{
  const p=A.clone(base), d=p.documents.find(d=>d.kind==="pcb"), tracks=d.items.filter(i=>i.kind==="track").slice(0,2);
  const scratch=A.clone(p), ops=[tracks[1],tracks[0],tracks[1]].map(i=>({op:"move",id:i.id,dx:2,dy:1}));
  API.applyOps(scratch,ops,d.id);
  const oracle=WaffleProposal.build(p,scratch,{allowV1:false}).proposal.ops;
  let reviewed;
  const host=API.headless(p,{approve:({proposal})=>{reviewed=proposal.ops;return true;}});
  const draft=host.api.proposals.draft("transaction",{ops});
  assert.equal(host.steps.length,0);assert.equal(host.api.proposals.review(draft.handle).applied,oracle.length);
  assert.deepEqual(reviewed,oracle);assert.deepEqual(host.project,scratch);assert.equal(host.steps.length,1);
}
// Another callback can read a different draft while the first awaits approval.
// Switching back does not revive the outstanding edit.
{
  let original = true;
  const h = API.headless(A.clone(base), {commandCurrent:() => original, approve() {
    original = false;
    h.api.documents.active();
    original = true;
    return true;
  }});
  const result = h.api.transaction(tx => tx.setDocument(board.id, {name:"Stale"}));
  assert.equal(result.stale, true);
  assert.equal(result.applied, 0);
  assert.deepEqual(h.steps, []);
  assert.equal(h.api.documents.active().name, board.name);
}
// ------------------------------------------------------------ transactions
let r=api.transaction("Add via",tx=>{tx.add({kind:"via",x:5,y:5,diameter:.6,drill:.3,layer:"Multi",net:"GND"});});
assert.equal(r.applied,1);assert.equal(r.added.length,1);assert.equal(h.steps.length,1);
const viaId=r.added[0];
assert.equal(h.project.documents.find(d=>d.id===board.id).items.find(i=>i.id===viaId).net,"GND");
const r1=ref(base,board,"R1");
r=api.transaction("Several",tx=>{tx.update(r1.id,{ref:"R10",value:"22k"});tx.move(track.id,1,0);tx.remove(viaId);tx.select([r1.id]);return "done";});
assert.ok(r.applied>=3);assert.equal(r.result,"done");assert.equal(h.steps.length,2,"one transaction is one step");
assert.equal(ref(h.project,board,"R10").value,"22k");assert.equal(api.items.get(track.id).points[0][0],track.points[0][0]+1);
assert.equal(api.items.get(viaId),null);assert.deepEqual(api.selection.get(),[r1.id]);
assert.equal(api.transaction("Nothing",()=>42).applied,0);assert.equal(h.steps.length,2);
// Updating with null deletes a field; moving a schematic part drags its wires.
api.transaction("Clear value",tx=>tx.update(r1.id,{value:""}));
const sr1=ref(base,sheet,"R1");
api.transaction("Move schematic part",tx=>tx.move(sr1.id,2.54,0));
assert.equal(api.items.get(sr1.id).x,sr1.x+2.54);
// A scripted turn carries a power port alone on a pin (Waffle.pinTags) on a copy: drafting or
// declining leaves the live project alone, and applying lists the move in the proposal and the
// undo step, whose snapshot still has the port where it was.
{
  const had=globalThis.WaffleSchObjects;require("../../app/packages/schematic-authoring/sch-objects.js");
  try{
    const scene=approve=>{
      const p=A.clone(base),d=p.documents.find(x=>x.id===sheet.id),defs=new Map(p.library.map(x=>[x.id,x]));
      const part=d.items.find(i=>i.ref==="R1"),at=A.pins(part,defs.get(part.def),"schematic")[0].at;
      d.items=d.items.filter(i=>!(i.kind==="wire"&&i.points.some(q=>A.same(q,at))));
      const port=WaffleSchObjects.make("power",at,{text:"GNDX"});d.items.push(port);
      const h=API.headless(p,{approve}),undo=[],edit=h.host.edit;
      h.host.edit=(fn,...rest)=>{undo.push(JSON.stringify(h.project));return edit.call(h.host,fn,...rest);};
      const live=()=>h.project.documents.find(x=>x.id===sheet.id).items.find(i=>i.id===port.id);
      return {h,undo,live,part,port,at,defs,angle:((part.angle||0)+180)%360};
    };
    {
      const {h,live,part,at,angle}=scene(()=>true),before=JSON.stringify(h.project);
      const d=h.api.proposals.draft("transaction",{ops:[{op:"transform",id:part.id,set:{angle}}]});
      assert.deepEqual([live().x,live().y],at,"a drafted turn leaves the live port in place");
      assert.equal(JSON.stringify(h.project),before,"a draft changes nothing live");assert.equal(h.steps.length,0);
      assert.ok(d.changes.some(c=>/^GNDX/.test(c.label)),"the draft lists the port it moves");
    }
    {
      let seen;
      const {h,live,part,at,angle}=scene(({proposal})=>{seen=proposal;return false;}),before=JSON.stringify(h.project);
      assert.equal(h.api.transaction("Turn",tx=>tx.transform(part.id,{angle})).applied,0);
      assert.ok(seen,"the turn was offered for review");
      assert.deepEqual([live().x,live().y],at,"a declined turn leaves the live port in place");
      assert.equal(JSON.stringify(h.project),before);assert.equal(h.steps.length,0);
    }
    {
      let seen;
      const {h,undo,live,part,port,at,defs,angle}=scene(({proposal})=>{seen=proposal;return true;});
      assert.ok(h.api.transaction("Turn",tx=>tx.transform(part.id,{angle})).applied>=2);
      const turned=h.project.documents.find(x=>x.id===sheet.id).items.find(i=>i.id===part.id);
      assert.deepEqual([live().x,live().y],A.pins(turned,defs.get(turned.def),"schematic")[0].at,"the port follows pin 1");
      assert.ok(seen.ops.some(o=>o.id===port.id&&o.path?.[0]==="x"&&o.before===at[0]),"the proposal moves the port");
      assert.equal(h.steps.length,1);assert.equal(undo.length,1);
      const restored=JSON.parse(undo[0]).documents.find(x=>x.id===sheet.id).items.find(i=>i.id===port.id);
      assert.deepEqual([restored.x,restored.y],at,"undo puts the port back");
    }
  }finally{if(had)globalThis.WaffleSchObjects=had;else delete globalThis.WaffleSchObjects;}
}

// ------------------------------------------- a schematic's sheet size and orientation
// setDocument sets them through the Properties inspector's writer (WaffleSchAppearance.setSheetSetup), as one
// step. The writer replaces the sheet record, so a draft leaves the live one as it was.
{
  const h=API.headless(A.clone(base),{extension:{id:"script",permissions:API.SCRIPT_PERMISSIONS}}),live=()=>h.project.documents.find(d=>d.id===sheet.id);
  live().sheet={titleBlock:"iso",zones:{x:3}};
  const set={op:"document",doc:sheet.id,set:{sheet:{size:"A3",orientation:"portrait"}}};
  assert.ok(h.api.proposals.draft("transaction",{ops:[set]}).changes?.length,"the draft proposes the new setup");
  assert.deepEqual(live().sheet,{titleBlock:"iso",zones:{x:3}},"a draft changes nothing live");
  assert.ok(h.api.transaction("Sheet",tx=>tx.setDocument(sheet.id,set.set)).applied);
  assert.deepEqual(WaffleSchAppearance.sheetSetup(live()),{size:"A3",orientation:"portrait",width:297,height:420});
  assert.deepEqual(live().sheet,{titleBlock:"iso",size:"A3",orientation:"portrait"},"the zones of the old paper go");
  assert.equal(h.steps.length,1);
  assert.ok(h.api.transaction("Sheet",tx=>tx.setDocument(sheet.id,{sheet:{size:"none"}})).applied);
  assert.equal(live().sheet.infinite,true);
}

// ------------------------------------------------- validation rejects bad edits
const bad=[
  [tx=>tx.add({kind:"blob",x:0,y:0}),/unknown object kind/],
  [tx=>tx.add({kind:"track",points:[[0,0]],width:.2,layer:"Top"}),/not valid/],
  [tx=>tx.update(track.id,{id:"other"}),/cannot change/],
  [tx=>tx.update(track.id,{width:NaN}),/plain JSON/],
  [tx=>tx.update(track.id,{points:[[0,0],["a",1]]}),/not valid/],
  [tx=>tx.add({kind:"part",def:"missing-def",ref:"X1",value:"",x:0,y:0}),/not valid/],
  [tx=>tx.remove("missing-id"),/does not exist/],
  [tx=>tx.setDocument(board.id,{grid:-1}),/invalid grid/],
  [tx=>tx.setDocument(board.id,{kind:"schematic"}),/cannot be set/],
  [tx=>tx.setDocument(board.id,{sheet:{size:"A3"}}),/^Error: Operation 1 \(document\): The sheet setup belongs to a schematic; this document is a pcb\.$/],
  [tx=>tx.setDocument(sheet.id,{sheet:{size:"B5"}}),/^Error: Operation 1 \(document\): size "B5" is not a size this sheet offers; it is one of A4, A3, .*, none \(none: an infinite sheet\)\.$/],
  [tx=>tx.setDocument(sheet.id,{sheet:{titleBlock:"iso"}}),/sheet takes size and orientation/],
  [tx=>tx.add({kind:"via",id:track.id,x:0,y:0,diameter:.5}),/already used/],
  [tx=>tx.add({kind:"via",x:0,y:0,diameter:-1}),/not valid/],
  [tx=>{tx.update(r1.id,{ref:"R99"});tx.add({kind:"via",x:0,y:0,diameter:0});},/not valid/]
];
const before=JSON.stringify(h.project),steps=h.steps.length;
for(const [fn,re] of bad){assert.throws(()=>api.transaction("Bad",fn),re);assert.equal(JSON.stringify(h.project),before,"a rejected transaction leaves no trace");}
assert.equal(h.steps.length,steps);
assert.ok(!ref(h.project,board,"R99"),"earlier operations in a rejected transaction roll back");
// applyOps alone validates the whole project at the end.
const direct=A.clone(base);
assert.throws(()=>API.applyOps(direct,[{op:"teleport"}],board.id),/unknown operation/);
assert.deepEqual(API.applyOps(A.clone(base),[{op:"add",doc:board.id,item:{id:"v1",kind:"via",x:1,y:1,diameter:.5}}],board.id),{added:["v1"],removed:0});

// ------------------------------------------------------------- permissions
const roHost=API.headless(A.clone(base),{extension:{id:"ro.ext",permissions:{"read:project":true}}}),readOnly=roHost.api;
assert.ok(readOnly.items.list().length);
const untouched=JSON.stringify(roHost.project);
assert.throws(()=>readOnly.transaction("x",tx=>tx.remove(track.id)),/propose:edits or write:edits/,"an edit without permission is refused");
assert.throws(()=>readOnly.proposals.submit({format:"atrium-ai",version:2,ops:[]}),/propose:edits or write:edits/);
assert.throws(()=>readOnly.pour(),/propose:edits or write:edits/);
assert.equal(JSON.stringify(roHost.project),untouched);
assert.throws(()=>readOnly.files.export("a.txt","x"),/outputs:write/);
assert.throws(()=>readOnly.ui.setPanel("p",{}),/ui:panel/);assert.throws(()=>readOnly.commands.register("a.b",()=>1),/ui:command/);
assert.throws(()=>readOnly.selection.set([]),/ui:panel or ui:command/);
const blind=API.headless(A.clone(base),{extension:{id:"no.ext",permissions:{}}}).api;
assert.throws(()=>blind.items.list(),/read:project/);assert.throws(()=>blind.events.on("selectionChanged",()=>{}),/read:project/);
// Revocation is immediate: the host edits the live permission object.
const grants={"read:project":true},revocable=API.headless(A.clone(base),{extension:{id:"rv.ext",permissions:grants}}).api;
assert.ok(revocable.items.count()>0);delete grants["read:project"];assert.throws(()=>revocable.items.count(),/read:project/);
// propose:edits alone, headless: the change comes back as a proposal and nothing is applied.
const pHost=API.headless(A.clone(base),{extension:{id:"p.ext",permissions:{"read:project":true,"propose:edits":true}}});
const pr=pHost.api.transaction("Proposed",tx=>tx.update(track.id,{width:.9}));
assert.equal(pr.applied,0);assert.equal(pr.proposal.version,2);assert.equal(pHost.steps.length,0);
assert.equal(pHost.project.documents[1].items.find(i=>i.id===track.id).width,track.width);

// ------------------------------------------------- guarded proposals (untrusted input)
const ph=API.headless(A.clone(base)),live=()=>ph.project.documents.find(d=>d.id===board.id);
const draft=A.clone(ph.project);draft.documents[1].items.find(i=>i.id===track.id).width=.75;
const {proposal}=WaffleProposal.build(ph.project,draft,{allowV1:false});
assert.ok(ph.api.proposals.submit(proposal,"Widen").applied>0);
assert.equal(live().items.find(i=>i.id===track.id).width,.75);assert.equal(ph.steps.length,1);
assert.throws(()=>ph.api.proposals.submit(proposal),/changed since this proposal was drafted/,"a stale proposal guard is rejected");
ph.api.transaction("User edit",tx=>tx.update(track.id,{width:.5}));
const draft2=A.clone(ph.project);draft2.documents[1].items.find(i=>i.id===track.id).width=.6;
const later=WaffleProposal.build(ph.project,draft2,{allowV1:false}).proposal;
ph.api.transaction("Concurrent edit",tx=>tx.update(track.id,{width:.4}));
assert.throws(()=>ph.api.proposals.submit(later),/changed since/,"an edit that raced the proposal is refused");
const bad1=A.clone(ph.project);bad1.documents[1].items.find(i=>i.id===track.id).points=[[0,0]];
assert.throws(()=>ph.api.proposals.submit(WaffleProposal.build(ph.project,bad1,{allowV1:false}).proposal),/invalid/,"proposals must leave a valid project");
assert.throws(()=>ph.api.proposals.submit({format:"atrium-ai",version:2,project:base.name,ops:[{op:"set",target:"item",document:board.id,id:track.id,path:["__proto__"],after:1}]}),/path|invalid/);
assert.throws(()=>ph.api.proposals.submit({format:"atrium-ai",version:2,project:base.name,ops:[{op:"set",target:"project",path:["documents"],after:[]}]}),/protected/);
assert.throws(()=>ph.api.proposals.submit({version:1}),/version 2/);
assert.throws(()=>ph.api.proposals.submit({format:"atrium-ai",version:2,project:"Other",ops:[{op:"set",target:"project",path:["name"],after:"x"}]}),/another project/);
assert.equal(live().items.find(i=>i.id===track.id).width,.4);

// ------------------------------------------------------- paged reads
const big=A.clone(base);big.documents[1].items=Array.from({length:API.MAX_ITEMS+1},(_,n)=>({id:"v"+n,kind:"via",x:n%100,y:Math.floor(n/100),diameter:.5}));
const bh=API.headless(big).api;
assert.throws(()=>bh.items.list({fields:["id"]}),/limit and offset/,"large reads must page");
assert.equal(bh.items.count(),API.MAX_ITEMS+1);assert.equal(bh.items.list({limit:500,offset:API.MAX_ITEMS-100,fields:["id"]}).length,101);
assert.equal(blind.units.get(),"mm","unprivileged methods still work");

// ------------------------------------------------- commands, events, storage
const reg=api.commands.register("test.echo",(a,b)=>[b,a],{title:"Echo"});
assert.deepEqual(api.commands.execute("test.echo",1,2),[2,1]);
assert.deepEqual(h.call("commands.execute",["test.echo",[3,4]]),[4,3],"the registry routes to in-process handlers");
assert.ok(api.commands.list().some(c=>c.id==="waffle.undo"));assert.ok(api.commands.list().some(c=>c.id==="test.echo"&&c.owner==="script"));
assert.throws(()=>api.commands.execute("waffle.save"),/not available to extensions/,"editing built-ins bypass proposals and are refused");
assert.throws(()=>api.commands.execute("waffle.fit"),/headless/);
assert.throws(()=>api.commands.execute("nope.nothing"),/Unknown command/);
assert.throws(()=>api.commands.register("bad id",()=>{}),/letters/);
reg.dispose();assert.ok(!api.commands.list().some(c=>c.id==="test.echo"));
const seen=[];const sub=api.events.on("documentChanged",e=>seen.push(e));
h.registry.emit("documentChanged",{revision:7});sub.dispose();h.registry.emit("documentChanged",{revision:8});
assert.deepEqual(seen,[{revision:7}]);
api.storage.set("k",{a:[1,2]});assert.deepEqual(api.storage.get("k"),{a:[1,2]});assert.deepEqual(api.storage.keys(),["k"]);
assert.throws(()=>api.storage.set("f",()=>1),/JSON/);assert.throws(()=>api.storage.set("big","x".repeat(300000)),/256 KB/);
api.storage.delete("k");assert.equal(api.storage.get("k"),null);
assert.equal(api.ui.showMessage("hello"),true,"UI calls degrade to no-ops headless");
assert.equal(api.ui.showInputBox({value:"d"}),"d");

// ---------------------------------------------------------- feature modules
const features=api.features();
for(const f of ["bom","drc","connectivity","rules","length"])assert.ok(features.includes(f),f+" is detected");
assert.ok(!features.includes("route"),"absent modules are not advertised");
assert.throws(()=>api.route(),/unavailable/);
const drc=api.drc();assert.ok(Array.isArray(drc.violations));assert.ok(Number.isFinite(drc.total));
assert.ok(api.bom().rows.length>0);
assert.equal(api.rules.query("clearance",{net:"GND",layer:"Top"}).gap,.2);
assert.ok(api.query.connectivity().nets.some(n=>n.name==="GND"));
assert.ok(api.query.connectivity({doc:sheet.id}).nets.length>0);
const lengths=api.length();assert.ok(lengths.some(e=>e.net==="VIN"&&e.length>0));
assert.ok(lengths.every(e=>!("segments" in e)&&e.segmentCount>=0),"segment detail is dropped unless requested");
assert.ok(api.length({segments:true,nets:["VIN"]})[0].segments.length>0);assert.equal(api.length({nets:["VIN"]}).length,1);
assert.ok(API.describe().some(m=>m.method==="items.list"&&m.permission==="read:project"));
assert.ok(API.describe().some(m=>m.method==="transaction.commit"&&m.permission==="edit"));

// ------------------------------------------------------------ runHeadless
assert.equal(JSON.stringify(base),frozen,"the fixture is untouched");
require("../support/async-suite.cjs")(async()=>{
  const renumber=`
    const parts = await api.items.list({kind: "part", fields: ["id", "ref", "x"]});
    const caps = parts.filter(p => p.ref.startsWith("C")).sort((a, b) => b.x - a.x);
    console.log("caps", caps.length);
    await api.transaction("Reverse caps", tx => caps.forEach((p, n) => tx.update(p.id, {ref: "C" + (n + 1)})));
    await api.transaction("Tag", tx => tx.update(caps[0].id, {value: "tagged"}));
    return {count: caps.length, first: caps[0].ref};`;
  let out=await S.runHeadless(base,renumber,{timeoutMs:2000});
  assert.equal(out.ok,true,out.error?.message);assert.deepEqual(out.result,{count:2,first:"C2"});
  assert.equal(out.transactions,2);assert.deepEqual(out.log.find(l=>l.level==="info"),{level:"info",text:"caps 2"});
  assert.equal(ref(out.project,board,"C1").x,19.4,"the right-most capacitor is C1 now");
  assert.equal(ref(out.project,board,"C1").value,"tagged");
  assert.equal(JSON.stringify(base),frozen,"runHeadless never mutates its input");
  A.validate(out.project);

  out=await S.runHeadless(JSON.stringify(base),"return (await api.project.info()).name");
  assert.equal(out.result,base.name,"project JSON text is accepted");
  out=await S.runHeadless(base,"const x = 1;\nnull.boom;");
  assert.equal(out.ok,false);assert.match(out.error.message,/null/);assert.equal(out.project.documents.length,2);
  out=await S.runHeadless(base,`await api.transaction("ok", tx => tx.update(${JSON.stringify(track.id)}, {width: .5}));
    await api.transaction("bad", tx => tx.add({kind: "track", points: [[0, 0]]}));`);
  assert.equal(out.ok,false);assert.match(out.error.message,/not valid/);
  assert.equal(out.transactions,1,"the earlier transaction stays applied in the returned copy");
  assert.equal(out.project.documents[1].items.find(i=>i.id===track.id).width,.5);
  out=await S.runHeadless(base,"return [typeof Waffle, typeof WaffleAPI, typeof globalThis, typeof require, typeof api, typeof args]",{args:{a:1}});
  assert.deepEqual(out.result,["undefined","undefined","undefined","undefined","object","object"],"application globals are out of scope");
  out=await S.runHeadless(base,"for (;;) await api.items.count();",{timeoutMs:30});
  assert.equal(out.ok,false);assert.match(out.error.message,/time limit/);
  out=await S.runHeadless(base,"return api.transaction(tx => tx.remove("+JSON.stringify(track.id)+"))",{write:false});
  assert.equal(out.ok,false);assert.match(out.error.message,/propose:edits or write:edits/);
  out=await S.runHeadless({format:"nope"},"return 1");
  assert.equal(out.ok,false);assert.equal(out.project,null);
  out=await S.runHeadless(base,"return new Map([[1, 2]])");
  assert.deepEqual(out.result,[[1,2]],"results become JSON data");
  // Every result is JSON text without losing Map keys: a record value with its own key field stays a pair.
  for(const [code,want] of [["return 1n","1"],["return new Map([['id', {key: 'real', n: 1}]])",[["id",{key:"real",n:1}]]],
    ["return new Map([['id', {n: 1}]])",[{key:"id",n:1}]],["return new Map([[2n, {a: 1}], ['m', new Map([['a', 1]])], ['d', new Date(0)]])",[{key:"2",a:1},["m",[["a",1]]],["d","1970-01-01T00:00:00.000Z"]]],
    ["return [new Set([1n]), new BigInt64Array([5n]), new Uint8Array([1, 2]), new Date(NaN), NaN, undefined]",[["1"],["5"],[1,2],null,null,null]],
    ["const a = {n: 1}; a.self = a; a.again = a; return a",{n:1,self:null,again:null}]]){
    const job=S.headlessStart(JSON.stringify({code,timeoutMs:1000}),JSON.stringify(base));
    await new Promise(res=>setTimeout(res,0));
    const r=JSON.parse(S.headlessTake(job,{includeProject:false}));
    assert.equal(r.ok,true,code);assert.deepEqual(r.result,want,code);
  }
  // A result is bounded as JSON writes it: shared objects count once per use, so a small graph
  // of shared objects, a shared string or a shared list fails cleanly within the time limit.
  for(const [code,re] of [["let o = {}; for (let i = 0; i < 30; i++) o = {a: o, b: o}; return o",/time limit while preparing its result|too large/],
    ["const s = 'x'.repeat(1e6); return Array(200).fill(s)",/too large to return/],["const a = Array(1e5).fill(0); return Array(100).fill(a)",/too large to return|time limit while preparing its result/]]){
    const t=Date.now();out=await S.runHeadless(base,code,{timeoutMs:300});
    assert.equal(out.ok,false,code);assert.match(out.error.message,re,code);assert.equal(out.result,null);
    assert.ok(Date.now()-t<2000,code+" stops within its time limit");
  }
  {
    const t=Date.now();out=await S.runHeadless(base,"let o = {}; for (let i = 0; i < 30; i++) o = {a: o, b: o}; console.log(o); return 1",{timeoutMs:300});
    assert.equal(out.ok,true);assert.equal(out.result,1);assert.ok(out.log[0].text.length<=4000);assert.ok(Date.now()-t<2000,"a logged graph is bounded");
    let o={};for(let i=0;i<30;i++)o={a:o,b:o};
    assert.throws(()=>WaffleAPI.toPlain(o,true,{values:1e5}),/too large to return/);
    assert.throws(()=>WaffleAPI.toPlain(o,true,{deadline:Date.now()-1,late:"late"}),/^Error: late$/);
    const shared={n:1};assert.deepEqual(WaffleAPI.toPlain([shared,shared],true),[{n:1},{n:1}],"a shared object that is not a cycle is written each time");
  }

  // Two-phase entry used through the JavaScriptCore C API.
  const job=S.headlessStart(JSON.stringify({code:"return (await api.items.count({kind: 'via'}))",timeoutMs:1000}),JSON.stringify(base));
  await new Promise(res=>setTimeout(res,0));
  const taken=JSON.parse(S.headlessTake(job));
  assert.equal(taken.done,true);assert.equal(taken.ok,true);assert.equal(taken.result,5);assert.equal(taken.project.name,base.name);
  assert.equal(JSON.parse(S.headlessTake(job)).ok,false,"a job is collected once taken");
  // Lazy feature modules (app/lazy.js): a missing module loads on first use, and the call resolves.
  {
    const had=globalThis.WaffleERC,hadLazy=globalThis.WaffleLazy;delete globalThis.WaffleERC;
    const asked=[];
    globalThis.WaffleLazy={modules:()=>["WaffleERC"],need:async g=>{asked.push(g);globalThis.WaffleERC={run:()=>({violations:[],lazy:true})};return globalThis.WaffleERC;}};
    const lz=API.headless(A.clone(base),{extension:{id:"script",permissions:API.SCRIPT_PERMISSIONS}}).api;
    assert.deepEqual(await lz.erc(),{violations:[],lazy:true});assert.deepEqual(asked,["WaffleERC"],"the feature loads through WaffleLazy");
    if(had)globalThis.WaffleERC=had;else delete globalThis.WaffleERC;
    if(hadLazy)globalThis.WaffleLazy=hadLazy;else delete globalThis.WaffleLazy;
  }
  // Loading the BOM alone need not load the query engine. An API report using
  // a saved filter needs it even if the BOM dialog has never been opened.
  {
    const lazy = globalThis.WaffleLazy, filter = globalThis.WaffleQueryFilter, p = A.clone(base);
    WaffleBOM.saveView(p, {name:"One resistor", query:'part where ref = "R1"'});
    const api = API.headless(p, {extension:{id:"script", permissions:API.SCRIPT_PERMISSIONS}}).api;
    const asked = [];
    try {
      delete globalThis.WaffleQueryFilter;
      globalThis.WaffleLazy = {async need(name) {
        asked.push(name);
        require("../../app/packages/query/query-filter.js");
        globalThis.WaffleQueryFilter ??= filter;
      }};
      assert.ok(api.bom().rows.length);
      assert.equal(WaffleBOM.prepare(p, {}), undefined, "a report without a query needs nothing more");
      assert.deepEqual(asked, []);
      assert.equal((await api.bom({view:"One resistor"})).lineCount, 1);
      assert.deepEqual(asked, ["WaffleQueryFilter"]);
    } finally {
      if (lazy) globalThis.WaffleLazy = lazy; else delete globalThis.WaffleLazy;
      if (filter) globalThis.WaffleQueryFilter = filter; else delete globalThis.WaffleQueryFilter;
    }
  }
  // A folder project: a call that reads or edits the project waits until every member and definition is
  // loaded; settings and slides (which load their own source) do not; a permission revoked meanwhile refuses.
  {
    const p=A.clone(base),board2=p.documents.pop(),loads=[];let complete=false,release,perms={"read:project":true};
    const folder={completeFor:purpose=>complete,requireClosure:o=>{loads.push(o.purpose);return new Promise(r=>release=()=>{p.documents.push(board2);complete=true;r();});}};
    const fh={project:()=>p,documentId:()=>p.documents[0].id,revision:()=>0,edit:f=>f(),folderProject:()=>folder};
    const core=API.create(fh,{extension:{id:"x",get permissions(){return perms;}}});
    assert.equal(typeof core.call("units.get"),"string","a setting needs no member");
    const listed=core.call("documents.list");
    assert.equal(typeof listed.then,"function");assert.deepEqual(loads,["extension"]);
    release();
    assert.deepEqual((await listed).map(d=>d.id),base.documents.map(d=>d.id),"the board loaded meanwhile is listed");
    assert.equal(core.call("documents.list").length,2,"once loaded, calls answer at once");
    complete=false;const denied=core.call("items.list",[{kind:"part"}]);perms={};release();
    await assert.rejects(denied,/read:project/);
    perms={"read:project":true};complete=false;
    await Promise.resolve(core.call("slides.list")).catch(()=>{});
    assert.deepEqual(loads,["extension","extension"],"slides load their own source");
  }
  // Each transaction keeps the project, draft and document it began on, and the design as it was then, give or take
  // the script's own edits: its overlapping or nested transactions do not invalidate it, anyone else's edit does.
  // An empty one needs no edit permission.
  {
    const h=API.headless(A.clone(base),{extension:{id:"script",permissions:{...API.SCRIPT_PERMISSIONS}}});
    const tracks=h.project.documents.find(d=>d.id===board.id).items.filter(i=>i.kind==="track").map(i=>i.id);
    const overlapping=await Promise.all([
      h.api.transaction("A",async tx=>{await null;tx.move(tracks[0],1,0);}),
      h.api.transaction("B",async tx=>{await null;await null;tx.move(tracks[1],1,0);})]);
    assert.deepEqual(overlapping.map(r=>r.applied),[1,1],"overlapping transactions both apply");
    const outer=await h.api.transaction("Outer",async tx=>{
      tx.move(tracks[2],1,0);
      return (await h.api.transaction("Inner",inner=>inner.move(tracks[3],1,0))).applied;
    });
    assert.deepEqual([outer.applied,outer.result],[1,1],"a nested transaction keeps the outer edit");
    assert.deepEqual(h.steps,["A","B","Inner","Outer"]);
    // Another edit while the callback waits: the script's read is out of date, so nothing it wrote applies.
    const widened=await h.api.transaction("Double",async tx=>{
      const seen=h.api.items.get(tracks[4]).width;
      await null;h.host.edit(()=>{h.project.documents.find(d=>d.id===board.id).items.find(i=>i.id===tracks[4]).width=0.77;},"User");
      tx.update(tracks[4],{width:seen*2});
    });
    assert.deepEqual(widened,{applied:0,stale:true,result:undefined},"an edit made underneath refuses the transaction");
    assert.equal(h.api.items.get(tracks[4]).width,0.77);
    // A sibling refused by a lock or by validation takes back only its own edit: the other still applies.
    h.host.edit(()=>{h.project.documents.find(d=>d.id===board.id).items.find(i=>i.id===tracks[5]).locked=true;},"Lock");
    const project=h.project;
    const siblings=await Promise.all([
      h.api.transaction("Free",async tx=>{await null;await null;tx.move(tracks[6],1,0);}),
      h.api.transaction("Locked",async tx=>{await null;tx.move(tracks[5],1,0);}),
      h.api.transaction("Invalid",async tx=>{await null;tx.update(tracks[7],{kind:"via"});}).catch(e=>e.message)]);
    assert.deepEqual(siblings.map(r=>r.applied??r.replace(/:.*/,"")),[1,0,"Operation 1 (update)"]);
    assert.equal(siblings[1].blocked,true);
    assert.equal(h.project,project,"a refused edit keeps the project object, as the editor does");
    assert.deepEqual(h.steps.slice(-3),["User","Lock","Free"]);
    // Transactions on a sheet wait for its transform with their own binding, so one does not refuse the other.
    const place=globalThis.WaffleSchPlace,lazy=globalThis.WaffleLazy;
    try {
      delete globalThis.WaffleSchPlace;
      globalThis.WaffleLazy={modules:()=>["WaffleSchPlace"],need:()=>new Promise(resolve=>setTimeout(()=>{globalThis.WaffleSchPlace=place;resolve();},5))};
      const symbols=h.project.documents.find(d=>d.id===sheet.id).items.filter(i=>i.kind==="part").map(i=>i.id);
      const moved=await Promise.all([
        h.api.transaction("Sheet A",async tx=>{await null;tx.move(symbols[0],2.54,0);}),
        h.api.transaction("Sheet B",async tx=>{await null;await null;tx.move(symbols[1],2.54,0);})]);
      assert.deepEqual(moved.map(r=>r.applied),[4,3],"both wait for the sheet transform and apply");
    } finally {
      globalThis.WaffleSchPlace=place;
      if(lazy)globalThis.WaffleLazy=lazy;else delete globalThis.WaffleLazy;
    }
    const ro=API.headless(A.clone(base),{extension:{id:"script",permissions:{"read:project":true}}});
    assert.deepEqual(await ro.api.transaction(()=>42),{applied:0,result:42},"a read-only script's empty transaction returns its result");
    assert.deepEqual((await S.runHeadless(base,"return api.transaction(tx => 42)",{write:false})).result,{applied:0,result:42});
    // A host's own commit without a token begins where it commits; a token that was never issued, or was
    // already used, stays stale; the edit permission and the command's latch still apply.
    const rename=name=>["Rename",[{op:"document",doc:board.id,set:{name}}],null];
    assert.equal(h.call("transaction.commit",rename("Raw")).applied,1,"a host commit without a token applies");
    assert.equal(h.project.documents.find(d=>d.id===board.id).name,"Raw");
    const token=h.call("transaction.begin");
    assert.equal(h.call("transaction.commit",[...rename("Once"),token]).applied,1);
    for(const used of [token,"forged"])assert.deepEqual(h.call("transaction.commit",[...rename("Again"),used]),{applied:0,stale:true});
    assert.throws(()=>ro.call("transaction.commit",rename("Read-only")),/propose:edits or write:edits/);
    assert.throws(()=>h.call("transaction.commit",{length:2}),/Transaction operations must be a list/,"a commit whose arguments are not a list");
    let current=true;
    const latched=API.headless(A.clone(base),{commandCurrent:()=>current});
    current=false;latched.api.documents.active();current=true;
    assert.deepEqual(latched.call("transaction.commit",rename("Late")),{applied:0,stale:true},"a host commit after its command saw a switch");
  }
  // The editor's session predicate decides whether the design changed. A derived copper refill advances only the
  // render revision, so it makes neither a transaction nor a read that waited stale; an authored edit or a draft
  // switch still does.
  {
    const inner=API.headless(A.clone(base),{});
    let render=0,authored=0,asked=0;
    const host={...inner.host,revision:()=>render,authoredRevision:()=>authored,activeProjectId:()=>(asked++,"session"),projectEpoch:()=>1,
      capture:o=>WaffleProjectSession.capture(host,o),
      edit(fn,label){const done=inner.host.edit(fn,label);if(done!==false){render++;authored++;}return done;}};
    const api=API.create(host,{extension:{id:"script",permissions:{...API.SCRIPT_PERMISSIONS}},approve:()=>true}).api;
    const refill=()=>{render++;};
    const tracks=inner.project.documents.find(d=>d.id===board.id).items.filter(i=>i.kind==="track").map(i=>i.id);
    assert.equal((await api.transaction("Move",async tx=>{await null;refill();tx.move(tracks[0],1,0);})).applied,1,
      "a refill while the callback waits leaves the transaction current");
    const had=globalThis.WaffleERC,lazy=globalThis.WaffleLazy;
    let loaded;
    try {
      delete globalThis.WaffleERC;
      globalThis.WaffleLazy={modules:()=>["WaffleERC"],need:()=>new Promise(resolve=>{loaded=()=>{globalThis.WaffleERC={run:()=>({violations:[]})};resolve();};})};
      let read=api.erc();refill();loaded();
      assert.deepEqual(await read,{violations:[]},"a refill while a read waits on its module");
      delete globalThis.WaffleERC;
      read=api.erc();host.edit(()=>{inner.project.name="Edited";},"Rename");loaded();
      await assert.rejects(read,/design changed/,"an authored edit while a read waits");
    } finally {
      if(had)globalThis.WaffleERC=had;else delete globalThis.WaffleERC;
      if(lazy)globalThis.WaffleLazy=lazy;else delete globalThis.WaffleLazy;
    }
    let drafted=api.proposals.draft("transaction",{ops:[{op:"move",id:tracks[4],dx:1,dy:0}]});refill();
    assert.equal(api.proposals.review(drafted.handle).applied,1,"a refill between a draft and its review");
    drafted=api.proposals.draft("transaction",{ops:[{op:"move",id:tracks[4],dx:1,dy:0}]});host.edit(()=>{inner.project.name="Edited again";},"Rename again");
    assert.equal(api.proposals.review(drafted.handle).stale,true,"an authored edit between a draft and its review");
    const late=await api.transaction("Late",async tx=>{await null;inner.project.revision={id:"B",letter:"B"};tx.move(tracks[1],1,0);});
    assert.deepEqual(late,{applied:0,stale:true,result:undefined},"a draft switch while the callback waits refuses the transaction");
    const switched=await Promise.all([
      api.transaction("Before",async tx=>{await null;tx.move(tracks[2],1,0);}),
      api.transaction("After",async tx=>{await null;await null;inner.project.revision={id:"C",letter:"C"};tx.move(tracks[3],1,0);})]);
    assert.deepEqual(switched.map(r=>r.applied),[1,0],"only the transaction whose draft changed is refused");
    assert.deepEqual(inner.steps,["Move","Rename","Proposed edit","Rename again","Before"]);
    const underneath=await api.transaction("Double",async tx=>{
      const seen=api.items.get(tracks[4]).width;
      await null;host.edit(()=>{inner.project.documents.find(d=>d.id===board.id).items.find(i=>i.id===tracks[4]).width=0.77;},"User");
      tx.update(tracks[4],{width:seen*2});
    });
    assert.deepEqual(underneath,{applied:0,stale:true,result:undefined},"an authored edit while the callback waits");
    assert.equal(api.items.get(tracks[4]).width,0.77);
    // Transactions left open hold one binding between them: a call does not walk them.
    for(let n=0;n<100;n++)api.transaction(()=>new Promise(()=>{}));
    await null;asked=0;api.documents.active();
    assert.ok(asked<10,"a call after 100 open transactions asked the session "+asked+" times");
    // Write permission taken away while the callback waits: revoked, as before the commit asked for it.
    let epoch=0;const perms={"read:project":true,"write:edits":true};
    const revocable=API.create(host,{extension:{id:"script",permissions:perms},editEpoch:()=>epoch}).api;
    const revoked=await revocable.transaction("Move",async tx=>{await null;epoch++;delete perms["write:edits"];tx.move(tracks[5],1,0);});
    assert.deepEqual(revoked,{applied:0,revoked:true,result:undefined});
  }
  // Whatever a script or an extension does to the design, the view or the selection belongs to the project and draft it
  // began on. Every call of the API is made before and after another one is opened. After that a call reaches the host,
  // its panels or a command only for what is the caller's own (OWN).
  {
    const OWN=/^(commands\.register|events\.|storage\.|files\.|external\.|assets\.|ui\.(?!locate|decorations\.set))/;
    // Any other host method the API uses, one added later too, counts as reaching it.
    const READS=new Set(["project","documentId","documentRefs","folderProject","defs","selection","revision","units","capture","editInProgress","afterWorkspaceGesture"]);
    const switches={
      "another draft":s=>{s.project.revision={id:"b",letter:"B",status:"draft"};},
      "another project":s=>{s.epoch++;},
      "another draft and back":(s,call)=>{const was=s.project.revision;s.project.revision={id:"b",letter:"B",status:"draft"};call("documents.list");s.project.revision=was;}};
    const butter=globalThis.WaffleButter;
    try {
      for(const [name,leave] of Object.entries(switches))for(const kind of ["extension","script"]) {
        const reached=[],reach=(name,action)=>(...args)=>{reached.push(name);return action?action(...args):true;};
        const surface=(name,own={})=>new Proxy(own,{get:(_,key)=>READS.has(key)?own[key]:reach(name+"."+String(key),own[key])});
        const s={project:A.clone(base),epoch:1};
        s.project.revision={id:"a",letter:"A",status:"draft"};
        const {items}=s.project.documents.find(d=>d.id===board.id),track=items.find(i=>i.kind==="track").id,part=items.find(i=>i.kind==="part").id;
        const own={project:()=>s.project,documentId:()=>board.id,activeProjectId:()=>"slot",projectEpoch:()=>s.epoch,revision:()=>1,selection:()=>[],
          capture:o=>WaffleProjectSession.capture(own,o),edit:fn=>{fn();return true;}};
        globalThis.WaffleButter={resolve:()=>({spec:{kind:"edit"}}),run:reach("butter"),list:()=>[]};
        const core=API.create(surface("host",own),{extension:{id:"x",permissions:Object.fromEntries(API.PERMISSIONS.map(p=>[p,true]))},approve:()=>true,
          ui:surface("ui"),external:surface("external"),dispatch:reach("dispatch"),subscribe:reach("subscribe"),assets:reach("assets"),
          ...(kind==="script"?{group:{},trusted:true}:{commandCurrent:WaffleProjectSession.capture(own,{object:false})})});
        // Arguments that make a call act. An edit is a field nothing has yet, so it can be made again.
        let edits=0;
        const set=()=>[{format:"atrium-ai",version:2,project:base.name,ops:[{op:"set",target:"item",document:board.id,id:part,path:["edit"+(++edits)],after:1}]}];
        const calls={"documents.activate":()=>[board.id],"selection.set":()=>[[]],"ui.locate":()=>[track],"ui.decorations.set":()=>[board.id,[]],
          "commands.register":()=>["own",{}],"events.subscribe":()=>["selection"],"files.export":()=>["a.txt","text"],
          "transaction.commit":()=>["Edit",[{op:"move",id:track,dx:1,dy:0}],[track]],"proposals.submit":set,
          "proposals.propose":()=>[[{target:"item",id:part,path:["value"],value:"v"+(++edits)}]]};
        const rows=Object.entries(core.handlers).flatMap(([method,[perm]])=>method!=="commands.execute"?[{method,perm,args:calls[method]}]:
          ["waffle.fit","butter.route","other.command"].map(id=>({method,perm,args:()=>[id,[{}]]})));
        const made=async({method,args})=>{
          const from=reached.length;
          let answer;
          try{answer=await core.call(method,args?.()??[]);}catch(error){answer=error.message;}
          return {answer,did:reached.slice(from).filter(to=>to!=="host.info")};
        };
        for(const row of rows)row.before=await made(row);
        leave(s,core.call);
        const acted=[];
        for(const row of rows) {
          const {method,perm,args,before}=row,{answer,did}=await made(row),what=kind+", "+name+": "+method+" "+(args?.()??"");
          if(OWN.test(method))continue;
          if(did.length)acted.push(what+" → "+did);
          if(perm==="edit")assert.deepEqual([answer.applied,answer.stale],[0,true],what);
          // A call that does nothing on its own draft either shows nothing here.
          if(args||/^ui/.test(perm))assert.ok(before.did.length,what+" needs arguments that make it act: "+before.answer);
        }
        assert.deepEqual(acted,[]);
        assert.equal(await core.call("ui.confirm",["Sure?"]),true,"it can still ask");
      }
    } finally { if(butter)globalThis.WaffleButter=butter;else delete globalThis.WaffleButter; }
  }
  // A workspace window (the real client): the main window makes each edit, and the design comes back as a new object.
  {
    // The JavaScriptCore shell has no Web Crypto; every host page has.
    globalThis.crypto??={randomUUID:WaffleUUID.next};
    require("../../app/shell/project-io-staging/project-window-client.js");
    const C=WaffleProjectWindowClient,copy=p=>JSON.parse(JSON.stringify(p)),saved=["WaffleNavHost","WaffleHost","WaffleLazy"].map(k=>[k,globalThis[k]]);
    const main={project:copy(base),revision:1},board=main.project.documents.find(d=>d.kind==="pcb"),messages=[];
    const tracks=board.items.filter(i=>i.kind==="track").map(i=>i.id),track=(p,n)=>p.documents.find(d=>d.id===board.id).items.find(i=>i.id===tracks[n]);
    main.project.id="main";
    let project=copy(main.project),authored=1,after=()=>{};
    const host=globalThis.WaffleNavHost={project:()=>project,doc:()=>project.documents.find(d=>d.id===board.id),currentId:()=>board.id,documentId:()=>board.id,
      activeProjectId:()=>"slot",projectEpoch:()=>1,authoredRevision:()=>authored,revision:()=>authored,folderProject:()=>null,on(){},select(){},
      selection:()=>[],highlight:()=>"",info:m=>messages.push(m),capture:o=>WaffleProjectSession.capture(host,o),
      async replaceProject(p,o){project=p;if(!o.sameRevision)authored++;return true;},
      edit(fn,label,_,scope){const before=copy(project);fn();const now=copy(project);project=before;
        return {shown:C.submit(before,now,label,scope).catch(e=>e.unknown?{unknown:true,error:e.message}:false)};}};
    globalThis.WaffleLazy={need:async()=>globalThis.WaffleProposal,modules:()=>[]};
    globalThis.WaffleHost={async workspaceWindow({operation,value}){
      if(operation==="describe")return {writer:false,project:"main",window:"second",tab:board.id};
      if(operation==="snapshot"){if(main.project.id!=="main")throw Error("The selected project tab is unavailable.");return copy({document:board.id,revision:main.revision,epoch:"main",project:main.project});}
      if(value.kind!=="edit")return true;
      if(value.data.revision!==main.revision)return {refused:"The project changed."};
      WaffleProposal.applyChecked(main.project,{format:"atrium-ai",version:2,tool:"workspace-edit",project:main.project.name,source_sha256:null,ops:value.data.ops},{designators:false,trial:false});
      return {id:value.data.id,revision:++main.revision,...after()};
    }};
    await C.receive({type:"arrival",tab:board.id});
    const {api}=API.create(host,{extension:{id:"script",permissions:{"read:project":true,"write:edits":true}},approve:async()=>true,group:{}});
    const x=n=>track(main.project,n).points[0][0],from=x(0),move=(n,wait)=>api.transaction("Move",async tx=>{await wait?.();tx.move(tracks[n],1,0);});
    // A refill in the main window refreshes this one at the same authored revision: nothing planned here is out of date.
    const refill=()=>C.receive({type:"change"});
    assert.deepEqual(await move(0,refill),{applied:1,added:[],removed:0,result:undefined},"a refill while the callback waits");
    const drafted=await api.proposals.draft("transaction",{ops:[{op:"move",id:tracks[1],dx:1,dy:0}]});await refill();
    assert.equal((await api.proposals.review(drafted.handle)).applied,1,"a refill between a draft and its review");
    // The user edits in this window while the script's edit is on its way: that edit waits for the script's and is made,
    // and the script's open transaction stops.
    let userEdits;
    const user=new Promise(resolve=>{userEdits=resolve;});
    after=()=>{after=()=>{};const mine=copy(project);track(mine,2).width+=1;userEdits(C.submit(project,mine,"Widen"));};
    const [first,open]=await Promise.all([move(0),move(1,()=>user)]);
    assert.deepEqual([(await user).held,first.applied,open.applied,open.stale],[true,1,0,true]);
    // The edit was made, but something after it failed: it is reported as made, so nobody makes it again.
    after=()=>({error:"The recovery store is full."});
    assert.deepEqual(await move(0),{applied:1,added:[],removed:0,error:"The recovery store is full.",result:undefined});
    // No answer came: neither made nor refused.
    after=()=>{throw Error("The main window has gone.");};
    messages.length=0;
    const [lost,overlapping]=await Promise.all([move(0),move(1,async()=>{await null;})]);
    assert.deepEqual(lost,{applied:null,unknown:true,added:[],removed:0,error:"The main window has gone.",result:undefined});
    assert.deepEqual([overlapping.applied,overlapping.stale],[0,true]);
    await refill();
    // Another project comes to the front in the main window before the refresh: the edit is reported, and the next
    // call is refused at once.
    after=()=>{main.project.id="other";return {};};
    assert.equal((await move(0)).applied,1);
    assert.equal(x(0),from+5);
    main.revision++;
    assert.equal((await move(0)).blocked,true);
    assert.equal(x(0),from+5);
    for(const [key,value] of saved)if(value===undefined)delete globalThis[key];else globalThis[key]=value;
  }
  // A revision edit waits for the revision store the first time (WaffleProposal.ready). What the wait can change is read
  // after it: the project (a refresh brings a new object), the permission and the binding. Other edits do not wait.
  {
    const store=globalThis.WaffleRevisionStore,lazy=globalThis.WaffleLazy;
    let project,epoch,grants,perms,loaded;
    const host={project:()=>project,documentId:()=>project.documents[0].id,activeProjectId:()=>"slot",projectEpoch:()=>epoch,revision:()=>1,
      capture:o=>WaffleProjectSession.capture(host,o),edit:fn=>{fn();return true;}};
    const op=(path,after,before)=>({format:"atrium-ai",version:2,project:base.name,ops:[{op:"set",target:"project",path:[path],before,after}]});
    const revise=async during=>{
      project=A.clone(base);epoch=1;grants=1;perms={"read:project":true,"write:edits":true};
      delete globalThis.WaffleRevisionStore;
      globalThis.WaffleLazy={modules:()=>[],need:()=>new Promise(resolve=>{loaded=()=>{globalThis.WaffleRevisionStore=store;resolve(store);};})};
      const {api}=API.create(host,{extension:{id:"script",permissions:perms},editEpoch:()=>grants}),pending=api.proposals.submit(op("revision",{id:WaffleUUID.next(),letter:"A",status:"draft"}),"Revise");
      assert.equal(typeof pending.then,"function");
      const asked=project;during();loaded();
      return [await pending,asked.revision?.letter,project.revision?.letter];
    };
    try{
      assert.deepEqual(await revise(()=>{project=A.clone(project);}),[{applied:1},undefined,"A"],"the refreshed project takes the edit");
      assert.deepEqual(await revise(()=>{delete perms["write:edits"];grants++;}),[{applied:0,revoked:true},undefined,undefined]);
      assert.deepEqual(await revise(()=>{project=A.clone(project);epoch++;}),[{applied:0,stale:true},undefined,undefined],"another project");
      delete globalThis.WaffleRevisionStore;epoch=1;perms={"read:project":true,"write:edits":true};
      assert.deepEqual(API.create(host,{extension:{id:"script",permissions:perms}}).api.proposals.submit(op("name","Plain",base.name),"Rename"),{applied:1});
    }finally{globalThis.WaffleRevisionStore=store;if(lazy)globalThis.WaffleLazy=lazy;else delete globalThis.WaffleLazy;}
  }
  // Security regressions: own fields only, no code-bearing proposals.
  {
    const s2=API.headless(A.clone(base),{extension:{id:"script",permissions:API.SCRIPT_PERMISSIONS}}).api;
    assert.deepEqual(s2.items.list({kind:"part",fields:["constructor","__proto__","ref"],limit:1}).map(Object.keys),[["ref"]]);
    for(const field of ["extensions","scripts"])
      assert.throws(()=>s2.proposals.submit({format:"atrium-ai",version:2,project:s2.project.info().name,ops:[{op:"set",target:"project",path:[field],after:[]}]}),/code/);
  }
  console.log("atrium-api tests passed");
});
