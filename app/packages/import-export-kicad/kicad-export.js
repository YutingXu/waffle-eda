"use strict";
if (!globalThis.WaffleKiCadRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/kicad-records.js"); else if (typeof require === "function") require("../../shared/parsers/kicad-records.js"); }
if (!globalThis.WafflePCBAppearance && typeof require === "function") require("../pcb-editing/pcb-appearance.js");
if (!globalThis.WaffleFlexTransfer && typeof require === "function") require("../pcb-stackup/flex-transfer.js");
if (!globalThis.WaffleRigidFlex && typeof require === "function") require("../pcb-stackup/rigid-flex.js");
globalThis.WaffleKiCad = (() => {
  const A=Waffle, KR=globalThis.WaffleKiCadRecords;
  const uid=KR.uid, q=KR.q, KICAD_MAX=KR.KICAD_MAX, n=KR.n, point=KR.point, angle=KR.waffleAngleToKiCadStr, at=KR.at;
  const nameFor=KR.nameFor;
  const docFor=(p,d)=>typeof d==="string"?p.documents.find(v=>v.id===d):d;
  const symbolUuid=KR.symbolUuid;
  const footprintId=KR.footprintId;
  const standardLayer=raw=>KR.waffleLayerToKiCad(raw,{technical:false,wildcards:false});
  // KiCad footprint field layers use the importer's technical-layer projection.
  const fieldLayer=layer=>KR.waffleLayerToKiCad(layer,{technical:true,wildcards:false});
  const signedArea=KR.signedArea;
  // The ring is a linked list (next[], one node per output vertex) and the edges that can cross a
  // horizontal ray sit in y bands, so each hole looks at the edges of one band instead of the whole
  // ring, and nothing is copied per hole. The bridge edge is the one the plain scan picks: the
  // crossing with the largest x at or left of the hole, the first in ring order on a tie (ord[]
  // keeps ring order: keys between neighbours, renumbered when a gap runs out).
  function fracture(rings){
    const list=rings.filter(r=>r.length>=3);if(!list.length)return null;
    const areas=list.map(signedArea);
    let o=0;for(let i=1;i<list.length;i++)if(Math.abs(areas[i])>Math.abs(areas[o]))o=i;
    const outer=list[o].slice();
    if(areas[o]<0)outer.reverse();
    const minX=r=>r.reduce((m,p)=>Math.min(m,p[0]),Infinity);
    const holes=list.filter((_,i)=>i!==o).map((r,i)=>{const h=r.slice();if(areas[i<o?i:i+1]>0)h.reverse();return h;}).sort((a,b)=>minX(a)-minX(b));
    if(!holes.length)return outer;
    let total=outer.length;for(const h of holes)total+=h.length+3;
    const pt=new Array(total),next=new Int32Array(total),ord=new Float64Array(total);let n=0;
    let y0=Infinity,y1=-Infinity;
    for(const r of [outer,...holes])for(const p of r){if(p[1]<y0)y0=p[1];if(p[1]>y1)y1=p[1];}
    const NB=Math.max(1,Math.min(65536,total>>3)),bh=(y1-y0)/NB||1,band=y=>{const b=Math.floor((y-y0)/bh);return b<0?0:b>=NB?NB-1:b;};
    const bands=new Array(NB);
    // The edge that starts at node k (k -> next[k]); horizontal edges never cross a ray.
    const index=k=>{const a=pt[k][1],b=pt[next[k]][1];if(a===b)return;for(let i=band(a<b?a:b),e=band(a<b?b:a);i<=e;i++)(bands[i]||(bands[i]=[])).push(k);};
    for(const p of outer){pt[n]=p;next[n]=n+1;ord[n]=n;n++;}
    next[n-1]=0;
    for(let k=0;k<n;k++)index(k);
    const renumber=()=>{let k=0,i=0;do{ord[k]=i++;k=next[k];}while(k!==0);};
    for(const h of holes){
      let mi=0;for(let i=1;i<h.length;i++)if(h[i][0]<h[mi][0]||h[i][0]===h[mi][0]&&h[i][1]<h[mi][1])mi=i;
      const M=h[mi],my=M[1],mx=M[0];let bx=0,bk=-1;
      for(const k of bands[band(my)]||[]){
        const p=pt[k],q=pt[next[k]];
        if((p[1]>my)===(q[1]>my))continue;
        const x=p[0]+(my-p[1])*(q[0]-p[0])/(q[1]-p[1]);
        if(x<=mx&&(bk<0||x>bx||x===bx&&ord[k]<ord[bk])){bx=x;bk=k;}
      }
      if(bk<0)continue;
      // bk -> I -> hole from M round to M -> I -> old next.
      const I=[bx,my],after=next[bk],m=h.length+3,start=n;
      pt[n++]=I;for(let i=mi;i<h.length;i++)pt[n++]=h[i];for(let i=0;i<mi;i++)pt[n++]=h[i];pt[n++]=M;pt[n++]=I;
      for(let k=start;k<n-1;k++)next[k]=k+1;
      next[n-1]=after;next[bk]=start;
      let lo=ord[bk],hi=after===0?lo+m+1:ord[after],step=(hi-lo)/(m+1);
      if(!(step>Math.abs(hi)*1e-14&&lo+m*step<hi)){renumber();lo=ord[bk];hi=after===0?lo+m+1:ord[after];step=(hi-lo)/(m+1);}
      for(let k=start,j=1;k<n;k++,j++)ord[k]=lo+j*step;
      // bk's edge now ends at I, on the old edge: its bands still cover it. The new edges join the index.
      for(let k=start;k<n;k++)index(k);
    }
    const ring=new Array(n);let k=0,i=0;do{ring[i++]=pt[k];k=next[k];}while(k!==0);
    ring.length=i;
    return ring;
  }
  const tech=KR.TECH_LAYERS;
  const isCu=KR.isKiCadCopperLayer;
  // ---- design rules: .kicad_pro net classes and board minimums, .kicad_dru custom rules ----
  // The KiCad custom rule language (public KiCad documentation): (rule name (condition "…")
  // (layer …) (constraint kind (min …) (opt …) (max …))). Later rules take precedence, so
  // Waffle's priority 1 (highest) is written last. Scopes KiCad cannot express exactly
  // (components, component classes, Altium queries) are left out with a note.
  const mm=v=>n(v)+"mm";
  function designRules(doc,project,netNames,base,observer){
    const R=globalThis.WaffleRules,notes=[],out={setup:"(pad_to_mask_clearance 0)",files:[],notes};
    if(!R?.effective)return out;
    let set;try{set=R.effective(doc,project);}catch(e){notes.push("Design rules could not be read ("+e.message+"); none were transferred.");return out;}
    if (observer?.usedFeatures) for (const r of set.list) if (r.enabled===false)
      observer.observed(doc,r,"Design rule","dropped","Disabled rules are omitted from the KiCad design.");
    const list=set.list.filter(r=>r.enabled!==false).map(r=>observer?.precision?.rule(doc,r)||r),classes=set.netClasses||{},pairs=set.diffPairs||[],pairClasses=set.diffPairClasses||{};
    const byType=t=>list.filter(r=>r.type===t).sort((a,b)=>a.priority-b.priority);
    const scopes=globalThis.WaffleDesignQueryRecord;
    const allOf=t=>byType(t).find(r=>scopes.isAll(r.scope)&&(!r.scope2||scopes.isAll(r.scope2)));
    const sq=s=>/['"\\]/.test(s)?null:"'"+s+"'";
    const pairNets=name=>{const p=pairs.find(x=>x.name===name);return p?[p.positive,p.negative]:[];};
    const netsCond=(nets,X)=>nets.length&&nets.every(sq)?"("+nets.map(v=>X+".NetName == "+sq(v)).join(" || ")+")":null;
    function condition(s,X){
      if(!s)return null;
      if(s.kind==="all")return "";
      if(s.kind==="net")return sq(s.value)?X+".NetName == "+sq(s.value):null;
      if(s.kind==="netclass")return /^all nets$/i.test(s.value)&&!classes[s.value]?X+".NetName != ''":sq(s.value)?X+".NetClass == "+sq(s.value):null;
      if(s.kind==="diffpair")return netsCond(pairNets(s.value),X);
      if(s.kind==="diffpairclass")return netsCond((pairClasses[s.value]||[]).flatMap(pairNets),X);
      return null;
    }
    // KiCad has one hole clearance for the board. A rule whose only cells are one gap for every Hole pair states it.
    const holeGap=r=>{const cells=Object.entries(r.objects||{}),gap=cells[0]?.[1];
      return cells.length===R.clearanceKinds.length-1&&cells.every(([key,v])=>key.endsWith("-hole")&&v===gap)?gap:null;};
    const gaps=byType("clearance"),holeClearance=gaps.length&&gaps.every(r=>holeGap(r)===holeGap(gaps[0]))?holeGap(gaps[0]):null;
    const layerName=l=>{const m=/^Inner (\d+)$/.exec(l||"");return l==="Top"?"F.Cu":l==="Bottom"?"B.Cu":m?"In"+m[1]+".Cu":null;};
    const inRange=v=>Number.isFinite(v)&&Math.abs(v)<=KICAD_MAX;
    const ZONE={direct:"solid",relief:"thermal_reliefs",none:"none"};
    function constraints(r,clipped){
      const range=(lo,opt,hi)=>[["min",lo],["opt",opt],["max",hi]].flatMap(([tag,v])=>{
        if(v==null)return [];
        if(inRange(v))return ["("+tag+" "+mm(v)+")"];
        clipped.value=true;return [];
      }).join(" ");
      const c=[],add=(kind,body)=>{if(body)c.push("(constraint "+kind+" "+body+")");};
      switch(r.type){
        case "clearance":add("clearance",range(r.gap));if(holeClearance==null&&r.objects&&Object.keys(r.objects).length)notes.push("Clearance object-kind matrices export as the rule's single clearance value. Add per-type rules (A.Type == 'Via' …) in KiCad if needed.");break;
        case "width":if(r.impedanceProfile)notes.push("Width rules linked to an impedance profile export their stored values; KiCad does not read Waffle profiles.");add("track_width",range(r.min,r.preferred,r.max));break;
        case "viaStyle":add("via_diameter",range(r.diameterMin,r.diameterPreferred,r.diameterMax));add("hole_size",range(r.holeMin,r.holePreferred,r.holeMax));break;
        case "holeSize":add("hole_size",range(r.min,null,r.max));break;
        case "holeToHole":add("hole_to_hole",range(r.gap));break;
        case "annularRing":add("annular_width",range(r.min));break;
        case "boardOutlineClearance":add("edge_clearance",range(r.gap));break;
        case "silkToSilk":add("silk_clearance",range(r.gap));break;
        case "diffPairsRouting":add("track_width",range(r.widthMin,r.widthPreferred,r.widthMax));add("diff_pair_gap",range(r.gapMin,r.gapPreferred,r.gapMax));
          if(r.maxUncoupled!=null)add("diff_pair_uncoupled",range(null,null,r.maxUncoupled));
          if(r.layers&&Object.keys(r.layers).length)notes.push("Per-layer differential pair widths and gaps export as the rule's own values.");break;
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
    const SKIP=new Set(["short","unrouted","routingTopology","routingPriority","routingCorners","fanoutControl","solderMask","pasteMask"]);
    const rules=[],skipped=new Map(),seen=new Set();
    const skip=(r,why)=>{skipped.set(why,(skipped.get(why)||0)+1);observer?.observed(doc,r,"Design rule","dropped",why);};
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
      const noteAt=notes.length,clipped={value:false},body=constraints(r,clipped);
      if(!body.length){
        notes.length=noteAt;
        skip(r,clipped.value?"constraint bounds exceed KiCad's ±2147.483647 mm range":"rule types KiCad has no constraint for ("+(R.types[r.type]?.title||r.type)+")");
        continue;
      }
      if(clipped.value)notes.push("Constraint bounds exceeding KiCad's ±2147.483647 mm range were omitted.");
      const viaHole=r.type==="holeSize"&&!r.scope.bindings?.length&&/^via(?=\s|$)/i.test(r.scope.source);
      const firstScope=viaHole?scopes.create(r.scope.source.replace(/^via/i,"object")):r.scope;
      const side1=scopes.toSelector(firstScope),side2=r.scope2&&scopes.toSelector(r.scope2);
      const layer=side1?.kind==="layer"?layerName(side1.value):null;
      if(side1?.kind==="layer"&&!layer){skip(r,"rules scoped to non-copper layers");continue;}
      const a=side1?.kind==="layer"?"":condition(side1,"A"),b=r.scope2?(side2?.kind==="layer"?null:condition(side2,"B")):"";
      if(a==null||b==null){skip(r,"rules scoped to components, component classes, queries or names with quotes");continue;}
      const via=viaHole||r.type==="viaStyle"&&body.some(x=>x.startsWith("(constraint hole_size"))?"A.Type == 'Via'":"";
      // A KiCad track_width constraint binds every track it matches: a pair rule not scoped to a pair's
      // nets binds pair members only.
      const pair=r.type==="diffPairsRouting"&&side1?.kind!=="diffpair"&&side1?.kind!=="diffpairclass"?"A.inDiffPair('*')":"";
      const cond=[a,b,via,pair].filter(Boolean).join(" && ");
      let name=String(r.name||r.type).replace(/["\\\n]/g,"_");while(seen.has(name))name+="_";seen.add(name);
      observer?.observed(doc,r,"Design rule",noteAt===notes.length?"kept":"approximated",notes[noteAt]);
      rules.push("(rule "+q(name)+(cond?"\n  (condition "+q(cond)+")":"")+(layer?"\n  (layer "+q(layer)+")":"")+body.map(x=>"\n  "+x).join("")+")");
    }
    for(const [why,k] of skipped)notes.push(k+" design rule"+(k===1?"":"s")+" not transferred: "+why+".");
    // Net classes: each class's clearance, track width, via and pair sizes as the rules give them for one of its nets.
    // A probe net that belongs to the class (and to no net-specific rule) reads the class's values.
    // A KiCad routing class applies to every object on its net. A component, layer, bound
    // reference or two independently scoped clearance partners cannot set this class-wide size.
    const netRules = {...set,list:list.filter(r => {
      const first = scopes.toSelector(r.scope), second = r.scope2 && scopes.toSelector(r.scope2);
      return condition(first,"A") !== null && (!r.scope2 || condition(second,"B") !== null &&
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
      return {via_diameter:diameter??undefined,via_drill:drill??undefined};
    };
    const netResolve=resolveFor("");
    const sameVia=(a,b)=>a.via_diameter===b.via_diameter&&a.via_drill===b.via_drill;
    const classOf=(name,net)=>({name,nets:[],clearance:valueFor("clearance",net,"gap",.2),track_width:(()=>{const w=valueFor("width",net,"preferred",null);return w??valueFor("width",net,"min",.25);})(),
      ...viaFor(resolveFor(net),PROBE),
      diff_pair_width:valueFor("diffPairsRouting",net,"widthPreferred",null)??valueFor("diffPairsRouting",net,"widthMin",.2),diff_pair_gap:valueFor("diffPairsRouting",net,"gapPreferred",null)??valueFor("diffPairsRouting",net,"gapMin",.25),
      microvia_diameter:.3,microvia_drill:.1,wire_width:6,bus_width:12,line_style:0,pcb_color:"rgba(0, 0, 0, 0.000)",schematic_color:"rgba(0, 0, 0, 0.000)"});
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
    for(const [name,members] of Object.entries(classes)){
      if(/^default$/i.test(name)||/^all nets$/i.test(name))continue;
      const nets=members.slice();
      const c=classOf(name,name);c.nets=nets.filter(v=>!assigned.has(v));
      const routed=c.nets.filter(v=>onBoard.has(v));
      c.track_width=shared(routed.map(netWidth))??c.track_width;c.clearance=shared(routed.map(netClearance))??c.clearance;
      const sizes=routed.map(net=>viaFor(netResolve,net));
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
    if(own.size)notes.push(own.size+" net class"+(own.size===1?"":"es")+" named “Waffle net rules …” carry net-specific routing sizes ("+[...own.values()].reduce((s,c)=>s+c.nets.length,0)+" nets).");
    const rule0=t=>allOf(t);
    const minimum=(t,key,fallback)=>{const v=byType(t).map(r=>r[key]).filter(x=>Number.isFinite(x)&&x>0);return v.length?Math.min(...v):fallback;};
    // The board minimum holds every track, so a rule that allows any width leaves none.
    const widthFloor=Math.min(...byType("width").map(r=>r.min??0),byType("width").length?Infinity:0);
    const viaBounds=byType("viaStyle").filter(r=>r.diameterMin!=null||r.diameterMax!=null);
    const viaFloor=viaBounds.some(r=>scopes.isAll(r.scope))?Math.min(...viaBounds.map(r=>r.diameterMin??0)):0;
    const rawMask=rule0("solderMask")?.expansion??0,rawPaste=rule0("pasteMask")?.expansion??0;
    const mask=inRange(rawMask)?rawMask:(notes.push("Solder mask expansion exceeds KiCad's ±2147.483647 mm range and was reset to 0."),0);
    const paste=inRange(rawPaste)?rawPaste:(notes.push("Paste mask expansion exceeds KiCad's ±2147.483647 mm range and was reset to 0."),0);
    out.setup="(pad_to_mask_clearance "+n(mask)+")"+(paste?" (pad_to_paste_clearance "+n(paste)+")":"");
    if(byType("solderMask").length>1||byType("pasteMask").length>1)notes.push("Scoped solder and paste mask expansion rules are not transferred; the board-wide values are.");
    const pro={board:{design_settings:{defaults:{},rules:{min_clearance:minimum("clearance","gap",0),min_track_width:widthFloor,...(holeClearance==null?{}:{min_hole_clearance:holeClearance}),
        min_via_diameter:viaFloor,min_through_hole_diameter:rule0("holeSize")?minimum("holeSize","min",0):0,min_hole_to_hole:rule0("holeToHole")?.gap??.25,
        min_copper_edge_clearance:rule0("boardOutlineClearance")?.gap??0,min_via_annular_width:rule0("annularRing")?.min??0,min_silk_clearance:rule0("silkToSilk")?.gap??0,
        solder_mask_clearance:mask},
      track_widths:[],via_dimensions:[],diff_pair_dimensions:[]}},
      meta:{filename:base+".kicad_pro",version:1},
      net_settings:{classes:kicadClasses,meta:{version:3},netclass_patterns:patterns},
      sheets:[],text_variables:{}};
    const dpNames=pairs.filter(p=>!/(?:[_\-.]?(?:P|N)|\+|-)$/i.test(p.positive)||!/(?:[_\-.]?(?:P|N)|\+|-)$/i.test(p.negative));
    if(pairs.length)notes.push(pairs.length+" differential pair"+(pairs.length===1?"":"s")+" exported as rules on their nets."+(dpNames.length?" KiCad pairs nets by name (…P/…N or …+/…−); rename "+dpNames.slice(0,3).map(p=>p.name).join(", ")+(dpNames.length>3?" …":"")+" for its router.":""));
    out.files.push({ext:".kicad_pro",content:JSON.stringify(pro,null,2)+"\n",pro});
    if(rules.length)out.files.push({ext:".kicad_dru",content:"(version 1)\n"+rules.join("\n")+"\n"});
    return out;
  }
  function exportBoard(project,requested,observer){
    const doc=docFor(project,requested);if(doc?.kind!=="pcb")throw Error("Choose a PCB layout to export.");
    const defs=new Map(project.library.map(d=>[d.id,d])),notes=new Map(),nets=new Set(),inner=new Set(),users=new Set();
    const counts={footprints:0,components:0,standalonePads:0,pads:0,vias:0,segments:0,arcs:0,graphics:0,outlineEdges:0,zones:0,zoneFills:0,keepouts:0,teardrops:0,dimensions:0};
    const note=m=>notes.set(m,(notes.get(m)||0)+1), addNote=observer?observer.diagnostics(note):note;
    const markLayer=l=>{const mapped=standardLayer(l),m=/^In(\d+)\.Cu$/.exec(mapped||"");if(m)inner.add(+m[1]);if(/^User\.\d\d$/.test(mapped))users.add(mapped);};
    const padNet=(part,pad)=>part?.pinNets?.[pad.number]??pad.net??"";
    for(const item of doc.items){
      if(item.net)nets.add(item.net);[item.layer,item.fromLayer,item.toLayer].forEach(markLayer);
      const g=A.placedFootprint(defs,item,doc);
      for(const pad of g?.pads||[]){const net=padNet(item,pad);if(net)nets.add(net);[pad.layer,pad.fromLayer,pad.toLayer].forEach(markLayer);}
      for(const s of g?.shapes||[]){if(s.net)nets.add(s.net);markLayer(s.layer);}
      for(const labels of [item.boardLabels,item.hiddenBoardLabels])for(const label of labels||[])markLayer(label.layer);
    }
    for(const r of WaffleCopper.regions(doc))if(r.net)nets.add(r.net);
    const names=["",...[...nets].sort()],netId=new Map(names.map((s,i)=>[s,i]));
    // A stored layer stack sets the copper count, plane layers, thickness and (setup (stackup)).
    const stack=doc.stackup!=null&&globalThis.WaffleStackup?.stored(doc)?WaffleStackup.kicad(doc,defs):null;
    const stackInner=stack?stack.copper.length-2:0,maxInner=inner.size?Math.max(...inner):0;
    const innerWanted=2*Math.ceil(Math.max(stackInner,maxInner)/2),innerCount=Math.min(30,innerWanted),useStack=!!stack?.stackup&&innerCount===stackInner;
    if(innerWanted>30)addNote("KiCad supports at most 32 copper layers: this board has "+(innerWanted+2)+"; In31.Cu and deeper were left out, so objects on Inner 31 and below are missing.");
    const layerList=[[0,"F.Cu","signal"]];
    for(let i=1;i<=innerCount;i++)layerList.push([i,"In"+i+".Cu",useStack?stack.copper[i][2]:"signal"]);
    const drawing=[...tech,...[...users].sort()];
    layerList.push([31,"B.Cu","signal"],...drawing.map((l,i)=>[32+i,l,"user"]));
    // The designer's names of the drawing layers.
    const userNames=new Map();
    for(const [key,name] of Object.entries(doc.layerNames||{})){const l=fieldLayer(key);if(name&&drawing.includes(l))userNames.set(l,name);}
    const copperLayers=layerList.filter(([,name])=>isCu(name)).map(([,name])=>name);
    const rows=[],boardObjects=[];
    const schematicLinks=new Map(),boardLinkCounts=new Map();
    for(const sheet of project.documents.filter(d=>d.kind==="schematic")){
      for(const part of sheet.items.filter(i=>i.kind==="part"&&i.link)){
        schematicLinks.set(part.link,schematicLinks.has(part.link)?null:{sheet,part});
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
    const kicadBoard=/\.kicad_pcb$/i.test(doc.sourceName||"");
    let technical=kicadBoard;
    const kicadDefinition=def=>!!def&&(/\.kicad_(pcb|mod)$/i.test(def.sourceName||"")||def.source?.kind==="kicad-footprint");
    const omitLayer=(raw,what)=>{let mapped=what==="Graphic"&&technical?fieldLayer(raw):standardLayer(raw);if(!mapped)addNote(what+" on unsupported layer "+String(raw||"(unset)")+" omitted.");return mapped;};
    function effect(size,align="",style) {
      const face=style?.font==="truetype" && style.family?" (face "+q(style.family)+")":"";
      const thickness=style?.width > 0?" (thickness "+n(style.width)+")":style?"":" (thickness "+n(Math.min(.15,size/6))+")";
      const spacing=style?.lineSpacing?" (line_spacing "+n(style.lineSpacing*3/5)+")":"";
      const font="(font"+face+" (size "+n(size)+" "+n(style?.fontWidth ?? size)+")"+thickness+
        (style?.bold?" bold":"")+(style?.italic?" italic":"")+spacing+")";
      return "(effects "+font+(align?" (justify "+align+")":"")+")";
    }
    // A lock is KiCad 6's bare word straight after the record's head, before a gr_text's text, which the
    // importer reads in each form KiCad writes (import-kicad.js lockedOf).
    const lock=o=>o?.locked===true?" "+KR.locked(true):"";
    function segments(points,width,layer,net,key,locked="",source){
      if(!isCu(layer)||!(width>0)){addNote("Tracks with an unresolved copper layer or zero width omitted.");return;}
      for(let i=1,first=true;i<points.length;i++){
        const a=point(points[i-1]),b=point(points[i]);if(a===b)continue;
        const id=first?own(source,key+"/segment/"+i):stamp(key+"/segment/"+i);first=false;
        boardObjects.push("(segment"+locked+" (start "+a+") (end "+b+") (width "+n(width)+") (layer "+q(layer)+") (net "+(netId.get(net)||0)+") "+id+")");counts.segments++;
      }
    }
    // A path that still follows its arc (model.js pathArc) is one KiCad arc through its start,
    // middle and end. A full circle has no such record and keeps its chords. So does a sliver whose
    // three points, at the file's precision, no longer give its radius to 0.02 %: its sagitta is then
    // under 8 um and its chords lie within 2 um of it.
    // A point as written: an arc's middle settles where a reader fits the written ends back to it.
    const written=p=>[+n(p[0]),+n(p[1])];
    function arcThrough(o){
      const g=A.pathArc(o);
      if(!g)return null;
      const [a,b]=[o.points[0],o.points.at(-1)].map(written);
      const m=KR.settledMid(a,A.arcPoint(g,g.start+A.arcSweep(g)/2),b,written);
      const twice=Math.abs((m[0]-a[0])*(b[1]-a[1])-(m[1]-a[1])*(b[0]-a[0])),side=(p,q)=>Math.hypot(q[0]-p[0],q[1]-p[1]);
      return twice>0&&Math.abs(side(a,m)*side(m,b)*side(a,b)/(2*twice)-g.r)<=g.r*2e-4?"(start "+point(a)+") (mid "+point(m)+") (end "+point(b)+")":null;
    }
    function track(o,layer){
      const through=isCu(layer)&&o.width>0&&arcThrough(o);
      if(through){boardObjects.push("(arc"+lock(o)+" "+through+" (width "+n(o.width)+") (layer "+q(layer)+") (net "+(netId.get(o.net)||0)+") "+own(o,o.id+"/arc")+")");counts.arcs++;return;}
      segments(o.points,o.width,layer,o.net,KR.keyOf(o,repeated),lock(o),o);
    }
    function via(o,p,key){
      if(o.stackMode||o.padStack||o.backdrill||(o.ipc4761&&o.ipc4761!=="none"))addNote("Via stacks (per-layer lands, back-drill, IPC-4761) export as plain vias at the nominal diameter. Recreate them in KiCad.");
      if(!(o.diameter>0)||!(o.drill>0)||o.drill>=o.diameter){addNote("Vias without a valid drill and annular ring omitted.");return;}
      const hasSpan=o.fromLayer!=null||o.toLayer!=null;
      let a=hasSpan?standardLayer(o.fromLayer):"F.Cu",b=hasSpan?standardLayer(o.toLayer):"B.Cu";
      if(!isCu(a)||!isCu(b)||a===b){addNote("Vias with ambiguous layer spans omitted.");return;}
      const ord=l=>l==="F.Cu"?0:l==="B.Cu"?31:+l.slice(2,-3);
      if(ord(a)>ord(b))[a,b]=[b,a];const blind=a!=="F.Cu"||b!=="B.Cu";
      if(blind)addNote("Blind or buried via spans are preserved. Confirm via construction and drill technology.");
      boardObjects.push("(via"+(blind?" blind":"")+lock(o)+" "+at(p)+" (size "+n(o.diameter)+") (drill "+n(o.drill)+") (layers "+q(a)+" "+q(b)+") (net "+(netId.get(o.net)||0)+") "+own(o,key)+")");counts.vias++;
    }
    // ---- zones: polygon pours, cut-outs, net-assigned copper fills and teardrops ----
    const R=globalThis.WaffleRules,ruleOf=(()=>{try{return R?.resolver?R.resolver(doc,{project}):null;}catch{return null;}})();
    const rule=(type,o)=>{try{return ruleOf?.(type,o)||null;}catch{return null;}};
    // The copper a zone is saved with is what the fabrication outputs plot (polygon-pour.js
    // outputCopper), as the Altium writer saves it: the stored fill when it is the exact fill for the
    // board as it stands, else that fill made on a copy. A zone never poured stays unfilled.
    const pours=(()=>{
      const drawing=doc.pcbDrawing,stored=WaffleCopper.regions(doc),engine=globalThis.WafflePolygonPour,archive=globalThis.WafflePCBPours;
      if(!stored.length&&!drawing?.sourceHatchSignature&&!Object.keys(drawing?.pourSignatures||{}).length&&!doc.items.some(i=>i.sourcePour!=null))return stored;
      if(engine&&archive)return engine.outputCopper(doc,defs,{project,evaluatedOnly:true}).regions;
      if(archive?.matchesSignature(doc,defs,project))return stored;
      throw Error("Stored polygon copper could not be verified. Load the polygon pour engine before exporting this board.");
    })();
    // A KiCad outline closes itself: a last point on the first is written once (read back, it doubled).
    const ring=pts=>"(pts "+(pts.length>3&&point(pts[0])===point(pts.at(-1))?pts.slice(0,-1):pts).map(p=>"(xy "+point(p)+")").join(" ")+")";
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
    const pourName=region=>{const p=doc.items.find(i=>i.id===region.polygon);return p?.name||((p?.net||region.net||"No Net")+" on "+(p?.layer||region.layer||"?"));};
    function storedFill(region){
      try{
        const stored=WafflePCBPours.contours(region).map(xy=>{const r=[];for(let i=0;i<xy.length;i+=2)r.push([xy[i],xy[i+1]]);return r;});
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
    const exactPriority=pourIndices.every(v=>Number.isInteger(v)&&v<=0);
    const priorityOf=v=>exactPriority?-(+v||0):pourIndices.length-1-pourIndices.indexOf(+v||0);
    const topPriority=exactPriority?Math.max(0,...pourIndices.map(v=>-v))+1:pourIndices.length;
    function zone(o){
      const net=o.net||"",lay=o.layers.length>1?"(layers "+o.layers.map(q).join(" ")+")":"(layer "+q(o.layers[0])+")";
      const parts=["(zone"+lock(o)+" (net "+(netId.get(net)||0)+") (net_name "+q(net)+") "+lay+" "+stamp(o.key)];
      if(o.name)parts.push("(name "+q(o.name)+")");
      parts.push("(hatch edge 0.5)");
      if(o.priority)parts.push("(priority "+o.priority+")");
      parts.push("(connect_pads"+(o.connect?" "+o.connect:"")+" (clearance "+n(o.clearance??0)+"))","(min_thickness "+n(o.minThickness??.25)+")");
      // Without "no" KiCad reads a copper zone as KiCad 5's, its fill outlines stroked min_thickness wide.
      if(o.keepout)parts.push("(keepout "+o.keepout+")");else parts.push("(filled_areas_thickness no)");
      const f=o.fill||{},filled=!o.keepout&&o.fills?.length;
      parts.push("(fill"+(filled?" yes":"")+(f.hatch?" (mode hatch)":"")+" (thermal_gap "+n(f.gap??.5)+") (thermal_bridge_width "+n(f.bridge??.5)+")"+
        (f.island!=null?" (island_removal_mode "+f.island+")"+(f.island===2?" (island_area_min "+n(f.islandArea)+")":""):"")+
        (f.hatch?" (hatch_thickness "+n(f.hatch.width)+") (hatch_gap "+n(f.hatch.gap)+") (hatch_orientation "+n(f.hatch.angle)+")":"")+")");
      parts.push("(polygon "+ring(o.outline)+")");
      if(filled)for(const [l,pts] of o.fills)parts.push("(filled_polygon (layer "+q(l)+") "+ring(pts)+")");
      boardObjects.push(parts.join(" ")+")");
    }
    const CONNECT={direct:"yes",none:"no"};
    function pour(o){
      const allCu=o.cutout&&o.layer==="Multi",l=allCu?null:standardLayer(o.layer);
      if(!allCu&&!isCu(l)){addNote("Polygon pours on layers KiCad cannot map omitted.");return;}
      let pts=(o.points||[]).slice();if(pts.length>3&&point(pts[0])===point(pts.at(-1)))pts.pop();
      if(pts.length<3){addNote("Polygon pours with fewer than three vertices omitted.");return;}
      if(o.cutout){
        const layers=allCu?copperLayers:[l];
        zone({key:KR.keyOf(o,repeated),layers,outline:pts,name:o.name||"",clearance:0,locked:o.locked,keepout:"(tracks allowed) (vias allowed) (pads allowed) (copperpour not_allowed) (footprints allowed)"});
        counts.keepouts++;addNote("Polygon pour cut-outs became KiCad rule areas that forbid copper pours.");return;
      }
      if(o.shelved)addNote("Shelved polygon pours export as unfilled zones. KiCad has no shelving; refill or delete them there.");
      const style=o.connectStyle||"relief";
      if(style==="auto")addNote("Pours with the Auto (smart) connect style use thermal reliefs in KiCad. Per-pad direct connections need a zone_connection rule or pad override there.");
      if(o.connectOverrides&&Object.keys(o.connectOverrides).length)addNote("Per-pad pour connect overrides are not transferred. Set pad zone connections in KiCad.");
      if((o.viaConnectStyle||"direct")!=="direct")addNote("KiCad zones always join vias directly: another via connect style was not transferred.");
      if(o.reliefEntries===2||o.reliefAngle===45)addNote("Two-spoke and 45° thermal reliefs export as KiCad's default four-spoke reliefs.");
      const clearance=o.clearance??rule("clearance",{net:o.net||"",layer:o.layer})?.gap??.2;
      const fills=pours.filter(r=>r.polygon===o.id&&r.layer===o.layer).map(storedFill).filter(Boolean).map(r=>[l,r]);
      const island=o.removeDeadCopper===false?1:o.islandAreaThreshold>0?2:0;
      const hatched=o.fillMode==="hatched";
      zone({key:KR.keyOf(o,repeated),layers:[l],net:o.net,locked:o.locked,name:o.name||"",priority:priorityOf(o.pourIndex),connect:CONNECT[style]||"",clearance,
        minThickness:Math.min(.25,Math.max(.01,o.minPrimLength||.25)),outline:pts,fills,
        fill:{gap:o.reliefAirGap??.254,bridge:o.reliefConductorWidth??.254,island,islandArea:o.islandAreaThreshold,
          hatch:hatched?{width:o.hatchWidth||.15,gap:Math.max(.01,(o.hatchPitch||.5)-(o.hatchWidth||.15)),angle:o.hatchAngle??45}:null}});
      counts.zones++;if(fills.length)counts.zoneFills+=fills.length;
      if(o.pourOverSameNet===false)addNote("Pours that do not pour over same-net copper export with KiCad's default, which does.");
    }
    // Net-assigned filled copper (fills, regions, teardrops) has no KiCad graphic with a net:
    // it becomes a top-priority solid zone whose stored fill is exactly the source copper.
    function copperZone(o,l,key){
      let pts=(o.points||[]).slice();if(pts.length>3&&point(pts[0])===point(pts.at(-1)))pts.pop();
      if(pts.length<3)return false;
      const teardrop=o.teardrop===true||/^teardrop:/.test(o.groupId||"");
      zone({key,layers:[l],net:o.net,locked:o.locked,name:teardrop?"Teardrop":"",priority:topPriority,connect:"yes",clearance:rule("clearance",{net:o.net,layer:o.layer})?.gap??.2,
        minThickness:.01,outline:pts,fills:[[l,pts]],fill:{island:1}});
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
      return D.dimensionPrimitives(o).flatMap((p,i)=>graphic({...p,dimension:undefined,...(o.locked===true?{locked:true}:{})},null,key+"/dim/"+i));
    }
    // A text that turns with its footprint writes "unlocked" inside its position, the one place every
    // KiCad from 6 on reads it; a bare word after (at) stops KiCad 8 and later loading the board.
    function text(which,label,p,a,l,size,key,align="",hide=false,exact,style,locked=""){
      const head=which==="board"?"gr_text":"fp_text "+which,place=at(p,a,exact);
      return "("+head+locked+" "+q(label)+" "+(style?.upright===false?place.slice(0,-1)+" unlocked)":place)+" (layer "+q(l)+")"+
        (hide?" hide":"")+" "+effect(size,align,style)+" "+stamp(key)+")";
    }
    // A keep-out's restrictions (model.js keepoutBlocks) as KiCad's. KiCad has one pad restriction: it
    // blocks pads when the keep-out blocks either kind.
    function keepoutRules(o){
      const blocks=kind=>A.keepoutBlocks(o,kind),on=b=>b?"not_allowed":"allowed";
      if(blocks("smdPad")!==blocks("throughPad"))addNote("Keep-outs that block only SMD or only through-hole pads block all pads in KiCad.");
      return "(tracks "+on(blocks("track"))+") (vias "+on(blocks("via"))+") (pads "+on(blocks("smdPad")||blocks("throughPad"))+") (copperpour "+on(blocks("copper"))+") (footprints allowed)";
    }
    function graphic(o,parent,key,exactText=false){
      // Keep-outs (pcb-draw.js): KiCad keep-out rule areas on their copper layer, or on all copper layers.
      if(!parent&&(o.keepout===true||/^keep-?out/i.test(o.layer||""))){
        const all=o.keepout!==true,outlines=globalThis.WafflePCBDraw?.keepoutOutlines?.(o)||(o.fill&&o.points?.length>2?[o.points]:[]);
        if(!all&&!isCu(standardLayer(o.layer))){addNote("Keep-outs on layers KiCad cannot map omitted.");return [];}
        addNote(outlines.length?"Keepout objects became KiCad keep-out rule areas.":"Keepout tracks and arcs need pcb-draw.js to export as rule areas; omitted.");
        // A zone names its copper layers: "*.Cu" is a pad's wildcard, an undefined layer on a zone.
        const layers=all?copperLayers:[standardLayer(o.layer)];
        outlines.forEach((poly,i)=>{counts.graphics++;counts.keepouts++;zone({key:i?key+"/keepout/"+i:key,layers,outline:poly,clearance:0,locked:o.locked,
          keepout:keepoutRules(o)});});
        return [];
      }
      if(!parent&&o.dimension){const out=dimension(o,key);if(out)return out;}
      // Footprint special strings become KiCad text variables, resolved per footprint.
      if(parent&&(o.kind==="text"||o.kind==="label")&&/^\.(?:designator|comment)$/i.test(o.text)){
        const ref=/^\.designator$/i.test(o.text);
        o={...o,text:o.sourceTextBox?String(parent[ref?"ref":"value"]||""):ref?"${REFERENCE}":"${VALUE}"};
      }
      // A footprint's drawings have no lock of their own (the importer reports a source one).
      const stem=parent?"fp_":"gr_",side=parent?.layer==="Bottom"?"B.":"F.",locked=parent?"":lock(o);
      const l=o.layer?omitLayer(o.layer,"Graphic"):o.style==="package"?side+"Fab":side+"SilkS";
      if(!l)return [];
      if(isCu(l)&&o.net){
        if(o.points && !o.fill && o.width>0){
          let ps=o.closed?[...o.points,o.points[0]]:o.points;
          if(parent){ps=ps.map(p=>A.world(p,parent));addNote("Net-assigned footprint lines became board segments and move independently of their footprint.");}
          segments(ps,o.width,l,o.net,key,locked);
        }else if(!parent&&o.fill&&copperZone(o,l,key)){}
        else addNote("Net-assigned copper fills or graphics without a native routed equivalent omitted.");
        return [];
      }
      const common="(layer "+q(l)+") (width "+n(o.width??.12)+")";
      if((o.kind==="text"||o.kind==="label")&&globalThis.WafflePCBText){
        // Stroke text and TrueType text in a named face stay editable KiCad text; barcode, framed and
        // knockout text become filled polygons identical to the Gerber regions.
        o=WafflePCBText.withLetters(o,doc);
        const textLayer={layer:parent?o.layer:o.layer||"Silk"};
        const k=exactText?{mode:"poly",...WafflePCBText.toPrimitives(o,textLayer)}:WafflePCBText.kicad(o,textLayer);
        if(k.mode==="poly"){
          const out=[];
          k.regions.forEach((r,i)=>{counts.graphics++;out.push("("+stem+"poly"+locked+" (pts "+r.map(p=>"(xy "+point(p)+")").join(" ")+") (layer "+q(l)+") (width 0) (fill solid) "+stamp(key+"/poly/"+i)+")");});
          k.strokes.forEach((st,i)=>{for(let j=1;j<st.points.length;j++){counts.graphics++;out.push("("+stem+"line"+locked+" (start "+point(st.points[j-1])+") (end "+point(st.points[j])+") (layer "+q(l)+") (width "+n(st.width)+") "+stamp(key+"/stroke/"+i+"/"+j)+")");}});
          return out;
        }
        if(k.note)addNote(k.note);
        const a=(parent?.angle||0)+(o.angle||0);
        const justify=(o.justify==null?(o.align==="center"?"":o.align==="right"?"right bottom":"left bottom")+(k.mirror?" mirror":""):k.justify).trim();
        counts.graphics++;
        return ["("+(parent?"fp_text user":"gr_text"+locked)+" "+q(o.text)+" "+at([o.x,o.y],a,!parent?observer?.precision?.angle(o):undefined)+" (layer "+q(l)+") (effects (font"+(k.face?" (face "+q(k.face)+")":"")+" (size "+n(k.size)+" "+n(k.fontWidth ?? k.size)+") (thickness "+n(o.width>0?o.width:Math.min(.15,k.size/6))+")"+(o.bold?" bold":"")+(k.italic?" italic":"")+")"+(justify?" (justify "+justify+")":"")+") "+stamp(key)+")"];
      }
      if(o.kind==="text"||o.kind==="label"){
        const a=(parent?.angle||0)+(o.angle||0),align=o.align==="center"?"":o.align==="right"?"right bottom":"left bottom";counts.graphics++;
        return [text(parent?"user":"board",o.text,[o.x,o.y],a,l,o.size||.75,key,align,false,!parent?observer?.precision?.angle(o):undefined,undefined,locked)];
      }
      if(o.kind==="circle"){
        counts.graphics++;return ["("+stem+"circle"+locked+" (center "+point([o.x,o.y])+") (end "+point([o.x+o.r,o.y])+") "+common+" (fill "+(o.fill?"solid":"none")+") "+stamp(key)+")"];
      }
      const through=!o.closed&&!o.fill&&arcThrough(o);
      if(through){counts.graphics++;return ["("+stem+"arc"+locked+" "+through+" "+common+" "+stamp(key)+")"];}
      let ps=o.points||[];
      // An open path whose ends meet is written as a polygon, without its last point; a polygon keeps the
      // points it has (one read from KiCad with its first point repeated reads back the same).
      const loop=ps.length>2&&point(ps[0])===point(ps.at(-1));
      if(loop&&!o.fill&&!o.closed)ps=ps.slice(0,-1);
      if((o.fill||o.closed||loop)&&ps.length>=3){
        counts.graphics++;return ["("+stem+"poly"+locked+" (pts "+ps.map(p=>"(xy "+point(p)+")").join(" ")+") "+common+" (fill "+(o.fill?"solid":"none")+") "+stamp(key)+")"];
      }
      const lines=[];
      for(let i=1;i<ps.length;i++){
        // A line that starts where it ends is a dot KiCad plots; inside a path it adds nothing.
        if(ps.length>2&&point(ps[i-1])===point(ps[i]))continue;
        // The first line is the object's own record (its UUID, when read from KiCad); the rest derive theirs.
        lines.push("("+stem+"line"+locked+" (start "+point(ps[i-1])+") (end "+point(ps[i])+") "+common+" "+stamp(lines.length?key+"/line/"+i:key)+")");counts.graphics++;
      }
      return lines;
    }
    // A custom outline that is exactly one of KiCad's parametric pads is written as that pad (the
    // importer holds a trapezoid and a chamfered rectangle as their outlines): a centred rectangle,
    // a trapezoid (size and rect_delta), or a rectangle with equal 45 degree chamfers on some corners.
    const parametricPad=KR.parametricPad;
    // The board's mask and paste margins (the rules for no object in particular, KiCad's setup values in
    // designRules). A pad whose own margin
    // differs writes it; KiCad reads a pad's zero margin as the board's before KiCad 9.
    const boardFilm={mask:rule("solderMask",{})?.expansion??0,paste:rule("pasteMask",{})?.expansion??0};
    const margin=(v,board,name)=>{
      if(!Number.isFinite(v)||Math.abs(v)>100||Math.abs(v-board)<1e-9)return "";
      if(v===0){addNote("Pads with no mask or paste margin on a board with one take the board's in KiCad before KiCad 9.");return "";}
      return " ("+name+" "+n(v)+")";
    };
    function pad(o,parent,p,key,source){
      const w=o.w,h=o.h,d=o.drill||0,net=padNet(parent,o);
      if(!(w>0&&h>0)||d<0||d>Math.min(w,h)+.000001){addNote("Pads with inconsistent copper or drill dimensions omitted.");return [];}
      const npth=d>0&&(o.plated===false||o.layer==="Mechanical"||(o.plated!==true&&!net&&!o.number&&Math.abs(w-d)<1e-6&&Math.abs(h-d)<1e-6));
      if(npth&&net){addNote("Mechanical holes with a net omitted. Resolve their plating in the source design.");return [];}
      const layer=o.layer||(d>0?"Multi":parent.layer||"Top"),l=standardLayer(layer);
      const type=npth?"np_thru_hole":d>0?"thru_hole":"smd";
      const film=type==="smd"&&["F.Paste","B.Paste","F.Mask","B.Mask"].includes(l);
      if(type==="smd" && !film && (!isCu(l)||layer==="Multi")){addNote("Surface pads on unresolved copper layers omitted.");return [];}
      const surf=l?.startsWith("F.")?"F.":l?.startsWith("B.")?"B.":"";
      const maskOf=side=>o.tent?.[side]!==true;
      const pasteAps=(!film&&!(d>0)&&surf&&o.noPaste!==true&&Array.isArray(o.pasteApertures))
        ?o.pasteApertures.filter(ap=>ap&&Number.isFinite(ap.x)&&Number.isFinite(ap.y)&&Number.isFinite(ap.w)&&Number.isFinite(ap.h)&&ap.w>0&&ap.h>0&&Math.abs(ap.x)<=KICAD_MAX&&Math.abs(ap.y)<=KICAD_MAX&&ap.w<=KICAD_MAX&&ap.h<=KICAD_MAX)
        :[];
      const hasPasteAps=pasteAps.length>0;
      const layers=film?[l]:d>0?["*.Cu",...(maskOf("top")&&maskOf("bottom")?["*.Mask"]:maskOf("top")?["F.Mask"]:maskOf("bottom")?["B.Mask"]:[])]
        :surf?[l,...(o.noPaste===true||hasPasteAps?[]:[surf+"Paste"]),...(maskOf(surf==="F."?"top":"bottom")?[surf+"Mask"]:[])]:[l];
      if(d>0 && !npth && layer!=="Multi")addNote("Drilled pads use through plating on all copper layers. Confirm their source pad stacks.");
      const s=(o.shape||"round").toLowerCase();
      // A slot (slotLength along slotAngle from the pad's X axis) is KiCad's oval drill, sized along the
      // pad's axes. Off-axis slots in a round or polygon pad turn the pad and counter-turn its outline.
      const slot=d>0&&o.slotLength>d+1e-6,across=slot?(((o.slotAngle||0)%180)+180)%180:0;
      let turn=slot&&Math.abs(across-90)>1e-6&&across>1e-6&&180-across>1e-6?o.slotAngle:0;
      const spin=v=>turn?A.rotate(v,-turn):v;
      // The land engine names the shape (pcb-appearance.js padShape): a round pad with unequal sides is
      // a capsule, which is KiCad's oval. A true ellipse and an octagon have no KiCad pad, and neither
      // has a capsule whose slot is at an angle to it: that pad turns with its slot.
      const land=WaffleResolvedLand.shape(s,w,Math.abs(w-h)<.000001?w:h,true),outline=land==="custom"&&Array.isArray(o.poly)&&o.poly.length>2?o.poly:null;
      const native=outline&&!turn&&!o.sourceAnchor?parametricPad(outline):null;
      let shape,extra="",size=[w,h];
      if(land==="rect")shape="rect";
      else if(land==="roundrect"){shape="roundrect";extra=" (roundrect_rratio "+n(A.padCornerRatio(o))+")";}
      else if(land==="circle")shape="circle";
      else if(land==="obround"&&!turn)shape="oval";
      else if(native)({shape,size,extra}=native);
      else if(outline){
        // Custom polygon pads (footprint editor, KiCad and EasyEDA imports): one polygon primitive, so
        // the copper is exactly the stored outline, around the source's own anchor while that still
        // lies within it (import-kicad.js sourceAnchor, model.js landWithin), else around a minimal one.
        shape="custom";
        const a=o.sourceAnchor,round=a?.shape!=="rect",kept=a&&a.w>0&&a.h>0&&Math.min(a.w,a.h)>=d&&(round||!turn)&&A.landWithin(round,a.w,a.h,outline);
        const anchor=Math.max(d,.01);size=kept?[a.w,a.h]:[anchor,anchor];
        extra=" (options (clearance outline) (anchor "+(kept&&!round?"rect":"circle")+")) (primitives (gr_poly (pts "+outline.map(v=>"(xy "+point(spin(v))+")").join(" ")+") (width 0) (fill yes)))";
      }
      else if(land==="ellipse"||land==="octagon"||land==="obround"){
        // A polygon keeps the envelope of a shape KiCad has no pad for.
        shape="custom";let vertices;
        if(land==="obround"){
          // Two half circles of the short side's radius, on the ends of the long axis.
          const r=Math.min(w,h)/2,l=Math.max(w,h)/2-r,cap=i=>(i%33)*Math.PI/32+(i<33?-1:1)*Math.PI/2;
          vertices=Array.from({length:66},(_,i)=>A.rotate([(i<33?l:-l)+r*Math.cos(cap(i)),r*Math.sin(cap(i))],w>h?0:90));
          addNote("Capsule pads with a slot at an angle to their sides use 64-sided custom outlines.");
        }else if(land==="octagon"){
          const t=Math.min(w,h)*.25,x=w/2,y=h/2;vertices=[[-x+t,-y],[x-t,-y],[x,-y+t],[x,y-t],[x-t,y],[-x+t,y],[-x,y-t],[-x,-y+t]];
        }else{vertices=Array.from({length:64},(_,i)=>[w/2*Math.cos(i*Math.PI/32),h/2*Math.sin(i*Math.PI/32)]);addNote("Elliptical pads with unequal axes use 64-sided custom outlines.");}
        const anchor=Math.max(d,Math.min(w,h)*.25);size=[anchor,anchor];
        extra=" (options (clearance outline) (anchor circle)) (primitives (gr_poly (pts "+vertices.map(v=>"(xy "+point(spin(v))+")").join(" ")+") (width 0) (fill yes)))";
      }else{addNote("Unsupported pad shape "+s+" omitted.");return [];}
      if(turn&&shape!=="circle"&&shape!=="custom"){turn=0;addNote("Slots at an angle to a rectangular pad's sides follow the nearest pad axis. Check their drill in KiCad.");}
      const along=!slot||(turn?true:across<45||across>135);
      const drill=!d?"":slot?" (drill oval "+(along?n(o.slotLength)+" "+n(d):n(d)+" "+n(o.slotLength))+")":" (drill "+n(d)+")";
      counts.pads++;
      const out=["(pad "+q(npth?"":o.number??"")+" "+type+" "+shape+" "+at(p,(parent.angle||0)+(o.angle||0)+turn,source&&!turn?observer?.precision?.angle(source):undefined)+" (size "+point(size)+")"+drill+" (layers "+layers.map(q).join(" ")+")"+(net?" (net "+netId.get(net)+" "+q(net)+")":"")+
        (film?"":margin(o.maskExpansion,boardFilm.mask,"solder_mask_margin")+(d>0||o.noPaste===true||hasPasteAps?"":margin(o.pasteExpansion,boardFilm.paste,"solder_paste_margin")))+extra+" "+stamp(key)+")"];
      if(hasPasteAps){
        const padAng=o.angle||0,globalAng=(parent.angle||0)+padAng;
        for(let j=0;j<pasteAps.length;j++){
          const ap=pasteAps[j];
          const off=padAng?A.rotate([ap.x,ap.y],padAng):[ap.x,ap.y];
          const pos=[p[0]+off[0],p[1]+off[1]];
          if(!Number.isFinite(pos[0])||!Number.isFinite(pos[1])||Math.abs(pos[0])>KICAD_MAX||Math.abs(pos[1])>KICAD_MAX)continue;
          counts.pads++;
          out.push('(pad "" smd rect '+at(pos,globalAng)+" (size "+point([ap.w,ap.h])+") (layers "+q(surf+"Paste")+") "+stamp(key+"/paste/"+j)+")");
        }
      }
      return out;
    }
    const usedRefs=new Set(doc.items.filter(i=>i.kind==="part").map(i=>i.ref.toUpperCase()));
    let freeIndex=0;
    function footprint(item,g,wrapper=false,source,isPrimary=false){
      // KiCad footprints have no mirror flag: a mirrored part writes its reflected footprint.
      const mirror=item.mirror===true,{item:frame,footprint:local}=A.pcbMirror.placed(item,g),flip=p=>p&&mirror?[-p[0],p[1]]:p;
      g=local;
      const raw=item.layer||"Top";
      if(!["Top","Bottom"].includes(raw)){addNote("Footprints with unresolved component side omitted.");return;}
      const side=raw==="Top"?"F.":"B.";
      // A footprint read from KiCad keeps its library identity ("Library:Name", import-kicad.js source.entry).
      const def=defs.get(item.def),entry=isPrimary&&def?.source?.kind==="kicad-footprint"&&/^[^:\x00-\x1f]+:[^:\x00-\x1f]+$/.test(def.source.entry||"")?def.source.entry:null;
      const fk=KR.keyOf(item,repeated);
      const lines=["(footprint "+q(entry||footprintId(g.name))+lock(item)+" (layer "+q(side+"Cu")+") "+own(item,fk+"/footprint"),"  "+at([item.x,item.y],item.angle,wrapper?undefined:observer?.precision?.angle(item))];
      const path=item.link&&boardLinkCounts.get(item.link)===1&&symbolPath(item.link);
      if(path)lines.push("  (path "+q(path)+")");
      else if(!wrapper&&schematicLinks.has(item.link))addNote("Ambiguous schematic links omitted from footprint paths.");
      // Without its schematic in the project, a footprint read from KiCad keeps its own sheet path to its symbol.
      else if(!wrapper&&!schematicLinks.size&&/^(\/[0-9a-f-]{1,64})+$/i.test(item.kicadPath||"")&&boardLinkCounts.get(item.link)===1)lines.push("  (path "+q(item.kicadPath)+")");
      if(!wrapper&&def?.description)lines.push("  (descr "+q(def.description)+")");
      if(!wrapper&&def?.parameters?.Keywords)lines.push("  (tags "+q(def.parameters.Keywords)+")");
      const box=A.bounds(A.symbolPoints(g))||[0,0,0,0],localRef=flip(item.refAt)||[(box[0]+box[2])/2,box[1]-.7],localValue=flip(item.valueAt)||[(box[0]+box[2])/2,box[3]+1];
      if(wrapper)lines.push("  (attr exclude_from_bom exclude_from_pos_files)");
      else{
        // The attributes the model holds. Do not populate is KiCad 8's attribute: left out, the part is in
        // KiCad's BOM and position files; KiCad 6 and 7 do not know the word.
        const attr=[item.parameters?.["Board only"]==="yes"?"board_only":"",item.excludeFromBOM===true?"exclude_from_bom":"",item.dnp===true?"dnp":""].filter(Boolean);
        if(attr.length)lines.push("  (attr "+attr.join(" ")+")");
        if(item.dnp===true)addNote("Do-not-populate parts carry KiCad 8's footprint attribute: KiCad 6 and 7 cannot open the board.");
        // The part's own fields (manufacturer, supplier, footprint filters ...), as the importer reads them.
        for(const [k,v] of Object.entries(item.parameters||{}))if(k!=="Board only"&&!/^(Reference|Value|Footprint|Datasheet|Description)$/.test(k)&&typeof v==="string"&&v)lines.push("  (property "+q(k)+" "+q(v)+")");
      }
      const appearance=globalThis.WafflePCBAppearance, native=appearance?.sourceLabels(doc,item);
      const placer=globalThis.WaffleDesignators,placed=item.designator && placer?.label(item,defs.get(item.def));
      const fields=new Map([...(item.boardLabels||[]),...(item.hiddenBoardLabels||[])]
        .filter(a=>typeof a.upright==="boolean").map(a=>[a.field,a]));
      function componentField(field, which, local, layer, size, hide, show) {
        const row=fields.get(field), sourceLayer=row && fieldLayer(row.layer);
        const key=fk+"/"+field, value=item[field]||"";
        if(!sourceLayer)return text(which,value,local,0,layer,size,key,"",hide);
        const anchor=appearance.textJustification(row);
        const [vertical,horizontal]=anchor==="center"?[]:anchor.split("-");
        const justify=[horizontal==="center"?"":horizontal,vertical==="middle"?"":vertical,appearance.textMirrored(row,row.layer)?"mirror":""].filter(Boolean).join(" ");
        const hidden=wrapper || show===false || (field==="ref" && !!placed) ||
          (item.hiddenBoardLabels?.includes(row) && show!==true);
        return text(which,value,flip(row.at),(item.angle||0)+row.angle,sourceLayer,row.size,key,justify,hidden,undefined,row);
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
      const board=technical;technical=kicadBoard||kicadDefinition(def);
      for(const s of shapes){
        const key=fk+"/shape/"+shapeIndex++;
        for(const token of graphic(s,frame,key))lines.push("  "+token);
      }
      technical=board;
      // A standalone pad's synthetic footprint is only an output container. Let
      // the outer item observe the source pad and its diagnostic exactly once.
      const pads=observer&&!wrapper?observer.items(doc,g.pads,()=>counts.pads+counts.vias,"Footprint pad",item.id):g.pads;
      let padIndex=0;
      for(const p of pads){
        const i=padIndex++;
        if(p.kind==="via"){via({...p,net:padNet(item,p)},A.world([p.x,p.y],frame),fk+"/via/"+i);addNote("Footprint-owned vias became board vias.");continue;}
        const tokens=pad(p,frame,[p.x,p.y],fk+"/pad/"+i,source || (!item.angle && !mirror ? p : undefined));
        if(!tokens.length && wrapper)return;
        for(const token of tokens)lines.push("  "+token);
      }
      lines.push(")");rows.push(lines.join("\n  "));counts.footprints++;if(wrapper)counts.standalonePads++;else counts.components++;
    }
    // An outline edge's UUID follows from where it runs (no two edges run alike), so a board read back writes the same.
    const edgeStamp=head=>KR.tstamp(uid("Edge.Cuts\u001f"+head));
    const exact=doc.outline?.length>=3&&globalThis.WaffleBoardShape?WaffleBoardShape.fresh(doc):null;
    if(exact){
      // Exact board shape: Edge.Cuts lines, arcs (start/mid/end) and circles, cutouts included.
      const S=WaffleBoardShape;
      [exact.contour,...(exact.cutouts||[])].forEach(c=>c.forEach(g=>{
        let head;
        if(g.kind==="arc"){
          const w=S.sweep(g);
          head=Math.abs(w)>359.999?"(gr_circle (center "+point(g.c)+") (end "+point(S.pointAt(g.c,g.r,g.start))+")":
            "(gr_arc (start "+point(S.head(g))+") (mid "+point(S.pointAt(g.c,g.r,g.start+w/2))+") (end "+point(S.tail(g))+")";
        }else{const a=point(g.a),b=point(g.b);if(a===b)return;head="(gr_line (start "+a+") (end "+b+")";}
        boardObjects.push(head+' (layer "Edge.Cuts") (width 0.05) '+edgeStamp(head)+")");counts.outlineEdges++;
      }));
    }else if(doc.outline?.length>=3){
      const pts=doc.outline.slice();if(point(pts[0])===point(pts.at(-1)))pts.pop();
      if(A.validOutline && !A.validOutline(pts))addNote("The perimeter is invalid. Its editable edges require repair in KiCad.");
      for(let i=0;i<pts.length;i++){
        const a=point(pts[i]),b=point(pts[(i+1)%pts.length]);if(a===b)continue;
        const head="(gr_line (start "+a+") (end "+b+")";
        boardObjects.push(head+' (layer "Edge.Cuts") (width 0.05) '+edgeStamp(head)+")");counts.outlineEdges++;
      }
    }else addNote("No closed board outline available.");
    for(const o of observer?observer.items(doc,doc.items,()=>rows.length+boardObjects.length):doc.items){
      if(o.kind==="part"){
        const def=defs.get(o.def),resolved=A.placedFootprint(defs,o,doc);
        const isPrimary=!!resolved && resolved===def?.footprint;
        const g=(isPrimary?observer?.precision?.footprint(doc,def):null)||resolved;
        if(g)footprint(o,g,false,undefined,isPrimary);else addNote("Components without a footprint omitted.");
      }else if(o.kind==="pad"){
        let ref;do{ref="ATR_PAD"+(++freeIndex);}while(usedRefs.has(ref));usedRefs.add(ref);
        footprint({id:o.id,ref,value:"Board pad",x:o.x,y:o.y,angle:0,layer:o.layer==="Bottom"?"Bottom":"Top",pinNets:{},...(o.locked===true?{locked:true}:{})},
          {name:"BoardPad",shapes:[],pads:[{...o,x:0,y:0}]},true,o);
      }else if(o.kind==="via")via(o,[o.x,o.y],o.id);
      else if(o.kind==="track")track(o,omitLayer(o.layer,"Track"));
      else if(o.kind==="graphic"||o.kind==="label")boardObjects.push(...graphic(o,null,KR.keyOf(o,repeated)));
      else if(o.kind==="polygon")pour(o);
      else addNote("Unsupported board item "+o.kind+" omitted.");
    }
    const flexLoss=WaffleFlexTransfer.loss(doc,"KiCad"),flexDrawing=flexLoss?WaffleFlexTransfer.drawing(WaffleRigidFlex.regionsResolved(doc,defs),"Mechanical"):[];
    for(const o of flexDrawing)boardObjects.push(...graphic(o,null,o.id));
    if(flexLoss){
      addNote(flexLoss+(flexDrawing.length?" Their outlines and bend lines are drawn on Dwgs.User for reference.":""));
      observer?.observed(doc,{id:"rigid-flex"},"Rigid-flex data","dropped",flexLoss);
    }
    // Stored pour fills that belong to no polygon (read-only Altium pours) become zones
    // around their outer ring, with their copper as the stored fill.
    pours.forEach((r,i)=>{
      if(r.polygon!=null&&doc.items.some(x=>x.id===r.polygon))return;
      const l=standardLayer(r.layer);if(!isCu(l))return;
      let rings;try{rings=WafflePCBPours.contours(r).map(xy=>{const o=[];for(let k=0;k<xy.length;k+=2)o.push([xy[k],xy[k+1]]);return o;});}catch{return;}
      const sizes=rings.map(x=>Math.abs(signedArea(x)));let big=0;for(let k=1;k<rings.length;k++)if(sizes[k]>sizes[big])big=k;
      const outer=rings[big]||[],f=storedFill(r);
      if(outer.length<3||!f)return;
      zone({key:"pour/"+i,layers:[l],net:r.net,name:"Imported fill",priority:0,connect:"yes",clearance:rule("clearance",{net:r.net||"",layer:r.layer})?.gap??.2,outline:outer,fills:[[l,f]],fill:{island:1}});
      counts.zones++;counts.zoneFills++;addNote("Read-only imported pour fills became zones around their outer edge, filled with the imported copper. A KiCad refill pours them again from that outline.");
    });
    const base=observer?.fileStem?.(doc)||nameFor(doc.name,"");
    const design=designRules(doc,project,names.slice(1),base,observer);
    for(const m of design.notes)addNote(m);
    const defaultThickness=(()=>{try{const t=globalThis.WaffleStackup?.thickness?.(doc,defs);return t>0?t:1.6;}catch{return 1.6;}})();
    const header=['(kicad_pcb (version 20211014) (generator waffle)','  (general (thickness '+n(stack?stack.thickness:doc.thickness??defaultThickness)+'))','  (paper "A4")','  (title_block (title '+q(doc.name)+') (comment 1 "Editable Waffle interchange. Verify stackup and design rules before fabrication."))','  (layers',
      ...layerList.map(([id,l,t])=>"    ("+id+" "+q(l)+" "+t+(userNames.has(l)?" "+q(userNames.get(l)):"")+")"),"  )",...(useStack?["  (setup",...stack.stackup.map(l=>"    "+l),"    "+design.setup,"  )"]:["  (setup "+design.setup+")"]),
      ...names.map((name,i)=>"  (net "+i+" "+q(name)+")")];
    const content=[...header,...rows.map(row=>"  "+row),...boardObjects.map(row=>"  "+row),")",""].join("\n");
    const librarySources=new Set(doc.items.filter(i=>i.kind==="part").map(i=>defs.get(i.def)?.sourceName).filter(s=>s&&s!==doc.sourceName));
    const libraryNotes=(project.importNotes||[]).filter(note=>librarySources.has(note.split(" — ")[0]));
    const diagnostics=[...new Set([...(doc.notes||[]),...libraryNotes])];
    if(design.files.length)diagnostics.push("Design rules travel in "+design.files.map(f=>f.ext).join(" and ")+" next to the board (net classes, board minimums and custom rules). Save them with the same name in the same folder, or use the KiCad project (.zip) export.");
    else diagnostics.push("Waffle design rules are not transferred to KiCad. Recreate and verify them before fabrication.");
    if(doc.sourceRules?.length)diagnostics.push("The source design's original rule records ("+doc.sourceRules.length+") are not transferred; only Waffle's rules are.");
    diagnostics.push("Mask and paste openings use the board-wide expansion"+(useStack?"":"; the physical stackup and dielectric properties are not represented")+". Per-pad overrides are not transferred.");
    if(stack&&!useStack)diagnostics.push("The layer stack was not written because KiCad needs an even number of copper layers matching the board objects.");
    if(!stack&&doc.thickness==null)diagnostics.push("No layer stack is saved for this board, so the KiCad board uses the default stack thickness of "+n(defaultThickness)+" mm shown in the Layer Stack Manager. Save the stack there to export its layers.");
    if(!useStack&&innerCount>Math.max(maxInner,stackInner))diagnostics.push("An unused inner copper layer was included to make an even KiCad layer stack.");
    for(const [msg,count] of notes)diagnostics.push(msg+(count>1?" ("+count+" instances)":""));
    return {name:base+".kicad_pcb",content,diagnostics,counts,files:design.files.map(f=>({name:base+f.ext,content:f.content}))};
  }
  function exportBOM(project,requested){
    const variants=globalThis.WaffleVariants;
    const view=A.variants.forOutput(project);
    const d=docFor(view,view===project ? requested : requested?.id || requested);
    if(!d)throw Error("Choose a schematic or board to export.");
    project=view;
    const defs=new Map(project.library.map(d=>[d.id,d]));
    const appliedParams=variants?.appliedParameters(project,defs);
    const {parameters,fieldOf,fallbackParameters}=A.partParameters;
    const read=appliedParams || parameters;
    function csv(value){
      // Keep spreadsheets from evaluating text as a formula, but leave plain numbers such as -5 alone (as bom.js csvCell).
      let s=String(value??"");if(/^[=+@\-\t\r]/.test(s)&&!/^[+-]?\d+(\.\d+)?$/.test(s))s="'"+s;
      return '"'+s.replace(/"/g,'""')+'"';
    }
    const counterparts=new Map();
    for(const other of project.documents.filter(doc=>doc.kind!==d.kind)){
      for(const item of other.items.filter(i=>i.kind==="part"&&i.link)){
        counterparts.set(item.link,counterparts.has(item.link)?null:item);
      }
    }
    const parts=d.items.filter(i=>i.kind==="part").sort((a,b)=>a.ref.localeCompare(b.ref,"en",{numeric:true}));
    const cells=[["Designator","Value","Footprint","Manufacturer","Manufacturer part number"]];
    for(const i of parts){
      const def=defs.get(i.def),mate=counterparts.get(i.link),other=mate && defs.get(mate.def);
      const fallback=mate && read(mate,other);
      const pars=appliedParams ? appliedParams(i,def,fallback) : fallbackParameters(parameters(i,def),fallback);
      const fields=fieldOf(pars);
      const fpName=A.placedFootprint(defs,i)?.name||i.footprintName||def?.footprintName||(mate&&A.resolveFootprint(other,mate)?.name)||mate?.footprintName||other?.footprint?.name||"";
      cells.push([i.ref,i.value,fpName,fields.manufacturer,fields.mpn||pars["PART NUMBER"]||""]);
    }
    return {name:nameFor(d.name,"-BOM.csv"),content:cells.map(row=>row.map(csv).join(",")).join("\r\n")+"\r\n",diagnostics:["Lists placed components on the selected document, including do-not-populate placements."],counts:{components:parts.length}};
  }
  // A whole KiCad project: the board (or the first board) with its .kicad_pro and .kicad_dru,
  // and every schematic sheet. The root sheet is named after the project, as KiCad expects.
  // Returns {name, files:[{name,content}], diagnostics, counts, bytes?} (bytes: a store-only zip
  // when WaffleZip is loaded).
  // KiCad resolves a child placement by the root file UUID followed by the sheet-symbol
  // UUIDs along its path. An individual document still opens by itself without this context.
  // Each path names its sheet instance as WaffleHierarchy does (root id, then "/" and each sheet
  // symbol's id), so a sheet placed more than once gives each placement its channel designators.
  function sheetHierarchy(project, sheets, root, name, files) {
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
        visit(child,path+"/"+KR.sheetSymbolUuid(doc,symbol,repeats(doc)),new Set([...ancestors,child.id]),id+"/"+symbol.id);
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
    let root=roots[0],top;
    if(roots.length>1){
      root=top=A.sheet("schematic",name||"Top");
      top.id=KR.uid("top\u001f"+roots.map(d=>d.id).join("\u001f"));
      top.items=roots.map((d,n)=>({id:KR.uid(top.id+"\u001f"+d.id),kind:"sheetsymbol",x:20.32+50.8*(n%4),y:20.32+25.4*Math.floor(n/4),w:40.64,h:15.24,name:d.name,sheet:d.id,entries:[]}));
      sheets.unshift(top);project={...project,documents:[top,...project.documents]};
    }
    // The root file is named as the project. Two sheets of one name are two files.
    const files=new Map(),used=new Set();
    for(const d of root?[root,...sheets.filter(d=>d!==root)]:sheets){
      const stem=nameFor(d===root?name:d.name,"");let file=stem;
      for(let n=2;used.has(file.normalize("NFC").toLowerCase());n++)file=stem+"-"+n;
      used.add(file.normalize("NFC").toLowerCase());files.set(d.id,file+".kicad_sch");
    }
    return {project,sheets,root,top,files,hierarchy:sheetHierarchy(project,sheets,root,name,files)};
  }
  function exportProject(project,requested,observer){
    const pick=docFor(project,requested),board=pick?.kind==="pcb"?pick:A.boardSelection(project,{}).board;
    const base=nameFor(board?.name||project.name||"Project",""),{sheets,top,files:sheetFiles,hierarchy,project:placed}=projectSheets(project,base);
    if(!board&&!sheets.length)throw Error("This project has no board or schematic to export.");
    const files=[],diagnostics=[],counts={};
    if(board){
      const r=exportBoard(project,board,observer);observer?.written(board,base+".kicad_pcb",r);files.push({name:base+".kicad_pcb",content:r.content},...r.files.map(f=>({name:base+f.name.slice(nameFor(board.name,"").length),content:f.content})));
      diagnostics.push(...r.diagnostics.map(m=>board.name+": "+m));Object.assign(counts,r.counts);
      if(!r.files.some(f=>f.name.endsWith(".kicad_pro")))files.push({name:base+".kicad_pro",content:JSON.stringify({meta:{filename:base+".kicad_pro",version:1},sheets:[],text_variables:{}},null,2)+"\n"});
    }else files.push({name:base+".kicad_pro",content:JSON.stringify({meta:{filename:base+".kicad_pro",version:1},sheets:[],text_variables:{}},null,2)+"\n"});
    const S=globalThis.WaffleKiCadSchematic;
    if(sheets.length&&!S)diagnostics.push("Schematic sheets were not exported: the KiCad schematic writer is not loaded.");
    counts.sheets=0;
    const evaluated=globalThis.WaffleCalculationRecords?.frozenProject(project),fidelity=[];
    // One compile-mask plan for every sheet of the export (WaffleSchObjects.maskedExport).
    const masks=S&&sheets.length?WaffleSchObjects.maskedExport(placed.documents,new Map(project.library.map(d=>[d.id,d])),{sheets:true}):null;
    for(const sheet of S?sheets:[]){
      const name=sheetFiles.get(sheet.id);
      if(sheet===top){
        files.push({name,content:S.exportSheet(placed,top,undefined,hierarchy.get(top.id),evaluated,masks).content});counts.sheets++;
        diagnostics.push("KiCad opens one root sheet, so "+name+" was added to hold the "+top.items.length+" top sheets.");
        continue;
      }
      const r=S.exportSheet(project,sheet,observer,hierarchy.get(sheet.id),evaluated,masks);
      if (r.fidelity) fidelity.push(...r.fidelity.map(f=>({documentId:sheet.id,...f})));
      observer?.written(sheet,name,r);files.push({name,content:r.content});counts.sheets++;
      diagnostics.push(...r.diagnostics.filter(m=>!/^Only the selected sheet is exported/.test(m)).map(m=>sheet.name+": "+m));
    }
    const out={name:base+"-kicad.zip",files,diagnostics:[...new Set(diagnostics)],counts};
    if(!observer?.looseFiles&&globalThis.WaffleZip?.create)out.bytes=WaffleZip.create(files.map(f=>({name:base+"/"+f.name,data:f.content})));
    if (fidelity.length) out.fidelity=fidelity;
    return out;
  }
  function exportSymLib(input,options){
    if(!globalThis.WaffleKiCadLibraryExport && typeof require==="function")require("./kicad-library-export.js");
    if(!globalThis.WaffleKiCadLibraryExport)throw Error("The KiCad library exporter is unavailable.");
    return globalThis.WaffleKiCadLibraryExport.exportSymLib(input,options);
  }
  function exportModLib(input,options){
    if(!globalThis.WaffleKiCadLibraryExport && typeof require==="function")require("./kicad-library-export.js");
    if(!globalThis.WaffleKiCadLibraryExport)throw Error("The KiCad library exporter is unavailable.");
    return globalThis.WaffleKiCadLibraryExport.exportModLib(input,options);
  }
  return {exportBoard,exportBOM,exportProject,exportSymLib,exportModLib,designRules,fracture,uid,quote:q,nameFor,symbolUuid,footprintId};
})();
