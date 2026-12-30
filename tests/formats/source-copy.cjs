"use strict";

const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const fs=require("node:fs");
const path=require("node:path");
globalThis.CFB=require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for(const module of ["model","source-file","sch-import","altium-rules","pcb-pours","pcb-import","pcb-edit","sch-patch","pcb-patch","source-copy","io","eco","blocks","symbols"])require(require("../support/app-source-paths.cjs").appFile(module));

const {adoptAltium,reopenAltium}=require("../support/altium-folder.cjs");
const clone=structuredClone;
const originals=new Map(), entries=new Map(), retained=new WeakMap();
const digest=bytes=>crypto.createHash("sha256").update(bytes).digest("hex");
// A copper edit writes its record and, where the pour engine refills a polygon around it, that polygon's islands.
const fillRecord=/^(?:shapebased)?regions6\/data#\d+$/,fillStream=/^(?:shapebased)?regions6\/(?:data|header)$/;
const editAndFill=(records,record)=>{assert.equal(records[0],record);assert.ok(records.slice(1).every(r=>fillRecord.test(r)),records.join(" "));};
const prepare=(project,bytes)=>WaffleSourceCopy.prepare(project.documents[0],project.library,bytes,{provenance:retained.get(project)});
// What the import of a document recorded. It is made when first asked for, from the project as it was imported.
function entryOf(id) {
  const kept=entries.get(id);
  if(kept.imported){kept.entry=adoptAltium(kept.imported,originals.get(id)).entry;kept.imported=null;}
  return kept.entry;
}
function persisted(project) {
  const id=project.documents[0].id;
  const saved=reopenAltium(project,originals.get(id),entryOf(id));
  retained.set(saved.project,saved.retained);
  return saved.project;
}
function imported(name,bytes){
  const parsed=WaffleIO.read(name,bytes),project=Waffle.project(name,parsed.library);
  project.documents=parsed.documents;
  const original={name,bytes};
  originals.set(project.documents[0].id,original);
  entries.set(project.documents[0].id,{imported:clone(project)});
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
    "|RECORD=2|OwnerIndex=1|Location.X=10|Location.Y=20|PinLength=5|Designator=1",
    "|RECORD=2|OwnerIndex=1|Location.X=30|Location.Y=20|PinLength=5|Designator=2",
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

const original=schFile(),before=Buffer.from(original),fresh=imported("Source.SchDoc",original);
{
  const bytes=schFile(["|RECORD=17|ISCROSSSHEETCONNECTOR=T|SHOWNETNAME=T|TEXT=CLK|LOCATION.X=20|LOCATION.Y=25"]);
  const p=imported("Connector.SchDoc",bytes),connector=p.documents[0].items.find(Waffle.isOffsheet);
  connector.kind="offsheet";connector.io="output";
  const state=JSON.stringify(connector),copy=prepare(p,bytes);
  assert.deepEqual(Buffer.from(copy.bytes),bytes);
  assert.match(copy.diagnostics.join(" "),/CLK.*lost its output direction/);
  assert.equal(JSON.stringify(connector),state);
  connector.text="SCLK";
  const renamed=prepare(p,bytes),reopened=imported("Connector.SchDoc",renamed.bytes);
  assert.equal(reopened.documents[0].items.find(Waffle.isOffsheet).text,"SCLK");
  assert.ok(!Object.hasOwn(reopened.documents[0].items.find(Waffle.isOffsheet),"io"));
}
const sheet=fresh.documents[0],resistor=sheet.items.find(i=>i.ref==="R1");
const saved=persisted(fresh);
assert.deepEqual(saved.documents[0].items.map(i=>i.schSource),sheet.items.map(i=>i.schSource));
assertNoop(saved,original);
const changed=clone(saved),changedPart=changed.documents[0].items.find(i=>i.ref==="R1");
changedPart.ref="R101";changedPart.value="4.7 kΩ";
const result=prepare(persisted(changed),original);
assert.equal(result.name,"Source-edited.SchDoc");
assert.equal(result.sourceSha256,sheet.sourceSha256);
assert.deepEqual(result.records,[2,3]);
const reopened=imported(result.name,result.bytes);
assert.equal(reopened.documents[0].items.find(i=>i.ref==="R101").value,"4.7 kΩ");
assert.deepEqual(WaffleIO.streams(result.bytes).get("unmapped/data"),WaffleIO.streams(original).get("unmapped/data"));
assert.equal(reopened.documents[0].sourceSha256,digest(result.bytes));
assertNoop(reopened,Buffer.from(result.bytes));
assert.deepEqual(before,original);

// One supported edit must never hide another edit the writer cannot represent.
const fail=(alter,message)=>{
  const proposal=clone(changed);alter(proposal.documents[0],proposal);
  const snapshot=WaffleECO.serialize(proposal);
  assert.throws(()=>prepare(proposal,original),message);
  assert.equal(WaffleECO.serialize(proposal),snapshot);
  assert.deepEqual(original,before);
};
fail(doc=>doc.items.push({id:"new",kind:"junction",x:1,y:2}),/new or unlinked/);
fail(doc=>doc.items.splice(doc.items.findIndex(i=>i.kind==="wire"),1),/added or removed/);
fail(doc=>doc.items.push({...doc.items[0],id:"duplicate"}),/same Altium source record/);
fail(doc=>{doc.items.find(i=>i.kind==="part").angle=45;},/non-cardinal/);
fail(doc=>{doc.outline=[[1,1],[2,2]];},/outline/);
fail((doc,project)=>{project.library=[];},/library definition/);
const wrong=Buffer.from(original);wrong[wrong.length-1]^=1;
assert.throws(()=>prepare(changed,wrong),/SHA-256 mismatch/);
const editorOnly=clone(fresh);
Object.assign(editorOnly.documents[0],{name:"Power",grid:2.54,notes:["reviewed"],sourceProject:"Analog"});
editorOnly.documents[0].items.find(i=>i.kind==="part").link="reconciled";
assertNoop(editorOnly,original);

const style=clone(fresh),settings=WaffleSymbols.preferences(style);
settings.resistor="iec";
settings.mappings.push([WaffleSymbols.keyFor(style.library.find(d=>d.id===resistor.def)),"resistor"]);
assert.ok(WaffleSymbols.applyPreferences(style,settings).changed);
assert.throws(()=>prepare(style,original),/library definition/);
settings.resistor="source";WaffleSymbols.applyPreferences(style,settings);assertNoop(style,original);

bindOlder(legacy(saved),original);
const stale=legacy(fresh),staleDoc=stale.documents[0],pending=prepare(stale,original).binding;
staleDoc.items.find(i=>i.kind==="part").value="8k";
assert.throws(()=>WaffleSourceCopy.applyBinding(staleDoc,pending),/stale/);
assert.ok(staleDoc.items.every(i=>!i.schSource));assert.equal(staleDoc.sourceSha256,undefined);
assert.throws(()=>prepare(stale,original),/older import has edited/);
const other=legacy(fresh);other.documents[0].id="another-document";
assert.throws(()=>WaffleSourceCopy.applyBinding(other.documents[0],pending),/stale/);
const duplicate=clone(pending);duplicate.identities[1].schSource=duplicate.identities[0].schSource;
assert.throws(()=>WaffleSourceCopy.applyBinding(legacy(fresh).documents[0],duplicate),/during review/);

// Altium mechanical layers above 16 keep their source layer name (MECHANICAL26), as every earlier import did: Waffle's
// Mechanical 17-19 are KiCad and Eagle technical layers (adhesive, margin, glue). So an unedited board whose 3D bodies lie on
// MECHANICAL26 writes its own bytes back. (Same-length edit of the PiDP-11 body records: MECHANICAL6 to MECHANICAL26.)
{
  const name="PiDP11IOExpander.PcbDoc",original=fs.readFileSync(path.join(__dirname,"../fixtures/altium/pidp11-io-expander",name));
  const bytes=Buffer.from(original.toString("latin1").replaceAll("V7_LAYER=MECHANICAL6|NAME= |","V7_LAYER=MECHANICAL26|NAME=|"),"latin1");
  assert.equal(bytes.length,original.length);
  const project=imported(name,bytes),bodies=project.documents[0].items.flatMap(i=>i.bodies3d||[]);
  assert.equal(bodies.length,23);
  assert.ok(bodies.every(b=>b.layer==="MECHANICAL26"),"the bodies keep the source layer name");
  assert.ok(project.documents[0].notes.some(n=>/^Objects on Altium mechanical layers above 16 keep their source layer name: MECHANICAL26 \(23\)\./.test(n)));
  assertNoop(persisted(project),bytes);
}

// Older Waffle imports did not keep the PCB datum. A native copy still
// retains that original Board6 field, including when applying an allowed edit.
{
  const name="PiDP11IOExpander.PcbDoc";
  const bytes=fs.readFileSync(path.join(__dirname,"../fixtures/altium/pidp11-io-expander",name));
  const old=imported(name,bytes),doc=old.documents[0];
  assert.deepEqual(doc.origin,[0,0]);
  doc.origin=[1,2];
  assert.throws(()=>prepare(old,bytes),/origin field changed/);
  delete doc.origin;
  assertNoop(persisted(old),bytes);
  const track=doc.items.find(i=>i.kind==="track"&&i.layer==="Top"&&i.sourceRecord.startsWith("tracks6/data#"));
  track.width+=.0254;
  const copy=prepare(persisted(old),bytes);
  editAndFill(copy.records,track.sourceRecord);
  assert.deepEqual(imported(name,copy.bytes).documents[0].origin,[0,0]);
}

// The tracks of a hatched pour carry no net of their own in the binary file; they read with their pour's,
// as the ASCII file writes them. A project saved by an earlier import kept them without a net and still saves.
{
  const props=text=>{const p=Buffer.from("|"+text+"\0","latin1"),b=Buffer.alloc(4);b.writeUInt32LE(p.length);return Buffer.concat([b,p]);};
  const track=(poly,net,y)=>{const t=Buffer.alloc(49,0);t[0]=1;t[1]=12;t.writeUInt16LE(net,3);t.writeUInt16LE(poly,5);t.writeUInt16LE(0xffff,7);
    t.writeInt32LE(100000,13);t.writeInt32LE(y,17);t.writeInt32LE(900000,21);t.writeInt32LE(y,25);t.writeInt32LE(8000,29);t.writeUInt32LE(0x01000001,41);
    return Buffer.concat([Buffer.from([4,49,0,0,0]),t]);};
  const ole=CFB.utils.cfb_new(),add=(k,v)=>CFB.utils.cfb_add(ole,k,v);
  add("Board6/Data",props("ORIGINX=0mil|ORIGINY=0mil"));
  add("Nets6/Data",Buffer.concat([props("NAME=GND"),props("NAME=SIG")]));
  add("Polygons6/Data",props("LAYER=TOP|NET=0|POLYGONTYPE=Polygon|HATCHSTYLE=90Degree|POUROVER=FALSE|REMOVEDEAD=FALSE|GRIDSIZE=20mil|TRACKWIDTH=8mil|"+
    [[0,0],[100,0],[100,100],[0,100],[0,0]].map(([x,y],i)=>"KIND"+i+"=0|VX"+i+"="+x+"mil|VY"+i+"="+y+"mil").join("|")));
  add("Tracks6/Data",Buffer.concat([track(0,0xffff,200000),track(0xffff,1,2000000)]));
  const bytes=Buffer.from(CFB.write(ole,{type:"buffer"})),p=imported("Hatch.PcbDoc",bytes),doc=p.documents[0];
  const hatch=doc.items.find(i=>i.sourcePour);
  assert.equal(hatch.net,"GND");
  hatch.net="";
  doc.items.find(i=>i.kind==="track"&&!i.sourcePour).width+=.0254;
  assert.deepEqual(prepare(p,bytes).records,["tracks6/data#1"]);
}

// A retained foreign import can omit fields the current Altium reader understands.
// A supported track edit keeps the compound file's original rules, islands and models.
{
  const name="PiDP11IOExpander.PcbDoc";
  const bytes=fs.readFileSync(path.join(__dirname,"../fixtures/altium/pidp11-io-expander",name));
  const p=imported(name,bytes),doc=p.documents[0];
  const track=doc.items.find(i=>i.kind==="track"&&i.sourceRecord.startsWith("tracks6/data#")&&!i.sourcePour);
  track.width+=.0254;
  const current=prepare(persisted(p),bytes);
  editAndFill(current.records,track.sourceRecord);
  const proof=clone(p),saved=proof.documents[0];
  saved.appliedSourceRuleRecords=[1];
  assert.ok(saved.bodyModels.some(asset=>asset.checksum!=null));
  assert.ok(saved.pcbDrawing.pours.every(r=>Number.isInteger(r.subPolygonIndex)));
  for(const asset of saved.bodyModels)delete asset.checksum;
  for(const r of saved.pcbDrawing.pours)delete r.subPolygonIndex;
  for(const i of saved.items.filter(i=>i.kind==="polygon")){
    delete i.sourcePourOver;
    if(!i.fillMode){delete i.hatchWidth;delete i.hatchPitch;}
  }
  // Earlier imports did not read the source lock: every object of theirs is unlocked and the board is unstamped.
  assert.equal(saved.items.filter(i=>i.locked).length,107);
  assert.equal(saved.sourceLockVersion,1);
  for(const i of saved.items)delete i.locked;
  delete saved.sourceLockVersion;
  // Nor its unions: the 18 silkscreen regions of union 8 had no unionId and the board no union stamp.
  assert.equal(saved.items.filter(i=>i.unionId).length,18);
  assert.equal(saved.sourceUnionVersion,1);
  for(const i of saved.items)delete i.unionId;
  delete saved.sourceUnionVersion;
  const pads=proof.library.flatMap(d=>d.footprint?.pads||[]).filter(p=>p.stackMode==="tmb");
  assert.ok(pads.length);
  for(const pad of pads){delete pad.stackMode;delete pad.padStack;}
  assert.deepEqual(prepare(persisted(proof),bytes).bytes,current.bytes);
  const streams=WaffleIO.streams(current.bytes);
  for(const [key,value] of WaffleIO.streams(bytes))if(key!=="tracks6/data"&&!fillStream.test(key))assert.deepEqual(streams.get(key),value,key);

  // A lock is written into the copy: a primitive's flags bit (both records of a paired region), the LOCKED
  // field of a component or polygon. Nothing else in the file changes, and the copy reopens with the new lock.
  assert.equal(persisted(p).documents[0].sourceLockVersion,1,"the stamp survives a native save and reopen");
  const pristine=imported(name,bytes);
  const diff=(a,b)=>{const left=WaffleIO.streams(a),right=WaffleIO.streams(b),out=[];
    for(const [key,value] of right)if(!left.has(key)||!Buffer.from(left.get(key)).equals(Buffer.from(value)))out.push(key);
    for(const key of left.keys())if(!right.has(key))out.push(key);
    return out.sort();};
  const reread=(copy,record)=>imported(name,copy.bytes).documents[0].items.find(i=>i.sourceRecord===record);
  const lockStreams={part:["components6/data"],polygon:["polygons6/data"],via:["vias6/data"],pad:["pads6/data"],label:["texts6/data"],
    graphic:["regions6/data","shapebasedregions6/data"],track:["tracks6/data"]};
  for(const kind of ["part","polygon","via","pad","label","graphic"]){
    const unlocked=clone(pristine),item=unlocked.documents[0].items.find(i=>i.kind===kind&&i.locked&&(kind!=="graphic"||i.sourceRecord.startsWith("regions6")));
    delete item.locked;
    const copy=prepare(persisted(unlocked),bytes);
    assert.deepEqual(diff(bytes,copy.bytes),lockStreams[kind],kind);
    assert.ok(copy.records.includes(item.sourceRecord),kind);
    assert.equal(reread(copy,item.sourceRecord).locked,undefined,kind);
    // Locking it again restores the original bytes.
    const relocked=imported(name,copy.bytes),again=relocked.documents[0].items.find(i=>i.sourceRecord===item.sourceRecord);
    again.locked=true;
    assert.deepEqual(Buffer.from(prepare(persisted(relocked),Buffer.from(copy.bytes)).bytes),bytes,kind);
  }
  for(const kind of ["via","track","graphic"]){
    const added=clone(pristine),item=added.documents[0].items.find(i=>i.kind===kind&&!i.locked);
    item.locked=true;
    const copy=prepare(persisted(added),bytes);
    assert.deepEqual(diff(bytes,copy.bytes),lockStreams[kind].filter(k=>kind!=="graphic"||true),kind);
    assert.equal(reread(copy,item.sourceRecord).locked,true,kind);
  }
  {
    // A primitive's lock is one bit of its header.
    const unlocked=clone(pristine),via=unlocked.documents[0].items.find(i=>i.kind==="via"&&i.locked);
    delete via.locked;
    const before=WaffleIO.streams(bytes).get("vias6/data"),after=WaffleIO.streams(prepare(persisted(unlocked),bytes).bytes).get("vias6/data");
    const changed=[...after].flatMap((v,i)=>v!==before[i]?[[i,before[i]^v]]:[]);
    assert.equal(changed.length,1);assert.equal(changed[0][1],4);
  }
  // A footprint moves with every record it owns, its 3D bodies included, locked or not (the editor asks
  // before moving a locked one), on a stamped board and on an earlier import.
  for(const older of [false,true]){
    const moved=clone(pristine),doc=moved.documents[0],part=doc.items.find(i=>i.kind==="part"&&i.locked);
    if(older){for(const i of doc.items)delete i.locked;delete doc.sourceLockVersion;}
    part.x+=.254;part.y-=.127;
    const copy=prepare(persisted(moved),bytes),again=reread(copy,part.sourceRecord);
    assert.ok(Math.abs(again.x-part.x)<1e-6&&Math.abs(again.y-part.y)<1e-6);
    assert.equal(again.bodies3d.length,part.bodies3d.length);
    assert.ok(diff(bytes,copy.bytes).includes("componentbodies6/data"));
    assert.ok(diff(bytes,copy.bytes).includes("shapebasedcomponentbodies6/data"));
    for(const [i,body] of part.bodies3d.entries()){
      const read=again.bodies3d[i];
      assert.ok(Math.hypot(read.at[0]-body.at[0],read.at[1]-body.at[1])<1e-6,"the body keeps its place on the part");
      assert.deepEqual(read.rings.map(r=>r.length),body.rings.map(r=>r.length));
    }
    // Moving it back restores the original file.
    const back=imported(name,copy.bytes),returned=back.documents[0].items.find(i=>i.sourceRecord===part.sourceRecord);
    returned.x-=.254;returned.y+=.127;
    if(!older)assert.deepEqual(Buffer.from(prepare(persisted(back),Buffer.from(copy.bytes)).bytes),bytes);
    // Unlocked and moved in one save.
    if(!older){
      const both=clone(pristine),target=both.documents[0].items.find(i=>i.id===part.id);
      delete target.locked;target.x+=1.27;
      const out=reread(prepare(persisted(both),bytes),part.sourceRecord);
      assert.equal(out.locked,undefined);assert.ok(Math.abs(out.x-target.x)<1e-6);
    }
  }
  // An earlier import in which the user locked an object: still an edit, still named.
  {
    const older=clone(p),doc=older.documents[0];
    for(const i of doc.items)delete i.locked;
    delete doc.sourceLockVersion;
    const via=doc.items.find(i=>i.kind==="via");via.locked=true;
    assert.throws(()=>prepare(persisted(older),bytes),error=>!/#\d+/.test(error.message) && error.message.includes("Locking a source object requires editing in Altium."));
  }

  // Union membership for components, polygons, regions, tracks and arcs can be edited (creating UnionNames entries
  // when needed); vias/pads/texts/fills and earlier imports without sourceUnionVersion stay refused.
  {
    assert.equal(persisted(p).documents[0].sourceUnionVersion,1,"the union stamp survives a native save and reopen");
    const member=d=>d.documents[0].items.find(i=>i.unionId),union=member(pristine).unionId;
    assert.ok(pristine.documents[0].items.filter(i=>i.unionId===union).length===18&&/^union:/.test(union));
    const broken=clone(pristine),left=member(broken);delete left.unionId;
    const bCopy=prepare(persisted(broken),bytes),bAgain=reread(bCopy,left.sourceRecord);
    assert.equal(bAgain.unionId,undefined);
    const created=clone(pristine),docC=created.documents[0];
    const tC=docC.items.find(i=>i.kind==="track"&&i.sourceRecord?.startsWith("tracks6/data#")&&!i.sourcePour&&!i.unionId);
    const rC=docC.items.find(i=>i.kind==="graphic"&&i.sourceRecord?.startsWith("regions6/data#")&&!i.unionId);
    const pC=docC.items.find(i=>i.kind==="part"&&!i.unionId);
    for(const item of [tC,rC,pC].filter(Boolean))item.unionId="union:waffle-test";
    const cCopy=prepare(persisted(created),bytes);
    const cRe=imported(name,cCopy.bytes);
    const cIds=new Set([tC,rC,pC].filter(Boolean).map(i=>cRe.documents[0].items.find(x=>x.sourceRecord===i.sourceRecord)?.unionId));
    assert.equal(cIds.size,1);assert.ok([...cIds][0]&&[...cIds][0]!==union);
    // Vias cannot be union-edited yet (neither Binary nor SmartUnions).
    const joined=clone(pristine),via=joined.documents[0].items.find(i=>i.kind==="via"&&!i.locked);via.unionId=union;
    assert.throws(()=>prepare(persisted(joined),bytes),error=>!/#\d+/.test(error.message) && error.message.includes("Adding a source object to a union requires editing in Altium."));
    // An earlier import (no unionId, no stamp) in which the user made a union: still an edit, still named.
    const older=clone(pristine),doc=older.documents[0];
    for(const i of doc.items)delete i.unionId;
    delete doc.sourceUnionVersion;
    const pair=doc.items.filter(i=>i.kind==="via"&&!i.locked).slice(0,2);for(const v of pair)v.unionId="union:made-in-waffle";
    assert.throws(()=>prepare(persisted(older),bytes),error=>!/#\d+/.test(error.message) && error.message.includes("Adding a source object to a union requires editing in Altium."));
  }

  // Quarter turns and board-side flips map Altium's tick grid onto itself: the component's ROTATION, LAYER and
  // every record it owns move/mirror with it (pads, tracks, arcs, texts, fills, regions, 3D bodies and labels).
  // Turning or flipping back restores every original stream. Non-quarter turns and mismatched layer-only edits stay refused.
  {
    const close=(a,b)=>Math.abs(((a-b)%360+540)%360-180)<1e-9;
    for(const turn of [90,180,270]){
      const turned=clone(pristine),part=turned.documents[0].items.find(i=>i.kind==="part"&&i.ref==="U1");
      const angle=part.angle||0;part.angle=(angle+turn)%360;
      if(turn===90){part.x+=1.27;part.y-=2.54;}
      const copy=prepare(persisted(turned),bytes),again=reread(copy,part.sourceRecord);
      assert.ok(close(again.angle,part.angle)&&Math.abs(again.x-part.x)<1e-6&&Math.abs(again.y-part.y)<1e-6,String(turn));
      assert.ok(diff(bytes,copy.bytes).includes("pads6/data")&&diff(bytes,copy.bytes).includes("componentbodies6/data"),String(turn));
      const back=imported(name,copy.bytes),returned=back.documents[0].items.find(i=>i.sourceRecord===part.sourceRecord);
      returned.angle=angle;if(turn===90){returned.x-=1.27;returned.y+=2.54;}
      assert.deepEqual(diff(bytes,prepare(persisted(back),Buffer.from(copy.bytes)).bytes),[],String(turn));
    }
    const odd=clone(pristine),part=odd.documents[0].items.find(i=>i.kind==="part"&&i.ref==="U1");part.angle=((part.angle||0)+30)%360;
    const oddCopy=prepare(persisted(odd),bytes),oddRe=reread(oddCopy,part.sourceRecord);
    assert.ok(close(oddRe.angle,part.angle),"arbitrary 30° turn survives binary source copy");
    const flipped=clone(pristine),docF=flipped.documents[0],target=docF.items.find(i=>i.kind==="part"&&i.ref==="U1"),defsF=new Map(flipped.library.map(d=>[d.id,d]));
    WaffleBoardEdit.applyTransform(docF,flipped,WaffleBoardEdit.transformPlan(docF,defsF,[target.id], {mirror: true}),defsF);
    const fSaved=persisted(flipped);
    const fCopy=WaffleSourceCopy.prepare(fSaved.documents[0],fSaved.library,bytes,{provenance:retained.get(fSaved),project:fSaved});
    const fDirect=WaffleSourceCopy.prepare(flipped.documents[0],flipped.library,bytes,{project:flipped});
    assert.deepEqual(diff(fCopy.bytes,fDirect.bytes).filter(s=>!fillStream.test(s)),[]);
    const fRe=imported(name,fCopy.bytes),fPart=fRe.documents[0].items.find(i=>i.sourceRecord===target.sourceRecord),defsR=new Map(fRe.library.map(d=>[d.id,d]));
    // The board turned the footprint over left to right, the file has it turned over top to bottom: half a turn apart.
    assert.equal(fPart.layer,"Bottom");assert.ok(close(fPart.angle,docF.items.find(i=>i.id===target.id).angle+180));
    WaffleBoardEdit.applyTransform(fRe.documents[0],fRe,WaffleBoardEdit.transformPlan(fRe.documents[0],defsR,[fPart.id], {mirror: true}),defsR);
    const fBackSaved=persisted(fRe);
    const fBack=WaffleSourceCopy.prepare(fBackSaved.documents[0],fBackSaved.library,Buffer.from(fCopy.bytes),{provenance:retained.get(fBackSaved),project:fBackSaved});
    assert.deepEqual(diff(bytes,fBack.bytes).filter(s=>!fillStream.test(s)),[]);
    // When layer flips without a mirrored def, it is still safely refused.
    const sideOnly=clone(pristine);sideOnly.documents[0].items.find(i=>i.kind==="part"&&i.ref==="U1").layer="Bottom";
    assert.throws(()=>prepare(persisted(sideOnly),bytes),/library definition for Component U1 .* differs/);
    assert.throws(()=>WaffleSourceCopy.prepare(sideOnly.documents[0],sideOnly.library,bytes),/library definition for Component U1 .* differs/);
  }

  // Removing a footprint deletes its owned primitives and renumbers WideStrings6, Parameters and IDs; adding/duplicating a footprint stays refused.
  {
    const removed=clone(pristine),docR=removed.documents[0],u1=docR.items.find(i=>i.kind==="part"&&i.ref==="U1");
    docR.items.splice(docR.items.indexOf(u1),1);
    const rSaved=persisted(removed);
    const rCopy=WaffleSourceCopy.prepare(rSaved.documents[0],rSaved.library,bytes,{provenance:retained.get(rSaved),project:rSaved});
    const rDirect=WaffleSourceCopy.prepare(docR,removed.library,bytes,{project:removed});
    assert.deepEqual(diff(rCopy.bytes,rDirect.bytes).filter(s=>!fillStream.test(s)),[]);
    const rAfter=imported(name,rCopy.bytes);
    assert.equal(rAfter.documents[0].items.filter(i=>i.kind==="part").length,pristine.documents[0].items.filter(i=>i.kind==="part").length-1);
    assert.equal(rAfter.documents[0].items.find(i=>i.kind==="part"&&i.ref==="U1"),undefined);
    // Deleting C2 (whose shared 3D modelId precedes U2 and is shared with C1/C3) reorders surviving bodyModels cleanly.
    {
      const remC2=clone(pristine),docC2=remC2.documents[0],c2=docC2.items.find(i=>i.kind==="part"&&i.ref==="C2");
      docC2.items.splice(docC2.items.indexOf(c2),1);
      const c2Saved=persisted(remC2);
      const c2Copy=WaffleSourceCopy.prepare(c2Saved.documents[0],c2Saved.library,bytes,{provenance:retained.get(c2Saved),project:c2Saved});
      const c2Direct=WaffleSourceCopy.prepare(docC2,remC2.library,bytes,{project:remC2});
      assert.deepEqual(diff(c2Copy.bytes,c2Direct.bytes).filter(s=>!fillStream.test(s)),[]);
      assert.equal(imported(name,c2Copy.bytes).documents[0].items.find(i=>i.kind==="part"&&i.ref==="C2"),undefined);
    }
    // Boards with non-empty PadViaCacheLibraryLinksSection safely refuse footprint deletion.
    {
      const pxBytes=fs.readFileSync(path.join(__dirname,"../fixtures/altium/pairs-xsignals/PairsXSignals.PcbDoc"));
      const px=imported("PairsXSignals.PcbDoc",pxBytes),pxDoc=px.documents[0],pxPart=pxDoc.items.find(i=>i.kind==="part");
      pxDoc.items.splice(pxDoc.items.indexOf(pxPart),1);
      assert.throws(()=>prepare(persisted(px),pxBytes),/padviacachelibrarylinkssection/);
    }
    const added=clone(pristine),docA=added.documents[0],copy={...clone(docA.items.find(i=>i.kind==="part"&&i.ref==="U1")),id:"u1-copy",ref:"U9",x:30};
    delete copy.sourceRecord;docA.items.push(copy);
    const addCopy=prepare(persisted(added),bytes);
    const addRe=imported(name,addCopy.bytes).documents[0];
    assert.equal(addRe.items.filter(i=>i.kind==="part").length,pristine.documents[0].items.filter(i=>i.kind==="part").length+1);
    const u9=addRe.items.find(i=>i.kind==="part"&&i.ref==="U9");
    assert.ok(u9&&Math.abs(u9.x-30)<1e-6,"added footprint U9 survives binary source copy");
  }

  // Routing: a new track or via is a copy of a free source record with the same other fields, appended to
  // its stream; a removed one leaves it, and the records after it move down. The stream's count follows.
  {
    const count=(b,key)=>Buffer.from(WaffleIO.streams(b).get(key+"/header")).readUInt32LE(0);
    const routed=clone(pristine),doc=routed.documents[0];
    const track=doc.items.find(i=>i.kind==="track"&&i.layer==="Top"&&!i.sourcePour&&!i.locked);
    const via=doc.items.find(i=>i.kind==="via"&&!i.locked&&i.sourceRecord!=="vias6/data#0");
    const net=doc.items.find(i=>i.kind==="via"&&i.net&&i.net!==via.net).net;
    const newTrack={...clone(track),id:"new-track",points:[[1,-1],[3.54,-1]],width:.3,net};delete newTrack.sourceRecord;
    const newVia={...clone(via),id:"new-via",x:2,y:-2.5,net};delete newVia.sourceRecord;
    doc.items.push(newTrack,newVia);
    const goneTrack=doc.items.findIndex(i=>i.kind==="track"&&!i.sourcePour&&i!==track);
    const removedTrack=doc.items.splice(goneTrack,1)[0];
    const removedVia=doc.items.splice(doc.items.findIndex(i=>i.kind==="via"&&i.sourceRecord==="vias6/data#0"),1)[0];
    assert.ok(goneTrack>=0&&removedTrack.kind==="track"&&removedVia.kind==="via"&&via!==removedVia);
    const copy=prepare(persisted(routed),bytes);
    assert.deepEqual(diff(bytes,copy.bytes),["tracks6/data","vias6/data"]);
    assert.equal(count(copy.bytes,"tracks6"),count(bytes,"tracks6"));
    assert.equal(count(copy.bytes,"vias6"),count(bytes,"vias6"));
    const again=imported(name,copy.bytes).documents[0];
    const close=(a,b)=>Math.abs(a-b)<1.31e-6;
    const t=again.items.filter(i=>i.kind==="track"&&i.points.every((q,k)=>close(q[0],newTrack.points[k][0])&&close(q[1],newTrack.points[k][1])));
    assert.equal(t.length,1);assert.equal(t[0].net,net);assert.ok(close(t[0].width,.3));assert.equal(t[0].layer,"Top");
    assert.ok(again.items.some(i=>i.kind==="via"&&close(i.x,2)&&close(i.y,-2.5)&&i.net===net));
    assert.ok(!again.items.some(i=>i.kind==="via"&&close(i.x,removedVia.x)&&close(i.y,removedVia.y)));
    assert.equal(again.items.length,doc.items.length);
    // Every other source record keeps its bytes: the stream is the original minus one record plus one.
    const before=Buffer.from(WaffleIO.streams(bytes).get("vias6/data")),after=Buffer.from(WaffleIO.streams(copy.bytes).get("vias6/data"));
    assert.equal(after.length,before.length);
    const size=5+321;
    assert.deepEqual(after.subarray(0,before.length-size),before.subarray(size));
    // The new via is the source via's record with only its position, net and nothing else changed.
    const added=after.subarray(before.length-size),at=Number(via.sourceRecord.split("#")[1])*size,template=before.subarray(at,at+size);
    const differing=[...added].flatMap((v,i)=>v!==template[i]?[i]:[]);
    assert.ok(differing.every(i=>(i>=5+3&&i<5+5)||(i>=5+13&&i<5+21)),differing.join(","));
    {
      const more=clone(pristine);more.documents[0].items.push({...newTrack});
      const longer=prepare(persisted(more),bytes);
      assert.deepEqual(diff(bytes,longer.bytes),["tracks6/data","tracks6/header"]);
      assert.equal(count(longer.bytes,"tracks6"),count(bytes,"tracks6")+1);
      // Removing it again gives back every original stream (the container's sector layout is the writer's).
      const back=imported(name,longer.bytes);
      const k=back.documents[0].items.findIndex(i=>i.kind==="track"&&i.sourceRecord==="tracks6/data#"+count(bytes,"tracks6"));
      assert.ok(k>=0);back.documents[0].items.splice(k,1);
      const shorter=prepare(persisted(back),Buffer.from(longer.bytes));
      assert.deepEqual(diff(bytes,shorter.bytes),[]);
    }
    // A new track on a layer no free source track uses has no exact record; a new track in a union is refused; a removed pad has no native form.
    const inner=clone(pristine);inner.documents[0].items.push({...newTrack,layer:"Bottom",keepoutRestrictions:3});
    assert.throws(()=>prepare(persisted(inner),bytes),/No free source track matches/);
    const unioned=clone(pristine);unioned.documents[0].items.push({...newTrack,unionId:"union:made-in-waffle"});
    assert.throws(()=>prepare(persisted(unioned),bytes),/Adding a source object to a union requires editing in Altium/);
    const pad=clone(pristine);pad.documents[0].items.splice(pad.documents[0].items.findIndex(i=>i.kind==="pad"),1);
    assert.throws(()=>prepare(persisted(pad),bytes),/added,? (?:or )?removed/);
  }

  const altered=clone(p);
  altered.documents[0].pcbDrawing.pours[0].subPolygonIndex++;
  assert.throws(()=>prepare(persisted(altered),bytes),/pcbDrawing field changed/);
  const alteredLand=clone(p);
  const tmbPad=alteredLand.library.flatMap(d=>d.footprint?.pads||[]).find(p=>p.stackMode==="tmb");
  tmbPad.padStack.Bottom.w+=.0254;
  const tmbCopy=prepare(persisted(alteredLand),bytes);
  assert.ok(tmbCopy.records.some(r=>r.startsWith("pads6/data#")),"TMB pad stack edit survives binary source copy");
  const alteredShape=clone(p);
  alteredShape.library.find(d=>d.footprint?.shapes?.length).footprint.shapes[0].width+=.1;
  assert.throws(()=>prepare(persisted(alteredShape),bytes),/library definition/);

  // Repeated prepare() calls hit the bounded OLE baseCache without mutating cached records or skipping read-back verifyResult.
  {
    const fresh=imported("FreshCacheTest-"+Date.now()+".PcbDoc",bytes);
    const firstDoc=clone(fresh), firstVia=firstDoc.documents[0].items.find(i=>i.kind==="via"&&!i.locked);
    firstVia.x+=.254;
    const secondDoc=clone(fresh), secondVia=secondDoc.documents[0].items.find(i=>i.kind==="via"&&!i.locked);
    secondVia.x+=.508;
    const s1=reopenAltium(firstDoc,{name:firstDoc.documents[0].sourceName,bytes},entryOf(fresh.documents[0].id));
    retained.set(s1.project,s1.retained);
    const s2=reopenAltium(secondDoc,{name:secondDoc.documents[0].sourceName,bytes},entryOf(fresh.documents[0].id));
    retained.set(s2.project,s2.retained);
    const origOpen=WaffleSourceFile.open;
    let opens=0;
    WaffleSourceFile.open=(...args)=>{opens++;return origOpen(...args);};
    let r1, r2, r3;
    try{
      opens=0; r1=prepare(s1.project,bytes); assert.equal(opens,2,"first prepare parses base + reopened verification");
      opens=0; r2=prepare(s2.project,bytes); assert.equal(opens,1,"second prepare hits baseCache and still parses reopened verification");
      opens=0; r3=prepare(s1.project,bytes); assert.equal(opens,1,"third prepare hits baseCache");
      assert.equal(Buffer.compare(Buffer.from(r1.bytes),Buffer.from(r3.bytes)),0,"cached runs produce byte-identical output");
      assert.notEqual(Buffer.compare(Buffer.from(r1.bytes),Buffer.from(r2.bytes)),0);
      // Explicit undefined own properties (e.g. raw regionShape.sig = undefined stripped by JSON clone in baseCache) do not trigger false diffs.
      const withUndef=clone(s1.project), shapeDef=withUndef.library.find(d=>d.footprint?.shapes?.length);
      if(shapeDef)shapeDef.footprint.shapes[0].sig=undefined;
      withUndef.documents[0].items[0].sig=undefined;
      const r4=WaffleSourceCopy.prepare(withUndef.documents[0],withUndef.library,bytes,{provenance:s1.retained});
      assert.equal(Buffer.compare(Buffer.from(r4.bytes),Buffer.from(r1.bytes)),0,"explicit undefined properties match baseCache clone");
    }finally{ WaffleSourceFile.open=origOpen; }
  }

  // Unsupported part ref edit + via edit under provenance: adapter.plan fallback preserves restoreDefId (only 1 blocker, no bogus library binding error).
  {
    const mixed=clone(p), part=mixed.documents[0].items.find(i=>i.kind==="part"&&i.ref==="U1");
    const via=mixed.documents[0].items.find(i=>i.kind==="via"&&!i.locked);
    const origRef=part.ref, origViaX=via.x;
    part.ref="U999";
    via.x+=.254;
    const savedMixed=persisted(mixed);
    let err;
    try{ prepare(savedMixed,bytes); }catch(e){ err=e; }
    assert.equal(err?.code,"altium_copy_isolatable");
    assert.equal(err?.blockers?.length,1,"expected exactly 1 blocker, got: "+JSON.stringify(err?.blockers));
    assert.match(err.blockers[0],/Only X\/Y translation, rotation, board-side flips/);
    assert.doesNotMatch(err.message,/library binding/);
    const iso=WaffleSourceCopy.prepare(savedMixed.documents[0],savedMixed.library,bytes,{provenance:retained.get(savedMixed),isolate:true});
    assert.equal(iso.isolated,true);
    assert.equal(iso.skipped.length,1);
    const reopenedIso=imported(iso.name,iso.bytes).documents[0];
    assert.ok(Math.abs(reopenedIso.items.find(i=>i.sourceRecord===via.sourceRecord).x-(origViaX+.254))<.00000131);
    assert.equal(reopenedIso.items.find(i=>i.sourceRecord===part.sourceRecord).ref,origRef);
  }

  // Explicit undefined keys (e.g. regionShape.sig = undefined) survive JSON/Format-2 round-trips without breaking library checks.
  {
    const pxBytes=fs.readFileSync(path.join(__dirname,"../fixtures/altium/pairs-xsignals/PairsXSignals.PcbDoc"));
    const px=imported("PairsXSignals.PcbDoc",pxBytes);
    for(const shape of px.library.flatMap(d=>d.footprint?.shapes||[])){
      if(shape.regionShape)assert.equal(Object.hasOwn(shape.regionShape,"sig"),false);
    }
    const jsonRound=JSON.parse(JSON.stringify(px));
    assert.deepEqual(WaffleSourceCopy.prepare(jsonRound.documents[0],jsonRound.library,pxBytes).records,[]);
    const withOwnUndef=JSON.parse(JSON.stringify(pristine));
    const shape=withOwnUndef.library.find(d=>d.footprint?.shapes?.length).footprint.shapes[0];
    shape.sig=undefined;
    assert.deepEqual(WaffleSourceCopy.prepare(withOwnUndef.documents[0],withOwnUndef.library,bytes).records,[]);
    if(shape.regionShape){
      shape.regionShape.sig=undefined;
      assert.deepEqual(WaffleSourceCopy.prepare(withOwnUndef.documents[0],withOwnUndef.library,bytes).records,[]);
    }
  }

  // UnionFeatures and DifferentialPairs6 contain union-level / net-name metadata only, so footprint move/flip/delete and via edits stay lossless.
  {
    const cfb=CFB.read(bytes,{type:"buffer"});
    const cCount=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n,0);return b;};
    const cProp=s=>{const t=Buffer.from(s+"\0","latin1");return Buffer.concat([cCount(t.length),t]);};
    const setCfb=(p,b)=>{const e=CFB.find(cfb,"/"+p);if(e){e.content=b;e.size=b.length;}else CFB.utils.cfb_add(cfb,p,b);};
    setCfb("UnionFeatures/Header",cCount(1));
    setCfb("UnionFeatures/Data",Buffer.concat([cCount(4),cProp("|DEADCOPPER=TRUE")]));
    setCfb("DifferentialPairs6/Header",cCount(1));
    setCfb("DifferentialPairs6/Data",cProp("|SELECTION=FALSE|LAYER=TOP|LOCKED=FALSE|POLYGONOUTLINE=FALSE|USERROUTED=TRUE|KEEPOUT=FALSE|UNIONINDEX=0|POSITIVENETNAME=USB_P|NEGATIVENETNAME=USB_N|NAME=USB|GATHERCONTROL=FALSE|UNIQUEID=DP1"));
    const metaBytes=Buffer.from(CFB.write(cfb,{type:"buffer"}));
    const mp=imported(name,metaBytes);
    const mv=clone(mp),mvU1=mv.documents[0].items.find(i=>i.kind==="part"&&i.ref==="U1");mvU1.x+=1.27;
    assert.ok(prepare(persisted(mv),metaBytes).records.includes(mvU1.sourceRecord));
    const fl=clone(mp),flDefs=new Map(fl.library.map(d=>[d.id,d])),flU1=fl.documents[0].items.find(i=>i.kind==="part"&&i.ref==="U1");
    WaffleBoardEdit.applyTransform(fl.documents[0],fl,WaffleBoardEdit.transformPlan(fl.documents[0],flDefs,[flU1.id], {mirror: true}),flDefs);
    assert.equal(imported(name,prepare(persisted(fl),metaBytes).bytes).documents[0].items.find(i=>i.sourceRecord===flU1.sourceRecord).layer,"Bottom");
    const dl=clone(mp),dlU1=dl.documents[0].items.find(i=>i.kind==="part"&&i.ref==="U1");
    dl.documents[0].items.splice(dl.documents[0].items.indexOf(dlU1),1);
    assert.equal(imported(name,prepare(persisted(dl),metaBytes).bytes).documents[0].items.find(i=>i.kind==="part"&&i.ref==="U1"),undefined);
    const rv=clone(mp),vIdx=rv.documents[0].items.findIndex(i=>i.kind==="via"&&!i.locked);
    rv.documents[0].items.splice(vIdx,1);
    assert.ok(prepare(persisted(rv),metaBytes).records.some(r=>r.startsWith("vias6/data#")));
  }

  // Settled per-sheet componentClasses and poured internal powerPlane regions (plus reordered Altium regions) survive clean source-copy.
  for(const mod of ["sch-objects","hierarchy","board-shape","component-classes","import-link","rules","project-rules","polygon-pour"]){
    require(require("../support/app-source-paths.cjs").appFile(mod+".js"));
  }
  {
    const baseName="PiDP11IOExpander.PcbDoc";
    const baseBytes=fs.readFileSync(path.join(__dirname,"../fixtures/altium/pidp11-io-expander",baseName));
    const parsed=WaffleIO.read(baseName,baseBytes),bdoc=parsed.documents[0];
    const part=bdoc.items.find(i=>i.kind==="part");
    assert.ok(part);
    const cf=WaffleSourceFile.open(baseBytes), clsRaw=cf.read("Classes6/Data");
    const recText="|RECORD=Class|NAME=SheetOne|KIND=1|SUPERCLASS=FALSE|M0="+part.ref+"|";
    const enc=Buffer.alloc(4+recText.length+1);
    enc.writeUInt32LE(recText.length+1,0);enc.write(recText,4,"latin1");enc[4+recText.length]=0;
    const withClassBytes=cf.write(new Map([["classes6/data",Buffer.concat([Buffer.from(clsRaw),enc])]]));
    const prj=imported(baseName,withClassBytes), d=prj.documents[0];
    const schDoc={id:"sch-1",kind:"schematic",name:"SheetOne",items:[{id:"sp-1",kind:"part",ref:part.ref,def:part.def,link:"link-1"}]};
    d.items.find(i=>i.kind==="part"&&i.ref===part.ref).link="link-1";
    prj.documents.push(schDoc);
    WaffleImportLink.settleComponentClasses(prj,prj.documents);
    assert.equal(d.componentClasses?.SheetOne,undefined,"sheet class settled off PCB document");
    assert.ok(WaffleSourceCopy.prepare(d,prj.library,withClassBytes,{provenance:retained.get(prj),project:prj}).bytes);
    const editedProj=clone(prj);
    editedProj.documents[0].componentClasses={...(editedProj.documents[0].componentClasses||{}),CustomUser:[part.ref]};
    assert.throws(()=>WaffleSourceCopy.prepare(editedProj.documents[0],editedProj.library,withClassBytes,{project:editedProj}),/componentClasses field changed/);

    // Reordered Altium regions + poured internal split-plane polygon with no stored Regions6 fill.
    const b6=cf.read("Board6/Data"),dv6=new DataView(b6.buffer,b6.byteOffset,b6.byteLength);
    let tb=Buffer.from(b6.subarray(4,4+(dv6.getUint32(0,true)&0xffffff))).toString("latin1");
    tb=tb.replace("|LAYER1NEXT=32|","|LAYER1NEXT=39|").replace("|LAYER39NEXT=0|","|LAYER39NEXT=32|").replace("|LAYER39PREV=0|","|LAYER39PREV=1|");
    const b6Out=Buffer.alloc(4+tb.length);b6Out.writeUInt32LE(tb.length,0);b6Out.write(tb,4,"latin1");
    const p6=cf.read("Polygons6/Data"),dvp=new DataView(p6.buffer,p6.byteOffset,p6.byteLength);
    const t2=Buffer.from(p6.subarray(4,4+(dvp.getUint32(0,true)&0xffffff))).toString("latin1").replace("LAYER=BOTTOM","LAYER=PLANE1").replace("POLYGONTYPE=Polygon","POLYGONTYPE=Split Plane");
    const enc2=Buffer.alloc(4+t2.length);enc2.writeUInt32LE(t2.length,0);enc2.write(t2,4,"latin1");
    const hdr=Buffer.from(cf.read("Polygons6/Header"));hdr.writeUInt32LE(3,0);
    const planeBytes=cf.write(new Map([["board6/data",b6Out],["polygons6/data",Buffer.concat([Buffer.from(p6),enc2])],["polygons6/header",hdr]]));
    const planeProj=imported(baseName,planeBytes),pd=planeProj.documents[0];
    const defs=new Map(planeProj.library.map(x=>[x.id,x]));
    const planePoly=pd.items.find(i=>i.kind==="polygon"&&i.powerPlane);
    assert.ok(planePoly);
    WafflePolygonPour.adopt(pd,defs,{project:planeProj},false);
    WafflePolygonPour.apply(pd,defs,{project:planeProj,only:[planePoly.id]});
    const altPours=pd.pcbDrawing.pours.filter(r=>r.source==="altium");
    const nonAltPours=pd.pcbDrawing.pours.filter(r=>r.source!=="altium");
    assert.ok(altPours.length>=2);
    pd.pcbDrawing.pours=[...nonAltPours,...altPours.slice().reverse()];
    assert.ok(WaffleSourceCopy.prepare(pd,planeProj.library,planeBytes,{project:planeProj}).bytes);
    const rePlane=persisted(planeProj);
    assert.ok(WaffleSourceCopy.prepare(rePlane.documents[0],rePlane.library,planeBytes,{provenance:retained.get(rePlane),project:rePlane}).bytes);
    const trk=pd.items.find(i=>i.kind==="track"&&i.sourceRecord?.startsWith("tracks6/data#")&&!i.sourcePour);
    trk.width+=0.0254;
    assert.ok(WaffleSourceCopy.prepare(pd,planeProj.library,planeBytes,{project:planeProj}).bytes);
  }
}

let external=0,linkedBoards=0;
if(process.argv.includes("--fixtures")){
  const dir=process.argv[process.argv.indexOf("--fixtures")+1];
  // JSC cannot enumerate host directories. Its runner can pass the same real file names explicitly.
  const namesAt=process.argv.indexOf("--source-files");
  const names=namesAt<0 ? fs.readdirSync(dir) : process.argv.slice(namesAt+1);
  for(const name of names.filter(n=>path.basename(n)===n && /\.(SchDoc|PcbDoc)$/i.test(n))){
    const source=fs.readFileSync(path.join(dir,name)),project=imported(name,source);
    assertNoop(persisted(project),source);
    external++;
  }
  const realBoard=path.join(dir,"qfsae-0.PcbDoc");
  if(fs.existsSync(realBoard)){
    const boardBytes=fs.readFileSync(realBoard);
    for(const reviewedRules of [false,true]){
      const unlinked=legacy(imported("PDP_V3.PcbDoc",boardBytes));
      if(reviewedRules)unlinked.documents[0].appliedSourceRuleRecords=[1];
      bindOlder(unlinked,boardBytes);
      assert.ok(unlinked.documents[0].sourceRules.length);
      linkedBoards++;
    }
    const board=imported("PDP_V3.PcbDoc",boardBytes),doc=board.documents[0];
    const track=doc.items.find(i=>i.kind==="track" && i.layer==="Top" && i.sourceRecord.startsWith("tracks6/data#"));
    const via=doc.items.find(i=>i.kind==="via");
    track.width+=.0254;via.x+=.254;
    const output=prepare(persisted(board),boardBytes);
    assert.deepEqual(new Set(output.records),new Set([track.sourceRecord,via.sourceRecord]));
    const again=imported(output.name,output.bytes).documents[0];
    const actual=key=>again.items.find(i=>i.sourceRecord===key);
    assert.ok(Math.abs(actual(track.sourceRecord).width-track.width)<.00000131);
    assert.ok(Math.abs(actual(via.sourceRecord).x-via.x)<.00000131);
    assert.ok(output.diagnostics.some(line=>line.includes("Repour")));
    const defs=new Map(board.library.map(d=>[d.id,d]));
    const block=WaffleBlocks.capture(doc,defs,[-1000,-1000],[1000,1000],"Reusable layout");
    const copy=WaffleBlocks.prepare(board,block,[1,1]);
    assert.ok(copy.items.length);assert.ok(copy.items.every(i=>!i.sourceRecord));
    doc.items.push(...copy.items);board.library.push(...copy.library);
    assert.throws(()=>prepare(board,boardBytes),/new or unlinked/);
    const older=legacy(imported("PDP_V3.PcbDoc",boardBytes));
    older.documents[0].sourceRules.pop();
    assert.throws(()=>prepare(older,boardBytes),/sourceRules field changed/);

    // Repeated prepare() calls hit the bounded OLE base cache without mutating cached records,
    // and mixed accepted+blocked edits offer partial isolation via {isolate: true}.
    const mixed=imported("PDP_V3.PcbDoc",boardBytes), mdoc=mixed.documents[0];
    const mTrack=mdoc.items.find(i=>i.kind==="track" && i.layer==="Top" && i.sourceRecord.startsWith("tracks6/data#"));
    const mPart=mdoc.items.find(i=>i.kind==="part");
    mTrack.width+=.0508;
    const repeatRes=prepare(persisted(mixed),boardBytes);
    assert.ok(repeatRes.changes.every(c=>typeof c.object==="string" && !/#\d+/.test(c.object)));
    const mFlipped=WaffleBoardEdit.flip(mPart,mixed.library.find(d=>d.id===mPart.def));
    mPart.layer="Bottom"; mPart.def=mFlipped.id; mixed.library.push(mFlipped);
    let isolatedErr;
    try{ prepare(persisted(mixed),boardBytes); } catch(err){ isolatedErr=err; }
    assert.equal(isolatedErr?.code,"altium_copy_isolatable");
    assert.equal(isolatedErr?.canIsolate,true);
    assert.ok(isolatedErr?.acceptedCount>=1);
    const partial=WaffleSourceCopy.prepare(persisted(mixed).documents[0],persisted(mixed).library,boardBytes,{isolate:true});
    assert.equal(partial.isolated,true);
    assert.ok(partial.skipped.some(msg=>msg.includes(mPart.ref)));
    const partialReopen=imported(partial.name,partial.bytes).documents[0];
    assert.ok(Math.abs(partialReopen.items.find(i=>i.sourceRecord===mTrack.sourceRecord).width-mTrack.width)<.00000131);
    assert.equal(partialReopen.items.find(i=>i.sourceRecord===mPart.sourceRecord).layer,"Top");
  }
}
// A project whose numbers are the native file's (a reopened save, or an import: format-2-model.js quantize) is edited
// and the editor repours the polygon around the edit itself. The other source islands still take their exact values
// from the original: the copy writes the track and that polygon's fill.
{
  const name="PiDP11IOExpander.PcbDoc";
  const bytes=fs.readFileSync(path.join(__dirname,"../fixtures/altium/pidp11-io-expander",name));
  const p=persisted(imported(name,bytes)),doc=p.documents[0],defs=new Map(p.library.map(d=>[d.id,d]));
  const track=doc.items.find(i=>i.kind==="track"&&i.layer==="Top"&&i.sourceRecord?.startsWith("tracks6/data#")&&!i.sourcePour);
  track.width+=.0254;
  globalThis.WaffleSignals?.attach?.(p);
  WafflePolygonPour.apply(doc,defs,{project:p,only:[...WafflePolygonPour.affected(doc,[track.id],defs,{project:p})]});
  editAndFill(prepare(p,bytes).records,track.sourceRecord);
}
// The fields one stamp covers (sourceRecordVersion): exact texts, land stacks, copper off its hole, mask openings of filled
// copper, and a region whose two records differ by more than their rounding. An earlier import read none of them, and its
// copy re-reads the source as it did.
{
  const R=WaffleAltiumRecords,top=R.pcbLayerToByte("Top"),silk=R.pcbLayerToByte("Silk"),multi=74;
  const props=text=>{const p=Buffer.from("|"+text+"\0","latin1"),b=Buffer.alloc(4);b.writeUInt32LE(p.length);return Buffer.concat([b,p]);};
  const ticks=mm=>Math.round(mm/2.54e-6);
  const wide=texts=>Buffer.concat(texts.map((s,i)=>{const t=Buffer.from(s?s+"\0":"","utf16le"),h=Buffer.alloc(8);h.writeUInt32LE(i);h.writeUInt32LE(t.length||2,4);return Buffer.concat([h,t]);}));
  // mode at 74, then a diameter for each of the 32 signal layers.
  const via=(x,y,nominal,mode,lands)=>{const v=R.viaRecord({diameter:nominal,drill:.3},[x,y]),d=new DataView(v.buffer);v[5+74]=mode;lands.forEach((mm,i)=>d.setInt32(5+75+4*i,ticks(mm),true));return v;};
  const all=(a,mid,b)=>[a,...Array(30).fill(mid),b];
  // The record of a plain pad ends with an empty details block: give it a full one.
  const padAt=(o,change)=>{const plain=R.padRecord(o,{top:{w:o.w,h:o.h,shape:"round"}},o.drill?multi:top,o.owner===0?{owner:0}:{}),details=plain.length,
    p=R.concatBytes([plain.subarray(0,-4),R.u32Bytes(596),new Uint8Array(596)]);change(new DataView(p.buffer),details-4-120,details);return p;};
  const offset=(x,y)=>(d,g,at)=>{for(let k=0;k<32;k++){d.setInt32(at+275+4*k,ticks(x),true);d.setInt32(at+403+4*k,ticks(y),true);}};
  const fullStack=(d,g,at)=>{d.setUint8(g+62,2);for(let k=0;k<29;k++){d.setInt32(at+4*k,ticks(1.5),true);d.setInt32(at+116+4*k,ticks(1.5),true);d.setUint8(at+232+k,1);}
    d.setInt32(g+29,ticks(1.5),true);d.setInt32(g+33,ticks(1.5),true);};
  // The flat record's corner is 3 ticks from the shape's: further than one rounding.
  const ring=by=>[[2,-12],[4,-12],[4,-14],[2+by,-14]],region=(by,shape)=>R.contourRecord(11,top,[ring(by)],null,"V7_LAYER=TOP|NAME= |KIND=0",shape);
  const mask=(id,index,mm)=>props("PRIMITIVEINDEX="+index+"|PRIMITIVEOBJECTID="+id+"|TYPE=Mask|SOLDERMASKEXPANSIONMODE=Manual|SOLDERMASKEXPANSION_MANUAL="+mm+"mm|PASTEMASKEXPANSIONMODE=None");
  const board=only=>{
    const ole=CFB.utils.cfb_new(),add=(k,v)=>{if(v&&(!only||only.includes(k)))CFB.utils.cfb_add(ole,k+"/Data",Buffer.from(v));};
    CFB.utils.cfb_add(ole,"Board6/Data",props("VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm"));
    add("Components6",props("SOURCEDESIGNATOR=J1|PATTERN=F|X=400mil|Y=400mil|LAYER=TOP|ROTATION= 9.00000000000000E+0001"));
    add("Tracks6",R.trackRecord([1,-1],[3,-1],top,.2,{locked:true}));
    add("Texts6",R.concatBytes(["22kO","PLAIN"].map((text,i)=>R.textRecord({text,x:2,y:-3-i,size:1,width:.1},silk,i,null))));
    add("WideStrings6",wide(["22k\u03a9","PLAIN",""]));
    add("Vias6",R.concatBytes([via(6,-2,.9,1,all(.6,.9,.6)),via(8,-2,.6,2,all(.6,0,.6)),via(10,-2,.6,0,all(.6,0,.6)),via(12,-2,.6,2,all(.6,.2,.6))]));
    add("Pads6",R.concatBytes([padAt({number:"1",x:10.16,y:-10.16,w:1,h:2,drill:.7,owner:0,angle:0},offset(.15,.2)),
      padAt({number:"2",x:14,y:-4,w:1.8,h:1.6,angle:-90},offset(0,.2)),padAt({number:"3",x:14,y:-8,w:4,h:4,drill:.9,angle:0},fullStack),
      padAt({number:"5",x:6,y:-16,w:4,h:4,drill:3,owner:0,angle:0},offset(1.5,0))]));
    add("Fills6",R.fillRecord(6,-6,7,-7,0,top));
    add("Regions6",region(3*2.54e-6,false));add("ShapeBasedRegions6",region(0,true));
    add("ExtendedPrimitiveInformation",Buffer.concat([mask("Region",0,.05),mask("Fill",0,.0508)]));
    return Buffer.from(CFB.write(ole,{type:"buffer"}));
  };
  const bytes=board(),name="Fields.PcbDoc",now=imported(name,bytes);
  assert.equal(now.documents[0].sourceRecordVersion,WafflePCB.recordVersion);
  // The same file as each reading has it (pcb-import.js recordVersion): 0 is what an earlier Waffle kept.
  const reading=(fullRecords,source=bytes,project=now)=>{const p=clone(project),r=WafflePCB.read(name,WaffleIO.streams(source),null,{fullRecords});
    p.library=r.library;p.documents=r.documents.map(d=>({...d,id:project.documents[0].id,sourceSha256:digest(source)}));return Waffle.validate(p);};
  const fresh=reading(1);
  const of=(p,kind)=>p.documents[0].items.filter(i=>i.kind===kind),r4=v=>Math.round(v*1e4)/1e4;
  const padsOf=p=>p.library.flatMap(d=>d.footprint?.pads||[]);
  assert.equal(fresh.documents[0].sourceRecordVersion,1);
  assert.deepEqual(of(fresh,"label").map(i=>i.text),["22k\u03a9","PLAIN"]);
  const [three,mixed,plain,small]=of(fresh,"via");
  assert.deepEqual([three.stackMode,r4(three.diameter),...["Top","Mid","Bottom"].map(k=>r4(three.padStack[k].diameter))],["tmb",.9,.6,.9,.6]);
  assert.deepEqual([mixed.stackMode,r4(mixed.diameter)],[undefined,.6],"no land on a layer: the via's normal one, as an import read it before a bare hole was copper");
  assert.deepEqual([plain.stackMode,r4(plain.diameter)],[undefined,.6],"a simple via has no stack");
  assert.deepEqual([small.stackMode,r4(small.diameter)],[undefined,.6],"a land smaller than the hole is as none");
  const [surface,full]=of(fresh,"pad");
  assert.deepEqual([r4(surface.x),r4(surface.y)],[13.8,-4],"a surface pad is where its copper is");
  assert.deepEqual([full.stackMode,r4(full.padStack.Top.w),r4(full.padStack.Mid.w),r4(full.padStack.Bottom.w)],["tmb",4,1.5,4]);
  const [owned,off]=padsOf(fresh);
  // 0.5 mm of the hole's 3 mm would be outside the land.
  assert.deepEqual([off.number,off.padStack,off.stackMode,r4(off.w),r4(off.drill)],["5",undefined,undefined,4,3]);
  assert.deepEqual([r4(owned.x),r4(owned.y)],[0,0]);
  for(const land of Object.values(owned.padStack))assert.deepEqual([r4(Math.hypot(land.x,land.y)),r4(land.w),r4(land.h)],[.25,1,2]);
  const filled=of(fresh,"graphic").filter(i=>i.layer==="Top");
  assert.deepEqual(filled.map(i=>[i.sourceRecord,r4(i.maskExpansion)]),[["fills6/data#0",.0508],["regions6/data#0",.05]],"one region, and both openings");
  const past=reading(0),doc=past.documents[0];
  assert.equal(doc.sourceRecordVersion,undefined);
  assert.deepEqual(of(past,"label").map(i=>i.text),["22kO","PLAIN"]);
  assert.ok(!doc.items.some(i=>i.stackMode||i.maskExpansion!==undefined)&&!padsOf(past).some(p=>p.padStack));
  assert.deepEqual([r4(of(past,"pad")[0].x),r4(of(past,"pad")[0].y)],[14,-4]);
  assert.equal(of(past,"graphic").filter(i=>i.layer==="Top").length,3,"the region was drawn twice");

  // The reading since a hole without a land is copper of its net (pcb-import.js recordVersion): no land where the file
  // states none. A project stamped with the reading before it still compares its copy with that one.
  const next=reading(2);
  {
    assert.equal(next.documents[0].sourceRecordVersion,2);
    assert.deepEqual(of(next,"via").map(v=>r4(v.padStack?.Mid.diameter??v.diameter)),[.9,0,.6,.2]);
    // (A land that leaves part of its hole out stays on the hole, and the import says so.)
    assert.equal(padsOf(next)[1].padStack,undefined);
    assert.deepEqual(next.documents[0].notes.filter(n=>/on the hole|without a land/.test(n)),["Drilled pads with a hole that is not inside their land on some layers got that land on the hole (1)."]);
  }
  // All three copies are the file itself, and take the edit of any other object and of these.
  for(const project of [fresh,past,next]){
    assertNoop(project,bytes);
    const edit=(kind,n,change,records)=>{
      const p=clone(project),item=of(p,kind)[n];change(item);
      const copy=prepare(p,bytes),again=reading(1,Buffer.from(copy.bytes));
      assert.deepEqual(copy.records,records);
      return of(again,kind)[n];
    };
    const moved=item=>{item.x+=1.27;item.y-=1.27;};
    edit("track",0,i=>{i.width+=.0254;},["tracks6/data#0"]);
    for(const [n,item] of of(fresh,"via").entries()){
      const again=edit("via",n,moved,["vias6/data#"+n]);
      assert.deepEqual([r4(again.x-item.x),r4(again.y-item.y),again.padStack],[1.27,-1.27,item.padStack]);
    }
    // The moved via's record still says that its middle layers have no land, or one smaller than the hole.
    for(const [index,mid] of [[1,0],[3,.2]]){
      const p=clone(project);moved(of(p,"via")[index]);
      const row=copy=>{const d=WaffleIO.streams(copy).get("vias6/data"),n=d.length/4,v=new DataView(d.buffer,d.byteOffset+index*n+5,n-5);return [v.getUint8(74),...[0,1,30,31].map(k=>r4(v.getInt32(75+4*k,true)*2.54e-6))];};
      assert.deepEqual(row(prepare(p,bytes).bytes),[2,.6,mid,mid,.6]);
    }
    const pad=edit("pad",0,moved,["pads6/data#1"]);
    assert.deepEqual([r4(pad.x-surface.x),r4(pad.y-surface.y)],[1.27,-1.27],"the copper moved by as much as the edit");
  }
  // A lock on the region is written to both of its records.
  {
    const p=clone(fresh);of(p,"graphic").find(i=>i.sourceRecord==="regions6/data#0").locked=true;
    const before=WaffleIO.streams(bytes),after=WaffleIO.streams(prepare(p,bytes).bytes);
    for(const key of ["regions6/data","shapebasedregions6/data"])assert.equal([...after.get(key)].filter((v,i)=>v!==before.get(key)[i]).length,1,key);
  }
  // An edit the record cannot say is refused, by name.
  const refused=(kind,n,change,message)=>{const p=clone(fresh);change(of(p,kind)[n]);assert.throws(()=>prepare(p,bytes),message);};
  refused("pad",0,i=>{i.angle=(i.angle||0)+90;},/copper off its centre requires editing in Altium/);
  refused("via",0,i=>{i.diameter+=.1;},/per-layer/);
  // A flipped part takes its pads' offsets with it: X reverses in the pad's own axes.
  {
    const p=clone(fresh),d=p.documents[0],side=()=>d.items.find(i=>i.kind==="part"),part=side();
    const lands=(project,item)=>{const {item:frame,footprint}=Waffle.pcbMirror.placed(item,project.library.find(q=>q.id===item.def).footprint);
      return footprint.pads.filter(q=>q.padStack).flatMap(q=>["Top","Bottom"].map(k=>Waffle.world([q.padStack[k].x,q.padStack[k].y],frame).map(r4)));};
    const defs=new Map(p.library.map(q=>[q.id,q]));
    WaffleBoardEdit.applyTransform(d,p,WaffleBoardEdit.transformPlan(d,defs,[part.id],{mirror:true}),defs);
    const copy=prepare(p,bytes),again=reading(1,Buffer.from(copy.bytes)),back=again.documents[0].items.find(i=>i.kind==="part");
    assert.equal(back.layer,"Bottom");
    assert.deepEqual(lands(again,back),lands(p,side()));
    assert.notDeepEqual(lands(again,back),lands(fresh,of(fresh,"part")[0]));
  }
  // Deleting the last object the stamp was set for leaves a board whose copy still opens.
  {
    const p=imported(name,bytes),d=p.documents[0];d.items=d.items.filter(i=>i.kind!=="via");
    const copy=prepare(p,bytes);assert.equal(of(imported(name,Buffer.from(copy.bytes)),"via").length,0);
  }
  // A pad without a top land is a hole alone. No reading speaks of lands that it left out.
  {
    const bare=(top,mid,low)=>padAt({number:"4",x:16,y:-16,w:2,h:2,drill:.9,angle:0},(d,g,at)=>{fullStack(d,g,at);
      for(let k=0;k<29;k++)for(const o of [0,116])d.setInt32(at+o+4*k,ticks(mid),true);
      [top,top,mid,mid,low,low].forEach((mm,k)=>d.setInt32(g+21+4*k,ticks(mm),true));});
    const read=(pads,options)=>WafflePCB.read(name,new Map([["board6/data",new Uint8Array(props("VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm"))],
      ["vias6/data",R.concatBytes([via(8,-2,.6,2,all(.6,0,.6)),via(9,-2,.6,2,all(.6,0,.5)),via(10,-2,.6,1,all(.6,.5,.6))])],["pads6/data",R.concatBytes(pads)]]),null,{fullRecords:1,...options});
    const out=read([bare(2,0,1.5),bare(2,1.2,1.5),bare(0,1.2,1.5)]),[pad,,hole]=out.documents[0].items.filter(i=>i.kind==="pad");
    for(const fullRecords of [1,2])assert.ok(!read([bare(2,0,1.5)],{fullRecords}).notes.some(n=>/without a land/.test(n)));
    assert.deepEqual(["Top","Mid","Bottom"].map(k=>r4(pad.padStack[k].w)),[2,2,1.5]);assert.deepEqual([hole.holeOnly,hole.padStack],[true,undefined]);
    const lands=out.documents[0].items.filter(i=>i.kind==="via").map(v=>["Top","Inner 1","Bottom"].map(l=>r4(WaffleViaStack.padOn(v,l).diameter)));
    assert.deepEqual(lands,[[.6,.6,.6],[.6,.6,.5],[.6,.5,.6]]);
    // One size that is 0 or below on one middle layer is no land there, and one the hole does not fit in is as none.
    const third=(w,h)=>padAt({number:"6",x:16,y:-16,w:2,h:2,drill:.9,angle:0},(d,g,at)=>{fullStack(d,g,at);d.setInt32(at+4,ticks(w),true);d.setInt32(at+116+4,ticks(h),true);});
    const odd=[[1.5,0],[0,1.5],[-1,1.5],[1.5,-1],[.6,.6],[1.5,.6]],rows=odd.map(q=>third(...q));
    const kept=read(rows),stated=read(rows,{fullRecords:2}),size=out=>out.documents[0].items.filter(i=>i.kind==="pad").map(p=>[r4(p.drill),...["Inner 2","Inner 3"].map(k=>[p.padStack[k].w,p.padStack[k].h].map(r4).join("x"))].join(" "));
    assert.deepEqual(size(kept),odd.map(()=>"0.9 1.5x1.5 2x2"));
    assert.deepEqual(size(stated),["0.9 1.5x1.5 0x0","0.9 1.5x1.5 0x0","0.9 1.5x1.5 0x0","0.9 1.5x1.5 0x0","0.9 1.5x1.5 0.6x0.6","0.9 1.5x1.5 1.5x0.6"]);
  }
  // A layer with the normal land for want of its own has it on the hole, not at the offset that the file states there.
  {
    const component=props("SOURCEDESIGNATOR=J1|PATTERN=F|X=400mil|Y=400mil|LAYER=TOP|ROTATION=0");
    const offsets=(mid,all,fullRecords)=>{
      const o={number:"1",x:10.16,y:-10.16,w:4,h:4,drill:.9,owner:0,angle:0};
      const pad=padAt(o,(d,g,at)=>{if(mid==="tmb"){d.setUint8(g+62,1);for(const k of [29,33])d.setInt32(g+k,0,true);}
        else{fullStack(d,g,at);for(const k of [0,116])d.setInt32(at+4*3+k,ticks(mid),true);}
        for(let k=0;k<32;k++)if(all||k===5)d.setInt32(at+275+4*k,ticks(.3),true);});
      const p=WafflePCB.read(name,new Map([["board6/data",props("VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm")],["components6/data",component],["pads6/data",pad]]),null,{fullRecords}).library[0].footprint.pads[0];
      return ["Top","Mid","Inner 4","Inner 5"].filter(k=>p.padStack[k]).map(k=>[k,r4(p.padStack[k].w),r4((p.padStack[k].x??p.x)-p.x)]);
    };
    assert.deepEqual(offsets(0,true,1),[["Top",4,.3],["Inner 4",1.5,.3],["Inner 5",4,0]]);
    assert.deepEqual(offsets(0,true,2),[["Top",4,.3],["Inner 4",1.5,.3],["Inner 5",0,0]]);
    assert.deepEqual(offsets(4,false,1),[["Top",4,0],["Inner 4",1.5,0],["Inner 5",4,.3]],"a land that holds the hole stays where it is");
    assert.deepEqual(offsets(1.5,false,1),[["Top",4,0],["Inner 4",1.5,0],["Inner 5",1.5,.3]],"alike but for its place");
    assert.deepEqual(offsets("tmb",true,1),[["Top",4,.3],["Mid",0,0]],"a layer without a land that keeps it");
  }
  // A board with none of them is stored without the stamp.
  assert.equal(imported(name,board(["Tracks6"])).documents[0].sourceRecordVersion,undefined);
}
console.log("High-level source copy, persistence, atomic rejection and legacy binding passed. "+external+" external document(s); "+linkedBoards+" verified board binding(s).");
