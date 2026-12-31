"use strict";
const assert = require("node:assert/strict");
for (const name of ["model", "pcb-appearance", "spatial", "canvas"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));

// A whole-board query needs no grid. Its first subsequent detail query gets the exact current geometry.
const doc = {id:"board",kind:"pcb",items:[
  {id:"near",kind:"track",points:[[0,0],[1,1]],width:.2},
  {id:"far",kind:"track",points:[[5,6],[7,8]],width:.2},
]};
const defs = new Map(), view = WaffleCanvas.create({getContext:() => ({})});
const oldTimer = globalThis.setTimeout;
let timers = 0;
try {
  globalThis.setTimeout = () => { timers++; };
  assert.deepEqual(view.query(doc, defs, [-10,-10,10,10]), doc.items);
  assert.deepEqual(view.query(doc, defs, [-10,-10,10,10], item => item === doc.items[0]), [doc.items[0]]);
  assert.equal(timers, 0, "a whole-board bounding-box query schedules no hidden work");
} finally { globalThis.setTimeout = oldTimer; }
assert.equal(view.internals().cache.index, null);
doc.items[1].points = [[2,2],[3,3]];
view.invalidate(doc, [doc.items[1]]);
assert.deepEqual(view.query(doc, defs, [1.9,1.9,3.1,3.1]), [doc.items[1]]);
const index = view.internals().cache.index;
assert.ok(index);
assert.deepEqual(view.query(doc, defs, [6,6,7,7]), []);
assert.equal(view.internals().cache.index, index);

