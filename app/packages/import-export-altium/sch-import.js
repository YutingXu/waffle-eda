"use strict";
if (!globalThis.WaffleAltiumRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/altium-records.js"); else if (typeof require === "function") require("../../shared/parsers/altium-records.js"); }
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
globalThis.WaffleSCH = (() => {
  const A = Waffle, R = WaffleAltiumRecords;
  const numeric = (v, fallback=0) => Number.isFinite(Number(v)) ? Number(v) : fallback;
  const isTrue = v => /^(T|true|1)$/i.test(v || "");
  function mm(r, key) {
    return R.dxpTicks(numeric(r[key]), numeric(r[key + "_FRAC"]));
  }
  const at = (r,stem="LOCATION") => [mm(r,stem+".X"),-mm(r,stem+".Y")];
  const xy = (/** @type {readonly number[]} */ [x,y]) => ({x,y});
  const delta = (a,b) => [a[0]-b[0],a[1]-b[1]];
  const path = (points,closed=false,fill=false) => ({kind:"path",style:"body",points,closed,fill});
  const NOERC_SYMBOLS={"thick cross":"cross","thin cross":"thinCross","small cross":"thinCross",checkbox:"checkbox",triangle:"triangle"};
  const KIND_NAMES={mechanical:"mechanical",graphical:"graphical",netTie:"net tie",netTieNoBom:"net tie (no BOM)",standardNoBom:"standard (no BOM)",jumper:"jumper"};
  const recordNames={3:"IEEE symbols",5:"Bézier curves",7:"polygons",9:"pie charts",10:"rounded rectangles",11:"elliptical arcs",15:"hierarchical sheet symbols",16:"sheet entries",18:"ports",22:"No ERC markers",26:"buses",28:"text frames",30:"embedded images",32:"sheet names",33:"sheet filenames",37:"bus entries",39:"sheet templates",43:"parameter sets",45:"models",209:"notes",211:"compile masks",215:"harness connectors",216:"harness entries",217:"harness types",218:"signal harnesses",225:"blankets"};
  function properties(text) { return WaffleAltiumRecords.properties(text, true, false); }
  function binaryPin(bytes) { return R.readBinaryPin(bytes); }
  function decodeBinary(bytes) {
    const records=[];
    for(let off=0;off<bytes.length;){
      const found=WaffleAltiumRecords.frame(bytes,off,4,["Incomplete schematic record header.","Schematic record extends beyond the input stream."]);
      off=found.end;
      let record;
      if(found.flag!==0){
        // The frame is intact, so a damaged pin is omitted and the records after it are still read.
        try{record=found.payload.length>=4 && found.payload[0]===2 ? binaryPin(found.payload) : {RECORD:"binary"};}
        catch{record={RECORD:"damaged binary pin"};}
      }else record=WaffleAltiumRecords.propertyRecord(found.payload,true,false);
      if(record.HEADER && !records.length)continue;
      records.push(record);
    }
    return records;
  }
  // The streams beside a library symbol's records hold what its binary pins have no room for, by the number of the pin.
  // Each becomes the fields that a text record has for it. report(name) is told of each stream with something unread.
  const PIN_STREAMS={
    pinfrac(d){return {"LOCATION.X_FRAC":d.getInt32(0,true),"LOCATION.Y_FRAC":d.getInt32(4,true),PINLENGTH_FRAC:d.getInt32(8,true)};},
    // The name's look, then the number's: 1 for a place and 16 for a font of its own, each followed by its values.
    pintextdata(d){
      const out={};let at=0;
      for(const text of ["NAME","DESIGNATOR"]){
        const flags=out["PIN"+text+"_POSITIONCONGLOMERATE"]=d.getUint8(at++);
        if(flags&1){const v=d.getInt32(at,true);at+=4;out[text+"_CUSTOMPOSITION_MARGIN"]=Math.trunc(v/1e5);out[text+"_CUSTOMPOSITION_MARGIN_FRAC"]=v%1e5;}
        if(flags&16){out[text+"_CUSTOMFONTID"]=d.getInt16(at,true);const color=d.getInt32(at+2,true);at+=6;if(color)out[text+"_CUSTOMCOLOR"]=color;}
      }
      return out;
    },
    pinfunctiondata:wideProperties, pinsymbollinewidth:wideProperties,
    pinwidetext(d){const {DESC,...rest}=wideProperties(d);if(Object.keys(rest).length)throw Error("Unread pin text.");return DESC?{DESCRIPTION:DESC}:{};},
    pindesc:()=>({})  // the rest of a description, whose start is in the pin
  };
  function wideProperties(d){
    const text=new TextDecoder("utf-16le").decode(new Uint8Array(d.buffer,d.byteOffset+4,Math.min(d.getUint32(0,true),d.byteLength-4)));
    return R.asciiPropertyRecord(text,true,false);
  }
  function addPinData(streams,folder,records,report){
    const pins=records.filter(r=>Number(r.RECORD)===2);
    for(const [key,bytes] of streams){
      const leaf=key.startsWith(folder+"/")?key.slice(folder.length+1):"";
      if(!/^pin/.test(leaf))continue;
      try{
        if(!Object.hasOwn(PIN_STREAMS,leaf))throw Error("Unknown pin stream.");
        for(let off=0;off<bytes.length;){
          const {end,payload}=R.frame(bytes,off,4,["Incomplete pin record.","Pin record extends beyond the input stream."]);off=end;
          if(payload[0]!==0xd0)continue;
          const from=2+payload[1],pin=pins[Number(String.fromCharCode(...payload.subarray(2,from)))];
          const data=WaffleZip.inflateZlib(payload.subarray(from+4),1048576,false,"Pin data");
          if(pin)Object.assign(pin,PIN_STREAMS[leaf](new DataView(data.buffer,data.byteOffset,data.byteLength)));
        }
      }catch{report(leaf);}
    }
  }
  function decodeAscii(text) {
    const records=[];
    for(const line of text.replace(/^\uFEFF/,"").split(/\r\n|\r|\n/)){
      if(!line.trim())continue;
      const r=R.asciiPropertyRecord(line,true,false);
      if(r.RECORD!==undefined)records.push(r);
    }
    if(!records.length)throw Error("This file contains no schematic records.");
    return records;
  }
  // A wire of more than 50 points has the rest in EX# and EY#. The record after it, IGNOREONLOAD, repeats
  // the rest for Altium versions that do not read those.
  function vertices(r,extra=false) {
    // Each count by itself: a negative one would hide the size of the other.
    const whole=v=>Math.max(0,Math.trunc(numeric(v))),count=whole(r.LOCATIONCOUNT),more=extra?whole(r.EXTRALOCATIONCOUNT):0;
    if(count+more>1000000 || count+more>Object.keys(r).length)throw Error("Invalid schematic point count.");
    const pts=[];
    // Altium omits zero-valued whole and fractional ordinates.
    const coordinate=key=>{
      const whole=r[key], frac=r[key+"_FRAC"];
      const invalid=value=>value!=null&&(String(value).trim()===""||!Number.isFinite(Number(value)));
      if(invalid(whole)||invalid(frac))throw Error("Invalid schematic point coordinate "+key+".");
      return mm(r,key);
    };
    for(let i=1;i<=count;i++)pts.push([coordinate("X"+i),-coordinate("Y"+i)]);
    for(let i=count+1;i<=count+more;i++)pts.push([coordinate("EX"+i),-coordinate("EY"+i)]);
    return pts;
  }
  // The two ends of a port, either of which can connect. STYLE from 4 on is vertical.
  function portEnds(r) {
    const start=at(r),end=start.slice(),width=mm(r,"WIDTH");
    if(numeric(r.STYLE)<4)end[0]+=width;else end[1]-=width;
    return [start,end];
  }
  function rectangle(r) {
    const a=at(r),b=at(r,"CORNER");
    return [a,[b[0],a[1]],b,[a[0],b[1]]];
  }
  // Arcs (12), ellipses (8) and elliptical arcs (11): points at most 8° apart and the exact curve
  // (sch-curves.js). Altium angles turn counterclockwise from +X on its Y-up sheet; Waffle's Y is down.
  function curve(r,t) {
    const [x,y]=at(r),rx=mm(r,"RADIUS"), ry=t===8||t===11?mm(r,"SECONDARYRADIUS")||rx:rx;
    if(rx<=0||ry<=0)return null;
    const full=t===8,start=full?0:numeric(r.STARTANGLE),end=full?360:numeric(r.ENDANGLE);
    const rawSpan=((end-start)%360+360)%360;
    const span=Math.round(rawSpan*1e8)/1e8 || 360;
    const n=Math.max(4,Math.ceil(span/8)),s=A.rad(start);
    const points=Array.from({length:n+1},(_,i)=>{
      const a=A.rad(start+span*i/n);return [x+rx*Math.cos(a),y-ry*Math.sin(a)];
    });
    return {points,c:[x,y],r:rx,circle:rx===ry,start,span,
      ellipse:{a:[rx*Math.cos(s),-ry*Math.sin(s)],b:[-rx*Math.sin(s),-ry*Math.cos(s)],sweep:span}};
  }
  // Bézier curves (5): cubic segments p0 c1 c2 p1 c3 c4 p2 …, sampled evenly per segment as
  // WaffleSchCurves.bezierPoints does (sch-curves.js reads the curve back from the same samples).
  function bezier(r) {
    const controls=vertices(r);
    if(controls.length<4||(controls.length-1)%3)return {points:controls};
    let longest=0;
    for(let k=0;k+3<controls.length;k+=3){let l=0;for(let i=k;i<k+3;i++)l+=Math.hypot(controls[i+1][0]-controls[i][0],controls[i+1][1]-controls[i][1]);longest=Math.max(longest,l);}
    const steps=Math.min(64,Math.max(8,Math.ceil(longest/.5))),points=[controls[0]];
    for(let k=0;k+3<controls.length;k+=3)for(let i=1;i<=steps;i++){
      const t=i/steps,u=1-t,w=[u*u*u,3*u*u*t,3*u*t*t,t*t*t],p=controls.slice(k,k+4);
      points.push([0,1].map(j=>w[0]*p[0][j]+w[1]*p[1][j]+w[2]*p[2][j]+w[3]*p[3][j]));
    }
    return {points,controlPoints:controls.map(q=>[q[0]-controls[0][0],q[1]-controls[0][1]])};
  }
  const sheetSizes=[[1150,760],[1550,1110],[2230,1570],[3150,2230],[4460,3150],[950,750],[1500,950],[2000,1500],[3200,2000],[4200,3200],[1100,850],[1400,850],[1700,1100],[990,790],[1540,990],[2060,1560],[3260,2060],[4280,3280]];
  // strokeWith, sheetSettingsWith and textPaintWith read colours with the ink() of read().
  // Altium's line widths by LINEWIDTH: Smallest (the default when absent), Small (10 mil), Medium, Large.
  const pens=[.10,.254,.508,.762],smallPen=pens[1];
  function strokeWith(ink,r,fallback="#800000"){
    return {ink:ink(r,"COLOR",fallback),width:pens[numeric(r.LINEWIDTH)]||smallPen,fill:r.AREACOLOR==null&&!isTrue(r.ISSOLID)?"#ffffb0":ink(r,"AREACOLOR","#ffffb0")};
  }
  // Altium leaves a false flag out of the sheet record. Without a sheet record the defaults (on) hold.
  const sheetFlag=(r,key)=>r.RECORD===undefined||isTrue(r[key]);
  function schLibHeader(streams,ascii){
    if(ascii!=null){
      for(const line of ascii.replace(/^\uFEFF/,"").split(/\r\n|\r|\n/)){
        if(!line.trim())continue;
        const r=R.asciiPropertyRecord(line,true,false);
        return r.HEADER?r:null;
      }
      return null;
    }
    const fh=streams?.get("fileheader");
    if(!fh?.length)return null;
    const found=R.frame(fh,0,4,["Incomplete schematic record header.","Schematic record extends beyond the input stream."]);
    return found.flag===0?R.propertyRecord(found.payload,true,false):null;
  }
  function schLibSettings(r){
    if(!r||typeof r!=="object")return null;
    const out={};
    const hasGrid=r.SNAPGRIDON!==undefined||r.SNAPGRIDSIZE!==undefined||r.SNAPGRIDSIZE_FRAC!==undefined||
      r.VISIBLEGRIDON!==undefined||r.VISIBLEGRIDSIZE!==undefined||r.VISIBLEGRIDSIZE_FRAC!==undefined;
    if(mm(r,"SNAPGRIDSIZE")>0)out.grid=mm(r,"SNAPGRIDSIZE");
    if(r.SNAPGRIDON!==undefined)out.snapGridOn=isTrue(r.SNAPGRIDON);
    else if(hasGrid)out.snapGridOn=false;
    if(mm(r,"VISIBLEGRIDSIZE")>0)out.visibleGrid=mm(r,"VISIBLEGRIDSIZE");
    if(r.VISIBLEGRIDON!==undefined)out.visibleGridOn=isTrue(r.VISIBLEGRIDON);
    else if(hasGrid)out.visibleGridOn=false;
    if(r.DISPLAY_UNIT!==undefined&&String(r.DISPLAY_UNIT).trim()!==""&&Number.isInteger(Number(r.DISPLAY_UNIT))&&Number(r.DISPLAY_UNIT)>=0)out.displayUnit=Number(r.DISPLAY_UNIT);
    return Object.keys(out).length?out:null;
  }
  function sheetSettingsWith(ink,r) {
    const standard=sheetSizes[numeric(r.SHEETSTYLE)]||sheetSizes[0];
    let [w,h]=standard.map(v=>v*.254);
    if(isTrue(r.USECUSTOMSHEET)&&mm(r,"CUSTOMX")>0&&mm(r,"CUSTOMY")>0){w=mm(r,"CUSTOMX");h=mm(r,"CUSTOMY");}
    if(numeric(r.WORKSPACEORIENTATION)===1 && w>h)[w,h]=[h,w];
    const fonts=[];
    for(let i=1;i<=Math.min(256,numeric(r.FONTIDCOUNT));i++)fonts[i-1]={
      family:(r["FONTNAME"+i]||"Arial").slice(0,100),size:Math.max(.4,Math.min(50,numeric(r["SIZE"+i],10)*.2032)),
      bold:isTrue(r["BOLD"+i]),italic:isTrue(r["ITALIC"+i]),underline:isTrue(r["UNDERLINE"+i])
    };
    // Altium writes BORDERON like the grid flags, only when on, so absent means the border is off. It is
    // read as on here only because Waffle draws zones inside the border (zoneLayout): the three Mosaic
    // template sheets leave BORDERON out, and Altium still draws their zones, which are not tied to the border.
    return {width:w,height:h,paper:R.colorHex(r.AREACOLOR)||"#fffff8",border:r.BORDERON===undefined||isTrue(r.BORDERON),
      grid:mm(r,"VISIBLEGRIDSIZE")||2.54,showGrid:sheetFlag(r,"VISIBLEGRIDON"),
      zonesX:Math.max(1,Math.min(32,numeric(r.CUSTOMXZONES,6))),zonesY:Math.max(1,Math.min(26,numeric(r.CUSTOMYZONES,4))),
      zones:r.SHEETNUMBERSPACESIZE!==undefined?numeric(r.SHEETNUMBERSPACESIZE)>0:!isTrue(r.HIDEZONES),
      font:fonts,frame:[]};
  }
  // A component's Waffle angle. Altium turns the symbol by ORIENTATION quarter turns counterclockwise
  // (Y up) and then mirrors it left to right on the sheet. Waffle reflects local X first and then
  // turns, and a reflection reverses the sense of a turn: an unmirrored part takes -90° per
  // ORIENTATION step in Waffle's Y-down frame, a mirrored one +90°. Checked on real sheets, where a
  // mirrored part at ORIENTATION 1 or 3 matches its library symbol only in this order.
  function componentAngle(r){
    const o=((numeric(r.ORIENTATION,0)%4)+4)%4;
    return (isTrue(r.ISMIRRORED)?o:(4-o)%4)*90;
  }
  function textPaintWith(ink,r,fonts,fallback="#000080",relativeAngle=0){
    const font=fonts[Math.max(0,numeric(r.FONTID,1)-1)]||{family:"Arial",size:2.032};
    const just=numeric(r.JUSTIFICATION);
    return {...font,ink:ink(r,"COLOR",fallback),align:["left","center","right"][just%3]||"left",
      baseline:["bottom","middle","top"][Math.floor(just/3)]||"bottom",angle:((-numeric(r.ORIENTATION)*90-relativeAngle)%360+360)%360};
  }
  const objectNames = {1:"Component", 2:"Pin", 3:"IEEE symbol", 4:"Text", 5:"Bézier curve", 6:"Polyline", 7:"Polygon", 8:"Ellipse",
    9:"Pie chart", 10:"Rounded rectangle", 11:"Elliptical arc", 12:"Arc", 13:"Line", 14:"Rectangle", 15:"Sheet symbol", 16:"Sheet entry",
    17:"Power port", 18:"Port", 22:"No ERC marker", 25:"Net label", 26:"Bus", 27:"Wire", 28:"Text frame", 29:"Junction",
    30:"Image", 31:"Sheet settings", 32:"Sheet name", 33:"Sheet filename", 34:"Designator", 37:"Bus entry", 39:"Sheet template", 41:"Parameter",
    43:"Parameter set", 44:"Implementation list", 45:"Implementation", 46:"Implementation map", 47:"Map definition", 48:"Parameter map",
    209:"Note", 211:"Compile mask", 215:"Harness connector", 216:"Harness entry", 217:"Harness type", 218:"Signal harness", 225:"Blanket", 226:"Hyperlink"};
  const SOLID_FILL="Its transparent fill is drawn solid.";
  // Tells whether a point is on a segment of the drawn lines, of the given kinds when named.
  function lineIndex(items) {
    const segments=items.flatMap(({kind,points})=>points.slice(1).map((q,k)=>({kind,a:points[k],b:q})));
    const grid=WaffleSpatial.create(segments,({a,b})=>[Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[0],b[0]),Math.max(a[1],b[1])],25.4);
    return (p,kinds)=>grid.query([p[0]-1e-4,p[1]-1e-4,p[0]+1e-4,p[1]+1e-4]).some(s=>(!kinds||kinds.includes(s.kind))&&A.nearSegment(p,s.a,s.b)<1e-4);
  }
  // The largest gap between a wire end and a pin that is taken as drawn on it, in mm. Sheets whose parts were
  // moved off the grid have gaps up to 0.0762 of a 10 mil unit, and the boards made from them join those pins.
  const PIN_REACH=.08*.254;
  // legacySheet reads a SchDoc as Waffle did before doc.sourceSheetVersion: without the Additional stream,
  // sheet entry offsets ten times too long, harness connectors without a side pointing right, a port on the end
  // that a wire or pin is on, long wires in two and wire ends where the file has them.
  // detail: false reads a sheet as Waffle 0.8.10 did, before doc.sourceDetailVersion: no alternate functions of a pin, a custom
  // place of its name or number also where the record does not switch it on, text frames without their fill and text height,
  // what a record leaves out not as 0 (a colour, and the type of a pin, an input), only the older field of a component's
  // kind, no designator and parameters that stand in the record of another part, and the last visible value's place.
  // wholeParts reads each part of a SchDoc as its library has it, with all gates (a SchDoc stores them with every
  // placed gate) and the library entry it was placed from (library-harvest.js).
  function read(name,streams,ascii,{appearance=true,textPlacement=2,fidelity=null,selectedImage=null,legacySheet=false,detail=!legacySheet,wholeParts=false}={}) {
    if(textPlacement && textPlacement!==1)textPlacement=2;
    if(!streams){appearance=true;textPlacement=2;} // as in pcb-import.js
    const library=[],documents=[],notes=[], placedFrom=new Set(), skipped=new Map(), simplified=new Set();
    const count=key=>skipped.set(key,(skipped.get(key)||0)+1);
    const lib=/\.schlib$/i.test(name);
    const libHeader=lib?schLibHeader(streams,ascii):null,libGrid=schLibSettings(libHeader);
    const doc=lib?null:A.sheet("schematic",name.replace(/\.schdoc$/i,""));
    // Stable ids (altium-ids.js): record UniqueIDs, else content; libraries keep fresh ids.
    const ids=doc&&globalThis.WaffleAltiumIds?WaffleAltiumIds.scope(name):null;let recs=[];
    if(ids)doc.id=ids.doc();
    if(doc&&detail)doc.sourceDetailVersion=1;
    // Altium writes no zeros: what a record leaves out is 0, for a colour black. Before the stamp it was read as the fallback,
    // which is for a malformed colour and for what has no source record.
    const omitted=(zero,fallback)=>detail?zero:fallback;
    const ink=(r,key,fallback)=>r[key]!=null?R.colorHex(r[key])||fallback:r.RECORD===undefined?fallback:omitted("#000000",fallback);
    const stroke=strokeWith.bind(null,ink),sheetSettings=sheetSettingsWith.bind(null,ink),textPaint=textPaintWith.bind(null,ink);
    if(doc){doc.sourceName=name;if(appearance)doc.schDrawing=sheetSettings({});documents.push(doc);}
    function liveString(text) {
      const name=/^\s*=(Title|CurrentDate|Revision|ProjectName)\s*$/i.exec(text)?.[1].toLowerCase();
      const expression=({title:"sheet.Title",currentdate:"sheet.CurrentDate",revision:"project.Revision",projectname:"project.Name"})[name];
      if(!expression)return null;
      const [scope,field]=expression.split(".");
      return {font:"sans",blocks:[{style:"paragraph",runs:[{type:"field",expression,binding:{scope,...(scope==="sheet"?{docId:doc.id}:{}),field:field.toLowerCase()}}]}]};
    }
    let evidence, section, additional, pinSymbols=0, pinDescriptions=0;
    const sourceName=i=>i<additional?section+"#"+i:"Additional#"+(i-additional);
    // The new-file export needs the stamp on every sheet, also for the entries drawn on it later (altium-export.js entry).
    if(doc&&!legacySheet)doc.sourceSheetVersion=1;
    function mark(i,status,object,reason) {
      if (!evidence) return;
      const old = evidence[i];
      evidence[i] = {status:old?.status === "approximated" && status === "kept" ? old.status : status,
        object:object || old?.object, reason:reason || old?.reason};
    }
    function addItem(item,record,role=item.kind) {
      if(ids)item.id=ids.record(recs[record],role,item);
      // entries: their offsets are right, whichever import read the rest of the sheet (altium-export.js entry).
      if(streams&&!lib)item.schSource={record,role,...(item.entries&&!legacySheet?{entries:1}:{})};
      doc.items.push(item);
      mark(record, "kept", item);
      fidelity?.produced?.("schematic", {file:name,object:sourceName(record)}, item);
    }
    // records: those of the FileHeader stream, then from additionalAt on those of the Additional stream.
    function parse(records,libraryStream,sourceSection,additionalAt=records.length) {
      section = sourceSection; additional = additionalAt;
      evidence = fidelity ? new Array(records.length) : null;
      // Records of another part of a placed multi-part component: [component, part] (import report only).
      const inactive = fidelity ? new Map() : null;
      recs=records;
      const components=new Map(),ports=[],sheetSymbols=new Map(),harnessConnectors=new Map(),crossRefs=new Map(),connectorLabels=new Map(),parameterSets=new Map(),modelsByRecord=new Map(),modelListsByRecord=new Map();
      const rects=new WeakSet(),pinLabels=new WeakMap();
      const sheet=records.find(r=>Number(r.RECORD)===31)||libHeader||{};
      const settings=appearance?sheetSettings(sheet):null;
      if(settings && textPlacement && streams && doc)settings.textPlacement=textPlacement;
      if(doc&&settings){
        // The snap grid and the electrical (hotspot) grid, whose size is the capture range.
        doc.schDrawing=settings;
        if(mm(sheet,"SNAPGRIDSIZE")>0)doc.grid=mm(sheet,"SNAPGRIDSIZE");
        if(!sheetFlag(sheet,"SNAPGRIDON"))doc.snapGridOn=false;
        if(mm(sheet,"HOTSPOTGRIDSIZE")>0)doc.electricalGrid=mm(sheet,"HOTSPOTGRIDSIZE");
        if(!sheetFlag(sheet,"HOTSPOTGRIDON"))doc.electricalGridOn=false;
      }
      const fonts=settings?.font||[], sheetParams=new Map();
      const pinFont=textPlacement===2 && fonts[numeric(sheet.SYSTEMFONT,1)-1];
      let activeLibraryRoot=-1,recognized=0;
      const ancestors=new Array(records.length),template=new Set();
      // Library symbols with several parts (a dual op-amp): every part is read as a gate. What a record
      // adds to its component is tagged with the record's part (0, shared on every gate, stays untagged).
      let tagging=null;
      const tag=()=>{
        if(!tagging)return;
        const {c,part,alt,displayMode,s,p,x}=tagging;
        for(const list of [[c.symbol.shapes,s],[c.symbol.pins,p],[c.pinText,x]])for(let k=list[1];k<list[0].length;k++){
          if(part)list[0][k].part=part;
          if(alt!==undefined)list[0][k].alt=alt;
          if(displayMode!==undefined)list[0][k].displayMode=displayMode;
        }
      };
      // Parameter sets (Altium directives) become signal directive fields on the wire, or the net
      // label, at their location (signals.js §7): ClassName is a net class (an exact net tag),
      // DifferentialPair a leg of the pair named by the net without its P/N suffix, and
      // DifferentialPairClassName a tag on that pair. Run after ports have become net labels.
      function directives(sets){
        if(!sets.size)return;
        let graph=null,pinByKey=null,wireByNet=null,labelByNet=null;
        const nets=()=>{if(!graph)try{graph=A.connectivity(doc,footprints);}catch{graph={byWire:new Map(),byPin:new Map()};}return graph;};
        const netOf=item=>item.kind==="netlabel"?item.text:nets().byWire.get(item.id)||"";
        const label=i=>i.kind==="netlabel"&&!globalThis.WaffleSchObjects?.isBus?.(i.text);
        const wireSegs=[],busSegs=[],labelByKey=new Map();
        for(const i of doc.items){
          if(i.kind==="wire")for(let k=1;k<i.points.length;k++)wireSegs.push({w:i,a:i.points[k-1],b:i.points[k]});
          else if(i.kind==="bus")for(let k=1;k<i.points.length;k++)busSegs.push({a:i.points[k-1],b:i.points[k]});
          else if(label(i)){const pk=A.pointKey([i.x,i.y]);if(!labelByKey.has(pk))labelByKey.set(pk,i);}
        }
        const segBox=({a,b})=>[Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[0],b[0]),Math.max(a[1],b[1])];
        const wireGrid=WaffleSpatial.create(wireSegs,segBox,25.4);
        let busGrid=null;
        const wireAt=p=>Number.isFinite(p[0])&&Number.isFinite(p[1])?wireGrid.query([p[0]-1e-4,p[1]-1e-4,p[0]+1e-4,p[1]+1e-4]).find(s=>A.nearSegment(p,s.a,s.b)<1e-4)?.w||null:null;
        const busAt=p=>busSegs.length&&Number.isFinite(p[0])&&Number.isFinite(p[1])&&(busGrid||=WaffleSpatial.create(busSegs,segBox,25.4)).query([p[0]-1e-4,p[1]-1e-4,p[0]+1e-4,p[1]+1e-4]).some(s=>A.nearSegment(p,s.a,s.b)<1e-4);
        // Altium applies a directive on a pin end to that pin's net. Waffle keeps it on a wire or net
        // label of the net; the native writer has no record for a stand-alone directive item.
        const pinAt=p=>{
          if(!pinByKey){
            pinByKey=new Map();
            for(const i of doc.items)if(i.kind==="part")for(const pin of A.pins(i,footprints.get(i.def),"schematic")){
              const pk=A.pointKey(pin.at);
              if(!pinByKey.has(pk))pinByKey.set(pk,{name:i.ref+"-"+pin.number,net:nets().byPin.get(i.id+"/"+pin.number)||""});
            }
          }
          return pinByKey.get(A.pointKey(p))||null;
        };
        const targetByNet=net=>{
          if(!wireByNet){
            wireByNet=new Map();labelByNet=new Map();
            for(const i of doc.items){
              if(i.kind==="wire"){const n=netOf(i);if(n&&!wireByNet.has(n))wireByNet.set(n,i);}
              else if(label(i)&&i.text&&!labelByNet.has(i.text))labelByNet.set(i.text,i);
            }
          }
          return wireByNet.get(net)||labelByNet.get(net)||null;
        };
        const NI=globalThis.WaffleNetIntent,key=q=>q.name.toUpperCase();
        // The pair is the net name without its polarity suffix (CAN_P → CAN), as Altium names it.
        const legOf=net=>{
          if(NI?.polarity){const p=NI.polarity(net);return p&&{base:String(p.stem||"").replace(/^.*\//,"")||net,polarity:p.known===false?0:p.polarity};}
          const m=/^(.+?)[_\-.]?([PN+-])$/i.exec(net);
          return m&&{base:m[1],polarity:/[P+]/i.test(m[2])?1:-1};
        };
        const legs=[];
        for(const set of sets.values()){
          const p=at(set.record),out=set.out=new Map(),drop=(q,why)=>out.set(q.index,["dropped",why]);
          let target=set.target=wireAt(p)||labelByKey.get(A.pointKey(p));
          const pin=!target&&pinAt(p);
          if(pin?.net){
            target=set.target=targetByNet(pin.net);
            if(target)set.note="The directive is on pin "+pin.name+"; a wire or net label of its net "+pin.net+" carries it.";
          }
          if(!target){
            set.why=pin?"The directive is on pin "+pin.name+", and its net"+(pin.net?" "+pin.net:"")+" has no wire or net label on this sheet to carry it. "+
                "Waffle's native format has no stand-alone directive record that this or earlier releases could save.":
              busAt(p)?"Directives on buses are not translated; place one on each member wire.":
              "The directive is not attached to a wire, net label or pin in the source. Altium applies an unattached directive to no net.";
            for(const q of set.params)drop(q,set.why);
            continue;
          }
          const net=netOf(target),pair=set.params.find(q=>key(q)==="DIFFERENTIALPAIR"&&isTrue(q.text)),leg=pair&&net?legOf(net):null;
          for(const q of set.params){
            const k=key(q),text=q.text.trim();
            if(k==="CLASSNAME"&&text){
              target.netClass=[...new Set([...String(target.netClass||"").split(",").map(x=>x.trim()).filter(Boolean),text])].join(",");
              out.set(q.index,["kept"]);
            }else if(k==="DIFFERENTIALPAIR"){
              if(q!==pair)drop(q,"DifferentialPair is not True.");
              else if(!leg)drop(q,"The net"+(net?" "+net:"")+" has no _P/_N or +/- suffix to name its differential pair.");
              else legs.push({set,target,net,...leg,param:q});
            }else if(k==="DIFFERENTIALPAIRCLASSNAME"&&text){
              if(leg){target.tags=[...new Set([...(target.tags||[]),text])];out.set(q.index,["kept"]);}
              else drop(q,pair?"The differential pair could not be named.":"A differential pair class needs DifferentialPair=True in the same directive.");
            }else drop(q,"Directive parameter "+q.name.slice(0,40)+" is not translated (only ClassName, DifferentialPair and DifferentialPairClassName are)."+(k==="RULE"?" Recreate the rule in Waffle's rules.":""));
          }
        }
        // Legs pair by base name: an explicit polarity when the two names tell it, else Waffle's assumption.
        const groups=new Map();
        for(const leg of legs){const k=leg.base.toLowerCase();if(!groups.has(k))groups.set(k,[]);groups.get(k).push(leg);}
        for(const group of groups.values()){
          const nets=[...new Set(group.map(l=>l.net))];
          let sign=null;
          if(nets.length===2){
            const o=NI?.orient?.(nets);
            if(o)sign=o.known===false?null:new Map([[o.positive,1],[o.negative,-1]]);
            else{const a=group.find(l=>l.net===nets[0]).polarity,b=group.find(l=>l.net===nets[1]).polarity;if(a&&a===-b)sign=new Map([[nets[0],a],[nets[1],b]]);}
          }else if(nets.length===1&&group[0].polarity)sign=new Map([[nets[0],group[0].polarity]]);
          for(const leg of group){
            const polarity=sign?.get(leg.net),t=leg.target;
            if(polarity){t.signal=leg.base;t.polarity=polarity;leg.set.out.set(leg.param.index,["kept"]);}
            else{t.diffPair=leg.base;leg.set.out.set(leg.param.index,["approximated","Polarity of "+leg.net+" is not told by its name; Waffle assumes it."]);}
            if(nets.length!==2)leg.set.note="Differential pair "+leg.base+" has "+(nets.length<2?"only one net with a directive (":"more than two nets (")+nets.join(", ")+").";
          }
        }
        for(const set of sets.values()){
          const rows=[...set.out.values()],dropped=rows.filter(r=>r[0]==="dropped").length;
          for(const q of set.params){const [status,why]=set.out.get(q.index);mark(q.index,status,status==="dropped"?null:set.target,why);}
          if(!set.target||dropped===rows.length){mark(set.index,"dropped",null,set.why||"None of its parameters is translated.");continue;}
          const why=set.note||(dropped?dropped+" of its "+rows.length+" parameters "+(dropped>1?"are":"is")+" not translated.":rows.find(r=>r[1])?.[1]);
          mark(set.index,why?"approximated":"kept",set.target,why);
        }
      }
      // A wire end closer than PIN_REACH to one pin, and not on it, runs on to that pin: the wire gets one more
      // point, so what is drawn along it stays on it. Left alone where another pin or wire end is as close, or
      // where the pin has anything else on it that can connect, so no two nets are joined.
      function joinNearPins(pins,met){
        const ends=[],wires=[],taken=new Set(ports.flatMap(p=>portEnds(p.record).map(A.pointKey)));
        for(const i of doc.items){
          if(i.kind==="wire"){wires.push(i);for(const at of [i.points[0],i.points.at(-1)])ends.push({at,wire:i});}
          else if(i.kind==="netlabel"||i.kind==="junction")taken.add(A.pointKey([i.x,i.y]));
          else if(i.entries)for(const e of [...i.entries,...(i.kind==="harnessconnector"?[i]:[])])taken.add(A.pointKey(WaffleSchObjects.entryPoint(i,e)));
        }
        const loose=ends.filter(e=>!met.has(A.pointKey(e.at)));
        if(!loose.length||!pins.length)return;
        const near=list=>{
          const grid=WaffleSpatial.create(list,({at:[x,y]})=>[x,y,x,y]);
          return ([x,y])=>grid.query([x-PIN_REACH,y-PIN_REACH,x+PIN_REACH,y+PIN_REACH]).filter(q=>Math.hypot(q.at[0]-x,q.at[1]-y)<=PIN_REACH);
        };
        const pinsAt=near(pins);
        let joined=0,endsAt,onWire;
        for(const {at:end,wire} of loose){
          const [pin,...more]=pinsAt(end);
          if(!pin||more.length||pin.hidden||taken.has(A.pointKey(pin.at))||(endsAt||=near(ends))(pin.at).some(e=>!A.same(e.at,end)))continue;
          if((onWire||=lineIndex(wires))(pin.at))continue;
          if(A.same(wire.points[0],end))wire.points.unshift(pin.at.slice());else wire.points.push(pin.at.slice());
          taken.add(A.pointKey(pin.at));joined++;
        }
        if(joined)simplified.add(joined+" wire end"+(joined>1?"s":"")+" up to 0.8 mil from a pin "+(joined>1?"were":"was")+" extended to it.");
      }
      for(let idx=0;idx<records.length;idx++){
        tag();tagging=null;
        const r=records[idx],t=Number(r.RECORD);
        const kept = obj => mark(idx, "kept", obj);
        const approximated = reason => mark(idx,"approximated",null,reason);
        const dropped = reason => mark(idx,"dropped",null,reason);
        // Altium bookkeeping with no Waffle meaning. The original file keeps it.
        const inapplicable = reason => mark(idx,"notApplicable",null,reason);
        const owner=r.OWNERINDEX===undefined?(libraryStream?activeLibraryRoot:-1):numeric(r.OWNERINDEX,-1);
        const ancestor=owner>=0 && owner<idx ? ancestors[owner] : undefined;
        if(t===39 || template.has(owner)){
          template.add(idx);
          if(!appearance){if(t===39)count("sheet templates");continue;}
          if(!doc || t===39 || (sheet.SHOWTEMPLATEGRAPHICS!==undefined&&!isTrue(sheet.SHOWTEMPLATEGRAPHICS)))continue;
          const picture=settings.frame, before=picture.length;
          if(t===4 && !isTrue(r.ISHIDDEN))picture.push({kind:"text",...xy(at(r)),text:r.TEXT||"",...textPaint(r,fonts,"#000000")});
          else if([6,7,13,14].includes(t)){
            const points=t===13?[at(r),at(r,"CORNER")]:t===14?rectangle(r):vertices(r);
            if(points.length>1)picture.push({kind:"path",points,closed:t===7||t===14,solid:isTrue(r.ISSOLID),...stroke(r,"#000000")});
          }else if(t===30)count("template images");
          else count("template "+(recordNames[t]||"record type "+t));
          if(picture.length>before)kept(picture.at(-1));
          continue;
        }
        if(t===1){
          const defName=r.LIBREFERENCE||r.DESIGNITEMID||"Symbol";
          const modes=v=>Math.min(256,Math.max(0,Math.trunc(v))); // Altium has 255 alternate modes at most
          const modeCount=modes(numeric(r.DISPLAYMODECOUNT,1))||1,mode=Math.min(255,modes(numeric(r.DISPLAYMODE))),totalModes=Math.max(modeCount,mode+1),alternate=totalModes>1;
          const displayModes=totalModes>2?Array.from({length:totalModes},(_,i)=>i===0?"Normal":i===1?"De Morgan":"Mode "+(i+1)):null;
          const c={origin:at(r),activePart:numeric(r.CURRENTPARTID,1)||1,partCount:numeric(r.PARTCOUNT),mode,modeCount:totalModes,
            angle:libraryStream?0:componentAngle(r),mirror:!libraryStream&&isTrue(r.ISMIRRORED),
            symbol:alternate?{shapes:[],pins:[],alternate:true,...(displayModes?{displayModes}:{})}:{shapes:[],pins:[]},params:Object.create(null),paramNames:Object.create(null),paramExact:Object.create(null),refExact:false,prefix:"U",ref:"",value:"",name:defName,
            footprintName:"",desc:r.COMPONENTDESCRIPTION||"",index:idx,pinText:[],captions:[],kind:R.componentKind(detail?r:{COMPONENTKIND:r.COMPONENTKIND}),pinRanges:[],library:String(r.SOURCELIBRARYNAME||"").split(/[\\/]/).pop()};
          if(!libraryStream)placedFrom.add(R.libraryPart(r.SOURCELIBRARYNAME,defName));
          kept();ancestors[idx]=c;components.set(idx,c);activeLibraryRoot=idx;recognized++;continue;
        }
        ancestors[idx]=ancestor;
        if(isTrue(r.IGNOREONLOAD) && numeric(records[idx-1]?.EXTRALOCATIONCOUNT)>0 && !legacySheet){inapplicable("The rest of a long wire, repeated for older Altium versions.");continue;}
        const c=ancestor || (libraryStream ? components.get(activeLibraryRoot) : null);
        const ownerPart=numeric(r.OWNERPARTID,-1),gates=(libraryStream||wholeParts) && c && c.partCount>2;
        const recMode=numeric(r.OWNERPARTDISPLAYMODE);
        const modeMatch=c && (c.symbol.alternate ? (recMode>=0 && recMode<c.modeCount) : recMode===c.mode);
        const componentWide=c && detail && (t===34 || (t===41 && (libraryStream || owner===c.index)));
        const partMatch=c && (gates || componentWide || ownerPart<=0 || ownerPart===c.activePart);
        if(c && (!partMatch || !modeMatch)){
          dropped("Inactive component part or alternate display mode.");
          if(inactive && doc && !libraryStream && recMode===c.mode)inactive.set(idx,[c,ownerPart]);
          if(libraryStream)simplified.add("Only the active part and display mode of multi-part symbols are available.");
          continue;
        }
        if((gates && ownerPart>0) || c?.symbol.alternate)
          tagging={c,part:gates&&ownerPart>0?ownerPart:0,alt:c.symbol.alternate?(recMode<=1?recMode>0:undefined):undefined,displayMode:c.symbol.displayModes?recMode:undefined,s:c.symbol.shapes.length,p:c.symbol.pins.length,x:c.pinText.length};
        if(t===31){
          if(doc&&settings){
            kept(settings);
            // Waffle's zones are 5.08 mm wide, Altium's default.
            const lost=[isTrue(r.TITLEBLOCKON)&&"Altium's standard title block is not drawn.",
              isTrue(r.USECUSTOMSHEET)&&r.CUSTOMMARGINWIDTH!==undefined&&Math.abs(mm(r,"CUSTOMMARGINWIDTH")-5.08)>1e-3&&"The margin width of the sheet is not kept."].filter(Boolean);
            if(lost.length)approximated(lost.join(" "));
          }
          recognized++;continue;
        }
        if([44,46,47,48].includes(t)){
          const impl=t===44?null:(t===47?(modelListsByRecord.get(owner)||modelsByRecord.get(owner)):modelsByRecord.get(owner))||(libraryStream&&c?.lastImpl)||null;
          if((t===46||t===48)&&impl)modelListsByRecord.set(idx,impl);
          if(t===47){
            const schPin=String(r.DESINTF??"").trim();
            const count=numeric(r.DESIMPCOUNT,-1);
            let pads=[];
            if(count>=0||r.DESIMP0!=null){
              const limit=Math.min(count>=0?count:16,4096);
              for(let k=0;k<limit;k++){
                const v=r["DESIMP"+k];
                if(v!=null&&String(v).trim()!=="")pads.push(String(v).trim());
                else if(count<0)break;
              }
            }else if(r.DESIMP!=null){
              pads=String(r.DESIMP).split(/[,;]/).map(s=>s.trim()).filter(Boolean);
            }
            if(impl&&schPin){impl.pinMap[schPin]=pads;kept(impl.pinMap);recognized++;}
            else inapplicable("Altium pin-to-pad map without an owning model.");
            continue;
          }
          // Containers: their models, maps and parameters are reported as their own records.
          inapplicable(t===44?"Altium's list of the component's models. Each model is reported separately.":
            t===46?"Altium's list of a model's pin-to-pad maps. Each map entry is reported separately.":"Altium's list of a model's parameters. Each parameter is reported separately.");
          continue;
        }
        if(t===45){
          const type=(r.MODELTYPE||"PCBLIB").toUpperCase(),dataFiles=[];
          const dfCount=numeric(r.DATAFILECOUNT,-1);
          for(let k=0;k<Math.min(dfCount>=0?dfCount:16,256);k++){
            const ent=r["MODELDATAFILEENTITY"+k],kind=r["MODELDATAFILEKIND"+k];
            if(ent==null&&kind==null){if(dfCount<0)break;continue;}
            dataFiles.push({entity:ent||"",kind:kind||""});
          }
          const impl=c?{index:idx,type,name:type==="PCBLIB"?WaffleAltiumRecords.fullName(r.MODELNAME||"",r.DESCRIPTION):r.MODELNAME||"",isCurrent:isTrue(r.ISCURRENT),description:r.DESCRIPTION||"",
            dataFiles,pinMap:Object.create(null),params:Object.create(null)}:null;
          if(impl){modelsByRecord.set(idx,impl);c.lastImpl=impl;}
          const footprint=c && type==="PCBLIB";
          if(footprint){
            if(impl)(c.pcblibImpls||=[]).push(impl);
            if(!c.footprintName || isTrue(r.ISCURRENT)){
              // A current footprint replaces an alternate read before it; the earlier alternate is still retained.
              if(c.footprintRecord!=null)mark(c.footprintRecord,"approximated",null,"Alternate footprint name retained as a component association.");
              c.footprintName=impl?.name||"";c.footprintRecord=c.footprintName?idx:null;c.pcblibImpl=impl;
              if(c.footprintName)approximated("Footprint name retained as a component association.");
            }else if(r.MODELNAME){
              approximated("Alternate footprint name retained as a component association.");
            }
          }else if(impl && type!=="PCBLIB"){(c.models||=[]).push(impl);kept(impl);recognized++;}
          else if(impl && !c.pcblibImpl)c.pcblibImpl=impl;
          continue;
        }
        const position=at(r),local=p=>c?delta(p,c.origin):p;
        // A parameter set is a directive: its parameters apply to the wire under its location.
        if(t===43 && doc && !c){parameterSets.set(idx,{index:idx,record:r,params:[]});recognized++;continue;}
        if(t===41 && parameterSets.has(owner)){parameterSets.get(owner).params.push({index:idx,name:String(r.NAME||""),text:String(r.TEXT??"")});continue;}
        if(t===34 || t===41){
          if(t===41 && doc && appearance && textPlacement===2 && r.NAME?.toUpperCase()==="CROSSREF" && [17,18].includes(Number(records[owner]?.RECORD))){
            if(!isTrue(r.ISHIDDEN) && r.TEXT){
              if(!crossRefs.has(owner))crossRefs.set(owner,[]);
              crossRefs.get(owner).push({...textPaint(r,fonts),at:position,text:r.TEXT});kept();
            }
            continue;
          }
          if(!c&&t===41&&r.NAME&&doc){sheetParams.set(r.NAME.toUpperCase(),r.TEXT||"");approximated("Sheet parameter used for resolving template text.");}
          const ownerRecord=Number(records[owner]?.RECORD);
          if(t===41 && ownerRecord===2){
            if(/^PinUniqueId$/i.test(r.NAME||""))inapplicable("Altium's identifier for this pin. Waffle identifies a pin by its component and number.");
            else dropped("Parameters of a pin are not kept.");
            continue;
          }
          if(t===41 && ownerRecord===48 && /^Available Preview Images$/i.test(r.NAME||"")){inapplicable("Altium's list of preview images for this model.");continue;}
          const implModel=t===41 && ownerRecord===48 ? modelListsByRecord.get(owner) : null;
          if(implModel){
            if(r.NAME&&implModel.type==="PCBLIB")dropped("Parameters of a footprint model are not kept.");
            else if(r.NAME){implModel.params[r.NAME]=R.decodeParamText?R.decodeParamText(r.TEXT??""):(r.TEXT??"");kept(implModel.params);}
            else inapplicable("Unnamed model parameter.");
            continue;
          }
          if(c && (libraryStream || owner===c.index)){
            kept();
            if(libraryStream && !isTrue(r.ISHIDDEN))approximated("A component keeps the text's value, not its position, font or visibility.");
            const exactPart=gates || ownerPart<=0 || ownerPart===c.activePart;
            // Names keep Altium's spelling ("Manufacturer Part Number"); lookups match them in any case.
            const field=(r.NAME||"").toUpperCase(),key=c.paramNames[field]??=r.NAME||"";
            if(t===34){
              if(exactPart || !c.refExact){
                c.ref=r.TEXT||"";c.prefix=c.ref.match(/^[^0-9?]+/)?.[0]||"U";c.refAt=local(position);c.showRef=!isTrue(r.ISHIDDEN);if(appearance)c.refPaint=textPaint(r,fonts,"#000080",c.angle);
                if(exactPart)c.refExact=true;
              }
            }else if(exactPart || !c.paramExact[field]){
              c.params[key]=r.TEXT||"";
              if(exactPart)c.paramExact[field]=true;
              if(detail)c.captions=c.captions.filter(x=>x.field!==field);
              if(appearance && textPlacement && doc && !isTrue(r.ISHIDDEN) && r.NAME && r.TEXT){
                c.captions.push({name:r.NAME,field,key,text:r.TEXT,at:local(position),paint:textPaint(r,fonts,"#000080",c.angle),showName:isTrue(r.SHOWNAME)});
              }
              if(field==="VALUE"||field==="COMMENT"){
                const visible=!isTrue(r.ISHIDDEN);
                // Prioritize exact part > visible > Comment > Value so a hidden Value parameter never clobbers Comment's placement/font.
                const rank=(exactPart?4:0)|(visible?2:0)|(field==="COMMENT"?1:0);
                if(detail?rank>(c.valueRank??-1) || (rank===c.valueRank && c.valueField===field):visible || !c.valueAt){
                  c.valueAt=local(position);if(appearance)c.valuePaint=textPaint(r,fonts,"#000080",c.angle);
                  c.valueRank=rank;c.valueField=field;
                }
                if(exactPart){
                  c.showValue=c.valueExact ? (Boolean(c.showValue) || visible) : visible;
                  c.valueExact=true;
                }else if(!c.valueExact){
                  c.showValue=Boolean(c.showValue) || visible;
                }
              }
            }
          }
          continue;
        }
        function graphic(points,closed=false,fill=false){
          if(points.length<2)return;
          const paint=appearance?{schPaint:stroke(r)}:{};
          if(c){c.symbol.shapes.push({...path(points.map(local),closed,fill),...paint});kept(c.symbol.shapes.at(-1));}
          else if(doc)addItem({id:A.id(),kind:"graphic",points:closed?[...points,points[0]]:points,...paint,...(appearance?{closed,fill}:{})},idx);
          recognized++;
        }
        if(t===2 && c){
          const flags=numeric(r.PINCONGLOMERATE), rotation=flags&3, len=mm(r,"PINLENGTH");
          const direction=[[1,0],[0,-1],[-1,0],[0,1]][rotation];
          const start=local(position),end=[start[0]+len*direction[0],start[1]+len*direction[1]];
          const number=String(r.DESIGNATOR??""),pinName=r.NAME||"";
          const hidden=Boolean(flags&4), s0=c.symbol.shapes.length, x0=c.pinText.length;
          const connectTo=hidden&&r.CONNECTTO?String(r.CONNECTTO).trim():"";
          if(hidden&&!pinName&&!connectTo)simplified.add("Hidden pins retain their locations. Implicit hidden-pin net assignments require review.");
          const swap=r.SWAPIDPIN!=null?String(r.SWAPIDPIN).trim():"";
          const swapPart=R.parseSwapIdPart(r.SWAPIDPART),alternates=R.pinAlternates(r,pinName);
          const nameUse=numeric(r.PINNAME_POSITIONCONGLOMERATE),numberUse=numeric(r.PINDESIGNATOR_POSITIONCONGLOMERATE);
          c.symbol.pins.push({...xy(end),number,name:pinName,hidden,electrical:r.ELECTRICAL==null?omitted(0,4):numeric(r.ELECTRICAL,4),...(connectTo?{connectTo}:{}),...(swap&&swap!=="0"?{swapGroup:swap}:{}),...(swapPart?{partSwapGroup:swapPart.group,...(swapPart.seq?{partSwapSeq:swapPart.seq}:{})}:{}),...(flags&8?{}:{showName:false}),...(flags&16?{}:{showDesignator:false}),...(alternates.length&&detail?{alternates}:{})});
          kept(c.symbol.pins.at(-1));if(hidden&&!pinName&&!connectTo)approximated("Implicit hidden-pin net assignment requires review.");
          const symbols=["INNER","INNEREDGE","OUTER","OUTEREDGE"].some(k=>numeric(r["SYMBOL_"+k])>0),described=!!String(r.DESCRIPTION??"").trim();
          if(symbols)pinSymbols++;
          if(described)pinDescriptions++;
          const lost=[symbols&&"The pin's symbol (a dot, a clock) is not drawn.",described&&"The pin's description is not kept.",
            !hidden&&(flags&8&&nameUse&14||flags&16&&numberUse&14)&&"The turn of the pin's own text is not kept.",
            !hidden&&(flags&8&&nameUse&16&&r.NAME_CUSTOMCOLOR!=null||flags&16&&numberUse&16&&r.DESIGNATOR_CUSTOMCOLOR!=null)&&"The colour of the pin's own text is not kept."].filter(Boolean);
          if(lost.length)approximated(lost.join(" "));
          if(!hidden){
            // A pin record has no width. Altium draws the pin line with the Small pen, the same as a Small wire.
            if(len>0)c.symbol.shapes.push({...path([start,end]),...(appearance?{schPaint:{...stroke(r,"#000000"),width:smallPen}}:{})});
            if(appearance && (flags&24)){
              const pin={start,end,name:flags&8?pinName:"",number:flags&16?number:"",direction};
              if(pinFont){
                const nameFont=fonts[numeric(r.NAME_CUSTOMFONTID)-1],numberFont=fonts[numeric(r.DESIGNATOR_CUSTOMFONTID)-1];
                if((nameUse&16) && nameFont)pin.nameFont=nameFont;
                if((numberUse&16) && numberFont)pin.numberFont=numberFont;
              }
              // A custom position moves the text along the pin from the body end (Altium's defaults:
              // name 70 mil inside, number 80 mil outside; sch-appearance.js pinText).
              const placed=(use,margin)=>margin!=null&&(use&1||!detail);
              if(placed(nameUse,r.NAME_CUSTOMPOSITION_MARGIN))pin.nameMargin=-mm(r,"NAME_CUSTOMPOSITION_MARGIN");
              if(placed(numberUse,r.DESIGNATOR_CUSTOMPOSITION_MARGIN))pin.numberMargin=mm(r,"DESIGNATOR_CUSTOMPOSITION_MARGIN");
              c.pinText.push(pin);
            }
            // Horizontal pin labels stay inside the body in symbol-local axes so rotated and mirrored
            // placements share one library definition.
            const localDir=(c.mirror?q=>[-q[0],q[1]]:q=>q)(A.rotate(direction,-c.angle)).map(v=>Math.round(v));
            if((flags&8) && pinName && localDir[0]){
              const shape={kind:"text",x:0,y:0,text:pinName,size:1.35,style:"body",...(appearance?{schPaint:{pinNameFallback:true}}:{})};
              pinLabels.set(shape,{start,direction});
              c.symbol.shapes.push(shape);
            }
          }
          if(c.symbol.alternate)c.pinRanges.push({pinIdx:c.symbol.pins.length-1,s0,s1:c.symbol.shapes.length,x0,x1:c.pinText.length,alt:recMode>0,start,end});
          recognized++;continue;
        }
        const clear=[7,8,10,14].includes(t)&&isTrue(r.ISSOLID)&&isTrue(r.TRANSPARENT);
        const unlike=[6,7,8,10,11,12,13,14].includes(t)?[t===10&&"Rounded rectangles use square corners.",clear&&SOLID_FILL,
          numeric(r.LINESTYLEEXT??r.LINESTYLE)>0&&"Its dashed line is drawn solid.",(numeric(r.STARTLINESHAPE)||numeric(r.ENDLINESHAPE))&&"The shapes at the ends of the line are not drawn."].filter(Boolean):[];
        if(unlike.length)approximated(unlike.join(" "));
        if(t===6||t===7){graphic(vertices(r),t===7,isTrue(r.ISSOLID));continue;}
        if(t===13){graphic([position,at(r,"CORNER")]);continue;}
        if(t===10||t===14){graphic(rectangle(r),true,isTrue(r.ISSOLID));if(c)rects.add(c.symbol.shapes.at(-1));if(t===10){simplified.add("Rounded rectangles use square corners.");}continue;}
        if([8,11,12].includes(t)){
          const g=curve(r,t),closed=t===8,fill=isTrue(r.ISSOLID),paint=appearance?{schPaint:stroke(r)}:{};
          if(!g)continue;
          if(c){
            // A full circle is a circle shape. Circular arcs use the symbol editor's arc
            // (screen degrees, clockwise from start to end); other ellipses carry an ellipse.
            const turn=v=>(v%360+360)%360,from=turn(-(g.start+g.span));
            const shape=g.circle&&closed?{kind:"circle",...xy(local(g.c)),r:g.r,style:"body",fill,...paint}:
              {...path(g.points.map(local),closed,fill),...(g.circle?{arc:{...xy(local(g.c)),r:g.r,start:from,end:from+g.span}}:
                {ellipse:g.ellipse}),...paint};
            c.symbol.shapes.push(shape);kept(shape);
          }else if(doc)addItem({id:A.id(),kind:"graphic",points:g.points,...(g.circle?{arc:{kind:"arc",c:g.c,r:g.r,start:g.start,end:g.start+g.span,ccw:true}}:{ellipse:g.ellipse}),
            ...paint,...(appearance?{closed,fill}:{})},idx);
          recognized++;continue;
        }
        if(t===5){
          const g=bezier(r);
          if(!g.controlPoints){graphic(g.points);approximated("A Bézier curve with "+g.points.length+" points is drawn through its points.");continue;}
          const paint=appearance?{schPaint:stroke(r)}:{},exact={bezier:{controlPoints:g.controlPoints}};
          if(c){const shape={...path(g.points.map(local)),...exact,...paint};c.symbol.shapes.push(shape);kept(shape);}
          else if(doc)addItem({id:A.id(),kind:"graphic",points:g.points,...exact,...paint,...(appearance?{closed:false,fill:false}:{})},idx);
          recognized++;continue;
        }
        if(t===27 && doc && !c){
          const points=vertices(r,!legacySheet);if(points.length>=2)addItem({id:A.id(),kind:"wire",points,...(appearance?{schPaint:stroke(r,"#000080")}:{})},idx);
          recognized++;continue;
        }
        if(t===29 && doc && !c){addItem({id:A.id(),kind:"junction",...xy(position),...(appearance?{schPaint:{ink:ink(r,"COLOR","#800000")}}:{})},idx);recognized++;continue;}
        if(t===18 && doc && !c){
          const text=[r.NAME,r.TEXT].find(value=>value?.trim());
          const harnessType=r.HARNESSTYPE?String(r.HARNESSTYPE).trim():"";
          if(text){ports.push({record:r,index:idx,text,harnessType});approximated("Port represented by a net label."+(numeric(r.BORDERWIDTH)?" Its border width is not kept.":""));}else count("unnamed ports");
          recognized++;continue;
        }
        if(t===30 && doc && !c && selectedImage && /^notebook-[0-9a-f]{64}\.png$/.test(r.FILENAME||"")){
          const bytes=selectedImage(r.FILENAME);
          const corner=at(r,"CORNER"),w=Math.abs(corner[0]-position[0]),h=Math.abs(corner[1]-position[1]);
          if(w>0&&h>0){
            const origin={x:Math.min(position[0],corner[0]),y:Math.min(position[1],corner[1])};
            if(bytes)addItem({id:A.id(),kind:"image",...origin,w,h,name:"Altium image.png",src:bytes.src,extent:bytes.extent},idx);
            else{
              const fallback={id:A.id(),kind:"textframe",...origin,w,h,text:"Schematic image unavailable"};
              addItem(fallback,idx);
              mark(idx,"approximated",fallback,"The selected project files do not include the referenced image.");
            }
            recognized++;continue;
          }
        }
        // Text (4) and hyperlinks (226) carry an optional URL: an Altium hyperlink is a text that opens it.
        if([4,17,25,226].includes(t)){
          const hyper=t===226,linked=(t===4||hyper)&&typeof r.URL==="string"&&r.URL.trim()?r.URL.trim():"";
          if(hyper&&!r.TEXT&&linked)r.TEXT=linked;
          if(!isTrue(r.ISHIDDEN) && r.TEXT){
            const paint=appearance?textPaint(r,fonts,"#000080",c?.angle||0):null;
            if(c){c.symbol.shapes.push({kind:"text",...xy(local(position)),text:r.TEXT,size:1.8,style:"body",...(paint?{schPaint:paint}:{})});kept(c.symbol.shapes.at(-1));
              if(libraryStream&&isTrue(r.ISMIRRORED))approximated("The mirrored text is drawn unmirrored.");}
            else if(doc){
              if(paint&&t===17)Object.assign(paint,{type:"power",style:numeric(r.STYLE),direction:numeric(r.ORIENTATION),showName:isTrue(r.SHOWNETNAME)});
              const item={id:A.id(),kind:t===4||hyper?"label":"netlabel",...xy(position),text:r.TEXT,...(linked?{url:linked}:{}),...(paint?{schPaint:paint}:{})};
              const rich=(t===4||hyper) && liveString(r.TEXT);
              if(rich) {item.kind="textframe";Object.assign(item,{w:Math.max(22,String(r.TEXT).length*2),h:5,border:false,richText:rich});}
              addItem(item,idx);
              if(t===17 && paint && textPlacement===2 && isTrue(r.ISCROSSSHEETCONNECTOR)){
                Object.assign(paint,pinFont||{},{offSheet:true});connectorLabels.set(idx,item);
              }
            }
          }
          if(t===17&&!appearance)simplified.add("Power ports use net labels.");
          recognized++;continue;
        }
        if((t===28 || t===209) && doc && !c) {
          const end=at(r,"CORNER"),x=Math.min(position[0],end[0]),y=Math.min(position[1],end[1]),
            value=String(r.TEXT || "").replace(/~1/g,"\n"),richText=liveString(value);
          if(richText&&appearance&&detail)richText.blocks[0].runs[0].color=ink(r,"TEXTCOLOR","#000000");
          addItem({id:A.id(),kind:"textframe",x,y,w:Math.max(.1,Math.abs(end[0]-position[0])),h:Math.max(.1,Math.abs(end[1]-position[1])),
            text:value,border:isTrue(r.SHOWBORDER),...(appearance&&detail?{...(isTrue(r.ISSOLID)?{fill:ink(r,"AREACOLOR","#ffffff")}:{}),size:textPaint(r,fonts).size,schPaint:{ink:ink(r,"COLOR","#000000"),textInk:ink(r,"TEXTCOLOR","#000000")}}:{}),...(t===209?{note:true}:{}),...(richText?{richText}:{})},idx);
          // Waffle wraps and clips such a text, and aligns it left (1).
          const lost=[r.FONTID!=null&&"font face",numeric(r.ALIGNMENT)!==1&&"alignment",
            (r.TEXTMARGIN??r.TEXTMARGIN_FRAC)!=null&&"text margin",r.AUTHOR&&"author"].filter(Boolean);
          if(lost.length)approximated("Not kept of this text: "+lost.join(", ")+".");
          recognized++;continue;
        }
        if(t===26 && doc && !c){
          const points=vertices(r);if(points.length>=2)addItem({id:A.id(),kind:"bus",points},idx);
          recognized++;continue;
        }
        if(t===37 && doc && !c){
          // A bus entry runs from LOCATION (the wire end) to CORNER (on the bus).
          const end=at(r,"CORNER"),d=delta(end,position),size=Math.hypot(...d)/Math.SQRT2;
          if(size>0)addItem({id:A.id(),kind:"busentry",...xy(position),size:Math.round(size*1e6)/1e6,angle:Math.round(Math.atan2(d[1],d[0])*180/Math.PI+45)},idx);
          recognized++;continue;
        }
        if(t===22 && doc && !c){
          // Altium names the symbol (Thin Cross, Thick Cross, Small Cross, Checkbox, Triangle).
          const symbol=String(r.SYMBOL??"").trim().toLowerCase();
          const sym=NOERC_SYMBOLS[symbol]??(/^\d+$/.test(symbol)?["cross","thinCross","triangle","circle","checkbox"][+symbol]:undefined);
          const color=ink(r,"COLOR","#ff0000");
          const checks=r.SUPPRESSALL==="F"&&typeof r.SPECIFICVIOLATION==="string"&&r.SPECIFICVIOLATION.trim()?r.SPECIFICVIOLATION.split(/[,;]+/).map(s=>s.trim()).filter(Boolean):undefined;
          // A No ERC limited to some violation kinds or connection pairs names Altium's ERC checks,
          // which Waffle's checks do not match; it suppresses every check here.
          const only=r.SUPPRESSALL==="F"&&[r.ERRORKINDSETTOSUPPRESS,r.CONNECTIONPAIRSTOSUPPRESS].map(v=>String(v??"").replace(/^"|"$/g,"").trim()).filter(Boolean).join("; ");
          if(only&&!checks?.length)approximated("No ERC limited to "+only+" suppresses every check.");
          addItem({id:A.id(),kind:"noerc",...xy(position),...(checks?.length?{checks}:{}),...(sym&&sym!=="cross"?{symbol:sym}:{}),...(color!=="#ff0000"?{color}:{})},idx);
          recognized++;continue;
        }
        const cornerRect = () => { const end = at(r, "CORNER"); return {x: Math.min(position[0], end[0]), y: Math.min(position[1], end[1]), w: Math.max(.5, Math.abs(end[0] - position[0])), h: Math.max(.5, Math.abs(end[1] - position[1]))}; };
        // DISTANCEFROMTOP counts 100 mil, and its FRAC1 a millionth of that (other fields: 10 mil and a hundred-thousandth).
        // Waffle once wrote a hundred-thousandth, in text files only. Those entries have ISNOTACCESIBLE and no TEXTSTYLE, unlike any that Altium writes.
        const entryProps = () => { const harnessType = r.HARNESSTYPE ? String(r.HARNESSTYPE).trim() : ""; return {name: r.NAME || "", side: ["left", "right", "top", "bottom"][numeric(r.SIDE)] || "left", offset: numeric(r.DISTANCEFROMTOP) * 2.54 + numeric(r.DISTANCEFROMTOP_FRAC1) * (legacySheet || ascii!=null && isTrue(r.ISNOTACCESIBLE) && r.TEXTSTYLE===undefined ? .0000254 : .00000254), ...(harnessType ? {harnessType} : {})}; };
        if(t===211 && doc && !c){
          addItem({id:A.id(),kind:"compilemask",...cornerRect(),...(r.COLLAPSED==="T"||r.ENABLED==="F"?{enabled:false}:{})},idx);
          recognized++;continue;
        }
        if(t===225 && doc && !c){
          const pts=vertices(r);
          if(pts.length>=3){const b=A.bounds(pts);addItem({id:A.id(),kind:"blanket",x:b[0],y:b[1],w:Math.max(.5,b[2]-b[0]),h:Math.max(.5,b[3]-b[1]),points:pts},idx);}
          else addItem({id:A.id(),kind:"blanket",...cornerRect()},idx);
          recognized++;continue;
        }
        if(t===15 && doc && !c){
          const item={id:A.id(),kind:"sheetsymbol",...xy(position),w:mm(r,"XSIZE")||10.16,h:mm(r,"YSIZE")||10.16,name:"",sheet:"",entries:[],...(r.UNIQUEID?{altiumSourcePath:"\\"+String(r.UNIQUEID).trim()}:{})};
          sheetSymbols.set(idx,item);addItem(item,idx);recognized++;continue;
        }
        if((t===16||t===32||t===33) && doc && sheetSymbols.has(owner)){
          kept();
          const s=sheetSymbols.get(owner);
          if(t===32)s.name=r.TEXT||s.name;
          else if(t===33)s.file=r.TEXT||"";
          else s.entries.push({id:ids?ids.record(r,"entry",{owner:s.id,name:r.NAME||"",side:r.SIDE}):A.id(),...entryProps(),io:["unspecified","output","input","bidirectional"][numeric(r.IOTYPE)]||"unspecified"});
          recognized++;continue;
        }
        if(t===215 && doc && !c){
          const w=mm(r,"XSIZE")||10.16,h=mm(r,"YSIZE")||10.16;
          const sideCode=r.HARNESSCONNECTORSIDE??r.SIDE;
          const side=["left","right","top","bottom"][numeric(sideCode,legacySheet?1:0)]||"right"; // Altium leaves out a zero (left)
          const rawOff=r.PRIMARYCONNECTIONPOSITION!=null?mm(r,"PRIMARYCONNECTIONPOSITION"):0;
          const offset=rawOff>0?rawOff:(side==="left"||side==="right"?h:w)/2;
          const item={id:A.id(),kind:"harnessconnector",...xy(position),w,h,harnessType:r.HARNESSTYPE?String(r.HARNESSTYPE).trim():"HARNESS",side,offset,entries:[]};
          harnessConnectors.set(idx,item);addItem(item,idx);recognized++;continue;
        }
        if((t===216||t===217) && doc && harnessConnectors.has(owner)){
          kept();
          const hc=harnessConnectors.get(owner);
          if(t===217){const txt=String(r.TEXT||"").trim();if(txt)hc.harnessType=txt;}
          else hc.entries.push({id:ids?ids.record(r,"hentry",{owner:hc.id,name:r.NAME||"",side:r.SIDE}):A.id(),...entryProps()});
          recognized++;continue;
        }
        if(t===218 && doc && !c){
          const points=vertices(r);if(points.length>=2)addItem({id:A.id(),kind:"signalharness",points},idx);
          recognized++;continue;
        }
        count(recordNames[t] || "record type "+(r.RECORD??"unknown"));
      }
      tag();tagging=null;
      const deduplicateDeMorganPins = c => {
        if (!c.symbol.alternate || c.modeCount > 2 || !c.pinRanges.length) return;
        const clearAlt = e => {
          delete c.symbol.pins[e.pinIdx].alt;
          for (let k = e.s0; k < e.s1; k++) delete c.symbol.shapes[k].alt;
          for (let k = e.x0; k < e.x1; k++) delete c.pinText[k].alt;
        };
        if (!c.pinRanges.some(e => e.alt)) {
          for (const e of c.pinRanges) clearAlt(e);
          return;
        }
        const byKey = new Map();
        for (const e of c.pinRanges) {
          const p = c.symbol.pins[e.pinIdx], k = (p.part || 0) + "\0" + p.number;
          let group = byKey.get(k);
          if (!group) byKey.set(k, group = {norm: [], alt: []});
          (e.alt ? group.alt : group.norm).push(e);
        }
        const dropPins = new Set(), dropShapes = new Set(), dropText = new Set();
        const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-4;
        const dropEntry = (e, keepShapes) => {
          dropPins.add(e.pinIdx);
          if (!keepShapes) {
            for (let k = e.s0; k < e.s1; k++) dropShapes.add(k);
            for (let k = e.x0; k < e.x1; k++) dropText.add(k);
          }
        };
        for (const {norm, alt} of byKey.values()) {
          if (norm.length && !alt.length) {
            for (const e of norm) clearAlt(e);
          } else if (norm.length && alt.length) {
            const count = Math.min(norm.length, alt.length);
            for (let i = 0; i < count; i++) {
              const n = norm[i], a = alt[i], pn = c.symbol.pins[n.pinIdx], pa = c.symbol.pins[a.pinIdx];
              if (Math.hypot(pn.x - pa.x, pn.y - pa.y) < 1e-4 && !!pn.hidden === !!pa.hidden && pn.electrical === pa.electrical && pn.name === pa.name &&
                  (pn.swapGroup || "") === (pa.swapGroup || "") && (pn.partSwapGroup || "") === (pa.partSwapGroup || "") && (pn.partSwapSeq || "") === (pa.partSwapSeq || "") && String(pn.alternates || "") === String(pa.alternates || "")) {
                const sameStem = near(n.start, a.start) && near(n.end, a.end);
                if (sameStem) clearAlt(n); else delete pn.alt;
                dropEntry(a, !sameStem);
              }
            }
          }
        }
        if (dropPins.size) c.symbol.pins = c.symbol.pins.filter((_, i) => !dropPins.has(i));
        if (dropShapes.size) c.symbol.shapes = c.symbol.shapes.filter((_, i) => !dropShapes.has(i));
        if (dropText.size) c.pinText = c.pinText.filter((_, i) => !dropText.has(i));
      };
      const symbolDefs=new Map(),footprints=new Map(),kinds=new Map();
      for(const c of components.values()){
        deduplicateDeMorganPins(c);
        const params=c.params,param=name=>params[c.paramNames[name.toUpperCase()]];
        // Gates of a multi-part library symbol: Altium counts part 0 (shared) in PARTCOUNT.
        if((libraryStream||wholeParts) && c.partCount>2){const top=Math.max(c.partCount-1,...c.symbol.pins.map(p=>p.part||0),...c.symbol.shapes.map(s=>s.part||0));if(top>1)c.symbol.parts=top;}
        const value=R.componentValue(param,c.name);
        // "=Name" and "=\"Two words\"" name another parameter (A.fieldReference).
        const named=text=>text.startsWith("=")?A.fieldReference?.(text)?.name??text.slice(1):null;
        // Undo the placed instance rotation, and its mirror, before sharing its library geometry:
        // a SchDoc stores a component's records where they are drawn on the sheet. Waffle places a
        // part by reflecting its local X and then turning it (part.mirror, part.angle; see
        // componentAngle for how that matches Altium's ORIENTATION and ISMIRRORED).
        // Rounding removes harmless binary float differences after translation.
        const round=v=>Math.round(v*1e8)/1e8+0,flipX=c.mirror?q=>[-q[0],q[1]]:q=>q;
        const rawNormalize=p=>flipX(A.rotate(p,-c.angle)),normalize=p=>rawNormalize(p).map(round);
        const turned=a=>round(a-c.angle);
        const wrap360=a=>{const v=round(((a%360)+360)%360);return v===360?0:v;};
        // A reflection takes screen angle a to 180 - a and reverses the arc's clockwise sweep, so the
        // arc starts from its other end (and its samples run the other way).
        const arcEnds=(start,end)=>{
          const span=round(end-start);
          const from=wrap360(c.mirror?180-turned(end):turned(start));
          return [from,round(from+span)];
        };
        // A mirrored part's symbol text keeps readable glyphs and swaps left and right alignment
        // (canvas.js mirrorText); store the swap so the text draws as the file aligns it.
        const swapped=s=>a=>Math.abs(Math.cos(A.rad(s.angle||0)))>.5?({left:"right",right:"left"})[a||"left"]||a:a;
        for(const s of c.symbol.shapes){
          const pinLabel=pinLabels.get(s);
          if(pinLabel){
            const ls=normalize(pinLabel.start),ld=normalize(pinLabel.direction),w=s.text.length*0.73;
            s.x=round(ls[0]-(ld[0]>0?w+0.55:-0.55));
            s.y=round(ls[1]+0.4);
            continue;
          }
          if(s.points){
            s.points=s.points.map(normalize);
            if(rects.has(s)){
              const xs=s.points.map(p=>p[0]),ys=s.points.map(p=>p[1]);
              const x0=Math.min(...xs),x1=Math.max(...xs),y0=Math.min(...ys),y1=Math.max(...ys);
              s.points=[[x0,y1],[x1,y1],[x1,y0],[x0,y0]];
            }
          }
          else Object.assign(s,xy(normalize([s.x,s.y])));
          if(s.arc){
            const [x,y]=normalize([s.arc.x,s.arc.y]),span=round(s.arc.end-s.arc.start);
            if(Math.abs(span)>=360-1e-9){
              const n=s.points?Math.max(4,s.points.length-1):45;
              s.arc={...s.arc,x,y,start:0,end:360};
              if(s.points)s.points=Array.from({length:n+1},(_,i)=>{const a=A.rad(360*i/n);return [round(x+s.arc.r*Math.cos(a)),round(y-s.arc.r*Math.sin(a))];});
            }else{
              const [start,end]=arcEnds(s.arc.start,s.arc.end);
              s.arc={...s.arc,x,y,start,end};
              if(c.mirror&&s.points)s.points.reverse();
            }
          }
          if(c.mirror&&s.kind==="text"){const flip=swapped(s);if(s.align!==undefined)s.align=flip(s.align);if(s.schPaint)s.schPaint={...s.schPaint,align:flip(s.schPaint.align)};}
          if(s.ellipse){
            let a=rawNormalize(s.ellipse.a),b=rawNormalize(s.ellipse.b),sweep=round(s.ellipse.sweep);
            if(Math.abs(sweep)>=360-1e-9&&s.points?.length>1&&Math.abs(a[0]*a[1]+b[0]*b[1])<=1e-5*(Math.hypot(...a)*Math.hypot(...b)+1)){
              const ec=[round(s.points[0][0]-a[0]),round(s.points[0][1]-a[1])],rx=round(Math.hypot(a[0],b[0])),ry=round(Math.hypot(a[1],b[1])),n=s.points.length-1;
              a=[rx,0];b=[0,-ry];sweep=360;
              s.points=Array.from({length:n+1},(_,i)=>{const ang=A.rad(360*i/n);return [round(ec[0]+rx*Math.cos(ang)),round(ec[1]-ry*Math.sin(ang))];});
            }else if(c.mirror){
              const r=A.rad(sweep),cs=Math.cos(r),sn=Math.sin(r),a0=a,b0=b;
              a=[round(a0[0]*cs+b0[0]*sn),round(a0[1]*cs+b0[1]*sn)];
              b=[round(a0[0]*sn-b0[0]*cs),round(a0[1]*sn-b0[1]*cs)];
              if(s.points)s.points.reverse();
            }else{
              a=a.map(round);b=b.map(round);
            }
            s.ellipse={...s.ellipse,a,b,sweep};
          }
          if(s.bezier)s.bezier={...s.bezier,controlPoints:s.bezier.controlPoints.map(normalize)};
        }
        for(const p of c.symbol.pins)Object.assign(p,xy(normalize([p.x,p.y])));
        const def={id:A.id(),name:c.name,description:c.desc,category:"Imported symbols",prefix:c.prefix,value,
          symbol:c.symbol,footprintName:c.footprintName,parameters:params,sourceName:name};
        const cleanPinMap=rawMap=>{
          if(!rawMap)return null;
          const nonTrivial=Object.create(null);let hasNonTrivial=false;
          for(const [pin,pads] of Object.entries(rawMap)){
            if(pads.length!==1 || pads[0]!==pin){nonTrivial[pin]=pads;hasNonTrivial=true;}
          }
          return hasNonTrivial?Object.assign({},nonTrivial):null;
        };
        const activePinMap=cleanPinMap(c.pcblibImpl?.pinMap);
        if(activePinMap)def.pinMap=activePinMap;
        if(c.pcblibImpls?.length>1){
          const seenFp=new Map(),fpModels=[];
          for(const impl of c.pcblibImpls){
            const nm=String(impl.name||"").trim();
            if(!nm)continue;
            const k=nm.toUpperCase(),pm=cleanPinMap(impl.pinMap);
            const cur=impl===c.pcblibImpl||impl.isCurrent;
            const entry={name:nm,...(cur?{current:true}:{}),...(impl.description&&impl.description!==nm?{description:impl.description}:{}),...(pm?{pinMap:pm}:{})};
            if(seenFp.has(k)){if(cur)fpModels[seenFp.get(k)]=entry;}
            else{seenFp.set(k,fpModels.length);fpModels.push(entry);}
          }
          if(fpModels.length>1)def.footprintModels=fpModels;
        }
        if(c.models?.length){
          def.models=c.models.map(m=>({type:m.type,name:m.name,...(m.isCurrent?{current:true}:{}),...(m.description?{description:m.description}:{}),
            ...(m.dataFiles.length?{dataFiles:m.dataFiles}:{}),...(Object.keys(m.pinMap).length?{pinMap:{...m.pinMap}}:{}),
            ...(Object.keys(m.params).length?{parameters:{...m.params}}:{})}));
        }
        // Component Type: 1 mechanical, 2 graphical, 3/4 net tie (in BOM / no BOM), 5 standard (no BOM), 6 jumper.
        const kind=c.kind;
        if(kind){def.componentKind=kind;if(kind==="netTie"||kind==="netTieNoBom")c.symbol.netTie=true;kinds.set(kind,(kinds.get(kind)||0)+1);}
        if(appearance&&c.pinText.length)def.schDrawing={...(pinFont?{pinFont}:{}),pins:c.pinText.map(pin=>({...pin,start:normalize(pin.start),
          end:normalize(pin.end),direction:normalize(pin.direction)}))};
        if(wholeParts)def.source={kind:"altium-schdoc",file:name,entry:c.name,...(c.library?{library:c.library}:{})};
        const key=JSON.stringify([def.name,def.value,def.symbol,def.footprintName,def.footprintModels,params,def.schDrawing,kind,def.pinMap,def.models]);
        const existing=symbolDefs.get(key);
        if(!existing){if(ids)def.id=ids.def(key);library.push(def);symbolDefs.set(key,def);}
        const matched=existing||def;
        if(doc){
          /** @type {PartItem} */
          const item={id:A.id(),kind:"part",def:matched.id,ref:c.ref||c.prefix+"?",value,link:ids&&records[c.index]?.UNIQUEID?ids.link("part:"+records[c.index].UNIQUEID):A.id(),pinNets:{},...xy(c.origin),angle:c.angle};
          if(c.mirror)item.mirror=true;
          if(wholeParts&&c.symbol.parts>1)item.part=c.activePart;
          if(c.mode>1)item.displayMode=c.mode;
          else if(c.mode===1)item.alt=true;
          const sourceId=ids&&globalThis.WaffleAltiumIds.sourceLink(records[c.index]?.UNIQUEID);
          if(sourceId)item.link=item.altiumSourceId=sourceId;
          if(appearance && (c.refPaint||c.valuePaint))item.schPaint={...(c.refPaint?{ref:c.refPaint}:{}),...(c.valuePaint?{value:c.valuePaint}:{})};
          // Altium reserves part zero for common graphics. Its designator stores the base
          // reference, while the printed sheet adds the active part letter (U1A, U1B…).
          if(textPlacement===2 && c.refPaint && c.partCount>2 && Number.isInteger(c.activePart) && c.activePart>0 && c.activePart<c.partCount)
            item.schPaint.designatorUnit=c.activePart;
          if(c.refAt)item.refAt=normalize(c.refAt);if(c.valueAt)item.valueAt=normalize(c.valueAt);
          if(c.showRef!==undefined)item.showRef=c.showRef;if(c.showValue!==undefined)item.showValue=c.showValue;
          if(c.captions.length){
            const resolved=caption=>caption.text.startsWith("=")?param(named(caption.text))||caption.text:caption.text;
            const valueFields=c.captions.filter(p=>p.field==="VALUE"||p.field==="COMMENT");
            const primary=valueFields.find(p=>!p.showName && resolved(p)===value);
            if(primary){
              item.valueAt=normalize(primary.at);item.schPaint.value=primary.paint;
            }else if(valueFields.length)item.showValue=false;
            const custom=c.captions.filter(p=>p!==primary);
            if(custom.length){
              item.paramShow=Object.fromEntries(custom.map(p=>[p.key,true]));
              (item.schPaint||={}).parameters=Object.fromEntries(custom.map(p=>[p.key,{...p.paint,at:normalize(p.at),text:resolved(p),...(p.showName?{caption:p.name}:{})}]));
            }
          }
          addItem(item,c.index);
        }
        footprints.set(matched.id,matched);
      }
      if(kinds.size)simplified.add("Component types kept for ERC and BOM: "+[...kinds].map(([k,n])=>n+" × "+KIND_NAMES[k]).join(", ")+".");
      // terminals: what a port can connect to at either end. Earlier imports looked for wires, harness lines and pins only.
      const pins=[],terminals=new Set();
      if(doc)for(const i of doc.items)if(i.kind==="part")for(const pin of A.pins(i,footprints.get(i.def),"schematic")){pins.push(pin);terminals.add(A.pointKey(pin.at));}
      if(doc && !legacySheet)joinNearPins(pins,terminals);
      if(doc && ports.length){
        const harness=new Set(),lines=[],SO=globalThis.WaffleSchObjects;
        for(const item of doc.items){
          if(item.kind==="wire"||item.kind==="signalharness")for(const p of item.points)terminals.add(A.pointKey(p));
          if(legacySheet)continue;
          if(["wire","bus","signalharness"].includes(item.kind))lines.push(item);
          if(item.entries)for(const e of item.entries)terminals.add(A.pointKey(SO.entryPoint(item,e)));
          if(item.kind==="harnessconnector")harness.add(A.pointKey(SO.entryPoint(item,item)));
        }
        const onLine=lineIndex(lines),wired=p=>terminals.has(A.pointKey(p))||harness.has(A.pointKey(p))||onLine(p);
        for(const {record:r,index,text,harnessType} of ports){
          const [start,end]=portEnds(r),width=mm(r,"WIDTH");
          // The end that something is on: 1 the far one, 2 both (the port then joins them), else 0.
          const near=wired(start),met=!wired(end)?0:!near?1:A.same(start,end)?0:2;
          const p=met===1?end:start;
          if(met===2){
            const onHarness=harnessType||harness.has(A.pointKey(start))||onLine(start,["signalharness"]);
            const kind=onHarness?"signalharness":onLine(start,["bus"])?"bus":"wire";
            addItem({id:A.id(),kind,points:[start,end]},index,"portBridge");
          }
          const paint=appearance?{...textPaint(r,fonts),type:"port",style:numeric(r.STYLE),width,height:mm(r,"HEIGHT")||2.54,
            offset:delta(start,p),ink:ink(r,"COLOR","#800000"),paper:ink(r,"AREACOLOR","#ffff80"),textInk:ink(r,"TEXTCOLOR","#800000"),
            align:["center","right","left"][numeric(r.ALIGNMENT)]||"center"}:null;
          const item={id:A.id(),kind:"netlabel",...xy(p),text,...(harnessType?{harnessType}:{}),...(paint?{schPaint:paint}:{})};
          addItem(item,index,"portLabel");if(crossRefs.has(index))connectorLabels.set(index,item);
        }
        simplified.add(appearance?"Ports connect across sheets as Project Options → Net identifier scope sets.":"Ports use net labels.");
      }
      for(const [owner,captions] of crossRefs){
        const item=connectorLabels.get(owner);
        if(item?.schPaint)item.schPaint.crossReferences=captions.map(caption=>({...caption,at:delta(caption.at,[item.x,item.y])}));
      }
      if(doc && parameterSets.size)directives(parameterSets);
      if(doc&&settings){
        sheetParams.set("DOCUMENTNAME",name);
        sheetParams.set("DOCUMENTFULLPATHANDNAME",name);
        for(const caption of settings.frame)if(caption.kind==="text"&&caption.text.startsWith("=")){
          const value=sheetParams.get((A.fieldReference?.(caption.text)?.name??caption.text.slice(1)).toUpperCase());
          caption.text=value&&value!=="*"?value:"";
        }
      }
      if(!recognized)throw Error("No supported schematic records were found.");
      if (evidence && doc && !libraryStream) for (const c of components.values()) if (c.ref) fidelity.confirm?.("schematic part\u0000" + c.ref + "\u0000" + c.activePart);
      if (evidence) records.forEach((r,i) => {
        const kind = Object.hasOwn(objectNames,r.RECORD) ? objectNames[r.RECORD] : "Unsupported schematic record";
        const src = {file:name,object:sourceName(i)};
        const e = evidence[i], other = inactive.get(i);
        // A placed multi-part component stores every part; a part placed elsewhere in the project imports there.
        if (other && other[0].ref && fidelity.decide) {
          const [c,part] = other, key = "schematic part\u0000" + c.ref + "\u0000" + part;
          fidelity.decide(kind,src,placed => placed(key) ? {status:"notApplicable",reason:"Copy of another part of a multi-part component. That part imports where it is placed."} :
            {status:"dropped",reason:"Another part of a multi-part component, not placed in the selected files."});
        }
        else if (e?.object) fidelity.track(kind,e.status,src,e.object,e.reason);
        else fidelity.add(kind,e?.status || "dropped",src,e?.reason || "Schematic record "+String(r.RECORD||"unknown").slice(0,60)+" has no editable representation.");
      });
    }
    if(ascii!=null){
      parse(decodeAscii(ascii),lib,"ASCII record");
    }else if(!lib){
      const header=streams?.get("fileheader");if(!header)throw Error("Missing SchDoc FileHeader stream.");
      const records=decodeBinary(header),main=records.length,bytes=!legacySheet&&streams.get("additional");
      // Harnesses and blankets are in a stream of their own. An owner index counts in it when so flagged, else in FileHeader.
      let more=[];
      if(bytes)try{more=decodeBinary(bytes);for(const r of more){
        if(r.LOCATIONCOUNT!=null)vertices(r);
        if([numeric(r.DISTANCEFROMTOP)*2.54,numeric(r.DISTANCEFROMTOP_FRAC1)*.0000254,mm(r,"PRIMARYCONNECTIONPOSITION")].some(v=>Math.abs(v)>1e7))throw Error("Invalid schematic offset.");
      }}catch{more=[];/* silent: probe (the notes say so) */simplified.add("The harnesses and blankets of this sheet are damaged and were left out.");}
      for(const r of more)if(isTrue(r.OWNERINDEXADDITIONALLIST)){const n=numeric(r.OWNERINDEX);r.OWNERINDEX=String(n>=0?n+main:-1);}
      for(const r of more)records.push(r);
      parse(records,false,"FileHeader",main);
    }else{
      if(!streams?.has("fileheader"))throw Error("Missing SchLib FileHeader stream.");
      const sectionMap=new Map(),skBytes=streams.get("sectionkeys");
      if(skBytes?.length){
        try{
          const sk=R.frame(skBytes,0,4,["Incomplete SectionKeys header.","SectionKeys extends beyond stream."]);
          const skProps=sk.flag===0?R.propertyRecord(sk.payload,true,false):null;
          const kCount=Math.min(Math.max(0,numeric(skProps?.KEYCOUNT)),100000);
          for(let k=0;k<kCount;k++){
            const ref=skProps["LIBREF"+k],sec=skProps["SECTIONKEY"+k];
            if(ref&&sec)sectionMap.set(String(ref).toLowerCase(),String(sec).toLowerCase());
          }
        }catch{/* silent: probe (corrupt SectionKeys falls back to stream scan) */}
      }
      const ordered=[],seenKeys=new Set(),unreadPins=new Set();
      const compCount=Math.min(Math.max(0,numeric(libHeader?.COMPCOUNT)),100000);
      for(let k=0;k<compCount;k++){
        const ref=libHeader?.["LIBREF"+k];if(!ref)continue;
        const low=String(ref).toLowerCase(),storage=sectionMap.get(low)||low,streamKey=storage+"/data";
        if(streams.has(streamKey)&&!seenKeys.has(streamKey)){seenKeys.add(streamKey);ordered.push(streamKey);}
      }
      for(const key of streams.keys()){
        if(/^[^/]+\/data$/i.test(key)&&!seenKeys.has(key)){seenKeys.add(key);ordered.push(key);}
      }
      for(const key of ordered){
        const records=decodeBinary(streams.get(key));
        if(!records.some(r=>Number(r.RECORD)===1))continue;
        addPinData(streams,key.slice(0,-5),records,leaf=>unreadPins.add(leaf));
        parse(records,true,key);
      }
      if(!library.length)throw Error("No supported library symbols were found.");
      if(unreadPins.size)simplified.add("Some pin data was not read ("+[...unreadPins].join(", ")+").");
    }
    if(lib&&libGrid)for(const d of library)d.schLibGrid={...libGrid};
    if(skipped.size)notes.push("Omitted "+[...skipped].map(([k,n])=>n+" × "+k).join(", ")+".");
    notes.push(...simplified);
    if(pinSymbols)notes.push("Pin symbols such as a dot or a clock are not drawn ("+pinSymbols+" pin"+(pinSymbols>1?"s":"")+").");
    if(pinDescriptions)notes.push("Pin descriptions are not kept ("+pinDescriptions+" pin"+(pinDescriptions>1?"s":"")+").");
    if(doc)doc.notes=[...notes];
    return {documents,library,notes,placedFrom:[...placedFrom],...(libGrid?{schLibGrid:libGrid}:{})};
  }
  return {read,PIN_REACH};
})();
