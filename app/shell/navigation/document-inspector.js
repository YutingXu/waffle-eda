"use strict";

// These sections are populated when their disclosure is first opened in Properties.
globalThis.WaffleDocumentInspector = (() => {
  const t=globalThis.WaffleI18n?.define({"props.hop_over_wire_crossings":"Hop-over wire crossings","props.match_snap_grid":"Match snap grid"});
  function layers(s,{d,defs,view,hidden,availableCopper,btn,el,toggle}){
      const layers=new Set([...availableCopper(),"Silk","Mechanical"]);
      for(const i of d.items){if(i.layer&&i.layer!=="Multi")layers.add(i.layer);if(i.kind==="part"){const def=defs.get(i.def),g=globalThis.Waffle?.resolveFootprint?Waffle.resolveFootprint(def,i):def?.footprint;for(const p of [...(g?.shapes||[]),...(g?.pads||[])])if(p.layer&&p.layer!=="Multi")layers.add(p.layer);}}
      for(const k of layers){const b=btn(null,()=>toggle(k,true),"layer-row");b.setAttribute("aria-pressed",String(!hidden.has(k)));b.title=(hidden.has(k)?"Show ":"Hide ")+k;const sw=el("i",null,"layer-dot");sw.style.setProperty("--swatch", globalThis.WafflePCBAppearance?.color(k)||"#888");b.append(sw,el("span",({Top:"Top copper",Bottom:"Bottom copper",Silk:"Silkscreen"})[k]||k),el("small",hidden.has(k)?"Hidden":"Visible"));s.append(b);}
      const state=view.pourState(d,defs);
      if(state!=="none"){
        const key="Source pours",visible=state==="source"&&!hidden.has(key);
        const visibility=btn(null,()=>toggle(key,false),"layer-row pour-visibility");
        visibility.disabled=state==="stale";visibility.setAttribute("aria-pressed",String(visible));
        visibility.append(el("span",key),el("small",state==="stale"?"Needs repour":visible?"Visible":"Hidden"));s.append(visibility);
      }
  }
  function connectivity(s,showUnrouted,el,btn){
    const actions=el("div",null,"inspect-actions");
      const toggle=btn("Unrouted connections","unrouted");toggle.setAttribute("aria-pressed",String(showUnrouted));
      actions.append(btn("Inspect","connectivity"),toggle);s.append(actions);
  }
  // edit(fn, touched): one undo step; touched says what fn changes (here a field of the document).
  function settings(s,{d,project,pcb,field,edit,unitLabel,btn,el,outlineDialog}){
      const fields=(...names)=>[{doc:d,items:[],fields:names}];
      const units=Waffle.units, {min}=units.gridLimits(d.kind);
      const minimum=pcb?units.format(min,"mm"):"1mil (0.0254mm)";
      field(s,"Name",d.name,v=>edit(()=>d.name=v,fields("name")));
      field(s,unitLabel(pcb?"Grid":"Snap grid"),d.grid,v=>edit(()=>d.grid=v,fields("grid")),{length:true,min,minMessage:"The snap grid must be at least "+minimum+"."});
      if(!pcb){
        WaffleNavCommon.appendSwitchRow(s,"Snap to grid",d.snapGridOn!==false,on=>edit(()=>{if(on)delete d.snapGridOn;else d.snapGridOn=false;},fields("snapGridOn")));
        // Blank (no doc.visibleGrid) draws the imported sheet's own grid, else the snap grid ("Match snap grid", as in Preferences).
        const vis=field(s,unitLabel("Visible grid"),d.visibleGrid,v=>edit(()=>{if(v==null)delete d.visibleGrid;else d.visibleGrid=v;},fields("visibleGrid")),{length:true,allowEmpty:true,min,minMessage:"The visible grid must be at least "+minimum+"."});
        const imported=globalThis.WaffleSchAppearance?.importedGrid(d);
        vis.placeholder=imported>0?String(units.value(imported,vis.dataset.unit)):t?t("props.match_snap_grid"):"Match snap grid";
        field(s,"Visible grid style",d.visibleGridStyle==="dots"?"dots":"lines",v=>edit(()=>{if(v==="dots")d.visibleGridStyle="dots";else delete d.visibleGridStyle;},fields("visibleGridStyle")),{values:["lines","dots"]});
        WaffleNavCommon.appendSwitchRow(s,"Electrical grid",d.electricalGridOn!==false,on=>edit(()=>{if(on)delete d.electricalGridOn;else d.electricalGridOn=false;},fields("electricalGridOn")));
        field(s,unitLabel("Electrical range"),d.electricalGrid??1.016,v=>edit(()=>d.electricalGrid=v,fields("electricalGrid")),{length:true,min,minMessage:"The electrical grid range must be at least "+minimum+"."});
      }
      if(pcb&&d.outline.length)s.append(btn("Edit perimeter",()=>outlineDialog(d)));
      if(!pcb&&globalThis.WaffleSchAppearance?.sheetSettings)WaffleSchAppearance.sheetSettings(s,d,edit,project);
      if(!pcb){
        const name=t?t("props.hop_over_wire_crossings"):"Hop-over wire crossings";
        WaffleNavCommon.appendSwitchRow(s,name,!!d.hopOvers,on=>edit(()=>{if(on)d.hopOvers=true;else delete d.hopOvers;},fields("hopOvers")));
      }
  }
  function netList(s,{d,pcb,nets,highlight,setHighlight,field,row}){
    const names=pcb?[...new Set(d.items.flatMap(i=>[i.net,...Object.values(i.pinNets||{})]).filter(Boolean))]:nets().nets.map(n=>n.name);
      if(names.length)field(s,"Highlight",highlight||"None",v=>setHighlight(v==="None"?"":v),{values:["None",...names.sort()]});else row(s,"Nets","0");
  }
  return {layers,connectivity,settings,netList};
})();
