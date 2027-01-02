"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleBoardShape && typeof require === "function") require("../../kernel/geometry/board-shape-core.js");

globalThis.WaffleCanvas = (() => {
  const A = Waffle, PCB = WafflePCBAppearance, SCH=globalThis.WaffleSchAppearance;
  let T = globalThis.WafflePCBText;
  const color = {
    field: "#f8f9f7", grid: "#c5ccc6", board: "#22463f", edge: "#47695c",
    silk: "#f2edd7", top: "#ed9b84", bottom: "#7fadd0", inner: "#b598c8",
    pad: "#e1bf80", padEdge: "#f3d8a1", package: "#253230", packageEdge: "#78827a",
    ink: "#25353b", wire: "#406f60", note: "#64716b", select: "#087d82", lightSelect: "#a0efe2"
  };
  const labelFont = 'system-ui, -apple-system, BlinkMacSystemFont, "DejaVu Sans", sans-serif';
  // WebKitGTK: WebKit on desktop Linux, in the native Linux host or a browser such as GNOME Web.
  // canvas-gpu.js (loaded after this file) shares it to choose its texture uploads.
  function webKitGTK(nav = globalThis.navigator) {
    const ua = nav?.userAgent || "";
    return /AppleWebKit/.test(ua) && !/Chrome\/|Chromium\//.test(ua) && /^Linux\b/.test(nav?.platform || "") && !/Android/.test(ua);
  }
  const systemMono = 'ui-monospace, "SFMono-Regular", Menlo', dejavu = '"DejaVu Sans Mono"';
  // WebKitGTK repeats font fallback when drawing each new pad-caption size.
  const monoFont = (webKitGTK() ? dejavu + ", " + systemMono : systemMono + ", " + dejavu) + ", monospace";
  const bounded = (x, low, high) => Math.max(low, Math.min(high, x));
  const getDef = (defs, item, doc) => doc?.kind==="pcb" ? PCB.readDefinition(defs,item.def,doc,item) : defs.get(item.def);
  const layerOf = WaffleLayers.padLayer;
  const visible = (item, hidden) => item.kind === "part" || (!A.isImplicitWire?.(item) && !hidden?.has(item.layer || ""));
  const silkLayer = WaffleLayers.overlay, shapeLayer=WaffleLayers.shapeLayer, copperIndex=WaffleLayers.index;
  const chosen=(item,opts)=>item.id===opts.selected || opts.selectedIds?.has(item.id);
  const {boardLayer}=WaffleLayers, {layerRank}=PCB;
  const panelProjection=d=>d && globalThis.WafflePanel?.projectionOf?.(d);
  function projectedPanel(doc,defs,project,opts){
    const flat=WafflePanel.view(doc,defs,project,opts)||doc;
    return [flat,WafflePanel.definitionsFor(flat,defs)];
  }
  // The board side a layer belongs to; inner, multi and mechanical layers take the side in view.
  const layerSide=(l,flip)=>/^bottom/i.test(l)?"Bottom":/^top/i.test(l)||l==="Silk"?"Top":flip?"Bottom":"Top";
  const boardVisible=(i,opts,regions=null)=>i.kind==="part" || PCB.visible(boardLayer(i),PCB.shown(i,null,regions),opts);
  const mayHaveViaMark=i=>i.kind==="via" && (i.backdrill || i.ipc4761 && i.ipc4761!=="none");
  // The copper layers an object names; for a part, those its footprint names too.
  // memo: footprint -> names, for one reading of a board or for as long as the library stands.
  function copperNames(item,doc,defs,add,memo) {
    for(const name of [item.layer,item.fromLayer,item.toLayer])if(copperIndex(name)>=0)add(name);
    if(item.kind!=="part")return;
    const fp=getDef(defs,item,doc)?.footprint;
    if(!fp)return;
    let names=memo.get(fp);
    if(!names){
      const found=new Set(),take=x=>{for(const name of [x.layer,x.fromLayer,x.toLayer])if(copperIndex(name)>=0)found.add(name);};
      fp.pads?.forEach(take);fp.shapes?.forEach(take);
      memo.set(fp,names=[...found]);
    }
    for(const name of names)add(name);
  }
  let copperTally=null,footprintCopper=new WeakMap(),footprintCopperAt,summaryAsked=false;
  // A change outside the items that can change what a part's footprint names: the layer stack (a mirrored
  // footprint is read against the board's inner layers, pcb-appearance.js). A library change is followed by
  // the parts of the definitions it changed (definitions below).
  const changesFootprints=o=>o.keys.has("stackup")||o.keys.has("*");
  const copperLists=new WeakMap();
  // env ({project}): the document is the editor's own. Its layers are then kept from edit to edit by
  // the change summary (edit-summary.js) and the board is not read again after each one.
  function routingLayers(doc,defs,env) {
    const E=env&&globalThis.WaffleEditSummary;
    let state=null;
    if(E){
      const library=globalThis.WaffleJournal?.libraryVersion?.();
      if(library!==footprintCopperAt){footprintCopper=new WeakMap();footprintCopperAt=library;}
      copperTally??=E.tally({keys:(item,d,f,count)=>copperNames(item,d,f,count,footprintCopper),outside:changesFootprints,definitions:true});
      state=copperTally.read(doc,{defs,project:env.project});
      // The same list for as long as the board uses the same layers: a reader sees by it that nothing moved.
      // (A changed layer stack starts the tally again, changesFootprints.)
      const kept=state.kept&&copperLists.get(doc);
      if(kept&&kept.state===state&&kept.version===state.version)return kept.list;
    }
    const names=new Set(["Top","Bottom"]),add=name=>names.add(name);
    // A stored layer stack lists every copper layer, used or not.
    for(const key of globalThis.WaffleStackup?.stored(doc)?.layers.map(l=>l.key).filter(Boolean)||[])names.add(key);
    if(state)for(const name of state.counts.keys())names.add(name);
    else{
      if(env&&!summaryAsked){summaryAsked=true;globalThis.WaffleLazy?.need?.("WaffleEditSummary")?.catch?.(()=>{/* silent: optional-cache */});}
      const memo=new Map();
      for(const item of doc.items)copperNames(item,doc,defs,add,memo);
    }
    const list=[...names].sort((a,b)=>copperIndex(a)-copperIndex(b));
    if(state?.kept)copperLists.set(doc,{state,version:state.version,list});else if(state)copperLists.delete(doc);
    return list;
  }
  function canContact(item,parent,opts,doc) {
    item=PCB.shown(item,parent,PCB.paintRegions(doc));
    const declared=layerOf(parent,item);
    if(item.hidden || !PCB.visible(declared,item,opts))return false;
    if(!opts.routing)return true;
    const active=copperIndex(opts.layer);
    if(active<0 || opts.hidden?.has(opts.layer))return false;
    if(item.landLayers && !item.landLayers.some(k=>copperIndex(k)===active))return false;
    if(item.kind==="via"){
      if(!item.fromLayer&&!item.toLayer)return true;
      const [from,to]=WaffleLayers.copperInterval(item.fromLayer,item.toLayer);
      return from>=0 && active>=from && active<=to;
    }
    if(item.drill>0 && (item.plated===false || WaffleResolvedLand.taken(item,item)))return false;
    return declared===opts.layer || (declared==="Multi" && item.drill>0 && WaffleLayers.onLayer(declared,opts.layer,item));
  }
  function filteredFootprint(item,g,opts,regions){
    if(!g || (!opts.hidden?.size && opts.layerMode!=="single"))return g;
    return {shapes:g.shapes.filter(s=>PCB.visible(shapeLayer(item,s),s,opts)),pads:g.pads.filter(p=>PCB.visible(layerOf(item,p),PCB.shown(p,item,regions),opts))};
  }
  const gap = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const localBox=PCB.localBounds, partBox=PCB.partBounds;
  const partGeom=(def,kind,i)=>{const g=A.geometries(def,kind,i);return A.gate?A.gate(g,i,kind==="pcb"?1:def):g;};
  function boxCorners(b) { return [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]]; }
  function drawPath(ctx, points, closed = false) {
    if (!points?.length) return false;
    ctx.beginPath();
    ctx.moveTo(points[0][0], points[0][1]);
    for (let n = 1; n < points.length; n++) ctx.lineTo(points[n][0], points[n][1]);
    if (closed) ctx.closePath();
    return true;
  }
  // Board perimeter plus its cutouts (WaffleBoardShape) as one path. Fill and
  // clip it with the even-odd rule so cutouts read as non-board.
  // Returns the fill rule to use.
  function boardPath(ctx, contours, exact) {
    if (exact) {
      ctx.beginPath();
      for (const contour of contours) exact.traceContour(ctx, contour, true);
      return contours.length > 1 ? "evenodd" : "nonzero";
    }
    drawPath(ctx, contours[0], true);
    let rule = "nonzero";
    for (let i = 1; i < contours.length; i++) {
      const h = contours[i];
      if (h.length < 3) continue;
      ctx.moveTo(h[0][0], h[0][1]);
      for (let n = 1; n < h.length; n++) ctx.lineTo(h[n][0], h[n][1]);
      ctx.closePath();
      rule = "evenodd";
    }
    return rule;
  }
  function appendArc(ctx, g) {
    const start = A.arcPoint(g, g.start);
    ctx.moveTo(start[0], start[1]);
    ctx.arc(g.c[0], g.c[1], g.r, -A.rad(g.start), -A.rad(g.start + A.arcSweep(g)), g.ccw);
  }
  function drawItemPath(ctx, item) {
    const arc = A.pathArc(item);
    if (!arc) return globalThis.WaffleSchCurves?.trace(ctx, item) || drawPath(ctx, item.points, item.closed);
    ctx.beginPath();
    appendArc(ctx, arc);
    return true;
  }
  function circle(ctx, x, y, r) {
    ctx.beginPath();
    ctx.arc(x, y, Math.max(0, r), 0, Math.PI * 2);
  }
  function capsule(ctx, length, width) {
    const r = Math.max(0, width / 2), half = Math.max(0, (length - width) / 2);
    ctx.beginPath();
    if (!(half > 0)) { ctx.arc(0, 0, r, 0, Math.PI * 2); return; }
    ctx.arc(-half, 0, r, Math.PI / 2, Math.PI * 1.5);
    ctx.arc(half, 0, r, -Math.PI / 2, Math.PI / 2);
    ctx.closePath();
  }
  function textAt(ctx, text, x, y, size, ink, align = "left", weight = 500, mono = false) {
    ctx.font = weight + " " + size + "px " + (mono ? monoFont : labelFont);
    ctx.textAlign = align;
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = ink;
    ctx.fillText(text, x, y);
  }
  const copper=PCB.color;
  function drawPad(ctx, p, scale, selected, boardView, parent = null, opts={}) {
    const layer=layerOf(parent,p), geometry=PCB.padGeometry(p,boardView?opts.layer||"Top":null,layer);
    if(!geometry)return;
    const {w,h,r:radius,shape,holeOnly:isHole,drill}=geometry;
    const via=boardView&&!parent&&p.kind==="via",land=via?PCB.viaInk(p,opts,selected):PCB.ink(layer,p,opts,selected);
    const hasBoardCaption=boardView && PCB.padCaption(p,parent,geometry,scale,opts);
    const hasSchCaption=!hasBoardCaption && !isHole && !boardView && parent && p.number && (selected || Math.min(w,h) * scale > 23);
    const splitSpan=via && !isHole && WaffleLayers.partialSpan(p) && geometry.min*scale>=8 && !selected && land!==PCB.system.dim;
    const slotted=drill > 0 && geometry.slotLength > drill;
    // Common circular vias/pads and unrotated simple pads need no transform save/restore.
    if (!hasBoardCaption && !hasSchCaption && !splitSpan && !slotted &&
        (shape==="circle" || !geometry.angle && (shape==="rect" || shape==="ellipse" || (shape==="roundrect" || shape==="obround") && !!ctx.roundRect))) {
      if (!isHole) {
        ctx.fillStyle=land;
        ctx.beginPath();
        if (shape==="circle") ctx.arc(geometry.x,geometry.y,w/2,0,Math.PI*2);
        else if (shape==="ellipse") ctx.ellipse(geometry.x,geometry.y,w/2,h/2,0,0,Math.PI*2);
        else if (shape==="rect") ctx.rect(geometry.x-w/2,geometry.y-h/2,w,h);
        else ctx.roundRect(geometry.x-w/2,geometry.y-h/2,w,h,radius);
        ctx.fill();
      }
      if (drill > 0) {
        const holeInk=boardView ? (p.kind==="via" ? PCB.system.hole : PCB.system.padHole) : "#f4f5f6";
        const unplated=isHole || p.plated===false;
        circle(ctx, p.x, p.y, drill/2);
        ctx.fillStyle=holeInk;ctx.fill();
        if(unplated){ctx.strokeStyle=PCB.system.drillEdge;ctx.lineWidth=.8/scale;ctx.stroke();}
      }
      return;
    }
    ctx.save();
    ctx.translate(geometry.x, geometry.y);
    if (geometry.angle) ctx.rotate(A.rad(geometry.angle));
    ctx.fillStyle=land;
    ctx.beginPath();
    if (shape==="circle" || shape==="ellipse") ctx.ellipse(0,0,w/2,h/2,0,0,Math.PI*2);
    else if (shape==="obround" || shape==="roundrect") {
      if(ctx.roundRect)ctx.roundRect(-w/2,-h/2,w,h,radius);
      else {
        const x=w/2,y=h/2;
        ctx.moveTo(-x+radius,-y);
        ctx.arcTo(x,-y,x,y,radius);ctx.arcTo(x,y,-x,y,radius);
        ctx.arcTo(-x,y,-x,-y,radius);ctx.arcTo(-x,-y,x,-y,radius);ctx.closePath();
      }
    }
    else if(shape==="octagon" || shape==="custom" && geometry.poly?.length>2)drawPath(ctx,PCB.padPolygon(geometry),true);
    else ctx.rect(-w/2,-h/2,w,h);
    if (!isHole) ctx.fill();
    // A via is its copper ring and one dark drill. A blind or buried via, once it is 8 px across, splits
    // its ring into the two copper colours of its span (the first layer's on top), its one extra cue;
    // tenting, fill and back-drill stay in the inspector (viastack.js paintMarks draws fill and back-drill at zoom).
    if (splitSpan) {
      ctx.fillStyle=copper(p.fromLayer);ctx.fill();
      ctx.beginPath();ctx.ellipse(0,0,w/2,h/2,0,0,Math.PI);ctx.closePath();ctx.fillStyle=copper(p.toLayer);ctx.fill();
    }
    if (drill > 0) {
      let dx=0, dy=0;
      if (p.x!==geometry.x || p.y!==geometry.y) [dx,dy]=A.rotate([p.x-geometry.x,p.y-geometry.y],-geometry.angle);
      // Via holes and pad holes have their own system colours.
      const holeInk=boardView ? (p.kind==="via" ? PCB.system.hole : PCB.system.padHole) : "#f4f5f6";
      const unplated=isHole || p.plated===false;
      if (slotted) {
        ctx.save();
        if (dx || dy) ctx.translate(dx, dy);
        // drawPart/drawBoard already applied ctx.scale(-1, 1) for mirrored parts, so
        // local rotation aligns the capsule with Waffle.drillCore in world space.
        const turn=(p.angle||0)-geometry.angle+(geometry.slotAngle||0);
        if(turn)ctx.rotate(A.rad(turn));
        capsule(ctx, geometry.slotLength, drill);
        ctx.fillStyle=holeInk;ctx.fill();
        if(unplated){ctx.strokeStyle=PCB.system.drillEdge;ctx.lineWidth=.8/scale;ctx.stroke();}
        ctx.restore();
      } else {
        circle(ctx, dx, dy, drill/2);
        ctx.fillStyle=holeInk;ctx.fill();
        if(unplated){ctx.strokeStyle=PCB.system.drillEdge;ctx.lineWidth=.8/scale;ctx.stroke();}
      }
    }
    if (hasBoardCaption) padText(ctx,p,geometry,scale,opts,parent,land);
    else if (hasSchCaption) {
      const turn=(p.angle || 0) + (parent.angle || 0);
      if (turn) ctx.rotate(-A.rad(turn));
      const fontSize = Math.min(h*.56, w*1.3/(String(p.number).length+1));
      textAt(ctx, p.number, 0, fontSize*.34, fontSize, "#161719", "center", 600, true);
    }
    ctx.restore();
  }
  // Pad numbers and net names, drawn upright over the land as Altium does
  // once a pad is large enough on screen. Text contrast follows the land ink.
  const lightness=new Map();
  function light(ink){
    let v=lightness.get(ink);
    if(v===undefined){
      const n=/^#[0-9a-f]{6}$/i.test(ink)?parseInt(ink.slice(1),16):0;
      v=(.299*(n>>16&255)+.587*(n>>8&255)+.114*(n&255))/255>.6;
      if(lightness.size>256)lightness.clear();
      lightness.set(ink,v);
    }
    return v;
  }
  // Screen px (WebKit rounds tiny fonts); net over number by cap height, no overlap.
  function padText(ctx,p,g,scale,opts,parent,land){
    const number=parent?String(p.number??""):"", net=opts.netNames===false?"":String(PCB.padNet(p,parent)||"");
    const {angle,mirror}=WaffleResolvedLand.place(g,parent);
    // The painter is already at the land, in its rotated and possibly mirrored frame.
    if(mirror)ctx.scale(-1,1);
    ctx.rotate(-A.rad(angle));
    if(opts.flipped)ctx.scale(-1,1);
    const quarter=Math.abs(Math.round(angle/90))%2===1;
    const sw=(quarter?g.h:g.w)*scale, sh=(quarter?g.w:g.h)*scale;
    ctx.scale(1/scale,1/scale);
    const ink=light(land)?"#000000":PCB.system.padText;
    const hole=p.drill>0, fit=(t,k)=>Math.min(sh*k,sw*.85/(.62*t.length+.3)), c=.74;
    const ns=fit(net,.24), us=fit(number,.22), half=((ns+us)*c+.22*Math.max(ns,us))/2;
    if(net && number && !hole && ns>=6 && us>=6){
      textAt(ctx,net,0,ns*c-half,ns,ink,"center",500,true);
      textAt(ctx,number,0,half,us,ink,"center",600,true);
      return;
    }
    const text=number||(hole&&(parent||p.kind!=="via")?"":net), size=fit(text,.45);
    if(text && size>=5)textAt(ctx,text,0,size*c/2,size,ink,"center",600,true);
  }
  function drawRegionPath(ctx,item) {
    const areas=PCB.regionAreas(item,!!(item.fill||item.cutout));
    if(!areas)return false;
    ctx.beginPath();
    for(const {outer,holes} of areas)for(const contour of [outer,...holes])WaffleBoardShape.traceContour(ctx,contour,true);
    return true;
  }
  function drawShape(ctx, s, kind, scale, selected, substrate, boardInk, layer) {
    const pcb = kind === "pcb";
    const silk = s.style === "silk" || /silk|overlay/i.test(s.layer || "");
    const packageBody=s.style==="package";
    const ink = boardInk || (selected ? (pcb ? color.lightSelect : color.select) :
      pcb ? (packageBody ? color.packageEdge : silk ? (substrate ? color.silk : "#64736b") : copper(s.layer)) : color.ink);
    ctx.strokeStyle=ink;
    if (s.kind === "text" && pcb && T) { T.draw(ctx,s,scale,ink,{layer:layer??s.layer}); return; }
    if (s.kind !== "text" && pcb && s.keepout && globalThis.WafflePCBDraw) {
      WafflePCBDraw.drawKeepout(ctx,s,{scale,ink});
      return;
    }
    if (s.kind === "text") {
      ctx.save(); ctx.translate(s.x, s.y); ctx.rotate(A.rad(s.angle || 0));
      textAt(ctx,s.text,0,0,s.size || (pcb ? .7 : 1.5),ink,s.align || "left",500,pcb);
      ctx.restore(); return;
    }
    if(pcb&&s.cutout){
      if(drawPath(ctx,s.points,true)){ctx.save();ctx.lineWidth=Math.max(1/scale,s.width||0);ctx.setLineDash?.([4/scale,3/scale]);ctx.stroke();ctx.restore();}
      return;
    }
    const exact=pcb&&s.regionShape&&drawRegionPath(ctx,s);
    if (s.kind === "circle") circle(ctx,s.x,s.y,s.r);
    else if (!exact && !drawItemPath(ctx,s)) return;
    if (s.fill) {
      ctx.fillStyle = pcb ? (packageBody ? (boardInk ? PCB.system.board : color.package) : ink) : (selected ? "#e0f4ee" : "#fafbf8");
      if(exact)ctx.fill("evenodd");else ctx.fill();
    }
    const stroke=pcb?PCB.shapeStrokeWidth(s):s.width||.24;
    if(stroke!==null){ctx.lineWidth=Math.max(.9/scale,stroke);ctx.stroke();}
  }
  function referencePositions(item, def, kind, scale) {
    const b = partBox(item,partGeom(def,kind,item));
    if (kind === "pcb") {
      const h = .68;
      return {ref:[(b[0]+b[2])/2,b[1]-.39],refSize:h,align:"center"};
    }
    const upright = (Math.abs(Math.round((item.angle || 0)/90)) % 2) !== 0;
    const x = upright ? b[2]+.9 : (b[0]+b[2])/2;
    // Altium places the Designator above a horizontal part and the Comment below it.
    const refSize = SCH?.fontSize || 1.72, valSize = SCH?.fontSize || 1.45;
    if (upright) return {ref:[x,item.y-.4],value:[x,item.y+refSize*1.15],refSize,valSize,align:"left"};
    return {ref:[x,b[1]-.9],value:[x,b[3]+valSize*1.15],refSize,valSize,align:"center"};
  }
  // Symbol text on a mirrored part: the mirrored anchor, readable glyphs (sch-place.js).
  function mirrorText(s){const flip=a=>Math.abs(Math.cos(A.rad(s.angle||0)))>.5?({left:"right",right:"left"})[a||"left"]||a:a;
    const out={...s,x:-s.x,align:flip(s.align)};if(s.schPaint)out.schPaint={...s.schPaint,align:flip(s.schPaint.align)};return out;}
  // Where a part's symbol text is painted (drawPart, WaffleSchAppearance.shape and glyph): its glyph box
  // in world, for each text shape drawn at this scale. A mirrored part draws its text unmirrored.
  function symbolTextQuads(i,def,g,scale){
    const out=[],frame={x:i.x,y:i.y,angle:i.angle||0},t=A.rad(frame.angle);
    const turned={getTransform:()=>({a:Math.cos(t),b:Math.sin(t),c:-Math.sin(t),d:Math.cos(t)})};
    for(const s0 of g?.shapes||[]){
      if(s0.kind!=="text"||s0.schPaint?.pinNameFallback)continue;
      const s=A.special(i.mirror?mirrorText(s0):s0,i,def);
      const paint=s.schPaint||SCH.upright(turned,{family:"Times New Roman",size:s.size||1.5,angle:s.angle||0,align:s.align});
      if(!s.text||(paint.size||1.5)*scale<2.4)continue;
      out.push(SCH.textQuad(s.text,[s.x,s.y],paint).map(q=>A.world(q,frame)));
    }
    return out;
  }
  // Distance from p to a glyph box (zero inside).
  function quadDistance(quad,p){
    if(WaffleBoardShape.polyContains(quad,p))return 0;
    let d=Infinity;for(let k=0;k<4;k++)d=Math.min(d,A.nearSegment(p,quad[k],quad[(k+1)%4]));
    return d;
  }
  function drawPart(ctx,i,def,kind,scale,opts,substrate,preview=false,doc=null) {
    const g = A.gate ? A.gate(A.geometries(def,kind,i),i,kind==="pcb"?1:def) : A.geometries(def,kind,i);
    if (!g) return;
    const pcb = kind === "pcb", selected = chosen(i,opts);
    ctx.save();
    ctx.translate(i.x,i.y); ctx.rotate(A.rad(i.angle || 0));
    const flipX=!!i.mirror;if(flipX)ctx.scale(-1,1);
    for (const s0 of g.shapes || []) {
      if(opts.hideRegionGuides&&s0.cutout)continue;
      if (pcb && opts.hidden?.has(shapeLayer(i,s0))) continue;
      // Library and catalogue previews: ".Designator" reads as the prefix ("R?"); other special strings and part text (A.partText) are hidden.
      if(preview && s0.kind==="text" && typeof s0.text==="string" && s0.text!==".Designator" && (s0.text[0]==="." || A.fieldReference(s0.text)))continue;
      const s1=preview && s0.kind==="text" && s0.text===".Designator"?{...s0,text:(def.prefix||"U")+"?"}:s0;
      const s=flipX&&s1.kind==="text"?mirrorText(s1):s1;if(s!==s1){ctx.save();ctx.scale(-1,1);}
      if(!pcb && SCH)SCH.shape(ctx,A.special(s,i,def),scale,selected);
      else drawShape(ctx,s,kind,scale,selected,substrate,undefined,pcb?shapeLayer(i,s):undefined);
      if(s!==s1)ctx.restore();
    }
    if (pcb) for (const p of g.pads || []) {
      if (opts.hidden?.has(layerOf(i,p))) continue;
      const lit = opts.highlight && (i.pinNets?.[p.number] ?? p.net) === opts.highlight;
      drawPad(ctx,p,scale,selected || lit,substrate,i,opts);
    }
    if (!pcb && selected) {
      ctx.fillStyle = "#fcfffc"; ctx.strokeStyle = color.select; ctx.lineWidth = 1.2/scale;
      for (const p of g.pins || []) { if(p.hidden)continue; if(SCH){SCH.grip(ctx,[p.x,p.y],scale);continue;} circle(ctx,p.x,p.y,2.5/scale); ctx.fill(); ctx.stroke(); }
    }
    ctx.restore();
    if(!pcb && SCH)SCH.pinText(ctx,i,def,scale,selected);
    if (preview || pcb && opts.hidden?.has(silkLayer(i))) return;
    const pos = referencePositions(i,def,kind,scale);
    if(!pcb && SCH){
      const shown = opts.compiledView ? opts.compiledView.displayPart(i) : i;
      const proj = ownerProject(doc, opts?.project);
      SCH.refs(ctx,A.gateLabel?A.gateLabel(shown,def):shown,pos,scale,selected,doc,def,proj,opts?.titleBlockParameters);
      globalThis.WaffleSchObjects?.drawParams(ctx,shown,pos,scale,selected,doc,def,proj,opts?.titleBlockParameters);return;
    }
    const refAt = i.refAt ? A.world(i.refAt,i) : pos.ref;
    const valAt = i.valueAt ? A.world(i.valueAt,i) : pos.value;
    const ink = pcb ? (substrate ? color.silk : color.ink) : color.ink;
    if (i.showRef!==false && i.ref && pos.refSize*scale > 3.3) textAt(ctx,i.ref,refAt[0],refAt[1],pos.refSize,ink,i.refAt?"left":pos.align,650,pcb);
    if (!pcb && i.showValue!==false && i.value && pos.valSize*scale > 3.3) textAt(ctx,i.value,valAt[0],valAt[1],pos.valSize,color.note,i.valueAt?"left":pos.align);
  }
  function circleAt(ctx, p, r, ink) { circle(ctx,p[0],p[1],r);ctx.fillStyle=ink;ctx.fill(); }
  // Altium marks a selected component with its primitives in the selection
  // color and a thin rectangle around its extent.
  function boardSelectionBox(ctx, b, scale) {
    const pad = 2/scale;
    ctx.save();ctx.globalAlpha*=.7;ctx.strokeStyle=PCB.system.selection;ctx.lineWidth=1/scale;
    ctx.beginPath();ctx.rect(b[0]-pad,b[1]-pad,b[2]-b[0]+pad*2,b[3]-b[1]+pad*2);ctx.stroke();ctx.restore();
  }
  function boardSelectionBoxes(ctx, boxes, scale, viewport) {
    if (!boxes.length) return;
    const pad = 2/scale;
    let any = false;
    ctx.save();ctx.globalAlpha*=.7;ctx.strokeStyle=PCB.system.selection;ctx.lineWidth=1/scale;
    ctx.beginPath();
    for (const b of boxes) {
      if (!b) continue;
      if (viewport && (b[2]+pad<viewport[0] || b[0]-pad>viewport[2] || b[3]+pad<viewport[1] || b[1]-pad>viewport[3])) continue;
      ctx.rect(b[0]-pad,b[1]-pad,b[2]-b[0]+pad*2,b[3]-b[1]+pad*2);
      any = true;
    }
    if (any) ctx.stroke();
    ctx.restore();
  }
  // Rubber-band selection: blue for enclosed objects, green for touching.
  // Selection marquee: a fill and a device-pixel edge in the palette's marquee ink. b: a box of the board, or {from,to},
  // the rectangle the screen shows between two of its points (a turned view tells them apart).
  function marquee(ctx,b,c,dpr){
    const [from,to]=b.from?[b.from,b.to]:[[b[0],b[1]],[b[2],b[3]]],m=ctx.getTransform(),k=Math.max(1,Math.round(dpr*1.5)),p=(x,y)=>[Math.round(x*m.a+y*m.c+m.e)+k%2/2,Math.round(x*m.b+y*m.d+m.f)+k%2/2];
    if(!b.from&&(m.b||m.c)){ctx.save();ctx.fillStyle=ctx.strokeStyle=c;ctx.globalAlpha=.16;ctx.fillRect(b[0],b[1],b[2]-b[0],b[3]-b[1]);ctx.globalAlpha=1;ctx.lineWidth=k/Math.hypot(m.a,m.b);ctx.strokeRect(b[0],b[1],b[2]-b[0],b[3]-b[1]);ctx.restore();return;}
    const [x,y]=p(...from),[X,Y]=p(...to);
    ctx.save();ctx.setTransform(1,0,0,1,0,0);ctx.fillStyle=ctx.strokeStyle=c;ctx.globalAlpha=.16;ctx.fillRect(x,y,X-x,Y-y);
    ctx.globalAlpha=1;ctx.lineWidth=k;ctx.strokeRect(x,y,X-x,Y-y);ctx.restore();
  }
  // #rrggbb a over b at opacity t (grid fading, both renderers).
  const tint=(a,b,t)=>"rgb("+[1,3,5].map(i=>Math.round(parseInt(b.slice(i,i+2),16)*(1-t)+parseInt(a.slice(i,i+2),16)*t))+")";
  function labelAnchor(ctx,i,scale,emphasize){
    // A hollow anchor remains distinct from a filled electrical junction.
    ctx.save();circle(ctx,i.x,i.y,(emphasize?4.1:2.5)/scale);
    ctx.strokeStyle="#fff";ctx.lineWidth=3/scale;ctx.stroke();
    ctx.strokeStyle=emphasize?color.select:SCH?.wire||color.wire;ctx.lineWidth=1.4/scale;ctx.stroke();ctx.restore();
  }
  function selectionBox(ctx, b, scale, overBoard) {
    const pad = 4/scale, x=b[0]-pad, y=b[1]-pad, w=b[2]-b[0]+pad*2, h=b[3]-b[1]+pad*2;
    ctx.strokeStyle = overBoard ? color.lightSelect : color.select;
    ctx.lineWidth = 1.1/scale;
    const r = Math.min(6/scale,w/3,h/3);
    for (const [cx,cy,dx,dy] of [[x,y,1,1],[x+w,y,-1,1],[x,y+h,1,-1],[x+w,y+h,-1,-1]]) {
      drawPath(ctx,[[cx+r*dx,cy],[cx,cy],[cx,cy+r*dy]]);
      ctx.stroke();
    }
  }
  function labelData(i, pcb) {
    const net = i.kind === "netlabel", size=i.size || (pcb ? .75 : net ? 1.45 : 2.0);
    return {size,dx:0,dy:net ? (i.at==="below" ? 1.4*size : -.52*size) : 0,align:net ? "center" : "left"};
  }
  const page=()=>globalThis.WaffleNavHost, variants=()=>globalThis.WaffleVariants;
  const variantSig=p=>p?.activeVariant?variants()?.signature?.(p)||"":"";
  function ownerProject(doc,explicit){
    if(explicit!==undefined)return explicit??null;
    const owned=A.projectOf?.(doc) || globalThis.WaffleSignals?.projectOf?.(doc);
    if(owned)return owned;
    const active=page()?.project?.();return active?.documents?.includes?.(doc)?active:null;
  }
  function isLiveRender(doc,opts){
    if(opts?.static || opts?.print || opts?.purpose==="print" || opts?.boardOnly || opts?.rules!=null)return false;
    if(opts && "project" in opts && opts.project===null)return false;
    const owner=ownerProject(doc,opts?.project);
    const H=page();
    if(typeof H?.project==="function")return owner===(H.project()??null);
    return !owner;
  }
  function resolveBoardText(i,doc,owner,paramVersion,resolved){
    const useDoc=resolved?resolved.doc:doc;
    const useProject=resolved?resolved.project:owner;
    if(i.sourceTextBox?.letterSet!=null && T)i=T.withLetters(i,useDoc);
    if(!(T?.hasDynamicText || T?.hasProjectText)?.(i))return i;
    return T.projectItem(i,useProject,resolved?null:(paramVersion??null),useDoc);
  }
  function boardText(i,doc,project,paramVersion,layer){
    const targetLayer=layer ?? (i.kind==="label" ? boardLayer(i) : i.layer);
    const owner=ownerProject(doc,project);
    const resolved=globalThis.WaffleCopper?.textOwner?.(doc,owner??undefined,targetLayer);
    return resolveBoardText(i,doc,owner,paramVersion,resolved);
  }
  function fallbackLabel(text){
    const [vertical,horizontal]=text.justify==="center"?["middle","center"]:text.justify.split("-");
    return {x:text.x,y:text.y,angle:text.angle,mirror:text.mirrored,vertical,horizontal};
  }
  function partTextBounds(row,doc,project,paramVersion){
    const text=row.text;
    if(row.box)return expand(row.box,text.size*.35);
    if(T)return T.paintBox(boardText(text,doc,project,paramVersion,text.layer));
    const {vertical,horizontal}=fallbackLabel(text);
    return paintedTextBox(text.text,text.size,text.mirrored&&horizontal!=="center"?
      (horizontal==="left"?"right":"left"):horizontal,[text.x,text.y],text.angle,vertical);
  }
  function partTextDistance(row,doc,p,project,paramVersion){
    if(T && !row.box)return T.hitDistance(boardText(row.text,doc,project,paramVersion,row.text.layer),p);
    const b=row.box||partTextBounds(row,doc,project,paramVersion);
    return Math.max(b[0]-p[0],p[0]-b[2],b[1]-p[1],p[1]-b[3],0);
  }
  function footprintText(shape,part,doc,def,project,paramVersion,layer){
    if(shape.kind!=="text")return shape;
    const targetLayer=layer ?? WaffleLayers.shapeLayer(part,shape);
    const owner=ownerProject(doc,project);
    const resolved=globalThis.WaffleCopper?.textOwner?.(doc,owner??undefined,targetLayer,part);
    const srcPart=resolved?.part || part;
    const srcDef=srcPart.def===part.def?def:(resolved?.project?.library?.find?.(d=>d?.id===srcPart.def)||def);
    return resolveBoardText(A.special(shape,srcPart,srcDef),doc,owner,paramVersion,resolved);
  }
  function textBox(i, pcb, doc, project) {
    if(!pcb&&SCH)return SCH.labelBox(i,doc,undefined,ownerProject(doc,project));
    if(pcb&&T&&i.kind==="label")return T.hitBox(boardText(i,doc,project,undefined,boardLayer(i)));
    const v=labelData(i,pcb);
    const w=String(i.text).length*v.size*.65;
    const x=v.align==="center"?-w/2:0;
    return A.bounds(boxCorners([x,v.dy-v.size,x+w,v.dy+.2*v.size]).map(p=>A.world(p,i)));
  }
  const expand=(b,amount)=>[b[0]-amount,b[1]-amount,b[2]+amount,b[3]+amount];
  const union=(a,b)=>[Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[2],b[2]),Math.max(a[3],b[3])];
  function paintedTextBox(text,size,align,origin,angle=0,baseline="alphabetic") {
    // Generous glyph envelope includes wide Unicode and fallback fonts.
    const width=(String(text).length+1)*size*1.6;
    const x=align==="center"?-width/2:align==="right"?-width:0;
    const frame={x:origin[0],y:origin[1],angle};
    const top=baseline==="top"||baseline==="hanging"?-.4:-1.45;
    const bottom=baseline==="top"||baseline==="hanging"?1.6:baseline==="middle"?1.2:.4;
    return A.bounds(boxCorners([x-size*.3,top*size,x+width,bottom*size]).map(p=>A.world(p,frame)));
  }
  function textHalo(text,size) {
    return text ? (String(text).length+1)*size*1.6 : 0;
  }
  function schematicObjectBox(i,objects) {
    let b=objects.box(i);const size=SCH?.fontSize||2.032;
    if(i.kind==="sheetsymbol"){
      // The title and an entry name can extend outside the symbol's interactive rectangle.
      let pad=Math.max(.25,textHalo(i.name,size),textHalo(i.file,size));
      for(const entry of i.entries||[])pad=Math.max(pad,3+textHalo(entry.name,size)*1.35);
      return expand(b,pad);
    }
    if(i.text&&i.kind==="offsheet"&&A.offsheetIO(i.io)==="unspecified"){
      const angle=((i.angle||0)%360+360)%360;
      b=union(b,paintedTextBox(i.text,size,angle===180?"right":"left",A.world([2.9,0],i),angle===90||angle===270?-90:0,"middle"));
    }else if(i.text&&(i.kind==="port"||i.kind==="offsheet")){
      const angle=i.kind==="offsheet"?A.offsheetAngle(i):i.angle||0;
      const center=A.world([objects.portShape(i).textX,0],{x:i.x,y:i.y,angle});
      b=union(b,paintedTextBox(i.text,size*.9,"center",center,angle%180?-90:0,"middle"));
    }else if(i.text&&i.kind==="power"&&i.showName!==false){
      const rotation=-(i.direction||0)*90,d=A.rotate([1,0],rotation),mark=objects.POWER[i.style];
      const offset=A.rotate([mark===4||mark===8?5.3:3.25,0],rotation),at=[i.x+offset[0],i.y+offset[1]];
      b=union(b,paintedTextBox(i.text,size,d[0]>.5?"left":d[0]<-.5?"right":"center",at,0,d[1]>.5?"top":d[1]<-.5?"bottom":"middle"));
    }else if(i.kind==="compilemask"){
      const caption=objects.maskCaptionAt(i);
      if(caption)b=union(b,caption.bounds);
    }
    return expand(b,.25);
  }
  const discBox=(x,y,r)=>[x-r,y-r,x+r,y+r];
  // A custom land and the active-layer pad stack can both exceed the nominal pad rectangle.
  function padOverhang(p) {
    const r=(p.drill||0)*(p.tent ? .6 : .5);
    let b=p.drill>0&&p.slotLength>p.drill?expand(A.bounds(A.drillCore(p,[p.x,p.y],p.angle||0)),r):discBox(p.x,p.y,r);
    const L=WaffleResolvedLand;
    const nominal=L.geometry(p);
    if(nominal?.poly)b=union(b,A.bounds(nominal.poly.map(q=>A.world(q,p))));
    if(p.padStack)for(const layer of Object.keys(p.padStack)){
      const g=L.geometry(p,layer);
      if(!g)continue;
      b=union(b,A.bounds((g.poly||boxCorners([-g.w/2,-g.h/2,g.w/2,g.h/2])).map(q=>A.world(q,g))));
    }
    return b;
  }
  let paintBoxes=new WeakMap(),variableFootprintText=new WeakMap(),paintVersion,paintPending=0;
  function syncPaintGeometry(){
    if(!T&&globalThis.WafflePCBText){
      T=globalThis.WafflePCBText;
      batches=undefined;pendingGeometry++;
    }
    const version=globalThis.WaffleJournal?.libraryVersion?.();
    if(version!==paintVersion || paintPending!==pendingGeometry){
      paintVersion=version;paintPending=pendingGeometry;
      paintBoxes=new WeakMap();variableFootprintText=new WeakMap();
    }
    return version;
  }
  function geometryPaintBox(g,pcb) {
    if (!g)return [-.5,-.5,.5,.5];
    if (!paintBoxes.has(g)){
      let b=localBox(g),stroke=.25;
      for(const s of g.shapes||[]){
        if(s.kind==="text"){
          // Part text (A.partText) differs per placed part, so each part measures its own.
          if(A.fieldReference(s.text) || pcb && (T?.hasDynamicText || T?.hasProjectText)?.(s)){
            if(!variableFootprintText.has(g))variableFootprintText.set(g,[]);
            variableFootprintText.get(g).push(s);
            continue;
          }
          const bounds=pcb&&T?union(T.paintBox(s,{layer:"Silk"}),T.paintBox(s,{layer:"Bottom silk"})):discBox(s.x,s.y,textHalo(s.text,s.schPaint?.size||s.size||(pcb?.7:1.5)));
          b=union(b,bounds);
        }
        stroke=Math.max(stroke,s.schPaint?.width||s.width||0);
      }
      if(pcb)for(const p of g.pads||[])if(p.drill||p.padStack||p.poly)b=union(b,padOverhang(p));
      paintBoxes.set(g,expand(b,stroke/2));
    }
    return paintBoxes.get(g);
  }
  function resolvePart(i,doc,defs,proj,restoredDef=true){
    let def=getDef(defs,i,doc);
    if(restoredDef&&doc.schRestored&&SCH)def=SCH.displayDef(doc,i,def);
    const V=proj?.activeVariant?variants():null;
    return V?V.displayPair(proj,doc,i,defs,def):{item:i,def};
  }
  function transformBox(box, item) {
    const l = item.mirror ? -box[2] : box[0], r = item.mirror ? -box[0] : box[2], t = box[1], b = box[3];
    const ix = item.x, iy = item.y, a = item.angle || 0;
    if (Number.isFinite(l) && Number.isFinite(r) && Number.isFinite(t) && Number.isFinite(b) && Number.isFinite(ix) && Number.isFinite(iy)) {
      if (!a) return [l + ix, t + iy, r + ix, b + iy];
      if (a % 90 === 0) {
        const q = ((a / 90) % 4 + 4) & 3;
        if (q === 0) return [l + ix, t + iy, r + ix, b + iy];
        if (q === 1) return [-b + ix, l + iy, -t + ix, r + iy];
        if (q === 2) return [-r + ix, -b + iy, -l + ix, -t + iy];
        return [t + ix, -r + iy, b + ix, -l + iy];
      }
      const rad = A.rad(a), c = Math.cos(rad), s = Math.sin(rad);
      const x1 = l * c - t * s, y1 = l * s + t * c;
      const x2 = r * c - t * s, y2 = r * s + t * c;
      const x3 = r * c - b * s, y3 = r * s + b * c;
      const x4 = l * c - b * s, y4 = l * s + b * c;
      return [Math.min(x1, x2, x3, x4) + ix, Math.min(y1, y2, y3, y4) + iy, Math.max(x1, x2, x3, x4) + ix, Math.max(y1, y2, y3, y4) + iy];
    }
    return A.bounds(boxCorners(box).map(p => A.world(p, item)));
  }
  function objectBox(i,doc,defs,project,paramVersion) {
    if(i.kind==="imageMarkup")return null;
    if(doc.schRestored && SCH)i=SCH.displayItem(doc,i);
    const pcb=doc.kind==="pcb";
    const objects=pcb?null:globalThis.WaffleSchObjects;
    if(objects?.KINDS.has(i.kind))return schematicObjectBox(i,objects);
    if(i.points){
      const region=pcb&&i.regionShape?PCB.curvedRegion(i):null,arc=i.arc?A.pathArc(i):null;
      let b=region?WaffleBoardShape.bounds(region):arc?WaffleBoardShape.contourBounds([arc]):A.bounds(i.points);
      const draw=pcb&&i.dimension&&globalThis.WafflePCBDraw;
      if(draw)for(const units of ["mm","mil"]){
        const g=draw.dimensionGeometry(i,{units});
        b=union(b,A.bounds([...g.lines.flat(),...g.arrows.flat(),...i.points]));
        if(g.text)b=union(b,expand(paintedTextBox(g.label,g.text.size,"center",g.text.at,g.text.angle),g.text.size*.2));
      }
      let width=Math.max(.254,i.width||i.schPaint?.width||0);
      if(pcb&&(i.maskExpansion!=null||i.pasteExpansion!=null))for(const opening of PCB.traceOpenings(i,boardLayer(i)))width=Math.max(width,opening.width);
      if(!b)return b;
      const half=width/2;
      if(!region&&!arc&&!draw){b[0]-=half;b[1]-=half;b[2]+=half;b[3]+=half;return b;}
      return expand(b,half);
    }
    if(i.kind==="part"){
      const proj=ownerProject(doc,project), rawPart=i;
      let def;({item:i,def}=resolvePart(i,doc,defs,proj));
      const geom=partGeom(def,doc.kind,i);
      let b=transformBox(geometryPaintBox(geom,pcb),i);
      const labels=pcb&&i.mirror?geom?.shapes:variableFootprintText.get(geom);
      for(const s of labels||[]){
        if(s.kind!=="text")continue;
        const layer=pcb?WaffleLayers.shapeLayer(i,s):null;
        const src=pcb && WaffleLayers.index(layer)>=0 ? rawPart : i;
        const shape=pcb?footprintText(s,src,doc,def,proj,paramVersion,layer):A.special(s,i,def),at=A.world([s.x,s.y],i);
        b=union(b,pcb&&T?T.paintBox(shape,{frame:src,layer}):discBox(...at,textHalo(shape.text,shape.schPaint?.size||shape.size||1.5)));
      }
      if(pcb){
        if(rawPart!==i){
          for(const row of PCB.partText(doc,i,def))if(WaffleLayers.index(row.text.layer)<0)b=union(b,partTextBounds(row,doc,proj,paramVersion));
          for(const row of PCB.partText(doc,rawPart,def))if(WaffleLayers.index(row.text.layer)>=0)b=union(b,partTextBounds(row,doc,proj,paramVersion));
        }else for(const row of PCB.partText(doc,i,def))b=union(b,partTextBounds(row,doc,proj,paramVersion));
        return b;
      }
      const pos=referencePositions(i,def,doc.kind);
      const ref=A.gateLabel(i,def).ref;
      for(const [key,rawText,offset,defaultAt,size,show] of [["ref",ref,i.refAt,pos.ref,pos.refSize,i.showRef],["value",i.value,i.valueAt,pos.value,pos.valSize,i.showValue]]){
        if(!rawText||!size||show===false)continue;
        const text = key === "value" && SCH?.displayText ? SCH.displayText(rawText, doc, proj, i, def) : rawText;
        const style=i.schPaint?.[key];
        b=union(b,paintedTextBox(SCH?.captioned?.(style,text)??text,style?.size||size,style?.align||(offset?"left":pos.align),offset?A.world(offset,i):defaultAt,
          style?(style.angle||0)+(i.angle||0):0,style?.baseline));
      }
      for(const [name,paint] of Object.entries(i.schPaint?.parameters||{})){
        if(i.paramShow?.[name]){
          const rawParam=i.parameters?.[name]??paint.text;
          const shownParam=SCH?.displayText?SCH.displayText(rawParam,doc,proj,i,def):rawParam;
          b=union(b,expand(paintedTextBox(SCH?.captioned?.(paint,shownParam)??shownParam,paint.size,paint.align,A.world(paint.at,i),(paint.angle||0)+(i.angle||0)),paint.size));
        }
      }
      if(!pcb&&SCH)for(const pin of A.shownPinText(def)){
        if(pin.part>0&&pin.part!==(i.unit||i.part||1))continue;
        const pm=A.itemDisplayMode?A.itemDisplayMode(pin):(Number.isInteger(pin.displayMode)&&pin.displayMode>=0?pin.displayMode:(pin.alt==null?null:pin.alt?1:0));
        const im=A.partDisplayMode?A.partDisplayMode(i):(Number.isInteger(i.displayMode)&&i.displayMode>=0?i.displayMode:(i.alt?1:0));
        if(pm!=null&&pm!==im)continue;
        const start=A.world(pin.start,i),end=A.world(pin.end,i),mid=[(start[0]+end[0])/2,(start[1]+end[1])/2];
        const font=def.schDrawing.pinFont;
        if(pin.name)b=union(b,discBox(...start,(font?Math.abs(pin.nameMargin??1.778):.6)+textHalo(pin.name,pin.nameFont?.size||font?.size||SCH.fontSize)));
        if(pin.number)b=union(b,discBox(...(font?start:mid),(font?Math.abs(pin.numberMargin??2.032):.25)+textHalo(pin.number,pin.numberFont?.size||font?.size||SCH.fontSize*.9)));
      }
      return b;
    }
    if(i.kind==="label"||i.kind==="netlabel"){
      const proj=ownerProject(doc,project);
      if(!pcb && SCH){
        const shown=i.kind==="label"&&!i.schPaint?.type&&SCH.displayText?SCH.displayText(i.text,doc,proj):i.text;
        return union([i.x,i.y,i.x,i.y],expand(SCH.labelBox(i,doc,shown,proj),textHalo(shown,i.schPaint?.size||i.size||SCH.fontSize)*.7));
      }
      if(pcb&&T&&i.kind==="label")return union([i.x,i.y,i.x,i.y],expand(T.paintBox(boardText(i,doc,proj,paramVersion,boardLayer(i))),.05));
      const d=labelData(i,pcb),position=A.world([d.dx,d.dy],i);
      return union([i.x,i.y,i.x,i.y],paintedTextBox(i.text,d.size,d.align,position,i.angle));
    }
    if(i.kind==="pad"||i.kind==="via"){
      if(!i.padStack && !i.poly && !(i.drill>0 && i.slotLength>i.drill)){
        const w=i.w||i.diameter, h=i.h||i.diameter, r=(i.drill||0)*(i.tent ? .6 : .5);
        if(Number.isFinite(i.x) && Number.isFinite(i.y) && Number.isFinite(w) && Number.isFinite(h) && r>=0){
          const hw=Math.abs(w)/2, hh=Math.abs(h)/2, a=i.angle||0;
          let lx, ly;
          if(!a || a%180===0){lx=hw;ly=hh;}
          else if(a%90===0){lx=hh;ly=hw;}
          else{const t=A.rad(a),c=Math.abs(Math.cos(t)),s=Math.abs(Math.sin(t));lx=hw*c+hh*s;ly=hw*s+hh*c;}
          const rx=lx>r?lx:r, ry=ly>r?ly:r;
          return [i.x-rx,i.y-ry,i.x+rx,i.y+ry];
        }
      }
      const b=padOverhang(i),land=A.bounds(A.itemPoints(i,null,doc.kind));
      return land?union(land,b):b;
    }
    return [i.x-.4,i.y-.4,i.x+.4,i.y+.4];
  }
  // Pure full rebuild for print/export and callers without a live view.
  function artBounds(doc,defs,project){
    syncPaintGeometry();
    let bounds=null;
    for(const item of doc.items){
      const b=objectBox(item,doc,defs,project);
      if(b && b.every(Number.isFinite))bounds=bounds?union(bounds,b):b;
    }
    return bounds;
  }
  // Net colour override (Nets panel, F5): tracks and polygons of a coloured net, except on dimmed layers.
  function netInk(i,opts){
    if(!opts.netColors||!i.net||(i.kind!=="track"&&i.kind!=="polygon"))return null;
    const c=opts.netColors.get(i.net);if(!c)return null;
    return opts.layerMode==="dim"&&!WaffleLayers.onLayer(boardLayer(i),opts.layer||"Top",i)?null:c;
  }
  // The path of a wire with its hop-overs; falsy when it has none.
  const hopPath=(path,i,doc,hops)=>globalThis.WaffleSchObjects?.hopPath(path,i,doc,hops);
  // The wires of a coloured net lie on a band of its colour, as Altium shows them (opts.wireColors: wire id → colour).
  // items: what one level of the sheet draws, in order. The bands go under all of it, so that none covers another wire,
  // but over a filled shape that is behind their wires.
  const WIRE_BAND=.9;
  function drawWireBands(ctx,items,from,doc,opts) {
    let k=from;
    for(;k<items.length&&!items[k].fill;k++){
      const raw=items[k],band=raw.kind==="wire"&&opts.wireColors.get(raw.id);
      if(!band)continue;
      const i=doc.schRestored && SCH?SCH.displayItem(doc,raw):raw;
      if(!hopPath(ctx,i,doc,opts.wireHops) && !drawItemPath(ctx,i))continue;
      const faint=fade(ctx,raw,opts);
      ctx.strokeStyle=band;ctx.lineWidth=schematicStrokeWidth(i)+WIRE_BAND;ctx.stroke();
      if(faint)ctx.restore();
    }
    return k+1; // where the next bands go: after that shape
  }
  const schematicStrokeWidth=i=>i.width||i.schPaint?.width||(i.kind==="wire"?.254:.2);
  function drawItem(ctx,i,doc,defs,scale,opts,substrate,regions) {
    if(opts.hideRegionGuides&&i.cutout)return;
    if(doc.schRestored && SCH)i=SCH.displayItem(doc,i);
    if(i.kind==="imageMarkup")return;
    const selected = chosen(i,opts), pcb=doc.kind === "pcb";
    const scoped=!pcb&&opts.schematicHighlightIds;
    const lit=scoped?scoped.has(i.id):opts.highlight && (i.net || opts.netByWire?.get(i.id) || (i.kind==="netlabel" ? i.text : ""))===opts.highlight;
    const accent=pcb ? PCB.system.selection : SCH?.select||color.select;
    const schBox=(b,gripsOnly=false)=>SCH?SCH.selection(ctx,b,scale,gripsOnly):selectionBox(ctx,b,scale,false);
    const schObj=!pcb&&globalThis.WaffleSchObjects;
    const markup=pcb?null:globalThis.WaffleMarkup;
    if(markup?.kind(i)){
      if(opts.notesDeferred)return;
      markup.draw(ctx,i,doc,defs,{...opts,scale});
      if(selected && !opts.noSelectionChrome && markup.policy(doc,opts).hit({kind:markup.kind(i),id:i.id})){
        const rg=schObj?.grips?.(i) || [];
        schBox(markup.rect(i),rg.length>0);
        if(SCH?.grip)for(const g of rg)SCH.grip(ctx,g.at,scale);
      }
      return;
    }
    const projOf=()=>ownerProject(doc,opts?.project);
    if (schObj&&schObj.KINDS.has(i.kind)) {
      schObj.draw(ctx,i,{doc,defs,project:projOf(),projectParameters:opts.titleBlockParameters,purpose:opts.purpose,print:opts.print,calculationRecords:opts.calculationRecords,widgetViews:opts.widgetViews,assets:opts.assets,policy:opts.notePolicy,viewport:opts.imageViewport,
        liveCrossRef:opts.liveCrossRefs?.get(i.id)||null,scale,selected,lit:lit||!scoped&&!!opts.highlight&&i.text===opts.highlight,select:accent,schBox:opts.noSelectionChrome?null:schBox});
      return;
    }
    if (i.kind==="part") {
      let def;({item:i,def}=resolvePart(i,doc,defs,projOf()));
      drawPart(ctx,i,def,doc.kind,scale,opts,substrate,false,doc);
      if (selected) pcb ? boardSelectionBox(ctx,partBox(i,partGeom(def,doc.kind,i)),scale) : schBox(partBox(i,partGeom(def,doc.kind,i)));
    } else if (i.keepout===true && pcb && i.points && globalThis.WafflePCBDraw) {
      WafflePCBDraw.drawKeepout(ctx,i,{scale,ink:selected||lit?accent:PCB.ink(boardLayer(i),i,opts,false)});
      return;
    } else if (i.dimension && pcb && globalThis.WafflePCBDraw) {
      WafflePCBDraw.drawDimension(ctx,i,{scale,ink:selected||lit?accent:PCB.ink(boardLayer(i),i,opts,false)});
    } else if (i.points) {
      const stroke=pcb?PCB.boardStrokeWidth(i):schematicStrokeWidth(i);
      const exact=pcb&&i.regionShape&&drawRegionPath(ctx,i);
      if (!exact && !(i.kind==="wire"&&schObj&&hopPath(ctx,i,doc,opts.wireHops)) && !drawItemPath(ctx,i)) return;
      if(i.fill){ctx.fillStyle=pcb?PCB.ink(boardLayer(i),i,opts,selected||lit):i.schPaint?.fill||"#ffffb0";if(exact)ctx.fill("evenodd");else ctx.fill();}
      if(stroke!==null){
        const dashed=pcb&&i.cutout;
        if(dashed)ctx.save();
        ctx.strokeStyle = (selected || lit) ? accent : pcb ? netInk(i,opts)||PCB.ink(boardLayer(i),i,opts,false) : i.schPaint?.ink || (i.kind==="wire" ? SCH?.wire||color.wire : SCH?.body||color.ink);
        ctx.lineWidth = Math.max(1/scale,stroke);
        if(dashed)ctx.setLineDash?.([4/scale,3/scale]);
        ctx.stroke();
        if(dashed)ctx.restore();
      }
      if (selected && i.kind!=="graphic" && pcb && (opts.selectedIds?.size || 0) <= (PCB.trackHandleLimit ?? 64)) {
        // Altium's square edit handles.
        const r=3/scale;ctx.fillStyle=PCB.system.selection;ctx.strokeStyle=PCB.system.board;ctx.lineWidth=1/scale;
        for(const p of i.points){ctx.beginPath();ctx.rect(p[0]-r,p[1]-r,r*2,r*2);ctx.fill();ctx.stroke();}
      } else if (selected && i.kind!=="graphic" && !pcb) {
        ctx.fillStyle=color.field;ctx.strokeStyle=accent;ctx.lineWidth=1.2/scale;
        for(const p of i.points){if(SCH){SCH.grip(ctx,p,scale);continue;}circle(ctx,p[0],p[1],2.6/scale);ctx.fill();ctx.stroke();}
      }
    } else if (i.kind==="via" || i.kind==="pad") {
      // Via stacks: T-M-B and full-stack vias show the land of the active layer;
      // filled and back-drilled vias get a mark once the hole is visible.
      const VS=i.kind==="via"&&globalThis.WaffleViaStack;
      const shownPad=PCB.shown(i,null,regions!==undefined?regions:PCB.paintRegions(doc));
      drawPad(ctx,shownPad,scale,selected || lit,true,null,opts);
      if(VS&&opts.viaMarks!==false&&mayHaveViaMark(i))VS.paintMarks(ctx,i,scale,opts.recordViaMark);
      if (selected) pcb ? boardSelectionBox(ctx,A.bounds(A.itemPoints(i,null,doc.kind)),scale) : schBox(A.bounds(A.itemPoints(i,null,doc.kind)));
    } else if (i.kind==="junction") {
      circleAt(ctx,[i.x,i.y],Math.max(.40,1.9/scale),selected||lit?accent:i.schPaint?.ink||SCH?.body||color.wire);
    } else if (i.kind==="label" || i.kind==="netlabel") {
      const proj=projOf();
      if(!pcb && SCH){
        SCH.label(ctx,i,scale,selected||lit,doc,proj,opts.titleBlockParameters);
        if(selected)schBox(SCH.labelBox(i,doc,undefined,proj,opts.titleBlockParameters));
        if(i.kind==="netlabel" && (opts.editorPane || "reuseBase" in opts))labelAnchor(ctx,i,scale,selected||i===opts.ghost);
        return;
      }
      if(pcb&&T&&i.kind==="label"){
        const layer=boardLayer(i),text=boardText(i,doc,proj,opts?.paramVersion,layer);
        T.draw(ctx,text,scale,selected || lit ? accent : PCB.ink(layer,i,opts,false),{layer});
        if(selected)boardSelectionBox(ctx,T.hitBox(text),scale);
        return;
      }
      ctx.save();ctx.translate(i.x,i.y);ctx.rotate(A.rad(i.angle || 0));
      const d=labelData(i,pcb), ink=selected || lit ? accent : pcb ? PCB.ink(boardLayer(i),i,opts,false) : i.kind==="netlabel"?color.wire:color.ink;
      if(d.size*scale>2.8) textAt(ctx,i.text,d.dx,d.dy,d.size,ink,d.align,pcb?590:530,pcb || i.kind==="netlabel");
      ctx.restore();
      if(selected) pcb ? boardSelectionBox(ctx,textBox(i,pcb,doc,proj),scale) : schBox(textBox(i,pcb,doc,proj));
    }
  }
  const maskedIds=(doc,defs)=>globalThis.WaffleSchObjects?.maskedIds(doc,defs);
  // An object of a sheet, and the band of a net's colour under it, is faint when it is among opts.masked: what a
  // compile mask leaves out. Junction dots and what is selected keep their colour, as in Altium.
  function fade(ctx,i,opts){
    const faint=opts.masked?.has(i.id)&&i.kind!=="junction"&&!chosen(i,opts);
    if(faint){ctx.save();ctx.globalAlpha*=.3;}
    return faint;
  }
  function drawSheetItem(ctx,i,doc,defs,scale,opts,substrate){
    const faint=fade(ctx,i,opts);
    drawItem(ctx,i,doc,defs,scale,opts,substrate);
    if(faint)ctx.restore();
  }
  // Objects that are not in the document, as it draws its own: what is placed, pasted or suggested.
  function drawLoose(ctx,items,doc,defs,scale,opts){
    if(doc.kind==="pcb")drawBoard(ctx,items,doc,defs,scale,opts);
    else for(const i of items)if(visible(i,opts.hidden))drawItem(ctx,i,doc,defs,scale,opts,false);
  }
  // Layers tied in PCB.order paint in the order met. Local paints share the full viewport's order.
  const boardOrder={force:null,last:null};
  // More objects than this leaving at once rebuild the list of drawn objects in one pass.
  const TAIL_MAX=32;
  // Objects of the list passed over (nothing to draw) on the way to a neighbour with a rank (placeAt).
  const WALK_MAX=64;
  // orderOnly: the layers met, by rank; orderMet is then where each is first met (Map layer -> the index in
  // items; -1 for a pour's, items.length for a batch's).
  let orderMet=null;
  function collectBoardLayers(items,doc,defs,scale,opts,pours,viewport,lod,orderOnly=false){
    const names=orderOnly?new Set():null, layers=orderOnly?null:new Map(), selectedParts=orderOnly?null:[], met=orderOnly?new Map():null, regions=PCB.paintRegions(doc);
    const hide=opts.hide?.size?opts.hide:null, lodInfo=lod?.info, lodSkip=lod?.skip?.size?lod.skip:null;
    const hasSelected=!!(opts.selected || opts.selectedIds?.size), hasHighlight=!!opts.highlight, hasNetColors=!!opts.netColors?.size;
    const noSpecial=!hasSelected && !hasHighlight && !hasNetColors, padCaptionMin=PCB.padCaptionMinPx;
    const cuBase=globalThis.WaffleCopper?.baseOf?.(doc,ownerProject(doc,opts && "project" in opts ? opts.project : undefined));
    const cuDoc=cuBase && cuBase.doc!==doc ? cuBase.doc : null;
    const hasAnnotations=!!(doc.pcbDrawing?.annotations || cuDoc?.pcbDrawing?.annotations), showDefaultRef=.68*scale>3.3;
    let at=-1;
    function bucket(layer){
      if(names){if(!names.has(layer)){names.add(layer);met.set(layer,at);}return;}
      let found=layers.get(layer);
      if(!found){found={layer,items:[],parts:[],labels:[],pours:[]};layers.set(layer,found);}
      return found;
    }
    for(const region of pours||[]){
      if(!region || !Array.isArray(region.bounds) || region.bounds.length!==4 || !PCB.visible(region.layer,region,opts))continue;
      const b=region.bounds;
      if(b[0]>viewport[2] || b[1]>viewport[3] || b[2]<viewport[0] || b[3]<viewport[1])continue;
      bucket(region.layer)?.pours.push(region);
    }
    for(let k=0;k<items.length;k++){
      const i=items[k];
      at=k;
      if(hide && hide.has(i))continue; // collab-object-motion.js
      const batched=lodInfo?lodInfo.get(i):undefined,skip=batched&&lodSkip&&lodSkip.has(batched.chunk);
      if(i.kind!=="part"){
        if(batched && !skip){
          if(noSpecial && (batched.kind==="t" || batched.geom.min*scale<=padCaptionMin))continue;
          if(!batches.special(i,batched,opts,scale))continue;
        }
        const layer=boardLayer(i);
        if(!names?.has(layer) && boardVisible(i,opts,regions))bucket(layer)?.items.push(i);
        if(i.maskExpansion!=null || i.pasteExpansion!=null)
          for(const opening of PCB.traceOpenings(i,layer))if(boardVisible(opening,opts))bucket(opening.layer)?.items.push(opening);
        continue;
      }
      const cuPart=cuDoc ? WaffleCopper.basePart(cuDoc,i.id,cuBase.project) : null;
      const simpleLabel=!hasAnnotations && !i.boardLabels && !i.designator && !cuPart?.boardLabels && !cuPart?.designator;
      const isChosen=hasSelected && chosen(i,opts);
      const useBatch=!!(batched && !skip && !isChosen && (!hasHighlight || !batched.nets.has(opts.highlight)));
      // Batched non-selected parts with no visible text/guides/captions skip definition and generator work.
      if(useBatch && batched.maxText*scale<1.5 && (!batched.guides || opts.hideRegionGuides) && batched.maxPad*scale<=padCaptionMin && simpleLabel && (names || !showDefaultRef)){
        if(i.showRef!==false && i.ref){
          const layer=silkLayer(i);
          if(!names?.has(layer) && PCB.visible(layer,i,opts))bucket(layer);
        }
        continue;
      }
      const def=getDef(defs,i,doc),fp=def?.footprint;
      if(!fp)continue;
      let shown=false;
      const groups=useBatch?batches.groups(batched,scale,opts):PCB.footprintLayers(i,fp);
      for(const group of groups){
        if(!PCB.visible(group.layer,null,opts))continue;
        bucket(group.layer)?.parts.push(i,group);
        if(selectedParts)shown=shown || group.shapes.length>0 || group.pads.some(p=>PCB.visible(group.layer,PCB.shown(p,i,regions),opts));
      }
      if(simpleLabel && (names || !showDefaultRef)){
        if(i.showRef!==false && i.ref){
          const layer=silkLayer(i);
          if(!names?.has(layer) && PCB.visible(layer,i,opts)){bucket(layer);shown=true;}
          else if(!names && PCB.visible(layer,i,opts))shown=true;
        }
      }else if(names){
        for(const layer of PCB.partTextLayers(doc,i,def))
          if(!names.has(layer) && PCB.visible(layer,i,opts))bucket(layer);
      }else for(const row of PCB.partText(doc,i,def)){
        if(!PCB.visible(row.text.layer,i,opts))continue;
        bucket(row.text.layer).labels.push(i,row);
        shown=true;
      }
      if(selectedParts && shown && isChosen)selectedParts.push(i);
    }
    at=items.length;
    if(lod)for(const l of lod.layers)bucket(l);
    // Flipped board: bottom layers paint above top layers.
    if(names){orderMet=met;return [...names].sort((a,b)=>layerRank(a,opts,opts.flipped)-layerRank(b,opts,opts.flipped));}
    const ordered=[...layers.values()].sort((a,b)=>layerRank(a.layer,opts,opts.flipped)-layerRank(b.layer,opts,opts.flipped));
    return {ordered,selectedParts};
  }
  function drawBoard(ctx,items,doc,defs,scale,opts,pours,viewport,lod,animDoc){
    const regions=PCB.paintRegions(doc);
    if(opts.partBoxesOnly){
      const boxes=[], pad=2/scale;
      for(const i of items){
        if(i.kind!=="part" || opts.hide?.has(i) || !chosen(i,opts))continue;
        const def=getDef(defs,i,doc), fp=def?.footprint;
        if(!fp)continue;
        const b=partBox(i,fp);
        if(viewport && (b[2]+pad<viewport[0] || b[0]-pad>viewport[2] || b[3]+pad<viewport[1] || b[1]-pad>viewport[3]))continue;
        let shown=false;
        for(const group of PCB.footprintLayers(i,fp)){
          if(!PCB.visible(group.layer,null,opts))continue;
          if(group.shapes.length>0 || group.pads.some(p=>PCB.visible(group.layer,PCB.shown(p,i,regions),opts))){shown=true;break;}
        }
        if(!shown)for(const row of PCB.partText(doc,i,def))if(PCB.visible(row.text.layer,i,opts)){shown=true;break;}
        if(shown)boxes.push(b);
      }
      boardSelectionBoxes(ctx,boxes,scale,viewport);
      return;
    }
    const {ordered,selectedParts}=collectBoardLayers(items,doc,defs,scale,opts,pours,viewport,lod);
    if(boardOrder.force){const at=boardOrder.force;ordered.sort((a,b)=>(at.get(a.layer)??1e9)-(at.get(b.layer)??1e9));}
    else boardOrder.last=ordered.map(p=>p.layer);
    // Preserve preview alpha across physical layer passes recorded by Smart PDF.
    const proj=ownerProject(doc,opts?.project), paramVer=opts?.paramVersion??null;
    const outer=typeof ctx.globalAlpha==="number"?ctx.globalAlpha:1,see=PCB.opacity,layerAlpha=PCB.layerAlpha||(()=>1);
    const hasSelected=!!(opts.selected || opts.selectedIds?.size), hasHighlight=!!opts.highlight, hasNetColors=!!opts.netColors?.size, minPx=1/scale;
    let base=outer,alpha=base;
    const fade=a=>{const v=base*a;if(v!==alpha){ctx.globalAlpha=alpha=v;}};
    for(const pass of ordered){
      opts.recordLayer?.(pass.layer);
      base=outer*layerAlpha(pass.layer);fade(1);
      const clip = opts.clipLayer?.(pass.layer,viewport);
      if (clip) {ctx.save();boardPath(ctx,clip,WaffleBoardShape);ctx.clip("evenodd");}
      if(pass.pours.length){
        ctx.save();ctx.globalAlpha=base*see.pour;
        const pourDoc=animDoc!==undefined?animDoc:(isLiveRender(doc,opts)?doc:null);
        for(const region of pass.pours){
          ctx.fillStyle=PCB.ink(region.layer,region,opts,opts.highlight && opts.highlight===region.net);
          if(!(viewport&&hasPath2D&&globalThis.WaffleCanvasFast?.paintPour(ctx,region,viewport,pourDoc))){
            const drawPour=globalThis.WafflePCBPours?.painter?.();
            if(drawPour)drawPour(ctx,region,pourDoc);
            else{
              let rings;try{rings=globalThis.WafflePCBPours?.contours?.(region);}catch{rings=null;} // silent: optional-cache: unreadable region skips canvas fill
              if(rings){ctx.beginPath();for(const xy of rings){ctx.moveTo(xy[0],xy[1]);for(let i=2;i<xy.length;i+=2)ctx.lineTo(xy[i],xy[i+1]);ctx.closePath();}ctx.fill("evenodd");}
            }
          }
        }
        ctx.restore();
      }
      if(lod)batches.draw(ctx,lod,pass.layer,LOD_CATS_ITEMS,scale,opts,fade,see);
      const trackInk=pass.layer!=="Multi"&&opts.layerMode!=="dim"?PCB.ink(pass.layer,null,opts,false):null;
      let lastStroke=null, lastWidth=-1;
      for(const i of pass.items){
        const kind=i.kind;
        fade(kind==="track"?see.track:kind==="via"?see.via:kind==="pad"?see.pad:1);
        if(kind==="track" && !i.fill && !i.keepout && !i.dimension && !i.cutout && !i.regionShape && !i.arc && i.width>0 && i.points?.length>1 && (!hasSelected || !chosen(i,opts))){
          const pts=i.points, lit=hasHighlight && i.net===opts.highlight;
          const ink=lit?PCB.system.selection:(hasNetColors?netInk(i,opts):null)||trackInk||PCB.ink(pass.layer,i,opts,false);
          const w=minPx>i.width?minPx:i.width;
          if(ink!==lastStroke){ctx.strokeStyle=lastStroke=ink;}
          if(w!==lastWidth){ctx.lineWidth=lastWidth=w;}
          ctx.beginPath();ctx.moveTo(pts[0][0],pts[0][1]);
          for(let m=1;m<pts.length;m++)ctx.lineTo(pts[m][0],pts[m][1]);
          if(i.closed)ctx.closePath();
          ctx.stroke();
          continue;
        }
        lastStroke=null;lastWidth=-1;
        drawItem(ctx,i,doc,defs,scale,opts,true,regions);
      }
      fade(1);
      if(lod)batches.draw(ctx,lod,pass.layer,LOD_CATS_PARTS,scale,opts,fade,see);
      for(let n=0;n<pass.parts.length;n+=2){
        const i=pass.parts[n],group=pass.parts[n+1];
        if(!group.shapes.length && !group.pads.length)continue;
        const selected=hasSelected && chosen(i,opts);
        ctx.save();ctx.translate(i.x,i.y);if(i.angle)ctx.rotate(A.rad(i.angle));if(i.mirror)ctx.scale(-1,1);
        for(const s of group.shapes){
          if(opts.hideRegionGuides&&s.cutout)continue;
          const lit=hasHighlight && s.net===opts.highlight,ink=PCB.ink(pass.layer,s,opts,selected||lit);
          const shape=footprintText(s,i,doc,s.kind==="text"?getDef(defs,i,doc):undefined,proj,paramVer,pass.layer);
          if(s.kind==="text" && (i.mirror || T && s.upright)){
            ctx.save();if(i.mirror)ctx.scale(-1,1);if(i.angle)ctx.rotate(-A.rad(i.angle));ctx.translate(-i.x,-i.y);
            if(T)T.draw(ctx,shape,scale,ink,{frame:i,layer:pass.layer});
            else drawShape(ctx,PCB.placeText(shape,i,pass.layer),"pcb",scale,selected,true,ink,pass.layer);
            ctx.restore();
          }else drawShape(ctx,shape,"pcb",scale,selected,true,ink,pass.layer);
        }
        if(group.pads.length)fade(see.pad);
        for(const pad of group.pads){
          const p=PCB.shown(pad,i,regions);
          if(!PCB.visible(pass.layer,p,opts))continue;
          const lit=hasHighlight && (i.pinNets?.[p.number]??p.net)===opts.highlight;
          drawPad(ctx,p,scale,selected||lit,true,i,opts);
        }
        fade(1);
        ctx.restore();
      }
      for(let n=0;n<pass.labels.length;n+=2){
        const i=pass.labels[n],row=pass.labels[n+1],text=row.text;
        if(text.size*scale<=(row.kind==="designator"?2.4:3.3))continue;
        const ink=PCB.ink(pass.layer,i,opts,hasSelected && chosen(i,opts));
        if(T)T.draw(ctx,boardText(text,doc,proj,paramVer,pass.layer),scale,ink,{lod:0});
        else{
          const {x,y,angle,mirror,vertical,horizontal}=fallbackLabel(text);
          ctx.save();ctx.translate(x,y);if(angle)ctx.rotate(A.rad(angle));if(mirror)ctx.scale(-1,1);
          const baseline=vertical==="top"?text.size:vertical==="middle"?text.size/2:0;
          textAt(ctx,text.text,0,baseline,text.size,ink,horizontal,600,true);ctx.restore();
        }
      }
      if (clip) ctx.restore();
    }
    opts.recordLayer?.(null);base=outer;fade(1);
    if(selectedParts.length)boardSelectionBoxes(ctx,selectedParts.map(i=>partBox(i,getDef(defs,i,doc).footprint)),scale,viewport);
  }
  // One part's lettering as world-space strokes and filled rings, for a renderer that keeps it as geometry.
  // It follows drawBoard's footprint text and label passes: minScale is the scale (CSS px per mm) above which
  // the glyphs show, and preview the box that stands in for footprint text at or below it. Null until the
  // text module has loaded. Text whose font module (pcb-text-rich.js) is still loading comes in the stroke
  // font, as drawBoard draws it meanwhile; the renderer asks again when that module arrives.
  function partVectorText(i,def,doc,project,paramVersion){
    const fp=def?.footprint;
    if(!T || !fp)return null;
    const out=[], proj=ownerProject(doc,project);
    const add=(layer,net,minPx,size,ink,place)=>{
      const world=place?points=>points.map(place):points=>points;
      out.push({layer,net,minScale:size>0?minPx/size:0,strokes:ink.strokes.map(s=>({width:s.width,points:world(s.points)})),
        regions:ink.regions.map(world),preview:ink.preview&&world(ink.preview)});
    };
    const {at}=PCB.footprintPlacement(i);
    for(const group of PCB.footprintLayers(i,fp))for(const s of group.shapes){
      if(s.kind!=="text")continue;
      const shape=footprintText(s,i,doc,def,proj,paramVersion,group.layer);
      if(!shape.text)continue;
      const framed=i.mirror || s.upright;
      add(group.layer,s.net,3,shape.size || .75,
        T.toPrimitives(shape,framed?{frame:i,layer:group.layer,preview:true}:{layer:group.layer,preview:true}),framed?null:at);
    }
    for(const row of PCB.partText(doc,i,def)){
      const text=boardText(row.text,doc,proj,paramVersion,row.text.layer);
      if(!text.text)continue;
      add(row.text.layer,null,row.kind==="designator"?2.4:3.3,row.text.size,T.toPrimitives(text,{}),null);
    }
    return out;
  }
  // A text object's lettering in the same form, with the box its selection outlines. Null until the text
  // module has loaded.
  function itemVectorText(i,doc,project,paramVersion){
    if(!T || i.kind!=="label")return null;
    const layer=boardLayer(i), text=boardText(i,doc,project,paramVersion,layer);
    if(!text.text)return [];
    const ink=T.toPrimitives(text,{layer,preview:true});
    const size=text.size>0?text.size:.75;
    return [{layer,net:i.net,minScale:3/size,strokes:ink.strokes,regions:ink.regions,preview:ink.preview,box:T.hitBox(text)}];
  }
  function drawingOrder(item) {
    if(globalThis.WaffleMarkup?.kind(item))return 5;
    if(item.kind==="sheetsymbol"||item.kind==="textframe"||item.kind==="image")return 0;
    if(item.kind==="track" || item.kind==="graphic") return item.layer==="Bottom" ? 0 : 1;
    if(item.kind==="wire")return 1;
    if(item.kind==="via" || item.kind==="pad")return 2;
    if(item.kind==="part")return 3;
    return 4;
  }
  // A radius about a pad's centre that holds its land and its hole on every layer: NaN for a pad with
  // rows per layer or an outline of its own, which are always placed.
  function padReach(pad){
    if(pad.poly||pad.padStack&&pad.stackMode&&pad.stackMode!=="simple")return NaN;
    const w=pad.w??pad.diameter,h=pad.h??pad.diameter,drill=pad.drill>0?Math.max(pad.drill,pad.slotLength||0)/2:0;
    return Math.max(w>0&&h>0?Math.hypot(w,h)/2:0,drill);
  }
  function distanceToPad(point,pad,layer,declared){
    const g=PCB.padGeometry(pad,layer,declared);
    let d=g&&!g.holeOnly?WaffleResolvedLand.distance(g,point,[g.x,g.y]):Infinity;
    if(pad.drill>0){
      const core=pad.slotLength>pad.drill?A.drillCore(pad,[pad.x,pad.y],pad.angle||0):null;
      if(core?.length===2)d=Math.min(d,Math.max(0,A.nearSegment(point,core[0],core[1])-pad.drill/2));
      else if(g?.holeOnly)d=Math.min(d,Math.max(0,gap(point,[pad.x,pad.y])-pad.drill/2));
    }
    return d;
  }
  function distanceToShape(p,s) {
    if(s.kind==="circle") {
      const d=gap(p,[s.x,s.y])-s.r;
      return s.fill?Math.max(0,d):Math.abs(d);
    }
    if(s.kind==="text") {
      const q=A.rotate([p[0]-s.x,p[1]-s.y],-(s.angle||0)),height=s.size||1.5;
      const width=s.text.length*height*.65,left=s.align==="center"?-width/2:0;
      return Math.hypot(Math.max(left-q[0],q[0]-left-width,0),Math.max(-height-q[1],q[1]-.2*height,0));
    }
    const ps=s.points;
    if(!ps?.length)return Infinity;
    const areas=PCB.regionAreas(s,!!(s.fill||s.cutout));
    if(areas){const {filled,distance}=distanceToAreas(p,areas,s.fill);return filled?0:Math.max(0,distance-(s.width||0)/2);}
    if(s.fill && WaffleBoardShape.polyContains(ps,p))return 0;
    let d=s.closed?A.nearSegment(p,ps[ps.length-1],ps[0]):Infinity;
    for(let n=1;n<ps.length;n++)d=Math.min(d,A.nearSegment(p,ps[n-1],ps[n]));
    return Math.max(0,d-(s.width||0)/2);
  }
  function distanceToArc(p,arc) {
    const S=WaffleBoardShape;
    if(S.within(arc,S.angleOf(arc.c,p)))return Math.abs(gap(p,arc.c)-arc.r);
    const [a,b]=S.ends(arc);
    return Math.min(gap(p,a),gap(p,b));
  }
  // {filled, distance}: filled is true inside a filled area, distance is to the nearest contour segment.
  function distanceToAreas(p,areas,fill) {
    let filled=false,distance=Infinity;
    for(const {outer,holes} of areas)for(const contour of [outer,...holes]){
      if(fill && WaffleBoardShape.crossings(contour,p))filled=!filled;
      for(const segment of contour)distance=Math.min(distance,segment.kind==="arc"
        ?distanceToArc(p,segment):A.nearSegment(p,segment.a,segment.b));
    }
    return {filled,distance};
  }
  function distanceToWireHop(i,p,doc,wireHops) {
    let last,distance=Infinity;
    // Measure the path emitted by the wire painter, including its replaced straight spans.
    const path={
      beginPath(){},
      moveTo(x,y){last=[x,y];},
      lineTo(x,y){
        const next=[x,y];
        distance=Math.min(distance,A.nearSegment(p,last,next));
        last=next;
      },
      arc(x,y,r,start,end,ccw){
        distance=Math.min(distance,distanceToArc(p,{kind:"arc",c:[x,y],r,start:-start*180/Math.PI,end:-end*180/Math.PI,ccw}));
        last=[x+r*Math.cos(end),y+r*Math.sin(end)];
      }
    };
    return hopPath(path,i,doc,wireHops)?distance:null;
  }
  let bodyHit=false;
  function hitDistance(i, p, defs, doc, tol, scale, opts) {
    if(doc.schRestored && SCH)i=SCH.displayItem(doc,i);
    if(doc.kind==="schematic" && globalThis.WaffleMarkup?.kind(i))return WaffleMarkup.hit(i,doc,p,tol,opts);
    if(i.dimension && doc.kind==="pcb" && globalThis.WafflePCBDraw)return WafflePCBDraw.dimensionHit(i,p);
    const schObj=doc.kind!=="pcb"&&globalThis.WaffleSchObjects;
    if(schObj&&schObj.KINDS.has(i.kind))return schObj.hit(i,p,tol);
    if (i.points) {
      if(doc.kind==="schematic" && doc.hopOvers && i.kind==="wire"){
        const distance=distanceToWireHop(i,p,doc,opts.wireHops);
        if(distance!==null)return distance-Math.max(1/scale,schematicStrokeWidth(i))/2;
      }
      const areas=doc.kind==="pcb"&&PCB.regionAreas(i,!!(i.fill||i.cutout));
      if(areas){
        const {filled,distance}=distanceToAreas(p,areas,i.fill);
        if(filled)return tol;
        const width=PCB.boardStrokeWidth(i);
        return distance-(width===null?0:Math.max(1/scale,width)/2);
      }
      const arc=A.pathArc(i);
      if(arc){
        if(i.fill){
          const [a,b]=WaffleBoardShape.ends(arc);
          const contour=Math.abs(A.arcSweep(arc))===360?[arc]:[arc,{kind:"line",a:b,b:a}];
          if(WaffleBoardShape.crossings(contour,p))return tol;
        }
        const width=doc.kind==="pcb"?PCB.boardStrokeWidth(i):schematicStrokeWidth(i);
        return distanceToArc(p,arc)-(width===null?0:Math.max(1/scale,width)/2);
      }
      if(i.fill && WaffleBoardShape.polyContains(i.points,p)) return tol;
      let distance=Infinity;
      for(let n=1;n<i.points.length;n++) distance=Math.min(distance,A.nearSegment(p,i.points[n-1],i.points[n]));
      if(i.closed && i.points.length>2)distance=Math.min(distance,A.nearSegment(p,i.points.at(-1),i.points[0]));
      const width=doc.kind==="schematic"&&i.kind==="wire"?Math.max(1/scale,schematicStrokeWidth(i)):i.width||0;
      return distance-width/2;
    }
    let b;
    const projOf=()=>ownerProject(doc,opts?.project), paramVer=opts?.paramVersion??null;
    if(i.kind==="part"){
      const proj=projOf(), rawPart=i;
      let def;({item:i,def}=resolvePart(i,doc,defs,proj,false));
      const g=A.geometries(def,doc.kind,i);
      const q=A.rotate([p[0]-i.x,p[1]-i.y],-(i.angle || 0));if(i.mirror)q[0]=-q[0];
      const filtered=doc.kind==="pcb"?filteredFootprint(i,g,opts,PCB.paintRegions(doc)):g;
      const bodyVisible=filtered && (filtered.shapes.length || filtered.pads?.length || filtered.pins?.length);
      if(doc.kind==="pcb" && T && filtered){
        // An inscription can extend far past every pad and shape anchor.
        // The flipped PCB definition already carries side and mirror properties.
        for(const shape of filtered.shapes)if(shape.kind==="text"){
          const layer=WaffleLayers.shapeLayer(i,shape);
          const src=WaffleLayers.index(layer)>=0 ? rawPart : i;
          const distance=T.hitDistance(footprintText(shape,src,doc,def,proj,paramVer,layer),p,{frame:src,layer});
          if(distance<=tol)return distance;
        }
      }
      // Symbol text is hit where it is painted, as the part's own drawing, even far past the body.
      const glyphs=doc.kind!=="pcb"&&SCH?.textQuad;
      if(glyphs)for(const quad of symbolTextQuads(i,def,partGeom(def,doc.kind,i),scale)){
        const distance=quadDistance(quad,p);
        if(distance<=tol)return distance;
      }
      const box=localBox(filtered);
      const dist=Math.hypot(Math.max(box[0]-q[0],q[0]-box[2],0),Math.max(box[1]-q[1],q[1]-box[3],0));
      if(bodyVisible && (dist<=tol||doc.kind==="pcb"&&filtered.pads?.some(p=>p.padStack||p.poly||p.slotLength>p.drill))){
        let nearest=Infinity;
        const pads=filtered.pads||[];
        for(let n=0;n<pads.length;n++){
          // A pad whose reach about its centre ends farther than the nearest found (or the tolerance) is not placed.
          const pad=pads[n],reach=padReach(pad);
          if(Math.hypot(q[0]-pad.x,q[1]-pad.y)-reach>Math.min(nearest,tol)+1e-9)continue;
          nearest=Math.min(nearest,distanceToPad(q,pad,opts.layer||"Top",layerOf(i,pad)));
        }
        for(const shape of filtered.shapes)if(shape.kind!=="text" || (doc.kind==="pcb"?!T:!glyphs))nearest=Math.min(nearest,distanceToShape(q,shape));
        for(const pin of filtered.pins || [])if(!pin.hidden)nearest=Math.min(nearest,gap(q,[pin.x,pin.y]));
        if(nearest<=tol)return nearest;
      }
      // Inside its body (courtyard, else footprint box) a part is picked below anything over it; the smaller body wins.
      if(doc.kind==="pcb"&&bodyVisible){const c=def?.footprint?.courtyard;if(c?.length>2?WaffleBoardShape.polyContains(c,q):!dist){bodyHit=true;const a=(box[2]-box[0])*(box[3]-box[1]);return tol*a/(a+100);}}
      if(doc.kind==="pcb"){
        const checkPartText=(partObj,wantCopper)=>{
          for(const row of PCB.partText(doc,partObj,def)){
            if(wantCopper!=null && (WaffleLayers.index(row.text.layer)>=0)!==wantCopper)continue;
            if(!PCB.visible(row.text.layer,partObj,opts) || row.kind==="annotation" && row.text.size*scale<=3.3)continue;
            const distance=partTextDistance(row,doc,p,proj,paramVer);
            if(distance<=tol)return row.kind==="reference" && T?distance:tol;
          }
          return Infinity;
        };
        if(rawPart!==i){
          const d1=checkPartText(i,false); if(d1<=tol)return d1;
          return checkPartText(rawPart,true);
        }
        return checkPartText(i,null);
      }
      const pos=referencePositions(i,def,doc.kind,scale);
      // Designator, Comment and visible parameters (sch-fields.js): the glyph boxes a press picks and
      // hover outlines. A field is a weak hit, so anything drawn over it is picked first.
      const F=globalThis.WaffleSchFields;
      if(F?.list&&glyphs){
        for(const f of F.list(i,def,pos,doc,proj))if((f.paint.size||2.032)*scale>=2.4&&quadDistance(F.quad(f),p)<=tol)return tol;
        return Infinity;
      }
      const labels=[[i.ref,i.refAt,pos.ref,pos.refSize,i.showRef],[i.value,i.valueAt,pos.value,pos.valSize,i.showValue]];
      for(const [name,offset,defaultAt,size,show] of labels) {
        const at=offset?A.world(offset,i):defaultAt;
        if(show===false || !name || !at || !size)continue;
        const w=size*.64*name.length,start=!offset && pos.align==="center"?at[0]-w/2:at[0];
        if(p[0]>=start && p[0]<=start+w && p[1]>=at[1]-size && p[1]<=at[1]+size*.15)return tol;
      }
      return Infinity;
    }
    if(i.kind==="label"&&doc.kind==="pcb"&&T)return T.hitDistance(boardText(i,doc,projOf(),paramVer,boardLayer(i)),p);
    if(i.kind==="label" || i.kind==="netlabel")b=textBox(i,doc.kind==="pcb",doc,projOf());
    else if(i.kind==="via" || i.kind==="pad")return distanceToPad(p,i,opts.layer||"Top");
    else return gap(p,[i.x,i.y]);
    const boxDistance=Math.hypot(Math.max(b[0]-p[0],p[0]-b[2],0),Math.max(b[1]-p[1],p[1]-b[3],0));
    return i.kind==="netlabel"&&doc.kind==="schematic"?Math.min(boxDistance,gap(p,[i.x,i.y])):boxDistance;
  }
  // ---- Large boards: cache keys, content snapshots and level of detail ----
  // Library revision: one number per distinct library content (def, footprint and symbol
  // identities), so each edit's fresh defs map and every split pane share caches.
  const objectIds=new WeakMap(),libraryKeys=new Map(),libraryRevs=new WeakMap();let nextObject=0,nextLibrary=0;
  // Edit epoch: the editor keeps one defs map per library content, so a host that changed items in
  // place calls edited() (editor.js refreshDefs) and each view's next sync() compares its items with their snapshots.
  let editEpoch=0,pendingGeometry=0;
  const oid=o=>{if(!o||typeof o!=="object")return 0;let n=objectIds.get(o);if(!n){n=++nextObject;objectIds.set(o,n);}return n;};
  function libraryRevision(defs){
    if(!defs || typeof defs!=="object")return 0;
    let rev=libraryRevs.get(defs);
    if(rev===undefined){
      let sig="";
      if(typeof defs[Symbol.iterator]==="function")for(const [k,d] of defs)sig+=k+":"+oid(d)+"."+oid(d?.footprint)+"."+oid(d?.footprints)+"."+oid(d?.symbol)+";";
      rev=libraryKeys.get(sig);
      if(rev===undefined){if(libraryKeys.size>64)libraryKeys.clear();rev=++nextLibrary;libraryKeys.set(sig,rev);}
      libraryRevs.set(defs,rev);
    }
    return rev;
  }
  const same=(x,v)=>x===v || (x!==x && v!==v);
  const f64=new Float64Array(1),u32=new Uint32Array(f64.buffer),FNV=16777619;
  // Content prints: one number per item. An edit that keeps the item array but changes items in place
  // is found by printing each item again and comparing. A print is a 32-bit hash of the item's own
  // data (each key and value in order, arrays with their lengths, to depth 12; an object deeper than
  // that by identity) times PRINT_SIZE, plus the number of values hashed (a size hint for the GPU
  // memory retry). The hash mixes one 32-bit word per value (a number's two halves folded, a string
  // hashed on its own first) with MurmurHash3's block step, so a change of any bit (a sign, a high bit
  // of a coordinate) reaches every bit of the result.
  // The running hash and count live in a typed array: a 32-bit value kept in a variable would be
  // boxed at every step.
  const PRINT_SIZE=1048576,PS=new Int32Array(2);
  const mixK=x=>{x=Math.imul(x,0xcc9e2d51);x=(x<<15)|(x>>>17);return Math.imul(x,0x1b873593);};
  const stepPrint=(h,x)=>{h^=x;h=(h<<13)|(h>>>19);return (Math.imul(h,5)+0xe6546b64)|0;};
  const K_NAN=mixK(1),K_TRUE=mixK(4),K_FALSE=mixK(5),K_UNDEF=mixK(6),K_NULL=mixK(7),
        K_OTHER=mixK(8),K_ARR=mixK(9),K_OBJ=mixK(10),K_END=mixK(11),K_TWO=mixK(2);
  let keyMixed=Object.create(null),keyMixedSize=0,strMixed=Object.create(null),strMixedSize=0;
  function keyPrint(k){
    if(k.length>64)return mixK(stringPrint(k));
    let h=keyMixed[k];
    if(h===undefined){
      if(keyMixedSize>=4096){keyMixed=Object.create(null);keyMixedSize=0;}
      keyMixed[k]=h=mixK(stringPrint(k));keyMixedSize++;
    }
    return h;
  }
  function valueStringPrint(v){
    if(v.length>48)return mixK(stringPrint(v));
    let h=strMixed[v];
    if(h===undefined){
      if(strMixedSize>=2048){strMixed=Object.create(null);strMixedSize=0;}
      strMixed[v]=h=mixK(stringPrint(v));strMixedSize++;
    }
    return h;
  }
  function printValue(v,depth,h){
    PS[1]++;
    switch(typeof v){
      case "number":if(v!==v)return stepPrint(h,K_NAN);f64[0]=v;return stepPrint(h,mixK(u32[0]^Math.imul(u32[1],0x9e3779b1)));
      case "string":return stepPrint(h,mixK(stringPrint(v)));
      case "boolean":return stepPrint(h,v?K_TRUE:K_FALSE);
      case "undefined":return stepPrint(h,K_UNDEF);
      case "object":if(v===null)return stepPrint(h,K_NULL);if(depth<=12)break;
      // falls through: an object deeper than depth 12 (or a function, symbol or bigint) by identity
      default:return stepPrint(stepPrint(h,K_OTHER),mixK(typeof v==="bigint"?Number(BigInt.asIntN(32,v)):printIdentity(v)));
    }
    if(Array.isArray(v)){
      const len=v.length;
      PS[1]++;h=stepPrint(stepPrint(h,K_ARR),mixK(len));
      if(depth<12){
        for(let j=0;j<len;j++){
          const el=v[j];
          if(typeof el==="number"){
            PS[1]++;
            if(el!==el)h=stepPrint(h,K_NAN);
            else{f64[0]=el;h=stepPrint(h,mixK(u32[0]^Math.imul(u32[1],0x9e3779b1)));}
          }else if(depth<11 && Array.isArray(el) && el.length===2 && typeof el[0]==="number" && typeof el[1]==="number"){
            PS[1]+=4;h=stepPrint(stepPrint(h,K_ARR),K_TWO);
            const x=el[0],y=el[1];
            if(x!==x)h=stepPrint(h,K_NAN);else{f64[0]=x;h=stepPrint(h,mixK(u32[0]^Math.imul(u32[1],0x9e3779b1)));}
            if(y!==y)h=stepPrint(h,K_NAN);else{f64[0]=y;h=stepPrint(h,mixK(u32[0]^Math.imul(u32[1],0x9e3779b1)));}
          }else h=printValue(el,depth+1,h);
        }
      }else for(let j=0;j<len;j++)h=printValue(v[j],depth+1,h);
      return h;
    }
    h=stepPrint(h,K_OBJ);
    for(const k in v){
      PS[1]++;
      const kh=keyMixed[k];
      h=stepPrint(h,kh===undefined?keyPrint(k):kh);
      const val=v[k];
      if(typeof val==="string"){PS[1]++;h=stepPrint(h,valueStringPrint(val));}
      else if(typeof val==="number"){PS[1]++;if(val!==val)h=stepPrint(h,K_NAN);else{f64[0]=val;h=stepPrint(h,mixK(u32[0]^Math.imul(u32[1],0x9e3779b1)));}}
      else h=printValue(val,depth+1,h);
    }
    PS[1]++;
    return stepPrint(h,K_END);
  }
  function printTopField(h,k,val){
    const kh=keyMixed[k];
    PS[1]++;
    h=stepPrint(h,kh===undefined?keyPrint(k):kh);
    switch(typeof val){
      case "number":
        PS[1]++;
        if(val!==val)return stepPrint(h,K_NAN);
        f64[0]=val;
        return stepPrint(h,mixK(u32[0]^Math.imul(u32[1],0x9e3779b1)));
      case "string":
        PS[1]++;
        return stepPrint(h,k==="id"?mixK(stringPrint(val)):valueStringPrint(val));
      case "boolean":
        PS[1]++;
        return stepPrint(h,val?K_TRUE:K_FALSE);
      case "undefined":
        PS[1]++;
        return stepPrint(h,K_UNDEF);
      case "object":
        if(val===null){PS[1]++;return stepPrint(h,K_NULL);}
        if(Array.isArray(val)){
          const len=val.length;
          PS[1]+=2;
          h=stepPrint(stepPrint(h,K_ARR),mixK(len));
          for(let j=0;j<len;j++){
            const el=val[j];
            if(Array.isArray(el) && el.length===2){
              const x=el[0],y=el[1];
              if(typeof x==="number" && typeof y==="number"){
                PS[1]+=4;h=stepPrint(stepPrint(h,K_ARR),K_TWO);
                if(x!==x)h=stepPrint(h,K_NAN);else{f64[0]=x;h=stepPrint(h,mixK(u32[0]^Math.imul(u32[1],0x9e3779b1)));}
                if(y!==y)h=stepPrint(h,K_NAN);else{f64[0]=y;h=stepPrint(h,mixK(u32[0]^Math.imul(u32[1],0x9e3779b1)));}
                continue;
              }
            }else if(typeof el==="number"){
              PS[1]++;
              if(el!==el)h=stepPrint(h,K_NAN);else{f64[0]=el;h=stepPrint(h,mixK(u32[0]^Math.imul(u32[1],0x9e3779b1)));}
              continue;
            }
            h=printValue(el,2,h);
          }
          return h;
        }
        return printValue(val,1,h);
      default:
        PS[1]++;
        return stepPrint(stepPrint(h,K_OTHER),mixK(typeof val==="bigint"?Number(BigInt.asIntN(32,val)):printIdentity(val)));
    }
  }
  // A string's own hash: two characters a step (FNV-1a over 32-bit words), folded once.
  function stringPrint(v){
    let h=v.length^0x7f4a7c15,n=0;
    for(;n+1<v.length;n+=2)h=Math.imul(h^(v.charCodeAt(n)|v.charCodeAt(n+1)<<16),16777619);
    if(n<v.length)h=Math.imul(h^v.charCodeAt(n),16777619);
    return h^h>>>15;
  }
  const printIds=new WeakMap();let nextPrintId=0;
  function printIdentity(v){
    if(typeof v==="symbol")return 12;
    let n=printIds.get(v);if(n===undefined){n=++nextPrintId;printIds.set(v,n);}
    return n;
  }
  // Separate lexical for..in loops per common item kind keep V8's enum caches polymorphic
  // even after nested objects with integer keys (such as part.pinNets) are hashed in printValue.
  function snapshot(i){
    let h=0x811c9dc5|0;PS[1]=0;
    if(typeof i==="object" && i!==null && !Array.isArray(i)){
      PS[1]=1;h=stepPrint(h,K_OBJ);
      const kind=i.kind;
      if(kind==="track"){for(const k in i)h=printTopField(h,k,i[k]);}
      else if(kind==="via"){for(const k in i)h=printTopField(h,k,i[k]);}
      else if(kind==="pad"){for(const k in i)h=printTopField(h,k,i[k]);}
      else if(kind==="part"){for(const k in i)h=printTopField(h,k,i[k]);}
      else{for(const k in i)h=printTopField(h,k,i[k]);}
      PS[1]++;h=stepPrint(h,K_END);
    }else h=printValue(i,0,h);
    const n=PS[1];h^=n;h=Math.imul(h^h>>>16,0x85ebca6b);h=Math.imul(h^h>>>13,0xc2b2ae35);h^=h>>>16;
    return (h>>>0)*PRINT_SIZE+Math.min(n,PRINT_SIZE-1);
  }
  const printSize=p=>p===undefined?0:p%PRINT_SIZE;
  function unchanged(i,s){return s!==undefined && snapshot(i)===s;}
  // Document-level data (outline, rules, drawing tables) as one 32-bit hash.
  function hashInto(h,v,depth){
    // (The turn brings the sign down: two signs that change in one edit, as in an outline mirrored, must not cancel out.)
    if(typeof v==="number"){f64[0]=v;h=Math.imul(Math.imul(h^u32[0],FNV)^u32[1],FNV);return h^h>>>15;}
    if(typeof v==="string"){h=Math.imul(h^v.length,FNV);for(let n=0;n<v.length;n++)h=Math.imul(h^v.charCodeAt(n),FNV);return h;}
    if(typeof v!=="object" || v===null || depth>12)return Math.imul(h^(v===true?1:v===false?2:v===null?3:4),FNV);
    if(Array.isArray(v)){h=Math.imul(h^v.length^0x54,FNV);for(let n=0;n<v.length;n++)h=hashInto(h,v[n],depth+1);return h;}
    let c=0;for(const k in v){c++;h=hashInto(hashInto(h,k,depth+1),v[k],depth+1);}
    return Math.imul(h^c,FNV);
  }
  // Poured copper and its signatures are left out: no item cache reads them, and hashing every
  // pour's encoded contours on each edit was slow. pourPrint() tracks them by identity instead.
  // Stored meander records are left out too: the tracks a meander reshapes arrive as item
  // changes, and no item cache, pour state or connectivity reads the records. A length-tuning
  // store with nothing else in it hashes as no store, so the first meander rebuilds nothing.
  function docPrint(doc){
    let h=0x811c9dc5;
    for(const k in doc){
      if(k==="items" || k==="sourcePourSignature")continue;
      const v=doc[k];
      if(k==="lengthTuning" && v && typeof v==="object" && !Array.isArray(v)){
        let c=0;
        for(const n in v){
          const x=v[n];
          if(n==="meanders" || n==="version" || n==="groups"&&Array.isArray(x)&&!x.length || n==="targets"&&x&&typeof x==="object"&&!Array.isArray(x)&&!Object.keys(x).length)continue;
          c++;h=hashInto(hashInto(h,n,2),x,2);
        }
        if(c)h=Math.imul(hashInto(h,k,0)^c,FNV);
        continue;
      }
      h=hashInto(h,k,0);
      if(k==="pcbDrawing" && v && typeof v==="object" && !Array.isArray(v)){
        let c=0;for(const n in v)if(!WaffleCopper.isDerived(n)){c++;h=hashInto(hashInto(h,n,2),v[n],2);}
        h=Math.imul(h^c,FNV);
      }else h=hashInto(h,v,1);
    }
    return h;
  }
  function pourPrint(doc){
    const d=doc.pcbDrawing,pours=d?.pours,out=[d,doc.sourcePourSignature,d?.pourSignatures,d?.pourSignatureVersion,WaffleCopper.unverified(d),d?.importedPourSignature,d?.sourceHatchSignature,pours,Array.isArray(pours)?pours.length:-1];
    const k=globalThis.WafflePCBPours?.dataKey,data=r=>k?k(r):r?.data;
    if(Array.isArray(pours))for(const r of pours)out.push(r,data(r),r?.count,r?.polygon,r?.net,r?.layer,r?.links,...(r?.bounds||[]));
    return out;
  }
  const samePrint=(a,b)=>a.length===b.length && a.every((v,n)=>same(v,b[n]));
  // The journal's count of changes to a board's pours and its other fields, while it holds the board's project
  // and nothing is unrecorded (a repour is recorded as any change is), else null. The same count with the same
  // pour list says the pours are as they were, without reading every poured region (pourPrint).
  function pourVersion(doc,project){
    const p=ownerProject(doc,project),v=p&&globalThis.WaffleJournal?.documentVersions?.(doc,p,true);
    return v?v.floor+"/"+v.pours+"/"+v.outer:null;
  }
  const LOD_MIN=1500, LOD_CATS_ITEMS=["t","li","hi"], LOD_CATS_PARTS=["pf","ps","pl","ph"];
  const OPEN_OVERVIEW_MIN=20000, OPEN_OVERVIEW_ITEMS=900;
  const hasPath2D=typeof Path2D==="function";
  const needsBoardBatches=doc=>doc?.kind==="pcb" && doc.items?.length>=LOD_MIN;
  // Shrink before growing the other axis so neither assignment allocates an oversized intermediate.
  function resizeBacking(canvas,w,h){
    if(canvas.height>h)canvas.height=h;
    if(canvas.width!==w)canvas.width=w;
    if(canvas.height!==h)canvas.height=h;
  }
  const renderers=[];
  function registerRenderer(r){if(r&&!renderers.includes(r))renderers.push(r);}
  function unregisterRenderer(r){const i=renderers.indexOf(r);if(i>=0)renderers.splice(i,1);}
  const rendererFor=kind=>renderers.find(r=>!r.kinds||r.kinds.includes(kind))||null;
  let batches;
  function boardBatches(){
    return batches ||= globalThis.WaffleCanvasBoardBatches?.create({A,PCB,T,chosen,netInk,boardLayer,union,appendArc});
  }
  // Both renderers round grid lines here, before a conversion to GPU floats.
  function eachGridLine(origin,limit,spacing,dpr,pass,draw){
    const major=pass&1,odd=pass<2;
    for(let k=Math.ceil(-origin/spacing);;k++){
      const position=origin+k*spacing;if(position>limit)break;
      if(((k%5)===0)==major&&((k&1)!==0)===odd)draw(Math.round(position*dpr));
    }
  }
  function create(canvas) {
    let ctx=canvas.getContext("2d");
    let scale=8, referenceScale=8, cx=0, cy=0, width=0,height=0,dpr=1;
    // This view's internals for canvas-fast.js (lazy).
    const I={netLabels:()=>netLabels,canvas,paint,sync,worldToScreen,drawItem,frame:()=>last,openingOverview:()=>!!openingOverview,armIdle:()=>armIdle(),repaint:cameraChanged=>repaint?.(cameraChanged && !!gesture),surfacesLost(){finishGesture();shown=null;},size:null,drawBoard,paintTop,query,canBatch,paintLayers,itemBox:(doc,defs,i,project)=>objectBox(i,doc,defs,viewProject(doc,project)),paintOrder,firstMet:()=>firstMet,ownerProject,variantSig,isLiveRender,pourState,pourFrame,airwireConnectivity,cam:()=>[cx,cy,scale,flipped,width,height,dpr],
      // Runs f with the camera at (x, y, s), then restores it (canvas-gpu.js prepares a wider gesture layer).
      withCamera(x,y,s,f){const a=cx,b=cy,k=scale;cx=x;cy=y;scale=s;try{return f();}finally{cx=a;cy=b;scale=k;}},
      // Exposed pan strips in the caller's units, [x0, y0, x1, y1]. The full-width strip owns the corner.
      exposedPanStrips(width,height,ax,ay,opts){
        const top=ay>0?ay:0,bottom=ay<0?height+ay:height,strips=[];
        if(ay>0)strips.push([0,0,width,ay]);else if(ay<0)strips.push([0,height+ay,width,height]);
        if(ax>0)strips.push([0,top,ax,bottom]);else if(ax<0)strips.push([width+ax,top,width,bottom]);
        for (const overlay of opts?.overlay || []) {
          if (typeof overlay?.panDamage !== "function") continue;
          const frame = {canvas, scale, dpr, worldToScreen, worldViewport, selectable, options: opts, copper, width, height};
          for (const rect of overlay.panDamage(frame, ax, ay)) appendPanDamage(strips, rect, width, height);
        }
        return strips;
      },
      layerRank:(l,opts)=>layerRank(l,opts,flipped),
      boardTransform(){const o=worldToScreen([0,0]),k=scale*dpr,f=flipped?-k:k,c=rotation?.cos??1,s=rotation?.sin??0;ctx.setTransform(f*c,f*s,-k*s,k*c,o[0]*dpr,o[1]*dpr);ctx.lineJoin="round";ctx.lineCap="round";},
      get ctx(){return ctx},set ctx(v){ctx=v},get cache(){return cache},set cache(v){setCache(v)},
      get connectivity(){return connectivity},set connectivity(v){connectivity=v},saveConnectivity:(...a)=>saveConnectivity(...a),get pourCache(){return pourCache},set pourCache(v){pourCache=v},
      get lodUsed(){return lodUsed},set lodUsed(v){lodUsed=v},get orderUsed(){return orderUsed},set orderUsed(v){orderUsed=v},
      set lodForce(v){lodForce=v},set orderForce(v){boardOrder.force=v&&new Map(v.map((l,i)=>[l,i]))},get exactNext(){return exactNext},drawAirwires,artworkViewport,
      // The batches' paths are dropped while the GPU draws the board (renderFrame); tests drop them here.
      releaseBatches(){if(cache?.lod)batches.release(cache.lod);},
      schHost(){return schHostObj||={sch:SCH,drawingOrder,visible,chosen,resolvePart,partGeom,referencePositions,schematicStrokeWidth,wireBand:WIRE_BAND,artworkViewport,drawingBounds,hopPath,ownerProject,variantSig,drawItem,drawSheetItem,maskedIds,labelAnchor,mirrorText};}};
    let cache=null, connectivity=null, pourCache=null, revs=0, repaint=null, deferred=null, preparing=null, openingOverview=null, schHostObj=null;
    // A renderer may park the previous scene. The label supplement belongs
    // to the active scene and should shed its extra references before parking.
    function setCache(next=null){
      if(cache && cache!==next)globalThis.WafflePCBNetLabels?.releaseDense?.(cache);
      cache=next;
    }
    const openedBoards=new WeakSet();
    let writePending=false, waitForSave=false, heldPourDoc=null;
    // View → Flip board: the camera mirrors X (viewed from the bottom); the model is untouched.
    let flipped=false,rotation=null;
    function viewProject(doc,explicit){
      if(explicit!==undefined)return explicit??null;
      if(last){
        const lastExplicit=last[2]?.project;
        if(last[0]===doc){
          if(lastExplicit!==undefined)return lastExplicit??null;
        }else if(doc?.kind==="panel" && panelProjection(last[0])?.root===doc){
          return ownerProject(last[0],lastExplicit);
        }
      }
      return ownerProject(doc);
    }
    // The spatial index and every content cache are keyed on the document, its item array and the
    // library revision. An edit that keeps those (a fresh defs map from the same library) is found
    // by comparing each item with its snapshot, and only the changed items are re-indexed.
    function rememberProjectText(map,doc,item,defs,project,paramVersion){
      const hasDyn = T?.hasDynamicText || T?.hasProjectText;
      if(doc.kind!=="pcb" || !hasDyn)return;
      let uses;
      function add(shape,layer){
        if(!hasDyn(shape))return;
        const copper=WaffleLayers.index(layer)>=0;
        (uses||=new Map()).set((copper?"1:":"0:")+shape.text,{expression:shape.text,layer,copper,prior:boardText(shape,doc,project,paramVersion,layer).text});
      }
      if(item.kind==="label")add(item,boardLayer(item));
      if(item.kind==="part"){
        const def=getDef(defs,item,doc);
        const cuBase=globalThis.WaffleCopper?.baseOf?.(doc,project);
        const cuPart=cuBase && cuBase.doc!==doc ? WaffleCopper.basePart(cuBase.doc,item.id,cuBase.project) : null;
        for(const shape of variableFootprintText.get(def?.footprint)||[]){
          const layer=WaffleLayers.shapeLayer(item,shape);
          const srcPart=cuPart && WaffleLayers.index(layer)>=0 ? cuPart : item;
          const srcDef=srcPart.def===item.def?def:(defs.get(srcPart.def)||cuBase?.project?.library?.find?.(d=>d?.id===srcPart.def)||def);
          add(A.special(shape,srcPart,srcDef),layer);
        }
        if(hasDyn({text:item.value}) || hasDyn({text:item.ref}) || cuPart && (hasDyn({text:cuPart.value}) || hasDyn({text:cuPart.ref})))
          for(const row of PCB.partText(doc,item,def))if(row.kind==="annotation")add(row.text,row.text.layer);
      }
      if(uses)map.set(item,uses);else if(map.size)map.delete(item);
    }
    function rebuild(doc,defs,lib,capturePrints=false,project=undefined){
      const proj=viewProject(doc,project);
      const from=cache?.doc===doc?cache.rev:null;
      const store=globalThis.WaffleJournal;
      const paramVersion=doc.kind==="pcb" && proj ? store?.documentVersions?.(doc,proj)?.parameters??null : null;
      const boxes=new Map(),prints=new Map(),byId=new Map(),parameterLabels=new Map(),viaMarks=new Set(),all=[];
      let bx0=Infinity,by0=Infinity,bx1=-Infinity,by1=-Infinity;
      // Bounds and artwork come from the entire board on the first frame. The change
      // snapshots and pick grid can follow in idle slices without delaying that frame.
      const preparation=doc.kind==="pcb" && doc.items.length>=1000 && repaint && canvas.isConnected &&
        globalThis.WaffleKernelHost?.get?.("idle") && globalThis.WaffleSpatial ? {next:0,index:null} : null;
      const needPrints=!preparation || capturePrints;
      const checkDyn=doc.kind==="pcb" && !!(T?.hasDynamicText || T?.hasProjectText);
      const items=doc.items;
      for(let n=0;n<items.length;n++){
        const i=items[n];
        if(needPrints)prints.set(i,snapshot(i));
        byId.set(i.id,i);
        if(mayHaveViaMark(i))viaMarks.add(i);
        const b=objectBox(i,doc,defs,proj,paramVersion);
        if(checkDyn && (i.kind==="label" || i.kind==="part"))rememberProjectText(parameterLabels,doc,i,defs,proj,paramVersion);
        if(b && Number.isFinite(b[0]) && Number.isFinite(b[1]) && Number.isFinite(b[2]) && Number.isFinite(b[3])){
          boxes.set(i,b);all.push(i);
          if(b[0]<bx0)bx0=b[0];if(b[1]<by0)by0=b[1];if(b[2]>bx1)bx1=b[2];if(b[3]>by1)by1=b[3];
        }
      }
      const bounds=bx0===Infinity?null:[bx0,by0,bx1,by1];
      const panel=doc.panelView && panelProjection(doc);
      setCache({doc,defs,project:proj,paramVersion,items:doc.items,length:doc.items.length,lib,index:null,boxes,prints,byId,all,bounds,parameterLabels,viaMarks,docSig:docPrint(doc),pourSig:pourPrint(doc),pourVersion:pourVersion(doc,proj),rev:++revs,lod:null,epoch:editEpoch,preparation,
        panel:panel?.records?panel:null,panelRevision:panel?.revision,
        seq:store?.recordedChanges?.(doc,null).seq,outer:store?.outer?.(),libraryVersion:store?.libraryVersion?.(),pendingGeometry,delta:null});
      if(from!=null)globalThis.WaffleCanvasFast?.damage?.(I,doc,{from,to:cache.rev,known:false});
    }
    // A whole-design view needs bounds only. A partial view or a hit builds the grid on demand.
    function spatial(c){
      if(!c.index && globalThis.WaffleSpatial){
        if(c.ranks){c.index=WaffleSpatial.create([],i=>c.boxes.get(i),c.doc.kind==="pcb"?4:10);for(const i of c.all)c.index.insert(i,c.ranks.get(i));}
        else c.index=WaffleSpatial.create(c.doc.items,i=>c.boxes.get(i),c.doc.kind==="pcb"?4:10);
      }
      return c.index;
    }
    // Ranks: a number per drawn object that grows along c.all, the order the spatial index sorts by.
    // Kept only once an object comes inside the list (until then an object's rank is its place in the
    // list when the index was made, or the next free one at the end): read from c.all once, then an
    // object put between two others takes a rank between theirs.
    function ranksOf(c){
      if(c.ranks)return c.ranks;
      const R=c.ranks=new Map();
      for(let k=0;k<c.all.length;k++)R.set(c.all[k],k);
      c.rank=c.all.length;
      c.index?.reorder(c.all);
      if(c.preparation)c.preparation={next:0,index:null};
      return R;
    }
    // Where an object of this rank stands in c.all (or would): the first place with a greater rank.
    function rankPlace(c,r){
      const all=c.all,R=c.ranks;let lo=0,hi=all.length;
      while(lo<hi){const m=lo+hi>>1;if(R.get(all[m])<r)lo=m+1;else hi=m;}
      return lo;
    }
    function flushRanks(c,leaving,inserted){
      const all=c.all,R=c.ranks;
      if(leaving.size){
        let w=0;
        for(let i=0;i<all.length;i++)if(!leaving.has(all[i]))all[w++]=all[i];
        all.length=w;leaving.clear();
      }
      if(!inserted.length)return;
      if(inserted.length>1)inserted.sort((a,b)=>R.get(a)-R.get(b));
      let i=all.length-1,j=inserted.length-1,w=i+inserted.length;
      all.length=w+1;
      while(j>=0)all[w--]=i>=0 && R.get(all[i])>R.get(inserted[j])?all[i--]:inserted[j--];
      inserted.length=0;
    }
    // Assigns an object at place `at` of the document's list a rank between the drawn objects around
    // it, queuing it for one linear merge into c.all. false: too many objects without a rank around it.
    function placeAt(c,item,at,leaving,inserted){
      const items=c.doc.items,R=c.ranks;
      let lo,hi,k=at-1,n=0;
      while(k>=0 && (lo=R.get(items[k]))===undefined){k--;if(++n>WALK_MAX)return false;}
      k=at+1;
      while(k<items.length && (hi=R.get(items[k]))===undefined){k++;if(++n>WALK_MAX)return false;}
      let r;
      if(lo===undefined && hi===undefined)r=c.rank;
      else if(lo===undefined)r=hi-1;
      else if(hi===undefined)r=Math.max(lo+1,c.rank);
      else{
        r=lo+(hi-lo)/2;
        // No number left between the two: flush pending list edits and read ranks again from c.all (rare).
        if(!(r>lo && r<hi)){flushRanks(c,leaving,inserted);c.ranks=null;ranksOf(c);return placeAt(c,item,at,leaving,inserted);}
      }
      if(r>=c.rank)c.rank=Math.floor(r)+1;
      R.set(item,r);inserted.push(item);
      c.index?.insert(item,r);
      return true;
    }
    function cancelPreparation(){
      if(!preparing)return;
      globalThis.WaffleKernelHost?.get?.("idle")?.cancel(preparing.id);preparing=null;
    }
    function prepareGeometry(){
      const c=cache,pending=c?.preparation,idle=globalThis.WaffleKernelHost?.get?.("idle");
      if(preparing?.cache!==c || preparing?.pending!==pending)cancelPreparation();
      if(preparing || !pending || !idle || last?.[0]!==c.doc || globalThis.WaffleKernelHost?.get?.("power")?.visible?.()===false)return;
      const job=preparing={cache:c,pending,id:null};
      job.id=idle.idle(deadline=>{
        if(preparing!==job)return;
        preparing=null;
        if(cache!==c || c.preparation!==pending || last?.[0]!==c.doc || c.epoch!==editEpoch ||
          !repaint || !canvas.isConnected || globalThis.WaffleKernelHost?.get?.("power")?.visible?.()===false)return;
        const start=clock();
        pending.index??=WaffleSpatial.create([],i=>c.boxes.get(i),4);
        while(pending.next<c.items.length){
          const at=pending.next++,i=c.items[at];
          if(!c.prints.has(i))c.prints.set(i,snapshot(i));
          pending.index.insert(i,c.ranks?c.ranks.get(i):at);
          // A callback that timed out (no idle period came) has its 4 ms, as an idle one at most.
          if(pending.next%32===0 && (clock()-start>=4 || !deadline.didTimeout && (deadline.timeRemaining?.()??0)<1))break;
        }
        if(pending.next===c.items.length){c.index=pending.index;c.preparation=null;}
        else prepareGeometry();
      });
    }
    // Built only after an infinite sheet changes. Each moved item replaces one leaf.
    // Recomputing its ancestors lets an extremum shrink without walking the document.
    function extentTree(boxes){
      let base=1;while(base<boxes.size)base*=2;
      const tree=new Array(base*2), leaves=new Map();let pos=base;
      const combine=n=>{const a=tree[n*2],b=tree[n*2+1];tree[n]=a&&b?union(a,b):a||b;};
      for(const [item,box] of boxes){leaves.set(item,pos);tree[pos++]=box;}
      for(let n=base-1;n>0;n--)combine(n);
      return {bounds:()=>tree[1]||null,update(item,box){
        let n=leaves.get(item);if(n==null)return;
        tree[n]=box;while((n=Math.floor(n/2))>0)combine(n);
      }};
    }
    // complete: the changed list is exact without the undo journal's ids (a full scan compared every item
    // with its print, or the editor named the items it changed in place); structural changes need known ids.
    // tidy: the journal named every object that came or went, and no object it named moved in the list
    // without changing (sync). Objects that came are then either at the end of the list, where every
    // other object keeps its place and nothing else is read (tail), or the list is compared as before.
    // placed: WaffleJournal.placedItems since the cache's position, or null: every object that came
    // into the list or moved within it, with its place. Such objects go into the list of drawn objects
    // between their neighbours (placeAt), and nothing else of the list is read.
    function apply(changed,poursChanged=false,known=false,removed=[],complete=known,exact=false,tidy=false,placed=null){
      const c=cache,priorBounds=c.bounds;let box=null,shrinking=false,sizeDelta=0;
      const added=changed.filter(i=>c.byId.get(i.id)!==i),moved=placed?changed.filter(i=>placed.has(i)&&c.byId.get(i.id)===i):[];
      const fresh=added.length?new Set(added):null;
      // (Without places, an object the journal names that did not change may have moved in the list: it is compared.)
      const structural=!!(added.length || removed.length || moved.length || known && !tidy && !placed);
      const flipped=[];
      if(!exact && c.preparation && (changed.length || removed.length))c.incrementalGeometry=true;
      let appendOnly=true,tail=false,inPlace=false;
      if(structural){
        if(!known){setCache();return;}
        const items=c.doc.items;
        if(tidy && !moved.length && removed.length<=TAIL_MAX && c.length-removed.length+added.length===items.length){
          tail=true;
          for(let k=items.length-added.length;k<items.length;k++)if(!fresh?.has(items[k])){tail=false;break;}
        }
        // Every object that came is one the journal placed: they are put where they stand.
        if(!tail && placed && removed.length<=TAIL_MAX && c.length-removed.length+added.length===items.length && added.every(i=>placed.has(i))){
          inPlace=true;const R=ranksOf(c);
          for(const i of placed.keys())if(R.has(i)){c.index?.remove(i);c.preparation?.index?.remove(i);}
        }
        if(!tail && !inPlace){
          const gone=new Set(removed.map(r=>r.item)),before=c.all.filter(i=>!gone.has(i));
          let pos=0,sawNew=false;
          for(const i of items){
            if(fresh?.has(i)){sawNew=true;continue;}
            if(!c.boxes.has(i))continue;
            if(before[pos++]!==i){setCache();return;}
            if(sawNew)appendOnly=false;
          }
          if(pos!==before.length){setCache();return;}
        }
        for(const {id,item} of removed){
          const old=c.boxes.get(item);if(old)box=box?union(box,old):old.slice();
          c.index?.remove(item);if(c.lod)batches.remove(c.lod,item);
          sizeDelta-=printSize(c.prints.get(item));
          c.boxes.delete(item);c.prints.delete(item);c.byId.delete(id);c.parameterLabels.delete(item);c.viaMarks.delete(item);
        }
      }
      if(c.airwireWitness===null)c.airwireWitness=namedCopper(changed,c.defs,c.doc);
      else if(c.airwireWitness && (changed.includes(c.airwireWitness) || removed.some(r=>r.item===c.airwireWitness)))
        c.airwireWitness=undefined;
      for(const i of changed){
        const old=c.boxes.get(i);
        const print=snapshot(i),before=c.prints.get(i);
        if(before!==undefined || c.byId.get(i.id)!==i)sizeDelta+=printSize(print)-printSize(before);
        c.byId.set(i.id,i);c.prints.set(i,print);
        if(mayHaveViaMark(i))c.viaMarks.add(i);else c.viaMarks.delete(i);
        const b=objectBox(i,c.doc,c.defs,c.project,c.paramVersion);
        rememberProjectText(c.parameterLabels,c.doc,i,c.defs,c.project,c.paramVersion);
        const valid=b&&b.every(Number.isFinite);
        if(!!old!==!!valid){if(!structural){setCache();return;}if(!fresh?.has(i))flipped.push(i);}
        if(exact && old?.some((v,n)=>v===priorBounds[n] && v!==b[n]))shrinking=true;
        if(old)box=box?union(box,old):old.slice();
        if(valid){c.boxes.set(i,b);c.bounds=c.bounds?union(c.bounds,b):b.slice();box=box?union(box,b):b.slice();}
        else c.boxes.delete(i);
        c.index?.update(i);
        c.preparation?.index?.update(i);
        if(c.lod){
          if(exact){
            if(!batches.replace(c.lod,i,c.defs,c.boxes.get(i),c.doc))c.lod=null;
          }else{
            batches.remove(c.lod,i);batches.add(c.lod,i,c.defs,c.boxes.get(i),c.doc);
          }
        }
      }
      if(exact){
        if(shrinking){
          c.bounds=null;
          for(const b of c.boxes.values())c.bounds=c.bounds?union(c.bounds,b):b.slice();
        }
        if(c.bounds && !samePrint(priorBounds,c.bounds))c.lod=null;
      }
      if(structural){
        // An object that stayed where it was and gained or lost its drawing: the list is made again.
        if(tail && flipped.length)tail=false;
        if(tail){
          // The list of drawn objects loses what went and gains what came, at its end. In the index an
          // object's rank only orders it among the others: what went leaves a gap, what came ranks last.
          if(removed.length===1){
            const item=removed[0].item,r=c.ranks?.get(item),k=c.ranks?(r!==undefined?rankPlace(c,r):-1):c.all.indexOf(item);
            if(k>=0 && c.all[k]===item)c.all.splice(k,1);
            c.ranks?.delete(item);
          }else if(removed.length>1){
            const gone=new Set(removed.map(r=>r.item)),all=c.all;
            if(c.ranks)for(const item of gone)c.ranks.delete(item);
            let w=0;
            for(let i=0;i<all.length;i++)if(!gone.has(all[i]))all[w++]=all[i];
            all.length=w;
          }
          let rank=Math.max(c.rank||0,c.length);
          for(let k=c.doc.items.length-added.length;k<c.doc.items.length;k++){
            const i=c.doc.items[k];
            if(c.boxes.has(i)){c.all.push(i);c.index?.insert(i,rank);c.ranks?.set(i,rank);}
            rank++;
          }
          c.rank=rank;
        }else if(inPlace){
          // What went and what moved leave the list; what came and what moved take their places in
          // the order of the document's list, each between the drawn objects around it, merged in one pass.
          const leaving=new Set(),inserted=[],R=c.ranks;
          const leave=item=>{if(R.delete(item))leaving.add(item);};
          for(const {item} of removed)leave(item);
          for(const i of placed.keys())leave(i);
          // An object that stayed where it was and gained or lost its drawing.
          for(const i of flipped)if(!placed.has(i)){
            if(c.boxes.has(i)){setCache();return;}
            leave(i);c.index?.remove(i);
          }
          const end=c.doc.items.length-placed.size;
          for(const [i,at] of placed){
            if(at<end)appendOnly=false;
            if(c.boxes.has(i) && !placeAt(c,i,at,leaving,inserted)){setCache();return;}
          }
          flushRanks(c,leaving,inserted);
        }else{c.all=c.doc.items.filter(i=>c.boxes.has(i));c.index?.reorder(c.doc.items);c.ranks=null;}
        c.length=c.doc.items.length;
        if(c.preparation)c.preparation={next:0,index:null};}
      if(SCH?.isInfinite(c.doc) && (changed.length || removed.length)){
        if(structural || !c.extents)c.extents=extentTree(c.boxes);
        else for(const item of changed)c.extents.update(item,c.boxes.get(item));
        c.bounds=c.extents.bounds();
        // When the right or bottom edge moves, the title block moves too.
        if(c.doc.sheet.titleBlock && c.doc.sheet.titleBlock!=="none" &&
          (priorBounds?.[2]!==c.bounds?.[2] || priorBounds?.[3]!==c.bounds?.[3]))known=false;
      }
      // itemsKnown: changed and removed are every item that changed (box covers them), even when the
      // pours changed too; known also says the pours did not change. structural: objects came, went or
      // moved in the list.
      // What a compile mask covers changes its look with the mask, its captions outside the mask included.
      if(box&&(changed.some(i=>i.kind==="compilemask")||removed.some(r=>r.item.kind==="compilemask"))){
        const at=box;for(const b of c.boxes.values())if(WaffleSpatial.overlaps(b,at))box=union(box,b);
      }
      c.delta={from:c.rev,to:++revs,changed,removed,appendOnly,box,poursChanged,known:known&&!poursChanged,itemsKnown:known||complete&&!structural,sizeDelta,structural};c.rev=c.delta.to;
      globalThis.WaffleCanvasFast?.damage?.(I,c.doc,c.delta);
      for(const r of renderers)r.damage?.(I,c,c.delta);
    }
    function sync(doc,defs,project){
      const proj=viewProject(doc,project);
      if(cache && cache.doc!==doc)globalThis.WaffleCanvasFast?.park(I,doc);
      const version=syncPaintGeometry();
      const lib=libraryRevision(defs);
      const store=globalThis.WaffleJournal;
      const prior=cache?.doc===doc && cache.project===proj && cache.parameterVersions;
      const committed=doc.kind==="pcb" && cache?.doc===doc && cache.project===proj && cache.parameterLabels.size && proj?store?.documentVersions?.(doc,proj):null;
      const panel=cache?.doc===doc && cache.project===proj && cache.panel;
      const ink=panel && panel.revision!==cache.panelRevision && WafflePanel.projectedChanges(panel,cache.panelRevision);
      if(ink?.kind==="incremental" && cache.items===doc.items && cache.pendingGeometry===pendingGeometry){
        cache.panelRevision=panel.revision;cache.defs=defs;cache.lib=lib;cache.libraryVersion=version;cache.epoch=editEpoch;
        const items=ink.owners.map(owner=>cache.byId.get(WafflePanel.projectedItem(panel,owner))).filter(Boolean);
        if(items.length)apply(items,false,true,[],true,true);
        if(!cache)rebuild(doc,defs,lib,false,proj);
      }else if(!cache || cache.doc!==doc || cache.project!==proj || cache.items!==doc.items || cache.lib!==lib || cache.libraryVersion!==version ||
        cache.pendingGeometry!==pendingGeometry || ink)rebuild(doc,defs,lib,false,proj);
      else if(cache.length!==doc.items.length || cache.defs!==defs || cache.epoch!==editEpoch){
        const since=cache.seq,changes=store?.recordedChanges?.(doc,since),outer=store?.outer?.();
        const projectOnly=committed && prior && proj===cache.parameterProject && committed.parameters!==prior.parameters &&
          committed.items===prior.items && committed.outer===prior.outer && committed.pours===prior.pours &&
          changes?.ids?.size===0 && cache.length===doc.items.length;
        const docChanged=!projectOnly && (outer!==cache.outer || !changes?.ids?.size) && docPrint(doc)!==cache.docSig;
        const known=!docChanged && changes?.ids?.size>0 && (cache.defs===defs || version!=null);
        if(changes?.seq!=null)cache.seq=changes.seq;
        cache.outer=outer;
        cache.defs=defs;cache.epoch=editEpoch;
        // An unjournaled edit needs a complete baseline. Capture it once without building the grid.
        const exactFallback=!!cache.preparation && !known && !projectOnly;
        const noBaseline=exactFallback && (cache.prints.size!==cache.length || cache.incrementalGeometry);
        if(docChanged || !known && (cache.length!==doc.items.length || noBaseline))
          rebuild(doc,defs,lib,exactFallback,proj);
        else if(!projectOnly){
          // New copper or signatures: a new revision for the caches that read them (pour state,
          // connectivity, the board layer), without re-indexing the items.
          const pv=pourVersion(doc,proj),poursKnown=pv!=null&&pv===cache.pourVersion&&cache.pourSig[0]===doc.pcbDrawing&&cache.pourSig[7]===doc.pcbDrawing?.pours;
          let poursChanged=false;
          if(!poursKnown){const ps=pourPrint(doc);poursChanged=!samePrint(ps,cache.pourSig);if(poursChanged)cache.pourSig=ps;}
          cache.pourVersion=pv;
          const changed=[],removed=[];
          if(known)for(const id of changes.ids){const prior=cache.byId.get(id);if(prior && prior!==changes.items.get(id))removed.push({id,item:prior});}
          const all=cache.all, allHaveBounds=all.length===doc.items.length;
          // tidy: every object the journal names changed, came or went. One it names that reads as it
          // did may have moved in the list (apply then compares the list).
          // placed: where the objects that came into the list or moved within it stand now (an object
          // that only moved is among the changed ones then: it changed its place).
          let at=0,reordered=false,tidy=known;
          const placed=known && store.placedItems?.(doc,since) || null;
          for(const i of known?changes.items.values():doc.items){
            if(!known && (allHaveBounds || cache.boxes.has(i)) && all[at++]!==i){reordered=true;break;}
            if(!unchanged(i,cache.prints.get(i)) || placed?.has(i))changed.push(i);else tidy=false;
          }
          if(reordered)rebuild(doc,defs,lib,exactFallback,proj);
          else{
            if(changed.length || removed.length || poursChanged || known && !tidy && !placed)apply(changed,poursChanged,known,removed,known || cache.length===doc.items.length,exactFallback,tidy,placed);
            if(!cache)rebuild(doc,defs,lib,exactFallback,proj);
          }
        }
      }
      if(cache.parameterLabels.size){
        const versions=committed || (proj?store?.documentVersions?.(doc,proj):null);
        const nfReady=globalThis.WaffleNoteFields?.resolveInlineText ? 1 : 0;
        const versionKey=versions ? `${versions.items}:${versions.others}:${versions.library}:${versions.parameters}:${versions.project}:${nfReady}` : null;
        if(versionKey==null || versionKey!==cache.parameterVersionKey || proj!==cache.parameterProject){
          cache.parameterProject=proj;
          cache.parameterVersionKey=versionKey;
          cache.paramVersion=versions?.parameters??null;
          const changed=[],values=new Map();
          for(const [item,uses] of cache.parameterLabels)for(const [key,{expression,layer,copper,prior}] of uses){
            if(!values.has(key)){
              const owner=copper ? globalThis.WaffleCopper?.textOwner?.(doc,proj,layer) : null;
              values.set(key,T.shownText(expression,owner?owner.project:proj,owner?owner.doc:doc));
            }
            if(values.get(key)!==prior){changed.push(item);break;}
          }
          if(changed.length){
            const before=cache.rev;
            apply(changed,false,true);
            if(connectivity?.doc===doc && connectivity.rev===before)connectivity.rev=cache.rev;
            // A pour clears the ink of text on copper: its verdict stands only over other text.
            if(pourCache?.doc===doc && pourCache.rev===before && !changed.some(i=>T.inkKey(i,doc,proj,defs,layer=>WaffleLayers.index(layer)>=0)))pourCache.rev=cache.rev;
          }
        }
        cache.parameterVersions=versions;
      }
      return cache;
    }
    function pourDisplayOpts(owner,live,opts,detached=false){
      const boardOnly=!!opts?.boardOnly || detached;
      if(!owner && live && opts?.rules==null && !boardOnly)return undefined;
      return {...(owner?{project:owner}:null),...(!live?{static:true}:null),...(opts?.print?{print:true}:null),...(opts?.rules!=null?{rules:opts.rules}:null),...(boardOnly?{boardOnly:true}:null)};
    }
    function pourStateFor(doc,defs,project,live,opts){
      if(live&&globalThis.WafflePourAnim?.active?.(doc))return "source";
      if(!WaffleCopper.regions(doc).length || !globalThis.WafflePCBPours)return "none";
      const owner=viewProject(doc,project);
      const {rev,pourSig}=sync(doc,defs,owner),lettering=globalThis.WafflePCBText?.lettering();
      const eng=globalThis.WafflePolygonPour;
      const detached=project===null || (project===undefined && last?.[0]===doc && last[2]?.project===null);
      const boardOnly=!!opts?.boardOnly || detached, rules=opts?.rules??null;
      const liveMode=live?eng?.live?.mode?.()??null:null;
      const activeDoc=live?doc===page()?.doc?.():false;
      const fault=live?!!globalThis.WaffleFollow?.fault?.("refill",doc):false;
      // A verdict from the board stamp alone is replaced once the pour engine has loaded.
      if(!pourCache || pourCache.doc!==doc || pourCache.rev!==rev || pourCache.lettering!==lettering || pourCache.project!==owner || pourCache.live!==live || pourCache.fault!==fault || pourCache.rules!==rules || pourCache.boardOnly!==boardOnly || pourCache.liveMode!==liveMode || pourCache.activeDoc!==activeDoc || !pourCache.engine&&eng){
        // The edit frame paints the changed objects with the retained artwork.
        // Recheck its copper signature when the save releases the projection.
        if(writePending&&repaint&&pourCache?.doc===doc&&pourCache.project===owner&&pourCache.live===live&&pourCache.fault===fault&&pourCache.rules===rules&&pourCache.boardOnly===boardOnly&&pourCache.liveMode===liveMode&&pourCache.activeDoc===activeDoc&&pourCache.pourSig&&
          (pourCache.pourSig===pourSig||samePrint(pourCache.pourSig,pourSig))){
          heldPourDoc=doc;return pourCache.state;
        }
        // The pour engine also flags settings-only polygon changes as stale.
        const state=eng?(eng.displayState||eng.state)(doc,defs,pourDisplayOpts(owner,live,opts,detached)):
          WaffleCopper.isArtwork(doc)||WafflePCBPours.matchesSignature(doc,defs,boardOnly?null:owner||undefined)?"source":
          WaffleCopper.regions(doc).some(r=>r.polygon==null)?"partial":"stale";
        pourCache={doc,rev,lettering,project:owner,live,fault,rules,boardOnly,liveMode,activeDoc,state,pourSig,engine:!!eng};
        if(heldPourDoc===doc && (!last || last[0]!==doc || owner===viewProject(doc) && live===isLiveRender(doc,last[2])))heldPourDoc=null;
      }
      return pourCache.state;
    }
    function pourState(doc,defs,project,print=false){
      const opts=typeof print==="object"&&print!==null?print:{...(project!==undefined?{project}:null),...(print?{print:true}:null)};
      const explicit=project!==undefined?project:(opts&&"project" in opts?opts.project:undefined);
      const effective=explicit!==undefined?explicit:(last?.[0]===doc&&last[2]&&"project" in last[2]?last[2].project:undefined);
      const liveOpts=effective!==undefined?{...opts,project:effective}:opts;
      return pourStateFor(doc,defs,explicit,isLiveRender(doc,liveOpts),opts);
    }
    // The renderer, its layer-order lookup and overlays read the same list in
    // this frame. Do not resolve live copper for views that never paint it.
    function pourFrame(doc,defs,opts){
      let state,pours;
      const project=opts?.project;
      const live=isLiveRender(doc,opts), animDoc=live?doc:null;
      return {
        live,
        animDoc,
        get state(){return state??=pourStateFor(doc,defs,project,live,opts);},
        get pours(){
          if(pours!==undefined)return pours;
          const eng=globalThis.WafflePolygonPour;
          const show=!opts.hidden?.has("Source pours") &&
            (!opts.transientGeometry || live && !!eng?.tiles?.dragVisible?.(doc)) && (this.state==="source"||this.state==="partial");
          const owner=viewProject(doc,project), detached=project===null || (project===undefined && last?.[0]===doc && last[2]?.project===null);
          return pours=show?(eng?.displayPours?eng.displayPours(doc,defs,pourDisplayOpts(owner,live,opts,detached)):this.state==="partial"?WaffleCopper.regions(doc).filter(r=>r.polygon==null):WaffleCopper.regions(doc)):null;
        }
      };
    }
    const clock=()=>globalThis.performance?.now?.()??0;
    // The same list of airwires as the last answer's (connectivity-live.js keeps it while no wire changed) keeps its index.
    // A new list that keeps most of the last one's wires (connectivity-live.js keeps the wires of the nets an edit
    // did not touch) takes the last index, with the wires that went taken out and those that came put in, each
    // at its place in the new list; one that keeps few has its index made again in idle time (canvas-fast.js).
    function saveConnectivity(doc,rev,result,cost,project){
      const was=connectivity,same=was?.doc===doc&&was.project===project&&was.result?.airwires===result?.airwires;
      let index=same?was.index:null;
      const now=result?.airwires;
      if(!same&&was?.doc===doc&&was.project===project&&was.index&&Array.isArray(was.result?.airwires)&&Array.isArray(now)){
        const gone=new Set(was.result.airwires);let came=0;
        for(const w of now)if(!gone.delete(w))came++;
        if(came+gone.size<=Math.max(64,now.length/4)){index=was.index;was.index=null;for(const w of gone)index.remove(w);index.reorder(now);}
      }
      connectivity={doc,project,rev,result,index,cost};
    }
    const showingAirwires=()=>last?.[0].kind==="pcb"&&last[2].showUnrouted&&!last[2].transientGeometry;
    function cancelAirwires(){
      const job=deferred?.job;deferred=null;job?.cancel();
    }
    // The save's acknowledgement wakes the requested derived display.
    // Continue drawing geometry and the last completed overlay meanwhile.
    function saveWritePending(pending){
      if(writePending===pending)return;
      writePending=pending;
      if(pending){
        waitForSave=!!deferred;cancelAirwires();
      }else{
        const repaintAirwires=waitForSave&&showingAirwires();
        const repaintPours=heldPourDoc&&last?.[0]===heldPourDoc&&!last[2].hidden?.has("Source pours");
        waitForSave=false;
        heldPourDoc=null;
        if(repaintAirwires||repaintPours)repaint?.();
      }
    }
    // The board's project: the stored pours' contacts are read with its rules, as a batch check reads
    // them (without it, linked pours poured with the project's rules read as stale and join nothing).
    const connectivityOptions=(doc,project)=>{const p=viewProject(doc,project);return p?{project:p}:undefined;};
    // The board's connections for the editor's panels and tools: as the last pass read them, null when it was of
    // another state of the board.
    function connections(doc,defs,project){
      if(doc.kind!=="pcb")return null;
      const proj=viewProject(doc,project),rev=sync(doc,defs,proj).rev;
      return connectivity?.doc===doc&&connectivity.project===proj&&connectivity.rev===rev?connectivity.result:null;
    }
    // The same, waited for: ask(options) gives them (WaffleConnectivityLive.ask), and the ratsnest draws them.
    // defs: a function, as the library can change meanwhile.
    async function readConnections(doc,defs,ask,project){
      if(doc.kind!=="pcb")return null;
      const proj=viewProject(doc,project);
      for(;;){
        const known=connections(doc,defs(),proj);
        if(known)return known;
        const rev=cache.rev,result=await ask(connectivityOptions(doc,proj));
        if(!result||cache?.doc!==doc||cache.project!==proj)return result;
        if(sync(doc,defs(),proj).rev!==rev)continue;
        saveConnectivity(doc,rev,result,0,proj);
        if(showingAirwires())repaint?.();
        return result;
      }
    }
    // At once and whole, for a view without the editor (a preview, a test).
    function boardConnectivity(doc,defs,project) {
      if(doc.kind!=="pcb")return null;
      // The solver is lazy (lazy.js boardRenderers preloads it for a project's boards). A board added to an
      // open project can draw first: load it, show no airwires until then, and draw again once it is here.
      if(!globalThis.WaffleConnectivity){
        if(globalThis.WaffleLazy?.need&&!globalThis.WaffleLazy.pending?.("WaffleConnectivity"))
          globalThis.WaffleLazy.need("WaffleConnectivity").then(()=>{repaint?.();globalThis.WaffleNavHost?.invalidate?.();},()=>{});
        return null;
      }
      const proj=viewProject(doc,project),rev=sync(doc,defs,proj).rev;
      if(!connectivity || connectivity.doc!==doc || connectivity.project!==proj || connectivity.rev!==rev){
        if(deferred?.doc===doc)cancelAirwires();
        if(last?.[0]===doc)waitForSave=false;
        const t=clock(),result=WaffleConnectivity.inspect(doc,defs,undefined,connectivityOptions(doc,proj));
        saveConnectivity(doc,rev,result,clock()-t,proj);
      }
      return connectivity.result;
    }
    // The physical inspector groups named entities into islands. With no net on any board item,
    // placed pin or used footprint, the airwire overlay is empty for every possible contact graph.
    function namedCopper(items,defs,doc){
      const footprints=new Set();
      for(const item of items){
        if(item.net || item.pinNets && Object.values(item.pinNets).some(Boolean))return item;
        if(item.kind!=="part")continue;
        const fp=getDef(defs,item,doc)?.footprint;
        if(fp && !footprints.has(fp)){
          if(fp.pads?.some(p=>p.net) || fp.shapes?.some(s=>s.net))return item;
          footprints.add(fp);
        }
      }
      return null;
    }
    function hasAirwireSource(c){
      if(c.airwireWitness===undefined)c.airwireWitness=namedCopper(c.doc.items,c.defs,c.doc);
      if(c.airwireWitness)return true;
      if(connectivity && (connectivity.doc!==c.doc || connectivity.rev!==c.rev))connectivity=null;
      if(deferred)cancelAirwires();
      waitForSave=false;
      return false;
    }
    // Airwires update after the changed copper is painted.
    const acquiredPourGraphs=new WeakMap();
    function waitingForInitialPourContacts(c) {
      const doc=c.doc;
      if(acquiredPourGraphs.get(doc)===true || !hasAirwireSource(c))return false;
      const host=globalThis.WaffleNavHost,rev=host?.revision?.();
      if(host?.doc?.()!==doc)return false;
      // An unsaved import is not an edit; a later revision is.
      if(!acquiredPourGraphs.has(doc))acquiredPourGraphs.set(doc,rev);
      const folder=host.folderProject?.();
      if(acquiredPourGraphs.get(doc)!==rev && (folder ? folder.modified(doc.id) : host.isDirty?.())){
        acquiredPourGraphs.set(doc,true);
        return false;
      }
      const pours=globalThis.WafflePolygonPour;
      if(!pours){
        if(!c.requestedPourContacts && globalThis.WaffleLazy?.need && globalThis.WaffleKernelHost?.get?.("power")?.visible?.()!==false){
          c.requestedPourContacts=true;
          // Loading a board service already requests the editor's next frame.
          globalThis.WaffleLazy.need("WafflePolygonPour").catch(error=>{
            c.requestedPourContacts=false;
            globalThis.WaffleDiagnostics?.failed?.(error);
          });
        }
        return true;
      }
      if(pours.live?.prepare?.(doc,c.defs)||pours.verifying(doc,c.defs))return true;
      acquiredPourGraphs.set(doc,true);
      return false;
    }
    function airwireConnectivity(doc,defs,project){
      const proj=viewProject(doc,project),c=sync(doc,defs,proj),rev=c.rev;
      const current=connectivity?.doc===doc && connectivity.project===proj && connectivity.rev===rev;
      if(!current && !hasAirwireSource(c))return null;
      if(doc.pcbDrawing?.pours?.length && waitingForInitialPourContacts(c)){
        if(connectivity?.doc===doc)connectivity=null;
        if(deferred?.doc===doc)cancelAirwires();
        return null;
      }
      if(current)return connectivity.result;
      if(writePending&&repaint){
        waitForSave=true;
        return connectivity?.doc===doc&&connectivity.project===proj?connectivity.result:null;
      }
      const slow=connectivity?.doc===doc?connectivity.cost>12:doc.items.length>6000;
      const stage=globalThis.WaffleNavHost&&WaffleFollow.stage;
      if(!repaint||!stage&&(!slow||typeof setTimeout!=="function"))return boardConnectivity(doc,defs,proj);
      // The sliced pass (connectivity-live.js) is still loading: wait for it, as for the pours' contacts,
      // rather than read the whole board in one task, and draw again once it is there. If it does not load, that is
      // told, and there are no lines: those of the board as it was would say of nets now joined that they are open.
      if(stage&&!globalThis.WaffleConnectivityLive){
        if(!c.requestedLive){
          c.requestedLive=true;
          globalThis.WaffleLazy?.need?.("WaffleConnectivityLive").then(()=>repaint?.(),error=>{c.liveFailed=true;globalThis.WaffleDiagnostics?.failed?.(error);repaint?.();});
        }
        return !c.liveFailed&&connectivity?.doc===doc&&connectivity.project===proj?connectivity.result:null;
      }
      if(deferred?.doc!==doc||deferred.project!==proj||deferred.rev!==rev||!deferred.job?.current()){
        cancelAirwires();
        const request=deferred={doc,project:proj,rev,job:null};
        const ready=()=>deferred===request&&cache?.doc===doc&&cache.project===proj&&cache.rev===rev&&cache.epoch===editEpoch&&
          last?.[0]===doc&&showingAirwires()&&repaint&&!writePending&&(connectivity?.doc!==doc||connectivity.project!==proj||connectivity.rev!==rev);
        const run=()=>{
          if(deferred!==request)return;
          const use=ready();
          cancelAirwires();
          if(use){boardConnectivity(doc,cache.defs,proj);repaint();}
        };
        if(stage)request.job=WaffleConnectivityLive.deferAirwires(doc,cache.defs,globalThis.WaffleJournal,stage,canvas,ready,
          (result,cost,now)=>{deferred=null;saveConnectivity(doc,rev,result,cost,proj);if(!now)repaint();},4,connectivityOptions(doc,proj));
        else{const timer=setTimeout(run,30);request.job={current:()=>deferred===request,cancel:()=>clearTimeout(timer)};}
      }
      return connectivity?.doc===doc&&connectivity.project===proj?connectivity.result:null;
    }
    // The connection lines as last drawn: their paths for one list of airwires, highlight, net colours and
    // viewport. A frame that draws the same again strokes those paths without reading the airwires.
    let wirePaths=null;
    const sameColors=(a,b)=>{if(a===b||!a?.size&&!b?.size)return true;if(a?.size!==b?.size)return false;for(const [k,v] of a)if(b.get(k)!==v)return false;return true;};
    function strokeWires(paths,highlight){
      ctx.save();ctx.lineCap="butt";
      // Altium's "Connection Lines": thin, solid, one system color; tinted nets a little wider.
      if(paths.plain){ctx.strokeStyle=PCB.system.connection;ctx.lineWidth=(highlight?1.5:1)/scale;ctx.stroke(paths.plain);}
      for(const [tint,path] of paths.tinted){ctx.strokeStyle=tint;ctx.lineWidth=(highlight?2:1.5)/scale;ctx.stroke(path);}
      ctx.restore();
    }
    function drawAirwires(doc,defs,viewport,highlight,substrate,netColors,project) {
      const result=airwireConnectivity(doc,defs,project);
      if(!result?.airwires.length)return;
      const W=wirePaths;
      if(W&&W.airwires===result.airwires&&W.highlight===highlight&&W.v[0]===viewport[0]&&W.v[1]===viewport[1]&&W.v[2]===viewport[2]&&W.v[3]===viewport[3]&&sameColors(W.colors,netColors)){strokeWires(W,highlight);return;}
      const box=wire=>[Math.min(wire.from[0],wire.to[0]),Math.min(wire.from[1],wire.to[1]),
        Math.max(wire.from[0],wire.to[0]),Math.max(wire.from[1],wire.to[1])];
      if(!connectivity.index && result.airwires.length>128)globalThis.WaffleCanvasFast?.later(I,connectivity,box);
      const candidates=connectivity.index?connectivity.index.query(viewport):result.airwires;
      const P=globalThis.Path2D,plain=[],tinted=netColors?.size?new Map():null;
      for(const w of candidates){
        if(highlight && w.net!==highlight)continue;
        if(!connectivity.index){
          const b=box(w);
          if(b[0]>viewport[2]||b[2]<viewport[0]||b[1]>viewport[3]||b[3]<viewport[1])continue;
        }
        const tint=tinted&&netColors.get(w.net);
        if(tint){if(!tinted.has(tint))tinted.set(tint,[]);tinted.get(tint).push(w);}else plain.push(w);
      }
      // (without Path2D, the lines are drawn as they are read, every time)
      const pathOf=list=>{const path=P?new P():null,to=path||ctx;if(!P)ctx.beginPath();for(const w of list){to.moveTo(w.from[0],w.from[1]);to.lineTo(w.to[0],w.to[1]);}return path;};
      if(!P){
        ctx.save();ctx.lineCap="butt";
        if(plain.length){pathOf(plain);ctx.strokeStyle=PCB.system.connection;ctx.lineWidth=(highlight?1.5:1)/scale;ctx.stroke();}
        if(tinted)for(const [tint,list] of tinted){pathOf(list);ctx.strokeStyle=tint;ctx.lineWidth=(highlight?2:1.5)/scale;ctx.stroke();}
        ctx.restore();
        return;
      }
      wirePaths={airwires:result.airwires,highlight,v:[viewport[0],viewport[1],viewport[2],viewport[3]],colors:netColors?.size?new Map(netColors):null,
        plain:plain.length?pathOf(plain):null,tinted:tinted?[...tinted].map(([tint,list])=>[tint,pathOf(list)]):[]};
      strokeWires(wirePaths,highlight);
    }
    function query(doc,defs,box,keep,copy=true,project=undefined){
      if(!globalThis.WaffleSpatial)return keep?doc.items.filter(keep):doc.items;
      const c=sync(doc,defs,project),b=c.bounds;
      // A view that holds the whole design skips the grid walk and the sort.
      if(b && box[0]<=b[0] && box[1]<=b[1] && box[2]>=b[2] && box[3]>=b[3])return keep?c.all.filter(keep):copy?c.all.slice():c.all;
      // Outside the cached scene there are no hits. Inside it, query every exact
      // bound in document order until the grid is complete.
      if(c.preparation){
        if(!b || !WaffleSpatial.overlaps(b,box))return [];
        return c.all.filter(item=>(!keep||keep(item))&&WaffleSpatial.overlaps(c.boxes.get(item),box));
      }
      return spatial(c).query(box,c.all,keep);
    }
    function paintLayers(doc,defs,i){
      if(i.kind!=="part"){
        const layer=boardLayer(i),openings=PCB.traceOpenings(i,layer);
        return openings.length?[layer,...openings.map(o=>o.layer)]:[layer];
      }
      const def=getDef(defs,i,doc), fp=def?.footprint;if(!fp)return [];
      return [...new Set([...PCB.footprintLayers(i,fp).map(g=>g.layer),...PCB.partTextLayers(doc,i,def)])];
    }
    function canBatch(count,opts){return hasPath2D && !!globalThis.WaffleSpatial && count>=LOD_MIN && !opts.routePreview?.hidden?.length && !!boardBatches();}
    // Batched drawing for this frame, or null when the view shows few objects.
    function lodFor(doc,candidates,opts,viewport){
      const c=cache;
      if(c?.doc!==doc || !(lodForce==null?canBatch(candidates.length,opts):lodForce && boardBatches()))return null;
      const regions=PCB.paintRegions(doc);
      if(!c.lod||c.lod.regions!==regions){
        const b=c.bounds||[0,0,1,1],size=Math.max(1,Math.sqrt(Math.max(1,(b[2]-b[0])*(b[3]-b[1]))*600/Math.max(1,c.all.length)));
        c.lod={size,chunks:new Map(),info:new Map(),layers:new Set(),regions};
        for(const i of c.all)batches.add(c.lod,i,c.defs,c.boxes.get(i),c.doc);
      }
      const chunks=[],skip=opts.hide&&new Set([...opts.hide].map(i=>c.lod.info.get(i)?.chunk));
      const layers=c.lod.refreshLayers&&new Set();
      for(const ch of c.lod.chunks.values()){
        if(ch.dirty)batches.rebuild(c.lod,ch);
        if(layers)for(const layer of ch.layers.keys())layers.add(layer);
        const b=ch.box;
        if(b && !skip?.has(ch) && !(b[0]>viewport[2] || b[1]>viewport[3] || b[2]<viewport[0] || b[3]<viewport[1]))chunks.push(ch);
      }
      if(layers){c.lod.layers=layers;c.lod.refreshLayers=false;}
      return {info:c.lod.info,layers:c.lod.layers,chunks,skip};
    }
    function invalidate(doc,changed){
      globalThis.WaffleCanvasFast?.invalidate(I,doc,!!changed?.length);
      const matches=d=>!doc||d===doc||panelProjection(d)?.root===doc;
      if(matches(deferred?.doc))cancelAirwires();
      if(matches(connectivity?.doc))connectivity=null;
      if(matches(pourCache?.doc))pourCache=null;
      if(!changed && matches(last?.[0]))last=null;
      if(matches(firstMet?.doc))firstMet=null;
      if(!cache || !matches(cache.doc))return;
      if(!changed){cancelPreparation();setCache();return;}
      // The editor names every item it changed in place (a live drag); the GPU scene updates exactly those.
      apply(changed,false,false,[],true);
    }
    function dimensions(measured){
      // The size canvas-fast.js's ResizeObserver reports (no forced layout), else measured.
      globalThis.WaffleCanvasFast?.observe(I);
      const z=I.size,rect=measured?.width>=0&&measured?.height>=0?measured:z?null:canvas.getBoundingClientRect();
      width=rect?rect.width:z.w; height=rect?rect.height:z.h;
      dpr=bounded(globalThis.devicePixelRatio || 1,1,4);
      const w=Math.round(width*dpr),h=Math.round(height*dpr);
      resizeBacking(canvas,w,h);
    }
    function screenToWorld([x,y]) {if(rotation)[x,y]=rotation.point([x,y],width,height,true);return [(flipped?width/2-x:x-width/2)/scale+cx,(y-height/2)/scale+cy];}
    function worldToScreen([x,y]) {const p=[(flipped?cx-x:x-cx)*scale+width/2,(y-cy)*scale+height/2];return rotation?rotation.point(p,width,height):p;}
    // A step along the screen's axes as one along the board's: the nearest ones in a turned view, mirrored in a flipped one.
    function boardStep([x,y]){
      for(let k=Math.round((rotation?.rad||0)/(Math.PI/2))&3;k--;)[x,y]=[y,-x];
      return [flipped?-x:x,y];
    }
    function fit(doc,defs,scope,measured,project) {
      const explicit=project!==undefined?project:measured?.project;
      const proj=viewProject(doc,explicit);
      if(doc.kind==="panel" && globalThis.WafflePanel)[doc,defs]=projectedPanel(doc,defs,proj);
      dimensions(measured);
      let b;
      if(scope==="board" && doc.kind==="pcb" && doc.outline?.length>=3)b=A.bounds(doc.outline);
      const infinite=SCH?.isInfinite(doc);
      if(infinite)b=scope==="objects"?sync(doc,defs,proj).bounds:drawingBounds(doc,defs,proj);
      else if(scope==="document" && doc.kind==="schematic" && SCH)b=SCH.pageBounds(doc,defs);
      if(scope==="document" && doc.kind==="pcb"){
        b=A.bounds(doc.outline||[]);
        for(const i of doc.items){const itemBounds=objectBox(i,doc,defs,proj);if(itemBounds)b=b?union(b,itemBounds):itemBounds;}
      }
      if(!b && scope==="objects" && doc.kind==="schematic" && SCH){
        for(const i of doc.items){const ext=objectBox(i,doc,defs,proj);if(ext)b=b?union(b,ext):ext;}
      }
      b=b || A.docBounds(doc,defs);
      let w=Math.max(1.5,b[2]-b[0]),h=Math.max(1.5,b[3]-b[1]);if(rotation)[w,h]=rotation.span(w,h);
      const px=bounded(width*.09,24,78),py=bounded(height*.12,26,80);
      referenceScale=scale=bounded(Math.min(Math.max(20,width-2*px)/w,Math.max(20,height-2*py)/h),infinite?1e-9:.002,160);
      cx=(b[0]+b[2])/2;cy=(b[1]+b[3])/2;
      return scale;
    }
    const zoomScale=next=>bounded(next,Math.min(referenceScale,.0001),2000);
    function zoom(factor,anchor=[width/2,height/2]) {
      if(!Number.isFinite(factor) || factor<=0)return;
      const next=zoomScale(scale*factor);
      if(next===scale)return false;
      const p=screenToWorld(anchor);scale=next;
      const q=screenToWorld(anchor);cx+=p[0]-q[0];cy+=p[1]-q[1];
      return true;
    }
    function rotate(rad,at=[width/2,height/2]){
      const a=screenToWorld(at);setAngle((rotation?.rad||0)+rad);
      const b=screenToWorld(at);cx+=a[0]-b[0];cy+=a[1]-b[1];
    }
    function setAngle(rad){if((rotation?.rad||0)!==rad){rotation=globalThis.WaffleCanvasInput?.orientation(rad);shown=null;}}
    function angledGrid(step,fine,coarse){
      ctx.save();I.boardTransform();rotation.grid(ctx,artworkViewport(),step,scale,dpr,fine,coarse);ctx.restore();
    }
    // Maintain the model-space snap pitch as the minimum visible spacing.
    // At overview zoom each dot represents an integer multiple of the snap grid.
    function grid(step,ink=color.grid) {
      if(rotation)return angledGrid(step,ink);
      let spacing=step*scale;
      if(!(spacing>0 && Number.isFinite(spacing)))return;
      while(spacing<12)spacing*=2;

      const origin=worldToScreen([0,0]);
      const startX=((origin[0]%spacing)+spacing)%spacing, startY=((origin[1]%spacing)+spacing)%spacing;
      ctx.fillStyle=ink;
      const dot=1.15;
      for(let x=startX;x<width;x+=spacing)for(let y=startY;y<height;y+=spacing)ctx.fillRect(x-dot/2,y-dot/2,dot,dot);
    }
    // Altium-style line grid: fine lines on the snap pitch and a coarse line
    // every fifth. Spacing doubles until fine lines are at least 12 px apart; odd
    // lines fade out on the way. Lines are one device pixel, painted with fillRect.
    function lineGrid(step,fine,coarse,bg) {
      if(rotation)return angledGrid(step,fine,coarse);
      let spacing=step*scale;
      if(!(spacing>0 && Number.isFinite(spacing)))return;
      while(spacing<12)spacing*=2;
      const origin=worldToScreen([0,0]),W=width*dpr,H=height*dpr;
      ctx.save();ctx.setTransform(1,0,0,1,0,0);
      const fade=Math.min(1,(spacing-12)/12);
      // Faint odd lines go under the rest; past half strength, coarse over fine.
      for(const pass of fade<.5?[0,1,2,3]:[0,2,1,3]){
        const major=pass&1,odd=pass<2;
        if(odd&&fade<=0)continue;
        ctx.fillStyle=odd?tint(major?coarse:fine,bg,fade):major?coarse:fine;
        eachGridLine(origin[0],width,spacing,dpr,pass,x=>ctx.fillRect(x,0,1,H));
        eachGridLine(origin[1],height,spacing,dpr,pass,y=>ctx.fillRect(0,y,W,1));
      }
      ctx.restore();
    }
    // Altium's origin marker: a small circle with a cross at (0, 0).
    function originMarker(at=[0,0]) {
      const [x,y]=worldToScreen(at);
      if(x<-12 || y<-12 || x>width+12 || y>height+12)return;
      ctx.save();ctx.setTransform(dpr,0,0,dpr,0,0);ctx.strokeStyle=PCB.system.origin;ctx.lineWidth=1;
      ctx.beginPath();ctx.arc(Math.round(x)+.5,Math.round(y)+.5,5,0,Math.PI*2);
      ctx.moveTo(Math.round(x)-9,Math.round(y)+.5);ctx.lineTo(Math.round(x)+10,Math.round(y)+.5);
      ctx.moveTo(Math.round(x)+.5,Math.round(y)-9);ctx.lineTo(Math.round(x)+.5,Math.round(y)+10);
      ctx.stroke();ctx.restore();
    }
    // Board-shape edit handles: squares on vertices, circles on edge midpoints.
    function boardHandles(list,active) {
      ctx.save();ctx.setTransform(dpr,0,0,dpr,0,0);ctx.lineWidth=1;ctx.strokeStyle=PCB.system.selection;
      for(const h of list){
        const [x,y]=worldToScreen(h.at);if(x<-8||y<-8||x>width+8||y>height+8)continue;
        const on=!!active&&h.type===active.type&&h.ref.contour===active.ref.contour&&h.ref.index===active.ref.index;
        ctx.fillStyle=on?PCB.system.selection:PCB.system.workspace;ctx.beginPath();
        if(h.type==="vertex")ctx.rect(Math.round(x)-3.5,Math.round(y)-3.5,7,7);else ctx.arc(Math.round(x)+.5,Math.round(y)+.5,3,0,Math.PI*2);
        ctx.fill();ctx.stroke();
      }
      ctx.restore();
    }
    function scaleBar() {
      if(width<220 || height<130)return;
      const targetPx=Math.min(84,width*.19);
      const targetMm=targetPx/scale;
      const magnitude=10**Math.floor(Math.log10(targetMm));
      const ratio=targetMm/magnitude;
      const mm=(ratio>=5?5:ratio>=2?2:1)*magnitude;
      const unit=mm<1?"µm":mm>=1000?"m":"mm";
      const amount=unit==="µm"?mm*1000:unit==="m"?mm/1000:mm;
      const label="Scale "+Number(amount.toPrecision(6))+" "+unit;
      const right=width-18,left=right-mm*scale,top=17,bottom=21,mid=(right+left)/2;
      ctx.save();
      ctx.setTransform(dpr,0,0,dpr,0,0);
      // A thin halo keeps the readout visible over copper and the light canvas.
      ctx.beginPath();
      ctx.moveTo(left,top);ctx.lineTo(left,bottom);ctx.lineTo(right,bottom);ctx.lineTo(right,top);
      ctx.moveTo(mid,bottom);ctx.lineTo(mid,bottom-2.5);
      ctx.lineJoin="round";ctx.lineCap="butt";
      ctx.strokeStyle="rgba(18,21,26,.75)";ctx.lineWidth=2.7;ctx.stroke();
      ctx.strokeStyle="#b8c0c3";ctx.lineWidth=1;ctx.stroke();
      ctx.font="500 10px "+monoFont;ctx.textAlign="center";ctx.textBaseline="top";
      ctx.strokeStyle="#22262a";ctx.lineWidth=2.3;ctx.strokeText(label,mid,bottom+4);
      ctx.fillStyle="#d7dcdf";ctx.fillText(label,mid,bottom+4);
      ctx.restore();
    }
    // Interactive router preview (WaffleRouter / WaffleDiffPair session.move result), drawn in world space:
    // clearance outlines, the route's own clearance halo, shoved copper, the route itself and new vias.
    function drawRoutePreview(r,pointer){
      ctx.save();ctx.lineCap="round";ctx.lineJoin="round";
      const line=(pts,w)=>{if(!pts?.length)return;ctx.beginPath();ctx.moveTo(pts[0][0],pts[0][1]);for(let k=1;k<pts.length;k++)ctx.lineTo(pts[k][0],pts[k][1]);ctx.lineWidth=w;ctx.stroke();};
      const disc=(x,y,d,fill)=>{ctx.beginPath();ctx.arc(x,y,d/2,0,Math.PI*2);ctx.fillStyle=fill;ctx.fill();};
      ctx.globalAlpha=.18;ctx.strokeStyle=ctx.fillStyle="#9a9a9a";
      for(const b of r.boundaries||[]){
        if(b.points){ctx.beginPath();b.points.forEach(([x,y],k)=>k?ctx.lineTo(x,y):ctx.moveTo(x,y));ctx.closePath();ctx.fill();ctx.lineWidth=2*b.r;ctx.stroke();}
        else line([b.a,b.b],2*b.r);
      }
      ctx.globalAlpha=1;
      if(r.halo?.points){ctx.strokeStyle="rgba(255,255,255,.12)";line(r.halo.points,r.halo.width);}
      ctx.globalAlpha=.9;
      for(const q of r.pushed||[]){
        if(q.points){ctx.strokeStyle=copper(q.layer||"Top");line(q.points,q.width||.25);}
        else if(Number.isFinite(q.x)){disc(q.x,q.y,q.diameter||.6,copper("Multi"));disc(q.x,q.y,q.drill||.3,PCB.system.hole);}
      }
      // Auto-shrink necks: an amber band along the narrowed section of the pair.
      ctx.globalAlpha=.35;ctx.strokeStyle="#f0a32e";
      for(const n of r.necks||[])line(n.points,n.gap+2*n.width+.12);
      ctx.globalAlpha=.9;
      const bad=r.status==="violation";
      for(const t of r.preview||[]){ctx.globalAlpha=t.head?.85:1;ctx.strokeStyle=bad&&t.head?"#ff4d4d":copper(t.layer||"Top");line(t.points,t.width||.25);}
      ctx.globalAlpha=1;
      for(const v of r.vias||[]){disc(v.x??v.at?.[0],v.y??v.at?.[1],v.diameter||.6,copper("Multi"));disc(v.x??v.at?.[0],v.y??v.at?.[1],v.drill||.3,PCB.system.hole);}
      if(r.status==="blocked"&&pointer){const k=4/scale,[x,y]=pointer;ctx.strokeStyle="#ff4d4d";ctx.lineWidth=1.5/scale;ctx.beginPath();ctx.moveTo(x-k,y-k);ctx.lineTo(x+k,y+k);ctx.moveTo(x+k,y-k);ctx.lineTo(x-k,y+k);ctx.stroke();}
      ctx.restore();
    }
    // A pan shifts the last frame by whole device pixels. For expensive zoom frames only
    // the design artwork is cached; the grid, page and tool overlays use the current camera.
    let gesture=false,shown=null,idle=0,last=null;
    const zoomLayers=[];
    const now=()=>globalThis.performance?.now?.()??Date.now();
    function armIdle(){
      if(typeof setTimeout!=="function")return;
      if(idle)clearTimeout(idle);
      idle=setTimeout(()=>{idle=0;exactNext=true;if(repaint)repaint();else if(last)render(...last);},140);
    }
    function finishGesture(){
      if(idle){clearTimeout(idle);idle=0;}
      for(const layer of zoomLayers)layer.canvas.width=layer.canvas.height=1;
      zoomLayers.length=0;
    }
    function zoomMarkKey(doc,defs,opts,frame){
      const key=globalThis.WaffleCanvasFast?.keyOf(I,doc,defs,opts,[],frame) ||
        [opts, opts.viaMarks, opts.layer, opts.layerMode, ...Object.values(PCB.system),
          ...Object.values(PCB.opacity), ...Object.entries(PCB.layerOpacity).flat(), ...(opts.hidden||[]), ...(opts.hide||[])];
      key.push(globalThis.WaffleViaStack,opts.selected,...(opts.selectedIds||[]));
      return key;
    }
    // Find the visible suffix at a camera scale without visiting unchanged marks.
    function visibleMarks(marks,scale){
      let low=0,high=marks.length;
      while(low<high){
        const mid=(low+high)>>>1,m=marks[mid];
        if(m.diameter*scale>=m.minDrillPx)high=mid;else low=mid+1;
      }
      return low;
    }
    function viaMarkDamage({layer,z},W,H){
      const marks=layer.marks;
      if(!marks?.length)return null;
      const before=layer.visibleMarks, after=visibleMarks(marks,scale);
      if(before===after)return null;
      const tiles=new Map(), size=Math.ceil(48*dpr),columns=Math.ceil(W/size);
      const margin=2*dpr+Math.ceil(Math.max(z,1));
      for(let n=Math.min(before,after),end=Math.max(before,after);n<end;n++){
        const {x,y,diameter}=marks[n],[sx,sy]=worldToScreen([x,y]),r=diameter*scale*dpr/2+margin;
        const [a,b,c,d]=[Math.max(0,Math.floor(sx*dpr-r)),Math.max(0,Math.floor(sy*dpr-r)),
          Math.min(W,Math.ceil(sx*dpr+r)),Math.min(H,Math.ceil(sy*dpr+r))];
        if(a>=c || b>=d)continue;
        for(let row=Math.floor(b/size);row*size<d;row++)for(let col=Math.floor(a/size);col*size<c;col++){
          const key=row*columns+col;
          const box=[Math.max(a,col*size),Math.max(b,row*size),Math.min(c,(col+1)*size),Math.min(d,(row+1)*size)];
          const prior=tiles.get(key);tiles.set(key,prior?union(prior,box):box);
        }
      }
      return tiles.size?tiles:null;
    }
    function paintZoomRepairs(tiles,layer,doc,defs,opts,substrate,frame){
      const prior=boardOrder.force, batching=lodForce, oldLOD=lodUsed,oldOrder=orderUsed;
      boardOrder.force=layer.order;lodForce=layer.lod;
      try{
        for(const box of tiles.values()){
          const [x0,y0,x1,y1]=box;
          ctx.save();
          try{
            ctx.setTransform(1,0,0,1,0,0);ctx.beginPath();ctx.rect(x0,y0,x1-x0,y1-y0);ctx.clip();
            I.boardTransform();paintArtwork(doc,defs,opts,box.map(x=>x/dpr),true,substrate,undefined,undefined,frame);
          }finally{ctx.restore();}
        }
      }finally{boardOrder.force=prior;lodForce=batching;lodUsed=oldLOD;orderUsed=oldOrder;}
    }
    function blit(doc,defs,opts,pourView){
      const s=shown,W=canvas.width,H=canvas.height,proj=ownerProject(doc,opts?.project);
      if(!s || s.doc!==doc || s.project!==proj || s.w!==W || s.h!==H || s.dpr!==dpr || s.flipped!==flipped || typeof ctx.drawImage!=="function")return false;
      const pcb=doc.kind==="pcb";
      if(pcb && (s.rev!==cache?.rev || cache?.project!==proj || cache?.items!==doc.items || cache.length!==doc.items.length || cache.epoch!==editEpoch))return false;
      if(s.markKey && (!samePrint(s.markKey,zoomMarkKey(doc,defs,opts,pourView)) || s.rev!==cache?.rev))return false;
      const f=flipped?-1:1;
      if(s.scale===scale && !zoomLayers.length){
        const DX=Math.round(f*(s.cx-cx)*scale*dpr),DY=Math.round((s.cy-cy)*scale*dpr);
        if(Math.abs(DX)>=W/2 || Math.abs(DY)>=H/2)return false;
        // Keep subpixel motion relative to the last pixels actually painted.
        if(!DX && !DY)return null;
        ctx.save();ctx.setTransform(1,0,0,1,0,0);ctx.globalAlpha=1;ctx.globalCompositeOperation="source-over";
        ctx.drawImage(canvas,DX,DY);
        ctx.restore();
        // Strips are drawn with the camera that matches the shifted pixels exactly.
        const ax=DX/dpr,ay=DY/dpr,tx=cx,ty=cy;
        cx=s.cx-ax/(f*scale);cy=s.cy-ay/scale;
        const strips=I.exposedPanStrips(width,height,ax,ay,opts);
        if(doc.kind==="drawing" && strips.length>1){
          // Drawing artwork is an overlay. Paint it once through the combined clip.
          ctx.save();
          try{
            ctx.setTransform(dpr,0,0,dpr,0,0);ctx.beginPath();
            for(const [x0,y0,x1,y1] of strips)ctx.rect(x0,y0,x1-x0,y1-y0);
            ctx.clip();
            paint(doc,defs,opts,null,false,false,pourView,strips);
          }finally{ctx.restore();}
        }else for(const strip of strips)paint(doc,defs,opts,strip,false,false,pourView);
        s.cx=cx;s.cy=cy;cx=tx;cy=ty;
        return true;
      }
      if(!zoomLayers.length && s.paintMs<4)return false;
      const substrate=hasSubstrate(doc,opts);
      const project=layer=>{
        const z=scale/layer.scale;
        return {layer,z,x:width/2*(1-z)+f*(layer.cx-cx)*scale,y:height/2*(1-z)+(layer.cy-cy)*scale};
      };
      // Reversing the wheel can immediately reuse either the overview or the detail.
      let frame=zoomLayers.map(project).filter(({layer,z,x,y})=>z<=3 && (layer.whole || (x<=0 && y<=0 && x+width*z>=width && y+height*z>=height)))
        .sort((a,b)=>b.layer.scale-a.layer.scale)[0];
      if(!frame){
        let c=zoomLayers.length===2?zoomLayers.pop().canvas:null;
        if(!c){try{c=typeof OffscreenCanvas==="function"?new OffscreenCanvas(W,H):globalThis.document?.createElement("canvas");}catch{return false;}}
        const g=c?.getContext("2d");if(!g)return false;
        if(c.width!==W)c.width=W;
        if(c.height!==H)c.height=H;
        const main=ctx,target=scale;
        let layer;
        try{
          ctx=g;ctx.setTransform(1,0,0,1,0,0);ctx.clearRect(0,0,W,H);
          if(!zoomLayers.length && target>=s.scale && target<=s.scale*2)scale=s.scale*.9;
          else scale=target*(target < s.scale ? .7 : .9);
          const marks=s.markKey && opts.viaMarks!==false?[]:null;
          const options=marks?{...opts,recordViaMark:(via,mark)=>marks.push({x:via.x,y:via.y,diameter:mark.diameter,minDrillPx:mark.minDrillPx})}:opts;
          I.boardTransform();paintArtwork(doc,defs,options,null,pcb,substrate,undefined,undefined,pourView);
          const b=cache?.bounds,p=b&&worldToScreen([b[0],b[1]]),q=b&&worldToScreen([b[2],b[3]]);
          const whole=b && Math.min(p[0],q[0])>=8 && Math.min(p[1],q[1])>=8 && Math.max(p[0],q[0])<=width-8 && Math.max(p[1],q[1])<=height-8;
          layer={canvas:c,cx,cy,scale,whole};
          if(marks?.length){
            marks.sort((a,b)=>a.diameter-b.diameter);
            Object.assign(layer,{marks,visibleMarks:visibleMarks(marks,scale),lod:lodUsed,
              order:new Map(orderUsed?.map((name,index)=>[name,index]))});
          }
        }finally{scale=target;ctx=main;}
        zoomLayers.push(layer);zoomLayers.sort((a,b)=>a.scale-b.scale);frame=project(layer);
      }
      const repairs=viaMarkDamage(frame,W,H);
      paintBackdrop(doc,defs,opts,pcb,substrate);
      ctx.save();
      if(repairs){
        // Leave the current backdrop in each clip. Replaying the physical passes
        // there preserves the mark's alpha and the copper that covers it.
        ctx.setTransform(1,0,0,1,0,0);ctx.beginPath();ctx.rect(0,0,W,H);
        for(const [x0,y0,x1,y1] of repairs.values())ctx.rect(x0,y0,x1-x0,y1-y0);
        ctx.clip("evenodd");
      }
      ctx.setTransform(frame.z,0,0,frame.z,frame.x*dpr,frame.y*dpr);ctx.drawImage(frame.layer.canvas,0,0);ctx.restore();
      if(repairs)paintZoomRepairs(repairs,frame.layer,doc,defs,opts,substrate,pourView);
      paintTop(doc,defs,opts,null,pcb,substrate,undefined,null,pourView);
      shown={...s,cx,cy,scale,rev:cache?.rev};
      return true;
    }
    // An overlay representative can change inside the retained area. Add its device pixels once,
    // removing every portion already covered by an exposed strip or another overlay repair.
    function appendPanDamage(strips, [left, top, right, bottom], viewWidth, viewHeight) {
      const x0 = Math.max(0, Math.floor(left * dpr) / dpr), y0 = Math.max(0, Math.floor(top * dpr) / dpr);
      const x1 = Math.min(viewWidth, Math.ceil(right * dpr) / dpr), y1 = Math.min(viewHeight, Math.ceil(bottom * dpr) / dpr);
      if (x0 >= x1 || y0 >= y1) return;
      let uncovered = [[x0, y0, x1, y1]];
      for (const covered of strips) {
        uncovered = uncovered.flatMap(rect => {
          const [l, t, r, b] = rect;
          const left = Math.max(l, covered[0]), top = Math.max(t, covered[1]);
          const right = Math.min(r, covered[2]), bottom = Math.min(b, covered[3]);
          if (left >= right || top >= bottom) return [rect];
          const pieces = [];
          if (t < top) pieces.push([l, t, r, top]);
          if (bottom < b) pieces.push([l, bottom, r, b]);
          if (l < left) pieces.push([l, top, left, bottom]);
          if (right < r) pieces.push([right, top, r, bottom]);
          return pieces;
        });
        if (!uncovered.length) return;
      }
      strips.push(...uncovered);
    }
    let lodForce=null,lodUsed=false,orderUsed=null,exactNext=false;
    let viewNote=null;
    function noteView(doc,opts){
      const pours=globalThis.WafflePolygonPour;
      if(doc.kind!=="pcb" || !pours?.noteView || opts.print || opts.purpose==="print" || opts.static || !("reuseBase" in opts || opts.editorPane))return;
      if(!viewNote || viewNote.cx!==cx || viewNote.cy!==cy || viewNote.scale!==scale || viewNote.width!==width || viewNote.height!==height || viewNote.rotation!==rotation){
        const dx=width/(2*scale),dy=height/(2*scale);
        viewNote={cx,cy,scale,width,height,rotation,box:rotation?artworkViewport():[cx-dx,cy-dy,cx+dx,cy+dy]};
      }
      pours.noteView(viewNote.box,scale*dpr,doc);
    }
    function cancelOpeningOverview(){
      if(!openingOverview)return;
      cancelAnimationFrame(openingOverview.frame);openingOverview=null;
    }
    function paintOpeningOverview(doc,defs,opts){
      syncPaintGeometry();
      const viewport=artworkViewport(null),items=[],step=Math.ceil(doc.items.length/OPEN_OVERVIEW_ITEMS);
      const active=opts.layer||"Top",options=flipped?{...opts,flipped:true}:opts;
      const proj=ownerProject(doc,opts?.project);
      // The first frame uses actual copper and footprints spread across the view.
      // Choose a small representative set before building the full layer paths.
      for(let n=0;n<doc.items.length;n+=step){
        const item=doc.items[n];
        if(item.kind!=="part" && item.kind!=="via" && (item.kind!=="track" && item.kind!=="pad" || boardLayer(item)!==active))continue;
        if(item.poly?.length>16 || item.points?.length>16 || opts.hide?.has(item) || !selectable(item,doc,options,defs))continue;
        if(item.kind==="part"){
          const fp=getDef(defs,item,doc)?.footprint;
          if(!fp || (fp.pads?.length||0)+(fp.shapes?.length||0)>32 || fp.shapes?.some(shape=>shape.points?.length>16))continue;
        }
        const box=objectBox(item,doc,defs,proj);
        if(box && WaffleSpatial.overlaps(box,viewport))items.push(item);
      }
      if(!items.length)return false;
      finishGesture();shown=null;
      paintBackdrop(doc,defs,opts,true,true);
      drawBoard(ctx,items,doc,defs,scale,options,null,viewport,null);
      const job=openingOverview={doc,frame:0};
      // Give the canvas a presentation opportunity before preparing the exact frame.
      job.frame=requestAnimationFrame(()=>{
        if(openingOverview!==job)return;
        job.frame=requestAnimationFrame(()=>{
          if(openingOverview===job && last?.[0]===doc)repaint?.();
        });
      });
      return true;
    }
    function finishOpeningOverview(doc){
      // Precise input always sees the full artwork. The editor's source model is
      // complete before either frame and can undergo the normal edit transaction.
      if(openingOverview?.doc===doc && last?.[0]===doc)render(...last);
    }
    function render(doc,defs,opts={},measured) {
      const perf=globalThis.WaffleDiagnostics?.performance;
      if(!perf)return renderFrame(doc,defs,opts,null,measured);
      const kind=doc.kind;
      const span=!opts.print && !opts.static && canvas.isConnected && ("reuseBase" in opts || opts.editorPane) &&
        (kind==="pcb" || kind==="schematic" || kind==="panel" && globalThis.WafflePanel) ? perf.begin(kind,"draw") : null;
      if(!span)return renderFrame(doc,defs,opts,null,measured);
      try{return renderFrame(doc,defs,opts,span,measured);}
      catch(error){span.end("failed");throw error;}
    }
    function finishDraw(span,partial=false){
      if(!span)return;
      span.ready();
      // A bounded opening preview or work under a covered pane does not publish a complete view.
      span.end(partial || canvas.inert || canvas.closest?.("[hidden], [inert]") ||
        globalThis.WaffleKernelHost?.get?.("power")?.visible?.()===false || globalThis.document?.visibilityState==="hidden" ? "completed" : "visible");
    }
    function renderFrame(doc,defs,opts,span,measured) {
      const explicit=opts?.project,frameProject=ownerProject(doc,explicit);
      if(doc.kind==="panel" && globalThis.WafflePanel)[doc,defs]=projectedPanel(doc,defs,frameProject,opts);
      const g=gesture, cold=last?.[0]!==doc;
      const overview=cold && !g && !opts.noReuse && !opts.print && !opts.static && !rotation && repaint &&
        doc.kind==="pcb" && doc.items.length>=OPEN_OVERVIEW_MIN && !openedBoards.has(doc) && doc.outline?.length>=3 &&
        !opts.hidden?.has("Board") && globalThis.WaffleSpatial && typeof requestAnimationFrame==="function" &&
        !renderers.some(r=>(!r.kinds||r.kinds.includes(doc.kind))&&r.hasView?.(I));
      cancelOpeningOverview();
      if(overview && canvas.inert){span?.end("cancelled");return;} // A foreground report covers the new board.
      gesture=false;last=[doc,defs,opts];
      if(deferred&&(deferred.doc!==doc||!showingAirwires()))cancelAirwires();
      if(!showingAirwires())waitForSave=false;
      dimensions(measured);
      if(!width || !height){for(const r of renderers)r.hide?.(I);span?.end("cancelled");return;}
      if(doc.kind!=="pcb")flipped=false;
      noteView(doc,opts);
      if(doc.kind==="pcb" && doc.items.length>=OPEN_OVERVIEW_MIN)openedBoards.add(doc);
      if(overview && paintOpeningOverview(doc,defs,opts)){for(const r of renderers)r.hide?.(I);finishDraw(span,true);return;}
      const frame=doc.kind==="pcb"?pourFrame(doc,defs,opts):null;
      // WebGL2 board and schematic renderers (Preferences › Display › Renderer): draw when active.
      const gpuOpts=rotation?null:opts;
      let gpuWinner=false;
      for(const r of renderers)if(r.kinds&&!r.kinds.includes(doc.kind))r.hide?.(I);
      for(const r of renderers){
        if(r.kinds&&!r.kinds.includes(doc.kind))continue;
        if(!gpuWinner&&r.render(I,doc,defs,gpuOpts,g,frame))gpuWinner=true;
        else r.hide?.(I);
      }
      if(gpuWinner){
        if(shown){finishGesture();globalThis.WaffleCanvasFast?.releasePixels(I);shown=null;exactNext=false;}
        if(cache?.lod)batches.release(cache.lod);
        finishDraw(span);
        prepareGeometry();
        return;
      }
      if(g && !rotation && !opts.noReuse){
        const painted=blit(doc,defs,opts,frame);
        if(painted!==false){
          if(painted)finishDraw(span);else span?.end("cancelled");
          armIdle();return;
        }
      }
      finishGesture();
      const t=now(), reused=paint(doc,defs,opts,null,false,false,frame);exactNext=false;
      shown={doc,project:frameProject,w:canvas.width,h:canvas.height,dpr,flipped,cx,cy,scale,paintMs:now()-t,rev:cache?.rev,
        markKey:cache?.viaMarks?.size?zoomMarkKey(doc,defs,opts,frame):null};
      finishDraw(span);
      prepareGeometry();
      return reused;
    }
    const hasSubstrate=(doc,opts)=>doc.kind==="pcb" && doc.outline?.length>=3 && !opts.hidden?.has("Board");
    function drawingBounds(doc,defs,project){return SCH.drawingBounds(doc,defs,sync(doc,defs,project).bounds);}
    function paintBackdrop(doc,defs,opts,pcb,substrate){
      ctx.setTransform(dpr,0,0,dpr,0,0);
      ctx.fillStyle=pcb?PCB.system.workspace:SCH?SCH.workspace||"#cececa":color.field;ctx.fillRect(0,0,width,height);
      if(opts.grid!==false && pcb)lineGrid(doc.grid,PCB.system.workspaceGrid,PCB.system.workspaceGridCoarse,PCB.system.workspace);
      else if(opts.grid!==false && !SCH)grid(doc.grid,color.grid);
      I.boardTransform();
      if(!pcb && SCH){
        const proj=ownerProject(doc,opts?.project);
        SCH.page(ctx,doc,scale,opts.grid===false?null:(step,ink)=>{
          ctx.setTransform(dpr,0,0,dpr,0,0);grid(step,ink);
        },rotation?artworkViewport():[...screenToWorld([0,0]),...screenToWorld([width,height])],proj,
          SCH.isInfinite(doc) && doc.sheet.titleBlock && doc.sheet.titleBlock!=="none" ? drawingBounds(doc,defs,proj) : undefined, opts.titleBlockParameters);
      }
      if(substrate) {
        const S=globalThis.WaffleBoardShape, exact=S?.screenProfile(doc,opts.exactProfile);
        const contours=exact?S.profileContours(exact):[doc.outline,...(S?.holes(doc)||[])];
        const rule=boardPath(ctx,contours,exact&&S);
        ctx.fillStyle=PCB.system.board;ctx.fill(rule);
        if(opts.grid!==false){
          ctx.save();ctx.clip(rule);lineGrid(doc.grid,PCB.system.boardGrid,PCB.system.boardGridCoarse,PCB.system.board);ctx.restore();
          boardPath(ctx,contours,exact&&S);
        }
        ctx.strokeStyle=PCB.system.edge;ctx.lineWidth=1.25/scale;ctx.stroke();
      }
      if(pcb && opts.origin!==false)originMarker(doc.origin);
      if(pcb && opts.boardHandles)boardHandles(opts.boardHandles,opts.boardHandleActive);
    }
    // bare: the board layer only (canvas-fast.js repaints selection boxes into its copy).
    function paint(doc,defs,opts,area,bare,unclipped=false,frame=doc.kind==="pcb"?pourFrame(doc,defs,opts):null,damageRects) {
      const pcb=doc.kind==="pcb",substrate=hasSubstrate(doc,opts);
      if(!pcb)flipped=false;
      const clipped=area&&!(bare&&unclipped);
      if(clipped){ctx.save();ctx.setTransform(dpr,0,0,dpr,0,0);ctx.beginPath();ctx.rect(area[0],area[1],area[2]-area[0],area[3]-area[1]);ctx.clip();}
      const F=!rotation&&!area&&!opts.print&&opts.purpose!=="print"&&!opts.static&&(pcb||doc.kind==="schematic")&&("reuseBase" in opts||opts.editorPane)&&globalThis.WaffleCanvasFast;
      if(F&&F.reuse(I,doc,defs,opts,frame)){paintTop(doc,defs,opts,area,pcb,substrate,undefined,null,frame);return true;}
      const t0=F?now():0;
      paintBackdrop(doc,defs,opts,pcb,substrate);
      const artwork=pcb&&!area&&!bare?{}:null;
      const count=paintArtwork(doc,defs,opts,area,pcb,substrate,F,artwork,frame);
      if(F)F.saved(I,doc,defs,opts,now()-t0,count,frame);
      if(bare){if(clipped)ctx.restore();return;}
      paintTop(doc,defs,opts,area,pcb,substrate,damageRects,artwork,frame);
    }
    // Overlay effects extend past the damage rectangle by CSS pixels. Pad it
    // before inverting the camera, so the world bounds include rotated corners.
    function worldViewport(area,padding=0){
      const left=(area?area[0]:0)-padding, top=(area?area[1]:0)-padding;
      const right=(area?area[2]:width)+padding, bottom=(area?area[3]:height)+padding;
      if(rotation)return rotation.bounds([left,top,right,bottom],screenToWorld);
      const corner=screenToWorld([left,top]),far=screenToWorld([right,bottom]);
      return [Math.min(corner[0],far[0]),Math.min(corner[1],far[1]),Math.max(corner[0],far[0]),Math.max(corner[1],far[1])];
    }
    function artworkViewport(area){return expand(worldViewport(area),7/scale);}
    function boardArtwork(doc,defs,opts,viewport,candidates){
      // The interactive router hides the originals of copper it is shoving and draws them reshaped below.
      if(opts.routePreview?.hidden?.length){const gone=new Set(opts.routePreview.hidden);candidates=candidates.filter(i=>!gone.has(i.id));}
      const lod=lodFor(doc,candidates,opts,viewport);
      const proj=ownerProject(doc,opts?.project);
      const paramVersion=cache?.doc===doc && cache.project===proj?cache.paramVersion:null;
      const options=flipped||paramVersion!=null?{...opts,...(flipped?{flipped:true}:null),...(paramVersion!=null?{paramVersion}:null)}:opts;
      return {candidates,lod,options};
    }
    // The layers met in view, by rank. firstMet() then says where each was first met: {met, candidates}, met
    // indexing candidates (the objects read). invalidate() forgets it with its board.
    let firstMet=null;
    function paintOrder(doc,defs,opts,candidates,viewport=artworkViewport(null),pours){
      const plan=boardArtwork(doc,defs,opts,viewport,candidates||query(doc,defs,viewport,undefined,true,opts?.project));
      const names=collectBoardLayers(plan.candidates,doc,defs,scale,plan.options,pours===undefined?pourFrame(doc,defs,opts).pours:pours,viewport,plan.lod,true);
      firstMet={doc,met:orderMet,candidates:plan.candidates};orderMet=null;
      return names;
    }
    function paintArtwork(doc,defs,opts,area,pcb,substrate,F,artwork,frame){
      const viewport=artworkViewport(area);
      let candidates=query(doc,defs,viewport,undefined,false,opts?.project);
      if(artwork){artwork.viewport=viewport;artwork.rawItems=candidates;artwork.rev=cache?.rev;}
      if(pcb){
        // Tiled live pours (polygon-pour.js): pours follow a dragged part, and changed tiles show at once.
        const plan=boardArtwork(doc,defs,opts,viewport,candidates);candidates=plan.candidates;
        if(!area)lodUsed=!!plan.lod;
        drawBoard(ctx,candidates,doc,defs,scale,plan.options,frame.pours,viewport,plan.lod,frame.animDoc);
        if(!area)orderUsed=boardOrder.last;
      }
      else{
        if(!area){lodUsed=false;orderUsed=null;}
        opts={...opts,imageViewport:viewport,masked:maskedIds(doc,defs)};
        if(!opts.notesDeferred && globalThis.WaffleMarkup && doc.kind==="schematic"){
          opts={...opts,leaderDrawn:true,noteIndexes:new Map(),drawnGestures:new Set(),notesPolicy:WaffleMarkup.policy(doc,opts),notesDark:WaffleMarkup.darkPaper(opts)};
          WaffleMarkup.drawLeaders(ctx,doc,defs,opts,viewport);
        }
        const bands=!!opts.wireColors?.size;
        if(bands)candidates=query(doc,defs,expand(viewport,WIRE_BAND),undefined,false,opts?.project);
        const levels=[[],[],[],[],[],[]];
        for(const i of candidates)if(visible(i,opts.hidden)&&!opts.hide?.has(i))levels[drawingOrder(i)].push(i);
        for(const level of levels){
          let next=bands?0:-1;
          for(let k=0;k<level.length;k++){
            if(k===next)next=drawWireBands(ctx,level,k,doc,opts);
            drawSheetItem(ctx,level[k],doc,defs,scale,opts,false);
          }
        }
      }
      // During a physical move, the copper graph is unsettled. Recompute once the
      // move commits; panning, zooming and highlighting reuse the same graph.
      // Board Planning mode (key 1): regions as tinted areas, bend lines dashed with labels.
      if(pcb&&globalThis.WaffleStackup?.isPlanning?.()&&globalThis.WaffleRigidFlex)WaffleRigidFlex.drawPlanning(ctx,doc,{scale,dpr,worldToScreen,selected:opts.planning?.selected},defs,page()?.units?.());
      if(doc.kind==="pcb" && opts.showUnrouted && !opts.transientGeometry && hasAirwireSource(sync(doc,defs,opts?.project))){F&&F.under(I,doc,opts,candidates.length);drawAirwires(doc,defs,viewport,opts.highlight,substrate,opts.netColors,opts?.project);}
      return candidates.length;
    }
    // Everything above the board layer: router preview, tools, overlays, marquee and measure.
    // Net names on the current layer's tracks and pours (pcb-net-labels.js), placed for this camera.
    let netLabels=[];
    function paintNetLabels(doc,defs,opts,artwork,frame){
      netLabels=[];
      const N=globalThis.WafflePCBNetLabels;
      if(!N || opts.print || opts.static || opts.transientGeometry)return;
      const layer=N.visibleLayer(PCB,opts);
      if(!layer)return;
      const view=artworkViewport(null),pours=(frame||pourFrame(doc,defs,opts)).pours;
      const scene=sync(doc,defs,opts?.project);
      const reusable=artwork && scene.doc===doc && artwork.rev===scene.rev &&
        view.every((edge,i)=>edge===artwork.viewport[i]);
      const {maxWidth,tracks}=N.trackCandidates(scene,layer,scale,view,reusable&&artwork.rawItems);
      if(!maxWidth && !pours?.some(r=>r?.layer===layer&&r.net))return;
      let items=reusable?artwork.rawItems:null, parts;
      const part = i => i.kind==="part";
      const candidates=()=>items??=query(doc,defs,view,i=>pours?.length && part(i) || N.trackInput(i,layer,scale),true,scene.project);
      const partBoxes=items=>{
        const out=[];
        for(const i of items){
          if(i.kind!=="part")continue;
          const b=(cache?.doc===doc && cache.project===scene.project && cache.boxes.get(i)) || objectBox(i,doc,defs,scene.project,scene.paramVersion);
          if(!b)continue;
          const points=rotation?boxCorners(b):[[b[0],b[1]],[b[2],b[3]]];
          out.push(A.bounds(points.map(worldToScreen)));
        }
        return out;
      };
      netLabels=N.place({items:maxWidth?(items??tracks??candidates()):[],pours,scale,width,height,toScreen:worldToScreen,view,PCB,opts,maxWidth,
        trackInk:i=>chosen(i,opts)||opts.highlight&&i.net===opts.highlight?PCB.system.selection:netInk(i,opts)||PCB.ink(layer,i,opts,false),
        pourInk:r=>PCB.ink(r.layer,r,opts,!!opts.highlight&&opts.highlight===r.net),
        obstaclesFor:box=>{
          // Reuse the artwork query when present. For unrotated, retained frames, only a
          // part whose world box reaches this label can block it. A rotated screen bounding
          // box can overlap even outside its inverse transform, so keep the full view there.
          if(items)return parts??=partBoxes(items);
          if(rotation || !globalThis.WaffleSpatial || cache?.preparation)return parts??=partBoxes(query(doc,defs,view,part,true,scene.project));
          return partBoxes(query(doc,defs,worldViewport(box),part,true,scene.project));
        }},layer);
      N.draw(ctx,netLabels,dpr,monoFont);
    }
    function paintTop(doc,defs,opts,area,pcb,substrate,damageRects=undefined,artwork=null,frame){
      if(pcb)paintNetLabels(doc,defs,opts,artwork,frame);
      if(pcb&&opts.routePreview)drawRoutePreview(opts.routePreview,opts.pointer);
      // Via fencing preview (WaffleViaFence): fence paths, vias to place and skipped spots in red.
      if(pcb&&opts.viaFence&&globalThis.WaffleViaFence)WaffleViaFence.draw(ctx,opts.viaFence,{scale,dpr,worldToScreen,copper});
      if(opts.guides&&globalThis.WaffleGuides)WaffleGuides.draw(ctx,opts.guides,{scale,dpr,worldToScreen});
      // A part's text field under the pointer, selected or moving, and its owner (sch-fields.js).
      if(opts.fieldFocus&&!pcb&&globalThis.WaffleSchFields)WaffleSchFields.drawFocus(ctx,doc,defs,opts.fieldFocus,{scale,select:SCH?.select||color.select,project:ownerProject(doc,opts?.project),projectParameters:opts.titleBlockParameters});
      // Caller overlays in world coordinates (DRC markers from drc-view.js).
      if(opts.overlay)for(const f of opts.overlay){try{f(ctx,{canvas,scale,dpr,worldToScreen,worldViewport,selectable,options:opts,copper,width,height,area,damageRects});}catch(e){globalThis.console?.error?.(e);}}
      if(pcb&&globalThis.WaffleRouteFeel)WaffleRouteFeel.paint(ctx,opts,{scale,dpr,worldToScreen,copper,system:PCB.system});
      if(opts.route?.length){
        ctx.save();
        drawPath(ctx,opts.route);
        ctx.strokeStyle=doc.kind==="pcb" ? copper(opts.layer || "Top") : SCH?.wire||color.wire;
        ctx.lineWidth=Math.max(1.4/scale,doc.kind==="pcb" ? opts.width || .25 : .22);
        if(doc.kind==="pcb")ctx.globalAlpha=.85;else ctx.setLineDash([5/scale,3/scale]);
        ctx.stroke();ctx.restore();
      }
      if(opts.block?.points){
        ctx.save();drawPath(ctx,opts.block.points,true);ctx.fillStyle="rgba(111,172,150,.15)";ctx.fill();
        ctx.strokeStyle=substrate?color.lightSelect:color.select;ctx.lineWidth=1.4/scale;ctx.setLineDash([5/scale,3/scale]);ctx.stroke();ctx.restore();
      }
      if(opts.ghost){
        ctx.save();ctx.globalAlpha=.65;
        drawLoose(ctx,[opts.ghost],doc,defs,scale,opts);
        ctx.restore();
      }
      if(opts.snapAt) {
        circle(ctx,opts.snapAt[0],opts.snapAt[1],5/scale);ctx.strokeStyle=pcb?PCB.system.selection:substrate?color.lightSelect:color.select;
        ctx.lineWidth=1.3/scale;ctx.stroke();
      }
      if(opts.paste && opts.pasteAt){
        const paste=opts.paste;
        ctx.save();ctx.translate(opts.pasteAt[0],opts.pasteAt[1]);ctx.globalAlpha=.68;
        if(paste.items.length<=120)drawLoose(ctx,paste.items,doc,paste.defs,scale,opts);
        else if(pcb)boardSelectionBox(ctx,paste.bounds,scale);
        else selectionBox(ctx,paste.bounds,scale,!!substrate);
        ctx.restore();
      }
      if(opts.marquee){
        marquee(ctx,opts.marquee,pcb?PCB.system.marquee:SCH.marquee,dpr);
      }
      if(opts.measure){
        const {a,b,text}=opts.measure,start=worldToScreen(a),finish=worldToScreen(b),dark=doc.kind==="pcb";
        ctx.save();ctx.setTransform(dpr,0,0,dpr,0,0);ctx.lineWidth=1.4;ctx.strokeStyle=dark?"#b3fff0":"#405e72";
        ctx.setLineDash([5,3]);drawPath(ctx,[start,finish]);ctx.stroke();ctx.setLineDash([]);
        for(const [x,y] of [start,finish]){ctx.beginPath();ctx.moveTo(x-4,y);ctx.lineTo(x+4,y);ctx.moveTo(x,y-4);ctx.lineTo(x,y+4);ctx.stroke();}
        ctx.font="500 11px "+monoFont;ctx.textAlign="left";ctx.textBaseline="middle";
        const labelWidth=Math.min(width-8,ctx.measureText(text).width+12);
        const x=bounded((start[0]+finish[0]-labelWidth)/2,4,Math.max(4,width-labelWidth-4)),y=bounded((start[1]+finish[1])/2-20,3,height-22);
        ctx.fillStyle=dark?"#22292d":"#fffcf4";ctx.fillRect(x,y,labelWidth,19);
        ctx.fillStyle=dark?"#d7fff7":"#344b5d";ctx.fillText(text,x+6,y+10,labelWidth-10);ctx.restore();
      }
      // Altium shows no scale bar; callers may still ask for one.
      if(doc.kind==="pcb" && opts.scaleBar)scaleBar();
      if(area)ctx.restore();
    }
    function hit(doc,defs,p,opts={}){return rankHits(doc,defs,p,opts,0);}
    function hits(doc,defs,p,opts={},limit=8){return limit>0?rankHits(doc,defs,p,opts,limit):[];}
    // One spatial query. Limit one keeps the scalar best; a longer stack ranks that same walk.
    const NO_OPENINGS=Object.freeze([]);
    function rankHits(doc,defs,p,opts,limit){
      const explicit=opts?.project;
      const proj=viewProject(doc,explicit);
      if(doc.kind==="panel" && globalThis.WafflePanel)[doc,defs]=projectedPanel(doc,defs,proj);
      finishOpeningOverview(doc);
      const tol=5/scale,kinds=opts.kinds?new Set(opts.kinds):null,scalar=limit===0; // kinds: only these item kinds (track tools)
      const area=expand([p[0],p[1],p[0],p[1]],tol);
      // hopPath can paint up to 0.7 mm above the indexed horizontal wire.
      if(doc.kind==="schematic" && doc.hopOvers)area[3]+=.7;
      const nearby=query(doc,defs,area,undefined,true,proj);
      const paramVersion=cache?.doc===doc && cache.project===proj?cache.paramVersion:null;
      const hitOpts=opts?.project!==undefined ? opts : {...opts,project:proj};
      const judgeOpts=paramVersion!=null?{...hitOpts,paramVersion}:hitOpts;
      // Single and dim modes are about the active layer: its objects win over a footprint pad there.
      const partPriority=opts.layerMode==="single"||opts.layerMode==="dim"?1.5:2;
      // As in Altium, the current layer also picks the board side. A part on the other side goes before
      // every hit except a current-side part and a primitive on the current layer or Multi (so the other
      // side's own silk, mask or paste never takes a click from it); its body ranks below the current
      // side's bodies. It is kept apart because primitives rank by paint order, where current copper sits
      // below silk, so no single priority could place it.
      const current=opts.layer||"Top",side=layerSide(current,flipped);
      // One object judged: its distance and rank where it is hit (distance > tol: not hit), whether it is
      // a part of the other side (other) and whether it is a hit on the current layer or Multi (strong).
      const J={distance:Infinity,priority:-1,other:false,strong:false};
      const regions=doc.kind==="pcb"?PCB.paintRegions(doc):null;
      function judge(i){
        let distance=Infinity,priority=-1,hitLayer=null,ownLayer=null,other=false;
        if(doc.kind==="pcb"){
          if(boardVisible(i,opts,regions)){
            bodyHit=false;
            distance=hitDistance(i,p,defs,doc,tol,scale,judgeOpts);
            if(distance<=tol){
              const near=i.kind==="part"&&(i.layer==="Bottom"?"Bottom":"Top")===side;
              other=i.kind==="part"&&!near&&!bodyHit;
              hitLayer=ownLayer=i.kind==="part"?null:boardLayer(i);
              priority=i.kind==="part"?bodyHit?(near?-.5:-.75):partPriority:layerRank(hitLayer,opts,flipped)/101;
            }
          }
          if(!opts.contactOnly)for(const opening of PCB.traceOpenings(i,boardLayer(i))){
            if(!boardVisible(opening,opts))continue;
            const d=hitDistance(opening,p,defs,doc,tol,scale,judgeOpts),rank=layerRank(opening.layer,opts,flipped)/101;
            if(d<=tol && !other && (rank>priority || rank===priority && d<distance)){distance=d;priority=rank;hitLayer=opening.layer;}
          }
        }else{
          if(!visible(i,opts.hidden) || opts.hide?.has(i)){J.distance=Infinity;return J;}
          distance=hitDistance(i,p,defs,doc,tol,scale,judgeOpts);
          const entry=i.kind==="sheetsymbol"&&globalThis.WaffleSchObjects?.entryAt(i,p,tol);
          priority=entry?5:drawingOrder(i);
        }
        J.distance=distance;J.priority=priority;J.other=other;
        // A track hit through its mask or paste opening is still a hit on its own copper layer.
        J.strong=doc.kind==="pcb"&&(i.kind==="part"?priority>0:ownLayer===current||ownLayer==="Multi"||hitLayer===current||hitLayer==="Multi");
        return J;
      }
      // skip: ids already offered (touch cycling). only: what may be hit, such as what the selection filter lets through.
      const wanted=i=>!(kinds&&!kinds.has(i.kind)||opts.skip?.has(i.id))&&!(opts.contactOnly&&!canContact(i,null,opts,doc))&&(!opts.only||opts.only(i));
      // The best single hit on a board, judging the fewest objects: each object's best possible rank (its
      // layer's, or its openings') and least possible distance (to its box, less a pixel) are known before
      // it is judged, so the objects are judged best first and those that cannot beat the best found are
      // not judged. Equal rank and distance go to the object later in the list, as in the walk below. A part
      // of the other side is given only when no hit is on the current layer or Multi: when there is none and
      // a part or, with such a part found, any object was not judged, the walk below decides.
      if(scalar && doc.kind==="pcb" && nearby.length>1 && cache?.doc===doc){
        const boxes=cache.boxes,px=1/scale;
        const row=(i,n,upper,openings)=>{
          const part=i.kind==="part";
          const b=!i.dimension&&!openings.length&&(part||i.points||i.kind==="via"||i.kind==="pad")?boxes.get(i):null;
          // (Inside its box an object's distance can be as low as less half its width.)
          const away=b?Math.hypot(Math.max(b[0]-p[0],p[0]-b[2],0),Math.max(b[1]-p[1],p[1]-b[3],0)):0,low=away>0?away-px:-Infinity;
          return {i,n,upper,low};
        };
        const byRank=(a,b)=>b.upper-a.upper||a.low-b.low;
        let best=null,bestPriority=-1,bestDistance=Infinity,bestAt=-1,anyStrong=false,aside=null,asideDistance=Infinity,asideAt=-1,passed=false,passedPart=false;
        const walk=rows=>{
          for(const r of rows){
            if(r.upper<bestPriority||r.upper===bestPriority&&r.low>bestDistance){passed=true;passedPart||=r.i.kind==="part";continue;}
            const j=judge(r.i);
            if(j.distance>tol)continue;
            if(j.other){if(j.distance<asideDistance||j.distance===asideDistance&&r.n>asideAt){aside=r.i;asideDistance=j.distance;asideAt=r.n;}continue;}
            anyStrong||=j.strong;
            if(j.priority>bestPriority||j.priority===bestPriority&&(j.distance<bestDistance||j.distance===bestDistance&&r.n>bestAt)){best=r.i;bestPriority=j.priority;bestDistance=j.distance;bestAt=r.n;}
          }
        };
        // Where a part's rank is above every layer's, the parts come first in that order: when one is hit
        // there (on a pad or a shape, not its body), nothing else can be, and the rest are never ranked.
        const partsFirst=partPriority>PCB.topRank/101;
        if(partsFirst){
          const parts=[];
          for(let n=0;n<nearby.length;n++){const i=nearby[n];if(i.kind==="part"&&wanted(i))parts.push(row(i,n,partPriority,NO_OPENINGS));}
          parts.sort(byRank);walk(parts);
          if(bestPriority>PCB.topRank/101)return best;
        }
        const rows=[];
        for(let n=0;n<nearby.length;n++){
          const i=nearby[n];
          const part=i.kind==="part";
          if(part&&partsFirst||!wanted(i))continue;
          let upper=part?partPriority:boardVisible(i,opts,regions)?layerRank(boardLayer(i),opts,flipped)/101:-Infinity;
          const openings=part||opts.contactOnly?NO_OPENINGS:PCB.traceOpenings(i,boardLayer(i));
          for(const opening of openings)if(boardVisible(opening,opts))upper=Math.max(upper,layerRank(opening.layer,opts,flipped)/101);
          if(upper===-Infinity)continue;
          rows.push(row(i,n,upper,openings));
        }
        rows.sort(byRank);walk(rows);
        if(anyStrong||!(aside&&passed||passedPart))return aside&&!anyStrong?aside:best;
      }
      let best=null,bestPriority=-1,bestDistance=Infinity,anyStrong=false;const ranked=scalar?null:[];
      let aside=null,asideDistance=Infinity;const asides=scalar?null:[];
      for(let n=nearby.length-1;n>=0;n--){
        const i=nearby[n];
        if(!wanted(i))continue;
        const {distance,priority,other,strong}=judge(i);
        if(distance>tol)continue;
        if(other){
          if(scalar){if(distance<asideDistance){aside=i;asideDistance=distance;}}
          else asides.push({item:i,distance});
          continue;
        }
        anyStrong||=strong;
        if(scalar){
          if(priority>bestPriority||priority===bestPriority&&distance<bestDistance){best=i;bestPriority=priority;bestDistance=distance;}
        }else{
          let place=ranked.length;
          for(let k=0;k<place;k++){
            const other=ranked[k];
            if(priority>other.priority||priority===other.priority&&distance<other.distance){place=k;break;}
          }
          ranked.splice(place,0,{item:i,priority,distance,strong}); // cut at the end, after the asides go in
        }
      }
      // Asides go after every strong hit, which can rank below silk or mask in the all-layers mode.
      if(scalar)return aside&&!anyStrong?aside:best;
      if(asides.length){
        asides.sort((a,b)=>a.distance-b.distance);
        const last=ranked.findLastIndex(row=>row.strong);
        ranked.splice(anyStrong?(last<0?ranked.length:last+1):0,0,...asides);
      }
      return ranked.slice(0,limit).map(row=>row.item);
    }
    function snapPoint(doc,defs,p,opts={}) {
      finishOpeningOverview(doc);
      const sch=doc.kind==="schematic";
      const elecOn=!sch || doc.electricalGridOn!==false;
      const elecRange=sch && Number.isFinite(doc.electricalGrid) && doc.electricalGrid>0 ? doc.electricalGrid : null;
      let best=null,distance=elecRange!=null ? elecRange : 9/scale;
      function consider(q) {
        const d=gap(p,q);
        if(d<distance){best=q;distance=d;}
      }
      const nearby=elecOn ? query(doc,defs,expand([p[0],p[1],p[0],p[1]],distance),undefined,true,opts?.project) : [];
      if(elecOn)for(const i of nearby){
        if((doc.kind==="pcb"?!boardVisible(i,opts,PCB.paintRegions(doc)):!visible(i,opts.hidden)) || opts.hide?.has(i) || i.id===opts.exclude)continue;
        if(i.kind==="part"){
          const def=getDef(defs,i,doc),b=partBox(i,partGeom(def,doc.kind,i));
          if(p[0]<b[0]-distance || p[0]>b[2]+distance || p[1]<b[1]-distance || p[1]>b[3]+distance)continue;
          for(const pin of A.pins(i,def,doc.kind)) {
            if(!pin.hidden && (doc.kind!=="pcb" || canContact(pin,i,opts,doc)))consider(pin.at);
          }
        }else if(doc.kind==="pcb" && !canContact(i,null,opts,doc))continue;
        else if(i.kind==="wire" || i.kind==="track")i.points.forEach(consider);
        else if(["pad","via","junction","netlabel"].includes(i.kind))consider([i.x,i.y]);
        else if(globalThis.WaffleSchObjects?.KINDS.has(i.kind))WaffleSchObjects.hotspots(i).forEach(consider);
      }
      if(best)return best.slice();
      const step=opts.grid===false?0:A.snapStep(doc),q=p.map(v=>A.snap(v,step));
      const segTol=elecRange!=null ? elecRange : 5/scale;
      let edgeBest=null,edgeDist=segTol;
      // A junction dropped onto an existing segment must land on that segment; a schematic wire
      // aimed near a dynamic connector's body edge snaps cleanly onto that edge on any grid.
      if(elecOn)for(const i of nearby){
        if(!visible(i,opts.hidden) || opts.hide?.has(i) || i.id===opts.exclude)continue;
        if(["wire","track"].includes(i.kind)){
          if(doc.kind==="pcb" && !canContact(i,null,opts,doc))continue;
          for(let n=1;n<i.points.length;n++){
            const a=i.points[n-1],b=i.points[n],dx=b[0]-a[0],dy=b[1]-a[1],d2=dx*dx+dy*dy;
            if(!d2 || A.nearSegment(p,a,b)>segTol)continue;
            const t=bounded(((q[0]-a[0])*dx+(q[1]-a[1])*dy)/d2,0,1);
            consider([a[0]+dx*t,a[1]+dy*t]);
          }
        }else if(sch && opts.dynamicEdge!==false && i.kind==="part" && globalThis.WaffleDynamicSymbol){
          const hit=WaffleDynamicSymbol.snapEdge(i,getDef(defs,i,doc),p,{step,tolerance:edgeDist});
          if(hit && (!edgeBest || hit.distance<edgeDist)){edgeBest=hit.point;edgeDist=hit.distance;}
        }
      }
      return best || edgeBest || q;
    }
    function selectable(item,doc,opts,defs){
      const kind=doc.kind==="schematic" && globalThis.WaffleMarkup?.kind(item);
      if(kind && !WaffleMarkup.policy(doc,opts).hit({kind,id:item.id}))return false;
      if(doc.kind!=="pcb")return visible(item,opts.hidden) && !opts.hide?.has(item);
      const regions=PCB.paintRegions(doc);
      if(item.kind!=="part")return boardVisible(item,opts,regions) || PCB.traceOpenings(item,boardLayer(item)).some(o=>boardVisible(o,opts));
      if(!defs || (!opts.hidden?.size && opts.layerMode!=="single"))return true;
      const def=getDef(defs,item,doc);
      if(PCB.footprintLayers(item,def?.footprint).some(g=>PCB.visible(g.layer,null,opts) &&
          (g.shapes.length || g.pads.some(p=>PCB.visible(g.layer,PCB.shown(p,item,regions),opts)))))return true;
      for(const layer of PCB.partTextLayers(doc,item,def))if(PCB.visible(layer,item,opts))return true;
      return false;
    }
    // What lies inside b, a box of the board or a marquee ({from,to}).
    function enclosed(doc,defs,b,opts){
      finishOpeningOverview(doc);
      const onScreen=rotation&&b.from;
      if(b.from)b=A.bounds(onScreen?[b.from,b.to].map(worldToScreen):[b.from,b.to]);
      return query(doc,defs,onScreen?rotation.bounds(b,screenToWorld):b,undefined,true,opts?.project).filter(i=>{
        if(!selectable(i,doc,opts,defs))return false;
        const points=A.itemPoints(i,getDef(defs,i,doc),doc.kind),box=A.bounds(onScreen?points.map(worldToScreen):points);
        return box && box[0]>=b[0] && box[1]>=b[1] && box[2]<=b[2] && box[3]<=b[3];
      });
    }
    const camera=()=>({cx,cy,scale,referenceScale,flipped,...(rotation?{rotation:rotation.rad}:{})});
    function restoreCamera(saved){({cx,cy,scale,referenceScale}=saved);flipped=!!saved.flipped;setAngle(saved.rotation||0);}
    function onRepaint(fn){
      repaint=typeof fn==="function"?fn:null;
      if(!repaint){cancelOpeningOverview();cancelPreparation();cancelAirwires();waitForSave=false;heldPourDoc=null;}
    }
    function pausePaint(){
      if(idle){clearTimeout(idle);idle=0;}
      gesture=false;
      cancelOpeningOverview();cancelPreparation();cancelAirwires();
      for(const r of renderers)r.pause?.(I);
    }
    function dispose(){
      onRepaint(null);finishGesture();
      last=shown=connectivity=pourCache=null;setCache();
      globalThis.WaffleCanvasFast?.release(I);
      for(const r of renderers)r.release?.(I);
      resizeBacking(canvas,1,1);
    }
    const evictDocuments=docs=>{for(const r of renderers)r.evictDocuments?.(I,docs);};
    const composite=()=>{for(const r of renderers){const c=r.composite?.(I);if(c)return c;}return null;};
    const gpuDiagnostics=kind=>rendererFor(kind==="panel"?"pcb":kind)?.diagnosticState?.(I)??null;
    const canDeferPourLODRedraw=d=>rendererFor(d?.kind)?.canDeferPourLODRedraw?.(I,d)||false;
    return {camera,restoreCamera,rotate,selectable,enclosed,pourState,saveWritePending,render,fit,drawingBounds,internals:()=>I,onRepaint,pausePaint,dispose,evictDocuments,composite,gpuDiagnostics,canDeferPourLODRedraw,
      resized(rect){const r=rect||canvas.getBoundingClientRect();width=r.width;height=r.height;if(I.size)I.size={w:width,h:height};}, // a dock resized the canvas: map with the new size now, keeping the centre
      // Where the canvas lies in its stage, as its host measured it with the page laid out. The GPU board layer
      // is placed there without reading the layout in the paint. (A view no host measures reads it there.)
      placed(left,top){I.placedLeft=left;I.placedTop=top;},
      // The canvas's place in its stage and its size as its host last measured them (placed, resized), or null.
      measured(){return I.placedLeft==null?null:{left:I.placedLeft,top:I.placedTop,width,height};},
      moving(wheelEnd=false){gesture=wheelEnd?"wheel-end":true;},
      finishMoving(framePending){
        // Keep the last queued pose and leave unrelated queued artwork paints alone.
        if(gesture===true&&framePending)gesture="wheel-end";
        else if(!gesture&&!framePending){for(const r of renderers)r.finishMove?.(I);}
      },
      settle(){gesture=false;},screenToWorld,worldToScreen,worldViewport,zoom,zoomScale,hit,hits,snapPoint,query,invalidate,boardConnectivity,connections,readConnections,
      pan(dx,dy){if(rotation)[dx,dy]=rotation.vector(dx,dy,true);cx-=(flipped?-dx:dx)/scale;cy-=dy/scale;},scale:()=>scale,fitScale:()=>referenceScale,
      setFlipped(v){flipped=!!v;},flipped:()=>flipped,boardStep};
  }
  function preview(canvas,def,kind="schematic") {
    syncPaintGeometry();
    const g=A.geometries(def,kind);
    if(!g)return;
    const rect=canvas.getBoundingClientRect(),dpr=bounded(globalThis.devicePixelRatio || 1,1,4);
    const w=rect.width,h=rect.height;
    if(!w || !h)return;
    canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);
    const b=localBox(g),scale=bounded(Math.min(w*.77/Math.max(.2,b[2]-b[0]),h*.72/Math.max(.2,b[3]-b[1])),.001,40);
    const ctx=canvas.getContext("2d");
    ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,w,h);
    ctx.setTransform(scale*dpr,0,0,scale*dpr,(w/2-(b[0]+b[2])/2*scale)*dpr,(h/2-(b[1]+b[3])/2*scale)*dpr);
    ctx.lineCap="round";ctx.lineJoin="round";
    drawPart(ctx,{id:"preview",x:0,y:0,angle:0,ref:""},def,kind,scale,{},false,true);
  }
  // Canonical static/offscreen render options for PCB/panel and schematic documents.
  function staticOptions(doc,project,overrides){
    const board=doc?.kind==="pcb" || doc?.kind==="panel";
    return {
      ...(project!==undefined?{project}:null),
      grid:false,hidden:new Set(),selectedIds:new Set(),
      ...(board?{origin:false,showUnrouted:false,layer:"Top",layerMode:"all"}:null), // i18n-ignore: layer name
      static:true,noReuse:true,
      ...overrides
    };
  }
  // Cropped schematic previews share the editor's exact artwork and culling bounds.
  const schematicArtwork = {box:objectBox, order:drawingOrder, draw:drawSheetItem, masked:maskedIds, prepare:syncPaintGeometry};
  WaffleKernelHost.provide("routingLayers", routingLayers);
  return {create,registerRenderer,unregisterRenderer,rendererFor,renderers:()=>renderers,preview,staticOptions,resizeBacking,webKitGTK,referencePositions,partBox,partTextDistance,boardText,partVectorText,itemVectorText,monoFont,lightInk:light,schematicArtwork,drawLoose,artBounds,needsBoardBatches,canContact,routingLayers,tint,eachGridLine,contentPrint:snapshot,edited(libraryPossible=true){
    editEpoch++;
    if(libraryPossible && globalThis.WaffleJournal?.unrecorded?.())pendingGeometry++;
  }};
})();
