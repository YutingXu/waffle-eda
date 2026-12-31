"use strict";
// Design rule check engine (WaffleRules.drc) and the DRC report (WaffleDRC.report).
const assert=require("node:assert/strict");
require("../../app/kernel/model/model.js");require("../../app/packages/pcb-editing/pcb-appearance.js");require("../../app/packages/connectivity/connectivity.js");require("../../app/shared/geometry-graphics/geometry.js");
const geometry = globalThis.WaffleGeometry;
let distanceCalls = null;
globalThis.WaffleGeometry = {...geometry,closestSegments(...points) {
  if (distanceCalls != null) distanceCalls++;
  return geometry.closestSegments(...points);
}};
require("../../app/packages/drc/rules.js");
globalThis.WaffleGeometry = geometry;
require("../../app/packages/drc/drc.js");require("../../app/packages/pcb-routing/length-tuning.js");require("../../app/packages/drc/parallel-segment.js");
const R=WaffleRules, scope=WaffleDesignQueryRecord.selector, defs=new Map();
const base=R.create();
const withRules=(f,set=base)=>{const c=JSON.parse(JSON.stringify(set));f(c);R.validate(c);return c;};
const rule=(type,name,props)=>({id:"t-"+name,type,name,comment:"",enabled:true,priority:1,scope:scope("all"),...(R.types[type].two?{scope2:scope("all")} : {}),...props});
const track=(id,net,points,width=.2,layer="Top")=>({kind:"track",id,net,points,width,layer});
const via=(id,net,x,y,diameter=.6,drill=.3)=>({kind:"via",id,net,x,y,diameter,drill,layer:"Multi"});
const pad=(id,net,x,y,w=1,h=1,shape="rect",layer="Top",drill=0)=>({kind:"pad",id,net,number:"1",x,y,w,h,shape,layer,drill});
const board=(items,extra={})=>({kind:"pcb",name:"Test",items,notes:[],...extra});
const run=(items,rules=base,options={},b={})=>R.drc(board(items,b),options.defs||defs,rules,options);
const of=(out,type)=>out.violations.filter(v=>v.type===type);
const close=(a,b)=>assert.ok(Math.abs(a-b)<1e-6,a+" differs from "+b);
const NETLESS=n=>n===1?"1 copper object without a net was checked for clearance against copper of a net.":n+" copper objects without a net were checked for clearance against copper of a net, not against each other.";

// Width: minimum and the new maximum.
let rules=withRules(c=>{c.list.find(r=>r.type==="width").max=.5;});
let out=run([track("thin","A",[[0,0],[5,0]],.1),track("wide","B",[[0,5],[5,5]],.6),track("ok","C",[[0,9],[5,9]],.3)],rules);
assert.deepEqual(of(out,"width").map(v=>[v.id,v.limit,v.actual,v.required]),[["thin","min",.1,.15],["wide","max",.6,.5]]);
assert.ok(of(out,"width").every(v=>v.at&&v.ruleName==="Width"));

// A land as narrow as its hole but longer is copper at its ends: a track of another net there is a short, one of its own joins it.
{
  const long=pad("long","A",0,0,3,1,"oval","Multi",1),across=(net,x=1.3)=>track("t",net,[[x,0],[x,4]]),kinds=(...items)=>run(items).violations.map(v=>v.type);
  for(const land of [long,{...long,slotLength:2}])assert.deepEqual(["clearance","short"].map(t=>kinds(land,across("B")).includes(t)),[true,true]);
  assert.ok(!kinds({...long,slotLength:3},across("B",1.75)).includes("short")&&!kinds({...long,plated:false},across("B")).includes("short"),"no copper is left of a land its hole takes");
  assert.ok(kinds(long,pad("far","A",1.3,4)).includes("unrouted")&&!kinds(long,across("A"),pad("far","A",1.3,4)).includes("unrouted"));
}

// Routing via style, hole size and annular ring.
rules=withRules(c=>{Object.assign(c.list.find(r=>r.type==="viaStyle"),{diameterMin:.5,diameterMax:1,holeMin:.25,holeMax:.5});
  Object.assign(c.list.find(r=>r.type==="annularRing"),{min:.15});Object.assign(c.list.find(r=>r.type==="holeSize"),{min:.2,max:3});});
out=run([via("v1","A",0,0,.45,.3),via("v2","B",5,0,1.2,.6),via("v3","C",10,0,.8,.4),pad("h","",20,0,3.5,3.5,"round","Multi",3.5),pad("th","D",30,0,1,1,"round","Multi",.8)],rules);
assert.deepEqual(of(out,"viaStyle").map(v=>[v.id,v.what,v.limit]).sort(),[["v1","Via diameter","min"],["v2","Via diameter","max"],["v2","Via hole","max"]]);
assert.deepEqual(of(out,"holeSize").map(v=>[v.id,v.actual]),[["h",3.5]]);
assert.deepEqual(of(out,"annularRing").map(v=>v.id).sort(),["th","v1"]);
close(of(out,"annularRing").find(v=>v.id==="th").actual,.1);

{
  const slot={...pad("slot","A",0,0,2,2,"rect","Multi",.8),slotLength:2.2,plated:true};
  const ringOf=pad=>of(run([pad],base,{types:["annularRing"]}),"annularRing");
  close(ringOf(slot)[0]?.actual,0);
  close(ringOf({...slot,slotLength:1.9})[0]?.actual,.05);
  assert.equal(ringOf({...slot,slotLength:1.4}).length,0);
  const turned={...slot,w:1.9,h:2.8,slotLength:1.8};
  close(ringOf(turned)[0]?.actual,.05);
  assert.equal(ringOf({...turned,slotAngle:90}).length,0);
}

// Hole to hole clearance ignores nets; pairs are reported once.
out=run([via("a","A",0,0),via("b","A",.5,0),via("c","B",5,0)]);
assert.deepEqual(of(out,"holeToHole").map(v=>[v.id,v.otherId]),[["a","b"]]);
close(of(out,"holeToHole")[0].actual,.2);

{
  const blind=(id,x,from,to)=>({...via(id,"N",x,0,.6,.3),fromLayer:from,toLayer:to});
  out=run([blind("va",0,"Top","Inner 1"),blind("vb",.5,"Inner 1","Inner 2")]);
  assert.equal(of(out,"holeToHole").length,1);
  close(of(out,"holeToHole")[0].actual,.2);
  out=run([blind("va",0,"Top","Inner 1"),blind("vb",.5,"Inner 2","Inner 3")]);
  assert.equal(of(out,"holeToHole").length,0,"disjoint spans do not share a hole spacing rule");
}

{
  const drill=via("v","A",0,0,1.6,1), probe=x=>pad("p","B",x,0,.2,.2,"round");
  const check=x=>run([drill,probe(x)],base,{types:["clearance","short"]});
  assert.equal(of(check(0),"short").length,0);
  assert.equal(of(check(0),"clearance").length,0,"a centred pad has a 0.4 mm gap to the drill wall");
  close(of(check(.3),"clearance")[0]?.actual,.1);
  close(of(check(.46),"clearance")[0]?.actual,0);
  assert.equal(of(check(.46),"short").length,1);
}
{
  // A slotted pad's drill is void like a via's bore: copper inside the slot is measured to the wall.
  const slot={...pad("slot","A",0,0,7,3,"rect","Multi",2),slotLength:5,plated:true}, probe=(x,y=0)=>pad("p","B",x,y,.2,.2,"round");
  const check=(x,y)=>run([slot,probe(x,y)],withRules(c=>{c.list.find(r=>r.type==="clearance").gap=1;}),{types:["clearance","short"]});
  close(of(check(1.2),"clearance")[0]?.actual,.9);
  assert.equal(of(check(1.2),"short").length,0);
  close(of(check(-2.2),"clearance")[0]?.actual,.2,"the end cap");
  close(of(check(1.2,.5),"clearance")[0]?.actual,.4);
  close(of(check(1.2,.95),"clearance")[0]?.actual,0);
  assert.equal(of(check(1.2,.95),"short").length,1,"crossing the wall contacts the land");
  const custom={...slot,shape:"custom",poly:[[-3.5,-1.5],[3.5,-1.5],[3.5,1.5],[0,1.2],[-3.5,1.5]]};
  assert.ok(R.kit.extract(board([custom]),defs).copper[0].pieces,"a concave land is convex pieces");
  close(of(run([custom,probe(1.2)],withRules(c=>{c.list.find(r=>r.type==="clearance").gap=1;}),{types:["clearance"]}),"clearance")[0]?.actual,.9,"custom land pieces");
}
{
  // An unplated land keeps its pad's net on every copper layer, with no barrel joining them (connectivity.js):
  // DRC clearance, the short check and connectivity agree. A GND mounting hole: 6 mm land, 3.2 mm drill.
  const mh={...pad("mh","GND",0,0,6,6,"round","Multi",3.2),plated:false}, at=(net,y,layer)=>track("t"+(layer||""),net,[[-5,y],[5,y]],.2,layer);
  const check=items=>run(items,base,{types:["clearance","short"]});
  assert.deepEqual(check([mh,at("GND",2.5)]).violations,[],"its own net touches it");
  let out=check([mh,at("VCC",2.5)]);
  close(of(out,"clearance")[0]?.actual,0);
  assert.deepEqual(of(out,"short").map(v=>v.detail),["Short circuit between nets GND, VCC"],"crossing the ring is a short");
  out=check([mh,at("VCC",3.15)]);
  close(of(out,"clearance")[0]?.actual,.05);assert.equal(of(out,"short").length,0);
  assert.ok(!out.notes.some(n=>/without a net/.test(n)),"a netted land is checked");
  close(of(check([mh,at("VCC",3.15,"Bottom")]),"clearance")[0]?.actual,.05,"the bottom land too");
  // A footprint's mounting hole takes its pin's net.
  const lib=new Map([["MH",{id:"MH",footprint:{pads:[{number:"1",x:0,y:0,w:6,h:6,shape:"round",layer:"Multi",drill:3.2,plated:false}],shapes:[]}}]]);
  const part={id:"p",kind:"part",def:"MH",ref:"H1",x:0,y:0,pinNets:{"1":"GND"}};
  out=run([part,at("VCC",2.5)],base,{types:["clearance","short"],defs:lib});
  assert.deepEqual(out.violations.map(v=>v.type).sort(),["clearance","short"]);
  assert.deepEqual(run([part,at("GND",2.5)],base,{types:["clearance","short"],defs:lib}).violations,[]);
  // The query geometry (physical extraction) carries the net too.
  assert.deepEqual(R.kit.extract(board([mh]),defs,{physical:true}).copper.map(f=>f.net),["GND"]);
  // With no net the land is copper all the same: a net touching it breaks the clearance (not a short),
  // and a land bridging two nets is a short.
  const bare={...mh,net:""};
  out=check([bare,at("B",2.5)]);
  assert.deepEqual(out.violations.map(v=>[v.type,v.actual]),[["clearance",0]]);
  assert.ok(out.notes.includes(NETLESS(1)),"the land is reported as netless copper checked against the nets");
  assert.equal(of(run([bare,at("B",2.5),track("u","C",[[0,-5],[0,-2.5]])],base,{types:["short"]}),"short").length,1);
  assert.equal(of(check([bare,at("B",2.5),at("C",2.5,"Bottom")]),"short").length,0,"no barrel joins the top and bottom lands");
  assert.equal(of(check([{...mh,plated:true},at("VCC",2.5)]),"short").length,1,"a plated land as well");
}

