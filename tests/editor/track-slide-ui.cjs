"use strict";
// A pointer drag on a PCB track segment slides it (WaffleRouter.slideSession through the editor's drag re-route
// plumbing): Esc restores, a drop is one undo step, Alt as the drag starts keeps today's rigid move, and the drag's
// settle rebuilds the teardrops of the slid track. A dimension follows a live number that comes during a drag, and a board
// opened with one left behind, but not a released one.
const assert=require("node:assert/strict");
const {setup}=require("../integration/integration.cjs");
async function run(){
  const {window,document,folders}=await setup({demo:false});
  const canvas=document.getElementById("canvas"),status=()=>document.getElementById("status").textContent;
  const action=name=>{const button=document.querySelector('[data-action="'+name+'"]');assert.ok(button&&!button.disabled,name);button.click();};
  const pad=(number,x,y)=>({number,x,y,w:.8,h:.8,shape:"rect",layer:"Top"});
  const def={id:"d2",name:"D2",prefix:"U",footprint:{name:"D2",shapes:[],pads:[pad("1",-1,0),pad("2",1,0)]}};
  const project=Waffle.project("Slide",[def]),board=Waffle.sheet("pcb","Board");
  board.grid=.25;board.outline=[[-6,-8],[22,-8],[22,10],[-6,10]];
  const bump=[[1,0],[3,0],[5,2],[11,2],[13,0],[15,0]];
  board.items=[{id:"U1",kind:"part",def:"d2",ref:"U1",x:0,y:0,angle:0,pinNets:{1:"X",2:"A"}},{id:"U2",kind:"part",def:"d2",ref:"U2",x:16,y:0,angle:0,pinNets:{1:"A",2:"Y"}},
    {id:"t",kind:"track",net:"A",layer:"Top",width:.25,points:bump.map(p=>p.slice())},
    {id:"arc",kind:"track",net:"",layer:"Top",width:.25,arc:{kind:"arc",c:[8,-5],r:2,start:0,end:180,ccw:true},points:Waffle.arcProjection({kind:"arc",c:[8,-5],r:2,start:0,end:180,ccw:true})},
    {id:"mech",kind:"track",net:"",layer:"Keepout",width:.2,points:[[18,-6],[18,-2],[20,-2]]},
    {id:"live",kind:"via",x:2,y:8,diameter:.6,drill:.3,net:"",layer:"Multi"},
    {id:"dim",kind:"graphic",layer:"Mechanical",width:.1,points:[[0,8],[1,8]],dimension:{type:"aligned",offset:1,refs:[null,{id:"live"}]}}];
  project.documents=[board];
  await folders.openModel(project,"Slide.waffle");
  const h=WaffleNavHost,coord=h.view();
  coord.fit(h.doc(),h.defs(),"board");h.redraw();
  function send(type,p,extra={}){
    const [clientX,clientY]=coord.worldToScreen(p),e=new window.Event(type,{bubbles:true,cancelable:true});
    Object.assign(e,{button:0,pointerId:1,clientX,clientY,...extra});canvas.dispatchEvent(e);
  }
  const key=k=>{const e=new window.Event("keydown",{bubbles:true,cancelable:true});Object.assign(e,{key:k,code:k});canvas.dispatchEvent(e);};
  const pointsOf=async id=>(await folders.save()).documents[0].items.find(i=>i.id===id).points,pts=()=>pointsOf("t");
  const slid=[[1,0],[3,0],[6,3],[10,3],[13,0],[15,0]];
  // Drag, then Esc: the board is as before.
  send("pointerdown",[8,2]);send("pointermove",[8,3]);
  assert.match(status(),/^Slide · .* · 1\.000 mm/);
  assert.deepEqual(h.doc().items.find(i=>i.id==="t").points,bump,"the model is not moved while sliding (the preview shows the slide)");
  key("Escape");send("pointerup",[8,3]);
  assert.deepEqual(await pts(),bump);
  // Drag and release: one undo step.
  send("pointerdown",[8,2]);send("pointermove",[8,2.5]);send("pointermove",[8,3]);send("pointerup",[8,3]);
  assert.deepEqual(await pts(),slid);
  action("undo");assert.deepEqual(await pts(),bump);
  action("redo");assert.deepEqual(await pts(),slid);
  action("undo");
  // Alt as the drag starts takes the other behaviour: a rigid move.
  const rigid=async()=>{const p=await pts(),d=[p[0][0]-bump[0][0],p[0][1]-bump[0][1]];
    assert.ok(Math.hypot(...d)>.5,"moved");p.forEach((q,i)=>assert.deepEqual([q[0]-bump[i][0],q[1]-bump[i][1]].map(v=>Math.round(v*1e6)/1e6),d.map(v=>Math.round(v*1e6)/1e6)));};
  send("pointerdown",[8,2]);send("pointermove",[8,3],{altKey:true});send("pointerup",[8,3]);
  await rigid();action("undo");assert.deepEqual(await pts(),bump);
  // A press on the track's end vertex is not a slide (the drag moves the track as before).
  send("pointerdown",[15,0]);send("pointermove",[15,1]);send("pointerup",[15,1]);
  const end=await pts();assert.notDeepEqual(end,bump);assert.ok(!/^Slide/.test(status()));
  action("undo");
  // A track the slide refuses (an arc) moves rigidly as before, with the reason shown; a non-copper track simply moves.
  let live=2;globalThis.ATRIUM_UNDO_VERIFY="throw";
  for(const [id,at,message] of [["arc",[8,-7],/^Arc tracks do not slide yet; moving the track\.$/],["mech",[18,-4],null]]){
    const before=await pointsOf(id);
    send("pointerdown",at);send("pointermove",[at[0]+1,at[1]]);
    if(message)assert.match(status(),message);else assert.ok(!/Slide|slide/.test(status()),status());
    // A live number changes another object meanwhile, and its dimension: what the drag has moved is no part of that.
    const via=h.doc().items.find(i=>i.id==="live"),x=++live;
    h.derive(()=>{via.x=x;},{source:"numeric-field",touched:[{doc:h.doc(),items:[via]}]});
    // Refilled copper lands under the drag, which has moved the object again by then.
    assert.ok(h.drag()?.before,"the drag goes on");
    h.derive(()=>{(h.doc().pcbDrawing||={annotations:{}}).pours=[];},{source:"pours",touched:[{doc:h.doc(),items:[],fields:["pcbDrawing"]}]});
    send("pointerup",[at[0]+1,at[1]]);
    const after=await pointsOf(id);
    after.forEach((q,i)=>assert.deepEqual([q[0]-before[i][0],q[1]-before[i][1]].map(v=>Math.round(v*1e6)/1e6),[1,0],id+" moves rigidly"));
    assert.deepEqual((await pointsOf("dim"))[1],[x,8]);
    action("undo");assert.deepEqual(await pointsOf(id),before);
  }
  // Two boards with the dimension left behind: opened, both show it where its via is and the project is saved. Released, they
  // open as they were frozen, and the draft made of them has the dimensions follow in its one step.
  const R=await WaffleLazy.need("WaffleRevisionStore"),behind=structuredClone(project),reach=()=>h.project().documents.map(d=>d.items.find(i=>i.dimension).points[1][0]);
  await WaffleLazy.need("WaffleRevisionReview");
  const [via,dim]=["live","dim"].map(id=>behind.documents[0].items.find(i=>i.id===id));dim.points=[[0,8],[1,8]];
  behind.documents.push({...Waffle.sheet("pcb","Other"),id:"other",items:[{...via,id:"via"},{...structuredClone(dim),id:"on",dimension:{...dim.dimension,refs:[null,{id:"via"}]}}]});
  const frozen=structuredClone(behind);R.freeze(frozen,{letter:"A",checks:[]});
  await h.replaceProject(behind,{force:true,dirty:false});
  assert.deepEqual([reach(),h.isDirty()],[[2,2],false]);
  await h.replaceProject(frozen,{force:true,dirty:false});
  R.checkWorkingRelease(h.project());assert.deepEqual([reach(),h.isDirty()],[[1,1],false]);
  const steps=h.undoSteps().history.length;
  WaffleRevisionRecord.allow(()=>h.edit(()=>R.newFrom(h.project(),null),"New revision",[{fields:["revision"]}]),h.project());
  assert.deepEqual([reach(),h.undoSteps().history.length],[[2,2],steps+1]);
  WaffleUndoStore.sync(h.project());globalThis.ATRIUM_UNDO_VERIFY=undefined;
  // Teardrops at the ends of a slid track go stale and the drag's settle rebuilds them (board-edit.js settle).
  const td=Waffle.project("Teardrops",[def]),tb=Waffle.sheet("pcb","Board");
  tb.grid=.25;tb.outline=board.outline;
  tb.items=[{id:"U1",kind:"part",def:"d2",ref:"U1",x:0,y:0,angle:0,pinNets:{1:"X",2:"A"}},{id:"U2",kind:"part",def:"d2",ref:"U2",x:16,y:0,angle:0,pinNets:{1:"A",2:"Y"}},
    {id:"s",kind:"track",net:"A",layer:"Top",width:.25,points:[[1,0],[15,0]]}];
  const defs=new Map([[def.id,def]]),drops=WaffleTeardrops.plan(tb,defs,{style:"straight"});
  WaffleTeardrops.apply(tb,drops);
  await folders.save();const tearsOf=d=>d.items.filter(i=>i.teardrop&&i.teardropTrack==="s");
  const before=tearsOf(tb).map(i=>i.points);
  assert.equal(before.length,2,"both pad ends have a teardrop");
  td.documents=[tb];
  await folders.openModel(td,"Teardrops.waffle");
  coord.fit(h.doc(),h.defs(),"board");h.redraw();
  send("pointerdown",[8,0]);send("pointermove",[8,1]);send("pointerup",[8,1]);
  const after=(await folders.save()).documents[0];
  assert.deepEqual(after.items.find(i=>i.id==="s").points,[[1,0],[2,1],[14,1],[15,0]],"slid with jogs at the pads");
  const tears=tearsOf(after);
  assert.equal(tears.length,2,"the teardrops are rebuilt, not dropped");
  assert.notDeepEqual(tears.map(i=>i.points),before,"they follow the new jogs");
  assert.deepEqual(WaffleRules.staleTeardrops(after,defs),[],"and are current");
  console.log("PASS track slide: live preview, Esc, one undo step, redo, Alt keeps the rigid move, teardrops rebuilt, dimensions followed outside an edit.");
}
require("../support/async-suite.cjs")(run);
