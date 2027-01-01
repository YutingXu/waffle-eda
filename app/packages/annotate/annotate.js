"use strict";
if (!globalThis.WaffleMentionsParse && typeof require === "function") require("../../shared/encoding-crypto/mentions-parse.js");
// Annotate Schematics (Altium: Tools » Annotation » Annotate Schematics…).
// plan() is pure: it proposes designators from a project and options without
// touching the model. prepare() turns an accepted plan into a single mutation,
// including back-annotation of linked board footprints, for one ctx.edit step.
globalThis.WaffleAnnotate=(()=>{
  const A=Waffle;
  const ORDERS=[
    {key:"up-across",label:"Up then across",help:"Columns from left to right; each column from bottom to top."},
    {key:"down-across",label:"Down then across",help:"Columns from left to right; each column from top to bottom."},
    {key:"across-up",label:"Across then up",help:"Rows from bottom to top; each row from left to right."},
    {key:"across-down",label:"Across then down",help:"Rows from top to bottom; each row from left to right."}
  ];
  const MATCHING=[
    {key:"none",label:"None"},
    {key:"sheet",label:"Complete existing packages · per sheet"},
    {key:"project",label:"Complete existing packages · whole project"}
  ];
  const SCOPES=[{key:"all",label:"All"},{key:"ignore-selected",label:"Ignore selected parts"},{key:"only-selected",label:"Only selected parts"}];
  const natural=new Intl.Collator("en",{numeric:true,sensitivity:"base"});
  const upper=s=>String(s??"").trim().toUpperCase();
  const pending=ref=>!String(ref??"").trim()||String(ref).includes("?");
  const unitOf=item=>A.unitOf(item);
  const unitCountOf=def=>A.unitCount(def);
  const unitLetter=u=>u?(u<=26?String.fromCharCode(64+u):"#"+u):"";
  const proposedMeta=new WeakMap();

  // Designator prefix: the existing ref without its sheet suffix, digits and "?",
  // falling back to the library definition's default prefix.
  const prefixOf=(ref,def,suffix="")=>A.designatorPrefix(ref,def,suffix);

  // The same page rectangle and reference zones the schematic renderer draws.
  function pageBounds(doc){
    if(globalThis.WaffleSchAppearance?.pageBounds)return WaffleSchAppearance.pageBounds(doc);
    const p=doc.schDrawing||doc.schRestored?.sheet,w=p?.width||292.1,h=p?.height||193.04;
    return doc.sourceName?[0,-h,w,0]:[-12.7,-12.7,w-12.7,h-12.7];
  }
  const clamp=(v,lo,hi)=>Math.max(lo,Math.min(hi,v));
  function regions(doc,options={}){
    const p=doc.schDrawing||doc.schRestored?.sheet,[left,top,right,bottom]=pageBounds(doc);
    const w=right-left,h=bottom-top,inset=p?.border===false?0:Math.min(5.08,w*.07,h*.07);
    const cols=clamp(Math.round(options.zonesX||p?.zonesX||6),1,64),rows=clamp(Math.round(options.zonesY||p?.zonesY||4),1,64);
    const x0=left+inset,y0=top+inset,cw=(w-2*inset)/cols,rh=(h-2*inset)/rows;
    return {cols,rows,column:x=>clamp(Math.floor((x-x0)/cw),0,cols-1),row:y=>clamp(Math.floor((y-y0)/rh),0,rows-1)};
  }

  // Location used for ordering: the designator's position (Altium default), or
  // the symbol centre. Model Y grows downwards on screen, so "up" is smaller y.
  function partBox(item,def){
    const local=A.bounds(A.symbolPoints(def?.symbol))||[-.5,-.5,.5,.5];
    return A.bounds([[local[0],local[1]],[local[2],local[1]],[local[2],local[3]],[local[0],local[3]]].map(p=>A.world(p,item)));
  }
  function location(item,def,mode="designator"){
    const b=partBox(item,def);
    if(mode==="center")return [(b[0]+b[2])/2,(b[1]+b[3])/2];
    if(item.refAt)return A.world(item.refAt,item);
    const upright=(Math.abs(Math.round((item.angle||0)/90))%2)!==0;
    return upright?[b[2]+.9,item.y-.4]:[(b[0]+b[2])/2,b[1]-2.75];
  }
  function comparator(order){
    // a/b carry {col,row,x,y}. Ties fall through to the current designator and id.
    const by={
      "up-across":(a,b)=>a.col-b.col||b.y-a.y||a.x-b.x,
      "down-across":(a,b)=>a.col-b.col||a.y-b.y||a.x-b.x,
      "across-up":(a,b)=>b.row-a.row||a.x-b.x||b.y-a.y,
      "across-down":(a,b)=>a.row-b.row||a.x-b.x||a.y-b.y
    }[order]||null;
    if(!by)throw Error("Unknown order of processing: "+order);
    const eps=v=>Math.abs(v)<1e-6?0:v;
    return (a,b)=>eps(by(a,b))||natural.compare(a.current,b.current)||(a.unit||0)-(b.unit||0)||(a.id<b.id?-1:a.id>b.id?1:0);
  }

  function sheetConfig(raw={}){
    const start=Number(raw.startIndex);
    return {enabled:raw.enabled!==false,scope:SCOPES.some(s=>s.key===raw.scope)?raw.scope:"all",
      startIndex:Number.isInteger(start)&&start>0?start:null,suffix:typeof raw.suffix==="string"?raw.suffix.trim():""};
  }
  const lookup=(map,id)=>map instanceof Map?map.get(id):map&&Object.prototype.hasOwnProperty.call(map,id)?map[id]:undefined;

  // A group of parts may legitimately share a designator only as the distinct
  // units of one multi-part package (same definition, unit numbers all set).
  function joins(kept,e){
    if(!kept.length)return true;
    if(!e.unit||kept.some(k=>!k.unit||k.def!==e.def||k.unit===e.unit))return false;
    const count=e.unitCount;
    return !count||kept.length<count;
  }

  // Single-sheet channel group helpers (WaffleSchChannels owns scheme/naming rules).
  function channelPlanState(all,listed){
    const CH=globalThis.WaffleSchChannels,byId=new Map(all.map(e=>[e.id,e])),followers=new Map();
    const follows=e=>!!(CH&&e.ch&&e.ch.role==="linked"&&e.ch.mode!=="sequence"&&!e.ch.overridden);
    const keepsOverride=e=>!!(CH&&e.ch&&e.ch.role==="linked"&&e.ch.overridden&&!pending(e.current));
    // Include unlocked, non-overridden linked followers of active Master parts even under selection scopes
    // so Master and its following channels stay in step across schematic and PCB back-annotation.
    for(const e of all)if(!e.locked&&follows(e)&&e.ch.masterPartId){
      const m=byId.get(e.ch.masterPartId);
      if(!e.active&&!m?.active)continue;
      if(!e.listed){e.listed=true;e.active=true;listed.push(e);}
      let list=followers.get(e.ch.masterPartId);
      if(!list)followers.set(e.ch.masterPartId,list=[]);
      list.push(e);
    }
    const syncOne=(m,f,d,tracker,joinedOwner=null,refIdx=null)=>{
      if(refIdx)refIdx.set(f,d);else f.proposed=d;
      if(pending(d)){
        f.link=null;f.unitChanged=false;if(f.autoUnit)f.unit=1;
        return;
      }
      if(m.unit!=null&&(f.unit!==m.unit||(m.unitChanged&&f.autoUnit))){f.unit=m.unit;f.unitChanged=true;}
      let ownerLink=null;
      if(joinedOwner){
        const omId=joinedOwner!==true?byId.get(joinedOwner.id)?.ch?.masterId:null;
        const peerId=omId?f.ch.channel.members?.[omId]:null;
        const pool=refIdx?refIdx.get(upper(d)):all;
        let peer=peerId?byId.get(peerId):null;
        if(!peer&&pool)for(const o of pool)if(o!==f&&o.def===f.def&&o.item.channel===f.item.channel&&upper(o.active?o.proposed:o.current)===upper(d)&&(!peer||o.ord<peer.ord))peer=o;
        ownerLink=peer?.link||peer?.item?.link||null;
      }
      f.link=ownerLink&&ownerLink!==f.item.link?ownerLink:null;
      if(tracker)tracker.reserve(d,f,!joinedOwner);
    };
    const syncFollowers=(m,tracker,joinedOwner=null,refIdx=null)=>{
      if(!CH||!m)return;
      for(const f of followers.get(m.id)||[]){
        const d=CH.deriveChannelRef(f.ch.group,f.ch.channel,m.proposed,f.defn,f.current,f.cfg.suffix);
        if(d!=null)syncOne(m,f,d,tracker,joinedOwner,refIdx);
      }
    };
    const pickChannelRef=(e,prefix,suffix,start,tracker,counters,refIdx=null)=>{
      const ch=e.ch.group,key=ch.id+"\u0000"+upper(prefix)+"\u0000"+upper(suffix)+"\u0000"+start;
      const list=followers.get(e.id)||[];
      let n=counters.get(key)||start;
      for(;;n++){
        const mRef=CH.masterChannelRef(ch,e.ch.master,prefix+n+suffix,e.defn,suffix);
        if(tracker.used.has(upper(mRef)))continue;
        const derived=list.map(f=>[f,CH.deriveChannelRef(f.ch.group,f.ch.channel,mRef,f.defn,f.current,suffix)]);
        if(derived.some(([,r])=>r&&tracker.used.has(upper(r))))continue;
        if(refIdx)refIdx.set(e,mRef);else e.proposed=mRef;
        counters.set(key,n+1);tracker.reserve(mRef,e,true);
        for(const [f,r] of derived)if(r!=null){
          if(refIdx)refIdx.set(f,r);else f.proposed=r;
          if(e.unit!=null&&(f.unit!==e.unit||f.autoUnit&&e.unitChanged)){f.unit=e.unit;f.unitChanged=true;}
          if(!pending(r))tracker.reserve(r,f,true);
        }
        return;
      }
    };
    return {CH,byId,follows,keepsOverride,syncOne,syncFollowers,pickChannelRef};
  }

  /**
   * plan(project, options) -> {rows, changes, issues, duplicates, options}
   *  options.order      "up-across" | "down-across" | "across-up" | "across-down"
   *  options.action     "update" (number "?" designators only) | "reset-all" | "reset-duplicates" | "annotate" (reset all, then update) | "none"
   *  options.matching   "none" | "sheet" | "project" (complete existing multi-unit packages)
   *  options.sheets     {[sheetId]: {enabled, scope, startIndex, suffix}}
   *  options.proposed   {[partId]: ref} proposals carried over from a previous call
   *  options.locks      {[partId]: bool} lock overrides; default is item.designatorLocked
   *  options.selected   part ids, for the "Ignore/Only Selected" annotation scopes
   *  options.location   "designator" (default) | "center"; options.zonesX / zonesY override sheet zones
   */
  function plan(project,options={}){
    const order=options.order||"up-across",action=options.action||"update",matching=MATCHING.some(m=>m.key===options.matching)?options.matching:"none";
    const cmp=comparator(order),defs=new Map(project.library.map(d=>[d.id,d]));
    const selected=new Set(options.selected||[]),issues=new Set();
    const all=[],listed=[];
    for(const sheet of project.documents.filter(d=>d.kind==="schematic")){
      const cfg=sheetConfig(lookup(options.sheets,sheet.id)),zone=regions(sheet,options),entries=[];
      const metaBag = options.proposed && typeof options.proposed === "object" ? proposedMeta.get(options.proposed) : null;
      for(const item of sheet.items){
        if(item.kind!=="part")continue;
        const def=defs.get(item.def),at=location(item,def,options.location),lock=lookup(options.locks,item.id);
        const inScope=cfg.enabled&&(cfg.scope==="all"||(cfg.scope==="only-selected")===selected.has(item.id));
        const locked=lock===undefined?item.designatorLocked===true:!!lock;
        const proposed=lookup(options.proposed,item.id);
        const count=unitCountOf(def),u=unitOf(item);
        const e={id:item.id,item,def:item.def,unitCount:count,defn:def,
          sheet:sheet.id,sheetName:sheet.name,cfg,current:item.ref,unit:u||(count>1?1:null),autoUnit:!u&&count>1,locked,listed:inScope,
          active:inScope&&!locked,x:at[0],y:at[1],col:zone.column(at[0]),row:zone.row(at[1]),
          ch:globalThis.WaffleSchChannels?.annotateInfo?.(sheet,item)||null};
        if(e.active&&typeof proposed==="string"){
          e.proposed=proposed;
          const m=metaBag?.get(item.id);
          if(m&&m.ref===proposed){
            if(m.unit!=null)e.unit=m.unit;
            if(m.unitChanged)e.unitChanged=true;
            if(m.link)e.link=m.link;
          }
        } else if(e.active&&proposed&&typeof proposed==="object"&&typeof proposed.ref==="string"){
          e.proposed=proposed.ref;
          if(proposed.unit!=null)e.unit=proposed.unit;
          if(proposed.unitChanged)e.unitChanged=true;
          if(proposed.link)e.link=proposed.link;
        } else e.proposed=item.ref;
        entries.push(e);
      }
      entries.sort(cmp);
      for(const e of entries){e.ord=all.length;all.push(e);if(e.listed)listed.push(e);}
    }
    const ch=channelPlanState(all,listed);
    const active=listed.filter(e=>e.active),fixed=all.filter(e=>!e.active);
    const reset=e=>{e.proposed=prefixOf(e.proposed||e.current,e.defn,e.cfg.suffix)+"?";e.link=null;e.unitChanged=false;if(e.autoUnit)e.unit=1;};

    if(action==="reset-all"||action==="annotate"){
      for(const e of active)if(!ch.follows(e)&&!ch.keepsOverride(e))reset(e);
      for(const e of all)if(e.ch?.role==="master"&&e.ch.mode!=="sequence")ch.syncFollowers(e);
    }
    if(action==="reset-duplicates"){
      const kept=new Map();
      for(const e of [...fixed,...active]){
        if(pending(e.proposed))continue;
        const key=upper(e.proposed),group=kept.get(key)||[];
        if(joins(group,e)){group.push(e);kept.set(key,group);continue;}
        if(e.active)reset(e);
        else issues.add("Locked or excluded designator "+e.current+" is duplicated and cannot be reset.");
      }
      for(const e of all)if(e.ch?.role==="master"&&e.ch.mode!=="sequence"&&pending(e.proposed))ch.syncFollowers(e);
    }
    if(action==="update"||action==="annotate"){
      // Linked channel parts whose Master is pending release their old ref so Master can reuse its number cleanly.
      for(const e of all)if(e.ch?.role==="master"&&e.ch.mode!=="sequence"&&pending(e.proposed))ch.syncFollowers(e);
      // Every numbered designator outside the run, and every proposal already
      // numbered inside it, is reserved across all sheets.
      const tracker=A.packageTracker(),counters=new Map(),byRef=new Map();
      const addRef=(e,k)=>{if(!k)return;let s=byRef.get(k);if(!s)byRef.set(k,s=new Set());s.add(e);};
      for(const e of all){const ref=e.active?e.proposed:e.current;if(!pending(ref))tracker.reserve(ref,e);addRef(e,upper(ref));}
      const refIdx={
        get:k=>byRef.get(k),
        set(e,next){
          const oldK=upper(e.active?e.proposed:e.current);
          e.proposed=next;
          const newK=upper(e.active?e.proposed:e.current);
          if(oldK!==newK){byRef.get(oldK)?.delete(e);addRef(e,newK);}
        }
      };
      tracker.finalize();
      for(const e of active){
        if(ch.follows(e)){
          const m=ch.byId.get(e.ch.masterPartId);
          if(m&&!pending(m.proposed)){
            const d=ch.CH.deriveChannelRef(e.ch.group,e.ch.channel,m.proposed,e.defn,e.current,e.cfg.suffix);
            if(d!=null&&(pending(e.proposed)||e.proposed!==d)){
              const k=upper(d);
              const holders=[];
              if(tracker.used.has(k))for(const o of byRef.get(k)||[])if(o!==e)holders.push(o);
              const cand=m.unit!=null?{...e,unit:m.unit}:e;
              if(k===upper(e.proposed)||!holders.length||joins(holders,cand))ch.syncOne(m,e,d,tracker,holders.length?true:null,refIdx);
            }
          }
          continue;
        }
        if(!pending(e.proposed))continue;
        const prefix=prefixOf(e.proposed||e.current,e.defn,e.cfg.suffix),suffix=e.cfg.suffix;
        if(e.unit){
          // A gate placed without a chosen unit takes the package's first free gate (U1A, then U1B…).
          const fit=tracker.findFit(e,{match:p=>upper(prefixOf(p.ref,e.defn,suffix))===upper(prefix)&&
            (p.part?.channel||"")===(e.item.channel||"")&&
            (matching==="project"||((p.fresh||matching==="sheet")&&p.sheets.has(e.sheet)))});
          if(fit){
            if(fit.unit!==e.unit||e.autoUnit){e.unit=fit.unit;e.unitChanged=true;}
            if(fit.pkg.part?.link&&fit.pkg.part.link!==e.item.link)e.link=fit.pkg.part.link;
            refIdx.set(e,fit.pkg.ref);tracker.reserve(fit.pkg.ref,e);
            if(e.ch?.role==="master"&&e.ch.mode!=="sequence")ch.syncFollowers(e,tracker,fit.pkg.part||true,refIdx);
            continue;
          }
        }
        const start=e.cfg.startIndex||1;
        if(ch.CH&&e.ch?.role==="master"&&e.ch.mode!=="sequence"){ch.pickChannelRef(e,prefix,suffix,start,tracker,counters,refIdx);continue;}
        const key=upper(prefix)+"\u0000"+upper(suffix)+"\u0000"+start;
        let n=counters.get(key)||start;
        while(tracker.used.has(upper(prefix+n+suffix)))n++;
        refIdx.set(e,prefix+n+suffix);counters.set(key,n+1);tracker.reserve(e.proposed,e,true);
      }
    }

    // Duplicates in the proposed state, across every sheet.
    const groups=new Map();
    for(const e of all){const ref=e.active?e.proposed:e.current;if(pending(ref))continue;const k=upper(ref);if(!groups.has(k))groups.set(k,[]);groups.get(k).push(e);}
    const duplicates=[];
    for(const [k,group] of groups){
      const kept=[];let bad=false;
      for(const e of group){if(joins(kept,e))kept.push(e);else bad=true;}
      if(bad){duplicates.push(group[0].active?group[0].proposed:group[0].current);for(const e of group)e.duplicate=true;}
    }
    duplicates.sort(natural.compare);
    if(duplicates.length)issues.add("Duplicate designators: "+duplicates.join(", ")+".");
    // Drop any carried-over link unification whose package owner is no longer in the same proposed package.
    for(const e of active){
      if(!e.link)continue;
      const g=pending(e.proposed)?null:groups.get(upper(e.proposed));
      if(!g||!g.some(o=>o!==e&&o.def===e.def&&o.item.link===e.link))e.link=null;
    }
    const unresolved=listed.filter(e=>e.active&&pending(e.proposed)).length;
    if(unresolved)issues.add(unresolved+" designator"+(unresolved===1?" is":"s are")+" not annotated yet.");
    const rows=listed.map(e=>({id:e.id,sheet:e.sheet,sheetName:e.sheetName,current:e.current,proposed:e.proposed,
      unit:e.unit,unitChanged:!!e.unitChanged,...(e.link?{link:e.link}:{}),display:(e.active?e.proposed:e.current)+(e.unitCount>1&&!pending(e.active?e.proposed:e.current)?unitLetter(e.unit):""),locked:e.locked,changed:e.active&&(e.proposed!==e.current||!!e.unitChanged||!!e.link),duplicate:!!e.duplicate,
      location:[e.x,e.y],zone:[e.col,e.row]}));
    const proposed={},meta=new Map();
    for(const e of active){
      proposed[e.id]=e.proposed;
      if(e.link||e.unitChanged)meta.set(e.id,{ref:e.proposed,unit:e.unit,unitChanged:!!e.unitChanged,link:e.link||null});
    }
    if(meta.size)proposedMeta.set(proposed,meta);
    return {rows,changes:rows.filter(r=>r.changed),proposed,issues:[...issues],duplicates,
      options:{order,matching,action,location:options.location||"designator"}};
  }

  const matchesBoard=(boards,id)=>boards==="*"||boards===true||(Array.isArray(boards)?boards.includes(id):id===boards);
  const plural=(n,one,many=one+"s")=>n+" "+(n===1?one:many);
  // Board footprints renamed to follow the schematic, paired by component link
  // (the pairing import-link.js establishes and eco.js compares).
  function backAnnotation(project,changes,boards="*"){
    const targets=project.documents.filter(d=>d.kind==="pcb"&&matchesBoard(boards,d.id));
    const renamed=new Map(changes.map(c=>[c.id,c.proposed]));
    const relinked=new Map(changes.filter(c=>c.link).map(c=>[c.id,c.link]));
    const finalRef=new Map(),changedLinks=new Set();
    for(const d of project.documents)if(d.kind==="schematic")for(const i of d.items){
      if(i.kind!=="part")continue;
      const effLink=relinked.get(i.id)||i.link;
      if(!effLink)continue;
      const effRef=renamed.has(i.id)?renamed.get(i.id):i.ref;
      if(!finalRef.has(effLink))finalRef.set(effLink,new Set());
      finalRef.get(effLink).add(effRef);
      if((renamed.has(i.id)&&effRef!==i.ref)||relinked.has(i.id))changedLinks.add(effLink);
    }
    const rows=[],issues=new Set();
    for(const board of targets){
      const parts=board.items.filter(i=>i.kind==="part"),byLink=new Map();
      for(const p of parts)if(p.link){if(!byLink.has(p.link))byLink.set(p.link,[]);byLink.get(p.link).push(p);}
      const renames=new Map();
      for(const link of changedLinks){
        const matches=byLink.get(link)||[],refs=[...finalRef.get(link)];
        if(!matches.length)continue;
        if(matches.length>1){issues.add(board.name+": "+matches.map(p=>p.ref).join(", ")+" share one component link.");continue;}
        const bp=matches[0];
        if(refs.length!==1){issues.add(board.name+" / "+bp.ref+": linked schematic parts disagree ("+refs.sort(natural.compare).join(", ")+").");continue;}
        if(pending(refs[0])){issues.add(board.name+" / "+bp.ref+" keeps its designator until "+refs[0]+" is annotated.");continue;}
        if(bp.designatorLocked===true){issues.add(board.name+" / "+bp.ref+" is locked.");continue;}
        if(refs[0]!==bp.ref)renames.set(bp.id,refs[0]);
      }
      // Drop renames that would duplicate a board designator. Dropping one can
      // expose another (a partial swap), so propagate colliding buckets in O(N).
      const buckets=new Map();
      const bucketOf=k=>{let b=buckets.get(k);if(!b)buckets.set(k,b={fixed:0,renamed:[]});return b;};
      for(const p of parts){
        const has=renames.has(p.id),b=bucketOf(upper(has?renames.get(p.id):p.ref));
        if(has)b.renamed.push(p);else b.fixed++;
      }
      let dirty=[];
      for(const [k,b] of buckets)if(b.renamed.length&&b.fixed+b.renamed.length>=2)dirty.push(k);
      while(dirty.length){
        const nextDirty=new Set();
        for(const k of dirty){
          const b=buckets.get(k);
          if(!b||!b.renamed.length||b.fixed+b.renamed.length<2)continue;
          const evicted=b.renamed;b.renamed=[];
          for(const p of evicted){
            issues.add(board.name+": renaming "+p.ref+" to "+renames.get(p.id)+" would duplicate designator "+k+".");
            renames.delete(p.id);
            const origK=upper(p.ref),ob=bucketOf(origK);
            ob.fixed++;
            if(ob.renamed.length&&ob.fixed+ob.renamed.length>=2)nextDirty.add(origK);
          }
        }
        dirty=[...nextDirty];
      }
      for(const p of parts)if(renames.has(p.id))rows.push({board:board.id,boardName:board.name,targetId:p.id,link:p.link,before:p.ref,after:renames.get(p.id)});
    }
    rows.sort((a,b)=>natural.compare(a.boardName,b.boardName)||natural.compare(a.after,b.after));
    return {rows,issues:[...issues].sort()};
  }

  /**
   * prepare(project, result, {locks, boards}) -> {schematic, board, locks, issues, execute}
   * Checks the plan is still current and returns execute(), the mutation to run
   * inside one ctx.edit so schematic and board changes undo together.
   * boards: "*" (all), a board id, an array of ids, or null/false for none.
   * execute(touched): touched (optional) is a list that receives what the call changed, as the undo
   * journal's hints: the parts renumbered or locked and the notes whose mentions follow them, by document;
   * the review records; and, when channel designators on a board followed, that board as a whole.
   */
  function prepare(project,result,options={}){
    const docOfItem=new Map(), oldRefDocs=new Map(), owner=new Map(), changed=new Map();
    let reviewChanged=false;
    const mark=item=>{const d=owner.get(item);if(!d)return;let s=changed.get(d);if(!s)changed.set(d,s=new Set());s.add(item);};
    const recordDocRef=(docId,ref)=>{
      if(!ref)return;
      const k=String(ref).toLowerCase();
      if(!oldRefDocs.has(k))oldRefDocs.set(k,new Set());
      oldRefDocs.get(k).add(docId);
    };
    const items=new Map();
    for(const d of project.documents)if(d.kind==="schematic")for(const i of d.items)if(i.kind==="part"){items.set(i.id,i);owner.set(i,d);docOfItem.set(i.id,d.id);recordDocRef(d.id,i.ref);}
    for(const c of result.changes){
      const i=items.get(c.id);
      if(!i||i.ref!==c.current)throw Error("The schematic changed since these designators were proposed. Update the change list and try again.");
      if(i.designatorLocked===true&&lookup(options.locks,c.id)!==false)throw Error(c.current+" is locked.");
    }
    const lockChanges=[];
    if(options.locks)for(const [id,lock] of options.locks instanceof Map?options.locks:Object.entries(options.locks)){
      const i=items.get(id);if(i&&(i.designatorLocked===true)!==!!lock)lockChanges.push([i,!!lock]);
    }
    const board=options.boards?backAnnotation(project,result.changes,options.boards):{rows:[],issues:[]};
    const boardParts=new Map();
    for(const d of project.documents)if(d.kind==="pcb")for(const i of d.items)if(i.kind==="part"){boardParts.set(i.id,i);owner.set(i,d);docOfItem.set(i.id,d.id);recordDocRef(d.id,i.ref);}
    const rewriteMentions=()=>{
      const out=rewriteProjectMentions(project,[
        ...result.changes.map(c=>({docId:docOfItem.get(c.id),oldRef:c.current,newRef:c.proposed})),
        ...board.rows.map(r=>({docId:docOfItem.get(r.targetId),oldRef:r.before,newRef:r.after}))
      ],oldRefDocs);
      if(!out)return;
      if(out.review)reviewChanged=true;
      for(const [d,set] of out.byDoc)for(const it of set){owner.set(it,d);mark(it);}
    };
    const execute=touched=>{
      A.locks.automatic("annotate");
      for(const c of result.changes){const it=items.get(c.id);it.ref=c.proposed;if(c.unitChanged){it.unit=c.unit;delete it.part;}if(c.link)it.link=c.link;mark(it);}
      for(const [i,lock] of lockChanges){if(lock)i.designatorLocked=true;else delete i.designatorLocked;mark(i);}
      for(const r of board.rows){const part=boardParts.get(r.targetId);part.ref=r.after;mark(part);}
      const channels=options.boards?globalThis.WaffleMultichannel?.renameChannels(project,options.boards):0;
      rewriteMentions();
      if(touched){
        for(const d of project.documents){
          // Channel designators that followed rename footprints, rooms and copper nets across the board.
          const whole=channels&&d.kind==="pcb"&&matchesBoard(options.boards,d.id);
          if(whole)touched.push({doc:d,items:d.items,fields:true});
          else if(changed.has(d))touched.push({doc:d,items:[...changed.get(d)]});
        }
        if(reviewChanged)touched.push({fields:["review"]});
      }
      return {schematic:result.changes.length,board:board.rows.length,locks:lockChanges.length};
    };
    return {schematic:result.changes,board:board.rows,locks:lockChanges.length,issues:board.issues,execute};
  }
  const apply=(project,result,options)=>prepare(project,result,options).execute();

  // ---------------------------------------------------------------- dialog
  const SVG="http://www.w3.org/2000/svg";
  function svg(tag,attrs){const e=document.createElementNS(SVG,tag);for(const k in attrs)e.setAttribute(k,attrs[k]);return e;}
  function diagram(order){
    const root=svg("svg",{viewBox:"0 0 64 64",class:"ann-diagram","aria-hidden":"true"});
    const cells=[14,32,50];
    for(const x of cells)for(const y of cells)root.append(svg("rect",{x:x-5,y:y-4,width:10,height:8,rx:1,class:"ann-cell"}));
    const pts=[];
    const lines=order.startsWith("across")?(order==="across-up"?[...cells].reverse():cells):cells;
    for(const line of lines){
      const run=order==="up-across"?[...cells].reverse():cells;
      for(const v of run)pts.push(order.startsWith("across")?[v,line]:[line,v]);
    }
    root.append(svg("polyline",{points:pts.map(p=>p.join(",")).join(" "),class:"ann-path"}));
    const [x1,y1]=pts.at(-2),[x2,y2]=pts.at(-1),a=Math.atan2(y2-y1,x2-x1),s=5;
    const head=[[x2,y2],[x2-s*Math.cos(a-.5),y2-s*Math.sin(a-.5)],[x2-s*Math.cos(a+.5),y2-s*Math.sin(a+.5)]];
    root.append(svg("polygon",{points:head.map(p=>p.map(v=>v.toFixed(2)).join(",")).join(" "),class:"ann-head"}));
    root.append(svg("circle",{cx:pts[0][0],cy:pts[0][1],r:2.6,class:"ann-start"}));
    return root;
  }
  const remember={get(){try{return JSON.parse(localStorage.getItem("atrium-annotate-v1")||"{}")||{};}catch{return {};}},
    set(v){try{localStorage.setItem("atrium-annotate-v1",JSON.stringify(v));}catch{}}};

  // The Order row: its select, and under it in the value column the order's help line with its diagram beside it.
  // extra is a sentence after the help (how positions are taken). Shared with Positional re-annotate PCB.
  function orderRow(K,orders,value,extra,onChange){
    const row=K.propRow("Order",K.select(orders.map(o=>[o.key,o.label]),{value,label:"Order of processing"}),{help:" "}),help=row.querySelector(".ui-prop-help"),select=row.querySelector("select");
    const draw=()=>help.replaceChildren(WaffleNavCommon.el("span",orders.find(o=>o.key===select.value).help+extra),diagram(select.value));
    help.classList.add("ann-help");
    select.addEventListener("change",()=>{draw();onChange(select.value);});
    draw();
    return row;
  }

  async function open(ctx){
    const project=ctx.project,sheets=project.documents.filter(d=>d.kind==="schematic"),boards=project.documents.filter(d=>d.kind==="pcb");
    if(!sheets.some(s=>s.items.some(i=>i.kind==="part"))){ctx.info("There are no schematic components to annotate.");return;}
    const K=await WaffleLazy.need("WaffleUIKit");
    if(ctx.isCurrent?.()===false)return;
    const node=(tag,text,cls)=>WaffleNavCommon.el(tag, text, cls);
    const quiet=(label,run,title)=>{const b=K.button(label,{variant:"quiet",size:"sm",run});if(title)b.title=title;return b;};
    const saved=remember.get();
    const selection=typeof ctx.selection==="function"?ctx.selection():ctx.selectedIds;
    const selected=[...(selection||[])];
    const state={order:ORDERS.some(o=>o.key===saved.order)?saved.order:"up-across",matching:MATCHING.some(m=>m.key===saved.matching)?saved.matching:"none",
      sheets:Object.fromEntries(sheets.map(s=>[s.id,{enabled:true,scope:"all",startIndex:null,suffix:""}])),
      proposed:{},locks:{},boardsOn:boards.length>0,board:"*"};
    let message="";

    // Order of processing.
    const order=orderRow(K,ORDERS,state.order," Positions use the designator location, bucketed by sheet zone.",v=>{
      state.order=v;remember.set({...remember.get(),order:v});refresh("none","Order changed. Update the change list to renumber.");});

    // Matching options.
    const defs=new Map(project.library.map(d=>[d.id,d]));
    const multi=sheets.some(s=>s.items.some(i=>i.kind==="part"&&(unitOf(i)||(unitCountOf(defs.get(i.def))||1)>1)));
    if(!multi)state.matching="none";
    const matchSelect=K.select(MATCHING.map(m=>[m.key,m.label]),{value:state.matching,label:"Matching options",disabled:!multi,
      onChange:v=>{state.matching=v;remember.set({...remember.get(),matching:state.matching});refresh("none","Matching changed. Update the change list to apply it.");}});

    // Sheets to annotate.
    const sheetTable=node("table",null,"ui-table ann-sheets"),shr=node("tr"),sb=node("tbody");
    for(const [t,title] of [["",""],["Sheet",""],["Scope",""],["Start index","Number this sheet from a fixed index"],["Suffix","Text appended to each new designator"]]){const th=node("th",t);if(title)th.title=title;shr.append(th);}
    const sh=node("thead");sh.append(shr);sheetTable.append(sh,sb);
    const box=(label,checked,onChange)=>{const b=node("input",null,"ui-checkbox");b.type="checkbox";b.checked=checked;b.setAttribute("aria-label",label);b.onchange=onChange;return b;};
    for(const s of sheets){
      const cfg=state.sheets[s.id],tr=node("tr");
      const on=box("Annotate "+s.name,true,()=>{cfg.enabled=on.checked;refresh("none");});
      const scope=K.select(SCOPES.filter(o=>o.key==="all"||selected.length).map(o=>[o.key,o.label]),{label:"Annotation scope for "+s.name,disabled:!selected.length,
        onChange:v=>{cfg.scope=v;refresh("none");}});
      if(!selected.length)scope.title="Select parts in the editor to annotate or skip them.";
      const start=K.field({type:"number",value:"1",label:"Start index for "+s.name,disabled:true});start.min="1";start.step="1";start.classList.add("ann-index");
      const syncStart=()=>{const n=Math.floor(Number(start.value));cfg.startIndex=startOn.checked&&n>0?n:null;start.disabled=!startOn.checked;};
      const startOn=box("Use start index for "+s.name,false,()=>{syncStart();refresh("none","Start index changed. Update the change list to renumber.");});
      start.onchange=()=>{if(!(Number(start.value)>=1))start.value="1";syncStart();refresh("none","Start index changed. Update the change list to renumber.");};
      const suffix=K.field({label:"Designator suffix for "+s.name});suffix.classList.add("ann-suffix");suffix.maxLength=12;suffix.spellcheck=false;
      suffix.onchange=()=>{suffix.value=suffix.value.replace(/[\s?]/g,"");cfg.suffix=suffix.value;refresh("none","Suffix changed. Update the change list to renumber.");};
      const count=s.items.filter(i=>i.kind==="part").length;
      const cells=[node("td"),node("td",s.name+" · "+count+" part"+(count===1?"":"s")),node("td"),node("td"),node("td")],startCell=node("span",null,"ann-index-cell");
      cells[0].append(on);cells[2].append(scope);startCell.append(startOn,start);cells[3].append(startCell);cells[4].append(suffix);tr.append(...cells);sb.append(tr);
    }
    const setAll=v=>()=>{for(const b of sb.querySelectorAll("tr td:first-child input")){b.checked=v;}for(const s of sheets)state.sheets[s.id].enabled=v;refresh("none");};

    // Back annotation.
    const backRow=K.checkbox("Update designators of linked board footprints",{checked:state.boardsOn,disabled:!boards.length,
      onChange:v=>{state.boardsOn=v;boardSelect.disabled=!v;render();}});
    const boardSelect=K.select([...(boards.length>1?[["*","All boards"]]:[]),...boards.map(b=>[b.id,b.name])],{value:boards.length>1?"*":boards[0]?.id||"",label:"Board to back-annotate",
      disabled:!boards.length,onChange:v=>{state.board=v;render();}});
    state.board=boardSelect.value||"*";
    const boardRow=K.propRow("Board",boardSelect,{help:" "}),backNote=boardRow.querySelector(".ui-prop-help");

    const rail=node("div",null,"ui-workspace-controls");
    rail.append(
      K.section("Order of processing",{},order),
      K.section("Matching options",{},K.propRow("Packages",matchSelect,{help:multi?"Places unnumbered units into existing packages that still have free units.":"No multi-part components in this project. Each part gets its own designator."})),
      K.section("Sheets to annotate",{actions:[quiet("All on",setAll(true)),quiet("All off",setAll(false))]},sheetTable),
      K.section("Back annotation",{},K.propRow("",backRow),boardRow));

    // Proposed changes.
    const table=node("table",null,"ui-table ann-changes-table"),thr=node("tr"),body=node("tbody");
    for(const [t,title] of [["Lock","Locked designators are never changed"],["Current"],["Proposed"],["Location of part"]]){const c=node("th",t);if(title)c.title=title;thr.append(c);}
    const th=node("thead");th.append(thr);table.append(th,body);
    const issueBox=node("div");
    const stage=node("div",null,"ui-workspace-stage");
    stage.append(K.section("Proposed changes",{actions:[
      quiet("Update change list",()=>refresh("update"),"Number every designator that still contains ?, keeping the others."),
      quiet("Reset all",()=>refresh("reset-all"),"Propose ? for every unlocked designator in scope."),
      quiet("Reset duplicates",()=>refresh("reset-duplicates"),"Propose ? for designators that duplicate another part.")]},table,issueBox));
    const split=node("div",null,"ui-split-workspace ann-split");split.append(rail,stage);

    const accept={label:"Annotate",role:"primary",default:false,run:()=>{acceptChanges();return false;}};
    const eco={label:"Review board ECO…",role:"utility",
      title:"Engineering change order (ECO): the list of changes to apply to the board. Compares linked schematic parts with the board and applies the differences.",
      run:()=>{const target=ctx.project.documents.find(b=>b.id===state.board)||A.currentBoard(ctx.project,ctx.doc);queueMicrotask(()=>Promise.resolve(WaffleECOView.open({...ctx,doc:target})).catch(e=>ctx.info?.(e.message)));}};
    const actions=[...(globalThis.WaffleECOView&&boards.length?[eco]:[]),{label:"Close",role:"dismiss"},accept];
    const dialog=WaffleShell.dialog({title:"Annotate schematics",size:"large",labelWidth:120,body:[split],actions,initialFocus:order.querySelector("select")});
    const say=text=>dialog.update({status:text});

    const NO_ROWS="No parts in the selected sheets and scope.";
    let result=null,job=null,known=ctx.revision?.(),counts="";
    const stale=()=>ctx.isCurrent?.()===false;
    // Undo or edits elsewhere change the project behind the dialog.
    const moved=()=>ctx.revision&&ctx.revision()!==known;
    function options(action){
      return {order:state.order,matching:state.matching,action,sheets:state.sheets,proposed:state.proposed,locks:state.locks,selected};
    }
    // The footer status shows the counts, or why there is nothing to accept and what makes work; a message about the
    // last step takes its place until the next refresh.
    function nothingToDo(pendingCount){
      if(!result.rows.length)return NO_ROWS;
      // The duplicates of the whole project, and the listed parts among them; those left are on sheets or parts out of the run.
      const twice=result.duplicates.length,wrong=result.rows.filter(r=>r.duplicate||pending(r.proposed)),free=wrong.some(r=>r.duplicate&&!r.locked);
      if(!pendingCount&&!free)return wrong.length?"The parts to renumber are locked. Clear a lock to change them.":
        twice?"The duplicates are on sheets or parts left out. Include them under Sheets to annotate.":"Every part in the list is numbered. There is nothing to change.";
      return [pendingCount&&pendingCount+" unannotated",twice&&twice+" duplicated"].filter(Boolean).join(" · ")+". Press "+(free?"Reset duplicates, then ":"")+"Update change list.";
    }
    function refresh(action,text=""){
      message=text;known=ctx.revision?.();
      try{
        result=plan(ctx.project,options(action));
        state.proposed=result.proposed;
      }catch(e){message=e.message;}
      render();
    }
    function render(){
      if(!result)return;
      const frag=document.createDocumentFragment();
      for(const r of result.rows){
        const tr=node("tr");
        const lock=box("Lock "+r.current,r.locked,()=>{state.locks[r.id]=lock.checked;if(lock.checked)delete state.proposed[r.id];refresh("none",lock.checked?r.current+" locked.":r.current+" unlocked.");});
        const u=unitLetter(r.unit),current=r.current+(u?" "+u:""),proposed=r.proposed+(u?" "+u:"");
        const cells=[node("td",null,"ann-lock"),node("td",current),node("td",r.changed?null:proposed),node("td",r.sheetName)];
        cells[0].append(lock);
        if(r.changed)cells[2].append(K.diff(current,proposed));
        if(r.duplicate){cells[2].dataset.state="error";cells[2].title="Duplicate designator";}
        tr.append(...cells);frag.append(tr);
      }
      body.replaceChildren(frag);
      if(!result.rows.length){const tr=node("tr"),td=node("td");td.colSpan=4;td.append(K.empty({text:NO_ROWS}));tr.append(td);body.append(tr);}
      const pendingCount=result.rows.filter(r=>!r.locked&&pending(r.proposed)).length;
      const lockCount=result.rows.filter(r=>r.locked).length;
      counts=plural(result.rows.length, "part")+" · "+result.changes.length+" to change"+(lockCount?" · "+lockCount+" locked":"")+
        (pendingCount?" · "+pendingCount+" unannotated":"")+(result.duplicates.length?" · "+result.duplicates.length+" duplicated":"");
      job=null;let boardIssues=[];
      try{
        job=prepare(ctx.project,result,{locks:state.locks,boards:state.boardsOn&&boards.length?state.board:null});
        boardIssues=job.issues;
      }catch(e){message=e.message;}
      if(!boards.length)backNote.textContent="This project has no board layout.";
      else if(!state.boardsOn)backNote.textContent="Board footprints keep their designators. Use Review board ECO… later to compare.";
      else backNote.textContent=job?(job.board.length?job.board.length+" linked footprint"+(job.board.length===1?"":"s")+" will be renamed in the same undo step.":"No linked footprints need renaming."):"";
      const issues=[...result.issues,...boardIssues];
      issueBox.replaceChildren();
      if(issues.length){const ul=node("ul",null,"ann-issues");for(const m of issues)ul.append(node("li",m));issueBox.append(K.section(issues.length+" note"+(issues.length===1?"":"s"),{collapsible:true,open:false},ul));}
      const work=job?job.schematic.length+job.locks:0;
      if(stale())message="The project changed outside this dialog. Close and reopen Annotate schematics.";
      if(!work)counts=nothingToDo(pendingCount);
      say(message||counts);
      accept.button.disabled=!job||!work||stale();
      accept.button.title=job&&work?job.schematic.length+" schematic"+(job.board.length?" and "+job.board.length+" board":"")+(job.schematic.length+job.board.length===1?" designator change":" designator changes")+". ECO = engineering change order: the same renaming is recorded as a list of changes for the board, so the board can follow.":counts;
    }
    function acceptChanges(){
      if(!job)return;
      if(stale()){say("The project changed outside this dialog. Close and reopen Annotate schematics.");accept.button.disabled=true;return;}
      if(moved()){
        // What is accepted is what was on show: changes the edit elsewhere made different are shown first.
        const shown=JSON.stringify(result.rows);
        refresh("none");
        if(JSON.stringify(result.rows)!==shown){say("The project changed. Review the changes again.");return;}
        if(!job)return;
      }
      try{
        const fresh=prepare(ctx.project,result,{locks:state.locks,boards:state.boardsOn&&boards.length?state.board:null});
        let done;const touched=[];
        Waffle.editOrThrow(ctx,()=>{done=fresh.execute(touched);},undefined,()=>touched);
        known=ctx.revision?.();
        const parts=[done.schematic+" schematic designator"+(done.schematic===1?"":"s")];
        if(done.board)parts.push(done.board+" board designator"+(done.board===1?"":"s"));
        if(done.locks)parts.push(done.locks+" lock"+(done.locks===1?"":"s"));
        const text="Updated "+parts.join(", ")+". Undo reverts the whole annotation.";
        ctx.info(text);
        state.proposed={};state.locks={};
        refresh("none",text);
      }catch(e){say(e.message);}
    }
    refresh("none");
    return dialog;
  }
  function run(ctx,mode){
    const spec={
      quiet:{action:"update",boards:"*",label:"Annotate schematics quietly"},
      force:{action:"annotate",boards:"*",label:"Force annotate all schematics"},
      reset:{action:"reset-all",boards:null,label:"Reset schematic designators"}
    }[mode];
    if(!spec)throw Error("Unknown annotation mode: "+mode);
    const project=ctx.project,sheets=project.documents.filter(d=>d.kind==="schematic");
    const notify=(msg,kind="info")=>{ctx.info?.(msg);globalThis.WaffleToast?.show(msg,{kind});};
    if(!sheets.some(s=>s.items.some(i=>i.kind==="part"))){
      notify("There are no schematic components to annotate.","info");
      return {schematic:0,board:0,locks:0,issues:[]};
    }
    const saved=mode==="reset"?{}:remember.get();
    const order=ORDERS.some(o=>o.key===saved.order)?saved.order:"up-across";
    const matching=MATCHING.some(m=>m.key===saved.matching)?saved.matching:"none";
    const result=plan(project,{order,matching,action:spec.action});
    const emitRan=()=>{
      if((mode==="quiet"||mode==="force")&&typeof document!=="undefined"&&typeof CustomEvent==="function"){
        document.dispatchEvent(new CustomEvent("atrium-annotate",{detail:{mode}}));
      }
    };
    if(!result.changes.length){
      if(mode==="quiet"){
        if(result.duplicates.length)notify("All designators are numbered, but duplicates remain: "+result.duplicates.join(", ")+".","warn");
        else if(result.rows.some(r=>r.locked&&pending(r.current)))notify("No unlocked unannotated designators to update.","info");
        else notify("All schematic designators are already annotated.","info");
      }else if(mode==="force"){
        if(result.duplicates.length)notify("No unlocked designators changed, but duplicates remain: "+result.duplicates.join(", ")+".","warn");
        else if(result.rows.length&&result.rows.every(r=>r.locked))notify("All schematic designators are locked.","info");
        else notify("All schematic designators are already in order.","info");
      }else{
        if(result.rows.length&&result.rows.every(r=>r.locked))notify("No unlocked schematic designators to reset.","info");
        else notify("All unlocked schematic designators are already reset.","info");
      }
      emitRan();
      return {schematic:0,board:0,locks:0,issues:result.issues};
    }
    const fresh=prepare(project,result,{boards:spec.boards});
    const touchedDocs=[...new Set([...fresh.schematic.map(c=>c.sheet),...fresh.board.map(r=>r.board)].filter(Boolean))];
    let counts=null;
    const touched=[];
    if(ctx.edit(()=>{counts=fresh.execute(touched);},spec.label,()=>touched,{documents:touchedDocs})===false){
      return {schematic:0,board:0,locks:0,issues:[],aborted:true};
    }
    if(!counts)return {schematic:0,board:0,locks:0,issues:[]};
    const warnIssues=mode==="reset"?[]:[...result.issues,...fresh.issues];
    const parts=[];
    if(mode==="reset"){
      parts.push("Reset "+plural(counts.schematic,"schematic designator")+" to ?");
      if(project.documents.some(d=>d.kind==="pcb"))parts.push("board footprints unchanged");
    }else{
      const verb=mode==="force"?"Force-annotated ":"Annotated ";
      parts.push(verb+plural(counts.schematic,"schematic designator"));
      if(counts.board)parts.push("updated "+plural(counts.board,"board footprint"));
    }
    let message=parts.join(", ")+".";
    if(warnIssues.length)message+=" "+plural(warnIssues.length,"note")+" ("+warnIssues[0]+")";
    message+=" Undo reverts.";
    notify(message,warnIssues.length?"warn":"ok");
    emitRan();
    return {...counts,issues:warnIssues};
  }
  function captureRefDocs(project){
    const map=new Map();
    for(const d of project.documents||[])if(d.kind==="schematic"||d.kind==="pcb")for(const i of d.items||[])if(i.kind==="part"&&i.ref){
      const k=String(i.ref).toLowerCase();
      if(!map.has(k))map.set(k,new Set());
      map.get(k).add(d.id);
    }
    return map;
  }
  function rewriteProjectMentions(project,renames,preOldRefDocs){
    const byDoc=new Map(),globalMap=new Map(),changedDocsByOld=new Map(),allParts=new Map();
    const oldRefDocs=preOldRefDocs||captureRefDocs(project);
    for(const d of project.documents||[])if(d.kind==="schematic"||d.kind==="pcb")for(const i of d.items||[])if(i.kind==="part")allParts.set(i.id,i);
    for(const {docId,oldRef,newRef} of renames||[]){
      if(!oldRef||!newRef||oldRef===newRef)continue;
      const k=String(oldRef).toLowerCase();
      if(docId){
        if(!byDoc.has(docId))byDoc.set(docId,new Map());
        byDoc.get(docId).set(k,newRef);
        if(!changedDocsByOld.has(k))changedDocsByOld.set(k,new Set());
        changedDocsByOld.get(k).add(docId);
      }
      if(!globalMap.has(k))globalMap.set(k,newRef);
      else if(globalMap.get(k)!==newRef)globalMap.set(k,null);
    }
    for(const [k,val] of globalMap){
      if(!val)continue;
      const owners=oldRefDocs.get(k),changed=changedDocsByOld.get(k);
      if(owners&&(!changed||[...owners].some(id=>!changed.has(id))))globalMap.set(k,null);
    }
    if(!globalMap.size&&!byDoc.size)return;
    const MP=globalThis.WaffleMentionsParse;
    const rx=MP ? MP.MENTION : /(^|[^\w@])@(?:"([^"\n\r]{1,80})"|([\p{L}\p{N}][\p{L}\p{N}._-]{0,39}))/gu;
    const fmt=name=>MP ? MP.formatMention(name) : (/^[\p{L}\p{N}](?:[\p{L}\p{N}._-]{0,38}[\p{L}\p{N}])?$/u.test(name) ? "@"+name : '@"'+name+'"');
    const lookupRename=(docId,token)=>{
      const k=token.toLowerCase();
      if(docId){
        const local=byDoc.get(docId);
        if(local?.has(k))return local.get(k);
        if(oldRefDocs.get(k)?.has(docId))return null;
      }
      return globalMap.get(k)||null;
    };
    const rewrite=(text,docId)=>{
      if(typeof text!=="string"||!text.includes("@"))return text;
      return text.replace(rx,(full,pre,quoted,raw)=>{
        const token=quoted!=null?quoted.trim():raw.replace(/[._-]+$/,""),suffix=quoted!=null?"":raw.slice(token.length);
        const direct=lookupRename(docId,token);
        if(direct)return pre+fmt(direct)+suffix;
        const dot=token.lastIndexOf(".");
        if(dot>0){const head=token.slice(0,dot),rest=token.slice(dot),mapped=lookupRename(docId,head);if(mapped)return pre+fmt(mapped+rest)+suffix;}
        return full;
      });
    };
    let reviewTouched=false;
    const touchedByDoc=new Map();
    const markDocItem=(doc,item)=>{let s=touchedByDoc.get(doc);if(!s){s=new Set();touchedByDoc.set(doc,s);}s.add(item);};
    const recs=project.review?.records;
    if(recs)for(const rec of Object.values(recs)){
      if(!rec||typeof rec.text!=="string")continue;
      const docId=rec.doc??(rec.type==="reply"?recs[rec.thread]?.doc:null);
      const next=rewrite(rec.text,docId);
      if(next!==rec.text){rec.text=next;reviewTouched=true;}
    }
    for(const d of project.documents||[])for(const it of d.items||[]){
      let itemChanged=false;
      if(it?.widget?.type==="todo")for(const row of it.widget.state?.rows||[]){const next=rewrite(row?.text,d.id);if(next!==row.text){row.text=next;itemChanged=true;}}
      if(it?.richText?.blocks){
        let touched=false;
        for(const block of it.richText.blocks)for(const run of block?.runs||[]){
          if(run?.type!=="field"||run.binding?.scope!=="item"||!run.binding.itemId||typeof run.expression!=="string"||!run.expression.startsWith("@"))continue;
          const part=allParts.get(run.binding.itemId);
          if(!part||(run.binding.field!=="designator"&&run.binding.field!=="pin"))continue;
          const nextExpr="@"+part.ref+(run.binding.field==="pin"&&run.binding.pin!=null?"."+run.binding.pin:"");
          if(nextExpr!==run.expression){run.expression=nextExpr;touched=true;}
        }
        if(touched||(typeof it.text==="string"&&it.text.includes("@"))){
          const prevText=it.text;
          if(globalThis.WaffleNotebook?.bodyText)it.text=globalThis.WaffleNotebook.bodyText(it.richText,null,null,{},true).text;
          else if(typeof it.text==="string")it.text=rewrite(it.text,d.id);
          if(touched||it.text!==prevText)itemChanged=true;
        }
      }
      if(itemChanged)markDocItem(d,it);
    }
    return {review:reviewTouched,byDoc:touchedByDoc};
  }
  const workflows={
    "annotate-quiet":{open:c=>run(c,"quiet")},
    "annotate-force":{open:c=>run(c,"force")},
    "annotate-reset":{open:c=>run(c,"reset")}
  };
  return {ORDERS,MATCHING,SCOPES,plan,prepare,apply,backAnnotation,prefixOf,location,regions,orderRow,captureRefDocs,rewriteMentions:rewriteProjectMentions,open,run,workflows};
})();