{
  require("../../app/kernel/geometry/board-shape-core.js");
  const outer=[[0,0],[10,0],[10,10],[0,10]], hole=[[8,2],[2,2],[2,8],[8,8]];
  const contour=points=>points.map((a,i)=>({kind:"line",a,b:points[(i+1)%points.length]}));
  const fill={id:"fill",kind:"graphic",net:"A",layer:"Top",fill:true,points:outer,
    regionShape:{version:1,sig:WaffleBoardShape.signature(outer),contour:contour(outer),cutouts:[contour(hole)]}};
  const check=x=>run([fill,pad("in","B",x,5,.4,.4,"round")],base,{types:["clearance","short"]});
  assert.equal(of(check(5),"short").length,0);
  assert.equal(of(check(5),"clearance").length,0,"clearance is measured to the rim of the open cutout");
  close(of(check(2.3),"clearance")[0]?.actual,.1);
  close(of(check(2.1),"clearance")[0]?.actual,0);
  assert.equal(of(check(2.1),"short").length,1);
  const box=(x,y,X,Y)=>[[x,y],[X,y],[X,Y],[x,Y]];
  const among=(holes,x,y=5)=>{
    const cut={...fill,regionShape:{...fill.regionShape,cutouts:holes.map(contour)}};
    return run([cut,pad("in","B",x,y,.4,.4,"round")],base,{types:["clearance","short"]});
  };
  for(const [x,y] of [[5,5],[4,5],[7.5,4],[-1.5,5]])
    assert.deepEqual(among([hole,box(4,4,6,6),box(7,3,9,5),box(-2,4,1,6)],x,y).violations,[],"cutouts that meet leave no copper at "+[x,y]);
  close(of(among([box(-2,4,1,6)],.7),"clearance")[0]?.actual,.1);
  for(const x of [2,8])assert.equal(of(among([box(4,-1,6,11)],x),"short").length,1,"both pieces of a divided region are copper");
  assert.deepEqual(among([box(-1,-1,11,11)],5).violations,[],"a cutout over the whole region leaves nothing");
}
// Routing layers.
rules=withRules(c=>{c.list.find(r=>r.type==="routingLayers").excluded=["Bottom"];});
assert.deepEqual(of(run([track("t1","A",[[0,0],[1,0]],.2,"Bottom"),track("t2","A",[[0,2],[1,2]])],rules),"routingLayers").map(v=>v.id),["t1"]);

// Clearance with oval pads (obround capsules) and octagons.
out=run([pad("o","A",0,0,2,1,"oval"),track("t","B",[[-1,.65],[1,.65]],.2)]);
close(of(out,"clearance")[0].actual,.05);
assert.equal(of(run([pad("o","A",0,0,2,1,"oval"),track("t","B",[[1.25,-2],[1.25,2]],.2)]),"clearance").length,1,"capsule end cap");
assert.equal(of(run([pad("o","A",0,0,2,1,"oval"),track("t","B",[[1.4,-2],[1.4,2]],.2)]),"clearance").length,0);

// An arc track is measured along its arc, not along the chords it is held as (up to 1 um from it): a gap at the limit
// passes on both sides of the arc, one 0.5 um short of it is found on both, and so is a pair's gap between two arcs.
{
  const arcTrack=(id,net,r,width=.2)=>{const arc={kind:"arc",c:[20,20],r,start:0,end:90,ccw:true};return {...track(id,net,Waffle.arcProjection(arc),width),arc};};
  const at=(net,r,angle)=>{const [x,y]=Waffle.arcPoint({c:[20,20],r},angle);return via("v",net,x,y);};
  const only=withRules(c=>{for(const r of c.list)r.enabled=r.type==="clearance";});
  for(const r of [1,4,30])for(const side of [-1,1])for(let k=0;k<12;k++){
    const found=gap=>of(run([arcTrack("a","A",r),at("B",r+side*(.1+gap+.3),41+k*.37)],only),"clearance");
    assert.equal(found(.2).length,0,"a via at the limit beside an arc of radius "+r);
    const [short,...more]=found(.1995);
    assert.ok(short&&!more.length,"a via 0.5 um too close to an arc of radius "+r);assert.ok(Math.abs(short.actual-.1995)<=.001);
  }
  for(const [gap,count] of [[.2,0],[.1995,1]])
    assert.equal(of(run([arcTrack("a","A",3),arcTrack("b","B",3.2+gap)],only),"clearance").length,count,"two arcs "+gap+" mm apart");
  const paired=withRules(c=>{c.diffPairs=[{name:"D",positive:"A",negative:"B"}];for(const r of c.list)r.enabled=r.type==="diffPairsRouting";
    Object.assign(c.list.find(r=>r.type==="diffPairsRouting"),{gapMin:.2,gapPreferred:.2,maxUncoupled:null});});
  for(const [gap,count] of [[.2,0],[.1995,1]])
    assert.equal(of(run([arcTrack("a","A",3),arcTrack("b","B",3.2+gap)],paired),"diffPairsRouting").length,count,"a pair of arcs "+gap+" mm apart");
}

// Short-circuit and un-routed nets reuse the connectivity graph.
out=run([track("s1","A",[[0,0],[2,0]]),track("s2","B",[[1,-1],[1,1]]),pad("p1","C",10,0),pad("p2","C",14,0)]);
assert.equal(of(out,"short").length,1);assert.match(of(out,"short")[0].detail,/A, B/);
assert.deepEqual(of(out,"unrouted").map(v=>[v.actual,v.title.startsWith("Net C")]),[[4,true]]);
rules=withRules(c=>{c.list.find(r=>r.type==="short").allowed=true;});
assert.equal(of(run([track("s1","A",[[0,0],[2,0]]),track("s2","B",[[1,-1],[1,1]])],rules),"short").length,0,"Allow short circuit");
let calls=0;const conn={shorts:[],airwires:[]};
run([pad("p1","C",10,0)],base,{connections:()=>{calls++;return conn;}});assert.equal(calls,1,"connections callback");
assert.equal(calls,1);run([pad("p1","C",10,0)],base,{connections:()=>{calls++;return conn;},types:["clearance"]});assert.equal(calls,1,"lazy");

// Silk to solder mask and silk to silk.
const fp={id:"F",footprint:{pads:[{x:0,y:0,w:1,h:1,number:"1",shape:"rect"}],shapes:[
  {kind:"path",points:[[-1,.6],[1,.6]],width:.1,style:"silk"},{kind:"circle",x:3,y:0,r:.5,width:.1,style:"silk"},{kind:"text",x:0,y:2,text:"U1",style:"silk"}]}};
