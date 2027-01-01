"use strict";
// The time limits of an extension whose calls wait for the end of a held move (issue 915). The time spent waiting does
// not count, and what was left before it is what is left after it. The host's afterWorkspaceGesture is the editor's
// (editor.js), with a move that this suite starts and ends. Extension code runs in a separate realm (extension-realm.js).
const assert=require("node:assert/strict");
const {appFile}=require("../support/app-source-paths.cjs");
for(const m of ["model","parts","spatial","altium-rules","rules","connectivity","zip","keymap","proposal","diff-props","commit","headless-keeper","atrium-api","extension-host-worker","extensions","manifests","project-session"])require(appFile(m+".js"));
require("../support/api-calls.cjs");
const {realmWorker}=require("./extension-realm.js"),X=WaffleExtensions,wait=ms=>new Promise(r=>setTimeout(r,ms)),LIMIT=600;
const project=WaffleParts.example(),current=project.documents.find(d=>d.kind==="pcb").id;
let revision=0,drag=null;
const ends=new Set(),hold=()=>{drag={before:project};},drop=()=>{drag=null;for(const f of [...ends])f();};
const host={project:()=>project,documentId:()=>current,revision:()=>revision,selection:()=>new Set(),select(){},edit(fn){fn();revision++;},amend(fn){fn();revision++;},
  info(){},activate(){},runAction(){},exportFile:()=>true,locate(){},editInProgress:()=>!!drag,
  afterWorkspaceGesture(action){if(!drag)return action();return new Promise(r=>{const end=()=>{ends.delete(end);r();};ends.add(end);}).then(()=>host.afterWorkspaceGesture(action));}};
globalThis.WaffleNavHost={addRenderer:()=>()=>{},invalidate(){}};
const consent=q=>q.kind==="install"?Object.fromEntries(q.permissions.map(p=>[p,true])):q.kind==="write"?"always":q.rows?.map(r=>r.index);
const install=(id,body,timeoutMs=LIMIT,more="")=>X.install({"waffle-extension.json":JSON.stringify({id,name:id,version:"1.0.0",apiVersion:1,main:"main.js",timeoutMs,permissions:["read:project","ui:command","write:edits"],activationEvents:["onCommand:"+id+".go"]}),
  "main.js":`const sleep=ms=>new Promise(r=>setTimeout(r,ms)),burn=ms=>{const t=Date.now();while(Date.now()-t<ms);};exports.activate=api=>{api.commands.register("${id}.go",async()=>{${body}});${more}};`});
const enabled=id=>X.list().find(e=>e.id===id).enabled,settle=run=>run.then(value=>({value}),e=>({error:e.message}));
const EDIT=`api.transaction("Name",tx=>tx.setDocument(${JSON.stringify(current)},{name:"n"+Date.now()}))`,READ="api.project.info()";

