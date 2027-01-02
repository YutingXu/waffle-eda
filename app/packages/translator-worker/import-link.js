"use strict";
if(!globalThis.WaffleMultichannel&&typeof require==="function")require("../schematic-authoring/multichannel.js");
globalThis.WaffleImportLink=(()=>{
  const A=Waffle;
  const key=s=>String(s||"").trim().toUpperCase();
  const base=n=>String(n||"").split(/[\\/]/).pop().trim().toUpperCase();
  function placeholder(kind,name){
    const d=A.sheet(kind,name);
    d.importPlaceholder={name:d.name,grid:d.grid};
    return d;
  }
  function compatible(sd,bd){
    if(!sd?.symbol||!bd?.footprint)return false;
    const wanted=key(sd.footprintName||sd.footprint?.name),got=key(bd.footprint.name);
    // A named mismatch cannot be overridden by coincidentally matching
    // pin numbers. A missing name requires equal sets of numbered terminals.
    if(wanted && wanted!==got)return false;
    const logical=new Set(sd.symbol.pins.map(p=>p.number).filter(Boolean));
    const physical=new Set(bd.footprint.pads.map(p=>p.number).filter(Boolean));
    if(wanted)return [...logical].every(n=>physical.has(n));
    return logical.size>0 && logical.size===physical.size && [...logical].every(n=>physical.has(n));
  }
  // The Altium project's [Design] section owns this setting. A standalone sheet
  // has no project-wide scope to contribute to an existing project.
  // The file that names a project without a manifest: a file matching a top-level document's sourceName,
  // else the first non-companion file, else the first file.
  const COMPANION_EXT = /\.(?:lst|kicad_dru)$/i;
  function namingFile(documents, files) {
    const norm = s => String(s || "").replace(/\\/g, "/").trim().toUpperCase();
    const below = new Set();
    for (const d of documents) for (const i of d.items || []) if (i.kind === "sheetsymbol") below.add(i.sheet);
    const topExact = new Set(), topNorm = new Set(), topBase = new Set(), belowNorm = new Set();
    for (const d of documents) {
      const src = d.sourceName;
      if (!src) continue;
      const ns = norm(src);
      if (below.has(d.id)) {
        if (ns) belowNorm.add(ns);
      } else {
        topExact.add(src);
        if (ns) topNorm.add(ns);
        const bs = base(src);
        if (bs) topBase.add(bs);
      }
    }
    let byNorm, byBase, byKind;
    for (const f of files) {
      const p = f.path || f.name;
      if (p && topExact.has(p)) return f;
      const nf = !byNorm || !byBase ? norm(p) : "";
      if (!byNorm && nf && topNorm.has(nf)) byNorm = f;
      if (!byBase) {
        const bn = base(f.name);
        if (bn && !belowNorm.has(nf) && topBase.has(bn)) byBase = f;
      }
      if (!byKind && f.name && !COMPANION_EXT.test(f.name)) byKind = f;
    }
    return byNorm || byBase || byKind || files[0];
  }
  function manifestScope(parsed, bytes, record) {
    if (!parsed?.manifest || !bytes || parsed.manifest.netScope) return parsed;
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
    let design = false;
    for (const line of new TextDecoder(encoding).decode(bytes).split(/\r\n|\r|\n/)) {
      const text = line.trim();
      if (text.startsWith("[")) design = /^\[Design\]$/i.test(text);
      else if (design) {
        const m = /^HierarchyMode\s*=\s*(\d+)$/i.exec(text);
        if (!m) continue;
        const mode = Number(m[1]), scope = ["automatic", "flat", "hierarchical", "global", "strict-hierarchical"][mode];
        const reason = !scope ? "Unknown Altium net identifier scope. Waffle uses Global connections." : undefined;
        if (scope) parsed.manifest.netScope = scope;
        if (reason) parsed.notes.push(reason);
        record?.(scope ? "kept" : "dropped", reason);
        break;
      }
    }
    return parsed;
  }
  // Altium's net names do not tell letter case, Waffle's do. A name that the project's Altium sheets spell in
  // more than one way gets one spelling on the sheets this import read: that of the sheets it leaves alone, else
  // the board's, else that of a hidden pin, else the first. Where the board, or the sheets it leaves alone, have
  // two spellings as two nets, all stay as they are. The item keeps what its file says in schSource.spelling, so
  // an edited copy of the file keeps it too (source-copy.js sourceItemProjection); a hidden pin keeps its name.
  function joinSpellings(project,incoming){
    const SO=globalThis.WaffleSchObjects,sheets=project.documents.filter(d=>d.kind==="schematic"&&/\.schdoc$/i.test(d.sourceName||""));
    if(!SO||!sheets.some(d=>incoming.has(d.id)))return [];
    const defs=new Map(project.library.map(d=>[d.id,d])),spelled=new Map(),still=new Map(),board=new Map(),hidden=new Map();
    const add=(map,name)=>{const k=name.toUpperCase();if(!name)return;if(!map.has(k))map.set(k,new Set());map.get(k).add(name);};
    const names=i=>[...(typeof i.text==="string"&&["netlabel","power","port","offsheet"].includes(i.kind)?[[i,"text"]]:[]),
      ...(["sheetsymbol","harnessconnector"].includes(i.kind)?(i.entries||[]).map(e=>[e,"name"]):[])];
    const pins=d=>d.items.flatMap(i=>i.kind==="part"?(defs.get(i.def)?.symbol?.pins||[]).filter(p=>A.implicitPowerNet(p)):[]);
    const kept=new Set(project.documents.filter(d=>!incoming.has(d.id)).flatMap(pins));
    for(const d of sheets){
      const fixed=!incoming.has(d.id);
      for(const p of pins(d)){add(spelled,A.implicitPowerNet(p));add(kept.has(p)?still:hidden,A.implicitPowerNet(p));}
      for(const i of d.items)for(const [o,k] of names(i))for(const m of SO.busMembers(o[k])){add(spelled,m);if(fixed)add(still,m);}
    }
    const mixed=new Set([...spelled].filter(([,s])=>s.size>1).map(([k])=>k));
    if(!mixed.size)return [];
    const onBoard=n=>{if(n&&mixed.has(String(n).toUpperCase()))add(board,String(n));};
    for(const d of project.documents)if(d.kind==="pcb"&&/\.pcbdoc$/i.test(d.sourceName||""))for(const i of d.items){onBoard(i.net);for(const n of Object.values(i.pinNets||{}))onBoard(n);}
    const chosen=new Map(),apart=[];
    for(const k of mixed)if(board.get(k)?.size>1||still.get(k)?.size>1)apart.push([...spelled.get(k)].join(", "));
      else chosen.set(k,[...(still.get(k)||board.get(k)||hidden.get(k)||spelled.get(k))][0]);
    const one=n=>chosen.get(n.toUpperCase())??n;
    const whole=name=>{
      if(!SO.isBus(name))return one(name);
      // A bus takes the prefix that all its members have.
      const m=/^(.*?)(\[.*)$/.exec(name),list=SO.busMembers(name),now=list.map(one),prefix=m&&now[0]?.slice(0,m[1].length);
      return m&&prefix+m[2]!==name&&SO.busMembers(prefix+m[2]).join()===now.join()?prefix+m[2]:name;
    };
    for(const d of sheets)if(incoming.has(d.id)){
      for(const p of pins(d)){const net=A.implicitPowerNet(p);if(!kept.has(p)&&one(net)!==net)p.connectTo=one(net);}
      for(const i of d.items)for(const [o,k] of names(i)){
        const name=o[k],next=whole(name);
        if(next===name)continue;
        o[k]=next;
        if(i.schSource)i.schSource={...i.schSource,spelling:{...i.schSource.spelling,[name]:next}};
      }
    }
    // Sheets left alone keep their spelling, so the new ones follow them even where the board has another.
    const against=[...chosen].filter(([k,n])=>board.has(k)&&!board.get(k).has(n));
    const say=(text,list)=>list.length?[text+" · "+list.sort().slice(0,20).join("; ")+(list.length>20?"; and "+(list.length-20)+" more":"")+"."]:[];
    return [...say("Altium joins net names that differ only in letter case, so each has one spelling here",[...chosen].map(([k,n])=>[...spelled.get(k)].join(", ")+" → "+n)),
      ...say("Sheets already in the project keep their spelling of these net names, which is not the board's",against.map(([k,n])=>n+" (board: "+[...board.get(k)][0]+")")),
      ...say("Net names that differ only in letter case stay apart, as the board or a sheet already in the project has them as separate nets",apart)];
  }
  // The colours of nets that the Altium project gives (netColors) join the project's own, which stay. Altium's names may
  // differ in letter case from those of the nets here; one that has no net yet waits for its sheet.
  function colourNets(project,netColors){
    const own=project.netColors||{};
    if(!Object.keys({...netColors,...own}).length)return;
    const names=new Map();
    if(project.documents.some(d=>d.kind==="schematic"&&/\.schdoc$/i.test(d.sourceName||"")))
      for(const {name} of globalThis.WaffleHierarchy.compile(project).nets){const k=name.toUpperCase();names.set(k,[...names.get(k)||[],name]);}
    const named=map=>Object.entries(map).flatMap(([n,c])=>(names.get(n.toUpperCase())||[n]).map(name=>[name,c]));
    const waiting=Object.fromEntries(Object.entries(own).filter(([n])=>!names.get(n.toUpperCase())?.includes(n)));
    project.netColors=Object.fromEntries([...named(netColors),...named(waiting),...Object.entries(own).filter(([n])=>!Object.hasOwn(waiting,n))]);
  }
  // The sheet files that an Altium sheet symbol opens: it may name the file without its extension.
  const childFiles=file=>{const name=base(file);return name?[name,name+".SCHDOC"]:[];};
  // Whether a sheet symbol is linked to the sheet that its own file name opens, as an import links it.
  const opensChild=(project,symbol)=>childFiles(symbol.file).includes(base(project?.documents.find(d=>d.id===symbol.sheet)?.sourceName));
  const altiumIds=()=>{
    // @ts-ignore: CommonJS (tests, tools); the browser/worker loads it first
    if(!globalThis.WaffleAltiumIds&&typeof require==="function")require("../../shared/parsers/altium-ids.js");
    return globalThis.WaffleAltiumIds;
  };
  // A sheet made as a copy of another has parts with the same ids, and so the same links. Each of them gets a link of its
  // own here. The gates of one component have one designator and may share an id.
  function separateParts(project,incoming){
    const held=new Map(),unit=i=>A.unitOf(i)||i.schPaint?.designatorUnit||1;
    const list=project.documents.filter(d=>d.kind==="schematic").flatMap(doc=>doc.items.filter(i=>i.kind==="part"&&i.link).map(part=>({part,name:base(doc.sourceName),fresh:incoming.has(doc.id)})));
    // Sheets already in the project keep their links, and the order in which files were read changes nothing.
    list.sort((a,b)=>a.fresh-b.fresh||(a.name<b.name?-1:+(a.name>b.name)));
    for(const {part,name,fresh} of list){
      const id=part.link,same=o=>key(o.ref)===key(part.ref)&&unit(o)!==unit(part);
      if(fresh&&id===part.altiumSourceId)for(let n=1;held.has(part.link)&&!held.get(part.link).some(same);n++)part.link="au-"+altiumIds().hash([id,name,n].join("\0"));
      if(!held.has(part.link))held.set(part.link,[]);
      held.get(part.link).push(part);
    }
  }
  // The Altium parts by their id. The id alone does not tell several(): those of sheets that are used more than once, and
  // those of sheets that share part ids. Altium names a part by its path: the ids of the sheet symbols above it, then its
  // own. find() gives the part that a path is for, by its designator where the path does not say it (Repeat() channels,
  // files without the symbols' ids).
  function placements(project,all=globalThis.WaffleHierarchy?.instances(project).instances||[]){
    const H=globalThis.WaffleHierarchy,parts=new Map(),get=id=>parts.get(id)||[];
    for(const inst of all)for(const part of inst.doc.items)if(part.kind==="part"&&part.altiumSourceId){
      if(!parts.has(part.altiumSourceId))parts.set(part.altiumSourceId,[]);
      parts.get(part.altiumSourceId).push({part,inst,link:globalThis.WaffleMultichannel.chLink(part.link,inst)});
    }
    const links=list=>new Set(list.map(p=>p.link)).size,only=list=>links(list)===1&&list[0],above=i=>i.parent?above(i.parent)+String(i.symbol.altiumSourcePath||"\\").toUpperCase():"";
    return {
      get,several:id=>links(get(id))>1||!!get(id)[0]?.inst.suffix,
      find(id,path,ref){
        const list=get(id),sheet=String(path||"").trim().toUpperCase().replace(/\\[^\\]*$/,""),there=list.filter(p=>sheet&&above(p.inst)===sheet);
        return only(there)||only((there.length?there:list).filter(p=>key(H.refIn(p.inst,p.part))===key(ref)))||null;
      }
    };
  }
  // A part that has its own id as its link is as it was imported.
  function linkPlacements(project,warn){
    const places=placements(project);
    let linked=0;
    for(const d of project.documents)if(d.kind==="pcb")for(const item of d.items){
      const id=item.altiumSourceId;
      if(item.kind!=="part"||!id||item.link!==id||!places.several(id))continue;
      const at=places.find(id,item.altiumSourcePath,item.ref);
      if(!at){warn("Parts of a sheet that is used more than once, or that shares part ids with another sheet, without a place on it; link them in Update PCB",item.ref);continue;}
      item.link=at.link;linked++;
      if(at.inst.channelScope){item.sourceLink=at.part.link;item.channel=at.inst.channelScope;}
    }
    return linked;
  }
  // The designators of a board's Altium parts that are linked to another schematic part, or to another channel, than the
  // file says.
  function relinked(project,board){
    const places=placements(project);
    return board.items.filter(i=>i.kind==="part"&&i.altiumSourceId&&i.link!==i.altiumSourceId&&places.get(i.altiumSourceId).length).filter(i=>{
      const at=places.find(i.altiumSourceId,i.altiumSourcePath,i.ref);
      return at?at.link!==i.link||(at.inst.channelScope||"")!==(i.channel||""):!places.get(i.altiumSourceId).some(p=>p.link===i.link);
    }).map(i=>i.ref);
  }
  function reconcile(project,importedDocs,netScope = "",netColors = {}){
    const incoming=new Set(importedDocs.map(d=>typeof d==="string"?d:d.id));
    if(!incoming.size)return {linked:0,removed:[],notes:[]};
    const arrivedKinds=new Set(project.documents.filter(d=>incoming.has(d.id)&&!A.pristineImportPlaceholder(d)).map(d=>d.kind));
    const removed=project.documents.filter(d=>!incoming.has(d.id)&&arrivedKinds.has(d.kind)&&A.pristineImportPlaceholder(d)).map(d=>d.id);
    if(removed.length){const ids=new Set(removed);project.documents=project.documents.filter(d=>!ids.has(d.id));}
    // Imported boards' rules (doc.rules) join the project rule book, and the source tool's net identifier
    // scope hint (doc.netScope; KiCad: hierarchical, so local labels stay on their sheet) becomes its rule
    // when the project has none; any "global" hint (KiCad bus groups) keeps the default (project-rules.js absorb).
    const docs=project.documents.filter(d=>incoming.has(d.id)),needsRules=!!(netScope||docs.some(d=>d.rules!=null||typeof d.netScope==="string"&&d.netScope&&d.netScope!=="global"));
    // @ts-ignore: CommonJS (tests, tools); the browser loads it first (lazy.js)
    if(!globalThis.WaffleProjectRules&&typeof require==="function"&&needsRules)require("../drc/rules.js");
    const P=globalThis.WaffleProjectRules,PS=globalThis.WafflePCBPours;
    function adoptRules(){
      if(P){
        P.absorb(project,docs);
        if(netScope) {
          // Retain both the source declaration and the imported electrical behavior.
          // A later manual edit must not reinterpret a source project under Automatic.
          // Skip materialising a project rule book solely for Global when no rules exist yet,
          // because Global is already the implicit scope (matching project-rules.js absorb).
          for(const d of docs)d.netScope=netScope;
          if(project.rules!=null||netScope!=="global")
            P.setNetScope(project,globalThis.WaffleHierarchy.effectiveScope(project,netScope),{kind:"import",tool:"Altium"});
        }
      }else if(needsRules)throw Error("Design rules are not loaded.");
      globalThis.WaffleSignals?.attach(project);
    }
    // A board's imported pour artwork is signed over the rules it reads, and these are now the project's.
    if(PS)PS.keepSigned(docs,project.library,adoptRules);else adoptRules();
    // Imported sheet symbols name their child by file; link them to the first sheet of that name. Between two sheets
    // of a KiCad import the reader has already decided, by folder (import-kicad.js linkSheets), and a KiCad sheet
    // joins another import only by a name that one sheet has, one of this import before others.
    const kicad=d=>/\.kicad_sch$/i.test(d.sourceName||""),twice=new Set();
    for(const doc of project.documents)if(doc.kind==="schematic")for(const s of doc.items)
      if(s.kind==="sheetsymbol"&&!s.sheet&&s.file){
        const wanted=kicad(doc)?[base(s.file)]:childFiles(s.file);
        const named=project.documents.filter(d=>d.kind==="schematic"&&d.id!==doc.id&&wanted.includes(base(d.sourceName))&&!(incoming.has(doc.id)&&incoming.has(d.id)&&kicad(doc)&&kicad(d)));
        const fresh=named.filter(d=>incoming.has(d.id)),found=!kicad(doc)?named:fresh.length?fresh:named;
        if(!found.length||kicad(doc)&&found.length>1)continue;
        s.sheet=found[0].id;
        if(found.length>1)twice.add(found[0].sourceName);
      }
    const spellings=joinSpellings(project,incoming);
    colourNets(project,netColors);
    const defs=new Map(project.library.map(d=>[d.id,d])),groups=new Map(),used=new Map(),messages=new Map();
    const warn=(why,ref)=>{if(!messages.has(why))messages.set(why,new Set());messages.get(why).add(ref);};
    separateParts(project,incoming);
    let linked=linkPlacements(project,warn);
    for(const name of twice)warn("Several sheets have the file name of a child sheet; its sheet symbols open the first",name);
    for(const doc of project.documents){
      const altium=doc.kind==="pcb"?/\.pcbdoc$/i.test(doc.sourceName||""):/\.schdoc$/i.test(doc.sourceName||"");
      for(const item of doc.items){
        if(item.kind!=="part")continue;
        if(item.link)used.set(item.link,(used.get(item.link)||0)+1);
        const ref=key(item.ref);
        if(!ref||/[?*=]/.test(ref))continue;
        if(!groups.has(ref))groups.set(ref,{schematic:[],pcb:[]});
        groups.get(ref)[doc.kind].push({item,doc,altium,recent:incoming.has(doc.id)});
      }
    }
    const isMultiUnit=list=>{
      if(list.length<=1)return false;
      const units=new Set();let fp=null,explicit=true;
      for(const e of list){
        const def=defs.get(e.item.def),count=A.unitCount?.(def)||(def?.symbol?.parts>1?def.symbol.parts:0);
        const du=e.item.schPaint?.designatorUnit;
        const u=A.unitOf?.(e.item)||e.item.unit||e.item.part||(Number.isInteger(du)&&du>=1?du:count>1?1:0);
        const f=key(def?.footprintName||def?.footprint?.name);
        if(fp===null)fp=f;else if(f&&fp&&f!==fp)return false;
        if(!(u>=1)||units.has(u))explicit=false; else units.add(u);
      }
      if(explicit)return list.every(e=>e.item.def===list[0].item.def)||list.every(e=>e.altium===list[0].altium);
      // Altium multi-part SchDoc gates read without textPlacement===2 lack designatorUnit: recognize distinct gates by same symbol name and pairwise-disjoint pins.
      if(!list.every(e=>e.altium&&e.doc.schDrawing?.textPlacement!==2))return false;
      const symName=key(defs.get(list[0].item.def)?.name),seenPins=new Set();
      if(!symName)return false;
      for(const e of list){
        const def=defs.get(e.item.def),pins=(def?.symbol?.pins||[]).map(p=>p.number).filter(Boolean);
        if(key(def?.name)!==symName||!pins.length||pins.some(n=>seenPins.has(n)))return false;
        for(const n of pins)seenPins.add(n);
      }
      return true;
    };
    const compatibleMulti=(schEntries,bd)=>{
      if(schEntries.length===1)return compatible(defs.get(schEntries[0].item.def),bd);
      if(!bd?.footprint)return false;
      const got=key(bd.footprint.name),physical=new Set(bd.footprint.pads.map(p=>p.number).filter(Boolean)),logical=new Set();
      let wanted="";
      for(const e of schEntries){
        const sd=defs.get(e.item.def);if(!sd?.symbol)return false;
        const w=key(sd.footprintName||sd.footprint?.name);
        if(w&&w!==got)return false;
        if(w)wanted=w;
        for(const p of sd.symbol.pins)if(p.number)logical.add(p.number);
      }
      if(wanted)return [...logical].every(n=>physical.has(n));
      return logical.size>0&&logical.size===physical.size&&[...logical].every(n=>physical.has(n));
    };
    for(const [ref,g] of groups){
      if(!g.schematic.length||!g.pcb.length||![...g.schematic,...g.pcb].some(e=>e.recent))continue;
      // Manually authored and non-Altium documents (KiCad, Eagle, EasyEDA) link their own parts;
      // never emit Altium-only link diagnostics for them.
      if(!g.schematic.some(e=>e.altium)||!g.pcb.some(e=>e.altium))continue;
      const multi=g.schematic.length>1&&isMultiUnit(g.schematic);
      if((g.schematic.length!==1&&!multi)||g.pcb.length!==1){warn("Ambiguous designators across sheets or boards",ref);continue;}
      const [b]=g.pcb,sch=g.schematic;
      if(b.item.link && sch.every(s=>s.item.link===globalThis.WaffleMultichannel.baseLink(b.item.link)))continue;
      if(!b.altium||!sch.every(s=>s.altium))continue;
      const sIds=new Set(sch.map(s=>s.item.altiumSourceId).filter(Boolean));
      if(b.item.altiumSourceId&&sIds.size&&!sIds.has(b.item.altiumSourceId)){
        warn("Different source component IDs; review in Update PCB",ref);continue;
      }
      const groupLinks=new Map();
      for(const e of [...sch,b])if(e.item.link)groupLinks.set(e.item.link,(groupLinks.get(e.item.link)||0)+1);
      if([...groupLinks].some(([l,n])=>(used.get(l)||0)>n)){warn("Existing component links retained",ref);continue;}
      const sProjs=new Set(sch.map(s=>key(s.doc.sourceProject)).filter(Boolean));
      if(sProjs.size>1||(b.doc.sourceProject&&sProjs.size&&!sProjs.has(key(b.doc.sourceProject)))){
        warn("Different source projects",ref);continue;
      }
      if(!compatibleMulti(sch,defs.get(b.item.def))){warn("Incompatible or unverified footprint mappings",ref);continue;}
      const matchedSch=(b.item.altiumSourceId&&sch.find(s=>s.item.altiumSourceId===b.item.altiumSourceId))||sch.find(s=>s.item.link);
      const schRecent=sch.some(s=>s.recent);
      const existing=b.recent&&!schRecent?(matchedSch||sch[0]).item:!b.recent&&schRecent?b.item:(matchedSch||sch[0]).item;
      const link=existing.link||matchedSch?.item.link||b.item.link||A.id();
      for(const s of sch)s.item.link=link;
      b.item.link=link;used.set(link,sch.length+1);linked++;
    }
    const notes=[...messages].map(([reason,refs])=>reason+" · "+[...refs].sort((a,b)=>a.localeCompare(b,"en",{numeric:true})).join(", ")+".");
    notes.push(...spellings);
    return {linked,removed,notes};
  }
  // The same for documents whose source names and ids are in the provenance of their imports, as a project in the editor
  // has them. They are on the documents only while the links are made.
  const SOURCE={document:["sourceName","sourceProject"],item:["altiumSourceId","altiumSourcePath","schSource"]};
  function reconcileStored(project,importedDocs,groups){
    const owners=new Map(project.documents.flatMap(d=>[["document/"+d.id,d],...d.items.map(i=>["item/"+i.id,i])])),lent=[];
    for(const {type,id,values} of groups.flatMap(g=>g?.fields||[])){
      const owner=owners.get(type+"/"+id);
      for(const k of owner&&SOURCE[type]||[])if(Object.hasOwn(values,k)&&!Object.hasOwn(owner,k)){owner[k]=values[k];lent.push({owner,k,values});}
    }
    try{return reconcile(project,importedDocs);}
    finally{for(const {owner,k,values} of lent){if(values[k]!==owner[k])values[k]=owner[k];delete owner[k];}}
  }
  // Altium's "Generate Component Classes" (project options) makes one component class per schematic sheet:
  // the same class component-classes.js generates from the linked schematic (list(), source "sheet"). After
  // linking, a stored copy with exactly those members is removed, so the generated class stays current.
  // boards: the boards this import read (never a board the project already had). It reads only the documents,
  // so it gives the same result whichever realm read them (translator-adapters.js, import-worker-client.js
  // assemble). -> [{board, note}] for the boards that lost a stored copy.
  // Altium's automatic classes follow placement, so none of them is a per-sheet class.
  const AUTOMATIC_CLASSES=new Set(["Top Side Components","Bottom Side Components","Inside Board Components","Outside Board Components"]);
  function settleComponentClasses(project,boards=project?.documents){
    const out=[];
    for(const board of boards||[]){
      const store=board?.kind==="pcb"&&board.componentClasses;
      if(!store||typeof store!=="object")continue;
      const sheets=new Set(project.documents.filter(d=>d.kind==="schematic").map(d=>d.name));
      const names=Object.keys(store).filter(n=>sheets.has(n)&&!AUTOMATIC_CLASSES.has(n));
      if(!names.length)continue;
      const sheetOf=new Map(),bySheet=new Map();
      for(const d of project.documents)if(d.kind==="schematic")for(const p of d.items)
        if(p.kind==="part"&&typeof p.link==="string"&&!sheetOf.has(p.link))sheetOf.set(p.link,d.name);
      for(const p of board.items)if(p.kind==="part"&&typeof p.ref==="string"&&p.ref&&typeof p.link==="string"){
        const sheet=sheetOf.get(p.link.split("@")[0]);
        if(sheet){if(!bySheet.has(sheet))bySheet.set(sheet,new Set());bySheet.get(sheet).add(p.ref);}
      }
      let removed=0;
      for(const name of names){
        const members=store[name],generated=bySheet.get(name);
        if(Array.isArray(members)&&generated&&generated.size===members.length&&members.every(r=>generated.has(r))){delete store[name];removed++;}
      }
      if(!Object.keys(store).length)delete board.componentClasses;
      if(removed)out.push({board,note:removed+" of the component classes "+(removed===1?"equals":"equal")+" the class Waffle generates from the schematic sheet of the same name, "+
        "so Waffle keeps "+(removed===1?"that generated class":"those generated classes")+" instead of a stored copy. "+
        (Object.keys(board.componentClasses||{}).length)+" component class"+(Object.keys(board.componentClasses||{}).length===1?" is":"es are")+" stored."});
    }
    return out;
  }
  const VARIANT_LIMIT={variants:64,name:80,parts:100000,params:200,key:300,text:1000};
  const UNSAFE_PARAM_KEY=/^(?:__proto__|constructor|prototype)$/;
  const cleanVariantText=(v,max)=>String(v??"").replace(/[\x00-\x1f\x7f]/g," ").replace(/\s+/g," ").trim().slice(0,max);
  const cleanParamKey=k=>{
    const s=String(k??"").replace(/[\x00-\x1f\x7f]/g,"").trim();
    return s&&s.length<=VARIANT_LIMIT.name&&!UNSAFE_PARAM_KEY.test(s)?s:"";
  };
  const cleanParamVal=v=>String(v??"").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,"").slice(0,VARIANT_LIMIT.text);
  function variantIndex(project){
    const Ids=altiumIds(),defs=new Map((project.library||[]).map(d=>[d.id,d]));
    const bySourceId=new Map(),byRef=new Map(),itemsByKey=new Map(),baseParamsCache=new Map();
    const refer=(ref,rec)=>{if(!ref)return;if(!byRef.has(ref))byRef.set(ref,[]);byRef.get(ref).push(rec);};
    for(const doc of project.documents||[]){
      for(const item of doc.items||[]){
        if(item.kind!=="part")continue;
        const k=item.link||item.id;
        if(!k||String(k).length>VARIANT_LIMIT.key)continue;
        const refKey=key(item.ref),rec={item,doc,key:k,refKey};
        if(!itemsByKey.has(k))itemsByKey.set(k,[]);
        itemsByKey.get(k).push(rec);
        if(item.altiumSourceId){
          if(!bySourceId.has(item.altiumSourceId))bySourceId.set(item.altiumSourceId,[]);
          bySourceId.get(item.altiumSourceId).push(rec);
        }
        // A part with a reference for each placement of its sheet (instanceRefs) is named by those.
        if(!item.instanceRefs)refer(refKey,rec);
      }
    }
    const instances=globalThis.WaffleHierarchy?.instances(project).instances||[];
    for(const inst of instances)for(const item of inst.doc.items)if(item.kind==="part"&&(item.instanceRefs||inst.suffix)){
      const refKey=key(globalThis.WaffleHierarchy.refIn(inst,item)),k=(item.link||item.id)+"@"+inst.id;
      if(k.length<=VARIANT_LIMIT.key)refer(refKey,{item,doc:inst.doc,key:k,refKey});
    }
    const places=placements(project,instances);
    const matchKeys=(uniqueId,designator)=>{
      const refKey=key(designator);
      const sid=uniqueId&&Ids?.sourceLink?Ids.sourceLink(uniqueId):"",at=places.several(sid)&&places.find(sid,uniqueId,designator);
      if(at&&at.link.length<=VARIANT_LIMIT.key)return [at.link];
      let hits=sid?bySourceId.get(sid)||[]:[];
      if(hits.length){
        const distinct=new Set(hits.map(h=>h.key));
        if(distinct.size>1&&refKey){
          const narrowed=hits.filter(h=>h.refKey===refKey);
          hits=narrowed.length?narrowed:[];
        }
      }
      if(!hits.length&&refKey)hits=byRef.get(refKey)||[];
      return [...new Set(hits.map(h=>h.key))];
    };
    const baseParamsOf=k=>{
      if(baseParamsCache.has(k))return baseParamsCache.get(k);
      const recs=itemsByKey.get(k)||[];
      const ordered=[...recs.filter(r=>r.doc.kind==="schematic"),...recs.filter(r=>r.doc.kind!=="schematic")];
      const out=new Map();
      for(const r of ordered.slice().reverse()){
        const def=defs.get(r.item.def);
        for(const src of [def?.parameters,r.item.parameters]){
          if(src&&typeof src==="object")for(const [pk,pv] of Object.entries(src)){
            const ck=cleanParamKey(pk);
            if(ck&&pv!=null&&typeof pv!=="object")out.set(ck.toLowerCase(),cleanParamVal(pv));
          }
        }
      }
      baseParamsCache.set(k,out);
      return out;
    };
    return {matchKeys,baseParamsOf};
  }
  function applyVariants(project,manifest,fidelity,fileName,index){
    if(!project||!Array.isArray(manifest?.variants)||!manifest.variants.length)return {variants:0,matched:0,unmatched:0,notes:[]};
    const {matchKeys,baseParamsOf}=index||variantIndex(project);
    const existing=Array.isArray(project.variants)?project.variants.slice(0,VARIANT_LIMIT.variants):[];
    const merged=[...existing];
    const usedIds=new Set(existing.map(v=>v?.id).filter(Boolean));
    const usedNames=new Set(existing.map(v=>cleanVariantText(v?.name,VARIANT_LIMIT.name).toUpperCase()).filter(Boolean));
    const uniqueName=raw=>{
      const base=cleanVariantText(raw,VARIANT_LIMIT.name)||"Variant";
      let name=base,n=1;
      while(usedNames.has(name.toUpperCase())){
        const suffix=" "+(++n);
        name=(base.slice(0,Math.max(1,VARIANT_LIMIT.name-suffix.length)).trimEnd()||"Variant")+suffix;
      }
      usedNames.add(name.toUpperCase());
      return name;
    };
    const nextId=()=>{let id=A.id();while(usedIds.has(id))id=A.id();usedIds.add(id);return id;};
    const notes=[],srcFile=fileName||(manifest.name?manifest.name+".PrjPcb":"Project.PrjPcb");
    let added=0,matched=0,unmatchedTotal=0;
    for(const sv of manifest.variants){
      if(!sv||typeof sv!=="object")continue;
      if(merged.length>=VARIANT_LIMIT.variants){
        const note="Only the first "+VARIANT_LIMIT.variants+" assembly variants were imported.";
        notes.push(note);
        fidelity?.add("Assembly variant","dropped",{file:srcFile,object:cleanVariantText(sv.name,VARIANT_LIMIT.name)||"Variant"},note);
        continue;
      }
      const name=uniqueName(sv.name||"Variant "+(merged.length+1));
      const variationByKey=new Map(),paramVarsByKey=new Map(),varByDesig=new Map();
      const unmatched=[],unmatchedSet=new Set();
      const noteUnmatched=label=>{
        const text=String(label||"").trim()||"Component";
        if(!unmatchedSet.has(text)){unmatchedSet.add(text);unmatched.push(text);}
        unmatchedTotal++;
      };
      for(const v of sv.variations||[]){
        const desigKey=key(v?.designator);
        if(desigKey&&!varByDesig.has(desigKey))varByDesig.set(desigKey,v);
        const keys=matchKeys(v?.uniqueId,v?.designator);
        if(!keys.length){noteUnmatched(v?.designator||v?.uniqueId);continue;}
        matched++;
        for(const k of keys)variationByKey.set(k,v);
      }
      for(const pv of sv.paramVariations||[]){
        if(!pv?.name)continue;
        const uid=pv.uniqueId||varByDesig.get(key(pv.designator))?.uniqueId;
        const keys=matchKeys(uid,pv.designator);
        if(!keys.length){noteUnmatched(pv.designator||pv.uniqueId||pv.name);continue;}
        matched++;
        for(const k of keys){
          if(!paramVarsByKey.has(k))paramVarsByKey.set(k,[]);
          paramVarsByKey.get(k).push(pv);
        }
      }
      const parts={};
      for(const k of new Set([...variationByKey.keys(),...paramVarsByKey.keys()])){
        if(Object.keys(parts).length>=VARIANT_LIMIT.parts)break;
        const v=variationByKey.get(k),pvs=paramVarsByKey.get(k)||[];
        if(v?.kind===1){
          parts[k]={fitted:false};
        }else if(v?.kind===2){
          const altParams={},altParamsCI=new Map();
          let commentVal;
          for(const pv of pvs){
            const pk=cleanParamKey(pv.name);
            if(!pk)continue;
            const val=cleanParamVal(pv.value);
            if(sv.commentAsValue!==false&&pk.toLowerCase()==="comment"){commentVal=val;continue;}
            if(Object.keys(altParams).length<VARIANT_LIMIT.params||altParamsCI.has(pk.toLowerCase())){
              altParams[pk]=val;
              altParamsCI.set(pk.toLowerCase(),val);
            }
          }
          const baseParams=baseParamsOf(k);
          const resolveExpr=expr=>{
            const s=cleanParamVal(expr).trim();
            if(!s)return "";
            if(s.startsWith("=")){
              const target=s.slice(1).trim().toLowerCase();
              if(!target)return "";
              const hit=altParamsCI.has(target)?altParamsCI.get(target):baseParams.get(target);
              return hit!=null?cleanParamVal(hit):"";
            }
            return s;
          };
          const resolvedValue=(commentVal!=null?resolveExpr(commentVal):"")||resolveExpr(v.alternatePart);
          if(resolvedValue||Object.keys(altParams).length){
            const alt={};
            if(resolvedValue)alt.value=resolvedValue;
            if(Object.keys(altParams).length)alt.params=altParams;
            parts[k]={alternate:alt};
          }else parts[k]={fitted:true};
        }else{
          const params={};
          for(const pv of pvs){
            const pk=cleanParamKey(pv.name);
            if(pk&&Object.keys(params).length<VARIANT_LIMIT.params)params[pk]=cleanParamVal(pv.value);
          }
          if(v)parts[k]=Object.keys(params).length?{fitted:true,params}:{fitted:true};
          else if(Object.keys(params).length)parts[k]={params};
        }
      }
      merged.push({id:nextId(),name,parts});
      added++;
      if(unmatched.length){
        const note="Assembly variant \""+name+"\" could not match "+unmatched.length+" component"+(unmatched.length===1?"":"s")+": "+
          unmatched.slice(0,10).join(", ")+(unmatched.length>10?", …":"")+".";
        notes.push(note);
        fidelity?.add("Assembly variant","approximated",{file:srcFile,object:name},note);
      }else{
        fidelity?.add("Assembly variant","kept",{file:srcFile,object:name});
      }
    }
    if(merged.length)project.variants=merged;
    if(project.variants!=null)globalThis.WaffleVariants?.validate?.(project.variants);
    return {variants:added,matched,unmatched:unmatchedTotal,notes};
  }
  function applyImportVariants(project,manifest,manifestFile,results,files,fidelity){
    const sources=[];
    if(manifest?.variants?.length)sources.push([manifest,manifestFile]);
    if(Array.isArray(results))for(let i=0;i<results.length;i++)if(results[i]?.variants?.length)sources.push([results[i],files?.[i]]);
    if(!project||!sources.length)return {variants:0,matched:0,unmatched:0,notes:[]};
    const index=variantIndex(project),notes=[];
    let variants=0,matched=0,unmatched=0;
    for(const [src,file] of sources){
      const applied=applyVariants(project,src,fidelity,file&&(file.path||file.name),index);
      variants+=applied.variants;matched+=applied.matched;unmatched+=applied.unmatched;
      if(applied.notes.length)notes.push(...applied.notes);
    }
    return {variants,matched,unmatched,notes};
  }
  return {opensChild,relinked,placeholder,preferred:A.preferredDocument,reconcile,reconcileStored,manifestScope,namingFile,settleComponentClasses,applyVariants,applyImportVariants};
})();
