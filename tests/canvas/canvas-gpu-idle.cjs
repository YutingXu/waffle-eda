"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {F2,F4} = require("../support/a1-geometry.cjs");
require("../../app/kernel/model/model.js");
require("../../app/packages/pcb-editing/pcb-appearance.js");
require("../../app/kernel/geometry/resolved-geometry-curves.js");


const board = {id: "board", kind: "pcb"};
const other = {id: "other", kind: "pcb"};
const canvas = {isConnected: true, parentNode: {}};
const jobs = new Map(), saving = new Set(), paneListeners = new Map();
let next = 0, pendingWrites = 0, contexts = 0, paints = 0, powerChanged, visible = true;
const view = {canvas, cache: {doc: board}, repaint() { paints++; }};
const folder = {
  get pendingWrites() { return pendingWrites; },
  on(listener) { saving.add(listener); return () => saving.delete(listener); },
};
const world = {
  Waffle, WaffleGeometryCurves, WafflePCBAppearance,
  WaffleCanvasGPUPref: {decision: () => ({use: true})},
  WafflePower: {visible: () => visible, onChange(run) { powerChanged = run; }},
  WaffleIdle: {
    idle(run) { jobs.set(++next, run); return next; },
    cancel(id) { jobs.delete(id); },
  },
  WaffleNavHost: {
    folderProject: () => folder,
    panes: () => [{canvas, docId: view.cache.doc.id}],
    on(event, listener) { paneListeners.set(event, listener); return () => paneListeners.delete(event); },
  },
  WebGL2RenderingContext() {},
  document: {createElement() {
    return {style: {}, setAttribute() {}, getContext() { contexts++; return null; }};
  }},
};
const file = process.argv[2] || path.join(__dirname, "../../app/shell/canvas-host/canvas-gpu.js");
const sandbox = vm.createContext(world);
// Expose the production scene updater inside this Node VM only. The idle
// cases still use render(), including its normal GPU preparation path.
const gpuCode = fs.readFileSync(file, "utf8"), sceneExport = "{render, damage, stats,";
assert.ok(gpuCode.includes(sceneExport));
vm.runInContext(gpuCode.replace(sceneExport, "{render, damage, stats, views, update, states, buffer, push, upload,"), sandbox);
const gpu = sandbox.WaffleCanvasGPU;
{
  const allocations = [], patches = [];
  const gl = {
    createBuffer:()=>({}), createVertexArray:()=>({}), bindVertexArray(){}, bindBuffer(){},
    enableVertexAttribArray(){}, vertexAttribPointer(){}, vertexAttribDivisor(){},
    bufferData(target, data){ allocations.push(data.length); },
    bufferSubData(target, offset, data, first, count){ patches.push([offset, first, count]); }
  };
  const st = {gl}, b = gpu.buffer("seg"), stroke = [0,0,1,0,.2,1,1,0];
  const append = () => gpu.push(b, stroke, board, 0);
  for (let i = 0; i < 1025; i++) append();
  const coldBytes = gpu.upload(st, b), initial = b.glCap;
  assert.ok(initial > b.n && initial <= b.n + 64, "a new mesh uploads live slots plus bounded edit room");
  assert.deepEqual(allocations, [initial * 8, initial * 2]);
  assert.equal(coldBytes, initial * 40);
  assert.equal(gpu.upload(st, b), 0, "a second draw reuses the same geometry and state buffers");
  append();
  assert.equal(gpu.upload(st, b), 40);
  assert.deepEqual(patches, [[1025*32, 1025*8, 8], [1025*8, 1025*2, 2]]);
  while (b.n <= initial) append();
  const grownBytes = gpu.upload(st, b);
  assert.equal(b.glCap, b.cap, "continued insertion gets the usual geometric growth");
  assert.equal(grownBytes, b.glCap * 40);
  assert.deepEqual(allocations.slice(2), [b.glCap * 8, b.glCap * 2]);
}
{
  let copiedPixels = 0, outlines = 0, partBoxes = 0;
  const local = vm.createContext({Waffle, WafflePCBAppearance, copyCanvas(c) {
    copiedPixels += c.width*c.height;
    return {width:c.width,height:c.height};
  }});
  vm.runInContext(gpuCode.replace("  return Object.freeze(" + sceneExport,
    "  copyCanvas = globalThis.copyCanvas;\n  return Object.freeze({render, damage, stats, overlayWorld,"), local);
  const items = [{id:"track",kind:"track",layer:"Top"}, {id:"via",kind:"via",layer:"Multi",x:2,y:1,diameter:.8,drill:.4},
    {id:"part",kind:"part"}];
  const canvas = {width:842,height:717}, ctx = {canvas, setTransform() {}, clearRect() {}, beginPath() {},
    rect() {}, save() {}, restore() {}, stroke() {outlines++;}};
  const I = {canvas,ctx,boardTransform() {},drawBoard(g,parts,doc,defs,scale,opts) {
    assert.ok(opts.partBoxesOnly); partBoxes += parts.length;
  }};
  const st = {scene:{cache:{all:items}}}, area = canvas.width*canvas.height;
  function select(id, selectedIds) {
    local.WaffleCanvasGPU.overlayWorld(I,st,board,new Map(),{layer:"Top",selected:id,selectedIds},
      [0,0,1],{active:"Top",viewport:[0,0,4,4]});
  }
  select("track");
  assert.equal(copiedPixels,0,"a selected track already drawn with copper needs no extra canvas");
  select("via");
  assert.deepEqual([copiedPixels,outlines], [area,1], "a via keeps its selection outline");
  const previous = st.overlayWorld;
  select("track",new Set(["track","missing"]));
  assert.deepEqual([copiedPixels,st.overlayWorld,previous.width,previous.height], [area,null,1,1],
    "returning to a track releases the prior outline without copying transparent pixels");
  select("part");
  assert.deepEqual([copiedPixels,partBoxes], [2*area,1], "a component keeps its selection box");
}
function draw(queued = 1) {
  assert.equal(gpu.render(view, view.cache.doc, new Map(), {reuseBase: true}), false);
  assert.equal(jobs.size, queued);
}
function runIdle(didTimeout) {
  assert.equal(jobs.size, 1);
  const [id, run] = jobs.entries().next().value;
  jobs.delete(id);
  run({didTimeout});
}
function changeWriters(count) {
  pendingWrites = count;
  for (const listener of saving) listener("saving");
}
// Drive each stage from a real render, idle callback, or host signal.
const preparation = [
  ["An overdue idle callback yields to input", () => { draw(); draw(); runIdle(true); }, {contexts:0}],
  ["Save parks preparation instead of requeueing", () => { pendingWrites=2; runIdle(false); }, {jobs:0,saves:1}],
  ["Repeated draws and partial writes stay parked", () => {
    for (let i=0; i<100; i++) draw(0);
    changeWriters(1);
  }, {jobs:0,saves:1,contexts:0}],
  ["The last write queues preparation once", () => changeWriters(0), {jobs:1,saves:0}],
  ["Replacing a pane drops its old Save listener", () => {
    changeWriters(1); runIdle(false);
    assert.equal(saving.size,1);
    view.cache.doc=other; paneListeners.get("document")();
  }, {jobs:0,saves:0,panes:0}],
  ["Hiding the pane cancels the wait", () => {
    draw(); runIdle(false);
    assert.equal(saving.size,1);
    visible=false; powerChanged({visible});
  }, {saves:0,panes:0}],
  ["The final write does not wake the hidden pane", () => changeWriters(0), {jobs:0}],
  ["Detaching a view cancels preparation", () => {
    visible=true; powerChanged({visible}); draw(); canvas.isConnected=false; runIdle(false);
  }, {jobs:0,contexts:0}],
  ["The connected pane prepares once", () => {
    canvas.isConnected=true; draw(); runIdle(false);
  }, {jobs:0,contexts:1,paints:1}]
];
for (const [description, step, expected] of preparation) {
  step();
  const actual = {jobs:jobs.size,saves:saving.size,panes:paneListeners.size,contexts,paints};
  for (const [key, count] of Object.entries(expected)) assert.equal(actual[key],count,description + ": " + key);
}
console.log("GPU preparation yields to input and waits once for the final folder Save");

{
  // This is an editor's committed geometry read. Deliberately give its ink a
  // different width and endpoint from the authored renderer input.
  const track = {id: "t", kind: "track", layer: "Top", width: .9, points: [[0,0],[1,0]]};
  const owner = {kind: "item", id: track.id, documentId: board.id, instancePath: []};
  const state = {stats: {}, parked: new Map(), gl: {}};
  const cache = {doc: board, rev: 1, all: [track], byId: new Map([[track.id,track]]), boxes: new Map([[track, [0,0,1,0]]])};
  let reads = 0, details = 0, diffs = 0, nextView;
  world.WaffleResolvedGeometry = {};
  world.WaffleNavHost.boardGeometry = doc => { assert.equal(doc,board); reads++; return nextView; };
  const content = (layer, x, width) => ({layer,x,width, bounds:[x-.25,-.25,x+2.25,.25]});
  const before = content("Top",0,.4), after = content("Bottom",5,.6);
  function publish(ink, prior) {
    const old = nextView?.revision, revision = Object.freeze({});
    nextView = {revision, changes(since) {
      assert.equal(since,old); diffs++;
      return {kind:"incremental",owners:[owner],layers:[prior.layer,ink.layer],bounds:[prior.bounds,ink.bounds]};
    }, owner(key) {
      assert.equal(JSON.stringify(key),JSON.stringify({documentId:board.id,instancePath:[],kind:"item",id:track.id}));
      details++;
      return {features:[{key:{layer:ink.layer,role:"track"},ink:{kind:"stroke",width:ink.width,
        centerline:[{kind:"line",a:[ink.x,0],b:[ink.x+2,0]}]}}]};
    }};
    if (prior) {
      const from = cache.rev++;
      cache.delta = {from,to:cache.rev,changed:[],removed:[],appendOnly:true,known:true,box:null};
    }
  }
  function drawTrack(ink) {
    const scene = gpu.update(state,cache,"Top");
    const [[buffer,slot,count]] = scene.recs.get(track.id);
    assert.equal(count,1);
    assert.ok(scene.layers.has(ink.layer),"the physical delta updates the committed layer");
    assert.equal(scene.layers.get(ink.layer).seg,buffer);
    const at = slot * buffer.stride;
    assert.deepEqual(Array.from(buffer.f.subarray(at,at+4)),[ink.x,0,ink.x+2,0]);
    assert.ok(Math.abs(buffer.f[at+4]-ink.width)<1e-6,"GPU paints the committed stroke width");
    return scene;
  }
  publish(before);
  const retained = drawTrack(before);
  for(let frame=0;frame<10;frame++)assert.equal(drawTrack(before),retained);
  assert.deepEqual([reads,details,diffs],[1,1,0],"camera frames never request geometry or update the scene");
  for(const [prior,ink] of [[before,after],[after,before],[before,after]]) {
    publish(ink,prior);
    const scene=drawTrack(ink);
    assert.equal(scene,retained);
    assert.equal(scene.layers.get(prior.layer).seg.dead,1,"removing or undoing the layer move clears the old slot");
  }
  assert.deepEqual([reads,details,diffs],[4,4,3]);
}
console.log("GPU scene consumes committed strokes and uses directional geometry deltas without work on camera frames");

{
  const track = {...F2.track,id:"curved",layer:"Top"};
  const curves = world.WaffleGeometryCurves, clock = Object.freeze({});
  const layer = "Top mask", width = 1.2;
  function capture(item, film = layer) {
    const c = {doc:board,rev:1,all:[item],byId:new Map([[item.id,item]])};
    const scene = gpu.update({stats:{},parked:new Map(),gl:{}},c,"Top");
    const {f,stride,n,arcCount} = scene.layers.get(film).seg;
    return {arcCount:arcCount || 0, slots:Array.from({length:n},(_,i)=>Array.from(f.subarray(i*stride,(i+1)*stride)))};
  }
  delete world.WaffleNavHost.boardGeometry;
  const cold = capture(track);
  assert.equal(cold.arcCount,1,"a supported circular film is one analytic GPU instance");
  assert.equal(cold.slots.length,1);
  const centerline = curves.pathEdges(track);
  world.WaffleNavHost.boardGeometry = () => ({revision:clock,owner:() =>
    ({features:[{key:{role:"mask",layer},ink:{kind:"stroke",centerline,width}}]})});
  assert.deepEqual(cold,capture(track),"cold and committed GPU strokes have identical arc geometry");
  delete world.WaffleNavHost.boardGeometry;

  // Independent projection in board coordinates. The proxy's position is its
  // radial midpoint, while the nearest endpoints own the two round caps.
  const [x,y,angle,half,r,w,kind,marker] = cold.slots[0];
  const cx=x-r*Math.cos(angle),cy=y-r*Math.sin(angle);
  const near=(p,q,epsilon=1e-5)=>p.every((v,i)=>Math.abs(v-q[i])<epsilon);
  assert.ok(near([cx,cy,r,w,kind,marker],[0,0,6,width,0,-1]));
  assert.ok(near([x,y,half],[0,-6,Math.PI/2]));
  function onFilm([px,py]) {
    const theta=Math.atan2(py-cy,px-cx)-angle;
    const delta=Math.atan2(Math.sin(theta),Math.cos(theta));
    const closest=angle+Math.max(-half,Math.min(half,delta));
    return Math.hypot(px-cx-r*Math.cos(closest),py-cy-r*Math.sin(closest)) < w/2;
  }
  assert.equal(onFilm(F2.inside),true,"the mask occupies the true arc");
  assert.equal(onFilm(F2.outside),false,"the old sampled chord remains empty");
  for(const side of [-1,1]){
    assert.ok(onFilm([side*6,.45]),"both end caps round past their tangent seam");
    assert.ok(!onFilm([side*6,.8]),"the cap does not bridge farther than its radius");
  }
  const reversed={...track,points:track.points.slice().reverse(),arc:{...track.arc,start:180,end:0,ccw:false}};
  assert.deepEqual(capture(reversed),cold,"reversing the source sweep preserves the same GPU coverage");
  const stale={...track,arc:{...track.arc,end:90}};
  const staleRender=capture(stale);
  assert.equal(staleRender.arcCount,0,"old authored points take precedence over stale circular metadata");
  assert.deepEqual(staleRender.slots.map(slot=>slot.slice(0,4)),[[6,0,0,-6],[0,-6,-6,0]]);
  const paste=capture(track,"Top paste");
  assert.equal(paste.arcCount,0,"a thin semicircle retains subdivision to bound shaded area");
  assert.ok(paste.slots.length>1);
  for (const [start,end,radius,w,analytic] of [[350,20,.7,.2,1],[0,270,1,.6,0],[0,360,1,.8,0],[0,50,50,.1,0]]) {
    const arc={kind:"arc",c:[2,5],r:radius,start,end,ccw:true};
    const t={kind:"track",id:"case",layer:"Top",width:w,arc,points:Waffle.arcProjection(arc)};
    const sample=capture(t,"Top");
    assert.equal(sample.arcCount,analytic,"safe curvature uses the sector, other strokes retain chords");
    if(analytic) assert.equal(sample.slots[0][6],1,"copper tracks preserve track opacity and tint kind");
    else assert.ok(sample.slots.length>1);
  }
  const narrowCases=[
    {r:500,start:91,end:93,c:[5000,5000]},
    {r:1e-7,start:0,end:150,c:[0,0]},
    {r:700,start:0,end:1e-7,c:[0,0]}
  ];
  for(const source of narrowCases){
    const arc={...source,kind:"arc",ccw:true};
    const item={kind:"track",id:"bounded-fallback",layer:"Top",width:.17,arc,points:Waffle.arcProjection(arc)};
    assert.ok(Waffle.pathArc(item),"the source really owns a circle");
    const result=capture(item,"Top");
    assert.equal(result.arcCount,0,"unsafe far-origin and visually co-located endpoints use stock subdivision");
    assert.ok(result.slots.length>=1,"the fallback keeps the authored stroke");
  }
}
// The HTML renderers use the same authored arc for all three film widths.
{
  const {appFile}=require("../support/app-source-paths.cjs");
  for(const name of ["spatial","path-record","canvas","canvas-board-batches","pdf","print"])require(appFile(name+".js"));
  const board=Waffle.sheet("pcb","F2"), track={...F2.track,id:"trace",layer:"Top"};
  board.items=[track];
  function paint(batch){
    const rec=WafflePDF.recorder(460,360), view=WaffleCanvas.create(rec.canvas);
    view.restoreCamera({cx:3.5,cy:-3.5,scale:60,referenceScale:60});
    view.internals().lodForce=batch;
    view.render(board,new Map(),{grid:false,origin:false,noReuse:true,recordLayer:name=>rec.setLayer(name?{id:name,name}:null)});
    if(batch)assert.ok(view.internals().cache.lod.info.has(track),"F2 must use the real batched path");
    return rec.list.filter(op=>op.k==="p" && !op.fill && op.layer?.name?.startsWith("Top")).map(op=>[op.layer.name,op.w,op.d]);
  }
  const exact=paint(false);
  assert.equal(exact.length,3);
  assert.deepEqual(paint(true),exact);
}
console.log("F2 ordinary and batched Canvas and cold and committed GPU keep the analytic arc");

