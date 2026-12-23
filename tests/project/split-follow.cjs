"use strict";
// Schematic | Board split with Follow (app/shell/navigation/split-follow.js), headless: counterpart resolution, the follow
// target, the in-view test and camera clamp, the eased camera (full, reduced, off) and Follow end to end
// against a fake two-pane editor host. The active pane never moves and never takes focus.
const assert=require("node:assert/strict");
require("../../app/kernel/model/model.js");require("../../app/packages/library/parts.js");require("../../app/packages/translator-worker/import-link.js");require("../../app/packages/connectivity/connectivity.js");
require("../../app/kernel/model/hierarchy.js");require("../../app/shell/workbench/nav-common.js");require("../../app/shell/navigation/crossprobe.js");require("../../app/shell/workbench/editor-motion.js");require("../../app/shell/navigation/split-follow.js");
const A=Waffle,C=WaffleNavCommon,X=WaffleCrossProbe,F=WaffleSplitFollow,M=WaffleMotion;
const clone=o=>JSON.parse(JSON.stringify(o));
const project=WaffleParts.example(),defs=new Map(project.library.map(d=>[d.id,d]));
const sch=project.documents.find(d=>d.kind==="schematic"),pcb=project.documents.find(d=>d.kind==="pcb");
const part=(d,ref)=>d.items.find(i=>i.kind==="part"&&i.ref===ref);
const near=(a,b,eps=1e-6)=>Math.abs(a-b)<=eps*Math.max(1,Math.abs(a),Math.abs(b));

// ---------------------------------------------------------------- counterpart resolution
assert.equal(F.counterpartFor(project,defs,sch.id,[]),pcb.id,"a schematic pairs with its board");
assert.equal(F.counterpartFor(project,defs,pcb.id,[]),sch.id,"a board pairs with its schematic");
assert.equal(F.counterpartFor({documents:[sch]},defs,sch.id,[]),null,"no board: nothing to split with");
{
  // Two sheets: R1 lives on the second one. Two boards: the second is empty.
  const p=clone(project),s1=p.documents.find(d=>d.kind==="schematic"),b=p.documents.find(d=>d.kind==="pcb");
  const r1=part(s1,"R1");s1.items=s1.items.filter(i=>i!==r1);
  const s2={...clone(s1),id:"sheet-2",name:"Power",items:[r1]};p.documents.splice(1,0,s2);
  p.documents.push({...clone(b),id:"board-2",name:"Spare board",items:[],outline:[]});
  const d2=new Map(p.library.map(d=>[d.id,d]));
  assert.equal(F.counterpartFor(p,d2,b.id,[part(b,"R1").id]),"sheet-2","a board picks the sheet of the selected part");
  assert.equal(F.counterpartFor(p,d2,b.id,[part(b,"U1").id]),s1.id,"... and another part's sheet");
  assert.equal(F.counterpartFor(p,d2,b.id,[]),s1.id,"nothing selected: the first schematic");
  const vin=b.items.find(i=>i.kind==="track"&&i.net==="VIN");
  assert.equal(F.counterpartFor(p,d2,b.id,[vin.id]),s1.id,"a selected track picks a sheet that carries its net");
  assert.equal(F.counterpartFor(p,d2,s1.id,[]),b.id,"a sheet picks the board holding most of its parts, not the empty one");
  assert.equal(F.counterpartFor(p,d2,"sheet-2",[r1.id]),b.id,"a part's board");
  // A board implements the sheets of its stored scope (board.sync.scope): that board, not the guess.
  require("../../app/kernel/model/hierarchy.js");
  p.documents.find(d=>d.id==="board-2").sync={scope:["sheet-2"]};
  assert.equal(F.counterpartFor(p,d2,"sheet-2",[]),"board-2","a sheet picks the board that implements it");
  assert.equal(F.counterpartFor(p,d2,"board-2",[]),"sheet-2","a board picks a sheet it implements");
  assert.equal(F.counterpartFor(p,d2,s1.id,[]),b.id,"other sheets keep the guess");
}

