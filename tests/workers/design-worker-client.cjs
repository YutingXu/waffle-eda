"use strict";

const assert=require("node:assert/strict");
const messages=[];
let clock=0;
Object.defineProperty(globalThis,"performance",{configurable:true,value:{now:()=>clock+=4}});
globalThis.WaffleWorkerPool={script() {
  return {postMessage(packet) {
    messages.push(packet);
    if (packet.type==="run") Promise.resolve().then(()=>this.onmessage({data:{
      type:"result",id:packet.id,generation:packet.generation,result:packet.generation
    }}));
  }};
}};
globalThis.WaffleUndoStore={projectDocumentVersions:project=>project.documents.map(()=>({floor:0,assembly:7,pours:2}))};
require("../../app/shell/loader-workers/design-worker-client.js");

function host() {
  const project={library:[],documents:[{id:"doc",items:Array.from({length:512},(_,i)=>({id:String(i)}))}]};
  return {revision:()=>1,project:()=>project};
}
const stopped=request=>request.then(()=>null,error=>error.name);
const run=(h,controller)=>WaffleDesignWorker.run(h,"find-search",{}, {signal:controller?.signal});

globalThis.__testDone=(async()=>{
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
  console.log("PASS design worker discards unused cold streams and shares its seed with a newer live requester");
})().catch(error=>{console.error(error);process.exitCode=1;});
