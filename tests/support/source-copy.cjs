"use strict";
// What the source copy suites share (tests/formats/source-copy.cjs, source-copy-locks.cjs, source-copy-board.cjs).
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const fs=require("node:fs");
const path=require("node:path");
globalThis.CFB=require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for(const module of ["model","source-file","sch-import","altium-rules","pcb-pours","pcb-import","pcb-edit","sch-patch","pcb-patch","source-copy","io","eco","blocks","symbols"])require(require("./app-source-paths.cjs").appFile(module));

const {reopenAltium}=require("./altium-folder.cjs");
const clone=structuredClone;
const originals=new Map(), entries=new Map(), retained=new WeakMap();
const digest=bytes=>crypto.createHash("sha256").update(bytes).digest("hex");
// A copper edit writes its record and, where the pour engine refills a polygon around it, that polygon's islands.
const fillRecord=/^(?:shapebased)?regions6\/data#\d+$/,fillStream=/^(?:shapebased)?regions6\/(?:data|header)$/;
const editAndFill=(records,record)=>{assert.equal(records[0],record);assert.ok(records.slice(1).every(r=>fillRecord.test(r)),records.join(" "));};
const prepare=(project,bytes)=>WaffleSourceCopy.prepare(project.documents[0],project.library,bytes,{provenance:retained.get(project)});
function persisted(project) {
  const id=project.documents[0].id;
  const saved=reopenAltium(project,originals.get(id),entries.get(id));
  retained.set(saved.project,saved.retained);
  return saved.project;
}
function imported(name,bytes){
  const parsed=WaffleAltiumIO.read(name,bytes),project=Waffle.project(name,parsed.library);
  project.documents=parsed.documents;
  const original={name,bytes};
  originals.set(project.documents[0].id,original);
  entries.set(project.documents[0].id,reopenAltium(project,original).entry);
  return Waffle.validate(project);
}
function assertNoop(project,source){
  const result=prepare(project,source);
  assert.deepEqual(Buffer.from(result.bytes),source);
  assert.deepEqual(result.records,[]);
  assert.deepEqual(result.changes,[]);
  assert.equal(result.sourceSha256,digest(source));
}
function schFile(extra=[]){
  const records=[
    "|HEADER=Protel for Windows - Schematic Capture Binary File Version 5.0",
    "|RECORD=31",
    "|RECORD=1|LibReference=Resistor|Location.X=10|Location.Y=20",
    "|RECORD=34|OwnerIndex=1|Name=Designator|Text=R1",
    "|RECORD=41|OwnerIndex=1|Name=Value|Text=1k",
    "|RECORD=2|OwnerIndex=1|Location.X=10|Location.Y=20|PinLength=5|Designator=1|Electrical=4",
    "|RECORD=2|OwnerIndex=1|Location.X=30|Location.Y=20|PinLength=5|Designator=2|Electrical=4",
    "|RECORD=27|LocationCount=2|X1=5|Y1=8|X2=8|Y2=8",
    "|RECORD=29|Location.X=8|Location.Y=8",
    "|RECORD=225|Unmapped=Retained",...extra
  ];
  const compound=CFB.utils.cfb_new();
  const framed=records.map(line=>{
    const payload=Buffer.from(line+"\0","latin1"),header=Buffer.alloc(4);
    header.writeUInt32LE(payload.length);
    return Buffer.concat([header,payload]);
  });
  CFB.utils.cfb_add(compound,"FileHeader",Buffer.concat(framed));
  CFB.utils.cfb_add(compound,"Unmapped/Data",Buffer.from([235,255,170]));
  return Buffer.from(CFB.write(compound,{type:"buffer"}));
}
function legacy(project){
  const older=clone(project),doc=older.documents[0];
  delete doc.sourceSha256;
  for(const item of doc.items){delete item.schSource;delete item.sourceRecord;}
  return older;
}
function bindOlder(project,source){
  const doc=project.documents[0],before=WaffleECO.serialize(doc);
  const {binding}=prepare(project,source);
  assert.equal(WaffleECO.serialize(doc),before);
  assert.equal(binding.sha256,digest(source));
  assert.equal(binding.identities.length,doc.items.length);
  WaffleSourceCopy.applyBinding(doc,binding);
  assertNoop(persisted(project),source);
}
// The streams in which two files differ.
const diff=(a,b)=>{const left=WaffleAltiumIO.streams(a),right=WaffleAltiumIO.streams(b),out=[];
  for(const [key,value] of right)if(!left.has(key)||!Buffer.from(left.get(key)).equals(Buffer.from(value)))out.push(key);
  for(const key of left.keys())if(!right.has(key))out.push(key);
  return out.sort();};
// The PiDP-11 board, as its file and as it is imported with one track wider.
function pidpBoard(){
  const name="PiDP11IOExpander.PcbDoc";
  const bytes=fs.readFileSync(path.join(__dirname,"../fixtures/altium/pidp11-io-expander",name));
  const p=imported(name,bytes),doc=p.documents[0];
  const track=doc.items.find(i=>i.kind==="track"&&i.sourceRecord.startsWith("tracks6/data#")&&!i.sourcePour);
  track.width+=.0254;
  return {name,bytes,p,track,reread:(copy,record)=>imported(name,copy.bytes).documents[0].items.find(i=>i.sourceRecord===record)};
}
module.exports={assert,fs,path,reopenAltium,clone,entries,retained,digest,fillStream,editAndFill,prepare,persisted,imported,assertNoop,schFile,legacy,bindOlder,diff,pidpBoard};