// The GPU fill of an exact region leaves its cutouts open, as the 2D even-odd fill does,
// for a board graphic and for a footprint shape.
{
  require(require("../support/app-source-paths.cjs").appFile("board-shape-core.js"));
  const S = WaffleBoardShape;
  sandbox.WaffleBoardShape = S;
  const disk = {version:1, contour:[S.arc([0,0],5,0,180,true), S.line([-5,0],[5,0])], cutouts:[[S.arc([0,-2],.8,0,0,true)]]};
  const points = S.flattenContour(disk.contour), regionShape = {...disk, sig:S.signature(points)};
  const region = {id:"disk", kind:"graphic", layer:"Top", fill:true, closed:true, width:0, points, regionShape};
  const def = {id:"logo", footprint:{pads:[], shapes:[{kind:"path", layer:"Top", fill:true, closed:true, width:0, points, regionShape}]}};
  const part = {id:"u", kind:"part", def:def.id, ref:"U1", x:20, y:0, layer:"Top"};
  const covered = (tri, p) => {
    for (let s = 0; s + 2 < tri.n; s += 3) {
      const [a, b, c] = [0, 1, 2].map(k => [tri.f[(s + k) * tri.stride], tri.f[(s + k) * tri.stride + 1]]);
      const d = (u, v, w) => (v[0] - u[0]) * (w[1] - u[1]) - (v[1] - u[1]) * (w[0] - u[0]);
      const x = d(a, b, p), y = d(b, c, p), z = d(c, a, p);
      if ((x >= 0 && y >= 0 && z >= 0) || (x <= 0 && y <= 0 && z <= 0)) return true;
    }
    return false;
  };
  const doc = Waffle.sheet("pcb", "Region hole");
  doc.items = [region, part];
  const c = {doc, rev:1, all:doc.items, byId:new Map(doc.items.map(i => [i.id, i])), defs:new Map([[def.id, def]])};
  const scene = gpu.update({stats:{}, parked:new Map(), gl:{}}, c, "Top"), {tri, ptri} = scene.layers.get("Top");
  assert.ok(covered(tri, [0,-4]) && covered(tri, [3,-1]), "copper in the semicircle");
  assert.equal(covered(tri, [0,-2]), false, "the GPU leaves the region cutout open");
  assert.ok(covered(ptri, [20,-4]), "footprint copper in the semicircle");
  assert.equal(covered(ptri, [20,-2]), false, "the GPU leaves the footprint region cutout open");
}
console.log("GPU region fills keep their cutouts open");

{
  require("../../app/kernel/transactions/undo-store.js");
  const U=WaffleUndoStore, project=Waffle.project("Mutable analytic tracks");
  const doc=project.documents.find(d=>d.kind==="pcb");
  const straight=(id,x)=>({id,kind:"track",layer:"Top",net:"guard",width:.8,points:[[x,-5],[x,5]]});
  const arc={...F2.track,id:"arc",layer:"Top",net:"signal",points:F2.track.points.map(p=>p.slice())};
  doc.items=[straight("before",-7),arc,straight("after",7)];
  const view=WaffleCanvas.create({getContext:()=>({})}), I=view.internals(), defs=new Map();
  const st={stats:{},parked:new Map(),gl:{}}, history=[], future=[];
  function render(transient) {
    const cache=I.sync(doc,defs), scene=gpu.update(st,cache,"Top",transient);
    const b=scene.layers.get("Top").seg;
    const active=b.own.filter(Boolean).map(i=>i.id);
    return {scene,b,active};
  }
  U.reset(project);
  try {
    U.record(project);
    const first=render(false);
    assert.equal(first.b.arcCount,1);
    assert.deepEqual(Array.from(first.active),["before","arc","after"],"analytic and plain tracks keep authored slot order");
    gpu.states(first.scene,{selected:arc.id},{key:"tints",byNet:new Map([["signal",2]])});
    assert.deepEqual(Array.from(first.b.st.subarray(2,4)),[1,2],"analytic slot shares selected state and net tint");
    gpu.states(first.scene,{routePreview:{hidden:[arc.id]}},{key:"tints",byNet:null});
    assert.equal(first.b.st[2],-1,"the routing preview hides the ordinary physical owner");
    U.checkpoint(history,future,U.mark(project),"Use one authored chord");
    arc.points=[[6,0],[-5,0]];
    U.record(project,{doc,items:[arc]});WaffleCanvas.edited(false);
    const single=render(true);
    assert.equal(single.b,first.b,"the in-place chord keeps the same allocated lane");
    assert.equal(single.b.arcCount,0,"retiring the last arc switches back to the straight shader without compaction");
    U.jump(history,future,U.mark(project),-1);WaffleCanvas.edited(false);render(false);
    const mark=U.mark(project);
    U.checkpoint(history,future,mark,"Change a projected vertex");
    arc.points[1]=[0,-5];
    U.record(project,{doc,items:[arc]});WaffleCanvas.edited(false);
    const edit=render(true);
    assert.equal(edit.scene,first.scene,"the live edit retains the same scene");
    assert.equal(edit.b.arcCount,0,"stale circular metadata falls back and releases mixed shader admission");
    assert.deepEqual(Array.from(edit.active),["before","arc","arc","after"],
      "growing a chord run inserts it at the original physical layer position");
    U.jump(history,future,U.mark(project),-1);WaffleCanvas.edited(false);
    const undo=render(false);
    assert.equal(undo.b.arcCount,1,"Undo restores the analytic instance");
    assert.deepEqual(Array.from(undo.active),["before","arc","after"]);
    assert.ok(undo.b.own.includes(arc),"the retained analytic stroke still names the authored object");
    U.jump(history,future,U.mark(project),1);WaffleCanvas.edited(false);
    const redo=render(false);
    assert.equal(redo.b.arcCount,0,"Redo returns to the stale-metadata path");
    assert.deepEqual(Array.from(redo.active),["before","arc","arc","after"]);
  } finally { U.reset(); }
}

{
  const {appFile} = require("../support/app-source-paths.cjs");
  for (const name of ["pcb-text","stackup","viastack","board-shape","pcb-pours","panel","undo-store"]) require(appFile(name+".js"));
  for (const name of ["mask-openings","geometry-material","resolved-geometry"]) require(appFile(name+".js"));
  const U = WaffleUndoStore, R = WaffleResolvedGeometry;
  const project = Waffle.project("Repeated panel sources",[]), source = project.documents.find(d=>d.kind==="pcb");
  source.outline = [[0,0],[24,0],[24,16],[0,16]];
  const component = {id:"q4", kind:"part", def:"package", ref:"Q4", x:4, y:2, sourceRecord:"components6/data#0"};
  const annotation = {field:"ref", at:[-1,2], angle:45, upright:true, size:1.1, width:.11, layer:"Silk"};
  source.pcbDrawing = {annotations:{[component.sourceRecord]:[annotation]}};
  const trace = {id:"trace",kind:"track",layer:"Top",width:.5,points:[[8,9],[14,9]]};
  source.items = [component,trace];
  const third = Waffle.sheet("pcb","Other panel source");
  third.outline = structuredClone(source.outline);
  third.items = [{...trace,points:[[3,3],[5,3]]}];
  project.documents.push(third);
  const def = {id:"package",footprint:{pads:[{number:"1",x:1,y:1,w:1,h:1,shape:"rect",layer:"Top"},
    {number:"1",x:2,y:1,w:1,h:1,shape:"rect",layer:"Top"}],shapes:[]}};
  project.library.push(def);
  const panel = WafflePanel.create(project,{board:source.id,rows:1,cols:3,spacing:2,
    cells:{"0,1":{rotation:180,mirror:true},"0,2":{board:third.id}},
    rails:{top:false,bottom:false,left:false,right:false},text:{enabled:false},tooling:{enabled:false},fiducials:{enabled:false}});
  project.documents.push(panel);
  U.record(project);
  const defs = () => new Map(project.library.map(d=>[d.id,d]));
  let revision = 1, reads = 0, definitions = defs(), prepared = false;
  const paneCanvas = {isConnected:true,parentNode:{}};
  const host = {project:()=>project,revision:()=>revision,boardGeometry(doc) {
    assert.equal(doc,panel,"only the actual document root may be resolved");
    reads++;
    return prepared ? R.readEditor(project,doc) : null;
  }, panes:()=>[{canvas:paneCanvas,docId:panel.id}]};
  globalThis.WaffleNavHost = host;
  const panelGlobals={WafflePanel,WaffleResolvedGeometry:R,WaffleNavHost:host};
  Object.assign(sandbox,panelGlobals);
  const rec = WafflePDF.recorder(600,220), view = WaffleCanvas.create(rec.canvas);
  const opts = {layerMode:"all",grid:false,origin:false,noReuse:true,recordLayer:name=>rec.setLayer(name?{id:name,name}:null)};
  const state = {stats:{},parked:new Map(),gl:{}};
  const owner = (doc,id,cell) => ({kind:"item",documentId:doc.id,id,instancePath:[cell]});
  function fitForPaint() {
    view.restoreCamera({cx:36,cy:8,scale:7,referenceScale:7});
    const start=rec.list.length;
    view.render(panel,definitions,opts);
    return rec.list.slice(start).filter(op=>op.k==="p").map(op=>[op.layer?.name,op.d,op.fill]);
  }
  require("../../app/shell/problems-diagnostics/diagnostics.js");
  rec.canvas.isConnected = true; opts.editorPane = true;
  const recording = WaffleDiagnostics.startPerformance();
  const initialInk = fitForPaint(), flat = view.internals().cache.doc, projection = WafflePanel.projectionOf(flat);
  const measured = WaffleDiagnostics.performanceSnapshot().rows;
  recording.stop();
  assert.deepEqual(measured.map(({component,operation,counts}) => [component,operation,counts.visible]), [["panel","draw",1]],
    "a projected panel is reported by its source view, not as a PCB");
  assert.equal(projection.geometry,null,"the first editable frame can precede the shared receipt");
  const pane = {canvas:paneCanvas,cache:view.internals().cache,repaint(){}};
  const coldWorld=vm.createContext({...world,...panelGlobals});
  vm.runInContext(gpuCode,coldWorld);
  assert.equal(coldWorld.WaffleCanvasGPU.render(pane,flat,definitions,{reuseBase:true}),false);
  const contextCount=contexts;
  runIdle(false);
  assert.equal(contexts,contextCount+1,"GPU activation matches the root id in the pane registry");
  prepared=true;
  WafflePanel.bindGeometry(panel,R.readEditor(project,panel));
  assert.deepEqual(fitForPaint(),initialInk,"receiving the committed view leaves the first frame unchanged");
  const cache = view.internals().cache;
  assert.equal(cache.doc,flat,"publishing a warm provider's receipt reuses the first projection");
  assert.equal(reads,1);
  const initialScene = gpu.update(state,cache,"Top"), initialToken = projection.revision;
  const retained = projection.geometry.owner(owner(third,"trace","0,2"));
  const thirdItem = cache.byId.get("P3:trace");
  const mirrored = projection.geometry.owner(owner(source,component.id,"0,1"));
  assert.equal(mirrored.nominalLands.length,2);
  assert.equal(new Set(mirrored.nominalLands.map(p=>JSON.stringify(p.member))).size,2);
  for (const [index,layer,mirror] of [[1,"Silk",false],[2,"Bottom silk",true]]) {
    const item = cache.byId.get("P"+index+":q4");
    const row = [...WafflePCBAppearance.partText(cache.doc,item,cache.defs.get(item.def))][0];
    const physical = projection.geometry.owner(owner(source,component.id,"0,"+(index-1))).features.find(f=>f.text);
    assert.equal(row.kind,"annotation");
    assert.deepEqual([row.text.layer,row.text.mirrored,row.text.x,row.text.y],[layer,mirror,...physical.text.origin]);
    assert.equal(((row.text.angle+180)%360+360)%360-180,physical.text.clockwiseDegrees);
    assert.equal(row.text.justify,physical.text.justification);
  }
  function hitProbe(wider) {
    view.restoreCamera({cx:18,cy:8,scale:100,referenceScale:100});
    for (const [x,y,id] of [[4.36,3,"P1:q4"],[30.36,13,"P2:q4"]])
      assert.equal(view.hit(panel,definitions,[x,y],{kinds:["part"]})?.id,wider?id:undefined);
  }
  hitProbe(false);
  const history=[], future=[], prior=U.mark(project,{current:panel.id});
  def.footprint.pads[0].w=1.4;
  trace.points=[[8,11],[14,11]];
  trace.layer="Bottom";
  U.checkpoint(history,future,prior,"Change a shared land and move the trace");
  U.record(project,[{doc:source,items:[trace]},{library:true}]);
  let token = initialToken;
  function checkFrame(wider) {
    revision++;
    definitions=defs();
    const ink = fitForPaint();
    assert.equal(JSON.stringify(ink)===JSON.stringify(initialInk),!wider,"undo restores normal canvas ink");
    assert.equal(view.internals().cache,cache,"source edits retain the projected Canvas cache");
    assert.equal(projection.geometry.owner(owner(third,"trace","0,2")),retained);
    assert.equal(cache.byId.get(thirdItem.id),thirdItem);
    const delta = WafflePanel.projectedChanges(projection,token);
    assert.deepEqual(delta.owners.map(o=>WafflePanel.projectedItem(projection,o)).sort(),["P1:q4","P1:trace","P2:q4","P2:trace"]);
    token=projection.revision;
    hitProbe(wider);
    const scene = gpu.update(state,cache,"Top");
    assert.equal(scene,initialScene,"source edits retain GPU buffers");
    const [[thirdBuffer,thirdSlot]] = scene.recs.get(thirdItem.id);
    assert.equal(thirdBuffer.own[thirdSlot],thirdItem);
    for (const [index,expected] of [[1,wider?11:9],[2,wider?5:7]]) {
      const [[buffer,slot]] = scene.recs.get("P"+index+":trace");
      assert.equal(buffer.f[slot*buffer.stride+1],expected,"track follows the occurrence transform");
    }
  }
  checkFrame(true);
  U.jump(history,future,U.mark(project),-1);
  checkFrame(false);
  U.jump(history,future,U.mark(project),1);
  checkFrame(true);
  const readCount=reads, inactive = WaffleCanvas.create(WafflePDF.recorder(600,220).canvas);
  inactive.render(panel,definitions,{noReuse:true});
  for(let i=0;i<5;i++){
    view.restoreCamera({cx:36+i,cy:8,scale:7,referenceScale:7});
    view.render(panel,definitions,opts);
    assert.equal(gpu.update(state,cache,"Top"),initialScene);
    inactive.restoreCamera({cx:36-i,cy:8,scale:7,referenceScale:7});
    inactive.render(panel,definitions,{noReuse:true});
  }
  assert.equal(reads,readCount,"camera updates in either pane do not resolve geometry or reproject");
}
console.log("Repeated and mirrored panel occurrences update Canvas hits and GPU buffers through source edit, Undo and Redo");

