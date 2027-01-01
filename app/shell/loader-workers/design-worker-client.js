"use strict";
// Query, Find and schematic connectivity share one committed design mirror.
if (!globalThis.WaffleI18n && typeof require === "function") require("../prefs-theme-i18n/i18n.js");
globalThis.WaffleDesignWorker = (() => {
  const G = globalThis, clients = new WeakMap();
  const t = G.WaffleI18n.define({
    "faults.design": "Search, navigation and the schematic checks stopped working.",
    "faults.design_find": "Find and Replace stopped working for this search.",
    "faults.design_query": "Search stopped working for this query.",
    "faults.design_compare": "The comparison of the schematic with the board stopped working.",
    "faults.design_creepage": "The creepage check stopped working.",
    "faults.design_navigator": "The Navigator stopped working.",
    "faults.design_nets": "The list of nets stopped working.",
    "faults.design_connections": "The connections between sheets stopped working.",
    "faults.design_insights": "The insights of the schematic stopped working.",
    "faults.design_checks": "The schematic checks stopped working.",
    "faults.design_live": "The live connections of the schematic stopped working."
  });
  // What a request is about: one search, or one reading of one sheet or board.
  const SAYS = {"eco-compare":"faults.design_compare","pcb-creepage-evidence":"faults.design_creepage","schematic-navigator":"faults.design_navigator",
    "schematic-nets":"faults.design_nets","schematic-connections":"faults.design_connections","schematic-insights":"faults.design_insights","schematic-live":"faults.design_live",
    "schematic-wires":"faults.design_live"};
  function subject({operation,args}) {
    const says = operation === "schematic-live" && args.check ? "faults.design_checks" : SAYS[operation] ?? (operation.startsWith("find-") ? "faults.design_find" : "faults.design_query");
    return {id:[says,operation,args.docId ?? args.documentId ?? args.boardId ?? "",args.query ?? args.options?.query ?? ""].join(" "),says:t(says)};
  }
  const batchSize = 64, sliceMs = 3, timeoutMs = 60000;
  const abort = () => Object.assign(Error("The design request was cancelled."), {name:"AbortError"});
  const tick = () => new Promise(resolve => setTimeout(resolve,0));
  const now = () => G.performance?.now?.() ?? Date.now();
  const journal = () => G.WaffleJournal;
  // A journal record committed without an editor revision (Undo store sync, disk or peer) moves the mirror too.
  function position(host, epoch) {
    const store = journal();
    return {project:host.project(), ...G.WaffleProjectSession.designMark(host), disk:store?.reconciledVersion?.(), recorded:store?.recordedVersion?.(), epoch};
  }
  // The requests whose readers use nothing of poured copper: a sheet's own and the comparison of the sheets with a board
  // (tests/workers/design-worker-packed.cjs asks each of a board that notes who reads its copper). They go on over a
  // refill that lands, unless their caller follows the revision itself (Navigator, nets, connections: isCurrent), and
  // read a mirror that is behind in copper alone, when the journal proves that only copper changed: its settled count
  // stands, and so does the authored revision. A refill can do more and say nothing of it (an imported pour's hatch tracks leave the
  // board's objects): until the journal has recorded it nothing is proved, and the full revision counts. Any other request
  // (Query, Find, creepage) may meet a poured region, and reads the design with its copper as it is now.
  const readsCopper = operation => !operation.startsWith("schematic-") && operation !== "eco-compare";
  function same(a,b,copper=true) {
    return a && a.project === b.project && (a.revision === b.revision || !copper && G.WaffleProjectSession.sameDesign(a,b)) && a.disk === b.disk && a.recorded === b.recorded && a.epoch === b.epoch;
  }
  function* rows(type, values, index) {
    for (let at=0; at<values.length; at+=batchSize) yield {type,index,rows:values.slice(at,at+batchSize)};
  }
  // No reader of the mirror (Query, Find, schematic connectivity and insights, ECO, creepage evidence) reads a
  // poured region's copper: the worker loads no pour engine to decode it. A region travels with its fields and
  // without its copper (data, arcs), which are never read here: a region the pour engine holds as runs would
  // otherwise be joined and encoded as text to be sent.
  function region(r) {
    if (!r || typeof r !== "object") return r;
    const o = {};
    for (const k of Object.keys(r)) o[k] = k === "data" || k === "arcs" ? null : r[k];
    return o;
  }
  function fieldsOf(doc) {
    const {items, ...fields} = doc, drawing = fields.pcbDrawing; void items;
    if (Array.isArray(drawing?.pours)) fields.pcbDrawing = {...drawing, pours: drawing.pours.map(region)};
    return fields;
  }
  // A board's fields without its objects, for a document the worker already holds. Poured regions are
  // replaced, never edited, by the pour engine: the ones the worker has from the last stream (sent)
  // are named by their place in it, and only the new ones travel.
  function fieldsMessage(index, doc, version, sent) {
    const {items, ...fields} = doc, pours = fields.pcbDrawing?.pours; void items;
    let regions;
    if (Array.isArray(pours) && sent) {
      const places = new Map(), keep = new Int32Array(pours.length), fresh = [];
      sent.forEach((region, place) => places.set(region, place));
      pours.forEach((r, place) => {
        const held = places.get(r);
        keep[place] = held ?? -1;
        if (held === undefined) fresh.push(region(r));
      });
      fields.pcbDrawing = {...fields.pcbDrawing, pours: null};
      regions = {keep, fresh};
      return {type:"fields",index,fields,pours:version?.pours,regions};
    }
    return {type:"fields",index,fields:fieldsOf(doc),pours:version?.pours,regions};
  }
  const regionsOf = doc => Array.isArray(doc.pcbDrawing?.pours) ? doc.pcbDrawing.pours.slice() : null;
  // The versions of every document. A folder opened and not yet edited has them before its first Undo baseline, which
  // starts at the same ones if nothing changed: a mirror sent before the first edit is then brought up to date after
  // it, not sent again. A baseline that starts at others (its floor) says nothing of the objects sent before it.
  function versionsOf(store, project) {
    const committed = store?.projectDocumentVersions?.(project,true);
    if (committed) return {versions:committed,cold:false};
    const versions = project.documents.map(doc => store?.verifiedDocumentVersions?.(doc,project));
    return versions.every(Boolean) ? {versions,cold:true} : {versions:null,cold:false};
  }
  function* snapshot(where, previous, next, generation) {
    const {project,revision} = where, store = journal();
    const old = previous?.where.project === project ? previous : null;
    const {versions,cold} = versionsOf(store,project);
    const stamp = versions?.[0], family = store?.familyVersion?.();
    const gap = !stamp || !old?.stamp || stamp.floor !== old.stamp.floor;
    // (The journal has no record of what an unedited folder loads into its project: a revision's chunks.)
    const metadata = gap || old.cold && !cold || old.where.disk !== where.disk || old.where.epoch !== where.epoch ||
      stamp.project !== old.stamp.project || stamp.parameters !== old.stamp.parameters || family !== old.family;
    const library = !stamp || !old?.stamp || stamp.library !== old.stamp.library;
    const ids = project.documents.map(doc => doc.id);
    let fields;
    if (metadata) {
      // Read-only design searches and topology use the authored owners, not the
      // file bytes stored alongside them in the project's attachment dictionary.
      const {documents, library, blobs, ...rest} = project;
      fields = rest;
    }
    yield {type:"begin",generation,reset:!old,revision,ids,fields,library,assembly:stamp?.assembly,
      hierarchy:store?.hierarchyVersion?.(project)};
    if (library) yield* rows("definitions",project.library || []);
    for (const [index,doc] of project.documents.entries()) {
      const version = versions?.[index], before = old?.cold && gap ? undefined : old?.documents.get(doc.id);
      const sameDoc = before?.doc === doc && before.version && version;
      const sameFields = sameDoc && before.version.outer === version.outer && before.version.pours === version.pours;
      const itemsChanged = !sameDoc || before.version.items !== version.items || gap && before.items !== doc.items;
      const edits = sameDoc && itemsChanged && !gap && store.orderedItemChanges?.(doc,before.version.seq,id=>before.ids.has(id));
      if (!sameDoc || itemsChanged && !edits) {
        const ids = new Set(), regions = regionsOf(doc);
        yield {type:"document",index,fields:fieldsOf(doc),pours:version?.pours};
        for (const batch of rows("items",doc.items || [],index)) {
          for (const row of batch.rows) ids.add(row.id);
          yield batch;
        }
        next.documents.set(doc.id,{doc,version,ids,items:doc.items,regions});
        continue;
      }
      const entry = {doc,version,ids:before.ids,items:doc.items,regions:before.regions};
      next.documents.set(doc.id,entry);
      // Its fields changed and its objects did not (a refill, a board setting): the worker keeps the
      // objects it has, with their indexes, and takes the fields in place.
      if (!sameFields) {
        // (Noted as they are sent: a refill can land before the stream goes on.)
        entry.regions = regionsOf(doc);
        yield fieldsMessage(index,doc,version,before.regions);
      }
      if (edits) {
        const added = new Set(edits.append.map(row=>row.id)), changes = [];
        // An object added and taken away again since the last stream never reached the worker: there is nothing to remove.
        for (const id of edits.change.ids) if (!added.has(id) && (edits.change.items.has(id) || before.ids.has(id)))
          changes.push([id,edits.change.items.get(id) ?? null]);
        yield* rows("updates",changes,index);
        yield* rows("appends",edits.append,index);
        // Change the cursor's membership only after the whole transaction is posted.
        next.membership.push(() => {
          for (const [id,row] of changes) if (!row) entry.ids.delete(id);
          for (const id of added) entry.ids.add(id);
        });
      }
    }
    next.stamp=stamp;next.family=family;next.cold=cold;
  }

  function client(host) {
    let worker=null, mirror=null, filling=null, heldProject=null, epoch=0, generation=0, sequence=0, heard=null, kept=null;
    const embedded=G.location?.protocol==="file:" && !G.WaffleHost;
    const jobs=new Map(), warmedKeys=new Set();
    const current = (where,copper) => same(where,position(host,epoch),copper) && !host.drag?.()?.before;
    // A drag moves objects that no edit has recorded: nothing is read from the project then. A copy that was sent before it
    // stands, and so does what is found in it, for a caller that shows it only after the drag (inDrag). A caller that
    // compares the versions of all that its request reads (stands) decides alone: any other edit leaves its answer too.
    const holds = job => job.stands ? job.where.project === host.project() && job.where.epoch === epoch && job.stands() :
      same(job.where,position(host,epoch),job.copper) && job.isCurrent?.() !== false;
    const canHear = job => holds(job) && (job.inDrag || job.stands || !host.drag?.()?.before);
    // The worker and its copy of the design are let go by the rule of WaffleHoldings, and replaced when they are lost;
    // the next request sends the design again. A warm that waits for its delay needs them. (bytes: fitted to designs of 400,
    // 24,000 and 72,000 objects.)
    const mirrored=()=>(filling || mirror)?.where.project || heldProject;
    const service=G.WaffleJobHost.lasting({
      service:{id:"design-worker",owner:"app",recovery:"rebuild",restarts:1,name:"design worker",
        says:t("faults.design")},
      holding:{of:mirrored,needed:()=>!!warmTimer,bytes:()=>6e6+1e3*(mirrored()?.documents || []).reduce((n,doc)=>n+(doc.items?.length || 0),0)},
      subject, start, silenceMs:()=>timeoutMs, revision:()=>host.revision?.()
    });
    function finish(job,error,result) {
      if (!jobs.delete(job.id)) return;
      if (error) job.drop(error); else job.answer(result);
    }
    function cancel(job,error=abort()) {
      try {if (job.sent) worker?.postMessage({type:"cancel",id:job.id});}
      catch { /* The worker already stopped. */ }
      finish(job,error);
    }
    // The journal took a record without an editor edit while the job ran: no change event follows, so the caller
    // would wait for an answer nobody asks for again. A job its caller still wants is asked again as things are now.
    function askAgain(job) {
      const at=position(host,epoch);
      if (same(at,job.where) || !current(at) || !(job.stands ? holds(job) :
        same({...at,disk:job.where.disk,recorded:job.where.recorded},job.where,job.copper) && job.isCurrent?.()!==false)) return false;
      if (job.sent) worker?.postMessage({type:"cancel",id:job.id});
      heard(job);
      ask(job);
      return true;
    }
    let warmTimer=0, warmController=null, warmKey="";
    const cancelWarm=()=>{
      if (warmTimer) { clearTimeout(warmTimer); warmTimer=0; }
      if (warmController) { warmController.abort(); warmController=null; }
      warmKey="";
    };
    // One worker, for lasting: run(job) sends the design's changes and then the request. A new worker has nothing, so its
    // first request sends the whole design. If it is still the same design, it goes under the generation it had: a page of
    // a search that is still shown (its cursor) goes on from where it was.
    function start(...tell) {
      const made = G.WaffleWorkerPool.start("shell/loader-workers/design-worker.js","WaffleDesignWorkerSource");
      return made?.then ? made.then(opened=>open(opened,...tell)) : open(made,...tell);
    }
    function open(opened,begun,gone) {
      if (!opened) throw Error("The design worker could not start.");
      worker=opened;heard=begun;
      let ended=null;
      function close(error) {
        if (ended) return;
        ended=error || abort();
        opened.terminate();
        if (mirror) kept={where:mirror.where,generation:mirror.generation};
        worker=null;mirror=null;filling=null;heldProject=null;
        warmedKeys.clear();
        // (Under a new number: what is still on its way for the old one says nothing.)
        for (const job of [...jobs.values()]) if (job.refuse) {
          const refuse=job.refuse;
          jobs.delete(job.id);jobs.set(job.id=++sequence,job);job.refuse=null;
          refuse(ended);
        }
      }
      const lost = message => gone(Object.assign(Error(message || "The design worker stopped."),{code:"worker-lost"}));
      const failed = event => {event.preventDefault?.();lost(event.message);};
      opened.onerror=failed;opened.onmessageerror=failed;
      opened.onmessage=({data})=>{
        if (ended) return;
        if (data.type==="sync-error") {lost(data.error);return;}
        const job=jobs.get(data.id);
        if (!job || data.generation!==job.generation) return;
        if (!canHear(job)) {if (!askAgain(job)) cancel(job);return;}
        // The worker stops what it runs when newer copper is sent for another request.
        if (data.name==="AbortError" && askAgain(job)) return;
        if (data.type==="progress") {
          try { job.onProgress?.(data.result); }
          catch (error) { cancel(job,error); }
        } else if (data.type==="result") {
          if (data.error) {jobs.delete(job.id);job.refuse(Object.assign(Error(data.error),{name:data.name || "Error"}));return;}
          job.span?.ready();
          finish(job,null,data.result);
        }
      };
      return {close,run:job=>ended ? Promise.reject(ended) : new Promise((resolve,reject)=>{job.answer=resolve;job.refuse=reject;ask(job);})};
    }
    // The copy of the design a request reads: one that is being sent, the one the worker holds, or a new one.
    function seed(where,copper) {
      for (const held of [filling,mirror]) if (same(held?.where,where,copper)) return held;
      const next={where,generation:same(kept?.where,where) ? kept.generation : ++generation,documents:new Map(),membership:[]};
      filling=next;
      const messages=snapshot(where,mirror,next,next.generation);
      function wanted() {
        if (filling!==next) return false;
        for (const job of jobs.values()) if (job.where===where && current(where,job.copper) && job.isCurrent?.()!==false) return true;
        return false;
      }
      next.promise=(async()=>{
        let opened;
        try {
          if (!wanted()) throw abort();
          opened=worker;
          let row;
          do {
            if (worker!==opened || !wanted()) throw abort();
            const until=now()+sliceMs;
            do {
              row=messages.next();
              if (row.done) break;
              opened.postMessage(row.value);
            } while (now()<until);
            if (!row.done) await tick();
          } while (!row.done);
          if (!wanted()) throw abort();
          opened.postMessage({type:"commit",generation:next.generation});
          for (const update of next.membership) update();
          delete next.membership;
          mirror=next;
          return next.generation;
        } catch (error) {
          if (opened && worker===opened) opened.postMessage({type:"discard",generation:next.generation});
          throw error;
        } finally {
          if (filling===next) filling=null;
        }
      })();
      return next;
    }
    // Nothing asked of the design that was shown is answered. (Another project's worker is let go: WaffleHoldings.shown.)
    host.on?.("replace",detail=>{epoch++;cancelWarm();warmedKeys.clear();kept=null;for (const job of jobs.values()) cancel(job);if (!detail?.sameProject && !worker) service.close();});
    host.on?.("folder-owner",()=>{epoch++;cancelWarm();warmedKeys.clear();for (const job of jobs.values()) cancel(job);});
    host.on?.("change",()=>{cancelWarm();warmedKeys.clear();for (const job of jobs.values())
      if (!holds(job)) cancel(job);});
    host.on?.("document",()=>{cancelWarm();});
    host.on?.("panes",()=>{cancelWarm();});
    function ask(job) {
      jobs.delete(job.id);
      const id=job.id=++sequence;
      job.where=position(host,epoch);job.sent=false;job.generation=undefined;
      jobs.set(id,job);
      const copy=seed(job.where,job.copper);
      job.where=copy.where;
      copy.promise.then(generation=>{
        if (!jobs.has(id)) return;
        if (!canHear(job)) {if (!askAgain(job)) cancel(job);return;}
        job.generation=generation;
        job.span?.start();
        worker.postMessage({type:"run",id,generation,operation:job.operation,args:job.args,...(job.coalesce && {coalesce:true})});
        job.sent=true;
      }).catch(error=>{if (jobs.has(id) && !askAgain(job)) finish(job,error);});
    }
    function run(operation,args,{signal,isCurrent,onProgress,coalesce,inDrag,stands}={}) {
      const where=position(host,epoch);
      if (!where.project || !current(where) || signal?.aborted || isCurrent?.()===false) return Promise.reject(abort());
      heldProject=where.project;
      const span=G.WaffleDiagnostics?.performance?.queue("workers","request",operation), stop=()=>cancel(job);
      const job={id:++sequence,where,operation,copper:readsCopper(operation),args,coalesce,inDrag,stands,isCurrent,onProgress,span,drop:null,answer:null,refuse:null};
      jobs.set(job.id,job);
      signal?.addEventListener("abort",stop,{once:true});
      const answer=service.run(job);
      job.drop=answer.drop;
      const end=how=>{jobs.delete(job.id);signal?.removeEventListener("abort",stop);span?.end(how);};
      answer.then(()=>end("completed"),error=>end(error?.name==="AbortError" ? "cancelled" : "failed")); // silent: probe (the caller has the error, from answer)
      return answer;
    }
    // Lazily warm only the opened sheet or PCB's lightweight part/net partitions on idle.
    function warm(docId, {delayMs = 600} = {}) {
      const targetDoc = docId ? host.project?.()?.documents?.find(d => d.id === docId) : host.doc?.();
      if (!targetDoc || (targetDoc.kind !== "pcb" && targetDoc.kind !== "schematic") || !targetDoc.items?.length) {
        cancelWarm();
        return;
      }
      const where = position(host, epoch);
      const instanceId = G.WaffleNavCommon?.paletteInstance?.(host, targetDoc.id) || undefined;
      const key = `${epoch}:${where.revision ?? ""}:${where.disk ?? ""}:${where.recorded ?? ""}:${targetDoc.id}:${instanceId ?? ""}:${targetDoc.items.length}`;
      if (warmedKeys.has(key)) return;
      if (warmKey === key && (warmTimer || warmController)) return;
      cancelWarm();
      warmKey = key;
      const isShown = doc => host.doc ? (host.doc() === doc || !!host.panes?.()?.some?.(p => p.docId === doc.id)) : !!host.project?.()?.documents?.includes(doc);
      const fire = () => {
        warmTimer = 0;
        const live = docId ? host.project?.()?.documents?.find(d => d.id === docId) : host.doc?.();
        if (!live || live !== targetDoc || !isShown(live) || host.drag?.()?.before) { warmKey = ""; return; }
        const ctrl = warmController = new AbortController();
        run("query-warm", {documentId: live.id, ...(instanceId && {instanceId}), kinds: ["part", "net"]}, {
          signal: ctrl.signal,
          coalesce: true,
          isCurrent: () => warmController === ctrl && isShown(live) && !host.drag?.()?.before
        }).then(res => {
          if (warmController === ctrl) {
            if (res?.warmed?.length) {
              if (warmedKeys.size >= 32) warmedKeys.clear();
              warmedKeys.add(key);
            }
            warmController = null;
            warmKey = "";
          }
        }, () => {
          if (warmController === ctrl) { warmController = null; warmKey = ""; }
        });
      };
      warmTimer = setTimeout(fire, delayMs);
    }
    return {run, warm, cancelWarm};
  }
  function run(host,operation,args,options) {
    let c=clients.get(host);
    if (!c) { c=client(host);clients.set(host,c); }
    return c.run(operation,args,options);
  }
  function warm(host,docId,options) {
    if (!host) return;
    let c=clients.get(host);
    if (!c) { c=client(host);clients.set(host,c); }
    c.warm(docId,options);
  }
  function cancelWarm(host) {
    if (!host) return;
    clients.get(host)?.cancelWarm();
  }
  return Object.freeze({run,warm,cancelWarm,readsCopper});
})();
