"use strict";
// Altium chord helpers (app/packages/onboarding-compat/altium-keys.js), headless: Un-Route scopes and the net highlight mask.
const assert=require("node:assert/strict");
require("../../app/kernel/model/model.js");require("../../app/kernel/model/spatial.js");require("../../app/packages/library/parts.js");require("../../app/packages/translator-worker/import-link.js");require("../../app/packages/connectivity/connectivity.js");
require("../../app/kernel/model/counterparts.js");require("../../app/shell/workbench/nav-common.js");require("../../app/shell/navigation/crossprobe.js");require("../../app/packages/onboarding-compat/altium-keys.js");require("../../app/packages/pcb-editing/rooms.js");
const K=WaffleAltiumKeys;

// ------------------------------------------------------------ Un-Route scopes on a synthetic board
const pad=(id,x,net="N")=>({id,kind:"pad",x,y:0,w:1,h:1,net,layer:"Top"});
const track=(id,pts,layer="Top",net="N",extra={})=>({id,kind:"track",points:pts,width:.25,layer,net,...extra});
const board={id:"b",kind:"pcb",items:[
  pad("A",0),pad("B",10),pad("C",20),
  track("t1",[[0,0],[5,0]]),track("t2",[[5,0],[10,0]]),track("t3",[[10,0],[20,0]]),
  track("t4",[[0,10],[5,10]]),{id:"v1",kind:"via",x:5,y:10,diameter:.6,drill:.3,layer:"Multi",net:"N"},track("t5",[[5,10],[9,10]],"Bottom"),
  track("t6",[[0,-5],[4,-5]],"Top","M"),track("lk",[[30,0],[31,0]],"Top","N",{locked:true}),
  track("free",[[0,-9],[3,-9]],"Top",""),track("ko",[[0,-12],[3,-12]],"Top","N",{keepout:true})],
  rooms:[{id:"r1",name:"Left",points:[[-1,-1],[11,-1],[11,1],[-1,1]]}]};
