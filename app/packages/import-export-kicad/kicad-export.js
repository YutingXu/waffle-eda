"use strict";
if(!globalThis.WaffleMultichannel&&typeof require==="function")require("../schematic-authoring/multichannel.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleKiCadRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/kicad-records.js"); else if (typeof require === "function") require("../../shared/parsers/kicad-records.js"); }
if (!globalThis.WaffleKiCadCopper) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../packages/import-export-kicad/kicad-copper.js"); else if (typeof require === "function") require("./kicad-copper.js"); }
if (!globalThis.WaffleKiCadFootprint) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../packages/import-export-kicad/kicad-footprint.js"); else if (typeof require === "function") require("../../packages/import-export-kicad/kicad-footprint.js"); }
if (!globalThis.WaffleViaStack && typeof require === "function") require("../../packages/pcb-stackup/viastack.js");
if (!globalThis.WaffleMaskOpenings && typeof require === "function") require("../../kernel/geometry/mask-openings.js");
if (!globalThis.WaffleFlexTransfer && typeof require === "function") require("../pcb-stackup/flex-transfer.js");
if (!globalThis.WaffleRigidFlex && typeof require === "function") require("../pcb-stackup/rigid-flex.js");
globalThis.WaffleKiCad = (() => {
  const A=Waffle, KR=globalThis.WaffleKiCadRecords, {fracture,arcThrough,lock,regionRings,notebook,model,placedModels,modelFolder,stacked,opening,onLayer,inRange}=globalThis.WaffleKiCadFootprint;
  const {uid,q,n,point,at,nameFor,symbolUuid,footprintId,signedArea,TECH_LAYERS:tech,isKiCadCopperLayer:isCu}=KR;
  const docFor=(p,d)=>typeof d==="string"?p.documents.find(v=>v.id===d):d;
  const standardLayer=raw=>KR.waffleLayerToKiCad(raw,{technical:false});
  // As the importer reads technical layers.
  const fieldLayer=layer=>KR.waffleLayerToKiCad(layer);
  // ---- design rules: .kicad_pro net classes and board minimums, .kicad_dru custom rules ----
  // The KiCad custom rule language (public KiCad documentation): (rule name (condition "…")
  // (layer …) (constraint kind (min …) (opt …) (max …))). Later rules take precedence, so
  // Waffle's priority 1 (highest) is written last. Scopes KiCad cannot express exactly
  // (components, component classes, Altium queries) are left out with a note.
  const mm=v=>n(v)+"mm";
  function designRules(doc,project,netNames,base,observer,copperLayers=["F.Cu","B.Cu"]){
    const R=globalThis.WaffleRules,notes=[],out={setup:"(pad_to_mask_clearance 0)",film:{mask:0,paste:0},files:[],notes};
    if(!R?.effective)return out;
    let set;try{set=R.effective(doc,project);}catch(e){notes.push("Design rules could not be read ("+e.message+"); none were transferred.");return out;}
    if (observer?.usedFeatures) for (const r of set.list) if (r.enabled===false)
      observer.observed(doc,r,"Design rule","dropped","Disabled rules are omitted from the KiCad design.");
    const list=set.list.filter(r=>r.enabled!==false).map(r=>observer?.precision?.rule(doc,r)||r),classes=set.netClasses||{},pairs=set.diffPairs||[],pairClasses=set.diffPairClasses||{};
    const boardCopperKeys=copperLayers.map(l=>KR.kicadLayerToWaffle(l)).filter(Boolean);
    const outerKeys=boardCopperKeys.filter(l=>l==="Top"||l==="Bottom"),innerKeys=boardCopperKeys.filter(l=>/^Inner \d+$/.test(l));
    const byType=t=>list.filter(r=>r.type===t).sort((a,b)=>a.priority-b.priority);
    const scopes=globalThis.WaffleDesignQueryRecord;
    const allOf=t=>byType(t).find(r=>scopes.isAll(r.scope)&&(!r.scope2||scopes.isAll(r.scope2)));
    const sq=s=>/['"\\]/.test(s)?null:"'"+s+"'";
    const pairNets=name=>{const p=pairs.find(x=>x.name===name);return p?[p.positive,p.negative]:[];};
    // What the KiCad condition being written holds beyond Waffle's scope.
    const beyond=new Set();
    // KiCad compares a net's name without case, and reads * and ? in it as wildcards.
    function isNet(value,X){
      if(!sq(value))return null;
      const low=value.toLowerCase();
      for(const net of netNames)if(net!==value&&KR.wildcard(low,net.toLowerCase()))beyond.add("nets "+value+" and "+net);
      return X+".NetName == "+sq(value);
    }
    const netsCond=(nets,X)=>nets.length&&nets.every(sq)?"("+nets.map(v=>isNet(v,X)).join(" || ")+")":null;
    // One membership or name as a KiCad test of side X ("" for everything), or null where KiCad has none.
    function test(kind,value,X){
      if(kind==="all")return "";
      if(kind==="net")return isNet(value,X);
      if(kind==="netclass")return /^all nets$/i.test(value)&&!classes[value]?X+".NetName != ''":sq(value)?X+".NetClass == "+sq(value):null;
      if(kind==="diffpair")return netsCond(pairNets(value),X);
      if(kind==="diffpairclass")return netsCond((pairClasses[value]||[]).flatMap(pairNets),X);
      return null;
    }
    // KiCad's tracks include the arcs, which have no type of their own.
    const OBJECTS={via:"Via",track:"Track",pad:"Pad",polygon:"Zone"},hasArcs=doc.items.some(i=>i.kind==="track"&&i.arc);
    const kindOf=node=>node.type==="compare"&&node.op==="="&&String(node.field).toLowerCase()==="kind"&&node.value.toLowerCase();
    function objects(kind,X){
      if(kind==="track"&&hasArcs)beyond.add("arcs and tracks");
      return OBJECTS[kind]?X+".Type == '"+OBJECTS[kind]+"'":null;
    }
    // KiCad 10 binds || before &&, its manual gives both one precedence: every group stands in brackets.
    function expression(node,X){
      const group=op=>{const parts=[...new Set(node.args.map(arg=>expression(arg,X)))];return parts.some(v=>!v)?null:parts.length>1?"("+parts.join(op)+")":parts[0];};
      if(node.type==="or"&&["track","arc"].every(kind=>node.args.some(arg=>kindOf(arg)===kind))){
        const rest=node.args.filter(arg=>!["track","arc"].includes(kindOf(arg))).map(arg=>expression(arg,X)),tracks=X+".Type == 'Track'";
        return rest.length?rest.some(v=>!v)?null:"("+[tracks,...rest].join(" || ")+")":tracks;
      }
      if(node.type==="or")return group(" || ");
      if(node.type==="and")return group(" && ");
      if(node.type==="not"){const arg=expression(node.arg,X);return arg&&!/\.(memberOf|Pad_)/.test(arg)?named(node.arg,X,arg[0]==="("?"!"+arg:/^\w\.\w+ == /.test(arg)?arg.replace(" == "," != "):"!("+arg+")"):null;}
      if(node.type==="relation")return test(node.family,node.name,X);
      if(node.type!=="compare"||!["=","!="].includes(node.op)||!["text","word"].includes(node.right.type))return null;
      const field=String(node.field).toLowerCase();
      // A pad of a part by number, as the import's pad clearances name it. KiCad reads * and ? as wildcards.
      const pad={"component.designator":v=>X+".memberOfFootprint("+v+")","pin.number":v=>X+".Pad_Number == "+v}[field];
      if(pad)return node.op==="="&&sq(node.value)&&!/[*?]/.test(node.value)?pad(sq(node.value)):null;
      const is=field==="net.name"?test("net",node.value,X):field==="kind"?objects(node.value.toLowerCase(),X):null;
      return is&&node.op==="!="?named(node,X,is.replace(" == "," != ")):is;
    }
    // An object without a net has no name to differ from another (design-query.js), where KiCad's is empty.
    function named(node,X,is){
      const asks=o=>o.type==="compare"?String(o.field).toLowerCase()==="net.name":[o.arg,...(o.args||[])].some(v=>v&&asks(v));
      return asks(node)?"("+is+" && "+X+".NetName != '')":is;
    }
    function condition(scope,X){
      const one=scopes.toSelector(scope);
      if(one)return test(one.kind,one.value,X);
      const query=scope.bindings?.length?null:WaffleDesignQueryParser.parse(scope.source);
      if(!query?.ok||query.kind!=="object"&&!OBJECTS[query.kind])return null;
      const where=query.ast?expression(query.ast,X):"",type=query.kind==="object"?"":objects(query.kind,X);
      return where==null?null:[type,where].filter(Boolean).join(" && ");
    }
    // Extract top-level layer predicates ("on layer ...") from a scope into a KiCad (layer ...) clause, leaving the remaining AST for (condition "...").
    function layerNodes(node){
      if(!node)return null;
      if(node.type==="relation"&&node.family==="layer")return [node.name];
      if(node.type==="or"){const parts=node.args.map(layerNodes);return parts.every(Boolean)?[...new Set(parts.flat())]:null;}
      return null;
    }
    const flatAnd=node=>node?.type==="and"?node.args.flatMap(flatAnd):node?[node]:[];
    function peelLayer(scope){
      const one=scopes.toSelector(scope);
      if(one)return one.kind==="layer"?{layers:[one.value],kind:"object",ast:null,selector:null}:{layers:null,kind:"object",ast:null,selector:one};
      const query=scope.bindings?.length?null:WaffleDesignQueryParser.parse(scope.source);
      if(!query?.ok||query.kind!=="object"&&!OBJECTS[query.kind])return null;
      if(!query.ast)return {layers:null,kind:query.kind,ast:null,selector:null};
      const top=layerNodes(query.ast);
      if(top)return {layers:top,kind:query.kind,ast:null,selector:null};
      if(query.ast.type==="and"){
        const parts=flatAnd(query.ast),lt=[],other=[];
        for(const p of parts){const ln=layerNodes(p);if(ln)lt.push(ln);else other.push(p);}
        if(lt.length){
          let set=new Set(lt[0]);
          for(const x of lt.slice(1))set=new Set([...set].filter(v=>x.includes(v)));
          if(!set.size)return null;
          const ast=!other.length?null:other.length===1?other[0]:{type:"and",args:other};
          return {layers:[...set],kind:query.kind,ast,selector:null};
        }
      }
      return {layers:null,kind:query.kind,ast:query.ast,selector:null};
    }
    function resolveKiCadLayer(list){
      if(!list)return {ok:true,layer:null};
      for(const l of list)if(!isCu(standardLayer(l)))return {ok:false,reason:"rules scoped to non-copper layers"};
      const uniq=[...new Set(list)];
      if(uniq.length===1)return {ok:true,layer:standardLayer(uniq[0])};
      if(outerKeys.length&&uniq.length===outerKeys.length&&outerKeys.every(k=>uniq.includes(k)))return {ok:true,layer:"outer"};
      if(innerKeys.length&&uniq.length===innerKeys.length&&innerKeys.every(k=>uniq.includes(k)))return {ok:true,layer:"inner"};
      if(boardCopperKeys.length&&uniq.length===boardCopperKeys.length&&boardCopperKeys.every(k=>uniq.includes(k)))return {ok:true,layer:null};
      return {ok:false,reason:"rules scoped to what a KiCad condition cannot say (components, component classes, layers with other terms, geometry or names with quotes)"};
    }
    function conditionFromPeeled(peeled,X){
      if(!peeled)return null;
      if(peeled.selector)return test(peeled.selector.kind,peeled.selector.value,X);
      const where=peeled.ast?expression(peeled.ast,X):"",type=peeled.kind==="object"?"":objects(peeled.kind,X);
      return where==null?null:[type,where].filter(Boolean).join(" && ");
    }
    function sideAllowsZone(scope){
      if(!scope)return true;
      if(scopes.toSelector(scope))return true;
      const query=scope.bindings?.length?null:WaffleDesignQueryParser.parse(scope.source);
      if(!query?.ok)return true;
      if(query.kind!=="object"&&query.kind!=="polygon")return false;
      const check=node=>{
        if(!node)return true;
        if(node.type==="and")return node.args.every(check);
        if(node.type==="or")return node.args.some(check);
        if(node.type==="not"){
          const a=node.arg;
          if(a?.type==="compare"&&String(a.field).toLowerCase()==="kind"&&a.op==="="&&String(a.value).toLowerCase()==="polygon")return false;
          return true;
        }
        if(node.type==="compare"&&String(node.field).toLowerCase()==="kind"){
          const v=String(node.value).toLowerCase();
          return node.op==="="?v==="polygon":node.op==="!="?v!=="polygon":true;
        }
        return true;
      };
      return check(query.ast);
    }
    const holeGap=r=>R.clearanceGap(r,"poly","hole"),gaps=byType("clearance"),holeClearance=allOf("clearance")?Math.min(...gaps.map(holeGap)):0;
    // A rule states its hole clearance where the board's, or a larger one of a rule below it, would hold instead.
    const ownHoleGap=r=>holeGap(r)>holeClearance||gaps.some(g=>g.priority>r.priority&&holeGap(g)>holeGap(r));
    const ZONE={direct:"solid",relief:"thermal_reliefs",none:"none"};
    function constraints(r,clipped){
      const range=(lo,opt,hi)=>[["min",lo],["opt",opt],["max",hi]].flatMap(([tag,v])=>{
        if(v==null)return [];
        if(inRange(v))return ["("+tag+" "+mm(v)+")"];
        clipped.value=true;return [];
      }).join(" ");
      const c=[],add=(kind,body)=>{if(body)c.push("(constraint "+kind+" "+body+")");};
      switch(r.type){
        case "clearance":add("clearance",range(r.gap));if(ownHoleGap(r))add("hole_clearance",range(holeGap(r)));
          if(Object.entries(r.objects||{}).some(([key,v])=>v!==(key.endsWith("-hole")?holeGap(r):r.gap)))notes.push("Clearance object-kind matrices export as the rule's single clearance value. Add per-type rules (A.Type == 'Via' …) in KiCad if needed.");break;
        case "width":if(r.impedanceProfile)notes.push("Width rules linked to an impedance profile export their stored values; KiCad does not read Waffle profiles.");add("track_width",range(r.min,r.preferred,r.max));break;
        case "viaStyle":add("via_diameter",range(r.diameterMin,r.diameterPreferred,r.diameterMax));add("hole_size",range(r.holeMin,r.holePreferred,r.holeMax));break;
        case "holeSize":add("hole_size",range(r.min,null,r.max));break;
        case "holeToHole":add("hole_to_hole",range(r.gap));break;
        case "annularRing":add("annular_width",range(r.min));break;
        case "boardOutlineClearance":add("edge_clearance",range(r.gap));break;
        case "silkToSilk":add("silk_clearance",range(r.gap));break;
        case "diffPairsRouting":{
          add("track_width",range(r.widthMin,r.widthPreferred,r.widthMax));
          const dpGapLo=r.gapMin>0?r.gapMin:null,dpGapHi=r.gapMax!=null&&r.gapMax<1000?r.gapMax:null;
          add("diff_pair_gap",range(dpGapLo??(r.gapPreferred==null&&dpGapHi==null&&r.maxUncoupled==null&&r.widthPreferred==null&&r.gapMin===0?0:null),r.gapPreferred,dpGapHi));
          if(r.maxUncoupled!=null)add("diff_pair_uncoupled",range(null,null,r.maxUncoupled));
          if(r.layers&&Object.keys(r.layers).length)notes.push("Per-layer differential pair widths and gaps export as the rule's own values.");break;
        }
        case "length":add("length",range(r.min||null,null,r.max));break;
        case "matchedLengths":add("skew",range(null,null,r.tolerance));break;
        case "polygonConnect":{
          const z=ZONE[r.style];if(z)add("zone_connection",z);
          if(r.style!=="none"&&r.style!=="direct"){add("thermal_relief_gap",range(r.airGap));add("thermal_spoke_width",range(r.conductorWidth));}
          if(r.style==="auto")notes.push("Polygon Connect Style rules set to Auto (smart) export only their relief sizes; the zones carry their own connect style.");break;
        }
      }
      return c;
    }
    const minTrackWidth=allOf("width")?Math.min(...byType("width").map(w=>w.min??0)):0;
    const SKIP=new Set(["short","unrouted","routingTopology","routingPriority","routingCorners","fanoutControl","solderMask","pasteMask"]);
    const written=[],skipped=new Map(),seen=new Set();
    // A rule left out is named: a clearance KiCad does not hold can be a safety distance.
    const skip=(r,why,kind="")=>{
      const name=r.name||r.type;if(!skipped.has(why))skipped.set(why,[]);
      skipped.get(why).push(!kind?name:kind.replace(/\W/g,"")===name?kind:kind+": "+name);
      observer?.observed(doc,r,"Design rule","dropped",why+(kind?" ("+kind+")":""));
    };
    for(const r of [...list].sort((a,b)=>b.priority-a.priority)){
      if(SKIP.has(r.type)){
        if(observer){
          const boardWide=(r.type==="solderMask"||r.type==="pasteMask")&&r===allOf(r.type);
          const outOfRange=boardWide&&!inRange(r.expansion??0);
          observer.observed(doc,r,"Design rule",!boardWide||outOfRange?"dropped":"kept",
            outOfRange?"Expansion exceeds KiCad's ±2147.483647 mm range and was reset to 0.":
            boardWide?"Board-wide mask setting.":"No corresponding scoped KiCad constraint.");
        }
        continue;
      }
      // A connection rule that leaves the choice to the pour is what KiCad does without one.
      if(r.type==="polygonConnect"&&r.style==="polygon"){
        if(byType(r.type).some(o=>o.priority>r.priority&&o.style!=="polygon"))skip(r,"pours that keep their own connection where another rule sets one");
        else observer?.observed(doc,r,"Design rule","kept","Every zone carries its own connection.");
        continue;
      }
      // The project file holds the board-wide silkscreen gap. As a custom rule KiCad would also hold silkscreen to copper.
      if(r.type==="silkToSilk"&&r===allOf(r.type)){observer?.observed(doc,r,"Design rule","kept","Board-wide silkscreen setting.");continue;}
      const noteAt=notes.length,clipped={value:false},body=constraints(r,clipped);
      if(!body.length){
        notes.length=noteAt;
        if(clipped.value)skip(r,"constraint bounds exceed KiCad's ±2147.483647 mm range");
        else skip(r,"rule types KiCad has no constraint for",R.types[r.type]?.title||r.type);
        continue;
      }
      if(clipped.value)notes.push("Constraint bounds exceeding KiCad's ±2147.483647 mm range were omitted.");
      const viaHole=r.type==="holeSize"&&!r.scope.bindings?.length&&/^via(?=\s|$)/i.test(r.scope.source);
      const firstScope=viaHole?scopes.create(r.scope.source.replace(/^via/i,"object")):r.scope;
      const side1=scopes.toSelector(firstScope);
      const p1=peelLayer(firstScope),p2=r.scope2?peelLayer(r.scope2):null;
      const badScope="rules scoped to what a KiCad condition cannot say (components, component classes, layers with other terms, geometry or names with quotes)";
      if(!p1||r.scope2&&!p2){skip(r,badScope);continue;}
      if(p1.layers&&p2?.layers){
        const s1=new Set(p1.layers),s2=new Set(p2.layers);
        if(s1.size!==s2.size||![...s1].every(x=>s2.has(x))){skip(r,badScope);continue;}
      }
      const chosenLayers=p1.layers||p2?.layers||null;
      if(chosenLayers&&r.scope2&&(!p1.layers||!p2?.layers)&&r.type!=="clearance"&&!(p2.selector?.kind==="all"&&!p2.ast&&p2.kind==="object")){skip(r,badScope);continue;}
      const lr=resolveKiCadLayer(chosenLayers);
      if(!lr.ok){skip(r,lr.reason);continue;}
      const layer=lr.layer;
      beyond.clear();
      const a=conditionFromPeeled(p1,"A"),b=p2?conditionFromPeeled(p2,"B"):"";
      if(a==null||b==null){skip(r,badScope);continue;}
      const via=viaHole||r.type==="viaStyle"&&body.some(x=>x.startsWith("(constraint hole_size"))?"A.Type == 'Via'":"";
      // A KiCad track_width constraint binds every track it matches: a pair rule not scoped to a pair's
      // nets names the members of Waffle's pairs. On a KiCad board without explicit pair declarations,
      // scoped diff_pair_gap/diff_pair_uncoupled rules still export directly under their NetClass/layer scope.
      const anyPair=r.type==="diffPairsRouting"&&side1?.kind!=="diffpair"&&side1?.kind!=="diffpairclass";
      let ruleBody=body,pair="";
      if(anyPair&&!pairs.length){
        const dpOnly=body.filter(x=>!x.startsWith("(constraint track_width "));
        const proWidthOk=(r.widthMin||0)<=minTrackWidth&&r.widthMax==null;
        const proOnly=!layer&&(side1?.kind==="all"||side1?.kind==="netclass")&&proWidthOk&&(r.gapMin||0)===0&&(r.gapMax==null||r.gapMax>=1000)&&r.maxUncoupled==null&&(r.widthPreferred!=null||r.gapPreferred!=null);
        if(proOnly){
          observer?.observed(doc,r,"Design rule","kept",side1?.kind==="all"?"Board default differential pair settings.":"Net class differential pair settings.");
          continue;
        }
        if(scopes.isAll(firstScope)||!dpOnly.length){
          skip(r,"differential pair rules on a board without a pair");continue;
        }
        if(body.length>dpOnly.length&&!proWidthOk){
          const sameWidth=byType("width").some(w=>w.scope?.source===r.scope?.source&&Math.abs((w.min??0)-(r.widthMin??0))<1e-9&&(w.max??null)===(r.widthMax??null));
          if(!sameWidth)notes.push("Differential pair track width bounds were omitted because the board has no declared differential pairs.");
        }
        ruleBody=dpOnly;
      }else if(anyPair){
        pair=netsCond([...new Set(pairs.flatMap(p=>[p.positive,p.negative]))],"A");
        if(pair==null){skip(r,"differential pair rules where a net has quotes in its name");continue;}
      }
      const cond=[a,b,via,pair].filter(Boolean).join(" && ");
      const byNet=!viaHole&&!layer&&!/\.(?!NetName\b|NetClass\b)\w/.test((a+b).replace(/'[^']*'/g,""));
      written.push({r,body:ruleBody,cond,layer,byNet,beyond:[...beyond],notes:notes.splice(noteAt)});
    }
    // The .kicad_dru holds what the project file does not say. There a clearance replaces a zone's own, where a class's
    // or the board's only raises it.
    function customRules(){
      const byId=rules=>new Map(Object.values(R.compiled(doc,{project,rules}).byType).flat().map(r=>[r.id,r])),compiled=byId({...set,list:written.map(w=>w.r)}),whole=byId(set);
      // KiCad takes a net's values from the first of its classes: the lowest priority number, then the name.
      const classOfNet=new Map(),order=c=>c.priority??-1;
      for(const c of kicadClasses.slice(1).sort((a,b)=>order(b)-order(a)||(a.name<b.name?1:-1)))for(const net of c.nets)classOfNet.set(net,c);
      // One subject for the nets that no rule and no class tells apart. sides: the rules whose first and second scope hold it.
      const subjects=new Map();
      for(const net of ["",...netNames]){
        const c=classOfNet.get(net)||def,sides=written.map(({r,byNet})=>{const m=byNet&&compiled.get(r.id);return m?[m.m1({net}),!m.m2||m.m2({net})]:[true,true];});
        subjects.set(c.name+"\u0000"+sides.map(([a,b])=>2*a+b).join(""),{c,sides});
      }
      const all=[...subjects.values()],same=(a,b)=>Math.abs((a??0)-(b??0))<1e-9;
      const boundKeys=w=>w.body.flatMap(x=>{const kind=x.split(" ")[1],tags=[...x.matchAll(/\((min|opt|max)\s/g)].map(m=>kind+":"+m[1]);return tags.length?tags:[kind];});
      const holds=(k,x,y)=>x.sides[k][0]&&y.sides[k][1]||y.sides[k][0]&&x.sides[k][1];
      // Whether the project file gives a rule's values to the nets of two subjects.
      const classGap=(x,y)=>Math.max(x.c.clearance,y.c.clearance,limits.min_clearance),SAYS={clearance:(r,x,y)=>same(r.gap,classGap(x,y)),
        width:(r,{c})=>r.max==null&&same(r.min,limits.min_track_width)&&(r.preferred==null||same(r.preferred,c.track_width)),
        viaStyle:(r,{c})=>r.diameterMax==null&&r.holeMax==null&&(r.diameterMin==null||same(r.diameterMin,limits.min_via_diameter))&&(r.holeMin==null||same(r.holeMin,limits.min_through_hole_diameter))&&
          (r.diameterPreferred==null||same(r.diameterPreferred,c.via_diameter))&&(r.holePreferred==null||same(r.holePreferred,c.via_drill)),
        diffPairsRouting:(r,{c})=>(r.gapMin||0)===0&&(r.gapMax==null||r.gapMax>=1000)&&r.maxUncoupled==null&&r.widthMax==null&&(r.widthMin||0)<=limits.min_track_width&&
          (r.widthPreferred==null||same(r.widthPreferred,c.diff_pair_width))&&(r.gapPreferred==null||same(r.gapPreferred,c.diff_pair_gap)),
        holeSize:r=>r.max==null&&same(r.min,limits.min_through_hole_diameter),holeToHole:r=>same(r.gap,limits.min_hole_to_hole),
        annularRing:r=>same(r.min,limits.min_via_annular_width),boardOutlineClearance:r=>same(r.gap,limits.min_copper_edge_clearance)};
      const VALUES=["diameterMin","diameterPreferred","holeMin","holePreferred"];
      const hides=(o,r)=>o.type===r.type&&(r.type!=="viaStyle"||VALUES.every(v=>r[v]==null||o[v]!=null));
      // From the least of them: a rule stays where one below it that stays would hold instead.
      written.forEach((w,i)=>{
        const {r}=w,says=w.byNet&&SAYS[r.type],at=written.map((v,k)=>k);w.below=!!whole.get(r.id)?.replaces;if(!says)return;
        const myBounds=boundKeys(w);
        const over=at.filter(k=>k>i&&written[k].byNet&&hides(written[k].r,r)),
          under=at.filter(k=>k<i&&!written[k].said&&boundKeys(written[k]).some(b=>myBounds.includes(b)));
        const firsts=all.filter(x=>x.sides[i][0]),seconds=R.types[r.type].two?all.filter(y=>y.sides[i][1]):null;
        const every=test=>firsts.every(x=>seconds?seconds.every(y=>test(x,y)):test(x,x)),hidden=(x,y)=>over.some(k=>holds(k,x,y));
        const saysBoard=(r.type==="holeSize"&&!w.below&&every((x,y)=>says(r,x,y)&&!under.some(k=>holds(k,x,y)))&&over.every(k=>!same(written[k].r.min,r.min)||written[k].r.max!=null))||
          (r===boardVia&&!w.below&&every((x,y)=>says(r,x,y)&&!under.some(k=>holds(k,x,y)))&&over.every(k=>!same(written[k].r.diameterMin,r.diameterMin)||written[k].r.diameterMax!=null));
        w.idle=!saysBoard&&every(hidden);w.said=w.idle||saysBoard||!w.below&&every((x,y)=>hidden(x,y)||says(r,x,y)&&!under.some(k=>holds(k,x,y)));
      });
      const out=[],write=(name,cond,layer,body)=>{
        name=String(name).replace(/["\\\n]/g,"_");while(seen.has(name))name+="_";seen.add(name);
        const layerClause=layer?"\n  (layer "+(layer==="outer"||layer==="inner"?layer:q(layer))+")":"";
        out.push("(rule "+q(name)+(cond?"\n  (condition "+q(cond)+")":"")+layerClause+body.map(x=>"\n  "+x).join("")+")");
        return name;
      };
      // A zone keeps its own clearance where a smaller one is written: the same rule again, for zones with that clearance.
      // KiCad does not hold a zone's clearance to bare holes, Waffle does for its own pours.
      const pours=doc.items.filter(o=>o.kind==="polygon"&&!o.cutout&&inRange(o.clearance)),zones=new Map(pours.map(o=>[+n(o.clearance),false]));
      for(const o of pours)if(o.clearanceMode!=="minimum")zones.set(+n(o.clearance),true);
      // Not for the zones of a KiCad board and a rule that goes below another: there it replaces their clearance here too (rules.js replaces).
      const besideZones=(name,cond,layer,gap,hole,below,canZone=true)=>{
        if(!canZone)return;
        for(const [own,holes] of [...zones].filter(([,ours])=>ours||!below).sort((a,b)=>a[0]-b[0])){
          const zone=X=>"("+X+".Type == 'Zone' && "+X+".Clearance == "+mm(own)+")",min=" (min "+mm(own)+"))",
            body=[own>gap&&"(constraint clearance"+min,holes&&own>hole&&"(constraint hole_clearance"+min].filter(Boolean);
          if(body.length)write(name+" (zones of "+mm(own)+")",[cond,"("+zone("A")+" || "+zone("B")+")"].filter(Boolean).join(" && "),layer,body);
        }
      };
      besideZones("Hole clearance","","",Infinity,holeClearance);
      for(const {r,body,cond,layer,beyond,notes:told,said,idle,below} of written){
        if(idle){skip(r,"rules without effect: they match no net, or rules above them hold every net they match");continue;}
        observer?.observed(doc,r,"Design rule",told.length||beyond.length&&!said?"approximated":"kept",told[0]);
        notes.push(...told);
        const rest=said?body.filter(x=>x.startsWith("(constraint hole_clearance ")):body;
        if(!rest.length)continue;
        const name=write(r.name||r.type,cond,layer,rest);
        if(beyond.length)notes.push("In KiCad the rule "+name+" cannot tell apart: "+beyond.slice(0,6).join(", ")+(beyond.length>6?" and "+(beyond.length-6)+" more":"")+".");
        if(r.type==="clearance")besideZones(name,cond,layer,said?Infinity:r.gap,ownHoleGap(r)?holeGap(r):Infinity,below,sideAllowsZone(r.scope)||sideAllowsZone(r.scope2));
      }
      return out;
    }
    // Net classes: each class's clearance, track width, via and pair sizes as the rules give them for one of its nets.
    // A probe net that belongs to the class (and to no net-specific rule) reads the class's values.
    // A KiCad routing class applies to every object on its net. A component, layer, bound
    // reference or two independently scoped clearance partners cannot set this class-wide size.
    const netRules = {...set,list:list.filter(r => {
      const first = scopes.toSelector(r.scope), second = r.scope2 && scopes.toSelector(r.scope2);
      return condition(r.scope,"A") !== null && (!r.scope2 || condition(r.scope2,"B") !== null &&
        (first?.kind === "all" || second?.kind === "all"));
    })};
    const PROBE="\u0000kicad-class-probe",probe=new Map();
    const resolveFor=cls=>{
      if(!probe.has(cls)){
        const c={...classes};
        if(cls)c[cls]=[...(c[cls]||[]),PROBE];
        probe.set(cls,R.resolver(doc,{project,rules:{...netRules,netClasses:c}}));
      }
      return probe.get(cls);
    };
    const valueFor=(t,cls,key,fallback)=>{const v=resolveFor(cls)(t,{net:PROBE})?.[key];return Number.isFinite(v)&&v>0?v:fallback;};
    const viaFor=(resolve,net)=>{
      const {diameter,drill}=resolve.viaLimits(net);
      const pref=resolve("viaStyle",{net,kind:"via"});
      const vd=pref?.diameterPreferred>0?pref.diameterPreferred:diameter;
      const vh=pref?.holePreferred>0?pref.holePreferred:drill;
      return {via_diameter:vd??undefined,via_drill:vh??undefined};
    };
    const netResolve=resolveFor("");
    const sameVia=(a,b)=>a.via_diameter===b.via_diameter&&a.via_drill===b.via_drill;
    const classOf=(name,net)=>({name,nets:[],clearance:valueFor("clearance",net,"gap",0),track_width:(()=>{const w=valueFor("width",net,"preferred",null);return w??valueFor("width",net,"min",.25);})(),
      ...viaFor(resolveFor(net),PROBE),
      diff_pair_width:valueFor("diffPairsRouting",net,"widthPreferred",null)??valueFor("diffPairsRouting",net,"widthMin",.2),diff_pair_gap:valueFor("diffPairsRouting",net,"gapPreferred",null)??valueFor("diffPairsRouting",net,"gapMin",null),
      wire_width:6,bus_width:12,line_style:0,pcb_color:"rgba(0, 0, 0, 0.000)",schematic_color:"rgba(0, 0, 0, 0.000)"});
    const def=classOf("Default",""),assigned=new Set(),patterns=[],kicadClasses=[def];
    const netValue=(t,net,key)=>{const v=netResolve(t,{net})?.[key];return Number.isFinite(v)&&v>0?v:null;};
    const netWidth=net=>netValue("width",net,"preferred")??netValue("width",net,"min");
    // A KiCad class clearance is one net's own: the net's own clearance rule (as a KiCad import writes a
    // class), not the pair clearance against an unnamed object, which the board-wide rule can raise.
    const netClearance=net=>byType("clearance").find(r=>{const s=scopes.toSelector(r.scope);return s?.kind==="net"&&s.value===net&&(!r.scope2||scopes.isAll(r.scope2));})?.gap??netValue("clearance",net,"gap");
    // A value every member of a class has (net rules, as a KiCad import writes a class) is the class's.
    // Only members on this board count: a schematic net class directive can name a net the board
    // does not have, and that net has no routing rule of its own.
    const shared=values=>values.length&&values.every(v=>v!=null&&v===values[0])?values[0]:null,onBoard=new Set(netNames);
    // The rule a class has to itself, as a KiCad import writes one: without the classes that come before it, and with a
    // clearance below Default's only among the classes that have one.
    const classRule=(type,name)=>{
      const own=scopes.selector("netclass",name).source.replace(/^object /,"");
      return byType(type).find(r=>(r.scope.source==="object "+own||r.scope.source.startsWith("object where "+own+" and not "))&&
        (!r.scope2||scopes.isAll(r.scope2)||r.gap<def.clearance&&r.scope2.source.includes(own)));
    };
    const ranks=new Map();
    for(const r of byType("width")){const s=scopes.toSelector(r.scope);if(s?.kind==="netclass"&&!ranks.has(s.value))ranks.set(s.value,ranks.size);}
    for(const [name,members] of Object.entries(classes)){
      if(/^default$/i.test(name)||/^all nets$/i.test(name))continue;
      const c=classOf(name,name);c.nets=members.slice();
      if(ranks.has(name))Object.assign(c,{priority:ranks.get(name)});
      const routed=c.nets.filter(v=>onBoard.has(v)), ownWidth=classRule("width",name), ownDp=classRule("diffPairsRouting",name);
      c.track_width=ownWidth?.preferred??shared(routed.map(netWidth))??c.track_width;
      c.clearance=classRule("clearance",name)?.gap??shared(routed.map(netClearance))??c.clearance;
      if(c.diff_pair_gap==null&&ownDp?.gapPreferred>0)c.diff_pair_gap=ownDp.gapPreferred;
      if(ownDp?.widthPreferred>0&&valueFor("diffPairsRouting",name,"widthPreferred",null)==null)c.diff_pair_width=ownDp.widthPreferred;
      const ownVia=classRule("viaStyle",name), sizes=ownVia?.diameterPreferred!=null||ownVia?.holePreferred!=null?[]:routed.map(net=>viaFor(netResolve,net));
      if(sizes.length&&sizes.every(size=>sameVia(size,sizes[0])))Object.assign(c,sizes[0]);
      else if(sizes.some(size=>!sameVia(size,c)))notes.push("Net-specific via preferences inside "+name+" are carried by the custom rules.");
      for(const v of c.nets){assigned.add(v);patterns.push({netclass:name,pattern:v});}
      kicadClasses.push(c);
    }
    // Nets outside every class whose net-specific rules give other routing sizes than the
    // Default class (KiCad imports, older rule sets) get a class per distinct set of sizes, so
    // KiCad's router and Waffle's importer see them as well as the .kicad_dru does.
    const KEYS=["clearance","track_width","via_diameter","via_drill"],own=new Map();
    for(const net of netNames){
      if(assigned.has(net)||!sq(net))continue;
      const c={...def,clearance:netClearance(net)??def.clearance,track_width:netWidth(net)??def.track_width,
        ...viaFor(netResolve,net)};
      if(KEYS.every(k=>c[k]===def[k]))continue;
      const key=KEYS.map(k=>c[k]).join("/");
      if(!own.has(key)){c.name="Waffle net rules "+(own.size+1);c.nets=[];own.set(key,c);kicadClasses.push(c);}
      own.get(key).nets.push(net);patterns.push({netclass:own.get(key).name,pattern:net});assigned.add(net);
    }
    const ownNets=[...own.values()].reduce((s,c)=>s+c.nets.length,0);
    if(own.size)notes.push(own.size+" net class"+(own.size===1?"":"es")+" named “Waffle net rules …” carry net-specific routing sizes ("+ownNets+(ownNets===1?" net).":" nets)."));
    // KiCad holds the two nets of a pair to the pair's gap where it is the smaller: 0 would let their pours touch.
    for(const c of kicadClasses)c.diff_pair_gap??=c.clearance;
    // KiCad's board minimum holds every object: only a rule for all of them sets one, no higher than any other rule
    // allows, and it is 0 without one, where KiCad would take a limit of its own.
    const floor=(t,key)=>allOf(t)?Math.min(...byType(t).map(r=>r[key]??0)):0,wide=(t,key)=>allOf(t)?.[key]??0;
    // A gap of a micrometre is how the KiCad import writes KiCad's 0: it still finds an overlap.
    const silkGap=allOf("silkToSilk")?.gap;
    const viaBounds=byType("viaStyle").filter(r=>r.diameterMin!=null||r.diameterMax!=null);
    const boardVia=viaBounds.findLast(r=>scopes.isAll(r.scope)&&r.diameterMax==null);
    const viaFloor=boardVia?boardVia.diameterMin??0:viaBounds.some(r=>scopes.isAll(r.scope))?Math.min(...viaBounds.map(r=>r.diameterMin??0)):0;
    const film=(type,name)=>{const v=allOf(type)?.expansion??0;if(inRange(v))return v;notes.push(name+" mask expansion exceeds KiCad's ±2147.483647 mm range and was reset to 0.");return 0;};
    const mask=film("solderMask","Solder"),paste=film("pasteMask","Paste");
    out.film={mask,paste};out.setup="(pad_to_mask_clearance "+n(mask)+")"+(paste?" (pad_to_paste_clearance "+n(paste)+")":"");
    if(byType("solderMask").length>1||byType("pasteMask").length>1)notes.push("Scoped solder and paste mask expansion rules are not transferred; the board-wide values are.");
    const boardHole=byType("holeSize").findLast(r=>scopes.isAll(r.scope)&&r.max==null);
    const limits={min_clearance:floor("clearance","gap"),min_track_width:floor("width","min"),min_hole_clearance:holeClearance,
      min_via_diameter:viaFloor,min_through_hole_diameter:boardHole?boardHole.min??0:floor("holeSize","min"),min_microvia_diameter:0,min_microvia_drill:0,
      min_text_height:0,min_text_thickness:0,min_resolved_spokes:floor("polygonConnect","minEntries"),min_hole_to_hole:wide("holeToHole","gap"),
      min_copper_edge_clearance:wide("boardOutlineClearance","gap"),min_via_annular_width:wide("annularRing","min"),min_silk_clearance:silkGap>.001?silkGap:0,
      solder_mask_clearance:mask};
    const rules=customRules();
    for(const [why,names] of skipped){
      const k=names.length;
      notes.push(k+" design rule"+(k===1?"":"s")+" not transferred: "+why+" ("+names.slice(0,12).join(", ")+(k>12?" and "+(k-12)+" more":"")+").");
    }
    const pro={board:{design_settings:{defaults:{},rules:limits,
      track_widths:[],via_dimensions:[],diff_pair_dimensions:[]}},
      meta:{filename:base+".kicad_pro",version:1},
      // KiCad reads a pattern as a wildcard and as a regular expression; a net's own name is neither.
      net_settings:{classes:kicadClasses,meta:{version:3},netclass_patterns:patterns.map(({netclass,pattern})=>({netclass,pattern:pattern.replace(/[\\^$.|?*+()[\]]/g,"\\$&")}))},
      sheets:[],text_variables:{}};
    const dpNames=pairs.filter(p=>!/(?:[_\-.]?(?:P|N)|\+|-)$/i.test(p.positive)||!/(?:[_\-.]?(?:P|N)|\+|-)$/i.test(p.negative));
    if(pairs.length)notes.push(pairs.length+" differential pair"+(pairs.length===1?"":"s")+" exported as rules on their nets."+(dpNames.length?" KiCad pairs nets by name (…P/…N or …+/…−); rename "+dpNames.slice(0,3).map(p=>p.name).join(", ")+(dpNames.length>3?" …":"")+" for its router.":""));
    out.files.push({ext:".kicad_pro",content:JSON.stringify(pro,null,2)+"\n",pro});
    if(rules.length)out.files.push({ext:".kicad_dru",content:"(version 1)\n"+rules.join("\n")+"\n"});
    return out;
  }
  function exportBoard(project,requested,observer,name=""){
    const doc=docFor(project,requested);if(doc?.kind!=="pcb")throw Error("Choose a PCB layout to export.");
    const defs=new Map(project.library.map(d=>[d.id,d])),notes=notebook(),nets=new Set(),inner=new Set(),users=new Set(),layers=new Set(),copperUsed=new Set();
    const counts={footprints:0,components:0,standalonePads:0,pads:0,vias:0,segments:0,arcs:0,graphics:0,outlineEdges:0,zones:0,zoneFills:0,keepouts:0,teardrops:0,dimensions:0};
    const addNote=observer?observer.diagnostics(notes.add):notes.add;
    const padNet=(part,pad)=>part?.pinNets?.[pad.number]??pad.net??"";
    const addCu=l=>{if(isCu(standardLayer(l)))copperUsed.add(l);};
    const addPadLayers=(p,isPart=false)=>{
      layers.add(p.layer).add(p.fromLayer).add(p.toLayer);
      if(!isPart){
        addCu(p.layer);addCu(p.fromLayer);addCu(p.toLayer);
        if(p.padStack&&typeof p.padStack==="object")for(const [k,row] of Object.entries(p.padStack)){
          layers.add(k);
          if(row&&!row.holeOnly&&((row.diameter??0)>0||(row.w??0)>0&&(row.h??0)>0))addCu(k);
        }
      }
      for(const bd of A.backdrillsOf(p)){layers.add(bd.toLayer);addCu(bd.toLayer);}
    };
    for(const item of doc.items){
      if(item.net)nets.add(item.net);
      const isPart=item.kind==="part",isNonCuArea=item.cutout===true||item.keepout===true;
      if(isPart||isNonCuArea)layers.add(item.layer);
      else addPadLayers(item,false);
      const g=A.placedFootprint(defs,item,doc);
      for(const pad of g?.pads||[]){const net=padNet(item,pad);if(net)nets.add(net);addPadLayers(pad,false);}
      for(const s of g?.shapes||[]){if(s.net)nets.add(s.net);layers.add(s.layer);if(!s.cutout&&!s.keepout)addCu(s.layer);}
      for(const labels of [item.boardLabels,item.hiddenBoardLabels])for(const label of labels||[])layers.add(label.layer);
    }
    for(const l of layers){const mapped=standardLayer(l),m=/^In(\d+)\.Cu$/.exec(mapped||"");if(m)inner.add(+m[1]);if(/^User\.\d\d$/.test(mapped))users.add(mapped);}
    for(const r of WaffleCopper.regions(doc)){if(r.net)nets.add(r.net);if(r.polygon==null)addCu(r.layer);}
    const names=["",...[...nets].sort()],netId=new Map(names.map((s,i)=>[s,i]));
    // A stored layer stack sets the copper count, plane layers, thickness and (setup (stackup)).
    const stack=doc.stackup!=null&&globalThis.WaffleStackup?.stored(doc)?WaffleStackup.kicad(doc,defs):null;
    const maxInner=inner.size?Math.max(...inner):0;
    const singleLayer=!!stack&&stack.copper.length===1&&maxInner===0&&!(stack.copper[0][1]==="F.Cu"&&copperUsed.has("Bottom"))&&!(stack.copper[0][1]==="B.Cu"&&copperUsed.has("Top"));
    const stackInner=stack?Math.max(0,stack.copper.length-2):0;
    const innerWanted=singleLayer?0:2*Math.ceil(Math.max(stackInner,maxInner)/2),innerCount=Math.min(30,innerWanted),useStack=!!stack?.stackup&&stack.copper.length===(singleLayer?1:innerCount+2);
    if(innerWanted>30)addNote("KiCad supports at most 32 copper layers: this board has "+(innerWanted+2)+"; In31.Cu and deeper were left out, so objects on Inner 31 and below are missing.");
    const drawing=[...tech,...[...users].sort()];
    const layerList=singleLayer?[stack.copper[0].slice(0,3),...drawing.map((l,i)=>[32+i,l,"user"])]:[[0,"F.Cu",useStack?stack.copper[0][2]:"signal"]];
    if(!singleLayer){
      for(let i=1;i<=innerCount;i++)layerList.push([i,"In"+i+".Cu",useStack?stack.copper[i][2]:"signal"]);
      layerList.push([31,"B.Cu",useStack?stack.copper.at(-1)[2]:"signal"],...drawing.map((l,i)=>[32+i,l,"user"]));
    }
    // The designer's names of the drawing layers.
    const userNames=new Map();
    for(const [key,name] of Object.entries(doc.layerNames||{})){const l=fieldLayer(key);if(name&&drawing.includes(l))userNames.set(l,name);}
    const copperLayers=layerList.filter(([,name])=>isCu(name)).map(([,name])=>name);
    const rows=[],boardObjects=[];
    const schematicLinks=new Map(),boardLinkCounts=new Map();
    for(const sheet of project.documents.filter(d=>d.kind==="schematic")){
      for(const part of sheet.items.filter(i=>i.kind==="part"&&i.link)){
        // The sections of a part share one link, and KiCad takes the path of the first. Other parts with one link are ambiguous.
        const held=schematicLinks.get(part.link),n=A.unitOf(part)||1,m=held&&(A.unitOf(held.part)||1);
        if(held===undefined||held&&held.part.ref===part.ref&&n<m)schematicLinks.set(part.link,{sheet,part});
        else if(held&&(held.part.ref!==part.ref||n===m))schematicLinks.set(part.link,null);
      }
    }
    // A footprint's path is its symbol's sheet path below the root sheet, then the symbol's UUID. A part
    // on a sheet placed more than once links to one placement (link@instance, import-kicad.js channels).
    const {hierarchy}=projectSheets(project,""),sheetRepeats=new Map();
    function symbolPath(link){
      const at=link.indexOf("@"),linked=schematicLinks.get(at<0?link:link.slice(0,at));
      if(!linked)return null;
      // A sheet outside the root's hierarchy is not a KiCad sheet path: its symbol keeps the bare UUID.
      if(!sheetRepeats.has(linked.sheet))sheetRepeats.set(linked.sheet,KR.repeatedSources(linked.sheet));
      const c=hierarchy.get(linked.sheet.id),own="/"+symbolUuid(linked.sheet,linked.part,sheetRepeats.get(linked.sheet));
      if(!c)return own;
      const k=at<0?(c.paths.length===1?0:-1):c.instances.findIndex(inst=>inst?.id===link.slice(at+1));
      return k<0?null:c.paths[k].split("/").slice(2).map(u=>"/"+u).join("")+own;
    }
    for(const part of doc.items.filter(i=>i.kind==="part"&&i.link))boardLinkCounts.set(part.link,(boardLinkCounts.get(part.link)||0)+1);
    // An object read from KiCad keeps its UUID on the first record written for it (once per file), and
    // the records written inside it (pads, footprint graphics) derive theirs from it: a board read back
    // writes the same UUIDs. Other records derive theirs from the board's and the object's Waffle IDs.
    const stamp=k=>KR.tstamp(KR.keyUuid(k)||uid(KR.sourceKey(k)?k:doc.id+"\u001f"+k)),repeated=KR.repeatedSources(doc);
    const own=(o,k)=>{const id=KR.sourceUuid(o,repeated);return id?KR.tstamp(id):stamp(k);};
    // A drawing read from KiCad goes back to its technical layer (F.Fab, courtyards, adhesive, Eco, Margin) by the
    // importer's projection (fieldLayer): the board's own when the board came from KiCad (its sourceName), a
    // footprint's when its definition did. Other boards' Mechanical 11-19 mean what their own tool said: omitted.
    const kicadBoard=/\.kicad_pcb$/i.test(doc.sourceName||"")||doc.layerConvention==="kicad"||doc.stackup?.source==="KiCad";
    let technical=kicadBoard;
    const kicadDefinition=def=>!!def&&(/\.kicad_(pcb|mod)$/i.test(def.sourceName||"")||def.source?.kind==="kicad-footprint"||def.layerConvention==="kicad");
    const R=globalThis.WaffleRules,ruleOf=(()=>{try{return R?.resolver?R.resolver(doc,{project}):null;}catch(e){addNote("Design rules could not be resolved ("+(e?.message||"error")+"); default clearances were used.");return null;}})();
    const rule=(type,o)=>{try{return ruleOf?.(type,o)||null;}catch(e){addNote("A design rule could not be evaluated ("+(e?.message||"error")+"); default clearances were used.");return null;}};
    const base=name||observer?.fileStem?.(doc)||nameFor(doc.name,""),design=designRules(doc,project,names.slice(1),base,observer,copperLayers);
    // The files of the parts' 3D models go beside the board, unless the board's file alone is asked for.
    const exported=observer?.primaryOnly?null:modelFolder(base,project,addNote);
    let kicad10NetGraphics=false;
    // Drawings on copper with a net: KiCad 10 native net-assigned copper polygons stay gr_poly with (net ...),
    // while other copper fills become solid zones (and stroked open lines become segments).
    function netCopper(o,parent,l,key){
      const place=ring=>parent?ring.map(p=>A.world(p,parent)):ring;
      if(o.points && !o.fill && o.width>0){
        segments(place(o.closed?[...o.points,o.points[0]]:o.points),o.width,l,o.net,key,parent?"":lock(o),null,opening(o,l));
        if(parent)addNote("Net-assigned footprint lines became board segments and move independently of their footprint.");
      }else if(o.fill&&!parent&&o.kicadNetGraphic===true&&!o.teardrop&&!/^teardrop:/.test(o.groupId||"")&&regionRings(o).length===1){
        const pts=openRing({points:regionRings(o)[0]});
        if(pts.length>=3){
          const open=opening(o,l),w=o.strokeOutline&&o.width>0?o.width:0;
          boardObjects.push("(gr_poly"+lock(o)+" "+KR.pts(pts)+" "+onLayer(l,open)+" (width "+n(w)+") (fill solid) (net "+(netId.get(o.net)||0)+") "+own(o,key)+")");
          counts.graphics++;kicad10NetGraphics=true;
          return;
        }
        addNote("Net-assigned copper fills or graphics without a native routed equivalent omitted.");
      }else if(o.fill&&copperZone(o,l,key,place)){
        if(parent)addNote("Net-assigned footprint copper became board zones and moves independently of its footprint.");
      }else addNote("Net-assigned copper fills or graphics without a native routed equivalent omitted.");
    }
    // ---- zones: polygon pours, cut-outs, net-assigned copper fills and teardrops ----
    // The copper a zone is saved with is what the fabrication outputs plot (polygon-pour.js
    // outputCopper), as the Altium writer saves it: the stored fill when it is the exact fill for the
    // board as it stands, else that fill made on a copy. A zone never poured stays unfilled.
    const sourcePour=doc.pcbDrawing?.sourceFill==="pour";
    const pours=(()=>{
      const drawing=doc.pcbDrawing,stored=WaffleCopper.regions(doc),engine=globalThis.WafflePolygonPour,archive=globalThis.WafflePCBPours;
      if(!sourcePour&&!stored.length&&!drawing?.sourceHatchSignature&&!Object.keys(drawing?.pourSignatures||{}).length&&!doc.items.some(i=>i.sourcePour!=null))return stored;
      if(engine&&archive)return engine.outputCopper(doc,defs,{project,...(sourcePour?{}:{evaluatedOnly:true})}).regions;
      if(archive?.matchesSignature(doc,defs,project))return stored;
      throw Error("Stored polygon copper could not be verified. Load the polygon pour engine before exporting this board.");
    })();
    // Lazy board copper & zone index for zone_layer_connections on vias/pads with removed lands.
    let boardCopper=null;
    const copperKeys=copperLayers.map(l=>KR.kicadLayerToWaffle(l));
    const buildBoardCopper=()=>boardCopper??=WaffleKiCadCopper.indexBoard(doc,{
      copperLayers:copperKeys,regions:pours,footprintOf:part=>A.placedFootprint(defs,part,doc),
      viaDiameter:(p,layer)=>WaffleViaStack.padOn(p,layer).diameter
    });
    function barrelJoins(o,parent,padIndex=null){
      const idx=buildBoardCopper(),RL=WaffleResolvedLand,via=o.kind==="via";
      const net=padNet(parent,o)||"",ownerId=parent?.id??o.id,partId=parent&&padIndex!=null?parent.id:null;
      const padAt=parent?A.world([o.x,o.y],parent):[o.x,o.y];
      const drillCore=via?[padAt]:RL.padDrillCore(o,parent),drillR=(o.drill||0)/2;
      const allowsZone=z=>{
        const ov=z.connectOverrides,style=ov&&(parent&&padIndex!=null
          ?(ov[parent.id+":#"+padIndex]??(o.number!=null&&o.number!==""?ov[parent.id+":"+o.number]:undefined))
          :ov[ownerId]);
        return (style??(via?z.viaConnectStyle:z.connectStyle))!=="none";
      };
      return (layer,land)=>{
        let core=drillCore,r=drillR,offset=false;
        if(via){r=Math.max(land?.w||0,o.drill||0)/2;}
        else if(land){
          const g=RL.fromSource(o,{...o,...land});
          if(g){const place=RL.place(g,parent);({core,r}=RL.core(g,place.at,place.angle,place.mirror));offset=Math.abs((g.x??o.x)-o.x)>1e-6||Math.abs((g.y??o.y)-o.y)>1e-6;}
        }
        const copper=idx.queryCopper(layer,net,core,r,ownerId,padAt,partId)||offset&&drillR>0&&idx.queryCopper(layer,net,drillCore,drillR,ownerId,padAt,partId);
        const zone=idx.queryZone(layer,net,core,r,allowsZone)||offset&&drillR>0&&idx.queryZone(layer,net,drillCore,drillR,allowsZone);
        return {copper,zone};
      };
    }
    // Solder mask over a via: KiCad before 9 has one setting for the board, which covers them (the plotter's default too).
    const M=globalThis.WaffleMaskOpenings,maskRules=M.rulesFor(doc,project);
    const opened=(o,parent,face)=>{const c=(o.kind==="via"?M.via:M.pad)(o,parent,face,maskRules);return c&&M.aperture(c,o.kind==="via"?M.padGeom("circle",c.land,c.land):M.padLand(o,face),M.DEFAULTS,maskRules?.defaultExpansion)?c:null;};
    const viaFaces=o=>M.FACES.map(face=>opened(o,null,face));
    // The records of one footprint or board drawing (kicad-footprint.js), over what only a board has.
    const target={note:addNote,id:stamp,counts,copper:copperLayers,doc,precision:observer?.precision,
      layer:raw=>technical?fieldLayer(raw):standardLayer(raw),netId:net=>netId.get(net),padNet,netCopper,
      planes:WaffleCopper.planeLayers(doc),covered:(o,parent,face)=>!opened(o,parent,face),barrelJoins,
      film:design.film};
    const {pad,viaStack,graphic,text,zone,ruleArea,attributes,netTies}=globalThis.WaffleKiCadFootprint.writer(target);
    // What only KiCad 9's version of the file holds; without any of it the file stays readable by KiCad 6.
    const drilled=doc.items.flatMap(i=>i.kind==="part"?(A.placedFootprint(defs,i,doc)?.pads||[]).map((p,idx)=>[p,i,idx]):i.kind==="pad"||i.kind==="via"?[[i,null,null]]:[]);
    const openVias=drilled.some(([o])=>o.kind==="via"&&viaFaces(o).some(Boolean)),stacks=drilled.some(([o,parent,idx])=>stacked(target,o,parent,idx));
    const openLines=doc.items.some(i=>(i.kind==="part"?A.placedFootprint(defs,i,doc)?.shapes||[]:[i]).some(o=>o.maskExpansion!==undefined&&!(o.fill&&o.net)&&opening(o,standardLayer(o.layer))!==undefined));
    const knockouts=doc.items.some(i=>(i.kind==="part"?A.placedFootprint(defs,i,doc)?.shapes||[]:[i]).some(o=>(o.kind==="label"||o.kind==="text")&&o.inverted===true&&!o.frame&&o.font!=="barcode"));
    target.modern=openVias||stacks||openLines||users.size>0||knockouts;
    if(target.modern)addNote("This board needs KiCad 9 or later: only its format holds "+[stacks&&"pads and vias with a land of their own on each layer",openVias&&"vias open in the solder mask",openLines&&"solder mask openings that follow a track or drawing",users.size&&"drawings on User.10 or above",knockouts&&"knockout text"].filter(Boolean).join(", ")+".");
    function segments(points,width,layer,net,key,locked="",source,open){
      if(!isCu(layer)||!(width>0)){addNote("Tracks with an unresolved copper layer or zero width omitted.");return;}
      for(let i=1,first=true;i<points.length;i++){
        const a=point(points[i-1]),b=point(points[i]);if(points.length>2&&a===b)continue;
        const id=first?own(source,key+"/segment/"+i):stamp(key+"/segment/"+i);first=false;
        boardObjects.push("(segment"+locked+" (start "+a+") (end "+b+") (width "+n(width)+") "+onLayer(layer,open)+" (net "+(netId.get(net)||0)+") "+id+")");counts.segments++;
      }
    }
    function track(o){
      const layer=standardLayer(o.layer);if(!layer)addNote("Track on unsupported layer "+String(o.layer||"(unset)")+" omitted.");
      if(Number.isFinite(o.pasteExpansion))addNote("Solder paste openings over tracks and drawings were left out.");
      const through=isCu(layer)&&o.width>0&&arcThrough(o),open=opening(o,layer);
      if(through){boardObjects.push("(arc"+lock(o)+" "+through+" (width "+n(o.width)+") "+onLayer(layer,open)+" (net "+(netId.get(o.net)||0)+") "+own(o,o.id+"/arc")+")");counts.arcs++;return;}
      segments(o.points,o.width,layer,o.net,KR.keyOf(o,repeated),lock(o),o,open);
    }
    // On a board with an open via, each via names the faces its mask covers.
    function tenting(o){
      const open=viaFaces(o),covered=["front","back"].filter((_,i)=>!open[i]);
      if(open.some(c=>c&&Math.abs((c.ownExpansion??c.ruleExpansion??maskRules?.defaultExpansion??target.film.mask)-target.film.mask)>1e-6))addNote("KiCad opens the solder mask over a via by the board's expansion: vias with one of their own take it.");
      return covered.length?" (tenting "+covered.join(" ")+")":"";
    }
    function via(o,p,key,parent=null,padIndex=null){
      if(o.backdrill||(o.ipc4761&&o.ipc4761!=="none"))addNote("Via back-drill and IPC-4761 protection are not transferred. Recreate them in KiCad.");
      const where=n(p[0])+", "+n(p[1])+" mm";
      if(!(o.diameter>0)||!(o.drill>0)){addNote("Vias without a land or a drill omitted.",where);return;}
      if(o.drill>=o.diameter)addNote("Vias whose hole is as large as their land were kept: they have no annular ring.",where);
      const hasSpan=o.fromLayer!=null||o.toLayer!=null;
      let a=hasSpan?standardLayer(o.fromLayer):"F.Cu",b=hasSpan?standardLayer(o.toLayer):"B.Cu";
      if(!isCu(a)||!isCu(b)||a===b){addNote("Vias with ambiguous layer spans omitted.");return;}
      const ord=l=>l==="F.Cu"?0:l==="B.Cu"?31:+l.slice(2,-3);
      if(ord(a)>ord(b))[a,b]=[b,a];const blind=a!=="F.Cu"||b!=="B.Cu";
      if(blind)addNote("Blind or buried via spans are preserved. Confirm via construction and drill technology.");
      const {size,stack}=viaStack(parent?o:{...o,x:p[0],y:p[1]},parent,padIndex);
      boardObjects.push("(via"+(o.microvia?" micro":blind?" blind":"")+lock(o)+" "+at(p)+" (size "+n(size)+") (drill "+n(o.drill)+") (layers "+q(a)+" "+q(b)+")"+(openVias?tenting(o):"")+" (net "+(netId.get(o.net)||0)+")"+stack+" "+own(o,key)+")");counts.vias++;
    }
    const MAX_FILL_POINTS=400000;let fillPoints=0;
    // A pour region keeps its true arcs as runs over sparse vertices (pcb-pours.js contourEdges), and the
    // Gerber plots them as arcs. A filled_polygon holds points only, so each arc is written as chords within
    // half a micrometre of it (the pour engine allows a track arc's chords 1 um, TRACK_CHORD_ERROR).
    const FILL_CHORD=.0005,curves=globalThis.WaffleGeometryCurves;
    // A ring whose arcs cannot be followed (the curve engine's point budget, or any other refusal) keeps its stored vertices.
    const fillRing=(edges,stored,chorded)=>{
      try{const r=curves.project(edges,FILL_CHORD,{closed:true});if(r.length>1&&A.same(r[0],r.at(-1)))r.pop();return r;}
      catch{chorded.value=true;return stored;}
    };
    const itemsById=new Map();
    for(const x of doc.items)if(!itemsById.has(x.id))itemsById.set(x.id,x);
    const poursByPolygon=new Map();
    for(const r of pours){
      if(r.polygon==null)continue;
      let byLayer=poursByPolygon.get(r.polygon);if(!byLayer)poursByPolygon.set(r.polygon,byLayer=new Map());
      let list=byLayer.get(r.layer);if(!list)byLayer.set(r.layer,list=[]);
      list.push(r);
    }
    // A pour, or the pour of a poured region.
    const pourName=o=>{const p=o.kind==="polygon"?o:itemsById.get(o.polygon);return p?.name||((p?.net||o.net||"No net")+" on "+(p?.layer||o.layer||"?"));};
    const contours=region=>WafflePCBPours.contours(region).map(xy=>{const r=[];for(let i=0;i<xy.length;i+=2)r.push([xy[i],xy[i+1]]);return r;});
    function storedFill(region){
      try{
        const stored=contours(region);
        let rings=stored;
        if(region.arcs?.length&&curves){
          const chorded={value:false};
          try{rings=WafflePCBPours.contourEdges(region).map((edges,i)=>fillRing(edges,stored[i],chorded));}catch{rings=stored;chorded.value=true;}
          if(chorded.value)addNote("The arcs of pour "+pourName(region)+" were saved as the chords between their stored points: along them the saved copper differs from the outputs' by the gap between each chord and its arc.");
        }
        const one=rings.length===1?rings[0]:fracture(rings);
        if(!one||one.length<3)return null;
        if((fillPoints+=one.length)>MAX_FILL_POINTS){addNote("Stored zone fills beyond "+MAX_FILL_POINTS+" vertices were left out; refill zones in KiCad (Edit › Fill All Zones, B).");return null;}
        return one;
      }catch{addNote("A stored pour fill could not be read and was left out; refill zones in KiCad.");return null;}
    }
    // KiCad fills higher priorities first; Waffle pours lower pour indices first. Pour indices
    // that are already 0, -1, -2 … (KiCad imports) map back exactly.
    const pourIndices=[...new Set(doc.items.filter(i=>i.kind==="polygon"&&!i.cutout).map(i=>+i.pourIndex||0))].sort((a,b)=>a-b);
    const exactPriority=pourIndices.every(v=>Number.isInteger(v)&&v<=0),pourIndexRank=new Map(pourIndices.map((v,i)=>[v,i]));
    const priorityOf=v=>exactPriority?-(+v||0):pourIndices.length-1-(pourIndexRank.get(+v||0)??-1);
    const topPriority=exactPriority?Math.max(0,...pourIndices.map(v=>-v))+1:pourIndices.length;
    const CONNECT={direct:"yes",none:"no"};
    // How each pad joins the pours of its net (polygon-pour.js connections), as KiCad says it: a zone has reliefs
    // on through-hole pads only where that is its nearest setting, and a pad has its own zone_connect where that
    // is not enough. One setting of a pad is for all its zones: a pad they join in different ways goes by theirs.
    const drilledOnly=new Set(),zoneConnect=new Map(),viaJoinNote=()=>addNote("KiCad zones always join vias directly: another via connect style was not transferred.");
    function padConnections(){
      const zones=doc.items.filter(o=>o.kind==="polygon"&&!o.cutout&&o.net&&isCu(standardLayer(o.layer)));
      // Only a pour with overrides joins a pad otherwise than its zone says: the nets of the others need no look.
      const joined=new Map(zones.filter(o=>Object.keys(o.connectOverrides||{}).length).map(o=>[o.net,new Set()]));
      if(!joined.size)return;
      const engine=globalThis.WafflePolygonPour,pads=new Map();
      if(!engine)throw Error("Load the polygon pour engine before exporting this board.");
      for(const i of doc.items){
        if(i.kind==="pad"||i.kind==="via")joined.get(i.net)?.add(i);
        else if(i.kind==="part")for(const pad of A.placedFootprint(defs,i,doc)?.pads||[])joined.get(padNet(i,pad))?.add(i);
      }
      const options={project,connect:engine.connectContext(doc,defs,{project})},connections=(o,items)=>engine.connections({...doc,items},defs,o,options);
      for(const o of zones.filter(o=>joined.has(o.net))){
        const own=o.connectStyle==="direct"||o.connectStyle==="none"?o.connectStyle:"relief",split=d=>d.kind==="th"?"relief":"direct",items=[...joined.get(o.net)];
        const keyOf=d=>d.id+"/"+d.slot,joins=connections(o,items),list=joins.filter(d=>d.kind!=="via").map(d=>({d,style:d.source==="auto"?own:d.style}));
        if(joins.some(d=>d.kind==="via"&&d.source==="override"&&d.style!=="direct"))viaJoinNote();
        // A connect rule is below a pad's own setting, but above the zone's.
        const set=new Set(list.map(({d})=>d.source==="override"&&d.id)),below=connections({...o,connectOverrides:undefined},items.filter(i=>set.has(i.id)));
        const ruled=new Map([...joins,...below].filter(d=>d.source==="rule").map(d=>[keyOf(d),d.style]));
        const others=by=>list.filter(({d,style})=>!ruled.has(keyOf(d))&&style!==by(d)).length,partly=own==="relief"&&others(split)<others(()=>own);
        if(partly)drilledOnly.add(o.id);
        for(const {d,style} of list){
          const key=keyOf(d);if(!pads.has(key))pads.set(key,{label:d.label,styles:new Set(),plain:true});
          const p=pads.get(key);p.styles.add(style);p.plain&&=style===(ruled.get(key)??(partly?split(d):own));
        }
      }
      for(const [key,p] of pads)if(!p.plain){
        if(p.styles.size===1)zoneConnect.set(key,["none","relief","direct"].indexOf([...p.styles][0]));
        else addNote("Pads that join the pours of their net in different ways follow each zone's own setting in KiCad.",p.label);
      }
    }
    padConnections();
    // An outline's points without the last one where that is the first again.
    const openRing=({points})=>{const ps=points||[];return ps.length>3&&point(ps[0])===point(ps.at(-1))?ps.slice(0,-1):ps;};
    function pour(o){
      if(o.cutout){boardObjects.push(...ruleArea(o,null,KR.keyOf(o,repeated,doc)));return;}
      const l=standardLayer(o.layer);
      if(!isCu(l)){addNote("Polygon pours on layers KiCad cannot map omitted.");return;}
      const pts=openRing(o);
      if(pts.length<3){addNote("Polygon pours with fewer than three vertices omitted.");return;}
      if(o.fillMode==="outline")addNote("KiCad has no pours of an outline alone: it fills them solid at the next refill.",pourName(o));
      if(o.shelved)addNote("Shelved polygon pours export as unfilled zones. KiCad has no shelving; refill or delete them there.");
      const style=o.connectStyle||"relief";
      if(style==="auto")addNote("Pours with the Auto (smart) connect style use thermal reliefs in KiCad. Per-pad direct connections need a zone_connection rule or pad override there.");
      if((o.viaConnectStyle||"direct")!=="direct")viaJoinNote();
      if(o.reliefEntries===2||o.reliefAngle===45)addNote("Two-spoke and 45° thermal reliefs export as KiCad's default four-spoke reliefs.");
      const clearance=o.clearance??rule("clearance",{net:o.net||"",layer:o.layer})?.gap??.2;
      const fills=(poursByPolygon.get(o.id)?.get(o.layer)||[]).map(storedFill).filter(Boolean).map(r=>[l,r]);
      if(!fills.length&&!o.shelved)addNote("Pours without saved copper are empty until KiCad fills its zones (Edit › Fill All Zones, B).",pourName(o));
      const island=o.removeDeadCopper===false?1:o.islandAreaThreshold>0?2:0;
      if(island===2)addNote("Zones with an island area threshold export as KiCad island_removal_mode 2 (unconnected islands only; Waffle removes small connected islands too).",pourName(o));
      const hatched=o.fillMode==="hatched";
      const minThickness=o.neckWidth>0?o.neckWidth:o.minPrimLength>0?Math.min(.25,Math.max(.01,o.minPrimLength)):sourcePour?(o.width>0?Math.min(.25,Math.max(.01,o.width)):.01):.25;
      boardObjects.push(zone({key:KR.keyOf(o,repeated,doc),layers:[l],net:o.net,locked:o.locked,name:o.name||"",priority:priorityOf(o.pourIndex),connect:drilledOnly.has(o.id)?"thru_hole_only":CONNECT[style]||"",clearance,
        minThickness,outline:pts,fills,
        fill:{gap:o.reliefAirGap??.254,bridge:o.reliefConductorWidth??.254,island,islandArea:o.islandAreaThreshold,
          hatch:hatched?{width:o.hatchWidth||.15,gap:Math.max(.01,(o.hatchPitch||.5)-(o.hatchWidth||.15)),angle:o.hatchAngle??45}:null}}));
      counts.zones++;if(fills.length)counts.zoneFills+=fills.length;
      if(o.pourOverSameNet===false)addNote("Pours that do not pour over same-net copper export with KiCad's default, which does.");
    }
    // Net-assigned filled copper (fills, regions, teardrops) has no KiCad graphic with a net:
    // it becomes a top-priority solid zone whose stored fill is exactly the source copper.
    function copperZone(o,l,key,place){
      const [outline,...voids]=regionRings(o),pts=place(openRing({points:outline})),holes=voids.map(place);
      if(pts.length<3)return false;
      const teardrop=o.teardrop===true||/^teardrop:/.test(o.groupId||"");
      boardObjects.push(zone({key,layers:[l],net:o.net,locked:o.locked,name:teardrop?"Teardrop":"",priority:topPriority,connect:"yes",clearance:rule("clearance",{net:o.net,layer:o.layer})?.gap??.2,
        minThickness:.01,outline:pts,holes,fills:[[l,fracture([pts,...holes])]],fill:{island:1}}));
      if(o.strokeOutline&&o.width>0)segments([...pts,pts[0]],o.width,l,o.net,key+"/outline",lock(o));
      // A zone has no opening of its own: it is drawn on the mask layer.
      for(const film of WafflePCBAppearance.traceOpenings(o,o.layer))if(/ mask$/.test(film.layer)){
        const {regionShape,maskExpansion,pasteExpansion,...drawn}=film;
        boardObjects.push(...graphic({...drawn,points:place(film.points)},null,key+"/mask"));
      }else addNote("Solder paste openings over tracks and drawings were left out.");
      counts.zones++;counts.zoneFills++;
      if(teardrop){counts.teardrops++;addNote("Teardrops became small solid zones with their exact copper. KiCad 7+ can regenerate native teardrops (Edit › Edit Teardrops).");}
      else addNote("Net-assigned copper fills and regions became solid zones with their exact copper.");
      return true;
    }
    // Linear dimensions become KiCad orthogonal dimensions and aligned ones aligned dimensions
    // (live values, measured from their two points). Radial and angular dimensions have no
    // KiCad 6 equivalent and export as their drawn lines, arrows and text.
    function dimension(o,key){
      const d=o.dimension,D=globalThis.WafflePCBDraw,l=standardLayer(o.layer);
      if(!D||!l)return null;
      if((d.type==="linear"||d.type==="aligned")&&!isCu(l)&&o.points?.length>=2){
        const g=D.dimensionGeometry(o),th=d.textHeight||1,units={in:0,mil:1,mm:2}[d.units]??3;
        const head="(dimension"+lock(o)+" (type "+(d.type==="linear"?"orthogonal":"aligned")+") (layer "+q(l)+") "+stamp(key)+" (pts (xy "+point(o.points[0])+") (xy "+point(o.points[1])+"))";
        const height=d.type==="linear"?" (height "+n(d.offset||0)+") (orientation "+(d.dir==="v"?1:0)+")":" (height "+n(-(d.offset||0))+")";
        const label=g.text?"(gr_text "+q(g.label)+" "+at(g.text.at,g.text.angle)+" (layer "+q(l)+") "+stamp(key+"/text")+" (effects (font (size "+n(th)+" "+n(th)+") (thickness "+n(Math.min(.3,th/7))+"))))":"";
        counts.dimensions++;counts.graphics++;
        return [head+height+" "+label+" (format (units "+units+") (units_format 1) (precision "+(d.precision??(units===1?1:units===0?3:2))+")) (style (thickness "+n(o.width||.1)+") (arrow_length "+n(Math.max(th*.6,.3))+") (text_position_mode 0) (extension_height 0.58642) (extension_offset 0.5) keep_text_aligned))"];
      }
      if(d.export===false)return [];
      addNote("Radial and angular dimensions (and dimensions on copper) export as plain lines, arrows and text.");
      return D.dimensionPrimitives(o).flatMap((p,i)=>graphic({...p,...(o.locked===true?{locked:true}:{})},null,key+"/dim/"+i));
    }
    // The 3D models of a part by name: a board file holds none. What KiCad cannot place is in the notes and the report.
    // spun: the footprint is written half a turn round.
    function models3d(item,def,fp,spun){
      const {models,extruded,nameless,below}=placedModels(item,def,fp,doc,defs);
      const say=(row,kind,status,reason,count=1)=>{if(count){if(reason)notes.add(reason,item.ref);observer?.observed(doc,{id:item.id+"/3d/"+row},kind,status,reason);}};
      say("shapes","3D body","dropped","KiCad has no record for a 3D body that is drawn instead of read from a file.",extruded);
      say("nameless","3D body","dropped","A 3D model without a file name was left out.",nameless);
      say("below","3D body","dropped","A 3D model on the other side of the board than its part was left out.",below);
      return models.map((m,i)=>{
        const file=m.asset?exported?.place(m):m.file, there=file&&(m.asset||!globalThis.WafflePartBody.isProjectLink(file));
        say(i,"3D model",there?"kept":"approximated",there?undefined:"The 3D model is named, but its file is not exported. KiCad shows it once the file is where the name says.");
        return model({...spun?A.pcbMirror.halfTurn(m):m,file:file||m.file});
      });
    }
    const usedRefs=new Set(doc.items.filter(i=>i.kind==="part").map(i=>i.ref.toUpperCase()));
    let freeIndex=0;
    function footprint(item,g,wrapper=false,source,isPrimary=false){
      const def=defs.get(item.def),given=item,drawn=g,appearance=globalThis.WafflePCBAppearance,rows0=appearance?.sourceLabelRows(doc,item);
      // KiCad holds a bottom footprint turned over top to bottom, and its orientation goes with that drawing.
      const stands=A.pcbMirror.framed(rows0&&rows0!==item.boardLabels?{...WafflePackedBoard.plain(item),boardLabels:rows0}:item,g,def,defs),spun=stands.spun;
      if(spun)({item,footprint:g}=stands);
      // KiCad footprints have no mirror flag: a mirrored part writes its reflected footprint.
      const mirror=item.mirror===true,{item:frame,footprint:local}=A.pcbMirror.placed(item,g),flip=p=>p&&mirror?[-p[0],p[1]]:p;
      g=local;
      const raw=item.layer||"Top";
      if(!["Top","Bottom"].includes(raw)){addNote("Footprints with unresolved component side omitted.");return;}
      const side=raw==="Top"?"F.":"B.";
      // A footprint read from KiCad keeps its library identity ("Library:Name", import-kicad.js source.entry).
      const entry=isPrimary&&def?.source?.kind==="kicad-footprint"&&/^[^:\x00-\x1f]+:[^:\x00-\x1f]+$/.test(def.source.entry||"")?def.source.entry:null;
      const fk=KR.keyOf(item,repeated,doc,"/footprint");
      const lines=["(footprint "+q(entry||footprintId(g.name))+lock(item)+" (layer "+q(side+"Cu")+") "+own(item,fk),"  "+at([item.x,item.y],item.angle,wrapper||spun?undefined:observer?.precision?.angle(given))];
      const path=item.link&&boardLinkCounts.get(item.link)===1&&symbolPath(item.link);
      if(path)lines.push("  (path "+q(path)+")");
      else if(!wrapper&&schematicLinks.has(WaffleMultichannel.baseLink(item.link)))addNote("Ambiguous schematic links omitted from footprint paths.");
      // Without its schematic in the project, a footprint read from KiCad keeps its own sheet path to its symbol.
      else if(!wrapper&&!schematicLinks.size&&/^(\/[0-9a-f-]{1,64})+$/i.test(item.kicadPath||"")&&boardLinkCounts.get(item.link)===1)lines.push("  (path "+q(item.kicadPath)+")");
      const descr=drawn.description||def?.description;if(!wrapper&&descr)lines.push("  (descr "+q(descr)+")");
      if(!wrapper&&def?.parameters?.Keywords)lines.push("  (tags "+q(def.parameters.Keywords)+")");
      const box=A.bounds(A.symbolPoints(g))||[0,0,0,0],above=spun?box[3]+.7:box[1]-.7,below=spun?box[1]-1:box[3]+1;
      const localRef=flip(item.refAt)||[(box[0]+box[2])/2,above],localValue=flip(item.valueAt)||[(box[0]+box[2])/2,below];
      if(wrapper)lines.push("  (attr exclude_from_bom exclude_from_pos_files)");
      else{
        lines.push(...[...attributes(item,g,def),...netTies(def,g,item)].map(row=>"  "+row));
        // The part's own fields (manufacturer, supplier, footprint filters ...), as the importer reads them.
        for(const [k,v] of Object.entries(item.parameters||{}))if(k!=="Board only"&&!/^(Reference|Value|Footprint|Datasheet|Description)$/.test(k)&&typeof v==="string"&&v)lines.push("  (property "+q(k)+" "+q(v)+")");
      }
      const native=appearance?.sourceLabels(doc,item);
      const placer=globalThis.WaffleDesignators,placed=item.designator && placer?.label(item,defs.get(item.def));
      const fields=new Map([...(item.boardLabels||[]),...(item.hiddenBoardLabels||[])]
        .filter(a=>typeof a.upright==="boolean").map(a=>[a.field,a]));
      function componentField(field, which, local, layer, size, hide, show) {
        const row=fields.get(field), sourceLayer=row && fieldLayer(row.layer);
        const key=fk+"/"+field, value=item[field]||"", head="fp_text "+which;
        if(!sourceLayer)return text({head,text:value,at:local,layer,key,size,thickness:Math.min(.15,size/6),hide});
        const anchor=appearance.textJustification(row);
        const [vertical,horizontal]=anchor==="center"?[]:anchor.split("-");
        const justify=[horizontal==="center"?"":horizontal,vertical==="middle"?"":vertical,appearance.textMirrored(row,row.layer)?"mirror":""].filter(Boolean).join(" ");
        const hidden=wrapper || show===false || (field==="ref" && !!placed) ||
          (item.hiddenBoardLabels?.includes(row) && show!==true);
        return text({head,text:value,at:flip(row.at),angle:(item.angle||0)+row.angle,upright:row.upright,layer:sourceLayer,key,hide:hidden,justify,
          face:row.font==="truetype"&&row.family,size:row.size,fontWidth:row.fontWidth,thickness:row.width,bold:row.bold,italic:row.italic,lineSpacing:row.lineSpacing&&row.lineSpacing*3/5});
      }
      lines.push("  "+componentField("ref","reference",localRef,side+"SilkS",.68,wrapper||item.showRef===false||!!native||!!placed,item.showRef),
        "  "+componentField("value","value",localValue,side+"Fab",.8,true,item.showValue));
      if(placed)for(const token of graphic(placer.textShape(placed,item),item,fk+"/placed-ref",true))lines.push("  "+token);
      for(const [i,a] of (native||[]).entries()){
        if((fields.get(a.field)===a && fieldLayer(a.layer)) || !appearance.annotationVisible(item,a))continue;
        const t=appearance.annotationText(item,a);
        for(const token of graphic(mirror?A.pcbMirror.placedShape(t):t,frame,fk+"/annotation/"+i))lines.push("  "+token);
      }
      const shapes=observer?observer.items(doc,g.shapes,()=>lines.length+boardObjects.length,"Footprint graphic",item.id):g.shapes;
      let shapeIndex=0;
      const shapeCounts=new Map(),prevShapeKey=target.shapeKey;
      target.shapeKey=body=>{const c=(shapeCounts.get(body)||0)+1;shapeCounts.set(body,c);return fk+"/fp/"+body+(c>1?"#"+c:"");};
      const board=technical;technical=kicadBoard||kicadDefinition(def);
      for(const s of shapes){
        const key=fk+"/shape/"+shapeIndex++;
        for(const token of graphic(s,frame,key))lines.push("  "+token);
      }
      target.shapeKey=prevShapeKey;
      technical=board;
      // A standalone pad's synthetic footprint is only an output container. Let
      // the outer item observe the source pad and its diagnostic exactly once.
      const pads=observer&&!wrapper?observer.items(doc,g.pads,()=>counts.pads+counts.vias,"Footprint pad",item.id):g.pads;
      let padIndex=0;
      for(const p of pads){
        const i=padIndex++;
        if(p.kind==="via"){via({...p,net:padNet(item,p)},A.world([p.x,p.y],frame),fk+"/via/"+i,frame,wrapper?null:i);addNote("Footprint-owned vias became board vias.");continue;}
        const tokens=pad(p,frame,[p.x,p.y],fk+"/pad/"+i,source || (!item.angle && !mirror ? p : undefined),zoneConnect.get(item.id+"/"+(wrapper?0:"pad"+i)),wrapper?null:i);
        if(!tokens.length && wrapper)return;
        for(const token of tokens)lines.push("  "+token);
      }
      if(!wrapper)lines.push(...models3d(given,def,drawn,spun).map(row=>"  "+row));
      lines.push(")");rows.push(lines.join("\n  "));counts.footprints++;if(wrapper)counts.standalonePads++;else counts.components++;
    }
    // An outline edge's UUID follows from where it runs (no two edges run alike), so a board read back writes the same.
    const edge=head=>{boardObjects.push(head+' (layer "Edge.Cuts") (width 0.05) '+KR.tstamp(uid("Edge.Cuts\u001f"+head))+")");counts.outlineEdges++;};
    const exact=doc.outline?.length>=3&&globalThis.WaffleBoardShape?WaffleBoardShape.fresh(doc):null;
    if(exact){
      // Exact board shape: Edge.Cuts lines, arcs (start/mid/end) and circles, cutouts included.
      const S=WaffleBoardShape,writtenPt=p=>[+n(p[0]),+n(p[1])];
      // KiCad calls an outline with edges under a micrometre malformed: they are left out, and each other edge ends where the next begins.
      const kept=c=>c.length<2?c:c.filter(g=>g.kind==="arc"?Math.abs(S.sweep(g))*Math.PI/180*g.r>1e-3:Math.hypot(g.b[0]-g.a[0],g.b[1]-g.a[1])>1e-3);
      S.profileContours(exact).map(kept).forEach(c=>c.forEach((g,i)=>{
        const whole=g.kind==="arc"&&Math.abs(S.sweep(g))>359.999,next=S.head(c[(i+1)%c.length]),end=Math.hypot(next[0]-S.tail(g)[0],next[1]-S.tail(g)[1])<1e-2?next:S.tail(g);
        if(whole)edge("(gr_circle (center "+point(g.c)+") (end "+point(S.pointAt(g.c,g.r,g.start))+")");
        else if(g.kind==="arc"){
          const a=writtenPt(S.head(g)),b=writtenPt(end),m=KR.settledMid(a,S.pointAt(g.c,g.r,g.start+S.sweep(g)/2),b,writtenPt,g);
          edge("(gr_arc (start "+point(a)+") (mid "+point(m)+") (end "+point(b)+")");
        }else edge("(gr_line (start "+point(g.a)+") (end "+point(end)+")");
      }));
    }else if(doc.outline?.length>=3){
      const pts=doc.outline.filter((v,i,all)=>{const last=all.at(i-1);return Math.hypot(v[0]-last[0],v[1]-last[1])>1e-3;});
      if(A.validOutline && !A.validOutline(pts))addNote("The perimeter is invalid. Its editable edges require repair in KiCad.");
      pts.forEach((v,i)=>edge("(gr_line (start "+point(v)+") (end "+point(pts[(i+1)%pts.length])+")"));
    }else addNote("No closed board outline available.");
    for(const o of observer?observer.items(doc,doc.items,()=>rows.length+boardObjects.length):doc.items){
      if(o.kind==="part"){
        const def=defs.get(o.def),resolved=A.placedFootprint(defs,o,doc);
        const isPrimary=!!resolved && resolved===def?.footprint;
        const g=(isPrimary?observer?.precision?.footprint(doc,def):null)||resolved;
        if(g)footprint(o,g,false,undefined,isPrimary);else addNote("Components without a footprint omitted.");
      }else if(o.kind==="pad"){
        let ref;do{ref="ATR_PAD"+(++freeIndex);}while(usedRefs.has(ref));usedRefs.add(ref);
        // The lands of a pad stack keep their place about the pad.
        const rows=o.padStack&&Object.fromEntries(Object.entries(o.padStack).map(([layer,row])=>[layer,{...row,x:(row.x??o.x)-o.x,y:(row.y??o.y)-o.y}]));
        footprint({id:o.id,ref,value:"Board pad",x:o.x,y:o.y,angle:0,layer:o.layer==="Bottom"?"Bottom":"Top",pinNets:{},...(o.locked===true?{locked:true}:{}),...(o.kicadSourceId?{kicadSourceId:o.kicadSourceId}:{})},
          {name:"BoardPad",shapes:[],pads:[{...o,x:0,y:0,...(rows?{padStack:rows}:{})}]},true,o);
      }else if(o.kind==="via")via(o,[o.x,o.y],o.id);
      else if(o.kind==="track")track(o);
      else if(o.kind==="graphic"||o.kind==="label"){const key=KR.keyOf(o,repeated,doc);boardObjects.push(...(o.dimension&&dimension(o,key)||graphic(o,null,key)));}
      else if(o.kind==="polygon")pour(o);
      else addNote("Unsupported board item "+o.kind+" omitted.");
    }
    const uniformSingle=singleLayer&&!(doc.stackup?.bends?.length)&&!(doc.stackup?.stiffeners?.length)&&(doc.stackup?.substacks?.length||0)<=1&&(doc.stackup?.regions?.length||0)<=1;
    const flexLoss=uniformSingle?"":WaffleFlexTransfer.loss(doc,"KiCad"),flexDrawing=flexLoss?WaffleFlexTransfer.drawing(WaffleRigidFlex.regionsResolved(doc,defs),"Mechanical"):[];
    for(const o of flexDrawing)boardObjects.push(...graphic(o,null,o.id));
    const unwritten=WaffleStackupMaterials.unwritten(doc.stackup,["color","material","ink","dk","df","finish"]);
    if(unwritten){addNote(unwritten);observer?.observed(doc,{id:"stack-fields"},"Layer stack","approximated",unwritten);}
    if(flexLoss){
      addNote(flexLoss+(flexDrawing.length?" Their outlines and bend lines are drawn on Dwgs.User for reference.":""));
      observer?.observed(doc,{id:"rigid-flex"},"Rigid-flex data","dropped",flexLoss);
    }
    for(const [i,b] of (doc.bodies3d||[]).entries()){
      const reason="A 3D body that belongs to no part was left out: KiCad has 3D models on footprints only.";
      notes.add(reason);observer?.observed(doc,{id:doc.id+"/"+(b.sourceRecord||b.id||i)},"3D body","dropped",reason);
    }
    // Stored pour fills that belong to no polygon (read-only Altium pours) become zones
    // around their outer ring, with their copper as the stored fill.
    pours.forEach((r,i)=>{
      if(r.polygon!=null&&itemsById.has(r.polygon))return;
      const l=standardLayer(r.layer);if(!isCu(l))return;
      let rings;try{rings=contours(r);}catch(e){addNote("A stored pour fill could not be read ("+(e?.message||"error")+") and was left out; refill zones in KiCad.",pourName(r));return;}
      const sizes=rings.map(x=>Math.abs(signedArea(x))),outer=rings[sizes.indexOf(Math.max(...sizes))]||[],f=storedFill(r);
      if(outer.length<3||!f){if(outer.length<3)addNote("A stored pour fill had no valid outline and was left out; refill zones in KiCad.",pourName(r));return;}
      boardObjects.push(zone({key:"pour/"+i,layers:[l],net:r.net,name:"Imported fill",priority:0,connect:"yes",clearance:rule("clearance",{net:r.net||"",layer:r.layer})?.gap??.2,outline:outer,fills:[[l,f]],fill:{island:1}}));
      counts.zones++;counts.zoneFills++;addNote("Read-only imported pour fills became zones around their outer edge, filled with the imported copper. A KiCad refill pours them again from that outline.");
    });
    for(const m of design.notes)addNote(m);
    if(kicad10NetGraphics)addNote("This board needs KiCad 10 or later: only its format holds net-assigned copper polygons.");
    const defaultThickness=(()=>{try{const t=globalThis.WaffleStackup?.thickness?.(doc,defs);return t>0?t:1.6;}catch{return 1.6;}})();
    const setup=design.setup+(openVias?" (tenting none)":"");
    const fileVersion=kicad10NetGraphics?20260206:target.modern?20241229:20211014;
    const header=['(kicad_pcb (version '+fileVersion+') (generator waffle)','  (general (thickness '+n(stack?stack.thickness:doc.thickness??defaultThickness)+'))','  (paper "A4")','  (title_block (title '+q(doc.name)+') (comment 1 "Editable Waffle interchange. Verify stackup and design rules before fabrication."))','  (layers',
      ...layerList.map(([id,l,t])=>"    ("+id+" "+q(l)+" "+t+(userNames.has(l)?" "+q(userNames.get(l)):"")+")"),"  )",...(useStack?["  (setup",...stack.stackup.map(l=>"    "+l),"    "+setup,"  )"]:["  (setup "+setup+")"]),
      ...names.map((name,i)=>"  (net "+i+" "+q(name)+")")];
    const content=header.join("\n")+"\n"+[...rows,...boardObjects].map(row=>"  "+row+"\n").join("")+")\n";
    const sources=new Set(doc.items.map(i=>i.kind==="part"&&defs.get(i.def)?.sourceName).filter(s=>s&&s!==doc.sourceName));
    const diagnostics=[...new Set([...(doc.notes||[]),...(project.importNotes||[]).filter(note=>sources.has(note.split(" — ")[0]))])];
    if(design.files.length)diagnostics.push("Design rules travel in "+design.files.map(f=>f.ext).join(" and ")+" next to the board (net classes, board minimums and custom rules). Save them with the same name in the same folder, or use the KiCad project (.zip) export.");
    else diagnostics.push("Waffle design rules are not transferred to KiCad. Recreate and verify them before fabrication.");
    if(doc.sourceRules?.length)diagnostics.push("The source design's original rule records ("+doc.sourceRules.length+") are not transferred; only Waffle's rules are.");
    diagnostics.push("Mask and paste openings use the board-wide expansion"+(useStack?"":"; the physical stackup and dielectric properties are not represented")+", or a pad's own where it has one.");
    if(stack&&!useStack)diagnostics.push("The layer stack was not written because KiCad needs an even number of copper layers matching the board objects.");
    if(!stack&&doc.thickness==null)diagnostics.push("No layer stack is saved for this board, so the KiCad board uses the default stack thickness of "+n(defaultThickness)+" mm shown in the Layer stack manager. Save the stack there to export its layers.");
    if(!useStack&&innerCount>Math.max(maxInner,stackInner))diagnostics.push("An unused inner copper layer was included to make an even KiCad layer stack.");
    diagnostics.push(...notes.list());
    return {name:base+".kicad_pcb",content,diagnostics,counts,files:[...design.files.map(f=>({name:base+f.ext,content:f.content})),...(exported?.files||[])]};
  }
  // A whole KiCad project: the board (or the first board) with its .kicad_pro and .kicad_dru,
  // and every schematic sheet. The root sheet is named after the project, as KiCad expects.
  // Returns {name, files:[{name,content}], diagnostics, counts, bytes?} (bytes: a store-only zip
  // when WaffleZip is loaded).
  // KiCad resolves a child placement by the root file UUID followed by the sheet-symbol
  // UUIDs along its path. An individual document still opens by itself without this context.
  // Each path names its sheet instance as WaffleHierarchy does (root id, then "/" and each sheet
  // symbol's id), so a sheet placed more than once gives each placement its channel designators.
  // A sheet that only the added root (top) places is a root of the project itself.
  function sheetHierarchy(project, sheets, root, top, name, files) {
    const documents = new Map(sheets.map(d=>[d.id,d])), contexts = new Map(), power = {count:0};
    const placed = new Map((globalThis.WaffleHierarchy?.instancesCached(project).instances || []).map(inst=>[inst.id,inst]));
    let page = 1;
    const repeated = new Map(), repeats = doc => repeated.get(doc) || repeated.set(doc, KR.repeatedSources(doc)).get(doc);
    function visit(doc, path, ancestors, id) {
      let c = contexts.get(doc.id);
      if (!c) { c = {name,files,paths:[],instances:[],children:new Map(),power}; contexts.set(doc.id,c); }
      c.paths.push(path); c.instances.push(placed.get(id));
      for (const symbol of doc.items) if (symbol.kind === "sheetsymbol" && documents.has(symbol.sheet) && !ancestors.has(symbol.sheet)) {
        const child = documents.get(symbol.sheet);
        if (!c.children.has(symbol.id)) c.children.set(symbol.id,[]);
        c.children.get(symbol.id).push({path,page:++page});
        if (page>10000) throw Error("The schematic hierarchy exceeds 10,000 sheet instances.");
        visit(child,path+"/"+KR.sheetSymbolUuid(doc,symbol,repeats(doc)),new Set([...ancestors,child.id]),doc===top?child.id:id+"/"+symbol.id);
      }
    }
    if (root) visit(root,"/"+KR.sheetUuid(root),new Set([root.id]),root.id);
    return contexts;
  }
  // The sheets a project export writes, its root sheet (the one no sheet symbol places), their file names and
  // KiCad paths.
  // KiCad opens one root sheet: several top sheets go below one that is written to hold them (top).
  function projectSheets(project,name){
    const sheets=project.documents.filter(d=>d.kind==="schematic"&&(d.items.length||d.sheet?.infinite===true));
    const children=new Set(sheets.flatMap(d=>d.items.filter(i=>i.kind==="sheetsymbol").map(i=>A.childSheet(project,d,i)?.id).filter(Boolean)));
    const roots=sheets.filter(d=>!children.has(d.id));
    let root=roots[0],top,placed=project;
    if(roots.length>1){
      root=top=A.sheet("schematic",name||"Top");
      top.id=KR.uid("top\u001f"+roots.map(d=>d.id).join("\u001f"));
      top.items=roots.map((d,n)=>({id:KR.uid(top.id+"\u001f"+d.id),kind:"sheetsymbol",x:20.32+50.8*(n%4),y:20.32+25.4*Math.floor(n/4),w:40.64,h:15.24,name:d.name,sheet:d.id,entries:[]}));
      sheets.unshift(top);placed={...project,documents:[top,...project.documents]};
    }
    // The root file is named as the project. Two sheets of one name are two files.
    const files=new Map(),used=new Set();
    for(const d of root?[root,...sheets.filter(d=>d!==root)]:sheets){
      const stem=nameFor(d===root?name:d.name,"");let file=stem;
      for(let n=2;used.has(file.normalize("NFC").toLowerCase());n++)file=stem+"-"+n;
      used.add(file.normalize("NFC").toLowerCase());files.set(d.id,file+".kicad_sch");
    }
    return {project:placed,sheets,top,files,hierarchy:sheetHierarchy(project,sheets,root,top,name,files)};
  }
  function exportProject(project,requested,observer){
    const pick=docFor(project,requested),board=pick?.kind==="pcb"?pick:A.boardSelection(project,{}).board;
    const base=nameFor(board?.name||project.name||"Project",""),{sheets,top,files:sheetFiles,hierarchy,project:placed}=projectSheets(project,base);
    if(!board&&!sheets.length)throw Error("This project has no board or schematic to export.");
    const files=[],diagnostics=[],counts={};
    if(board){
      const r=exportBoard(project,board,observer,base);observer?.written(board,r.name,r);files.push({name:r.name,content:r.content},...r.files);
      diagnostics.push(...r.diagnostics.map(m=>board.name+": "+m));Object.assign(counts,r.counts);
    }
    if(!files.some(f=>f.name.endsWith(".kicad_pro")))files.push({name:base+".kicad_pro",content:JSON.stringify({meta:{filename:base+".kicad_pro",version:1},sheets:[],text_variables:{}},null,2)+"\n"});
    const S=globalThis.WaffleKiCadSchematic;
    if(sheets.length&&!S)diagnostics.push("Schematic sheets were not exported: the KiCad schematic writer is not loaded.");
    counts.sheets=0;
    const evaluated=globalThis.WaffleCalculationRecords?.frozenProject(project),fidelity=[];
    const shared=S&&sheets.length?S.exportPlan(placed):null;
    for(const sheet of S?sheets:[]){
      const name=sheetFiles.get(sheet.id);
      if(sheet===top){
        files.push({name,content:S.exportSheet(placed,top,undefined,hierarchy.get(top.id),evaluated,shared).content});counts.sheets++;
        diagnostics.push("KiCad opens one root sheet, so "+name+" was added to hold the "+top.items.length+(top.items.length===1?" top sheet":" top sheets")+".");
        continue;
      }
      const r=S.exportSheet(project,sheet,observer,hierarchy.get(sheet.id),evaluated,shared);
      if (r.fidelity) fidelity.push(...r.fidelity.map(f=>({documentId:sheet.id,...f})));
      observer?.written(sheet,name,r);files.push({name,content:r.content});counts.sheets++;
      diagnostics.push(...r.diagnostics.filter(m=>!/^Only the selected sheet is exported/.test(m)).map(m=>sheet.name+": "+m));
    }
    const out={name:base+"-kicad.zip",files,diagnostics:[...new Set(diagnostics)],counts};
    if(!observer?.looseFiles&&globalThis.WaffleZip?.create)out.bytes=WaffleZip.create(files.map(f=>({name:base+"/"+f.name,data:f.bytes??f.content})));
    if (fidelity.length) out.fidelity=fidelity;
    return out;
  }
  return {exportBoard,exportProject,designRules,nameFor,symbolUuid};
})();
