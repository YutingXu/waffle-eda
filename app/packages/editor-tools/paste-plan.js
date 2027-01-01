"use strict";
// The placement transaction is built on paste or duplicate. A trusted Copy still
// captures its clipboard bytes synchronously in edit-selection.js.
globalThis.WafflePastePlan = (() => {
  const A=Waffle;
  if(!globalThis.WafflePlacement && typeof require==="function")require("../pcb-placement/placement.js");
  // @ts-ignore CommonJS loads it.
  if (!globalThis.WaffleBodyModels && typeof require === "function") require("../../kernel/model/body-models.js");
  const P=WafflePlacement;
  function prepare(project,doc,clip,defs,batch){
    if(!clip || clip.kind!==doc.kind)throw Error("Paste into a "+(clip?.kind==="pcb"?"PCB layout":"schematic")+" document.");
    const shared=batch?.shared;
    const cutIds=shared ? null : clip.cut && clip.doc===doc.id?new Set(clip.items.map(i=>i.id)):null;
    const cutRefs=cutIds?new Set(clip.items.filter(i=>i.kind==="part").map(i=>i.ref.toUpperCase())):null;
    const restore=shared ? shared.restore : cutIds && !doc.items.some(i=>cutIds.has(i.id) || i.kind==="part"&&cutRefs.has(i.ref.toUpperCase()));
    let from,left,newDefs,mapping,dynamic,defsForPreview,images,neededImages,checkImages;
    if(shared){
      ({from,left,mapping,dynamic,defsForPreview,images,neededImages,checkImages}=shared);
      newDefs=[];
    }else{
      // left: what to tell of the 3D models that do not come along from another project.
      ({source:from,left}=WaffleBodyModels.arriving(clip,project));
      newDefs=[];mapping=new Map();dynamic=new Map();
      let byDefinitionKey=null;
      const findByDefinitionKey=key=>{
        if(!byDefinitionKey){
          byDefinitionKey=new Map();
          for(const d of project.library){
            const dk=P.definitionKey(d);
            if(!byDefinitionKey.has(dk))byDefinitionKey.set(dk,d);
          }
        }
        return byDefinitionKey.get(key);
      };
      const PCB=doc.kind==="pcb" && globalThis.WafflePCBAppearance;
      for(const source of from.library){
        if(!restore&&source.dynamic){dynamic.set(source.id,source);continue;}
        let target=defs.get(source.id);
        const geometry=target && (PCB ? PCB.readDefinition(defs,target.id,doc) : target);
        // Clipboard copies usually retain the definition's property order.
        if(!geometry || JSON.stringify(geometry)!==JSON.stringify(source)){
          const key=P.definitionKey(source);
          if(!geometry || P.definitionKey(geometry)!==key){
            target=findByDefinitionKey(key);
            if(!target){target=A.clone(source);target.id=A.id();newDefs.push(target);}
          }
        }
        mapping.set(source.id,target.id);
      }
      defsForPreview=newDefs.length||dynamic.size?new Map([...defs,...newDefs.map(d=>[d.id,d])]):defs;
      images=new Set(clip.items.filter(item=>item.kind==="image").map(item=>item.id));
      neededImages=new Set(clip.items.filter(item=>item.kind==="imageMarkup" && !images.has(item.imageId)).map(item=>item.imageId));
      checkImages=()=>{
        if(!neededImages.size)return;
        const present=new Set(doc.items.filter(item=>item.kind==="image").map(item=>item.id));
        for(const id of neededImages)if(!present.has(id))throw Error("Paste the image markup with its source image.");
      };
      checkImages();
      if(batch)batch.shared={restore,from,left,mapping,dynamic,dynamicMap:new Map(),defsForPreview,images,neededImages,checkImages};
    }
    let nextRef=batch?.nextRef,packageRef;
    const groups=new Map(),unions=new Map(),ids=new Map();
    if(!restore)for(const src of clip.items)ids.set(src.id,A.id());
    // A group's kind prefix ("union:", "fence:", "teardrop:", "logo-") stays, so a pasted
    // union is still a union that Break Union can break.
    const regroup=(map,g)=>{if(!map.has(g)){const m=/^([A-Za-z]+[:-])/.exec(String(g));map.set(g,(m?m[1]:"")+A.id());}return map.get(g);};
    const items=from.items.map(src=>{
      const i=A.clone(src);
      if(i.kind==="part"){
        const source=dynamic.get(i.def);
        if(source){
          const reused=shared?.dynamicMap.get(i.def);
          if(reused)i.def=reused;
          else{
            const def=A.clone(source);def.id=A.id();
            newDefs.push(def);defsForPreview.set(def.id,def);i.def=def.id;
            batch?.shared?.dynamicMap.set(source.id,def.id);
          }
        }else i.def=mapping.get(i.def);
      }
      if(!restore){
        P.newInstance(i,ids.get(src.id));
        if(i.kind==="textframe"&&i.calculation){
          const R=globalThis.WaffleCalculationRecords;
          if(!R)throw Error("Load calculations before pasting a calculation block.");
          R.copyBindings(i,ids,clip.calculationDoc||clip.doc,doc.id,clip.calculationProject!==R.projectToken(project));
        }
        // Each pasted copy of grouped artwork (a placed logo) becomes its own group.
        if(i.groupId!=null)i.groupId=regroup(groups,i.groupId);
        if(i.unionId!=null)i.unionId=regroup(unions,i.unionId);
        // Pasted teardrops follow their pasted track and pad or via.
        if(i.teardrop){
          if(ids.has(i.teardropTrack))i.teardropTrack=ids.get(i.teardropTrack);
          const a=String(i.teardropAnchor??""),k=a.search(/[:@]/),head=k<0?a:a.slice(0,k);
          if(ids.has(head))i.teardropAnchor=ids.get(head)+(k<0?"":a.slice(k));
        }
        if(i.dimension)i.dimension=A.copiedDimension(i.dimension,ids);
        if(i.kind==="part"){
          packageRef??=A.packageRefs(defsForPreview);
          if(batch?.skipRef && src.ref){
            packageRef(i,src.ref,()=>src.ref);
          }else{
            const prefix=i.ref?.match(/^(.*?)(?:\d+[a-z]?)$/i)?.[1]||defsForPreview.get(i.def)?.prefix||"U";
            nextRef??=P.refAllocator(project);if(batch)batch.nextRef=nextRef;
            packageRef(i,src.ref,()=>nextRef(prefix));
          }
        }
      }
      if(i.richText)globalThis.WaffleNotebook?.copyBindings(i,project,doc,clip,ids);
      if(i.kind==="imageMarkup"){
        if(!restore&&images.has(i.imageId))i.imageId=ids.get(i.imageId);
      }else A.moveItem(i,-clip.origin[0],-clip.origin[1]);
      return i;
    });
    const bounds=batch?.skipBounds ? null : A.docBounds({...doc,outline:[],items},defsForPreview);
    const media=globalThis.WaffleClipboardMedia;let transfer=shared ? null : media?.binding(clip);
    // library: the definitions commit adds to the project.
    return {items,defs:defsForPreview,bounds,library:newDefs,left,cancel(){if(transfer)media.cancel(transfer);},commit(at){
      checkImages();
      // (Once: an edit that is refused may be made again.)
      if(transfer){media.commit(clip,doc,transfer);transfer=null;}
      for(const def of newDefs)project.library.push(def);
      // A reused definition names the same 3D model as the copied one, so its STEP blob comes along too.
      if(clip.blobs)for(const k in clip.blobs)(project.blobs||={})[k]||=clip.blobs[k];
      WaffleBodyModels.add(doc,items,from);
      for(const item of items){
        if(item.kind!=="imageMarkup")A.moveItem(item,at[0],at[1]);
        doc.items.push(item);
      }
      if(items.some(i=>i.calculation?.primaryAssertionId||i.calculation?.assertions?.length))globalThis.WaffleCalculations.syncRules(project);
      const selectable=items.filter(i=>!A.isImplicitWire?.(i));
      return (selectable.length?selectable:items).map(i=>i.id);
    }};
  }
  // What committing a plan changes, for the undo journal: the pasted objects (ids: what commit returned),
  // the definitions new to the library (the plan's library; the library as a whole for a plan that does
  // not list them) and the STEP files that come with them. wired: what finish() changed.
  const touched=(doc,ids,plan,wired=[])=>[{doc,items:ids||[],fields:["bodyModels"]},...(wired.length?[{doc,items:wired}]:[]),{library:plan?.library??true},{fields:["blobs"]}];
  // On a sheet, inside the edit: pasted wires get their junctions and a pasted part splits the wire it lands on.
  function finish(doc,host,ids){
    const WE=globalThis.WaffleWireEdit;
    if(doc.kind!=="schematic"||!ids?.length||!WE?.finishForHost)return [];
    const set=new Set(ids);
    return WE.finishForHost(doc,host,doc.items.filter(i=>set.has(i.id)),{allowSplit:true});
  }
  return Object.freeze({prepare,touched,finish});
})();
