"use strict";
// (Locks and unions: source-copy-locks.cjs. Objects that turn, come and go, or are routed anew: source-copy-board.cjs.)
const {assert,fs,path,clone,digest,fillStream,editAndFill,prepare,persisted,imported,assertNoop,schFile,legacy,bindOlder,pidpBoard}=require("../support/source-copy.cjs");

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
assert.deepEqual(WaffleAltiumIO.streams(result.bytes).get("unmapped/data"),WaffleAltiumIO.streams(original).get("unmapped/data"));
assert.equal(reopened.documents[0].sourceSha256,digest(result.bytes));
assertNoop(reopened,Buffer.from(result.bytes));
assert.deepEqual(before,original);

// The channel that an import gives the parts of a board (import-link.js) is not an edit of the file. A designator for one
// place of a sheet is one, which the file has no room for.
{
  const {name,bytes}=pidpBoard(), project=imported(name,bytes), part=p=>p.documents[0].items.find(i=>i.kind==="part"&&i.ref==="U1");
  Object.assign(part(project),{link:"au-1@Top/A",sourceLink:"au-1",channel:"Top/A"});
  assertNoop(persisted(project),bytes);
  part(project).x=50.8;
  assert.equal(part(imported(name,prepare(persisted(project),bytes).bytes)).x,50.8);
  const source=schFile(), sheet=imported("Leaf.SchDoc",source);
  sheet.documents[0].items.find(i=>i.ref==="R1").instanceRefs={"Top/A":"R555"};
  assert.throws(()=>prepare(persisted(sheet),source),/R1 .*instanceRefs cannot be transferred/);
}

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
  const {bytes,p,track}=pidpBoard();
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
  const streams=WaffleAltiumIO.streams(current.bytes);
  for(const [key,value] of WaffleAltiumIO.streams(bytes))if(key!=="tracks6/data"&&!fillStream.test(key))assert.deepEqual(streams.get(key),value,key);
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
  const reading=(fullRecords,source=bytes,project=now)=>{const p=clone(project),r=WafflePCB.read(name,WaffleAltiumIO.streams(source),null,{fullRecords});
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
      const row=copy=>{const d=WaffleAltiumIO.streams(copy).get("vias6/data"),n=d.length/4,v=new DataView(d.buffer,d.byteOffset+index*n+5,n-5);return [v.getUint8(74),...[0,1,30,31].map(k=>r4(v.getInt32(75+4*k,true)*2.54e-6))];};
      assert.deepEqual(row(prepare(p,bytes).bytes),[2,.6,mid,mid,.6]);
    }
    const pad=edit("pad",0,moved,["pads6/data#1"]);
    assert.deepEqual([r4(pad.x-surface.x),r4(pad.y-surface.y)],[1.27,-1.27],"the copper moved by as much as the edit");
  }
  // A lock on the region is written to both of its records.
  {
    const p=clone(fresh);of(p,"graphic").find(i=>i.sourceRecord==="regions6/data#0").locked=true;
    const before=WaffleAltiumIO.streams(bytes),after=WaffleAltiumIO.streams(prepare(p,bytes).bytes);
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
