"use strict";
// The design worker's mirror (app/shell/loader-workers/design-worker.js): a board's fields replaced in
// place, with the poured regions the sender did not send again taken from the ones held here.
// Node: node tests/workers/design-worker-mirror.cjs
const assert=require("node:assert/strict"),path=require("node:path");
const posted=[];
globalThis.postMessage=message=>posted.push(message);
globalThis.importScripts=(...files)=>{for (const file of files) if (/(?:packed-board|journal)\.js$/.test(file)) require(path.join(__dirname,"../../app/shell/loader-workers",file));};
require("../support/packed-mirror.cjs").guard();
require("../../app/shell/loader-workers/design-worker.js");
const send=data=>globalThis.onmessage({data});
const settle=()=>new Promise(resolve=>setTimeout(resolve,0));
const region=net=>({net,data:"copper of "+net});

require("../support/async-suite.cjs")(async()=>{
  const U=WaffleJournal;
  send({type:"begin",generation:1,reset:true,revision:1,ids:["b"],fields:{name:"Mirror"},library:true,assembly:1});
  send({type:"definitions",rows:[]});
  send({type:"document",index:0,pours:2,fields:{id:"b",kind:"pcb",grid:1,
    pcbDrawing:{pours:[region("a"),region("b"),region("c")],pourSignatures:{p:"s1"}}}});
  send({type:"items",index:0,rows:Array.from({length:5},(_,i)=>({id:"i"+i,kind:"track",width:.2}))});
  send({type:"commit",generation:1});
  await settle();
  const doc=U.root().documents[0], objects=doc.items, positions=U.itemPositions(doc), [a,,c]=doc.pcbDrawing.pours;
  assert.deepEqual({...U.documentVersions(doc)},{seq:1,floor:1,items:1,outer:1,pours:2,project:1,library:1,parameters:1,assembly:1});

  // A refill: new fields, one new region, two kept by their place, one dropped. No object is sent.
  send({type:"begin",generation:2,revision:2,ids:["b"],assembly:1});
  send({type:"fields",index:0,pours:3,fields:{id:"b",kind:"pcb",pcbDrawing:{pours:null,pourSignatures:{p:"s2"}}},
    regions:{keep:Int32Array.of(2,-1,0),fresh:[region("b2")]}});
  send({type:"commit",generation:2});
  await settle();
  assert.equal(U.root().documents[0],doc,"the document is kept");
  assert.equal(doc.items,objects);
  assert.equal(U.itemPositions(doc),positions,"with its objects and their index");
  assert.equal(doc.pcbDrawing.pours.length,3);
  assert.equal(doc.pcbDrawing.pours[0],c,"a kept region is the one the worker holds");
  assert.equal(doc.pcbDrawing.pours[2],a);
  assert.deepEqual(doc.pcbDrawing.pours[1],region("b2"));
  assert.deepEqual(doc.pcbDrawing.pourSignatures,{p:"s2"});
  assert.equal(Object.hasOwn(doc,"grid"),false,"a field the board no longer has is removed");
  const v=U.documentVersions(doc);
  assert.deepEqual([v.seq,v.items,v.outer,v.pours],[2,1,2,3],"readers see new fields and the same objects");
  assert.equal(U.recordedChanges(doc,1).ids.size,0);

  // Fields and an object edit in one stream.
  send({type:"begin",generation:3,revision:3,ids:["b"],assembly:1});
  send({type:"fields",index:0,pours:4,fields:{id:"b",kind:"pcb",grid:.5,pcbDrawing:{pours:null}},regions:{keep:Int32Array.of(1),fresh:[]}});
  send({type:"updates",index:0,rows:[["i2",{id:"i2",kind:"track",width:.3}]]});
  send({type:"commit",generation:3});
  await settle();
  assert.equal(doc.grid,.5);
  assert.deepEqual(doc.pcbDrawing.pours,[region("b2")]);
  assert.equal(doc.items[2].width,.3);
  assert.deepEqual([...U.recordedChanges(doc,2).ids],["i2"]);
  assert.deepEqual(posted,[],"no stream failed");

  // A place the worker does not hold fails the stream instead of installing a hole.
  send({type:"begin",generation:4,revision:4,ids:["b"],assembly:1});
  send({type:"fields",index:0,pours:5,fields:{id:"b",kind:"pcb",pcbDrawing:{pours:null}},regions:{keep:Int32Array.of(7),fresh:[]}});
  send({type:"commit",generation:4});
  await settle();
  assert.equal(posted[0]?.type,"sync-error");
  // So does the removal of an object it does not hold: the two sides disagree about the design. (In a new worker: one
  // whose stream failed takes no other, and the client replaces it.)
  posted.length=0;
  delete require.cache[require.resolve("../../app/shell/loader-workers/design-worker.js")];
  require("../../app/shell/loader-workers/design-worker.js");
  send({type:"begin",generation:5,revision:5,reset:true,ids:["b"],fields:{name:"Mirror"},library:true,assembly:1});
  send({type:"document",index:0,pours:1,fields:{id:"b",kind:"pcb"}});
  send({type:"commit",generation:5});
  send({type:"begin",generation:6,revision:6,ids:["b"],assembly:1});
  send({type:"updates",index:0,rows:[["i9",null]]});
  send({type:"commit",generation:6});
  await settle();
  assert.deepEqual(posted.map(m=>m.type),["sync-error"]);
  assert.match(posted[0].error,/no source row/);
  console.log("PASS design worker mirror keeps a board's objects and held regions when only its fields change");
});
