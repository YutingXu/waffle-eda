"use strict";
if (!globalThis.process?.versions?.node) return;
const assert = require("node:assert/strict");
const path = require("node:path");
const app = path.join(__dirname,"../../app");
require("../support/native-cad.cjs");
require(path.join(app,"translator-worker-modules.js"));
for (const name of WaffleTranslatorWorkerModules["polygon-pour"]) require(require("../support/app-source-paths.cjs").appFileFrom(app, name));
for (const name of ["format-2-closure","import-sidecars","project-archive","browser-project","folder-project-engine","folder-project"])
  require(require("../support/app-source-paths.cjs").appFileFrom(app, name+".js"));
const F = WaffleFormat2, M = WaffleFormat2Model, P = WafflePolygonPour, defs = new Map();
const rect = (x,y,X,Y) => [[x,y],[X,y],[X,Y],[x,Y]];

function board(doc, name) {
  doc.name = name;
  doc.outline = rect(0,0,92,40);
  const pour = (suffix, net, pourIndex, ...bounds) => P.make(rect(...bounds),{
    id:name+"-"+suffix,net,layer:"Top",pourIndex,removeDeadCopper:false,connectStyle:"relief",reliefAirGap:.12,clearance:.23
  });
  doc.items = [{id:name+"-pad",kind:"pad",net:"GND",layer:"Top",shape:"rect",x:41.7,y:19,w:2.6,h:2.6},
    pour("early","GND",0,2,2,42,34),pour("direct","SIG",1,15,8,58,31),
    pour("independent","ISOLATED",2,75,4,89,33)];
}
const packed = regions => regions.map(row=>[row.polygon,row.layer,row.net,row.data,row.count,row.arcs||null]);