// A dense partial view switches to the ordered bounds without changing hit or paint order.
{
  const items = Array.from({length:1600}, (_, id) => {
    const cell = id * 619 % 1600, x = (cell % 40 - 20) * 2, y = ((cell / 40 | 0) - 20) * 2;
    return {id:"dense-" + id,kind:"track",points:[[x,y],[x+.5,y]],width:.2};
  });
  const moved = items[1], long = {id:"long",kind:"track",points:[[-262,3],[290,3]],width:.2};
  const missing = {id:"missing",kind:"imageMarkup"};
  const board = {id:"dense",kind:"pcb",items:[...items,missing,long]};
  const pane = WaffleCanvas.create({getContext:() => ({})});
  const viewport = [-33,-36,31,34], point = [0,0,0,0], strip = [-32,0,30,.9], empty = [200,200,250,250];
  const oracle = box => board.items.filter(item => {
    const bounds = pane.internals().cache.boxes.get(item);
    return bounds && WaffleSpatial.overlaps(bounds, box);
  });
  assert.deepEqual(pane.query(board, defs, viewport), oracle(viewport));
  const c = pane.internals().cache, index = c.index;
  assert.ok(index);
  assert.equal(c.boxes.has(missing), false);
  let scans = 0;
  c.all = new Proxy(c.all, {get(target, key) {
    if (key === Symbol.iterator) scans++;
    return target[key];
  }});
  for (const area of [point,strip,empty]) assert.deepEqual(pane.query(board, defs, area), oracle(area));
  assert.equal(scans, 0, "point, strip and disjoint queries keep using the grid");
  for (const area of [viewport,[-34,-37,34,36],[-32,-35,30,32]]) {
    assert.deepEqual(pane.query(board, defs, area), oracle(area));
  }
  assert.equal(scans, 0, "dense camera changes reuse the validated entry order");
  const original = c.all.slice(), staleOrder = original.slice();
  const other = {id:"unindexed"};
  staleOrder[staleOrder.length - 1] = other;
  const repeated = original.slice();
  repeated[repeated.length - 1] = repeated[repeated.length - 2];
  const reversed = original.slice().reverse();
  for (const stale of [staleOrder,repeated,reversed]) {
    assert.deepEqual(index.query(viewport,stale), oracle(viewport), "a stale hint cannot override the index order");
  }
  const mutableOrder = original.slice();
  assert.deepEqual(index.query(viewport,mutableOrder), oracle(viewport));
  mutableOrder.reverse();
  assert.deepEqual(index.query(viewport,mutableOrder), oracle(viewport), "mutating the borrowed hint does not mutate the cached order");
  const reordered = WaffleSpatial.create(board.items, item => c.boxes.get(item));
  assert.deepEqual(reordered.query(viewport,original), oracle(viewport));
  reordered.reorder(reversed);
  const reverseHits = oracle(viewport).reverse();
  assert.deepEqual(reordered.query(viewport,original), reverseHits, "the old list cannot override new ranks");
  assert.deepEqual(reordered.query(viewport,reversed), reverseHits, "the new list follows the new ranks");
  const duplicateIndex = WaffleSpatial.create(board.items, item => c.boxes.get(item));
  assert.deepEqual(duplicateIndex.query(viewport,original), oracle(viewport));
  const example = oracle(viewport)[0];
  duplicateIndex.insert(example,-1);
  assert.deepEqual(duplicateIndex.query(viewport,c.all), [example,...oracle(viewport)], "a duplicate insertion keeps both results");
  duplicateIndex.remove(example);
  assert.deepEqual(duplicateIndex.query(viewport,c.all), oracle(viewport), "removing the last insertion leaves the earlier result");
  const withoutOrphan = original.filter(item => item !== example);
  assert.deepEqual(duplicateIndex.query(viewport,withoutOrphan), oracle(viewport), "the ordered list cannot lose the orphaned entry");
  assert.equal(scans, 0, "duplicate grid entries exclude an otherwise eligible ordered scan");
  const nonStrict = WaffleSpatial.create(board.items, item => c.boxes.get(item));
  assert.deepEqual(nonStrict.query(viewport,original), oracle(viewport));
  for (const rank of [board.items.indexOf(oracle(viewport)[1]),undefined]) {
    nonStrict.remove(example); nonStrict.insert(example,rank);
    assert.deepEqual(nonStrict.query(viewport,original), nonStrict.query(viewport), "repeated or absent ranks use canonical grid order");
  }
  index.reorder(board.items);
  assert.deepEqual(pane.query(board, defs, viewport), oracle(viewport));
  assert.equal(scans,0,"matching ranks keep the validated order");
  const beforeMove = moved.points;
  moved.points = [[800,7],[810,7]];
  pane.invalidate(board, [moved]);
  assert.deepEqual(pane.query(board, defs, viewport), oracle(viewport));
  assert.equal(pane.internals().cache.index, index, "an in-place edit keeps the index");
  assert.equal(pane.query(board, defs, viewport).includes(moved), false);
  assert.deepEqual(pane.query(board, defs, [805,7,805,7]), [moved]);
  moved.points = beforeMove;
  pane.invalidate(board, [moved]);
  assert.deepEqual(pane.query(board, defs, viewport), oracle(viewport));
  assert.ok(pane.query(board, defs, viewport).includes(moved), "restoring geometry invalidates the cached bounds and order");
  assert.equal(scans,0,"valid geometry moves and restores reuse the same ranked entries");
  board.items = [long,...board.items.slice(0,-1).reverse().filter(item => item !== items[22])];
  assert.deepEqual(pane.query(board, defs, viewport), oracle(viewport));
  assert.equal(pane.query(board, defs, viewport)[0], long, "the new order starts with the multilevel object");
  assert.equal(pane.query(board, defs, viewport).includes(items[22]), false);
  const keep = item => item !== long && !item.id.endsWith("5");
  for (const box of [viewport, point, strip]) {
    assert.deepEqual(pane.query(board, defs, box, keep), oracle(box).filter(keep));
  }
}

// Generic indexes preserve repeated inserts and encounter order for equal ranks.
{
  const a = {id:"a",box:[-1,-1,1,1]}, b = {id:"b",box:[-1,-1,1,1]}, c = {id:"c",box:[-1,-1,1,1]};
  const index = WaffleSpatial.create([], item => item.box);
  index.insert(a, 4); index.insert(b, 4); index.insert(a, 2); index.insert(c, 4);
  const bounds = [-.5,-.5,.5,.5];
  assert.deepEqual(index.query(bounds), [a,a,b,c]);
  assert.deepEqual(index.query(bounds, undefined, item => item !== c), [a,a,b]);
  assert.equal(index.remove(a), 2);
  assert.deepEqual(index.query(bounds), [a,b,c]);
  index.reorder([c,b]);
  assert.deepEqual(index.query(bounds), [c,b,a]);
}

