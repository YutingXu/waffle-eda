"use strict";
if (!globalThis.WaffleRules && typeof require === "function") require("./rules.js");
// Altium design rules as Waffle rules: a board's retained source records (doc.sourceRules, one rule line each) read into the
// rule engine's own rules, with a report of what is supported, partly supported or kept as source only.
// The rule engine is rules.js (WaffleRules), which loads first; altium-rules.js reads the records' text and board limits
// without it. Import (import-rules.js), the Altium exporter and the Rules editor's Altium Source Rules load this file.
//   fromAltium(line, board?)                  -> {rule} or {rule: null, reason}
//   sourceReport(lines, board?, unit?)        -> [{record, name, status: "supported" | "partial" | "source-only", reason, …}]
//   replaceWithSource(set, lines, board?, adopted?) -> {set, origins, above, report, converted, total, types, defaults, fallback?: the rule for what no converted Clearance rule holds}
//   withoutDefaults(selection, defaults) -> doc.ruleCheckSelection with those checks off for what only Waffle's default rules of the kind govern; defaultsNote(defaults, unit?) -> what the user is told
//   followRenamedLayers(records, lines, board, rules, layerName) -> the board to read records with after a layer got another name
//   sourceCheckSelection(board), sourceConversions(lines, board), sourceLayerOf(board), sourceOrigin(board, record, rule, above?), sourceOrigins(board, what replaceWithSource gave), adoptSourcePours(doc, project, defs, commit, options)
globalThis.WaffleAltiumRuleConversion = (() => {
  const {MAX_LENGTH, TO_MM, MIL, ORDER, TOPOLOGY, types: TYPES, clearanceKey: clearKey, layerValueKey, own, make, checkRule, stockRule, leastClearance, looseObjects, looseText, WHILE_DEFAULT} = globalThis.WaffleRules;

  const U = globalThis.Waffle.units;
  // One text of several, where there are: each may be parts with lengths (Waffle.units).
  const joined = (list, by = " ") => list.filter(Boolean).flatMap((x, i) => i ? [by, x] : [x]);

  // ---------------------------------------------------------------- Altium source records
  function altiumLength(text,signed,upper=MAX_LENGTH){
    const m=/^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(mm|mil|inch|in|um|µm)\s*$/i.exec(text||"");
    if(!m)return null;
    const n=Math.round(Number(m[1])*TO_MM[m[2].toLowerCase()]*1e6)/1e6;
    return signed?(Math.abs(n)<=100?n:null):(n>=0&&n<=upper?n:null);
  }
  function altiumLayer(text){
    const s=String(text).toUpperCase().replace(/[\s_-]/g,"");
    const m=/^(?:MIDLAYER|MID|INNER)(\d+)$/.exec(s);if(m&&+m[1]>=1&&+m[1]<=30)return "Inner "+(+m[1]);
    return {TOP:"Top",TOPLAYER:"Top",BOTTOM:"Bottom",BOTTOMLAYER:"Bottom",TOPOVERLAY:"Silk",BOTTOMOVERLAY:"Bottom silk",TOPSOLDER:"Top mask",
      BOTTOMSOLDER:"Bottom mask",TOPPASTE:"Top paste",BOTTOMPASTE:"Bottom paste",MULTILAYER:"Multi"}[s]||null;
  }
  function sourceLayerMap(board){
    if(board?.stackup?.source!=="Altium")return board?.sourceRuleLayers ?? null;
    const layers=board.stackup.layers||[],signalKeys=new Set(layers.filter(l=>l.type==="Signal").map(l=>l.key));
    const map={};
    for(const l of layers)if(l.type==="Plane"&&l.key)map[l.key]=null;
    if(signalKeys.has("Top")&&signalKeys.has("Bottom"))for(let i=1;i<=30;i++){
      const key="Inner "+i;
      if(!signalKeys.has(key))map[key]=null;
    }
    if(board.sourceRuleLayers)return {...map,...board.sourceRuleLayers};
    // Earlier imports retained reordered signal IDs in this diagnostic and the actual layer stack.
    const prefix="Mid layers were renumbered to their stack order: ";
    const note=board.notes?.find(n=>typeof n==="string"&&n.startsWith(prefix));
    if(note){
      const moves=note.slice(prefix.length).replace(/\.$/,"").split(", ").map(s=>/^(Inner [1-9]\d?) → (Inner [1-9]\d?)$/.exec(s));
      if(moves.every(Boolean)){
        for(const [,from,to] of moves)map[to]=null;
        for(const [,from,to] of moves)map[from]=to;
      }
    }
    return map;
  }
  function sourceLayer(text,map){
    const key=altiumLayer(text);
    return key&&map&&own(map,key)?map[key]:key;
  }
  // The Waffle layer a board's source rule records mean by an Altium layer name (MIDLAYER2, MID LAYER 2), or
  // null for none of its signal layers: the Altium exporter renames a retained record's per-layer fields with it.
  const sourceLayerOf=board=>{const map=sourceLayerMap(board);return text=>sourceLayer(text,map);};
  // The layer an Altium scope names: by Altium's own name for it, or by the name the stack-up gives it. Null when two
  // layers answer to the name.
  function scopeLayer(board,layerMap){
    const named=new Map();
    if(board?.stackup?.source==="Altium")for(const l of board.stackup.layers||[])if(l.key&&["Signal","Plane"].includes(l.type)){
      const name=String(l.name||"").trim().toLowerCase();
      if(name)named.set(name,named.has(name)?null:l.key);
    }
    return text=>{
      const name=text.trim().toLowerCase(),key=sourceLayer(text,layerMap);
      return !named.has(name)||key===named.get(name)?key:key?null:named.get(name);
    };
  }
  function altiumScope(expr,layerOf){
    // @ts-ignore CommonJS entry point. Browser and worker loaders declare the translator.
    if (!globalThis.WaffleQueryExchange && typeof module!=="undefined" && typeof require==="function") require("../query/query-exchange.js");
    return globalThis.WaffleQueryExchange?.fromAltium(expr,{layer:layerOf,standardLayer:name=>!!altiumLayer(name)}) ||
      {ok:false,diagnostics:[{code:"query-reader-unavailable",message:"The Altium scope translator is unavailable.",span:[0,String(expr).length]}]};
  }
  // The parts of a scope joined by And, or the scope itself where it has another operator outside brackets.
  function andParts(expr){
    const text=expr.trim(),parts=[];let depth=0,quoted=false,from=0,wrapped=text[0]==="(";
    for(let i=0;i<text.length;i++){
      const c=text[i];
      if(c==="'")quoted=!quoted;
      if(quoted)continue;
      if(c==="(")depth++;
      else if(c===")"){if(--depth===0&&i<text.length-1)wrapped=false;}
      else if(!depth&&!/[\w']/.test(text[i-1]||" ")){
        const word=/^(and|or|xor|&&|\|\|)(?!\w)/i.exec(text.slice(i,i+4))?.[1].toLowerCase();
        if(!word)continue;
        if(word!=="and"&&word!=="&&")return [text];
        parts.push(text.slice(from,i));from=i+=word.length;i--;
      }
    }
    if(depth||quoted)return [text];
    if(!parts.length)return wrapped?andParts(text.slice(1,-1)):[text];
    return [...parts,text.slice(from)].flatMap(andParts);
  }
  // A scope that holds all a source scope can: its readable parts, or all objects. A room or a distance is no such part.
  function readableScope(expr,layerOf){
    const read=text=>{const r=altiumScope(text,layerOf);return r.ok&&!/\b(?:in room|near) /.test(r.scope.source)?r.scope:null;};
    const parts=andParts(expr).filter(read);
    return parts.length&&read(parts.map(p=>"("+p.trim()+")").join(" And "))||globalThis.WaffleDesignQueryRecord.selector("all");
  }
  const sourceSelector=scope=>globalThis.WaffleDesignQueryRecord?.toSelector(scope);
  const FROM_ALTIUM={
    clearance:{gap:"GAP"},width:{min:"MINLIMIT",preferred:["PREFEREDWIDTH","PREFERREDWIDTH"],max:"MAXLIMIT"},
    viaStyle:{diameterMin:"MINWIDTH",diameterPreferred:"WIDTH",diameterMax:"MAXWIDTH",holeMin:"MINHOLEWIDTH",holePreferred:"HOLEWIDTH",holeMax:"MAXHOLEWIDTH"},
    // Designer 26 writes the gap as MINLIMIT / MOSTFREQGAP / MAXLIMIT and the width per layer (TOPLAYER_MINWIDTH,
    // ...; docs/design/altium-pairs-xsignals-format.md); older records MINWIDTH / MINGAP.
    diffPairsRouting:{widthMin:["MINWIDTH","TOPLAYER_MINWIDTH"],widthPreferred:["PREFEREDWIDTH","PREFERREDWIDTH","TOPLAYER_PREFWIDTH"],widthMax:["MAXWIDTH","TOPLAYER_MAXWIDTH"],gapMin:["MINGAP","MINLIMIT"],gapPreferred:["PREFEREDGAP","PREFERREDGAP","MOSTFREQGAP"],gapMax:["MAXGAP","MAXLIMIT"],maxUncoupled:"MAXUNCOUPLEDLENGTH"},
    routingCorners:{setbackMin:"MINSETBACK",setbackMax:"MAXSETBACK"},
    solderMask:{expansion:"EXPANSION"},pasteMask:{expansion:"EXPANSION"},annularRing:{min:"MINIMUMRING"},holeSize:{min:"MINLIMIT",max:"MAXLIMIT"},
    fabricationTestpoint:{minSize:"MINSIZE",preferredSize:"PREFEREDSIZE",maxSize:"MAXSIZE",minHole:"MINHOLESIZE",preferredHole:"PREFEREDHOLESIZE",maxHole:"MAXHOLESIZE"},
    polygonConnect:{},boardOutlineClearance:{gap:["GENERICCLEARANCE","GAP"]},componentHeight:{min:"MINHEIGHT",preferred:"PREFHEIGHT",max:"MAXHEIGHT"},
    componentClearance:{gap:"GAP",vertical:"VERTICALGAP"},holeToHole:{gap:"GAP"},silkToMask:{gap:["MINSILKSCREENTOMASKGAP","GAP"]},silkToSilk:{gap:["SILKTOSILKCLEARANCE","GAP"]},length:{min:"MINLIMIT",max:"MAXLIMIT"},matchedLengths:{tolerance:"TOLERANCE"}
  };
  const sourceOnly={
    assemblytestpoint:"Assembly probe size, grid and access require an assembly testpoint rule.",
    assemblytestpointusage:"Assembly probe assignments require a testpoint usage rule.",
    fabricationtestpointusage:"Fabrication probe assignments require a testpoint usage rule.",
    planeconnect:"This governs connections on internal power planes. Supported global styles can be applied to the imported plane geometry. Other scope or connection settings remain in this record.",
    planeclearance:"This is an internal power-plane gap. A supported global gap can be applied to the imported plane geometry. It is not a positive-copper clearance rule.",
    minimumsoldermasksliver:"The fabrication preset checks mask webs. It cannot enforce this board rule on every mask opening.",
    netantennae:"The Altium rule is retained for reference. PCB editor DRC shows a separate warning for open track ends. Run the rule in Altium to check its source scope, stub-length tolerance, and via-terminated stubs.",
    silktoboardregionclearance:"The native outline check covers copper. This rule checks legends against board regions.",
    roomdefinition:"Altium room membership and placement constraints have no equivalent rule-book entry.",
    fanoutcontrol:"Altium package predicates, BGA direction and via-grid settings cannot be enforced together by the native fanout tool."
  };
  const notMapped=reason=>({rule:null,reason});
  const altiumBool=v=>/^(?:true|t|1)$/i.test(v)?true:/^(?:false|f|0)$/i.test(v)?false:null;
  // The hole and land of a via template by its name, how far the name rounds them (mm) and the unit read, or null. A rule
  // record holds no sizes. Altium's own names count hundredths of a millimetre (v41h20m0mx0); authored ones read hole/land,
  // each or both with a unit. Without one only whole numbers that are usual sizes in mil are read: 4/10.
  function templateSize(name){
    const auto=/^\s*v(\d{1,4})h(\d{1,4})m\d/i.exec(name||""),stated=!auto&&/^\s*(\d+(?:\.\d+)?)\s*(um?|µm?|mm|mils?)?\s*\/\s*(\d+(?:\.\d+)?)\s*(um?|µm?|mm|mils?)?(?![\d.a-z]|\s*\/)/i.exec(name||"");
    if(!auto&&!stated)return null;
    const [,hole_,first,land_,last]=stated||[];
    if(stated&&!last&&(first||!/^\d+$/.test(hole_)||!/^\d+$/.test(land_)||Number(hole_)<3||Number(hole_)>=50||Number(land_)>200))return null;
    const unit=u=>/^mm/i.test(u)?["mm",1]:/^[uµ]/i.test(u)?["µm",.001]:["mil",MIL],v=(n,u)=>+(Number(n)*unit(u)[1]).toFixed(6);
    const [hole,diameter]=auto?[Number(auto[2])/100,Number(auto[1])/100]:[v(hole_,first||last||"mil"),v(land_,last||"mil")];
    const units=auto?"hundredths of a millimetre":[...new Set([first||last||"mil",last||"mil"].map(u=>unit(u)[0]))].join(" and ");
    return hole>0&&diameter>hole?{hole,diameter,within:auto?.005:.0005,units}:null;
  }
  function connectFields(p,prefix){
    const style={direct:"direct",relief:"relief",noconnect:"none",none:"none"}[String(p[prefix+"CONNECTSTYLE"]||"").toLowerCase()];
    // A direct connection has no relief, and some records then leave its fields out.
    if(style==="direct"&&["POLYGONRELIEFANGLE","RELIEFANGLE","RELIEFENTRIES","RELIEFCONDUCTORWIDTH","AIRGAPWIDTH"].every(k=>p[prefix+k]==null)){
      const {angle,entries,conductorWidth,airGap}=make("polygonConnect","");
      return {style,angle,entries,conductorWidth,airGap};
    }
    const angle=/^(45|90)(?:\s*(?:angle|deg(?:rees?)?|°))?$/i.exec(p[prefix+"POLYGONRELIEFANGLE"]||p[prefix+"RELIEFANGLE"]||"");
    const entries=Number(p[prefix+"RELIEFENTRIES"]),conductorWidth=altiumLength(p[prefix+"RELIEFCONDUCTORWIDTH"]),airGap=altiumLength(p[prefix+"AIRGAPWIDTH"]);
    if(!style||!angle||![2,4].includes(entries)||conductorWidth==null||airGap==null)return null;
    return {style,angle:Number(angle[1]),entries,conductorWidth,airGap};
  }
  function altiumRuleScope(row,side){
    const value=side===1?row.first:row.second,key="SCOPE"+side+"EXPRESSION";
    // Modern records can omit an irrelevant side. An explicitly empty expression is not All.
    return value || (own(row.fields,key)||own(row.fields,"%UTF8%"+key) ? "" : "All");
  }
  // The cells of a Clearance record's matrix that differ from its gap, those not read, and the first that is no distance.
  function clearanceCells(p,gap){
    const map={track:"track",arc:"arc",smdpad:"smd",thpad:"th",via:"via",fill:"fill",poly:"poly",polygon:"poly",region:"region",text:"text",hole:"hole"},cells={},unknown=[];
    for(const part of (p.OBJECTCLEARANCES||"").split(";").map(x=>x.trim()).filter(Boolean)){
      const m=/^ClearanceObj_(\w+)-ClearanceObj_(\w+):\s*(\S+)$/i.exec(part),a=m&&map[m[1].toLowerCase()],b=m&&map[m[2].toLowerCase()];
      if(!a||!b||a==="hole"&&b==="hole"){unknown.push(part);continue;}
      const v=/^\d+(\.\d+)?$/.test(m[3])?Math.round(Number(m[3])*MIL/10000*1e6)/1e6:altiumLength(m[3]);
      if(v==null||!(v>=0)||v>MAX_LENGTH)return {invalid:part};
      if(a==="hole"||b==="hole"||Math.abs(v-gap)>1e-6)cells[clearKey(a,b)]=v;
    }
    return {cells,unknown};
  }
  // What a Clearance record asks for, also one that is not converted: {gap, objects, ignoreFootprintPadPairs}, or null if it cannot be read.
  function statedClearance(row){
    const gap=altiumLength(row.fields.GAP),read=gap!=null&&gap>=0&&gap<=MAX_LENGTH?clearanceCells(row.fields,gap):null;
    return read&&!read.invalid?{gap,objects:read.cells,ignoreFootprintPadPairs:altiumBool(row.fields.IGNOREPADTOPADCLEARANCEINFOOTPRINT)===true}:null;
  }
  function convertAltium(row,board,layerMap=sourceLayerMap(board),translated,adopted=false){
    const p=Object.assign(Object.create(null),row.fields);
    for(const [k,v] of Object.entries(row.fields))if(k.startsWith("%UTF8%"))p[k.slice(6)]=v;
    const kind=String(row.kind).toLowerCase(),type=ORDER.find(t=>TYPES[t].altium.toLowerCase()===kind);
    if(own(sourceOnly,kind))return notMapped(sourceOnly[kind]);
    if(!type||!own(FROM_ALTIUM,type)&&!["short","unrouted","routingPriority","routingLayers","routingTopology","layerPairs","supplyNets","modifiedPolygon","acuteAngle","viasUnderSmd"].includes(type))return notMapped("Waffle has no "+(row.kind||"unnamed")+" source rule conversion.");
    const t=TYPES[type],first=translated?.[0] || altiumScope(altiumRuleScope(row,1),scopeLayer(board,layerMap));
    if(!first.ok)return notMapped("Scope 1: "+first.diagnostics[0].message);
    const scope=first.scope;
    if(p.LAYERKIND&&!/^SameLayer$/i.test(p.LAYERKIND))return notMapped("Layer relationship "+p.LAYERKIND+" has no equivalent for this rule.");
    if(p.ENABLED!=null&&altiumBool(p.ENABLED)==null)return notMapped("The source enable setting is unrecognised.");
    if(row.priority&&!/^\d+$/.test(row.priority))return notMapped("The source priority is unrecognised.");
    const props={enabled:row.enabled,comment:(p.COMMENT||p.DESCRIPTION||"").slice(0,4000),scope},warnings=[];
    const rooms=board?[...[scope,translated?.[1]?.scope].map(s=>s?.source||"").join(" ").matchAll(/\bin room "((?:[^"\\]|\\.)*)"/g)].map(m=>m[1]):[];
    const roomless=rooms.some(name=>!board.rooms?.some(r=>r.name?.toLowerCase()===name.toLowerCase()));
    if(roomless)
      warnings.push("The scope names a room. Altium rooms are not imported, so nothing is in it.");
    if(t.two){
      const second=translated?.[1] || altiumScope(altiumRuleScope(row,2),scopeLayer(board,layerMap));
      if(!second.ok)return notMapped("Scope 2: "+second.diagnostics[0].message);
      props.scope2=second.scope;
    } else if(!/^all$/i.test(altiumRuleScope(row,2))){
      // Pours connect to pads/vias on their own net. This secondary membership can be projected onto the polygon.
      const second=translated?.[1] || altiumScope(altiumRuleScope(row,2),scopeLayer(board,layerMap));
      if(!second.ok)return notMapped("Scope 2: "+second.diagnostics[0].message);
      const other=second.scope;
      if(type==="polygonConnect"&&sourceSelector(scope)?.kind==="all"&&["net","netclass"].includes(sourceSelector(other)?.kind))props.scope=other;
      else return notMapped("The native rule has one scope. Source scope 2 is "+row.second+".");
    }
    if(type==="clearance"&&/^AnyNet$/i.test(p.NETSCOPE||""))warnings.push("Checks different nets. The source also checks objects of one net.");
    else if(type==="clearance"&&p.NETSCOPE&&!/^DifferentNets$/i.test(p.NETSCOPE))return notMapped("The source net relationship is "+p.NETSCOPE+". Native clearance checks different nets.");
    if(p.NETSCOPE&&!/^(?:DifferentNets|AnyNet)$/i.test(p.NETSCOPE))return notMapped("The source net relationship "+p.NETSCOPE+" has no equivalent for this rule.");
    if(type==="holeToHole"&&p.ALLOWSTACKEDMICROVIAS!=null){
      props.allowStackedMicrovias=altiumBool(p.ALLOWSTACKEDMICROVIAS);
      if(props.allowStackedMicrovias==null)return notMapped("The source stacked-microvia permission is unrecognised.");
    }
    if(type==="holeSize"&&p.ABSOLUTEVALUES!=null&&altiumBool(p.ABSOLUTEVALUES)!==true)return notMapped("The source hole limits are not absolute diameters.");
    if(type==="componentClearance"){
      if(p.COLLISIONCHECKMODE!=="3"||[p.CHECKBYCOMPONENTBOUNDARY,p.CHECKCLEARANCEBYCOMPONENTBOUNDARY].some(v=>v!=null&&altiumBool(v)!==false))
        return notMapped("This component collision mode or boundary setting needs evaluation in Altium.");
      const skip=altiumBool(p.DONOTCHECKWITHOUT3DBODY??"FALSE");
      if(skip==null)return notMapped("The source option for components without a 3D body is unrecognised.");
      props.mode="authored";props.fold="flat";props.board=false;props.skipMissingBody=skip;
      warnings.push("Checks placed polygonal extrusions with one straight-sided outline. STEP models, curves and perforated bodies need their exact solids. "+
        (skip?"The source excludes components without a 3D body.":"Components without a 3D body need their source selection boundary and component height."));
    }
    if(type==="silkToMask"){
      const exposed=altiumBool(p.CLEARANCETOEXPOSEDCOPPER??"FALSE");
      if(exposed==null)return notMapped("The source silk reference surface is unrecognised.");
      props.exposedCopper=exposed;
      warnings.push("Checks overlay lines and plotted legend text against pad "+(exposed?"exposed copper":"mask openings")+". Foreign font geometry can differ from Altium; vias and independent mask primitives are not checked.");
    }
    if(type==="fabricationTestpoint"){
      const top=altiumBool(p.ALLOWSIDETOP),bottom=altiumBool(p.ALLOWSIDEBOTTOM);
      if(top==null||bottom==null)return notMapped("The record has no explicit allowed testpoint sides.");
      props.allowTop=top;props.allowBottom=bottom;
      warnings.push("The native check verifies assigned fabrication probes' side, drill and circular land diameter. Grid, body and other clearances, non-circular lands and automatic probe placement require Altium.");
    }
    if(type==="boardOutlineClearance"){
      // Only split and cavity cells are independent of the board edges we check.
      const cells=(p.OBJECTCLEARANCES||"").split(";").map(c=>c.trim()).filter(Boolean);
      if(cells.some(c=>!/^ClearanceObj_(?:Arc|Track|SMDPad|THPad|Via|Fill|Poly|Polygon|Region|Text)-ClearanceObj_(?:SplitBarrior|SplitBarrier|SplitContinuation|CavityEdge):\d+$/i.test(c)))
        return notMapped("The source has individual object-to-edge distances that the native outline rule cannot express.");
      if(p.GAP&&p.GENERICCLEARANCE&&altiumLength(p.GAP)!==altiumLength(p.GENERICCLEARANCE))
        return notMapped("The source default outline gaps differ.");
      props.includeOverlay=true;
      warnings.push("Checks copper and available overlay primitives at the outline and cutouts. Cavity and split edges and unimported artwork require Altium.");
    }
    if(type==="unrouted"&&altiumBool(p.CHECKBADCONNECTIONS))warnings.push("Disconnected nets are checked. Altium's additional incomplete-connection test is unavailable.");
    // A rule in delay units keeps lengths too, but Altium does not use them. A board that took them before still has its rule.
    if((type==="length"||type==="matchedLengths")&&altiumBool(p.USEDELAYUNITS||"FALSE")!==false&&!adopted)
      return notMapped("The source limits are delays. The lengths beside them in the record are not in use.");
    if(type==="matchedLengths"&&[p.CHECKDIFFPAIRVSDIFFPAIR,p.CHECKXSIGNALS,p.CHECKOTHERS].some(v=>v!=null)){
      // A scope selecting only xSignals has no standalone nets or differential pairs to compare.
      const xs=["xsignal","xsignalclass"].includes(sourceSelector(scope)?.kind);
      if(!xs||altiumBool(p.CHECKXSIGNALS)!==true||altiumBool(p.CHECKNETSINDIFFPAIR)!==false)
        return notMapped("Altium selects separate comparison groups for pair members, other pairs, xSignals and other nets. The native rule cannot express this combination.");
    }
    for(const [key,names] of Object.entries(FROM_ALTIUM[type]||{})){
      const f=t.fields.find(x=>x.key===key),raw=[].concat(names).map(n=>p[n]).find(v=>v!=null&&v!=="");
      const v=raw==null?null:altiumLength(raw,f.signed,f.upper);
      if(raw!=null&&v==null)return notMapped(f.label+" "+raw+" is not a length Waffle can read.");
      if(v!=null)props[key]=v;else if(!f.optional)return notMapped("The record has no "+f.label.toLowerCase()+".");
      else props[key]=null;
    }
    if(type==="viaStyle"&&altiumBool(p.USEVIATEMPLATES||"FALSE")!==false){
      const names=[...new Set(Object.keys(p).filter(k=>/^VIATEMPLATE(?:GUID|NAME)#\d+$/.test(k)).map(k=>p[k.replace("GUID","NAME")]))],sizes=names.map(templateSize),round=v=>+v.toFixed(6);
      for(const key of ["diameterMin","diameterMax","holeMin","holeMax"])props[key]=null;
      if(sizes.length&&sizes.every(Boolean)){
        const least=k=>round(Math.min(...sizes.map(s=>s[k]-s.within))),most=k=>round(Math.max(...sizes.map(s=>s[k]+s.within)));
        Object.assign(props,{diameterMin:least("diameter"),diameterPreferred:sizes[0].diameter,diameterMax:most("diameter"),holeMin:least("hole"),holePreferred:sizes[0].hole,holeMax:most("hole")});
        warnings.push(["The source allows the vias of named templates. The limits are the sizes in the names of these templates: ",
          joined(names.slice(0,4).map((n,i)=>["“"+n+"” is a ",U.length(sizes[i].hole,6)," hole in a ",U.length(sizes[i].diameter,6)," via, read in "+sizes[i].units]),"; "),(names.length>4?"; and "+(names.length-4)+" more":"")+"."]);
      }else warnings.push("The source allows the vias of named templates, and the names do not give their sizes. The preferred size places vias, and via sizes are not checked.");
    }
    if(type==="silkToSilk"&&props.gap>0)warnings.push("Checks overlay lines between different owners. Text and additional legend geometry are retained in the source rule.");
    if(type==="componentClearance"&&!(props.gap>0&&props.vertical>0))return notMapped("A zero-gap or zero-height contact requires an exact face intersection test.");
    if(type==="width"||type==="diffPairsRouting"){
      const impedance=altiumBool(p.IMPEDANCEPROFILEDRIVEN);
      if(p.IMPEDANCEPROFILEDRIVEN!=null&&impedance==null)return notMapped("The impedance-profile setting is unrecognised.");
      if(impedance){
        const pid=String(p.IMPEDANCEPROFILEID||"").trim().toLowerCase();
        const allowed=t.fields.find(f=>f.key==="impedanceProfile")?.profileTypes||[];
        const profiles=board?.stackup?.impedanceProfiles;
        const matched=pid&&Array.isArray(profiles)?profiles.find(x=>typeof x?.id==="string"&&x.id.toLowerCase()===pid&&allowed.includes(x.type)):null;
        if(matched)props.impedanceProfile=matched.id;
        else warnings.push("Uses the saved dimensions. The linked Altium impedance profile and target constraints are retained in the source rule.");
      }
      const noSignalLayer="Per-layer constraints for signal layers absent from the board stack are retained in the source record.";
      const fields={MINWIDTH:"widthMin",PREFWIDTH:"widthPreferred",MAXWIDTH:"widthMax",MINGAP:"gapMin",PREFGAP:"gapPreferred",MAXGAP:"gapMax"},layers={};
      for(const [field,raw] of Object.entries(p)){
        const m=/^(TOPLAYER|BOTTOMLAYER|MIDLAYER\d+)_(MINWIDTH|PREFWIDTH|MAXWIDTH|MINGAP|PREFGAP|MAXGAP)$/.exec(field);
        if(!m)continue;
        const key=fields[m[2]],base=layerValueKey(type,key),spec=t.fields.find(f=>f.key===base);
        if(!spec)continue;
        const l=sourceLayer(m[1],layerMap),value=altiumLength(raw,false,spec.upper);
        if(value==null)return notMapped("The layer constraint "+field+" cannot be represented.");
        if(!l){
          if(!altiumLayer(m[1]))return notMapped("The source layer "+m[1]+" is unrecognised.");
          if(value!==props[base]&&!warnings.includes(noSignalLayer))warnings.push(noSignalLayer);
          continue;
        }
        if(type==="width"||value!==props[base])(layers[l]||(layers[l]={}))[key]=value;
      }
      if(Object.keys(layers).length)props.layers=layers;
      // The values one layer stack (substack) has of its own, as TOPLAYER_{...}_MINWIDTH.
      if(Object.entries(p).some(([field,raw])=>{
        const m=/^(TOPLAYER|BOTTOMLAYER|MIDLAYER\d+)_\{[^}]*\}_(MINWIDTH|PREFWIDTH|MAXWIDTH|MINGAP|PREFGAP|MAXGAP)$/.exec(field);
        const key=m&&fields[m[2]],base=key&&layerValueKey(type,key),l=m&&sourceLayer(m[1],layerMap);
        return l&&t.fields.some(f=>f.key===base)&&altiumLength(raw)!==(layers[l]?.[key]??props[base]);
      }))warnings.push("The source has other values for single layer stacks. Waffle uses the values of the whole board.");
      if(type==="width"&&altiumBool(p.CHECKCONNECTEDCOPPER||"FALSE")!==false)warnings.push("Checks each track. The source also checks the width of connected copper.");
    }
    if(type==="clearance"){
      if(p.IGNOREPADTOPADCLEARANCEINFOOTPRINT!=null){
        const ignore=altiumBool(p.IGNOREPADTOPADCLEARANCEINFOOTPRINT);if(ignore==null)return notMapped("The footprint pad-pair setting is unrecognised.");
        if(ignore)props.ignoreFootprintPadPairs=true;
      }
      const {cells,unknown,invalid}=clearanceCells(p,props.gap);
      if(invalid)return notMapped("Invalid distance for clearance cell "+invalid+".");
      if(Object.keys(cells).length)props.objects=cells;
      if(unknown.length)warnings.push("Clearance matrix cells not read: "+unknown.join("; ")+".");
    }
    if(type==="polygonConnect"){
      // RELIEFENTRIES describes the geometry to build, not a separate DRC minimum.
      props.minEntries=0;
      const prefixes=[["th","THPAD."],["smd","SMDPAD."],["via","VIA."]],perKind=prefixes.some(([,s])=>Object.keys(p).some(k=>k.startsWith(s)));
      const base=p.CONNECTSTYLE!=null?connectFields(p,""):null;
      if(p.CONNECTSTYLE!=null&&!base)return notMapped("The polygon connection style, thermal width, air gap, entry count or angle is unsupported.");
      if(perKind){
        const kinds={};
        for(const [kind,prefix] of prefixes){
          kinds[kind]=connectFields(p,prefix);
          if(!kinds[kind])return notMapped("The polygon connection settings for "+prefix.slice(0,-1)+" are incomplete or unsupported.");
        }
        // The table covers all three native connection subjects. The TH row supplies the editor's base display.
        Object.assign(props,base||kinds.th,{kinds});
      }else if(base)Object.assign(props,base);else return notMapped("The record has no polygon connection settings.");
    }
    if(type==="routingLayers"){
      props.excluded=(board?.stackup?.layers||[]).filter(l=>l.type==="Plane"&&l.key).map(l=>l.key);
      let found=false;
      for(const [key,value] of Object.entries(p)){
        if(!key.endsWith("_V5"))continue;
        const name=key.slice(0,-3),layer=sourceLayer(name,layerMap),allowed=altiumBool(value);
        if(!altiumLayer(name)||allowed==null)return notMapped("Routing-layer setting "+key+" cannot be represented.");
        if(layer&&!allowed&&!props.excluded.includes(layer))props.excluded.push(layer);
        found=true;
      }
      if(!found)return notMapped("The source record does not specify allowed routing layers.");
    }
    if(type==="solderMask"){
      for(const [field,key] of [["ISTENTINGTOP","tentTop"],["ISTENTINGBOTTOM","tentBottom"]]){
        if(p[field]==null)continue;props[key]=altiumBool(p[field]);
        if(props[key]==null)return notMapped("The solder-mask setting "+field+" is unrecognised.");
      }
    }
    if(type==="modifiedPolygon"){
      // Omitted flags mean No, confirmed by the shipped PiDP-11 Altium DRC report.
      props.allowModified=altiumBool(p.ALLOWMODIFIED??p.ALLOWUNPOURED??"FALSE");props.allowShelved=altiumBool(p.ALLOWSHELVED??"FALSE");
      if(props.allowModified==null||props.allowShelved==null)return notMapped("The polygon-state permissions are unrecognised.");
    }
    if(type==="layerPairs"){props.enforce=altiumBool(p.ENFORCE);if(props.enforce==null)return notMapped("The layer-pair enforcement setting is missing or unrecognised.");}
    if(type==="short"){props.allowed=altiumBool(p.ALLOWED);if(props.allowed==null)return notMapped("The source short-circuit permission is missing or unrecognised.");}
    if(type==="routingPriority"){const n=Number(p.ROUTINGPRIORITY);if(!/^\d+$/.test(p.ROUTINGPRIORITY||"")||n>100)return notMapped("The routing priority is outside the native 0–100 range.");props.value=n;}
    if(type==="routingCorners"){const s=String(p.CORNERSTYLE||"").toLowerCase();props.style=/^90(?:[ -]?deg(?:ree)?s?)?$/.test(s)?"90":/^(round(?:ed)?|arc)$/.test(s)?"rounded":/^45(?:[ -]?deg(?:ree)?s?)?$/.test(s)?"45":null;if(!props.style)return notMapped("The source corner style "+s+" is unsupported.");}
    if(type==="routingTopology"){const s=String(p.TOPOLOGY||"").toLowerCase().replace(/[^a-z]/g,"");props.topology=TOPOLOGY.find(([k])=>k.toLowerCase()===s||k.toLowerCase().replace("daisychain","daisy")===s)?.[0];if(!props.topology)return notMapped("The source routing topology is unrecognised.");}
    if(type==="matchedLengths"){props.withinPair=altiumBool(p.CHECKNETSINDIFFPAIR||p.CHECKDIFFPAIRS)===true;props.pairTolerance=props.tolerance;}
    if(type==="supplyNets"){
      if(!["net","netclass","all"].includes(sourceSelector(scope)?.kind))return notMapped("The supply expression needs information beyond net membership.");
      if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(p.VOLTAGE||"")||!Number.isFinite(Number(p.VOLTAGE)))return notMapped("The record has no finite supply voltage.");
      props.voltage=Number(p.VOLTAGE);
    }
    if(type==="acuteAngle"){
      // Altium writes MINIMUM as 6.00000000000000E+0001; the other names are Waffle's earlier ones.
      const raw=p.MINIMUM??p.MINIMUMANGLE??p.MINANGLE??p.ANGLE;
      const m=/^\s*(\d+(?:\.\d*)?(?:e[+-]?\d+)?)\s*(?:°|deg(?:rees?)?)?\s*$/i.exec(raw||"");
      const n=m?Number(m[1]):NaN;
      if(!Number.isFinite(n)||n<1||n>179)return notMapped("The source minimum angle is missing or outside 1–179°.");
      props.minAngle=Math.round(n);
      if(Math.abs(n-props.minAngle)>1e-6)warnings.push("Minimum angle "+n+"° was rounded to "+props.minAngle+"°.");
      if(altiumBool(p.CHECKTRACKSONLY||"TRUE")!==true)warnings.push("Checks tracks. The source also checks other copper.");
    }
    if(type==="viasUnderSmd"){
      const raw=p.ALLOWVIASUNDERSMD??p.ALLOWED??p.ALLOW;
      if(raw==null)return notMapped("The source vias-under-SMD permission is missing.");
      props.allowed=altiumBool(raw);
      if(props.allowed==null)return notMapped("The source vias-under-SMD permission is unrecognised.");
      const filled=p.ALLOWFILLEDVIAS!=null?altiumBool(p.ALLOWFILLEDVIAS):p.ALLOWFILLED!=null?altiumBool(p.ALLOWFILLED):null;
      if((p.ALLOWFILLEDVIAS!=null||p.ALLOWFILLED!=null)&&filled==null)return notMapped("The source filled-via permission is unrecognised.");
      props.allowFilled=filled??false;
    }
    const name=String(row.name||t.altium).trim().slice(0,128)||t.altium,r=make(type,name,props);
    try{checkRule(r,new Set(),new Set());}catch(e){return notMapped(e.message);}
    return U.record({rule:r,reason:null,priority:Number(row.priority)||0,...(roomless&&{roomless}),...(warnings.length?{warning:joined(warnings)}:null)},"warning");
  }
  function fromAltium(line,board){
    if(!globalThis.WaffleAltiumRules)return notMapped("Altium rule support is unavailable.");
    return convertAltium(WaffleAltiumRules.describe(line),board);
  }
  // The vendor uses one bitset entry per kind, independently of each rule's Enabled flag.
  function sourceCheckSelection(board){
    const source=board?.sourceRuleChecks,lines=board?.sourceRules;
    if(board?.sourceRulesReplaced||!lines?.length||source?.kinds?.length!==lines.length||!Array.isArray(source.batch)||!Array.isArray(source.online))return null;
    const types=new Map(ORDER.map(t=>[TYPES[t].altium.toLowerCase(),t]));
    types.set("netantennae","netAntennae");
    const byType=new Map();
    for(const [index,line] of lines.entries()){
      const type=types.get(WaffleAltiumRules.describe(line).kind.toLowerCase());
      if(type)byType.set(type,source.kinds[index]);
    }
    const omitted=mode=>[...byType].filter(([,id])=>!source[mode].includes(id)).map(([type])=>type).sort();
    return {batch:omitted("batch"),online:omitted("online")};
  }
  // Keep the original record order for display and for ties. A lower-priority fallback must not
  // acquire a higher-priority source-only rule's domain when converting the rule book.
  // adopted (record numbers, optional): the records a board took its rules from. They alone are converted, also where
  // an import today would leave one as a source rule, so that their priorities are the ones the board got.
  const differentNets=r=>!/^(?:SameNet|SameNetOnly)$/i.test(r.netScope||"");
  // The nets that a rule about differential pairs can hold: the two of one pair ("same"), or those of two pairs ("other").
  const pairNets=r=>/^SameDiff(?:erential)?Pairs?$/i.test(r.netScope||"")?"same":/^Different(?:Diff(?:erential)?)?Pairs?$/i.test(r.netScope||"")?"other":null;
  // What a Clearance record can hold, as far as it can be read (origin.above in rules.js), or null for any objects.
  function reach(r,layerOf){
    const [scope,scope2]=[r.first,r.second].map(s=>readableScope(s,layerOf)),pairs=pairNets(r),{allScope}=WaffleRules.kit;
    return pairs||!allScope(scope)||!allScope(scope2)?{scope,scope2,...(pairs&&{pairs})}:null;
  }
  const spacing=gap=>U.length(gap,4);
  // The greatest cut a Clearance rule has where the least gap of it and others holds: [its gap, the least], or null.
  function cut(rule,least){
    const at=(r,k)=>r.objects&&own(r.objects,k)?r.objects[k]:r.gap,cuts=[[rule.gap,least.gap],...Object.keys({...rule.objects,...least.objects}).filter(k=>!k.endsWith("-hole")||own(rule.objects||{},k)).map(k=>[at(rule,k),at(least,k),true])].filter(([a,b])=>b<a-1e-6);
    return cuts.length?cuts[0][2]?[...cuts.sort((x,y)=>y[0]-y[1]-x[0]+x[1])[0]]:cuts[0]:null;
  }
  const namesOf=rows=>{const [a,b,...more]=rows.map(r=>"“"+r.name+"”");return b?a+(more.length?", "+b+" and "+(more.length===1?more[0]:more.length+" more"):" and "+b):a;};
  function sourceConversions(sources,board,adopted){
    const layers=sourceLayerMap(board),layerOf=scopeLayer(board,layers),selection=sources===board?.sourceRules&&!board?.sourceRulesReplaced?board?.sourceRuleChecks:null;
    const rows=(sources||[]).map((line,index)=>{
      const row=WaffleAltiumRules.describe(line);
      const translated=[1,2].map(side=>altiumScope(altiumRuleScope(row,side),layerOf));
      const scopeDiagnostics=translated.flatMap((result,i)=>result.diagnostics.map(d=>({...d,side:i+1})));
      const id=selection?.kinds[index],checks=id!=null?{kindId:id,batch:selection.batch.includes(id),online:selection.online.includes(id)}:null;
      return {index,line,stated:row.kind.toLowerCase()==="clearance"?statedClearance(row):null,name:row.name,kind:row.kind,first:row.first,second:row.second,enabled:row.enabled,netScope:row.fields.NETSCOPE,
        checks,scopeDiagnostics,...convertAltium(row,board,layers,translated,adopted?.has(index+1)),priority:Number(row.priority)||0};
    });
    // A source rule on a known-absent class or physical layer cannot shadow the fallback.
    const classNames=new Set((board?.sourceClasses||[]).map(l=>/(?:^|\|)NAME=([^|]*)/i.exec(String(l))?.[1]?.trim().toLowerCase()).filter(Boolean));
    function inertReason(r){
      for(const scope of [r.first,r.second]){
        const m=/^\s*\(?\s*(In(?:Pad|Component|Net|Polygon|Layer|DifferentialPair|xSignal)Class|OnLayer)\s*\(\s*'((?:[^']|'')+)'\s*\)\s*\)?\s*$/i.exec(scope);
        if(!m)continue;
        const name=m[2].replace(/''/g,"'").trim();
        if(/^OnLayer$/i.test(m[1])){
          const key=altiumLayer(name);
          if(key&&layers&&own(layers,key)&&layers[key]===null)return "Its scope names a layer this board does not have, so it applies to nothing.";
        }else if(Array.isArray(board?.sourceClasses)&&!/^all\b/i.test(name)&&!classNames.has(name.toLowerCase())){
          return "Its scope names a class this board does not have, so it applies to nothing.";
        }
      }
      return null;
    }
    if(adopted)for(const r of rows)if(!adopted.has(r.index+1))r.rule=null;
    // Enabled Clearance rules met so far that hold nothing here: not converted, or for a room that is not on the board.
    const blockers=new Map(),unheld=[];
    for(const r of [...rows].sort((a,b)=>a.priority-b.priority)){
      if(!r.enabled)continue;
      const inactive=!r.rule&&inertReason(r);
      if(adopted&&r.kind.toLowerCase()!=="clearance")continue;
      if(inactive){r.inert=true;r.reason=(r.reason?r.reason+" ":"")+inactive;continue;}
      const key=r.kind.toLowerCase(),group=blockers.get(key);
      if(r.rule&&group){
        const selector=sourceSelector(r.rule.scope),net=!r.rule.scope2&&selector?.kind==="net"?selector.value.toLowerCase():null;
        const conflict=group.general||(net==null?group.first:group.nets.get(net));
        // What a rule above holds is unknown to Waffle, not what it asks for: a Clearance rule below holds what that rule can
        // apply to at the least gap of them, so that nothing is left without a check and nothing is held to more than its own
        // rule. That is all objects, and the rule itself takes the least gap, or those the readable part of its scope names.
        if(conflict&&key==="clearance"&&r.stated&&unheld.every(x=>x.stated)){
          const any=unheld.filter(x=>!x.reach),exempt=r.rule.ignoreFootprintPadPairs,cuts=[];
          if(any.length){
            const {gap,objects,ignoreFootprintPadPairs}=leastClearance([r.rule,...any.map(x=>x.stated)]),less=cut(r.rule,{gap,objects});
            if(less)cuts.push({by:any,less});
            r.rule.gap=gap;if(objects)r.rule.objects=objects;else delete r.rule.objects;
            if(!ignoreFootprintPadPairs)delete r.rule.ignoreFootprintPadPairs;
          }
          for(const x of unheld)if(x.reach){
            const less=cut(r.rule,leastClearance([r.rule,x.stated]));
            if(!less&&(!exempt||x.stated.ignoreFootprintPadPairs))continue;
            (r.above||=[]).push({...x.stated,...x.reach});
            if(less)cuts.push({by:[x],less,some:true});
          }
          if(cuts.length){
            r.cuts=joined(cuts.map(({by,less:[was,is,kinds],some})=>[spacing(is),some?" where "+namesOf(by)+" can apply, and ":", as "+namesOf(by)+" can apply to the same objects, in place of ",spacing(was),(some?" elsewhere":"")+(kinds?" (some kinds of object)":"")]),"; ");
            r.warning=joined([r.said?.warning??r.warning,["It asks for ",r.cuts,"."]]);U.record(r,"warning");
          }
          continue;
        }
        if(conflict&&!adopted){
          r.rule=null;r.reason="Higher-priority source rule "+conflict.name+" can apply to the same objects.";
          if(key==="clearance"){r.reach=reach(r,layerOf);unheld.push(r);}
          continue;
        }
      }
      if(key==="clearance"&&(r.rule?r.roomless:differentNets(r))){r.reach=reach(r,layerOf);unheld.push(r);}
      if(!r.rule&&(key!=="clearance"||differentNets(r))){
        const g=group||{general:null,nets:new Map(),first:r};
        const net=/^InNet\s*\(\s*'((?:[^']|'')+)'\s*\)$/i.exec(r.first);
        if(net&&!g.general&&/^all$/i.test(r.second||"All")&&key!=="clearance"&&key!=="shortcircuit")g.nets.set(net[1].replace(/''/g,"'").toLowerCase(),r);
        else g.general??=r;
        blockers.set(key,g);
      }
    }
    return rows;
  }
  // The layers a stack-up has renamed since the import: name (lower case) in a scope of the source records -> layer key.
  // rules: Map of record number -> the board's rule from it. A name no layer has now is the layer that rule's scope names.
  function renamedLayers(sources,board,rules){
    const layerOf=scopeLayer(board,sourceLayerMap(board)),found=new Map(),literal=s=>s.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
    for(const [n,rule] of rules){
      const row=WaffleAltiumRules.describe(sources[n-1]);
      for(const side of [1,2]){
        const names=[],scope=altiumScope(altiumRuleScope(row,side),name=>layerOf(name)??"Renamed "+names.push(name)),own=rule[side===1?"scope":"scope2"]?.source;
        if(!names.length||!scope.ok||!own)continue;
        const keys=new RegExp("^"+scope.scope.source.split(/"Renamed \d+"/).map(literal).join('"([^"]*)"')+"$").exec(own);
        const order=[...scope.scope.source.matchAll(/"Renamed (\d+)"/g)].map(m=>names[m[1]-1].trim().toLowerCase());
        if(keys)order.forEach((name,i)=>found.set(name,found.has(name)&&found.get(name)!==keys[i+1]?null:keys[i+1]));
      }
    }
    for(const [name,key] of found)if(!board.stackup?.layers?.some(l=>l.key===key))found.delete(name);
    return found;
  }
  // The board to read source records with after its stack-up gave layers other names: a scope of a record is read by the name the
  // layer had, and gets the one an export gives it (layerName(key)). records: the fields of each source record, changed in place.
  function followRenamedLayers(records,sources,board,rules,layerName){
    const renamed=renamedLayers(sources,board,rules);if(!renamed.size)return board;
    const was=new Map([...renamed].map(([name,key])=>[key,name]));
    for(const f of records)for(const key of ["SCOPE1EXPRESSION","SCOPE2EXPRESSION"])if(f.has(key))
      f.set(key,f.get(key).replace(/\bOnLayer\s*\((?:\s*'(?:[^']|'')*'\s*,?)+\)/gi,call=>call.replace(/'((?:[^']|'')*)'/g,(text,name)=>{
        const layer=renamed.get(name.replace(/''/g,"'").trim().toLowerCase());
        return layer?"'"+layerName(layer).replace(/'/g,"''")+"'":text;
      })));
    return {...board,stackup:{...board.stackup,layers:board.stackup.layers.map(l=>was.has(l.key)?{...l,name:was.get(l.key)}:l)}};
  }
  // Plain rows, as a reply and a saved import keep them: the reasons in mm, or in the unit of a reader.
  function reportRows(rows,unit){
    return rows.map(({index,name,kind,first,second,enabled,priority,line,rule,reason,warning,said,scopeDiagnostics,checks})=>({
      record:index+1,name,kind,scope:first,scope2:second,enabled,priority,status:rule?(warning?"partial":"supported"):"source-only",
      ...(reason||warning?{reason:reason||U.told({warning,said},"warning",unit),text:line}:{}),...(scopeDiagnostics.length?{scopeDiagnostics}:{}),...(checks?{checks}:{})
    }));
  }
  const sourceReport=(sources,board,unit)=>reportRows(sourceConversions(sources,board),unit);
  // Altium makes these checks only where the board has a rule for them. Clearance, short circuits and unrouted nets are
  // checked in any case.
  const BY_RULE=["width","viaStyle","diffPairsRouting","annularRing","holeSize","holeToHole","silkToMask","silkToSilk"];
  // The kinds of a set that no enabled source rule holds after its source rules are in, only Waffle's unchanged default rules or
  // none: {type, record?, disabled?}, with the name of the enabled source rule that was not converted, or that the source rules
  // are disabled. Limits the board was not made to are not its rules.
  function defaultsLeft(set,rows,types){
    return ["clearance",...BY_RULE].flatMap(type=>{
      const rules=set.list.filter(r=>r.type===type&&r.enabled),disabled=type!=="clearance"&&types.has(type);
      if(disabled?rows.some(r=>r.rule?.type===type&&r.enabled):types.has(type)||!rules.length||!rules.every(stockRule))return [];
      const kind=TYPES[type].altium.toLowerCase(),record=rows.filter(r=>r.enabled&&r.kind.toLowerCase()===kind).sort((a,b)=>a.priority-b.priority)[0];
      return [{type,...(record?{record:record.name}:disabled&&{disabled})}];
    });
  }
  function withoutDefaults(selection,defaults){
    const off=defaults.map(d=>d.type).filter(t=>BY_RULE.includes(t));
    if(!off.length)return selection;
    const add=(list=[])=>[...new Set([...list,...off.filter(t=>!list.includes(t)).map(t=>t+WHILE_DEFAULT)])].sort();
    return {batch:add(selection?.batch),online:add(selection?.online)};
  }
  function defaultsNote(defaults,unit){
    const say=d=>TYPES[d.type].title+" ("+(d.disabled?"disabled in the source":d.record==null?"no such source rule":"“"+d.record+"” was not converted")+")";
    const off=defaults.filter(d=>BY_RULE.includes(d.type)),kept=defaults.filter(d=>!BY_RULE.includes(d.type)&&!d.note);
    return U.sentence(joined([off.length&&"Not checked, as Waffle's default limits are not the board's: "+off.map(say).join(", ")+". What another rule of the kind governs is checked. Design › Design rules › Check Selection turns the whole check on.",
      kept.length&&"Checked at Waffle's default: "+kept.map(say).join(", ")+".",...defaults.map(d=>d.note)]),unit);
  }
  // The kinds of object that Clearance rules leave apart, for objects of no class and no name, as text.
  function ungoverned(rules){
    const K=WaffleRules.kit,on=(kind,ck)=>["\u0001a","\u0001b"].map(net=>({...K.copperSubject({kind,net,layer:"Top"},null,kind),ck,span:[0,0]}));
    try{
      const compiled=K.compile({...WaffleRules.migrate(null),list:rules},{});
      const loose=compiled.clearanceReady&&looseObjects(compiled,[["track","track"],["track","arc"],["pad","smd"],["via","via"],["fill","fill"],["region","region"],["text","text"]].flatMap(([kind,ck])=>on(kind,ck)));
      return loose?looseText(loose.kinds):"objects";
    }catch{return "objects";} // silent: probe
  }
  // The Clearance rules after a conversion: {rule?, above?, note?}. A board's own rules can leave objects without one, as the
  // rule that holds them was not converted, or as the source has none. rule: Waffle's default at the least gap the source
  // states, for what no other rule governs, with what holds less of it (above). note: what the user is told.
  function clearanceLeft(set,rows){
    const ours=rows.filter(r=>r.kind.toLowerCase()==="clearance"&&differentNets(r)),enabled=ours.filter(r=>r.enabled),taken=ours.some(r=>r.rule),all=r=>WaffleRules.kit.allScope(r.scope)&&WaffleRules.kit.allScope(r.scope2);
    const missing=enabled.filter(r=>!r.rule&&!r.inert),general=enabled.find(r=>r.rule&&all(r.rule)),they=missing.length>1;
    const less=enabled.filter(r=>r.rule&&r.cuts),told=[...less.slice(0,6).map(r=>["“"+r.name+"” asks for ",r.cuts,"."]),...(less.length>6?[less.length-6===1?"So does 1 more rule.":"So do "+(less.length-6)+" more rules."]:[])];
    const say=held=>({note:["Clearance: ",joined([missing.length&&joined([namesOf(missing)+(they?" were":" was")+" not converted.",held]),...told])]});
    if(general)return told.length||missing.some(r=>r.priority<=general.priority)?say(told.length?"":"The rules below "+(they?"them":"it")+" hold what "+(they?"they":"it")+" can apply to."):{};
    if(!missing.length)return taken?{note:joined([told.length&&say("").note,"No Clearance rule of this board holds all "+ungoverned(ours.filter(r=>r.rule).map(r=>r.rule))+": the spacing of those that none governs is not checked. Add a Clearance rule for all objects to check it."])}:{};
    const inPairs=missing.filter(r=>r.reach?.pairs&&r.stated),stated=missing.filter(r=>!inPairs.includes(r)).map(r=>r.stated).filter(s=>s?.gap>0),kept=set.list.filter(r=>r.type==="clearance");
    if(!taken&&(!stated.length&&!inPairs.length||!kept.every(stockRule)))return {};
    const ruled=stated.length>0;
    if(!ruled)stated.push({gap:make("clearance","").gap,objects:{}});
    const {gap,objects,ignoreFootprintPadPairs}=leastClearance(stated.map(s=>({...s,objects:Object.fromEntries(Object.entries(s.objects).filter(([k])=>!k.endsWith("-hole")))})),null);
    const {id}=kept[0]||{},rule=make("clearance","Clearance",{gap,...(objects&&{objects}),...(ignoreFootprintPadPairs&&{ignoreFootprintPadPairs}),comment:"Holds what no other Clearance rule governs, at the least gap the source rules that were not converted state."});
    const above=inPairs.filter(r=>cut(rule,leastClearance([rule,r.stated])));
    if(!taken&&!ruled&&!above.length)return {};
    told.push(...above.map(r=>["Between "+(r.reach.pairs==="same"?"the two nets of a pair":"two pairs")+" “"+r.name+"” asks for ",spacing(r.stated.gap),"."]));
    return {rule:id?{...rule,id}:rule,above:above.map(r=>({...r.stated,...r.reach})),...say(["What "+(they?"they govern":"it governs")+" is held to ",spacing(gap),ruled?", the least gap these rules and those below them state.":", Waffle's clearance."])};
  }
  function replaceWithSource(set,sources,board,adopted){
    const rows=sourceConversions(sources,board,adopted),converted=rows.filter(x=>x.rule),types=new Set(converted.map(x=>x.rule.type)),origins=new Map(),above=new Map(),priorities=new Map();
    /** @type {{type:string,record?:string,disabled?:boolean,note?:any[]}[]} */
    const defaults=converted.length?defaultsLeft(set,rows,types):[],{rule:fallback,above:within,note:clearance}=converted.length?clearanceLeft(set,rows):{};
    if(clearance){const at=defaults.findIndex(d=>d.type==="clearance");if(at>=0)defaults.splice(at,1);defaults.push({type:"clearance",note:clearance});}
    set.list=set.list.filter(r=>!types.has(r.type)&&!(fallback&&r.type==="clearance"));
    const taken=new Set(set.list.map(r=>r.name.toLowerCase()));
    converted.sort((a,b)=>a.priority-b.priority).forEach(x=>{
      const base=x.rule.name.trim().slice(0,120)||"Rule";let name=base,n=1;while(taken.has(name.toLowerCase()))name=base+"_"+(n++);
      x.rule.name=name;taken.add(name.toLowerCase());x.rule.priority=(priorities.get(x.rule.type)||0)+1;priorities.set(x.rule.type,x.rule.priority);
      set.list.push(x.rule);origins.set(x.rule.id,x.index+1);if(x.above)above.set(x.rule.id,x.above);
    });
    if(fallback){fallback.priority=(priorities.get("clearance")||0)+1;set.list.push(fallback);if(within.length)above.set(fallback.id,within);}
    return {set,origins,above,report:reportRows(rows),converted:converted.length,total:rows.length,types:types.size,defaults,...(fallback&&{fallback})};
  }
  // The board and origin the rule book keeps with a rule converted from a record (0 for the Clearance rule an import adds).
  // A Width rule's tells what the source holds (limits), as does that of a Clearance rule of which other rules hold less (above).
  const sourceOrigin=(board,record,rule,above)=>({boards:[board.id],origin:{kind:"import",tool:"Altium",board:board.id,record,
    ...(rule.type==="width"&&{limits:WaffleRules.widthLimits(rule)}),...(above?.length&&{limits:WaffleRules.clearanceLimits(rule),above})}});
  // The same for the rules replaceWithSource gave: Map of rule id -> {boards, origin}.
  const sourceOrigins=(board,{set,origins,above})=>new Map(set.list.filter(r=>origins.has(r.id)||above.has(r.id)).map(r=>[r.id,sourceOrigin(board,origins.get(r.id)??0,r,above.get(r.id))]));
  // Accepting the complete original rule set preserves previously unedited source copper.
  // Both Messages and the Rules editor perform this within the same native undo step.
  function adoptSourcePours(doc,project,defs,commit,options){
    globalThis.WaffleSignals?.attach?.(project);
    const P=globalThis.WafflePolygonPour;
    if(defs&&P)return P.adoptRuleTransition(doc,defs,{project,...options},commit);
    commit();
    return {kept:0,repoured:0};
  }

  return Object.freeze({fromAltium, sourceLayerOf, sourceReport, replaceWithSource, sourceOrigin, sourceOrigins, adoptSourcePours, sourceCheckSelection, sourceConversions, followRenamedLayers, withoutDefaults, defaultsNote});
})();
