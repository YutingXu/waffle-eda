"use strict";
// The source copy of a board whose footprints turn, flip, come and go, and whose tracks and vias are routed anew.
// (Part of source-copy.cjs, which as one suite is too long for a slow Mac.)
const {assert,fs,path,reopenAltium,clone,entries,retained,fillStream,prepare,persisted,imported,diff,pidpBoard}=require("../support/source-copy.cjs");

{
  const {name,bytes,p,reread}=pidpBoard(),pristine=imported(name,bytes);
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
    const count=(b,key)=>Buffer.from(WaffleAltiumIO.streams(b).get(key+"/header")).readUInt32LE(0);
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
    const before=Buffer.from(WaffleAltiumIO.streams(bytes).get("vias6/data")),after=Buffer.from(WaffleAltiumIO.streams(copy.bytes).get("vias6/data"));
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
    const s1=reopenAltium(firstDoc,{name:firstDoc.documents[0].sourceName,bytes},entries.get(fresh.documents[0].id));
    retained.set(s1.project,s1.retained);
    const s2=reopenAltium(secondDoc,{name:secondDoc.documents[0].sourceName,bytes},entries.get(fresh.documents[0].id));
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
    const parsed=WaffleAltiumIO.read(baseName,baseBytes),bdoc=parsed.documents[0];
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
console.log("Source copy of turned, removed and routed objects passed.");
