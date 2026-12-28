"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// Schematic place objects beyond parts, wires, junctions and net labels: power ports,
// ports, off-sheet connectors, sheet symbols with sheet entries, buses and bus entries,
// No ERC markers, text frames and notes, images, and the line/rectangle/arc/polygon
// drawing tools (stored as "graphic" items). Also part parameters with per-parameter
// visibility, and hop-over wire crossings as a sheet option.
//
// Stored formats (all coordinates in millimetres, y down, like every schematic item):
//   power      {kind,x,y,text,style,direction,showName?}   style: gnd|signal|earth|bar|arrow|circle|wave
//                                                         direction: 0 right, 1 up, 2 left, 3 down
//   port       {kind,x,y,text,io,width?,angle?}           io: unspecified|input|output|bidirectional
//   offsheet   {kind,x,y,text,angle?,io?}                 omitted io is unspecified
//   sheetsymbol{kind,x,y,w,h,name,sheet,file?,entries:[{id,name,side,offset,io}]}
//              x,y is the upper left corner; sheet is the child document id; side left|right|top|bottom
//              name "Repeat(CH,1,4)" (or repeat:{from,to}) makes a multi-channel symbol
//   bus        {kind,points,width?}
//   busentry   {kind,x,y,angle?,size?}                   from (x,y) to world([size,-size])
//   noerc      {kind,x,y}
//   textframe  {kind,x,y,w,h,text,note?,border?,fill?,size?}
//   textframe.role:"frame" is an organisational frame. Its existing text field is its title.
//   image      {kind,x,y,w,h,src}                          src: data:image/... URL
//   part.parameters {NAME:"value"} (read by the BOM), part.paramShow {NAME:true}
//   document.hopOvers true draws hop-overs at unjoined wire crossings.
globalThis.WaffleSchObjects = (() => {
  const A = Waffle;
  const KINDS = new Set(["power", "port", "offsheet", "sheetsymbol", "bus", "busentry", "harnessconnector", "signalharness", "noerc", "directive", "textframe", "image", "compilemask", "blanket"]);
  const DIRECTIVE_TYPES = ["netClass", "diffPair", "rule", "parameterSet"];
  const DIRECTIVE_COLORS = {netClass:"#0e7490", diffPair:"#6d28d9", rule:"#b45309", parameterSet:"#334155"};
  const NOERC_SYMBOLS = ["cross", "thinCross", "triangle", "circle", "checkbox"];
  const SH = () => globalThis.WaffleSchHarness;
  const POWER = {circle:0, arrow:1, bar:2, wave:3, gnd:4, signal:5, earth:6};
  const POWER_TITLES = {gnd:"Power ground", signal:"Signal ground", earth:"Earth", bar:"Bar", arrow:"Arrow", circle:"Circle", wave:"Wave"};
  const IO = ["unspecified", "input", "output", "bidirectional"];
  const SIDES = ["left", "right", "top", "bottom"];
  const INK = {power:"#800000", port:"#800000", portFill:"#ffff80", portText:"#800000", wire:"#000080", bus:"#000080",
    sheet:"#800000", sheetFill:"#f4f1c8", entry:"#800000", entryFill:"#ffff80", noerc:"#ff0000", frame:"#000000",
    note:"#b39d00", noteFill:"#ffffd5", text:"#000080", select:"#00a000"};
  const FONT = '"Times New Roman", Times, serif', SIZE = 2.032, GRID = 2.54;
  const SCH = () => globalThis.WaffleSchAppearance;

  // ------------------------------------------------------------------ names
  // Altium bus syntax D[0..7] (also D[7..0]); members D0..D7. KiCad bus groups
  // USB{DP DM} (or {DP, DM}; members may be vectors) have members USB.DP, USB.DM.
  const BUS = /^(.*?)\[(\d+)\.\.(\d+)\]$/;
  // A KiCad bus group -> {prefix, members}, or null. A brace after ~ ^ _ or $ is KiCad's overbar,
  // superscript, subscript or text variable, part of a name (~{RESET}, PHY{DATA ~{RESET}}).
  function group(text) {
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
  const isBus = text => typeof text === "string" && (BUS.test(text.trim()) || !!group(text));
  function vector(m) {
    const a = +m[2], b = +m[3], step = a <= b ? 1 : -1, out = [];
    if (Math.abs(b - a) > 1023) return [];
    for (let n = a; ; n += step) {out.push([m[1] + n, n]); if (n === b) break;}
    return out;
  }
  // [[member, key]]: key is the vector index, or a group member's own name.
  function busParts(text) {
    const s = String(text || "").trim(), g = group(s), m = BUS.exec(s);
    if (m && !g) return vector(m);
    if (!g) return [[s, s]];
    const pre = g.prefix ? g.prefix + "." : "";
    return g.members.flatMap(x => {const v = BUS.exec(x); return v ? vector(v).map(([n]) => [pre + n, n]) : [[pre + x, x]];});
  }
  const busMembers = text => isBus(text) ? busParts(text).map(p => p[0]) : [String(text || "")];
  const busWidth = text => isBus(text) ? busParts(text).length : 1;
  const busKind = text => !isBus(text) ? "" : group(text) ? "group" : "vector";
  function busRange(text) {
    const m = BUS.exec(String(text || "").trim());
    if (!m) return null;
    const a = +m[2], b = +m[3];
    if (Math.abs(b - a) > 1023) return null;
    return {base:m[1], a, b, lo:Math.min(a, b), hi:Math.max(a, b), width:Math.abs(b - a) + 1};
  }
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
  // Buses joined by their vertices, with the bus names on them: net labels, ports, off sheet
  // connectors and sheet entries that sit on a bus segment. [{names:[{name, item, entry?}], buses}]
  function busNetworks(doc, {includeUnnamed=false} = {}) {
    const buses = doc.items.filter(i => i.kind === "bus" && i.points?.length > 1);
    if (!buses.length) return [];
    const up = buses.map((_, n) => n), root = n => {while (up[n] !== n) n = up[n] = up[up[n]]; return n;};
    const on = (p, b) => b.points.some((q, n) => n && A.nearSegment(p, b.points[n - 1], q) < 1e-4);
    buses.forEach((b, x) => buses.forEach((c, y) => {if (y > x && (b.points.some(p => on(p, c)) || c.points.some(p => on(p, b)))) up[root(y)] = root(x);}));
    const nets = new Map();
    const place = (p, name) => {const n = buses.findIndex(b => on(p, b)); if (n < 0) return; const r = root(n); if (!nets.has(r)) nets.set(r, {names:[], buses:buses.filter((_, k) => root(k) === r)}); nets.get(r).names.push(name);};
    for (const i of doc.items) {
      if (i.kind === "sheetsymbol") {for (const e of i.entries || []) if (isBus(e.name)) place(entryPoint(i, e), {name:e.name, item:i, entry:e});}
      else if (["netlabel", "port", "offsheet", "power"].includes(i.kind) && isBus(i.text)) place([i.x, i.y], {name:i.text.trim(), item:i});
    }
    if (includeUnnamed) for (let n = 0; n < buses.length; n++) {
      const r = root(n);
      if (!nets.has(r)) nets.set(r, {names:[], buses:buses.filter((_, k) => root(k) === r)});
    }
    return [...nets.values()];
  }
  // Repeat(CH,1,4) on a sheet symbol; Repeat(SIG) on its entries.
  function repeatOf(symbol) {
    const m = /^\s*repeat\s*\(\s*([^,()]*?)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*\)\s*$/i.exec(symbol?.name || "");
    if (m) return {name:m[1] || "CH", from:+m[2], to:+m[3]};
    const r = symbol?.repeat;
    if (r && Number.isInteger(r.from) && Number.isInteger(r.to)) return {name:String(r.name || symbol.name || "CH"), from:r.from, to:r.to};
    return null;
  }
  const repeatEntry = name => /^\s*repeat\s*\(\s*([^()]+?)\s*\)\s*$/i.exec(name || "")?.[1] || null;
  // The child port an entry meets (Repeat(SIG): SIG).
  const entryPort = name => repeatEntry(name) || name;

  // ------------------------------------------------------------------ geometry
  function entryPoint(s, e) {
    const o = e.offset;
    return e.side === "right" ? [s.x + s.w, s.y + o] : e.side === "top" ? [s.x + o, s.y] : e.side === "bottom" ? [s.x + o, s.y + s.h] : [s.x, s.y + o];
  }
  // A sheet symbol or harness connector while an edit or a grip changes its size or its entries. set(change) changes the
  // box as it was at the start, with entries of its own; the lines on it follow and session answers for the nets, as in a move.
  function reshaping(doc, defs, box) {
    const session = WaffleEditSelection.translation(doc, defs || new Map(), [box], {apart:true});
    const places = () => {
      const spots = hotspots(box), entries = box.entries || [], pins = spots.length - entries.length;
      return new Map(spots.map((at, n) => [entries[n - pins]?.id ?? "", at]));
    };
    const was = places();
    let to = null;
    return {session, set:change => session.turn(() => {
      if (box.entries) box.entries = box.entries.map(e => ({...e}));
      change(box);
      const now = places();
      to = new Map([...was].map(([id, at]) => [A.pointKey(at), now.get(id) || at]));
    }, at => to.get(A.pointKey(at)), true)};
  }
  const entryAngle = side => ({left:0, right:180, top:90, bottom:270})[side] ?? 0;
  function busEntryEnd(i) {const s = i.size || GRID; return A.world([s, -s], i);}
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
  // entry, whose id comes third), so wires ending on it join and are not dangling. Used by Waffle.connectivity
  // and the ERC graph alike, so both see the same nets.
  function netSources(i) {
    if (i.kind === "power" || i.kind === "port" || i.kind === "offsheet") {
      if (i.harnessType) return [[[i.x, i.y], ""]];
      return i.text && !isBus(i.text) ? [[[i.x, i.y], i.text]] : [[[i.x, i.y], ""]];
    }
    if (i.kind === "sheetsymbol") return (i.entries || []).map(e => [entryPoint(i, e), "", e.id]);
    if (i.kind === "harnessconnector") return SH()?.netSources(i) || [];
    return [];
  }
  // A local frame for drawing objects that turn in 90° steps.
  function frame(i) {return {x:i.x, y:i.y, angle:i.kind === "power" ? -(i.direction || 0) * 90 : i.angle || 0};}
  const powerPaint = (i, ink) => ({type:"power", style:POWER[i.style] ?? 2, direction:i.direction || 0, showName:i.showName !== false,
    family:"Times New Roman", size:SIZE, ink:ink || INK.power});
  const globalLabelWidths = new Map();
  let labelMetrics;
  function globalLabelWidth(name) {
    if (globalLabelWidths.has(name)) return globalLabelWidths.get(name);
    // Measure at a larger font size so browser font-size quantization doesn't
    // clip wide names. Headless drawing has a conservative em-width fallback.
    if (labelMetrics === undefined) labelMetrics = globalThis.document?.createElement?.("canvas")?.getContext?.("2d") || null;
    let width = String(name || "").length * SIZE * .9;
    if (labelMetrics) {
      labelMetrics.font = "100px " + FONT;
      width = labelMetrics.measureText(name).width * SIZE * .009;
    }
    if (globalLabelWidths.size >= 512) globalLabelWidths.clear();
    globalLabelWidths.set(name, width);
    return width;
  }
  function chevronPoints(w, t, left, right) {
    const pts = [[left ? t : 0, -t], [right ? w - t : w, -t]];
    if (right) pts.push([w, 0]);
    pts.push([right ? w - t : w, t], [left ? t : 0, t]);
    if (left) pts.push([0, 0]);
    return pts;
  }
  function portShape(i) {
    const h = 2.54, t = h / 2, io = A.offsheetIO(i.io);
    // The wire meets the left end. An input points into the sheet (at the wire), an output away.
    const left = io === "input" || io === "bidirectional", right = io === "output" || io === "bidirectional";
    const globalLabel = i.kind === "offsheet";
    const w = globalLabel ? globalLabelWidth(i.text) + 2 + t * (Number(left) + Number(right)) : i.width || textWidth(i.text) + 2.6;
    return {w, h, points:chevronPoints(w, t, left, right), textX:globalLabel ? (w + (Number(left) - Number(right)) * t) / 2 : w / 2};
  }
  const textWidth = (text, size = SIZE) => String(text || "").length * size * .62;
  // A rule's figures are drawn in the project's unit, close to it ("0.2mm", "8mil").
  const page = () => globalThis.WaffleNavHost, shownUnit = () => A.units.normal(page()?.units?.()), short = mm => A.units.value(mm, shownUnit()) + shownUnit();
  const RULE_TAGS = {
    width: r => "Width" + ((r.preferred ?? r.min) != null ? " " + short(r.preferred ?? r.min) : ""),
    clearance: r => "Clr" + (r.gap != null ? " " + short(r.gap) : ""),
    diffPairsRouting: r => { const w = r.widthPreferred ?? r.widthMin, g = r.gapPreferred ?? r.gapMin; return "Diff" + (w == null ? "" : " " + (g == null ? short(w) : A.units.value(w, shownUnit()) + "/" + short(g))); },
    length: r => "Len" + (r.max != null ? " ≤" + short(r.max) : ""),
    matchedLengths: r => "Match ±" + short(r.tolerance ?? 0.254)
  };
  function directiveText(i) {
    if (typeof i.text === "string" && i.text.trim()) return i.text.trim();
    const parts = [];
    if (i.netClass) parts.push("Class: " + i.netClass);
    const pair = i.diffPair || (i.directiveKind === "diffPair" ? i.signal : "");
    if (i.directiveKind === "diffPair" || i.diffPair || i.polarity === 1 || i.polarity === -1) {
      const pol = i.polarity === 1 ? " (+)" : i.polarity === -1 ? " (−)" : "";
      parts.push((pair ? "Diff: " + pair : "Diff Pair") + pol);
    } else if (i.signal) parts.push("Sig: " + i.signal);
    if (Array.isArray(i.rules) && i.rules.length) {
      const r = i.rules[0], tag = r.name || RULE_TAGS[r.type]?.(r) || r.type || "Rule";
      parts.push(tag + (i.rules.length > 1 ? " +" + (i.rules.length - 1) : ""));
    }
    if (!parts.length && Array.isArray(i.tags) && i.tags.length) parts.push(i.tags.join(", "));
    return parts.join(" · ") || {netClass:"Net Class", diffPair:"Diff Pair", rule:"PCB Rule"}[i.directiveKind] || "Directive";
  }
  function directiveShape(i) {
    const label = directiveText(i), stem = 2.0, h = 2.6, w = Math.max(4.5, textWidth(label, SIZE * .82) + 2.4);
    return {label, stem, h, w};
  }
  const isFrame = i => i?.kind === "textframe" && i.role === "frame";
  const frameBounds = i => [Math.min(i.x, i.x + i.w), Math.min(i.y, i.y + i.h), Math.max(i.x, i.x + i.w), Math.max(i.y, i.y + i.h)];
  const rectContains = (b, r, eps = 1e-6) => b[0] >= r[0] - eps && b[1] >= r[1] - eps && b[2] <= r[2] + eps && b[3] <= r[3] + eps;
  const ringDist = (ring, pt) => ring.reduce((d, a, k) => Math.min(d, A.nearSegment(pt, a, ring[(k + 1) % ring.length])), Infinity);
  function box(i) {
    const B = pts => A.bounds(pts);
    switch (i.kind) {
      case "power": {
        const S = SCH(); if (S?.labelBox) return S.labelBox({...i, schPaint:powerPaint(i)});
        return [i.x - 2, i.y - 2, i.x + 2, i.y + 2];
      }
      case "port": {
        const s = portShape(i), f = frame(i);
        return B([[0, -s.h / 2], [s.w, -s.h / 2], [s.w, s.h / 2], [0, s.h / 2]].map(p => A.world(p, f)));
      }
      case "offsheet": {
        const f = {x:i.x, y:i.y, angle:A.offsheetAngle(i)};
        if (A.offsheetIO(i.io) === "unspecified") {
          if (i.schPaint?.offSheet && SCH()?.labelBox) return SCH().labelBox(i);
          const w = 2.6 + textWidth(i.text);
          return B([[0, -1.3], [w, -1.3], [w, 1.3], [0, 1.3]].map(p => A.world(p, f)));
        }
        const b = B(portShape(i).points.map(p => A.world(p, f)));
        const original = i.schPaint?.offSheet && SCH()?.labelBox(i);
        return original ? [Math.min(b[0], original[0]), Math.min(b[1], original[1]), Math.max(b[2], original[2]), Math.max(b[3], original[3])] : b;
      }
      case "sheetsymbol": {
        const b = [i.x, i.y - SIZE * 1.4, i.x + i.w, i.y + i.h + SIZE * 1.6];
        b[2] = Math.max(b[2], i.x + textWidth(i.name || "") + 1, i.x + textWidth(fileLabel(i)) + 1);
        return b;
      }
      case "bus": {const b = A.bounds(i.points), r = (i.width || .6) / 2 + .2; return [b[0] - r, b[1] - r, b[2] + r, b[3] + r];}
      case "busentry": {const e = busEntryEnd(i); return [Math.min(i.x, e[0]) - .2, Math.min(i.y, e[1]) - .2, Math.max(i.x, e[0]) + .2, Math.max(i.y, e[1]) + .2];}
      case "harnessconnector": case "signalharness": return SH()?.box(i) || [i.x - .5, i.y - .5, i.x + .5, i.y + .5];
      case "noerc": return [i.x - .9, i.y - .9, i.x + .9, i.y + .9];
      case "directive": {
        const s = directiveShape(i), f = frame(i), r = s.h / 2;
        return B([[-.5, -r], [s.stem + s.w, -r], [s.stem + s.w, r], [-.5, r]].map(p => A.world(p, f)));
      }
      case "image": if (i.asset && globalThis.WaffleNotebookImages) return WaffleNotebookImages.bounds(i);
      // Earlier projects store upright images as inline data.
      case "textframe": case "compilemask": return frameBounds(i);
      case "blanket": return Array.isArray(i.points) && i.points.length >= 3 ? A.bounds(i.points) : frameBounds(i);
      default: return [i.x - .5, i.y - .5, i.x + .5, i.y + .5];
    }
  }
  function itemAuthoredBounds(i, defs) {
    if (SIZED.has(i.kind)) return hasEntries(i) ? frameBounds(i) : box(i);
    if (i.kind === "busentry") return A.bounds(hotspots(i));
    if (i.kind === "part" || i.points) return A.bounds(A.itemPoints(i, defs?.get?.(i.def), "schematic"));
    if (Number.isFinite(i.x) && Number.isFinite(i.y)) return [i.x, i.y, i.x, i.y];
    return null;
  }
  const maskCache = new WeakMap(), EMPTY_MASK = new Set();
  // Enabled compile masks exclude enclosed schematic items from connectivity, ERC, ECO and BOM.
  function maskedIds(doc, defs) {
    if (!doc || doc.kind !== "schematic" || !Array.isArray(doc.items)) return EMPTY_MASK;
    const ver = globalThis.WaffleJournal?.documentVersions?.(doc);
    if (ver) {
      const hit = maskCache.get(doc);
      if (hit && hit.itemsVer === ver.items && hit.libVer === ver.library && hit.items === doc.items && hit.len === doc.items.length && hit.defs === defs) return hit.set;
    }
    const cache = set => { if (ver) maskCache.set(doc, {itemsVer: ver.items, libVer: ver.library, items: doc.items, len: doc.items.length, defs, set}); return set; };
    const masks = [];
    for (const i of doc.items) if (i.kind === "compilemask" && i.enabled !== false && i.w > 0 && i.h > 0) masks.push(frameBounds(i));
    if (!masks.length) return cache(EMPTY_MASK);
    const out = new Set();
    for (const i of doc.items) {
      if (i.kind === "compilemask" || i.kind === "blanket") continue;
      const b = itemAuthoredBounds(i, defs);
      if (b && masks.some(rect => rectContains(b, rect))) out.add(i.id);
    }
    return cache(out);
  }
  // Compile masks for a format that has none (KiCad, EAGLE, EasyEDA; Altium writes its own record).
  // The objects a mask covers are written so the target compiles what Waffle does: wires, buses, bus
  // entries, labels, ports, power ports and off-sheet connectors as plain drawing (graphic and label
  // items), junctions and No ERC markers not at all, and parts without the pins of their masked units.
  // A masked sheet symbol's entries do not connect, but its child sheet is still compiled
  // (hierarchy.js): a format with sheets ({sheets: true}) writes it without entries and draws them, and
  // a format without draws the whole symbol. The mask is a dashed outline with its caption, which says
  // when the mask is off, as the editor does (maskCaption).
  // maskedExport(docs, defs) is one export's plan for every document of the project, so that the units of
  // one reference agree across sheets and each sheet's mask is found once; of(doc) gives a sheet's part
  // of it: ids, plan(item) (null for an object written as usual), partDef and offBoard.
  const MASK_DRAWN = new Set(["wire", "bus", "busentry", ...A.NET_TAG_KINDS]);
  const MASK_DROPPED = new Set(["junction", "noerc"]);
  const MASK_REASON = {
    drawn: "Inside a compile mask, which this format does not have: written as drawing without connections.",
    pinless: "Inside a compile mask, which this format does not have: written without pins or connections.",
    dropped: "Inside a compile mask, which this format does not have: not written.",
    sheet: "Inside a compile mask, which this format does not have: written without its entries, which are drawn and not connected. Its child sheet is still compiled, as in Waffle.",
    flatSheet: "Inside a compile mask, which this format does not have: drawn, with its entries as text. This format has no sheet symbols: the child sheet's ports join nets by name, as they do without a mask.",
    mask: "This format has no compile mask: written as a dashed outline with its caption."};
  const maskCaption = i => (i.text || "Compile Mask") + (i.enabled === false ? " (off)" : "");
  function maskedExport(docs, defs, {sheets = false} = {}) {
    // A sheet without a mask item has nothing masked, so only a sheet with one is searched.
    const masked = new Map(docs.filter(d => d.kind === "schematic").map(d => [d, d.items.some(i => i.kind === "compilemask") ? maskedIds(d, defs) : EMPTY_MASK]));
    const line = (id, points, extra) => ({id, kind: "graphic", points: points.map(p => [...p]), ...extra});
    const caption = (id, text, x, y) => ({id, kind: "label", text: String(text), x, y});
    const rect = i => { const [x0, y0, x1, y1] = frameBounds(i); return [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]; };
    // The units of a multi-unit reference are one part; any other part stands alone.
    const keyOf = (d, i) => (A.unitCount(defs.get(i.def)) || 1) > 1 && i.ref && !i.ref.includes("?") ? "ref " + i.ref : "item " + d.id + "/" + i.id;
    const refs = new Map();
    for (const [d, ids] of masked) for (const i of d.items) if (i.kind === "part") {
      const k = keyOf(d, i), r = refs.get(k) || {masked: new Set(), live: false};
      if (ids.has(i.id)) r.masked.add(A.unitOf(i) || 1); else r.live = true;
      refs.set(k, r);
    }
    function drawing(i) {
      if (i.points) return [line(i.id, i.points)];
      if (i.kind === "busentry") return [line(i.id, [[i.x, i.y], busEntryEnd(i)])];
      return i.text ? [caption(i.id, i.text, i.x, i.y)] : [];
    }
    function sheetSymbol(i) {
      const entries = (i.entries || []).map(e => caption(i.id + "/" + e.id, e.name, ...entryPoint(i, e)));
      return sheets ? {as: "sheet", reason: MASK_REASON.sheet, items: entries} : {as: "drawn", reason: MASK_REASON.flatSheet,
        items: [line(i.id, rect(i), {closed: true}), caption(i.id + "/name", i.name || "Sheet", i.x, frameBounds(i)[1] - .7), ...entries]};
    }
    // The definition every unit of a part is written with, under its own id so a writer keeps it apart
    // from the full one: without the pins of its masked units, and with the pins every unit shares
    // (part 0) given to each live unit instead, so a masked unit has no pin at all. Waffle compiles the
    // shared pins through the live units only. With no live unit the part has no pins. One per definition
    // and set of masked units, for this export.
    const partDefs = new Map();
    function partDef(r, def) {
      if (!r?.masked.size || !def?.symbol) return def;
      const n = A.unitCount(def) || 1, units = [...r.masked].sort((a, b) => a - b), key = def.id + "/masked" + (r.live ? ":" + units.join(",") : "");
      const live = Array.from({length: n}, (_, k) => k + 1).filter(u => !r.masked.has(u));
      if (!partDefs.has(key)) partDefs.set(key, {...def, id: key,
        symbol: {...def.symbol, pins: r.live ? def.symbol.pins.flatMap(p => !(p.part > 0) && n > 1 ? live.map(u => ({...p, part: u})) : r.masked.has(p.part) ? [] : [p]) : []}});
      return partDefs.get(key);
    }
    function of(doc) {
      const ids = masked.get(doc);
      function plan(i) {
        if (i.kind === "compilemask") return {as: "drawn", reason: MASK_REASON.mask,
          items: [line(i.id, rect(i), {closed: true, dash: true}), caption(i.id + "/name", maskCaption(i), frameBounds(i)[0], frameBounds(i)[1] - .7)]};
        if (!ids.has(i.id)) return null;
        if (i.kind === "part") return {as: "pinless", reason: MASK_REASON.pinless};
        if (i.kind === "sheetsymbol") return sheetSymbol(i);
        if (MASK_DROPPED.has(i.kind)) return {as: "dropped", reason: MASK_REASON.dropped};
        return MASK_DRAWN.has(i.kind) ? {as: "drawn", reason: MASK_REASON.drawn, items: drawing(i)} : null;
      }
      return {ids, plan, partDef: (i, def) => partDef(refs.get(keyOf(doc, i)), def),
        // Every unit of the part is masked: the formats that can keep it off the BOM and board do.
        offBoard: i => refs.get(keyOf(doc, i))?.live === false};
    }
    return {of};
  }
  function pointInRing(pt, poly) {
    let hit = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) hit = !hit;
    }
    return hit;
  }
  function blanketEdges(b) {
    if (Array.isArray(b?.points) && b.points.length >= 3) return b.points;
    const [x0, y0, x1, y1] = frameBounds(b);
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  }
  const blanketPerimeter = (b, pt, tol = 1e-3) => !!b && !!pt && ringDist(blanketEdges(b), pt) <= tol;
  function blanketContains(b, pt) {
    if (!b || !pt) return false;
    const eps = 1e-6;
    if (Array.isArray(b.points) && b.points.length >= 3) return blanketPerimeter(b, pt, 1e-4) || pointInRing(pt, b.points);
    const [x0, y0, x1, y1] = frameBounds(b);
    return pt[0] >= x0 - eps && pt[0] <= x1 + eps && pt[1] >= y0 - eps && pt[1] <= y1 + eps;
  }
  function segmentsCross(a, b, c, d) {
    const eps = 1e-6;
    if (Math.max(a[0], b[0]) < Math.min(c[0], d[0]) - eps || Math.max(c[0], d[0]) < Math.min(a[0], b[0]) - eps ||
        Math.max(a[1], b[1]) < Math.min(c[1], d[1]) - eps || Math.max(c[1], d[1]) < Math.min(a[1], b[1]) - eps) return false;
    const cross = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
    const o1 = cross(a, b, c), o2 = cross(a, b, d), o3 = cross(c, d, a), o4 = cross(c, d, b);
    if ((o1 > eps && o2 < -eps || o1 < -eps && o2 > eps) && (o3 > eps && o4 < -eps || o3 < -eps && o4 > eps)) return true;
    return A.nearSegment(c, a, b) <= eps || A.nearSegment(d, a, b) <= eps || A.nearSegment(a, c, d) <= eps || A.nearSegment(b, c, d) <= eps;
  }
  // Nets and wires covered by a blanket (reused by signals.js and ERC/ECO rule directives).
  function blanketNets(doc, defs, blanket, conn = null, masked = null) {
    const nets = new Set(), wireIds = new Set(), items = [];
    if (!doc || !blanket) return {nets, wireIds, items};
    const c = conn || A.connectivity(doc, defs || new Map());
    const mask = masked ?? maskedIds(doc, defs);
    const ring = blanketEdges(blanket);
    const addBusOrNet = name => { for (const m of isBus(name) ? busMembers(name) : [name]) if (m) nets.add(m); };
    const wireIntersects = pts => pts.some(p => blanketContains(blanket, p)) || pts.some((q, n) => n > 0 && ring.some((a, k) => segmentsCross(pts[n - 1], q, a, ring[(k + 1) % ring.length])));
    let busNetsByBus = null;
    for (const i of doc.items) {
      if (i === blanket || i.id === blanket.id || i.kind === "blanket" || i.kind === "compilemask" || mask.has(i.id)) continue;
      if (i.kind === "wire" && !A.isImplicitWire?.(i) && i.points?.length >= 2) {
        if (wireIntersects(i.points)) {
          wireIds.add(i.id); items.push(i);
          const n = c.byWire?.get(i.id) || i.net;
          if (n) nets.add(n);
        }
      } else if (i.kind === "bus" && i.points?.length >= 2) {
        if (wireIntersects(i.points)) {
          items.push(i);
          if (!busNetsByBus) {
            busNetsByBus = new Map();
            for (const bn of busNetworks(doc)) for (const b of bn.buses) busNetsByBus.set(b, bn);
          }
          for (const n of busNetsByBus.get(i)?.names || []) if (!mask.has(n.item?.id)) addBusOrNet(n.name);
        }
      } else if (i.kind === "part") {
        const def = defs?.get?.(i.def);
        let hitPart = false;
        for (const pin of A.pins(i, def, "schematic")) {
          if (pin.hidden || !blanketContains(blanket, pin.at)) continue;
          const n = c.byPin?.get(i.id + "/" + pin.number);
          if (n) nets.add(n);
          hitPart = true;
        }
        if (hitPart) items.push(i);
      } else if ((i.kind === "netlabel" || i.kind === "power" || i.kind === "port" || i.kind === "offsheet") && i.text) {
        if (blanketContains(blanket, [i.x, i.y])) { addBusOrNet(i.text); items.push(i); }
      }
    }
    return {nets, wireIds, items};
  }
  // Membership uses authored geometry: labels and ports attach at their anchor; captions do not
  // change the owner of a symbol. A crossing wire or a partially enclosed symbol stays outside.
  function frameContents(doc, frame, defs, candidates = doc.items) {
    const rect = frameBounds(frame), eps = 1e-6;
    return candidates.filter(i => {
      if (i === frame || i.id === frame.id || A.isImplicitWire?.(i)) return false;
      const b = itemAuthoredBounds(i, defs);
      if (!b || !rectContains(b, rect, eps)) return false;
      return !isFrame(i) || b.some((n, k) => Math.abs(n - rect[k]) > eps);
    });
  }
  const blanketLabel = i => i.text || [i.netClass && "Class: " + i.netClass, i.diffPair && "Diff: " + i.diffPair, i.signal && "Sig: " + i.signal].filter(Boolean).join(" · ") || "Blanket";
  function hit(i, p, tol) {
    if (isFrame(i) || i.kind === "compilemask" || i.kind === "blanket") {
      if (i.kind === "blanket" && Array.isArray(i.points) && i.points.length >= 3) return ringDist(i.points, p);
      const [x,y,r,b] = frameBounds(i), [px,py] = p;
      const title = i.kind === "blanket" ? blanketLabel(i) : (i.text || (i.kind === "compilemask" ? "Compile Mask" : ""));
      if (px >= x && px <= r && py >= y && py <= b) {
        if (title && px <= x + Math.min(r - x, textWidth(title, SIZE * .88) + 4.0) && py <= y + Math.min(b - y, 1.0 + SIZE * .88 * 1.75)) return 0;
        return Math.min(px-x, r-px, py-y, b-py);
      }
    }
    if (i.asset && i.kind === "image" && globalThis.WaffleNotebookImages) return WaffleNotebookImages.hit(i,p);
    if (i.kind === "bus") {
      let d = Infinity;
      for (let n = 1; n < i.points.length; n++) d = Math.min(d, A.nearSegment(p, i.points[n - 1], i.points[n]));
      return d - (i.width || .6) / 2;
    }
    if (i.kind === "busentry") return A.nearSegment(p, [i.x, i.y], busEntryEnd(i));
    if (i.kind === "harnessconnector" || i.kind === "signalharness") return SH()?.hit(i, p, tol) ?? Infinity;
    if (i.kind === "sheetsymbol") {
      for (const e of i.entries || []) {const q = entryPoint(i, e); if (Math.hypot(p[0] - q[0], p[1] - q[1]) <= tol) return 0;}
    }
    const b = box(i);
    return Math.hypot(Math.max(b[0] - p[0], p[0] - b[2], 0), Math.max(b[1] - p[1], p[1] - b[3], 0));
  }
  // The sheet entry under a point, for P A and double-click.
  function entryBox(symbol, e) {
    const [x,y] = entryPoint(symbol, e), f = {x, y, angle:entryAngle(e.side)};
    const label = textWidth(e.name, SIZE * .85), w = Math.max(3.2, label + 2.2) + .6 + label;
    return A.bounds([[0,-1],[w,-1],[w,1],[0,1]].map(p => A.world(p, f)));
  }
  function entryAt(symbol, p, tol = 1) {
    for (const e of symbol.entries || []) {const q = entryPoint(symbol, e); if (Math.hypot(p[0] - q[0], p[1] - q[1]) <= tol) return e;}
    for (const e of symbol.entries || []) {
      const b = entryBox(symbol, e);
      if (p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3]) return e;
    }
    return null;
  }
  // Where a click lands on a symbol's border: side and offset snapped to the grid.
  function edgeAt(s, p, grid = GRID) {
    const d = {left:Math.abs(p[0] - s.x), right:Math.abs(p[0] - s.x - s.w), top:Math.abs(p[1] - s.y), bottom:Math.abs(p[1] - s.y - s.h)};
    const side = Object.keys(d).sort((a, b) => d[a] - d[b])[0], span = side === "left" || side === "right" ? s.h : s.w;
    const raw = side === "left" || side === "right" ? p[1] - s.y : p[0] - s.x;
    const offset = Math.min(span - grid, Math.max(grid, Math.round(raw / grid) * grid));
    return {side, offset, distance:d[side]};
  }

  // ------------------------------------------------------------------ component kinds
  // Altium's Component Type (SchDoc COMPONENTKIND 0-6), kept on the part or its definition.
  // Graphical parts are drawings (no netlist, ERC or BOM); mechanical parts go to the board
  // but not into nets, ERC or the BOM; net ties join nets on purpose.
  const COMPONENT_KINDS = ["standard", "mechanical", "graphical", "netTie", "netTieNoBom", "standardNoBom", "jumper"];
  function componentKind(item, def) {
    const raw = item?.componentKind ?? def?.componentKind;
    if (Number.isInteger(raw)) return COMPONENT_KINDS[raw] || "standard";
    const k = String(raw ?? "").replace(/[\s_()-]+/g, "").toLowerCase();
    return COMPONENT_KINDS.find(c => c.toLowerCase() === k) || (/^\d$/.test(k) ? COMPONENT_KINDS[+k] : null) || "standard";
  }
  const notElectrical = (item, def) => ["graphical", "mechanical"].includes(componentKind(item, def));

  // ------------------------------------------------------------------ drag to size
  // Grips on a selected sheet symbol, text frame or image: corners and edge midpoints.
  const hasEntries = i => i?.kind === "sheetsymbol" || i?.kind === "harnessconnector";
  const SIZED = new Set(["sheetsymbol", "harnessconnector", "textframe", "image", "compilemask", "blanket"]);
  function grips(i) {
    if (i?.asset && i.angle && globalThis.WaffleNotebookImages) return WaffleNotebookImages.grips(i);
    if (i?.kind === "blanket" && Array.isArray(i.points) && i.points.length >= 3) return [];
    if (i?.math === true || i?.ink != null || !SIZED.has(i?.kind) || !(i.w > 0 && i.h > 0)) return [];
    const out = [];
    for (const v of [0, .5, 1]) for (const u of [0, .5, 1]) if (u !== .5 || v !== .5) out.push({u, v, at:[i.x + u * i.w, i.y + v * i.h]});
    return out;
  }
  const r6 = v => Math.round(v * 1e6) / 1e6;
  // Entries on one side keep their order and grid pitch and stay inside the side.
  function reflow(s, grid = GRID) {
    for (const side of SIDES) {
      const list = (s.entries || []).filter(e => e.side === side).sort((a, b) => a.offset - b.offset);
      const span = side === "left" || side === "right" ? s.h : s.w;
      let prev = -Infinity;
      for (const e of list) {e.offset = r6(Math.max(prev + grid, Math.min(span - grid, Math.max(grid, Math.round(e.offset / grid) * grid)))); prev = e.offset;}
      let next = Infinity;
      for (const e of list.reverse()) {if (e.offset > Math.min(next - grid, span - grid)) e.offset = r6(Math.max(grid, Math.min(next - grid, span - grid))); next = e.offset;}
    }
    return s;
  }
  const reflowBox = box => box.kind === "harnessconnector" ? SH()?.reflow(box) : reflow(box);
  // The smallest size that holds the entries on the grid.
  function minSize(s, grid = GRID) {
    const n = side => (s.entries || []).filter(e => e.side === side).length;
    return [Math.max(grid * 2, (Math.max(n("top"), n("bottom")) + 1) * grid), Math.max(grid * 2, (Math.max(n("left"), n("right")) + 1) * grid)];
  }
  // A resize session when `p` is on a grip of `i` (editor drag): move(p, grid), cancel().
  // Entries keep their place on the sheet while the far edges move and reflow when a side shrinks.
  // Their wires on `doc` follow; changed: what the last move touched (null: it added a wire).
  function resizeAt(i, p, tol, doc, defs) {
    const g = grips(i).find(q => Math.hypot(q.at[0] - p[0], q.at[1] - p[1]) <= tol);
    if (!g) return null;
    if (i.asset && i.angle && globalThis.WaffleNotebookImages) return WaffleNotebookImages.resizeAt(i,g);
    const H = i.kind === "harnessconnector" ? SH() : null;
    const was = {...i, ...(i.entries && {entries:i.entries.map(e => ({...e}))})}, absolute = was.entries?.map(e => (H || {entryPoint}).entryPoint(was, e));
    const fixed = [i.x + (1 - g.u) * i.w, i.y + (1 - g.v) * i.h];
    const shape = i.entries && doc ? reshaping(doc, defs, i) : null, session = shape?.session;
    let changed = [i];
    return {grip:g, get affected() {return session?.affected || [i];}, get changed() {return changed;}, get rerouted() {return !!session?.rerouted;},
      conflict:() => session?.conflict() || "", finish:() => !!session?.finish(), move(q, grid = GRID) {
      // The edges snap to the sheet grid when grid > 0; entries keep Altium's 2.54 mm pitch.
      const snap = v => r6(grid > 0 ? Math.round(v / grid) * grid : v);
      const cardMin = i.kind === "sheetsymbol" ? minSize(was)
        : H ? H.minSize(was)
        : i.calculation ? [Math.min(22, was.w), Math.min(12, was.h)]
        : (i.sticky || i.callout || isFrame(i)) ? [Math.min(16, was.w), Math.min(10, was.h)]
        : [Math.max(grid || 2, 2), Math.max(grid || 2, 2)];
      const [mw, mh] = cardMin;
      let x0 = was.x, x1 = was.x + was.w, y0 = was.y, y1 = was.y + was.h;
      if (g.u === 0) x0 = Math.min(snap(q[0]), fixed[0] - mw); else if (g.u === 1) x1 = Math.max(snap(q[0]), fixed[0] + mw);
      if (g.v === 0) y0 = Math.min(snap(q[1]), fixed[1] - mh); else if (g.v === 1) y1 = Math.max(snap(q[1]), fixed[1] + mh);
      if (i.widget && globalThis.WaffleSheetWidgets) {
        const [w,h]=WaffleSheetWidgets.size(i.widget.type,x1-x0,y1-y0);
        if (g.u===0) x0=x1-w; else if (g.u===1) x1=x0+w;
        if (g.v===0) y0=y1-h; else if (g.v===1) y1=y0+h;
      }
      const change = () => {
        Object.assign(i, {x:r6(x0), y:r6(y0), w:r6(x1 - x0), h:r6(y1 - y0)});
        i.entries?.forEach((e, n) => {const a = absolute[n]; e.offset = r6(e.side === "left" || e.side === "right" ? a[1] - y0 : a[0] - x0);});
        if (i.entries) reflowBox(i);
      };
      if (shape) changed = shape.set(change); else change();
      return i;
    }, cancel() {if (session) session.restore(); else Object.assign(i, was);}};
  }

  // ------------------------------------------------------------------ validation
  const num = v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 1e8;
  const str = v => typeof v === "string";
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  // lenient: a file from a newer version (model.js): an unknown power style, direction, I/O type, entry
  // side or image type is kept as written; drawing falls back (power style 2, io and side defaults).
  const DIRECTIVE_KINDS = new Set(["netlabel", "port", "power", "offsheet", "wire", "directive", "blanket"]);
  function validateItem(i, invalid, lenient) {
    if ((i.sticky != null || i.callout != null || i.ink != null) && globalThis.WaffleMarkup && !WaffleMarkup.valid(i)) invalid();
    if (i.widget != null && (i.kind !== "textframe" || i.role != null || i.math != null || i.richText != null || i.calculation != null ||
      globalThis.WaffleWidgetCatalogue && !WaffleWidgetCatalogue.valid(i))) invalid();
    const one = (v, ok) => ok || lenient && str(v) && v.length <= 64;
    if (i.kind === "part") {
      if (i.mirror != null && typeof i.mirror !== "boolean") invalid();
      if (i.parameters != null && (!plain(i.parameters) || Object.keys(i.parameters).length > 500 || !Object.values(i.parameters).every(v => str(v) || num(v)))) invalid();
      if (i.paramShow != null && (!plain(i.paramShow) || !Object.values(i.paramShow).every(v => typeof v === "boolean"))) invalid();
      return;
    }
    // Signal and tag directives (format 1.4, signals.js): signal name, polarity 1 | -1, tags; and the
    // older netClass ("A,B") and diffPair names.
    if (DIRECTIVE_KINDS.has(i.kind)) {
      if (i.signal != null && !(str(i.signal) && i.signal.length <= 256)) invalid();
      if (i.polarity != null && i.polarity !== 1 && i.polarity !== -1 && !lenient) invalid();
      if (i.tags != null && !(Array.isArray(i.tags) && i.tags.length <= 64 && i.tags.every(t => str(t) && t.length <= 256))) invalid();
      if (i.netClass != null && typeof i.netClass !== "string" || i.diffPair != null && typeof i.diffPair !== "string") invalid();
    }
    if (!KINDS.has(i.kind)) return;
    if (i.kind !== "bus" && i.kind !== "signalharness" && (!num(i.x) || !num(i.y))) invalid();
    if (i.angle != null && !num(i.angle)) invalid();
    const validHT = v => v == null || str(v) && v.length <= 128;
    const validPts = (pts, n = 2) => Array.isArray(pts) && pts.length >= n && pts.every(p => Array.isArray(p) && p.length === 2 && p.every(num));
    const validHex = v => str(v) && /^#[0-9a-f]{6}$/i.test(v);
    switch (i.kind) {
      case "power":
        if (!str(i.text) || !one(i.style, Object.hasOwn(POWER, i.style)) || !([0, 1, 2, 3].includes(i.direction) || lenient && Number.isInteger(i.direction)) || (i.showName != null && typeof i.showName !== "boolean")) invalid();
        break;
      case "port":
        if (!str(i.text) || !one(i.io, IO.includes(i.io)) || (i.width != null && (!num(i.width) || i.width <= 0)) || !validHT(i.harnessType)) invalid();
        break;
      case "offsheet": if (!str(i.text) || (i.io !== undefined && !one(i.io, IO.includes(i.io))) || !validHT(i.harnessType)) invalid(); break;
      case "sheetsymbol":
        if (!num(i.w) || i.w <= 0 || !num(i.h) || i.h <= 0 || !str(i.name) || !str(i.sheet) || (i.file != null && !str(i.file)) || !Array.isArray(i.entries)) invalid();
        if (i.repeat != null && (!plain(i.repeat) || !Number.isInteger(i.repeat.from) || !Number.isInteger(i.repeat.to) || Math.abs(i.repeat.to - i.repeat.from) > 255)) invalid();
        for (const e of i.entries) if (!plain(e) || !str(e.id) || !str(e.name) || !one(e.side, SIDES.includes(e.side)) || !num(e.offset) || !one(e.io, IO.includes(e.io)) || !validHT(e.harnessType)) invalid();
        break;
      case "harnessconnector": case "signalharness":
        if (SH()) SH().validateItem(i, invalid, lenient);
        else if (i.kind === "signalharness" && (!Array.isArray(i.points) || i.points.length < 2)) invalid();
        break;
      case "bus":
        if (!validPts(i.points) || (i.width != null && (!num(i.width) || i.width <= 0))) invalid();
        break;
      case "busentry": if (i.size != null && (!num(i.size) || i.size <= 0)) invalid(); break;
      case "directive":
        if (i.directiveKind != null && !one(i.directiveKind, DIRECTIVE_TYPES.includes(i.directiveKind))) invalid();
        if (i.text != null && (!str(i.text) || i.text.length > 256)) invalid();
        if (i.net != null && (!str(i.net) || i.net.length > 256)) invalid();
        if (i.color != null && !validHex(i.color)) invalid();
        if (i.params != null && (!plain(i.params) || Object.keys(i.params).length > 200 || !Object.values(i.params).every(v => str(v) || num(v)))) invalid();
        if (i.rules != null) {
          if (!Array.isArray(i.rules) || i.rules.length > 64) invalid();
          for (const r of i.rules) if (!plain(r) || !str(r.type) || !r.type.trim() || r.type.length > 64 || (r.name != null && (!str(r.name) || r.name.length > 256))) invalid();
        }
        break;
      case "noerc":
        if (i.checks != null && (!Array.isArray(i.checks) || i.checks.length > 128 || !i.checks.every(k => str(k) && k.length > 0 && k.length <= 64))) invalid();
        if (i.symbol != null && !one(i.symbol, NOERC_SYMBOLS.includes(i.symbol))) invalid();
        if (i.color != null && !validHex(i.color)) invalid();
        break;
      case "compilemask":
        if (!num(i.w) || i.w <= 0 || !num(i.h) || i.h <= 0 || (i.enabled != null && typeof i.enabled !== "boolean") || (i.text != null && (!str(i.text) || i.text.length > 300))) invalid();
        break;
      case "blanket":
        if (i.points != null) { if (!validPts(i.points, 3)) invalid(); }
        else if (!num(i.w) || i.w <= 0 || !num(i.h) || i.h <= 0) invalid();
        if (i.text != null && (!str(i.text) || i.text.length > 300)) invalid();
        if (i.directives != null && (!Array.isArray(i.directives) || i.directives.length > 128)) invalid();
        break;
      case "textframe":
        if (i.role !== undefined && !one(i.role, i.role === "frame")) invalid();
        if (isFrame(i) && (!(i.w > 0 && i.h > 0) || !str(i.text) || !i.text.trim() || i.text.length > 300)) invalid();
        if(i.richText!=null && globalThis.WaffleNotebook && !WaffleNotebook.validate(i.richText)) invalid();
        if (i.math !== undefined && typeof i.math !== "boolean" || i.math === true && (i.role === "frame" || !str(i.text) || !i.text.trim() || i.text.length > 8192 || !(i.w > 0 && i.h > 0) || i.size !== undefined && !(num(i.size) && i.size > 0))) invalid();
        if (!num(i.w) || !num(i.h) || !str(i.text) || (i.note != null && typeof i.note !== "boolean") || (i.border != null && typeof i.border !== "boolean") ||
          (i.fill != null && !validHex(i.fill)) || (i.size != null && (!num(i.size) || i.size <= 0))) invalid();
        break;
      case "image":
        if (i.asset) break; // The shared model validates typed asset placements.
        if (!num(i.w) || !num(i.h) || !str(i.src) || !(lenient ? /^data:image\/[\w.+-]{1,32};base64,[A-Za-z0-9+/=]*$/ : /^data:image\/(png|jpeg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]*$/).test(i.src) || i.src.length > 8e6) invalid();
        break;
    }
  }

  // ------------------------------------------------------------------ drawing
  function path(ctx, pts, closed) {
    ctx.beginPath(); ctx.moveTo(...pts[0]); for (let n = 1; n < pts.length; n++) ctx.lineTo(...pts[n]); if (closed) ctx.closePath();
  }
  function stroke(ctx, pts, closed, color, width) {
    path(ctx, pts, closed); ctx.strokeStyle = color; ctx.lineWidth = width; ctx.stroke();
  }
  function roundRect(ctx, x, y, w, h, r) {
    const cr = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath(); ctx.moveTo(x + cr, y); ctx.arcTo(x + w, y, x + w, y + h, cr);
    ctx.arcTo(x + w, y + h, x, y + h, cr); ctx.arcTo(x, y + h, x, y, cr); ctx.arcTo(x, y, x + w, y, cr); ctx.closePath();
  }
  // Text upright in the sheet's reading directions; the anchor is fixed.
  function text(ctx, s, x, y, o, scale) {
    const size = o.size || SIZE;
    if (!s || size * scale < 2.4) return;
    ctx.save(); ctx.translate(x, y);
    let angle = ((o.angle || 0) % 360 + 360) % 360, align = o.align || "left";
    if (angle > 90 && angle <= 270) {angle -= 180; align = {left:"right", right:"left"}[align] || align;}
    if (angle) ctx.rotate(A.rad(angle));
    ctx.font = (o.bold ? "bold " : "") + size + "px " + FONT; ctx.textAlign = align; ctx.textBaseline = o.baseline || "middle";
    // Negation overlines as on net labels and pins (WaffleSchAppearance.negation; the name stays raw).
    const neg = o.negate ? SCH()?.negation?.(s) : null; if (neg) s = neg.text;
    ctx.fillStyle = o.ink || INK.text; ctx.fillText(s, 0, 0);
    if (neg?.bars && s) {
      const w = t => ctx.measureText(t).width, W = w(s), left = align === "right" ? -W : align === "center" ? -W / 2 : 0, t = Math.max(size * .06, .8 / scale);
      const b = ctx.textBaseline, y = (b === "top" ? 0 : b === "bottom" || b === "alphabetic" ? -size * .72 : -size * .36) - size * .08 - t;
      if (neg.all) ctx.fillRect(left, y, W, t); else for (const k of neg.bars) ctx.fillRect(left + w(s.slice(0, k)), y, w(s.slice(0, k + 1)) - w(s.slice(0, k)), t);
    }
    ctx.restore();
  }
  const fileLabel = s => s.file || "";
  const images = new Map();
  const notifyTheme = () => { if (globalThis.dispatchEvent && typeof Event === "function") globalThis.dispatchEvent(new Event("atrium-theme")); };
  function image(src) {
    let img = images.get(src);
    if (!img && typeof Image === "function") {
      img = new Image(); img.onload = notifyTheme; img.src = src; images.set(src, img);
      if (images.size > 64) images.delete(images.keys().next().value);
    }
    return img;
  }
  function wrap(ctx, s, width) {
    const lines = [];
    for (const para of String(s || "").split("\n")) {
      let line = "";
      for (const word of para.split(/\s+/)) {
        const next = line ? line + " " + word : word;
        if (line && ctx.measureText(next).width > width) {lines.push(line); line = word;} else line = next;
      }
      lines.push(line);
    }
    return lines;
  }
  // A sheet that keeps its painted layer (a dense sheet, a slow paint) still shows the fallback drawn
  // before the module arrived: the open sheets are painted afresh, not from that layer.
  function repaintSheets() {
    const host = page();
    let open = false;
    for (const {docId} of host?.panes?.() || []) {
      if (host.docById(docId)?.kind === "schematic") { host.invalidateDocument(docId,true); open = true; }
    }
    if (!open) host?.redraw?.();
  }
  function redrawWhenLoaded(name, redraw = repaintSheets) {
    const lazy = globalThis.WaffleLazy;
    if (lazy && !lazy.pending(name)) lazy.need(name).then(redraw).catch(() => {});
  }
  const widgetLoads = new Set();
  function loadWidgetPainter(name) {
    const lazy = globalThis.WaffleLazy;
    if (!lazy || widgetLoads.has(name)) return;
    widgetLoads.add(name);
    // Another surface may have started this load. Both open sheets can still have fallback artwork.
    lazy.need(name).then(repaintSheets).catch(() => {}).finally(() => widgetLoads.delete(name));
  }
  // o: {scale, selected, lit, select, schBox(bounds)}
  function draw(ctx, i, o) {
    const scale = o.scale, hot = o.selected || o.lit, sel = o.select || INK.select, thin = Math.max(.15, .8 / scale);
    const ink = base => hot ? sel : base;
    switch (i.kind) {
      case "power": {
        const S = SCH(), p = powerPaint(i);
        if (S?.label) S.label(ctx, {...i, angle:0, schPaint:p}, scale, hot);
        else {stroke(ctx, [[i.x, i.y], [i.x, i.y - GRID]], false, ink(INK.power), thin); text(ctx, i.text, i.x, i.y - 3.5, {align:"center", ink:ink(INK.power), negate:true}, scale);}
        break;
      }
      case "port": case "offsheet": {
        const off = i.kind === "offsheet", angle = off ? A.offsheetAngle(i) : i.angle || 0;
        if (off && A.offsheetIO(i.io) === "unspecified") {
          if (i.schPaint?.offSheet && SCH()?.label) SCH().label(ctx, i, scale, hot);
          else {
            // The untyped Altium-style connector predates the optional direction.
            const f = frame(i), c = ink(i.harnessType ? "#10589c" : INK.port), w = Math.max(thin, .2);
            for (const dx of [0, 1.1]) stroke(ctx, [[dx, -1.1], [dx + 1.1, 0], [dx, 1.1]].map(q => A.world(q, f)), false, c, w);
            const at = A.world([2.9, 0], f), turned = ((angle % 360) + 360) % 360;
            text(ctx, i.text, at[0], at[1], {align:turned === 180 ? "right" : "left", angle:turned === 90 || turned === 270 ? -90 : 0, ink:c, negate:true}, scale);
          }
        } else {
          const s = portShape(i), isH = !!i.harnessType;
          ctx.save(); ctx.translate(i.x, i.y); ctx.rotate(A.rad(angle));
          path(ctx, s.points, true);
          if (!off) {ctx.fillStyle = isH ? "#d4ebff" : INK.portFill; ctx.fill();}
          ctx.strokeStyle = ink(isH ? "#10589c" : INK.port); ctx.lineWidth = thin; ctx.stroke();
          ctx.restore();
          const mid = A.world([s.textX, 0], {x:i.x, y:i.y, angle});
          text(ctx, i.text, mid[0], mid[1], {align:"center", ink:ink(isH ? "#0b3d6e" : INK.portText), angle:angle % 180 ? -90 : 0, size:SIZE * .9, negate:true}, scale);
        }
        if (i.schPaint?.crossReferences) SCH()?.crossReferences(ctx, i, scale, hot);
        else if (o.liveCrossRef) SCH()?.drawCrossRefText?.(ctx, i, o.liveCrossRef, scale, hot);
        break;
      }
      case "sheetsymbol": {
        ctx.beginPath(); ctx.rect(i.x, i.y, i.w, i.h); ctx.fillStyle = INK.sheetFill; ctx.fill();
        ctx.strokeStyle = ink(INK.sheet); ctx.lineWidth = Math.max(thin, .254); ctx.stroke();
        const rep = repeatOf(i);
        if (rep) { // A stack of sheets: Altium draws repeated symbols as layered outlines.
          ctx.beginPath(); ctx.moveTo(i.x + .8, i.y - .8); ctx.lineTo(i.x + i.w + .8, i.y - .8); ctx.lineTo(i.x + i.w + .8, i.y + i.h - .8);
          ctx.strokeStyle = ink(INK.sheet); ctx.stroke();
        }
        text(ctx, i.name || "Sheet", i.x, i.y - .6, {baseline:"bottom", ink:ink("#000080")}, scale);
        text(ctx, fileLabel(i), i.x, i.y + i.h + .5, {baseline:"top", ink:ink("#000080"), size:SIZE * .9}, scale);
        for (const e of i.entries || []) drawEntry(ctx, i, e, o, ink);
        break;
      }
      case "bus": {
        path(ctx, i.points, false);
        ctx.strokeStyle = ink(INK.bus); ctx.lineWidth = Math.max(2 / scale, i.width || .6); ctx.lineCap = "round"; ctx.stroke();
        break;
      }
      case "busentry": stroke(ctx, [[i.x, i.y], busEntryEnd(i)], false, ink(INK.wire), Math.max(thin, .254)); break;
      case "harnessconnector": case "signalharness":
        if (SH()) SH().draw(ctx, i, o);
        else redrawWhenLoaded("WaffleSchHarness");
        break;
      case "noerc": {
        const r = .8, specific = Array.isArray(i.checks) && i.checks.length > 0;
        const c = ink(i.color || (specific ? "#d97706" : INK.noerc)), sym = i.symbol || (specific ? "triangle" : "cross");
        const w = Math.max(thin, sym === "thinCross" ? .14 : .25);
        const x = s => { stroke(ctx, [[i.x - s, i.y - s], [i.x + s, i.y + s]], false, c, w); stroke(ctx, [[i.x - s, i.y + s], [i.x + s, i.y - s]], false, c, w); };
        if (sym === "circle") { ctx.beginPath(); ctx.arc(i.x, i.y, r, 0, Math.PI * 2); ctx.strokeStyle = c; ctx.lineWidth = w; ctx.stroke(); x(r * .5); }
        else if (sym === "triangle") stroke(ctx, [[i.x, i.y - r * 1.15], [i.x + r * 1.05, i.y + r * .8], [i.x - r * 1.05, i.y + r * .8]], true, c, w);
        else if (sym === "checkbox") {
          ctx.beginPath(); ctx.rect(i.x - r, i.y - r, r * 2, r * 2); ctx.strokeStyle = c; ctx.lineWidth = w; ctx.stroke();
          stroke(ctx, [[i.x - r * .55, i.y], [i.x - r * .1, i.y + r * .45], [i.x + r * .6, i.y - r * .45]], false, c, w);
        } else x(r);
        break;
      }
      case "compilemask": {
        const [x0, y0, x1, y1] = frameBounds(i), w = x1 - x0, h = y1 - y0, on = i.enabled !== false;
        ctx.save();
        ctx.beginPath(); ctx.rect(x0, y0, w, h);
        ctx.fillStyle = on ? "rgba(180,120,20,0.11)" : "rgba(120,120,120,0.05)"; ctx.fill();
        if (on && w > 0 && h > 0) {
          ctx.save(); ctx.clip();
          const step = Math.max(2.54, 12 / scale);
          ctx.strokeStyle = "rgba(180,120,20,0.22)"; ctx.lineWidth = Math.max(.14, .75 / scale);
          ctx.beginPath();
          for (let d = -h; d < w + h; d += step) {ctx.moveTo(x0 + d, y0); ctx.lineTo(x0 + d - h, y1);}
          ctx.stroke(); ctx.restore();
        }
        ctx.strokeStyle = ink(on ? "#b45309" : "#94a3b8"); ctx.lineWidth = Math.max(.22, 1.1 / scale);
        ctx.setLineDash(on ? [4 / scale, 2.5 / scale] : [2 / scale, 3 / scale]);
        ctx.strokeRect(x0, y0, w, h); ctx.setLineDash([]);
        const caption = maskCaption(i);
        if (w > 4 && h > 2.4) text(ctx, caption, x0 + 1.2, y0 + 1.4, {size:SIZE * .82, baseline:"top", ink:ink(on ? "#92400e" : "#64748b"), bold:true}, scale);
        ctx.restore();
        break;
      }
      case "blanket": {
        const ring = blanketEdges(i), [x0, y0, x1, y1] = box(i);
        ctx.save();
        path(ctx, ring, true);
        ctx.fillStyle = "rgba(185,28,28,0.045)"; ctx.fill();
        ctx.strokeStyle = ink("#b91c1c"); ctx.lineWidth = Math.max(.24, 1.2 / scale);
        ctx.setLineDash([5 / scale, 3 / scale]); ctx.stroke(); ctx.setLineDash([]);
        if (x1 - x0 > 4 && y1 - y0 > 2.4) text(ctx, blanketLabel(i), x0 + 1.2, y0 + 1.2, {size:SIZE * .82, baseline:"top", ink:ink("#991b1b"), bold:true}, scale);
        ctx.restore();
        break;
      }
      case "directive": {
        const s = directiveShape(i), f = frame(i), base = i.color || DIRECTIVE_COLORS[i.directiveKind] || DIRECTIVE_COLORS.parameterSet;
        const c = ink(base), w = Math.max(thin, .22), r = s.h / 2;
        ctx.save(); ctx.translate(i.x, i.y); ctx.rotate(A.rad(f.angle));
        ctx.beginPath(); ctx.arc(0, 0, .42, 0, Math.PI * 2); ctx.fillStyle = c; ctx.fill();
        ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(s.stem, 0); ctx.strokeStyle = c; ctx.lineWidth = w; ctx.stroke();
        roundRect(ctx, s.stem, -r, s.w, s.h, .75);
        ctx.fillStyle = "#f0f9ff"; ctx.fill(); ctx.strokeStyle = c; ctx.lineWidth = w; ctx.stroke();
        ctx.restore();
        const mid = A.world([s.stem + s.w / 2, 0], f);
        text(ctx, s.label, mid[0], mid[1], {align:"center", ink:c, angle:f.angle % 180 ? -90 : 0, size:SIZE * .82}, scale);
        break;
      }
      case "textframe": {
        if (isFrame(i)) {
          ctx.save();
          const rad = Math.min(2.0, i.w / 6, i.h / 6);
          const paperHex = (o.purpose === "print" || o.print === true) ? "#ffffff" : (o.paper || SCH()?.paper || globalThis.WaffleTheme?.canvasPalette?.("sch")?.paper || "#fffcf8");
          const pm = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(paperHex).trim());
          const darkPaper = !!pm && (() => { const h = pm[1].length === 3 ? pm[1].replace(/./g, c => c + c) : pm[1];
            const rgb = [0, 2, 4].map(n => parseInt(h.slice(n, n + 2), 16)); return .213 * rgb[0] + .715 * rgb[1] + .072 * rgb[2] < 120; })();
          roundRect(ctx, i.x, i.y, i.w, i.h, rad);
          ctx.fillStyle = darkPaper ? "rgba(148,163,184,0.08)" : "rgba(71,85,105,0.045)"; ctx.fill();
          ctx.strokeStyle = ink(darkPaper ? "#7a8da0" : "#7c8fa3"); ctx.lineWidth = Math.max(.26, 1.25 / scale); ctx.stroke();
          ctx.clip();
          if (i.text && i.w > 3 && i.h > 2.2) {
            const fs = SIZE * .88;
            ctx.font = "600 " + fs + "px system-ui, sans-serif";
            const tw = ctx.measureText ? ctx.measureText(i.text).width : textWidth(i.text, fs);
            const pillH = Math.min(i.h - 1.6, fs * 1.75), pillW = Math.min(i.w - 2.4, tw + 2.8);
            if (pillH > .5 && pillW > 1) {
              const px = i.x + 1.2, py = i.y + 1.0;
              roundRect(ctx, px, py, pillW, pillH, Math.min(1.1, pillH / 2));
              ctx.fillStyle = darkPaper ? "rgba(148,163,184,0.20)" : "rgba(71,85,105,0.12)"; ctx.fill();
              ctx.fillStyle = ink(darkPaper ? "#e2e8f0" : "#334155"); ctx.textAlign = "left"; ctx.textBaseline = "middle";
              ctx.fillText(i.text, px + 1.4, py + pillH / 2 + .05, Math.max(1, pillW - 2.8));
            }
          }
          ctx.restore(); break;
        }
        if (i.widget) {
          const widgets = globalThis.WaffleWidgetCatalogue;
          if (widgets?.paint(ctx,i,o,loadWidgetPainter)) break;
          if (!widgets && (!o.purpose || o.purpose === "screen")) loadWidgetPainter("WaffleWidgetCatalogue");
        }
        if (i.calculation && o.calculationRecords && globalThis.WaffleCalculationDisplay) {
          WaffleCalculationDisplay.draw(ctx,i,o.calculationRecords.get(i.id),o);
          break;
        }
        if (i.calculation && globalThis.WaffleCalculationSheet) {
          WaffleCalculationSheet.draw(ctx,i,{...o,frozen:o.calculationRecords!=null,evaluated:o.calculationRecords?.get(i.id)});
          break;
        }
        if (i.calculation && !o.calculationRecords) redrawWhenLoaded("WaffleCalculationSheet");
        if(i.richText) {
          if(globalThis.WaffleRichText?.draw(ctx,i,o)) break;
          redrawWhenLoaded("WaffleRichText");
        }
        if (i.math === true) {
          if (globalThis.WaffleMath) WaffleMath.drawItem(ctx, i, ink(INK.text));
          else redrawWhenLoaded("WaffleMath", notifyTheme);
          break;
        }
        const b = box(i), w = b[2] - b[0], h = b[3] - b[1], size = i.size || SIZE, pad = .8;
        ctx.beginPath();
        if (i.note) {const f = Math.min(2.5, w / 4, h / 4); ctx.moveTo(b[0], b[1]); ctx.lineTo(b[2] - f, b[1]); ctx.lineTo(b[2], b[1] + f); ctx.lineTo(b[2], b[3]); ctx.lineTo(b[0], b[3]); ctx.closePath();}
        else ctx.rect(b[0], b[1], w, h);
        ctx.fillStyle = i.fill || (i.note ? INK.noteFill : "#ffffff"); ctx.fill();
        if (i.border !== false || i.note || hot) {ctx.strokeStyle = ink(i.note ? INK.note : INK.frame); ctx.lineWidth = thin; ctx.stroke();}
        if (size * scale >= 2.4) {
          ctx.save(); ctx.beginPath(); ctx.rect(b[0], b[1], w, h); ctx.clip();
          ctx.font = size + "px " + FONT; ctx.textAlign = "left"; ctx.textBaseline = "top"; ctx.fillStyle = INK.text;
          const bodyText = SCH()?.displayText ? SCH().displayText(i.text, o.doc) : i.text;
          wrap(ctx, bodyText, w - 2 * pad).forEach((line, n) => ctx.fillText(line, b[0] + pad, b[1] + pad + n * size * 1.2));
          ctx.restore();
        }
        break;
      }
      case "image": {
        if (i.asset) {
          const painter = globalThis.WaffleNotebookImages;
          if (painter) painter.draw(ctx,i,o);
          else redrawWhenLoaded("WaffleNotebookImages");
          if (hot) o.schBox?.(box(i));
          break;
        }
        const b = box(i), img = image(i.src);
        if (img?.complete && img.naturalWidth) ctx.drawImage(img, b[0], b[1], b[2] - b[0], b[3] - b[1]);
        else {ctx.fillStyle = "#e9e9e9"; ctx.fillRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);}
        if (hot) {ctx.strokeStyle = sel; ctx.lineWidth = thin; ctx.strokeRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);}
        break;
      }
    }
    if (o.selected && o.schBox) {
      const resizeGrips = grips(i);
      o.schBox(box(i), resizeGrips.length > 0);
      const S = SCH();
      if (S?.grip) for (const q of i.kind === "bus" || i.kind === "signalharness" ? i.points : [...hotspots(i), ...resizeGrips.map(g => g.at)]) S.grip(ctx, q, scale);
    }
  }
  function drawEntry(ctx, s, e, o, ink) {
    const at = entryPoint(s, e), a = entryAngle(e.side), f = {x:at[0], y:at[1], angle:a};
    const w = Math.max(3.2, textWidth(e.name, SIZE * .85) + 2.2), t = .9, io = e.io || "unspecified";
    // Altium entries are drawn inside the symbol; the point shows the signal direction:
    // an input points into the symbol (away from the border), an output out of it.
    const tipOut = io === "input" || io === "bidirectional", tipIn = io === "output" || io === "bidirectional";
    const isH = !!e.harnessType;
    path(ctx, chevronPoints(w, t, tipIn, tipOut).map(q => A.world(q, f)), true);
    ctx.fillStyle = isH ? "#d4ebff" : INK.entryFill; ctx.fill(); ctx.strokeStyle = ink(isH ? "#10589c" : INK.entry); ctx.lineWidth = Math.max(.12, .7 / o.scale); ctx.stroke();
    const mid = A.world([w + .6, 0], f), vertical = a === 90 || a === 270;
    text(ctx, e.name, mid[0], mid[1], {size:SIZE * .85, ink:ink(isH ? "#0b3d6e" : INK.entry), align:a === 180 || a === 270 ? "right" : "left", angle:vertical ? -90 : 0, negate:true}, o.scale);
  }

  // ------------------------------------------------------------------ hop-overs
  // Crossings of a horizontal and a vertical wire segment that do not share a point and
  // carry no junction. The horizontal wire hops (KiCad 10 style).
  const HOP = .7;
  const hopCache = new WeakMap();
  function hops(doc, force = false) {
    if (!doc?.hopOvers) return null;
    // One drawing pass is one task: reuse the map until the task ends.
    const live = hopCache.get(doc);
    if (live?.fresh && !force) return live.map;
    const wires = doc.items.filter(i => i.kind === "wire"), junctions = new Set(doc.items.filter(i => i.kind === "junction").map(i => A.pointKey([i.x, i.y])));
    const sig = wires.length + ":" + wires.map(w => w.id + "=" + w.points.flat().join(",")).join(";") + "|" + [...junctions].join(";");
    const cached = hopCache.get(doc);
    const fresh = entry => {entry.fresh = true; (globalThis.queueMicrotask || (f => Promise.resolve().then(f)))(() => {entry.fresh = false;}); return entry.map;};
    if (cached?.sig === sig) return fresh(cached);
    const H = [], V = [];
    for (const w of wires) {
      const pts = A.wireVertices(w.points);
      for (let n = 1; n < pts.length; n++) {
        const a = pts[n - 1], b = pts[n];
        if (Math.abs(a[1] - b[1]) < 1e-6 && Math.abs(a[0] - b[0]) > 1e-6) H.push({w, n, y:a[1], x0:Math.min(a[0], b[0]), x1:Math.max(a[0], b[0])});
        else if (Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) > 1e-6) V.push({w, x:a[0], y0:Math.min(a[1], b[1]), y1:Math.max(a[1], b[1])});
      }
    }
    V.sort((p, q) => p.x - q.x);
    const map = new Map(), eps = HOP + 1e-3;
    for (const h of H) {
      let lo = 0, hi = V.length;
      while (lo < hi) {const m = lo + hi >> 1; if (V[m].x < h.x0 + eps) lo = m + 1; else hi = m;}
      for (let k = lo; k < V.length && V[k].x <= h.x1 - eps; k++) {
        const v = V[k];
        if (v.w === h.w || !(h.y > v.y0 + 1e-6 && h.y < v.y1 - 1e-6) || junctions.has(A.pointKey([v.x, h.y]))) continue;
        const key = h.w.id + "/" + h.n;
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(v.x);
      }
    }
    const entry = {sig, map};
    hopCache.set(doc, entry);
    return fresh(entry);
  }
  // Stroke path for a wire with hops. Returns false when the wire has none.
  function hopPath(ctx, wire, doc, map = hops(doc)) {
    if (!map || !map.size) return false;
    const P = A.wireVertices(wire.points);
    if (!P.some((_, n) => map.has(wire.id + "/" + n))) return false;
    ctx.beginPath(); ctx.moveTo(...P[0]);
    for (let n = 1; n < P.length; n++) {
      const a = P[n - 1], b = P[n], xs = map.get(wire.id + "/" + n);
      if (xs) {
        const dir = Math.sign(b[0] - a[0]), sorted = [...xs].sort((p, q) => (p - q) * dir);
        for (const x of sorted) {
          ctx.lineTo(x - dir * HOP, a[1]);
          if (dir > 0) ctx.arc(x, a[1], HOP, Math.PI, 2 * Math.PI, false); else ctx.arc(x, a[1], HOP, 0, Math.PI, true);
        }
      }
      ctx.lineTo(...b);
    }
    return true;
  }

  // ------------------------------------------------------------------ part parameters
  // Visible parameters stack under the comment (value) text, as in Altium.
  function shownParams(part) {
    if (!part.paramShow) return [];
    return Object.keys(part.paramShow).filter(k => part.paramShow[k] === true && String(part.parameters?.[k] ?? part.schPaint?.parameters?.[k]?.text ?? "").length);
  }
  function drawParams(ctx, part, pos, scale, selected, doc, def) {
    const keys = shownParams(part);
    if (!keys.length) return;
    const base = part.valueAt ? A.world(part.valueAt, part) : pos?.value || [part.x, part.y];
    const align = part.valueAt ? "left" : pos?.align || "left";
    let stacked = 0;
    for (const k of keys) {
      const paint = part.schPaint?.parameters?.[k], rawVal = String(part.parameters?.[k] ?? paint?.text ?? "");
      const value = SCH()?.displayText ? SCH().displayText(rawVal, doc, null, part, def) : rawVal;
      if (paint && SCH()?.glyph) {
        const at = A.world(paint.at, part);
        SCH().glyph(ctx, paint.caption ? paint.caption + ": " + value : value, ...at, {...paint, angle:paint.angle + (part.angle || 0)}, scale, selected ? INK.select : null);
      } else text(ctx, value, base[0], base[1] + ++stacked * SIZE * 1.15, {align, baseline:"alphabetic", ink:selected ? INK.select : INK.text}, scale);
    }
  }

  // The power-port glyph a net name implies (Altium's convention): returns -> ground styles, negative
  // rails -> arrow, other supplies -> bar. null when the name says nothing. The one owner of the rule:
  // make("power") applies it when no style is given, and the editor keeps the current style on null.
  function powerStyleFor(name) {
    const n = String(name ?? "").trim().toUpperCase().replace(/\u2212/g, "-").replace(/[\s_]+/g, "");
    if (!n) return null;
    if (/^(EARTH|PE|FG|PROTECTIVEEARTH)$|^(CHASSIS|CHGND|SHIELD|FRAME)/.test(n)) return "earth";
    if (/^(AGND|GNDA|SGND|GNDS|ANALOGGROUND|SIGNALGROUND)$/.test(n)) return "signal";
    if (/^(GND|VSS|0V$|COM$|GROUND|DGND|PGND)/.test(n)) return "gnd";
    if (/^-|^VEE|^VNEG|^VBB/.test(n)) return "arrow";
    if (/^\+|^\d+(\.\d+)?V|^\d+V\d|^V(CC|DD|BAT|BUS|IN|OUT|REF|SYS|IO|PP|CORE|MOT|AUX|\d)/.test(n)) return "bar";
    return null;
  }

  // ------------------------------------------------------------------ factories
  function make(kind, at, o = {}) {
    const base = {id:A.id(), kind};
    const xy = {x:at[0], y:at[1]};
    switch (kind) {
      case "power": {
        const text = o.text || "GND", style = o.style || powerStyleFor(text) || "bar";
        return {...base, ...xy, text, style, direction:o.direction ?? (["gnd", "signal", "earth"].includes(style) ? 3 : 1), showName:o.showName ?? true};
      }
      case "port": return {...base, ...xy, text:o.text || "PORT", io:o.io || "unspecified", angle:o.angle || 0, ...(o.width ? {width:o.width} : {}), ...(o.harnessType ? {harnessType:o.harnessType} : {})};
      case "offsheet": {
        const io = A.offsheetIO(o.io);
        return {...base, ...xy, text:o.text || "NET", angle:o.angle || 0, ...(io !== "unspecified" ? {io} : {}), ...(o.harnessType ? {harnessType:o.harnessType} : {})};
      }
      case "sheetsymbol": return {...base, ...xy, w:o.w || 20.32, h:o.h || 15.24, name:o.name || "U_Sheet", sheet:o.sheet || "", ...(o.file ? {file:o.file} : {}), entries:o.entries || []};
      case "bus": return {...base, points:o.points};
      case "busentry": return {...base, ...xy, angle:o.angle || 0};
      case "harnessconnector": case "signalharness": return SH()?.make(kind, at, o) || {...base, ...xy, ...o};
      case "noerc": return {...base, ...xy, ...(Array.isArray(o.checks) && o.checks.length ? {checks:o.checks.slice()} : {}), ...(o.symbol ? {symbol:o.symbol} : {}), ...(o.color ? {color:o.color} : {})};
      case "directive": {
        const dk = DIRECTIVE_TYPES.includes(o.directiveKind) ? o.directiveKind : "parameterSet";
        const item = {...base, ...xy, directiveKind:dk};
        for (const k of ["angle", "text", "net", "netClass", "diffPair", "signal", "color"]) if (o[k]) item[k] = o[k];
        if (o.polarity === 1 || o.polarity === -1) item.polarity = o.polarity;
        if (Array.isArray(o.tags) && o.tags.length) item.tags = [...o.tags];
        if (Array.isArray(o.rules) && o.rules.length) item.rules = A.clone(o.rules);
        if (o.params && Object.keys(o.params).length) item.params = {...o.params};
        return item;
      }
      case "compilemask": return {...base, ...xy, w:o.w || 20.32, h:o.h || 15.24, ...(o.enabled === false ? {enabled:false} : {}), ...(o.text ? {text:o.text} : {})};
      case "blanket": return {...base, ...xy, ...(Array.isArray(o.points) ? {points:o.points} : {w:o.w || 20.32, h:o.h || 15.24}), ...(o.text ? {text:o.text} : {}), ...(o.netClass ? {netClass:o.netClass} : {}), ...(o.diffPair ? {diffPair:o.diffPair} : {}), ...(o.signal ? {signal:o.signal} : {})};
      case "frame": return {...base, ...xy, kind:"textframe", role:"frame", w:o.w, h:o.h, text:o.text || "Frame"};
      case "textframe": return {...base, ...xy, w:o.w, h:o.h, text:o.text || "", ...(o.note ? {note:true} : {})};
      case "image": return {...base, ...xy, w:o.w, h:o.h, src:o.src};
    }
    throw Error("Unknown schematic object " + kind);
  }
  // Entries for a child's ports, spread down the left (inputs) and right (others) edges.
  const isPort = i => !!i && (i.kind === "port" || i.kind === "netlabel" && i.schPaint?.type === "port");
  function portsOf(doc) {
    const out = [], seen = new Set();
    for (const i of doc?.items || []) {
      if (!isPort(i)) continue;
      const port = {id:i.id, name:i.text, io:i.kind === "port" ? i.io : "unspecified", ...(i.harnessType ? {harnessType:i.harnessType} : {})};
      if (port.name && !seen.has(port.name)) {seen.add(port.name); out.push(port);}
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, "en", {numeric:true}));
  }
  function layoutEntries(ports, existing = []) {
    const have = new Set(existing.map(e => entryPort(e.name))), sides = {left:[], right:[]};
    for (const e of existing) if (sides[e.side]) sides[e.side].push(e.offset);
    const out = [];
    for (const p of ports) {
      if (have.has(p.name)) continue;
      const side = p.io === "output" ? "right" : "left", used = sides[side];
      let offset = GRID * 2; while (used.includes(offset)) offset += GRID * 2;
      used.push(offset); out.push({id:A.id(), name:p.name, side, offset, io:p.io || "unspecified", ...(p.harnessType ? {harnessType:p.harnessType} : {})});
    }
    return out;
  }
  // Changes the size or the entries of a sheet symbol or harness connector (change(box)) on its sheet: the lines on it
  // follow and the wires settle. Returns what that touched. When a net would change nothing does, and it throws why.
  function withEntryWires(doc, defs, box, change) {
    if (!doc) {change(box); return [box];}
    const WE = globalThis.WaffleWireEdit, {session, set} = reshaping(doc, defs, box);
    const beforePolys = WE?.wireSnapshot?.(doc, defs, session.affected) || [];
    set(change);
    const refused = session.conflict();
    if (refused) {session.restore(); throw Object.assign(Error("Nothing moved: " + refused + "."), {quiet:true});}
    session.finish();
    const touched = session.affected;
    if (WE?.finish) touched.push(...WE.finish(doc, defs, touched, {beforePolys}));
    globalThis.WaffleJournal?.wrote?.({doc, items: touched});
    return touched;
  }
  // The same as one edit by a person, who is told why it was refused. Returns whether it was made.
  function editEntries(c, box, change, label) {
    let touched;
    try {return c.edit(() => {touched = withEntryWires(c.doc(), c.defs?.(), box, change);}, label, () => touched) !== false;}
    catch (e) {if (!e.quiet) throw e; c.info(e.message); return false;}
  }
  function resizeBox(doc, defs, box, key, val) {
    return withEntryWires(doc, defs, box, () => {box[key] = val; reflowBox(box);});
  }
  // Grows the symbol to hold its entries; snug (placement, Fit to entries) sizes it to them exactly,
  // on the grid, no smaller than 4 x 3 grid units. A symbol without entries keeps its size.
  // On a sheet, inside withEntryWires.
  function fitSymbol(s, o = {}) {
    const side = k => s.entries.filter(e => k.includes(e.side));
    const rows = Math.max(0, ...side(["left", "right"]).map(e => e.offset)), cols = Math.max(0, ...side(["top", "bottom"]).map(e => e.offset));
    const wide = k => Math.max(0, ...side([k]).map(e => textWidth(e.name, SIZE * .85) + 4));
    const h = rows + GRID * 2, w = Math.max(Math.ceil((Math.max(wide("left") + wide("right"), 2 * Math.max(wide("left"), wide("right"))) + 4) / GRID) * GRID, cols + GRID * 2);
    if (o.snug && s.entries.length) {s.h = Math.max(h, GRID * 3); s.w = Math.max(w, GRID * 4); return s;}
    s.h = Math.max(s.h || 0, h); s.w = Math.max(s.w || 0, w);
    return s;
  }
  // Altium "Synchronize Sheet Entries and Ports": add entries for new child ports; report
  // entries that no longer match a port. Returns {added, unmatched}.
  // touched (optional): a list that receives the symbol and the wires that followed its entries.
  function syncEntries(symbol, child, parent, defs, touched) {
    A.locks.automatic("synced");
    const ports = portsOf(child), names = new Set(ports.map(p => p.name));
    let added = [];
    const changed = withEntryWires(parent, defs, symbol, () => {
      added = layoutEntries(ports, symbol.entries);
      symbol.entries.push(...added);
      for (const e of symbol.entries) {const p = ports.find(q => q.name === entryPort(e.name)); if (p && e.io !== p.io && p.io !== "unspecified") e.io = p.io;}
      fitSymbol(symbol);
    });
    touched?.push(...changed);
    return {added:added.map(e => e.name), unmatched:symbol.entries.filter(e => !names.has(entryPort(e.name))).map(e => e.name)};
  }

  // ------------------------------------------------------------------ editor tools
  // The editor calls command(action, ctx). Interactive placement runs while the editor's
  // tool is "sch-place": click(p), preview(p), rotate(step), finish() and cancel().
  const COMMANDS = {
    "sch-power":"Power port", "sch-port":"Port", "sch-offsheet":"Off-sheet connector", "sch-sheet-symbol":"Sheet symbol",
    "sch-sheet-entry":"Sheet entry", "sch-bus":"Bus", "sch-bus-entry":"Bus entry",
    "sch-harness-connector":"Harness connector", "sch-harness-entry":"Harness entry", "sch-signal-harness":"Signal harness",
    "sch-noerc":"Generic no ERC", "sch-directive-netclass":"Net class directive", "sch-directive-diffpair":"Differential pair directive", "sch-directive-rule":"PCB rule directive",
    "sch-compile-mask":"Compile mask", "sch-blanket":"Blanket", "sch-text":"Text string",
    "sch-frame":"Frame", "sch-textframe":"Text frame", "sch-note":"Note", "sch-line":"Line", "sch-rect":"Rectangle", "sch-arc":"Arc", "sch-polygon":"Polygon",
    "sch-image":"Image", "sch-hierarchy-up":"Up hierarchy", "sch-hierarchy-down":"Down hierarchy", "sch-sync-entries":"Synchronise sheet entries and ports…",
    "sch-hop-overs":"Hop-over wire crossings"
  };
  const handles = a => Object.hasOwn(COMMANDS, a);
  const el=(...args)=>WaffleNavCommon.el(...args), button=(label,fn,cls)=>cls==="sch-entry-remove"?WaffleNavCommon.button(label,fn,cls+" ui-dismiss-glyph ui-dismiss-glyph-small"):WaffleNavCommon.actionButton(label,fn,cls);
  // A Place command loads its tools on demand. Focusing or pointing at the command may prepare them.
  const T = () => globalThis.WaffleSchObjectTools;
  function command(a, c, target) {
    // A detached window has one sheet: the main window follows the hierarchy from it.
    if (c.handOver?.(a)) return Promise.resolve();
    if (T()) return T().command(a, c, target);
    if (!globalThis.WaffleLazy) return Promise.reject(Error("This feature is unavailable in this build."));
    const current = WaffleProjectSession.capture(c, {document:true});
    return WaffleLazy.need("WaffleSchObjectTools").then(t => current() && t.command(a, c, target));
  }
  const click = p => T()?.click(p), preview = p => T()?.preview(p) ?? null, finish = () => T()?.finish() ?? false;
  const cancel = () => T()?.cancel(), active = () => !!T()?.active(), floating = () => T()?.floating() ?? null;
  // The shape being drawn, and a click of its tool (editor.js liveTools).
  const live = h => ({name:"shape", tool:"sch-place", again:"Click to start another, or Escape to select.", live:() => h.tool() === "sch-place" && !!floating()?.points.length,
    enter:p => {Promise.resolve(click(p)).catch(e => h.info(e.message));}, back() {floating().points.pop(); h.redraw();}, finish,
    cancel() {floating().points = []; h.redraw(); return "The unfinished shape was discarded.";}});
  const descend = (symbol, entry, c) => command("sch-hierarchy-down", c, {symbol, entry}).catch(e=>c.info(e.message));
  const toolHost = {el, button, descend, grid:GRID};
  const rotatable = i => (i?.kind==="image" && !!i.asset) || ["power", "port", "offsheet", "busentry", "directive", "label", "netlabel"].includes(i?.kind);
  // Text frames and embedded images can't turn.
  const upright = i => i.kind === "textframe" || i.kind === "image" && !i.asset;
  // Whether a quarter turn of `items` changes anything (WaffleSchPlace.transformItems): a lone junction or No ERC
  // marker has no direction.
  const turnable = items => {
    const free = items.filter(i => !upright(i));
    return free.length > 1 || free.some(i => i.kind === "part" || rotatable(i) || !!i.points || Number.isFinite(i.w));
  };
  const floatingTurns = () => {const mode = floating()?.mode; return rotatable({kind:mode === "text" ? "label" : mode});};
  // Double-click: a sheet symbol (or one of its entries) opens the child sheet; a port on a
  // child sheet goes up to the parent's matching entry.
  function dblclick(item, p, c) {
    if (item?.kind==="image" && item.asset || item?.richText ||
        item?.kind==="textframe" && (item.widget || item.calculation || item.math===true)) {
      if (T() || globalThis.WaffleLazy) command("edit-notebook-object",c,item).catch(e=>c.info(e.message));
      return true;
    }
    if (item?.kind === "sheetsymbol") {descend(item, entryAt(item, p, 1.5), c); return true;}
    if (isPort(item)) {
      const parent = globalThis.WaffleHierarchy?.parentOf(c.project(), c.doc().id);
      if (!parent) return false;
      command("sch-hierarchy-up", c, {parent, port:item});
      return true;
    }
    return false;
  }

  // ------------------------------------------------------------------ inspector
  // Object kind names, as the inspector, Place menu and review rows show them.
  const LABELS = {netlabel:"Net label", power:"Power port", port:"Port", offsheet:"Off sheet connector", sheetsymbol:"Sheet symbol", bus:"Bus", busentry:"Bus entry",
    harnessconnector:"Harness connector", signalharness:"Signal harness", noerc:"No ERC", directive:"Directive", textframe:"Text frame", image:"Image", compilemask:"Compile mask", blanket:"Blanket"};
  // A kind's name from LABELS in the case its place wants: "title" for menu headings, "lower" inside a sentence.
  const kindLabel = (kind, style) => { const l = LABELS[kind] || ""; return style === "title" ? l.replace(/\b\w/g, c => c.toUpperCase()) : style === "lower" ? l.toLowerCase() : l; };
  function addControls(parent, build, info) {
    if (globalThis.WaffleSchObjectInspector) build(globalThis.WaffleSchObjectInspector, parent);
    else globalThis.WaffleLazy?.appendOnLoad("WaffleSchObjectInspector", parent, build, info);
  }
  function inspector(s, item, c) {
    addControls(s, (ui, target) => ui.inspector(target, item, c, toolHost), c.info);
  }
  // Signal, Polarity and Tags of net labels, ports, power ports, off-sheet connectors and wires
  // (live on the board, signals.js), and a hyperlinked text's URL.
  // Texts that take a URL (Cmd/Ctrl+click opens it, sch-object-inspector.js): a plain text, or a text frame
  // without rich content (rich text takes its clicks for editing).
  const linkable = i => i?.kind === "label" || i?.kind === "textframe" && !A.isRichTextFrame(i) && i.role !== "frame";
  function directives(s, item, c) {
    if (!DIRECTIVE_KINDS.has(item.kind) && !item.url && !linkable(item)) return;
    addControls(s, (ui, target) => ui.directives?.(target, item, c, toolHost), c.info);
  }
  function partParameters(panel, part, def, c) {
    addControls(panel, (ui, target) => ui.partParameters(target, part, def, c, toolHost), c.info);
  }
  const exported = {floating, linkable, KINDS, DIRECTIVE_KINDS, DIRECTIVE_TYPES, DIRECTIVE_COLORS, NOERC_SYMBOLS, POWER, POWER_TITLES, IO, offsheetIO:A.offsheetIO, SIDES, INK, COMMANDS, LABELS, kindLabel, isBus, busGroup:group, busMembers, busWidth, busKind, busRange, busMalformed, busAlias, busSlots, busNetworks,
    isFrame, frameBounds, frameContents, maskedIds, maskedExport, blanketContains, blanketPerimeter, blanketNets, grips, hasEntries, reflow, resizeAt, withEntryWires, editEntries, resizeBox, entryPort, COMPONENT_KINDS, componentKind, notElectrical, repeatOf, repeatEntry, entryPoint, entryAngle, busEntryEnd,
    hotspots, netSources, portShape, directiveText, box, hit, entryBox, entryAt, edgeAt, validateItem, draw, text, textWidth, hops, hopPath, shownParams, drawParams, make, powerStyleFor, isPort, portsOf, layoutEntries,
    fitSymbol, syncEntries, handles, command, live, click, preview, finish, rotatable, upright, turnable, floatingTurns, cancel, active, dblclick, inspector,
    partParameters, directives, toolHost, owns:i => KINDS.has(i?.kind)};
  WaffleKernelHost.provide("schObjects", exported);
  return exported;
})();
globalThis.document && addEventListener("DOMContentLoaded", () => {
  const N = globalThis.WaffleNavCommon, id = "sch-noerc-unused", opt = after => ({...(after ? {after} : {}), scope:"schematic"});
  N?.menuItem("place", id, "Directives » No ERC on unused pins", opt("sch-noerc"));
  N?.menuItem("place", "sch-directive-netclass", "Directives » Net class", opt(id));
  N?.menuItem("place", "sch-directive-diffpair", "Directives » Differential pair", opt("sch-directive-netclass"));
  N?.menuItem("place", "sch-directive-rule", "Directives » PCB rule", opt("sch-directive-diffpair"));
  N?.menuItem("place", "sch-compile-mask", "Directives » Compile mask", opt("sch-directive-rule"));
  N?.menuItem("place", "sch-blanket", "Directives » Blanket", opt("sch-compile-mask"));
  N?.menuItem("place", "sch-harness-connector", "Harness » Harness connector…", opt("sch-sheet-entry"));
  N?.menuItem("place", "sch-harness-entry", "Harness » Harness entry", opt("sch-harness-connector"));
  N?.menuItem("place", "sch-signal-harness", "Harness » Signal harness", opt("sch-harness-entry"));
  N?.menuItem("place", "sch-auto-wire", "Auto-wire", opt("wire"));
  N?.menuItem("edit", "sch-smart-paste", "Smart paste…", opt("paste-array"));
  N?.menuItem("edit", "sch-move-detach", "Move without wires", opt("split-wire"));
  N?.menuItem("tools", "sch-parameter-manager", "Parameter manager…", opt());
  N?.menuItem("design", "sch-sheet-template", "Sheet template…", opt());
  try {
    const K = globalThis.WaffleKeymap;
    for (const [cmd, category, title, edits, needs] of [
      [id, "Place", "Place No ERC on unused pins (selected parts or sheet)", "document"],
      ["sch-directive-netclass", "Place", "Place Net Class directive"],
      ["sch-directive-diffpair", "Place", "Place Differential Pair directive"],
      ["sch-directive-rule", "Place", "Place PCB Rule directive"],
      ["sch-compile-mask", "Place", "Place compile mask"],
      ["sch-blanket", "Place", "Place blanket"],
      ["sch-harness-connector", "Place", "Place harness connector…"],
      ["sch-harness-entry", "Place", "Place harness entry"],
      ["sch-signal-harness", "Place", "Place signal harness"],
      ["sch-auto-wire", "Place", "Place point-to-point auto-wire"],
      ["sch-smart-paste", "Edit", "Smart paste between ports, net labels and sheet entries"],
      ["sch-move-detach", "Edit", "Move selection without dragging attached wires", "", "some"],
      ["sch-parameter-manager", "Tools", "Parameter Manager (project-wide)"],
      ["sch-sheet-template", "Design", "Sheet templates and title block"]
    ]) K?.registerCommand?.({when:"schematic", id:cmd, title, category, edits, needs});
  } catch {}
  N?.ready(h => h.addLiveTool(WaffleSchObjects.live(h)));
  N?.ready(h => h.registerAction(id, () => (globalThis.WaffleLazy ? WaffleLazy.need(["WaffleSchPlace", "WaffleERC"]) : Promise.resolve()).then(() => WaffleSchPlace.noErcCommand(h), e => h.info(e.message))));
}, {once:true});
