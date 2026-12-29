"use strict";
const assert = require("node:assert/strict");
for (const name of ["model","board-shape","pcb-appearance","pcb-pours","spatial","connectivity","canvas"])
  require(require("../support/app-source-paths.cjs").appFile(name + ".js"));

const defs = new Map();
function board() {
  const d = Waffle.sheet("pcb","Retained copper");
  WaffleBoardShape.apply(d,{...WaffleBoardShape.rect({x:0,y:10,width:20,height:10}),
    cutouts:[WaffleBoardShape.rect({x:9,y:7,width:2,height:4}).contour]});
  d.items = [["a",2],["b",4],["hole",10],["c",14]].map(([id,x])=>
    ({id,kind:"via",x,y:5,diameter:0.8,drill:0.3,layer:"Multi",net:"SIG"}));
  d.pcbDrawing = {pours:[WafflePCBPours.region([[[1,4],[5,4],[5,6],[1,6]]],"Top","SIG",
    {links:[["a",0],["b",0]]})]};
  WafflePCBPours.storeSignature(d,defs);
  return d;
}

let doc = board(), modified = false, requests = 0, inspected = 0, revision = 0;
let state = "stale", display = "source";
const physical = WaffleConnectivity;
globalThis.WaffleNavHost = {doc:()=>doc,revision:()=>revision,folderProject:()=>({modified:()=>modified})};
globalThis.WaffleLazy = {need(name) {
  assert.equal(name,"WafflePolygonPour");
  requests++;
  return new Promise(()=>{});
}};
globalThis.WaffleConnectivity = {...physical,inspect(...args) { inspected++;return physical.inspect(...args); }};
const view = WaffleCanvas.create({getContext:()=>({})}), I=view.internals();
const overlay = () => I.airwireConnectivity(doc,defs);
const source = JSON.stringify(doc);
const page = require("../support/follow.cjs").page();
globalThis.WafflePower = {visible:()=>false};
globalThis.WaffleKernelHost?.provide?.("power", globalThis.WafflePower);
assert.equal(overlay(),null);
assert.equal(requests,0,"a hidden view starts no contact service");
delete globalThis.WafflePower;
globalThis.WaffleKernelHost?.provide?.("power", null);
assert.equal(overlay(),null);
assert.equal(overlay(),null);
assert.equal(requests,1);
assert.equal(inspected,0);
globalThis.WafflePolygonPour = {state:()=>state,displayState:()=>display,verifying:()=>state==="stale"&&display==="source",
  contactRegions:d=>state==="source"?d.pcbDrawing.pours:[]};
assert.equal(overlay(),null,"stale connections must not cover retained artwork on the initial frame");
state="source";
const ready=overlay();
assert.equal(ready.excluded,1,"the central via lies in the cutout");
assert.equal(ready.nets[0].islands,2);
assert.equal(ready.airwires.length,1);
assert.deepEqual(ready.airwires,physical.inspectFull(doc,defs).airwires);
assert.equal(JSON.stringify(doc),source);

modified=true;
state="stale";
doc.items[1].x=15;revision++;
view.invalidate(doc,[doc.items[1]]);
assert.equal(overlay().airwires.length,2,"a current copper edit immediately rechecks the real vias");
assert.deepEqual(overlay().airwires,physical.inspectFull(doc,defs).airwires);
doc.items[1].x=4;
state="source";
view.invalidate(doc,[doc.items[1]]);
assert.equal(overlay().airwires.length,1);

doc=board();modified=false;state="stale";display="source";
delete doc.pcbDrawing.pours[0].links;
assert.equal(overlay(),null,"a region can acquire its first links when initially stale copper is verified");

doc=board();modified=false;state="stale";display="stale";
assert.equal(overlay().airwires.length,2,"manually stale copper is excluded from a cold physical check");
doc=board();display="source";modified=true;
assert.equal(overlay(),null,"an unsaved import is not an edit: its stored copper is still being verified");
revision++;
assert.equal(overlay().airwires.length,2,"an edit made during initial acquisition gets its current physical graph");

doc=board();modified=false;delete globalThis.WafflePolygonPour;
for(const item of doc.items)delete item.net;
assert.equal(overlay(),null);
assert.equal(requests,1,"an unassigned board starts no contact service");
console.log("PASS retained source pours, real cutout and route, cold/warm edits and netless board");

// A dense board drawn before the sliced connectivity pass (connectivity-live.js) has loaded: the view
// asks for it and stages no pass that reads the whole board in one task, then draws again once it is here.
require("../support/async-suite.cjs")(async () => {
  const big = Waffle.sheet("pcb","Dense board");
  big.items = Array.from({length:6100},(_,i)=>({id:"v"+i,kind:"via",x:i%100,y:Math.floor(i/100),diameter:0.4,drill:0.2,layer:"Multi",net:"N"+(i%40)}));
  const needs = [];
  let repaints = 0, load;
  globalThis.WaffleNavHost = {doc:()=>big,revision:()=>0,folderProject:()=>null,isDirty:()=>false};
  globalThis.WaffleLazy = {modules:()=>["WaffleConnectivityLive"],need(name) {needs.push(name);return new Promise(resolve=>{load=resolve;});}};
  delete globalThis.WaffleConnectivityLive;
  inspected = 0;
  const live = WaffleCanvas.create({getContext:()=>({})});
  live.onRepaint(()=>repaints++);
  assert.equal(live.internals().airwireConnectivity(big,defs),null);
  assert.equal(live.internals().airwireConnectivity(big,defs),null);
  assert.deepEqual(needs,["WaffleConnectivityLive"],"the sliced pass is asked for once");
  assert.equal(page.jobs.size,0,"no whole-board pass is staged while it loads");
  assert.equal(inspected,0);
  load();
  await null; await null;
  assert.ok(repaints>0,"the view draws again once the sliced pass is here");
  live.onRepaint(null);
  // It does not load: that is told once, and the board has no connection lines. No pass takes its place in one task.
  const told = [], failing = WaffleCanvas.create({getContext:()=>({})}), diagnostics = globalThis.WaffleDiagnostics;
  WaffleLazy.need = async name => {needs.push(name);throw Error("not there");};
  globalThis.WaffleDiagnostics = {...diagnostics,failed:error=>told.push(error.message)};
  repaints = 0; needs.length = 0;
  failing.onRepaint(()=>repaints++);
  assert.equal(failing.internals().airwireConnectivity(big,defs),null);
  await null; await null; await null;
  assert.equal(failing.internals().airwireConnectivity(big,defs),null);
  assert.deepEqual([needs,told,repaints>0,page.jobs.size,inspected],[["WaffleConnectivityLive"],["not there"],true,0,0]);
  failing.onRepaint(null);
  globalThis.WaffleDiagnostics = diagnostics;
  console.log("PASS a dense board waits for the sliced connectivity pass instead of reading the whole board in one task");
});