const lib=new Map([["F",fp]]),part=(id,x,y,layer)=>({kind:"part",id,ref:id,def:"F",x,y,angle:0,pinNets:{"1":"N"+id},...(layer?{layer}:{})});
out=run([part("U1",0,0)],base,{defs:lib});
const mask=of(out,"silkToMask");assert.equal(mask.length,1);
close(mask[0].actual,0);assert.equal(mask[0].required,.1);assert.ok(out.notes.some(n=>/overlay text/.test(n)));
out=run([part("U1",0,0,"Bottom"),{kind:"graphic",id:"g",layer:"Silk",points:[[-1,.6],[1,.6]],width:.1}],base,{defs:lib});
assert.deepEqual(of(out,"silkToMask").map(v=>v.id),["U1"],"bottom overlay meets the bottom pad; the top line has no top opening");
out=run([part("U1",0,0),part("U2",0,1.15)],base,{defs:lib});
assert.deepEqual(of(out,"silkToSilk").map(v=>[v.id,v.otherId].sort()),[["U1","U2"]]);
close(of(out,"silkToSilk")[0].actual,.05);
assert.equal(of(run([{kind:"graphic",id:"g1",layer:"Silk",points:[[0,0],[1,0]],width:.1},{kind:"graphic",id:"g2",layer:"Silk",points:[[1,0],[1,1]],width:.1}]),"silkToSilk").length,0,"free lines may touch");
{
  // A filled overlay graphic is ink over its whole area, convex or not; an exact region's cutout is not ink.
  const ink=(points,extra)=>({kind:"graphic",id:"ink",layer:"Silk",fill:true,closed:true,width:0,points,...extra});
  const inside=(graphic,x=2,y=2)=>of(run([pad("p","N",x,y),graphic],base,{types:["silkToMask"]}),"silkToMask");
  const square=[[0,0],[10,0],[10,10],[0,10]],ell=[[0,0],[10,0],[10,4],[4,4],[4,10],[0,10]];
  assert.equal(inside(ink(square)).length,1,"a pad under a filled square");
  assert.deepEqual(inside(ink(ell)).map(v=>v.actual),[0],"a pad deep inside a filled L");
  assert.equal(inside(ink(ell),7,7).length,0,"a pad in the L's notch");
  const hole=[[7,7],[3,7],[3,3],[7,3]],contour=points=>points.map((a,i)=>({kind:"line",a,b:points[(i+1)%points.length]}));
  const ring=ink(square,{regionShape:{version:1,sig:WaffleBoardShape.signature(square),contour:contour(square),cutouts:[contour(hole)]}});
  assert.equal(inside(ring,5,5).length,0,"a pad in an open cutout of the region");
  assert.deepEqual(inside(ring,1.2,5).map(v=>v.actual),[0],"a pad under the region's rim");
  const silk=out=>of(out,"silkToSilk").map(v=>[v.id,v.otherId,v.actual]);
  assert.deepEqual(silk(run([part("U1",2,2),part("U2",1,8),ink(ell)],base,{defs:lib,types:["silkToSilk"]})),
    [["U1","ink",0],["U1","ink",0],["U2","ink",0],["U2","ink",0]],"parts' overlay deep inside each arm of a free filled L");
  // A custom pad's mask opening is its expanded outline, not its land's pieces.
  const openings=withRules(c=>{Object.assign(c.list.find(r=>r.type==="silkToMask"),{gap:.1,exposedCopper:false});});
  const custom={...pad("c","N",0,0,2,2,"custom"),poly:[[-1,-1],[1,-1],[1,0],[0,0],[0,1],[-1,1]],maskExpansion:.5};
  const cross={kind:"graphic",id:"cross",layer:"Silk",points:[[.5,-1.3],[.5,-1.8]],width:0};
  assert.deepEqual(of(run([custom,cross],openings,{types:["silkToMask"]}),"silkToMask").map(v=>v.actual),[0],"overlay across a custom pad's mask opening");
  // A non-convex opening is measured as its convex pieces, in every mode: overlay wholly inside an arm
  // of an L-shaped opening touches it, and overlay in its notch does not.
  const L={...pad("L","N",0,0,2,2,"custom"),poly:[[-1,-1],[1,-1],[1,0],[0,0],[0,1],[-1,1]],maskExpansion:.05};
  const mode=exposedCopper=>withRules(c=>{const r=c.list.find(r=>r.type==="silkToMask");r.gap=.1;if(exposedCopper==null)delete r.exposedCopper;else r.exposedCopper=exposedCopper;});
  const line=(id,a,b)=>({kind:"graphic",id,layer:"Silk",points:[a,b],width:0});
  for(const m of [false,true,null]){
    assert.deepEqual(of(run([L,line("arm",[-.5,.6],[-.5,.4])],mode(m),{types:["silkToMask"]}),"silkToMask").map(v=>v.actual),[0],"overlay inside an arm, exposedCopper "+m);
    assert.deepEqual(of(run([L,line("notch",[.7,.7],[.8,.8])],mode(m),{types:["silkToMask"]}),"silkToMask"),[],"overlay in the notch, exposedCopper "+m);
  }
  // A placed custom pad's opening is mirrored, turned and flipped as the land and the fabricated mask
  // are. Overlay in the arm of a mirrored part's L is found; the other side of the pad is the notch.
  // J: an L with arms of unequal width, so no mirror or turn of it equals another.
  const J=[[-1,-1],[1,-1],[1,-.5],[0,-.5],[0,1],[-1,1]],landOf=(poly,angle=0)=>({pads:[{number:"1",x:.4,y:.2,angle,w:2,h:2,shape:"custom",drill:0,poly,maskExpansion:.05}],shapes:[]});
  const lFp=new Map([["LFP",{id:"LFP",footprint:landOf(L.poly)}],["JFP",{id:"JFP",footprint:landOf(J,20)}]]);
  const lPart=extra=>({kind:"part",id:"P",ref:"P",def:"LFP",x:0,y:0,angle:0,pinNets:{"1":"N"},...extra});
  const dot=(id,[x,y],layer="Silk")=>({kind:"graphic",id,layer,points:[[x-.0002,y],[x+.0002,y]],width:0});
  const lHits=(part,at,layer)=>of(run([part,dot("d",at,layer)],mode(false),{types:["silkToMask"],defs:lFp}),"silkToMask").length;
  assert.deepEqual([lHits(lPart({mirror:true}),[.5,.5]),lHits(lPart({mirror:true}),[-.6,.6])],[1,0],"a mirrored part: the arm is on the right, the notch on the left");
  const flipped=lPart({layer:"Bottom",mirror:true});
  assert.deepEqual([lHits(flipped,[.5,.5],"Bottom silk"),lHits(flipped,[-.6,.6],"Bottom silk"),lHits(flipped,[.5,.5])],[1,0,0],"a part flipped to the bottom: its opening is on the bottom mask, mirrored");
  assert.deepEqual([lHits(lPart({mirror:true,angle:90}),[.5,-.5]),lHits(lPart({mirror:true,angle:90}),[-.6,-.6])],[1,0],"mirrored, then turned");
  // The invariant: for custom pads in each placement, the DRC opening (overlay found at a gap of 0.001)
  // and the fabricated mask flash (WaffleMaskOpenings.collect) agree at sampled points away from the edge.
  if(!globalThis.WaffleMaskOpenings)require("../../app/kernel/geometry/mask-openings.js");
  const inRing=(q,ring)=>{let c=false;for(let i=0,j=ring.length-1;i<ring.length;j=i++){const [xi,yi]=ring[i],[xj,yj]=ring[j];if((yi>q[1])!==(yj>q[1])&&q[0]<(xj-xi)*(q[1]-yi)/(yj-yi)+xi)c=!c;}return c;};
  const toEdge=(q,ring)=>Math.min(...ring.map((a,i)=>{const b=ring[(i+1)%ring.length],dx=b[0]-a[0],dy=b[1]-a[1],t=Math.max(0,Math.min(1,((q[0]-a[0])*dx+(q[1]-a[1])*dy)/(dx*dx+dy*dy||1)));return Math.hypot(q[0]-a[0]-t*dx,q[1]-a[1]-t*dy);}));
  const fine=withRules(c=>{const r=c.list.find(r=>r.type==="silkToMask");r.gap=.001;r.exposedCopper=false;});
  let seed=12345;const rnd=()=>(seed=(seed*1103515245+12345)%2147483648)/2147483648;
  const U=[[-1,-1],[1,-1],[1,1],[.5,1],[.5,-.5],[-.5,-.5],[-.5,1],[-1,1]];
  const placements=[["free pad",{...L,id:"F"}],["free pad turned 30",{...L,id:"F",angle:30}],["free bottom pad",{...L,id:"F",layer:"Bottom"}],["free U",{...L,id:"F",poly:U,maskExpansion:.1}],["free J turned 30",{...L,id:"F",poly:J,angle:30}],
    ...[["",{}],["turned 45",{angle:45}],["flipped, turned 30",{angle:30,layer:"Bottom",mirror:true}],["mirrored",{mirror:true}],["mirrored, turned 45",{mirror:true,angle:45}],["mirrored, turned 120",{mirror:true,angle:120}]]
      .map(([how,extra])=>["J part "+how,lPart({def:"JFP",x:3,y:-2,...extra})])];
  for(const [name,item] of placements){
    const flashes=[];
    WaffleMaskOpenings.collect({item,doc:board([item]),project:null,defs:lFp,defaults:{},layers:[{kind:"copper",name:"Top"},{kind:"copper",name:"Bottom"}],nominal(){},emit(m,role,layer,f){if(role==="mask")flashes.push([layer,f]);}});
    assert.equal(flashes.length,1,name);
    const [maskLayer,f]=flashes[0],silkLayer=maskLayer==="Top mask"?"Silk":"Bottom silk";
    const rings=f.aperture.map(a=>WaffleGeometryCurves.flatten(a.outer,.0002).slice(0,-1).map(q=>Waffle.world(q,{x:f.at[0],y:f.at[1],angle:f.clockwiseDegrees,mirror:f.mirrorLocalX})));
    const xs=rings.flat().map(q=>q[0]),ys=rings.flat().map(q=>q[1]),dots=[],inside=[];
    while(dots.length<300){
      const q=[Math.min(...xs)-.05+rnd()*(Math.max(...xs)-Math.min(...xs)+.1),Math.min(...ys)-.05+rnd()*(Math.max(...ys)-Math.min(...ys)+.1)];
      if(Math.min(...rings.map(r=>toEdge(q,r)))<.003)continue;
      dots.push(dot("d"+dots.length,q,silkLayer));if(rings.some(r=>inRing(q,r)))inside.push("d"+(dots.length-1));
    }
    const found=of(run([item,...dots],fine,{types:["silkToMask"],defs:lFp}),"silkToMask").map(v=>v.id);
    assert.ok(inside.length>50&&inside.length<250,name+": both sides sampled");
    assert.deepEqual(found.sort(),inside.sort(),name+": the DRC opening is the fabricated mask opening");
  }
  // The legacy measurement offsets the land by the expansion: the search reaches gap + expansion.
  const wide={...L,maskExpansion:.3};
  const legacy=of(run([wide,line("below",[-.5,-1.35],[.5,-1.35])],mode(null),{types:["silkToMask"]}),"silkToMask");
  assert.equal(legacy.length,1,"legacy: 0.35 from the copper, 0.05 past the expanded outline");close(legacy[0].actual,.05);
  // An exact overlay region's outer edges are grown by half its width; its cutouts are placed by the part.
  const sq=[[0,0],[10,0],[10,10],[0,10]],hl=[[7,7],[3,7],[3,3],[7,3]],cont=points=>points.map((a,i)=>({kind:"line",a,b:points[(i+1)%points.length]}));
  const regionShape={version:1,sig:WaffleBoardShape.signature(sq),contour:cont(sq),cutouts:[cont(hl)]};
  const near=of(run([{...pad("q","N",-.75,5),maskExpansion:0},{kind:"graphic",id:"rim",layer:"Silk",fill:true,closed:true,width:.4,points:sq,regionShape}],mode(false),{types:["silkToMask"]}),"silkToMask");
  assert.equal(near.length,1,"a pad 0.25 from the region, whose 0.4 mm outline reaches 0.2 toward it");close(near[0].actual,.05);
  const ringLib=new Map([["RING",{id:"RING",footprint:{pads:[],shapes:[{kind:"path",points:sq,fill:true,closed:true,width:0,style:"silk",regionShape}]}}]]);
  const placed={kind:"part",id:"R1",ref:"R1",def:"RING",x:20,y:0,angle:0,pinNets:{}};
  assert.deepEqual(of(run([placed,{...pad("h","N",25,5),maskExpansion:0}],mode(false),{types:["silkToMask"],defs:ringLib}),"silkToMask"),[],"a pad in the placed part's cutout");
  assert.equal(of(run([placed,{...pad("h","N",21.2,5),maskExpansion:0}],mode(false),{types:["silkToMask"],defs:ringLib}),"silkToMask").length,1,"a pad under the placed part's rim");
}
{
  // The broad phase visits only pairs a check can measure: never two of one role or of one owner.
  const comb=(id,x,y)=>({kind:"graphic",id,layer:"Silk",width:.1,points:Array.from({length:11},(_,k)=>[x+k*.2,y+k%2*.1])});
  let out=run([pad("p","N",1,0),comb("a",0,.65),comb("b",0,-1.2)],base,{types:["silkToMask"]});
  assert.deepEqual(of(out,"silkToMask").map(v=>v.id),["a"]);
  assert.ok(out.stats.candidates>0&&out.stats.candidates<=20,"silk to mask: overlay segments against the one opening, "+out.stats.candidates);
  const outline={id:"O",footprint:{pads:[],shapes:[{kind:"path",points:Array.from({length:11},(_,k)=>[k*.2,k%2*.1]),width:.1,style:"silk"}]}};
  out=run([{kind:"part",id:"U1",ref:"U1",def:"O",x:0,y:0,angle:0},{kind:"part",id:"U2",ref:"U2",def:"O",x:0,y:5,angle:0}],base,{defs:new Map([["O",outline]]),types:["silkToSilk"]});
  assert.equal(out.stats.candidates,0,"silk to silk: no pair within one part's overlay");
  const edge=withRules(c=>{c.list.push(rule("boardOutlineClearance","Edge",{gap:.3}));});
  out=run([track("t","A",[[1,.2],[3,.2]]),track("u","B",[[1,.5],[3,.5]])],edge,{types:["boardOutlineClearance"]},{outline:[[0,0],[10,0],[10,10],[0,10]]});
  assert.deepEqual(of(out,"boardOutlineClearance").map(v=>v.id),["t"]);
  assert.ok(out.stats.candidates>0&&out.stats.candidates<=8,"board edge: copper against the outline's four edges, "+out.stats.candidates);
  const holes=withRules(c=>{c.list.find(r=>r.type==="clearance").objects={"track-hole":.4};});
  out=run([via("v","A",0,0),track("w","B",[[-1,.45],[1,.45]]),track("x","C",[[-1,.75],[1,.75]])],holes,{types:["clearance"]});
  assert.deepEqual(of(out,"clearance").filter(v=>v.what==="Hole clearance").map(v=>v.otherId),["w"]);
}
{
  // A rule type whose scopes read only what a subject key holds (net, class, kind, layer, component
  // class) answers once per pair of keys; a scope that reads anything else is asked every time.
  const counted=compiled=>{let calls=0;for(const r of Object.values(compiled.byType).flat())for(const k of ["m1","m2"])if(r[k]){const f=r[k];r[k]=o=>(calls++,f(o));}return ()=>calls;};
  const keyed=withRules(c=>{c.netClasses={HV:["A","B"]};c.list.find(r=>r.type==="clearance").priority=2;c.list.push(rule("clearance","HV",{gap:.5,scope:scope("netclass","HV"),scope2:{languageVersion:1,source:"track on layer 'Top'"}}));});
  let C=R.kit.compile(R.migrate(keyed),{doc:board([])}),calls=counted(C);
  const at=(id,net,layer="Top",width=.2)=>({kind:"track",id,net,layer,span:layer==="Top"?[0,0]:[127,127],width,item:{kind:"track",id,net,layer,width}});
  for(let i=0;i<50;i++){
    assert.equal(C.clearanceRule(at("a"+i,"A"),at("c"+i,"C")).name,"HV");
    assert.equal(C.clearanceRule(at("c"+i,"C"),at("a"+i,"B")).name,"HV","either way round");
    assert.equal(C.clearanceRule(at("a"+i,"A"),at("c"+i,"C","Bottom")).name,"Clearance","the layer is in the key");
    assert.equal(C.first("clearance",at("d"+i,"D")).name,"Clearance");
  }
  assert.ok(calls()<=24,"the keyed scopes ran "+calls()+" times for 200 answers");
  const measured=withRules(c=>{c.list.find(r=>r.type==="width").scope={languageVersion:1,source:"track where width < 0.3 mm"};});
  C=R.kit.compile(R.migrate(measured),{doc:board([])});calls=counted(C);
  for(let i=0;i<20;i++){
    assert.equal(C.first("width",at("t"+i,"A","Top",.2))?.name,"Width","a thin track");
    assert.equal(C.first("width",at("u"+i,"A","Top",.4)),null,"a wide track of the same net and layer");
  }
  assert.equal(calls(),40,"a scope that reads a track's width is asked for each track");
  // Scopes that read nothing (All) are not keyed: a key would cost more than the matcher it saves.
  C=R.kit.compile(R.migrate(base),{doc:board([])});calls=counted(C);
  for(let i=0;i<50;i++){assert.equal(C.first("width",at("t"+i,"A")).name,"Width");assert.equal(C.clearanceRule(at("a"+i,"A"),at("b"+i,"B")).name,"Clearance");}
  assert.equal(calls(),150,"All scopes are asked each time, as without the cache");
  // Subjects that share a key but differ in what an uncached scope reads: each is answered for itself.
  const lib=new Map([["res",{id:"res",kind:"part",name:"R",generic:{family:"resistor"},footprint:{pads:[]}}],["ic",{id:"ic",kind:"part",name:"IC",footprint:{pads:[]}}]]);
  for(const [source,yes,no] of [
    ["net where length > 50 mm",{kind:"net",name:"A",net:"A",length:60},{kind:"net",name:"A",net:"A",length:10}],
    ["pad on layer 'Bottom'",{kind:"pad",id:"p",net:"A",layer:"Top",drill:.3},{kind:"pad",id:"q",net:"A",layer:"Top",drill:0}],
    ["object on layer 'Silk'",{kind:"track",net:"A",layer:"Silk",span:[0,0]},{kind:"track",net:"A",layer:"Top",span:[0,0]}],
    ["via on layer 'Bottom'",{kind:"via",net:"A",layer:"Multi",span:[0,127]},{kind:"via",net:"A",layer:"Multi",span:[0,0]}],
    ["resistor",{kind:"part",def:"res",layer:"Top",span:[0,0]},{kind:"part",def:"ic",layer:"Top",span:[0,0]}]]){
    C=R.kit.compile(R.migrate(withRules(c=>{c.list.find(r=>r.type==="width").scope={languageVersion:1,source};})),{doc:board([]),defs:lib});
    assert.deepEqual([yes,no,yes].map(o=>C.first("width",o)?.name??null),["Width",null,"Width"],source);
  }
  // first(), either() and pair() keep separate answers: one pair key can answer differently to each.
  // Power↔Fast: a track of P against a track of P matches the first scope either way round (either),
  // but not the second scope (pair).
  const twoWays=withRules(c=>{c.netClasses={Power:["P"],Fast:["F"]};const t=c.list.find(r=>r.type==="clearance");
    c.list=[{...t,id:"fast-power",name:"fast-power",priority:1,scope:scope("netclass","Power"),scope2:scope("netclass","Fast"),gap:.4},{...t,id:"all",name:"all",priority:2}];});
  for(const order of [["pair","either"],["either","pair"]]){
    C=R.kit.compile(R.migrate(twoWays),{doc:board([])});
    const got=Object.fromEntries(order.map(q=>[q,C[q]("clearance",at("p1","P"),at("p2","P"))?.name]));
    assert.deepEqual(got,{pair:"all",either:"fast-power"},order.join(" then "));
  }
  // The key reads each net field as its reader does: a subject whose own net is unset (its item's is
  // set) is not the subject whose own net is set, for the netclass relation reads the subject's own.
  const own={kind:"track",id:"o",net:"A",layer:"Top",span:[0,0],item:{kind:"track",id:"o",net:"A",layer:"Top"}};
  const inherited={kind:"track",id:"i",layer:"Top",span:[0,0],item:{kind:"track",id:"i",net:"A",layer:"Top"}};
  const alone=o=>R.kit.compile(R.migrate(keyed),{doc:board([])}).first("clearance",o)?.name;
  assert.notEqual(alone(own),alone(inherited),"the two subjects have different answers");
  C=R.kit.compile(R.migrate(keyed),{doc:board([])});
  assert.deepEqual([C.first("clearance",own)?.name,C.first("clearance",inherited)?.name],[alone(own),alone(inherited)],"each is answered for itself on one compile");
  // An empty net is not an absent one: `net.name != "GND"` holds for "" and the query context reads an
  // absent net from the item. Each is answered for itself, whichever is asked first.
  const notGnd=withRules(c=>{const t=c.list.find(r=>r.type==="clearance");c.list=[{...t,id:"not-gnd",name:"not-gnd",priority:1,scope:{languageVersion:1,source:'object where net.name != "GND"'},scope2:{languageVersion:1,source:"object"},gap:.5},{...t,id:"all",name:"all",priority:2}];});
  const blank={net:"",layer:"Top",span:[0,0]},none={net:undefined,layer:"Top",span:[0,0]},ruleOf=o=>R.kit.compile(R.migrate(notGnd),{doc:board([])}).clearanceRule(o,o)?.name;
  assert.notEqual(ruleOf(blank),ruleOf(none),"an empty net and an absent one have different answers");
  for(const order of [[blank,none],[none,blank]]){
    C=R.kit.compile(R.migrate(notGnd),{doc:board([])});
    assert.deepEqual(order.map(o=>C.clearanceRule(o,o)?.name),order.map(ruleOf),"an empty and an absent net on one compile");
  }
  // A hasNet scope (the planner's field:hasNet) is cached: 50 answers ask its matcher once.
  C=R.kit.compile(R.migrate(withRules(c=>{c.list.find(r=>r.type==="width").scope={languageVersion:1,source:"track where hasNet"};})),{doc:board([])});calls=counted(C);
  for(let i=0;i<50;i++)assert.equal(C.first("width",at("h"+i,"A")).name,"Width");
  assert.equal(calls(),1,"hasNet is a keyed read");
  // A footprint's own pad pairs are skipped per pair, after the cached rule.
  C=R.kit.compile(R.migrate(withRules(c=>{c.list.find(r=>r.name==="Clearance").ignoreFootprintPadPairs=true;},keyed)),{doc:board([])});
  const pin=id=>({kind:"pad",ck:"pad",id,net:"A",layer:"Top",span:[0,0],component:"U1"});
  assert.equal(C.clearanceRule(pin("1"),pin("1")),null,"one pad of one footprint");
  assert.equal(C.clearanceRule(pin("1"),pin("2"))?.name,"Clearance","two pads of one footprint");
}
{
  // Every rule type declares what it reads (RULE_READS): object kinds ("*": any) and the features
  // beyond copper. Overlay features are extracted only when an active type or scope coverage reads them.
  for(const t of Object.keys(R.types))assert.ok(Array.isArray(R.types[t].reads)&&R.types[t].reads.length&&R.RULE_READS[t]===R.RULE_READS[t]&&R.RULE_READS[t].length,t+" declares its reads");
  assert.deepEqual(Object.keys(R.RULE_READS).sort(),Object.keys(R.types).sort());
  assert.deepEqual(Object.keys(R.types).filter(t=>R.RULE_READS[t].includes("silk")).sort(),["silkToMask","silkToSilk"]);
  const ink=(id,y)=>({kind:"graphic",id,layer:"Silk",width:.1,points:[[0,y],[3,y]]});
  const items=[ink("s1",5),track("t","A",[[0,0],[3,0]]),{kind:"graphic",id:"s2",layer:"Silk",width:.1,fill:true,points:[[5,5],[7,5],[7,7],[5,7]]},track("u","B",[[0,.5],[3,.5]]),via("v","A",5,0)];
  const full=R.kit.extract(board(items),defs),bare=R.kit.extract(board(items),defs,{silk:false});
  assert.equal(bare.silk.length,0);assert.ok(full.silk.length>0);
  assert.deepEqual(bare.copper.map(f=>[f.id,f.obj]),full.copper.map(f=>[f.id,f.obj]),"skipped overlay keeps every object number");
  assert.equal(bare.objects,full.objects);
  assert.equal(run(items,base,{types:["clearance"]}).stats.silk,0,"no active type reads overlay");
  assert.ok(run(items,base,{types:["silkToSilk"]}).stats.silk>0,"Silk To Silk reads it");
  const noSilkRules=withRules(c=>{for(const r of c.list)if(r.type==="silkToMask"||r.type==="silkToSilk")r.enabled=false;});
  assert.ok(run(items,noSilkRules).stats.silk>0,"a full run's scope coverage reads it");
  // Scope coverage: a rule whose scope matches only overlay matches something on a full run.
  const overlayOnly=withRules(c=>{c.list.push(rule("clearance","OverlayOnly",{priority:1,gap:.2,scope:{languageVersion:1,source:"object on layer 'Silk'"}}));},noSilkRules);
  const notes=run(items,overlayOnly).notes.filter(n=>/OverlayOnly/.test(n));
  assert.deepEqual(notes,[],"an overlay-only scope matches the overlay");
}
{
  // The local pass runs a type when the edited objects produce (now or before the edit) a feature it
  // reads: featuresOf names the overlay ink, legend ink and pad mask openings those objects produce.
  const F=items=>[...R.featuresOf(board(items),defs,items)].sort();
  const ink={kind:"graphic",id:"s",layer:"Silk",width:.1,points:[[0,0],[3,0]]};
  assert.deepEqual(F([track("t","A",[[0,0],[3,0]])]),[],"a track produces no overlay, legend or opening");
  assert.deepEqual(F([{...via("v","A",0,0),tent:{top:false,bottom:false}}]),[],"no check measures a via's mask opening");
  assert.deepEqual(F([ink]),["legend","silk"]);
  assert.deepEqual(F([{...ink,layer:"Mechanical 1"}]),[],"the same graphic on a mechanical layer");
  assert.deepEqual(F([pad("p","A",0,0)]),["openings"]);
  assert.deepEqual(F([{kind:"label",id:"l",x:0,y:0,text:"R1",size:1}]),["legend"],"a label is on the top overlay unless it names a layer");
  const types=["silkToMask","silkToSilk","clearance","acuteAngle"];
  assert.deepEqual(R.rulesReadingKinds(types,new Set(["track"]),new Set()),["clearance","acuteAngle"],"a track edit runs neither overlay type");
  assert.deepEqual(R.rulesReadingKinds(types,new Set(["via"]),new Set(["openings"])),["silkToMask","clearance"]);
  assert.deepEqual(R.rulesReadingKinds(types,new Set(["graphic"]),new Set(["silk"])),["silkToMask","silkToSilk","clearance"]);
  assert.deepEqual(R.rulesReadingKinds(types,new Set(["graphic"]),null),["silkToMask","silkToSilk","clearance"],"unknown features: every overlay type");
}
{
  // An engine built before split and owner (no pairSides) returns every pair: pairs() then runs its
  // own loop for a two-sided or owned broad phase, and it checks an engine's pairs before visiting any.
  const F=Array.from({length:600},(_,k)=>({k,box:[k%30*.3,Math.floor(k/30)*.3,k%30*.3+.4,Math.floor(k/30)*.3+.4]}));
  const owner=Uint32Array.from(F,f=>f.k>>2),visits=(split,own)=>{const out=[];R.kit.pairs(F,.1,(a,b)=>out.push(a.k,b.k),split,own);return out;};
  const saved=globalThis.WaffleEngine;
  const every=boxes=>{const n=boxes.length/4,out=[];for(let i=0;i<n;i++)for(let j=i+1;j<n;j++)if(!(boxes[4*j]-boxes[4*i+2]>.1||boxes[4*i]-boxes[4*j+2]>.1||boxes[4*j+1]-boxes[4*i+3]>.1||boxes[4*i+1]-boxes[4*j+3]>.1))out.push(i,j);return Uint32Array.from(out);};
  try{
    globalThis.WaffleEngine=null;
    const split=visits(250),owned=visits(null,owner),plain=visits();
    assert.ok(split.length&&split.every((k,n)=>n%2?k>=250:k<250)&&owned.length<plain.length);
    const asked=[];
    globalThis.WaffleEngine={gridPairs:(...args)=>{asked.push(args.length);return every(args[0]);}};
    assert.deepEqual(visits(250),split,"an engine without pairSides is not asked for two sides");
    assert.deepEqual(visits(null,owner),owned,"nor for owners");
    assert.deepEqual(asked,[],"the old engine is not called for them");
    visits();assert.deepEqual(asked,[3],"it still runs the one-list broad phase, with three arguments");
    globalThis.WaffleEngine={pairSides:true,gridPairs:boxes=>every(boxes)};
    assert.deepEqual(visits(250),split,"pairs across neither side are refused, and the loop runs");
    assert.deepEqual(visits(null,owner),owned,"pairs of one owner are refused");
  }finally{globalThis.WaffleEngine=saved;}
}