const defs=new Map();
const ids=r=>[...r.ids].sort();
let r=K.unroute(board,defs,"all");
assert.deepEqual(ids(r),["t1","t2","t3","t4","t5","t6","v1"],"all routed copper, not netless tracks, keep-outs or locked copper");
assert.equal(r.locked,1);assert.match(r.message,/Un-routed 7 .* \(1 locked kept\)/);
assert.deepEqual(ids(K.unroute(board,defs,"net",{ids:["t6"]})),["t6"]);
assert.match(K.unroute(board,defs,"net",{ids:[]}).message,/Select a track/);
r=K.unroute(board,defs,"net",{nets:["N","M"]});
assert.deepEqual(ids(r),["t1","t2","t3","t4","t5","t6","v1"],"every net of the selection");assert.match(r.message,/on nets N, M .*\(1 locked kept\)/);
assert.deepEqual(ids(K.unroute(board,defs,"connection",{ids:["t1"]})),["t1","t2"],"a connection runs pad to pad: it stops at pad B");
assert.deepEqual(ids(K.unroute(board,defs,"connection",{ids:["t3"]})),["t3"]);
assert.deepEqual(ids(K.unroute(board,defs,"connection",{ids:["t4"]})),["t4","t5","v1"],"through a via to the other layer");
assert.deepEqual(ids(K.unroute(board,defs,"room",{ids:["t1"]})),["t1","t2"],"copper wholly inside the room");
assert.deepEqual(ids(K.unroute(board,defs,"room",{point:[2,0]})),["t1","t2"]);
assert.match(K.unroute(board,defs,"room",{point:[50,50]}).message,/inside a room/);
{ // Un-Route Room picks the room as WaffleRooms.roomFor does: a selected part that lies in room A but is a member of B means B.
  const b2={...board,items:[...board.items,{id:"x1",kind:"part",x:2,y:0}],rooms:[...board.rooms,{id:"r2",name:"Far",points:[[40,40],[60,40],[60,60],[40,60]],members:["x1"]}]};
  assert.match(K.unroute(b2,defs,"room",{ids:["x1"]}).message,/inside room Far/);
}
{ // Reach: a thin track ending on a wide track's copper, away from its centreline, joins it; a wide pad stops the
  // connection where its edge is. A component's pin reaches a track whose end is within the track's half-width.
  const pin={number:"1",x:0,y:0,w:1,h:1,layer:"Top",shape:"rect"},cdefs=new Map([["c",{id:"c",name:"c",symbol:{pins:[{number:"1",x:0,y:0}]},footprint:{pads:[pin]}}]]);
  const b3={id:"b3",kind:"pcb",items:[track("wide",[[0,10],[10,10]],"Top","W",{width:2}),track("thin",[[5,14],[5,10.9]],"Top","W"),
    {id:"P",kind:"pad",x:12,y:10,w:6,h:6,net:"W",layer:"Top"},track("beyond",[[9.5,10],[20,10]],"Top","W"),
    {id:"U9",kind:"part",def:"c",x:0,y:20,angle:0,layer:"Top",ref:"U9",pinNets:{1:"W"}},track("lead",[[1.2,20],[5,20]],"Top","W",{width:2})]};
  assert.deepEqual(ids(K.unroute(b3,cdefs,"connection",{ids:["thin"]})),["thin","wide"],"the thin track joins the wide one; the big pad stops it");
  assert.deepEqual(ids(K.unroute(b3,cdefs,"component",{ids:["U9"]})),["lead"]);
}
{ // Tolerances at the grid's edges. Each case is EPS/2 (5e-5 mm) past what the centreline boxes show, and
  // within the touch tolerance (reach + EPS), so the queries must be grown by it.
  const thin=(id,pts,net="T")=>track(id,pts,"Top",net,{width:.2});
  // A track ending 0.10005 mm from another's centreline: it touches, though the boxes are 0.10005 mm apart.
  const gap={id:"g1",kind:"pcb",items:[thin("a",[[0,0],[1,0]]),thin("b",[[1.10005,-1],[1.10005,1]])]};
  assert.deepEqual(ids(K.unroute(gap,defs,"connection",{ids:["a"]})),["a","b"],"a touch at the tolerance");
  // A pin's copper starting r + reach + EPS/2 from the pin's centre is a seed of its component.
  const pin={number:"1",x:0,y:0,w:1,h:1,layer:"Top",shape:"rect"},cdefs=new Map([["c",{id:"c",name:"c",symbol:{pins:[{number:"1",x:0,y:0}]},footprint:{pads:[pin]}}]]);
  const seed={id:"g2",kind:"pcb",items:[{id:"U",kind:"part",def:"c",x:0,y:0,angle:0,layer:"Top",ref:"U",pinNets:{1:"T"}},thin("lead",[[.60005,0],[3,0]])]};
  assert.deepEqual(ids(K.unroute(seed,cdefs,"component",{ids:["U"]})),["lead"],"a seed at the tolerance");
  // Two tracks meeting EPS/2 outside a pad's radius still meet inside the pad (radius + EPS): the pad stops them.
  const stop={id:"g3",kind:"pcb",items:[{id:"P",kind:"pad",x:10,y:0,w:2,h:2,net:"T",layer:"Top"},thin("in",[[0,0],[8.99995,0]]),thin("up",[[8.99995,0],[8.99995,5]])]};
  assert.deepEqual(ids(K.unroute(stop,defs,"connection",{ids:["in"]})),["in"],"the pad's edge at the tolerance");
  // A via is its net's widest copper: a 0.2 mm track ending 0.45 mm from a 1 mm via's centre is beyond the
  // track's reach of the via's box (a point) but inside the via's, so both go from either.
  const via={id:"g4",kind:"pcb",items:[{id:"v",kind:"via",net:"T",x:0,y:0,diameter:1,drill:.5},thin("t",[[.45,0],[3,0]])]};
  for(const s of ["v","t"])assert.deepEqual(ids(K.unroute(via,defs,"connection",{ids:[s]})),["t","v"],"from "+s);
}
{ // Component scope builds each net's grids once, for its seeds and its flood together; copper with no finite
  // coordinates is left out of the grid and joins nothing.
  const pins=[1,2,3,4].map(n=>({number:String(n),x:n*2,y:0,w:1,h:1,layer:"Top",shape:"rect"})),cdefs=new Map([["q",{id:"q",name:"q",symbol:{pins:pins.map(p=>({number:p.number,x:p.x,y:0}))},footprint:{pads:pins}}]]);
  const b5={id:"b5",kind:"pcb",items:[{id:"U",kind:"part",def:"q",x:0,y:0,angle:0,layer:"Top",ref:"U",pinNets:{1:"A",2:"A",3:"A",4:"B"}},
    track("a1",[[2,0],[2,5]],"Top","A"),track("a2",[[4,0],[4,5]],"Top","A"),track("a3",[[6,0],[6,5]],"Top","A"),track("b1",[[8,0],[8,5]],"Top","B"),
    {id:"lost",kind:"via",net:"A",diameter:.6},track("nan",[[NaN,NaN],[NaN,NaN]],"Top","A")]};
  const S=WaffleSpatial,create=S.create;let grids=0;
  S.create=(...a)=>(grids++,create(...a));
  try{assert.deepEqual(ids(K.unroute(b5,cdefs,"component",{ids:["U"]})),["a1","a2","a3","b1"]);}finally{S.create=create;}
  assert.equal(grids,4,"copper and pads, once for each of the two nets");
  assert.deepEqual(ids(K.unroute(b5,cdefs,"connection",{ids:["lost"]})),["lost"],"a via with no position");
}
{ // A chain of 1,000 tracks: each piece reads only the copper near it (main tested every pair: 1,996,002 nearSegment calls).
  const chain={id:"b4",kind:"pcb",items:[]};
  for(let i=0;i<1000;i++)chain.items.push(track("c"+i,[[i,0],[i+1,0]]));
  for(let i=0;i<250;i++)chain.items.push({...pad("q"+i,i*4+.5),y:5});
  let calls=0;const near=Waffle.nearSegment;Waffle.nearSegment=(...a)=>(calls++,near(...a));
  try{assert.equal(K.unroute(chain,defs,"connection",{ids:["c0"]}).ids.length,1000);}finally{Waffle.nearSegment=near;}
  assert.ok(calls<=2*1000,calls+" nearSegment calls");
}
{ // Oracle parity & O(N + P) scaling in K distinct nets (vs old O(K * (N + P)) per-net board rescan).
  // Build a board with a rotated/mirrored multi-pin BGA touching K nets plus P other parts and routed tracks.
  function makeBgaBoard(K, otherParts) {
    const bgaPads=[], bgaPinNets={};
    for(let i=0;i<K;i++){
      const num=String(i+1), net="NET_"+i;
      bgaPads.push({number:num,x:(i%16)*2,y:Math.floor(i/16)*2,w:.8,h:.8,layer:"Top",shape:"rect"});
      bgaPinNets[num]=net;
    }
    const smdPads=[{number:"1",x:0,y:0,w:.8,h:.8,layer:"Top",shape:"rect"},{number:"2",x:2,y:0,w:.8,h:.8,layer:"Top",shape:"rect"}];
    const localDefs=new Map([
      ["bga",{id:"bga",name:"BGA",symbol:{pins:bgaPads.map(p=>({number:p.number,x:p.x,y:p.y}))},footprint:{pads:bgaPads}}],
      ["r",{id:"r",name:"R",symbol:{pins:smdPads.map(p=>({number:p.number,x:p.x,y:p.y}))},footprint:{pads:smdPads}}]
    ]);
    const items=[];
    const u1={id:"U1",kind:"part",def:"bga",x:10,y:10,angle:90,layer:"Bottom",ref:"U1",pinNets:bgaPinNets};
    items.push(u1);
    const u1Pins=Waffle.pins(u1,localDefs.get("bga"),"pcb");
    for(let i=0;i<K;i++){
      const p=u1Pins[i], net="NET_"+i;
      const sx=p.at[0], sy=p.at[1];
      items.push(track("t_"+i+"_a",[[sx,sy],[sx+5,sy]],"Top",net));
      items.push({id:"v_"+i,kind:"via",x:sx+5,y:sy,diameter:.6,drill:.3,layer:"Multi",net});
      items.push(track("t_"+i+"_b",[[sx+5,sy],[sx+10,sy]],"Bottom",net));
      if(i%7===0) items.push(track("t_"+i+"_lk",[[sx+10,sy],[sx+12,sy]],"Bottom",net,{locked:true}));
      if(i%5===0) items.push(track("t_"+i+"_ko",[[sx,sy],[sx+1,sy]],"Top",net,{keepout:true}));
      // Disconnected track on the same net beyond a pad stop: must NOT be unrouted by component/connection scope.
      items.push({id:"stop_"+i,kind:"pad",x:sx+10,y:sy,w:1.2,h:1.2,net,layer:"Bottom"});
      items.push(track("t_"+i+"_after",[[sx+10,sy],[sx+15,sy]],"Bottom",net));
    }
    for(let j=0;j<otherParts;j++){
      items.push({id:"R"+j,kind:"part",def:"r",x:100+(j%20)*4,y:Math.floor(j/20)*4,angle:(j*90)%360,layer:j%2?"Bottom":"Top",ref:"R"+j,pinNets:{1:"NET_"+(j%K),2:"OTHER_"+j}});
    }
    return {doc:{id:"bga-board",kind:"pcb",items},defs:localDefs,K,otherParts};
  }
  // Reference oracle: independent single-net unroute per pin, unioned.
  function oracleComponent(doc,localDefs,partId) {
    const part=doc.items.find(i=>i.id===partId);
    const expected=new Set();
    for(const p of Waffle.pins(part,localDefs.get(part.def),"pcb")){
      const net=part.pinNets?.[p.number]??p.net;
      if(!net)continue;
      const r=Math.max(p.w||p.diameter||.5,p.h||p.diameter||.5)/2;
      const seeds=doc.items.filter(i=>i.net===net&&!i.keepout&&(i.kind==="track"||i.kind==="via")&&
        (i.kind==="via"?[[i.x,i.y]]:[i.points[0],i.points[i.points.length-1]])
          .some(q=>Math.hypot(q[0]-p.at[0],q[1]-p.at[1])<=r+(i.kind==="via"?(i.diameter||.6)/2:(i.width||.2)/2)+1e-4));
      for(const id of K.flood(doc,localDefs,seeds)){
        const it=doc.items.find(x=>x.id===id);
        if(it&&!it.locked)expected.add(id);
      }
    }
    return [...expected].sort();
  }
  const small=makeBgaBoard(24,40);
  const actualSmall=K.unroute(small.doc,small.defs,"component",{ids:["U1"]});
  assert.deepEqual(ids(actualSmall),oracleComponent(small.doc,small.defs,"U1"),"oracle parity on rotated/mirrored BGA with vias, pad stops, locked & keepout copper");
  // Empty and single-item edge cases.
  assert.deepEqual(K.unroute({id:"e",kind:"pcb",items:[]},defs,"component",{ids:["U1"]}).ids,[]);
  assert.deepEqual(K.unroute({id:"e",kind:"pcb",items:[]},defs,"connection",{ids:["t1"]}).ids,[]);
  // Deterministic scaling: Waffle.pins calls must be O(otherParts + 1), independent of K (old algorithm called (K+1)*otherParts).
  const pinsOrig=Waffle.pins;
  for(const Kcount of [32,128]){
    const {doc,defs:localDefs,otherParts}=makeBgaBoard(Kcount,150);
    let pinCalls=0;
    Waffle.pins=(...a)=>(pinCalls++,pinsOrig(...a));
    try{
      const res=K.unroute(doc,localDefs,"component",{ids:["U1"]});
      assert.equal(res.ids.length,Kcount*3,"all 3 segments/vias per net up to pad stop");
    }finally{Waffle.pins=pinsOrig;}
    assert.ok(pinCalls<=otherParts+2,"component unroute pinCalls="+pinCalls+" must stay O(P) independent of K="+Kcount+" (old was "+((Kcount+1)*(otherParts+1))+")");
    let connPinCalls=0;
    const seedIds=Array.from({length:Kcount},(_,i)=>"t_"+i+"_a");
    Waffle.pins=(...a)=>(connPinCalls++,pinsOrig(...a));
    try{
      const res=K.unroute(doc,localDefs,"connection",{ids:seedIds});
      assert.equal(res.ids.length,Kcount*3);
    }finally{Waffle.pins=pinsOrig;}
    assert.ok(connPinCalls<=otherParts+1,"multi-net connection unroute pinCalls="+connPinCalls+" must stay O(P) independent of K="+Kcount);
  }
}