// A foreground viewport can draw and pick the whole project while its grid is prepared.
const work = new Map();
let workId = 0;
const previousIdle = globalThis.WaffleIdle;
const setIdle = v => { globalThis.WaffleIdle = v; globalThis.WaffleKernelHost?.provide?.("idle", v); };
setIdle({idle(fn) {work.set(++workId,fn);return workId;},cancel(id) {work.delete(id);}});
try {
  const artwork = [];
  const context = new Proxy({}, {get:(target,key)=>target[key] ?? ((...args)=>artwork.push([key,...args]))});
  const canvas = {isConnected:true,getContext:()=>context,getBoundingClientRect:()=>({width:800,height:600})};
  const board = offset => ({kind:"pcb",grid:.25,origin:[0,0],items:Array.from({length:1200},(_,id)=>({
    id,kind:"track",layer:"Top",width:.2,points:[[id+offset,0],[id+offset+.5,0]]
  }))});
  const a = board(0), b = board(2000), viewport = WaffleCanvas.create(canvas);
  const unprepared = a.items.at(-1);
  const unbounded = {id:"unbounded",kind:"track",layer:"Top",width:Infinity,points:[[0,0],[1,1]]};
  const partial = {id:"partial",kind:"track",layer:"Top",width:.2,points:[[Infinity,0],[400,3],[401,3]]};
  a.items.push(unbounded,partial);
  viewport.onRepaint(()=>{});
  viewport.fit(a,defs);viewport.render(a,defs,{grid:false,origin:false});
  const I = viewport.internals(), first = I.cache;
  const runSlice = (ms = 0) => {
    const [id,run] = work.entries().next().value;work.delete(id);
    run({timeRemaining:()=>ms});
  };
  const area = [0,0,1,0], point = [.3,0];
  assert.equal(viewport.hit(a,defs,point),a.items[0]);
  assert.equal(first.index,null);
  runSlice();
  assert.ok(first.preparation.next > 0 && first.preparation.next < a.items.length);
  assert.ok(!first.boxes.has(unbounded),"non-finite item bounds are excluded from the searchable scene");
  assert.deepEqual(viewport.query(a,defs,[399,2,402,4]),[partial],"the finite bounds of a partially invalid row remain searchable");
  const outside = [1300,-1,1301,1], get = first.boxes.get;
  let outsideReads = 0;
  first.boxes.get = function(item) { outsideReads++; return get.call(this,item); };
  try { assert.deepEqual(viewport.query(a,defs,outside),[]); }
  finally { first.boxes.get = get; }
  assert.equal(outsideReads,0,"an exterior pan strip needs no per-item bounds while the grid is pending");
  unprepared.points = [[1300,0],[1301,0]];
  viewport.invalidate(a,[unprepared]);
  assert.deepEqual(viewport.query(a,defs,outside),[unprepared],"a changed unprepared row can expand the scene into the old exterior");
  const edge = first.boxes.get(unprepared)[2];
  assert.deepEqual(viewport.query(a,defs,[edge,-1,edge,1]),[unprepared],"a query touching the scene edge still tests exact items");
  a.items[0].points = [[-10,0],[-9.5,0]];
  viewport.invalidate(a,[a.items[0]]);
  const before = viewport.query(a,defs,area);
  const keep = item => item !== a.items[1];
  assert.deepEqual(viewport.query(a,defs,area,keep),before.filter(keep));
  artwork.length=0;
  viewport.render(a,defs,{grid:false,origin:false});
  const firstArtwork=artwork.splice(0);
  while(work.size)runSlice(99);
  assert.ok(first.index);
  assert.deepEqual(viewport.query(a,defs,area),before);
  assert.deepEqual(viewport.query(a,defs,area,keep),before.filter(keep));
  assert.equal(viewport.hit(a,defs,[-9.8,0]),a.items[0]);
  viewport.render(a,defs,{grid:false,origin:false});
  assert.deepEqual(artwork,firstArtwork,"preparing the grid preserves the complete board artwork");

  viewport.invalidate(a);
  viewport.render(a,defs,{grid:false,origin:false});
  const leaving = I.cache, stale = work.values().next().value;
  viewport.fit(b,defs);viewport.render(b,defs,{grid:false,origin:false});
  stale({timeRemaining:()=>99}); // Worst case: an already dispatched callback after a project switch.
  assert.equal(leaving.index,null);
  assert.equal(I.cache.doc,b);
  assert.equal(viewport.hit(b,defs,[2000.3,0]),b.items[0]);
  assert.deepEqual(viewport.query(b,defs,area),[]);
  viewport.onRepaint(null);
  assert.equal(work.size,0,"a closed pane cancels its unfinished grid");
} finally { setIdle(previousIdle); }

