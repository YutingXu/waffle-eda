"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// Pure, DOM-free schematic electrical semantics shared by the model, hierarchy compiler,
// signal model, and schematic authoring tools: object kinds, bus syntax and networks,
// multi-channel Repeat() syntax, connection hotspots, and net sources.
globalThis.WaffleSchSemantics = (() => {
  const Host = globalThis.WaffleKernelHost;
  const A = () => globalThis.Waffle;
  const SH = () => Host.get("harness");
  const KINDS = new Set(["power", "port", "offsheet", "sheetsymbol", "bus", "busentry", "harnessconnector", "signalharness", "noerc", "directive", "textframe", "image", "compilemask", "blanket"]);
  const GRID = 2.54;

  // Altium bus syntax D[0..7] (also D[7..0]); members D0..D7. KiCad bus groups
  // USB{DP DM} (or {DP, DM}; members may be vectors) have members USB.DP, USB.DM.
  const BUS = /^(.*?)\[(\d+)\.\.(\d+)\]$/;
  // A KiCad bus group -> {prefix, members}, or null. A brace after ~ ^ _ or $ is KiCad's overbar,
  // superscript, subscript or text variable, part of a name (~{RESET}, PHY{DATA ~{RESET}}).
  function busGroup(text) {
    const s = String(text ?? "").trim(), open = [];
    let at = -1;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "{") {
        const markup = i > 0 && "~^_$".includes(s[i - 1]);
        if (!markup) { if (at >= 0 || open.length) return null; at = i; }
        open.push(markup);
      } else if (s[i] === "}" && (!open.length || !open.pop() && i !== s.length - 1)) return null;
    }
    if (at < 0 || open.length) return null;
    const members = [];
    let name = "", depth = 0;
    for (const c of s.slice(at + 1, -1) + " ") {
      depth += c === "{" ? 1 : c === "}" ? -1 : 0;
      if (!depth && /[\s,]/.test(c)) { if (name) members.push(name); name = ""; } else name += c;
    }
    return members.length ? {prefix: s.slice(0, at).trim(), members} : null;
  }
  const isBus = text => typeof text === "string" && (BUS.test(text.trim()) || !!busGroup(text));
  function vector(m) {
    const a = +m[2], b = +m[3], step = a <= b ? 1 : -1, out = [];
    if (Math.abs(b - a) > 1023) return [];
    for (let n = a; ; n += step) { out.push([m[1] + n, n]); if (n === b) break; }
    return out;
  }
  // [[member, key]]: key is the vector index, or a group member's own name.
  function busParts(text) {
    const s = String(text || "").trim(), g = busGroup(s), m = BUS.exec(s);
    if (m && !g) return vector(m);
    if (!g) return [[s, s]];
    const pre = g.prefix ? g.prefix + "." : "";
    return g.members.flatMap(x => { const v = BUS.exec(x); return v ? vector(v).map(([n]) => [pre + n, n]) : [[pre + x, x]]; });
  }
  const busMembers = text => isBus(text) ? busParts(text).map(p => p[0]) : [String(text || "")];
  const busWidth = text => isBus(text) ? busParts(text).length : 1;
  const busKind = text => !isBus(text) ? "" : busGroup(text) ? "group" : "vector";
  function busRange(text) {
    const m = BUS.exec(String(text || "").trim());
    if (!m) return null;
    const a = +m[2], b = +m[3];
    if (Math.abs(b - a) > 1023) return null;
    return {base: m[1], a, b, lo: Math.min(a, b), hi: Math.max(a, b), width: Math.abs(b - a) + 1};
  }
  // Repeat(CH,1,4) on a sheet symbol; Repeat(SIG) on its entries.
  function repeatOf(symbol) {
    const m = /^\s*repeat\s*\(\s*([^,()]*?)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*\)\s*$/i.exec(symbol?.name || "");
    if (m) return {name: m[1] || "CH", from: +m[2], to: +m[3]};
    const r = symbol?.repeat;
    if (r && Number.isInteger(r.from) && Number.isInteger(r.to)) return {name: String(r.name || symbol.name || "CH"), from: r.from, to: r.to};
    return null;
  }
  const repeatEntry = name => /^\s*repeat\s*\(\s*([^()]+?)\s*\)\s*$/i.exec(name || "")?.[1] || null;
  // The child port an entry meets (Repeat(SIG): SIG).
  const entryPort = name => repeatEntry(name) || name;
  function busMalformed(text) {
    const s = String(text || "").trim();
    if (!s || isBus(s) || repeatEntry(s) || /^\s*repeat\s*\(/i.test(s)) return false;
    return /\[[^\]]*\.\.[^\]]*\]|\[\s*\]|\{\s*\}/.test(s) || s.split("[").length !== s.split("]").length || s.split("{").length !== s.split("}").length;
  }
  // Member pairs joined when two differently named buses meet: vectors by index (D[0..7] on DATA[0..15]:
  // D3 = DATA3), groups by member name (A{TX RX} on B{TX RX}).
  function busAlias(a, b) {
    if (!isBus(a) || !isBus(b) || busKind(a) !== busKind(b)) return [];
    const other = new Map(busParts(b).map(([n, k]) => [k, n]));
    return busParts(a).map(([n, k]) => [n, other.get(k)]).filter(([n, m]) => m && m !== n);
  }
  // Where each member of a bus sits in it as KiCad counts, in the order of busMembers: a vector's from its
  // low end (D[4..7] on Q[0..3]: D4 = Q0), a group's by member name. KiCad joins nothing to a vector of one.
  function busSlots(text) {
    const range = busRange(text);
    return range?.width === 1 ? [] : busParts(text).map(([, k]) => range ? k - range.lo : k);
  }
  function entryPoint(s, e) {
    const o = e.offset;
    return e.side === "right" ? [s.x + s.w, s.y + o] : e.side === "top" ? [s.x + o, s.y] : e.side === "bottom" ? [s.x + o, s.y + s.h] : [s.x, s.y + o];
  }
  // Buses joined by their vertices, with the bus names on them: net labels, ports, off sheet
  // connectors and sheet entries that sit on a bus segment. [{names:[{name, item, entry?}], buses}]
  function busNetworks(doc, {includeUnnamed = false} = {}) {
    const buses = doc.items.filter(i => i.kind === "bus" && i.points?.length > 1);
    if (!buses.length) return [];
    const sets = globalThis.WaffleGeometry.unionFind(buses.length), root = n => sets.find(n);
    const on = (p, b) => b.points.some((q, n) => n && A().nearSegment(p, b.points[n - 1], q) < 1e-4);
    buses.forEach((b, x) => buses.forEach((c, y) => { if (y > x && (b.points.some(p => on(p, c)) || c.points.some(p => on(p, b)))) sets.union(x, y); }));
    const nets = new Map();
    const place = (p, name) => { const n = buses.findIndex(b => on(p, b)); if (n < 0) return; const r = root(n); if (!nets.has(r)) nets.set(r, {names: [], buses: buses.filter((_, k) => root(k) === r)}); nets.get(r).names.push(name); };
    for (const i of doc.items) {
      if (i.kind === "sheetsymbol") { for (const e of i.entries || []) if (isBus(e.name)) place(entryPoint(i, e), {name: e.name, item: i, entry: e}); }
      else if (["netlabel", "port", "offsheet", "power"].includes(i.kind) && isBus(i.text)) place([i.x, i.y], {name: i.text.trim(), item: i});
    }
    if (includeUnnamed) for (let n = 0; n < buses.length; n++) {
      const r = root(n);
      if (!nets.has(r)) nets.set(r, {names: [], buses: buses.filter((_, k) => root(k) === r)});
    }
    return [...nets.values()];
  }
  const isFrame = i => i?.kind === "textframe" && i.role === "frame";
  function busEntryEnd(i) { const s = i.size || GRID; return A().world([s, -s], i); }
  // Connection points, used for snapping, wire termination and connectivity nodes.
  function hotspots(i) {
    switch (i.kind) {
      case "power": case "port": case "offsheet": case "noerc": case "directive": return [[i.x, i.y]];
      case "busentry": return [[i.x, i.y], busEntryEnd(i)];
      case "bus": return i.points.map(p => p.slice());
      case "sheetsymbol": return (i.entries || []).map(e => entryPoint(i, e));
      case "harnessconnector": case "signalharness": return SH()?.hotspots(i) || [];
      default: return [];
    }
  }
  // Electrical net identifiers: [point, name]; a blank name is an anonymous node (a sheet
  // entry, whose id comes third), so wires ending on it join and are not dangling.
  function netSources(i) {
    if (i.kind === "power" || i.kind === "port" || i.kind === "offsheet") {
      if (i.harnessType) return [[[i.x, i.y], ""]];
      return i.text && !isBus(i.text) ? [[[i.x, i.y], i.text]] : [[[i.x, i.y], ""]];
    }
    if (i.kind === "sheetsymbol") return (i.entries || []).map(e => [entryPoint(i, e), "", e.id]);
    if (i.kind === "harnessconnector") return SH()?.netSources(i) || [];
    return [];
  }

  return Object.freeze({
    KINDS, GRID, isFrame, busGroup, isBus, busParts, busMembers, busWidth, busKind, busRange, busMalformed,
    busAlias, busSlots, busNetworks, repeatOf, repeatEntry, entryPort, entryPoint, busEntryEnd, hotspots, netSources
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleSchSemantics;
