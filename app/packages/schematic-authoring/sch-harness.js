"use strict";
// Altium-style schematic signal harnesses:
//   harnessconnector  {id, kind, x, y, w, h, harnessType, side, offset, entries:[{id, name, side, offset, harnessType?}]}
//   signalharness     {id, kind, points:[[x,y],...], width?}
// Ports, off-sheet connectors and sheet symbol entries may also carry `harnessType` (string)
// so a whole bundle of named signals crosses sheet boundaries through one port / sheet entry.
globalThis.WaffleSchHarness = (() => {
  const A = () => globalThis.Waffle;
  const SO = () => globalThis.WaffleSchObjects;
  const SIDES = ["left", "right", "top", "bottom"];
  const OPPOSITE = {left: "right", right: "left", top: "bottom", bottom: "top"};
  const GRID = 2.54;
  const SIZE = 2.032;
  const INK = {
    stroke: "#10589c",
    core: "#62aee8",
    fill: "#e6f2fc",
    portFill: "#d4ebff",
    entry: "#10589c",
    text: "#0b3d6e",
    select: "#00a000"
  };
  const PRESETS = {
    SPI: ["SCK", "MOSI", "MISO", "CS"],
    I2C: ["SCL", "SDA"],
    UART: ["TX", "RX", "RTS", "CTS"],
    USB: ["DP", "DM", "VBUS", "GND"],
    SWD: ["SWDIO", "SWCLK", "NRST"],
    CAN: ["CANH", "CANL"]
  };

  const num = v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 1e8;
  const str = v => typeof v === "string";
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const r6 = v => Math.round(v * 1e6) / 1e6;
  const textWidth = (text, size = SIZE) => SO()?.textWidth ? SO().textWidth(text, size) : String(text || "").length * size * 0.62;
  const cleanType = t => String(t || "").trim();
  const isHarness = i => i?.kind === "harnessconnector" || i?.kind === "signalharness";
  const oppositeSide = s => OPPOSITE[s] || "left";

  // ------------------------------------------------------------------ geometry
  function pointOnSide(c, side, offset) {
    const so = SO();
    if (so?.entryPoint) return so.entryPoint(c, {side, offset}).map(r6);
    if (side === "right") return [r6(c.x + c.w), r6(c.y + offset)];
    if (side === "top") return [r6(c.x + offset), r6(c.y)];
    if (side === "bottom") return [r6(c.x + offset), r6(c.y + c.h)];
    return [r6(c.x), r6(c.y + offset)];
  }
  function pinSide(c) { return SIDES.includes(c?.side) ? c.side : "right"; }
  function pinOffset(c) {
    const side = pinSide(c), span = side === "left" || side === "right" ? c.h : c.w;
    if (num(c?.offset)) return Math.max(0, Math.min(span, c.offset));
    return r6(Math.max(GRID, Math.round((span / 2) / GRID) * GRID));
  }
  function pinPoint(c) { return pointOnSide(c, pinSide(c), pinOffset(c)); }
  function entryPoint(c, e) { return pointOnSide(c, e.side || oppositeSide(pinSide(c)), e.offset); }
  const entryAngle = side => SO()?.entryAngle ? SO().entryAngle(side) : ({left: 0, right: 180, top: 90, bottom: 270})[side] ?? 0;

  function hotspots(i) {
    if (i.kind === "signalharness") return (i.points || []).map(p => p.slice());
    if (i.kind === "harnessconnector") return [pinPoint(i), ...(i.entries || []).map(e => entryPoint(i, e))];
    return [];
  }
  function netSources(i) {
    // Entries attach to wires (anonymous nodes so wires are not flagged dangling); the harness pin attaches to signalharness.
    if (i.kind === "harnessconnector") return (i.entries || []).map(e => [entryPoint(i, e), ""]);
    return [];
  }
  function box(i) {
    if (i.kind === "signalharness") {
      const b = A().bounds(i.points), r = (i.width || 0.85) / 2 + 0.25;
      return [b[0] - r, b[1] - r, b[2] + r, b[3] + r];
    }
    if (i.kind === "harnessconnector") {
      const b = [i.x, i.y - SIZE * 1.35, i.x + i.w, i.y + i.h];
      b[2] = Math.max(b[2], i.x + textWidth(i.harnessType || "Harness") + 1);
      return b;
    }
    return [i.x - 0.5, i.y - 0.5, i.x + 0.5, i.y + 0.5];
  }
  function hit(i, p, tol) {
    if (i.kind === "signalharness") {
      let d = Infinity;
      for (let n = 1; n < i.points.length; n++) d = Math.min(d, A().nearSegment(p, i.points[n - 1], i.points[n]));
      return d - (i.width || 0.85) / 2;
    }
    if (i.kind === "harnessconnector") {
      const pin = pinPoint(i);
      if (Math.hypot(p[0] - pin[0], p[1] - pin[1]) <= tol) return 0;
      for (const e of i.entries || []) {
        const q = entryPoint(i, e);
        if (Math.hypot(p[0] - q[0], p[1] - q[1]) <= tol) return 0;
      }
      const b = box(i);
      return Math.hypot(Math.max(b[0] - p[0], p[0] - b[2], 0), Math.max(b[1] - p[1], p[1] - b[3], 0));
    }
    return Infinity;
  }
  function entryBox(c, e) {
    const [x, y] = entryPoint(c, e), f = {x, y, angle: entryAngle(e.side)};
    const label = textWidth(e.name, SIZE * 0.85), w = Math.max(2.6, label + 2.0);
    return A().bounds([[0, -0.9], [w, -0.9], [w, 0.9], [0, 0.9]].map(q => A().world(q, f)));
  }
  function entryAt(c, p, tol = 1) {
    for (const e of c.entries || []) {
      const q = entryPoint(c, e);
      if (Math.hypot(p[0] - q[0], p[1] - q[1]) <= tol) return e;
    }
    for (const e of c.entries || []) {
      const b = entryBox(c, e);
      if (p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3]) return e;
    }
    return null;
  }
  function edgeAt(c, p, grid = GRID) {
    const so = SO();
    if (so?.edgeAt) { const e = so.edgeAt(c, p, grid); return {...e, offset: r6(e.offset)}; }
    const d = {
      left: Math.abs(p[0] - c.x),
      right: Math.abs(p[0] - c.x - c.w),
      top: Math.abs(p[1] - c.y),
      bottom: Math.abs(p[1] - c.y - c.h)
    };
    const side = Object.keys(d).sort((a, b) => d[a] - d[b])[0];
    const span = side === "left" || side === "right" ? c.h : c.w;
    const raw = side === "left" || side === "right" ? p[1] - c.y : p[0] - c.x;
    const offset = r6(Math.min(span - grid, Math.max(grid, Math.round(raw / grid) * grid)));
    return {side, offset, distance: d[side]};
  }
  function minSize(c, grid = GRID) {
    const n = side => (c.entries || []).filter(e => e.side === side).length;
    return [
      Math.max(grid * 3, (Math.max(n("top"), n("bottom")) + 1) * grid),
      Math.max(grid * 2, (Math.max(n("left"), n("right")) + 1) * grid)
    ];
  }
  function reflow(c, grid = GRID) {
    const ps = pinSide(c), pSpan = ps === "left" || ps === "right" ? c.h : c.w;
    if (num(c.offset)) c.offset = r6(Math.min(pSpan - grid, Math.max(grid, Math.round(c.offset / grid) * grid)));
    return SO()?.reflow ? SO().reflow(c, grid) : c;
  }
  function fitConnector(c, o = {}) {
    if (o.doc) {
      const w = connectorWires(o.doc, o.defs, c);
      fitConnector(c, {snug: o.snug});
      w.apply(); w.finish();
      return c;
    }
    const side = k => (c.entries || []).filter(e => k.includes(e.side));
    const rows = Math.max(0, ...side(["left", "right"]).map(e => e.offset));
    const cols = Math.max(0, ...side(["top", "bottom"]).map(e => e.offset));
    const wide = k => Math.max(0, ...side([k]).map(e => textWidth(e.name, SIZE * 0.85) + 3.2));
    const h = Math.max(GRID * 3, rows + GRID);
    const w = Math.max(
      GRID * 4,
      Math.ceil((Math.max(wide("left") + wide("right"), Math.max(wide("left"), wide("right")) + 2.5, textWidth(c.harnessType || "", SIZE) + 2) + 2) / GRID) * GRID,
      cols + GRID
    );
    if (o.snug && (c.entries || []).length) { c.h = r6(h); c.w = r6(w); }
    else { c.h = r6(Math.max(c.h || 0, h)); c.w = r6(Math.max(c.w || 0, w)); }
    const ps = pinSide(c), span = ps === "left" || ps === "right" ? c.h : c.w;
    c.offset = r6(Math.max(GRID, Math.min(span - GRID, Math.round((span / 2) / GRID) * GRID)));
    return c;
  }
  function connectorWires(doc, defs, c, selected = new Set([c.id])) {
    const so = SO();
    if (so?.entryWires) return so.entryWires(doc, defs, c, selected);
    const was = doc ? (c.entries || []).map(e => [e, entryPoint(c, e)]) : [];
    const edges = was.length ? A().schematicAttachments(doc, defs || new Map(), was.map(e => e[1]), selected) : null;
    return {
      get affected() { return edges?.affected || []; },
      finish: () => !!edges?.finish(),
      apply() {
        const to = new Map(was.map(([e, at]) => [A().pointKey(at), entryPoint(c, e)]));
        return edges ? edges.apply(at => { const p = to.get(A().pointKey(at)); return p && !A().same(p, at) ? p : null; }) : [];
      }
    };
  }
  function make(kind, at, o = {}) {
    const base = {id: A().id(), kind};
    if (kind === "signalharness") return {...base, points: (o.points || []).map(p => p.slice()), ...(o.width ? {width: o.width} : {})};
    if (kind === "harnessconnector") {
      const side = SIDES.includes(o.side) ? o.side : "right";
      const entrySide = oppositeSide(side);
      const rawEntries = Array.isArray(o.entries) ? o.entries : [];
      const entries = rawEntries.map((e, idx) => typeof e === "string"
        ? {id: A().id(), name: e, side: entrySide, offset: r6((idx + 1) * GRID)}
        : {id: e.id || A().id(), name: String(e.name || ""), side: SIDES.includes(e.side) ? e.side : entrySide, offset: num(e.offset) ? e.offset : r6((idx + 1) * GRID), ...(cleanType(e.harnessType) ? {harnessType: cleanType(e.harnessType)} : {})});
      const c = {...base, x: at[0], y: at[1], w: o.w || GRID * 5, h: o.h || Math.max(GRID * 3, (entries.length + 1) * GRID),
        harnessType: cleanType(o.harnessType) || "HARNESS", side, offset: num(o.offset) ? o.offset : GRID * 2, entries};
      if (!o.w || !o.h) fitConnector(c, {snug: entries.length > 0});
      return c;
    }
    throw Error("Unknown harness object " + kind);
  }

  // ------------------------------------------------------------------ validation
  function validateItem(i, invalid, lenient) {
    const one = (v, ok) => ok || lenient && str(v) && v.length <= 64;
    if (i.kind === "port" || i.kind === "offsheet") {
      if (i.harnessType != null && (!str(i.harnessType) || i.harnessType.length > 128)) invalid();
      return;
    }
    if (i.kind === "sheetsymbol") {
      for (const e of i.entries || []) {
        if (e.harnessType != null && (!str(e.harnessType) || e.harnessType.length > 128)) invalid();
      }
      return;
    }
    if (i.kind === "signalharness") {
      if (!Array.isArray(i.points) || i.points.length < 2 || !i.points.every(p => Array.isArray(p) && p.length === 2 && p.every(num))) invalid();
      if (i.width != null && (!num(i.width) || i.width <= 0)) invalid();
      return;
    }
    if (i.kind === "harnessconnector") {
      if (!num(i.x) || !num(i.y) || !num(i.w) || i.w <= 0 || !num(i.h) || i.h <= 0) invalid();
      if (!str(i.harnessType) || i.harnessType.length > 128) invalid();
      if (i.side != null && !one(i.side, SIDES.includes(i.side))) invalid();
      if (i.offset != null && !num(i.offset)) invalid();
      if (!Array.isArray(i.entries)) invalid();
      for (const e of i.entries) {
        if (!plain(e) || !str(e.id) || !str(e.name) || !one(e.side, SIDES.includes(e.side)) || !num(e.offset)) invalid();
        if (e.harnessType != null && (!str(e.harnessType) || e.harnessType.length > 128)) invalid();
      }
    }
  }

  // ------------------------------------------------------------------ connectivity networks
  // Find all connected signal-harness networks on a sheet.
  // Two signalharness polylines join at any touching vertex/segment; harness connector pins,
  // harness-typed ports/offsheets and harness-typed sheet entries join any network they touch
  // (or directly join each other when placed at the same point).
  function expandEntry(name) {
    const so = SO();
    if (so?.isBus?.(name)) return so.busMembers(name);
    const s = String(name || "").trim();
    return s ? [s] : [];
  }
  function harnessNetworks(doc, {masked} = {}) {
    const a = A(), so = SO();
    if (!doc?.items?.length) return [];
    const isPort = i => so?.isPort ? so.isPort(i) : !!i && (i.kind === "port" || i.kind === "netlabel" && i.schPaint?.type === "port");
    const harnesses = [], connectors = [], ports = [], sheetEntries = [];
    for (const i of doc.items) {
      if (masked?.has(i.id)) continue;
      if (i.kind === "signalharness" && i.points?.length > 1) harnesses.push(i);
      else if (i.kind === "harnessconnector") connectors.push(i);
      else if ((isPort(i) || i.kind === "offsheet" || a.isOffsheet?.(i)) && cleanType(i.harnessType)) ports.push(i);
      else if (i.kind === "sheetsymbol") {
        for (const e of i.entries || []) {
          if (cleanType(e.harnessType)) sheetEntries.push({symbol: i, entry: e});
        }
      }
    }
    if (!harnesses.length && !connectors.length && !ports.length && !sheetEntries.length) return [];

    // Union-find over endpoints + signalharness polylines.
    const parent = new Map(), coords = new Map();
    const node = p => {
      const k = a.pointKey(p);
      if (!parent.has(k)) { parent.set(k, k); coords.set(k, p); }
      return k;
    };
    const root = k => {
      let r = k;
      while (parent.get(r) !== r) r = parent.get(r);
      while (k !== r) { const n = parent.get(k); parent.set(k, r); k = n; }
      return r;
    };
    const join = (x, y) => { const rx = root(x), ry = root(y); if (rx !== ry) parent.set(ry, rx); };

    const hKeys = harnesses.map(h => {
      const keys = h.points.map(node);
      for (const k of keys.slice(1)) join(keys[0], k);
      return [h, keys[0]];
    });
    const cNodes = connectors.map(c => ({item: c, pinAt: pinPoint(c), key: node(pinPoint(c))}));
    const pNodes = ports.map(p => ({item: p, type: (p.kind === "offsheet" || a.isOffsheet?.(p)) ? "offsheet" : "port", name: p.text, harnessType: cleanType(p.harnessType), key: node([p.x, p.y])}));
    const sNodes = sheetEntries.map(({symbol, entry}) => {
      const pt = so?.entryPoint ? so.entryPoint(symbol, entry) : [symbol.x, symbol.y + entry.offset];
      return {symbol, entry, name: entry.name, harnessType: cleanType(entry.harnessType), key: node(pt)};
    });
    // Also register nested harness entries (entries with harnessType on a harnessconnector) as potential junctions with sub-harnesses.
    const nestedEntries = [];
    for (const c of connectors) {
      for (const e of c.entries || []) {
        if (cleanType(e.harnessType)) nestedEntries.push({connector: c, entry: e, at: entryPoint(c, e), key: node(entryPoint(c, e))});
      }
    }

    // Touch check: index registered points by axis for orthogonal segments, matching model.js.
    const rows = new Map(), cols = new Map();
    const bucket = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
    for (const [k, pt] of coords) { bucket(rows, Math.round(pt[1] * 10000), [k, pt]); bucket(cols, Math.round(pt[0] * 10000), [k, pt]); }
    for (const [h, hk] of hKeys) {
      for (let n = 1; n < h.points.length; n++) {
        const p0 = h.points[n - 1], p1 = h.points[n];
        const candidates = p0[1] === p1[1] ? rows.get(Math.round(p0[1] * 10000)) : p0[0] === p1[0] ? cols.get(Math.round(p0[0] * 10000)) : coords;
        for (const [k, pt] of candidates || []) {
          if (a.nearSegment(pt, p0, p1) < 1e-4) join(hk, k);
        }
      }
    }

    const groups = new Map(), list = [];
    const groupOf = k => {
      const r = root(k);
      if (!groups.has(r)) {
        const g = {id: "HN" + list.length, root: r, harnesses: [], connectors: [], ports: [], sheetEntries: [], nestedSources: [], nestedLinks: [], types: [], type: "", mismatch: false, members: []};
        groups.set(r, g);
        list.push(g);
      }
      return groups.get(r);
    };
    for (const [h, k] of hKeys) groupOf(k).harnesses.push(h);
    for (const c of cNodes) groupOf(c.key).connectors.push(c);
    for (const p of pNodes) groupOf(p.key).ports.push(p);
    for (const s of sNodes) groupOf(s.key).sheetEntries.push(s);
    for (const ne of nestedEntries) groupOf(ne.key).nestedSources.push(ne);

    // Collect harness types and check mismatches.
    for (const g of list) {
      const types = new Set();
      for (const c of g.connectors) { const t = cleanType(c.item.harnessType); if (t) types.add(t); }
      for (const p of g.ports) if (p.harnessType) types.add(p.harnessType);
      for (const s of g.sheetEntries) if (s.harnessType) types.add(s.harnessType);
      for (const ne of g.nestedSources) { const t = cleanType(ne.entry.harnessType); if (t) types.add(t); }
      g.types = [...types];
      g.type = g.types[0] || "";
      g.mismatch = g.types.length > 1;
    }

    // Resolve member names iteratively (handles nested harnesses up to depth 8).
    const netByRoot = new Map(list.map(g => [g.root, g]));
    for (let pass = 0; pass < 8; pass++) {
      let changed = false;
      for (const g of list) {
        const set = new Set(g.members);
        for (const {item: c} of g.connectors) {
          for (const e of c.entries || []) {
            const subType = cleanType(e.harnessType);
            if (subType) {
              const subNet = netByRoot.get(root(node(entryPoint(c, e))));
              if (subNet && subNet !== g) {
                if (subNet.members.length) {
                  for (const m of subNet.members) {
                    const full = e.name + "." + m;
                    if (!set.has(full)) { set.add(full); changed = true; }
                  }
                }
                continue;
              }
            }
            for (const m of expandEntry(e.name)) {
              if (!set.has(m)) { set.add(m); changed = true; }
            }
          }
        }
        g.members = [...set];
      }
      if (!changed) break;
    }

    // Build per-connector member bindings: [{connector, entry, member, at, subMember?, subNetId?, bus?}]
    // Nested harness entries whose sub-harness enters via a port/sheet entry (empty local members)
    // are recorded in g.nestedLinks so hierarchy.js expands them using project-wide typeMembers.
    for (const g of list) {
      g.bindings = [];
      for (const {item: c} of g.connectors) {
        for (const e of c.entries || []) {
          const at = entryPoint(c, e), subType = cleanType(e.harnessType);
          if (subType) {
            const subNet = netByRoot.get(root(node(at)));
            if (subNet && subNet !== g) {
              if (subNet.members.length) {
                for (const m of subNet.members) g.bindings.push({connector: c, entry: e, member: e.name + "." + m, subMember: m, subNetId: subNet.id, at});
              } else {
                g.nestedLinks.push({connector: c, entry: e, prefix: e.name, subNetId: subNet.id, subType, at});
              }
              continue;
            }
          }
          const bus = !!so?.isBus?.(e.name);
          for (const m of expandEntry(e.name)) g.bindings.push({connector: c, entry: e, member: m, at, ...(bus ? {bus: true} : {})});
        }
      }
    }
    return list;
  }

  // Shared sheet-local harness union-find wiring (used by model.js, erc.js and hierarchy.js).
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
    for (const hn of harnessNets) {
      for (const b of hn.bindings) {
        if (b.subNetId) {
          if (includeSub && b.subMember) join(synthRoot(hKey(hn.id, b.member)), synthRoot(hKey(b.subNetId, b.subMember)));
          continue;
        }
        if (b.bus) {
          if (includeBus) busBindings.push([synthRoot(hKey(hn.id, b.member)), b.member]);
          continue;
        }
        const ptKey = node(b.at), mk = hKey(hn.id, b.member);
        if (hRoots.has(mk)) join(ptKey, hRoots.get(mk));
        else hRoots.set(mk, ptKey);
      }
    }
    const joinBus = roots => {
      if (!roots) return;
      for (const [hk, member] of busBindings) if (roots.has(member)) join(hk, roots.get(member));
    };
    if (labelRoots) joinBus(labelRoots);
    return {hRoots, busBindings, joinBus};
  }

  // Project-wide member lookup by harnessType (so a sheet with only a harness port + signalharness
  // still knows its member signals from sibling/parent/child sheets defining that harnessType,
  // including cross-sheet nested harnesses).
  function typeMembers(project, docNetworks) {
    const byType = new Map();
    const add = (t, m) => {
      if (!t || !m) return false;
      const k = t.toUpperCase();
      if (!byType.has(k)) byType.set(k, new Set());
      const set = byType.get(k);
      if (set.has(m)) return false;
      set.add(m);
      return true;
    };
    for (const nets of docNetworks.values()) {
      for (const g of nets) {
        for (const t of g.types) for (const m of g.members) add(t, m);
      }
    }
    if (project?.harnessTypes && plain(project.harnessTypes)) {
      for (const [t, list] of Object.entries(project.harnessTypes)) {
        if (Array.isArray(list)) for (const m of list) add(t, String(m));
      }
    }
    for (let pass = 0; pass < 8; pass++) {
      let changed = false;
      for (const nets of docNetworks.values()) {
        for (const g of nets) {
          if (!g.nestedLinks?.length || !g.types.length) continue;
          for (const nl of g.nestedLinks) {
            const sub = byType.get(nl.subType.toUpperCase());
            if (!sub?.size) continue;
            for (const m of sub) for (const t of g.types) if (add(t, nl.prefix + "." + m)) changed = true;
          }
        }
      }
      if (!changed) break;
    }
    return byType;
  }

  // ------------------------------------------------------------------ drawing
  function drawText(ctx, s, x, y, o, scale) {
    SO()?.text?.(ctx, s, x, y, o, scale);
  }
  function draw(ctx, i, o) {
    const scale = o.scale, hot = o.selected || o.lit, sel = o.select || INK.select;
    const ink = base => hot ? sel : base;
    const thin = Math.max(0.15, 0.8 / scale);
    if (i.kind === "signalharness") {
      if (!i.points?.length) return;
      const w = Math.max(2.6 / scale, i.width || 0.85);
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(...i.points[0]);
      for (let n = 1; n < i.points.length; n++) ctx.lineTo(...i.points[n]);
      ctx.strokeStyle = ink(INK.stroke);
      ctx.lineWidth = w;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.stroke();
      if (!hot && w * scale >= 3.2) {
        ctx.strokeStyle = INK.core;
        ctx.lineWidth = w * 0.36;
        ctx.stroke();
      }
      ctx.restore();
      return;
    }
    if (i.kind === "harnessconnector") {
      ctx.save();
      ctx.beginPath();
      ctx.rect(i.x, i.y, i.w, i.h);
      ctx.fillStyle = INK.fill;
      ctx.fill();
      ctx.strokeStyle = ink(INK.stroke);
      ctx.lineWidth = Math.max(thin, 0.254);
      ctx.stroke();
      // Harness-side pin marker (small chamfered diamond / wedge on pinSide).
      const pin = pinPoint(i), ps = pinSide(i), a = entryAngle(ps), r = 0.75;
      const f = {x: pin[0], y: pin[1], angle: a};
      const wedge = [[0, 0], [r * 1.4, -r], [r * 1.4, r]].map(q => A().world(q, f));
      ctx.beginPath();
      ctx.moveTo(...wedge[0]); ctx.lineTo(...wedge[1]); ctx.lineTo(...wedge[2]); ctx.closePath();
      ctx.fillStyle = ink(INK.stroke);
      ctx.fill();
      // Harness type caption above the connector.
      drawText(ctx, i.harnessType || "Harness", i.x, i.y - 0.55, {baseline: "bottom", bold: true, ink: ink(INK.text), size: SIZE * 0.92}, scale);
      // Harness entries along the entry edges.
      for (const e of i.entries || []) {
        const at = entryPoint(i, e), ea = entryAngle(e.side), ef = {x: at[0], y: at[1], angle: ea};
        const stub = A().world([1.1, 0], ef);
        ctx.beginPath();
        ctx.moveTo(at[0], at[1]); ctx.lineTo(stub[0], stub[1]);
        ctx.strokeStyle = ink(e.harnessType ? INK.stroke : INK.entry);
        ctx.lineWidth = e.harnessType ? Math.max(thin * 1.6, 0.45) : Math.max(thin, 0.22);
        ctx.stroke();
        const labelAt = A().world([1.5, 0], ef), vertical = ea === 90 || ea === 270;
        drawText(ctx, e.name, labelAt[0], labelAt[1], {
          size: SIZE * 0.85,
          ink: ink(INK.text),
          align: ea === 180 || ea === 270 ? "right" : "left",
          angle: vertical ? -90 : 0,
          negate: true
        }, scale);
      }
      ctx.restore();
    }
  }

  return {
    SIDES, OPPOSITE, GRID, INK, PRESETS,
    isHarness, cleanType, oppositeSide, pinSide, pinOffset, pinPoint, entryPoint, entryAngle,
    hotspots, netSources, box, hit, entryBox, entryAt, edgeAt, minSize, reflow, fitConnector, connectorWires,
    make, validateItem, expandEntry, harnessNetworks, bindLocal, typeMembers, draw
  };
})();
