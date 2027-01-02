"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
// Matching parts, pins and nets between schematic and board (Kernel Level 3 — Meaning).
//
// Pure headless API:
//   WaffleCounterparts.targetAt(doc, defs, item, point)                       -> {kind:"part"|"pin"|"net", ...} | null
//   WaffleCounterparts.resolve(project, defs, fromDocId, target, hierarchy)   -> {docId, ids, net, box, label} | null
//   WaffleCounterparts.mirror(project, defs, fromDocId, ids, toDocId, hierarchy) -> ids in the other document
//   WaffleCounterparts.netOf(doc, defs, item)                                 -> net name of a wire/track/via/pad/label
// Parts match by `part.link` (set by import-link.js and placement), then by designator.
// Nets match by name: board nets come from the schematic's net names. `hierarchy` is a compiled project
// passed by the caller (e.g. from the design worker); when omitted, compiled lookups compile here.
globalThis.WaffleCounterparts = (() => {
  const Host = globalThis.WaffleKernelHost;
  const A = () => globalThis.Waffle, Hier = () => globalThis.WaffleHierarchy;
  const baseLink = link => {
    if (typeof link !== "string") return "";
    const mc = Host.get("multichannel");
    return mc?.baseLink ? mc.baseLink(link) : link.split("@")[0];
  };
  const partLink = part => part?.link ? baseLink(part.link) : (part?.sourceLink || "");
  const itemBox = (doc, defs, item) => item ? A().bounds(A().itemPoints(item, defs?.get?.(item.def), doc.kind)) : null;
  const unionBox = (a, b) => !a ? b : !b ? a : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
  function projectFor(doc, project) {
    if (project) return project;
    const owner = A().projectOf?.(doc);
    if (owner) return owner;
    const root = globalThis.WaffleJournal?.root?.();
    return root?.documents?.includes(doc) ? root : null;
  }

  // ------------------------------------------------------------------ net naming
  // The editor, cross-probe and highlight mask share the sheet's local net names.
  // Read only committed journal generations here; a pointer or paint must never sync undo.
  function compiledProjectNets(project, defs, hierarchy) {
    if (hierarchy !== undefined) return hierarchy;
    const H = Hier();
    if (!H || !project) return null;
    try { return H.compileCached?.(project, {defs, publish: false}) || H.compile?.(project, {defs}) || null; }
    catch { /* silent: optional-cache */ return null; }
  }
  function compiledNetsForLocal(compiled, project, doc, defs, localNet, instanceId) {
    const matched = instanceId
      ? [compiled.byInstance?.get(instanceId)?.instance].filter(inst => inst?.doc?.id === doc.id)
      : null;
    const occs = matched?.length ? matched : compiled.instances?.filter(inst => inst.doc.id === doc.id);
    if (!occs?.length) return [localNet];
    const occSet = new Set(occs.map(inst => inst.id));
    let local = null;
    const hits = [];
    for (const net of compiled.nets || []) {
      for (const {inst, net: g} of net.local || []) {
        if (!occSet.has(inst.id)) continue;
        const matches = net.name === localNet || g.names.includes(localNet) || (!g.names.length && (
          (local ??= A().sheetNets(project, doc, defs)),
          g.wires.some(w => local.byWire.get(w.id) === localNet) ||
          g.pins.some(p => local.byPin.get(p.i.id + "/" + p.pin.number) === localNet)
        ));
        if (matches) hits.push([inst.order ?? 0, net.name]);
      }
    }
    hits.sort((a, b) => a[0] - b[0]);
    const out = [], seen = new Set();
    for (const [, name] of hits) if (!seen.has(name)) { seen.add(name); out.push(name); }
    if (!seen.has(localNet)) out.push(localNet);
    return out;
  }
  function netCandidates(project, defs, doc, net, instanceId, hierarchy) {
    if (!net) return [];
    if (doc?.kind === "schematic") {
      const compiled = compiledProjectNets(project, defs, hierarchy);
      if (compiled) return compiledNetsForLocal(compiled, project, doc, defs, net, instanceId);
    }
    return [net];
  }
  function schematicNets(doc, defs, opts) {
    const isString = typeof opts === "string";
    const project = projectFor(doc, isString ? undefined : opts?.project ?? opts?.revisionHost?.project?.());
    const instanceId = isString ? opts : opts?.instanceId;
    const useCompiled = !isString && opts?.compiled;
    const revisionHost = isString ? undefined : opts?.revisionHost;
    if (project && (instanceId || useCompiled)) {
      const compiled = compiledProjectNets(project, defs);
      if (compiled) {
        if (instanceId) {
          const occ = compiled.byInstance?.get(instanceId);
          if (occ?.instance?.doc?.id === doc.id) return occ;
        } else {
          const byDoc = compiled.byDoc?.get(doc.id);
          if (byDoc) return byDoc;
        }
      }
      const H = Hier();
      if (useCompiled && H?.sheetNets) return H.sheetNets(project, doc, defs, revisionHost);
    }
    return A().sheetNets(project, doc, defs, revisionHost);
  }
  // Sheet-local on purpose: cross-probe maps a local net to the active instance's compiled net (compiledNetsForLocal).
  const netOf = (doc, defs, item, opts) => A().itemNet(doc, item, () => schematicNets(doc, defs, opts));
  function pinNet(doc, defs, part, number, opts) {
    if (doc.kind === "pcb") {
      if (part.pinNets && Object.hasOwn(part.pinNets, number)) return part.pinNets[number] || "";
      const fp = A().placedFootprint(defs, part, doc);
      const pad = fp?.pads?.find(p => p.number === number);
      return pad?.net || "";
    }
    return schematicNets(doc, defs, opts).byPin.get(part.id + "/" + number) || "";
  }
  // The pin or pad of `part` under `point`, if any.
  function pinAt(doc, defs, part, point) {
    const def = defs.get(part.def);
    let best = null;
    for (const pin of A().pins(part, def, doc.kind)) {
      if (pin.hidden) continue;
      const r = doc.kind === "pcb" ? Math.max(Number(pin.w) || 0, Number(pin.h) || 0, Number(pin.diameter) || 0) / 2 || .4 : .9;
      const d = Math.hypot(pin.at[0] - point[0], pin.at[1] - point[1]);
      if (d <= r && (!best || d < best.d)) best = {d, pin};
    }
    return best?.pin || null;
  }

  // ------------------------------------------------------------------ targets
  function targetAt(doc, defs, item, point, opts) {
    if (!item) return null;
    if (item.kind === "part") {
      const pin = point ? pinAt(doc, defs, item, point) : null;
      if (pin) return {kind: "pin", partId: item.id, link: item.link || "", ref: item.ref || "", pin: String(pin.number), net: pinNet(doc, defs, item, pin.number, opts), docId: doc.id};
      return {kind: "part", partId: item.id, link: item.link || "", ref: item.ref || "", docId: doc.id};
    }
    const net = netOf(doc, defs, item, opts);
    if (net) return {kind: "net", net, docId: doc.id};
    return null;
  }
  // Probe target for a selection (keyboard / menu): the first part, else the first net.
  function targetForSelection(doc, defs, ids, highlight = "", opts) {
    const idSet = new Set(ids), items = doc.items.filter(i => idSet.has(i.id));
    const part = items.find(i => i.kind === "part");
    if (part) return targetAt(doc, defs, part, null, opts);
    for (const i of items) { const t = targetAt(doc, defs, i, null, opts); if (t) return t; }
    return highlight ? {kind: "net", net: highlight, docId: doc.id} : null;
  }
  // Every net the selected objects are on (a component names none).
  const netsOf = (doc, defs, ids, opts) => {
    const idSet = new Set(ids);
    return [...new Set(doc.items.filter(i => i.kind !== "part" && idSet.has(i.id)).map(i => netOf(doc, defs, i, opts)).filter(Boolean))];
  };

  // ------------------------------------------------------------------ resolve
  function counterparts(project, from) {
    const kind = from.kind === "pcb" ? "schematic" : "pcb";
    const docs = project.documents.filter(d => d.kind === kind);
    const pref = A()?.preferredDocument?.(project, kind, null);
    return pref ? [pref, ...docs.filter(d => d !== pref)] : docs;
  }
  function findPart(project, from, t) {
    const docs = counterparts(project, from);
    const bLink = baseLink(t.link || t.sourceLink || "");
    if (t.instanceId && bLink) {
      const instLink = bLink + "@" + t.instanceId;
      for (const d of docs) { const p = d.items.find(i => i.kind === "part" && i.link === instLink); if (p) return {doc: d, part: p}; }
    }
    if (t.link) for (const d of docs) { const p = d.items.find(i => i.kind === "part" && i.link === t.link); if (p) return {doc: d, part: p}; }
    if (bLink) for (const d of docs) { const p = d.items.find(i => i.kind === "part" && partLink(i) === bLink); if (p) return {doc: d, part: p}; }
    if (!Hier().cleanRef(t.ref)) return null;
    // The best designator match (WaffleHierarchy.boardMatch); ties go to the first document.
    const channels = Hier().projectChannels(project);
    let best = null, bestRank = Infinity;
    const offer = (doc, part, rank) => { if (rank >= 0 && rank < bestRank) { best = {doc, part}; bestRank = rank; } };
    if (from.kind === "schematic") {
      const match = Hier().boardMatch(channels, from, (t.partId && from.items.find(i => i.id === t.partId)) || {ref: t.ref}, t.instanceId);
      for (const d of docs) for (const p of d.items) if (p.kind === "part") offer(d, p, match(p.ref));
    } else {
      for (const d of docs) for (const i of d.items) if (i.kind === "part") offer(d, i, Hier().boardMatch(channels, d, i)(t.ref));
    }
    return best;
  }
  const memberCache = new WeakMap();
  function compiledNetMembers(compiled) {
    let docs = memberCache.get(compiled);
    if (docs) return docs;
    docs = new Map();
    for (const {inst, net} of compiled.local) {
      let instances = docs.get(inst.doc.id);
      if (!instances) docs.set(inst.doc.id, instances = new Map());
      let member = instances.get(inst.id);
      if (!member) instances.set(inst.id, member = {doc: inst.doc, instance: inst.id, ids: new Set(), pins: []});
      for (const wire of net.wires) if (!A().isImplicitWire?.(wire)) member.ids.add(wire.id);
      for (const source of net.sources) if (!A().isImplicitWire?.(source.item)) member.ids.add(source.item.id);
    }
    for (const p of compiled.pins) docs.get(p.doc.id)?.get(p.instance)?.pins.push(p);
    memberCache.set(compiled, docs);
    return docs;
  }
  // The occurrences a highlighted net lights, from a compiled hierarchy.
  function highlightScopeIn(projectNets, net) {
    if (!net || !projectNets?.instances || projectNets.instances.length <= 1) return null;
    const compiled = projectNets.nets?.find(n => n.name === net);
    return compiled ? compiledNetMembers(compiled) : null;
  }
  function compiledHighlightScope(project, defs, net, hierarchy) {
    if (!project || !net) return null;
    return highlightScopeIn(compiledProjectNets(project, defs, hierarchy), net);
  }
  function compiledNetForHit(project, defs, hit, t, hierarchy, activeInst = null) {
    if (!project || !hit?.doc || !hit.item) return null;
    const projectNets = compiledProjectNets(project, defs, hierarchy);
    if (!projectNets?.instances || projectNets.instances.length <= 1) return null;
    if (hit.doc.kind === "pcb") {
      const compiled = projectNets.nets?.find(n => n.name === t?.net);
      return compiled ? {net: compiled.name, scope: compiledNetMembers(compiled)} : null;
    }
    const occs = projectNets.instances.filter(inst => inst.doc.id === hit.doc.id);
    const chosen = (activeInst && occs.find(inst => inst.id === activeInst)) || occs[0];
    if (!chosen) return null;
    const graph = projectNets.byInstance?.get(chosen.id);
    const name = hit.item.kind === "part" ? (t?.pin != null && graph?.byPin?.get(hit.item.id + "/" + t.pin)) || "" : A().itemNet(hit.doc, hit.item, () => graph);
    const compiled = name ? projectNets.nets?.find(n => n.name === name) : null;
    return compiled ? {net: compiled.name, scope: compiledNetMembers(compiled)} : null;
  }
  // Selectable objects and pin bounds have different rules from electrical connectivity.
  function collectNetObjects(doc, defs, rows, {instanceId = undefined, terminals = false, idsOnly = false, project = undefined, compiled: useCompiled = false, hierarchy = undefined, revisionHost = undefined}) {
    const single = rows.size === 1, [name, only] = rows.entries().next().value;
    const forNet = net => single ? (net === name ? only : null) : rows.get(net);
    const addItem = (row, item) => { row.ids.push(item.id); if (!idsOnly) row.box = unionBox(row.box, itemBox(doc, defs, item)); };
    const addPin = (row, pin, r) => {
      const [x, y] = pin.at;
      row.box = unionBox(row.box, [x - r, y - r, x + r, y + r]);
    };
    const addPartPins = (part, netGetters, radius) => {
      const counts = terminals ? new Map() : null, board = doc.kind === "pcb";
      const pins = A().pins(part, defs.get(part.def), doc.kind);
      for (let slot = 0; slot < pins.length; slot++) {
        const pin = pins[slot], number = String(pin.number ?? ""), occurrence = counts?.get(number) || 0;
        if (board || !pin.hidden) counts?.set(number, occurrence + 1);
        let hit = null;
        for (const netOfPin of netGetters) {
          const row = forNet(netOfPin(pin));
          if (!row || (hit && hit.has(row))) continue;
          addPin(row, pin, radius(pin));
          if (row.subs && (board || !pin.hidden)) row.subs.push(terminalReference(doc, part, pin, slot, number, occurrence));
          if (single) break;
          (hit ??= new Set()).add(row);
        }
      }
    };
    if (doc.kind === "pcb") {
      for (const i of doc.items) {
        if (["track", "via", "pad", "polygon", "graphic"].includes(i.kind)) {
          const row = forNet(i.net); if (row) addItem(row, i);
        } else if (!idsOnly && i.kind === "part" && i.pinNets)
          addPartPins(i, [pin => i.pinNets?.[pin.number] ?? pin.net], pin => Math.max(pin.w || 0, pin.h || 0, .4) / 2);
      }
    } else {
      const owner = projectFor(doc, project);
      const wantCompiled = !!(useCompiled || instanceId);
      const compiled = wantCompiled && owner ? compiledProjectNets(owner, defs, hierarchy) : null;
      const occ = instanceId && compiled?.byInstance?.get(instanceId);
      // The sheet's connectivity maps (byWire, byPin, byTag): one compiled instance, each instance of the sheet, or the sheet's own.
      const occs = !instanceId && compiled?.instances?.filter(inst => inst.doc.id === doc.id);
      const graphs = occ?.instance?.doc?.id === doc.id ? [occ] : occs?.length ? occs.map(inst => compiled.byInstance?.get(inst.id) || {})
        : [A().sheetNets(owner, doc, defs, revisionHost)];
      const addMatched = (i, netOfGraph) => {
        let hit = null;
        for (const g of graphs) {
          const net = netOfGraph(g);
          const row = net ? forNet(net) : null;
          if (!row || (hit && hit.has(row))) continue;
          addItem(row, i);
          if (single) break;
          (hit ??= new Set()).add(row);
        }
      };
      for (const i of doc.items) {
        if (A().isImplicitWire?.(i)) continue;
        if (i.kind === "wire" || A().isNetTag(i)) {
          addMatched(i, g => A().itemNet(doc, i, () => g));
        } else if (!idsOnly && i.kind === "part") {
          addPartPins(i, graphs.map(g => pin => g.byPin?.get(i.id + "/" + pin.number)), () => 1);
        }
      }
    }
  }
  const netMemo = new WeakMap();
  function rememberedNets(doc, defs, project, cacheKey, revisionHost) {
    if (cacheKey == null || globalThis.WaffleJournal?.dragging?.(doc, revisionHost)) return null;
    const owner = projectFor(doc, project ?? revisionHost?.project?.());
    const version = globalThis.WaffleJournal?.documentVersions?.(doc, owner);
    if (!owner || !version) return null;
    const extra = Array.isArray(cacheKey) ? cacheKey : [cacheKey];
    const key = [owner, defs, doc.kind, doc.items, doc.items.length, doc.sourceName,
      version.floor, version.items, version.outer, version.library,
      Host.version("schObjects"), Host.version("harness"), Host.version("pcbDraw"), ...extra];
    const old = netMemo.get(doc);
    if (old?.key.length === key.length && old.key.every((value, i) => value === key[i])) return old.rows;
    const rows = new Map(); netMemo.set(doc, {key, rows}); return rows;
  }
  function netObjectsBatch(doc, defs, nets, options = {}) {
    const result = new Map(), missing = new Map();
    const saved = options.instanceId || options.terminals || options.idsOnly || options.compiled ? null : rememberedNets(doc, defs, options.project, options.cacheKey, options.revisionHost);
    for (const net of nets) {
      if (result.has(net)) continue;
      const old = saved?.get(net);
      if (old) result.set(net, {ids: old.ids.slice(), box: old.box?.slice() ?? null});
      else {
        const row = {ids: [], box: null, ...(options.terminals && {subs: []})};
        result.set(net, row);
        if (!Number.isNaN(net)) missing.set(net, row);
      }
    }
    if (missing.size) collectNetObjects(doc, defs, missing, options);
    if (saved) for (const [name, row] of missing) {
      if (saved.size >= 64) saved.delete(saved.keys().next().value);
      saved.set(name, {ids: row.ids.slice(), box: row.box?.slice() ?? null});
    }
    return result;
  }
  function netObjects(doc, defs, net, instanceId, project, opts) {
    const extra = opts && typeof opts === "object" && !Array.isArray(opts) ? opts : opts != null ? {cacheKey: opts} : null;
    return netObjectsBatch(doc, defs, [net], {instanceId, ...(project !== undefined && {project}), ...extra}).get(net);
  }
  function terminalReference(doc, part, pin, slot, number, occurrence) {
    return {id: A().terminalId(part.id, pin, number, occurrence), ownerId: part.id, pin: number,
      ...(doc.kind === "pcb" && {padIndex: slot, padId: pin.id}), at: pin.at,
      w: typeof pin.w === "number" ? pin.w : undefined, h: typeof pin.h === "number" ? pin.h : undefined};
  }
  function terminal(doc, defs, part, {id, pin, padIndex, padId, includeNet = true, project}) {
    if (part.kind !== "part") return null;
    const pins = A().pins(part, defs.get(part.def), doc.kind);
    const counts = new Map(), board = doc.kind === "pcb";
    for (let slot = 0; slot < pins.length; slot++) {
      const value = pins[slot], number = String(value.number ?? "");
      if (!board && value.hidden) continue;
      const occurrence = counts.get(number) || 0;
      counts.set(number, occurrence + 1);
      if (pin != null && number !== String(pin) || (padId != null ? value.id !== padId : padIndex != null && slot !== padIndex)) continue;
      const reference = terminalReference(doc, part, value, slot, number, occurrence);
      if (id && id !== part.id && id !== reference.id) continue;
      const net = includeNet ? (board ? part.pinNets?.[value.number] ?? value.net : pinNet(doc, defs, part, value.number, project !== undefined ? {project} : undefined)) : undefined;
      return {...reference, net};
    }
    return null;
  }
  function resolveLocal(doc, defs, target, opts) {
    if (target.kind === "net") {
      const net = target.net ?? target.fields?.["net.name"] ?? target.fields?.name ??
        (target.id?.startsWith("net/") ? target.id.slice(4) : null);
      if (!net) return null;
      return {...netObjects(doc, defs, net, target.instanceId, opts?.project, opts), net, label: net};
    }
    const item = doc.items.find(row => row.id === (target.ownerId ?? target.id));
    if (!item) return null;
    let box = itemBox(doc, defs, item), net = target.net;
    if (target.pin != null || target.padIndex != null || target.padId != null) {
      const pad = terminal(doc, defs, item, opts?.project !== undefined ? {...target, project: opts.project} : target);
      if (!pad) return null;
      const [x, y] = pad.at, r = Math.max(pad.w || 0, pad.h || 0, 1) * 2;
      box = [x - r, y - r, x + r, y + r];
      net = pad.net;
    }
    return {ids: [item.id], box, net, label: item.ref || item.text || item.name || "Object"};
  }
  function resolve(project, defs, fromDocId, t, hierarchy) {
    const from = project.documents.find(d => d.id === fromDocId);
    if (!from || !t) return null;
    if (t.kind === "part" || t.kind === "pin") {
      const hit = findPart(project, from, t);
      if (!hit) return null;
      const {doc, part} = hit;
      let box = itemBox(doc, defs, part), net = "", label = part.ref || "component";
      if (t.kind === "pin") {
        const pin = A().pins(part, defs.get(part.def), doc.kind).find(p => String(p.number) === t.pin);
        if (pin) {
          const r = Math.max(Number(pin.w) || 0, Number(pin.h) || 0, 1.2) * 1.5;
          box = [pin.at[0] - r, pin.at[1] - r, pin.at[0] + r, pin.at[1] + r];
          const localNet = pinNet(doc, defs, part, pin.number, {project});
          net = (from.kind === "pcb" && t.net && compiledHighlightScope(project, defs, t.net, hierarchy)) ? t.net : (localNet || (from.kind === "pcb" ? t.net || "" : ""));
          label += "-" + t.pin;
        }
      }
      let instanceId = null;
      if (doc.kind === "schematic") {
        if (t.instanceId) instanceId = t.instanceId;
        else if (from.kind === "pcb") {
          const channels = Hier().projectChannels(project);
          const atIdx = typeof t.link === "string" ? t.link.lastIndexOf("@") : -1;
          const linkInst = atIdx > 0 ? t.link.slice(atIdx + 1) : "";
          if (linkInst && channels.byDoc.get(doc.id)?.some(inst => inst.id === linkInst)) instanceId = linkInst;
          if (!instanceId) instanceId = Hier().channelInstance(channels, doc, part, t.ref)?.id || null;
          if (!instanceId && net) {
            const occs = compiledHighlightScope(project, defs, net, hierarchy)?.get(doc.id);
            if (occs?.size === 1) instanceId = occs.keys().next().value;
          }
        }
      }
      return {docId: doc.id, ids: [part.id], net, box, label, kind: t.kind, ...(instanceId ? {instanceId} : {})};
    }
    if (t.kind === "net") {
      const candidates = netCandidates(project, defs, from, t.net, t.instanceId, hierarchy);
      for (const doc of counterparts(project, from)) {
        const batch = netObjectsBatch(doc, defs, candidates, {project, compiled: true, hierarchy});
        for (const net of candidates) {
          const found = batch.get(net);
          if (found?.box) {
            const occs = doc.kind === "schematic" ? compiledHighlightScope(project, defs, net, hierarchy)?.get(doc.id) : null;
            const instanceId = occs?.size === 1 ? occs.keys().next().value : null;
            return {docId: doc.id, ids: found.ids, net, box: found.box, label: "net " + net, kind: "net", ...(instanceId ? {instanceId} : {})};
          }
        }
      }
    }
    return null;
  }
  function addToBucket(map, key, value) {
    if (!key) return;
    let list = map.get(key);
    if (!list) map.set(key, list = []);
    list.push(value);
  }
  // Selection mirror (Cross Select Mode): parts by link or designator, copper and wires by net.
  function mirror(project, defs, fromDocId, ids, toDocId, hierarchy) {
    const from = project.documents.find(d => d.id === fromDocId), to = project.documents.find(d => d.id === toDocId);
    if (!from || !to || from === to || !ids.length) return [];
    const want = new Set(ids), fromParts = [], nets = new Set();
    let compiled, occs;
    const ensureCompiled = () => {
      if (compiled !== undefined) return;
      compiled = from.kind === "schematic" ? compiledProjectNets(project, defs, hierarchy) : null;
      occs = compiled?.instances?.filter(inst => inst.doc.id === from.id);
    };
    const addCompiledItemNets = item => {
      if (from.kind !== "schematic") return false;
      ensureCompiled();
      if (!occs?.length) return false;
      let added = false;
      for (const inst of occs) {
        const n = A().itemNet(from, item, () => compiled.byInstance?.get(inst.id));
        if (n) { nets.add(n); added = true; }
      }
      return added;
    };
    for (const i of from.items) {
      if (!want.has(i.id)) continue;
      if (i.kind === "part") fromParts.push(i);
      else if (!addCompiledItemNets(i)) { const n = netOf(from, defs, i, {project}); if (n) nets.add(n); }
    }
    const out = [], H = Hier();
    if (fromParts.length) {
      const byExactLink = new Map(), byBaseLink = new Map(), byRef = new Map();
      const toParts = [];
      for (const i of to.items) {
        if (i.kind !== "part") continue;
        toParts.push(i);
        if (i.link) addToBucket(byExactLink, i.link, i);
        addToBucket(byBaseLink, partLink(i), i);
        const r = H.cleanRef(i.ref);
        if (r) addToBucket(byRef, r, i);
      }
      const unmatched = [];
      for (const fp of fromParts) {
        let matched = false;
        const fBase = partLink(fp);
        if (fp.link) for (const tp of byExactLink.get(fp.link) || []) { out.push(tp.id); matched = true; }
        if (!matched && fBase) for (const tp of byBaseLink.get(fBase) || []) { out.push(tp.id); matched = true; }
        if (!matched) unmatched.push(fp);
      }
      if (unmatched.length) {
        const channels = H.projectChannels(project);
        const fromChannel = from.kind === "schematic" && channels.byDoc.has(from.id);
        const toChannel = to.kind === "schematic" && channels.byDoc.has(to.id);
        const fromSfx = fromChannel ? H.docSuffixes(channels, from.id) : channels.suffixes;
        const toSfx = toChannel ? H.docSuffixes(channels, to.id) : channels.suffixes;
        const byExpandedRef = toChannel ? new Map() : null;
        const byStrippedToRef = fromChannel && to.kind === "pcb" || channels.roomFallback ? new Map() : null;
        if (byExpandedRef || byStrippedToRef) {
          for (const i of toParts) {
            const r = H.cleanRef(i.ref);
            if (!r) continue;
            if (byExpandedRef) for (const cr of H.channelRefsFor(channels, to, i)) addToBucket(byExpandedRef, cr, i);
            if (byStrippedToRef) {
              const base = H.stripChannelSuffix(r, fromSfx);
              if (base !== r) addToBucket(byStrippedToRef, base, i);
            }
          }
        }
        const rootRefs = from.kind === "pcb" && toChannel
          ? new Set(project.documents.filter(d => d.kind === "schematic" && !channels.byDoc.has(d.id))
            .flatMap(d => d.items.filter(i => i.kind === "part").map(i => H.cleanRef(i.ref)).filter(Boolean)))
          : null;
        for (const fp of unmatched) {
          const fRef = H.cleanRef(fp.ref);
          if (!fRef) continue;
          if (fromChannel && to.kind === "pcb") {
            let chanHit = false;
            for (const cr of H.channelRefsFor(channels, from, fp))
              for (const tp of byRef.get(cr) || []) { out.push(tp.id); chanHit = true; }
            for (const tp of byStrippedToRef?.get(fRef) || []) { out.push(tp.id); chanHit = true; }
            if (!chanHit) for (const tp of byRef.get(fRef) || []) out.push(tp.id);
          } else if (from.kind === "pcb" && toChannel) {
            let chanHit = false;
            for (const tp of byExpandedRef?.get(fRef) || []) { out.push(tp.id); chanHit = true; }
            const stripped = H.stripChannelSuffix(fRef, toSfx);
            if (stripped !== fRef) for (const tp of byRef.get(stripped) || []) { out.push(tp.id); chanHit = true; }
            if (!chanHit && !rootRefs?.has(fRef)) for (const tp of byRef.get(fRef) || []) out.push(tp.id);
          } else {
            let exactRefHit = false;
            for (const tp of byRef.get(fRef) || []) { out.push(tp.id); exactRefHit = true; }
            if (channels.roomFallback && !exactRefHit) {
              for (const tp of byStrippedToRef?.get(fRef) || []) out.push(tp.id);
              const stripped = H.stripChannelSuffix(fRef, channels.suffixes);
              if (stripped !== fRef) for (const tp of byRef.get(stripped) || []) out.push(tp.id);
            }
          }
        }
      }
    }
    if (nets.size) for (const {ids} of netObjectsBatch(to, defs, nets, {project, compiled: true, hierarchy}).values()) for (const id of ids) out.push(id);
    return [...new Set(out)];
  }

  return {targetAt, targetForSelection, resolve, resolveLocal, compiledNetMembers, highlightScopeIn, compiledHighlightScope, compiledNetForHit,
    baseLink, terminal, mirror, netOf, netsOf, pinNet, netObjects, netObjectsBatch, schematicNets, netCandidates};
})();