// ---------------------------------------------------------------- follow target
const u1s=part(sch,"U1"),u1b=part(pcb,"U1");
{
  const t=F.followTarget(project,defs,sch.id,[u1s.id],{toId:pcb.id});
  assert.equal(t.docId,pcb.id);assert.deepEqual(t.ids,[u1b.id],"a part maps to its footprint");
  {const ib=C.itemBox(pcb,defs,u1b);assert.ok(t.box[0]<=ib[0]&&t.box[1]<=ib[1]&&t.box[2]>=ib[2]&&t.box[3]>=ib[3],"the box covers the body");for(const p of A.pins(u1b,defs.get(u1b.def),"pcb"))assert.ok(C.inside(p.at,t.box),"and every pad");}assert.equal(t.label,"U1");
  const back=F.followTarget(project,defs,pcb.id,[u1b.id],{toId:sch.id});
  assert.equal(back.docId,sch.id);assert.deepEqual(back.ids,[u1s.id],"and back");
  // A click on a pin: the pad on the board, not the whole part.
  const pin=A.pins(u1s,defs.get(u1s.def),"schematic").find(p=>!p.hidden);
  const tp=F.followTarget(project,defs,sch.id,[u1s.id],{toId:pcb.id,point:pin.at});
  assert.equal(tp.kind,"pin");assert.equal(tp.label,"U1-"+pin.number);
  const pb=C.itemBox(pcb,defs,u1b);
  assert.ok(tp.box[2]-tp.box[0]<pb[2]-pb[0]+8,"the pin box is pad-sized");
  // Copper selection: the net's wires on the sheet.
  const vin=pcb.items.find(i=>i.kind==="track"&&i.net==="VIN");
  const tn=F.followTarget(project,defs,pcb.id,[vin.id],{toId:sch.id});
  assert.equal(tn.docId,sch.id);assert.equal(tn.kind,"net");assert.ok(tn.ids.length>0&&tn.box);
  // Nothing selected but a highlighted net (Ctrl/⌘+click): the net in the other document.
  const th=F.followTarget(project,defs,pcb.id,[],{toId:sch.id,highlight:"VIN"});
  assert.equal(th.label,"net VIN");assert.ok(th.box);
  assert.equal(F.followTarget(project,defs,pcb.id,[],{toId:sch.id}),null,"nothing selected, nothing to follow");
  // Several parts: one camera over all of them.
  const rs=part(sch,"R1"),cs=part(sch,"C1");
  const tm=F.followTarget(project,defs,sch.id,[rs.id,cs.id],{toId:pcb.id});
  assert.equal(tm.ids.length,2);assert.equal(tm.label,"2 parts");
  assert.ok(C.inside(C.itemBox(pcb,defs,part(pcb,"R1")).slice(0,2),tm.box)&&C.inside(C.itemBox(pcb,defs,part(pcb,"C1")).slice(2),tm.box),"one box over both");
}

// ---------------------------------------------------------------- in view, camera clamp
{
  const W=800,H=600,box=[10,10,14,13];
  const fit=F.cameraFor(box,W,H,{cx:0,cy:0,scale:4,referenceScale:4,flipped:true},"pcb");
  assert.equal(fit.flipped,true,"a flipped board stays flipped");
  assert.ok(Math.min(W,H)/fit.scale>=F.MIN_SPAN.pcb-1e-9,"a small part is not zoomed in absurdly far");
  assert.ok(near(fit.cx,12)&&near(fit.cy,11.5),"centred on the part");
  const big=[0,0,400,300],fb=F.cameraFor(big,W,H,{cx:0,cy:0,scale:1,referenceScale:1},"pcb");
  assert.ok(400*fb.scale<=W*(1-.3)+1e-6,"a big target fits with margin");
  assert.ok(F.inView(box,fit,W,H,"pcb"),"the fitted camera has it in view");
  assert.ok(!F.inView(box,{cx:100,cy:100,scale:10},W,H,"pcb"),"off screen: move");
  assert.ok(!F.inView([79,10,83,13],{cx:12,cy:11.5,scale:10},W,H,"pcb"),"at the edge (inside the comfort inset): move");
  assert.ok(!F.inView(box,{cx:12,cy:11.5,scale:.5},W,H,"pcb"),"in view but a speck on a zoomed-out board: zoom in");
  assert.ok(F.inView([12,11.4,12.2,11.6],{cx:12,cy:11.5,scale:Math.min(W,H)/F.MIN_SPAN.pcb},W,H,"pcb"),"a speck already at the closest Follow zoom: stay");
  const sf=F.cameraFor([0,0,2,2],W,H,{cx:0,cy:0,scale:1},"schematic");
  assert.ok(Math.min(W,H)/sf.scale>=F.MIN_SPAN.schematic-1e-9,"schematic minimum span");
}

