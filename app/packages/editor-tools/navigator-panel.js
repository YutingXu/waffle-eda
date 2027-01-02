"use strict";
// Navigator panel (Panels › Navigator): the compiled design as one tree, as in Altium's
// Navigator. Groups: Sheets, Components, Nets / buses (each net expands to its pins on every
// sheet) and Ports. Clicking a row probes it on its sheet or board with the chosen
// interactive-navigation options (Zoom, Select, Mask) and, in a split view, shows the
// counterpart in the other pane; nets are also highlighted.
//
// Built for large designs: rows are cached per document and rebuilt for affected documents
// (after the edit frame, and only while the panel is open); the list is virtualised (fixed
// row height, a small pool of row nodes); search filters cached lower-case keys.
//
// Headless API (pure):
//   WaffleNavigatorPanel.model(project, defs, cache?, journal?) -> {sheets, parts, nets, buses, ports}
//   WaffleNavigatorPanel.flatten(model, {query, expanded, collapsed}) -> visible rows
globalThis.WaffleNavigatorPanel = (() => {
  const OVERSCAN = 8;
  let ROW = 22; // as query.css draws it
  const PART_ROWS = Symbol("Navigator component rows");
  const natural = new Intl.Collator(undefined, {numeric:true, sensitivity:"base"});
  const lower = s => String(s ?? "").toLowerCase();
  const isBus = t => globalThis.WaffleSchObjects?.isBus?.(t) ?? /\[\d+\.\.\d+\]$/.test(String(t || ""));

  // ------------------------------------------------------------------ model
  // Per-document rows (parts, ports, board nets), cached by item list and committed document version.
  function docRows(doc, defs) {
    const parts = [], ports = [], frames = [], boardNets = new Map(), buses = new Set();
    for (const i of doc.items) {
      if (i.kind === "part" && i.ref) {
        const name = i.value || defs.get(i.def)?.name;
        parts.push({type:"part", id:i.id, docId:doc.id, label:i.ref, detail:(name ? name + " · " : "") + doc.name, link:i.link || null});
        if (doc.kind === "pcb") {
          let pins = null;
          for (const [pin, net] of Object.entries(i.pinNets || {})) if (net) {
            if (!boardNets.has(net)) boardNets.set(net, []);
            boardNets.get(net).push({type:"pin", docId:doc.id, partId:i.id, pin, label:i.ref + "-" + pin});
            pins = true;
          }
          if (!pins) {
            const def = defs.get(i.def), fp = Waffle.placedFootprint(defs, i, doc);
            for (const p of fp?.pads || []) if (p.net) {
              if (!boardNets.has(p.net)) boardNets.set(p.net, []);
              boardNets.get(p.net).push({type:"pin", docId:doc.id, partId:i.id, pin:String(p.number), label:i.ref + "-" + p.number});
            }
          }
        }
      } else if (globalThis.WaffleSchObjects?.isFrame(i)) frames.push({type:"frame", id:i.id, docId:doc.id, label:i.text, detail:doc.name});
      else if (doc.kind === "pcb" && i.net && !boardNets.has(i.net)) boardNets.set(i.net, []);
      else if (i.kind === "port" || i.kind === "offsheet") {
        const name = i.text || i.name || "";
        if (name) ports.push({type:"port", id:i.id, docId:doc.id, label:name, detail:(i.kind === "offsheet" ? "Off-sheet · " : "Port · ") + doc.name});
        if (isBus(name)) buses.add(name);
      } else if (i.kind === "netlabel" && isBus(i.text)) buses.add(i.text);
    }
    return {parts, ports, frames, boardNets, buses};
  }
  function partTextOnly(before, current) {
    if (before.kind !== "part" || current.kind !== "part") return false;
    const otherFields = ({value, comment, ...fields}) => JSON.stringify(fields);
    return otherFields(before) === otherFields(current);
  }
  function unlistedNetLabel(before, current) {
    return before.kind === "netlabel" && current.kind === "netlabel" && !isBus(before.text) && !isBus(current.text);
  }
  function model(project, defs, cache = new Map(), journal, schematicsReady = true, compiledHierarchy) {
    const docs = project.documents.filter(d => d.kind === "schematic" || d.kind === "pcb");
    const schematic = docs.filter(d => d.kind === "schematic"), hierarchy = globalThis.WaffleHierarchy;
    const stamp = journal?.hierarchyVersion?.(project), memo = cache.get("#nets");
    const netInputs = [project, defs, hierarchy, globalThis.WaffleSchObjects, globalThis.WaffleMultichannel, journal, stamp, compiledHierarchy];
    let reuseNets = schematicsReady && !!memo && (!journal || stamp != null) && memo.inputs.every((input, i) => input === netInputs[i]) &&
      memo.documents.length === schematic.length && memo.documents.every((doc, i) => doc === schematic[i]);
    const per = new Map();
    for (const d of docs) {
      let c = cache.get(d.id);
      const version = journal?.documentVersions?.(d, project), prior = c?.version;
      // Bulk edits can touch sheets outside either pane. Rebuild if the journal
      // cannot confirm the cached rows cover the current document and library.
      const structure = !c || c.doc !== d || c.name !== d.name || c.defs !== defs || c.items !== d.items || c.length !== d.items.length;
      const metadata = journal && (!version || !prior || prior.seq < version.floor ||
        prior.outer !== version.outer || prior.library !== version.library || prior.project !== version.project);
      if (structure || metadata || prior?.items !== version?.items) {
        // A component's comment can change its row without changing any compiled pin or net.
        if (reuseNets && d.kind === "schematic" && (structure || metadata || !journal?.onlyRecordedItemUpdates?.(d, prior.seq, partTextOnly))) reuseNets = false;
        // Net labels that do not name buses only affect the compiled nets.
        if (structure || metadata || d.kind !== "schematic" || !journal?.onlyRecordedItemUpdates?.(d, prior.seq, unlistedNetLabel)) {
          c = {doc:d, name:d.name, defs, items:d.items, length:d.items.length, rows:docRows(d, defs)};
          cache.set(d.id, c);
        }
      }
      c.version = version;
      per.set(d.id, c.rows);
    }
    for (const k of [...cache.keys()]) if (!per.has(k) && k !== "#nets" && k !== PART_ROWS) cache.delete(k);
    // Sheets in hierarchy order, then boards.
    const sheets = [];
    let order = [];
    try {order = hierarchy?.tree(project, compiledHierarchy?.instances).map(r => ({doc:r.doc, depth:r.depth, channels:r.channels})) || [];} catch {order = [];}
    const seen = new Set(order.map(r => r.doc.id));
    for (const d of docs) if (!seen.has(d.id)) order.push({doc:d, depth:0, channels:0});
    for (const r of order) if (r.doc.kind !== "panel") sheets.push({type:"sheet", docId:r.doc.id, label:r.doc.name, indent:r.depth,
      detail:r.doc.kind === "pcb" ? "Board" : "Sheet" + (r.channels > 1 ? " ×" + r.channels : "")});
    const sheetName = new Map(docs.map(d => [d.id, d.name]));
    const partDocs = schematic.some(d => per.get(d.id).parts.length) ? schematic : docs.filter(d => d.kind === "pcb");
    const partInputs = partDocs.map(d => per.get(d.id).parts), cachedParts = cache.get(PART_ROWS);
    const parts = cachedParts?.inputs.length === partInputs.length && partInputs.every((list, i) => list === cachedParts.inputs[i])
      ? cachedParts.parts : partInputs.flat().sort((a, b) => natural.compare(a.label, b.label));
    if (parts !== cachedParts?.parts) cache.set(PART_ROWS, {inputs:partInputs, parts});
    // Nets: compiled across sheets when there are schematics, else the board's nets.
    let nets = [];
    if (reuseNets) nets = memo.nets;
    else if (schematic.length && schematicsReady) {
      try {
        const compiled = compiledHierarchy ?? (journal === globalThis.WaffleJournal && journal
          ? hierarchy.compileCached(project, {defs, publish:false}) : hierarchy.compile(project, {defs}));
        nets = compiled.nets.map(n => {
          const pins = n.pins.map(p => ({type:"pin", docId:p.doc.id, partId:p.part.id, instanceId:p.instance, pin:String(p.pin.number),
            label:p.ref + "-" + p.pin.number, detail:(p.pin.name && p.pin.name !== String(p.pin.number) ? p.pin.name + " · " : "") + p.doc.name}));
          const row = {type:"net", name:n.name, label:n.name, pins:pins.sort((a,b) => natural.compare(a.label,b.label))};
          Object.defineProperty(row, "compiled", {value:n});
          return row;
        });
        cache.set("#nets", {inputs:netInputs, documents:schematic, nets});
      } catch {cache.delete("#nets");}
    } else cache.delete("#nets");
    if (!nets.length && schematicsReady) {
      const all = new Map();
      for (const d of docs.filter(x => x.kind === "pcb")) for (const [n, pins] of per.get(d.id).boardNets) {if (!all.has(n)) all.set(n, []); all.get(n).push(...pins.map(p => ({...p, detail:sheetName.get(d.id)})));}
      nets = [...all].map(([name, pins]) => ({type:"net", name, label:name, pins:pins.sort((a, b) => natural.compare(a.label, b.label))}));
    }
    if (!reuseNets || nets !== memo.nets) {
      for (const n of nets) n.detail = n.pins.length + (n.pins.length === 1 ? " pin" : " pins");
      nets.sort((a, b) => natural.compare(a.label, b.label));
    }
    const buses = [...new Set(schematic.flatMap(d => [...per.get(d.id).buses]))].sort(natural.compare).map(b => ({type:"bus", name:b, label:b, detail:"Bus"}));
    const ports = schematic.flatMap(d => per.get(d.id).ports).sort((a, b) => natural.compare(a.label, b.label));
    const frames = schematic.flatMap(d => per.get(d.id).frames).sort((a,b) => natural.compare(a.label,b.label));
    return {sheets, parts, nets, buses, ports, frames};
  }
  const GROUPS = [["sheets", "Sheets"], ["parts", "Components"], ["nets", "Nets / buses"], ["ports", "Ports"], ["frames", "Frames"]];
  const keyOf = r => r._k ??= lower(r.label + " " + (r.detail || ""));
  const memberRow = (net, id, p) => ({...p, depth:2, id:id + "/" + (p.instanceId || p.docId) + ":" + p.partId + "/" + p.pin, net, entry:p});
  // Visible rows: group headers, entries and (for expanded nets) their pins.
  function flatten(m, {query = "", expanded = new Set(), collapsed = new Set(), project = null, doc = null, defs = null, revision = null} = {}) {
    const q = lower(query).trim(), words = q ? q.split(/\s+/) : [];
    const QF = globalThis.WaffleQueryFilter;
    const qf = q && project && QF?.looksLikeQuery?.(query) ? QF.compile(query, project, doc, {defs, revision, docs: project.documents}) : null;
    const isQueryMode = !!(qf && (qf.mode === "query" || qf.mode === "error"));
    const hit = (r, parentNet = null) => {
      if (isQueryMode) {
        if (r.type === "part") return qf.matchesPart({id: r.id, ref: r.label});
        if (r.type === "net" || r.type === "bus") return qf.matchesNet(r.name);
        if (r.type === "pin") return qf.matchesPin(r.partId, r.pin, r.net || parentNet);
        if (r.type === "sheet") return false;
        return qf.matchesItem({id: r.id, kind: r.type, text: r.label});
      }
      if (!words.length) return true;
      const k = keyOf(r);
      for (const w of words) if (!k.includes(w)) return false;
      return true;
    };
    const out = [];
    for (const [g, title] of GROUPS) {
      const list = g === "nets" ? [...m.nets, ...m.buses] : m[g];
      if(g==="frames" && !list?.length)continue;
      const head = {type:"group", group:g, label:title, depth:0, count:0, id:"g:" + g};
      out.push(head);
      const open = !collapsed.has(g), start = out.length;
      let count = 0;
      for (const r of list) {
        const own = hit(r), pins = !own && r.type === "net" ? r.pins.filter(p => hit(p, r.name)) : null;
        if (!own && !pins?.length) continue;
        count++;
        if (!open) continue;
        const id = r.type === "net" ? "n:" + r.name : r.type === "bus" ? "b:" + r.name : r.type === "sheet" ? "s:" + r.docId : r.docId + ":" + r.id;
        const isOpen = r.type === "net" && (expanded.has(id) || !!pins?.length && !own);
        out.push({...r, depth:1, id, open:isOpen, expandable:r.type === "net" && r.pins.length > 0, entry:r});
        if (isOpen) for (const p of (own ? r.pins : pins)) out.push(memberRow(r.name, id, p));
      }
      head.count = count; head.open = open;
      if (words.length && !count) out.splice(start - 1, 1);
    }
    return out;
  }
  function workerView(project, defs, hierarchy, {query, expanded, collapsed, schematicsReady, start=0, limit=64, activeId, activeIndex}, cache, generation) {
    let view = cache.get(workerView);
    if (view?.project !== project || view.generation !== generation || view.hierarchy !== hierarchy || view.schematicsReady !== schematicsReady) {
      const modelCache = view?.project === project ? view.modelCache : new Map();
      view = {project, generation, hierarchy, schematicsReady, modelCache,
        model:model(project, defs, modelCache, globalThis.WaffleJournal, schematicsReady, hierarchy)};
      cache.set(workerView, view);
    }
    const key = JSON.stringify([query, expanded, collapsed]);
    if (view.key !== key) {
      const rows = flatten(view.model, {query, expanded:new Set(expanded), collapsed:new Set(collapsed)});
      const ids = new Map();
      let group, parent, matches = 0;
      rows.forEach((row, i) => {
        ids.set(row.id, i);
        if (row.type === "group") group = i;
        else if (row.depth === 1) {row.parentIndex = group; parent = i; matches++;}
        else row.parentIndex = parent;
      });
      Object.assign(view, {key, rows, ids, matches, firstMatch:rows.findIndex(row => row.depth > 0)});
    }
    const {parts, nets, ports, frames} = view.model, rowCount = view.rows.length;
    // Keep modest trees whole. Large ones ship just the virtual scroller's window.
    limit = Math.min(512, Math.max(64, limit));
    start = rowCount <= 512 ? 0 : Math.max(0, Math.min(start,rowCount - limit));
    let remaining = 512 - rowCount;
    const rows = view.rows.slice(start, rowCount <= 512 ? rowCount : start + limit).map(row => {
      if (row.type !== "net" || !row.entry?.compiled) return row;
      const {pins, entry, ...header} = row;
      // A small tree can include prepared expansions for the nets in view.
      if (!row.open && row.expandable && pins.length <= remaining) {
        remaining -= pins.length;
        return {...header, compiledNet:true, preparedPins:pins.map(p => ({...memberRow(row.name,row.id,p),parentIndex:view.ids.get(row.id)}))};
      }
      return {...header, compiledNet:true};
    });
    const active = activeId ? view.ids.get(activeId) : activeIndex;
    return {rows, rowCount, start, active, activeId:view.rows[active]?.id, matches:view.matches, firstMatch:view.firstMatch,
      components:parts.length, nets:nets.length, total:parts.length + nets.length + ports.length + frames.length};
  }

  // ------------------------------------------------------------------ UI
  let host = null, panel = null, ui = null, rows = [], current = null, dirty = true, frame = 0, active = -1;
  let projectLoad, modelOwner, unfilteredRows, cancelRefresh, pendingProbe, viewRequest, probeRequest;
  let filteredQuery = "", workerActiveId, workerFirstMatch;
  const cache = new Map(), expanded = new Set(), collapsed = new Set();
  const MODES_KEY = "atrium.navigator.modes.v1";
  let modes = {zoom:true, select:true, mask:false};
  try {modes = {...modes, ...JSON.parse(globalThis.localStorage?.getItem(MODES_KEY) || "{}")};} catch {}
  const common = () => WaffleNavCommon, el = (tag, text, cls) => common().el(tag, text, cls);
  const pool = [];

  function ensureLoaded(project) {
    const load = globalThis.WaffleNetsPanel?.ensureSchematicProject(host);
    if (load && projectLoad !== load) {
      projectLoad = load;
      const settled = error => {
        if (projectLoad !== load) return;
        projectLoad = null;
        if (host.project() !== project || panel.hidden) return;
        if (error) {pendingProbe = null; host.info(error.message);}
        else changed(true);
      };
      load.then(() => settled(), settled);
    }
    return load;
  }
  function compute() {
    const project = host.project(), defs = host.defs(), load = ensureLoaded(project);
    // A cancelled drag can restore the live geometry without an undo record.
    const live = host.drag?.()?.before;
    current = model(project, defs, live ? undefined : cache, live ? undefined : globalThis.WaffleJournal || {}, !load);
    modelOwner = {project, documents:project.documents.slice(), stamp:globalThis.WaffleJournal?.hierarchyVersion?.(project)};
    unfilteredRows = null;
    dirty = false;
  }
  const usesWorker = () => host.project().documents.some(doc => doc.kind === "schematic") &&
    (globalThis.WaffleDesignWorker || globalThis.WaffleLazy?.modules?.().includes("WaffleDesignWorker"));
  function cancelView() {
    viewRequest?.abort();
    viewRequest = null;
    probeRequest = null;
  }
  function paintWindow() {
    const top = ui.scroller.scrollTop || 0, height = ui.scroller.clientHeight || 400;
    const first = Math.max(0, Math.floor(top / ROW) - OVERSCAN);
    return [first, Math.ceil((top + height) / ROW) + OVERSCAN];
  }
  function refreshWorker(keepActive, opening = false, sameView = false, retries = 0) {
    if (host.drag?.()?.before) {cancelView(); dirty = true; return;}
    const project = host.project(), revision = host.revision?.(), load = ensureLoaded(project);
    const controller = new AbortController(), {signal} = controller;
    cancelView();
    viewRequest = controller;
    filteredQuery = ui.search.value;
    const [start,end] = paintWindow();
    const args = {query:filteredQuery, expanded:[...expanded], collapsed:[...collapsed], schematicsReady:!load,
      start, limit:end-start, activeId:keepActive ? rows[active]?.id || workerActiveId : undefined,
      activeIndex:sameView ? active : undefined};
    const isCurrent = () => viewRequest === controller && !panel.hidden && host.project() === project && host.revision?.() === revision && !host.drag?.()?.before;
    const worker = globalThis.WaffleDesignWorker || globalThis.WaffleLazy.need("WaffleDesignWorker");
    Promise.resolve(worker).then(service => service.run(host, "schematic-navigator", args, {signal, isCurrent, coalesce:!keepActive})).then(view => {
      if (!isCurrent()) {
        if (viewRequest === controller) {viewRequest = null; dirty = true;}
        return;
      }
      viewRequest = null;
      modelOwner = {project, documents:project.documents.slice(), stamp:globalThis.WaffleJournal?.hierarchyVersion?.(project)};
      dirty = false;
      const count = args.query.trim() ? view.matches + " of " + view.total : String(view.total);
      const next = new Array(view.rowCount);
      view.rows.forEach((row,i) => {next[view.start+i] = row;});
      workerActiveId = view.activeId;
      workerFirstMatch = view.firstMatch;
      displayRows(next, count, keepActive, view.active ?? (keepActive ? 0 : -1));
      if (opening) host.info("Navigator: " + view.components + (view.components === 1 ? " component" : " components") + ", " + view.nets + (view.nets === 1 ? " net" : " nets"));
      if (!projectLoad && !viewRequest) runPendingProbe();
    }).catch(error => {
      if (viewRequest !== controller) return;
      // The worker also cancels when the journal commits a record without an editor revision (a camera or
      // browsing record). Nothing else announces that, so a request that is still wanted starts again.
      const retry = error?.name === "AbortError" && !signal.aborted && isCurrent() && retries < 3;
      viewRequest = null;
      dirty = true;
      if (retry) {refreshWorker(keepActive, opening, sameView, retries + 1); return;}
      if (error?.name !== "AbortError") host.info(error.message || String(error));
    });
  }
  function refresh(keepActive = true) {
    if (!panel || panel.hidden) return;
    const queryStr = ui.search.value;
    const isDesignQuery = !!globalThis.WaffleQueryFilter?.looksLikeQuery?.(queryStr);
    if (usesWorker() && !isDesignQuery) return refreshWorker(keepActive);
    if (viewRequest) { viewRequest.abort(); viewRequest = null; }
    workerFirstMatch = undefined;
    if (!current || dirty) compute();
    if (!current) return;
    filteredQuery = queryStr;
    const nextRows = filteredQuery.trim() ? flatten(current, {query:filteredQuery, expanded, collapsed, project:host.project(), doc:host.doc?.(), defs:host.defs?.(), revision:host.revision?.()})
      : (unfilteredRows ??= flatten(current, {expanded, collapsed}));
    const total = current.parts.length + current.nets.length + current.ports.length + current.frames.length;
    const counted = filteredQuery.trim() ? nextRows.filter(r => r.depth === 1).length + " of " + total : String(total);
    displayRows(nextRows, counted, keepActive);
  }
  function displayRows(nextRows, counted, keepActive, requestedActive) {
    const prev = keepActive ? rows[active]?.id : null;
    rows = nextRows;
    active = requestedActive ?? (prev ? rows.findIndex(r => r?.id === prev) : -1);
    if (active < 0 && rows.length) active = Math.min(rows.length - 1, Math.max(0, keepActive ? 0 : -1));
    if (ui.find.setCount) ui.find.setCount(counted); else ui.count.textContent = counted;
    ROW = common().rowHeight(22);
    ui.inner.style.height = rows.length * ROW + "px";
    ui.empty.hidden = rows.length > 0;
    paint();
  }
  function paint() {
    if (!panel || panel.hidden) return;
    const [first,end] = paintWindow(), last = Math.min(rows.length,end);
    const need = Math.max(0, last - first);
    if (need && (!rows[first] || !rows[last-1])) {
      if (!viewRequest && !dirty) refreshWorker(true,false,true);
      return;
    }
    while (pool.length < need) {
      const n = el("div", null, "navp-row"); n.setAttribute("role", "treeitem"); n.tabIndex = -1;
      const tw = el("span", null, "navp-twisty"), ic = el("span", null, "navp-icon"), lb = el("span", null, "navp-label"), dt = el("span", null, "navp-detail");
      tw.setAttribute("aria-hidden", "true"); ic.setAttribute("aria-hidden", "true");
      n.append(tw, ic, lb, dt); pool.push(n);
    }
    // Keep recycled rows for the next search, outside the live tree until needed.
    while (ui.inner.childElementCount > need) ui.inner.lastElementChild.remove();
    while (ui.inner.childElementCount < need) ui.inner.append(pool[ui.inner.childElementCount]);
    const lit = host.highlight?.() || "";
    for (let k = 0; k < need; k++) {
      const n = pool[k], idx = first + k, r = rows[idx];
      if (n.navigatorRow !== r || +n.dataset.index !== idx) {
        n.navigatorRow = r;
        n.style.top = idx * ROW + "px"; n.dataset.index = String(idx);
        n.dataset.type = r.type; n.dataset.depth = String(r.depth);
        n.classList.toggle("ui-section-head", r.type === "group");
        n.setAttribute("aria-level", String(r.depth + 1));
        if (r.type === "group" || r.expandable) n.setAttribute("aria-expanded", String(!!r.open)); else n.removeAttribute("aria-expanded");
        const [tw, , lb, dt] = n.children;
        lb.classList.toggle("ui-section-title", r.type === "group");
        tw.dataset.state = r.type === "group" || r.expandable ? (r.open ? "open" : "closed") : "";
        lb.textContent = r.label;
        dt.textContent = r.type === "group" ? "" : r.detail || "";
        if (r.type === "group") dt.append(el("span", String(r.count), "ui-count"));
        n.style.paddingLeft = (4 + r.depth * 12 + (r.indent || 0) * 10) + "px";
      }
      const id = idx === active ? "navp-active" : "", selected = String(idx === active);
      if (n.id !== id) n.id = id;
      if (n.getAttribute("aria-selected") !== selected) n.setAttribute("aria-selected", selected);
      n.classList.toggle("is-lit", (r.type === "net" && r.name === lit) || (r.type === "pin" && r.net === lit && !!lit));
    }
    if (active >= 0) ui.scroller.setAttribute("aria-activedescendant", "navp-active"); else ui.scroller.removeAttribute("aria-activedescendant");
  }
  function schedulePaint() {
    if (!frame) frame = (globalThis.requestAnimationFrame || (f => setTimeout(f, 16)))(() => {frame = 0; paint();});
  }
  function choose(i, scroll = true) {
    pendingProbe = probeRequest = null;
    active = Math.max(-1, Math.min(rows.length - 1, i));
    workerActiveId = rows[active]?.id;
    if (scroll && active >= 0) {
      const y = active * ROW, s = ui.scroller, h = s.clientHeight;
      if (y < s.scrollTop) s.scrollTop = y; else if (y + ROW > s.scrollTop + h) s.scrollTop = y + ROW - h;
    }
    paint();
  }
  function toggleRow(r, open) {
    if (r.type === "group") {if (open ?? collapsed.has(r.group)) collapsed.delete(r.group); else collapsed.add(r.group);}
    else if (r.expandable) {if (open ?? !expanded.has(r.id)) expanded.add(r.id); else expanded.delete(r.id);}
    else return false;
    pendingProbe = probeRequest = null;
    unfilteredRows = null;
    if (r.preparedPins && !dirty && !viewRequest) {
      const nextOpen = expanded.has(r.id), index = rows.indexOf(r), count = r.preparedPins.length;
      if (index >= 0 && nextOpen !== r.open) {
        const pins = nextOpen ? r.preparedPins : [], delta = nextOpen ? count : -count;
        for (const pin of pins) pin.parentIndex = index;
        rows.splice(index, r.open ? count + 1 : 1, {...r, open:nextOpen}, ...pins);
        for (let i = index + pins.length + 1; i < rows.length; i++) {
          if (rows[i].parentIndex > index) rows[i].parentIndex += delta;
        }
        ui.inner.style.height = rows.length * ROW + "px";
        paint();
      }
      return true;
    }
    refresh(); return true;
  }
  // ------------------------------------------------------------------ probing
  function boxFor(doc, part, pin) {
    const sub = globalThis.WaffleCounterparts.terminal(doc,host.defs(),part,{pin,includeNet:false});
    if (!sub) return null;
    const [x,y]=sub.at, r=Math.max(sub.w || 0,sub.h || 0,doc.kind === "pcb" ? .3 : 1)/2;
    return {sub,box:[x-r,y-r,x+r,y+r]};
  }
  function memberOn(docs, docId) {
    const instances = docs.get(docId), active = globalThis.WaffleNavCommon.paletteInstance(host, docId);
    return instances?.get(active) || instances?.values().next().value;
  }
  function memberPins(member) {
    return member?.pins.flatMap(p => boxFor(member.doc, p.part, String(p.pin.number))?.sub || []) || [];
  }
  function activateInstance(doc, instanceId, net) {
    if (!instanceId || instanceId === doc.id) return;
    const activate = preview => {
      if (host.doc() !== doc || host.highlight() !== net) return;
      preview.activateInstance(doc.id, instanceId);
    };
    const preview = globalThis.WaffleConnectionPreview;
    if (preview) activate(preview);
    else globalThis.WaffleLazy?.need("WaffleConnectionPreview").then(activate, error => host.info(error.message));
  }
  function onDocument(doc, fn) {
    const project = host.project(), pending = doc !== host.doc() && host.selectDocument(doc.id);
    if (pending?.then) pending.then(() => {if (host.project() === project && host.doc() === doc) fn();});
    else fn();
  }
  // hierarchy: the compiled project the probe read (WaffleCounterparts.resolve); a pin or net needs one not to compile here.
  function counterpart(docId, target, members, hierarchy) {
    const CP = globalThis.WaffleCounterparts, panes = host.panes?.() || [];
    if (!CP || panes.length < 2) return;
    let res = null;
    if (members && host.docById(docId)?.kind === "pcb") {
      const other = panes.find(p => !p.active);
      const member = memberOn(members, other?.docId) || memberOn(members, members.keys().next().value);
      if (member) {
        const shapes = globalThis.WaffleQuery.shapesOf(member.doc, host.defs(), [...member.ids], memberPins(member));
        res = {docId:member.doc.id, box:shapes.box};
      }
    } else try {res = CP.resolve(host.project(), host.defs(), docId, target, hierarchy);} catch {res = null;}
    if (!res || res.docId === docId) return;
    if (host.showInOther(res.docId)) {
      const other = host.panes().find(p => !p.active);
      if (other?.view && res.box) other.view.restoreCamera(globalThis.WaffleNavCommon.cameraFor(res.box, other.canvas.clientWidth || 800, other.canvas.clientHeight || 600, other.view.camera()));
      host.invalidate();
    }
  }
  function probeCompiledNet(row, modes, hierarchy) {
    const CP = globalThis.WaffleCounterparts, Q = globalThis.WaffleQueryView, defs = host.defs();
    const members = CP.compiledNetMembers(row.compiled), active = host.doc();
    const cacheKey = !host.drag?.()?.before ? host.revision?.() : null;
    for (const doc of [active, ...host.project().documents.filter(d => d !== active)]) {
      const member = doc.kind === "schematic" ? memberOn(members, doc.id) : null;
      const ids = member ? [...member.ids] : doc.kind === "pcb" ? CP?.netObjects(doc, defs, row.name, undefined, host.project(), cacheKey)?.ids || [] : [];
      const subs = memberPins(member);
      if (!ids.length && !subs.length) continue;
      onDocument(doc, () => {
        Q?.applyIds(doc.id, ids, subs, {...modes, highlight:!modes.mask});
        host.setHighlight(row.name, members);
        activateInstance(doc, member?.instance, row.name);
        counterpart(doc.id, {kind:"net", net:row.name, docId:doc.id}, members, hierarchy);
        host.info("Navigator: net " + row.name + " · " + row.compiled.pins.length + (row.compiled.pins.length === 1 ? " pin" : " pins"));
      });
      return;
    }
    host.setHighlight(row.name, members);
    host.info("Net " + row.name + " has no objects to show.");
  }
  function runPendingProbe() {
    const action = pendingProbe;
    pendingProbe = null;
    action?.();
  }
  function probe(r, hierarchy) {
    const Q = globalThis.WaffleQueryView, m = {select:modes.select, zoom:modes.zoom, mask:modes.mask, highlight:false};
    if (!r || r.type === "group") return;
    if (usesWorker() && (dirty || viewRequest || projectLoad || host.drag?.()?.before)) {
      pendingProbe = () => {const row = rows[active]; if (row?.id === r.id) probe(row);};
      if (host.drag?.()?.before) dirty = true;
      if (!viewRequest) scheduleRefresh();
      return;
    }
    if (dirty && (r.type === "net" || r.type === "pin")) {
      const id = r.id;
      compute();
      refresh();
      r = rows.find(row => row?.id === id);
      if (!r) return;
    }
    pendingProbe = probeRequest = null;
    const netName = r.compiledNet ? r.name : usesWorker() && r.type === "pin" && r.instanceId ? r.net : null;
    if (netName && !hierarchy) {
      const service = globalThis.WaffleLiveSchematic;
      hierarchy = service?.peek(host)?.hierarchy;
      if (!hierarchy) {
        const ticket = probeRequest = {};
        const project = host.project(), revision = host.revision?.();
        const current = () => probeRequest === ticket && !panel.hidden && !dirty && !viewRequest &&
          !host.drag?.()?.before && host.project() === project && host.revision?.() === revision;
        const runProbe = (retries = 0) => Promise.resolve(service || globalThis.WaffleLazy.need("WaffleLiveSchematic")).then(api => api.request(host)).then(result => {
          if (current() && result?.hierarchy) probe(r, result.hierarchy);
        }).catch(error => {
          if (error?.name === "AbortError" && current() && retries < 3) return runProbe(retries + 1);
          if (current() && error?.name !== "AbortError") host.info(error.message || String(error));
        });
        runProbe();
        return;
      }
    }
    if (r.type === "sheet") {
      host.selectDocument(r.docId);
      if(m.zoom && globalThis.WaffleSchAppearance?.isInfinite(host.doc()))host.act("fit-document");
      host.info("Navigator: " + r.label); return;
    }
    if(r.type==="frame"){
      const doc=host.docById(r.docId), item=doc?.items.find(i=>i.id===r.entry.id);
      if(!item)return;
      host.selectDocument(r.docId);
      Q?.applyIds(r.docId,[item.id],[],{...m,zoom:false});
      host.zoomTo(WaffleSchObjects.frameBounds(item),{maxFactor:Infinity});
      host.info("Navigator: " + item.text + " on " + doc.name);return;
    }
    if (r.type === "part" || r.type === "port") {
      const doc = host.docById(r.docId); if (!doc) return;
      const id = r.entry.id;
      Q?.applyIds(r.docId, [id], [], m);
      if (r.type === "part") {const p = doc.items.find(i => i.id === id); if (p) counterpart(r.docId, {kind:"part", partId:p.id, ref:p.ref, link:p.link, docId:r.docId, instanceId:r.instanceId || globalThis.WaffleNavCommon?.paletteInstance?.(host, r.docId)});}
      host.info("Navigator: " + r.label + " on " + doc.name);
      return;
    }
    if (r.type === "pin") {
      const doc = host.docById(r.docId), part = doc?.items.find(i => i.id === r.partId); if (!part) return;
      const b = boxFor(doc, part, r.pin);
      onDocument(doc, () => {
        Q?.applyIds(r.docId, [part.id], b ? [b.sub] : [], {...m, zoom:m.zoom && !b, highlight:!m.mask});
        const compiled = hierarchy?.nets.find(n => n.name === r.net) || current?.nets.find(n => n.name === r.net)?.compiled;
        if (r.net) host.setHighlight(r.net, compiled ? WaffleCounterparts.compiledNetMembers(compiled) : null);
        activateInstance(doc, r.instanceId, r.net);
        if (b && m.zoom) host.zoomTo(b.box);
        counterpart(r.docId, {kind:"pin", partId:part.id, ref:part.ref, link:part.link, pin:r.pin, docId:r.docId, instanceId:r.instanceId}, null, hierarchy);
        host.info("Navigator: pin " + r.label + (r.net ? " · net " + r.net : ""));
      });
      return;
    }
    if (r.type === "net") {
      const compiled = r.entry?.compiled || hierarchy?.nets.find(n => n.name === netName);
      if (compiled) return probeCompiledNet({name:r.name, compiled}, m, hierarchy);
    }
    if (r.type === "net" || r.type === "bus") {
      const name = r.name, CP = globalThis.WaffleCounterparts, defs = host.defs();
      const cacheKey = !host.drag?.()?.before ? host.revision?.() : null;
      const docs = [host.doc(), ...host.project().documents.filter(d => d !== host.doc() && (d.kind === "pcb" || d.kind === "schematic"))];
      const members = r.type === "bus" ? (globalThis.WaffleSchObjects?.busMembers?.(name) || [name]) : [name];
      host.setHighlight(r.type === "net" ? name : "");
      for (const d of docs) {
        const ids = [], subs = [], found = CP?.netObjectsBatch(d,defs,members,{project:host.project(),cacheKey,revisionHost:host});
        let byId = null; // parts by id, built once per document (a net can have hundreds of pins)
        for (const net of members) {
          for (const id of found?.get(net)?.ids || []) ids.push(id);
          for (const p of r.pins || []) if (p.docId === d.id) {
            if (!byId) {byId = new Map(); for (const i of d.items) if (!byId.has(i.id)) byId.set(i.id, i);}
            const part = byId.get(p.partId), b = part && boxFor(d, part, p.pin); if (b) subs.push(b.sub);
          }
        }
        if (!ids.length && !subs.length) continue;
        Q?.applyIds(d.id, m.select ? ids : [], subs, {...m, highlight:!m.mask});
        if (r.type === "net") counterpart(d.id, {kind:"net", net:name, docId:d.id}, null, hierarchy);
        host.info("Navigator: " + (r.type === "bus" ? "bus " : "net ") + name + " · " + (r.pins?.length || 0) + (r.pins?.length === 1 ? " pin" : " pins"));
        return;
      }
      host.info("Net " + name + " has no objects to show.");
    }
  }
  // ------------------------------------------------------------------ build
  // On click: a set of toggles, so chips (the library's static .ui-chip markup).
  function modeButton(k, label, tip) {
    const b = el("button", label, "ui-chip"); b.type = "button"; b.title = tip; b.setAttribute("aria-pressed", String(!!modes[k]));
    b.onclick = () => {modes[k] = !modes[k]; b.setAttribute("aria-pressed", String(modes[k])); try {globalThis.localStorage?.setItem(MODES_KEY, JSON.stringify(modes));} catch {} if (!modes.mask) globalThis.WaffleQueryView?.clear(true);};
    return b;
  }
  function build() {
    const nav = document.getElementById("navigator");
    if (!nav) return false;
    panel = el("section", null, "panel panel-navp"); panel.setAttribute("aria-labelledby", "navp-heading"); panel.hidden = true;
    const head = el("header", null, "pane-heading"), h2 = el("h2", "Navigator"); h2.id = "navp-heading";
    const close = el("button", "×", "ui-close navp-close"); close.type = "button"; close.title = "Close Navigator"; close.setAttribute("aria-label", "Close Navigator"); close.onclick = () => toggle(false);
    head.append(h2, close);
    const tools = el("div", null, "navp-tools");
    const search = el("input", null, "ui-field"); search.type = "search"; search.placeholder = "Filter objects"; search.setAttribute("aria-label", "Filter objects");
    const filter = () => {pendingProbe = probeRequest = null; ui.scroller.scrollTop = 0; refresh(false);};
    const usesWorkerActive = () => usesWorker() && !globalThis.WaffleQueryFilter?.looksLikeQuery?.(ui?.search?.value || "");
    const firstResult = () => {
      const i = usesWorkerActive() ? workerFirstMatch : rows.findIndex(x => x?.depth > 0);
      if (i < 0 || i == null) return;
      choose(i);
      if (rows[i]) probe(rows[i]);
      else pendingProbe = () => probe(rows[i]);
    };
    search.oninput = filter;
    search.onkeydown = e => {
      if ((e.key === "Enter" || e.key === "ArrowDown") && search.value !== filteredQuery) filter();
      if (e.key === "ArrowDown") {e.preventDefault(); ui.scroller.focus(); choose(Math.max(0, active));}
      else if (e.key === "Enter") {
        e.preventDefault();
        if (dirty || viewRequest || projectLoad || host.drag?.()?.before) {
          pendingProbe = firstResult;
          if (host.drag?.()?.before) dirty = true;
          if (!viewRequest) scheduleRefresh();
        }
        else firstResult();
      }
      else if (e.key === "Escape" && search.value) {e.preventDefault(); search.value = ""; filter();}
      e.stopPropagation();
    };
    const modesRow = el("div", null, "navp-modes"); modesRow.setAttribute("role", "group"); modesRow.setAttribute("aria-label", "On click");
    modesRow.append(el("span", "On click", "navp-modes-label"), modeButton("zoom", "Zoom", "Zoom to the object"), modeButton("select", "Select", "Select the object"), modeButton("mask", "Mask", "Dim everything else"));
    // The library search field: static .ui-search markup that WaffleUIKit adopts (clear button, count, Escape).
    // The match count lives in the field (.ui-search-count), not in the heading.
    const count = el("span", null, "ui-search-count");
    const find = el("div", null, "ui-search navp-search"); find.append(WaffleNavCommon.icon("search"), search, count); globalThis.WaffleUIKit?.adoptSearch(search);
    globalThis.WaffleLazy?.queryFilter?.(search, {project: () => host.project(), doc: () => host.doc?.(), onReady: () => refresh(false), onAccept: filter});
    tools.append(find, modesRow);
    const scroller = el("div", null, "navp-scroll pane-scroll"); scroller.tabIndex = 0;
    scroller.setAttribute("role", "tree"); scroller.setAttribute("aria-label", "Compiled design");
    const inner = el("div", null, "navp-inner"); inner.setAttribute("role", "presentation");
    const empty = el("p", "Nothing matches.", "ui-empty navp-empty"); empty.hidden = true;
    scroller.append(inner, empty);
    panel.append(head, tools, scroller);
    nav.append(panel);
    ui = {search, find, scroller, inner, count, empty};
    scroller.addEventListener("scroll", schedulePaint, {passive:true});
    inner.addEventListener("click", e => {
      const n = e.target.closest(".navp-row"); if (!n) return;
      const i = +n.dataset.index, r = rows[i]; if (!r) return;
      if (r.type === "group" || e.target.closest(".navp-twisty") && r.expandable) {active = i; toggleRow(r); return;}
      choose(i, false);
      probe(r);
    });
    inner.addEventListener("dblclick", e => {const n = e.target.closest(".navp-row"); const r = n && rows[+n.dataset.index]; if (r?.expandable) toggleRow(r);});
    scroller.addEventListener("keydown", keys);
    return true;
  }
  function keys(e) {
    const r = rows[active], page = Math.max(1, Math.floor((ui.scroller.clientHeight || 400) / ROW) - 1);
    const step = {ArrowDown:1, ArrowUp:-1, PageDown:page, PageUp:-page}[e.key];
    if (step) {e.preventDefault(); choose(Math.max(0, (active < 0 ? 0 : active) + step));}
    else if (e.key === "Home") {e.preventDefault(); choose(0);}
    else if (e.key === "End") {e.preventDefault(); choose(rows.length - 1);}
    else if (e.key === "ArrowRight" && r) {e.preventDefault(); if (!((r.type === "group" ? collapsed.has(r.group) : r.expandable && !r.open) && toggleRow(r, true))) choose(active + 1);}
    else if (e.key === "ArrowLeft" && r) {
      e.preventDefault();
      if ((r.type === "group" && r.open || r.expandable && r.open)) toggleRow(r, false);
      else if (r.parentIndex != null) choose(r.parentIndex);
      else {for (let k = active - 1; k >= 0; k--) if (rows[k]?.depth < r.depth) {choose(k); break;}}
    } else if ((e.key === "Enter" || e.key === " ") && active >= 0) {
      e.preventDefault();
      const invoke = () => {const row = rows[active]; if (row?.type === "group") toggleRow(row); else probe(row);};
      if (r) invoke(); else pendingProbe = invoke;
    }
    else if (e.key === "Escape") {e.preventDefault(); pendingProbe = probeRequest = null; globalThis.WaffleQueryView?.clear(true); host.setHighlight(""); host.canvas()?.focus();}
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {ui.search.focus(); return;}
    else return;
    e.stopPropagation();
  }
  function toggle(show) {
    if (!panel && !build()) return;
    cancelRefresh?.(); cancelRefresh = pendingProbe = null;
    cancelView();
    const on = show ?? panel.hidden;
    panel.hidden = !on;
    document.body.classList.remove("hide-left");
    WaffleNavCommon.setChecked("navigator-panel", on);
    if (on) {
      if (usesWorker() && !globalThis.WaffleQueryFilter?.looksLikeQuery?.(ui?.search?.value || "")) {dirty = true; refreshWorker(true, true);}
      else {compute(); refresh(); host.info("Navigator: " + (current.parts.length) + (current.parts.length === 1 ? " component" : " components") + ", " + current.nets.length + (current.nets.length === 1 ? " net" : " nets"));}
      if (!host.focusMoved()) ui.scroller.focus({preventScroll:true});
    }
    else {unfilteredRows = null; host.canvas()?.focus();}
  }
  const efficient = () => !!globalThis.WaffleKernelHost?.get?.("power")?.efficient?.();
  const canRefreshAfterFrame = () => globalThis.WaffleHierarchy?.canRefreshAfterFrame?.(host, efficient());
  const canRequestWorker = () => globalThis.WaffleHierarchy?.foregroundSchematic?.(host, efficient()) && !globalThis.WaffleJournal?.unrecorded?.();
  function scheduleRefresh(rank) {
    if (!panel || panel.hidden || !dirty || cancelRefresh) return;
    const run = () => {
      cancelRefresh = null;
      if (panel.hidden || !dirty) return;
      if (usesWorker() && !globalThis.WaffleQueryFilter?.looksLikeQuery?.(ui?.search?.value || "")) {refreshWorker(true); return;}
      if (host.drag?.()?.before || (rank === "check" && !canRefreshAfterFrame())) {scheduleRefresh("idle"); return;}
      // The undo recorder may be queued separately. Certify this generation once
      // here so Navigator and the live check can share the compiled result.
      const journal = globalThis.WaffleJournal;
      if (journal?.unrecorded?.()) journal.sync?.(host.project());
      compute();
      refresh();
      if (!projectLoad) runPendingProbe();
    };
    rank ??= (usesWorker() ? canRequestWorker() : canRefreshAfterFrame()) ? "check" : "idle";
    cancelRefresh = WaffleFollow.stage(rank, "navigator:model", run).cancel;
  }
  function changed(preserveProbe = false) {
    cancelRefresh?.(); cancelRefresh = null;
    cancelView();
    dirty = true;
    if (preserveProbe !== true) pendingProbe = null;
    if (panel && !panel.hidden && usesWorker() && !globalThis.WaffleQueryFilter?.looksLikeQuery?.(ui?.search?.value || "") && canRequestWorker()) refreshWorker(true);
    else scheduleRefresh();
  }
  function attach(h) {
    host = h;
    host.registerAction("navigator-panel", () => toggle());
    host.on("change", changed);
    host.on("folder-owner", () => changed(!!projectLoad));
    host.on("replace", () => {
      projectLoad = current = modelOwner = null;
      rows = [];
      active = -1;
      workerActiveId = workerFirstMatch = undefined;
      changed();
      paint();
    });
    host.on("move-end", () => { if (usesWorker() && dirty && !viewRequest) scheduleRefresh(); });
    host.on("document", () => {
      pendingProbe = probeRequest = null;
      if (!panel || panel.hidden) return;
      const project = host.project(), docs = project.documents, stamp = globalThis.WaffleJournal?.hierarchyVersion?.(project);
      // Native folders can hydrate another owner in the background before it is opened.
      if (modelOwner?.project !== project || modelOwner.stamp !== stamp ||
          modelOwner.documents.length !== docs.length || docs.some((d, i) => d !== modelOwner.documents[i])) changed();
      schedulePaint();
    });
    host.on("highlight", () => {if (panel && !panel.hidden) schedulePaint();});
  }
  if (typeof document !== "undefined") globalThis.WaffleNavCommon?.ready(attach);
  return {model, flatten, workerView, toggle, attach, isOpen:() => !!panel && !panel.hidden, rows:() => rows.slice(), modes:() => ({...modes})};
})();
