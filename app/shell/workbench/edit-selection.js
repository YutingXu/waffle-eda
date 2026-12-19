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
  // Wires that only join moving terminals to each other, with their junctions and net labels: they go along whole.
  function enclosed(doc,defs,ids,terminals,query){
    const near=b=>query?query(b.map((v,k)=>v+(k<2?-1e-4:1e-4))):doc.items,ends=new Set(terminals.map(A.pointKey)),seen=new Set(),out=[];
    const on=(p,wire)=>A.wireArms(p,wire.points)>0;
    for(const at of terminals){
      const group=near([...at,...at]).filter(w=>w.kind==="wire"&&!ids.has(w.id)&&!seen.has(w)&&on(at,w));
      let free=!!group.length;
      for(const w of group)seen.add(w);
      for(let n=0;n<group.length;n++){
        const wire=group[n];
        if(wire.kind!=="wire")continue;
        const held=new Set();
        for(const o of near(A.bounds(wire.points))){
          if(o===wire||ids.has(o.id))continue;
          const points=o.kind==="wire"?A.wireVertices(o.points):A.terminalContacts(o,defs);
          const meets=points.filter(p=>on(p,wire));
          if(o.kind==="wire")meets.push(...A.wireVertices(wire.points).filter(p=>on(p,o)));
          if(!meets.length)continue;
          if(o.kind==="wire")for(const p of meets)held.add(A.pointKey(p));
          if(!["wire","junction","netlabel"].includes(o.kind)||o.locked)free=false;
          else if(!seen.has(o)){seen.add(o);group.push(o);}
        }
        if([wire.points[0],wire.points.at(-1)].some(p=>!ends.has(A.pointKey(p))&&!held.has(A.pointKey(p))))free=false;
      }
      if(free)out.push(...group);
    }
    return out;
  }
  // Both groupings' joins together, in pinGroups' form.
  function joined(a,b){
    const up=new Map(),root=p=>{while(up.has(p)&&up.get(p)!==p)p=up.get(p);return p;};
    for(const groups of [a,b])for(const pair of groups){const [x,y]=pair.map(root).sort();up.set(y,x);}
    return new Map([...up.keys()].map(p=>[p,root(p)]));
  }
  // The one way objects move or turn on a document, at rest and under the pointer. Only moving geometry is
  // captured, once, and reused through every pointer frame; attached wires follow and keep clear of the moved pins.
  // detach:true leaves attached wires behind; frameOnly:true leaves a frame's contents; apart:true lets
  // apply(item=>[dx,dy]) move each object by its own step.
  function translation(doc,defs,objects,{frameOnly=false,detach=false,query=null,existingOnly=false,apart=false}={}){
    const S=globalThis.WaffleSchObjects,attached=doc.kind==="schematic"&&!detach;
    const frameOf=new Map();
    if(!frameOnly && doc.kind==="schematic" && objects.some(i=>S?.isFrame(i))){
      const moved=new Set(objects);
      for(const item of objects)if(S.isFrame(item)){
        for(const member of S.frameContents(doc,item,defs,query?.(S.frameBounds(item))))if(!moved.has(member)){moved.add(member);frameOf.set(member,item);}
      }
      objects=[...moved];
    }
    const ids=new Set(objects.map(i=>i.id)),owner=new Map(),/** @type {any[]} */ lines=[];
    if(attached)for(const item of objects){
      // A net label, junction or directive only marks a wire: it does not pull it along.
      const points=item.kind==="junction"||item.kind==="netlabel"?[]:item.kind==="wire"?contactsOf(item):A.terminalContacts(item,defs);
      for(const at of points)if(!owner.has(A.pointKey(at)))owner.set(A.pointKey(at),{at,item});
      if(["port","offsheet","sheetsymbol","harnessconnector"].includes(item.kind))for(const at of /** @type {any[]} */(S?.hotspots(item)||[])){
        lines.push(at);
        if(!owner.has(A.pointKey(at)))owner.set(A.pointKey(at),{at,item,line:true});
      }
    }
    // Where a selected wire meets anything that stays.
    function contactsOf(wire){
      const box=A.bounds(wire.points),out=[];
      for(const o of query?query(box):doc.items){
        if(o===wire||ids.has(o.id)||A.isImplicitWire(o))continue;
        /** @type {any[]} */
        const points=o.kind==="wire"?A.wireVertices(o.points):o.kind==="junction"||o.kind==="netlabel"?[]:A.terminalContacts(o,defs);
        out.push(...points.filter(p=>A.wireArms(p,wire.points)));
        if(o.kind==="wire")out.push(...A.wireVertices(wire.points).filter((/** @type {any} */p)=>A.wireArms(p,o.points)));
      }
      return out;
    }
    // A net label the user moves may leave its wire, as long as the pins it joined stay joined.
    const labels=new Set(objects.filter(i=>i.kind==="netlabel").map(i=>i.id));
    const terminals=[...owner.values()].filter(t=>!t.line).map(t=>t.at);
    if(attached&&!existingOnly&&!apart&&terminals.length>1){
      const whole=enclosed(doc,defs,ids,terminals,query);
      for(const item of whole)ids.add(item.id);
      objects=[...objects,...whole];
    }
    const copy=()=>objects.map(item=>({...item})),start=copy();
    const attachments=attached ? A.schematicAttachments(doc,defs,terminals,ids,{query,existingOnly,lines}) : null;
    let pose=start,turned=null,still=true;
    /** @type {(item:any)=>[number,number]} */
    let step=()=>[0,0];
    const put=list=>list.forEach((was,k)=>{for(const key in objects[k])if(!(key in was))delete objects[k][key];Object.assign(objects[k],was);});
    const target=at=>{
      const [x,y]=turned?turned(at):at,[dx,dy]=step(owner.get(A.pointKey(at)).item);
      return [x+dx,y+dy].map(v=>+v.toFixed(6));
    };
    const follow=()=>still&&!turned?attachments.apply(()=>null)
      :attachments.apply(target,{pins:terminals.map(target),step:Math.max(doc.grid||1.27,1.27)*2});
    const move=()=>objects.forEach((item,k)=>A.moveItem(item,...step(item),pose[k]));
    return {
      get affected(){return [...objects,...(attachments?.affected || [])];},
      apply(dx,dy){
        step=typeof dx==="function"?item=>dx(frameOf.get(item)||item):()=>[dx,dy];
        still=typeof dx!=="function"&&!dx&&!dy;
        move();
        if(!attachments)return objects;
        const changed=follow();
        return changed && [...objects,...changed];
      },
      // Turns or mirrors what moves about the place it started from: place(item) for each object, to(point) for
      // the ends of the wires that follow.
      turn(place,to){
        const before=turned;
        put(pose);
        for(const item of objects)place(item);
        pose=copy();
        turned=before?at=>to(before(at)):to;
        move();
        if(attachments)follow();
      },
      // Why the result may not stay: it would change which pins share a net. Follower wires are routed afresh
      // before giving up. joins:true allows what the moved objects themselves were dropped on.
      conflict({joins=false}={}){
        if(!attachments)return "";
        const groups=(items=doc.items)=>A.pinGroups(items,defs,labels);
        put(start); attachments.apply(()=>null);
        let want=groups();
        put(pose); move(); follow();
        // What the moved objects touch however the wires run.
        const touching=()=>{const followers=new Set(attachments.affected);return joined(want,groups(doc.items.filter(i=>!followers.has(i))));};
        if(joins)want=touching();
        let now=groups();
        if(A.sameGroups(want,now))return "";
        const landed=joins?want:touching();
        if(!A.sameGroups(want,landed))return netChange(doc,want,landed);
        const reason=netChange(doc,want,now),Auto=globalThis.WaffleAutoWire;
        if(Auto&&attachments.linked){
          const {byPin,byTag,byWire}=A.connectivity(doc,defs),nets=new Set();
          for(const [key,first] of now)if(want.get(key)!==first)nets.add(byPin.get(key)??byTag.get(key));
          // The wires on a net that changed, then every follower; more than this many is not worth the wait.
          const wires=attachments.affected.filter(i=>i.points),grid=doc.grid||1.27;
          const sets=[wires.filter(w=>nets.has(byWire.get(w.id))),wires].filter((list,n)=>list.length&&list.length<=60&&(!n||list.length>1)).map(list=>new Set(list));
          for(const size of [grid,grid/2])for(const only of sets)for(const far of [false,true])for(const reverse of [false,true]){
            follow();
            attachments.reroute(target,(from,to)=>Auto.route(doc,defs,from,to,{grid:size}),{only,far,reverse});
            now=groups();
            if(A.sameGroups(want,now))return "";
          }
          follow();
        }
        return reason;
      },
      restore(){put(start);pose=start;turned=null;step=()=>[0,0];still=true;if(attachments){follow();attachments.finish();}},
      finish(){return !existingOnly && !!attachments?.finish();}
    };
  }
  function netChange(doc,want,now){
    const items=new Map(doc.items.map(i=>[i.id,i]));
    const name=key=>{
      const tag=items.get(key),cut=key.lastIndexOf("/"),item=items.get(key.slice(0,cut)),n=key.slice(cut+1);
      return tag?tag.text||"a net label":item.kind==="part"?item.ref+"."+n:(item.name||item.harnessType||"a harness connector")+"."+item.entries[n].name;
    };
    const split=(a,b)=>{
      for(const [pin,first] of a)if(pin!==first&&(b.get(pin)??pin)!==(b.get(first)??first))return [first,pin].map(name).join(" and ");
      return "";
    };
    const cut=split(want,now);
    return cut?cut+" would lose their connection":split(now,want)+" would be joined";
  }
  return {capture,demand,prepare,translation,originOf};
})();
