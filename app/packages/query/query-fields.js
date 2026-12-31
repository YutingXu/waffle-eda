"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// Field declarations are independent of query syntax. The notebook owns unit parsing,
// conversion, uncertainty and scalar semantics. Only a bound/compared field can supply units.
if (!globalThis.WafflePackedBoard && typeof require === "function") require("../../kernel/model/packed-board.js");
globalThis.WaffleQueryFields=(()=>{
  const G=globalThis, core=()=>G.WaffleCalculationCore;
  const own=(o,k)=>o!=null && G.WafflePackedBoard.has(o,k);
  const lower=s=>String(s ?? "").trim().toLowerCase();
  const unsafe=new Set(["__proto__","prototype","constructor"]);
  const valid=s=>typeof s==="string" && s.length>0 && s.length<=128 && !unsafe.has(lower(s)) && !/[\u0000-\u001f]/.test(s);
  const valueUnits={resistor:"Ω",capacitor:"F",inductor:"H"};
  const catalogue=new Map(), aliases=new Map();
  function add(id,type,unit,label,keys=[id],kinds) {
    const row={id,field:id,type,label,keys,kinds,source:"builtin",...(type==="quantity"?{unit}: {})};
    catalogue.set(lower(id),row); for(const alias of keys)if(!aliases.has(lower(alias)))aliases.set(lower(alias),lower(id));
  }
  add("value","polymorphic",null,"Value",["value"],["part","resistor","capacitor","inductor"]);
  add("power","quantity","W","Power",["power","power rating","rated power"],["part","resistor","capacitor","inductor"]);
  add("voltage","quantity","V","Voltage",["voltage","rated voltage","voltage rating","voltage - rated"],["part","resistor","capacitor","inductor","signal","net"]);
  add("tolerance","quantity","%","Tolerance",["tolerance"],["part","resistor","capacitor","inductor"]);
  add("tcr","quantity","ppm/K","Temperature coefficient",["tcr","temperature coefficient","tempco"],["part","resistor","capacitor","inductor"]);
  const geometry=["track","arc","via","pad","hole","fill","region","text","label","netlabel","power","port","offsheet","junction","busentry","graphic","textframe","note","noerc","image","imagemarkup","part","component","wire","net","room","polygon","object"];
  for(const id of ["width","length","x","y","diameter","height","clearance"])add(id,"quantity","mm",id[0].toUpperCase()+id.slice(1),[id],geometry);
  for(const id of ["x1","y1","x2","y2"])add(id,"quantity","mm",id.toUpperCase(),[id],["track","arc","wire","bus","line","object"]);
  add("holeDiameter","quantity","mm","Hole diameter",["holeDiameter","hole","drill","holeSize"],geometry);
  add("rotation","quantity","deg","Rotation",["rotation","angle"],geometry);
  add("qty","quantity","ea","Quantity",["qty","quantity"],["bom","bomRow","row","table"]);
  add("pinCount","quantity","ea","Pin count",["pinCount"],["part","component"]);
  for(const id of ["locked","plated","fitted","dnp","teardrop","paired","hasNet","signalLayer","innerLayer","outerLayer","multilayer","smd","throughHole","inPolygon"])add(id,"boolean",null,id);
  for(const id of ["sheet","layer","signal","net","component","pin"])add(id,"reference",null,id);
  for(const id of ["kind","name","text","comment","description","designator","footprint","side","polarity","pin.number","signal.name","net.name","layer.name","sheet.name","component.designator","packageClass"])
    add(id,"text",null,id,id==="designator"?["designator","ref"]:[id]);
  const unitInfo=u=>core()?.units(u==="m"?"metre":u);
  const family=(item,def)=>G.WaffleNoteFields?.partType?.(item || {},def) || lower(item?.partType);
  const issue=(code,message,span=[0,0],owner)=>({code,message,span,...(owner?{owner}: {})});
  const failed=(code,message,span,owner)=>({ok:false,diagnostic:issue(code,message,span,owner)});
  function parameters(source) {
    return Array.isArray(source)?source.filter(v=>valid(v?.name)).map(v=>({name:v.name,row:v,id:v.id,unit:v.unit,value:v.value})) :
      Object.entries(source || {}).filter(([name])=>valid(name)).map(([name,row])=>({name,row,id:row?.id,unit:row?.unit,value:row && typeof row==="object"?row.value:row}));
  }
  function parameter(source,key,id) {
    return parameters(source).find(v=>id ? v.id===id : lower(v.name)===lower(key));
  }
  function authorized(c,id) {
    const fields=c.allowedFields;
    if(!fields)return true;
    const lk=lower(id);
    if(typeof fields.has==="function") {
      if(fields.has(id) || fields.has(lk))return true;
      for(const f of fields)if(lower(f)===lk)return true;
      return false;
    }
    return Array.isArray(fields) && fields.some(f=>f===id || lower(f)===lk);
  }
  function typed(row,unit,source,owner) {
    const info=unitInfo(unit);
    return info?{...row,type:"quantity",unit,dimension:info.dimensions,dimensions:info.dimensions,tag:info.tag || "",source,owner} :
      {...row,type:"invalid",source,owner,diagnostic:issue("unit","Unknown declared unit "+unit+".",[0,0],owner)};
  }
  const defParamCache=new WeakMap();
  let declareVersion=0;
  function indexDefinitions(project,defs) {
    if(!Array.isArray(defs) || !defs.length)return null;
    const canCache=!!project && defs===project.library && G.WaffleJournal?.root?.()===project;
    const libVer=canCache ? G.WaffleJournal.libraryVersion?.() : null;
    if(libVer!=null) {
      const cached=defParamCache.get(defs);
      if(cached && cached.len===defs.length && cached.libVer===libVer && cached.decVer===declareVersion)return cached.data;
    }
    const byName=new Map(), byId=new Map(), names=[];
    for(const d of defs) {
      if(!d?.parameters)continue;
      for(const p of parameters(d.parameters)) {
        const entry={p,owner:{scope:"library",definitionId:d.id,name:p.name,...(p.id?{parameterId:p.id}:{})}};
        const k=lower(p.name);
        if(!byName.has(k)){byName.set(k,[]);names.push(p.name);}
        byName.get(k).push(entry);
        if(p.id)byId.set(p.id,entry);
      }
    }
    const data={byName,byId,names};
    if(libVer!=null)defParamCache.set(defs,{len:defs.length,libVer,decVer:declareVersion,data});
    return data;
  }
  function describe(project,c={}) {
    const raw=c.field ?? c.key, name=lower(raw);
    if(!valid(raw) || !authorized(c,String(raw)))return {type:"unavailable",id:raw,field:raw};
    const kind=lower(c.kind),item=c.item,def=c.definition || (c.definitionId ? project?.library?.find(d=>d.id===c.definitionId):null);
    const known=catalogue.get(name) || catalogue.get(aliases.get(name));
    if(known) {
      const base={...known,path:known.id.split(".")};
      if(known.id==="value") {
        const part=lower(c.partType || (own(valueUnits,kind)?kind:family(item,def)));
        return own(valueUnits,part)?typed(base,valueUnits[part],"builtin"): {...base,polymorphic:true};
      }
      return known.type==="quantity"?typed(base,known.unit,"builtin"):known.type==="reference"?{...base,family:known.id}:base;
    }
    const row={id:raw,field:raw,label:raw,path:["parameters",raw]}, declarations=[];
    function take(source,scope,context) {
      const p=parameter(source,raw,c.parameterId);
      if(!p)return;
      const owner={scope,...context,name:p.name,...(p.id?{parameterId:p.id}:{})};
      declarations.push({p,owner});
    }
    if(item)take(item.parameters,"placement",{documentId:c.documentId,itemId:item.id});
    if(def)take(def.parameters,"library",{definitionId:def.id});
    // Callers can supply their already authorized library slice for mixed catalogs.
    if(!def && Array.isArray(c.definitions)) {
      const idx=c._defIndex || indexDefinitions(project,c.definitions);
      if(idx) {
        if(c.parameterId) {
          const hit=idx.byId.get(c.parameterId);
          if(hit)declarations.push(hit);
        } else {
          const hits=idx.byName.get(name);
          if(hits)for(const h of hits)declarations.push(h);
        }
      }
    }
    take(project?.parameters,"project",{});
    if(c.parameterId && !declarations.length)return {...row,type:"invalid",diagnostic:issue("missing","The declared parameter is unavailable.",[0,0],{parameterId:c.parameterId})};
    const match=declarations.find(x=>typeof x.p.unit==="string" && x.p.unit.trim());
    if(match) {
      const result=typed({...row,sourceField:match.p.name,...(match.p.id?{parameterId:match.p.id}:{})},match.p.unit,match.owner.scope,match.owner);
      if(result.type==="invalid")return result;
      for(const {p,owner} of declarations) {
        if(!p.unit)continue;
        const u=unitInfo(p.unit);
        if(!u || result.tag!==(u.tag || "") || result.dimension.some((v,i)=>v!==u.dimensions[i]))
          return {...row,type:"invalid",owner,diagnostic:issue("declaration-conflict","The unit declared for "+p.name+" conflicts with "+match.p.unit+".",[0,0],owner)};
      }
      return result;
    }
    const owner=declarations.find(r=>r.owner.scope==="library" || r.owner.scope==="project")?.owner || {scope:def?"library":"project",...(def?{definitionId:def.id}:{}),name:raw};
    return {...row,type:"undeclared",owner,source:owner.scope};
  }
  function complete(project,c={}) {
    const kind=lower(c.kind),p=lower(c.prefix), ids=new Set();
    for(const f of catalogue.values())if(!kind || kind==="object" || !f.kinds || f.kinds.some(k=>lower(k)===kind))ids.add(f.id);
    for(const source of [c.item?.parameters,c.definition?.parameters,project?.parameters])
      for(const r of parameters(source))ids.add(r.name);
    const _defIndex=Array.isArray(c.definitions) ? indexDefinitions(project,c.definitions) : null;
    if(_defIndex)for(const n of _defIndex.names)ids.add(n);
    const descCtx=_defIndex ? {...c,_defIndex} : c;
    return [...ids].filter(id=>authorized(c,id) && (!p || lower(id).startsWith(p))).map(field=>describe(project,{...descCtx,field}));
  }
  function at(object,key) {
    if(own(object,key))return object[key];
    return key.split(".").reduce((v,k)=>own(v,k)?v[k]:undefined,object);
  }
  function read(subject,field) {
    const item=subject.item || subject, def=subject.definition;
    if(field.parameterId) {
      const bag=field.owner.scope==="placement"?item.parameters:field.owner.scope==="library"?def?.parameters:subject.project?.parameters;
      const source=parameter(bag,field.sourceField,field.parameterId);
      if(!source)return;
      const placed=parameter(item.parameters,source.name);
      return placed?.value ?? source.value;
    }
    for(const key of field.keys || [field.id]) {
      const initial=at(subject,key) ?? at(item,key);
      if(initial!=null && (typeof initial!=="object" || field.type==="reference" || initial.kind==="quantity"))return initial;
    }
    if(field.id==="component.designator" || field.id==="designator")return subject.component ?? item.ref ?? subject.part?.ref;
    if(field.id==="sheet.name")return subject.doc?.name ?? (typeof subject.sheet==="string" ? subject.sheet : undefined);
    if(field.id==="layer.name")return subject.layer ?? item.layer;
    if(field.id==="width")return subject.width ?? item.width ?? subject.w ?? item.w;
    if(field.id==="height")return subject.height ?? item.height ?? subject.h ?? item.h;
    if(field.id==="diameter")return subject.diameter ?? item.diameter ?? ((subject.kind==="pad" || item.kind==="pad") ? Math.max(subject.w ?? item.w ?? 0, subject.h ?? item.h ?? 0) || undefined : undefined);
    if(field.id==="net.name" || field.id==="sheet.name" || field.id==="layer.name" || field.id==="signal.name") {
      const parent=subject[field.id.split(".")[0]];if(typeof parent==="string")return parent;
    }
    if(field.id==="pin.number")return item.number ?? item.pin;
    if(field.id==="comment")return item.value;
    if(field.id==="pinCount") { // a part's pads on a board, pins on a sheet (as the design query and classic query count)
      if((subject.kind || item.kind)!=="part")return;
      const pins=subject.doc?.kind==="pcb" ? def?.footprint?.pads : def?.symbol?.pins || def?.pins;
      return Array.isArray(pins)?pins.length:undefined;
    }
    for(const source of [item.parameters,def?.parameters,subject.project?.parameters]) {
      for(const k of field.keys || [field.id]) {const p=parameter(source,k);if(p?.value!=null)return p.value;}
    }
  }
  function fieldValue(subject,key,declaration,options) {
    let field=declaration || describe(subject.project,{...subject,field:key});
    if(field.type==="unavailable" || field.type==="invalid")return {ok:false,field,diagnostic:field.diagnostic};
    if(field.type==="polymorphic" || field.type==="undeclared") {
      field=describe(subject.project,{...subject,item:subject.item || subject,field:key});
    }
    const raw=read(subject,field);
    if(raw==null)return {ok:false,field,missing:true};
    if(options?.rawText) {
      const text=typeof raw==="object" ? (raw.text ?? raw.raw ?? (raw.value!=null ? String(raw.value) : undefined)) : String(raw);
      return text==null ? {ok:false,field,missing:true} : {ok:true,value:text,field};
    }
    if(["text","boolean","reference"].includes(field.type))return {ok:true,value:raw,field};
    if(raw.kind==="quantity")return {ok:true,quantity:raw,field};
    // Raw component markings (including 4k7) are data, never executable expressions.
    if(Number.isFinite(raw) && field.unit) {
      const quantity=core().quantity(raw,field.unit);
      return {ok:true,field,quantity,value:quantity.value};
    }
    const quantity=core().parseBoundValue(raw,{unit:field.unit || "",...(field.unit?{fieldUnit:field.unit}:{})});
    if(!quantity.ok) {
      if(!field.unit && typeof raw==="string" && ["polymorphic","undeclared"].includes(field.type))return {ok:true,value:raw,field};
      return {ok:false,field,diagnostic:quantity.diagnostic};
    }
    if(!field.unit && !quantity.inputUnit && !quantity.tag && quantity.dimensions.every(n=>n===0))return {ok:false,field,missing:true};
    if(field.unit)try{core().as(quantity,field.unit);}catch(e){return {ok:false,field,diagnostic:e.diagnostic};}
    return {ok:true,field,quantity,value:quantity.value};
  }
  function adapt(source,field,options={}) {
    if(field.diagnostic)return {ok:false,diagnostic:{...field.diagnostic,span:options.span || field.diagnostic.span}};
    const result=core().evaluateField(source,field.type==="quantity"?{unit:field.unit}:null,options);
    if(!result.ok) {
      const offset=options.span?.[0] || 0, local=result.diagnostic.span || [0,String(source).length];
      return {ok:false,diagnostic:{...result.diagnostic,span:local.map(v=>v+offset),...(field.owner?{owner:field.owner}:{})}};
    }
    if(["undeclared","polymorphic"].includes(field.type) && !result.inputUnit && !result.tag && result.dimensions.every(n=>n===0))
      return failed("unit-required","Specify a unit for "+field.label+".",options.span || [0,String(source).length],field.owner);
    return {ok:true,quantity:result,field,unit:result.unit};
  }
  function declare(project,field,unit) {
    const owner=field.owner,info=unitInfo(unit);
    if(!project || !valid(owner?.name) || !info || !unit || field.source==="builtin")throw Error("Select a custom parameter and a recognized unit.");
    const entity=owner.scope==="project"?project:owner.scope==="library"?project.library?.find(d=>d.id===owner.definitionId):
      project.documents?.find(d=>d.id===owner.documentId)?.items?.find(i=>i.id===owner.itemId);
    if(!entity)throw Error("The parameter owner is unavailable.");
    const previous=parameter(entity.parameters,owner.name,owner.parameterId);
    if(owner.parameterId && !previous)throw Error("The declared parameter is unavailable.");
    const id=previous?.id || G.Waffle.id(),name=previous?.name || owner.name;
    const meta=previous?.row && typeof previous.row==="object"?previous.row:{value:previous?.value};
    if(Array.isArray(entity.parameters)) {
      const next={...meta,name,id,unit};entity.parameters=previous?entity.parameters.map(r=>r===previous.row?next:r):[...entity.parameters,next];
    }
    else entity.parameters={...entity.parameters,[name]:{...meta,id,unit}};
    declareVersion++;
    return {...owner,name,parameterId:id};
  }
  // The object kinds only one document kind holds: a query for one searches only those documents (query-filter.js,
  // query-service.js), and a headless command given a board-only one goes to a PCB layout (commands-headless.js).
  const PCB_ONLY_KINDS=new Set(["track","via","pad","polygon","region","fill","keepout","room","hole"]);
  const SCH_ONLY_KINDS=new Set(["wire","bus","busentry","netlabel","port","offsheet","power","powerport","sheetsymbol","junction","pin"]);
  const exported = Object.freeze({describe,complete,fieldValue,adapt,declare,parameters,PCB_ONLY_KINDS,SCH_ONLY_KINDS});
  WaffleKernelHost.provide("queryFields", exported);
  return exported;
})();