// ------------------------------------------------------------ the sample board: component scope and mask
const project=WaffleParts.example(),pdefs=new Map(project.library.map(d=>[d.id,d]));
const pcb=project.documents.find(d=>d.kind==="pcb"),sch=project.documents.find(d=>d.kind==="schematic");
const routedNet=pcb.items.find(i=>i.kind==="track"&&i.net)?.net;
if(routedNet){
  const part=pcb.items.find(i=>i.kind==="part"&&Object.values(i.pinNets||{}).includes(routedNet));
  const c=K.unroute(pcb,pdefs,"component",{ids:[part.id]});
  assert.ok(c.ids.length>0,"un-route component finds the copper on "+part.ref);
  const nets=new Set(Object.values(part.pinNets));
  assert.ok(c.ids.every(id=>nets.has(pcb.items.find(i=>i.id===id).net)),"only copper on the component's nets");
  const m=K.maskShapes(pcb,pdefs,routedNet);
  const tracks=pcb.items.filter(i=>i.kind==="track"&&i.net===routedNet).length;
  assert.equal(m.strokes.reduce((n,[,l])=>n+l.length,0),tracks,"every track of the net is cut out of the mask");
  assert.ok(m.fills.length>=2,"the net's pads are cut out too");
}else console.log("sample board has no routed tracks: component and mask checks skipped");
const net=A_net(sch);
const sm=K.maskShapes(sch,pdefs,net);
assert.ok(sm.strokes.length&&sm.fills.length,"schematic mask: wires and pins of "+net);
function A_net(d){return Waffle.connectivity(d,pdefs).nets.find(n=>n.name&&n.name!=="GND")?.name||"GND";}
console.log("PASS Un-Route all/net/connection/component/room (pad-to-pad, vias, locked kept) and the net highlight mask.");

