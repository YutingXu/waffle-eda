"use strict";
globalThis.WaffleSymbols = (() => {
  const families = new Set(["resistor", "capacitor"]);
  const choices = {
    resistor: [["source","Library drawing"],["iec","IEC rectangle"],["ansi","ANSI zigzag"]],
    capacitor: [["source","Library drawing"],["parallel","Parallel plates"]]
  };
  const options = [["","Keep library drawing"],["resistor","Resistor"],["capacitor","Non-polar capacitor"]];
  function keyFor(def) {
    // Component instances of the same source library symbol can have different
    // geometry and IDs across documents. Each adapts to its own pin endpoints.
    const template = def.catalogueId || def.id;
    if (!def.sourceName && ["std-r","std-c"].includes(template)) return template;
    return JSON.stringify([def.name.trim().toLowerCase(),(def.prefix || "").trim().toUpperCase()]);
  }
  function preferences(project) {
    const stored = project.symbolPreferences || {};
    const mapped = new Map([["std-r","resistor"],["std-c","capacitor"]]);
    for (const row of Array.isArray(stored.mappings) ? stored.mappings : []) {
      if (Array.isArray(row) && typeof row[0] === "string" && (row[1] === "" || families.has(row[1]))) mapped.set(row[0],row[1]);
    }
    const preset = kind => choices[kind].some(([value]) => value === stored[kind]) ? stored[kind] : "source";
    return {resistor:preset("resistor"),capacitor:preset("capacitor"),mappings:[...mapped]};
  }
  function incompatibility(symbol, family) {
    const pins=symbol.pins;
    if (pins.length !== 2) return "requires exactly two pins";
    if (pins.some(p=>!String(p.number).trim()) || pins[0].number===pins[1].number) return "requires two distinct pin numbers";
    if (pins.some(p=>p.hidden)) return "contains a hidden pin";
    if (pins.some(p=>p.electrical!=null && p.electrical!==4)) return "contains an electrically active pin";
    if (family==="capacitor" && pins.some(p=>/^(\+|-|−|pos(itive)?|neg(ative)?|anode|cathode)$/i.test(String(p.name||"").trim()) ||
      /^(\+|-|−)$/.test(p.number))) return "has marked polarity";
    const [[x1,y1],[x2,y2]]=pins.map(p=>[p.x,p.y]);
    if (![x1,y1,x2,y2].every(Number.isFinite) || Math.hypot(x2-x1,y2-y1)<0.01) return "has overlapping or invalid pin positions";
    return "";
  }
  function drawing(symbol, style) {
    const [a,b]=symbol.pins;
    const span=Math.hypot(b.x-a.x,b.y-a.y), c=(b.x-a.x)/span, s=(b.y-a.y)/span;
    const cx=(a.x+b.x)/2, cy=(a.y+b.y)/2, factor=Math.min(1,span/7.62);
    const map=([x,y])=>[cx+factor*(x*c-y*s),cy+factor*(x*s+y*c)];
    const path=(points,closed=false,fill=false,role="body")=>({kind:"path",style:role,points,closed,fill});
    const shape=(points,closed=false,fill=false)=>path(points.map(map),closed,fill);
    const edge=style==="parallel" ? .54 : 2.54;
    // Leads are pins: Altium draws them black, apart from the navy device artwork.
    const leads=[path([[a.x,a.y],map([-edge,0])],false,false,"pin"),path([map([edge,0]),[b.x,b.y]],false,false,"pin")];
    if (style==="parallel") return [...leads,shape([[-edge,-1.85],[-edge,1.85]]),shape([[edge,-1.85],[edge,1.85]])];
    if (style==="iec") return [...leads,shape([[-edge,-.95],[edge,-.95],[edge,.95],[-edge,.95]],true)];
    const zig=[[-edge,0]];
    for(let n=0;n<6;n++)zig.push([-edge+(n+.5)*2*edge/6,n%2?.93:-.93]);
    return [...leads,shape([...zig,[edge,0]])];
  }
  // Returns {changed, skipped, defs}: defs are the definitions it changed.
  function applyPreferences(project,settings) {
    if(!settings && !project.symbolPreferences)return {changed:0,skipped:[],defs:[]};
    const chosen=preferences({symbolPreferences:settings || project.symbolPreferences});
    const mapped=new Map(chosen.mappings), skipped=new Set(), defs=[];
    let changed=0;
    for(const def of project.library){
      if(!def.symbol)continue;
      const family=mapped.get(keyFor(def)),style=family?chosen[family]:"source";
      if(!style || style==="source"){
        if(def.sourceSymbolShapes){
          def.symbol={...def.symbol,shapes:def.sourceSymbolShapes};
          delete def.sourceSymbolShapes;globalThis.WaffleLibraryStore?.invalidate?.(def);changed++;defs.push(def);
        }
        continue;
      }
      const why=incompatibility(def.symbol,family);
      if(why){skipped.add(def.name+" — "+why);continue;}
      const shapes=drawing(def.symbol,style);
      if(JSON.stringify(def.symbol.shapes)===JSON.stringify(shapes))continue;
      if(!def.sourceSymbolShapes)def.sourceSymbolShapes=def.symbol.shapes;
      def.symbol={...def.symbol,shapes};
      globalThis.WaffleLibraryStore?.invalidate?.(def);
      changed++;defs.push(def);
    }
    project.symbolPreferences=chosen;
    return {changed,skipped:[...skipped],defs};
  }
  // Symbol styles: the default drawing of each family, each with its preview on the paper face under its select, and the
  // drawing each library symbol maps to. Apply to project writes the definitions; symbols it skips are listed after.
  async function open(ctx) {
    const {project,edit,info}=ctx, prefs=preferences(project), mapped=new Map(prefs.mappings), unchanged=WaffleProjectSession.holdValue(()=>preferences(ctx.project));
    const K=globalThis.WaffleUIKit||await WaffleLazy.need("WaffleUIKit"), node=(tag,text,cls)=>WaffleNavCommon.el(tag,text,cls);
    if(ctx.isCurrent?.()===false)return;
    const groups=new Map();
    for(const d of project.library){
      if(!d.symbol)continue;
      const key=keyFor(d);if(!groups.has(key))groups.set(key,{key,def:d,count:0});groups.get(key).count++;
    }
    const previews={};
    function redraw(){
      for(const [family,id] of [["resistor","std-r"],["capacitor","std-c"]]){
        const base=globalThis.WaffleParts?.catalogue.find(d=>d.id===id),canvas=previews[family];
        if(!base||!canvas||!globalThis.WaffleCanvas?.preview)continue;
        const def=prefs[family]==="source"?base:{...base,symbol:{...base.symbol,shapes:drawing(base.symbol,prefs[family])}};
        WaffleCanvas.preview(canvas,def,"schematic");
      }
    }
    const defaults=[["resistor","Resistors"],["capacitor","Non-polar capacitors"]].flatMap(([family,label])=>{
      const well=node("div",null,"ui-cad-well symbol-style-preview"),canvas=previews[family]=node("canvas");
      well.dataset.face="paper";canvas.width=100;canvas.height=44;canvas.setAttribute("aria-label",family+" preview");well.append(canvas);
      return [K.propRow(label,K.select(choices[family],{value:prefs[family],label,onChange:v=>{prefs[family]=v;redraw();}})),K.propRow("",well)];
    });
    const search=K.search({placeholder:"Filter symbols",label:"Find a library symbol"});
    const rows=node("div");
    function renderRows(){
      const term=search.input.value.trim().toLowerCase();
      const entries=[...groups.values()].filter(({def})=>(def.name+" "+(def.prefix||"")).toLowerCase().includes(term));
      entries.sort((a,b)=>Number(Boolean(mapped.get(b.key)))-Number(Boolean(mapped.get(a.key)))||a.def.name.localeCompare(b.def.name));
      rows.replaceChildren(...entries.map(({key,def,count})=>{
        const name=def.name+(count>1?" ("+count+")":"");
        return K.propRow(name,K.select(options,{value:mapped.get(key)||"",label:"Mapping for "+name,onChange:v=>mapped.set(key,v)}));
      }));
      if(!entries.length)rows.append(K.empty({text:groups.size?"No library symbols match “"+search.input.value.trim()+"”.":"This project has no library symbols to map yet. Place a component first."}));
    }
    // Enter in the filter filters; it never applies the dialog.
    search.input.addEventListener("keydown",e=>{if(e.key==="Enter"){e.preventDefault();e.stopPropagation();}});
    search.input.addEventListener("input",renderRows);renderRows();
    const d=WaffleShell.dialog({title:"Symbol styles",frame:"banded",labelWidth:160,
      body:[node("p","Choose the drawings used by mapped symbols across this project."),K.section("Default drawings",{},...defaults),K.section("Library mappings",{actions:[search]},rows)],
      actions:[{label:"Cancel",role:"dismiss"},{label:"Apply to project",role:"primary",run:()=>{
        const settings={...prefs,mappings:[...mapped]};
        let report;
        if(!unchanged()){info("The symbol styles changed. Reopen Symbol styles.");return false;}
        if(edit(()=>{report=applyPreferences(ctx.project,settings);},undefined,()=>[{library:report.defs},{fields:["symbolPreferences"]}])===false)return false;
        const msg=report.changed+" symbol definition"+(report.changed===1?"":"s")+" updated.";
        info(msg);if(!report.skipped.length)return;
        d.update({body:[node("p",msg),node("p","These symbols kept their library drawings."),...report.skipped.map(message=>node("p",message))],
          actions:[{label:"Close",role:"dismiss"}]});
        return false;
      }}]});
    redraw();
    return d;
  }
  return {open,applyPreferences,preferences,keyFor};
})();
