"use strict";
if (!globalThis.WaffleImportScrub && typeof require === "function") require("../translator-worker/import-scrub.js");
globalThis.WaffleAltiumIO = (() => {
  const signature=[0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1];
  function streams(bytes, lazyModels = false) {
    const typed = globalThis.WaffleSourceFile?.readStreams?.(bytes, {lazyModels});
    if (typed) return typed;
    let compound;
    try{compound=CFB.read(bytes,{type:"array"});if(!compound?.FullPaths?.length||!Array.isArray(compound.FileIndex))throw Error();}
    catch{throw Error("The Altium file is damaged (compound file structure).");}
    /** @type {AltiumStreams} */
    const result=new Map();
    const root=compound.FullPaths[0];
    const models=new Map();
    if(lazyModels)result.modelStream=(path,cap)=>{const b=models.get(path);return b?.length<=cap?new Uint8Array(b):null;};
    compound.FileIndex.forEach((entry,i)=>{
      const path=compound.FullPaths[i].slice(root.length).toLowerCase();
      if(lazyModels && /^(?:library\/)?models\/\d+$/.test(path)){models.set(path,entry.content);return;}
      if(entry.type===2 && entry.content)result.set(compound.FullPaths[i].slice(root.length).toLowerCase(),new Uint8Array(entry.content));
    });
    return result;
  }
  // A model file keeps its exact bytes: UTF-8 text (no byte order mark) as stepText, other bytes
  // (a GB2312 product name, say) as zlib, so an export writes them back unchanged.
  function stepModel(bytes) {
    if(!(bytes[0]===0xef&&bytes[1]===0xbb&&bytes[2]===0xbf)){
      try{return {stepText:new TextDecoder("utf-8",{fatal:true}).decode(bytes)};}catch{/* silent: probe (not UTF-8 text: kept as bytes below) */}
    }
    if(!globalThis.WaffleZip?.stepZlib)throw Error("A STEP model that is not UTF-8 text needs the ZIP reader.");
    return {zlib:globalThis.WaffleZip.stepZlib(bytes)};
  }
  function read(name,bytes,options = {}) {
    const ext=name.split(".").pop().toLowerCase();
    if(ext==="step"||ext==="stp"){
      if(bytes.length>32*1048576 || !/^\s*ISO-10303-21\s*;/i.test(new TextDecoder().decode(bytes.subarray(0,256))))throw Error("Invalid supplied STEP model.");
      return {modelFile:{file:name,...stepModel(bytes)},documents:[],library:[],notes:[]};
    }
    if(ext==="prjpcb"){
      const encoding=bytes[0]===0xff&&bytes[1]===0xfe?"utf-16le":bytes[0]===0xfe&&bytes[1]===0xff?"utf-16be":"utf-8";
      let data;
      try{data=new TextDecoder(encoding,{fatal:true}).decode(bytes);}catch{data=new TextDecoder("windows-1252").decode(bytes);}
      const paths=[],modelPaths=[],integratedLibraries=[],seen=new Set();let documentSection=true,section="Project";
      const evidence=options.fidelity,reportedSections=new Set();
      for(const line of data.split(/\r\n|\r|\n/)){
        const s=line.trim();
        if(s.startsWith("[")){
          section=s.slice(1,-1); documentSection=/^\[Document\d+\]$/i.test(s);
          if(evidence&&!documentSection&&!reportedSections.has(section)){
            reportedSections.add(section);
            if(!/^(?:(?:Parameter|OutputGroup|ProjectVariant)\d+|NetInfos)$/i.test(section))evidence.add("Project settings","dropped",{file:name,object:section},
              "Foreign project settings retained in the original manifest.");
          }
          continue;
        }
        if(evidence && /^OutputGroup\d+$/i.test(section) && /^Configuration\d+_Item\d+=/i.test(s)){
          const kind=/[=|]Record=([^|]+)/i.exec(s)?.[1]||"Configuration";
          const gerber=/^GerberView$/i.test(kind);
          evidence.add("Output configuration",gerber?"approximated":"dropped",{file:name,object:section+"/"+s.slice(0,s.indexOf("="))},
            gerber?"Supported drill drawing and board profile settings are interpreted; the complete manufacturing configuration remains in the source.":
            "This manufacturing configuration remains in the original manifest.");
        }
        const ref=documentSection&&/^DocumentPath\s*=\s*(.+)$/i.exec(s);
        if(!ref)continue;
        const path=ref[1].trim().replace(/^"(.*)"$/,"$1"),key=path.replace(/\\/g,"/").toLowerCase();
        if(!seen.has(key)){
          if(/\.(SchDoc|PcbDoc|SchLib|PcbLib)$/i.test(path))paths.push(path);
          else if(/^notebook-[0-9a-f]{64}\.png$/.test(path))modelPaths.push(path);
          else if(/\.(stp|step)$/i.test(path)&&!/^\/|:|(?:^|\/)\.\.(?:\/|$)/.test(key))modelPaths.push(path);
          else if(/\.intlib$/i.test(path))integratedLibraries.push(path);
          else evidence?.add("Project member","dropped",{file:name,object:section+"/"+path},"Unsupported project member type or external model path.");
          seen.add(key);
        }
      }
      if(!paths.length && !(options.allowEmptyManifest && /^\[Design\][ \t]*\r?$/im.test(data)))
        throw Error("The project manifest lists no supported documents.");
      // Project parameters ([ParameterN] Name=/Value=): board special strings such as .ProjectTitle
      // and schematic =ProjectTitle read them (fab-outputs.js, sch-appearance.js).
      const parameters={};
      for(const section of data.split(/^(?=\[)/m)){
        if(!/^\[Parameter\d+\]/i.test(section))continue;
        const key=/^Name=(.*)$/im.exec(section)?.[1]?.trim(),value=/^Value=(.*)$/im.exec(section)?.[1];
        if(key&&value!=null&&!/^(__proto__|constructor|prototype)$/.test(key)){
          parameters[key]=value.replace(/\r$/,"");
          evidence?.add("Project parameter","kept",{file:name,object:section.split("]")[0].slice(1)+"/"+key});
        }
      }
      // The colours that Altium paints the wires of a net in, on every sheet of the project.
      const netColors={},unread=[];
      for(const [,net,text] of (/^\[NetInfos\]([^]*?)(?=^\[|(?![^]))/im.exec(data)?.[1]||"").matchAll(/^Net\d+\s*=\s*NetName=(.*)\|NetColor=([^|\r\n]*)/gim)){
        const color=/^(__proto__|constructor|prototype)$/.test(net)?null:WaffleAltiumRecords.colorText(text);
        if(color)netColors[net]=color;else unread.push(net);
        evidence?.add("Net colour",color?"kept":"dropped",{file:name,object:net},color?undefined:"Waffle does not know this colour: "+text.trim());
      }
      const variants=[];
      for(const sec of data.split(/^(?=\[)/m)){
        if(!/^\[ProjectVariant\d+\]/i.test(sec))continue;
        let uniqueId="",description="",allowFabrication;
        const variations=new Map(),paramVars=new Map();
        const pvEntry=idx=>{let e=paramVars.get(idx);if(!e)paramVars.set(idx,e={designator:"",name:"",value:""});return e;};
        for(const rawLine of sec.split(/\r\n|\r|\n/)){
          const line=rawLine.replace(/\r$/,"").trim();
          const eq=line.indexOf("=");
          if(eq<=0)continue;
          const k=line.slice(0,eq).trim(),v=line.slice(eq+1);
          if(/^UniqueId$/i.test(k))uniqueId=v.trim();
          else if(/^Description$/i.test(k))description=v.trim();
          else if(/^AllowFabrication$/i.test(k))allowFabrication=/^(?:1|true)$/i.test(v.trim());
          else{
            const vm=/^Variation(\d+)$/i.exec(k);
            if(vm){
              const fields=Object.create(null);
              for(const part of v.split("|")){
                const pe=part.indexOf("=");
                if(pe<=0)continue;
                const fk=part.slice(0,pe).trim(),fv=part.slice(pe+1).trim();
                if(fk&&!/^(__proto__|constructor|prototype)$/.test(fk))fields[fk]=fv;
              }
              const getCI=target=>Object.entries(fields).find(([fk])=>fk.toLowerCase()===target)?.[1]||"";
              const altLibLink={};
              for(const [fk,fv] of Object.entries(fields))if(/^AltLibLink_/i.test(fk))altLibLink[fk]=fv;
              const rawKind=getCI("kind"),kindNum=rawKind!==""?Number(rawKind):0;
              variations.set(Number(vm[1]),{
                designator:getCI("designator"),
                uniqueId:getCI("uniqueid"),
                kind:Number.isInteger(kindNum)?kindNum:0,
                alternatePart:getCI("alternatepart"),
                ...(Object.keys(altLibLink).length?{altLibLink}:{})
              });
              continue;
            }
            const pvm=/^ParamVariation(\d+)$/i.exec(k);
            if(pvm){
              const entry=pvEntry(Number(pvm[1]));
              const pm=/^ParameterName=([^|]*)\|VariantValue=([\s\S]*)$/i.exec(v);
              if(pm){entry.name=pm[1].trim();entry.value=pm[2].trim();}
              else{
                for(const part of v.split("|")){
                  const pe=part.indexOf("=");
                  if(pe<=0)continue;
                  const fk=part.slice(0,pe).trim(),fv=part.slice(pe+1).trim();
                  if(/^ParameterName$/i.test(fk))entry.name=fv;
                  else if(/^VariantValue$/i.test(fk))entry.value=fv;
                }
              }
              continue;
            }
            const pdm=/^ParamDesignator(\d+)$/i.exec(k);
            if(pdm){pvEntry(Number(pdm[1])).designator=v.trim();continue;}
            const pum=/^ParamUniqueId(\d+)$/i.exec(k);
            if(pum){pvEntry(Number(pum[1])).uniqueId=v.trim();}
          }
        }
        const byIndex=m=>[...m.entries()].sort((a,b)=>a[0]-b[0]).map(([,e])=>e);
        variants.push({
          ...(uniqueId?{uniqueId}:{}),
          name:description||"Variant "+(variants.length+1),
          ...(allowFabrication!==undefined?{allowFabrication}:{}),
          variations:byIndex(variations),
          paramVariations:byIndex(paramVars).filter(p=>p.name)
        });
      }
      const {drill:drillPlots,profile:profilePlots}=globalThis.WafflePCB?.gerberPlots?.(data)||{};
      return {manifest:{name:name.replace(/\.[^.]+$/,""),paths,...(drillPlots?.length?{drillPlots}:{}),
        ...(profilePlots?.some(r=>r.options)?{profilePlots}:{}),...(modelPaths.length?{modelPaths}:{}),...(integratedLibraries.length?{integratedLibraries}:{}),...(Object.keys(parameters).length?{parameters}:{}),
        ...(variants.length?{variants}:{}),...(Object.keys(netColors).length?{netColors}:{})},documents:[],library:[],
        notes:unread.length?["Net colours not read, as Waffle does not know them · "+unread.join(", ")+"."]:[]};
    }
    function unpackIntLibStream(raw) {
      if (raw.length >= 8 && signature.every((n, i) => raw[i] === n)) return raw;
      const inflator = globalThis.WaffleZip?.inflateZlib;
      const isZlibAt = i => raw.length >= i + 6 && (raw[i] & 15) === 8 && (raw[i] >> 4) <= 7 && !((raw[i] * 256 + raw[i + 1]) % 31) && !(raw[i + 1] & 32);
      if (raw[0] === 2 && isZlibAt(1)) {
        if (!inflator) throw Error("Compressed IntLib streams need the ZIP reader.");
        return inflator(raw.subarray(1), 256 * 1048576, false, "IntLib stream");
      }
      if (raw[0] === 0 && raw.length >= 9) return raw.subarray(1);
      if (isZlibAt(0)) {
        if (!inflator) throw Error("Compressed IntLib streams need the ZIP reader.");
        return inflator(raw, 256 * 1048576, false, "IntLib stream");
      }
      return raw;
    }
    function readAltiumMember(memberName, memberBytes, memberExt) {
      const binary=signature.every((n,i)=>memberBytes[i]===n);
      const ascii=binary?null:new TextDecoder("windows-1252").decode(memberBytes);
      if(ascii!==null&&!/(?:^|\|)(?:HEADER|RECORD)=/im.test(ascii))throw Error("Unrecognised Altium file header.");
      const importer=memberExt.startsWith("sch")?WaffleSCH:WafflePCB;
      const parsed=importer.read(memberName,binary?streams(memberBytes,memberExt==="pcbdoc"||memberExt==="pcblib"):null,ascii,options);
      WaffleImportScrub.scrub(parsed,options.fidelity);
      if(!binary)for(const doc of parsed.documents)doc.sourceEncoding="ascii";
      if(binary && parsed.documents.length && globalThis.WaffleSourceFile){
        const digest=WaffleSourceFile.sha256(memberBytes);
        for(const doc of parsed.documents)doc.sourceSha256=digest;
      }
      return parsed;
    }
    if(ext==="intlib"){
      if(!signature.every((n,i)=>bytes[i]===n))throw Error("The Altium integrated library is not a compound file.");
      const container=streams(bytes,false);
      const digest=globalThis.WaffleSourceFile?.sha256?WaffleSourceFile.sha256(bytes):(options.sha256||null);
      const pairInputs=[],spiceStreams=[];
      for(const [path,raw] of container.entries()){
        if(/\.(schlib|pcblib)$/i.test(path)){
          const subExt=path.split(".").pop().toLowerCase();
          const parsed=readAltiumMember(path,unpackIntLibStream(raw),subExt);
          pairInputs.push({name:path,sha256:digest,library:parsed.library||[],sourceKind:"altium-intlib",sourceFile:name});
        }else if(/\.(mdl|ckt)$/i.test(path)){
          const unpacked=unpackIntLibStream(raw);
          const file=path.split("/").pop(),stem=file.replace(/\.[^.]+$/,"");
          spiceStreams.push({path,name:file,stem,kind:path.split(".").pop().toLowerCase(),text:new TextDecoder("windows-1252").decode(unpacked)});
        }
      }
      if(!pairInputs.length)throw Error("No supported SchLib or PcbLib entries were found inside the IntLib.");
      const paired=globalThis.WaffleLibraryImportAltium?.pair
        ? globalThis.WaffleLibraryImportAltium.pair(pairInputs,{existing:options.existing})
        : (()=>{const all=[];for(const f of pairInputs)for(const d of f.library){const copy=JSON.parse(JSON.stringify(d));copy.source={kind:"altium-intlib",file:name,...(digest?{sha256:digest}:{}),entry:String(d.name||"")};all.push(copy);}return {library:all,report:null};})();
      if(spiceStreams.length){
        const norm=s=>String(s||"").trim().toLowerCase();
        const usedSpice=new Set();
        for(const def of paired.library)for(const m of def.models||[]){
          const hit=spiceStreams.find(sp=>(m.dataFiles||[]).some(df=>norm(df.entity)===norm(sp.name)||norm(df.entity)===norm(sp.stem))||norm(m.name)===norm(sp.stem)||norm(m.name)===norm(sp.name));
          if(hit){m.text=hit.text;m.stream=hit.path;usedSpice.add(hit);}
        }
        if(paired.report)paired.report.spiceModels=spiceStreams.length;
      }
      const notes=[...(paired.report?.notes||[])];
      if(spiceStreams.length)notes.push(`Captured ${spiceStreams.length} embedded SPICE model stream${spiceStreams.length===1?"":"s"} (.mdl/.ckt).`);
      if(!paired.library.length&&!paired.report?.skipped)throw Error("No supported documents or library entries were found.");
      return {documents:[],library:paired.library,notes,...(paired.report?{pairing:paired.report}:{}),...(spiceStreams.length?{spiceModels:spiceStreams}:{})};
    }
    if(!["schdoc","pcbdoc","schlib","pcblib"].includes(ext))throw Error("Choose a Waffle project, SchDoc, PcbDoc, SchLib, PcbLib or IntLib.");
    const parsed=readAltiumMember(name,bytes,ext);
    if(!parsed.documents.length&&!parsed.library.length)throw Error("No supported documents or library entries were found.");
    return parsed;
  }
  // Only exact, unambiguous names from the user's selected project members can supply model bytes.
  const modelOwners = parsed => [...(parsed.documents || []), ...(parsed.library || []).map(d => d.footprint).filter(fp => fp?.bodyModels)];
  function* modelLinks(all, designs, files, pathOf = f => f.name) {
    const clean = path => {
      const s = String(path || "").replace(/\\/g, "/").normalize("NFC").toLowerCase();
      if (!s || s.length > 1024 || /[:\x00-\x1f\x7f]|^\//.test(s) || s.split("/").includes("..")) return "";
      return s.split("/").filter(p => p && p !== ".").join("/");
    };
    const choices = new Map();
    for (const f of files) {
      const key = clean(pathOf(f));
      if (key && /\.(stp|step)$/.test(key)) choices.set(key, choices.has(key) ? null : f);
    }
    for (const [index, parsed] of all.entries()) for (const d of modelOwners(parsed)) {
      const dir = clean(pathOf(designs[index])).split("/").slice(0, -1).join("/");
      for (const asset of d.bodyModels || []) {
        const path = clean(asset.file);
        if (asset.zlib || asset.stepText || asset.assetId || !path) continue;
        const local = dir ? dir + "/" + path : path;
        const keys = [...new Set([local, path])].filter(k => choices.has(k));
        if (keys.length === 1 && choices.get(keys[0])) yield {asset, f: choices.get(keys[0]), parsed};
      }
    }
  }
  function modelNotes(parsed, count) {
    let unresolved = 0;
    for (const doc of modelOwners(parsed)) {
      const supplied = new Map();
      for (const a of doc.bodyModels || []) {
        if (a.stepText && supplied.has(a.stepText)) { a.assetId = supplied.get(a.stepText); delete a.stepText; }
        else if (a.stepText) supplied.set(a.stepText, a.id);
        else if (!a.zlib && !a.assetId) unresolved++;
      }
    }
    const update = notes => notes.filter(n => !/^\d+ STEP body reference(?:\(s\)|s)? needs? a matching project model\.$/.test(n))
      .concat(count + (count === 1 ? " supplied STEP model linked." : " supplied STEP models linked."), ...(unresolved ? [unresolved + (unresolved === 1 ? " STEP model unresolved." : " STEP models unresolved.")] : []));
    parsed.notes = update(parsed.notes);
    for (const d of parsed.documents || []) if (d.bodyModels) d.notes = update(d.notes);
  }
  return {read,streams,modelLinks,modelNotes};
})();