// A tuning commit reshapes its track and stores a meander record (the first one creates the
// length-tuning store). The scene keeps its cache and takes the track as an item change.
{
  const track = (id, y) => ({id,kind:"track",layer:"Top",width:.2,points:[[0,y],[6,y]]});
  const tuned = track("tuned",0), board = {id:"tuning",kind:"pcb",items:[tuned,track("other",3)]};
  const pane = WaffleCanvas.create({getContext:() => ({})}), all = [-1,-1,7,4];
  assert.deepEqual(pane.query(board, defs, all), board.items);
  const scene = pane.internals().cache;
  tuned.points = [[0,0],[2,0],[2,-9],[3,-9],[3,0],[6,0]];
  board.lengthTuning = {version:1,groups:[],targets:{},meanders:[{id:"m1",kind:"single",source:{trackId:"tuned"}}]};
  WaffleCanvas.edited(false);
  assert.deepEqual(pane.query(board, defs, [1.5,-9.5,3.5,-8.5]), [tuned], "the meander's copper is found");
  assert.equal(pane.internals().cache, scene, "the first meander keeps the scene");
  board.lengthTuning.meanders = [...board.lengthTuning.meanders, {id:"m2",kind:"single",source:{trackId:"other"}}];
  WaffleCanvas.edited(false);
  assert.deepEqual(pane.query(board, defs, all), board.items);
  assert.equal(pane.internals().cache, scene, "a later meander record keeps the scene");
  // Other length-tuning data is still a document change.
  board.lengthTuning.groups = [{name:"Bus",members:["A"]}];
  WaffleCanvas.edited(false);
  assert.deepEqual(pane.query(board, defs, all), board.items);
  assert.notEqual(pane.internals().cache, scene, "a group edit is not a meander record");
  const grouped = pane.internals().cache;
  board.lengthTuning.meanders = [...board.lengthTuning.meanders, {id:"m3",kind:"single",source:{trackId:"tuned"}}];
  WaffleCanvas.edited(false);
  assert.deepEqual(pane.query(board, defs, all), board.items);
  assert.equal(pane.internals().cache, grouped, "a meander edit on a populated store keeps the scene");
}

// A callback that timed out (the browser gave no idle period, as headless Chrome on macOS) prepares
// for its own 4 ms, not 32 objects: else a large board's grid takes one timeout per 32 objects.
{
  const work = new Map(), previous = globalThis.WaffleIdle;
  let n = 0;
  globalThis.WaffleIdle = {idle(fn) {work.set(++n,fn);return n;},cancel(id) {work.delete(id);}};
  globalThis.WaffleKernelHost?.provide?.("idle", globalThis.WaffleIdle);
  try {
    const ctx = new Proxy({}, {get:(target,key)=>target[key] ?? (()=>{})});
    const view = WaffleCanvas.create({isConnected:true,getContext:()=>ctx,getBoundingClientRect:()=>({width:800,height:600})});
    const board = {kind:"pcb",grid:.25,origin:[0,0],items:Array.from({length:1200},(_,id)=>({id,kind:"track",layer:"Top",width:.2,points:[[id,0],[id+.5,0]]}))};
    view.onRepaint(()=>{});
    view.fit(board,defs);view.render(board,defs,{grid:false,origin:false});
    const c = view.internals().cache, [id,run] = work.entries().next().value;
    work.delete(id);
    run({didTimeout:true,timeRemaining:()=>0});
    assert.ok(c.index || c.preparation.next > 32,"a timed-out idle callback prepares more than one batch of 32 objects");
    view.onRepaint(null);
  } finally { globalThis.WaffleIdle = previous; globalThis.WaffleKernelHost?.provide?.("idle", previous); }
}

