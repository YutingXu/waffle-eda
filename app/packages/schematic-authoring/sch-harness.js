"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Altium-style schematic signal harnesses: harnessconnector & signalharness + cross-sheet hierarchy linking.
globalThis.WaffleSchHarness = (() => {
  const A = () => globalThis.Waffle;
  const SO = () => globalThis.WaffleSchObjects;
  const H = () => globalThis.WaffleHierarchy;
  const SIDES = ["left", "right", "top", "bottom"];
  const OPPOSITE = {left: "right", right: "left", top: "bottom", bottom: "top"};
  const GRID = 2.54, SIZE = 2.032;
  const INK = {stroke: "#10589c", core: "#62aee8", fill: "#e6f2fc", portFill: "#d4ebff", entry: "#10589c", text: "#0b3d6e", select: "#00a000"};
  const PRESETS = {SPI: ["SCK", "MOSI", "MISO", "CS"], I2C: ["SCL", "SDA"], UART: ["TX", "RX", "RTS", "CTS"], USB: ["DP", "DM", "VBUS", "GND"], SWD: ["SWDIO", "SWCLK", "NRST"], CAN: ["CANH", "CANL"]};

  const num = v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 1e8;
  const str = v => typeof v === "string";
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const r6 = v => Math.round(v * 1e6) / 1e6;
  const textWidth = (text, size = SIZE) => SO().textWidth(text, size);
  const cleanType = t => String(t || "").trim();
  const oppositeSide = s => OPPOSITE[s] || "left";
  const pointOnSide = (c, side, offset) => SO().entryPoint(c, {side, offset}).map(r6);
  const pinSide = c => SIDES.includes(c?.side) ? c.side : "right";
  const entryAngle = side => SO().entryAngle(side);

  function pinOffset(c) {
    const side = pinSide(c), span = side === "left" || side === "right" ? c.h : c.w;
    return num(c?.offset) ? Math.max(0, Math.min(span, c.offset)) : r6(Math.max(GRID, Math.round(span / 2 / GRID) * GRID));
  }
  const pinPoint = c => pointOnSide(c, pinSide(c), pinOffset(c));
  const entryPoint = (c, e) => pointOnSide(c, e.side || oppositeSide(pinSide(c)), e.offset);

  function hotspots(i) {
    if (i.kind === "signalharness") return (i.points || []).map(p => p.slice());
    return i.kind === "harnessconnector" ? [pinPoint(i), ...(i.entries || []).map(e => entryPoint(i, e))] : [];
  }
  const netSources = i => i.kind === "harnessconnector" ? (i.entries || []).map(e => [entryPoint(i, e), "", e.id]) : [];
  function box(i) {
    if (i.kind === "signalharness") {
      const b = A().bounds(i.points), r = (i.width || 0.85) / 2 + 0.25;
      return [b[0] - r, b[1] - r, b[2] + r, b[3] + r];
    }
    return [i.x, i.y - SIZE * 1.35, Math.max(i.x + i.w, i.x + textWidth(i.harnessType || "Harness") + 1), i.y + i.h];
  }
  function hit(i, p, tol) {
    if (i.kind === "signalharness") {
      let d = Infinity;
      for (let n = 1; n < i.points.length; n++) d = Math.min(d, A().nearSegment(p, i.points[n - 1], i.points[n]));
      return d - (i.width || 0.85) / 2;
    }
    if (hotspots(i).some(q => Math.hypot(p[0] - q[0], p[1] - q[1]) <= tol)) return 0;
    const b = box(i);
    return Math.hypot(Math.max(b[0] - p[0], p[0] - b[2], 0), Math.max(b[1] - p[1], p[1] - b[3], 0));
  }
  const edgeAt = (c, p, grid = GRID) => { const e = SO().edgeAt(c, p, grid); return {...e, offset: r6(e.offset)}; };
  function minSize(c, grid = GRID) {
    const n = side => (c.entries || []).filter(e => e.side === side).length;
    return [Math.max(grid * 3, (Math.max(n("top"), n("bottom")) + 1) * grid), Math.max(grid * 2, (Math.max(n("left"), n("right")) + 1) * grid)];
  }
  function reflow(c, grid = GRID) {
    const ps = pinSide(c), span = ps === "left" || ps === "right" ? c.h : c.w;
    if (num(c.offset)) c.offset = r6(Math.min(span - grid, Math.max(grid, Math.round(c.offset / grid) * grid)));
    return SO().reflow(c, grid);
  }
  function fitConnector(c, o = {}) {
    const side = k => (c.entries || []).filter(e => k.includes(e.side));
    const rows = Math.max(0, ...side(["left", "right"]).map(e => e.offset));
    const cols = Math.max(0, ...side(["top", "bottom"]).map(e => e.offset));
    const wide = k => Math.max(0, ...side([k]).map(e => textWidth(e.name, SIZE * 0.85) + 3.2));
    const h = Math.max(GRID * 3, rows + GRID);
    const w = Math.max(GRID * 4, Math.ceil((Math.max(wide("left") + wide("right"), Math.max(wide("left"), wide("right")) + 2.5, textWidth(c.harnessType || "", SIZE) + 2) + 2) / GRID) * GRID, cols + GRID);
    c.h = r6(o.snug && c.entries?.length ? h : Math.max(c.h || 0, h));
    c.w = r6(o.snug && c.entries?.length ? w : Math.max(c.w || 0, w));
    c.offset = pinOffset({...c, offset: null});
    return c;
  }

  function make(kind, at, o = {}) {
    const base = {id: A().id(), kind};
    if (kind === "signalharness") return {...base, points: (o.points || []).map(p => p.slice()), ...(o.width ? {width: o.width} : {})};
    if (kind !== "harnessconnector") throw Error("Unknown harness object " + kind);
    const side = SIDES.includes(o.side) ? o.side : "right", entrySide = oppositeSide(side);
    const entries = (Array.isArray(o.entries) ? o.entries : []).map((e, idx) => typeof e === "string"
      ? {id: A().id(), name: e, side: entrySide, offset: r6((idx + 1) * GRID)}
      : {id: e.id || A().id(), name: String(e.name || ""), side: SIDES.includes(e.side) ? e.side : entrySide, offset: num(e.offset) ? e.offset : r6((idx + 1) * GRID), ...(cleanType(e.harnessType) ? {harnessType: cleanType(e.harnessType)} : {})});
    const c = {...base, x: at[0], y: at[1], w: o.w || GRID * 5, h: o.h || Math.max(GRID * 3, (entries.length + 1) * GRID),
      harnessType: cleanType(o.harnessType) || "HARNESS", side, offset: num(o.offset) ? o.offset : GRID * 2, entries};
    if (!o.w || !o.h) fitConnector(c, {snug: entries.length > 0});
    return c;
  }

  function validateItem(i, invalid, lenient) {
    const one = (v, ok) => ok || lenient && str(v) && v.length <= 64;
    if (i.kind === "signalharness") {
      if (!Array.isArray(i.points) || i.points.length < 2 || !i.points.every(p => Array.isArray(p) && p.length === 2 && p.every(num))) invalid();
      if (i.width != null && (!num(i.width) || i.width <= 0)) invalid();
    } else if (i.kind === "harnessconnector") {
      if (!num(i.x) || !num(i.y) || !num(i.w) || i.w <= 0 || !num(i.h) || i.h <= 0 || !str(i.harnessType) || i.harnessType.length > 128) invalid();
      if ((i.side != null && !one(i.side, SIDES.includes(i.side))) || (i.offset != null && !num(i.offset)) || !Array.isArray(i.entries)) invalid();
      for (const e of i.entries) {
        if (!plain(e) || !str(e.id) || !str(e.name) || !one(e.side, SIDES.includes(e.side)) || !num(e.offset)) invalid();
        if (e.harnessType != null && (!str(e.harnessType) || e.harnessType.length > 128)) invalid();
      }
    }
  }

  // ------------------------------------------------------------------ connectivity networks
  function expandEntry(name) {
    const so = SO();
    if (so?.isBus?.(name)) return so.busMembers(name);
    const s = String(name || "").trim();
    return s ? [s] : [];
  }
  function makeDsu() {
    if (H()?.dsu) return H().dsu();
    const parent = new Map();
    const make = k => { if (!parent.has(k)) parent.set(k, k); return k; };
    const root = k => { let r = make(k); while (parent.get(r) !== r) r = parent.get(r); while (k !== r) { const n = parent.get(k); parent.set(k, r); k = n; } return r; };
    return {parent, make, root, join: (x, y) => { const rx = root(x), ry = root(y); if (rx !== ry) parent.set(ry, rx); }};
  }
  // Tells whether a point is on one of the signal harnesses, or at the harness point of a connector.
  function touching(harnesses, connectors) {
    if (!harnesses.length && !connectors.length) return () => false;
    const a = A(), keys = new Set([...harnesses.flatMap(h => h.points), ...connectors.map(pinPoint)].map(a.pointKey));
    const slack = (x, y) => Math.max(1e-9, (Math.abs(x) + Math.abs(y)) * 1e-12);
    const segs = [];
    for (const h of harnesses) {
      for (let n = 1; n < h.points.length; n++) {
        const p0 = h.points[n - 1], p1 = h.points[n];
        const m = 1e-4 + slack(Math.max(Math.abs(p0[0]), Math.abs(p1[0])), Math.max(Math.abs(p0[1]), Math.abs(p1[1])));
        segs.push({a: p0, b: p1, box: [Math.min(p0[0], p1[0]) - m, Math.min(p0[1], p1[1]) - m, Math.max(p0[0], p1[0]) + m, Math.max(p0[1], p1[1]) + m]});
      }
    }
    const segIndex = segs.length > 8 && globalThis.WaffleSpatial?.create ? WaffleSpatial.create(segs, s => s.box, 25.4) : null;
    return p => {
      if (keys.has(a.pointKey(p))) return true;
      if (!segs.length) return false;
      const s = slack(p[0], p[1]);
      const cands = segIndex ? segIndex.query([p[0] - s, p[1] - s, p[0] + s, p[1] + s]) : segs;
      for (const seg of cands) if (a.nearSegment(p, seg.a, seg.b) < 1e-4) return true;
      return false;
    };
  }
  function harnessNetworks(doc, {masked} = {}) {
    const a = A(), so = SO();
    if (!doc?.items?.length) return [];
    const harnesses = [], connectors = [], ports = [], sheetEntries = [], untyped = [];
    for (const i of doc.items) {
      if (masked?.has(i.id)) continue;
      if (i.kind === "signalharness" && i.points?.length > 1) harnesses.push(i);
      else if (i.kind === "harnessconnector") connectors.push(i);
      else if (so.isPort(i) || i.kind === "offsheet" || a.isOffsheet?.(i)) (cleanType(i.harnessType) ? ports : untyped).push(i);
      else if (i.kind === "sheetsymbol") for (const e of i.entries || []) (cleanType(e.harnessType) ? sheetEntries : untyped).push({symbol: i, entry: e});
    }
    if (!harnesses.length && !connectors.length && !ports.length && !sheetEntries.length) return [];

    const {parent, make, root, join} = makeDsu(), coords = new Map();
    const node = p => { const k = a.pointKey(p); if (!parent.has(k)) { make(k); coords.set(k, p); } return k; };
    const portAt = p => [p.x, p.y], sheetAt = ({symbol, entry}) => so?.entryPoint ? so.entryPoint(symbol, entry) : [symbol.x, symbol.y + entry.offset];
    // A port, sheet entry or connector entry without a harness type of its own is still a harness one where a
    // signal harness (or a connector's own point) meets it: the harness there gives the type, as in Altium.
    const onHarness = touching(harnesses, connectors);
    for (const u of untyped) if (onHarness(u.symbol ? sheetAt(u) : portAt(u))) (u.symbol ? sheetEntries : ports).push(u);
    const nested = (c, e) => !!cleanType(e.harnessType) || onHarness(entryPoint(c, e));
    const hKeys = harnesses.map(h => { const keys = h.points.map(node); for (let n = 1; n < keys.length; n++) join(keys[0], keys[n]); return [h, keys[0]]; });
    const cNodes = connectors.map(c => ({item: c, pinAt: pinPoint(c), key: node(pinPoint(c))}));
    const pNodes = ports.map(p => ({item: p, type: (p.kind === "offsheet" || a.isOffsheet?.(p)) ? "offsheet" : "port", name: p.text, harnessType: cleanType(p.harnessType), key: node(portAt(p))}));
    const sNodes = sheetEntries.map(({symbol, entry}) => ({symbol, entry, name: entry.name, harnessType: cleanType(entry.harnessType), key: node(sheetAt({symbol, entry}))}));
    const nestedSet = new Set();
    const nestedEntries = [];
    for (const c of connectors) for (const e of c.entries || []) if (nested(c, e)) {
      nestedSet.add(e);
      nestedEntries.push({connector: c, entry: e, at: entryPoint(c, e), key: node(entryPoint(c, e))});
    }

    if (H()?.joinSegments) H().joinSegments(coords, hKeys, 1e-4, join);
    else for (const [h, hk] of hKeys) for (let n = 1; n < h.points.length; n++) for (const [k, pt] of coords) if (a.nearSegment(pt, h.points[n - 1], h.points[n]) < 1e-4) join(hk, k);

    const groups = new Map(), list = [];
    const groupOf = k => {
      const r = root(k);
      let g = groups.get(r);
      if (!g) { g = {id: "HN" + list.length, root: r, harnesses: [], connectors: [], ports: [], sheetEntries: [], nestedSources: [], nestedLinks: [], types: [], type: "", mismatch: false, members: []}; groups.set(r, g); list.push(g); }
      return g;
    };
    for (const [h, k] of hKeys) groupOf(k).harnesses.push(h);
    for (const c of cNodes) groupOf(c.key).connectors.push(c);
    for (const p of pNodes) groupOf(p.key).ports.push(p);
    for (const s of sNodes) groupOf(s.key).sheetEntries.push(s);
    for (const ne of nestedEntries) groupOf(ne.key).nestedSources.push(ne);

    for (const g of list) {
      g.types = [...new Set([...g.connectors.map(c => cleanType(c.item.harnessType)), ...g.ports.map(p => p.harnessType), ...g.sheetEntries.map(s => s.harnessType), ...g.nestedSources.map(ne => cleanType(ne.entry.harnessType))].filter(Boolean))];
      g.type = g.types[0] || ""; g.mismatch = g.types.length > 1;
      for (const n of [...g.ports, ...g.sheetEntries]) n.harnessType ||= g.type;
    }

    const netByRoot = new Map(list.map(g => [g.root, g]));
    const gEntries = new Map(list.map(g => [g, g.connectors.flatMap(({item: c}) => (c.entries || []).map(e => {
      const at = entryPoint(c, e), subType = cleanType(e.harnessType), subNet = nestedSet.has(e) ? netByRoot.get(root(node(at))) : null;
      return {c, e, at, subType, subNet: subNet && subNet !== g ? subNet : null};
    }))]));
    for (let pass = 0; pass < 8; pass++) {
      let changed = false;
      for (const g of list) {
        const set = new Set(g.members);
        for (const {e, subNet} of gEntries.get(g)) for (const m of subNet ? subNet.members.map(n => e.name + "." + n) : expandEntry(e.name))
          if (!set.has(m)) { set.add(m); changed = true; }
        g.members = [...set];
      }
      if (!changed) break;
    }
    for (const g of list) {
      g.bindings = [];
      for (const {c, e, at, subType, subNet} of gEntries.get(g)) {
        if (subNet) {
          if (subNet.members.length) for (const m of subNet.members) g.bindings.push({connector: c, entry: e, member: e.name + "." + m, subMember: m, subNetId: subNet.id, at});
          g.nestedLinks.push({connector: c, entry: e, prefix: e.name, subNetId: subNet.id, subType, at});
          continue;
        }
        const bus = !!so.isBus(e.name);
        for (const m of expandEntry(e.name)) g.bindings.push({connector: c, entry: e, member: m, at, ...(bus ? {bus: true} : {})});
      }
    }
    return list;
  }

  function bindLocal(harnessNets, {node, parent, join, labelRoots, includeSub = true, includeBus = true} = {}) {
    const hRoots = new Map(), busBindings = [];
    if (!harnessNets?.length) return {hRoots, busBindings, joinBus() {}};
    const hKey = (netId, m) => netId + "\0" + m;
    const synthRoot = k => {
      if (!hRoots.has(k)) hRoots.set(k, "H:" + k);
      const r = hRoots.get(k);
      if (!parent.has(r)) parent.set(r, r);
      return r;
    };
    for (const hn of harnessNets) for (const b of hn.bindings) {
      if (b.subNetId) { if (includeSub && b.subMember) join(synthRoot(hKey(hn.id, b.member)), synthRoot(hKey(b.subNetId, b.subMember))); continue; }
      if (b.bus) { if (includeBus) busBindings.push([synthRoot(hKey(hn.id, b.member)), b.member]); continue; }
      const ptKey = node(b.at), mk = hKey(hn.id, b.member);
      if (hRoots.has(mk)) join(ptKey, hRoots.get(mk)); else hRoots.set(mk, ptKey);
    }
    const joinBus = roots => { if (roots) for (const [hk, member] of busBindings) if (roots.has(member)) join(hk, roots.get(member)); };
    if (labelRoots) joinBus(labelRoots);
    return {hRoots, busBindings, joinBus};
  }

  function typeMembers(project, docNetworks) {
    const byType = new Map();
    const add = (t, m) => {
      if (!t || !m) return false;
      const k = t.toUpperCase();
      let set = byType.get(k);
      if (!set) byType.set(k, set = new Set());
      if (set.has(m)) return false;
      set.add(m); return true;
    };
    for (const nets of docNetworks.values()) for (const g of nets) for (const t of g.types) for (const m of g.members) add(t, m);
    if (plain(project?.harnessTypes)) for (const [t, list] of Object.entries(project.harnessTypes)) if (Array.isArray(list)) for (const m of list) add(t, String(m));
    for (let pass = 0; pass < 8; pass++) {
      let changed = false;
      for (const nets of docNetworks.values()) for (const g of nets) if (g.nestedLinks?.length && g.types.length)
        for (const nl of g.nestedLinks) for (const m of byType.get(nl.subType.toUpperCase()) || []) for (const t of g.types) if (add(t, nl.prefix + "." + m)) changed = true;
      if (!changed) break;
    }
    return byType;
  }

  // The members of every harness network, with those of the networks its ports, sheet entries and off-sheet
  // connectors lead to: they are linked by name, whatever harness type each end is given.
  function linkedMembers(insts, netsOf, {portKeys, offKey, flat, children, repeatEntry}, byType) {
    const {root, join} = makeDsu(), id = (inst, hnId) => "G:" + inst.id + ":" + hnId, sets = new Map(), all = [];
    for (const inst of insts) for (const hn of netsOf(inst)) {
      const g = id(inst, hn.id);
      root(g); all.push([inst, hn]);
      for (const p of hn.ports) for (const k of p.type === "port" ? portKeys(inst, p.name) : [offKey(inst, p.name)]) join(k, g);
      if (!flat) for (const se of hn.sheetEntries) if (!repeatEntry(se.name)) for (const c of children(inst, se.symbol)) join("H:" + c.id + ":" + se.name, g);
    }
    const of = (inst, hnId) => { const r = root(id(inst, hnId)); if (!sets.has(r)) sets.set(r, new Set()); return sets.get(r); };
    of.port = (inst, name) => sets.get(root("H:" + inst.id + ":" + name)) || new Set();
    for (const [inst, hn] of all) for (const m of [...hn.members, ...hn.types.flatMap(t => [...byType.get(t.toUpperCase()) || []])]) of(inst, hn.id).add(m);
    for (let pass = 0, changed = true; pass < 8 && changed; pass++) {
      changed = false;
      for (const [inst, hn] of all) {
        const set = of(inst, hn.id);
        for (const {prefix, subNetId} of hn.nestedLinks) {
          for (const m of [...of(inst, subNetId)]) if (!set.has(prefix + "." + m)) { set.add(prefix + "." + m); changed = true; }
        }
        if (!flat && (hn.ports.length || hn.nestedSources.length || hn.sheetEntries.some(e => !repeatEntry(e.name)))) {
          for (const se of hn.sheetEntries) {
            const base = repeatEntry(se.name);
            if (!base) continue;
            for (const c of children(inst, se.symbol)) {
              const chNum = c.channel ? c.channel.number : "";
              if (chNum === "") continue;
              for (const m of [...of.port(c, base)]) {
                if (set.has(m + chNum)) continue;
                const full = base + chNum + "." + m;
                if (!set.has(full)) { set.add(full); changed = true; }
              }
            }
          }
        }
      }
    }
    return of;
  }

  function linkHierarchy(inst, loc, ctx) {
    const {make, J, key, named, portKeys, offKey, flat, children, repeatEntry, harnessMembers, harnessFallbackNames, busLinks, issues, reportedMismatch} = ctx;
    const hmKey = (hnId, m) => make("HN:" + inst.id + ":" + hnId + ":" + m);
    const addFallback = (k, name) => { if (!harnessFallbackNames.has(k)) harnessFallbackNames.set(k, {name, depth: inst.depth, inst, order: inst.order}); };
    for (const hn of loc.harnessNets) {
      const mKey = inst.doc.id + ":" + hn.id;
      if (hn.mismatch && !inst.channel?.index && !reportedMismatch.has(mKey)) {
        reportedMismatch.add(mKey);
        const item = hn.harnesses[0] || hn.connectors[0]?.item || hn.ports[0]?.item || hn.sheetEntries[0]?.symbol;
        issues.push({kind: "harnessTypeMismatch", doc: inst.doc, item, text: "Signal harness combines different harness types: " + hn.types.join(", ")});
      }
      const memberSet = harnessMembers(inst, hn.id);
      const labelPrefix = hn.ports[0]?.name || hn.sheetEntries[0]?.name || hn.type || "HARNESS";
      for (const nl of hn.nestedLinks) for (const m of harnessMembers(inst, nl.subNetId)) {
        const full = nl.prefix + "." + m, mk = hmKey(hn.id, full);
        J(mk, hmKey(nl.subNetId, m)); addFallback(mk, labelPrefix + "." + full);
      }
      const allMembers = [...memberSet];
      for (const b of hn.bindings) {
        if (b.subNetId) { J(hmKey(hn.id, b.member), hmKey(b.subNetId, b.subMember)); continue; }
        const mk = hmKey(hn.id, b.member);
        if (b.bus) { J(mk, named(inst, b.member)); addFallback(mk, labelPrefix + "." + b.member); continue; }
        const idx = loc.harnessNetIndex?.get(hn.id + "\0" + b.member);
        if (idx !== undefined) { J(key(inst, idx), mk); addFallback(mk, labelPrefix + "." + b.member); }
      }
      for (const p of hn.ports) {
        const keys = allMembers.map(m => {
          const k = hmKey(hn.id, m);
          if (p.type === "port") for (const pk of portKeys(inst, p.name + "." + m)) J(k, pk);
          else if (p.type === "offsheet") J(k, offKey(inst, p.name + "." + m));
          addFallback(k, p.name + "." + m); return k;
        });
        busLinks.push({inst, item: p.item, keys});
      }
      const repCount = hn.sheetEntries.reduce((n, se) => n + (repeatEntry(se.name) ? 1 : 0), 0);
      for (const se of hn.sheetEntries) {
        const rep = repeatEntry(se.name), base = rep || se.name, keys = rep ? [] : allMembers.map(m => hmKey(hn.id, m));
        if (!flat) for (const c of children(inst, se.symbol)) {
          const chNum = rep && c.channel ? c.channel.number : "";
          const childSet = rep ? harnessMembers.port?.(c, base) : null;
          const entryMembers = rep && childSet?.size ? [...childSet] : allMembers;
          entryMembers.forEach((m, i) => {
            const repKey = rep && repCount > 1 && c.channel ? make("HNR:" + inst.id + ":" + hn.id + ":" + c.channel.index + ":" + m) : null;
            const k = rep
              ? (chNum !== "" && memberSet.has(m + chNum) ? hmKey(hn.id, m + chNum)
                : chNum !== "" && memberSet.has(base + chNum + "." + m) ? hmKey(hn.id, base + chNum + "." + m)
                : repKey || named(inst, base + chNum + "." + m))
              : keys[i];
            if (rep) keys.push(k);
            if (repKey) {
              if (k !== repKey) J(k, repKey);
              if (chNum !== "" && loc.netNamed?.has(base + chNum + "." + m)) J(k, named(inst, base + chNum + "." + m));
            }
            J(k, "H:" + c.id + ":" + base + "." + m);
            addFallback(k, (rep ? base + chNum : base) + "." + m);
          });
        }
        busLinks.push({inst, item: se.symbol, entry: se.entry, keys});
      }
    }
  }

  // ------------------------------------------------------------------ drawing
  function draw(ctx, i, o) {
    const so = SO(), scale = o.scale, hot = o.selected || o.lit, ink = base => hot ? (o.select || INK.select) : base;
    const thin = Math.max(0.15, 0.8 / scale);
    if (i.kind === "signalharness") {
      if (!i.points?.length) return;
      const w = Math.max(2.6 / scale, i.width || 0.85);
      ctx.save(); ctx.beginPath(); ctx.moveTo(...i.points[0]);
      for (let n = 1; n < i.points.length; n++) ctx.lineTo(...i.points[n]);
      ctx.strokeStyle = ink(INK.stroke); ctx.lineWidth = w; ctx.lineCap = ctx.lineJoin = "round"; ctx.stroke();
      if (!hot && w * scale >= 3.2) { ctx.strokeStyle = INK.core; ctx.lineWidth = w * 0.36; ctx.stroke(); }
      ctx.restore(); return;
    }
    if (i.kind !== "harnessconnector") return;
    ctx.save(); ctx.beginPath(); ctx.rect(i.x, i.y, i.w, i.h);
    ctx.fillStyle = INK.fill; ctx.fill(); ctx.strokeStyle = ink(INK.stroke); ctx.lineWidth = Math.max(thin, 0.254); ctx.stroke();
    const pin = pinPoint(i), ps = pinSide(i), f = {x: pin[0], y: pin[1], angle: entryAngle(ps)}, r = 0.75;
    const wedge = [[0, 0], [r * 1.4, -r], [r * 1.4, r]].map(q => A().world(q, f));
    ctx.beginPath(); ctx.moveTo(...wedge[0]); ctx.lineTo(...wedge[1]); ctx.lineTo(...wedge[2]); ctx.closePath();
    ctx.fillStyle = ink(INK.stroke); ctx.fill();
    so.text(ctx, i.harnessType || "Harness", i.x, i.y - 0.55, {baseline: "bottom", bold: true, ink: ink(INK.text), size: SIZE * 0.92}, scale);
    for (const e of i.entries || []) {
      const at = entryPoint(i, e), ea = entryAngle(e.side || oppositeSide(ps)), ef = {x: at[0], y: at[1], angle: ea};
      const stub = A().world([1.1, 0], ef), labelAt = A().world([1.5, 0], ef);
      ctx.beginPath(); ctx.moveTo(at[0], at[1]); ctx.lineTo(stub[0], stub[1]);
      ctx.strokeStyle = ink(e.harnessType ? INK.stroke : INK.entry);
      ctx.lineWidth = e.harnessType ? Math.max(thin * 1.6, 0.45) : Math.max(thin, 0.22); ctx.stroke();
      so.text(ctx, e.name, labelAt[0], labelAt[1], {
        size: SIZE * 0.85, ink: ink(INK.text), align: ea === 180 || ea === 270 ? "right" : "left",
        angle: ea === 90 || ea === 270 ? -90 : 0, negate: true
      }, scale);
    }
    ctx.restore();
  }

  const exported = {
    SIDES, OPPOSITE, GRID, INK, PRESETS,
    cleanType, oppositeSide, pinSide, pinOffset, pinPoint, entryPoint, entryAngle,
    hotspots, netSources, box, hit, edgeAt, minSize, reflow, fitConnector,
    make, validateItem, expandEntry, harnessNetworks, bindLocal, typeMembers, linkedMembers, linkHierarchy, draw
  };
  WaffleKernelHost.provide("harness", exported);
  return exported;
})();