{
  // Parallel Segment takes the highest-priority rule whose scopes match, as every two-scope rule does;
  // that rule's layer setting then says whether the pair is checked (Altium: one rule per pair).
  const P=WaffleParallelSegment,b=board([track("Z","N1",[[0,5],[10,5]]),track("W","N2",[[0,5.1],[10,5.1]],.2,"Bottom"),track("P","N1",[[0,0],[10,0]]),track("Q","N2",[[0,.35],[10,.35]])]);
  const set=withRules(c=>{c.list.push(rule("parallelSegment","Same",{priority:1,gap:.25,limit:5,layers:"same",accumulate:false}),rule("parallelSegment","Broadside",{priority:2,gap:.25,limit:5,layers:"adjacent",accumulate:false}));});
  const hits=of(R.drc(b,defs,set,{types:["parallelSegment"]}),"parallelSegment");
  assert.deepEqual(hits.map(v=>[v.ruleName,v.relation]),[["Same","same"]],"the broadside pair's rule is Same, which checks one layer only");
  assert.ok(P.drc);
}

// Differential pairs: width, gap and uncoupled length; layer rows override.
const pairRules=(f=()=>{})=>withRules(c=>{
  c.diffPairs=[{name:"USB",positive:"USB_P",negative:"USB_N"}];
  Object.assign(c.list.find(r=>r.type==="diffPairsRouting"),{widthMin:.15,widthMax:.25,gapMin:.15,gapMax:.3,maxUncoupled:2});
  c.list.find(r=>r.type==="clearance").gap=.1;f(c);
});
const P=(y,x1=10,width=.2,layer="Top")=>track("p"+y+layer,"USB_P",[[0,y],[x1,y]],width,layer);
const N=(y,x1=10,width=.2,layer="Top")=>track("n"+y+layer,"USB_N",[[0,y],[x1,y]],width,layer);
out=run([P(0),N(.4)],pairRules());assert.equal(of(out,"diffPairsRouting").length,0,"coupled pair at 0.2 mm gap");
out=run([P(0),N(.3)],pairRules());
assert.deepEqual(of(out,"diffPairsRouting").map(v=>[v.what,v.limit]),[["Pair gap","min"]]);close(of(out,"diffPairsRouting")[0].actual,.1);
out=run([P(0,10,.1),N(.4)],pairRules());assert.deepEqual(of(out,"diffPairsRouting").map(v=>[v.what,v.actual]),[["Pair width",.1]]);
out=run([P(0,14),N(.4,10)],pairRules());
assert.deepEqual(of(out,"diffPairsRouting").map(v=>[v.what,v.limit,Math.round(v.actual*10)/10]),[["Uncoupled length","max",3.7]],"the first 0.3 mm past the end of N is still within the max gap");
out=run([P(0,0+10,.2,"Bottom"),N(.4,10,.2,"Bottom")],pairRules(c=>{c.list.find(r=>r.type==="diffPairsRouting").layers={Bottom:{gapMin:.25,gapMax:.5}};}));
assert.deepEqual(of(out,"diffPairsRouting").map(v=>[v.what,v.required]),[["Pair gap",.25]],"Bottom layer row");

