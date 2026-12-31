"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleJobHost && typeof require === "function") require("../../shell/loader-workers/job-host.js");
if (!globalThis.WaffleI18n && typeof require === "function") require("../../shell/prefs-theme-i18n/i18n.js");
// DRC and live refill both mirror a board at its committed journal position. A cold read
// sends bounded messages; an ordinary edit sends only changed rows, in document order.
globalThis.WaffleLivePourClient = (() => {
  const ROWS = 64, SLICE_MS = 4, TIMEOUT_MS = 120000;
  // A DRC request waits behind the rule pass already running on the mirror, which ends at its next step once it is
  // cancelled. A full Manual DRC of the largest boards takes seconds, so only a hung worker
  // reaches these limits. The certificate store is idle work and may take longer.
  const DRC_TIMEOUT_MS = {online:90000, extra:90000, batch:180000, report:180000, pours:180000, certificates:300000, bodies:180000};
  // A request the board's edit overtook. It is expected, many times a second while editing, and nothing
  // reads where it was made: it carries no stack trace.
  const moved = () => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    try { return Object.assign(Error("The board changed."), {cancelled:true}); } finally { Error.stackTraceLimit = limit; }
  };
  const countItems = project => (project?.documents || []).reduce((n, d) => n + (d.items?.length || 0), 0);
  // The length of a board's copper, counted once for each array of regions.
  const copperSizes = new WeakMap();
  function copperSize(doc) {
    const pours = doc?.pcbDrawing?.pours;
    if (!pours) return 0;
    let size = copperSizes.get(pours);
    if (size === undefined) copperSizes.set(pours, size = pours.reduce((n, region) => n + (globalThis.WafflePCBPours?.dataLength(region) ?? 0), 0));
    return size;
  }
  let workers = 0; // numbers every worker a client starts on this page
  const defer = () => new Promise(resolve => {
    if (globalThis.requestIdleCallback) globalThis.requestIdleCallback(resolve, {timeout:50});
    else setTimeout(resolve, 0);
  });
  const outerOf = v => (globalThis.WaffleJournal?.outerOf ?? globalThis.WaffleFixedJournal?.outerOf)?.(v);
  function stableVersions(a, b, doc, check) {
    if (!a || !b || a.length !== b.length) return false;
    return a.every(([d, v], k) => {
      const [next, x] = b[k];
      return d === next && v && x && v.floor === x.floor && outerOf(v) === outerOf(x) &&
        (v.pours === x.pours || check && d === doc) && v.project === x.project && v.library === x.library &&
        v.parameters === x.parameters && (d === doc || v.items === x.items);
    });
  }
  function versionsFor(project, journal) {
    if (!project?.documents) return null;
    const versions = journal?.projectDocumentVersions?.(project, true);
    return project.documents.map((d, i) => [d, versions?.[i] ?? journal?.documentVersions?.(d, project, true) ?? journal?.verifiedDocumentVersions?.(d, project)]);
  }
  const sameVersions = (previous, current, board) => stableVersions(previous, current, board, false);

  const t = globalThis.WaffleI18n.define({
    "faults.refill": "Polygon pours are no longer refilled.",
    "faults.refill_board": "Polygon pours of “{board}” are no longer refilled.",
    "faults.drc": "Design rule checks stopped working.",
    "faults.drc_batch": "The design rule check of “{board}” stopped working.",
    "faults.drc_online": "Online DRC of “{board}” stopped working.",
    "faults.drc_part": "A design rule check of “{board}” stopped working.",
    "faults.tiles": "Previews of polygon pours stopped working."
  });
  const REFILL = {id:"refill", name:"live pour worker", get says() { return t("faults.refill"); }};
  const DRC = {id:"drc", name:"design rule worker", get says() { return t("faults.drc"); }};
  // What a request is about: the refill of one board, or one check of it.
  function subject(doc, defs, project, journal, still, command) {
    if (command.type === "refill") return {id:"refill " + doc.id, says:t("faults.refill_board", {board:doc.name})};
    const {operation, extra = "", nets = []} = command;
    return {id:[operation, doc.id, extra, ...nets].join(" "),
      says:t(operation === "batch" ? "faults.drc_batch" : operation === "online" ? "faults.drc_online" : "faults.drc_part", {board:doc.name})};
  }
  // The refill worker is in the text of the design rule worker.
  const engineText = () => '"use strict";\n' + (globalThis.WaffleEngine?.workerSource?.() || "") + "\n";
  const refillWorker = () => WaffleWorkerPool.start("packages/pcb-pours/live-pour-worker.js", "WaffleDRCWorkerSource", engineText);
  // One that never said a word: where none can run, asking for another does not help. What was asked ends with that, and
  // nothing has failed that did run.
  async function unheard(lasting, error, lost) {
    if (await WaffleWorkerPool.runs()) lost(error);
    else {error.unavailable = true; lasting.close(error);}
  }
  // The STEP files of parts that a rule measures (part-models.js): a worker keeps the shape of each for as long as it runs. One
  // that could not be read is asked for again by the next check.
  //   learn(read, whole)  read(known, give) returns the rows, or gives them one by one with the buffers to transfer; give is
  //                       false once the worker is gone. known: each file's key and stamp. whole: a link dropped meanwhile
  //                       has them read again
  //   drop(links)         files of KiCad's folders that are others by now; all of them without links
  function partFiles(post, gone) {
    const known = new Map(), isLink = key => key.startsWith("${");
    let reading = Promise.resolve(), dropped = 0;
    const forget = key => {if (key === "${") {for (const k of [...known.keys()]) if (isLink(k)) known.delete(k);} else known.delete(key);};
    function give(rows, buffers = []) {
      if (gone()) return false;
      for (const {key, stamp, bytes, shape, drop} of rows) if (!drop && (bytes || shape && !shape.error)) known.set(key, stamp); else forget(key);
      if (rows.length) post({message:{type:"models", rows}, buffers});
      return true;
    }
    async function next(read, whole) {
      for (let tries = 0, before = null; !gone() && tries < 4 && before !== dropped && (whole || !tries); tries++) {
        before = dropped;
        const rows = await read(known, give);
        if (!whole || before === dropped) give(rows || []);
      }
    }
    return {
      learn(read, whole = false) {const run = () => next(read, whole); return reading = reading.then(run, run);}, // one after the other: the next finds what this one sent
      drop(links) {
        const list = links == null ? ["${"] : [links].flat();
        if (!list.length) return;
        dropped++; give(list.map(key => ({key, drop:true})));
      }
    };
  }
  // One worker with its mirror of a board, for as long as the client is used: it is replaced when it is lost, and what was
  // asked is asked again, from the board as it is then (WaffleJobHost.lasting).
  //   createWorker()  the worker, or a promise of it; nothing where none can start. The worker has the engine if the page
  //                   did when it started: a check does not load it, and one that loads later leaves the worker and its
  //                   mirror as they are
  //   needed()        (optional) while it returns true, what the window shows needs the worker and its mirror
  //   service         REFILL or DRC; retried() is called when the user has a failed one tried again
  function create(createWorker = refillWorker, copy, needed, service = REFILL) {
    let worker, models, mirror, active, specActive, waiting = null, sequence = 0, generation = 0, cacheBytes = 0;
    let revision = null, held = {}; // the board's revision, as last asked about, and the {project, doc} the worker is given
    const lasting = globalThis.WaffleJobHost.lasting({
      service:{owner:"pcb-pours", recovery:"rebuild", restarts:1, ...service}, subject, start, silenceMs,
      holding:{of:() => held.project, bytes, needed}, busy:() => !!specActive, revision:() => revision
    });
    // A mirror with its indexes, plus the refill worker's reported session and nested-solver memory.
    function bytes() {
      const items = countItems(held.project);
      if (service.id === DRC.id) return 16e6 + 3e3 * items;
      return 16e6 + 1.2e3 * items + 2 * copperSize(held.doc) + cacheBytes;
    }
    // A DRC request can wait behind a cancelled Manual DRC, which runs to the end: its own limit starts when the worker
    // reports that it started this request.
    function silenceMs(begun, doc, defs, project, journal, still, command) {
      if (command.type !== "drc") return TIMEOUT_MS;
      const limit = DRC_TIMEOUT_MS[command.operation] ?? DRC_TIMEOUT_MS.batch;
      return begun ? limit : limit + DRC_TIMEOUT_MS.batch;
    }
    // Command macros receive read-only proxies. Project those to plain records one bounded
    // message at a time; editor documents already support native structured cloning.
    const post = data => worker.postMessage(copy ? copy(data) : data);
    function ask(data, command, still, drive, onPost, progress) {
      return new Promise((resolve, reject) => {
        const span = globalThis.WaffleDiagnostics?.performance?.queue(data.type === "drc" ? "drc" : "pours", "request");
        const request = {id:++sequence, command, resolve, reject, rows:[], runs:new Map(), bytes:0, receive:0, span, progress};
        active = request;
        if (specActive) cancelSpeculate();
        drive(request.id).then(() => {
          if (active !== request || !still()) throw moved();
          request.span?.start();
          post({...data, id:request.id});
          onPost?.();
        }).catch(error => {
          if (active !== request) return;
          // An interrupted reset or delta may only have sent part of its data.
          mirror = null;
          finish(request, error);
        });
      });
    }

    function finish(request, error, result) {
      if (active !== request) return;
      active = null;
      request.span?.end(error?.cancelled ? "cancelled" : error ? "failed" : "completed");
      if (error) request.reject(error);
      else request.resolve(result);
    }
    function finishSpec(request, error, result) {
      if (specActive !== request) return;
      specActive = null; clearTimeout(request.timer); lasting.used();
      if (error) request.reject(error);
      else request.resolve(result);
    }
    function close(error = moved()) { waiting = null; lasting.close(error); }
    function cancel() {
      const request = active, asked = waiting;
      waiting = null;
      if (request) {
        // A job that has reached the solve already applied its delta. Incomplete setup
        // never advances the mirror cursor.
        try {worker?.postMessage({type:"cancel", id:request.id});}
        catch {mirror = null;}
        finish(request, moved());
      }
      asked?.drop(moved());
    }
    // One request at a time: a newer one supersedes it, whether it was sent or waits for a worker.
    function call(...request) {
      const still = request[4];
      if (!still()) return Promise.reject(moved());
      cancel();
      held = {project:request[2], doc:request[0]};
      const asked = waiting = lasting.run(...request), over = () => {if (waiting === asked) waiting = null;}; // (it holds the board and the answer)
      asked.then(over, over);
      return asked;
    }
    // The worker lets go of its pours' sessions and nested solve workers (their next refill prepares
    // and solves in full). Its mirror of the board stays.
    function release() { cacheBytes = 0; worker?.postMessage({type:"release"}); }
    function cancelSpeculate() {
      if (!specActive) return false;
      const request = specActive;
      try {worker?.postMessage({type:"cancel", id:request.id});}
      catch { /* never touch mirror */ }
      finishSpec(request, null, null);
      return true;
    }
    function canSpeculate(board, defs, project, journal) {
      if (!worker || active || !board || mirror?.doc !== board) return null;
      if (defs == null || mirror.defs !== defs || project == null || mirror.project !== project) return null;
      const drawing = board.pcbDrawing;
      if (mirror.pours !== drawing?.pours || mirror.signatures !== drawing?.pourSignatures ||
        mirror.stamp !== board.sourcePourSignature || mirror.unverified !== WaffleCopper.unverified(drawing)) return null;
      if (!journal || typeof journal.recordedChanges !== "function") return null;
      const versions = versionsFor(project, journal), v = versions?.find(([d]) => d === board)?.[1];
      if (!v || v.seq == null || v.seq !== mirror.seq || v.pours !== mirror.pourVersion) return null;
      if (!stableVersions(mirror.versions, versions, board, false)) return null;
      const ch = journal.recordedChanges(board, mirror.seq);
      if (!ch?.ids || ch.seq !== mirror.seq || ch.ids.size !== 0) return null;
      return {seq:v.seq, versions};
    }
    function speculate(board, payload, still = () => true) {
      const overlay = Array.isArray(payload?.overlay) ? payload.overlay : [];
      if (!overlay.length || !canSpeculate(board, payload?.defs, payload?.project, payload?.journal) || !still()) return Promise.resolve(null);
      if (specActive) cancelSpeculate();
      const known = payload?.known ? [...payload.known] : [];
      const failed = payload?.failed || {};
      return new Promise((resolve, reject) => {
        const request = {id:++sequence, resolve, reject, still, overlayCount:overlay.length, removed:payload.removed || [], rows:[], runs:new Map(), bytes:0, receive:0, speculative:true, timer:0};
        specActive = request;
        request.timer = setTimeout(() => { if (specActive === request) cancelSpeculate(); }, TIMEOUT_MS);
        try {
          post({
            type: "speculateRefill",
            id: request.id,
            overlay,
            removed: request.removed,
            known,
            failed,
            signed: WaffleLayers.signed.pairs(),
            variant: payload?.variant ?? globalThis.WaffleEngine?.variant,
            length: payload?.length != null ? !!payload.length : !!globalThis.WaffleLength,
            negation: WaffleSchAppearance.singleNegation()
          });
        } catch (error) {
          finishSpec(request, error);
        }
      });
    }
    // Bytes received for new copper (its data, links and arcs as cloned, and the run tables).
    const weigh = value => typeof value === "string" ? value.length : ArrayBuffer.isView(value) ? value.byteLength :
      Array.isArray(value) ? value.reduce((n, x) => n + (typeof x === "number" ? 8 : weigh(x)), 8) :
      value && typeof value === "object" ? Object.values(value).reduce((n, x) => n + weigh(x), 8) : 8;
    const joinParts = (list, len, base) => {
      if (!base) return base;
      if (list.length === 1) return list[0];
      const out = new base.constructor(len);
      for (let i = 0, o = 0; i < list.length; i++) { out.set(list[i], o); o += list[i].length; }
      return out;
    };
    function applyChunk(request, data) {
      if (data.type === "regions") {
        // Rows: a kept region's index, a region held as runs ({fields, runs: keys}), or a region.
        request.rows.push(...data.rows);
        // A run larger than a message comes in parts (more: true until the last): accumulate chunks
        // in O(1) per chunk and join once on the final part instead of reallocating per chunk.
        for (const run of data.runs || []) {
          const had = request.runs.get(run.id);
          let next = run;
          if (had?.more) {
            const parts = request.runParts?.get(run.id);
            if (parts) {
              if (run.bytes?.length) { parts.bytes.push(run.bytes); parts.bytesLen += run.bytes.length; }
              if (run.arcs?.length) { parts.arcs.push(run.arcs); parts.arcsLen += run.arcs.length; }
              if (run.more) next = had;
              else {
                request.runParts.delete(run.id);
                next = {...had, more: false, bytes: joinParts(parts.bytes, parts.bytesLen, had.bytes),
                  ...(had.arcs != null ? {arcs: joinParts(parts.arcs, parts.arcsLen, had.arcs)} : null)};
              }
            }
          } else if (run.more) {
            (request.runParts ||= new Map()).set(run.id, {
              bytes: run.bytes?.length ? [run.bytes] : [], bytesLen: run.bytes?.length || 0,
              arcs: run.arcs?.length ? [run.arcs] : [], arcsLen: run.arcs?.length || 0
            });
          }
          request.runs.set(run.id, next); request.bytes += weigh(run);
        }
        for (const row of data.rows) if (typeof row !== "number") request.bytes += weigh(row);
        return true;
      }
      if (data.type === "regionField") {
        const row = request.rows.at(-1), field = row[data.field];
        if (field == null) row[data.field] = data.value;
        else if (Array.isArray(field)) field.push(...data.value);
        else row[data.field] += data.value;
        request.bytes += weigh(data.value);
        return true;
      }
      return false;
    }
    const fallback = createWorker === refillWorker && service.id === "refill";
    function start(heard, lost) {
      let made;
      try {made = createWorker();} catch { /* reported by begin */ }
      const open = opened => {
        if (opened) return begin(opened, heard, lost);
        const error = Object.assign(Error("The board worker could not start."), {unavailable:true});
        if (fallback) return unheard(lasting, error, e => {throw e;});
        throw error;
      };
      return made?.then ? made.then(open) : open(made);
    }
    // A new worker holds nothing: with no mirror, its first request sends the whole board. What else it must be told goes here.
    function begin(opened, heard, lost) {
      let gone = null, spoke = false;
      const files = partFiles(data => opened.postMessage(data.message, data.buffers), () => !!gone);
      worker = opened; models = files; mirror = null; generation = ++workers;
      function end(error) {
        if (gone) return;
        gone = error || moved();
        opened.terminate();
        worker = null; models = null; mirror = null; held = {}; cacheBytes = 0;
        if (specActive) finishSpec(specActive, null, null);
        if (active) finish(active, gone);
      }
      const crashed = event => {
        event.preventDefault?.();
        const error = Object.assign(Error(event.message || "The board worker could not start."), {code:"worker-lost"});
        if (spoke || !fallback) lost(error); else unheard(lasting, error, lost);
      };
      opened.onerror = crashed;
      opened.onmessageerror = crashed;
      opened.onmessage = ({data}) => {
        spoke = true;
        if (worker !== opened || !data) return;
        if (typeof data.cacheBytes === "number") cacheBytes = data.cacheBytes;
        if (data.type === "memory") return;
        const isSpec = !!data.speculative;
        const request = isSpec ? specActive : active;
        if (!request || data.id !== request.id) return;
        const t = performance.now();
        WaffleLayers.signed.take(data.signed, true); // (what the worker found out of the copper of an earlier build)
        if (data.type === "started") heard(request.command);
        else if (data.type === "progress") request.progress?.(data.value);
        else if (applyChunk(request, data)) { /* assembled */ }
        else if (isSpec) {
          if (data.skipped || (request.still && !request.still())) finishSpec(request, null, null);
          else if (data.error) finishSpec(request, Error(data.error));
          else {
            const receive = Math.max(request.receive, performance.now() - t);
            finishSpec(request, null, {...data.result, rows:request.rows, runs:request.runs, request:request.id, receive, bytes:request.bytes, worker:generation,
              transport:{mode:"speculative", rows:request.overlayCount, removed:request.removed, messages:1, ms:0, longest:0, clone:0, receive}});
          }
          return;
        } else if (data.error) {
          mirror = null; finish(request, Error(data.error));
        } else {
          request.span?.ready();
          const result = WaffleFindingTable.unpack(data.result);
          finish(request, null, {...result, rows:request.rows, runs:request.runs, request:request.id, receive:request.receive, bytes:request.bytes, worker:generation});
        }
        request.receive = Math.max(request.receive, performance.now() - t);
      };
      // The last of a request reads the STEP files that it measures, which go to the worker first.
      return {close:end, async run(...request) {
        if (request[7]) await files.learn(request[7], true);
        if (gone) throw gone;
        return send(...request);
      }};
    }

    function* batches(type, values, index, stats, ids) {
      let rows = [];
      for (const row of values) {
        const huge = (row.points?.length || 0) > 4096 || (globalThis.WafflePCBPours?.dataLength?.(row) ?? row.data?.length ?? 0) > 131072 ||
          (row.links?.length || 0) > 4096 || (row.arcs?.length || 0) > 4096;
        if (!huge) rows.push(row);
        if (rows.length && (huge || rows.length === ROWS)) {
          yield {type, index, rows};
          rows = [];
        }
        if (huge) {
          // Long contours and polyline arrays also use bounded clone messages.
          const {points, data, links, arcs, ...small} = row;
          yield {type, index, rows:[small]};
          for (const [field, value, size] of [["points",points,4096], ["data",data,131072], ["links",links,4096], ["arcs",arcs,4096]]) {
            if (value == null) continue;
            if (!value.length) yield {type:"field", field, value};
            else for (let k = 0; k < value.length; k += size) yield {type:"field", field, value:value.slice(k, k+size)};
          }
        }
        if (ids) ids.add(row.id);
        stats.rows++;
      }
      if (rows.length) yield {type, index, rows};
    }
    // Copper rows for the mirror. A region the engine holds as runs (WafflePCBPours) goes as its fields
    // and run ids, after the runs the mirror does not hold yet, as bytes: its text is never joined. A
    // retained position (a number) and a region held as text go as they are.
    // known: the ids of the runs the mirror holds. sent (optional): each region sent as runs, to its ids.
    function* copper(regions, index, stats, known, sent) {
      const P = globalThis.WafflePCBPours, rows = [];
      let runs = [], weight = 0;
      for (const row of regions) {
        const c = !copy && row && typeof row === "object" && P?.copperOf?.(row);
        if (!c || (row.links?.length || 0) > 4096) {rows.push(row); continue;}
        const ids = c.runs.map(run => run.id);
        for (const run of c.runs) {
          if (known.has(run.id)) continue;
          known.add(run.id);
          const record = P.runMessage(run), size = record.bytes.byteLength + (record.arcs?.byteLength || 0) + 12 * record.n + 64;
          if (runs.length && weight + size > 131072) {yield {type:"runs", runs}; runs = []; weight = 0;}
          runs.push(record); weight += size;
        }
        sent?.set(row, ids);
        rows.push({fields:P.fieldsOf(row), runs:ids});
      }
      if (runs.length) yield {type:"runs", runs};
      yield* batches("copper", rows, index, stats);
    }
    // One document's fields, drawing, items and copper, replacing that document in the mirror.
    function* documentRows(d, index, stats, ids, sent) {
      const {items, pcbDrawing, ...fields} = d;
      const {pours, ...drawing} = pcbDrawing || {};
      yield {type:"document", index, fields, drawing:pcbDrawing ? drawing : null};
      yield* batches("items", items || [], index, stats, ids);
      if (pours) {
        if (!pours.length) yield {type:"copper", index, rows:[]};
        else yield* copper(pours, index, stats, new Set(), sent);
      }
    }
    function* snapshot(project, doc, defs, stats, ids, sent) {
      const {documents, library, ...fields} = project;
      const board = documents.indexOf(doc);
      yield {type:"reset", fields, board};
      for (let index = 0; index < documents.length; index++)
        yield* documentRows(documents[index], index, stats, index === board ? ids : null, index === board ? sent : null);
      yield* batches("definitions", defs.values(), null, stats);
    }
    // The board's journal edits since the mirror's cursor. In-place changes and appends keep their
    // positions; otherwise (undo of a delete, an insert, a reorder) the changed rows are removed and
    // reinserted at their current positions. Unchanged rows keep their relative order in both.
    function boardEdits(doc, journal, previous) {
      const ordered = journal.orderedItemChanges?.(doc, previous.seq, id => previous.ids.has(id));
      if (ordered) return ordered;
      const change = journal.recordedChanges?.(doc, previous.seq);
      if (!change?.ids) return null;
      const at = new Map();
      if (change.items.size) doc.items.forEach((item, k) => {if (change.items.get(item.id) === item) at.set(item.id, k);});
      if (at.size !== change.items.size) return null;
      return {change, at, length:doc.items.length, insert:[...change.items.values()].sort((a, b) => at.get(a.id) - at.get(b.id))};
    }
    // A DRC mirror follows project and other documents' edits without a new snapshot. A new journal
    // floor or library resets it; so does a change to the document list.
    function checkEdits(previous, versions, doc, project, journal) {
      const a = previous.versions;
      if (!a || a.length !== versions.length) return null;
      const plan = {documents:[], outer:false, project:false};
      for (let k = 0; k < versions.length; k++) {
        const [d, v] = a[k], [next, x] = versions[k];
        if (d !== next || !v || !x || v.floor !== x.floor || v.library !== x.library) return null;
        if (v.project !== x.project || v.parameters !== x.parameters) plan.project = true;
        if (d === doc) plan.outer = outerOf(v) !== outerOf(x);
        else if (v.items !== x.items || outerOf(v) !== outerOf(x) || v.pours !== x.pours) plan.documents.push(k);
      }
      // (a folder project that nobody has edited has no journal: its verified versions say that nothing moved)
      const items = boardEdits(doc, journal, previous) ?? (journal?.verifiedDocumentVersions?.(doc, project) && stableVersions(a, versions) ?
        {change:{ids:new Set(), items:new Map()}, append:[]} : null);
      return items && Object.assign(items, plan);
    }
    async function send(doc, defs, project, journal, still, command, progress) {
      if (!still()) throw moved();
      held = {project, doc};
      const start = performance.now();
      const versions = versionsFor(project, journal), v = versions.find(([d]) => d === doc)?.[1];
      revision = v?.seq;
      const drawing = doc.pcbDrawing, pours = drawing?.pours, signatures = drawing?.pourSignatures, unverified = WaffleCopper.unverified(drawing);
      const previous = mirror, check = command.type === "drc";
      const scoped = !check && WafflePolygonPour._internal.scopedWorkerSnapshot(doc,project);
      const sameCopper = previous && previous.pours === pours && previous.signatures === signatures &&
        previous.unverified === unverified && previous.stamp === doc.sourcePourSignature && previous.pourVersion === v?.pours;
      // Rules that read other objects (scoped) still take item deltas: the worker's edit-summary
      // journal updates compiled rules and scope indexes incrementally (falling back to fresh
      // identities on rescope when no edit-summary journal is present on that thread).
      const edits = v && previous?.doc === doc && previous.project === project && (check ? checkEdits(previous, versions, doc, project, journal) :
        previous.defs === defs && sameCopper && stableVersions(previous.versions, versions, doc, check) &&
        boardEdits(doc, journal, previous));
      const setup = performance.now() - start;
      const stats = {mode:edits ? scoped ? "scoped-journal" : "journal" : scoped ? "scoped-snapshot" : "snapshot", rows:0, messages:0, ms:setup, longest:setup, clone:0};
      const ids = edits ? previous.ids : new Set();
      const index = project.documents.indexOf(doc);
      // The board's regions the mirror holds as runs after this send (each to its run ids).
      let pourRuns = edits ? previous.pourRuns : new Map();
      // Only small journal deltas go in one message. A larger delta can still use the mirror,
      // but each buffer must be posted in its own slice, just like a cold snapshot.
      function* changes() {
        if (edits.project) {
          const {documents, library, ...fields} = project;
          yield {type:"project", fields};
        }
        for (const k of edits.documents || []) yield* documentRows(project.documents[k], k, stats);
        if (edits.outer) {
          const {items, pcbDrawing, ...fields} = doc;
          yield {type:"fields", index, fields};
        }
        if (check && (!sameCopper || edits.outer)) {
          const {pours:regions,...fields} = drawing || {};
          yield {type:"drawing",index,drawing:drawing ? fields : null,hasPours:!!regions,stamp:doc.sourcePourSignature};
          // Refills replace changed regions. Send retained regions by their old position,
          // preserving the identities used by the incremental copper checker. Undo can change
          // the regions array in place, so positions come from its rows as last sent.
          const held = new Map(), known = new Set(), was = previous.pourRuns;
          previous.pourRows?.forEach((row,i) => held.set(row,i));
          // The mirror still holds every region last sent while it reads these rows: a new region
          // sends only the runs none of them has.
          for (const row of previous.pourRows || []) for (const id of was?.get(row) || []) known.add(id);
          pourRuns = new Map();
          for (const row of regions || []) if (held.has(row) && was?.has(row)) pourRuns.set(row, was.get(row));
          if (regions) yield* copper(regions.map(row => held.get(row) ?? row),index,stats,known,pourRuns);
        }
        const {change, append, insert} = edits;
        if (insert) {
          if (change.ids.size) yield {type:"remove", keys:[...change.ids]};
          for (const row of insert) yield* batches("insert", [row], edits.at.get(row.id), stats);
          yield {type:"count", length:edits.length};
          return;
        }
        const added = new Set(append.map(row => row.id)), removed = [];
        for (const id of change.ids) if (!added.has(id) && !change.items.has(id)) removed.push(id);
        if (removed.length) yield {type:"remove", keys:removed};
        for (const id of change.ids) {
          const row = !added.has(id) && change.items.get(id);
          if (row) yield* batches("replace", [row], null, stats);
        }
        yield* batches("append", append, null, stats);
      }
      const messages = edits ? changes() : snapshot(project, doc, defs, stats, ids, pourRuns);
      // Avoid re-cloning multi-MB enclosure triangle arrays when the warm worker already cached the same placement.
      const prevEncKey = edits ? (previous?.encKey || null) : null;
      let outgoing = command, encKey = prevEncKey;
      if (command.enclosure?.tris?.length) {
        const e = command.enclosure, off = Array.isArray(e.offset) ? e.offset.map(v => +v || 0) : [0, 0, 0], rz = Number.isFinite(+e.rz) ? +e.rz : 0;
        const id = e.digest || ((e.name || "") + ":" + (e.bbox ? e.bbox.join(",") : ""));
        const nextKey = id + "|" + off.join(",") + "|" + rz + "|" + e.tris.length;
        outgoing = edits && prevEncKey === nextKey
          ? {...command, enclosure:{cached:true, key:nextKey, name:e.name, digest:e.digest || "", offset:off, rz, gap:e.gap}}
          : {...command, enclosure:{...e, key:nextKey, offset:off, rz}};
        encKey = nextKey;
      }
      // Invalidate a partial mirror until every message has been sent.
      mirror = null;
      // sameBoard: a snapshot of the board the mirror held, so the worker keeps its pours' sessions.
      const keyVersions = check && outgoing.keyVersions === undefined ? journal?.documentKeyVersions?.(doc, project, true) ?? null : outgoing.keyVersions;
      const result = await ask({...outgoing, ...(keyVersions ? {keyVersions} : null), incremental:!!edits, rescope:!!edits && !!scoped, sameBoard:!edits && !check && previous?.doc?.id === doc.id, from:edits ? previous.seq : null, signed:WaffleLayers.signed.pairs(),
        variant:globalThis.WaffleEngine?.variant, length:!!globalThis.WaffleLength, negation:WaffleSchAppearance.singleNegation()}, command, still, async id => {
        let item;
        do {
          if (!still() || active?.id !== id) throw moved();
          const start = performance.now();
          do {
            item = messages.next();
            if (item.done) break;
            const before = performance.now();
            post(item.value);
            stats.clone = Math.max(stats.clone, performance.now() - before);
            stats.messages++;
          } while (performance.now() - start < SLICE_MS);
          const elapsed = performance.now() - start;
          stats.ms += elapsed;
          stats.longest = Math.max(stats.longest, elapsed);
          if (!item.done) await defer();
        } while (!item.done);
        if (edits) {
          for (const id of edits.change.ids) if (!edits.change.items.has(id)) ids.delete(id);
          for (const row of edits.insert ?? edits.append) ids.add(row.id);
        }
        mirror = {doc,defs,project,ids,versions,seq:v?.seq,pours,pourRows:pours?.slice(),pourRuns,pourVersion:v?.pours,signatures,unverified,stamp:doc.sourcePourSignature,encKey:prevEncKey};
      }, () => {
        if (mirror) mirror.encKey = encKey;
      }, progress);
      return {...result, transport:{...stats, receive:result.receive}};
    }
    function accept(r, doc, defs, project, journal) {
      if (!r || !mirror || mirror.doc !== doc || !worker) return;
      worker.postMessage({type:r.transport?.mode === "speculative" ? "acceptSpeculate" : "accept", id:r.request});
      for (const id of r.transport?.removed || []) mirror.ids.delete(id);
      const versions = versionsFor(project, journal);
      const version = versions?.find(([d]) => d === doc)?.[1];
      // The worker takes the copper it sent as its own, not a polygon's new basis (r.bases): the next
      // request sends every row changed since this one, those polygons among them.
      const seq = r.bases?.length ? mirror.seq : version?.seq;
      Object.assign(mirror, {versions,seq,pourVersion:version?.pours,defs,
        pours:doc.pcbDrawing?.pours,pourRows:doc.pcbDrawing?.pours?.slice(),pourRuns:null,signatures:doc.pcbDrawing?.pourSignatures,unverified:WaffleCopper.unverified(doc.pcbDrawing),stamp:doc.sourcePourSignature});
    }
    // probe: with stale pours, the reply is {engine:true} and nothing is solved (the caller loads the engine first).
    const refill = (doc, defs, project, journal, known, failed, still, probe) =>
      call(doc,defs,project,journal,still,{type:"refill",known:[...known],failed,probe});
    // (tables: the reply's findings come as finding tables, which this thread reads)
    // progress(value) hears how far a check is, from one that tells it.
    const check = (doc, defs, project, journal, still, {progress, models, ...options}) =>
      call(doc,defs,project,journal,still,{type:"drc",tables:true,...options},progress,models);
    // A command of the user is a reason to try again what was given up.
    const again = () => lasting.retry();
    // The worker that runs now learns what a check went without, in the background (drc-bodies-live.js).
    const learn = read => models ? models.learn(read) : Promise.reject(moved());
    return {refill, check, learn, dropLinks:links => models?.drop(links), accept, cancel, release, close, again, speculate, cancelSpeculate, canSpeculate, versionsFor, sameVersions, running: () => !!worker};
  }
  /** The worker that shows an edit's copper ahead of its refill (polygon-pour.js PourTiles). What it holds cannot be told
   *  again: when it is lost, what it was asked ends, and the pours' sessions are built again for the next edit.
   *    source()  its source text;  doc()  the board whose pours it holds;  needed()  as above;  lost()  what it held is gone;  retried()  as above
   *  -> {run(message, transfer, progress), clear() lets go of what it holds, close(), running, waiting, failed} */
  function tiles({source, of, doc, needed, lost, retried}) {
    const waits = new Map();
    let worker = null, sequence = 0;
    const lasting = globalThis.WaffleJobHost.lasting({
      service:{id:"tiles", owner:"pcb-pours", recovery:"discard", restarts:1, name:"pour preview worker", says:t("faults.tiles"), retried},
      holding:{of, bytes:() => 2e6 + 2 * copperSize(doc()), needed}, silenceMs:() => TIMEOUT_MS,
      start(heard, gone) {
        const opened = WaffleWorkerPool.blobWorker(source());
        if (!opened) return unheard(lasting, Object.assign(Error("The pour preview worker could not start."), {unavailable:true}), e => {throw e;});
        let spoke = false;
        worker = opened;
        opened.onmessage = ({data}) => {
          spoke = true;
          const request = waits.get(data.id);
          if (!request) return; // (the answer to a clear)
          data.arrived = performance.now();
          if (data.partial) {heard(request.message); request.progress?.(data); return;}
          waits.delete(data.id);
          if (data.error) request.reject(Error(data.error)); else request.resolve(data);
        };
        opened.onerror = opened.onmessageerror = event => {
          event.preventDefault?.();
          const error = Object.assign(Error(event.message || "The pour preview worker could not start."), {code:"worker-lost"});
          if (spoke) gone(error); else unheard(lasting, error, gone);
        };
        return {
          run:(message, transfer, progress) => new Promise((resolve, reject) => {
            const id = message.id = ++sequence;
            opened.postMessage(message, transfer);
            waits.set(id, {message, resolve, reject, progress});
          }),
          close(error = moved()) {
            if (worker !== opened) return;
            worker = null; opened.onmessage = opened.onerror = opened.onmessageerror = null; opened.terminate();
            const ended = [...waits.values()]; waits.clear();
            for (const {reject} of ended) reject(error);
            lost();
          }
        };
      }
    });
    return {run:lasting.run, clear() {worker?.postMessage({op:"clear"});}, close() {lasting.close(moved());},
      get running() {return !!worker;}, get waiting() {return waits.size;}, get failed() {return lasting.state === "failed";}};
  }
  // drag (optional): {on(), over()}, whether objects are dragged now, and a promise of the end of it. A drag moves them in the
  // document itself and no journal says so: a board copied then would hold them where they were never left. So it is
  // copied with nothing in the hand, and from the start when a drag began meanwhile.
  // folder (optional): the open folder project, which keeps the STEP files of parts that a rule measures (part-models.js). A
  // check of the whole board waits for them; the online one asks for them and goes on (drc-bodies-live.js).
  // The answer to one of the whole board says which change of KiCad's folders it is of (models).
  async function check(doc, defs, project, still, {copy,needed,retried,drag,folder,...options}, session) {
    const M = ["batch", "report"].includes(options.operation) && (globalThis.WafflePartModels || await globalThis.WaffleLazy.need("WafflePartModels"));
    if (!still()) throw moved();
    let changes = M && M.changes();
    const models = M && M.measured(project,doc) ? async known => {
      const before = M.changes(), rows = await M.read(project,[doc],folder,{known});
      changes = before;
      return rows;
    } : undefined;
    const client = session?.worker ?? create(() => WaffleWorkerPool.packaged("WaffleDRCWorkerSource", engineText), copy, needed, {...DRC,retried});
    if (session) session.worker = client;
    const preferences = Object.fromEntries(Object.values(WaffleRules.OPT_IN).map(key =>
      [key,globalThis.WafflePref?.get?.(key,false) === true]));
    try {
      for (;;) {
        let began = false;
        const copying = () => still() && !(began = !!drag?.on());
        try {return {...await client.check(doc,defs,project,globalThis.WaffleJournal,copying,{...options,preferences,models}), ...(M && {models:changes})};}
        catch (error) {if (!began || !error.cancelled) throw error;}   // silent: asked again
        await drag.over();
        if (!still()) throw moved();
      }
    } finally {if (!session) client.close();}
  }
  return Object.freeze({create,check,tiles,versionsFor,sameVersions,REFILL});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleLivePourClient;