const done=(async()=>{
  let silent=null;
  X.attach(host,{createWorker:(...of)=>silent||realmWorker(...of),consent,heartbeatMs:100,cpu:{window:10,budgetMs:900,silenceMs:4000}});
  for(const [kind,call] of [["read",READ],["edit",EDIT]]){
    // Held for longer than the whole limit.
    let id="held."+kind;await install(id,`await ${call};return 1`);
    assert.deepEqual(await settle(X.execute(id+".go")),{value:1});
    hold();let run=settle(X.execute(id+".go"));await wait(LIMIT*2);drop();
    assert.deepEqual(await run,{value:1},kind+" held for twice the limit");
    // Dropped just before the limit would have passed: the rest of the work still has its time. (Three misses disable an extension.)
    id="edge."+kind;await install(id,`await ${call};await sleep(150);return 1`);
    assert.deepEqual(await settle(X.execute(id+".go")),{value:1});
    for(let k=0;k<3;k++){hold();run=settle(X.execute(id+".go"));await wait(LIMIT-60);drop();assert.deepEqual(await run,{value:1},kind+" dropped just before the limit");}
    assert.equal(enabled(id),true);
  }
  // The limit itself stays: work of its own before and after the wait adds up.
  await install("over.time",`if(!warm){warm=true;return 1;}await sleep(350);await ${READ};await sleep(2000);return 1`,LIMIT,"let warm=false;");
  assert.deepEqual(await settle(X.execute("over.time.go")),{value:1});
  hold();let run=settle(X.execute("over.time.go")),settled=false;run.then(()=>{settled=true;});await wait(LIMIT*2);assert.equal(settled,false,"stopped while it waited");
  const from=Date.now();drop();const late=await run,elapsed=Date.now()-from;
  assert.match(late.error||"",/longer than|time/i);assert.ok(elapsed<LIMIT,"the wait gave a new limit: "+elapsed);
  // Only waiting is free: who works on while a call waits is stopped by the processor budget.
  await install("busy.wait",`const q=${READ};for(;;){burn(60);await sleep(5);}`,20000);
  hold();run=settle(X.execute("busy.wait.go"));
  const busy=await Promise.race([run,wait(6000)]);assert.match(busy?.error||"",/processor time/);assert.ok(drag);drop();
  // The computer slept, or its clock was set, while a command ran: that is no time of the command's.
  await install("clock.set",`await sleep(80);await ${READ};await sleep(80);return 1`);
  assert.deepEqual(await settle(X.execute("clock.set.go")),{value:1});
  if(typeof $262==="undefined"){   // (the JavaScriptCore shim's timers run on Date.now)
    const now=Date.now;hold();run=settle(X.execute("clock.set.go"));await wait(40);Date.now=()=>now()+3600000;
    try{await wait(120);drop();assert.deepEqual(await run,{value:1});}finally{Date.now=now;if(drag)drop();}
  }
  // Disabling waits for no drop: not when the extension reads as it stops, as it starts, or in a command it waits for.
  const disable=async(id,why)=>{const t=Date.now();assert.equal(await Promise.race([X.setEnabled(id,false).then(()=>"off"),wait(3000)]),"off",why);
    assert.ok(Date.now()-t<1500,why+": waited for the hook's limit");assert.equal(enabled(id),false);assert.ok(drag);drop();};
  for(const [id,read] of [["last.read","api.project.info()"],["last.check","api.drc()"]]){
    await install(id,"return 1",LIMIT,`exports.deactivate=async()=>{await ${read};};`);
    await X.execute(id+".go");hold();await disable(id,"a hook with "+read);
  }
  await install("last.job",`job=${READ};await job;return 1`,20000,"let job=null;exports.deactivate=async()=>{await job;};");
  hold();run=settle(X.execute("last.job.go"));await wait(200);await disable("last.job","a hook that waits for a command");assert.match((await run).error||"",/stop|deactivated/);
  await install("first.read","return 1",LIMIT,"return api.project.info();");
  hold();run=settle(X.execute("first.read.go"));await wait(200);await disable("first.read","an extension that is starting");assert.ok((await run).error);
  // One that is still enabled is not at fault for a start that was stopped.
  await install("first.again","return 1",LIMIT,"return api.project.info();");
  hold();run=settle(X.execute("first.again.go"));await wait(200);await X.deactivate("first.again");await run;
  assert.equal(X.list().find(e=>e.id==="first.again").status,"inactive");drop();
  // A script's last call that nobody waits for has begun when the move ends; the script does not go on with it.
  let begun=false;globalThis.WaffleDRC={...globalThis.WaffleDRC,prepare:()=>{begun=true;return new Promise(()=>{});}};
  hold();run=X.runScript("api.drc();return 1");await wait(400);assert.equal(begun,false);drop();
  assert.equal((await Promise.race([run,wait(2000)]))?.ok,true);assert.equal(begun,true);
  // Stopping a script drops what it had waiting.
  revision=0;hold();run=X.runScript(`${EDIT};return 1`);await wait(300);X.stopScripts();await run;assert.ok(drag);drop();await wait(50);assert.equal(revision,0);
  // With no move a call in this realm answers at once, as it does for a host without afterWorkspaceGesture.
  for(const h of [host,{...host,afterWorkspaceGesture:undefined}]){
    const {api}=WaffleAPI.create(h,{extension:{id:"plain",permissions:WaffleAPI.SCRIPT_PERMISSIONS}});
    assert.equal(api.project.info().name,project.name);
  }
  // release() and options.leaving leave no stale queued count on a reused core, and concurrent waited() callers both resolve.
  let stopNow=false,docId=current;
  const reuseHost={...host,documentId:()=>docId};
  const reused=WaffleAPI.create(reuseHost,{extension:{id:"reuse",permissions:WaffleAPI.SCRIPT_PERMISSIONS},leaving:()=>stopNow});
  hold();const r1=settle(reused.call("project.info")),w1=reused.waited(),w2=reused.waited();
  reused.release();await Promise.all([w1,w2]);assert.match((await r1).error||"",/stopping/);
  stopNow=true;assert.match((await settle(reused.call("project.info"))).error||"",/stopping/);stopNow=false;drop();
  docId=project.documents.find(d=>d.id!==current).id;
  hold();const r2=settle(reused.call("documents.active"));drop();
  assert.equal((await r2).value.id,docId);
  // A worker that never says a word: a process that reports its own end may start slowly, and has longer than a browser's.
  for(const reportsEnd of [false,true]){
    const real=globalThis.setTimeout,limits=[];silent={reportsEnd,postMessage(){},terminate(){}};
    globalThis.setTimeout=(f,ms,...of)=>ms===5000||ms===30000?(limits.push(ms),real(f,0,...of)):real(f,ms,...of);
    try{assert.match((await X.runScript("return 1")).error?.message??"",/did not start/);}
    finally{globalThis.setTimeout=real;silent=null;}
    assert.deepEqual(limits,[reportsEnd?30000:5000]);
  }
  X.shutdown?.();
  console.log("PASS an extension's time limits stop while its calls wait for a held move");
})();
require("../support/async-suite.cjs")(()=>done.catch(e=>{X.shutdown?.();throw e;}));