// ---------------------------------------------------------------- glide: full motion, reduced, off
let frames=[];
globalThis.requestAnimationFrame=f=>{frames.push(f);return frames.length;};
function pump(ms=1000,step=16){let t=0;for(let i=0;i<500&&frames.length;i++){const q=frames;frames=[];t+=step;for(const f of q)f(t);if(t>ms)break;}}
function fakePane(cam,{w=800,h=600}={}){
  const log={restores:0,moving:0,settle:0,focus:0,cams:[]};
  let c={...cam};
  return {log,active:false,docId:null,canvas:{clientWidth:w,clientHeight:h,focus(){log.focus++;},getBoundingClientRect:()=>({left:0,top:0}),parentElement:null},
    view:{camera:()=>({...c}),restoreCamera(n){c={...n};log.restores++;log.cams.push({...n});},moving(){log.moving++;},settle(){log.settle++;},
      worldToScreen:([x,y])=>[(x-c.cx)*c.scale+w/2,(y-c.cy)*c.scale+h/2]}};
}
{
  const box=C.itemBox(pcb,defs,u1b),start={cx:-200,cy:-200,scale:2,referenceScale:2};
  let paints=0;
  const p=fakePane(start),r=F.glide(p,box,{kind:"pcb",level:"full",repaint:()=>paints++});
  assert.equal(r,"moved");
  assert.equal(p.log.restores,0,"nothing moves before the first frame");
  pump();
  const want=F.cameraFor(box,800,600,start,"pcb"),got=p.view.camera();
  assert.ok(p.log.restores>=5,"the camera eases over several frames ("+p.log.restores+")");
  assert.ok(near(got.cx,want.cx)&&near(got.cy,want.cy)&&near(got.scale,want.scale),"and lands on the target camera");
  assert.ok(p.log.moving>0&&p.log.settle>=1,"gesture frames, then an exact frame");
  assert.equal(paints,p.log.restores,"one repaint per camera step");
  const d=p.log.cams.map(c=>Math.hypot(c.cx-want.cx,c.cy-want.cy));
  for(let i=1;i<d.length;i++)assert.ok(d[i]<=d[i-1]+1e-9,"the camera only ever gets closer");
  assert.ok(p.log.cams.every(c=>c.scale>0&&c.referenceScale===2),"scales stay positive; the reference scale is kept");
  // Already comfortably in view: no move at all.
  const q=fakePane(want),r2=F.glide(q,box,{kind:"pcb",level:"full"});
  assert.equal(r2,"in-view");assert.equal(q.log.restores,0);assert.equal(frames.length,0,"no frames requested");
  // force (the explicit Ctrl/⌘+double-click probe) moves even then.
  assert.equal(F.glide(q,box,{kind:"pcb",level:"reduced",force:true}),"jumped");
  // Reduced motion: no travel; the camera lands in one step, no animation frames.
  const rp=fakePane(start),r3=F.glide(rp,box,{kind:"pcb",level:"reduced"});
  assert.equal(r3,"jumped");assert.equal(rp.log.restores,1);assert.equal(frames.length,0,"reduced motion requests no frames");
  assert.ok(near(rp.view.camera().scale,want.scale));
  // Off: the same.
  const op=fakePane(start);assert.equal(F.glide(op,box,{kind:"pcb",level:"off"}),"jumped");assert.equal(frames.length,0);
  // The system setting, read by WaffleMotion: data-motion=reduce on the root.
  const was=globalThis.document;globalThis.document={documentElement:{getAttribute:k=>k==="data-motion"?"reduce":null}};
  try{assert.equal(M.level(),"reduced");const sp=fakePane(start);assert.equal(F.glide(sp,box,{kind:"pcb"}),"jumped");assert.equal(frames.length,0);}
  finally{if(was===undefined)delete globalThis.document;else globalThis.document=was;}
  // A new glide interrupts the one in flight and starts from wherever the camera is.
  const ip=fakePane(start);F.glide(ip,box,{kind:"pcb",level:"full"});pump(48);
  const mid=ip.view.camera(),other=C.itemBox(pcb,defs,part(pcb,"J1"));
  F.glide(ip,other,{kind:"pcb",level:"full"});pump();
  const w2=F.cameraFor(other,800,600,mid,"pcb");
  assert.ok(near(ip.view.camera().cx,w2.cx)&&near(ip.view.camera().cy,w2.cy),"the second target wins");
}