// Compare the Canvas caption painter to a glyph placed independently at the authored row centre. (The GPU's
// glyph captions are checked against it in a browser: tests/canvas/gpu-pixels.js, padCaptions.)
{
  Object.assign(sandbox,{WaffleResolvedLand,WaffleSpatial});
  const scale=40, width=800, height=600, {x,y,angle}=F4.part, a=angle*Math.PI/180;
  const shifted={x:2.5,angle:-30,w:1.1}, normal=F4.pad;
  const cases=[
    {name:"ordinary", local:normal, size:39.6},
    {name:"shifted Top row", row:shifted, local:{...normal,...shifted}, size:25.2},
    {name:"mirrored shifted row", row:shifted, local:{...normal,...shifted}, mirror:true, size:19.8},
    {name:"mirrored shifted row, board flipped", row:shifted, local:{...normal,...shifted}, mirror:true, flipped:true, size:19.8}
  ];
  const glyph=rec=>rec.list.find(op=>op.k==="t"&&op.u==="1")?.m;
  const rounded=matrix=>matrix?.map(n=>Math.round(n*1e6)||0);
  for(const {name,row,local,mirror=false,flipped=false,size} of cases){
    const layer=mirror?"Bottom":"Top", board=Waffle.sheet("pcb","F4 captions");
    const pad={...normal,number:"1",layer:"Multi",...(row?{stackMode:"full",padStack:{[layer]:row}}:{})};
    const part={...F4.part,id:"F4",kind:"part",def:"pad",layer,mirror,showRef:false};
    const defs=new Map([[part.def,{id:part.def,footprint:{pads:[pad],shapes:[]}}]]);
    board.items=[part];
    const exact=WafflePDF.recorder(width,height), expected=WafflePDF.recorder(width,height);
    const view=WaffleCanvas.create(exact.canvas), I=view.internals();
    const opts={layer,layerMode:"single",grid:false,origin:false,noReuse:true,netNames:false,flipped,hidden:new Set(["Board"])};
    view.restoreCamera({cx:0,cy:0,scale,referenceScale:scale,flipped});view.render(board,defs,opts);
    const sx=flipped?-scale:scale;
    const u=mirror?-local.x:local.x, v=local.y;
    const cx=x+u*Math.cos(a)-v*Math.sin(a), cy=y+u*Math.sin(a)+v*Math.cos(a);
    const ref=expected.ctx;
    ref.font="600 "+size+"px monospace";ref.textAlign="center";ref.textBaseline="alphabetic";
    ref.fillText("1",width/2+sx*cx,height/2+scale*cy+size*.37);
    assert.deepEqual(rounded(glyph(exact)),rounded(glyph(expected)),name+" exact Canvas caption");
  }
  console.log("F4 Canvas captions use the resolved row, with upright mirrored and flipped controls");
}





// WebGL2 reserves the largest unsigned index for primitive restart. The four
// cover vertices are drawn separately and never enter the index buffer.
{
  const context=vm.createContext({WafflePCBAppearance});
  vm.runInContext(gpuCode.replace(sceneExport,"{fanOf,render, damage, stats,"),context);
  let vertices, indices;
  const gl={ARRAY_BUFFER:1,ELEMENT_ARRAY_BUFFER:2,UNSIGNED_SHORT:5123,UNSIGNED_INT:5125,
    createVertexArray(){},createBuffer(){},bindVertexArray(){},bindBuffer(){},
    enableVertexAttribArray(){},vertexAttribPointer(){},
    bufferData(target,data){if(target===this.ARRAY_BUFFER) vertices=data; else indices=data;}};
  for(const [count,bytes] of [[6,2],[65535,2],[65536,4],[65537,4]]) {
    const outer=new Float32Array((count-3)*2), hole=[0,0,1,0,0,1];
    const mesh=context.WaffleCanvasGPU.fanOf(gl,[outer,hole]);
    assert.equal(indices.BYTES_PER_ELEMENT,bytes,"choose the index width from the combined rings");
    assert.equal(mesh.indexType,bytes===2?gl.UNSIGNED_SHORT:gl.UNSIGNED_INT);
    assert.deepEqual(Array.from(indices.slice(-3)),[count-3,count-2,count-1],"last ring keeps its distinct indices");
    assert.equal(mesh.count,indices.length);
    assert.equal(mesh.bytes,vertices.byteLength+indices.byteLength);
  }

  // In the invert stencil, paired interior edges disappear. The remaining
  // directed edges must trace each authored ring, including holes and islands.
  function checkBoundary(rings) {
    const mesh=context.WaffleCanvasGPU.fanOf(gl,rings), edges=new Map();
    function edge(a,b,dir) {
      const key=Math.min(a,b)+"/"+Math.max(a,b);
      const count=(edges.get(key)||0)+Math.sign(b-a)*dir;
      if (count) edges.set(key,count); else edges.delete(key);
    }
    for (let i=0;i<mesh.count;i+=3) {
      const [a,b,c]=indices.subarray(i,i+3);
      edge(a,b,1); edge(b,c,1); edge(c,a,1);
    }
    let base=0, triangles=0;
    for (const ring of rings) {
      const n=ring.length/2;
      if (n>=3) for (let i=0;i<n;i++) edge(base+i,base+(i+1)%n,-1);
      triangles+=Math.max(0,n-2); base+=n;
    }
    assert.equal(mesh.count,triangles*3);
    assert.equal(edges.size,0,"triangle boundaries reproduce the authored copper rings");
  }
  const side=Array.from({length:129},(_,i)=>[i,16*Math.sin(i*.33)]);
  const ribbon=[...side,...side.slice().reverse().map(([x,y])=>[x,y+1.5])].flat();
  checkBoundary([ribbon]);
  const area=(a,b,c)=>Math.abs((vertices[2*b]-vertices[2*a])*(vertices[2*c+1]-vertices[2*a+1])
    -(vertices[2*b+1]-vertices[2*a+1])*(vertices[2*c]-vertices[2*a]));
  let submitted=0, firstVertexFan=0;
  for (let k=0;k<indices.length;k+=3) submitted+=area(indices[k],indices[k+1],indices[k+2]);
  for (let i=1;i+1<ribbon.length/2;i++) firstVertexFan+=area(0,i,i+1);
  assert.ok(submitted<firstVertexFan/2,"a winding copper ribbon shades less than half the original triangle area");
  for (const n of [3,31,32,33,64,65,127]) {
    const corners=side.slice(0,n);
    checkBoundary([ribbon,corners.slice().reverse().flat(),corners.flat(),[4,4]]);
  }
  // Non-finite coordinates in the actual float upload retain the old
  // clipping behaviour even when the source number is a finite double.
  for (const bad of [NaN,1e50]) {
    const broken=ribbon.slice(); broken[0]=bad;
    context.WaffleCanvasGPU.fanOf(gl,[broken]);
    assert.ok(!Number.isFinite(vertices[0]));
    for (let i=0;i<indices.length;i+=3) assert.equal(indices[i],0);
  }
}

// Reuse unchanged coverage regions and keep the old snapshot for in-place edits.
{
  const W=47,H=31, reads=[], region={data:"body",count:2,layer:"Top",net:"GND",bounds:[8,9,15,13]};
  const rings=[[8,9,15,9,15,13,8,13],[9,10,9.1,10,9.1,10.1]];
  let inkChecks=0, paints=0, failing=false;
  const context=vm.createContext({
    navigator:{userAgent:"AppleWebKit"},
    WafflePCBAppearance:{...WafflePCBAppearance,ink(...args){inkChecks++;return WafflePCBAppearance.ink(...args);}},
    // The pour engine's API the coverage reads: rings, their boxes ([x0, y0, x1, y1] per ring), the
    // data's size and the key caches compare (the data text here, so an in-place edit is seen).
    WafflePCBPours:{contours:()=>rings,ringBoxes:()=>rings.flatMap(r=>{const x=r.filter((_,i)=>i%2===0),y=r.filter((_,i)=>i%2===1);return [Math.min(...x),Math.min(...y),Math.max(...x),Math.max(...y)];}),
      dataLength:r=>typeof r.data==="string"?r.data.length:0,dataKey:r=>r.data}
  });
  vm.runInContext(gpuCode.replace(sceneExport,"{pourCoverage, render, damage, stats,"),context);
  const ctx={setTransform(){},clearRect(){},getImageData(...rect){reads.push(rect);return {};}};
  const canvas={width:W,height:H,getContext:()=>ctx};
  const gl={RGBA:2,createTexture:()=>({}),bindTexture(){},deleteTexture(){},texStorage2D(){},texParameteri(){},pixelStorei(){},texSubImage2D(){}};
  const st={gl,canvas,alphaTextures:false,parked:new Map(),stats:{pourBytes:0,coverageUpload:0}};
  const I={canvas,ctx,worldToScreen:point=>point,boardTransform(){},drawBoard(){paints++;if(failing)throw Error("coverage painter failed");}};
  const list=[region], doc={pcbDrawing:{pours:list}}, defs=new Map(), c={pourSig:[]};
  const opts={layer:"Top"}, view={o2:opts,viewport:[0,0,W,H]};
  const cover=x=>context.WaffleCanvasGPU.pourCoverage(I,st,doc,defs,opts,[x,0,1,false,W,H,1],view,list,c).get("Top");
  const prior=cover(0).regions[0];
  assert.equal(cover(1).regions[0],prior,"moving the camera reuses the same geometry record");
  assert.equal(inkChecks,0,"RGBA fallback does not inspect mask colours");
  assert.deepEqual(reads,[[6,7,11,8],[6,7,11,8]],"the two camera keys retain a nonzero cropped readback");
  region.net="CHANGED";c.pourSig=[];
  const edited=cover(1).regions[0];
  assert.notEqual(edited,prior,"an in-place edit produces a new coverage record");
  assert.equal(prior.net,"GND");
  assert.equal(edited.net,"CHANGED");
  assert.equal(edited.bounds,prior.bounds,"a net change does not traverse the contour again");
  assert.equal(paints,3,"an in-place net change still paints the dirty texture");
  region.data="changed contours at the same camera";c.pourSig=[];
  failing=true;
  assert.throws(()=>cover(1),/coverage painter failed/);
  const beforeRetry=paints;
  failing=false;
  cover(1);
  assert.equal(paints,beforeRetry+1,"retry must paint the same camera after the provisional region failed to upload");
}

// Retrying coverage after a failed camera move must remove ink at the old pose.
{
  const W=47,H=31, deleted=new Set(), backing=new Uint8Array(W*H);
  const region={data:"coverage",count:2,layer:"Top",bounds:[8,9,15,13]};
  const rings=[[8,9,15,9,15,13,8,13],[9,10,9.1,10,9.1,10.1]];
  const list=[region], doc={pcbDrawing:{pours:list}}, defs=new Map(), c={pourSig:[]};
  const opts={layer:"Top"}, view={o2:opts,viewport:[0,0,W,H]};
  // The pour engine's API the coverage reads (as in the block above): rings, their boxes and the data's size.
  const context=vm.createContext({navigator:{userAgent:"AppleWebKit"},WafflePCBAppearance,
    WafflePCBPours:{contours:()=>rings,ringBoxes:()=>rings.flatMap(r=>{const x=r.filter((_,i)=>i%2===0),y=r.filter((_,i)=>i%2===1);return [Math.min(...x),Math.min(...y),Math.max(...x),Math.max(...y)];}),
      dataLength:r=>typeof r.data==="string"?r.data.length:0,dataKey:r=>r.data}});
  vm.runInContext(gpuCode.replace(sceneExport,"{pourCoverage, render, damage, stats,"),context);
  let selectedTexture, shift=0, uploadFails=false, onPaint, paints=0;
  const ctx={setTransform(){},clearRect(x,y,w,h){
    for(let row=y;row<y+h;row++)backing.fill(0,row*W+x,row*W+x+w);
  },getImageData(x,y,w,h){
    const data=new Uint8Array(w*h);
    for(let row=0;row<h;row++)data.set(backing.subarray((row+y)*W+x,(row+y)*W+x+w),row*w);
    return data;
  }};
  const canvas={width:W,height:H,getContext:()=>ctx};
  const gl={RGBA:2,createTexture:()=>({pixels:new Uint8Array(W*H)}),
    bindTexture(target,tex){selectedTexture=tex;},texStorage2D(){},texParameteri(){},pixelStorei(){},
    deleteTexture(tex){deleted.add(tex);},
    texSubImage2D(target,level,x,bottom,w,h,format,type,data){
      const y=H-bottom-h;
      for(let row=0;row<h;row++){
        selectedTexture.pixels.set(data.subarray(row*w,(row+1)*w),(row+y)*W+x);
        if(uploadFails)throw Error("coverage upload failed after a partial write");
      }
    }};
  const st={gl,canvas,alphaTextures:false,parked:new Map(),stats:{pourBytes:0,coverageUpload:0}};
  const I={canvas,ctx,worldToScreen:([x,y])=>[x-shift,y],boardTransform(){},
    drawBoard(){
      paints++;
      for(let y=9;y<13;y++)backing.fill(255,y*W+8-shift,y*W+15-shift);
      onPaint?.();
    }};
  const cover=x=>{
    shift=x;
    return context.WaffleCanvasGPU.pourCoverage(I,st,doc,defs,opts,[x,0,1,false,W,H,1],view,list,c).get("Top");
  };
  const expected=x=>{
    const pixels=new Uint8Array(W*H);
    for(let y=9;y<13;y++)pixels.fill(255,y*W+8-x,y*W+15-x);
    return pixels;
  };
  const old=cover(0).tex;
  assert.deepEqual(old.pixels,expected(0));
  uploadFails=true;
  assert.throws(()=>cover(-20),/coverage upload failed/);
  uploadFails=false;
  const moved=cover(-20).tex;
  assert.deepEqual(moved.pixels,expected(-20),"a failed camera move cannot leave old ink outside the new upload");
  assert.ok(deleted.has(old));
  assert.notEqual(moved,old);

  // A reentrant successful paint takes ownership of the same layer before the
  // older paint throws. Its already-valid texture must survive that old catch.
  let successor;
  onPaint=()=>{
    onPaint=null;
    successor=cover(-10);
    throw Error("stale paint lost to a newer successful render");
  };
  assert.throws(()=>cover(-5),/stale paint lost/);
  const winner=successor.tex;
  assert.ok(!deleted.has(winner),"the older failure must not discard a newer successful mask");
  assert.deepEqual(winner.pixels,expected(-10));
  const before=paints;
  assert.equal(cover(-10),successor);
  assert.equal(paints,before,"the successful reentrant coverage remains a cache hit");
}


// Only a complete, single-colour coverage mask takes the direct WebKitGTK transfer.
{
  const W=47,H=31, gtk={platform:"Linux aarch64",userAgent:"AppleWebKit/605.1 Safari/605.1"};
  for (const [navigator, direct] of [[gtk,true],[{...gtk,platform:"MacIntel"},false],
    [{...gtk,userAgent:"Android AppleWebKit/605.1"},false],[{userAgent:gtk.userAgent},false]]) {
    const context=vm.createContext({WafflePCBAppearance,WaffleCanvas:{webKitGTK:WaffleCanvas.webKitGTK},navigator});
    vm.runInContext(gpuCode.replace(sceneExport,"{uploadCanvas, render, damage, stats,"),context);
    const area=[], transfers=[], stores=new Map(), data={};
    const canvas={width:W,height:H,getContext:()=>({getImageData(...rect){area.push(rect);return data;}})};
    const gl={ALPHA:1,RGBA:2,UNPACK_ALIGNMENT:3,UNPACK_FLIP_Y_WEBGL:4,bindTexture(){},
      pixelStorei(key,value){stores.set(key,value);},texSubImage2D(...args){transfers.push(args);}};
    const upload=(...args)=>context.WaffleCanvasGPU.uploadCanvas(gl,{},canvas,...args);
    upload(0,0,W,H,gl.ALPHA);
    assert.equal(transfers.at(-1).at(-1),direct?canvas:data,"full mask texture source");
    upload(2,4,7,9,gl.ALPHA);
    assert.equal(transfers.at(-1).at(-1),data,"read just the changed mask area");
    assert.deepEqual(transfers.at(-1).slice(2,6),[2,H-4-9,7,9],"bottom-origin upload of the same rectangle");
    upload(0,0,W,H,gl.RGBA);
    assert.equal(transfers.at(-1).at(-1),data,"colour bands preserve their RGBA readback");
    assert.deepEqual(area,direct?[[2,4,7,9],[0,0,W,H]]:[[0,0,W,H],[2,4,7,9],[0,0,W,H]]);
    assert.equal(stores.get(gl.UNPACK_ALIGNMENT),4);
    assert.equal(stores.get(gl.UNPACK_FLIP_Y_WEBGL),false);
  }
}

