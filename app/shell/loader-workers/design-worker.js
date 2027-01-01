"use strict";
// A stream publishes one revision atomically. Searches keep their projection
// caches across journal deltas and cannot read an in-progress mirror.
// A board's items are held packed (kernel/model/packed-board.js): doc.items lists their views.
(() => {
  const G=globalThis;
  let project=null, documents=new Map(), byDocument=new WeakMap(), sheetEntries=new WeakMap();
  let generation=0, revision, library=0, metadata=0, hierarchy, pending=null, writes=Promise.resolve();
  let cache=Object.create(null), projectCache={};
  const jobs=new Map(), latest=new Map(), dispatchTurns=new Map();
  const cancelled=()=>Object.assign(Error("The design request was cancelled."),{name:"AbortError"});
  const historyLimit=8192;
  importScripts("../../kernel/trace/kernel-host.js", "../../kernel/journal/fixed-journal.js");
  const store=G.WaffleFixedJournal({
    root:()=>project,
    outer:()=>metadata,
    libraryVersion:()=>library,
    hierarchyVersion:p=>p===project ? hierarchy : null,
    documentIndex:id=>documents.get(id)?.index,
    documentVersions(doc,p=project){return p===project ? byDocument.get(doc)?.version : null;},
    itemPositions:doc=>byDocument.get(doc)?.positions,
    changed:(doc,since,limit)=>store.recordedChanges(doc,since,limit),
    recordedChanges(doc,since,limit=2000){
      const entry=byDocument.get(doc),seq=generation;
      if (!entry || since==null || since<entry.floor || since>seq) return {seq,ids:null,items:null};
      const ids=new Set(),items=new Map();
      for (const row of entry.history) if (row.generation>since) {
        for (const id of row.ids) {
          ids.add(id);
          if (ids.size>limit) return {seq,ids:null,items:null};
        }
      }
      for (const id of ids) {
        const offset=entry.positions.get(id);
        if (offset!==undefined) items.set(id,doc.items[offset]);
      }
      return {seq,ids,items};
    },
    // As the editor's journal: each edited item with its row as it was at `since` (undefined when
    // absent then) and whether it is present now. A mirror row is its own recorded value.
    recordedSides(doc,since,limit=2000){
      const entry=byDocument.get(doc),seq=generation;
      if (!entry || since==null || since<entry.floor || since>seq) return {seq,sides:null};
      const first=new Map();
      for (const row of entry.history) if (row.generation>since) {
        for (const [id,was] of row.was) {
          if (first.has(id)) continue;
          if (first.size>=limit) return {seq,sides:null};
          first.set(id,was);
        }
      }
      const sides=[];
      for (const [id,was] of first) {
        const offset=entry.positions.get(id),item=offset===undefined ? null : doc.items[offset];
        if (was!==undefined || item) sides.push({item:item ?? was,was,now:undefined,present:!!item});
      }
      return {seq,sides};
    },
    onlyRecordedItemUpdates(doc,since,matches){
      const entry=byDocument.get(doc);
      if (!entry || since==null || since<entry.floor || since>generation) return false;
      let found=false;
      for (const row of entry.history) if (row.generation>since) {
        if (!row.before) return false;
        for (const [id,previous] of row.before) {
          const current=doc.items[entry.positions.get(id)];
          if (!current || !matches(previous,current)) return false;
          found=true;
        }
      }
      return found;
    },
    sheetEntry(p,doc){
      const v=store.documentVersions(doc,p);
      if (!v || doc.kind!=="schematic") return null;
      let entry=sheetEntries.get(doc);
      if (entry?.v.items!==v.items || entry.v.library!==v.library || entry.v.outer!==v.outer) {
        entry={v,projectCache};
        sheetEntries.set(doc,entry);
      }
      return entry;
    }
  });
  function edit(entry, update, at) {
    const changed=new Set(), removed=new Set(), before=new Map(), was=new Map(), past=[];
    const {doc:{items},board}=entry;
    for (const [id,row] of update.changes || []) {
      const offset=entry.positions.get(id);
      if (offset===undefined) throw Error("A design mirror update has no source row.");
      const item=items[offset];
      if (row) {
        // Hierarchy indexes retain live item references. The writer waits for
        // running requests before applying the same in-place edit as Undo.
        const same=item.id===id && row.id===id, copy=board ? board.replace(item,row) : {...item};
        if (same) before.set(id,copy);
        was.set(id,copy);
        if (board) past.push(copy);
        else {
          for (const key of Object.keys(item)) if (!Object.hasOwn(row,key)) delete item[key];
          Object.assign(item,row);
        }
      } else {
        // A removed row is no longer edited: it is its own value as it was.
        was.set(id,item);
        removed.add(id);
        entry.positions.delete(id);
      }
      changed.add(id);
    }
    if (removed.size) {
      let tail=0;
      for (const row of items) if (!removed.has(row.id)) {
        items[tail]=row;
        entry.positions.set(row.id,tail++);
      } else if (board) past.push(row);
      items.length=tail;
    }
    for (const plain of update.append || []) {
      const row=board ? board.add(plain) : plain;
      entry.positions.set(row.id,items.length);
      items.push(row);
      changed.add(row.id);
      if (!was.has(row.id)) was.set(row.id,undefined);
    }
    if (!changed.size) return;
    entry.items=at;
    const updatesOnly=before.size===changed.size && !removed.size && !update.append?.length;
    // was: every changed row as it was before this step (undefined: not on the board then).
    // past: the packed rows only this step still hands out.
    entry.history.push({generation:at,ids:changed,before:updatesOnly ? before : null,was,past});
    entry.historyRows+=changed.size;
    while (entry.historyRows>historyLimit) {
      const old=entry.history.shift();
      entry.floor=old.generation;
      entry.historyRows-=old.ids.size;
      for (const row of old.past) board.release(row);
    }
  }
  // A document's fields replaced in place, its objects and their history kept. Poured regions the
  // sender did not send again are the ones held here, by their place in the previous list.
  function refield(entry, update, at) {
    const doc=entry.doc, fields=update.fields, regions=update.regions;
    if (regions) {
      const held=doc.pcbDrawing?.pours;
      if (!Array.isArray(held) || !fields.pcbDrawing) throw Error("A design mirror update has no source regions.");
      let fresh=0;
      fields.pcbDrawing.pours=Array.from(regions.keep,place=>{
        if (place<0) return regions.fresh[fresh++];
        if (place>=held.length) throw Error("A design mirror update has no source region.");
        return held[place];
      });
    }
    for (const key of Object.keys(doc)) if (key!=="items" && !Object.hasOwn(fields,key)) delete doc[key];
    Object.assign(doc,fields);
    entry.outer=at;
    entry.pours=update.pours;
  }
  function install(next) {
    const at=next.generation;
    if (next.reset) {
      project={};documents=new Map();byDocument=new WeakMap();sheetEntries=new WeakMap();
      cache=Object.create(null);projectCache={};
    }
    if (next.fields) {
      for (const key of Object.keys(project)) if (key!=="documents" && key!=="library" && !Object.hasOwn(next.fields,key)) delete project[key];
      Object.assign(project,next.fields);
      metadata=at;
    }
    if (next.library) {project.library=next.definitions;library=at;}
    const installed=new Map();
    project.documents=next.ids.map((id,index)=>{
      const update=next.updates.get(index);
      let entry=documents.get(id);
      if (update?.doc) {
        const {doc,board}=update, positions=new Map();
        doc.items.forEach((row,offset)=>positions.set(row.id,offset));
        entry={doc,board,positions,items:at,outer:at,floor:at,pours:update.pours,history:[],historyRows:0};
        byDocument.set(doc,entry);
      } else if (entry && update) {
        if (update.fields) refield(entry,update,at);
        edit(entry,update,at);
      }
      if (!entry) throw Error("A design mirror document was not sent.");
      entry.index=index;
      entry.version={seq:at,floor:entry.floor,items:entry.items,outer:entry.outer,pours:entry.pours,
        project:metadata,library,parameters:metadata,assembly:next.assembly ?? at};
      installed.set(id,entry);
      return entry.doc;
    });
    for (const [id,entry] of documents) if (installed.get(id)!==entry) byDocument.delete(entry.doc);
    documents=installed;
    hierarchy=next.hierarchy==null ? "snapshot:"+at : "journal:"+next.hierarchy;
    generation=at;
    revision=next.revision;
  }

  const loaded=new Set();
  function load(...files) {
    const pending=files.filter(file=>!loaded.has(file));
    if (!pending.length) return;
    importScripts(...pending.map(file=>"../../"+file));
    for (const file of pending) loaded.add(file);
  }
  importScripts("../../kernel/model/packed-board.js");
  function loadModel() {
    load("shared/encoding-crypto/uuid-v7.js","shared/geometry-graphics/geometry.js","kernel/records/revision-record.js","kernel/model/layers.js","kernel/geometry/copper.js","kernel/model/sch-semantics.js","kernel/model/model.js","kernel/records/design-query-record.js",
      "packages/schematic-authoring/sch-objects.js","packages/schematic-authoring/sch-harness.js","kernel/model/hierarchy.js","packages/schematic-authoring/multichannel.js");
  }
  function loadCompiler() {
    load("packages/query/design-query-worker-modules.js");
    load(...G.WaffleDesignQueryWorkerModules.map(([,file])=>file.replace(/^(?:\.\.\/)+/,"")));
    // What a delta changed, for the readers of this mirror's journal (the query index, signals).
    load("kernel/transactions/edit-summary.js");
  }
  function loadRules() {
    loadModel();loadCompiler();
    load("shared/geometry-graphics/geometry.js","kernel/model/spatial.js","shared/parsers/altium-records.js","packages/drc/altium-rules.js","packages/pcb-editing/component-classes.js",
      "kernel/geometry/resolved-land.js","packages/pcb-editing/pcb-appearance.js","kernel/model/net-ties.js","kernel/geometry/land-contours.js",
      "kernel/geometry/board-shape-core.js","packages/pcb-stackup/stackup-materials.js","packages/pcb-stackup/stackup.js","packages/pcb-stackup/rigid-flex.js","packages/pcb-stackup/viastack.js","shared/geometry-graphics/polygon-overlay.js","kernel/geometry/resolved-geometry-curves.js","kernel/geometry/geometry-material.js",
      "packages/insights/net-intent.js","kernel/model/signals.js","packages/connectivity/connectivity.js","packages/pcb-editing/rooms.js",
      "packages/drc/rules.js","kernel/records/project-rules.js");
  }
  async function creepageEvidence(_operation, {docId, locale, catalogue}, {project,signal}) {
    const board=documents.get(docId)?.doc;
    if (board?.kind!=="pcb") throw Error("The board is no longer loaded.");
    const I=G.WaffleI18n;
    if (locale!==I.locale()) {
      if (catalogue) I.add(locale,catalogue);
      await I.setLocale(locale);
    }
    if (signal.aborted) throw cancelled();
    return G.WaffleCreepage.voltages(project,board).evidence();
  }
  function handler(operation,args) {
    if (operation==="eco-compare") {
      loadModel();
      load("packages/insights/net-intent.js","kernel/model/signals.js","packages/library/component-match.js","packages/eco-netlist/eco.js","packages/eco-netlist/eco-findings.js","packages/eco-netlist/eco-worker.js");
      return G.WaffleECOWorker;
    }
    if (operation==="pcb-creepage-evidence") {
      loadModel();
      load("shell/prefs-theme-i18n/i18n-core.js","shared/geometry-graphics/geometry.js","shared/parsers/altium-records.js","packages/drc/altium-rules.js",
        "kernel/model/signals.js","packages/insights/net-intent.js","packages/insights/net-intent-index.js","packages/drc/creepage.js");
      return {run:creepageEvidence};
    }
    if (operation.startsWith("find-")) {
      load("packages/editor-tools/find-replace.js","packages/editor-tools/find-worker.js");
      return G.WaffleFindWorker;
    }
    if (operation.startsWith("query-")) {
      if (operation==="query-fields") {
        load("packages/calculations/calculation-intent.js","packages/calculations/calculation-core.js","kernel/records/note-fields.js","packages/query/query-fields.js");
      } else if (operation==="query-warm") {
        loadModel(); loadCompiler();
      } else {
        loadRules();
        load("shared/encoding-crypto/sha256.js","kernel/format2/source-file.js","kernel/format2/format-2-codec.js","packages/pcb-routing/length-tuning.js",
          "packages/query/query-presentation.js","packages/query/query-service.js");
        if (operation==="query-selection") load("shell/workbench/nav-common.js","shell/navigation/crossprobe.js");
        if (operation==="query-lint") load("packages/query/query-lint.js");
      }
      load("packages/query/design-query-worker.js");
      return G.WaffleDesignQueryWorker;
    }
    if (operation.startsWith("schematic-")) {
      loadModel();
      if (operation==="schematic-navigator") load("shell/navigation/navigator-panel.js");
      else if (operation==="schematic-nets" || operation==="schematic-wires") load("shell/navigation/nets-panel.js");
      else if (operation==="schematic-connections") load("packages/schematic-authoring/sheet-connections.js");
      else if (operation==="schematic-insights") {
        load("shell/prefs-theme-i18n/i18n-core.js","shared/geometry-graphics/geometry.js","kernel/geometry/resolved-land.js","packages/pcb-editing/pcb-appearance.js","kernel/model/net-ties.js","kernel/geometry/land-contours.js","kernel/model/signals.js",
          "packages/insights/net-intent.js","packages/insights/net-intent-index.js","packages/erc/erc.js","packages/library/placeholder-parts.js",
          "kernel/transactions/edit-summary.js","packages/insights/insights.js","packages/insights/insights-sch.js","packages/insights/insights-intent.js");
      }
      else if (operation==="schematic-live") {
        load("packages/schematic-authoring/schematic-wire.js");
        if (args.check) {
          loadRules();
          load("kernel/records/calculation-records.js","packages/calculations/calculation-checks.js","packages/erc/erc.js");
        }
      }
      load("packages/schematic-authoring/schematic-worker.js");
      return G.WaffleSchematicWorker;
    }
    throw Error("Unknown design worker operation.");
  }
  function nextTurn(operation) {
    // Join adjacent keystrokes without waiting for the renderer's refresh rate.
    let turn=dispatchTurns.get(operation);
    if (!turn) {
      let resolve;
      const ready=new Promise(done=>{resolve=done;});
      turn={ready,resolve,limit:performance.now()+6};
      dispatchTurns.set(operation,turn);
    }
    clearTimeout(turn.timer);
    turn.timer=setTimeout(()=>{
      dispatchTurns.delete(operation);
      turn.resolve();
    },Math.min(1,Math.max(0,turn.limit-performance.now())));
    return turn.ready;
  }
  function run(msg) {
    const {id,operation,args,generation:at}=msg, controller=new AbortController();
    const signal=controller.signal, ready=writes, coalesced=msg.coalesce === true;
    let queued;
    if (coalesced) {
      latest.get(operation)?.controller.abort();
      queued = nextTurn(operation);
    }
    const post=(type,result,error)=>G.postMessage({type,id,generation:at,result,
      ...(error && {error:String(error.message || error),name:error.name})});
    const job={controller,at,done:null};
    jobs.set(id,job);
    if (coalesced) latest.set(operation,job);
    job.done=ready.then(async()=>{
      if (queued) await queued;
      if (signal.aborted || at!==generation) throw cancelled();
      const runner=handler(operation,args);
      const result=await runner.run(operation,args,{project,revision,generation,signal,store,cache,
        progress:value=>{if (!signal.aborted) post("progress",value);}});
      if (signal.aborted) throw cancelled();
      post("result",result);
    }).catch(error=>{
      if (!job.cancelledByClient) post("result",undefined,error);
    }).finally(()=>{
      jobs.delete(id);
      if (latest.get(operation) === job) latest.delete(operation);
    });
  }
  function sync(msg) {
    if (msg.type==="begin") {pending={...msg,definitions:[],updates:new Map()};return;}
    if (msg.type==="discard") {
      if (pending?.generation===msg.generation) pending=null;
      return;
    }
    if (!pending) throw Error("A design mirror stream was not started.");
    if (msg.type==="definitions") {pending.definitions.push(...msg.rows);return;}
    if (msg.type==="commit") {
      const next=pending;
      if (next.generation!==msg.generation) throw Error("The design mirror generation changed.");
      pending=null;
      // Stop old readers before updating their retained objects in place.
      const old=[...jobs.values()];
      for (const job of old) job.controller.abort();
      const ready=writes.then(async()=>{await Promise.allSettled(old.map(job=>job.done));install(next);});
      writes=ready;
      ready.catch(error=>G.postMessage({type:"sync-error",error:String(error.message || error)}));
      return;
    }
    let update=pending.updates.get(msg.index);
    if (!update) pending.updates.set(msg.index,update={});
    if (msg.type==="document") {
      update.doc={...msg.fields,items:[]};
      if (msg.fields.kind==="pcb") update.board=G.WafflePackedBoard.make();
      update.pours=msg.pours;
    }
    else if (msg.type==="fields") {
      update.fields=msg.fields;
      update.regions=msg.regions;
      update.pours=msg.pours;
    }
    else if (msg.type==="items") update.doc.items.push(...(update.board ? msg.rows.map(update.board.add) : msg.rows));
    else if (msg.type==="updates") (update.changes??=[]).push(...msg.rows);
    else if (msg.type==="appends") (update.append??=[]).push(...msg.rows);
    else throw Error("Unknown design mirror message.");
  }
  G.onmessage=({data})=>{
    if (data.type==="run") run(data);
    else if (data.type==="cancel") {
      const job=jobs.get(data.id);
      if (!job) return;
      // The sender has already settled this request.
      job.cancelledByClient=true;
      job.controller.abort();
    }
    else {
      try {sync(data);}
      catch (error) {G.postMessage({type:"sync-error",error:String(error.message || error)});}
    }
  };
})();
