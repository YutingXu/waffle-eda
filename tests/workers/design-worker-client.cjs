"use strict";

const assert=require("node:assert/strict");
const messages=[];
let clock=0, onRun=null, terminated=0;
// The client's wait before it lets an unused worker go is held here and run by hand: {fn, ms} while it is set.
const wait=globalThis.setTimeout, stop=globalThis.clearTimeout;
let idleWait=null;
globalThis.setTimeout=(fn,ms,...rest)=>ms===30000 ? idleWait={fn,ms} : wait(fn,ms,...rest);
globalThis.clearTimeout=timer=>{if (timer && timer===idleWait) idleWait=null;else stop(timer);};
const elapse=()=>{const {fn}=idleWait;idleWait=null;fn();};
Object.defineProperty(globalThis,"performance",{configurable:true,value:{now:()=>clock+=4}});
globalThis.WaffleWorkerPool={script() {
  return {terminate() {terminated++;},postMessage(packet) {
    messages.push(packet);
    if (packet.type==="run" && onRun) {const change=onRun;onRun=null;change();}
    if (packet.type==="run") Promise.resolve().then(()=>this.onmessage({data:{
      type:"result",id:packet.id,generation:packet.generation,
      result:packet.operation==="query-warm" ? {documentId:packet.args?.documentId,warmed:packet.args?.kinds || ["part","net"]} : packet.generation
    }}));
  }};
}};
const stamp={floor:0,assembly:7,pours:2,outer:1,items:1};
globalThis.WaffleUndoStore={projectDocumentVersions:project=>project.documents.map(()=>({...stamp}))};
require("../../app/shell/loader-workers/design-worker-client.js");

function host() {
  const project={library:[],documents:[{id:"doc",items:Array.from({length:512},(_,i)=>({id:String(i)}))}]};
  return {revision:()=>1,project:()=>project};
}
const stopped=request=>request.then(()=>null,error=>error.name);
const run=(h,controller)=>WaffleDesignWorker.run(h,"find-search",{}, {signal:controller?.signal});

