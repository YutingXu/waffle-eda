"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// Compact, non-electrical sheet records. Canvas, print and accessibility consume the same bounded view.
// Values and checked states are derived at the supplied project revision. No computed value is saved.
globalThis.WaffleSheetWidgets = (() => {
  const G = globalThis;
  const {types,limits,isWidget,valid,validCell,stateOK,withinBytes,fallbackOK,keyFor}=G.WaffleWidgetCatalogue;
  const rowId = () => G.Waffle.id();
  function frozen(x) {
    if (x && typeof x === "object" && !Object.isFrozen(x)) {Object.values(x).forEach(frozen); Object.freeze(x);}
    return x;
  }
  const minSizes = Object.freeze({todo:[28,12],table:[28,12],"pin-map":[28,14],"power-budget":[34,14],bode:[30,18],calculator:[26,12],link:[24,10]});
  function size(type,w,h) {const range=G.WaffleExtensionWidgetDeclarations?.size?.(type), floor=minSizes[type] || [16,10];
    return [w,h].map((n,i)=>Math.max(range?.min[i] || floor[i],Math.min(range?.max[i] || limits.size,n)));}
  function copyFallback(f) {return {...f,...(f.assetRef?{assetRef:{...f.assetRef}}:{})};}
  function storedFallback(item) {
    const f=item.widget?.fallback || {type:"text",text:item.text || ""}, s=item.widget?.state, type=item.widget?.type || "";
    // With Tables turned off, a full table shows its authored cells read-only instead of its stored note.
    const cells=type==="table" && s?.tableVersion===1 ? G.WaffleTableData?.preview?.(s) : null;
    if (cells) {
      const width=Math.max(0,...cells.map(r=>r.length));
      return frozen({type,title:item.text || types.table,width:item.w,height:item.h,
        rows:cells.map((r,i)=>({...row(...r,...Array(width-r.length).fill("")),...(i<s.headerRows?{header:true}:{})})),
        useFallback:true,fallback:{type:"text",text:cells.map(r=>r.join("\t")).join("\n").slice(0,limits.chars)}});
    }
    return frozen({type,title:types[type] || "Widget",width:item.w,height:item.h,rows:[row(f.type==="image"?f.alt:f.text || "")],
      useFallback:true,fallback:copyFallback(f)});
  }
  function make(type, at, opts={}) {
    const fallback = {type:"text",text:types[type] || opts.title || type};
    const id = opts.makeId || rowId, cell = () => "c" + id().replace(/[^a-zA-Z0-9]/g,"").slice(0,32);
    let state;
    switch (type) {
      case "todo": state={rows:opts.argument?[{id:id(),text:opts.argument,done:false}]:[]}; break;
      case "table": {const cols = ["Item","Value"].map(title=>({id:cell(),title})); state={columns:cols,rows:[{id:id()}]}; break;}
      case "pin-map": state={part:opts.part || null}; break;
      case "power-budget": state={sources:[]}; break;
      case "bode": state={bench:"",probe:"",channel:"both"}; break;
      case "calculator": state={calculator:opts.calculator || "voltage_divider"}; break;
      case "link": state={url:"",caption:"Datasheet"}; break;
      default: state=opts.state || {};
    }
    const defaults={todo:[52,22],"pin-map":[52,26],"power-budget":[58,22],bode:[58,34],calculator:[48,20],link:[52,13.5]};
    const [dw,dh]=defaults[type] || [48,28];
    const item={id:id(),kind:"textframe",x:at[0],y:at[1],w:Math.min(limits.size,opts.w || dw),h:Math.min(limits.size,opts.h || dh),
      text:fallback.text,widget:{type,state,fallback:opts.fallback || fallback}};
    if (opts.fallback) item.text=opts.fallback.type==="image"?opts.fallback.alt:opts.fallback.text;
    if (type==="todo" && opts.argument) item.text+="\n☐ "+opts.argument;
    if (!valid(item)) throw Error("Invalid sheet widget.");
    return item;
  }
  const textCell = (s,token) => ({text:String(s ?? "").slice(0,2048),...(token?{token}:{})});
  const row = (...cells) => ({cells:cells.map(v=>typeof v === "object" ? v : textCell(v))});
  const stem = t => t.replace(/[ _-]/g,"").toLowerCase();
  function resolveCell(project,doc,cell,ctx) {
    if (!cell || cell.kind === "literal") return textCell(cell?.text || "");
    if (cell.kind === "field") {
      const result = (ctx.fields || G.WaffleNoteFields)?.resolve(project,doc,cell.expression,cell.binding,ctx);
      return textCell(result?.text || cell.expression,result?.broken || !result ? "broken" : undefined);
    }
    const q={documentId:cell.documentId,blockId:cell.blockId,...(cell.instanceId?{instanceId:cell.instanceId}:{}),revision:ctx.revision};
    const frozen=(ctx.calculationRecords || ctx.evaluations || ctx.perType?.get("calculation")?.evaluations)?.get?.(cell.blockId);
    const selected=cell.instanceId && frozen?.instances ? frozen.instances.find(r=>r.documentId===cell.documentId && r.instanceId===cell.instanceId) : frozen;
    const record=ctx.calculation ? ctx.calculation(q) : (selected && (!selected.documentId || selected.documentId===cell.documentId)?selected:null) ??
      (ctx.revision!=null ? G.WaffleCalculations?.peek?.(project,q) : null);
    const result = record?.result;
    return result?.ok ? {...textCell(result.display),quantity:result} : textCell(result?.diagnostic?.message || result?.error?.message || "Calculation unavailable","broken");
  }
  function checked(project,r,ctx={}) {
    if (!r.threadId) return r.done;
    const api=ctx.reviews || G.WaffleReviewComments;
    const t=api?api.thread(project,r.threadId):project.review?.records?.[r.threadId];
    return t ? t.status === "resolved" : null;
  }
  function todoCell(M,project,doc,text,ctx,resolve) {
    if (!M?.segments || !project) return textCell(text);
    const spans=[];
    for (const seg of M.segments(text)) {
      if (!seg.mention) { spans.push({text:seg.text}); continue; }
      const target=resolve ? resolve(seg.mention) : M.resolveTarget?.(project,doc,seg.mention,ctx.host);
      spans.push(target ? {text:seg.text,token:"accent",target} : {text:seg.text});
    }
    return spans.some(sp=>sp.target) ? {...textCell(text),spans} : textCell(text);
  }
  function todoRows(project,doc,s,ctx) {
    const M=ctx.mentions || G.WaffleMentions;
    let resolver;
    const resolve=M?.createResolver && project ? token=>(resolver ??= M.createResolver(project,doc,ctx.host))(token) : null;
    return s.rows.map(r=>{
      const done=checked(project,r,ctx), out=row(todoCell(M,project,doc,r.text,ctx,resolve),r.assignee || "",r.due || "");
      return {...out,id:r.id,checked:done,action:"toggle",...(done===null?{error:"Review thread unavailable"}:{}),...(r.link?{link:{...r.link}}:{})};
    });
  }
  function doneEdit(item,row) {
    if (!row?.threadId) return {touched:[item],scope:undefined,ctx:undefined};
    const rev=G.WaffleReviewComments;
    return {
      touched:rev?.REVIEW_TOUCHED || [{fields:["review"]}],
      scope:rev?.REVIEW_SCOPE || {documents:[],items:[]},
      ctx:{author:rev?.defaultAuthor?.()}
    };
  }
  function setDone(project,item,id,done,ctx={}) {
    const r=item.widget.state.rows.find(x=>x.id===id);
    if (!r) throw Error("Checklist row was removed.");
    if (r.threadId) {
      const api=ctx.reviews || G.WaffleReviewComments;
      if (!api?.thread(project,r.threadId)) throw Error("Review thread unavailable.");
      const author=ctx.author || api.defaultAuthor?.() || "Reviewer";
      api.setStatus(project,r.threadId,done?"resolved":"open",{author});
    } else r.done=!!done;
  }
  function tableRows(project,doc,s,ctx) {
    return [{...row(...s.columns.map(c=>c.title)),header:true},...s.rows.map(r=>({...row(...s.columns.map(c=>resolveCell(project,doc,r[keyFor(c.id)],ctx))),id:r.id}))];
  }
  const pinTypes=["Input","I/O","Output","Open collector","Passive","High impedance","Open emitter","Power"];
  function pinRows(project,s,ctx) {
    const d=project.documents.find(d=>d.id===s.part?.docId);
    const part=d?.items.find(i=>i.id===s.part?.itemId && i.kind==="part");
    if (!part) return [row(textCell(s.part?"Part unavailable":"Choose a part","broken"))];
    const def=(ctx.defs || new Map(project.library.map(x=>[x.id,x]))).get(part.def);
    return [{...row(part.ref,"Pin","Electrical type"),header:true},...G.Waffle.pins(part,def,"schematic").slice(0,limits.rows-1).map(p=>row(p.number,p.name || "",pinTypes[p.electrical] || p.type || ""))];
  }
  const factor = {"":1,m:1e-3,"µ":1e-6,"μ":1e-6,u:1e-6,n:1e-9,p:1e-12,k:1e3};
  function amps(c) {
    if (c.token === "broken") return null;
    if (c.quantity) return c.quantity.dimensions?.join(",")==="0,0,0,1,0,0,0" && Number.isFinite(c.quantity.value) && c.quantity.value>=0 ? c.quantity.value : null;
    const m=c.text.trim().match(/^([+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*([pmµμunk]?)A$/i);
    const n=m && Number(m[1])*factor[m[2]];
    return m && Number.isFinite(n) && n>=0 ? n : null;
  }
  const ampText=n => n < 1 ? +(n*1000).toPrecision(5)+" mA" : +n.toPrecision(5)+" A";
  function budget(project,doc,s,ctx) {
    const rails=new Map();
    function add(rail,use,c) {
      if (!rails.has(rail)) rails.set(rail,{load:0,ratings:[],missing:0});
      const a=rails.get(rail), n=amps(c);
      if (n==null) a.missing++;
      else if (use==="load") a.load+=n;
      else a.ratings.push(n);
    }
    for (const r of s.sources) add(r.rail || "Unassigned rail",r.use,resolveCell(project,doc,r.input,ctx));
    const defs=ctx.defs || new Map((project.library || []).map(d=>[d.id,d]));
    for (const it of doc.items) {
      if (it.kind!=="part") continue;
      const def=defs.get(it.def);
      const params=Object.fromEntries(Object.entries({...def?.parameters,...it.parameters}).map(([k,v])=>[stem(k),v?.value ?? v]));
      const rail=params.powerrail || params.supplyrail;
      if (!rail) continue;
      if (params.supplycurrent != null) add(String(rail),"load",textCell(params.supplycurrent));
      if (params.outputcurrentrating != null) add(String(rail),"rating",textCell(params.outputcurrentrating));
    }
    return [{...row("Rail","Load","Regulator rating","Status"),header:true},...Array.from(rails,([rail,b])=>{
      const rated=b.ratings.length===1 ? b.ratings[0] : null, over=rated!=null && b.load>rated;
      const status=[over?"Over rating":"",b.missing?b.missing+" unavailable":"",b.ratings.length>1?"Several regulator ratings":""].filter(Boolean).join(" · ") || (rated==null?"Unrated":"Within rating");
      return row(rail,ampText(b.load),rated==null?"—":ampText(rated),textCell(status,over?"warning":b.missing?"broken":undefined));
    })];
  }
  function calcRows(s,ctx) {
    const calc=ctx.calculators || G.WaffleCalc;
    if (!calc) return [row(textCell("Calculator unavailable","broken"))];
    const inputs={...s}; delete inputs.calculator;
    if (s.calculator==="rclc") inputs.l=0;
    try {return calc.calculate(s.calculator,inputs).rows.map(r=>row(r.label,r.text));}
    catch (e) {return [row(textCell(e.message,"broken"))];}
  }
  function safeURL(raw) {
    try {const u=new URL(raw); return ["https:","http:"].includes(u.protocol) && !u.username && !u.password ? u.href : null;} catch {return null;}
  }
  function openURL(url) {
    const href=safeURL(url);
    if (!href) throw Error("Enter an HTTP or HTTPS URL without credentials.");
    if (G.WaffleHost?.openURL) return G.WaffleHost.openURL(href);
    if (!G.WaffleHost && G.open) return G.open(href,"_blank","noopener,noreferrer");
    throw Error("Opening external links is unavailable in this host.");
  }
  function bodeResult(response,probe,channel="db") {
    if (channel==="both") {
      const magnitude=bodeResult(response,probe,"db"),phase=bodeResult(response,probe,"phase");
      return magnitude && phase ? {...magnitude,phase} : magnitude || phase;
    }
    const series=response?.signals?.[probe]?.[channel], x=response?.x;
    if (!Array.isArray(x) || !Array.isArray(series) || x.length!==series.length || x.length<2) return null;
    const points=[], xs=x.length-1, count=Math.min(x.length,limits.points);
    for (let i=0;i<count;i++) {
      const k=Math.round(i*xs/(count-1)), f=x[k], value=series[k];
      if (Number.isFinite(f) && f>0 && Number.isFinite(value)) points.push([f,value]);
    }
    return points.length>1 ? {points,xUnit:"Hz",yUnit:channel==="phase"?"°":"dB",xScale:"log"} : null;
  }
  function headerBadge(type,s,rows) {
    if (type==="todo") {
      const total=rows.length;
      if (!total) return null;
      const done=rows.filter(r=>r.checked===true).length;
      return {text:done+"/"+total,tone:done===total?"success":"muted"};
    }
    if (type==="pin-map") {
      const count=rows.length>1 ? rows.length-1 : 0, ref=rows[0]?.header ? rows[0].cells[0]?.text : "";
      const label=count ? (ref ? ref+" · " : "")+count+(count===1?" pin":" pins") : "";
      return label ? {text:label,tone:"muted"} : null;
    }
    if (type==="power-budget") {
      const data=rows.slice(1);
      if (!data.length) return null;
      if (data.some(r=>r.cells[3]?.token==="warning")) return {text:"Over rating",tone:"broken"};
      if (data.some(r=>r.cells[3]?.token==="broken")) return {text:"Incomplete",tone:"warning"};
      return {text:data.length+(data.length===1?" rail":" rails"),tone:"success"};
    }
    if (type==="calculator") {
      const preset=G.WaffleWidgetCatalogue.calculatorPresets.find(([id])=>id===s.calculator);
      return preset ? {text:preset[1],tone:"muted"} : null;
    }
    if (type==="bode") {
      return {text:s.channel==="db"?"dB":s.channel==="phase"?"Phase °":"dB · °",tone:"accent"};
    }
    if (type==="link") {
      const href=safeURL(s.url);
      if (!href) return null;
      try {return {text:new URL(href).hostname.replace(/^www\./,""),tone:"muted"};} catch {return null;}
    }
    return null;
  }
  function view(project,doc,item,ctx={}) {
    const w=item.widget,s=w?.state, type=w?.type;
    if (!valid(item,{cacheTable:true})) return frozen({type:type || "",invalid:true,title:"Widget unavailable",width:item.w,height:item.h,rows:[row(textCell(item.text || "Invalid widget","broken"))],fallback:{type:"text",text:item.text || "Invalid widget"}});
    if(type==="table" && s.tableVersion===1) return G.WaffleTableVisual?.view(project,doc,item,ctx) || storedFallback(item);
    let rows=[],plot=null;
    if (type==="todo") rows=todoRows(project,doc,s,ctx);
    else if (type==="table") rows=tableRows(project,doc,s,ctx);
    else if (type==="pin-map") rows=pinRows(project,s,ctx);
    else if (type==="power-budget") rows=budget(project,doc,s,ctx);
    else if (type==="calculator") rows=calcRows(s,ctx);
    else if (type==="link") rows=[{...row(textCell(s.caption || s.url,safeURL(s.url)?"link":"broken"),s.url),...(safeURL(s.url)?{action:"open"}:{})}];
    else if (type==="bode") {
      plot=ctx.bode?.(item,s.channel || "both") || null;
      rows=[row(s.probe || "Choose a probe",plot ? plot.yUnit+(plot.phase?" / °":"") : ctx.bodeStatus || "Awaiting AC sweep")];
    } else {
      const external=ctx.extension?.(item);
      if (external) return external;
      return storedFallback(item);
    }
    const bounded=rows.slice(0,limits.rows);
    for (const r of bounded) for (const c of r.cells) delete c.quantity;
    const badge=headerBadge(type,s,bounded);
    const text=[types[type] || w.fallback.text || item.text,...bounded.map(r=>(r.checked===true?"☑ ":r.checked===false?"☐ ":"")+r.cells.map(c=>c.text).filter(Boolean).join(" · "))].join("\n").slice(0,limits.chars);
    return frozen({type,title:types[type] || item.text,width:item.w,height:item.h,rows:bounded,...(badge?{badge}:{}),...(plot?{plot}:{}),fallback:
      w.fallback.type==="image"?copyFallback(w.fallback):{type:"text",text}});
  }
  function views(project, doc, ctx) {
    return new Map(doc.items.filter(isWidget).map(item => [item.id, view(project,doc,item,ctx)]));
  }
  function rrect(ctx,x,y,w,h,r) {
    const cr=Math.max(0,Math.min(r,w/2,h/2));
    ctx.beginPath();
    ctx.moveTo(x+cr,y); ctx.arcTo(x+w,y,x+w,y+h,cr); ctx.arcTo(x+w,y+h,x,y+h,cr);
    ctx.arcTo(x,y+h,x,y,cr); ctx.arcTo(x,y,x+w,y,cr); ctx.closePath();
  }
  function measure(ctx,text,fontPx) {
    return ctx.measureText ? ctx.measureText(text).width : String(text).length*fontPx*.54;
  }
  function drawIcon(ctx,type,x,y,s,color) {
    ctx.save(); ctx.translate(x,y); ctx.strokeStyle=color; ctx.fillStyle=color;
    ctx.lineWidth=s*.115; ctx.lineCap="round"; ctx.lineJoin="round";
    if (type==="todo") {
      rrect(ctx,s*.08,s*.08,s*.84,s*.84,s*.2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(s*.27,s*.52); ctx.lineTo(s*.44,s*.69); ctx.lineTo(s*.74,s*.34); ctx.stroke();
    } else if (type==="pin-map") {
      rrect(ctx,s*.25,s*.25,s*.5,s*.5,s*.1); ctx.stroke();
      ctx.beginPath();
      for (const p of [.38,.62]) {
        ctx.moveTo(s*p,s*.06); ctx.lineTo(s*p,s*.25); ctx.moveTo(s*p,s*.75); ctx.lineTo(s*p,s*.94);
        ctx.moveTo(s*.06,s*p); ctx.lineTo(s*.25,s*p); ctx.moveTo(s*.75,s*p); ctx.lineTo(s*.94,s*p);
      }
      ctx.stroke();
    } else if (type==="power-budget") {
      ctx.beginPath(); ctx.moveTo(s*.56,s*.06); ctx.lineTo(s*.2,s*.54); ctx.lineTo(s*.5,s*.54);
      ctx.lineTo(s*.44,s*.94); ctx.lineTo(s*.8,s*.46); ctx.lineTo(s*.5,s*.46); ctx.closePath(); ctx.stroke();
    } else if (type==="bode") {
      ctx.beginPath(); ctx.moveTo(s*.12,s*.14); ctx.lineTo(s*.12,s*.86); ctx.lineTo(s*.9,s*.86); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(s*.22,s*.36); ctx.lineTo(s*.46,s*.36); ctx.quadraticCurveTo(s*.64,s*.36,s*.72,s*.58); ctx.lineTo(s*.84,s*.82); ctx.stroke();
    } else if (type==="calculator") {
      rrect(ctx,s*.16,s*.08,s*.68,s*.84,s*.14); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(s*.3,s*.28); ctx.lineTo(s*.7,s*.28);
      ctx.moveTo(s*.32,s*.54); ctx.lineTo(s*.44,s*.54); ctx.moveTo(s*.56,s*.54); ctx.lineTo(s*.68,s*.54);
      ctx.moveTo(s*.32,s*.74); ctx.lineTo(s*.44,s*.74); ctx.moveTo(s*.56,s*.74); ctx.lineTo(s*.68,s*.74); ctx.stroke();
    } else if (type==="link") {
      ctx.beginPath(); ctx.moveTo(s*.42,s*.58); ctx.lineTo(s*.58,s*.42);
      ctx.moveTo(s*.52,s*.3); ctx.lineTo(s*.64,s*.18); ctx.arc(s*.72,s*.26,s*.16,-Math.PI*.75,Math.PI*.25); ctx.lineTo(s*.68,s*.46);
      ctx.moveTo(s*.48,s*.7); ctx.lineTo(s*.36,s*.82); ctx.arc(s*.28,s*.74,s*.16,Math.PI*.25,Math.PI*1.25); ctx.lineTo(s*.32,s*.54); ctx.stroke();
    } else if (type==="table") {
      rrect(ctx,s*.08,s*.14,s*.84,s*.72,s*.12); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(s*.08,s*.4); ctx.lineTo(s*.92,s*.4); ctx.moveTo(s*.08,s*.64); ctx.lineTo(s*.92,s*.64);
      ctx.moveTo(s*.4,s*.14); ctx.lineTo(s*.4,s*.86); ctx.stroke();
    } else {
      rrect(ctx,s*.1,s*.1,s*.34,s*.34,s*.08); ctx.stroke();
      rrect(ctx,s*.1,s*.56,s*.34,s*.34,s*.08); ctx.stroke();
      rrect(ctx,s*.56,s*.56,s*.34,s*.34,s*.08); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(s*.73,s*.08); ctx.lineTo(s*.92,s*.27); ctx.lineTo(s*.73,s*.46); ctx.lineTo(s*.54,s*.27); ctx.closePath(); ctx.stroke();
    }
    ctx.restore();
  }
  function toneColors(t,tone) {
    if (tone==="success") return {fg:t.success,bg:t.tintSuccess};
    if (tone==="warning") return {fg:t.warning,bg:t.tintWarning};
    if (tone==="broken" || tone==="danger") return {fg:t.broken,bg:t.tintDanger};
    if (tone==="accent") return {fg:t.accentText || t.accent,bg:t.tintAccent};
    return {fg:t.muted,bg:t.subtle};
  }
  function isDarkHex(hex) {
    const m=/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!m) return false;
    const h=m[1].length===3?m[1].replace(/./g,c=>c+c):m[1];
    const rgb=[0,2,4].map(n=>parseInt(h.slice(n,n+2),16));
    return .213*rgb[0]+.715*rgb[1]+.072*rgb[2]<120;
  }
  function drawPill(ctx,x,y,h,text,fg,bg,fontPx,maxW) {
    const padX=fontPx*.65;
    if (!(maxW>2*padX+.4)) return 0;
    ctx.font="500 "+fontPx+"px system-ui";
    const textW=Math.min(maxW-2*padX,measure(ctx,text,fontPx)), pw=Math.min(maxW,textW+2*padX);
    rrect(ctx,x,y,pw,h,h/2); ctx.fillStyle=bg; ctx.fill();
    ctx.fillStyle=fg; ctx.textAlign="left"; ctx.textBaseline="middle";
    ctx.fillText(text,x+padX,y+h/2+.04,Math.max(.5,pw-2*padX));
    return pw;
  }
  function draw(ctx,v,{x=0,y=0,w=v.width,h=v.height,theme={},assets,scale,viewport,print}={}) {
    if(v.table && G.WaffleTableVisual)return G.WaffleTableVisual.draw(ctx,v,{x,y,w,h,theme,assets,scale,viewport,print});
    const customPaper=theme?.paper && !theme.headerBg, darkPaper=isDarkHex(theme?.paper);
    const lightDefaults={paper:"#ffffff",headerBg:customPaper?"rgba(0,0,0,0.03)":"#fafbfc",surface:"#f8fafc",subtle:customPaper?"rgba(0,0,0,0.04)":"#f1f4f8",
      ink:"#1d2530",muted:"#5c6878",line:"#dce3ec",lineStrong:"#94a3b8",accent:"#1559a7",accentText:"#1559a7",onPrimary:"#ffffff",
      success:"#156b2a",warning:"#9a5b00",broken:"#c4281c",shadow:"rgba(15,23,42,0.09)",
      tintAccent:"rgba(21,89,167,0.10)",tintSuccess:"rgba(21,107,42,0.11)",tintWarning:"rgba(154,91,0,0.12)",tintDanger:"rgba(196,40,28,0.11)"};
    const darkDefaults={paper:"#252629",headerBg:customPaper?"rgba(255,255,255,0.04)":"#2c2d31",surface:"#2a2b2f",subtle:customPaper?"rgba(255,255,255,0.08)":"#34363c",
      ink:"#e8ecf1",muted:"#a8b2be",line:"rgba(255,255,255,0.14)",lineStrong:"#6c7684",accent:"#0a84ff",accentText:"#89c4ff",onPrimary:"#ffffff",
      success:"#7dd8a5",warning:"#f0c46a",broken:"#ff837c",shadow:"rgba(0,0,0,0.36)",
      tintAccent:"rgba(137,196,255,0.16)",tintSuccess:"rgba(125,216,165,0.15)",tintWarning:"rgba(240,196,106,0.16)",tintDanger:"rgba(255,131,124,0.16)"};
    const t={...(darkPaper?darkDefaults:lightDefaults),...theme};
    const accentInk=t.accentText || t.accent;
    const font=1.6, line=3.05, pad=1.5, headerH=5.0, bodyTop=5.2, radius=Math.min(1.6,w/6,h/6);
    const kind=v.type || (v.plot?"bode":v.rows?.some(r=>r.checked!=null)?"todo":"");
    const bodyKind=v.useFallback || v.invalid ? "" : kind;
    const isPrint=print===true || !scale;
    ctx.save(); ctx.translate(x,y);
    // Card shell with subtle Miro/Figma-style elevation shadow on screen.
    if (!isPrint && scale>=1.2 && typeof ctx.shadowBlur==="number") {
      ctx.save();
      ctx.shadowColor=t.shadow; ctx.shadowBlur=Math.min(11,Math.max(4,scale*1.25));
      ctx.shadowOffsetX=0; ctx.shadowOffsetY=Math.min(3,Math.max(1,scale*.36));
      rrect(ctx,0,0,w,h,radius); ctx.fillStyle=t.paper; ctx.fill();
      ctx.restore();
    }
    ctx.save(); rrect(ctx,0,0,w,h,radius); ctx.clip();
    ctx.fillStyle=t.paper; ctx.fillRect(0,0,w,h);
    // Header strip: paint title before right-aligned badge pill so PDF/SVG reading order stays natural.
    ctx.fillStyle=t.headerBg; ctx.fillRect(0,0,w,headerH);
    ctx.strokeStyle=t.line; ctx.lineWidth=.13; ctx.beginPath(); ctx.moveTo(0,headerH); ctx.lineTo(w,headerH); ctx.stroke();
    const iconS=1.85, titleX=pad+iconS+1.0;
    drawIcon(ctx,kind,pad,(headerH-iconS)/2,iconS,accentInk);
    let titleRight=w-pad, badgeSpec=null;
    if (v.badge?.text && w>18) {
      const bc=toneColors(t,v.badge.tone), bFont=1.22, bH=2.3;
      ctx.font="500 "+bFont+"px system-ui";
      const bw=Math.min(w*.42,measure(ctx,v.badge.text,bFont)+bFont*1.35);
      if (bw>bFont*1.3+.4) {
        badgeSpec={x:w-pad-bw,y:(headerH-bH)/2,h:bH,text:v.badge.text,fg:bc.fg,bg:bc.bg,font:bFont,w:bw};
        titleRight=w-pad-bw-1.0;
      }
    }
    ctx.fillStyle=t.ink; ctx.font="600 1.8px system-ui"; ctx.textAlign="left"; ctx.textBaseline="middle";
    ctx.fillText(v.title,titleX,headerH/2+.05,Math.max(1,titleRight-titleX));
    if (badgeSpec) drawPill(ctx,badgeSpec.x,badgeSpec.y,badgeSpec.h,badgeSpec.text,badgeSpec.fg,badgeSpec.bg,badgeSpec.font,badgeSpec.w);

    const fallback=v.fallback;
    if (v.useFallback && fallback?.type==="image") {
      const image=assets?.get?.(fallback.assetRef?.sha256 || fallback.assetId);
      if (image?.surface && image.width>0 && image.height>0) {
        const roomW=w-2*pad,roomH=h-bodyTop-pad,ratio=Math.min(roomW/image.width,roomH/image.height);
        if (ratio>0) {
          const iw=image.width*ratio,ih=image.height*ratio;
          ctx.drawImage(image.surface,pad+(roomW-iw)/2,bodyTop+(roomH-ih)/2,iw,ih);
          ctx.restore();
          rrect(ctx,.09,.09,Math.max(0,w-.18),Math.max(0,h-.18),radius); ctx.strokeStyle=t.line; ctx.lineWidth=.18; ctx.stroke();
          ctx.restore(); return;
        }
      }
    }

    if (bodyKind==="todo") {
      if (!v.rows.length) {
        ctx.fillStyle=t.muted; ctx.font=font+"px system-ui"; ctx.textAlign="left"; ctx.textBaseline="middle";
        ctx.fillText("No tasks yet — double-click to add",pad,bodyTop+line*.8,Math.max(1,w-2*pad));
      }
      let top=bodyTop;
      for (let idx=0;idx<v.rows.length;idx++) {
        const r=v.rows[idx]; if (top+1.2>h) break;
        const cy=top+line/2;
        if (idx>0) { ctx.strokeStyle=t.subtle; ctx.lineWidth=.11; ctx.beginPath(); ctx.moveTo(pad,top); ctx.lineTo(w-pad,top); ctx.stroke(); }
        // Crisp vector rounded checkbox (kept inside x <= 3.6 for activateRow hit-testing).
        const cbS=1.74, cbX=1.55, cbY=cy-cbS/2;
        rrect(ctx,cbX,cbY,cbS,cbS,.38);
        if (r.checked===true) {
          ctx.fillStyle=t.accent; ctx.fill();
          ctx.strokeStyle=t.onPrimary; ctx.lineWidth=.25; ctx.lineCap="round"; ctx.lineJoin="round";
          ctx.beginPath(); ctx.moveTo(cbX+cbS*.24,cbY+cbS*.53); ctx.lineTo(cbX+cbS*.44,cbY+cbS*.73); ctx.lineTo(cbX+cbS*.78,cbY+cbS*.3); ctx.stroke();
        } else if (r.checked===null) {
          ctx.fillStyle=t.tintDanger; ctx.fill();
          ctx.strokeStyle=t.broken; ctx.lineWidth=.18; ctx.stroke();
        } else {
          ctx.fillStyle=t.paper; ctx.fill();
          ctx.strokeStyle=t.lineStrong; ctx.lineWidth=.18; ctx.stroke();
        }
        // Right-aligned plain tabular due date and neutral assignee pill (reserve blue for @mentions).
        let rightEdge=w-pad;
        const pFont=1.18, pH=2.05;
        const due=r.cells[2]?.text, assignee=r.cells[1]?.text;
        if (due && rightEdge>14) {
          ctx.font="400 "+pFont+"px system-ui";
          const dw=Math.min(w*.24,measure(ctx,due,pFont));
          ctx.fillStyle=t.muted; ctx.textAlign="right"; ctx.textBaseline="middle";
          ctx.fillText(due,rightEdge,cy+.04,dw);
          rightEdge-=dw+.95;
        }
        if (assignee && rightEdge>14) {
          ctx.font="500 "+pFont+"px system-ui";
          const pw=Math.min(w*.26,measure(ctx,assignee,pFont)+pFont*1.3);
          const drawn=drawPill(ctx,rightEdge-pw,cy-pH/2,pH,assignee,t.muted,t.subtle,pFont,pw);
          if (drawn>0) rightEdge-=drawn+.75;
        }
        // Task text starting at x = 4.0 (matches sheet-widget-runtime mention hit-test).
        // Keep beginActualText/endActualText inside save/clip/restore so PDF BDC/EMC never crosses q/Q.
        const c=r.cells[0], textX=4.0, textW=Math.max(1,rightEdge-textX);
        if (c) {
          const mark=r.checked===true?"☑ ":r.checked===false?"☐ ":"";
          ctx.save(); ctx.beginPath(); ctx.rect(textX,top,textW,line); ctx.clip();
          ctx.beginActualText?.(mark+c.text);
          ctx.font=font+"px system-ui"; ctx.textAlign="left"; ctx.textBaseline="middle";
          let dx=textX;
          if (c.spans?.length) {
            for (const sp of c.spans) {
              const sw=measure(ctx,sp.text,font);
              if (sp.token) {
                rrect(ctx,dx-.25,cy-1.02,sw+.5,2.04,.45); ctx.fillStyle=t.tintAccent; ctx.fill();
                ctx.fillStyle=sp.token==="accent" ? accentInk : (t[sp.token] || accentInk);
              } else ctx.fillStyle=r.checked?t.muted:t.ink;
              ctx.fillText(sp.text,dx,cy+.05);
              dx+=sw;
            }
          } else {
            ctx.fillStyle=r.checked?t.muted:t.ink;
            ctx.fillText(c.text,textX,cy+.05,textW);
            dx=textX+Math.min(textW,measure(ctx,c.text,font));
          }
          if (r.checked===true && dx>textX) {
            ctx.strokeStyle=t.muted; ctx.lineWidth=.13; ctx.beginPath(); ctx.moveTo(textX,cy+.05); ctx.lineTo(Math.min(textX+textW,dx),cy+.05); ctx.stroke();
          }
          ctx.endActualText?.();
          ctx.restore();
        }
        top+=line;
      }
    } else if (bodyKind==="link") {
      const r=v.rows[0], caption=r?.cells?.[0], url=r?.cells?.[1]?.text || "";
      const validLink=caption?.token==="link";
      const cy=bodyTop+line/2;
      ctx.save(); ctx.beginPath(); ctx.rect(pad,bodyTop,Math.max(.5,w-2*pad),Math.max(.5,h-bodyTop-pad)); ctx.clip();
      if (validLink) {
        ctx.fillStyle=accentInk; ctx.font="600 1.78px system-ui"; ctx.textAlign="left"; ctx.textBaseline="middle";
        ctx.fillText(caption.text,pad,cy+.05,Math.max(1,w-2*pad-2.6));
        const ax=w-pad-1.5, ay=cy-.78, as=1.4;
        ctx.strokeStyle=t.muted; ctx.lineWidth=.19; ctx.lineCap="round"; ctx.lineJoin="round";
        ctx.beginPath(); ctx.moveTo(ax,ay+as); ctx.lineTo(ax+as,ay); ctx.moveTo(ax+as*.35,ay); ctx.lineTo(ax+as,ay); ctx.lineTo(ax+as,ay+as*.65); ctx.stroke();
        if (url && bodyTop+line*1.7<h) {
          const cleanUrl=url.replace(/^https?:\/\/(?:www\.)?/i,"");
          ctx.fillStyle=t.muted; ctx.font="1.3px system-ui";
          ctx.fillText(cleanUrl,pad,bodyTop+line*1.32,Math.max(1,w-2*pad));
        }
      } else {
        ctx.fillStyle=url?t.broken:t.muted; ctx.font=font+"px system-ui"; ctx.textAlign="left"; ctx.textBaseline="middle";
        ctx.fillText(url?(caption?.text || "Invalid URL"):"Add a datasheet or reference URL",pad,cy+.05,Math.max(1,w-2*pad));
      }
      ctx.restore();
    } else if (bodyKind==="calculator") {
      let top=bodyTop+.4;
      for (let idx=0;idx<v.rows.length;idx++) {
        const r=v.rows[idx]; if (top+1.2>h) break;
        const cy=top+line/2, hero=idx===0 && r.cells.length>=2 && r.cells[0]?.token!=="broken";
        if (hero) {
          rrect(ctx,pad-.35,top+.12,Math.max(0,w-2*pad+.7),line-.24,.7); ctx.fillStyle=t.tintAccent; ctx.fill();
        } else if (idx>0) {
          ctx.strokeStyle=t.subtle; ctx.lineWidth=.11; ctx.beginPath(); ctx.moveTo(pad,top); ctx.lineTo(w-pad,top); ctx.stroke();
        }
        const label=r.cells[0], val=r.cells[1];
        ctx.save(); ctx.beginPath(); ctx.rect(pad,top,Math.max(.5,w-2*pad),line); ctx.clip();
        ctx.textBaseline="middle";
        if (val) {
          ctx.textAlign="left"; ctx.font=(hero?"600 ":"")+font+"px system-ui"; ctx.fillStyle=hero?t.ink:t.muted;
          ctx.fillText(label?.text || "",pad+.2,cy+.05,Math.max(1,(w-2*pad)*.55));
          ctx.textAlign="right"; ctx.font="600 "+(hero?1.85:font)+"px system-ui"; ctx.fillStyle=hero?accentInk:(t[val.token] || t.ink);
          ctx.fillText(val.text,w-pad-.2,cy+.05,Math.max(1,(w-2*pad)*.45));
        } else if (label) {
          ctx.textAlign="left"; ctx.font=font+"px system-ui"; ctx.fillStyle=t[label.token] || t.ink;
          ctx.fillText(label.text,pad,cy+.05,Math.max(1,w-2*pad));
        }
        ctx.restore();
        top+=line;
      }
    } else if (bodyKind==="bode") {
      const r=v.rows[0], probe=r?.cells?.[0]?.text || "", info=r?.cells?.[1]?.text || "";
      const cy=bodyTop+line/2;
      ctx.font="500 1.45px system-ui"; ctx.textAlign="left"; ctx.textBaseline="middle"; ctx.fillStyle=t.ink;
      ctx.fillText(probe,pad,cy,Math.max(1,(w-2*pad)*.55));
      ctx.textAlign="right"; ctx.font="1.3px system-ui"; ctx.fillStyle=t.muted;
      ctx.fillText(info,w-pad,cy,Math.max(1,(w-2*pad)*.45));
      const plotTop=bodyTop+line+.3;
      const traces=v.plot?(v.plot.phase?[v.plot,v.plot.phase]:[v.plot]):null, bottom=h-2.8, region=traces?(bottom-plotTop)/traces.length:0;
      const left=7.8, plotRight=w-pad, pw=plotRight-left;
      if (traces && region>2.5 && pw>2) {
        const label=n=>Number(n.toPrecision(3)).toString();
        traces.forEach((trace,idx)=>{
          const a=trace.points, lo=Math.log10(a[0][0]), hi=Math.log10(a.at(-1)[0]), values=a.map(p=>p[1]);
          const low=Math.min(...values), high=Math.max(...values), span=high-low || 1;
          const py0=plotTop+idx*region, ph=Math.max(1.2,region-1.5);
          rrect(ctx,left,py0,pw,ph,.6); ctx.fillStyle=t.subtle; ctx.fill();
          ctx.strokeStyle=t.line; ctx.lineWidth=.12; ctx.stroke();
          ctx.save(); rrect(ctx,left,py0,pw,ph,.6); ctx.clip();
          ctx.strokeStyle=t.line; ctx.lineWidth=.08;
          for (let dec=Math.ceil(lo);dec<=Math.floor(hi);dec++) {
            const gx=left+(dec-lo)/(hi-lo || 1)*pw;
            ctx.beginPath(); ctx.moveTo(gx,py0); ctx.lineTo(gx,py0+ph); ctx.stroke();
          }
          for (const frac of [.25,.5,.75]) {
            const gy=py0+ph*frac; ctx.beginPath(); ctx.moveTo(left,gy); ctx.lineTo(left+pw,gy); ctx.stroke();
          }
          ctx.beginPath(); ctx.strokeStyle=idx===0?accentInk:t.warning; ctx.lineWidth=.32; ctx.lineJoin="round"; ctx.lineCap="round";
          a.forEach(([f,val],k)=>{
            const px=left+(Math.log10(f)-lo)/(hi-lo || 1)*pw, py=py0+(high-val)/span*ph;
            if (k===0) ctx.moveTo(px,py); else ctx.lineTo(px,py);
          });
          ctx.stroke();
          ctx.restore();
          ctx.font="1.2px system-ui"; ctx.fillStyle=t.muted; ctx.textAlign="right"; ctx.textBaseline="top";
          ctx.fillText(label(high)+trace.yUnit,left-.6,py0,6);
          ctx.textBaseline="bottom"; ctx.fillText(label(low)+trace.yUnit,left-.6,py0+ph,6);
          if (idx===traces.length-1) {
            ctx.textBaseline="top"; ctx.textAlign="left"; ctx.fillText(label(a[0][0])+" Hz",left,bottom+.4);
            ctx.textAlign="right"; ctx.fillText(label(a.at(-1)[0])+" Hz",left+pw,bottom+.4);
          }
        });
      } else if (!traces && plotTop+4<h && w>2*pad+2) {
        const ph=h-plotTop-pad;
        rrect(ctx,pad,plotTop,w-2*pad,ph,1.0); ctx.fillStyle=t.subtle; ctx.fill();
        ctx.save(); ctx.setLineDash?.([.8,.6]); ctx.strokeStyle=t.line; ctx.lineWidth=.14; ctx.stroke(); ctx.restore();
        ctx.fillStyle=t.muted; ctx.font="1.35px system-ui"; ctx.textAlign="center"; ctx.textBaseline="middle";
        ctx.fillText(info || "Awaiting AC sweep",w/2,plotTop+ph/2,Math.max(1,w-4*pad));
      }
    } else {
      // Pin-map, Power budget, Legacy Table, Fallback/Invalid & Extension widgets.
      const avail=Math.max(1,w-2*pad);
      const pinHasTypes=bodyKind==="pin-map" && v.rows.some(r=>!r.header && r.cells[2]?.text);
      const weights=bodyKind==="pin-map"?(pinHasTypes?[.16,.44,.40]:[.18,.82,0]):bodyKind==="power-budget"?[.20,.24,.26,.30]:null;
      const colRect=(count,j)=>{
        if (weights && weights.length===count) {
          let sx=0; for (let k=0;k<j;k++) sx+=weights[k];
          return [pad+sx*avail, weights[j]*avail];
        }
        const cw=avail/count; return [pad+j*cw, cw];
      };
      const pinTone=txt=>txt==="Power"?"warning":txt==="Input"?"accent":txt==="Output"?"success":"muted";
      let top=bodyTop;
      for (let idx=0;idx<v.rows.length;idx++) {
        const r=v.rows[idx]; if (top+1.2>h) break;
        const cy=top+line/2, count=Math.max(1,r.cells.length);
        if (r.header) {
          ctx.strokeStyle=t.line; ctx.lineWidth=.13; ctx.beginPath(); ctx.moveTo(pad,top+line); ctx.lineTo(w-pad,top+line); ctx.stroke();
        } else if (idx>0 && !v.rows[idx-1]?.header) {
          ctx.strokeStyle=t.subtle; ctx.lineWidth=.11; ctx.beginPath(); ctx.moveTo(pad,top); ctx.lineTo(w-pad,top); ctx.stroke();
        }
        const rowOver=bodyKind==="power-budget" && !r.header && r.cells[3]?.token==="warning";
        for (let j=0;j<count;j++) {
          const c=r.cells[j]; if (!c) continue;
          const [cx,cw]=colRect(count,j);
          if (cw<=.5) continue;
          const isActionBtn=!r.header && r.action && j===0 && count===1;
          const isPinPill=bodyKind==="pin-map" && !r.header && j===2 && c.text;
          const isBudgetPill=bodyKind==="power-budget" && !r.header && j===3 && c.text;
          if (isPinPill) {
            const pc=toneColors(t,pinTone(c.text)), pFont=1.18, pH=2.05;
            ctx.font="500 "+pFont+"px system-ui";
            const pw=Math.min(cw-.3,measure(ctx,c.text,pFont)+pFont*1.3);
            drawPill(ctx,cx,cy-pH/2,pH,c.text,pc.fg,pc.bg,pFont,pw);
            continue;
          }
          if (isBudgetPill) {
            const tone=c.token==="warning"?"broken":c.token==="broken"?"warning":c.text==="Within rating"?"success":"muted";
            const pc=toneColors(t,tone), pFont=1.18, pH=2.05;
            ctx.font="500 "+pFont+"px system-ui";
            const pw=Math.min(cw-.2,measure(ctx,c.text,pFont)+pFont*1.35);
            drawPill(ctx,cx+cw-pw,cy-pH/2,pH,c.text,pc.fg,pc.bg,pFont,pw);
            continue;
          }
          ctx.save(); ctx.beginPath(); ctx.rect(cx,top,Math.max(.5,cw-.2),line); ctx.clip();
          const rightAlign=bodyKind==="power-budget" && (j===1 || j===2 || j===3);
          ctx.textAlign=rightAlign?"right":"left"; ctx.textBaseline="middle";
          const tx=rightAlign?cx+cw-.6:cx;
          if (isActionBtn) {
            rrect(ctx,cx,top+.3,cw,line-.6,.65); ctx.fillStyle=t.tintAccent; ctx.fill();
            ctx.font="500 "+font+"px system-ui"; ctx.fillStyle=accentInk;
            ctx.fillText(c.text,cx+.85,cy+.05,Math.max(1,cw-3.2));
            ctx.strokeStyle=accentInk; ctx.lineWidth=.2; ctx.lineCap="round"; ctx.lineJoin="round";
            const rx=cx+cw-1.35; ctx.beginPath(); ctx.moveTo(rx-.55,cy-.5); ctx.lineTo(rx,cy); ctx.lineTo(rx-.55,cy+.5); ctx.stroke();
          } else {
            let displayText=c.text;
            if (r.header && bodyKind==="pin-map" && j===0) displayText="#";
            if (r.header && bodyKind==="power-budget" && j===2) displayText="Rating";
            ctx.font=(r.header?"600 ":rowOver && j===1?"600 ":"")+(r.header?1.28:font)+"px system-ui";
            ctx.fillStyle=rowOver && j===1 ? t.broken : (c.token==="link" || c.token==="accent" ? accentInk : t[c.token]) || (r.header?t.muted:t.ink);
            ctx.fillText(displayText,tx,cy+.05,Math.max(1,cw-.8));
          }
          ctx.restore();
        }
        top+=line;
      }
    }
    ctx.restore();
    // Crisp card border drawn over the clipped interior.
    rrect(ctx,.09,.09,Math.max(0,w-.18),Math.max(0,h-.18),radius); ctx.strokeStyle=t.line; ctx.lineWidth=.18; ctx.stroke();
    ctx.restore();
  }
  // A source sheet instance survives a partial frame move. Update occurrences only for their actual target.
  function moveBindings(project,from,to,moved,instances) {
    const changed=new Set();
    for (const doc of project.documents) for (const item of doc.items) {
      if (!isWidget(item)) continue;
      function target(t,docKey="docId",itemKey="itemId") {
        const next=G.WaffleNoteFields.rebaseTarget(t,from,to,moved,instances,{fallback:true,docKey,itemKey});
        if(next){Object.assign(t,next);changed.add(item);}
      }
      const s=item.widget.state;
      if (item.widget.type==="todo") for(const r of s.rows) target(r.link);
      if (item.widget.type==="pin-map") target(s.part);
      if (item.widget.type==="table" || item.widget.type==="power-budget") {
        const cells=item.widget.type==="table"?(s.tableVersion===1?s.cells.map(c=>c.content):s.rows.flatMap(r=>s.columns.map(c=>r[keyFor(c.id)]))):s.sources.map(r=>r.input);
        for(const c of cells) {if(c?.kind==="field")target(c.binding);if(c?.kind==="calculation")target(c,"documentId","blockId");}
      }
    }
    return changed;
  }
  const installed=new WeakSet();
  function registerNotebook(notebook) {
    if (!notebook?.register || installed.has(notebook)) return;
    installed.add(notebook);
    notebook.register("widget",{matches:isWidget,moveBindings,describe(project,doc,item,context={}) {
      const v=view(project,doc,item,context),cells=item.widget.type==="table"?(item.widget.state.tableVersion===1?item.widget.state.cells.map(c=>c.content):item.widget.state.rows.flatMap(r=>item.widget.state.columns.map(c=>r[keyFor(c.id)]))):[],fields=[];
      for(const c of cells.filter(c=>c?.kind==="field")) {const value=resolveCell(project,doc,c,context);fields.push({expression:c.expression,text:value.text,broken:value.token==="broken",...(c.binding?{binding:c.binding}:{})});}
      return {label:v.title,text:v.fallback.type==="text"?v.fallback.text:v.fallback.alt,fields};
    }});
  }
  WaffleKernelHost.when("notebook", api => registerNotebook(api), "notebook:widgets");
  function paint(ctx, item, options) {
    const {x,y,w,h}=item;
    draw(ctx,options.widgetViews?.get(item.id) || storedFallback(item),{x,y,w,h,assets:options.assets,viewport:options.viewport,scale:options.scale,print:options.purpose==="print"});
    return true;
  }
  return Object.freeze({types,limits,size,storedFallback,paint,moveBindings,registerNotebook,isWidget,valid,validCell,stateOK,withinBytes,fallbackOK,make,keyFor,view,views,draw,resolveCell,checked,doneEdit,setDone,safeURL,openURL,bodeResult});
})();
