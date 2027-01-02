"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
globalThis.WaffleProjectArchiveUI = (() => {
  const G=globalThis, S=G.WaffleImportSidecars, Z=G.WaffleProjectArchive, R=()=>G.WaffleKernelHost.get("importReports");
  async function ensureReports() {
    const existing = R();
    if (existing) return existing;
    const mods = G.WaffleLazy.forAction("import-report");
    if (mods?.length) await G.WaffleLazy.need(mods);
    return R();
  }
  const utf8=new TextEncoder(), decode=new TextDecoder("utf-8",{fatal:true});
  const check=(ok,message)=>{if(!ok)throw Error(message);};
  const folderOf=host=>{const s=host?.folderProject?.();check(s,"Save the project to a Waffle folder first.");return s;};
  const stop=signal=>signal?.throwIfAborted();
  function unpack(v) {
    v=v?.data??v?.bytes??v;
    if(typeof v!=="string")return v instanceof Uint8Array?v:new Uint8Array(v);
    return G.WaffleBase64.decode(v);
  }
  const packed = G.WaffleBase64.encode;
  // An index this reader cannot use is kept as it is, with its originals: not rewritten, not removed (format-2-closure.js).
  function readable(bytes,ref) {
    try { return {binding:S.parse(bytes,ref)}; }
    catch(error) { return {lost:S.unreadable(bytes,ref,error)}; } // silent: probe (announce shows it)
  }
  // Tell the user of each record the project opens without: a size limit as a note, any other failure as a warning too.
  const announced=new WeakMap();
  async function announce(host,session,lost) {
    if(!lost.length || host.fileSession()!==session)return;
    const shown=announced.get(session) || new Set();
    lost=lost.filter(record=>!shown.has(record.path));
    const notes=lost.map(S.unreadableNote);
    for(const record of lost)shown.add(record.path);
    announced.set(session,shown);
    for(const note of notes)host.info(note.text);
    const warnings=notes.filter(note=>note.level==="warning");
    if(!warnings.length)return;
    const M=G.WaffleMessages||await G.WaffleLazy.need("WaffleMessages");
    if(host.fileSession()!==session)return;
    M.show(host.messageContext?.()||{info:host.info},{title:"Import records",group:"Import records",focus:false,
      messages:warnings.map(note=>({class:"Warning",source:"Import records",text:note.text}))});
  }
  async function sidecarPlan({host,fileSession=host?.fileSession?.(),entries,prior=[],read,signal}) {
    const was=[],previous=new Map(),kept=[];
    for(const ref of prior) {
      const file=await read(ref.path);check(file!=null,"Missing retained index: "+ref.path);
      const bytes=unpack(file),{binding,lost}=readable(bytes,ref);
      if(!binding){kept.push({ref:{kind:"importIndex",id:ref.id,path:ref.path},sha256:await S.sha(bytes),lost});continue;}
      was.push(binding);previous.set(ref.path,{bytes,binding});
    }
    const reports = entries ? null : await ensureReports();
    stop(signal);
    if (!entries && !reports) {
      // Leave-out build without translator-worker: preserve every prior import index and retained original untouched.
      if (host?.fileSession && kept.length) await announce(host, fileSession, kept.map(k => k.lost));
      const plan = [];
      if (was.length || kept.length) {
        const oldIgnore = await read(S.IGNORE);
        if (oldIgnore == null) plan.push({path: S.IGNORE, expected: null, text: S.ignoreText});
      }
      const identities = new Map();
      for (const b of was) {
        const raw = previous.get(b.ref.path).bytes;
        const hash = raw.includes(13) ? await S.sha(utf8.encode(decode.decode(raw).replace(/\r\n/g, "\n"))) : await S.sha(raw);
        identities.set(b.ref.path, hash);
        for (const m of S.dependencies(b)) identities.set(m.path, m.sha256);
      }
      for (const {ref, sha256, lost} of kept) {
        identities.set(ref.path, sha256);
        for (const m of S.dependencies(lost)) if (m.sha256) identities.set(m.path, m.sha256);
      }
      return {
        refs: [...was.map(b => ({kind: "importIndex", id: b.ref.id, path: b.ref.path})), ...kept.map(k => k.ref)],
        plan,
        members: [...identities].map(([path, sha256]) => ({path, sha256}))
      };
    }
    // A new import can be added before the existing reports have ever been opened.
    // This marks the reports loaded, so restoreSidecars will not run: tell here what the open-time notice may have missed.
    if(!entries && (was.length || kept.length)) {
      reports.installRetained(fileSession,was.map(S.restore),kept.map(k=>S.unreadableGroup(k.lost)));
      if(host?.fileSession)await announce(host,fileSession,kept.map(k=>k.lost));
    }
    // Persist authorized input bytes. Repository membership is never part of a save plan.
    const prepared=await S.prepare(entries || reports.retainedForSession(fileSession),{signal});
    if(host?.fileSession?.()===fileSession)for(const note of prepared.notes)host?.info?.(note);
    const now=prepared.refs.map(r=>S.parse(prepared.files.get(r.path),r)),plan=[];
    const indexes=new Map(now.map(binding=>[binding.ref.path,binding])),logicalHashes=new Map();
    const oldIgnore=await read(S.IGNORE);
    if(oldIgnore==null)plan.push({path:S.IGNORE,expected:null,text:S.ignoreText});
    for(const [path,data] of prepared.files) {
      stop(signal);
      const before=previous.get(path),old=before?.bytes??await read(path);
      const current=old==null?null:await S.sha(unpack(old)),next=await S.sha(data);
      if(current===next)continue;
      const after=indexes.get(path);
      if(before && after){
        // Another scope can be saved beside an older representation or a CRLF checkout.
        // Its exact physical bytes and its previous logical identity both survive the save.
        const raw=before.bytes;
        const logical=raw.includes(13)?await S.sha(utf8.encode(decode.decode(raw).replace(/\r\n/g,"\n"))):current;
        if(logical===next || (S.canonical(before.binding.inputs)===S.canonical(after.inputs) &&
            S.canonical(before.binding.metadata)===S.canonical(after.metadata))){
          logicalHashes.set(path,logical);
          continue;
        }
      }
      const source=path.endsWith("/source");
      if(source && current!==null)throw Error("The stored original differs from its digest: "+path);
      plan.push(source ? {path,expected:current,data:packed(data)} : {path,expected:current,text:decode.decode(data)});
    }
    // An unreadable record still needs its originals, though a readable one sharing them goes.
    const needed=new Set(kept.flatMap(k=>S.dependencies(k.lost).map(m=>m.path)));
    for(const path of S.removed(was,now)){
      if(needed.has(path))continue;
      const old=await read(path); if(old==null)continue;
      const digest=await S.sha(unpack(old));
      if(path.endsWith("/source") && digest!==path.split("/").at(-2))throw Error("Changed retained source preserved: "+path);
      plan.push({path,expected:digest,remove:true});
    }
    const identities=new Map();
    for(const b of now){
      identities.set(b.ref.path,logicalHashes.get(b.ref.path)??await S.sha(prepared.files.get(b.ref.path)));
      for(const m of S.dependencies(b))identities.set(m.path,m.sha256);
    }
    for(const {ref,sha256,lost} of kept){
      identities.set(ref.path,sha256);
      for(const m of S.dependencies(lost))if(m.sha256)identities.set(m.path,m.sha256);
    }
    return {refs:[...prepared.refs,...kept.map(k=>k.ref)],plan,members:[...identities].map(([path,sha256])=>({path,sha256}))};
  }
  async function restoreSidecars({host,session,refs,lease,signal}) {
    const entries=[];
    const notes=[];
    for(const ref of refs) {
      const [f]=await lease.read([ref.path],{signal,purpose:"import report"}),{binding,lost}=readable(unpack(f),ref);
      if(binding)entries.push(S.restore(binding));else notes.push(lost);
    }
    const reports = await ensureReports();
    stop(signal);
    if(host.fileSession()!==session)throw Error("The project changed while loading import reports.");
    reports?.installRetained(session,entries,notes.map(S.unreadableGroup));
    await announce(host,session,notes);
  }
  // At open (folder-project-ui.js): the records a project opens without, probed in the folder worker, told once for
  // the file session that asked (restoreSidecars tells the rest).
  function announceUnreadable(host,session,lost) {
    return announce(host,session,lost);
  }
  async function originalFiles(binding,{host=G.WaffleNavHost,signal,lease:inLease}={}) {
    const lease=inLease||await folderOf(host).readLease({signal,purpose:"retained original"});
    try {
      return await S.originalFiles(binding,async r=>{
        stop(signal);
        if(r.git && G.WaffleHost?.folderReadImportSource){
          const v=await G.WaffleHost.folderReadImportSource({grant:lease.grant,lease:lease.lease,bindingPath:binding.ref.path,inputId:r.id});
          return unpack(v);
        }
        const [f]=await lease.read([r.sourcePath],{signal,purpose:"retained original"});return unpack(f);
      },signal);
    }finally{if(!inLease)await lease.release();}
  }
  /** The files an import was read from: those of a saved project, or those still held since the import. */
  const importedFiles=(entry,o)=>entry.index ? originalFiles(entry.index,o) : entry.provenance.files;
  async function useOriginal(entry, action, {host,signal}) {
    const current=G.WaffleProjectSession.capture(host,{revision:true});
    const session=host.fileSession(),working=host.project(), files=await importedFiles(entry,{host,signal});
    check(current() && session===host.fileSession(),"The project changed while reading the original.");
    const identityBindings = entry.provenance.identityBindings;
    if(action==="open"){
      const input=files.map(f=>{const file=new File([f.bytes],f.name);if(f.path)Object.defineProperty(file,"altiumPath",{value:f.path});return file;});
      return host.openFiles(input,{identityBindings});
    }
    const [client,viewer,{readOptions}]=await G.WaffleLazy.need(["WaffleTranslatorClient","WaffleDiffView","WaffleAltiumRecords"]);
    // Read as the design was: what a later import reads otherwise, or says, is no change of the design.
    const own=new Map(working.documents.map(d=>[d.id,d]));
    const readings=Object.fromEntries(entry.provenance.files.flatMap(f=>{const d=own.get(f.documents?.find(id=>own.has(id)));return d?[[f.sha256,readOptions(d)]]:[];}));
    const original=await client.import(files,{translator:entry.report.translator,identityBindings,readings,signal});
    check(current() && session===host.fileSession(),"The project changed during original comparison.");
    for(const d of original.model.documents)if(own.has(d.id))d.notes=own.get(d.id).notes;
    return viewer.start({project:original.model,label:"Imported original"},{project:working,working:true,label:"Working design"});
  }
  const newSnapshotId=()=>G.crypto?.randomUUID?.() || G.Waffle.id();
  async function acquireSavedExportSnapshot({project,signal,host=G.WaffleNavHost}) {
    check(project && host.project()===project,"The selected project changed before export.");
    const folder=folderOf(host), lease=await folder.readLease({signal,purpose:"project ZIP"});
    let ended=false;
    async function release() { if(!ended){ended=true;signal?.removeEventListener("abort",release);await lease.release();} }
    signal?.addEventListener("abort",release,{once:true});
    try {
      stop(signal);
      const saved=await folder.requireClosure({purpose:"saved export",signal,saved:true,assets:false,lease});
      const members=new Map(saved.members.map(m=>[m.path,unpack(m)]));
      async function readBatch(paths,{signal:requestSignal=signal}={}) {
        stop(requestSignal);stop(signal);
        const missing=paths.filter(path=>!members.has(path));
        if(missing.length){
          const files=await lease.readBatch(missing,{signal:requestSignal,purpose:"project ZIP"});
          for(const [index,path] of missing.entries())members.set(path,unpack(files[index]));
        }
        return paths.map(path=>members.get(path));
      }
      const read=async(path,opts)=>(await readBatch([path],opts))[0];
      const [ignoreFile]=await lease.read([S.IGNORE],{signal,optional:true,purpose:"saved export"});
      members.set(S.IGNORE,ignoreFile==null?utf8.encode(S.ignoreText):unpack(ignoreFile));
      const snapshotId=newSnapshotId(), projectCopy=saved.project;
      async function archiveSnapshot(archiveSignal) {
        // A PDF with no attached project needs its saved owners and the images actually used.
        // Only an explicit ZIP request traverses frozen revisions, models and original inputs.
        const checked=await Z.verifyClosure({manifestPath:saved.manifestPath,read,readBatch,signal:archiveSignal,
          original:async(binding,row)=>{
            if(!folder.temporary && G.WaffleHost?.folderReadImportSource)return unpack(await G.WaffleHost.folderReadImportSource({
              grant:lease.grant,lease:lease.lease,bindingPath:binding.ref.path,inputId:row.id}));
            return read(S.logical(row.sha256),{signal:archiveSignal});
          }});
        return Z.archive({...checked,snapshotId,read:async p=>checked.files.get(p)??read(p,{signal:archiveSignal})},{signal:archiveSignal});
      }
      async function resolveAsset({owner,ref,purpose="export",signal:assetSignal}){
        const ownerId=typeof owner==="string"?owner:owner?.documentId||owner?.id;
        stop(assetSignal);stop(signal);check(!ended && host.folderProject()===folder,"The saved export snapshot is stale.");
        check(ownerId && ref && /^[a-f0-9]{64}$/.test(ref.sha256) && Number.isSafeInteger(ref.byteLength) &&
          ref.byteLength>=0 && ref.byteLength<=Z.bounds.entryBytes && typeof ref.mediaType==="string","Invalid saved asset request.");
        const native=G.WaffleHost;
        if (folder.temporary) {
          const bytes = await read("assets/"+ref.sha256,{signal:assetSignal});
          check(bytes.length === ref.byteLength && await S.sha(bytes) === ref.sha256 && !ended,"The saved asset identity changed.");
          return {...ref,bytes,snapshotId};
        }
        check(native?.folderReadAsset,"Saved owner-bound asset reads are unavailable.");
        const result=new Uint8Array(ref.byteLength);let offset=0;
        do {
          stop(assetSignal);stop(signal);check(!ended,"The saved export snapshot is stale.");
          const chunk=await native.folderReadAsset({grant:lease.grant,lease:lease.lease,ownerId,assetRef:ref,purpose,offset,length:Math.min(1048576,Math.max(1,ref.byteLength-offset))});
          const part=unpack(chunk);
          check(chunk.offset===offset && part.length===chunk.length && part.length<=ref.byteLength-offset &&
            (part.length || chunk.eof===true),"Invalid saved asset chunk.");
          result.set(part,offset);offset+=part.length;
          check(chunk.eof===(offset===ref.byteLength),"Incomplete saved asset response.");
        }while(offset<ref.byteLength);
        check(await S.sha(result)===ref.sha256 && !ended,"The saved asset identity changed.");
        return {...ref,bytes:result,snapshotId};
      }
      return {project:projectCopy,snapshotId,release,resolveAsset,async projectArchive({signal:archiveSignal}={}){
        stop(archiveSignal);stop(signal);check(!ended && host.folderProject()===folder,"The saved export snapshot is stale.");
        const result=await archiveSnapshot(archiveSignal||signal);stop(archiveSignal);stop(signal);
        check(!ended && host.folderProject()===folder,"The saved export snapshot is stale.");return result;
      }};
    }catch(e){await release();throw e;}
  }
  // A question with a list to pick from (rows; under caption when it has one) and its answers ([id, label]): Cancel is
  // the dismiss, Discard a destructive primary, the answer that goes ahead (all, open) the primary and any other an
  // alternative. Resolves {id, index}, or null when something else closed it.
  function choose(title,description,rows,choices,{caption,size,scope}={}) {
    const desc=document.createElement("p");desc.textContent=description;
    const select=document.createElement("select");select.className="ui-field";select.setAttribute("aria-label",caption||title);
    rows?.forEach((r,i)=>select.add(new Option(r,String(i))));
    let list=select;
    if(caption){list=document.createElement("label");list.className="ui-prop-row";list.append(document.createElement("span"),select);list.firstChild.textContent=caption;}
    const actions=choices.map(([id,label])=>({label,value:id,variant:id==="discard"?"danger":undefined,
      role:id==="cancel"?"dismiss":["all","open","discard"].includes(id)?"primary":"alternative"}));
    const d=WaffleShell.dialog({title,label:title,size,scope,labelWidth:caption?120:undefined,body:[desc,...(rows?.length?[list]:[])],actions});
    return d.done.then(id=>id&&{id,index:Number(select.value)||0});
  }
  // A temporary project's Save already delivers its ZIP. Keep that delivery inside
  // Save so cancellation leaves the project dirty, and never download it twice.
  async function chooseSaved({project,signal,host=G.WaffleNavHost,zip=false}) {
    stop(signal);
    check(project && host.project()===project,"The selected project changed before export.");
    const folder=host.folderProject?.();
    if(!folder){
      const pick=await choose("Save project first",G.WaffleHost?.chooseProjectFolder ?
        "Choose a folder for this project to export a saved version." : "Prepare the saved Waffle project for export.",null,
        [["cancel","Cancel"],["all","Save project…"]]);
      stop(signal);
      if(!pick || pick.id==="cancel")return null;
      check(host.project()===project,"The project changed before saving.");
      const name=project.name,documentIds=project.documents.map(doc=>doc.id);
      if(!await host.saveAll({download:zip,nativeOnly:true}))return null;
      // New projects receive their first native project ID on conversion. Use the saved manifest,
      // since inactive documents may still be waiting for their first editor paint.
      const adopted=host.project(),opened=host.folderProject?.();
      const savedIds=new Set(opened?.documents().map(doc=>doc.id));
      // An untitled project takes its folder's name on first save (WaffleProjectSession.untitled).
      check(opened?.project===adopted && (adopted.name===name || G.WaffleProjectSession.untitled(name)) && (!project.id || adopted.id===project.id) &&
        savedIds.size===documentIds.length && documentIds.every(id=>savedIds.has(id)),
        "The new project folder could not be opened for export.");
      return {project:adopted,delivered:zip && opened.temporary};
    }
    if(host.isDirty()){
      const detail=zip?"Choose the version to include in the ZIP.":"Choose the version to export.";
      const pick=await choose("Use saved project","This project has unsaved changes. "+detail,null,
        [["cancel","Cancel"],["saved",zip?"Zip last saved":"Use last saved"],["all",zip?"Save all and zip":"Save all"]]);
      stop(signal);
      if(!pick || pick.id==="cancel")return null;
      check(host.folderProject()===folder && host.project()===project,"The selected project changed before export.");
      if(pick.id==="all") {
        if(!await host.saveAll({download:zip}))return null;
        if(zip && folder.temporary)return {delivered:true};
      }
    }
    return {project};
  }
  async function chooseSavedExportSnapshot({project,signal,host=G.WaffleNavHost}) {
    const chosen=await chooseSaved({project,signal,host});
    return chosen && acquireSavedExportSnapshot({project:chosen.project,host,signal});
  }
  // Save passes its temporary folder so a switch cannot lose the committed ZIP.
  // File › Save as Zip chooses a snapshot of the active project instead.
  async function save({host=G.WaffleNavHost,current}={}) {
    async function download({name,bytes},latest) {
      const saved=await G.WaffleIO.exportFile(name,bytes);
      if(host.folderProject()===folder && (!latest || latest()))host.info(saved ? "Saved "+name+"." : "Save cancelled.");
      return !!saved;
    }
    const chosen=current || await chooseSaved({project:host.project(),host,zip:true});
    if(!chosen)return false;
    if(chosen.delivered)return true;
    const {project}=chosen;
    const folder=current || folderOf(host);
    if(folder.temporary) {
      if(!current)check(host.project()===project,"The selected project changed before export.");
      return folder.downloadSaved(async latest=>{
        const result=await folder.archiveSaved({snapshotId:newSnapshotId()});
        if(!current)check(host.folderProject()===folder,"The saved export snapshot is stale.");
        return download(result,latest);
      });
    }
    const lease=await acquireSavedExportSnapshot({project,host});
    try {return await download(await lease.projectArchive());}finally{await lease.release();}
  }
  async function discard({host=G.WaffleNavHost}={}) {
    const current=G.WaffleProjectSession.capture(host),session=host.fileSession();
    await host.folderProject?.()?.ensureImportReports?.();
    const reportService = await ensureReports();
    const reports=reportService?.capture();
    const verify=()=>check(current() && host.fileSession()===session && R()?.capture()===reports,"The project changed. Review its import data again.");
    verify();
    const rows=reportService?.retained() || [];
    if(!rows.length){host.info("This project has no retained import data.");return false;}
    const pick=await choose("Discard import data","Choose one import. Discarding it removes its source comparison, exact re-import, precision residuals and source-assisted export. Your native design and original source files remain available.",
      rows.map(e=>e.names.join(", ")),[["cancel","Cancel"],["discard","Discard selected import"]]);
    if(!pick||pick.id!=="discard")return false;
    verify();
    const row=rows[pick.index];
    if(row.index){
      // A portable ZIP can carry a local copy of a Git-pinned input. Remember whichever
      // physical copies this transaction removes so Undo works, including after Save All.
      const lease=await folderOf(host).readLease({purpose:"discard import"});
      try {
        const byHash=new Map();
        for(const [i,input] of row.index.inputs.entries()){
          if(!byHash.has(input.sha256)){
            const [record]=await lease.read([S.logical(input.sha256)],{optional:true,purpose:"discard import"});
            byHash.set(input.sha256,record==null?null:await S.verified(unpack(record),input));
          }
          const bytes=byHash.get(input.sha256);
          if(bytes)S.retainCopy(row.provenance.files[i],bytes);
        }
      }finally{await lease.release();}
    }
    verify();
    if(!R()?.discard(row.scopeId))return false;
    host.folderProject?.()?.markSidecarsDirty?.();
    host.info("Import data discarded. Save all to update the project folder.");return true;
  }
  async function readProjectZIP(file,{signal,install=false}={}) {
    check(file.size<=Z.bounds.totalBytes,"The selected ZIP exceeds the project archive size limit.");
    stop(signal);
    const zip=Z.zipDirectory(new Uint8Array(await file.arrayBuffer())),projects=await zip.projects({signal});
    check(projects.length,"This ZIP contains no Waffle format 2 project.");
    if(projects.length===1)return Z.extract(zip,projects[0],Z.verifyClosure,{signal});
    const pick=await choose("Open project ZIP","This ZIP holds "+WaffleI18n.plural(projects.length,"project")+". "+
      (install?"Choose the one to extract into a new folder.":"Choose the one to open."),projects.map(p=>p.prefix+p.manifest),
      [["cancel","Cancel"],["open",install ? "Extract and open…" : "Open project"]],{caption:"Project",size:"small",scope:"app"});
    if(pick?.id==="open")return Z.extract(zip,projects[pick.index],Z.verifyClosure,{signal});
  }

  async function chooseReference() {
    const file=await G.WaffleIO.pickFile([".zip"]);
    if(!file)return null;
    const verified=await readProjectZIP(file);
    if(!verified)return null;
    // WaffleFolderProject is defined by the WaffleFolderProjectUI module (shell/project-io-staging/folder-project.js).
    const [B]=await G.WaffleLazy.need(["WaffleBrowserProject","WaffleFolderProjectUI"]),F=G.WaffleFolderProject;
    const folder=B.create(verified.manifest,verified.files);
    let session;
    try {
      session=await F.open({...folder,readOnly:true},{host:folder.host});
      const {project}=await session.requireClosure({saved:true,purpose:"comparison",assets:false});
      return {name:file.name,project};
    } finally {await session?.close();}
  }

  async function open(file,{openFolder,signal}={}) {
    const native=G.WaffleHost;
    const verified=await readProjectZIP(file,{signal,install:!!native?.installProjectArchive});
    if(!verified)return false;
    const result=native?.installProjectArchive ? await native.installProjectArchive({manifest:verified.manifest,version:verified.version,
      files:[...verified.files].map(([path,data])=>({path,data:packed(data)}))}) :
      (await G.WaffleLazy.need("WaffleBrowserProject")).create(verified.manifest,verified.files);
    if(!result)return false;
    check(openFolder,"The archive was extracted. Open its project manifest.");
    return await openFolder(result.folderProject||result);
  }

  // A browser picks a folder through its file input: the selected files, or undefined when cancelled.
  function chooseBrowserFolder(name) {
    const input=document.createElement("input"), detail=document.createElement("p");
    detail.textContent="Choose the folder containing "+name+".";
    input.type="file";input.multiple=true;input.webkitdirectory=true;input.hidden=true;
    let files;
    const d=WaffleShell.dialog({scope:"app",title:"Open project folder",label:"Open project folder",body:[detail,input],
      actions:[{label:"Cancel",role:"dismiss"},{label:"Choose folder…",role:"primary",run(){input.click();return false;}}]});
    input.onchange=()=>{files=[...input.files];d.close();};input.oncancel=()=>d.close();
    return d.done.then(()=>files);
  }

  async function openManifest(manifest,files,{openFolder,signal}) {
    const name=Z.portable(manifest.name);
    check(manifest.size<=Z.bounds.entryBytes,"The selected project file exceeds its size limit.");
    if(files.length===1)files=await chooseBrowserFolder(name);
    if(!files?.length)return false;
    stop(signal);
    const entries=new Map(), folded=new Set();
    for(const file of files){
      const path=Z.portable(file.webkitRelativePath?.split("/").slice(1).join("/")||file.name);
      const key=path.normalize("NFC").toUpperCase().toLowerCase();
      check(!folded.has(key),"Two selected project files collide: "+path);
      folded.add(key);entries.set(path,file);
    }
    const chosen=entries.get(name);
    check(chosen && chosen.size===manifest.size && chosen.size<=Z.bounds.entryBytes &&
      await S.sha(await chosen.arrayBuffer())===await S.sha(await manifest.arrayBuffer()),"Choose the folder containing the selected "+name+".");
    async function read(path){
      stop(signal);
      const file=entries.get(path);
      if(!file && path===S.IGNORE)return utf8.encode(S.ignoreText);
      if(!file)return null;
      check(file.size<=Z.bounds.entryBytes,"The selected project file exceeds its size limit.");
      return new Uint8Array(await file.arrayBuffer());
    }
    const verified=await Z.verifyClosure({manifestPath:name,read,signal});
    if(!verified.files.has(S.IGNORE))verified.files.set(S.IGNORE,await read(S.IGNORE));
    return openFolder((await G.WaffleLazy.need("WaffleBrowserProject")).create(name,verified.files));
  }
  return Object.freeze({save,discard,open,openManifest,chooseReference,sidecarPlan,restoreSidecars,announceUnreadable,originalFiles,importedFiles,useOriginal,chooseSavedExportSnapshot,acquireSavedExportSnapshot});
})();
