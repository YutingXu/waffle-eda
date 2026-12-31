"use strict";
// An ordered board mirror for live refill and DRC. The editor acknowledges a fill only after its revision
// has been checked and committed. A dropped reply can never become the next job's stored copper.
(() => {
  const G = globalThis, queue = [], cancelled = new Set();
  let project, board, defs, positions, area, carried, jobs = 0, order = 0, components = new Map(), scopes = null, pending, specPending = null, lastRow, previousCopper, incoming, mirrorSignatures, boardText, busy = false, running = 0, ready = false, engineTried = false;
  // DRC: the journal position where the board edits not yet read by the online engine begin.
  let changesFrom = null;
  // Mirror journal, as WaffleEditSummary reads one (journal.js recordedSides, recordedChanges,
  // documentVersions, onlyRecordedItemUpdates): every replaced, removed or added row in order, each
  // with the row it replaced. A mirror row is never edited in place, so the replaced row is its own
  // value as it was. Each reader (the compiled rules, query indexes, signals, online DRC, the pour
  // checker) keeps its own position in it.
  const history = [], KEEP = 2048;
  // The messages after which the next design rule check reads the whole board again.
  const REBUILDS = new Set(["reset", "definitions", "project", "fields"]);
  let position = 0, floor = 0, wasPos = 0, versions = null, keyVersions = null, docMeta = new WeakMap(), slotMeta = [], projectVer = 0, paramsVer = 0, libVer = 0, outerVer = 0;
  // The board's rows are packed (WafflePackedBoard), in this worker and in the design rule worker, which
  // shares this file. tables: what holds them. open: the plain row that sliced data is being added to, not
  // packed yet. A row as it was may be held long after its journal step is dropped, by a check that has not
  // read that edit yet: its slot is given back once nothing holds it (releaseLater).
  let tables = null, open = null;
  const mirrored = doc => !!doc && doc === project?.documents[board];
  // The first step after a position (steps are in order).
  function stepAfter(since) {
    let low = 0, high = history.length;
    while (low < high) { const mid = low + high >> 1; if (history[mid].at > since) high = mid; else low = mid + 1; }
    return low;
  }
  // The board's own fields as rules read them (WaffleFixedJournal.outerOf): less the meander records
  // no rule reads; the imported-copper flag stays counted, as the pours read it.
  if (!G.WaffleKernelHost) importScripts("../../kernel/trace/kernel-host.js");
  if (!G.WaffleFixedJournal) importScripts("../../kernel/journal/fixed-journal.js");
  const outerOf = G.WaffleFixedJournal.outerOf;
  const journal = G.WaffleFixedJournal({
    root: () => project,
    outer: () => versions ? outerVer + "/" + [versions.floor, outerOf(versions), versions.project, versions.parameters, versions.library, versions.others ?? ""].join("/") : outerVer,
    libraryVersion: () => versions?.library ?? libVer,
    changed: (doc, since, limit) => journal.recordedChanges(doc, since, limit),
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
    // As the editor's journal: the rows added at the end of the list since a position, when every other row
    // kept its place (rows replaced in place or removed); null when one was put in the middle or taken
    // out and put back.
    orderedItemChanges(doc, since, hasOld) {
      if (!mirrored(doc)) return null;
      const change = journal.recordedChanges(doc, since);
      if (!change.ids) return null;
      const added = new Set();
      for (let k = stepAfter(since); k < history.length; k++) {
        const {id, was, present} = history[k];
        if (!present || was === undefined) {
          if (hasOld(id) && change.items.has(id)) return null;
          if (!hasOld(id) && change.items.has(id)) added.add(id);
        }
      }
      for (const id of change.items.keys()) if (!hasOld(id) && !added.has(id)) return null;
      const append = [], list = doc.items;
      for (let k = list.length - added.size; k < list.length; k++) {
        const item = list[k];
        if (!item || !added.delete(item.id)) return null;
        append.push(item);
      }
      return {change, append};
    },
    onlyRecordedItemUpdates(doc, since, matches) {
      if (!mirrored(doc) || since == null || since < floor || since > position) return false;
      const at = index(doc.items);
      let found = false;
      for (let k = stepAfter(since); k < history.length; k++) {
        const step = history[k], current = doc.items[at.get(step.id)];
        if (!step.present || step.was === undefined || !current || step.was.id !== step.id || current.id !== step.id || !matches(step.was, current)) return false;
        found = true;
      }
      return found;
    },
    documentVersions(doc) {
      const d = project?.documents[board], library = versions?.library ?? libVer;
      if (doc === d && versions) return {...versions, seq:position, floor, outer:outerOf(versions)};
      const meta = docMeta.get(doc);
      return meta && project?.documents?.includes(doc)
        ? {seq:position, floor, items:meta.items, outer:doc === d ? meta.outer + outerVer : meta.outer, pours:meta.pours, project:projectVer, parameters:paramsVer, library}
        : null;
    },
    documentKeyVersions(doc) {
      const d = project?.documents[board];
      return doc === d && keyVersions ? {...keyVersions} : null;
    }
  });
  function load() {
    if (ready || G.WaffleDRCWorker) return;
    importScripts("../../translator-worker-modules.js");
    const files = G.WaffleTranslatorWorkerModules["polygon-pour"].filter(p => !(p === "kernel/trace/kernel-host.js" && G.WaffleKernelHost));
    importScripts(...files.map(path => "../../" + path));
    ready = true;
  }
  const held = row => tables.add(row);
  // Sliced data is on its way for the last row: it is plain until the next message of another type.
  function unseal() {
    const {items} = project.documents[board], at = items.lastIndexOf(lastRow);
    open = items[at] = G.WafflePackedBoard.plain(lastRow);
    tables.releaseLater(lastRow); lastRow = open;
  }
  function seal() {
    const {items} = project.documents[board];
    lastRow = items[items.lastIndexOf(open)] = held(open); open = null;
  }
  function reset(message) {
    project = {...message.fields, documents:[], library:[]};
    tables = G.WafflePackedBoard.make();
    board = message.board; defs = new Map(); positions = null; order++; pending = specPending = previousCopper = incoming = null; mirrorSignatures = boardText = null;
    // A board sent whole again keeps its pours' sessions for the refill that follows (refill).
    carried = area?.sessions;
    area = {sessions:new Map(), dirtyBoxes:[], changedItems:new Set()};
    changesFrom = null;
    // A new mirror: no earlier position can be read from it.
    history.length = 0; floor = wasPos = ++position; versions = keyVersions = null;
    docMeta = new WeakMap(); slotMeta = []; projectVer = 0; paramsVer = 0; libVer = 0; outerVer = 0;
  }
  function bounds(row) {
    if (!row || !area?.dirtyBoxes) return;
    const b = G.WafflePolygonPour._internal.itemBox(row, defs);
    if (b.every(Number.isFinite)) area.dirtyBoxes.push(b);
    // Unknown or global bounds always use the full solve.
    else area.dirtyBoxes = null;
  }
  function edited(old, row) {
    if (area?.changedItems) {
      if (old) area.changedItems.add(old.id);
      if (row) area.changedItems.add(row.id);
    }
    history.push({at:++position, id:(old ?? row).id, was:old ?? undefined, present:!!row});
    // A reader at the last dropped step's position still has every later step.
    // The row a dropped step replaced is let go here, and may still be held elsewhere (a kept record).
    if (history.length > 2 * KEEP) {
      const dropped = history.splice(0, KEEP);
      floor = dropped.at(-1).at;
      for (const {was} of dropped) if (was) tables.releaseLater(was);
    }
    const meta = docMeta.get(project.documents[board]);
    if (meta) meta.items++;
    if (!G.WaffleDRCWorker && area?.dirtyBoxes) { bounds(old); if (area.dirtyBoxes) bounds(row); }
  }
  function index(items) {
    if (!positions) {
      positions = new Map();
      for (let i = 0; i < items.length; i++) positions.set(items[i].id, i);
    }
    return positions;
  }
  function patch(message) {
    const {type} = message, items = project.documents[board].items;
    if (type === "remove") {
      const keys = new Set(message.keys);
      let kept = 0;
      for (const row of items) if (keys.has(row.id)) edited(row); else items[kept++] = row;
      if (kept !== items.length) {items.length = kept; positions = null; order++;}
      return;
    }
    const came = message.rows.map(held);
    if (type === "insert") {
      // Rows reinserted at their current board positions, in ascending order.
      if (message.index > items.length) throw Error("The live pour mirror lost its item order.");
      for (const row of came) edited(null, row);
      items.splice(message.index, 0, ...came);
      positions = null; order++; lastRow = came.at(-1);
      return;
    }
    const byId = index(items);
    for (const row of came) {
      const pos = byId.get(row.id);
      if (type === "append") {
        edited(null, row);
        byId.set(row.id, items.length); items.push(row); order++;
      } else if (pos != null) {
        edited(items[pos], row);
        items[pos] = row;
      } else throw Error("The live pour mirror lost its item order.");
      lastRow = row;
    }
  }
  // Which solves keep what they solved between refills (the key of the pour's cache in its solve
  // worker). Stage 1: its input is the pour's every object and an edit changes a few of its
  // components. Stage 2: the components of its two overlays, and each island's shaping (PourCore
  // shapedSolve). Stage 3's first solve: the spokes against the obstacles round them, hundreds of
  // small components. The join of stage 3 (part 1, ":3j"): the islands its spokes touch with the
  // pieces that join them, mostly one component that an edit away from it leaves as it was.
  const keyOf = ({id, stage, part}) => id == null ? null : stage === 1 ? id + ":1" : stage === 2 ? id + ":2" : stage === 3 ? id + (part ? ":3j" : ":3") : null;
  // A refill that did not finish leaves the sessions and the signed rows (area.basis) of an unknown
  // revision: the next refill solves and signs in full.
  const forget = () => { area?.sessions.clear(); area?.basis?.clear(); if (area) area.changedItems ??= new Set(); };
  // Something other than listed item edits reached the mirror: nothing signed or logged is vouched for.
  const unlist = () => { specPending = null; area?.basis?.clear(); if (area) area.unlisted = true; };
  // The refill's solve workers. The refill worker prepares and finishes every stale pour; their
  // solves, the long part, go to SOLVERS workers, each solve key homed on one that keeps its solved
  // components between refills (polygon-pour.js stickySolveSource). Without nested workers (or with
  // too few cores) the pours are solved here one after another.
  const SOLVERS = 4;
  // What the area sessions the mirror keeps between refills may hold, in bytes (polygon-pour.js
  // sessionBytes, boundSessions). It has to hold the pours one edit refills: with less, each edit
  // drops the sessions the next one needs and prepares those pours in full again, which takes longer
  // and leaves more garbage than keeping them. Where the pours of an edit need more, the largest
  // that fit are kept.
  const SESSION_BYTES = 192 * 1048576, SOLVER_SESSION_BYTES = 256 * 1048576;
  // Nested solve workers and warm pour sessions retire after this much idle time without a refill
  // (matching WaffleHoldings.WARM), returning their heaps and WASM memory while the board mirror stays warm.
  const IDLE_SOLVER_MS = 30000, SOLVER_BASE_BYTES = 8 * 1048576;
  let solvers = null, solverStats = null, nested = null, restTimer = null;
  function cancelRest() { if (restTimer !== null) { clearTimeout(restTimer); restTimer = null; } }
  function cacheMemoryBytes() {
    let bytes = 0;
    if (area?.sessions) for (const s of area.sessions.values()) bytes += s.localBytes ?? s.bytes ?? 0;
    if (solvers) bytes += solvers.bytes();
    return bytes;
  }
  function releaseCache(notify = true) {
    cancelRest();
    area?.sessions.clear();
    components.clear();
    if (solvers) { solvers.close(); solvers = null; }
    if (area) area.dirtyBoxes = null;
    carried = mirrorSignatures = boardText = null;
    G.WafflePolygonPour?._internal?.releaseAreaCaches?.();
    const pours = project?.documents?.[board]?.pcbDrawing?.pours;
    if (pours?.length) G.WafflePCBPours?.release?.(pours, []);
    if (notify) G.postMessage({type:"memory", cacheBytes:0});
  }
  function scheduleRest() {
    cancelRest();
    if (typeof setTimeout !== "function") return;
    if (!solvers && !area?.sessions.size && !components.size) return;
    restTimer = setTimeout(() => {
      restTimer = null;
      if (!running && !queue.length) releaseCache(true);
    }, IDLE_SOLVER_MS);
    restTimer?.unref?.();
  }
  // WebKit on file:// exposes Worker inside a Blob worker, but refuses to start nested Blob workers (onerror
  // with no message). Probe once before handing a pour's solve to the nested pool.
  function canNest() {
    if (nested !== null) return nested;
    if (typeof G.Worker !== "function" || typeof G.Blob !== "function" || !G.URL?.createObjectURL) return nested = Promise.resolve(false);
    return nested = new Promise(resolve => {
      let done = false, w = null, url = null;
      const finish = ok => {
        if (done) return; done = true; clearTimeout(timer);
        try { w?.terminate(); } catch { /* silent: best-effort-cleanup */ }
        if (url) try { G.URL.revokeObjectURL(url); } catch { /* silent: best-effort-cleanup */ }
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 1500);
      try {
        url = G.URL.createObjectURL(new G.Blob(["postMessage(0)"], {type: "text/javascript"}));
        w = new G.Worker(url);
        w.onmessage = () => finish(true);
        w.onerror = e => { e?.preventDefault?.(); finish(false); };
      } catch { /* silent: probe (nested Blob workers unavailable) */ finish(false); }
    });
  }
  async function solverPool(P) {
    if (solvers !== null) return solvers || null;
    // The engine can come after this worker started (ensureServices): the next refill looks again.
    if (!G.WaffleEngine?.available) return null;
    const cores = G.navigator?.hardwareConcurrency || 0, n = Math.min(SOLVERS, cores - 3);
    if (n < 2 || !(await canNest())) { solvers = false; return null; }
    if (solvers !== null) return solvers || null;
    solvers = false;
    try {
      const source = P._internal.stickySolveSource?.();
      if (!source) return null;
      const url = G.URL.createObjectURL(new G.Blob([source], {type:"text/javascript"}));
      let sequence = 0, dead = false;
      const stop = slot => { for (const job of slot.jobs.values()) job.no(Error("worker")); slot.jobs.clear(); slot.stores.clear(); slot.keyBytes.clear(); slot.bytes = 0; if (slot.w) { slot.w.onmessage = slot.w.onerror = null; try { slot.w.terminate(); } catch { /* gone */ } } };
      // A worker that fails takes the pool with it: solves still asked of it fail at once, and the next
      // refill solves here again. Clear detached remote preparations so local fallback never reads null buffers.
      const lost = () => {
        if (dead) return; dead = true;
        for (const slot of slots) stop(slot);
        if (area?.sessions) for (const s of area.sessions.values()) if (s.prepared?.kept?.task?.shapes?.remote) s.prepared = null;
        try { G.URL.revokeObjectURL(url); } catch { /* silent: best-effort-cleanup */ }
        solvers = false;
      };
      const start = slot => {
        const w = slot.w = new G.Worker(url), jobs = slot.jobs;
        slot.bytes = 0;
        slot.stores.clear();
        slot.keyBytes.clear();
        w.onmessage = e => {
          const job = jobs.get(e.data.id);
          if (!job) return;
          jobs.delete(e.data.id);
          if (typeof e.data.bytes === "number") slot.bytes = e.data.bytes;
          if (job.at && typeof e.data.ms === "number") learn(job.at, e.data.ms, !!e.data.cold);
          if (e.data.stats && solverStats) for (const [k, v] of Object.entries(e.data.stats)) solverStats[k] = (solverStats[k] || 0) + v;
          if (e.data.needStore) { if (job.key) { slot.stores.delete(job.key); slot.keyBytes.delete(job.key); } job.no(Object.assign(Error("need-store"), {needStore:true})); return; }
          if (job.key) {
            if (typeof e.data.keyBytes === "number") slot.keyBytes.set(job.key, e.data.keyBytes);
            if (e.data.storeKept === true && e.data.storeToken != null) slot.stores.set(job.key, e.data.storeToken);
            else if (e.data.storeKept === false) slot.stores.delete(job.key);
          }
          if (e.data.error) job.no(Error(e.data.error)); else job.ok(e.data.result);
        };
        w.onerror = e => { e?.preventDefault?.(); lost(); };
      };
      const slots = Array.from({length:n}, () => { const slot = {w:null, jobs:new Map(), stores:new Map(), keyBytes:new Map(), load:0, began:0, expect:0, bytes:0}; start(slot); return slot; });
      // Each solve key (a pour's stage) keeps the worker it was first given, where its cache is: the
      // one then carrying the least, by the shapes of the tasks of its keys. A task of no key goes to
      // the worker with the fewest solves waiting. What a key's solve costs is learnt from its worker's
      // replies (ms): with its cache (warm) and without one (cold), -1 until seen.
      const home = new Map(), size = task => task.nShapes || task.shapes?.length || 1;
      const lightest = weigh => slots.reduce((a, b) => weigh(b) < weigh(a) ? b : a);
      const homeOf = (key, task) => {
        let at = home.get(key);
        if (!at) { at = {slot:lightest(slot => slot.load), weight:0, warm:-1, cold:-1}; home.set(key, at); }
        const weight = size(task);
        if (weight > at.weight) { at.slot.load += weight - at.weight; at.weight = weight; }
        return at;
      };
      const learn = (at, ms, cold) => { if (cold) at.cold = ms; else at.warm = at.warm < 0 ? ms : (at.warm + ms) / 2; };
      // A key's solves move to another worker for good: the one it leaves drops its cache.
      const move = (key, at, to) => {
        const from = at.slot;
        from.load -= at.weight; to.load += at.weight; at.slot = to;
        from.stores.delete(key);
        from.keyBytes.delete(key);
        from.w.postMessage({drop:key});
      };
      const expected = at => at ? at.warm >= 0 ? at.warm : Math.max(at.cold, 0) : 0;
      solvers = {
        size:n, available:true, busy:true,
        // For a dispatcher that posts a solve only to a free worker (repourParallel): the worker a
        // route's solves go to, whether a worker is free, how long its solve has still to run, and what
        // a route's solve costs ({warm, cold} in ms, -1 where unknown; null for a key never seen).
        slotFor(route, task) { const key = keyOf(route); return key ? slots.indexOf(homeOf(key, task).slot) : -1; },
        hasStore(route, token) { const key = route && keyOf(route), at = key && home.get(key); return !!at && at.slot.stores.get(key) === token; },
        free(i) { return slots[i].jobs.size === 0; },
        left(i) { const s = slots[i]; return s.jobs.size ? Math.max(0, s.expect - (performance.now() - s.began)) : 0; },
        cost(route) { const at = route && home.get(keyOf(route)); return at ? {warm:at.warm, cold:at.cold} : null; },
        // to: a worker to solve on instead of the key's own (which it then moves to). cancel(true): the
        // solve ran past its budget, so its worker is replaced (its caches go; they are by content).
        run(task, transfer, progress, retry, route, to) {
          if (dead) return Object.assign(Promise.reject(Error("worker")), {cancel() {}});
          const id = ++sequence, key = route ? keyOf(route) : null, at = key ? homeOf(key, task) : null, there = to != null ? slots[to] : null;
          const moving = !!at && !!there && there !== at.slot;
          if (moving) move(key, at, there);
          const slot = at ? at.slot : there || lightest(slot => slot.jobs.size * 1e12 + slot.load);
          if (!slot.jobs.size) { slot.began = performance.now(); slot.expect = moving ? Math.max(at.cold, 0) : expected(at); }
          let cancel;
          const answer = new Promise((ok, no) => {
            slot.jobs.set(id, {ok, no, at, key});
            cancel = hard => {
              if (!slot.jobs.has(id)) return;
              if (hard) { stop(slot); start(slot); } else { slot.jobs.delete(id); no(Object.assign(Error("cancelled"), {cancelled:true})); }
            };
            slot.w.postMessage({id, task, key}, transfer || []);
          });
          return Object.assign(answer, {cancel});
        },
        keep(ids) {
          const keep = new Set(ids);
          for (const [key, at] of home) if (!keep.has(key.slice(0, key.lastIndexOf(":")))) { at.slot.load -= at.weight; at.slot.stores.delete(key); at.slot.keyBytes.delete(key); home.delete(key); }
          for (const slot of slots) {
            for (const k of [...slot.stores.keys()]) if (!keep.has(k.slice(0, k.lastIndexOf(":")))) slot.stores.delete(k);
            for (const k of [...slot.keyBytes.keys()]) if (!keep.has(k.slice(0, k.lastIndexOf(":")))) slot.keyBytes.delete(k);
            slot.w.postMessage({keep:ids});
          }
        },
        pourBytes(id) {
          let sum = 0;
          const prefix = id + ":";
          for (const slot of slots) for (const [k, b] of slot.keyBytes) if (k.startsWith(prefix)) sum += b;
          return sum;
        },
        bytes() { return dead ? 0 : slots.reduce((sum, s) => sum + SOLVER_BASE_BYTES + s.bytes, 0); },
        close() {
          if (dead) return;
          dead = true; home.clear();
          for (const slot of slots) stop(slot);
          try { G.URL.revokeObjectURL(url); } catch { /* silent: best-effort-cleanup */ }
        }
      };
    } catch { solvers = false; }
    return solvers || null;
  }
  function streamDrawing(id, doc, drawing, result, extra) {
    const previous = new Map((doc.pcbDrawing?.pours || []).map((region, k) => [region, k]));
    const {pours} = drawing, rows = [], P = G.WafflePCBPours;
    let weight = 0, runs = [];
    result.drawing = {};
    for (const key of ["importedPourSignature", "sourceHatchSignature", "pourSignatures", "pourBoardSignatures", "pourSignatureVersion"])
      if (Object.hasOwn(drawing, key)) result.drawing[key] = drawing[key];
    result.hasPours = !!pours;
    // A new region held as runs (WafflePCBPours) goes as its fields and run keys: only the runs the
    // editor does not hold travel (those of the regions it has now, which this mirror shares, do not).
    const known = P.runIds([...previous.keys()]);
    const LIMIT = 131072;
    const post = msg => G.postMessage(extra ? {...msg, ...extra} : msg);
    const flush = () => { post({type:"regions", id, rows:rows.splice(0), runs:runs.splice(0)}); weight = 0; };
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
        for (const run of copper.runs) if (!known.has(run.id)) {known.add(run.id); send(P.runMessage(run));}
      } else if (retained == null) size = P.dataLength(region) + (region.links?.length || 0) * 32 + (region.arcs?.length || 0) * 8;
      if (rows.length && (rows.length >= 64 || weight + size > 131072)) {
        // Runs go with any message: the editor builds the regions once every message has come.
        post({type:"regions", id, rows:rows.splice(0), runs:runs.splice(0)}); weight = 0;
      }
      if (copper || size <= 131072) {rows.push(row);weight += size;continue;}
      const {data, links, arcs, ...small} = region;
      post({type:"regions", id, rows:[small], runs:runs.splice(0)});
      for (const [field, value, step] of [["data",data,131072], ["links",links,4096], ["arcs",arcs,4096]]) {
        if (value == null) continue;
        if (!value.length) post({type:"regionField",id,field,value});
        else for (let k = 0; k < value.length; k += step)
          post({type:"regionField",id,field,value:value.slice(k,k+step)});
      }
    }
    if (rows.length || runs.length) post({type:"regions", id, rows, runs});
  }
  // Text on copper is lettered as the editor letters it: a refill clears that ink, and a check asks whether the copper
  // was poured round it.
  const letterText = ({negation}) => G.WafflePolygonPour?.letterText(negation);
  function ensureServices({variant, length}) {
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
  }
  async function driveSteps(id, doc, P, g, pool, compMap, windowed, onCancel) {
    const prevSolverStats = solverStats;
    solverStats = windowed;
    try {
      let r = g.next();
      while (!r.done) {
        const t = performance.now();
        do {
          if (r.value?.repour) {
            // Every stale pour at once: prepared and finished here, solved by the solve workers.
            const result = await P._internal.repourParallel(doc, defs, {...r.value.repour, active:() => !cancelled.has(id)}, pool);
            if (!result || cancelled.has(id)) {onCancel?.(); return null;}
            r = g.next(result);
          } else if (r.value?.task) {
            let solved;
            // A pour's independent components keep their solved boundaries between refills, by content:
            // a full solve then solves only the components an edit changed (PourCore componentBatch).
            try {
              if (r.value.task.shapes?.remote) throw Object.assign(Error("need-store"), {needStore:true});
              solved = P._internal.core.keptSolve(r.value.task, compMap, keyOf(r.value), windowed);
            }
            catch (error) {r = g.throw(error); continue;}
            r = g.next(solved);
          } else r = g.next();
        } while (!r.done && performance.now() - t < 8);
        // Yield for cancellations without a nested timer's delay.
        if (!r.done) await P._internal.yieldTurn();
        if (cancelled.has(id)) {onCancel?.(); return null;}
      }
      await P._internal.yieldTurn();
      if (cancelled.has(id)) {onCancel?.(); return null;}
      return r.value;
    } finally {
      solverStats = prevSolverStats;
    }
  }
  function commitDrawing(d, drawing, stamp) {
    const previous = d.pcbDrawing?.pours;
    d.pcbDrawing = drawing;
    if (previous?.length) G.WafflePCBPours?.release?.(previous, drawing?.pours || []);
    if (stamp) d.sourcePourSignature = stamp;
    else delete d.sourcePourSignature;
  }
  async function speculateRefill(message) {
    const {id, overlay, removed = [], known, failed} = message;
    specPending = null;
    if (!project || !project.documents?.[board]) {
      G.postMessage({type:"result", id, speculative:true, skipped:true});
      return;
    }
    letterText(message);ensureServices(message);
    // The drop is another board: its own document in its own project. The journal has no versions for it, so no reader takes
    // what it keeps of the board at rest for this one, and what is made here is kept for no other. Its list is frozen: no
    // row changes, so a reader may keep what it made of the list (WaffleNoteFields).
    const rest = project.documents[board], P = G.WafflePolygonPour;
    const byId = index(rest.items), rows = [], items = rest.items.slice();
    for (const entry of overlay || []) {
      if (!entry || !entry.item) continue;
      const pos = byId.get(entry.id);
      if (pos == null) continue;
      const row = entry.item.id === entry.id ? entry.item : {...entry.item, id:entry.id};
      items[pos] = row;
      rows.push(row);
    }
    if (!rows.length) {
      G.postMessage({type:"result", id, speculative:true, skipped:true});
      return;
    }
    const doc = {...rest, items:Object.freeze(removed.length ? items.filter(i => !removed.includes(i.id)) : items)};
    const scratchProject = {...project, documents:project.documents.map(d => d === rest ? doc : d)};
    try {
      G.WaffleSignals?.attach?.(scratchProject);
      const {ruleSet} = P._internal.heldRules(doc, {project:scratchProject});
      const scratchArea = {sessions:new Map(), basis:new Map()};
      const g = P._internal.liveWorkerSteps(doc, defs, {
        project: scratchProject, known: known || [], failed: failed || {}, area: scratchArea, ruleSet,
        mirrorSignatures: new WeakMap(), boardText: {}, parallel: false, passing: true
      });
      const windowed = {};
      const value = await driveSteps(id, doc, P, g, null, new Map(), windowed);
      if (!value) return;
      const {drawing, ...result} = value;
      if (result.stats) result.stats.components = windowed;
      specPending = {id, rows, removed, drawing:drawing || null, stamp:result.stamp || null};
      if (drawing) streamDrawing(id, doc, drawing, result, {speculative:true});
      G.postMessage({type:"result", id, speculative:true, result});
    } finally {
      G.WaffleSignals?.attach?.(project);
    }
  }
  async function refill(message) {
    const {id, known, failed, incremental} = message;
    letterText(message);ensureServices(message);
    versions = keyVersions = null;
    if (message.rescope && (!G.WaffleEditSummary || G.WaffleJournal !== journal)) {
      // Fallback when no edit summary journal is installed on this thread.
      project = {...project, documents:project.documents.slice()};
      const d = project.documents[board];
      d.items = d.items.slice();
    }
    const doc = project.documents[board], P = G.WafflePolygonPour;
    G.WaffleSignals?.attach?.(project);
    // The same board sent whole (library, project, outer fields, copper, or unnarrowed edits changed):
    // each session's solution still belongs to the inputs stored beside it, and the local solve
    // compares those with the new inputs exactly. Only the preparation is made again in full,
    // because no list says which items changed.
    if (!incremental && message.sameBoard && carried?.size) {area.sessions = carried;area.dirtyBoxes = [];area.changedItems = null;}
    else if (!incremental || !area.dirtyBoxes) {area.sessions.clear();area.dirtyBoxes = null;area.changedItems = null;}
    carried = null;
    // Another board: its pours' solved components are of no use.
    if (!incremental && !message.sameBoard) {components.clear(); if (solvers) solvers.keep([]);}
    const useArea = {...area};
    // What the change touched beyond the edited rows, by the rules kit: those rows count as changed,
    // and every other row keeps its prepared shapes even under scoped clearance rules (narrowed).
    // A board sent whole, or a change the kit cannot narrow, prepares every row again.
    scopes ??= P._internal.scopeTable?.() || null;
    // The board's rule set, compiled once for this job: the scope table, the signing and the run read it.
    const {ruleSet} = P._internal.heldRules(doc, {project});
    if (scopes) {
      const ids = incremental && useArea.changedItems instanceof Set ? useArea.changedItems : null, items = new Map();
      if (ids) for (const id of ids) { const at = index(doc.items).get(id); if (at != null) items.set(id, doc.items[at]); }
      const touched = P._internal.scopeTouched(scopes, doc, defs, project, ids ? {ids, items} : null,
        {project, ruleSet, mirrorSignatures, ...(ids && {position: id => index(doc.items).get(id)})});
      if (touched) { for (const id of touched) ids.add(id); useArea.narrowed = true; }
    }
    // The jobs' changed rows, logged (polygon-pour.js logJob); the design rule worker reads the
    // changed rows for its own checks: its lists are not a refill's.
    P._internal.logJob(area, useArea, ++jobs, doc, defs, id => index(doc.items).get(id), !G.WaffleDRCWorker);
    useArea.basis = area.basis ??= new Map();
    if (!G.WaffleDRCWorker) {
      // For the table of rows the signing keeps with it (polygonBasisSteps): a stamp that changes when
      // the list gains, loses or moves a row, and each row's place in the list.
      useArea.order = order; useArea.position = id => index(doc.items).get(id);
      // Every edited row's box, before and after, is in dirtyBoxes (edited).
      useArea.rowBoxes = Array.isArray(useArea.dirtyBoxes);
    }
    // A cancelled solve still advances the mirror's items. An incomplete area solve cannot
    // establish which sessions were updated, so the next job must use a full solve.
    area.dirtyBoxes = []; area.changedItems = new Set(); pending = specPending = null;
    const pool = await solverPool(P);
    if (cancelled.has(id)) { forget(); return; }
    const g = P._internal.liveWorkerSteps(doc, defs, {project, known, failed, area:useArea, ruleSet, probe:message.probe,
      mirrorSignatures:mirrorSignatures ??= new WeakMap(), boardText:boardText ??= {}, parallel:!!pool});
    // How many changed components were solved only around the change, and how many in full after trying.
    const windowed = {};
    const value = await driveSteps(id, doc, P, g, pool, components, windowed, forget);
    if (!value) return;
    // Nothing was solved: as after a cancelled refill, the next one signs and solves in full.
    if (value.engine) {forget(); G.postMessage({type:"result", id, result:value, cacheBytes:cacheMemoryBytes(), signed:G.WaffleLayers.signed.pairs()}); return;}
    if (solvers) for (const [pid, s] of area.sessions) s.bytes = (s.localBytes ?? s.bytes ?? 0) + solvers.pourBytes(pid);
    P._internal.boundSessions(area.sessions, solvers ? SOLVER_SESSION_BYTES : SESSION_BYTES, value.ids);
    if (components.size || solvers) {
      // Keep cached components only for pours retained in the active working set (area.sessions + refilled).
      const active = new Set(area.sessions.keys());
      for (const pid of value.ids || []) active.add(pid);
      for (const key of components.keys()) if (!active.has(key.slice(0, key.lastIndexOf(":")))) components.delete(key);
      if (solvers) solvers.keep([...active]);
    }
    const {drawing, ...result} = value;
    if (result.stats) result.stats.components = windowed;
    if (drawing) {
      pending = {id, drawing, stamp:result.stamp};
      streamDrawing(id, doc, drawing, result, null);
    }
    G.postMessage({type:"result", id, result, cacheBytes:cacheMemoryBytes(), signed:G.WaffleLayers.signed.pairs()});
  }

  async function run() {
    if (busy) return;
    busy = true;
    while (queue.length) {
      const m = queue.shift();
      try {
        load();
        if (open && m.type !== "field") seal();
        G.WaffleLayers?.signed.take(m.signed);
        if (m.type === "reset") { cancelRest(); reset(m); }
        else if (m.type === "release") releaseCache(true);
        else if (m.type === "document") {
          const {fields, drawing} = m;
          incoming = specPending = null;
          const d = project.documents[m.index] = {...fields, items:[], ...(drawing ? {pcbDrawing:drawing} : {})};
          const slot = slotMeta[m.index] ??= {items:0, outer:0, pours:0, seen:false};
          if (slot.seen) slot.outer++;
          slot.seen = true;
          docMeta.set(d, slot); outerVer++; versions = keyVersions = null;
          if (m.index === board) { positions = null; order++; }
          if (area) area.unlisted = true;
        } else if (m.type === "drawing") {
          const d = project.documents[m.index];
          previousCopper = d.pcbDrawing?.pours; incoming = specPending = null;
          if (m.drawing) d.pcbDrawing = {...m.drawing,...(m.hasPours && {pours:[]})};
          else delete d.pcbDrawing;
          if (m.stamp == null) delete d.sourcePourSignature;
          else d.sourcePourSignature = m.stamp;
          const meta = docMeta.get(d); if (meta) meta.pours++;
          versions = keyVersions = null;
        } else if (m.type === "runs") {
          // The runs of the copper rows that follow, by id (WafflePCBPours.runMessage).
          incoming ??= new Map();
          for (const run of m.runs) incoming.set(run.id, run);
        } else if (m.type === "items" || m.type === "copper") {
          const d = project.documents[m.index];
          const rows = m.type === "items" ? d.items : (d.pcbDrawing.pours ??= []);
          if (m.type === "copper") {
            // A row is a region, the position of one the mirror holds, or a region held as runs: its
            // fields and run ids, the runs being the ones just sent or the ones the mirror's regions hold.
            const P = G.WafflePCBPours;
            let lookup;
            for (const row of m.rows) {
              let region = typeof row === "number" ? previousCopper?.[row] : row;
              if (row?.fields && Array.isArray(row.runs)) {
                lookup ??= P.runLookup([...(previousCopper || []), ...rows].filter(r => P.copperOf(r)));
                region = P.fromRuns(row.fields, row.runs, incoming, lookup);
              }
              if (!region) throw Error("The live pour mirror lost its copper.");
              rows.push(region);
            }
          } else {
            rows.push(...(m.index === board ? m.rows.map(held) : m.rows));
            const meta = docMeta.get(d); if (meta) meta.items++;
            versions = keyVersions = null;
            if (m.index !== board) outerVer++;
            else { positions = null; order++; }
          }
          lastRow = rows[rows.length-1];
        } else if (m.type === "definitions") {
          mirrorSignatures = boardText = null; // Footprint geometry also contributes to a part's signature.
          unlist();
          libVer++; outerVer++; versions = keyVersions = null;
          for (const row of m.rows) { defs.set(row.id, row); project.library.push(row); }
          lastRow = m.rows.at(-1);
        } else if (m.type === "field") {
          // Sliced data is the one path that appends to a row already in the mirror.
          mirrorSignatures = boardText = null;
          unlist();
          if (G.WafflePackedBoard.is(lastRow)) unseal();
          const p = lastRow[m.field];
          if (p == null) lastRow[m.field] = m.value;
          else if (Array.isArray(p)) p.push(...m.value);
          else lastRow[m.field] += m.value;
          if (area?.changedItems?.size) area.dirtyBoxes = null; // Split rows finish after the delta is applied.
        } else if (m.type === "append" || m.type === "remove" || m.type === "replace" || m.type === "insert") { specPending = null; patch(m); }
        else if (m.type === "count") {
          if (project.documents[board].items.length !== m.length) throw Error("The live pour mirror lost its item order.");
        } else if (m.type === "project") {
          // Project fields (rules, classes, parameters). The documents and the library keep their identity.
          project = {...m.fields, documents:project.documents, library:project.library};
          projectVer++; paramsVer++; outerVer++; versions = keyVersions = null;
          unlist();
        } else if (m.type === "fields") {
          // The board's own fields change in place: its online engine is keyed by the document.
          const d = project.documents[m.index];
          for (const key of Object.keys(d)) if (key !== "items" && key !== "pcbDrawing" && !Object.hasOwn(m.fields, key)) delete d[key];
          Object.assign(d, m.fields);
          const meta = docMeta.get(d); if (meta) meta.outer++; outerVer++; versions = keyVersions = null;
          unlist();
        } else if (m.type === "models") G.WafflePartModels.learn(m.rows, G.WaffleSTEPImport);
        else if (m.type === "drc") {
          const doc = project.documents[board], ids = area.changedItems;
          previousCopper = incoming = null;
          if (m.incremental) changesFrom ??= m.from;
          // Retain any full enclosure payload even if this queued request was superseded, so a later
          // cached request on the same mirror still finds its triangle mesh.
          if (m.enclosure && !m.enclosure.cached) G.WaffleDRCWorker.rememberEnclosure?.(doc, m.enclosure);
          // A cancelled check is skipped. Its edits stay in the mirror for the next check.
          if (cancelled.delete(m.id)) continue;
          letterText(m);
          versions = m.version ?? null; keyVersions = m.keyVersions ?? null;
          // Without an edit summary journal on this thread, give a delta its own item array.
          if (ids.size && (!G.WaffleEditSummary || G.WaffleJournal !== journal)) doc.items = doc.items.slice();
          const items = new Map(), was = new Map();
          for (const id of ids) {
            const at = index(doc.items).get(id);
            if (at != null) items.set(id,doc.items[at]);
          }
          if (ids.size) for (let k = stepAfter(wasPos); k < history.length; k++) {
            const s = history[k];
            if (ids.has(s.id) && !was.has(s.id)) was.set(s.id, s.was);
          }
          // The copper's state is read by the pour engine: it keeps this mirror's item signatures.
          G.WafflePolygonPour?._internal?.mirrorBoard?.(doc, mirrorSignatures ??= new WeakMap());
          running = m.id;
          G.postMessage({type:"started", id:m.id});
          // What waits does not start from this check: another kind of check is next, or more than items and copper changed.
          // (With nothing waiting yet, the check of the edit that overtook this one is still on its way.)
          const wasted = () => (queue.find(q => q.type === "drc" && !cancelled.has(q.id))?.operation ?? "online") !== "online" || queue.some(q => REBUILDS.has(q.type));
          const result = await G.WaffleDRCWorker.check(project,doc,defs,{...m,from:changesFrom,tell:value => G.postMessage({type:"progress", id:m.id, value})},{ids,items,was,reader:journal},() => cancelled.has(m.id),wasted);
          running = 0;
          // Online and batch checks advance the engine to this revision, unless they stopped before it (null).
          if (result && (m.operation === "online" || m.operation === "batch")) {ids.clear(); changesFrom = null; wasPos = position;}
          // An editor that reads finding tables (m.tables) gets the lists as tables, their streams transferred.
          if (!cancelled.delete(m.id)) G.postMessage({type:"result",id:m.id,result,signed:G.WaffleLayers.signed.pairs()}, m.tables && G.WaffleFindingTable ? G.WaffleFindingTable.pack(result) : []);
        } else if (m.type === "refill") {
          cancelRest();
          running = m.id;
          if (!cancelled.has(m.id)) await refill(m);
          else {forget();area.dirtyBoxes = null;carried = specPending = null;}
          running = 0;
          cancelled.delete(m.id);
        } else if (m.type === "speculateRefill") {
          cancelRest();
          running = m.id;
          if (!cancelled.has(m.id)) await speculateRefill(m);
          running = 0;
          cancelled.delete(m.id);
        } else if (m.type === "accept" && pending?.id === m.id) {
          const d = project.documents[board];
          commitDrawing(d, pending.drawing, pending.stamp);
          const meta = docMeta.get(d); if (meta) meta.pours++; versions = keyVersions = null;
          pending = null;
        } else if (m.type === "acceptSpeculate" && specPending?.id === m.id && project?.documents?.[board]) {
          const {rows, removed, drawing, stamp} = specPending, d = project.documents[board];
          specPending = null;
          if (removed.length) patch({type:"remove", keys:removed});
          if (rows.length) { patch({type:"replace", rows}); d.items = d.items.slice(); order++; }
          if (drawing) { commitDrawing(d, drawing, stamp); const meta = docMeta.get(d); if (meta) meta.pours++; }
          versions = m.version !== undefined ? (m.version ?? null) : null; keyVersions = null;
          if (m.from != null) changesFrom ??= m.from;
          forget(); unlist();
          if (area) area.dirtyBoxes = null;
          carried = previousCopper = incoming = pending = mirrorSignatures = boardText = null;
        }
      } catch (error) {
        // A malformed setup message fails the worker itself. A failure while solving is
        // associated with this request, so the editor can recover with its fallback.
        if (!m.id) {setTimeout(() => {throw error;}, 0);break;}
        const isSpec = m.type === "speculateRefill";
        if (!isSpec) forget();
        cancelled.delete(m.id); running = 0;
        // A failed rule pass may have stopped part way: the next check starts again from the mirror.
        if (m.type === "drc") G.WaffleDRCWorker.forget(project.documents[board]);
        G.postMessage({type:"result", id:m.id, ...(isSpec ? {speculative:true} : null), error:String(error?.message || error)});
      }
    }
    busy = false;
    scheduleRest();
  }
  G.onmessage = ({data}) => {
    if (data.type === "cancel") {
      if (running === data.id || queue.some(m => m.id === data.id && (m.type === "refill" || m.type === "drc" || m.type === "speculateRefill"))) cancelled.add(data.id);
    } else {cancelRest();queue.push(data);run();}
  };
})();
