"use strict";

// Altium PCB coordinates increase upward. Waffle uses screen-oriented millimetres.
if (!globalThis.WaffleGeometryCurves && typeof require === "function") require("../../kernel/geometry/resolved-geometry-curves.js");
if (!globalThis.WaffleAltiumRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/altium-records.js"); else if (typeof require === "function") require("../../shared/parsers/altium-records.js"); }
if (!globalThis.WaffleAltiumStackup && typeof require === "function") require("./altium-stackup.js");
if (!globalThis.WaffleStackup && typeof require === "function") require("../pcb-stackup/stackup.js");
globalThis.WafflePCB = (() => {
  const A = Waffle, R = WaffleAltiumRecords;
  const unit = R.TICK;
  // An integer Altium tick is exactly 127/50 nm. The integer product is exact for int32 input.
  const tickMM = R.tickMM;
  const noOwner = 0xffff;
  const yes=s=>/^(true|1|t)$/i.test(s||"");
  // Arcs, pads, vias, tracks, texts, fills and regions share one binary header. Bit 2 of its flags
  // byte (offset 1) is set while the primitive is unlocked. base is the header's first byte.
  const primitiveLocked=(bytes,base=0)=>(bytes[base+1]&4)===0;
  const layer = R.pcbLayerFromAltium;
  function copper(l) {return l==="Top" || l==="Bottom" || l==="Multi" || /^Inner \d+$/.test(l);}
  // Non-copper layers whose solid polygons import as artwork from their stored fill.
  const ARTWORK_FILMS=["Silk","Bottom silk","Top mask","Bottom mask","Top paste","Bottom paste"];
  function artworkLayer(l) {
    return ARTWORK_FILMS.includes(l) || /^Mechanical(?: (?:[2-9]|1[0-6]))?$/.test(l) || !!R.highMechanical(l);
  }
  function polygonLayer(p) {
    const hi=[p.V7_LAYER,p.LAYER_V7,p.LAYER].find(v=>R.highMechanical(v));
    return hi?"MECHANICAL"+R.highMechanical(hi):layer(p.V7_LAYER||p.LAYER);
  }
  // Solid polygons on silkscreen, solder mask, paste and mechanical layers store their fill as generated
  // regions (a mask polygon is an opening, such as an exposed-copper logo). Their faces become editable
  // artwork rather than electrical pours.
  function artworkPolygon(p,src,enabled) {
    const film=polygonLayer(p);
    if(!enabled||!artworkLayer(film)||!/^polygon$/i.test(p.POLYGONTYPE||"Polygon")||
        !/^solid$/i.test(p.HATCHSTYLE||"")||truth(p.SHELVED)||truth(p.KEEPOUT))return null;
    return {src,film,regions:0};
  }
  function isArtworkRegion(artwork,kind,regionLayer,owner,net,p) {
    return !!(artwork&&kind==="region"&&regionLayer===artwork.film&&
      owner===noOwner&&net===noOwner&&/^\d+$/.test(p.SUBPOLYINDEX||""));
  }
  function finishArtworkZones(artworkZones,notes,evidence) {
    const artworkByFilm=new Map();
    for(const {src,film,regions} of artworkZones){
      if(regions)artworkByFilm.set(film,(artworkByFilm.get(film)||0)+regions);
      evidence?.("Artwork polygon",src,regions?"approximated":"dropped",null,
        regions?"Stored fill imported as editable artwork.":"No compatible stored fill was present.");
    }
    const retained=[...artworkByFilm.values()].reduce((a,b)=>a+b,0);
    if(retained)notes.push(retained+(retained===1?" stored polygon region":" stored polygon regions")+" on non-copper layers imported as artwork ("+[...artworkByFilm].map(([l,n])=>l+" "+n).join(", ")+").");
    return retained;
  }
  function mm(s) {
    if(s===undefined || s==="")return 0;
    const m=/^\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*(mil|mm|in|inch|um|µm)?\s*$/i.exec(String(s));
    if(!m)throw Error("Unrecognised PCB dimension "+String(s).slice(0,35));
    const units=(m[2] || "mil").toLowerCase(), value=Number(m[1]);
    if(units==="mil"){
      const ticks=Math.round(value*10000);
      if(Number.isSafeInteger(ticks*127) && ticks/10000===value)return tickMM(ticks);
    }
    const factor=({mm:1,um:.001,"µm":.001,in:25.4,inch:25.4,mil:.0254})[units];
    return value*factor;
  }
  // xSignals: Altium keeps them ("pin pairs") as indexed keys of the first Board6 record: PINPAIRCOUNT,
  // PINPAIRNAMEi, PINPAIRPINSi ("U1-3,C1-1,C1-2,J1-3"), PINPAIRPINUNIQUEIDSi, PINPAIRGUIDi, PINPAIRCOLORi.
  // Kept as RECORD=xSignal text records beside the classes (altium-rules.js classes() reads them).
  function pinPairLines(p) {
    const out=[],n=Math.min(Number(p?.PINPAIRCOUNT)||0,10000),clean=v=>String(v).replace(/[|\r\n]/g," ");
    for(let i=0;i<n;i++){
      const name=p["PINPAIRNAME"+i],pins=p["PINPAIRPINS"+i];if(!name||!pins)continue;
      out.push(["RECORD=xSignal","NAME="+clean(name),"PINS="+clean(pins),...[["GUID","PINPAIRGUID"],["PINUNIQUEIDS","PINPAIRPINUNIQUEIDS"],["COLOR","PINPAIRCOLOR"],["OVERRIDECOLORFORDRAW","PINPAIROVERRIDECOLORFORDRAW"]].filter(([,k])=>p[k+i]!=null).map(([o,k])=>o+"="+clean(p[k+i]))].join("|"));
    }
    return out;
  }
  // The board's class, pair and xSignal records (doc.sourceClasses): the signal model reads its classes, pairs
  // and xSignals from them (signals.js).
  function keepClasses(doc,lines,notes){
    const components=Object.keys(doc.componentClasses||{}).length,automatic=automaticClasses.get(doc)||0;
    // Read, not kept: settleComponentClasses notes the classes that equal the ones Waffle generates per sheet.
    if(components)notes.push("Read "+components+" component class"+(components===1?"":"es")+"."+
      (automatic?" "+automatic+" of them "+(automatic===1?"follows":"follow")+" component placement in Altium; Waffle keeps their members from the import.":""));
    if(!lines.length)return;
    doc.sourceClasses=lines;
    const n={0:0,6:0,10:0,pair:0,xs:0};for(const l of lines){const p=props(l),r=(p.RECORD||"").toLowerCase();if(r==="differentialpair")n.pair++;else if(r==="xsignal")n.xs++;else if(/^(0|6|10)$/.test(p.KIND||"")&&!/^(true|t)$/i.test(p.SUPERCLASS||""))n[p.KIND]++;}
    const kept=[[n[0],"net class","net classes"],[n[6],"differential pair class","differential pair classes"],[n[10],"xSignal class","xSignal classes"],[n.pair,"differential pair","differential pairs"],[n.xs,"xSignal","xSignals"]].filter(([k])=>k).map(([k,one,many])=>k+" "+(k===1?one:many));
    if(kept.length)notes.push("Kept "+kept.join(", ")+" (signals and tags).");
    // Altium measures an xSignal as its routed copper, pad to pad; a series part's own body adds nothing.
    // Waffle adds the part's pad-to-pad span by default (length-tuning.js seriesModel "pads"), so an
    // imported board keeps Altium's measurement and its Matched Lengths results.
    if(n.xs&&!doc.lengthTuning)doc.lengthTuning={version:1,groups:[],targets:{},seriesModel:"none"};
  }
  // Altium class kinds (docs/design/altium-pairs-xsignals-format.md) and the built-in "superclasses"
  // (SUPERCLASS=TRUE): one per kind, it names every object of that kind and stores no members. Waffle's
  // rules and queries know three of them by name (rules.js, design-query-context.js).
  const CLASS_OBJECTS={0:"net",1:"component",2:"from-to",3:"pad",4:"layer",6:"differential pair",7:"polygon",10:"xSignal"};
  const BUILT_IN_CLASSES={0:"All Nets",1:"All Components",6:"All Differential Pairs"};
  const objectsOf=kind=>CLASS_OBJECTS[kind]||"kind "+kind+" object";
  function superclass(p,rules){
    const kind=String(p.KIND??"0"),name=String(p.NAME||""),what="Altium's built-in class of every "+objectsOf(kind)+".";
    if(BUILT_IN_CLASSES[kind]===name)return {status:"kept",reason:what+" Waffle's rules and queries read "+name+" the same way."};
    // A rule that names it is reported with that rule; the class itself is then a loss too.
    const quoted="'"+name.replace(/'/g,"''").toLowerCase()+"'";
    if(name&&(rules||[]).some(line=>String(line).toLowerCase().includes(quoted)))
      return {status:"dropped",reason:what+" Waffle has no class of this name, so a rule that names it matches nothing."};
    return {status:"notApplicable",reason:what+" It stores no members and no rule names it."};
  }
  // Component classes (KIND 1) become the board's stored component classes (component-classes.js
  // doc.componentClasses), which InComponentClass('Name') rule scopes match. Altium's automatic classes
  // (Top Side, Bottom Side, Inside Board and Outside Board Components) follow placement in Altium; Waffle
  // stores their members at import. A class Altium generated per schematic sheet is settled after
  // linking (import-link.js settleComponentClasses).
  const naturalOrder=typeof Intl==="object"&&Intl.Collator?new Intl.Collator(undefined,{numeric:true}).compare:(a,b)=>String(a).localeCompare(String(b));
  const classMemberName=v=>typeof v==="string"&&!!v.trim()&&v===v.trim()&&v.length<=200&&!/[\u0000-\u001f']/.test(v);
  const automaticClasses=new WeakMap();
  const forbiddenClassKey=/^(?:__proto__|constructor|prototype)$/;
  function componentClass(doc,p,decide){
    const field=k=>p["%UTF8%"+k]??p[k],name=field("NAME"),members=[];
    for(let i=0;i<20000&&field("M"+i)!=null;i++){const m=String(field("M"+i));if(classMemberName(m)&&!members.includes(m))members.push(m);}
    const store=doc.componentClasses||{};
    const problem=!classMemberName(name)?"Waffle class names have 1 to 200 characters, without quotes or control characters.":
      forbiddenClassKey.test(name)?"Waffle class names cannot use reserved property names.":
      Object.hasOwn(store,name)?"An earlier component class has the same name.":Object.keys(store).length>=2048?"A board holds at most 2048 component classes.":null;
    if(problem){decide(()=>({status:"dropped",reason:problem}));return;}
    const stored=members.sort(naturalOrder),automatic=truth(p.AUTOGENERATEDCLASS);
    (doc.componentClasses||=store)[name]=stored;
    if(automatic)automaticClasses.set(doc,(automaticClasses.get(doc)||0)+1);
    decide(()=>automatic?{status:"approximated",reason:"Altium updates this class from component placement. Waffle stores its members at import and does not update them."}:
      doc.componentClasses?.[name]===stored?{status:"kept",reason:"Stored as a component class of the board."}:
      {status:"kept",reason:"Waffle generates this class, with the same members, from the schematic sheet of the same name."});
  }
  // One Classes6 or SignalClasses record (or ASCII Class line) of a board. kinds: the class kinds the signal
  // model reads from doc.sourceClasses (signals.js). Every record stays in doc.sourceClasses either way.
  function boardClass(doc,p,kinds,evidence,decide){
    const kind=String(p.KIND??"0");
    if(truth(p.SUPERCLASS)){const r=superclass(p,doc.sourceRules);evidence?.(r.status,r.reason);}
    else if(kinds.test(kind))evidence?.("kept");
    else if(kind==="1")componentClass(doc,p,decide);
    else evidence?.("dropped","Waffle has no "+objectsOf(kind)+" classes.");
  }
  // Per-sheet classes are settled after linking: import-link.js settleComponentClasses.
  function props(s) { return WaffleAltiumRecords.properties(s, true, true); }
  // An object on a mechanical layer above 16 has Mechanical 16 as its LAYER and its own layer in LAYER_V7.
  function asciiProps(s) {
    const p = WaffleAltiumRecords.asciiPropertyRecord(s, true, true);
    for (const k of ["LAYER", "DIMENSIONLAYER"]) if (WaffleAltiumRecords.highMechanical(p[k + "_V7"])) p[k] = p[k + "_V7"];
    return p;
  }
  // PCB ASCII contains a DXPRule and (in Designer's own Save As) a Protel
  // compatibility Rule with the same index. That copy can be disabled or have
  // a wider scope. Prefer the modern record regardless of their physical order.
  function asciiRuleRecords(text, observe) {
    const records=[], modern=new Set();
    function ruleBody(line) {
      return R.decodeAsciiUtf8Line(line.split("|").filter(s=>s&&!/^(?:RECORD|INDEXFORSAVE)=/i.test(s)).join("|"));
    }
    for(const [i,line] of text.split(/\r\n|\r|\n/).entries()){
      if(!/(?:^|\|)RECORD=(?:DXPRule|Rule)(?:\||$)/i.test(line))continue;
      const f=props(line);
      if(!f.RULEKIND){observe?.(i+1,"invalid");continue;}
      const index=/^\d+$/.test(f.INDEXFORSAVE||"")?f.INDEXFORSAVE:"";
      const key=JSON.stringify([f.RULEKIND.toLowerCase(),index||null,index?null:(f.NAME||"").toLowerCase()]);
      const dxp=/^dxprule$/i.test(f.RECORD);
      if(dxp)modern.add(key);
      records.push({key,dxp,line,lineNumber:i+1});
    }
    return records.filter(r=>{
      const selected=r.dxp||!modern.has(r.key);
      observe?.(r.lineNumber,selected?"selected":"mirror");
      return selected;
    }).map(r=>{
      const body=ruleBody(r.line);
      // Preserve the transport of an older rule whose scope fields are missing.
      // Without it a later writer could accidentally promote it to an unrestricted DXPRule.
      return !r.dxp&&!/(?:^|\|)SCOPE1(?:EXPRESSION|COUNT)=/i.test(body)?"RECORD=Rule|"+body:body;
    });
  }
  function view(b) {return new DataView(b.buffer,b.byteOffset,b.byteLength);}
  function block(bytes, cursor) {
    const found=WaffleAltiumRecords.frame(bytes,cursor.i,4,["Truncated PCB record header","Truncated PCB record payload"]);
    cursor.i=found.end;return found.payload;
  }
  // The property records of a stream, one at a time. A damaged stream throws before its first record.
  function* eachRecord(bytes) {
    if(!bytes)return;
    for(const c={i:0};c.i<bytes.length;)block(bytes,c);
    for(const c={i:0};c.i<bytes.length;){
      const b=block(bytes,c);
      if(b.length)yield WaffleAltiumRecords.propertyRecord(b,true,true);
    }
  }
  const records=bytes=>Array.from(eachRecord(bytes));
  // DrillManager/Data stores a property row, followed by two counted lists of
  // Pads and Vias record indices. Either list can be populated for one symbol.
  function drillManager(bytes) {
    if(!bytes || bytes.length<12)return null;
    const v=view(bytes);let pos=0;
    function word(){if(pos+4>bytes.length)throw Error("Truncated drill manager");const n=v.getUint32(pos,true);pos+=4;return n;}
    if(word()!==0xffffffff)return null;
    const count=word(),tools=[],owners={pads:new Map(),vias:new Map()};
    if(!count || count>(bytes.length-12)/12)return null;
    for(let i=0;i<count;i++){
      const rowLength=word();if(!rowLength || rowLength>bytes.length-pos)return null;
      const row=props(R.decodeCp1252(bytes.subarray(pos,pos+rowLength)));pos+=rowLength;
      if(!/^\d+$/.test(row.HOLEMARK) || !/^(Pad|Via)$/i.test(row.OBJECTID) ||
          row.LAYERPAIR!=="0" || row.DRILLTYPE!=="0" || !/^(0|2)$/.test(row.HOLETYPE) ||
          !/^(true|false)$/i.test(row.PLATED) || !row.TOOLSIZE || !row.TOOLLENGTH)return null;
      const size=mm(row.TOOLSIZE),length=mm(row.TOOLLENGTH),mark=Number(row.HOLEMARK),slotted=row.HOLETYPE==="2";
      if(!Number.isSafeInteger(mark) || !Number.isFinite(size) || size<=0 || !Number.isFinite(length) ||
          (slotted ? length<0 : length!==0))return null;
      const diameter=slotted&&length>0?Math.min(size,length):size;
      const slot=slotted&&length>0&&length!==size?Math.max(size,length):0;
      const tool={mark,diameter,slot,...(slotted&&length!==size?{slotted:true}:{}),plated:row.PLATED.toUpperCase()==="TRUE",hits:0};
      tools.push(tool);
      for(const map of [owners.pads,owners.vias]){
        const n=word();if(n>(bytes.length-pos)/4)return null;tool.hits+=n;
        for(let j=0;j<n;j++){const index=word();if(map.has(index))return null;map.set(index,i);}
      }
    }
    return pos+4===bytes.length && word()===0 ? {tools,owners} : null;
  }
  function gerberPlots(projectText) {
    const drill=[],profile=[]; let outputGroup=false;
    for(const line of projectText.split(/\r?\n|\r/)){
      if(line.startsWith("[")){outputGroup=/^\[OutputGroup\d+\]\s*$/i.test(line);continue;}
      if(!outputGroup || !/^Configuration\d+_Item\d+=/i.test(line) || !/[=|]Record=GerberView(?:\||$)/i.test(line))continue;
      const row=props(line.slice(line.indexOf("=")+1));
      if(row.RECORD?.toLowerCase()!=="gerberview")continue;
      const board=plotBoard(row.DOCUMENTPATH),size=Number(row.DRILLDRAWINGSYMBOLSIZE)*unit;
      // A PCB display size is independent of a Gerber output job.
      const checked=Object.keys(row).filter(k=>/^PLOTDRILLDRAWINGLAYERPAIR\d+_CHECKED$/.test(k));
      const pairEnabled=!/^false$/i.test(row.PLOTUSEDDRILLDRAWINGLAYERPAIRS||"") ||
        checked.some(k=>/^true$/i.test(row[k]) && /^(?:top layer)?$/i.test(row[k.replace("_CHECKED","_LOWLAYER")]||"") &&
          /^(?:bottom layer)?$/i.test(row[k.replace("_CHECKED","_HIGHLAYER")]||""));
      const graphics=pairEnabled && row.DRILLDRAWINGSYMBOL==="GraphicsSymbol" && !/^(true|1)$/i.test(row.MIRRORDRILLDRAWINGPLOTS||"") &&
        ![row["ADDTOALLPLOTS.SET"],row["ADDTOALLLAYERCLASSES.SET"]].some(v=>/~1(?:,|$)/.test(v||""));
      drill.push({board,size:graphics && Number.isFinite(size) && size>0 ? size : null});
      profile.push({board,options:profilePlot(row)});
    }
    return {drill,profile};
  }
  const drillPlots = text => gerberPlots(text).drill;
  const plotBoard = value => String(value || "").split(/[\\/]/).pop().toLowerCase();
  const plotDisabled = value => !value || /^(false|0)$/i.test(value);
  const plotLayerIDs = value => Array.from((value || "").matchAll(/(?:^|,)(\d+)~1(?=,|$)/g), m => Number(m[1]));
  const plotUnits = new Map([["Imperial","in"],["Metric","mm"]]);
  const plotOrigins = new Map([["Absolute","absolute"],["Relative","auto"]]);
  const plotFormats = {in:["2:4","2:5","2:6"],mm:["4:3","4:4","4:6"]};
  // V8 GerberView plot IDs. These two layers already have dedicated board
  // profile filenames in Waffle. A generated Board Profile has no stored pen.
  function profilePlot(row) {
    if (![row.PLOTBOARDPROFILE,row.CENTREPLOTS,row.PANELIZE].every(plotDisabled) ||
        [row["ADDTOALLPLOTS.SET"],row["ADDTOALLLAYERCLASSES.SET"]].some(v=>/~1(?:,|$)/.test(v||"")) ||
        (row.OUTPUTFORMAT && row.OUTPUTFORMAT!=="Different")) return null;
    const keepout=0x103000d,mech1=0x1020001;
    const selected=plotLayerIDs(row["PLOT.SET"]).filter(id=>id===keepout || (id>=mech1 && id<mech1+32));
    if(selected.length!==1 || ![keepout,mech1].includes(selected[0]) || plotLayerIDs(row["MIRROR.SET"]).includes(selected[0])) return null;
    const units=plotUnits.get(row.GERBERUNIT),origin=plotOrigins.get(row.ORIGINPOSITION);
    const format=plotFormats[units]?.find(f=>f.endsWith(":"+row.NUMBEROFDECIMALS));
    if(!origin || !format) return null;
    return {units,origin,format,layer:selected[0]===keepout?"Keepout":"Mechanical"};
  }
  function profileWidth(doc, layer, defs) {
    const S=globalThis.WaffleBoardShape;
    if(!S || !globalThis.WaffleBoardShapeSources || !(doc.outline?.length>=3)) return null;
    for(const item of doc.items){
      if(item.kind!=="part") continue;
      const fp=Waffle.placedFootprint(defs, item, doc);
      if(fp?.shapes?.some(s=>s.layer===layer) || fp?.pads?.some(p=>p.layer===layer)) return null;
    }
    const artwork=doc.items.filter(i=>i.layer===layer),width=artwork[0]?.width;
    if(!Number.isFinite(width) || width<=0 || !artwork.every(i=>i.kind==="graphic" && !i.fill && !i.regionShape && !i.dimension && i.width===width && i.points?.length>=2)) return null;
    const shape=doc.boardShape?S.fresh(doc):S.fromPolygon(doc.outline);
    if(!shape) return null;
    const expected=[shape.contour,...shape.cutouts].flat().filter(g=>S.segLength(g)>1e-9);
    const actual=artwork.flatMap(i=>globalThis.WaffleBoardShapeSources.itemSegments(i).map(g=>g.seg));
    if(!expected.length || expected.length!==actual.length) return null;
    // Require a unique match for every segment, allowing four native coordinate
    // units for Board6 rounding. An arc also has to match its center and sweep.
    const tol=4*unit,cell=x=>Math.floor(x/tol),close=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1])<=tol;
    const identity=g=>({kind:g.kind,ends:S.ends(g),center:g.c,mid:g.kind==="arc"?S.pointAt(g.c,g.r,g.start+S.sweep(g)/2):null});
    const bins=new Map();
    for(const stroke of actual.map(identity)) for(const [x,y] of stroke.ends){
      const key=cell(x)+":"+cell(y);
      if(!bins.has(key)) bins.set(key,new Set());
      bins.get(key).add(stroke);
    }
    const used=new Set();
    for(const target of expected.map(identity)){
      const [a,b]=target.ends, i=cell(a[0]),j=cell(a[1]),matches=new Set();
      for(let dx=-1;dx<=1;dx++) for(let dy=-1;dy<=1;dy++) for(const g of bins.get((i+dx)+":"+(j+dy)) || []){
        const [c,d]=g.ends;
        if(target.kind!==g.kind || !((close(a,c)&&close(b,d)) || (close(a,d)&&close(b,c)))) continue;
        if(target.mid && !(close(target.center,g.center) && close(target.mid,g.mid))) continue;
        matches.add(g);
        if(matches.size>1 || used.has(g)) return null;
      }
      if(!matches.size) return null;
      used.add(matches.values().next().value);
    }
    return width;
  }
  function addProfileJobs(project, manifest) {
    if(!manifest?.profilePlots?.some(row=>row.options)) return;
    const paths=manifest.paths.filter(path=>/\.pcbdoc$/i.test(path)).map(plotBoard);
    const boards=project.documents.filter(d=>d.kind==="pcb" && d.sourceName);
    const defs=new Map(project.library.map(d=>[d.id,d]));
    for(const doc of boards){
      const board=plotBoard(doc.sourceName);
      if(paths.filter(n=>n===board).length!==1 || boards.filter(d=>plotBoard(d.sourceName)===board).length!==1) continue;
      const jobs=manifest.profilePlots.filter(row=>row.board && row.board!=="[pcb document]"?row.board===board:paths.length===1);
      const match=jobs.length===1 ? jobs[0].options : null;
      if(!match || (match.origin==="auto" && !doc.origin)) continue;
      let width;
      try{ width=profileWidth(doc,match.layer,defs); }catch{ continue; }
      if(width==null || width>=1e21 || !(Number((width*(match.units==="in"?1/25.4:1)).toFixed(6))>0)) continue;
      const {layer,...plot}=match, keepout=layer==="Keepout";
      const name=boards.length===1?"Altium board profile":"Altium profile — "+doc.name.slice(0,62);
      const options={...plot,profileWidth:width,profileOnly:true,layers:{GM1:!keepout,GKO:keepout},drill:false,readme:false};
      project.outputJobs ||= [];
      if(project.outputJobs.length<100 && !project.outputJobs.some(j=>j.name===name)){
        project.outputJobs.push({name,version:2,board:doc.id,outputs:[{id:"altium-profile",kind:"gerber",label:"Board profile",options}]});
        (project.importNotes ||= []).push(doc.name+" — Saved an Altium board profile job from the selected "+(keepout?"Keep-Out":layer)+" layer.");
      }
    }
  }
  function shortString(b) {
    if(!b.length)return "";
    if(b[0]>b.length-1)throw Error("Truncated PCB string");
    return R.decodeCp1252(b.subarray(1,b[0]+1)).replace(/\0+$/,"");
  }
  // False while read() reads for an import from before doc.sourceDetailVersion, whose Altium copy must find what it holds.
  let detailed=true;
  function arcPath(c,r,start,end,l,width,clockwise=false,legacy=false) {
    if(![...c,r,start,end].every(Number.isFinite))throw Error("Invalid PCB arc geometry");
    // Equal angles are a full circle in Altium, also when they are equal only on the native nanodegree grid.
    if(detailed&&(end-start)%360&&!WaffleGeometry.wrapDegrees(end-start))end=start;
    if(legacy){
      const w=sweep(start,end),n=Math.max(2,Math.ceil(w/6));
      return path(Array.from({length:n+1},(_,i)=>A.arcPoint({c,r},start+w*i/n)),l,width);
    }
    // Some Altium artwork stores a signed radius. Shift both angles by half a turn
    // to preserve its curve and endpoints with the positive radius used by the editor.
    if(r<0){r=-r;start+=180;end+=180;}
    if(r===0)return path([[...c],[...c]],l,width);
    const arc=clockwise?{kind:"arc",c,r,start:end,end:start,ccw:false}:{kind:"arc",c,r,start,end,ccw:true};
    return path(A.arcProjection(arc),l,width,{arc});
  }
  function sweep(from,to) {
    const raw=to-from,angle=(raw%360+360)%360;
    return angle || 360;
  }
  // Board6 perimeters, polygon pours and 3D body outlines: VX/VY vertices; KIND1 makes the edge to the next
  // vertex an arc about CX/CY, counter-clockwise from SA to EA. Returns the polygon, flattened to 0.005 mm
  // chord error, and the exact shape when arcs are present (doc.boardShape or a pour's regionShape; a caller
  // that has WaffleBoardShape signs it). With `read`, an unreadable vertex (NaN) is left out and an unreadable
  // arc centre leaves a straight edge, both counted in `unreadable`; without it, they throw.
  function outline(p,legacy=false,explicitClose=false,read=mm) {
    if(!p)return {points:[],shape:null,unreadable:0};
    const vertices=[],from=[];
    let unreadable=0;
    for(let i=0;p["VX"+i]!=null && p["VY"+i]!=null;i++){
      const v=[read(p["VX"+i]),-read(p["VY"+i])];
      if(read!==mm&&!v.every(Number.isFinite)){unreadable++;continue;}
      vertices.push(v);
      from.push(i);
    }
    // A native ASCII board ends with a copy of the first vertex. Early Waffle
    // ASCII files omitted it and already use implicit closure.
    if(explicitClose && vertices.length>1 && vertices[0][0]===vertices.at(-1)[0] && vertices[0][1]===vertices.at(-1)[1])vertices.pop();
    const result=[],segs=[],distance=(u,v)=>Math.hypot(u[0]-v[0],u[1]-v[1]);
    let arcs=0;
    for(let i=0;i<vertices.length;i++){
      const a=vertices[i],b=vertices[(i+1)%vertices.length],k=from[i];result.push(a);
      let arc=null;
      if(Number(p["KIND"+k])===1&&p["CX"+k]!=null&&p["CY"+k]!=null){
        const c=[read(p["CX"+k]),-read(p["CY"+k])],start=Number(p["SA"+k]),end=Number(p["EA"+k]);
        if(!c.every(Number.isFinite))unreadable++;
        const fromVertex=distance(a,c);
        let r=fromVertex;
        if(!legacy&&p["R"+k]!=null){
          try{const declared=mm(p["R"+k]);if(declared>0&&Math.abs(declared-fromVertex)<.02)r=declared;}catch{ /* Recover the radius from the stored vertex. */ }
        }
        if(Number.isFinite(start+end)&&r>0){
          const circle={c,r},s=A.arcPoint(circle,start),e=A.arcPoint(circle,end);
          const forward=Math.max(distance(s,a),distance(e,b)),backward=Math.max(distance(e,a),distance(s,b));
          if(Math.min(forward,backward)<.02)arc=(legacy?forward<.02:forward<=backward)?{c,r,start,end,ccw:true}:{c,r,start:end,end:start,ccw:false};
        }
      }
      if(!arc){segs.push({kind:"line",a,b});continue;}
      arcs++;segs.push({kind:"arc",...arc});
      const w=arc.ccw?sweep(arc.start,arc.end):-sweep(arc.end,arc.start);
      const C=WaffleGeometryCurves, points=C.project([C.arcEdge(arc,w)],.005,
        {minSegments:2,maxSegments:3600,maxStep:arc.r>.005?360:90});
      result.push(...points.slice(1,-1));
    }
    return {points:result,shape:arcs&&result.length>=3?{version:1,contour:segs,cutouts:[],source:"altium"}:null,unreadable};
  }
  const linesOf=ring=>ring.map((a,i)=>({kind:"line",a,b:ring[(i+1)%ring.length]}));
  const truth=s=>/^(true|1|t)$/i.test(s||"");
  // Newer files end a flat record (region, board region or 3D body) with its authored contour in the
  // shape stream's form, which the flat rings already draw. Where those rings end.
  function ringsEnd(v,start,end,holeCount){
    let c=start;
    for(let r=0;r<=holeCount;r++){
      if(c+4>end)return end;
      c+=4+16*v.getUint32(c,true);
    }
    return c+4<=end&&end-c-4===37*(v.getUint32(c,true)+1)?c:end;
  }
  // Both Region streams have the same property header. The shape stream's outer contour
  // uses N+1 37-byte vertices; its closing point repeats the first XY, sometimes with a
  // different arc flag. Interior contours in BOTH streams are counted pairs of doubles.
  function regionGeometry(bytes,start,end,holeCount,extended){
    const v=view(bytes),rings=[];let c=start,contour=null;
    if(!extended)end=ringsEnd(v,start,end,holeCount);
    function count(stride,closure){
      if(c+4>end)throw Error("Truncated region contour.");
      const n=v.getUint32(c,true);c+=4;
      if(n<1||n+closure>Math.floor((end-c)/stride))throw Error("Invalid region vertex count.");
      return n;
    }
    if(extended){
      const n=count(37,1),points=[],fields={};let arcs=0;
      for(let i=0;i<n;i++,c+=37){
        const x=v.getInt32(c+1,true),y=v.getInt32(c+5,true);
        points.push([x*unit,-y*unit]);
        if(bytes[c]===0)continue;
        if(bytes[c]!==1)throw Error("Unknown shape-based region edge.");
        arcs++;fields["KIND"+i]=1;
        fields["CX"+i]=v.getInt32(c+9,true)/10000;fields["CY"+i]=v.getInt32(c+13,true)/10000;
        fields["SA"+i]=v.getFloat64(c+21,true);fields["EA"+i]=v.getFloat64(c+29,true);
      }
      if(v.getInt32(c+1,true)!==v.getInt32(start+5,true)||v.getInt32(c+5,true)!==v.getInt32(start+9,true))throw Error("Unclosed shape-based region.");
      c+=37;
      if(arcs){
        for(let i=0;i<n;i++){fields["VX"+i]=points[i][0]/.0254;fields["VY"+i]=-points[i][1]/.0254;}
        const o=outline(fields);
        if(!o.shape||o.shape.contour.filter(g=>g.kind==="arc").length!==arcs)throw Error("Inconsistent shape-based arc endpoints.");
        contour=o.shape.contour;rings.push(o.points);
      }else rings.push(points);
    }
    for(let r=extended?1:0;r<=holeCount;r++){
      const n=count(16,0),points=[];
      for(let i=0;i<n;i++,c+=16){
        const x=v.getFloat64(c,true)*unit,y=-v.getFloat64(c+8,true)*unit;
        if(!Number.isFinite(x+y)||Math.max(Math.abs(x),Math.abs(y))>1e6)throw Error("Invalid region coordinate.");
        points.push([x,y]);
      }
      if(points.length>3&&Math.hypot(points[0][0]-points.at(-1)[0],points[0][1]-points.at(-1)[1])<1e-9)points.pop();
      rings.push(points);
    }
    if(c!==end||rings.some(r=>r.length<3))throw Error("Invalid region contour length.");
    return {rings,contour};
  }
  function regionHeader(bytes,base,end){
    if(end-base<22)throw Error("Truncated region header.");
    const v=view(bytes),start=base+22+v.getUint32(base+18,true);
    if(start+4>end)throw Error("Truncated region properties.");
    const p=R.propertyRecord(bytes.subarray(base+22,start),true,true);
    return {p,start,layer:layer(p.V7_LAYER||bytes[base]),keep:!!(bytes[base+2]&2)||truth(p.KEEPOUT),locked:primitiveLocked(bytes,base),teardrop:!!(bytes[base+1]&16),
      net:v.getUint16(base+3,true),poly:v.getUint16(base+5,true),owner:v.getUint16(base+7,true),holes:v.getUint16(base+14,true)};
  }
  function regionRecords(bytes,extended,report,onInvalid){
    const rows=[],result={rows,damaged:false};
    if(!bytes?.length)return result;
    const v=view(bytes),c={i:0};let index=0;
    while(c.i<bytes.length){
      const at=c.i,record=index++;
      try{
        if(bytes[c.i++]!==11)throw Error("Unsupported region frame.");
        block(bytes,c);
        const header=regionHeader(bytes,at+5,c.i),{p,start}=header,end=extended?c.i:ringsEnd(v,start,c.i,header.holes);
        // The integer anchor is shared with the flattened contour, to one source tick. It
        // keeps source indexes stable even when an older writer omits or reorders twins.
        const min=extended?13:20;
        if(end-start<min)throw Error("Missing region outline.");
        const x=extended?v.getInt32(start+5,true):Math.round(v.getFloat64(start+4,true));
        const y=extended?v.getInt32(start+9,true):Math.round(v.getFloat64(start+12,true));
        const meta=[header.layer,header.net,header.poly,header.owner,header.holes,header.keep,p.KEEPOUTRESTRICTIONS,
          p.OBJECTKIND,p.LAYERSTACKID,p.KIND,p.SUBPOLYINDEX,truth(p.ISBOARDCUTOUT)].join("|");
        let curved=false;
        if(extended){
          const n=v.getUint32(start,true);
          if(n+1>(end-start-4)/37)throw Error("Truncated shape-based contour.");
          for(let i=0;i<n;i++)if(bytes[start+4+37*i]===1){curved=true;break;}
        }
        rows.push({...header,bytes,v,at,end,authored:end<c.i,extended,index:record,meta,anchor:[x,y],curved});
      }catch(error){result.damaged=true;onInvalid?.(record,error.message);report("Truncated "+(extended?"ShapeBasedRegions6":"Regions6")+" or invalid region record: "+error.message);if(c.i<=at+5)break;}
    }
    return result;
  }
  // Never collapse distinct shapes which merely start at the same vertex. The authored
  // anchors occur in order within the native tessellation and the hole arrays are identical.
  function twins(flat,shape,tolerance=1.01,anchors){
    const a=flat.v,b=shape.v,n=a.getUint32(flat.start,true),m=b.getUint32(shape.start,true);
    const ap=flat.start+4,bp=shape.start+4,ah=ap+16*n,bh=bp+37*(m+1);
    if(flat.meta!==shape.meta||Math.abs(flat.anchor[0]-shape.anchor[0])>tolerance||Math.abs(flat.anchor[1]-shape.anchor[1])>tolerance||!m||n<m||n!==m&&!shape.curved||ah>flat.end||bh>shape.end||flat.end-ah!==shape.end-bh)return false;
    let j=0;
    for(let i=0;i<m;i++){
      const x=b.getInt32(bp+37*i+1,true),y=b.getInt32(bp+37*i+5,true);
      while(j<n&&(Math.abs(a.getFloat64(ap+16*j,true)-x)>tolerance||Math.abs(a.getFloat64(ap+16*j+8,true)-y)>tolerance))j++;
      if(j===n)return false;
      if(anchors)anchors.push(j);
      j++;
    }
    for(let i=0;i<flat.end-ah;i++)if(flat.bytes[ah+i]!==shape.bytes[bh+i])return false;
    return true;
  }
  // Parallel cutout streams can round the same authored anchors by two ticks.
  // Use that extra allowance only for corresponding no-hole records with the
  // same properties and facets that follow each authored segment in order.
  function cutoutTwins(flat,shape){
    const S=globalThis.WaffleBoardShape, anchors=[];
    if(!S||flat.index!==shape.index||flat.holes||!shape.curved||regionKind(flat.p,flat.layer,flat.keep)!=="board cutout")return false;
    const keys=Object.keys(flat.p);
    if(keys.length!==Object.keys(shape.p).length||!keys.every(k=>flat.p[k]===shape.p[k])||
       !twins(flat,shape,2.01,anchors)||anchors[0]!==0)return false;
    let resolution,contour;
    try{
      resolution=mm(flat.p.ARCRESOLUTION);
      contour=regionGeometry(shape.bytes,shape.start,shape.end,0,true).contour;
    }catch{return false;}
    if(!(resolution>0)||!Number.isFinite(resolution)||!contour)return false;
    const count=flat.v.getUint32(flat.start,true), start=flat.start+4, lineTolerance=4*unit;
    for(const [i,g] of contour.entries()){
      const first=anchors[i]+1, end=anchors[i+1]??count;
      const [a,b]=S.ends(g), dx=b[0]-a[0],dy=b[1]-a[1],length=Math.hypot(dx,dy);
      const slack=lineTolerance/Math.max(lineTolerance,S.segLength(g));
      let at=0,interior=false;
      for(let j=first;j<end;j++){
        const o=start+16*j, p=[flat.v.getFloat64(o,true)*unit,-flat.v.getFloat64(o+8,true)*unit];
        let progress;
        if(g.kind==="arc"){
          const sweep=S.sweep(g), angle=S.angleOf(g.c,p);
          const arcPosition=((Math.sign(sweep)*(angle-g.start))%360+360)%360;
          if(Math.abs(Math.hypot(p[0]-g.c[0],p[1]-g.c[1])-g.r)>resolution)return false;
          progress=arcPosition/Math.abs(sweep);
          if(progress>1+slack&&Math.hypot(p[0]-a[0],p[1]-a[1])<=lineTolerance)progress=0;
        }else{
          const x=p[0]-a[0],y=p[1]-a[1];
          if(!length){if(Math.hypot(x,y)>lineTolerance)return false;continue;}
          if(Math.abs(x*dy-y*dx)>lineTolerance*length)return false;
          progress=(x*dx+y*dy)/(length*length);
        }
        if(!(progress>=at-slack&&progress<=1+slack))return false;
        if(progress>slack&&progress<1-slack)interior=true;
        at=Math.max(at,progress);
      }
      if(g.kind==="arc"&&!interior)return false;
    }
    return true;
  }
  // One region whose two records round its corners, or place its arcs, further apart than twins allows: the same row of both
  // streams, the same properties and holes, and the same extent and area within the resolution its arcs were divided at.
  // A board cutout has its own rule, above. Altium divides arcs at half a mil; a file may not ask for much more.
  const twinResolution=.0254;
  function rowTwins(flat,shape,report){
    const keys=Object.keys(flat.p);
    if(flat.meta!==shape.meta||keys.length!==Object.keys(shape.p).length||!keys.every(k=>flat.p[k]===shape.p[k])||
       regionKind(flat.p,flat.layer,flat.keep)==="board cutout")return false;
    try{
      const slack=Math.min(Math.max(mm(flat.p.ARCRESOLUTION),0),twinResolution)+4*unit,area=ring=>Math.abs(WaffleBoardShape.polyArea(ring));
      const [a,b]=[flat,shape].map(r=>regionGeometry(r.bytes,r.start,r.end,r.holes,r.extended).rings);
      return a.every((ring,i)=>{
        const box=A.bounds(ring),other=A.bounds(b[i]);
        return box.every((v,j)=>Math.abs(v-other[j])<=slack)&&Math.abs(area(ring)-area(b[i]))<=2*slack*(box[2]-box[0]+box[3]-box[1]);
      });
    }catch(error){report("Region records that could not be compared: "+error.message);return false;}
  }
  function pairedRegions(flat,extended,byRow,report){
    const byKey=new Map(),used=new Set(),out=[];
    const key=(s,x,y)=>s.meta+"|"+x+"|"+y;
    for(const s of extended){const k=key(s,...s.anchor);if(!byKey.has(k))byKey.set(k,[]);byKey.get(k).push(s);}
    for(const r of flat){
      let s=extended[r.index];
      if(!s||used.has(s)||!twins(r,s)){
        s=null;
        for(let x=-1;x<=1&&!s;x++)for(let y=-1;y<=1&&!s;y++)
          s=byKey.get(key(r,r.anchor[0]+x,r.anchor[1]+y))?.find(candidate=>!used.has(candidate)&&twins(r,candidate));
      }
      if(s)used.add(s);
      out.push({flat:r,shape:s});
    }
    let byOrdinal;
    for(const pair of out){
      if(pair.shape)continue;
      byOrdinal??=new Map(extended.map(row=>[row.index,row]));
      const s=byOrdinal.get(pair.flat.index);
      if(!s||used.has(s))continue;
      if(cutoutTwins(pair.flat,s))pair.shape=s;
      else if(byRow&&rowTwins(pair.flat,s,report)){pair.shape=s;pair.byRow=true;}
      if(pair.shape)used.add(s);
    }
    for(const s of extended)if(!used.has(s))out.push({shape:s});
    return out;
  }
  function regionKind(p,layer,keep){
    if(p.OBJECTKIND?.toUpperCase()==="BOARDREGION"||p.LAYERSTACKID)return "layer stack region";
    if(truth(p.ISBOARDCUTOUT)||/^board[ _]?cutout$/i.test(p.KIND||""))return "board cutout";
    if(/^(1|cutout|polygon[ _]?cutout)$/i.test(p.KIND||""))return "polygon cutout";
    if(/^(0|copper|solid)$/i.test(p.KIND??"0"))return keep||layer==="Keepout"?"keepout":"region";
    return "unsupported kind "+p.KIND;
  }
  const knownKeepoutMask=mask=>Number.isInteger(mask)&&mask>=0&&mask<=0x1f;
  function regionItem(kind,layer,{rings,contour},p={},report=undefined){
    const points=bridgeHoles(rings[0],rings.slice(1));
    if(!points)throw Error("Region hole lies outside the outline.");
    const obj=kind==="polygon cutout"?{kind:"polygon",points,layer,closed:true,cutout:true,width:0}
      :{kind:"graphic",points,layer,closed:true,fill:true,width:0};
    if(kind==="keepout"&&layer!=="Keepout")obj.keepout=true;
    if(kind==="keepout"&&p.KEEPOUTRESTRICTIONS!=null){
      const mask=Number(p.KEEPOUTRESTRICTIONS);
      if(!knownKeepoutMask(mask))throw Error("Unrecognised keepout restrictions.");
      obj.keepoutRestrictions=mask;
    }
    if(contour||rings.length>1){
      obj.regionShape={version:1,contour:contour||linesOf(rings[0]),cutouts:rings.slice(1).map(linesOf)};
      if(globalThis.WaffleBoardShape)obj.regionShape.sig=WaffleBoardShape.signature(points);
    }
    if(copper(layer)||!detailed){
      const pendingMask={};
      Object.assign(obj,manualMaskFields(p,report,"region",pendingMask));
      if(pendingMask.maskExpansion||pendingMask.pasteExpansion)ruleMaskPending.set(obj,pendingMask);
    }
    return obj;
  }
  // A library region can state its authored contour in its text, with the arcs that its stored outline draws as chords.
  function authoredContour(p,g){
    const n=Number(p.MAINCONTOURVERTEXCOUNT);if(!(n>=2))return;
    const {points,shape}=outline(p),sides=ring=>[0,1].flatMap(k=>{let a=Infinity,b=-Infinity;for(const q of ring){a=Math.min(a,q[k]);b=Math.max(b,q[k]);}return [a,b];});
    const own=sides(g.rings[0]);
    if(points.length<3||p["VX"+n]!=null||sides(points).some((v,i)=>!(Math.abs(v-own[i])<.01)))return;
    g.rings[0]=points;g.contour=shape?.contour||linesOf(points);
  }
  // One ring from an outline and its holes: each hole, rightmost first, joins
  // the ring through two coincident horizontal segments from its rightmost
  // vertex to the nearest ring edge to the right (the cut-ins of Gerber
  // regions). Holes are oriented against the outline, so nonzero and even-odd
  // fills agree.
  function bridgeHoles(outer,holes){
    const area=r=>{let s=0;for(let i=0;i<r.length;i++){const a=r[i],b=r[(i+1)%r.length];s+=a[0]*b[1]-b[0]*a[1];}return s;};
    const base=area(outer)>=0?outer.slice():outer.slice().reverse();
    if(!holes.length)return base;
    const list=holes.map(h=>{
      const q=area(h)<=0?h.slice():h.slice().reverse();let m=0;
      for(let i=1;i<q.length;i++)if(q[i][0]>q[m][0]||(q[i][0]===q[m][0]&&q[i][1]<q[m][1]))m=i;
      return {q,m,x:q[m][0]};
    }).sort((a,b)=>b.x-a.x);
    let total=base.length,maxEids=base.length;
    for(const {q} of list){total+=q.length+3;maxEids+=q.length+4;}
    // Compress the U <= H distinct hole query y-coordinates into a segment tree of size 2*M.
    // Each edge covers a half-open y-range [lo, hi) -> O(log U) canonical nodes; split edges are
    // marked dead and swap-popped on visit, guaranteeing O(V log H) time and O(V log H) memory.
    const ys=list.map(h=>h.q[h.m][1]).sort((a,b)=>a-b);
    let U=0;for(let i=0;i<ys.length;i++)if(!U||ys[i]!==ys[U-1])ys[U++]=ys[i];
    ys.length=U;
    let M=1;while(M<U)M<<=1;
    const tree=new Array(2*M),lower=v=>{let lo=0,hi=U;while(lo<hi){const mid=(lo+hi)>>>1;if(ys[mid]<v)lo=mid+1;else hi=mid;}return lo;};
    const pt=new Array(total),next=new Int32Array(total),ord=new Float64Array(total);
    const nodeEdge=new Int32Array(total).fill(-1),edgeNode=new Int32Array(maxEids),dead=new Uint8Array(maxEids);
    let n=0,head=0,eidCount=0;
    const kill=k=>{const id=nodeEdge[k];if(id>=0){dead[id]=1;nodeEdge[k]=-1;}};
    const index=k=>{
      const y1=pt[k][1],y2=pt[next[k]][1];if(y1===y2)return;
      const L=lower(y1<y2?y1:y2),R=lower(y1<y2?y2:y1)-1;if(L>R)return;
      const id=eidCount++;edgeNode[id]=k;nodeEdge[k]=id;
      for(let l=L+M,r=R+M;l<=r;l>>=1,r>>=1){
        if(l&1){(tree[l]||(tree[l]=[])).push(id);l++;}
        if(!(r&1)){(tree[r]||(tree[r]=[])).push(id);r--;}
      }
    };
    const renumber=()=>{let k=head,i=0;do{ord[k]=i++;k=next[k];}while(k!==head);};
    for(const p of base){pt[n]=p;next[n]=n+1;ord[n]=n;n++;}
    next[n-1]=0;
    for(let k=0;k<n;k++)index(k);
    const same=(u,w)=>u[0]===w[0]&&u[1]===w[1];
    for(const {q,m} of list){
      const mp=q[m],my=mp[1],mx=mp[0];let best=Infinity,edge=-1;
      for(let v=lower(my)+M;v>0;v>>=1){
        const b=tree[v];if(!b)continue;
        for(let i=b.length-1;i>=0;i--){
          const id=b[i];
          if(dead[id]){b[i]=b[b.length-1];b.pop();continue;}
          const k=edgeNode[id],a=pt[k],p=pt[next[k]];
          if((a[1]<=my)===(p[1]<=my))continue;
          const x=a[0]+(my-a[1])*(p[0]-a[0])/(p[1]-a[1]);
          if(x>mx&&(x<best||(x===best&&ord[k]<ord[edge]))){best=x;edge=k;}
        }
      }
      if(edge<0)return null;
      if(next[edge]===head){head=edge;renumber();}
      const after=next[edge],a=pt[edge],b=pt[after],H=[best,my],start=n;
      let anchor=edge,tailNext=after,reindexEdge=false;
      if(same(H,b)){
        anchor=after;tailNext=next[after];kill(after);
        for(let k=0;k<=q.length;k++)pt[n++]=q[(m+k)%q.length];
        pt[n++]=b;
      }else if(same(H,a)){
        kill(edge);
        for(let k=0;k<=q.length;k++)pt[n++]=q[(m+k)%q.length];
        pt[n++]=a;
      }else{
        kill(edge);reindexEdge=true;
        pt[n++]=H;
        for(let k=0;k<=q.length;k++)pt[n++]=q[(m+k)%q.length];
        pt[n++]=H;
      }
      const added=n-start;
      for(let k=start;k<n-1;k++)next[k]=k+1;
      next[n-1]=tailNext;next[anchor]=start;
      let lo=ord[anchor],hi=tailNext===head?lo+added+1:ord[tailNext],step=(hi-lo)/(added+1);
      if(!(step>Math.abs(hi)*1e-14&&lo+added*step<hi)){renumber();lo=ord[anchor];hi=tailNext===head?lo+added+1:ord[tailNext];step=(hi-lo)/(added+1);}
      for(let k=start,j=1;k<n;k++,j++)ord[k]=lo+j*step;
      if(reindexEdge)index(edge);
      for(let k=start;k<n;k++)index(k);
    }
    const ring=new Array(n);let k=head,i=0;do{ring[i++]=pt[k];k=next[k];}while(k!==head);
    ring.length=i;
    return ring;
  }
  function addBoardCutout(doc,g){
    const o=doc.outline;
    if(o.length<3)throw Error("Board cutout needs a board perimeter.");
    const S=globalThis.WaffleBoardShape,outer=g.contour||linesOf(g.rings[0]);
    const shape=doc.boardShape||={version:1,contour:linesOf(o),cutouts:[],source:"altium"};
    if(g.rings.length===1){shape.cutouts.push(S?S.orient(outer,false):outer);return;}
    // A hole in the negative region leaves material inside the cutout. A cut-in makes
    // that area available to existing containment and pour code as one even-odd loop.
    // Keep the disjoint machining contours as well, so the cut-in itself is never milled.
    const item=regionItem("region","Multi",g);
    const path=globalThis.WaffleBoardShapeSources?.cutInContours(outer,g.rings.slice(1).map(linesOf))||linesOf(item.points),ring=S?S.orient(path,false):path,index=shape.cutouts.length;
    shape.cutouts.push(ring);
    const cutout={...item.regionShape};
    if(S)cutout.sig=S.signature(S.flattenContour(ring));else delete cutout.sig;
    (shape.cutoutRegions||={})[index]=cutout;
  }
  function asciiRegion(p){
    const holes=Number(p.HOLECOUNT||0),native=p.MAINCONTOURVERTEXCOUNT!=null;
    if(!Number.isInteger(holes)||holes<0||holes>65535)throw Error("Invalid ASCII region hole count.");
    function ring(n,xKey,yKey,raw){
      if(!Number.isInteger(n)||n<3||n>1e6)throw Error("Invalid ASCII region vertex count.");
      const points=[];
      for(let i=0;i<n;i++){
        const x=p[xKey+i],y=p[yKey+i];
        if(x==null||y==null||x===""||y==="")throw Error("Truncated ASCII region contour.");
        const q=raw?[Number(x),Number(y)]:[mm(x),-mm(y)];
        if(!q.every(Number.isFinite)||Math.max(Math.abs(q[0]),Math.abs(q[1]))*(raw?unit:1)>1e6)throw Error("Invalid ASCII region coordinate.");
        points.push(q);
      }
      return points;
    }
    // Flat outer rings and every native hole are doubles in 1/10000 mil.
    // An authored outer contour uses typed VX/Y edges in Altium lengths.
    const flat=native&&p.MVX0!=null,raw=[],o=flat?null:outline(p),rings=[];
    if(flat)raw.push(ring(+p.MAINCONTOURVERTEXCOUNT,"MVX","MVY",true));
    else{
      const n=Number(p.MAINCONTOURVERTEXCOUNT);
      if(native&&(!Number.isInteger(n)||n<1||n>1e6||p["VX"+(n-1)]==null||p["VY"+(n-1)]==null))throw Error("Invalid authored ASCII region contour.");
      rings.push(o.points);
    }
    for(let h=0;h<holes;h++){
      const prefix="HOLE"+h;
      if(native)raw.push(ring(+p[prefix+"VERTEXCOUNT"],"H"+h+"VX","H"+h+"VY",true));
      else rings.push(ring(+p[prefix+"COUNT"],prefix+"VX",prefix+"VY",false));
    }
    // A whole tick converts as a mil length does (mm), so a hole vertex meets the contour vertex it shares exactly.
    const at=t=>Number.isSafeInteger(t)?tickMM(t):t*unit;
    for(const loop of raw)rings.push(loop.map(([x,y])=>[at(x),-at(y)]));
    if(rings[0].length<3||rings.some(r=>r.some(([x,y])=>!Number.isFinite(x+y)||Math.max(Math.abs(x),Math.abs(y))>1e6)))throw Error("Invalid ASCII region contour.");
    return {rings,contour:o?.shape?.contour||null,nativeRings:flat?raw:null};
  }

  // Polygons6 record -> polygon item settings, or null when it is no
  // copper pour Waffle models (keep-outs become cutouts). Altium writes NAME
  // as comma-separated character codes. Clearance and connect style come from
  // the rules (Clearance, Polygon Connect Style), so they are left unset.
  /** @param {Record<string,string>} p @param {{toLayer?:(layer:string)=>string, netName?:(id:number)=>string, planes?:Record<string,string>, binary?:boolean, unreadable?:(count:number)=>void, report?:(note:string)=>void}} [options] */
  function polygon(p,{toLayer,netName,planes,binary=false,unreadable,report}={}){
    // An optional length: NaN when absent or unreadable.
    const length=s=>{try{return s===undefined||s===""?NaN:mm(s);}catch{return NaN;}};
    const ok=Number.isFinite,type=String(p.POLYGONTYPE||"Polygon").toLowerCase();
    const plane=type==="split plane"?planes?.[String(p.LAYER).toUpperCase()]:null;
    if(type!=="polygon"&&!plane)return null;
    // The vertices and arcs as the board outline reads them (one parse, one flattening, one arc rule);
    // an unreadable vertex or arc centre is left out of the pour and passed to `unreadable`.
    const o=outline(p,false,true,length),points=o.points;
    if(o.unreadable)unreadable?.(o.unreadable);
    const layer=plane||(toLayer?toLayer(p.LAYER):p.LAYER);
    if(points.length<3||!/^(?:Top|Bottom|Inner [1-9]\d?)$/.test(layer||""))return null;
    const raw=String(p.NAME||""),coded=/^\d{1,5}(?:,\d{1,5})*$/.test(raw)&&(raw.includes(",")||p.INDEXFORSAVE!=null);
    const name=coded?String.fromCharCode(...raw.split(",",200).map(Number)):raw;
    const fields={layer,net:p.NET!=null&&netName?netName(+p.NET)||"":"",name:name.slice(0,200),
      removeDeadCopper:p.REMOVEDEAD==null?true:yes(p.REMOVEDEAD),pourOverSameNet:p.POUROVER==null?true:yes(p.POUROVER),
      pourIndex:ok(+p.POURINDEX)?+p.POURINDEX:0};
    // POUROVER=FALSE can accompany either native style 0 or 2. Preserve
    // the precise choice while the corresponding editable setting is intact.
    if(p.POUROVER!=null&&/^[012]$/.test(p.POUROVERSTYLE||""))
      fields.sourcePourOver={style:Number(p.POUROVERSTYLE),sameNet:fields.pourOverSameNet};
    if(o.shape){
      if(globalThis.WaffleBoardShape)o.shape.sig=WaffleBoardShape.signature(points);
      fields.regionShape=o.shape;
    }
    if(plane){
      if(yes(p.KEEPOUT)||!detailed&&!fields.net)return null;
      fields.powerPlane={sourceLayer:String(p.LAYER).toUpperCase()};
      fields.removeDeadCopper=false;fields.minPrimLength=0;fields.arcApproximation=.001;
    }
    if(yes(p.SHELVED))fields.shelved=true;
    if(yes(p.LOCKED))fields.locked=true;
    if(yes(p.KEEPOUT))fields.cutout=true;
    const min=length(p.MINPRIMLENGTH),arc=length(p.ARCRESOLUTION);
    if(min>=0)fields.minPrimLength=min;
    if(arc>0)fields.arcApproximation=Math.max(.0005,arc);
    // Island threshold: internal units squared (1e-4 mil) in binary records, mil² in old ASCII ones.
    const area=+(p.AREATHRESHOLD??p.ISLANDAREATHRESHOLD);
    if(yes(p.REMOVEISLANDSBYAREA)&&area>0)fields.islandAreaThreshold=binary||p.INDEXFORSAVE!=null||area>1e6?area*R.TICK_SQ:area*.0254*.0254;
    // Hatched: Altium draws tracks of TRACKWIDTH on a GRIDSIZE pitch.
    const hatch=String(p.HATCHSTYLE||"Solid").toLowerCase(),w=length(p.TRACKWIDTH),g=length(p.GRIDSIZE);
    if(w>0&&w<=100)fields.hatchWidth=w;
    if(g>0&&g<=100)fields.hatchPitch=g;
    // None (Outlines Only): tracks of TRACKWIDTH round the fill's boundary (Waffle's outline fill).
    if(hatch==="none")fields.fillMode="outline";
    else if(hatch!=="solid"){
      fields.fillMode="hatched";
      if(fields.hatchPitch)fields.hatchPitch=Math.max(fields.hatchPitch,(fields.hatchWidth||.15)*1.01);
      fields.hatchAngle=/45/.test(hatch)?45:/horizontal/.test(hatch)?0:90;
    }
    // Remove Necks When Copper Width Less Than: REMOVENECKS with NECKWIDTHTHRESHOLD (Altium's default 5 mil).
    if(yes(p.REMOVENECKS)){const nw=length(p.NECKWIDTHTHRESHOLD);fields.neckWidth=Math.min(5,nw>0?nw:.127);
      if(yes(p.NECKWIDTHFROMRULE))report?.("Pours that take their neck width from a design rule in Altium, kept as a fixed width");}
    // Altium's pour-over styles: 0 none, 1 all same-net objects (pourOverSameNet), 2 same-net polygons only, which
    // pourOverSameNet cannot say; the style is kept only with the import provenance (sourcePourOver).
    if(/^\s*2\s*$/.test(p.POUROVERSTYLE||""))report?.("Pours set to pour over same-net polygons only (Altium's pour-over style 2), which Waffle does not keep");
    if(yes(p.OPTIMALVOIDROTATION))report?.("Pours with Altium's Optimal Void Rotation setting, which Waffle does not keep");
    return {kind:"polygon",points,closed:true,...fields};
  }
  // Altium names a channel's component after the schematic's: R1A, R1_CH2, CH2_R1.
  const channelName=(ref,base)=>ref.startsWith(base)&&/^\D/.test(ref.slice(base.length))||ref.endsWith(base)&&/[^A-Za-z0-9]$/.test(ref.slice(0,-base.length));
  function setBoardGeometry(doc,p,legacy=false,explicitClose=false){
    const o=outline(p,legacy,explicitClose);doc.outline=o.points;if(o.shape)doc.boardShape=o.shape;
    // The stored geometry is absolute. ORIGINX/Y are the independent relative
    // origin (Edit > Origin), also available as a fabrication output datum.
    if(!p?.ORIGINX||!p.ORIGINY)return;
    try{
      const [x,y]=unitPoint(p,"ORIGINX","ORIGINY");
      if(Number.isFinite(x)&&Number.isFinite(y))doc.origin=[x||0,y||0];
    }catch{/* Older or malformed Board records can omit the relative origin. */}
  }
  // Board6 LAYER<id>NAME of the mechanical layers (V7 ids 57-72 = Mechanical
  // 1-16): the names the designer gave them ("Board Shape", "Top Courtyard").
  // Waffle keeps its own keys (layer rules, colours and outputs read them) and shows these names through doc.layerNames.
  function mechanicalNames(p){
    const out={};if(!p)return out;
    for(let id=57;id<=72;id++){
      const key=layer(id),raw=String(p["LAYER"+id+"NAME"]??"").replace(/[\x00-\x1f\x7f]/g,"").trim().slice(0,64);
      if(raw&&WaffleLayers.key(raw)!==key)out[key]=raw;
    }
    // Mechanical 17 and up have no V7 slot; the V8 table names them by LAYERID 0x1020000 + k. Their objects keep the
    // source layer name (MECHANICAL26), so their names are reported with them (highMechanical), not kept.
    // A file without that table names them in LAYERV7_<n>.
    const table=p.LAYER_V8_0NAME!=null?"LAYER_V8_":"LAYERV7_";
    for(let n=0;p[table+n+"NAME"]!=null;n++){
      const k=Number(p[table+n+"LAYERID"])-0x1020000,key="Mechanical "+k;
      const raw=String(p[table+n+"NAME"]).replace(/[\x00-\x1f\x7f]/g,"").trim().slice(0,64);
      if(WaffleAltiumRecords.highMechanical(key)&&raw&&raw.toLowerCase()!==key.toLowerCase())(out[HIGH]||={})["MECHANICAL"+k]=raw;
    }
    return out;
  }
  // Altium's unions (UNIONINDEX, a track's or an arc's union word) group objects for selection and moving. A free
  // object, a part or a pour keeps its membership in the editor's unionId (board-edit.js), one id per union index.
  // A footprint primitive has no unionId, so those are counted in the notes. Accordion SmartUnions map into
  // doc.lengthTuning.meanders with their union names from UnionNames.
  const UNION_NOTE="Objects in Altium unions inside components, which Waffle does not keep as unions";
  const unionIndex=p=>{const v=String(p?.UNIONINDEX??"").trim();return /^[1-9]\d{0,9}$/.test(v)?Number(v):0;};
  function readUnionNames(bytes){
    const out=new Map();if(!bytes||bytes.length<4)return out;
    const v=view(bytes),n=v.getUint32(0,true);let at=4;
    for(let i=0;i<n&&at+8<=bytes.length;i++){
      const idx=v.getUint32(at,true),len=v.getUint32(at+4,true);at+=8;
      if(len>bytes.length-at)break;
      let s="";for(let k=0;k+1<len;k+=2){const ch=v.getUint16(at+k,true);if(ch===0)break;s+=String.fromCharCode(ch);}
      s=s.replace(/[\x00-\x1f\x7f]/g,"").trim().slice(0,128);
      if(idx&&s)out.set(idx,s);
      at+=len;
    }
    return out;
  }
  function smartDim(raw){
    if(raw==null||raw==="")return null;
    const s=String(raw).trim();if(!s)return null;
    if(/\s*(?:mil|mm)\s*$/i.test(s)){try{const v=mm(s);return Number.isFinite(v)?v:null;}catch{return null;}}
    if(/^-?\d+$/.test(s))return tickMM(Number(s));
    try{const v=mm(s);return Number.isFinite(v)?v:null;}catch{return null;}
  }
  function isAccordionSmartUnion(p){
    const ut=/^\d+$/.test(String(p.UNIONTYPE??"").trim())?Number(p.UNIONTYPE):null;
    if(ut===9||p.CHAMFERFILLETSIZE!=null||p.HOLDASPECTRATIO!=null)return false;
    if(p.VIAPADCLEARANCE!=null||p.STAGGER!=null||p.ISCONSTRAINAREA!=null||p.STEP!=null||
      (p.DIAMETER!=null&&p.HOLESIZE!=null&&p.STARTLAYER!=null))return false;
    if(ut===4||ut===1)return true;
    if(/^(?:accordion|meander|lengthtun)/i.test(String(p.OBJECTKIND||p.OBJECTID||p.TYPE||"")))return true;
    return p.TRACETUNINGVALID!=null||p.ACCORDIONLENGTH!=null||p.ACCLIST0!=null||p.TUNEDOBJECT!=null||
      p.AMPLITUDE!=null||p.MAXAMPLITUDE!=null||p.SINGLEENDEDMAXAMPLITUDE!=null||p.DIFFPAIRMAXAMPLITUDE!=null||
      p.TARGETLENGTH!=null||p.CLIPSTYLE!=null||p.MITTERRADIUSRATIO!=null;
  }
  function hashSmartItems(items){
    const r6=v=>Math.round(v*1e6)/1e6+0;
    const hashVal=v=>{
      let h1=2166136261,h2=5381;
      const text=s=>{for(let i=0;i<s.length;i++){const c=s.charCodeAt(i);h1=Math.imul(h1^c,16777619);h2=Math.imul(h2,33)^c;}};
      const val=x=>{
        if(Array.isArray(x)){text("[");for(const e of x)val(e);text("]");}
        else if(x&&typeof x==="object"){text("{");for(const k of Object.keys(x).sort())if(x[k]!==undefined){text(k);text(":");val(x[k]);text(",");}text("}");}
        else if(typeof x==="number")text(Number.isFinite(x)?String(r6(x)):"nan");
        else text(String(x));
      };
      val(v);
      return (h1>>>0).toString(16).padStart(8,"0")+(h2>>>0).toString(16).padStart(8,"0");
    };
    const itemHashes=items.map(it=>hashVal([it.kind,it.net||"",it.layer||"",it.width??null,it.points||null,it.arc||null])).sort();
    return hashVal(itemHashes);
  }
  function chainEndpoints(items){
    const key=p=>Math.round(p[0]*1e4)+","+Math.round(p[1]*1e4),deg=new Map(),pts=new Map();
    let copperLen=0,hasArc=false;
    for(const it of items){
      if(!Array.isArray(it.points)||it.points.length<2)continue;
      // (A track of no length, which Altium leaves on a joint or an end, would hide that end.)
      if(it.points.every(p=>key(p)===key(it.points[0])))continue;
      if(it.arc)hasArc=true;
      for(let i=1;i<it.points.length;i++)copperLen+=Math.hypot(it.points[i][0]-it.points[i-1][0],it.points[i][1]-it.points[i-1][1]);
      for(const p of [it.points[0],it.points[it.points.length-1]]){const k=key(p);deg.set(k,(deg.get(k)||0)+1);if(!pts.has(k))pts.set(k,p);}
    }
    const ends=[];for(const [k,c] of deg)if(c===1)ends.push(pts.get(k));
    if(ends.length>=2){
      let a=ends[0],b=ends[1],bd=-1;
      for(let i=0;i<ends.length;i++)for(let j=i+1;j<ends.length;j++){const d=Math.hypot(ends[j][0]-ends[i][0],ends[j][1]-ends[i][1]);if(d>bd){bd=d;a=ends[i];b=ends[j];}}
      return {a,b,copperLen,hasArc};
    }
    return {a:null,b:null,copperLen,hasArc};
  }
  function parseSmartUnions(doc,streams,unionNames,unionOf,ids,notes,evidence){
    const bytes=streams?.get("smartunions/data");
    if(!bytes?.length)return {meanders:[],other:0,usedUnions:new Set()};
    const r6=v=>Math.round(v*1e6)/1e6+0;
    const meanders=[],usedUnions=new Set();let other=0;
    const byUnion=new Map();
    for(const it of doc.items)if(it.unionId&&(it.kind==="track"||it.kind==="graphic")&&Array.isArray(it.points)&&it.points.length>=2){
      if(!byUnion.has(it.unionId))byUnion.set(it.unionId,[]);
      byUnion.get(it.unionId).push(it);
    }
    const c={i:0};let index=0;
    while(c.i<bytes.length){
      const src="smartunions/data#"+index++;
      const b=block(bytes,c);if(!b.length)continue;
      const p=R.propertyRecord(b,true,true);
      const uIdx=unionIndex({UNIONINDEX:p.UNIONINDEX??p.FUNIONINDEX});
      const uType=/^\d+$/.test(String(p.UNIONTYPE??"").trim())?Number(p.UNIONTYPE):null;
      if(!isAccordionSmartUnion(p)){
        other++;evidence?.("SmartUnion",src,"dropped",null,"Unsupported SmartUnion type "+(uType??"unknown")+".");continue;
      }
      if(uIdx)usedUnions.add(uIdx);
      const members=uIdx?(byUnion.get(unionOf(uIdx))||[]):[];
      const byNet=new Map();
      for(const it of members){const k=it.net||"";if(!byNet.has(k))byNet.set(k,[]);byNet.get(k).push(it);}
      const netKeys=[...byNet.keys()].filter(Boolean);
      const isPair=uType===2||truth(p.ISDIFFPAIR)||!!(p.DIFFPAIR||p.PAIR||p.PARTNERNET)||netKeys.length===2;
      const kind=isPair&&netKeys.length>=2?"pair":"single";
      const net=netKeys[0]||String(p.NETNAME||p.NET||"").trim()||"";
      const partner=kind==="pair"?(netKeys[1]||String(p.PARTNERNET||"").trim()||undefined):undefined;
      const netItems=net&&byNet.has(net)?byNet.get(net):members;
      const partnerItems=partner&&byNet.has(partner)?byNet.get(partner):[];
      const c1=chainEndpoints(netItems),c2=kind==="pair"?chainEndpoints(partnerItems):null;
      let a=c1.a,b1=c1.b;
      if((!a||!b1)&&p.SX!=null&&p.SY!=null&&p.EX!=null&&p.EY!=null){
        try{
          const sx=mm(p.SX),sy=-mm(p.SY),ex=mm(p.EX),ey=-mm(p.EY);
          if(Math.hypot(ex-sx,ey-sy)>1e-6){a=[sx,sy];b1=[ex,ey];}
        }catch{/* ignore unreadable endpoints */}
      }
      if((!a||!b1)&&p.X1!=null&&p.Y1!=null&&p.X2!=null&&p.Y2!=null){
        try{a=[mm(p.X1),-mm(p.Y1)];b1=[mm(p.X2),-mm(p.Y2)];}catch{/* ignore unreadable box */}
      }
      const pa=c2?.a||null,pb=c2?.b||null;
      const netLayer=members.find(m=>m.layer)?.layer||(p.LAYER?layer(p.LAYER):"Top");
      const width=members.find(m=>m.width>0)?.width??null;
      const hasArc=c1.hasArc||!!c2?.hasArc;
      const baseLen1=a&&b1?Math.hypot(b1[0]-a[0],b1[1]-a[1]):0;
      const baseLen2=pa&&pb?Math.hypot(pb[0]-pa[0],pb[1]-pa[1]):0;
      const added=kind==="pair"&&pa&&pb?((c1.copperLen-baseLen1)+(c2.copperLen-baseLen2))/2:Math.max(0,c1.copperLen-baseLen1);
      // Detect one- vs two-sided excursions from member vertices across baseline a..b.
      let sides=p.SIDES==="2"||/^double|both/i.test(p.SIDES||"")||(p.SINGLESIDE!=null&&!truth(p.SINGLESIDE))?2:1;
      if(sides===1&&a&&b1&&baseLen1>1e-6){
        const ux=(b1[0]-a[0])/baseLen1,uy=(b1[1]-a[1])/baseLen1,thr=(width||0.15)/2+0.01;
        let pos=false,neg=false;
        for(const it of netItems)for(const pt of it.points){const lat=(pt[0]-a[0])*-uy+(pt[1]-a[1])*ux;if(lat>thr)pos=true;if(lat<-thr)neg=true;}
        if(pos&&neg)sides=2;
      }
      const styleRaw=String(p.STYLE||p.TUNINGSTYLE||p.PATTERN||"").trim();
      const style=/trombone/i.test(styleRaw)?"trombone":/sawtooth/i.test(styleRaw)?"sawtooth":/arc/i.test(styleRaw)?"arcs":/round/i.test(styleRaw)?"rounded":/miter/i.test(styleRaw)?"mitered":"accordion";
      const cornerRaw=String(p.CORNERSTYLE??p.SINGLEENDEDCORNERSTYLE??p.DIFFPAIRCORNERSTYLE??p.CORNERMODE??"").trim();
      const corner=cornerRaw==="0"||/90|square/i.test(cornerRaw)?"square":cornerRaw==="1"||/miter|45/i.test(cornerRaw)?"mitered":cornerRaw==="2"||/arc/i.test(cornerRaw)?"arc":cornerRaw==="3"||/round/i.test(cornerRaw)?"round":hasArc?"arc":"mitered";
      const amplitude=smartDim(p.AMPLITUDE??p.MAXAMPLITUDE??(isPair?p.DIFFPAIRMAXAMPLITUDE:p.SINGLEENDEDMAXAMPLITUDE));
      const maxAmplitude=smartDim(p.MAXAMPLITUDE??(isPair?p.DIFFPAIRMAXAMPLITUDE:p.SINGLEENDEDMAXAMPLITUDE));
      const minAmplitude=smartDim(p.MINAMPLITUDE);
      const gap=smartDim(p.GAP??p.SPACE??p.MINSPACE??p.GAPWIDTH??(isPair?p.DIFFPAIRMINSPACE:p.SINGLEENDEDMINSPACE));
      const miterRaw=p.MITER??p.MITERPERCENT??p.MITTERRADIUSRATIO??p.MITERRADIUSRATIO;
      const miter=miterRaw!=null&&Number.isFinite(Number(miterRaw))?Math.max(0,Math.min(1,Number(miterRaw)>1?Number(miterRaw)/100:Number(miterRaw))):(corner==="square"?0:0.5);
      const target=smartDim(p.TARGETLENGTH??p.TARGET);
      const tolerance=smartDim(p.TOLERANCE);
      const rawName=unionNames.get(uIdx)||String(p.NAME||"").replace(/[\x00-\x1f\x7f]/g,"").trim().slice(0,128);
      const name=rawName||((kind==="pair"?"Pair accordion ":"Accordion ")+(net||"#"+uIdx));
      const id=ids?ids.link("meander:"+(uIdx||index)):"altium-meander-"+(uIdx||index);
      const def={
        id,kind,name,net,...(partner?{partner}:{}),layer:netLayer,...(width!=null?{width:r6(width)}:{}),
        source:{
          origin:"altium",...(uIdx?{unionId:unionOf(uIdx),unionIndex:uIdx}:{}),...(uType!=null?{unionType:uType}:{}),
          itemIds:members.map(m=>m.id),
          ...(a&&b1?{a:[r6(a[0]),r6(a[1])],b:[r6(b1[0]),r6(b1[1])]}:{}),
          ...(pa&&pb?{pa:[r6(pa[0]),r6(pa[1])],pb:[r6(pb[0]),r6(pb[1])]}:{}),
          itemHash:hashSmartItems(members),
        },
        params:{
          style,sides,corner,miter,
          ...(amplitude!=null&&amplitude>0?{amplitude:r6(amplitude)}:{}),
          ...(maxAmplitude!=null&&maxAmplitude>0?{maxAmplitude:r6(maxAmplitude)}:{}),
          ...(minAmplitude!=null&&minAmplitude>=0?{minAmplitude:r6(minAmplitude)}:{}),
          ...(gap!=null&&gap>0?{gap:r6(gap)}:{}),
          ...(target!=null&&target>0?{target:r6(target)}:{}),
          ...(tolerance!=null&&tolerance>=0?{tolerance:r6(tolerance)}:{}),
        },
        added:r6(added),
      };
      meanders.push(def);
      evidence?.("SmartUnion",src,"kept",null,"Parametric meander '"+name+"' ("+members.length+(members.length===1?" object":" objects")+").");
    }
    return {meanders,other,usedUnions};
  }
  // Component record fields naming the library a part came from (counted in the notes, not kept).
  const LIBRARY_LINK=["SOURCEFOOTPRINTLIBRARY","SOURCECOMPONENTLIBRARY","SOURCELIBREFERENCE","SOURCEDESCRIPTION","FOOTPRINTDESCRIPTION",
    "SOURCECOMPLIBRARYIDENTIFIER"];
  // The mask and overlay colours of the 3D view that the board was saved with, BGR integers in `-separated fields. null: it
  // has none, or takes those of the program.
  function viewColors(p){
    const view=new Map(String(p["3DCONFIGURATION"]||"").split("`").map(s=>[s.slice(0,s.indexOf("=")).toUpperCase(),s.slice(s.indexOf("=")+1)]));
    const color=k=>{const v=view.get("CFG3D."+k+"COLOR");return v?WaffleAltiumRecords.colorHex(v):null;};
    const sides=k=>({Top:color("TOP"+k),Bottom:color("BOT"+k)}),mask=sides("SOLDERMASK"),silk=sides("SILKSCREEN");
    return truth(view.get("CFG3D.USESYSCOLORSFOR3D"))||![mask,silk].some(c=>c.Top||c.Bottom)?null:{mask,silk};
  }
  // Board6 settings Waffle has no place for, named in the import notes. Mechanical layer kinds
  // (V7 LAYER<57..72>MECHKIND, V8 LAYER_V8_<n>MECHKIND by its LAYERID 0x1020001 + k - 1) and the
  // MECHPAIR<n>L1/L2 pairs that swap on a flip; the Layer Stack Manager document
  // (V9_STACKCUSTOMDATA) and the per-layer copper orientation.
  const mechanicalKey=k=>k===1?"Mechanical":k>16?"MECHANICAL"+k:"Mechanical "+k;
  const layerText=s=>String(s).replace(/[\x00-\x1f\x7f]/g,"").slice(0,64);
  const kindsNote=kinds=>"Mechanical layer kinds are not kept: "+[...kinds].sort((a,b)=>a[0]-b[0]).map(([k,v])=>"Mechanical "+k+" "+layerText(v)).join(", ")+".";
  function mechanicalKinds(p){
    const kinds=new Map();
    for(let id=57;id<=72;id++)if(truth(p["LAYER"+id+"MECHENABLED"])&&p["LAYER"+id+"MECHKIND"])kinds.set(id-56,p["LAYER"+id+"MECHKIND"]);
    for(let n=0;p["LAYER_V8_"+n+"NAME"]!=null;n++){
      const k=Number(p["LAYER_V8_"+n+"LAYERID"])-0x1020000;
      if((k>=1&&k<=16||WaffleAltiumRecords.highMechanical("MECHANICAL"+k))&&truth(p["LAYER_V8_"+n+"MECHENABLED"])&&p["LAYER_V8_"+n+"MECHKIND"]&&!kinds.has(k))kinds.set(k,p["LAYER_V8_"+n+"MECHKIND"]);
    }
    return kinds;
  }
  function unkeptBoardSettings(p,notes,managerStack){
    if(!p)return;
    const kinds=mechanicalKinds(p),pairs=[];
    const mech=s=>{const m=/^MECHANICAL(\d+)$/i.exec(String(s||"").trim());return m?"Mechanical "+m[1]:null;};
    for(let n=0;p["MECHPAIR"+n+"L1"]!=null;n++){const a=mech(p["MECHPAIR"+n+"L1"]),b=mech(p["MECHPAIR"+n+"L2"]);if(a&&b)pairs.push(a+" and "+b);}
    if(kinds.size)notes.push(kindsNote(kinds));
    if(pairs.length)notes.push("Mechanical layer pairs are not kept: "+pairs.join(", ")+". Flipping a part in Waffle leaves its mechanical shapes on their layer.");
    if(p.V9_STACKCUSTOMDATA||Object.keys(p).some(k=>/COPPERORIENTATION$/.test(k)))
      notes.push(managerStack?"Altium's copper orientation and impedance properties are not imported.":"The layer stack comes from the board's layer table. Altium's Layer Stack Manager data is not imported: surface finish, copper orientation and the material and impedance properties it stores.");
  }
  // Objects on Mechanical 17 and up keep the source layer name (MECHANICAL26): Waffle's "Mechanical 17".."19" are
  // KiCad's and Eagle's technical layers (adhesive, margin, glue), and every earlier import kept the raw name,
  // which an Altium copy of it compares. The notes name each such layer, its Altium name and its object count.
  const HIGH=Symbol("mechanical layer names above 16");
  function highMechanical(doc,library,names,notes){
    const counts=new Map(),take=o=>{const l=/^MECHANICAL\d/i.test(o?.layer||"")&&o.layer.toUpperCase();if(l&&WaffleAltiumRecords.highMechanical(l))counts.set(l,(counts.get(l)||0)+1);};
    doc.items.forEach(take);(doc.bodies3d||[]).forEach(take);for(const i of doc.items)(i.bodies3d||[]).forEach(take);
    for(const def of library){def.footprint?.pads?.forEach(take);def.footprint?.shapes?.forEach(take);}
    if(!counts.size)return;
    const own=names?.[HIGH]||{};
    notes.push("Objects on Altium mechanical layers above 16 keep their source layer name: "+[...counts].sort((a,b)=>a[0].localeCompare(b[0],"en",{numeric:true}))
      .map(([k,n])=>k+(own[k]?" \""+own[k]+"\"":"")+" ("+n+")").join(", ")+". Waffle's Mechanical 17 to 19 are other formats' adhesive, margin and glue layers.");
  }
  // A footprint takes the layer names of the board it is placed on; those of its library are only reported.
  function libraryLayers(library,parts,settings,notes){
    const items=Array.from(parts.values(),p=>p.item),names=mechanicalNames(settings),used=new Set();
    for(const o of [...library.flatMap(d=>[...d.footprint.pads,...d.footprint.shapes]),...items.flatMap(i=>i.bodies3d||[])])if(o.layer)used.add(o.layer);
    const named=Object.keys(names).filter(k=>used.has(k)).map(k=>k+" \""+names[k]+"\"");
    if(named.length)notes.push("Names of the library's mechanical layers are not kept: "+named.join(", ")+".");
    const kinds=[...mechanicalKinds(settings||{})].filter(([k])=>used.has(mechanicalKey(k)));
    if(kinds.length)notes.push(kindsNote(kinds));
    highMechanical({items},library,names,notes);
  }
  // Names for the layers this board uses. A name shared by two used layers
  // (Altium allows it) gets its layer number so the layer bar stays unambiguous.
  function layerNames(doc,library,names,notes){
    const used=new Set(),take=o=>{if(o?.layer&&Object.hasOwn(names,o.layer))used.add(o.layer);};
    doc.items.forEach(take);for(const def of library){def.footprint?.pads?.forEach(take);def.footprint?.shapes?.forEach(take);}
    const keys=[...used],out={};
    for(const k of keys)out[k]=keys.some(o=>o!==k&&names[o]===names[k])?names[k]+" ("+k+")":names[k];
    if(keys.length)doc.layerNames=out;
    // A layer that only 3D bodies use is not named here (an Altium copy of an earlier import compares
    // doc.layerNames), so its name is reported.
    const bodies=new Set();
    for(const b of [...doc.items.flatMap(i=>i.bodies3d||[]),...(doc.bodies3d||[])])if(Object.hasOwn(names,b.layer)&&!used.has(b.layer))bodies.add(b.layer);
    if(bodies.size&&notes)notes.push("Names of layers that hold only 3D bodies are not kept: "+[...bodies].sort().map(k=>k+" "+names[k]).join(", ")+".");
  }
  // The Board6 record keeps the legacy (V7) layer stack as a linked list from
  // the top layer: LAYER<id>NAME/PREV/NEXT/COPTHICK, with the dielectric below
  // each copper layer in LAYER<id>DIELTYPE/DIELCONST/DIELHEIGHT/DIELMATERIAL.
  // Ids 1 and 32 are the outer layers, 2-31 mid layers, 39-54 internal planes.
  // Waffle keys copper by stack position, so `keys` maps each imported mid
  // layer name to the key of its position when they differ. PLANE<n>PULLBACK
  // is internal plane n's pullback from the board edge (`pullback`, mm).
  function layerStack(p) {
    if(!p || p.LAYER1NAME==null)return null;
    const positive=v=>Number.isFinite(v)&&v>0;
    const number=(v,fallback)=>{const x=Number(v);return Number.isFinite(x)&&x>0?x:fallback;};
    function surface(side){
      const s=side.toUpperCase(),height=p[s+"HEIGHT"]!=null?mm(p[s+"HEIGHT"]):.01016;
      return {type:"Solder Mask",name:side+" Solder",material:p[s+"MATERIAL"]||"Solder Resist",thickness:height>=0&&height<10?height:.01016,dk:number(p[s+"CONST"],3.5)};
    }
    const isOneLayer = detailed && !(Number(p.LAYER1NEXT) || 0) &&
      (p.LAYER32NAME == null || (String(p.LAYER32PREV ?? "").trim() === "1" && !(Number(p.LAYER32NEXT) || 0)));
    if(isOneLayer){
      const cuRaw=p.LAYER1COPTHICK!=null?mm(p.LAYER1COPTHICK):.03556;
      const cuThick=positive(cuRaw)&&cuRaw<10?cuRaw:.03556;
      const topCu={type:"Signal",name:String(p.LAYER1NAME).slice(0,80)||"Top",material:"Copper",thickness:cuThick,key:"Top"};
      const height=p.LAYER1DIELHEIGHT!=null?mm(p.LAYER1DIELHEIGHT):1.524,material=p.LAYER1DIELMATERIAL||"FR-4",type=Number(p.LAYER1DIELTYPE);
      const prepreg=type===2 || type!==1 && /pre-?preg/i.test(material);
      const core={type:"Dielectric",name:"Dielectric 1",material,thickness:positive(height)&&height<10?height:1.524,dielectric:prepreg?"Prepreg":"Core",dk:number(p.LAYER1DIELCONST,4.8)};
      const topOv={type:"Overlay",name:"Top Overlay",material:"",thickness:0},topMask=surface("Top");
      const oneLayers=[topOv,topMask,topCu,core];
      const botName=p.LAYER32NAME!=null?(String(p.LAYER32NAME).slice(0,80)||"Bottom Layer"):"Bottom Layer";
      const masterLayers=[{...topOv},{...topMask},{...topCu},{...core},{type:"Signal",name:botName,material:"Copper",thickness:cuThick,key:"Bottom"},surface("Bottom"),{type:"Overlay",name:"Bottom Overlay",material:"",thickness:0}];
      return {stackup:{version:1,source:"Altium",layers:masterLayers,drillPairs:[],substacks:[{id:"one",name:"1-layer",flex:false,layers:oneLayers}]},
        keys:{},planes:{},pullback:{},ruleLayers:{},mids:[],order:["Top"]};
    }
    const chain=[],seen=new Set();
    for(let id=1;id;id=Number(p["LAYER"+id+"NEXT"])||0){
      if(seen.has(id) || !(id>=1&&id<=32 || id>=39&&id<=54) || p["LAYER"+id+"NAME"]==null)return null;
      seen.add(id);chain.push(id);
      if(id===32)break;
    }
    if(chain.at(-1)!==32 || chain.length<2 || chain.length>32)return null;
    const n=chain.length,layers=[],keys={},planes={},pullback={},ruleLayers={};
    const key=i=>i===0?"Top":i===n-1?"Bottom":"Inner "+i;
    layers.push({type:"Overlay",name:"Top Overlay",material:"",thickness:0},surface("Top"));
    chain.forEach((id,i)=>{
      const f=s=>p["LAYER"+id+s],copper=f("COPTHICK")!=null?mm(f("COPTHICK")):.03556;
      const entry={type:id>=39?"Plane":"Signal",name:String(f("NAME")).slice(0,80)||key(i),material:"Copper",thickness:positive(copper)&&copper<10?copper:.03556,key:key(i)};
      if(id>=39){
        const planeIdx=id-38, name="PLANE"+planeIdx;
        planes[name]=key(i);
        const pbRaw=p[name+"PULLBACK"]??f("PULLBACKDISTANCE")??f("PULLBACK")??p["V9_CACHE_LAYER"+(50+planeIdx)+"_PULLBACKDISTANCE"];
        if(pbRaw!=null&&pbRaw!==""){
          try{const pb=mm(pbRaw);if(Number.isFinite(pb)&&pb>=0&&pb<100){entry.pullback=pb;if(pb<10)pullback[name]=pb;}}catch{/* an unreadable pullback is left out */}
        }
        const pn=String(p["PLANE"+planeIdx+"NETNAME"]||"").trim();
        if(pn && !(detailed?/^\((?:no net|multiple nets)\)$/i:/^\(no net\)$/i).test(pn))entry.planeNet=pn;
      }else if(layer(id)!==key(i))keys[layer(id)]=key(i);
      layers.push(entry);
      if(id>=39||layer(id)!==key(i))ruleLayers[key(i)]=null;
      if(i===n-1)return;
      const height=f("DIELHEIGHT")!=null?mm(f("DIELHEIGHT")):1.524,material=f("DIELMATERIAL")||"FR-4",type=Number(f("DIELTYPE"));
      // Altium's dielectric type: 1 core, 2 prepreg.
      const prepreg=type===2 || type!==1 && /pre-?preg/i.test(material);
      layers.push({type:"Dielectric",name:"Dielectric "+(i+1),material,thickness:positive(height)&&height<10?height:1.524,
        dielectric:prepreg?"Prepreg":"Core",dk:number(f("DIELCONST"),4.8)});
    });
    layers.push(surface("Bottom"),{type:"Overlay",name:"Bottom Overlay",material:"",thickness:0});
    const mapLayer=raw=>{
      if(!raw)return null;
      const up=String(raw).trim().toUpperCase();
      if(Object.hasOwn(planes,up))return planes[up];
      const l=layer(raw);
      return Object.hasOwn(keys,l)?keys[l]:copper(l)?l:null;
    };
    const copperOrder=new Map(layers.filter(l=>l.key).map((l,idx)=>[l.key,idx]));
    const seenPairs=new Set(),rawPairs=[];
    const addPair=(aRaw,bRaw)=>{
      let from=mapLayer(aRaw),to=mapLayer(bRaw);
      if(!from||!to||from===to)return;
      if((copperOrder.get(from)??0)>(copperOrder.get(to)??0))[from,to]=[to,from];
      const pk=from+"\0"+to;
      if(!seenPairs.has(pk)){seenPairs.add(pk);rawPairs.push({from,to});}
    };
    // Real Altium Board/Board6 drill pairs use LAYERPAIR<n>LOW / LAYERPAIR<n>HIGH.
    for(let k=0;k<128;k++){
      const lo=p["LAYERPAIR"+k+"LOW"],hi=p["LAYERPAIR"+k+"HIGH"];
      if(lo==null && hi==null)break;
      addPair(lo,hi);
    }
    const dpCount=Math.min(128,Math.max(0,Number(p.DRILLPAIRCOUNT)||0));
    for(let k=0;k<dpCount;k++)addPair(p["DRILLPAIR"+k+"LOWLAYER"],p["DRILLPAIR"+k+"HIGHLAYER"]);
    // Top-Bottom through pair is Waffle's implicit default (matching altium-stackup.js).
    const inner=rawPairs.filter(pr=>!(pr.from==="Top"&&pr.to==="Bottom")),drillPairs=detailed||!inner.length?inner:rawPairs;
    const bdCount=Math.min(128,Math.max(0,Number(p.BACKDRILLPAIRCOUNT)||0));
    const backdrillPairs=[],seenBdPairs=new Set();
    const size=(raw,fits)=>{
      if(raw==null||raw==="")return {};
      if(!detailed)return {v:mm(raw)};
      try{const v=mm(raw);return fits(v)&&v<100?{v}:{};}catch{/* silent: probe (an invalid backdrill size is left out) */return {};}
    };
    for(let k=0;k<bdCount;k++){
      const toLayer=mapLayer(p["BACKDRILLPAIR"+k+"TOLAYER"]);
      if(!toLayer)continue;
      const side=/^bottom$/i.test(p["BACKDRILLPAIR"+k+"FROM"]||"")?"bottom":"top";
      const bk=side+"\0"+toLayer;
      if(seenBdPairs.has(bk))continue;
      seenBdPairs.add(bk);
      const entry={side,toLayer};
      const {v:stubMax}=size(p["BACKDRILLPAIR"+k+"STUBMAX"],v=>v>=0),{v:diameter}=size(p["BACKDRILLPAIR"+k+"DIAMETER"],v=>v>0);
      if(stubMax!==undefined)entry.stubMax=stubMax;
      if(diameter!==undefined)entry.diameter=diameter;
      backdrillPairs.push(entry);
    }
    if(detailed && !backdrillPairs.length && globalThis.WaffleAltiumStackup?.backdrillPairsFromBoard){
      for(const bp of globalThis.WaffleAltiumStackup.backdrillPairsFromBoard(p)){
        if(!copperOrder.has(bp.toLayer))continue;
        const bk=bp.side+"\0"+bp.toLayer;
        if(seenBdPairs.has(bk))continue;
        seenBdPairs.add(bk);
        backdrillPairs.push(bp);
      }
    }
    // A source mid-layer number can now identify a different physical layer or an internal plane.
    Object.assign(ruleLayers,keys);
    return {stackup:{version:1,source:"Altium",layers,drillPairs,...(backdrillPairs.length?{backdrillPairs}:{})},keys,planes,pullback,ruleLayers,mids:chain.filter(id=>id>1&&id<32).map(id=>id-1),
      order:chain.map(id=>layer(id))};
  }
  function renumber(doc,library,keys,negative){
    if(!Object.keys(keys).length)return;
    const remapBd=bd=>{if(bd&&typeof bd==="object"&&Object.hasOwn(keys,bd.toLayer??""))bd.toLayer=keys[bd.toLayer];};
    const fix=o=>{
      // A track drawn on a negative plane is already a finished void aperture.
      if(negative.has(o?.layer)&&!o?.dimension&&["track","graphic","path","circle"].includes(o.kind)){
        o.planeVoid=true;o.keepout=true;if(o.kind==="track")o.kind="graphic";
      }
      for(const f of ["layer","fromLayer","toLayer"])if(o&&Object.hasOwn(keys,o[f]??""))o[f]=keys[o[f]];
      if(o?.backdrill&&typeof o.backdrill==="object"){
        if(Array.isArray(o.backdrill))o.backdrill.forEach(remapBd);
        else{remapBd(o.backdrill);remapBd(o.backdrill.top);remapBd(o.backdrill.bottom);}
      }
      if(o?.stackMode==="full" && o.padStack && typeof o.padStack==="object"){
        const next={};
        for(const [k,v] of Object.entries(o.padStack))if(!Object.hasOwn(keys,k))next[k]=v;
        for(const [k,v] of Object.entries(o.padStack))if(Object.hasOwn(keys,k))next[keys[k]]=v;
        o.padStack=next;
      }
    };
    doc.items.forEach(i=>{if(!i.powerPlane)fix(i);});
    for(const def of library){def.footprint?.pads?.forEach(fix);def.footprint?.shapes?.forEach(fix);}
    doc.pcbDrawing?.pours?.forEach(fix);
  }
  const path=(points,layer,width,extra={})=>({kind:copper(layer)?"track":"graphic",points,layer,width,...extra});
  // Keep-out primitives (binary flags2 == 2, ASCII KEEPOUT=TRUE) are rule areas, not copper: on the
  // Keep-Out layer they apply to every layer, on a single layer they are that layer's keep-out.
  function keepoutObject(o,mask){
    if(!o||(o.kind!=="track"&&o.kind!=="graphic"))return o;
    return {...o,kind:"graphic",...(o.layer!=="Keepout"&&{keepout:true}),
      ...(knownKeepoutMask(mask)&&{keepoutRestrictions:mask})};
  }
  // The extended Arcs6, Tracks6 and Fills6 payloads place the object restriction
  // mask immediately after the optional four-byte V7 layer ID. See the public
  // binary layout at https://github.com/embedded-society/altium-designer-mcp/blob/main/docs/PCBLIB_FORMAT.md
  const keepoutMaskOffset={1:56,4:45,6:46};
  function binaryKeepoutMask(geom,type,layer,report){
    if(layer!=="Keepout"&&(!copper(layer)||layer==="Multi"))return undefined;
    const mask=geom[keepoutMaskOffset[type]];
    if(mask===undefined)return undefined;
    if(!knownKeepoutMask(mask)){
      report("Unrecognised binary keepout restrictions kept as all-object keepouts");
      return undefined;
    }
    // A zero byte on the dedicated Keep-Out layer uses its all-object default.
    return mask===0&&layer==="Keepout"?undefined:mask;
  }
  function rectPoints(x1,y1,x2,y2,angle=0) {
    const mid=[(x1+x2)/2,(y1+y2)/2];
    return [[x1,y1],[x2,y1],[x2,y2],[x1,y2],[x1,y1]].map(p=>A.world([p[0]-mid[0],p[1]-mid[1]],{x:mid[0],y:mid[1],angle}));
  }
  const padShape = v=>{const shape=R.padShapeFromAltium(v);return shape==="octagon"&&!detailed?"rect":shape;};
  // Pads6 and Vias6 record the final mask state on each outside face. Their
  // settings distinguish a manual expansion (2) from a value cached from a rule (1).
  // Altium 20+ pads (length >= 125) store independent bottom solder mask expansion
  // when geom[120] === 1 (top at int32@90, bottom at int32@121).
  function binaryMask(geom,type,L,layerName,report) {
    const top=!!(geom[1]&32),bottom=!!(geom[1]&64),fields={};
    fields.tent={top,bottom};
    if(type===2 && geom.length>=103){
      if(geom[102]===2){
        const unlinked=detailed && geom.length>=125 && geom[120]===1;
        if(unlinked && (layerName==="Bottom" || geom[0]===32)){
          fields.maskExpansion=L(121);
        }else{
          fields.maskExpansion=L(90);
          if(unlinked && (layerName==="Multi" || geom[0]===74) && Math.abs(L(121)-L(90))>1e-6){
            report?.("Multi-layer pads with separate top and bottom solder mask expansions use the top expansion");
          }
        }
      }
      if(geom[101]===2 && !L(45))fields.pasteExpansion=L(86);
    }else if(type===3 && geom.length>=67 && geom[66]===2)fields.maskExpansion=L(54);
    return fields;
  }
  function padHole(size,length,rotation,type,report) {
    if(!(size>0) || type==="round")return {drill:size};
    const hasLength=Number.isFinite(length)&&length>0&&length<1e5;
    const drill=hasLength?Math.min(size,length):size;
    if(type==="slot" && hasLength && size===length)return {drill};
    if(type==="slot" && hasLength && Number.isFinite(rotation)){
      // At zero hole rotation, the extended dimension is local X and the base
      // dimension is local Y. Waffle stores the major axis, independent of pad rotation.
      const slotAngle=(-rotation%360+(size>length?90:0))%360;
      return {drill,slotLength:Math.max(size,length),...(slotAngle?{slotAngle}:{})};
    }
    report(type==="slot"?"Incomplete slotted pad holes approximated by round drills":
      type==="rectangular"?"Rectangular pad holes approximated by round drills":"Unknown pad hole shapes approximated by round drills");
    return {drill};
  }
  // A MultiLayer pad can be a drill and solder opening with zero copper on
  // every layer. The hole supplies its selectable footprint in the editor.
  function padLand(w,h,drill){
    if(w>0 && h>0)return {w,h,...(drill>0 && drill>=Math.min(w,h)-1e-6?{plotLand:true}:{})};
    return w===0 && h===0 && drill>0?{w:drill,h:drill,holeOnly:true}:null;
  }
  function stackPad(stack,drill,stackMode="tmb"){
    // The outer size in the editor is selectable even if this face has no land.
    const rows=Object.values(stack);
    if(rows.some(r=>r.w<0 || r.h<0 || Boolean(r.w)!==Boolean(r.h)))return null;
    const nominal=rows.find(r=>r.w>0)||stack.Top,land=padLand(nominal.w,nominal.h,drill);
    return land && {...land,shape:nominal.shape,stackMode,padStack:stack,
      ...(rows.some(r=>r.w>0 && drill>0 && drill>=Math.min(r.w,r.h)-1e-6)?{plotLand:true}:{})};
  }
  // A pad's or via's lands by layer, from a row for each of Altium's 32 signal layers (0 top, 1 to 30 mid, 31 bottom).
  // mids: the mid layers the board has. Layers that are alike (alikeAt: what is compared) need no row of their own.
  const allMids=Array.from({length:30},(_,i)=>i+1);
  const stackKey=k=>k===0?"Top":k===31?"Bottom":"Inner "+k;
  function stackRows(rowAt,mids,alikeAt=rowAt){
    const inner=mids.map(rowAt),alike=mids.map(k=>JSON.stringify(alikeAt(k)));
    if(alike.every(r=>r===alike[0]))return {stackMode:"tmb",padStack:{Top:rowAt(0),Mid:inner[0]||rowAt(1),Bottom:rowAt(31)}};
    return {stackMode:"full",padStack:Object.fromEntries([0,...mids,31].map(k=>[stackKey(k),rowAt(k)]))};
  }
  // The reading of a board's pads and vias that a new import makes and is stamped with (sourceRecordVersion). 0: as before
  // the stamp. 1: each layer's own lands, but a layer where the hole is not inside its land keeps the pad's or via's normal
  // land, on the hole. 2: no land there, or one smaller than the hole, as the file states it: the wall of a plated hole is
  // copper of its net (WaffleResolvedLand.bare). A land that is wide enough but leaves part of its hole out is put on the
  // hole in every reading: pours, checks and connectivity do not know the rest of that wall as copper.
  // Do not take an earlier reading away, and do not change one without a new number: a project compares its Altium copy
  // with the reading of its stamp, and without it every copy of the project would be refused.
  const recordVersion=2;
  const offHoleNote="Drilled pads with a hole that is not inside their land on some layers got that land on the hole";
  // Whether a land holds the whole hole. off: the land's middle from the hole, in the pad's own axes.
  function holdsHole(land,hole,off=[0,0]){
    const r=hole.drill/2,least=Math.min(land.w,land.h),corner=land.shape==="rect"?0:land.shape==="roundrect"?land.roundrectRadiusRatio??.25:.5;
    const round=Math.max(least*corner-r,0),past=(at,size)=>Math.max(Math.abs(at)-(size/2-r-round),0);
    return least/2>=r-1e-6&&A.drillCore(hole,[-off[0],-off[1]],0).every(([x,y])=>Math.hypot(past(x,land.w),past(y,land.h))<=round+1e-6);
  }
  // A via's diameters by layer (0: no land there), within its span. diameter is the largest of them, as the readers that
  // know one diameter expect, or the via's own where no layer has a land. stack: the board's, whose order also has the
  // internal planes: a via can end on one, and Altium gives no diameter for it.
  function viaLands({diameter,drill,fromLayer,toLayer},stated,stack,version){
    const mids=stack?.mids||allMids,order=stack?.order||[0,...allMids,31].map(stackKey),signal=[0,...mids,31];
    const place=name=>order.indexOf(String(name).replace(/^plane(\d+)$/i,(_,n)=>layer(38+Number(n))));
    const ends=[place(fromLayer),place(toLayer)].sort((a,b)=>a-b),through=ends[0]===0&&ends[1]===order.length-1;
    const inside=ends[0]<0?order:order.slice(ends[0],ends[1]+1),span=signal.filter(k=>inside.includes(stackKey(k)));
    const normal=diameter>0?diameter:Math.max(...span.map(stated)),open=k=>version<2&&!(stated(k)>=drill-1e-6&&stated(k)>0);
    const diameterAt=k=>open(k)?normal:stated(k);
    const sizes=span.map(diameterAt),largest=Math.max(...sizes);
    if(largest>0&&sizes.every(d=>d===largest))return {diameter:largest};
    const row=k=>({diameter:diameterAt(k)});
    return {diameter:largest>0?largest:diameter,...(through?stackRows(row,mids):
      {stackMode:"full",padStack:Object.fromEntries(span.map(k=>[stackKey(k),row(k)]))})};
  }
  // Copper off the hole: offsetAt gives a layer's offset in the pad's own turned axes. A surface pad is where its land is.
  // A drilled pad stays on its hole and each land has its place in the pad stack, which only a footprint's pads move with.
  function offsetLands(obj,offsetAt,owned,report){
    const drilled=obj.drill>0,at=key=>key==="Top"?0:key==="Bottom"?31:key==="Mid"?1:Number(key.slice(6));
    const rows=drilled&&obj.padStack||{Top:{},Mid:{},Bottom:{}},keys=drilled?Object.keys(rows):["Top"];
    if(obj.kind!=="pad"||obj.holeOnly||!keys.some(k=>offsetAt(at(k)).some(Boolean)))return false;
    if(!drilled){[obj.x,obj.y]=A.world(offsetAt(0),obj);return true;}
    if(!owned){report("Copper off its hole placed on the hole, in pads outside a component");return false;}
    const landAt=k=>obj.padStack?.[k]||obj,offs=new Map(keys.map(k=>[k,offsetAt(at(k))]));
    // Where there is no land, the hole stands for it.
    for(const k of keys)if(!(landAt(k).w>0))offs.set(k,[0,0]);
    const open=keys.filter(k=>offs.get(k).some(Boolean)&&!holdsHole(landAt(k),obj,offs.get(k)));
    if(open.length)report(offHoleNote);
    for(const k of open)offs.set(k,[0,0]);
    if(![...offs.values()].some(o=>o.some(Boolean)))return false;
    if(!obj.padStack){
      const land={w:obj.w,h:obj.h,shape:obj.shape,...(obj.roundrectRadiusRatio!=null?{roundrectRadiusRatio:obj.roundrectRadiusRatio}:{})};
      for(const k of keys)rows[k]={...land};
      obj.stackMode="tmb";obj.padStack=rows;
    }
    for(const k of keys)[rows[k].x,rows[k].y]=A.world(offs.get(k),obj);
    return true;
  }
  const textJustifications=["top-left","middle-left","bottom-left","top-center","center","bottom-center","top-right","middle-right","bottom-right"];
  function setWritingOrigin(box, obj, baseline, mirrored) {
    // Store the native pen position relative to the editable text anchor, before rotation and reflection.
    const q=A.rotate([baseline[0]-obj.x,baseline[1]-obj.y],-obj.angle);
    box.writingOffset=[mirrored?-q[0]:q[0],q[1]].map(v=>Number(v.toFixed(9)));
    box.sourceJustify=obj.justify;
  }
  // The layer byte ends at Mechanical 16. An object on a mechanical layer above it has 72 there and its own layer in its V7 layer ID.
  const v7LayerOffset={1:52,2:114,4:41,5:226,6:42};
  function binaryLayer(geom,type){
    const at=v7LayerOffset[type],number=at&&geom.length>=at+4?view(geom).getUint32(at,true)-0x01020000:0;
    if(number>16){const own="MECHANICAL"+number;if(WaffleAltiumRecords.highMechanical(own))return own;}
    return layer(geom[0]);
  }
  function binaryObject(bytes,c,report,textPlacement,legacyArcPaths=false,nativeText=false,keepoutExtension=true,wideStrings=null,{highLayers=true,fullRecords=recordVersion,stack:layers=null,isLib=false}={}) {
    const type=bytes[c.i++], b=block(bytes,c);
    let geom=b,number="",padDetails;
    if(type===2){
      number=shortString(b);for(let j=0;j<3;j++)block(bytes,c);
      geom=block(bytes,c);padDetails=block(bytes,c);
    }
    if(type===11){
      // Footprint libraries interleave regions and pads in a single framed Data stream.
      // Some libraries keep only the tessellation even for ISSHAPEBASED primitives.
      try{
        const r=regionHeader(b,0,b.length),kind=regionKind(r.p,r.layer,r.keep);
        if(r.poly!==noOwner){report("Omitted polygon-owned footprint region");return null;}
        if(kind==="region"&&(r.layer==="Multi"||/^Layer \d+$/.test(r.layer))){report("Omitted footprint region on "+r.layer);return null;}
        if(!["region","polygon cutout","keepout"].includes(kind)){report("Omitted footprint region ("+kind+")");return null;}
        let g;
        try{g=regionGeometry(b,r.start,b.length,r.holes,false);}
        catch{g=regionGeometry(b,r.start,b.length,r.holes,true);}
        if(truth(r.p.ISSHAPEBASED)&&!g.contour)authoredContour(r.p,g);
        if(truth(r.p.ISSHAPEBASED)&&!g.contour)report("Shape-based footprint regions retained as stored outlines");
        const out={obj:regionItem(kind,r.layer,g,r.p,report),owner:r.owner,net:r.net,locked:r.locked};
        if(r.p["WAFFLE.CUSTOMPAD"] && r.p["WAFFLE.CUSTOMPADINDEX"]!=null){
          out.customPad={index:Number(r.p["WAFFLE.CUSTOMPADINDEX"]),
            w:r.p["WAFFLE.CUSTOMPADW"]!=null?mm(r.p["WAFFLE.CUSTOMPADW"]):null,
            h:r.p["WAFFLE.CUSTOMPADH"]!=null?mm(r.p["WAFFLE.CUSTOMPADH"]):null,ring:g.rings[0]};
        }
        return out;
      }catch(error){report("Unreadable footprint region: "+error.message);return null;}
    }
    if(![1,2,3,4,5,6].includes(type)){
      // Component bodies have one length-prefixed block. Other records have
      // no known framing, so continuing could misidentify data.
      if(type!==12)throw Error("Unsupported binary primitive "+type);
      report("3D bodies");return null;
    }
    // The frame is intact, so a payload too short for its kind's fixed fields drops only this record.
    if(geom.length<{1:45,2:60,3:31,4:33,5:21,6:37}[type]){report("Truncated binary "+["","arc","pad","via","track","text","fill"][type]+" records");return null;}
    const v=view(geom),U=i=>v.getUint16(i,true),L=i=>tickMM(v.getInt32(i,true)),D=i=>v.getFloat64(i,true);
    const position=i=>[L(i),-L(i+4)];
    const l=highLayers?binaryLayer(geom,type):layer(geom[0]),owner=U(7),net=U(3),polygon=U(5);
    const [x,y]=position(13);
    // recovered: an import from before fullRecords reads this object otherwise.
    let obj,offsetAt,recovered=false;
    if(type===1){
      obj=arcPath([x,y],L(21),D(25),D(33),l,L(41),false,legacyArcPaths);
    } else if(type===2){
      const w=L(21),h=L(25),size=L(45);
      // The extension stores the hole shape, second dimension and pad-relative rotation.
      const holeType=padDetails?.[262],detail=padDetails?.length>=275?view(padDetails):null;
      const hole=padHole(size,detail?tickMM(detail.getInt32(263,true)):0,detail?.getFloat64(267,true),
        holeType==null||holeType===0?"round":holeType===2?"slot":holeType===1?"rectangular":"unknown",report);
      const {drill}=hole;
      // Rounded rectangles: a compatibility shape here; per layer (0 top, 1-30 mid, 31 bottom) the extended
      // block has alternate shape 9 and the corner in % of half the shorter side.
      const alt=padDetails?.length>=596?k=>padDetails[532+k]===9&&padDetails[564+k]<=100?padDetails[564+k]/200:null:()=>null;
      const shaped=(row,base,k)=>{const r=[1,2,9].includes(base)?alt(k):null;return r==null?row:{...row,shape:"roundrect",roundrectRadiusRatio:r};};
      const stackRow=(offset,shape,k)=>shaped({w:L(offset),h:L(offset+4),shape:padShape(geom[shape])},geom[shape],k);
      // A full stack has mid layer 1 where the other modes have every mid layer, and the 29 below it in the extended block.
      // (One without a top land is read as a hole alone, as it always was.)
      const full=fullRecords&&geom[62]===2&&drill>0&&!!detail&&w>0&&h>0;
      const midRow=k=>shaped({w:tickMM(detail.getInt32(4*(k-2),true)),h:tickMM(detail.getInt32(116+4*(k-2),true)),shape:padShape(padDetails[230+k])},padDetails[230+k],k);
      const rowAt=k=>k===0?stackRow(21,49,0):k===31?stackRow(37,51,31):full&&k>1?midRow(k):stackRow(29,50,k);
      // A size that is not above 0 is no land.
      const statedRow=k=>{const r=rowAt(k);return r.w>0&&r.h>0?r:{...r,w:0,h:0};};
      const replaced=k=>{const r=statedRow(k);return fullRecords<2&&!(r.w>0&&holdsHole(r,hole));},fullRow=k=>replaced(k)?rowAt(0):statedRow(k);
      // Its offset is that of the land the file states, not of the normal one in its place.
      if(fullRecords&&padDetails?.length>=531)offsetAt=k=>full&&replaced(k)?[0,0]:[tickMM(detail.getInt32(275+4*k,true)),-tickMM(detail.getInt32(403+4*k,true))];
      const stack=full?stackRows(fullRow,layers?.mids||allMids,k=>[fullRow(k),offsetAt?.(k)]):geom[62]===1?{stackMode:"tmb",padStack:{Top:rowAt(0),Mid:rowAt(1),Bottom:rowAt(31)}}:null,rows=stack?.padStack;
      let land=stack?stackPad(rows,drill,stack.stackMode):padLand(w,h,drill);
      if(detailed && !land && w===0 && h===0 && drill===0 && !stack && copper(l) && l!=="Multi" && (owner!==noOwner || number || net!==noOwner || isLib))land={w:0,h:0};
      if(!land){report("Pads without top geometry");return null;}
      obj={kind:"pad",number,x,y,shape:padShape(geom[49]),...land,...hole,angle:-D(52),layer:l,...binaryMask(geom,type,L,l,report)};
      if(rows){
        const nominal=Object.values(rows).find(r=>r.w>0)||rows.Top;
        if(nominal.shape==="roundrect")obj.roundrectRadiusRatio=nominal.roundrectRadiusRatio;
      }else{
        const top=shaped({shape:obj.shape},geom[49],0);
        if(top.shape==="roundrect"){obj.shape="roundrect";if(top.roundrectRadiusRatio!=null)obj.roundrectRadiusRatio=top.roundrectRadiusRatio;}
      }
      if(land.holeOnly)obj.plated=!!geom[60];
      if(full)recovered=true;
      else if(geom[62]>1)report("Full pad stacks simplified");
    } else if(type===3){
      obj={kind:"via",x,y,diameter:L(21),drill:L(25),layer:"Multi",fromLayer:layer(geom[29]),toLayer:layer(geom[30]),...binaryMask(geom,type,L)};
      // The stack mode, and a diameter for each signal layer.
      if(fullRecords&&geom.length>=203&&(geom[74]===1||geom[74]===2)){
        const lands=viaLands(obj,k=>Math.max(0,L(75+4*k)),layers,fullRecords);
        if("padStack" in lands||lands.diameter!==obj.diameter){Object.assign(obj,lands);recovered=true;}
      }
    } else if(type===4){
      obj=path([[x,y],position(21)],l,L(29));
    } else if(type===5){
      if(geom.length<123){report("Legacy text records");return null;}
      const rawText=shortString(block(bytes,c));
      const wideIdx=geom.length>=119?v.getUint32(115,true):null;
      const text=wideStrings && wideIdx!=null && wideStrings.get(wideIdx) || rawText;
      if(text!==rawText)recovered=true;
      obj={kind:"label",x,y,text,angle:-D(27),size:L(21),layer:l,...textStyle(geom,L,U,report)};
      // Texts6 stores the unrotated ink dimensions, or the layout rectangle for a text frame.
      // Older records only carry the lower-left writing origin; newer ones also save justification.
      const justify=geom.length>=252 && geom[240] && textJustifications[geom[132]-1];
      if(textPlacement && geom.length>=133 && obj.size>0 && L(124)>0 && L(128)>0 &&
          (textPlacement===1 ? justify && obj.font==="truetype" : geom[43]<2 && (!geom[110] || obj.font==="truetype"))){
        if(justify){[obj.x,obj.y]=position(244);obj.justify=justify;}
        const box={text,width:L(124),height:L(128),size:obj.size};
        if(obj.font==="truetype")Object.assign(box,{family:obj.family||"Arial",bold:!!obj.bold,italic:!!obj.italic});
        else Object.assign(box,{font:"stroke",strokeFont:obj.strokeFont||"default",strokeWidth:obj.width||0});
        if(textPlacement!==1){
          box.mode=geom[230]?"frame":justify?"ink":"baseline";
          // Altium's stroke layout rectangle allows a full pen width on each edge;
          // on the plotted board only half of that pen extends past the centreline.
          if(box.font==="stroke" && box.strokeWidth>0 && box.width>box.strokeWidth && box.height>box.strokeWidth){
            box.width-=box.strokeWidth;box.height-=box.strokeWidth;
          }
          if(geom[230] && geom[231] && L(133)>0)box.margin=L(133);
        }
        if(nativeText && justify)setWritingOrigin(box,obj,[x,y],!!geom[35]);
        obj.sourceTextBox=box;
      }
      if(textPlacement===2 && geom[110] && obj.font==="truetype"){
        obj.inverted=true;
        if(geom.length>=115 && L(111)>=0)obj.margin=L(111);
      }
      if(geom[35])obj.mirrored=true;
      else if(textPlacement===2 && /^Bottom/.test(l))obj.mirrored=false;
      if(geom[40])obj.role="comment";
      if(geom[41])obj.role="designator";

    } else {
      const [x2,y2]=position(21);
      obj={kind:"graphic",points:rectPoints(x,y,x2,y2,-D(29)),layer:l,closed:true,fill:true,width:.05};
    }
    if(type===2||type===3){
      const top=!!(geom[1]&0x80),bottom=!!(geom[2]&1);
      if(top||bottom)obj.fabTestpoint=top&&bottom?"Both":top?"Top":"Bottom";
      if(type===2&&geom[60]===0)obj.plated=false;
    }
    if(geom[2]===2&&Object.hasOwn(keepoutMaskOffset,type))
      obj=keepoutObject(obj,keepoutExtension?binaryKeepoutMask(geom,type,l,report):undefined);
    // Union index (u32) three bytes after the width: at 36 of a track, at 48 of an arc. (At 45 an arc of a
    // polygon outline keeps its sub-polygon index, u16; a track keeps it at 33.)
    const union=type===4&&geom.length>=40?v.getUint32(36,true):type===1&&geom.length>=52?v.getUint32(48,true):0;
    return {owner,net,obj,offsetAt,recovered,locked:primitiveLocked(geom),mirrored:type===5&&!!geom[35],polygon:type===1||type===4?polygon:noOwner,union};
  }
  // LettersGeometry is the board's saved tessellation of the characters actually
  // used. A set ends with its Texts6 record indices. Its contours are already
  // at the recorded text size. Keep one copy per board and decode on first use.
  function encodedLetters(data){
    if(typeof data.toBase64==="function")return data.toBase64();
    let raw="";
    for(let k=0;k<data.length;k+=8192)raw+=String.fromCharCode(...data.subarray(k,k+8192));
    return btoa(raw);
  }
  function lettering(bytes){
    const v=view(bytes),sets=[],owners=new Map();
    let pos=0;
    function u32(){
      if(pos+4>bytes.length)throw Error("Truncated lettering table.");
      const value=v.getUint32(pos,true);pos+=4;return value;
    }
    while(pos<bytes.length){
      const count=u32(),glyphs={};
      if(count>65536 || sets.length>=65536)throw Error("Invalid lettering table size.");
      for(let j=0;j<count;j++){
        if(pos+30>bytes.length)throw Error("Truncated lettering record.");
        const ch=v.getUint16(pos,true),advance=v.getInt32(pos+10,true),length=v.getUint32(pos+14,true);
        const end=pos+22+length;
        if(length<8 || end>bytes.length || v.getUint32(pos+22,true)!==length-4)throw Error("Invalid lettering record length.");
        const data=bytes.subarray(pos+26,end);
        glyphs[ch]=[advance,encodedLetters(data)];pos=end;
      }
      const n=u32();
      if(n>(bytes.length-pos)/4)throw Error("Truncated lettering owners.");
      for(let i=0;i<n;i++)owners.set(u32(),sets.length);
      sets.push(glyphs);
    }
    return {sets,owners};
  }
  // Texts6 string style: stroke width (36), stroke font (25: 1 Default, 2 Sans
  // Serif, 3 Serif), font type (43: 0 stroke, 1 TrueType, 2 barcode), bold (44),
  // italic (45), TrueType family (46, UTF-16, 32 characters), inverted (110).
  // Only fields that differ from WafflePCBText's defaults are set.
  function textStyle(geom,L,U,report){
    const st={},w=L(36);if(w>0&&w<10)st.width=w;
    if(geom[43]===1){
      st.font="truetype";let family="";
      for(let k=46;k<110;k+=2){const ch=U(k);if(!ch)break;family+=String.fromCharCode(ch);}
      family=family.replace(/[\x00-\x1f\x7f]/g,"").trim();
      if(family)st.family=family.slice(0,64);
      if(geom[44])st.bold=true;if(geom[45])st.italic=true;
    }else{
      const f=U(25);if(f===2)st.strokeFont="sans";else if(f===3)st.strokeFont="serif";
      if(geom[43]===2)report("Barcode strings plotted as stroke text");
    }
    if(geom[110] && geom[43]!==1)report("Inverted stroke strings plotted without their knockout");
    return st;
  }
  const TEXT_STYLE=["width","font","family","bold","italic","strokeFont","mirrored","justify","sourceTextBox","inverted","margin"];
  const styleOf=obj=>{const o={};for(const k of TEXT_STYLE)if(obj[k]!==undefined)o[k]=obj[k];return o;};
  // Altium pours keep the Board Outline Clearance rule's gap from the board
  // edge; Waffle's pour reads it from the polygon (boardClearance). The
  // enabled rule of highest priority whose scopes are All sets it on each
  // imported pour that has none.
  function edgeClearance(doc,lines){
    let best=null;
    for(const line of lines||[]){
      const p=props(String(line));
      if(String(p.RULEKIND||"").toLowerCase()!=="boardoutlineclearance"||/^(false|0)$/i.test(p.ENABLED||"")||!/^all$/i.test(p.SCOPE1EXPRESSION||"All")||!/^all$/i.test(p.SCOPE2EXPRESSION||"All"))continue;
      let gap;try{gap=mm(p.GAP);}catch{continue;}
      const priority=Number(p.PRIORITY)||1;
      if(gap>0&&gap<10&&(!best||priority<best.priority))best={gap,priority};
    }
    if(best)for(const i of doc.items)if(i.kind==="polygon"&&!(i.boardClearance>0))i.boardClearance=best.gap;
  }
  // Internal plane antipads and thermal reliefs start at the drilled barrel. Preserve
  // the global source plane settings independently of positive-polygon design rules.
  // A layer's pullback becomes its planes' edge clearance (boardClearance) in place of the
  // Board Outline Clearance rule. The source outline already stands that far inside the
  // board edge, so the clearance cuts nothing more there; it keeps the value for export.
  function planeSettings(doc,notes,pullback){
    const planes=doc.items.filter(i=>i.powerPlane);if(!planes.length)return;
    const rules=(doc.sourceRules||[]).map(props).filter(r=>!/^(false|f|0)$/i.test(r.ENABLED||""));
    const global=r=>r&&[r.SCOPE1EXPRESSION,r.SCOPE2EXPRESSION].every(s=>/^all$/i.test((s||"All").trim()));
    let partial=false;
    function firstGlobal(kind){
      const ordered=rules.filter(r=>r.RULEKIND?.toLowerCase()===kind).sort((a,b)=>(+a.PRIORITY||1)-(+b.PRIORITY||1));
      const first=ordered.find(global);
      if(!first||ordered[0]!==first)partial=true;
      return first;
    }
    const clear=firstGlobal("planeclearance"),connect=firstGlobal("planeconnect");
    function dimension(source,fallback){
      if(source!=null&&source!==""){try{const v=mm(source);if(Number.isFinite(v)&&v>=0)return v;}catch{/* retain the raw rule for review */}}
      partial=true;return fallback;
    }
    const style=s=>({direct:"direct",relief:"relief",noconnect:"none","no connect":"none",none:"none"})[String(s||"").toLowerCase()];
    for(const p of planes){
      const g=p.powerPlane;
      if(pullback&&Object.hasOwn(pullback,g.sourceLayer))p.boardClearance=pullback[g.sourceLayer];
      if(clear)p.clearance=dimension(clear.CLEARANCE,p.clearance);
      if(connect)for(const name of ["pad","via"]){
        const field=k=>connect[name.toUpperCase()+"."+k]??connect[k];
        const mode=style(field("PLANECONNECTSTYLE"));if(!mode){partial=true;continue;}
        p[name==="pad"?"connectStyle":"viaConnectStyle"]=mode;
        if(mode==="relief"||field("RELIEFEXPANSION")!=null){
          const entries=+field("RELIEFENTRIES");if(entries!==2&&entries!==4)partial=true;
          g[name]={expansion:dimension(field("RELIEFEXPANSION"),0),airGap:dimension(field("RELIEFAIRGAP"),.254),
            width:dimension(field("RELIEFCONDUCTORWIDTH"),.254),entries:entries===2?2:4};
        }
      }
    }
    notes.push(planes.length+(planes.length===1?" split plane":" split planes")+" imported as editable internal copper. The source outlines include their edge pullback.");
    if(partial)notes.push("Only the supported global internal plane settings were applied. Review the original “Plane Clearance” and “Plane Connect Style” rules for scoped overrides or missing values.");
  }
  function unitPoint(p,x="X",y="Y"){return [mm(p[x]),-mm(p[y])];}
  // A length a board can hold (mm), or null and a note: Altium's boards are at most 2540 mm wide.
  function boardLength(text,report){
    const v=mm(text);
    if(Math.abs(v)<=2540)return v;
    report("Lengths no board can hold left out");return null;
  }
  const ruleMaskPending=new WeakMap();
  // Resolve global SolderMask / PasteMask rule expansions for Rule-mode copper fills, regions, tracks and arcs.
  function applyRuleMasks(queue,lines){
    if(!queue.length)return;
    const defaults={maskExpansion:.1016,pasteExpansion:0};
    const best={maskExpansion:null,pasteExpansion:null};
    for(const line of lines||[]){
      const raw=String(line),p=props(raw),kind=String(p.RULEKIND||"").toLowerCase();
      const field=/^soldermask(?:expansion)?$/.test(kind)?"maskExpansion":/^pastemask(?:expansion)?$/.test(kind)?"pasteExpansion":null;
      if(!field||/^(false|f|0)$/i.test(p.ENABLED||""))continue;
      const isGlobal=(expr,side)=>{
        if(expr!=null)return /^all$/i.test(expr.trim());
        if(p["SCOPE"+side+"COUNT"]!==undefined||Object.keys(p).some(k=>k.startsWith("SCOPE"+side+"_"))){
          if(globalThis.WaffleAltiumRules?.describe){
            const row=WaffleAltiumRules.describe(raw);
            return /^all$/i.test((side===1?row.first:row.second)||"");
          }
          return p["SCOPE"+side+"COUNT"]==="1"&&/^board$/i.test(p["SCOPE"+side+"_0_KIND"]||"")&&(!p["SCOPE"+side+"_0_VALUE"]||/^board$/i.test(p["SCOPE"+side+"_0_VALUE"]));
        }
        return true;
      };
      if(!isGlobal(p.SCOPE1EXPRESSION,1)||!isGlobal(p.SCOPE2EXPRESSION,2))continue;
      let val;try{val=mm(p.EXPANSION);}catch{/* silent: probe (unreadable rule expansion) */continue;}
      const prio=Number(p.PRIORITY)||1;
      if(Number.isFinite(val)&&Math.abs(val)<=100&&(!best[field]||prio<best[field].prio))best[field]={val,prio};
    }
    for(const {target,maskExpansion,pasteExpansion} of queue){
      if(!copper(target.layer))continue;
      if(maskExpansion&&target.maskExpansion==null)target.maskExpansion=best.maskExpansion?best.maskExpansion.val:defaults.maskExpansion;
      if(pasteExpansion&&target.pasteExpansion==null)target.pasteExpansion=best.pasteExpansion?best.pasteExpansion.val:defaults.pasteExpansion;
    }
  }
  // kind: the object's, where the fields are read for a pad or via. An opening shrunk by a metre is how Altium covers one.
  function manualMaskFields(p,report,kind,ruleMasks){
    const fields={};
    for(const [key,field,cache] of [["SOLDERMASK","maskExpansion","CSE"],["PASTEMASK","pasteExpansion","CPE"]]){
      const mode=p[key+"EXPANSIONMODE"]||p[key+"EXPANSION_MODE"];
      const isRule=detailed&&/^rule$/i.test(mode||"")&&kind!=="pad"&&kind!=="via";
      if(isRule){
        const cached=p[cache+"V"]?.trim()==="1"&&p[cache]?p[cache]:null;
        if(cached!=null){
          const by=mm(cached);
          if(Math.abs(by)<=2540&&by<=100){fields[field]=by;continue;}
        }
        if(ruleMasks)ruleMasks[field]=true;
        continue;
      }
      // An ASCII pad also has the expansion in use, as a binary one has; 2 marks a manual one. Its _MANUAL can be 0 beside it.
      const value=p[cache+"V"]?.trim()==="2"&&p[cache]?p[cache]:p[key+"EXPANSION_MANUAL"];
      if(!/^manual$/i.test(mode||"")||value==null||value==="")continue;
      const by=mm(value);
      if(!(Math.abs(by)<=2540)||by>100)report?.("Unusable manual mask and paste expansions left to the rules");
      else if(field==="maskExpansion"&&by<-900&&(kind==="pad"||kind==="via"))fields.tent={top:true,bottom:true};
      else fields[field]=by;
    }
    return fields;
  }
  function asciiObject(p,report,stack=null,fullRecords=recordVersion) {
    const type=p.RECORD.toLowerCase(),l=layer(p.LAYER),[x,y]=unitPoint(p);
    let obj,offsetAt;
    if(type==="track")obj=path([unitPoint(p,"X1","Y1"),unitPoint(p,"X2","Y2")],l,mm(p.WIDTH));
    else if(type==="arc"){
      const center=[mm(p["LOCATION.X"]??p.LOCATIONX??p.X),-mm(p["LOCATION.Y"]??p.LOCATIONY??p.Y)];
      obj=arcPath(center,mm(p.RADIUS),Number(p.STARTANGLE||0),Number(p.ENDANGLE||0),
        l,mm(p.WIDTH),p.WAFFLECLOCKWISE==="TRUE");
    } else if(type==="pad"){
      const w=mm(p.XSIZE||p.TOPXSIZE),h=mm(p.YSIZE||p.TOPYSIZE);
      const shape=padShape(p.SHAPE||p.TOPSHAPE),size=mm(p.HOLESIZE);
      const typeName=String(p.HOLETYPE||"").trim().toLowerCase().replace(/\s+hole$/,"");
      const holeType=/^(?:|0|round|circular)$/.test(typeName)?"round":/^(?:2|slot|slotted)$/.test(typeName)?"slot":
        /^(?:1|rect|rectangle|rectangular|square)$/.test(typeName)?"rectangular":"unknown";
      let length=0;
      if(size>0 && holeType!=="round"){
        // Altium's key is HOLEWIDTH. Waffle up to 0.8.7 wrote HOLELENGTH.
        try{length=mm(p.HOLEWIDTH||p.HOLELENGTH);}catch{ /* A malformed secondary dimension leaves the nominal drill. */ }
      }
      const hole=padHole(size,length,Number(p.HOLEROTATION||0),holeType,report);
      const {drill}=hole;
      const stackRow=k=>({w:mm(p[k+"XSIZE"]),h:mm(p[k+"YSIZE"]),shape:padShape(p[k+"SHAPE"]||p.SHAPE)});
      let land;
      if(/^(2|full[-_ ]?stack)$/i.test(p.PADMODE||"")){
        const fullStack={};
        for(let idx=0;idx<=31;idx++){
          if(p["XSTACK"+idx]==null||p["YSTACK"+idx]==null)continue;
          const k=idx===0?"Top":idx===31?"Bottom":"Inner "+idx;
          fullStack[k]={w:mm(p["XSTACK"+idx]),h:mm(p["YSTACK"+idx]),shape:padShape(p["SHAPESTACK"+idx]||p.SHAPE)};
        }
        const entries=Object.values(fullStack);
        const nominal=entries.find(r=>r.w>0&&r.h>0);
        if(nominal){
          const base=padLand(nominal.w,nominal.h,drill);
          land=base && {...base,shape:nominal.shape,stackMode:"full",padStack:fullStack};
        }
      }
      if(!land)land=/^(1|top[-_ ]?middle[-_ ]?bottom)$/i.test(p.PADMODE||"") && ["TOP","MID","BOT"].every(k=>p[k+"XSIZE"]!=null && p[k+"YSIZE"]!=null)?
        stackPad({Top:stackRow("TOP"),Mid:stackRow("MID"),Bottom:stackRow("BOT")},drill):padLand(w,h,drill);
      if(!land && w===0 && h===0 && drill===0 && (p["WAFFLE.CUSTOMPAD"] || (copper(l) && l!=="Multi" && (p.COMPONENT!=null || p.NAME || p.DESIGNATOR || p.NET!=null))))land={w:0,h:0};
      if(!land){report("Pads without top geometry");return null;}
      obj={kind:"pad",x,y,shape,...land,...hole,number:p.NAME||p.DESIGNATOR||"",angle:-Number(p.ROTATION||0),layer:l};
      if(obj.shape==="roundrect" && p.CRPERCENTAGE!=null && Number.isFinite(+p.CRPERCENTAGE) && +p.CRPERCENTAGE>=0 && +p.CRPERCENTAGE<=100)
        obj.roundrectRadiusRatio=+p.CRPERCENTAGE/200;
      for(const [k,row] of Object.entries(obj.padStack||{})){
        const percent=p[(k==="Top"?"TOPLAYER":k==="Bottom"?"BOTTOMLAYER":"MIDLAYER"+(k==="Mid"?1:k.slice(6)))+"CRPCT"];
        if(row.shape==="roundrect"&&percent!=null&&+percent>=0&&+percent<=100)row.roundrectRadiusRatio=+percent/200;
      }
      if(land.holeOnly && p.PLATED!=null)obj.plated=yes(p.PLATED);
      offsetAt=k=>[boardLength(p["PADXOFFSET"+k],report)||0,-boardLength(p["PADYOFFSET"+k],report)||0];
    } else if(type==="via"){
      const diameter=mm(p.DIAMETER||p.SIZE);if(diameter<=0){report("Vias without diameter");return null;}
      obj={kind:"via",x,y,diameter,drill:mm(p.HOLESIZE),layer:"Multi",fromLayer:layer(p.STARTLAYER),toLayer:layer(p.ENDLAYER)};
      const viaShape=v=>{const s=String(v||"").toUpperCase();return /^(2|RECT|RECTANGLE|SQUARE)$/.test(s)?"rect":/^(3|OCTAGON|OCTAGONAL)$/.test(s)?"octagon":"round";};
      if(p.SHAPE){const vs=viaShape(p.SHAPE);if(vs!=="round")obj.shape=vs;}
      const modeText=String(p.DIAMETERSTACKMODE||"").trim().toLowerCase();
      if(modeText==="1"||modeText==="topmiddlebottom"){
        const padStack={};
        for(const [k,pre] of [["Top","TOP"],["Mid","MID"],["Bottom","BOT"]]){
          const d=p[pre+"DIA"]!=null?mm(p[pre+"DIA"]):diameter;
          const s=p[pre+"SHAPE"]?viaShape(p[pre+"SHAPE"]):undefined;
          padStack[k]={diameter:d,...(s&&s!=="round"?{shape:s}:{})};
        }
        obj.stackMode="tmb";obj.padStack=padStack;
      }else if(modeText==="2"||modeText==="fullstack"){
        const padStack={};
        for(let idx=0;idx<=31;idx++){
          if(p["DIAMETERSTACK"+idx]==null)continue;
          const k=idx===0?"Top":idx===31?"Bottom":"Inner "+idx;
          const d=mm(p["DIAMETERSTACK"+idx]);
          const s=p["SHAPESTACK"+idx]?viaShape(p["SHAPESTACK"+idx]):undefined;
          padStack[k]={diameter:d,...(s&&s!=="round"?{shape:s}:{})};
        }
        if(Object.keys(padStack).length){obj.stackMode="full";obj.padStack=padStack;}
      }else if(!modeText&&/^[12]$/.test(p.PADMODE?.trim()||"")){
        // Designer's own keys for the same.
        const size=k=>p[k===0?"TOPLAYERSIZE":k===31?"BOTTOMLAYERSIZE":"MIDLAYER"+k+"SIZE"];
        Object.assign(obj,viaLands(obj,k=>Math.max(0,(size(k)!=null?boardLength(size(k),report):null)??diameter),stack,fullRecords));
      }
      if(p.IPC4761 && /^(I|II|III|IV|V|VI|VII)$/.test(p.IPC4761)){
        obj.ipc4761=p.IPC4761;
        if(p.IPCSIDES && /^(top|bottom|both)$/i.test(p.IPCSIDES))obj.ipcSides=p.IPCSIDES.toLowerCase();
      }
      if(yes(p.VIAINPAD))obj.viaInPad=true;
      if(yes(p.MICROVIA))obj.microvia=true;
      if(yes(p.BACKDRILL)){
        const parseBd=(toRaw,stubRaw,diaRaw)=>{
          const toLayer=toRaw?layer(toRaw):null;
          if(!toLayer)return null;
          let stubMax=0,diameter;
          if(stubRaw!=null&&stubRaw!==""){try{const v=mm(stubRaw);if(Number.isFinite(v)&&v>=0&&v<100)stubMax=v;}catch{/* silent: probe (invalid via backdrill stub) */}}
          if(diaRaw!=null&&diaRaw!==""){try{const v=mm(diaRaw);if(Number.isFinite(v)&&v>0&&v<100)diameter=v;}catch{/* silent: probe (invalid via backdrill diameter) */}}
          return {toLayer,stubMax,...(diameter!=null?{diameter}:{})};
        };
        const top=parseBd(p.BACKDRILLTOPTOLAYER,p.BACKDRILLTOPSTUBMAX,p.BACKDRILLTOPDIAMETER);
        const bot=parseBd(p.BACKDRILLBOTTOMTOLAYER,p.BACKDRILLBOTTOMSTUBMAX,p.BACKDRILLBOTTOMDIAMETER);
        if(top&&bot)obj.backdrill={top,bottom:bot};
        else if(top)obj.backdrill={from:"top",...top};
        else if(bot)obj.backdrill={from:"bottom",...bot};
        else{
          const legacy=parseBd(p.BACKDRILLTOLAYER,p.BACKDRILLSTUBMAX,p.BACKDRILLDIAMETER);
          if(legacy)obj.backdrill={from:/^bottom$/i.test(p.BACKDRILLFROM||"")?"bottom":"top",...legacy};
        }
      }
    } else if(type==="dimension"){
      const kind=Number(p.DIMENSIONKIND||1), refCount=Math.min(8,Math.max(0,Number(p.REFERENCES_COUNT)||0));
      const pts=[];
      for(let k=0;k<refCount;k++){
        if(p["REFERENCE"+k+"POINTX"]!=null&&p["REFERENCE"+k+"POINTY"]!=null)pts.push(unitPoint(p,"REFERENCE"+k+"POINTX","REFERENCE"+k+"POINTY"));
      }
      if(!pts.length && p.X1!=null && p.Y1!=null && p.X2!=null && p.Y2!=null)pts.push(unitPoint(p,"X1","Y1"),unitPoint(p,"X2","Y2"));
      const dimType=/^(linear|aligned|radial|angular)$/i.test(p["WAFFLE.DIMTYPE"]||"")?p["WAFFLE.DIMTYPE"].toLowerCase():
        kind===2?"angular":kind===3?"radial":"linear";
      if(pts.length<(dimType==="angular"?3:2)){report("Incomplete dimension records");return null;}
      const units=R.DIM_UNIT_FROM_ALTIUM[String(p.TEXTDIMENSIONUNIT||"").toLowerCase()]||"auto";
      const dim={type:dimType,textHeight:p.TEXTHEIGHT!=null?mm(p.TEXTHEIGHT)||1:1,units,export:!/^(false|f|0)$/i.test(p["WAFFLE.DIMEXPORT"]||"")};
      if(p.TEXTPRECISION!=null && Number.isFinite(+p.TEXTPRECISION))dim.precision=Math.max(0,Math.round(+p.TEXTPRECISION));
      if(dimType==="linear"){
        const ang=((Number(p.ANGLE||0)%360)+360)%360;
        dim.dir=p["WAFFLE.DIMDIR"]==="v"||p["WAFFLE.DIMDIR"]==="h"?p["WAFFLE.DIMDIR"]:(Math.abs((ang%180)-90)<1?"v":"h");
        dim.offset=p["WAFFLE.DIMOFFSET"]!=null?mm(p["WAFFLE.DIMOFFSET"]):(p.HEIGHT!=null?(ang>135&&ang<315?1:-1)*mm(p.HEIGHT):0);
      }else if(dimType==="aligned"){
        dim.offset=p["WAFFLE.DIMOFFSET"]!=null?mm(p["WAFFLE.DIMOFFSET"]):(p.HEIGHT!=null?mm(p.HEIGHT):0);
      }else if(dimType==="angular"){
        dim.radius=p["WAFFLE.DIMRADIUS"]!=null?mm(p["WAFFLE.DIMRADIUS"]):(p.HEIGHT!=null?Math.abs(mm(p.HEIGHT))||5:5);
        if(yes(p["WAFFLE.DIMREFLEX"]))dim.reflex=true;
      }
      if(p["WAFFLE.DIMDIR"]||p["WAFFLE.DIMOFFSET"]!=null)waffleLocalDims.add(dim);
      obj={kind:"graphic",layer:layer(p.DIMENSIONLAYER||p.LAYER)||"Mechanical 2",width:p.LINEWIDTH!=null?mm(p.LINEWIDTH)||.1:.1,points:pts.slice(0,dimType==="angular"?3:2),dimension:dim};
    } else if(type==="text"){
      let text=p.TEXT||"";
      if(p.WIDESTRING){const decoded=R.decodeWideText(p.WIDESTRING);if(decoded!=null)text=decoded;}
      obj={kind:"label",x,y,text,angle:-Number(p.ROTATION||0),size:mm(p.HEIGHT),layer:l};
      if(p.WIDTH!=null)obj.width=mm(p.WIDTH);
      if(p.MIRROR!=null)obj.mirrored=yes(p.MIRROR);
      const ttf=yes(p.USETTFONTS)||p.TEXTKIND==="1", stroke=String(p.FONT||"").toLowerCase();
      if(ttf){obj.font="truetype";obj.family=p.FONTNAME||"Arial";if(yes(p.BOLD))obj.bold=true;if(yes(p.ITALIC))obj.italic=true;}
      else if(stroke==="sansserif"||stroke==="serif")obj.strokeFont=stroke==="serif"?"serif":"sans";
      const justify=textJustifications[Number(p.TTFINVERTEDTEXTJUSTIFY)-1];
      if(yes(p.ADVANCESNAPPING) && justify && p.JUSTIFICATIONCENETERX!=null && p.JUSTIFICATIONCENETERY!=null){
        [obj.x,obj.y]=unitPoint(p,"JUSTIFICATIONCENETERX","JUSTIFICATIONCENETERY");
        obj.justify=justify;
      }
      if(obj.size>0 && p.INVRECTWIDTH!=null && p.INVRECTHEIGHT!=null){
        let width=mm(p.INVRECTWIDTH),height=mm(p.INVRECTHEIGHT);
        const pen=obj.width||0;
        if(!ttf && pen>0 && width>pen && height>pen){width-=pen;height-=pen;}
        if(width>0 && height>0){
          const box={text,width,height,size:obj.size,mode:yes(p.USEINVERTEDRECTANGLE)?"frame":obj.justify?"ink":"baseline"};
          if(ttf)Object.assign(box,{family:obj.family,bold:!!obj.bold,italic:!!obj.italic});
          else Object.assign(box,{font:"stroke",strokeFont:obj.strokeFont||"default",strokeWidth:pen});
          if(obj.justify)setWritingOrigin(box,obj,[x,y],!!obj.mirrored);
          obj.sourceTextBox=box;
        }
      }
      if(ttf && yes(p.INVERTED)){obj.inverted=true;if(p.INVERTEDTTTEXTBORDER!=null)obj.margin=mm(p.INVERTEDTTTEXTBORDER);}
      if(/^(TRUE|T)$/i.test(p.DESIGNATOR||p.ISDESIGNATOR))obj.role="designator";
      if(/^(TRUE|T)$/i.test(p.COMMENT||p.ISCOMMENT))obj.role="comment";
    } else if(type==="fill"){
      const a=unitPoint(p,"X1","Y1"),b=unitPoint(p,"X2","Y2");
      obj={kind:"graphic",points:rectPoints(...a,...b,-Number(p.ROTATION||0)),layer:l,closed:true,fill:true,width:.05};
    } else return null;
    if(type==="pad"||type==="via"){
      if(p.TENTINGTOP!=null||p.TENTINGBOTTOM!=null){
        obj.tent={};
        if(p.TENTINGTOP!=null)obj.tent.top=yes(p.TENTINGTOP);
        if(p.TENTINGBOTTOM!=null)obj.tent.bottom=yes(p.TENTINGBOTTOM);
      }
      const top=yes(p.TESTPOINTTOP),bottom=yes(p.TESTPOINTBOTTOM);
      if(top||bottom)obj.fabTestpoint=top&&bottom?"Both":top?"Top":"Bottom";
      if(type==="pad"&&/^(?:false|f|0)$/i.test(p.PLATED||""))obj.plated=false;
    }
    if(["pad","via","track","arc","fill"].includes(type)&&(type==="pad"||type==="via"||copper(l))){
      const pendingMask={};
      Object.assign(obj,manualMaskFields(p,report,type,pendingMask));
      if(pendingMask.maskExpansion||pendingMask.pasteExpansion)ruleMaskPending.set(obj,pendingMask);
    }
    if(/^(true|t)$/i.test(p.KEEPOUT||"")&&["track","arc","fill"].includes(type)){
      const mask=/^\d+$/.test(p.KEEPOUTRESTRICTIONS?.trim())?Number(p.KEEPOUTRESTRICTIONS):undefined;
      obj=keepoutObject(obj,mask);
    }
    return {owner:p.COMPONENT!=null?Number(p.COMPONENT):noOwner,net:p.NET!=null?Number(p.NET):noOwner,obj,offsetAt,locked:yes(p.LOCKED),mirrored:type==="text"&&!!obj.mirrored,union:unionIndex(p)};
  }

  // The mask and paste openings of single tracks, arcs, fills and regions, each by the row of its object. take() gives an
  // object the openings of its row. An object on a mask or paste layer is an opening itself: its row says nothing. tell()
  // reports the rows that could not be read or that no object took.
  const MASKED={4:"tracks",1:"arcs",6:"fills",11:"regions"};  // by the type byte of the record
  function primitiveMasks(bytes,kinds,report,notes){
    const rows=new Map(),unread=[];let n=0;
    try{
      for(const p of eachRecord(bytes)){
        const own="#"+n++;
        const key=String(p.PRIMITIVEOBJECTID).toLowerCase()+"s";
        if(!kinds.includes(key) || !/^mask$/i.test(p.TYPE) || !/^\d+$/.test(p.PRIMITIVEINDEX)){unread.push(own);continue;}
        const rules={},fields=manualMaskFields(p,report,key.slice(0,-1),rules);
        if(Object.keys(fields).length||Object.keys(rules).length)rows.set(key+"#"+Number(p.PRIMITIVEINDEX),{fields,rules,own});
      }
    }catch(error){unread.push("");notes.push("Extended track mask settings unavailable. "+error.message);}
    const tell=(ref,evidence)=>{
      for(const own of [...unread,...[...rows.values()].map(row=>row.own)]){
        report("Mask and paste openings of single objects that could not be read, or whose object is not on a copper layer");
        evidence?.("Mask or paste opening",ref+own,"dropped",null,"The setting could not be read, or its object is not on a copper layer.");
      }
    };
    return {tell,take(key,index,obj){
      const at=key+"#"+index,row=obj&&rows.get(at),opening=row&&/ (?:mask|paste)$/.test(obj.layer);
      if(!row||detailed&&!opening&&!copper(obj.layer))return false;
      rows.delete(at);if(detailed&&opening)return false;
      Object.assign(obj,row.fields);
      if(row.rules.maskExpansion||row.rules.pasteExpansion)ruleMaskPending.set(obj,{...ruleMaskPending.get(obj),...row.rules});
      return true;
    }};
  }
  function newPart(params,index) {
    const [x,y]=unitPoint(params);
    const ref=params.SOURCEDESIGNATOR||params.DESIGNATOR||params.NAME||"U"+(index+1);
    const name=params.PATTERN||ref;
    const def={id:A.id(),name,category:"PCB footprints",prefix:ref.match(/^[A-Za-z]+/)?.[0]||"U",value:name,
      footprint:{name,pads:[],shapes:[]}};
    const item={id:A.id(),kind:"part",def:def.id,ref,value:params.SOURCECOMMENT||params.COMMENT||name,
      x,y,angle:-Number(params.ROTATION||0),layer:layer(params.LAYER||"TOP"),link:A.id(),pinNets:{}};
    return {def,item};
  }
  // PrimitiveParameters/Data: a header row per component (ID=Component#<Components6 row>, COUNT=n)
  // followed by its n NAME/VALUE rows; UNICODE__<key> carries the exact text as character codes.
  // Rows without APPURTENANCE are the component's own parameters (datasheet and supplier links
  // among them). System rows hold vault GUIDs and Footprint rows the library's; neither is kept, and
  // a component with Footprint rows is counted in the notes.
  // The values go on the placement's own footprint definition, as a schematic symbol keeps its
  // parameters on its definition, so the ECO does not see them as per-placement edits.
  const field=(r,key)=>r["UNICODE__"+key]!=null&&/^\d+(,\d+)*$/.test(r["UNICODE__"+key])?String.fromCharCode(...r["UNICODE__"+key].split(",").map(Number)):r[key];
  function componentParameters(rows,placed,report) {
    let target=null,left=0;
    for(const r of rows){
      if(r.PRIMITIVEID!=null){
        const m=/^Component#(\d+)$/i.exec(r.ID||"");
        target=m&&r.APPURTENANCE==null?placed[+m[1]]:null;left=Math.max(0,Number(r.COUNT)||0);
        if(left&&/^footprint$/i.test(r.APPURTENANCE||""))report("Footprint parameters of components not kept");
        continue;
      }
      if(!left)continue;left--;
      const name=field(r,"NAME"),value=field(r,"VALUE");
      if(!target||typeof name!=="string"||!name||value==null)continue;
      (target.def.parameters??={})[name]=String(value);
    }
  }
  const waffleLocalDims=new WeakSet();
  function local(point,item) {return A.rotate([point[0]-item.x,point[1]-item.y],-item.angle);}
  function addToFootprint(part,obj) {
    const {item,def}=part,fp=def.footprint;
    if(obj.kind==="label" && obj.role){
      if(obj.role==="designator" && obj.text && !obj.text.startsWith("."))item.ref=obj.text;
      if(obj.role==="comment" && obj.text && !obj.text.startsWith("."))item.value=obj.text;
      return item;
    }
    if(obj.points){
      const points=obj.points.map(p=>local(p,item));
      let regionShape=obj.regionShape;
      if(regionShape){
        const tr=q=>local(q,item),S=globalThis.WaffleBoardShape;
        const map=c=>S?S.placeContour(c,tr,-item.angle):c.map(s=>s.kind==="line"?{kind:"line",a:tr(s.a),b:tr(s.b)}:{...s,c:tr(s.c),start:s.start+item.angle,end:s.end+item.angle});
        const sig=S?.signature(points);
        regionShape={version:1,contour:map(regionShape.contour),cutouts:regionShape.cutouts.map(map),...(sig!==undefined?{sig}:{})};
      }
      let dimension=obj.dimension;
      if(dimension && dimension.type==="linear" && !waffleLocalDims.has(dimension)){
        const rotDeg=((Math.round((item.angle||0)*1e6)/1e6)%360+360)%360;
        if(Math.abs(rotDeg-90)<1e-3||Math.abs(rotDeg-270)<1e-3){
          const off=dimension.offset||0;
          const nextDir=dimension.dir==="v"?"h":"v";
          const nextOff=(rotDeg>180?-1:1)*(dimension.dir==="v"?-off:off);
          dimension={...dimension,dir:nextDir,offset:nextOff};
        }else if(Math.abs(rotDeg-180)<1e-3){
          dimension={...dimension,offset:-(dimension.offset||0)};
        }
      }
      fp.shapes.push({kind:"path",points,style:obj.layer==="Silk"?"silk":"body",
        width:obj.width,layer:obj.layer,closed:!!obj.closed,fill:!!obj.fill,net:obj.net,...(obj.arc?{arc:A.transformArc(obj.arc,p=>local(p,item),-item.angle)}:{}),...(obj.cutout?{cutout:true}:{}),...(obj.keepoutRestrictions!=null?{keepoutRestrictions:obj.keepoutRestrictions}:{}),...(regionShape?{regionShape}:{}),...(obj.keepout?{keepout:true}:{}),
        ...(dimension?{dimension}:{}),
        ...(Number.isFinite(obj.maskExpansion)?{maskExpansion:obj.maskExpansion}:{}),
        ...(Number.isFinite(obj.pasteExpansion)?{pasteExpansion:obj.pasteExpansion}:{})});
      return fp.shapes.at(-1);
    }
    const [x,y]=local([obj.x,obj.y],item);
    if(obj.kind==="label"){fp.shapes.push({kind:"text",x,y,text:obj.text,size:obj.size,angle:(obj.angle||0)-item.angle,layer:obj.layer,style:"silk",...styleOf(obj)});return fp.shapes.at(-1);}
    // A via has no rotation of its own, so it takes none from its component.
    const p=obj.kind==="via"?{...obj,number:"",w:obj.diameter,h:obj.diameter,shape:obj.shape||"round"}:obj;
    if(Object.values(p.padStack||{}).some(land=>land.x!=null))
      p.padStack=Object.fromEntries(Object.entries(p.padStack).map(([k,land])=>{const [x,y]=local([land.x,land.y],item);return [k,{...land,x,y}];}));
    fp.pads.push({...p,x,y,angle:obj.kind==="via"?0:(p.angle||0)-item.angle});
    if(p.number && p.net)item.pinNets[p.number]=p.net;
    return fp.pads.at(-1);
  }
  // A body record belongs to the placement, not just the package name. Altium stores
  // its outline and STEP origin in absolute board coordinates even when it has an owner.
  function componentBodies(doc, parts, streams, ascii, notes, inline = null, evidence) {
    const models = new Map(), used = new Map(), payloads = new Map(), counts = {extruded: 0, step: 0, missing: 0, unsupported: 0, undrawn: 0};
    let total = 0, compressed = 0, vertices = 0;
    for (const dir of inline ? ["library/models", "library/modelsnoembed"] : ["models", "modelsnoembed"]) {
      const meta = records(streams?.get(dir + "/data"));
      for (const [n, p] of meta.entries()) if (p.ID && !models.has(p.ID))
        models.set(p.ID, {file: p.NAME || "", checksum: p.CHECKSUM, stream: dir.endsWith("models") ? dir + "/" + n : ""});
    }
    function asset(id, p) {
      if (used.has(id)) return used.get(id);
      const source = models.get(id), file = String(source?.file || p["WAFFLE.MODELPATH"] || p["MODEL.FILENAME"] || p["MODEL.NAME"] || "").slice(0, 1024);
      const result = {id, file}, cap = 32 * 1048576;
      const checksum = p["MODEL.CHECKSUM"] || source?.checksum;
      if (/^-?\d{1,10}$/.test(checksum) && +checksum >= -2147483648 && +checksum <= 4294967295) result.checksum = Number(checksum) >>> 0;
      const bytes = source?.stream && (streams.modelStream ? streams.modelStream(source.stream, cap) : streams.get(source.stream));
      if (bytes?.length && bytes.length <= cap) {
        // Keep just the referenced compressed streams once. Inflation, Part 21 parsing
        // and tessellation happen on a 3D/export request, including after a native save.
        let encoded;
        if (typeof bytes.toBase64 === "function") encoded = bytes.toBase64();
        else {
          const chunks = [];
          for (let at = 0; at < bytes.length; at += 8192) chunks.push(String.fromCharCode(...bytes.subarray(at, at + 8192)));
          encoded = btoa(chunks.join(""));
        }
        if (payloads.has(encoded)) result.assetId = payloads.get(encoded);
        else if (compressed + bytes.length <= 64 * 1048576) {
          compressed += bytes.length; payloads.set(encoded, id); result.zlib = encoded;
        }
      }
      used.set(id, result);
      return result;
    }
    function add(p, owner, rings, layerName, sourceRecord, contour, shapeRecord) {
      const item = parts.get(owner)?.item;
      const here = q => item ? local(q, item) : q;
      const num = k => {const n = Number(p[k] || 0); if (!Number.isFinite(n) || Math.abs(n) > 1e6) throw Error("Invalid body rotation."); return n;};
      const dim = k => {const n = mm(p[k]); if (!Number.isFinite(n) || Math.abs(n) > 1e6) throw Error("Invalid body dimension."); return n;};
      const type = p["MODEL.MODELTYPE"] ?? "0", side = p.BODYPROJECTION === "1" ? "Bottom" : "Top";
      const encoded = p.IDENTIFIER || "", characterCodes = !ascii || p.ISSHAPEBASED != null || encoded.includes(",");
      const identifier = characterCodes && /^\d{1,5}(?:,\d{1,5})*$/.test(encoded) ?
        encoded.split(",").slice(0, 256).map(c => String.fromCharCode(+c)).join("") : encoded.slice(0, 256);
      const body = {type: type === "0" ? "extruded" : type === "1" ? "step" : "unsupported", layer: layerName, side,
        sourceRecord, ownerSide: item?.layer === "Bottom" ? "Bottom" : "Top", rings: rings.map(r => r.map(here)), identifier,
        modelId: String(p.MODELID || p["MODEL.FILENAME"] || sourceRecord).slice(0, 1024),
        at: here([dim("MODEL.2D.X"), -dim("MODEL.2D.Y")]), angle: num("MODEL.2D.ROTATION") + (item?.angle || 0),
        rotation: ["ROTX", "ROTY", "ROTZ"].map(k => num("MODEL.3D." + k)), dz: dim("MODEL.3D.DZ"),
        minZ: dim(p["MODEL.EXTRUDED.MINZ"] != null ? "MODEL.EXTRUDED.MINZ" : "STANDOFFHEIGHT"),
        maxZ: dim(p["MODEL.EXTRUDED.MAXZ"] != null ? "MODEL.EXTRUDED.MAXZ" : "OVERALLHEIGHT")};
      if (shapeRecord) body.shapeRecord = shapeRecord;
      if (contour) body.contour = contour.map(g => g.kind === "line" ? {kind: "line", a: here(g.a), b: here(g.b)} :
        {...g, c: here(g.c), start: g.start + (item?.angle || 0), end: g.end + (item?.angle || 0)});
      if (p.BODYCOLOR3D != null && Number.isInteger(Number(p.BODYCOLOR3D))) body.color = Number(p.BODYCOLOR3D) >>> 0 & 0xffffff;
      if (p.BODYOPACITY3D != null) body.opacity = Math.min(1, Math.max(0, num("BODYOPACITY3D")));
      if (body.type === "step") {
        const a = asset(body.modelId, p);
        if (!a.zlib && !a.assetId) counts.missing++;
      } else if (body.type === "unsupported") body.modelType = type;
      ((item || doc).bodies3d ||= []).push(body);
      counts[body.type]++;
      const count = (key, test) => { if (test) counts[key] = (counts[key] || 0) + 1; };
      count("union", unionIndex(p)); count("tinted", truth(p.BODYOVERRIDECOLOR)); count("snapped", Number(p["MODEL.SNAPCOUNT"]) > 0); count("locked", inline && p.LOCKED);
      const mapped = body.type !== "unsupported" || Waffle.isUprightCylinder(body);
      if (!mapped) counts.undrawn++;
      evidence?.("3D body", sourceRecord, mapped ? "kept" : "approximated", body,
        mapped ? undefined : "Placement and outline retained without an editable model of this type.");
      if (shapeRecord) evidence?.("3D body contour", shapeRecord, "kept", body);
    }
    function checkRing(ring) {
      if (++total > 100000 || (vertices += ring.length) > 1000000 || ring.length < 3 || ring.length > 20000 ||
          !ring.every(p => p.every(n => Number.isFinite(n) && Math.abs(n) <= 1e6))) throw Error("Invalid 3D body contour.");
      if (ring.length > 3 && Math.hypot(ring[0][0] - ring.at(-1)[0], ring[0][1] - ring.at(-1)[1]) < 1e-8) ring.pop();
      return ring;
    }
    const report = text => notes.push(text);
    // One damaged body costs that body, never the board.
    function addBody(p, owner, rings, layerName, sourceRecord, contour, shapeRecord) {
      try { add(p, owner, rings, layerName, sourceRecord, contour, shapeRecord); }
      catch (error) {
        report("A 3D body could not be imported. " + error.message);
        evidence?.("3D body", sourceRecord, "dropped", null, error.message);
      }
    }
    if (ascii) {
      let index = 0;
      const outlines = p => {
        const rings = [], holes = Number(p.HOLECOUNT || 0);
        if (!Number.isInteger(holes) || holes < 0 || holes > 256) throw Error("Invalid 3D body hole count.");
        for (let h = 0; h <= 256; h++) {
          const nativeHole = h > 0 && h <= holes && p["HOLE" + (h - 1) + "VERTEXCOUNT"] != null;
          const expected = nativeHole ? Number(p["HOLE" + (h - 1) + "VERTEXCOUNT"]) : null;
          if (expected != null && (!Number.isInteger(expected) || expected < 3 || expected > 20000)) throw Error("Invalid 3D body hole size.");
          const prefix = h ? nativeHole ? "H" + (h - 1) : "WAFFLE.HOLE" + h + "." : "", ring = [];
          for (let j = 0; p[prefix + "VX" + j] != null && p[prefix + "VY" + j] != null; j++) {
            if (j >= 20000) throw Error("Too many 3D body vertices.");
            const x = p[prefix + "VX" + j], y = p[prefix + "VY" + j];
            ring.push(nativeHole ? [Number(x)*.00000254, -Number(y)*.00000254] : [mm(x), -mm(y)]);
          }
          if (nativeHole && ring.length !== expected) throw Error("Truncated 3D body hole.");
          if (!ring.length) break;
          rings.push(checkRing(ring));
        }
        const {shape, points} = outline(p);
        if (shape && rings.length) rings[0] = points;
        return {rings, contour: shape?.contour};
      };
      for (const p of ascii) if (/^componentbody$/i.test(p.RECORD)) {
        let rings = [], contour;
        try { ({rings, contour} = outlines(p)); }
        catch (error) { report("A 3D body contour could not be read. " + error.message); }
        const record = p["WAFFLE.SOURCERECORD"], twin = p["WAFFLE.SHAPERECORD"];
        const sourceRecord = /^(?:(?:shapebased)?componentbodies6|footprint)\/data#\d{1,6}$/.test(record) ? record : "componentbodies6/data#" + index;
        const shapeRecord = /^shapebasedcomponentbodies6\/data#\d{1,6}$/.test(twin) ? twin : null;
        addBody(p, p.COMPONENT == null ? noOwner : +p.COMPONENT, rings, layer(p.V7_LAYER || p.LAYER), sourceRecord, contour, shapeRecord);
        index++;
      }
    } else {
      const flat = [], byBody = new Map();
      function frames(key, extended, entry) {
        const b = entry ? entry.bytes : streams.get(key);
        if (!b?.length) return;
        const v = view(b);
        for (let pos = 0, index = entry?.index || 0; pos < b.length; index++) {
          if (index >= 100000 || pos + 5 > b.length || b[pos] !== 12) throw Error("Invalid ComponentBodies6 frame.");
          const start = pos + 5, end = start + (v.getUint32(pos + 1, true) & 0xffffff);
          if (end > b.length || end - start < 22) throw Error("Truncated ComponentBodies6 record.");
          const cursor = start + 22 + v.getUint32(start + 18, true);
          if (cursor > end) throw Error("Truncated ComponentBodies6 properties.");
          const p = R.propertyRecord(b.subarray(start + 22, cursor), true, true); if (entry) p.LOCKED = (b[start + 1] & 4) === 0;
          const owner = entry ? entry.owner : v.getUint16(start + 7, true);
          const layerName = layer(p.V7_LAYER || b[start]), sourceRecord = key + "#" + index;
          const signature = JSON.stringify([owner, layerName, p.MODELID, p.IDENTIFIER, p.BODYPROJECTION, p["MODEL.2D.X"], p["MODEL.2D.Y"],
            p["MODEL.2D.ROTATION"], p["MODEL.3D.ROTX"], p["MODEL.3D.ROTY"], p["MODEL.3D.ROTZ"], p["MODEL.3D.DZ"], p.STANDOFFHEIGHT, p.OVERALLHEIGHT]);
          const twin = extended && byBody.get(signature)?.shift();
          pos = end;
          if (twin) twin.shapeRecord = sourceRecord;
          // The flat STEP outline is only metadata. The shape twin can supply
          // exact arcs for an extrusion; it does not constitute a second part.
          if (twin && p["MODEL.MODELTYPE"] === "1" && twin.rings.length && !twin.authored) continue;
          const frame = twin || {p, owner, layerName, sourceRecord, rings: []};
          if (!twin) {
            flat.push(frame);
            if (!extended) { if (!byBody.has(signature)) byBody.set(signature, []); byBody.get(signature).push(frame); }
          }
          const holes = v.getUint16(start + 14, true);
          try {
            if (holes > 256 || end - cursor > 4 * 1048576) throw Error("3D body contour exceeds its limit.");
            const {rings, contour} = regionGeometry(b, cursor, end, holes, extended);
            for (const ring of rings) checkRing(ring);
            frame.rings = rings;
            frame.contour = contour;
            frame.authored = !extended && ringsEnd(v, cursor, end, holes) < end;
          } catch (error) {
            if (twin) report("The editable 3D body outline could not be read. Its stored contour was used.");
            else report("A 3D body contour could not be read. " + error.message);
          }
        }
      }
      if (inline) for (const entry of inline) {
        try { frames("footprint/data", false, entry); } catch (error) { report("A library 3D body could not be read. " + error.message); }
      }
      else for (const [key, extended] of [["componentbodies6/data", false], ["shapebasedcomponentbodies6/data", true]]) {
        try { frames(key, extended); } catch (error) { report("3D body records could not be read. " + error.message); }
      }
      for (const f of flat) addBody(f.p, f.owner, f.rings, f.layerName, f.sourceRecord, f.contour, f.shapeRecord);
    }
    if (counts.step || counts.extruded || counts.unsupported) doc.bodyModelVersion = 1;
    if (used.size) doc.bodyModels = [...used.values()];
    if (counts.step || counts.extruded) notes.push("Imported 3D bodies (" + counts.extruded + " extruded, " + counts.step + (counts.step === 1 ? " STEP reference)." : " STEP references)."));
    if (counts.missing) notes.push(counts.missing + (counts.missing === 1 ? " STEP body reference needs" : " STEP body references need") + " a matching project model.");
    if (counts.tinted) notes.push("3D bodies whose colour replaces the colours of their model in Altium, which Waffle does not keep (" + counts.tinted + ").");
    if (counts.snapped) notes.push("Snap points of 3D bodies, which Waffle does not keep (" + counts.snapped + ").");
    if (counts.locked) notes.push("Locks on 3D bodies in the library are not kept (" + counts.locked + ").");
    if (counts.undrawn) notes.push(counts.undrawn + (counts.undrawn === 1 ? " body record uses" : " body records use") + " an unsupported 3D model type.");
    if (counts.union) notes.push("3D bodies in Altium unions, which Waffle does not keep as unions (" + counts.union + "). Their parts keep their own union.");
  }
  function read(name,streams,ascii,{appearance=true,drillDrawing=true,textPlacement=2,bodyGeometry=true,legacyArcPaths=false,nativeText=true,locks=true,unions=true,smartUnions=unions,rigidFlex=true,detail=true,highLayers=true,fullRecords=recordVersion,fidelity=null}={}) {
    if(textPlacement && textPlacement!==1)textPlacement=2;
    // An ASCII file has no stamp for these (readOptions), as it was always read with them.
    if(!streams){appearance=nativeText=true;textPlacement=2;}
    const isLib=/\.pcblib$/i.test(name),doc=A.sheet("pcb",name.replace(/\.[^.]+$/,""));
    // Stable ids (altium-ids.js): UNIQUEIDs and primitive GUIDs, else content; libraries keep fresh ids.
    const I=!isLib&&globalThis.WaffleAltiumIds,ids=I?I.scope(name):null,guids=I&&streams?I.primitiveGuids(streams.get("primitiveguids/data")):null,padIds=I&&streams?I.padIds(streams.get("uniqueidprimitiveinformation/data")):new Map();
    if(ids)doc.id=ids.doc();
    const stableId=(obj,src,uid)=>{
      const [section,index]=String(src||"").replace(/6?\/data#/,"#").split("#"),g=src&&guids?.get(section,index);
      return g?ids.durable("primitive",g):section==="pads"&&padIds.has(+index)?ids.durable("pad",padIds.get(+index)):uid?ids.durable(obj.kind,uid):ids.content(obj.kind,obj);
    };
    doc.sourceName=name;
    // Every board, binary or ASCII, with arcs or without: the stamp also tells the rule checks that it came from an
    // Altium file (rules.js judgement).
    if(!isLib&&!legacyArcPaths)doc.sourceArcVersion=1;
    // Every board too: the stamp says that it has all that is read since 0.8.10 (detail).
    detailed=detail;if(!isLib&&detail)doc.sourceDetailVersion=1;
    const preserveText=appearance && nativeText && textPlacement===2;
    const drawing=appearance && !isLib && streams ? {annotations:{}} : null;
    if(drawing){if(textPlacement)drawing.textPlacement=textPlacement;if(preserveText)drawing.nativeText=true;doc.pcbDrawing=drawing;}
    const counts=new Map(),notes=[],library=[],placedFrom=new Set(),parts=new Map(),instances=new Map(),nets=new Map(),pours=[],ruleMaskQueue=[],zeroPads=[];
    let ruleRefs,libraryRules;
    const report=(key,n=1)=>counts.set(key,(counts.get(key)||0)+n);
    // The colour that Altium draws the copper of a net in. Without the switch it is only that of the net's airwires.
    const netColors=(rows,names)=>{
      const own=detail?[...rows].map((net,i)=>[names[i],yes(net.OVERRIDECOLORFORDRAW)&&WaffleAltiumRecords.colorHex(net.COLOR??0)]).filter(([name,color])=>name&&color):[];
      if(own.length)doc.netColors=Object.fromEntries(own);
    };
    const coverlayDropped=src=>{
      report("Coverlay outlines not kept, as Waffle draws the coverlay from the layer stack and the board regions");
      evidence?.("Coverlay outline",src,"dropped",null,"Waffle draws the coverlay from the layer stack and the board regions.");
    };
    const sharedNet=()=>report("Nets with the name of another net of the board, numbered to keep them apart");
    // One unionId per source union index, the same on every read of the file (the Altium copy re-reads it).
    const unionOf=n=>"union:"+(ids?ids.link("union:"+n):"altium-"+n);
    const evidence=fidelity && ((kind,ref,status,target,reason)=>{
      const src={file:name,object:ref};
      if(target)fidelity.track(kind,status,src,target,reason);
      else fidelity.add(kind,status,src,reason);
    });
    // A pour kept without its unreadable vertices or arc centres is approximated, and the report counts them.
    const pourEvidence=(ref,item,lost)=>{
      if(lost)report("Unreadable polygon vertices or arc centres left out of their pour",lost);
      evidence?.("Polygon pour",ref,lost?"approximated":"kept",item,lost?lost+(lost===1?" unreadable vertex or arc centre value":" unreadable vertex or arc centre values")+" left out; an arc without its centre is a straight edge.":undefined);
    };
    // A status that depends on the other selected files (translator-adapters.js decide), else settled now.
    const decided=(kind,ref)=>resolve=>{
      if(!fidelity)return;
      const src={file:name,object:ref};
      if(fidelity.decide)fidelity.decide(kind,src,resolve);
      else{const r=resolve(()=>false);fidelity.add(kind,r.status,src,r.reason);}
    };
    function produced(target,ref){
      if(target&&ref)fidelity?.produced?.("pcb",{file:name,object:ref},target);
    }
    // A binary or text primitive decoder emits exact diagnostics while it consumes that record.
    // Its output may belong to a footprint rather than the board's flat item array.
    function primitive(kind, ref, parse, owner, binaryRef) {
      const warnings=[];
      const row=parse(evidence ? why=>{warnings.push(why);report(why);} : report);
      if(row?.customPad && owner?.def?.footprint?.pads){
        const targetPad=owner.def.footprint.pads[row.customPad.index];
        if(targetPad && row.customPad.ring?.length>=3){
          if(!targetPad.poly){
            const localPoly=row.customPad.ring.map(q=>A.rotate([q[0]-targetPad.x,q[1]-targetPad.y],-(targetPad.angle||0)));
            targetPad.shape="custom";targetPad.poly=localPoly;
            delete targetPad.plotLand;delete targetPad.holeOnly;
            if(row.customPad.w>0 && row.customPad.h>0){targetPad.w=row.customPad.w;targetPad.h=row.customPad.h;}
          }
          evidence?.(kind,ref,"kept",targetPad);
          return targetPad;
        }
      }
      const target=put(row,owner,binaryRef,ref);
      evidence?.(kind,ref,target?(warnings.length?"approximated":"kept"):"dropped",target,warnings.join(". ") || (target?undefined:"No usable native geometry."));
      return target;
    }
    let stack=null,mechNames={};
    function readStack(p){
      try{stack=layerStack(p);}catch(error){stack=null;notes.push("The layer stack could not be read: "+error.message);}
      if(stack){
        if(stack.stackup.substacks?.length===1 && stack.stackup.substacks[0].id==="one" && !stack.stackup.regions?.length && doc.outline?.length>=3){
          stack.stackup.regions=[{id:"board",name:"Board",stack:"one",points:doc.outline.map(pt=>[pt[0],pt[1]])}];
        }
        doc.stackup=stack.stackup;
        if(Object.keys(stack.ruleLayers).length)doc.sourceRuleLayers=stack.ruleLayers;
      }
    }
    // A board region record for board(), which names a region that has no readable outline and why.
    function flexRow(p,ref,geometry){
      const fail=error=>({p,ref,points:null,holes:0,why:error.message});
      try{const {rings}=geometry();return {p,ref,points:rings[0],holes:rings.length-1};}catch(error){return fail(error);}
    }
    // What the layer table lacks: the colours of the 3D view and, in the list of Altium 9 and up, the loss tangents. An import made
    // before these were read has no stamp, and its Altium copy re-reads the source without them (detail: false).
    function readStackDetail(p,ref){
      if(!detail)return;
      const colors=viewColors(p),layers=doc.stackup?.layers||[],losses=[[]];
      if(colors&&layers.length)WaffleStackup.paint(doc.stackup,colors);
      if(colors)evidence?.("3D view colours",ref,layers.length?"approximated":"dropped",null,layers.length?"The solder mask and overlay colours are kept in the layer stack. The colours of copper and core, and the opacities, are not.":"The board has no layer stack for these colours.");
      for(let k=0;p["V9_STACK_LAYER"+k+"_NAME"]!=null;k++){
        const f=s=>p["V9_STACK_LAYER"+k+"_"+s];
        if(f("COPTHICK")!=null)losses.push([]);else if(/^[012]$/.test(f("DIELTYPE")))losses.at(-1).push(f("DIELLOSSTANGENT"));
      }
      const gaps=[[]];
      for(const l of layers)if(l.key)gaps.push([]);else if(l.type==="Dielectric")gaps.at(-1).push(l);
      if(gaps.length===losses.length&&gaps.every((own,k)=>own.length===losses[k].length))gaps.forEach((own,k)=>own.forEach((l,i)=>{
        const df=WaffleAltiumStackup.parseNumber(losses[k][i]);
        if(l.df==null&&df!=null&&df>=0&&df<=1)l.df=df;
      }));
    }
    // Substacks, board regions and bending lines replace the legacy stack only on a board that uses them
    // (altium-stackup.js board()). An import made before they were read has no stamp, and its Altium copy
    // re-reads the source without them (source-copy.js passes rigidFlex: false).
    function readRigidFlex(p,rows){
      if(!rigidFlex)return false;
      // The layer list of a single-sided board ends at the top layer, and only the bottom layer still points back.
      const oneSided=!stack&&p.LAYER1NEXT==="0"&&p.LAYER32PREV==="1";
      const own=oneSided?layerStack({...p,LAYER1NEXT:"32"}):stack;
      const found=globalThis.WaffleAltiumStackup.board(p,rows,own?.stackup,doc.outline,detail);
      if(!found?.stackup&&!stack&&p.LAYER1NAME!=null)notes.push("The layer stack could not be read, so the board keeps a default one: its layer list has "+(oneSided?"one copper layer":"no way from the top to the bottom layer")+".");
      if(!found)return false;
      notes.push(...found.notes);
      if(!found.stackup)return false;
      doc.stackup=found.stackup;doc.sourceFlexVersion=1;
      for(const row of rows)evidence?.("Board region",row.ref,row.points?"approximated":"dropped",null,row.points?"Outline, substack and bending lines translated.":"The region has no readable outline.");
      return true;
    }
    function component(p,i,sourceRecord,ref=sourceRecord){
      let heightError=false;
      const exact=fullRecords?["PATTERN","SOURCEDESIGNATOR","SOURCECOMMENT"].map(k=>[k,field(p,k)?.trim()]).filter(([k,v])=>v!==p[k]):[];
      if(fullRecords){
        const plain=exact.find(([k])=>k==="PATTERN")?.[1]??p.PATTERN??"",full=R.fullName(plain,field(p,"FOOTPRINTDESCRIPTION"));
        if(full!==plain)exact.push(["PATTERN",full]);
      }
      if(exact.length){p={...p,...Object.fromEntries(exact)};if(streams&&!isLib)doc.sourceRecordVersion=Number(fullRecords);}
      const part=newPart(p,i);part.def.sourceName=name;
      if(isLib){
        const said=String(field(p,"DESCRIPTION")||"").trim(),kind=R.componentKind(p);
        if(said)part.def.description=said;
        if(kind)part.def.componentKind=kind;
      }
      if(p.HEIGHT!=null&&p.HEIGHT!==""){
        try{
          const h=mm(p.HEIGHT);
          if(!Number.isFinite(h)||h<0)throw Error();
          if(isLib)part.def.footprint.height=h;else part.item.height=h;
        }catch{heightError=true;report("Components with an unreadable height");}
      }
      if(ids){
        const g=guids?.get("components",i);
        part.item.id=p.UNIQUEID?ids.durable("component",p.UNIQUEID):g?ids.durable("primitive",g):ids.content("part",{...part.item,def:part.def.name});
        part.item.def=part.def.id=ids.def("footprint\u0000"+part.def.name+"\u0000"+part.item.id);
        const sourceId=globalThis.WaffleAltiumIds.sourceLink(p.SOURCEUNIQUEID);
        if(sourceId){part.item.link=part.item.altiumSourceId=sourceId;part.item.altiumSourcePath=String(p.SOURCEUNIQUEID).trim();}
        else part.item.link=ids.link("part:"+(p.UNIQUEID||part.item.id));
      }
      if(sourceRecord)part.item.sourceRecord=sourceRecord;
      if(yes(p.LOCKED))part.item.locked=true;
      if(!isLib){
        const kind=R.componentKind(p);if(kind)part.item.componentKind=kind;
        // Fields of the component record Waffle has no place for, counted in the notes.
        placedFrom.add(R.libraryPart(p.SOURCECOMPONENTLIBRARY,p.SOURCELIBREFERENCE));
        if(LIBRARY_LINK.some(k=>p[k]))report("Components with Altium library links (source libraries, library reference, descriptions), which Waffle does not keep");
        if(unionIndex(p))part.item.unionId=unionOf(unionIndex(p));
        if(p.NAMEAUTOPOSITION!=null||p.COMMENTAUTOPOSITION!=null)report("Components with an Altium designator or comment autoposition, which Waffle does not keep");
        if(truth(p.FLIPPED))report("Components mirrored without a change of side in Altium, a mark Waffle does not keep. Their pads are mirrored as in Altium; check that the real part fits them");
        part.schematicRef=p.SOURCEDESIGNATOR;
        // Two components of one schematic symbol are channels of a repeated sheet.
        if(part.item.altiumSourceId)instances.set(part.item.altiumSourceId,(instances.get(part.item.altiumSourceId)||0)+1);
      }
      if(drawing && sourceRecord || preserveText && ascii!=null && !isLib){
        part.showDesignator=!/^(false|0)$/i.test(p.NAMEON||"");
        part.showComment=/^(true|1)$/i.test(p.COMMENTON||"");
        if(ascii!=null && (p.NAMEON!=null||p.COMMENTON!=null))part.item.boardLabels=[];
      }
      parts.set(p.ID!=null?Number(p.ID):i,part);library.push(part.def);if(!isLib)doc.items.push(part.item);
      evidence?.(isLib?"Footprint":"Component",ref,heightError?"approximated":"kept",isLib?part.def:part.item,heightError?"Unreadable component height.":undefined);
      if(!isLib)produced(part.item,ref);
      return part;
    }
    let drillMap=null;
    const unlistedDrills=new Map();
    function put(row,partOverride=null,sourceRecord=null,ref=sourceRecord) {
      if(!row)return;
      const {obj,owner,net}=row;
      const recovered=row.offsetAt&&offsetLands(obj,row.offsetAt,!!(partOverride||parts.get(owner)),report)||row.recovered;
      // Stamped, as the locks are below: an import from before these fields were read has no stamp, and its Altium copy
      // re-reads the source without them (source-copy.js passes the stamp as fullRecords). See recordVersion.
      if(recovered&&streams&&!isLib)doc.sourceRecordVersion=Number(fullRecords);
      if(drillMap && obj.drill>0 && (obj.kind==="pad" || obj.kind==="via")){
        const key=/^(pads|vias)6?\/data#(\d+)$/.exec(sourceRecord||"");
        if(key){
          const index=Number(key[2]),owners=drillMap.owners[key[1]],assigned=owners.get(index);
          if(assigned!==undefined){obj.sourceDrillTool=assigned;owners.delete(index);}
          else{
            // Unlisted source holes remain physical NC geometry without a
            // plotted mark. Snapshot their tool to detect later edits.
            const tool={mark:null,diameter:obj.drill,slot:obj.slotLength||0,plated:obj.plated!==false};
            const id=JSON.stringify(tool);
            if(!unlistedDrills.has(id)){unlistedDrills.set(id,drillMap.tools.length);drillMap.tools.push(tool);}
            obj.sourceDrillTool=unlistedDrills.get(id);
            const original=drillMap.tools[obj.sourceDrillTool];original.hits=(original.hits||0)+1;
          }
        }
      }
      // Tracks and arcs of a converted pour (hatched pours, and solid pours of
      // old Altium versions, are drawn with them): a repour replaces them.
      // Altium leaves their own net empty; they carry their pour's, in both encodings.
      const pour=row.polygon!=null&&row.polygon!==noOwner?pours[row.polygon]:null;
      const sourcePour=row.pourId??pour?.id;
      if(net!==noOwner && net>=0)obj.net=nets.get(net)||("Net "+net);
      else obj.net=row.pourNet??pour?.net??"";
      if(sourcePour&&obj.kind==="track")obj.sourcePour=sourcePour;
      const part=partOverride||parts.get(owner);
      const pendingMask=ruleMaskPending.get(obj);
      const trackTarget=target=>{
        if(target&&pendingMask)ruleMaskQueue.push({target,...pendingMask});
        if(target&&obj.kind==="pad"&&obj.w===0&&obj.h===0&&!(obj.drill>0))zeroPads.push({pad:target,part});
        return target;
      };
      if(part){
        // A footprint's primitives and a part's designator and comment strings have no lock of their own.
        if(row.locked&&locks)report("Locks on primitives inside components not kept");
        if(row.union&&unions)report(UNION_NOTE);
        if(obj.sourceTextBox && /^\.(?:designator|comment)$/i.test(obj.text))
          obj.sourceTextBox.text=/^\.designator$/i.test(obj.text)?part.item.ref:part.item.value;
        if(obj.role && obj.size>0 && (drawing && part.item.sourceRecord || preserveText && ascii!=null && !isLib)){
          const visible=obj.role==="comment"?part.showComment:part.showDesignator;
          if(visible || preserveText){
            const rows=!visible?(part.item.hiddenBoardLabels||=[]):drawing?(drawing.annotations[part.item.sourceRecord]||=[]):(part.item.boardLabels||=[]);
            const at=local([obj.x,obj.y],part.item).map(n=>Number(n.toFixed(8)));
            rows.push({field:obj.role==="comment"?"value":"ref",at,angle:obj.angle-part.item.angle,
              size:obj.size,layer:obj.layer,...styleOf(obj),mirrored:!!row.mirrored});
          }
        }
        const target=trackTarget(addToFootprint(part,obj));
        if(obj.role==="designator"&&part.schematicRef&&part.item.ref!==part.schematicRef&&!(instances.get(part.item.altiumSourceId)>1&&channelName(part.item.ref,part.schematicRef)))report("Components with another designator on the board than in the schematic, where the board's is kept");
        return target;
      }
      if(!isLib){
        const item={id:ids?stableId(obj,sourceRecord,row.uid):A.id(),...obj,...(sourceRecord?{sourceRecord}:{}),...(row.locked?{locked:true}:{}),...(row.union?{unionId:unionOf(row.union)}:{})};
        doc.items.push(item);produced(item,ref);return trackTarget(item);
      }
    }
    if(ascii!=null){
      const data=ascii.split(/\r\n|\r|\n/).filter(s=>/(^|\|)\s*RECORD\s*=/i.test(s)).map(asciiProps);
      const indices=fidelity?new Map(data.map((p,i)=>[p,i])):null;
      const at=p=>indices?"ASCII record#"+indices.get(p):null;
      if(!data.some(p=>/^(board|component|library)$/i.test(p.RECORD)))throw Error("Unrecognised ASCII PCB file.");
      // Altium ends every record with a line break; a file cut short ends inside its last one.
      if(!/[\r\n][\s\0]*$/.test(ascii))notes.push("The file does not end with a line break, as a file cut short does. Its last record may be incomplete, and records after it are missing.");
      if(fidelity)ruleRefs=[];
      const ruleLines=asciiRuleRecords(ascii,fidelity && ((line,status)=>{
        const ref="line "+line;
        if(status==="selected")ruleRefs.push(ref);
        else if(status==="mirror")evidence("Compatibility rule mirror",ref,"dropped",null,"The matching DXPRule supplies this rule’s active scope and settings.");
        else evidence("Design rule",ref,"dropped",null,"The rule record has no RULEKIND.");
      }));
      if(ruleLines.length)doc.sourceRules=ruleLines;
      // Net classes, pair classes and pairs (signals.js reads them as tags and signals; altium-rules.js classes()).
      const classLines=isLib?[]:ascii.split(/\r\n|\r|\n/).filter(s=>/(?:^|\|)RECORD=(?:Class|DifferentialPair)(?:\||$)/i.test(s)).map(s=>R.decodeAsciiUtf8Line(s.replace(/^\|/,"")));
      // Designer spreads one board's properties across multiple Board records.
      const boardFields=Object.create(null),isBoardRegion=p=>p.RECORD?.toLowerCase()==="region"&&regionKind(p,null,false)==="layer stack region";
      let flexRows=[];
      for(const p of data)if(p.RECORD?.toLowerCase()==="board")Object.assign(boardFields,p);
      if(boardFields.RECORD){
        setBoardGeometry(doc,boardFields,false,true);
        if(!isLib){readStack(boardFields);mechNames=mechanicalNames(boardFields);
          flexRows=data.filter(isBoardRegion).map(p=>flexRow(p,at(p),()=>asciiRegion(p)));
          if(!readRigidFlex(boardFields,flexRows))flexRows=[];
          const viewed=data.find(p=>p.RECORD?.toLowerCase()==="board"&&p["3DCONFIGURATION"]);
          readStackDetail(boardFields,viewed&&at(viewed));
          classLines.push(...pinPairLines(boardFields));
          if(boardFields["WAFFLE.DRC.BATCHOFF"]!=null||boardFields["WAFFLE.DRC.ONLINEOFF"]!=null){
            const cleanChecks=s=>[...new Set(String(s||"").split(",").map(x=>x.trim()).filter(x=>/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(x)))];
            doc.ruleCheckSelection={batch:cleanChecks(boardFields["WAFFLE.DRC.BATCHOFF"]),online:cleanChecks(boardFields["WAFFLE.DRC.ONLINEOFF"])};
          }
        }
      }
      let compIndex=0,netIndex=0;
      const netRows=data.filter(p=>p.RECORD?.toLowerCase()==="net"),netName=netsApart(netRows.map(p=>p.NAME||""),sharedNet);
      netColors(netRows,netName);
      for(const p of data){
        const t=p.RECORD?.toLowerCase();
        if(t==="component")component(p,compIndex++,null,at(p));
        if(t==="board")evidence?.("Board settings",at(p),"approximated",null,"Board outline, origin and supported stack settings translated.");
        if(t==="library")evidence?.("Library metadata",at(p),"approximated",null,"Library entries are imported separately.");
        if(t==="differentialpair")evidence?.("Differential pair",at(p),isLib?"dropped":"kept",null,isLib?"Class has no editable native membership.":undefined);
        if(t==="class"){
          if(isLib)evidence?.("Class",at(p),"dropped",null,"Class has no editable native membership.");
          else boardClass(doc,p,/^(0|6|10)$/,evidence&&((status,reason)=>evidence("Class",at(p),status,null,reason)),decided("Class",at(p)));
        }
        if(t==="net")evidence?.("Net",at(p),"kept");
        if(t==="net"){nets.set(p.ID!=null?Number(p.ID):netIndex,netName[netIndex]);netIndex++;}
      }
      const asciiZones=new Map(),artworkZones=new Map(),artworkList=[],stored=[],damaged=new Set(),fillSources=fidelity?new Map():null;
      let ordinal=0;
      for(const p of data.filter(p=>p.RECORD?.toLowerCase()==="polygon"&&!isLib)){
        const src=at(p),art=artworkPolygon(p,src,appearance);
        let zone=null;
        if(art){artworkList.push(art);}
        else{
          let lost=0;
          const q=polygon(p,{toLayer:layer,netName:n=>nets.get(n)||"",planes:stack?.planes,unreadable:n=>{lost=n;},report});
          const id=q?(ids?(p.UNIQUEID?ids.durable("polygon",p.UNIQUEID):ids.content("polygon",q)):A.id()):null;
          zone=q?{id,...q,...(unionIndex(p)?{unionId:unionOf(unionIndex(p))}:{})}:null;
          if(zone){doc.items.push(zone);produced(zone,src);pourEvidence(src,zone,lost);}
          else if(/^coverlayoutline$/i.test(p.POLYGONTYPE||""))coverlayDropped(src);
          else{report("Omitted polygon");evidence?.("Polygon pour",src,"dropped",null,"Non-copper or invalid polygon.");}
        }
        const key=p.ID!=null?Number(p.ID):ordinal;
        if(Number.isSafeInteger(key)&&key>=0&&key<noOwner){
          if(asciiZones.has(key)){asciiZones.set(key,null);artworkZones.delete(key);report("Duplicate polygon index");}
          else{asciiZones.set(key,zone);if(art)artworkZones.set(key,art);}
        }
        ordinal++;
      }
      const customPads=new Map();
      for(const p of data){
        const t=p.RECORD?.toLowerCase(),part=t==="paramitem"&&!isLib&&parts.get(+/^Component#(\d+)$/i.exec(p.PRIMITIVEINDEX||"")?.[1]);
        if(part&&p.NAME){
          // A parameter of a component, kept where the binary board's are (componentParameters).
          (part.def.parameters??={})[p.NAME]=p.VALUE??"";
          evidence?.("Component parameter",at(p),"kept");
          continue;
        }
        if(!t||["board","component","net","library","rule","dxprule","class","differentialpair","polygon","componentbody"].includes(t))continue;
        const owned=p.POLYGON!=null&&+p.POLYGON!==noOwner&&+p.POLYGON!==-1;
        const zone=owned?asciiZones.get(+p.POLYGON):null;
        if(["pad","arc","track","fill","text","via","dimension"].includes(t)){
          if(owned&&(!zone||zone.shelved||zone.cutout)){
            report("Omitted primitive with unavailable polygon owner");
            evidence?.(t[0].toUpperCase()+t.slice(1),at(p),"dropped",null,"Polygon owner is unavailable, shelved or a cutout.");
            continue;
          }
          const target=primitive(t[0].toUpperCase()+t.slice(1),at(p),warn=>{
            const row=asciiObject(p,warn,stack,fullRecords);
            if(row){row.uid=p.UNIQUEID;if(zone){row.pourId=zone.id;row.pourNet=zone.net;}}
            return row;
          },null,null);
          if(t==="pad" && target && p["WAFFLE.CUSTOMPAD"]){
            const compId=p.COMPONENT!=null?Number(p.COMPONENT):noOwner;
            customPads.set(p["WAFFLE.CUSTOMPAD"],{pad:target,part:parts.get(compId)||null,
              w:p["WAFFLE.CUSTOMPADW"]!=null?mm(p["WAFFLE.CUSTOMPADW"]):null,
              h:p["WAFFLE.CUSTOMPADH"]!=null?mm(p["WAFFLE.CUSTOMPADH"]):null});
          }
        }
        else if(t==="region"){
          if(flexRows.length&&isBoardRegion(p))continue;
          const l=layer(p.V7_LAYER||p.LAYER),kind=regionKind(p,l,truth(p.KEEPOUT));
          const owner=p.COMPONENT==null||+p.COMPONENT===-1?noOwner:Number(p.COMPONENT);
          const net=p.NET==null||+p.NET===-1?noOwner:Number(p.NET);
          const artwork=owned?artworkZones.get(+p.POLYGON):null;
          const overlay=isArtworkRegion(artwork,kind,l,owner,net,p);
          if(owned&&!overlay&&(!zone||!appearance||!globalThis.WafflePCBPours||kind!=="region"||zone.layer!==l||zone.shelved||zone.cutout||
              zone.powerPlane||zone.fillMode==="hatched"||zone.fillMode==="outline"||owner!==noOwner)){
            if(zone)damaged.add(zone.id);
            report("Omitted unsupported polygon-owned region");
            evidence?.("Stored fill region",at(p),"dropped",null,"Unsupported region or incompatible polygon owner.");
            continue;
          }
          if(!["board cutout","polygon cutout","keepout","region"].includes(kind)){
            report("Omitted region ("+kind+")");evidence?.("Region",at(p),"dropped",null,"Unsupported region "+kind);continue;
          }
          try{
            const g=asciiRegion(p);
            const customEntry=!owned && p["WAFFLE.CUSTOMPAD"] && customPads.get(p["WAFFLE.CUSTOMPAD"]);
            if(customEntry && g.rings?.[0]?.length>=3){
              if(!customEntry.pad.poly){
                const {pad:targetPad,part}=customEntry;
                let pts=g.rings[0];
                if(part)pts=pts.map(q=>local(q,part.item));
                const localPoly=pts.map(q=>A.rotate([q[0]-targetPad.x,q[1]-targetPad.y],-(targetPad.angle||0)));
                targetPad.shape="custom";
                targetPad.poly=localPoly;
                delete targetPad.plotLand;
                delete targetPad.holeOnly;
                if(customEntry.w>0 && customEntry.h>0){targetPad.w=customEntry.w;targetPad.h=customEntry.h;}
                else{
                  const xs=localPoly.map(q=>q[0]),ys=localPoly.map(q=>q[1]);
                  targetPad.w=Math.max(1e-4,Math.max(...xs)-Math.min(...xs));
                  targetPad.h=Math.max(1e-4,Math.max(...ys)-Math.min(...ys));
                }
              }
              evidence?.("Region",at(p),"kept",customEntry.pad);
              continue;
            }
            if(owned&&!overlay){
              const si=Number(p.SUBPOLYINDEX);
              if(!Number.isInteger(si)||si<0)throw Error("Invalid polygon island index.");
              const island=WafflePCBPours.region(g.nativeRings||g.rings,l,zone.net,{polygon:zone.id,subPolygonIndex:si,source:"altium",links:[]},!!g.nativeRings);
              stored.push(island);
              if(fillSources)fillSources.set(island,at(p));
            }else{
              let target;
              if(kind==="board cutout")addBoardCutout(doc,g);
              else target=put({obj:regionItem(kind,l,g,p,report),owner,net,uid:p.UNIQUEID,locked:yes(p.LOCKED),union:unionIndex(p)},null,null,at(p));
              if(overlay)artwork.regions++;
              evidence?.(overlay?"Artwork polygon region":"Region",at(p),"kept",target);
            }
          }catch(error){
            if(owned&&zone)damaged.add(zone.id);
            report("Unreadable "+kind+": "+error.message);
            evidence?.(owned&&!overlay?"Stored fill region":"Region",at(p),"dropped",null,error.message);
          }
        }
        else {report("Omitted "+t);evidence?.("Unsupported PCB record",at(p),"dropped",null,"Unsupported PCB record "+String(p.RECORD).slice(0,60)+".");}
      }
      const complete=stored.filter(r=>!damaged.has(r.polygon));
      if(fillSources)for(const [island,ref] of fillSources){
        const missing=damaged.has(island.polygon);
        evidence("Stored fill region",ref,missing?"dropped":"kept",null,missing?"The polygon has incomplete stored copper.":undefined);
      }
      if(complete.length){
        const d=doc.pcbDrawing||={annotations:{}};d.pours=complete;d.sourceFill=true;
        notes.push(complete.length+(complete.length===1?" stored polygon fill region":" stored polygon fill regions")+" kept as the pours' current copper.");
      }
      finishArtworkZones(artworkList,notes,evidence);
      if(bodyGeometry)componentBodies(doc,parts,null,data,notes,null,evidence);
      if(!isLib)keepClasses(doc,classLines,notes);
    }else if(isLib){
      const inline = [];
      const discovered=[...streams.keys()].filter(p=>/^[^/]+\/parameters$/.test(p)).map(p=>p.split("/")[0]);
      for(const key of streams.keys()){
        const m=/^([^/]+)\/data$/.exec(key);
        if(m && m[1]!=="library" && !discovered.includes(m[1]) && streams.get(key)?.[4]!==124 && streams.has(m[1]+"/header"))discovered.push(m[1]);
      }
      const discoveredSet=new Set(discovered),sectionMap=new Map(),skBytes=streams.get("sectionkeys");
      if(skBytes?.length>=4){
        try{
          const skC={i:4},skN=Math.min(view(skBytes).getUint32(0,true),100000);
          for(let k=0;k<skN&&skC.i<skBytes.length;k++){
            const pat=shortString(block(skBytes,skC)),sec=shortString(block(skBytes,skC));
            if(pat&&sec)sectionMap.set(pat.toLowerCase(),sec.toLowerCase());
          }
        }catch{/* silent: probe (corrupt PcbLib SectionKeys falls back to stream scan) */}
      }
      const roots=[],seenRoots=new Set(),libData=streams.get("library/data");
      if(libData?.length>=8){
        try{
          const ldC={i:0};block(libData,ldC);
          if(ldC.i+4<=libData.length){
            const n=Math.min(view(libData).getUint32(ldC.i,true),100000);ldC.i+=4;
            for(let k=0;k<n&&ldC.i<libData.length;k++){
              const pat=shortString(block(libData,ldC)).toLowerCase(),sec=sectionMap.get(pat)||pat;
              if(discoveredSet.has(sec)&&!seenRoots.has(sec)){seenRoots.add(sec);roots.push(sec);}
            }
          }
        }catch{/* silent: probe (corrupt Library/Data TOC falls back to stream scan) */}
      }
      for(const r of discovered)if(!seenRoots.has(r)){seenRoots.add(r);roots.push(r);}
      const ruleRoot=["rules6","rules"].find(root=>!streams.has(root+"/parameters")&&streams.has(root+"/data"));
      const ruleBytes=ruleRoot&&streams.get(ruleRoot+"/data");
      if(ruleBytes?.length&&globalThis.WaffleAltiumRules){
        try{
          doc.sourceRules=WaffleAltiumRules.binary(ruleBytes);
          if(fidelity)ruleRefs=doc.sourceRules.map((_,i)=>ruleRoot+"/data#"+i);
        }catch(error){
          notes.push("Library design rules could not be read. "+error.message);
          evidence?.("Design rule stream",ruleRoot+"/data","dropped",null,error.message);
        }
      }
      // Streams that hold nothing but identity, or repeat what the footprints' own records say.
      const taken=new Set(["library/models/data","library/modelsnoembed/data","library/componentparamstoc/data","library/layerkindmapping/data","library/padvialibrary/data","library/padvialibrarycache/data","fileversioninfo/data"]);
      for(const root of roots){
        if(root===ruleRoot)continue;
        const bytes=streams.get(root+"/data");
        if(!bytes?.length)continue;
        const c={i:0},fpName=shortString(block(bytes,c));
        if(!fpName || /[\x00-\x1f]/.test(fpName))continue;
        const parameters=records(streams.get(root+"/parameters"))[0]||{};
        const wsRec=records(streams.get(root+"/widestrings"))[0];
        let wideStrings=null;
        if(wsRec){
          wideStrings=new Map();
          for(const [k,v] of Object.entries(wsRec)){
            const m=/^ENCODEDTEXT(\d+)$/.exec(k);
            if(!m)continue;
            const decoded=R.decodeWideText(v);
            if(decoded!=null)wideStrings.set(Number(m[1]),decoded);
          }
          if(!wideStrings.size)wideStrings=null;
        }
        const owner = parameters.ID == null ? parts.size : Number(parameters.ID);
        const part=component({...parameters,PATTERN:R.fullName(parameters.PATTERN||fpName,field(parameters,"DESCRIPTION"))},parts.size,null,root+"/parameters");
        if(parameters.SMARTUNIONSSTORAGE!=null)report("Smart unions of library footprints, which Waffle does not keep");
        // The row of a mask setting is the record's place in the footprint, whatever its kind.
        const maskInfo=root+"/extendedprimitiveinformation/data",masks=primitiveMasks(streams.get(maskInfo),Object.values(MASKED),report,notes);
        for(let index=0;c.i<bytes.length;index++){
          if(bodyGeometry && bytes[c.i]===12){
            const start=c.i++; block(bytes,c);
            inline.push({owner,index,bytes:bytes.subarray(start,c.i)});
          }else {
            const type=bytes[c.i],name=["","Arc","Pad","Via","Track","Text","Fill"][type] || (type===11?"Region":"3D body");
            primitive(name,root+"/data#"+index,warn=>{
              const row=binaryObject(bytes,c,warn,appearance&&textPlacement,false,preserveText,true,wideStrings,{fullRecords,isLib:true});
              masks.take(MASKED[type],index,row?.obj);
              return row;
            },part,null);
          }
        }
        masks.tell(maskInfo,evidence);taken.add(maskInfo);
      }
      if(!library.length)throw Error("No supported footprint streams found in "+name);
      if(inline.length)componentBodies(doc,parts,streams,null,notes,inline,evidence);
      for(const root of roots)for(const leaf of ["data","primitiveguids/data","uniqueidprimitiveinformation/data"])taken.add(root+"/"+leaf);
      for(const [key,bytes] of streams)if(bytes?.length&&(/\/data$/.test(key)||/^[^/]+\/(?:sharedunion|embeddedfonts)$/.test(key))&&key.includes("/")&&key!=="library/data"&&!taken.has(key)){
        const fonts=key==="library/embeddedfonts";
        if(fonts&&!library.some(d=>d.footprint.shapes.some(s=>s.font==="truetype")))continue;
        if(key.endsWith("sharedunion"))report("Unions of footprint primitives, which Waffle does not keep, by footprint");
        else notes.push(fonts?"The fonts embedded in the library are not read. Text in them uses the system font of that name.":"Omitted "+key.replace(/\/data$/,"")+".");
        evidence?.("Compound stream",key,fonts?"approximated":"dropped",null,fonts?"Only the saved outline of a text is used.":"Waffle has no place for this stream.");
      }
      if(libData?.length)libraryLayers(library,parts,records(libData.subarray(0,4+(view(libData).getUint32(0,true)&0xffffff)))[0],notes);
    }else{
      const get=(dir,leaf="data")=>streams.get(dir+"6/"+leaf)||streams.get(dir+"/"+leaf);
      if(!get("board")?.length)throw Error("The Board6 geometry stream is missing from "+name);
      const board=records(get("board"))[0];setBoardGeometry(doc,board,legacyArcPaths);
      readStack(board);mechNames=mechanicalNames(board);
      const regionStream=get("boardregions"),regionPath=streams.has("boardregions6/data")?"boardregions6/data":"boardregions/data";
      const tornRegions=[],regionRows=regionRecords(regionStream,false,()=>{},(i,why)=>tornRegions.push(flexRow({},regionPath+"#"+i,()=>{throw Error(why);}))).rows;
      const flexRead=readRigidFlex(board,[...regionRows.map(r=>
        flexRow(r.p,regionPath+"#"+r.index,()=>regionGeometry(r.bytes,r.start,r.end,r.holes,false))),...tornRegions]);
      if(!isLib){unkeptBoardSettings(board,notes,flexRead);readStackDetail(board,(streams.has("board6/data")?"board6/data":"board/data")+"#0");}
      if(!doc.outline.length)notes.push("No editable board perimeter was present in the Board6 record.");
      const dataPath=key=>streams.has(key+"6/data")?key+"6/data":key+"/data";
      evidence?.("Board settings",dataPath("board")+"#0","approximated",null,"Board geometry, layer stack and supported settings translated.");
      const netRows=eachRecord(get("nets")),plainNets=fullRecords&&netNames(streams,false);
      const names=netNames(streams,!!fullRecords,sharedNet);netColors(netRows,names);
      names.forEach((net,i)=>{
        nets.set(i,net);if(plainNets&&net!==plainNets[i]&&!isLib)doc.sourceRecordVersion=Number(fullRecords);
        evidence?.("Net",dataPath("nets")+"#"+i,"kept");
      });
      if(drillDrawing && board.DRILLSYMBOLASENUM==="0"){
        try{drillMap=drillManager(get("drillmanager"));}catch{ /* Unknown framing keeps the native drill drawing. */ }
      }
      const placed=Array.from(eachRecord(get("components")),(p,i)=>component(p,i,dataPath("components")+"#"+i));
      if(!isLib&&get("primitiveparameters")?.length){
        try{componentParameters(eachRecord(get("primitiveparameters")),placed,report);}
        catch(error){notes.push("Component parameters unavailable. "+error.message);}
      }
      // Polygons6: each copper pour becomes a Waffle polygon pour (outline,
      // net, pour order, island removal, hatch). Its stored Regions6 islands
      // become that pour's current copper (tagged region.polygon), so the board
      // looks as Altium left it and connectivity counts it; the pour engine
      // links each island to the copper it touches when the board is first
      // inspected (WafflePolygonPour.adopt). A repour regenerates the fill.
      const zones=get("polygons")?.length?records(get("polygons")):[];
      const artworkZones=new Map(), coverlays=new Set();
      let converted=0,hatched=0,necks=0;
      if(!isLib)zones.forEach((p,i)=>{
        const src=dataPath("polygons")+"#"+i,art=artworkPolygon(p,src,!!drawing);
        if(art){
          artworkZones.set(i,art);
          return;
        }
        if(/^coverlayoutline$/i.test(p.POLYGONTYPE||"")){
          coverlays.add(i);coverlayDropped(src);
          return;
        }
        let item=null,lost=0;
        try{item=polygon(p,{toLayer:layer,netName:n=>nets.get(n)||"",planes:stack?.planes,binary:true,unreadable:n=>{lost=n;},report});}catch{item=null;}
        if(!item){evidence?.("Polygon pour",src,"dropped",null,"Non-copper or invalid polygon.");return;}
        item={id:ids?stableId(item,src,p.UNIQUEID):A.id(),sourceRecord:src,...item,...(unionIndex(p)?{unionId:unionOf(unionIndex(p))}:{})};pours[i]=item;doc.items.push(item);converted++;
        produced(item,src);pourEvidence(src,item,lost);
        if(item.fillMode==="hatched")hatched++;
        if(/^(true|1)$/i.test(p.REMOVENECKS||""))necks++;
      });
      if(converted){
        notes.push(converted+" polygon pour"+(converted===1?"":"s")+" imported as editable Waffle pours (outline, net, pour order, island removal"+(hatched?", hatch":"")+"). Clearance and connect style come from the design rules.");
        if(necks)notes.push(necks+" pour"+(necks===1?"":"s")+" set Altium's Remove Necks option; a repour removes the necks narrower than its width.");
      }
      const omitted=zones.length-converted-artworkZones.size-coverlays.size;
      if(omitted>0)notes.push(omitted+(omitted===1?" unsupported polygon record":" unsupported polygon records")+" omitted.");
      let letters=null,typefaces,missingFontOutlines=0;
      const letterData=streams.get("lettersgeometry/data");
      if(drawing && textPlacement===2 && letterData?.length){
        try{letters=lettering(letterData);drawing.letterSets=letters.sets;}
        catch(error){notes.push("Saved letter outlines unavailable. "+error.message);}
      }
      // Manual and Rule-mode openings on copper are indexed by the row in Tracks6, Arcs6, Fills6 or the region streams.
      // Zero opens the exact copper. None leaves it covered.
      const masks=primitiveMasks(get("extendedprimitiveinformation"),fullRecords?Object.values(MASKED):["tracks","arcs"],report,notes);
      const wideStrings=fullRecords?WaffleAltiumRecords.wideStrings(streams.get("widestrings6/data")):null;
      const binaryTypes={tracks:4,arcs:1,pads:2,vias:3,fills:6,texts:5};
      for(const [key,type] of Object.entries(binaryTypes)){
        // Only the current text stream uses the Texts6 object layout.
        const bytes=key==="texts"?streams.get("texts6/data"):get(key);
        if(!bytes?.length)continue;
        const keepoutExtension=streams.has(key+"6/data");
        let index=0;
        const c={i:0};while(c.i<bytes.length){
          if(bytes[c.i]!==type)throw Error("Unexpected record in "+key+" at byte "+c.i);
          const src=dataPath(key)+"#"+index;
          const warnings=[];
          const row=binaryObject(bytes,c,evidence?why=>{warnings.push(why);report(why);}:report,appearance&&textPlacement,legacyArcPaths,preserveText,keepoutExtension,wideStrings,{highLayers,fullRecords,stack});
          if(highLayers&&WaffleAltiumRecords.highMechanical(row?.obj.layer))doc.sourceLayerVersion=1;
          const missingBefore=missingFontOutlines;
          if(masks.take(key,index,row?.obj)&&key==="fills")row.recovered=true;
          const group=key==="texts" && row?.obj.font==="truetype" ? letters?.owners.get(index) : null;
          if(group!=null && row.obj.sourceTextBox)row.obj.sourceTextBox.letterSet=group;
          else if(drawing && textPlacement===2 && row?.obj.font==="truetype" && !row.obj.sourceTextBox){
            try{
              if(typefaces===undefined)typefaces=globalThis.WaffleAltiumTypefaces?.open(streams.get("embeddedfonts6/data"),drawing,encodedLetters)||null;
              const text=row.obj.text,part=parts.get(row.owner)?.item;
              const value=part && /^\.(designator|comment)$/i.test(text)?(/^\.designator$/i.test(text)?part.ref:part.value):text;
              const box=typefaces?.(row.obj,value);
              if(box)row.obj.sourceTextBox=box;else missingFontOutlines++;
            }catch{missingFontOutlines++;}
          }
          const target=put(row,null,src);index++;
          if(missingBefore!==missingFontOutlines)warnings.push("Text uses a substitute font.");
          const label={tracks:"Track",arcs:"Arc",pads:"Pad",vias:"Via",fills:"Fill",texts:"Text"}[key];
          evidence?.(label,src,target?(warnings.length?"approximated":"kept"):"dropped",target,warnings.join(". ")||undefined);
        }
      }
      if(missingFontOutlines)notes.push(missingFontOutlines+(missingFontOutlines===1?" older TrueType string has no usable embedded outlines; it uses":" older TrueType strings have no usable embedded outlines; these use")+" the available system font.");
      const mapped=new Set(["board","nets","components",...Object.keys(binaryTypes)]);
      if(wideStrings)mapped.add("widestrings");
      if(flexRead)mapped.add("boardregions");
      if(placed.some(part=>part.def.parameters))mapped.add("primitiveparameters");
      if(bodyGeometry && (streams.get("componentbodies6/data")?.length || streams.get("shapebasedcomponentbodies6/data")?.length)){
        componentBodies(doc,parts,streams,null,notes,null,evidence);
        for(const section of ["componentbodies","shapebasedcomponentbodies","models","modelsnoembed"])mapped.add(section);
      }
      if(drillMap && !drillMap.owners.pads.size && !drillMap.owners.vias.size){
        doc.sourceDrillDrawing={tools:drillMap.tools};mapped.add("drillmanager");
      }else if(drillMap){
        // A stale index invalidates the membership table as a whole.
        for(const obj of doc.items)delete obj.sourceDrillTool;
        for(const def of library)for(const obj of def.footprint?.pads||[])delete obj.sourceDrillTool;
      }
      if(converted)mapped.add("polygons");
      const raw=get("regions"),authored=get("shapebasedregions");
      if(raw?.length||authored?.length){
        const damaged=key=>(i,why)=>evidence?.("Region",dataPath(key)+"#"+i,"dropped",null,why);
        // Regions6 stores the already tessellated result of the last Altium pour.
        const readStoredRegions6=(bytes,zones,nets,toLayer,properties,pours,extended=false)=>{
          const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),regions=[],none=0xffff;
          const dec=new TextDecoder("windows-1252"),yes=s=>/^(true|1)$/i.test(s||"");
          let pos=0,total=0;
          while(pos<bytes.length){
            if(pos+5>bytes.length||bytes[pos]!==11)throw Error("Unsupported Regions6 frame.");
            const length=view.getUint32(pos+1,true)&0xffffff,base=pos+5,end=base+length;
            if(end>bytes.length||length<22)throw Error("Truncated Regions6 record.");
            const poly=view.getUint16(base+5,true),owner=view.getUint16(base+7,true),zone=zones[poly],ly=toLayer(bytes[base]);
            pos=end;total++;
            if(!zone || poly===none || owner!==none || (bytes[base+2]&2) || yes(zone.SHELVED) || yes(zone.KEEPOUT) ||
                zone.HATCHSTYLE?.toLowerCase()!=="solid" || zone.POLYGONTYPE?.toLowerCase()!=="polygon" ||
                toLayer(zone.LAYER)!==ly || !/^(?:Top|Bottom|Inner [1-9]\d?)$/.test(ly))continue;
            const propertyLength=view.getUint32(base+18,true),start=base+22+propertyLength;
            if(start+4>end)throw Error("Truncated Regions6 properties.");
            const p=properties(dec.decode(bytes.subarray(base+22,start)));
            if(p.KIND!=="0" || !/^\d+$/.test(p.SUBPOLYINDEX||"") || yes(p.ISBOARDCUTOUT) || yes(p.ISSHAPEBASED) || toLayer(p.V7_LAYER)!==ly)continue;
            const count=1+view.getUint16(base+14,true),contours=bytes.subarray(start,end);
            const net=zone.NET===undefined?view.getUint16(base+3,true):Number(zone.NET);
            const island=extended?WafflePCBPours.region(regionGeometry(bytes,start,end,count-1,true).rings,ly,nets.get(net))
              :WafflePCBPours.regionFromBytes(contours,count,ly,nets.get(net));
            // links:[] until WafflePolygonPour.adopt() finds the copper the island touches.
            if(pours?.[poly]){island.polygon=pours[poly].id;island.links=[];island.subPolygonIndex=Number(p.SUBPOLYINDEX);}
            regions.push(island);
          }
          return {regions,total};
        };
        const flats=regionRecords(raw,false,report,damaged("regions")),shapes=regionRecords(authored,true,report,damaged("shapebasedregions"));
        const byLayer=new Map(),stored=[],fillSources=[];let free=0,boards=0,cutouts=0,keepouts=0,pairs=0;
        let complete=!!(raw?.length&&!flats.damaged || authored?.length&&!shapes.damaged);
        for(const {flat,shape,byRow} of pairedRegions(flats.rows,shapes.rows,!!fullRecords,report)){
          const r=flat||shape,{p,net,owner,poly}=r;
          if(byRow)doc.sourceRecordVersion=Number(fullRecords);
          if(flat&&shape)pairs++;
          const kind=regionKind(p,r.layer,r.keep);
          // A flat record with its authored contour was once unreadable, so imports name the shape record.
          const shaped=shape&&flat?.authored, refs=[dataPath("regions")+"#"+flat?.index,dataPath("shapebasedregions")+"#"+shape?.index];
          const ref=refs[flat&&!shaped?0:1];
          if(flat&&shape)evidence?.("Region contour",refs[shaped?0:1],"kept",null,"Matched to the stored region from this source record.");
          const artwork=artworkZones.get(poly),overlay=isArtworkRegion(artwork,kind,r.layer,owner,net,p);
          if(coverlays.has(poly)){evidence?.("Coverlay outline",ref,"dropped",null,"The stored face of a coverlay outline.");continue;}
          if(poly!==noOwner&&!overlay){
            if(kind==="region"&&drawing&&zones.length&&globalThis.WafflePCBPours){
              try{
                const {regions}=readStoredRegions6(r.bytes.subarray(r.at,r.end),zones,nets,layer,props,pours,r.extended);
                if(regions.length){fillSources.push(ref);for(const island of regions){island.source="altium";stored.push(island);}continue;}
              }catch(error){complete=false;report("Unreadable stored polygon fill: "+error.message);evidence?.("Stored fill region",ref,"dropped",null,error.message);continue;}
            }
            report("Other polygon-owned regions omitted");evidence?.("Stored fill region",ref,"dropped",null,"Unsupported polygon-owned region.");continue;
          }
          if(!["board cutout","polygon cutout","keepout","region"].includes(kind)){report("Omitted region ("+kind+")");evidence?.("Region",ref,"dropped",null,"Unsupported region "+kind);continue;}
          if(kind==="region"&&(r.layer==="Multi"||/^Layer \d+$/.test(r.layer))){report("Omitted region on "+r.layer);evidence?.("Region",ref,"dropped",null,"Unsupported layer "+r.layer);continue;}
          try{
            // Stored fills and other tessellated artwork keep their native double precision.
            // Authored regions prefer actual arcs. An older file may have only one stream.
            const preferred=shape&&(!flat||shaped||truth(p.ISSHAPEBASED)||shape.curved||kind==="board cutout")?shape:r;
            let g,warning;
            try{g=regionGeometry(preferred.bytes,preferred.start,preferred.end,preferred.holes,preferred.extended);}
            catch(error){
              if(!flat||preferred===flat)throw error;
              g=regionGeometry(flat.bytes,flat.start,flat.end,flat.holes,false);
              warning="Region used its stored tessellation: "+error.message;report(warning);
            }
            if(kind==="board cutout"){addBoardCutout(doc,g);boards++;evidence?.("Region",ref,warning?"approximated":"kept",null,warning);continue;}
            if(p["WAFFLE.CUSTOMPAD"] && p["WAFFLE.CUSTOMPADINDEX"]!=null && owner!==noOwner){
              const ownerPart=parts.get(owner),targetPad=ownerPart?.def?.footprint?.pads?.[Number(p["WAFFLE.CUSTOMPADINDEX"])];
              if(targetPad && g.rings?.[0]?.length>=3){
                if(!targetPad.poly){
                  const pts=g.rings[0].map(q=>local(q,ownerPart.item));
                  const localPoly=pts.map(q=>A.rotate([q[0]-targetPad.x,q[1]-targetPad.y],-(targetPad.angle||0)));
                  targetPad.shape="custom";targetPad.poly=localPoly;
                  delete targetPad.plotLand;delete targetPad.holeOnly;
                  const cw=p["WAFFLE.CUSTOMPADW"]!=null?mm(p["WAFFLE.CUSTOMPADW"]):null;
                  const ch=p["WAFFLE.CUSTOMPADH"]!=null?mm(p["WAFFLE.CUSTOMPADH"]):null;
                  if(cw>0 && ch>0){targetPad.w=cw;targetPad.h=ch;}
                  else{
                    const xs=localPoly.map(q=>q[0]),ys=localPoly.map(q=>q[1]);
                    targetPad.w=Math.max(1e-4,Math.max(...xs)-Math.min(...xs));
                    targetPad.h=Math.max(1e-4,Math.max(...ys)-Math.min(...ys));
                  }
                }
                evidence?.("Region",ref,warning?"approximated":"kept",targetPad,warning);
                continue;
              }
            }
            const obj=regionItem(kind,r.layer,g,p,report),masked=kind==="region"&&masks.take("regions",(shape||flat).index,obj);
            const target=put({obj,owner,net,recovered:masked,locked:r.locked,union:unionIndex(p)},null,ref);
            // Altium marks its teardrops by bit 4 of the header's second byte. The file does not name their tracks, so
            // they only join the teardrop groups (teardrops.js isTeardrop): they are not checked against a track, nor
            // made again after an edit, as Waffle's own (teardrop: true) are. The place makes each its own group.
            if(r.teardrop&&owner===noOwner&&kind==="region"&&target)target.groupId="teardrop:"+target.layer+"@"+target.points[0].map(x=>x.toFixed(4)).join(",");
            evidence?.(overlay?"Artwork polygon region":"Region",ref,warning?"approximated":"kept",target,warning);
            if(kind==="polygon cutout")cutouts++;
            else if(kind==="keepout")keepouts++;
            else if(overlay)artwork.regions++;
            else {free++;byLayer.set(r.layer,(byLayer.get(r.layer)||0)+1);}
          }catch(error){report("Unreadable "+kind+": "+error.message);evidence?.("Region",ref,"dropped",null,error.message);}
        }
        for(const ref of fillSources)evidence?.("Stored fill region",ref,complete?"kept":"dropped",null,complete?undefined:"Incomplete stored copper was discarded.");
        if(stored.length&&complete){
          drawing.pours=stored;mapped.add("polygons");
          const tagged=stored.filter(r=>r.polygon!=null).length;
          if(tagged)drawing.sourceFill=true;
          notes.push(stored.length+(stored.length===1?" stored polygon fill region":" stored polygon fill regions")+" kept as the pours' current copper"+(tagged<stored.length?" ("+(stored.length-tagged)+" read-only)":"")+(stored.length===1?". It counts for connectivity until a repour regenerates it.":". They count for connectivity until a repour regenerates them."));
        }
        if(free)notes.push(free+(free===1?" free region imported as a filled shape":" free regions imported as filled shapes")+" ("+[...byLayer].map(([l,n])=>l+" "+n).join(", ")+").");
        if(boards)notes.push(boards+" board cutout"+(boards===1?"":"s")+" imported.");
        if(cutouts)notes.push(cutouts+(cutouts===1?" polygon cutout":" polygon cutouts")+" imported.");
        if(keepouts)notes.push(keepouts+(keepouts===1?" keepout region":" keepout regions")+" imported.");
        if(pairs)notes.push(pairs+(pairs===1?" paired region record reconciled with its shape-based contour.":" paired region records reconciled with their shape-based contours."));
        if(raw?.length)mapped.add("regions");
        if(authored?.length)mapped.add("shapebasedregions");
      }
      if(finishArtworkZones(artworkZones.values(),notes,evidence))mapped.add("polygons");
      const ruleData=streams.get("rules6/data");
      if(ruleData?.length && globalThis.WaffleAltiumRules){
        try{
          const kinds=[];
          doc.sourceRules=WaffleAltiumRules.binary(ruleData,kinds);mapped.add("rules");
          if(fidelity)ruleRefs=doc.sourceRules.map((_,i)=>"rules6/data#"+i);
          const checkStream="design rule checker options6/data", options=streams.get(checkStream);
          if(options?.length){
            const decoded=WaffleAltiumRules.checkOptions(options,kinds,doc.sourceRules);
            if(decoded){doc.sourceRuleChecks=decoded;mapped.add("design rule checker options");}
            else notes.push("Altium batch and online check selections could not be read. Waffle uses its existing check settings.");
            evidence?.("Rule check settings",checkStream,decoded?"approximated":"dropped",null,decoded
              ?"Batch and online selections are projected for native checks. Additional report settings remain in the original document."
              :"The source check settings do not reliably identify a batch and online selection.");
          }
        }catch(error){
          notes.push("Rule records could not be read: "+error.message);
          evidence?.("Design rule stream","rules6/data","dropped",null,error.message);
        }
      }
      // Net classes (Classes6 KIND 0), pair classes (KIND 6), xSignal classes (SignalClasses KIND 10), pairs
      // (DifferentialPairs6) and xSignals (Board6 PINPAIR*) as text records (doc.sourceClasses);
      // docs/design/altium-pairs-xsignals-format.md. A non-empty PinPairsSection (unseen so far) is reported.
      const classLines=pinPairLines(board);let otherClasses=0;
      for(const {stream,record,kinds} of [{stream:"classes6/data",record:"Class",kinds:/^(0|6)$/},{stream:"signalclasses/data",record:"Class",kinds:/^10$/},{stream:"differentialpairs6/data",record:"DifferentialPair",kinds:null}]){
        const bytes=streams.get(stream);if(!bytes?.length)continue;
        try{
          const c={i:0};let index=0;
          while(c.i<bytes.length){const src=stream+"#"+index++;const b=block(bytes,c);if(!b.length)continue;
            const line=WaffleAltiumRecords.textLine(b,true);
            const p=props(line);
            // Every class record stays as source data, so rule conversion can tell a class that exists (a
            // superclass, or a pad, layer or polygon class with no native model yet) from one that matches nothing.
            if(kinds){
              if(!truth(p.SUPERCLASS)&&!kinds.test(p.KIND||"")&&p.KIND!=="1")otherClasses++;
              if(!isLib)boardClass(doc,p,kinds,evidence&&((status,reason)=>evidence("Class",src,status,null,reason)),decided("Class",src));
            }else evidence?.("Differential pair",src,"kept");
            classLines.push("RECORD="+record+"|"+line.replace(/(?:^|\|)RECORD=[^|]*/i,"").replace(/^\|/,""));
          }
          mapped.add(stream.replace(/6?\/data$/,""));
        }catch(error){notes.push("Class records could not be read: "+error.message);}
      }
      if(!isLib)keepClasses(doc,classLines,notes);
      if(otherClasses)notes.push("Omitted "+otherClasses+(otherClasses===1?" other class":" other classes")+" (pad, layer, polygon, from-to).");
      if(streams.get("pinpairssection/data")?.length)notes.push("PinPairsSection records were not read (their layout is not known); xSignals come from the board record.");
      mapped.add("pinpairssection");
      if(!isLib&&smartUnions&&streams.get("smartunions/data")?.length){
        try{
          const namesMap=readUnionNames(streams.get("unionnames/data"));
          const su=parseSmartUnions(doc,streams,namesMap,unionOf,ids,notes,evidence);
          if(su.meanders.length){
            (doc.lengthTuning||={version:1,groups:[],targets:{}}).meanders=su.meanders;
            doc.sourceMeanderVersion=1;
            notes.push(su.meanders.length+" parametric meander"+(su.meanders.length===1?"":"s")+" imported from Altium SmartUnions.");
            if(namesMap.size&&[...namesMap.keys()].every(idx=>su.usedUnions.has(idx)))mapped.add("unionnames");
          }
          if(su.other)notes.push("Omitted "+su.other+(su.other===1?" unsupported SmartUnion record.":" unsupported SmartUnion records."));
          mapped.add("smartunions");
        }catch(error){notes.push("SmartUnion records could not be read: "+error.message);}
      }
      masks.tell(dataPath("extendedprimitiveinformation"),evidence);mapped.add("extendedprimitiveinformation");
      for(const [key,bytes] of streams.entries()){
        if(!bytes?.length)continue;
        const m=/^([^/]+)\/data$/.exec(key);if(!m)continue;
        const section=m[1].replace(/6$/,"");
        if(mapped.has(section))continue;
        const header=streams.get(m[1]+"/header");
        const count=header?.length===4?view(header).getUint32(0,true):null;
        if(count!==0){
          notes.push("Omitted "+m[1]+(count!=null?" ("+count+")":"")+".");
          // Unknown framing cannot prove what an untrusted count word claims. Preserve every byte
          // and identify the actual opaque stream instead of manufacturing per-record references.
          const partial=["lettersgeometry","embeddedfonts","extendedprimitiveinformation","primitiveguids","uniqueidprimitiveinformation"].includes(section);
          evidence?.("Compound stream",key,partial?"approximated":"dropped",null,
            partial?"Only supported appearance or identity fields are projected.":"Untranslated stream retained in original input"+(count!=null?" (declared count "+count+")":"")+".");
        }
      }
    }
    if(doc.sourceRules?.length){
      if(isLib){
        for(const [i,line] of doc.sourceRules.entries()){
          const prefix="Library "+name+" · Design rule retained with the library. No board scope is defined.";
          if(fidelity)(libraryRules ||= []).push({note:notes.length,source:ruleRefs[i],prefix,text:line});
          notes.push(prefix+" "+line);
          evidence?.("Design rule",ruleRefs?.[i],"dropped",null,"A standalone footprint library has no board scope. The selected source retains the rule.");
        }
      }else{
        edgeClearance(doc,doc.sourceRules);
      }
    }
    applyRuleMasks(ruleMaskQueue,doc.sourceRules);
    if(!isLib)planeSettings(doc,notes,stack?.pullback);
    if(stack){
      const keys={...stack.keys,...stack.planes};
      for(const [plane,physical] of Object.entries(stack.planes))keys["Layer "+(38+Number(plane.slice(5)))]=physical;
      renumber(doc,library,keys,new Set(Object.keys(keys).filter(k=>/^PLANE|^Layer /.test(k))));
      if(Object.keys(stack.keys).length)notes.push("Mid layers were renumbered to their stack order: "+Object.entries(stack.keys).map(([a,b])=>a+" → "+b).join(", ")+".");
    }
    if(zeroPads.length){
      const G=globalThis.WaffleGeometry;
      const onOrIn=(pt,ring)=>{
        if(!ring||ring.length<3)return false;
        if(G?.inRing?.(pt,ring))return true;
        for(let i=0;i<ring.length;i++)if(A.nearSegment(pt,ring[i],ring[(i+1)%ring.length])<=1e-3)return true;
        return false;
      };
      const pending=zeroPads.filter(({pad})=>pad.w===0&&pad.h===0&&!(pad.drill>0));
      const claimCount=new Map();
      const matches=pending.map(({pad,part})=>{
        const shapes=part?part.def.footprint.shapes:doc.items;
        const padNet=part?(part.item.pinNets?.[pad.number]??pad.net??""):(pad.net||"");
        const hits=shapes.filter(s=>s.fill&&!s.keepout&&!s.cutout&&!s.planeVoid&&!/^PLANE\d+$/i.test(String(s.layer))&&
          s.layer===pad.layer&&Array.isArray(s.points)&&s.points.length>=3&&
          (s.kind==="path"||s.kind==="graphic")&&!(s.net&&s.net!==padNet)&&onOrIn([pad.x,pad.y],s.points));
        for(const s of hits)claimCount.set(s,(claimCount.get(s)||0)+1);
        return {pad,part,shapes,hits};
      });
      for(const {pad,shapes,hits} of matches){
        const s=hits.length===1&&claimCount.get(hits[0])===1&&!(hits[0].regionShape?.cutouts?.length)&&!(hits[0].regionShape?.contour?.some(e=>e.kind==="arc"))?hits[0]:null;
        if(s){
          let pts=s.points;
          if(pts.length>3&&A.same(pts[0],pts.at(-1)))pts=pts.slice(0,-1);
          const localPoly=pts.map(q=>A.rotate([q[0]-pad.x,q[1]-pad.y],-(pad.angle||0)));
          const xs=localPoly.map(q=>q[0]),ys=localPoly.map(q=>q[1]);
          pad.shape="custom";pad.poly=localPoly;
          pad.w=Math.max(1e-4,Math.max(...xs)-Math.min(...xs));
          pad.h=Math.max(1e-4,Math.max(...ys)-Math.min(...ys));
          if(Number.isFinite(s.maskExpansion)&&pad.maskExpansion==null)pad.maskExpansion=s.maskExpansion;
          if(Number.isFinite(s.pasteExpansion)&&pad.pasteExpansion==null)pad.pasteExpansion=s.pasteExpansion;
          if(pad.maskExpansion==null&&shapes.some(o=>o.fill&&o.layer===pad.layer+" mask"&&onOrIn([pad.x,pad.y],o.points)))pad.tent={top:true,bottom:true};
          if(pad.pasteExpansion==null&&shapes.some(o=>o.fill&&o.layer===pad.layer+" paste"&&onOrIn([pad.x,pad.y],o.points)))pad.noPaste=true;
          const idx=shapes.indexOf(s);if(idx>=0)shapes.splice(idx,1);
        }else{
          pad.w=.001;pad.h=.001;pad.shape="round";pad.tent={top:true,bottom:true};pad.noPaste=true;
        }
      }
    }
    if(!isLib){layerNames(doc,library,mechNames,notes);highMechanical(doc,library,mechNames,notes);}
    if(!isLib&&doc.lengthTuning?.meanders?.length){
      const byId=new Map(doc.items.map(i=>[i.id,i]));
      for(const def of doc.lengthTuning.meanders){
        const members=(def.source?.itemIds||[]).map(id=>byId.get(id)).filter(Boolean);
        const lyr=members.find(m=>m.layer)?.layer;
        if(lyr)def.layer=lyr;
        def.source.itemHash=hashSmartItems(members);
      }
    }
    // Cutouts are read after the board record, so the regions are fitted once they are all there.
    if(!isLib && doc.stackup?.substacks?.length===1 && doc.stackup.substacks[0].id==="one" && !doc.stackup.regions?.length){
      if(doc.outline?.length>=3){
        doc.stackup.regions=[{id:"board",name:"Board",stack:"one",points:doc.outline.map(pt=>[pt[0],pt[1]])}];
      }else{
        notes.push("Single-layer stackup imported without a board perimeter; add a board outline to bind the 1-layer region.");
      }
    }
    if(doc.sourceFlexVersion)notes.push(...globalThis.WaffleAltiumStackup.fitRegions(doc));
    // An Altium hatch can be stored entirely as source-owned tracks and arcs.
    if(!isLib&&appearance&&globalThis.WafflePCBPours&&doc.items.some(i=>i.sourcePour!=null)){
      (doc.pcbDrawing||={annotations:{}}).sourceFill=true;
    }
    if(doc.pcbDrawing?.pours||doc.pcbDrawing?.sourceFill)WafflePCBPours.storeSignature(doc,new Map(library.map(d=>[d.id,d])));
    if(isLib){
      const assets = new Map((doc.bodyModels || []).map(a => [a.id, a]));
      for(const {item, def} of parts.values()){
        def.prefix="U";
        if(!item.bodies3d?.length)continue;
        const fp=def.footprint;
        fp.bodyModelVersion=1; fp.bodies3d=item.bodies3d;
        // A saved or copied footprint carries just its own usable assets. Repeated
        // placements share the definition; a GUID alias also needs its canonical bytes.
        const used=new Set();
        for(const body of fp.bodies3d){
          const asset=assets.get(body.modelId);
          if(asset){if(asset.assetId)used.add(assets.get(asset.assetId));used.add(asset);}
        }
        if(used.size)fp.bodyModels=[...used];
      }
    }
    // A board with source locks is stamped, so that unlocking one later is a change from the source.
    // An import made before locks were read has no stamp and no locks; its Altium copy re-reads the
    // source the same way (source-copy.js passes locks: false).
    if(!locks)for(const i of doc.items)delete i.locked;
    else if(!isLib&&(streams||doc.items.some(i=>i.locked===true)))doc.sourceLockVersion=1;
    // Unions, the same way: a board with source unions is stamped, so that breaking or changing one later is a
    // change from the source; an import made before unions were read has neither (source-copy.js passes unions: false).
    if(!unions){for(const i of doc.items)delete i.unionId;counts.delete(UNION_NOTE);}
    else if(!isLib&&doc.items.some(i=>i.unionId!=null))doc.sourceUnionVersion=1;
    for(const [label,n] of counts)notes.push(label+" ("+n+").");
    notes.push((doc.bodyModelVersion ? "PCB import includes 3D bodies. " : "PCB import projects 2D geometry. ") + "Layer-specific pad stacks, pours and manufacturing settings require review in the source design.");
    doc.notes=notes.slice();
    return {documents:isLib?[]:[doc],library,notes,placedFrom:[...placedFrom],...(ruleRefs ? {ruleRefs} : {}),...(libraryRules ? {libraryRules} : {})};
  }
  // Two net records are two nets, also where their stored names read the same: the second is "NAME (2)", or the next
  // number that no net of the board has as its own name, as classes and rules name a net by that. names: "" for a
  // record without one.
  function netsApart(names,shared){
    const taken=new Set(names),first=new Set(),numbers=new Map();
    return names.map((name,i)=>{
      if(name&&!first.has(name)){first.add(name);return name;}
      const base=name||"Net "+i;
      let own=base,n=numbers.get(base)||1;
      while(taken.has(own))own=base+" ("+(++n)+")";
      numbers.set(base,n);taken.add(own);
      if(own!==base)shared?.();
      return own;
    });
  }
  // The net of each net record. exact: as an import with fullRecords names them.
  function netNames(streams,exact=true,shared=undefined){
    const rows=Array.from(eachRecord(streams.get("nets6/data")||streams.get("nets/data")));
    return exact?netsApart(rows.map(p=>field(p,"NAME")||""),shared):rows.map((p,i)=>p.NAME||"Net "+i);
  }
  // The Regions6 and ShapeBasedRegions6 records that hold one region, paired as read() pairs them:
  // [{flat, shape}] of record indexes (either may be missing). Null when either stream is damaged. fullRecords: as the
  // import that is asked about was read.
  function regionTwins(streams,fullRecords=recordVersion){
    const get=key=>streams.get(key+"6/data")||streams.get(key+"/data");
    const flats=regionRecords(get("regions"),false,()=>{}),shapes=regionRecords(get("shapebasedregions"),true,()=>{});
    if(flats.damaged||shapes.damaged)return null;
    return pairedRegions(flats.rows,shapes.rows,!!fullRecords,()=>{}).map(({flat,shape})=>({flat:flat?.index,shape:shape?.index}));
  }
  return {read:(...args)=>{try{return read(...args);}finally{detailed=true;}},recordVersion,asciiRuleRecords,netNames,primitiveLocked,regionTwins,polygon,outline,regionGeometry,drillPlots,gerberPlots,addProfileJobs};
})();