async function main() {
  const project = Waffle.project("Native Save copper"), a = project.documents.find(row=>row.kind==="pcb"), b = Waffle.sheet("pcb","Second");
  project.documents.push(b);
  board(a,"First");board(b,"Second");
  WaffleSignals.attach(project);
  for (const doc of [a,b]) P.apply(doc,defs,{project,reuse:false});
  const initial = M.fromEditor(project,{entryDocument:a.id}), byPath = new Map(initial.files.map(m=>[m.path,m.file]));
  const aPath = M.manifest(initial.manifest).members.find(m=>m.id===a.id).path;
  const initialA = byPath.get(aPath), extension = {text:"Retain this native record field"};
  byPath.set(aPath,F.applyDelta(initialA,{put:[{...initialA.get("First-direct"),"x-qa":extension}]}).file);
  const storage = WaffleBrowserProject.create(initial.manifestPath,new Map([...byPath].map(([name,file])=>[name,F.serialize(file)])));
  const engine = WaffleFolderProjectEngine.create(), commits = [];
  let barrier;
  const host = {...storage.host,async folderCommit(request) {
    commits.push(request.plan.map(row=>row.path));
    if (barrier) {barrier.enter();await barrier.release;}
    return storage.host.folderCommit(request);
  }};
  const session = await WaffleFolderProject.open(storage,{host,workerFactory:()=>({
    run:(op,message,read,readBatch)=>engine.run({op,...message,read,readBatch}),close(){}
  })});
  async function bytes(id) {
    const {lease} = await host.folderReadLease({grant:storage.grant});
    try {
      const ref = session.getDocumentRef(id);
      const {files:[file]} = await host.folderRead({grant:storage.grant,lease,paths:[ref.path]});
      return file.bytes;
    } finally {await host.folderRelease({grant:storage.grant,lease});}
  }
  function edit(doc, gap) {
    const early = doc.items.find(row=>row.id===doc.name+"-early");
    early.reliefAirGap = gap;
    session.record([{id:doc.id,kind:"pcb",put:[JSON.stringify(early)]}]);
    P.apply(doc,defs,{project:session.project,derived:true,reuse:false});
    assert.deepEqual(P.stale(doc,defs,{project:session.project}),[]);
  }
  function checkSaved(data, doc, gap, expected, stale = []) {
    const file = M.parse(data);
    const saved = M.document(file,{name:doc.name});
    assert.equal(saved.items.find(row=>row.id===doc.name+"-early").reliefAirGap,gap);
    assert.deepEqual(packed(saved.pcbDrawing.pours),expected,"the raw disk contour belongs to this save");
    assert.deepEqual(P.stale(saved,defs,{project:session.project}),stale);
    assert.equal(saved.items.filter(row=>row.copperBasis).length,3-stale.length);
    if (doc.id === a.id) assert.deepEqual(file.get("First-direct")["x-qa"],extension);
  }
  try {
    await session.ensureDocument(b.id,{purpose:"test"});
    const one = session.loadedDocument(a.id), two = session.loadedDocument(b.id), oldTwo = await bytes(two.id);
    edit(one,.85);edit(two,.80);
    const first = packed(one.pcbDrawing.pours);
    let enter, release;
    const entered = new Promise(resolve=>{enter=resolve;});
    barrier = {enter,release:new Promise(resolve=>{release=resolve;})};
    const saving = session.save({documentId:one.id});
    await Promise.race([entered,saving.then(()=>{throw Error("Expected an active PCB write.");})]);
    try {edit(one,.95);} finally {release();barrier=null;}
    assert.equal((await saving).saved,true);
    checkSaved(await bytes(one.id),one,.85,first);
    assert.deepEqual(await bytes(two.id),oldTwo,"active Save leaves the sibling's physical bytes alone");
    assert.equal(commits[0].length,1);
    assert.equal((await session.save({all:true})).saved,true);
    const finalOne = await bytes(one.id), finalTwo = await bytes(two.id);
    checkSaved(finalOne,one,.95,packed(one.pcbDrawing.pours));
    checkSaved(finalTwo,two,.80,packed(two.pcbDrawing.pours));
    assert.equal(commits[1].length,2);
    const quiet = await session.save({all:true});
    assert.equal(quiet.clean,true);
    assert.equal(commits.length,2);
    assert.deepEqual(await bytes(one.id),finalOne);
    assert.deepEqual(await bytes(two.id),finalTwo);
    const early = one.items.find(row=>row.id==="First-early");
    const independent = one.items.find(row=>row.id==="First-independent");
    early.reliefAirGap = .28;
    independent.reliefAirGap = .75;
    session.record([{id:one.id,kind:"pcb",put:[JSON.stringify(early),JSON.stringify(independent)]}]);
    P.apply(one,defs,{project:session.project,only:["First-early","First-direct"],derived:true,reuse:false});
    const stale = ["First-independent"];
    assert.deepEqual(P.stale(one,defs,{project:session.project}),stale);
    assert.notDeepEqual(packed(M.document(M.parse(finalOne)).pcbDrawing.pours).find(row=>row[0]==="First-direct"),
      packed(one.pcbDrawing.pours).find(row=>row[0]==="First-direct"),"the healthy dependent changed");
    assert.equal((await session.save({documentId:one.id})).saved,true);
    checkSaved(await bytes(one.id),one,.28,packed(one.pcbDrawing.pours),stale);
    const pad = one.items.find(row=>row.id==="First-pad");
    pad.name = "Display only";
    session.record([{id:one.id,kind:"pcb",put:[JSON.stringify(pad)]}]);
    globalThis.WafflePolygonPour = {...P,stale(){assert.fail("an unchanged accepted fill needs no rescan");}};
    try {assert.equal((await session.save({documentId:one.id})).saved,true);}
    finally {globalThis.WafflePolygonPour = P;}
    checkSaved(await bytes(one.id),one,.28,packed(one.pcbDrawing.pours),stale);
    one.grid = .4;
    const {items,...settings} = one; void items;
    session.record([{id:one.id,kind:"pcb",settings}]);
    assert.equal((await session.save({documentId:one.id})).saved,true);
    const afterSettings = await bytes(one.id);
    checkSaved(afterSettings,one,.28,packed(one.pcbDrawing.pours),stale);
    const drawing = M.document(M.parse(afterSettings)).pcbDrawing;
    assert.deepEqual(WaffleCopper.unverified(drawing),stale,"a settings Save retains recorded stale copper");

    // #247 & #717: captureSavedCopper snapshots settings without JSON-stringifying pcbDrawing.pours,
    // keeps full mutation isolation during an in-flight save, and skips unchanged copperRegion rows
    // even when live bounds differ by sub-nanometer rounding noise.
    one.items.push({id:"First-via-arc",kind:"via",net:"SIG",layer:"Multi",x:20.25,y:15.75,diameter:1.6,drill:0.8});
    session.record([{id:one.id,kind:"pcb",put:[JSON.stringify(one.items.at(-1))]}]);
    P.apply(one,defs,{project:session.project,derived:true,reuse:false});
    assert.ok(one.pcbDrawing.pours.some(r => r.arcs?.length >= 5),"repoured board carries true arcs");
    const snapExpected = packed(one.pcbDrawing.pours).map(row => row.map(x => Array.isArray(x) ? x.slice() : x));
    const pourDataStrings = new Set(one.pcbDrawing.pours.map(r => r.data));
    const origStringify = JSON.stringify;
    let stringifiedPours = false;
    JSON.stringify = function(value, ...rest) {
      if (value === one.pcbDrawing?.pours || (value && typeof value === "object" && (value.pours === one.pcbDrawing?.pours || pourDataStrings.has(value.data))))
        stringifiedPours = true;
      return origStringify.call(this, value, ...rest);
    };
    let isoEnter, isoRelease;
    const isoEntered = new Promise(resolve => { isoEnter = resolve; });
    barrier = {enter: isoEnter, release: new Promise(resolve => { isoRelease = resolve; })};
    let isoSaving;
    try {
      isoSaving = session.save({documentId:one.id});
      await Promise.race([isoEntered, isoSaving.then(() => { throw Error("Expected an active PCB write."); })]);
    } finally { JSON.stringify = origStringify; }
    assert.equal(stringifiedPours, false, "captureSavedCopper must not JSON.stringify pcbDrawing.pours (#247)");
    // Mutate every mutable field on live one.pcbDrawing while the save is in flight, then verify the saved
    // file matches the pre-mutation snapshot byte for byte.
    const savedRegions = one.pcbDrawing.pours, savedNet = savedRegions[0].net;
    const savedBound0 = savedRegions[0].bounds?.[0], savedArc0 = savedRegions.find(r => r.arcs?.length)?.arcs?.[0];
    const arcRegion = savedRegions.find(r => r.arcs?.length);
    try {
      savedRegions[0].net = "MUTATED_IN_FLIGHT";
      if (savedRegions[0].bounds) savedRegions[0].bounds[0] = -9999;
      if (arcRegion?.arcs) arcRegion.arcs[0] = 99999;
      savedRegions.push({...savedRegions[0], net: "EXTRA_IN_FLIGHT"});
      one.pcbDrawing.annotations = {...one.pcbDrawing.annotations, inFlight: "mutated"};
      one.grid = 9.99;
    } finally { isoRelease(); barrier = null; }
    assert.equal((await isoSaving).saved, true);
    const isoSaved = M.document(M.parse(await bytes(one.id)), {name: one.name});
    assert.deepEqual(packed(isoSaved.pcbDrawing.pours), snapExpected, "in-flight mutations to pours/arcs/net do not leak into saved copper");
    assert.equal(isoSaved.grid, 0.4, "in-flight mutation to grid does not leak into saved settings");
    assert.equal(isoSaved.pcbDrawing.annotations?.inFlight, undefined, "in-flight mutation to annotations does not leak");
    // Restore live mutations, inject sub-nanometer noise into bounds, save a settings-only edit,
    // and verify unchanged copperRegion rows are not rewritten.
    savedRegions.pop();
    savedRegions[0].net = savedNet;
    if (savedRegions[0].bounds) savedRegions[0].bounds[0] = savedBound0 + 1e-10;
    if (arcRegion?.arcs) arcRegion.arcs[0] = savedArc0;
    delete one.pcbDrawing.annotations.inFlight;
    one.grid = 0.5;
    const {items: _items2, ...settings2} = one; void _items2;
    session.record([{id:one.id,kind:"pcb",settings:settings2}]);
    const beforeGridBytes = await bytes(one.id);
    assert.equal((await session.save({documentId:one.id})).saved, true);
    const afterGridBytes = await bytes(one.id);
    const beforeLines = new TextDecoder().decode(beforeGridBytes).trimEnd().split("\n");
    const afterLines = new TextDecoder().decode(afterGridBytes).trimEnd().split("\n");
    const changedLines = afterLines.filter((line, idx) => line !== beforeLines[idx]);
    assert.equal(changedLines.length, 1, "settings save with sub-nm bounds noise rewrites only documentSettings, not copperRegion rows");
    assert.equal(JSON.parse(changedLines[0]).kind, "documentSettings");
    // Non-array pcbDrawing.pours (e.g. null) is preserved verbatim by snapshotBoardSettings, matching JSON clone.
    one.pcbDrawing = {...one.pcbDrawing, pours: null, unverified: ["First-early"]};
    one.grid = 0.6;
    const {items: _items3, ...settings3} = one; void _items3;
    session.record([{id:one.id,kind:"pcb",settings:settings3}]);
    assert.equal((await session.save({documentId:one.id})).saved, true);
    const nullPoursSaved = M.document(M.parse(await bytes(one.id)), {name: one.name});
    assert.equal(nullPoursSaved.pcbDrawing.pours, null, "pours: null is preserved through captureSavedCopper");
    console.log("Native pour Save retains a coherent revision, writes only selected boards, and keeps quiet saves byte-identical.");
  } finally {await session.close();}
}
require("../support/async-suite.cjs")(main);
