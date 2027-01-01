"use strict";
// EAGLE XML 6+ design exchange. Rebuild electrical and geometric records from the
// selected project, using linked originals only for independently safe source data.
if (!globalThis.WaffleFlexTransfer && typeof require === "function") require("../pcb-stackup/flex-transfer.js");
globalThis.WaffleEagleExport = (() => {
  const A = Waffle, libraryName = "Waffle";
  const n = (value, fallback = 0) => String(+(Number.isFinite(value) ? value : fallback).toFixed(6));
  const rotation = (angle, mirror = false) => (mirror ? "MR" : "R") + n(((angle % 360) + 360) % 360);
  const pos = (x, y) => ({x:n(x),y:n(-y)});
  const esc = value => String(value).replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu,"�")
    .replace(/[&<>"'\t\r]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;","\t":"&#9;","\r":"&#13;"})[c]);
  const el = (name,attrs = {},children = []) => ({name,attrs,children});
  function xml({name,attrs,children},depth = 0) {
    const indent = "  ".repeat(depth);
    const head = indent+"<"+name+Object.entries(attrs).filter(([,v])=>v != null).map(([k,v])=>" "+k+'="'+esc(v).replace(/\n/g,"&#10;")+'"').join("");
    if (!children.length) return head+"/>\n";
    if (typeof children[0] === "string") return head+">"+esc(children[0])+"</"+name+">\n";
    return head+">\n"+children.map(child=>xml(child,depth+1)).join("")+indent+"</"+name+">\n";
  }
  const get = (node, name) => node?.children.find(child=>child.name === name);
  const list = (node,name) => node?.children.filter(child=>child.name === name) || [];
  const body = (node, ...names) => names.reduce(get,node);
  const container = (name, children) => el(name,{},children);
  const xy = p => Array.isArray(p) ? p : [p.x,p.y];
  const pt = p => pos(...xy(p));
  const near = (a,b) => Math.hypot(a[0]-b[0],a[1]-b[1]) < 1e-6;
  const positive = (v,d) => Number.isFinite(v) && v > 0 ? v : d;
  const SLOT = "EAGLE drills are round: the slot was written as a hole of its width.";
  const fileStem = name => (String(name || "Waffle").split(/[\\/]/).pop().replace(/\.(sch|brd)$/i,"")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g,"-").replace(/[. ]+$/,"").trim() || "Waffle");
  // EAGLE names hold no blanks; a slash is allowed (rcl.lbr's R-EU_0207/10, pin SQW/OUT).
  const token = (name,fallback) => (String(name || "").trim().replace(/[\s\u0000-\u001f\\]/g,"_").slice(0,120) || fallback);
  // Parameters as EAGLE attributes (a device's technology, a part's own); NAME, VALUE, PART and GATE are EAGLE's placeholders.
  const parameterRows = parameters => Object.entries(parameters || {}).filter(([key,value])=>key.trim() && !/^\s*(NAME|VALUE|PART|GATE)\s*$/i.test(key) &&
    (typeof value === "string" || typeof value === "number")).map(([key,value])=>el("attribute",{name:token(key,"ATTRIBUTE"),value:String(value)}));
  // A name taken again gets a numbered suffix; pins use EAGLE's "@" (GND@2 shows and joins as GND).
  function names(separator = "_") {
    const used = new Set();
    return (value, fallback) => {
      const stem = token(value,fallback);
      let name = stem;
      for (let i = 2; used.has(name.toUpperCase()); i++) name = stem + separator + i;
      used.add(name.toUpperCase());
      return name;
    };
  }
  const src = (doc,item) => ({file:doc.sourceName || doc.name || "Untitled",object:item?.id || doc.id});
  const say = (sink,doc,item,status,reason,kind = item?.kind || (doc.kind === "pcb" ? "PCB document" : "Schematic document")) =>
    sink.add(kind,status,src(doc,item),reason);
  // EAGLE's stop="no": a through pad has one for both sides, an SMD's opening is on its own side (the footprint frame; a mirrored part flips both).
  const tented = pad => pad.mask === false || (pad.drill > 0 ? pad.tent?.top === true && pad.tent?.bottom === true : pad.tent?.[pad.layer === "Bottom" ? "bottom" : "top"] === true);
  // EAGLE's design rules open the mask and the paste of pads and vias by one frame each, {mask, paste} in mm, and open no other copper.
  // A via is written tented unless it says that it is open on both sides.
  const sayOpening = (sink,doc,id,o,frames = null) => {
    const differs = (own,frame) => Number.isFinite(own) && Math.abs(own-frame) > 1e-4, via = o.kind === "via", both = side => o.tent?.top === side && o.tent?.bottom === side;
    const lost = !frames ? globalThis.WafflePCBAppearance.traceOpenings(o,o.layer).length > 0 :
      (via ? Number.isFinite(o.maskExpansion) && !both(true) && (differs(o.maskExpansion,frames.mask) || !both(false)) : differs(o.maskExpansion,frames.mask) && !tented(o)) ||
      differs(o.pasteExpansion,frames.paste) && !(via || o.drill > 0 || o.paste === false || o.noPaste === true);
    if (sink && frames && !via && o.drill > 0 && o.mask !== false && (o.tent?.top === true) !== (o.tent?.bottom === true))
      say(sink,doc,{id},"approximated","EAGLE covers a through pad with solder mask on both sides or on neither. A pad covered on one side is written open on both.","Mask or paste opening");
    if (sink && lost)
      say(sink,doc,{id},"dropped","EAGLE makes the mask and paste openings of copper with its design rules. The opening that an object sets for itself is not written.","Mask or paste opening");
  };
  const described = text => text ? [el("description",{},[String(text)])] : [];
  // The importer's layer table and lengths (import-eagle.js), read when the first file is written: each
  // Waffle layer goes on the first of these EAGLE layers that reads back as it.
  let shared;
  const tables = () => shared ||= {names:WaffleEagleImport.layers.TECH,swaps:WaffleEagleImport.layers.SWAP,
    tech:{...Object.fromEntries([21,22,29,30,31,32,48,51,52,39,40,35,36,41].map(number=>[WaffleEagleImport.layers.TECH[number],number])),"Edge.Cuts":20}};
  const swapped = l => tables().swaps[l] || l, length = v => WaffleEagleImport.length(v);
  const palette = {1:"Top",16:"Bottom",17:"Pads",18:"Vias",19:"Unrouted",20:"Dimension",21:"tPlace",22:"bPlace",
    25:"tNames",26:"bNames",27:"tValues",28:"bValues",29:"tStop",30:"bStop",31:"tCream",32:"bCream",35:"tGlue",36:"bGlue",
    39:"tKeepout",40:"bKeepout",41:"tRestrict",42:"bRestrict",43:"vRestrict",44:"Drills",45:"Holes",46:"Milling",47:"Measures",
    48:"Document",49:"Reference",51:"tDocu",52:"bDocu",91:"Nets",92:"Busses",93:"Pins",94:"Symbols",95:"Names",
    96:"Values",97:"Info",98:"Guide"};
  function copper(layer) {
    if (layer === "Top") return 1;
    if (layer === "Bottom") return 16;
    const inner = /^Inner (\d+)$/.exec(layer || "");
    return inner && +inner[1] >= 1 && +inner[1] <= 14 ? +inner[1] + 1 : null;
  }
  // EAGLE's own layers end at 98; from 100 they are the designer's, which take the mechanical layers EAGLE has none for
  // (`spare`: WaffleImportFormats.spareLayers, one for a board and its schematic).
  const OWN_LAYERS = Array.from({length:100},(_,i)=>100+i);
  const layerNumber = (layer,spare) => copper(layer) || tables().tech[layer] || spare?.number(layer) || null;
  const wire = (a,b,width,layer,curve) => el("wire",{x1:n(a[0]),y1:n(-a[1]),x2:n(b[0]),y2:n(-b[1]),
    width:n(width),layer,curve:curve == null ? undefined : n(curve)});
  function wires(raw,width,layer,map = xy,closed = false) {
    const points = (raw || []).map(map), result = [];
    for (let i=1;i<points.length;i++) result.push(wire(points[i-1],points[i],width,layer));
    if (closed && points.length > 2 && !near(points[0],points.at(-1))) result.push(wire(points.at(-1),points[0],width,layer));
    return result;
  }
  function polygon(raw, attrs, map = xy) {
    const points = (raw || []).map(map);
    if (points.length > 2 && near(points[0],points.at(-1))) points.pop();
    return points.length >= 3 ? el("polygon",attrs,points.map(point=>el("vertex",pt(point)))) : null;
  }
  // Waffle's stroke font is EAGLE's vector font, whose stroke is a ratio of the size.
  const ALIGN = {"middle-left":"center-left","middle-right":"center-right"};
  function textStyle(item, size) {
    const anchor = typeof item.justify === "string" && item.justify !== "bottom-left" ? ALIGN[item.justify] || item.justify : undefined;
    // A text with no stroke of its own stays in EAGLE's proportional font, as Waffle reads one.
    const stroke = item.width > 0 && (!item.font || item.font === "stroke");
    return {font:stroke ? "vector" : undefined,ratio:stroke ? n(Math.min(31,Math.max(0,Math.round(item.width/size*100)))) : undefined,align:anchor,
      distance:item.lineSpacing > 1 ? n(Math.round((item.lineSpacing-1)*100)) : undefined};
  }
  // A mirrored text turns the other way in Waffle (its glyphs are reflected before it turns); an
  // EAGLE text that may read upside down carries the spin flag.
  const textRotation = (item, angle, mirrored) => (item.upright === false ? "S" : "")+rotation(mirrored ? -angle : angle,mirrored);
  function text(item, layer, map = xy, angle = -(item.angle || 0), mirrored = false, styled = false) {
    const size = positive(item.size,1.27);
    return el("text",{...pt(map([item.x,item.y])),size:n(size),layer,...(styled ? textStyle(item,size) : {}),
      rot:styled ? textRotation(item,angle,mirrored) : rotation(angle)},[String(item.text ?? "")]);
  }
  // flip: the element is mirrored onto the bottom side in EAGLE, so a text's mirror flag turns over too.
  // board: a PCB text, which has a stroke and an anchor; schematic text keeps its plain record.
  const mirroredText = item => typeof item.mirrored === "boolean" ? item.mirrored : /^Bottom/.test(item.layer || "");
  function art(item,layer,map = xy,angleFactor = -1,flip = false,board = false) {
    if (!layer) return [];
    if (item.kind === "label" || item.kind === "text") {
      if (item.text == null) return [];
      if (!board) return [text(item,layer,map,angleFactor*(item.angle || 0))];
      return [text(item,layer,map,angleFactor*(item.angle || 0),mirroredText(item) !== flip,true)];
    }
    if (item.kind === "circle" && item.r > 0) {
      const center = pt(map([item.x,item.y]));
      return [el("circle",{...center,radius:n(item.r),width:n(item.fill ? 0 : item.width ?? .1524),layer})];
    }
    const points = item.points;
    if (!points?.length) return [];
    if (item.fill) {
      // A filled circle stays a <circle width="0"> (never a <polygon>, which re-imports as a copper pour).
      const ring = circle(points.map(map),item.closed);
      if (ring) return [el("circle",{...pt(ring.c),radius:n(ring.r),width:"0",layer})];
      // An outline-free rectangle (axis-aligned or rotated) is EAGLE's solid rectangle: a polygon on copper is a pour.
      // A keepout stays the polygon EAGLE draws on its restrict layers.
      const box = !(item.width > 0) && !item.keepout && item.layer !== "Keepout" && rectangle(points.map(map));
      if (box) return [el("rectangle",{...box,layer})];
      const p = polygon(points,{width:n(item.width ?? 0),layer},map);
      return p ? [p] : [];
    }
    // A circular arc is one curved wire, as a track is; map may mirror it, which turns it the other way.
    const arc = !item.closed && A.pathArc(item), sweep = arc && A.arcSweep(arc);
    if (arc && Math.abs(sweep) < 359.999)
      return [wire(map(points[0]),map(points.at(-1)),item.width ?? .1524,layer,mirrors(map) ? -sweep : sweep)];
    const ring = circle(points.map(map),item.closed);
    if (ring) return [el("circle",{...pt(ring.c),radius:n(ring.r),width:n(item.width ?? .1524),layer})];
    return wires(points,item.width ?? .1524,layer,map,item.closed);
  }
  // A closed path that the importer sampled from an EAGLE circle (within its 0.005 mm chord tolerance):
  // its centre and radius, or null. A drawn polygon, even a regular one, has longer edges.
  function circle(raw,closed) {
    const p = raw.map(xy);
    if (p.length > 2 && near(p[0],p.at(-1))) p.pop(); else if (!closed) return null;
    if (p.length < 8) return null;
    const c = [p.reduce((s,q)=>s+q[0],0)/p.length,p.reduce((s,q)=>s+q[1],0)/p.length], r = Math.hypot(p[0][0]-c[0],p[0][1]-c[1]);
    const chord = (a,b) => Math.hypot(a[0]-b[0],a[1]-b[1])/2;
    return r > 0 && p.every((q,i)=>Math.abs(Math.hypot(q[0]-c[0],q[1]-c[1])-r) < 1e-4 &&
      r-Math.sqrt(Math.max(0,r*r-chord(q,p[(i+1)%p.length])**2)) < .006) ? {c,r} : null;
  }
  function mirrors(map) {
    const o = map([0,0]), a = map([1,0]), b = map([0,1]);
    return (a[0]-o[0])*(b[1]-o[1])-(a[1]-o[1])*(b[0]-o[0]) < 0;
  }
  // An axis-aligned or rotated rectangle (four corners, the closing point optional) as EAGLE's x1 y1 x2 y2 [rot], or null.
  function rectangle(raw) {
    const p = raw.map(xy);
    if (p.length === 5 && near(p[0],p[4])) p.pop();
    if (p.length !== 4) return null;
    const xs = new Set(p.map(q=>n(q[0]))), ys = new Set(p.map(q=>n(q[1])));
    const square = p.every((q,i)=>(n(q[0]) === n(p[(i+1)%4][0])) !== (n(q[1]) === n(p[(i+1)%4][1])));
    if (square && xs.size === 2 && ys.size === 2) return {x1:n(p[0][0]),y1:n(-p[0][1]),x2:n(p[2][0]),y2:n(-p[2][1])};
    const e1 = [p[1][0]-p[0][0],p[1][1]-p[0][1]], e2 = [p[2][0]-p[1][0],p[2][1]-p[1][1]];
    const e3 = [p[3][0]-p[2][0],p[3][1]-p[2][1]], e4 = [p[0][0]-p[3][0],p[0][1]-p[3][1]];
    const l1 = Math.hypot(...e1), l2 = Math.hypot(...e2);
    const cosTol = Math.max(1e-4, 4e-4 / Math.min(l1, l2));
    if (!(l1 > 1e-6 && l2 > 1e-6) || Math.abs(e1[0]*e2[0]+e1[1]*e2[1])/(l1*l2) > cosTol ||
      Math.hypot(e1[0]+e3[0],e1[1]+e3[1]) > 1e-3 || Math.hypot(e2[0]+e4[0],e2[1]+e4[1]) > 1e-3) return null;
    const cx = (p[0][0]+p[2][0])/2, cy = -(p[0][1]+p[2][1])/2;
    let deg = Math.atan2(-e1[1],e1[0])*180/Math.PI;
    deg = ((deg % 180) + 180) % 180;
    return {x1:n(cx-l1/2),y1:n(cy-l2/2),x2:n(cx+l1/2),y2:n(cy+l2/2),...(deg > 1e-5 && 180 - deg > 1e-5 ? {rot:rotation(deg)} : {})};
  }
  function drawings(content, layers, grid, original, own) {
    const used = new Set(layers);
    function collect(row) {
      if (typeof row === "string") return;
      const number = Number(row.attrs.layer);
      if (Number.isInteger(number) && number > 0 && number < 256) used.add(number);
      for (const child of row.children) collect(child);
    }
    collect(content);
    const defined = new Map([...used].sort((a,b)=>a-b).map(number=>[number,el("layer",{
      number,name:own.get(number) || palette[number] || "Route"+number,color:number === 1 ? 4 : number === 16 ? 1 : number === 91 ? 2 : 7,
      fill:1,visible:"yes",active:"yes"})]));
    const ownByName = new Map([...own].map(([num,name])=>[name,num]));
    for (const row of list(get(original,"layers"),"layer")) {
      const origNum = +row.attrs.number;
      const number = origNum >= 100 ? ownByName.get(row.attrs.name) : origNum;
      if (number == null || !defined.has(number) || number > 1 && number < 16) continue;
      for (const key of ["color","fill"])
        if (/^\d+$/.test(row.attrs[key] || "") && +row.attrs[key] < 256) defined.get(number).attrs[key] = row.attrs[key];
      for (const key of ["visible","active"])
        if (/^(yes|no)$/.test(row.attrs[key] || "")) defined.get(number).attrs[key] = row.attrs[key];
    }
    const settings = list(get(original,"settings"),"setting").map(row=>el("setting",{
      alwaysvectorfont:/^(yes|no)$/.test(row.attrs.alwaysvectorfont) ? row.attrs.alwaysvectorfont : undefined,
      verticaltext:/^(up|down)$/.test(row.attrs.verticaltext) ? row.attrs.verticaltext : undefined,
    })).filter(row=>Object.values(row.attrs).some(v=>v != null));
    return '<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE eagle SYSTEM "eagle.dtd">\n'+xml(el("eagle",{version:"7.7.0"},[
      container("drawing",[container("settings",settings),el("grid",{distance:n(positive(grid,.25)),unitdist:"mm",unit:"mm",
        style:"lines",multiple:1,display:"no",altdistance:n(positive(grid,.25)/2),altunitdist:"mm",altunit:"mm"}),
        container("layers",[...defined.values()]),content])
    ]));
  }
  const padLayer = (pad,bottom,mapCopper = copper) => {
    const l = pad.layer == null ? (bottom ? 16 : 1) : mapCopper(pad.layer);
    return bottom && l ? swapped(l) : l;
  };
  // Keep-outs: tRestrict and bRestrict keep everything off one side (as the import reads them),
  // vRestrict keeps vias off the board. What the keep-out blocks is the model's (Waffle.keepoutBlocks).
  // {layers, exact}: exact when the EAGLE layers block what the keep-out blocks; null for a non-keep-out.
  const COPPER_KINDS = ["track","copper","smdPad","throughPad"];
  function restrictLayers(item) {
    if (item.layer !== "Keepout" && item.keepout !== true) return null;
    const side = item.layer === "Top" ? 41 : item.layer === "Bottom" ? 42 : 0;
    const blocks = kind => A.keepoutBlocks(item,kind), copper = COPPER_KINDS.filter(blocks).length, via = blocks("via");
    if (item.layer !== "Keepout") {
      if (!side) return {layers:[],exact:false};
      if (copper) return {layers:[side],exact:copper === COPPER_KINDS.length && via};
      return {layers:via ? [43] : [],exact:false};
    }
    // vRestrict alone is exactly a via-only Keep-Out area; copper restrictions reach the outer layers only.
    return {layers:[...(copper ? [41,42] : []),...(via ? [43] : [])],exact:!copper || copper === COPPER_KINDS.length};
  }
  const RESTRICT = "EAGLE's restrict layers keep everything off one side (tRestrict, bRestrict) or vias off every layer (vRestrict): this keep-out's restrictions are written as the nearest of them.";
  // Detects an offset through-hole oval pad whose Top land centre sits (longW - longH)/2 from the drill along its axis.
  function offsetPadInfo(pad, signX = 1, angleFactor = -1) {
    if (!(pad.drill > 0) || pad.plated === false || pad.shape !== "oval" || pad.stackMode !== "tmb" || !pad.padStack?.Top) return null;
    const top = pad.padStack.Top, w = positive(top.w ?? pad.w, 0), h = positive(top.h ?? pad.h, 0);
    const longW = Math.max(w, h), longH = Math.min(w, h), shift = (longW - longH) / 2;
    if (!(shift > 1e-4)) return null;
    const edx = signX * ((top.x ?? pad.x) - pad.x), edy = -((top.y ?? pad.y) - pad.y), dist = Math.hypot(edx, edy);
    if (Math.abs(dist - shift) > 2e-3) return null;
    const eAngle = angleFactor * ((pad.angle || 0) + (h > w ? 90 : 0)), rad = eAngle * Math.PI / 180;
    const dot = (edx * Math.cos(rad) + edy * Math.sin(rad)) / dist;
    if (Math.abs(Math.abs(dot) - 1) > 2e-3) return null;
    return {ratio: Math.round(longW / longH * 1e4) / 1e4, flip180: dot < 0};
  }
  // elongation: {long, offset} length-to-width ratios for EAGLE long and offset pads (100 % by default).
  // lands: landRules for the board (the diameter each through pad is written with, and whether its stack is kept).
  // frames: openingFrames of the board.
  // placeholders: the package carries EAGLE's >NAME and >VALUE texts, which label an element that has no
  // NAME or VALUE attribute of its own (a part with no board labels of its own: the generic placement).
  function packageGeometry(def,name,bottom,mirror,doc,sink,elongation = {long:2,offset:2},lands = null,frames = EAGLE_FRAMES,placeholders = true,spare = null,mapCopper = copper,mapLayer = layerNumber) {
    const longRatio = typeof elongation === "number" ? elongation : elongation.long ?? 2;
    const offsetRatio = typeof elongation === "number" ? 2 : elongation.offset ?? 2;
    const footprint = def.footprint, signX = bottom === mirror ? 1 : -1, angleFactor = bottom === mirror ? -1 : 1;
    const padNames = new Map(), reservePad = names();
    const transform = p => [xy(p)[0]*signX,xy(p)[1]], children = [];
    for (const [index,pad] of (footprint.pads || []).entries()) {
      sayOpening(sink,doc,def.id+"/pad/"+(index+1),pad,frames);
      if (pad.kind === "via") continue;
      const attrs = pt(transform([pad.x,pad.y])), drill = positive(pad.drill,0), rawName = String(pad.number ?? "");
      const quality = (status,reason) => {
        if (sink) say(sink,doc,{id:def.id+"/pad/"+(index+1)},status,reason,"Footprint pad");
      };
      const w = positive(pad.w,0), h = positive(pad.h,0);
      if (drill && (pad.plated === false || pad.holeOnly === true)) {
        children.push(el("hole",{...attrs,drill:n(drill)}));
        const hasRing = pad.holeOnly !== true && Math.min(w,h) > drill + 1e-6;
        if (pad.slotLength > drill && hasRing) quality("approximated",SLOT + " EAGLE unplated holes also omit copper annular rings.");
        else if (pad.slotLength > drill) quality("approximated",SLOT);
        else if (hasRing) quality("approximated","EAGLE unplated holes have no copper annular ring; the hole was written without copper.");
        else quality("kept");
        continue;
      }
      if (!w || !h) {
        if (drill) { children.push(el("hole",{...attrs,drill:n(drill)})); quality("approximated","The pad has no copper land dimensions; the drill was written as a hole."); continue; }
        quality("dropped","The pad dimensions are missing."); continue;
      }
      const padName = reservePad(rawName,"P");
      if (!drill && !padLayer(pad,bottom,mapCopper)) { quality("dropped","EAGLE surface pads are on the top or bottom copper."); continue; }
      if (!padNames.has(rawName)) padNames.set(rawName,[]);
      padNames.get(rawName).push(padName);
      const offInfo = drill ? offsetPadInfo(pad, signX, angleFactor) : null;
      const vertOval = drill && pad.shape === "oval" && h > w;
      const longW = vertOval ? h : w, longH = vertOval ? w : h;
      const padAngle = (pad.angle || 0) + (vertOval ? 90 : 0) + (offInfo?.flip180 ? 180 : 0);
      const common = {name:padName,...attrs,rot:rotation(angleFactor*padAngle)};
      const offset = !!(pad.offset || pad.holeOffset || pad.slot || pad.drillLength > drill || pad.slotLength > drill);
      if (drill) {
        const ratio = longW/longH;
        const isOffset = !!offInfo && Math.abs(offInfo.ratio - offsetRatio) < 1e-4;
        const long = !offInfo && pad.shape === "oval" && Math.abs(ratio-longRatio) < 1e-4;
        const square = Math.abs(w-h) < 1e-6, shape = isOffset ? "offset" : long ? "long" : pad.shape === "octagon" ? "octagon" :
          pad.shape === "rect" && square ? "square" : "round";
        const rawDiameter = lands?.diameter.get(pad) ?? Math.min(w,h), clamped = rawDiameter <= drill;
        children.push(el("pad",{...common,drill:n(drill),diameter:n(clamped ? drill + .001 : rawDiameter),shape,
          stop:tented(pad) ? "no" : undefined,thermals:pad.thermals === false ? "no" : undefined}));
        // landRules keeps a Top-Middle-Bottom stack; a full stack's per-layer rows are not written.
        const stacked = !!pad.padStack && pad.stackMode && pad.stackMode !== "simple" && (!lands?.pads || pad.stackMode !== "tmb");
        const exact = !offset && !clamped && !stacked && rawName === padName && (isOffset || long || square && ["round","rect","octagon"].includes(pad.shape));
        quality(exact ? "kept" : "approximated",exact ? undefined : clamped ? "The pad diameter was widened slightly to admit the drill in EAGLE." :
          stacked ? "EAGLE writes one land size for every layer of a through pad." :
          "EAGLE through pads use fixed pad profiles and a round drill.");
      } else {
        // Roundness is the corner radius as a percentage of half the shorter side; the corner is the model's (Waffle.padCornerRatio).
        const roundness = ["round","oval"].includes(pad.shape) ? 100 : pad.shape === "roundrect" ? Math.round(Math.min(100,Math.max(0,A.padCornerRatio(pad)*200))) : 0;
        children.push(el("smd",{...common,dx:n(w),dy:n(h),layer:padLayer(pad,bottom,mapCopper),
          roundness:n(roundness),stop:tented(pad) ? "no" : undefined,cream:pad.paste === false || pad.noPaste === true ? "no" : undefined,
          thermals:pad.thermals === false ? "no" : undefined}));
        const exact = !offset && rawName === padName && ["rect","round","oval","roundrect"].includes(pad.shape) && !!mapCopper(pad.layer);
        quality(exact ? "kept" : "approximated",exact ? undefined : "EAGLE surface pads use a single copper layer and rectangular or rounded profiles.");
      }
    }
    for (const [index,shape] of (footprint.shapes || []).entries()) {
      sayOpening(sink,doc,def.id+"/shape/"+(index+1),shape);
      const restrict = restrictLayers(shape);
      const layer = mapLayer(shape.layer,spare) || (shape.style === "package" ? (bottom ? 52 : 51) : (bottom ? 22 : 21));
      const flip = bottom, textAngleFactor = bottom ? 1 : -1;
      const out = restrict ? restrict.layers.flatMap(l=>art({...shape,fill:shape.fill || shape.closed},bottom ? swapped(l) : l,transform,textAngleFactor,flip,true)) :
        shape.layer && !mapLayer(shape.layer,spare) ? [] : art(shape,bottom ? swapped(layer) : layer,transform,textAngleFactor,flip,true);
      children.push(...out);
      const reason = !out.length ? "The footprint graphic or its layer has no EAGLE counterpart." : restrict && !restrict.exact ? RESTRICT :
        out.length > 1 && !restrict ? "The footprint graphic was split into EAGLE wire segments." : undefined;
      say(sink,doc,{id:def.id+"/shape/"+(index+1)},!out.length ? "dropped" : reason ? "approximated" : "kept",reason,"Footprint graphic");
    }
    omit3d(sink,doc,def.id,footprint.bodies3d,def.model3d || footprint.model3d);
    if (footprint.netTie || footprint.netTieGroups?.length)
      say(sink,doc,{id:def.id},"approximated","Copper remains present, but the native net-tie exemption is not an EAGLE rule.","Net tie");
    if (placeholders) children.push(text({x:-1,y:-1,size:1,text:">NAME"},25),text({x:-1,y:1,size:1,text:">VALUE"},27));
    return {name,pads:padNames,node:el("package",{name},[...described(footprint.description || !def.symbol && def.description),...children])};
  }
  // The 3D bodies of an object, or the model it names, which its bodies replace (step-export.js model).
  function omit3d(sink,doc,id,bodies,model) {
    const list = bodies?.length ? bodies : model ? [model] : [];
    for (const index of list.keys())
      say(sink,doc,{id:id+"/3d/"+(index+1)},"dropped","Embedded STEP geometry cannot be written as an EAGLE managed package identifier.",list === bodies ? "3D body" : "3D model");
  }
  // The most common length-to-width ratios of the board's oblong (long and offset) through pads,
  // normalizing both horizontal (w > h) and vertical (h > w) ovals; on a tie, the source's own rule.
  function longPadRatios(doc,defs,source) {
    const params = list(get(get(source?.drawing,"board"),"designrules"),"param");
    const ownOf = key => { const row = params.find(r=>r.attrs.name === key); return row ? Math.round((1+parseFloat(row.attrs.value)/100)*1e4)/1e4 : 2; };
    const ownLong = ownOf("psElongationLong"), ownOffset = ownOf("psElongationOffset");
    const longCount = new Map(), offsetCount = new Map();
    for (const item of doc.items) if (item.kind === "part") for (const pad of Waffle.placedFootprint(defs, item, doc)?.pads || []) {
      if (pad.kind === "via" || !(pad.drill > 0) || pad.plated === false || pad.holeOnly === true || pad.shape !== "oval") continue;
      const off = offsetPadInfo(pad);
      if (off) { if (off.ratio > 1 && off.ratio <= 5) offsetCount.set(off.ratio,(offsetCount.get(off.ratio) || 0)+1); continue; }
      const longW = Math.max(pad.w || 0, pad.h || 0), longH = Math.min(pad.w || 0, pad.h || 0);
      if (longW > longH && longH > 0) {
        const ratio = Math.round(longW/longH*1e4)/1e4;
        if (ratio > 1 && ratio <= 5) longCount.set(ratio,(longCount.get(ratio) || 0)+1);
      }
    }
    const pick = (m, own) => [...m].sort((a,b)=>b[1]-a[1] || (b[0] === own)-(a[0] === own) || a[0]-b[0])[0]?.[0] ?? own;
    return {long: pick(longCount, ownLong), offset: pick(offsetCount, ownOffset), hasOffset: offsetCount.size > 0};
  }
  // Package names, one set per library. EAGLE names a package once in its library: a footprint whose name
  // another package has goes to the next library (Waffle_2 ...) under its own name, as the source's own
  // libraries kept it; a numbered name (a generated one) takes a suffix in the first library instead.
  function shelves() {
    const used = [new Set()];
    return (value,fallback,numbered = false) => {
      const stem = token(value,fallback);
      let name = stem, index = numbered ? 0 : used.findIndex(set=>!set.has(stem.toUpperCase()));
      if (index < 0) index = used.push(new Set())-1;
      for (let i = 2; used[index].has(name.toUpperCase()); i++) name = stem+"_"+i;
      used[index].add(name.toUpperCase());
      return {name,library:index ? libraryName+"_"+(index+1) : libraryName};
    };
  }
  // One <library> per library name, the first library first: its packages and, in a schematic (books:
  // library name -> {symbols, sets}), its symbols and device sets.
  function libraryNodes(packages,books) {
    const listed = new Map([[libraryName,[]]]), none = {symbols:[],sets:[]};
    for (const p of packages) (listed.get(p.library || libraryName) || listed.set(p.library,[]).get(p.library)).push(p.node);
    for (const name of books?.keys() || []) if (!listed.has(name)) listed.set(name,[]);
    const order = name => name === libraryName ? 1 : +name.slice(libraryName.length+1);
    return [...listed].sort((a,b)=>order(a[0])-order(b[0])).map(([name,nodes])=>el("library",{name},[container("packages",nodes),
      ...(books ? [container("symbols",(books.get(name) || none).symbols),container("devicesets",(books.get(name) || none).sets)] : [])]));
  }
  function boardLibraries(doc,defs,sink,elongation,lands,frames,spare,mapCopper = copper,mapLayer = layerNumber) {
    const shelve = shelves(), reserveRef = names(), packages = new Map(), written = new Map(), elements = [], refs = new Map(), refsByLink = new Map();
    for (const item of doc.items) {
      if (item.kind !== "part") continue;
      const def = globalThis.WafflePCBAppearance.readDefinition(defs, item.def, doc, item);
      if (!def?.footprint) { say(sink,doc,item,"dropped","The component has no footprint geometry."); continue; }
      // A part drawn by its own labels (even none) shows only those, as smashed attributes: its package has no placeholders.
      // EAGLE turns a package and then mirrors it: a bottom element counts from the footprint turned over left to right.
      const bottom = item.layer === "Bottom", {item:stands,footprint} = A.pcbMirror.framed(item,def.footprint,def,defs,bottom);
      const mirror = !!item.mirror, own = [item.boardLabels,item.hiddenBoardLabels].some(Array.isArray);
      const key = JSON.stringify([def.id,footprint.name,bottom,mirror,own]);
      let entry = packages.get(key);
      if (!entry) {
        // EAGLE draws a package once, from the top; the importer holds a package placed on both sides as one
        // definition per side. A package written the same as one already written is that package.
        const made = packageGeometry({...def,footprint},"",bottom,mirror,doc,sink,elongation,lands,frames,!own,spare,mapCopper,mapLayer), stem = token(footprint.name || def.name,"Package");
        const content = JSON.stringify([stem,[...made.pads],xml(made.node)]);
        entry = written.get(content);
        if (!entry) {
          Object.assign(made,shelve(stem,"Package"));
          made.node.attrs.name = made.name;
          written.set(content,entry = made);
        }
        packages.set(key,entry);
      }
      const name = reserveRef(item.ref,def.prefix || "U"), attributes = fieldPositions(item,bottom ? [26,28] : [25,27],spare);
      elements.push(el("element",{name,library:entry.library,package:entry.name,value:item.value ?? def.value ?? "",
        ...pos(item.x,item.y),rot:rotation(bottom ? stands.angle || 0 : -(stands.angle || 0),bottom),
        locked:item.locked ? "yes" : undefined,populate:item.dnp ? "no" : undefined,smashed:attributes.length ? "yes" : undefined},attributes));
      const record = {name,package:entry,item};
      refs.set(item.id,record);
      if (item.link && !refsByLink.has(item.link)) refsByLink.set(item.link,record);
      const changed = name !== item.ref;
      say(sink,doc,item,changed ? "approximated" : "kept",changed ? "The reference was assigned a unique EAGLE name." : undefined);
      omit3d(sink,doc,item.id,item.bodies3d,item.model3d);
    }
    for (const item of doc.items) {
      if (item.kind !== "pad" || item.plated === false || item.holeOnly === true) continue;
      const number = String(item.number || "1"), bottom = item.layer === "Bottom";
      const geometry = {...item,x:0,y:0,angle:0,number};
      const name = reserveRef(item.ref,"PAD"), shelf = shelve("Standalone-Pad","Pad",true);
      const pkg = Object.assign(packageGeometry({id:item.id,footprint:{pads:[geometry]}},shelf.name,bottom,false,doc,null,elongation,
        lands && {...lands,diameter:new Map([[geometry,lands.diameter.get(item)]])},frames,false,spare,mapCopper,mapLayer),shelf);
      if (!pkg.pads.size) {
        say(sink,doc,item,"dropped","The standalone pad dimensions cannot be exported.");
        continue;
      }
      packages.set(item.id,pkg);
      const pad = {...item,pinNets:item.net ? {[number]:item.net} : {}};
      refs.set(item.id,{name,package:pkg,item:pad});
      elements.push(el("element",{name,library:pkg.library,package:pkg.name,value:"",...pos(item.x,item.y),
        rot:rotation(bottom ? item.angle || 0 : -(item.angle || 0),bottom)}));
      say(sink,doc,item,"approximated","The standalone pad is represented by an EAGLE element with one pad.");
    }
    const byRef = new Map();
    for (const row of refs.values()) if (row.item.kind === "part" && !byRef.has(row.item.ref)) byRef.set(row.item.ref,row);
    const placed = [...new Set(packages.values())];
    return {packages:placed.map(p=>p.node),libraries:libraryNodes(placed),elements,refs,refsByLink,byRef};
  }
  function fieldPositions(item,layers,spare) {
    // A board part's own labels (boardLabels, hiddenBoardLabels): place, layer, size, stroke, anchor, angle and mirror.
    const shownRows = Array.isArray(item.boardLabels) ? item.boardLabels.filter(l=>Array.isArray(l?.at)).map(l=>({l,hidden:false})) : [];
    const hiddenRows = Array.isArray(item.hiddenBoardLabels) ? item.hiddenBoardLabels.filter(l=>Array.isArray(l?.at)).map(l=>({l,hidden:true})) : [];
    const hasOwn = Array.isArray(item.boardLabels) || Array.isArray(item.hiddenBoardLabels);
    const allLabels = [...shownRows,...hiddenRows];
    return [["NAME","ref",item.refAt,item.showRef,layers[0]],["VALUE","value",item.valueAt,item.showValue,layers[1]]].flatMap(([name,field,where,show,layer])=>{
      const matches = allLabels.filter(x=>x.l.field === field);
      if (matches.length) {
        const hasMixed = matches.some(m=>m.hidden) && matches.some(m=>!m.hidden);
        return matches.map(({l:label,hidden})=>{
          const size = positive(label.size,1.27), angle = (item.angle || 0)+(label.angle || 0);
          // The field's own EAGLE layer (tNames, tValues…) when it reads back as the label's layer.
          const own = tables().names[layer] === label.layer ? layer : layerNumber(label.layer,spare) || layer;
          return el("attribute",{name,...pt(A.world(label.at,item)),size:n(size),layer:own,...textStyle(label,size),
            rot:textRotation(label,-angle,mirroredText(label)),display:hidden || (show === false && !hasMixed) ? "off" : "value"});
        });
      }
      // A part drawn by its own labels (even none) shows no field it has no label for: its package has no placeholder.
      if (hasOwn) return [];
      if (!where && show !== false) return [];
      const at = A.world(where || [0,0],item), bottom = item.layer === "Bottom";
      return [el("attribute",{name,...pt(at),size:1.27,layer,rot:rotation(bottom ? item.angle || 0 : -(item.angle || 0),bottom),display:show === false ? "off" : "value"})];
    });
  }
  function outline(doc,sink) {
    const S = globalThis.WaffleBoardShape, shape = S.current(doc), result = [];
    if (!shape) return result;
    const [contour, ...inner] = S.profileContours(shape), cutoutOrder = inner.map(ring => ({ring, area: Math.abs(S.signedArea(ring)), box: S.contourBounds(ring)}))
      .sort((a,b) => Math.abs(b.area - a.area) > 1e-6 ? b.area - a.area : a.box[0] - b.box[0] || a.box[1] - b.box[1]).map(x => x.ring);
    for (const [ringIndex,ring] of [contour,...cutoutOrder].entries()) {
      const before = result.length, L = ring.length;
      // Weld adjacent contour vertices to adjoining line endpoints so quantized arc centers do not drift across round-trips.
      const verts = L > 1 ? ring.map((seg,i) => {
        const prev = ring[(i - 1 + L) % L], [sa] = S.ends(seg), [, pb] = S.ends(prev);
        return Math.hypot(sa[0] - pb[0], sa[1] - pb[1]) < 1e-4 ? (prev.kind !== "arc" ? pb : seg.kind !== "arc" ? sa : [(sa[0] + pb[0]) / 2, (sa[1] + pb[1]) / 2]) : null;
      }) : [];
      for (let i = 0; i < L; i++) {
        const segment = ring[i], [rawA, rawB] = S.ends(segment), a = verts[i] || rawA, b = verts[(i + 1) % L] || rawB;
        if (segment.kind !== "arc") result.push(wire(a,b,0,20));
        else {
          const sweep = S.sweep(segment);
          if (Math.abs(sweep) >= 359.999) for (const half of S.splitArc(segment,[segment.start+sweep/2])) result.push(wire(...S.ends(half),0,20,S.sweep(half)));
          else result.push(wire(a,b,0,20,sweep));
        }
      }
      if (result.length > before) say(sink,doc,{id:doc.id+"/outline/"+ringIndex},"kept",undefined,ringIndex ? "Board cutout" : "Board outline");
    }
    return result;
  }
  const clearanceKeys = ["WireWire","WirePad","WireVia","PadPad","PadVia","ViaVia","SmdPad","SmdVia","SmdSmd"];
  // EAGLE writes one diameter per pad or via and sizes each land (top, inner, bottom; outer, inner) with
  // a restring rule: land = max(diameter, drill + 2 * ring). A stacked land (pcb-appearance.js padStack,
  // viastack.js) is written as its smallest land. Each land then keeps, in this order, the first rule that
  // gives it on every pad or via of the board: the source's own rule; no rule at all, when the source has
  // none and EAGLE's default gives the lands; no ring. A land no rule reproduces gets no ring and is reported.
  // EAGLE's defaults (as import-eagle.js reads them) are not verified against EAGLE itself.
  const RESTRING_DEFAULT = key => ({rv:"0.25",rlMin:key.startsWith("Via") ? "8mil" : "10mil",rlMax:"20mil"}), NO_RING = {rv:"0",rlMin:"0mm"};
  function landRules(doc,defs,source) {
    const param = {};
    for (const row of list(get(get(source?.drawing,"board"),"designrules"),"param")) param[row.attrs.name] = row.attrs.value;
    const named = key => ["rv","rlMin","rlMax"].some(k=>param[k+key] != null);
    const sourceRule = key => Object.fromEntries(["rv","rlMin","rlMax"].map(k=>[k,param[k+key] ?? RESTRING_DEFAULT(key)[k]]));
    const valid = r => Number.isFinite(parseFloat(r.rv)) && Number.isFinite(length(r.rlMin)) && Number.isFinite(length(r.rlMax));
    const ring = (drill,r) => r === NO_RING ? 0 : Math.min(length(r.rlMax),Math.max(length(r.rlMin),drill*parseFloat(r.rv)));
    const pads = [], vias = [], size = (pad,row) => row ? Math.min(row.w ?? pad.w,row.h ?? pad.h) : Math.min(pad.w,pad.h);
    for (const item of doc.items) {
      if (item.kind === "via" && item.drill > 0) {
        const stack = item.stackMode === "tmb" && item.padStack, outer = stack?.Top?.diameter ?? item.diameter, mid = stack?.Mid?.diameter ?? outer;
        vias.push({drill:item.drill,lands:{ViaOuter:outer,ViaInner:mid},item});
      }
      for (const pad of item.kind === "part" ? Waffle.placedFootprint(defs, item, doc)?.pads || [] : item.kind === "pad" ? [item] : []) {
        if (pad.kind === "via" || !(pad.drill > 0) || pad.plated === false || pad.holeOnly === true) continue;
        const stack = pad.stackMode === "tmb" && pad.padStack;
        pads.push({drill:pad.drill,lands:{PadTop:size(pad,stack?.Top),PadInner:size(pad,stack?.Mid),PadBottom:size(pad,stack?.Bottom)},pad});
      }
    }
    // out[key]: the rule to write; out.omit: lands left to EAGLE's default.
    const out = {pads:true,vias:true,diameter:new Map(),omit:new Set()};
    for (const [rows,keys,what] of [[pads,["PadTop","PadInner","PadBottom"],"pads"],[vias,["ViaOuter","ViaInner"],"vias"]]) {
      for (const x of rows) out.diameter.set(x.pad || x.item,Math.min(...keys.map(k=>x.lands[k])));
      for (const key of keys) {
        const r = sourceRule(key), gives = rule => rows.every(x=>Math.abs(Math.max(out.diameter.get(x.pad || x.item),x.drill+2*ring(x.drill,rule))-x.lands[key]) < 1e-4);
        out[key] = null;
        if (source && valid(r) && gives(r)) named(key) ? out[key] = r : out.omit.add(key);
        else if (!gives(NO_RING)) {
          const grown = rows.find(x=>x.lands[key] > out.diameter.get(x.pad || x.item) + 1e-4), ringMm = grown ? (grown.lands[key] - grown.drill) / 2 : 0;
          const inferred = ringMm > 0 ? {rv:"0",rlMin:n(ringMm)+"mm",rlMax:n(ringMm)+"mm"} : null;
          if (inferred && gives(inferred)) out[key] = inferred; else out[what] = false;
        }
      }
      if (!out[what]) {
        for (const key of keys) { out[key] = null; out.omit.delete(key); }
        for (const x of rows) out.diameter.set(x.pad || x.item,what === "pads" ? Math.max(x.lands.PadTop,x.lands.PadBottom) : x.lands.ViaOuter);
      }
    }
    return out;
  }
  function formatLayerSetup(layers, seps, viaSpans) {
    if (layers.length < 2) return "(" + layers.join("*") + ")";
    const idxOf = new Map(layers.map((l,i)=>[l,i])), first = layers[0], last = layers[layers.length - 1];
    const topBlinds = new Set(), botBlinds = new Set(), buriedRaw = [], buried = [];
    for (const [a,b] of viaSpans || []) if (idxOf.has(a) && idxOf.has(b) && a < b && !(a === first && b === last))
      a === first ? topBlinds.add(b) : b === last ? botBlinds.add(a) : buriedRaw.push([idxOf.get(a), idxOf.get(b)]);
    for (const s of buriedRaw.sort((x,y)=>(y[1]-y[0])-(x[1]-x[0]) || x[0]-y[0]))
      if (!buried.some(o=>o[0] === s[0] && o[1] === s[1] || s[0] < o[0] && s[1] > o[0] && s[1] < o[1] || o[0] < s[0] && o[1] > s[0] && o[1] < s[1])) buried.push(s);
    const opens = Array(layers.length).fill(0), closes = Array(layers.length).fill(0);
    for (const [lo,hi] of buried) { opens[lo]++; closes[hi]++; }
    let expr = layers.map((l,i)=>"(".repeat(opens[i])+l+")".repeat(closes[i])+(i < layers.length - 1 ? seps[i] || "*" : "")).join("");
    const tops = [...topBlinds].sort((a,b)=>a-b), bots = [...botBlinds].sort((a,b)=>b-a);
    for (let k = 0; k < Math.max(tops.length, bots.length); k++)
      expr = "[" + (tops[k] != null ? tops[k] + ":" : "") + expr + (bots[k] != null ? ":" + bots[k] : "") + "]";
    return "(" + expr + ")";
  }
  function maxInnerLayer(doc, defs) {
    let max = 0;
    const note = l => { const k = /^Inner (\d+)$/.exec(l || ""); if (k) max = Math.max(max, +k[1]); };
    for (const i of doc.items) {
      note(i.layer); note(i.fromLayer); note(i.toLayer);
      if (i.kind === "part") { const fp = Waffle.placedFootprint(defs, i, doc); for (const p of fp?.pads || []) { note(p.layer); note(p.fromLayer); note(p.toLayer); } for (const s of fp?.shapes || []) note(s.layer); }
    }
    return max;
  }
  // The board's rules in force, and the first of a type that is for every object.
  function rulesInForce(doc,project) {
    const R = globalThis.WaffleRules, active = R?.stored(doc,project) || doc.rules;
    const author = active?.list && active.ruleSets?.some(set=>set.enabled === false) && R?.ruleActive ?
      R.normalize({...active,list:active.list.filter(rule=>R.ruleActive(active,rule))}) : active;
    return {author,allRule:type=>(author?.list || []).find(r=>r.enabled !== false && r.type === type && (!R?.kit?.allScope || R.kit.allScope(r.scope)))};
  }
  // The frames a file without them gets from EAGLE, and those of a board: written holds the ones its design rules state.
  const EAGLE_FRAMES = {mask:.1016,paste:0};
  function openingFrames(doc,project) {
    const {allRule} = rulesInForce(doc,project), written = {};
    for (const [key,type,sign] of [["mask","solderMask",1],["paste","pasteMask",-1]]) {
      const rule = allRule(type), usual = EAGLE_FRAMES[key];
      if (rule && (rule.origin?.kind !== "default" || Math.abs((rule.expansion ?? usual)-usual) > 1e-6) && rule.expansion*sign >= 0) written[key] = rule.expansion;
    }
    return {...EAGLE_FRAMES,...written,written};
  }
  function rules(doc,project,signalNames,layers,sink,restring = {},frames = null,source = null,tentedViaMax = 0,viaSpans = []) {
    const {author,allRule} = rulesInForce(doc,project);
    const defaults = author?.defaults || {}, classes = [el("class",{number:0,name:"default",width:n(defaults.trackWidth),drill:n(defaults.viaDrill)})];
    const assigned = new Map(), sets = new Map();
    for (const net of signalNames) {
      const set = Object.hasOwn(author?.nets || {},net) && author.nets[net];
      if (!set) continue;
      const [width,drill,gap] = [set.trackWidth ?? defaults.trackWidth,set.viaDrill ?? defaults.viaDrill,set.clearance];
      const key = JSON.stringify([width,drill,gap]);
      let number = sets.get(key);
      if (number == null) {
        number = classes.length;
        if (number >= 16) {say(sink,doc,{id:net},"dropped","EAGLE supports up to 16 net classes.","Net rule override"); continue;}
        sets.set(key,number);
        classes.push(el("class",{number,name:"Class"+number,width:n(width),drill:n(drill)},
          gap > 0 ? [el("clearance",{class:number,value:n(gap)})] : []));
      }
      assigned.set(net,number);
      say(sink,doc,{id:net},"kept",undefined,"Net rule override");
    }
    // Stackup serialization: preserve prepreg ('+') vs core ('*') and blind/buried drill spans in layerSetup, and write mtCopper/mtIsolate.
    const stack = doc.stackup?.layers ? doc.stackup : null;
    const stackCu = stack ? stack.layers.filter(WaffleStackup.isCopper) : [];
    const stackDiel = stack ? stack.layers.filter(l=>l.type === "Dielectric") : [];
    let seps = Array(Math.max(0, layers.length - 1)).fill("*"), mtCopper = null, mtIsolate = null;
    if (stackCu.length === layers.length && stackDiel.length === layers.length - 1 &&
        stackCu.every(l=>l.thickness > 0 && l.thickness < 10) && stackDiel.every(l=>l.thickness > 0 && l.thickness < 10)) {
      const cu = Array(16).fill("0.035mm"), iso = Array(15).fill("0.15mm");
      seps = [];
      for (let i = 0; i < layers.length; i++) {
        cu[layers[i] - 1] = n(stackCu[i].thickness) + "mm";
        if (i < stackDiel.length) {
          iso[layers[i] - 1] = n(stackDiel[i].thickness) + "mm";
          seps.push(stackDiel[i].dielectric === "Prepreg" ? "+" : "*");
        }
      }
      mtCopper = cu.join(" ");
      mtIsolate = iso.join(" ");
    }
    const layerSetup = formatLayerSetup(layers, seps, viaSpans);
    const properties = {layerSetup,msWidth:n(positive(defaults.trackWidth,.25))+"mm",msDrill:n(positive(defaults.viaDrill,.3))+"mm"};
    if (mtCopper && mtIsolate) { properties.mtCopper = mtCopper; properties.mtIsolate = mtIsolate; }
    for (const key of clearanceKeys) properties["md"+key] = n(positive(defaults.clearance,.2))+"mm";
    // Board-edge clearance (mdCopperDimension), solder/paste mask expansion, and via stop limit.
    const edgeRule = allRule("boardOutlineClearance");
    const polyEdge = Math.max(0, ...doc.items.filter(i=>i.kind === "polygon" && !i.cutout && i.boardClearance > 0).map(i=>i.boardClearance));
    const edgeGap = edgeRule && edgeRule.origin?.kind !== "default" && edgeRule.gap > 0 ? edgeRule.gap : polyEdge;
    if (edgeGap > 0) properties.mdCopperDimension = n(edgeGap) + "mm";
    for (const [key,name] of [["mask","StopFrame"],["paste","CreamFrame"]]) if (frames?.written[key] != null) {
      properties["mv"+name] = "0"; properties["mlMax"+name] = properties["mlMin"+name] = n(Math.abs(frames.written[key])) + "mm";
    }
    const srcStopLimit = list(get(get(source?.drawing,"board"),"designrules"),"param").find(r=>r.attrs.name === "mlViaStopLimit")?.attrs.value;
    if (tentedViaMax > 0) {
      const srcMm = srcStopLimit != null ? length(srcStopLimit) : NaN;
      properties.mlViaStopLimit = Number.isFinite(srcMm) && srcMm >= tentedViaMax - 1e-6 ? srcStopLimit : n(tentedViaMax) + "mm";
    } else if (srcStopLimit != null && length(srcStopLimit) === 0) {
      properties.mlViaStopLimit = srcStopLimit;
    }
    // Every pad and via is written with its smallest land diameter. No ring keeps EAGLE from growing a
    // land to its default annular ring (rv 25 %, at least 10 mil) when it reads the file; a land the
    // diameter does not give keeps the rule that sizes it (landRules). Omit rlMax* when rv=0 and rlMin=0
    // so E1 and E2 write identical designrules.
    for (const land of ["PadTop","PadInner","PadBottom","ViaOuter","ViaInner"]) {
      if (restring.omit?.has(land)) continue;
      const kept = restring[land];
      const zero = !kept || kept.rv === "0" && length(kept.rlMin) === 0;
      properties["rv"+land] = zero ? "0" : kept.rv; properties["rlMin"+land] = zero ? "0mm" : kept.rlMin;
      if (!zero) properties["rlMax"+land] = kept.rlMax;
    }
    return {classes:container("classes",classes),assigned,parameters:Object.entries(properties).map(([name,value])=>el("param",{name,value}))};
  }
  function board(doc,project,defs,sink,source,spare) {
    // Preserve source inner copper layer numbers (e.g. (1*2+15*16) -> Inner 1=2, Inner 2=15) when available.
    const srcSetup = list(get(get(source?.drawing,"board"),"designrules"),"param").find(r=>r.attrs.name === "layerSetup")?.attrs.value || "";
    const srcInner = [...new Set((srcSetup.replace(/\[\d+:|:\d+\]/g,"").match(/\d+/g) || []).map(Number).filter(l=>l >= 2 && l <= 15))].sort((a,b)=>a-b);
    const stackInnerCount = (doc.stackup?.layers ? doc.stackup.layers.filter(WaffleStackup.isCopper) : []).filter(l=>/^Inner \d+$/.test(l.key || "")).length;
    const maxItemInner = maxInnerLayer(doc, defs), useSrcInner = srcInner.length >= Math.max(stackInnerCount, maxItemInner) && srcInner.length > 0;
    const boardCopper = layer => {
      if (layer === "Top") return 1; if (layer === "Bottom") return 16;
      const m = /^Inner (\d+)$/.exec(layer || ""), idx = m ? +m[1] : 0;
      return idx >= 1 && idx <= 14 ? (useSrcInner && srcInner[idx - 1] ? srcInner[idx - 1] : idx + 1) : null;
    };
    const boardLayerNumber = (layer,sp = spare) => boardCopper(layer) || tables().tech[layer] || sp?.number(layer) || null;
    const elongation = longPadRatios(doc,defs,source), innerCopper = maxItemInner > 0 || stackInnerCount > 0, restring = landRules(doc,defs,source), frames = openingFrames(doc,project);
    const catalogue = boardLibraries(doc,defs,sink,elongation,restring,frames,spare,boardCopper,boardLayerNumber), plain = outline(doc,sink), signals = new Map(), layers = new Set([1,16]);
    if (doc.stackup?.layers) for (const l of doc.stackup.layers.filter(WaffleStackup.isCopper)) { const num = boardCopper(l.key); if (num) layers.add(num); }
    const signal = name => signals.get(name) || signals.set(name,{contacts:[],wires:[],vias:[],polygons:[]}).get(name);
    // EAGLE keeps every via in a signal: an unconnected via gets a signal of its own, as EAGLE names one.
    const netNames = new Set(doc.items.flatMap(i=>[i.net,...Object.values(i.pinNets || {})]).filter(Boolean).map(v=>String(v).toUpperCase()));
    let freeSignals = 0, tentedViaMax = 0;
    const freeSignal = () => { let name; do name = "N$"+(++freeSignals); while (netNames.has(name)); return name; };
    const viaSpans = new Map(), ONE_SIDED = "EAGLE via stop masks apply to both sides symmetrically; one-sided via tenting was written as tented on both sides.";
    for (const pair of doc.stackup?.drillPairs || []) { const a = boardCopper(pair.from), b = boardCopper(pair.to); if (a && b && a !== b) viaSpans.set(Math.min(a,b)+"-"+Math.max(a,b),[Math.min(a,b),Math.max(a,b)]); }
    const emitVia = (v, x, y, net, reportItem) => {
      const drill = positive(v.drill,.3), a = boardCopper(v.fromLayer) || 1, b = boardCopper(v.toLayer) || 16, from = Math.min(a,b), to = Math.max(a,b);
      if (from === to) { say(sink,doc,reportItem,"dropped","The via does not span two copper layers.","via"); return false; }
      layers.add(from); layers.add(to); if (!(from === 1 && to === 16)) viaSpans.set(from+"-"+to,[from,to]);
      const open = v.tent?.top === false && v.tent?.bottom === false, asymTent = v.tent != null && (v.tent.top === false) !== (v.tent.bottom === false);
      const shape = v.shape === "rect" ? "square" : v.shape === "octagon" ? "octagon" : "round";
      if (!open) tentedViaMax = Math.max(tentedViaMax, drill);
      const stack = v.stackMode === "tmb" && v.padStack, land = positive(restring.diameter.get(v),positive(v.diameter ?? Math.max(v.w || 0, v.h || 0),2*drill));
      signal(net || freeSignal()).vias.push(el("via",{...pos(x,y),extent:from+"-"+to,drill:n(drill),diameter:n(Math.max(land,drill+.001)),shape,alwaysstop:open ? "yes" : undefined}));
      return {stack, open, asymTent};
    };
    // Signals are written in the order the board's copper names their nets (as the import made it, from
    // the file's own signal order), then the nets only pads are on: contacts join their signal after the copper.
    const contacts = new Map();
    for (const {item,name,package:pkg} of catalogue.refs.values()) for (const [pad,net] of Object.entries(item.pinNets || {})) {
      if (!net) continue;
      const mapped = pkg.pads.get(pad);
      if (!mapped) {say(sink,doc,{id:item.id+"/"+pad},"dropped","No exported package pad matches this contact.","Pad net assignment"); continue;}
      if (!contacts.has(net)) contacts.set(net,[]);
      for (const pin of mapped) contacts.get(net).push(el("contactref",{element:name,pad:pin}));
      say(sink,doc,{id:item.id+"/"+pad},"kept",undefined,"Pad net assignment");
    }
    // Emit footprint-owned thermal/stitching vias (p.kind === "via") as board-level EAGLE vias in their signal.
    for (const item of doc.items) {
      if (item.kind !== "part") continue;
      const fp = Waffle.placedFootprint(defs, item, doc);
      if (!fp?.pads?.some(p=>p.kind === "via")) continue;
      const {item:frame, footprint} = A.pcbMirror.placed(item, fp);
      for (const [index,p] of (footprint.pads || []).entries()) if (p.kind === "via") {
        const at = A.world([p.x, p.y], frame), own = {id:item.id+"/pad/"+(index+1)};
        const net = (p.number && item.pinNets?.[p.number]) || p.net || "";
        if (emitVia(p, at[0], at[1], net, own).asymTent) say(sink,doc,own,"approximated",ONE_SIDED,"via");
      }
    }
    for (const item of doc.items) {
      sayOpening(sink,doc,item.id,item,item.kind === "pad" || item.kind === "via" ? frames : null);
      if (item.kind === "part" || item.kind === "pad" && item.plated !== false && item.holeOnly !== true) continue;
      if (item.sourcePour != null) continue;
      const layer = boardLayerNumber(item.layer), net = item.net;
      let status = "kept", reason;
      if (item.kind === "track" && boardCopper(item.layer) && item.points?.length >= 2) {
        layers.add(layer);
        const target = net ? signal(net).wires : plain, shape = A.pathArc(item), sweep = shape && A.arcSweep(shape);
        if (shape && Math.abs(sweep) < 359.999)
          target.push(wire(xy(item.points[0]),xy(item.points.at(-1)),positive(item.width,.254),layer,sweep));
        else target.push(...wires(item.points,positive(item.width,.254),layer,xy,item.closed));
        if (!shape && item.points.length > 2 || item.closed) {status = "approximated"; reason = "The track was split into EAGLE wire segments.";}
      } else if (item.kind === "via") {
        const emitted = emitVia(item, item.x, item.y, net, item);
        if (!emitted) continue;
        if (item.stack || item.padstack || item.padStack && item.stackMode && !(emitted.stack && restring.vias) || item.backdrill || item.holeType || item.fromLayer && !boardCopper(item.fromLayer) || item.toLayer && !boardCopper(item.toLayer)) {
          status = "approximated"; reason = "EAGLE retains the via span and drill without native via-stack details.";
        }
        if (emitted.asymTent) {
          status = "approximated"; reason = (reason ? reason+" " : "")+ONE_SIDED;
        }
        if (!net) {status = "approximated"; reason = (reason ? reason+" " : "")+"The unconnected via is written in a signal of its own.";}
      } else if (item.kind === "polygon" && item.shelved && !item.cutout) {
        say(sink,doc,item,"dropped","A shelved pour has no copper. EAGLE has no shelving and would fill it."); continue;
      } else if (item.kind === "polygon" && item.cutout && boardCopper(item.layer)) {
        // A polygon cutout cuts a hole in the pours on its layer.
        const p = polygon(item.points,{width:"0",layer,pour:"cutout"});
        if (!p) {say(sink,doc,item,"dropped","The cutout boundary needs three vertices.");continue;}
        layers.add(layer); plain.push(p);
      } else if (item.kind === "polygon" && layer) {
        const hatched = item.fillMode === "hatched", p = polygon(item.points,{width:n(positive(item.hatchWidth,.254)),layer,
          pour:hatched ? "hatch" : "solid",spacing:hatched ? n(positive(item.hatchPitch,1.27)) : undefined,
          isolate:item.clearance > 0 ? n(item.clearance) : undefined,
          rank:item.pourIndex > 0 ? Math.min(6,Math.trunc(item.pourIndex)) : undefined,
          thermals:item.connectStyle === "direct" ? "no" : "yes",orphans:item.removeDeadCopper === false ? "yes" : "no"});
        if (!p) {say(sink,doc,item,"dropped","The pour boundary needs three vertices.");continue;}
        if (boardCopper(item.layer)) layers.add(layer);
        (net && boardCopper(item.layer) ? signal(net).polygons : plain).push(p);
        status = "approximated"; reason = "The boundary is preserved. EAGLE recalculates the fill with its own thermal and hatch rules.";
      } else if (item.kind === "pad" && (item.plated === false || item.holeOnly === true) && item.drill > 0) {
        plain.push(el("hole",{...pos(item.x,item.y),drill:n(item.drill)}));
        const hasRing = item.holeOnly !== true && Math.min(item.w || 0, item.h || 0) > item.drill + 1e-6;
        if (item.slotLength > item.drill) {status = "approximated"; reason = SLOT;}
        else if (hasRing) {status = "approximated"; reason = "EAGLE unplated holes have no copper annular ring; the hole was written without copper.";}
      } else if (["graphic","label","circle","text"].includes(item.kind)) {
        const restrict = item.kind === "graphic" ? restrictLayers(item) : null;
        const graphic = restrict ? restrict.layers.flatMap(l=>art({...item,fill:item.fill || item.closed},l)) : art(item,layer,xy,-1,false,true);
        if (!graphic.length) {say(sink,doc,item,"dropped",restrict ? "EAGLE restrict layers keep out copper on the outer layers and vias only." : "The geometry or its layer has no EAGLE counterpart.");continue;}
        if (!restrict && boardCopper(item.layer)) layers.add(layer);
        plain.push(...graphic);
        if (graphic.length > 1 && !restrict) {status = "approximated"; reason = "The graphic was split into EAGLE wire segments.";}
        // A Keep-Out layer area also keeps copper off the inner layers, which EAGLE's restrict layers do not reach.
        else if (restrict && !restrict.exact) {status = "approximated"; reason = RESTRICT;}
        else if (restrict && item.layer === "Keepout" && restrict.layers.includes(41) && innerCopper) {status = "approximated"; reason = "EAGLE restrict layers keep copper off the outer layers only.";}
      } else {say(sink,doc,item,"dropped","This PCB object has no EAGLE representation in the exporter.");continue;}
      say(sink,doc,item,status,reason);
    }
    for (const p of catalogue.packages) for (const child of p.children) {
      const ln = +child.attrs?.layer;
      if (["smd","wire","polygon","rectangle","circle"].includes(child.name) && ln >= 1 && ln <= 16) layers.add(ln);
    }
    const unowned = (doc.pcbDrawing?.pours || []).filter(r=>r.polygon == null).length;
    if (unowned) sink.add("Filled copper region","dropped",src(doc),"EAGLE polygons are poured again, so filled copper that no polygon pour makes is not written.",unowned);
    for (const [net,list] of contacts) signal(net).contacts.push(...list);
    const usedLayers = [...layers].sort((a,b)=>a-b);
    const {classes,parameters,assigned} = rules(doc,project,signals.keys(),usedLayers,sink,restring,frames,source,tentedViaMax,[...viaSpans.values()]);
    parameters.push(el("param",{name:"psElongationLong",value:n(Math.round((elongation.long-1)*1e6)/1e4)}));
    if (elongation.hasOffset || list(get(get(source?.drawing,"board"),"designrules"),"param").some(r=>r.attrs.name === "psElongationOffset"))
      parameters.push(el("param",{name:"psElongationOffset",value:n(Math.round((elongation.offset-1)*1e6)/1e4)}));
    // A zero restring replaces the source's own rule for that land, which is reported.
    const supported = new Set(parameters.map(p=>p.attrs.name).filter(name=>{const m = /^(?:rv|rlMin)(\w+)$/.exec(name); return !m || !!restring[m[1]];}));
    const retained = sourceNodes(source,doc,sink,"board",supported);
    plain.push(...retained.dimensions);
    const flexLoss = WaffleFlexTransfer.loss(doc,"EAGLE");
    if (flexLoss) say(sink,doc,{id:"rigid-flex"},"dropped",flexLoss,"Rigid-flex data");
    const unwritten = WaffleStackupMaterials.unwritten(doc.stackup,[]);
    if (unwritten) say(sink,doc,{id:"stack-fields"},"approximated",unwritten,"Layer stack");
    omit3d(sink,doc,doc.id,doc.bodies3d);
    const libraries = container("libraries",catalogue.libraries);
    const out = el("board",{},[...retained.descriptions,container("plain",plain),libraries,classes,
      el("designrules",{name:"Waffle"},parameters),container("autorouter",[]),container("elements",catalogue.elements),
      container("signals",[...signals].map(([name,s])=>el("signal",{name,class:assigned.get(name) ?? 0},[...s.contacts,...s.wires,...s.vias,...s.polygons])))]);
    return {content:out,catalogue,layers:[...new Set([...usedLayers,...Object.keys(palette).map(Number).filter(l=>l>16&&l<91)])].sort((a,b)=>a-b)};
  }
  const direction = ["in","io","out","oc","pas","hiz","pas","pwr"], POWER_GATE = "P";
  const POWER_PIN_REASON = "Power pins not on the net named after the pin were written as EAGLE passive pins, so EAGLE does not join them to that global net.";
  // The gates a device is written with: each unit's pins and shapes, and the pins every unit of a
  // multi-gate symbol shares, which go to a separate power gate.
  function gateViews(def,alternate) {
    const totalUnits = Math.max(1, Waffle.unitCount(def) || 1), multi = totalUnits > 1, inStyle = row => row.alt == null || !!row.alt === alternate;
    const shared = multi ? (def.symbol.pins || []).filter(row=>!row.part && inStyle(row)) : [];
    const units = [];
    for (let unit=1;unit<=totalUnits;unit++) {
      const ofView = row => (!row.part || row.part === unit) && inStyle(row);
      units.push({unit,pins:(def.symbol.pins || []).filter(row=>ofView(row) && !shared.includes(row)),shapes:(def.symbol.shapes || []).filter(ofView)});
    }
    return {units,shared};
  }
  // One gate's EAGLE pins: stacked pins with one label share a pin, and each gets the name it is written with.
  // match: the package the part is written with and the item whose footprint it is, which maps the pins to its pads.
  function pinGroups(pins,match,def) {
    const reserve = names("@"), groups = new Map(), pkg = match?.package;
    for (const pin of pins) {
      const number = String(pin.number ?? ""), label = String(pin.name || number || "Pin");
      const key = JSON.stringify([label,pin.x,pin.y,pin.electrical]);
      if (!groups.has(key)) groups.set(key,{pin,label,members:[],numbers:[]});
      groups.get(key).members.push(pin);
      groups.get(key).numbers.push(number);
    }
    return [...groups.values()].map(group=>{
      const pads = [...new Set(group.numbers.flatMap(number=>Waffle.padsForPin(def,number,match?.item).flatMap(padNum=>pkg?.pads.get(padNum) || [])))];
      return {...group,pads,name:reserve(pads.length ? group.label : group.numbers[0] || group.label,"Pin")};
    });
  }
  // A pin's EAGLE length, rotation, function and visibility. EAGLE draws a pin of an EAGLE length
  // itself, so `drawn` lists the art and name text that reading it back draws, to leave out of the
  // symbol graphics. Any other length is written as a point, its drawn line kept as graphics.
  const PIN_ROT = {down:"R90",right:"R180",up:"R270"};
  const shapeKey = shape => JSON.stringify(Object.keys(shape).filter(k=>k !== "part" && k !== "id").sort().map(k=>[k,shape[k]]));
  function pinStyle(pin) {
    const read = WaffleEagleImport.pins, dir = A.PIN_DIR[pin.orientation] || A.PIN_DIR.left;
    const length = Object.keys(read.LENGTH).find(k=>Math.abs(read.LENGTH[k] - (pin.length ?? 7.62)) < 1e-6);
    const fn = Object.keys(read.FUNCTION).find(k=>!!read.FUNCTION[k].inverted === !!pin.inverted && !!read.FUNCTION[k].clock === !!pin.clock);
    const len = length ? read.LENGTH[length] : 0, inner = [pin.x - dir[0] * len, pin.y - dir[1] * len].map(v=>Math.round(v * 1e4) / 1e4);
    const drawn = length ? [...(len > 0 ? A.pinArt(pin,dir,len) : []),read.nameText(pin,inner)].filter(Boolean).map(shapeKey) : [];
    return {length,drawn,attrs:{visible:pin.hideName ? (pin.hideNumber ? "off" : "pad") : pin.hideNumber ? "pin" : undefined,
      length:length || "point",function:fn,rot:PIN_ROT[pin.orientation]}};
  }
  function pinSymbols(groups,pkg,gate,doc,id,sink,passive) {
    const byNumber = new Map(), nodes = [], connects = [];
    for (const [index,{pin,label,members,numbers,pads,name}] of groups.entries()) {
      const demoted = members.some(member=>passive?.has(member)), style = pinStyle(pin);
      for (const number of numbers) if (!byNumber.has(number)) byNumber.set(number,name);
      nodes.push(el("pin",{name,...pos(pin.x,pin.y),...style.attrs,direction:demoted ? "pas" : pin.noConnect ? "nc" : direction[pin.electrical] || "pas"}));
      if (pads.length) connects.push(el("connect",{gate,pin:name,pad:pads.join(" ")}));
      const approx = demoted || !!pin.hidden || !pads.length && name !== label || !!pkg && !pads.length || pin.electrical === 6 || !style.length;
      say(sink,doc,{id:id+"/"+gate+"/pin/"+(index+1)},approx ? "approximated" : "kept",
        demoted ? POWER_PIN_REASON : !style.length ? "EAGLE pins are 0, 2.54, 5.08 or 7.62 mm long; this one is written as a point pin and its line as symbol graphics." :
        approx ? "The pin connection point is preserved. Some pin naming, display, or pad mapping cannot be carried into this device." : undefined,"Symbol pin");
    }
    return {nodes,byNumber,connects};
  }
  function packageCatalog(source) {
    const result = new Map();
    for (const library of list(body(source?.drawing,"schematic","libraries"),"library")) {
      for (const pkg of list(get(library,"packages"),"package")) {
        const name = pkg.attrs.name;
        if (!name) continue;
        if (result.has(name)) {result.set(name,null); continue;}
        result.set(name,pkg);
      }
    }
    return result;
  }
  function retainedPackage(node,reserve) {
    const children = [];
    const allowed = new Set(["description","smd","pad","hole","wire","text","circle","rectangle","polygon","vertex","dimension"]);
    const attrs = new Set(("name x y x1 y1 x2 y2 x3 y3 x4 y4 dx dy drill diameter width radius size ratio layer rot shape first roundness " +
      "stop cream thermals curve cap style pour isolate spacing rank orphans font align dtype unit precision visible language").split(" "));
    function convert(o) {
      if (!allowed.has(o.name)) return null;
      const fields = Object.fromEntries(Object.entries(o.attrs).filter(([key])=>attrs.has(key)));
      const vertices = o.name === "polygon" ? o.children.filter(row=>row.name === "vertex").map(convert) : [];
      const content = o.name === "text" || o.name === "description" ? [o.text] : vertices.map(v=>v.row);
      return {row:el(o.name,fields,content),complete:o.children.every(c=>c.name === "vertex") &&
        vertices.every(v=>v.complete) && Object.keys(fields).length === Object.keys(o.attrs).length};
    }
    const pads = new Map();
    let complete = true;
    for (const child of node.children) {
      const mapped = convert(child);
      if (!mapped) {complete = false; continue;}
      complete &&= mapped.complete;
      children.push(mapped.row);
      if ((child.name === "smd" || child.name === "pad") && child.attrs.name) pads.set(child.attrs.name,[child.attrs.name]);
    }
    const name = reserve(node.attrs.name,"Package");
    return {name,pads,node:el("package",{name},children),complete};
  }
  function schematic(docs,defs,sink,source,linkedBoard,spare) {
    const reservePart = names(), reserveSet = names(), reserveSymbol = names(), reservePackage = names();
    const parts = [], books = new Map(), packages = new Map(), devices = new Map(), placements = new Map();
    // A device set and its symbols go in the library of the package it uses (libraryNodes).
    const book = library => books.get(library) || books.set(library,{symbols:[],sets:[]}).get(library);
    const originalPackages = packageCatalog(source), importedPackages = new Map(), byPart = new Map(), livePackages = new Map();
    for (const pkg of linkedBoard?.packages || []) reservePackage(pkg.attrs.name,"Package");
    const packageFor = (item,def,doc) => {
      const found = (item.link && linkedBoard?.refsByLink.get(item.link)) || linkedBoard?.byRef.get(item.ref);
      if (found) {packages.set(found.package.node,found.package); return found;}
      const footprint = Waffle.resolveFootprint(def,item);
      if (footprint) {
        if (!livePackages.has(footprint)) {
          const name = reservePackage(footprint.name || def.name,"Package");
          const pkg = packageGeometry({...def,footprint},name,false,false,doc,sink,undefined,null,undefined,true,spare);
          livePackages.set(footprint,pkg); packages.set(pkg.node,pkg);
        }
        return {package:livePackages.get(footprint),item};
      }
      const preferred = def.footprintName;
      if (!preferred) return null;
      const original = originalPackages.get(preferred);
      if (!original) {
        if (!importedPackages.has(preferred)) say(sink,doc,{id:def.id},"dropped",
          "The schematic refers to a package with no verified geometry available.", "Schematic package association");
        importedPackages.set(preferred,null);
        return null;
      }
      if (!importedPackages.has(preferred)) {
        const pkg = retainedPackage(original,reservePackage);
        packages.set(pkg.node,pkg);
        importedPackages.set(preferred,pkg);
        say(sink,doc,{id:def.id},"approximated",pkg.complete ? "The undrawn package was reconstructed from its verified source geometry." :
          "The verified source package was retained with supported EAGLE graphics and pads.","Schematic package association");
      }
      return {package:importedPackages.get(preferred)};
    };
    // Each device's gates and EAGLE pin names, which depend only on the symbol, its package and the style.
    const layouts = new Map();
    function layout(def,match,alternate) {
      const pkg = match?.package, key = JSON.stringify([def.id,pkg?.library || "",pkg?.name || "",alternate]);
      if (!layouts.has(key)) {
        const {units,shared} = gateViews(def,alternate);
        layouts.set(key,{units:units.map(view=>({...view,groups:pinGroups(view.pins,match,def)})),shared:pinGroups(shared,match,def)});
      }
      return layouts.get(key);
    }
    function device(def,match,doc,alternate,passive) {
      const pkg = match?.package, passiveIdx = passive?.size ? (def.symbol.pins || []).flatMap((p,i)=>passive.has(p) ? [i] : []) : [];
      const key = JSON.stringify([def.id,pkg?.library || "",pkg?.name || "",alternate,...(passiveIdx.length ? [passiveIdx] : [])]), saved = devices.get(key);
      if (saved) return saved;
      const name = reserveSet(def.name,"Device"), gates = [], connects = [], pinMaps = new Map(), library = pkg?.library || libraryName, {symbols,sets} = book(library);
      // A pad connects to one gate pin. Pins shared by every gate of a multi-gate symbol go to a
      // separate power gate (EAGLE's supply-pin pattern) that is placed with one of the part's gates.
      const {units,shared} = layout(def,match,alternate);
      // Map uniform per-gate partSwapGroup values onto EAGLE integer gate swaplevel attributes.
      const gateSwapRaw = units.length > 1 ? units.map(({groups}) => {
        const vals = [...new Set(groups.flatMap(g => g.members).map(p => String(p.partSwapGroup ?? "").trim()).filter(v => v && v !== "0"))];
        return vals.length === 1 ? vals[0] : "";
      }) : [];
      const usedSwapLevels = new Set(gateSwapRaw.filter(v => /^[1-9]\d*$/.test(v)));
      const namedSwapLevel = new Map();
      let nextSwapLevel = 1;
      const swapLevelFor = raw => {
        if (!raw) return undefined;
        if (/^[1-9]\d*$/.test(raw)) return raw;
        if (namedSwapLevel.has(raw)) return namedSwapLevel.get(raw);
        while (usedSwapLevels.has(String(nextSwapLevel))) nextSwapLevel++;
        const level = String(nextSwapLevel++);
        usedSwapLevels.add(level);
        namedSwapLevel.set(raw, level);
        return level;
      };
      const sharedDrawn = new Set(shared.flatMap(g=>g.members.flatMap(p=>pinStyle(p).drawn)));
      for (const [unitIdx, {unit,shapes:drawn,groups}] of units.entries()) {
        const gate = "G$"+unit, symbol = reserveSymbol(name+"-"+unit,"Symbol");
        const {nodes,byNumber,connects:links} = pinSymbols(groups,pkg,gate,doc,def.id,sink,passive);
        connects.push(...links);
        // Each pin is written where its drawn art was, so reading it back draws the symbol in the same order.
        const byPins = new Map(groups.flatMap((group,at)=>group.members.flatMap(pin=>pinStyle(pin).drawn.map(key=>[key,at]))));
        let placed = 0;
        const shapes = drawn.flatMap((shape,index)=>{
          const key = shapeKey(shape), at = byPins.get(key);
          if (at != null) return placed <= at ? nodes.slice(placed,placed = at + 1) : [];
          if (sharedDrawn.has(key)) return [];
          const output = art(shape.kind === "text" && /^\.designator$/i.test(shape.text) ? {...shape,text:">NAME"} :
            shape.kind === "text" && /^\.comment$/i.test(shape.text) ? {...shape,text:">VALUE"} : shape,94);
          const reason = !output.length ? "The symbol graphic has no EAGLE counterpart." :
            output.length > 1 ? "The symbol graphic was split into EAGLE wire segments." : undefined;
          say(sink,doc,{id:def.id+"/"+gate+"/graphic/"+(index+1)},!output.length ? "dropped" : reason ? "approximated" : "kept",reason,"Symbol graphic");
          return output;
        });
        if (!shapes.some(s=>s.name === "text" && s.children[0] === ">NAME")) shapes.push(text({x:0,y:-2.54,size:1.778,text:">NAME"},95));
        if (!shapes.some(s=>s.name === "text" && s.children[0] === ">VALUE")) shapes.push(text({x:0,y:2.54,size:1.778,text:">VALUE"},96));
        symbols.push(el("symbol",{name:symbol},[...shapes,...nodes.slice(placed)]));
        const gateSwap = swapLevelFor(gateSwapRaw[unitIdx]);
        gates.push(el("gate",{name:gate,symbol,x:0,y:0,addlevel:unit === 1 ? "next" : "request",...(gateSwap ? {swaplevel:gateSwap} : {})}));
        pinMaps.set(unit,byNumber);
      }
      let power = null;
      if (shared.length) {
        const symbol = reserveSymbol(name+"-"+POWER_GATE,"Symbol");
        const {nodes,byNumber,connects:links} = pinSymbols(shared,pkg,POWER_GATE,doc,def.id,sink,passive);
        connects.push(...links);
        symbols.push(el("symbol",{name:symbol},nodes));
        gates.push(el("gate",{name:POWER_GATE,symbol,x:0,y:0,addlevel:"request"}));
        power = byNumber;
      }
      const device = el("device",{name:"",package:pkg?.name},[...(pkg && connects.length ? [container("connects",connects)] : []),
        container("technologies",[el("technology",{name:""},parameterRows(def.parameters))])]);
      sets.push(el("deviceset",{name,prefix:token(def.prefix,"U"),uservalue:"yes"},[...described(def.description),
        container("gates",gates),container("devices",[device])]));
      const record = {name,library,pinMaps,power};
      devices.set(key,record);
      if (def.symbol.netTie)
        say(sink,doc,{id:def.id},"approximated","The symbol and pins are retained without a native net-tie exemption.","Net tie");
      return record;
    }
    const supplies = new Map();
    function addSupply(item,doc) {
      const net = String(item.text || "");
      if (!net) {
        say(sink,doc,item,"dropped","A supply port requires a net name.");
        return;
      }
      const inferred = /gnd|vss|ground/i.test(net) ? "gnd" : /earth|chassis/i.test(net) ? "earth" : "bar";
      const key = net+"\u001f"+inferred;
      let spec = supplies.get(key);
      if (!spec) {
        const name = reserveSet(net+"-supply","Supply"), symbol = reserveSymbol(net+"-supply","Supply");
        const lines = inferred === "bar" ? [[[0,0],[0,-2.54]],[[-1.27,-2.54],[1.27,-2.54]]] :
          [[[0,0],[0,2.54]],[[-1.27,2.54],[1.27,2.54]],[[-.8,3.175],[.8,3.175]],[[-.35,3.81],[.35,3.81]]];
        const pin = token(net,"SUPPLY"), {symbols,sets} = book(libraryName);
        symbols.push(el("symbol",{name:symbol},[...lines.map(([a,b])=>wire(a,b,.1524,94)),
          el("pin",{name:pin,x:0,y:0,direction:"sup",length:"point",visible:"off"})]));
        sets.push(el("deviceset",{name,prefix:"SUPPLY"},[container("gates",[el("gate",{name:"1",symbol,x:0,y:0})]),
          container("devices",[el("device",{name:""},[container("technologies",[el("technology",{name:""})])])])]));
        supplies.set(key,spec={name,pin});
      }
      const part = reservePart("","SUPPLY"), base = inferred === "bar" ? 1 : 3, r = ((item.direction ?? base)-base)*90;
      parts.push(el("part",{name:part,library:libraryName,deviceset:spec.name,device:"",value:net}));
      placements.set(item.id,{name:part,gate:"1",pin:spec.pin,instance:el("instance",{part,gate:"1",...pos(item.x,item.y),rot:rotation(r)})});
      const approx = !!item.style && item.style !== inferred || inferred === "earth";
      say(sink,doc,item,approx ? "approximated" : "kept",approx ? "The named supply is represented using a standard EAGLE symbol." : undefined);
    }
    // EAGLE joins a pwr pin that no net references to the net named after the pin, whether or not the pin
    // is shown; a pin reference keeps it on its own net (import-eagle.js powerJoins; EAGLE's own boards
    // put such a pin's pad on the wired net). Waffle leaves an unwired power pin on no net, so a power pin
    // without a pin reference is written passive.
    const graphs = new Map(docs.map(doc=>[doc,WaffleERC.graph(doc,defs)]));
    // EAGLE has no compile mask: every gate of a part with masked gates is written from one device
    // without their pins (WaffleSchObjects.maskedExport: one plan for the export).
    const maskPlan = WaffleSchObjects.maskedExport(docs,defs), masks = new Map(docs.map(doc=>[doc,maskPlan.of(doc)]));
    const rawDefOf = (item,doc) => masks.get(doc).partDef(item,defs.get(item.def));
    // Canonicalize multi-unit symbol definitions sharing one designator across sheets (e.g. per-sheet KiCad lib_symbols copies).
    const matches = new Map(), canonDefs = new Map(), refGroups = new Map();
    for (const doc of docs) for (const item of doc.items) if (item.kind === "part") {
      const def = rawDefOf(item,doc); if (!def?.symbol) continue;
      const match = packageFor(item,def,doc), unit = item.unit || item.part || 1, value = item.value ?? def.value ?? "";
      matches.set(item,match);
      const gk = JSON.stringify([item.ref,match?.package?.library || "",match?.package?.name || "",value,!!item.alt]);
      (refGroups.get(gk) || refGroups.set(gk,[]).get(gk)).push({doc,item,def,unit});
    }
    for (const group of refGroups.values()) {
      const maxUnits = Math.max(...group.map(g=>Math.max(1,Waffle.unitCount(g.def) || 1,g.unit)));
      if (new Set(group.map(g=>g.def.id)).size < 2 || maxUnits < 2 || new Set(group.map(g=>g.unit)).size !== group.length) continue;
      const base = group[0].def, hasUnit = (d,u) => (d.symbol?.pins || []).some(p=>!p.part || p.part === u);
      let unified = base;
      if (!group.every(g=>hasUnit(base,g.unit) && Math.max(1,Waffle.unitCount(base) || 1) >= maxUnits)) {
        const shapes = [], pins = [], seenUnits = new Set();
        for (const g of group.slice().sort((a,b)=>a.unit - b.unit)) {
          if (seenUnits.has(g.unit)) continue; seenUnits.add(g.unit);
          const {units,shared} = gateViews(g.def,!!g.item.alt), view = units.find(v=>v.unit === g.unit);
          if (view) { for (const p of view.pins) pins.push({...p,part:g.unit}); for (const s of view.shapes) shapes.push({...s,part:g.unit}); }
          if (seenUnits.size === 1) for (const p of shared) pins.push({...p,part:undefined});
        }
        unified = {...base,symbol:{...base.symbol,parts:maxUnits,shapes,pins}};
      }
      for (const g of group) canonDefs.set(g.item,unified);
    }
    const defOf = (item,doc) => canonDefs.get(item) || rawDefOf(item,doc);
    const partSlots = new Map(), slotOf = new Map();
    for (const doc of docs) for (const item of doc.items) {
      if (item.kind !== "part") continue;
      const def = defOf(item,doc);
      if (!def?.symbol) continue;
      const match = matches.get(item), unit = item.unit || item.part || 1;
      if (!Number.isInteger(unit) || unit < 1 || unit > Math.max(1, Waffle.unitCount(def) || 1)) continue;
      const value = item.value ?? def.value ?? "", k = JSON.stringify([def.id,match?.package?.name || "",item.ref,value,!!item.alt]);
      const slots = partSlots.get(k) || [];
      let slot = slots.find(s=>!s.units.has(unit));
      if (!slot) { slot = {units:new Set(),items:[]}; slots.push(slot); partSlots.set(k,slots); }
      slot.units.add(unit);
      slot.items.push({doc,item,unit});
      slotOf.set(item,slot);
    }
    const passiveFor = (item,def,match) => {
      const group = slotOf.get(item)?.items || [];
      const {units,shared} = layout(def,match,!!item.alt), out = new Set();
      const written = [...units.flatMap(view=>view.groups.map(g=>[g,false])),...shared.map(g=>[g,true])];
      for (const [{members},common] of written) for (const pin of members) {
        if (pin.electrical !== 7) continue;
        const placed = group.filter(g=>!pin.part || pin.part === g.unit);
        // A pin reference is written only on a net the graph keeps; a shared pin needs one on any gate.
        const wired = placed.map(g=>graphs.get(g.doc).byPin.get(g.item.id+"/"+pin.number) != null);
        if (!placed.length || (common ? !wired.some(Boolean) : !wired.every(Boolean))) out.add(pin);
      }
      return out;
    };
    for (const doc of docs) for (const item of doc.items) {
      const masked = masks.get(doc).plan(item);
      if (item.kind === "power" && !masked) {addSupply(item,doc);continue;}
      if (item.kind !== "part") continue;
      const def = defOf(item,doc);
      if (!def?.symbol) {say(sink,doc,item,"dropped","The component has no schematic symbol geometry.");continue;}
      const match = matches.get(item), unit = item.unit || item.part || 1;
      if (!slotOf.has(item)) {say(sink,doc,item,"dropped","The placed gate does not exist in its library definition.");continue;}
      const passive = passiveFor(item,def,match);
      const value = item.value ?? def.value ?? "", chosen = device(def,match,doc,!!item.alt,passive);
      const pins = chosen.pinMaps.get(unit);
      if (!pins) {say(sink,doc,item,"dropped","The placed gate does not exist in its library definition.");continue;}
      const groupKey = JSON.stringify([item.ref,chosen.name,value]), group = byPart.get(groupKey) || [];
      let part = group.find(p=>!p.units.has(unit));
      if (!part) {
        part = {name:reservePart(match?.name || item.ref,def.prefix || "U"),units:new Set()};
        group.push(part);
        byPart.set(groupKey,group);
        parts.push(el("part",{name:part.name,library:chosen.library,deviceset:chosen.name,device:"",value},parameterRows(item.parameters)));
      }
      part.units.add(unit);
      const gate = "G$"+unit, attributes = fieldPositions(item,[95,96]);
      const nativeAngle = item.angle || 0, angle = Math.round(nativeAngle/90)*90;
      const instance = el("instance",{part:part.name,gate,...pos(item.x,item.y),rot:rotation(item.mirror ? angle : -angle,!!item.mirror),
        smashed:attributes.length ? "yes" : undefined},attributes);
      placements.set(item.id,{name:part.name,gate,pins,instance,...(chosen.power ? {power:chosen.power,item,doc} : {})});
      const written = Math.abs(nativeAngle-angle) > 1e-6 ? "EAGLE schematic instances can only rotate in 90-degree steps." :
        part.name !== item.ref ? "The reference was assigned a unique EAGLE name." :
        item.alt ? "The placed alternate symbol was written as a separate EAGLE device." :
        passive.size ? POWER_PIN_REASON : undefined;
      const offBoard = masked && masks.get(doc).offBoard(item) ? "It stays on the BOM and board: this writer has no way to leave it out." : "";
      const approximation = [masked?.reason,offBoard,written].filter(Boolean).join(" ") || undefined;
      say(sink,doc,item,approximation ? "approximated" : "kept",approximation);
    }
    const retained = sourceNodes(source,docs[0],sink,"schematic");
    // The model holds no gate offset (where EAGLE places a gate when its device is added): every gate is written at 0, 0.
    for (const library of list(body(source?.drawing,"schematic","libraries"),"library")) for (const set of list(get(library,"devicesets"),"deviceset"))
      for (const gate of list(get(set,"gates"),"gate")) if (parseFloat(gate.attrs.x) || parseFloat(gate.attrs.y))
        say(sink,docs[0],{id:"source/"+gate.sourceOffset},"approximated","The gate's offset from its device origin (where EAGLE places it when the device is added) is written as 0, 0.","Original EAGLE gate offset");
    powerGates(placements,graphs);
    const sheetNodes = docs.map(doc=>sheet(doc,defs,sink,placements,source,graphs.get(doc),masks.get(doc)));
    return el("schematic",retained.crossReferences,[
      ...retained.descriptions,container("libraries",libraryNodes(packages.values(),books)),container("parts",parts),container("sheets",sheetNodes)]);
  }
  // Each part with shared pins places its power gate once, on the gate that wires the most of
  // them, so those pins land where the schematic draws them. Every gate then refers its shared
  // pins to that one power-gate instance.
  function powerGates(placements,graphs) {
    const wired = new Map(), byPart = new Map();
    for (const graph of graphs.values()) {
      const logical = new Set(graph.nets);
      for (const {i,pin,key} of graph.contacts) {
        const place = placements.get(i.id);
        if (place?.power?.has(String(pin.number ?? "")) && logical.has(graph.netOf(key))) wired.set(i.id,(wired.get(i.id) || 0)+1);
      }
    }
    for (const place of placements.values()) if (place.power) {
      if (!byPart.has(place.name)) byPart.set(place.name,[]);
      byPart.get(place.name).push(place);
    }
    for (const group of byPart.values()) {
      const host = group.reduce((best,p)=>(wired.get(p.item.id) || 0) > (wired.get(best.item.id) || 0) ? p : best);
      host.powerInstance = el("instance",{part:host.name,gate:POWER_GATE,x:host.instance.attrs.x,y:host.instance.attrs.y,rot:host.instance.attrs.rot});
      for (const place of group) place.host = host;
    }
  }
  function sheet(doc,defs,sink,placements,source,graph,masks) {
    const nets = new Map(), logical = new Set(graph.nets), sharedNet = new Map();
    const instances = [], plain = [], busses = [], busName = names();
    const add = (net,key,kind,node) => {
      if (!nets.has(net)) nets.set(net,new Map());
      const segments = nets.get(net);
      if (!segments.has(key)) segments.set(key,{pinref:[],wire:[],junction:[],label:[],pins:new Set()});
      const segment = segments.get(key);
      if (kind === "pinref") {
        const value = JSON.stringify(node.attrs);
        if (segment.pins.has(value)) return;
        segment.pins.add(value);
      }
      segment[kind].push(node);
    };
    const fromKey = at => {
      const key = A.pointKey(at), net = graph.netOf(key);
      return {key:graph.physicalOf(key) || key,net:logical.has(net) ? net.name : null};
    };
    for (const {i,pin,key} of graph.contacts) {
      const number = String(pin.number ?? ""), place = placements.get(i.id), net = graph.netOf(key);
      if (!place || !logical.has(net)) continue;
      const ref = {id:i.id+"/pin/"+number}, kind = "Pin connection";
      let name = place.pins.get(number), gate = place.gate;
      if (!name && place.power?.has(number)) {
        name = place.power.get(number); gate = POWER_GATE;
        const shared = place.name+"\u001f"+name, earlier = sharedNet.get(shared);
        if (place.host.doc !== doc) {
          say(sink,doc,ref,"dropped","The shared pin is wired on a gate placed on another sheet than the part's EAGLE power gate. This connection is not written.",kind);
          continue;
        }
        if (earlier != null && earlier !== net.name) {
          say(sink,doc,ref,"dropped","The shared pin is also wired to net "+earlier+" on another gate. An EAGLE pin belongs to one net, so this connection is not written.",kind);
          continue;
        }
        sharedNet.set(shared,net.name);
        if (place.host !== place) say(sink,doc,ref,"approximated","The shared pin connects through the EAGLE power gate placed with another gate of this part. The wire end stays at this gate.",kind);
        if (earlier != null) continue;
      }
      if (!name) {say(sink,doc,ref,"dropped","The connected pin has no EAGLE pin on its gate. This connection is not written.",kind);continue;}
      add(net.name,graph.physicalOf(key),"pinref",el("pinref",{part:place.name,gate,pin:name}));
    }
    for (const item of doc.items) {
      const placed = placements.get(item.id), masked = masks.plan(item);
      if (masked && masked.as !== "pinless") {
        if (masked.as === "drawn") plain.push(...masked.items.flatMap(g=>art(g,g.kind === "label" ? 97 : 94)
          .map(node=>g.dash ? {...node,attrs:{...node.attrs,style:"shortdash"}} : node)));
        say(sink,doc,item,masked.as === "dropped" ? "dropped" : "approximated",masked.reason);
        continue;
      }
      if (item.kind === "part" || item.kind === "power") {
        if (placed) {
          instances.push(placed.instance);
          if (placed.powerInstance) instances.push(placed.powerInstance);
          if (placed.pin) {
            const {key,net} = fromKey([item.x,item.y]);
            add(net || item.text,key,"pinref",el("pinref",{part:placed.name,gate:placed.gate,pin:placed.pin}));
          }
        }
        continue;
      }
      let reason;
      if (item.kind === "wire" && item.points?.length > 1) {
        const {key,net} = fromKey(xy(item.points[0]));
        const name = net || item.net || "N$"+(nets.size+1);
        const segments = wires(item.points,positive(item.width,.1524),91);
        if (item.points.length === 2 && near(xy(item.points[0]),xy(item.points[1])) && nets.get(name)?.get(key)?.pinref.length) {
          // EAGLE represents direct pin joins through pin references without a zero-length wire.
          reason = "Direct pin connection written without a redundant zero-length segment.";
        } else for (const segment of segments) add(name,key,"wire",segment);
        reason ||= item.net && item.net !== name ? "Conflicting wire names were replaced with the connected net name." :
          segments.length > 1 ? "The wire was split into EAGLE wire segments." : undefined;
      } else if (item.kind === "junction") {
        const {key,net} = fromKey([item.x,item.y]);
        if (!net) {say(sink,doc,item,"dropped","The junction touches no exported net.");continue;}
        add(net,key,"junction",el("junction",pos(item.x,item.y)));
      } else if (item.kind === "netlabel" || item.kind === "port" || A.isOffsheet(item)) {
        const {key,net} = fromKey([item.x,item.y]), name = net || item.text;
        if (!name) {say(sink,doc,item,"dropped","The label has no net name.");continue;}
        add(name,key,"label",el("label",{...pos(item.x,item.y),size:n(positive(item.size,1.778)),layer:95,rot:rotation(-(item.angle || 0))}));
        if (item.kind !== "netlabel" || A.isOffsheet(item) || item.text && item.text !== name)
          reason = "The connector is represented as an EAGLE named net label.";
      } else if (item.kind === "bus" && item.points?.length >= 2) {
        const name = busName(item.name,"BUS");
        busses.push(el("bus",{name},[container("segment",wires(item.points,positive(item.width,.254),92))]));
        reason = "The bus geometry is retained without a native bus membership expression.";
      } else if (["graphic","label","circle","text"].includes(item.kind)) {
        const graphics = art(item,item.kind === "label" || item.kind === "text" ? 97 : 94);
        if (!graphics.length) {say(sink,doc,item,"dropped","The drawing object has no EAGLE geometry.");continue;}
        plain.push(...graphics);
        if (graphics.length > 1) reason = "The graphic was split into EAGLE wire segments.";
      } else {say(sink,doc,item,"dropped","This schematic object has no EAGLE representation in the exporter.");continue;}
      say(sink,doc,item,reason ? "approximated" : "kept",reason);
    }
    const sourceIndex = source?.documents.indexOf(doc.id) ?? -1;
    const original = list(body(source?.drawing,"schematic","sheets"),"sheet")[sourceIndex];
    for (const dimension of list(get(original,"plain"),"dimension")) {
      const kept = retainedDimension(dimension);
      if (kept) plain.push(kept.node);
      say(sink,doc,{id:"source/"+dimension.sourceOffset},kept?.status || "dropped",
        kept?.reason || "The original dimension has fields outside the supported EAGLE format.","Original EAGLE dimension");
    }
    return container("sheet",[...(get(original,"description") ? [description(get(original,"description"))] : []),
      container("plain",plain),container("instances",instances),container("busses",busses),
      container("nets",[...nets].map(([name,segments])=>el("net",{name,class:0},[...segments.values()].map(segment=>
        container("segment",[...segment.pinref,...segment.wire,...segment.junction,...segment.label])))))]);
  }
  const description = row => el("description",{language:row.attrs.language},[row.text]);
  const dimensionAttrs = new Set("x1 y1 x2 y2 x3 y3 layer dtype width extwidth extlength extoffset textsize textratio unit precision visible".split(" "));
  function retainedDimension(row) {
    if (row.children.length || Object.keys(row.attrs).some(key=>!dimensionAttrs.has(key)) ||
        !["x1","y1","x2","y2","x3","y3","layer"].every(key=>Number.isFinite(Number(row.attrs[key]))) ||
        row.attrs.dtype && !/^(parallel|horizontal|vertical|radius|diameter|leader)$/.test(row.attrs.dtype) ||
        row.attrs.unit && !/^(mic|mm|mil|inch)$/.test(row.attrs.unit)) return null;
    const current = row.attrs.width != null && row.attrs.textsize != null;
    return {node:el("dimension",{width:"0.1524",textsize:"1.27",...row.attrs}),status:current ? "kept" : "approximated",
      reason:current ? "Retained standalone source dimension." : "The original dimension uses the older EAGLE line and text size defaults."};
  }
  function sourceNodes(source,doc,sink,kind,parameters = new Set()) {
    const root = get(source?.drawing,kind), descriptions = list(root,"description").map(description), dimensions = [];
    const original = (row,status,reason,which = row.name) =>
      say(sink,doc,{id:"source/"+row.sourceOffset},status,reason,"Original EAGLE "+which.slice(0,90));
    for (const row of list(root,"description")) original(row,"kept","Retained source description.");
    if (kind === "board") for (const row of list(get(root,"plain"),"dimension")) {
      const dimension = retainedDimension(row);
      if (dimension) dimensions.push(dimension.node);
      original(row,dimension?.status || "dropped",dimension?.reason || "The source dimension includes unsupported fields.");
    }
    const knownRoot = new Set((kind === "board" ? "description plain libraries classes designrules autorouter elements signals" :
      "description libraries parts sheets").split(" "));
    for (const row of root?.children || []) {
      if (!knownRoot.has(row.name) && row.children.length + row.text.length > 0)
        original(row,"dropped","This retained EAGLE section cannot be regenerated from the selected design.");
    }
    for (const row of list(get(root,"designrules"),"param")) if (!parameters.has(row.attrs.name)) {
      const automatic = /^(?:rv|rlMin|rlMax)(?:PadTop|PadInner|PadBottom|ViaOuter|ViaInner)$/.test(row.attrs.name || "");
      original(row,automatic ? "approximated" : "dropped",automatic ?
        "Existing pad and via dimensions are written explicitly without the original automatic sizing rule." :
        "The original router or manufacturing rule has no editable Waffle equivalent.", "rule parameter");
    }
    for (const row of get(root,"autorouter")?.children || [])
      original(row,"dropped","Author-specific autorouter passes were not transferred.");
    const plainLists = kind === "board" ? [get(root,"plain")] : list(get(root,"sheets"),"sheet").map(s=>get(s,"plain"));
    for (const plain of plainLists) for (const row of plain?.children || []) {
      if (!["wire","text","rectangle","circle","polygon","frame","hole","dimension"].includes(row.name))
        original(row,"dropped","The original drawing element has no supported mapping.");
    }
    const crossReferences = {};
    for (const key of ["xreflabel","xrefpart"]) if (typeof root?.attrs[key] === "string") crossReferences[key] = root.attrs[key];
    return {descriptions,dimensions,crossReferences};
  }
  function originals(provenance,selected,sink) {
    const groups = (Array.isArray(provenance) ? provenance : [provenance]).filter(Boolean);
    const byOwner = new Map(), wanted = new Set(selected.map(doc=>doc.id));
    for (const source of groups.flatMap(group=>group.files || [])) {
      if (!/\.(sch|brd)$/i.test(source.name || source.path || "") || !source.documents?.some(id=>wanted.has(id)) ||
          !(source.bytes instanceof Uint8Array)) continue;
      const file = source.path || source.name;
      try {
        if (!source.sha256 || WaffleSourceFile.sha256(source.bytes) !== source.sha256) throw Error("The retained bytes differ from the import digest.");
        const tree = WaffleEagleImport.parseXML(WaffleEagleImport.decodeXML(source.bytes),{see(row,offset){row.sourceOffset=offset;}});
        const drawing = body(tree,"eagle","drawing");
        if (!drawing) throw Error("The retained file is not an EAGLE XML drawing.");
        for (const id of source.documents) {
          if (byOwner.has(id)) byOwner.set(id,null);
          else byOwner.set(id,{drawing,documents:source.documents,file});
        }
      } catch (error) {
        sink.add("Original EAGLE data","dropped",{file},error.message);
      }
    }
    return byOwner;
  }
  function reportRules(project,selected,sink) {
    if (!project.rules?.list?.length) return;
    const R = globalThis.WaffleRules;
    const boards = selected.filter(doc=>doc.kind === "pcb").map(doc=>{
      const nets = new Set();
      for (const item of doc.items) {
        if (item.net) nets.add(item.net);
        for (const net of Object.values(item.pinNets || {})) if (net) nets.add(net);
      }
      return {doc,nets,rules:R?.stored(doc,project)};
    });
    if (!boards.length) return;
    function normal(value) {
      if (Array.isArray(value)) return value.map(normal);
      if (!value || typeof value !== "object") return value;
      return Object.fromEntries(Object.keys(value).sort().map(key=>[key,normal(value[key])]));
    }
    const selector = scope => scope?.languageVersion === undefined ? scope || {kind:"all"} :
      globalThis.WaffleDesignQueryRecord?.toSelector(scope);
    // Rule-book adoption assigns a native ID and can bind the same stock template to each imported board.
    const signature = ({id,origin,priority,boards,exceptBoards,scope,scope2,...values}) =>
      JSON.stringify(normal({...values,scope:selector(scope) ?? scope,...(scope2 ? {scope2:selector(scope2) ?? scope2} : {})}));
    const defaults = new Map((R?.migrate(null).list || []).map(rule=>[rule.id,signature(rule)]));
    const supplied = {clearance:["gap","objects"],width:["min","max","preferred","neckLength","impedanceProfile"],
      viaStyle:["holeMin","holeMax","holePreferred","diameterMin","diameterMax","diameterPreferred","style"],
      boardOutlineClearance:["gap","includeOverlay"],solderMask:["expansion","tentTop","tentBottom"],pasteMask:["expansion"]};
    for (const rule of project.rules.list) {
      if (!rule.enabled || rule.severity === "off" || rule.where === "schematic") continue;
      const template = rule.origin?.kind === "default" ? rule.origin.key : rule.id;
      if ((!rule.origin || rule.origin.kind === "default") && defaults.get(template) === signature(rule)) continue;
      const scope = selector(rule.scope), other = selector(rule.scope2);
      const used = boards.some(({doc,nets,rules})=>
        (!rule.boards?.length || rule.boards.includes(doc.id)) && !rule.exceptBoards?.includes(doc.id) &&
        (!R?.ruleActive || R.ruleActive(rules,rule)) &&
        (scope?.kind !== "net" || nets.has(scope.value)) && (other?.kind !== "net" || nets.has(other.value)));
      if (!used) continue;
      const fields = Object.hasOwn(supplied,rule.type) && supplied[rule.type];
      const val = fields && rule[fields[0]];
      const okVal = rule.type === "solderMask" ? Number.isFinite(val) && val >= 0 : rule.type === "pasteMask" ? Number.isFinite(val) && val <= 0 : val > 0;
      const mapped = fields && okVal && (rule.type === "boardOutlineClearance" || rule.type === "solderMask" || rule.type === "pasteMask" ? scope?.kind === "all" : ["all","net"].includes(scope?.kind)) && other?.kind === "all";
      if (mapped && !fields.slice(1).some(key=>rule[key] != null && rule[key] !== "" && rule[key] !== 0 && !(rule.type === "clearance" && key === "objects"))) continue;
      sink.add("Design rule",mapped ? "approximated" : "dropped",{file:project.name || "Project",object:rule.id},
        mapped ? "EAGLE retains the exported minimum but cannot express the additional constraints of this rule." :
          "This Waffle rule does not map to an EAGLE board rule or net class.");
    }
  }
  // Expand hierarchical and sheet-scoped schematics into flat sheets with compiled net names
  // and per-instance designators (instanceRefs / channel suffixes) for flat-scoped EAGLE XML.
  function expandHierarchy(project, sheets, defs) {
    const H = globalThis.WaffleHierarchy;
    if (!H || !sheets.length) return sheets;
    const wanted = new Set(sheets.map(d => d.id)), {instances} = H.instances(project);
    const counts = new Map();
    for (const inst of instances) if (wanted.has(inst.doc.id)) counts.set(inst.doc.id, (counts.get(inst.doc.id) || 0) + 1);
    const compiled = H.compile(project, {defs});
    const multi = [...counts.values()].some(c => c > 1);
    const hasHierarchy = instances.some(inst => inst.parent) || sheets.some(d => (d.items || []).some(i => i.kind === "sheetsymbol"));
    const sheetScoped = sheets.length > 1 && compiled.effective !== "global";
    if (!multi && !hasHierarchy && !sheetScoped) return sheets;
    const out = [];
    for (const inst of instances) {
      if (!wanted.has(inst.doc.id)) continue;
      const repeated = counts.get(inst.doc.id) > 1;
      const maskedIds = globalThis.WaffleSchObjects?.maskedIds?.(inst.doc, defs);
      const byInst = compiled.byInstance.get(inst.id), tag = repeated ? "@" + inst.order : "";
      const items = [];
      for (const item of inst.doc.items || []) {
        if (item.kind === "sheetsymbol" && !maskedIds?.has(item.id)) continue;
        const copy = {...item, ...(tag ? {id: item.id + tag} : {})};
        if (item.kind === "part") {
          if (repeated || item.instanceRefs?.[inst.id] || inst.suffix) {
            const resolved = item.instanceRefs?.[inst.id] || (inst.designator ? inst.designator(item) : item.ref + inst.suffix);
            if (resolved) copy.ref = resolved;
            if (repeated) delete copy.link;
          }
        } else if (item.kind === "wire") {
          const net = byInst?.byWire?.get(item.id);
          if (net) copy.net = net;
        } else if (item.kind === "netlabel" || item.kind === "port" || item.kind === "power" || A.isOffsheet(item)) {
          const net = byInst?.byTag?.get(item.id);
          if (net) copy.text = net;
        }
        items.push(copy);
      }
      out.push({...inst.doc, ...(repeated ? {id: inst.id, name: inst.label ? inst.doc.name + " " + inst.label : inst.doc.name} : {}), items});
    }
    return out.length ? out : sheets;
  }
  function prepare(model,options,sink) {
    const project = globalThis.WaffleTranslatorProvenance?.toLegacy(model,options.provenance) || model;
    const scope = options.scope || (options.documentId ? "document" : "project");
    if (!["project","document","documents"].includes(scope)) throw Error("Unknown EAGLE export scope.");
    const selected = scope === "document" ? project.documents.filter(doc=>doc.id === options.documentId) : project.documents;
    if (!selected.length) throw Error("Choose an existing schematic or PCB document.");
    const defs = new Map(project.library.map(def=>[def.id,def])), byOwner = originals(options.provenance,selected,sink);
    const plans = new Map(), used = new Set(), entries = [];
    for (const doc of selected) {
      if (A.pristineImportPlaceholder(doc) && scope !== "document") continue;
      if (doc.kind !== "pcb" && doc.kind !== "schematic") {
        if (scope === "document") throw Error("Choose an existing schematic or PCB document.");
        say(sink,doc,doc,"dropped","An EAGLE project contains schematic sheets and boards.",doc.kind);
        for (const item of doc.items || []) say(sink,doc,item,"dropped","The owning document has no EAGLE equivalent.");
        continue;
      }
      const original = byOwner.get(doc.id)?.file || doc.sourceName;
      const eagle = original && /\.(sch|brd)$/i.test(original);
      const stem = fileStem(scope !== "project" ? doc.name : eagle ? original : project.name);
      const key = scope === "project" ? eagle ? original.replace(/\.(sch|brd)$/i,"").toLowerCase() : stem.toLowerCase() : doc.id;
      if (!plans.has(key)) plans.set(key,{stem,boards:[],sheets:[]});
      plans.get(key)[doc.kind === "pcb" ? "boards" : "sheets"].push(doc);
    }
    const filename = (stem,suffix) => {
      let name = stem+suffix;
      for (let index=2;used.has(name.toUpperCase());index++) name=stem+"-"+index+suffix;
      used.add(name.toUpperCase());
      return name;
    };
    const add = (name,docs,content,layers,source,spare) => {
      for (const doc of docs) say(sink,doc,null,"kept","Written to "+name+".");
      entries.push({file:{name,text:drawings(content,layers,docs[0].grid,source?.drawing,spare.names())},
        detail:{name,documentId:docs[0].id,documentIds:docs.map(doc=>doc.id),kind:docs[0].kind}});
    };
    for (const {stem,boards,sheets} of plans.values()) {
      const spare = WaffleImportFormats.spareLayers(OWN_LAYERS,boards);
      const boardFiles = boards.map(doc=>{
        const source = byOwner.get(doc.id), result = board(doc,project,defs,sink,source,spare);
        return {doc,source,result,name:filename(stem,".brd")};
      });
      if (sheets.length) {
        const source = byOwner.get(sheets[0].id), primary = boardFiles[0]?.result.catalogue;
        const expanded = expandHierarchy(project,sheets,defs);
        add(filename(stem,".sch"),expanded,schematic(expanded,defs,sink,source,primary,spare),
          [91,92,93,94,95,96,97,98],source,spare);
      }
      for (const {doc,source,result,name} of boardFiles) add(name,[doc],result.content,result.layers,source,spare);
      for (const note of spare.notes("EAGLE")) say(sink,boards[0] || sheets[0],null,"approximated",note,"Mechanical layer");
    }
    if (!entries.length) throw Error("This project has no schematic or PCB documents to export as EAGLE XML.");
    reportRules(project,selected,sink);
    const prefix = fileStem(project.name);
    return {files:entries.map(entry=>entry.file),details:{name:entries.length === 1 ? entries[0].file.name : prefix+"-eagle.zip",
      archivePrefix:prefix,outputs:entries.map(entry=>entry.detail)}};
  }
  return Object.freeze({export:prepare});
})();
