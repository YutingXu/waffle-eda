"use strict";
// An ordered board mirror for live refill and DRC. The editor acknowledges a fill only after its revision
// has been checked and committed. A dropped reply can never become the next job's stored copper.
(() => {
  const G = globalThis, queue = [], cancelled = new Set();
  let project, board, defs, positions, area, pending, lastRow, previousCopper, mirrorSignatures, busy = false, running = 0, ready = false, engineTried = false;
  // DRC: the journal position where the board edits not yet read by the online engine begin.
  let changesFrom = null;
  // Fix extras: each row changed since then as it was there (undefined: not on the board then).
  let was = new Map();
  // DRC: the mirror's own journal, as WaffleEditSummary reads one (undo-store.js recordedSides,
  // recordedChanges, documentVersions): every replaced, removed or added row in the order the edits
  // came, each with the row it replaced. A mirror row is never edited in place, so the replaced row
  // is its own value as it was. Each DRC reader (the online engine, the pour checker) keeps its own
  // position in it. The versions of everything outside the items are the editor's, sent with a check.
  const history = [], KEEP = 8192;
  let position = 0, floor = 0, versions = null;
  const mirrored = doc => !!doc && doc === project?.documents[board];
  // The first step after a position (steps are in order).
  function stepAfter(since) {
    let low = 0, high = history.length;
    while (low < high) { const mid = low + high >> 1; if (history[mid].at > since) high = mid; else low = mid + 1; }
    return low;
  }
  const journal = {
    recordedChanges(doc, since, limit = 2000) {
      if (!mirrored(doc)) return {seq:null, ids:null, items:null};
      if (since == null || since < floor || since > position) return {seq:position, ids:null, items:null};
      const ids = new Set(), items = new Map(), at = index(doc.items);
      for (let k = stepAfter(since); k < history.length; k++) {
        ids.add(history[k].id);
        if (ids.size > limit) return {seq:position, ids:null, items:null};
      }
      for (const id of ids) { const k = at.get(id); if (k != null) items.set(id, doc.items[k]); }
      return {seq:position, ids, items};
    },
    recordedSides(doc, since, limit = 2000) {
      if (!mirrored(doc)) return {seq:null, sides:null};
      if (since == null || since < floor || since > position) return {seq:position, sides:null};
      const first = new Map(), at = index(doc.items), sides = [];
      for (let k = stepAfter(since); k < history.length; k++) {
        const step = history[k];
        if (first.has(step.id)) continue;
        if (first.size >= limit) return {seq:position, sides:null};
        first.set(step.id, step.was);
      }
      for (const [id, was] of first) {
        const k = at.get(id), item = k == null ? null : doc.items[k];
        if (was !== undefined || item) sides.push({item:item ?? was, was, now:undefined, present:!!item});
      }
      return {seq:position, sides};
    },
    // As the undo store's: the rows added at the end of the list since a position, when every other row
    // kept its place (rows replaced in place or removed); null when one was put in the middle or taken
    // out and put back.
    orderedItemChanges(doc, since, hasOld) {
      if (!mirrored(doc) || since == null || since < floor || since > position) return null;
      const at = index(doc.items), added = new Set();
      for (let k = stepAfter(since); k < history.length; k++) {
        const {id, was} = history[k];
        if (was !== undefined || !at.has(id)) continue;
        if (hasOld(id)) return null;
        added.add(id);
      }
      const append = [], list = doc.items;
      for (let k = list.length - added.size; k < list.length; k++) { if (!list[k] || !added.delete(list[k].id)) return null; append.push(list[k]); }
      return {append};
    },
    // Stored length-tuning meanders are records no rule reads (drc-view.js outerOf).
    documentVersions: doc => mirrored(doc) && versions ? {...versions, seq:position, outer:versions.outer - (versions.meanders || 0)} : null
  };
  function load() {
    if (ready || G.WaffleDRCWorker) return;
    importScripts("../../translator-worker-modules.js");
    importScripts(...G.WaffleTranslatorWorkerModules["polygon-pour"].map(path => "../../" + path));
    ready = true;
  }
  function reset(message) {
    project = {...message.fields, documents:[], library:[]};
    board = message.board; defs = new Map(); positions = null; pending = previousCopper = null; mirrorSignatures = null;
    area = {sessions:new Map(), dirtyBoxes:[], changedItems:new Set()};
    changesFrom = null; was = new Map();
    // A new mirror: no earlier position can be read from it.
    history.length = 0; floor = ++position; versions = null;
  }
  function bounds(row) {
    if (!row || !area.changedItems) return;
    const b = G.WafflePolygonPour._internal.itemBox(row, defs);
    if (b.every(Number.isFinite)) area.dirtyBoxes.push(b);
    // Unknown or global bounds always use the full solve.
    else area.dirtyBoxes = null;
  }
  function edited(old, row) {
    if (!area.changedItems) return;
    if (old) area.changedItems.add(old.id);
    if (row) area.changedItems.add(row.id);
    const id = (old || row).id;
    if (!was.has(id)) was.set(id, old || undefined);
    if (G.WaffleDRCWorker) {
      history.push({at:++position, id:(old ?? row).id, was:old ?? undefined});
      // A reader at the last dropped step's position still has every later step.
      if (history.length > 2 * KEEP) floor = history.splice(0, KEEP).at(-1).at;
    }
    if (!G.WaffleDRCWorker && area.dirtyBoxes) { bounds(old); if (area.dirtyBoxes) bounds(row); }
  }
  function index(items) {
    if (!positions) positions = new Map(items.map((row, i) => [row.id, i]));
    return positions;
  }
  function patch(message) {
    const {type, rows} = message, items = project.documents[board].items;
    if (type === "remove") {
      const keys = new Set(message.keys);
      let kept = 0;
      for (const row of items) if (keys.has(row.id)) edited(row); else items[kept++] = row;
      if (kept !== items.length) {items.length = kept; positions = null;}
      return;
    }
    if (type === "insert") {
      // Rows reinserted at their current board positions, in ascending order.
      if (message.index > items.length) throw Error("The live pour mirror lost its item order.");
      for (const row of rows) edited(null, row);
      items.splice(message.index, 0, ...rows);
      positions = null; lastRow = rows.at(-1);
      return;
    }
    const byId = index(items);
    for (const row of rows) {
      const pos = byId.get(row.id);
      if (type === "append") {
        edited(null, row);
        byId.set(row.id, items.length); items.push(row);
      } else if (pos != null) {
        edited(items[pos], row);
        items[pos] = row;
      } else throw Error("The live pour mirror lost its item order.");
      lastRow = row;
    }
  }
  async function refill(message) {
    const {id, known, failed, incremental, variant, length} = message;
    // Mirror the optional measurement services available to Repour All in the
    // editor. Opened rule libraries already load the shared query compiler.
    if (length && !G.WaffleLength) importScripts("../pcb-routing/length-tuning.js");
    if (!engineTried && (variant === "mvp" || variant === "simd128")) {
      engineTried = true;
      try {
        importScripts("../../engine-core.js", "../../engine-" + variant + ".js");
        G.WaffleEngine.activate(variant);
      } catch { /* the JS core has identical geometry */ }
    }
    const doc = project.documents[board], P = G.WafflePolygonPour;
    G.WaffleSignals?.attach?.(project);
    if (!incremental || !area.dirtyBoxes) {area.sessions.clear();area.dirtyBoxes = null;area.changedItems = null;}
    const useArea = {...area};
    // A cancelled solve still advances the mirror's items. An incomplete area solve cannot
    // establish which sessions were updated, so the next job must use a full solve.
    area.dirtyBoxes = []; area.changedItems = new Set(); pending = null;
    const g = P._internal.liveWorkerSteps(doc, defs, {project, known, failed, area:useArea,
      mirrorSignatures:mirrorSignatures ??= new WeakMap()});
    let r = g.next();
    while (!r.done) {
      const t = performance.now();
      do {
        if (r.value?.task) {
          let solved;
          try { solved = P._internal.core.solve(r.value.task); }
          catch (error) {r = g.throw(error);continue;}
          r = g.next(solved);
        } else r = g.next();
      } while (!r.done && performance.now()-t < 8);
      // Yield for cancellations without a nested timer's delay.
      if (!r.done) await P._internal.yieldTurn();
      if (cancelled.has(id)) {area.sessions.clear();return;}
    }
    await P._internal.yieldTurn();
    if (cancelled.has(id)) {area.sessions.clear();return;}
    const {drawing, ...result} = r.value;
    if (drawing) {
      const previous = new Map((doc.pcbDrawing?.pours || []).map((region, k) => [region, k]));
      const {pours} = drawing, rows = [], P = G.WafflePCBPours;
      let weight = 0, runs = [];
      pending = {id, drawing, stamp:result.stamp};
      result.drawing = {};
      for (const key of ["importedPourSignature", "sourceHatchSignature", "pourSignatures", "pourSignatureVersion"])
        if (Object.hasOwn(drawing, key)) result.drawing[key] = drawing[key];
      result.hasPours = !!pours;
      // A new region held as runs (WafflePCBPours) goes as its fields and run keys: only the runs the
      // editor does not hold travel (those of the regions it has now, which this mirror shares, do not).
      const known = P.runIds([...previous.keys()]);
      const LIMIT = 131072, flush = () => { G.postMessage({type:"regions", id, rows:rows.splice(0), runs:runs.splice(0)}); weight = 0; };
      // A new run travels with the rows before it, a message at most LIMIT bytes of copper. A run larger
      // than that goes alone: its tables first, then its arcs and bytes in parts the editor joins (a
      // record with more: true is continued by the next one of its id). slice, not subarray: a view
      // would carry its whole buffer in every message.
      const send = record => {
        const n = record.bytes.byteLength + (record.arcs?.byteLength || 0) + 12 * record.n + 64;
        if ((rows.length || runs.length) && weight + n > LIMIT) flush();
        if (n <= LIMIT) {runs.push(record); weight += n; return;}
        const chunks = [];
        if (record.arcs) for (let k = 0; k < record.arcs.length; k += LIMIT / 8) chunks.push(["arcs", record.arcs.slice(k, k + LIMIT / 8)]);
        for (let k = 0; k < record.bytes.byteLength; k += LIMIT) chunks.push(["bytes", record.bytes.slice(k, k + LIMIT)]);
        runs.push({...record, bytes:new Uint8Array(0), arcs:record.arcs ? new Float64Array(0) : null, more:true}); flush();
        chunks.forEach(([field, value], i) => { runs.push({id:record.id, [field]:value, more:i < chunks.length - 1}); flush(); });
      };
      for (const region of pours || []) {
        const retained = previous.get(region), copper = retained == null ? P.copperOf(region) : null;
        let row = retained ?? region, size = 16;
        if (copper) {
          row = {fields:P.fieldsOf(region), runs:copper.runs.map(run => run.id)};
          size = 64 + (region.links?.length || 0) * 32 + row.runs.reduce((n, key) => n + key.length + 8, 0);
          for (const run of copper.runs) if (!known.has(run.id)) {known.add(run.id); send(P.runRecord(run));}
        } else if (retained == null) size = P.dataLength(region) + (region.links?.length || 0) * 32 + (region.arcs?.length || 0) * 8;
        if (rows.length && (rows.length >= 64 || weight + size > 131072)) {
          // Runs go with any message: the editor builds the regions once every message has come.
          G.postMessage({type:"regions", id, rows:rows.splice(0), runs:runs.splice(0)}); weight = 0;
        }
        if (copper || size <= 131072) {rows.push(row);weight += size;continue;}
        const {data, links, arcs, ...small} = region;
        G.postMessage({type:"regions", id, rows:[small], runs:runs.splice(0)});
        for (const [field, value, step] of [["data",data,131072], ["links",links,4096], ["arcs",arcs,4096]]) {
          if (value == null) continue;
          if (!value.length) G.postMessage({type:"regionField",id,field,value});
          else for (let k = 0; k < value.length; k += step)
            G.postMessage({type:"regionField",id,field,value:value.slice(k,k+step)});
        }
      }
      if (rows.length || runs.length) G.postMessage({type:"regions", id, rows, runs});
    }
    G.postMessage({type:"result", id, result});
  }

  async function run() {
    if (busy) return;
    busy = true;
    while (queue.length) {
      const m = queue.shift();
      try {
        load();
        if (m.type === "reset") reset(m);
        else if (m.type === "document") {
          const {fields, drawing} = m;
          project.documents[m.index] = {...fields, items:[], ...(drawing ? {pcbDrawing:drawing} : {})};
        } else if (m.type === "drawing") {
          const d = project.documents[m.index];
          previousCopper = d.pcbDrawing?.pours;
          if (m.drawing) d.pcbDrawing = {...m.drawing,...(m.hasPours && {pours:[]})};
          else delete d.pcbDrawing;
          if (m.stamp == null) delete d.sourcePourSignature;
          else d.sourcePourSignature = m.stamp;
        } else if (m.type === "items" || m.type === "copper") {
          const d = project.documents[m.index];
          const rows = m.type === "items" ? d.items : (d.pcbDrawing.pours ??= []);
          rows.push(...(previousCopper && m.type === "copper" ? m.rows.map(row => typeof row === "number" ? previousCopper[row] : row) : m.rows));
          lastRow = rows[rows.length-1];
        } else if (m.type === "definitions") {
          mirrorSignatures = null; // Footprint geometry also contributes to a part's signature.
          for (const row of m.rows) { defs.set(row.id, row); project.library.push(row); }
          lastRow = m.rows.at(-1);
        } else if (m.type === "field") {
          // Sliced data is the one path that appends to a row already in the mirror.
          mirrorSignatures = null;
          const p = lastRow[m.field];
          if (p == null) lastRow[m.field] = m.value;
          else if (Array.isArray(p)) p.push(...m.value);
          else lastRow[m.field] += m.value;
          if (area?.changedItems?.size) area.dirtyBoxes = null; // Split rows finish after the delta is applied.
        } else if (m.type === "append" || m.type === "remove" || m.type === "replace" || m.type === "insert") patch(m);
        else if (m.type === "count") {
          if (project.documents[board].items.length !== m.length) throw Error("The live pour mirror lost its item order.");
        } else if (m.type === "project") {
          // Project fields (rules, classes, parameters). The documents and the library keep their identity.
          project = {...m.fields, documents:project.documents, library:project.library};
        } else if (m.type === "fields") {
          // The board's own fields change in place: its online engine is keyed by the document.
          const d = project.documents[m.index];
          for (const key of Object.keys(d)) if (key !== "items" && key !== "pcbDrawing" && !Object.hasOwn(m.fields, key)) delete d[key];
          Object.assign(d, m.fields);
        } else if (m.type === "drc") {
          const doc = project.documents[board], ids = area.changedItems;
          previousCopper = null;
          versions = m.version ?? null;
          if (m.incremental) changesFrom ??= m.from;
          // A cancelled check is skipped. Its edits stay in the mirror for the next check.
          if (cancelled.delete(m.id)) continue;
          // Detached query indexes observe the item-array identity between reads. Retain the
          // unchanged rows and give a committed delta its own array, even for an in-place move.
          if (ids.size) doc.items = doc.items.slice();
          const items = new Map();
          for (const id of ids) {
            const at = index(doc.items).get(id);
            if (at != null) items.set(id,doc.items[at]);
          }
          running = m.id;
          G.postMessage({type:"started", id:m.id});
          const result = await G.WaffleDRCWorker.check(project,doc,defs,{...m,from:changesFrom},{ids,items,was,reader:journal},() => cancelled.has(m.id));
          running = 0;
          // Online and batch checks advance the engine to this revision.
          if (m.operation === "online" || m.operation === "batch") {ids.clear(); was.clear(); changesFrom = null;}
          if (!cancelled.delete(m.id)) G.postMessage({type:"result",id:m.id,result});
        } else if (m.type === "refill") {
          running = m.id;
          if (!cancelled.has(m.id)) await refill(m);
          else {area.sessions.clear();area.dirtyBoxes = null;}
          running = 0;
          cancelled.delete(m.id);
        } else if (m.type === "accept" && pending?.id === m.id) {
          const d = project.documents[board];
          d.pcbDrawing = pending.drawing;
          if (pending.stamp) d.sourcePourSignature = pending.stamp;
          else delete d.sourcePourSignature;
          pending = null;
        }
      } catch (error) {
        // A malformed setup message fails the worker itself. A failure while solving is
        // associated with this request, so the editor can recover with its fallback.
        if (!m.id) {setTimeout(() => {throw error;}, 0);break;}
        area?.sessions.clear(); cancelled.delete(m.id); running = 0;
        // A failed rule pass may have stopped part way: the next check starts again from the mirror.
        if (m.type === "drc") G.WaffleDRCWorker.forget(project.documents[board]);
        G.postMessage({type:"result", id:m.id, error:String(error?.message || error)});
      }
    }
    busy = false;
  }
  G.onmessage = ({data}) => {
    if (data.type === "cancel") {
      if (running === data.id || queue.some(m => m.id === data.id && (m.type === "refill" || m.type === "drc"))) cancelled.add(data.id);
    } else {queue.push(data);run();}
  };
})();
