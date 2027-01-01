"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
require("../../app/kernel/model/model.js");require("../../app/shared/geometry-graphics/geometry.js");require("../../app/packages/library/parts.js");require("../../app/packages/connectivity/connectivity.js");
const A=Waffle,C=WaffleConnectivity,defs=new Map();
const track=(id,net,points,layer="Top",width=.2)=>({id,kind:"track",net,points,layer,width});
const pad=(id,net,x,y,w=1,h=w,angle=0,shape="round",layer="Top",drill=0)=>({id,kind:"pad",number:"1",net,x,y,w,h,angle,shape,layer,drill});
const via=(id,net,x,y,fromLayer="Top",toLayer="Bottom",diameter=1,drill=.4)=>({id,kind:"via",net,x,y,fromLayer,toLayer,diameter,drill,layer:"Multi"});
const board=items=>({...A.sheet("pcb","Test"),items});
const inspect=items=>C.inspect(board(items),defs);
const once=(r,name)=>r.nets.find(n=>n.name===name);
{
  const slot={...pad("slot","A",0,0,6,2,0,"rect","Multi",.8),slotLength:4,plated:true};
  const probe=x=>pad("probe","B",x,0,.2,.2);
  assert.equal(inspect([slot,probe(1.2)]).shorts.length,0,"slot centreline is void");
  assert.equal(inspect([slot,probe(1.85)]).shorts.length,0,"slot end cap is void");
  assert.equal(inspect([slot,probe(1.96)]).shorts.length,1,"crossing the slot wall contacts the land");
  const oval=pad("oval","B",1.1,0,1.2,.2,0,"ellipse");
  assert.equal(inspect([slot,oval]).shorts.length,0,"an elliptical pad can fit along the slot");
}
{
  // A back-drill removes the land and barrel beyond its stop layer (WaffleViaStack.padOn, as DRC clearance).
  require("../../app/packages/pcb-stackup/stackup.js");require("../../app/packages/pcb-stackup/viastack.js");
  const drilled=via("v","A",0,0,"Top","Bottom",.8,.3);drilled.backdrill={from:"bottom",toLayer:"Inner 1",stubMax:.2};
  const top=track("t","A",[[0,0],[2,0]]),bottom=track("b","A",[[0,0],[-2,0]],"Bottom");
  assert.equal(inspect([drilled,track("x","B",[[0,0],[2,0]],"Bottom")]).shorts.length,0,"no bottom land to short");
  assert.equal(once(inspect([drilled,top,bottom]),"A").islands,2,"the barrel no longer joins the bottom");
  assert.equal(once(inspect([{...drilled,backdrill:undefined},top,bottom]),"A").islands,1);
  assert.equal(inspect([drilled,track("y","B",[[0,0],[2,0]])]).shorts.length,1,"the top land remains");
}
{
  // A footprint's via with a number has the net its component gives that number, as a pad has (padNet), whatever its own says.
  const lib=new Map([["V",{id:"V",footprint:{pads:[{...via("v","A",0,0),number:"1"}],shapes:[]}}]]);
  const nets=(pinNets,net)=>{const r=C.inspectFull(board([{id:"p",kind:"part",ref:"V1",def:"V",x:0,y:0,angle:0,layer:"Top",pinNets},track("t",net,[[0,0],[2,0]])]),lib);return [r.shorts.length,once(r,net).islands];};
  assert.deepEqual(nets({1:"B"},"B"),[0,1],"a track of the net its component gives it joins it");
  assert.deepEqual(nets({1:"B"},"A"),[1,1],"one of the net its footprint names is a short");
  assert.deepEqual([nets({},"A"),nets({},"B")],[[0,1],[1,1]],"without a net from the component its own holds");
}
{
  // An unplated land keeps its pad's net, one node per copper layer and no barrel (DRC treats it the same way).
  // A GND mounting hole: 6 mm land, 3.2 mm drill; the ring runs from 1.6 to 3 mm.
  const mh={...pad("mh","GND",0,0,6,6,0,"round","Multi",3.2),plated:false};
  const across=(id,net,y,layer="Top")=>track(id,net,[[-5,y],[5,y]],layer);
  let r=inspect([mh,across("g","GND",2.5)]);
  assert.deepEqual([r.shorts.length,r.airwires.length,once(r,"GND").islands,once(r,"GND").pads],[0,0,1,1],"its own net touches it");
  assert.deepEqual(inspect([mh,across("v","VCC",2.5)]).shorts.map(s=>s.nets),[["GND","VCC"]],"another net crossing the ring is a short");
  assert.equal(inspect([mh,across("v","VCC",3.15)]).shorts.length,0,"near the ring is the DRC's clearance, not a short");
  assert.deepEqual(inspect([mh,across("v","VCC",2.5,"Bottom")]).shorts.map(s=>s.nets),[["GND","VCC"]],"the bottom land");
  // No barrel: top and bottom lands are separate islands, so a net on each side is two shorts with GND, not one.
  assert.deepEqual(inspect([mh,across("b","B",2.5),across("c","C",2.5,"Bottom")]).shorts.map(s=>s.nets),[["B","GND"],["C","GND"]]);
  // The ratsnest takes the pad's lands as one terminal: no airwire between them.
  r=inspect([mh]);
  assert.deepEqual([r.airwires.length,once(r,"GND").islands,once(r,"GND").pads,r.unassigned,r.stats.objects],[0,1,1,0,2]);
  const left=pad("p1","GND",-10,0,1,1,0,"round","Multi",.5),right=pad("p2","GND",10,0,1,1,0,"round","Multi",.5);
  r=inspect([mh,left,right,track("a","GND",[[-10,0],[-2.5,0]]),track("b","GND",[[2.5,0],[10,0]],"Bottom")]);
  assert.deepEqual([r.airwires.length,once(r,"GND").islands,once(r,"GND").missing],[0,1,0],"reached on each side, no zero-length airwire");
  // Pins that reach the land still need connecting to the rest of the net, never through a land-to-land airwire.
  r=inspect([mh,left,right,track("a","GND",[[-10,0],[-2.5,0]])]);
  assert.deepEqual(r.airwires.map(w=>[w.fromId,w.toId,w.distance]),[["mh","p2",10]]);
  // A land nothing of its net touches is optional, as on a board whose pour keeps clear of it.
  r=inspect([mh,left,right]);
  assert.deepEqual([r.airwires.map(w=>[w.fromId,w.toId]),once(r,"GND").islands,once(r,"GND").pads],[[["p1","p2"]],2,3]);
  // A footprint's mounting hole takes its pin's net.
  const lib=new Map([["MH",{id:"MH",footprint:{pads:[{number:"1",x:0,y:0,w:6,h:6,shape:"round",layer:"Multi",drill:3.2,plated:false}],shapes:[]}}]]);
  const part={id:"H",kind:"part",def:"MH",ref:"H1",x:0,y:0,pinNets:{"1":"GND"}};
  assert.deepEqual(C.inspect(board([part,across("v","VCC",2.5)]),lib).shorts.map(s=>s.nets),[["GND","VCC"]]);
  r=C.inspect(board([part,across("g","GND",2.5),track("g2","GND",[[20,0],[25,0]])]),lib);
  assert.deepEqual([r.airwires.length,once(r,"GND").islands],[1,2]);
  assert.ok(r.airwires[0].distance>0);
  // With no net the land is netless copper: one net may touch it, a land bridging two nets is a short,
  // and nothing joins its top and bottom lands.
  const bare={...mh,net:""};
  assert.equal(inspect([bare,across("b","B",2.5)]).shorts.length,0,"one net touching the land is no short");
  assert.deepEqual(inspect([bare,across("b","B",2.5),track("c","C",[[0,-5],[0,-2.5]])]).shorts.map(s=>s.nets),[["B","C"]],"two nets bridged by the land");
  assert.equal(inspect([bare,across("b","B",2.5),across("c","C",2.5,"Bottom")]).shorts.length,0,"no barrel joins the top and bottom lands");
  assert.equal(once(inspect([bare,across("t","N",2.5),across("u","N",2.5,"Bottom")]),"N").islands,2);
  assert.equal(inspect([bare]).unassigned,1);
  assert.deepEqual(inspect([{...mh,layer:"Top"},across("v","VCC",2.5)]).shorts.map(s=>s.nets),[["GND","VCC"]],"a single-layer unplated land carries its net too");
}
require("../../app/packages/drc/rules.js");
{
  const fp={id:"FP",footprint:{name:"Bridge",pads:[
    {number:"1",x:-2,y:0,w:1,h:1,shape:"rect",layer:"Top"},
    {number:"2",x:2,y:0,w:1,h:1,shape:"rect",layer:"Top"}],
    shapes:[{kind:"path",layer:"Top",fill:true,width:0,closed:true,points:[[-2.6,-.4],[2.6,-.4],[2.6,.4],[-2.6,.4]]}]}};
  const lib=new Map([["FP",fp]]);
  const part={kind:"part",id:"U1",ref:"U1",def:"FP",x:0,y:0,angle:0,pinNets:{"1":"A","2":"B"}};
  const out=WaffleRules.drc(board([part]),lib,WaffleRules.create(),{types:["short"]});
  assert.equal(out.violations.filter(v=>v.type==="short").length,1);
  part.pinNets={"1":"A","2":"A"};
  assert.equal(C.inspect(board([part]),lib).airwires.length,0);
}

