"use strict";

if (!globalThis.WaffleLayers && typeof require === "function") require("../../kernel/model/layers.js");
if (!globalThis.WaffleResolvedLand && typeof require === "function") require("../../kernel/geometry/resolved-land.js");

// The 2D board view uses copper, overlay and drill colors by layer. These
// display preferences never alter the design geometry or the source document.
// Defaults follow Altium Designer's 2D color scheme; a user's overrides from
// View Configuration (Ctrl+L) are kept per browser in localStorage.
globalThis.WafflePCBAppearance = (() => {
  const {index,onLayer,padLayer,shapeLayer,overlay}=globalThis.WaffleLayers;
  const L=globalThis.WaffleResolvedLand;
  const {hasPadRows,padPlanes,effective:effectivePad,fromSource:landFromSource,padPolygon,padCenter,footprintPlacement,padTurn,padDrillCore,padHole,padNet,padPlated,readDefinition,sourceLabelRows,sourceLabels,traceOpenings,curvedRegion,regionAreas,shapeStrokeWidth,boardStrokeWidth}=L;
  const STORE="atrium.pcbView.v1";
  // Altium Designer default 2D layer colors.
  const defaultColors=Object.freeze({
    Top:"#ff0000", Bottom:"#0000ff", Silk:"#ffff00", "Bottom silk":"#808000",
    Multi:"#c0c0c0", "Top mask":"#800080", "Bottom mask":"#ff00ff",
    "Top paste":"#808080", "Bottom paste":"#800000", Keepout:"#ff00fe",
    Mechanical:"#ff00fd", "Drill guide":"#800001", "Drill drawing":"#ff002a"
  });
  // Altium's mid-layer and mechanical-layer default cycles.
  const inner=["#bc8e00","#70dbfa","#00cc66","#9b9bff","#00ffff","#800081","#ff8000","#008080","#a0a000","#c080ff","#00ff80","#ff80c0"];
  const mechanical=["#ff00fd","#800082","#008000","#808001","#ff00fc","#808002","#808081","#ff80ff","#ffc000","#40c0c0","#c08040","#8080ff","#c000c0","#80c000","#c0c0ff","#ff8080"];
  // System colors. Every value stays distinct from every layer default so
  // the selection, dim and hole inks can be told apart from layer artwork.
  const defaultSystem=Object.freeze({
    workspace:"#3b3b3b", workspaceGrid:"#444444", workspaceGridCoarse:"#4d4d4d",
    board:"#000000", boardGrid:"#1e1e1e", boardGridCoarse:"#363636", edge:"#a3a3a3",
    hole:"#2c2e33", padHole:"#1d6d8c", drillEdge:"#9c9c9c", dim:"#545454", selection:"#ffffff",
    connection:"#b4b4b4", origin:"#e8e8e8", padText:"#fffffe", marquee:"#4f9bff"
  });
  const defaultOpacity=Object.freeze({track:1,pad:1,via:1,pour:.55,flex:.8});
  const overrides={colors:{},system:{},opacity:{}};
  // System colours the UI theme supplies (WaffleTheme.canvasPalette("pcb")), e.g. a
  // black workspace for high contrast. They sit between the Altium defaults and the
  // user's own View Configuration overrides, and are never saved here.
  const themeBase={};
  // Layer colours a colour theme supplies (palette.layers): above the Altium defaults, below the user's own.
  const themeLayers={};
  const baseSystem=key=>themeBase[key]??defaultSystem[key];
  // `system` and `opacity` stay the same objects for the page's lifetime so
  // callers holding a reference always read the current values.
  const system={...defaultSystem}, opacity={...defaultOpacity};
  // Per-layer opacity (View Configuration layer rows), 0–1, multiplied by the object-kind
  // opacity above. Stored with the object opacities as "layer:<key>" so a settings export,
  // import and reset carry both. Layers at 1 are absent.
  const layerOpacity={};
  const LAYER="layer:",layerKey=k=>typeof k==="string"&&k.startsWith(LAYER)&&k.length>LAYER.length&&k.length<80;
  const hex=/^#[0-9a-f]{6}$/;
  function defaultColor(layer){
    if(Object.hasOwn(themeLayers,layer))return themeLayers[layer];
    const cyc=/^Inner (\d+)$/.exec(layer||"");if(cyc&&+cyc[1]>12&&Object.hasOwn(themeLayers,"Inner "+((+cyc[1]-1)%12+1)))return themeLayers["Inner "+((+cyc[1]-1)%12+1)];
    if(Object.hasOwn(defaultColors,layer))return defaultColors[layer];
    const mid=index(layer);
    if(mid>0)return inner[(mid-1)%inner.length];
    const mech=/^Mechanical (\d+)$/.exec(layer||"");
    if(mech)return mechanical[(Math.max(1,+mech[1])-1)%mechanical.length];
    if(/^Mechanical/.test(layer))return defaultColors.Mechanical;
    return "#92a6a6";
  }
  function color(layer){
    const own=overrides.colors[layer];
    return own || defaultColor(layer);
  }
  // Persistence and change notification. A worker has no store: it is sent the colours it needs.
  const listeners=new Set();
  const shared=globalThis.WaffleShared?.(STORE,{changed:()=>notify("reset"),text:()=>JSON.stringify(overrides),read(text){
    const data=JSON.parse(text||"{}");if(!data || typeof data!=="object")throw Error("These are not layer colours.");
    clear();
    for(const [k,v] of Object.entries(data.colors||{}))if(typeof v==="string"&&hex.test(v))overrides.colors[k]=v;
    for(const [k,v] of Object.entries(data.system||{}))if(Object.hasOwn(defaultSystem,k)&&typeof v==="string"&&hex.test(v))overrides.system[k]=v;
    for(const [k,v] of Object.entries(data.opacity||{})){
      const o=Number.isFinite(v)?Math.max(0,Math.min(1,v)):1;
      if(Object.hasOwn(defaultOpacity,k)?Number.isFinite(v):layerKey(k)&&o<1)overrides.opacity[k]=o;
    }
    derive();
  }});
  function clear(){for(const own of Object.values(overrides))for(const k of Object.keys(own))delete own[k];}
  // What shows: the user's own values over the theme's and the defaults.
  function derive(){
    themeSync(false);
    for(const k of Object.keys(defaultOpacity))opacity[k]=overrides.opacity[k]??defaultOpacity[k];
    for(const k of Object.keys(layerOpacity))delete layerOpacity[k];
    for(const [k,o] of Object.entries(overrides.opacity))if(layerKey(k))layerOpacity[k.slice(LAYER.length)]=o;
  }
  function notify(kind){
    for(const fn of listeners){try{fn(kind);}catch{}}
    try{
      if(typeof globalThis.dispatchEvent==="function"&&typeof CustomEvent==="function")
        globalThis.dispatchEvent(new CustomEvent("atrium-pcb-appearance",{detail:{kind}}));
    }catch{}
  }
  function change(kind,edit){
    const run=()=>{edit();derive();};
    if(shared)shared.change(run);else run();
    notify(kind);return true;
  }
  const setOwn=(own,key,value,usual)=>{if(value===usual)delete own[key];else own[key]=value;};
  function setColor(layer,value){
    value=String(value||"").toLowerCase();
    if(!hex.test(value))return false;
    return change("color",()=>setOwn(overrides.colors,layer,value,defaultColor(layer)));
  }
  function setSystem(key,value){
    value=String(value||"").toLowerCase();
    if(!Object.hasOwn(defaultSystem,key)||!hex.test(value))return false;
    return change("system",()=>setOwn(overrides.system,key,value,baseSystem(key)));
  }
  function setOpacity(key,value){
    if(layerKey(key))return setLayerOpacity(key.slice(LAYER.length),value);
    if(!Object.hasOwn(defaultOpacity,key)||!Number.isFinite(+value))return false;
    return change("opacity",()=>setOwn(overrides.opacity,key,Math.max(0,Math.min(1,+value)),defaultOpacity[key]));
  }
  function setLayerOpacity(layer,value){
    if(typeof layer!=="string"||!layer||layer.length>=80-LAYER.length||!Number.isFinite(+value))return false;
    return change("opacity",()=>setOwn(overrides.opacity,LAYER+layer,Math.max(0,Math.min(1,+value)),1));
  }
  const layerAlpha=layer=>layerOpacity[layer]??1;
  function reset(){change("reset",clear);}
  function onChange(fn){listeners.add(fn);return ()=>listeners.delete(fn);}
  // Replace the theme's system colours; unknown keys and non-hex values are ignored.
  // Notifies ("theme") only when an effective colour changed.
  function themeSync(tell){
    let moved=false;
    for(const k of Object.keys(defaultSystem)){
      const v=overrides.system[k]??baseSystem(k);
      if(system[k]!==v){system[k]=v;moved=true;}
    }
    if(moved&&tell)notify("theme");
    return moved;
  }
  function setThemeBase(palette){
    for(const k of Object.keys(themeBase))delete themeBase[k];
    const was=JSON.stringify(themeLayers);for(const k of Object.keys(themeLayers))delete themeLayers[k];
    for(const [k,v] of Object.entries(palette?.layers||{})){const c=String(v||"").toLowerCase();if(typeof k==="string"&&k.length<40&&hex.test(c))themeLayers[k]=c;}
    const layersMoved=was!==JSON.stringify(themeLayers);
    for(const [k,v] of Object.entries(palette||{})){
      const c=String(v||"").toLowerCase();
      if(Object.hasOwn(defaultSystem,k)&&hex.test(c))themeBase[k]=c;
    }
    const moved=themeSync(true);if(layersMoved&&!moved)notify("theme");return moved||layersMoved;
  }
  // Render with another theme's colours (theme thumbnails): no events, nothing saved, user overrides ignored.
  function withPalette(palette,fn){
    const sys={...system},base={...themeBase},lay={...themeLayers},ov=overrides.colors;
    try{
      const {layers,...colors}=palette||{};
      Object.assign(system,defaultSystem,colors);
      for(const k of Object.keys(themeLayers))delete themeLayers[k];
      Object.assign(themeLayers,layers||{});overrides.colors={};return fn();
    }
    finally{Object.assign(system,sys);Object.assign(themeBase,base);for(const k of Object.keys(themeLayers))delete themeLayers[k];Object.assign(themeLayers,lay);overrides.colors=ov;}
  }
  const themeLayerColors=()=>({...themeLayers});
  const isCustomSystem=key=>Object.hasOwn(overrides.system,key);
  const isCustom=layer=>Object.hasOwn(overrides.colors,layer);
  try{setThemeBase(globalThis.WaffleTheme?.canvasPalette?.("pcb"));}catch{}
  shared?.sync();

  function displayPad(p,active,declared){
    if(p.kind!=="via"&&index(declared)>=0)active=declared;
    if(p.kind==="via"){
      const source=globalThis.WaffleViaStack?.display(p,active);
      return source&&source!==p?{...source,w:source.diameter,h:source.diameter}:p;
    }
    const land=effectivePad(p,active);
    if(!land.holeOnly&&(land.w??land.diameter)>0&&(land.h??land.diameter)>0)return land;
    if(!(p.drill>0))return land;
    return {...globalThis.WafflePackedBoard.plain(p),w:p.drill,h:p.drill,shape:"round",holeOnly:true};
  }
  // ---- A pad or via as the canvas paints it on a board of several stacks: a hole shows on the layers it has lands on
  // where it lies (WaffleLayers.holeLayers), as a blind or buried one does: landLayers lists them, and the first and last
  // give the ring its colours. A hole left without a land shows as a bare hole on the layers it is drawn on. Until the
  // regions' module has loaded it is painted as authored; nothing but painting and picking goes by this.
  const paintRegions=doc=>WaffleLayers.splitStack(doc)&&globalThis.WaffleRigidFlex?WaffleLayers.regionsOf(doc):null;
  function shown(p,parent,regions){
    const here=regions&&WaffleLayers.holeLayers(p,parent,null,regions);
    if(!here)return p;
    const layer=WaffleLayers.padLayer(parent,p),lands=layer==="Multi"?here:here.filter(k=>k===WaffleLayers.keyed(layer));
    if(lands.length&&layer!=="Multi")return p;
    const as=lands.length?{fromLayer:lands[0],toLayer:lands.at(-1)}:{w:p.drill,h:p.drill,diameter:p.drill,padStack:undefined,stackMode:undefined};
    return {...globalThis.WafflePackedBoard.plain(p),...as,landLayers:lands};
  }
  function visible(layer,item,opts){
    if (opts.visibleLayers && (!opts.visibleLayers.includes(layer) || layer==="Multi" && item && !onLayer(layer,opts.layer,item))) return false;
    return !opts.hidden?.has(layer) && (opts.layerMode!=="single" || onLayer(layer,opts.layer||"Top",item));
  }
  // Altium's "monochrome other layers" single-layer look for dim mode.
  function ink(layer,item,opts,selected){
    if(selected)return system.selection;
    if(opts.layerMode==="dim" && !onLayer(layer,opts.layer||"Top",item))return system.dim;
    return color(layer);
  }
  // A via's copper reads as copper: the current copper layer's colour where the via reaches it, else
  // its own first copper layer (a blind or buried via elsewhere in the stack); dimmed off the current
  // layer in the dimmed mode. With a non-copper layer current, the Multi-Layer colour, as before.
  // canvas.js drawPad, canvas-board-batches.js and canvas-gpu.js all take it from here.
  function viaInk(via,opts,selected){
    if(selected)return system.selection;
    const active=opts.layer||"Top";
    if(opts.layerMode==="dim" && !onLayer("Multi",active,via))return system.dim;
    if(index(active)<0)return color("Multi");
    if(onLayer("Multi",active,via))return color(active);
    return color(index(via?.fromLayer)>=0?via.fromLayer:"Top");
  }
  // Paint order, bottom to top. The current copper layer sits above the other
  // copper; with other layers dimmed or hidden it is drawn above everything,
  // as in Altium's single-layer modes.
  // No layer is ranked above TOP_RANK.
  const TOP_RANK=200;
  function order(layer,active,mode){
    const n=index(layer);
    if(layer===active && (n<0 || mode==="dim" || mode==="single"))return TOP_RANK;
    if(n>=0)return layer===active?70:40-n/4;
    if(layer==="Multi")return 100;
    if(layer==="Silk"||layer==="Bottom silk")return layer==="Silk"?82:81;
    if(/mask|paste/i.test(layer))return 75;
    return 1;
  }
  const oppositeLayers={Top:"Bottom",Bottom:"Top",Silk:"Bottom silk","Bottom silk":"Silk","Top mask":"Bottom mask","Bottom mask":"Top mask","Top paste":"Bottom paste","Bottom paste":"Top paste"};
  const oppositeLayer=l=>oppositeLayers[l] || (/^Inner \d+$/.test(l)?"Inner "+(127-+l.slice(6)):l);
  function layerRank(layer,opts,flipped=opts.flipped){
    const active=opts.layer||"Top";
    return order(flipped?oppositeLayer(layer):layer,flipped?oppositeLayer(active):active,opts.layerMode);
  }
  const padGeometry=(p,layer,declared=p.layer)=>landFromSource(p,layer==null?p:displayPad(p,layer,declared));
  const padCaptionMinPx=15;
  function padCaption(p,parent,g,scale,opts){
    if(!g || g.holeOnly || g.min*scale<=padCaptionMinPx)return false;
    if(parent && String(p.number??""))return true;
    return opts.netNames!==false && !!padNet(p,parent) && (!(g.drill>0) || !parent && p.kind==="via");
  }
  let geometryLayers=new WeakMap(),geometryVersion;
  function footprintLayers(item,g){
    if(!g)return [];
    const store=globalThis.WaffleJournal,version=store?.libraryVersion?.();
    if(version!==geometryVersion){geometryVersion=version;geometryLayers=new WeakMap();}
    let sides=store?.unrecorded?.()?new Map():geometryLayers.get(g);
    if(!sides){sides=new Map();geometryLayers.set(g,sides);}
    const side=item.layer||"Top";
    if(sides.has(side))return sides.get(side);
    const layers=new Map();
    function group(layer){
      let found=layers.get(layer);
      if(!found){found={layer,shapes:[],pads:[]};layers.set(layer,found);}
      return found;
    }
    for(const shape of g.shapes||[]){
      const layer=shapeLayer(item,shape);
      group(layer).shapes.push(shape);
      for(const opening of traceOpenings(shape,layer))group(opening.layer).shapes.push(opening);
    }
    for(const pad of g.pads||[])group(padLayer(item,pad)).pads.push(pad);
    const result=[...layers.values()];sides.set(side,result);return result;
  }
  const empty=Object.freeze([]);
  const textAnchors=Object.freeze(["top-left","top-center","top-right","middle-left","center","middle-right","bottom-left","bottom-center","bottom-right"]);
  const textJustification=item=>textAnchors.includes(item.justify)?item.justify:
    item.align==="center"?"bottom-center":item.align==="right"?"bottom-right":"bottom-left";
  const textMirrored=(item,layer)=>Waffle.pcbMirror.lettering(item,layer ?? item.layer);
  function textPose(item,angle,layer){
    const anchor=textJustification(item);
    // Invert the effective anchor together with the half-turn so the ink stays on its side.
    const turn=item.upright && ((angle+90)%360+360)%360>=180;
    return {angle:turn?angle+180:angle,justify:turn?textAnchors[textAnchors.length-1-textAnchors.indexOf(anchor)]:anchor,mirrored:textMirrored(item,layer)};
  }
  function placeText(item,frame,layer){
    const at=[item.x||0,item.y||0], [x,y]=frame?Waffle.world(at,frame):at;
    // The footprint frame places the anchor. Glyph reflection belongs to the text row.
    const pose=textPose(item,(frame?.angle||0)+(item.angle||0),layer);
    item=globalThis.WafflePackedBoard.plain(item);
    if(!frame)return {__proto__:item,...pose,x,y,upright:false};
    // Resolved fields and native lettering can inherit their authored text properties.
    return {__proto__:Object.getPrototypeOf(item),...item,...pose,x,y,upright:false};
  }
  const annotationItem=(part,a)=>({...a,kind:"text",text:String(part[a.field]||""),x:a.at[0],y:a.at[1]});
  // Source-format writers can ask for the same pose in footprint coordinates.
  function annotationText(part,a,local=true) {
    const source=annotationItem(part,a), placed=placeText(source,part,a.layer);
    if(!local)return placed;
    const authored=(part.angle||0)+a.angle;
    return {...placed,x:source.x,y:source.y,angle:placed.angle===authored?a.angle:a.angle+180};
  }
  const annotationVisible=(part,a)=>!!part[a.field] && (a.field==="ref"?part.showRef!==false && !part.designator:part.showValue!==false);
  let localBoxes=new WeakMap(), boundsVersion;
  function localBounds(g){
    const store=globalThis.WaffleJournal, version=store?.libraryVersion?.();
    if(version!==boundsVersion){boundsVersion=version;localBoxes=new WeakMap();}
    const cache=g && !store?.unrecorded?.();
    const cached=cache && localBoxes.get(g);
    if(cached)return cached;
    const bounds=Waffle.bounds(Waffle.symbolPoints(g))||[-.5,-.5,.5,.5];
    if(cache)localBoxes.set(g,bounds);
    return bounds;
  }
  function placedBounds(part,[l,t,r,b]){
    const {at}=Waffle.placement(part);
    return Waffle.bounds([at([l,t]),at([r,t]),at([r,b]),at([l,b])]);
  }
  function partBounds(part,geometry){
    return placedBounds(part,localBounds(geometry));
  }
  // Fill a placed part's pads on a 2-D context in board millimetres, for dialog thumbnails: each land
  // core (WaffleResolvedLand) grown by its corner radius. Returns the bounds of the copper, or null.
  function paintPads(ctx,part,def){
    const L=globalThis.WaffleResolvedLand,extent=[];
    ctx.save();
    ctx.strokeStyle=ctx.fillStyle;ctx.lineCap=ctx.lineJoin="round";
    for(const p of def?.footprint?.pads||[]){
      const land=L.geometry(p);
      if(!land)continue;
      const {at,angle,mirror}=L.place(land,part),{core,r}=L.core(land,at,angle,mirror);
      ctx.beginPath();
      if(core.length===1)ctx.arc(at[0],at[1],r,0,2*Math.PI);
      else{core.forEach(([x,y],i)=>i?ctx.lineTo(x,y):ctx.moveTo(x,y));if(core.length>2)ctx.closePath();}
      if(core.length!==2)ctx.fill();
      if(core.length>1&&r>0){ctx.lineWidth=2*r;ctx.stroke();}
      for(const [x,y] of core)extent.push([x-r,y-r],[x+r,y+r]);
    }
    ctx.restore();
    return Waffle.bounds(extent);
  }
  // The order probe, band planner and painter all read the same implicit
  // reference position as the camera moves. Its bounds and pose come from
  // the board and library, so a new camera needs no new transform.
  const referencePositions=new WeakMap();
  function referenceAnchor(part,geometry){
    const box=localBounds(geometry), {x,y}=part, angle=part.angle||0, mirror=!!part.mirror;
    const prior=referencePositions.get(part);
    if(prior?.box===box && Object.is(prior.x,x) && Object.is(prior.y,y) && prior.angle===angle && prior.mirror===mirror)
      return prior.anchor;
    const [l,t,r]=placedBounds(part,box), anchor=[(l+r)/2,t-.39];
    referencePositions.set(part,{box,x,y,angle,mirror,anchor});
    return anchor;
  }
  function labelVisible(doc,part,field){
    const prop=field==="ref"?"showRef":"showValue";
    if(!part||doc?.kind!=="pcb")return part?.[prop]!==false;
    const rows=sourceLabelRows(doc,part);
    if(field==="ref"&&(part.designator||!rows))return part.showRef!==false;
    if(!rows)return part[prop]!==false;
    const hasVisible=rows.some(a=>a.field===field);
    const hasHidden=Array.isArray(part.hiddenBoardLabels)&&part.hiddenBoardLabels.some(a=>a.field===field);
    return part[prop]!==false&&(hasVisible||hasHidden&&part[prop]===true);
  }
  function setLabelVisible(doc,part,field,on){
    const prop=field==="ref"?"showRef":"showValue";
    if(!on){part[prop]=false;return;}
    const rows=doc?.kind==="pcb"?sourceLabelRows(doc,part):null;
    const hasVisible=!!rows?.some(a=>a.field===field);
    const hasHidden=!!rows&&Array.isArray(part.hiddenBoardLabels)&&part.hiddenBoardLabels.some(a=>a.field===field);
    if(hasHidden&&!hasVisible)part[prop]=true;
    else delete part[prop];
  }
  function designatorState(doc,part){
    const native=doc?.kind==="pcb"?sourceLabels(doc,part):null;
    const mode=doc?.kind!=="pcb"?"schematic":part?.designator?"designator":native?"boardLabels":part?.refAt?"refAt":"default";
    return {mode,hidden:!labelVisible(doc,part,"ref"),hasDesignator:!!part?.designator,hasBoardLabels:!!native};
  }
  const partTextLayers=(doc,part,def)=>partText(doc,part,def,part,true);
  function* partText(doc,part,def,authoredPart=part,layersOnly=false){
    const cuBase=globalThis.WaffleCopper?.baseOf?.(doc);
    const cuPart=cuBase && cuBase.doc!==doc ? globalThis.WaffleCopper.basePart(cuBase.doc,part.id,cuBase.project) : null;
    const native=sourceLabels(doc,authoredPart);
    const emitDesignator=(src,wantCopper)=>{
      if(!src?.designator)return false;
      const D=globalThis.WaffleDesignators, layer=D?.labelLayer(src);
      if(!layer || (index(layer)>=0)!==wantCopper)return false;
      const placed=layersOnly?layer:D?.label(src,def);
      if(!placed)return false;
      return layersOnly?placed:{kind:"designator",field:"ref",member:["reference"],authoredDegrees:src.designator.angle||0,
        text:D.textShape(placed),box:placed.box,center:placed.center};
    };
    if(part.designator){
      if(!cuPart){
        const D=globalThis.WaffleDesignators, placed=layersOnly?D?.labelLayer(part):D?.label(part,def);
        if(placed)yield layersOnly?placed:{kind:"designator",field:"ref",member:["reference"],authoredDegrees:part.designator.angle||0,
          text:D.textShape(placed),box:placed.box,center:placed.center};
      }else{
        const own=emitDesignator(part,false); if(own)yield own;
      }
    }else if(!native && part.showRef!==false && part.ref){
      const layer=overlay(part);
      if(layersOnly)yield layer;
      else{
        const [x,y]=part.refAt?Waffle.world(part.refAt,part):referenceAnchor(part,Waffle.resolveFootprint?Waffle.resolveFootprint(def,part):def?.footprint);
        const text={kind:"text",text:part.ref,x,y,size:.68,angle:0,layer,justify:part.refAt?"bottom-left":"bottom-center",
          mirrored:textMirrored({},layer)};
        yield {kind:"reference",field:"ref",member:["reference"],authoredDegrees:0,text};
      }
    }
    if(cuPart?.designator){
      const cu=emitDesignator(cuPart,true); if(cu)yield cu;
    }
    if(native)for(const [i,a] of native.entries()){
      if(cuPart && index(a.layer)>=0)continue;
      if(!annotationVisible(part,a))continue;
      if(layersOnly){yield a.layer;continue;}
      const text=annotationText(part,a,false), hidden=authoredPart.hiddenBoardLabels?.indexOf(a)??-1;
      const member=hidden<0?["label",String(i)]:["hiddenBoardLabels",String(hidden)];
      yield {kind:"annotation",field:a.field,member,authoredDegrees:a.angle,text,row:a,index:i};
    }
    if(cuPart){
      const cuNative=sourceLabels(cuBase.doc,cuPart);
      if(cuNative)for(const [i,a] of cuNative.entries()){
        if(index(a.layer)<0 || !annotationVisible(cuPart,a))continue;
        if(layersOnly){yield a.layer;continue;}
        const text=annotationText(cuPart,a,false), hidden=cuPart.hiddenBoardLabels?.indexOf(a)??-1;
        const member=hidden<0?["label",String(i)]:["hiddenBoardLabels",String(hidden)];
        yield {kind:"annotation",field:a.field,member,authoredDegrees:a.angle,text,row:a,index:i};
      }
    }
  }
  // Altium's View Configuration groups. Layers not listed fall into "Other".
  function group(layer){
    if(index(layer)>=0)return "Signal layers";
    if(/^Mechanical/.test(layer))return "Mechanical layers";
    return "Other layers";
  }
  // Waffle's own names for the system colours: sentence case and short.
  const systemNames=Object.freeze({
    connection:"Connection lines", selection:"Selection / highlight", boardGrid:"Grid, small",
    boardGridCoarse:"Grid, large", padHole:"Pad holes", hole:"Via holes",
    edge:"Board line", board:"Board area", workspace:"Workspace", workspaceGrid:"Workspace grid, small",
    workspaceGridCoarse:"Workspace grid, large", dim:"Dimmed layers", origin:"Origin marker",
    drillEdge:"Non-plated hole edge", padText:"Pad numbers and nets", marquee:"Selection box"
  });
  const KEEPOUT_RESTRICTIONS=Object.freeze([
    ["track","Tracks"],["via","Vias"],["copper","Copper pours"],["smdPad","SMD pads"],["throughPad","Through-hole pads"]
  ]);
  // What a keep-out without stated restrictions holds: everything, or the plane's copper for an aperture in a plane.
  const unstatedMask=item=>item?.planeVoid?Waffle.keepoutBits.copper:31;
  const keepoutMask=item=>{const v=item?.keepoutRestrictions;return Number.isInteger(v)&&v>=0&&v<=31?v:unstatedMask(item);};
  function toggleKeepoutBit(items,key,on){
    const bit=Waffle.keepoutBits[key];
    if(!bit)return;
    const list=Array.isArray(items)?items:items?[items]:[];
    for(const it of list){
      const cur=keepoutMask(it),next=on?(cur|bit):(cur&~bit);
      if(next===unstatedMask(it))delete it.keepoutRestrictions;
      else it.keepoutRestrictions=next;
    }
  }
  // How a part is mounted, as most of its copper pads are: "smd" or "through", or "" for unplated holes alone.
  function mountOf(footprint,item){
    const on=p=>p.layer||(p.drill>0?"Multi":"Top");
    const copper=(footprint.pads||[]).filter(p=>p.kind!=="via"&&(p.drill>0?padPlated(p,item,on(p)):/^(Top|Bottom)$/.test(on(p))));
    const through=copper.filter(p=>p.drill>0).length,surface=copper.length-through;
    return surface&&surface>=through?"smd":through?"through":"";
  }
  const PAD_DIM_FIELDS=Object.freeze(["drill","layer","slotLength","slotAngle","holeOnly","plated"]);
  function defaultSlotLength(pad){
    const d=pad.drill>0?pad.drill:.8,span=Math.max(pad.w||0,pad.h||0);
    const v=span-.2>d?Math.min(d*2,span-.2):d*2;
    return Math.round(v*1e6)/1e6+0;
  }
  const trackHandleLimit=64;
  return Object.freeze({sourceLabelRows,sourceLabels,labelVisible,setLabelVisible,designatorState,annotationText,annotationVisible,partText,partTextLayers,partBounds,paintPads,localBounds,placeText,textAnchors,textJustification,textMirrored,color,system,order,layerRank,topRank:TOP_RANK,displayPad,paintRegions,shown,padGeometry,padPolygon,padCenter,footprintPlacement,padTurn,padDrillCore,padHole,padNet,padPlated,mountOf,padCaption,padCaptionMinPx,trackHandleLimit,readDefinition,hasPadRows,padPlanes,traceOpenings,curvedRegion,regionAreas,shapeStrokeWidth,boardStrokeWidth,visible,ink,viaInk,footprintLayers,
    KEEPOUT_RESTRICTIONS,keepoutMask,toggleKeepoutBit,PAD_DIM_FIELDS,defaultSlotLength,
    defaultColor,defaultSystem,defaultOpacity,opacity,layerOpacity,layerAlpha,setLayerOpacity,setColor,setSystem,setOpacity,reset,onChange,isCustom,
    setThemeBase,withPalette,themeLayerColors,baseSystem,isCustomSystem,themeBase:()=>({...themeBase}),group,systemNames,storageKey:STORE});
})();
