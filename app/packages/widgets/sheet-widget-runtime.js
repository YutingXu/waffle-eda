"use strict";
// Paint only a prepared view. Solver, field and extension work starts outside the canvas frame.
globalThis.WaffleSheetWidgetRuntime = (() => {
  const G=globalThis,W=G.WaffleSheetWidgets;
  const tableInputs=new WeakMap(), interactions=new WeakMap();
  let projects=new WeakMap(), colours=null, uiColours=null;
  const optional=name=>G[name]?Promise.resolve(G[name]):G.WaffleLazy?.modules().includes(name)?G.WaffleLazy.need(name):Promise.resolve(null);
  function storage(project) {
    let state=projects.get(project);
    if (!state) {state={views:new Map(),sweeps:new Map()};projects.set(project,state);}
    return state;
  }
  function darkSheet() {
    const paper=G.WaffleSchAppearance?.paper || G.WaffleTheme?.canvasPalette?.("sch")?.paper || "#fffcf8";
    const m=/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(paper).trim());
    if (m) {
      const h=m[1].length===3?m[1].replace(/./g,c=>c+c):m[1];
      const rgb=[0,2,4].map(n=>parseInt(h.slice(n,n+2),16));
      return .213*rgb[0]+.715*rgb[1]+.072*rgb[2]<120;
    }
    return false;
  }
  function checkInk(accent,fallback="#ffffff") {
    try { return G.WaffleTheme?.color?.bestInk?.(accent) || fallback; } catch { return fallback; }
  }
  function theme({surface="canvas"}={}) {
    if (typeof document==="undefined") return {};
    const style=getComputedStyle(document.documentElement),get=k=>style.getPropertyValue("--"+k).trim();
    const uiTheme=document.documentElement.dataset.theme, hc=uiTheme==="hc", uiDark=uiTheme==="dark" || hc;
    if (surface==="ui") {
      if (uiColours) return uiColours;
      const accent=get("accent") || (uiDark?"#0a84ff":"#1559a7");
      const accentText=get("accent-text") || accent;
      uiColours=Object.fromEntries(Object.entries({
        paper:hc?(get("field") || "#000000"):uiDark?"#252629":(get("field") || "#ffffff"),
        headerBg:hc?(get("panel-head") || "#121212"):uiDark?"#2c2d31":"#fafbfc",
        surface:get("panel"), subtle:hc?(get("raised") || "#2a2a2a"):uiDark?"#34363c":"#f1f4f8",
        ink:get("ink"), line:hc?(get("line-strong") || "#6fc3df"):uiDark?"rgba(255,255,255,0.12)":(get("line") || "#dce3ec"),
        lineStrong:get("line-strong"), muted:get("muted"),
        accent, accentText,
        onPrimary:hc?(get("on-accent") || "#000000"):checkInk(accent,get("on-accent") || "#ffffff"),
        success:get("success") || get("ok-ink"), warning:get("warning"), broken:get("danger"),
        shadow:uiDark?"rgba(0,0,0,0.34)":"rgba(15,23,42,0.10)",
        tintAccent:uiDark?"rgba(137,196,255,0.16)":"rgba(21,89,167,0.10)",
        tintSuccess:uiDark?"rgba(125,216,165,0.15)":"rgba(21,107,42,0.11)",
        tintWarning:uiDark?"rgba(240,196,106,0.16)":"rgba(154,91,0,0.12)",
        tintDanger:uiDark?"rgba(255,131,124,0.16)":"rgba(196,40,28,0.11)"
      }).filter(([,v])=>v));
      return uiColours;
    }
    if (colours) return colours;
    const dark=darkSheet();
    if (dark) {
      const accent=uiDark ? (get("accent") || "#0a84ff") : "#0a84ff";
      const accentText=uiDark ? (get("accent-text") || "#89c4ff") : "#89c4ff";
      colours={
        paper:hc?"#000000":"#252629", headerBg:hc?"#121212":"#2c2d31", surface:hc?"#000000":"#2a2b2f", subtle:hc?"#2a2a2a":"#34363c",
        ink:hc?"#ffffff":"#e8ecf1", muted:hc?"#dedede":"#a8b2be", line:hc?"#6fc3df":"rgba(255,255,255,0.14)", lineStrong:hc?"#8a8a8a":"#6c7684",
        accent, accentText, onPrimary:hc?"#000000":checkInk(accent,"#ffffff"),
        success:"#7dd8a5", warning:"#f0c46a", broken:"#ff837c",
        shadow:"rgba(0,0,0,0.36)",
        tintAccent:"rgba(137,196,255,0.16)", tintSuccess:"rgba(125,216,165,0.15)",
        tintWarning:"rgba(240,196,106,0.16)", tintDanger:"rgba(255,131,124,0.16)"
      };
    } else {
      const accent=!uiDark && get("accent") || "#1559a7";
      const accentText=!uiDark && (get("accent-text") || get("accent")) || "#1559a7";
      colours={
        paper:"#ffffff", headerBg:"#fafbfc", surface:"#f8fafc", subtle:"#f1f4f8",
        ink:"#1d2530", muted:"#5c6878", line:"#dce3ec", lineStrong:"#94a3b8",
        accent, accentText, onPrimary:checkInk(accent,"#ffffff"),
        success:"#156b2a", warning:"#9a5b00", broken:"#c4281c",
        shadow:"rgba(15,23,42,0.09)",
        tintAccent:"rgba(21,89,167,0.10)", tintSuccess:"rgba(21,107,42,0.11)",
        tintWarning:"rgba(154,91,0,0.12)", tintDanger:"rgba(196,40,28,0.11)"
      };
    }
    return colours;
  }
  function invalidate() {projects=new WeakMap();colours=null;uiColours=null;G.WaffleNavHost?.invalidate?.();}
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
      if (item.widget.state.rows.some(r=>r.threadId)) await optional("WaffleReviewCommentsUI");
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
    if (external && !ctx.extension && G.WaffleExtensionWidgetDeclarations?.allowed(type)) {
      const ext=await optional("WaffleExtensionWidgets");
      if (ext?.allowed(type)) {
        const result=await ext.request(project,doc,item,ctx);
        if (!result) return null;
        ctx.extension=()=>result.view;
      }
    }
    return W.view(project,doc,item,ctx);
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
      const ext=await optional("WaffleExtensionWidgets");
      if(!active())return false;
      const ctx={host,revision,dark:document.documentElement.dataset.theme==="dark"};
      const result=await ext?.request(project,doc,item,ctx,event);
      if (!result?.state || !active()) return false;
      if (JSON.stringify(result.state)===JSON.stringify(item.widget.state)) return false;
      const accepted=host.edit(()=>{item.widget.state=result.state;},"Update "+(item.text || "widget").split("\n")[0],[item]);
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
      if(item.widget.type==="table" && item.widget.state.query && h)WaffleFollow.stage("idle",key,()=>update());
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
    return available.map(({type,title})=>{
      const info=G.WaffleWidgetCatalogue.meta?.[type] || {icon:"widgets",detail:"Extension widget"};
      return {key:"widget:"+type,kind:"insert",label:title,detail:info.detail,icon:info.icon,group:"Widgets",keywords:"notebook widget "+type,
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
        const c=r.context,h=c.host,d=h.doc(),held=G.WaffleProjectSession.capture(h,{document:true});
        const directTable=type==="table" && G.WafflePrefs?.get("butter.tables")===true;
        const [ext,T]=await Promise.all([
          type.startsWith("ext.")?optional("WaffleExtensionWidgets"):null,
          directTable?optional("WaffleTableData"):null
        ]);
        if (!held() || d.id!==c.docId || d.kind!=="schematic" || c.surface || r.signal?.aborted)
          throw Error("The sheet changed. Open the palette again.");
        const at=h.snapAt?.(c.point) || c.point;
        let i=ext?ext.make(type,at):W.make(type,at,{argument:r.argument || "",part:partIn(c)});
        if (T) i=T.upgrade(i);
        if(h.edit(()=>d.items.push(i),"Place "+title,[i]) === false)return null;
        h.setTool("select");h.select([i.id]);h.canvas()?.focus();return i;
      }};
    });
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
        const rev=r.threadId && G.WaffleReviewComments, ctx=r.threadId?{author:G.WaffleReviewCommentsUI?.author?.()}:undefined;
        h.edit(()=>W.setDone(project,item,r.id,!done,ctx),"Check to-do",r.threadId?(rev?.REVIEW_TOUCHED || [{fields:["review"]}]):[item],r.threadId?(rev?.REVIEW_SCOPE || {documents:[],items:[]}):undefined);return true;
      }
      const M=G.WaffleMentions;
      let picked=null, first=null;
      if (M) {
        const viewRow=preparedView(project,doc,item,h.revision())?.rows[index] || W.view(project,doc,item,{host:h,mentions:M}).rows[index];
        const spans=viewRow?.cells?.[0]?.spans;
        let rightEdge=item.w-1.5;
        if (spans?.length && typeof document!=="undefined") {
          const mctx=document.createElement("canvas").getContext?.("2d");
          const pFont=1.18, measureP=s=>mctx?mctx.measureText(s).width:s.length*pFont*.54;
          const due=viewRow?.cells?.[2]?.text, assignee=viewRow?.cells?.[1]?.text;
          if (due && rightEdge>14) { if (mctx) mctx.font="400 "+pFont+"px system-ui"; rightEdge-=Math.min(item.w*.24,measureP(due))+.95; }
          if (assignee && rightEdge>14) { if (mctx) mctx.font="500 "+pFont+"px system-ui"; rightEdge-=Math.min(item.w*.26,measureP(assignee)+pFont*1.3)+.75; }
          if (mctx) mctx.font="1.6px system-ui";
          const widthOf=s=>mctx ? mctx.measureText(s).width : s.length*1.6*.54;
          let dx=4.0;
          if (x<=rightEdge) for (const sp of spans) {
            const w=widthOf(sp.text);
            if (sp.target) {
              first ||= sp.target;
              if (x>=dx-.3 && x<=Math.min(rightEdge,dx+w+.3)) { picked=sp.target; break; }
            }
            dx+=w;
          }
        }
        if (!first && x<=rightEdge) for (const seg of M.segments(r.text)) {
          if (!seg.mention) continue;
          first=M.resolveTarget(project,doc,seg.mention,h);
          if (first) break;
        }
      }
      const target=picked || first || (r.link?.docId && r.link?.itemId ? {kind:"item",docId:r.link.docId,itemId:r.link.itemId} : null);
      if (target && M) {
        M.jump(h,target);
        return true;
      }
      return false;
    }
    if (item.widget.type==="link" && (index===0 || index===1) && W.safeURL(item.widget.state.url)) {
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
    document.addEventListener("pointerdown",e=>{
      const h=G.WaffleNavHost;start=null;
      if(h && e.button===0 && e.target.tagName==="CANVAS" && !WaffleNavCommon.onGrip(h,e))start=[e.clientX,e.clientY,e.target,e.pointerType];
    },true);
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
      const h=G.WaffleNavHost;if(!h || h.panHeld())return;
      const hit=h.hit(e.target,e.clientX,e.clientY);
      activateRow(h,hit?.doc,hit?.item,hit?.point,at[3]);
    },true);
    document.addEventListener("keydown",e=>{
      if (e.key!=="Enter" || e.target.tagName!=="CANVAS" || e.altKey || e.shiftKey || e.ctrlKey || e.metaKey) return;
      const h=G.WaffleNavHost,ids=h?.selection?.(),item=ids?.length===1 && h.doc().items.find(i=>i.id===ids[0]);
      if(W.isWidget(item)) {
        e.preventDefault();
        const here=G.WaffleProjectSession.capture(h,{document:true});
        optional("WaffleSheetWidgetEditor").then(ui=>{
          if(here() && h.doc().items.includes(item))ui?.open(item.id,h);
        });
      }
    },true);
  }
  return Object.freeze({prepare,preparedView,interact,sweep,paint,theme,invalidate,entries});
})();
