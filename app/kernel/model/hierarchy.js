"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleSchSemantics && typeof require === "function") require("./sch-semantics.js");
// Project-level schematic connectivity across sheets, multi-channel expansion, and hierarchy compilation.
globalThis.WaffleHierarchy = (() => {
  const A = Waffle, Host = globalThis.WaffleKernelHost, Sem = globalThis.WaffleSchSemantics;
  const SO = () => Host.get("schObjects"), SH = () => Host.get("harness"), MC = () => Host.get("multichannel");
  const SCOPES = ["automatic", "global", "flat", "hierarchical", "strict-hierarchical"], KICAD_ORDER = ["offsheet", "power", "label", "port", "entry"];
  const {isBus, busMembers: members, repeatOf, repeatEntry, entryPoint} = Sem;
  const defsOf = (p, d) => d || new Map(p.library.map(x => [x.id, x])), sheetsOf = p => p.documents.filter(d => d.kind === "schematic"), symbolsOf = doc => doc.items.filter(i => i.kind === "sheetsymbol");
  const pushMap = (m, k, v) => { let l = m.get(k); if (!l) m.set(k, l = []); l.push(v); };
  const kicadNets = doc => doc.netNaming === "kicad", compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const projectWide = (doc, kind, scope) => scope !== "strict-hierarchical" && (kind === "power" || kind === "offsheet" && kicadNets(doc));
  const kicadRank = c => KICAD_ORDER.indexOf(c.type), kicadSheetOrder = (a, b) => kicadRank(a) - kicadRank(b) || compareText(a.name, b.name);
  const sheetPath = inst => inst.parent ? sheetPath(inst.parent) + inst.symbol.name + "/" : "/";
  const kicadOrder = (a, b) => { const own = Math.min(kicadRank(a), 2), r = (a.overruled || false) - (b.overruled || false) || own - Math.min(kicadRank(b), 2);
    return r || own < 2 ? r || compareText(a.name, b.name) : a.depth - b.depth || a.rank - b.rank || compareText(sheetPath(a.inst) + a.name, sheetPath(b.inst) + b.name); };
  const mcNaming = p => JSON.stringify(p.multichannel ?? null), hierVer = p => globalThis.WaffleJournal?.hierarchyVersion?.(p);
  const dsu = () => {
    const parent = new Map(), make = k => { if (!parent.has(k)) parent.set(k, k); return k; };
    const root = k => { let r = make(k); while (parent.get(r) !== r) r = parent.get(r); while (k !== r) { const n = parent.get(k); parent.set(k, r); k = n; } return r; };
    return {parent, make, root, join: (a, b) => { const x = root(a), y = root(b); if (x !== y) parent.set(y, x); }};
  };
  const joinSegments = (coords, items, tol, join) => Sem.joinSegments(coords, items, tol, join, 0);
  const sourceType = i => i.kind === "power" || i.kind === "port" || i.kind === "offsheet" ? i.kind : i.kind === "netlabel" ? (i.schPaint?.offSheet ? "offsheet" : i.schPaint?.type === "power" ? "power" : i.schPaint?.type === "port" ? "port" : "label") : null;
  const entryMembers = (symbol, entry) => members(entry.name).map(m => JSON.stringify([symbol.id, entry.id, m]));
  function kicadBusAliases(doc, buses, netNamed) {
    const at = new Map(buses.map(b => [b.entry || b.item, b])), drawn = dsu(), together = new Map(), aliases = [], labelled = new Set(buses.flatMap(b => b.type === "entry" ? [] : b.members));
    for (const net of Sem.busNetworks(doc)) { const on = net.names.map(n => at.get(n.entry || n.item)).filter(Boolean); for (const b of on) drawn.join(on[0].key, b.key); }
    for (const b of buses) pushMap(together, drawn.root(b.key), b);
    for (const [first, ...others] of [...together.values()].map(l => l.sort(kicadSheetOrder))) {
      const slots = new Map(Sem.busSlots(first.name).map((slot, n) => [slot, first.members[n]]));
      for (const b of others) Sem.busSlots(b.name).forEach((slot, n) => { const m = slots.get(slot) ?? (b.type === "entry" && Number.isInteger(slot) && first.members[slot]); if (m) aliases.push([m, b.members[n]]); });
      if (first.type === "entry") members(first.name).forEach((m, n) => { if (netNamed.has(m) || labelled.has(m)) aliases.push([first.members[n], m]); });
    }
    return aliases;
  }
  function sheetBusAliases(doc, buses, netNamed) {
    if (!buses.length) return [];
    const at = new Map(buses.map(b => [b.entry || b.item, b])), drawn = dsu(), together = new Map(), aliases = [], labelled = new Set(buses.flatMap(b => b.type === "entry" ? [] : b.members));
    for (const net of Sem.busNetworks(doc)) { const on = net.names.map(n => at.get(n.entry || n.item)).filter(b => b && !repeatEntry(b.name)); for (let i = 1; i < on.length; i++) drawn.join(on[0].key, on[i].key); }
    for (const b of buses) if (!repeatEntry(b.name)) pushMap(together, drawn.root(b.key), b);
    const add = (x, y) => { if (x !== y) aliases.push([x, y]); };
    const pairExact = (a, b) => {
      if (!isBus(a.name) || !isBus(b.name) || Sem.busKind(a.name) !== Sem.busKind(b.name)) return 0;
      const ap = Sem.busParts(a.name), bp = Sem.busParts(b.name), other = new Map(bp.map(([, k], n) => [k, b.members[n]]));
      let matched = 0;
      ap.forEach(([, k], n) => { const m = other.get(k); if (m) { matched++; add(a.members[n], m); } });
      return matched;
    };
    const covers = (a, b, strict = false) => {
      if (!isBus(a.name) || !isBus(b.name) || Sem.busKind(a.name) !== Sem.busKind(b.name)) return false;
      const ap = Sem.busParts(a.name), bp = Sem.busParts(b.name);
      if (!bp.length || (strict ? ap.length <= bp.length : ap.length < bp.length)) return false;
      const keys = new Set(ap.map(([, k]) => k));
      return bp.every(([, k]) => keys.has(k));
    };
    const pairEntry = (a, b, allowSameBase) => {
      if (!isBus(a.name) || !isBus(b.name)) return;
      const ak = Sem.busKind(a.name), bk = Sem.busKind(b.name), ap = Sem.busParts(a.name), bp = Sem.busParts(b.name);
      if (!ap.length || !bp.length) return;
      const ra = ak === "vector" ? Sem.busRange(a.name) : null, rb = bk === "vector" ? Sem.busRange(b.name) : null;
      if (ra && rb) {
        if (ap.length === bp.length && (ra.lo !== rb.lo || ra.hi !== rb.hi) && (allowSameBase || ra.base !== rb.base)) {
          const slots = new Map(ap.map(([, k], n) => [k - ra.lo, a.members[n]]));
          bp.forEach(([, k], n) => { const m = slots.get(k - rb.lo); if (m) add(m, b.members[n]); });
        } else pairExact(a, b);
        return;
      }
      const ga = ak === "group" ? Sem.busGroup(a.name) : null, gb = bk === "group" ? Sem.busGroup(b.name) : null;
      if (ga && gb) {
        if (!pairExact(a, b) && !ga.prefix && !gb.prefix && ap.length === bp.length) ap.forEach((_, n) => add(a.members[n], b.members[n]));
      } else if (ap.length === bp.length && (ga && !ga.prefix && rb || gb && !gb.prefix && ra)) {
        ap.forEach((_, n) => add(a.members[n], b.members[n]));
      }
    };
    for (const group of together.values()) {
      const labels = group.filter(b => b.type !== "entry"), entries = group.filter(b => b.type === "entry");
      for (let x = 0; x < labels.length; x++) for (let y = x + 1; y < labels.length; y++) pairExact(labels[x], labels[y]);
      if (labels.length) {
        for (const e of entries) {
          const covered = labels.some(l => covers(l, e));
          for (const l of labels) if (covered) pairExact(l, e); else pairEntry(l, e, true);
        }
      } else {
        for (let x = 0; x < entries.length; x++) for (let y = x + 1; y < entries.length; y++) {
          const a = entries[x], b = entries[y];
          if (entries.some(o => o !== a && o !== b && (covers(o, a, true) || covers(o, b, true)))) pairExact(a, b);
          else pairEntry(a, b, false);
        }
        for (const b of entries) members(b.name).forEach((m, n) => { if (netNamed.has(m) || labelled.has(m)) aliases.push([b.members[n], m]); });
      }
    }
    return aliases;
  }
  const joinKicadPins = (entries, sources, {root, join}) => {
    const named = new Map(), pins = new Map(); for (const s of sources) pushMap(named, root(s.key), s); for (const e of entries) if (!named.has(root(e.key))) pushMap(pins, e.entry.name, e.key);
    if (!pins.size) return;
    const own = new Set([...named.values()].map(l => l.reduce((a, b) => kicadSheetOrder(a, b) > 0 ? b : a).name));
    for (const s of sources) if (!own.has(s.name)) for (const k of pins.get(s.name) || []) join(k, s.key);
  };
  function local(doc, defs) {
    const {parent, make, root, join} = dsu(), coords = new Map(), contacts = [], sources = [], wires = [], entries = [], buses = [];
    const masked = SO()?.maskedIds?.(doc, defs), node = p => { const k = A.pointKey(p); if (!parent.has(k)) { make(k); coords.set(k, p); } return k; };
    let order = 0;
    for (const i of doc.items) if (!masked?.has(i.id)) {
      if (i.kind === "part") { for (const pin of A.pins(i, defs.get(i.def), "schematic")) contacts.push({i, pin, key: node(pin.at), order: order++}); }
      else if (i.kind === "wire" && i.points.length > 1) {
        const keys = A.wireVertices(i.points).map(node); for (let n = 1; n < keys.length; n++) join(keys[0], keys[n]);
        wires.push([i, keys[0]]); if (i.net) sources.push({key: keys[0], name: i.net, type: i.implicitNet && kicadNets(doc) ? "power" : "label", item: i, order: order++});
      } else if (i.kind === "junction") node([i.x, i.y]);
      else if (i.kind === "sheetsymbol") { for (const e of i.entries || []) if (!e.harnessType) {
        const k = node(entryPoint(i, e));
        if (isBus(e.name) || repeatEntry(e.name)) buses.push({type: "entry", name: e.name, symbol: i, entry: e, key: k, members: entryMembers(i, e)});
        else entries.push({key: k, symbol: i, entry: e});
      } } else {
        const type = sourceType(i); if (!type || !i.text || i.harnessType) continue;
        const k = node([i.x, i.y]);
        if (isBus(i.text)) buses.push({type, name: i.text, item: i, key: k, members: members(i.text)});
        else sources.push({key: k, name: i.text, type, item: i, io: i.io, order: order++});
      }
    }
    joinSegments(coords, wires, 0.00011, join);
    const harnessNets = SH()?.harnessNetworks?.(doc, {masked}) || [], harnessMemberKeys = SH()?.bindLocal?.(harnessNets, {node, parent, join, includeSub: false, includeBus: false})?.hRoots || new Map();
    let wiredRoots;
    if (A.implicitPowerNet) for (const c of contacts) {
      const imp = A.implicitPowerNet(c.pin); if (!imp) continue;
      wiredRoots ??= new Set([...wires.map(w => w[1]), ...sources.map(s => s.key), ...entries.map(e => e.key), ...buses.filter(b => b.type === "entry").map(b => b.key), ...harnessMemberKeys.values()].map(root));
      if (!wiredRoots.has(root(c.key))) sources.push({key: c.key, name: imp, type: "power", item: c.i, pin: c.pin, implicit: true, order: order++});
    }
    if (kicadNets(doc)) joinKicadPins(entries, sources, {root, join});
    const byName = new Map(), groups = new Map(), nets = [], harnessNetIndex = new Map(), netNamed = new Map();
    for (const s of sources) { if (byName.has(s.name)) join(s.key, byName.get(s.name)); else byName.set(s.name, s.key); }
    const group = k => { const r = root(k); let g = groups.get(r); if (!g) { g = {index: nets.length, pins: [], sources: [], entries: [], wires: []};
        groups.set(r, g); nets.push(g); } return g; };
    for (const c of contacts) group(c.key).pins.push(c); for (const s of sources) group(s.key).sources.push(s);
    for (const e of entries) group(e.key).entries.push(e); for (const [w, k] of wires) group(k).wires.push(w);
    for (const [mk, k] of harnessMemberKeys) harnessNetIndex.set(mk, group(k).index);
    for (const g of nets) { g.names = [...new Set(g.sources.map(s => s.name))]; for (const n of g.names) if (!netNamed.has(n)) netNamed.set(n, g.index); }
    const aliases = (kicadNets(doc) ? kicadBusAliases : sheetBusAliases)(doc, buses, netNamed);
    return {doc, nets, buses, aliases, harnessNets, harnessNetIndex, netNamed, netOfKey: k => parent.has(k) ? groups.get(root(k))?.index : undefined};
  }

  /** The hidden power pins of a sheet that no wire or tag is on, each with the net it joins by name. For writers of formats without such pins. */
  const hiddenPower = (doc, defs) => doc.items.some(i => i.kind === "part" && defs.get(i.def)?.symbol?.pins?.some(A.implicitPowerNet)) ? local(doc, defs).nets.flatMap(g => g.sources.filter(s => s.implicit)) : [];

  const MAX_INSTANCES = 16384, structures = new WeakMap(), liveSizes = new WeakMap(), published = new WeakMap(), placements = new WeakMap();
  function instances(project) {
    const sheets = sheetsOf(project), byId = new Map(sheets.map(d => [d.id, d])), symbols = new Map(sheets.map(d => [d, symbolsOf(d)])), referenced = new Set();
    for (const d of sheets) for (const s of symbols.get(d)) if (byId.has(s.sheet) && s.sheet !== d.id) referenced.add(s.sheet);
    const out = [], issues = [], reached = new Set(); let full = false;
    const place = (doc, s, ...args) => { if (out.length < MAX_INSTANCES) return visit(...args);
      if (!full) issues.push({kind: "channelLimit", doc, item: s, text: "This design places its sheets more than " + MAX_INSTANCES + " times. The rest is not expanded."});
      full = true; };
    function visit(doc, parent, symbol, channel, stack) {
      const inst = {id: (parent ? parent.id + "/" : "") + (symbol ? symbol.id + (channel ? "#" + channel.index : "") : doc.id), doc, parent, symbol, channel,
        depth: parent ? parent.depth + 1 : 0, label: channel ? channel.label : symbol ? symbol.name : "", suffix: (parent?.suffix || "") + (channel ? "_" + channel.label : ""), children: [], order: out.length};
      out.push(inst); reached.add(doc.id); parent?.children.push(inst);
      for (const s of symbols.get(doc)) {
        const child = byId.get(s.sheet);
        if (!s.sheet || !child) { issues.push({kind: "missingSheet", doc, item: s, text: "Sheet symbol " + (s.name || "(unnamed)") + " has no child sheet" + (s.file ? " (" + s.file + ")" : "")});
          continue; }
        if (stack.has(child.id)) { issues.push({kind: "cycle", doc, item: s, text: "Sheet symbol " + s.name + " creates a hierarchy loop through " + child.name}); continue; }
        const rep = repeatOf(s);
        if (!rep) { place(doc, s, child, inst, s, null, new Set([...stack, child.id])); continue; }
        const count = Math.abs(rep.to - rep.from) + 1, limit = 256, step = rep.from <= rep.to ? 1 : -1;
        if (!Number.isSafeInteger(rep.from) || !Number.isSafeInteger(rep.to) || count > limit) { issues.push({kind: "channelLimit", doc, item: s, text: "Cannot expand " + s.name + ". Use valid channel numbers and at most " + limit + " channels."});
          continue; }
        for (let k = 0; k < count; k++) { const n = rep.from + step * k; place(doc, s, child, inst, s, {index: k, number: n, label: rep.name + n}, new Set([...stack, child.id])); }
      }
      return inst;
    }
    const roots = sheets.filter(d => !referenced.has(d.id)).map(d => visit(d, null, null, null, new Set([d.id])));
    for (const d of sheets) if (!reached.has(d.id)) roots.push(visit(d, null, null, null, new Set([d.id])));
    MC()?.decorate(project, out); return {instances: out, roots, issues};
  }
  function instancesCached(project) {
    const host = Host.activeEditor(), stamp = host?.project?.() === project && host.drag?.()?.before ? null : hierVer(project); if (stamp == null) return instances(project);
    const docs = project.documents, old = structures.get(project), channels = MC(), naming = mcNaming(project);
    if (old?.stamp === stamp && old.channels === channels && old.naming === naming && docs.length === old.docs.length && docs.every((d, i) => old.docs[i][0] === d && old.docs[i][1] === d.id && old.docs[i][2] === d.kind)) return old.structure;
    const structure = instances(project); structures.set(project, {stamp, channels, naming, docs: docs.map(d => [d, d.id, d.kind]), structure}); return structure;
  }
  const effectiveScope = (project, scope) => {
    scope = SCOPES.includes(scope) ? scope : "global"; if (scope !== "automatic") return scope;
    const sheets = sheetsOf(project);
    return sheets.some(d => d.items.some(i => i.kind === "sheetsymbol" && i.entries?.length)) ? "hierarchical" : sheets.some(d => d.items.some(i => sourceType(i) === "port")) ? "flat" : "global";
  };
  const foregroundSchematic = (host, efficient = false) => host.doc?.()?.kind === "schematic" && !efficient && !host.panes?.().some(p => host.docById?.(p.docId)?.kind === "pcb") && (!host.folderProject?.() || host.folderProject().completeFor("schematic-connections"));
  function canRefreshAfterFrame(host, efficient = false) {
    if (!foregroundSchematic(host, efficient)) return false;
    const project = host.project(), defs = host.defs?.(), revision = host.revision?.(), key = [project, defs, revision, globalThis.WaffleJournal?.reconciledVersion?.()], prior = liveSizes.get(host);
    if (revision != null && prior?.key.every((v, i) => v === key[i])) return prior.small;
    const small = fitsLiveWork(project, defs); if (revision != null) liveSizes.set(host, {key, small}); return small;
  }
  function fitsLiveWork(project, defs) {
    let rem = 1024 - (project.library?.length || 0) - (project.rules?.list?.length || 0), children;
    for (const doc of project.documents) {
      if ((rem -= 1 + doc.items.length) < 0) return false;
      if (doc.kind !== "schematic") continue;
      for (const item of doc.items) {
        if (item.kind === "bus" || item.kind === "busentry" || item.kind === "harnessconnector" || item.kind === "signalharness" || isBus(item.text)) return false;
        if (item.kind === "part") rem -= defs?.get(item.def)?.symbol?.pins?.length || 0;
        else if (item.points) rem -= Math.max(0, item.points.length - 2);
        else if (item.kind === "sheetsymbol") {
          if (item.sheet) { children ??= new Set(); if (children.size === 16 || children.has(item.sheet) || repeatOf(item)) return false; children.add(item.sheet); }
          if ((rem -= item.entries?.length || 0) >= 0 && item.entries?.some(e => isBus(e.name) || repeatEntry(e.name))) return false;
        }
        if (rem < 0) return false;
      }
    }
    return true;
  }
  function allRuleObjects(scope) {
    if (!globalThis.WaffleDesignQueryRecord && typeof importScripts === "function") importScripts("../../kernel/records/design-query-record.js");
    // @ts-ignore Standalone CommonJS callers need just the scope record when a rule is present.
    if (!globalThis.WaffleDesignQueryRecord && typeof require === "function") require("../records/design-query-record.js");
    return globalThis.WaffleDesignQueryRecord.isAll(scope);
  }
  function scopeRule(book) { let best;
    for (const r of book?.list || []) if (r.type === "ercNetScope" && r.enabled !== false && !r.sheets && allRuleObjects(r.scope) && (!best || (r.priority || 1) < (best.priority || 1))) best = r;
    return best; }
  const withScope = (book, value) => { const rule = scopeRule(book); return {...book, list: book.list.map(r => r === rule ? {...r, netScope: value} : r)}; };
  const scopeSetting = project => { const raw = scopeRule(project?.rules)?.netScope; return SCOPES.includes(raw) ? raw : "global"; };
  const sourceAutomatic = project => { const rule = scopeRule(project.rules);
    return rule?.origin?.kind === "import" && rule.origin.tool === "Altium" && project.documents.some(d => d.netScope === "automatic"); };
  const pinLookup = (byDoc, byInstance) => (docId, partId, pin, instanceId) => (instanceId ? byInstance.get(instanceId) : byDoc.get(docId))?.byPin.get(partId + "/" + pin) || "";
  function autoNameOf(net) {
    const ok = h => h && (h.style === "hyphen" || h.style === "underscore"), hint = net.candidates.find(c => ok(c.autoName)); if (!hint) return null;
    const explicit = net.candidates.find(c => !c.autoName && (c.type !== "port" || c.name !== hint.name)); if (explicit) return {best: explicit};
    for (const c of net.candidates) if (ok(c.autoName)) {
      const h = c.autoName, matches = net.pins.filter(p => p.part.id === h.part && String(p.pin.number) === h.pin), pin = matches.find(p => p.instance === c.inst.id) || (matches.length === 1 ? matches[0] : null);
      if (pin) return {name: h.style === "hyphen" ? "Net-" + pin.ref + "-" + h.pin : "Net" + pin.ref + "_" + h.pin};
    }
    return null;
  }
  function joinKicadWide(nets, {root, J}) {
    const met = new Map(), overruled = new Set();
    for (const [k, net] of nets) { for (const n of net.names) J("P:" + net.names[0], "P:" + n); pushMap(met, root(k), [k, net]); }
    for (const l of met.values()) { const [[, first]] = l.sort(([, a], [, b]) => a.open - b.open || a.inst.depth - b.inst.depth || a.inst.order - b.inst.order), holds = root("P:" + first.names[0]);
      for (const [k, net] of l) if (root("P:" + net.names[0]) === holds) J(holds, k); else overruled.add(k); }
    return overruled;
  }
  function entryIssues(insts, {L, children, issues}) {
    const symsByDoc = new Map(), entryHarnessByDoc = new Map();
    const docSyms = doc => { let l = symsByDoc.get(doc.id); if (!l) symsByDoc.set(doc.id, l = symbolsOf(doc)); return l; };
    const docEntryHarness = doc => {
      let m = entryHarnessByDoc.get(doc.id);
      if (!m) { m = new Map(); for (const hn of L(doc).harnessNets || []) for (const x of hn.sheetEntries) if (!m.has(x.entry)) m.set(x.entry, x.harnessType || ""); entryHarnessByDoc.set(doc.id, m); }
      return m;
    };
    for (const inst of insts) for (const s of docSyms(inst.doc)) for (const c of children(inst, s)) if (!c.channel?.index) {
      const ports = new Set(), portHarness = new Map(), typed = new Set(), childLoc = L(c.doc);
      for (const g of childLoc.nets) for (const src of g.sources) if (src.type === "port") ports.add(src.name);
      for (const b of childLoc.buses) if (b.type === "port") { ports.add(b.name); members(b.name).forEach(m => ports.add(m)); }
      for (const hn of childLoc.harnessNets || []) for (const p of hn.ports) if (p.type === "port") { ports.add(p.name);
        portHarness.set(p.name, p.harnessType || ""); if (p.item.harnessType) typed.add(p.name); }
      const entries = new Set((s.entries || []).map(e => repeatEntry(e.name) || e.name)), busMembers = new Set([...entries].filter(isBus).flatMap(members));
      for (const e of s.entries || []) {
        const n = repeatEntry(e.name) || e.name, type = e.harnessType || typed.has(n) && docEntryHarness(inst.doc).get(e) || "";
        if (!ports.has(n) && !members(n).every(m => ports.has(m))) issues.push({kind: "unmatchedEntry", doc: inst.doc, item: s, entry: e, text: "Sheet entry " + e.name + " on " + s.name + " has no port on " + c.doc.name});
        else if ((e.harnessType || typed.has(n)) && String(type).trim().toUpperCase() !== String(portHarness.get(n) || "").trim().toUpperCase())
          issues.push({kind: "harnessTypeMismatch", doc: inst.doc, item: s, entry: e, text: "Harness type mismatch on " + e.name + " (" + (e.harnessType || "signal") + " vs " + (portHarness.get(n) || "signal") + " on " + c.doc.name + ")"});
      }
      for (const p of ports) if (!entries.has(p) && !busMembers.has(p)) issues.push({kind: "unmatchedPort", doc: c.doc, port: p, text: "Port " + p + " on " + c.doc.name + " has no sheet entry on " + s.name});
    }
  }
  const compile = (project, opts = {}) => { const span = Host.performance()?.begin("schematic", "build");
    return span ? span.run(compileInstances, project, opts) : compileInstances(project, opts); };
  function compileInstances(project, opts = {}) {
    const defs = defsOf(project, opts.defs), scope = opts.scope || scopeSetting(project), effective = effectiveScope(project, scope);
    const {instances: insts, roots, issues: structureIssues} = opts.structure || instances(project), issues = [...structureIssues], locals = new Map();
    const L = doc => { if (!locals.has(doc.id)) locals.set(doc.id, opts.local ? opts.local(doc, () => local(doc, defs)) : local(doc, defs)); return locals.get(doc.id); };
    const {make, root, join: J} = dsu(), keys = new Map(insts.map(inst => [inst, L(inst.doc).nets.map(g => make(inst.id + "#" + g.index))])), key = (inst, i) => keys.get(inst)[i];
    const named = (inst, name) => { const g = L(inst.doc).netNamed.get(name); return g === undefined ? make("V:" + inst.id + ":" + name) : key(inst, g); };
    const global = effective === "global", flat = effective === "flat", strictHier = effective === "strict-hierarchical", hier = effective === "hierarchical" || strictHier;
    const sheetKey = (inst, name) => "H:" + inst.id + ":" + name, busMember = (inst, bus, m) => kicadNets(inst.doc) ? JSON.stringify([bus, m]) : m;
    const portKeys = (inst, name, own = name) => [...(global || flat ? ["R:" + name] : []), ...(global || hier ? [sheetKey(inst, own)] : [])];
    const offKey = (inst, name) => hier ? "O:" + (inst.parent?.id || "") + ":" + name : "O:" + name;
    const kicadWide = new Map(), childInstances = new Map(), docHarness = new Map(), harnessFallbackNames = new Map(), busLinks = [];
    const wide = (inst, k, name) => { if (!kicadNets(inst.doc)) return J(k, "P:" + name); if (!kicadWide.has(k)) kicadWide.set(k, {inst, names: [], open: false});
      kicadWide.get(k).names.push(name); };
    for (const inst of insts) { if (inst.parent) pushMap(childInstances, inst.parent.id + "|" + inst.symbol.id, inst);
      const h = L(inst.doc).harnessNets; if (h?.length && !docHarness.has(inst.doc.id)) docHarness.set(inst.doc.id, h); }
    const children = (inst, symbol) => childInstances.get(inst.id + "|" + symbol.id) || [];
    const harnessCtx = docHarness.size && SH() ? {make, J, key, named, portKeys, offKey, flat, children, repeatEntry, harnessFallbackNames, busLinks, issues, reportedMismatch: new Set(),
      harnessMembers: SH().linkedMembers(insts, inst => L(inst.doc).harnessNets || [], {portKeys, offKey, flat, children, repeatEntry}, SH().typeMembers(project, docHarness))} : null;
    for (const inst of insts) {
      const loc = L(inst.doc);
      for (const g of loc.nets) {
        const k = key(inst, g.index);
        for (const s of g.sources) {
          if (projectWide(inst.doc, s.type, effective)) wide(inst, k, s.name);
          else if (s.type === "power") J(k, "P:" + inst.id + ":" + s.name);
          else if (s.type === "label") { if (global) J(k, "L:" + s.name + (inst.channelScope ? "@" + inst.channelScope : "")); }
          else if (s.type === "port") for (const p of portKeys(inst, s.name)) J(k, p);
          else if (s.type === "offsheet") J(k, offKey(inst, s.name));
        }
        if (kicadWide.has(k)) kicadWide.get(k).open = g.sources.some(s => s.type === "port" && !inst.symbol?.entries?.some(e => e.name === s.name));
        if (!flat) for (const e of g.entries) for (const c of children(inst, e.symbol)) J(k, sheetKey(c, e.entry.name));
      }
      for (const b of loc.buses) if (b.type === "entry") {
        const rep = repeatEntry(b.name), ks = rep ? [] : b.members.map(m => named(inst, m));
        if (!flat) for (const c of children(inst, b.symbol)) { if (rep) { const k = named(inst, rep + (c.channel ? c.channel.number : ""));
            ks.push(k); J(k, sheetKey(c, rep)); } else members(b.name).forEach((m, i) => J(ks[i], sheetKey(c, busMember(c, b.name, m)))); }
        busLinks.push({inst, item: b.symbol, entry: b.entry, keys: ks});
      } else busLinks.push({inst, item: b.item, keys: members(b.name).map(m => { const k = named(inst, m); if (b.type === "port") for (const p of portKeys(inst, m, busMember(inst, b.name, m))) J(k, p); else if (projectWide(inst.doc, b.type, effective)) wide(inst, k, m); else if (b.type === "offsheet") J(k, offKey(inst, m)); return k; })});
      if (loc.harnessNets?.length) SH()?.linkHierarchy?.(inst, loc, harnessCtx);
      for (const [x, y] of loc.aliases) J(named(inst, x), named(inst, y));
    }
    const overruled = joinKicadWide(kicadWide, {root, J}), isOverruled = (inst, k, type) => overruled.has(k) && projectWide(inst.doc, type, effective);
    const groups = new Map(), list = [], RANK = {power: 0, label: 1, port: 2, offsheet: 3};
    for (const inst of insts) for (const g of L(inst.doc).nets) {
      const r = root(key(inst, g.index)); let n = groups.get(r);
      if (!n) { n = {key: r, parts: [], pins: [], candidates: [], wires: 0, conflict: false, local: []}; groups.set(r, n); list.push(n); }
      n.local.push({inst, net: g}); n.wires += g.wires.length; if (g.names.length > 1) n.conflict = true; if (g.entries.length) n.hierarchical = true;
      for (const c of g.pins) n.pins.push({doc: inst.doc, instance: inst.id, part: c.i, pin: c.pin, ref: refIn(inst, c.i), order: [inst.order, c.order]});
      for (const s of g.sources) { const c = {name: s.name, rank: RANK[s.type], depth: inst.depth, order: [inst.order, s.order], inst, type: s.type, overruled: isOverruled(inst, key(inst, g.index), s.type)};
        if (s.type === "label" && s.item.kind === "netlabel" && s.item.autoName) { c.autoName = s.item.autoName;
          n.hasAutoName = true; } n.candidates.push(c); }
    }
    for (const {inst, item, entry, keys: ks} of busLinks) if (kicadNets(inst.doc) && !entry && isBus(item.text)) members(item.text).forEach((name, i) =>
      groups.get(root(ks[i]))?.candidates.push({name, rank: RANK[sourceType(item)] / 10, depth: inst.depth, order: [inst.order, 0], inst, type: sourceType(item), overruled: isOverruled(inst, ks[i], sourceType(item))}));
    for (const [hk, info] of harnessFallbackNames) { const n = groups.get(root(hk)); if (n) { n.hierarchical = true;
        n.candidates.push({name: info.name, rank: 4, depth: info.depth, order: [info.order, 0], inst: info.inst, type: "harness"}); } }
    const cmp = (a, b) => a.rank - b.rank || a.depth - b.depth || a.order[0] - b.order[0] || a.order[1] - b.order[1], used = new Map(), dupNext = new Map(), nets = [];
    for (const n of list) {
      if (n.pins.length < 2 && !n.wires && !n.candidates.length && !n.hierarchical) continue;
      n.candidates.sort(n.candidates.every(c => kicadNets(c.inst.doc)) ? kicadOrder : cmp);
      const hint = n.hasAutoName ? autoNameOf(n) : null, best = hint?.best || n.candidates[0];
      let name = hint?.name || (best ? best.name + (!projectWide(best.inst.doc, best.type, effective) && best.inst.suffix && (!global || best.type === "label" && best.inst.channelScope) ? best.inst.suffix : "") : null);
      if (!name) { const first = n.pins.slice().sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1])[0];
        name = first ? A.autoNetName(first.doc, n.pins.map(p => [p.ref, p.pin.number])) || "Net-" + first.ref + "-" + first.pin.number : "Net-" + (nets.length + 1); }
      n.sourceName = name;
      if (used.has(name)) { const inst = best?.inst || n.local[0].inst; let alt = name + "_" + (inst.label || inst.doc.name).replace(/\s+/g, "_"), k = dupNext.get(name) || 2;
        if (used.has(alt)) { while (used.has(alt = name + "_" + k)) k++; dupNext.set(name, k + 1); } n.duplicate = name; name = alt; }
      used.set(name, n); n.name = name; n.names = [...new Set(n.candidates.filter(c => c.type !== "harness").map(c => c.name))];
      n.global = n.candidates.some(c => c.type !== "label" && !(strictHier && c.type === "power")) || !!n.hierarchical; nets.push(n);
    }
    const byDoc = new Map(), byInstance = new Map(), tagItemsByDoc = new Map();
    for (const inst of insts) {
      const byPin = new Map(), byWire = new Map(), byTag = new Map(), loc = L(inst.doc), names = loc.nets.map(g => groups.get(root(key(inst, g.index))).name);
      for (const g of loc.nets) { const name = names[g.index]; if (!name) continue; for (const c of g.pins) byPin.set(c.i.id + "/" + c.pin.number, name);
        for (const w of g.wires) byWire.set(w.id, name); }
      let tagItems = tagItemsByDoc.get(inst.doc.id);
      if (!tagItems) tagItemsByDoc.set(inst.doc.id, tagItems = inst.doc.items.filter(i => i.kind === "junction" || A.isNetTag(i)));
      for (const i of tagItems) { const name = names[loc.netOfKey(A.pointKey([i.x, i.y]))]; if (name) byTag.set(i.id, name); }
      const m = {instance: inst, byPin, byWire, byTag}; byInstance.set(inst.id, m); if (!byDoc.has(inst.doc.id)) byDoc.set(inst.doc.id, m);
    }
    if (hier) entryIssues(insts, {L, children, issues});
    for (const link of busLinks) link.keys = [...new Set(link.keys.map(root))];
    return {scope, effective, instances: insts, roots, nets, busLinks, byDoc, byInstance, issues, netOf: pinLookup(byDoc, byInstance)};
  }
  function publish(project, result) {
    const host = Host.activeEditor();
    if (host?.project?.() === project && !host.drag?.()?.before && result.scope === scopeSetting(project)) { const rev = host.revision?.(), last = published.get(project);
      if (last?.result !== result || last.rev !== rev) published.set(project, {result, rev}); }
    return result;
  }
  const peek = (project, rev) => { const last = published.get(project); return last && last.rev === rev ? last.result : null; }, invalidatePublished = project => published.delete(project);
  function compileCached(project, opts = {}) {
    const defs = defsOf(project, opts.defs), scope = opts.scope || scopeSetting(project), docs = sheetsOf(project), entries = new Map(docs.map(d => [d, A.sheetEntry(project, d, defs, opts.host)]));
    const certified = docs.length && docs.every(d => entries.get(d)), channels = MC(), tree = hierVer(project), naming = mcNaming(project), owner = entries.get(docs[0])?.projectCache, last = owner?.compiled;
    if (certified && last?.scope === scope && last.channels === channels && last.tree === tree && last.naming === naming && last.entries.length === docs.length && docs.every((d, k) => entries.get(d) === last.entries[k])) return opts.publish === false ? last.result : publish(project, last.result);
    const result = compile(project, {defs, scope, local: (doc, build) => { const e = entries.get(doc); return e ? (e.local ??= build()) : build(); }, structure: instancesCached(project)});
    if (certified) { owner.compiled = {scope, channels, tree, naming, entries: [...entries.values()], result}; return opts.publish === false ? result : publish(project, result); }
    return opts.publish !== false && opts.editorRevision != null && opts.editorRevision === Host.activeEditor()?.revision?.() ? publish(project, result) : result;
  }
  /** The sheet symbol above a sheet: of one copy of it, with the copy of the parent that symbol is on, or else the first that places it. */
  const parentOf = (project, docId, instanceId) => {
    const at = instanceId && instancesCached(project).instances.find(i => i.id === instanceId && i.doc.id === docId);
    if (at?.parent) return {doc: at.parent.doc, symbol: at.symbol, instance: at.parent};
    for (const d of sheetsOf(project)) for (const s of symbolsOf(d)) if (s.sheet === docId && d.id !== docId) return {doc: d, symbol: s}; return null;
  };
  function sheetNets(project, doc, defs, host, instanceId) {
    if (!project) return A.sheetNets(project, doc, defs, host);
    const c = compileCached(project, {defs, host}), inst = instanceId && c.byInstance.get(instanceId);
    if (inst?.instance.doc.id === doc.id) return inst;
    let counts = placements.get(c); if (!counts) { placements.set(c, counts = new Map()); for (const i of c.instances) counts.set(i.doc.id, (counts.get(i.doc.id) || 0) + 1); }
    return counts.get(doc.id) === 1 && c.byDoc.get(doc.id) || A.sheetNets(project, doc, defs, host);
  }
  const upper = s => String(s || "").trim().toUpperCase(), cleanRef = ref => { const r = upper(ref); return r && !/[?*]/.test(r) ? r : ""; };
  function projectChannels(project) {
    const insts = project ? instancesCached(project).instances : [], known = project ? !!MC() || insts.some(i => i.suffix) : false, byDoc = new Map(), suffixes = new Set();
    for (const inst of insts) if (inst.suffix && inst.doc?.id) { suffixes.add(upper(inst.suffix)); pushMap(byDoc, inst.doc.id, inst); }
    for (const d of project?.documents || []) if (d.kind === "pcb") for (const r of d.rooms || []) if (r.channel && r.name) suffixes.add("_" + upper(r.name));
    return {byDoc, known, roomFallback: !byDoc.size && (!known || suffixes.size > 0), suffixes: [...suffixes].sort((a, b) => b.length - a.length)};
  }
  const docSuffixes = (ch, id) => [...new Set((ch.byDoc.get(id) || []).map(i => upper(i.suffix)).filter(Boolean))].sort((a, b) => b.length - a.length);
  const stripChannelSuffix = (ref, suffixes) => !ref ? "" : suffixes?.length ? ((hit => hit ? ref.slice(0, -hit.length) : ref)(suffixes.find(s => ref.length > s.length && ref.endsWith(s)))) : (/^(.*?)((?:_CH\d+)+)$/i.exec(ref)?.[1] || ref);
  /** The designator of a part in one place of its sheet, as the tab of that channel and the board have it. */
  const refIn = (inst, part) => inst.designator ? inst.designator(part) : part.ref + (inst.suffix || "");
  const instanceRef = (inst, part) => cleanRef(refIn(inst, inst.designator ? part : {ref: cleanRef(part.ref)}));
  function channelRefsFor(channels, doc, part, prefId) {
    const insts = cleanRef(part?.ref) && channels.byDoc.get(doc.id); if (!insts?.length) return [];
    const ordered = prefId ? [...insts.filter(i => i.id === prefId), ...insts.filter(i => i.id !== prefId)] : insts, out = new Set();
    for (const inst of ordered) { const r = instanceRef(inst, part); if (r) out.add(r); }
    if (part?.instanceRefs) { if (prefId && part.instanceRefs[prefId]) { const r = cleanRef(part.instanceRefs[prefId]);
        if (r) out.add(r); } for (const v of Object.values(part.instanceRefs)) { const r = cleanRef(v);
        if (r) out.add(r); } }
    return [...out];
  }
  const channelInstance = (ch, doc, part, boardRef) => { const b = cleanRef(boardRef);
    return b && ch.byDoc.get(doc.id)?.find(i => cleanRef(part.instanceRefs?.[i.id]) === b || instanceRef(i, part) === b) || null; };
  const boardRefs = (ch, sheet, part, prefId) => { const ref = cleanRef(part?.ref);
    return !ref ? [] : ch.byDoc.has(sheet.id) ? [...new Set([...channelRefsFor(ch, sheet, part, prefId), ...docSuffixes(ch, sheet.id).map(s => ref + s), ref])] : [ref]; };
  const boardMatch = (ch, sheet, part, prefId) => {
    const ref = cleanRef(part?.ref), rep = ch.byDoc.has(sheet.id), refs = rep ? boardRefs(ch, sheet, part, prefId) : [];
    return boardRef => { const b = cleanRef(boardRef); if (!ref || !b) return -1; if (rep) { const i = refs.indexOf(b);
        return i < 0 ? -1 : 1 + i; } return b === ref ? 0 : ch.roomFallback && stripChannelSuffix(b, ch.suffixes) === ref ? 1 : -1; };
  };
  const subtree = (project, ids) => A.sheetSubtree(project, ids);
  const tree = (project, insts = instancesCached(project).instances) => {
    const seen = new Map(), out = [];
    for (const inst of insts) { const ex = seen.get(inst.doc.id); if (ex) { if (inst.channel) ex.channels++;
        continue; } const row = {doc: inst.doc, depth: inst.depth, channels: inst.channel ? 1 : 0, symbol: inst.symbol};
      seen.set(inst.doc.id, row); out.push(row); }
    return out;
  };
  A.provideSheetInstances({peek, instances});
  return {SCOPES, dsu, joinSegments, local, hiddenPower, instances, instancesCached, cleanRef, projectChannels, docSuffixes, stripChannelSuffix, channelRefsFor, channelInstance, refIn, boardRefs, boardMatch, effectiveScope, foregroundSchematic, canRefreshAfterFrame, scopeRule, withScope, scopeSetting, sourceAutomatic, compile, compileCached, publish, peek, invalidatePublished, parentOf, subtree, sheetNets, tree, sourceType, projectWide};
})();