{
  // The coupling scan's selector belongs to the positive segment. Profile outcomes
  // on the same layer may still vary by rigid/flex stack.
  const d=board([P(0),N(.3),N(.34),P(4,14),N(4.38),P(8,10,.2,"Bottom"),N(8.4,10,.2,"Bottom"),P(12,1,.2,"Inner 1")]);
  const check=(rules,inspect)=>{
    const compiled=R.compiled(d,{rules,defs}), first=compiled.first;
    let lookups=0;
    compiled.first=(type,o)=>{if(type==="diffPairsRouting")lookups++;return first(type,o);};
    const result=R.drc(d,defs,rules,{compiled,types:["diffPairsRouting"]});
    inspect(result);
    // Rule subjects differ by layer and substack. Repeated hits and misses share each lookup.
    assert.equal(lookups,4,"one differential-pair rule lookup per layer and substack");
  };
  const oldFlex=globalThis.WaffleRigidFlex, oldStack=globalThis.WaffleStackup;
  globalThis.WaffleRigidFlex={
    regionsResolved:()=>({split:false}),
    piecesAlong:(_d,[a,b])=>[{a,b,stack:a[1]<2?"rigid":"flex"}]
  };
  globalThis.WaffleStackup={profileValues:(_d,_profile,layer,_defs,stack)=>layer==="Top" ? {
    width:.2,minWidth:.15,maxWidth:.25,gap:.2,minGap:stack==="flex"?.25:.15,maxGap:.3,
    result:{delay:1,eeff:2}
  }:null};
  try {
    check(pairRules(c=>Object.assign(c.list.find(r=>r.type==="diffPairsRouting"),{
      impedanceProfile:"USB-profile",layers:{Bottom:{gapMin:.25,gapMax:.5}}
    })),result=>{
      const rows=result.violations;
      assert.deepEqual(rows.map(v=>[v.id,v.otherId,v.what,v.required]),[
        ["p0Top","n0.3Top","Pair gap",.15],
        ["p0Top","n0.34Top","Pair gap",.15],
        ["p4Top","n4.38Top","Pair gap",.25],
        ["p8Bottom","n8.4Bottom","Pair gap",.25],
        ["p4Top",undefined,"Uncoupled length",2]
      ]);
      const expected=[[0,.15,.1],[0,.17,.14],[0,4.19,.18],[0,8.2,.2]];
      for(const [i,v] of rows.slice(0,4).entries()){
        const [x,y,gap]=expected[i];
        close(v.at[0],x);close(v.at[1],y);close(v.actual,gap);
      }
      assert.ok(rows[4].actual>2,"uncoupled samples are still evaluated");
    });
    check(pairRules(c=>{
      c.list.find(r=>r.type==="diffPairsRouting").scope=WaffleDesignQueryRecord.create('object where net.name = "unmatched"');
    }),result=>{
      assert.equal(result.complete,true);
      assert.deepEqual(result.violations,[],"a missing rule stays missing across the negative segments");
    });
  } finally {
    globalThis.WaffleRigidFlex=oldFlex;
    globalThis.WaffleStackup=oldStack;
  }
}

