"use strict";
// @ts-ignore CommonJS entry point; native and browser hosts declare this dependency in their loaders.
if (!globalThis.WaffleComponentMatch && typeof require === "function") require("../library/component-match.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
globalThis.WaffleECO = (() => {
  const A=Waffle;
  // The project file format (layout 2; docs/format-2.md). JSON with keys sorted at
  // every level. The project, its arrays and objects down to depth 3 (documents, each document's
  // fields) have one entry per line, two-space indent; every deeper value (a board item, a pad, a
  // point) is one minified line, unless that line would exceed LINE characters, when it is laid
  // out the same way one level down. Non-integer numbers below 1e9 keep 12 significant digits
  // (83.82000000000001 -> 83.82). Diffs stay one line per changed object. app/save-cache.js
  // writes the same bytes incrementally and mcp/headless.js the same bytes headless.
  const LINE=1024,DEPTH=4,skip=x=>x===undefined||typeof x==="function"||typeof x==="symbol";
  const num=A.projectNumber;
  function sorted(v){
    if(typeof v==="number")return num(v);
    if(Array.isArray(v))return v.map(sorted);
    if(v===null||typeof v!=="object")return v;
    const o=Object.create(null);
    for(const k of Object.keys(v).sort())o[k]=sorted(v[k]);
    return o;
  }
  // v is sorted(); d its depth (the project is 0).
  function layout(v,d){
    if(v===null||typeof v!=="object")return JSON.stringify(v);
    if(d>=DEPTH){const m=JSON.stringify(v);if(m.length<=LINE)return m;}
    const inner=" ".repeat(2*d+2),outer=" ".repeat(2*d);
    if(Array.isArray(v))return v.length?"[\n"+inner+v.map(x=>skip(x)?"null":layout(x,d+1)).join(",\n"+inner)+"\n"+outer+"]":"[]";
    const keys=Object.keys(v).filter(k=>!skip(v[k]));
    return keys.length?"{\n"+inner+keys.map(k=>JSON.stringify(k)+": "+layout(v[k],d+1)).join(",\n"+inner)+"\n"+outer+"}":"{}";
  }
  const serialize=p=>layout(sorted(p),0)+"\n";
  const componentItems=(d,defs)=>{const masked=d.kind==="schematic"?globalThis.WaffleSchObjects?.maskedIds?.(d,defs):null;return d.items.filter(i=>i.kind==="part"&&!masked?.has(i.id));};
  const natural2=new Intl.Collator("en",{numeric:true});
  const cmp=(a,b)=>natural2.compare(String(a??""),String(b??""));
  const idFor=r=>JSON.stringify([r.sheet,r.sourceId,r.link,r.targetId,r.field,r.pin??null]);
  function comparePinPads({sd,bp,fp,pinRef,padRef,pinTarget,netOf,issues,onPad}){
    const pins=pinTable(sd),pads=padTable(fp),padOwner=new Map();
    for(const [number,pinGroup] of pins){
      if(pinGroup.length!==1){issues.add(pinRef+" pin "+number+" is ambiguous.");continue;}
      for(const padNum of padsFor(sd,number,pinTarget)){
        if(!pads.has(padNum))issues.add(pinRef+" pin "+number+" has no matching footprint pad"+(padNum!==number?" "+padNum:"")+".");
        else padOwner.set(padNum,{pinNum:number,pin:pinGroup[0]});
      }
    }
    for(const [number,padGroup] of pads){
      const owner=padOwner.get(number);
      if(!owner){issues.add(padRef+" pad "+number+" has no matching schematic pin.");continue;}
      // A new part has no nets yet, whatever its footprint names.
      const oldNets=!bp?[""]:own(bp.pinNets,number)?[bp.pinNets[number]]:[...new Set(padGroup.map(p=>p.net||""))];
      if(oldNets.length!==1){issues.add(padRef+" pad "+number+" has inconsistent footprint net assignments.");continue;}
      const {net,bad}=netOf(owner.pinNum);
      if(bad){issues.add(pinRef+" pin "+owner.pinNum+" has conflicting schematic net names.");continue;}
      if(owner.pin.hidden&&!net){issues.add(pinRef+" pin "+owner.pinNum+" is hidden and its net is unresolved.");continue;}
      onPad(number,oldNets[0],net);
    }
  }
  function forEachBoardNet(items,defs,onPad,onCopper){
    for(const i of items)if(i.kind==="part"){
      const seen=new Set();
      for(const [k,v] of Object.entries(i.pinNets||{})){if(v)onPad(v,i,k);seen.add(k);}
      for(const p of A.placedFootprint(defs,i)?.pads||[]){const k=String(p.number);if(!seen.has(k)&&p.net){onPad(p.net,i,k);seen.add(k);}}
    }else if(typeof i.net==="string"&&i.net)onCopper(i.net,i);
  }
  // Nets of Altium/OrCAD sheets with several names: board name when one matches, else OrCAD precedence (power > off-page > port+alias) when unsplit.
  function boardNames(nets,board,defs){
    const onBoard=new Set(),owners=new Map(),found=new Map(),see=n=>onBoard.add(n),all=n=>[...new Set([n.name,...n.names])];
    const isOrcad=d=>d.netNaming==="orcad"||/\.dsn$/i.test(d.sourceName||""),pwrs=n=>new Set(n.local.flatMap(({net:g})=>g.sources.filter(s=>s.type==="power").map(s=>s.name)));
    const dsnWin=(n,p)=>n.local.every(l=>isOrcad(l.inst.doc))&&n.local.every(({net:g})=>{if(g.names.length<=1)return true;
      const off=new Set(g.sources.filter(s=>s.type==="offsheet").map(s=>s.name)),k=t=>new Set(g.sources.filter(s=>s.type===t&&(t!=="label"||!(s.item?.kind==="wire"&&off.has(s.name)))).map(s=>s.name)).size;
      return k("power")===1||!k("power")&&(off.size===1&&k("label")<=1&&(off.has(n.name)||p.size===1)||!off.size&&k("port")===1&&k("label")<=1);});
    forEachBoardNet(board.items,defs,see,see);for(const n of nets)for(const x of all(n))owners.set(x,(owners.get(x)||0)+1);
    for(const n of nets)if(n.conflict&&n.local.every(l=>isOrcad(l.inst.doc)||/\.schdoc$/i.test(l.inst.doc.sourceName||""))){const p=pwrs(n),[x,...more]=all(n).filter(x=>onBoard.has(x));
      if(p.size>1&&n.local.some(l=>isOrcad(l.inst.doc)))continue;else if(x&&!more.length&&owners.get(x)===1)found.set(n.name,x);else if(!x&&dsnWin(n,p))found.set(n.name,n.name);}
    return found;
  }
  function preview(project,scope,boardId,opts={}){
    const cx=context(project,scope,boardId,opts),{board,defs,issues}=cx,rows=[];
    const boardRefs=new Map();
    for(const p of cx.parts)groupInto(boardRefs,up(p.ref),p);
    for(const c of cx.comps.values()){
      if(!c.inScope)continue;
      const m=cx.matched.get(c.key),sources=c.gates,ctx=sources[0],sp=ctx.p;
      if(!m){issues.add(ctx.sheet.name+" / "+sp.ref+" has no linked footprint on "+board.name+".");continue;}
      const bp=m.bp,link=bp.link||sp.link||"",sd=defs.get(sp.def),bd=defs.get(bp.def);
      const base={sheet:ctx.sheet.id,sheetName:ctx.sheet.name,component:bp.ref,sourceId:sp.id,link,targetId:bp.id};
      function add(field,before,after,pin){
        if(before===after)return;
        const row={...base,field,before,after};
        if(pin!==undefined)row.pin=pin;
        rows.push(row);
      }
      if(sp.ref && sp.ref!==bp.ref){
        add("ref",bp.ref,sp.ref);
        if((boardRefs.get(sp.ref.toUpperCase())||[]).some(i=>i.id!==bp.id))issues.add(sp.ref+" is already in use on the board. Review related renames together.");
      }
      add("value",bp.value,sp.value);
      comparePinPads({
        sd,bp,fp:A.placedFootprint(defs,bp),pinRef:sp.ref,padRef:bp.ref,pinTarget:sp,issues,
        netOf:pinNum=>{const r=c.net(pinNum);return {net:r.net,bad:ctx.bad.has(r.net)};},
        onPad:(number,before,after)=>add("net",before,after,number)
      });
    }
    for(const p of cx.extras)issues.add(board.name+" / "+p.ref+" has no linked component in the selected schematics.");
    const fields={ref:0,value:1,net:2};
    rows.sort((a,b)=>{
      const humanOrder=natural2.compare(a.component,b.component)||fields[a.field]-fields[b.field]||natural2.compare(a.pin||"",b.pin||"");
      if(humanOrder)return humanOrder;
      const left=idFor(a),right=idFor(b);return left<right?-1:left>right?1:0;
    });
    return {eco:{format:"atrium-eco",version:1,scope,board:boardId,boardName:board.name,rows,...(opts.matchDecisions?{matchDecisions:opts.matchDecisions}:{})},review:cx.review,matches:cx.matches,issues:[...issues].sort()};
  }
  function validateOrder(patch){
    if(!patch || patch.format!=="atrium-eco"||patch.version!==1||typeof patch.scope!=="string"||typeof patch.board!=="string"||!Array.isArray(patch.rows))throw Error("Unsupported Waffle ECO file.");
    const keys=new Set();
    for(const r of patch.rows){
      if(!r||!["ref","value","net"].includes(r.field)||["sheet","sourceId","link","targetId","before","after"].some(k=>typeof r[k]!=="string")||
        (r.field==="net"?(typeof r.pin!=="string"||!r.pin):r.pin!==undefined))throw Error("Invalid ECO change.");
      const k=idFor(r);if(keys.has(k))throw Error("ECO contains duplicate changes.");keys.add(k);
    }
  }
  function resolve(project,patch){
    validateOrder(patch);
    const current=preview(project,patch.scope,patch.board,{matchDecisions:patch.matchDecisions}), live=new Map(current.eco.rows.map(r=>[idFor(r),r]));
    const valid=[],stale=[];
    for(const r of patch.rows){const v=live.get(idFor(r));if(v && v.before===r.before && v.after===r.after)valid.push(v);else stale.push(r);}
    return {current,valid,stale};
  }
  function prepare(project,patch){
    const result=resolve(project,patch);
    if(result.current.review.pending)throw Error("Review component matches before executing this ECO.");
    if(result.stale.length)throw Error("This ECO is stale. Recompare the schematic and board before applying it.");
    const board=project.documents.find(d=>d.id===patch.board),parts=componentItems(board);
    const byId=new Map(parts.map(p=>[p.id,p])),renames=new Map();
    for(const r of result.valid)if(r.field==="ref")renames.set(r.targetId,r.after);
    const used=new Map();
    for(const p of parts){
      const ref=(renames.get(p.id)??p.ref).toUpperCase(),other=used.get(ref);
      if(other && (renames.has(p.id)||renames.has(other.id)))throw Error("The selected changes would duplicate board designator "+ref+".");
      used.set(ref,p);
    }
    return ()=>{
      for(const r of result.valid){
        const p=byId.get(r.targetId);
        if(r.field==="net")p.pinNets={...p.pinNets,[r.pin]:r.after};
        else p[r.field]=r.after;
      }
      return result.valid.length;
    };
  }
  const apply=(project,patch)=>prepare(project,patch)();

  // =====================================================================================
  // ECO v2: "Update PCB Document" and "Update Schematic from PCB" (Altium-style change list).
  //
  // plan(project,{board,scope,direction,removeExtras,rooms}) ->
  //   {format:"atrium-eco",version:2,direction:"pcb"|"sch",scope,board,boardName,options,changes,issues}
  // scope: "*" (every sheet), a sheet or a list of sheets by ID or name (each with the sheets below it),
  // or none for the board's stored scope (Waffle.boardScope). The plan's scope is "*" or a list of sheet IDs.
  // A change: {id,group,action,object,document,before,after,selected,requires?,via?,...}. Actions:
  //   link, addComponent, removeComponent, ref, value, footprint, param   (components)
  //   addNet, renameNet, removeNet, padNet                                (nets)
  //   netClass, diffPair, room                                            (directives and rooms)
  // Components are keyed by designator: the gates of a multi-gate part (same definition and
  // designator; gate in item.unit, item.part accepted) are one component with one footprint,
  // and each pin's net comes from the gate that owns it. component-match.js pairs identities
  // before scoring the remaining components together. New footprints go in a packed grid beside the board edge, one
  // cluster per sheet. Removal is opt-in and never touches locked footprints.
  // validate() runs the selected changes on a copy; execute() runs them on the project (call it
  // inside one editor edit for one undo step) and returns a per-change status report. execute() also stores
  // the plan's scope as the sheets the board implements (board.sync.scope), unless {keepScope:true}.
  const up=s=>String(s??"").trim().toUpperCase();
  const annotated=r=>!!String(r||"").trim()&&!/[?*]/.test(r);
  const own=(o,k)=>!!o&&typeof o==="object"&&Object.prototype.hasOwnProperty.call(o,k);
  const unitOf=p=>A.unitOf(p)||1;
  const fail=m=>{throw Error(m);};
  const wanted=(d,item)=>String(item?.footprintName||d?.activeFootprint||d?.footprintName||d?.footprint?.name||"").trim();
  const plural=(n,one,many=one+"s")=>globalThis.WaffleI18n?.plural?.(n,one,many)??n+" "+(n===1?one:many);
  // Inline channels (channels.js groups on one sheet) by channel ID: WaffleMultichannel.inlineChannels entries.
  const inlineById=project=>new Map((globalThis.WaffleMultichannel?.inlineChannels?.(project)||[]).map(e=>[e.channel.id,e]));
  // The live inline channel a schematic part belongs to; a Repeat sheet's channel parts have none.
  const inlineOf=(inline,p)=>{const e=!p.mcInstance&&p.channelGroup&&inline.get(p.channel);return e&&e.group.id===p.channelGroup?e:null;};
  const changeId=(action,...keys)=>JSON.stringify([action,...keys.map(k=>k??"")]);
  const GROUP_OF={link:"Link Components",addComponent:"Add Components",removeComponent:"Remove Components",ref:"Change Components",
    channelOverride:"Change Components",value:"Change Components",footprint:"Change Components",param:"Change Components",channel:"Change Components",addNet:"Add Nets",renameNet:"Rename Nets",
    removeNet:"Remove Nets",padNet:"Pad Nets",netClass:"Net Classes",diffPair:"Differential Pairs",pcbRule:"Design Rules",room:"Rooms",removeRoom:"Rooms"};
  const GROUPS=[...new Set(Object.values(GROUP_OF))];
  const RUN_ORDER=["link","removeComponent","ref","channelOverride","value","footprint","param","channel","addComponent","renameNet","addNet","padNet","removeNet","netClass","diffPair","pcbRule","removeRoom","room"];
  const ACTION_LABEL={link:"Link",addComponent:"Add",removeComponent:"Remove",ref:"Modify designator",channelOverride:"Override channel designator",value:"Modify comment",footprint:"Change footprint",
    param:"Modify parameter",channel:"Assign channel",addNet:"Add net",renameNet:"Rename net",removeNet:"Remove net",padNet:"Pad net",netClass:"Net class",diffPair:"Differential pair",pcbRule:"Design rule",room:"Add room",removeRoom:"Remove room"};
  // Extra schematic-direction actions and planners (pin-swap.js: pin and gate swaps from the board).
  const SCH_PLANNERS=[];
  function extendSch(action,{group,label,run,plan}){GROUP_OF[action]=group;if(!GROUPS.includes(group))GROUPS.push(group);if(!RUN_ORDER.includes(action))RUN_ORDER.push(action);ACTION_LABEL[action]=label;SCH[action]=run;if(plan&&!SCH_PLANNERS.includes(plan))SCH_PLANNERS.push(plan);}
  function groupInto(map,k,v){if(!map.has(k))map.set(k,[]);map.get(k).push(v);}
  function footprintDef(project,sd,fpName,fpIndex){
    const w=up(fpName||wanted(sd));
    if(sd){
      if(w&&A.footprintsOf(sd).some(f=>up(f.name)===w))return sd;
      if(!fpName&&sd.footprint)return sd;
    }
    if(!w)return sd?.footprint?sd:null;
    const hit=fpIndex?fpIndex.get(w):project.library.find(d=>!d.mirrorOf&&A.footprintsOf(d).some(f=>up(f.name)===w));return hit||(sd?.footprint?sd:null);
  }
  const padsFor=(def,pinNum,item)=>A.padsForPin?A.padsForPin(def,pinNum,item):[String(pinNum??"")];
  function pinTable(sd){
    const m=new Map(),list=sd?.symbol?.pins||[],seen=new Set(),minMode=new Map();
    const modeOf=p=>A.itemDisplayMode?A.itemDisplayMode(p):(Number.isInteger(p.displayMode)&&p.displayMode>=0?p.displayMode:(p.alt===true?1:p.alt===false?0:null));
    for(const p of list){if(p.number===""||p.number==null)continue;const dm=modeOf(p),r=dm==null?-1:dm,k=(p.part||0)+"\0"+String(p.number);if(!(minMode.get(k)<=r))minMode.set(k,r);}
    for(const p of list){
      if(p.number===""||p.number==null)continue;
      const dm=modeOf(p),k=(p.part||0)+"\0"+String(p.number);
      if(dm!=null&&dm>0&&(minMode.get(k)<dm||seen.has(k)))continue;
      seen.add(k);groupInto(m,String(p.number),p);
    }
    return m;
  }
  // Footprint-owned vias and thermal vias are excluded while ECO matches numbered pins/pads.
  function padTable(fp){const m=new Map();for(const p of fp?.pads||[])if(A.isPinPad(p))groupInto(m,String(p.number),p);return m;}

  // ------------------------------------------------------------------ comparison context
  const assignmentCache=new WeakMap();
  // A review decision changes which candidate is accepted, but leaves the assignment evidence
  // unchanged. Retain the last committed assignment per board for asynchronous dialog/status plans.
  // Validate/execute always recompute directly from the model, including uncommitted edits.
  function matchingVersion(project,board,sheets,scope){
    const undo=globalThis.WaffleJournal;
    if(!undo?.documentVersions)return null;
    const v=undo.documentVersions(board,project);
    if(!v)return null;
    const stamps=[scope,v.floor,v.library,v.project,v.parameters,v.items,v.outer];
    for(const sheet of sheets){
      const s=undo.documentVersions(sheet,project);if(!s)return null;
      stamps.push(sheet.id,s.items,s.outer);
    }
    return JSON.stringify(stamps);
  }
  function cachedLocal(project,defs){
    return (doc,build)=>{
      const entry=A.sheetEntry(project,doc,defs);
      return entry?(entry.local??=build()):build();
    };
  }
  function *contextSteps(project,scope,boardId,opts={}){
    let tick=0;
    const board=boardId!=null?A.findDocument(project,boardId,"pcb"):A.boardSelection(project,{}).board;
    const all=project.documents.filter(d=>d.kind==="schematic");
    // Sheets by ID or name, like the authoring tools; no scope is the board's stored one. "*" is no stored
    // scope: every sheet no other board's stored scope claims (Waffle.scopeSheets).
    if(scope===undefined)scope=A.boardScope(project,board);
    else if(scope!=="*")scope=[...new Set((Array.isArray(scope)?scope:[scope]).map(x=>(A.findDocument(project,x,"schematic")||
      fail("No schematic sheet is called "+x+". Sheets: "+all.map(d=>d.name).join(", ")+".")).id))];
    if(!board||!all.length)throw Error("Choose a schematic and a board from this project.");
    const inScope=A.scopeSheets(project,scope,board),sheets=all.filter(d=>inScope.has(d.id));
    const defs=new Map(project.library.map(d=>[d.id,d])),issues=new Set();
    // Manual and background plans reuse the shared, journal-certified sheet graphs.
    const hier=globalThis.WaffleHierarchy?globalThis.WaffleHierarchy.compileCached(project,{defs}):null;
    const channelLimit=hier?.issues.find(issue=>issue.kind==="channelLimit");
    if(channelLimit)throw Error(channelLimit.text);
    const conflicted=hier?new Set(hier.nets.filter(n=>n.conflict).map(n=>n.name)):null,boardName=conflicted?.size?boardNames(hier.nets,board,defs):new Map();
    for(const name of boardName.keys())conflicted.delete(name);
    for(const inst of hier?.instances||[])if(!globalThis.WaffleMultichannel&&inst.channel&&inst.channel.index===1&&inScope.has(inst.doc.id))
      issues.add(inst.doc.name+" repeats in "+inst.symbol.name+". Only its first channel is synchronised with the board.");
    const graphs=new Map(),schNets=new Set();
    // Every net of the compiled project (all sheets and channels), so a partial comparison
    // never mistakes a net of an uncompared sheet for one the schematic dropped.
    for(const s of all){
      if((++tick&15)===0)yield;
      const mine=hier?.byDoc.get(s.id),graph=mine||A.sheetNets(project,s,defs);
      graphs.set(s.id,{graph,stored:!s.items.some(i=>["wire","netlabel","power","port","offsheet","sheetsymbol","bus"].includes(i.kind)),bad:mine?conflicted:new Set((graph.nets||[]).filter(n=>n.conflict).map(n=>n.name))});
      if(graphs.get(s.id).stored)for(const p of componentItems(s,defs))for(const n of Object.values(p.pinNets||{}))if(n)schNets.add(n);
      for(const v of graph.byPin.values())if(v)schNets.add(v);
      for(const v of graph.byWire?.values?.()||[])if(v)schNets.add(v);
    }
    for(const m of hier?.byInstance?.values?.()||[]){for(const v of m.byPin.values())if(v)schNets.add(v);for(const v of m.byWire?.values?.()||[])if(v)schNets.add(v);}
    for(const n of hier?.nets||[])if(n.name)schNets.add(n.name);
    for(const name of boardName.values())schNets.add(name);
    const comps=new Map(),allLinks=new Set(),allRefs=new Set(),duplicateRefs=new Set();
    for(const sheet of all){
      const scoped=inScope.has(sheet.id);
      const masked=globalThis.WaffleSchObjects?.maskedIds?.(sheet,defs);
      for(const p of (globalThis.WaffleMultichannel?.sheetParts(project,sheet,hier)||sheet.items.filter(i=>i.kind==="part"))){
        if(masked?.has(p.id))continue;
        if((++tick&127)===0)yield;
        if(p.link)allLinks.add(p.link);
        if(annotated(p.ref))allRefs.add(up(p.ref));
        // Every sheet contributes gates (a part's gates may sit on other sheets); only components
        // with a gate on a compared sheet are compared.
        if(!annotated(p.ref)){if(!scoped)continue;issues.add(sheet.name+" / "+(p.ref||"(no designator)")+" is not annotated. Annotate the schematics before updating the board.");continue;}
        let key=up(p.ref);
        const g=graphs.get(sheet.id),multi=(A.unitCount(defs.get(p.def))||1)>1;
        let c=comps.get(key);
        if(c&&(!multi||c.def!==p.def||c.gates.some(x=>unitOf(x.p)===unitOf(p)))){
          issues.add("Duplicate schematic designator "+p.ref+".");duplicateRefs.add(key);
          key=JSON.stringify([key,p.id,p.mcInstance?.id||""]);c=null;
        }
        if(!c){c={key,ref:p.ref.trim(),def:p.def,value:p.value??"",footprintName:p.footprintName||"",parameters:p.parameters||null,gates:[],inScope:false};comps.set(key,c);}
        else{
          if((p.value??"")!==c.value)issues.add("The gates of "+c.ref+" have different comments ("+c.value+", "+(p.value??"")+").");
          if(up(p.footprintName||"")!==up(c.footprintName||""))issues.add("The gates of "+c.ref+" have different footprints ("+(c.footprintName||"(default)")+", "+(p.footprintName||"(default)")+").");
        }
        if(scoped)c.inScope=true;
        c.gates.push({p,sheet,graph:(p.mcInstance&&hier?.byInstance.get(p.mcInstance.id))||g.graph,bad:g.bad,stored:g.stored});
      }
    }
    // A component another populated board without a stored scope holds is that board's share (Waffle.boardExpects).
    const expected=scope==="*"?A.boardExpects(project,board,scope):null;
    if(expected?.away)for(const c of comps.values())if(c.inScope&&!expected.expects({links:c.gates.map(g=>g.p.link).filter(Boolean),ref:c.ref}))c.inScope=false;
    // The background match cache holds while the board's sheets and the parts other boards share hold.
    const scopeKey=expected?expected.print:JSON.stringify([...inScope].sort());
    const fpIndex=new Map();
    for(const d of project.library)if(!d.mirrorOf)for(const f of A.footprintsOf(d)){const k=up(f.name);if(k&&!fpIndex.has(k))fpIndex.set(k,d);}
    for(const c of comps.values()){
      c.sd=defs.get(c.def);c.fd=footprintDef(project,c.sd,c.footprintName,fpIndex);
      c.fp=c.fd?A.resolveFootprint(c.fd,c.footprintName?{footprintName:c.footprintName}:null):null;
      c.sheet=(c.gates.find(g=>inScope.has(g.sheet.id))||c.gates[0]).sheet;
      c.links=[...new Set(c.gates.map(g=>g.p.link).filter(Boolean))];
      // A pin's net comes from whichever placed gate owns it (shared pins: the first gate that names one).
      c.net=n=>{for(const g of c.gates){const v=g.graph.byPin.get(g.p.id+"/"+n)||(g.stored&&g.p.pinNets?.[n]);if(v)return {net:boardName.get(v)??v,bad:!!g.bad?.has(v)};}return {net:"",bad:false};};
    }
    const parts=componentItems(board),byLink=new Map(),byRef=new Map();
    for(const bp of parts){if(bp.link)groupInto(byLink,bp.link,bp);groupInto(byRef,up(bp.ref),bp);}
    for(const list of byRef.values())if(list.length>1)issues.add("Duplicate board designator "+list[0].ref+".");
    const C=globalThis.WaffleComponentMatch,location=C.boardLocations(board),bySource=new Map(),byTarget=new Map(parts.map(p=>[p.id,p]));
    const left=[],right=[],linkUse=new Map(),inlineByChannel=inlineById(project);
    for(const c of comps.values()){
      if((++tick&127)===0)yield;
      // A part left behind by a removed inline channel is a plain part.
      const g=c.gates[0],p=g.p,inline=inlineOf(inlineByChannel,p),channel=p.mcInstance?.id||(p.channelGroup&&!inline?"":p.channel)||"";
      c.sourceKey=JSON.stringify([g.sheet.id,p.id,channel]);
      c.channel=channel;
      c.inlineChannel=inline;
      c.location={sheet:g.sheet.id,channel,x:p.x,y:p.y};
      for(const link of c.links)groupInto(linkUse,link,c);
      bySource.set(c.sourceKey,c);
      left.push(C.describe(p,c.sd,{key:c.sourceKey,ids:c.gates.map(g=>g.p.id),links:c.links,unit:1,sheet:g.sheet.id,
        channel,room:up(p.mcInstance?.suffix?.slice(1)||inline?.name||g.sheet.name),plane:g.sheet.id,
        footprint:up(c.fp?.name||wanted(c.sd,c)),pins(){
          const m=new Map();
          for(const n of pinTable(c.sd).keys()){const r=c.net(n);if(r.net&&!r.bad)for(const padNum of padsFor(c.sd,n,c))m.set(padNum,r.net);}
          return m;
        }}));
    }
    for(const p of parts){
      if((++tick&127)===0)yield;
      // An unannotated symbol still owns its exact footprint while annotation is pending.
      if(p.link&&allLinks.has(p.link)&&!linkUse.has(p.link))continue;
      const d=defs.get(p.def),loc=location(p);
      right.push(C.describe(p,d,{unit:1,sheet:loc.sheet,channel:loc.channel,room:loc.room,plane:loc.source?.sheet||"",
        x:loc.source?.x,y:loc.source?.y,boardAt:[p.x,p.y],pins:()=>C.boardPins(p,d)}));
    }
    const version=opts.background&&matchingVersion(project,board,all,scopeKey),previous=version&&assignmentCache.get(board);
    let result;
    if(previous&&previous.version===version&&previous.hierarchy===globalThis.WaffleHierarchy&&previous.channels===globalThis.WaffleMultichannel&&previous.objects===globalThis.WaffleSchObjects)result=previous.result;
    else{
      result=yield* C.steps(left,right,{strictSheet:true,background:!!opts.background});
      // A different task may have edited the project while the worker was scoring candidates.
      if(version&&version===matchingVersion(project,board,all,scopeKey))assignmentCache.set(board,{version,result,
        hierarchy:globalThis.WaffleHierarchy,channels:globalThis.WaffleMultichannel,objects:globalThis.WaffleSchObjects});
    }
    const matched=new Map(),taken=new Set(),reserved=new Set(result.reviewTargets);
    const matches=[],sources=[],targets=[],removals=new Map(),pending=new Set();
    const decisions=Array.isArray(opts.matchDecisions)?opts.matchDecisions:[];
    const sourcePicks=new Map(decisions.filter(d=>d&&typeof d.source==="string").map(d=>[d.source,d]));
    const targetPicks=new Map(decisions.filter(d=>d&&d.source===undefined).map(d=>[d.target,d]));
    const targetRecords=new Map(right.map(r=>[r.key,r])),stamps=new Map();
    function stamp(r){
      if(!stamps.has(r)){
        const pinMap=r.pins(),pairs=pinMap instanceof Map?[...pinMap]:Object.entries(pinMap||{});
        const evidence=[r.ids,r.links,r.sourceIds,r.ref,r.value,r.footprint,r.library,r.sheet,r.channel,r.room,r.x,r.y,r.boardAt,pairs.sort((a,b)=>cmp(a[0],b[0]))];
        // The token expires a saved choice after edits. Keep it small even for a large BGA.
        const text=JSON.stringify(evidence);let h=2166136261,j=5381;
        for(let i=0;i<text.length;i++){const n=text.charCodeAt(i);h=Math.imul(h^n,16777619);j=Math.imul(j,33)^n;}
        stamps.set(r,(h>>>0).toString(36)+"."+(j>>>0).toString(36));
      }
      return stamps.get(r);
    }
    function accept(c,id,info){
      const bp=byTarget.get(id);
      matched.set(c.key,{bp,how:info.by,info});taken.add(id);
      if(c.inScope){
        const pair={source:c.sourceKey,target:id,sourceRef:c.ref,targetRef:bp.ref,sheet:c.sheet.name,...info};
        if(duplicateRefs.has(up(c.ref)))pair.sourceAt=[c.location.x,c.location.y];
        if(byRef.get(up(bp.ref))?.length>1)pair.targetAt=[bp.x,bp.y];
        matches.push(pair);
      }
    }
    const reviewTargetIds=new Set(),waitingTargets=new Set();
    for(const a of left){
      if((++tick&127)===0)yield;
      const c=bySource.get(a.key),m=result.pairs.get(a.key);
      if(!result.reviewSources.has(a.key)){
        if(m)accept(c,m.target,m);
        continue;
      }
      c.skip=true;
      if(!c.inScope)continue;
      const evidence=result.choices.get(a.key)||[],candidates=evidence.map(e=>e.target),pick=sourcePicks.get(a.key);
      for(const id of candidates)reviewTargetIds.add(id);
      const row={source:a.key,ref:c.ref,sheet:c.sheet.name,channel:c.channel,at:[a.x,a.y],proposed:m?.target||null,candidates,evidence,
        confidence:m?.confidence??0,reasons:m?.reasons||[result.unpairedReasons?.get(a.key)||"A board footprint also fits another schematic component"],stamp:stamp(a)};
      if(pick&&pick.stamp===row.stamp&&(pick.target===null||candidates.includes(pick.target)&&
        stamp(targetRecords.get(pick.target))===pick.targetStamp&&!taken.has(pick.target))){
        c.skip=false;row.choice=pick.target;
        if(pick.target){
          const e=evidence.find(e=>e.target===pick.target);
          accept(c,pick.target,{by:"review",confidence:e.confidence,reasons:["Pair chosen in component review",...e.reasons],review:false});
        }
      }else{
        pending.add(a.key);
        for(const id of candidates)waitingTargets.add(id);
      }
      sources.push(row);
    }
    for(const id of reviewTargetIds){
      if((++tick&127)===0)yield;
      const p=byTarget.get(id),pick=targetPicks.get(id),signature=stamp(targetRecords.get(id));
      const assigned=taken.has(id),waiting=waitingTargets.has(id);
      const row={target:id,ref:p.ref,at:[p.x,p.y],value:p.value||"",footprint:A.placedFootprint(defs,p)?.name||"",locked:!!p.locked,stamp:signature,assigned,waiting};
      if(!assigned&&!waiting){
        if(p.locked||opts.direction==="sch")row.choice="keep";
        else if(pick?.stamp===signature&&["keep","remove"].includes(pick.action))row.choice=pick.action;
        else pending.add(id);
        if(row.choice==="remove")removals.set(id,true);
      }
      targets.push(row);
    }
    // A copied schematic link cannot be written onto two board footprints. Keep a unique
    // board link when possible; a reviewed new copy receives its own link when the ECO runs.
    for(const c of comps.values()){
      const bp=matched.get(c.key)?.bp;
      const free=link=>link&&(!byLink.has(link)||byLink.get(link).length===1&&byLink.get(link)[0]===bp);
      c.preferredLink=c.links.find(l=>linkUse.get(l).length===1&&free(l))||
        (bp?.link&&free(bp.link)?bp.link:"");
    }
    const usedLinks=new Set([...allLinks,...byLink.keys()]);
    function fresh(c){
      const base="eco-"+encodeURIComponent(c.gates.map(g=>g.p.id).sort()[0]);let n=1,link=base;
      while(usedLinks.has(link))link=base+"-"+(++n);
      usedLinks.add(link);return link;
    }
    const repeated=new Map();
    for(const c of comps.values())if((!c.channel||c.inlineChannel)&&!c.preferredLink)c.preferredLink=fresh(c);
    for(const c of comps.values())if(c.channel&&!c.inlineChannel)groupInto(repeated,JSON.stringify(c.gates.map(g=>g.p.id).sort()),c);
    for(const group of repeated.values()){
      // All instances share one schematic link base. Applying the first channel may already
      // have written it when the next channel validates the same underlying schematic gate.
      const source=group.map(c=>c.preferredLink).filter(Boolean).map(baseLink).find(base=>group.every(c=>{
        const owners=byLink.get(base+"@"+c.channel);
        return !owners||owners.length===1&&owners[0]===matched.get(c.key)?.bp;
      }))||fresh(group[0]);
      for(const c of group)c.preferredLink=source+"@"+c.channel;
    }
    const extras=parts.filter(bp=>!taken.has(bp.id)&&(removals.has(bp.id)||!reserved.has(bp.id)&&
      (scope==="*"||inScope.has(location(bp).sheet))&&!(bp.link&&allLinks.has(bp.link))&&!allRefs.has(up(bp.ref))));
    const review={sources,targets,pending:pending.size};
    if(review.pending)issues.add("Ambiguous component identity. Review component matches before executing changes.");
    return {project,board,all,sheets,defs,issues,comps,matched,extras,parts,graphs,schNets,scope,inScope,review,matches,removals,inline:inlineByChannel,hier};
  }
  const context=(project,scope,board,opts)=>globalThis.WaffleComponentMatch.finish(contextSteps(project,scope,board,opts));
  // Return validated decisions for a fresh plan; re-planning also recomputes all dependent net,
  // package and placement rows. Decisions expire when either component's evidence changes.
  function decide(p,source,target,action){
    const decisions=[...(p.options.matchDecisions||[])],r=p.review;
    if(source!=null){
      const row=r.sources.find(x=>x.source===source);
      if(!row||target!==null&&!row.candidates.includes(target))throw Error("Choose a footprint from this component review.");
      if(target!=null&&r.sources.some(x=>x.source!==source&&x.choice===target))throw Error("That footprint is already paired.");
      const t=r.targets.find(x=>x.target===target);
      return [...decisions.filter(d=>d.source!==source),{source,target,stamp:row.stamp,...(t?{targetStamp:t.stamp}:{})}];
    }
    const t=r.targets.find(x=>x.target===target);
    if(!t||t.assigned||t.waiting||!["keep","remove"].includes(action)||t.locked&&action==="remove")throw Error("Choose an unpaired footprint to keep or remove.");
    return [...decisions.filter(d=>d.source!==undefined||d.target!==target),{target,action,stamp:t.stamp}];
  }

  // ------------------------------------------------------------------ placement
  // New footprints arrive in clusters, one per schematic sheet (and per channel of a repeated
  // sheet), beside the board outline (a grid when there is none). Inside a cluster the parts keep
  // the arrangement of their symbols: parts drawn near each other start near each other, scaled
  // to the footprint sizes and packed without overlaps.
  const GAP=1,snapMm=v=>Math.round(v*20)/20+0;
  function footprintBox(fp){
    const pts=A.symbolPoints(fp);
    if(Array.isArray(fp?.courtyard))pts.push(...fp.courtyard.filter(p=>Array.isArray(p)));
    if(Array.isArray(fp?.courtyard)&&fp.courtyard.length===4&&fp.courtyard.every(Number.isFinite))pts.push([fp.courtyard[0],fp.courtyard[1]],[fp.courtyard[2],fp.courtyard[3]]);
    return A.bounds(pts)||[-0.5,-0.5,0.5,0.5];
  }
  const clusterOf=e=>{
    const inline=e.comp.inlineChannel;
    if(inline)return {key:e.comp.sheet.id+"@"+inline.channel.id,name:inline.name,channel:inline.channel.id,channelGroup:inline.group.id};
    const inst=e.comp.gates.find(g=>g.sheet.id===e.comp.sheet.id)?.p?.mcInstance;return {key:e.comp.sheet.id+(inst?"@"+inst.id:""),
    name:e.comp.sheet.name+(inst?" "+String(inst.suffix||inst.name||inst.id).replace(/^_/,""):""),channel:inst?.id||null};
  };
  // Relative layout of one cluster: schematic positions scaled to the footprints, then each part
  // (largest first) takes the free spot nearest its scaled position. Returns sizes and offsets.
  function packCluster(entries){
    const items=entries.map(e=>{const g=e.comp.gates.find(x=>x.sheet.id===e.comp.sheet.id)||e.comp.gates[0],b=footprintBox(e.comp.fp||e.comp.fd.footprint);
      return {e,b,w:b[2]-b[0]+GAP,h:b[3]-b[1]+GAP,sx:+g.p.x||0,sy:+g.p.y||0};});
    const area=items.reduce((s,q)=>s+q.w*q.h,0),sb=A.bounds(items.map(q=>[q.sx,q.sy])),sw=Math.max(sb[2]-sb[0],1),sh=Math.max(sb[3]-sb[1],1);
    const k=Math.max(0.03,Math.min(1,Math.sqrt(area*2.2/(sw*sh))));
    for(const q of items){q.tx=(q.sx-sb[0])*k-q.w/2;q.ty=(q.sy-sb[1])*k-q.h/2;}
    const CELL=4,grid=new Map(),cells=(x0,y0,x1,y1,f)=>{for(let i=Math.floor(x0/CELL);i<=Math.floor(x1/CELL);i++)for(let j=Math.floor(y0/CELL);j<=Math.floor(y1/CELL);j++)f(i+","+j);};
    const free=(x,y,w,h)=>{let ok=true;cells(x,y,x+w,y+h,c=>{if(ok)for(const o of grid.get(c)||[])if(x<o[2]-1e-9&&o[0]<x+w-1e-9&&y<o[3]-1e-9&&o[1]<y+h-1e-9){ok=false;break;}});return ok;};
    const take=(x,y,w,h)=>{const r=[x,y,x+w,y+h];cells(x,y,x+w,y+h,c=>{if(!grid.has(c))grid.set(c,[]);grid.get(c).push(r);});};
    const order=[...items].sort((a,b)=>b.w*b.h-a.w*a.h||cmp(a.e.comp.ref,b.e.comp.ref));
    const STEP=0.5;
    for(const q of order){
      let best=null;
      for(let r=0;r<400&&!best;r++){
        for(let i=-r;i<=r;i++)for(const [dx,dy] of r?[[i,-r],[i,r],[-r,i],[r,i]]:[[0,0]]){
          const x=snapMm(q.tx+dx*STEP),y=snapMm(q.ty+dy*STEP);
          if(!free(x,y,q.w,q.h))continue;
          const d=Math.hypot(x-q.tx,y-q.ty);if(!best||d<best.d)best={x,y,d};
        }
      }
      if(!best)best={x:snapMm(q.tx),y:snapMm(q.ty)};
      q.x=best.x;q.y=best.y;take(q.x,q.y,q.w,q.h);
    }
    const x0=Math.min(...items.map(q=>q.x)),y0=Math.min(...items.map(q=>q.y));
    for(const q of items){q.x-=x0;q.y-=y0;}
    return {items,w:Math.max(...items.map(q=>q.x+q.w)),h:Math.max(...items.map(q=>q.y+q.h))};
  }
  function placeNew(cx,list){
    if(!list.length)return [];
    const {board,defs}=cx,area=A.docBounds(board,defs),outline=board.outline?.length>=3?A.bounds(board.outline):null;
    const order=cx.all.map(s=>s.id),groups=new Map();
    for(const e of list){const c=clusterOf(e);if(!groups.has(c.key))groups.set(c.key,{...c,sheet:e.comp.sheet.id,entries:[]});groups.get(c.key).entries.push(e);}
    const packs=[...groups.values()].sort((a,b)=>order.indexOf(a.sheet)-order.indexOf(b.sheet)||cmp(a.name,b.name)).map(g=>({g,pack:packCluster(g.entries)}));
    // Beside the outline: a row to the right of everything on the board, wrapping below it. No
    // outline: a grid of clusters about as wide as it is tall.
    const LABEL=4,SPACE=5,clusters=[];
    const total=packs.reduce((s,q)=>s+(q.pack.w+SPACE)*(q.pack.h+LABEL+SPACE),0);
    const wrap=outline?Math.max((outline[2]-outline[0])*2,120):Math.max(Math.sqrt(total)*1.2,...packs.map(q=>q.pack.w));
    const x0=snapMm(outline?area[2]+SPACE*2:area[0]),y0=snapMm(outline?outline[1]:area[1]);
    let x=0,y=0,rowH=0;
    for(const {g,pack} of packs){
      if(x>0&&x+pack.w>wrap){x=0;y+=rowH+SPACE;rowH=0;}
      const ox=snapMm(x0+x),oy=snapMm(y0+y+LABEL);
      for(const q of pack.items)q.e.change.at=[snapMm(ox+q.x-q.b[0]+GAP/2),snapMm(oy+q.y-q.b[1]+GAP/2)];
      clusters.push({key:g.key,sheet:g.sheet,sheetName:g.name,name:g.name,channel:g.channel,channelGroup:g.channelGroup||null,bounds:[ox,oy,snapMm(ox+pack.w),snapMm(oy+pack.h)],ids:pack.items.map(q=>q.e.change.id)});
      x+=pack.w+SPACE;rowH=Math.max(rowH,pack.h+LABEL);
    }
    return clusters;
  }

  // ------------------------------------------------------------------ Update PCB
  // Multichannel parts carry a channel link (base@instance); the schematic part stores the base.
  const baseLink=l=>globalThis.WaffleMultichannel?.baseLink?WaffleMultichannel.baseLink(l):l;
  function addLink(c,bp,base,add){
    const link=c.preferredLink,gateLinks={};
    for(const g of c.gates)gateLinks[g.p.id]=baseLink(g.p.link||"");
    if((bp.link||"")!==link||Object.values(gateLinks).some(v=>v!==baseLink(link)))
      add({...base,action:"link",id:changeId("link",bp.id),object:c.ref,before:bp.link||"",after:link,gateLinks});
  }
  function planPCB(cx,opts){
    // matchedInline: inline channel ID -> its footprints already on the board (they join the channel's room).
    const {board,defs,issues}=cx,changes=[],pinRows=[],fresh=[],matchedInline=new Map();
    const add=c=>{c.group=GROUP_OF[c.action];if(c.selected===undefined)c.selected=true;changes.push(c);return c;};
    function pads(c,bp,fp,addId,partId,fpId){
      comparePinPads({
        sd:c.sd,bp,fp,pinRef:c.ref,padRef:c.ref,pinTarget:c,issues,
        netOf:pinNum=>c.net(pinNum),
        onPad:(n,before,after)=>pinRows.push({c,partId,existing:!!bp,n,before,after,addId,fpId})
      });
    }
    for(const c of [...cx.comps.values()].filter(c=>!c.skip&&c.inScope).sort((a,b)=>cmp(a.ref,b.ref))){
      const m=cx.matched.get(c.key),base={sheet:c.sheet.id,sheetName:c.sheet.name,component:c.ref,sourceIds:c.gates.map(g=>g.p.id),document:board.name};
      if(!c.fd||!c.fp){
        issues.add(c.sheet.name+" / "+c.ref+(wanted(c.sd,c)?" needs footprint "+wanted(c.sd,c)+", which is not in the project library.":" has no footprint."));
        if(!m)continue;
      }
      if(!m){
        const partId=A.id(),overrideFp=c.fd.footprint&&up(c.fp.name)!==up(c.fd.footprint.name)?c.fp.name:null;
        const ch=add({...base,action:"addComponent",id:changeId("addComponent",c.key),object:c.ref,before:"",after:c.fp.name,
          def:c.fd.id,value:c.value,link:c.preferredLink,partId,at:[0,0],angle:0,...(overrideFp?{footprintName:overrideFp}:{}),
          ...(c.inlineChannel?{channel:c.inlineChannel.channel.id,channelGroup:c.inlineChannel.group.id}:{})});
        if(c.parameters&&Object.keys(c.parameters).length)ch.parameters={...c.parameters};
        fresh.push({change:ch,comp:c});
        pads(c,null,c.fp,ch.id,partId,null);
        continue;
      }
      const bp=m.bp,bd=defs.get(bp.def),t={...base,targetId:bp.id};
      addLink(c,bp,t,add);
      // An inline channel's footprint carries its channel and group (its room binds by them); one that left its group drops them.
      const want=c.inlineChannel;
      if(want)groupInto(matchedInline,want.channel.id,bp.id);
      if(want?bp.channel!==want.channel.id||bp.channelGroup!==want.group.id:bp.channelGroup&&!c.channel)
        add({...t,action:"channel",id:changeId("channel",bp.id),object:c.ref,before:bp.channel?cx.inline.get(bp.channel)?.channel.label||(bp.channelGroup?"(removed channel)":bp.channel):"",
          after:want?.channel.label||"",channel:want?.channel.id||"",channelGroup:want?.group.id||""});
      if(c.ref!==bp.ref)add({...t,action:"ref",id:changeId("ref",bp.id),object:bp.ref,before:bp.ref,after:c.ref});
      if(c.value!==(bp.value??""))add({...t,action:"value",id:changeId("value",bp.id),object:c.ref,before:bp.value??"",after:c.value});
      let fp=A.placedFootprint(defs,bp),fpId=null;
      if(c.fd&&c.fp&&fp&&up(c.fp.name)!==up(fp.name)){
        if(bp.locked)issues.add(board.name+" / "+bp.ref+" is locked; its footprint stays "+fp.name+".");
        else{
          const nextFpName=c.fd.footprint&&up(c.fp.name)!==up(c.fd.footprint.name)?c.fp.name:null;
          fpId=add({...t,action:"footprint",id:changeId("footprint",bp.id),object:c.ref,before:fp.name,after:c.fp.name,beforeDef:bp.def,def:c.fd.id,
            beforeFootprintName:bp.footprintName??null,footprintName:nextFpName}).id;
          fp=c.fp;
        }
      }
      const sp=c.parameters||{},bpp=bp.parameters||{};
      for(const k of Object.keys(sp).sort(cmp)){
        const before=own(bpp,k)?String(bpp[k]):null,after=String(sp[k]);
        if(before!==after)add({...t,action:"param",id:changeId("param",bp.id,k),object:c.ref+" "+k,key:k,before,after});
      }
      // A parameter no gate of the schematic part has leaves the board part too (after null).
      for(const k of Object.keys(bpp).sort(cmp))if(!c.gates.some(g=>own(g.p.parameters,k)))
        add({...t,action:"param",id:changeId("param",bp.id,k),object:c.ref+" "+k,key:k,before:String(bpp[k]),after:null});
      pads(c,bp,fp,null,bp.id,fpId);
    }
    // opts.layout false: the changes only (the status bar counts them); new parts get no positions or clusters.
    const clusters=opts.layout===false?[]:placeNew(cx,fresh);
    // Nets named on the board: which pads and how much copper carry each.
    const boardNets=new Map(),entry=n=>{let e=boardNets.get(n);if(!e)boardNets.set(n,e={pads:[],copper:0});return e;};
    forEachBoardNet(board.items,defs,(n,i,k)=>entry(n).pads.push(i.id+"/"+k),n=>{entry(n).copper++;});
    // Pads whose schematic pin was compared. Only nets whose every pad was compared may be
    // renamed or removed: anything else would change footprints the ECO never looked at.
    const compared=new Set(),byBefore=new Map(),pinCount=new Map();
    for(const r of pinRows){
      if(r.existing){compared.add(r.partId+"/"+r.n);if(r.before)groupInto(byBefore,r.before,r);}
      if(r.after)pinCount.set(r.after,(pinCount.get(r.after)||0)+1);
    }
    const allCompared=b=>{const ps=boardNets.get(b).pads;return (ps.length||cx.scope==="*")&&ps.every(k=>compared.has(k));};
    const schNets=cx.schNets,renames=new Map(),claimed=new Set(),kept=[];
    for(const b of [...boardNets.keys()].sort(cmp)){
      if(schNets.has(b))continue;
      if(!allCompared(b)){kept.push(b);continue;}
      const rows=byBefore.get(b)||[],targets=new Set(rows.filter(r=>r.after).map(r=>r.after));
      if(targets.size!==1)continue;
      const s=[...targets][0];
      if(boardNets.has(s)||claimed.has(s)||(byBefore.get(s)||[]).length)continue;
      claimed.add(s);
      // Only the pads the schematic moves to the new name follow it; disconnected pads keep their own row.
      renames.set(b,add({action:"renameNet",id:changeId("renameNet",b),object:b,document:board.name,before:b,after:s,copper:boardNets.get(b).copper,sameNet:b+"|"+s,
        pads:rows.filter(r=>r.after===s).map(r=>[r.partId,r.n])}));
    }
    for(const b of kept)issues.add("Net "+b+" is not in the schematics, but some of its pads were not compared. It is kept.");
    const addNets=new Map();
    for(const s of [...pinCount.keys()].sort(cmp))if(!boardNets.has(s)&&!claimed.has(s))
      addNets.set(s,add({action:"addNet",id:changeId("addNet",s),object:s,document:board.name,before:"",after:s,pins:pinCount.get(s)}).id);
    const removed=new Set();
    for(const b of [...boardNets.keys()].sort(cmp))if(!schNets.has(b)&&!renames.has(b)&&allCompared(b)){
      const e=boardNets.get(b);removed.add(b);
      add({action:"removeNet",id:changeId("removeNet",b),object:b,document:board.name,before:b,after:"",copper:e.copper,selected:!e.copper});
    }
    for(const r of pinRows){
      if(r.before===r.after)continue;
      const ch=add({action:"padNet",id:changeId("padNet",r.existing?r.partId:"new:"+r.c.key,r.n),object:r.c.ref+"-"+r.n,component:r.c.ref,targetId:r.partId,pin:r.n,
        sheet:r.c.sheet.id,sheetName:r.c.sheet.name,document:board.name,before:r.before,after:r.after});
      const requires=[r.addId,r.fpId,r.after&&addNets.get(r.after)].filter(Boolean);
      if(requires.length)ch.requires=requires;
      // The board calls the net of the sheet by another name, which no sheet has: each of its pads, and the rename, tell that one difference.
      if(r.before&&!schNets.has(r.before)&&(addNets.has(r.after)||claimed.has(r.after)))ch.sameNet=r.before+"|"+r.after;
      const ren=r.before&&renames.get(r.before);
      if(ren&&ren.after===r.after)ch.via=ren.id;
    }
    for(const bp of [...cx.extras].sort((a,b)=>cmp(a.ref,b.ref))){
      if(bp.locked){issues.add(board.name+" / "+bp.ref+" has no schematic component. It is locked and is kept.");continue;}
      add({action:"removeComponent",id:changeId("removeComponent",bp.id),object:bp.ref,targetId:bp.id,document:board.name,before:bp.ref,after:"",selected:cx.removals.has(bp.id)||!!opts.removeExtras});
    }
    directives(cx,add,new Set([...addNets.keys(),...[...renames.values()].map(c=>c.after)]));
    // A channel room outlives its channel until removed by hand or through the opt-in removeRoom ECO action.
    for(const r of [...(globalThis.WaffleMultichannel?.staleRooms?.(cx.project,board,cx.hier?.instances||null)||[])].sort((a,b)=>cmp(a.name,b.name))){
      issues.add("Room "+r.name+" belongs to a channel that is no longer in the schematic.");
      if(r.locked){issues.add(board.name+" / Room "+r.name+" is locked and is kept.");continue;}
      add({action:"removeRoom",id:changeId("removeRoom",r.id),object:r.name,roomId:r.id,channel:r.channel,
        ...(r.channelGroup?{channelGroup:r.channelGroup}:{}),document:board.name,before:r.name,after:"",selected:!!opts.removeRooms});
    }
    // A sheet's room from before the sheet became inline channels still lists footprints that now have their channel's room.
    const inlineParts=new Set([...matchedInline.values()].flat());
    for(const r of board.rooms||[])if(!r.channel&&r.members?.some(id=>inlineParts.has(id)))issues.add("Room "+r.name+" holds footprints of inline channels, which have their own rooms now. Delete it or remove them from it.");
    if(opts.rooms){
      const byId=new Map(fresh.map(f=>[f.change.id,f.change]));
      // An inline channel's room is found by its channel ID, so a channel that returns keeps its room.
      const roomed=new Set((board.rooms||[]).map(r=>r.channelGroup&&r.channel).filter(Boolean));
      // A room is made only when at least one of its footprints is added (requiresAny), or around an
      // inline channel whose footprints are all on the board already.
      for(const cl of clusters){
        if(roomed.has(cl.channel))continue;
        const have=cl.channelGroup&&matchedInline.get(cl.channel)||[];
        add({action:"room",id:changeId("room",cl.key||cl.sheet),object:cl.sheetName||"Sheet",sheet:cl.sheet,sheetName:cl.sheetName,document:board.name,
          before:"",after:cl.sheetName,bounds:have.length?null:cl.bounds,members:[...have,...cl.ids.map(id=>byId.get(id).partId)],
          ...(cl.channelGroup?{channel:cl.channel,channelGroup:cl.channelGroup}:{}),...(have.length?{}:{requiresAny:[...cl.ids]})});
        if(cl.channelGroup)roomed.add(cl.channel);
      }
      for(const [id,have] of matchedInline)if(!roomed.has(id)){
        const {doc,group,name}=cx.inline.get(id);
        add({action:"room",id:changeId("room",doc.id+"@"+id),object:name,sheet:doc.id,sheetName:doc.name,channel:id,channelGroup:group.id,
          document:board.name,before:"",after:name,bounds:null,members:have});
      }
    }
    return {changes,clusters};
  }
  // Property directives on net labels, ports, power ports, off-sheet connectors and wires act on the
  // board live through the signal model (signals.js directives()). Placed `kind: "directive"` items
  // (Net Class, Differential Pair, PCB Rule, Parameter Set) flow explicitly to the PCB through this ECO,
  // producing checkable netClass, diffPair and pcbRule changes that write into project.signals and
  // project.rules. Saved ECO reports with netClass / diffPair rows also still apply.
  const RULE_META_KEYS=new Set(["id","priority","boards","exceptBoards","origin","where","severity"]);
  const directiveRuleSummary=r=>globalThis.WaffleRules?.describe?.(r,"mm")||r.type;
  const directiveRulePayload=r=>Object.fromEntries(Object.keys(r).filter(k=>!RULE_META_KEYS.has(k)).sort().map(k=>[k,r[k]]));
  function buildDirectiveRule(spec,scopeObj,ctxInfo){
    const Q=globalThis.WaffleDesignQueryRecord,typeSpec=globalThis.WaffleRules.types[spec.type];
    const rule={id:A.id(),type:spec.type,name:String(spec.name||"").trim()||(typeSpec.title+" ("+ctxInfo.targetLabel+")"),
      comment:String(spec.comment||"").trim()||("From schematic directive on "+ctxInfo.sheetName),
      enabled:spec.enabled!==false,priority:1,scope:scopeObj,where:"layout",origin:ctxInfo.origin};
    if(typeSpec.two)rule.scope2=spec.scope2&&Q.valid(spec.scope2)?Q.copy(spec.scope2):Q.selector("all");
    for(const f of typeSpec.fields||[]){
      const v=own(spec,f.key)&&spec[f.key]!==undefined?spec[f.key]:f.def;
      if(v!==undefined&&!(v===null&&f.omitNull))rule[f.key]=A.clone(v);
    }
    return rule;
  }
  // adds: the nets that this update brings to the board.
  function directives(cx,add,adds){
    const S=globalThis.WaffleSignals;
    if(!S?.directives)return;
    const {records,issues}=S.directives(cx.project);
    for(const i of issues)cx.issues.add(i.text);
    for(const r of records)if(!r.placed&&adds.has(r.net))cx.issues.add(r.sheetName+": the directive on "+r.net+" applies once this update adds the net to "+cx.board.name+".");
    let M=null;try{M=S.model(cx.project,cx.board);}catch{M=null;}
    for(const i of M?.issues||[])if(i.kind==="pair"||i.kind==="polarity"||i.kind==="double")cx.issues.add(i.text);
    if(!add)return;
    // Placed `kind: "directive"` items in scope -> explicit ECO changes.
    const placed=records.filter(r=>r.placed&&cx.inScope.has(r.sheet));
    const curClasses=M?.netClasses?.()||{},curPairClasses=M?.diffPairClasses?.()||{};
    const curPairByName=new Map((M?.diffPairs?.()||[]).map(p=>[p.name.toLowerCase(),p]));
    const classNets=new Map(),pairGroups=new Map(),ruleItems=new Map();
    const putSet=(m,k,v)=>{let s=m.get(k);if(!s)m.set(k,s=new Set());s.add(v);};
    for(const r of placed){
      const pairName=r.diffPair||(r.directiveKind==="diffPair"||r.polarity?r.signal:null);
      for(const c of pairName?r.netTags:[...r.netTags,...r.tags])putSet(classNets,c,r.net);
      if(pairName){
        const k=pairName.toLowerCase();
        if(!pairGroups.has(k))pairGroups.set(k,{name:pairName,nets:new Map(),tags:new Set(),sheetName:r.sheetName});
        const g=pairGroups.get(k);
        if(!g.nets.has(r.net)||r.polarity)g.nets.set(r.net,r.polarity??g.nets.get(r.net)??null);
        for(const t of r.tags)g.tags.add(t);
      }
      if(Array.isArray(r.rules)&&r.rules.length){
        const ik=r.sheet+"\u0000"+r.item;
        if(!ruleItems.has(ik))ruleItems.set(ik,{sheet:r.sheet,sheetName:r.sheetName,item:r.item,rules:r.rules,nets:new Set(),classes:new Set(),pairs:new Set()});
        const g=ruleItems.get(ik);
        g.nets.add(r.net);
        for(const c of r.netTags)g.classes.add(c);
        if(pairName)g.pairs.add(pairName);
      }
    }
    const addedClassIds=new Map(),addedPairIds=new Map();
    for(const [cls,set] of [...classNets.entries()].sort((a,b)=>cmp(a[0],b[0]))){
      const existing=curClasses[cls]||[],existingSet=new Set(existing);
      const missing=[...set].filter(n=>!existingSet.has(n)).sort(cmp);
      if(!missing.length)continue;
      const after=[...new Set([...existing,...missing])].sort(cmp);
      const ch=add({action:"netClass",id:changeId("netClass",cls),object:cls,document:cx.board.name,before:existing,after,add:missing});
      addedClassIds.set(cls.toLowerCase(),ch.id);
    }
    for(const g of [...pairGroups.values()].sort((a,b)=>cmp(a.name,b.name))){
      const nets=[...g.nets.keys()];
      if(nets.length!==2){
        cx.issues.add("Differential pair "+g.name+" needs two nets; placed directives name "+(nets.sort(cmp).join(", ")||"none")+".");
        continue;
      }
      const {positive:pos,negative:neg,assumed}=S.orientPair(nets,g.nets,cmp);
      if(assumed)cx.issues.add("Polarity of "+g.name+" was assumed (+ = "+pos+"). Set polarity on its directive if that is wrong.");
      const want={name:g.name,positive:pos,negative:neg},cur=curPairByName.get(g.name.toLowerCase());
      const wantTags=[...g.tags].sort(cmp),missingTags=wantTags.filter(t=>!(curPairClasses[t]||[]).includes(g.name));
      if(cur&&cur.positive===want.positive&&cur.negative===want.negative&&!missingTags.length)continue;
      const ch=add({action:"diffPair",id:changeId("diffPair",g.name),object:g.name,document:cx.board.name,before:cur||"",after:want,...(wantTags.length?{pairClasses:wantTags}:{})});
      addedPairIds.set(g.name.toLowerCase(),ch.id);
    }
    // PCB Design Rules from placed directives
    const PR=globalThis.WaffleProjectRules,R=globalThis.WaffleRules,Q=globalThis.WaffleDesignQueryRecord;
    if(!PR||!R||!Q)return;
    const boardRules=(PR.book(cx.project).list||[]).filter(PR.layoutRule(cx.board));
    const existingDirRules=new Map(boardRules.filter(r=>r.origin?.kind==="directive"&&r.origin.key).map(r=>[r.origin.key,r]));
    const ruleNameCounts=new Map();
    for(const r of boardRules){const k=up(r.name);ruleNameCounts.set(k,(ruleNameCounts.get(k)||0)+1);}
    const desiredKeys=new Set(),plannedNames=new Set();
    for(const g of [...ruleItems.values()].sort((a,b)=>cmp(a.sheet,b.sheet)||cmp(a.item,b.item))){
      const nets=[...g.nets].sort(cmp),classes=[...g.classes].sort(cmp),pairs=[...g.pairs].sort(cmp);
      g.rules.forEach((spec,idx)=>{
        if(!spec||!R.types?.[spec.type]){cx.issues.add(g.sheetName+": directive rule type "+String(spec?.type||"(blank)")+" is not recognised.");return;}
        const sk=spec.scopeKind||"auto";
        let scopeObj=null,targetLabel="",req=null;
        if((sk==="diffPair"||(sk==="auto"&&(spec.type==="diffPairsRouting"||(pairs.length===1&&!classes.length))))&&pairs.length){
          scopeObj=Q.selector("diffpair",pairs[0]);targetLabel=pairs[0];req=addedPairIds.get(pairs[0].toLowerCase())||null;
        }else if((sk==="netClass"||(sk==="auto"&&classes.length))&&classes.length){
          scopeObj=Q.selector("netclass",classes[0]);targetLabel=classes[0];req=addedClassIds.get(classes[0].toLowerCase())||null;
        }else if(nets.length===1){
          scopeObj=Q.selector("net",nets[0]);targetLabel=nets[0];
        }else{
          const src="object where "+nets.map(n=>"net.name = "+JSON.stringify(n)).join(" or ");
          if(src.length>(Q.sourceLimit||2000)){
            cx.issues.add(g.sheetName+": directive rule on "+nets.length+" nets exceeds the query length limit; assign a net class on the directive or blanket instead.");
            return;
          }
          try{scopeObj=Q.create(src);}catch(e){
            cx.issues.add(g.sheetName+": directive rule scope could not be built ("+e.message+").");
            return;
          }
          targetLabel=nets[0]+" +"+(nets.length-1);
        }
        const key=g.sheet+":"+g.item+":"+idx;
        desiredKeys.add(key);
        const built=buildDirectiveRule(spec,scopeObj,{sheetName:g.sheetName,targetLabel,origin:{kind:"directive",doc:g.sheet,item:g.item,index:idx,key}});
        const cur=existingDirRules.get(key);
        built.name=uniqueRuleName(built.name,boardRules,cur?.id,plannedNames,ruleNameCounts,cur?.name);
        if(cur&&same(directiveRulePayload(cur),directiveRulePayload(built)))return;
        const rule=cur?{...built,id:cur.id,priority:cur.priority}:built;
        add({action:"pcbRule",op:cur?"update":"add",id:changeId("pcbRule",key),object:rule.name,sheet:g.sheet,sheetName:g.sheetName,document:cx.board.name,
          ...(cur?{ruleId:cur.id}:{}),before:cur?directiveRuleSummary(cur):"",after:directiveRuleSummary(rule),rule,...(req?{requires:[req]}:{})});
      });
    }
    // Remove orphaned PCB rules whose source schematic directive was deleted.
    for(const [key,cur] of [...existingDirRules.entries()].sort((a,b)=>cmp(a[0],b[0]))){
      if(desiredKeys.has(key))continue;
      // A rule from a sheet the board does not implement is the other board's ("*" also removes deleted sheets' rules).
      if(cur.origin?.doc&&!cx.inScope.has(cur.origin.doc)&&(cx.scope!=="*"||cx.all.some(s=>s.id===cur.origin.doc)))continue;
      add({action:"pcbRule",op:"remove",id:changeId("pcbRule","rm:"+key),object:cur.name,document:cx.board.name,
        ruleId:cur.id,before:directiveRuleSummary(cur),after:""});
    }
  }

  // ------------------------------------------------------------------ Update Schematic from PCB
  function channelRename(comps,cx){
    const first=comps[0],inst=first.gates[0].p.mcInstance,ref=cx.matched.get(first.key)?.bp.ref;
    if(!inst||!ref)return null;
    const candidates=new Set([first.gates[0].p.mcSource.ref]);
    if(ref.endsWith(inst.suffix))candidates.add(ref.slice(0,-inst.suffix.length));
    // Index and custom schemes can encode the ordinal before or after the number. Accept
    // only a single base that the project's own naming function reproduces in every instance.
    const m=/^([A-Za-z_]+)(\d+)([A-Za-z]*)$/.exec(ref);
    if(m)for(let k=0;k<m[2].length;k++)for(const gate of [m[3],""])candidates.add(m[1]+Number(m[2].slice(k))+gate);
    const valid=[...candidates].filter(name=>name&&comps.every(c=>c.gates[0].p.mcInstance.designator({ref:name})===cx.matched.get(c.key)?.bp.ref));
    return valid.length===1?valid[0]:null;
  }
  function planSCH(cx){
    const {board,defs,issues,project}=cx,changes=[];
    const add=c=>{c.group=GROUP_OF[c.action];if(c.selected===undefined)c.selected=true;changes.push(c);return c;};
    const finalRefs=new Map(),channels=new Map(),pinKeyMemo=new Map();let libByNameFp=null;
    const pinKey=d=>{let k=pinKeyMemo.get(d);if(k===undefined)pinKeyMemo.set(d,k=[...pinTable(d).keys()].flatMap(n=>padsFor(d,n)).sort(cmp).join());return k;};
    const reuseOf=(name,fpUp)=>{if(!libByNameFp){libByNameFp=new Map();for(const d of project.library)if(d.symbol){const k=d.name+"\0"+up(d.footprint?.name);if(!libByNameFp.has(k))libByNameFp.set(k,d);}}return libByNameFp.get(name+"\0"+fpUp)||null;};
    const logical=c=>JSON.stringify(c.gates.map(g=>g.p.id).sort());
    for(const c of cx.comps.values())if(c.channel&&!c.inlineChannel)groupInto(channels,logical(c),c);
    for(const c of [...cx.comps.values()].filter(c=>!c.skip&&c.inScope).sort((a,b)=>cmp(a.ref,b.ref))){
      const m=cx.matched.get(c.key);
      if(!m){issues.add(c.sheet.name+" / "+c.ref+" has no footprint on "+board.name+". Use Update PCB to add it.");continue;}
      const bp=m.bp,bd=defs.get(bp.def),t={sheet:c.sheet.id,sheetName:c.sheet.name,component:c.ref,sourceIds:c.gates.map(g=>g.p.id),targetId:bp.id,document:c.sheet.name};
      addLink(c,bp,t,add);
      const group=c.channel&&!c.inlineChannel?channels.get(logical(c)):null;
      if(group&&group[0]!==c)continue;
      const consistent=(read,field)=>{
        if(!group||group.every(x=>{const m=cx.matched.get(x.key);return m&&read(m.bp)===read(bp);}))return true;
        issues.add("The channel footprints of "+c.gates[0].p.mcSource.ref+" disagree on "+field+". Their shared schematic component is kept.");return false;
      };
      if(group?group.some(x=>cx.matched.get(x.key)?.bp.ref!==x.ref):bp.ref!==c.ref){
        const before=group?c.gates[0].p.mcSource.ref:c.ref,after=group?channelRename(group,cx):bp.ref;
        if(after){
          add({...t,action:"ref",id:changeId("ref",c.key),object:before,before,after});
          for(const x of group||[c])finalRefs.set(x.key,up(cx.matched.get(x.key).bp.ref));
        }else if(group&&globalThis.WaffleMultichannel?.setOverride){
          for(const x of group){
            const xm=cx.matched.get(x.key);
            if(!xm||xm.bp.ref===x.ref)continue;
            const inst=x.gates[0].p.mcInstance,src=x.gates[0].p.mcSource;
            const partKey=globalThis.WaffleMultichannel.overrideKey(src);
            add({...t,component:x.ref,targetId:xm.bp.id,action:"channelOverride",id:changeId("channelOverride",x.key),
              object:x.ref,before:x.ref,after:xm.bp.ref,instanceId:inst.id,partKey});
            finalRefs.set(x.key,up(xm.bp.ref));
          }
        }else issues.add("The board designators of "+before+" do not share one designator under the project's channel naming scheme.");
      }
      if(consistent(p=>p.value??"","comment")&&(bp.value??"")!==c.value)add({...t,action:"value",id:changeId("value",c.key),object:c.ref,before:c.value,after:bp.value??""});
      const bfp=A.placedFootprint(defs,bp),wantSchFp=wanted(c.sd,c);
      if(consistent(p=>up(A.placedFootprint(defs,p)?.name),"footprint")&&bfp&&up(bfp.name)!==up(wantSchFp)){
        const ownAlt=c.sd&&A.footprintsOf(c.sd).find(f=>up(f.name)===up(bfp.name));
        if(ownAlt){
          const nextFpName=c.sd.footprint&&up(ownAlt.name)!==up(c.sd.footprint.name)?ownAlt.name:null;
          add({...t,action:"footprint",id:changeId("footprint",c.key),object:c.ref,before:wantSchFp||"(none)",after:ownAlt.name,beforeDef:c.def,
            def:c.def,beforeFootprintName:c.footprintName||null,footprintName:nextFpName});
        }else{
          const pins=pinKey(c.sd),compatible=bd.symbol&&!bd.mirrorOf&&pinKey(bd)===pins&&JSON.stringify(c.sd?.pinMap||null)===JSON.stringify(bd.pinMap||null);
          const name=(c.sd?.name||"Component")+" ("+bfp.name+")",reuse=reuseOf(name,up(bfp.name));
          add({...t,action:"footprint",id:changeId("footprint",c.key),object:c.ref,before:wantSchFp||"(none)",after:bfp.name,beforeDef:c.def,
            def:compatible?bd.id:reuse?reuse.id:A.id(),beforeFootprintName:c.footprintName||null,
            footprintName:compatible&&bd.footprint&&up(bfp.name)!==up(bd.footprint.name)?bfp.name:null,
            ...(compatible||reuse?{}:{cloneOf:c.def,boardDef:bd.mirrorOf||bd.id,boardFootprint:bfp.name,name})});
        }
      }
      const bpp=bp.parameters||{},sp=c.parameters||{};
      const keys=group?new Set(group.flatMap(x=>Object.keys(cx.matched.get(x.key)?.bp.parameters||{}))):Object.keys(bpp);
      for(const k of [...keys].sort(cmp)){
        if(!consistent(p=>p.parameters?.[k],k))continue;
        const before=own(sp,k)?String(sp[k]):null,after=String(bpp[k]);
        if(before!==after)add({...t,action:"param",id:changeId("param",c.key,k),object:c.ref+" "+k,key:k,before,after});
      }
    }
    for(const f of SCH_PLANNERS)try{f(cx,add,{changeId,cmp});}catch(e){issues.add(e.message);}
    for(const bp of cx.extras)issues.add(board.name+" / "+bp.ref+" has no schematic component.");
    const used=new Map();
    for(const c of cx.comps.values()){const r=finalRefs.get(c.key)||c.key;if(used.has(r))issues.add("Updating the schematic would duplicate designator "+r+".");used.set(r,c);}
    return {changes,clusters:[]};
  }

  // ------------------------------------------------------------------ sync state (board.sync)
  // board.sync.base: {<board part id>: [designator, comment, footprint]} as both sides last agreed
  // (written by execute). A difference is then traced to the side that changed: "schematic",
  // "board", or both (a conflict, never resolved silently). board.sync.ignore: "Never sync this"
  // rules [{action, object, pin?, key?, label}], listed and removable in Sync settings.
  const BASE_FIELDS=["ref","value","footprint"];
  const baseOf=b=>{const v=b?.sync?.base;return v&&typeof v==="object"&&!Array.isArray(v)?v:null;};
  const ignoresOf=b=>Array.isArray(b?.sync?.ignore)?b.sync.ignore.filter(r=>r&&typeof r.action==="string"):[];
  const ruleKey=r=>[r.action,up(r.object),r.pin??"",r.key??""].join("\u0000");
  const ruleOf=c=>({action:c.action,object:String(c.component??c.object??""),...(c.pin!=null?{pin:String(c.pin)}:{}),...(c.key!=null?{key:String(c.key)}:{})});
  // Writes keys of the board's sync record (null, an empty list or an empty map removes a key; the record
  // goes with its last key). The record is replaced, never changed in place: undo puts the old one back as it was.
  function putSync(board,patch){
    const old=board.sync&&typeof board.sync==="object"&&!Array.isArray(board.sync)?board.sync:{},next={...old,...patch};
    for(const k of Object.keys(next))if(next[k]==null||Array.isArray(next[k])&&!next[k].length||typeof next[k]==="object"&&!Array.isArray(next[k])&&!Object.keys(next[k]).length)delete next[k];
    if(Object.keys(next).length)board.sync=next;else delete board.sync;
  }
  function neverSync(board,c){
    const rule={...ruleOf(c),label:describe(c)},list=ignoresOf(board);
    if(list.some(r=>ruleKey(r)===ruleKey(rule)))return false;
    putSync(board,{ignore:[...list,rule]});return true;
  }
  // board.sync.scope: the sheets the board implements (Waffle.boardScope reads it). Execute stores the
  // scope it compared: a sheet stores [sheet], All schematics removes it.
  const scopeStored=(board,scope)=>JSON.stringify(board?.sync?.scope??null)===JSON.stringify(scope==="*"?null:scope);
  // Stores an executed plan's scope on its board; true when that changed the stored scope.
  function storeScope(board,scope){
    if(scopeStored(board,scope))return false;
    putSync(board,{scope:scope==="*"?null:scope});return true;
  }
  // What Never sync, Sync again and Forget sync history write, as the undo journal's hint: the board's sync record.
  const syncHint=board=>[{doc:board,items:[],fields:["sync"]}];
  // Executing a change order rewrites parts, copper nets, rooms and sync records across the board and the
  // sheets, the library and the project's signals, rules and variants: every document is declared whole, with
  // the library definitions the run added or regenerated (r.library; the library as a whole without a result).
  const executeHint=(project,r)=>[...project.documents.map(doc=>({doc,items:doc.items,fields:true})),{library:r?.library??true},{fields:true}];
  function syncAgain(board,rule){const k=ruleKey(rule);putSync(board,{ignore:ignoresOf(board).filter(r=>ruleKey(r)!==k)});}
  function forgetBase(board){if(board.sync)putSync(board,{base:null,locations:null});}
  // The side each component difference came from, against the last agreed state.
  function reconcile(cx,changes,direction){
    const base=baseOf(cx.board);if(!base)return;
    const mine=changes.filter(c=>BASE_FIELDS.includes(c.action)&&c.targetId&&Array.isArray(base[c.targetId]));
    if(!mine.length)return;
    let otherByKey=null;
    const alt=c=>{if(!otherByKey){let o=[];try{o=(direction==="sch"?planPCB:planSCH)({...cx,issues:new Set()},{}).changes;}catch{o=[];}otherByKey=new Map();for(const x of o){const k=x.action+"\0"+x.targetId;if(!otherByKey.has(k))otherByKey.set(k,x);}}return otherByKey.get(c.action+"\0"+c.targetId)||null;};
    const same=(f,a,b)=>f==="value"?String(a??"")===String(b??""):up(a)===up(b);
    for(const c of mine){
      const f=c.action,was=base[c.targetId][BASE_FIELDS.indexOf(f)];if(was==null)continue;
      const sch=direction==="pcb"?c.after:c.before,brd=direction==="pcb"?c.before:c.after;
      const sChanged=!same(f,sch,was),bChanged=!same(f,brd,was);
      if(sChanged&&bChanged){c.origin="both";c.conflict={schematic:sch,board:brd,base:was};c.use=null;c.selected=false;const a=alt(c);if(a)c.alt=a;}
      else if(bChanged){c.origin="board";if(direction==="pcb"){const a=alt(c);if(a){c.alt=a;c.use="reverse";}}}
      else if(sChanged){c.origin="schematic";if(direction==="sch"){const a=alt(c);if(a){c.alt=a;c.use="reverse";}}}
    }
  }
  // After an execute: the fields both sides now agree on become the new base.
  function rebase(project,boardId){
    let cx;try{cx=context(project,"*",boardId);}catch{return;}
    const base={...(baseOf(cx.board)||{})},locations={...(cx.board.sync?.locations||{})},live=new Set(cx.parts.map(p=>p.id));
    for(const k of Object.keys(base))if(!live.has(k)||!Array.isArray(base[k]))delete base[k];
    for(const k of Object.keys(locations))if(!live.has(k))delete locations[k];
    for(const c of cx.comps.values()){
      const m=cx.matched.get(c.key);if(!m)continue;
      if(c.links.includes(m.bp.link)||m.how==="id"||m.how==="source")locations[m.bp.id]=c.location;
      const bp=m.bp,bd=cx.defs.get(bp.def),s=[c.ref,c.value,c.fp?.name||wanted(c.sd,c)],d=[bp.ref,bp.value??"",A.placedFootprint(cx.defs,bp)?.name||""];
      const next=(base[bp.id]||[null,null,null]).slice(0,3);
      for(let i=0;i<3;i++)if(i===1?s[i]===d[i]:up(s[i])===up(d[i]))next[i]=d[i];
      if(next.some(v=>v!=null))base[bp.id]=next;
    }
    putSync(cx.board,{base,locations});
  }
  function *planSteps(project,opts={}){
    const direction=opts.direction==="sch"?"sch":"pcb";
    const cx=yield* contextSteps(project,opts.scope,opts.board,opts);
    const r=direction==="sch"?planSCH(cx):planPCB(cx,opts);
    if(opts.reconcile!==false)reconcile(cx,r.changes,direction);
    const ig=new Set(ignoresOf(cx.board).map(ruleKey));
    if(ig.size)for(const c of r.changes)if(ig.has(ruleKey(ruleOf(c)))){c.ignored=true;c.selected=false;}
    const g=c=>GROUPS.indexOf(c.group),rank=c=>RUN_ORDER.indexOf(c.action);
    r.changes.sort((a,b)=>g(a)-g(b)||cmp(a.component??a.object,b.component??b.object)||rank(a)-rank(b)||cmp(a.pin??a.key??"",b.pin??b.key??"")||(a.id<b.id?-1:a.id>b.id?1:0));
    if(opts.select)for(const c of r.changes)c.selected=opts.select.has?opts.select.has(c.id):!!opts.select[c.id];
    return {format:"atrium-eco",version:2,direction,scope:cx.scope,board:cx.board.id,boardName:cx.board.name,
      options:{removeExtras:!!opts.removeExtras,removeRooms:!!opts.removeRooms,rooms:!!opts.rooms,matchDecisions:opts.matchDecisions||[]},
      matches:cx.matches,review:cx.review,changes:r.changes,clusters:r.clusters,issues:[...cx.issues].sort(cmp)};
  }

  const plan=(project,opts)=>globalThis.WaffleComponentMatch.finish(planSteps(project,{...opts,background:false}));
  const planAsync=(project,opts,active)=>globalThis.WaffleComponentMatch.inSlices(planSteps(project,{...opts,background:true}),active);
  function comparisonSummary(plan){
    const reviews=plan.review?.pending||0,nets=new Set();
    let count=reviews,forward=0,reverse=0,conflicts=0,ignored=0;
    for(const c of plan.changes){
      if(c.ignored)ignored++;
      if(!(c.selected||c.conflict))continue;
      if(c.sameNet&&!c.conflict){if(nets.has(c.sameNet))continue;nets.add(c.sameNet);} // one difference, whatever pads it has
      count++;
      if(c.conflict)conflicts++;
      if(c.use==="reverse")reverse++;
      else if(!c.conflict)forward++;
    }
    return {count,reviews,forward,reverse,conflicts,ignored,
      extras:plan.issues.filter(i=>/has no schematic component/.test(i)).length,
      positionEvidence:reviews>0||plan.matches?.some(m=>m.confidence<1)||plan.changes.some(c=>c.action==="addComponent")};
  }

  // ------------------------------------------------------------------ execution
  const same=(a,b)=>JSON.stringify(a??null)===JSON.stringify(b??null);
  function expect(ok,message){if(!ok)throw Error(message||"Changed since the comparison. Compare again.");}
  // Lookups are indexed once per run, so executing is linear in the design size.
  function makeEnv(project,board){
    const sch=new Map(),parts=new Map();
    for(const d of project.documents)if(d.kind==="schematic")for(const i of d.items)if(i.kind==="part")sch.set(i.id,i);
    for(const i of board.items)if(i.kind==="part")parts.set(i.id,i);
    return {project,board,sch,parts,lib:new Map(project.library.map(d=>[d.id,d])),removed:new Set(),index:null,library:[],
      fpPads:new Map(),ownPinNets:new WeakSet(),ownParams:new WeakSet(),signalsWork:null,signalsBase:null,noStoreSignals:null,
      classSet:null,classDirty:false,classBatch:[],ruleSet:null,ruleDirty:false,ruleBatch:[]};
  }
  const boardPart=(env,id)=>(!env.removed.has(id)&&env.parts.get(id))||fail("The footprint is no longer on the board.");
  const schParts=(env,ids)=>{const out=(ids||[]).map(id=>env.sch.get(id));expect(out.length&&out.every(Boolean),"A schematic part of this component was removed.");return [...new Set(out)];};
  const libDef=(env,id)=>env.lib.get(id)||env.project.library.find(d=>d.id===id),envDefs=env=>env.defs||={get:id=>libDef(env,id)};
  function commitBatch(env,flag,batch,status,commit){
    try{commit();return;}catch(err){if(!batch.length)throw err;}
    for(const b of batch){try{env[flag]=true;const m=b.h(env,b.rc)||"";status?.set(b.id,{state:"done",message:b.msg(m)});}catch(e){if(!status)throw e;status.set(b.id,{state:"failed",message:e.message});}finally{env[flag]=false;}}
  }
  function flushClasses(env,status){
    if(!env.classDirty)return;
    const S=env.classSignals,set=env.classSet,batch=env.classBatch;
    env.classDirty=false;env.classSet=env.classSignals=env.signalsWork=env.signalsBase=env.noStoreSignals=null;env.classBatch=[];
    commitBatch(env,"classDirect",batch,status,()=>S.applyClasses(env.project,env.board,set));
  }
  function flushRules(env,status){
    if(!env.ruleDirty)return;
    const PR=env.rulePR,set=env.ruleSet,meta=env.ruleMeta,added=env.ruleAddedTypes,batch=env.ruleBatch;
    env.ruleDirty=false;env.rulePR=env.ruleSet=env.ruleIdx=env.ruleNames=env.ruleMeta=env.ruleAddedTypes=null;env.ruleBatch=[];
    set.list=set.list.filter(Boolean);
    for(const type of added)set.list.filter(r=>r.type===type).sort((a,b)=>a.priority-b.priority).forEach((r,i)=>r.priority=i+1);
    commitBatch(env,"ruleDirect",batch,status,()=>PR.store(env.project,env.board,set,meta,{alone:true}));
  }
  function flush(env,status){flushClasses(env,status);flushRules(env,status);if(env.removed.size){env.board.items=env.board.items.filter(i=>!env.removed.has(i.id));env.removed.clear();}}
  function padsByNum(env,fp){if(!fp)return null;let m=env.fpPads.get(fp);if(!m){m=new Map();for(const p of fp.pads||[]){const k=String(p.number);if(!m.has(k))m.set(k,p);}env.fpPads.set(fp,m);}return m;}
  function setPinNet(env,part,pin,net){if(!env.ownPinNets.has(part)){part.pinNets={...part.pinNets};env.ownPinNets.add(part);}part.pinNets[pin]=net;}
  const padNetOf=(env,part,pin)=>own(part.pinNets,pin)?part.pinNets[pin]:(padsByNum(env,A.placedFootprint(envDefs(env),part))?.get(pin)?.net||"");
  // net -> [{item}] for copper and [{item,pin}] for pads, built once; entries are re-checked on use.
  function netIndex(env){
    if(env.index)return env.index;
    flush(env);
    const idx=new Map(),put=(n,e)=>{let l=idx.get(n);if(!l)idx.set(n,l=[]);l.push(e);};
    forEachBoardNet(env.board.items,envDefs(env),(n,i,k)=>put(n,{item:i,pin:k}),(n,i)=>put(n,{item:i}));
    return env.index=idx;
  }
  function moveNet(env,from,to,pads){
    const idx=netIndex(env),moved=[];
    for(const e of idx.get(from)||[]){
      if(e.pin==null){if(e.item.net===from){e.item.net=to;moved.push(e);}continue;}
      if(pads&&!pads.has(e.item.id+"/"+e.pin))continue;
      if(padNetOf(env,e.item,e.pin)===from){setPinNet(env,e.item,e.pin,to);moved.push(e);}
    }
    if(to){const l=idx.get(to);if(l)l.push(...moved);else idx.set(to,moved);}
    return moved.length;
  }
  // Stored signals, net tags and paths that name a renamed net follow it (signals.js): net classes and pairs
  // are the signal model's, so they follow too.
  function renameInRules(env,from,to){
    const S=globalThis.WaffleSignals,store=env.project?.signals;
    if(S&&store&&typeof store==="object"){
      const next=(store===env.signalsWork||store===env.signalsBase)&&env.signalsWork||(env.signalsBase=store,env.signalsWork=JSON.parse(JSON.stringify(store)));
      if(S.renameNet(next,from,to)){env.project.signals=next;env.classSet=env.classSignals=null;}
      return;
    }
    if(!S||!env.board)return;
    let ns=env.noStoreSignals;
    if(!ns){const M=S.model(env.project,env.board),nc=M.netClasses(),dp=M.diffPairs(),members=new Set();for(const l of Object.values(nc))for(const n of l)members.add(n);for(const p of dp){members.add(p.positive);members.add(p.negative);}ns=env.noStoreSignals={nc,dp,members};}
    if(!ns.members.has(from))return;
    const swap=n=>n===from?to:n;
    S.applyClasses(env.project,env.board,{netClasses:Object.fromEntries(Object.entries(ns.nc).map(([k,m])=>[k,[...new Set(m.map(swap))]])),diffPairs:ns.dp.map(p=>({...p,positive:swap(p.positive),negative:swap(p.negative)}))});
    env.noStoreSignals=env.signalsWork=env.signalsBase=env.classSet=env.classSignals=null;
  }
  function uniqueRuleName(baseName,existingRules,excludeId,extraTaken,counts,excludeName){
    const exKey=counts&&excludeId!=null&&excludeName!=null?up(excludeName):null;
    const taken=counts?null:new Set([...existingRules.filter(r=>r.id!==excludeId).map(r=>up(r.name)),...(extraTaken||[])]);
    const busy=k=>counts?Boolean(extraTaken?.has(k)||(counts.get(k)||0)>(k===exKey?1:0)):taken.has(k);
    let name=baseName,n=2;
    while(busy(up(name)))name=baseName+" "+(n++);
    extraTaken?.add(up(name));return name;
  }
  function classTarget(env){
    const S=globalThis.WaffleSignals||fail("Signals are not available in this build.");
    if(env.classDirect){const M=S.model(env.project,env.board),set={netClasses:M.netClasses(),diffPairs:M.diffPairs(),diffPairClasses:M.diffPairClasses()};return {set,save(){S.applyClasses(env.project,env.board,set);}};}
    if(!env.classSet){const M=S.model(env.project,env.board);env.classSignals=S;env.classSet={netClasses:M.netClasses(),diffPairs:M.diffPairs(),diffPairClasses:M.diffPairClasses()};}
    return {set:env.classSet,save(){env.classDirty=true;}};
  }
  // Write a component link on a schematic part. A part that had none keeps its assembly-variant
  // settings: variants key parts by link, else by ID (variants.js), so the entry is re-keyed.
  function setSchLink(env,g,link){
    const b=baseLink(link);
    if(!b||(g.link||"")===b)return;
    if(!g.link&&Array.isArray(env.project.variants))for(const v of env.project.variants)
      if(v?.parts&&own(v.parts,g.id)&&!own(v.parts,b)){const parts={...v.parts,[b]:v.parts[g.id]};delete parts[g.id];v.parts=parts;}
    g.link=b;
  }
  const PCB={
    link(env,c){
      const bp=boardPart(env,c.targetId),gates=schParts(env,c.sourceIds);
      expect((bp.link||"")===c.before&&gates.every(g=>(g.link||"")===(c.gateLinks?.[g.id]??(g.link||""))||g.link===baseLink(c.after)));
      bp.link=c.after;for(const g of gates)setSchLink(env,g,c.after);
    },
    ref(env,c){const bp=boardPart(env,c.targetId);expect(bp.ref===c.before);bp.ref=c.after;},
    value(env,c){const bp=boardPart(env,c.targetId);expect((bp.value??"")===c.before);bp.value=c.after;},
    footprint(env,c){
      const bp=boardPart(env,c.targetId);let d=libDef(env,c.def);
      expect(bp.def===c.beforeDef);
      if(c.beforeFootprintName!==undefined)expect((bp.footprintName??null)===c.beforeFootprintName);
      expect(!bp.locked,"The footprint is locked.");
      const targetFp=A.placedFootprint(envDefs(env),{def:c.def,footprintName:c.footprintName});
      expect(targetFp,"Footprint "+c.after+" is not in the library.");
      let note="";
      const B=globalThis.WaffleBoardEdit,was={def:libDef(env,bp.def),footprintName:bp.footprintName};
      // A bottom-side part takes the mirrored definition of the new footprint (board-edit.js).
      if(B){d=B.redefine(env.board,env.project,bp,d,env.library,env.lies??=A.pcbMirror.lying(env.project));env.lib.set(d.id,d);}
      else bp.def=d.id;
      if(bp.layer==="Bottom")note=B?"Mirrored for the bottom side":"Placed with the top-side footprint; flip it twice to mirror it.";
      if(c.footprintName)bp.footprintName=c.footprintName;else delete bp.footprintName;
      if(B?.leaveBody(bp,was,d))note=[note,B.lostBodies([bp.ref])].filter(Boolean).join(". ");
      const resolved=A.placedFootprint(envDefs(env),bp);
      const keep=new Set((resolved?.pads||[]).map(p=>String(p.number)));
      if(bp.pinNets){bp.pinNets=Object.fromEntries(Object.entries(bp.pinNets).filter(([k])=>keep.has(k)));env.ownPinNets.add(bp);}
      return note;
    },
    param(env,c){
      const bp=boardPart(env,c.targetId);
      expect((own(bp.parameters,c.key)?String(bp.parameters[c.key]):null)===c.before);
      if(!env.ownParams.has(bp)){bp.parameters={...(bp.parameters||{})};env.ownParams.add(bp);}
      bp.parameters[c.key]=c.after;
      if(c.after==null){delete bp.parameters[c.key];if(!Object.keys(bp.parameters).length){delete bp.parameters;env.ownParams.delete(bp);}}
    },
    channel(env,c){
      const bp=boardPart(env,c.targetId);
      if(c.channel)bp.channel=c.channel;else delete bp.channel;
      if(c.channelGroup)bp.channelGroup=c.channelGroup;else delete bp.channelGroup;
      return c.after||"";
    },
    addComponent(env,c){
      expect(!env.parts.has(c.partId),"This component was already added.");
      const d=libDef(env,c.def);const fp=A.placedFootprint(envDefs(env),{def:c.def,footprintName:c.footprintName});expect(fp,"Footprint "+c.after+" is not in the library.");
      const gates=schParts(env,c.sourceIds),item=/** @type {Record<string, any>} */ ({id:c.partId,kind:"part",def:c.def,ref:c.object,value:c.value??"",link:c.link,x:c.at[0],y:c.at[1],angle:c.angle||0,pinNets:A.newPinNets(fp),...(c.footprintName?{footprintName:c.footprintName}:{})});
      if(c.channel)item.channel=c.channel;
      if(c.channelGroup)item.channelGroup=c.channelGroup;
      if(c.parameters){item.parameters={...c.parameters};env.ownParams.add(item);}
      env.board.items.push(item);env.parts.set(item.id,item);env.ownPinNets.add(item);
      for(const g of gates)setSchLink(env,g,c.link);
      return "Placed at "+A.units.value(c.at[0],env.project?.units,2)+", "+A.units.format(c.at[1],env.project?.units,2);
    },
    removeComponent(env,c){
      const bp=boardPart(env,c.targetId);expect(bp.ref===c.before);expect(!bp.locked,"The footprint is locked.");
      env.removed.add(bp.id);env.parts.delete(bp.id);env.index=null;
    },
    renameNet(env,c){
      const pads=Array.isArray(c.pads)?new Set(c.pads.map(([id,pin])=>id+"/"+pin)):null;
      const n=moveNet(env,c.before,c.after,pads);
      expect(n>0,"Net "+c.before+" is no longer on the board.");
      renameInRules(env,c.before,c.after);const {[c.before]:color,...colors}=env.board.netColors||{};if(color)env.board.netColors={[c.after]:color,...colors};
      return n+" object"+(n===1?"":"s")+" renamed";
    },
    padNet(env,c){
      const bp=boardPart(env,c.targetId),pad=padsByNum(env,A.placedFootprint(envDefs(env),bp))?.get(c.pin);
      expect(pad,"Pad "+c.pin+" is not on the footprint.");
      expect((own(bp.pinNets,c.pin)?bp.pinNets[c.pin]:(pad.net||""))===c.before);
      setPinNet(env,bp,c.pin,c.after);
      if(env.index&&c.after){const l=env.index.get(c.after);const e={item:bp,pin:c.pin};if(l)l.push(e);else env.index.set(c.after,[e]);}
    },
    removeNet(env,c){const n=moveNet(env,c.before,"",null);return n?n+" object"+(n===1?"":"s")+" cleared":"";},
    addNet(){return "";},
    netClass(env,c){
      const t=classTarget(env),cur=t.set.netClasses?.[c.object]||[],drop=new Set(c.remove||[]);
      const next=[...new Set([...cur.filter(n=>!drop.has(n)),...(c.add||c.after)])].sort(cmp);
      t.set.netClasses={...(t.set.netClasses||{}),[c.object]:next};t.save();
    },
    diffPair(env,c){
      const t=classTarget(env),list=t.set.diffPairs||[];
      t.set.diffPairs=[...list.filter(p=>p.name.toLowerCase()!==c.object.toLowerCase()),{...c.after}];
      if(Array.isArray(c.pairClasses)&&c.pairClasses.length){
        const pc=t.set.diffPairClasses={...(t.set.diffPairClasses||{})};
        for(const cls of c.pairClasses)pc[cls]=[...new Set([...(pc[cls]||[]),c.object])].sort(cmp);
      }
      t.save();
    },
    pcbRule(env,c){
      const PR=globalThis.WaffleProjectRules||fail("Project rules are not available in this build.");
      if(!globalThis.WaffleRules)fail("Design rules are not available in this build.");
      if(!env.ruleSet){
        const set=env.ruleSet=A.clone(PR.forBoard(env.project,env.board));env.rulePR=PR;env.ruleIdx=new Map();env.ruleNames=new Map();env.ruleMeta=new Map();env.ruleAddedTypes=new Set();env.ruleAddSeq=0;
        for(let i=0;i<set.list.length;i++){const r=set.list[i],k=up(r.name);env.ruleIdx.set(r.id,i);env.ruleNames.set(k,(env.ruleNames.get(k)||0)+1);}
      }
      const set=env.ruleSet,idx=env.ruleIdx.get(c.ruleId),bump=(n,d)=>{const k=up(n),v=(env.ruleNames.get(k)||0)+d;if(v>0)env.ruleNames.set(k,v);else env.ruleNames.delete(k);};
      if(c.op==="remove"){if(idx===undefined)return "Rule removed";bump(set.list[idx].name,-1);set.list[idx]=null;env.ruleIdx.delete(c.ruleId);env.ruleMeta.delete(c.ruleId);}
      else{
        const rule=PR.strip(c.rule);
        if(c.op==="update"){expect(idx!==undefined,"The directive rule is no longer in the project rules.");const prev=set.list[idx];rule.name=uniqueRuleName(rule.name,set.list,c.ruleId,null,env.ruleNames,prev.name);bump(prev.name,-1);bump(rule.name,1);set.list[idx]={...rule,priority:prev.priority};}
        else{rule.name=uniqueRuleName(rule.name,set.list,c.ruleId,null,env.ruleNames);if(!rule.id||env.ruleIdx.has(rule.id))rule.id=A.id();rule.priority=-(++env.ruleAddSeq);env.ruleIdx.set(rule.id,set.list.length);set.list.push(rule);bump(rule.name,1);env.ruleAddedTypes.add(rule.type);}
        env.ruleMeta.set(rule.id,{origin:c.rule.origin,where:c.rule.where});
      }
      env.ruleDirty=true;if(env.ruleDirect)flushRules(env);
      return {remove:"Rule removed",update:"Rule updated"}[c.op]||"Rule added";
    },
    room(env,c){
      const members=c.members.filter(id=>env.parts.has(id));
      expect(members.length,"None of this sheet's footprints was added.");
      flush(env);
      const rooms=Array.isArray(env.board.rooms)?env.board.rooms:[],mine=rooms.filter(r=>r.sheet===c.sheet);
      const own=c.channel&&rooms.find(r=>r.channel===c.channel);
      if(own)return "Already in room "+own.name;
      // A plain room already made for this sheet by an earlier ECO takes the new footprints (an inline channel gets its own).
      const plain=!c.channel&&mine.find(r=>!r.channel&&Array.isArray(r.members));
      if(plain&&!mine.some(r=>r.channel&&!r.channelGroup)){
        plain.members=[...new Set([...plain.members,...members])];
        return plural(members.length,"footprint")+" added to room "+plain.name;
      }
      // Rooms belong to app/rooms.js (multichannel). Contract: WaffleRooms.ecoRoom(board,{name,sheet,channelGroup,channel,bounds,components,project}).
      const R=globalThis.WaffleRooms;
      if(!R)throw Error("Rooms are not available in this build.");
      R.ecoRoom(env.board,{name:c.object,sheet:c.sheet,channelGroup:c.channelGroup||null,channel:c.channel||null,bounds:c.bounds,components:members,project:env.project});
      return plural(members.length,"component");
    },
    removeRoom(env,c){
      const rooms=Array.isArray(env.board.rooms)?env.board.rooms:[],r=rooms.find(x=>x.id===c.roomId);
      expect(r,"Room "+c.object+" is no longer on the board.");expect(!r.locked,"The room is locked.");
      const next=rooms.filter(x=>x.id!==c.roomId);
      if(next.length)env.board.rooms=next;else delete env.board.rooms;
      return "Room removed";
    }
  };
  const SCH={
    link:PCB.link,
    ref(env,c){const g=schParts(env,c.sourceIds);expect(g.every(p=>p.ref===c.before));for(const p of g)p.ref=c.after;},
    channelOverride(env,c){
      const M=globalThis.WaffleMultichannel;
      expect(typeof M?.setOverride==="function","Multichannel module is not loaded.");
      M.setOverride(env.project,c.instanceId,c.partKey,c.after);
    },
    value(env,c){const g=schParts(env,c.sourceIds);expect(g.every(p=>(p.value??"")===c.before));for(const p of g)p.value=c.after;},
    param(env,c){
      const g=schParts(env,c.sourceIds);
      expect((own(g[0].parameters,c.key)?String(g[0].parameters[c.key]):null)===c.before);
      for(const p of g)p.parameters={...(p.parameters||{}),[c.key]:c.after};
    },
    footprint(env,c){
      const g=schParts(env,c.sourceIds);expect(g.every(p=>p.def===c.beforeDef));
      if(c.beforeFootprintName!==undefined)expect(g.every(p=>(p.footprintName||null)===c.beforeFootprintName));
      let d=libDef(env,c.def);
      if(!d){
        const base=libDef(env,c.cloneOf),bd=(env.drawn??=A.pcbMirror.libraryDrawings(env.project))(libDef(env,c.boardDef)),fp=A.resolveFootprint(bd,c.boardFootprint?{footprintName:c.boardFootprint}:null);
        expect(base?.symbol&&fp,"The component or footprint is no longer in the library.");
        d={...JSON.parse(JSON.stringify(base)),id:c.def,name:c.name,footprint:JSON.parse(JSON.stringify(fp)),footprintName:fp.name};
        delete d.footprints;delete d.activeFootprint;
        delete d.mirrorOf;delete d.mirrorSig;delete d.modelTurned;delete d.turnedOver;env.project.library.push(d);env.lib.set(d.id,d);env.library.push(d);
      }
      expect(d.symbol,"The new definition has no symbol.");
      for(const p of g){
        p.def=d.id;
        if(c.footprintName!==undefined){if(c.footprintName)p.footprintName=c.footprintName;else delete p.footprintName;}
      }
      return c.cloneOf?"New library entry "+c.name:"";
    }
  };
  function run(project,ecoPlan,select){
    if(!ecoPlan||ecoPlan.format!=="atrium-eco"||ecoPlan.version!==2||!Array.isArray(ecoPlan.changes))throw Error("Unsupported Waffle ECO.");
    const board=project.documents.find(d=>d.kind==="pcb"&&d.id===ecoPlan.board)||fail("The board of this ECO is not in the project.");
    const chosen=select==null?new Set(ecoPlan.changes.filter(c=>c.selected).map(c=>c.id)):new Set(select);
    const env=makeEnv(project,board),sch=env.sch,H=ecoPlan.direction==="sch"?SCH:PCB,OTHER=ecoPlan.direction==="sch"?PCB:SCH,status=new Map(),byId=new Map(ecoPlan.changes.map(c=>[c.id,c]));
    const fwd=c=>c.use!=="reverse";
    // Designators after the selected changes must stay unique.
    const dup=new Set();
    if(ecoPlan.direction==="sch"){
      const refs=new Map();
      for(const p of sch.values())refs.set(p.id,up(p.ref));
      for(const c of ecoPlan.changes)if(c.action==="ref"&&chosen.has(c.id)&&fwd(c))for(const id of c.sourceIds||[])refs.set(id,up(c.after));
      const owners=new Map();
      for(const p of sch.values())if(annotated(refs.get(p.id)))groupInto(owners,refs.get(p.id),p);
      for(const c of ecoPlan.changes)if(c.action==="ref"&&chosen.has(c.id)&&fwd(c)){
        const list=owners.get(up(c.after))||[];
        if(list.length>1&&!((A.unitCount(libDef(env,list[0].def))||1)>1&&list.every(p=>p.def===list[0].def)&&new Set(list.map(unitOf)).size===list.length))dup.add(c.id);
      }
    }else{
      const refs=new Map(),gone=new Set();
      for(const c of ecoPlan.changes)if(c.action==="removeComponent"&&chosen.has(c.id))gone.add(c.targetId);
      for(const p of env.parts.values())if(!gone.has(p.id))refs.set(p.id,up(p.ref));
      for(const c of ecoPlan.changes)if(chosen.has(c.id)&&fwd(c)){if(c.action==="ref")refs.set(c.targetId,up(c.after));if(c.action==="addComponent")refs.set(c.partId,up(c.object));}
      const count=new Map();for(const r of refs.values())count.set(r,(count.get(r)||0)+1);
      for(const c of ecoPlan.changes)if(chosen.has(c.id)&&fwd(c)&&(c.action==="ref"&&count.get(up(c.after))>1||c.action==="addComponent"&&count.get(up(c.object))>1))dup.add(c.id);
    }
    const rank=a=>RUN_ORDER.indexOf(a);
    for(const c of [...ecoPlan.changes].sort((a,b)=>rank(a.action)-rank(b.action))){
      if(!chosen.has(c.id)){status.set(c.id,{state:"skipped",message:"Not selected"});continue;}
      if(dup.has(c.id)){status.set(c.id,{state:"failed",message:"Would duplicate designator "+(c.action==="ref"?c.after:c.object)+"."});continue;}
      const need=(c.requires||[]).find(r=>status.get(r)?.state!=="done");
      if(need){const n=byId.get(need);status.set(c.id,{state:"skipped",held:true,message:"Needs: "+(n?ACTION_LABEL[n.action]+" "+n.object:"another change")});continue;}
      if(c.requiresAny?.length&&!c.requiresAny.some(r=>status.get(r)?.state==="done")){status.set(c.id,{state:"skipped",held:true,message:"None of its footprints is added"});continue;}
      if(c.via&&status.get(c.via)?.state==="done"){status.set(c.id,{state:"done",message:"Assigned by the net rename"});continue;}
      // A conflict runs only once a side is chosen; "reverse" keeps the other side's value.
      if(c.conflict&&c.use!=="forward"&&c.use!=="reverse"){status.set(c.id,{state:"skipped",held:true,message:"Conflict: choose the schematic or the board value"});continue;}
      const rc=c.use==="reverse"&&c.alt?c.alt:c,h=(rc===c?H:OTHER)[rc.action];
      if(!h){status.set(c.id,{state:"failed",message:"This change does not apply in this direction."});continue;}
      if(env.classDirty&&rc.action!=="netClass"&&rc.action!=="diffPair")flushClasses(env,status);
      if(env.ruleDirty&&rc.action!=="pcbRule")flushRules(env,status);
      const msg=m=>rc===c?m:(ecoPlan.direction==="sch"?"Board updated":"Schematic updated")+(m?" · "+m:"");
      try{const m=h(env,rc)||"";status.set(c.id,{state:"done",message:msg(m)});if(rc.action==="netClass"||rc.action==="diffPair")env.classBatch.push({id:c.id,rc,h,msg});else if(rc.action==="pcbRule")env.ruleBatch.push({id:c.id,rc,h,msg});}catch(e){status.set(c.id,{state:"failed",message:e.message});}
    }
    flush(env,status);
    const rows=ecoPlan.changes.map(c=>({id:c.id,group:c.group,action:c.action,object:c.object,document:c.document,...status.get(c.id)}));
    let applied=0,failed=0,skipped=0,held=0;
    for(const r of rows){if(r.state==="done")applied++;else if(r.state==="failed")failed++;else{skipped++;if(r.held)held++;}}
    const out={applied,failed,skipped,held,selected:chosen.size,rows};
    // The definitions the run added or regenerated (the undo journal's hint), kept out of the report's fields.
    Object.defineProperty(out,"library",{value:env.library,enumerable:false});
    return out;
  }
  // A copy for the dry run that shares everything the changes never write: board items and
  // schematic parts are shallow copies (handlers replace pinNets, parameters and rules instead
  // of editing them), the library list is copied, variants and rooms are deep copies.
  function dryCopy(project){
    const deep=v=>v==null?v:JSON.parse(JSON.stringify(v));
    return {...project,library:[...project.library],variants:deep(project.variants),
      ...(project.rules!==undefined?{rules:deep(project.rules)}:{}),
      ...(project.signals!==undefined?{signals:deep(project.signals)}:{}),
      ...(project.multichannel?{multichannel:deep(project.multichannel)}:{}),
      documents:project.documents.map(d=>d.kind==="pcb"?{...d,items:d.items.map(i=>({...i})),...(d.rooms?{rooms:deep(d.rooms)}:{})}:
        {...d,items:d.items.map(i=>i.kind==="part"?{...i}:i),...(d.channelGroups?{channelGroups:deep(d.channelGroups)}:{})})};
  }
  // Dry run on a copy: the same checks and order, and the result must still be a valid project.
  function validateChanges(project,ecoPlan,select){
    const copy=dryCopy(project);
    const live=context(project,ecoPlan.scope,ecoPlan.board,{...ecoPlan.options,direction:ecoPlan.direction});
    let error="";
    if(ecoPlan.review?.pending||live.review.pending)error="Review component matches before executing this ECO.";
    else if(ecoPlan.matches){
      const current=new Map(live.matches.map(m=>[m.source,m.target]));
      if(ecoPlan.matches.some(m=>current.get(m.source)!==m.target))error="Component identities changed. Compare again before executing this ECO.";
    }
    if(error){
      const r={valid:false,error,applied:0,failed:0,skipped:ecoPlan.changes.length,held:ecoPlan.changes.length,
        rows:ecoPlan.changes.map(c=>({id:c.id,object:c.object,state:"skipped",held:true,message:error}))};
      Object.defineProperty(r,"result",{value:copy,enumerable:false});return r;
    }
    const r=run(copy,ecoPlan,select);
    try{A.validate(copy);r.valid=!r.failed;}catch(e){r.valid=false;r.error="The result would not be a valid project: "+e.message;}
    Object.defineProperty(r,"result",{value:copy,enumerable:false});  // the project as Execute would leave it (diff preview)
    return r;
  }
  function execute(project,ecoPlan,select,{keepScope=false}={}){
    const check=validateChanges(project,ecoPlan,select);
    if(check.error)throw Error(check.error);
    if(ecoPlan.review?.sources.length&&check.failed)throw Error(check.rows.find(r=>r.state==="failed")?.message||"Validate the reviewed changes before executing.");
    A.locks.automatic("synced");
    const r=run(project,ecoPlan,select),board=project.documents.find(d=>d.id===ecoPlan.board);
    if(r.applied){rebase(project,ecoPlan.board);recordClusters(project,ecoPlan,r);}
    if(board&&!keepScope&&storeScope(board,ecoPlan.scope))r.scopeChanged=true;
    return r;
  }
  // The clusters new footprints arrived in, kept with the board so the canvas can label them and
  // a group can be dragged by its label (sync-status.js) until its parts are on the board.
  function recordClusters(project,ecoPlan,r){
    const board=project.documents.find(d=>d.id===ecoPlan.board);if(!board||ecoPlan.direction==="sch")return;
    const done=new Set(r.rows.filter(x=>x.state==="done").map(x=>x.id)),byId=new Map(ecoPlan.changes.map(c=>[c.id,c]));
    const live=new Set(board.items.filter(i=>i.kind==="part").map(i=>i.id));
    const kept=(Array.isArray(board.sync?.clusters)?board.sync.clusters:[]).map(c=>({...c,ids:(c.ids||[]).filter(id=>live.has(id))})).filter(c=>c.ids.length);
    for(const cl of ecoPlan.clusters||[]){
      const ids=cl.ids.filter(id=>done.has(id)).map(id=>byId.get(id)?.partId).filter(id=>id&&live.has(id));
      if(ids.length)kept.push({name:cl.name||cl.sheetName||"Sheet",sheet:cl.sheet,ids});
    }
    if(kept.length||board.sync)putSync(board,{clusters:kept});
  }
  function padCopperCounts(board,defs,parts){
    const totals=new Int32Array(parts.length),entries=[];
    for(let idx=0;idx<parts.length;idx++){const part=parts[idx],fp=A.placedFootprint(defs,part,board);if(fp)for(const p of fp.pads||[]){const at=A.world([p.x,p.y],part),r=Math.max(p.w,p.h)/2+0.05;entries.push({box:[at[0]-r,at[1]-r,at[0]+r,at[1]+r],idx});}}
    if(!entries.length)return totals;
    const index=WaffleSpatial.create(entries,e=>e.box,2),stamp=new Int32Array(parts.length),q=[0,0,0,0];
    let mark=0;const hit=e=>{if(stamp[e.idx]!==mark){stamp[e.idx]=mark;totals[e.idx]++;}return false;};
    for(const i of board.items){
      if(i.kind==="via"){mark++;q[0]=q[2]=i.x;q[1]=q[3]=i.y;index.query(q,undefined,hit);}
      else if((i.kind==="track"||i.kind==="arc")&&Array.isArray(i.points)){mark++;for(const pt of i.points){q[0]=q[2]=pt[0];q[1]=q[3]=pt[1];index.query(q,undefined,hit);}}
    }
    return totals;
  }
  // Warnings Validate explains before Execute: [{kind, text, why, ids}].
  function warnings(project,ecoPlan,check){
    const out=[],board=project.documents.find(d=>d.id===ecoPlan.board),defs=new Map(project.library.map(d=>[d.id,d])),sel=ecoPlan.changes.filter(c=>c.selected);
    const list=(xs,n=6)=>xs.slice(0,n).join(", ")+(xs.length>n?" and "+(xs.length-n)+" more":"");
    const open=ecoPlan.changes.filter(c=>c.conflict&&c.use!=="forward"&&c.use!=="reverse");
    if(open.length)out.push({kind:"conflict",ids:open.map(c=>c.id),text:open.length+" conflict"+(open.length===1?" needs":"s need")+" a choice: "+list(open.map(c=>c.object)),
      why:"The schematic and the board both changed the same thing since they were last in sync. Choose which value to keep in the row; until then it is skipped."});
    if(board){
      const byId=new Map(board.items.map(i=>[i.id,i])),removes=sel.filter(c=>c.action==="removeComponent"),heavy=[],rmList=[],rmParts=[];let n=0;
      for(const c of removes){const part=byId.get(c.targetId);if(part){rmList.push(c);rmParts.push(part);}}
      if(rmParts.length){const totals=padCopperCounts(board,defs,rmParts);for(let i=0;i<rmList.length;i++)if(totals[i]){n+=totals[i];heavy.push(rmList[i].object+" ("+totals[i]+")");}}
      if(heavy.length)out.push({kind:"copper",ids:removes.map(c=>c.id),text:"Removing "+heavy.length+" footprint"+(heavy.length===1?"":"s")+" with routed copper: "+n+" track"+(n===1?"":"s")+" and vias stay behind ("+list(heavy)+").",
        why:"Execute removes the footprint, not its copper. The tracks stay on the board, unconnected, until you delete them. Untick the row to keep the footprint."});
    }
    const nets=sel.filter(c=>c.action==="removeNet"&&c.copper);
    if(nets.length)out.push({kind:"copper",ids:nets.map(c=>c.id),text:nets.length+" removed net"+(nets.length===1?" has":"s have")+" copper: "+list(nets.map(c=>c.object+" ("+c.copper+")")),why:"The copper stays where it is but loses its net name."});
    const rev=sel.filter(c=>c.use==="reverse");
    if(rev.length)out.push({kind:"reverse",ids:rev.map(c=>c.id),text:rev.length+" change"+(rev.length===1?"":"s")+" made on the "+(ecoPlan.direction==="sch"?"schematic":"board")+" will be copied to the "+(ecoPlan.direction==="sch"?"board":"schematic")+": "+list(rev.map(c=>c.object)),
      why:"These were edited on the "+(ecoPlan.direction==="sch"?"schematic":"board")+" since the last sync, so the newer value is kept on both sides instead of being overwritten."});
    const lockedRooms=ecoPlan.issues.filter(i=>/Room .* is locked/.test(i));
    const locked=ecoPlan.issues.filter(i=>/locked/.test(i)&&!/Room .* is locked/.test(i));
    if(locked.length)out.push({kind:"locked",ids:[],text:locked.length+" locked footprint"+(locked.length===1?" is":"s are")+" left unchanged.",why:"Locked parts and their copper are never moved, changed or removed. Unlock them on the board to include them."});
    if(lockedRooms.length)out.push({kind:"locked",ids:[],text:lockedRooms.length+" locked room"+(lockedRooms.length===1?" is":"s are")+" left unchanged.",why:"Locked rooms are never removed by ECO. Unlock them on the board to include them."});
    if(check?.held)out.push({kind:"held",ids:check.rows.filter(r=>r.held).map(r=>r.id),text:check.held+" change"+(check.held===1?"":"s")+" will be skipped because a change "+(check.held===1?"it needs":"they need")+" is not ticked.",
      why:"For example a pad cannot join a net whose footprint is not added. See the Message column; tick the change it names."});
    if(check?.failed)out.push({kind:"failed",ids:check.rows.filter(r=>r.state==="failed").map(r=>r.id),text:check.failed+" change"+(check.failed===1?"":"s")+" cannot be executed.",why:"The Message column says why. The other changes still run."});
    return out;
  }
  // One call for scripts and MCP: compare, then run the default (or given) selection.
  function update(project,opts={}){
    const p=plan(project,opts),select=opts.only?p.changes.filter(c=>opts.only.includes(c.id)||opts.only.includes(c.action)||opts.only.includes(c.group)).map(c=>c.id):null;
    if(opts.dryRun)return {plan:p,report:validateChanges(project,p,select)};
    return {plan:p,report:execute(project,p,select,opts)};
  }
  const show=v=>v==null||v===""?"—":Array.isArray(v)?v.join(", ")||"—":typeof v==="object"?(v.positive+" / "+v.negative):String(v);
  // One plain sentence per change ("R12: footprint 0402 → 0603"); the engineering term is ACTION_LABEL.
  function describe(c){
    const b=show(c.before),a=show(c.after),pin=c.component!=null&&c.pin!=null?c.component+" pin "+c.pin:c.object;
    switch(c.action){
      case "addComponent":return "Add "+c.object+" ("+c.after+(c.value?" · "+c.value:"")+")";
      case "removeComponent":return "Remove "+c.object+" from the board";
      case "link":return "Link "+c.object+" to its "+(c.document||"board")+" footprint";
      case "ref":return "Rename "+b+" → "+a;
      case "value":return c.object+": comment "+b+" → "+a;
      case "footprint":return c.object+": footprint "+b+" → "+a;
      case "param":return c.component+": "+c.key+" "+(c.before==null?"(none)":b)+" → "+(c.after==null?"(none)":a);
      case "channel":return c.object+": channel "+(c.before?b+" → ":"")+a;
      case "padNet":return !c.before?pin+": connect to "+a:!c.after?pin+": disconnect from "+b:pin+": net "+b+" → "+a;
      case "addNet":return "Add net "+c.object+(c.pins?" ("+c.pins+" pin"+(c.pins===1?"":"s")+")":"");
      case "renameNet":return "Rename net "+b+" → "+a;
      case "removeNet":return "Remove net "+c.object+(c.copper?" ("+c.copper+" copper object"+(c.copper===1?"":"s")+" lose the net)":"");
      case "netClass":return "Net class "+c.object+": "+[(c.add||[]).length?"add "+c.add.join(", "):"",(c.remove||[]).length?"remove "+c.remove.join(", "):""].filter(Boolean).join("; ");
      case "diffPair":return "Differential pair "+c.object+": "+a;
      case "pcbRule":return (c.op==="remove"?"Remove rule ":c.op==="update"?"Update rule ":"Add rule ")+c.object+(c.op==="remove"?" ("+b+")":": "+a);
      case "room":return "Add room "+c.object+" around "+(c.members?.length||0)+" part"+(c.members?.length===1?"":"s");
      case "removeRoom":return "Remove room "+c.object+" from the board";
      default:return ACTION_LABEL[c.action]+" "+c.object+(c.before!=null||c.after!=null?": "+b+" → "+a:"");
    }
  }
  function reportText(ecoPlan,result){
    const st=new Map((result?.rows||[]).map(r=>[r.id,r])),lines=[];
    lines.push("Waffle engineering change order — "+(ecoPlan.direction==="sch"?"Update schematics from "+ecoPlan.boardName:"Update "+ecoPlan.boardName),"");
    for(const g of GROUPS){
      const list=ecoPlan.changes.filter(c=>c.group===g);if(!list.length)continue;
      lines.push(g[0]+g.slice(1).toLowerCase()+" ("+list.length+")");
      for(const c of list){const r=st.get(c.id);lines.push("  ["+(c.selected?"x":" ")+"] "+describe(c)+(r?"  — "+r.state+(r.message?": "+r.message:""):""));}
      lines.push("");
    }
    if(ecoPlan.issues.length){lines.push("Notes ("+ecoPlan.issues.length+")",...ecoPlan.issues.map(i=>"  "+i),"");}
    if(result)lines.push("Done "+result.applied+", failed "+result.failed+", skipped "+result.skipped);
    return lines.join("\n")+"\n";
  }
  // Re-match an exported ECO (version 2, or the version 1 grid) against the current design.
  // Returns a fresh plan with the file's changes selected, and the stale ones that no longer match.
  function reopen(project,file){
    if(file?.format==="atrium-eco"&&file.version===1){
      const r=resolve(project,file),fresh=plan(project,{board:file.board,scope:file.scope});
      const ids=new Set(r.valid.map(v=>v.field==="net"?changeId("padNet",v.targetId,v.pin):changeId(v.field,v.targetId)));
      for(const c of fresh.changes)c.selected=ids.has(c.id);
      return {plan:fresh,stale:r.stale.length};
    }
    if(!file||file.format!=="atrium-eco"||file.version!==2||!Array.isArray(file.changes)||typeof file.board!=="string")throw Error("Unsupported Waffle ECO file.");
    const fresh=plan(project,{board:file.board,scope:typeof file.scope==="string"||Array.isArray(file.scope)?file.scope:"*",direction:file.direction,...(file.options||{})});
    const live=new Map(fresh.changes.map(c=>[c.id,c]));let stale=0;
    for(const c of fresh.changes)c.selected=false;
    for(const c of file.changes){
      const v=c&&live.get(c.id);
      if(!v||!same(v.before,c.before)||!same(v.after,c.after)){stale++;continue;}
      if(v.action==="addComponent"&&c.partId&&c.partId!==v.partId){
        const was=v.partId;v.partId=String(c.partId);
        for(const x of fresh.changes){if(x.targetId===was)x.targetId=v.partId;if(x.members)x.members=x.members.map(m=>m===was?v.partId:m);}
      }
      if(v.action==="addComponent"){v.link=String(c.link||v.link);if(Array.isArray(c.at)&&c.at.length===2&&c.at.every(Number.isFinite))v.at=[...c.at];}
      v.selected=c.selected!==false;
    }
    return {plan:fresh,stale};
  }

  // The change list is grouped by what changes, in plain words; the ECO groups (files, MCP,
  // reports) stay as they are. Extension groups (pin and gate swaps) keep their own heading.
  /** @type {Array<[string,string,string[]]>} */
  const KINDS=[["add","Add parts",["addComponent"]],["remove","Remove parts",["removeComponent"]],["footprint","Change footprint",["footprint"]],
    ["component","Designators and comments",["ref","value","channel"]],["param","Parameters",["param"]],["nets","Change nets",["padNet","addNet","removeNet"]],
    ["rename","Rename nets",["renameNet"]],["classes","Classes",["netClass"]],["rules","Rules",["diffPair"]],["rooms","Rooms",["room","removeRoom"]],["link","Links",["link"]]];
  const KIND_OF=new Map(KINDS.flatMap(([k,,acts])=>acts.map(a=>[a,k])));
  const kindOf=c=>KIND_OF.get(c.action)||"x:"+c.group;
  // The UI (eco-view.js) also reads show, up, own, footprintBox, executeHint, scopeStored, syncHint and baseOf.
  return {extendSch,serialize,preview,apply,resolve,plan,planAsync,comparisonSummary,decide,cachedLocal,validate:validateChanges,execute,update,reopen,describe,report:reportText,GROUPS,ACTIONS:ACTION_LABEL,
    warnings,neverSync,syncAgain,forgetBase,ignores:ignoresOf,ruleOf,rebase,KINDS,kindOf,show,up,own,footprintBox,executeHint,scopeStored,syncHint,baseOf};
})();