function separatedLayers(){
  const items=[track("a","N",[[-5,0],[5,0]]),track("b","N",[[0,-5],[0,5]],"Bottom")];
  const two=inspect(items);
  assert.equal(once(two,"N").islands,2);assert.equal(two.airwires.length,1);
  assert.equal(inspect([...items,via("v","N",0,0)]).airwires.length,0);
  const blind=inspect([...items,via("v","N",0,0,"Top","Inner 2")]);assert.equal(blind.airwires.length,1);
  const cross=inspect([...items,track("c","Other",[[2,-3],[2,3]])]);assert.deepEqual(cross.shorts[0].nets,["N","Other"]);
  assert.equal(once(cross,"N").shorted,true);
}
function copperContacts(){
  assert.equal(inspect([track("a","N",[[0,0],[5,0]]),track("b","N",[[0,.19],[5,.19]])]).airwires.length,0);
  assert.equal(inspect([track("a","N",[[0,0],[5,0]]),track("b","N",[[0,.201],[5,.201]])]).airwires.length,1);
  assert.equal(inspect([pad("ellipse","N",0,0,4,1,45),pad("probe","N",1.35,1.35,.1)]).airwires.length,0);
  assert.equal(inspect([pad("ellipse","N",0,0,4,1,45),pad("probe","N",1.35,-1.35,.1)]).airwires.length,1);
  const pos=[1.7/Math.sqrt(2),1.7/Math.sqrt(2)];
  assert.equal(inspect([pad("rect","N",0,0,4,.3,45,"rect"),pad("probe","N",...pos,.1)]).airwires.length,0);
  assert.equal(inspect([pad("roundrect","N",0,0,2,2,0,"roundrect"),pad("p","N",.99,.99,.02)]).airwires.length,1);
  assert.equal(inspect([pad("oct","N",0,0,2,2,0,"octagonal"),pad("p","N",.96,.96,.02)]).airwires.length,1);
  assert.equal(inspect([via("v","A",0,0),pad("inside-drill","B",0,0,.05)]).shorts.length,0);
  assert.equal(inspect([via("v","A",0,0),pad("ring","B",.28,0,.05)]).shorts.length,1);
  assert.equal(inspect([via("v","A",0,0),pad("ellipse","B",.02,0,.2,.06,37)]).shorts.length,0);
  assert.equal(inspect([pad("outer","N",0,0,1),pad("tangent","N",1,0,1)]).airwires.length,0);
  assert.equal(inspect([pad("outer","N",0,0,1),pad("gap","N",1.00001,0,1)]).airwires.length,1);
}
function unassignedAndGeometry(){
  const items=[pad("a","A",0,0),pad("b","B",5,0),track("bridge","",[[0,0],[5,0]])],r=inspect(items);
  assert.equal(r.unassigned,1);assert.equal(r.shorts.length,1);assert.deepEqual(r.shorts[0].nets,["A","B"]);
  // A netless board fill is copper (pcb-draw review H6): counted as unassigned copper, not excluded.
  assert.equal(inspect([...items.slice(0,2),{id:"fill",kind:"graphic",fill:true,layer:"Top",points:[[0,0],[5,0],[5,2]]}]).excluded,0);
  assert.equal(inspect([pad("npth","",0,0,2,2,0,"round","Mechanical",2)]).stats.objects,0);
  const mountingHole={...pad("mount","",0,0,2,2,0,"round","Multi",2),plated:false};
  assert.equal(inspect([mountingHole]).excluded,0,"a drill-only mounting hole has no copper to exclude");
  const ringed=inspect([{...mountingHole,w:3,h:3}]);
  assert.deepEqual([ringed.excluded,ringed.unassigned,ringed.stats.objects],[0,1,2],"an unplated land is netless copper, one node per layer");
  const fp={id:"FP",footprint:{pads:[{x:1,y:0,w:2,h:.4,angle:10,shape:"rect",number:"1",net:"WRONG",layer:"Top"}],shapes:[]}};
  const component={id:"P",kind:"part",def:"FP",ref:"U1",x:3,y:4,angle:90,pinNets:{"1":"N"}};
  const point=A.world([1,0],component);
  const inspected=C.inspect(board([component,track("R","N",[point,[4,6]])]),new Map([["FP",fp]]));
  assert.equal(inspected.nets.length,1);assert.equal(once(inspected,"N").islands,1);
}
function ratTree(){
  const items=[pad("a","N",0,0),pad("b","N",4,0),pad("c","N",9,0),pad("d","N",20,0)];
  const r=inspect(items);assert.equal(once(r,"N").missing,3);
  assert.deepEqual(r.airwires.map(w=>w.distance).sort((a,b)=>a-b),[4,5,11]);
  assert.deepEqual(inspect(items.slice().reverse()).airwires,r.airwires);
  const sparse=inspect(Array.from({length:800},(_,j)=>pad("p"+j,"N",j%100*3,Math.floor(j/100)*3)));
  assert.equal(sparse.airwires.length,799);assert.equal(sparse.stats.candidates,0);assert.ok(sparse.airwires.every(w=>w.distance===3));
}
function defaultBoard() {
  require("../../app/packages/drc/rules.js");
  const p=WaffleParts.example(),d=p.documents.find(x=>x.kind==="pcb"),lib=new Map(p.library.map(x=>[x.id,x]));
  const result=C.inspect(d,lib);
  assert.equal(result.nets.length,6);
  assert.deepEqual(result.shorts,[]);assert.deepEqual(result.airwires,[]);
  assert.deepEqual(WaffleRules.check(d,lib).issues,[]);
}
function independentFootprintFeatures() {
  const pads=[{number:"1",x:-3,y:0,w:.6,h:.6,shape:"round"},{number:"2",x:3,y:0,w:.6,h:.6,shape:"round"}];
  const footprint={id:"FP",footprint:{pads,shapes:[]}},lib=new Map([["FP",footprint]]);
  const item={id:"chip",kind:"part",ref:"U1",def:"FP",x:20,y:20,angle:45,pinNets:{"1":"A","2":"A"}};
  const between=pad("between","B",20,20,.2),d=board([item,between]);
  let result=C.inspect(d,lib);
  assert.equal(once(result,"A").missing,1);assert.equal(result.shorts.length,0);
  footprint.footprint.shapes.push({kind:"path",layer:"Top",width:.2,net:"A",points:[[-3,0],[3,0]]});
  result=C.inspect(d,lib);assert.equal(once(result,"A").missing,0);assert.equal(result.shorts.length,1);assert.ok(result.shorts[0].direct);
  footprint.footprint.shapes[0].layer="Silk";
  result=C.inspect(d,lib);assert.equal(once(result,"A").missing,1);assert.equal(result.shorts.length,0);
}
function compoundCopperRegions() {
  require("../../app/kernel/geometry/board-shape-core.js");
  const outer=[[0,0],[10,0],[10,10],[0,10]],hole=[[8,2],[2,2],[2,8],[8,8]];
  const slit=[[0,0],[10,0],[10,2],...hole,hole[0],[10,2],[10,10],[0,10]];
  const contour=points=>points.map((a,i)=>({kind:"line",a,b:points[(i+1)%points.length]}));
  for(const points of [outer,slit]){
    const fill={id:"fill",kind:"graphic",net:"A",layer:"Top",fill:true,points,
      regionShape:{version:1,sig:WaffleBoardShape.signature(points),contour:contour(outer),cutouts:[contour(hole)]}};
    assert.equal(inspect([fill,pad("in-void","B",5,5)]).shorts.length,0);
    assert.deepEqual(inspect([fill,pad("crossing","B",2.4,5)]).shorts.map(s=>s.nets),[["A","B"]]);
    assert.deepEqual(inspect([fill,pad("in-copper","B",1,5)]).shorts.map(s=>s.nets),[["A","B"]]);
    assert.equal(inspect([fill,track("in-void","B",[[3,3],[7,7]])]).shorts.length,0);
  }
  const box=(x,y,X,Y)=>[[x,y],[X,y],[X,Y],[x,Y]];
  const cut=(...holes)=>({id:"cut",kind:"graphic",net:"A",layer:"Top",fill:true,points:outer,
    regionShape:{version:1,sig:WaffleBoardShape.signature(outer),contour:contour(outer),cutouts:holes.map(contour)}});
  const layered=cut(hole,box(4,4,6,6),box(7,3,9,5),box(-2,4,1,6));
  for(const [x,y,where] of [[5,5,"a cutout inside another"],[7.5,4,"two cutouts that overlap"],[-1.5,5,"a cutout past the edge"]])
    assert.equal(inspect([layered,pad("p","B",x,y)]).shorts.length,0,where+" holds no copper");
  assert.equal(inspect([layered,pad("p","B",1.5,2)]).shorts.length,1);
  const halves=cut(box(4,-1,6,11)),ends=[pad("left","A",2,5),pad("right","A",8,5)];
  assert.equal(once(inspect([halves,...ends]),"A").missing,1,"a cutout across the region leaves two pieces");
  assert.equal(once(inspect([cut(box(4,1,6,9)),...ends]),"A").missing,0);
  const erased=inspect([cut(box(-1,-1,11,11)),pad("p","B",5,5)]);
  assert.equal(erased.shorts.length,0,"a cutout over the whole region leaves nothing");
  assert.equal(erased.excluded,0,"a cutout over the whole region is not reported as excluded copper");
}
separatedLayers();copperContacts();unassignedAndGeometry();ratTree();independentFootprintFeatures();compoundCopperRegions();defaultBoard();
console.log("PCB connectivity tests passed: geometry, layer spans, drill holes, physical shorts, pad nets and stable ratsnest.");
const root=process.argv[process.argv.indexOf("--fixtures")+1];
if(process.argv.includes("--fixtures")){
  global.CFB=require("../../app/shared/encoding-crypto/vendor/cfb.min.js");require("../../app/packages/import-export-altium/pcb-import.js");require("../../app/packages/import-export-altium/io.js");
  const result=WaffleAltiumIO.read("PDP_V3.PcbDoc",fs.readFileSync(path.join(root,"qfsae-0.PcbDoc")));
  const start=performance.now(),r=C.inspect(result.documents[0],new Map(result.library.map(d=>[d.id,d]))),ms=performance.now()-start;
  assert.equal(r.nets.length,42);assert.equal(r.nets.reduce((s,n)=>s+n.vias,0),53);assert.equal(r.nets.reduce((s,n)=>s+n.missing,0),r.airwires.length);
  assert.ok(r.stats.candidates<r.stats.features*r.stats.features/20);
  console.log(JSON.stringify({fixture:"PDP_V3",nets:r.nets.length,airwires:r.airwires.length,shorts:r.shorts.length,excluded:r.excluded,unassigned:r.unassigned,ms:ms.toFixed(1),...r.stats}));
}
{
  // Shorts without airwires (DRC without the un-routed check): the same shorts, the same order; a grid of
  // stacked, crossing and overlapping copper on many nets.
  const items=[];let k=0;
  for(let x=0;x<14;x++)for(let y=0;y<14;y++){
    const net="N"+((x*7+y*3)%9),at=[x*1.3,y*1.1];
    if((x+y)%3===0)items.push(track("t"+(++k),net,[at,[at[0]+1.6,at[1]+(x%2?.9:-.4)]],(x%2?"Top":"Bottom"),.25+(y%3)*.1));
    else if((x+y)%3===1)items.push(via("v"+(++k),net,at[0]+.2,at[1],"Top","Bottom",.7,.3));
    else items.push(pad("p"+(++k),net,at[0],at[1],.9,.6,(x*15)%90,"rect"));
  }
  const b=board(items),full=C.inspectFull(b,defs),lean=C.inspectFull(b,defs,{airwires:false});
  assert.ok(full.shorts.length>5,"the grid shorts nets: "+full.shorts.length);
  assert.deepEqual(lean.shorts,full.shorts);assert.deepEqual(lean.airwires,[]);
  assert.ok(lean.nets.every(n=>n.missing===null)&&full.nets.every(n=>Number.isInteger(n.missing)));
  console.log("ok - shorts without airwires equal the full pass's ("+full.shorts.length+" shorts)");
}
{ // An open stroke whose endpoints lie within CHAIN_TOL (0.01 mm) must remain open (no phantom closing edge).
  require("../../app/packages/pcb-editing/pcb-draw.js");
  const cShape={id:"c-open",kind:"graphic",net:"A",layer:"Top",fill:false,closed:false,width:.002,points:[[0,0],[1,0],[1,.009],[0,.009]]};
  const p=pad("c-pad","B",0,.0045,.002,.002);
  assert.equal(inspect([cShape,p]).shorts.length,0,"open C-stroke does not short a pad inside its opening");
  const features=WafflePCBDraw.itemFeatures(cShape,defs,board([cShape,p]));
  assert.equal(features[0].pts.length,4,"open C-stroke keeps 4 vertices");
  const gap=WafflePCBDraw.measure(board([cShape,p]),defs,cShape,p);
  assert.ok(Math.abs(gap.d-.0025)<1e-6,"measured clearance stays 0.0025 mm: "+gap.d);
  console.log("ok - open C-stroke within CHAIN_TOL stays open in connectivity and clearance");
}
{
  // A short through a contact is marked where its two objects meet (at): a point of both when their
  // cores cross, else between their cores as far from each as its copper reaches; its from and to stay
  // the objects' first points.
  const at=(items,label)=>{const s=inspect(items).shorts;assert.equal(s.length,1,label+": one short");return s[0];};
  const near=(p,q,label)=>assert.ok(Math.hypot(p[0]-q[0],p[1]-q[1])<1e-9,label+": "+JSON.stringify(p)+" is "+JSON.stringify(q));
  let s=at([track("t","A",[[-3,0],[3,0]]),pad("p","B",0,0)],"a track across a round pad");
  near(s.at,[0,0],"where the track crosses the pad's centre");near(s.to,[-3,0],"to stays the track's first point");
  s=at([track("a","A",[[0,0],[1,0]]),track("b","B",[[1.15,0],[2,0]])],"two tracks end to end");
  near(s.at,[1.075,0],"half way between the ends of two tracks of one width");
  s=at([track("b","B",[[1.15,0],[2,0]]),via("v","C",2.3,0,"Top","Bottom",.6,.3)],"a via on a track's end");
  near(s.at,[2.075,0],"a quarter of the way from the track's end, as the track reaches .1 and the via .3");
  s=at([track("a","A",[[-3,.2],[.2,.2]]),pad("z","B",0,0,1,1,0,"rect")],"a track ending in a square pad");
  near(s.at,[.2,.2],"the track's end in the pad, the track named first");
  s=at([pad("p","B",0,0,1,1,0,"rect"),track("t","A",[[-3,.2],[.2,.2]])],"a square pad a track ends in");
  near(s.at,[.2,.2],"the track's end in the pad, the pad named first");
  const fill={id:"f",kind:"graphic",layer:"Top",net:"F",fill:true,closed:true,width:0,points:[[0,0],[4,0],[4,1],[1,1],[1,4],[0,4]]};
  s=at([fill,track("t","T",[[2,.5],[6,.5]])],"a track into a concave fill");
  near(s.at,[2,.5],"the track's end inside the fill");
  s=at([fill,track("u","U",[[.5,6],[.5,3]])],"a track into the fill's other arm");
  near(s.at,[.5,3],"the track's end inside the other arm");
  // Copper of no net that joins two nets marks each object at its first point.
  s=at([track("a","A",[[0,0],[1,0]]),track("n","",[[1,0],[2,0]]),track("b","B",[[2,0],[3,0]])],"two nets through copper of no net");
  assert.ok(!s.direct&&!("at" in s),"a short through copper of no net has no point of contact");
  console.log("ok - a short is marked where its objects meet");
}
{
  // One short per pair of nets in contact on an island, at that pair's least contact, and one per run of
  // copper of no net that joins nets nothing lesser joined, named by its least object: the full pass (which
  // stops testing contacts once they can tell nothing new) and the kept pass equal a reference that tests
  // every pair of features, on seeded random boards of a few nets with fills dropped across them.
  require("../../app/packages/connectivity/connectivity-live.js");
  const K=C.kit,L=WaffleConnectivityLive;
  const fill=(id,net,x,y,w,h,layer="Top")=>({id,kind:"graphic",layer,net,fill:true,closed:true,width:0,points:[[x,y],[x+w,y],[x+w,y+h],[x,y+h]]});
  function reference(items){
    const b=K.builder(board(items),defs,false);for(const i of items)b.item(i);
    const {entities:E,features:F}=b,u=K.sets(E.length),touch=[];
    const meets=(a,c)=>!(a.box[0]>c.box[2]+K.EPS||c.box[0]>a.box[2]+K.EPS||a.box[1]>c.box[3]+K.EPS||c.box[1]>a.box[3]+K.EPS||a.layers[1]<c.layers[0]||c.layers[1]<a.layers[0]);
    for(let i=0;i<F.length;i++)for(let j=i+1;j<F.length;j++)if(F[i].node!==F[j].node&&meets(F[i],F[j])&&K.contact(F[i],F[j])){u.join(F[i].node,F[j].node);touch.push([F[i].node,F[j].node]);}
    const islands=new Map();E.forEach((e,n)=>{const r=u.root(n);if(!islands.has(r))islands.set(r,[]);islands.get(r).push(n);});
    const out=[];
    for(const [r,members] of islands){
      const names=[...new Set(members.map(n=>E[n].net).filter(Boolean))].sort();
      if(names.length<2)continue;
      const pairs=new Map();
      for(const [x,y] of touch){if(u.root(x)!==r)continue;const a=E[x],c=E[y];if(!a.net||!c.net||a.net===c.net)continue;
        const w=K.witness(a,c),k=[a.net,c.net].sort().join("|"),p=pairs.get(k);if(!p||K.lessPair(w,p))pairs.set(k,w);}
      for(const [k,w] of pairs)out.push([k,w[0].id,w[1].id,0]);
      // nets the contacts join, then runs of copper of no net in order
      const group=new Map(names.map(n=>[n,n])),find=n=>{while(group.get(n)!==n)n=group.get(n);return n;};
      for(const k of pairs.keys()){const [a,c]=k.split("|");group.set(find(a),find(c));}
      const runs=K.sets(E.length);
      for(const [x,y] of touch)if(u.root(x)===r&&!E[x].net&&!E[y].net)runs.join(x,y);
      const by=new Map();
      for(const n of members)if(!E[n].net){const q=runs.root(n);if(!by.has(q))by.set(q,{e:E[n],nets:new Set()});const c=by.get(q);if(K.order(E[n],c.e)<0)c.e=E[n];}
      for(const [x,y] of touch){if(u.root(x)!==r)continue;for(const [m,o] of [[x,y],[y,x]])if(!E[m].net&&E[o].net)by.get(runs.root(m)).nets.add(E[o].net);}
      for(const c of [...by.values()].filter(c=>c.nets.size>1).sort((a,c)=>K.order(a.e,c.e))){
        let joins=false;const ns=[...c.nets].sort();for(const n of ns)if(find(n)!==find(ns[0])){group.set(find(n),find(ns[0]));joins=true;}
        if(joins)out.push([ns.join("|"),c.e.id,c.e.id,1]);
      }
    }
    return out.map(x=>JSON.stringify(x)).sort();
  }
  const view=r=>r.shorts.map(s=>JSON.stringify([s.nets.join("|"),s.fromId,s.toId,s.bridge?1:0])).sort();
  let seed=7,many=0,bridges=0;const rnd=()=>(seed=(Math.imul(seed,1103515245)+12345>>>0)%2147483648)/2147483648;
  for(let round=0;round<60;round++){
    const items=[],nets=["A","B","C","D",""],net=()=>nets[Math.floor(rnd()*nets.length)];let k=0;
    for(let n=0;n<14;n++){const x=rnd()*10,y=rnd()*10;items.push(track("t"+(k++),net(),[[x,y],[x+rnd()*4-2,y+rnd()*4-2]],rnd()<.7?"Top":"Bottom",.2+rnd()*.3));}
    for(let n=0;n<6;n++)items.push(via("v"+(k++),net(),rnd()*10,rnd()*10,"Top","Bottom",.6,.3));
    for(let n=0;n<4;n++)items.push(pad("p"+(k++),net(),rnd()*10,rnd()*10,.8,.8));
    for(let n=0;n<2;n++)items.push(fill("f"+(k++),net(),rnd()*7,rnd()*7,1+rnd()*4,1+rnd()*4,rnd()<.7?"Top":"Bottom"));
    const want=reference(items),full=C.inspectFull(board(items),defs),live=L.inspect(board(items),defs);
    assert.deepEqual(view(full),want,"round "+round+": the full pass's shorts are the reference's");
    assert.deepEqual(live.shorts,full.shorts,"round "+round+": the kept pass's shorts are the full pass's");
    if(full.shorts.length>1)many++;if(full.shorts.some(s=>s.bridge))bridges++;
  }
  assert.ok(many>10&&bridges>3,"the random boards short several pairs ("+many+") and through copper of no net ("+bridges+")");
  // A fill of one net dropped over the copper of n nets: n shorts, each at its own contact.
  const over=[fill("g","GND",0,0,20,20)];for(let n=0;n<12;n++)over.push(track("s"+n,"S"+n,[[1+n*1.5,1],[1+n*1.5,5]]));
  const r=inspect(over);
  assert.deepEqual(r.shorts.map(s=>s.nets.join()),Array.from({length:12},(_,n)=>"GND,S"+n).sort(),"one short per net the fill touches");
  assert.ok(r.shorts.every(s=>s.direct&&s.at),"each is marked where its two objects meet");
  assert.equal(new Set(r.shorts.map(s=>s.at.join())).size,12,"each at its own contact");
  // Runs of copper of no net in order: the second that joins A and B again is not reported, the third,
  // which joins C, is.
  const runs=inspect([track("a","A",[[0,0],[0,4]]),track("b","B",[[3,0],[3,4]]),track("c","C",[[6,0],[6,4]]),
    track("n1","",[[0,1],[3,1]]),track("n2","",[[0,2],[3,2]]),track("n3","",[[3,3],[6,3]])]).shorts;
  assert.deepEqual(runs.map(s=>[s.nets.join(),s.fromId,!!s.bridge]),[["A,B","n1",true],["B,C","n3",true]],"one short per run that joins nets nothing lesser joined");
  console.log("ok - one short per pair of nets in contact equals a reference that tests every pair ("+many+" boards with several, "+bridges+" through copper of no net)");
}
{
  // Pour regions' links join their entities' islands (joinIslandLinks): the same joins, in the same order, as a
  // map of every entity by key gives (the last entity of a key; links to keys no entity has are passed over).
  let seed=0x1d7;const r=()=>{seed=(Math.imul(1664525,seed)+1013904223)>>>0;return seed/4294967296;};
  const join=C.kit.joinIslandLinks;let joins=0;
  for(let trial=0;trial<300;trial++){
    const keys=Array.from({length:3+Math.floor(r()*30)},(_,k)=>["e",k%(2+Math.floor(r()*20))]);
    const entities=keys.map(k=>({key:JSON.stringify(k)}));
    const copper=Array.from({length:Math.floor(r()*6)},()=>({links:Array.from({length:Math.floor(r()*6)},()=>r()<.15?["missing",Math.floor(r()*9)]:keys[Math.floor(r()*keys.length)])}));
    const want=[],got=[],byKey=new Map(entities.map((e,n)=>[e.key,n]));
    for(const reg of copper){const nodes=reg.links.map(l=>byKey.get(JSON.stringify(l))).filter(n=>n!=null);for(let k=1;k<nodes.length;k++)want.push([nodes[0],nodes[k]]);}
    join({join:(a,b)=>got.push([a,b])},entities,copper);
    assert.deepEqual(got,want,"trial "+trial);joins+=got.length;
  }
  console.log("ok - pour links join the islands a map of every entity by key joins ("+joins+" joins)");
}
{
  // The strokes of an imported hatched pour join the pads they reach and short like any copper. A stranded one is
  // no open connection: Altium lists none for it, and a solid pour's stranded island is none either.
  const stroke=(id,net,points)=>({...track(id,net,points),sourcePour:"hatch"});
  const pads=[pad("a","N",0,0),pad("b","N",10,0)],stray=stroke("h2","N",[[0,8],[4,8]]);
  assert.equal(inspect([...pads,stroke("h1","N",[[0,0],[10,0]]),stray]).airwires.length,0,"a stranded stroke asks for no wire");
  assert.equal(inspect([...pads,stray]).airwires.length,1,"the pads no stroke joins still do");
  assert.deepEqual(inspect([...pads,stroke("h1","M",[[0,0],[4,0]])]).shorts.map(s=>s.nets.join()),["M,N"],"a stroke on another net's pad is a short");
  assert.deepEqual(C.islands(board([...pads,stray]),defs).map(g=>g.map(e=>e.id).join()),["a","b","h2"],"the strokes are copper of the islands a room copies");
  console.log("ok - a hatched pour's strokes join and short, and make no island of their own");
}
