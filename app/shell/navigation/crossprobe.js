"use strict";
// Cross-probing between schematic and board (Altium: Ctrl+double-click, Cross Select Mode).
//
// Headless API (pure):
//   WaffleCrossProbe.targetAt(doc, defs, item, point)          → {kind:"part"|"pin"|"net", ...} | null
//   WaffleCrossProbe.resolve(project, defs, fromDocId, target, hierarchy)  → {docId, ids, net, box, label} | null
//   WaffleCrossProbe.mirror(project, defs, fromDocId, ids, toDocId, hierarchy) → ids in the other document
//   WaffleCrossProbe.netOf(doc, defs, item)                     → net name of a wire/track/via/pad/label
// Parts match by `part.link` (set by import-link.js and placement), then by designator.
// Nets match by name: board nets come from the schematic's net names. `hierarchy` is the compiled project the nets
// come from: in the editor the design worker's (withHierarchy), never a compile on the UI thread; omitted, it compiles.
//
// UI: Ctrl/Cmd+double-click probes the object under the pointer; Tools → Cross probe (T C,
// selection) and the context menu probe the selection. Alt+click (without dragging) highlights
// the net under the pointer in place, as in Altium: it no longer leaves the sheet.
// With the split view open the other pane eases to the object (split-follow.js) without taking
// focus; otherwise the editor switches to the other document. Tools → Cross select mode
// mirrors every selection change into the other document, live in a split view.
globalThis.WaffleCrossProbe = (() => {
  const C = globalThis.WaffleNavCommon;
  const A = () => globalThis.Waffle, Hier = () => globalThis.WaffleHierarchy;
  const baseLink = link => {
    if (typeof link !== "string") return "";
    return globalThis.WaffleMultichannel?.baseLink ? globalThis.WaffleMultichannel.baseLink(link) : link.split("@")[0];
  };
  const partLink = part => part?.link ? baseLink(part.link) : (part?.sourceLink || "");

  // ------------------------------------------------------------------ net naming
  // The editor, cross-probe and highlight mask share the sheet's local net names.
  // Read only committed journal generations here; a pointer or paint must never sync undo.
  // hierarchy: the design worker's (WaffleLiveSchematic, see withHierarchy); without one it compiles here, as headless.
  function compiledProjectNets(project, defs, hierarchy) {
    if (hierarchy !== undefined) return hierarchy;
    const H = globalThis.WaffleHierarchy;
    if (!H || !project) return null;
    try {return H.compileCached?.(project, {defs, publish:false}) || H.compile?.(project, {defs}) || null;}
    catch {return null;}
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
          (local ??= A().sheetNets(project, doc, defs, host)),
          g.wires.some(w => local.byWire.get(w.id) === localNet) ||
          g.pins.some(p => local.byPin.get(p.i.id + "/" + p.pin.number) === localNet)
        ));
        if (matches) hits.push([inst.order ?? 0, net.name]);
      }
    }
    hits.sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const [, name] of hits) if (!out.includes(name)) out.push(name);
    if (!out.includes(localNet)) out.push(localNet);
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
    const project = opts?.project ?? host?.project?.();
    const instanceId = typeof opts === "string" ? opts : opts?.instanceId;
    if (project && (instanceId || opts?.compiled)) {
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
      const H = globalThis.WaffleHierarchy;
      if (opts?.compiled && H?.sheetNets) return H.sheetNets(project, doc, defs);
    }
    return A().sheetNets(project, doc, defs, host);
  }
  // Sheet-local on purpose: cross-probe maps a local net to the active instance's compiled net (compiledNetsForLocal).
  const netOf = (doc, defs, item) => A().itemNet(doc, item, () => schematicNets(doc, defs));
  function pinNet(doc, defs, part, number) {
    if (doc.kind === "pcb") {
      if (part.pinNets && Object.hasOwn(part.pinNets, number)) return part.pinNets[number] || "";
      const def = defs.get(part.def), fp = A().placedFootprint(defs, part, doc);
      const pad = fp?.pads?.find(p => p.number === number);
      return pad?.net || "";
    }
    return schematicNets(doc, defs).byPin.get(part.id + "/" + number) || "";
  }
  // The pin or pad of `part` under `point`, if any.
  function pinAt(doc, defs, part, point) {
    const def = defs.get(part.def);
    let best = null;
    for (const pin of A().pins(part, def, doc.kind)) {
      if (pin.hidden) continue;
      const r = doc.kind === "pcb" ? Math.max(pin.w || 0, pin.h || 0, pin.diameter || 0) / 2 || .4 : .9;
      const d = Math.hypot(pin.at[0] - point[0], pin.at[1] - point[1]);
      if (d <= r && (!best || d < best.d)) best = {d, pin};
    }
    return best?.pin || null;
  }

  // ------------------------------------------------------------------ targets
  function targetAt(doc, defs, item, point) {
    if (!item) return null;
    if (item.kind === "part") {
      const pin = point ? pinAt(doc, defs, item, point) : null;
      if (pin) return {kind:"pin", partId:item.id, link:item.link || "", ref:item.ref || "", pin:String(pin.number), net:pinNet(doc, defs, item, pin.number), docId:doc.id};
      return {kind:"part", partId:item.id, link:item.link || "", ref:item.ref || "", docId:doc.id};
    }
    const net = netOf(doc, defs, item);
    if (net) return {kind:"net", net, docId:doc.id};
    return null;
  }
  // Probe target for a selection (keyboard / menu): the first part, else the first net.
  function targetForSelection(doc, defs, ids, highlight = "") {
    const items = doc.items.filter(i => ids.includes(i.id));
    const part = items.find(i => i.kind === "part");
    if (part) return targetAt(doc, defs, part, null);
    for (const i of items) {const t = targetAt(doc, defs, i, null); if (t) return t;}
    return highlight ? {kind:"net", net:highlight, docId:doc.id} : null;
  }
  // Every net the selected objects are on (a component names none).
  const netsOf = (doc, defs, ids) => [...new Set(doc.items.filter(i => i.kind !== "part" && ids.includes(i.id)).map(i => netOf(doc, defs, i)).filter(Boolean))];

  // ------------------------------------------------------------------ resolve
  function counterparts(project, from) {
    const kind = from.kind === "pcb" ? "schematic" : "pcb";
    const docs = project.documents.filter(d => d.kind === kind);
    const pref = globalThis.Waffle?.preferredDocument?.(project, kind, null);
    return pref ? [pref, ...docs.filter(d => d !== pref)] : docs;
  }
  function findPart(project, from, t) {
    const docs = counterparts(project, from);
    const bLink = baseLink(t.link || t.sourceLink || "");
    if (t.instanceId && bLink) {
      const instLink = bLink + "@" + t.instanceId;
      for (const d of docs) {const p = d.items.find(i => i.kind === "part" && i.link === instLink); if (p) return {doc:d, part:p};}
    }
    if (t.link) for (const d of docs) {const p = d.items.find(i => i.kind === "part" && i.link === t.link); if (p) return {doc:d, part:p};}
    if (bLink) for (const d of docs) {const p = d.items.find(i => i.kind === "part" && partLink(i) === bLink); if (p) return {doc:d, part:p};}
    if (!Hier().cleanRef(t.ref)) return null;
    // The best designator match (WaffleHierarchy.boardMatch); ties go to the first document.
    const channels = Hier().projectChannels(project);
    let best = null, bestRank = Infinity;
    const offer = (doc, part, rank) => {if (rank >= 0 && rank < bestRank) {best = {doc, part}; bestRank = rank;}};
    if (from.kind === "schematic") {
      const match = Hier().boardMatch(channels, from, (t.partId && from.items.find(i => i.id === t.partId)) || {ref:t.ref}, t.instanceId);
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
      if (!member) instances.set(inst.id, member = {doc:inst.doc, instance:inst.id, ids:new Set(), pins:[]});
      for (const wire of net.wires) if (!A().isImplicitWire?.(wire)) member.ids.add(wire.id);
      for (const source of net.sources) if (!A().isImplicitWire?.(source.item)) member.ids.add(source.item.id);
    }
    for (const p of compiled.pins) docs.get(p.doc.id)?.get(p.instance)?.pins.push(p);
    memberCache.set(compiled, docs);
    return docs;
  }
  // Selectable objects and pin bounds have different rules from electrical connectivity.
  function collectNetObjects(doc, defs, rows, {instanceId=undefined,terminals=false,idsOnly=false,project=undefined,compiled:useCompiled=false,hierarchy=undefined}) {
    const single = rows.size === 1, [name,only] = rows.entries().next().value;
    const forNet = net => single ? (net === name ? only : null) : rows.get(net);
    const addItem = (row,item) => {row.ids.push(item.id); if (!idsOnly) row.box = C.union(row.box,C.itemBox(doc,defs,item));};
    const addPin = (row,pin,r) => {
      const [x,y] = pin.at;
      row.box = C.union(row.box,[x-r,y-r,x+r,y+r]);
    };
    const addPartPins = (part,netGetters,radius) => {
      const counts = terminals ? new Map() : null, board = doc.kind === "pcb";
      const pins = A().pins(part,defs.get(part.def),doc.kind);
      for (let slot=0;slot<pins.length;slot++) {
        const pin=pins[slot], number=String(pin.number ?? ""), occurrence=counts?.get(number) || 0;
        if (board || !pin.hidden) counts?.set(number,occurrence+1);
        let hit = null;
        for (const netOfPin of netGetters) {
          const row=forNet(netOfPin(pin));
          if (!row || (hit && hit.has(row))) continue;
          addPin(row,pin,radius(pin));
          if (row.subs && (board || !pin.hidden)) row.subs.push(terminalReference(doc,part,pin,slot,number,occurrence));
          if (single) break;
          (hit ??= new Set()).add(row);
        }
      }
    };
    if (doc.kind === "pcb") {
      for (const i of doc.items) {
        if (i.kind === "track" || i.kind === "via" || i.kind === "pad" || i.kind === "polygon") {
          const row = forNet(i.net); if (row) addItem(row,i);
        } else if (!idsOnly && i.kind === "part" && i.pinNets)
          addPartPins(i,[pin=>i.pinNets?.[pin.number] ?? pin.net],pin=>Math.max(pin.w || 0,pin.h || 0,.4)/2);
      }
    } else {
      const wantCompiled = !!(useCompiled || instanceId);
      const compileProj = project ?? (wantCompiled ? host?.project?.() : null);
      const compiled = wantCompiled && compileProj ? compiledProjectNets(compileProj, defs, hierarchy) : null;
      const occ = instanceId && compiled?.byInstance?.get(instanceId);
      // The sheet's connectivity maps (byWire, byPin, byTag): one compiled instance, each instance of the sheet, or the sheet's own.
      const occs = !instanceId && compiled?.instances?.filter(inst => inst.doc.id === doc.id);
      const graphs = occ?.instance?.doc?.id === doc.id ? [occ] : occs?.length ? occs.map(inst => compiled.byInstance?.get(inst.id) || {})
        : [A().sheetNets(project ?? host?.project?.(),doc,defs,host)];
      const addMatched = (i, netOfGraph) => {
        let hit = null;
        for (const g of graphs) {
          const net = netOfGraph(g);
          const row = net ? forNet(net) : null;
          if (!row || (hit && hit.has(row))) continue;
          addItem(row,i);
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
  function rememberedNets(doc,defs) {
    if (host?.defs?.() !== defs || host?.drag?.()?.before) return null;
    const project = host?.project?.(), revision = host?.revision?.();
    const version = globalThis.WaffleUndoStore?.documentVersions?.(doc,project);
    if (!project || revision == null || !version) return null;
    const key = [project,revision,defs,doc.kind,doc.items,doc.items.length,doc.sourceName,version.floor,version.items,version.outer,
      version.library,globalThis.WaffleSchObjects,globalThis.WafflePCBDraw];
    const old = netMemo.get(doc);
    if (old?.key.every((value,i) => value === key[i])) return old.rows;
    const rows = new Map(); netMemo.set(doc,{key,rows}); return rows;
  }
  function netObjectsBatch(doc,defs,nets,options = {}) {
    const result = new Map(), missing = new Map();
    const saved = options.instanceId || options.terminals || options.idsOnly || options.compiled ? null : rememberedNets(doc,defs);
    for (const net of nets) {
      if (result.has(net)) continue;
      const old = saved?.get(net);
      if (old) result.set(net,{ids:old.ids.slice(),box:old.box?.slice() ?? null});
      else {
        const row = {ids:[],box:null,...(options.terminals && {subs:[]})};
        result.set(net,row);
        if (!Number.isNaN(net)) missing.set(net,row);
      }
    }
    if (missing.size) collectNetObjects(doc,defs,missing,options);
    if (saved) for (const [name,row] of missing) {
      if (saved.size >= 64) saved.delete(saved.keys().next().value);
      saved.set(name,{ids:row.ids.slice(),box:row.box?.slice() ?? null});
    }
    return result;
  }
  function netObjects(doc,defs,net,instanceId,project) {
    return netObjectsBatch(doc,defs,[net],{instanceId,...(project !== undefined && {project})}).get(net);
  }
  function terminalReference(doc,part,pin,slot,number,occurrence) {
    return {id:A().terminalId(part.id,pin,number,occurrence),ownerId:part.id,pin:number,
      ...(doc.kind === "pcb" && {padIndex:slot,padId:pin.id}),at:pin.at,
      w:typeof pin.w === "number" ? pin.w : undefined,h:typeof pin.h === "number" ? pin.h : undefined};
  }
  function terminal(doc, defs, part, {id, pin, padIndex, padId, includeNet = true}) {
    if (part.kind !== "part") return null;
    const pins = A().pins(part, defs.get(part.def), doc.kind);
    const counts = new Map(), board = doc.kind === "pcb";
    for(let slot=0;slot<pins.length;slot++) {
      const value = pins[slot], number = String(value.number ?? "");
      if (!board && value.hidden) continue;
      const occurrence = counts.get(number) || 0;
      counts.set(number,occurrence+1);
      if (pin != null && number !== String(pin) || (padId != null ? value.id !== padId : padIndex != null && slot !== padIndex)) continue;
      const reference=terminalReference(doc,part,value,slot,number,occurrence);
      if (id && id !== part.id && id !== reference.id) continue;
      const net = includeNet ? (board ? part.pinNets?.[value.number] ?? value.net : pinNet(doc,defs,part,value.number)) : undefined;
      return {...reference, net};
    }
    return null;
  }
  function resolveLocal(doc, defs, target) {
    if (target.kind === "net") {
      const net = target.net ?? target.fields?.["net.name"] ?? target.fields?.name ??
        (target.id?.startsWith("net/") ? target.id.slice(4) : null);
      if (!net) return null;
      return {...netObjects(doc,defs,net,target.instanceId),net,label:net};
    }
    const item = doc.items.find(row => row.id === (target.ownerId ?? target.id));
    if (!item) return null;
    let box = C.itemBox(doc,defs,item), net = target.net;
    if (target.pin != null || target.padIndex != null || target.padId != null) {
      const pad = terminal(doc,defs,item,target);
      if (!pad) return null;
      const [x,y] = pad.at, r = Math.max(pad.w || 0,pad.h || 0,1)*2;
      box = [x-r,y-r,x+r,y+r];
      net = pad.net;
    }
    return {ids:[item.id],box,net,label:item.ref || item.text || item.name || "Object"};
  }
  function resolve(project, defs, fromDocId, t, hierarchy) {
    const from = project.documents.find(d => d.id === fromDocId);
    if (!from || !t) return null;
    if (t.kind === "part" || t.kind === "pin") {
      const hit = findPart(project, from, t);
      if (!hit) return null;
      const {doc, part} = hit;
      let box = C.itemBox(doc, defs, part), net = "", label = part.ref || "component";
      if (t.kind === "pin") {
        const pin = A().pins(part, defs.get(part.def), doc.kind).find(p => String(p.number) === t.pin);
        if (pin) {
          const r = Math.max(pin.w || 0, pin.h || 0, 1.2) * 1.5;
          box = [pin.at[0] - r, pin.at[1] - r, pin.at[0] + r, pin.at[1] + r];
          const localNet = pinNet(doc, defs, part, pin.number);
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
      return {docId:doc.id, ids:[part.id], net, box, label, kind:t.kind, ...(instanceId ? {instanceId} : {})};
    }
    if (t.kind === "net") {
      const candidates = netCandidates(project, defs, from, t.net, t.instanceId, hierarchy);
      for (const doc of counterparts(project, from)) {
        const batch = netObjectsBatch(doc, defs, candidates, {project, compiled:true, hierarchy});
        for (const net of candidates) {
          const found = batch.get(net);
          if (found?.box) {
            const occs = doc.kind === "schematic" ? compiledHighlightScope(project, defs, net, hierarchy)?.get(doc.id) : null;
            const instanceId = occs?.size === 1 ? occs.keys().next().value : null;
            return {docId:doc.id, ids:found.ids, net, box:found.box, label:"net " + net, kind:"net", ...(instanceId ? {instanceId} : {})};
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
        if (n) {nets.add(n); added = true;}
      }
      return added;
    };
    for (const i of from.items) {
      if (!want.has(i.id)) continue;
      if (i.kind === "part") fromParts.push(i);
      else if (!addCompiledItemNets(i)) {const n = netOf(from, defs, i); if (n) nets.add(n);}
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
        if (fp.link) for (const tp of byExactLink.get(fp.link) || []) {out.push(tp.id); matched = true;}
        if (!matched && fBase) for (const tp of byBaseLink.get(fBase) || []) {out.push(tp.id); matched = true;}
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
              for (const tp of byRef.get(cr) || []) {out.push(tp.id); chanHit = true;}
            for (const tp of byStrippedToRef?.get(fRef) || []) {out.push(tp.id); chanHit = true;}
            if (!chanHit) for (const tp of byRef.get(fRef) || []) out.push(tp.id);
          } else if (from.kind === "pcb" && toChannel) {
            let chanHit = false;
            for (const tp of byExpandedRef?.get(fRef) || []) {out.push(tp.id); chanHit = true;}
            const stripped = H.stripChannelSuffix(fRef, toSfx);
            if (stripped !== fRef) for (const tp of byRef.get(stripped) || []) {out.push(tp.id); chanHit = true;}
            if (!chanHit && !rootRefs?.has(fRef)) for (const tp of byRef.get(fRef) || []) out.push(tp.id);
          } else {
            let exactRefHit = false;
            for (const tp of byRef.get(fRef) || []) {out.push(tp.id); exactRefHit = true;}
            if (channels.roomFallback && !exactRefHit) {
              for (const tp of byStrippedToRef?.get(fRef) || []) out.push(tp.id);
              const stripped = H.stripChannelSuffix(fRef, channels.suffixes);
              if (stripped !== fRef) for (const tp of byRef.get(stripped) || []) out.push(tp.id);
            }
          }
        }
      }
    }
    if (nets.size) for (const {ids} of netObjectsBatch(to,defs,nets,{project,compiled:true,hierarchy}).values()) for (const id of ids) out.push(id);
    return [...new Set(out)];
  }

  // ------------------------------------------------------------------ UI
  let host = null, crossSelect = false, applying = false;
  const overrides = new Map();   // docId → ids to show (inactive pane) and apply when it activates
  const requests = {};           // kind → the newest request waiting for the design worker
  crossSelect = C.crossSelectEnabled();

  // The inactive split pane eases to the target (split-follow.js, when loaded); the camera keeps a flipped board flipped.
  const keyboardProbe = () => globalThis.document?.documentElement?.dataset?.motionInput === "keyboard";
  function zoomPane(pane, box, other, keyboard) {
    if (!pane?.view || !box) return;
    const F = globalThis.WaffleSplitFollow;
    if (other && F?.glide) {F.glide(pane, box, {kind:host?.docById(pane.docId)?.kind, force:true, level:keyboard?"off":null}); return;}
    const w = pane.canvas.clientWidth || 800, h = pane.canvas.clientHeight || 600, cam = pane.view.camera();
    const target = {...cam, ...C.cameraFor(box, w, h, cam)}, camera = globalThis.WaffleCamera;
    if (!other && camera?.flyTo) camera.flyTo(target,{view:pane.view,canvas:pane.canvas,ms:keyboard?0:undefined});
    else pane.view.restoreCamera(target);
  }
  function otherLabel(kind) {return kind === "pcb" ? "schematic" : "board";}
  // The occurrences a highlighted net lights, from a compiled hierarchy: this thread's or the worker's (WaffleLiveSchematic).
  function highlightScopeIn(projectNets, net) {
    if (!net || !projectNets?.instances || projectNets.instances.length <= 1) return null;
    const compiled = projectNets.nets?.find(n => n.name === net);
    return compiled ? compiledNetMembers(compiled) : null;
  }
  function compiledHighlightScope(project, defs, net, hierarchy) {
    if (!project || !net) return null;
    return highlightScopeIn(compiledProjectNets(project, defs, hierarchy), net);
  }
  function compiledNetForHit(project, defs, hit, t, hierarchy) {
    if (!project || !hit?.doc || !hit.item) return null;
    const projectNets = compiledProjectNets(project, defs, hierarchy);
    if (!projectNets?.instances || projectNets.instances.length <= 1) return null;
    if (hit.doc.kind === "pcb") {
      const compiled = projectNets.nets?.find(n => n.name === t?.net);
      return compiled ? {net:compiled.name, scope:compiledNetMembers(compiled)} : null;
    }
    const activeInst = C?.paletteInstance?.(host, hit.doc.id) || null;
    const occs = projectNets.instances.filter(inst => inst.doc.id === hit.doc.id);
    const chosen = (activeInst && occs.find(inst => inst.id === activeInst)) || occs[0];
    if (!chosen) return null;
    const graph = projectNets.byInstance?.get(chosen.id);
    const name = hit.item.kind === "part" ? (t?.pin != null && graph?.byPin?.get(hit.item.id + "/" + t.pin)) || "" : A().itemNet(hit.doc, hit.item, () => graph);
    const compiled = name ? projectNets.nets?.find(n => n.name === name) : null;
    return compiled ? {net:compiled.name, scope:compiledNetMembers(compiled)} : null;
  }
  function activateOccurrence(docId, instId) {
    if (!instId) return;
    const cp = globalThis.WaffleConnectionPreview;
    if (cp) {cp.activateInstance(docId, instId); return;}
    if (!globalThis.document?.createElement) return; // headless: no sheet occurrence to show
    const p = host.project(), target = host.docById(docId);
    globalThis.WaffleLazy.need("WaffleConnectionPreview").then(api => {
      if (host.project() === p && host.docById(docId) === target) {
        api.activateInstance(docId, instId);
        host.redraw();
      }
    }, error => host.info(error.message));
  }
  // Pins and nets read the compiled project from the design worker (WaffleLiveSchematic), never a compile on this thread.
  // run(hierarchy, current) goes ahead only while current(): a newer request of its kind, or a change of the project, of
  // document docId, of the active document, of the revision or of the selection drops it. Without need, or headless (no
  // worker), run(undefined, current) runs now and compiles what it needs. h: the navigation host (split-follow.js passes its own).
  function withHierarchy(kind, docId, run, need = true, h = host) {
    const request = requests[kind] = {}, p = h.project(), from = h.docById?.(docId), active = h.currentId();
    const revision = h.revision?.(), selection = String(h.selection?.());
    const current = () => requests[kind] === request && h.project() === p && h.docById?.(docId) === from &&
      h.currentId() === active && h.revision?.() === revision && String(h.selection?.()) === selection;
    if (!need || !globalThis.document?.createElement) return run(undefined, current);
    const ask = (api, retries = 0) => api.request(h).then(r => r.hierarchy, error =>
      error?.name === "AbortError" && current() && retries < 3 ? ask(api, retries + 1) : Promise.reject(error));
    Promise.resolve(globalThis.WaffleLiveSchematic || globalThis.WaffleLazy.need("WaffleLiveSchematic"))
      .then(api => current() ? ask(api) : null).then(hierarchy => current() ? run(hierarchy, current) : null)
      .catch(error => {if (current()) h.info(error.message || String(error));});
    return true;
  }
  // Carry out a resolved probe. Never steals focus from the active pane in split view.
  // `scope` is the net's highlight scope (null: none); without it, it comes from the compiled project (withHierarchy).
  function go(res, keyboard = keyboardProbe(), scope) {
    if (!host || !res) return false;
    if (globalThis.WaffleProjectWindowClient?.routeProbe(res, keyboard)) return true;
    if (scope === undefined && res.net)
      return withHierarchy("probe", res.docId, hierarchy => go(res, keyboard, compiledHighlightScope(host.project(), host.defs(), res.net, hierarchy)));
    const panes = host.panes(), active = panes.find(p => p.active), other = panes.find(p => !p.active);
    const targetDoc = host.docById?.(res.docId);
    const activateTargetInstance = () => {
      if (targetDoc?.kind !== "schematic") return;
      const occs = scope?.get(res.docId);
      const curInst = C?.paletteInstance?.(host, res.docId) || null;
      const nextInst = res.instanceId || (occs && (!curInst || !occs.has(curInst)) ? occs.keys().next().value : null);
      if (nextInst) activateOccurrence(res.docId, nextInst);
    };
    if (active && active.docId === res.docId) {
      activateTargetInstance();
      if (res.net) host.setHighlight(res.net, scope);
      host.select(res.ids);zoomPane(active, res.box, false, keyboard);host.redraw();
    } else if (other && host.showInOther(res.docId)) {
      activateTargetInstance();
      if (res.net) host.setHighlight(res.net, scope);
      overrides.set(res.docId, res.ids);
      zoomPane(host.panes().find(p => !p.active), res.box, true, keyboard);host.invalidate();
    } else {
      overrides.delete(res.docId);
      host.selectDocument(res.docId);
      activateTargetInstance();
      if (res.net) host.setHighlight(res.net, scope);
      host.select(res.ids);
      zoomPane(host.panes().find(p => p.active), res.box, false, keyboard);host.redraw();
    }
    host.info("Cross-probe: " + res.label + " in " + (targetDoc?.name || "the other document"));
    return true;
  }
  function probe(target, keyboard = keyboardProbe()) {
    if (!host) return false;
    if (!target) {requests.probe = null; host.info("Select a component, pin or net to cross-probe."); return false;}
    const fromId = target.docId || host.currentId(), from = host.docById?.(fromId);
    const activeInstance = !target.instanceId && from?.kind === "schematic" && C?.paletteInstance ? C.paletteInstance(host, fromId) : null;
    const probeTarget = activeInstance ? {...target, instanceId:activeInstance} : target;
    if (globalThis.WaffleProjectWindowClient?.probeHere(probeTarget, keyboard)) return true;
    const fallback = hierarchy => {
      const p = host.project(), res = resolve(p, host.defs(), fromId, probeTarget, hierarchy);
      if (!res) {
        const what = probeTarget.kind === "net" ? "Net " + probeTarget.net : (probeTarget.ref || "This component") + (probeTarget.kind === "pin" ? "-" + probeTarget.pin : "");
        host.info(what + " has no match in the " + otherLabel(from?.kind) + ".");
        return false;
      }
      return go(res, keyboard, compiledHighlightScope(p, host.defs(), res.net, hierarchy));
    };
    // A part matches by link or designator. A pin or net reads the compiled project; board to sheet by net, the design
    // worker also finds the net's ports, labels and power objects (WaffleConnectionPreview), else resolve() takes it.
    const byNet = probeTarget.kind === "net" && from?.kind === "pcb";
    return withHierarchy("probe", fromId, (hierarchy, current) => {
      if (!byNet || !hierarchy) return fallback(hierarchy); // headless: no worker to ask
      const schematic = host.panes().find(pane => host.docById(pane.docId)?.kind === "schematic");
      return Promise.resolve(globalThis.WaffleConnectionPreview || globalThis.WaffleLazy.need("WaffleConnectionPreview")).then(api =>
        api.connectionsFor(probeTarget.net, schematic?.docId).then(targets => {
          if (targets && current() && !api.probe(targets, probeTarget.net, keyboard, highlightScopeIn(hierarchy, probeTarget.net))) fallback(hierarchy);
        }));
    }, probeTarget.kind !== "part");
  }
  function probeSelection() {
    const d = host.doc();
    return probe(targetForSelection(d, host.defs(), host.selection(), host.highlight()));
  }
  function doubleClick(hit) {
    const item = hit?.item;
    const hierarchy = host.tool() === "select" && item && hit.doc.kind === "schematic" &&
      (globalThis.WaffleHierarchy.sourceType(item) ||
        item.kind === "sheetsymbol" && globalThis.WaffleSchObjects.entryAt(item, hit.point, 5 / hit.pane.view.scale()));
    if (hierarchy) {
      if (globalThis.WaffleConnectionPreview) globalThis.WaffleConnectionPreview.direct(hit);
      else globalThis.WaffleLazy.need("WaffleConnectionPreview").then(ui => {
        if (host.docById(hit.doc.id) === hit.doc) ui.direct(hit);
      }, err => host.info(err.message));
      return;
    }
    if (!hit?.item) {host.info("Nothing to cross-probe here."); return false;}
    return probe(targetAt(hit.doc, host.defs(), hit.item, hit.point));
  }
  // Alt+click: highlight the net of the wire, pin, pad or track under the pointer (the editor dims the rest).
  function highlightHit(hit) {
    if (!hit?.item) {if (host.clearHighlight?.()) host.info("Net highlight cleared."); return false;}
    const t = targetAt(hit.doc, host.defs(), hit.item, hit.point), localNet = t?.net || "";
    if (!localNet) {host.info((t?.ref || "This object") + (t?.kind === "pin" ? "-" + t.pin : "") + " is not on a net."); return false;}
    // The project's name for the net and the occurrences it lights come from the compiled project.
    return withHierarchy("highlight", hit.doc.id, hierarchy => {
      const resolved = compiledNetForHit(host.project(), host.defs(), hit, t, hierarchy);
      const net = resolved?.net || localNet;
      if (resolved?.scope && hit.doc.kind === "pcb") {
        for (const pane of host.panes?.() || []) {
          if (host.docById?.(pane.docId)?.kind !== "schematic") continue;
          const occs = resolved.scope.get(pane.docId);
          if (!occs?.size) continue;
          const curInst = C?.paletteInstance?.(host, pane.docId) || null;
          if (!curInst || !occs.has(curInst)) activateOccurrence(pane.docId, occs.keys().next().value);
        }
      }
      host.setHighlight(net, resolved?.scope || null);
      const clear = globalThis.WaffleKeymap?.hintFor("query-clear", hit.doc.kind);
      host.info("Net " + net + " highlighted. " + (clear ? clear + " or a click" : "A click") + " on empty canvas clears it.");
      return true;
    });
  }
  function setCrossSelect(on) {
    crossSelect = !!on;
    try {globalThis.localStorage?.setItem("atrium-cross-select", crossSelect ? "1" : "0");} catch {}
    C.setChecked("cross-select", crossSelect);
    if (!crossSelect) {overrides.clear(); host?.invalidate();} else selectionChanged();
    host?.info(crossSelect ? "Cross select mode on: selections mirror between schematic and board." : "Cross select mode off.");
  }
  function selectionChanged() {
    if (!host || applying) return;
    if (!crossSelect) {if (overrides.size) {overrides.clear(); host.invalidate();} return;}
    const d = host.doc(), ids = host.selection(), want = new Set(ids);
    overrides.clear(); host.invalidate();
    // Parts mirror by link or designator; wires, tracks and net tags by net, from the compiled project.
    withHierarchy("select", d.id, hierarchy => {
      for (const other of host.project().documents) {
        if (other.kind === d.kind) continue;
        overrides.set(other.id, mirror(host.project(), host.defs(), d.id, ids, other.id, hierarchy));
      }
      host.invalidate();
    }, d.items.some(i => want.has(i.id) && i.kind !== "part"));
  }
  function documentChanged() {
    const id = host.currentId(), ids = overrides.get(id);
    if (!ids) return;
    overrides.delete(id);
    applying = true;
    try {host.select(ids);} finally {applying = false;}
    if (crossSelect) selectionChanged();
  }

  // ---- context menu (right-click on the canvas, Shift+F10 or the Menu key)
  let menu = null, menuReturn = null;
  function closeMenu(refocus = true) {
    globalThis.WaffleContextMenu?.close?.(refocus); // integ-ctx
    if (!menu) return;
    const m = menu; menu = null; m.remove();
    if (refocus) (menuReturn || host?.canvas())?.focus?.();
    menuReturn = null;
  }
  function openMenu(x, y, opts = {}) {
    closeMenu(false);
    if (!host) return null;
    // Per-object menus (context-menu.js, lazy): loaded on the first right-click.
    const CM = globalThis.WaffleContextMenu, L = globalThis.WaffleLazy;
    if (CM) return CM.open(host, x, y, opts);
    if (!opts.fallback && L?.modules?.().includes("WaffleContextMenu")) {L.need("WaffleContextMenu").then(() => openMenu(x, y, opts), () => openMenu(x, y, {...opts, fallback:true})); return null;}
    const d = host.doc(), defs = host.defs(), sel = host.selection(), target = opts.target || targetForSelection(d, defs, sel, "");
    const net = target?.net || (target?.kind === "net" ? target.net : "") || "";
    const entries = [];
    const add = (label, run, {hint = "", disabled = false} = {}) => entries.push({label, run, hint, disabled});
    const sep = () => entries.push(null);
    const K = globalThis.WaffleKeymap, hint = id => K?.hintKey(id, d.kind) || "";
    add(d.kind === "pcb" ? "Show in schematic" : "Show on board", () => probe(target), {hint:hint("cross-probe"), disabled:!target});
    if (net) {
      add("Highlight net " + net, () => host.setHighlight(net));
      if (globalThis.WaffleNetsPanel) add("Show net in nets panel", () => WaffleNetsPanel.reveal(net));
    }
    if (host.highlight()) add("Clear net highlight", () => host.setHighlight(""));
    add(d.kind === "pcb" ? "Show in PCB list" : "Show in SCH list", () => globalThis.WafflePCBList ? WafflePCBList.open({scope:"selection"}) : host.act("pcb-list"), {hint:hint("pcb-list"), disabled:!sel.length});
    sep();
    for (const [id, label] of [["copy", "Copy"], ["cut", "Cut"], ["duplicate", "Duplicate"], ["rotate", "Rotate"], ["delete", "Delete"]])
      add(label, () => host.act(id), {hint:hint(id), disabled:!sel.length});
    sep();
    add("Cross select mode", () => setCrossSelect(!crossSelect), {hint:crossSelect ? "On" : "Off"});
    add("Properties", () => {globalThis.WaffleWorkbench?.revealPanel?.("properties");}, {hint:hint("toggle-right")});
    menu = C.el("div", null, "nav-menu"); globalThis.WaffleWorkbench?.wholePixels(menu); menu.setAttribute("role", "menu"); menu.setAttribute("aria-label", "Object actions");
    const items = [];
    for (const e of entries) {
      if (!e) {if (menu.lastChild && menu.lastChild.tagName !== "HR") menu.append(C.el("hr")); continue;}
      const b = C.el("button", null, "nav-menu-item"); b.type = "button"; b.setAttribute("role", "menuitem"); b.disabled = e.disabled;
      b.append(C.el("span", e.label));
      if (e.hint) b.append(e.hint === "On" || e.hint === "Off" ? C.el("span", e.hint) : WaffleShortcut.render(e.hint, {variant:"inline"}));
      b.onclick = () => {closeMenu(); e.run();};
      menu.append(b); items.push(b);
    }
    menu.addEventListener("keydown", ev => {
      const live = items.filter(b => !b.disabled), at = live.indexOf(document.activeElement);
      const k = ev.key;
      if (k === "Escape" || k === "Tab") {ev.preventDefault(); ev.stopPropagation(); closeMenu(); return;}
      const step = {ArrowDown:1, ArrowUp:-1}[k];
      if (step) {ev.preventDefault(); ev.stopPropagation(); live[(at + step + live.length) % live.length]?.focus(); return;}
      if (k === "Home" || k === "End") {ev.preventDefault(); ev.stopPropagation(); (k === "Home" ? live[0] : live.at(-1))?.focus(); return;}
      ev.stopPropagation();
    });
    menu.addEventListener("focusout", ev => {if (menu && !menu.contains(ev.relatedTarget)) closeMenu(false);});
    menu.addEventListener("mousedown", ev => ev.preventDefault());
    document.body.append(menu);
    const r = menu.getBoundingClientRect(), W = innerWidth, H = innerHeight;
    menu.style.left = Math.max(4, Math.min(x, W - r.width - 4)) + "px";
    menu.style.top = Math.max(4 + (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--window-caption-height")) || 0), Math.min(y, H - r.height - 4)) + "px"; // below the title bar
    menuReturn = opts.returnFocus || host.canvas();
    items.find(b => !b.disabled)?.focus();
    return menu;
  }
  function openMenuForSelection() {
    const c = host.canvas(), b = c.getBoundingClientRect(), d = host.doc(), sel = host.selection();
    let at = [b.left + b.width / 2, b.top + b.height / 2];
    const item = d.items.find(i => i.id === sel[0]), box = item && C.itemBox(d, host.defs(), item);
    if (box) {const s = host.view().worldToScreen([(box[0] + box[2]) / 2, (box[1] + box[3]) / 2]); at = [b.left + s[0], b.top + s[1]];}
    return openMenu(at[0], at[1]);
  }

  function attach(h) {
    host = h;
    host.registerAction("cross-probe", probeSelection);
    host.registerAction("cross-select", () => setCrossSelect(!crossSelect));
    host.registerAction("context-menu", openMenuForSelection);
    host.on("selection", selectionChanged);
    host.on("document", documentChanged);
    // Inactive pane: show the probed or mirrored objects as its selection.
    host.addRenderer((d, info) => {
      if (info.active) return null;
      const ids = overrides.get(d.id);
      return ids ? {selectedIds:new Set(ids), selected:ids[0] ?? null} : null;
    });
    if (crossSelect) selectionChanged();
  }
  C?.ready(attach);

  return {targetAt, targetForSelection, resolve, resolveLocal, compiledNetMembers, compiledHighlightScope, baseLink, terminal, mirror, netOf, netsOf, pinNet, netObjects, netObjectsBatch, schematicNets,
    netCandidates, withHierarchy,
    go, probe, probeSelection, doubleClick, highlightHit,
    highlightAt: (canvas, x, y) => highlightHit(host.hit(canvas, x, y)), setCrossSelect, crossSelect:() => crossSelect, openMenu, closeMenu, attach,
    closeMenuIfOutside(target) { if (menu && !menu.contains(target)) closeMenu(false); }};
})();
