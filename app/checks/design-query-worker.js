"use strict";
// The compute worker supplies a committed project mirror; Query uses its usual service.
globalThis.AtriumDesignQueryWorker = (() => {
  const G = globalThis;
  async function run(operation,args,{project,generation,signal,progress,store} = {}) {
    args = args || {};
    const S = G.AtriumQueryService;
    const {query,documentId,instanceId,fields,limit,cursor,preview} = args;
    // The editor revision can stay the same while native owners load or reconcile.
    const options = {project,revision:generation,signal,store,enabled:true,documentId,instanceId};
    if (operation === "query-fields") {
      const kind = args.kind, prefix = typeof args.prefix === "string" ? args.prefix : "", lower = prefix.toLowerCase();
      const options = G.AtriumQueryFields.complete(project,{kind,prefix})
        .filter(f => f.id.toLowerCase() !== lower).slice(0,8)
        .map(f => ({label:f.id,detail:[f.label !== f.id && f.label,f.unit].filter(Boolean).join(" · "),insert:f.id + " "}));
      return {options};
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
          return G.AtriumDesignQueryIndex.yieldTask();
        }
      })});
      return hints ? {...result,hints} : result;
    }
    if (operation === "query-selection") {
      const idx = store?.documentIndex?.(documentId);
      const doc = Number.isInteger(idx) ? project?.documents?.[idx] : project?.documents?.find(d => d.id === documentId);
      if (!doc) return {status:"error",complete:false,diagnostic:{code:"document",message:"Choose an available design document."}};
      const result = await S.selection(query,options);
      if (!result.complete) return {status:result.status,complete:false,diagnostic:result.diagnostic};
      const ids = new Set(), nets = [];
      for (const row of result.rows) {
        if (row.kind === "net") nets.push(row.id.slice(4));
        else ids.add(row.ownerId ?? row.id);
      }
      if (nets.length) {
        const defs = new Map((project.library || []).map(d => [d.id,d]));
        const occurrence = result.rows[0]?.instanceId;
        for (const {ids:members} of G.AtriumCrossProbe.netObjectsBatch(doc,defs,nets,{project,instanceId:occurrence,idsOnly:true}).values())
          for (const id of members) ids.add(id);
      }
      return {status:"complete",complete:true,ids:[...ids],documentName:doc.name,snapshotId:result.snapshotId};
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
          await G.AtriumDesignQueryIndex.yieldTask();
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
