"use strict";
// Paint only a prepared view. Solver, field and extension work starts outside the canvas frame.
globalThis.WaffleSheetWidgetRuntime = (() => {
  const G=globalThis,W=G.WaffleSheetWidgets;
  if (!G.WaffleSlots && typeof importScripts !== "function" && typeof require === "function") {
    require("../../kernel/slots/slot-registry.js");
  }
  function ensureStandardWidgetProvider() {
    const S = G.WaffleSlots;
    if (!S?.register || !S?.providers) return;
    if (S.providers("notebook.widget").some(p => p.id === "waffle.widgets.standard")) return;
    S.register({
      id: "waffle.widgets.standard",
      slot: "notebook.widget",
      packageId: "waffle.widgets",
      name: "Standard Sheet Widgets",
      standard: true,
      priority: 0,
      impl: {
        render(_input, ctx) {
          return W.view(ctx.project, ctx.doc, ctx.item, ctx.viewContext);
        },
        onEvent() { return null; },
      },
    });
  }
  ensureStandardWidgetProvider();
  const tableInputs=new WeakMap(), interactions=new WeakMap();
  let projects=new WeakMap(), colours=null;
  const optional=name=>G[name]?Promise.resolve(G[name]):G.WaffleLazy?.modules().includes(name)?G.WaffleLazy.need(name):Promise.resolve(null);
  function storage(project) {
    let state=projects.get(project);
    if (!state) {state={views:new Map(),sweeps:new Map()};projects.set(project,state);}
    return state;
  }
  function theme() {
    if (colours) return colours;
    if (typeof document==="undefined") return {};
    const style=getComputedStyle(document.documentElement),get=k=>style.getPropertyValue("--"+k).trim();
    colours={paper:get("field"),ink:get("ink"),line:get("line-strong"),muted:get("muted"),accent:get("accent"),warning:get("warning"),broken:get("danger")};
    return Object.fromEntries(Object.entries(colours).filter(([,v])=>v));
  }
  function invalidate() {projects=new WeakMap();colours=null;G.WaffleNavHost?.invalidate?.();}
  const current=(h,p,rev)=>!h || h.project()===p && h.revision()===rev;
  function calculationInputs(item) {
    const s=item.widget.state;
    if (item.widget.type.startsWith("ext.")) return G.WaffleExtensionWidgetDeclarations?.inputs(item.widget.type) || [];
    if (item.widget.type==="power-budget") return s.sources.map(r=>r.input);
    if (item.widget.type==="table" && s.tableVersion===1) {
      let inputs=tableInputs.get(s.cells);
      if(!inputs){
        inputs=[];
        for(const {content} of s.cells)if(content?.kind==="field" || content?.kind==="calculation")inputs.push(content);
        tableInputs.set(s.cells,inputs);
      }
      return inputs;
    }
    if (item.widget.type==="table") return s.rows.flatMap(r=>s.columns.map(c=>r[W.keyFor(c.id)]));
    return [];
  }
  async function sweep(project,item,ctx) {
    const b=item.widget.state,rev=ctx.revision;
    if (!b.probe || !ctx.host || !current(ctx.host,project,rev)) return null;
    const bench=b.bench ? project.simulation?.benches?.find(x=>x.id===b.bench) : null;
    if (b.bench && !bench) throw Error("SPICE bench unavailable.");
    const analysis=bench?.analyses?.find(a=>(a.type || a.kind)==="ac") || {type:"ac",sweep:"dec",points:20,fstart:10,fstop:1e6};
    const opts={...(bench?{bench:bench.id}:{}),engine:"builtin",analysis,probes:[b.probe]};
    const key=JSON.stringify([ctx.revision,opts]), cache=storage(project).sweeps;
    if (!cache.has(key)) {
      const promise=optional("WaffleExtensions").then(api=>{
        if (!current(ctx.host,project,rev)) return null;
        if (!api?.list().some(e=>e.id==="waffle.spice" && e.origin==="builtin" && e.enabled)) throw Error("SPICE extension unavailable.");
        return api.execute("spice.simulate",opts);
      });
      cache.set(key,promise);if (cache.size>32) cache.delete(cache.keys().next().value);
    }
    const response=await cache.get(key);
    return response && W.bodeResult(response,b.probe,b.channel || "both");
  }
  async function prepare(project,doc,item,context={}) {
    const ctx={...context},type=item.widget.type;
    const external=type.startsWith("ext.");
    if (type==="table" && item.widget.state.tableVersion===1) {
      if (G.WafflePrefs && G.WafflePrefs.get("butter.tables") !== true) return W.storedFallback(item);
      await Promise.all([optional("WaffleTableVisual"), optional("WaffleTableData")]);
      if(item.widget.state.query) {
        const api=await optional("WaffleTableQuery"),prior=item.widget.state,host=ctx.host,revision=ctx.revision;
        const here=()=>!host || host.project()===project && host.revision()===revision && doc.items.includes(item) && item.widget.state===prior;
        const live=host && ctx.purpose==="screen" && !ctx.authority;
        const result=api && await (live ? api.projected(prior,{project,host,revision}) :
          api.refresh(prior,{project,revision,defs:ctx.defs,authority:ctx.authority,signal:ctx.signal,isCurrent:here}));
        if(!here())return null;
        if(!result?.complete){
          const message=result?.diagnostic?.message || "Query unavailable";
          if(ctx.authority)return {title:"Query table",width:item.w,height:item.h,rows:[{cells:[{text:message,token:"broken"}]}],
            fallback:{type:"text",text:message}};
          ctx.queryDiagnostic=message;
        } else if(prior!==result.state) {
          item={...item,widget:{...item.widget,state:result.state}};
        }
      }
      const kinds=G.WaffleTableData?.contentKinds?.(item.widget.state);
      if(kinds?.has("math"))await optional("WaffleMath");
      if(kinds?.has("rich"))await optional("WaffleRichText");
      if(kinds?.has("image"))await optional("WaffleNotebookImages");
    }
    if (external && !G.WaffleExtensionWidgetDeclarations) await optional("WaffleExtensions");
    if (type==="calculator") await optional("WaffleCalc");
    if (type==="todo") {
      await optional("WaffleMentions");
      if (item.widget.state.rows.some(r=>r.threadId)) await optional("WaffleReviewComments");
    }
    const fullTable=type==="table" && item.widget.state.tableVersion===1;
    const kinds=fullTable ? G.WaffleTableData?.contentKinds?.(item.widget.state) : null;
    const inputs=fullTable && !kinds?.has("field") && !kinds?.has("calculation") ? [] : calculationInputs(item).filter(Boolean);
    if (inputs.some(r=>r.kind==="field")) await Promise.all([!ctx.fields && optional("WaffleNoteFields"), !G.WaffleMentions && optional("WaffleMentions")].filter(Boolean));
    if (inputs.some(r=>r.kind==="calculation") && !ctx.calculation && !ctx.calculationRecords && !ctx.evaluations && ctx.revision!=null) {
      const calc=await optional("WaffleCalculations"),seen=new Map();
      for (const r of inputs.filter(x=>x.kind==="calculation")) {
        const opt={documentId:r.documentId,blockId:r.blockId,...(r.instanceId?{instanceId:r.instanceId}:{}),revision:ctx.revision},key=JSON.stringify(opt);
        if (!seen.has(key)) seen.set(key,calc?.evaluate(project,{...opt,...(ctx.host?{host:ctx.host}:{}),signal:ctx.signal}));
      }
      await Promise.all([...seen.values()]);
    }
    if (type==="bode" && !ctx.bode) {
      try {const plot=await sweep(project,item,ctx);ctx.bode=()=>plot;if (!plot) ctx.bodeStatus="No AC trace for this probe";}
      catch(e) {ctx.bodeStatus=e.message;}
    }
    const S = G.WaffleSlots;
    if (!S?.render) throw Error("WaffleSlots is unavailable for notebook.widget.");
    ensureStandardWidgetProvider();
    let providerId;
    if (!S.safeMode()) {
      const list = S.providers("notebook.widget");
      if (external && !ctx.extension && G.WaffleExtensionWidgetDeclarations?.allowed(type) && list.some(p => p.id === type)) {
        providerId = type;
      } else if (!external && list.some(p => p.id === type)) {
        providerId = type;
      }
    }
    if (external && !providerId) providerId = "waffle.widgets.standard";
    const rendered = await S.render(
      "notebook.widget",
      {type, state: item.widget.state, size: [item.w, item.h]},
      {...(providerId ? {providerId} : {}), context: {project, doc, item, viewContext: ctx}}
    );
    return rendered.view;
  }
  function preparedView(project,doc,item,revision) {
    if (item.widget.type.startsWith("ext.") && !G.WaffleExtensionWidgetDeclarations?.allowed(item.widget.type)) return null;
    const entry=storage(project).views.get(doc.id+"/"+item.id);
    return entry?.item===item && entry.revision===revision ? entry.view : null;
  }
  async function interact(host,doc,item,event) {
    const project=host.project(),revision=host.revision();
    if (host.doc()!==doc || !doc.items.includes(item)) return false;
    let queue=interactions.get(item);
    if(!queue || queue.host!==host || queue.doc!==doc || queue.project!==project || queue.revision!==revision){
      queue={host,doc,project,revision,pending:0,tail:Promise.resolve()};
      interactions.set(item,queue);
    }
    // One active interaction and up to twelve waiting, as at the extension host.
    if(queue.pending>=13)throw Error("Widget interaction queue full.");
    queue.pending++;
    const run=queue.tail.then(async()=>{
      const revision=queue.revision;
      const active=()=>current(host,project,revision) &&
        host.doc()===doc && doc.items.includes(item);
      if(!active())return false;
      const S = G.WaffleSlots;
      if (!S?.dispatchViewEvent) throw Error("WaffleSlots is unavailable for notebook.widget.");
      ensureStandardWidgetProvider();
      const safe = S.safeMode();
      if (item.widget.type?.startsWith("ext.") && (safe || !G.WaffleExtensionWidgetDeclarations?.allowed(item.widget.type))) return false;
      const match = S.providers("notebook.widget").find(p => p.id === item.widget.type && (!safe || p.standard));
      const ctx={host,revision,dark:document.documentElement.dataset.theme==="dark"};
      const nextState = await S.dispatchViewEvent(
        "notebook.widget",
        event,
        item.widget.state,
        {...(match ? {providerId: match.id} : {}), context: {project, doc, item, viewContext: ctx}}
      );
      if (!nextState || !active()) return false;
      if (JSON.stringify(nextState)===JSON.stringify(item.widget.state)) return false;
      const accepted=host.edit(()=>{item.widget.state=nextState;},"Update "+(item.text || "widget").split("\n")[0],[item]);
      if(accepted===false)return false;
      queue.revision=host.revision();
      return true;
    });
    const finished=()=>{
      if(--queue.pending===0 && interactions.get(item)===queue)interactions.delete(item);
    };
    queue.tail=run.then(finished,finished);
    return run;
  }
  const later=fn=>setTimeout(fn,0);
  function paint(ctx,item,opts) {
    const h=G.WaffleNavHost,doc=opts.doc,project=opts.project || h?.project?.();
    if (!doc || !project) return false;
    const revision=h?.project?.()===project?h.revision():null,cache=storage(project).views,key=doc.id+"/"+item.id;
    let entry=cache.get(key);
    if (entry?.revision!==revision || entry?.item!==item) {
      const state=item.widget.state;
      const previousView=item.widget.type==="table" && entry?.item===item && entry.state===state ?
        entry.view ?? entry.previousView : null;
      entry={item,state,revision,view:null,previousView};cache.set(key,entry);
      if (cache.size>1024) cache.delete(cache.keys().next().value);
      const rec=entry, update=async()=>{
        if (cache.get(key)!==rec || !current(h,project,revision)) return;
        if (G.WafflePower?.visible()===false) {cache.delete(key);return;}
        try {
          const v=await prepare(project,doc,item,{revision,host:h,defs:opts.defs,purpose:"screen",dark:document.documentElement.dataset.theme==="dark"});
          if (v===null) {setTimeout(update,260);return;}
          rec.view=v;
        } catch(e) {rec.view={title:item.text,width:item.w,height:item.h,rows:[{cells:[{text:e.message,token:"broken"}]}],fallback:item.widget.fallback};}
        // The retained schematic layer may still show the fallback painted before this view arrived.
        if (cache.get(key)===rec && current(h,project,revision)) h?.invalidateDocument?.(doc.id,true);
      };
      if(item.widget.type==="table" && item.widget.state.query && h?.stageEdit)h.stageEdit("idle",key,()=>update());
      else later(update);
    }
    if (item.widget.type?.startsWith("ext.") && !G.WaffleExtensionWidgetDeclarations?.allowed(item.widget.type)) {
      W.draw(ctx,W.storedFallback(item),{x:item.x,y:item.y,w:item.w,h:item.h,theme:theme(),assets:opts.assets,scale:opts.scale,viewport:opts.viewport});return true;
    }
    const view=entry.view ?? entry.previousView;
    if (!view) return false;
    W.draw(ctx,view,{x:item.x,y:item.y,w:item.w,h:item.h,theme:theme(),assets:opts.assets,scale:opts.scale,viewport:opts.viewport});return true;
  }
  function partIn(ctx) {
    const i=ctx.host.doc().items.find(i=>i.kind==="part" && ctx.selection.includes(i.id));
    return i?{docId:ctx.docId,itemId:i.id}:null;
  }
  function entries(ctx) {
    if (!ctx || ctx.surface || ctx.kind!=="schematic") return [];
    const available=[...Object.entries(W.types).map(([type,title])=>({type,title})),...(G.WaffleExtensionWidgetDeclarations?.entries() || [])];
    return available.map(({type,title})=>({key:"widget:"+type,kind:"insert",label:title,detail:"Sheet widget",group:"Widgets",keywords:"notebook widget "+type,
      ...(type==="todo"?{inline:G.WaffleWidgetCatalogue.todoAliases}:{}),preview:async r=>{
        const directTable=type==="table" && G.WafflePrefs?.get("butter.tables")===true;
        const [ext,T]=await Promise.all([
          type.startsWith("ext.")?optional("WaffleExtensionWidgets"):null,
          directTable?Promise.all([optional("WaffleTableData"),optional("WaffleTableVisual")]).then(([data])=>data):null
        ]);
        let w=ext?ext.make(type,[0,0]):W.make(type,[0,0],{argument:r.argument || "",part:partIn(ctx)});
        if (T) w=T.upgrade(w);
        return {kind:"widget",title,scene:W.view(ctx.host.project(),ctx.host.doc(),w,{defs:ctx.host.defs(),revision:ctx.host.revision()})};
      },run:async r=>{
        const c=r.context,h=c.host,d=h.doc(),project=h.project();
        const directTable=type==="table" && G.WafflePrefs?.get("butter.tables")===true;
        const [ext,T]=await Promise.all([
          type.startsWith("ext.")?optional("WaffleExtensionWidgets"):null,
          directTable?optional("WaffleTableData"):null
        ]);
        if (h.project()!==project || h.doc()!==d || d.id!==c.docId || d.kind!=="schematic" || c.surface || r.signal?.aborted)
          throw Error("The sheet changed. Open the palette again.");
        const at=h.snapAt?.(c.point) || c.point;
        let i=ext?ext.make(type,at):W.make(type,at,{argument:r.argument || "",part:partIn(c)});
        if (T) i=T.upgrade(i);
        h.edit(()=>d.items.push(i),"Place "+title,[i]);h.setTool("select");h.select([i.id]);h.canvas()?.focus();return i;
      }}));
  }
  function activateRow(h,doc,item,point,pointerType) {
    if (h?.tool?.()!=="select" || !W.isWidget(item) || !doc || !point) return false;
    const markup=G.WaffleMarkup, kind=markup?.kind(item);
    if (kind && !markup.policy(doc).hit({kind,id:item.id})) return false;
    const x=point[0]-item.x,y=point[1]-item.y;
    if (x<0 || x>item.w || y<5.2 || y>=item.h) return false;
    const index=Math.floor((y-5.2)/3.05),project=h.project();
    if (item.widget.type==="todo") {
      const r=item.widget.state.rows[index];
      if (!r) return false;
      if (x<=3.6) {
        const done=W.checked(project,r);
        if (done===null) return false;
        h.edit(()=>W.setDone(project,item,r.id,!done),"Check to-do",r.threadId?undefined:[item]);return true;
      }
      const M=G.WaffleMentions;
      let picked=null, first=null;
      if (M) {
        const viewRow=preparedView(project,doc,item,h.revision())?.rows[index] || W.view(project,doc,item,{host:h,mentions:M}).rows[index];
        const spans=viewRow?.cells?.[0]?.spans;
        if (spans?.length && typeof document!=="undefined") {
          const mctx=document.createElement("canvas").getContext?.("2d");
          if (mctx) mctx.font="1.65px system-ui";
          const mark=viewRow.checked==null?"":viewRow.checked?"☑ ":"☐ ";
          const widthOf=s=>mctx ? mctx.measureText(s).width : s.length*1.65*.55;
          let dx=1.35 + (mark ? widthOf(mark) : 0);
          for (const sp of spans) {
            const w=widthOf(sp.text);
            if (sp.target) {
              first ||= sp.target;
              if (x>=dx && x<=dx+w) { picked=sp.target; break; }
            }
            dx+=w;
          }
        }
        if (!first) for (const seg of M.segments(r.text)) {
          if (!seg.mention) continue;
          first=M.resolveTarget(project,doc,seg.mention,h);
          if (first) break;
        }
      }
      const target=picked || first || (r.link?.docId && r.link?.itemId ? {kind:"item",docId:r.link.docId,itemId:r.link.itemId} : null);
      if (target) {
        if (M) M.jump(h,target);
        else if (target.docId && target.itemId) {
          if (h.currentId?.()!==target.docId) h.selectDocument?.(target.docId);
          h.select?.([target.itemId]);
          optional("WaffleMentions").then(m=>m?.jump?.(h,target));
        }
        return true;
      }
      return false;
    }
    if (item.widget.type==="link" && index===0 && W.safeURL(item.widget.state.url)) {
      try {Promise.resolve(W.openURL(item.widget.state.url)).catch(error=>h.info?.(error.message));}
      catch(error) {h.info?.(error.message);}
      return true;
    }
    if (item.widget.type.startsWith("ext.")) {
      const row=preparedView(project,doc,item,h.revision())?.rows[index];
      if (row?.action) {
        interact(h,doc,item,{type:["touch","pen"].includes(pointerType)?"touch":"activate",action:row.action}).catch(error=>h.info?.(error.message));return true;
      }
    }
    return false;
  }
  if (typeof window!=="undefined") {
    window.addEventListener("atrium-theme",invalidate);
    let start=null;
    document.addEventListener("pointerdown",e=>{start=e.button===0 && e.target.tagName==="CANVAS"?[e.clientX,e.clientY,e.target,e.pointerType]:null;},true);
    document.addEventListener("pointercancel",()=>{start=null;},true);
    document.addEventListener("waffle-canvas-tap",e=>{
      const d=e.detail,h=G.WaffleNavHost;
      if (!e.defaultPrevented && d?.docId===h?.currentId?.() && activateRow(h,h.doc(),d.item,d.point,d.pointerType)) {
        start=null;e.preventDefault();
      }
    },true);
    document.addEventListener("click",e=>{
      const at=start;start=null;
      if (!at || at[2]!==e.target || Math.hypot(e.clientX-at[0],e.clientY-at[1])>5 || e.detail>1 ||
        e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
      const h=G.WaffleNavHost,hit=h?.hit?.(e.target,e.clientX,e.clientY);
      activateRow(h,hit?.doc,hit?.item,hit?.point,at[3]);
    },true);
    document.addEventListener("keydown",e=>{
      if (e.key!=="Enter" || e.target.tagName!=="CANVAS" || e.altKey || e.shiftKey || e.ctrlKey || e.metaKey) return;
      const h=G.WaffleNavHost,ids=h?.selection?.(),item=ids?.length===1 && h.doc().items.find(i=>i.id===ids[0]);
      if(W.isWidget(item)) {e.preventDefault();optional("WaffleSheetWidgetEditor").then(ui=>ui?.open(item.id));}
    },true);
  }
  return Object.freeze({prepare,preparedView,interact,sweep,paint,theme,invalidate,entries});
})();