{ // The mask is cut for the copper the board has: not for the stored copper of a pour that is deleted or shelved.
  require("../../app/kernel/geometry/pcb-pours.js");
  const R=WafflePCBPours,square=x=>[[x,0],[x+10,0],[x+10,10],[x,10]],own=(id,x)=>({...R.region([square(x)],"Top","GND"),polygon:id});
  const doc={id:"m",kind:"pcb",items:[{id:"b",kind:"polygon",layer:"Top",net:"GND",points:square(20)},{id:"s",kind:"polygon",layer:"Top",net:"GND",shelved:true,points:square(60)}],
    pcbDrawing:{annotations:{},pours:[own("a",0),own("b",20),own("s",60),R.region([square(40)],"Top","GND")]}};
  const fills=[],masks=[],saved={Path2D:globalThis.Path2D,document:globalThis.document,WafflePourPaint:globalThis.WafflePourPaint};
  const ctx=()=>new Proxy({},{get:(t,k)=>k==="getTransform"?()=>({a:1,b:0,c:0,d:1,e:0,f:0}):k==="clearRect"?()=>masks.push(1):t[k]??(()=>{}),set:(t,k,v)=>(t[k]=v,true)});
  const canvas=()=>({width:80,height:60,getContext:ctx});
  globalThis.Path2D=class{moveTo(){}lineTo(){}rect(){}arc(){}};
  globalThis.document={createElement:canvas,addEventListener(){},getElementById:()=>null};
  globalThis.WafflePourPaint={paint:(_,r)=>fills.push(r.polygon??"none")};
  try{
    let renderer;
    K.attach({registerAction(){},addRenderer:f=>{renderer=f;},highlight:()=>"GND",defs:()=>defs,revision:()=>0});
    const draw=()=>{const c=ctx();renderer(doc,{}).overlay(new Proxy(c,{get:(t,k)=>k==="canvas"?canvas():t[k]}),{scale:1});};
    draw();assert.deepEqual(fills,["b","none"]);
    draw();assert.equal(masks.length,1,"the same copper makes no new mask");
    const outlines=()=>K.maskShapes(doc,defs,"GND").fills.map(f=>f.poly);
    assert.deepEqual(outlines(),[square(60)],"a poured pour is cut by its copper, one without copper on the board by its outline");
    WaffleCopper.drop(doc);
    assert.deepEqual(outlines(),[square(60)],"the same once the next edit has removed the left copper");
  }finally{Object.assign(globalThis,saved);}
}