{
  // The distance kernel can report zero from its rounded orientation test on
  // nearly collinear segments, even with disjoint endpoint bounds.
  const a=[[71294.24973390996,51860.52258138884], [403861.0626012087,174321.72587865655]], b=[[574038.9407146722,236986.39030705273], [969346.412923187,382550.6103255201]];
  assert.ok(a[1][0]+1<b[0][0], "the centerline bounds are disjoint");
  const closest=geometry.closestSegments(...a,...b), gap=Math.max(0,closest.d-.1-.1);
  const result=run([track("numeric-p","USB_P",a),track("numeric-n","USB_N",b)],
    pairRules(),{types:["diffPairsRouting"]});
  const gaps=of(result,"diffPairsRouting").filter(v=>v.what==="Pair gap");
  const expected=gap+R.kit.EPS<.15 ? [["numeric-p","numeric-n",gap,
    closest.pa.map((x,i)=>(x+closest.pb[i])/2)]] : [];
  assert.deepEqual(gaps.map(v=>[v.id,v.otherId,v.actual,v.at]),expected,
    "bounds rejection must agree with the shared segment distance");

  distanceCalls=0;
  try {
    run([P(0),N(20)],pairRules(),{types:["diffPairsRouting"]});
    assert.equal(distanceCalls,0,"disjoint differential-pair bounds skip the full distance calculation");
  } finally { distanceCalls=null; }
}


{
  // An overlapping mate on the other layer cannot hide the first uncovered sample.
  const differentLayer=track("parallel-bottom","USB_N",[[3,.4],[25,.4]],.2,"Bottom");
  const result=run([P(0,40),differentLayer,N(.4,3)],pairRules(),{types:["diffPairsRouting"]});
  const rows=of(result,"diffPairsRouting").filter(v=>v.what==="Uncoupled length");
  assert.deepEqual(rows.map(v=>v.id),["p0Top"],"only same-layer mates couple prescribed samples");
  close(rows[0].actual,36.6);
  close(rows[0].at[0],3.5);
  close(rows[0].at[1],0);
}

// Width holds the tracks of a pair as it holds any other. Only on a board with rules from Altium does a pair rule take the
// place of a Width rule that is as the source has it, or Waffle's default, as in Altium Designer, and only one that gives a
// width: a rule from Altium, or limits that are not Waffle's defaults, which every pair rule has. A Width rule made or changed
// in Waffle counts beside it. It depends on nothing else: every mode and choice of checks judges the same tracks by Width.
{
  const items=[P(0,10,.16),N(.4,10,.12),track("s","S",[[0,5],[5,5]],.12)],all=["n0.4Top","p0Top","s"],other=["s"];
  const stock=JSON.parse(JSON.stringify(base.list.find(r=>r.type==="diffPairsRouting"))),origin={kind:"import",tool:"Altium",board:"b",record:1};
  // from: the rules that came from Altium. pair: changes to Waffle's default pair rule; null for none. edit: changes to the
  // Width rule after the import.
  const check=(from,pair,options={},b={},edit=null)=>{
    const d={...board(items,b),id:"b"},project={name:"P",library:[],documents:[d]},rules=pairRules(c=>{
      Object.assign(c.list.find(r=>r.type==="width"),{id:"w",min:.2});c.list=c.list.filter(r=>r.type!=="diffPairsRouting");
      if(pair)c.list.push({...JSON.parse(JSON.stringify(stock)),priority:1,...pair,id:"dp"});});
    const w=rules.list.find(r=>r.id==="w"),limits=R.widthLimits(w);Object.assign(w,edit);
    R.store(d,project,rules,new Map(["w","dp"].map(id=>[id,{boards:["b"],...(from.includes(id)&&{origin:{...origin,...(id==="w"&&{limits})}})}])));
    const stored=R.stored(d,project),found=R.drc(d,defs,stored,{project,...options}).violations;
    return {width:found.filter(v=>v.type==="width").map(v=>v.id).sort(),pair:found.filter(v=>v.type==="diffPairsRouting").map(v=>[v.what,v.id]),
      route:R.resolver(d,stored,{project}).trackWidth({net:"USB_P",layer:"Top"})};
  };
  const modes=[[{},{}],[{checkMode:"online"},{}],[{checkMode:"all"},{}],[{types:["width"]},{}],[{},{ruleCheckSelection:{batch:["diffPairsRouting"],online:[]}}],
    [{checkMode:"online"},{ruleCheckSelection:{batch:[],online:["diffPairsRoutingDefaults"]}}]];
  const gives=[{widthMin:.15},{widthMin:.05},{widthMax:.5},{widthMax:null},{layers:{Top:{widthMin:.15}}}],
    none=[null,{},{gapMin:.12},{maxUncoupled:10},{name:"Pairs"},{comment:"Own"},{widthMin:0,widthMax:null},{layers:{Bottom:{widthMin:.15}}},{impedanceProfile:"gone",widthMin:.15},{enabled:false,widthMin:.15},{scope:scope("diffpair","OTHER"),widthMin:.15}];
  for(const [options,b] of modes){
    const at=x=>JSON.stringify([x,options,b]);
    for(const pair of [...gives,...none])assert.deepEqual(check([],pair,options,b).width,all,"no rule from Altium: "+at(pair));
    for(const pair of gives)assert.deepEqual(check(["w"],pair,options,b).width,other,"own width limits: "+at(pair));
    for(const pair of none)assert.deepEqual(check(["w"],pair,options,b).width,all,"no width given: "+at(pair));
    assert.deepEqual(check(["w","dp"],{},options,b).width,other,"a pair rule from Altium: "+at({}));
    assert.deepEqual(check(["w","dp"],{impedanceProfile:"gone"},options,b).width,all,"its profile is gone: "+at({}));
    assert.deepEqual(check(["dp"],{},options,b,{...JSON.parse(JSON.stringify(base.list.find(r=>r.type==="width"))),id:"w"}).width,other,"Waffle's default Width rule: "+at({}));
    assert.deepEqual(check(["dp"],{},options,b).width,all,"a Width rule made in Waffle: "+at({}));
    for(const edit of [{min:.18},{max:5},{layers:{Top:{widthMin:.2}}},{scope:scope("diffpair","USB")}])
      assert.deepEqual(check(["w","dp"],{},options,b,edit).width,edit.scope?all.slice(0,2):all,"a Width rule changed after the import: "+at(edit));
    for(const edit of [{name:"Tracks"},{comment:"Own"},{priority:3}])assert.deepEqual(check(["w","dp"],{},options,b,edit).width,other,"its limits are the source's: "+at(edit));
    assert.deepEqual(check(["dp"],{},options,b,{min:.05,max:.15}).width,["p0Top"],"its maximum too: "+at({}));
  }
  // The pair check itself is the same on every board, and the router and the editors take the limits the check holds.
  for(const from of [[],["w"],["w","dp"]])assert.deepEqual(check(from,{widthMin:.15}).pair,[["Pair width","n0.4Top"]]);
  const limits=(from,pair,edit)=>{const {min,preferred,max}=check(from,pair,{},{},edit).route;return [min,preferred,max];};
  assert.deepEqual([limits([],{widthMin:.12}),limits(["w"],{}),limits(["w"],{widthMin:.12})],[[.2,null,null],[.2,null,null],[.12,.15,.3]]);
  assert.deepEqual([limits(["dp"],{widthMin:.12}),limits(["w","dp"],{widthMin:.12},{min:.14,max:.2}),limits(["dp"],{widthMin:.12},{min:.05,max:.13})],[[.2,.2,.3],[.14,.15,.2],[.12,.13,.13]]);
  // No pair rule judges a track of no width.
  assert.deepEqual(run([P(0,10,0),N(.4)],pairRules()).violations.filter(v=>v.actual===0).map(v=>[v.type,v.id,v.actual]),[["width","p0Top",0]]);
}