// Compare unjournaled edits and Undo with a new exact canvas while idle preparation is held.
require("../../app/kernel/transactions/undo-store.js");
{
  const U = WaffleUndoStore, J = WaffleJournal, previous = globalThis.WaffleIdle, jobs = new Map();
  let id = 0;
  const mockIdle = {idle(fn) {jobs.set(++id, fn); return id;}, cancel(job) {jobs.delete(job);}};
  globalThis.WaffleIdle = mockIdle;
  globalThis.WaffleKernelHost?.provide?.("idle", mockIdle);
  const prevSched = U.scheduler(mockIdle);
  function canvasView() {
    const artwork = [];
    const ctx = new Proxy({}, {get:(target, key)=>target[key] ?? ((...args)=>artwork.push([key,...args]))});
    const view = WaffleCanvas.create({isConnected:true,getContext:()=>ctx,getBoundingClientRect:()=>({width:800,height:600})});
    view.restoreCamera({cx:4,cy:3,scale:20,referenceScale:20});
    return {view,artwork};
  }
  try {
    U.reset();
    const history = [], future = [], board = Waffle.sheet("pcb", "Early board edit");
    const graphic = (id, x, layer) => ({id,kind:"graphic",layer,width:.2,points:[[x,1],[x+.5,1]]});
    const first = graphic("a", 1, "Mechanical 15"), second = graphic("b", 3, "Mechanical");
    const last = graphic("c", 5, "Mechanical 15");
    board.items = [first,second,...Array.from({length:1197},(_,n)=>graphic("filler-"+n,40+n,"Silk")),last];
    const model = {documents:[board],library:[]}, original = JSON.stringify(model);
    U.mark(model);
    const prepared = canvasView(), opts = {grid:false,origin:false,layer:"Top"};
    prepared.view.onRepaint(()=>{});
    prepared.view.render(board,defs,opts);
    assert.equal(prepared.view.internals().cache.prints.size,0,"opening defers item snapshots");
    const [sliceId,slice] = Array.from(jobs).at(-1);
    jobs.delete(sliceId);
    slice({timeRemaining:()=>0});
    const opening = prepared.view.internals().cache;
    assert.ok(opening.preparation.next > 0 && opening.preparation.next < board.items.length);
    assert.equal(prepared.view.hit(board,defs,[5.25,1],opts),last,"picking includes an item outside the partial index");
    const compare = label => {
      const oracle = canvasView();
      prepared.artwork.length = 0;
      prepared.view.render(board,defs,opts);
      oracle.view.render(board,defs,opts);
      assert.deepEqual(prepared.artwork,oracle.artwork,label+" draws identical artwork");
      const internals = prepared.view.internals(), exact = oracle.view.internals();
      assert.deepEqual(internals.paintOrder(board,defs,opts),exact.paintOrder(board,defs,opts),label+" preserves layer order");
      assert.deepEqual(internals.cache.boxes,exact.cache.boxes,label+" resolves every geometry bound");
      assert.deepEqual(prepared.view.query(board,defs,[0,0,12,2]),oracle.view.query(board,defs,[0,0,12,2]),label+" preserves object order");
      for (const x of [1,3,5,7,9,11]) {
        assert.equal(prepared.view.hit(board,defs,[x,1],opts),oracle.view.hit(board,defs,[x,1],opts),label+" picks exact geometry at "+x);
        assert.deepEqual(prepared.view.snapPoint(board,defs,[x+.25,1.1],opts),oracle.view.snapPoint(board,defs,[x+.25,1.1],opts));
      }
    };
    const change = (label, mutate) => {
      const before = U.mark(model);
      mutate();
      U.checkpoint(history,future,before,label);
      J.touch(model);
      assert.equal(J.recordedChanges(board,opening.seq).ids,null,"the test holds the journal open");
      WaffleCanvas.edited(false);
      compare(label);
    };
    const stale = Array.from(jobs.values()).at(-1), openingProgress = opening.preparation.next;
    change("modify unprepared geometry",()=>{last.points = [[7,1],[7.5,1]];});
    const afterFirst = JSON.stringify(model), firstEditedCache = prepared.view.internals().cache;
    stale({timeRemaining:()=>99});
    assert.equal(opening.preparation.next,openingProgress,"the discarded preparation cannot resume after an unknown edit");
    assert.equal(firstEditedCache.index,null,"the fallback keeps the grid lazy");
    change("modify previously indexed geometry",()=>{first.points = [[9,1],[9.5,1]];});
    assert.ok(prepared.view.internals().cache===firstEditedCache,"another unknown edit retains the geometry cache");
    change("reorder an unchanged object in place",()=>{board.items.splice(0,1);board.items.splice(2,0,first);});
    assert.ok(U.jump(history,future,U.mark(model),-2));
    WaffleCanvas.edited(false);
    assert.equal(JSON.stringify(J.root()),afterFirst,"Undo restores the complete project state");
    assert.equal(prepared.view.hit(board,defs,[1.25,1],opts),first,"Undo immediately restores direct picking");
    compare("undo two unscoped edits");
    assert.ok(U.jump(history,future,U.mark(model),-1));
    WaffleCanvas.edited(false);
    assert.equal(JSON.stringify(J.root()),original);
    assert.equal(prepared.view.hit(board,defs,[5.25,1],opts),last,"the final Undo immediately restores picking");
    compare("undo the initial edit");
    prepared.view.onRepaint(null);
  } finally {
    U.reset();
    U.scheduler(prevSched);
    globalThis.WaffleIdle = previous;
    globalThis.WaffleKernelHost?.provide?.("idle", previous);
  }
}

