"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// Unsaved foreign projects have no destination grant. Their private 2.0 members, including
// the original files, use the same atomic, version-checked profile store as native-folder drafts.
globalThis.WaffleForeignDrafts = (() => {
  const G = globalThis, scope = G.WaffleFolderDrafts.foreignScope, hint = "waffle-foreign-draft:";
  const manifest = "Project.waffle", records = new Map(), reviews = new Map();
  const scopes = () => G.WaffleFolderDrafts.storage;
  const pendingOf = host => host?.fileSession?.()?.imported || host?.importSession?.();
  const needsReview = host => {
    const p=pendingOf(host);
    return !!p && (!p.exported && p.state!=="exported" && p.state!=="export-preferred" || host.isDirty());
  };
  const requireValue = (v, message) => { if (!v) throw Error(message); };
  const idOf = p => {
    requireValue(typeof p?.id === "string" && /^[a-zA-Z0-9_.:-]{1,160}$/.test(p.id), "Invalid import recovery identity.");
    return p.id;
  };
  function metadata(p) {
    const out = {id:idOf(p),kind:"foreign",state:p.state === "export-preferred" ? "export-preferred" : "unsaved"};
    for (const field of ["sourceKey","nativeKey","translator","formatLabel","name","sourceLabel"]) {
      if (typeof p[field] === "string") out[field] = p[field].slice(0,512);
    }
    if (out.sourceLabel) out.sourceLabel = out.sourceLabel.split(/[\\/]/).pop();
    requireValue(out.translator && out.formatLabel, "Missing foreign import identity.");
    return out;
  }
  function discover(id, active) {
    try {
      if (active) G.localStorage?.setItem(hint+id,"1");
      else G.localStorage?.removeItem(hint+id);
    } catch { /* IndexedDB is authoritative. */ }
  }
  function serialized(record, fn) {
    const work = record.queue.then(fn,fn);
    record.queue = work.catch(() => {});
    return work;
  }
  async function worker() {
    if (G.location?.protocol === "file:" && !G.WaffleHost && !G.WaffleFolderProjectWorkerSource)
      await G.WaffleLazy.need("WaffleFolderProjectWorkerSource");
    return G.WaffleFolderProject.workerIO();
  }
  async function encode(model, entries, record, originalScope, signal, stillCurrent) {
    const job = await G.WaffleFolderProject.conversionWorker(model), codec = G.WaffleFormat2, side = G.WaffleImportSidecars;
    const withoutBytes=file=>{ const {bytes,...identity}=file; return identity; };
    const cancel = () => job.close();
    signal?.addEventListener("abort", cancel, {once:true});
    try {
      signal?.throwIfAborted();
      if (stillCurrent && !stillCurrent()) return null;
      requireValue(entries?.some(e => e.adopted !== false && e.provenance?.files?.length),
        "The original files are missing from this import.");
      // An import's exact values stay here: the worker converts the quantised model.
      const {precision,exactValues,...origin}=entries[0].provenance;
      void precision;void exactValues;
      const converted = await job.run("convert",{project:model,manifest,entryDocument:model.documents[0]?.id,
        deferModelEncoding:true,provenance:{...origin,files:origin.files.map(withoutBytes)}});
      const imports = entries.map(e => {
        const existing=record.bindings?.get(e.scopeId);
        const files=e.provenance.files.map((file,j)=>{
          const pinned=existing?.inputs[j];
          return pinned && pinned.sha256===file.sha256 && pinned.byteLength===(file.byteLength ?? file.bytes?.byteLength)
            ? withoutBytes(file) : file;
        });
        return {...e,index:existing,provenance:{...e.provenance,files},...(e.scopeId === originalScope ? {residuals:converted.residuals} : {})};
      });
      // Compress and serialize the native members on the worker while the editor prepares
      // the binding. Source buffers stay on the editor side; native buffers transfer back.
      const [prepared,retained] = await Promise.all([job.run("draftConversionMembers"),side.prepare(imports,{signal})]);
      const files = new Map(prepared.members.map(({path,bytes}) => [path,bytes]));
      const root = G.WaffleFormat2Model.parse(files.get(manifest),{kind:"project"});
      files.set(manifest, codec.serialize(codec.edit(root,{put:retained.refs})));
      for (const [path,data] of record.originals || []) files.set(path,data);
      for (const [path,data] of retained.files) files.set(path,data);
      for (const [path,data] of retained.originals) files.set(path,data);
      for (const [path,data] of record.binary || []) if (!files.has(path)) files.set(path,data);
      const checked = await G.WaffleProjectArchive.verifyClosure({manifestPath:manifest,read:path=>files.get(path),signal});
      requireValue(checked.indexes.length && checked.indexes.every(b => b.inputs.length), "Could not verify the retained import originals.");
      const indexes = new Map(checked.indexes.map(binding => [binding.ref.id,binding]));
      const originals = new Map(checked.members.filter(row => row.kind === "source").map(row => [row.path,files.get(row.path)]));
      const hashes = new Map(checked.members.map(row => [row.path,row.physicalSha256]));
      const rows = [...checked.files].map(([id,bytes]) => ({id,bytes,hash:hashes.get(id) ?? codec.sha256(bytes)}));
      return {rows,version:checked.version,indexes,originals,notes:retained.notes};
    } finally {
      signal?.removeEventListener("abort",cancel);
      job.close();
    }
  }
  async function checkpoint(record,pending,model,entries,revision,stillCurrent,originalScope,signal) {
    const timing = G.WaffleDiagnostics?.performance?.begin("autosave","save"), began = Date.now();
    let outcome = "failed";
    try {
      const next = await encode(model,entries,record,originalScope,signal,stillCurrent);
      signal?.throwIfAborted();
      if (!next || !stillCurrent()) { outcome = "cancelled"; return false; }
      const meta = metadata(pending), old = new Map(record.head?.rows.map(r => [r.id,r.hash]));
      const header = {version:G.WaffleFolderDrafts.version,scope,writer:meta.id,stamp:crypto.randomUUID(),written:Date.now(),
        session:G.WaffleAutosave?.session,pending:meta,projectVersion:next.version,assets:[],rows:next.rows.map(({id,hash})=>({id,hash}))};
      discover(meta.id,true);
      timing?.ready();
      await scopes().write(scope,meta.id,record.head?.stamp,header,next.rows.filter(r => old.get(r.id) !== r.hash));
      record.head = header; record.revision = revision; record.model = model; record.took = Date.now()-began;
      record.bindings=next.indexes; record.originals=next.originals; record.notes=next.notes;
      outcome = "completed";
      return true;
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") outcome = "cancelled";
      throw error;
    } finally { timing?.end(outcome); }
  }
  async function begin({pending,model,entries,signal}) {
    const id = idOf(pending);
    requireValue(!records.has(id), "This import already has an active private draft.");
    const record = {queue:Promise.resolve()}; records.set(id,record);
    try {
      const source = entries.find(e=>e.scopeId===id && e.report?.translator===pending.translator);
      requireValue(source,"The import scope does not match its verified source.");
      await serialized(record,()=>checkpoint(record,pending,model,entries,undefined,()=>true,id,signal));
      // Capture the original projection before installing the editable project. Later
      // captures and first Save retain this proof even if a track or its copper changes.
      const {residuals = [], omitted} = record.bindings.get(id).metadata;
      source.residuals = residuals;
      // A record that left its exact values out keeps saying so in every later checkpoint and save.
      if (omitted) source.omitted = omitted;
      // A binding too large to keep leaves its exact values out (import-sidecars.js prepareSteps): the report says so.
      if (record.notes.length) {
        source.report.notes = [...(source.report.notes || []),...record.notes];
        for (const note of record.notes) G.WaffleNavHost.info(note);
      }
      // The import has its scope now (import-sidecars.js exportProvenance).
      delete source.provenance.precision;
      return record.head.stamp;
    } catch (e) { records.delete(id); if (!record.head) discover(id,false); throw e; }
  }
  async function bindSource(pending) {
    const record = records.get(idOf(pending));
    if (!record) return false;
    return serialized(record,async () => {
      const next = metadata(pending);
      if (!record.head || JSON.stringify(record.head.pending) === JSON.stringify(next)) return true;
      const head = {...record.head,pending:next,stamp:crypto.randomUUID()};
      await scopes().write(scope,pending.id,record.head.stamp,head); record.head=head;
      return true;
    });
  }
  function sessionRecord(pending) {
    let record=records.get(pending.id);
    if (!record) {
      // Undo can return to a previous file session after its in-memory cache was released.
      record={queue:Promise.resolve()};records.set(pending.id,record);
      record.queue=scopes().list(scope).then(heads=>{record.head=heads.find(h=>h.writer===pending.id);});
    }
    return record;
  }
  const autosaveOn = () => G.WafflePref?.get("general.autosave",true)!==false;
  function schedule(host=G.WaffleNavHost) {
    const p=pendingOf(host);
    if (!p || !needsReview(host)) return;
    const record=sessionRecord(p);
    record.edited=true; record.editSeq=(record.editSeq||0)+1;
    if (!autosaveOn()) return;
    const constants=G.WaffleAutosave?.constants || {}, now=Date.now();
    record.firstChange??=now;
    const quiet=G.WafflePower?.delay?.(constants.DEBOUNCE || 1500) ?? (constants.DEBOUNCE || 1500);
    // (An import is converted whole each time, much of it on this thread: a large one rests for longer.)
    const after=record.lastEditWrite ? record.lastEditWrite+G.WaffleFolderDrafts.pause(20*record.took) : 0;
    const due=Math.max(after,Math.min(now+quiet,record.firstChange+(constants.MAX_WAIT || 20000)));
    clearTimeout(record.timer);
    record.timer=setTimeout(()=>{
      record.timer=null;
      if (autosaveOn())
        flush(host,true).catch(e=>host.info?.(e.message));
    },Math.max(0,due-now));
  }
  function configure(host=G.WaffleNavHost) {
    const p=pendingOf(host), record=p && records.get(p.id);
    if (!record?.edited) return;
    clearTimeout(record.timer); record.timer=null;
    if (autosaveOn()) schedule(host);
  }
  async function flush(host=G.WaffleNavHost, automatic=false) {
    const pending = pendingOf(host);
    if (!pending || !needsReview(host)) return false;
    const record=sessionRecord(pending);
    clearTimeout(record.timer); record.timer=null; record.firstChange=null;
    return serialized(record,async () => {
      for (;;) {
        if (host.drag?.()?.before) {
          if (!host.afterWorkspaceGesture) return false;
          await host.afterWorkspaceGesture(() => {});
        }
        if (automatic && !autosaveOn()) return false;
        if (pendingOf(host)?.id !== pending.id || !record.head && record.discardedAt===host.revision()) return false;
        const model=host.project(), revision=host.revision(), entries=WaffleKernelHost.get("importReports")?.retained?.() || [];
        if (record.model===model && record.revision===revision) {record.edited=false;return true;}
        let moved=false;
        const off=host.on?.("move-end",changed=>{moved ||= changed;});
        const same=()=>!moved && !host.drag?.()?.before && pendingOf(host)?.id===pending.id && host.project()===model && host.revision()===revision;
        let written;
        try { written=await checkpoint(record,pending,model,entries,revision,same); }
        finally { off?.(); }
        if (written && same()) {record.edited=false;record.lastEditWrite=Date.now();return true;}
      }
    });
  }
  async function retire(pending,revision) {
    const id=idOf(pending), record=records.get(id);
    if (!record) return;
    clearTimeout(record.timer);
    await serialized(record,async () => {
      const matches=()=>revision===undefined || !pending.current?.() || pending.revision()===revision;
      if (!matches()) return;
      if (record.head) await scopes().write(scope,id,record.head.stamp,null);
      if (!matches()) {
        record.head=null;record.revision=undefined;schedule(G.WaffleNavHost);return;
      }
      record.head=null; record.binary=null; record.model=null;
      records.delete(id); discover(id,false);
    });
  }
  function release(pending) {
    const record=records.get(idOf(pending));
    if (!record) return;
    clearTimeout(record.timer); records.delete(pending.id); record.model=null; record.binary=null;
    // Keep becomes recoverable in another live window only once this project actually leaves.
    return serialized(record,async()=>{
      const h=record.head;
      if (h?.kept && h.session===G.WaffleAutosave?.session) {
        const next={...h,stamp:crypto.randomUUID(),session:null};
        await scopes().write(scope,h.writer,h.stamp,next);
        if (record.head===h) record.head=next;
      }
    }).catch(()=>{});
  }
  function openImportIds(host=G.WaffleNavHost) {
    const ids=new Set();
    for (const s of host?.sessions?.() || []) if (s.imported?.id) ids.add(s.imported.id);
    const cur=pendingOf(host)?.id;
    if (cur) ids.add(cur);
    return ids;
  }
  function anyNeedsReview(host=G.WaffleNavHost) {
    if (needsReview(host)) return true;
    return (host?.sessions?.() || []).some(s=>s.needsForeignReview?.());
  }
  function park(host=G.WaffleNavHost) {
    const pending=pendingOf(host);
    if (!pending || !needsReview(host)) return;
    flushParked(pending,host.project(),host.revision(),WaffleKernelHost.get("importReports")?.retained?.() || [],true)
      .catch(e=>host.info?.(e.message));
  }
  async function flushParked(pending,model,revision,entries,dirty=false) {
    if (!pending || (pending.exported || pending.state==="export-preferred") && !dirty) return false;
    const record=records.get(pending.id);
    if (!record || (!record.edited && !record.timer)) return false;
    clearTimeout(record.timer); record.timer=null; record.firstChange=null;
    const seq=record.editSeq||0;
    return serialized(record,async () => {
      if (!records.has(pending.id)) return false;
      if (record.model===model && record.revision===revision) { if ((record.editSeq||0)===seq) record.edited=false; return true; }
      const written=await checkpoint(record,pending,model,entries || [],revision,()=>records.has(pending.id));
      if (written) { if ((record.editSeq||0)===seq) record.edited=false; record.lastEditWrite=Date.now(); }
      return written;
    });
  }
  async function available(host=G.WaffleNavHost,rows) {
    rows ??= await scopes().list(scope);
    const open=openImportIds(host);
    let live=null;
    try {
      if (G.navigator?.locks?.query) live=new Set((await G.navigator.locks.query()).held.map(l=>l.name));
    } catch { /* Storage compare-and-set still protects reviewed versions. */ }
    return rows.filter(r=>r.pending && !open.has(r.writer) && (!live || !r.session ||
      r.session===G.WaffleAutosave?.session || !live.has("waffle-editor-draft-session:"+r.session))).sort((a,b)=>b.written-a.written);
  }
  async function restore(head,host=G.WaffleNavHost) {
    const timing = G.WaffleDiagnostics?.performance?.begin("project","load");
    let outcome = "failed";
    try {
      const adopted = await restoreVerified(head,host);
      if (adopted) timing?.ready();
      outcome = adopted ? "completed" : "cancelled";
      return adopted;
    } catch (error) {
      if (error?.name === "AbortError") outcome = "cancelled";
      throw error;
    } finally { timing?.end(outcome); }
  }
  async function restoreVerified(head,host) {
    requireValue(head.scope===scope && head.writer===idOf(head.pending) && !records.has(head.writer),"This imported project is already open.");
    const bundle=await scopes().read(head), files=new Map(bundle.rows.map(r=>[r.id,r.bytes]));
    // The displayed offer is only a stamp. All restored identity and provenance come from its stored header.
    head=bundle.header;
    requireValue(head.scope===scope && head.writer===idOf(head.pending),"The stored import identity does not match its private scope.");
    for (const {id,hash} of head.rows) requireValue(files.has(id) && G.WaffleFormat2.sha256(files.get(id))===hash,"Damaged private import member.");
    const read=path=>files.get(path);
    const checked=await G.WaffleProjectArchive.verifyClosure({manifestPath:manifest,read});
    requireValue(checked.version===head.projectVersion && checked.indexes.length,"The recovered import does not match its verified version.");
    const job=await worker();
    try {
      const member=path=>({path,bytes:read(path),sha256:G.WaffleFormat2.sha256(read(path))});
      const {project:model}=await job.run("closure",{record:member(manifest),full:false},member);
      const entries=[];
      for (const binding of checked.indexes) {
        const entry=G.WaffleImportSidecars.restore(binding);
        const originals=await G.WaffleImportSidecars.originalFiles(binding,r=>read(r.sourcePath));
        // These are privately verified bytes, not a grant on the original filesystem.
        delete entry.index;
        for (const [i,file] of originals.entries()) G.WaffleImportSidecars.retainCopy(entry.provenance.files[i],file.bytes);
        entries.push(entry);
      }
      const binary=new Map([...files].filter(([p])=>/^(assets|models)\//.test(p)));
      G.WaffleFolderProjectUI.retainRecoveryFiles(model,binary);
      const primary=entries.find(entry=>entry.scopeId===head.pending.id);
      requireValue(primary && primary.report.translator===head.pending.translator,"The recovered import is missing its original source scope.");
      const inputs=primary.provenance.files.map(({name,path,sha256,byteLength})=>({name,path,sha256,byteLength}));
      const pending={...head.pending,inputs,canCreateBesideSource:false};
      const claimed={...head,stamp:crypto.randomUUID(),session:G.WaffleAutosave?.session,kept:false};
      await scopes().write(scope,head.writer,head.stamp,claimed);
      const bindings=new Map(checked.indexes.map(b=>[b.ref.id,b]));
      const originals=new Map([...files].filter(([path])=>path.startsWith(".waffle/imports/") && path.endsWith("/source")));
      const record={head:claimed,queue:Promise.resolve(),binary,model,bindings,originals}; records.set(head.writer,record);
      let adopted=false;
      try {
        adopted=await host.restoreImportSession({pending,model,entries});
        if (adopted) record.revision=host.revision();
        return adopted;
      } finally {
        if (!adopted) {
          records.delete(head.writer);
          await scopes().write(scope,head.writer,claimed.stamp,{...head,stamp:crypto.randomUUID()});
        }
      }
    } finally { job.close(); }
  }
  async function finishReview(host,pendingId,commit=true) {
    const record=records.get(pendingId);
    if (!record || record.discardRevision===undefined) return true;
    const expected=record.discardRevision; delete record.discardRevision;
    if (!commit) return true;
    const same=()=>{
      if (pendingOf(host)?.id===pendingId) return host.revision()===expected;
      const s=(host?.sessions?.() || []).find(x=>x.imported?.id===pendingId);
      return !!s && s.revision===expected;
    };
    return serialized(record,async () => {
      if (!same() || !record.head) return false;
      clearTimeout(record.timer); record.timer=null;
      await scopes().write(scope,pendingId,record.head.stamp,null);
      record.head=null; record.revision=undefined; record.discardedAt=expected;
      discover(pendingId,false);
      if (!same() && pendingOf(host)?.id===pendingId) schedule(host);
      return same();
    });
  }
  async function resolveClose(host,pending,choice,deferDiscard=false,session=null) {
    const isInactive=()=>!!(session && host?.activeSession && session!==host.activeSession());
    const same=()=>isInactive() ? (!session.disposed && session.imported===pending) : pendingOf(host)===pending;
    const rev=()=>isInactive() ? session.revision : host.revision();
    if (!same() || !["save","keep","discard"].includes(choice)) return false;
    if (choice==="save") {
      if (session) return await LP.saveForClose(host,session) && (!session.imported || session.imported===pending);
      return await host.saveProject()!==false && !host.isDirty() && (!pendingOf(host) || pendingOf(host).id===pending.id);
    }
    const record=sessionRecord(pending);
    if (choice==="discard") { record.discardRevision=rev(); return deferDiscard || finishReview(host,pending.id); }
    if (!isInactive()) {
      if (!await flush(host)) return false;
    } else {
      const entries=WaffleKernelHost.get("importReports")?.retainedForSession?.(session.fileSession) || (pending.entry ? [pending.entry] : []);
      const ok=await serialized(record,async () => {
        if (!same()) return false;
        const r=rev();
        if (record.model===session.project && record.revision===r && record.head) return true;
        return checkpoint(record,pending,session.project,entries,r,same);
      });
      if (!ok) return false;
    }
    return serialized(record,async () => {
      if (!same() || record.revision!==rev() || !record.head) return false;
      const head={...record.head,kept:true,stamp:crypto.randomUUID()};
      await scopes().write(scope,pending.id,record.head.stamp,head);
      record.head=head;
      return same() && record.revision===rev();
    });
  }
  function review(host=G.WaffleNavHost,deferDiscard=false,session=null) {
    const inactive=!!(session && host?.activeSession && session!==host.activeSession());
    const pending=inactive ? session.imported : (session?.imported || pendingOf(host));
    if (!pending) return Promise.resolve(false);
    if (reviews.has(pending.id)) return reviews.get(pending.id);
    const revision=()=>session && session!==host.activeSession?.() ?
      session.authoredRevision ?? session.revision : G.WaffleProjectSession.authoredRevision(host);
    const shown=revision();
    const work=G.WaffleForeignDraftUI.closeChoice(pending).then(c=>revision()===shown && resolveClose(host,pending,c,deferDiscard,session))
      .catch(e=>{host.info?.(e.message);return false;}).finally(()=>reviews.delete(pending.id));
    reviews.set(pending.id,work); return work;
  }
  // Leaving the project (shell/project-io-staging/leave-project.js): the review only records its answer. Save saves now and Keep keeps
  // the recovery copy for later; Discard deletes the copy at the commit, so a later Cancel (or an open that fails)
  // keeps it. An answer holds for the authored revision it was given about: an edit made since asks again (a repour does not).
  const LP=G.WaffleLeaveProject, ANSWER="foreign-drafts";
  // The import a switch would ask to review: null when there is none or the switch asks nobody about it.
  const due=t=>{
    const pending=t.inactive ? t.session?.imported : pendingOf(t.host);
    const needs=t.inactive ? !!t.session?.needsForeignReview?.() : needsReview(t.host);
    return t.sameProject || t.settled || !pending || !needs ? null : pending;
  };
  LP?.register(ANSWER,{order:LP.order.foreign,
    unsaved:t=>!!due(t), label:()=>"the imported design",
    ask(t) {
      const host=t.host, pending=due(t);
      if (!pending) return true;
      const held=t.answers.get(ANSWER);
      if (held?.id===pending.id && held.revision===t.revision) return true;
      if (held?.discard) delete held.record.discardRevision;
      return review(host,true,t.session || null).then(ok=>{
        if (!ok) return false;
        const record=sessionRecord(pending);
        t.answers.set(ANSWER,{id:pending.id,pending,record,revision:t.revision,discard:record.discardRevision!==undefined});
        return true;
      });
    },
    keep(t) { const held=t.answers.get(ANSWER); if (held?.discard) delete held.record.discardRevision; },
    commit(t) {
      const held=t.answers.get(ANSWER);
      if (!held) return;
      const {record,id}=held;
      if (held.discard) {
        delete record.discardRevision;
        serialized(record,async()=>{
          clearTimeout(record.timer); record.timer=null;
          if (!record.head) return;
          await scopes().write(scope,id,record.head.stamp,null);
          record.head=null; record.revision=undefined; discover(id,false);
        }).catch(e=>t.host.info?.(e.message));
      }
      release(held.pending);
    }});
  function beforeUnload(event) { if (anyNeedsReview(G.WaffleNavHost)) {event.preventDefault();event.returnValue="";} }
  let lastSession;
  G.WaffleNavCommon?.ready(host=>host.on?.("import-session",()=>{
    const p=pendingOf(host), previous=lastSession;
    lastSession=p;
    if (previous && previous.id!==p?.id && !openImportIds(host).has(previous.id)) {
      // Conversion adopts the target before its acknowledged Save retires the old record.
      // Release large model/source references after that operation or an ordinary replacement/close.
      const releasePrevious=()=>{if (!openImportIds(host).has(previous.id)) release(previous);};
      const saving=previous.operation?.promise;
      if (saving) saving.then(releasePrevious,releasePrevious); else releasePrevious();
    }
    if (G.WaffleHost) host.syncHostDirty?.();
    else if (anyNeedsReview(host)) G.addEventListener?.("beforeunload",beforeUnload);
    else G.removeEventListener?.("beforeunload",beforeUnload);
  }));
  return Object.freeze({begin,bindSource,needsReview,anyNeedsReview,schedule,configure,flush,park,flushParked,retire,release,available,restore,review,resolveClose,finishReview,
    discard:async head=>{requireValue(head.scope===scope,"Invalid imported draft.");await scopes().write(scope,head.writer,head.stamp,null);discover(head.writer,false);}});
})();