require("../support/async-suite.cjs")(async()=>{
  const abandoned=host(), first=new AbortController();
  const pending=stopped(run(abandoned,first));
  assert.deepEqual(messages.map(m=>m.type),["begin"]);
  first.abort();
  assert.equal(await pending,"AbortError");
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(messages[1]?.generation,messages[0].generation);
  assert.deepEqual(messages.splice(0).map(m=>m.type),["begin","discard"]);

  const kept=host(), old=new AbortController();
  const superseded=stopped(run(kept,old));
  old.abort();
  const latest=run(kept);
  assert.equal(await superseded,"AbortError");
  assert.equal(await latest,1);
  assert.deepEqual(messages.filter(m=>["begin","discard","commit","run"].includes(m.type)).map(m=>m.type),
    ["begin","commit","run"]);
  const begin=messages.find(m=>m.type==="begin"), document=messages.find(m=>m.type==="document");
  assert.equal(begin.assembly,7);
  assert.equal(Object.hasOwn(begin,"stamps"),false);
  assert.equal(document.pours,2);
  messages.length=0;
  assert.equal(await run(kept),1);
  assert.deepEqual(messages.map(m=>m.type),["run"]);
  // A refill replaces some poured regions and no object: the worker is sent the board's fields and
  // the new regions only. No region's copper is read or sent: no reader of the mirror decodes it.
  let reads=0;
  const region=name=>Object.defineProperty({net:name},"data",{enumerable:true,get() {reads++;return "copper of "+name;}});
  const poured=host(), board=poured.project().documents[0], [a,b,c]=["a","b","c"].map(region);
  let revision=1;
  poured.revision=()=>revision;
  board.pcbDrawing={pours:[a,b,c],pourSignatures:{p:"s1"}};
  await run(poured);
  // A stand-in for the structured clone postMessage makes.
  const posted=type=>JSON.parse(JSON.stringify(messages.filter(m=>m.type===type)));
  assert.deepEqual(posted("document")[0].fields.pcbDrawing.pours,[{net:"a",data:null},{net:"b",data:null},{net:"c",data:null}]);
  assert.equal(board.pcbDrawing.pours[0],a,"the board keeps its own regions");
  assert.equal(reads,0);
  messages.length=0;reads=0;
  const b2=region("b2"), d=region("d");
  board.pcbDrawing={pours:[c,b2,a,d],pourSignatures:{p:"s2"}};
  stamp.pours=3;revision=2;
  await run(poured);
  assert.deepEqual(messages.map(m=>m.type),["begin","fields","commit","run"],"no object is sent again");
  const [fields]=posted("fields");
  assert.equal(reads,0,"no copper is read");
  assert.equal(fields.pours,3);
  assert.deepEqual(Object.values(fields.regions.keep),[2,-1,0,-1],"kept regions are named by their place in the last stream");
  assert.deepEqual(fields.regions.fresh,[{net:"b2",data:null},{net:"d",data:null}]);
  assert.deepEqual(fields.fields.pcbDrawing,{pours:null,pourSignatures:{p:"s2"}});
  assert.equal(Object.hasOwn(fields.fields,"items"),false);
  // The next stream names places in the list just sent.
  messages.length=0;reads=0;
  board.pcbDrawing={pours:[d,c],pourSignatures:{p:"s3"}};
  stamp.pours=4;revision=3;
  await run(poured);
  assert.deepEqual(Object.values(posted("fields")[0].regions.keep),[3,0]);
  assert.equal(reads,0);
  // A board setting changes (outer): the fields again, every region kept.
  messages.length=0;
  board.grid=.5;stamp.outer=2;revision=4;
  await run(poured);
  assert.deepEqual(messages.map(m=>m.type),["begin","fields","commit","run"]);
  assert.deepEqual(Object.values(posted("fields")[0].regions.keep),[0,1]);
  assert.equal(posted("fields")[0].fields.grid,.5);
  assert.equal(reads,0);
  // A board the worker does not hold yet is still sent whole.
  messages.length=0;
  poured.project().documents[0]={...board};revision=5;
  await run(poured);
  assert.deepEqual([...new Set(messages.map(m=>m.type))],["begin","document","items","commit","run"]);
  // The journal takes a record without an editor edit while a request runs: no change event follows, so the
  // request is asked again as things are now, once per record. An edit still cancels it, and so does its caller.
  {
    const S=globalThis.WaffleUndoStore, moved=host();
    let recorded=1, rev=1, wanted=true;
    S.recordedVersion=()=>recorded;moved.revision=()=>rev;
    const ask=()=>WaffleDesignWorker.run(moved,"find-search",{},{isCurrent:()=>wanted});
    const sent=change=>{messages.length=0;onRun=change;return stopped(ask());};
    await ask();
    assert.equal(await sent(()=>recorded++),null,"a journal record does not lose the request");
    assert.deepEqual(messages.map(m=>m.type),["run","cancel","begin","commit","run"]);
    messages.length=0;
    const seeding=stopped(ask());recorded++;
    assert.equal(await seeding,null,"nor one that comes while the mirror is brought up to date");
    assert.equal(await sent(()=>rev++),"AbortError","an edit cancels it");
    assert.equal(await sent(()=>{recorded++;wanted=false;}),"AbortError","a caller that moved on is not answered");
    delete S.recordedVersion;
  }
  // Lazy per-document query-warm: warms only the opened sheet/PCB, deduplicates revisits, cancels on switch/edit.
  {
    const listeners = new Map();
    const emit = (ev, detail) => { for (const fn of listeners.get(ev) || []) fn(detail); };
    const sch = {id:"sch1", kind:"schematic", items:[{id:"p1", kind:"part", ref:"R1"}]};
    const pcb = {id:"pcb1", kind:"pcb", items:[{id:"p2", kind:"part", ref:"R1"}]};
    const panel = {id:"pan1", kind:"panel", items:[{id:"x1"}]};
    // A warm posts its run after the delay and the streamed seed, which JavaScriptCore's polled timers
    // can take longer than a fixed wait to reach: wait for the run, then for the reply.
    const warmed = async () => {
      for (const end = Date.now() + 2000; Date.now() < end && !messages.some(m => m.type === "run");) await new Promise(r => setTimeout(r, 5));
      await new Promise(r => setTimeout(r, 35));
    };
    let activeDoc = sch, rev = 1, dragging = false;
    const project = {library:[], documents:[sch, pcb, panel]};
    const h = {
      revision: () => rev,
      project: () => project,
      doc: () => activeDoc,
      drag: () => dragging ? {before: true} : null,
      on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); }
    };
    messages.length = 0;
    // Skips panel documents.
    activeDoc = panel;
    WaffleDesignWorker.warm(h, undefined, {delayMs: 5});
    await new Promise(r => setTimeout(r, 25));
    assert.equal(messages.filter(m => m.type === "run").length, 0, "panel docs are not warmed");
    // Skips during active drag.
    activeDoc = sch; dragging = true;
    WaffleDesignWorker.warm(h, undefined, {delayMs: 5});
    await new Promise(r => setTimeout(r, 25));
    assert.equal(messages.filter(m => m.type === "run").length, 0, "active drags skip warm");
    // Warms schematic sheet with only part + net partitions.
    dragging = false;
    WaffleDesignWorker.warm(h, undefined, {delayMs: 5});
    await warmed();
    let runs = messages.filter(m => m.type === "run");
    assert.equal(runs.length, 1);
    assert.equal(runs[0].operation, "query-warm");
    assert.equal(runs[0].args.documentId, "sch1");
    assert.deepEqual(runs[0].args.kinds, ["part", "net"]);
    // Switching to PCB warms PCB separately, then returning to unchanged sheet hits warmed cache (no extra run).
    messages.length = 0;
    activeDoc = pcb; emit("document");
    WaffleDesignWorker.warm(h, undefined, {delayMs: 5});
    await warmed();
    runs = messages.filter(m => m.type === "run");
    assert.equal(runs.length, 1);
    assert.equal(runs[0].args.documentId, "pcb1");
    messages.length = 0;
    activeDoc = sch; emit("document");
    WaffleDesignWorker.warm(h, undefined, {delayMs: 5});
    await new Promise(r => setTimeout(r, 35));
    assert.equal(messages.filter(m => m.type === "run").length, 0, "revisiting unchanged sheet skips duplicate warm");
    // Cancels pending timer on document switch before firing.
    messages.length = 0;
    rev = 2; emit("change");
    WaffleDesignWorker.warm(h, undefined, {delayMs: 30});
    emit("document");
    await new Promise(r => setTimeout(r, 50));
    assert.equal(messages.filter(m => m.type === "run").length, 0, "document switch cancels pending warm");
    // Explicit cancelWarm cancels pending timer; duplicate warm for same key does not restart/duplicate.
    messages.length = 0;
    WaffleDesignWorker.warm(h, sch.id, {delayMs: 30});
    WaffleDesignWorker.cancelWarm(h);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(messages.filter(m => m.type === "run").length, 0, "cancelWarm cancels pending warm");
    WaffleDesignWorker.warm(h, sch.id, {delayMs: 10});
    WaffleDesignWorker.warm(h, sch.id, {delayMs: 10});
    await warmed();
    runs = messages.filter(m => m.type === "run");
    assert.equal(runs.length, 1, "duplicate warm for same key runs once");
    assert.equal(runs[0].coalesce, true);
  }
  // A worker nobody has asked for 30 s is let go with its copy of the design; the next request sends it all again.
  {
    const h=host();
    await run(h);
    messages.length=0;terminated=0;
    assert.ok(idleWait,"the wait starts when the last request ends");
    const again=run(h);
    assert.equal(idleWait,null,"a request ends the wait");
    await again;
    assert.deepEqual(messages.map(m=>m.type),["run"]);
    elapse();
    assert.equal(terminated,1);
    messages.length=0;
    await run(h);
    assert.deepEqual([...new Set(messages.map(m=>m.type))],["begin","document","items","commit","run"]);
    // The wait starts with the last of several requests, and not for a worker that is already gone.
    const gone=new AbortController(), cancelled=stopped(run(h,gone)), kept=run(h);
    gone.abort();
    assert.equal(idleWait,null);
    await kept;
    assert.equal(await cancelled,"AbortError");
    assert.ok(idleWait);
    const listeners={}, replaced=Object.assign(host(),{on:(name,fn)=>{listeners[name]=fn;}});
    idleWait=null;
    const lost=stopped(run(replaced));
    listeners.replace();
    assert.equal(await lost,"AbortError");
    assert.equal(idleWait,null);
    await run(replaced);
    listeners.replace();
    assert.equal(idleWait,null,"nor after the project closed");
    await run(h);
    // A palette warm that waits for its delay keeps the worker it is about to use.
    terminated=0;
    const doc=Object.assign(h.project().documents[0],{kind:"pcb"});
    h.doc=()=>doc;
    WaffleDesignWorker.warm(h,"doc",{delayMs:5000});
    elapse();
    assert.equal(terminated,0);
    assert.ok(idleWait,"the wait starts again");
    WaffleDesignWorker.cancelWarm(h);
    elapse();
    assert.equal(terminated,1);
  }
  // The same design keeps its generation when a new worker is sent it, so what a request was told under it (the cursor
  // of a search's next page) still holds; a design that changed meanwhile, or another project's, gets a new one.
  {
    const listeners={}, h=Object.assign(host(),{on:(name,fn)=>{listeners[name]=fn;}});
    let revision=1;
    h.revision=()=>revision;
    const first=await run(h);
    elapse();
    assert.equal(await run(h),first);
    elapse();
    const dropped=new AbortController(), unsent=stopped(run(h,dropped));
    dropped.abort();
    assert.equal(await unsent,"AbortError");
    if (idleWait) elapse();
    assert.equal(await run(h),first,"also after a worker that never had the whole design");
    elapse();revision=2;
    const second=await run(h);
    assert.ok(second>first);
    elapse();listeners.replace();
    assert.ok(await run(h)>second);
    // What is kept for that lets a closed project go. (Node alone can collect at will.)
    const gc=(()=>{try {require("v8").setFlagsFromString("--expose-gc");return require("vm").runInNewContext("gc");} catch {return null;}})();
    if (gc) {
      let open=host().project();
      const closed=new WeakRef(open);
      h.project=()=>open;
      await run(h);elapse();
      open=host().project();listeners.replace();messages.length=0;
      await new Promise(resolve=>wait(resolve,0));
      gc();
      assert.equal(closed.deref(),undefined);
    }
  }
  // A folder opened and not yet edited is sent once: the first edit, which takes the Undo baseline, is followed by the
  // object it changed. A change nobody recorded before that baseline still sends the design again.
  {
    const stub=globalThis.WaffleUndoStore;
    for (const name of ["model","sch-objects","hierarchy","undo-store"]) require(require("../support/app-source-paths.cjs").appFile(name+".js"));
    const U=globalThis.WaffleUndoStore, opened=()=>{
      const project=Waffle.project("Opened"), doc=project.documents[0];
      for (let i=0;i<200;i++) doc.items.push({id:"label"+i,kind:"text",text:"A",x:i,y:0});
      U.reset(project);
      let revision=1;
      return {doc,project:()=>project,revision:()=>revision,edited:()=>revision++};
    };
    const h=opened();
    assert.ok(U.isCleanFolder(h.project()));
    await run(h);
    messages.length=0;
    const item=h.doc.items[3], before=U.mark(h.project());
    item.text="B";U.checkpoint([],[],before);U.record(h.project(),{doc:h.doc,items:[item]});h.edited();
    await run(h);
    assert.deepEqual(messages.map(m=>m.type),["begin","updates","commit","run"]);
    assert.deepEqual(messages[1].rows.map(([id,row])=>[id,row.text]),[["label3","B"]]);
    const other=opened();
    await run(other);
    messages.length=0;
    other.doc.items[5].text="C";U.touch();U.mark(other.project());other.edited();
    await run(other);
    assert.deepEqual([...new Set(messages.map(m=>m.type))],["begin","document","items","commit","run"]);
    // An object added and taken away between two requests never reached the worker, before or after the baseline: no
    // removal is sent for it. One the worker has is removed.
    for (const baseline of [false,true]) {
      const h=opened(), project=h.project(), past=[], ahead=[];
      if (baseline) U.sync(project);
      await run(h);
      messages.length=0;
      const added={id:"added",kind:"text",text:"N",x:1,y:1}, mark=U.mark(project);
      h.doc.items.push(added);U.checkpoint(past,ahead,mark);U.record(project,{doc:h.doc,items:[added]});h.edited();
      U.jump(past,ahead,U.mark(project),-1);h.edited();
      assert.equal(h.doc.items.length,200);
      await run(h);
      assert.deepEqual(messages.map(m=>m.type),["begin","commit","run"]);
      messages.length=0;
      const [gone]=h.doc.items, from=U.mark(project);
      h.doc.items.splice(0,1);U.checkpoint(past,ahead,from);U.record(project,{doc:h.doc,items:[gone]});h.edited();
      await run(h);
      assert.deepEqual(messages[1].rows,[["label0",null]]);
    }
    // What an unedited folder loads into its project without a record goes with the first edit.
    const loaded=opened();
    await run(loaded);
    loaded.project().revisionStore={chunk:"text"};
    messages.length=0;
    const row=loaded.doc.items[0], start=U.mark(loaded.project());
    row.text="D";U.checkpoint([],[],start);U.record(loaded.project(),{doc:loaded.doc,items:[row]});loaded.edited();
    await run(loaded);
    assert.deepEqual(messages.map(m=>m.type),["begin","updates","commit","run"]);
    assert.deepEqual(messages[0].fields.revisionStore,{chunk:"text"});
    U.reset();
    globalThis.WaffleUndoStore=stub;
  }
  console.log("PASS design worker discards unused cold streams and shares its seed with a newer live requester");
});
