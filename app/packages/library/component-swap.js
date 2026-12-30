"use strict";

// Quick component swapping. Pure planners return edit plans that `apply` performs on a
// project, so the editor wraps one plan in a single undoable edit and headless callers
// (tests, MCP) can inspect or apply the same plan.
//
//   planSwap(doc, defs, ids, opts)          exchange positions, rotation and side (2 parts),
//                                           or rotate them through N parts of one footprint
//   planVariant(doc, defs, id, defId, opts) switch to another footprint size (0402/0603/...)
//   planLibrary(doc, defs, id, defId, opts) replace with another library part, same pin count
//
// Side and definition change together, through the shared transform and mirrored definitions (board-edit.js).
// Boards keep their copper as it is: tracks stay put and the ratsnest follows the moved
// pads (Altium's behaviour). Schematics stay connected: wire ends, labels and junctions at
// moved pins follow them, with an elbow as when a part is dragged.
globalThis.WaffleSwap = (() => {
  const A=()=>globalThis.Waffle;
  const round=v=>Math.round(v*1e6)/1e6+0;
  const B=()=>globalThis.WaffleBoardEdit||(()=>{throw Error("Changing a component's side needs the PCB editing module.");})();
  const sideOf=item=>item.layer==="Bottom"?"Bottom":"Top";
  // The library's own definition behind a mirrored one.
  const primaryDef=(d,defs)=>d?.mirrorOf&&defs?.get?defs.get(d.mirrorOf)||d:d;
  const geom=(def,kind,item)=>kind==="pcb"?A().resolveFootprint(def,item):def?.symbol;
  const terminals=(def,kind,item)=>{const g=geom(def,kind,item);return g?.pads||g?.pins||[];};
  const signature=(def,kind,item)=>terminals(def,kind,item).map(p=>String(p.number)).sort().join(",");
  const natural=(a,b)=>String(a.ref).localeCompare(String(b.ref),undefined,{numeric:true});
  const fail=message=>({ok:false,message,ops:[],wires:[],addDefs:[]});
  function localCentre(def,kind,item){
    const b=A().bounds(A().symbolPoints(geom(def,kind,item)));
    return b?[(b[0]+b[2])/2,(b[1]+b[3])/2]:[0,0];
  }

  // ------------------------------------------------------------ schematic wiring follows pins
  // moves: [[oldPoint,newPoint]]. Returns wire and label/junction edits for `doc`.
  function follow(doc,moves,flip,defs,movingIds){
    const key=A().pointKey,moved=new Map(),clash=new Set();
    for(const [from,to] of moves){if(A().same(from,to))continue;const k=key(from);if(moved.has(k)&&!A().same(moved.get(k),to))clash.add(k);moved.set(k,to);}
    for(const k of clash)moved.delete(k);
    const wires=[],ops=[],implicit=[],movedAt=new Map();let ends=0;
    const addMovedAt=(k,id)=>{if(!movedAt.has(k))movedAt.set(k,new Set());movedAt.get(k).add(id);};
    for(const w of doc.items){
      if(w.kind==="wire"&&w.points?.length>1){
        const old=w.points;
        if(old.every(p=>A().same(p,old[0]))){
          if(A().isImplicitWire?.(w)){
            const target=moved.get(key(old[0]));
            if(target&&!A().same(target,old[0]))implicit.push({w,at:old[0],target});
          }
          continue;
        }
        let pts=old.map(p=>p.slice()),changed=false;
        for(const end of [0,old.length-1]){
          const k=key(old[end]),target=moved.get(k);if(!target||A().same(target,old[end]))continue;
          if(A().wireArms(old[end],old)===1)addMovedAt(k,w.id);
          const start=end===0,adj=start?old[1]:old[old.length-2];
          const bit=flip?flip(ends++):false,horiz=(Math.abs(old[end][1]-adj[1])<1e-4)!==bit,elbow=horiz?[adj[0],target[1]]:[target[0],adj[1]];
          if(start)pts.splice(0,1,target.slice(),elbow);else pts.splice(-1,1,elbow,target.slice());
          changed=true;
        }
        if(changed){pts=pts.filter((p,i,a)=>!i||!A().same(p,a[i-1]));if(pts.length===1)pts.push(pts[0].slice());wires.push({doc:doc.id,id:w.id,points:pts.map(p=>p.map(round))});}
      }else if((A().isNetTag(w)||w.kind==="junction")&&Number.isFinite(w.x)){
        const k=key([w.x,w.y]),target=moved.get(k);
        if(target){
          ops.push({doc:doc.id,id:w.id,set:{x:round(target[0]),y:round(target[1])}});
          if(A().isNetTag(w))addMovedAt(k,w.id);
        }
      }
    }
    for(const {w,at,target} of implicit){
      const extra=movedAt.get(key(at));
      const movingAt=extra?new Set([...(movingIds||[]),...extra]):movingIds;
      if(!defs||!movingIds||A().implicitExclusive(doc,defs,at,movingAt,null,0)){
        const p=target.map(round);
        wires.push({doc:doc.id,id:w.id,points:[p,p.slice()]});
      }
    }
    return {wires,ops};
  }
  // Net partition of a schematic: groups of pins, independent of generated net names.
  function partition(doc,defs){
    const by=A().connectivity(doc,defs).byPin,groups=new Map();
    for(const [pin,net] of by){if(!groups.has(net))groups.set(net,[]);groups.get(net).push(pin);}
    return [...groups.values()].map(g=>g.sort().join(",")).sort().join("|");
  }
  // Wiring that keeps every net: try each elbow orientation for the moved wire ends
  // (all combinations up to 6 ends) and keep the first that preserves the partition.
  function connected(doc,defs,ops,moves){
    const movingIds=new Set(ops.map(o=>o.id));
    const want=partition(doc,defs),probe=follow(doc,moves,null,defs,movingIds),count=countEnds(doc,moves);
    const tries=count<=6?1<<count:2;
    for(let t=0;t<tries;t++){
      const w=t===0?probe:follow(doc,moves,count<=6?n=>!!(t>>n&1):()=>true,defs,movingIds);
      const trial={...doc,items:doc.items.map(i=>({...i}))},proj={documents:[trial],library:[]};
      apply(proj,{ok:true,ops:[...ops,...w.ops],wires:w.wires});
      if(partition(trial,defs)===want)return w;
    }
    return null;
  }
  function countEnds(doc,moves){
    const keys=new Set(moves.map(([a])=>A().pointKey(a)));let n=0;
    for(const w of doc.items)if(w.kind==="wire"&&w.points?.length>1&&!w.points.every(p=>A().same(p,w.points[0])))for(const end of [0,w.points.length-1])if(keys.has(A().pointKey(w.points[end])))n++;
    return n;
  }
  const pinMoves=(item,def,kind,set,pairs)=>{
    const before=A().pins(item,def,kind),after=A().pins({...item,...set},set.defObject||def,kind);
    return (pairs||before.map((_,i)=>[i,i])).filter(([a,b])=>before[a]&&after[b]).map(([a,b])=>[before[a].at,after[b].at]);
  };

  // ------------------------------------------------------------ swap positions
  // opts.anchor "centroid" (default: bodies land on each other's bodies) or "origin";
  // opts.side (default true) exchanges top/bottom; opts.text exchanges designator offsets.
  function planSwap(doc,defs,ids,opts={}){
    const kind=doc.kind,chosen=new Set(ids),parts=doc.items.filter(i=>i.kind==="part"&&chosen.has(i.id));
    if(parts.length<2)return fail("Select two or more components to swap.");
    for(const p of parts)if(!geom(defs.get(p.def),kind,p))return fail(p.ref+" has no "+(kind==="pcb"?"footprint":"symbol")+".");
    if(parts.length>2){
      const sig=signature(defs.get(parts[0].def),kind,parts[0]);
      if(parts.some(p=>signature(defs.get(p.def),kind,p)!==sig))return fail("Cycle-swapping more than two components needs the same "+(kind==="pcb"?"footprint":"symbol")+" pins on each.");
    }
    parts.sort(natural);
    const anchor=opts.anchor==="origin"?"origin":"centroid";
    // An angle and text offsets go with the drawing of a footprint, and an imported bottom one is drawn half a turn round.
    const over=p=>kind==="pcb"&&A().pcbMirror.turned(defs.get(p.def),defs,p);
    const rotOf=(p,def)=>kind==="pcb"?A().pcbMirror.rotation(p,defs,def):p.angle||0;
    const cloneLabels=rows=>Array.isArray(rows)?rows.map(a=>({...a,at:Array.isArray(a.at)?a.at.slice():a.at})):null;
    const places=parts.map(p=>{const def=defs.get(p.def);return {x:p.x,y:p.y,angle:p.angle||0,rot:rotOf(p,def),side:sideOf(p),over:over(p),refAt:p.refAt,valueAt:p.valueAt,
      designator:p.designator,boardLabels:p.boardLabels,hiddenBoardLabels:p.hiddenBoardLabels,
      centre:A().world(localCentre(def,kind,p),p)};});
    const ops=[],moves=[];
    parts.forEach((p,i)=>{
      const def=defs.get(p.def),q=places[(i+1)%parts.length],flips=kind==="pcb"&&opts.side!==false&&q.side!==sideOf(p);
      const overAfter=kind==="pcb"&&over(p)!==flips,half=overAfter!==q.over;
      const baseAngle=kind==="pcb"?A().pcbMirror.angleAt(def,defs,q.rot,p):q.angle;
      const set={angle:kind==="pcb"&&flips?(baseAngle+180)%360:baseAngle},offset=at=>at?half?[0-at[0],0-at[1]]:at.slice():null;
      if(anchor==="origin"){set.x=q.x;set.y=q.y;}
      else{const c=localCentre(def,kind,p),r=A().rotate(flips?[-c[0],c[1]]:c,set.angle);set.x=round(q.centre[0]-r[0]);set.y=round(q.centre[1]-r[1]);}
      if(opts.text){
        set.refAt=offset(q.refAt);set.valueAt=offset(q.valueAt);
        if(kind==="pcb"){
          const spinDesignator=d=>d&&half&&Number.isFinite(d.x)?{...d,x:0-d.x,y:0-d.y,angle:((d.angle||0)+180)%360}:d?{...d}:null;
          const copyLabels=rows=>rows?(half&&A().pcbMirror?.labelsTurned?A().pcbMirror.labelsTurned(rows):cloneLabels(rows)):null;
          if(p.designator!=null||q.designator!=null)set.designator=spinDesignator(q.designator);
          if(p.boardLabels!=null||q.boardLabels!=null)set.boardLabels=copyLabels(q.boardLabels);
          if(p.hiddenBoardLabels!=null||q.hiddenBoardLabels!=null)set.hiddenBoardLabels=copyLabels(q.hiddenBoardLabels);
          // When keeping each part on its own side across a Top/Bottom swap, reflect copied PCB
          // designator/boardLabels to match the destination side (leaving refAt/valueAt untouched).
          if(!flips&&q.side!==sideOf(p)&&A().pcbMirror?.partText){
            const m={designator:set.designator,boardLabels:set.boardLabels,hiddenBoardLabels:set.hiddenBoardLabels};
            A().pcbMirror.partText(m);
            if("designator" in set)set.designator=m.designator;
            if("boardLabels" in set)set.boardLabels=m.boardLabels;
            if("hiddenBoardLabels" in set)set.hiddenBoardLabels=m.hiddenBoardLabels;
          }
        }
      }
      ops.push({doc:doc.id,id:p.id,...(flips&&{side:q.side}),set});
      if(kind==="schematic")moves.push(...pinMoves(p,def,kind,set));
    });
    // Schematic wiring (opts.wiring): "follow" drags wire ends with the pins and fails
    // when no elbow arrangement keeps every net; "keep" leaves the wires, so the parts take
    // each other's nets (review the ECO to carry that to the board); "auto" (default)
    // follows when it can and keeps otherwise.
    let wiring={wires:[],ops:[]},exchanged=false;
    if(kind==="schematic"&&opts.wiring!=="keep"){
      wiring=connected(doc,defs,ops,moves);
      if(!wiring&&opts.wiring==="follow")return fail("Swapping "+parts.map(p=>p.ref).join(" and ")+" here would join or split nets where the moved wires cross other connections.");
      if(!wiring){wiring={wires:[],ops:[]};exchanged=true;}
    }else if(kind==="schematic")exchanged=true;
    const refs=parts.map(p=>p.ref);
    return {ok:true,action:"swap",anchor,ops:[...ops,...wiring.ops],wires:wiring.wires,addDefs:[],netsExchanged:exchanged,
      message:(parts.length===2?"Swapped "+refs.join(" ↔ ")+".":"Cycled positions "+refs.join(" → ")+" → "+refs[0]+".")+
        (exchanged?" The wiring stays, so they took each other's nets; use Review ECO to update the board.":"")};
  }

  // ------------------------------------------------------------ footprint variants
  // Chip land patterns (IPC-7351 nominal): pad [w,h], pad centre offset, body [w,h].
  const CHIP={"0201":{metric:"0603",pad:[.46,.4],x:.32,body:[.6,.3]},"0402":{metric:"1005",pad:[.59,.64],x:.485,body:[1,.5]},
    "0603":{metric:"1608",pad:[.9,.95],x:.8,body:[1.6,.8]},"0805":{metric:"2012",pad:[1.025,1.4],x:.9125,body:[2,1.25]},
    "1206":{metric:"3216",pad:[1.125,1.75],x:1.4875,body:[3.2,1.6]},"1210":{metric:"3225",pad:[1.125,2.65],x:1.4875,body:[3.2,2.5]},
    "2512":{metric:"6332",pad:[1.5,3.35],x:2.9,body:[6.3,3.2]}};
  const SIZES=["0201","0402","0603","0805","1206","1210","2512"],CODE=/(^|[^0-9])(0201|0402|0603|0805|1206|1210|2512)(?![0-9])/;
  const codeOf=name=>CODE.exec(String(name||""))?.[2]||null;
  const familyOf=name=>String(name||"").replace(/[_-]?\d{4}Metric/i,"").replace(CODE,"$1#");
  const fpName=def=>geom(def,"pcb")?.name||def?.name||"";
  const sameFpName=(a,b)=>String(a||"").trim().toUpperCase()===String(b||"").trim().toUpperCase();
  const baseId=id=>String(id).replace(/@(0201|0402|0603|0805|1206|1210|2512)$/,"");
  function rename(text,code){
    return String(text).replace(CODE,"$1"+code).replace(/\d{4}Metric/i,CHIP[code].metric+"Metric");
  }
  // A clone of a two-pad chip part with the land pattern of another size.
  function synthesize(def,code){
    const c=CHIP[code],out=JSON.parse(JSON.stringify(def)),srcFp=geom(out,"pcb");
    if(!out.footprint&&srcFp)out.footprint=JSON.parse(JSON.stringify(srcFp));
    const pads=out.footprint.pads;
    const [a,b]=pads,alongX=Math.abs(a.x-b.x)>=Math.abs(a.y-b.y),mid=[(a.x+b.x)/2,(a.y+b.y)/2];
    for(const p of pads){
      const s=Math.sign(alongX?p.x-mid[0]:p.y-mid[1])||1;
      if(alongX){p.x=round(mid[0]+s*c.x);p.y=mid[1];p.w=c.pad[0];p.h=c.pad[1];}
      else{p.y=round(mid[1]+s*c.x);p.x=mid[0];p.w=c.pad[1];p.h=c.pad[0];}
    }
    const [bw,bh]=alongX?c.body:[c.body[1],c.body[0]],x0=round(mid[0]-bw/2),y0=round(mid[1]-bh/2),x1=round(mid[0]+bw/2),y1=round(mid[1]+bh/2);
    out.footprint.shapes=[{kind:"path",points:[[x0,y0],[x1,y0],[x1,y1],[x0,y1]],style:"package",closed:true,fill:true}];
    out.id=baseId(def.id)+"@"+code;
    out.footprint.name=codeOf(out.footprint.name)?rename(out.footprint.name,code):(out.footprint.name||"")+" "+code;
    out.name=codeOf(def.name)?rename(def.name,code):String(def.name).replace(/ \((0201|0402|0603|0805|1206|1210|2512)\)$/,"")+" ("+code+")";
    return out;
  }
  // Footprints a part can switch to: same family (by size) first, then any footprint
  // with the same pad numbers. Two-pad chip families include standard sizes not yet in
  // the library; they are created when chosen.
  function variants(doc,defs,id){
    const part=doc.items.find(i=>i.id===id&&i.kind==="part"),def=part&&primaryDef(defs.get(part.def),defs);
    const placed=part&&A().placedFootprint(defs,part,doc),defFp=def&&geom(def,"pcb");
    if(!placed||!defFp)return [];
    const sig=signature(def,"pcb",part),hasOverride=!!part.footprintName&&!sameFpName(part.footprintName,fpName(def));
    const name=String(part.footprintName||placed.name||fpName(def)).trim(),code=codeOf(name),fam=familyOf(name),out=[];
    for(const d of defs.values()){
      const dfp=geom(d,"pcb");
      if(!dfp||primaryDef(d,defs)!==d||signature(d,"pcb")!==sig)continue;
      const n=fpName(d),c=codeOf(n),family=!!(code&&c&&familyOf(n)===fam);
      const current=hasOverride?sameFpName(part.footprintName,n):d.id===def.id;
      out.push({id:d.id,name:d.name,footprint:n,code:family?c:null,family,current,synthetic:false});
    }
    if(code&&(placed.pads||[]).length===2&&(defFp.pads||[]).length===2){
      for(const c of SIZES)if(!out.some(o=>o.family&&o.code===c)){
        const sid=baseId(def.id)+"@"+c;if(defs.has(sid))continue;
        out.push({id:sid,name:synthesize(def,c).name,footprint:rename(name,c),code:c,family:true,current:false,synthetic:true});
      }
    }
    return out.sort((a,b)=>(b.family-a.family)||(a.family?SIZES.indexOf(a.code)-SIZES.indexOf(b.code):a.footprint.localeCompare(b.footprint))||(b.current-a.current));
  }
  // The family member after (dir 1) or before (dir -1) the part's current footprint.
  function nextVariant(doc,defs,id,dir=1){
    const fam=variants(doc,defs,id).filter(v=>v.family);
    if(fam.length<2)return null;
    const at=fam.findIndex(v=>v.current);
    return fam[(at+dir+fam.length)%fam.length].id;
  }
  function resolveDef(doc,defs,id,defId){
    if(defs.has(defId))return {def:primaryDef(defs.get(defId),defs),added:null};
    const part=doc.items.find(i=>i.id===id),def=primaryDef(defs.get(part?.def),defs),code=/@(\d{4})$/.exec(defId)?.[1];
    if(def&&code&&CHIP[code]&&baseId(defId)===baseId(def.id)&&geom(def,"pcb")?.pads?.length===2){const made=synthesize(def,code);return {def:made,added:made};}
    return {def:null,added:null};
  }
  // Pad pairing [oldIndex,newIndex] into a and b (all terminals, or one gate's pins): by number
  // when the definitions' numbers match, else in order.
  function pairing(fromDef,toDef,kind,a=terminals(fromDef,kind),b=terminals(toDef,kind)){
    const sigOf=list=>list.map(p=>String(p.number)).sort().join(",");
    if(sigOf(a)===sigOf(b)){
      const byNum=new Map();
      for(let j=0;j<b.length;j++){const k=String(b[j].number);if(!byNum.has(k))byNum.set(k,j);}
      return a.map((p,i)=>[i,byNum.get(String(p.number))??-1]);
    }
    return a.map((_,i)=>[i,i]).filter(([,j])=>j<b.length);
  }
  function remapNets(item,fromDef,toDef){
    if(!item.pinNets)return undefined;
    const a=terminals(fromDef,"pcb",item),b=terminals(toDef,"pcb"),pairs=pairing(fromDef,toDef,"pcb",a,b);
    if(signature(fromDef,"pcb",item)===signature(toDef,"pcb"))return undefined;
    const next={};
    for(const [i,j] of pairs){const n=item.pinNets[a[i].number];if(n!==undefined&&b[j])next[b[j].number]=n;}
    return next;
  }
  // The pins of a symbol, each with the pads that it goes to.
  const padsByPin=def=>terminals(def,"schematic").map(p=>p.number+">"+A().padsForPin(def,p.number).join("+")).sort().join(",");
  // Edits that point `items` (in their documents) at `target`, keeping nets. kept: what board parts keep of their own.
  function retarget(docs,defs,entries,target,valueFrom,origin){
    const ops=[],wires=[],kept=[];
    const originFrom=origin?primaryDef(defs.get(origin.part.def),defs):null;
    const pcbInitiated=origin?.doc?.kind==="pcb";
    const targetFpName=geom(target,"pcb")?.name;
    for(const doc of docs){
      const docItems=new Set(doc.items),mine=entries.filter(e=>docItems.has(e));if(!mine.length)continue;
      const moves=[],startOp=ops.length;
      for(const item of mine){
        const from=defs.get(item.def),fromPrimary=primaryDef(from,defs);
        if(doc.kind==="schematic"&&targetFpName&&(!geom(target,doc.kind)||(pcbInitiated&&originFrom&&fromPrimary?.id!==originFrom.id))){
          const set={footprintName:targetFpName===geom(from,"pcb")?.name?null:targetFpName};
          if(valueFrom&&item.value===(from?.value??from?.name))set.value=target.value??target.name;
          ops.push({doc:doc.id,id:item.id,set});
          continue;
        }
        if(!geom(target,doc.kind)){
          // A board from another program has land patterns of its own beside the symbols of its sheets: one stays where the new symbol has the same pins.
          if(doc.kind==="pcb"&&fromPrimary&&fromPrimary.id!==originFrom?.id&&padsByPin(target)===padsByPin(originFrom)){
            const has=A().placedFootprint(defs,item,doc)?.name,wants=target.activeFootprint||target.footprintName;
            kept.push(item.ref+" keeps its footprint "+has+" on "+doc.name+"."+(wants&&!sameFpName(wants,has)?" Its new library part calls for "+wants+".":""));
            if(valueFrom&&item.value===(originFrom.value??originFrom.name))ops.push({doc:doc.id,id:item.id,set:{value:target.value??target.name}});
            continue;
          }
          return {ops,wires,error:(target.name||target.id)+" has no "+(doc.kind==="pcb"?"footprint":"symbol")+" for linked "+(item.ref||item.id)+" on "+(doc.name||doc.id)+"."};
        }
        const set={def:target.id};
        if(item.footprintName!=null)set.footprintName=null;
        if(doc.kind==="pcb"){const nets=remapNets(item,from,target);if(nets)set.pinNets=nets;}
        if(valueFrom&&item.value===(from?.value??from?.name))set.value=target.value??target.name;
        ops.push({doc:doc.id,id:item.id,set});
        if(doc.kind==="schematic")moves.push(...pinMoves(item,from,"schematic",{defObject:target},pairing(from,target,"schematic",A().pins(item,from,"schematic"),A().pins(item,target,"schematic"))));
      }
      if(!moves.length)continue;
      const mineOps=ops.slice(startOp),w=connected(doc,defs,mineOps,moves);
      if(!w)return {ops,wires,error:"The new pins would join or split nets in "+doc.name+". Rewire by hand."};
      ops.push(...w.ops);wires.push(...w.wires);
    }
    return {ops,wires,kept};
  }
  // Parts that follow: the part, other ids given in opts.ids with the same def (on either side), and with
  // opts.project, linked parts (same link and def on the same domain, or same link across domains).
  function targets(doc,defs,part,opts){
    const docs=opts.project?.documents||[doc],ids=new Set([part.id,...(opts.ids||[])]),out=[],seen=new Set();
    const links=new Set(),def=primaryDef(defs.get(part.def),defs),same=i=>i.kind==="part"&&primaryDef(defs.get(i.def),defs)===def;
    for(const i of doc.items)if(ids.has(i.id)&&same(i)){out.push(i);seen.add(i);if(i.link)links.add(i.link);}
    if(opts.project&&opts.linked!==false)for(const d of docs)for(const i of d.items)
      if((d.kind===doc.kind?same(i):i.kind==="part")&&i.link&&links.has(i.link)&&!seen.has(i)){out.push(i);seen.add(i);}
    return {docs,items:out};
  }
  // Switch a placed component (and optionally its linked counterpart) to another named footprint
  // defined on the same component definition without duplicating the def.
  function planFootprint(doc,defs,id,footprintName,opts={}){
    const part=doc.items.find(i=>i.id===id&&i.kind==="part");if(!part)return fail("Select a component.");
    const def=defs.get(part.def);if(!def)return fail(part.ref+" has no library definition.");
    const want=String(footprintName||"").trim();
    const list=A().footprintsOf(def);
    const target=list.find(f=>f.name===want)||list.find(f=>String(f.name||"").trim().toUpperCase()===want.toUpperCase());
    if(!target)return fail("Footprint "+want+" is not defined on "+(def.name||part.ref)+".");
    const current=A().placedFootprint(defs,part,doc);
    if(current&&String(current.name||"").trim().toUpperCase()===String(target.name||"").trim().toUpperCase())
      return fail(part.ref+" already uses "+target.name+".");
    const {docs,items}=targets(doc,defs,part,opts),ops=[];
    const primaryTargetDef=primaryDef(def,defs);
    const retargetDef=A().footprintsOf(primaryTargetDef).some(f=>sameFpName(f.name,target.name))?primaryTargetDef:def;
    for(const d of docs){
      const docItems=new Set(d.items);
      for(const item of items){
        if(!docItems.has(item))continue;
        const itemDef=defs.get(item.def);
        const itemHasTarget=A().footprintsOf(itemDef).some(f=>sameFpName(f.name,target.name));
        if(d.kind==="pcb"&&!itemHasTarget){
          const itemPads=terminals(itemDef,"pcb",item),targetPads=target.pads||[];
          if(itemPads.length&&targetPads.length!==itemPads.length)
            return fail(target.name+" has a different pad count for linked "+(item.ref||item.id)+" on "+(d.name||d.id)+".");
          const isDefault=retargetDef?.footprint&&sameFpName(retargetDef.footprint.name,target.name);
          const set={def:retargetDef.id,footprintName:isDefault?null:target.name};
          const nets=remapNets(item,itemDef,{...retargetDef,footprint:target,footprints:undefined});
          if(nets)set.pinNets=nets;
          ops.push({doc:d.id,id:item.id,set});
          continue;
        }
        const isDefault=itemDef?.footprint&&sameFpName(itemDef.footprint.name,target.name);
        const set={footprintName:isDefault?null:target.name};
        if(d.kind==="pcb"&&item.pinNets){
          const keep=new Set((target.pads||[]).map(p=>String(p.number)));
          set.pinNets=Object.fromEntries(Object.entries(item.pinNets).filter(([k])=>keep.has(k)));
        }
        ops.push({doc:d.id,id:item.id,set});
      }
    }
    const refs=[...new Set(items.map(i=>i.ref))];
    return {ok:true,action:"footprint",ops,wires:[],addDefs:[],footprintName:target.name,
      message:refs.join(", ")+": "+(current?.name||"(default)")+" → "+target.name+"."};
  }
  function planVariant(doc,defs,id,defId,opts={}){
    const part=doc.items.find(i=>i.id===id&&i.kind==="part");if(!part)return fail("Select a component.");
    const from=primaryDef(defs.get(part.def),defs),placed=A().placedFootprint(defs,part,doc);if(!placed)return fail(part.ref+" has no footprint.");
    const {def:target,added}=resolveDef(doc,defs,id,defId);
    const targetFp=target&&geom(target,"pcb");
    if(!targetFp)return fail("Footprint "+defId+" is not available.");
    if((targetFp.pads||[]).length!==(placed.pads||[]).length)return fail(fpName(target)+" has a different pad count.");
    if(target.id===from.id&&(!part.footprintName||sameFpName(part.footprintName,targetFp.name)))
      return fail(part.ref+" already uses "+fpName(target)+".");
    const all=new Map(defs);if(added)all.set(added.id,added);
    const {docs,items}=targets(doc,defs,part,opts),edit=retarget(docs,all,items,target,false,{doc,part});
    if(edit.error)return fail(edit.error);
    const refs=[...new Set(items.map(i=>i.ref))],actualFp=String(part.footprintName||placed.name||fpName(from)||"").trim();
    return {ok:true,action:"variant",ops:edit.ops,wires:edit.wires,addDefs:added?[added]:[],def:target.id,
      message:refs.join(", ")+": "+actualFp+" → "+fpName(target)+"."};
  }

  // ------------------------------------------------------------ library replacement
  const isPlaceableDef=(d,defs)=>{
    const p=primaryDef(d,defs);
    return globalThis.WaffleLibraryStore?.isPlaceable?WaffleLibraryStore.isPlaceable(p):String(p?.state||"").trim().toLowerCase()!=="obsolete";
  };
  const obsoleteMessage=(d,defs)=>{
    const p=primaryDef(d,defs);
    return globalThis.WaffleLibraryStore?.obsoleteMessage?WaffleLibraryStore.obsoleteMessage(p):(p?.name||p?.id||"This component")+" is marked obsolete and cannot be placed. Replace it with another component or change its lifecycle state.";
  };
  function libraryCandidates(doc,defs,id){
    const part=doc.items.find(i=>i.id===id&&i.kind==="part"),def=part&&primaryDef(defs.get(part.def),defs);if(!def)return [];
    const n=terminals(def,doc.kind,part).length,sig=signature(def,doc.kind,part),out=[];
    for(const d of defs.values())if(d.id!==def.id&&!d.mirrorOf&&isPlaceableDef(d,defs)&&geom(d,doc.kind)&&terminals(d,doc.kind).length===n)
      out.push({id:d.id,name:d.name,footprint:fpName(d),category:d.category||"",exact:signature(d,doc.kind)===sig});
    return out.sort((a,b)=>(b.exact-a.exact)||a.name.localeCompare(b.name));
  }
  function planLibrary(doc,defs,id,defId,opts={}){
    const part=doc.items.find(i=>i.id===id&&i.kind==="part");if(!part)return fail("Select a component.");
    const from=defs.get(part.def),target=primaryDef(defs.get(defId),defs);
    if(!target||!geom(target,doc.kind))return fail("That part has no "+(doc.kind==="pcb"?"footprint":"symbol")+".");
    if(!isPlaceableDef(target,defs))return fail(obsoleteMessage(target,defs));
    if(terminals(target,doc.kind).length!==terminals(from,doc.kind,part).length)return fail(target.name+" has a different pin count.");
    const {docs,items}=targets(doc,defs,part,opts),edit=retarget(docs,defs,items,target,opts.keepValue!==true,{doc,part});
    if(edit.error)return fail(edit.error);
    return {ok:true,action:"library",ops:edit.ops,wires:edit.wires,addDefs:[],def:target.id,kept:edit.kept,
      message:[[...new Set(items.map(i=>i.ref))].join(", ")+": "+from.name+" → "+target.name+".",...edit.kept].join(" ")};
  }

  // ------------------------------------------------------------ apply
  // Performs a plan on a project ({documents, library}). null in a `set` removes the field; an op with a `side`
  // puts a board part on that side, at the angle and place in its `set`.
  // touched (optional): a list that receives what the call changed, as the undo journal's hints.
  function apply(project,plan,touched){
    if(!plan?.ok)return project;
    const libById=new Map();
    for(const d of project.library)if(!libById.has(d.id))libById.set(d.id,d);
    let libLen=project.library.length;
    const defOf=id=>{
      if(project.library.length<libLen){libById.clear();libLen=0;}
      if(project.library.length!==libLen){
        for(let i=libLen;i<project.library.length;i++){const d=project.library[i];if(!libById.has(d.id))libById.set(d.id,d);}
        libLen=project.library.length;
      }
      return libById.get(id);
    };
    for(const d of plan.addDefs||[])if(!libById.has(d.id)){const copy=JSON.parse(JSON.stringify(d));project.library.push(copy);libById.set(copy.id,copy);libLen=project.library.length;touched?.push({library:[copy]});}
    const docs=new Map(project.documents.map(d=>[d.id,d])),owners=new Map(),found=(d,item)=>{if(!owners.has(d))owners.set(d,new Set());owners.get(d).add(item);return item;};
    const byDocItems=new Map();
    const docItems=d=>{
      let m=byDocItems.get(d);
      if(!m){m=new Map();for(const i of d.items)if(!m.has(i.id))m.set(i.id,i);byDocItems.set(d,m);}
      return m;
    };
    const find=(docId,id)=>{
      const d=docs.get(docId);const hit=d&&docItems(d).get(id);if(hit)return found(d,hit);
      for(const x of project.documents){const i=docItems(x).get(id);if(i)return found(x,i);}return null;};
    const flips=new Map();let lies;
    for(const op of plan.ops)if(op.side){if(!flips.has(op.doc))flips.set(op.doc,[]);flips.get(op.doc).push({id:op.id,to:{side:op.side,...op.set}});}
    for(const [id,moves] of flips){const flipped=B().place(docs.get(id),project,moves);touched?.push(flipped);}
    for(const op of plan.ops){
      const item=find(op.doc,op.id);if(!item)continue;
      let set=op.set;
      const board=docs.get(op.doc),pcb=board?.kind==="pcb",left=pcb&&("def" in set||"footprintName" in set)&&{def:defOf(item.def),footprintName:item.footprintName};
      if(set.def&&pcb){
        const library=[],def=B().redefine(board,project,item,defOf(set.def),library,lies??=A().pcbMirror.lying(project));
        set={...set,def:def.id};touched?.push({...(library.length&&{library}),...(board.pcbDrawing?.annotations?.[item.sourceRecord]&&{doc:board,fields:["pcbDrawing"]})});
      }
      for(const [k,v] of Object.entries(set)){if(v===null)delete item[k];else item[k]=typeof v==="object"?JSON.parse(JSON.stringify(v)):v;}
      if(left&&B().leaveBody(item,left,defOf(item.def)))(plan.bodies||=[]).push(item.ref);
    }
    A().locks.automatic("attached",plan.wires||[]);
    for(const w of plan.wires||[]){const item=find(w.doc,w.id);if(item)item.points=w.points.map(p=>p.slice());}
    if(touched)for(const [doc,items] of owners)touched.push({doc,items:[...items]});
    return project;
  }

  // ------------------------------------------------------------ editor entry points
  const PREFS="atrium-swap-v1";
  let prefs={anchor:"centroid",text:false};
  try{const raw=globalThis.localStorage?.getItem(PREFS);if(raw)prefs={...prefs,...JSON.parse(raw)};}catch{}
  function setOptions(next){prefs={...prefs,...next};try{globalThis.localStorage?.setItem(PREFS,JSON.stringify(prefs));}catch{}return {...prefs};}
  // ctx: a WaffleProjectSession.command with selection(). A picker stays open through edits and refreshes, so its choice is
  // planned on the project as it is then; one that comes too late says why.
  function run(action,ctx){
    const {project,doc,defs}=ctx,sel=ctx.selection(),selSet=new Set(sel),chosen=doc.items.filter(i=>i.kind==="part"&&selSet.has(i.id));
    // Two parts that trade places are both needed; a new footprint or library part goes to the unlocked ones.
    const free=A().locks.group(chosen,{moves:new Set()}),parts=/^swap-components/.test(action)?chosen:free.items;
    const commit=plan=>{if(!plan.ok){ctx.info(plan.message);return false;}const touched=[],done=new Set(plan.ops.map(o=>o.id)),left=parts.filter(p=>!done.has(p.id)).map(p=>p.ref);
      if(ctx.edit(()=>apply(ctx.project,plan,touched),undefined,()=>touched)===false)return false;
      ctx.info(plan.message+(left.length?" Not changed, another library part: "+left.join(", ")+".":"")+(plan.bodies?" "+B().lostBodies(plan.bodies):"")+free.kept);return true;};
    if(action==="swap-components"||action==="swap-components-origin")
      return commit(planSwap(doc,defs,sel,{...prefs,anchor:action==="swap-components-origin"?"origin":prefs.anchor}));
    const part=parts[0],same=parts.map(p=>p.id);
    if(free.refusal){ctx.info(free.refusal);return false;}
    const replace=(plan,id)=>commit(ctx.doc.items.some(i=>i.id===part.id)?plan(ctx.doc,ctx.defs,part.id,id,{project:ctx.project,ids:same}):fail(part.ref+" is no longer in the design."));
    if(action==="swap-variant"||action==="swap-variant-back"){
      const next=nextVariant(doc,defs,part.id,action==="swap-variant-back"?-1:1);
      if(!next){ctx.info("No other sizes of "+fpName(defs.get(part.def))+" for "+part.ref+". Use Change footprint… for other footprints.");return false;}
      return commit(planVariant(doc,defs,part.id,next,{project,ids:same}));
    }
    if(action==="swap-variant-pick"){
      const list=variants(doc,defs,part.id);
      if(list.length<2){ctx.info("No compatible footprints for "+part.ref+".");return false;}
      return pick("Choose footprint · "+part.ref,list.map(v=>({id:v.id,label:v.footprint,detail:v.family?(v.synthetic?"new size":v.name):"same pads · "+v.name,current:v.current})),
        id=>replace(planVariant,id),{verb:"Use footprint",things:"footprints"});
    }
    if(action==="swap-library"){
      const also=targets(doc,defs,part,{ids:same}).items.length-1;
      const list=libraryCandidates(doc,defs,part.id);
      if(!list.length){const n=terminals(defs.get(part.def),doc.kind,part).length;ctx.info("No library parts with "+n+(n===1?" pin.":" pins."));return false;}
      return pick("Replace "+part.ref+(also?" and "+also+" more":""),list.map(v=>({id:v.id,label:v.name,detail:v.footprint||v.category})),
        async id=>{
          const def=ctx.defs.get(id);
          if(def)await WaffleLazy.forPart(ctx.project,doc.kind,def);
          replace(planLibrary,id);
        },{verb:"Replace",icon:"chip",things:"components"});
    }
    return false;
  }
  // A picker: a filter over a list of choices, the current one shown but not chosen. A press or Space selects a row; the
  // verb, a double-click or Enter on the row chooses it (on main a row's Enter chose it); Enter in the filter takes the
  // first match.
  /** @param {string} title @param {{id:string,label:string,detail?:string,current?:boolean}[]} items @param {(id:string)=>any} choose
   *  @param {{verb:string,icon?:string,things:string}} options */
  async function pick(title,items,choose,{verb,icon,things}){
    const K=globalThis.WaffleUIKit||await WaffleLazy.need("WaffleUIKit");
    let chosen=items.find(it=>!it.current)||null;
    const use={label:verb,role:"primary",disabled:!chosen,run:()=>{choose(chosen.id);}};
    const search=K.search({placeholder:"Filter "+things,label:"Filter "+things});
    const list=K.list([],{label:title,fixed:true,search:search.input,onSelect:row=>{chosen=items[Number(row.dataset.key)];use.button.disabled=false;}});
    function render(){
      const q=search.input.value.trim().toLowerCase();
      const shown=items.filter(it=>!q||(it.label+" "+(it.detail||"")).toLowerCase().includes(q));
      if(!shown.includes(chosen))chosen=shown.find(it=>!it.current)||null;
      use.button.disabled=!chosen;
      list.replaceChildren(...shown.map(it=>{
        const row=K.row({title:it.label+(it.current?" (current)":""),detail:it.detail||"",icon,current:it.current,selected:it===chosen});
        row.dataset.key=String(items.indexOf(it));
        if(it.current)row.setAttribute("aria-disabled","true");
        else{
          const run=()=>{chosen=it;use.button.click();};
          row.addEventListener("dblclick",run);
          row.addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.isComposing){e.preventDefault();run();}});
        }
        return row;
      }));
    }
    search.input.addEventListener("input",render);
    search.input.addEventListener("keydown",e=>{
      if(e.key!=="Enter"||e.isComposing)return;
      e.preventDefault();
      const first=list.querySelector("[role=option]:not([aria-disabled=true])");
      if(first){chosen=items[Number(first.dataset.key)];use.button.click();}
    });
    WaffleShell.dialog({title,body:[search,list],actions:[{label:"Cancel",role:"dismiss"},use],initialFocus:search.input});
    render();
    return true;
  }
  return {planSwap,planVariant,planFootprint,planLibrary,variants,nextVariant,libraryCandidates,apply,run,pick,setOptions,options:()=>({...prefs}),synthesize,family:familyOf,sizeCode:codeOf};
})();
