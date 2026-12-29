"use strict";
// Palette indexing needs only titles and aliases. Load the editors and scene on preview or placement.
globalThis.WaffleWidgetCatalogue=(()=>{
  const G=globalThis,types=Object.freeze({todo:"To-do list",table:"Table","pin-map":"Pin-map table","power-budget":"Power budget",bode:"Bode plot",calculator:"Calculator",link:"Link card"});
  const meta=Object.freeze({
    todo:Object.freeze({icon:"checklist",detail:"Tasks, mentions and review links"}),
    table:Object.freeze({icon:"dtable",detail:"Editable and live query table"}),
    "pin-map":Object.freeze({icon:"chip",detail:"Auto-filled component pinout"}),
    "power-budget":Object.freeze({icon:"bolt",detail:"Rail loads vs. regulator rating"}),
    bode:Object.freeze({icon:"wave",detail:"Live SPICE AC gain and phase"}),
    calculator:Object.freeze({icon:"calc",detail:"Divider, LED and RC presets"}),
    link:Object.freeze({icon:"link",detail:"Datasheet or reference URL"})
  });
  const todoAliases=Object.freeze(["todo-list","checklist-widget"]);
  if (!G.WaffleWidgetFallback && typeof require === "function") require("../../kernel/records/widget-fallback.js");
  const {chars,withinBytes,fallbackOK}=G.WaffleWidgetFallback;
  const limits = Object.freeze({rows:256,columns:16,chars,size:400,points:512,state:65536});
  const object = x => !!x && typeof x === "object" && !Array.isArray(x);
  const safeKey = k => /^[a-zA-Z_][a-zA-Z0-9_-]{0,47}$/.test(k) && !["constructor","prototype","__proto__"].includes(k);
  const identifier = v => typeof v === "string" && /^[\x21-\x7e]{1,128}$/.test(v);
  const short = (x,n=512) => typeof x === "string" && x.length <= n;
  function stateOK(data) {
    let count = 0;
    function visit(x,d) {
      if (d > 10 || ++count > 8192) return false;
      if (x === null || typeof x === "boolean" || Number.isFinite(x)) return true;
      if (typeof x === "string") return short(x,4096);
      if (Array.isArray(x)) return x.length <= limits.rows && x.every(v => visit(v,d+1));
      return object(x) && Object.entries(x).every(([k,v]) => safeKey(k) && visit(v,d+1));
    }
    return object(data) && visit(data,0) && withinBytes(JSON.stringify(data),limits.state);
  }
  const ordered = a => Array.isArray(a) && a.length <= limits.rows && a.every(r=>object(r) && identifier(r.id)) && new Set(a.map(r=>r.id)).size === a.length;
  const reference = r => r == null || (object(r) && identifier(r.docId) && identifier(r.itemId));
  const exclusive=["role","math","richText","calculation","sticky","callout","ink","sketch","reviewChecklist","notebook"];
  const isWidget = i => i?.kind === "textframe" && object(i.widget);
  const calculatorPresets=Object.freeze([["voltage_divider","Voltage divider"],["led_resistor","LED resistor"],["rclc","RC filter"]].map(Object.freeze));
  function valid(i,{cacheTable=false}={}) {
    if (!isWidget(i) || exclusive.some(k=>i[k]!=null) || i.note === true ||
        !Number.isFinite(i.w) || !Number.isFinite(i.h) || i.w <= 0 || i.h <= 0 || i.w > limits.size || i.h > limits.size) return false;
    const {type,state:s,fallback} = i.widget;
    if (type==="table" && s?.tableVersion===1) {
      if (!fallbackOK(fallback)) return false;
      try { return !!G.WaffleTableData?.[cacheTable?"validateView":"validate"](s); } catch { return false; }
    }
    if (!identifier(type) || !stateOK(s) || !fallbackOK(fallback)) return false;
    if (!Object.hasOwn(types,type)) return /^ext\.[a-zA-Z0-9][a-zA-Z0-9._-]{0,122}$/.test(type);
    if (type === "todo") return ordered(s.rows) && s.rows.every(r => short(r.text,2048) && typeof r.done === "boolean" &&
      (r.assignee == null || short(r.assignee,128)) && (!r.due || /^\d{4}-\d{2}-\d{2}$/.test(r.due)) && reference(r.link) && (!r.threadId || identifier(r.threadId)));
    if (type === "table") return ordered(s.rows) && ordered(s.columns) && s.columns.length <= limits.columns && s.columns.every(c => /^[A-Za-z0-9]{1,40}$/.test(c.id) && short(c.title)) &&
      s.rows.every(r => Object.keys(r).every(k => k === "id" || (s.columns.some(c=>keyFor(c.id)===k) && validCell(r[k]))));
    if (type === "pin-map") return reference(s.part);
    if (type === "power-budget") return ordered(s.sources) && s.sources.every(r => short(r.rail,200) && ["load","rating"].includes(r.use) && validCell(r.input));
    if (type === "calculator") return calculatorPresets.some(([id]) => id === s.calculator);
    if (type === "bode") return short(s.probe,200) && short(s.bench,128) && (!s.channel || ["both","db","phase"].includes(s.channel));
    return short(s.url,2048) && short(s.caption,512);
  }
  function fieldBinding(v) {
    if (v==null) return true;
    if (!object(v) || !["project","sheet","item","signal","net"].includes(v.scope) && !reference(v)) return false;
    return ["docId","itemId","instanceId","signalId","parameterId","pin"].every(k=>v[k]==null || identifier(v[k]));
  }
  function validCell(v) {
    return object(v) && (v.kind === "literal" && short(v.text,2048) || v.kind === "field" && short(v.expression,512) && fieldBinding(v.binding) ||
      v.kind === "calculation" && identifier(v.documentId) && identifier(v.blockId) && (!v.instanceId || identifier(v.instanceId)));
  }
  const keyFor = id => "c_" + id.replace(/-/g,"");
  function paint(ctx,item,options,request) {
    const print=options.purpose==="print" || options.widgetViews;
    const painter=print ? G.WaffleSheetWidgets : G.WaffleSheetWidgetRuntime;
    if (!print && (!options.purpose || options.purpose==="screen")) {
      if (!G.WaffleMarkup && item.widget.type==="todo" && item.widget.state?.rows?.some(row=>row.threadId)) {
        request("WaffleReviewNotes");
        return true;
      }
      if (!painter) request("WaffleSheetWidgetRuntime");
    }
    return painter?.paint(ctx,item,options) || false;
  }
  let installed=null;
  function attach() {
    if (!G.WafflePalette || installed===G.WafflePalette) return;
    installed=G.WafflePalette;
    installed.registerProvider("sheet-widgets",ctx=>{
      if (ctx?.kind!=="schematic" || ctx.surface) return [];
      const current=G.WaffleProjectSession.capture(ctx.host,{document:true});
      const list=[...Object.entries(types).map(([type,title])=>({type,title})),...(G.WaffleExtensionWidgetDeclarations?.entries() || [])];
      return list.map(({type,title})=>{
        const invoke=async(action,request)=>{
          const mod=G.WaffleSheetWidgetRuntime || await G.WaffleLazy.need("WaffleSheetWidgetRuntime");
          if(!current())throw Error("The sheet changed. Open the palette again.");
          const result=mod.entries(ctx).find(e=>e.key==="widget:"+type);
          if (!result) throw Error("Widget unavailable.");
          return result[action](request);
        };
        const info=meta[type] || {icon:"widgets",detail:"Extension widget"};
        return {key:"widget:"+type,kind:"insert",label:title,detail:info.detail,icon:info.icon,group:"Widgets",keywords:"notebook widget "+type,
          ...(type==="todo"?{inline:todoAliases}:{}),preview:r=>invoke("preview",r),run:r=>invoke("run",r)};
      });
    });
  }
  // Curated Widgets flyout: removes duplicate/legacy variants and SPICE-only plots that stay
  // reachable via "/" or Place, grouping the remaining canvas tools and live widgets cleanly.
  const flyoutExcluded=new Set([
    "insert:heading","insert:checklist","insert:notes-reviewChecklist","insert:sch-text","insert:sch-note",
    "insert:math","widget:calculator","widget:bode","widget:power-budget"
  ]);
  const flyoutSections=Object.freeze([
    {heading:"Notes and canvas",ids:["insert:notes-sticky","insert:notes-callout","insert:rich-text","insert:sch-frame","insert:notes-sketch"]},
    {heading:"Widgets",ids:["widget:todo","widget:table","widget:link","insert:calculation","widget:pin-map"]},
    {heading:"Media",ids:["insert:media-image","insert:media-pdf","insert:media-clipboard","insert:media-camera"]}
  ]);
  async function widgetFlyout() {
    attach();
    const raw=await (G.WafflePalette?.toolGroup?.(["Notes","Widgets"]) || []);
    const byId=new Map();
    for (const r of raw) if (r?.id && !flyoutExcluded.has(r.id) && !byId.has(r.id)) byId.set(r.id,r);
    const out=[],used=new Set();
    function pushSection(heading,rows) {
      if (!rows.length) return;
      if (out.length) out.push({sep:true});
      out.push({heading});
      for (const r of rows) { used.add(r.id); out.push(r); }
    }
    for (const s of flyoutSections) pushSection(s.heading,s.ids.map(id=>byId.get(id)).filter(Boolean));
    const extras=[...byId.values()].filter(r=>!used.has(r.id));
    pushSection("Extensions",extras);
    return out;
  }
  // Flyouts the notebook provides to the Active Bar, as WaffleDrawingUI.toolGroups does for drawings:
  // Widgets is the curated, grouped insert menu (notes, canvas widgets and extension widgets).
  const toolGroups=Object.freeze({widgets:widgetFlyout});
  if (typeof window!=="undefined") window.addEventListener("waffle-palette-ready",attach);
  attach();return Object.freeze({types,meta,limits,todoAliases,keyFor,isWidget,valid,validCell,stateOK,withinBytes,fallbackOK,paint,attach,calculatorPresets,toolGroups});
})();