// The two tracks of a pair on a board from Altium are always held apart: by the Clearance rule that governs them, else by the
// gap their pair rule states, else by Waffle's default clearance. Without a source rule nothing changes.
{
  const near=(edit,options={},b={},source=true)=>{
    const d={...board([P(0),N(.25)],b),id:"b"},project={name:"P",library:[],documents:[d]},rules=pairRules(c=>{
      const clearance=c.list.find(r=>r.type==="clearance");clearance.id="cl";clearance.scope=scope("net","GND");c.list.find(r=>r.type==="diffPairsRouting").id="dp";edit?.(c);});
    const origin={kind:"import",tool:"Altium",board:d.id,record:1};
    R.store(d,project,rules,new Map(["cl","dp"].map(id=>[id,{boards:[d.id],...(source&&{origin})}])));
    return R.drc(d,defs,R.stored(d,project),{project,...options}).violations.filter(v=>v.type==="clearance"||v.what==="Pair gap").map(v=>[v.what,v.required,+v.actual.toFixed(6)]);
  };
  const off={ruleCheckSelection:{batch:["diffPairsRoutingDefaults"],online:["diffPairsRouting"]}};
  const stated=[["Pair clearance",.15,.05]],stock=c=>{c.list[c.list.findIndex(r=>r.type==="diffPairsRouting")]={...JSON.parse(JSON.stringify(base.list.find(r=>r.type==="diffPairsRouting"))),priority:1};};
  for(const mode of ["batch","online","all"]){
    assert.deepEqual(near(null,{checkMode:mode},off),stated,mode);
    for(const selection of [off,{}])assert.deepEqual(near(stock,{checkMode:mode},selection),[["Pair clearance",.2,.05]],mode+", no pair rule of the board's own: one finding");
    assert.deepEqual(near(stock,{checkMode:mode},{ruleCheckSelection:{batch:["clearance"],online:["clearance"]}}).map(([what])=>what),mode==="all"?["Pair clearance"]:["Pair gap"],mode+", Clearance switched off");
    assert.deepEqual(near(c=>{c.list.find(r=>r.id==="cl").scope=scope("net","USB_P");},{checkMode:mode},off),[[undefined,.1,.05]],mode+", a Clearance rule");
    assert.deepEqual(near(null,{checkMode:mode},{},false),[["Pair gap",.15,.05]],mode+", rules made in Waffle");
  }
  assert.deepEqual(near(null,{types:["clearance"]}),stated);assert.deepEqual(near(null,{types:["width"]}),[]);
}

// The min gap of a pair rule from Altium guides routing: Clearance checks the space between the nets, as in Altium
// Designer. A rule made in Waffle keeps its check, and the uncoupled length is checked for both.
{
  const d={...board([P(0,14),N(.3)]),id:"b"},rules=pairRules(c=>{c.list.find(r=>r.type==="diffPairsRouting").id="dp";c.list.find(r=>r.type==="clearance").gap=.15;}),whats=origin=>{
    const project={name:"P",library:[],documents:[d]};
    R.store(d,project,rules,new Map([["dp",{boards:[d.id],...(origin&&{origin})}]]));
    return R.drc(d,defs,R.stored(d,project),{project}).violations.map(v=>v.what||v.type).sort();
  };
  assert.deepEqual(whats(),["Pair gap","Uncoupled length","clearance"]);
  assert.deepEqual(whats({kind:"import",tool:"Altium",board:d.id,record:1}),["Uncoupled length","clearance"]);
}

// Length and matched lengths, with via heights from the board thickness.
const hs=withRules(c=>{
  c.netClasses={Bus:["D0","D1","D2"]};c.diffPairs=[{name:"CLK",positive:"CLK_P",negative:"CLK_N"}];c.diffPairClasses={Clocks:["CLK"]};
  c.list.unshift(rule("length","BusLength",{scope:scope("netclass","Bus"),min:5,max:12}));
  c.list.unshift(rule("matchedLengths","BusMatch",{scope:scope("netclass","Bus"),tolerance:.5,withinPair:false,pairTolerance:.1}));
  c.list.unshift(rule("matchedLengths","ClockMatch",{scope:scope("diffpairclass","Clocks"),tolerance:5,withinPair:true,pairTolerance:.1}));
});
const items=[track("d0","D0",[[0,0],[10,0]]),track("d1","D1",[[0,1],[9.7,1]]),track("d2","D2",[[0,2],[4,2]]),
  track("cp","CLK_P",[[0,5],[3,5]]),track("cn","CLK_N",[[0,6],[3.3,6]])];
out=run(items,hs);
assert.deepEqual(of(out,"length").map(v=>[v.id,v.limit]),[["d2","min"]]);
const matched=of(out,"matchedLengths");
assert.deepEqual(matched.map(v=>[v.ruleName,v.id,v.what]),[["ClockMatch","cp","Intra-pair skew"],["BusMatch","d2","Length"]].sort((a,b)=>matched.findIndex(v=>v.id===a[1])-matched.findIndex(v=>v.id===b[1])));
assert.equal(matched.find(v=>v.id==="d2").target,10);close(matched.find(v=>v.what==="Intra-pair skew").actual,.3);
assert.ok(out.notes.some(n=>/thickness is unknown/.test(n)));
// One length engine (WaffleLength): a via barrel counts between the copper layers it connects (copper
// centre to copper centre); a via with copper on one side only is a stub and adds nothing.
const down=(id,net,x,y,len=.4)=>track(id,net,[[x,y],[x,y+len]],.2,"Bottom");
out=run([...items,via("vx","D2",4,2,.6,.3),down("b1","D2",4,2)],hs,{},{thickness:1.6});
assert.equal(of(out,"length").length,0,"a 1.6 mm via barrel and 0.4 mm on Bottom bring D2 to 6 mm");
let lengths=R.netLengths(board([...items,via("vx","D2",4,2),down("b1","D2",4,2)],{thickness:1.6}),defs);
close(lengths.get("D2").length,6);close(lengths.get("D2").viaLength,1.6);close(lengths.get("D2").trackLength,4.4);
lengths=R.netLengths(board([...items,via("vx","D2",4,2)],{thickness:1.6}),defs);
close(lengths.get("D2").length,4);close(lengths.get("D2").viaLength,0);assert.equal(lengths.get("D2").vias,1);
lengths=R.netLengths(board([...items,via("vx","D2",4,2),down("b1","D2",4,2)],{thickness:1.6}),defs,{viaHeights:false});
close(lengths.get("D2").length,4.4,"via_heights:false leaves the barrel out");
const mockStackup = {thickness:()=>2};
globalThis.WaffleStackup=mockStackup;
const prevStackup = WaffleKernelHost.provide("stackup", mockStackup);
close(R.netLengths(board([via("v","N",0,0),track("a","N",[[0,0],[1,0]]),down("b","N",0,0,1)],{thickness:1.6}),defs).get("N").length,4,"WaffleStackup.thickness wins over board.thickness");
delete globalThis.WaffleStackup;
WaffleKernelHost.provide("stackup", prevStackup);
const blind={...via("bv","N",0,0),fromLayer:"Top",toLayer:"Inner 1"};
close(R.netLengths(board([blind,track("t","N",[[0,0],[1,0]]),track("u","N",[[0,0],[0,1]],.2,"Inner 1"),track("i","X",[[0,0],[1,0]],.2,"Inner 2")],{thickness:1.5}),defs).get("N").viaLength,.5,"blind via spans one of three layer gaps");

