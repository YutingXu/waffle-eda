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
    const sets = globalThis.WaffleGeometry.unionFind(buses.length), root = n => sets.find(n), nets = new Map();
    const on = (p, b) => b.points.some((q, n) => n && A().nearSegment(p, b.points[n - 1], q) < 1e-4);
    const ensure = n => { const r = root(n); let g = nets.get(r); if (!g) nets.set(r, g = {names: [], buses: buses.filter((_, k) => root(k) === r)}); return g; };
    buses.forEach((b, x) => buses.forEach((c, y) => { if (y > x && (b.points.some(p => on(p, c)) || c.points.some(p => on(p, b)))) sets.union(x, y); }));
    const place = (p, info) => { const n = buses.findIndex(b => on(p, b)); if (n >= 0) ensure(n).names.push(info); };
    for (const i of doc.items) {
      if (i.kind === "sheetsymbol") { for (const e of i.entries || []) if (isBus(e.name)) place(entryPoint(i, e), {name: e.name, item: i, entry: e}); }
      else if (NET_TAG.has(i.kind) && isBus(i.text)) place([i.x, i.y], {name: i.text.trim(), item: i});
    }
    if (includeUnnamed) for (let n = 0; n < buses.length; n++) ensure(n);
    return [...nets.values()];
  }
  const isFrame = i => i?.kind === "textframe" && i.role === "frame";
  const busEntryEnd = i => A().world([i.size || GRID, -(i.size || GRID)], i);
  const hotspots = i => i.kind === "busentry" ? [[i.x, i.y], busEntryEnd(i)] : i.kind === "bus" ? i.points.map(p => p.slice()) :
    i.kind === "sheetsymbol" ? (i.entries || []).map(e => entryPoint(i, e)) : i.kind === "harnessconnector" || i.kind === "signalharness" ? SH()?.hotspots(i) || [] :
    ["power", "port", "offsheet", "noerc", "directive"].includes(i.kind) ? [[i.x, i.y]] : [];
  const netSources = i => ["power", "port", "offsheet"].includes(i.kind) ? [[[i.x, i.y], !i.harnessType && i.text && !isBus(i.text) ? i.text : ""]] :
    i.kind === "sheetsymbol" ? (i.entries || []).map(e => [entryPoint(i, e), "", e.id]) : i.kind === "harnessconnector" ? SH()?.netSources(i) || [] : [];
  return Object.freeze({KINDS, GRID, isFrame, busGroup, isBus, busParts, busMembers, busWidth, busKind, busRange, busMalformed,
    busAlias, busSlots, busNetworks, repeatOf, repeatEntry, entryPort, entryPoint, busEntryEnd, hotspots, netSources});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleSchSemantics;
