"use strict";
// Project-level schematic connectivity across sheets and the sheet hierarchy.
globalThis.WaffleHierarchy = (() => {
  const A = Waffle;
  const SO = () => globalThis.WaffleSchObjects;
  const SH = () => globalThis.WaffleSchHarness;
  const SCOPES = ["automatic", "global", "flat", "hierarchical", "strict-hierarchical"];
  const isBus = t => SO()?.isBus(t) ?? /\[\d+\.\.\d+\]$/.test(String(t || ""));
  const members = t => SO()?.busMembers(t) ?? [t];
  const repeatOf = s => SO()?.repeatOf(s) ?? null;
  const repeatEntry = n => SO()?.repeatEntry(n) ?? null;
  const entryPoint = (s, e) => SO()?.entryPoint(s, e) ?? [s.x, s.y + e.offset];
  const defsOf = (p, d) => d || new Map(p.library.map(x => [x.id, x]));
  const sheetsOf = p => p.documents.filter(d => d.kind === "schematic");
  const symbolsOf = doc => doc.items.filter(i => i.kind === "sheetsymbol");
  const pushMap = (m, k, v) => { let l = m.get(k); if (!l) m.set(k, l = []); l.push(v); };
  // A sheet read from KiCad keeps KiCad's net rules: off-sheet connectors (its global labels) and hidden
  // power pins join by name across the project, as power ports do, and kicadOrder orders a net's names.
  const kicadNets = doc => doc.netNaming === "kicad";
  // A tag of this kind on this sheet names a net of the whole project.
  const projectWide = (doc, kind, scope) => scope !== "strict-hierarchical" && (kind === "power" || kind === "offsheet" && kicadNets(doc));
  // KiCad's manual ranks a net's names: global labels, then power symbols, then local labels, hierarchical ones
  // and sheet pins; then alphabetical. Across sheets a local and a hierarchical label rank alike: the highest
  // in the hierarchy names the net, on one level the name a labelled bus gives its member (kicad-cli 10), and
  // a name that is not global has its sheet path in front.
  const KICAD_ORDER = ["offsheet", "power", "label", "port", "entry"], kicadRank = c => KICAD_ORDER.indexOf(c.type);
  const kicadSheetOrder = (a, b) => kicadRank(a) - kicadRank(b) || compareText(a.name, b.name);
  function kicadOrder(a, b) {
    const own = Math.min(kicadRank(a), 2), rank = (a.overruled || false) - (b.overruled || false) || own - Math.min(kicadRank(b), 2);
    if (rank || own < 2) return rank || compareText(a.name, b.name);
    return a.depth - b.depth || a.rank - b.rank || compareText(sheetPath(a.inst) + a.name, sheetPath(b.inst) + b.name);
  }
  const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const sheetPath = inst => inst.parent ? sheetPath(inst.parent) + inst.symbol.name + "/" : "/";
  const mcNaming = p => JSON.stringify(p.multichannel ?? null);
  const hierVer = p => globalThis.WaffleJournal?.hierarchyVersion?.(p);

  function dsu() {
    const parent = new Map();
    const make = k => { if (!parent.has(k)) parent.set(k, k); return k; };
    const root = k => {
      let r = make(k);
      while (parent.get(r) !== r) r = parent.get(r);
      while (k !== r) { const n = parent.get(k); parent.set(k, r); k = n; }
      return r;
    };
    const join = (a, b) => { const x = root(a), y = root(b); if (x !== y) parent.set(y, x); };
    return {parent, make, root, join};
  }
  function joinSegments(coords, items, tol, join) {
    const rows = new Map(), cols = new Map();
    for (const [k, p] of coords) { pushMap(rows, Math.round(p[1] * 1e4), [k, p]); pushMap(cols, Math.round(p[0] * 1e4), [k, p]); }
    for (const [w, k] of items) for (let n = 1; n < w.points.length; n++) {
      const a = w.points[n - 1], b = w.points[n];
      const cands = a[1] === b[1] ? rows.get(Math.round(a[1] * 1e4)) : a[0] === b[0] ? cols.get(Math.round(a[0] * 1e4)) : coords;
      for (const [j, p] of cands || []) if (A.nearSegment(p, a, b) < tol) join(k, j);
    }
  }

  function sourceType(i) {
    if (i.kind === "power" || i.kind === "port" || i.kind === "offsheet") return i.kind;
    if (i.kind === "netlabel") return i.schPaint?.offSheet ? "offsheet" : i.schPaint?.type === "power" ? "power" : i.schPaint?.type === "port" ? "port" : "label";
    return null;
  }

  // The names a sheet entry's bus members have on the parent sheet. A KiCad sheet pin names nothing there but
  // its own bus (kicadBusAliases), so its members have names no label can have.
  const entryMembers = (doc, symbol, entry) => kicadNets(doc) ? members(entry.name).map(m => JSON.stringify([symbol.id, entry.id, m])) : members(entry.name);
  // The member names that are one net on a KiCad sheet. Buses drawn together join the one that names them
  // (kicadSheetOrder). Only a bus that a sheet pin names joins the wires of its members' names (kicad-cli 10).
  function kicadBusAliases(doc, buses, netNamed) {
    const at = new Map(buses.map(b => [b.entry || b.item, b])), drawn = dsu(), together = new Map(), aliases = [];
    for (const net of SO()?.busNetworks?.(doc) || []) {
      const on = net.names.map(n => at.get(n.entry || n.item)).filter(Boolean);
      for (const b of on) drawn.join(on[0].key, b.key);
    }
    for (const b of buses) pushMap(together, drawn.root(b.key), b);
    const labelled = new Set(buses.flatMap(b => b.type === "entry" ? [] : b.members));
    for (const [first, ...others] of [...together.values()].map(l => l.sort(kicadSheetOrder))) {
      const slots = new Map(SO().busSlots(first.name).map((slot, n) => [slot, first.members[n]]));
      for (const b of others) SO().busSlots(b.name).forEach((slot, n) => {
        const member = slots.get(slot) ?? (b.type === "entry" && Number.isInteger(slot) && first.members[slot]); // a pin's vector counts through a group
        if (member) aliases.push([member, b.members[n]]);
      });
      if (first.type === "entry") members(first.name).forEach((m, n) => { if (netNamed.has(m) || labelled.has(m)) aliases.push([first.members[n], m]); });
    }
    return aliases;
  }

  // KiCad joins a sheet pin on a wire with no name to the sheet's wires labelled as the pin is, when a better
  // name than that label names each of them (kicad-cli 10).
  function joinKicadPins(entries, sources, {root, join}) {
    const named = new Map(), pins = new Map();
    for (const s of sources) pushMap(named, root(s.key), s);
    for (const e of entries) if (!named.has(root(e.key))) pushMap(pins, e.entry.name, e.key);
    if (!pins.size) return;
    const own = new Set([...named.values()].map(l => l.reduce((a, b) => kicadSheetOrder(a, b) > 0 ? b : a).name));
    for (const s of sources) if (!own.has(s.name)) for (const k of pins.get(s.name) || []) join(k, s.key);
  }

  // ------------------------------------------------------------------ one sheet
  function local(doc, defs) {
    const {parent, make, root, join} = dsu();
    const coords = new Map(), contacts = [], sources = [], wires = [], entries = [], buses = [];
    const masked = SO()?.maskedIds?.(doc, defs);
    const node = p => { const k = A.pointKey(p); if (!parent.has(k)) { make(k); coords.set(k, p); } return k; };
    let order = 0;
    for (const i of doc.items) {
      if (masked?.has(i.id)) continue;
      if (i.kind === "part") {
        for (const pin of A.pins(i, defs.get(i.def), "schematic")) contacts.push({i, pin, key: node(pin.at), order: order++});
      } else if (i.kind === "wire" && i.points.length > 1) {
        const keys = A.wireVertices(i.points).map(node);
        for (let n = 1; n < keys.length; n++) join(keys[0], keys[n]);
        wires.push([i, keys[0]]);
        if (i.net) sources.push({key: keys[0], name: i.net, type: i.implicitNet && kicadNets(doc) ? "power" : "label", item: i, order: order++});
      } else if (i.kind === "junction") {
        node([i.x, i.y]);
      } else if (i.kind === "sheetsymbol") {
        for (const e of i.entries || []) {
          if (e.harnessType) continue;
          const k = node(entryPoint(i, e));
          if (isBus(e.name) || repeatEntry(e.name)) buses.push({type: "entry", name: e.name, symbol: i, entry: e, key: k, members: entryMembers(doc, i, e)});
          else entries.push({key: k, symbol: i, entry: e});
        }
      } else {
        const type = sourceType(i);
        if (!type || !i.text || i.harnessType) continue;
        const k = node([i.x, i.y]);
        if (isBus(i.text)) buses.push({type, name: i.text, item: i, key: k, members: members(i.text)});
        else sources.push({key: k, name: i.text, type, item: i, io: i.io, order: order++});
      }
    }
    joinSegments(coords, wires, 0.00011, join);
    const harnessNets = SH()?.harnessNetworks?.(doc, {masked}) || [];
    const harnessMemberKeys = SH()?.bindLocal?.(harnessNets, {node, parent, join, includeSub: false, includeBus: false})?.hRoots || new Map();
    let wiredRoots;
    if (A.implicitPowerNet) for (const c of contacts) {
      const imp = A.implicitPowerNet(c.pin);
      if (!imp) continue;
      wiredRoots ??= new Set([...wires.map(w => w[1]), ...sources.map(s => s.key), ...entries.map(e => e.key),
        ...buses.filter(b => b.type === "entry").map(b => b.key), ...harnessMemberKeys.values()].map(root));
      if (!wiredRoots.has(root(c.key))) sources.push({key: c.key, name: imp, type: "power", item: c.i, implicit: true, order: order++});
    }
    if (kicadNets(doc)) joinKicadPins(entries, sources, {root, join});
    const byName = new Map();
    for (const s of sources) { if (byName.has(s.name)) join(s.key, byName.get(s.name)); else byName.set(s.name, s.key); }
    const groups = new Map(), nets = [];
    const group = k => {
      const r = root(k);
      let g = groups.get(r);
      if (!g) { g = {index: nets.length, pins: [], sources: [], entries: [], wires: []}; groups.set(r, g); nets.push(g); }
      return g;
    };
    for (const c of contacts) group(c.key).pins.push(c);
    for (const s of sources) group(s.key).sources.push(s);
    for (const e of entries) group(e.key).entries.push(e);
    for (const [w, k] of wires) group(k).wires.push(w);
    const harnessNetIndex = new Map(), netNamed = new Map();
    for (const [mk, k] of harnessMemberKeys) harnessNetIndex.set(mk, group(k).index);
    for (const g of nets) {
      g.names = [...new Set(g.sources.map(s => s.name))];
      for (const n of g.names) if (!netNamed.has(n)) netNamed.set(n, g.index);
    }
    const aliases = kicadNets(doc) ? kicadBusAliases(doc, buses, netNamed) : [];
    if (!kicadNets(doc)) for (const net of SO()?.busNetworks?.(doc) || []) {
      const names = [...new Set(net.names.map(n => repeatEntry(n.name) ? "" : n.name).filter(Boolean))];
      for (let x = 0; x < names.length; x++) for (let y = x + 1; y < names.length; y++) aliases.push(...SO().busAlias(names[x], names[y]));
    }
    return {doc, nets, buses, aliases, harnessNets, harnessNetIndex, netNamed, netOfKey: k => parent.has(k) ? groups.get(root(k))?.index : undefined};
  }

  // ------------------------------------------------------------------ instances
  const MAX_INSTANCES = 16384;
  function instances(project) {
    const sheets = sheetsOf(project), byId = new Map(sheets.map(d => [d.id, d]));
    const symbols = new Map(sheets.map(d => [d, symbolsOf(d)])), referenced = new Set();
    for (const d of sheets) for (const s of symbols.get(d)) if (byId.has(s.sheet) && s.sheet !== d.id) referenced.add(s.sheet);
    const out = [], issues = [], reached = new Set();
    // Sheets that each place the next one twice double at every level.
    let full = false;
    function place(doc, s, ...args) {
      if (out.length < MAX_INSTANCES) return visit(...args);
      if (!full) issues.push({kind: "channelLimit", doc, item: s, text: "This design places its sheets more than " + MAX_INSTANCES + " times. The rest is not expanded."});
      full = true;
    }
    function visit(doc, parent, symbol, channel, stack) {
      const label = channel ? channel.label : symbol ? symbol.name : "";
      const inst = {
        id: (parent ? parent.id + "/" : "") + (symbol ? symbol.id + (channel ? "#" + channel.index : "") : doc.id),
        doc, parent, symbol, channel, depth: parent ? parent.depth + 1 : 0, label,
        suffix: (parent?.suffix || "") + (channel ? "_" + channel.label : ""), children: [], order: out.length
      };
      out.push(inst); reached.add(doc.id); parent?.children.push(inst);
      for (const s of symbols.get(doc)) {
        const child = byId.get(s.sheet);
        if (!s.sheet || !child) { issues.push({kind: "missingSheet", doc, item: s, text: "Sheet symbol " + (s.name || "(unnamed)") + " has no child sheet" + (s.file ? " (" + s.file + ")" : "")}); continue; }
        if (stack.has(child.id)) { issues.push({kind: "cycle", doc, item: s, text: "Sheet symbol " + s.name + " creates a hierarchy loop through " + child.name}); continue; }
        const rep = repeatOf(s);
        if (rep) {
          const count = Math.abs(rep.to - rep.from) + 1, limit = 256;
          if (!Number.isSafeInteger(rep.from) || !Number.isSafeInteger(rep.to) || count > limit) {
            issues.push({kind: "channelLimit", doc, item: s, text: "Cannot expand " + s.name + ". Use valid channel numbers and at most " + limit + " channels."});
            continue;
          }
          const step = rep.from <= rep.to ? 1 : -1;
          for (let k = 0; k < count; k++) {
            const n = rep.from + step * k;
            place(doc, s, child, inst, s, {index: k, number: n, label: rep.name + n}, new Set([...stack, child.id]));
          }
        } else place(doc, s, child, inst, s, null, new Set([...stack, child.id]));
      }
      return inst;
    }
    const roots = sheets.filter(d => !referenced.has(d.id)).map(d => visit(d, null, null, null, new Set([d.id])));
    for (const d of sheets) if (!reached.has(d.id)) roots.push(visit(d, null, null, null, new Set([d.id])));
    globalThis.WaffleMultichannel?.decorate(project, out);
    return {instances: out, roots, issues};
  }

  const structures = new WeakMap(), liveSizes = new WeakMap(), published = new WeakMap();
  function instancesCached(project) {
    const host = globalThis.WaffleNavHost;
    const stamp = host?.project?.() === project && host.drag?.()?.before ? null : hierVer(project);
    if (stamp == null) return instances(project);
    const docs = project.documents, old = structures.get(project), channels = globalThis.WaffleMultichannel, naming = mcNaming(project);
    if (old?.stamp === stamp && old.channels === channels && old.naming === naming &&
        docs.length === old.docs.length && docs.every((d, i) => old.docs[i][0] === d && old.docs[i][1] === d.id && old.docs[i][2] === d.kind)) return old.structure;
    const structure = instances(project);
    structures.set(project, {stamp, channels, naming, docs: docs.map(d => [d, d.id, d.kind]), structure});
    return structure;
  }

  function effectiveScope(project, scope) {
    scope = SCOPES.includes(scope) ? scope : "global";
    if (scope !== "automatic") return scope;
    const sheets = sheetsOf(project);
    if (sheets.some(d => d.items.some(i => i.kind === "sheetsymbol" && i.entries?.length))) return "hierarchical";
    return sheets.some(d => d.items.some(i => sourceType(i) === "port")) ? "flat" : "global";
  }

  function foregroundSchematic(host, efficient = false) {
    if (host.doc?.()?.kind !== "schematic" || efficient ||
        host.panes?.().some(pane => host.docById?.(pane.docId)?.kind === "pcb")) return false;
    const folder = host.folderProject?.();
    return !folder || folder.completeFor("schematic-connections");
  }
  function canRefreshAfterFrame(host, efficient = false) {
    if (!foregroundSchematic(host, efficient)) return false;
    const project = host.project(), defs = host.defs?.(), revision = host.revision?.();
    const key = [project, defs, revision, globalThis.WaffleJournal?.reconciledVersion?.()];
    const prior = liveSizes.get(host);
    if (revision != null && prior?.key.every((v, i) => v === key[i])) return prior.small;
    const small = fitsLiveWork(project, defs);
    if (revision != null) liveSizes.set(host, {key, small});
    return small;
  }
  function fitsLiveWork(project, defs) {
    let remaining = 1024 - (project.library?.length || 0) - (project.rules?.list?.length || 0), children;
    for (const doc of project.documents) {
      remaining -= 1 + doc.items.length;
      if (remaining < 0) return false;
      if (doc.kind !== "schematic") continue;
      for (const item of doc.items) {
        if (item.kind === "bus" || item.kind === "busentry" || item.kind === "harnessconnector" || item.kind === "signalharness" || isBus(item.text)) return false;
        if (item.kind === "part") remaining -= defs?.get(item.def)?.symbol?.pins?.length || 0;
        else if (item.points) remaining -= Math.max(0, item.points.length - 2);
        else if (item.kind === "sheetsymbol") {
          if (item.sheet) {
            children ??= new Set();
            if (children.size === 16 || children.has(item.sheet) || repeatOf(item)) return false;
            children.add(item.sheet);
          }
          remaining -= item.entries?.length || 0;
          if (remaining >= 0 && item.entries?.some(e => isBus(e.name) || repeatEntry(e.name))) return false;
        }
        if (remaining < 0) return false;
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
  function scopeRule(book) {
    let best;
    for (const r of book?.list || []) if (r.type === "ercNetScope" && r.enabled !== false &&
        !r.sheets && allRuleObjects(r.scope) && (!best || (r.priority || 1) < (best.priority || 1))) best = r;
    return best;
  }
  function withScope(book, value) {
    const rule = scopeRule(book);
    return {...book, list: book.list.map(r => r === rule ? {...r, netScope: value} : r)};
  }
  function scopeSetting(project) {
    const raw = scopeRule(project?.rules)?.netScope;
    return SCOPES.includes(raw) ? raw : "global";
  }
  function sourceAutomatic(project) {
    const rule = scopeRule(project.rules);
    return rule?.origin?.kind === "import" && rule.origin.tool === "Altium" && project.documents.some(d => d.netScope === "automatic");
  }

  // Keep published pin lookup closure separate from compileInstances scratch tables.
  function pinLookup(byDoc, byInstance) {
    return (docId, partId, pin, instanceId) => (instanceId ? byInstance.get(instanceId) : byDoc.get(docId))?.byPin.get(partId + "/" + pin) || "";
  }
  function autoNameOf(net) {
    const okStyle = h => h && (h.style === "hyphen" || h.style === "underscore");
    const hint = net.candidates.find(c => okStyle(c.autoName));
    if (!hint) return null;
    const explicit = net.candidates.find(c => !c.autoName && (c.type !== "port" || c.name !== hint.name));
    if (explicit) return {best: explicit};
    for (const c of net.candidates) {
      const h = c.autoName;
      if (!okStyle(h)) continue;
      const matches = net.pins.filter(p => p.part.id === h.part && String(p.pin.number) === h.pin);
      const pin = matches.find(p => p.instance === c.inst.id) || (matches.length === 1 ? matches[0] : null);
      if (pin) return {name: h.style === "hyphen" ? "Net-" + pin.ref + "-" + h.pin : "Net" + pin.ref + "_" + h.pin};
    }
    return null;
  }

  // KiCad joins the global names that share a net of one sheet. Where such nets meet through sheet pins, the
  // name highest in the hierarchy holds and the others stay with their own nets elsewhere. A net with a
  // hierarchical label that no pin of its sheet symbol meets (open) gives way to the others (kicad-cli 10).
  // nets: the sheet nets with global names, by key. Returns the keys of those that lost theirs.
  function joinKicadWide(nets, {root, J}) {
    const met = new Map(), overruled = new Set();
    for (const [k, net] of nets) { for (const n of net.names) J("P:" + net.names[0], "P:" + n); pushMap(met, root(k), [k, net]); }
    for (const l of met.values()) {
      const [[, first]] = l.sort(([, a], [, b]) => a.open - b.open || a.inst.depth - b.inst.depth || a.inst.order - b.inst.order), holds = root("P:" + first.names[0]);
      for (const [k, net] of l) if (root("P:" + net.names[0]) === holds) J(holds, k); else overruled.add(k);
    }
    return overruled;
  }

  // The sheet entries without a port, the ports without an entry and the harness types that differ, into issues.
  function entryIssues(insts, {L, children, issues}) {
    for (const inst of insts) for (const s of symbolsOf(inst.doc)) for (const c of children(inst, s)) {
      if (c.channel?.index) continue;
      const ports = new Set(), portHarness = new Map(), typed = new Set(), childLoc = L(c.doc);
      for (const g of childLoc.nets) for (const src of g.sources) if (src.type === "port") ports.add(src.name);
      for (const b of childLoc.buses) if (b.type === "port") { ports.add(b.name); members(b.name).forEach(m => ports.add(m)); }
      for (const hn of childLoc.harnessNets || []) for (const p of hn.ports) if (p.type === "port") { ports.add(p.name); portHarness.set(p.name, p.harnessType || ""); if (p.item.harnessType) typed.add(p.name); }
      const entries = new Set((s.entries || []).map(e => repeatEntry(e.name) || e.name)), busMembers = new Set([...entries].filter(isBus).flatMap(members));
      for (const e of s.entries || []) {
        const n = repeatEntry(e.name) || e.name;
        // An end without a type of its own has that of the harness it is on (sch-harness.js).
        const type = e.harnessType || typed.has(n) && (L(inst.doc).harnessNets || []).flatMap(hn => hn.sheetEntries).find(x => x.entry === e)?.harnessType || "";
        if (!ports.has(n) && !members(n).every(m => ports.has(m))) issues.push({kind: "unmatchedEntry", doc: inst.doc, item: s, entry: e, text: "Sheet entry " + e.name + " on " + s.name + " has no port on " + c.doc.name});
        else if ((e.harnessType || typed.has(n)) && String(type).trim().toUpperCase() !== String(portHarness.get(n) || "").trim().toUpperCase())
          issues.push({kind: "harnessTypeMismatch", doc: inst.doc, item: s, entry: e, text: "Harness type mismatch on " + e.name + " (" + (e.harnessType || "signal") + " vs " + (portHarness.get(n) || "signal") + " on " + c.doc.name + ")"});
      }
      for (const p of ports) if (!entries.has(p) && !busMembers.has(p)) issues.push({kind: "unmatchedPort", doc: c.doc, port: p, text: "Port " + p + " on " + c.doc.name + " has no sheet entry on " + s.name});
    }
  }

  // ------------------------------------------------------------------ compile
  function compile(project, opts = {}) {
    const span = globalThis.WaffleDiagnostics?.performance?.begin("schematic", "build");
    return span ? span.run(compileInstances, project, opts) : compileInstances(project, opts);
  }
  function compileInstances(project, opts = {}) {
    const defs = defsOf(project, opts.defs), scope = opts.scope || scopeSetting(project), effective = effectiveScope(project, scope);
    const {instances: insts, roots, issues: structureIssues} = opts.structure || instances(project);
    const issues = [...structureIssues], locals = new Map();
    const L = doc => { if (!locals.has(doc.id)) locals.set(doc.id, opts.local ? opts.local(doc, () => local(doc, defs)) : local(doc, defs)); return locals.get(doc.id); };
    const {make, root, join: J} = dsu();
    const keys = new Map(insts.map(inst => [inst, L(inst.doc).nets.map(g => make(inst.id + "#" + g.index))])), key = (inst, index) => keys.get(inst)[index];
    const named = (inst, name) => { const g = L(inst.doc).netNamed.get(name); return g === undefined ? make("V:" + inst.id + ":" + name) : key(inst, g); };
    const global = effective === "global", flat = effective === "flat", strictHier = effective === "strict-hierarchical", hier = effective === "hierarchical" || strictHier;
    const sheetKey = (inst, name) => "H:" + inst.id + ":" + name;
    const portKeys = (inst, name, own = name) => [...(global || flat ? ["R:" + name] : []), ...(global || hier ? [sheetKey(inst, own)] : [])];
    // A KiCad sheet pin's bus meets only the hierarchical label with its whole name, not one with a member's name.
    const busMember = (inst, bus, m) => kicadNets(inst.doc) ? JSON.stringify([bus, m]) : m;
    const offKey = (inst, name) => hier ? "O:" + (inst.parent?.id || "") + ":" + name : "O:" + name;
    const kicadWide = new Map();
    const wide = (inst, k, name) => {
      if (!kicadNets(inst.doc)) return J(k, "P:" + name);
      if (!kicadWide.has(k)) kicadWide.set(k, {inst, names: [], open: false});
      kicadWide.get(k).names.push(name);
    };
    const childInstances = new Map();
    for (const inst of insts) if (inst.parent) pushMap(childInstances, inst.parent.id + "|" + inst.symbol.id, inst);
    const children = (inst, symbol) => childInstances.get(inst.id + "|" + symbol.id) || [];

    const docHarness = new Map(), harnessFallbackNames = new Map(), busLinks = [];
    for (const inst of insts) { const h = L(inst.doc).harnessNets; if (h?.length && !docHarness.has(inst.doc.id)) docHarness.set(inst.doc.id, h); }
    const harnessCtx = docHarness.size && SH()
      ? {make, J, key, named, portKeys, offKey, flat, children, repeatEntry, harnessFallbackNames, busLinks, issues, reportedMismatch: new Set(),
        harnessMembers: SH().linkedMembers(insts, inst => L(inst.doc).harnessNets || [], {portKeys, offKey, flat, children, repeatEntry}, SH().typeMembers(project, docHarness))}
      : null;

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
      for (const b of loc.buses) {
        if (b.type === "entry") {
          const rep = repeatEntry(b.name), keys = rep ? [] : b.members.map(m => named(inst, m));
          if (!flat) for (const c of children(inst, b.symbol)) {
            if (rep) { const k = named(inst, rep + (c.channel ? c.channel.number : "")); keys.push(k); J(k, sheetKey(c, rep)); }
            else members(b.name).forEach((m, i) => J(keys[i], sheetKey(c, busMember(c, b.name, m))));
          }
          busLinks.push({inst, item: b.symbol, entry: b.entry, keys});
        } else {
          const keys = members(b.name).map(m => {
            const k = named(inst, m);
            if (b.type === "port") for (const p of portKeys(inst, m, busMember(inst, b.name, m))) J(k, p);
            else if (projectWide(inst.doc, b.type, effective)) wide(inst, k, m);
            else if (b.type === "offsheet") J(k, offKey(inst, m));
            return k;
          });
          busLinks.push({inst, item: b.item, keys});
        }
      }
      if (loc.harnessNets?.length) SH()?.linkHierarchy?.(inst, loc, harnessCtx);
      for (const [x, y] of loc.aliases) J(named(inst, x), named(inst, y));
    }

    const overruled = joinKicadWide(kicadWide, {root, J}), isOverruled = (inst, k, type) => overruled.has(k) && projectWide(inst.doc, type, effective);
    const groups = new Map(), list = [], RANK = {power: 0, label: 1, port: 2, offsheet: 3};
    for (const inst of insts) for (const g of L(inst.doc).nets) {
      const r = root(key(inst, g.index));
      let n = groups.get(r);
      if (!n) { n = {key: r, parts: [], pins: [], candidates: [], wires: 0, conflict: false, local: []}; groups.set(r, n); list.push(n); }
      n.local.push({inst, net: g});
      for (const c of g.pins) n.pins.push({doc: inst.doc, instance: inst.id, part: c.i, pin: c.pin, ref: inst.designator ? inst.designator(c.i) : c.i.ref + inst.suffix, order: [inst.order, c.order]});
      for (const s of g.sources) {
        const c = {name: s.name, rank: RANK[s.type], depth: inst.depth, order: [inst.order, s.order], inst, type: s.type, overruled: isOverruled(inst, key(inst, g.index), s.type)};
        if (s.type === "label" && s.item.kind === "netlabel" && s.item.autoName) { c.autoName = s.item.autoName; n.hasAutoName = true; }
        n.candidates.push(c);
      }
      n.wires += g.wires.length;
      if (g.names.length > 1) n.conflict = true;
      if (g.entries.length) n.hierarchical = true;
    }
    // A bus names its members before the wires' own labels do (kicadOrder).
    for (const {inst, item, entry, keys} of busLinks) if (kicadNets(inst.doc) && !entry && isBus(item.text)) members(item.text).forEach((name, i) =>
      groups.get(root(keys[i]))?.candidates.push({name, rank: RANK[sourceType(item)] / 10, depth: inst.depth, order: [inst.order, 0], inst, type: sourceType(item), overruled: isOverruled(inst, keys[i], sourceType(item))}));
    for (const [hk, info] of harnessFallbackNames) {
      const n = groups.get(root(hk));
      if (n) { n.hierarchical = true; n.candidates.push({name: info.name, rank: 4, depth: info.depth, order: [info.order, 0], inst: info.inst, type: "harness"}); }
    }
    const cmp = (a, b) => a.rank - b.rank || a.depth - b.depth || a.order[0] - b.order[0] || a.order[1] - b.order[1];
    const used = new Map(), nets = [];
    for (const n of list) {
      if (n.pins.length < 2 && !n.wires && !n.candidates.length && !n.hierarchical) continue;
      n.candidates.sort(n.candidates.every(c => kicadNets(c.inst.doc)) ? kicadOrder : cmp);
      const hint = n.hasAutoName ? autoNameOf(n) : null, best = hint?.best || n.candidates[0];
      let name;
      if (hint?.name) name = hint.name;
      else if (best) {
        name = best.name + (!projectWide(best.inst.doc, best.type, effective) && best.inst.suffix && (!global || best.type === "label" && best.inst.channelScope) ? best.inst.suffix : "");
      } else {
        const first = n.pins.slice().sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1])[0];
        name = first ? A.autoNetName(first.doc, n.pins.map(p => [p.ref, p.pin.number])) || "Net-" + first.ref + "-" + first.pin.number : "Net-" + (nets.length + 1);
      }
      n.sourceName = name;
      if (used.has(name)) {
        const inst = best?.inst || n.local[0].inst;
        let alt = name + "_" + (inst.label || inst.doc.name).replace(/\s+/g, "_"), k = 2;
        while (used.has(alt)) alt = name + "_" + k++;
        n.duplicate = name; name = alt;
      }
      used.set(name, n); n.name = name;
      n.names = [...new Set(n.candidates.filter(c => c.type !== "harness").map(c => c.name))];
      n.global = n.candidates.some(c => c.type !== "label" && !(strictHier && c.type === "power")) || !!n.hierarchical;
      nets.push(n);
    }

    const byDoc = new Map(), byInstance = new Map();
    for (const inst of insts) {
      const byPin = new Map(), byWire = new Map(), byTag = new Map(), loc = L(inst.doc);
      const names = loc.nets.map(g => groups.get(root(key(inst, g.index))).name);
      for (const g of loc.nets) {
        const name = names[g.index];
        if (!name) continue;
        for (const c of g.pins) byPin.set(c.i.id + "/" + c.pin.number, name);
        for (const w of g.wires) byWire.set(w.id, name);
      }
      // byTag: as Waffle.connectivity's, the net each net tag and junction is on.
      for (const i of inst.doc.items) if (i.kind === "junction" || A.isNetTag(i)) {const name = names[loc.netOfKey(A.pointKey([i.x, i.y]))]; if (name) byTag.set(i.id, name);}
      const m = {instance: inst, byPin, byWire, byTag};
      byInstance.set(inst.id, m);
      if (!byDoc.has(inst.doc.id)) byDoc.set(inst.doc.id, m);
    }

    if (hier) entryIssues(insts, {L, children, issues});
    for (const link of busLinks) link.keys = [...new Set(link.keys.map(root))];
    return {scope, effective, instances: insts, roots, nets, busLinks, byDoc, byInstance, issues, netOf: pinLookup(byDoc, byInstance)};
  }

  function publish(project, result) {
    const host = globalThis.WaffleNavHost;
    if (host?.project?.() === project && !host.drag?.()?.before && result.scope === scopeSetting(project)) {
      const rev = host.revision?.(), last = published.get(project);
      if (last?.result !== result || last.rev !== rev) published.set(project, {result, rev});
    }
    return result;
  }
  const peek = (project, revision) => { const last = published.get(project); return last && last.rev === revision ? last.result : null; };
  const invalidatePublished = project => published.delete(project);

  function compileCached(project, opts = {}) {
    const defs = defsOf(project, opts.defs), scope = opts.scope || scopeSetting(project), docs = sheetsOf(project);
    const entries = new Map(docs.map(d => [d, A.sheetEntry(project, d, defs, opts.host)]));
    const certified = docs.length && docs.every(d => entries.get(d));
    const channels = globalThis.WaffleMultichannel, tree = hierVer(project), naming = mcNaming(project);
    const owner = entries.get(docs[0])?.projectCache, last = owner?.compiled;
    if (certified && last?.scope === scope && last.channels === channels && last.tree === tree && last.naming === naming &&
        last.entries.length === docs.length && docs.every((d, k) => entries.get(d) === last.entries[k]))
      return opts.publish === false ? last.result : publish(project, last.result);
    const result = compile(project, {defs, scope, local: (doc, build) => { const e = entries.get(doc); return e ? (e.local ??= build()) : build(); }, structure: instancesCached(project)});
    if (certified) {
      owner.compiled = {scope, channels, tree, naming, entries: [...entries.values()], result};
      return opts.publish === false ? result : publish(project, result);
    }
    return opts.publish !== false && opts.editorRevision != null && opts.editorRevision === globalThis.WaffleNavHost?.revision?.() ? publish(project, result) : result;
  }

  function parentOf(project, docId) {
    for (const d of sheetsOf(project)) for (const s of symbolsOf(d)) if (s.sheet === docId && d.id !== docId) return {doc: d, symbol: s};
    return null;
  }
  // A sheet's nets by their compiled names: instanceId's (the instance a view shows, WaffleNavCommon.paletteInstance),
  // or the sheet's own on a sheet placed once. A sheet placed more than once, with no instance, reads its sheet-local
  // nets: one channel's names would be wrong on every other. host: the editor, so its uncommitted drag is never cached.
  const placements = new WeakMap();
  // With no project (a sheet read on its own) there is nothing to compile.
  function sheetNets(project, doc, defs, host, instanceId) {
    if (!project) return A.sheetNets(project, doc, defs, host);
    const c = compileCached(project, {defs, host}), inst = instanceId && c.byInstance.get(instanceId);
    if (inst?.instance.doc.id === doc.id) return inst;
    let counts = placements.get(c);
    if (!counts) { placements.set(c, counts = new Map()); for (const i of c.instances) counts.set(i.doc.id, (counts.get(i.doc.id) || 0) + 1); }
    return counts.get(doc.id) === 1 && c.byDoc.get(doc.id) || A.sheetNets(project, doc, defs, host);
  }
  // ------------------------------------------------------------------ channel designators
  // A part on a repeated sheet is placed once per channel: R1 is R1_CH1 and R1_CH2 on the board
  // (WaffleMultichannel's designator, else the channel suffix; KiCad's instanceRefs). Cross-probe,
  // split follow and the cross checks match board and schematic parts with these.
  const upper = s => String(s || "").trim().toUpperCase();
  const cleanRef = ref => {const r = upper(ref); return r && !/[?*]/.test(r) ? r : "";};
  function projectChannels(project) {
    const M = globalThis.WaffleMultichannel;
    let insts = [], known = false;
    if (project) {
      insts = instancesCached(project).instances;
      known = !!M || insts.some(i => i.suffix);
    }
    const byDoc = new Map(), suffixes = new Set();
    for (const inst of insts) {
      if (!inst.suffix || !inst.doc?.id) continue;
      suffixes.add(upper(inst.suffix));
      let list = byDoc.get(inst.doc.id);
      if (!list) byDoc.set(inst.doc.id, list = []);
      list.push(inst);
    }
    for (const d of project?.documents || []) {
      if (d.kind !== "pcb") continue;
      for (const r of d.rooms || []) if (r.channel && r.name) suffixes.add("_" + upper(r.name));
    }
    // roomFallback: no repeated sheet, but the board's channel rooms (or _CHn designators) may carry the suffix.
    return {byDoc, known, roomFallback:!byDoc.size && (!known || suffixes.size > 0), suffixes:[...suffixes].sort((a, b) => b.length - a.length)};
  }
  function docSuffixes(channels, docId) {
    const insts = channels.byDoc.get(docId);
    if (!insts?.length) return [];
    return [...new Set(insts.map(i => upper(i.suffix)).filter(Boolean))].sort((a, b) => b.length - a.length);
  }
  function stripChannelSuffix(ref, suffixes) {
    if (!ref) return "";
    if (suffixes?.length) {
      for (const s of suffixes) if (ref.length > s.length && ref.endsWith(s)) return ref.slice(0, -s.length);
      return ref;
    }
    const m = /^(.*?)((?:_CH\d+)+)$/i.exec(ref);
    return m && m[1] ? m[1] : ref;
  }
  // The designator one sheet instance gives a part.
  const instanceRef = (inst, part) => cleanRef(inst.designator ? inst.designator(part) : cleanRef(part.ref) + inst.suffix);
  function channelRefsFor(channels, doc, part, preferredInstanceId) {
    if (!cleanRef(part?.ref)) return [];
    const insts = channels.byDoc.get(doc.id);
    if (!insts?.length) return [];
    const ordered = preferredInstanceId
      ? [...insts.filter(i => i.id === preferredInstanceId), ...insts.filter(i => i.id !== preferredInstanceId)]
      : insts;
    const out = new Set();
    for (const inst of ordered) {const r = instanceRef(inst, part); if (r) out.add(r);}
    if (part?.instanceRefs) {
      if (preferredInstanceId && part.instanceRefs[preferredInstanceId]) {const r = cleanRef(part.instanceRefs[preferredInstanceId]); if (r) out.add(r);}
      for (const v of Object.values(part.instanceRefs)) {const r = cleanRef(v); if (r) out.add(r);}
    }
    return [...out];
  }
  // The sheet instance whose channel designator for part is boardRef, or null.
  function channelInstance(channels, doc, part, boardRef) {
    const b = cleanRef(boardRef);
    return b && channels.byDoc.get(doc.id)?.find(inst => cleanRef(part.instanceRefs?.[inst.id]) === b || instanceRef(inst, part) === b) || null;
  }
  // The board designators schematic part `part` on `sheet` may carry, best first: on a repeated sheet its
  // channel designators (preferred instance first), its own plus a channel suffix of the sheet, then its
  // plain designator; on any other sheet its own designator.
  function boardRefs(channels, sheet, part, preferredInstanceId) {
    const ref = cleanRef(part?.ref);
    if (!ref) return [];
    if (!channels.byDoc.has(sheet.id)) return [ref];
    return [...new Set([...channelRefsFor(channels, sheet, part, preferredInstanceId), ...docSuffixes(channels, sheet.id).map(s => ref + s), ref])];
  }
  // How well a board designator names schematic part `part` on `sheet`, lower is better, -1 for no match:
  // 0 its own designator on a sheet placed once, 1 + i the i-th of boardRefs on a repeated sheet, and with no
  // repeated sheet (channels.roomFallback) 1 for its own designator plus a channel room's suffix.
  function boardMatch(channels, sheet, part, preferredInstanceId) {
    const ref = cleanRef(part?.ref), repeated = channels.byDoc.has(sheet.id), refs = repeated ? boardRefs(channels, sheet, part, preferredInstanceId) : [];
    return boardRef => {
      const b = cleanRef(boardRef);
      if (!ref || !b) return -1;
      if (repeated) {const i = refs.indexOf(b); return i < 0 ? -1 : 1 + i;}
      return b === ref ? 0 : channels.roomFallback && stripChannelSuffix(b, channels.suffixes) === ref ? 1 : -1;
    };
  }
  // The IDs of the given sheets and every sheet below them in the hierarchy.
  function subtree(project, ids) {
    const out = new Set(ids);
    // Instances list each parent before its children.
    for (const inst of instancesCached(project).instances) if (inst.parent && out.has(inst.parent.doc.id)) out.add(inst.doc.id);
    return out;
  }
  function tree(project, insts = instancesCached(project).instances) {
    const seen = new Map(), out = [];
    for (const inst of insts) {
      const existing = seen.get(inst.doc.id);
      if (existing) { if (inst.channel) existing.channels++; continue; }
      const row = {doc: inst.doc, depth: inst.depth, channels: inst.channel ? 1 : 0, symbol: inst.symbol};
      seen.set(inst.doc.id, row); out.push(row);
    }
    return out;
  }
  return {SCOPES, dsu, joinSegments, local, instances, instancesCached, cleanRef, projectChannels, docSuffixes, stripChannelSuffix, channelRefsFor, channelInstance, boardRefs, boardMatch, effectiveScope, foregroundSchematic, canRefreshAfterFrame, scopeRule, withScope, scopeSetting, sourceAutomatic, compile, compileCached, publish, peek, invalidatePublished, parentOf, subtree, sheetNets, tree, sourceType, projectWide};
})();