// Routing commands may still be waiting for the room tool or a point when the board changes.
require("../../app/kernel/runtime/project-session.js");
require("../../app/packages/schematic-authoring/altium-tools.js");
require("../../app/packages/pcb-routing/router.js");
require("../../app/packages/pcb-routing/multi-route.js");
require("../support/async-suite.cjs")(async () => {
  const actions = {}, rooms = WaffleRooms, lazy = globalThis.WaffleLazy;
  let project, revision, picked, effects, messages;
  const host = {
    watchFocus: () => () => false,
    registerAction: (key, run) => { actions[key] = run; }, addRenderer() {}, highlight: () => "",
    project: () => project, doc: () => project.documents[0], defs: () => defs, revision: () => revision,
    selection: () => picked, hitAt: () => host.doc().items[0], info: text => messages.push(text),
    pickPoint: async () => [25, 10], edit: () => effects.push("edit"), select: () => effects.push("select"),
    act: key => effects.push(key)
  };
  for (const tool of [K, WaffleAltiumTools, WaffleMultiRoute]) tool.attach(host);
  actions.multi = WaffleMultiRoute.legacy;
  const cases = [["unroute-connection", ["edit","select"]], ["autoroute-room", ["select","autoroute-component"]], ["multi", ["edit"]], ["load-room", ["select","autoroute-component"]]];
  for (const [name, expected] of cases) for (const change of ["none", "project", "board", "revision"]) {
    const doc = {id:"pcb", kind:"pcb", outline:[[0,0],[40,0],[40,30],[0,30]], items:[
      track("a",[[2,10],[5,10]]), track("b",[[2,11],[5,11]],"Top","M"),
      {id:"u",kind:"part",x:25,y:10}], rooms:[{id:"r",name:"Right",points:[[20,5],[30,5],[30,15],[20,15]]}]};
    project = {id:"p", documents:[doc], library:[]};
    revision = 0; effects = []; messages = []; picked = name === "multi" ? ["a","b"] : [];
    const loading = name === "load-room";
    if (loading) {
      picked = ["u"];
      globalThis.WaffleRooms = undefined;
      globalThis.WaffleLazy = {need: async () => { await Promise.resolve(); globalThis.WaffleRooms = rooms; }};
    }
    const pending = actions[loading ? "autoroute-room" : name]();
    if (change === "project") project = Waffle.clone(project);
    if (change === "board") project.documents[0] = Waffle.clone(doc);
    if (change === "revision") revision++;
    await pending;
    if (loading) globalThis.WaffleLazy = lazy;
    assert.deepEqual(effects, change === "none" ? expected : [], name + " " + change + ": " + messages.join());
  }

  // stickyMove (M S / M D) must not overwrite status info when beginStickyMove aborts (returns false).
  {
    let allowMove = false;
    const wire = {id: "w1", kind: "wire", points: [[0, 0], [10, 0]]};
    const schDoc = {id: "sch", kind: "schematic", items: [wire]};
    const stickyMessages = [];
    const stickyActions = {};
    const stickyHost = {
      watchFocus: () => () => false,
      registerAction: (key, run) => { stickyActions[key] = run; }, addRenderer() {}, highlight: () => "",
      project: () => ({id: "p", documents: [schDoc], library: []}), doc: () => schDoc, defs: () => defs, revision: () => 0,
      selection: () => ["w1"], pickAt: () => wire, picked: () => ["w1"], select() {},
      pickPoint: async () => [5, 0], info: text => stickyMessages.push(text),
      beginStickyMove: () => allowMove
    };
    K.attach(stickyHost);
    await stickyActions["drag-object"]();
    assert.deepEqual(stickyMessages, [], "aborted beginStickyMove does not print 'Drag ...'");
    await stickyActions["move-selection"]();
    assert.deepEqual(stickyMessages, [], "aborted move-selection does not print 'Move without wires ...'");
    allowMove = true;
    await stickyActions["drag-object"]();
    assert.equal(stickyMessages.length, 1);
    assert.match(stickyMessages[0], /Drag wire/);
    await stickyActions["move-selection"]();
    assert.equal(stickyMessages.length, 2);
    assert.match(stickyMessages[1], /Move without wires/);
  }
});
