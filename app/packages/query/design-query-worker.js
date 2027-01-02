"use strict";
// The compute worker supplies a committed project mirror; Query uses its usual service.
globalThis.WaffleDesignQueryWorker = (() => {
  const G = globalThis;
  // The mirror's library is replaced, never edited in place: one map of it serves every request until then, and with it
  // the one geometry of each board, which follows the mirror's journal.
  const maps = new WeakMap(), empty = [];
  function definitionsOf(project) {
    const library = project?.library || empty;
    if (!maps.has(library)) maps.set(library,new Map(library.map(d => [d.id,d])));
    return maps.get(library);
  }
  async function run(operation,args,{project,generation,signal,progress,store} = {}) {
    args = args || {};
    const S = G.WaffleQueryService;
    const {query,documentId,instanceId,fields,limit,cursor,preview} = args;
    // The editor revision can stay the same while native owners load or reconcile.
    const options = {project,revision:generation,signal,store,enabled:true,documentId,instanceId,libraryMap:definitionsOf(project)};
    if (operation === "query-warm") {
      const idx = store?.documentIndex?.(documentId);
      const doc = Number.isInteger(idx) ? project?.documents?.[idx] : project?.documents?.find(d => d.id === documentId);
      if (!doc || (doc.kind !== "pcb" && doc.kind !== "schematic") || !doc.items?.length) return {documentId:doc?.id ?? documentId,warmed:[]};
      const warmed = [], defs = definitionsOf(project);
      const ctx = G.WaffleDesignQuery.context(project,doc,{defs,revision:generation,store,instanceId});
      for (const kind of Array.isArray(args.kinds) && args.kinds.length ? args.kinds : ["part","net"]) {
        if (typeof kind !== "string") continue;
        if (signal?.aborted) throw Object.assign(new Error("The query was cancelled."), {name:"AbortError"});
        const compiled = G.WaffleDesignQuery.compile(kind,ctx);
        if (!compiled.ok) continue;
        const built = await G.WaffleDesignQueryIndex.documentIndex(project,doc,ctx,compiled.plan,{revision:generation,store,signal,instanceId});
        if (signal?.aborted) throw Object.assign(new Error("The query was cancelled."), {name:"AbortError"});
        if (!built?.diagnostic) warmed.push(kind);
      }
      return {documentId:doc.id,warmed};
    }
    if (operation === "query-fields") {
      const kind = args.kind, prefix = typeof args.prefix === "string" ? args.prefix : "", lower = prefix.toLowerCase();
      const options = G.WaffleQueryFields.complete(project,{kind,prefix})
        .filter(f => f.id.toLowerCase() !== lower).slice(0,8)
        .map(f => ({label:f.id,detail:[f.label !== f.id && f.label,f.unit].filter(Boolean).join(" · "),insert:f.id + " "}));
      return {options};
    }
    // The Query panel's lint notes: parsing, compiling and the project's names stay off the editor thread.
    if (operation === "query-lint") {
      const doc = documentId ? (project?.documents || []).find(d => d.id === documentId) || null : null;
      const result = G.WaffleQueryLint.lint(typeof query === "string" ? query : "", {project,doc,revision:generation,store,context:"read"});
      const issues = (result?.issues || []).filter(i => i.severity === "warning" || i.severity === "info").slice(0,2)
        .map(({severity,code,message}) => ({severity,code,message}));
      return {issues};
    }
    if (operation === "query-search") {
      let hints, page;
      const result = await S.searchInWorker(query,{...options,fields,limit,cursor,presentation:true,...(preview && {
        onPrepared:prepared => { if (prepared.length) hints = prepared; },
        onProgress:update => { page = update; },
        yieldTask:() => {
          if (hints || page) {
            progress({hints,page});
            hints = page = undefined;
          }
          return G.WaffleDesignQueryIndex.yieldTask();
        }
      })});
      return hints ? {...result,hints} : result;
    }
    if (operation === "query-selection") {
      const lookupDoc = id => {
        if (id == null) return null;
        const idx = store?.documentIndex?.(id);
        return Number.isInteger(idx) ? project?.documents?.[idx] : project?.documents?.find(d => d.id === id);
      };
      let doc = lookupDoc(documentId);
      if (documentId != null && !doc) return {status:"error",complete:false,diagnostic:{code:"document",message:"Choose an available design document."}};
      const result = await S.selection(query,options);
      if (!result.complete) return {status:result.status,complete:false,diagnostic:result.diagnostic};
      if (!doc) doc = lookupDoc(result.rows[0]?.documentId);
      const ids = new Set(), nets = [];
      for (const row of result.rows) {
        if (row.kind === "net") nets.push(row.id.slice(4));
        else ids.add(row.ownerId ?? row.id);
      }
      if (nets.length && doc) {
        const defs = definitionsOf(project);
        const occurrence = instanceId ?? result.rows.find(r => r.kind === "net")?.instanceId ?? result.rows[0]?.instanceId;
        for (const {ids:members} of G.WaffleCounterparts.netObjectsBatch(doc,defs,nets,{project,instanceId:occurrence,idsOnly:true}).values())
          for (const id of members) ids.add(id);
      }
      return {status:"complete",complete:true,ids:[...ids],documentName:doc?.name ?? "Project",snapshotId:result.snapshotId};
    }
    if (operation === "query-saved") {
      const result = S.list(options);
      if (!result.complete || !result.records.length) return result;
      const records = [], names = new Map(), documents = new Map((project.documents || []).map(doc => [doc.id,doc.name]));
      for (const {name} of result.records) {
        const key = (name ?? "").toLowerCase();
        names.set(key,(names.get(key) ?? 0)+1);
      }
      let until = G.performance.now()+6;
      for (const record of result.records) {
        if (G.performance.now() >= until) {
          await G.WaffleDesignQueryIndex.yieldTask();
          signal?.throwIfAborted?.();
          if (signal?.aborted) throw Object.assign(new Error("The query was cancelled."), {name:"AbortError"});
          until = G.performance.now()+6;
        }
        const planned = await S.plan({savedQueryId:record.id},options);
        const {documentId} = record.scope;
        records.push({...record,diagnostic:planned.diagnostic,duplicateName:names.get((record.name ?? "").toLowerCase()) > 1,
          documentName:documentId ? documents.get(documentId) ?? "Missing document" : "Project"});
      }
      return {...result,records};
    }
    throw Error("Unknown design query operation.");
  }
  return Object.freeze({run});
})();
