"use strict";
// A pointer drag on a PCB track segment slides it (WaffleRouter.slideSession through the editor's drag re-route
// plumbing): Esc restores, a drop is one undo step, Preferences › Routing › Dragging a track = Move (or Alt as the
// drag starts) keeps today's rigid move.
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
    {id:"t",kind:"track",net:"A",layer:"Top",width:.25,points:bump.map(p=>p.slice())}];
  project.documents=[board];
  await folders.openModel(project,"Slide.waffle");
  const h=WaffleNavHost,coord=h.view();
  coord.fit(h.doc(),h.defs(),"board");h.redraw();
  function send(type,p,extra={}){
    const [clientX,clientY]=coord.worldToScreen(p),e=new window.Event(type,{bubbles:true,cancelable:true});
    Object.assign(e,{button:0,pointerId:1,clientX,clientY,...extra});canvas.dispatchEvent(e);
  }
  const key=k=>{const e=new window.Event("keydown",{bubbles:true,cancelable:true});Object.assign(e,{key:k,code:k});canvas.dispatchEvent(e);};
  const pts=async()=>(await folders.save()).documents[0].items.find(i=>i.id==="t").points;
  const slid=[[1,0],[3,0],[6,3],[10,3],[13,0],[15,0]];
  // Drag, then Esc: the board is as before.
  send("pointerdown",[8,2]);send("pointermove",[8,3]);
  assert.match(status(),/^Slide · .* · 1 mm/);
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
  // Preferences › Routing › Dragging a track segment = Move: today's rigid move; Alt then slides.
  WafflePrefs.set("routing.dragTrack","move");
  send("pointerdown",[8,2]);send("pointermove",[8,3]);send("pointerup",[8,3]);
  await rigid();action("undo");
  send("pointerdown",[8,2]);send("pointermove",[8,3],{altKey:true});send("pointerup",[8,3]);
  assert.deepEqual(await pts(),slid);action("undo");
  WafflePrefs.set("routing.dragTrack","slide");
  // A press on the track's end vertex is not a slide (the drag moves the track as before).
  send("pointerdown",[15,0]);send("pointermove",[15,1]);send("pointerup",[15,1]);
  const end=await pts();assert.notDeepEqual(end,bump);assert.ok(!/^Slide/.test(status()));
  console.log("PASS track slide: live preview, Esc, one undo step, redo, Alt and the Move preference keep the rigid move.");
}
run().catch(e=>{console.error(e);process.exitCode=1;});