// ---------------------------------------------------------------- Follow end to end (fake two-pane host)
{
  const actions=new Map(),listeners=new Map(),infos=[];
  let current=sch.id,selection=[],highlight="",split=true,opened=[];
  const active=fakePane({cx:0,cy:0,scale:4,referenceScale:4});active.active=true;
  const other=fakePane({cx:-300,cy:-300,scale:1,referenceScale:1});
  const shown=[];
  const host={
    project:()=>project,defs:()=>defs,doc:()=>project.documents.find(d=>d.id===current),currentId:()=>current,
    docById:id=>project.documents.find(d=>d.id===id),selection:()=>[...selection],highlight:()=>highlight,drag:()=>null,
    panes:()=>split?[{...active,docId:current,active:true},{...other,docId:other.docId,active:false}]:[{...active,docId:current,active:true}],
    showInOther(id){if(!split)return false;shown.push(id);other.docId=id;return true;},
    openSplit(o,id,f){opened.push([o,id,f]);split=true;other.docId=id;},
    hit:()=>null,info:t=>infos.push(t),act:()=>{},
    registerAction:(id,f)=>actions.set(id,f),on:(t,f)=>{(listeners.get(t)||listeners.set(t,[]).get(t)).push(f);}
  };
  other.docId=pcb.id;
  F.attach(host);
  assert.ok(actions.has("split-counterpart")&&actions.has("split-follow"),"actions registered");
  assert.equal(F.follow(),true,"Follow is on by default");
  assert.ok(F.enabled(),"a schematic | board split enables it");
  // A selection in the active (schematic) pane moves the board pane to the footprint.
  selection=[u1s.id];F._run();pump();
  const box=C.itemBox(pcb,defs,u1b),cam=other.view.camera();
  assert.ok(F.inView(box,cam,800,600,"pcb"),"the board pane shows U1");
  assert.equal(active.log.restores,0,"the active pane's camera never moves");
  assert.equal(active.log.focus+other.log.focus,0,"no pane takes focus");
  assert.ok(shown.every(id=>id===pcb.id),"the other pane keeps the board");
  // The same selection again: no new camera work.
  const n=other.log.restores;F._run();pump();assert.equal(other.log.restores,n,"an unchanged selection does nothing");
  // A target already in view: Follow leaves the camera alone.
  selection=[part(sch,"R1").id];
  const near1=F.cameraFor(C.itemBox(pcb,defs,part(pcb,"R1")),800,600,other.view.camera(),"pcb");other.view.restoreCamera(near1);
  const m=other.log.restores;F._run();pump();assert.equal(other.log.restores,m,"no-op when the target is in view");
  // Follow off: nothing moves; back on: it catches up with the selection.
  F.setFollow(false,true);assert.equal(F.enabled(),false);
  selection=[part(sch,"J1").id];other.view.restoreCamera({cx:-500,cy:-500,scale:1,referenceScale:1});
  const k=other.log.restores;F._run();pump();assert.equal(other.log.restores,k,"Follow off: the other pane stays");
  F.setFollow(true,true);F._run();pump();
  assert.ok(F.inView(C.itemBox(pcb,defs,part(pcb,"J1")),other.view.camera(),800,600,"pcb"),"Follow on again: J1 on the board");
  // A highlighted net with nothing selected (Ctrl/⌘+click) follows the net.
  selection=[];highlight="VIN";other.view.restoreCamera({cx:-500,cy:-500,scale:1,referenceScale:1});
  F._run();pump();
  assert.ok(F.inView(X.netObjects(pcb,defs,"VIN").box,other.view.camera(),800,600,"pcb"),"the net follows");
  highlight="";
  // Two panes of the same kind: Follow does not apply.
  other.docId=sch.id;assert.equal(F.enabled(),false,"same kind in both panes: no Follow");
  // split-counterpart with the split open swaps the other pane to the counterpart and turns Follow on.
  F.setFollow(false,true);shown.length=0;
  actions.get("split-counterpart")();
  assert.deepEqual(shown.slice(0,1),[pcb.id],"the other pane swaps to the board");assert.equal(F.follow(),true,"Follow on");
  // Without a split it opens one without taking focus.
  split=false;opened.length=0;
  actions.get("split-counterpart")();
  assert.deepEqual(opened[0].slice(0,2),["right",pcb.id]);assert.equal(opened[0][2].focus,false,"the active pane keeps focus");
  assert.ok(infos.some(t=>/Follow on/.test(t)),"status says Follow is on");
  // From the board: the sheet.
  current=pcb.id;split=true;other.docId=pcb.id;shown.length=0;
  actions.get("split-counterpart")();assert.equal(shown[0],sch.id);
}