{
  const vmLayerOrder = vm.createContext({WafflePCBAppearance, WaffleSpatial});
  vm.runInContext(gpuCode.replace(sceneExport,"{scope, layerPlan, drawPasses, render, damage, stats,"),vmLayerOrder);
  const {scope,layerPlan,drawPasses}=vmLayerOrder.WaffleCanvasGPU;
  const visible = ["Top", "Bottom", "Multi", "Mechanical 1", "Mechanical 2", "Silk"];
  const layers = new Map(visible.map(layer=>[layer,{layer,rep:{kind:"via",fromLayer:"Top",toLayer:"Bottom"}}]));
  const board = Waffle.sheet("pcb","Single layer ordering"), defs = new Map();
  const st = {scene:{layers,cache:{bounds:[-200,-100,200,100],rev:1,all:[]}},stats:{}};
  const order = ["Mechanical 2","Mechanical 1","Bottom","Silk","Multi","Top"];
  let calls = 0;
  const I = {query:()=>[],paintOrder(){calls++;return order;}};
  const cam = [0,0,8,true,400,320,2];
  const active = {layer:"Top"}, multi = layers.get("Multi").rep;
  assert.ok(WafflePCBAppearance.visible("Multi",multi,{...active,layerMode:"single"}));
  assert.ok(!WafflePCBAppearance.visible("Multi",{...multi,fromLayer:"Inner 1"},{...active,layerMode:"single"}));
  const stored = {layer:"Top",bounds:[-1,-1,2,2]};
  board.pcbDrawing = {pours:[stored]};
  const preview = [stored,{layer:"Mechanical 2",bounds:[-2,-2,2,2]}];
  for (const layerMode of ["all","single","dim"]) {
    const opts = {...active,layerMode,ghost:{kind:"track",layer:"Mechanical 2",width:.2,points:[[0,0],[2,0]]}};
    scope(I,st,board,defs,opts,cam,preview);
    const plan=layerPlan(st,opts,true), pass=drawPasses(st,plan,st.scene.order,new Map());
    const layersInOrder=Array.from(pass,x=>x.layer);
    if (layerMode==="single") {
      assert.equal(st.scene.order,null,"visible single-layer ranks need no viewport tie scan");
      assert.equal(calls,1,"the hidden mechanical pair never triggers single-layer order collection");
      assert.deepEqual(layersInOrder,["Multi","Top"],"spanning copper and the active layer keep their physical order");
      assert.ok(!WafflePCBAppearance.visible(opts.ghost.layer,opts.ghost,opts),"the ghost uses the same single-layer visibility");
    } else {
      assert.equal(calls,layerMode==="all"?1:2,"tied visible layers still consult the reference painter");
      assert.ok(layersInOrder.indexOf("Mechanical 2")<layersInOrder.indexOf("Mechanical 1"),
        "equal-ranked mechanics still use the order from the live viewport");
    }
  }
  // A prospective visible layer can be pour-only. It still has its pass
  // and composes above Multi without needing the arbitrary hidden ties.
  layers.delete("Top");
  board.pcbDrawing.pours=[];
  const only = {layer:"Top",bounds:[-2,-2,2,2]}, opts={...active,layerMode:"single"};
  scope(I,st,board,defs,opts,cam,[only]);
  const passes=drawPasses(st,layerPlan(st,opts,true),st.scene.order,new Map([["Top",[only]]]));
  assert.deepEqual(Array.from(passes,p=>p.layer),["Multi","Top"]);
  assert.equal(calls,2,"preview-only copper does not start tie ordering in single mode");
  console.log("Single-layer GPU order ignores hidden ties and keeps the active and spanning physical passes");
}


{
  const angle = 33, location = [20,11], disk = [3,-2], pad = [2,4], ellipse = [4,-6];
  const polygon = [[-.7,-.4],[.9,-.4],[.1,.65]], padAngle = 26;
  const arc = {kind:"arc",c:[-2,7],r:1.1,start:15,end:100,ccw:true};
  const detail = t => {
    const a = t*Math.PI/180;
    return [arc.c[0]+arc.r*Math.cos(a),arc.c[1]-arc.r*Math.sin(a)];
  };
  const rotate = ([x,y],a) => [x*Math.cos(a)-y*Math.sin(a), x*Math.sin(a)+y*Math.cos(a)];
  const worldAt = ([x,y],mirror) => rotate([mirror?-x:x,y],angle*Math.PI/180).map((v,i)=>v+location[i]);
  const padVertex = p => rotate(p,padAngle*Math.PI/180).map((v,i)=>v+pad[i]);
  const round = p => Array.from(p,n=>Math.round(n*1e4)/1e4);
  const equalPoint = (a,b) => a && b && Math.hypot(a[0]-b[0],a[1]-b[1]) < .00008;
  for (const [layer, mirror] of [["Bottom",true],["Top",true],["Bottom",false]]) {
    const part={id:"pose",kind:"part",def:"pose-lib",ref:"",value:"",layer,x:location[0],y:location[1],angle,mirror};
    const points = [detail(15),detail(100)];
    const def={id:part.def,name:"Asymmetric pad footprint",footprint:{shapes:[
      {kind:"circle",layer,x:disk[0],y:disk[1],r:1,fill:true},
      {kind:"path",layer,points,arc,width:.13}
    ],pads:[
      {number:"1",layer,x:pad[0],y:pad[1],angle:padAngle,w:1.8,h:1.1,drill:0,shape:"custom",poly:polygon},
      {number:"2",layer,x:ellipse[0],y:ellipse[1],angle:padAngle,w:1.7,h:.8,drill:0,shape:"ellipse"}
    ]}};
    const project=Waffle.project("Raw reflected footprint",[def]), board=project.documents.find(d=>d.kind==="pcb");
    board.items=[part]; board.outline=[[10,0],[32,0],[32,23],[10,23]];
    const defs=new Map([[def.id,def]]);
    const diskAt=worldAt(disk,mirror), ellipseAt=worldAt(ellipse,mirror);
    const padPolygon=polygon.map(p=>round(worldAt(padVertex(p),mirror))).sort();
    const [arcStart,arcEnd]=points.map(world=>worldAt(world,mirror));
    const sceneInput={doc:board,defs,rev:1,all:board.items,byId:new Map([[part.id,part]])};
    const state={stats:{},parked:new Map(),gl:{}};
    delete sandbox.WaffleNavHost.boardGeometry;
    const scene=gpu.update(state,sceneInput,layer), buffers=scene.layers.get(layer);
    const vertices=({f,stride,n})=>Array.from({length:n},(_,i)=>Array.from(f.subarray(i*stride,(i+1)*stride)));
    const triangle=vertices(buffers.ptri).map(p=>round(p.slice(0,2))).sort();
    assert.deepEqual(triangle,padPolygon,"GPU custom land has the physical handedness and local pad rotation");
    const blobs=vertices(buffers.pblob);
    assert.ok(blobs.some(p=>equalPoint(p,diskAt)),"GPU emits the physical disk center");
    const ellipseBlob=blobs.find(p=>equalPoint(p,ellipseAt));
    assert.ok(ellipseBlob,"GPU emits the physical ellipse center");
    assert.ok(Math.abs(ellipseBlob[4]-(angle+(mirror?-padAngle:padAngle))*Math.PI/180)<1e-6,"GPU ellipse uses the reflected local rotation");
    assert.ok(vertices(buffers.pseg).some(p=>equalPoint(p,arcStart)&&equalPoint(p.slice(2),arcEnd)),"GPU poses the authored arc samples");
    for(let camera=0;camera<5;camera++)assert.equal(gpu.update(state,sceneInput,layer),scene,"camera-only work reuses GPU pose buffers");

    const readPath = (view,commands) => {
      const points=[], curve=[];
      for(let i=0;i<commands.length;){
        const op=commands[i++], n=op===2?6:op===3?0:2;
        if(n){const p=view.screenToWorld(commands.slice(i+n-2,i+n));points.push(p);if(op===2)curve.push(p);}
        i+=n;
      }
      return {points,curve};
    };
    for(const batch of [false,true]) for(const flipped of [false,true]){
      const rec=WafflePDF.recorder(500,390), view=WaffleCanvas.create(rec.canvas);
      const ctx=rec.canvas.getContext("2d"), captions=[];
      const fillText=ctx.fillText.bind(ctx);
      ctx.fillText=(text,...args)=>{
        if(text==="1" || text==="2")captions.push(ctx.getTransform());
        fillText(text,...args);
      };
      view.restoreCamera({cx:20,cy:11,scale:12,referenceScale:12,flipped});
      view.internals().lodForce=batch;
      const opts={layer,layerMode:"single",flipped,grid:false,origin:false,showUnrouted:false,noReuse:true,
        recordLayer:name=>rec.setLayer(name?{id:name,name}:null)};
      view.render(board,defs,opts);
      if(batch)assert.ok(view.internals().cache.lod.info.has(part),"raw mirrored art remains batchable");
      const paths=rec.list.filter(op=>op.k==="p"&&op.layer?.name===layer)
        .map(op=>({...readPath(view,op.d),fill:op.fill}));
      const center=({curve})=>curve[0]?.map((v,i)=>(v+curve[2][i])/2);
      assert.ok(paths.some(p=>p.fill&&p.curve.length===4&&equalPoint(center(p),diskAt)),"Canvas paints the physical circle");
      assert.ok(paths.some(p=>p.fill&&p.curve.length===4&&equalPoint(center(p),ellipseAt)),"Canvas paints the physical ellipse");
      assert.ok(paths.some(p=>p.fill&&padPolygon.every(v=>p.points.some(w=>equalPoint(v,w)))),"Canvas paints the asymmetric land vertices");
      assert.ok(paths.some(p=>!p.fill&&p.curve.length&&equalPoint(p.points[0],arcStart)&&equalPoint(p.points.at(-1),arcEnd)),"Canvas keeps the exact posed arc");
      assert.equal(view.hit(board,defs,diskAt,opts),part,"Canvas picking uses the painted disk");
      if(mirror)assert.equal(view.hit(board,defs,worldAt(disk,false),opts),null,"the unreflected disk position is empty");
      if(!batch){
        view.restoreCamera({cx:20,cy:11,scale:20,referenceScale:20,flipped});
        view.render(board,defs,opts);
        assert.equal(captions.length,2);
        assert.ok(captions.every(({a,b,c,d})=>a>0&&d>0&&Math.abs(b)+Math.abs(c)<1e-9),"pad captions stay upright with either footprint or view reflection");
      }
    }
  }
  console.log("Footprint disk, arc, asymmetric land and ellipse align on raw, batched and GPU paths from either side");
}

{
  const layer="Bottom silk", angle=33, [x,y]=[4,2], a=angle*Math.PI/180;
  const text={kind:"text",text:"F",layer,x,y,size:1.4,angle:17,mirrored:false};
  const lib={id:"text",footprint:{shapes:[text],pads:[]}}, defs=new Map([[lib.id,lib]]);
  const part={id:"A",kind:"part",def:lib.id,x:12,y:10,angle,mirror:true,layer:"Bottom"};
  const label={...text,id:"F",kind:"label",x:part.x-x*Math.cos(a)-y*Math.sin(a),y:part.y-x*Math.sin(a)+y*Math.cos(a),angle:50};
  function strokes(item,flipped) {
    const doc=Waffle.sheet("pcb","Footprint text pose");
    doc.items=[item];
    const rec=WafflePDF.recorder(400,300), view=WaffleCanvas.create(rec.canvas);
    view.restoreCamera({cx:10,cy:9,scale:26,referenceScale:26,flipped});
    view.render(doc,defs,{layer,layerMode:"single",grid:false,origin:false,showUnrouted:false,noReuse:true,
      recordLayer:name=>rec.setLayer(name?{id:name,name}:null)});
    return rec.list.filter(op=>op.k==="p"&&op.layer?.name===layer).map(op=>op.d.map(n=>Math.round(n*1e5)/1e5));
  }
  for(const flipped of [false,true]){
    const expected=strokes(label,flipped);
    assert.ok(expected.length,"the direct glyph was painted");
    assert.deepEqual(strokes(part,flipped),expected,"footprint reflects the text anchor and keeps its authored glyph orientation");
  }
}

{
  const strips = WaffleCanvas.create(WafflePDF.recorder(100, 80).canvas).internals().exposedPanStrips;
  const fresh = (W, H, cx, cy) => {
    const rw = Math.max(0, Math.min(W, W + cx) - Math.max(0, cx));
    const rh = Math.max(0, Math.min(H, H + cy) - Math.max(0, cy));
    return W * H - rw * rh;
  };
  const cover = (rects, dpr) => {
    const W = 100 * dpr, H = 80 * dpr, grid = new Uint8Array(W * H);
    let n = 0;
    for (const [x0, y0, x1, y1] of rects) {
      for (let y = y0 * dpr; y < y1 * dpr; y++) for (let x = x0 * dpr; x < x1 * dpr; x++) {
        assert.equal(grid[y * W + x], 0, "pan strips overlap");
        assert.ok(x >= 0 && y >= 0 && x < W && y < H, "pan strip leaves the viewport");
        grid[y * W + x] = 1;
        n++;
      }
    }
    return n;
  };
  for (const dpr of [1, 2]) for (const [dx, dy] of [[1, -1], [1, 1], [-1, 1], [-1, -1], [3, -5], [3, 5], [-3, 5], [-3, -5], [4, -6], [-4, 6]]) {
    assert.equal(cover(strips(100, 80, dx / dpr, dy / dpr), dpr), fresh(100 * dpr, 80 * dpr, dx, dy));
  }
  const band = strips(200, 160, -3, 5).map(([x0, y0, x1, y1]) => [1000 + x0, -40 + y0, x1 - x0, y1 - y0]);
  assert.ok(band.some(([x, , w]) => x + w > 200), "unwrapped device strips stay outside the texture origin");
  console.log("Diagonal pan strips match a fresh repaint at DPR 1 and 2");
}



