"use strict";
// @ts-ignore CommonJS entry point. Browser and worker loaders declare these files.
if (typeof module!=="undefined" && typeof require==="function") {
  if (!globalThis.WaffleGeometry) require("../../shared/geometry-graphics/geometry.js");
  if (!globalThis.WaffleQueryExchange) require("./query-exchange.js");
  if (!globalThis.WaffleDesignQuery) require("./design-query.js");
}
// Query language of the Filter panel (query-view.js, Panels › Filter, F12), in the spirit of Altium's
// query expressions. A hand-written tokenizer and recursive-descent parser build a small
// AST of the classic spelling. The shared design-query compiler owns all executable predicates.
//
// Grammar (keywords and names are case-insensitive):
//   expr    := or
//   or      := and { ("Or" | "||") and }
//   and     := not { ("And" | "&&") not }
//   not     := ("Not" | "!") not | compare
//   compare := operand [ ("=" | "==" | "<>" | "!=" | "<" | "<=" | ">" | ">=" | "Like") operand ]
//   operand := "(" expr ")" | name [ "(" [ value { "," value } ] ")" ] | value
//   value   := number [unit] | 'text' | "text" | True | False
//   unit    := mm | mil | mils | th | in | inch | cm | um | µm | deg
// Numbers without a unit are millimetres. Like takes * and ? wildcards. 'It''s' escapes a quote.
//
//   Predicates  All IsTrack IsArc IsVia IsPad IsComponent IsPolygon IsRegion IsFill IsText
//               IsKeepout IsWire IsBus IsNetLabel IsPort IsPowerPort IsSheetSymbol IsJunction
//               IsPin IsLocked IsThruHole IsSMD IsSMDPad IsTHPad IsTeardrop IsDiffPair InAnyNet InPolygon
//               OnTop OnBottom OnSignal OnMid OnOutside OnMultiLayer
//   Functions   InNet('x') InNetClass('x') InComponent('U1') InComponentClass('x') OnLayer('Top')
//               InDifferentialPair('x') InDifferentialPairClass('x') HasFootprint('x') OnSheet('x')
//               InxSignal('x') InxSignalClass('x')  (xSignals, xsignals.js: every net the path runs through)
//               InSignal('x') HasTag('x')  (signals.js: every net of signal x, legs, stages and bus members
//               included; a net whose signal, net or bus carries tag x. Without a signals store, signals
//               are the differential pairs and xSignals and tags are the classes of any kind)
//               InNamedPolygon('x') InRoom('x') HasPad('1') HasPad('U1', '1')
//   Built-in classes: InNetClass('All Nets') and InComponentClass('All Components') match every
//   object with a net or a component, unless the design defines a class of that name.
//   Properties  Width HoleSize Diameter Layer Net Designator Comment Footprint Name Text X Y
//               Rotation Length Kind Locked Side PinNumber Signal Polarity ('+', '-' or '')
//   e.g.  IsTrack And OnLayer('Top') And Width < 0.2mm      Comment Like '10k*'
//
// Limits: 2000 characters, 600 tokens, nesting depth 40 and an evaluation step budget, so a
// hostile expression fails fast with a QueryError and never hangs the editor or the server.
//
// Headless API (pure, DOM-free):
//   WaffleQuery.parse(text)                      -> AST (throws QueryError {message, at})
//   WaffleQuery.valid(text)                      -> boolean
//   WaffleQuery.check(text)                      -> {ok, error?, at?, normalized?}
//   WaffleQuery.run(project, doc, text, o)       -> {ids, subs:[{id, part, pin}], count, truncated}
//   WaffleQuery.matcher(text, ctx)               -> object -> boolean (design objects)
//   WaffleQuery.ruleMatcher(text, env)           -> rule object {net, span, layer, component} -> boolean
//   WaffleQuery.fromItem(doc, item)              -> a query that matches objects like this one
//   WaffleQuery.headless(project, args)          -> MCP `query` result
//   WaffleQuery.targets(project, doc, where, o)  -> {where, document_id, ids, count} for an edit, or throws
//   WaffleQuery.resolved(hits)                   -> {resolved_ids, resolved_count, where} for a command result
globalThis.WaffleQuery = (() => {
  const A = () => globalThis.Waffle;
  const D = globalThis.WaffleDesignQueryContext, I = globalThis.WaffleDesignQueryIndex;
  const X = globalThis.WaffleQueryExchange, Q = globalThis.WaffleDesignQuery;
  const {QueryError,tokenize,parse,print,quote,names:NAMES,limits} = globalThis.WaffleQueryExchange.reader;
  const {length:MAX_LENGTH,tokens:MAX_TOKENS,depth:MAX_DEPTH}=limits;
  const MAX_STEPS=4e7, MAX_RESULTS=250000;
  // ------------------------------------------------------------------ xSignals (hs-xsignals)
  // The board's xSignals [{name, from, to, nets?}] and xSignal classes {class: [names]} (signals.js xsView).
  // Index: byName lower(name) -> Set(lower(net)); classes lower(class) -> Set(lower(name)); classNets.
  function xsIndex(doc) {
    const t = doc && globalThis.WaffleSignals?.xsView ? WaffleSignals.xsView(doc) : null, byName = new Map(), classes = new Map(), classNets = new Map();
    if (!t) return {byName, classes, classNets};
    const parts = new Map();
    for (const i of doc.items || []) if (i.kind === "part" && i.ref) parts.set(i.ref, i);
    for (const x of t.xSignals || []) {
      if (!x?.name) continue;
      const nets = Array.isArray(x.nets) && x.nets.length ? x.nets : [parts.get(x.from?.ref)?.pinNets?.[x.from?.pin], parts.get(x.to?.ref)?.pinNets?.[x.to?.pin]];
      byName.set(String(x.name).toLowerCase(), new Set(nets.filter(Boolean).map(n => String(n).toLowerCase())));
      if (x.class) { const k = String(x.class).toLowerCase(); if (!classes.has(k)) classes.set(k, new Set()); classes.get(k).add(String(x.name).toLowerCase()); }
    }
    for (const [k, v] of Object.entries(t.xSignalClasses || {})) { const c = String(k).toLowerCase(); if (!classes.has(c)) classes.set(c, new Set()); for (const n of v || []) classes.get(c).add(String(n).toLowerCase()); }
    for (const [c, names] of classes) { const s = new Set(); for (const n of names) for (const net of byName.get(n) || []) s.add(net); classNets.set(c, s); }
    return {byName, classes, classNets};
  }

  // ------------------------------------------------------------------ names
  // Canonical spellings, keyed by lower case. Aliases map to the same canonical name.
  function check(text,c) {
    try {
      const result=checked(text,queryContext(text,c));
      if (!result.ok) {const d=result.diagnostics[0];return {...result,error:d.message,at:d.span[0]};}
      return {...result,normalized:globalThis.WaffleQueryExchange.nativeInput(text) ? text : print(parse(text))};
    } catch(e) {if (e instanceof QueryError) return {ok:false,error:e.message,at:e.at,diagnostics:[{message:e.message,span:[e.at,e.at]}]};throw e;}
  }
  const valid=text=>check(text).ok;

  // ------------------------------------------------------------------ matching helpers
  const lower = s => String(s ?? "").toLowerCase();
  // Wildcard match (* any run, ? one character), case-insensitive. Linear-time greedy
  // backtracking over one star: O(len(text) * len(pattern)) at worst, no regular expression.
  function glob(pattern, text) {
    const p = lower(pattern), t = lower(text);
    let pi = 0, ti = 0, star = -1, mark = 0;
    while (ti < t.length) {
      if (pi < p.length && (p[pi] === "?" || p[pi] === t[ti])) {pi++; ti++;}
      else if (pi < p.length && p[pi] === "*") {star = pi++; mark = ti;}
      else if (star >= 0) {pi = star + 1; ti = ++mark;}
      else return false;
    }
    while (pi < p.length && p[pi] === "*") pi++;
    return pi === p.length;
  }
  // Layer names: delegate Altium/KiCad/Waffle spelling normalization to WaffleQueryExchange.layerKey.
  const layerKey = X.layerKey;
  const copperIndex = name => { const i = WaffleLayers.index(name); return i < 0 ? null : i; };
  const displayName = WaffleLayers.name;
  // Does an object on `own` (with an optional copper span) sit on the layer the query names?
  function layerMatches(own, span, want) {
    const key = layerKey(want), wl = lower(want), kl = lower(key);
    if (span) {const idx = copperIndex(key); if (idx != null) return span[0] <= idx && idx <= span[1];}
    if (own == null) return false;
    return lower(own) === kl || lower(own) === wl || lower(displayName(own)) === wl;
  }
  const same = (a, b) => a != null && b != null && lower(a) === lower(b);
  const ALL_NETS = "all nets", ALL_COMPONENTS = "all components";
  const insidePoly = globalThis.WaffleGeometry.inRing;
  // Reference+length room index shared by itemBinder and ruleBinder; callers that mutate rooms in place
  // without changing length must pass a fresh array or context.
  function createRoomLookup() {
    let list = null, len = -1, byLower = null;
    return (rooms, name) => {
      if (!Array.isArray(rooms) || !rooms.length) return null;
      if (rooms !== list || rooms.length !== len) {
        list = rooms; len = rooms.length; byLower = new Map();
        for (const r of rooms) {
          if (Array.isArray(r?.points) && r.points.length > 2) {
            const lk = lower(r.name);
            if (!byLower.has(lk)) byLower.set(lk, r);
          }
        }
      }
      return byLower.get(lower(name)) || null;
    };
  }
  // Altium layer groups: signal (any copper), mid (inner copper), outside (top or bottom), multi-layer.
  function layerGroup(group, layer, span) {
    if (span) {
      const single = span[0] === span[1];
      if (group === "signal") return true;
      if (group === "multi") return span[0] === 0 && span[1] === 127 && !single;
      if (group === "mid") return single && span[0] > 0 && span[0] < 127;
      return single && (span[0] === 0 || span[0] === 127);
    }
    if (layer == null) return false;
    const k = layerKey(layer), idx = copperIndex(k);
    if (group === "multi") return k === "Multi";
    if (group === "signal") return idx != null || k === "Multi";
    if (group === "mid") return idx != null && idx > 0 && idx < 127;
    return idx === 0 || idx === 127;
  }
  const GROUPS = {OnSignal:"signal", OnMid:"mid", OnOutside:"outside", OnMultiLayer:"multi"};

  // ------------------------------------------------------------------ design objects
  // An object is a document item, or a pad / pin of a component ({sub:true, part, pin, net}).
  function kindOf(o, docKind) {
    if (o.sub) return docKind === "pcb" ? "pad" : "pin";
    const i = o;
    if (docKind === "pcb") {
      if (i.keepout || /keep-?out/i.test(i.layer || "")) return "keepout";
      if (i.kind === "graphic") {
        if (i.fill && i.fillRect) return "fill";
        if (i.fill) return "region";
        return i.arc ? "arc" : "line";
      }
      if (i.kind === "track" && i.arc) return "arc";
      return i.kind;
    }
    return D?.kind ? D.kind(i) : i.kind;
  }
  const KIND_TESTS = {
    IsTrack:k => k === "track", IsArc:k => k === "arc", IsVia:k => k === "via", IsPad:k => k === "pad", IsComponent:k => k === "part", IsPolygon:k => k === "polygon",
    IsRegion:k => k === "region", IsFill:k => k === "fill", IsText:(k, o) => k === "label" || k === "text" || (k === "textframe" && !globalThis.Waffle?.isRichTextFrame?.(o)), IsKeepout:k => k === "keepout",
    IsWire:k => k === "wire", IsBus:k => k === "bus" || k === "busentry", IsNetLabel:k => k === "netlabel", IsPort:k => k === "port" || k === "offsheet",
    IsPowerPort:k => k === "power", IsSheetSymbol:k => k === "sheetsymbol", IsJunction:k => k === "junction", IsPin:k => k === "pin" || k === "pad"
  };
  function trackLength(pts) {let s = 0; for (let k = 1; k < (pts?.length || 0); k++) s += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]); return s;}

  // Context for one document: lazily computed net maps and classes, cached per revision.
  const contexts = new WeakMap();
  function context(project, doc, o = {}) {
    const defs = o.defs || new Map((project?.library || []).map(d => [d.id, d]));
    // No revision given with the editor's defs map (it is kept across item edits): the editor's revision.
    const host = globalThis.WaffleNavHost, key = o.revision ?? (o.defs && o.defs === host?.defs?.() ? "nav:" + host.revision?.() : null);
    let c = contexts.get(doc);
    if (c && c.items === doc.items && c.length === doc.items.length && c.revision === key && c.defs === defs && c.project === project) return c;
    c = {doc, defs, project, items:doc.items, length:doc.items.length, revision:key, kind:doc.kind};
    let netMap, netClasses, pairs, ccMap, sigEnv;
    const boardOf = () => doc.kind === "pcb" ? doc : project && A().currentBoard(project, doc);
    // Signals (signals.js): the scope seam when the project has a signals store, else null (legacy keys).
    c.signals = () => {
      if (sigEnv !== undefined) return sigEnv;
      sigEnv = null;
      const b = boardOf();
      try { if (b && project?.signals) sigEnv = globalThis.WaffleSignals?.scopeEnv?.(b, project, {defs}) || null; } catch { sigEnv = null; }
      return sigEnv;
    };
    c.xs = () => c.signals()?.xs || (c.xsCache ??= xsIndex(boardOf() || doc));
    c.schNets = () => {
      if (netMap !== undefined) return netMap;
      netMap = null;
      if (doc.kind !== "schematic") return netMap;
      try {netMap = globalThis.WaffleHierarchy && project ? WaffleHierarchy.sheetNets(project, doc, defs) : A().connectivity(doc, defs);} catch {netMap = null;}
      return netMap;
    };
    const rulesOf = () => {
      const board = boardOf();
      if (!board) return null;
      try {if (globalThis.WaffleRules?.netClasses) return {netClasses:WaffleRules.netClasses(board, {project}), raw:WaffleRules.stored(board, project)};} catch {}
      return {netClasses:{}, raw:null};
    };
    c.netClass = name => {
      if (netClasses === undefined) {
        netClasses = new Map();
        const env = c.signals(), r = env ? null : rulesOf();
        for (const [k, v] of env ? env.classes : Object.entries(r?.netClasses || {})) netClasses.set(lower(k), new Set((v instanceof Set ? [...v] : Array.isArray(v) ? v : []).map(lower)));
      }
      return netClasses.get(lower(name)) || null;
    };
    c.pairs = () => {
      if (pairs) return pairs;
      pairs = {byNet:new Map(), classes:new Map()};
      const env = c.signals();
      if (env) {
        for (const p of env.pairs.values()) {pairs.byNet.set(lower(p.positive), p.name); pairs.byNet.set(lower(p.negative), p.name);}
        for (const [k, v] of env.pairClasses) pairs.classes.set(lower(k), new Set([...v].map(lower)));
        return pairs;
      }
      const raw = rulesOf()?.raw;
      for (const p of Array.isArray(raw?.diffPairs) ? raw.diffPairs : []) {pairs.byNet.set(lower(p.positive), p.name); pairs.byNet.set(lower(p.negative), p.name);}
      for (const [k, v] of Object.entries(raw?.diffPairClasses || {})) pairs.classes.set(lower(k), new Set((Array.isArray(v) ? v : []).map(lower)));
      return pairs;
    };
    c.componentClass = name => {
      if (ccMap === undefined) {
        ccMap = new Map();
        const CC = globalThis.WaffleComponentClasses, board = doc.kind === "pcb" ? doc : null;
        if (CC && board) try {for (const [k, v] of CC.map(board, project)) ccMap.set(lower(k), new Set([...v].map(lower)));} catch {}
        // A schematic has no component classes of its own: use the board's, by designator.
        if (CC && !board) {const b = boardOf(); if (b) try {for (const [k, v] of CC.map(b, project)) ccMap.set(lower(k), new Set([...v].map(lower)));} catch {}}
      }
      return ccMap.get(lower(name)) || null;
    };
    contexts.set(doc, c);
    return c;
  }
  function netOf(c, o) {
    if (o.sub) return c.kind === "pcb" ? o.net || "" : c.schNets()?.byPin?.get(o.ownerId + "/" + o.pin) || "";
    return A().itemNet(c.doc, o, c.schNets);
  }
  function layerOf(c, o) {
    if (c.kind !== "pcb") return null;
    if (o.sub) return o.layer || "Multi";
    if (o.kind === "part") return o.layer === "Bottom" ? "Bottom" : "Top";
    if (o.kind === "via") return o.layer || "Multi";
    return o.layer || (o.kind === "label" ? "Silk" : o.kind === "track" ? "Top" : null);
  }
  function spanOf(c, o) {
    if (c.kind !== "pcb") return null;
    if (o.kind === "via" && !o.sub) {
      const a = copperIndex(o.fromLayer), b = copperIndex(o.toLayer);
      return a != null && b != null ? [Math.min(a, b), Math.max(a, b)] : [0, 127];
    }
    if (o.sub && (o.drill > 0 || !o.layer || o.layer === "Multi")) return o.drill > 0 || o.layer === "Multi" ? [0, 127] : null;
    if (!o.sub && o.kind === "pad" && (o.drill > 0 || o.layer === "Multi")) return [0, 127];
    return null;
  }
  const refOf = o => o.sub ? o.part.ref : o.kind === "part" ? o.ref : null;
  function itemBinder(c) {
    const kind = o => kindOf(o, c.kind);
    const pred = name => {
      if (name === "All") return () => true;
      if (KIND_TESTS[name]) {const t = KIND_TESTS[name]; return o => t(kind(o), o);}
      if (name === "IsLocked") return o => (o.sub ? o.part : o).locked === true;
      if (name === "IsThruHole") return o => (kind(o) === "pad" || kind(o) === "via") && (o.drill || 0) > 0;
      if (name === "IsSMD" || name === "IsSMDPad") return o => kind(o) === "pad" && !((o.drill || 0) > 0);
      if (name === "IsTHPad") return o => kind(o) === "pad" && (o.drill || 0) > 0;
      if (name === "IsTeardrop") return o => !o.sub && (o.teardrop === true || typeof o.groupId === "string" && o.groupId.startsWith("teardrop:"));
      if (name === "IsDiffPair") return o => {const n = netOf(c, o); return !!n && c.pairs().byNet.has(lower(n));};
      if (name === "InAnyNet") return o => !!netOf(c, o);
      if (name === "InPolygon") return o=>kind(o)==="polygon" || o.polygonId!=null || o.polygon!=null;
      if (GROUPS[name]) {const g = GROUPS[name]; return o => c.kind === "pcb" && kind(o) !== "part" && layerGroup(g, layerOf(c, o), spanOf(c, o));}
      if (name === "OnTop" || name === "OnBottom") {const l = name === "OnTop" ? "Top" : "Bottom"; return o => layerMatches(layerOf(c, o), spanOf(c, o), l);}
      return () => false;
    };
    // Points that must lie inside a room for InRoom: the outline of lines and areas, the
    // box corners of a component, the centre of a pad or via.
    function pointsOf(o) {
      if (o.sub) return o.at ? [o.at] : [];
      if (Array.isArray(o.points) && o.points.length) return o.points;
      if (o.kind === "part") {const b = globalThis.WaffleNavCommon?.itemBox?.(c.doc, c.defs, o); if (b && b.every(Number.isFinite)) return [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]];}
      return Number.isFinite(o.x) && Number.isFinite(o.y) ? [[o.x, o.y]] : [];
    }
    const padsOf = part => {const d = c.defs.get(part.def); return (c.kind === "pcb" ? Waffle.placedFootprint(c.defs, part, c.doc)?.pads : d?.symbol?.pins || d?.pins) || [];};
    const roomLookup = createRoomLookup();
    const fn = (name, arg, args = [arg]) => {
      switch (name) {
        case "InNet": return o => same(netOf(c, o), arg);
        case "InNetClass": return o => {const s = c.netClass(arg), n = netOf(c, o); return s ? !!n && s.has(lower(n)) : lower(arg) === ALL_NETS && !!n;};
        case "InComponent": return o => same(refOf(o), arg);
        case "InComponentClass": return o => {const s = c.componentClass(arg), r = refOf(o); return s ? !!r && s.has(lower(r)) : lower(arg) === ALL_COMPONENTS && !!r;};
        case "InNamedPolygon": return o => kind(o) === "polygon" && same(o.name || "", arg);
        case "InRoom": return o => {const room = roomLookup(c.doc.rooms, arg); if (!room || c.kind !== "pcb") return false; const pts = pointsOf(o); return pts.length > 0 && pts.every(p => insidePoly(p, room.points));};
        case "HasPad": {
          const [a, b] = args.length > 1 ? args : [null, args[0]];
          return o => {
            if (o.sub) return (a == null || same(o.part.ref, a)) && glob(b, o.pin);
            if (o.kind !== "part" || a != null && !same(o.ref, a)) return false;
            return padsOf(o).some(p => glob(b, String(p.number ?? "")));
          };
        }
        case "OnLayer": return o => layerMatches(layerOf(c, o), spanOf(c, o), arg);
        case "InDifferentialPair": return o => {const n = netOf(c, o); if (!n) return false; if (same(c.pairs().byNet.get(lower(n)), arg)) return true; const s = c.signals()?.signalOf(n); return !!s && s.kind === "diff" && same(s.name, arg);};
        case "InDifferentialPairClass": return o => {const n = netOf(c, o), p = n && c.pairs().byNet.get(lower(n)), s = c.pairs().classes.get(lower(arg)); return !!p && (same(arg, "All Differential Pairs") || !!s && s.has(lower(p)));};
        case "HasFootprint": return o => {const part = !o.sub && o.kind === "part" ? o : null; const d = part && c.defs.get(part.def); return !!d && (same(d.name, arg) || same(d.footprint?.name, arg) || same(d.id, arg) || glob(arg, d.footprint?.name || d.name || ""));};
        case "OnSheet": return () => same(c.doc.name, arg) || same(c.doc.id, arg);
        case "InxSignal": {let ix = null; return o => {ix ??= c.xs(); const n = netOf(c, o); return !!n && !!ix.byName.get(lower(arg))?.has(lower(n));};}
        case "InxSignalClass": {let ix = null; return o => {ix ??= c.xs(); const n = netOf(c, o); return !!n && !!ix.classNets.get(lower(arg))?.has(lower(n));};}
        // Signals and tags (signals.js); without a store: pairs and xSignals, classes of any kind.
        case "InSignal": {let sigEnv = null, sigNets = null; return o => {const n = netOf(c, o); if (!n) return false; const env = c.signals(); if (env) { if (env !== sigEnv) { sigEnv = env; sigNets = env.netsOfSignal(arg); } return sigNets.has(n); }
          return same(c.pairs().byNet.get(lower(n)), arg) || !!c.xs().byName.get(lower(arg))?.has(lower(n));};}
        case "HasTag": return o => {const n = netOf(c, o); if (!n) return false; const env = c.signals(); if (env) return env.hasTag(n, arg);
          const p = c.pairs().byNet.get(lower(n)), pc = c.pairs().classes.get(lower(arg));
          return !!c.netClass(arg)?.has(lower(n)) || !!p && !!pc?.has(lower(p)) || !!c.xs().classNets.get(lower(arg))?.has(lower(n));};
      }
      return () => false;
    };
    const prop = name => {
      switch (name) {
        case "Signal": return o => {const n = netOf(c, o); if (!n) return null; const env = c.signals(); return env ? env.signalOf(n)?.name ?? null : c.pairs().byNet.get(lower(n)) ?? null;};
        case "Polarity": return o => {const n = netOf(c, o), s = n && c.signals()?.signalOf(n); return s ? s.polarity === 1 ? "+" : s.polarity === -1 ? "-" : "" : null;};
        case "Width": return o => o.sub ? null : (o.kind === "track" || o.kind === "graphic" || o.kind === "wire") ? o.width ?? (o.kind === "track" ? .25 : null) : null;
        case "PadIsPlated": return o => c.kind === "pcb" && (o.sub || o.kind === "pad") ? o.plated !== false : null;
        case "HoleSize": return o => (o.sub || o.kind === "pad" || o.kind === "via") && o.drill > 0 ? o.drill : (o.kind === "via" || o.sub || o.kind === "pad") ? 0 : null;
        case "Diameter": return o => o.kind === "via" && !o.sub ? o.diameter ?? null : o.sub || o.kind === "pad" ? Math.max(o.w || 0, o.h || 0) || null : null;
        case "Layer": return o => layerOf(c, o);
        case "Net": return o => netOf(c, o) || null;
        case "Designator": return o => refOf(o);
        case "Comment": return o => !o.sub && o.kind === "part" ? o.value ?? null : null;
        case "Footprint": return o => {const part = !o.sub && o.kind === "part" ? o : null; const d = part && c.defs.get(part.def); return d ? d.footprint?.name || d.name || d.id : null;};
        case "Name": return o => o.sub ? o.name ?? o.pin ?? null : o.name ?? o.text ?? null;
        case "Text": return o => o.sub ? null : o.text ?? null;
        case "X": return o => o.sub ? o.at?.[0] ?? null : Number.isFinite(o.x) ? o.x : null;
        case "Y": return o => o.sub ? o.at?.[1] ?? null : Number.isFinite(o.y) ? o.y : null;
        case "Rotation": return o => o.sub ? null : Number.isFinite(o.angle) ? ((o.angle % 360) + 360) % 360 : o.kind === "part" ? 0 : null;
        case "Length": return o => o.sub ? null : o.points ? trackLength(o.points) : null;
        case "Kind": return o => kind(o);
        case "Locked": return o => (o.sub ? o.part : o).locked === true;
        case "Side": return o => {const p = o.sub ? o.part : o; return c.kind === "pcb" && (p.kind === "part") ? (p.layer === "Bottom" ? "Bottom" : "Top") : null;};
        case "PinNumber": return o => o.sub ? o.pin : null;
      }
      return () => null;
    };
    return {pred, fn, prop};
  }
  // Per-rule-matcher caches keyed by collection reference + size/length; env collections are treated as
  // immutable snapshots during a rule pass (callers pass a fresh collection or env after edits).
  function createRuleCaches() {
    const lowerMaps = new WeakMap(), lowerSets = new WeakMap(), sigNetsCache = new WeakMap(), pathTagsCache = new WeakMap();
    const classOf = (map, name) => {
      if (!map || !map.size) return null;
      const exact = map.get(name);
      if (exact) return exact;
      let entry = lowerMaps.get(map);
      if (!entry || entry.size !== map.size) {
        const low = new Map();
        for (const [k, v] of map) { const lk = lower(k); if (!low.has(lk)) low.set(lk, v); }
        entry = {size: map.size, low};
        lowerMaps.set(map, entry);
      }
      return entry.low.get(lower(name)) || null;
    };
    const has = (set, v) => {
      if (!set || !set.size || v == null) return false;
      if (set.has(v)) return true;
      let entry = lowerSets.get(set);
      if (!entry || entry.size !== set.size) {
        const low = new Set();
        for (const x of set) low.add(lower(x));
        entry = {size: set.size, low};
        lowerSets.set(set, entry);
      }
      return entry.low.has(lower(v));
    };
    const roomLookup = createRoomLookup();
    let pathList = null, pathLen = -1, pathSignalByLower = null;
    const signalOfPath = (S, name) => {
      const paths = S.model.paths();
      if (!Array.isArray(paths) || !paths.length) return null;
      if (paths !== pathList || paths.length !== pathLen) {
        pathList = paths; pathLen = paths.length; pathSignalByLower = new Map();
        for (const p of paths) {
          const lk = lower(p?.name);
          if (!pathSignalByLower.has(lk)) pathSignalByLower.set(lk, p);
        }
      }
      return pathSignalByLower.get(lower(name)) || null;
    };
    const cachedBySignal = (store, S, key, compute) => {
      let byKey = store.get(S);
      if (!byKey) store.set(S, byKey = new Map());
      const lk = lower(key);
      let s = byKey.get(lk);
      if (!s) byKey.set(lk, s = compute(key));
      return s;
    };
    return {
      classOf, has, roomLookup, signalOfPath,
      netsOfSignal: (S, arg) => cachedBySignal(sigNetsCache, S, arg, a => S.netsOfSignal(a)),
      pathTagsOf: (S, name) => cachedBySignal(pathTagsCache, S, name, n => S.pathTags(n)),
    };
  }
  // Rule objects (rules.js compile): {net, pair?, span?, layer?, component?, kind?, width?, drill?, diameter?,
  // pin?, padKind?, teardrop?, polygon?, box?, at?}. DRC copper carries its kind (track, arc, pad, via, region,
  // fill); polygons carry kind "polygon" and their name.
  // A rule object without a kind satisfies every Is* test (the rule decides what it checks).
  function ruleBinder(env = {}) {
    const {classOf, has, roomLookup, signalOfPath, netsOfSignal, pathTagsOf} = createRuleCaches();
    const pairName = o => env.pairName ? env.pairName(o) : o.pair;
    const pred = name => {
      if (name === "All") return () => true;
      if (KIND_TESTS[name]) {const t = KIND_TESTS[name]; return o => !o.kind || t(o.kind, o);}
      if (name === "IsSMD" || name === "IsSMDPad") return o => !o.kind || o.kind === "pad" && !(o.drill > 0);
      if (name === "IsTHPad" || name === "IsThruHole") return o => !o.kind || (o.kind === "pad" || name === "IsThruHole" && o.kind === "via") && o.drill > 0;
      if (name === "IsTeardrop") return o => o.teardrop === true;
      if (name === "IsDiffPair") return o => !!pairName(o);
      if (name === "InAnyNet") return o => !!o.net;
      if (name === "InPolygon") return o=>o.kind==="polygon" || o.polygonId!=null || o.item?.polygon!=null;
      if (GROUPS[name]) {const g = GROUPS[name]; return o => o.kind !== "part" && layerGroup(g, o.layer, o.span);}
      if (name === "OnTop" || name === "OnBottom") {const l = name === "OnTop" ? "Top" : "Bottom"; return o => layerMatches(o.layer, o.span, l);}
      return o => !o.kind;
    };
    const boxIn = (o, poly) => o.box ? [[o.box[0], o.box[1]], [o.box[2], o.box[1]], [o.box[2], o.box[3]], [o.box[0], o.box[3]]].every(p => insidePoly(p, poly)) : !!o.at && insidePoly(o.at, poly);
    const fn = (name, arg, args = [arg]) => {
      switch (name) {
        case "InNet": return o => same(o.net, arg);
        case "InNetClass": {const builtin = lower(arg) === ALL_NETS; return o => {const s = classOf(env.classes, arg); return !!o.net && (s ? has(s, o.net) : builtin);};}
        case "InComponent": return o => same(o.component, arg);
        case "InComponentClass": {const builtin = lower(arg) === ALL_COMPONENTS; return o => {if (!o.component) return false; const s = classOf(env.ccMap?.(), arg); return s ? has(s, o.component) : builtin;};}
        case "InNamedPolygon": return o => o.kind === "polygon" && same(o.polygon || "", arg);
        case "InRoom": return o => {const room = roomLookup(env.rooms?.(), arg); return !!room && boxIn(o, room.points);};
        case "HasPad": {const [a, b] = args.length > 1 ? args : [null, args[0]]; return o => o.pin != null && (a == null || same(o.component, a)) && glob(b, o.pin);}
        case "OnLayer": return o => {const k = layerKey(arg), idx = (env.copperIndex || copperIndex)(k); return idx != null && o.span ? o.span[0] <= idx && idx <= o.span[1] : layerMatches(o.layer, null, arg);};
        // A diff signal's name covers all its stages (signals.js), as the rule scope kind does.
        case "InDifferentialPair": return o => { if (same(pairName(o), arg)) return true; const s = o.net && env.signals?.signalOf(o.net); return !!s && s.kind === "diff" && same(s.name, arg); };
        case "InDifferentialPairClass": return o => same(arg, "All Differential Pairs") ? !!pairName(o) : has(classOf(env.pairClasses, arg), pairName(o));
        // Rule scopes: an object with an xSignal name (xsignals.js DRC) matches by name, any other by its net.
        case "InxSignal": {let ix = null; return o => {ix ??= env.signals?.xs || xsIndex(env.doc?.()); return o.xSignal != null ? same(o.xSignal, arg) : !!o.net && !!ix.byName.get(lower(arg))?.has(lower(o.net));};}
        case "InxSignalClass": {let ix = null; return o => {ix ??= env.signals?.xs || xsIndex(env.doc?.()); return o.xSignal != null ? !!ix.classes.get(lower(arg))?.has(lower(o.xSignal)) : !!o.net && !!ix.classNets.get(lower(arg))?.has(lower(o.net));};}
        // Signals and tags (signals.js scopeEnv as env.signals); without a store: pairs and xSignals, classes of any kind.
        case "InSignal": {let ix = null; return o => {const S = env.signals; if (o.xSignal != null && S) { const p = signalOfPath(S, o.xSignal); if (p) return same(p.signal, arg); }
          if (!o.net) return false; if (S) return netsOfSignal(S, arg).has(o.net); ix ??= xsIndex(env.doc?.()); return same(pairName(o), arg) || !!ix.byName.get(lower(arg))?.has(lower(o.net));};}
        case "HasTag": {let ix = null; return o => {const S = env.signals; if (S) return o.xSignal != null ? pathTagsOf(S, o.xSignal).has(lower(arg)) : S.hasTag(o.net, arg);
          ix ??= xsIndex(env.doc?.()); if (o.xSignal != null) return !!ix.classes.get(lower(arg))?.has(lower(o.xSignal));
          return !!o.net && (has(classOf(env.classes, arg), o.net) || has(classOf(env.pairClasses, arg), pairName(o)) || !!ix.classNets.get(lower(arg))?.has(lower(o.net)));};}
      }
      return () => false;
    };
    const prop = name => {
      if (name === "Signal") return o => o.net ? env.signals?.signalOf(o.net)?.name ?? pairName(o) ?? null : null;
      if (name === "Polarity") return o => {const s = o.net && env.signals?.signalOf(o.net); return s ? s.polarity === 1 ? "+" : s.polarity === -1 ? "-" : "" : null;};
      if (name === "PadIsPlated") return o => o.kind === "pad" ? o.plated !== false : null;
      if (name === "Kind") return o => o.kind ? (D?.kind ? D.kind(o) : kindOf(o, env.doc?.()?.kind)) : null;
      const key = {Net:"net", Layer:"layer", Designator:"component", Width:"width", HoleSize:"drill", Diameter:"diameter"}[name];
      return key ? o => o[key] ?? null : () => null;
    };
    return {pred, fn, prop};
  }

  // Only the shared native plan evaluates expressions. These callbacks project the editor's
  // component sub-pins, layer spans and membership stores onto its typed subject interface.
  function planContext(c, env, options) {
    const X=globalThis.WaffleQueryExchange, design=globalThis.WaffleDesignQuery;
    if (!X || !design) throw new QueryError("The design query compiler is unavailable.");
    const binder=c ? itemBinder(c) : ruleBinder(env), getters=new Map(), memberships=new Map();
    for (const [key,field] of Object.entries(X.fields)) {
      if (key!=="CompPinCount") getters.set(field.toLowerCase(),binder.prop(key));
    }
    if (c) getters.set("pincount",row=>{
      if (!row.sub && row.kind==="part") {
        const def=c.defs.get(row.def), pins=c.kind==="pcb" ? Waffle.placedFootprint(c.defs, row, c.doc)?.pads : def?.symbol?.pins || def?.pins;
        if (Array.isArray(pins)) return pins.length;
      }
      return null;
    });
    for (const [key,field] of Object.entries(X.bools)) if (!getters.has(field.toLowerCase())) getters.set(field.toLowerCase(),binder.pred(key));
    const fns=new Map(Object.keys(X.relations).map(key=>[X.relations[key][0],key]));
    fns.set("net","InNet");fns.set("component","InComponent");fns.set("polygon","InNamedPolygon");
    return design.context(c?.project || env?.project,c?.doc || env?.doc?.(),{
      defs:c?.defs, revision:c?.revision, retainGeometry:false, ...(options?.store ? {store:options.store} : null),
      fieldValue(row,key) {return getters.get(key.toLowerCase())?.(row.sub ? row : row.item || row);},
      relation(row,family,target) {
        const fn=fns.get(family);if (!fn) return undefined;
        let values=memberships.get(family);if (!values) memberships.set(family,values=new Map());
        if (!values.has(target.name)) values.set(target.name,binder.fn(fn,target.name));
        return values.get(target.name)(row.sub ? row : row.item || row);
      }
    });
  }
  function queryContext(text,c,options) {
    if (typeof text !== "string" || !X.nativeInput(text)) return planContext(c || null, null, options);
    // A prepared native context can carry a particular channel and its BOM population.
    return c?.__nativeContext ? c : D.context(c?.project,c?.doc,{defs:c?.defs,revision:c?.revision,retainGeometry:false,...options});
  }
  function suggestionsOf(text,sourceMap,alternatives) {
    const native = X.nativeInput(text);
    return (alternatives || []).map(a => {
      const span=X.originalSpan(sourceMap,a.span), delimiter=text[span[0]];
      const quoteNative = globalThis.WaffleDesignQueryRecord?.quote || (v => '"' + String(v).replace(/\\/g,"\\\\").replace(/"/g,'\\"') + '"');
      const replacement=native ? quoteNative(a.value) : delimiter==='"' ? '"'+a.value.replace(/"/g,'""')+'"' : quote(a.value);
      return {code:"case-alternative",field:a.field,span,replacement,label:"Use "+a.value};
    });
  }
  function planCost(plan) {
    const nodes=[plan.ast];
    let cost=1;
    while(nodes.length) {
      const n=nodes.pop();
      if(!n)continue;
      cost++;
      if(n.arg)nodes.push(n.arg);
      if(n.args)nodes.push(...n.args);
    }
    return cost;
  }
  function checked(text,ctx) {
    const lowered=globalThis.WaffleQueryExchange?.fromClassic(text,{layer:layerKey});
    if (!lowered) throw new QueryError("The Filter expression reader is unavailable.");
    if (!lowered.ok) return lowered;
    const result=globalThis.WaffleDesignQuery.compile(lowered.scope,ctx);
    return {...globalThis.WaffleQueryExchange.translateResult(result,lowered.map),scope:lowered.scope,sourceMap:lowered.map};
  }
  function matcher(text,c,o={}) {
    const ctx=queryContext(text,c,o.store ? {store:o.store} : undefined), result=checked(text,ctx);
    const problem=result.diagnostics?.[0];
    if (!result.ok || !result.plan) throw new QueryError(problem?.message || "Invalid query.",problem?.span?.[0] ?? 0);
    const native=X.nativeInput(text);
    const budget={steps:0,max:o.maxSteps || MAX_STEPS};
    const cost=planCost(result.plan);
    let unknown=0, missing;
    const subject=item=>D.subject(c.doc,item,c);
    const test=row=>{
      budget.steps+=cost;
      if(budget.steps>budget.max) throw new QueryError("The query is too costly to evaluate on this design.");
      const verdict=result.plan.evaluate(row);
      if (typeof verdict !== "boolean") {
        unknown++;
        missing ||= verdict || undefined;
      }
      return verdict === true;
    };
    const f=item=>test(item.sub ? item : subject(item));
    f.test=test;
    f.net=row=>native ? ctx.netName(row) : netOf(c,row);
    f.missing=()=>missing;f.subject=subject;f.result=result;f.unknown=()=>unknown;f.budget=budget;f.normalized=globalThis.WaffleQueryExchange.nativeInput(text) ? text : print(parse(text));
    f.diagnostics=result.diagnostics;return f;
  }
  function ruleMatcher(text,env={}) {
    let result;
    try {result=checked(text,planContext(null,env));}
    catch(e){if(!(e instanceof QueryError))throw e;result={ok:false,diagnostics:[{message:e.message,span:[0,text.length]}]};}
    const test=result.plan?.test || (()=>null), matches=row=>test(row)===true;
    return Object.assign(matches,{test,complete:result.ok,diagnostics:result.diagnostics});
  }
  const PART_KINDS = new Set(["resistor", "capacitor", "inductor", "led"]);
  function run(project, doc, text, o = {}) {
    const c = context(project, doc, o), f = matcher(text, c, o);
    const ids = [], subs = [];
    const deadline = o.timeLimit ? Date.now() + o.timeLimit : 0;
    let truncated = false, n = 0;
    const planKind = f.result.plan.kind;
    const isPartKind = PART_KINDS.has(planKind);
    const withSubs = o.subs !== false && (planKind === "object" || planKind === "pad" || planKind === "pin");
    function* subjects() {
      if (planKind === "net") {
        const ctx = queryContext(text, c, o.store ? {store: o.store} : undefined), seen = new Set();
        for (const item of doc.items) for (const name of D.projectOwner(doc, item, ctx, {nets:true})) {
          if (seen.has(name)) continue;
          seen.add(name);
          yield D.netSubject(doc, name);
        }
        return;
      }
      for (const item of doc.items) {
        if (planKind === "object") {
          yield* D.projectOwner(doc, item, c, {parent:true, terminals:withSubs});
          continue;
        }
        const pk = D.placedKind(doc, item);
        // A free pad is a pad object of its own; a part's pads and pins come from its terminals. A note
        // may be a text frame (the plan's acceptsKind tests Waffle.isNoteTextFrame).
        const matchParent = pk === planKind || (isPartKind && pk === "part") || planKind === "note" && pk === "textframe";
        const matchSub = withSubs && pk === "part";
        if (matchParent || matchSub) yield* D.projectOwner(doc, item, c, {parent:matchParent, terminals:matchSub});
      }
    }
    const onMatch = o.onMatch;
    for (const row of subjects()) {
      if (deadline && (++n & 1023) === 0 && Date.now() > deadline) {truncated = true; break;}
      if (!f.test(row)) continue;
      if (onMatch) onMatch(row);
      if (row.sub) {if (subs.length >= MAX_RESULTS) {truncated = true; break;} subs.push({...row, net:f.net(row) ?? ""});}
      else {if (ids.length >= MAX_RESULTS) {truncated = true; break;} ids.push(row.id);}
    }
    let suggestions=[];
    if (o.suggestions && !truncated && !f.missing() && !ids.length && !subs.length && globalThis.WaffleDesignQuery.caseSuggestions) {
      // Only revisit the same authorized active document after its exact search completes.
      // The common plan verifies alternative spellings against the other conditions.
      function* rows() {
        for (const row of subjects()) {
          if (deadline && Date.now()>deadline) {truncated=true;return;}
          yield row;
        }
      }
      const alternatives=globalThis.WaffleDesignQuery.caseSuggestions(f.result.plan,rows());
      if (!truncated) suggestions=suggestionsOf(text,f.result.sourceMap,alternatives);
    }
    const missing=f.missing();
    const diagnostics=missing ? [...f.diagnostics,{...missing,span:globalThis.WaffleQueryExchange.originalSpan(f.result.sourceMap,missing.span)}] : f.diagnostics;
    return {ids,subs,count:ids.length+subs.length,kind:f.result.plan.kind,truncated,complete:!truncated && !missing,steps:f.budget.steps,
      normalized:f.normalized,diagnostics,unknown:f.unknown(),suggestions};
  }
  async function runIndexed(project,doc,text,o = {}) {
    const c=context(project,doc,o), ctx=queryContext(text,c,{signal:o.signal,...(o.store ? {store:o.store} : null)});
    const lowered=X.fromClassic(text,{layer:layerKey});
    if (!lowered.ok) return lowered;
    const native=X.nativeInput(text);
    const prepared=await Q.prepare(lowered.scope,ctx);
    if (!prepared.ok) return X.translateResult(prepared,lowered.map);
    let index;
    const clock=()=>globalThis.performance?.now?.() ?? Date.now();
    const result=await I.runDocument(prepared.plan,ctx,{...o,project,localFilter:true,
      limit:MAX_RESULTS*2+1,budget:{remaining:Math.floor((o.maxSteps || MAX_STEPS)/planCost(prepared.plan)),
        deadline:o.timeLimit ? clock()+o.timeLimit : Infinity},onIndex:value=>{index=value;}});
    const ids=[], subs=[];
    for (const entry of result.rows || []) {
      const row=index.lookup(I.idOf(entry));
      if (row.sub) {
        const net=native ? ctx.netName(row) : netOf(c,row);
        if(subs.length < MAX_RESULTS)subs.push({...row,net:net ?? ""});
      }
      else if(ids.length < MAX_RESULTS) ids.push(row.id);
    }
    const count=ids.length+subs.length, truncated=result.diagnostic?.code==="budget" || count<(result.count ?? 0);
    const diagnostics=Array.isArray(result.diagnostic?.span)
      ? [{...result.diagnostic,span:X.originalSpan(lowered.map,result.diagnostic.span)}] : [];
    const fatal=result.diagnostic?.code && ["denied","stale","cancelled"].includes(result.diagnostic.code);
    return {ok:!fatal,ids,subs,count,kind:prepared.plan.kind,truncated,source:lowered.scope.source,complete:result.complete && !truncated,
      diagnostics,hints:X.translateResult(prepared,lowered.map).hints, unknown:result.unknown || 0,visited:result.checked,
      suggestions:suggestionsOf(text,lowered.map,result.suggestions)};
  }
  // A query that finds objects like `item` (the query helper's "From selection").
  function fromItem(doc, item, o = {}) {
    if (!item) return "";
    const c = context(o.project || null, doc, o), k = kindOf(item, doc.kind), parts = [];
    const pred = Object.entries(KIND_TESTS).find(([, t]) => t(k, item))?.[0];
    if (pred) parts.push(pred);
    if (k === "part" && item.ref) parts.push("InComponent(" + quote(item.ref) + ")");
    const net = netOf(c, item);
    if (net) parts.push("InNet(" + quote(net) + ")");
    const layer = layerOf(c, item);
    if (layer && k !== "part" && k !== "via") parts.push("OnLayer(" + quote(layer) + ")");
    if (k === "track" && item.width) parts.push("Width = " + String(item.width) + "mm");
    return parts.join(" And ") || "All";
  }

  // ------------------------------------------------------------------ edit targeting (where)
  // The objects one native query selects in one document, for commands that otherwise take ids.
  // A search may be lenient. A selection that is about to be edited is exact or refused: an
  // incomplete, oversized, empty or sub-object result never stands in for the intended objects.
  const MAX_TARGETS=5000;
  function targets(project, doc, where, o = {}) {
    const text=String(where ?? "").trim(), refuse=m=>{throw Error("The where query "+m);};
    if (o.picked) throw Error("Give where, or ids and designators, not both.");
    if (o.named === false) throw Error("Name the document the where query selects in: pass document_id.");
    if (doc.kind === "panel") refuse("needs a schematic or PCB document.");
    if (!text) refuse("is empty.");
    if (!X.nativeInput(text)) {
      const head=/^[A-Za-z]+/.exec(text)?.[0];
      refuse(head && X.nativeInput(head) ? 'has an error after "'+head+'": continue with where, in, on layer or near, for example '+head+" where locked."
        : 'must be in the design query language, for example track where width < 0.2 mm or part where value = "10k".');
    }
    let r;
    try {r=run(project,doc,text,{maxSteps:o.maxSteps || MAX_STEPS,suggestions:true});}
    catch (e) {if (e instanceof QueryError) refuse("has an error"+(e.at >= 0 ? " at character "+(e.at+1) : "")+": "+e.message); throw e;}
    if (r.kind === "net") refuse("selects nets, not objects. Select their copper instead, for example track in net GND.");
    if (!r.complete) refuse("could not be evaluated completely"+(r.diagnostics[0]?.message ? ": "+r.diagnostics[0].message : r.truncated ? ": it selects too many objects." : "."));
    if (r.subs.length) refuse("selects "+r.subs.length+" component pin"+(r.subs.length === 1 ? "" : "s")+" or pad"+(r.subs.length === 1 ? "" : "s")+". Commands act on whole objects: select the parts instead.");
    const n=r.ids.length;
    if (n > MAX_TARGETS) refuse("selects "+n+" objects; a command takes at most "+MAX_TARGETS+". Narrow the query.");
    if (o.expect != null && n !== o.expect) refuse("selects "+n+" object"+(n === 1 ? "" : "s")+" in "+doc.name+", not the expected "+o.expect+". Nothing was changed.");
    if (!n) refuse("selects no objects in "+doc.name+"."+(r.suggestions[0] ? " Did you mean "+r.suggestions[0].replacement+"?" :
      r.unknown ? " "+r.unknown+" candidate"+(r.unknown === 1 ? " has" : "s have")+" no value for a field it tests: check the field names." : ""));
    return {where:text,document_id:doc.id,ids:r.ids,count:n,kind:r.kind,unknown:r.unknown};
  }
  // What a command's where selectors resolved to, for its result: ids are identities, the text is the caller's.
  function resolved(hits) {
    const ids=[...new Set(hits.flatMap(h=>h.ids))];
    return {resolved_ids:ids,resolved_count:ids.length,
      where:hits.map(h=>({document_id:h.document_id,where:h.where,count:h.count,...(h.unknown ? {unknown:h.unknown} : {})}))};
  }

  // ------------------------------------------------------------------ headless (MCP)
  function headless(project, a = {}) {
    const docs = project?.documents || [];
    const doc = a.document_id != null ? A().findDocument(project, a.document_id) : project && A().boardSelection(project, {}).board || docs[0];
    if (!doc) throw Error(a.document_id != null ? "The project has no document " + a.document_id + "." : "The project has no documents.");
    if (doc.kind === "panel") throw Error("Choose a schematic or PCB document.");
    const text = String(a.expression ?? "");
    let r;
    try {r = run(project, doc, text, {maxSteps:a.max_steps || MAX_STEPS});}
    catch (e) {if (e instanceof QueryError) throw Error("Query error" + (e.at >= 0 ? " at character " + (e.at + 1) : "") + ": " + e.message); throw e;}
    const limit = 5000, apply = a.apply || "none", truncated=r.truncated || r.ids.length > limit || r.subs.length > limit;
    return {document_id:doc.id, expression:r.normalized, count:r.count, ids:r.ids.slice(0, limit), objects:r.ids.length,
      pins:r.subs.slice(0, limit).map(s => ({id:s.id, part:s.part.id, designator:s.part.ref, pin:s.pin, net:s.net || undefined})),
      complete:r.complete && !truncated,unknown:r.unknown,diagnostics:r.diagnostics,truncated,apply,
      ...(apply !== "none" ? {note:"The headless server returns the matches; " + apply + " is applied by the editor's Filter panel (pass these ids to select or other commands)."} : {})};
  }

  // ------------------------------------------------------------------ geometry for overlays
  // One object's place in the overlays: a stroke {line: {points, w}, box} (its extent), else {box};
  // null when it has neither. A box that is not finite is not drawn.
  function shapeOf(doc, defs, i) {
    if ((i.kind === "track" || i.kind === "wire" || i.kind === "graphic" && !i.fill || i.kind === "bus") && i.points?.length > 1) {
      const w = Math.max(i.width || (doc.kind === "pcb" ? .25 : .3), .05);
      const [x,y,r,b] = A().bounds(i.points);
      return {line:{points:i.points, w}, box:[x-w/2,y-w/2,r+w/2,b+w/2]};
    }
    let b;
    try { b = A().bounds(A().itemPoints(i, defs.get(i.def), doc.kind)); }
    catch { /* Objects without direct geometry use their insertion point. */ }
    b ??= Number.isFinite(i.x) ? [i.x-.5,i.y-.5,i.x+.5,i.y+.5] : null;
    return b ? {box:b} : null;
  }
  // A pin or pad of a part (a sub-object: {at, w, h}) as a box.
  function subShape(doc, s) {
    if (!s.at) return null;
    const r = Math.max(s.w || 0, s.h || 0, doc.kind === "pcb" ? .3 : 1) / 2;
    return {box:[s.at[0] - r, s.at[1] - r, s.at[0] + r, s.at[1] + r]};
  }
  function shapesOf(doc, defs, ids, subs, clip, byId) {
    const want = new Set(ids), lines = [], boxes = [];
    let items = want.size ? doc.items : [];
    if (byId && want.size === 1) {
      const item = byId.get(want.values().next().value);
      items = item ? [item] : [];
    }
    const visible = b => b && b.every(Number.isFinite) &&
      (!clip || b[0] <= clip[2] && b[2] >= clip[0] && b[1] <= clip[3] && b[3] >= clip[1]);
    let box = null;
    const grow = b => {box = box ? [Math.min(box[0], b[0]), Math.min(box[1], b[1]), Math.max(box[2], b[2]), Math.max(box[3], b[3])] : b.slice();};
    const put = s => {if (!s || !visible(s.box)) return; if (s.line) lines.push(s.line); else boxes.push(s.box); grow(s.box);};
    for (const i of items) if (want.has(i.id)) put(shapeOf(doc, defs, i));
    for (const s of subs || []) put(subShape(doc, s));
    return {lines, boxes, box};
  }

  // The UI (query-view.js) also uses displayName, queryContext, suggestionsOf, shapeOf and subShape.
  return Object.freeze({QueryError, tokenize, parse, print, check, valid, glob, layerKey, run, runIndexed, matcher:(text, ctx) => matcher(text, ctx), context, ruleMatcher, fromItem, displayName, queryContext, suggestionsOf,
    headless, targets, resolved, shapeOf, subShape, shapesOf, names:NAMES, limits:{length:MAX_LENGTH, tokens:MAX_TOKENS, depth:MAX_DEPTH, steps:MAX_STEPS}});
})();
