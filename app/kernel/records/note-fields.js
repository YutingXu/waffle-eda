"use strict";
// The notebook, calculator and export readers share the same authored value and persistent
// address. Resolving a saved address never consults its former designator or display label.
if (!globalThis.WafflePackedBoard && typeof require === "function") require("../model/packed-board.js");
globalThis.WaffleNoteFields = (() => {
  const lower = s => String(s ?? "").trim().toLowerCase();
  const scalar = v => typeof v === "string" || typeof v === "number" && Number.isFinite(v);
  const own = (o,k) => !!o && globalThis.WafflePackedBoard.has(o,k);
  const nameOf = i => String(i.ref || i.name || i.text || i.id);
  const docsOf = p => p.documents || [];
  const fieldName = k => ({value:"Value",description:"Description",revision:"Revision",title:"Title",currentdate:"CurrentDate",name:"Name",designator:"Designator"})[lower(k)] || k;
  const prefix = b => b?.scope || (b?.itemId ? "item" : b?.signalId ? "signal" : b?.docId ? "sheet" : "project");
  const key = b => b ? JSON.stringify([prefix(b),b.docId || "",b.itemId || b.signalId || "",b.instanceId || "",b.parameterId ? "@"+b.parameterId : lower(b.field), ...(b.pin != null ? [String(b.pin)] : [])]) : "";
  function parameters(source) {
    if (Array.isArray(source)) return source.filter(v=>typeof v?.name==="string").map(v=>[v.name,v.value,v.unit,v.id]);
    return Object.entries(source || {}).map(([k,v])=>[k,v?.value ?? v,v?.unit,v?.id]);
  }
  function property(source, field, provenance) {
    const p = parameters(source).find(v => lower(v[0]) === field);
    if (p && scalar(p[1])) return {raw:p[1],unit:p[2] || "",name:p[0],parameterId:p[3],provenance};
    return null;
  }
  function direct(obj,key,provenance,name) {
    return own(obj,key) && scalar(obj[key]) ? {raw:obj[key],name,provenance} : null;
  }

  const sheets = new WeakMap(), libraries = new WeakMap(), trees = new WeakMap();
  // A document's items by id, and by name those with a designator, name or text (names: the name each was
  // filed under, as an item can be renamed in place). An item named only by its id (a track, a via) is
  // found by id: on a large board such items are nearly all of them.
  function add(index,item) {
    if (index.byId.has(item.id)) remove(index,item.id);
    index.byId.set(item.id,item);
    if (!(item.ref || item.name || item.text)) return;
    const n=lower(nameOf(item));
    index.names.set(item.id,n);
    if (!index.byName.has(n)) index.byName.set(n,new Set());
    index.byName.get(n).add(item);
  }
  function remove(index,id) {
    const item=index.byId.get(id), n=index.names.get(id);
    if (!item) return;
    if (n !== undefined) {
      const set=index.byName.get(n);
      set.delete(item); if (!set.size) index.byName.delete(n);
      index.names.delete(id);
    }
    index.byId.delete(id);
  }
  // The versions a cache of `doc` is kept by: the undo journal's, or before its first baseline (a folder opened
  // and not yet edited: the journal is built at the first edit) the verified ones of the clean folder. Null while
  // an edit is not recorded yet: the caller reads the document again.
  function versionsOf(doc,project) {
    const U=globalThis.WaffleUndoStore;
    return U?.documentVersions?.(doc,project) ?? U?.verifiedDocumentVersions?.(doc,project) ?? null;
  }
  // (A board without versions whose list is frozen, as a pour solved ahead of a drop has, is kept by that list.)
  function sheetIndex(project,doc) {
    const v=versionsOf(doc,project), fixed=!v && Object.isFrozen(doc.items);
    let ix=(v || fixed) && sheets.get(doc);
    if (fixed && ix?.list===doc.items) return ix;
    if (ix && ix.rev===v.items && ix.floor===v.floor) return ix;
    if (v && ix?.floor===v.floor) {
      const delta=globalThis.WaffleUndoStore?.recordedChanges?.(doc,ix.seq);
      if (delta?.ids) {
        for (const id of delta.ids) remove(ix,id);
        for (const item of delta.items.values()) add(ix,item);
      } else ix=null;
    } else ix=null;
    if (!ix) {
      ix={byId:new Map(),byName:new Map(),names:new Map()};
      for (const item of doc.items || []) add(ix,item);
    }
    if (v) {ix.rev=v.items;ix.seq=v.seq;ix.floor=v.floor;sheets.set(doc,ix);}
    else if (fixed) {ix.list=doc.items;sheets.set(doc,ix);}
    return ix;
  }
  function definition(project,doc,id) {
    if (!id) return null;
    const v=versionsOf(doc,project);
    if (!v) return project.library?.find(d=>d.id===id);
    let entry=libraries.get(project);
    if (!entry || entry.version!==v.library || entry.floor!==v.floor || entry.list!==project.library) {
      entry={version:v.library,floor:v.floor,list:project.library,defs:new Map((project.library || []).map(d=>[d.id,d]))}; libraries.set(project,entry);
    }
    return entry.defs.get(id);
  }
  function occurrences(project,doc,opts) {
    const H=/** @type {any} */ (globalThis.WaffleHierarchy);
    const prepared=opts.instances || H?.peek?.(project)?.instances;
    if (prepared) return prepared.filter(i=>i.doc.id===doc.id);
    if (!H) return [];
    const U=globalThis.WaffleUndoStore, v=U?.hierarchyVersion?.(project) ?? (U?.isCleanFolder?.(project) ? "clean" : null);
    let cached=v!=null && trees.get(project);
    if (!cached || cached.version!==v) {
      const hierarchical=docsOf(project).some(d=>d.kind==="schematic" && d.items?.some(i=>i.kind==="sheetsymbol"));
      cached={version:v,instances:hierarchical ? H.instances(project).instances : []};
      if (v!=null) trees.set(project,cached);
    }
    return cached.instances.filter(i=>i.doc.id===doc.id);
  }
  function boundParameter(tables,id) {
    for (let i=0; i<tables.length; i++) {
      const [source,provenance]=tables[i];
      const row=parameters(source).find(p=>p[3]===id);
      if (row && scalar(row[1])) {
        // Honour a higher-precedence (e.g. placement) override by parameter name when the library parameter carries the ID.
        if (i>0) {
          for (let j=0; j<i; j++) {
            const override=property(tables[j][0], lower(row[0]), tables[j][1]);
            if (override) return {...override, parameterId:id, unit:override.unit || row[2] || ""};
          }
        }
        return {raw:row[1],name:row[0],unit:row[2] || "",parameterId:id,provenance};
      }
    }
    return null;
  }
  function partType(item,def) {
    const family=lower(item.generic?.family || def?.generic?.family || def?.genericPart?.family);
    const symbol=lower(def?.prefix || String(item.ref || "").replace(/[\d?].*$/,""));
    if (["resistor","capacitor","inductor"].includes(family)) return family;
    return ({r:"resistor",c:"capacitor",l:"inductor"})[symbol] || "parameter";
  }
  function itemValue(item,def,field,project,doc,opts={}) {
    const placed=property(item.parameters,field,"placement"), lib=property(def?.parameters,field,"library");
    if (field==="value" && item.kind==="part") return direct(item,"value","placement","Value") || placed || direct(def,"value","library","Value") || lib;
    if (field==="description") return placed || direct(item,"description","placement","Description") || direct(def,"description","library","Description") || lib;
    if (field==="designator" || field==="ref") return direct(item,"ref","placement","Designator");
    if (field==="footprint" && item.kind==="part") {
      const fp=item.footprintName || def?.footprint?.name;
      if (fp && scalar(fp)) return {raw:fp,name:"Footprint",provenance:"footprint"};
    }
    if (field==="net") return direct(item,"net","placement","Net") || direct(item,"text","placement","Net") || direct(item,"name","placement","Net");
    if (field==="name") return direct(item,"name","placement","Name") || direct(item,"text","placement","Name");
    const directParam=placed || lib || property(item.schPaint?.parameters && Object.fromEntries(Object.entries(item.schPaint.parameters).map(([k,v])=>[k,v?.text])),field,"placement");
    if (directParam) return directParam;
    if (opts?.bareOnlyAuthored) return null;
    // Delegate canonical query fields, aliases (e.g. Voltage_Rating / Rated Voltage / Power / PinCount / Side / Layer), and derived properties to WaffleQueryFields.
    const QF=globalThis.WaffleQueryFields;
    if (QF?.fieldValue) {
      const lookupKeys=[field, field.replace(/_/g," ")];
      for (const k of lookupKeys) {
        const res=QF.fieldValue({project,doc,item,definition:def,kind:item.kind},k,null,{rawText:true});
        if (res?.ok && res.value!=null && scalar(res.value)) {
          return {raw:res.value,unit:res.field?.unit || "",name:res.field?.label || res.field?.id || field,provenance:"query-field"};
        }
      }
    }
    return null;
  }
  function sheetValue(project,doc,field,opts) {
    const authored=property(doc?.sheet?.params,field,"sheet") || property(doc?.parameters,field,"sheet");
    if (authored) return authored;
    if (field==="title" || field==="name") return direct(doc,"name","sheet",fieldName(field));
    if (field==="currentdate") {
      const now=opts.now ?? new Date(), date=typeof now==="string" ? now.slice(0,10) : new Date(now).toISOString().slice(0,10);
      return {raw:date,name:"CurrentDate",provenance:"date"};
    }
    return null;
  }
  function projectValue(project,field) {
    if (field==="name") return direct(project,"name","project","Name");
    if (field==="revision") {
      const current=direct(project.revision,"letter","project","Revision") || direct(project,"revision","project","Revision");
      if (current) return current;
    }
    return property(project.parameters,field,"project");
  }
  function signalValue(project,sig,field) {
    const authored=property(sig.params,field,"signal");
    if (authored) return authored;
    if (field==="voltage" && sig.intent?.confirmed && scalar(sig.intent.voltage))
      return {raw:sig.intent.voltage,unit:"V",name:"voltage",provenance:"confirmed signal"};
    if (field==="name") return direct(sig,"name","signal","Name");
    const confirmed=(project.signals?.tags || []).filter(t=>sig.tags?.includes(t.name)).map(t=>property(t.params,field,"signal tag")).filter(Boolean);
    return confirmed.length && confirmed.every(v=>v.raw===confirmed[0].raw && v.unit===confirmed[0].unit) ? confirmed[0] : null;
  }
  const units={resistor:"Ω",capacitor:"F",inductor:"H",voltage:"V"};
  function read(project,doc,binding,label,opts) {
    const b=binding, field=lower(b.field), s=prefix(b);
    const result={binding:b,sourceId:key(b),label,field,kind:"parameter",defaultUnit:"",authoredUnit:"",raw:null,text:"⟦"+label+"⟧",
      broken:true,code:"missing",tolerance:null,toleranceSource:null,provenance:null};
    for(const k of ["docId","itemId","signalId","instanceId"]) if (b[k]) result[k]=b[k];
    if (b.detached || !field) return result;
    let val, owner, normalized=field, kind="parameter",tables=[], fieldContext;
    if (s==="item" || s==="sheet") {
      const scope=docsOf(project).find(d=>d.id===b.docId);
      if (!scope) return result;
      if (b.instanceId && !occurrences(project,scope,opts).some(i=>i.id===b.instanceId)) return result;
      if (s==="sheet") {val=sheetValue(project,scope,field,opts);owner="sheet";tables=[[scope.sheet?.params,"sheet"],[scope.parameters,"sheet"]];}
      else {
        const item=sheetIndex(project,scope).byId.get(b.itemId);
        if (!item) return result;
        const def=definition(project,scope,item.def); owner=nameOf(item);
        if (field==="pin") {
          const pinRef=String(b.pin ?? "").trim();
          const pins=pinRef && (globalThis.Waffle?.pins?.(item,def,scope.kind) || def?.symbol?.pins || def?.footprint?.pads || []) || [];
          const pin=pins.find(p=>String(p.number)===pinRef) || pins.find(p=>lower(p.name)===lower(pinRef));
          if (pin) {
            const ref=item.ref || owner, num=pin.number ?? pinRef;
            val={raw:ref+"."+num,name:"Pin "+(pin.name && pin.name!==String(num)?num+" "+pin.name:num),provenance:"pin"};
          }
        } else {
          val=itemValue(item,def,field,project,scope,opts);tables=[[item.parameters,"placement"],[def?.parameters,"library"]];
          const describeFn=opts.describeField || globalThis.WaffleQueryFields?.describe;
          if (describeFn) fieldContext={kind:item.kind,item,definition:def,documentId:scope.id,describeFn};
          if (field==="value" && item.kind==="part") {
            kind=partType(item,def);const tol=itemValue(item,def,"tolerance",project,scope);
            result.tolerance=tol?.raw ?? null;result.toleranceSource=tol?.provenance || null;
          }
        }
      }
    } else if (s==="signal") {
      const sig=project.signals?.signals?.find(r=>r.id===b.signalId);
      if (!sig) return result;
      owner=formatSignal(sig.name);val=signalValue(project,sig,field);tables=[[sig.params,"signal"]];
      if (field==="voltage") kind="voltage";
    } else if (s==="project") {owner="project";val=projectValue(project,field);tables=[[project.parameters,"project"]];}
    if(b.parameterId) val=boundParameter(tables,b.parameterId);
    if (!val) return result;
    if(val.parameterId && !b.parameterId) {result.binding={...b,parameterId:val.parameterId};result.sourceId=key(result.binding);}
    normalized=val.name || fieldName(field);
    if (["description","title","name","ref","designator","currentdate","net","pin","footprint"].includes(field)) kind="text";
    const declaration=fieldContext && fieldContext.describeFn(project,{...fieldContext,field:normalized,parameterId:b.parameterId});
    const text=String(label || "").startsWith("@") && !String(val.raw).startsWith("@") ? "@"+String(val.raw) : String(val.raw);
    return {...result,raw:val.raw,kind,authoredUnit:val.unit || "",defaultUnit:val.unit || (kind==="voltage" ? "" : units[kind]) || "",text,label:owner+"."+normalized,
      broken:false,code:null,provenance:val.provenance,...(declaration ? {declaration} : {})};
  }
  function formatSignal(name) {
    const s=String(name);
    return "net "+(/^[\p{L}\p{N}_]+$/u.test(s)?s:'"'+s.replace(/[\\"]/g,c=>"\\"+c)+'"');
  }
  function parse(expression) {
    const text=String(expression ?? "").trim().replace(/^\{([\s\S]*)\}$/,"$1").trim();
    const quoted=/^net\s+(["'])((?:\\[\s\S]|(?!\1)[^\\])*)\1\s*\.\s*([^.]+)$/i.exec(text);
    if(quoted) {
      const delimiter=quoted[1],n=quoted[2].replace(/\\(.)/gs,(all,c)=>c===delimiter || c==="\\"?c:all);
      return {text,head:"net "+n,signal:n,sheet:"",field:lower(quoted[3])};
    }
    const i=text.lastIndexOf("."), head=i<0 ? text : text.slice(0,i);
    const q=head.lastIndexOf("::");
    return {text,head:(q<0?head:head.slice(q+2)).trim(),sheet:q<0?"":head.slice(0,q).trim(),field:lower(i<0?"Value":text.slice(i+1))};
  }
  function matches(project,doc,query,opts) {
    const h=lower(query.head), field=query.field, id=opts.instanceId;
    if (h==="project") return [{scope:"project",field}];
    if (h==="sheet") {
      const documents=query.sheet?docsOf(project).filter(d=>d.id===query.sheet||lower(d.name)===lower(query.sheet)):[doc];
      return documents.filter(Boolean).map(d=>({scope:"sheet",docId:d.id,field}));
    }
    if (h.startsWith("net ")) {
      const n=lower(query.signal ?? query.head.slice(4));
      return (project.signals?.signals || []).filter(s=>s.id===query.head.slice(4) || lower(s.name)===n || s.legs?.some(l=>l.nets?.some(v=>lower(v)===n)))
        .map(s=>({scope:"signal",signalId:s.id,field}));
    }
    const found=[];
    for (const d of docsOf(project)) {
      if (query.sheet && d.id!==query.sheet && lower(d.name)!==lower(query.sheet)) continue;
      const ix=sheetIndex(project,d), candidates=ix.byId.has(query.head) ? [ix.byId.get(query.head)] : ix.byName.get(h) || [];
      for(const item of candidates) {
        if (item.kind!=="part" && !itemValue(item,null,field)) continue;
        const insts=d.kind==="schematic"?occurrences(project,d,opts):[], scoped=id&&insts.some(i=>i.id===id)?insts.filter(i=>i.id===id):insts;
        const base={scope:"item",docId:d.id,itemId:item.id,field};
        if (scoped.length>1 || id && scoped.some(i=>i.id===id)) for (const i of scoped) found.push({...base,instanceId:i.id});
        else found.push(base);
      }
    }
    const sch=found.filter(b=>docsOf(project).some(d=>d.id===b.docId&&d.kind==="schematic"));
    if (doc?.kind==="pcb" && found.some(b=>b.docId===doc.id)) {
      const inCurrent=found.filter(b=>b.docId===doc.id);
      const schResolvable=sch.some(b=>!read(project,doc,b,query.text,opts).broken);
      if (!schResolvable) return inCurrent;
    }
    return sch.length ? sch : found;
  }
  function resolve(project,doc,expression,prior,opts={}) {
    const q=parse(expression);
    if (prior) return read(project,doc,prior,q.text,opts);
    // (opts.mentions false: a text that holds no mentions, whether or not their module is loaded)
    if (opts.mentions !== false && (q.text.startsWith("@") || q.head.startsWith("@")) && globalThis.WaffleMentions?.resolveTarget) {
      const targetDoc=q.sheet ? docsOf(project).find(d=>d.id===q.sheet || lower(d.name)===lower(q.sheet)) : doc;
      if (q.sheet && !targetDoc) return {text:"⟦"+q.text+"⟧",broken:true,code:"missing",binding:null,sourceId:"",label:q.text,raw:null,kind:"parameter",authoredUnit:"",defaultUnit:"",tolerance:null,toleranceSource:null,provenance:null,field:q.field,candidates:[]};
      const dotPart=/\.[^.]+$/.exec(q.text)?.[0] || "";
      const token=q.sheet ? q.head+dotPart : q.text;
      const hit=globalThis.WaffleMentions.resolveTarget(project,targetDoc,token);
      if (hit?.binding && (!q.sheet || !hit.docId || hit.docId===targetDoc.id)) {
        if (!q.sheet && (hit.kind==="part" || hit.kind==="pin") && hit.ref) {
          const refKey=lower(hit.ref), all=[];
          for (const d of docsOf(project)) for (const it of d.items || []) {
            if (it.kind==="part" && lower(it.ref)===refKey) all.push({scope:"item",docId:d.id,itemId:it.id,field:hit.binding.field,...(hit.binding.pin!=null?{pin:hit.binding.pin}:{})});
          }
          const sch=all.filter(b=>docsOf(project).some(d=>d.id===b.docId&&d.kind==="schematic"));
          const dup=sch.length ? sch : all;
          if (dup.length>1) {
            return {text:"⟦"+q.text+"⟧",broken:true,code:"ambiguous",binding:null,sourceId:"",label:q.text,
              raw:null,kind:"parameter",authoredUnit:"",defaultUnit:"",tolerance:null,toleranceSource:null,provenance:null,field:q.field,
              candidates:dup.map(b=>({...read(project,doc,b,q.text,opts),sheet:docsOf(project).find(d=>d.id===b.docId)?.name || ""}))};
          }
        }
        return read(project,doc,hit.binding,q.text,opts);
      }
    }
    const candidates=matches(project,doc,q,opts);
    if(candidates.length===1) return read(project,doc,candidates[0],q.text,opts);
    return {text:"⟦"+q.text+"⟧",broken:true,code:candidates.length?"ambiguous":"missing",binding:null,sourceId:"",label:q.text,
      raw:null,kind:"parameter",authoredUnit:"",defaultUnit:"",tolerance:null,toleranceSource:null,provenance:null,field:q.field,
      candidates:candidates.map(b=>({...read(project,doc,b,q.text,opts),sheet:docsOf(project).find(d=>d.id===b.docId)?.name || ""}))};
  }
  const DOT_TRIGGER=/(?:^|[^\w.{@/])([A-Za-z][A-Za-z0-9_]{0,31})\.([A-Za-z0-9_]*)$/;
  function dotTrigger(before) {
    const m=DOT_TRIGGER.exec(String(before ?? ""));
    if (!m) return null;
    return {owner:m[1],fieldPrefix:m[2],length:m[1].length+1+m[2].length};
  }
  function fieldsForPart(project,doc,item,def) {
    const out=[], seen=new Set();
    const add=f=>{const k=lower(f);if (!k || seen.has(k)) return;seen.add(k);out.push(f);};
    if (item.kind==="part") for (const k of ["Value","Description","Designator","Footprint"]) add(k);
    for (const v of parameters(item.parameters)) add(v[0]);
    for (const v of parameters(def?.parameters)) add(v[0]);
    if (item.schPaint?.parameters) for (const k of Object.keys(item.schPaint.parameters)) add(k);
    if (globalThis.WaffleQueryFields?.complete) {
      for (const f of globalThis.WaffleQueryFields.complete(project,{kind:item.kind,item,definition:def})) {
        if (f.id && !f.id.includes(".")) add(f.id);
      }
    }
    return out;
  }
  function completeForOwner(project,doc,ownerRef,fieldPrefix="",limit=16,opts={}) {
    if (!project || !ownerRef) return [];
    const h=lower(ownerRef), fp=lower(fieldPrefix), rows=[], seen=new Set();
    const push=(expression,binding,fieldLabel)=>{
      if (rows.length>=limit) return;
      if (fp && !lower(fieldLabel).startsWith(fp) && !lower(fieldLabel).includes(fp)) return;
      const k=key(binding);
      if (seen.has(k)) return;
      const r=read(project,doc,binding,expression,opts);
      if (!r.broken) {
        const unitSuffix=r.authoredUnit && !String(r.text).endsWith(r.authoredUnit) ? " "+r.authoredUnit : "";
        rows.push({expression,label:expression,insert:expression,detail:r.text+unitSuffix,binding:r.binding,kind:"field"});
        seen.add(k);
      }
    };
    if (h==="sheet") {
      const target=doc || docsOf(project)[0];
      if (!target) return [];
      const fs=["Title","Name","CurrentDate",...parameters(target.sheet?.params).map(v=>v[0]),...parameters(target.parameters).map(v=>v[0])];
      for (const f of fs) push("sheet."+f,{scope:"sheet",docId:target.id,field:lower(f)},f);
      return rows;
    }
    if (h==="project") {
      const fs=["Name","Revision",...parameters(project.parameters).map(v=>v[0])];
      for (const f of fs) push("project."+f,{scope:"project",field:lower(f)},f);
      return rows;
    }
    const ordered=[doc,...docsOf(project).filter(v=>v!==doc)].filter(Boolean);
    const schDocs=ordered.filter(d=>d.kind==="schematic"), otherDocs=ordered.filter(d=>d.kind!=="schematic");
    for (const d of [...schDocs,...otherDocs]) {
      const ix=sheetIndex(project,d);
      const found=ix.byName.get(h);
      if (!found || !found.size) continue;
      for (const item of found) {
        if (item.kind!=="part") continue;
        const name=nameOf(item), def=definition(project,d,item.def), base={scope:"item",docId:d.id,itemId:item.id};
        const fs=fieldsForPart(project,d,item,def);
        for (const f of fs) push(name+"."+f,{...base,field:lower(f)},f);
        if (rows.length) return rows;
      }
    }
    return rows;
  }
  function hasKnownRef(project,ref,cache) {
    const k=lower(ref);
    if (k==="sheet" || k==="project") return true;
    for (const d of docsOf(project)) {
      let ix=cache?.get(d);
      if (!ix) { ix=sheetIndex(project,d); cache?.set(d,ix); }
      const found=ix.byName.get(k);
      if (found && found.size) {
        for (const it of found) if (it.kind==="part") return true;
      }
    }
    return false;
  }
  // Shared inline field reference scanner for resolveInlineText, WaffleQueryLint.lintInlineText, and PCB dynamic text.
  // Returns [{start, end, expr, braced, lead}] in document order, skipping ${...} variables, $...$ math,
  // filenames (C1.Value.csv), emails (project.Author@x), paths (project.Name/foo), and pin refs (U1.1).
  function scanInlineRefs(text,project) {
    const s=String(text ?? "");
    if (!s || !s.includes(".")) return [];
    const out=[], occupied=[];
    // Track $...$ math spans so LaTeX braces like $V_{out}$ are ignored.
    const mathRe=/\$(?:\\.|[^$\r\n])+\$/g;
    let mm;
    while ((mm=mathRe.exec(s))) occupied.push([mm.index, mm.index+mm[0].length]);
    const inOccupied=(a,b)=>occupied.some(([x,y])=>a<y && b>x);
    // 1. Explicit {Ref.Field} braces (skipping ${...} and brace expressions without '.').
    if (s.includes("{")) {
      const braceRe=/\{([^{}\r\n]{1,512})\}/g;
      let m;
      while ((m=braceRe.exec(s))) {
        if (m.index>0 && s[m.index-1]==="$") continue;
        if (inOccupied(m.index, m.index+m[0].length)) continue;
        const inner=m[1].trim();
        if (!inner.includes(".")) continue;
        out.push({start:m.index, end:m.index+m[0].length, expr:inner, braced:true, lead:""});
        occupied.push([m.index, m.index+m[0].length]);
      }
    }
    // 2. Unbraced Ref.Field (only when Ref matches a placed part or sheet/project, and not part of a filename/email/path/qualified prefix).
    const bareRe=/(^|[^\w.{@/:])([A-Za-z][A-Za-z0-9_]{0,31})\.([A-Za-z_][A-Za-z0-9_]{0,63})(?![.\w@/:-])/g;
    const scanCache=project ? new Map() : null;
    let bm;
    while ((bm=bareRe.exec(s))) {
      const lead=bm[1], exprStart=bm.index+lead.length, exprEnd=bm.index+bm[0].length;
      if (inOccupied(exprStart, exprEnd)) continue;
      if (project && !hasKnownRef(project, bm[2], scanCache)) continue;
      out.push({start:exprStart, end:exprEnd, expr:bm[2]+"."+bm[3], braced:false, lead});
    }
    out.sort((a,b)=>a.start-b.start);
    return out;
  }
  function ownerFields(project,doc,ownerRef,opts={}) {
    if (!project || !ownerRef) return [];
    const h=lower(ownerRef), out=[], seen=new Set();
    const push=(f)=>{ const k=lower(f); if (!k || seen.has(k)) return; seen.add(k); out.push(f); };
    if (h==="sheet") {
      const target=doc || docsOf(project)[0];
      if (!target) return [];
      for (const f of ["Title","Name","CurrentDate",...parameters(target.sheet?.params).map(v=>v[0]),...parameters(target.parameters).map(v=>v[0])])
        if (sheetValue(project,target,lower(f),opts)) push(f);
      return out;
    }
    if (h==="project") {
      for (const f of ["Name","Revision",...parameters(project.parameters).map(v=>v[0])])
        if (projectValue(project,lower(f))) push(f);
      return out;
    }
    if (h.startsWith("net ")) {
      const n=lower(ownerRef.slice(4).replace(/^["']|["']$/g,""));
      const sig=(project.signals?.signals || []).find(s=>s.id===ownerRef.slice(4) || lower(s.name)===n);
      if (!sig) return [];
      for (const f of ["voltage","Name",...parameters(sig.params).map(v=>v[0])])
        if (signalValue(project,sig,lower(f))) push(f);
      return out;
    }
    const ordered=[doc,...docsOf(project).filter(v=>v!==doc)].filter(Boolean);
    const schDocs=ordered.filter(d=>d.kind==="schematic"), otherDocs=ordered.filter(d=>d.kind!=="schematic");
    for (const d of [...schDocs,...otherDocs]) {
      const found=sheetIndex(project,d).byName.get(h);
      if (!found || !found.size) continue;
      for (const item of found) {
        if (item.kind!=="part") continue;
        const def=definition(project,d,item.def);
        for (const f of fieldsForPart(project,d,item,def)) {
          if (itemValue(item,def,lower(f),project,d,opts)) push(f);
          if (out.length>=64) return out;
        }
        if (out.length) return out;
      }
    }
    return out;
  }
  function resolveInlineText(text,project,doc,opts={}) {
    const s=String(text ?? "");
    if (!s || !project || !s.includes(".")) return s;
    const refs=scanInlineRefs(s,project);
    if (!refs.length) return s;
    let out="", pos=0;
    for (const ref of refs) {
      out+=s.slice(pos, ref.start);
      const r=resolve(project,doc,ref.expr,null,ref.braced ? opts : {...opts, bareOnlyAuthored:true});
      out+=r && !r.broken ? r.text : s.slice(ref.start, ref.end);
      pos=ref.end;
    }
    return out+s.slice(pos);
  }
  // What a text that shows other objects' fields depends on, for a reader that keeps its resolved
  // value (board geometry, online DRC): the names its inline references use, and the names an object
  // answers to (resolve: its id, its designator or name), both lower-cased. A text shows a field of
  // an object when the two meet.
  function referencedNames(text) {
    const out=new Set();
    for (const ref of scanInlineRefs(text)) {
      const p=parse(ref.expr), h=lower(p.head);
      if (h && h!=="sheet" && h!=="project" && !h.startsWith("net ")) out.add(h);
      else if (h==="sheet" && p.sheet) out.add("sheet:"+lower(p.sheet));
    }
    return out;
  }
  const namesOf=item=>[lower(nameOf(item)),lower(item.id)];
  // The names whose fields a board object's printed text shows (referencedNames): a label's text, and a
  // part's footprint text and value (its comment), read from its placed footprint in defs.
  const noNames=Object.freeze(new Set());
  function shownNames(item,defs,doc) {
    if (item.kind==="label") return referencedNames(item.text);
    if (item.kind!=="part") return noNames;
    const out=referencedNames(item.value);
    for (const s of globalThis.Waffle?.placedFootprint?.(defs,item,doc)?.shapes || []) if (s.kind==="text") for (const n of referencedNames(s.text)) out.add(n);
    return out;
  }
  // The objects whose printed text shows a field, filed by the names they show (shownNames). Resolved geometry
  // and the packed store each keep one, so both resolve the same objects again after an edit.
  //   file(item, defs, doc)   file an object as it is now (again after each edit to it)
  //   drop(id)                an object gone
  //   dependents(items, every)  id -> object for the objects that show a field of these objects (both sides
  //                           of an edit: their names, namesOf), or of every filed object when every is set
  //                           (the library or another document changed)
  function shownIndex() {
    const byName=new Map(), byId=new Map();
    function drop(id) {
      const filed=byId.get(id);
      if (!filed) return;
      byId.delete(id);
      for (const n of filed.names) { const ids=byName.get(n); if (ids?.delete(id) && !ids.size) byName.delete(n); }
    }
    return {
      file(item,defs,doc) {
        drop(item.id);
        const names=shownNames(item,defs,doc);
        if (!names.size) return;
        byId.set(item.id,{item,names});
        for (const n of names) { let ids=byName.get(n); if (!ids) byName.set(n,ids=new Set()); ids.add(item.id); }
      },
      drop,
      clear() { byName.clear(); byId.clear(); },
      get size() { return byId.size; },
      dependents(items,every=false) {
        const out=new Map();
        if (every) { for (const [id,{item}] of byId) out.set(id,item); return out; }
        for (const item of items) if (item) for (const n of namesOf(item)) for (const id of byName.get(n) || []) out.set(id,byId.get(id).item);
        return out;
      }
    };
  }
  function complete(project,doc,prefixText="",limit=24,opts={}) {
    const p=lower(String(prefixText).replace(/^\{/,"")), rows=[],seen=new Set();
    const dot=p.indexOf(".");
    if (dot>0) {
      const directRows=completeForOwner(project,doc,p.slice(0,dot),p.slice(dot+1),limit,opts);
      if (directRows.length) return directRows;
    }
    function row(expression,binding) {
      if (rows.length>=limit || !lower(expression).includes(p) || seen.has(key(binding))) return;
      const r=read(project,doc,binding,expression,opts);
      if (!r.broken) {rows.push({expression,label:expression,detail:r.text,binding:r.binding});seen.add(key(binding));}
    }
    function list(owner,fields,base) {
      for (const f of fields) row(owner+"."+f,{...base,field:lower(f)});
    }
    list("sheet",["Title","CurrentDate",...parameters(doc?.sheet?.params).map(v=>v[0]),...parameters(doc?.parameters).map(v=>v[0])],{scope:"sheet",docId:doc?.id});
    list("project",["Name","Revision",...parameters(project.parameters).map(v=>v[0])],{scope:"project"});
    for(const s of project.signals?.signals || []) list(formatSignal(s.name),["voltage",...parameters(s.params).map(v=>v[0])],{scope:"signal",signalId:s.id});
    for(const d of [doc,...docsOf(project).filter(v=>v!==doc)]) {
      if (!d || (d.kind!=="schematic" && d.kind!=="pcb")) continue;
      for(const item of d.items || []) {
        if (rows.length>=limit) return rows;
        if (item.kind!=="part" && !item.parameters) continue;
        const name=nameOf(item),def=definition(project,d,item.def),base={scope:"item",docId:d.id,itemId:item.id};
        const fields=fieldsForPart(project,d,item,def);
        if (!fields.some(f=>lower(name+"."+f).includes(p))) continue;
        const insts=occurrences(project,d,opts), choices=opts.instanceId && insts.some(i=>i.id===opts.instanceId)?insts.filter(i=>i.id===opts.instanceId):insts;
        if(choices.length>1 || opts.instanceId && choices.length) for (const i of choices) list(name,fields,{...base,instanceId:i.id});
        else list(name,fields,base);
      }
    }
    return rows;
  }
  function follow(host,result) {
    if (!host || result?.broken) return false;
    const project=host.project?.();
    let docId=result.docId, netHighlight=result.field==="net" && result.raw ? String(result.raw) : "";
    if (result.signalId) {
      const sig=project?.signals?.signals?.find(s=>s.id===result.signalId);
      if (!sig) return false;
      const netName=sig.legs?.[0]?.nets?.[0] || sig.name;
      if (netName) netHighlight=netName;
      if (!docId) {
        const netDoc=project?.documents?.find(d=>d.items?.some(i=>i.net===netName || i.text===netName || i.name===netName));
        if (netDoc) docId=netDoc.id;
        else {
          host.act?.("signals-panel");
          if (netName) host.setHighlight?.(netName);
          return true;
        }
      }
    }
    const doc=project?.documents?.find(d=>d.id===docId);
    if (!doc) return false;
    const move=()=>{
      if(host.currentId?.()!==doc.id) host.selectDocument?.(doc.id);
      if(result.instanceId) globalThis.WaffleConnectionPreview?.activateInstance?.(doc.id,result.instanceId);
      const nav=globalThis.WaffleNavCommon,view=host.view?.(),canvas=host.canvas?.(),camera=/** @type {any} */ (globalThis.WaffleCamera),defs=host.defs?.();
      let pulseBox=null;
      if(result.itemId) {
        host.select?.([result.itemId]);
        const item=doc.items.find(i=>i.id===result.itemId);
        if (item && (result.field==="pin" || result.binding?.field==="pin") && result.binding?.pin!=null) {
          const pinRef=String(result.binding.pin);
          const pins=globalThis.Waffle?.pins?.(item,defs?.get?.(item.def),doc.kind) || [];
          const pin=pins.find(p=>String(p.number)===pinRef) || pins.find(p=>lower(p.name)===lower(pinRef));
          if (pin) {
            const r=Math.max(Number(pin.w)||0,Number(pin.h)||0,1.2)*1.5;
            pulseBox=[pin.at[0]-r,pin.at[1]-r,pin.at[0]+r,pin.at[1]+r];
          }
        }
        pulseBox ||= item && nav?.itemBox?.(doc,defs,item);
      } else if (netHighlight) {
        const netItem=doc.items?.find(i=>i.net===netHighlight || i.text===netHighlight || i.name===netHighlight);
        pulseBox=globalThis.WaffleCrossProbe?.netObjects?.(doc,defs,netHighlight)?.box || (netItem && nav?.itemBox?.(doc,defs,netItem));
      } else {
        pulseBox=globalThis.Waffle?.docBounds?.(doc,defs);
      }
      if (netHighlight) host.setHighlight?.(netHighlight);
      if(pulseBox && view && canvas && nav) {
        const opts=result.itemId || netHighlight ? {maxFactor:4} : undefined;
        const target=nav.cameraFor(pulseBox,canvas.clientWidth,canvas.clientHeight,view.camera(),opts);
        if (camera?.flyTo) camera.flyTo(target,{view,canvas}); else view.restoreCamera(target);
      }
      host.redraw?.();
      if (pulseBox) globalThis.WaffleMentions?.pulse?.(host,doc.id,pulseBox);
    };
    const camera=/** @type {any} */ (globalThis.WaffleCamera);
    if(camera?.jump) camera.jump(doc.id,move);else move();
    return true;
  }
  function remap(binding,maps={},crossProject=false) {
    if (!binding) return null;
    const b={...binding};
    function change(k,m) {if (!b[k]) return false;let v=m instanceof Map ? m.get(b[k]) : m?.[b[k]];if (v==null) return false;b[k]=v;return true;}
    const d=change("docId",maps.docIds), i=change("itemId",maps.itemIds), s=change("signalId",maps.signalIds);
    change("instanceId",maps.instanceIds);change("parameterId",maps.parameterIds);
    if(crossProject && !(prefix(b)==="item"?i:prefix(b)==="sheet"?d:prefix(b)==="signal"?s:false)) b.detached=true;
    return b;
  }
  // Resolve the occurrence against its old document before moving either field.
  function rebaseTarget(target,from,to,moved,instances,{fallback=false,richText=false,docKey="docId",itemKey="itemId"}={}) {
    if (!target || (target.detached && !richText)) return null;
    const docId=target[docKey],itemId=target[itemKey],id=target.instanceId;
    const local=docId===from && (!richText || itemId) && moved.has(itemId);
    let next;
    if (id) {
      if (fallback) next=instances?.forTarget?.(id,docId,itemId) ?? instances?.get?.(id);
      else next=instances.forTarget?instances.forTarget(id,docId,itemId):instances.get(id);
    }
    const shifted=(fallback?!!next:next!==undefined) && next!==id;
    if (!local && !shifted) return null;
    return {...(local?{[docKey]:to}:{}),...(shifted?{instanceId:next}:{})};
  }
  function altium(text) {
    if (typeof text!=="string") return null;
    const m=/^\s*=(Title|CurrentDate|Revision|ProjectName)\s*$/i.exec(text);
    return m ? ({title:"sheet.Title",currentdate:"sheet.CurrentDate",revision:"project.Revision",projectname:"project.Name"})[lower(m[1])] : null;
  }
  return Object.freeze({parse,resolve,complete,completeForOwner,ownerFields,dotTrigger,scanInlineRefs,resolveInlineText,namesOf,shownNames,shownIndex,follow,remap,rebaseTarget,key,altium,formatSignal,partType});
})();
