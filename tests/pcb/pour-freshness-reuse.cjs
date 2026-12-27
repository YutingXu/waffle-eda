"use strict";

const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
for (const name of ["model", "spatial", "pcb-appearance", "pcb-pours", "rules", "board-shape", "polygon-pour", "fab-outputs", "panel", "undo-store"]) {
  require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
}

const A = Waffle, P = WafflePolygonPour, R = WaffleRules, F = WaffleFabOutputs;
const rectangle = (x, y, right, bottom) => [[x,y],[right,y],[right,bottom],[x,bottom]];
const project = WaffleSignals.attach(A.project("Scoped freshness"));
const board = project.documents.find(d => d.kind === "pcb"), defs = new Map();
const track = {id:"trace", kind:"track", layer:"Top", net:"POWER", width:.4, points:[[4,4],[9,5]]};
board.outline = rectangle(0,0,20,15);
board.items = [track,P.make(rectangle(1,1,15,13),{id:"copper",layer:"Top",net:"GND",removeDeadCopper:false})];
const setClearance = (p, gap) => WaffleProjectRules.edit(p, book => {
  book.list.find(rule => rule.type === "clearance" && WaffleDesignQueryRecord.isAll(rule.scope)).gap = gap;
});
setClearance(project,.2);
P.apply(board,defs,{project,reuse:false});
const oldGap = A.clone(project);

// Detached boards can be edited in place without an undo journal. A sparse
// signature entry must notice added and removed fields and nested edits.
{
  const copy = A.clone(board), row = copy.items[0];
  const signature = doc => P.polygonSignatures(doc,defs,{project}).copper;
  const original = signature(copy);
  let previous = original;
  for (const edit of [() => {row.keepout = true;}, () => {row.keepout = {tracks:true};},
    () => {row.keepout.tracks = false;}, () => {delete row.keepout;}]) {
    edit();
    const current = signature(copy);
    assert.equal(current,signature(A.clone(copy)),"cached and fresh fingerprints agree");
    assert.notEqual(current,previous);
    previous = current;
  }
  assert.equal(previous,original);
  // The signature words of a via are the same at (x, y) and at (-x, -y); its box is not, and the
  // copper reaches only one of them.
  const via = {id:"via",kind:"via",x:5,y:9,diameter:.6,drill:.3,layer:"Multi",net:"POWER"};
  copy.items.push(via);
  assert.notEqual(signature(copy),original);
  via.x = -5; via.y = -9;
  assert.equal(signature(copy),original,"a via moved through the origin has left the copper");
  // One pad taken in place through rows that a weaker content number (rowWord) reads as the row before.
  const pad = {id:"pad",kind:"pad",angle:0,shape:"rect",layer:"Top",net:"POWER"};
  copy.items[copy.items.indexOf(via)] = pad;
  previous = "";
  for (const [why,...steps] of [
    ["the first lane is the same",{x:2.3,y:11,angle:271},{x:2.4,y:7.7,angle:256}],
    ["the second lane is the same",{x:3.2,y:6.8,angle:0},{x:3.4,y:10.6}],
    ["a sign needs the shift after a number",{x:10.75,y:7.9,angle:120},{x:-10.75,y:-7.9}],
    ["a value goes from one field to another",{x:5,y:9,angle:0},{w:1},{w:undefined,h:1},{h:undefined,diameter:1},{diameter:undefined,drill:1}],
    ["values of other types",...[0,false,"",null,false,1,true,2,null,"2",2,""].map(plated => ({plated}))],
    ["another net, and none",{net:"SENSE"},{net:""},{net:false}],
    ["a coordinate that is no number",{points:[[0,4],[9,5]]},{points:[["",4],[9,5]]},{points:[[null,4],[9,5]]}],
  ]) for (const step of steps) {
    Object.assign(pad,step);
    const current = signature(copy), at = why + ": " + JSON.stringify(step);
    assert.equal(current,signature(A.clone(copy)),at);
    assert.notEqual(current,previous,at);
    previous = current;
  }
}