// An enabled ratsnest has no lines on unassigned copper. The inspector must still find real contacts.
require("../../app/packages/connectivity/connectivity.js");
const physical = WaffleConnectivity;
let inspections = 0;
globalThis.WaffleConnectivity = {...physical, inspect(...args) { inspections++; return physical.inspect(...args); }};
try {
  const diagram = {kind:"pcb",id:"wires",items:[
    {kind:"track",id:"track-a",layer:"Top",width:.25,points:[[0,0],[2,0]]},
    {kind:"track",id:"track-b",layer:"Top",width:.25,points:[[2,0],[4,0]]},
    {kind:"track",id:"track-c",layer:"Top",width:.25,points:[[8,0],[9,0]]},
  ]};
  const v = WaffleCanvas.create({getContext:() => ({})}), I = v.internals(), index = new Map();
  const overlay = () => I.airwireConnectivity(diagram,index);
  assert.equal(overlay(),null);
  assert.equal(inspections,0);
  const explicit = v.boardConnectivity(diagram,index);
  assert.equal(inspections,1);
  assert.equal(explicit.unassigned,3);
  assert.ok(explicit.stats.contacts>0);
  diagram.items[0].net = diagram.items[2].net = "LINK";
  v.invalidate(diagram,[diagram.items[0],diagram.items[2]]);
  assert.equal(overlay().airwires.length,1);
  assert.equal(inspections,2);
  delete diagram.items[0].net; delete diagram.items[2].net;
  v.invalidate(diagram,[diagram.items[0],diagram.items[2]]);
  assert.equal(overlay(),null);
  assert.equal(inspections,2);
  assert.equal(I.connectivity,null,"release the previously named physical graph after its last assignment is removed");

  for (const source of ["pinNets","pad","shape"]) {
    const footprint = {pads:[{number:"1",x:0,y:0,w:1,h:1,shape:"rect",layer:"Top"}],shapes:[]};
    const part = {id:"device",kind:"part",x:10,y:0,ref:"U1",def:"library"};
    if (source === "pinNets") part.pinNets = {"1":"LINK"};
    if (source === "pad") footprint.pads[0].net = "LINK";
    if (source === "shape") footprint.shapes.push({kind:"path",layer:"Top",width:.2,points:[[0,0],[1,0]],net:"LINK"});
    const doc = {id:source,kind:"pcb",items:[{...diagram.items[0],net:"LINK"},part]};
    const defs = new Map([["library",{footprint}]]);
    const onlyPart = {...doc,items:[part]};
    if (source === "pad") {
      const unassigned = new Map([["library",{footprint:{...footprint,pads:footprint.pads.map(({net,...pad})=>pad)}}]]);
      assert.equal(I.airwireConnectivity(onlyPart,unassigned),null);
      assert.ok(I.airwireConnectivity(onlyPart,defs),"assigning a library pad invalidates empty overlay evidence");
      assert.equal(I.airwireConnectivity(onlyPart,unassigned),null,"returning to the old library releases the named graph");
    }
    assert.ok(I.airwireConnectivity(onlyPart,defs),"a placed " + source + " is an airwire source");
    assert.deepEqual(I.airwireConnectivity(doc,defs).airwires,physical.inspectFull(doc,defs).airwires);
    assert.equal(I.airwireConnectivity(doc,defs).airwires.length,1);
  }
} finally { globalThis.WaffleConnectivity = physical; }