// ---------------------------------------------------------------- multichannel & hierarchical split-follow
{
  const {appFile} = require("../support/app-source-paths.cjs");
  for (const m of ["sch-objects", "hierarchy", "board-edit", "multichannel", "rooms", "rules"]) require(appFile(m + ".js")); // copies keep clearance (rules.js)
  const S = WaffleSchObjects, H = WaffleHierarchy, M = WaffleMultichannel;
  const mc = WaffleParts.example(), child = mc.documents[0], board = mc.documents[1];
  const top = A.sheet("schematic", "Top"); mc.documents.unshift(top);
  top.items.push(S.make("sheetsymbol", [40, 0], {name:"Repeat(CH,1,4)", sheet:child.id}));
  const mcDefs = new Map(mc.library.map(d => [d.id, d]));
  M.applySync(mc, M.syncPlan(mc, board.id, mcDefs));
  M.applyReplicate(mc, M.replicatePlan(mc, board.id, mcDefs, {reference:"CH1"}), mcDefs);

  // Add a spare empty board so counterpartFor has to pick the real board/sheet.
  const spareBoard = {...clone(board), id:"spare-pcb", name:"Spare", items:[], rooms:[]};
  mc.documents.push(spareBoard);

  // Compiled net highlight follow: PCB VIN_CH2 -> schematic child, and schematic local VIN -> PCB VIN_CH1.
  const vinFollowSch = F.followTarget(mc, mcDefs, board.id, [], {toId:child.id, highlight:"VIN_CH2"});
  assert.equal(vinFollowSch.docId, child.id);
  assert.equal(vinFollowSch.net, "VIN_CH2");
  assert.ok(vinFollowSch.ids.some(id => child.items.find(i => i.id === id)?.text === "VIN"));
  const vinFollowBoard = F.followTarget(mc, mcDefs, child.id, [], {toId:board.id, highlight:"VIN"});
  assert.equal(vinFollowBoard.docId, board.id);
  assert.equal(vinFollowBoard.net, "VIN_CH1");
  assert.ok(vinFollowBoard.ids.length > 0);
  // Selected track VIN_CH2 picks Child over Top in counterpartFor.
  const trCh2 = board.items.find(i => i.kind === "track" && i.net === "VIN_CH2");
  assert.equal(F.counterpartFor(mc, mcDefs, board.id, [trCh2.id]), child.id);
  const wVin = child.items.find(i => i.kind === "wire" && X.netOf(child, mcDefs, i) === "VIN");
  assert.equal(F.counterpartFor(mc, mcDefs, child.id, [wVin.id]), board.id);

  // Unlinked channel parts: counterpartFor normalizes suffix and index refs.
  for (const item of [...child.items, ...board.items]) if (item.kind === "part") {delete item.link; delete item.sourceLink;}
  const r1Ch2 = board.items.find(i => i.kind === "part" && i.ref === "R1_CH2");
  const r1Sch = child.items.find(i => i.kind === "part" && i.ref === "R1");
  assert.equal(F.counterpartFor(mc, mcDefs, board.id, [r1Ch2.id]), child.id);
  assert.equal(F.counterpartFor(mc, mcDefs, child.id, [r1Sch.id]), board.id);
  assert.equal(F.counterpartFor(mc, mcDefs, child.id, []), board.id);
  mc.multichannel = {naming:"index"};
  board.items.filter(i => i.kind === "part" && /^R1_CH\d$/.test(i.ref)).forEach((p, idx) => {p.ref = "R" + (idx + 1) + "01";});
  const r201 = board.items.find(i => i.kind === "part" && i.ref === "R201");
  assert.equal(F.counterpartFor(mc, mcDefs, board.id, [r201.id]), child.id);
  assert.equal(F.counterpartFor(mc, mcDefs, child.id, [r1Sch.id]), board.id);

  // Flat project with WaffleHierarchy loaded: R1_CH1 does NOT match R1.
  const flat = clone(project);
  const fSch = flat.documents.find(d => d.kind === "schematic"), fPcb = flat.documents.find(d => d.kind === "pcb");
  const fSpare = {...clone(fSch), id:"flat-spare", name:"Spare"};
  flat.documents.unshift(fSpare);
  for (const i of [...fSch.items, ...fPcb.items]) if (i.kind === "part") delete i.link;
  const fr1 = part(fPcb, "R1"); fr1.ref = "R1_CH1";
  const fDefs = new Map(flat.library.map(d => [d.id, d]));
  assert.equal(F.counterpartFor(flat, fDefs, fPcb.id, [fr1.id]), fSpare.id, "flat R1_CH1 does not false-match R1 when WaffleHierarchy is loaded");

  // Hierarchical renamed net follow (OUT_A <-> M1_OUT).
  const hp = A.project("Hier follow", [clone(mc.library[0])]);
  const htop = hp.documents[0], hpcb = hp.documents[1], hsub = A.sheet("schematic", "Sub");
  hp.documents.splice(1, 0, hsub);
  const rDef = hp.library[0], hdefs = new Map([[rDef.id, rDef]]);
  const rSub = {id:"hf-r1", kind:"part", def:rDef.id, ref:"R1", x:0, y:0};
  const rPin = A.pins(rSub, rDef, "schematic")[0];
  const subWire = {id:"hf-sub-w", kind:"wire", points:[rPin.at, [rPin.at[0] + 10, rPin.at[1]]]};
  const subPort = {...S.make("port", [rPin.at[0] + 10, rPin.at[1]], {text:"OUT_A", io:"output"}), id:"hf-sub-p"};
  hsub.items.push(rSub, subWire, subPort);
  const sym = {...S.make("sheetsymbol", [20, 0], {name:"U_Sub", sheet:hsub.id,
    entries:[{id:"e-out", name:"OUT_A", side:"left", offset:5.08, io:"output"}]}), id:"hf-sym"};
  const ep = S.entryPoint(sym, sym.entries[0]);
  htop.items.push(sym, {id:"hf-top-w", kind:"wire", points:[ep, [ep[0] - 10, ep[1]]]},
    {id:"hf-top-l", kind:"netlabel", text:"M1_OUT", x:ep[0] - 10, y:ep[1]});
  hpcb.items.push({id:"hf-pcb-t", kind:"track", net:"M1_OUT", layer:"Top", width:.2, points:[[0, 0], [5, 0]]});
  hp.erc = {scope:"hierarchical"};
  assert.equal(F.followTarget(hp, hdefs, hsub.id, [], {toId:hpcb.id, highlight:"OUT_A"}).net, "M1_OUT");
  assert.deepEqual(F.followTarget(hp, hdefs, hpcb.id, [], {toId:hsub.id, highlight:"M1_OUT"}).ids.sort(), ["hf-sub-p", "hf-sub-w"]);
  void H;
}
console.log("PASS split-follow: counterpart, follow target, in-view no-op, clamp, eased camera, reduced motion, Follow end to end");