{
  // Drive the real memory accounting and probe scheduler on a 120 Hz clock.
  let time = 0, sequence = 0, paused = false, onPower, state, status, sync = true, invalid = false, createSync = true;
  const tasks = new Map(), live = new Set(), submitted = [], queries = [];
  let waits = 0, flushes = 0, wakeups = 0;
  const schedule = (run, delay) => { tasks.set(++sequence, {at:time + delay, run}); return sequence; };
  const cancel = id => tasks.delete(id);
  function tick(ms) {
    const end = time + ms;
    for (;;) {
      const next = [...tasks].sort((a,b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      tasks.delete(next[0]); time = next[1].at; wakeups++;
      next[1].run();
    }
    time = end;
  }
  const screen = {width:360,height:260,style:{},isConnected:true}, listeners = new Map();
  const input = {canvas:screen,cache:{doc:board},repaint() {}};
  const gl = {
    SYNC_GPU_COMMANDS_COMPLETE:1, ALREADY_SIGNALED:2, CONDITION_SATISFIED:3, TIMEOUT_EXPIRED:4, WAIT_FAILED:5,
    NO_ERROR:0, INVALID_OPERATION:6, OUT_OF_MEMORY:7, CONTEXT_LOST_WEBGL:8,
    isContextLost:() => state.lost,
    fenceSync() {
      if (!createSync) return null;
      const fence = {command:state.commandEpoch, memory:state.driverMemoryEpoch};
      submitted.push(fence); live.add(fence);
      assert.equal(live.size,1,"one fence at a time");
      return fence;
    },
    flush() { flushes++; },
    deleteSync(fence) { assert.ok(live.delete(fence),"each fence is deleted exactly once"); },
    clientWaitSync(fence, flags, timeout) {
      assert.ok(live.has(fence)); assert.equal(flags,0); assert.equal(timeout,0);
      waits++;
      if (!sync) return this.TIMEOUT_EXPIRED;
      if (invalid) return this.WAIT_FAILED;
      status = fence;
      return this.CONDITION_SATISFIED;
    },
    getError() {
      queries.push({command:state.commandEpoch, fence:status?.command, memory:state.driverMemoryEpoch, covered:status?.memory});
      return errors.shift() ?? this.NO_ERROR;
    }
  };
  const errors = [], env = {
    WafflePCBAppearance, performance:{now:() => time}, setTimeout:schedule, clearTimeout:cancel,
    requestAnimationFrame:callback => schedule(callback,8), cancelAnimationFrame:cancel,
    WaffleCanvas:{resizeBacking(canvas,width,height) { Object.assign(canvas,{width,height}); }},
    WaffleCanvasGPUPref:{decision:() => ({use:true})},
    WafflePower:{visible:() => !paused,onChange(callback) { onPower = callback; }},
    WaffleIdle:{idle(callback) { return schedule(() => callback({didTimeout:false}),1); }, cancel,
      sampleFrame(callback) { return schedule(callback,8); }, cancelSample:cancel}
  };
  const vmMemory = vm.createContext(env);
  vm.runInContext(gpuCode.replace(sceneExport,
    "{render, damage, stats, views, memory, queueDriverMemoryProbe, listen,"),vmMemory);
  const memoryGPU = vmMemory.WaffleCanvasGPU;
  function newState() {
    state = {shown:true,lost:false,losses:0,checkMemory:false,driverMemoryEpoch:0,commandEpoch:0,
      canvas:{width:360,height:260,style:{},addEventListener(name,handler) { listeners.set(name,handler); }},
      gl, parked:new Map(), pours:new Map(), stats:{pourBytes:0,driverMemoryChecks:0,driverMemoryCheckMs:0,driverFenceSubmissions:0}};
    memoryGPU.views.set(input,state);
    memoryGPU.listen(input,state);
  }
  function paint(allocation = false) {
    state.commandEpoch++;
    if (allocation) { state.checkMemory = true; memoryGPU.memory(input,state,board); }
    memoryGPU.queueDriverMemoryProbe(input,state,board);
  }

  newState();
  sync = false;
  paint(true); tick(40);
  assert.equal(submitted.length,1,"the initial allocation submits a fence");
  const early = waits;
  for (let frame=0;frame<24;frame++) { paint(frame===12); tick(8); }
  assert.deepEqual([submitted.length,flushes,queries.length],[1,1,0],"uninterrupted camera draws and a newer allocation retain the in-flight fence");
  assert.ok(waits-early<=7,"a stale in-flight fence backs off during continuous drawing");
  sync = true;
  for (let frame=0;frame<24;frame++) { paint(); tick(8); }
  assert.deepEqual([submitted.length,queries.length],[1,0],"busy frames neither replace the fence nor read stale errors");
  for (let frame=0;frame<4;frame++) { paint(); tick(80); }
  assert.deepEqual([submitted.length,queries.length,state.stats.driverMemoryChecks],[2,1,1],"ongoing input with gaps checks the later allocation");
  assert.equal(queries[0].memory,2);
  assert.equal(state.stats.driverFenceSubmissions,2);
  const settled = wakeups;
  tick(200); assert.equal(wakeups,settled,"healthy completed checks stop the scheduler");

  paint(true); sync = false; tick(40);
  assert.equal(live.size,1);
  paused = true; onPower({visible:false});
  const hidden = [submitted.length,queries.length,wakeups];
  tick(160);
  assert.equal(live.size,0);
  assert.deepEqual([submitted.length,queries.length,wakeups],hidden,"hidden views do no probe work");
  paused = false; onPower({visible:true});
  sync = true; errors.push(gl.INVALID_OPERATION,gl.OUT_OF_MEMORY);
  for (let frame=0;frame<4;frame++) { paint(); tick(80); }
  assert.equal(state.over?.reason,"the GPU ran out of memory");
  assert.equal(state.stats.driverMemoryChecks,2,"uncovering checks the pending allocation and drains both errors");
  assert.equal(queries.length,3);
  for (const q of queries) assert.deepEqual([q.command,q.memory],[q.fence,q.covered],"getError never waits for a later draw or allocation");
  const finished = wakeups;
  tick(200); assert.equal(wakeups,finished,"finished checks do not wake the idle scheduler");

  newState(); sync = false; paint(true); tick(40);
  listeners.get("webglcontextlost")({preventDefault() {}});
  assert.equal(live.size,0);
  const lost = [queries.length,wakeups];
  tick(200); assert.deepEqual([queries.length,wakeups],lost,"context loss cancels the pending fence and callbacks");
  listeners.get("webglcontextrestored")();
  assert.equal(state.restoring,true);
  newState(); sync = true; paint(true); tick(80);
  assert.equal(state.stats.driverMemoryChecks,1,"the replacement context checks its own allocations");

  newState();
  paint(true); tick(34);
  state.checkMemory = true; state.commandEpoch++; state.settleJob = {};
  tick(64);
  assert.equal(state.stats.driverMemoryChecks,0,"a partial texture slice blocks the old fence from authorizing getError");
  state.settleJob = null; tick(128);
  assert.equal(state.stats.driverMemoryChecks,1,"a cancelled slice still accounts for submitted allocations");
  assert.equal(queries.at(-1).memory,2);
  assert.deepEqual([queries.at(-1).command,queries.at(-1).memory],[queries.at(-1).fence,queries.at(-1).covered]);

  invalid = true;
  paint(true); tick(80);
  assert.equal(state.over?.reason,"the GPU could not complete its memory check");
  assert.equal(state.stats.driverMemoryChecks,1,"a failed fence never authorizes getError");

  newState(); createSync = false; paint(true); tick(80);
  assert.equal(state.over?.reason,"the GPU could not complete its memory check");
  assert.equal(state.stats.driverMemoryChecks,0,"a missing fence never authorizes getError");

  newState(); vmMemory.__waffleGpuCapMB = .000001;
  paint(true);
  assert.match(state.over?.reason,/GPU memory \(limit/,"the estimated cap rejects synchronously");
  assert.equal(tasks.size,0);
  assert.equal(flushes,submitted.length);
  console.log("GPU memory fences coalesce busy draws, wait for current work, and cancel on hide or context loss");
}

for (const [hz, posted] of [[60,false],[120,false],[60,true],[120,true]]) {
  // Run production settleSlices on a virtual display clock with deterministic costs for its two steps
  // (scope, then pour coverage), so the scheduling test needs no WebGL driver.
  const period = 1000 / hz, tasks = new Map(), perFrame = new Map(), order = [], worked = [];
  let running, displayDelay=0, messageDelay=.25, channels=0, staleMessage, clockReads=0;
  const scratch = [], drawn = [], shownOverlays = [];
  let time = 0, next = 0, hidden = false, efficient = false, backingSizes = 0, fullBackings = 0, onPower;
  function task(run, at, kind, depth = 0) {
    tasks.set(++next, {run, at, kind, depth, exact:0, wide:0, fromDisplay:running?.kind==="display"});
    return next;
  }
  function runNext() {
    const [id, job] = [...tasks].sort((a,b) => a[1].at - b[1].at)[0];
    tasks.delete(id);
    time = Math.max(time, job.at);
    const started=time;
    running=job;
    try { job.run(); }
    finally {
      if(job.exact || job.wide)worked.push({exact:job.exact,wide:job.wide,ms:time-started,fromDisplay:job.fromDisplay});
      running=null;
    }
  }
  function drain() {
    for (let i = 0; tasks.size; i++) {
      assert.ok(i < 100, "text slices settle and stop scheduling refreshes");
      runNext();
    }
  }
  function work(I, ms) {
    const frame = Math.floor(time / period + .00001);
    if(I.wide || !posted)perFrame.set(frame, (perFrame.get(frame) || 0) + ms);
    running[I.wide?"wide":"exact"]++;
    time += ms;
    order.push(I.name);
  }
  const fixture = {
    WafflePCBAppearance, performance:{now() { clockReads++; return time; }},
    WaffleCanvasGPUPref:{decision:() => ({use:true})},
    setTimeout(run,delay) {
      const depth=running?.kind==="timer" ? running.depth+1 : 0;
      return task(run,time+Math.max(depth>=5?4:.25,delay),"timer",depth);
    },
    clearTimeout:id => tasks.delete(id),
    MessageChannel:function() {
      channels++;
      const ids=new Set(), port1=this.port1={close() {
        if (!ids.closed) { ids.closed=true; channels--; }
        for(const id of ids)tasks.delete(id);
      }};
      this.port2={postMessage(data) {
        const receive=port1.onmessage;
        staleMessage=()=>receive({data});
        const id=task(()=>{ids.delete(id);receive({data});},time+messageDelay,"message");
        ids.add(id);
      },close(){}};
    },

    WaffleIdle:{sampleFrame:run => task(() => run(time), Math.max(time+displayDelay,period*(1+Math.floor(time/period+.00001))), "display"),
      cancelSample:id => tasks.delete(id)},
    WafflePower:{visible:() => !hidden, efficient:() => efficient, onChange:run => { onPower = run; }},
    WaffleCanvas:{resizeBacking(c,w,h) {
      backingSizes++;
      if (c.width!==w || c.height!==h) fullBackings++;
      if (c.height>h) c.height=h;
      if (c.width!==w) c.width=w;
      if (c.height!==h) c.height=h;
    }},
    document:{createElement() {
      let width = 300;
      const c = {height:150, get width() { return width; }, set width(value) { width = value; c.ink = null; }};
      const ctx = {canvas:c, setTransform() {}, clearRect() { c.ink = null; }};
      c.getContext = () => ctx;
      scratch.push(c);
      return c;
    }},
    draw(_I, _st, _doc, _defs, _opts, cam) { drawn.push(cam.slice(0,3)); },
    scope(I, ...args) {
      if (I.scopeWitness) return I.scopeWitness(I, ...args);
      work(I, I.scopeWork ?? .75); I.onScope?.(); return {viewport:[0,0,4,4],o2:{}};
    },
    pourCoverage(I) { if (I.fail) throw new Error("coverage failed"); work(I, .75); I.onCoverage?.(); },
    copyCanvas(c, prior) { return Object.assign(prior || {}, {width:c.width,height:c.height,ink:c.ink}); }
  };
  if (!posted) delete fixture.MessageChannel;
  const sliceVM = vm.createContext(fixture);
  vm.runInContext(gpuCode.replace("  return Object.freeze(" + sceneExport,
    "  const realScope = scope; ({scope, pourCoverage, copyCanvas, draw} = globalThis);\n" +
    "  const settleAfterMove = afterMove; place = memory = () => true; update = afterMove = queueDriverMemoryProbe = () => {};\n" +
    "  return Object.freeze({render, damage, stats, views, settleSlices, wideLayers, scheduleWide, wideFits, freeWide, releaseCanvas, covers, settleAfterMove, realScope,"), sliceVM);
  const slices = sliceVM.WaffleCanvasGPU;
  function viewForSlices(name, wide = false, height = 80) {
    const cam = [0, 0, 1, false, 200, height, 1], canvas = {width:200,height,isConnected:true}, deleted = [];
    const ctx = {canvas, save() {}, restore() {}, setTransform() {}, drawImage(overlay) { shownOverlays.push(overlay); }};
    canvas.getContext = () => ctx;
    const I = {name, wide, canvas, ctx, cam:() => cam, cache:{doc:board,rev:1}, withCamera(x,y,s,fn) { fn(); },
      sync() { return this.cache; }, repaint() { this.repaints = (this.repaints || 0) + 1; },
      boardTransform() {}, paintTop() {}, drawBoard(ctx, parts) { ctx.canvas.ink = parts[0].id; this.onOverlay?.(); }};
    const st = {canvas, shown:true, strict:true, powerPreference:"low-power",
      scene:{rev:1,cache:{all:[{id:"selected",kind:"part"}]}}, commandEpoch:0, gl:{deleteTexture:tex => deleted.push(tex)},
      stats:{acc:{n:0,gesture:0,board:0}, settleWorkMs:0, wideWorkMs:0}};
    slices.views.set(I, st);
    const target = wide ? {getContext:() => ctx} : canvas;
    let completed;
    return {I, st, cam, deleted, get completed() { return completed; }, start() {
      slices.settleSlices(I, st, board, new Map(), {}, [], wide ? "widePrep" : "settleJob", cam, target,
        () => { completed = time; });
    }};
  }

  const stageRows = [];
  sliceVM.WaffleDiagnostics = {performance:{rendererStages:true, rendererStageEpoch:1, renderStage(name, ms) { stageRows.push([name,ms]); }}};
  const wide = viewForSlices("wide", true), exact = viewForSlices("exact");
  wide.start(); exact.start();
  assert.equal(tasks.size, 1, "views subscribe to one display clock");
  drain();
  // The view's own job takes two steps (its scope, then pour coverage); a wide job only its scope.
  sliceVM.WaffleDiagnostics.performance.rendererStages = false;
  sliceVM.WaffleDiagnostics.performance.rendererStageEpoch = 0;
  sliceVM.WaffleDiagnostics.performance.renderStage = () => assert.fail("ordinary operation must skip detailed stage recording");
  const foreground=worked.filter(task=>task.exact);
  const deliveries=stageRows.filter(([name])=>name==="stationary-dispatch").map(([,ms])=>ms);
  assert.deepEqual(deliveries,posted?foreground.map(()=>.25):[],"record exactly one wait for each accepted posted step");
  assert.deepEqual([order.filter(name=>name==="exact").length,order.filter(name=>name==="wide").length],[2,1]);
  const e = slices.resourceCounters(exact.I), w = slices.resourceCounters(wide.I);
  assert.deepEqual([e.slicing, e.settleWorkMs, e.wideWorkMs], [false, 1.5, 0]);
  assert.deepEqual([w.slicing, w.wideWorkMs, w.settleWorkMs], [false, .75, 0]);
  if (!posted) {
    assert.ok(foreground.every(job=>job.fromDisplay),"when message tasks are unavailable, exact work starts on a display sample");
    console.log(`GPU settle steps at ${hz} Hz without MessageChannel, exact ${exact.completed.toFixed(2)} ms, wide ${wide.completed.toFixed(2)} ms`);
    continue;
  }
  console.log(`GPU settle steps at ${hz} Hz, exact ${exact.completed.toFixed(2)} ms, wide ${wide.completed.toFixed(2)} ms`);
  assert.ok(foreground.every(task=>task.exact===1&&!task.wide),"every exact step yields before returning to another pane or job");
  assert.ok(worked.filter(job=>job.wide).every(job=>job.fromDisplay),"only a display sample can start wide work");
  assert.deepEqual(order.slice(0, 2), ["exact","exact"], "exact-camera work gets priority");
  assert.ok(exact.completed < 17, "a foreground message task never inherits nested timer delays");

  // A new camera abandons the job and asks for a repaint.
  exact.start(); runNext();
  exact.cam[0]++; drain();
  assert.equal(exact.I.repaints, 1);
  assert.equal(slices.resourceCounters(exact.I).slicing, false);

  // Hiding after the display callback but before the posted work cancels both kinds of job.
  exact.start(); wide.start(); runNext();
  hidden = true; onPower({visible:false});
  assert.equal(tasks.size, 0);
  assert.equal(slices.resourceCounters(exact.I).slicing, false);
  assert.equal(slices.resourceCounters(wide.I).slicing, false);

  hidden = false; onPower({visible:true});
  const failure = viewForSlices("failed"), wideBefore = wide.completed;
  failure.I.fail = true;
  failure.start(); wide.start(); drain();
  assert.equal(failure.completed, undefined);
  assert.equal(slices.resourceCounters(failure.I).slicing, false);
  assert.ok(wide.completed > wideBefore, "failure cannot strand other work");

  // A running step can cancel the last queued view, enqueue a new one, and cancel itself.
  const active = viewForSlices("cancelling"), pending = viewForSlices("superseded", true), fresh = viewForSlices("fresh");
  active.I.onScope = () => { slices.pause(pending.I); fresh.start(); slices.pause(active.I); };
  pending.start(); active.start(); runNext(); runNext();
  assert.equal(tasks.size, 1, "only one successor can be armed during the current refresh");
  drain();
  assert.equal(active.completed, undefined);
  assert.equal(pending.completed, undefined);
  assert.ok(fresh.completed > 0);
  assert.equal(tasks.size, 0, "reentrant cancellation cannot leave a display callback");

  active.I.onScope = () => slices.pause(active.I);
  active.start(); drain();
  assert.equal(tasks.size, 0, "cancelling the running job leaves no scheduled work");

  order.length=0;
  const left=viewForSlices("left"), right=viewForSlices("right");
  left.start();right.start();drain();
  assert.deepEqual(order,["left","right","left","right"],"exact panes take turns between their steps");
  assert.ok(left.completed > 0 && right.completed > 0);

  const interrupted=viewForSlices("interrupted");
  interrupted.I.onScope=()=>task(()=>interrupted.cam[0]++,time+.1,"input");
  interrupted.start();drain();
  assert.equal(interrupted.completed,undefined,"new input runs before the coverage step, which is never published");
  assert.equal(interrupted.I.repaints,1);
  assert.equal(tasks.size,0);

  const abandoned=viewForSlices("old channel"), current=viewForSlices("new channel");
  abandoned.start();
  const late=staleMessage;
  slices.pause(abandoned.I);
  current.start();
  assert.equal(channels,1,"the superseded message channel closed");
  const workedBefore=worked.length;
  task(late,time,"message");runNext();
  assert.equal(worked.length,workedBefore,"a posted message from a cancelled channel cannot start the new job");
  drain();
  assert.ok(current.completed > 0);
  assert.equal(channels,0,"no channel remains when the exact queue drains");

  const held=viewForSlices("display held",true), heldExact=viewForSlices("ready");
  displayDelay=1000;
  const began=time;
  held.start(); heldExact.start();
  for(let steps=0;heldExact.completed===undefined;steps++){
    assert.ok(steps<10 && tasks.size,"the stationary camera completes while the display sample is held");
    runNext();
  }
  assert.ok(heldExact.completed-began<28);
  assert.equal(held.completed,undefined,"the speculative view still waits for display refresh");
  slices.pause(held.I);
  displayDelay=0;
  assert.equal(tasks.size,0,"completion and cancellation leave no idle callback");
  assert.equal(channels,0,"closed or completed jobs leave no message ports");
  if (hz !== 60) continue;
  {
    // A deterministic delivery delay is recorded once per accepted posted step, and stops at the recorder boundary.
    const source=fs.readFileSync(path.join(__dirname,"../../app/shell/problems-diagnostics/performance-diagnostics.js"),"utf8");
    vm.runInContext(source,sliceVM);
    const diagnostics=sliceVM.WaffleDiagnostics=sliceVM.WafflePerformanceDiagnostics;
    const stage=name=>diagnostics.performanceSnapshot().rows.find(row=>row.operation===name);
    const waitStage=()=>stage("stationary-dispatch"), waits=()=>waitStage()?.counts.completed||0;
    const ordinary=diagnostics.startPerformance();
    const unmeasured=viewForSlices("without detail");
    const reads=clockReads;
    unmeasured.start();
    assert.equal(clockReads,reads,"a disabled post does not read the clock");
    runNext();
    assert.equal(waitStage(),undefined);
    slices.pause(unmeasured.I);

    const detail=diagnostics.startPerformance({rendererStages:true});
    messageDelay=11;
    const delayed=viewForSlices("delayed");
    delayed.start(); runNext();
    assert.equal(waits(),1);
    assert.equal(waitStage().runP95,11,"wait ends at handler entry, before scope work");
    delayed.cam[0]++;
    runNext();
    assert.equal(waits(),1,"a changed camera invalidates the pending measurement");

    const cancelled=viewForSlices("cancelled dispatch"), replacement=viewForSlices("new dispatch");
    cancelled.start();
    const stale=staleMessage;
    slices.pause(cancelled.I); replacement.start();
    task(stale,time,"message"); runNext();
    assert.equal(waits(),1,"a stale channel cannot claim the successor's measurement");
    runNext();
    assert.equal(waits(),2);
    slices.pause(replacement.I);
    detail.stop(); ordinary.stop();
    messageDelay=.25;
    assert.equal(tasks.size,0);
    assert.equal(channels,0);
  }
  {
    // Pour coverage paints on the view's own canvas. Keep the real overlay transfers: each row has its own value.
    const made = [];
    const canvasForRows = (w,h) => {
      let rows = new Uint8Array(h);
      const canvas = {
        isConnected:true,
        ownerDocument:{createElement(){const scratch=canvasForRows(300,150);made.push(scratch);return scratch;}},
        get width(){return w;},set width(n){w=n;rows.fill(0);},
        get height(){return h;},set height(n){h=n;rows=new Uint8Array(h);},
        get rows(){return rows;},
        getContext(){return ctx;}
      };
      const ctx = {canvas,save(){},restore(){},setTransform(){},beginPath(){},rect(){},clip(){},
        drawImage(source,...args){
          const [sy,height,dy] = args.length===2 ? [0,source.height,0] : [args[1],args[3],args[5]];
          rows.set(source.rows.subarray(sy,sy+height),dy);
        }};
      return canvas;
    };
    const ctx = vm.createContext({...fixture,
      WafflePower:{visible:()=>!hidden},
      WaffleCanvas:{resizeBacking(c,w,h){if(c.width!==w)c.width=w;if(c.height!==h)c.height=h;}},
      pourCoverage(I){I.onCoverage?.();}
    });
    delete ctx.copyCanvas;
    vm.runInContext(gpuCode.replace("  return Object.freeze("+sceneExport,
      "  ({scope, pourCoverage} = globalThis); memory = queueDriverMemoryProbe = () => true;\n" +
      "  return Object.freeze({render, damage, stats, views, settleSlices, restorePixels,"),ctx);
    const api = ctx.WaffleCanvasGPU, canvas = canvasForRows(200,240), camera = [0,0,1,false,200,240,1];
    const overlay = Uint8Array.from(canvas.rows,(_,i)=>i%19 ? 0 : 207);
    let done = 0, repaints = 0;
    const st = {canvas:{width:240,height:300},shown:true,scene:{rev:1,layers:new Map()},parked:new Map(),
      gl:{deleteTexture(){}},commandEpoch:0,exact:{},stats:{acc:{board:0},settleWorkMs:0,pourBytes:0}};
    const I = {name:"coverage",canvas,ctx:canvas.getContext(),cache:{doc:board},cam:()=>camera,
      withCamera(x,y,s,fn){fn();},repaint(){repaints++;}};
    I.sync = () => I.cache;
    api.views.set(I,st);
    const start = () => api.settleSlices(I,st,board,new Map(),{},[],"settleJob",camera,canvas,(V,foreground)=>{
      assert.ok(foreground);
      assert.deepEqual(foreground.rows,overlay,"the coverage step hands back the full live overlay");
      api.restorePixels(I.ctx,foreground);
      done++;
    });
    const identical = () => assert.deepEqual(canvas.rows,overlay,"all live overlay rows are restored");
    const released = c => assert.deepEqual([c.width,c.height],[1,1],"the abandoned backing is discarded");
    canvas.rows.set(overlay);

    I.onCoverage=()=>{canvas.rows.fill(93);api.pause(I);};
    start();drain();
    released(made.at(-1));
    assert.equal(done,0,"cancelled coverage never publishes");
    identical();

    I.onCoverage=()=>canvas.rows.fill(93);
    start();drain();
    released(made.at(-1));
    assert.equal(done,1,"ordinary coverage publishes and releases the overlay snapshot");
    identical();

    // The coverage step may fail after queuing a successor. No newer paint runs inline: the successor owns the
    // only future task.
    let successor;
    const beginRepaints=repaints;
    I.onCoverage=()=>{
      I.ctx.canvas.rows.fill(213);
      I.onCoverage=null;
      start();
      successor=st.settleJob;
      throw Error("old coverage failed after another job was queued");
    };
    start();
    while(!successor)runNext();
    identical();
    assert.equal(st.settleJob,successor,"failure in the old job must not cancel a queued successor");
    assert.equal(tasks.size,1);
    assert.equal(done,1,"the stale job cannot publish");
    assert.equal(repaints,beginRepaints,"an older renderer failure must not schedule another paint");
    drain();
    assert.equal(done,2,"the pending successor owns publication");
    identical();
  }
  console.log("The settle job's coverage step restores the live overlay and releases its copy on cancel, failure and publication");
  // Drive the LOD publisher through the editor's draw/settle route. The prior
  // generic redraw scheduled a stationary frame during a retained camera move.
  const appFile = name => path.join(__dirname,"../../app",name);
  const editor = fs.readFileSync(appFile("shell/workbench/editor.js"),"utf8");
  const from = editor.indexOf("  function draw(){activeDirty=true;"), to = editor.indexOf("  // perf1:",from);
  assert.ok(from >= 0 && to > from);
  const hostForLOD = vm.runInContext(`({view,panes,activePane,schedule})=>{
    let activeDirty=false,pointerOnly=false;
    const viewportVisible=true, visibleBoardForPaint=p=>p.covered?null:activePane.doc;
    ${editor.slice(from,to)}
    return {redraw,redrawPourLOD:typeof redrawPourLOD==="function"?redrawPourLOD:undefined};
  }`,sliceVM);
  // The posted job may observe the new camera before the editor's paint callback.
  const sourceRange = (start, end) => {
    const a = editor.indexOf(start), b = editor.indexOf(end, a);
    assert.ok(a >= 0 && b > a);
    return editor.slice(a, b);
  };
  const hostForInterrupt = vm.runInContext(`({pane, clock, inactive})=>{
    const panes=[pane], activePane=inactive?{}:pane, viewportVisible=true, homeFit=false, in3D=()=>false;
    let frame=0, activeDirty=false, pointerOnly=false;
    function schedule(){if(!frame)frame=clock(()=>{frame=0;activeDirty=false;});}
    ${sourceRange("  function paneRepaint(", "  view.onRepaint")}
    ${sourceRange("  function draw(){activeDirty=true;", "  function redraw(")}
    ${sourceRange("  function cameraFrame(", "  // Preserve first-contact")}
    return {cameraFrame, cameraEnd:typeof cameraEnd==="function"?cameraEnd:undefined, repaint:moving=>paneRepaint(pane,moving)};
  }`,sliceVM);
  const canvasStub = sliceVM.WaffleCanvas;
  sliceVM.Waffle = Waffle;
  vm.runInContext(fs.readFileSync(appFile("shell/canvas-host/canvas.js"),"utf8"),sliceVM);
  const createView = sliceVM.WaffleCanvas.create;
  sliceVM.WaffleCanvas = canvasStub;
  for (const kind of ["queued movement", "programmatic camera", "unowned motion", "changed revision"]) {
    const job = viewForSlices(kind), pane = {view:createView(job.I.canvas), version:0};
    const {view} = pane, settle = view.settle;
    let settles = 0, paints = 0;
    view.settle = () => { settles++; settle(); };
    const host = hostForInterrupt({pane,clock:run => task(()=>{ paints++; run(); },time+period,"display")});
    view.onRepaint(host.repaint);
    job.I.repaint = view.internals().repaint;
    job.start(); runNext();
    assert.ok(job.st.settleJob?.V,"the scope step ran before the next input");
    if(kind==="queued movement" || kind==="changed revision")host.cameraFrame(pane,false,false);
    if(kind==="unowned motion")view.moving();
    job.cam[0]++;
    if(kind==="changed revision")job.st.scene.rev++;
    assert.equal(paints,0);
    runNext();
    assert.equal(paints,0,"the stale message ran before the scheduled view paint");
    assert.equal(job.completed,undefined,"the old camera never publishes");
    assert.equal(settles,kind==="changed revision"?2:1,kind+" preserves only an already queued camera gesture");
    drain();
    assert.equal(paints,1,kind+" still receives one editor paint");
  }
  console.log("A stale posted settle step preserves queued editor motion and standalone camera recovery");

  for (const kind of ["queued motion", "queued artwork", "displayed motion", "inactive", "covered"]) {
    const job=viewForSlices("finish editor "+kind), paints=[];
    job.I.canvas.getBoundingClientRect=()=>({width:200,height:80});
    const view=createView(job.I.canvas), pane={view,version:0};
    const current = sliceVM.WaffleCanvasGPU;
    sliceVM.WaffleCanvasGPU = {
      render:(_I,_doc,_defs,_opts,gesture)=>{paints.push(gesture);return true;},
      finishMove:slices.finishMove
    };
    const internals=view.internals();
    slices.views.set(internals,job.st);
    const host=hostForInterrupt({pane,inactive:kind==="inactive",clock:run=>task(()=>{
      run();
      view.render({...board,items:[]},new Map(),{reuseBase:true});
    },time+period,"display")});
    view.onRepaint(host.repaint);
    try {
      if(kind==="queued motion" || kind==="inactive" || kind==="covered")host.cameraFrame(pane,false,false);
      if(kind==="queued artwork")host.repaint(false);
      if(kind==="displayed motion")slices.settleAfterMove(internals,job.st,board,new Map(),{},[],false,true);
      if(kind==="covered")pane.covered=true;
      host.cameraEnd?.(pane);
      host.cameraEnd?.(pane);
      assert.equal(tasks.size,1,"the physical end still uses exactly one pending frame");
      assert.equal(tasks.values().next().value.kind,"display","completion does not leave a timer behind");
      drain();
      assert.deepEqual(paints,[kind==="queued motion"||kind==="inactive"?"wheel-end":kind==="covered"?true:false],
        "only a real queued gesture is upgraded; an already displayed gesture needs a settling repaint");
    } finally {
      slices.views.delete(internals);
      slices.views.delete(job.I);
      sliceVM.WaffleCanvasGPU=current;
    }
  }
  for (const kind of ["signal", "ordinary", "covered", "paused", "hidden"]) {
    const {I,st,cam}=viewForSlices("motion finish "+kind), start=time, defs=new Map();
    slices.settleAfterMove(I,st,board,defs,{},[],false,true);
    assert.equal(tasks.size,1);
    if (kind==="covered") I.canvas.inert=true;
    if (kind==="paused") I.canvas.isConnected=false;
    if (kind==="hidden") hidden=true;
    if (kind!=="ordinary") slices.finishMove?.(I);
    if (kind==="signal") {
      assert.equal(I.repaints,1,"explicit end requests the existing settling paint without the 140 ms retry");
      assert.equal(time,start);
      assert.equal(tasks.size,0,"completion replaces rather than duplicates the outstanding retry");
      assert.equal(st.settling,true);
      slices.settleAfterMove(I,st,board,defs,{},[],true,false);
      assert.ok(st.settleJob,"the next paint prepares the final camera");
      slices.finishMove?.(I); // A delayed duplicate arrives while the job is pending.
      runNext();
      assert.ok(st.settleJob?.V);
      const repaintsBefore=I.repaints;
      cam[0]++;
      runNext(); drain();
      assert.equal(st.settleJob,null,"interruption abandons the job");
      assert.equal(I.repaints,repaintsBefore+1,"and asks for the frame of the new camera");
    } else {
      assert.equal(I.repaints,undefined,kind+" waits for normal idle behavior");
      hidden=false;
      runNext();
      assert.ok(Math.abs(time-start-140)<1e-9);
      assert.equal(I.repaints,1);
    }
    slices.finishMove?.(I);
    assert.equal(tasks.size,0,"a late completion creates no callback");
    slices.views.delete(I);
  }

  sliceVM.TextDecoder = TextDecoder;
  sliceVM.atob = atob;
  sliceVM.btoa = btoa;
  sliceVM.WaffleIdle.idle = run => task(() => run({timeRemaining:()=>6}), time + .25);
  vm.runInContext(fs.readFileSync(appFile("shared/encoding-crypto/base64.js"),"utf8"),sliceVM);
  vm.runInContext(fs.readFileSync(appFile("packages/pcb-pours/pcb-pours.js"),"utf8"),sliceVM);
  const pours = sliceVM.WafflePCBPours;
  // A ring of its own per case: the pour engine builds a level at once for runs another region already has it for.
  const ringOf = r => Array.from({length:1800},(_,n)=>[r*Math.cos(n*Math.PI/900),r*Math.sin(n*Math.PI/900)]);
  let radius = 20;
  for (const kind of ["gesture","stationary","2D","split","covered","different board"]) {
    const {I,st} = viewForSlices("display LOD "+kind);
    st.exact = {doc:board, rev:1};
    const defer = kind === "gesture", active = {doc:kind==="different board"?other:board, covered:kind==="covered"};
    const view = {internals:()=>I,settle(){}};
    let redraws = 0;
    const panes = kind==="split" ? [active,{}] : [active];
    const host = sliceVM.WaffleNavHost = hostForLOD({view,panes,activePane:active,schedule(){redraws++;}});
    if (kind==="2D") slices.views.delete(I);
    else if (kind!=="stationary") slices.settleAfterMove(I,st,board,new Map(),{},[],false,true);
    const region = pours.region([ringOf(radius++)],"Top","GND");
    const stamp = pours.lod.version;
    assert.equal(pours.lodRingsAt(region,4),null);
    runNext();
    assert.equal(pours.lod.version,stamp+1,"the idle publisher still exposes the new contours");
    assert.ok(pours.lodRingsAt(region,4));
    assert.equal(redraws,Number(!defer),kind+" chooses the appropriate host redraw");
    assert.equal(tasks.size,kind==="stationary"||kind==="2D"?0:1,kind+" creates no extra work");
    if (defer) {
      host.redraw(); // authored edits and display mode changes still use their existing method
      assert.equal(redraws,1,"ordinary redraw is independent of display LOD");
      assert.equal(I.repaints,undefined);
      runNext();
      assert.equal(I.repaints,1,"the existing settle timer owns the foreground repaint");
    } else drain();
    assert.equal(tasks.size,0,kind+" leaves no recurring work");
  }
  assert.match(editor, /redraw,redrawPourLOD,/, "NavHost exposes the narrow redraw endpoint");
  assert.equal(failure.I.repaints,1,"a failed foreground slice asks for one full repaint and stops");
  assert.equal(tasks.size,0);
  console.log("Display LOD coalesces with an existing foreground GPU settle only");

  const widePane = viewForSlices("wide policy"), exactPane = viewForSlices("exact policy");
  const {I, st, cam} = widePane, defs = new Map(), opts = {selected:"selected",reuseBase:true}, list = [];
  const schedule = () => slices.scheduleWide(I, st, board, defs, opts, list);
  const setEfficiency = value => { efficient = value; onPower({visible:true,efficient}); };
  st.exact = {doc:board, rev:1, cx:0, cy:0, scale:1, flipped:false, width:200, height:80, dpr:1,pourList:list};
  st.overlayWorld = {ink:"exact"};
  st.overlayKey = "visible exact";
  const start = time;
  schedule();
  assert.equal(tasks.values().next().value.at, start + 250, "AC keeps the idle delay");
  drain();
  const ready = st.wide;
  assert.equal(st.stats.wideBuilds, 1);
  assert.equal(st.stats.wideWorkMs, .75);
  assert.ok(slices.wideFits(st, st.exact, board, 1, list));
  assert.equal(slices.covers(st.exact, 0, 0, .6, false, 200, 80), false);
  assert.equal(slices.covers(ready, 0, 0, .6, false, 200, 80), true,
    "a completed wide copy can still support the first retreat");

  assert.deepEqual([ready.overlay.ink,ready.overlay.width,ready.overlay.height], ["selected",200,80]);
  assert.notEqual(ready.overlay, scratch[0], "the wide world overlay is a separate copy");
  const [scratchBefore, backingsBefore] = [scratch.length, backingSizes];
  cam[2] = .6;
  for (let pass = 0; pass < 2; pass++) {
    assert.equal(slices.render(I,board,defs,opts,true,{pours:list}),true);
    assert.deepEqual(Array.from(drawn.at(-1)),[0,0,.6],"both retreats draw the live camera from retained geometry");
    assert.equal(shownOverlays.at(-1),ready.overlay,"both retreats display the published world overlay");
  }
  cam[2] = 1;
  schedule();
  assert.equal(tasks.size, 0, "an exact repaint at the same pose schedules no wide work or timer");
  assert.deepEqual([scratch.length,backingSizes],[scratchBefore,backingsBefore],"retreat and same-pose reuse do not acquire scratch");
  assert.deepEqual([scratch.length,fullBackings],[1,1],"first prepaint acquires one scratch backing");
  assert.equal(st.wideCanvas,scratch[0],"the view retains one reusable canvas shell");
  assert.equal(scratch[0].width,0,"publishing shrinks the private backing");
  st.overlayKey = "changed selection";
  // A policy change does not redraw the current camera or discard a finished wide copy.
  schedule();
  assert.ok(st.wideJob);
  setEfficiency(true);
  assert.equal(tasks.size, 0, "visible Efficiency cancels the wide debounce");
  assert.equal(st.wide, ready);
  assert.equal(st.exact.scale, 1);
  const before = backingSizes;
  schedule(); drain();
  assert.equal(backingSizes, before, "Efficiency produces no speculative surface");
  assert.equal(st.stats.wideWorkMs, .75, "Efficiency adds zero speculative work");

  // Recheck policy at timer dispatch even if the notification has not reached the view.
  setEfficiency(false);
  st.overlayKey = "new exact";
  schedule();
  efficient = true; drain();
  assert.equal(backingSizes, before, "a stale prepaint timer cannot start in Efficiency");

  setEfficiency(false); schedule();
  for (let i = 0; !st.widePrep; i++) {
    assert.ok(i < 10, "an AC job is queued");
    runNext();
  }
  const wideWork = st.stats.wideWorkMs;
  const cancelledScratch = st.wideCanvas;
  assert.equal(cancelledScratch,scratch[0],"dirty wide prep reuses the existing canvas");
  exactPane.start();
  setEfficiency(true); drain();
  assert.equal(st.widePrep, null);
  assert.equal(st.wideCanvas,cancelledScratch,"cancellation leaves the view's single scratch available");
  assert.equal(cancelledScratch.width,200,"cancelling wide work does not resize its canvas on input");
  assert.equal(st.wide, ready);
  assert.equal(ready.overlay.ink,"selected");
  assert.equal(st.stats.wideWorkMs, wideWork);
  assert.equal(exactPane.st.stats.settleWorkMs, 1.5, "real exact-camera work completes in Efficiency");

  // A pane can disconnect before the next renderer entry can release the view.
  setEfficiency(false); schedule();
  const allocated = backingSizes;
  I.canvas.isConnected = false;
  drain();
  assert.equal(backingSizes, allocated, "a detached pane cannot start its delayed prepaint");
  I.canvas.isConnected = true; schedule();
  for (let i = 0; !st.widePrep; i++) {
    assert.ok(i < 10);
    runNext();
  }
  const detachedWork = st.stats.wideWorkMs;
  I.canvas.isConnected = false; drain();
  assert.equal(st.stats.wideWorkMs, detachedWork, "a detached pane cannot do more wide work");
  assert.equal(st.stats.wideBuilds, 1, "neither cancelled job published");
  I.canvas.isConnected = true;
  schedule(); drain();
  assert.equal(st.stats.wideBuilds,2,"a later dirty build publishes");
  assert.notEqual(st.wide,ready);
  assert.equal(st.wide.overlay,ready.overlay,"rebuilding still reuses the independent overlay");
  for (let i = 0; i < 2; i++) {
    st.overlayKey = "finished edit " + i;
    schedule(); drain();
    assert.equal(st.wide.forOverlay,st.overlayKey);
    assert.equal(st.wide.overlay,ready.overlay,"each rebuild uses the separate retained overlay");
  }
  assert.equal(st.stats.wideBuilds,4,"three successive dirty builds publish");
  assert.equal(scratch[0].width,200,"after first open, keep the backing across rebuilds");
  assert.deepEqual([scratch.length,fullBackings],[1,2],
    "two abandoned starts and three successful rebuilds share one regrowth");
  assert.equal(tasks.size,0);

  // GPU pressure can remove the wide artifact without tearing down the Canvas scratch.
  slices.freeWide(st);
  schedule(); drain();
  assert.equal(st.wideCanvas.width,200,"GPU eviction does not restart the first-publication policy");
  assert.deepEqual([scratch.length,fullBackings],[1,2]);

  // The normal teardown creates a new scratch lifetime on the next opening.
  const teardown = () => { slices.freeWide(st); slices.releaseCanvas(st,"wideCanvas"); };
  teardown();
  schedule(); drain();
  assert.deepEqual([scratch.length,scratch[0].width,st.wideCanvas.width],[2,1,0],
    "a new canvas after teardown releases its own initial backing");

  // An overlay callback can reenter before the first publisher reaches cleanup.
  teardown();
  st.overlayKey = "reentrant";
  const restart = () => slices.wideLayers(I,st,board,defs,opts,list,0,0,.5);
  let replacement;
  I.onOverlay = () => { I.onOverlay = null; restart(); replacement = st.widePrep; };
  schedule();
  for (let i = 0; !replacement; i++) {
    assert.ok(i < 20,"the wide overlay published");
    runNext();
  }
  // The replacement only needs its scope, so it can finish within the same refresh.
  assert.equal(st.wideCanvas.width,200,"old cleanup must not shrink a replacement's active backing");
  drain();
  assert.equal(st.wideCanvas.width,200,"a first publish with an active replacement retains the shared backing");

  const prior = st.wide;
  st.overlayKey = "stale";
  I.onScope = () => { I.onScope = null; st.exact = {...st.exact}; };
  schedule(); drain();
  assert.equal(st.wide,prior,"a stale publication leaves the previous artifact");
  assert.equal(st.wideCanvas.width,200,"a stale rebuild keeps the reusable backing");

  st.overlayKey = "overlay error";
  const ctx = I.ctx, overlay = st.overlayWorld;
  I.onOverlay = () => { I.onOverlay = null; throw new Error("overlay failed"); };
  schedule();
  assert.throws(drain,/overlay failed/);
  assert.equal(I.ctx,ctx);
  assert.equal(st.overlayWorld,overlay);
  assert.equal(st.wideCanvas.width,200,"an overlay error keeps the reusable backing");
  assert.equal(tasks.size,0);
  console.log("Wide scratch shrinks once after first publication, then reuses one regrowth across cancellations and rebuilds");
}

function renderStageAttribution() {
  // Keep the production render decision and recorder. Give each leaf a distinctive
  // deterministic cost so mixing two stages or reading the previous full draw fails.
  let clockReads = 0, elapsed = 0, driverReads = 0, failedStrip = false, sameScaleCopy = false;
  const work = (ms, result = true) => () => { elapsed += ms; return result; };
  const viewport = {viewport:[-5,-5,5,5], o2:{}};
  const leaf = {
    place: work(0), update: work(0), memory: work(3), covers: () => !failedStrip || sameScaleCopy,
    scrollOverlay: () => { elapsed += 3; return !failedStrip; },
    draw: work(5), moveOverlay: work(17), afterMove: work(23),
    scope(I) { elapsed += 7; return I.stageViewport || viewport; },
    // Keep the real coverage and upload routines. Charge geometry discovery and
    // backing allocation separately from the layer paint and synchronous submission.
    smallHoleEdges: work(3), texture: work(1, {}), coveragePixels: work(2, [0,0,200,80]),
    overlay: work(19), scheduleWide: work(0)
  };
  const stubbed = () => Object.keys(leaf).reduce((code, name) => {
    const declaration = new RegExp("(function " + name + "\\([^\\n]*\\) \\{)");
    assert.match(code, declaration, "the production render leaf exists");
    return code.replace(declaration, "$1 return G.stageLeaves." + name + "(...arguments);");
  }, gpuCode).replace(sceneExport, "{render, damage, stats, views, pourCoverage, scene, L,");
  const diagnostics = ["performance-diagnostics.js", "diagnostics.js"].map(file =>
    fs.readFileSync(path.join(__dirname, "../../app/shell/problems-diagnostics", file), "utf8")).join("\n");
  function rendererContext(userAgent) {
    const context = vm.createContext({
      WafflePCBAppearance, WaffleResolvedLand, WaffleCanvasGPUPref:{decision:() => ({use:true})}, stageLeaves:leaf,
      navigator:{userAgent}, WafflePCBPours:{},
      performance:{now() { clockReads++; return elapsed; }}, clearTimeout:cancel => cancel()
    });
    vm.runInContext(diagnostics, context);
    vm.runInContext(stubbed(), context);
    return context;
  }
  const webKit = rendererContext("AppleWebKit"), chromium = rendererContext("AppleWebKit Chrome/144");
  const list = ["Top","Bottom"].map(layer => ({layer,bounds:[-2,-2,2,2]}));
  const doc = {...board,pcbDrawing:{pours:list}}, cache = {doc,rev:1,pourSig:"fixture"};
  const defs = new Map(), frame = {pours:list};
  function capture(kind, mode, {rejectStrip = false, cacheHit = false, direct = false, wires = true, speculative = false} = {}) {
    const {WaffleDiagnostics:D, WaffleCanvasGPU:renderer} = direct ? chromium : webKit;
    const opts = {reuseBase:true, showUnrouted:wires};
    const readback = {};
    sameScaleCopy = kind === "copy";
    failedStrip = rejectStrip || sameScaleCopy;
    const scale = kind === "zoom" ? .8 : 1, prior = {scope: 1000};
    const I = {
      canvas:{width:200,height:80,isConnected:true,getContext:()=>I.ctx}, cache,
      cam:() => [1,0,scale,false,200,80,1], sync:() => cache,
      ctx:{save:work(0),setTransform:work(0),clearRect:work(0),restore:work(0),drawImage:work(0),getImageData:work(5, readback)},
      boardTransform:work(0), paintTop:work(17), airwireConnectivity:work(13, {airwires:[]}),
      drawBoard(g, items, _doc, _defs, _scale, options, regions) {
        if (regions) {
          elapsed += regions[0].layer === "Top" ? 3 : 7;
          st.stats.acc.board += 29;
        }
      }
    };
    const st = {
      strict:true, powerPreference:"low-power", shown:true, overlayWorld:{width:200,height:80}, overlayKey:"fixture",
      canvas:{width:200,height:80}, parked:new Map(), alphaTextures:true,
      exact:{doc,rev:1,cx:0,cy:0,scale:1,flipped:false,width:200,height:80,dpr:1,pourList:list},
      gl:{
        ALPHA:1, RGBA:2, bindTexture:work(0), pixelStorei:work(0),
        texSubImage2D(...args) {
          elapsed += 6;
          assert.equal(args.at(-1), direct ? I.canvas : readback, "the original texture source is submitted");
        },
        isContextLost:() => false,
        getExtension() { driverReads++; return null; },
        getParameter() { driverReads++; return null; },
        getError() { driverReads++; return 0; }
      },
      stats:{acc:{n:0,gesture:0,update:0,gl:0,overlay:0,board:0}, last:prior,pourBytes:0,coverageUpload:0}
    };
    renderer.views.set(I, st);
    const cancelled = [];
    if (speculative) {
      st.wide = {...st.exact, scale:.5, forOverlay:"fixture"};
      st.wideJob = () => cancelled.push("timer");
      st.widePrep = {cancel:() => cancelled.push("prep")};
    }
    const completeWide = st.wide;
    if (cacheHit) assert.equal(renderer.render(I, doc, defs, opts, false, frame), true);
    const lease = mode && D.startPerformance({rendererStages:mode === "detailed"});
    const readsBefore = clockReads, driverBefore = driverReads;
    if (kind === "slice") {
      st.settleJob = {};
      assert.equal(renderer.pourCoverage(I, st, doc, defs, opts, I.cam(), viewport, list, cache).size, 2);
    } else assert.equal(renderer.render(I, doc, defs, opts, kind !== "full", frame), true);
    if (speculative) {
      assert.deepEqual(cancelled, ["timer","prep"], kind + " cancels unfinished wide work before another refresh");
      assert.equal(st.wide, completeWide, "camera motion preserves the completed wide artwork");
    }
    const afterRender = clockReads;
    assert.equal(driverReads, driverBefore);
    assert.equal(st.stats.acc.gesture, kind === "full" || kind === "slice" || rejectStrip ? 0 : 1);
    if (st.stats.acc.gesture) assert.equal(st.stats.last, prior, "legacy last remains the last full draw");
    renderer.views.delete(I);
    lease?.stop();
    const snap = D.performanceSnapshot();
    assert.deepEqual(JSON.parse(JSON.stringify(D.performanceSnapshot({shareable:true}).rows)), [],
      "the exact stage rows never enter the public report");
    assert.equal(clockReads, afterRender, "reading stage snapshots never reads the clock");
    assert.ok(snap.rows.every(row => row.counts.started === 1 && row.counts.completed === 1),
      "each measured stage has one sample for the frame, not one per layer");
    return {reads:afterRender-readsBefore, driverReads:driverReads-driverBefore, legacy:JSON.stringify(st.stats),
      stages:Object.fromEntries(Array.from(snap.rows, row => [row.operation,row.runP95]))};
  }
  const full = {"full-scope":7,"full-coverage":44,
    "full-coverage-paint":10,"full-coverage-upload":22,"full-coverage-readback":10,
    "full-airwires":13,"full-draw":5,"full-overlay":19};
  for (const [kind, legacyClocks, detailedClocks, stages] of [
    ["pan", 3, 5, {"retained-pan-overlay":3,"retained-pan-draw":5}],
    ["zoom", 3, 6, {"retained-zoom-draw":5,"retained-zoom-overlay":17}],
    ["copy", 4, 7, {"retained-copy-draw":5,"retained-copy-overlay":17}],
    ["full", 6, 19, full],
    ["slice", 0, 0, {}]
  ]) {
    const off = capture(kind, null), ordinary = capture(kind, "ordinary"), detailed = capture(kind, "detailed");
    assert.deepEqual(detailed.stages, stages, kind + " stage timing");
    assert.deepEqual([off.reads, ordinary.reads, detailed.reads], [legacyClocks, legacyClocks, detailedClocks], kind + " clock reads");
    assert.deepEqual([off.driverReads, ordinary.driverReads, detailed.driverReads], [0,0,0], kind + " driver reads");
    assert.deepEqual(ordinary.stages, {});
    assert.equal(detailed.legacy, off.legacy, "the original renderer timings and counters keep their contract");
  }
  const fallback = capture("pan", "detailed", {rejectStrip:true});
  for (const kind of ["pan", "zoom", "copy"]) capture(kind, null, {speculative:true});
  assert.deepEqual(fallback.stages, full, "abandoned strips do not create a retained frame sample");
  const cached = capture("full", "detailed", {cacheHit:true});
  assert.deepEqual(cached.stages, {...full,"full-coverage":0,"full-coverage-paint":0,"full-coverage-upload":0,"full-coverage-readback":0});
  assert.equal(cached.reads, 9, "a cached coverage pass uses no additional timing");
  const direct = capture("full", "detailed", {direct:true});
  // Both paths test whether the layer reaches the viewport. Direct upload skips the two readbacks.
  assert.deepEqual(direct.stages, {...full,"full-coverage":full["full-coverage"]-full["full-coverage-readback"],
    "full-coverage-upload":12,"full-coverage-readback":0});
  assert.equal(direct.reads, 15, "direct texture submission adds no readback clock reads");
  const noWires = capture("full", "detailed", {wires:false});
  assert.deepEqual(noWires.stages, {...full,"full-airwires":0});
  assert.equal(noWires.reads, 18, "a hidden connection layer skips its lookup clock");
  assert.equal(capture("full", "ordinary", {direct:true}).reads, 6);
  console.log("GPU stages separate scope, coverage paint, upload and readback, airwires, draw and overlay");
}
renderStageAttribution();

{
  // Keep the real render decision, overlay order and idle/end lifecycle. The
  // fixture starts with no retained viewport, a selected part and a nonempty wire graph.
  const order = [], timers = new Map(), listeners = new Map(), defs = new Map(), frame = {pours:[]};
  const result = {airwires:[{from:[0,0],to:[3,4],net:"signal"}]};
  const opts = {editorPane:true, layer:"Silk", showUnrouted:true, highlight:"signal", selected:"chosen", netColors:new Map([["signal","#ffaa11"]])};
  let next = 0, lookups = 0, repaints = 0;
  const leaf = {
    // Exercise the full repaint when neither the prior nor wider raster can be used.
    place:() => true, update() {}, memory:() => true, wideNowFits:() => false,
    scope:() => ({top:true, active:"Silk", o2:opts, viewport:[-10,-10,10,10]}),
    pourCoverage:() => null, scheduleWide() {}, queueDriverMemoryProbe() {},
    copyCanvas:() => ({width:200,height:80}),
    draw(I, st, doc, defs, options, cam, c, pours, coverage, wires, moving = wires === undefined) {
      assert.equal(options.netColors,opts.netColors);
      assert.equal(options.highlight,opts.highlight);
      assert.equal(wires,result,"the painter gets the already-resolved graph");
      order.push(moving ? "gpu wires" : "geometry");
    }
  };
  const context = vm.createContext({WafflePCBAppearance, leaf,
    WaffleCanvasGPUPref:{decision:() => ({use:true})},
    setTimeout(run, delay) { timers.set(++next,{run,delay}); return next; },
    clearTimeout(id) { timers.delete(id); }
  });
  let code = gpuCode.replace(sceneExport,"{render, damage, stats, views, listen,");
  for (const name of Object.keys(leaf)) {
    const declaration = new RegExp("(function " + name + "\\([^\\n]*\\) \\{)");
    assert.match(code,declaration);
    code = code.replace(declaration,"$1 return G.leaf." + name + "(...arguments);");
  }
  vm.runInContext(code,context);
  const R = context.WaffleCanvasGPU, doc = {...board}, cache = {doc,rev:1,all:[{id:"chosen",kind:"part"}]}, cam = [0,0,1,false,200,80,1];
  const I = {canvas:{width:200,height:80,isConnected:true,style:{}},cache,cam:() => cam,sync:() => cache,
    ctx:{setTransform() {},clearRect() {}}, boardTransform() {},
    drawBoard() { order.push("world"); }, paintTop() { order.push("tools"); },
    artworkViewport:() => [-10,-10,10,10], airwireConnectivity() { lookups++; return result; },
    drawAirwires(doc,defs,view,highlight,substrate,colors) {
      assert.equal(highlight,opts.highlight); assert.equal(colors,opts.netColors);
      order.push("exact wires");
    },
    repaint() { repaints++; if (!st.lost) render(false); }
  };
  const st = {strict:true, powerPreference:"low-power", shown:true, losses:0,
    canvas:{style:{},addEventListener(name,run) { listeners.set(name,run); }},
    scene:{cache}, gl:{isContextLost:() => st.lost}, stats:{acc:{n:0,gesture:0,board:0,update:0,gl:0,overlay:0}}};
  R.views.set(I,st); R.listen(I,st);
  function render(gesture, options = opts) { assert.equal(R.render(I,doc,defs,options,gesture,frame),true); }
  function moving() {
    cam[2] /= 5; // outside the retained zoom ratio when a previous viewport exists
    const before = lookups; order.length = 0;
    render(true);
    assert.deepEqual(order,["gpu wires","world","tools"],"moving full redraw draws the GPU wires below the world overlay");
    assert.equal(lookups,before+1);
    assert.equal(R.resourceCounters(I).exactCamera,false,"a wire preview is not the exact stationary frame");
    assert.deepEqual([...timers.values()].map(item=>item.delay),[140],"the moving frame gets one settle timer");
  }
  function exact() {
    assert.deepEqual(order,["geometry","world","exact wires","tools"],"exact wire art returns between world and tools");
    assert.equal(R.resourceCounters(I).exactCamera,true);
    assert.equal(timers.size,0);
  }
  moving();
  const [id,timer] = timers.entries().next().value;
  order.length = 0; timers.delete(id); timer.run(); exact();
  assert.equal(repaints,1,"idle repaints once");
  moving(); order.length = 0; render("wheel-end"); exact();
  assert.equal(repaints,1,"a known end paints its current pose without a second repaint");
  moving(); order.length = 0; R.finishMove(I); exact();
  assert.equal(repaints,2,"an explicit stop replaces the pending idle repaint");
  moving(); order.length = 0; render(false,{...opts,noReuse:true}); exact();
  moving(); R.pause(I); assert.equal(timers.size,0,"covering the pane cancels deferred exact work");
  moving(); listeners.get("webglcontextlost")({preventDefault() {}});
  assert.equal(timers.size,0,"context loss cancels deferred exact work");
  assert.equal(st.exact,null,"a lost context cannot retain its preview camera");
  console.log("Moving full GPU frames settle exact wire order once, including cancellation");
}

async function frameCounterBurst() {
  const {measureZoomSettle} = require("../support/browser-zoom-probe.cjs");
  let driverReads = 0, legacyReads = 0;
  const I = {cam: () => [0, 0, 1, false, 200, 80, 1]};
  const st = {canvas:{width:200,height:80}, parked:new Map(), shown:true,
    gl:{getExtension() { driverReads++; return null; }, getParameter() { driverReads++; return ""; }},
    stats:{acc:{n:12,gesture:7,update:0,gl:0,overlay:0,board:0}, pourBytes:0,
      settleWorkMs:0, wideWorkMs:0,
      gridBufferAllocations:0, driverFenceSubmissions:0, driverMemoryChecks:0}};
  gpu.views.set(I, st);
  const canvas = {getBoundingClientRect: () => ({width:200,height:80,left:0,top:0}),
    dispatchEvent() {
      const reset = () => {
        const before = driverReads, avg = gpu.stats(I, true).acc;
        legacyReads += driverReads - before;
        return [avg.frames, avg.gesture];
      };
      assert.deepEqual(reset(), [12, 7]);
      st.stats.acc.n = 2; st.stats.acc.gesture = 1;
      assert.deepEqual(reset(), [2, 1]);
      st.stats.acc.n = 1; st.stats.acc.gesture = 1;
    }};
  const benchView = {internals:()=>I, moving() {}, render() {}};
  const probeContext = vm.createContext({
    WaffleCanvasGPU:gpu, performance:{now:()=>0}, WheelEvent:class {},
    WaffleNavHost:{view:()=>benchView, canvas:()=>canvas, doc:()=>({items:[]}), project:()=>({documents:[]})},
    window:{__rawTimeout:run=>run(), __requireBoardAt() {}, __work:[]}
  });
  const measure = vm.runInContext("(" + measureZoomSettle + ")", probeContext);
  const result = await measure({bursts:[{}], events:1, quietMs:0, renderer:"gpu"});
  const {frames, retainedFrames, driverMemoryChecks} = result.perBurst[0].gpu;
  assert.deepEqual([frames, retainedFrames, frames - retainedFrames, driverMemoryChecks], [3, 2, 1, 0]);
  assert.equal(driverReads, legacyReads, "taking GPU work snapshots never queries the driver");
  console.log("GPU burst counts survive legacy timing resets without driver reads");
}
const done = globalThis.__testDone = frameCounterBurst();
done.catch(error => { console.error(error); process.exitCode = 1; });

{
  // A cold board owner need not decode unrelated copper to report the
  // invalidation. Drive the real resolver with the committed Undo journal.
  require("../support/3d-geometry.cjs");
  require("../../app/kernel/transactions/undo-store.js");
  const A = Waffle, R = WaffleResolvedGeometry, U = WaffleUndoStore, P = WafflePCBPours;
  const project = A.project("Stored copper damage");
  const doc = project.documents.find(d => d.kind === "pcb");
  doc.outline = [[0,0],[100,0],[100,100],[0,100]];
  const trace = {id:"trace",kind:"track",layer:"Top",width:.2,points:[[8,8],[12,8]]};
  doc.items.push(trace);
  const circle = (x,y,r,degrees) => degrees.map(d => [
    x+r*Math.cos(d*Math.PI/180), y-r*Math.sin(d*Math.PI/180)
  ]);
  const linear = P.region([circle(60,60,5,Array.from({length:4096},(_,n)=>n*360/4096))],"Bottom","B");
  // The arc reaches 90° between stored samples. Stored bounds alone cannot
  // cover its exact damage. An undersized linear hint must not clip it either.
  const curved = P.region([[...circle(20,20,5,[15,55,122]),[17,22]]],"Top","T",{arcs:[0,0,2,20,20]});
  linear.bounds = [58,58,62,62];
  assert.ok(curved.bounds[1] > 15);
  doc.pcbDrawing = {annotations:{},pours:[linear,curved]};
  P.storeSignature(doc,new Map(),project);
  const history = [], future = [];
  const oldContour = P.contourEdges, decoded = [];
  const getView = () => R.readEditor(project,doc);
  const boardKey = {kind:"board",documentId:doc.id,instancePath:[]};
  const edit = fn => {
    const mark=U.mark(project);
    U.duringEdit(fn);
    U.checkpoint(history,future,mark,"Edit track");
    U.record(project,{doc,items:[trace]});
  };
  function checkDamage(view,since) {
    const change=view.changes(since);
    assert.equal(change.kind,"incremental");
    assert.deepEqual(change.owners.map(owner=>owner.kind).sort(),["board","item"]);
    assert.deepEqual(change.layers,["Top","Bottom"],"only the edited copper layers are dirty");
    assert.ok(change.bounds.some(box=>box.every((v,i)=>v===[55,55,65,65][i])),
      "linear damage comes from actual ring coordinates");
    assert.ok(change.bounds.some(box=>Math.abs(box[1]-15)<1e-8),"arc damage includes the true minimum between samples");
    assert.deepEqual(decoded,[],"a kept region's extent is not expanded again");
  }
  try {
    U.reset(project);
    U.record(project);
    P.contourEdges=(p,...args)=>{decoded.push(p.net);return oldContour(p,...args);};
    // A live board's copper report is read with its copper (resolved-geometry.js sourceBoard), and a
    // row nobody read before the board changed has none. The first change after a cold read therefore
    // reports the stored copper once, by its extent alone; every later row is known.
    const cold=getView().revision;
    edit(()=>{trace.reviewNote="First edit after a cold read";});
    const warm=getView(), first=warm.changes(cold);
    assert.deepEqual(first.layers,["Top","Bottom"],"a board row whose copper was never read reports the stored copper once");
    assert.ok(first.bounds.some(box=>box.every((v,i)=>v===[55,55,65,65][i])),"from the actual ring coordinates");
    assert.deepEqual(decoded,["T"],"only the stored arc requires contour expansion");
    decoded.length=0;
    const original=warm.revision;
    edit(()=>{trace.reviewNote="Does not enter the copper signature";});
    const untouched=getView(), clean=untouched.revision;
    const change=untouched.changes(original);
    assert.deepEqual(change.layers,["Top"],"the unaffected board profile and copper get no damage");
    assert.deepEqual(decoded,[],"an unchanged copper snapshot never expands its contours");

    edit(()=>{trace.width=.6;});
    const stale=getView(), staleToken=stale.revision;
    checkDamage(stale,clean);
    assert.equal(stale.owner(boardKey).features.filter(f=>f.key.role==="pour").length,0,
      "stale copper disappears from the committed material");

    U.jump(history,future,U.mark(project),-1);
    const restored=getView();
    checkDamage(restored,staleToken);
    assert.equal(restored.owner(boardKey).features.filter(f=>f.key.role==="pour").length,2,
      "Undo restores both stored pours");
    decoded.length=0;
    const restoredToken=restored.revision;
    U.jump(history,future,U.mark(project),1);
    const redo=getView();
    checkDamage(redo,restoredToken);
    assert.equal(redo.owner(boardKey).features.filter(f=>f.key.role==="pour").length,0);
  } finally {
    P.contourEdges=oldContour;
    U.reset();
  }
}
console.log("Retained board damage skips equal copper and exactly removes or restores archived linear and curved rings");