// The layer order drives retained 2D repaints and GPU compositing. Pin the
// first visible encounter for tied ranks and compare it with full drawing.
require("../../app/kernel/geometry/pcb-pours.js");
require("../../app/shell/canvas-host/canvas-board-batches.js");
{
  const previousPath = globalThis.Path2D;
  globalThis.Path2D = class {
    moveTo() {}
    lineTo() {}
  };
  try {
    const ctx = new Proxy({globalAlpha:1}, {get:(target,key)=>target[key] ?? (()=>{})});
    const canvas = {getContext:()=>ctx,getBoundingClientRect:()=>({width:460,height:396})};
    const boardView = WaffleCanvas.create(canvas), I = boardView.internals();
    boardView.restoreCamera({cx:10,cy:10,scale:10,referenceScale:10});
    boardView.resized();
    const stroke = (id,layer) => ({id,kind:"graphic",layer,width:.3,points:[[2,4],[4,6]]});
    const first = stroke("first","Mechanical 15"), second = stroke("second","Mechanical");
    const later = stroke("later",first.layer);
    const track = {...stroke("track","Top"),kind:"track",maskExpansion:.1,pasteExpansion:.2};
    const part = {id:"part",kind:"part",def:"footprint",x:9,y:8,ref:"R1",value:"10k",
      boardLabels:[{field:"ref",layer:"Placed legend",at:[0,2],angle:0,size:1}]};
    const layout = new Map([[part.def,{footprint:{
      shapes:[{kind:"text",layer:"Footprint text",text:"R",x:0,y:1,size:1},
        {...stroke("cutout","Footprint cutout"),cutout:true}],
      pads:[{number:"1",x:0,y:0,w:1,h:1,shape:"rect",layer:"Inner 2"}],
    }}]]);
    const region = (layer,x) => WafflePCBPours.region([[[x,1],[x+5,1],[x+5,5],[x,5]]],layer,"GND");
    const board = Waffle.sheet("pcb","Artwork order");
    board.items = [first,second,later,track,part];
    board.pcbDrawing = {pours:[region("Source plane",2),region("Offscreen plane",100)]};
    board.sourcePourSignature = WafflePCBPours.signature(board,layout);
    const opts = {layer:"Top",grid:false,origin:false};
    const retained = ["Footprint text","Footprint cutout","Placed legend"];
    const copper = ["Inner 2","Top","Top mask","Top paste"];
    function check(name, options, expected, batched = false) {
      const drawing = {...opts,...options}, layers = [];
      const order = I.paintOrder(board,layout,drawing);
      I.paint(board,layout,{...drawing,recordLayer:layer=>{if(layer!==null)layers.push(layer);}},null,true);
      assert.deepEqual(order,expected,name);
      assert.deepEqual(layers,expected,name+" matches the full paint");
      assert.equal(I.lodUsed,batched,name+" uses the expected draw path");
    }
    check("tied custom layers",{},["Source plane",first.layer,second.layer,...retained,...copper]);
    {
      // Where the order's pass first met each layer (canvas-gpu.js keeps the order over a new selection
      // by it): a pour's before every object, else at the first object of the list read that paints it.
      I.paintOrder(board,layout,opts);
      const {met,candidates}=I.firstMet(), at=i=>candidates.indexOf(i);
      assert.ok(candidates.includes(first) && candidates.includes(part));
      assert.equal(met.get("Source plane"),-1,"a pour's layer is met before the objects");
      assert.equal(met.get(first.layer),at(first),"a layer met by two objects is met at the first");
      assert.equal(met.get(second.layer),at(second));
      for(const layer of [...retained,"Inner 2"])assert.equal(met.get(layer),at(part),layer+" is met at the part");
      for(const layer of ["Top","Top mask","Top paste"])assert.equal(met.get(layer),at(track),layer+" is met at the track");
    }
    const world=Waffle.world;
    let labelTransforms=0;
    Waffle.world=(point,frame)=>{
      if(frame===part && point[0]===0 && point[1]===2)labelTransforms++;
      return world(point,frame);
    };
    try {
      assert.ok(I.paintOrder(board,layout,opts).includes("Placed legend"));
      assert.ok(I.paintLayers(board,layout,part).includes("Placed legend"));
      assert.equal(labelTransforms,0,"ordering layers and finding changed layers do not place board lettering");
      I.paint(board,layout,opts,null,true);
      assert.ok(labelTransforms>0,"the full painter still positions the same label");
    } finally {Waffle.world=world;}
    check("route hides the first occurrence",{routePreview:{hidden:[first.id]}},
      ["Source plane",second.layer,first.layer,...retained,...copper]);
    check("hidden layers and source pours",{hidden:new Set([first.layer,"Source pours","Top mask"])},
      [second.layer,...retained,"Inner 2","Top","Top paste"]);

    boardView.restoreCamera({...boardView.camera(),flipped:true});
    check("flipped dimmed copper",{layerMode:"dim"},
      ["Source plane",first.layer,second.layer,...retained,"Inner 2","Top mask","Top paste","Top"]);
    boardView.restoreCamera({...boardView.camera(),flipped:false});
    I.lodForce = true;
    check("selected artwork and tied batch layers",{selectedIds:new Set([later.id,part.id])},
      ["Source plane",first.layer,...retained,second.layer,...copper],true);

    // A change to one overlapping batch must keep tied layers in fresh encounter order.
    const idle = globalThis.WaffleIdle;
    globalThis.WaffleIdle = {idle:()=>1,cancel:()=>{}};
    globalThis.WaffleKernelHost?.provide?.("idle", globalThis.WaffleIdle);
    try {
      const edited = Waffle.sheet("pcb","Overlapping batched layers");
      const a = stroke("a","Mechanical 15"), b = stroke("b","Mechanical"), c = stroke("c",a.layer);
      const filler = Array.from({length:1500},(_,n)=>({...stroke("filler-"+n,"Silk"),points:[[12+n/30,4],[12.2+n/30,4]]}));
      edited.items = [a,b,c,...filler];
      function panel(prepare) {
        const ink = [];
        const context = new Proxy({globalAlpha:1,stroke(){ink.push(this.strokeStyle);}}, {get:(target,key)=>target[key] ?? (()=>{})});
        const view = WaffleCanvas.create({isConnected:true,getContext:()=>context,getBoundingClientRect:()=>({width:800,height:600})});
        view.internals().lodForce=true;
        if(prepare)view.onRepaint(()=>{});
        view.restoreCamera({cx:25,cy:7,scale:12,referenceScale:12});
        return {view,ink};
      }
      const staged = panel(true);
      staged.view.render(edited,defs,opts);
      assert.ok(staged.view.internals().lodUsed);
      a.points[1][0] += .01;
      WaffleCanvas.edited(false);
      staged.view.render(edited,defs,opts);
      const close = (label,mutate) => {
        mutate();
        WaffleCanvas.edited(false);
        staged.ink.length=0;
        staged.view.render(edited,defs,opts);
        const fresh = panel(false);
        fresh.view.render(edited,defs,opts);
        assert.deepEqual(staged.view.internals().orderUsed,fresh.view.internals().orderUsed,label+" preserves layer order");
        assert.deepEqual(staged.ink,fresh.ink,label+" presents stroke colors in the same order");
      };
      close("change a tied batch layer",()=>{a.layer="Board";});
      close("move the first batch to another chunk",()=>{a.points=[[25,4],[26,6]];});
      staged.view.onRepaint(null);
    } finally {
      globalThis.WaffleIdle = idle;
      globalThis.WaffleKernelHost?.provide?.("idle", idle);
    }
  } finally {
    globalThis.Path2D = previousPath;
  }
}
// Far coordinates: a cell index past 2^53 (or an infinite or NaN bound) cannot be walked one cell at a
// time. Insert and query return, and a query finds what a scan of every finite box finds, in order.
{
  const far = [9e15, 1e16, -1e16, 3e16, 1e17, -1e300, 1e300, 0, 2.5];
  const items = [...far.map((x, i) => ({id: "p" + i, box: [x, i, x, i]})), {id: "wide", box: [-1e300, -1, 1e300, 1]},
    {id: "inf", box: [Infinity, 0, Infinity, 0]}, {id: "nan", box: [NaN, 0, NaN, 0]}];
  const queries = [...far.map((x, i) => [x - .05, i - .05, x + .05, i + .05]), [-Infinity, -Infinity, Infinity, Infinity],
    [-Infinity, 0, -Infinity, 1], [Infinity, 0, Infinity, 9], [NaN, 0, NaN, 1], [0, NaN, 1, NaN], [-1e17, 0, 1e17, 9]];
  for (const pitch of [1, 4]) {
    const index = WaffleSpatial.create(items, item => item.box, pitch);
    const late = WaffleSpatial.create([], item => item.box, pitch);
    items.forEach((item, i) => late.insert(item, i));
    for (const q of queries) {
      const expected = items.filter(item => item.box.every(Number.isFinite) && WaffleSpatial.overlaps(item.box, q)).map(item => item.id);
      assert.deepEqual(index.query(q).map(item => item.id), expected, "pitch " + pitch + " query " + q);
      assert.deepEqual(late.query(q).map(item => item.id), expected, "inserted, pitch " + pitch + " query " + q);
    }
  }
}
console.log("PASS whole-board spatial indexing, physical airwire overlays and PCB layer order");
