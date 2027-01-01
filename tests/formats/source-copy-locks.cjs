"use strict";
// The source copy of a board whose objects are locked, unlocked and moved, and join or leave a union.
// (Part of source-copy.cjs, which as one suite is too long for a slow Mac.)
const {assert,clone,prepare,persisted,imported,diff,pidpBoard}=require("../support/source-copy.cjs");

{
  const {name,bytes,p,reread}=pidpBoard();
  // A lock is written into the copy: a primitive's flags bit (both records of a paired region), the LOCKED
  // field of a component or polygon. Nothing else in the file changes, and the copy reopens with the new lock.
  assert.equal(persisted(p).documents[0].sourceLockVersion,1,"the stamp survives a native save and reopen");
  const pristine=imported(name,bytes);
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
    const before=WaffleAltiumIO.streams(bytes).get("vias6/data"),after=WaffleAltiumIO.streams(prepare(persisted(unlocked),bytes).bytes).get("vias6/data");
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
}
console.log("Source copy of locks and unions passed.");
