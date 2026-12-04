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
const stamp={floor:0,assembly:7,pours:2,outer:1,items:1};
globalThis.WaffleUndoStore={projectDocumentVersions:project=>project.documents.map(()=>({...stamp}))};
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
  // A refill replaces some poured regions and no object: the worker is sent the board's fields and
  // the new regions only. Each region's copper is read (as text) once, when the region is first sent.
  let reads=0;
  const region=name=>Object.defineProperty({net:name},"data",{enumerable:true,get() {reads++;return "copper of "+name;}});
  const poured=host(), board=poured.project().documents[0], [a,b,c]=["a","b","c"].map(region);
  let revision=1;
  poured.revision=()=>revision;
  board.pcbDrawing={pours:[a,b,c],pourSignatures:{p:"s1"}};
  await run(poured);
  // A stand-in for the structured clone postMessage makes.
  const posted=type=>JSON.parse(JSON.stringify(messages.filter(m=>m.type===type)));
  assert.equal(posted("document")[0].fields.pcbDrawing.pours.length,3);
  assert.equal(reads,3);
  messages.length=0;reads=0;
  const b2=region("b2"), d=region("d");
  board.pcbDrawing={pours:[c,b2,a,d],pourSignatures:{p:"s2"}};
  stamp.pours=3;revision=2;
  await run(poured);
  assert.deepEqual(messages.map(m=>m.type),["begin","fields","commit","run"],"no object is sent again");
  const [fields]=posted("fields");
  assert.equal(reads,2,"only the new regions' copper is read");
  assert.equal(fields.pours,3);
  assert.deepEqual(Object.values(fields.regions.keep),[2,-1,0,-1],"kept regions are named by their place in the last stream");
  assert.deepEqual(fields.regions.fresh,[{net:"b2",data:"copper of b2"},{net:"d",data:"copper of d"}]);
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
  console.log("PASS design worker discards unused cold streams and shares its seed with a newer live requester");
})().catch(error=>{console.error(error);process.exitCode=1;});
