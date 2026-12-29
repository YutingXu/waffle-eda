"use strict";

globalThis.WaffleEditSelection = (() => {
  const A=Waffle;
  // @ts-ignore CommonJS loads it.
  if (!globalThis.WaffleBodyModels && typeof require === "function") require("../../kernel/model/body-models.js");
  function originOf(item,doc){
    if(item.kind==="imageMarkup"){
      const image=doc?.items.find(i=>i.kind==="image"&&i.id===item.imageId);
      return image?[image.x,image.y]:[0,0];
    }
    return item.points?item.points[0]:[item.x,item.y];
  }
  // blobs: project.blobs; the 3D models the copied parts use travel with them, those of their own bodies as bodyModels.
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
    const models=WaffleBodyModels.of(items,doc);
    const owner=project&&items.some(i=>i.calculation)?{calculationProject:globalThis.WaffleCalculationRecords?.projectToken(project),calculationDoc:doc.id}:{};
    const modelProject=project&&WaffleBodyModels.projectToken?.(project);
    const source=globalThis.WaffleNotebook?.clipboardSource(doc,items,project);
    return {kind:doc.kind,doc:doc.id,cut,origin:originOf(items[0],doc).slice(),items,library,...owner,...(modelProject?{modelProject}:{}),...source,...(Object.keys(b).length?{blobs:b}:{}),...(models.length?{bodyModels:models}:{})};
  }
  function planner(){
    // @ts-ignore CommonJS loads the planner on first placement.
    if(!globalThis.WafflePastePlan && typeof require==="function")require("../../packages/editor-tools/paste-plan.js");
    return globalThis.WafflePastePlan;
  }
  // The code still to load before this clip can be pasted into the project: a promise, or null.
  function demand(clip,project) {
    const needed=[];
    if(!planner())needed.push("WafflePastePlan");
    if(!globalThis.WaffleNotebook && clip.items.some(i=>i.richText))needed.push("WaffleNotebook");
    if(!globalThis.WaffleCalculations && clip.items.some(i=>i.calculation))needed.push("WaffleCalculations");
    const L=globalThis.WaffleLazy,code=[needed.length&&L?.need(needed),L?.forContent(project,{documents:[clip],library:clip.library})].filter(Boolean);
    return code.length?Promise.all(code):null;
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
    const up=new Map(),root=p=>{while(up.has(p)&&up.get(p)!==p){const next=up.get(p);if(up.has(next))up.set(p,up.get(next));p=next;}return p;};
    for(const groups of [a,b])for(const pair of groups){const [x,y]=pair.map(root).sort();up.set(y,x);}
    return new Map([...up.keys()].map(p=>[p,root(p)]));
  }
  // What conflict() may spend on routing wires afresh: routes in one command (a count, so the answer is the same on a
  // busy machine), and how many times their old length the wires may grow to, a short one counting for SHORT grid steps.
  const ROUTES=200,LONGEST=6,SHORT=5;
  // The one way objects move or turn on a document, at rest and under the pointer. Only moving geometry is
  // captured, once, and reused through every pointer frame; attached wires follow and keep clear of the moved pins.
  // detach:true leaves attached wires behind; frameOnly:true leaves a frame's contents; apart:true is for what does not
  // move as one: apply(item=>[dx,dy]) moves each object by its own step, or a box changes its size. routes: how many routes conflict() may still try.
  // labels: the user moves net labels only.
  function translation(doc,defs,objects,{frameOnly=false,detach=false,query=null,apart=false,routes=/** @type {{left?:number}} */({}),labels=objects.every(i=>i.kind==="netlabel")}={}){
    routes.left??=ROUTES;
    const S=globalThis.WaffleSchObjects,attached=doc.kind==="schematic"&&!detach;
    const frameOf=new Map();
    if(!frameOnly && doc.kind==="schematic" && objects.some(i=>S?.isFrame(i))){
      const moved=new Set(objects);
      // (A locked member stays where it is.)
      for(const item of objects)if(S.isFrame(item)){
        for(const member of S.frameContents(doc,item,defs,query?.(S.frameBounds(item))))if(!moved.has(member)&&!A.locks.is(member)){moved.add(member);frameOf.set(member,item);}
      }
      objects=[...moved];
    }
    // Net labels moved by themselves may take their names off a net, as long as the pins they joined stay joined.
    const loose=new Set(labels?objects.flatMap(i=>[i.id,"="+i.text]):[]);
    const ids=new Set(objects.map(i=>i.id)),owner=new Map(),/** @type {any[]} */ lines=[];
    if(attached)for(const item of objects){
      // A junction or directive only marks a wire and does not pull it along; nor do net labels moved by themselves.
      const points=item.kind==="junction"||item.kind==="netlabel"&&labels?[]:item.kind==="wire"?contactsOf(item):A.terminalContacts(item,defs);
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
    const terminals=[...owner.values()].filter(t=>!t.line).map(t=>t.at);
    let whole=[];
    if(attached&&!apart&&terminals.length>1){
      whole=enclosed(doc,defs,ids,terminals,query);
      for(const item of whole)ids.add(item.id);
      objects=[...objects,...whole];
    }
    const copy=()=>objects.map(item=>({...item})),start=copy(),fields=new Set(["x","y","points","arc","regionShape"]);
    const attachments=attached ? A.schematicAttachments(doc,defs,terminals,ids,{query,lines}) : null;
    let pose=start,turned=null,still=true,/** @type {Map<string,string>|null} */ nets=null,/** @type {Map<any,number>} */ lengths=new Map(),rerouted=false,landed=false,/** @type {any} */ accepted=null;
    /** @type {(item:any)=>[number,number]} */
    let step=()=>[0,0];
    // Only what a move or turn sets: another edit's change to a held object stays. A field that comes back goes to its old place.
    const put=list=>list.forEach((was,k)=>{
      const item=objects[k],back=[...fields].some(key=>key in was&&!(key in item));
      for(const key of fields)if(key in was)item[key]=was[key];else delete item[key];
      if(!back)return;
      const now={...item};
      for(const key in now)delete item[key];
      for(const key in {...was,...now})if(key in now)item[key]=now[key];
    });
    const target=at=>{
      const {item}=owner.get(A.pointKey(at)),[x,y]=turned?turned(at,item):at,[dx,dy]=step(item);
      return [x+dx,y+dy].map(v=>+v.toFixed(6));
    };
    // A wire may run along a label that moves with it.
    const pins=terminals.filter(at=>owner.get(A.pointKey(at)).item.kind!=="netlabel");
    const follow=()=>still&&!turned?attachments.apply(()=>null)
      :attachments.apply(target,{pins:pins.map(target),step:Math.max(doc.grid||1.27,1.27)*2});
    // (Wires between the moved pins go along whole, a locked one too.)
    const move=()=>{A.locks.automatic("attached",whole);objects.forEach((item,k)=>A.moveItem(item,...step(item),pose[k]));};
    // Returns what it changed, null when a wire was added.
    const carry=()=>{
      move();
      if(!attachments)return objects;
      const changed=follow();
      return changed && [...objects,...changed];
    };
    const groups=(items=doc.items)=>A.pinGroups(items,defs,loose);
    const followers=()=>attachments.affected.filter(i=>i.points),total=length=>followers().reduce((sum,w)=>sum+length(w),0);
    return {
      get affected(){return [...objects,...(attachments?.affected || [])];},
      apply(dx,dy){
        step=typeof dx==="function"?item=>dx(frameOf.get(item)||item):()=>[dx,dy];
        still=typeof dx!=="function"&&!dx&&!dy;
        return carry();
      },
      // Turns or mirrors what moves about the place it started from: place(item) for each object, to(point, item) for
      // the ends of the wires that follow it. again:true takes the place of the turns before it. An entry that place()
      // adds or removes joins or leaves its net freely.
      turn(place,to,again=false){
        if(again){put(start);pose=start;turned=null;}
        const before=turned;
        put(pose);
        const was=copy();
        for(const item of objects)place(item);
        pose=copy();
        pose.forEach((now,k)=>{
          for(const key in {...was[k],...now})if(now[key]!==was[k][key])fields.add(key);
          const [had,has]=[was[k],now].map(i=>new Set(i.entries?.map(e=>i.id+"/"+e.id)));
          for(const key of [...had,...has])if(!had.has(key)||!has.has(key))loose.add(key);
        });
        turned=before?(at,item)=>to(before(at,item),item):to;
        return carry();
      },
      // Why the result may not stay: it would change which pins share a net, or the net's name. Follower wires are
      // routed afresh before giving up (`rerouted`). joins:true allows what the moved objects themselves were dropped on;
      // shorts:false then still refuses all pins of a part on one net.
      conflict({joins=false,shorts=true}={}){
        rerouted=landed=false;
        if(!attachments)return "";
        if(!nets){
          put(start); attachments.apply(()=>null);
          nets=groups(); lengths=new Map(followers().map(w=>[w,A.pathLength(w)]));
          put(pose); move(); follow();
        }
        // What the moved objects touch however the wires run.
        const touching=()=>{const moved=new Set(attachments.affected);return joined(nets,groups(doc.items.filter(i=>!moved.has(i))));};
        const want=joins?touching():nets,now=groups(),short=shorts?"":shorted(doc,defs,nets,want);
        if(short){landed=true;return short;}
        if(A.sameGroups(want,now))return "";
        const held=joins?want:touching();
        if(!A.sameGroups(want,held)){landed=true;return netChange(doc,want,held);}
        const Auto=globalThis.WaffleAutoWire;
        let reason=netChange(doc,want,now);
        if(Auto&&attachments.linked){
          const {byPin,byTag,byWire}=A.connectivity(doc,defs),changed=new Set(),wires=followers(),grid=doc.grid||1.27;
          for(const [key,first] of now)if(want.get(key)!==first)changed.add(byPin.get(key)??byTag.get(key));
          // The wires on a net that changed, then every follower.
          const sets=[wires.filter(w=>changed.has(byWire.get(w.id))),wires].filter((list,n)=>list.length&&(!n||list.length>1)).map(list=>new Set(list));
          const ways=sets.flatMap(only=>[false,true].flatMap(far=>[false,true].map(reverse=>({only,far,reverse}))));
          // A wire counts for at least a short one and the distance it is moved.
          const least=Math.max(SHORT*grid,...objects.map(i=>Math.hypot(...step(i)))),limit=LONGEST*total(w=>Math.max(least,lengths.get(w)||0)),wireSet=new Set(wires);
          for(const size of [grid,grid/2]){
            const fixed=Auto.prepareObstacles({...doc,items:doc.items.filter(i=>!wireSet.has(i))},defs,size);
            for(const way of ways){
              let obstacles=null,shut=false;
              const path=(from,to,obstacles)=>routes.left-->0?Auto.route(doc,defs,from,to,{grid:size,obstacles,strict:true}):null;
              const around=items=>{obstacles=Auto.prepareObstacles({items},defs,size,obstacles||fixed);};
              follow();
              const done=attachments.reroute(target,(from,to)=>{
                if(!obstacles)around(wires);
                const points=path(from,to,obstacles);
                if(points)around([{kind:"wire",points}]);
                else shut=!path(from,to,fixed);
                return points;
              },way);
              // A wire without a way even past the others ends the attempts on this grid.
              if(shut)break;
              if(!done||!A.sameGroups(want,groups()))continue;
              if(total(A.pathLength)<=limit){rerouted=true;return "";}
              reason="the wires would have to go a long way round";
            }
          }
          follow();
        }
        return reason;
      },
      // Whether conflict() refused what the moved objects touch, and whether it routed the wires afresh.
      get landed(){return landed;}, get rerouted(){return rerouted;},
      // Back to the start; settle() then puts back what conflict() let through, so a command checks once and edits after.
      restore(){
        accepted={pose:copy(),lines:(attachments?.affected||[]).map(item=>({item,was:{...item},stretch:item.points&&A.wireStretchState(/** @type {any} */(item))}))};
        put(start);pose=start;turned=null;step=()=>[0,0];still=true;if(attachments){follow();attachments.finish();}
      },
      settle(){
        const here=new Set(doc.items);
        A.locks.automatic("attached",whole);
        put(accepted.pose);
        for(const {item,was,stretch} of accepted.lines){
          Object.assign(item,was);
          if(stretch)A.restoreWireStretch(item,stretch);
          if(!here.has(item))doc.items.push(item);
        }
      },
      finish(){return !!attachments?.finish();}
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
    if(doc.kind==="pcb")A.pruneOrphanMeanders(doc,ids);
    const rules=targets.some(i=>i.calculation?.primaryAssertionId||i.calculation?.assertions?.length);
    if(rules)globalThis.WaffleCalculations?.syncRules(project);
    return {pruned,touched:[{doc,items:[...gone,...pruned]}]};
  }
  // Names two pins of a part that has all its pins on one net now and had not before; "" when there is none.
  function shorted(doc,defs,before,now){
    const groupOf=(keys,nets)=>{
      const first=new Map(),out=new Map();
      for(const key of keys){const n=nets.get(key);let f=first.get(n);if(f===undefined)first.set(n,f=key);out.set(key,f);}
      return out;
    };
    for(const part of doc.items)if(part.kind==="part"){
      const keys=A.pins(part,defs.get(part.def),"schematic").map(pin=>part.id+"/"+pin.number);
      if(keys.length<2)continue;
      const net0=now.get(keys[0]);
      if(keys.some(key=>now.get(key)!==net0))continue;
      // The part's own pins, grouped alone.
      const had=groupOf(keys,before),has=groupOf(keys,now);
      if(!A.sameGroups(had,has))return netChange(doc,had,has);
    }
    return "";
  }
  function netChange(doc,want,now){
    const items=new Map(doc.items.map(i=>[i.id,i]));
    const name=key=>{
      if(key[0]==="=")return key.slice(1);
      const tag=items.get(key),cut=key.lastIndexOf("/"),item=items.get(key.slice(0,cut)),n=key.slice(cut+1);
      return tag?tag.text||"a net label":item.kind==="part"?item.ref+"."+n:(item.name||item.harnessType||"a harness connector")+"."+item.entries.find(e=>String(e.id)===n).name;
    };
    const split=(a,b)=>{
      for(const [pin,first] of a)if(pin!==first&&(b.get(pin)??pin)!==(b.get(first)??first))return [first,pin].map(name).join(" and ");
      return "";
    };
    const cut=split(want,now);
    return cut?cut+" would lose their connection":split(now,want)+" would be joined";
  }
  return {capture,demand,prepare,translation,remove,originOf};
})();
