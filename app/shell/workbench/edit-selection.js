"use strict";

globalThis.WaffleEditSelection = (() => {
  const A=Waffle;
  function originOf(item,doc){
    if(item.kind==="imageMarkup"){
      const image=doc?.items.find(i=>i.kind==="image"&&i.id===item.imageId);
      return image?[image.x,image.y]:[0,0];
    }
    return item.points?item.points[0]:[item.x,item.y];
  }
  // blobs: project.blobs; the 3D models the copied parts use travel with them.
  function capture(doc,defs,ids,cut=false,blobs=null,project=globalThis.WaffleNavHost?.project?.()){
    const picked=doc.items.filter(i=>ids.has(i.id));
    if(!picked.length)return null;
    const items=picked.map(i=>A.clone(i));
    if(doc.kind==="schematic" && A.implicitPinWires){
      const lone=cut ? new Set(A.implicitPinWires(doc,defs,picked,{selected:ids,lone:true})) : null;
      for(const w of A.implicitPinWires(doc,defs,picked,{selected:ids,lone:false})){
        const copy=A.clone(w);
        if(cut && !lone.has(w))copy.id=A.id();
        items.push(copy);
      }
    }
    const PCB=doc.kind==="pcb" && globalThis.WafflePCBAppearance;
    const used=new Set(items.filter(i=>i.kind==="part").map(i=>i.def)),library=[...used].map(id=>A.clone(PCB?PCB.readDefinition(defs,id,doc):defs.get(id))),b={};
    if(blobs)for(const d of library)for(const m of [d.model3d,d.footprint?.model3d,...(Array.isArray(d.footprints)?d.footprints.map(f=>f?.model3d):[])])if(blobs[m?.sha256])b[m.sha256]=blobs[m.sha256];
    const owner=project&&items.some(i=>i.calculation)?{calculationProject:globalThis.WaffleCalculationRecords?.projectToken(project),calculationDoc:doc.id}:{};
    const source=globalThis.WaffleNotebook?.clipboardSource(doc,items,project);
    return {kind:doc.kind,doc:doc.id,cut,origin:originOf(items[0],doc).slice(),items,library,...owner,...source,...(Object.keys(b).length?{blobs:b}:{})};
  }
  function planner(){
    // @ts-ignore CommonJS loads the planner on first placement.
    if(!globalThis.WafflePastePlan && typeof require==="function")require("../../packages/editor-tools/paste-plan.js");
    return globalThis.WafflePastePlan;
  }
  function demand(clip) {
    const needed=[];
    if(!planner())needed.push("WafflePastePlan");
    if(!globalThis.WaffleNotebook && clip.items.some(i=>i.richText))needed.push("WaffleNotebook");
    if(!globalThis.WaffleCalculations && clip.items.some(i=>i.calculation))needed.push("WaffleCalculations");
    return needed.length?globalThis.WaffleLazy?.need(needed):null;
  }
  const prepare=(project,doc,clip,defs)=>planner().prepare(project,doc,clip,defs);
  // Snapshot only moving geometry. Reuse the snapshot through every pointer frame.
  // detach:true moves schematic objects without dragging or stretching attached wires.
  function translation(doc,defs,objects,{frameOnly=false,detach=false,query=null,existingOnly=false}={}){
    const S=globalThis.WaffleSchObjects;
    if(!frameOnly && doc.kind==="schematic" && objects.some(i=>S?.isFrame(i))){
      const moved=new Set(objects);
      for(const item of objects)if(S.isFrame(item)){
        for(const member of S.frameContents(doc,item,defs,query?.(S.frameBounds(item))))moved.add(member);
      }
      objects=[...moved];
    }
    const owned=objects.map(item=>({item,points:item.points,arc:item.arc,x:item.x,y:item.y,regionShape:item.regionShape}));
    const attachments=doc.kind==="schematic" && !detach ? A.schematicAttachments(doc,defs,
      objects.flatMap(item=>{
        if(item.kind==="part")return A.pins(item,defs.get(item.def),doc.kind).map(pin=>pin.at);
        if(item.kind==="sheetsymbol"&&S)return (item.entries||[]).map(entry=>S.entryPoint(item,entry));
        return [];
      }),new Set(objects.map(i=>i.id)),{query,existingOnly}) : null;
    return {
      get affected(){return [...objects,...(attachments?.affected || [])];},
      apply(dx,dy){
        for(const v of owned)A.moveItem(v.item,dx,dy,v);
        if(!attachments)return objects;
        /** @param {Point} at */
        const move=([x,y])=>[x+dx,y+dy];
        const changed=attachments.apply(dx||dy ? move : ()=>null);
        return changed && [...objects,...changed];
      },
      finish(){return !existingOnly && !!attachments?.finish();}
    };
  }
  // Takes `targets` off a sheet or a board with what only they carried: the wires that joined a removed part's
  // pins, the junctions those leave behind, the length tuning of removed tracks and the rules of removed
  // calculations. Every delete comes here (call inside edit(), which then settles the teardrops). Returns the
  // pruned junctions, and what to tell edit() was touched.
  function remove(project,doc,defs,targets,{query=null,invalidate=null}={}){
    const ids=new Set(targets.map(i=>i.id)),gone=[...targets],W=doc.kind==="schematic"?globalThis.WaffleWireEdit:null;
    for(const w of A.implicitPinWires(doc,defs,targets,{selected:ids,query}))if(!ids.has(w.id)){ids.add(w.id);gone.push(w);}
    const beforePolys=W?.wireSnapshot(doc,defs,gone,query)||[];
    A.takeItems(doc,ids);
    const pruned=beforePolys.length?W.finish(doc,defs,[],{beforePolys,query,invalidate}):[];
    const meanders=doc.kind==="pcb" && A.pruneOrphanMeanders(doc,ids);
    const rules=targets.some(i=>i.calculation?.primaryAssertionId||i.calculation?.assertions?.length);
    if(rules)globalThis.WaffleCalculations?.syncRules(project);
    return {pruned,touched:[{doc,items:[...gone,...pruned],...(meanders?{fields:["lengthTuning"]}:null)},...(rules?[{fields:["rules"]}]:[])]};
  }
  return {capture,demand,prepare,translation,remove,originOf};
})();