{
  // Copper of no net (an unconnected or free pad, a netless track, via or copper graphic) is physical: Clearance
  // measures it against every net's copper as a net of its own, and not against other copper of no net.
  const types=["clearance"],gaps=(items,rules=base,defs)=>of(run(items,rules,{types,defs}),"clearance").map(v=>[v.id,v.otherId,+v.actual.toFixed(3)]);
  const free=pad("free","",0,0),tight=track("b","B",[[-2,.725],[2,.725]]);
  assert.deepEqual(gaps([free,tight]),[["free","b",.125]],"a netless pad 0.125 mm from another net's track");
  assert.deepEqual(gaps([free,track("b","B",[[-2,.8],[2,.8]])]),[],"a netless pad at the rule's clearance");
  assert.deepEqual(gaps([free,track("n","",[[-2,.725],[2,.725]])]),[],"netless against netless is not measured");
  assert.deepEqual(gaps([via("v","",0,0,1,.3),tight]).map(g=>g[0]),["v"],"a netless via");
  assert.deepEqual(gaps([{kind:"graphic",id:"g",layer:"Top",fill:true,points:[[-.5,-.5],[.5,-.5],[.5,.5],[-.5,.5]]},tight]).map(g=>g[0]),["g"],"a netless copper graphic");
  assert.deepEqual(run([free,tight],base,{types}).notes.filter(n=>/without a net/.test(n)),[NETLESS(1)]);
  // A rule whose scopes name nets does not match copper of no net; its All scope does.
  const ruled=scope2=>of(run([free,tight],withRules(c=>{c.list.find(r=>r.type==="clearance").priority=2;c.list.push(rule("clearance","B",{gap:1,scope:scope("net","B"),scope2}));}),{types}),"clearance").map(v=>[v.ruleName,v.required]);
  assert.deepEqual(ruled(scope("net","A")),[["Clearance",.2]],"a rule between nets B and A");
  assert.deepEqual(ruled(scope("all")),[["B",1]],"a rule between net B and All");
  // Pads of one footprint are measured as two pads of different nets are, unless the rule ignores pad pairs
  // within a footprint; two netless pads of one footprint are not measured.
  const lib=new Map([["F",{id:"F",footprint:{pads:[{number:"1",x:0,y:0,w:1,h:1,shape:"rect",layer:"Top"},{number:"2",x:1.1,y:0,w:1,h:1,shape:"rect",layer:"Top"}],shapes:[]}}]]);
  const fp=(pinNets,rules)=>gaps([{id:"u",kind:"part",def:"F",ref:"U1",x:0,y:0,pinNets}],rules,lib).length;
  const ignore=withRules(c=>{c.list.find(r=>r.type==="clearance").ignoreFootprintPadPairs=true;});
  assert.deepEqual([fp({1:"A",2:"B"}),fp({1:"A"}),fp({}),fp({1:"A",2:"B"},ignore),fp({1:"A"},ignore)],[1,1,0,0,0]);
  // A footprint's copper of no net is the copper of the part's pad it touches (an antenna leaving its feed pad, a tab
  // over a pad): it keeps the clearance from the part's other nets; touching no pad, it stays of no net.
  {
    const pads=[{number:"1",x:0,y:0,w:1,h:1,shape:"rect",layer:"Top"},{number:"2",x:5,y:0,w:2,h:2,shape:"rect",layer:"Top"}];
    const part=(...shapes)=>[{id:"u",kind:"part",def:"F",ref:"U1",x:0,y:0,pinNets:{1:"ANT",2:"GND"}},new Map([["F",{id:"F",footprint:{pads,shapes}}]])];
    const antenna={kind:"track",layer:"Top",width:.5,points:[[0,0],[0,4],[3,4]]},tab={kind:"graphic",layer:"Top",fill:true,points:[[4,-2],[8,-2],[8,2],[4,2]]};
    const [own,lib]=part(antenna,tab,{kind:"track",layer:"Top",width:.3,points:[[10,3],[12,3]]});
    assert.deepEqual(gaps([own],base,lib),[],"a shape and the pad it leaves");
    assert.deepEqual([...new Set(R.kit.extract(board([own]),lib).copper.map(f=>f.net))],["ANT","GND",""]);
    assert.deepEqual(run([own],base,{types,defs:lib}).notes.filter(n=>/without a net/.test(n)),[NETLESS(1)]);
    const [near,nearLib]=part({kind:"track",layer:"Top",width:.2,points:[[0,0],[0,-1.25],[6,-1.25]]});
    assert.deepEqual(gaps([near],base,nearLib),[["u","u",.15]],"a feed passing the part's GND pad");
    // Copper drawn as separate segments takes the net from segment to segment.
    const seg=(a,b)=>({kind:"track",layer:"Top",width:.5,points:[a,b]}),thin=(a,b)=>({...seg(a,b),width:.2});
    const [chained,chainLib]=part(seg([0,0],[0,4]),seg([0,4],[3,4]),seg([3,4],[3,8]));
    assert.deepEqual(gaps([chained],base,chainLib),[],"an antenna of three segments");
    assert.deepEqual(R.kit.extract(board([chained]),chainLib).copper.filter(f=>f.kind==="track").map(f=>f.net),["ANT","ANT","ANT"]);
    const [ending,endLib]=part(thin([0,0],[0,-2]),thin([0,-2],[3.75,-2]),thin([3.75,-2],[3.75,-.5]));
    assert.deepEqual(gaps([ending],base,endLib),[["u","u",.15]],"a chain ending beside the GND pad");
  }
  // A drill keeps the hole cell from copper of no net: a via's drill beside an unassigned ball.
  const drilled=withRules(c=>{c.list.find(r=>r.type==="clearance").objects={"smd-hole":.4};});
  assert.deepEqual(of(run([via("v","A",0,0),pad("ball","",.9,0)],drilled,{types}),"clearance").filter(v=>v.what==="Hole clearance").map(v=>[v.id,v.otherId]),[["v","ball"]]);
}
// Disabled rules, type selection, per-rule limits and summaries.
rules=withRules(c=>{c.list.find(r=>r.type==="width").enabled=false;});
assert.equal(of(run([track("thin","A",[[0,0],[5,0]],.1)],rules),"width").length,0);
out=run(Array.from({length:30},(_,i)=>track("w"+i,"A",[[0,i],[1,i]],.1)),base,{limit:5,types:["width"]});
assert.equal(out.violations.length,5);assert.equal(out.total,30);assert.deepEqual(out.rules.map(r=>[r.type,r.count]),[["width",30]]);
assert.throws(()=>R.drc({kind:"schematic",items:[]},defs,base),/PCB/);

// Report export.
out=run([track("a","A",[[0,0],[3,0]]),track("b","B",[[0,.35],[3,.35]]),track("thin","C",[[0,5],[1,5]],.1)]);
const html=WaffleDRC.report(out,{board:"Main <board>",project:"P",unit:"mil",rules:base,date:new Date(0)});
assert.match(html,/^<!doctype html>/);assert.match(html,/Main &lt;board&gt;/);assert.match(html,/Rule violations: <b>2<\/b>/);
assert.match(html,/Clearance Constraint \(Minimum clearance=7\.874mil\) \(All\),\(All\)/);assert.match(html,/5\.906 mil &lt; 7\.874 mil/);
assert.equal(WaffleDRC.message(of(out,"width")[0],"mm"),"Width Constraint: (0.1 mm < 0.15 mm) Track (Top Layer) C");

// Performance: a dense 25k-object board stays well under a few seconds.
const dense=[];let seed=3;const rnd=()=>(seed=(seed*16807)%2147483647)/2147483647;
for(let i=0;i<25000;i++){
  const x=(i%250)*.8,y=Math.floor(i/250)*.8,net="N"+(i%400);
  if(i%5===0)dense.push(via("v"+i,net,x,y,.45,.2));
  else if(i%5===1)dense.push(pad("p"+i,net,x,y,.4,.3,"rect"));
  else dense.push(track("t"+i,net,[[x,y],[x+.5+rnd()*.2,y+(rnd()<.5?0:.3)]],.15,rnd()<.5?"Top":"Bottom"));
}
const started=Date.now();out=R.drc(board(dense),defs,base,{types:["clearance","width","viaStyle","holeSize","annularRing","holeToHole"]});
const ms=Date.now()-started;
assert.ok(ms<8000,"dense board took "+ms+" ms");assert.ok(out.total>0);
{
  // A back-drilled via has no land beyond its stop layer, only the bore: DRC clearance and the short check agree.
  require("../../app/packages/pcb-stackup/stackup.js");require("../../app/packages/pcb-stackup/viastack.js");
  const drilled={...via("v","A",0,0,.8,.3),fromLayer:"Top",toLayer:"Bottom",backdrill:{from:"bottom",toLayer:"Inner 1",stubMax:.2}};
  assert.deepEqual(run([drilled,track("b","B",[[0,.36],[2,.36]],.2,"Bottom")],base,{types:["clearance","short"]}).violations,[]);
  assert.deepEqual(run([drilled,track("b","B",[[0,0],[2,0]],.2,"Bottom")],base,{types:["clearance","short"]}).violations.map(v=>[v.type,v.what]),[["clearance","Hole clearance"]]);
  assert.deepEqual(run([drilled,track("t","B",[[0,0],[2,0]])],base,{types:["clearance","short"]}).violations.map(v=>v.type).sort(),["clearance","short"]);
}
// A directional rule (an object against a set of references): the object answers to the highest-priority
// rule whose first scope matches it and whose references the caller finds on the board.
{
  const set=withRules(c=>{c.list.push(rule("returnPathVia","wide",{priority:2,distance:1,scope2:scope("net","GND")}),rule("returnPathVia","sig",{priority:1,distance:1,scope:scope("net","SIG"),scope2:scope("net","GND")}));});
  const R2=R.compiled(board([]),{rules:set,defs}),pick=(net,referenced=()=>true)=>R2.directed("returnPathVia",{kind:"net",name:net,net},referenced)?.name??null;
  assert.equal(pick("SIG"),"sig","the higher priority rule whose first scope matches");
  assert.equal(pick("OTHER"),"wide","a rule whose first scope does not match is passed over");
  assert.equal(pick("SIG",r=>r.name!=="sig"),"wide","a rule with no reference on the board is passed over");
  assert.equal(pick("SIG",()=>false),null,"no rule has a reference");
  set.list.find(r=>r.name==="sig").priority=3;
  assert.equal(R.compiled(board([]),{rules:set,defs}).directed("returnPathVia",{kind:"net",name:"SIG",net:"SIG"},()=>true).name,"wide","priority, not list order");
}
// The table of the Clearance rules of a list of objects gives each pair the rule clearanceRule gives it, and no rule asks more
// of a pair than the reach of either object.
{
  let n=11,pairsSeen=0;const next=k=>(n=(n*16807)%2147483647)%k,pick=l=>l[next(l.length)],nets=["A","B","USB_P","USB_N",""];
  const scopes=["object where net.name = 'A'","object where paired","track on layer 'Top'","via","object where width > 0.15","object where not (net.name = 'B')"].map(source=>({languageVersion:1,source}));
  const any=()=>next(3)?pick(scopes):scope("all"),cells=()=>({[R.kit.clearKey(pick(["track","via","smd"]),pick(["track","via","smd","hole"]))]:pick([0,.1,.5])});
  for(let round=0;round<40;round++){
    const items=[...Array(24)].map((_,i)=>[track("t"+i,pick(nets),[[i,0],[i,3]],pick([.1,.2]),pick(["Top","Bottom"])),via("v"+i,pick(nets),i,5),pad("p"+i,pick(nets),i,8)][next(3)]);
    const set=withRules(c=>{c.diffPairs=[{name:"USB",positive:"USB_P",negative:"USB_N"}];c.list=c.list.filter(r=>r.type!=="clearance");
      for(let k=0;k<4;k++)c.list.push(rule("clearance","c"+k,{priority:k+1,gap:pick([0,.1,.2,.4]),scope:any(),scope2:any(),...(next(2)&&{objects:cells()})}));});
    const doc=board(items),C=R.compiled(doc,{rules:set,defs}),list=R.kit.extract(doc,defs).copper,table=C.clearanceTable(list),reach=table.reaches(R.kit.clearanceGap);
    for(let i=0;i<list.length;i++)for(let j=0;j<list.length;j++)if(i!==j){
      const first=table.first(i,j),got=first&&table.least(first,i,j),want=C.clearanceRule(list[i],list[j]);
      assert.equal(got?.id,want?.id);pairsSeen++;
      if(want)assert.ok(R.kit.clearanceGap(want,list[i].ck,list[j].ck)<=Math.max(reach[i],reach[j]));
    }
  }
  assert.ok(pairsSeen>20000);
}
console.log("PASS DRC width, via style, holes, annular ring, routing layers, clearance shapes, shorts, un-routed nets, silk, differential pairs, lengths, matched lengths, limits and report ("+ms+" ms for 25k objects, "+out.stats.candidates+" candidate pairs)");
