"use strict";
// The Polygon pour properties dialog (polygon-pour.css) and the Polygon pour command. The pour engine is
// polygon-pour.js (WafflePolygonPour), which loads first; workers and the MCP server load only that file.
globalThis.WafflePolygonPourUI=(()=>{
  const {COPPER,partFp,outline:outlineOf,settings,make,validate,PLANE_ID,planeLayer,planeSource,planesFull,boxOf,pour,polygons,checkOrder,
    apply,pourOutcome,repouredText,repourHint,repour:solve,onFill,affected,svgPath,defaultNet,copperBefore}=globalThis.WafflePolygonPour,{pourOrder}=globalThis.WafflePCBPours;
  const finite=Number.isFinite,appearance=()=>globalThis.WafflePCBAppearance;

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
    const fields=new Map();
    const length=(key,label,opts={})=>{
      const input=el("input",{class:"ui-field ui-field-number",type:"text",inputMode:"decimal",value:opts.blank&&S[key]==null?"":fmt(S[key]??0),placeholder:opts.placeholder||"","aria-label":label,"aria-description":unit});
      fields.set(key,{input,kind:"length",label,blank:opts.blank});
      return el("label",{class:"ui-prop-row pp-field"},el("span",{text:label}),el("span",{class:"pp-input ui-field-measure"},input,el("small",{class:"ui-field-unit",text:unit})));
    };
    const number=(key,label,area)=>{
      const suffix=area?unit+"²":undefined;
      const input=el("input",{class:"ui-field ui-field-number",type:"text",inputMode:"decimal",value:String(area?A.units.fromMm2(+S[key],unit):+(+S[key]).toFixed(6)),"aria-label":label,"aria-description":suffix||undefined});
      fields.set(key,{input,kind:area?"area":"number",label});
      if(!suffix)return el("label",{class:"ui-prop-row pp-field"},el("span",{text:label}),input);
      return el("label",{class:"ui-prop-row pp-field"},el("span",{text:label}),el("span",{class:"pp-input ui-field-measure"},input,el("small",{class:"ui-field-unit",text:suffix})));
    };
    const choice=(key,label,options,cls="")=>{
      const select=el("select",{class:"ui-field","aria-label":label});
      for(const [v,t] of options)select.add(new Option(t,String(v)));
      select.value=String(S[key]);fields.set(key,{input:select,kind:"choice",label,options});
      return el("label",{class:"ui-prop-row pp-field"+(cls?" "+cls:"")},el("span",{text:label}),select);
    };
    const segChoice=(key,label,options,onChange)=>{
      let cur=String(S[key]);
      const grp=el("div",{class:"ui-segmented",role:"radiogroup","aria-label":label});
      const btns=options.map(([v,t])=>{
        const b=el("button",{class:"ui-segment",type:"button",role:"radio","aria-checked":String(String(v)===cur),text:t});
        b.onclick=()=>{cur=String(v);btns.forEach(([val,btn])=>{btn.setAttribute("aria-checked",String(String(val)===cur));btn.tabIndex=String(val)===cur?0:-1;});onChange?.();};
        b.tabIndex=String(v)===cur?0:-1;grp.append(b);return [v,b];
      });
      fields.set(key,{input:{get value(){return cur;},set value(v){cur=String(v);btns.forEach(([val,btn])=>{btn.setAttribute("aria-checked",String(String(val)===cur));btn.tabIndex=String(val)===cur?0:-1;});}},kind:"choice",label,options});
      return el("div",{class:"ui-prop-row pp-field"},el("span",{text:label}),grp);
    };
    const check=(key,label)=>{
      const input=el("input",{class:"ui-checkbox",type:"checkbox",checked:!!S[key]});fields.set(key,{input,kind:"bool",label});
      return el("label",{class:"ui-checkbox-row pp-check"},input,el("span",{text:label}));
    };
    const nets=netNames(ctx.doc,ctx.defs);if(S.net&&!nets.includes(S.net))nets.unshift(S.net);
    const name=el("input",{class:"ui-field",type:"text",value:S.name||"","aria-label":"Name",placeholder:"Polygon"});
    const preview=el("div",{class:"pp-preview","aria-label":"Pour preview"});
    const previewBadge=el("span",{class:"ui-overlay-label"});
    const status=el("p",{class:"pp-status",role:"status"});
    const layerDot=el("span",{class:"ui-dot"});
    const setLayerSwatch=l=>{const c=appearance()?.color?.(l);if(c)layerDot.style.setProperty("--swatch",c);else layerDot.style.removeProperty("--swatch");};
    setLayerSwatch(S.layer);
    const layerLabel=el("span",{text:WaffleLayers.name(S.layer)||S.layer});
    const layerBadge=el("span",{class:"ui-badge"},layerDot,layerLabel);
    const netBadge=el("span",{class:"ui-badge","data-tone":S.net?"accent":undefined,text:S.net||"No Net"});
    const orderSub=el("span",{class:"pp-order-sub",text:"Order #"+S.pourIndex});
    const safe=fn=>()=>{try{fn();}catch(e){status.textContent=e.message||String(e);status.dataset.kind="error";}};
    const refresh=()=>safe(()=>run(read()))();
    // Per-pad decisions grouped by style, with the reason and an override.
    let overrides={...S.connectOverrides};
    const connectView=el("details",{class:"pp-connect",open:true});
    const STYLE_NAMES={direct:"Direct connect",relief:"Relief connect",none:"No connect"};
    function showConnections(list){
      const counts={direct:0,relief:0,none:0};for(const d of list)counts[d.style]++;
      const summary=el("summary",{class:"pp-conn-summary ui-disclosure-marker"},
        el("strong",{text:"Pad Connections"}),
        el("span",{class:"ui-badge","data-tone":counts.direct?"accent":undefined,text:counts.direct+" direct"}),
        el("span",{class:"ui-badge",text:counts.relief+" relief"}),
        ...(counts.none?[el("span",{class:"ui-badge",text:counts.none+" none"})]:[]),
        ...(Object.keys(overrides).length?[el("span",{class:"ui-badge","data-tone":"warning",text:Object.keys(overrides).length+" overridden"})]:[]),
        el("span",{class:"pp-conn-hint",text:"Per-pad overrides"}));
      WaffleUI.labelBy(summary.firstElementChild,connectView,summary);
      connectView.replaceChildren(summary);
      if(!list.length){connectView.append(el("p",{class:"pp-note",text:fields.get("net").input.value?"No pads or vias of this net on the polygon layer.":"Choose a net to connect pads."}));return;}
      const table=el("table",{class:"ui-table pp-table"}),head=el("tr");
      WaffleUI.labelBy(summary.firstElementChild,table);
      for(const h of ["Pad","Kind","Why","Spokes","Override"])head.append(el("th",{text:h}));
      const tbody=el("tbody");table.append(el("thead",{},head),tbody);
      let shown=0;
      for(const style of ["direct","relief","none"]){
        const group=list.filter(d=>d.style===style);if(!group.length)continue;
        tbody.append(el("tr",{class:"pp-group"},el("th",{colSpan:5,text:STYLE_NAMES[style]+" ("+group.length+")"})));
        for(const d of group){
          if(++shown>400)break;
          const sel=el("select",{class:"ui-field","aria-label":"Override for "+d.label});
          for(const [v,t] of [["","Default"],["relief","Relief"],["direct","Direct"],["none","No connect"]])sel.add(new Option(t,v));
          sel.value=overrides[d.key]||"";
          sel.onchange=safe(()=>{if(sel.value)overrides[d.key]=sel.value;else delete overrides[d.key];run(read());});
          // The reason over its detail line: the hint, if any, and where the style comes from.
          const detail=el("span",{class:"ui-row-detail"},el("span",{class:"pp-source",text:{auto:"Auto",rule:"Rule",polygon:"Polygon",override:"Override"}[d.source]}));
          if(d.hint)detail.prepend(d.hint+" · ");
          const why=el("td",{class:"pp-why"},el("span",{class:"ui-row-text"},el("span",{class:"ui-row-title",text:d.reason}),detail));
          const tr=el("tr",{},el("td",{class:"pp-pad",text:d.label}),el("td",{text:{th:"TH pad",smd:"SMD pad",via:"Via"}[d.kind]}),why,
            el("td",{class:"pp-num",text:d.style==="relief"?d.entries+" × "+fmt(d.spokeWidth)+" "+unit:"—"}),el("td",{},el("label",{class:"ui-field-row"},sel)));
          if(d.source==="override")tr.dataset.override="";
          tbody.append(tr);
        }
      }
      connectView.append(el("div",{class:"pp-table-wrap"},table));
      if(shown>400)connectView.append(el("p",{class:"pp-note",text:"Showing the first 400 pads."}));
    }
    const section=(title,...rows)=>el("section",{class:"ui-section pp-section"},el("div",{class:"ui-section-head"},el("h3",{class:"ui-section-title",text:title})),el("div",{class:"pp-rows"},...rows));
    const pair=(a,b)=>el("div",{class:"pp-inline-2"},a,b);
    let fillMode=S.fillMode||"solid";
    const fillModes=[["solid","Solid (Copper)"],["hatched","Hatched (Tracks)"],["outline","Outline Only"]];
    const fillSeg=el("div",{class:"ui-segmented pp-fill-seg",role:"radiogroup","aria-label":"Fill mode"});
    const solidOnlyRows=[
      pair(number("islandAreaThreshold","Min island",true),length("neckWidth","Remove necks",{blank:true,placeholder:"Off"})),
      pair(length("arcApproximation","Arc approx."),length("minPrimLength","Min primitive"))
    ];
    const hatchTrackRow=length("hatchWidth","Track width");
    const hatchPitchRow=length("hatchPitch","Grid size");
    const hatchAngleWrap=el("div",{class:"pp-inline-2"},segChoice("hatchAngle","Hatch angle",[[45,"45°"],[90,"90°"],[0,"0°"]],refresh));
    const hatchRows=el("div",{class:"pp-rows pp-hatch-rows"},pair(hatchTrackRow,hatchPitchRow),hatchAngleWrap);
    const syncFillMode=()=>{
      for(const [m,b] of fillBtns){b.setAttribute("aria-checked",String(fillMode===m));b.tabIndex=fillMode===m?0:-1;}
      for(const r of solidOnlyRows)r.hidden=fillMode!=="solid";
      hatchRows.hidden=fillMode==="solid";
      hatchPitchRow.hidden=fillMode!=="hatched";
      hatchAngleWrap.hidden=fillMode!=="hatched";
    };
    const fillBtns=fillModes.map(([m,label])=>{
      const b=el("button",{class:"ui-segment",type:"button",role:"radio","aria-checked":String(fillMode===m),text:label});
      b.onclick=()=>{fillMode=m;syncFillMode();refresh();};fillSeg.append(b);return [m,b];
    });
    const head=el("header",{class:"pp-head"},
      el("h2",{class:"ui-dialog-title",text:"Polygon pour"}),layerBadge,netBadge,el("span",{class:"pp-spacer"}),orderSub);
    const layerRow=choice("layer","Layer",copperLayers(ctx.doc,ctx.defs).map(l=>[l,WaffleLayers.name(l)]));
    const netRow=choice("net","Connect to net",[["","No Net"],...nets.map(n=>[n,n])]);
    const orderRow=number("pourIndex","Pour order","");
    const pourOverRow=choice("pourOverSameNet","Pour over",[["true","All same-net objects"],["false","Don't pour over same net"]]);
    const deadCopperRow=check("removeDeadCopper","Remove dead copper");
    // Internal plane (powerPlane), on a Plane-type inner layer (or the layer an imported plane is on):
    // antipads and thermals start at the drill. A plane with reliefs of its own (pad, via; Altium's)
    // uses them at 45°, so the relief rows show and edit those and the angle row hides; without them
    // it uses the rows' pour reliefs.
    const planeRow=check("powerPlane","Internal plane"),RELIEF={reliefEntries:"entries",reliefConductorWidth:"width",reliefAirGap:"airGap"};
    const planeGroup=S.powerPlane?.pad||S.powerPlane?.via||null;
    const planeOK=()=>{const l=fields.get("layer").input.value;return !!S.powerPlane&&l===S.layer||planeLayer(ctx.doc,l,ctx.defs);};
    let planeShown=false;
    const syncPlane=()=>{
      const ok=planeOK();planeRow.hidden=!ok;
      const show=!!planeGroup&&ok&&fields.get("powerPlane").input.checked;
      if(show!==planeShown)for(const [k,g] of Object.entries(RELIEF)){const f=fields.get(k),v=show?planeGroup[g]:S[k];f.input.value=f.kind==="length"?fmt(v):String(v);}
      planeShown=show;angleRow.hidden=show;
    };
    const padStyleRow=choice("connectStyle","Pads",[["auto","Auto (smart)"],["relief","Relief Connect"],["direct","Direct Connect"],["none","No Connect"]]);
    const viaStyleRow=choice("viaConnectStyle","Vias",[["auto","Auto (smart)"],["direct","Direct Connect"],["relief","Relief Connect"],["none","No Connect"]]);
    const angleRow=segChoice("reliefAngle","Angle",[[90,"90°"],[45,"45°"]],refresh);
    fields.get("layer").input.addEventListener("change",()=>{const v=fields.get("layer").input.value;setLayerSwatch(v);layerLabel.textContent=WaffleLayers.name(v);syncPlane();refresh();});
    fields.get("powerPlane").input.addEventListener("change",()=>{syncPlane();refresh();});
    fields.get("net").input.addEventListener("change",()=>{const v=fields.get("net").input.value;netBadge.textContent=v||"No Net";if(v)netBadge.dataset.tone="accent";else delete netBadge.dataset.tone;refresh();});
    fields.get("pourIndex").input.addEventListener("input",()=>{orderSub.textContent="Order #"+(fields.get("pourIndex").input.value.trim()||"0");});
    for(const k of ["pourOverSameNet","removeDeadCopper","connectStyle","viaConnectStyle"])fields.get(k).input.addEventListener("change",refresh);
    const dlg=el("dialog",{class:"ui-dialog work-dialog polygon-pour-dialog","aria-label":"Polygon pour"},
      head,
      el("div",{class:"pp-body ui-dialog-body"},
        el("div",{class:"pp-left"},
          el("div",{class:"pp-preview-wrap"},preview,status),
          section("Properties",
            el("label",{class:"ui-prop-row pp-field"},el("span",{text:"Name"}),name),
            layerRow,planeRow,netRow,orderRow),
          section("Net Options",
            pourOverRow,
            deadCopperRow)),
        el("div",{class:"pp-right"},
          section("Fill Mode",
            fillSeg,
            pair(length("clearance","Clearance",{blank:true,placeholder:"Rules"}),length("boardClearance","Board edge")),
            ...solidOnlyRows,
            hatchRows),
          section("Thermal Relief & Connections",
            pair(padStyleRow,viaStyleRow),
            pair(segChoice("reliefEntries","Spokes",[[2,"2"],[4,"4"]],refresh),angleRow),
            pair(length("reliefConductorWidth","Spoke width"),length("reliefAirGap","Air gap")))),
        connectView));
    syncFillMode();syncPlane();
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
      if(out.arcApproximation<=0)throw Error("Arc approx. must be greater than zero.");
      if(out.clearance===null)out.clearance=undefined;
      out.connectOverrides=Object.keys(overrides).length?{...overrides}:undefined;
      out.fillMode=fillMode;out.hatchAngle=+out.hatchAngle;
      if(out.neckWidth===null||out.neckWidth===0)out.neckWidth=undefined;else if(out.neckWidth>5)throw Error("Remove necks needs a width up to "+A.units.format(5,unit)+".");
      if(out.fillMode==="outline"&&!(out.hatchWidth>0))throw Error("Outline Only needs a Track width above zero.");
      if(out.fillMode==="hatched"&&!(out.hatchWidth>0&&out.hatchWidth<out.hatchPitch))throw Error("Hatch Track width must be above zero and below the Grid size.");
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
      previewBadge.textContent=p.layer+" · "+(p.fillMode==="hatched"?"Hatched":p.fillMode==="outline"?"Outline":"Solid");
      preview.replaceChildren(svg,previewBadge);
    }
    function run(values){
      const p=draft(values),stats={},{doc}=ctx;
      const regions=pour(doc,ctx.defs,p,{project:ctx.project,unit,poured:copperBefore(doc,p),stats});
      showPreview(regions,p,stats.connections||[]);showConnections(stats.connections||[]);
      status.textContent=regions.length+" region"+(regions.length===1?"":"s")+" · "+(stats.deadIslands||0)+" dead island"+(stats.deadIslands===1?"":"s")+" removed · "+Math.round(stats.ms||0)+" ms";
      if(stats.warning){status.textContent+=" · Warning: "+stats.warning;status.dataset.kind="warning";}else delete status.dataset.kind;
      return regions;
    }
    const button=(text,fn,variant)=>{const b=el("button",{class:"ui-button",type:"button",text});if(variant)b.dataset.variant=variant;b.onclick=safe(fn);return b;};
    dlg.append(el("div",{class:"pp-foot"},
      button("Preview",()=>run(read())),
      el("div",{class:"ui-dialog-actions pp-foot-actions"},
        button("Cancel",()=>dlg.close()),
        button("Pour",()=>{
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
          if(accepted===false)return;
          const n=pourOutcome(result).regions;
          const warn=Object.values(result?.stats?.polygons||{}).map(x=>x.warning).filter(Boolean);
          ctx.info?.(repouredText(result,"Polygon poured · "+n+" region"+(n===1?"":"s")+" · "+Math.round(result?.stats?.ms||0)+" ms"+(warn.length?" · Warning: "+warn.join(" "):"")));
          dlg.close();
        },"primary"))));
    dlg.addEventListener("close",()=>dlg.remove(),{once:true});
    document.body.append(dlg);
    refresh();
    globalThis.WaffleShell?.adoptDialog?.(dlg, {defaultAction:false}); dlg.showModal();
    return dlg;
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
    const name=p=>p.name||((p.net||"No Net")+" on "+p.layer),more=only.length-picked.length;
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

  return Object.freeze({open,openOn,command,repour,finishPours,repourSelected});
})();
