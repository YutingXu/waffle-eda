"use strict";

const assert=require("node:assert/strict");
const messages=[];
let clock=0, onRun=null, onPost=null, terminated=0, held=null; // held: the replies wait here while it is a list
// The wait before unused workers are let go (holdings-host.js) is held here and run by hand: {fn, ms} while it is set.
const wait=globalThis.setTimeout, stop=globalThis.clearTimeout;
let idleWait=null;
globalThis.setTimeout=(fn,ms,...rest)=>ms>20000 && ms<=30000 ? idleWait={fn,ms} : wait(fn,ms,...rest);
globalThis.clearTimeout=timer=>{if (timer && timer===idleWait) idleWait=null;else stop(timer);};
const elapse=()=>{const held=idleWait;idleWait=null;clock+=30000;held?.fn();};
const shown=(listeners,project={})=>{WaffleHoldings.shown(project);listeners.replace();};   // as the editor shows another project
Object.defineProperty(globalThis,"performance",{configurable:true,value:{now:()=>clock+=4}});
globalThis.WaffleWorkerPool={start: file => WaffleWorkerPool.script(file), script() {
  return {terminate() {terminated++;},postMessage(packet) {
    messages.push(packet);
    onPost?.(packet);
    if (packet.type==="run" && onRun) {const change=onRun;onRun=null;change();}
    if (packet.type!=="run") return;
    const reply=error=>this.onmessage({data:{
      type:"result",id:packet.id,generation:packet.generation,...error,
      result:packet.operation==="query-warm" ? {documentId:packet.args?.documentId,warmed:packet.args?.kinds || ["part","net"]} : packet.generation
    }});
    if (held) held.push(reply); else Promise.resolve().then(()=>reply());
  }};
}};
const stamp={floor:0,assembly:7,pours:2,outer:1,items:1};
globalThis.WaffleJournal={projectDocumentVersions:project=>project.documents.map(()=>({...stamp}))};
require("../../app/kernel/runtime/project-session.js");
require("../../app/shell/loader-workers/job-host.js");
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
    const S=globalThis.WaffleJournal, moved=host();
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
  // A drag moves objects before any edit does. An answer about the design as it was sent stands for a caller that keeps it for
  // the drop (inDrag), and only for that one; the design is not read again during the drag, for nobody.
  for (const inDrag of [true, undefined]) {
    const h=host(), ask=()=>WaffleDesignWorker.run(h,"schematic-live",{},{inDrag});
    let dragging=false;
    h.drag=()=>dragging ? {before:{}} : null;
    await ask();
    messages.length=0;onRun=()=>{dragging=true;};
    assert.equal(await stopped(ask()),inDrag ? null : "AbortError","an answer that comes in the drag");
    assert.equal(await stopped(ask()),"AbortError","no request starts in a drag");
    dragging=false;h.revision=()=>2;messages.length=0;
    const seeding=stopped(ask());dragging=true;
    assert.equal(await seeding,"AbortError","a drag that begins while the design is sent stops it");
    assert.ok(!messages.some(m=>m.type==="run"));
    dragging=false;messages.length=0;
  }
  // A caller that knows what its request reads (stands) decides alone: an edit of something else, or a drag, leaves the
  // answer. A copy of the design that such an edit cut short is sent again.
  {
    const h=host(), heard=[];
    let rev=1, reads=1, at;
    h.revision=()=>rev;h.on=(name,fn)=>{if (name==="change") heard.push(fn);};
    const change=()=>{rev++;for (const fn of heard) fn({});};
    const ask=()=>{at=reads;return stopped(WaffleDesignWorker.run(h,"schematic-live",{},{stands:()=>reads===at}));};
    await ask();
    messages.length=0;onRun=change;
    assert.equal(await ask(),null,"an edit of what it does not read");
    assert.deepEqual(messages.map(m=>m.type),["run"],"asked once");
    messages.length=0;onRun=()=>{h.drag=()=>({before:{}});};
    assert.equal(await ask(),null,"a drag");
    h.drag=undefined;messages.length=0;rev++;
    const seeding=ask();change();
    assert.equal(await seeding,null);
    assert.equal(messages.filter(m=>m.type==="run").length,1);
    onRun=()=>{reads++;change();};
    assert.equal(await ask(),"AbortError","an edit of what it reads");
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
    elapse();   // (those of the hosts above)
    const h=host();
    await run(h);
    messages.length=0;terminated=0;
    assert.ok(idleWait,"somebody waits");
    const again=run(h);
    elapse();
    assert.equal(terminated,0,"one that was asked something stays");
    await again;
    assert.deepEqual(messages.map(m=>m.type),["run"]);
    clock+=20000;
    await run(h);
    clock+=20000;WaffleHoldings.look(clock);
    assert.equal(terminated,0,"the time counts from the last request");
    messages.length=0;
    elapse();
    assert.equal(terminated,1);
    messages.length=0;
    await run(h);
    assert.deepEqual([...new Set(messages.map(m=>m.type))],["begin","document","items","commit","run"]);
    // The time starts with the last of several requests. Another project shown lets go at once.
    const gone=new AbortController(), cancelled=stopped(run(h,gone)), kept=run(h);
    gone.abort();
    await kept;
    assert.equal(await cancelled,"AbortError");
    const listeners={}, replaced=Object.assign(host(),{on:(name,fn)=>{listeners[name]=fn;}});
    const lost=stopped(run(replaced));
    shown(listeners,h.project());
    assert.equal(await lost,"AbortError");
    await run(replaced);
    terminated=0;
    shown(listeners,h.project());
    assert.equal(terminated,1);
    assert.deepEqual(WaffleHoldings.list().map(x=>x.id),["design-worker"],"that of the project shown stays");
    // A palette warm that waits for its delay keeps the worker it is about to use.
    terminated=0;
    const doc=Object.assign(h.project().documents[0],{kind:"pcb"});
    h.doc=()=>doc;
    WaffleDesignWorker.warm(h,"doc",{delayMs:5000});
    elapse();
    assert.equal(terminated,0);
    assert.ok(idleWait,"somebody waits still");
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
    elapse();
    assert.equal(await run(h),first,"also after a worker that never had the whole design");
    elapse();revision=2;
    const second=await run(h);
    assert.ok(second>first);
    elapse();shown(listeners);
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
    const stub=globalThis.WaffleJournal;
    globalThis.WaffleJournal=undefined;
    for (const name of ["model","sch-objects","hierarchy","undo-store"]) require(require("../support/app-source-paths.cjs").appFile(name+".js"));
    const U=globalThis.WaffleUndoStore, J = globalThis.WaffleJournal, opened=()=>{
      const project=Waffle.project("Opened"), doc=project.documents[0];
      for (let i=0;i<200;i++) doc.items.push({id:"label"+i,kind:"text",text:"A",x:i,y:0});
      U.reset(project);
      let revision=1;
      return {doc,project:()=>project,revision:()=>revision,edited:()=>revision++};
    };
    const h=opened();
    assert.ok(J.isCleanFolder(h.project()));
    await run(h);
    messages.length=0;
    const item=h.doc.items[3], before=U.mark(h.project());
    item.text="B";U.checkpoint([],[],before);J.record(h.project(),{doc:h.doc,items:[item]});h.edited();
    await run(h);
    assert.deepEqual(messages.map(m=>m.type),["begin","updates","commit","run"]);
    assert.deepEqual(messages[1].rows.map(([id,row])=>[id,row.text]),[["label3","B"]]);
    const other=opened();
    await run(other);
    messages.length=0;
    other.doc.items[5].text="C";J.touch();U.mark(other.project());other.edited();
    await run(other);
    assert.deepEqual([...new Set(messages.map(m=>m.type))],["begin","document","items","commit","run"]);
    // An object added and taken away between two requests never reached the worker, before or after the baseline: no
    // removal is sent for it. One the worker has is removed.
    for (const baseline of [false,true]) {
      const h=opened(), project=h.project(), past=[], ahead=[];
      if (baseline) J.sync(project);
      await run(h);
      messages.length=0;
      const added={id:"added",kind:"text",text:"N",x:1,y:1}, mark=U.mark(project);
      h.doc.items.push(added);U.checkpoint(past,ahead,mark);J.record(project,{doc:h.doc,items:[added]});h.edited();
      U.jump(past,ahead,U.mark(project),-1);h.edited();
      assert.equal(h.doc.items.length,200);
      await run(h);
      assert.deepEqual(messages.map(m=>m.type),["begin","commit","run"]);
      messages.length=0;
      const [gone]=h.doc.items, from=U.mark(project);
      h.doc.items.splice(0,1);U.checkpoint(past,ahead,from);J.record(project,{doc:h.doc,items:[gone]});h.edited();
      await run(h);
      assert.deepEqual(messages[1].rows,[["label0",null]]);
    }
    // What an unedited folder loads into its project without a record goes with the first edit.
    const loaded=opened();
    await run(loaded);
    loaded.project().revisionStore={chunk:"text"};
    messages.length=0;
    const row=loaded.doc.items[0], start=U.mark(loaded.project());
    row.text="D";U.checkpoint([],[],start);J.record(loaded.project(),{doc:loaded.doc,items:[row]});loaded.edited();
    await run(loaded);
    assert.deepEqual(messages.map(m=>m.type),["begin","updates","commit","run"]);
    assert.deepEqual(messages[0].fields.revisionStore,{chunk:"text"});
    // A refill that lands: a request that reads no poured copper goes on, one that may read it is cancelled as by an
    // edit, and neither misses an edit that the refill's own record brings into the journal.
    {
      const listeners=[], project=Waffle.project("Poured"), [sheet,board]=project.documents;
      for (let i=0;i<300;i++) sheet.items.push({id:"label"+i,kind:"text",text:"A",x:i,y:0});
      const region=name=>({net:name,layer:"Top",polygon:"p",data:name});
      board.pcbDrawing={annotations:{},pours:["a","b","c"].map(region),pourSignatures:{p:"0"}};
      let revision=1, authored=1;
      const h={project:()=>project,revision:()=>revision,authoredRevision:()=>authored,on:(name,fn)=>{if (name==="change") listeners.push(fn);}};
      U.reset(project);J.sync(project);
      const land=pours=>{
        board.pcbDrawing.pours=pours;board.pcbDrawing.pourSignatures={p:String(++revision)};
        J.record(project,{doc:board,items:[],fields:["pcbDrawing","sourcePourSignature"]});
        for (const fn of listeners) fn({source:"pours"});
      };
      const refill=()=>land([board.pcbDrawing.pours.at(-1),region("n"+revision)]);
      const change=text=>{sheet.items[0].text=text;J.touch(project);J.sync(project);};
      const edit=text=>{change(text);revision++;authored++;for (const fn of listeners) fn({});};
      const ask=(operation,o)=>WaffleDesignWorker.run(h,operation,{docId:sheet.id},o), types=()=>messages.map(m=>m.type);
      // What the worker holds of the board's regions after these messages (design-worker.js refield).
      let regions=[];
      const receive=()=>{
        for (const m of messages.splice(0)) {
          if (m.type==="document" && m.fields.kind==="pcb") regions=m.fields.pcbDrawing.pours.map(r=>r.net);
          if (m.type==="fields" && m.regions) {let k=0;const old=regions;regions=Array.from(m.regions.keep,at=>at<0 ? m.regions.fresh[k++].net : old[at]);}
        }
      };
      messages.length=0;
      const first=await ask("schematic-live");receive();
      for (const operation of ["schematic-live","schematic-insights","eco-compare"]) {
        onRun=()=>{refill();refill();refill();};
        assert.equal(await stopped(ask(operation)),null,operation+" goes on over three refills");
        assert.deepEqual(types(),["run"],"asked once, of the copy the worker has");messages.length=0;
        onRun=()=>edit(operation);
        assert.equal(await stopped(ask(operation)),"AbortError","an edit cancels it");
        onRun=()=>{refill();edit(operation+" 2");refill();};
        assert.equal(await stopped(ask(operation)),"AbortError","also one between two refills");
        onRun=()=>{sheet.items[1].text=operation;J.touch(project);J.sync(project);refill();};
        assert.equal(await stopped(ask(operation)),"AbortError","and one nobody announced");
        messages.length=0;
        assert.equal(await stopped(ask(operation)),null);
        assert.equal(messages.find(m=>m.type==="updates")?.rows[0][1].text,operation,"the next request reads it");
        messages.length=0;
      }
      held=[];
      const followed=ask("schematic-nets",{isCurrent:(at=>()=>revision===at)(revision)});
      while (!held.length) await new Promise(resolve=>wait(resolve,0));
      refill();
      assert.equal(await stopped(followed),"AbortError","a caller that follows the revision itself is told at once");
      held=null;
      for (const operation of ["query-search","find-search","pcb-creepage-evidence"]) {
        onRun=refill;
        assert.equal(await stopped(ask(operation)),"AbortError",operation+" may read copper");
      }
      messages.length=0;
      assert.ok(await ask("query-search")>first,"and reads the newest");
      assert.ok(types().includes("fields"));
      // A copy is sent in slices: copper that lands between two of them neither stops it nor is lost.
      for (const type of ["begin","document","fields"]) {
        if (type==="fields") {board.grid=.5;J.record(project);revision++;authored++;}
        else {U.reset();elapse();regions=[];J.sync(project);}
        messages.length=0;
        let landed=0;
        onPost=m=>{if (m.type===type && (type!=="document" || m.fields.kind==="pcb")) {onPost=null;landed++;refill();}};
        assert.equal(await stopped(ask("schematic-live")),null);
        assert.equal(landed,1);
        assert.equal(types().filter(type=>type==="begin").length,1);
        await ask("query-search");receive();
        assert.deepEqual(regions,board.pcbDrawing.pours.map(r=>r.net),"the worker has the board's own regions: "+type);
      }
      // A refill that names nothing (an imported pour's hatch tracks leave the board's objects in place) and waits to be
      // recorded, between two messages of the copy: the rows move under it, so the copy is dropped and sent again.
      for (const operation of ["schematic-live","eco-compare"]) for (const [recorded,waiting] of [[false],[true],[false,true]]) {
        for (let i=0;i<400;i++) board.items.push({id:operation+recorded+i,kind:"track",layer:"Top",net:"N",width:1,points:[[i,0],[i,1]],...(i%2 && i<200 && {sourcePour:"p"})});
        U.reset();elapse();J.sync(project);
        if (waiting) J.touch(project,undefined); // (one before it waits too: two unknown states are not the same state)
        let sent=0,held=null,next=null;
        onPost=m=>{
          if (m.type==="begin" || m.type==="discard") next=null;
          if (m.type==="document" && m.fields.kind==="pcb") next=[];
          if (m.type==="commit") held=next || held;
          if (m.type!=="items" || m.index!==project.documents.indexOf(board)) return;
          next.push(...m.rows.map(row=>row.id));
          if (++sent!==2) return;
          board.items=Object.assign(board.items,{length:board.items.filter(i=>i.sourcePour==null).reduce((n,i)=>(board.items[n]=i,n+1),0)});
          board.pcbDrawing.pours=[region("whole")];revision++;J.touch(project,undefined);
          for (const fn of listeners) fn({source:"pours"});
          if (recorded) J.sync(project);
        };
        assert.equal(await stopped(ask(operation)),"AbortError",operation+" does not go on over changes nobody named");
        assert.equal(held,null,"nor is the copy committed");
        J.sync(project);
        assert.equal(await stopped(ask(operation)),null);onPost=null;
        assert.deepEqual(held,board.items.map(i=>i.id),"the next copy has every object");
      }
      U.reset();elapse();J.sync(project);await ask("schematic-live");
      // Newer copper sent for a search stops what the worker runs: that is asked again, once.
      messages.length=0;held=[];
      const settle=async()=>{for (let i=0;i<40;i++) await new Promise(resolve=>wait(resolve,0));};
      const check=ask("schematic-live");
      await settle();refill();
      const search=ask("query-search");
      await settle();
      assert.deepEqual(types(),["run","begin","fields","commit","run"]);
      const [checked,searched]=held.splice(0);
      checked({result:undefined,error:"The design request was cancelled.",name:"AbortError"});searched();
      await settle();
      assert.equal(messages.at(-1).operation,"schematic-live");
      assert.equal(messages.at(-1).generation,await search);
      for (const reply of held.splice(0)) reply();
      assert.equal(await check,await search);
      // One that joins a copy another request is being sent follows it when a search needs newer copper.
      edit("joined");
      const joined=ask("schematic-live");refill();
      const later=ask("query-search"), both=ask("schematic-insights");
      await settle();
      for (const reply of held.splice(0)) reply();
      held=null;
      assert.equal(await joined,await later);assert.equal(await both,await later);
    }
    U.reset();
    globalThis.WaffleJournal=stub;
  }
  console.log("PASS design worker discards unused cold streams and shares its seed with a newer live requester");
});
