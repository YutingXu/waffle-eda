"use strict";
// The Polygon pour properties dialog (polygon-pour.css) and the Polygon pour command. The pour engine is
// polygon-pour.js (WafflePolygonPour), which loads first; workers and the MCP server load only that file.
globalThis.WafflePolygonPourUI=(()=>{
  const {COPPER,partFp,outline:outlineOf,settings,make,validate,PLANE_ID,planeLayer,planeSource,planesFull,boxOf,pour,polygons,checkOrder,
    apply,pourOutcome,repouredText,repourHint,repour:solve,onFill,affected,svgPath,defaultNet,copperBefore}=globalThis.WafflePolygonPour,{pourOrder}=globalThis.WafflePCBPours;
  const finite=Number.isFinite,appearance=()=>globalThis.WafflePCBAppearance;

  // The names of a pour's settings and of their choices: the Pours panel (pour-manager-ui.js) uses them too.
  const word=(globalThis.WaffleI18n||{define:m=>k=>m[k]}).define({
    "pours.f.name":"Name","pours.f.net":"Net","pours.f.layer":"Layer","pours.f.order":"Pour order","pours.f.clearance":"Clearance",
    "pours.f.board_edge":"Board edge","pours.f.connect":"Connect pads","pours.f.connect_vias":"Connect vias","pours.f.fill":"Fill mode",
    "pours.f.dead":"Remove dead copper","pours.f.island_area":"Min island area","pours.f.necks":"Min neck width",
    "pours.f.arc":"Arc approximation","pours.f.min_prim":"Min primitive length","pours.f.rules":"Rules","pours.f.off":"Off",
    "pours.fill.solid":"Solid","pours.fill.hatched":"Hatched","pours.fill.outline":"Outline",
    "pours.style.auto":"Auto","pours.style.relief":"Relief connect","pours.style.direct":"Direct connect","pours.style.none":"No connect",
    "pours.no_net":"No net"
  });
  // ---------------------------------------------------------------- dialog
  function el(tag,attrs={},...kids){
    const n=document.createElement(tag);
    for(const [k,v] of Object.entries(attrs)){
      if(v==null||v===false)continue;
      if(k==="text")n.textContent=v;else if(k==="class")n.className=v;else if(k.startsWith("on"))n[k]=v;
      else if(k in n&&k!=="list")n[k]=v;else n.setAttribute(k,v===true?"":v);
    }
    for(const kid of kids)if(kid!=null)n.append(kid);
    return n;
  }
  function copperLayers(doc,defs){
    const names=new Set(["Top","Bottom"]);
    const take=i=>{for(const l of [i?.layer,i?.fromLayer,i?.toLayer])if(COPPER.test(l||""))names.add(l);};
    for(const i of doc.items||[]){take(i);if(i.kind==="part"){const fp=partFp(defs,i,doc);fp?.pads?.forEach(take);fp?.shapes?.forEach(take);}}
    const {index}=WaffleLayers;
    return [...names].sort((a,b)=>index(a)-index(b));
  }
  function netNames(doc,defs){
    const names=new Set();
    for(const i of doc.items||[]){
      if(i.net)names.add(i.net);
      for(const n of Object.values(i.pinNets||{}))if(n)names.add(n);
    }
    return [...names].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}));
  }
  // open(ctx): ctx = {doc, defs, project, polygon?|outline?, edit(fn), info?(text),
  //   unit?:"mm"|"mil"}. With `polygon` it edits that item;
  // with `outline` (from a Place » Polygon pour tool) it creates one. doc, defs and project are
  // read at each use: a second window replaces the objects while the dialog is open.
  function open(ctx){
    const A=globalThis.Waffle,unit=ctx.unit==="mil"?"mil":"mm";
    const existing=ctx.polygon||null;
    // Pour writes every setting, so the ones it was opened on must still be the pour's.
    const unchanged=WaffleProjectSession.holdValue(()=>{const p=existing&&ctx.doc.items.find(i=>i.id===existing.id);return p&&settings(p);});
    // A new pour starts on ground (or the busiest net) rather than No Net; the dialog says so.
    const autoNet=!existing&&!ctx.net?defaultNet(ctx.doc,ctx.defs):"";
    const base=existing?{...existing}:make(ctx.outline||[],{layer:ctx.layer&&COPPER.test(ctx.layer)?ctx.layer:"Top",net:ctx.net||autoNet,pourIndex:polygons(ctx.doc).length});
    const S=settings(base);
    const fmt=v=>A?.units?A.units.value(v,unit):+(+v).toFixed(4);
    const parse=t=>A?.units?A.units.parse(t,unit):Number(t);
    const K=globalThis.WaffleUIKit,fields=new Map();
    // A field and its caption are one library property row; its unit is inside the field.
    const typed=(key,kind,label,value,more)=>{
      const box=K.field({value,label,...more}),input=box.matches("input")?box:box.querySelector("input");
      input.inputMode="decimal";if(more?.unit)input.setAttribute("aria-description",more.unit);
      fields.set(key,{input,kind,label,blank:more?.placeholder!=null});return K.propRow(label,box);
    };
    // placeholder: what an empty field stands for.
    const length=(key,label,placeholder)=>typed(key,"length",label,placeholder!=null&&S[key]==null?"":fmt(S[key]??0),{unit,placeholder});
    const choice=(key,label,options,onChange=refresh)=>{
      const input=K.select(options,{value:String(S[key]),label,onChange});fields.set(key,{input,kind:"choice",label});return K.propRow(label,input);
    };
    const segments=(key,label,options,onChange=refresh)=>{
      const group=K.segmented(options,{value:String(S[key]),label,onChange});
      fields.set(key,{input:{get value(){return group.querySelector("[aria-checked=true]").value;},set value(v){group.select(v);}},kind:"choice",label});
      return K.propRow(label,group);
    };
    const check=(key,label,onChange=refresh)=>{
      const row=K.checkbox(label,{checked:!!S[key],onChange});fields.set(key,{input:row.querySelector("input"),kind:"bool",label});return row;
    };
    const nets=netNames(ctx.doc,ctx.defs);if(S.net&&!nets.includes(S.net))nets.unshift(S.net);
    const name=K.field({value:S.name||"",label:word("pours.f.name"),placeholder:"Polygon"});
    const preview=el("div",{class:"pp-preview","aria-label":"Pour preview"});
    const previewBadge=K.overlayLabel(""),status=el("p",{class:"pp-status",role:"status"}),problem=el("div",{class:"pp-problem"});
    // One notice says what is wrong: a value that cannot be used, or what the engine warns of.
    const tell=(tone,text)=>problem.replaceChildren(...text?[K.notice({tone,text,live:true})]:[]);
    const layerDot=K.dot(),layerLabel=el("span"),layerBadge=el("span",{class:"ui-badge"},layerDot,layerLabel),netBadge=K.badge("");
    const showWhere=()=>{
      const l=fields.get("layer").input.value,n=fields.get("net").input.value,c=appearance()?.color?.(l);
      layerLabel.textContent=WaffleLayers.name(l)||l;if(c)layerDot.style.setProperty("--swatch",c);else layerDot.style.removeProperty("--swatch");
      netBadge.textContent=n||word("pours.no_net");if(n)netBadge.dataset.tone="accent";else delete netBadge.dataset.tone;
    };
    const safe=fn=>()=>{try{return fn();}catch(e){tell("danger",e.message||String(e));return false;}};
    function refresh(){safe(()=>{run(read());})();}
    // Per-pad decisions grouped by style, with the reason and an override.
    let overrides={...S.connectOverrides};
    const connectView=el("div"),STYLE_NAMES={direct:word("pours.style.direct"),relief:word("pours.style.relief"),none:word("pours.style.none")};
    let connectOpen=true;
    function showConnections(list){
      const counts={direct:0,relief:0,none:0};for(const d of list)counts[d.style]++;
      const changed=Object.keys(overrides).length,rows=[];
      const fill=()=>{
        if(!list.length)return K.empty({text:fields.get("net").input.value?"No pads or vias of this net on the polygon layer.":"Choose a net to connect pads."});
        for(const style of ["direct","relief","none"]){
          const group=list.filter(d=>d.style===style);if(!group.length)continue;
          rows.push(el("tr",{class:"pp-group"},el("th",{colSpan:5,text:STYLE_NAMES[style]+" · "+group.length})));
          for(const d of group){
            if(rows.length>400)break;
            const sel=K.select([["","Default"],["relief","Relief"],["direct","Direct"],["none","No connect"]],{value:overrides[d.key]||"",label:"Override for "+d.label,
              onChange:v=>{if(v)overrides[d.key]=v;else delete overrides[d.key];refresh();}});
            // The reason over its detail line: the hint, if any, and where the style comes from.
            const source={auto:"Auto",rule:"Rule",polygon:"Polygon",override:"Override"}[d.source];
            rows.push(el("tr",{},el("td",{text:d.label}),el("td",{text:{th:"TH pad",smd:"SMD pad",via:"Via"}[d.kind]}),
              el("td",{},el("span",{class:"ui-row-text"},el("span",{class:"ui-row-title",text:d.reason}),el("span",{class:"ui-row-detail",text:(d.hint?d.hint+" · ":"")+source}))),
              el("td",{class:"is-number",text:d.style==="relief"?d.entries+" × "+fmt(d.spokeWidth)+" "+unit:"—"}),el("td",{},sel)));
          }
        }
        return el("div",{class:"pp-table-wrap"},el("table",{class:"ui-table pp-table"},
          el("thead",{},el("tr",{},...["Pad","Kind","Why","Spokes","Override"].map((h,i)=>el("th",{class:i===3?"is-number":null,text:h})))),el("tbody",{},...rows)));
      };
      const body=fill();
      connectView.replaceChildren(K.section("Pad connections",{collapsible:true,open:connectOpen,note:rows.length>400?"Showing the first 400 pads.":undefined,actions:[
        K.badge(counts.direct+" direct",counts.direct?"accent":undefined),K.badge(counts.relief+" relief"),
        ...counts.none?[K.badge(counts.none+" none")]:[],...changed?[K.badge(changed+" overridden","warning")]:[]]},body));
      connectView.firstElementChild.addEventListener("toggle",e=>{connectOpen=e.currentTarget.open;});
    }
    const pair=(...rows)=>el("div",{class:"pp-pair"},...rows);
    // The rows that only one fill mode uses.
    const solidRows=[typed("islandAreaThreshold","area",word("pours.f.island_area"),String(A.units.fromMm2(+S.islandAreaThreshold,unit)),{unit:unit+"²"}),
      length("neckWidth",word("pours.f.necks"),word("pours.f.off")),length("arcApproximation",word("pours.f.arc")),length("minPrimLength",word("pours.f.min_prim"))];
    const trackRow=length("hatchWidth","Track width"),hatchRows=[length("hatchPitch","Grid size"),segments("hatchAngle","Hatch angle",[[45,"45°"],[90,"90°"],[0,"0°"]])];
    const fillMode=()=>fields.get("fillMode").input.value;
    const syncFillMode=()=>{
      const mode=fillMode();
      for(const r of solidRows)r.hidden=mode!=="solid";
      trackRow.hidden=mode==="solid";
      for(const r of hatchRows)r.hidden=mode!=="hatched";
    };
    const fillRow=segments("fillMode",word("pours.f.fill"),["solid","hatched","outline"].map(m=>[m,word("pours.fill."+m)]),()=>{syncFillMode();refresh();});
    // Internal plane (powerPlane), on a Plane-type inner layer (or the layer an imported plane is on):
    // antipads and thermals start at the drill. A plane with reliefs of its own (pad, via; Altium's)
    // uses them at 45°, so the relief rows show and edit those and the angle row hides; without them
    // it uses the rows' pour reliefs.
    const planeRow=check("powerPlane","Internal plane",()=>{syncPlane();refresh();}),RELIEF={reliefEntries:"entries",reliefConductorWidth:"width",reliefAirGap:"airGap"};
    const planeGroup=S.powerPlane?.pad||S.powerPlane?.via||null;
    const planeOK=()=>{const l=fields.get("layer").input.value;return !!S.powerPlane&&l===S.layer||planeLayer(ctx.doc,l,ctx.defs);};
    let planeShown=false;
    const syncPlane=()=>{
      const ok=planeOK();planeRow.hidden=!ok;
      const show=!!planeGroup&&ok&&fields.get("powerPlane").input.checked;
      if(show!==planeShown)for(const [k,g] of Object.entries(RELIEF)){const f=fields.get(k),v=show?planeGroup[g]:S[k];f.input.value=f.kind==="length"?fmt(v):String(v);}
      planeShown=show;angleRow.hidden=show;
    };
    const styles=order=>order.map(k=>[k,word("pours.style."+k)]),angleRow=segments("reliefAngle","Angle",[[90,"90°"],[45,"45°"]]);
    const settingsView=el("div",{class:"pp-columns"},
      el("div",{},el("div",{class:"pp-figure"},preview,status,problem),
        K.section("Properties",{},K.propRow(word("pours.f.name"),name),
          choice("layer",word("pours.f.layer"),copperLayers(ctx.doc,ctx.defs).map(l=>[l,WaffleLayers.name(l)]),()=>{showWhere();syncPlane();refresh();}),planeRow,
          choice("net",word("pours.f.net"),[["",word("pours.no_net")],...nets.map(n=>[n,n])],()=>{showWhere();refresh();}),
          typed("pourIndex","number",word("pours.f.order"),String(+(+S.pourIndex).toFixed(6)))),
        K.section("Net options",{},choice("pourOverSameNet","Pour over",[["true","All same-net objects"],["false","Don't pour over same net"]]),
          check("removeDeadCopper",word("pours.f.dead")))),
      el("div",{},
        K.section("Fill",{},fillRow,pair(length("clearance",word("pours.f.clearance"),word("pours.f.rules")),length("boardClearance",word("pours.f.board_edge")),...solidRows,trackRow,...hatchRows)),
        K.section("Thermal relief and connections",{},
          pair(choice("connectStyle",word("pours.f.connect"),styles(["auto","relief","direct","none"])),choice("viaConnectStyle",word("pours.f.connect_vias"),styles(["auto","direct","relief","none"])),
            length("reliefConductorWidth","Spoke width"),length("reliefAirGap","Air gap"),segments("reliefEntries","Spokes",[[2,"2"],[4,"4"]]),angleRow))));
    syncFillMode();syncPlane();showWhere();
    fields.get("pourOverSameNet").input.value=String(!!S.pourOverSameNet);
    function read(){
      const out={name:name.value.trim()};
      for(const [key,f] of fields){
        const raw=f.input.type==="checkbox"?f.input.checked:f.input.value;
        if(f.kind==="bool")out[key]=!!raw;
        else if(f.kind==="choice"){
          out[key]=key==="reliefEntries"||key==="reliefAngle"?+raw:key==="pourOverSameNet"?raw==="true":raw;
        }else{
          const t=String(raw).trim();
          if(!t&&f.blank){out[key]=null;continue;}
          const v=f.kind==="length"?parse(t):f.kind==="area"?A.units.toMm2(Number(t),unit):Number(t);
          if(!finite(v)||(key!=="pourIndex"&&v<0)||Math.abs(v)>1000)throw Error(f.label+" needs a value between 0 and "+(f.kind==="length"?A.units.format(1000,unit):f.kind==="area"?A.units.fromMm2(1000,unit)+" "+unit+"²":1000)+".");
          out[key]=v;
        }
      }
      // A plane keeps what it had (its number on the same layer, its reliefs); a new plane or a new
      // layer takes the layer's number. A relief row that shows the plane's own reliefs and was
      // changed sets that one value for pads and vias; the pour's reliefs stay as they were.
      if(out.powerPlane&&planeOK()){
        let plane=S.powerPlane||{};
        if(out.layer!==S.layer||!PLANE_ID.test(plane.sourceLayer||"")){const s=planeSource(ctx.doc,out.layer,base.id);if(!s)throw planesFull(out.layer);plane={...plane,sourceLayer:s};}
        if(planeShown){
          const changed={};
          for(const [k,n] of Object.entries(RELIEF)){const v=out[k];out[k]=S[k];if(n==="entries"?v!==planeGroup.entries:Math.abs(v-parse(fmt(planeGroup[n])))>1e-9)changed[n]=v;}
          out.reliefAngle=S.reliefAngle;
          if(Object.keys(changed).length){plane={...plane};for(const k of ["pad","via"])plane[k]={...(plane[k]||planeGroup),...changed};}
        }
        out.powerPlane=plane;
      }else out.powerPlane=undefined;
      if(out.reliefConductorWidth<=0&&out.connectStyle==="relief")throw Error("Spoke width must be greater than zero.");
      if(out.arcApproximation<=0)throw Error("Arc approximation must be greater than zero.");
      if(out.clearance===null)out.clearance=undefined;
      out.connectOverrides=Object.keys(overrides).length?{...overrides}:undefined;
      out.hatchAngle=+out.hatchAngle;
      if(out.neckWidth===null||out.neckWidth===0)out.neckWidth=undefined;else if(out.neckWidth>5)throw Error("Min neck width needs a width up to "+A.units.format(5,unit)+".");
      if(out.fillMode==="outline"&&!(out.hatchWidth>0))throw Error("An outline needs a track width above zero.");
      if(out.fillMode==="hatched"&&!(out.hatchWidth>0&&out.hatchWidth<out.hatchPitch))throw Error("The hatch track width must be above zero and below the grid size.");
      return out;
    }
    function draft(values){
      const p={...base,...values};if(values.clearance===undefined)delete p.clearance;
      if(values.connectOverrides===undefined)delete p.connectOverrides;
      if(values.neckWidth===undefined)delete p.neckWidth;
      if(values.powerPlane===undefined)delete p.powerPlane;
      if(!values.name)delete p.name;
      return p;
    }
    function showPreview(regions,p,decisions=[]){
      const pts=outlineOf(p),board=ctx.doc.outline?.length>=3?ctx.doc.outline:[];
      const all=[...pts,...board];if(!all.length){preview.replaceChildren();return;}
      const b=boxOf(all.flatMap(q=>[+q[0],+q[1]])),pad=Math.max(b[2]-b[0],b[3]-b[1])*.04+.1;
      const ns="http://www.w3.org/2000/svg",svg=document.createElementNS(ns,"svg");
      svg.setAttribute("viewBox",[b[0]-pad,b[1]-pad,b[2]-b[0]+pad*2,b[3]-b[1]+pad*2].join(" "));
      svg.setAttribute("preserveAspectRatio","xMidYMid meet");
      const add=(d,cls,style)=>{const n=document.createElementNS(ns,"path");n.setAttribute("d",d);n.setAttribute("class",cls);if(style)n.setAttribute("style",style);svg.append(n);};
      const poly=q=>q.map((v,i)=>(i?"L":"M")+v[0]+" "+v[1]).join("")+"Z";
      if(board.length)add(poly(board),"pp-board");
      add(svgPath(regions),"pp-copper","color:"+(appearance()?.color?.(p.layer)||"currentColor"));
      if(pts.length>=3)add(poly(pts),"pp-outline");
      const r=Math.max(b[2]-b[0],b[3]-b[1])*.006+.05;
      for(const d of decisions){if(!d.at)continue;const c=document.createElementNS(ns,"circle");
        c.setAttribute("cx",String(d.at[0]));c.setAttribute("cy",String(d.at[1]));c.setAttribute("r",String(r));c.setAttribute("class","pp-mark pp-"+d.style);svg.append(c);}
      previewBadge.textContent=p.layer+" · "+word("pours.fill."+(p.fillMode||"solid"));
      preview.replaceChildren(svg,previewBadge);
    }
    function run(values){
      const p=draft(values),stats={},{doc}=ctx;
      const regions=pour(doc,ctx.defs,p,{project:ctx.project,unit,poured:copperBefore(doc,p),stats});
      showPreview(regions,p,stats.connections||[]);showConnections(stats.connections||[]);
      const removed=stats.deadIslands||0;
      status.textContent=regions.length+" region"+(regions.length===1?"":"s")+" · "+removed+" dead island"+(removed===1?"":"s")+" removed";
      tell("warning",stats.warning);
      return regions;
    }
    const d=globalThis.WaffleShell.dialog({title:"Polygon pour",size:"large",labelWidth:120,className:"polygon-pour-dialog",badges:[layerBadge,netBadge],body:[settingsView,connectView],actions:[
      {label:"Preview",role:"utility",run:()=>{refresh();return false;}},
      {label:"Cancel",role:"dismiss"},
      {label:"Pour",role:"primary",default:false,run:safe(()=>{
          const values=read();
          if(outlineOf(base).length<3)throw Error("The polygon outline needs at least three vertices.");
          if(!unchanged())throw Error("The polygon pour changed. Reopen its properties.");
          const {doc,defs}=ctx;
          let result,item,only;
          // A refused edit (another draft, a locked object) has already said why; the dialog stays open.
          const accepted=ctx.edit(()=>{
            const order=pourOrder(doc);
            item=existing&&(doc.items||[]).find(i=>i.id===existing.id);
            if(!item){item=base;doc.items.push(item);}
            for(const [k,v] of Object.entries(values)){if(v===undefined||(k==="name"&&!v))delete item[k];else item[k]=v;}
            validate(item);
            checkOrder(order,pourOrder(doc));
            // Pour on commit in the same undo step: this polygon and every pour it
            // affects (a new pour fills at once; Altium pours on OK).
            only=affected(doc,[item.id],defs);
            result=apply(doc,defs,{project:ctx.project,only});
          },undefined,()=>[{doc,items:[item,...only],fields:["pcbDrawing","sourcePourSignature"]}]);
          if(accepted===false)return false;
          const n=pourOutcome(result).regions;
          const warn=Object.values(result?.stats?.polygons||{}).map(x=>x.warning).filter(Boolean);
          ctx.info?.(repouredText(result,"Polygon poured · "+n+" region"+(n===1?"":"s")+(warn.length?" · Warning: "+warn.join(" "):"")));
        })}]});
    refresh();
    return d;
  }

  // Opens it on the board in front of host: o = {polygon}, or {outline, layer} for a new pour.
  const openOn = (host, o) => open(Object.assign(WaffleProjectSession.command(host), {unit: host.units()}, o));

  // Work that ends with the copper of a board, as one job: the status bar shows its progress and Cancel once it takes
  // long. work({signal}) -> a promise, which this one follows; a cancel ends it with an error marked cancelled.
  function job(label,doc,work){
    const handle=WaffleJobHost.task(async({signal,show})=>{
      show({done:0,total:0});
      const off=onFill(doc,show);
      try{return await work({signal});}finally{off();}
    });
    WaffleUIKit.statusJob(handle,()=>label);
    return handle.done;
  }
  // WafflePolygonPour.repour as a job, with its own arguments. info hears what came of it, not that it began.
  async function repour(doc,defs,options,edit,info){
    const say=text=>{if(!text.endsWith("…"))info(text);};
    try{return await job("Repouring polygon pours",doc,({signal})=>solve(doc,defs,{...options,signal},edit,say));}
    catch(error){if(!error.cancelled)throw error;info("Repour cancelled.");}
  }
  // A Save that waits for `copper`, the refill under way or due. Saves that wait for the same one share the job; a
  // cancel ends them and leaves the refill.
  let finishing=null;
  function finishPours(copper){
    if(finishing?.copper!==copper){
      const mine=finishing={copper,done:job("Updating copper pours",null,()=>copper)},over=()=>{if(finishing===mine)finishing=null;};
      mine.done.then(over,over);
    }
    return finishing.done;
  }
  // Repour Selected (pour context menu, Tools › Polygon pours): the selected pours only.
  async function repourSelected(host){
    const d=host.doc?.();
    if(!d||d.kind!=="pcb"){host.info?.("Open a board layout first.");return;}
    const sel=new Set(host.selection?.()||[]),picked=(d.items||[]).filter(i=>i.kind==="polygon"&&sel.has(i.id)&&!i.cutout);
    host.settle?.();
    const defs=host.defs(),only=affected(d,picked.map(i=>i.id),defs);
    let r;
    try{r=await repour(d,defs,{project:host.project?.(),only},fn=>host.edit(fn,undefined,()=>repourHint(d,only)),m=>host.info?.(m));}catch(e){host.info?.(e.message);return;}
    if(!r)return;
    const name=p=>p.name||((p.net||word("pours.no_net"))+" on "+p.layer),more=only.length-picked.length;
    host.info?.(repouredText(r,"Repoured "+(picked.length===1?name(picked[0]):picked.length+" pours")+(more>0?" and "+more+" later pour"+(more===1?"":"s")+" on the same layer":"")+".",d,defs));
  }
  if(typeof document!=="undefined")WaffleNavCommon.ready(host=>host.registerAction("repour-selected",()=>repourSelected(host)));

  // Place a new pour or edit the selected one. Repour All commits a single undo step.
  function command(action, ctx, selected, layer) {
    const {doc, defs, project, edit, info} = ctx;
    if (action === "repour") return repour(doc, defs, {project}, fn => edit(fn, undefined, () => repourHint(doc)), info);
    const draw = globalThis.WafflePCBDrawUI;
    if (draw?.drawPour) { draw.drawPour(); return; }
    if (selected?.kind === "polygon") { open(Object.assign(ctx, {unit: project.units, polygon: selected})); return; }
    if (!doc.outline?.length) { info("Set the board perimeter first."); return; }
    open(Object.assign(ctx, {unit: project.units, layer, outline: doc.outline.map(p => [...p])}));
  }

  return Object.freeze({word,open,openOn,command,repour,finishPours,repourSelected});
})();