// Coordinates on coarse grids differ in their high bits alone. A row edited in place is taken for unchanged, and the
// hash of its fields repeats, only where the values are the same.
{
  let seed = 0x5EED;
  const random = n => { seed = (Math.imul(seed,1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
  const {contentWord} = P._internal, grids = [.25,.5,1,1.27,2.54,5,10], on = (grid, n) => +(grid * n).toFixed(6);
  const shapes = {
    vertical:([x,y,w,h]) => [[x,y],[x,y+h]], horizontal:([x,y,w]) => [[x,y],[x+w,y]], box:([x,y,w,h]) => rectangle(x,y,x+w,y+h),
    rings:([x,y,w,h]) => [rectangle(x,y,x+w,y+h),[[x,y],[w,h]]], arc:([x,y,w,h]) => ({kind:"arc",c:[x,y],r:w,start:h,end:90}),
    stack:([x,y,w,h]) => ({Top:{w,h,offset:[x,y]},Bottom:{w:h,h:w}}), names:([x,y]) => ({1:"N"+x,2:"N"+y})};
  const step = (c, grid) => {
    const next = c.slice(), how = random(5), k = random(2);
    if (how === 0) next[k] = 0 - next[k];                                             // mirrored
    else if (how === 1) { next[0] = 0 - next[0]; next[1] = 0 - next[1]; }             // turned by 180 degrees
    else if (how === 2) next[random(4)] = on(grid,1 + random(12));                    // one side
    else next[k] = +(next[k] + on(grid,random(9) - 4)).toFixed(6);                    // moved along one axis
    return next;
  };
  let changed = 0, same = 0;
  for (let n = 0; n < 60000; n++) {
    const grid = grids[random(grids.length)], c = [random(41) - 20,random(41) - 20,1 + random(12),1 + random(12)].map(v => on(grid,v));
    for (const [name, shape] of Object.entries(shapes)) {
      const before = shape(c), after = shape(step(c,grid)), equal = JSON.stringify(before) === JSON.stringify(after);
      equal ? same++ : changed++;
      if ((contentWord(before) === contentWord(after)) !== equal) assert.fail(name + ": " + JSON.stringify([before,after]));
      assert.ok(Number.isSafeInteger(contentWord(before)));
    }
  }
  assert.ok(changed > 300000 && same > 10000,changed + " changed, " + same + " the same");
  // Values whose numbers and names are the same, nested or counted differently.
  const alike = [[],[[]],{},"",0,null,false,[0],[0,0],[[0,0]],[[0,0],[0,0]],[[[0,0],[0,0]]],[[[0,0]],[[0,0]]],[[[0,0],[1,1]]],[[[0,0],[2,2]]],
    [[0,0,0],[0]],[[1,2],[3]],[[1,2,3]],[1,[2,3]],[1,[2],3],[1,2,3],{a:{b:1},c:2},{a:{b:1,c:2}},[{a:1},{b:2}],[{a:1,b:2}],"ab",["ab"],["a","b"],{a:"b"}];
  assert.equal(new Set(alike.map(contentWord)).size,alike.length);

  // The same through a board: what its kept rows sign is what new ones sign.
  const copy = A.clone(board), base = copy.items[0], copper = copy.items[1];
  const rows = [base,{...base,id:"fill",width:0,closed:true,fill:true},{id:"cutout",kind:"polygon",cutout:true,layer:"Top"}],
    placed = [{id:"pad",kind:"pad",angle:0,shape:"rect",layer:"Top",net:"POWER"},{id:"via",kind:"via",diameter:.6,drill:.3,layer:"Multi",net:"POWER"}];
  copy.outline = rectangle(-300,-300,300,300);copper.points = rectangle(-290,-290,290,290);
  copy.items = [...rows,...placed,copper];
  const sign = d => P.polygonSignatures(d,defs,{project}).copper;
  for (const grid of grids) for (let n = 0; n < 60; n++) {
    let c = [random(21) - 10,random(21) - 10,1 + random(6),1 + random(6)].map(v => on(grid,v));
    const lay = () => {
      rows.forEach((row,k) => { row.points = shapes[["vertical","box","box"][k]](c); });
      const [x,y,w,h] = c;Object.assign(placed[0],{x,y,w,h});Object.assign(placed[1],{x:y,y:x});
    };
    lay();sign(copy);
    const was = JSON.stringify(c);
    c = step(c,grid);lay();
    assert.equal(sign(copy),sign(A.clone(copy)),grid + ": " + was + " to " + JSON.stringify(c));
  }
}

const points = track.points;
let geometryReads = 0;
Object.defineProperty(track,"points",{enumerable:true,get() { geometryReads++; return points; }});
points[1][1] = 6;

function measured(run) {
  run(); // Both calls read the same already prepared item signatures.
  geometryReads = 0;
  const value = run();
  return {value,reads:geometryReads};
}

const signatureCheck = measured(() => P.stale(board,defs,{project}));
assert.deepEqual(signatureCheck.value,["copper"]);
assert.ok(signatureCheck.reads > 0);
const outputCheck = measured(() => P.outputCopper(board,defs,{project,solve:false}));
assert.deepEqual(outputCheck.value.pending,signatureCheck.value);
assert.equal(outputCheck.reads,signatureCheck.reads,"detached fabrication reads geometry once");

const manager = measured(() => P.stateOf(board,defs));
assert.equal(manager.value.state,"stale");
assert.deepEqual(manager.value.stale,signatureCheck.value);
assert.equal(manager.reads,signatureCheck.reads,"detached status reads geometry once");

const ruleSet = R.create();
ruleSet.list.push({id:"modified",type:"modifiedPolygon",name:"Modified Polygon",enabled:true,priority:1,
  scope:WaffleDesignQueryRecord.selector("all"),allowModified:false,allowShelved:false});
const both = ["modifiedPolygon","polygonConnect"];
const drc = (types, rulesProject, extra = {}) => R.drc(board,defs,ruleSet,{project:rulesProject,types,...extra});
const fixedGeo = R.kit.extract(board,defs);
const onlyChanged = measured(() => drc([both[0]],project,{geo:fixedGeo}));
const combined = measured(() => drc(both,project,{geo:fixedGeo}));
assert.deepEqual(combined.value.violations,onlyChanged.value.violations);
assert.match(combined.value.notes.join("\n"),/out of date/);
assert.equal(combined.reads,onlyChanged.reads,"compatible DRC rules share the geometry read");

points[1][1] = 5;
setClearance(oldGap,1.2);
assert.deepEqual(P.outputCopper(board,defs,{project:oldGap,solve:false}).pending,["copper"]);
assert.equal(P.outputCopper(board,defs,{project:oldGap,rules:R.stored(board,project),solve:false}).state,"current",
  "an explicit rule book takes precedence over the supplied project rules");
const differentProject = drc(both,oldGap);
assert.deepEqual(differentProject.violations.map(row => row.id),["copper"]);
assert.ok(differentProject.notes.some(note => /out of date/.test(note)),"both checks verify against the explicit project");
const throughCallback = drc([...both,"short"],project,{connections() {
  setClearance(project,1.2);
  return {shorts:[]};
}});
assert.match(throughCallback.notes.join("\n"),/out of date/,"an intervening callback can change rule inputs");
setClearance(project,.2);

const panel = WafflePanel.create(project,{board:board.id,rows:1,cols:4,separation:"vscore"});
project.documents.push(panel);
let statusChecks = 0;
globalThis.WaffleFabOutputs = {...F,pourStatus(...args) { statusChecks++; return F.pourStatus(...args); }};
try {
  const flatten = () => WafflePanel.flatten(project,panel,defs).doc;
  assert.equal(flatten().pcbDrawing.pours.length,4 * board.pcbDrawing.pours.length);
  assert.equal(statusChecks,1,"repeated cells check their template once");
  points[1][1] = 6;
  assert.ok(!flatten().pcbDrawing?.pours?.length,"another request sees the edited template");
  assert.equal(statusChecks,2,"freshness is shared within each request");
} finally { globalThis.WaffleFabOutputs = F; }

{
  const p = WaffleSignals.attach(A.project("Ordered pour signatures"));
  const d = p.documents.find(row => row.kind === "pcb");
  d.outline = rectangle(-10,-10,270,40);
  // Many authored rows far from each of nine pours, with a movable row at a page boundary.
  const trace = (i,x,y) => ({kind:"track",id:"trace-"+i,layer:"Top",net:"VCC",width:.2125,points:[[x,y],[x+2,y]]});
  const fixed = trace("first",2,3), sliding = trace("boundary",253,4);
  const footprint = {id:"definition",kind:"component",footprint:{pads:[
    {number:"1",x:0,y:0,w:1.1234567890123,h:1,shape:"rect",layer:"Top"}
  ],shapes:[]}};
  p.library.push(footprint);
  const lookup = new Map([[footprint.id,footprint]]);
  const zones = Array.from({length:9},(_,i) => P.make(rectangle(30*i,0,30*i+12,12),{
    id:"zone-"+i, net:"GND", layer:"Top", pourIndex:i===8?0:1
  }));
  d.items = [fixed,...Array.from({length:15},(_,i) => trace(i,258,26)),sliding,
    {id:"placed",kind:"part",def:footprint.id,layer:"Top",x:6,y:4,angle:0,ref:"R1",pinNets:{1:"VCC"}},
    ...Array.from({length:113},(_,i) => trace(i+15,256,20)),...zones];
  const signature = () => P.polygonSignatures(d,lookup,{project:p});
  const before = signature(), digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  assert.deepEqual(Object.keys(before),["zone-8",...zones.slice(0,-1).map(z => z.id)],"equal priorities retain authored order");
  // Version 4 is read only to verify copper saved with it; it keeps its wire format and order.
  assert.equal(digest(P.polygonSignatures(d,lookup,{project:p,signatureVersion:4})),"acafde8c295871e54a2d048b15b39b18a0c109a9c049ac39416c45196830cb6b",
    "version 4 signatures retain their saved wire format and order");
  assert.ok(Object.values(before).every(v => v.startsWith("5:")),"new signatures are version 5");
  assert.deepEqual(signature(),before);
  const drain = iterator => {
    let step = iterator.next();
    while (!step.done) step = iterator.next();
    return step.value;
  };
  let itemHashes;
  const keepItemHashes = hashes => { itemHashes = hashes; };
  assert.deepEqual(drain(P.polygonSignatureSteps(d,lookup,{project:p,keepItemHashes},21)),before);
  assert.deepEqual(drain(P.polygonSignatureSteps(d,lookup,{project:p,itemHashes},21)),before,
    "the sliced live commit visits the same rows when it reuses item hashes");
  const U = WaffleUndoStore, J = WaffleJournal, history = [], future = [];
  U.reset(p);
  try {
    const originalX = sliding.points[0][0];
    for (const scoped of [true,false]) {
      const mark = U.mark(p);
      J.duringEdit(() => { sliding.points[0][0] = 8; sliding.points[1][0] = 10; });
      U.checkpoint(history,future,mark,"Cross a pour boundary");
      J.record(p,scoped?{doc:d,items:[sliding]}:undefined);
      const moved = signature();
      assert.deepEqual(Object.keys(moved).filter(id => moved[id]!==before[id]),["zone-8","zone-0"],"in-place movement reaches both placement neighborhoods");
      U.jump(history,future,U.mark(p),-1);
      assert.equal(sliding.points[0][0],originalX);
      assert.deepEqual(signature(),before);
      U.jump(history,future,U.mark(p),1);
      assert.deepEqual(signature(),moved);
      U.jump(history,future,U.mark(p),-1);
    }
    d.items[0] = {...fixed,width:.6};
    assert.notEqual(signature()["zone-0"],before["zone-0"],"same-id replacement changes the signature");
    d.items[0] = fixed;
    footprint.footprint.pads[0].w += .25;
    assert.notEqual(signature()["zone-0"],before["zone-0"],"in-place definition geometry changes the signature");
  } finally { U.reset(); }
}

console.log("pour freshness reuse: kept rows, detached output, status, compatible rule checks and repeated panel cells");
