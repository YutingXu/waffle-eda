"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {reopenAltium}=require("../support/altium-folder.cjs"),{exactRows}=require("../support/exact-values.cjs");
const realms=[], end=require("../support/import-worker.cjs")({client:true,configureWorker:realm=>realms.push(realm)});
require(require("../support/app-source-paths.cjs").appFile("pcb-edit.js"));
const C=WaffleTranslatorClient;
const name="PiDP11IOExpander.PcbDoc";
const original={name,bytes:new Uint8Array(fs.readFileSync(path.join(__dirname,"../fixtures/altium/pidp11-io-expander",name)))};

function received(result) {
  // The JSC worker harness has separate realms and a JSON-only structuredClone shim.
  return {model:structuredClone(result.model),report:structuredClone(result.report),
    provenance:{...structuredClone({...result.provenance,files:[]}),files:result.provenance.files.map(f=>
      ({...structuredClone({...f,bytes:undefined}),bytes:new Uint8Array(f.bytes)}))}};
}
// A block with one of the board's own values changed: the import's first, one tick on.
function otherValue(text) {
  const [row]=exactRows(text), writer=WaffleFormat2Units.exactWriter();
  writer.add(row.owner,row.id,row.recordKind,row.property.slice(1).split("/"),row.nativeValue/1e6+.00000254,"length");
  return writer.text();
}
// The importers hand one point, outline or font to several owners. Of an imported project each owner has its own, or an edit of
// one would change the others.
function nothingShared(project,file) {
  const seen=new Map();
  (function visit(value,at) {
    if(value===null || typeof value!=="object")return;
    assert.ok(!seen.has(value),file+" has one object as "+seen.get(value)+" and "+at);
    seen.set(value,at);
    for(const key of Object.keys(value))visit(value[key],at+"/"+key);
  })(project,"");
}
// The exact values that an import keeps beside its rounded design are those that a save of the unrounded design records:
// each number the file rounds has its value, whoever shares it (a region's sides share their corners and its outline).
// Without one of them the import's source copy is refused, and an export writes the rounded number.
async function everyExactValue() {
  const fixtures=path.join(__dirname,"../fixtures"), altium="altium/pidp11-io-expander/PiDP11IOExpander";
  for(const [file,translator] of [[altium+".PcbDoc","altium"],[altium+".SchDoc","altium"],["altium/pairs-xsignals/PairsXSignals.PcbDoc","altium"],
    ["import/demo.kicad_pcb","kicad"],["census/kicad/census.kicad_pcb","kicad"],["census/eagle/census.brd","eagle"]]) {
    const source={name:path.basename(file),bytes:new Uint8Array(fs.readFileSync(path.join(fixtures,file)))};
    const realm=realms.at(-1), model=realm.WaffleFormat2Model;
    let recorded;
    realm.WaffleFormat2Model={...model,quantize(project,...rest){recorded=model.fromEditor(project).residuals;return model.quantize(project,...rest);}};
    const read=await C.import([source],{translator});
    nothingShared(read.model,file);
    const result=received(read);
    realm.WaffleFormat2Model=model;
    const text=row=>[row.owner,row.id,row.recordKind,row.property,row.unit,row.nativeValue,row.numerator,row.denominator].join(" ");
    const kept=exactRows(result.provenance.exactValues).map(row=>({...row,numerator:String(BigInt(row.numerator)-BigInt(row.nativeValue)*BigInt(row.denominator))}))
      .filter(row=>!WaffleFormat2Units.sweepRounding(row.property.split("/").at(-1),row));
    assert.ok(recorded.length,file+" has values between the native nanometres");
    assert.deepEqual(kept.map(text).sort(),Array.from(recorded,text).sort(),file);
    if(translator!=="altium")continue;
    const saved=reopenAltium(result,source,undefined,{loadModels:false}), document=saved.model.documents.find(d=>d.sourceSha256 || d.items.length);
    const copy=await C.export("altium-source-copy",saved.model,{scope:"document",documentId:document.id,original:source,provenance:[saved.retained]});
    assert.deepEqual(copy.files[0].bytes,source.bytes,file+" saved and reopened gives its source back");
  }
  console.log("PASS every import shares no object between owners and keeps the exact value of each number its save rounds, and an Altium one gives its source back after a reopen");
}
async function main(){
  const imported=received(await C.import([original],{translator:"altium"}));
  await everyExactValue();
  const firstBoard=imported.model.documents.find(d=>d.kind==="pcb");
  const initial=await C.export("altium-source-copy",imported.model,{scope:"document",documentId:firstBoard.id,
    original,provenance:[imported.provenance]});
  assert.deepEqual(initial.files[0].bytes,original.bytes,"source copy also works before the first native save");
  const saved=reopenAltium(imported,original,undefined,{loadModels:false});
  const project=saved.model, board=project.documents.find(d=>d.kind==="pcb");
  const copy=(model=project,groups=[saved.retained],input=original)=>C.export("altium-source-copy",model,
    {scope:"document",documentId:board.id,original:input,provenance:groups});
  const result=await copy();
  assert.deepEqual(result.files[0].bytes,original.bytes);
  assert.equal(saved.modelReads,0);
  for(const update of [
    group=>{group.exactValues=undefined;},
    group=>{group.exactValues=otherValue(group.exactValues);},
    group=>{group.precision.documents=[];}]) {
    const group=structuredClone(saved.retained);update(group);
    await assert.rejects(()=>copy(project,[group]),/retained precision/);
  }
  await assert.rejects(()=>copy(project,[saved.retained,saved.retained]),/unique retained binding/);
  await assert.rejects(()=>copy(project,[]),/imported from an Altium binary source/);
  const other={name,bytes:original.bytes.slice()};other.bytes[other.bytes.length-1]^=1;
  await assert.rejects(()=>copy(project,[saved.retained],other),/recorded import digest/);
  const changed=structuredClone(project), edited=changed.documents.find(d=>d.id===board.id);
  edited.outline[0][0]+=0.000001;
  await assert.rejects(()=>copy(changed),/outline field changed/);
  const changedTerminal=structuredClone(project), placed=board.items.find(i=>i.ref==="J4");
  const definition=changedTerminal.library.find(row=>row.id===placed.def);
  const widened=definition.footprint.pads[0];
  widened.w=widened.padStack.Top.w+=0.0254;
  const padEdited=await copy(changedTerminal);
  assert.ok(Array.from(padEdited.details.records).some(r=>r.startsWith("pads6/data#")));
  const changedShape=structuredClone(project), shapeDef=changedShape.library.find(row=>row.id===placed.def);
  shapeDef.footprint.shapes[0].width=(shapeDef.footprint.shapes[0].width||0.1)+0.1;
  await assert.rejects(()=>copy(changedShape),/library definition for Component J4 .* differs from the source/);
  const polygonEdit=structuredClone(project), polygon=polygonEdit.documents.find(d=>d.id===board.id)
    .items.find(i=>i.kind==="polygon" && i.copperBasis);
  assert.ok(polygon?.points?.length,"the fixture contains a certified filled polygon");
  polygon.points[0][0]+=.0254;
  await assert.rejects(()=>copy(polygonEdit),/Only the lock of a source polygon/);
  const donor=structuredClone(project), alias=donor.documents.find(d=>d.id===board.id).bodyModels[0];
  alias.model.sha256="b".repeat(64);
  await assert.rejects(()=>copy(donor),/bodyModels field changed/);
  const replaced=structuredClone(project);
  replaced.documents.find(d=>d.id===board.id).bodyModels[0].stepText="different model";
  await assert.rejects(()=>copy(replaced),/bodyModels field changed/);
  const unlinked=structuredClone(saved.retained);
  for(const field of unlinked.fields) {
    if(field.type==="document" && field.id===board.id)delete field.values.sourceSha256;
    if(field.type==="item"){delete field.values.sourceRecord;delete field.values.schSource;}
  }
  const review=await copy(project,[unlinked]), binding=review.details.binding;
  assert.equal(review.files.length,0);
  assert.equal(binding.identities.length,board.items.length);
  const explicit={fields:[{type:"document",id:board.id,values:{sourceSha256:binding.sha256}},
    ...binding.identities.map(({id,...values})=>({type:"item",id,values}))]};
  assert.deepEqual((await copy(project,[explicit,unlinked])).files[0].bytes,original.bytes);
  const moved=structuredClone(project), active=moved.documents.find(d=>d.id===board.id);
  const track=active.items.find(i=>i.kind==="track" && i.layer==="Top" && !i.sourcePour);
  track.width+=.0254;
  await assert.rejects(()=>copy(moved,[unlinked]),/older import has edited or reordered/);
  const output=await copy(moved);
  // The wider track changes the pour around it: the copy holds the track and the pour engine's new fill.
  const records=Array.from(output.details.records);
  assert.equal(records.filter(r=>r.startsWith("tracks6/data#")).length,1);
  assert.ok(records.some(r=>r.startsWith("regions6/data#"))&&records.every(r=>/^(?:tracks6|regions6|shapebasedregions6)\/data#\d+$/.test(r)),records.join(" "));
  const before=WaffleSourceFile.open(original.bytes), after=WaffleSourceFile.open(output.files[0].bytes);
  const changedStreams=before.paths().filter(p=>WaffleSourceFile.sha256(before.read(p))!==WaffleSourceFile.sha256(after.read(p)));
  assert.ok(changedStreams.map(p=>p.toLowerCase()).every(p=>/^(?:tracks6\/data|(?:shapebased)?regions6\/(?:data|header))$/.test(p)),changedStreams.join(" "));
  assert.ok(output.details.diagnostics.some(line=>/pour fill was written/.test(line)));
  {
    const key=r=>[r.layer,r.net||"",r.count,r.data].join("|");
    // The engine pours the editor project, as the outputs do.
    const legacy=WaffleTranslatorProvenance.toLegacy(structuredClone(moved),[saved.retained]),doc=legacy.documents.find(d=>d.id===board.id);
    const poured=WafflePolygonPour.outputCopper(doc,new Map(legacy.library.map(d=>[d.id,d])),{project:legacy,evaluatedOnly:true}).regions.filter(r=>r.polygon!=null);
    const reread=received(await C.import([{name,bytes:output.files[0].bytes}],{translator:"altium"})).model.documents.find(d=>d.kind==="pcb");
    const stored=reread.pcbDrawing.pours.filter(r=>r.polygon!=null);
    // A fresh import names the polygons anew; this board has one pour per layer.
    for(const layer of ["Top","Bottom"])
      assert.deepEqual(stored.filter(r=>r.layer===layer).map(key),poured.filter(r=>r.layer===layer).map(key),"the copy stores the engine's "+layer+" fill");
  }
  assert.deepEqual((await copy()).files[0].bytes,original.bytes,"unchanged source and design still reproduce the original after rejected attempts");
  console.log("PASS retained Altium source copy through the registered worker: exact original, scoped precision, model identity and one edited stream");
  await pairedRepour();
}
async function pairedRepour() {
  const dir=path.join(__dirname,"../fixtures/altium/pidp11-io-expander");
  const inputs=["PCB-PiDP11IOExpander.PrjPcb","PiDP11IOExpander.SchDoc",name].map(n=>({name:n,bytes:new Uint8Array(fs.readFileSync(path.join(dir,n)))}));
  const imported=received(await C.import(inputs,{translator:"altium"})), working=imported.model;
  const first=reopenAltium(imported,original,undefined,{loadModels:false});
  const pcb=working.documents.find(d=>d.kind==="pcb");
  const field=imported.provenance.fields.find(r=>r.type==="item" && r.values.sourceRecord==="tracks6/data#131");
  const trace=pcb.items.find(i=>i.id===field.id);
  assert.equal(trace.width,.1524);
  const polygon=pcb.items.find(i=>i.kind==="polygon" && i.layer===trace.layer && !i.shelved && !i.cutout);
  assert.ok(polygon);
  const defs=new Map(working.library.map(d=>[d.id,d]));
  WafflePolygonPour.adoptSourceCopper(working);
  trace.width=.1778;
  WafflePolygonPour.apply(pcb,defs,{project:working,only:[polygon.id]});
  assert.ok(pcb.pcbDrawing.pours.some(r=>r.polygon===polygon.id && !Object.hasOwn(r,"source")));
  assert.ok(pcb.pcbDrawing.pours.some(r=>r.polygon!==polygon.id && r.source==="altium"));
  const copy=(model,proof)=>C.export("altium-source-copy",model,{documentId:pcb.id,provenance:[proof],original});
  const warm=await copy(working,first.retained), saved=reopenAltium(imported,original,first.entry,{loadModels:false});
  const board=p=>p.documents.find(d=>d.id===pcb.id);
  const fresh=board(saved.model);
  assert.ok(!fresh.pcbDrawing.pourSignatures);
  const result=await copy(saved.model,saved.retained);
  assert.deepEqual(result.files[0].bytes,warm.files[0].bytes);
  // The copy holds the edited track and the polygon's native repour, in place of its stored islands.
  const written=Array.from(result.details.records);
  assert.equal(written[0],"tracks6/data#131");
  assert.ok(written.length>1&&written.slice(1).every(r=>/^(?:shapebased)?regions6\/data#\d+$/.test(r)),written.join(" "));
  {
    const key=r=>[r.layer,r.net||"",r.count,r.data].join("|");
    const reread=received(await C.import([{name,bytes:result.files[0].bytes}],{translator:"altium"})).model.documents.find(d=>d.kind==="pcb");
    assert.deepEqual(reread.pcbDrawing.pours.filter(r=>r.layer===polygon.layer).map(key),
      pcb.pcbDrawing.pours.filter(r=>r.polygon===polygon.id).map(key),"the copy stores the native repour");
    assert.deepEqual(reread.pcbDrawing.pours.filter(r=>r.layer!==polygon.layer).map(key),
      pcb.pcbDrawing.pours.filter(r=>r.polygon!==polygon.id&&r.polygon!=null).map(key),"the other pour keeps its stored islands");
  }
  {
    // A file of an earlier build: the repour signed while the board named Mechanical 1 so.
    const older=structuredClone(saved.model), b=board(older), named=k=>k==="Mechanical"?"Mechanical 1":k;
    b.items=b.items.map(i=>WaffleLayers.withLayers(i,named));
    const p=b.items.find(i=>i.id===polygon.id), inputs=WafflePolygonPour.polygonSignatures(b,new Map(older.library.map(d=>[d.id,d])),{project:older})[p.id];
    assert.notEqual(inputs,p.copperBasis.inputs);
    p.copperBasis={...p.copperBasis,inputs};
    Waffle.validate(older);
    // One session is first asked for a copy after an edit beside that repour, then after another edit in place of it.
    const wider=(model,layer)=>{const m=structuredClone(model);board(m).items.find(i=>i.kind==="track"&&i.layer===layer&&!i.sourcePour&&i.id!==trace.id).width+=.0254;return copy(m,saved.retained);};
    const refused=/pcbDrawing field changed/, other=polygon.layer==="Top"?"Bottom":"Top";
    await assert.rejects(()=>wider(saved.model,polygon.layer),refused);
    await assert.rejects(()=>wider(older,polygon.layer),refused);
    assert.deepEqual((await wider(older,other)).files[0].bytes,(await wider(saved.model,other)).files[0].bytes);
    assert.deepEqual((await copy(older,saved.retained)).files[0].bytes,warm.files[0].bytes);
  }
  {
    // Both pours refilled, one of them by a build with another signature: the copy is the same, also after a look at the board.
    const all=pcb.items.filter(i=>i.kind==="polygon"&&!i.cutout&&!i.shelved).map(i=>i.id), both=structuredClone(saved.model), b=board(both), index=new Map(both.library.map(d=>[d.id,d]));
    WaffleSignals.attach(both);
    WafflePolygonPour.apply(b,index,{project:both,only:all});
    // Where this session has the signatures of the pours, a copy signs the board once, to write it.
    const realm=realms.at(-1), engine=realm.WafflePolygonPour;
    let signed=0;
    realm.WafflePolygonPour={...engine,polygonSignatures(...args){signed++;return engine.polygonSignatures(...args);}};
    const known=(await copy(both,saved.retained)).files[0].bytes;
    assert.equal(signed,1);
    realm.WafflePolygonPour=engine;
    delete b.pcbDrawing.pourSignatures; delete b.pcbDrawing.pourSignatureVersion;
    const bytes=(await copy(both,saved.retained)).files[0].bytes;
    assert.deepEqual(known,bytes);
    const words=WafflePolygonPour.polygonSignatures(b,index,{project:both,signatureVersion:5});
    const row=b.items.find(i=>i.id===polygon.id);
    row.copperBasis={...row.copperBasis,inputs:words[row.id]};
    for (const looked of [false,true]) {
      const mixed=structuredClone(both);
      WaffleSignals.attach(mixed);
      if (looked) assert.deepEqual(WafflePolygonPour.stale(board(mixed),index,{project:mixed}),[]);
      assert.deepEqual((await copy(mixed,saved.retained)).files[0].bytes,bytes,looked?"looked at":"not looked at");
    }
  }
  for (const key of ["inputs","contours"]) {
    const changed=structuredClone(saved.model), p=board(changed).items.find(i=>i.id===polygon.id);
    p.copperBasis[key]="unverified";
    await assert.rejects(()=>copy(changed,saved.retained),/pcbDrawing field changed/);
  }
  const other=structuredClone(saved.model), island=board(other).pcbDrawing.pours.find(r=>r.source==="altium");
  island.polygon=polygon.id;
  await assert.rejects(()=>copy(other,saved.retained),/pcbDrawing field changed/);
  const {exactValues,...values}=imported.provenance;
  assert.ok(exactValues);
  const older=reopenAltium({...imported,provenance:values},original,undefined,{loadModels:false});
  await assert.rejects(()=>copy(saved.model,older.retained),/retained precision/,
    "a proof from the edited conversion cannot impersonate the source");
  await offGridArcs();
  await emptyStoredPolygon(dir);
  await kindReadSince(dir);
  await importOfAnEarlierBuild();
  await advancedEdits(dir);
  console.log("PASS paired Altium source and native repour keep independent precision, certified contours, owner and original bytes");
}
// An arc is stored as start and sweep and edited as start and end. Its angles between two steps of the stored grid are kept
// in the block, and saving the board again adds nothing to them. An earlier build stored the rounding error of the
// sweep as a row of its own: such a board copies as well, but not one whose rows say anything else.
async function offGridArcs() {
  const file=WaffleSourceFile.open(original.bytes),arcs=file.read("Arcs6/Data").slice(),v=new DataView(arcs.buffer);
  let count=0;
  for(let at=0;at<arcs.length;at+=5+v.getUint32(at+1,true),count++){v.setFloat64(at+30,10.1234567891234+count,true);v.setFloat64(at+38,70.7654321098765+2.3*count,true);}
  assert.ok(count>1);
  const source={name,bytes:file.write(new Map([["Arcs6/Data",arcs]]))};
  const imported=received(await C.import([source],{translator:"altium"})),saved=reopenAltium(imported,source,undefined,{loadModels:false});
  const board=saved.model.documents.find(d=>d.kind==="pcb"),group=saved.retained;
  const copy=g=>C.export("altium-source-copy",saved.model,{documentId:board.id,provenance:[g],original:source});
  assert.deepEqual(Array.from(group.precision.rows),[],"a save adds no exact values of its own");
  assert.deepEqual((await copy(group)).files[0].bytes,source.bytes);
  const sweeps=exactRows(group.exactValues).filter(r=>r.property.endsWith("/sweep"));
  assert.ok(sweeps.length>1);
  const stored=(numerator,denominator,step=0)=>{
    const g=structuredClone(group);
    g.precision.rows=sweeps.map(({owner,id,property,recordKind,unit,nativeValue})=>({owner,id,property,recordKind,unit,nativeValue:nativeValue+step,numerator,denominator,
      fingerprint:WaffleSourceFile.sha256(new TextEncoder().encode(WaffleFormat2.canonical({owner,id,property,value:nativeValue+step})))}));
    return g;
  };
  for(const numerator of ["1","-3"])assert.deepEqual((await copy(stored(numerator,"50000"))).files[0].bytes,source.bytes);
  for(const other of [stored("1","4"),stored("1","50000",1),{...stored("1","50000"),exactValues:undefined}])await assert.rejects(()=>copy(other),/retained precision/);
}
async function advancedEdits(dir) {
  const inputs=["PCB-PiDP11IOExpander.PrjPcb","PiDP11IOExpander.SchDoc","PiDP11IOExpander.PcbDoc"].map(n=>({name:n,bytes:new Uint8Array(fs.readFileSync(path.join(dir,n)))}));
  const imp=received(await C.import(inputs,{translator:"altium"})),saved=reopenAltium(imp,original,undefined,{loadModels:false});
  const flipModel=structuredClone(saved.model),flipPcb=flipModel.documents.find(d=>d.kind==="pcb"),defsF=new Map(flipModel.library.map(d=>[d.id,d]));
  const u1=flipPcb.items.find(i=>i.kind==="part"&&i.ref==="U1");
  WaffleBoardEdit.applyTransform(flipPcb,flipModel,WaffleBoardEdit.transformPlan(flipPcb,defsF,[u1.id], {mirror: true}),defsF);
  WafflePolygonPour.adoptSourceCopper(flipModel);
  WafflePolygonPour.apply(flipPcb,defsF,{project:flipModel});
  const flipped=await C.export("altium-source-copy",flipModel,{documentId:flipPcb.id,provenance:[saved.retained],original});
  const flipRe=received(await C.import([{name,bytes:flipped.files[0].bytes}],{translator:"altium"}));
  assert.equal(flipRe.model.documents[0].items.find(i=>i.kind==="part"&&i.ref==="U1").layer,"Bottom");
  const delModel=structuredClone(saved.model),delPcb=delModel.documents.find(d=>d.kind==="pcb");
  const delPart=delPcb.items.find(i=>i.kind==="part"&&i.ref==="U1");
  delPcb.items.splice(delPcb.items.indexOf(delPart),1);
  WafflePolygonPour.adoptSourceCopper(delModel);
  WafflePolygonPour.apply(delPcb,new Map(delModel.library.map(d=>[d.id,d])),{project:delModel});
  const deleted=await C.export("altium-source-copy",delModel,{documentId:delPcb.id,provenance:[saved.retained],original});
  const delRe=received(await C.import([{name,bytes:deleted.files[0].bytes}],{translator:"altium"}));
  assert.equal(delRe.model.documents[0].items.find(i=>i.kind==="part"&&i.ref==="U1"),undefined);
  assert.equal(delRe.model.documents[0].items.filter(i=>i.kind==="part").length,flipPcb.items.filter(i=>i.kind==="part").length-1);
  const uModel=structuredClone(saved.model),uPcb=uModel.documents.find(d=>d.kind==="pcb");
  const tr=uPcb.items.find(i=>i.kind==="track"&&!i.sourcePour&&!i.unionId),part=uPcb.items.find(i=>i.kind==="part"&&!i.unionId);
  tr.unionId="union:worker-test";part.unionId="union:worker-test";
  const unioned=await C.export("altium-source-copy",uModel,{documentId:uPcb.id,provenance:[saved.retained],original});
  const uRe=received(await C.import([{name,bytes:unioned.files[0].bytes}],{translator:"altium"}));
  assert.ok(uRe.model.documents[0].items.find(i=>i.kind==="part"&&i.ref===part.ref).unionId);
  assert.equal(uRe.model.documents[0].items.find(i=>i.kind==="part"&&i.ref===part.ref).unionId,
    uRe.model.documents[0].items.find(i=>i.id!==part.id&&i.unionId&&i.unionId===uRe.model.documents[0].items.find(x=>x.kind==="part"&&x.ref===part.ref).unionId).unionId);
}
// The board with one layer of its footprints' artwork and its 3D bodies on Mechanical 1.
function onMechanical1(bytes) {
  const file=WaffleSourceFile.open(bytes),replacements=new Map(),field="V7_LAYER=MECHANICAL";
  for(const [stream,layer] of [["Tracks6/Data",58],["ComponentBodies6/Data",62],["ShapeBasedComponentBodies6/Data",62]]){
    const data=file.read(stream).slice(),v=new DataView(data.buffer);
    for(let pos=0,end;pos<data.length;pos=end){
      end=pos+5+v.getUint32(pos+1,true);
      if(data[pos+5]!==layer)continue;
      data[pos+5]=57;
      const at=String.fromCharCode(...data.subarray(pos,end)).indexOf(field);
      if(at>=0)data[pos+at+field.length]="1".charCodeAt(0);
    }
    replacements.set(stream,data);
  }
  return file.write(replacements);
}
// Earlier builds stored Mechanical 1 by that name, and addressed the exact values of a shape or a body over it.
async function importOfAnEarlierBuild() {
  const source={name,bytes:onMechanical1(original.bytes)};
  const imported=received(await C.import([source],{translator:"altium"})),saved=reopenAltium(imported,source,undefined,{loadModels:false});
  const paths=exactRows(saved.retained.exactValues).map(row=>row.property.split("/")).filter(p=>p[1]==="footprint"&&p[2]==="shapes");
  // Not the arcs: JavaScript engines round the sines of their points differently, and an address is made over those.
  const arcs=new Set(paths.filter(p=>p[5]==="arc").map(p=>p[3])),addresses=new Set(paths.map(p=>p[3]).filter(a=>!arcs.has(a)));
  assert.ok(arcs.size&&addresses.size,"the board has both arcs and straight shapes");
  assert.equal(WaffleSourceFile.sha256(new TextEncoder().encode([...addresses].sort().join())),"869d396cbbd46f7c437f3107d4ceb74316fba7760fa390f1d97fb050890d5f71","the addresses are the ones of an earlier build");
  const boardOf=p=>p.documents.find(d=>d.kind==="pcb"),older=structuredClone(saved.model),b=boardOf(older);
  const named=row=>WaffleLayers.withLayers(row,k=>k==="Mechanical"?"Mechanical 1":k),count=()=>JSON.stringify(older).split('"Mechanical 1"').length-1;
  b.items=b.items.map(named);
  for(const def of older.library)def.footprint.shapes=def.footprint.shapes.map(named);
  assert.equal(count(),92+23+4,"footprint shapes, bodies and the board's own artwork");
  const inputs=WafflePolygonPour.polygonSignatures(b,new Map(older.library.map(d=>[d.id,d])),{project:older});
  for(const p of b.items)if(p.copperBasis){assert.notEqual(inputs[p.id],p.copperBasis.inputs);p.copperBasis={...p.copperBasis,inputs:inputs[p.id]};}
  Waffle.validate(older);
  const copy=model=>C.export("altium-source-copy",model,{documentId:b.id,provenance:[saved.retained],original:source});
  assert.deepEqual((await copy(older)).files[0].bytes,source.bytes,"the board that nobody edited");
  // (Of the two pours, each of the first two edits changes its own: the other keeps the fill Altium stored.)
  const wider=layer=>items=>{items.find(i=>i.kind==="track"&&i.layer===layer&&!i.sourcePour).width+=.0254;};
  for(const edit of [wider("Top"),wider("Bottom"),
    items=>{const part=items.find(i=>i.kind==="part"&&i.ref==="U1");assert.ok(part.bodies3d.length);part.x+=2.54;}]) {
    const edited=model=>{const m=structuredClone(model);edit(boardOf(m).items);return copy(m);};
    const {files,details}=await edited(older),now=await edited(saved.model);
    assert.deepEqual(Array.from(details.diagnostics),Array.from(now.details.diagnostics));
    assert.deepEqual(files[0].bytes,now.files[0].bytes,"an edit writes what it writes on a board imported now");
  }
}
async function emptyStoredPolygon(dir) {
  // If another polygon on the board had 0 stored islands and gains copper after an edit, it stays retained/stale instead of aborting the copy.
  const file=WaffleSourceFile.open(original.bytes),replacements=new Map();
  for(const pathKey of ["Regions6/Data","ShapeBasedRegions6/Data"]){
    const bytes=file.read(pathKey),v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),kept=[];
    let count=0;
    for(let pos=0;pos<bytes.length;){
      const size=v.getUint32(pos+1,true)&0xffffff,end=pos+5+size,poly=v.getUint16(pos+5+5,true),owner=v.getUint16(pos+5+7,true);
      if(poly===1&&owner===0xffff){pos=end;continue;}
      kept.push(bytes.subarray(pos,end));count++;pos=end;
    }
    const joined=new Uint8Array(kept.reduce((n,p)=>n+p.length,0));let c=0;for(const p of kept){joined.set(p,c);c+=p.length;}
    replacements.set(pathKey,joined);
    const hdr=new Uint8Array(4);new DataView(hdr.buffer).setUint32(0,count,true);
    replacements.set(pathKey.replace(/\/Data$/,"/Header"),hdr);
  }
  const thinned={name,bytes:file.write(replacements)};
  const inputs=["PCB-PiDP11IOExpander.PrjPcb","PiDP11IOExpander.SchDoc"].map(n=>({name:n,bytes:new Uint8Array(fs.readFileSync(path.join(dir,n)))}));
  inputs.push(thinned);
  const imp=received(await C.import(inputs,{translator:"altium"})),saved=reopenAltium(imp,thinned,undefined,{loadModels:false});
  const pcb=saved.model.documents.find(d=>d.kind==="pcb"),defs=new Map(saved.model.library.map(d=>[d.id,d]));
  const field=imp.provenance.fields.find(r=>r.type==="item"&&r.values.sourceRecord==="tracks6/data#131");
  WafflePolygonPour.adoptSourceCopper(saved.model);
  pcb.items.find(i=>i.id===field.id).width=.1778;
  WafflePolygonPour.apply(pcb,defs,{project:saved.model});
  const out=await C.export("altium-source-copy",saved.model,{documentId:pcb.id,provenance:[saved.retained],original:thinned});
  assert.ok(out.details.diagnostics.some(line=>/has no stored fill record/.test(line)),out.details.diagnostics.join("\n"));
}
// A sheet states Standard (No BOM) in a field that earlier imports did not read: a project saved from one has the plain type, and
// one definition for parts that are two now. It still gives its source back, and takes an edit.
async function kindReadSince(dir) {
  const sheet="PiDP11IOExpander.SchDoc",file=WaffleSourceFile.open(new Uint8Array(fs.readFileSync(path.join(dir,sheet)))),R=WaffleAltiumRecords;
  const bytes=Buffer.from(file.read("FileHeader")),blocks=[];
  for(let pos=0;pos<bytes.length;){const end=pos+4+(bytes.readUInt32LE(pos)&0xffffff);blocks.push(bytes.subarray(pos,end));pos=end;}
  const at=blocks.findIndex(b=>/\|RECORD=1\|LibReference=MCS04020C1801FE000\|/i.test(b.toString("latin1")));
  blocks[at]=R.textBlock(blocks[at].toString("latin1",4).replace(/\0$/,"")+"|ComponentKindVersion2=5");
  const source={name:sheet,bytes:file.write(new Map([["FileHeader",R.concatBytes(blocks)]]))};
  const {model,retained}=reopenAltium(received(await C.import([source],{translator:"altium"})),source,undefined,{loadModels:false});
  const doc=model.documents.find(d=>d.items.length),[typed]=model.library.filter(d=>d.componentKind),twin=model.library.find(d=>d.name===typed.name&&d!==typed);
  assert.equal(typed.componentKind,"standardNoBom");
  const copy=async()=>(await C.export("altium-source-copy",model,{documentId:doc.id,provenance:[retained],original:source})).files[0].bytes;
  assert.deepEqual(await copy(),source.bytes);
  for(const i of doc.items)if(i.def===typed.id)i.def=twin.id;
  model.library=model.library.filter(d=>d!==typed);
  assert.deepEqual(await copy(),source.bytes,"a project saved by an earlier import");
  doc.items.find(i=>i.kind==="part").ref+="9";
  assert.notDeepEqual(await copy(),source.bytes);
  twin.componentKind="mechanical";
  await assert.rejects(copy,/library definition/,"a type that was changed since");
}
require("../support/async-suite.cjs")(()=>main().finally(end));
