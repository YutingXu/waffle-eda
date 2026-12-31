"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// Pure schematic electrical semantics: object kinds, bus syntax/networks, Repeat(), hotspots, net sources.
globalThis.WaffleSchSemantics = (() => {
  const Host = globalThis.WaffleKernelHost, A = () => globalThis.Waffle, SH = () => Host.get("harness");
  const KINDS = new Set(["power", "port", "offsheet", "sheetsymbol", "bus", "busentry", "harnessconnector", "signalharness", "noerc", "directive", "textframe", "image", "compilemask", "blanket"]);
  const GRID = 2.54, BUS = /^(.*?)\[(\d+)\.\.(\d+)\]$/, NET_TAG = new Set(["netlabel", "port", "offsheet", "power"]);
  const REPEAT_SYM = /^\s*repeat\s*\(\s*([^,()]*?)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*\)\s*$/i, REPEAT_ENTRY = /^\s*repeat\s*\(\s*([^()]+?)\s*\)\s*$/i;
  function busGroup(text) {
    const s = String(text ?? "").trim(), open = []; let at = -1;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "{") { const markup = i > 0 && "~^_$".includes(s[i - 1]); if (!markup) { if (at >= 0 || open.length) return null; at = i; } open.push(markup); }
      else if (s[i] === "}" && (!open.length || !open.pop() && i !== s.length - 1)) return null;
    }
    if (at < 0 || open.length) return null;
    const members = []; let name = "", depth = 0;
    for (const c of s.slice(at + 1, -1) + " ") { depth += c === "{" ? 1 : c === "}" ? -1 : 0; if (!depth && /[\s,]/.test(c)) { if (name) members.push(name); name = ""; } else name += c; }
    return members.length ? {prefix: s.slice(0, at).trim(), members} : null;
  }
  const isBus = text => typeof text === "string" && (BUS.test(text.trim()) || !!busGroup(text));
  function vector(m) {
    const a = +m[2], b = +m[3], step = a <= b ? 1 : -1, out = [];
    if (Math.abs(b - a) <= 1023) for (let n = a; ; n += step) { out.push([m[1] + n, n]); if (n === b) break; }
    return out;
  }
  function busParts(text) {
    const s = String(text || "").trim(), g = busGroup(s), m = BUS.exec(s);
    if (m && !g) return vector(m); if (!g) return [[s, s]];
    const pre = g.prefix ? g.prefix + "." : "";
    return g.members.flatMap(x => { const v = BUS.exec(x); return v ? vector(v).map(([n]) => [pre + n, n]) : [[pre + x, x]]; });
  }
  const busMembers = t => isBus(t) ? busParts(t).map(p => p[0]) : [String(t || "")], busWidth = t => isBus(t) ? busParts(t).length : 1, busKind = t => !isBus(t) ? "" : busGroup(t) ? "group" : "vector";
  const busRange = t => { const m = BUS.exec(String(t || "").trim()); if (!m) return null; const a = +m[2], b = +m[3], span = Math.abs(b - a); return span > 1023 ? null : {base: m[1], a, b, lo: Math.min(a, b), hi: Math.max(a, b), width: span + 1}; };
  const repeatOf = sym => { const m = REPEAT_SYM.exec(sym?.name || ""), r = sym?.repeat; return m ? {name: m[1] || "CH", from: +m[2], to: +m[3]} : r && Number.isInteger(r.from) && Number.isInteger(r.to) ? {name: String(r.name || sym.name || "CH"), from: r.from, to: r.to} : null; };
  const repeatEntry = name => REPEAT_ENTRY.exec(name || "")?.[1] || null, entryPort = name => repeatEntry(name) || name;
  const busMalformed = text => {
    const s = String(text || "").trim();
    return !!s && !isBus(s) && !repeatEntry(s) && !/^\s*repeat\s*\(/i.test(s) &&
      (/\[[^\]]*\.\.[^\]]*\]|\[\s*\]|\{\s*\}/.test(s) || s.split("[").length !== s.split("]").length || s.split("{").length !== s.split("}").length);
  };
  const busAlias = (a, b) => {
    if (!isBus(a) || !isBus(b) || busKind(a) !== busKind(b)) return [];
    const other = new Map(busParts(b).map(([n, k]) => [k, n]));
    return busParts(a).map(([n, k]) => [n, other.get(k)]).filter(([n, m]) => m && m !== n);
  };
  const busSlots = text => { const r = busRange(text); return r?.width === 1 ? [] : busParts(text).map(([, k]) => r ? k - r.lo : k); };
  const entryPoint = (s, e) => e.side === "right" ? [s.x + s.w, s.y + e.offset] : e.side === "top" ? [s.x + e.offset, s.y] : e.side === "bottom" ? [s.x + e.offset, s.y + s.h] : [s.x, s.y + e.offset];
  function busNetworks(doc, {includeUnnamed = false} = {}) {
    const buses = doc.items.filter(i => i.kind === "bus" && i.points?.length > 1);
    if (!buses.length) return [];
    const {unionFind, boxGrid, safeCell} = globalThis.WaffleGeometry;
    const sets = unionFind(buses.length), root = n => sets.find(n), near = A().nearSegment, tol = 1e-4;
    const segs = [], levels = new Map(), fallback = [];
    const span = (x0, y0, x1, y1, s) => (Math.floor(x1 / s) - Math.floor(x0 / s) + 1) * (Math.floor(y1 / s) - Math.floor(y0 / s) + 1);
    const walkable = (x0, y0, x1, y1, s) => safeCell(Math.floor(x0 / s)) && safeCell(Math.floor(y0 / s)) && safeCell(Math.floor(x1 / s)) && safeCell(Math.floor(y1 / s));
    for (let x = 0; x < buses.length; x++) {
      const pts = buses[x].points;
      for (let n = 1; n < pts.length; n++) {
        const a = pts[n - 1], b = pts[n], id = segs.length;
        segs.push({bus: x, a, b});
        const x0 = Math.min(a[0], b[0]) - tol, y0 = Math.min(a[1], b[1]) - tol;
        const x1 = Math.max(a[0], b[0]) + tol, y1 = Math.max(a[1], b[1]) + tol;
        if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) { fallback.push(id); continue; }
        let size = 4;
        while (Number.isFinite(size) && (span(x0, y0, x1, y1, size) > 24 || !walkable(x0, y0, x1, y1, size))) size *= 4;
        if (!Number.isFinite(size)) { fallback.push(id); continue; }
        let grid = levels.get(size);
        if (!grid) levels.set(size, grid = boxGrid(size));
        grid.insert(id, x0, y0, x1, y1);
      }
    }
    const queryPoint = (p, visit) => {
      const px = p[0], py = p[1];
      if (!Number.isFinite(px) || !Number.isFinite(py)) return;
      for (const grid of levels.values()) grid.query(px, py, px, py, visit);
      for (let i = 0; i < fallback.length; i++) visit(fallback[i]);
    };
    for (let x = 0; x < buses.length; x++) for (const p of buses[x].points) {
      queryPoint(p, id => { const seg = segs[id]; if (seg.bus !== x && near(p, seg.a, seg.b) < tol) sets.union(x, seg.bus); });
    }
    const busesByRoot = new Map();
    for (let k = 0; k < buses.length; k++) {
      const r = root(k); let list = busesByRoot.get(r);
      if (!list) busesByRoot.set(r, list = []);
      list.push(buses[k]);
    }
    const nets = new Map();
    const place = (p, info) => {
      let best = buses.length;
      queryPoint(p, id => { const seg = segs[id]; if (seg.bus < best && near(p, seg.a, seg.b) < tol) best = seg.bus; });
      if (best === buses.length) return;
      const r = root(best);
      if (!nets.has(r)) nets.set(r, {names: [], buses: busesByRoot.get(r)});
      nets.get(r).names.push(info);
    };
    for (const i of doc.items) {
      if (i.kind === "sheetsymbol") { for (const e of i.entries || []) if (isBus(e.name)) place(entryPoint(i, e), {name: e.name, item: i, entry: e}); }
      else if (NET_TAG.has(i.kind) && isBus(i.text)) place([i.x, i.y], {name: i.text.trim(), item: i});
    }
    if (includeUnnamed) for (let n = 0; n < buses.length; n++) {
      const r = root(n);
      if (!nets.has(r)) nets.set(r, {names: [], buses: busesByRoot.get(r)});
    }
    return [...nets.values()];
  }
  const isFrame = i => i?.kind === "textframe" && i.role === "frame";
  const busEntryEnd = i => A().world([i.size || GRID, -(i.size || GRID)], i);
  const hotspots = i => i.kind === "busentry" ? [[i.x, i.y], busEntryEnd(i)] : i.kind === "bus" ? i.points.map(p => p.slice()) :
    i.kind === "sheetsymbol" ? (i.entries || []).map(e => entryPoint(i, e)) : i.kind === "harnessconnector" || i.kind === "signalharness" ? SH()?.hotspots(i) || [] :
    ["power", "port", "offsheet", "noerc", "directive"].includes(i.kind) ? [[i.x, i.y]] : [];
  const netSources = i => ["power", "port", "offsheet"].includes(i.kind) ? [[[i.x, i.y], !i.harnessType && i.text && !isBus(i.text) ? i.text : ""]] :
    i.kind === "sheetsymbol" ? (i.entries || []).map(e => [entryPoint(i, e), "", e.id]) : i.kind === "harnessconnector" ? SH()?.netSources(i) || [] : [];
  // Joins polyline segments against indexed connection points within `tol` using lazily sorted
  // orthogonal row/column buckets (O(log K + hits)) and a lazy spatial grid for diagonal segments.
  function joinSegments(coords, items, tol, join, margin = 0) {
    const near = A().nearSegment, rows = new Map(), cols = new Map();
    const push = (m, k, v) => { let l = m.get(k); if (!l) m.set(k, l = {items: [], sorted: false}); l.items.push(v); };
    for (const [k, p] of coords) {
      if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
      push(rows, Math.round(p[1] * 1e4), [k, p]); push(cols, Math.round(p[0] * 1e4), [k, p]);
    }
    let diagGrid = null, diagCell = 1, diagKeys = null, diagCoords = null, diagFallback = null;
    const initDiag = () => {
      const {boxGrid, safeCell} = globalThis.WaffleGeometry;
      diagKeys = []; diagCoords = []; diagFallback = [];
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const [k, p] of coords) {
        const x = p[0], y = p[1];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        diagKeys.push(k); diagCoords.push(p);
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
      const span = minX <= maxX ? Math.hypot(maxX - minX, maxY - minY) : 0;
      diagCell = Math.max(1, span / Math.sqrt(Math.max(1, diagKeys.length)));
      diagGrid = boxGrid(diagCell);
      for (let i = 0; i < diagKeys.length; i++) {
        const p = diagCoords[i], x = p[0], y = p[1];
        if (safeCell(Math.floor(x / diagCell)) && safeCell(Math.floor(y / diagCell))) diagGrid.insert(i, x, y, x, y);
        else diagFallback.push(i);
      }
    };
    const scanBucket = (bucket, axis, a, b, k) => {
      const list = bucket.items;
      if (list.length <= 16) {
        for (let i = 0; i < list.length; i++) { const e = list[i]; if (near(e[1], a, b) < tol) join(k, e[0]); }
        return;
      }
      if (!bucket.sorted) { list.sort((u, v) => u[1][axis] - v[1][axis]); bucket.sorted = true; }
      const lo = Math.min(a[axis], b[axis]) - tol, hi = Math.max(a[axis], b[axis]) + tol;
      let l = 0, r = list.length;
      while (l < r) { const m = l + r >> 1; if (list[m][1][axis] < lo) l = m + 1; else r = m; }
      for (let i = l; i < list.length && list[i][1][axis] <= hi; i++) {
        const e = list[i]; if (near(e[1], a, b) < tol) join(k, e[0]);
      }
    };
    for (const [w, k] of items) for (let n = 1; n < w.points.length; n++) {
      const a = w.points[n - 1], b = w.points[n];
      if (a[1] === b[1] || a[0] === b[0]) {
        const horiz = a[1] === b[1], map = horiz ? rows : cols, axis = horiz ? 0 : 1, at = Math.round((horiz ? a[1] : a[0]) * 1e4);
        for (let d = -margin; d <= margin; d++) { const bucket = map.get(at + d); if (bucket) scanBucket(bucket, axis, a, b, k); }
      } else if (coords.size <= 32) {
        for (const [j, p] of coords) if (near(p, a, b) < tol) join(k, j);
      } else {
        if (!diagGrid) initDiag();
        const checkPt = idx => { if (near(diagCoords[idx], a, b) < tol) join(k, diagKeys[idx]); };
        const steps = Math.ceil(Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])) / diagCell);
        if (steps > 4 && steps < diagGrid.cells) {
          for (let s = 0; s < steps; s++) {
            const t0 = s / steps, t1 = (s + 1) / steps;
            const sx0 = a[0] + (b[0] - a[0]) * t0, sy0 = a[1] + (b[1] - a[1]) * t0;
            const sx1 = a[0] + (b[0] - a[0]) * t1, sy1 = a[1] + (b[1] - a[1]) * t1;
            diagGrid.query(Math.min(sx0, sx1) - tol, Math.min(sy0, sy1) - tol, Math.max(sx0, sx1) + tol, Math.max(sy0, sy1) + tol, checkPt);
          }
        } else diagGrid.query(Math.min(a[0], b[0]) - tol, Math.min(a[1], b[1]) - tol, Math.max(a[0], b[0]) + tol, Math.max(a[1], b[1]) + tol, checkPt);
        for (let i = 0; i < diagFallback.length; i++) checkPt(diagFallback[i]);
      }
    }
  }
  return Object.freeze({KINDS, GRID, isFrame, busGroup, isBus, busParts, busMembers, busWidth, busKind, busRange, busMalformed,
    busAlias, busSlots, busNetworks, joinSegments, repeatOf, repeatEntry, entryPort, entryPoint, busEntryEnd, hotspots, netSources});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleSchSemantics;
