"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");

// Sheet artwork is separate from electrical objects. An imported title block or port
// outline cannot become a wire, net or placement target through decorative geometry.
globalThis.WaffleSchAppearance = (() => {
  const A=Waffle,G=globalThis;
  // Altium Designer's default schematic palette. Text uses Altium's default system
  // font, Times New Roman 10, which the importer maps to 2.032 mm.
  const wire="#000080",component="#800000",fillInk="#ffffb0",pinInk="#000000",border="#000000";
  const select="#00a000",system="Times New Roman",fontSize=2.032;
  // Sheet, sheet grid and workspace follow the UI theme (WaffleTheme.canvasPalette
  // ("sch")): a white sheet in light themes; Altium's cream sheet otherwise. Wire, part
  // and selection inks never change, so the sheet must stay light (the theme ensures it).
  const STANDARD=Object.freeze({workspace:"#a3a3a3",paper:"#fffcf8",grid:"#e6e3dc",marquee:"#0a5fd0"});
  const palette={...STANDARD};
  const hexColor=/^#[0-9a-f]{6}$/i;
  function setTheme(next){
    let moved=false;
    for(const k of Object.keys(STANDARD)){
      const v=typeof next?.[k]==="string"&&hexColor.test(next[k])?next[k].toLowerCase():STANDARD[k];
      if(palette[k]!==v){palette[k]=v;moved=true;}
    }
    return moved;
  }
  try{setTheme(G.WaffleTheme?.canvasPalette?.("sch"));}catch{}
  const face={family:system,size:fontSize,ink:wire};
  const clamped=(v,min,max)=>Math.max(min,Math.min(max,v));
  // Native sheets keep the origin 12.7 mm inside the upper left corner at every size.
  const isInfinite = doc => doc?.kind === "schematic" && doc.sheet?.infinite === true;
  // Known canvas ink bounds can come from the active view's index. Other consumers,
  // including PDF and foreign export, compute the same geometry against their library.
  function drawingBounds(doc, defs, ink) {
    if (ink === undefined) {
      defs ??= new Map((context?.library || []).map(d => [d.id,d]));
      ink = G.WaffleCanvas?.artBounds(doc, defs) || A.docBounds(doc, defs);
    }
    const b = ink || [-24,-16,24,16], title = templates[sheetOf(doc).titleBlock];
    if (!isInfinite(doc) || !title) return b.slice();
    return [Math.min(b[0], b[2] - title.width), b[1], b[2], b[3] + 2.54 + title.height];
  }
  function pageBounds(doc, defs, ink){
    if (isInfinite(doc)) return drawingBounds(doc, defs, ink);
    const p=doc.schDrawing||doc.schRestored?.sheet,s=p?.width&&p?.height?null:sheetOf(doc),w=p?.width||s.width,h=p?.height||s.height;
    if (doc.sheetOrigin==="top-left" || (doc.sheet?.size||p) && /\.kicad_sch$/i.test(doc.sourceName || "")) return [0,0,w,h];
    return doc.sheetOrigin==="bottom-left"||doc.sourceName?[0,-h,w,0]:[-12.7,-12.7,w-12.7,h-12.7];
  }
  function path(ctx,points,closed=false){
    if(!points?.length)return false;
    ctx.beginPath();ctx.moveTo(...points[0]);
    for(let n=1;n<points.length;n++)ctx.lineTo(...points[n]);
    if(closed)ctx.closePath();return true;
  }
  function fontStack(family){
    const name=String(family||"Arial").replace(/["\\\n\r]/g,"");
    return '"'+name+'", '+(/times|serif|roman/i.test(name)?"Times, serif":"Arial, sans-serif");
  }
  // Quarter-turned parts keep their text readable, as in Altium: text never reads
  // upside down or top-to-bottom. The anchor stays put and the justification flips.
  function upright(ctx,paint){
    const m=typeof ctx.getTransform==="function"?ctx.getTransform():null;
    if(!m || !Number.isFinite(m.a))return paint;
    const t=A.rad(paint.angle||0),dx=m.a*Math.cos(t)+m.c*Math.sin(t),dy=m.b*Math.cos(t)+m.d*Math.sin(t);
    if(dx>1e-6 || Math.abs(dx)<=1e-6 && dy<0)return paint;
    const flip={left:"right",right:"left",top:"bottom",bottom:"top"};
    return {...paint,angle:(paint.angle||0)+180,align:flip[paint.align||"left"]||paint.align,
      baseline:flip[paint.baseline]||(paint.baseline==="middle"?"middle":"top")};
  }
  // Negation marks are display only: names, nets and netlists keep the backslashes (docs/getting-started.md, Active-low names).
  // Per character (Altium): a backslash after a character overlines it, R\E\S\E\T\ is RESET with a bar over
  // each letter. Single "\" negation (Preferences › Schematic › General, on by default): a name that starts
  // with one backslash is overlined whole, \RESET; "\\" at the start writes one literal backslash and the
  // rest follows the per-character rule. -> {text, bars: indices of overlined characters or null, all}
  let single=null;
  // singleNegation(on, true) (the Preferences toggle, and a worker told the editor's preference with each request)
  // also redraws every pane and drops cached PCB text layouts when that changes it.
  function singleNegation(v,redraw){
    const was=single??=G.WafflePref?.get?.("schematic.singleNegation",true)!==false;
    if(v!==undefined)single=v!==false;
    if(redraw&&single!==was){G.WafflePCBText?.clearCache?.();G.WaffleNavHost?.redraw?.(true);}
    return single;
  }
  function negation(text,on=singleNegation()){
    text=String(text??"");
    if(text.length<2||!text.includes("\\"))return {text,bars:null,all:false};
    let s="",i=0;const bars=[];
    if(on&&text[0]==="\\"){if(text[1]!=="\\"){const r=negation(text.slice(1),false);return {text:r.text,bars:[...r.text].map((c,n)=>n),all:true};}s="\\";i=2;}
    for(const c of text.slice(i))if(c==="\\"&&s&&!bars.includes(s.length-1))bars.push(s.length-1);else s+=c;
    return {text:s,bars:bars.length?bars:null,all:false};
  }
  // Sheet text is a few px tall in canvas units and scaled up. WebKit rounds font metrics at
  // that size, so its top, middle and bottom baselines drift (a bottom-anchored power port name
  // falls onto its bar). Text is therefore always drawn on the alphabetic baseline, shifted by
  // the offset the browser reports for the asked baseline at 100 px.
  const baselineShifts=new Map();let metrics;const metricsCtx=()=>(metrics??=G.document?.createElement("canvas").getContext("2d"));
  function baselineShift(face,baseline){
    if(baseline==="alphabetic")return 0;
    const key=face+"|"+baseline;let v=baselineShifts.get(key);
    if(v===undefined){
      const c=metricsCtx();
      if(c){c.font="100px "+face;c.textBaseline=baseline;v=-c.measureText("Hg").alphabeticBaseline/100;}
      // Without baseline metrics, the ratios print.js uses for the same fonts.
      if(!Number.isFinite(v))v={top:.8,hanging:.72,middle:.32,bottom:-.22,ideographic:-.22}[baseline]??0;
      baselineShifts.set(key,v);
    }
    return v;
  }
  function capHeight(face){
    let v=baselineShifts.get(face+"|cap");
    if(v===undefined){const c=metricsCtx();if(c){c.font="100px "+face;c.textBaseline="alphabetic";v=c.measureText("X").actualBoundingBoxAscent/100;}if(!Number.isFinite(v))v=.7;baselineShifts.set(face+"|cap",v);}
    return v;
  }
  // The box glyph() paints: the measured advance, the font's ascent and descent, a little side
  // bearing, turned by the paint's angle about the anchor. Four corners in the frame the text is
  // drawn in. Part text outlines (sch-fields.js) and hit tests (canvas.js) use it, so a press lands
  // where the text is drawn.
  const fontBoxes=new Map();
  function fontBox(face){
    let m=fontBoxes.get(face);
    if(!m){
      m={ascent:.89,descent:.22};const c=metricsCtx();
      if(c){c.font="100px "+face;c.textBaseline="alphabetic";const t=c.measureText("Hg");
        if(Number.isFinite(t.fontBoundingBoxAscent))m={ascent:t.fontBoundingBoxAscent/100,descent:t.fontBoundingBoxDescent/100};}
      fontBoxes.set(face,m);
    }
    return m;
  }
  function advance(text,face){
    const c=metricsCtx();
    if(!c)return text.length*.55;
    c.font="100px "+face;return c.measureText(text).width/100;
  }
  const paintFace=paint=>(paint.italic?"italic ":"")+(paint.bold?"bold ":"")+fontStack(paint.family);
  // The width glyph() advances for the text (negation marks removed).
  function textAdvance(text,paint){
    const w=advance(negation(text).text,paintFace(paint))*(paint.size||fontSize);
    return paint.maxWidth>0?Math.min(w,paint.maxWidth):w;
  }
  function textQuad(text,at,paint){
    const size=paint.size||fontSize,face=paintFace(paint),w=textAdvance(text,paint);
    const m=fontBox(face),dy=baselineShift(face,paint.baseline||"alphabetic")*size;
    const x0=paint.align==="right"?-w:paint.align==="center"?-w/2:0,pad=size*.08,top=dy-m.ascent*size,bottom=dy+m.descent*size;
    return [[x0-pad,top],[x0+w+pad,top],[x0+w+pad,bottom],[x0-pad,bottom]].map(q=>{const r=A.rotate(q,paint.angle||0);return [r[0]+at[0],r[1]+at[1]];});
  }
  function glyph(ctx,text,x,y,paint,scale,override){
    if(!text || paint.size*scale<2.4)return;
    ctx.save();ctx.translate(x,y);if(paint.angle)ctx.rotate(A.rad(paint.angle));
    const face=fontStack(paint.family),style=(paint.italic?"italic ":"")+(paint.bold?"bold ":"");
    ctx.font=style+paint.size+"px "+face;
    const dy=baselineShift(style+face,paint.baseline||"alphabetic")*paint.size;
    ctx.textAlign=paint.align||"left";ctx.textBaseline="alphabetic";ctx.fillStyle=override||paint.ink||wire;
    const neg=negation(text),bars=neg.bars;text=neg.text;
    if(paint.maxWidth>0)ctx.fillText(text,0,dy,paint.maxWidth);else ctx.fillText(text,0,dy);
    if(bars&&text){
      const w=s=>ctx.measureText(s).width,W=w(text),x=ctx.textAlign==="right"?-W:ctx.textAlign==="center"?-W/2:0,t=Math.max(paint.size*.06,.8/scale);
      const y=dy-capHeight(style+face)*paint.size-paint.size*.08-t;
      if(neg.all)ctx.fillRect(x,y,W,t);
      else for(const k of bars)ctx.fillRect(x+w(text.slice(0,k)),y,w(text.slice(0,k+1))-w(text.slice(0,k)),t);
    }
    if(paint.underline){
      const w=ctx.measureText(text).width,left=ctx.textAlign==="right"?-w:ctx.textAlign==="center"?-w/2:0;
      const y=paint.baseline==="top"?paint.size:paint.baseline==="middle"?paint.size*.5:0;
      ctx.fillRect(left,y,w,Math.max(.07,paint.size*.04));
    }
    ctx.restore();
  }
  const templateBounds=new WeakMap();
  function templateVisible(frame,viewport){
    if(!frame?.length)return false;
    if(!viewport)return true;
    let bounds=templateBounds.get(frame);
    if(!bounds){
      const pts=[];
      for(const s of frame){
        if(s.kind==="text"){
          const w=(s.text.length+1)*s.size,h=s.size*1.5;
          // The asymmetric text justification and its quarter turns fit this envelope.
          const r=Math.max(w,h);pts.push([s.x-r,s.y-r],[s.x+r,s.y+r]);
        }else if(s.kind==="path"&&s.points.length){
          const b=A.bounds(s.points);pts.push([b[0],b[1]],[b[2],b[3]]);
        }
      }
      bounds=A.bounds(pts);if(!bounds)return false;templateBounds.set(frame,bounds);
    }
    return !(bounds[2]<viewport[0] || bounds[0]>viewport[2] || bounds[3]<viewport[1] || bounds[1]>viewport[3]);
  }
  // Altium's visible grid is a field of thin, light grey lines (or dots) on the sheet. Zoomed
  // out, the pitch doubles so the lines never crowd closer than about 8 pixels.
  let dotTileCache=null;
  function dotGridTile(tilePx,dotPx,color){
    if(dotTileCache?.tilePx===tilePx&&dotTileCache.dotPx===dotPx&&dotTileCache.color===color)return dotTileCache.canvas;
    let c=dotTileCache?.canvas;
    if(!c)c=typeof OffscreenCanvas==="function"?new OffscreenCanvas(tilePx,tilePx):globalThis.document?.createElement?.("canvas");
    if(!c)return null;
    if(c.width!==tilePx||c.height!==tilePx){c.width=c.height=tilePx;}
    const g=c.getContext?.("2d");if(!g)return null;
    g.clearRect(0,0,tilePx,tilePx);
    g.fillStyle=color;g.fillRect(0,0,dotPx,dotPx);
    return (dotTileCache={tilePx,dotPx,color,canvas:c}).canvas;
  }
  // An imported or restored sheet draws its own grid until the user sets one; otherwise the visible grid is the snap grid.
  const importedGrid=doc=>(doc?.schDrawing||doc?.schRestored?.sheet)?.grid;
  const visibleGrid=doc=>doc?.visibleGrid||importedGrid(doc)||doc?.grid||2.54;
  function sheetGrid(ctx,rect,step,scale,viewport,style="lines"){
    if(!(step>0 && scale>0))return;
    // Coarsen 10 mil (0.254 mm) ×5 to 50 mil (1.27 mm) so visible lines stay aligned
    // with the 50/100 mil pin grid; every other pitch doubles.
    let spacing=step;
    while(spacing*scale<8)spacing*=Math.abs(spacing-.254)<1e-6?5:2;
    const [x0,y0,x1,y1]=viewport?[Math.max(rect[0],viewport[0]),Math.max(rect[1],viewport[1]),Math.min(rect[2],viewport[2]),Math.min(rect[3],viewport[3])]:rect;
    if(!(x1>x0 && y1>y0) || (x1-x0)/spacing+(y1-y0)/spacing>4000)return;
    const t=ctx.getTransform?.(),pixels=t?.a>0 && t.d>0 && t.b===0 && t.c===0;
    if(style==="dots"){
      const r=Math.max(1/scale,Math.min(.12,spacing*.2));
      ctx.fillStyle=palette.grid;
      if(pixels && typeof ctx.createPattern==="function" && typeof DOMMatrix==="function"){
        const tilePx=Math.max(8,Math.min(256,Math.ceil(spacing*Math.max(t.a,t.d))));
        const dotPx=Math.max(1,Math.round(r*tilePx/spacing));
        const tile=dotGridTile(tilePx,dotPx,palette.grid);
        const pat=tile?ctx.createPattern(tile,"repeat"):null;
        if(pat&&typeof pat.setTransform==="function"){
          const sx=spacing/tilePx,dotW=dotPx*sx;
          pat.setTransform(new DOMMatrix().translate(-dotW/2,-dotW/2).scale(sx,sx));
          ctx.fillStyle=pat;
          const gx0=Math.ceil(x0/spacing)*spacing,gy0=Math.ceil(y0/spacing)*spacing;
          const gx1=Math.floor(x1/spacing)*spacing,gy1=Math.floor(y1/spacing)*spacing;
          if(gx1>=gx0&&gy1>=gy0)ctx.fillRect(gx0-dotW/2,gy0-dotW/2,gx1-gx0+dotW,gy1-gy0+dotW);
          return;
        }
      }
      if((Math.floor((x1-x0)/spacing)+1)*(Math.floor((y1-y0)/spacing)+1)>12000)return;
      const batch=typeof ctx.rect==="function"&&typeof ctx.fill==="function";
      if(batch)ctx.beginPath();
      for(let ix=Math.ceil(x0/spacing),vx;(vx=ix*spacing)<=x1;ix++)
        for(let iy=Math.ceil(y0/spacing),vy;(vy=iy*spacing)<=y1;iy++)batch?ctx.rect(vx-r/2,vy-r/2,r,r):ctx.fillRect(vx-r/2,vy-r/2,r,r);
      if(batch)ctx.fill();
      return;
    }
    // Snap a hairline to backing-pixel centres on screen, including Retina canvases.
    const align=(v,k,offset)=>(Math.round(v*k+offset)+.5-offset)/k;
    // Minor lines fade out before the pitch coarsens (nothing pops while zooming).
    const factor=Math.abs(spacing-.254)<1e-6?5:2;
    const fade=Math.min(1,(spacing*scale-8)/8);
    const kx0=Math.ceil(x0/spacing),ky0=Math.ceil(y0/spacing);
    ctx.lineCap="butt";ctx.strokeStyle=palette.grid;ctx.lineWidth=1/(pixels?t.a:scale);
    if(fade>0){
      ctx.beginPath();ctx.globalAlpha=fade;
      for(let k=kx0,v;(v=k*spacing)<=x1;k++)if(k%factor){v=pixels?align(v,t.a,t.e):v;ctx.moveTo(v,y0);ctx.lineTo(v,y1);}
      for(let k=ky0,v;(v=k*spacing)<=y1;k++)if(k%factor){v=pixels?align(v,t.d,t.f):v;ctx.moveTo(x0,v);ctx.lineTo(x1,v);}
      ctx.stroke();
    }
    ctx.beginPath();ctx.globalAlpha=1;
    for(let k=Math.ceil(kx0/factor)*factor,v;(v=k*spacing)<=x1;k+=factor){v=pixels?align(v,t.a,t.e):v;ctx.moveTo(v,y0);ctx.lineTo(v,y1);}
    for(let k=Math.ceil(ky0/factor)*factor,v;(v=k*spacing)<=y1;k+=factor){v=pixels?align(v,t.d,t.f):v;ctx.moveTo(x0,v);ctx.lineTo(x1,v);}
    ctx.stroke();
  }
  // Sheet templates. Sizes are landscape width × height in mm. The margin is the zone
  // strip between the paper edge and the drawing border; zones count across × down.
  const IN=25.4,inch=(w,h)=>[+(w*IN).toFixed(4),+(h*IN).toFixed(4)];
  const small=5.08,medium=7.62,large=10.16;
  const SIZES=[
    ["A4","ISO","A4",297,210,small,6,4],["A3","ISO","A3",420,297,small,8,6],["A2","ISO","A2",594,420,medium,12,8],
    ["A1","ISO","A1",841,594,large,16,12],["A0","ISO","A0",1189,841,large,24,16],
    ["ANSI A","ANSI","A",...inch(11,8.5),small,4,4],["ANSI B","ANSI","B",...inch(17,11),small,8,4],
    ["ANSI C","ANSI","C",...inch(22,17),medium,8,6],["ANSI D","ANSI","D",...inch(34,22),large,12,8],
    ["ANSI E","ANSI","E",...inch(44,34),large,16,12],
    ["Altium A4","Altium","A4",...inch(11.5,7.6),small,4,4],["Altium A3","Altium","A3",...inch(15.5,11.1),small,6,4],
    ["Altium A2","Altium","A2",...inch(22.3,15.7),medium,8,6],["Altium A1","Altium","A1",...inch(31.5,22.3),large,12,8],
    ["Altium A0","Altium","A0",...inch(44.6,31.5),large,16,12],["Altium A","Altium","A",...inch(9.5,7.5),small,4,4],
    ["Altium B","Altium","B",...inch(15,9.5),small,6,4],["Altium C","Altium","C",...inch(20,15),medium,8,6],
    ["Altium D","Altium","D",...inch(32,20),large,12,8],["Altium E","Altium","E",...inch(42,32),large,16,12],
    ["Letter","Altium","Letter",...inch(11,8.5),small,4,4],["Legal","Altium","Legal",...inch(14,8.5),small,6,4],
    ["Tabloid","Altium","Tabloid",...inch(17,11),small,6,4],
    ["OrCAD A","OrCAD","A",...inch(9.9,7.9),small,4,4],["OrCAD B","OrCAD","B",...inch(15.4,9.9),small,6,4],
    ["OrCAD C","OrCAD","C",...inch(20.6,15.6),medium,8,6],["OrCAD D","OrCAD","D",...inch(32.6,20.6),large,12,8],
    ["OrCAD E","OrCAD","E",...inch(42.8,32.8),large,16,12]
  ].map(([name,family,label,width,height,margin,zonesX,zonesY])=>({name,family,label,width,height,margin,zonesX,zonesY}));
  const sizeByName=new Map(SIZES.map(s=>[s.name,s]));
  // Sheets saved before templates existed are Altium A4 with the Standard title block.
  const DEFAULT_SIZE="Altium A4",TITLE_BLOCKS=["standard","ansi","iso","custom","none"],ORIENTATIONS=["landscape","portrait"];
  const plain=v=>v&&typeof v==="object"&&!Array.isArray(v);
  const count=(v,max)=>Number.isInteger(v)&&v>=1&&v<=max?v:null;
  function sheetOf(doc){
    const s=plain(doc?.sheet)?doc.sheet:{},size=sizeByName.get(s.size)||sizeByName.get(DEFAULT_SIZE);
    const portrait=s.orientation==="portrait",z=plain(s.zones)?s.zones:{};
    const infinite=isInfinite(doc);
    return {size:infinite?"none":size.name,family:size.family,label:infinite?"Infinite":size.label,orientation:portrait?"portrait":"landscape",
      width:portrait?size.height:size.width,height:portrait?size.width:size.height,margin:size.margin,
      zonesX:count(z.x,32)||(portrait?size.zonesY:size.zonesX),zonesY:count(z.y,26)||(portrait?size.zonesX:size.zonesY),
      border:s.border!==false,showZones:s.showZones!==false,
      titleBlock:TITLE_BLOCKS.includes(s.titleBlock)?s.titleBlock:infinite?"none":"standard",
      customTitleBlock:plain(s.customTitleBlock)?s.customTitleBlock:null,
      params:plain(s.params)?s.params:{}};
  }
  // lenient: a file from a newer version (model.js): an unknown size, orientation or title block is
  // kept as written and drawn as the default (sheetOf).
  function validateSheet(s,lenient){
    const bad=()=>{throw Error("This file is not a supported Waffle project.");};
    const one=(v,ok)=>ok||lenient&&typeof v==="string"&&v.length<=64;
    if(!plain(s)||s.infinite!==undefined&&typeof s.infinite!=="boolean")bad();
    if(s.size!=null&&!one(s.size,sizeByName.has(s.size)))bad();
    if(s.orientation!=null&&!one(s.orientation,ORIENTATIONS.includes(s.orientation)))bad();
    if(s.titleBlock!=null&&!one(s.titleBlock,TITLE_BLOCKS.includes(s.titleBlock)))bad();
    if(s.border!=null&&typeof s.border!=="boolean")bad();
    if(s.showZones!=null&&typeof s.showZones!=="boolean")bad();
    if(s.customTitleBlock!=null){
      const c=s.customTitleBlock;
      if(!plain(c)||c.width!=null&&!(typeof c.width==="number"&&c.width>0)||c.height!=null&&!(typeof c.height==="number"&&c.height>0)||
        c.fields!=null&&(!Array.isArray(c.fields)||c.fields.some(f=>!plain(f)||typeof f.label!=="string"||typeof f.value!=="string")))bad();
    }
    if(s.zones!=null&&(!plain(s.zones)||s.zones.x!=null&&!count(s.zones.x,32)||s.zones.y!=null&&!count(s.zones.y,26)))bad();
    if(s.params!=null&&(!plain(s.params)||Object.values(s.params).some(v=>typeof v!=="string")))bad();
  }
  // Sheet setup: a schematic's paper size and orientation, the choices of Properties › Document
  // settings. size is a sheetSizes name or "none" (an infinite sheet); a sheet that keeps the frame of
  // its imported source document has only "source" (that frame) and "none", and no orientation.
  // sheetSetup reads the setup; setSheetSetup is the one writer (the inspector, run_command
  // sheet_setup and add_document, the script API's setDocument). It refuses a choice the sheet does not
  // offer, naming the argument and the choices, before changing anything, and replaces doc.sheet
  // rather than changing it in place. A new size or orientation drops the zone counts set for the old one.
  const sourceFrame=doc=>doc.schDrawing||doc.schRestored?.sheet;
  function sheetSetup(doc){
    const s=sheetOf(doc),p=sourceFrame(doc);
    return s.size==="none"?{size:"none"}:p?{size:"source",width:p.width,height:p.height}:{size:s.size,orientation:s.orientation,width:s.width,height:s.height};
  }
  /** @param {{kind?:string,sheet?:any}} doc @param {{size?:string,orientation?:string}} [setup] */
  function setSheetSetup(doc,{size,orientation}={}){
    if(doc?.kind!=="schematic")throw Error("The sheet setup belongs to a schematic; this document is a "+doc?.kind+".");
    const quote=v=>JSON.stringify(v)??String(v),now=sheetSetup(doc),framed=!!sourceFrame(doc),papers=[...sizeByName.keys()];
    const sizes=framed?["source","none"]:[...papers,"none"];
    if(size!=null&&!sizes.includes(size))throw Error("size "+quote(size)+" is not a size this sheet offers"+
      (framed?" (it keeps the frame of its source document)":"")+"; it is one of "+sizes.join(", ")+" (none: an infinite sheet).");
    if(orientation!=null&&!ORIENTATIONS.includes(orientation))throw Error("orientation "+quote(orientation)+" is not an orientation; it is one of "+ORIENTATIONS.join(", ")+".");
    if(orientation!=null&&framed)throw Error("orientation "+quote(orientation)+" does not apply: this sheet keeps the frame of its source document, whose sizes are source and none.");
    if(orientation!=null&&(size??now.size)==="none")throw Error("orientation "+quote(orientation)+" needs a paper size, and this sheet is infinite; give size too, one of "+papers.join(", ")+".");
    const next={...(plain(doc.sheet)?doc.sheet:{})};
    let changed=false;
    if(size!=null&&size!==now.size){
      changed=true;
      if(size==="none")next.infinite=true;
      else{delete next.infinite;if(size!=="source"){next.size=size;delete next.zones;}}
    }
    if(orientation!=null&&orientation!==sheetOf({...doc,sheet:next}).orientation){changed=true;next.orientation=orientation;delete next.zones;}
    if(changed)doc.sheet=next;
    return sheetSetup(doc);
  }
  // Altium special strings: "=Name" resolves from the sheet's parameters, then the
  // project's, then built-in document values. Names are case-insensitive. A name that
  // resolves to nothing reads "*", as in Altium, unless the caller asks otherwise.
  let context=null,convertStrings=null;
  function setProject(project){context=project||null;}
  function convertSpecialStrings(v){
    if(v!==undefined)convertStrings=v!==false;
    return convertStrings??=G.WafflePref?.get?.("schematic.convertSpecialStrings",true)!==false;
  }
  function paramTable(source){
    const table=new Map();
    if(Array.isArray(source)){for(const p of source)if(p&&typeof p.name==="string")table.set(p.name.toLowerCase(),String(p.value??""));}
    else if(plain(source))for(const [k,v] of Object.entries(source))if(v!=null)table.set(k.toLowerCase(),String(v));
    return table;
  }
  const SPECIAL_TOKEN=/(^|[\s([{,;:/])=(?:"([^"]+)"|'([^']+)'|([A-Za-z_][A-Za-z0-9_]*))/g;
  const specialEnvCache=new WeakMap(),clockCache={sec:-1,date:"",time:""};
  function clockStrings(now){
    if(now)return {date:now.toLocaleDateString(),time:now.toLocaleTimeString(),sec:-1};
    const ms=Date.now(),sec=Math.floor(ms/1000);
    if(sec!==clockCache.sec){const d=new Date(ms);clockCache.sec=sec;clockCache.date=d.toLocaleDateString();clockCache.time=d.toLocaleTimeString();}
    return clockCache;
  }
  function specialEnv(project,doc,now,sheetParams,projectParameters){
    const clock=clockStrings(now);
    const host=G.WaffleNavHost;
    const rev=project&&!now&&projectParameters===undefined&&host?.project?.()===project&&typeof host.revision==="function"?host.revision():null;
    const cacheKey=rev!=null&&doc?doc:null;
    if(cacheKey){
      const hit=specialEnvCache.get(cacheKey);
      if(hit&&hit.project===project&&hit.rev===rev&&hit.sec===clock.sec&&hit.sheetParams===sheetParams)return hit;
    }
    const sheets=project?.documents?.filter(d=>d.kind==="schematic")||[],at=doc?sheets.indexOf(doc):-1;
    const sheet=doc?.kind==="schematic"&&(isInfinite(doc)||!doc.schDrawing&&!doc.schRestored)?sheetOf(doc):null;
    const file=doc?(doc.sourceName||doc.name+".SchDoc"):"";
    const total=sheets.length&&at>=0?String(sheets.length):undefined;
    const vName=A.variants.nameOf(project)||"Base";
    const builtin={title:doc?.name,sheetname:doc?.name,documentname:file,documentfullpathandname:file,projectname:project?.name,
      projectfilename:project?.name?project.name+".PrjPcb":undefined,
      company:project?.company,companyname:project?.company,
      sheetnumber:at>=0?String(at+1):undefined,sheettotal:total,sheetcount:total,
      currentdate:clock.date,currenttime:clock.time,date:clock.date,
      time:clock.time,sheetsize:sheet?.label,scale:sheet?"NONE":undefined,
      variantname:vName,activevariant:vName,variant:vName};
    const revTable=paramTable(G.WaffleRevisionRecord.fields(project));
    const tables=[paramTable(sheetParams&&plain(doc?.sheet)?doc.sheet.params:null),paramTable(doc?.parameters),revTable,paramTable(projectParameters ?? project?.parameters)];
    const env={project,rev,sec:clock.sec,sheetParams,builtin,tables};
    if(cacheKey)specialEnvCache.set(cacheKey,env);
    return env;
  }
  function resolveSpecialStrings(text,project,doc,{missing="*",now=null,sheetParams=true,projectParameters=undefined}={}){
    if(typeof text!=="string" || !text.includes("="))return text;
    let env;
    const owner=project!==undefined?project:context;
    // A name with spaces is quoted, as in part text (Waffle.partText): ="Drawn By".
    return text.replace(SPECIAL_TOKEN,(all,lead,double,single,bare)=>{
      env??=specialEnv(owner,doc,now,sheetParams,projectParameters);
      const key=(double??single??bare).trim().toLowerCase();
      const find=k=>{for(const t of env.tables){const v=t.get(k);if(v)return v;}};
      const val=find(key)??(key==="company"||key==="companyname"?find(key==="company"?"companyname":"company"):undefined)??env.builtin[key];
      return lead+(val==null||val===""?missing:val);
    });
  }
  // Display text on canvas: resolves special strings and C1.Field references when enabled, leaving raw authored text unmutated.
  function displayText(text,doc,project,part,def,projectParameters){
    let s=String(text??"");
    if(!convertSpecialStrings())return s;
    const owner=project!==undefined?project:context;
    if(s.includes("=")){
      if(part && A.partText)s=A.partText(s,part,def);
      s=resolveSpecialStrings(s,owner,doc,{missing:"*",projectParameters});
    }
    if(s.includes(".") && G.WaffleNoteFields?.resolveInlineText && owner){
      s=G.WaffleNoteFields.resolveInlineText(s,owner,doc);
    }
    return s;
  }
  // Title blocks are laid out in their own millimetre frame, anchored to the drawing
  // border's lower right corner. Captions are printed; values are special strings.
  const templates={
    // Altium's "Standard" block: 3.5 × 0.8 in.
    standard:{width:88.9,height:20.32,
      lines:[[0,7.62,88.9,7.62],[0,15.24,88.9,15.24],[12.7,7.62,12.7,15.24],[68.58,7.62,68.58,15.24],[63.5,15.24,63.5,20.32]],
      captions:[["Title",.8,.7],["Size",.8,8.32],["Number",13.5,8.32],["Revision",69.4,8.32],
        ["Date:",.8,16.51,"middle"],["File:",.8,19.05,"middle"],["Sheet",64.3,16.51,"middle"],["of",76.2,16.51,"middle"],["Drawn By:",64.3,19.05,"middle"]],
      values:[["=Title",12.7,4.6,2.8,62],["=SheetSize",1.6,12.5,2.4,10],["=DocumentNumber",14.5,12.5,2.4,52],["=Revision",70.4,12.5,2.4,17],
        ["=CurrentDate",12.7,16.51,1.65,50],["=DocumentFullPathAndName",12.7,19.05,1.65,50],["=SheetNumber",70.5,16.51,1.65,5],
        ["=SheetTotal",80,16.51,1.65,8],["=DrawnBy",74,19.05,1.65,14]],
      caption:{family:system,size:1.65},value:{family:system}},
    // An ASME Y14.1-style block: approvals on the left, then title, size, CAGE code,
    // drawing number, revision, scale and sheet. 6.25 × 1.75 in.
    ansi:{width:158.75,height:44.45,
      lines:[[0,11.1125,63.5,11.1125],[0,22.225,63.5,22.225],[0,33.3375,63.5,33.3375],[44.45,0,44.45,44.45],[63.5,0,63.5,44.45],
        [63.5,11.43,158.75,11.43],[63.5,27.94,158.75,27.94],[63.5,38.1,158.75,38.1],
        [76.2,27.94,76.2,38.1],[99.06,27.94,99.06,38.1],[143.51,27.94,143.51,38.1],[111.125,38.1,111.125,44.45]],
      captions:[["APPROVALS",1,1],["DATE",45.3,1],["DRAWN",1,12.1],["CHECKED",1,23.2],["APPROVED",1,34.3],["TITLE",64.4,12.3],
        ["SIZE",64.4,28.8],["FSCM NO.",77.1,28.8],["DWG NO.",99.9,28.8],["REV",144.4,28.8],
        ["SCALE",64.4,41.275,"middle"],["SHEET",112,41.275,"middle"],["OF",132,41.275,"middle"]],
      values:[["=DrawnBy",2,19.5,2.032,41],["=DrawnDate",45.5,19.5,1.8,17],["=CheckedBy",2,30.6,2.032,41],["=CheckedDate",45.5,30.6,1.8,17],
        ["=ApprovedBy",2,41.7,2.032,41],["=ApprovedDate",45.5,41.7,1.8,17],["=CompanyName",111.125,6.6,2.8,92,"center"],
        ["=Title",111.125,21.8,2.8,92,"center"],["=SheetSize",69.85,36.4,2.8,11,"center"],["=CAGE",87.63,36.4,2.032,21,"center"],
        ["=DocumentNumber",121.3,36.4,2.8,43,"center"],["=Revision",151.13,36.4,2.8,14,"center"],
        ["=Scale",75,41.275,1.8,35],["=SheetNumber",125.5,41.275,1.8,6,"center"],["=SheetTotal",138,41.275,1.8,18]],
      caption:{family:"Arial",size:1.3},value:{family:"Arial"}},
    // ISO 7200 engineering title block: 180 × 36 mm.
    iso:{width:180,height:36,
      lines:[[0,12,180,12],[0,24,180,24],[60,0,60,36],[130,0,130,36],[155,12,155,36]],
      captions:[["LEGAL OWNER",1.2,1],["TITLE",61.2,1],["DOCUMENT NO.",131.2,1],
        ["DRAWN BY",1.2,13],["DATE",61.2,13],["REV",131.2,13],["SHEET",156.2,13],
        ["APPROVED BY",1.2,25],["SIZE",61.2,25],["SCALE",131.2,25],["TOTAL",156.2,25]],
      values:[["=CompanyName",2,8,2.4,56],["=Title",62,8,2.8,66],["=DocumentNumber",132,8,2.4,46],
        ["=DrawnBy",2,20,2.0,56],["=CurrentDate",62,20,2.0,66],["=Revision",132,20,2.2,21],["=SheetNumber",157,20,2.2,21],
        ["=ApprovedBy",2,32,2.0,56],["=SheetSize",62,32,2.0,66],["=Scale",132,32,2.0,21],["=SheetTotal",157,32,2.2,21]],
      caption:{family:"Arial",size:1.4},value:{family:"Arial"}}
  };
  function templateOf(style,doc){
    if(style!=="custom")return templates[style]||null;
    const cfg=doc?.sheet?.customTitleBlock,fields=Array.isArray(cfg?.fields)&&cfg.fields.length?cfg.fields:[{label:"TITLE",value:"=Title"},{label:"REV",value:"=Revision"}];
    const cols=2,rows=Math.max(1,Math.ceil(fields.length/cols)),width=cfg?.width||96,height=cfg?.height||Math.max(16,rows*8),cw=width/cols,ch=height/rows;
    const lines=[];
    for(let r=1;r<rows;r++)lines.push([0,r*ch,width,r*ch]);
    for(let c=1;c<cols;c++)lines.push([c*cw,0,c*cw,height]);
    return {width,height,lines,captions:fields.map((f,i)=>[f.label||"",(i%cols)*cw+1,Math.floor(i/cols)*ch+.8]),
      values:fields.map((f,i)=>[f.value||"",(i%cols)*cw+1.4,Math.floor(i/cols)*ch+ch*.64,2.0,cw-2.4]),
      caption:{family:"Arial",size:1.3},value:{family:"Arial"}};
  }
  function titleBlock(ctx,doc,project,style,right,bottom,scale,k=1,projectParameters){
    const t=templateOf(style,doc);if(!t)return;
    ctx.save();ctx.translate(right-t.width*k,bottom-t.height*k);ctx.scale(k,k);
    const s=scale*k;
    ctx.fillStyle=palette.paper;ctx.fillRect(0,0,t.width,t.height);
    ctx.strokeStyle=border;ctx.lineWidth=1/s;ctx.strokeRect(0,0,t.width,t.height);
    ctx.beginPath();for(const [x1,y1,x2,y2] of t.lines){ctx.moveTo(x1,y1);ctx.lineTo(x2,y2);}ctx.stroke();
    for(const [text,x,y,baseline="top"] of t.captions)glyph(ctx,text,x,y,{...t.caption,ink:border,baseline},s);
    for(const [text,x,y,size,maxWidth,align="left"] of t.values){
      const value=resolveSpecialStrings(text,project,doc,{missing:"",projectParameters});
      glyph(ctx,value,x,y,{...t.value,size,ink:wire,baseline:"middle",align,maxWidth},s);
    }
    ctx.restore();
  }
  // ASME Y14.1 numbers zones from the lower right corner and skips I and O.
  const zoneLetter=(i,ansi)=>ansi?"ABCDEFGHJKLMNPQRSTUVWXYZ"[i]||"?":String.fromCharCode(65+i);
  function zoneLayout(p,sheet,[left,top,right,bottom]){
    const w=right-left,h=bottom-top;
    if(!(w>0&&h>0)||p?.border===false||sheet?.border===false)return null;
    const inset=Math.min(sheet?.margin||5.08,w*.07,h*.07),x=left+inset,y=top+inset,r=right-inset,b=bottom-inset;
    return {inset,inner:[x,y,r,b],zones:p?.zones!==false&&sheet?.showZones!==false,
      cols:clamped(p?.zonesX||sheet?.zonesX||6,1,32),rows:clamped(p?.zonesY||sheet?.zonesY||4,1,26),ansi:sheet?.family==="ANSI"};
  }
  function page(ctx,doc,scale,drawGrid,viewport,project,extent,projectParameters){
    if (isInfinite(doc)) {
      const style = sheetOf(doc).titleBlock, title = templateOf(style, doc);
      const b = extent || ((!viewport || title) && drawingBounds(doc)), area = viewport || b;
      ctx.save(); ctx.fillStyle = palette.paper;
      ctx.fillRect(area[0], area[1], area[2]-area[0], area[3]-area[1]);
      if (drawGrid) sheetGrid(ctx, area, visibleGrid(doc), scale, null, doc.visibleGridStyle || "lines");
      if (title && area[2] >= b[2]-title.width && area[3] >= b[3]-title.height && area[0] <= b[2] && area[1] <= b[3])
        titleBlock(ctx, doc, project, style, b[2], b[3], scale, 1, projectParameters);
      ctx.restore(); return;
    }
    const p=doc.schDrawing||doc.schRestored?.sheet,[left,top,right,bottom]=pageBounds(doc),w=right-left,h=bottom-top;
    const sheet=p?null:sheetOf(doc);
    ctx.save();ctx.fillStyle=p?.paper||palette.paper;ctx.fillRect(left,top,w,h);
    // A drawGrid callback means the visible grid is on. The sheet draws its own lines (or dots).
    if(drawGrid && p?.showGrid!==false)sheetGrid(ctx,[left,top,right,bottom],visibleGrid(doc),scale,viewport,doc.visibleGridStyle||"lines");
    ctx.strokeStyle=border;ctx.lineWidth=1/scale;ctx.strokeRect(left,top,w,h);
    const zl=zoneLayout(p,sheet,[left,top,right,bottom]),inner=zl?zl.inner:[left,top,right,bottom];
    if(zl){
      const [x,y,r,b]=inner,{inset,zones,cols,rows,ansi}=zl;
      ctx.strokeStyle=border;ctx.lineWidth=1/scale;ctx.strokeRect(x,y,r-x,b-y);
      if(zones){
        const paint={family:system,size:Math.min(fontSize*inset/5.08,inset*.55),align:"center",baseline:"middle",ink:border};
        for(let i=0;i<cols;i++){
          const x0=x+(r-x)*i/cols,mid=x0+(r-x)/(2*cols),name=String(ansi?cols-i:i+1);
          if(i){path(ctx,[[x0,top],[x0,y]]);ctx.stroke();path(ctx,[[x0,b],[x0,bottom]]);ctx.stroke();}
          for(const y0 of [top+inset*.5,bottom-inset*.5])glyph(ctx,name,mid,y0,paint,scale);
        }
        for(let i=0;i<rows;i++){
          const y0=y+(b-y)*i/rows,mid=y0+(b-y)/(2*rows),name=zoneLetter(ansi?rows-1-i:i,ansi);
          if(i){path(ctx,[[left,y0],[x,y0]]);ctx.stroke();path(ctx,[[r,y0],[right,y0]]);ctx.stroke();}
          for(const x0 of [left+inset*.5,right-inset*.5])glyph(ctx,name,x0,mid,paint,scale);
        }
      }
    }
    // Native sheets carry their chosen title block. Imported sheets draw their own frame.
    if(sheet)titleBlock(ctx,doc,project,sheet.titleBlock,inner[2],inner[3],scale,{5.08:1,7.62:1.25,10.16:1.5}[sheet.margin]||1,projectParameters);
    if(templateVisible(p?.frame,viewport))for(const shape of p.frame){
      if(shape.kind==="text"){glyph(ctx,shape.text,shape.x,shape.y,shape,scale);continue;}
      if(shape.kind!=="path")continue; // a frame shape from a newer version
      if(path(ctx,shape.points,shape.closed)){
        if(shape.solid){ctx.fillStyle=shape.fill;ctx.fill();}
        ctx.strokeStyle=shape.ink;ctx.lineWidth=Math.max(shape.width,.65/scale);ctx.stroke();
      }
    }
    ctx.restore();
  }
  // Library drawings without source pens take Altium's defaults: black pins, maroon
  // body outlines over a pale yellow fill, and navy lines and text.
  function shapeInk(s){
    if(s.style==="pin")return pinInk;
    return s.kind!=="text" && (s.closed || s.fill || s.kind==="circle")?component:wire;
  }
  function shape(ctx,s,scale,selected){
    const p=s.schPaint;
    if(p?.pinNameFallback)return;
    const line=selected?select:p?.ink||shapeInk(s);
    if(s.kind==="text"){
      glyph(ctx,s.text,s.x,s.y,p||upright(ctx,{...face,size:s.size||1.5,angle:s.angle||0,align:s.align}),scale,selected?select:undefined);return;
    }
    // The one-pixel floor is the same as a wire's (canvas.js), so zoomed out a pin leg still matches its wire.
    ctx.strokeStyle=line;ctx.lineWidth=Math.max(1/scale,p?.width||s.width||.254);
    if(s.kind==="circle"){
      ctx.beginPath();ctx.arc(s.x,s.y,s.r,0,Math.PI*2);
    }else if(!G.WaffleSchCurves?.trace(ctx,s)&&!path(ctx,s.points,s.closed))return;
    if(s.fill){ctx.fillStyle=p?.fill||fillInk;ctx.fill();}
    ctx.stroke();
  }
  // Pin names sit inside the body and pin numbers above the pin line, outside it.
  function pinText(ctx,part,def,scale,selected){
    const shown=A.shownPinText(def);
    if(!shown.length)return;
    const ink=selected?select:null,sourceFont=def.schDrawing.pinFont;
    const unit=part.unit||part.part||1,mode=Number.isInteger(part.displayMode)&&part.displayMode>=0?part.displayMode:(part.alt?1:0); // pin text of a multi-part or alternate-mode symbol carries its gate/view
    for(const p of shown){
      if(p.part>0&&p.part!==unit)continue;
      const pm=Number.isInteger(p.displayMode)&&p.displayMode>=0?p.displayMode:(p.alt==null?null:p.alt?1:0);
      if(pm!=null&&pm!==mode)continue;
      const start=A.world(p.start,part),end=A.world(p.end,part),d=A.rotate(part.mirror?[-p.direction[0],p.direction[1]]:p.direction,part.angle||0);
      const vertical=Math.abs(d[1])>.5;
      const angle=vertical?-90:0,sign=vertical?-Math.sign(d[1]):Math.sign(d[0]);
      if(sourceFont){
        // Altium pin margins are measured from the pin's body end. The published
        // reference sheets use 70 mil inside and 80 mil outside, in every pin length.
        // Names sit centred on the pin line. A number sits outside, with the bottom of its text box
        // (the font's descent) on the pin line, so its digits clear the line by the descent, as Altium prints.
        const name=p.nameMargin??-1.778,number=p.numberMargin??2.032;
        if(p.name)glyph(ctx,p.name,start[0]+d[0]*name,start[1]+d[1]*name,
          {...(p.nameFont||sourceFont),align:sign>0?"right":"left",baseline:"middle",ink:pinInk,angle},scale,ink);
        if(p.number)glyph(ctx,p.number,start[0]+d[0]*number,start[1]+d[1]*number,
          {...(p.numberFont||sourceFont),align:sign>0?"left":"right",baseline:"bottom",ink:pinInk,angle},scale,ink);
        continue;
      }
      if(p.name)glyph(ctx,p.name,start[0]-d[0]*.6,start[1]-d[1]*.6,
        {family:system,size:fontSize,align:sign>0?"right":"left",baseline:"middle",ink:pinInk,angle},scale,ink);
      if(p.number){
        const mid=[(start[0]+end[0])/2,(start[1]+end[1])/2];
        glyph(ctx,p.number,mid[0]-(vertical?.25:0),mid[1]-(vertical?0:.25),
          {family:system,size:fontSize*.9,align:"center",baseline:"bottom",ink:pinInk,angle},scale,ink);
      }
    }
  }
  // A part's text with the name of its field before it, where the paint says to show one.
  const captioned=(paint,text)=>(paint?.caption?paint.caption+": ":"")+text;
  // Designator and Comment are navy system-font text, like Altium's parameters.
  function refs(ctx,i,pos,scale,selected,doc,def,project,projectParameters){
    for(const [key,offset,show,defaultAt] of [["ref",i.refAt,i.showRef,pos.ref],["value",i.valueAt,i.showValue,pos.value]]){
      if(show===false||!i[key])continue;
      const at=offset?A.world(offset,i):defaultAt;if(!at)continue;
      const source=i.schPaint?.[key];
      const paint=source?{...source,angle:source.angle+(i.angle||0)}:{...face,align:offset?"left":pos.align};
      const shown=key==="value"?displayText(i[key],doc,project,i,def,projectParameters):i[key];
      glyph(ctx,captioned(source,shown),at[0],at[1],paint,scale,selected?select:null);
    }
  }
  function portOutline(p){
    const half=p.height/2,w=p.width,t=Math.min(half,w/3),vertical=p.style>=4,flags=p.style%4;
    const left=vertical?Boolean(flags&2):Boolean(flags&1),right=vertical?Boolean(flags&1):Boolean(flags&2);
    const points=[[left?t:0,-half],[right?w-t:w,-half]];
    if(right)points.push([w,0]);
    points.push([right?w-t:w,half],[left?t:0,half]);if(left)points.push([0,0]);
    return points;
  }
  const grounded=p=>p.style===4||p.style===8;
  // Power port geometry follows Altium: a 100 mil stem, a 100 mil bar, and the power
  // ground's four bars narrowing from 200 mil at a 30 mil pitch.
  function powerSymbol(ctx,i,p,scale,color){
    const rotation=-(p.direction||0)*90,stem=2.54;
    ctx.save();ctx.rotate(A.rad(rotation));ctx.strokeStyle=color;ctx.lineWidth=Math.max(.2,.85/scale);
    const line=pts=>{path(ctx,pts);ctx.stroke();};
    if(!p.offSheet)line([[0,0],[stem,0]]);
    switch(p.offSheet?"offsheet":p.style){
      case "offsheet":{
        const tip=p.style===1?1.27:0,back=1.27-tip;
        line([[0,0],[.508+tip,0]]);
        for(const x of [.508,1.778])line([[x+back,-1.27],[x+tip,0],[x+back,1.27]]);
        break;
      }
      case 0:ctx.beginPath();ctx.arc(stem+.62,0,.62,0,Math.PI*2);ctx.stroke();break;
      case 1:case 7:line([[stem-1,-.8],[stem,0],[stem-1,.8]]);break;
      case 2:case 10:line([[stem,-1.27],[stem,1.27]]);break;
      case 3:line([[stem,-1.27],[stem-.3,-.65],[stem+.3,.65],[stem,1.27]]);break;
      case 4:case 8:
        for(let n=0;n<4;n++){const x=stem+n*.762,r=2.54-n*.762;line([[x,-r],[x,r]]);}break;
      case 5:line([[stem,-1.27],[stem+1.3,0],[stem,1.27],[stem,-1.27]]);break;
      case 6:case 9:line([[stem,-1.27],[stem,1.27]]);for(const y of [-1,0,1])line([[stem,y],[stem+.7,y-.6]]);break;
      default:line([[stem,-.8],[stem,.8]]);
    }
    ctx.restore();
    if(p.showName){
      // In the Altium print a bar facing up shares its top edge with the bottom
      // text anchor. The font supplies the space between the bar and the ink.
      const gap=p.offSheet?3.556:p.style===2&&p.direction===1?stem:grounded(p)?5.3:3.25;
      const d=A.rotate([1,0],rotation),offset=A.rotate([gap,0],rotation);
      glyph(ctx,i.text,...offset,{...p,angle:0,align:d[0]>.5?"left":d[0]<-.5?"right":"center",baseline:d[1]>.5?"top":d[1]<-.5?"bottom":"middle"},scale,color);
    }
  }
  // A plain label turned upside down (90 to 270 degrees, e.g. KiCad's 180 degree labels) is
  // drawn a half turn further and right-aligned: same anchor and side, readable text.
  const upsideDown=a=>{const v=((a||0)%360+360)%360;return v>=90-1e-9&&v<270-1e-9;};
  function label(ctx,i,scale,highlight,doc,project,projectParameters){
    const p=i.schPaint,ink=highlight?select:p?.ink||(p?.type==="port"||p?.type==="power"?component:wire);
    const shown=i.kind==="label"&&!p?.type?displayText(i.text,doc,project,undefined,undefined,projectParameters):i.text;
    ctx.save();ctx.translate(i.x,i.y);ctx.rotate(A.rad(i.angle||0));
    if(p?.type==="port"){
      ctx.translate(...p.offset);if(p.style>=4)ctx.rotate(-Math.PI/2);
      path(ctx,portOutline(p),true);ctx.fillStyle=p.paper||fillInk;ctx.fill();ctx.strokeStyle=ink;ctx.lineWidth=Math.max(.12,.8/scale);ctx.stroke();
      const pad=Math.min(p.width*.2,p.height*.6),x=p.align==="right"?p.width-pad:p.align==="left"?pad:p.width/2;
      glyph(ctx,i.text,x,0,{...p,angle:0,size:Math.min(p.size||fontSize,p.height*.84),baseline:"middle"},scale,highlight?select:p.textInk||component);
    }else if(p?.type==="power")powerSymbol(ctx,i,p,scale,ink);
    else if(p)glyph(ctx,shown,0,0,p,scale,ink);
    // Altium net labels rest on their wire: the anchor is the text's lower left.
    else{const flip=upsideDown(i.angle);if(flip)ctx.rotate(Math.PI);
      glyph(ctx,shown,0,i.at==="below"?2.1:i.kind==="netlabel"?-.35:0,
      {...face,size:i.size||fontSize,baseline:i.at==="below"?"top":i.kind==="netlabel"?"alphabetic":"bottom",align:flip?"right":"left"},scale,ink);}
    ctx.restore();
    crossReferences(ctx,i,scale,highlight);
  }
  // Zone label for a point on a schematic sheet (exact same ISO/ANSI math as page()).
  function zoneOf(doc, point) {
    if (!doc || doc.kind !== "schematic" || !Array.isArray(point) || isInfinite(doc)) return "";
    const p = doc.schDrawing || doc.schRestored?.sheet;
    const zl = zoneLayout(p, p ? null : sheetOf(doc), pageBounds(doc));
    if (!zl || !zl.zones) return "";
    const [x, y, r, b] = zl.inner, iw = r - x, ih = b - y;
    if (!(iw > 0 && ih > 0)) return "";
    const ci = Math.max(0, Math.min(zl.cols - 1, Math.floor((point[0] - x) / (iw / zl.cols))));
    const ri = Math.max(0, Math.min(zl.rows - 1, Math.floor((point[1] - y) / (ih / zl.rows))));
    return zoneLetter(zl.ansi ? zl.rows - 1 - ri : ri, zl.ansi) + String(zl.ansi ? zl.cols - ci : ci + 1);
  }
  function crossReferences(ctx,i,scale,highlight){
    for(const caption of i.schPaint?.crossReferences||[]){
      const at=A.world(caption.at,i);
      glyph(ctx,caption.text,...at,upright(ctx,{...caption,angle:caption.angle+(i.angle||0)}),scale,highlight?select:null);
    }
  }
  function drawCrossRefText(ctx, item, text, scale, highlight) {
    if (!text || !item) return;
    const off = A.isOffsheet ? A.isOffsheet(item) : item.kind === "offsheet";
    const angle = off ? A.offsheetAngle(item) : (item.angle || 0);
    const turned = ((Math.round(angle) % 360) + 360) % 360;
    const w = globalThis.WaffleSchObjects?.portShape ? WaffleSchObjects.portShape(item).w : (String(item.text || "").length * fontSize * .62 + 2.6);
    const dx = off && A.offsheetIO(item.io) === "unspecified" ? (w + 1.4) : (w + 1.0);
    const at = A.world([dx, 0], {x: item.x, y: item.y, angle: turned});
    const vertical = turned === 90 || turned === 270;
    const align = turned === 180 ? "right" : "left";
    glyph(ctx, "[" + text + "]", at[0], at[1], {
      family: system, size: fontSize * .78, align: vertical ? "left" : align, baseline: "middle",
      angle: vertical ? -90 : 0, ink: highlight ? select : border
    }, scale, highlight ? select : null);
  }
  // Altium marks a selection with a thin dashed outline in its selection green and
  // small square grips; resizable cards use a tight outline with clean rounded handles.
  function grip(ctx,p,scale){
    const s=3.6/scale, r=1.1/scale, x=p[0]-s, y=p[1]-s, w=s*2;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(x+r,y);ctx.arcTo(x+w,y,x+w,y+w,r);ctx.arcTo(x+w,y+w,x,y+w,r);ctx.arcTo(x,y+w,x,y,r);ctx.arcTo(x,y,x+w,y,r);ctx.closePath();
    ctx.fillStyle="#ffffff";ctx.fill();
    ctx.strokeStyle=select;ctx.lineWidth=1.4/scale;ctx.setLineDash?.([]);ctx.stroke();
    ctx.restore();
  }
  function selection(ctx,b,scale,gripsOnly=false){
    if(!b)return;
    ctx.save();ctx.strokeStyle=select;
    if(gripsOnly){
      ctx.lineWidth=1.35/scale;ctx.setLineDash?.([]);
      ctx.strokeRect(b[0],b[1],b[2]-b[0],b[3]-b[1]);
      ctx.restore();return;
    }
    const pad=3/scale,x=b[0]-pad,y=b[1]-pad,r=b[2]+pad,v=b[3]+pad;
    ctx.lineWidth=1/scale;ctx.setLineDash?.([4/scale,3/scale]);
    ctx.strokeRect(x,y,r-x,v-y);ctx.setLineDash?.([]);
    for(const p of [[x,y],[r,y],[r,v],[x,v]]){const s=2.4/scale;ctx.fillStyle=select;ctx.fillRect(p[0]-s,p[1]-s,s*2,s*2);}
    ctx.restore();
  }
  function labelBox(i,doc,shownText,project,projectParameters){
    const p=i.schPaint,fontSize=p?.size||i.size||2.032;
    const shown=shownText!==undefined?shownText:(i.kind==="label"&&!p?.type?displayText(i.text,doc,project,undefined,undefined,projectParameters):i.text);
    const w=Math.max(fontSize,String(shown||"").length*fontSize*.9);
    let box,origin=[0,0],angle=0;
    if(p?.type==="port"){
      angle=p.style>=4?-90:0;origin=p.offset;box=[0,-p.height*.5,p.width,p.height*.5];
    }else if(p?.type==="power"){
      const d=A.rotate([1,0],-p.direction*90),extent=(grounded(p)?5.4:4.2)+(p.showName?fontSize*1.5:0);
      const end=[extent*d[0],extent*d[1]],ww=Math.max(grounded(p)?2.7:1.4,p.showName?w*.55:0);
      box=[Math.min(-ww,end[0]-ww),Math.min(-1.4,end[1]-1.4),Math.max(ww,end[0]+ww),Math.max(1.4,end[1]+1.4)];
      if(Math.abs(d[0])>.5&&p.showName)box[d[0]>0?2:0]=d[0]*(extent+w);
    }else{
      angle=p?.angle||0;const x=p?.align==="center"?-w/2:p?.align==="right"?-w:0;
      const y=p?.baseline==="top"?0:p?.baseline==="middle"?-fontSize*.6:i.at==="below"?0:-fontSize*1.5;
      box=[x,y,x+w,y+fontSize*1.6];
      if(!p&&upsideDown(i.angle))box=[box[0],-box[3],box[2],-box[1]];
    }
    const corners=[[box[0],box[1]],[box[2],box[1]],[box[2],box[3]],[box[0],box[3]]];
    const bounds=A.bounds(corners.map(q=>A.world(A.world(q,{x:origin[0],y:origin[1],angle}),i)));
    for(const caption of p?.crossReferences||[]){
      const [x,y]=A.world(caption.at,i),b=labelBox({kind:"label",x,y,text:caption.text,angle:i.angle,schPaint:caption},doc,caption.text,project,projectParameters);
      bounds[0]=Math.min(bounds[0],b[0]);bounds[1]=Math.min(bounds[1],b[1]);bounds[2]=Math.max(bounds[2],b[2]);bounds[3]=Math.max(bounds[3],b[3]);
    }
    return bounds;
  }
  function sheetSettings(container,doc,apply,project){
    if(project)setProject(project);
    if(!container||doc?.kind!=="schematic")return;
    const fill=(ui,target)=>ui.fill(target,doc,apply,project,{plain,count,inch:IN});
    if(G.WaffleSheetInspector)fill(G.WaffleSheetInspector,container);
    else G.WaffleLazy?.appendOnLoad("WaffleSheetInspector",container,fill,e=>G.WaffleNavHost?.info(e));
  }
  function eligible(doc,{source=doc,includeRestored=false}={}){
    return doc.kind==="schematic" && !doc.schDrawing && (includeRestored || !doc.schRestored) &&
      /\.schdoc$/i.test(source.sourceName||"") && /^[a-f0-9]{64}$/.test(source.sourceSha256||"");
  }
  function sourceKey(item){
    if(G.WaffleTranslatorProvenance)return WaffleTranslatorProvenance.schematicSourceKey(item);
    const k=item.schSource;
    return Number.isInteger(k?.record)&&typeof k.role==="string"?k.record+":"+k.role:null;
  }
  // The saved fingerprint (schRestored.definitions) leaves only the styling out. Whether a symbol is still drawn as in the
  // source does not depend on its pins' types and functions, which an import may read otherwise than an earlier one.
  const fingerprints=new WeakMap(),STYLE=new Set(["schPaint"]),UNDRAWN=new Set(["schPaint","electrical","alternates"]);
  function symbolFingerprint(symbol,cache=fingerprints,leaveOut=STYLE){
    if(!symbol)return "";
    let value=cache.get(symbol);
    if(value)return value;
    // Project serialization sorts object keys. Hash the drawing without import-only
    // styling, preserving the order of the pins, primitives and vertices.
    const data=JSON.stringify(A.definitionGeometry({symbol}).symbol,(key,obj)=>{
      if(leaveOut.has(key))return undefined;
      if(!obj||typeof obj!=="object"||Array.isArray(obj))return obj;
      return Object.fromEntries(Object.keys(obj).sort().map(k=>[k,obj[k]]));
    });
    value=WaffleSourceFile.sha256(new TextEncoder().encode(data));
    cache.set(symbol,value);return value;
  }
  function planRestore(doc,library,source){
    if(!eligible(doc))throw Error("This sheet already has source appearance or has no linked binary SchDoc.");
    const original=source.documents?.[0];
    if(!original?.schDrawing || source.documents.length!==1 || original.sourceSha256!==doc.sourceSha256)
      throw Error("The selected file differs from the original SchDoc. Choose the revision used to import this sheet.");
    const byKey=new Map(original.items.map(item=>[sourceKey(item),item]));
    const defs=new Map(library.map(d=>[d.id,d])),originalDefs=new Map(source.library.map(d=>[d.id,d]));
    const appearance={sheet:original.schDrawing,items:Object.create(null),definitions:Object.create(null)};
    const cache=new WeakMap();
    let matched=0,custom=0;
    for(const item of doc.items){
      const key=sourceKey(item),other=key&&byKey.get(key);
      if(!other||other.kind!==item.kind)continue;
      matched++;
      const style={};
      if(other.schPaint)style.paint=other.schPaint;
      if(other.kind==="graphic"){
        if(other.closed!==undefined)style.closed=other.closed;
        if(other.fill!==undefined)style.fill=other.fill;
      }
      if(item.kind==="part"){
        const def=defs.get(item.def),ref=originalDefs.get(other.def);
        if(!def?.symbol || !ref?.symbol || def.name!==ref.name || def.sourceSymbolShapes ||
           symbolFingerprint(def.symbol,cache,UNDRAWN)!==symbolFingerprint(ref.symbol,cache,UNDRAWN)){
          custom++;
        }else{
          style.symbol=item.def;
          if(!Object.hasOwn(appearance.definitions,item.def)){
            appearance.definitions[item.def]={fingerprint:symbolFingerprint(def.symbol),
              shapes:ref.symbol.shapes.map(s=>s.schPaint||null),pins:ref.schDrawing?.pins||[],...(ref.schDrawing?.pinFont?{pinFont:ref.schDrawing.pinFont}:{})};
          }
        }
      }
      if(Object.keys(style).length)appearance.items[key]=style;
    }
    return {appearance,matched,custom};
  }
  const itemViews=new WeakMap(),definitionViews=new WeakMap();
  function restoredStyle(doc,item) {
    const rows=doc.schRestored?.items;
    if(!rows)return null;
    if(Object.hasOwn(rows,item.id))return rows[item.id];
    const key=sourceKey(item);
    return key&&Object.hasOwn(rows,key)?rows[key]:null;
  }
  function displayItem(doc,item){
    const style=restoredStyle(doc,item);
    if(!style)return item;
    const prior=itemViews.get(item);if(prior?.style===style)return prior.view;
    // Inherit current geometry, edited values and designators. Only the pens and
    // graphic fill flag come from the verified original.
    const view=Object.create(item);
    if(style.paint)view.schPaint=style.paint;
    if(style.fill!==undefined)view.fill=style.fill;
    if(style.closed!==undefined)view.closed=style.closed;
    itemViews.set(item,{view,style});return view;
  }
  function displayDef(doc,item,def){
    if(!doc.schRestored || !def?.symbol || def.sourceSymbolShapes)return def;
    const ref=restoredStyle(doc,item)?.symbol;
    if(ref!==def.id||!Object.hasOwn(doc.schRestored.definitions,ref))return def;
    const style=doc.schRestored.definitions[ref],cached=definitionViews.get(def.symbol);
    if(cached?.style===style)return cached.view;
    if(symbolFingerprint(def.symbol)!==style.fingerprint)return def;
    const view=Object.create(def);
    view.symbol=Object.create(def.symbol);
    view.symbol.shapes=def.symbol.shapes.map((s,n)=>style.shapes[n]?Object.assign(Object.create(s),{schPaint:style.shapes[n]}):s);
    view.schDrawing={pins:style.pins,pinFont:style.pinFont};definitionViews.set(def.symbol,{style,view});return view;
  }
  async function restore(doc,project,ctx){
    const original=await ctx.pickFile([".SchDoc"]);
    if(!original || !ctx.current())return;
    const source=await WaffleImport.read(doc.sourceName,new Uint8Array(await original.arrayBuffer()));
    if(!ctx.current())throw Error("The design changed while reading the SchDoc. Choose the original again.");
    const {appearance,matched,custom}=planRestore(doc,project.library,source);
    ctx.edit(()=>{doc.schRestored=appearance;},undefined,[{doc,items:[],fields:["schRestored"]}]);
    ctx.info("Restored sheet appearance · "+matched+(matched===1?" matched object":" matched objects")+(custom?" · "+custom+(custom===1?" custom symbol placement":" custom symbol placements")+" kept":""));
  }
  const extMap=Object.create(null);
  function registerExt(name,api){if(name&&api)extMap[name]=api;}
  function ext(name){return extMap[name]||null;}
  // Title block, zone letters and imported frame text without filling paper or grid (for hybrid GPU compositing).
  function pageChrome(ctx,doc,scale,viewport,project,extent,projectParameters){
    if(isInfinite(doc)){
      const style=sheetOf(doc).titleBlock,title=templateOf(style,doc);
      if(!title)return;
      const b=extent||drawingBounds(doc);
      if(!viewport||viewport[2]>=b[2]-title.width&&viewport[3]>=b[3]-title.height&&viewport[0]<=b[2]&&viewport[1]<=b[3])
        titleBlock(ctx,doc,project,style,b[2],b[3],scale,1,projectParameters);
      return;
    }
    const p=doc.schDrawing||doc.schRestored?.sheet,[left,top,right,bottom]=pageBounds(doc);
    const sheet=p?null:sheetOf(doc),zl=zoneLayout(p,sheet,[left,top,right,bottom]),inner=zl?zl.inner:[left,top,right,bottom];
    ctx.save();
    if(zl&&zl.zones){
      const [x,y,r,b]=inner,{inset,cols,rows,ansi}=zl;
      const paint={family:system,size:Math.min(fontSize*inset/5.08,inset*.55),align:"center",baseline:"middle",ink:border};
      for(let i=0;i<cols;i++){
        const x0=x+(r-x)*i/cols,mid=x0+(r-x)/(2*cols),name=String(ansi?cols-i:i+1);
        for(const y0 of [top+inset*.5,bottom-inset*.5])glyph(ctx,name,mid,y0,paint,scale);
      }
      for(let i=0;i<rows;i++){
        const y0=y+(b-y)*i/rows,mid=y0+(b-y)/(2*rows),name=zoneLetter(ansi?rows-1-i:i,ansi);
        for(const x0 of [left+inset*.5,right-inset*.5])glyph(ctx,name,x0,mid,paint,scale);
      }
    }
    if(sheet)titleBlock(ctx,doc,project,sheet.titleBlock,inner[2],inner[3],scale,{5.08:1,7.62:1.25,10.16:1.5}[sheet.margin]||1,projectParameters);
    if(templateVisible(p?.frame,viewport))for(const shape of p.frame)if(shape.kind==="text")glyph(ctx,shape.text,shape.x,shape.y,shape,scale);
    ctx.restore();
  }
  function titleBlockBounds(doc,defs,project,extent){
    const style=sheetOf(doc).titleBlock,t=templateOf(style,doc);
    if(!t)return null;
    if(isInfinite(doc)){
      const b=extent||drawingBounds(doc,defs);
      return [b[2]-t.width,b[3]-t.height,b[2],b[3]];
    }
    return pageBounds(doc);
  }
  WaffleKernelHost.when("model", W => W.registerValidator("schAppearance", {
    document(d, {lenient}) { if (d.sheet != null) validateSheet(d.sheet, lenient); }
  }), "validator:schAppearance");
  WaffleKernelHost.when("apiCalls", C => C.registerDocumentField("sheet", setSheetSetup), "docField:sheet");
  // canvas.js paints junctions and free graphics in `body`; Altium draws both in navy.
  return {sheetSizes:SIZES,importedGrid,visibleGrid,isInfinite,drawingBounds,sheetOf,validateSheet,sheetSetup,setSheetSetup,resolveSpecialStrings,convertSpecialStrings,displayText,captioned,setProject,sheetSettings,pageBounds,zoneOf,page,pageChrome,titleBlockBounds,shape,glyph,textQuad,textAdvance,upright,negation,singleNegation,refs,pinText,label,labelBox,fontStack,baselineShift,crossReferences,drawCrossRefText,selection,grip,wire,body:wire,component,select,get workspace(){return palette.workspace;},get paper(){return palette.paper;},get grid(){return palette.grid;},get marquee(){return palette.marquee;},setTheme,fontSize,eligible,sourceKey,planRestore,restore,displayItem,displayDef,registerExt,ext};
})();
