"use strict";
// Worker-local writers for EasyEDA Standard JSON and the Pro 2.x project archive.
if (!globalThis.WaffleFlexTransfer && typeof require === "function") require("../pcb-stackup/flex-transfer.js");
globalThis.WaffleEasyEDAExport = (() => {
  const design = d => d.kind === "schematic" || d.kind === "pcb";
  const safe = v => String(v || "Design").replace(/[\\/:*?"<>|\x00-\x1f]/g,"-").replace(/\.(?:json|epro2?|esch2?|epcb2?)$/i,"").trim() || "Design";
  const round = n => {
    if (!Number.isFinite(n)) throw Error("EasyEDA export encountered a non-finite coordinate.");
    return Math.round(n * 1e7) / 1e7 || 0;
  };
  const COORD_KEYS = ["x", "y", "w", "h", "r", "diameter", "drill", "width", "size", "angle", "slotLength", "slotAngle"];
  function assertFiniteCoords(model) {
    const checkVal = v => { if (typeof v === "number" && !Number.isFinite(v)) throw Error("EasyEDA export encountered a non-finite coordinate."); };
    const checkPt = p => { if (Array.isArray(p)) { checkVal(p[0]); checkVal(p[1]); } else if (p && typeof p === "object") { checkVal(p.x); checkVal(p.y); } };
    const checkPts = pts => { if (Array.isArray(pts)) for (const p of pts) checkPt(p); };
    const checkObj = o => {
      if (!o || typeof o !== "object") return;
      for (const k of COORD_KEYS) checkVal(o[k]);
      checkPts(o.points); checkPts(o.poly); checkPt(o.refAt); checkPt(o.valueAt);
      if (o.arc) { checkPt(o.arc.c); checkVal(o.arc.r); checkVal(o.arc.start); checkVal(o.arc.end); }
    };
    const checkContour = c => { if (Array.isArray(c)) for (const s of c) if (s) { checkPt(s.a); checkPt(s.b); checkPt(s.c); checkVal(s.r); checkVal(s.start); checkVal(s.end); } };
    for (const d of model?.documents || []) {
      checkPts(d.outline);
      if (d.boardShape) { checkContour(d.boardShape.contour); for (const c of d.boardShape.cutouts || []) checkContour(c); }
      for (const i of d.items || []) checkObj(i);
    }
    for (const def of model?.library || []) {
      for (const p of def?.footprint?.pads || []) checkObj(p);
      for (const s of def?.footprint?.shapes || []) checkObj(s);
      for (const p of def?.symbol?.pins || []) checkObj(p);
      for (const s of def?.symbol?.shapes || []) checkObj(s);
    }
  }
  const mode = d => d.sourceEncoding === "easyeda-pro" ? "pro" : d.sourceEncoding === "easyeda-standard" ? "standard" :
    /\.(?:esch2?|epcb2?|epro2?)$/i.test(d.sourceName || "") ? "pro" : /\.json$/i.test(d.sourceName || "") ? "standard" : null;
  const check = signal => {if (signal?.aborted) {const e = Error("EasyEDA export cancelled."); e.name = "AbortError"; throw e;}};
  // Read each authenticated original at most once, and only on an explicit same-edition
  // export. A reusable source record must still have the same native owner and geometry.
  function retainedFiles(provenance) {
    const owners = new Map(), parsed = new Map();
    for (const group of Array.isArray(provenance) ? provenance : [provenance]) {
      const fields = new Map((group?.fields || []).filter(r=>r.type==="item" && r.values?.sourceRecord?.startsWith("easyeda/")).map(r=>[r.id,r.values.sourceRecord]));
      for (const f of group?.files || []) for (const [index,id] of (f.documents || []).entries()) {
        if (owners.has(id)) {owners.set(id,null); continue;}
        owners.set(id,{f,index,fields});
      }
    }
    function decode(f) {
      const I=globalThis.WaffleImportFormats;
      if(!I)return null;
      const descriptors = [];
      const standard = (data,path,scope=path===f.name?"$":path+"#$") => {
        if (Array.isArray(data?.schematics)) {
          for (const key of ["schematics","pcbs"]) for (const [index,e] of (data[key] || []).entries()) standard(typeof e.dataStr==="string"?JSON.parse(e.dataStr):e.dataStr||e,path,scope+"."+key+"["+index+"]"+(e.dataStr?".dataStr":""));
        } else if (["1","3"].includes(String(data?.head?.docType ?? data?.docType))) descriptors.push({edition:"standard",data,path,scope});
      };
      if (f.bytes[0]===80 && f.bytes[1]===75) {
        const files = I.unzip(f.bytes), members = [...files.keys()].filter(k=>/\.(?:esch|epcb)$/i.test(k)).sort();
        let manifest;
        const manifestPath=[...files.keys()].find(k=>/(^|\/)project\.json$/i.test(k));
        if (members.length && manifestPath) manifest=JSON.parse(I.utf8(files.get(manifestPath)));
        if (members.length) for (const k of members) descriptors.push({edition:"pro",lines:I.utf8(files.get(k)).split(/\r?\n/),path:k,manifest});
        else for (const [k,b] of files) if (/\.json$/i.test(k) && !/(^|\/)project\.json$/i.test(k)) {
          try {standard(JSON.parse(I.utf8(b)),k);} catch { /* optional archive metadata */ }
        }
      } else {
        const text=I.utf8(f.bytes).trim();
        if (text.startsWith("{")) standard(JSON.parse(text),f.name);
        else if (text.startsWith("[")) descriptors.push({edition:"pro",lines:I.utf8(f.bytes).split(/\r?\n/),path:f.name});
      }
      if (!descriptors.length) return null;
      return descriptors;
    }
    const byDigest=new Map();
    return d => {
      const bound=owners.get(d.id);if(!bound || !mode(d))return null;
      const f=bound.f;
      if(!parsed.has(f)){
        let descriptor;
        if(f.bytes instanceof Uint8Array && /^[0-9a-f]{64}$/.test(f.sha256) && globalThis.WaffleSourceFile?.sha256(f.bytes)===f.sha256) {
          try {
            if(!byDigest.has(f.sha256))byDigest.set(f.sha256,decode(f) || []);
            descriptor=byDigest.get(f.sha256);
          }catch { /* an unsupported historical source can be regenerated from the current model */ }
        }
        parsed.set(f,descriptor || []);
      }
      const source=parsed.get(f)[bound.index];if(!source)return null;
      const index=f.easyeda?.version===1 && f.easyeda.sha256===f.sha256?f.easyeda:null;
      const unmodeled=(index?.omissions || []).filter(x=>x.scope===(source.scope || source.path));
      const emitted=new Set();
      return {...source,digest:f.sha256,omissions:index?.omissions || [],unmodeled,record(item) {
        const key=bound.fields.get(item.id);
        if (!key || key!==item.sourceRecord || emitted.has(key))return null;
        const match=/^easyeda\/(shape|line)\/(\d+)\/([0-9a-f]{64})$/.exec(key);
        if(!match || !globalThis.WaffleEasyEDAImport || WaffleEasyEDAImport.fingerprint(item)!==match[3])return null;
        const n=Number(match[2]), raw=source.data?.shape?.[n] || source.lines?.[n];
        if(!raw)return null;
        emitted.add(key);return raw;
      }};
    };
  }
  // How a board part shows its name or value: the row that places it, and whether it is shown. A part that lists its
  // labels shows no other one.
  function boardLabel(item,field) {
    const row=item.boardLabels?.find(l=>l.field===field);
    return {row:row || item.hiddenBoardLabels?.find(l=>l.field===field),shown:item[field==="ref"?"showRef":"showValue"]!==false && (!item.boardLabels || !!row)};
  }
  // The rings of a filled region: its outline and the holes in it.
  function regionRings(item) {
    const region=item.fill && globalThis.WaffleBoardShape?.regionOf(item);
    return region?.cutouts?.length?[region.contour,...region.cutouts].map(ring=>WaffleBoardShape.flattenContour(ring)):[item.points];
  }
  // How each pin of a symbol unit is drawn: the line from its connection point to the body, and the name and
  // number the sheet shows (Waffle.shownPinText). Both editions write these on the pin itself, so the line's
  // shape and the pin's marks (Waffle.pinArt) are in `lines`, to leave out of the symbol artwork; a text among them is the
  // pin text of a symbol saved before it had any of its own, and stays artwork. `out` points from the
  // body to the connection point; `art` is the marks; `shows` is whether the name and number show when the pin does.
  function pinDrawing(part,def) {
    const text=Waffle.shownPinText(def),used=new Set(),lines=new Set((part.shapes || []).filter(s=>s.pinArt && s.kind!=="text")),of=new Map(),drawn=new Map([...lines].filter(s=>s.style==="pin" && s.points).map(s=>[Waffle.pointKey(s.points[0]),s.points[1]]));
    for(const pin of part.pins || []){
      let dir=Waffle.PIN_DIR[pin.orientation],length=pin.length;
      const end=drawn.get(Waffle.pointKey([pin.x,pin.y]));
      if(end && !(dir && length>0)){
        // The drawn line of a pin that does not keep both stops at its bubble, whose far side is on the body.
        const dot=pin.inverted && [...lines].find(s=>s.kind==="circle" && Math.abs(Math.hypot(s.x-end[0],s.y-end[1])-s.r)<1e-4);
        const v=dot?[pin.x-2*dot.x+end[0],pin.y-2*dot.y+end[1]]:[pin.x-end[0],pin.y-end[1]];
        length=Math.hypot(...v);dir=length?v.map(x=>x/length):null;
      }
      const own=end && dir && length>0;
      const line=own?null:(part.shapes || []).find(s=>s.style==="pin" && s.kind==="path" && s.points?.length===2 && !lines.has(s) && Waffle.same(s.points[0],[pin.x,pin.y]));
      if(line)lines.add(line);
      const shown=pin.hidden?null:Waffle.pinTextFor(pin,text,used),inner=own?[pin.x-dir[0]*length,pin.y-dir[1]*length]:line?.points[1];
      of.set(pin,{inner,text:shown,shows:pin.hidden?[!pin.hideName,!pin.hideNumber]:[!!shown?.name,!!shown?.number],art:own?Waffle.pinArt(pin,dir,length).slice(1):[],out:inner?[pin.x-inner[0],pin.y-inner[1]]:shown?.direction || Waffle.PIN_DIR[pin.orientation]});
    }
    return {lines,of};
  }
  function exportDesign(model,options={},fidelity) {
    check(options.signal);
    assertFiniteCoords(model);
    const project=globalThis.WaffleTranslatorProvenance?.toLegacy(model,options.provenance) || model;
    const scope=options.scope || (options.documentId ? "document" : "project");
    if (!["project","document","documents"].includes(scope)) throw Error("Unknown EasyEDA export scope.");
    const selected=options.documentId==null ? null : project.documents.find(d=>d.id===options.documentId);
    if ((scope==="document" || options.documentId!=null) && (!selected || !design(selected))) throw Error("Choose a schematic or PCB for EasyEDA export.");
    const defs=new Map((project.library || []).map(def=>[def.id,def]));
    const expandHierarchy=(list)=>{
      const H=globalThis.WaffleHierarchy;
      if(!H)return list;
      const wanted=new Set(list.filter(d=>d.kind==="schematic").map(d=>d.id));
      if(!wanted.size)return list;
      const {instances}=H.instances(project), counts=new Map();
      for(const inst of instances)if(wanted.has(inst.doc.id))counts.set(inst.doc.id,(counts.get(inst.doc.id)||0)+1);
      const compiled=H.compile(project,{defs});
      const multi=[...counts.values()].some(v=>v>1);
      const hasHierarchy=instances.some(inst=>inst.parent) || list.some(d=>d.kind==="schematic" && (d.items || []).some(i=>i.kind==="sheetsymbol"));
      const sheetScoped=wanted.size>1 && compiled.effective!=="global";
      if(!multi && !hasHierarchy && !sheetScoped)return list;
      const expanded=[];
      for(const d of list)if(d.kind!=="schematic")expanded.push(d);
      for(const inst of instances){
        if(!wanted.has(inst.doc.id))continue;
        const repeated=counts.get(inst.doc.id)>1;
        const maskedIds=globalThis.WaffleSchObjects?.maskedIds?.(inst.doc,defs);
        const byInst=compiled.byInstance.get(inst.id), tag=repeated?"@"+inst.order:"", items=[];
        for(const item of inst.doc.items || []){
          if(item.kind==="sheetsymbol" && !maskedIds?.has(item.id))continue;
          const copy={...item,...(tag?{id:item.id+tag}:{})};
          if(item.kind==="part"){
            if(repeated || item.instanceRefs?.[inst.id] || inst.suffix){
              const resolved=item.instanceRefs?.[inst.id] || (inst.designator ? inst.designator(item) : item.ref+inst.suffix);
              if(resolved)copy.ref=resolved;
              if(repeated)delete copy.link;
            }
          }else if(item.kind==="wire"){const net=byInst?.byWire?.get(item.id);if(net)copy.net=net;}
          else if(item.kind==="netlabel" || item.kind==="port" || item.kind==="power" || Waffle.isOffsheet(item)){const net=byInst?.byTag?.get(item.id);if(net)copy.text=net;}
          items.push(copy);
        }
        expanded.push({...inst.doc,...(repeated?{id:inst.id,name:inst.label?inst.doc.name+" "+inst.label:inst.doc.name}:{}),items});
      }
      return expanded;
    };
    const docs=expandHierarchy(scope==="document" ? [selected] : project.documents.filter(design));
    if (!docs.length) throw Error("There are no schematics or PCBs to export.");
    const originals=retainedFiles(options.provenance), sources=new Map(docs.map(d=>[d.id,originals(d)]));
    const inferred=new Set(docs.map(d=>sources.get(d.id)?.edition || mode(d)).filter(Boolean));
    if (!options.edition && inferred.size>1) throw Error("Choose EasyEDA Standard or Pro for a project containing both editions.");
    const edition=options.edition || [...inferred][0] || "standard";
    if (!["standard","pro"].includes(edition)) throw Error("Choose EasyEDA Standard or Pro.");
    const names=new Set(), stems=new Map();
    for (const d of docs) {
      const base=safe(d.name);let name=base, n=2;
      while (names.has(name.toLowerCase())) name=base+"-"+n++;
      names.add(name.toLowerCase());stems.set(d.id,name);
    }
    const add=(kind,status,doc,item,reason,count)=>fidelity?.add(kind,status,{file:doc.sourceName || doc.name || project.name,object:item?.sourceRecord || item?.id || doc.id},reason,count);
    for (const [n,d] of docs.entries()) {
      const shelved=d.items.filter(i=>i.kind==="polygon" && i.shelved && !i.cutout), unowned=(d.pcbDrawing?.pours || []).filter(r=>r.polygon==null).length;
      const hatchFill=d.items.filter(i=>i.kind==="track" && i.sourcePour!=null);
      for (const i of shelved) add(i.kind,"dropped",d,i,"A shelved pour has no copper. EasyEDA has no shelving and would fill it.");
      if (shelved.length || hatchFill.length) docs[n]={...d,items:d.items.filter(i=>!shelved.includes(i) && i.sourcePour==null)};
      if (unowned) add("Filled copper region","dropped",d,null,"EasyEDA pours are filled again, so filled copper that no polygon pour makes is not written.",unowned);
    }
    if (scope!=="document") for (const d of project.documents) if (!design(d)) add("Document "+d.kind,"dropped",d,null,"EasyEDA design files contain schematics and boards.");
    const groups=(Array.isArray(options.provenance)?options.provenance:[options.provenance]).filter(Boolean);
    const observed=new Set(groups.flatMap(g=>(g.classRuleDefaults || []).map(r=>r.documentId)));
    const historical=[];
    for(const d of docs){
      const rule=sources.get(d.id)?.data?.DRCRULE?.Default;
      if(d.kind!=="pcb" || observed.has(d.id) || !rule || typeof rule!=="object")continue;
      // Older imports have their original bytes but predate saved field ownership.
      // Read only the dimensions from the already decoded, digest-verified source.
      const defaults=WaffleEasyEDAImport.standardDimensions(rule);
      const set=WaffleImportFormats.rulesFrom(defaults,{});
      historical.push({documentId:d.id,rules:WaffleImportFormats.classRuleEvidence(set,defaults)});
    }
    const hasRules=docs.some(d=>d.kind==="pcb" && (d.rules || project.rules));
    const P=globalThis.WaffleTranslatorProvenance;
    const used=hasRules && P?.usedRule(project,[...groups,{classRuleDefaults:historical}]);
    const defaultRuleKeys=hasRules && P?.defaultRuleKeys(project);
    function rules(d) {
      const R=globalThis.WaffleRules, set=d.rules || (project.rules && R?.stored(d,project));
      if(!set || !R)return set;
      const normalized=set.list?set:R.migrate(set);
      const list=normalized.list.filter(r=>!used || used(d,r));
      return list.length?{list,all:normalized.list}:null;
    }
    const ctx={project,docs,defs,edition,options,scope,stems,safe,round,add,rules,defaultRuleKeys,pinDrawing,boardLabel,regionRings,check:()=>check(options.signal),source:d=>sources.get(d.id)?.edition===edition ? sources.get(d.id) : null};
    const defaulted=new Set(["NET","LAYER","HEAD","LINESTYLE","FONTSTYLE","CANVAS"]);
    const reportedSources=new Set();
    for(const d of docs){
      const source=sources.get(d.id),originalEdition=source?.edition || mode(d);
      if(originalEdition && originalEdition!==edition)add("EasyEDA document edition","approximated",d,null,"Editable "+originalEdition+" design converted to "+edition+" primitives.");
      const dependencyLoss=[];
      if(source && scope==="project" && !reportedSources.has(source.digest)) {
        reportedSources.add(source.digest);
        for(const omission of source.omissions) {
          if(omission.scope==="@archive" || source.edition==="pro" && /\.(?:esym|efoo)$/i.test(omission.scope))dependencyLoss.push(omission);
        }
      }
      for(const x of [...(source?.unmodeled || []),...dependencyLoss]) {
        // Style/header declarations are regenerated; ancillary unrepresented
        // library primitives still get their original file and line in the report.
        if(defaulted.has(x.kind) || x.kind==="Other EasyEDA record" && defaulted.has(/^Unsupported EasyEDA record (.+)\.$/.exec(x.reason)?.[1]))continue;
        fidelity?.add("Original "+x.kind,"dropped",{file:d.sourceName || d.name,object:x.object},x.reason,x.count);
      }
      if(source?.edition==="standard")for(const key of Object.keys(source.data)){
        if(!["head","shape","docType","canvas","layers","DRCRULE","title","BBox"].includes(key)){
          fidelity?.add("Original document setting","dropped",{file:d.sourceName || d.name,object:source.scope+"."+key},"Source-only setting "+key+" is omitted.");
        }
      }
      const body=(v,model,owner)=>{if(v?.length||model)add(v?.length?"3D body":"3D model","dropped",d,owner,"This writer exports the editable two-dimensional design.",v?.length||1);};
      body(d.bodies3d,null,null);
      if(d.stackup || d.layerStack)add("Physical layer stack","approximated",d,null,["Physical layer identifiers are written; material and dielectric construction are omitted.",d.stackup?.layers?.some(l=>l.type==="Plane" && (edition==="standard" || !/^Inner/.test(l.key))) && "A plane layer is written as a signal layer.",WaffleStackupMaterials.unwritten(d.stackup,[])].filter(Boolean).join(" "));
      const flexLoss=d.kind==="pcb" && WaffleFlexTransfer.loss(d,"EasyEDA");
      if(flexLoss)add("Rigid-flex data","dropped",d,null,flexLoss);
      if(d.schPage || d.page)add("Schematic page setup","approximated",d,null,"The destination uses its own schematic canvas settings.");
      const footprintDefs=new Set();
      const padFeatures=(p,i)=>{
        // (EasyEDA drills a pad through every layer, with a land on each.)
        const oneLand=p.drill>0 && p.kind!=="via" && p.layer && p.layer!=="Multi";
        if(oneLand || p.padStack && Object.keys(p.padStack).length)add("Layer-specific pad shape","approximated",d,i,"A single default land is written on the pad's layers.");
        if(p.tent && (p.tent.top!=null || p.tent.bottom!=null) && !(p.holeOnly===true && p.tent.top===true && p.tent.bottom===true))add("Mask tenting","dropped",d,i,"Per-side tenting overrides are not written.");
        if(p.maskExpansion!=null || p.pasteExpansion!=null){
          const omitted=p.kind==="via" && (edition==="standard" || p.pasteExpansion!=null);
          add("Mask or paste expansion",omitted?"approximated":"kept",d,i,omitted?"The chosen via format cannot express all of the expansion overrides.":undefined);
        }
      };
      for(const i of d.items){
        body(i.bodies3d,i.model3d,i);
        const fp=i.kind==="part" && Waffle.placedFootprint(defs, i);
        if(fp && !footprintDefs.has(fp)){footprintDefs.add(fp);body(fp.bodies3d,defs.get(i.def)?.model3d||fp.model3d,i);for(const pad of fp.pads || [])padFeatures(pad,i);}
        if(i.kind==="pad" || i.kind==="via")padFeatures(i,i);
        if(i.kind==="via" && (i.fromLayer && i.fromLayer!=="Top" || i.toLayer && i.toLayer!=="Bottom"))add("Blind or buried via span","approximated",d,i,"The exported via uses the destination through-hole span.");
        if(i.regionShape?.cutouts?.length && (i.kind!=="graphic" || i.keepout || i.layer==="Keepout"))add("Internal region cutout","approximated",d,i,"The holes are written as cuts into the outline of the region.",i.regionShape.cutouts.length);
        if(i.powerPlane)add("Power plane settings","approximated",d,i,"Only the projected polygon, layer, and net are emitted.");
      }
    }
    const files=edition==="standard" ? WaffleEasyEDAStandardWriter.write(ctx) : WaffleEasyEDAProWriter.write(ctx);
    check(options.signal);
    return {files,details:{edition,scope,documents:docs.map(d=>d.id)}};
  }
  return Object.freeze({export:exportDesign});
})();
