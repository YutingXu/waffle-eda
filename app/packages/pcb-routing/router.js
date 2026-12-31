"use strict";
if (!globalThis.WaffleLandContours && typeof require === "function") require("../../kernel/geometry/land-contours.js");
if (!globalThis.WafflePCBAppearance && typeof require === "function") require("../pcb-editing/pcb-appearance.js");

if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleGeometryCurves && typeof require === "function") require("../../kernel/geometry/resolved-geometry-curves.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WafflePCBPours && typeof require === "function") require("../../kernel/geometry/pcb-pours.js");
if (!globalThis.WaffleRegionLimits && typeof require === "function") require("./region-limits.js");
// Interactive and headless copper router. Pure model code: no DOM, no globals
// other than WaffleRouter. Coordinates are millimetres, as in the model.
//
// Obstacles live in a "world": flat typed arrays of convex features (a capsule
// = segment + radius, or a convex polygon + radius) indexed by a uniform grid
// in CSR form. Routing walks octilinear k-DOP hulls of the obstacles (PNS
// style), shoves other-net tracks and vias with a bounded budget, and smooths
// the result with exact clearance checks. Arcs are emitted as polylines.
globalThis.WaffleRouter = (() => {
  const CHORD = .001; // an arc track is held as chords up to this far (mm) from it
  const PAD = 2e-4;   // walk this far (mm) outside the exact clearance boundary
  const TOL = 1e-7;   // a gap this much short of the limit is a violation
  const OFF = 3e-6;   // copper this far (mm) from a keep-out is off it, at the stored precision too
  const now = typeof performance !== "undefined" && performance.now ? () => performance.now()
    : typeof preciseTime === "function" ? () => preciseTime() * 1000 : () => Date.now();
  const finite = v => typeof v === "number" && Number.isFinite(v);
  // Routing budgets run on a work clock, not on time, so the same input routes the same on any machine and under
  // any load. The clock ticks once per spatial query (candidates()) and for shove geometry by SHOVE_WORK, and reads
  // in milliseconds of work: WORK_PER_MS queries a millisecond, the least round rate at which the default budgets
  // never cut a move, pair move, drag or suggestion on the routing audit's dense benchmark board.
  const WORK_PER_MS = 1000;
  // Shove geometry runs no spatial query, so it is charged in queries' worth of work. Operation counts on the
  // audit's boards put a query at about 550 arithmetic operations (10 grid visits, 2 exact distances), a box test
  // against a pusher segment at 8, an exact segment distance at 120, and a walk step round a pusher's hull
  // (22 edge tests on average) at about 550.
  const SHOVE_WORK = {box:1 / 70, exact:1 / 4, step:1};
  // A grid A* expansion (gridSearch) is charged 3/4 of a query: 8 neighbour steps at about 20 operations, and per
  // expansion 1.8 heap pushes and 1.7 pops (counted on the audit's suggestion probe), a pop sifting about 15 levels.
  const GRID_WORK = 3 / 4;
  let work = 0;
  // Real-time backstop. Work budgets stay the limit everywhere; this cap only ends a call whose work runs far
  // slower than the reference rate (a slow or loaded machine), so a pointer move or a tool call cannot hang.
  // realtime() is its one owner. The interactive entry points run under it: router and pair moves and
  // auto-complete of editor sessions (`interactive` option), bus moves of the bus tool, slides, drag re-route
  // moves, frame slices and drops, and live suggestions. In a browser page or worker (a "Mozilla/" user agent)
  // it caps at CAPS.move for a preview that follows the pointer and at CAPS.action for a committed action (a drop,
  // auto-complete, a slide's commit), whose work budgets are larger (a drop's two passes are 350 ms of work);
  // elsewhere it does not cap, so tests and the CLI repeat exactly. The MCP boundary passes its own cap. The
  // autorouter and the one-shot calls never run under it. Once the cap trips, every clock read is past any
  // budget, so the call stops at its next budget check (the walks, the pusher scans, the shove queue, shortcuts,
  // the grid A*, the drag slices) and its result is marked (see stopped()). A trip counts in cap.trips and ends
  // the call's performance span "cancelled".
  const FRAME_MS = 1000 / 60, SPENT_MS = 1e9;
  const CAPS = Object.freeze({move:12 * FRAME_MS, action:2000});
  const cap = {browser:/^Mozilla\//.test(globalThis.navigator?.userAgent || ""), now, trips:0};
  let capEnd = Infinity, capOut = false, spent = 0;
  const clock = () => {
    if (capEnd !== Infinity) {
      if (!capOut && cap.now() > capEnd) { capOut = true; cap.trips++; }
      if (capOut) spent += SPENT_MS;
    }
    return work / WORK_PER_MS + spent;
  };
  // Runs fn() under the cap: ms real milliseconds (default CAPS.move, or CAPS.action with action:true, in a
  // browser; none elsewhere; Infinity for none). A nested call runs under the outer cap and never re-arms it.
  // span: a performance span or null.
  function realtime(fn, {span = null, action = false, ms = cap.browser ? (action ? CAPS.action : CAPS.move) : Infinity} = {}) {
    const outer = capEnd === Infinity && ms < Infinity;
    if (outer) capEnd = cap.now() + ms;
    span?.start();
    let r, ok = false, out = false;
    try { r = fn(); ok = true; }
    finally {
      out = capOut;
      span?.end(!ok ? "failed" : out ? "cancelled" : "completed");
      if (outer) { capEnd = Infinity; capOut = false; spent = 0; }
    }
    return out && outer ? stopped(r, ms) : r;
  }
  // What a stopped call tells the user, in every routing tool's status text.
  const STOPPED = "stopped at the time limit";
  // A call the backstop ended. The time-out is a separate fact from the result's legality: its status (a head's
  // "violation", "blocked" or "ok") stays, so the click guards still refuse an illegal head; timeout:true and the
  // status text say it stopped, and a failed result's message (auto-complete) or reason (a suggestion) says so
  // instead of why routing failed.
  function stopped(r, ms) {
    if (!r || typeof r !== "object") return r;
    r.timeout = true;
    r.statusText = "Stopped at the time limit (" + Math.round(ms) + " ms): this machine is too slow for the work this needs";
    if (r.ok === false) { r.message = r.statusText; if ("reason" in r) r.reason = r.statusText; }
    return r;
  }
  const newId = () => (globalThis.Waffle?.id ? globalThis.Waffle.id() : "r" + Math.random().toString(36).slice(2));
  const MODES = ["walkaround", "push", "hug", "stop", "ignore"];
  const MODE_NAMES = {walkaround:"Walkaround obstacles", push:"Push obstacles", hug:"Hug and push obstacles", stop:"Stop at first obstacle", ignore:"Ignore obstacles"};
  const CORNERS = ["45", "45arc", "90", "90arc", "any"];
  const CORNER_NAMES = {"45":"45°", "45arc":"45° with arc", "90":"90°", "90arc":"90° with arc", any:"Any angle"};
  // Net ids at or above zero are named nets. Special ids are offset by NET0 in clearance tables.
  // A bore is a hole with no copper round it (WaffleResolvedLand.bores): copper of its own net keeps clear of it as well.
  const BORE = -5, HOLE = -4, OUTLINE = -3, KEEPOUT = -2, NONET = -1, NET0 = 5;
  const WALL = -2, WALL_REQ = 2 * TOL;   // owner of route-corridor walls (other scene copper is owned by -1), and their clearance
  const SIDE_SLACK = 0.9;   // walkaround side hysteresis, in (track width + clearance)

  // ---------------------------------------------------------------- layers
  const {index: layerIndex,copperInterval}=WaffleLayers, {padPlanes}=globalThis.WafflePCBAppearance;
  const layerName = i => i === 0 ? "Top" : i === 127 ? "Bottom" : "Inner " + i;
  const layerDenial = layer => "Layer " + layer + " is not allowed for routing.";
  // Why a net may not be routed on `layer` at `at` (its rules, or a board region without the layer): a sentence, or "".
  const denial = (W, rules, net, layer, at) => rules.allowsLayer && !rules.allowsLayer(net, layer, at) ? layerDenial(layer) : W.limits?.denial(layer, at) || "";
  function copperLayers(board, defs) {
    const S = globalThis.WaffleStackup;
    if (S && typeof S.copperLayers === "function") {
      try {
        const list = (S.copperLayers(board) || []).map(l => typeof l === "string" ? l : l && (l.name || l.layer)).filter(n => layerIndex(n) >= 0);
        if (list.length) return list;
      } catch { /* fall back to the layers in use */ }
    }
    const names = new Set(["Top", "Bottom"]);
    const note = n => { if (layerIndex(n) >= 0) names.add(n); };
    for (const i of board.items || []) {
      note(i.layer); note(i.fromLayer); note(i.toLayer);
      if (i.kind === "part") {
        const def = defs?.get?.(i.def), fp = Waffle.placedFootprint(defs, i, board);
        for (const p of fp?.pads || []) note(p.layer);
      }
    }
    return [...names].sort((a, b) => layerIndex(a) - layerIndex(b));
  }
  // Copper layers eligible for routing: excludes Plane layers when Signal layers exist and
  // enforces rules.allowsLayer for every net in `nets`.
  function routingLayers(board, defs, rules, nets, at) {
    let list = copperLayers(board, defs);
    try {
      const st = globalThis.WaffleStackup?.get?.(board, defs);
      const planes = new Set((st?.layers || []).filter(l => l.type === "Plane" && l.key).map(l => l.key));
      if (planes.size && list.some(l => !planes.has(l))) list = list.filter(l => !planes.has(l));
    } catch { /* no stack-up module */ }
    if (rules?.allowsLayer) {
      const netList = Array.isArray(nets) ? (nets.length ? nets : [""]) : [nets || ""];
      list = list.filter(layer => netList.every(net => rules.allowsLayer(net, layer, at) !== false));
    }
    return list;
  }
  // The smallest drill pair spanning both layers, or a through via.
  function viaSpan(board, from, to, opt) {
    // hdi-route: with an HDI build-up (doc.hdi) viastack.js picks the span or a stacked/staggered chain (parts) and microvia fields (extra).
    if (board?.hdi) { try { const h = globalThis.WaffleViaStack?.hdi?.routeSpan(board, from, to, opt?.defs, opt); if (h) return h; } catch { /* keep the drill-pair choice */ } }
    const [lo, hi] = copperInterval(from, to);
    const S = globalThis.WaffleStackup;
    if (S && typeof S.drillPairs === "function" && !(lo === 0 && hi === 127)) {
      try {
        let best = null;
        for (const p of S.drillPairs(board) || []) {
          const [l, h] = copperInterval(p.from || p.fromLayer || p[0], p.to || p.toLayer || p[1]);
          if (l < 0) continue;
          if (l <= lo && h >= hi && (!best || h - l < best[1] - best[0])) best = [l, h];
        }
        if (best && !(best[0] === 0 && best[1] === 127)) return {lo:best[0], hi:best[1], fromLayer:layerName(best[0]), toLayer:layerName(best[1])};
      } catch { /* through via */ }
    }
    return {lo:0, hi:127};
  }

  function hdiRuleHints(rules, net, defs, o = {}) {
    const out = {defs, project:o.project, net};
    if (o.rules?.format === "atrium-rules") out.rules = o.rules;
    if (rules?.ask) {
      const hv = rules.ask(["hdiVias"], {net}), hh = rules.ask(["holeToHole"], {net});
      out.rulesResolved = true;
      if (hv) {
        if (finite(hv.minStagger) && hv.minStagger > 0) out.minStagger = hv.minStagger;
        if (Number.isInteger(hv.maxStacked) && hv.maxStacked >= 1) out.maxStacked = hv.maxStacked;
      }
      if (hh) {
        if (hh.allowStackedMicrovias === false) out.allowStacked = false;
        if (finite(hh.gap) && hh.gap >= 0) out.holeGap = hh.gap;
      }
    }
    return out;
  }

  function partInterval(part, span) {
    const interval = copperInterval(part.fromLayer, part.toLayer);
    return interval[0] >= 0 ? interval : [span.lo, span.hi];
  }

  // Expands a via span or session via record into normalized per-segment parts (preserving staggered x/y when set).
  function viaParts(spanOrVia, style) {
    const src = spanOrVia || {};
    const baseInt = copperInterval(src.fromLayer, src.toLayer);
    const baseLo = finite(src.lo) ? src.lo : baseInt[0] >= 0 ? baseInt[0] : 0;
    const baseHi = finite(src.hi) ? src.hi : baseInt[0] >= 0 ? baseInt[1] : 127;
    const baseDia = finite(style?.diameter) ? style.diameter : finite(src.diameter) ? src.diameter : 0.6;
    const baseDrill = finite(style?.drill) ? style.drill : finite(src.drill) ? src.drill : baseDia / 2;
    const baseV = {...(style && typeof style === "object" ? style : {}), diameter:baseDia, drill:baseDrill};
    const raw = Array.isArray(src.parts) && src.parts.length ? src.parts : [src];
    return raw.map(part => {
      const p = part || {};
      const iv = copperInterval(p.fromLayer, p.toLayer);
      const a = finite(p.lo) ? p.lo : iv[0] >= 0 ? iv[0] : baseLo;
      const b = finite(p.hi) ? p.hi : iv[0] >= 0 ? iv[1] : baseHi;
      const lo = Math.min(a, b), hi = Math.max(a, b);
      const extra = p.extra && typeof p.extra === "object" ? p.extra : undefined;
      const diameter = finite(extra?.diameter) ? extra.diameter : (p !== src && finite(p.diameter)) ? p.diameter : baseDia;
      const drill = finite(extra?.drill) ? extra.drill : (p !== src && finite(p.drill)) ? p.drill : baseDrill;
      const v = extra ? {...baseV, ...extra, diameter, drill} : {...baseV, diameter, drill};
      const fromLayer = p.fromLayer ?? (src.parts?.length ? undefined : src.fromLayer);
      const toLayer = p.toLayer ?? (src.parts?.length ? undefined : src.toLayer);
      const x = finite(p.x) ? p.x : finite(src.x) ? src.x : undefined;
      const y = finite(p.y) ? p.y : finite(src.y) ? src.y : undefined;
      return {lo, hi, diameter, drill, fromLayer, toLayer, extra, v, ...(x !== undefined && y !== undefined ? {x, y} : {})};
    });
  }
  function viaFitsSpan(rules, net, style, at, span) {
    return viaParts(span, style).every(part => {
      const p = finite(part.x) && finite(part.y) ? [part.x, part.y] : at;
      return rules.via(net, part.v, p, [part.lo, part.hi]).legal;
    });
  }
  function viaSpanClear(W, rules, netId, net, q, style, span, ignore) {
    return viaParts(span, style).every(part => {
      const p = finite(part.x) && finite(part.y) ? [part.x, part.y] : q;
      return viaClear(W, rules, netId, net, p, part.diameter / 2, part.drill / 2, part.lo, part.hi, ignore);
    });
  }
  // Span-aware clearance between two via parts on their overlapping layers.
  function viaPairClearance(board, defs, rules, netA, netB, ptA, ptB, at) {
    const loA = finite(ptA?.lo) ? ptA.lo : 0, hiA = finite(ptA?.hi) ? ptA.hi : 127;
    const loB = finite(ptB?.lo) ? ptB.lo : 0, hiB = finite(ptB?.hi) ? ptB.hi : 127;
    const ovLo = Math.max(loA, loB), ovHi = Math.min(hiA, hiB);
    if (ovLo > ovHi) return 0;
    if (rules?.physical) {
      const dA = finite(ptA?.diameter) ? ptA.diameter : 0.6, dB = finite(ptB?.diameter) ? ptB.diameter : 0.6;
      const pA = at || (finite(ptA?.x) && finite(ptA?.y) ? [ptA.x, ptA.y] : [0, 0]);
      const pB = finite(ptB?.x) && finite(ptB?.y) ? [ptB.x, ptB.y] : pA;
      const sA = {kind:"via", ck:"via", net:netA || "", layer:"Multi", span:[ovLo, ovHi], diameter:dA, at:pA, box:[pA[0] - dA / 2, pA[1] - dA / 2, pA[0] + dA / 2, pA[1] + dA / 2]};
      const sB = {kind:"via", ck:"via", net:netB || "", layer:"Multi", span:[ovLo, ovHi], diameter:dB, at:pB, box:[pB[0] - dB / 2, pB[1] - dB / 2, pB[0] + dB / 2, pB[1] + dB / 2]};
      const g = rules.physical(sA, sB);
      if (finite(g)) return g;
    }
    const layers = copperLayers(board, defs).filter(lay => { const li = layerIndex(lay); return li >= ovLo && li <= ovHi; });
    if (!layers.length) layers.push(layerName(ovLo));
    let clr = 0;
    for (const lay of layers) {
      const v = rules.clearance(netA || "", netB || "", lay, at);
      if (finite(v) && v > clr) clr = v;
    }
    return clr;
  }
  // Span-aware clearance against session vias already placed in this route.
  function viaClearsOwnVias(board, defs, rules, net, at, style, span, ownVias) {
    if (!ownVias?.length) return true;
    const partsA = viaParts(span, style);
    for (const ev of ownVias) {
      if (!ev) continue;
      const evNet = ev.net !== undefined ? ev.net : net;
      const sameNet = evNet === net;
      const partsB = viaParts(ev);
      for (const ptA of partsA) {
        const pA = finite(ptA.x) && finite(ptA.y) ? [ptA.x, ptA.y] : at;
        for (const ptB of partsB) {
          const ovLo = Math.max(ptA.lo, ptB.lo), ovHi = Math.min(ptA.hi, ptB.hi);
          if (ovLo > ovHi) continue;
          const pB = finite(ptB.x) && finite(ptB.y) ? [ptB.x, ptB.y] : [ev.x, ev.y];
          const d = dist(pA, pB);
          const minD = sameNet ? Math.max(ptA.diameter, ptB.diameter)
            : ptA.diameter / 2 + ptB.diameter / 2 + viaPairClearance(board, defs, rules, net, evNet, ptA, {...ptB, x:pB[0], y:pB[1]}, pA);
          if (d < minD - TOL) return false;
        }
      }
    }
    return true;
  }
  // Normalized session via record preserving per-part base diameters, staggered positions and cloned HDI metadata.
  function makeViaRecord(at, style, span, net) {
    const x = Array.isArray(at) ? at[0] : at.x, y = Array.isArray(at) ? at[1] : at.y;
    const sp = span || {lo:0, hi:127};
    const parts = viaParts(sp, style);
    const diameter = Math.max(...parts.map(p => p.diameter));
    const drill = Math.max(...parts.map(p => p.drill));
    const lo = Math.min(...parts.map(p => p.lo)), hi = Math.max(...parts.map(p => p.hi));
    const rec = {x, y, diameter, drill, lo, hi};
    if (net !== undefined) rec.net = net;
    if (sp.fromLayer) { rec.fromLayer = sp.fromLayer; rec.toLayer = sp.toLayer; }
    if (Array.isArray(sp.parts) && sp.parts.length) {
      rec.parts = parts.map(p => ({
        lo:p.lo, hi:p.hi, diameter:p.diameter, drill:p.drill,
        ...(finite(p.x) && finite(p.y) ? {x:p.x, y:p.y} : {}),
        ...(p.fromLayer ? {fromLayer:p.fromLayer, toLayer:p.toLayer} : {}),
        ...(p.extra ? {extra:{...p.extra}} : {})
      }));
    } else if (sp.extra && typeof sp.extra === "object") {
      rec.extra = {...sp.extra};
    }
    return rec;
  }
  // Board vias for one routed via record: one per part (hdi-route), with microvia fields and staggered positions when set.
  function viaItems(v, idOf, net) {
    const viaNet = net !== undefined ? net : (v.net ?? "");
    return viaParts(v).map(p => {
      const x = round6(finite(p.x) ? p.x : v.x), y = round6(finite(p.y) ? p.y : v.y);
      const via = {id:idOf(), kind:"via", x, y, diameter:p.diameter, drill:p.drill, layer:"Multi", net:viaNet};
      if (p.fromLayer) { via.fromLayer = p.fromLayer; via.toLayer = p.toLayer; }
      if (p.extra) Object.assign(via, p.extra, {diameter:p.diameter, drill:p.drill});
      return via;
    });
  }
  // Shallow board+project shadow copy that preserves stored rules and signal ownership without
  // clobbering sibling documents' owners in WaffleSignals.
  function shadowBoard(board, items, project = null, extra = null) {
    const S = globalThis.WaffleSignals, p0 = project || S?.projectOf?.(board) || null;
    const copy = {...board, ...(extra || {}), ...(items !== undefined ? {items} : {})};
    if (copy.rules == null && globalThis.WaffleRules?.stored) {
      const storedRules = globalThis.WaffleRules.stored(board, p0);
      if (storedRules != null) copy.rules = storedRules;
    }
    if (!p0) return {board:copy, project:null};
    let matched = false;
    const docs = (p0.documents || []).map(d => {
      if (d === board || (board?.id != null && d?.id === board.id)) { matched = true; return copy; }
      return d;
    });
    if (!matched) docs.push(copy);
    const shadowProject = {...p0, documents:docs};
    if (S?.bindOwner) S.bindOwner(copy, shadowProject);
    return {board:copy, project:shadowProject};
  }

  // ---------------------------------------------------------------- rules
  // Feature-detects WaffleRules.query(board, type, {net, net2, layer, pairName}),
  // then the version-1 board.rules file, then built-in defaults.
  function pick(v, keys) {
    if (finite(v)) return v;
    if (v && typeof v === "object") {
      for (const k of keys) {
        const x = v[k];
        if (finite(x)) return x;
        if (x && typeof x === "object" && finite(x.value)) return x.value;
      }
    }
    return undefined;
  }
  const isResolvedRules = r => !!(r && typeof r === "object" && typeof r.clearance === "function" && typeof r.width === "function" && typeof r.via === "function" && typeof r.allowsLayer === "function");
  const diffPairOpts = o => {
    if (!o) return undefined;
    const out = {};
    if (o.project !== undefined && o.project !== null) out.project = o.project;
    const r = o.rules;
    if (r && typeof r === "object" && (Array.isArray(r.list) || Array.isArray(r.diffPairs) || r.version >= 2)) out.rules = r;
    return Object.keys(out).length ? out : undefined;
  };
  const ruleCache = new WeakMap();
  function rulesFor(board, user = {}, project = null, defs) {
    if (isResolvedRules(user)) return user;
    if (!user || typeof user !== "object") user = {};
    const custom = Object.keys(user).length > 0, versions = globalThis.WaffleJournal?.documentVersions?.(board), stored = (globalThis.WaffleRules?.stored ? WaffleRules.stored(board, project) : board?.rules) || null;
    const stackSig = globalThis.WaffleStackup?.signature ? WaffleStackup.signature(board) : "";
    if (!custom && versions) {
      const c = ruleCache.get(board);
      if (c && c.rules === stored && c.stackSig === stackSig && c.project === project && c.defs === defs &&
          c.versions.seq === versions.seq && c.versions.outer === versions.outer &&
          c.versions.library === versions.library && c.versions.project === versions.project) return c.api;
    }
    const R = globalThis.WaffleRules;
    // A resolver compiles the rule set once; query() would recompile per call.
    let q = null;
    try {
      if (R && typeof R.resolver === "function") q = R.resolver(board, {project,defs});
      else if (R && typeof R.query === "function") q = (t, ctx) => R.query(board, t, ctx);
    } catch { q = null; }
    const known = t => !R || !R.types || Object.hasOwn(R.types, t);
    const legacy = stored && stored.defaults ? stored : null;
    function ask(types, ctx) {
      if (!q) return undefined;
      for (const t of types) {
        if (!known(t)) continue;
        let v; try { v = q(t, ctx); } catch { v = undefined; }
        if (v != null) return v;
      }
      return undefined;
    }
    function legacyValue(key, net) {
      if (!legacy) return undefined;
      const o = net && legacy.nets && Object.hasOwn(legacy.nets, net) ? legacy.nets[net] : null;
      return finite(o?.[key]) ? o[key] : finite(legacy.defaults?.[key]) ? legacy.defaults[key] : undefined;
    }
    const cache = new Map();
    function clearance(a, b, layer) {
      if (typeof user.clearance === "function") return user.clearance(a, b, layer);
      if (finite(user.clearance)) return user.clearance;
      const k = a + "\u0001" + b + "\u0001" + (layer || "");
      let v = cache.get(k); if (v !== undefined) return v;
      v = q?.routingClearance ? q.routingClearance(a,b,layer)
        : pick(ask(["clearance"], {net:a, net2:b, layer}), ["routeGap", "value", "min", "minimum", "clearance", "gap"]);
      // A native rule list owns its enable state. Its serialized summary can contain disabled rules.
      if (v === undefined && !Array.isArray(stored?.list)) {
        const x = legacyValue("clearance", a), y = legacyValue("clearance", b);
        if (x !== undefined || y !== undefined) v = Math.max(x ?? 0, y ?? 0);
      }
      if (!finite(v) || v < 0) v = 0.2;
      cache.set(k, v); return v;
    }
    function trackSubject(net, layer, at) {
      const item = {kind:"track", net, layer};
      return R?.kit?.copperSubject?.(item, null, "track", at) ?? {...item, ck:"track", at};
    }
    const trackRule = (types, net, layer, at) => ask(types, trackSubject(net, layer, at));
    function allowsLayer(net, layer, at) {
      return !trackRule(["routingLayers"], net, layer, at)?.excluded?.includes(layer);
    }
    function width(net, layer, at) {
      const w = user.width;
      if (finite(w)) return {min:w, preferred:w, max:w};
      // The limits the check holds the track to: a pair's may come from its pair rule.
      const r = q?.trackWidth ? q.trackWidth(trackSubject(net, layer, at)) ?? undefined : trackRule(["width", "trackWidth", "routingWidth"], net, layer, at);
      let min = pick(r, ["min", "minimum", "minWidth"]), pref = pick(r, ["preferred", "pref", "preferredWidth", "value", "width"]), max = pick(r, ["max", "maximum", "maxWidth"]);
      const ruled = min !== undefined;
      if (min === undefined) min = legacyValue("trackWidth", net);
      if (pref === undefined) pref = Math.max(min ?? 0, globalThis.WafflePref?.get?.("pcb.trackWidth", 0.25) ?? 0.25);
      if (min === undefined) min = Math.min(pref, 0.1);
      if (max === undefined) max = Math.max(pref, 10);
      // ruled: the minimum comes from a Width rule (neck-down may go down to it). neck: the one neck-down length
      // per end (rules.js neckLength: the rule's, else its impedance profile's, else 2.5 mm), as the impedance checks use.
      const own = r && typeof r === "object" ? pick(r, ["neckLength", "neckMaxLength"]) : undefined;
      const neck = R?.neckLength ? R.neckLength(board, r && typeof r === "object" ? {...r, neckLength:own} : null) : finite(own) && own > 0 ? own : 2.5;
      return {min, preferred:Math.min(Math.max(pref, min), max), max, ruled, neck};
    }
    function via(nets, requested, at, span) {
      const explicit = requested || user.via;
      const limits = q?.viaLimits ? (Array.isArray(nets)?nets:[nets]).map(net=>q.viaLimits(net,explicit,at,span)) : [];
      const drill = globalThis.WafflePref?.get?.("pcb.viaDrill",.3) ?? .3;
      const diameter = globalThis.WafflePref?.get?.("pcb.viaDiameter",.6) ?? .6;
      const fallback={diameter,drill,landGap:Math.max(.05,diameter-drill)};
      return R?.sizeVia ? R.sizeVia(limits,fallback,explicit) : globalThis.Waffle.viaSize([],explicit??fallback,!!explicit);
    }
    function diffPair(p, n, pairName, layer, at) {
      const r = ask(["diffPairsRouting", "diffPair", "differentialPair"], {net:p, net2:n, pairName, layer, at});
      const ww = width(p, layer, at), w = ww.preferred;
      let gap = pick(r, ["gapPreferred", "gap", "preferredGap"]) ?? pick(r, ["gapMin"]), wid = pick(r, ["widthPreferred", "width", "preferredWidth"]) ?? pick(r, ["widthMin"]);
      if (finite(user.gap)) gap = user.gap;
      if (finite(user.width)) wid = user.width;
      const g = gap ?? Math.max(clearance(p, n, layer), 0.15), wd = wid ?? w;
      // Minimums (the auto-shrink floor) come from the Diff Pairs Routing rule; with an impedance profile, auto-shrink
      // stops at the profile's warn window (stackup.js warnMinWidth / warnMinGap), inside the tolerance DRC flags.
      const rMinW = pick(r, ["widthMin", "minWidth"]), rMinG = pick(r, ["gapMin", "minGap"]);
      let wFloor = 0, gFloor = 0;
      if (r && typeof r === "object" && r.impedanceProfile && layer) {
        try { const v = globalThis.WaffleStackup?.profileValues?.(board, r.impedanceProfile, layer); if (v?.warnMinWidth > 0) wFloor = v.warnMinWidth; if (v?.warnMinGap > 0) gFloor = v.warnMinGap; } catch { /* no stack-up */ }
      }
      const ownNeck = r && typeof r === "object" ? pick(r, ["neckLength", "neckMaxLength"]) : undefined;
      const neck = R?.neckLength ? R.neckLength(board, r && typeof r === "object" ? {...r, neckLength:ownNeck} : null) : finite(ownNeck) && ownNeck > 0 ? ownNeck : 2.5;
      return {gap:g, width:wd,
        minGap:finite(user.gap) ? Math.min(g, rMinG ?? g) : Math.min(g, Math.max(rMinG ?? g, gFloor)), maxGap:pick(r, ["gapMax", "maxGap"]) ?? gap ?? Infinity,
        minWidth:finite(user.width) ? Math.min(wd, rMinW ?? wd) : Math.min(wd, Math.max(rMinW ?? wd, ww.min, wFloor)), maxWidth:pick(r, ["widthMax", "maxWidth"]) ?? Math.max(ww.max, wd),
        maxUncoupled:pick(r, ["maxUncoupled", "maxUncoupledLength", "maxUncoupledLen"]) ?? Infinity, neck, neckLength:neck};
    }
    function corners(net) {
      const r = ask(["routingCorners", "corners", "cornerStyle"], {net});
      const style = r && typeof r === "object" ? String(r.style || "") : typeof r === "string" ? r : "";
      const map = {"45":"45", "45arc":"45arc", "rounded":"45arc", "arc":"45arc", "90":"90", "90arc":"90arc", "any":"any", "45-degrees":"45", "90-degrees":"90"};
      const setback = pick(r, ["setbackMin", "setback", "radius", "minSetback"]), mapped = map[style.toLowerCase()] || null;
      // The setback sizes arcs only when the rule asks for rounded corners.
      return {style:mapped, radius:finite(user.arcRadius) ? user.arcRadius : hasArc(mapped || "") ? setback : undefined};
    }
    function edgeClearance(net) {
      if (finite(user.edgeClearance)) return user.edgeClearance;
      const v = pick(ask(["boardOutlineClearance", "edgeClearance", "outlineClearance"], {net}), ["value", "min", "clearance", "gap"]);
      return v >= 0 ? v : clearance(net, "", "");
    }
    // Upper bound of every clearance in the rule set (lets contexts resolve per-net values lazily).
    function maxClearance() {
      if (typeof user.clearance === "function") return undefined;
      if (finite(user.clearance)) return user.clearance;
      if (finite(q?.clearanceMax)) return Math.max(q.clearanceMax, .2);
      if (!stored) return 0.2;
      let m = 0, any = false;
      if (Array.isArray(stored.list)) for (const r of stored.list) if (r && r.type === "clearance" && r.enabled !== false && finite(r.gap)) { m = Math.max(m, r.gap); any = true; if (r.objects && typeof r.objects === "object") for (const v of Object.values(r.objects)) if (finite(v)) m = Math.max(m, v); }
      if (stored.version === 2 && !any) return 0.2;
      if (legacy) { if (finite(legacy.defaults?.clearance)) { m = Math.max(m, legacy.defaults.clearance); any = true; } for (const n of Object.values(legacy.nets || {})) if (finite(n?.clearance)) m = Math.max(m, n.clearance); }
      return any ? m : undefined;
    }
    const physical = !finite(user.clearance) && typeof user.clearance !== "function" && q?.typedClearance && q.clearanceReady !== false ? q.clearanceBetween : null;
    const dpOpts = diffPairOpts({project, rules:user});
    const api = {physical, spatial:!!(physical && q.spatialClearance), holes:!!(physical && q.holeClearance), dpOpts, clearance, width, allowsLayer, via, diffPair, corners, edgeClearance, maxClearance, ask};
    if (!custom && versions && board && q && q.clearanceReady !== false) ruleCache.set(board, {rules:stored, stackSig, project, defs, versions, api});
    return api;
  }

  // ---------------------------------------------------------------- geometry
  const G = globalThis.WaffleGeometry || {};
  const {inRingAt, orientAt: orient, pointSegmentDistanceSquared: pt2, segmentDistanceSquared: segSeg2} = G;
  function inConvex(pv, o, m, x, y) {
    let pos = false, neg = false;
    for (let i = 0; i < m; i++) {
      const j = i + 1 === m ? 0 : i + 1;
      const s = orient(pv[o + 2 * i], pv[o + 2 * i + 1], pv[o + 2 * j], pv[o + 2 * j + 1], x, y);
      if (s > 1e-12) pos = true; else if (s < -1e-12) neg = true;
      if (pos && neg) return false;
    }
    return true;
  }
  const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const pathLength = G.polylineLength || (pts => { let s = 0; for (let i = 1; i < pts.length; i++) s += dist(pts[i - 1], pts[i]); return s; });
  // Drops repeated and collinear vertices (including back-tracking spikes).
  const simplify = G.simplifyPolyline || (pts => {
    const out = [];
    for (const p of pts) {
      if (out.length && Math.abs(p[0] - out[out.length - 1][0]) < 1e-9 && Math.abs(p[1] - out[out.length - 1][1]) < 1e-9) continue;
      while (out.length >= 2) {
        const a = out[out.length - 2], b = out[out.length - 1];
        const ux = b[0] - a[0], uy = b[1] - a[1], vx = p[0] - b[0], vy = p[1] - b[1];
        const c = ux * vy - uy * vx, s = Math.hypot(ux, uy) * Math.hypot(vx, vy);
        if (Math.abs(c) <= 1e-9 * s + 1e-14) out.pop(); else break;
      }
      out.push(p);
    }
    if (out.length === 1 && pts.length > 1) out.push(pts[pts.length - 1]);
    return out;
  });
  const isArcTrack = i => !!globalThis.Waffle?.pathArc?.(i);
  function snapDirection(dx, dy, base = "45") {
    const b = baseCorner(base);
    const a = Math.atan2(dy, dx), step = b === "90" ? Math.PI / 2 : b === "any" ? 0 : Math.PI / 4;
    const q = step ? Math.round(a / step) * step : a;
    const c = Math.cos(q), s = Math.sin(q);
    return [Math.abs(c) < 1e-12 ? 0 : c, Math.abs(s) < 1e-12 ? 0 : s];
  }
  // Unified parallel polyline offset (positive d is to the left of travel: [-uy, ux]).
  function offsetPolyline(pts, dOrArray, opts = {}) {
    const mode = opts.mode || "bisector";
    const isArr = Array.isArray(dOrArray);
    if (mode === "miter") {
      const withSource = !!opts.withSource;
      const wrap = (p, s) => withSource ? {pts:p, src:s} : p;
      if (!pts || pts.length < 2) return wrap((pts || []).map(p => [p[0], p[1]]), (pts || []).map((_, i) => i));
      if (!isArr && Math.abs(dOrArray) < 1e-12) return wrap(pts.map(p => [p[0], p[1]]), pts.map((_, i) => i));
      const segs = [];
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i], l = dist(a, b);
        if (l < 1e-12) continue;
        const di = isArr ? dOrArray[i - 1] : dOrArray;
        const u = [(b[0] - a[0]) / l, (b[1] - a[1]) / l], nn = [-u[1], u[0]];
        segs.push({a:[a[0] + nn[0] * di, a[1] + nn[1] * di], b:[b[0] + nn[0] * di, b[1] + nn[1] * di], u, d:di, p1:b, i0:i - 1, i1:i});
      }
      if (!segs.length) return wrap([pts[0].slice()], [0]);
      const meet = (s, t) => {
        const den = s.u[0] * t.u[1] - s.u[1] * t.u[0];
        if (Math.abs(den) < 1e-12) return null;
        const wx = t.a[0] - s.a[0], wy = t.a[1] - s.a[1], k = (wx * t.u[1] - wy * t.u[0]) / den;
        return [s.a[0] + s.u[0] * k, s.a[1] + s.u[1] * k];
      };
      const maxPasses = opts.foldReversed ? 4 * segs.length + 4 : 1;
      for (let guard = 0; guard < maxPasses; guard++) {
        const V = [segs[0].a];
        for (let i = 1; i < segs.length; i++) {
          const m = meet(segs[i - 1], segs[i]);
          V.push(m || [(segs[i - 1].b[0] + segs[i].a[0]) / 2, (segs[i - 1].b[1] + segs[i].a[1]) / 2]);
        }
        V.push(segs[segs.length - 1].b);
        let bad = -1;
        if (opts.foldReversed) {
          for (let i = 0; i < segs.length; i++) {
            const vx = V[i + 1][0] - V[i][0], vy = V[i + 1][1] - V[i][1];
            if (vx * segs[i].u[0] + vy * segs[i].u[1] < -1e-9) { bad = i; break; }
          }
        }
        if (bad < 0 || segs.length <= 1) {
          const outPts = [V[0]], outSrc = [segs[0].i0];
          const bevel = opts.bevelLimit > 0 ? opts.bevelLimit : 0;
          const radial = opts.radialClamp > 0 ? opts.radialClamp : 0;
          for (let i = 1; i < segs.length; i++) {
            const s = segs[i - 1], t = segs[i];
            let m = V[i];
            if (bevel) {
              const dot = s.u[0] * t.u[0] + s.u[1] * t.u[1];
              const ext = (m[0] - s.b[0]) * s.u[0] + (m[1] - s.b[1]) * s.u[1];
              const maxMitre = bevel * Math.max(Math.abs(s.d), Math.abs(t.d));
              if (dot < -0.5 && ext > maxMitre) { outPts.push(s.b, t.a); outSrc.push(t.i0, t.i0); continue; }
            }
            if (radial) {
              const maxOff = Math.max(Math.abs(s.d), Math.abs(t.d)), limit = radial * maxOff;
              if (maxOff > 0) {
                const dx = m[0] - s.p1[0], dy = m[1] - s.p1[1], ml = Math.hypot(dx, dy);
                if (ml > limit) m = [s.p1[0] + dx * limit / ml, s.p1[1] + dy * limit / ml];
              }
            }
            outPts.push(m); outSrc.push(t.i0);
          }
          outPts.push(V[V.length - 1]); outSrc.push(segs[segs.length - 1].i1);
          return wrap(outPts, outSrc);
        }
        segs.splice(bad, 1);
      }
      return wrap(segs.length ? [segs[0].a, segs[segs.length - 1].b] : [pts[0].slice()], [0, pts.length - 1]);
    }
    // mode: "bisector"
    const minCos = finite(opts.minCos) ? opts.minCos : 0.2;
    const reject = !!opts.rejectReversed;
    const fpts = [], fds = isArr ? [] : null;
    for (let i = 0; i < (pts?.length || 0); i++) {
      if (fpts.length && dist(pts[i], fpts[fpts.length - 1]) <= 1e-12) continue;
      fpts.push(pts[i]);
      if (fds) fds.push(dOrArray[i]);
    }
    if (fpts.length < 2) return reject ? null : fpts.map(p => [p[0], p[1]]);
    const out = [];
    for (let i = 0; i < fpts.length; i++) {
      const a = fpts[Math.max(0, i - 1)], b = fpts[i], c = fpts[Math.min(fpts.length - 1, i + 1)];
      let n1 = null, n2 = null;
      if (i > 0) { const l = dist(a, b); n1 = [-(b[1] - a[1]) / l, (b[0] - a[0]) / l]; }
      if (i < fpts.length - 1) { const l = dist(b, c); n2 = [-(c[1] - b[1]) / l, (c[0] - b[0]) / l]; }
      if (!n1) n1 = n2; if (!n2) n2 = n1;
      let mx = n1[0] + n2[0], my = n1[1] + n2[1]; const ml = Math.hypot(mx, my);
      if (ml < 1e-9) { if (reject) return null; mx = n1[0]; my = n1[1]; } else { mx /= ml; my /= ml; }
      const di = fds ? fds[i] : dOrArray;
      const k = di / Math.max(minCos, mx * n1[0] + my * n1[1]);
      out.push([b[0] + mx * k, b[1] + my * k]);
    }
    if (reject) {
      for (let i = 1; i < out.length; i++) {
        const u0 = fpts[i][0] - fpts[i - 1][0], u1 = fpts[i][1] - fpts[i - 1][1];
        const v0 = out[i][0] - out[i - 1][0], v1 = out[i][1] - out[i - 1][1];
        if (u0 * v0 + u1 * v1 <= 1e-9) return null;
      }
    }
    return out;
  }
  function junctionClear(W, point, li, ignoreItems, tol = 1e-6) {
    const ignore = ignoreItems instanceof Set ? ignoreItems : new Set(ignoreItems || []);
    const m = candidates(W, point[0], point[1], point[0], point[1], Math.max(1e-4, tol), li, li), qb = W.qb;
    for (let i = 0; i < m; i++) {
      const f = qb[i], o = W.own[f];
      if (o < 0) continue;
      const rec = W.owners[o];
      if (!rec || ignore.has(rec.item) || (rec.id != null && ignore.has(rec.id))) continue;
      if (fdist(W, f, point[0], point[1], point[0], point[1]) <= tol) return false;
    }
    return true;
  }
  function sceneOverlays(W) {
    const pushed = [], hidden = [];
    for (const [o, g] of W.scene.mods) {
      const rec = W.owners[o];
      if (!rec) continue;
      hidden.push(rec.id);
      if (g.kind === "track") pushed.push({id:rec.id, kind:"track", points:g.points, width:g.width, layer:g.layer, net:W.netName(g.net)});
      else pushed.push({id:rec.id, kind:"via", x:g.x, y:g.y, diameter:g.diameter, drill:rec.item?.drill, net:W.netName(g.net)});
    }
    return {pushed, hidden};
  }
  function sceneModifications(W, mods) {
    const modify = [];
    if (!mods) return modify;
    for (const [o, g] of mods) {
      const rec = W.owners[o];
      if (!rec) continue;
      if (g.kind === "track") modify.push({id:rec.id, points:g.points.map(p => [round6(p[0]), round6(p[1])])});
      else modify.push({id:rec.id, x:round6(g.x), y:round6(g.y)});
    }
    return modify;
  }
  function cycleWidthPreset(list, current, step = 1) {
    if (!Array.isArray(list) || !list.length) return current;
    let i;
    if (step < 0) {
      i = -1;
      for (let k = list.length - 1; k >= 0; k--) if (list[k] < current - 1e-9) { i = k; break; }
      if (i < 0) i = list.length - 1;
    } else {
      i = list.findIndex(w => w > current + 1e-9);
      if (i < 0) i = 0;
    }
    return list[i];
  }
  function cycleViaPreset(list, current, step = 1) {
    if (!Array.isArray(list) || !list.length) return current ? {...current} : null;
    const i = current ? list.findIndex(v => Math.abs(v.diameter - current.diameter) < 1e-9 && Math.abs(v.drill - current.drill) < 1e-9) : -1;
    if (i < 0) return step < 0 ? list[list.length - 1] : list[0];
    return list[((i + step) % list.length + list.length) % list.length];
  }
  // Cuts out self-intersection loops; the result follows the original geometry. Each pass cuts the
  // loop of the first segment that crosses a later one, at the last segment it crosses. Candidate
  // pairs come from a sweep over the segments' x extents, so a long path costs O(n log n + k).
  function unloop(pts) {
    for (let guard = 0; guard < 32; guard++) {
      const n = pts.length - 1;
      if (n < 3) break;
      const X0 = new Float64Array(n), X1 = new Float64Array(n), Y0 = new Float64Array(n), Y1 = new Float64Array(n), ord = new Array(n);
      for (let s = 0; s < n; s++) {
        const a = pts[s], b = pts[s + 1];
        X0[s] = Math.min(a[0], b[0]) - 1e-9; X1[s] = Math.max(a[0], b[0]) + 1e-9; Y0[s] = Math.min(a[1], b[1]) - 1e-9; Y1[s] = Math.max(a[1], b[1]) + 1e-9; ord[s] = s;
      }
      ord.sort((p, q) => X0[p] - X0[q]);
      let bi = -1, bj = -1, bt = 0;
      for (let m = 0; m < n; m++) {
        const s = ord[m];
        for (let k = m + 1; k < n; k++) {
          const r = ord[k];
          if (X0[r] > X1[s]) break;
          if (Y1[r] < Y0[s] || Y0[r] > Y1[s]) continue;
          const i = s < r ? s : r, j = s < r ? r : s;
          if (j < i + 2 || bi >= 0 && (i > bi || i === bi && j <= bj)) continue;
          const a = pts[i], b = pts[i + 1], c = pts[j], d = pts[j + 1], rx = b[0] - a[0], ry = b[1] - a[1], sx = d[0] - c[0], sy = d[1] - c[1], den = rx * sy - ry * sx;
          if (Math.abs(den) < 1e-14) continue;
          const wx = c[0] - a[0], wy = c[1] - a[1], t = (wx * sy - wy * sx) / den, u = (wx * ry - wy * rx) / den;
          if (t < -1e-9 || t > 1 + 1e-9 || u < -1e-9 || u > 1 + 1e-9) continue;
          bi = i; bj = j; bt = t;
        }
      }
      if (bi < 0) break;
      const a = pts[bi], b = pts[bi + 1];
      pts = [...pts.slice(0, bi + 1), [a[0] + (b[0] - a[0]) * bt, a[1] + (b[1] - a[1]) * bt], ...pts.slice(bj + 1)];
    }
    return simplify(pts);
  }
  // True when a segment in [lo, hi) crosses (or touches) a non-adjacent segment: only then can a
  // detour spliced into a loop-free path have made a loop.
  function crossesNew(pts, lo, hi) {
    const n = pts.length - 1; hi = Math.min(hi, n);
    for (let s = lo; s < hi; s++) {
      const a = pts[s], b = pts[s + 1], xa = Math.min(a[0], b[0]) - 1e-9, xb = Math.max(a[0], b[0]) + 1e-9, ya = Math.min(a[1], b[1]) - 1e-9, yb = Math.max(a[1], b[1]) + 1e-9;
      for (let r = 0; r < n; r++) {
        if (r >= s - 1 && r <= s + 1) continue;
        const c = pts[r], d = pts[r + 1];
        if (Math.max(c[0], d[0]) < xa || Math.min(c[0], d[0]) > xb || Math.max(c[1], d[1]) < ya || Math.min(c[1], d[1]) > yb) continue;
        if (segSeg2(a[0], a[1], b[0], b[1], c[0], c[1], d[0], d[1]) < 1e-18) return true;
      }
    }
    return false;
  }
  const baseCorner = c => c === "90" || c === "90arc" ? "90" : c === "any" ? "any" : "45";
  const hasArc = c => c === "45arc" || c === "90arc";
  // Two-segment connection in the corner style; `bend` swaps which leg comes first.
  function connector(a, b, base, bend) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    if (base === "any" || (Math.abs(dx) < 1e-12 && Math.abs(dy) < 1e-12)) return [a, b];
    let c;
    if (base === "90") c = bend ? [a[0], b[1]] : [b[0], a[1]];
    else {
      const d = Math.min(Math.abs(dx), Math.abs(dy)), sx = Math.sign(dx), sy = Math.sign(dy);
      c = bend ? [b[0] - sx * d, b[1] - sy * d] : [a[0] + sx * d, a[1] + sy * d];
    }
    return simplify([a, c, b]);
  }
  // Follow-me routing (begin: toggleFollow). The cursor's trail is decimated (Ramer-Douglas-Peucker: a
  // vertex within tol of its chord goes, a direction change stays), then each stretch becomes a connector()
  // in the corner style, the bend chosen to continue the previous stretch.
  function decimate(pts, tol) {
    const n = pts.length; if (n < 3) return pts.slice();
    const keep = new Uint8Array(n), stack = [[0, n - 1]], tol2 = tol * tol; keep[0] = keep[n - 1] = 1;
    while (stack.length) {
      const [i, j] = stack.pop(); let best = -1, far = tol2;
      for (let k = i + 1; k < j; k++) { const d = pt2(pts[k][0], pts[k][1], pts[i][0], pts[i][1], pts[j][0], pts[j][1]); if (d > far) { far = d; best = k; } }
      if (best > 0) { keep[best] = 1; stack.push([i, best], [best, j]); }
    }
    return pts.filter((_, k) => keep[k]);
  }
  // The connector from a to b whose first leg best continues direction (ux, uy).
  function followPiece(a, b, base, bend, ux, uy) {
    const piece = connector(a, b, base, bend);
    if (base === "any" || !(ux || uy)) return piece;
    const alt = connector(a, b, base, !bend), along = q => { const L = dist(q[0], q[1]) || 1; return ((q[1][0] - q[0][0]) * ux + (q[1][1] - q[0][1]) * uy) / L; };
    return alt.length > 1 && piece.length > 1 && along(alt) > along(piece) + 1e-9 ? alt : piece;
  }
  const lastDir = q => { const a = q[q.length - 2], b = q[q.length - 1], L = dist(a, b) || 1; return [(b[0] - a[0]) / L, (b[1] - a[1]) / L]; };
  function followPath(trail, base, bend) {
    const out = [trail[0]];
    let u = [0, 0];
    for (let i = 1; i < trail.length; i++) {
      const piece = followPiece(out[out.length - 1], trail[i], base, bend, u[0], u[1]);
      if (piece.length < 2) continue;
      out.push(...piece.slice(1)); u = lastDir(piece);
    }
    return unloop(simplify(out));
  }
  // The cursor trail from anchor a: raw points at least `step` apart (T), the decimated ones (K, indices into T)
  // and the followed polyline through them (flat, built one connector per K vertex). Per move the work does not
  // grow with the trail: backing up finds an earlier point in the 3x3 cells round the cursor (cells of `step`);
  // decimation re-checks at most FOLLOW_TAIL raw points since the last kept one; the polyline gains only the
  // pieces just kept; loops are looked for only between the new segments and the rest (bounding boxes first, a
  // pass no dearer than the clearance check that follows). Past FOLLOW_MAX kept points (or eight times as many
  // raw ones) the trail is decimated harder at once, a cost spread over the moves that grew it.
  const FOLLOW_MAX = 256, FOLLOW_TAIL = 16, CELL0 = 1048576;
  function trailOf(a, step) {
    const tol2 = step * step / 4, back2 = .5625 * step * step, cell = (x, y) => (Math.floor(x / step) + CELL0) * 2 * CELL0 + Math.floor(y / step) + CELL0;
    let T = [], K = [0], cells = new Map(), flat = [], ends = [], dirs = [], key = "", checked = 0;
    const d2 = (p, q) => (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2;
    function push(p) { T.push(p); const c = cell(p[0], p[1]); let l = cells.get(c); if (!l) cells.set(c, l = []); l.push(T.length - 1); }
    // Keeps raw points 0..k.
    function cut(k) {
      for (let i = T.length - 1; i > k; i--) { const c = cell(T[i][0], T[i][1]), l = cells.get(c); l.pop(); if (!l.length) cells.delete(c); }
      T.length = k + 1;
      while (K[K.length - 1] > k) K.pop();
      if (ends.length > K.length) { ends.length = dirs.length = K.length; flat.length = ends[K.length - 1]; }
      checked = Math.min(checked, flat.length);
    }
    function compact() {
      let keep = K, tol = Math.sqrt(tol2);
      while (keep.length > FOLLOW_MAX / 2) { tol *= 2; const kept = new Set(decimate(keep.map(i => T[i]), tol)); keep = keep.filter(i => kept.has(T[i])); }
      const pts = [...keep.map(i => T[i]), ...T.slice(K[K.length - 1] + 1)];
      T = []; cells = new Map(); for (const q of pts) push(q);
      K = keep.map((_, j) => j); flat = []; ends = []; dirs = []; key = ""; checked = 0;
    }
    function add(p) {
      push(p);
      const i = T.length - 1, s = K[K.length - 1], A = T[s];
      let keep = i - s > FOLLOW_TAIL;
      for (let j = s + 1; j < i && !keep; j++) if (pt2(T[j][0], T[j][1], A[0], A[1], p[0], p[1]) > tol2) keep = true;
      if (keep && i - 1 > s) K.push(i - 1);
      if (K.length > FOLLOW_MAX || T.length > 8 * FOLLOW_MAX) compact();
    }
    function extend(base, bend) {
      if (key !== base + bend) { key = base + bend; flat = []; ends = []; dirs = []; checked = 0; }
      while (ends.length < K.length) {
        const j = ends.length;
        if (!j) { flat.push(T[K[0]]); ends.push(1); dirs.push([0, 0]); continue; }
        const piece = followPiece(T[K[j - 1]], T[K[j]], base, bend, ...dirs[j - 1]);
        for (let k = 1; k < piece.length; k++) flat.push(piece[k]);
        ends.push(flat.length); dirs.push(lastDir(piece));
      }
    }
    // The first segment of pts before segment from - 1 that a segment from `from` on crosses, or -1.
    function crossing(pts, from) {
      for (let s = Math.max(from, 1); s + 1 < pts.length; s++) {
        const a = pts[s], b = pts[s + 1], xa = Math.min(a[0], b[0]), xb = Math.max(a[0], b[0]), ya = Math.min(a[1], b[1]), yb = Math.max(a[1], b[1]);
        for (let r = 0; r + 1 < s; r++) {
          const c = pts[r], d = pts[r + 1];
          if (Math.max(c[0], d[0]) < xa || Math.min(c[0], d[0]) > xb || Math.max(c[1], d[1]) < ya || Math.min(c[1], d[1]) > yb) continue;
          if (segSeg2(a[0], a[1], b[0], b[1], c[0], c[1], d[0], d[1]) < 1e-18) return r;
        }
      }
      return -1;
    }
    push(a);
    return {a, step,
      points: () => K.map(i => T[i]),
      // Records cursor point p: within 3/4 step of an earlier point the trail is cut back to it; a step on from
      // the last point it grows.
      move(p) {
        const cx = Math.floor(p[0] / step), cy = Math.floor(p[1] / step); let back = -1;
        for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) {
          const l = cells.get((x + CELL0) * 2 * CELL0 + y + CELL0); if (!l) continue;
          for (const i of l) { if (i >= T.length - 1 || back >= 0 && i >= back) break; if (d2(T[i], p) < back2) { back = i; break; } }
        }
        if (back >= 0) cut(back);
        if (d2(T[T.length - 1], p) >= step * step) add([p[0], p[1]]);
      },
      // The followed head to cursor p. Where its new part crosses the earlier part, the trail is cut back to the
      // start of the stretch it crosses (as if the cursor had backed up there).
      head(p, base, bend) {
        for (;;) {
          extend(base, bend);
          const s = T[K[K.length - 1]], piece = d2(s, p) < 1e-18 ? [s] : followPiece(s, p, base, bend, ...dirs[dirs.length - 1]);
          const out = flat.concat(piece.slice(1)), r = crossing(out, Math.max(0, checked - 1));
          if (r < 0) { checked = flat.length; if (out.length === 1) out.push([p[0], p[1]]); return out; }
          let j = 1; while (j < ends.length - 1 && ends[j] - 1 <= r) j++;
          cut(K[j - 1]);
        }
      }};
  }
  // Rounds every interior corner with radius r (limited by the segment lengths).
  // `ok(points)` may veto an arc, which is then retried at half radius.
  function fillet(pts, R, ok, tol = 0.002) {
    if (!(R > 0) || pts.length < 3) return pts;
    const {project} = WaffleGeometryCurves, limits = {legacyRadians: true, maxStep: 180};
    const out = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
      const P = pts[i], prev = out[out.length - 1], next = pts[i + 1];
      const lin = dist(prev, P), lout = dist(P, next);
      if (lin < 1e-9 || lout < 1e-9) { out.push(P); continue; }
      const ux = (P[0] - prev[0]) / lin, uy = (P[1] - prev[1]) / lin, vx = (next[0] - P[0]) / lout, vy = (next[1] - P[1]) / lout;
      const theta = Math.acos(Math.max(-1, Math.min(1, ux * vx + uy * vy)));
      if (theta < 1e-6 || theta > Math.PI - 1e-6) { out.push(P); continue; }
      const side = ux * vy - uy * vx > 0 ? 1 : -1, tanh = Math.tan(theta / 2);
      const maxIn = i === 1 ? lin : lin / 2, maxOut = i + 1 === pts.length - 1 ? lout : lout / 2;
      let r = R, arc = null;
      for (let attempt = 0; attempt < 4 && r > 1e-3; attempt++, r /= 2) {
        let sb = r * tanh, rr = r;
        if (sb > Math.min(maxIn, maxOut)) { sb = Math.min(maxIn, maxOut); rr = sb / tanh; }
        if (rr < 1e-3) break;
        const t1 = [P[0] - ux * sb, P[1] - uy * sb], t2 = [P[0] + vx * sb, P[1] + vy * sb];
        const nx = side > 0 ? -uy : uy, ny = side > 0 ? ux : -ux, cx = t1[0] + nx * rr, cy = t1[1] + ny * rr;
        const sx = t1[0] - cx, sy = t1[1] - cy;
        const pts2 = project([{kind: "arc", center: [cx, cy], radius: rr, start: 0, sweep: side * theta,
          cosineAxis: [sx, sy], sineAxis: [-sy, sx]}], tol, limits);
        pts2[0] = t1;
        pts2[pts2.length - 1] = t2;
        if (!ok || ok([prev, ...pts2, next])) { arc = pts2; break; }
      }
      if (arc) out.push(...arc); else out.push(P);
    }
    out.push(pts[pts.length - 1]);
    return simplify(out);
  }

  // ---------------------------------------------------------------- world
  const DIRS = {};
  for (const k of [4, 8, 16, 32]) {
    const c = new Float64Array(k), s = new Float64Array(k);
    for (let i = 0; i < k; i++) { c[i] = Math.cos(2 * Math.PI * i / k); s[i] = Math.sin(2 * Math.PI * i / k); }
    DIRS[k] = {c, s, k};
  }
  function convex(pts) {
    let pos = false, neg = false;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length], c = pts[(i + 2) % pts.length];
      const s = orient(a[0], a[1], b[0], b[1], c[0], c[1]);
      if (s > 1e-12) pos = true; else if (s < -1e-12) neg = true;
    }
    return !(pos && neg);
  }

  function createWorld() {
    const W = {cap:0, n:0, nBuilt:0, nPersist:0, pcap:0, pn:0, owners:[], ownerById:new Map(), itemOwners:new Map(), retired:0, netIds:new Map(), netNames:[],
      stampV:0, qb:new Int32Array(1024), rb:new Int32Array(768), extra:new Map(), maxR:0, ostamp:new Uint32Array(64), ostampV:0};
    const F64 = ["ax", "ay", "by", "bx", "r", "x0", "y0", "x1", "y1"], I32 = ["net", "own", "poff", "plen"], U8 = ["kind", "lo", "hi", "dead"];
    function alloc(cap) {
      const copy = (k, T) => { const a = new T(cap); if (W[k]) a.set(W[k]); W[k] = a; };
      for (const k of F64) copy(k, Float64Array);
      for (const k of I32) copy(k, Int32Array);
      for (const k of U8) copy(k, Uint8Array);
      copy("stamp", Uint32Array);
      W.cap = cap;
    }
    alloc(1024); W.pv = new Float64Array(4096); W.pcap = 4096;
    W.grow = () => alloc(W.cap * 2);
    // Releases unused capacity after a build, keeping room for transient shoves.
    W.trim = () => {
      const cap = W.n + 1024;
      if (cap >= W.cap) return;
      const cut = (k, T) => { const a = new T(cap); a.set(W[k].subarray(0, W.n)); W[k] = a; };
      for (const k of F64) cut(k, Float64Array);
      for (const k of I32) cut(k, Int32Array);
      for (const k of U8) cut(k, Uint8Array);
      cut("stamp", Uint32Array); W.cap = cap;
      if (W.pcap > W.pn + 4096) { const a = new Float64Array(W.pn + 4096); a.set(W.pv.subarray(0, W.pn)); W.pv = a; W.pcap = W.pn + 4096; }
    };
    W.bytes = () => W.cap * (9 * 8 + 4 * 4 + 4 + 4) + W.pcap * 8 + (W.grid ? W.grid.start.byteLength + W.grid.refs.byteLength : 0);
    W.nid = name => {
      if (!name) return NONET;
      let v = W.netIds.get(name);
      if (v === undefined) { v = W.netNames.length; W.netIds.set(name, v); W.netNames.push(name); }
      return v;
    };
    W.netName = id => id >= 0 ? W.netNames[id] : "";
    return W;
  }
  function featureBox(W, f) {
    let x0, y0, x1, y1;
    if (W.kind[f] === 0) { x0 = Math.min(W.ax[f], W.bx[f]); x1 = Math.max(W.ax[f], W.bx[f]); y0 = Math.min(W.ay[f], W.by[f]); y1 = Math.max(W.ay[f], W.by[f]); }
    else {
      x0 = y0 = Infinity; x1 = y1 = -Infinity;
      for (let i = 0, o = W.poff[f]; i < W.plen[f]; i++) { const x = W.pv[o + 2 * i], y = W.pv[o + 2 * i + 1]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    const r = W.r[f]; W.x0[f] = x0 - r; W.y0[f] = y0 - r; W.x1[f] = x1 + r; W.y1[f] = y1 + r;
    if (r > W.maxR) W.maxR = r;
  }
  function addCapsule(W, o, ax, ay, bx, by, r, lo, hi, net) {
    if (W.n >= W.cap) W.grow();
    const f = W.n++;
    W.kind[f] = 0; W.ax[f] = ax; W.ay[f] = ay; W.bx[f] = bx; W.by[f] = by; W.r[f] = r; W.lo[f] = lo; W.hi[f] = hi; W.net[f] = net; W.own[f] = o; W.dead[f] = 0; W.stamp[f] = 0;
    featureBox(W, f); return f;
  }
  // A copy of feature f moved by (dx, dy), same owner, layers, net and clearance radius: a dragged part's copper.
  function copyFeature(W, f, dx, dy) {
    if (W.kind[f] === 0) return addCapsule(W, W.own[f], W.ax[f] + dx, W.ay[f] + dy, W.bx[f] + dx, W.by[f] + dy, W.r[f], W.lo[f], W.hi[f], W.net[f]);
    const pts = []; for (let i = 0, off = W.poff[f]; i < W.plen[f]; i++) pts.push([W.pv[off + 2 * i] + dx, W.pv[off + 2 * i + 1] + dy]);
    return addPolygon(W, W.own[f], pts, W.r[f], W.lo[f], W.hi[f], W.net[f]);
  }
  // Copies of the features `list` moved by (dx, dy). A pad or via whose hole meets other layers at its new place, in
  // another region of a rigid-flex board, gets the features it has there.
  function moveFeatures(W, list, dx, dy) {
    const split = WaffleLayers.splitStack(W.board), rebuilt = new Map();
    for (const f of list) {
      const o = W.own[f];
      if (split && !rebuilt.has(o)) rebuilt.set(o, featuresAt(W, o, dx, dy));
      if (!rebuilt.get(o)) copyFeature(W, f, dx, dy);
    }
  }
  // Adds the features owner o has moved by (dx, dy), where its hole meets other layers there. Returns whether it did.
  function featuresAt(W, o, dx, dy) {
    const {item, parent, slot, kind} = W.owners[o];
    if (kind !== "pad" && kind !== "via") return false;
    const moved = q => ({...WafflePackedBoard.plain(q), x:q.x + dx, y:q.y + dy}), at = parent ? [item, moved(parent)] : [moved(item), null];
    const layers = (it, part) => W.contactCopper.here(it, part)?.join();
    if (layers(item, parent) === layers(...at)) return false;
    const n = W.n, owners = W.owners.length;
    addItem(W, ...at, slot);
    W.owners.length = owners;
    if (!parent && item.id != null) W.ownerById.set(item.id, o);
    W.own.fill(o, n, W.n);
    return true;
  }
  function addPolygon(W, o, pts, r, lo, hi, net) {
    if (W.n >= W.cap) W.grow();
    while (W.pn + pts.length * 2 > W.pcap) { const a = new Float64Array(W.pcap * 2); a.set(W.pv); W.pv = a; W.pcap *= 2; }
    const f = W.n++, off = W.pn;
    let cx = 0, cy = 0;
    for (const p of pts) { W.pv[W.pn++] = p[0]; W.pv[W.pn++] = p[1]; cx += p[0]; cy += p[1]; }
    W.kind[f] = 1; W.poff[f] = off; W.plen[f] = pts.length; W.ax[f] = W.bx[f] = cx / pts.length; W.ay[f] = W.by[f] = cy / pts.length;
    W.r[f] = r; W.lo[f] = lo; W.hi[f] = hi; W.net[f] = net; W.own[f] = o; W.dead[f] = 0; W.stamp[f] = 0;
    featureBox(W, f); return f;
  }
  // The copper of a via that is not one round land on its whole span: {lands: [{core, r, lo, hi}], reach}, round its centre;
  // else null.
  function viaCopper(W, it, parent, span) {
    const copper = W.contactCopper, C = WaffleLandContours, L = WaffleResolvedLand, here = copper.here(it, parent);
    if (!here && !(it.backdrill || it.stackMode === "full" || it.stackMode === "tmb" || it.shape && it.shape !== "round" || L.mayBeBare(it))) return null;
    let reach = (finite(it.diameter) ? it.diameter : .6) / 2;
    const lands = C.placedCopper(it, parent, copper).map(q => {
      const {core, r} = L.core(q.land, [0,0], q.angle, q.mirror), layer = layerIndex(q.layer);
      reach = Math.max(reach, r + Math.max(...core.map(p => Math.hypot(...p))));
      return {core, r, lo:layer < 0 ? span[0] : layer, hi:layer < 0 ? span[1] : layer};
    });
    // The wall of its drill is copper where no land covers it, and moves with the via. So it is on the layers its
    // board region has not: the hole can reach over the region's edge.
    for (const layer of [...L.bareLayers(it, parent, copper, W.board), ...WaffleLayers.holeBeyond(it, parent, copper(), here)]) {
      reach = Math.max(reach, it.drill / 2);
      lands.push({core:[[0, 0]], r:it.drill / 2, lo:layerIndex(layer), hi:layerIndex(layer)});
    }
    for (const {r} of L.bores(it, parent, copper)) reach = Math.max(reach, r);
    return {lands, reach};
  }
  function addViaAt(W, o, x, y, diameter, lo, hi, net, lands = W.owners[o].viaLands) {
    const rec = W.owners[o];
    if (lands) {
      for (const land of lands) {
        const {core, r, lo, hi} = land;
        if (core.length <= 2) {
          const a = core[0], b = core.at(-1);
          addCapsule(W, o, x + a[0], y + a[1], x + b[0], y + b[1], r, lo, hi, net);
        } else addPolygon(W, o, core.map(p => [x + p[0], y + p[1]]), r, lo, hi, net);
      }
    } else addCapsule(W, o, x, y, x, y, diameter / 2, lo, hi, net);
    const bores = WaffleResolvedLand.bores(rec.item, rec.parent, W.contactCopper);
    if (W.holes && rec.item.drill > 0) {
      let cur = lo;
      for (const {span: [a, b]} of bores) {
        if (b < cur || a > hi) continue;
        if (a > cur) addCapsule(W, o, x, y, x, y, rec.item.drill / 2, cur, a - 1, HOLE);
        cur = b + 1;
        if (cur > hi) break;
      }
      if (cur <= hi) addCapsule(W, o, x, y, x, y, rec.item.drill / 2, cur, hi, HOLE);
    }
    for (const {span, r} of bores) addCapsule(W, o, x, y, x, y, r, ...span, BORE);
  }
  // Adds the copper (or keep-out) features for one model item. Returns the owner index.
  function addItem(W, it, parent, slot) {
    const o = W.owners.length;
    const rec = {item:it, parent, slot, kind:it.kind, first:W.n, count:0, movable:false, net:NONET, id:parent ? parent.id : it.id};
    W.owners.push(rec);
    const finish = () => { rec.count = W.n - rec.first; if (!rec.count) { W.owners.pop(); return -1; } if (!parent && it.id != null) W.ownerById.set(it.id, o); return o; };
    const copper = W.contactCopper, netName = parent && it.kind === "pad" && parent.pinNets && Object.hasOwn(parent.pinNets, it.number) ? parent.pinNets[it.number] : it.net || "";
    if (it.kind === "track" || it.kind === "graphic" || it.kind === "path") {
      const layer = it.layer, li = layerIndex(layer), all = layer === "Keepout", keep = all || it.keepout === true && li >= 0;
      if (it.cutout || li < 0 && !keep) return finish();
      if (keep && (it.planeVoid || it.keepoutRestrictions != null && it.keepoutRestrictions !== 31)) W.restrictedKeepouts = true;
      if (!Array.isArray(it.points) || it.points.length < 1) return finish();
      const lo = all ? 0 : li, hi = all ? 127 : li, net = keep ? KEEPOUT : W.nid(netName), r = Math.max(0, (it.width || 0) / 2);
      const points = WaffleGeometryCurves.pathPoints(it, CHORD), pts = parent ? points.map(p => Waffle.world(p, parent)) : points;
      rec.net = net; rec.kind = keep ? "keepout" : it.kind === "track" && !parent ? "track" : "graphic";
      rec.movable = rec.kind === "track" && !it.locked;
      if (it.fill && pts.length >= 3) {
        for (const piece of convex(pts) ? [pts] : globalThis.Waffle.triangulateRing(pts)) addPolygon(W, o, piece, r, lo, hi, net);
      } else if (r > 0 || keep) {
        if (pts.length === 1) addCapsule(W, o, pts[0][0], pts[0][1], pts[0][0], pts[0][1], r, lo, hi, net);
        for (let i = 1; i < pts.length; i++) addCapsule(W, o, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], r, lo, hi, net);
        if (it.closed && pts.length > 2) addCapsule(W, o, pts[pts.length - 1][0], pts[pts.length - 1][1], pts[0][0], pts[0][1], r, lo, hi, net);
      }
      return finish();
    }
    if (it.kind === "via") {
      const physicalSpan = WaffleLayers.copperSpan(it, layerIndex);
      let span = physicalSpan;
      if (!span) {
        // Collision protection for legacy edits keeps a known single layer or guards the whole stack.
        const from = layerIndex(it.fromLayer);
        span = from >= 0 && from === layerIndex(it.toLayer) ? [from, from] : [0, 127];
      }
      const c = WafflePCBAppearance.padCenter(it,parent), diameter = finite(it.diameter) ? it.diameter : .6;
      rec.net = W.nid(netName); rec.movable = !parent && !it.locked;
      const own = physicalSpan || copper.here(it, parent) ? viaCopper(W, it, parent, span) : null;
      if (own) { rec.viaSpan = span; rec.shoveRadius = own.reach; rec.viaLands = own.lands; }
      addViaAt(W, o, ...c, diameter, ...span, rec.net);
      return finish();
    }
    if (it.kind === "pad") {
      const declared = WaffleLayers.padLayer(parent, it);
      let lo, hi;
      if (declared === "Multi") { lo = 0; hi = 127; } else { const li = layerIndex(declared); if (li < 0) return finish(); lo = hi = li; }
      const L=WaffleResolvedLand, hole=WafflePCBAppearance.padHole(it,parent), nominal=L.geometry(it);
      const bore=net=>addCapsule(W,o,...hole.from,...hole.to,hole.r,...hole.span,net);
      rec.net=W.nid(netName);
      for(const layer of padPlanes(it,declared,copper,parent)){
        const land=layer==null?nominal:L.geometry(it,layer);
        if(!land||land.holeOnly)continue;
        const {at,angle,mirror}=L.place(land,parent),{core,r}=L.core(land,at,angle,mirror);
        const first=layer==null?lo:layerIndex(layer),last=layer==null?hi:first;
        if(core.length<=2)addCapsule(W,o,...core[0],...core.at(-1),r,first,last,rec.net);
        else for(const ring of land.shape==="custom"&&!convex(core)?globalThis.Waffle.triangulateRing(core):[core])
          addPolygon(W,o,ring,r,first,last,rec.net);
      }
      if(hole&&!WafflePCBAppearance.padPlated(it,parent)){
        bore(HOLE);rec.kind="hole";
        for(const {span,r} of L.bores(it,parent,copper,copper.here(it,parent)))addCapsule(W,o,...hole.from,...hole.to,r,...span,BORE);
        return finish();
      }
      if(W.holes&&hole)bore(HOLE);
      if(hole?.bare)bore(rec.net);
      else if(hole)for(const l of WaffleLayers.holeBeyond(it,parent,copper(),copper.here(it,parent)).map(layerIndex))addCapsule(W,o,...hole.from,...hole.to,hole.r,l,l,rec.net);
      return finish();
    }
    return finish();
  }
  function addBoardItem(W, it, defs) {
    const first = W.owners.length;
    if (it.kind === "part") {
      const def = defs?.get?.(it.def), fp = Waffle.placedFootprint(defs, it);
      (fp?.pads || []).forEach((p, j) => addItem(W, {...p, kind:p.kind === "via" ? "via" : "pad", diameter:p.diameter || p.w}, it, "pad" + j));
      // Only shapes that explicitly name a copper or keep-out layer are routing obstacles.
      (fp?.shapes || []).forEach((s, j) => { if (s.points && (layerIndex(s.layer) >= 0 || s.layer === "Keepout")) addItem(W, {...s, kind:"graphic"}, it, "shape" + j); });
    } else if (it.kind === "track" || it.kind === "via" || it.kind === "pad" || it.kind === "graphic") addItem(W, it, null, 0);
    if (it.id != null) W.itemOwners.set(it.id, [first, W.owners.length]);
  }
  // Uniform grid, compressed rows. Each feature is listed in the cells its
  // swept band touches (not its whole bounding box), so long diagonals stay cheap.
  function band(W, G, ax, ay, bx, by, rad) {
    const cs = G.cs, ox = G.ox, oy = G.oy, nx = G.nx, ny = G.ny;
    let r0 = Math.floor((Math.min(ay, by) - rad - oy) / cs), r1 = Math.floor((Math.max(ay, by) + rad - oy) / cs);
    if (r1 < 0 || r0 >= ny) return 0;
    if (r0 < 0) r0 = 0; if (r1 >= ny) r1 = ny - 1;
    if (W.rb.length < 3 * (r1 - r0 + 1)) W.rb = new Int32Array(3 * (r1 - r0 + 1) * 2);
    const rb = W.rb, dx = bx - ax, dy = by - ay; let k = 0;
    for (let row = r0; row <= r1; row++) {
      const sy0 = oy + row * cs - rad, sy1 = sy0 + cs + 2 * rad;
      let x0, x1;
      if (Math.abs(dy) < 1e-12) { x0 = ax < bx ? ax : bx; x1 = ax < bx ? bx : ax; }
      else {
        let t0 = (sy0 - ay) / dy, t1 = (sy1 - ay) / dy;
        if (t0 > t1) { const t = t0; t0 = t1; t1 = t; }
        if (t0 < 0) t0 = 0; if (t1 > 1) t1 = 1; if (t0 > t1) continue;
        const xa = ax + dx * t0, xb = ax + dx * t1; x0 = xa < xb ? xa : xb; x1 = xa < xb ? xb : xa;
      }
      let c0 = Math.floor((x0 - rad - ox) / cs), c1 = Math.floor((x1 + rad - ox) / cs);
      if (c1 < 0 || c0 >= nx) continue;
      if (c0 < 0) c0 = 0; if (c1 >= nx) c1 = nx - 1;
      rb[k++] = row; rb[k++] = c0; rb[k++] = c1;
    }
    return k;
  }
  function featureBand(W, G, f) {
    if (W.kind[f] === 0) return band(W, G, W.ax[f], W.ay[f], W.bx[f], W.by[f], W.r[f]);
    const cx = (W.x0[f] + W.x1[f]) / 2;
    return band(W, G, cx, W.y0[f], cx, W.y1[f], (W.x1[f] - W.x0[f]) / 2);
  }
  function buildGrid(W) {
    const n = W.n;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let f = 0; f < n; f++) { if (W.x0[f] < x0) x0 = W.x0[f]; if (W.y0[f] < y0) y0 = W.y0[f]; if (W.x1[f] > x1) x1 = W.x1[f]; if (W.y1[f] > y1) y1 = W.y1[f]; }
    if (!(x0 < x1)) { x0 = -50; x1 = 50; } if (!(y0 < y1)) { y0 = -50; y1 = 50; }
    x0 -= 5; y0 -= 5; x1 += 5; y1 += 5;
    const area = (x1 - x0) * (y1 - y0);
    let cs = Math.min(20, Math.max(0.5, Math.sqrt(area / Math.max(1, n)) * 1.5));
    while (Math.ceil((x1 - x0) / cs) * Math.ceil((y1 - y0) / cs) > 4e6) cs *= 1.5;
    const G = {ox:x0, oy:y0, cs, nx:Math.max(1, Math.ceil((x1 - x0) / cs)), ny:Math.max(1, Math.ceil((y1 - y0) / cs))};
    const cells = G.nx * G.ny, start = new Int32Array(cells + 1);
    // One pass over the features lists their cells (feature order); the cells' lists are then filled in
    // that order.
    let cellOf = new Int32Array(Math.max(1024, n * 2)), byF = new Int32Array(n + 1), m = 0;
    for (let f = 0; f < n; f++) {
      const k = featureBand(W, G, f), rb = W.rb;
      byF[f] = m;
      for (let i = 0; i < k; i += 3) for (let c = rb[i + 1], base = rb[i] * G.nx; c <= rb[i + 2]; c++) {
        if (m >= cellOf.length) { const q = new Int32Array(cellOf.length * 2); q.set(cellOf); cellOf = q; }
        cellOf[m++] = base + c; start[base + c + 1]++;
      }
    }
    byF[n] = m;
    for (let i = 0; i < cells; i++) start[i + 1] += start[i];
    const refs = new Int32Array(start[cells]), fill = start.slice(0, cells);
    for (let f = 0; f < n; f++) for (let j = byF[f], e = byF[f + 1]; j < e; j++) refs[fill[cellOf[j]]++] = f;
    G.start = start; G.refs = refs; W.grid = G;
  }
  // A world is built afresh for each drag (a drag takes its world, and a world patched after edits lists
  // features in another order). The last world built for a board is kept as a template, with the journal
  // version it was built at: a new world copies the features of the objects the journal says are unchanged
  // since, in the board's order, and adds only the others anew. Net ids are given in the order a build from
  // scratch gives them (an object's net names are asked again in the order it asked them), so the world is
  // the one a build from scratch makes, feature for feature.
  const templates = new WeakMap();
  function templateFor(board, defs, holes, v) {
    const T = v && templates.get(board), journal = globalThis.WaffleJournal;
    if (!T || T.defs !== defs || T.holes !== holes || !sameWorldDependencies(T.v, v) || T.W.board !== board || !journal?.orderedItemChanges) return null;
    if (T.v.items === v.items && T.v.seq === v.seq) return {T, changed: new Set()};
    const ordered = journal.orderedItemChanges(board, T.v.seq, id => T.W.itemOwners.has(id));
    return ordered ? {T, changed: ordered.change.ids} : null;
  }
  // Copies the features of an unchanged object (owners T.W.owners[a..b)) from the template; false when the
  // template's owners are not this object's.
  function copyItem(W, TW, it, a, b, asked) {
    for (let i = a; i < b; i++) { const r = TW.owners[i]; if ((r.parent || r.item) !== it) return false; }
    const first = W.owners.length;
    if (asked) for (const name of asked) W.nid(name);
    for (let i = a; i < b; i++) {
      const r = TW.owners[i], o = W.owners.length, net = r.net >= 0 ? W.nid(TW.netNames[r.net]) : r.net;
      const rec = {...r, first: W.n};
      rec.net = net;
      W.owners.push(rec);
      for (let g = r.first, e = g + r.count; g < e; g++) {
        if (W.n >= W.cap) W.grow();
        const f = W.n++, k = TW.kind[g], gn = TW.net[g];
        W.kind[f] = k; W.ax[f] = TW.ax[g]; W.ay[f] = TW.ay[g]; W.bx[f] = TW.bx[g]; W.by[f] = TW.by[g]; W.r[f] = TW.r[g];
        W.x0[f] = TW.x0[g]; W.y0[f] = TW.y0[g]; W.x1[f] = TW.x1[g]; W.y1[f] = TW.y1[g]; W.lo[f] = TW.lo[g]; W.hi[f] = TW.hi[g];
        W.net[f] = gn === r.net ? net : gn >= 0 ? W.nid(TW.netNames[gn]) : gn; W.own[f] = o; W.dead[f] = 0; W.stamp[f] = 0;
        if (k === 1) {
          const len = TW.plen[g] * 2, from = TW.poff[g];
          while (W.pn + len > W.pcap) { const q = new Float64Array(W.pcap * 2); q.set(W.pv); W.pv = q; W.pcap *= 2; }
          W.poff[f] = W.pn; W.plen[f] = TW.plen[g];
          const pv = W.pv, tv = TW.pv, at = W.pn;
          for (let j = 0; j < len; j++) pv[at + j] = tv[from + j];
          W.pn += len;
        }
        if (TW.r[g] > W.maxR) W.maxR = TW.r[g];
      }
      if (rec.kind === "keepout" && (rec.item.planeVoid || rec.item.keepoutRestrictions != null && rec.item.keepoutRestrictions !== 31)) W.restrictedKeepouts = true;
      if (!r.parent && it.id != null) W.ownerById.set(it.id, o);
    }
    W.itemOwners.set(it.id, [first, W.owners.length]);
    return true;
  }
  function buildWorld(board, defs, holes, v = null) {
    const t0 = now(), W = createWorld();
    W.board = board; W.defs = defs; W.holes = holes;
    W.contactCopper = WaffleLandContours.copperLookup(board, defs);
    // The net names each object asks for when it is added, where they are not those of its owners in order
    // (an owner that came to no feature), for the next build from this world (copyItem).
    const asked = new Map(), log = [], nid = W.nid;
    if (v) W.nid = name => { if (name) log.push(name); return nid(name); };
    // (An id two objects bear names the last one's owners: its objects are added anew.)
    const from = templateFor(board, defs, holes, v), twins = v && new Set();
    let copied = 0;
    for (const it of board.items || []) {
      const id = it.id, twin = id != null && W.itemOwners.has(id);
      if (twin && twins) twins.add(id);
      const range = from && id != null && !twin && !from.changed.has(id) && !from.T.twins.has(id) ? from.T.W.itemOwners.get(id) : null;
      log.length = 0;
      if (range && copyItem(W, from.T.W, it, range[0], range[1], from.T.asked.get(id))) { copied++; if (from.T.asked.has(id)) asked.set(id, from.T.asked.get(id)); continue; }
      const o0 = W.owners.length;
      addBoardItem(W, it, defs);
      if (v && id != null && log.length) {
        let k = 0, same = true;
        for (let o = o0; o < W.owners.length && same; o++) { const n = W.owners[o].net; if (n >= 0) same = W.netNames[n] === log[k++]; }
        if (!same || k !== log.length) asked.set(id, log.slice());
      }
    }
    W.nid = nid;
    W.copied = copied;
    const ol = board.outline;
    if (Array.isArray(ol) && ol.length >= 3) {
      const o = W.owners.length; W.owners.push({item:null, kind:"outline", first:W.n, count:0, movable:false, net:OUTLINE});
      for (let i = 0; i < ol.length; i++) { const a = ol[i], b = ol[(i + 1) % ol.length]; addCapsule(W, o, a[0], a[1], b[0], b[1], 0, 0, 127, OUTLINE); } // route-suggest: edges on every layer (outline)
      W.owners[o].count = W.n - W.owners[o].first;
      W.outline = ol.map(p => [p[0], p[1]]);
    }
    // Board cutouts: their edges are outline obstacles and their inside is off the board.
    for (const h of globalThis.WaffleBoardShape?.holes?.(board) || []) {
      if (h.length < 3) continue;
      const o = W.owners.length; W.owners.push({item:null, kind:"outline", first:W.n, count:0, movable:false, net:OUTLINE});
      for (let i = 0; i < h.length; i++) { const a = h[i], b = h[(i + 1) % h.length]; addCapsule(W, o, a[0], a[1], b[0], b[1], 0, 0, 127, OUTLINE); } // route-suggest: edges on every layer (cutouts)
      W.owners[o].count = W.n - W.owners[o].first;
      (W.cutouts ||= []).push(h.map(p => [p[0], p[1]]));
    }
    // Board regions without a copper layer: their areas on that layer (region-limits.js), as keep-outs for tracks.
    const limits = W.limits = globalThis.WaffleRegionLimits.of(board, defs);
    for (const {layers, region, points} of limits?.tracks || []) {
      W.restrictedKeepouts = true;
      const o = W.owners.length; W.owners.push({item:{keepoutRestrictions:Waffle.keepoutBits.track}, kind:"region", region, first:W.n, count:0, movable:false, net:KEEPOUT});
      const pieces = points.length < 3 ? [] : convex(points) ? [points] : Waffle.triangulateRing(points);
      for (const li of layers.map(layerIndex)) {
        if (points.length < 3) addCapsule(W, o, ...points[0], ...points[1], 0, li, li, KEEPOUT);
        for (const piece of pieces) addPolygon(W, o, piece, 0, li, li, KEEPOUT);
      }
      W.owners[o].count = W.n - W.owners[o].first;
    }
    W.nBuilt = W.nPersist = W.n;
    W.trim();
    buildGrid(W);
    W.buildMs = now() - t0;
    W.scene = createScene(W);
    if (v) templates.set(board, {W, v, defs, holes, asked, twins});
    return W;
  }
  // Persistent additions after the build use a hashed overflow grid.
  function persistFeatures(W, from) {
    const G = W.grid;
    for (let f = from; f < W.n; f++) {
      const k = featureBand(W, G, f), rb = W.rb;
      for (let i = 0; i < k; i += 3) for (let c = rb[i + 1], base = rb[i] * G.nx; c <= rb[i + 2]; c++) {
        let list = W.extra.get(base + c); if (!list) W.extra.set(base + c, list = []); list.push(f);
      }
    }
    W.nPersist = W.n;
  }
  function insideOutline(W, x, y) {
    if (W.cutouts) for (const ring of W.cutouts) if (inRingAt(x, y, ring)) return false;
    return !W.outline || inRingAt(x, y, W.outline);
  }
  // The grid points (x0 + i * pitch, y0 + j * pitch) that inRingAt counts inside `ring`, as runs: run(j, i0, i1).
  // Scan-line polygon fill (Foley, van Dam, Feiner, Hughes, Computer Graphics: Principles and Practice, 2nd ed.,
  // section 3.6): rows x edges + cells instead of cells x edges. Same crossings and comparisons as inRingAt.
  function ringRuns(ring, x0, y0, pitch, nx, ny, run) {
    const xs = [];
    for (let j = 0; j < ny; j++) {
      const y = y0 + j * pitch;
      xs.length = 0;
      for (let i = 0, k = ring.length - 1; i < ring.length; k = i++) {
        const a = ring[i], b = ring[k];
        if ((a[1] > y) !== (b[1] > y)) xs.push((b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]);
      }
      xs.sort((u, v) => u - v);
      // A point is inside when an odd number of crossings lie strictly right of it: xs[m] <= x < xs[m + 1].
      for (let m = 0; m + 1 < xs.length; m += 2) {
        let i0 = Math.min(nx, Math.max(0, Math.ceil((xs[m] - x0) / pitch))), i1 = Math.min(nx - 1, Math.max(-1, Math.ceil((xs[m + 1] - x0) / pitch) - 1));
        while (i0 > 0 && x0 + (i0 - 1) * pitch >= xs[m]) i0--;
        while (i0 < nx && x0 + i0 * pitch < xs[m]) i0++;
        while (i1 >= 0 && x0 + i1 * pitch >= xs[m + 1]) i1--;
        while (i1 + 1 < nx && x0 + (i1 + 1) * pitch < xs[m + 1]) i1++;
        if (i0 <= i1) run(j, i0, i1);
      }
    }
  }
  // Grid points where insideArea is false (off the board, or out of the corridor): 1, else 0; null when nothing bounds the area.
  function offArea(W, corridor, x0, y0, pitch, nx, ny) {
    if (!W.outline && !W.cutouts && !corridor) return null;
    const count = new Uint8Array(nx * ny), need = (W.outline ? 1 : 0) + (corridor ? 1 : 0);
    const fill = (ring, cutout) => ringRuns(ring, x0, y0, pitch, nx, ny, (j, i0, i1) => { for (let k = j * nx + i0, e = j * nx + i1; k <= e; k++) count[k] = cutout ? 255 : count[k] + 1; });
    if (W.outline) fill(W.outline, false);
    if (corridor) fill(corridor, false);
    for (const ring of W.cutouts || []) fill(ring, true);
    for (let k = 0; k < count.length; k++) count[k] = count[k] === need ? 0 : 1;
    return count;
  }
  // Route corridor (begin/route o.corridor): a closed polygon the route's centreline stays inside (its copper
  // may overhang the edge by half its width, as a room drawn snugly round pads needs). Its edges are walls of
  // the routed layer in the scene: zero-width KEEPOUT capsules owned by WALL, which required() gives a
  // clearance of WALL_REQ whatever the route's width, so the route's clearance queries, walkaround and the
  // grid search keep its centreline off them, while shove() lets other nets' copper cross them.
  function corridorRing(v) {
    if (!Array.isArray(v) || !v.every(p => Array.isArray(p) && finite(p[0]) && finite(p[1]))) return null;
    const ring = v.map(p => [p[0], p[1]]);
    if (ring.length > 3 && dist(ring[0], ring[ring.length - 1]) < 1e-9) ring.pop();
    return ring.length >= 3 ? ring : null;
  }
  const inCorridor = (ring, x, y) => !ring || inRingAt(x, y, ring);
  // True when polyline pts leaves the ring: a vertex outside, or a segment properly crossing an edge.
  function leavesCorridor(ring, pts) {
    if (pts.some(p => !inRingAt(p[0], p[1], ring))) return true;
    for (let i = 1; i < pts.length; i++) for (let k = 0; k < ring.length; k++) {
      const a = pts[i - 1], b = pts[i], c = ring[k], d = ring[(k + 1) % ring.length];
      if (orient(a[0], a[1], b[0], b[1], c[0], c[1]) * orient(a[0], a[1], b[0], b[1], d[0], d[1]) < 0 && orient(c[0], c[1], d[0], d[1], a[0], a[1]) * orient(c[0], c[1], d[0], d[1], b[0], b[1]) < 0) return true;
    }
    return false;
  }
  const insideArea = (ctx, x, y) => insideOutline(ctx.W, x, y) && inCorridor(ctx.corridor, x, y);
  function corridorWalls(W, ring, lo, hi) { W.scene.addLine([...ring, ring[0]], 0, lo, hi, KEEPOUT, WALL); }

  // Candidate features along a swept segment on layers lo..hi. Fills W.qb; returns the count.
  /** @param {keyof WaffleModelAPI["keepoutBits"]} [target] Placed object tested against object-specific keepout restrictions. */
  function candidates(W, ax, ay, bx, by, rad, lo, hi, target = "track", ignoreTransient = false) {
    work++;
    if (++W.stampV >= 0xfffffff0) { W.stamp.fill(0); W.stampV = 1; }
    const sv = W.stampV, G = W.grid, start = G.start, refs = G.refs, stamp = W.stamp, dead = W.dead, L = W.lo, H = W.hi;
    let qb = W.qb, m = 0;
    const k = band(W, G, ax, ay, bx, by, rad), rb = W.rb, extra = W.extra.size ? W.extra : null;
    for (let i = 0; i < k; i += 3) {
      const base = rb[i] * G.nx;
      for (let c = rb[i + 1]; c <= rb[i + 2]; c++) {
        const cell = base + c;
        for (let j = start[cell], e = start[cell + 1]; j < e; j++) {
          const f = refs[j];
          if (stamp[f] === sv) continue; stamp[f] = sv;
          if (dead[f] || L[f] > hi || H[f] < lo) continue;
          if (m >= qb.length) { const q = new Int32Array(qb.length * 2); q.set(qb); W.qb = qb = q; }
          qb[m++] = f;
        }
        if (extra) {
          const list = extra.get(cell);
          if (list) for (const f of list) {
            if (stamp[f] === sv) continue; stamp[f] = sv;
            if (dead[f] || L[f] > hi || H[f] < lo) continue;
            if (m >= qb.length) { const q = new Int32Array(qb.length * 2); q.set(qb); W.qb = qb = q; }
            qb[m++] = f;
          }
        }
      }
    }
    if (W.n > W.nPersist) {
      const xa = Math.min(ax, bx) - rad, xb = Math.max(ax, bx) + rad, ya = Math.min(ay, by) - rad, yb = Math.max(ay, by) + rad;
      for (let f = W.nPersist; f < W.n; f++) {
        if (dead[f] || L[f] > hi || H[f] < lo) continue;
        if (ignoreTransient && W.own[f] < 0) continue;
        if (W.x0[f] > xb || W.x1[f] < xa || W.y0[f] > yb || W.y1[f] < ya) continue;
        if (m >= qb.length) { const q = new Int32Array(qb.length * 2); q.set(qb); W.qb = qb = q; }
        qb[m++] = f;
      }
    }
    if (W.restrictedKeepouts) {
      let kept = 0;
      for (let i = 0; i < m; i++) {
        const f = qb[i];
        if (W.net[f] !== KEEPOUT || W.own[f] < 0 || globalThis.Waffle.keepoutBlocks(W.owners[W.own[f]].item, target)) qb[kept++] = f;
      }
      m = kept;
    }
    return m;
  }
  // Exact edge-to-centreline distance from segment a-b to feature f's copper.
  function fdist(W, f, ax, ay, bx, by) {
    if (W.kind[f] === 0) return Math.sqrt(segSeg2(ax, ay, bx, by, W.ax[f], W.ay[f], W.bx[f], W.by[f])) - W.r[f];
    const o = W.poff[f], m = W.plen[f], pv = W.pv;
    if (inConvex(pv, o, m, ax, ay) || inConvex(pv, o, m, bx, by)) return -W.r[f];
    let best = Infinity;
    for (let i = 0; i < m; i++) {
      const j = i + 1 === m ? 0 : i + 1;
      const d = segSeg2(ax, ay, bx, by, pv[o + 2 * i], pv[o + 2 * i + 1], pv[o + 2 * j], pv[o + 2 * j + 1]);
      if (d < best) { best = d; if (d === 0) break; }
    }
    return Math.sqrt(best) - W.r[f];
  }
  // True when a route of half width hw along pts would touch the copper (not just the clearance)
  // of feature f's owner. Hug mode uses it to tell a graze (the cursor only reaches into a
  // clearance) from a route that has to cross the obstacle to reach the cursor.
  function crossesCopper(W, f, pts, hw = 0) {
    const o = W.own[f], rec = o >= 0 ? W.owners[o] : null;
    const owned = rec && f >= rec.first && f < rec.first + rec.count;
    const lo = owned ? rec.first : f, hi = owned ? rec.first + rec.count : f + 1;
    for (let g = lo; g < hi; g++) {
      if (g !== f && (W.dead[g] || W.own[g] !== o)) continue;
      for (let i = 1; i < pts.length; i++) if (fdist(W, g, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= hw) return true;
    }
    return false;
  }

  // The via of owner o as it is at another place.
  const viaAt = (W, o, x, y) => ({...WafflePackedBoard.plain(W.owners[o].item), x, y});
  // ---------------------------------------------------------------- scene (transient edits)
  function createScene(W) {
    // gen changes with every edit, so a session can tell its cached preview still matches the scene.
    const S = {mods:new Map(), dyn:new Map(), marked:[], dirty:false, gen:0};
    S.reset = () => {
      if (!S.dirty) return;
      S.gen++;
      for (const f of S.marked) W.dead[f] &= 1;
      S.marked.length = 0; W.n = W.nPersist; S.mods.clear(); S.dyn.clear(); S.dirty = false;
    };
    const kill = f => { if (!(W.dead[f] & 2)) { W.dead[f] |= 2; S.marked.push(f); } };
    S.geometry = o => {
      if (S.mods.has(o)) return S.mods.get(o);
      const rec = W.owners[o], it = rec.item;
      if (rec.kind === "track") return {kind:"track", points:WaffleGeometryCurves.pathPoints(it,CHORD), width:it.width, layer:it.layer, net:rec.net};
      if (rec.kind === "via") return {kind:"via", x:it.x, y:it.y, diameter:finite(it.diameter) ? it.diameter : .6,
        lo:rec.viaSpan?.[0] ?? W.lo[rec.first], hi:rec.viaSpan?.[1] ?? W.hi[rec.first], net:rec.net, shoveRadius:rec.shoveRadius};
      return null;
    };
    // Replaces owner o's copper with new geometry (a track polyline or a via position).
    S.set = (o, g) => {
      S.dirty = true; S.gen++;
      const prior = S.dyn.get(o);
      if (prior) for (const f of prior) kill(f);
      else { const rec = W.owners[o]; for (let f = rec.first; f < rec.first + rec.count; f++) kill(f); }
      const first = W.n;
      if (g.kind === "track") {
        const li = layerIndex(g.layer), r = g.width / 2;
        for (let i = 1; i < g.points.length; i++) addCapsule(W, o, g.points[i - 1][0], g.points[i - 1][1], g.points[i][0], g.points[i][1], r, li, li, g.net);
      } else {
        // In another region of a rigid-flex board a via has the lands of that region.
        const lands = WaffleLayers.splitStack(W.board) ? viaCopper(W, viaAt(W, o, g.x, g.y), null, [g.lo, g.hi])?.lands ?? null : undefined;
        addViaAt(W, o, g.x, g.y, g.diameter, g.lo, g.hi, g.net, lands);
      }
      const ids = []; for (let f = first; f < W.n; f++) ids.push(f);
      S.dyn.set(o, ids); S.mods.set(o, g);
    };
    // The route itself, as an immovable obstacle for shoved copper.
    S.addLine = (pts, hw, lo, hi, net, own = -1) => {
      S.dirty = true; S.gen++;
      if (pts.length === 1) addCapsule(W, own, pts[0][0], pts[0][1], pts[0][0], pts[0][1], hw, lo, hi, net);
      for (let i = 1; i < pts.length; i++) addCapsule(W, own, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], hw, lo, hi, net);
    };
    return S;
  }

  // ---------------------------------------------------------------- routing context
  // Feature f is an area whose board region lacks the layer: it stops the centre line of a track, not its width.
  const inRegion = (W, f) => W.net[f] === KEEPOUT && W.owners[W.own[f]]?.kind === "region";
  // A context fixes the routed copper: layer, half width, net(s) and clearances. A path that carries several
  // tracks (a pair, a bus) has their outer centre lines `lane` from it.
  function makeContext(W, rules, o) {
    const ctx = {W, rules, layer:o.layer, li:layerIndex(o.layer), hw:o.hw, net:o.net, net2:o.net2 ?? -99, netName:o.netName || "", net2Name:o.net2Name,
      dirs:o.dirs || 8, base:o.base || "45", ignoreTransient:!!o.ignoreTransient, exempt:new Set(), endExempt:new Set(), hulls:new Map(), until:Infinity, checks:0, corridor:o.corridor || null, lane:o.lane || 0};
    const N = W.netNames.length, clr = new Float64Array(N + NET0);
    const pair = (other, layer) => {
      let v = rules.clearance(ctx.netName, other, layer);
      if (ctx.net2Name != null) v = Math.max(v, rules.clearance(ctx.net2Name, other, layer));
      return v;
    };
    let maxC = 0;
    const bound = rules.maxClearance ? rules.maxClearance() : undefined;
    if (finite(bound)) { clr.fill(NaN); maxC = bound; }   // resolved on first contact
    else for (let i = 0; i < N; i++) { clr[i + NET0] = pair(W.netNames[i], o.layer); if (clr[i + NET0] > maxC) maxC = clr[i + NET0]; }
    ctx.pair = pair;
    if (rules.physical) {
      ctx.subject = {kind:"track", ck:"track", net:ctx.netName, layer:o.layer, span:[ctx.li,ctx.li], width:o.hw * 2};
      if (ctx.net2Name != null) ctx.partner = {...ctx.subject, net:ctx.net2Name};
    }
    clr[NONET + NET0] = pair("", o.layer); clr[KEEPOUT + NET0] = 0; clr[HOLE + NET0] = clr[BORE + NET0] = clr[NONET + NET0];
    clr[OUTLINE + NET0] = rules.edgeClearance(ctx.netName);
    ctx.clr = clr; ctx.maxClr = Math.max(maxC, clr[NONET + NET0], clr[OUTLINE + NET0]);
    ctx.reach = ctx.hw + ctx.maxClr;
    return ctx;
  }
  function querySegment(ctx, ax, ay, bx, by) {
    if (!ctx.rules.spatial) return;
    const geometry = globalThis.WaffleRules.kit.feature({},[[ax,ay],[bx,by]],ctx.hw);
    Object.assign(ctx.subject,geometry);
    if (ctx.partner) Object.assign(ctx.partner,geometry);
  }
  function featureSubject(W, f, spatial) {
    const rec = W.owners[W.own[f]], item = rec?.item, hole = W.net[f] === HOLE || W.net[f] === BORE;
    const backdrill = W.net[f] === BORE && rec?.kind === "via";
    const s = item ? globalThis.WaffleRules.kit.copperSubject(item,rec.parent) :
      {kind:W.lo[f] === W.hi[f] ? "track" : "via", ck:W.lo[f] === W.hi[f] ? "track" : "via"};
    s.span = [W.lo[f],W.hi[f]]; s.net = backdrill ? "" : W.netName(hole ? rec?.net : W.net[f]);
    s.box = [W.x0[f],W.y0[f],W.x1[f],W.y1[f]];
    if (spatial) {
      const core = W.kind[f] === 0 ? [[W.ax[f],W.ay[f]],[W.bx[f],W.by[f]]] :
        Array.from({length:W.plen[f]},(_,i)=>[W.pv[W.poff[f]+2*i],W.pv[W.poff[f]+2*i+1]]);
      Object.assign(s,globalThis.WaffleRules.kit.feature({},core,W.r[f]));
    }
    if (hole) s.ck = "hole";
    return s;
  }
  // Whether copper keeps the gap of no-net copper from the hole of feature f where no rule names holes.
  const openHole = (W, f) => W.net[f] === BORE || W.net[f] === HOLE && W.owners[W.own[f]]?.kind === "hole";
  const required = (ctx, f) => {
    const W = ctx.W, n = W.net[f];
    if (n === KEEPOUT) {
      if (W.own[f] === WALL) return WALL_REQ;
      if (inRegion(W, f)) return ctx.lane + globalThis.WaffleRegionLimits.CLEAR + TOL;
      return ctx.hw + OFF;   // the rule check reports copper that touches it
    }
    if (n >= 0 && (n === ctx.net || n === ctx.net2)) return -1;
    let c = ctx.clr[n + NET0];
    if (ctx.subject && n !== KEEPOUT && n !== OUTLINE && !(c < 0)) {
      const other = featureSubject(W, f, ctx.rules.spatial);
      if (n === HOLE && other.net && (other.net === ctx.netName || other.net === ctx.net2Name)) return -1;
      const fallback = openHole(W, f) ? c : n === HOLE ? -Infinity : 0;
      const gap = ctx.rules.physical(ctx.subject,other) ?? fallback;
      const need = ctx.partner ? Math.max(gap, ctx.rules.physical(ctx.partner,other) ?? fallback) : gap;
      return ctx.hw + need;
    }
    if (c !== c) {
      if (n + NET0 >= ctx.clr.length) { const a = new Float64Array(W.netNames.length + NET0).fill(NaN); a.set(ctx.clr); ctx.clr = a; }
      c = ctx.clr[n + NET0] = ctx.pair(W.netNames[n], ctx.layer);
    }
    return ctx.hw + c;
  };
  // New copper stays this much farther from feature f: from an arc, as much as its chords can be inside it.
  const arcMargin = (W, f) => W.owners[W.own[f]]?.item?.arc ? CHORD : 0;
  // In a shove, copper already moved (sc.mods) is held as the points it was given, no longer as its arc.
  const shoveMargin = (W, sc, f) => sc.mods.has(W.own[f]) ? 0 : arcMargin(W, f);
  // First colliding feature on segment a-b (exact), or -1. Exempt features are skipped unless `all`.
  function segmentHit(ctx, ax, ay, bx, by, all) {
    const W = ctx.W, skipTrans = !!ctx.ignoreTransient, m = candidates(W, ax, ay, bx, by, ctx.reach, ctx.li, ctx.li, "track", skipTrans), qb = W.qb;
    ctx.checks++; querySegment(ctx, ax, ay, bx, by);
    let best = -1, bestT = Infinity;
    const xa = Math.min(ax, bx), xb = Math.max(ax, bx), ya = Math.min(ay, by), yb = Math.max(ay, by);
    for (let i = 0; i < m; i++) {
      const f = qb[i];
      if (skipTrans && W.own[f] < 0) continue;
      const req = required(ctx, f);
      if (req < 0) continue;
      if (W.x0[f] - req > xb || W.x1[f] + req < xa || W.y0[f] - req > yb || W.y1[f] + req < ya) continue;
      if (!all && (ctx.exempt.size || ctx.endExempt.size) && (ctx.exempt.has(f) || ctx.endExempt.has(f))) continue;
      const gap = fdist(W, f, ax, ay, bx, by) - req + TOL;
      if (gap >= CHORD || gap >= 0 && gap >= arcMargin(W, f)) continue;
      // Earliest contact along the segment, measured at the closest approach to its start.
      const t = fdist(W, f, ax, ay, ax, ay);
      if (t < bestT) { bestT = t; best = f; }
    }
    return best;
  }
  function pathHit(ctx, pts, all, from = 0) {
    for (let i = from + 1; i < pts.length; i++) {
      const f = segmentHit(ctx, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], all);
      if (f >= 0) return {seg:i - 1, f};
    }
    return null;
  }
  const pathClear = (ctx, pts) => !pathHit(ctx, pts, false);
  // k-DOP hull of feature f inflated by its clearance + our half width (+PAD).
  function hullOf(W, f, inflate, K) {
    const D = DIRS[K], h = new Float64Array(K);
    for (let k = 0; k < K; k++) {
      const c = D.c[k], s = D.s[k];
      let m;
      if (W.kind[f] === 0) m = Math.max(W.ax[f] * c + W.ay[f] * s, W.bx[f] * c + W.by[f] * s);
      else { m = -Infinity; for (let i = 0, o = W.poff[f]; i < W.plen[f]; i++) { const v = W.pv[o + 2 * i] * c + W.pv[o + 2 * i + 1] * s; if (v > m) m = v; } }
      h[k] = m + W.r[f] + inflate;
    }
    return hullFromSupports(h, K);
  }
  function hullFromSupports(h, K) {
    const D = DIRS[K], v = [];
    for (let k = 0; k < K; k++) {
      const j = (k + 1) % K, c1 = D.c[k], s1 = D.s[k], c2 = D.c[j], s2 = D.s[j], det = c1 * s2 - s1 * c2;
      const x = (h[k] * s2 - s1 * h[j]) / det, y = (c1 * h[j] - h[k] * c2) / det;
      const last = v[v.length - 1];
      if (!last || Math.abs(last[0] - x) > 1e-9 || Math.abs(last[1] - y) > 1e-9) v.push([x, y]);
    }
    if (v.length > 1 && Math.abs(v[0][0] - v[v.length - 1][0]) < 1e-9 && Math.abs(v[0][1] - v[v.length - 1][1]) < 1e-9) v.pop();
    // Axis-aligned box (the supports along ±x and ±y) for quick rejects.
    return {v, h, K, x0:-h[K / 2] - 1e-9, x1:h[0] + 1e-9, y0:-h[3 * K / 4] - 1e-9, y1:h[K / 4] + 1e-9};
  }
  function capsuleHull(ax, ay, bx, by, inflate, K) {
    const D = DIRS[K], h = new Float64Array(K);
    for (let k = 0; k < K; k++) h[k] = Math.max(ax * D.c[k] + ay * D.s[k], bx * D.c[k] + by * D.s[k]) + inflate;
    return hullFromSupports(h, K);
  }
  function ctxHull(ctx, f) {
    let H = !ctx.rules.spatial && f < ctx.W.nPersist ? ctx.hulls.get(f) : null;
    if (H) return H;
    H = hullOf(ctx.W, f, required(ctx, f) + PAD + arcMargin(ctx.W, f), ctx.dirs);
    if (!ctx.rules.spatial && f < ctx.W.nPersist) ctx.hulls.set(f, H);
    return H;
  }
  function hullInside(H, p) {
    const D = DIRS[H.K];
    for (let k = 0; k < H.K; k++) if (p[0] * D.c[k] + p[1] * D.s[k] >= H.h[k] - 1e-9) return false;
    return true;
  }
  // Projects a point strictly inside convex hull H onto just outside its nearest boundary edge.
  function projectOutsideHull(H, p) {
    const V = H.v, m = V.length;
    if (m < 2) return null;
    let bestD2 = Infinity, bestX = p[0], bestY = p[1], nx = 0, ny = 0;
    for (let e = 0; e < m; e++) {
      const a = V[e], b = V[(e + 1) % m], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
      let t = l2 > 1e-18 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0;
      t = Math.max(0, Math.min(1, t));
      const cx = a[0] + dx * t, cy = a[1] + dy * t, d2 = (cx - p[0]) ** 2 + (cy - p[1]) ** 2;
      if (d2 < bestD2) {
        bestD2 = d2; bestX = cx; bestY = cy;
        const l = Math.sqrt(l2) || 1;
        nx = dy / l; ny = -dx / l;
      }
    }
    const ox = bestX - p[0], oy = bestY - p[1], ol = Math.hypot(ox, oy);
    if (ol > 1e-9) return [bestX + ox / ol * 1e-4, bestY + oy / ol * 1e-4];
    return [bestX + nx * 1e-4, bestY + ny * 1e-4];
  }
  // First entry into / last exit from the hull boundary along the path.
  function crossings(pts, H) {
    const V = H.v, m = V.length;
    let first = null, last = null;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i], rx = b[0] - a[0], ry = b[1] - a[1];
      if ((a[0] < H.x0 && b[0] < H.x0) || (a[0] > H.x1 && b[0] > H.x1) || (a[1] < H.y0 && b[1] < H.y0) || (a[1] > H.y1 && b[1] > H.y1)) continue;
      for (let e = 0; e < m; e++) {
        const p = V[e], q = V[(e + 1) % m], sx = q[0] - p[0], sy = q[1] - p[1];
        const den = rx * sy - ry * sx; if (Math.abs(den) < 1e-14) continue;
        const wx = p[0] - a[0], wy = p[1] - a[1], t = (wx * sy - wy * sx) / den, u = (wx * ry - wy * rx) / den;
        if (t < -1e-12 || t > 1 + 1e-12 || u < -1e-12 || u > 1 + 1e-12) continue;
        const pos = i - 1 + Math.min(1, Math.max(0, t)), pt = [a[0] + rx * t, a[1] + ry * t];
        if (!first || pos < first.pos) first = {pos, seg:i - 1, edge:e, u, pt};
        if (!last || pos > last.pos) last = {pos, seg:i - 1, edge:e, u, pt};
      }
    }
    return first && last && last.pos > first.pos ? {first, last} : null;
  }
  function boundary(H, X, dir) {
    const V = H.v, m = V.length, ea = X.first.edge, eb = X.last.edge, out = [X.first.pt];
    if (dir > 0) {
      if (!(ea === eb && X.last.u >= X.first.u)) { let k = (ea + 1) % m; out.push(V[k]); let g = 0; while (k !== eb && g++ < m) { k = (k + 1) % m; out.push(V[k]); } }
    } else {
      if (!(ea === eb && X.last.u <= X.first.u)) { let k = ea; out.push(V[k]); const stop = (eb + 1) % m; let g = 0; while (k !== stop && g++ < m) { k = (k - 1 + m) % m; out.push(V[k]); } }
    }
    out.push(X.last.pt);
    return out;
  }
  function cutAt(pts, X) { return simplify([...pts.slice(0, X.first.seg + 1), X.first.pt]); }
  // Largest prefix of the path free of violations (bisection on the first colliding segment).
  function truncate(ctx, pts, all) {
    const hit = pathHit(ctx, pts, all);
    if (!hit) return {path:pts, clipped:false};
    const a = pts[hit.seg], b = pts[hit.seg + 1];
    let lo = 0, hi = 1;
    if (segmentHit(ctx, a[0], a[1], a[0], a[1], all) >= 0) return {path:simplify(pts.slice(0, hit.seg + 1)), clipped:true};
    for (let i = 0; i < 24; i++) {
      const t = (lo + hi) / 2, x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
      if (segmentHit(ctx, a[0], a[1], x, y, all) >= 0) hi = t; else lo = t;
    }
    const p = [a[0] + (b[0] - a[0]) * lo, a[1] + (b[1] - a[1]) * lo];
    return {path:simplify([...pts.slice(0, hit.seg + 1), p]), clipped:true};
  }

  // ---------------------------------------------------------------- walkaround
  // A provider supplies collisions and hulls: the board (scene) or a list of pusher segments.
  function sceneProvider(ctx) {
    return {
      seg: 0,
      first(pts, from = 0) { const h = pathHit(ctx, pts, false, from); if (!h) return -1; this.seg = h.seg; return h.f; },
      hull: f => ctxHull(ctx, f),
      // A region's area is never let through: a path may start or end on its edge, not cross it.
      onStart: f => { if (inRegion(ctx.W, f)) return false; ctx.exempt.add(f); return true; },
      onEnd: (f, p) => {
        if (inRegion(ctx.W, f)) return false;
        // The cursor may sit inside a conservative hull but still be legal (fine-pitch pads).
        if (fdist(ctx.W, f, p[0], p[1], p[0], p[1]) >= required(ctx, f) - TOL) { ctx.endExempt.add(f); return true; }
        return false;
      },
      until: () => ctx.until
    };
  }
  // Two k-DOPs over the same directions overlap when their extents overlap on every axis.
  function hullsOverlap(P, Q) {
    if (!P || !Q || P.K !== Q.K) return false;
    const K = P.K, half = K / 2;
    for (let k = 0; k < half; k++) if (P.h[k] < -Q.h[k + half] || Q.h[k] < -P.h[k + half]) return false;
    return true;
  }
  // Policy 0 turns the shorter way round each hull, 1 always +1, 2 always -1. The result carries
  // `turns` (bit 1: turned +1, bit 2: turned -1); see `repeatsWalk`.
  function walk(prov, path, policy, maxIter) {
    let pts = simplify(path), blocked = -1, prevH = null, prevDir = 0, from = 0, turns = 0;
    for (let iter = 0; iter < maxIter; iter++) {
      if (clock() > prov.until()) return {path:pts, ok:false, timeout:true, turns};
      // Segments before the last hit that the detour left untouched are still clear.
      const f = prov.first(pts, from);
      if (f === -2) return {path:pts, ok:false, timeout:true, turns};
      if (f < 0) return {path:pts, ok:true, turns};
      const H = prov.hull(f);
      if (hullInside(H, pts[0])) { if (prov.onStart(f)) continue; return {path:pts, ok:false, blocked:f, turns}; }
      const end = pts[pts.length - 1];
      if (hullInside(H, end)) {
        if (prov.onEnd(f, end)) continue;
        const X = crossings(pts, H);
        return {path:X ? cutAt(pts, X) : pts, ok:false, blocked:f, endInside:true, turns};
      }
      const X = crossings(pts, H);
      if (!X) { if (prov.onEnd(f, end)) continue; return {path:pts, ok:false, blocked:f, turns}; }
      const a = boundary(H, X, 1), b = boundary(H, X, -1);
      // Within a cluster of overlapping hulls keep turning the same way, so the
      // walk follows the cluster's outline instead of oscillating between members.
      let dir = policy === 1 ? 1 : policy === 2 ? -1 : prevDir && hullsOverlap(prevH, H) ? prevDir : pathLength(a) <= pathLength(b) ? 1 : -1;
      const choice = dir > 0 ? a : b;
      prevH = H; prevDir = dir; turns |= dir > 0 ? 1 : 2;
      const old = pts, hitSeg = prov.seg;
      pts = simplify([...pts.slice(0, X.first.seg + 1), ...choice, ...pts.slice(X.last.seg + 1)]);
      let k = 0, m = 0; while (k < pts.length && k < old.length && pts[k] === old[k]) k++;
      while (m < pts.length - k && m < old.length && pts[pts.length - 1 - m] === old[old.length - 1 - m]) m++;
      if (iter === 0 || crossesNew(pts, Math.max(0, k - 1), pts.length - m)) pts = unloop(pts);
      let k2 = 0; while (k2 < pts.length && k2 < old.length && pts[k2] === old[k2]) k2++;
      from = Math.max(0, Math.min(hitSeg, k2 - 2));
      blocked = f;
    }
    return {path:pts, ok:false, blocked, turns};
  }
  // A walk is a function of its start path, the exemptions and its turn at each hull, so a
  // fixed-turn policy repeats an earlier walk from the same state that never turned against it.
  const repeatsWalk = (earlier, policy) => earlier.policy === policy || policy > 0 && !(earlier.turns & (policy === 1 ? 2 : 1));
  // Shortcut pairs of vertices with corner-style connectors while the result stays clear.
  function optimize(ctx, pts, base, budget = 80, bend = false, slide = Infinity, keeps = null) {
    return shortcut(pts, base, budget, ctx.until, v => pathClear(ctx, v), slide, bend, keeps);
  }
  // `slide` bounds the area a shortcut may sweep (Infinity: any). keeps(next, was, v), when given, has the last word on
  // the path `next`, whose stretch `was` became v; without v, `next` is `was` with copper taken away (keeper()).
  function shortcut(pts, base, budget, until, clear, slide = Infinity, bend = false, keeps = null) {
    const drawn = simplify(pts);
    pts = unloop(drawn);
    if (keeps && pts.length !== drawn.length && !keeps(pts, drawn)) pts = drawn;
    let tries = 0, changed = true, pass = 0;
    while (changed && pass++ < 6) {
      changed = false;
      // Two parallel runs separated by a step can both be pinned against copper.
      // Slide their common diagonal between them and intersect the neighbouring
      // legs. This gives a three-segment connector even when neither elbow fits.
      if (base === "45") for (let k = 0; k + 3 < pts.length && !changed; k++) {
        const a = pts[k], b = pts[k + 1], c = pts[k + 2], d = pts[k + 3];
        const dx = b[0] - a[0], dy = b[1] - a[1], ex = d[0] - c[0], ey = d[1] - c[1];
        if (dx * ex + dy * ey <= 0 || Math.abs(dx * ey - dy * ex) > 1e-8 * dist(a, b) * dist(c, d)) continue;
        const axis = Math.max(Math.abs(dx), Math.abs(dy)), ux = dx / axis, uy = dy / axis;
        const height = p => ux * (p[1] - a[1]) - uy * (p[0] - a[0]);
        const offset = height(c);
        if (Math.abs(offset) < 1e-8) continue;
        const i = Math.max(0, k - 1), j = Math.min(pts.length - 1, k + 4);
        if (j - i < 4) continue;
        const left = pts[i], right = pts[j];
        // Intersect a forward ray from the fixed end with the chosen parallel.
        const meet = (p, q, h) => {
          if (p === q) return p;
          const hp = height(p), dh = height(q) - hp;
          if (Math.abs(dh) < 1e-9) return null;
          const t = (h - hp) / dh;
          return t < 0 ? null : [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])];
        };
        const levels = left === a ? [0] : right === d ? [1] : [0, 1, .5, .25, .75];
        const orig = pathLength(pts.slice(i, j + 1));
        for (const level of levels) {
          const h = offset * level, p = meet(left, a, h), q = meet(right, d, h);
          if (!p || !q || (q[0] - p[0]) * ux + (q[1] - p[1]) * uy <= 0) continue;
          const v = simplify([left, p, q, right]);
          if (pathLength(v) > orig + 1e-9 || (slide < Infinity && sweptArea(pts, i, j, v) > slide)) continue;
          if (++tries > budget || clock() > until) return pts;
          if (!clear(v)) continue;
          const next = [...pts.slice(0, i), ...v, ...pts.slice(j + 1)];
          if (crossesNew(next, i, i + v.length - 1) || keeps && !keeps(simplify(next), pts.slice(i, j + 1), v)) continue;
          pts = simplify(next); changed = true; break;
        }
      }
      for (let i = 0; i < pts.length - 2 && !changed; i++) {
        for (let j = Math.min(pts.length - 1, i + 12); j >= i + 2 && !changed; j--) {
          let orig = 0; for (let k = i + 1; k <= j; k++) orig += dist(pts[k - 1], pts[k]);
          const variants = base === "any" ? [connector(pts[i], pts[j], base, false)] : [connector(pts[i], pts[j], base, bend), connector(pts[i], pts[j], base, !bend)];
          for (const v of variants) {
            const len = pathLength(v);
            if (len > orig + 1e-9 || (len > orig - 1e-9 && v.length - 1 >= j - i)) continue;
            if (slide < Infinity && sweptArea(pts, i, j, v) > slide) continue;
            if (++tries > budget || clock() > until) return pts;
            if (!clear(v)) continue;
            const next = simplify([...pts.slice(0, i), ...v, ...pts.slice(j + 1)]);
            if (keeps && !keeps(next, pts.slice(i, j + 1), v)) continue;
            pts = next; changed = true; break;
          }
        }
      }
    }
    return pts;
  }
  // Area between pts[i..j] and the replacement v (same end points).
  function sweptArea(pts, i, j, v) {
    let a = 0;
    const ring = [...pts.slice(i, j + 1), ...v.slice(1, -1).reverse()];
    for (let k = 0; k < ring.length; k++) { const p = ring[k], q = ring[(k + 1) % ring.length]; a += p[0] * q[1] - q[0] * p[1]; }
    return Math.abs(a) / 2;
  }
  // Full walkaround from a to b: three hull-walking policies, then smoothing.
  function walkaround(ctx, a, b, bend, opt = {}) {
    ctx.endExempt.clear();
    const base = ctx.base, initial = opt.path || connector(a, b, base, bend);
    if (!insideArea(ctx, b[0], b[1])) {
      const t = truncate(ctx, initial, false);
      return {path:t.path, ok:false, status:"blocked"};
    }
    const prov = sceneProvider(ctx), iters = opt.iterations || 48, t0 = clock(), spare = (ctx.until - t0) * 0.3;
    let best = null, bestLen = Infinity, sticky = null, stickyLen = Infinity;
    // Hull walking is greedy and direction dependent: try each turning policy,
    // forwards and (while the budget allows) backwards from the cursor, keep the shortest.
    // opt.side (the side the previous head took) is kept unless the other way is
    // shorter by more than opt.slack: the head no longer flips with hand jitter.
    const tries = [[0, false, bend]];
    if (opt.tryAlt && !opt.lockBend && base !== "any" && !opt._clamped) tries.push([0, false, !bend]);
    tries.push([1, false, bend], [2, false, bend], [0, true, bend], [1, true, bend], [2, true, bend]);
    const optBudget = Math.min(opt.budget || 80, 32);
    const seen = opt.side ? new Set() : null, walked = [];
    for (const [policy, reverse, bnd] of tries) {
      if (best && clock() > ctx.until) break;
      if (best && best.ok && clock() - t0 > spare) break;
      const start = reverse ? (opt.path ? opt.path.slice().reverse() : connector(b, a, base, !bnd)) : bnd === bend ? initial : connector(a, b, base, bnd);
      // Exemptions only grow, so equal sizes mean equal sets; a reversed start begins at the other end.
      const state = ctx.exempt.size + "," + ctx.endExempt.size + ":" + start.join(";");
      if (walked.some(w => w.state === state && repeatsWalk(w, policy))) continue;
      let r;
      if (reverse) {
        const saved = new Set(ctx.exempt), savedEnd = new Set(ctx.endExempt);
        // Swap the roles of the start and end exemptions for the reversed walk.
        ctx.exempt = savedEnd; ctx.endExempt = saved;
        r = walk(prov, start, policy, iters);
        for (const f of ctx.exempt) savedEnd.add(f); for (const f of ctx.endExempt) saved.add(f);
        ctx.exempt = saved; ctx.endExempt = savedEnd;
        if (r.ok) r.path = r.path.slice().reverse();
      } else r = walk(prov, start, policy, iters);
      walked.push({state, policy, turns:r.turns});
      if (r.ok && opt.side) {
        const key = r.path.map(q => q[0].toFixed(4) + "," + q[1].toFixed(4)).join(";");
        if (seen.has(key)) continue;
        seen.add(key);
        r.path = optimize(ctx, r.path, base, optBudget, bnd, opt.slide);
        r.preOpt = true;
      }
      const len = r.ok ? pathLength(r.path) : Infinity;
      if (!best || (r.ok && (!best.ok || len < bestLen))) { best = r; bestLen = len; }
      if (r.ok && opt.side && len < stickyLen && sideOf(r.path) === opt.side) { sticky = r; stickyLen = len; }
      if (r.timeout || r.endInside) break;
    }
    if (sticky && stickyLen <= bestLen + (opt.slack || 0)) best = sticky;
    let path = best.path, ok = best.ok;
    if (opt.clamp && !ok && best.endInside && !opt._clamped && best.blocked >= 0 && clock() < ctx.until) {
      const q = projectOutsideHull(ctxHull(ctx, best.blocked), b);
      if (q && insideArea(ctx, q[0], q[1])) {
        const cl = walkaround(ctx, a, q, bend, {...opt, path:opt.path?.length > 1 ? simplify([...opt.path.slice(0, -1), ...connector(opt.path[opt.path.length - 2], q, base, bend).slice(1)]) : undefined, _clamped:true, iterations:Math.min(iters, 24), budget:Math.min(opt.budget || 80, 32)});
        if (cl.path.length > 1 && cl.status !== "violation") {
          const trunc = truncate(ctx, path, false).path;
          if (cl.ok || dist(cl.path[cl.path.length - 1], b) < dist(trunc[trunc.length - 1], b) - 1e-4) {
            return {path:cl.path, ok:false, status:"blocked", side:cl.side || sideOf(cl.path), clamped:true, clampDist:dist(q, b), blocked:best.blocked};
          }
        }
      }
    }
    if (ok) { if (!best.preOpt) path = optimize(ctx, path, base, opt.budget, bend, opt.slide); }
    else {
      // A head that stops short is tidied too (its clear prefix), not left with hull-corner steps.
      const t = truncate(ctx, path, false);
      path = t.path.length > 2 ? optimize(ctx, t.path, base, opt.budget, bend, opt.slide) : t.path;
    }
    // Exempt features (start / end inside a conservative hull) must still clear exactly.
    let status = ok ? "ok" : "blocked";
    const hit = (ctx.exempt.size || ctx.endExempt.size) ? pathHit(ctx, path, true) : null;
    if (hit) {
      // Leaving a too-tight start cannot be fixed by walking: report it. Otherwise stop short.
      if (hit.seg === 0 && ctx.exempt.has(hit.f)) status = "violation";
      else { path = truncate(ctx, path, true).path; status = "blocked"; ok = false; }
    }
    return {path, ok:ok && status === "ok", status, side:ok ? sideOf(path) : 0, blocked:best.blocked ?? -1, endInside:!!best.endInside};
  }
  // Which side of its chord a path bends to: the sign of the area between them (0: straight).
  function sideOf(pts) {
    const o = pts[0], L = dist(o, pts[pts.length - 1]);
    let a = 0;
    for (let i = 1; i < pts.length; i++) a += (pts[i - 1][0] - o[0]) * (pts[i][1] - o[1]) - (pts[i][0] - o[0]) * (pts[i - 1][1] - o[1]);
    return Math.abs(a) <= 1e-3 * Math.max(L, 1e-3) ? 0 : Math.sign(a);
  }

  // ---------------------------------------------------------------- push and shove
  function segmentProvider(lines, hw, net, clrOf, K, until) {
    // Obstacles: capsules of the pusher lines, inflated by the shoved copper's clearance + half width.
    const segs = [];
    for (const L of lines) {
      const inf = L.hw + Math.max(clrOf(L.net, net), L.net2 >= 0 ? clrOf(L.net2, net) : 0) + hw;
      const p = L.pts;
      if (p.length === 1) segs.push([p[0][0], p[0][1], p[0][0], p[0][1], inf]);
      for (let i = 1; i < p.length; i++) segs.push([p[i - 1][0], p[i - 1][1], p[i][0], p[i][1], inf]);
    }
    // Inflated boxes reject most segment pairs before the exact distance.
    const box = new Float64Array(segs.length * 4);
    segs.forEach((g, s) => { box[4 * s] = Math.min(g[0], g[2]) - g[4]; box[4 * s + 1] = Math.min(g[1], g[3]) - g[4]; box[4 * s + 2] = Math.max(g[0], g[2]) + g[4]; box[4 * s + 3] = Math.max(g[1], g[3]) + g[4]; });
    const hulls = new Map();
    return {
      segs,
      seg: 0,
      // -1: no pusher in the way; -2: out of work before the scan ended (the walk then times out).
      first(pts, from = 0) {
        for (let i = from + 1; i < pts.length; i++) {
          work += segs.length * SHOVE_WORK.box;
          if (clock() > until) return -2;
          const a = pts[i - 1], b = pts[i], xa = Math.min(a[0], b[0]), xb = Math.max(a[0], b[0]), ya = Math.min(a[1], b[1]), yb = Math.max(a[1], b[1]);
          let best = -1, bestD = Infinity;
          for (let s = 0; s < segs.length; s++) {
            if (box[4 * s] > xb || box[4 * s + 2] < xa || box[4 * s + 1] > yb || box[4 * s + 3] < ya) continue;
            work += SHOVE_WORK.exact;
            const g = segs[s];
            if (Math.sqrt(segSeg2(a[0], a[1], b[0], b[1], g[0], g[1], g[2], g[3])) >= g[4] - TOL) continue;
            const d = Math.sqrt(pt2(a[0], a[1], g[0], g[1], g[2], g[3]));
            if (d < bestD) { bestD = d; best = s; }
          }
          if (best >= 0) { this.seg = i - 1; return best; }
        }
        return -1;
      },
      hull: s => { work += SHOVE_WORK.step; let H = hulls.get(s); if (!H) { const g = segs[s]; H = capsuleHull(g[0], g[1], g[2], g[3], g[4] + PAD, K); hulls.set(s, H); } return H; },
      onStart: () => false, onEnd: () => false, until: () => until
    };
  }
  // True when p lies inside the region swept between polyline a and polyline b (same end points).
  function sweptContains(a, b, p) {
    const na = a.length, n = na + b.length, at = i => i < na ? a[i] : b[n - 1 - i];
    let inside = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const u = at(i), v = at(j);
      if ((u[1] > p[1]) !== (v[1] > p[1]) && p[0] < (v[0] - u[0]) * (p[1] - u[1]) / (v[1] - u[1]) + u[0]) inside = !inside;
    }
    return inside;
  }
  // Walks a shoved line around the pushers (the shorter way per hull, else both fixed senses);
  // keeps the shorter result whose swept region holds none of the pins.
  function shoveLine(prov, pts0, pins) {
    const src = pts0.map(q => [q[0], q[1]]);
    let best = null, bestLen = Infinity, timeout = false;
    // The shorter-boundary walk is usually right; both fixed senses only when it is not.
    const walked = [];
    for (const policy of [0, 1, 2]) {
      if (policy === 1 && best) break;
      if (walked.some(w => repeatsWalk(w, policy))) continue;
      const r = walk(prov, src, policy, 64);
      walked.push({policy, turns:r.turns});
      if (r.timeout) { timeout = true; break; }
      if (!r.ok) continue;
      const path = simplify(r.path);
      let bad = false;
      for (const p of pins) if (sweptContains(pts0, path, p)) { bad = true; break; }
      if (bad) continue;
      const len = pathLength(path);
      if (len < bestLen - 1e-9) { best = path; bestLen = len; }
    }
    return best ? {ok:true, path:best} : {ok:false, timeout};
  }
  // Shortcuts a shoved line with 45° (or the line's own angle) connectors: removes the steps the
  // hull corners leave. A shortcut must clear the pushers, fixed copper and copper already shoved
  // (untouched movable copper is shoved next, as the walked line would have done).
  function tidyShoved(W, sc, pts, hw, net, li, self, prov, clrOf, maxClr, until, locked) {
    if (pts.length < 4) return pts;
    const reach = hw + maxClr + 0.05;
    const clear = v => {
      if (prov.first(v) !== -1) return false;
      for (let i = 1; i < v.length; i++) {
        const a = v[i - 1], b = v[i], m = candidates(W, a[0], a[1], b[0], b[1], reach, li, li), qb = W.qb;
        for (let j = 0; j < m; j++) {
          const f = qb[j], o = W.own[f], n = W.net[f];
          if (o === self || n >= 0 && n === net || o === WALL) continue;
          if (n === HOLE && o >= 0 && W.owners[o] && W.owners[o].net >= 0 && W.owners[o].net === net) continue;
          if (o >= 0) { const rec = W.owners[o]; if (rec.movable && !sc.mods.has(o) && !locked?.has(rec.id)) continue; }
          if (fdist(W, f, a[0], a[1], b[0], b[1]) < (inRegion(W, f) ? globalThis.WaffleRegionLimits.CLEAR : hw + clrOf(net, n) + shoveMargin(W, sc, f) - TOL)) return false;
        }
      }
      return true;
    };
    // Small shortcuts only: they remove hull-corner steps but never slide a jog along the line or
    // pull a flank away from the pusher it hugs.
    return shortcut(pts, isOctilinear(pts, 1e-6) ? "45" : "any", 60, until, clear, (2 * hw + maxClr) * (2 * hw + maxClr) * 0.5);
  }
  // Differential pairs on the world's board, by net id (WaffleDiffPair, when loaded): net -> partner.
  function pairsOf(W, o) {
    const dpO = diffPairOpts(o);
    const kp = dpO?.project ?? null, kr = dpO?.rules ?? null;
    if (W.pairs !== undefined && W.pairsKey?.project === kp && W.pairsKey?.rules === kr) return W.pairs;
    let m = null;
    try {
      for (const p of globalThis.WaffleDiffPair?.pairs?.(W.board || {items:[]}, dpO) || []) {
        const a = W.netIds.get(p.positive), b = W.netIds.get(p.negative);
        if (a === undefined || b === undefined) continue;
        m ||= new Map();
        m.set(a, {partner:b, P:p.positive, N:p.negative, name:p.name}); m.set(b, {partner:a, P:p.positive, N:p.negative, name:p.name});
      }
    } catch { m = null; }
    W.pairsKey = {project:kp, rules:kr};
    return W.pairs = m;
  }
  // Ids among `ids` of tracks on a differential pair's nets (WaffleDiffPair, when loaded), which the
  // pair commands retrace and gloss.
  function pairTracks(board, ids, opts) {
    let nets;
    try { nets = new Set((globalThis.WaffleDiffPair?.pairs?.(board, opts) || []).flatMap(p => [p.positive, p.negative])); } catch { return []; }
    const want = new Set(ids || []);
    return board.items.filter(i => i.kind === "track" && want.has(i.id) && i.net && nets.has(i.net)).map(i => i.id);
  }
  // Shoves other-net tracks and vias out of the way of `heads`. Mutates the scene.
  function shove(_unused, ctx, heads, budget) {
    const W = ctx.W, sc = W.scene, rules = ctx.rules, until = Math.min(ctx.until, clock() + budget.ms);
    const ctxLayer = ctx.layer, ctxLayerMap = new Map(), pairCache = new Map([[ctxLayer, ctxLayerMap]]);
    const clrOf = (a, b, layer = ctxLayer) => {
      if (a === b && a >= 0) return 0;
      let layerMap = layer === ctxLayer ? ctxLayerMap : pairCache.get(layer);
      if (!layerMap) pairCache.set(layer, layerMap = new Map());
      const k = a < 1048576 && b < 1048576 ? (a + NET0) * 1048576 + (b + NET0) : a + "," + b;
      let v = layerMap.get(k);
      if (v === undefined) {
        if (a === OUTLINE || b === OUTLINE) v = rules.edgeClearance(W.netName(a === OUTLINE ? b : a));
        else if (a === KEEPOUT || b === KEEPOUT) v = 0;
        else {
          v = rules.clearance(W.netName(a), W.netName(b), layer);
          // The two traces of a differential pair keep at least their gap when shoved apart or together.
          const q = a >= 0 && b >= 0 ? pairsOf(W, rules.dpOpts)?.get(a) : null;
          if (q && q.partner === b) { try { const g = rules.diffPair(q.P, q.N, q.name, layer).gap; if (g > v) v = g; } catch { /* clearance only */ } }
        }
        layerMap.set(k, v);
      }
      return v;
    };
    for (const h of heads) sc.addLine(h.pts, h.hw, h.lo, h.hi, h.net);
    const queue = heads.map(h => ({...h, owner:-1, rank:-Infinity}));
    let shoves = 0;
    const fail = (why, o) => ({ok:false, why, owner:o});
    const attached = new Map();
    // Rank: how close an owner's original copper is to the route. Shoves only go outward: copper
    // never pushes copper that started nearer the route (that copper pushes it instead), so
    // a bus keeps its order and nests around the route rather than piling up.
    // Copper the route crosses wraps around its tip: the crossing farthest from the tip is innermost.
    const ranks = new Map(), pending = new Map(), origLen = new Map(), tipLine = heads[0].pts, tipLen = pathLength(tipLine);
    const noteOrig = (o, g) => { if (!origLen.has(o)) origLen.set(o, g.kind === "track" ? pathLength(g.points) : null); };
    const rankOf = o => {
      let v = ranks.get(o);
      if (v === undefined) {
        v = Infinity;
        const rec = W.owners[o];
        for (let f = rec.first; f < rec.first + rec.count; f++) for (const h of heads) {
          const p = h.pts;
          work += Math.max(1, p.length - 1) * SHOVE_WORK.exact;
          let along = 0;
          for (let i = p.length === 1 ? 0 : 1; i < p.length; i++) {
            const a = p[i === 0 ? 0 : i - 1], b = p[i], L = dist(a, b);
            let d = fdist(W, f, a[0], a[1], b[0], b[1]) - h.hw;
            if (W.kind[f] === 0 && L > 0 && segSeg2(a[0], a[1], b[0], b[1], W.ax[f], W.ay[f], W.bx[f], W.by[f]) === 0) {
              const rx = b[0] - a[0], ry = b[1] - a[1], sx = W.bx[f] - W.ax[f], sy = W.by[f] - W.ay[f], den = rx * sy - ry * sx;
              const t = Math.abs(den) > 1e-14 ? Math.max(0, Math.min(1, ((W.ax[f] - a[0]) * sy - (W.ay[f] - a[1]) * sx) / den)) : 0.5;
              d = -1e6 - (p === tipLine ? tipLen - along - t * L : tipLen + 1);
            }
            if (d < v) v = d;
            along += L;
          }
        }
        ranks.set(o, v);
      }
      return v;
    };
    const enqueue = item => { item.rank = rankOf(item.owner); pending.set(item.owner, item); queue.push(item); };
    const later = [];
    for (let qi = 0; ; qi++) {
      if (qi === queue.length) { if (!later.length) break; queue.push(...later); later.length = 0; }
      const P = queue[qi];
      // Copper shoved again since this entry was queued pushes from its newer entry.
      if (P.owner >= 0 && (sc.mods.get(P.owner) || null) !== P.g) continue;
      if (P.owner >= 0 && pending.get(P.owner) === P) pending.delete(P.owner);
      // Distinct colliding owners of this pusher.
      if (++W.ostampV >= 0xfffffff0) { W.ostamp.fill(0); W.ostampV = 1; }
      if (W.ostamp.length < W.owners.length) W.ostamp = new Uint32Array(W.owners.length * 2);
      const hitOwners = [];
      const reach = P.hw + ctx.maxClr + 0.5;
      const pSingle = P.lo === P.hi, pLayer = pSingle ? layerName(P.lo) : null;
      const pBores = P.owner >= 0 && W.owners[P.owner]?.kind === "via" ? WaffleResolvedLand.bores(W.owners[P.owner].item, null, W.contactCopper) : null;
      for (let i = P.pts.length === 1 ? 0 : 1; i < P.pts.length; i++) {
        const a = P.pts[i === 0 ? 0 : i - 1], b = P.pts[i];
        const m = candidates(W, a[0], a[1], b[0], b[1], reach, P.lo, P.hi, P.pts.length === 1 ? "via" : "track"), qb = W.qb;
        for (let j = 0; j < m; j++) {
          const f = qb[j], o = W.own[f], n = W.net[f];
          if (o === P.owner) continue;
          const sameNet = n >= 0 && (n === P.net || n === P.net2);
          const pBore = sameNet && pBores?.length ? pBores.find(q => q.span[0] <= W.hi[f] && W.lo[f] <= q.span[1]) : null;
          if (sameNet && !pBore) continue;
          if (n === HOLE && o >= 0 && W.owners[o] && W.owners[o].net >= 0 && (W.owners[o].net === P.net || W.owners[o].net === P.net2)) continue;
          if (o >= 0 && W.ostamp[o] === W.ostampV) continue;
          const hitLayer = pSingle ? pLayer : layerName(Math.max(P.lo, W.lo[f]));
          const req = o === WALL ? WALL_REQ : inRegion(W, f) ? (P.lane || 0) + globalThis.WaffleRegionLimits.CLEAR + TOL
            : pBore ? pBore.r + clrOf(BORE, n, hitLayer)
            : P.hw + Math.max(clrOf(P.net, n, hitLayer), P.net2 >= 0 ? clrOf(P.net2, n, hitLayer) : 0, o < 0 && P.owner >= 0 && ctx.net2 >= 0 && n === ctx.net ? clrOf(P.net, ctx.net2, hitLayer) : 0);
          if (fdist(W, f, a[0], a[1], b[0], b[1]) >= req + shoveMargin(W, sc, f) - TOL) continue;
          // Corridor walls stop the route's centreline but not the copper it shoves.
          if (o === WALL) { if (P.owner < 0) return fail("corridor", -1); continue; }
          if (o < 0) { if (P.owner >= 0) return fail("route", -1); continue; }
          W.ostamp[o] = W.ostampV; hitOwners.push(o);
        }
      }
      // Nearest copper first: the cascade from it usually moves the rest (a bus nests in one pass
      // instead of every track piling onto the route); this pusher checks again at the end.
      if (hitOwners.length > 1) hitOwners.sort((x, y) => rankOf(x) - rankOf(y));
      let tier = Infinity, deferred = false;
      for (const o of hitOwners) {
        const rec = W.owners[o];
        // (a via of the pusher's own net, which only its bore stops, stays where it is)
        if (!rec.movable || rec.net >= 0 && (rec.net === P.net || rec.net === P.net2) || budget.locked?.has(rec.id) || (budget.pushVias === false && rec.kind === "via")) return fail("immovable", o);
        if (P.owner >= 0 && rankOf(o) < P.rank - 1e-9) {
          // Nearer the route: it pushes this pusher outward instead (once per geometry).
          const g0 = sc.mods.get(o) || null, q = pending.get(o);
          if (!q || q.g !== g0) {
            const cur = sc.geometry(o), li = cur.kind === "track" ? layerIndex(cur.layer) : 0;
            if (++shoves > budget.shoves || clock() > until) return fail("budget", o);
            enqueue(cur.kind === "track" ? {pts:cur.points, hw:cur.width / 2, net:rec.net, net2:-99, lo:li, hi:li, owner:o, g:g0}
              : {pts:[[cur.x, cur.y]], hw:cur.shoveRadius ?? cur.diameter / 2, net:rec.net, net2:-99, lo:cur.lo, hi:cur.hi, owner:o, g:g0});
          }
          continue;
        }
        if (tier === Infinity) tier = rankOf(o) + 0.05;
        else if (rankOf(o) > tier) { deferred = true; continue; }
        if (++shoves > budget.shoves || clock() > until) return fail("budget", o);
        const g = sc.geometry(o);
        if (rec.kind === "via") {
          // The shove proposal accounts for the largest land; the scene keeps individual copper rows.
          let x = g.x, y = g.y; const r = g.shoveRadius ?? g.diameter / 2;
          const vLayer = pSingle ? pLayer : layerName(Math.max(P.lo, g.lo));
          const need = P.hw + Math.max(clrOf(P.net, rec.net, vLayer), P.net2 >= 0 ? clrOf(P.net2, rec.net, vLayer) : 0) + r;
          let moved = false;
          for (let it = 0; it < 8; it++) {
            let worst = 0, qx = 0, qy = 0, sx = 0, sy = 0;
            for (let i = P.pts.length === 1 ? 0 : 1; i < P.pts.length; i++) {
              const a = P.pts[i === 0 ? 0 : i - 1], b = P.pts[i];
              const d = Math.sqrt(pt2(x, y, a[0], a[1], b[0], b[1]));
              if (need - d > worst) {
                worst = need - d;
                const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
                let t = l > 0 ? ((x - a[0]) * dx + (y - a[1]) * dy) / l : 0; t = Math.max(0, Math.min(1, t));
                qx = a[0] + dx * t; qy = a[1] + dy * t; sx = -dy; sy = dx;
              }
            }
            if (worst <= TOL) break;
            let ux = x - qx, uy = y - qy, ul = Math.hypot(ux, uy);
            if (ul < 1e-9) { ul = Math.hypot(sx, sy) || 1; ux = sx; uy = sy; }
            x = qx + ux / ul * (need + PAD); y = qy + uy / ul * (need + PAD); moved = true;
          }
          if (!moved) continue;
          if (!insideOutline(W, x, y)) return fail("immovable", o);
          const ng = {...g, x, y};
          // Drag the tracks that end on the via.
          const drags = [];
          const m = candidates(W, g.x, g.y, g.x, g.y, 1e-3, g.lo, g.hi), qb = W.qb;
          for (let j = 0; j < m; j++) {
            const f = qb[j], t = W.own[f];
            if (t < 0 || t === o || W.net[f] !== rec.net || W.owners[t].kind !== "track" || drags.includes(t)) continue;
            if (rec.viaLands && !rec.viaLands.some(q => q.lo <= W.lo[f] && W.lo[f] <= q.hi)) continue;
            const tg = sc.geometry(t); if (!tg) continue;
            const p = tg.points, s0 = Math.hypot(p[0][0] - g.x, p[0][1] - g.y) < 1e-4, s1 = Math.hypot(p[p.length - 1][0] - g.x, p[p.length - 1][1] - g.y) < 1e-4;
            if (s0 || s1) drags.push(t);
          }
          noteOrig(o, g);
          sc.set(o, ng);
          enqueue({pts:[[x, y]], hw:r, net:rec.net, net2:-99, lo:g.lo, hi:g.hi, owner:o, g:ng});
          for (const t of drags) {
            const trec = W.owners[t];
            if (!trec.movable || budget.locked?.has(trec.id)) return fail("immovable", t);
            const tg = sc.geometry(t);
            let p = tg.points.map(q => [q[0], q[1]]);
            const atStart = Math.hypot(p[0][0] - g.x, p[0][1] - g.y) < 1e-4;
            if (!atStart) p.reverse();
            const next = p.length > 1 ? p[1] : p[0];
            const jog = connector([x, y], next, "45", false), alt = connector([x, y], next, "45", true);
            p = simplify([...(jog.length <= alt.length ? jog : alt), ...p.slice(2)]);
            if (!atStart) p.reverse();
            const ntg = {...tg, points:p};
            noteOrig(t, tg);
            sc.set(t, ntg); attached.set(t, true);
            const li = layerIndex(ntg.layer);
            enqueue({pts:p, hw:ntg.width / 2, net:trec.net, net2:-99, lo:li, hi:li, owner:t, g:ntg});
          }
          continue;
        }
        // Track: walk its polyline around the pusher (and the route), endpoints fixed. The shoved
        // copper may not wrap around a pusher's fixed ends: the route's start (its tip is free) or
        // either end of a shoved track (KiCad's shove direction check). The result is tidied (no
        // sawtooth from hull corners).
        const li = layerIndex(g.layer);
        const layerHeads = heads.filter(h => h.lo <= li && h.hi >= li);
        const lines = P.owner < 0 ? layerHeads : [P, ...layerHeads];
        const layerClr = (a, b) => clrOf(a, b, g.layer);
        const prov = segmentProvider(lines, g.width / 2, rec.net, layerClr, ctx.dirs === 4 ? 4 : 8, until);
        const pins = [];
        for (const L of lines) if (L.pts.length > 1) { pins.push(L.pts[0]); if (L.owner >= 0) pins.push(L.pts[L.pts.length - 1]); }
        const r = shoveLine(prov, g.points, pins);
        if (!r.ok) return fail(r.timeout ? "budget" : "stuck", o);
        const pts = tidyShoved(W, sc, r.path, g.width / 2, rec.net, li, o, prov, layerClr, ctx.maxClr, until, budget.locked);
        const ng = {...g, points:pts};
        noteOrig(o, g);
        sc.set(o, ng);
        enqueue({pts, hw:g.width / 2, net:rec.net, net2:-99, lo:li, hi:li, owner:o, g:ng});
      }
      if (deferred) later.push(P);
    }
    // The shove cascade proposes displacements with a cheap net-pair cost. Audit the
    // actual displaced objects against scoped rules before exposing a legal preview.
    if (rules.physical) {
      for (const h of [...heads,...[...sc.mods].map(([owner,g]) => g.kind === "track"
        ? {pts:g.points,hw:g.width/2,net:g.net,net2:-99,lo:layerIndex(g.layer),owner}
        : {pts:[[g.x,g.y]],hw:g.shoveRadius??g.diameter/2,net:g.net,net2:-99,lo:g.lo,hi:g.hi,owner})]) {
        const netName = W.netName(h.net), selfOwner = h.owner ?? -1;
        const ok = h.pts.length === 1 ? selfOwner < 0 ? viaClear(W,rules,h.net,netName,h.pts[0],h.hw,0,h.lo,h.hi,false,selfOwner) : movedViaClear(W,rules,h.net,netName,viaAt(W,selfOwner,...h.pts[0]),h.hw,h.lo,h.hi,selfOwner)
          : check(W,rules,{net:netName,net2:h.net2 >= 0 ? W.netName(h.net2) : undefined,layer:layerName(h.lo),width:h.hw*2,lane:h.lane,points:h.pts,selfOwner}).ok;
        if (!ok) return fail("clearance",h.owner);
      }
    }
    let addedLen = 0, movedVias = 0;
    for (const [o, oldL] of origLen) {
      const cur = sc.mods.get(o);
      if (!cur) continue;
      if (cur.kind === "track") addedLen += Math.max(0, pathLength(cur.points) - oldL);
      else movedVias++;
    }
    return {ok:true, shoves, addedLen, movedVias};
  }

  // ---------------------------------------------------------------- world cache
  const worlds = new WeakMap();
  const sameWorldDependencies = (a, b) => a && b && a.floor === b.floor && a.library === b.library && a.outer === b.outer && a.pours === b.pours;
  // The editor calls this just after the Undo mark, before the first translation.
  // A drag masks and appends features, so give it exclusive ownership of the world.
  function takeDragWorld(board, defs, o) {
    const c = worlds.get(board), v = globalThis.WaffleJournal?.documentVersions?.(board, o.project, true);
    if (!v) return;
    const holes = !!rulesFor(board, o.rules, o.project, defs).holes;
    // A patched world may enumerate contacts in a different order from a fresh one: the drag then has a
    // fresh one, made from the last world built (buildWorld), at the cost of what changed since.
    if (!c?.v || c.defs !== defs || c.items !== board.items || c.count !== board.items.length || c.revision !== o.revision || c.W.hullEpoch || c.W.scene.dirty ||
        !sameWorldDependencies(c.v, v) || c.v.items !== v.items || c.W.holes !== holes) return templates.has(board) ? buildWorld(board, defs, holes, v) : undefined;
    worlds.delete(board);
    return c.W;
  }
  function worldFor(board, defs, o = {}) {
    if (o.world) return o.world;
    const journal = globalThis.WaffleJournal, host = globalThis.WaffleNavHost;
    const holes = o.holes !== undefined ? !!o.holes : !!(isResolvedRules(o.rules) ? o.rules.holes : rulesFor(board, o.rules, o.project, defs).holes);
    if (host?.doc?.() === board && host.drag?.()?.before) return buildWorld(board, defs, holes);
    const v = journal?.documentVersions?.(board, o.project || undefined, true), c = worlds.get(board);
    if (c && c.defs === defs && c.W.holes === holes && c.items === board.items) {
      if (sameWorldDependencies(c.v, v)) {
        let clean = c.v.items === v.items;
        if (!clean && c.W.retired < Math.max(128, c.W.nBuilt / 4)) {
          const ordered = journal.orderedItemChanges(board, c.v.seq, id => c.W.itemOwners.has(id));
          if (ordered) {
            const {change} = ordered;
            updateWorld(c.W, {remove: [...change.ids], add: [...change.items.values()]}, defs);
            clean = true;
          }
        }
        if (clean) { c.v = v; c.count = board.items.length; c.revision = o.revision; c.W.scene.reset(); return c.W; }
      } else if (!v && o.revision != null && c.revision === o.revision && c.count === board.items.length) {
        c.W.scene.reset(); return c.W;
      }
    }
    const W = buildWorld(board, defs, holes, v);
    worlds.set(board, {W, defs, v, revision:o.revision, items:board.items, count:board.items.length});
    return W;
  }
  function invalidate(board) { worlds.delete(board); }
  // Applies an edit plan to a world without rebuilding it (used by headless batch routing).
  function updateWorld(W, plan, defs) {
    W.scene.reset();
    if (W.scene) W.scene.gen++;
    const from = W.n;
    const kill = id => {
      const range = W.itemOwners.get(id); if (!range) return;
      for (let i = range[0]; i < range[1]; i++) {
        const rec = W.owners[i];
        for (let f = rec.first; f < rec.first + rec.count; f++) W.dead[f] |= 1;
        W.retired += rec.count;
      }
      W.itemOwners.delete(id); W.ownerById.delete(id);
    };
    for (const id of plan.remove || []) kill(id);
    for (const m of plan.modify || []) {
      const o = W.ownerById.get(m.id); if (o == null) continue;
      const it = {...W.owners[o].item, ...m};
      kill(m.id); addBoardItem(W, it, defs);
    }
    for (const it of plan.add || []) addBoardItem(W, it, defs);
    const grid = W.grid;
    let outside = false;
    for (let f = from; f < W.n && !outside; f++) outside = W.x0[f] < grid.ox || W.y0[f] < grid.oy || W.x1[f] > grid.ox + grid.nx * grid.cs || W.y1[f] > grid.oy + grid.ny * grid.cs;
    if (outside) { W.extra.clear(); buildGrid(W); W.nPersist = W.nBuilt = W.n; }
    else persistFeatures(W, from);
    W.hullEpoch = (W.hullEpoch || 0) + 1;
  }
  // What applying a plan changes, for the edit that applies it (the undo journal's hint): the objects it
  // modifies (the list apply() filled, else their ids), the ids it removes and the objects it adds.
  const planHint = (board, plan, touched) => [{doc: board, items: [...(touched || (plan?.modify || []).map(m => m.id)), ...(plan?.remove || []), ...(plan?.add || [])].filter(x => x && (typeof x === "string" || typeof x === "object"))}];
  // Applies an edit plan to the board items. The undo hint can collect in-place changes here;
  // the journal records insertions and removals from the array itself.
  function apply(board, plan, touched) {
    const modify = plan.modify || [];
    if (modify.length) {
      const byId = new Map(), U = globalThis.WaffleJournal;
      for (const m of modify) byId.set(m.id, null);
      // Resolve only the requested IDs: by the places the undo journal keeps for them, else against the
      // destination array, preserving the last match when a board contains repeated IDs.
      let pending = byId.size;
      if (U?.placeOf && pending <= 64) for (const id of byId.keys()) { const i = U.placeOf(board, id); if (i >= 0) { byId.set(id, board.items[i]); pending--; } }
      for (let i = board.items.length - 1; i >= 0 && pending; i--) {
        const it = board.items[i];
        if (byId.get(it.id) !== null) continue;
        byId.set(it.id, it);
        pending--;
      }
      for (const m of modify) {
        const it = byId.get(m.id); if (!it) continue;
        for (const k of Object.keys(m)) if (k !== "id") it[k] = Array.isArray(m[k]) ? m[k].map(p => Array.isArray(p) ? [...p] : p) : m[k];
        touched?.push(it);
      }
    }
    if (plan.remove?.length) {
      const gone = new Set(plan.remove);
      if (globalThis.Waffle?.takeItems) Waffle.takeItems(board, gone); else board.items = board.items.filter(it => !gone.has(it.id));
    }
    for (const it of plan.add || []) board.items.push(it);
    return board;
  }

  // ---------------------------------------------------------------- presets
  const STD_WIDTHS = [0.1, 0.127, 0.15, 0.2, 0.254, 0.3, 0.381, 0.5, 0.635, 0.8, 1.0, 1.27, 1.5, 2.0];
  const STD_VIAS = [[0.4, 0.2], [0.45, 0.2], [0.5, 0.25], [0.6, 0.3], [0.7, 0.35], [0.8, 0.4], [1.0, 0.5], [1.2, 0.6]];
  function presets(board, net, layer = "Top", opts = {}) {
    const R = rulesFor(board, opts.rules, opts.project, opts.defs), w = R.width(net, layer), v = R.via(opts.nets || net);
    const widths = [...new Set([w.min, w.preferred, w.max, ...STD_WIDTHS].filter(x => finite(x) && x >= w.min - 1e-9 && x <= Math.min(w.max, 10) + 1e-9).map(x => +x.toFixed(4)))].sort((a, b) => a - b);
    const vias = v.legal ? [{diameter:v.diameter, drill:v.drill, preferred:true}] : [];
    for (const [d, h] of STD_VIAS) {
      if (!R.via(opts.nets || net,{diameter:d,drill:h}).legal) continue;
      if (!vias.some(x => Math.abs(x.diameter - d) < 1e-9 && Math.abs(x.drill - h) < 1e-9)) vias.push({diameter:d, drill:h});
    }
    vias.sort((a, b) => a.diameter - b.diameter || a.drill - b.drill);
    return {widths, preferredWidth:w.preferred, minWidth:w.min, maxWidth:w.max, vias, preferredVia:{diameter:v.diameter, drill:v.drill}};
  }

  // ---------------------------------------------------------------- interactive session
  // Copper of the routed net containing p (for auto-termination).
  function sameNetAt(W, net, layerI, p, exclude) {
    if (net < 0) return null;
    const m = candidates(W, p[0], p[1], p[0], p[1], 1e-6, layerI, layerI), qb = W.qb;
    for (let i = 0; i < m; i++) {
      const f = qb[i];
      if (W.net[f] !== net || W.own[f] < 0 || (exclude && exclude.has(W.own[f]))) continue;
      if (fdist(W, f, p[0], p[1], p[0], p[1]) <= 1e-6) return {owner:W.own[f], kind:W.owners[W.own[f]]?.kind || "route", id:W.owners[W.own[f]]?.id};
    }
    return null;
  }
  function begin(board, defs, o = {}) {
    if (!board || board.kind && board.kind !== "pcb") throw Error("Open a PCB layout to route.");
    const rules = rulesFor(board, o.rules, o.project, defs), W = worldFor(board, defs, o.holes !== undefined ? o : {...o, holes:rules.holes});
    W.scene.reset();
    const net = o.net || "";
    let layer = o.layer || "Top";
    if (layerIndex(layer) < 0) throw Error("Choose a copper layer to route on.");
    const start = [o.start[0], o.start[1]];
    const denied = denial(W, rules, net, layer, start);
    if (denied) throw Error(denied);
    const corridor = o.corridor == null ? null : corridorRing(o.corridor);
    if (o.corridor != null && !corridor) throw Error("A route corridor needs a closed shape of at least three points.");
    if (corridor && !inRingAt(start[0], start[1], corridor)) throw Error("This route starts outside the route corridor. Start inside it, or clear the corridor.");
    const corner0 = rules.corners(net);
    const corner = CORNERS.includes(o.corner) ? o.corner : corner0.style || "45";
    const widthOverride = finite(o.width), viaOverride = finite(o.viaStyle?.diameter);
    const st = {
      mode:MODES.includes(o.mode) ? o.mode : "walkaround",
      corner,
      // interactive: an editor session (WaffleRouteFeel.routeOptions). It starts 45° routes
      // straight-first, continues each leg's posture after a click and glosses weakly. Headless
      // callers (route(), autorouter-v2, route suggestions) keep diagonal-first and strong gloss.
      interactive:!!o.interactive,
      bend:o.bend != null ? !!o.bend : !!o.interactive && baseCorner(corner) === "45", bendLockedAt:null,
      widthOverride, width:widthOverride ? o.width : rules.width(net, layer, start).preferred,
      viaOverride, via:viaOverride ? {...o.viaStyle} : (() => { const v = rules.via(net); return {diameter:v.diameter, drill:v.drill}; })(),
      arcRadius:finite(o.arcRadius) ? o.arcRadius : finite(corner0.radius) && corner0.radius > 0 ? corner0.radius : null,
      legs:[{layer, width:0, points:[start], anchors:[start]}], vias:[], undo:[], base:new Map(), last:null, cursor:null,
      pushMs:finite(o.pushBudgetMs) ? o.pushBudgetMs : 5, moveMs:finite(o.moveBudgetMs) ? o.moveBudgetMs : 6, maxShoves:o.maxShoves || 48,
      halos:o.halos !== false, locked:new Set(o.locked || []),
      glossEffort:["weak", "strong", "off"].includes(o.glossEffort) ? o.glossEffort : o.interactive ? "weak" : "strong",
      pushVias:o.pushVias !== false,
      neckDown:o.neckDown !== false, neckWidth:finite(o.neckWidth) && o.neckWidth > 0 ? o.neckWidth : null, necks:new Map(),
      // Follow-me (toggleFollow, off at the start): the cursor trail since the last anchor (trail[0] is it).
      follow:false, trail:null
    };
    st.legs[0].width = st.width;
    const netId = W.netIds.has(net) ? W.netIds.get(net) : net ? 1e9 : NONET;
    let ctx = null;
    function context() {
      const leg = st.legs[st.legs.length - 1];
      if (!ctx || ctx.layer !== leg.layer || ctx.hw !== st.width / 2 || ctx.base !== baseCorner(st.corner) || ctx.epoch !== W.hullEpoch) {
        const keep = ctx && ctx.layer === leg.layer ? ctx.exempt : null;
        ctx = makeContext(W, rules, {layer:leg.layer, hw:st.width / 2, net:netId, netName:net, base:baseCorner(st.corner), dirs:{"45":8, "90":4, any:16}[baseCorner(st.corner)], corridor});
        ctx.epoch = W.hullEpoch;
        if (keep) ctx.exempt = keep;
      }
      return ctx;
    }
    // Rebuilds the scene: committed shoves and the anchored route on every layer, and the corridor's
    // walls on `layer` (the layer being routed, or the leg being glossed).
    function restoreScene(layer = st.legs[st.legs.length - 1].layer) {
      const sc = W.scene; sc.reset();
      for (const [o, g] of st.base) sc.set(o, g);
      if (corridor) { const li = layerIndex(layer); corridorWalls(W, corridor, li, li); }
    }
    const legEnd = () => { const l = st.legs[st.legs.length - 1]; return l.points[l.points.length - 1]; };
    // A layer change or via that does not fit leaves the session exactly as it was.
    const saveState = () => ({legs:st.legs.map(l => ({...l, points:l.points.slice(), anchors:(l.anchors || []).slice()})), vias:st.vias.length, undo:st.undo.length, base:st.base, bend:st.bend, bendLockedAt:st.bendLockedAt});
    function restoreState(s) {
      st.legs = s.legs; st.vias.length = s.vias; st.undo.length = s.undo; st.base = s.base;
      st.bend = s.bend; st.bendLockedAt = s.bendLockedAt; st.last = null; ctx = null;
      restoreScene();
    }
    function anchoredLines(layerI) {
      const lines = [];
      for (const l of st.legs) if (layerIndex(l.layer) === layerI && l.points.length > 1) lines.push({pts:l.points, hw:l.width / 2, net:netId, net2:-99, lo:layerI, hi:layerI});
      for (const v of st.vias) {
        for (const part of viaParts(v)) {
          if (part.lo <= layerI && part.hi >= layerI) {
            lines.push({pts:[[finite(part.x) ? part.x : v.x, finite(part.y) ? part.y : v.y]], hw:part.diameter / 2, net:netId, net2:-99, lo:part.lo, hi:part.hi});
          }
        }
      }
      return lines;
    }
    // Neck-down into pads (Altium): a head that stops short of a same-net pad because its width does
    // not fit between the pad's neighbours finishes at the Width rule's minimum, for a short way.
    function neckDown(c, path, p) {
      const e = path[path.length - 1];
      if (!st.neckDown || dist(e, p) < 1e-6) return null;
      const tgt = sameNetAt(W, netId, c.li, p, null);
      if (!tgt || W.owners[tgt.owner]?.kind !== "pad") return null;
      const rw = rules.width(net, c.layer, p);
      let w = st.neckWidth;
      if (w == null) w = rw.ruled ? rw.min : null;
      if (!(w > 0 && w < st.width - 1e-9)) return null;
      const key = c.layer + "|" + w + "|" + c.base;
      let nc = st.necks.get(key);
      if (!nc || nc.epoch !== W.hullEpoch) { nc = makeContext(W, rules, {layer:c.layer, hw:w / 2, net:netId, netName:net, base:c.base, dirs:c.dirs, corridor}); nc.epoch = W.hullEpoch; st.necks.set(key, nc); }
      nc.exempt = new Set(); nc.until = Math.max(c.until, clock() + 1); nc.checks = 0;
      const r = walkaround(nc, e, p, st.bend, {budget:24});
      const q = r.path[r.path.length - 1];
      // One neck-down length per end (rules.js neckLength), the impedance checks' budget.
      if (!r.ok || dist(q, p) > 1e-6 || pathLength(r.path) > (rw.neck ?? 2.5)) return null;
      return {path:r.path, width:w};
    }
    // Neck-down out of tight pads: when the route starts inside a pad's clearance at full
    // width, exit at the Width rule's minimum until full width clears (within neckLength).
    function neckDownStart(c, a, p) {
      if (!st.neckDown || dist(a, p) < 1e-6) return null;
      if (segmentHit(c, a[0], a[1], a[0], a[1], true) < 0) return null;
      const src = sameNetAt(W, netId, c.li, a, null);
      if (!src || W.owners[src.owner]?.kind !== "pad") return null;
      const rw = rules.width(net, c.layer, a);
      let w = st.neckWidth;
      if (w == null) w = rw.ruled ? rw.min : null;
      if (!(w > 0 && w < st.width - 1e-9)) return null;
      const key = c.layer + "|" + w + "|" + c.base;
      let nc = st.necks.get(key);
      if (!nc || nc.epoch !== W.hullEpoch) { nc = makeContext(W, rules, {layer:c.layer, hw:w / 2, net:netId, netName:net, base:c.base, dirs:c.dirs, corridor}); nc.epoch = W.hullEpoch; st.necks.set(key, nc); }
      nc.exempt = new Set(); nc.until = Math.max(c.until, clock() + 1); nc.checks = 0;
      if (segmentHit(nc, a[0], a[1], a[0], a[1], true) >= 0) return null;
      const nr = walkaround(nc, a, p, st.bend, {budget:24, iterations:24, lockBend:st.bendLockedAt === a});
      if (nr.status === "violation" || nr.path.length < 2) return null;
      const maxNeck = rw.neck ?? 2.5, step = Math.max(0.05, st.width / 4);
      let walked = 0;
      const prefix = [nr.path[0]];
      for (let i = 1; i < nr.path.length; i++) {
        const u = nr.path[i - 1], v = nr.path[i], L = dist(u, v);
        if (L < 1e-9) continue;
        const n = Math.max(1, Math.ceil(L / step));
        for (let k = 1; k <= n; k++) {
          const t = k / n, q = k === n ? v : [u[0] + (v[0] - u[0]) * t, u[1] + (v[1] - u[1]) * t];
          if (walked + L * t > maxNeck + 1e-9) return null;
          if (segmentHit(c, q[0], q[1], q[0], q[1], true) < 0) {
            return {path:simplify([...prefix, q]), at:q, width:w, full:false};
          }
        }
        walked += L;
        prefix.push(v);
      }
      if (nr.ok && walked <= maxNeck + 1e-9 && dist(nr.path[nr.path.length - 1], p) < 1e-6) {
        return {path:nr.path, at:p, width:w, full:true};
      }
      return null;
    }
    // Side hysteresis: the head keeps going round obstacles the way it went last frame (from the
    // same anchor) unless the other way is clearly shorter.
    const slack = finite(o.sideSlack) ? Math.max(0, o.sideSlack) : SIDE_SLACK;
    const sticky = a => slack && st.side && st.sideAt === a ? {side:st.side, slack:slack * (st.width + context().clr[NONET + NET0])} : {};
    const keepSide = (a, r) => { if (r.ok && r.side) { st.side = r.side; st.sideAt = a; } };
    // Follow-me: records cursor point p on the trail from the last anchor (trailOf). Its step is twice the width,
    // at least 0.25 mm: closer points are dropped, and the cursor back within 3/4 step of an earlier point cuts
    // the trail back to it (backing up retracts the head).
    const followStep = () => Math.max(0.25, 2 * st.width);
    function followTrail(p) {
      const a = legEnd(), step = followStep();
      if (!st.trail || st.trail.a !== a || st.trail.step !== step) st.trail = trailOf(a, step);
      st.trail.move(p);
    }
    function compute(p) {
      return realtime(() => computeHead(p), {span:globalThis.WaffleDiagnostics?.performance?.begin("routing", "compute"), ms:st.interactive ? undefined : Infinity});
    }
    function computeHead(p) {
      const t0 = now(), c = context(), a = legEnd();
      c.until = clock() + st.moveMs; c.checks = 0;
      restoreScene();
      const base = baseCorner(st.corner);
      const startNeck = st.mode !== "ignore" && st.mode !== "stop" ? neckDownStart(c, a, p) : null;
      const a2 = startNeck ? startNeck.at : a;
      // Follow-me: the head is the decimated trail in the corner style, and every mode below handles it as it
      // handles the direct connector (walkaround starts from it and only tidies small steps).
      // A start neck moves the start off the anchor: the trail is then followed in full from there.
      const trail = st.follow && st.trail && st.trail.a === a ? st.trail : null;
      const direct = !trail ? connector(a2, p, base, st.bend) : a2 === a ? trail.head(p, base, st.bend) :
        followPath(decimate([a2, ...trail.points().slice(1), p], followStep() / 2), base, st.bend);
      const follow = trail ? {path:direct, tryAlt:false, slide:(2 * st.width + c.maxClr) ** 2 * 2} : null;
      let path = direct, status = "ok", pushed = false, fallback = false;
      const lockBend = st.bendLockedAt === a;
      const altClear = () => {
        if (base === "any" || lockBend || trail) return null;
        const alt = connector(a2, p, base, !st.bend);
        return pathHit(c, alt, true) ? null : alt;
      };
      const tryPush = (pts = direct) => {
        const li = c.li, heads = [{pts, hw:c.hw, net:netId, net2:-99, lo:li, hi:li},
          ...(startNeck ? [{pts:startNeck.path, hw:startNeck.width / 2, net:netId, net2:-99, lo:li, hi:li}] : []),
          ...anchoredLines(li)];
        // Fails (and restores the scene) when the head itself hits immovable copper.
        const r = shove(null, c, heads, {ms:st.pushMs, shoves:st.maxShoves, locked:st.locked, pushVias:st.pushVias});
        if (r.ok) return r;
        restoreScene(); return null;
      };
      if (startNeck && startNeck.full) {
        path = [a2];
      } else if (st.mode === "ignore") {
        path = direct;
        if (pathHit(c, direct, true)) status = "violation";
      } else if (st.mode === "stop") {
        const t = truncate(c, direct, true); path = t.path; status = t.clipped ? "blocked" : "ok";
      } else if (st.mode === "push") {
        if (pathHit(c, direct, true)) {
          const alt = altClear();
          if (alt) path = alt;
          else if (tryPush(direct)) { pushed = true; status = "pushed"; }
          else { const r = walkaround(c, a2, p, st.bend, {...sticky(a2), lockBend, clamp:true, tryAlt:!lockBend, ...follow}); path = r.path; status = r.status; fallback = true; keepSide(a2, r); }
        }
      } else if (st.mode === "hug") {
        if (pathHit(c, direct, true)) {
          const alt = altClear();
          if (alt) path = alt;
          else {
            const r = walkaround(c, a2, p, st.bend, {...sticky(a2), lockBend, clamp:true, tryAlt:!lockBend, ...follow});
            path = r.path; status = r.status; keepSide(a2, r);
            // Grazing an obstacle's clearance halo slides along it rather than shoving. Once the
            // direct line crosses the obstacle's copper the cursor is past it, so that pushes.
            const grazing = !r.ok && r.clamped && r.blocked >= 0 && !crossesCopper(W, r.blocked, direct, c.hw);
            const directLen = pathLength(direct), walkLen = pathLength(r.path);
            const bigDetour = r.ok && walkLen > Math.max(directLen + 2.0, 1.8 * directLen);
            if (!grazing && (!r.ok || bigDetour)) {
              const sh = tryPush(direct);
              if (sh) {
                if (r.ok && (sh.addedLen + sh.movedVias * 2.0) > (walkLen - directLen)) restoreScene();
                else { path = direct; pushed = true; status = "pushed"; }
              }
            }
          }
        }
      } else {
        if (pathHit(c, direct, true)) {
          const alt = altClear();
          if (alt) path = alt;
          else { const r = walkaround(c, a2, p, st.bend, {...sticky(a2), lockBend, clamp:true, tryAlt:!lockBend, ...follow}); path = r.path; status = r.status; keepSide(a2, r); }
        }
      }
      // Corner arcs, vetoed per corner where they would cut into a clearance.
      let filleted = false;
      if (hasArc(st.corner) && path.length > 2 && st.mode !== "ignore") {
        const R = st.arcRadius || Math.max(0.25, 2.5 * st.width);
        const fp = fillet(path, R, pts => pathClear(c, pts));
        if (fp.length > path.length) filleted = true;
        path = fp;
      } else if (hasArc(st.corner) && path.length > 2) {
        const fp = fillet(path, st.arcRadius || Math.max(0.25, 2.5 * st.width), null);
        if (fp.length > path.length) filleted = true;
        path = fp;
      }
      const neck = !startNeck?.full && st.mode !== "ignore" && st.mode !== "stop" ? neckDown(c, path, p) : null;
      if (neck) status = "ok";
      const end = neck ? p : path[path.length - 1];
      const startOwners = new Set(), sAt = sameNetAt(W, netId, c.li, startNeck ? startNeck.path[0] : path[0], null); if (sAt) startOwners.add(sAt.owner);
      const reached = (path.length > 1 || neck || startNeck) && Math.hypot(end[0] - p[0], end[1] - p[1]) < 1e-6 ? sameNetAt(W, netId, c.li, end, startOwners) : null;
      const r = {path, status, pushed, fallback, reached, neck, startNeck, hasArc:filleted, ms:0, checks:c.checks, ...trail ? {follow:true} : {}};
      r.ms = now() - t0;
      return r;
    }
    function result(r) {
      const head = r ? r.path : [legEnd()];
      const preview = [];
      for (let i = 0; i < st.legs.length; i++) {
        const l = st.legs[i];
        if (l.points.length > 1) preview.push({points:l.points, width:l.width, layer:l.layer, net});
      }
      const leg = st.legs[st.legs.length - 1];
      if (r && r.startNeck) preview.push({points:r.startNeck.path, width:r.startNeck.width, layer:leg.layer, net, head:true, neck:true});
      if (head.length > 1) preview.push({points:head, width:st.width, layer:leg.layer, net, head:true});
      if (r && r.neck) preview.push({points:r.neck.path, width:r.neck.width, layer:leg.layer, net, head:true, neck:true});
      const {pushed:pushedItems, hidden} = sceneOverlays(W);
      let length = 0; for (const l of st.legs) length += pathLength(l.points);
      const startNeckLength = r && r.startNeck ? pathLength(r.startNeck.path) : 0;
      const headLength = pathLength(head), neckLength = r && r.neck ? pathLength(r.neck.path) : 0;
      const c = context(), clr = c.clr[NONET + NET0];
      const haloPts = head.length > 1 ? head : r?.startNeck ? r.startNeck.path : head;
      const out = {preview, vias:previewVias(st.vias),
        pushed:pushedItems, hidden, status:r ? r.status : "ok", reached:!!(r && r.reached), end:r && r.neck ? r.neck.path[r.neck.path.length - 1] : head[head.length - 1],
        length:length + startNeckLength + headLength + neckLength, headLength:startNeckLength + headLength + neckLength, neck:r && (r.neck?.width ?? r.startNeck?.width) || null, mode:st.mode, modeName:MODE_NAMES[st.mode], corner:st.corner, cornerName:CORNER_NAMES[st.corner],
        layer:leg.layer, width:st.width, via:{...st.via}, ms:r ? r.ms : 0,
        halo:{points:haloPts, width:st.width + 2 * clr, layer:leg.layer}, boundaries:[], ...corridor ? {corridor:r && r.status === "violation" && leavesCorridor(corridor, head) ? "outside" : true} : {},
        ...r?.timeout ? {timeout:true, statusText:r.statusText} : {}, ...st.follow ? {follow:true} : {}, ...st.glossEffort === "strong" && (st.follow || st.legs.some(l => l.followed)) ? {glossCapped:true} : {}};
      if (st.halos && st.cursor) out.boundaries = boundaries(c, out.end, Math.max(1.5, 8 * c.hw));
      return out;
    }
    const api = {
      get state() { return {mode:st.mode, corner:st.corner, bend:st.bend, follow:st.follow, layer:st.legs[st.legs.length - 1].layer, width:st.width, via:{...st.via}, net, arcRadius:st.arcRadius, anchors:st.undo.length}; },
      // route-suggest: anchor — where the next copper starts (last anchored point, its layer) for Route Suggestions.
      anchor() { const l = st.legs[st.legs.length - 1], p = l.points[l.points.length - 1]; return {point:[p[0], p[1]], layer:l.layer, width:st.width, via:{...st.via}, anchors:st.undo.length, start:[st.legs[0].points[0][0], st.legs[0].points[0][1]]}; },
      move(p) {
        // The same point again (pointer moves inside one snap cell) reuses the last result: no work.
        const m = st.memo;
        if (m && m.last === st.last && m.via === st.via && m.gen === W.scene.gen && st.cursor && st.cursor[0] === p[0] && st.cursor[1] === p[1]) return m.out;
        st.cursor = [p[0], p[1]];
        if (st.follow) followTrail(st.cursor);
        st.last = compute(st.cursor);
        const out = result(st.last);
        st.memo = {last:st.last, via:st.via, gen:W.scene.gen, out};
        return out;
      },
      // Anchors the current head. Returns {done} when it reached same-net copper.
      click() {
        if (!st.last && st.cursor) st.last = compute(st.cursor);
        const r = st.last;
        if (!r || r.status === "violation" && st.mode !== "ignore") return {anchored:false, done:false};
        const neck = r.neck && trackPoints(r.neck.path).length > 1 ? r.neck : null;
        const sneck = r.startNeck && trackPoints(r.startNeck.path).length > 1 ? r.startNeck : null;
        if (trackPoints(r.path).length < 2 && !neck && !sneck) return {anchored:false, done:false};
        const leg = st.legs[st.legs.length - 1];
        st.undo.push({legs:st.legs.length, points:leg.points.slice(), anchors:(leg.anchors || []).slice(), vias:st.vias.length, base:new Map(st.base), width:leg.width, layer:leg.layer, bend:st.bend, hasArc:!!leg.hasArc, followed:!!leg.followed});
        if (sneck) {
          if (leg.points.length === 1) {
            leg.width = sneck.width;
            leg.points = simplify([...leg.points, ...sneck.path.slice(1)]);
            (leg.anchors ||= [leg.points[0]]).push(sneck.path[sneck.path.length - 1]);
          } else {
            st.legs.push({layer:leg.layer, width:sneck.width, points:sneck.path.map(q => [q[0], q[1]]), anchors:[sneck.path[0], sneck.path[sneck.path.length - 1]]});
          }
        }
        const cur0 = st.legs[st.legs.length - 1];
        if (trackPoints(r.path).length >= 2) {
          if (cur0.points.length > 1 && Math.abs(cur0.width - st.width) > 1e-9) {
            // A width change starts a new track segment on the same layer.
            st.legs.push({layer:cur0.layer, width:st.width, points:[cur0.points[cur0.points.length - 1]], anchors:[cur0.points[cur0.points.length - 1]]});
          }
          const cur = st.legs[st.legs.length - 1]; cur.width = st.width;
          cur.points = simplify([...cur.points, ...r.path.slice(1)]);
          if (r.hasArc) cur.hasArc = true;
          // A followed head keeps its corners through weak gloss: they count as anchors.
          (cur.anchors ||= [cur.points[0]]).push(...r.follow ? r.path.slice(1, -1) : [], r.path[r.path.length - 1]);
          if (r.follow) cur.followed = true;
        }
        if (neck) {
          const np = neck.path.map(q => [q[0], q[1]]);
          st.legs.push({layer:leg.layer, width:neck.width, points:np, anchors:[np[0], np[np.length - 1]]});
        }
        // Tangent posture continuation: keep straight or 45° flowing naturally after each click.
        st.bendLockedAt = null;
        const ptsNow = st.legs[st.legs.length - 1].points;
        if (st.interactive && ptsNow.length >= 2) {
          const u = ptsNow[ptsNow.length - 2], v = ptsNow[ptsNow.length - 1];
          const vx = v[0] - u[0], vy = v[1] - u[1];
          if (Math.hypot(vx, vy) > 1e-6) {
            const b = baseCorner(st.corner);
            if (b === "45") st.bend = !(Math.abs(Math.abs(vx) - Math.abs(vy)) < 1e-5);
            else if (b === "90") st.bend = Math.abs(vx) > Math.abs(vy);
          }
        }
        st.base = new Map(W.scene.mods);
        st.last = null;
        if (ctx) ctx.exempt = new Set();
        return {anchored:true, done:!!r.reached, reached:r.reached, status:r.status};
      },
      back() {
        const u = st.undo.pop();
        if (!u) return false;
        const layerChanged = st.legs.at(-1).layer !== u.layer;
        st.legs.length = u.legs; const leg = st.legs[st.legs.length - 1];
        leg.points = Array.isArray(u.points) ? u.points.slice() : leg.points.slice(0, u.points);
        if (Array.isArray(u.anchors)) leg.anchors = u.anchors.slice();
        else if (leg.anchors && u.anchors != null) leg.anchors.length = u.anchors;
        leg.width = u.width; leg.layer = u.layer; leg.hasArc = !!u.hasArc; leg.followed = !!u.followed;
        if (u.bend !== undefined) st.bend = u.bend;
        st.bendLockedAt = null;
        if (layerChanged && !st.widthOverride) st.width = u.width;
        st.vias.length = u.vias; st.base = u.base; st.last = null; ctx = null;
        if (st.cursor) st.last = compute(st.cursor);
        return true;
      },
      // Anchors the head and drops a via at its end, then continues on `layer`. Nothing changes when
      // the via does not fit (the head is not anchored). Changing back to the layer just left, with
      // the new via within a via diameter of the last one, takes that via back instead of stacking a
      // second one; a via is never placed within a via diameter of another via of this route.
      switchLayer(next, style) {
        if (layerIndex(next) < 0) return {ok:false, message:"Choose a copper layer."};
        if (next === st.legs[st.legs.length - 1].layer) return {ok:false, message:"Already routing on " + next + "."};
        const saved = saveState();
        if (st.last && st.last.path.length > 1) api.click();
        restoreScene(); // Via clearance only uses shoves retained by an accepted anchor.
        const leg = st.legs[st.legs.length - 1];
        const at = legEnd(), span = viaSpan(board, leg.layer, next, hdiRuleHints(rules, net, defs, o));
        const requested = finite(style?.diameter) ? style : st.viaOverride ? st.via : undefined;
        const {diameter, drill} = rules.via(net, requested, at, [span.lo, span.hi]), v = {diameter, drill};
        const pv = st.vias[st.vias.length - 1];
        const pvEnd = pv ? (pv.end || [pv.x, pv.y]) : null;
        const pvDia = pv ? spanDia(pv, pv.diameter) : 0;
        const back = pv && (pv.originLayer ? pv.originLayer === next : st.legs.length > 1 && st.legs[st.legs.length - 2].layer === next);
        if (back && dist(at, pvEnd) < Math.max(pvDia, spanDia(span, v.diameter))) {
          restoreState(saved);
          const keep = st.vias.length - 1;
          while (st.vias.length > keep && api.back()) {}
          if (st.vias.length > keep) { restoreState(saved); return {ok:false, message:"Can't take the last via back here."}; }
          return {ok:true, layer:st.legs[st.legs.length - 1].layer, removed:true, message:"Via removed; back on " + next + "."};
        }
        const pts = leg.points;
        const dirFor = (list, q) => list.length >= 2 ? [q[0] - list[list.length - 2][0], q[1] - list[list.length - 2][1]]
          : st.cursor && dist(st.cursor, q) > 1e-6 ? [st.cursor[0] - q[0], st.cursor[1] - q[1]] : [1, 0];
        const placeOpts = {ignore:st.mode === "ignore", width:st.width, widthOverride:st.widthOverride, corner:st.corner,
          existingVias:back && !span.staggered ? st.vias.slice(0, -1) : st.vias, nextLayer:next};
        // Back off along the anchored leg until the via (and any staggered steps) clears every layer it spans.
        let pos = at, cut = null, placed = placeSpan(W, rules, netId, net, v, at, span, dirFor(pts, at), placeOpts);
        let legalSize = placed.legalSize, denied = placed.denial, tooClose = placed.tooClose;
        if (!placed.ok && pts.length > 1) {
          let remain = Math.min(pathLength(pts), 20), seg = pts.length - 1, t = 1, step = Math.max(0.025, spanDia(span, v.diameter) / 8);
          for (let walked = step; walked <= remain && !placed.ok; walked += step) {
            let d = step;
            while (seg > 0 && d > 0) {
              const a = pts[seg - 1], b = pts[seg], L = dist(a, b) * t;
              if (d <= L) { t -= d / dist(a, b); d = 0; } else { d -= L; seg--; t = 1; }
            }
            if (seg <= 0) break;
            const a = pts[seg - 1], b = pts[seg], q = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
            const cpts = simplify([...pts.slice(0, seg), q]);
            const trial = placeSpan(W, rules, netId, net, v, q, span, dirFor(cpts, q), placeOpts);
            if (trial.legalSize) legalSize = true;
            denied ||= trial.denial;
            if (trial.tooClose) tooClose = true;
            if (trial.ok) { placed = trial; pos = q; cut = cpts; }
          }
        }
        const checkParts = placed.ok ? (placed.parts ? placed.parts.map(p => ({...p, x:finite(p.x) ? p.x : placed.pos[0], y:finite(p.y) ? p.y : placed.pos[1]})) : [{x:placed.pos[0], y:placed.pos[1], extra:span.extra}]) : null;
        if (back && placed.ok && viaTooClose([pv], checkParts, v.diameter)) {
          restoreState(saved);
          const keep = st.vias.length - 1;
          while (st.vias.length > keep && api.back()) {}
          if (st.vias.length > keep) { restoreState(saved); return {ok:false, message:"Can't take the last via back here."}; }
          return {ok:true, layer:st.legs[st.legs.length - 1].layer, removed:true, message:"Via removed; back on " + next + "."};
        }
        if (!placed.ok) {
          restoreState(saved);
          return {ok:false, message:!legalSize ? "The via diameter and drill do not meet this span's design rules."
            : denied ? Waffle.units.sentence(denied, o.unit)
            : tooClose ? (st.vias.length ? "Too close to another via of this route." : "Too close to another via.")
            : "No room for a via here."};
        }
        const end = placed.end;
        const nextDenied = denial(W, rules, net, next, end);
        if (nextDenied) { restoreState(saved); return {ok:false, message:nextDenied}; }
        const hGap = holeGapFor(rules, net), {allowStacked, minStagger, maxStacked} = hdiLimitsFor(W.board, rules, net);
        const bVias = st.mode === "ignore" ? null : sameNetBoardVias(W, net);
        if (viaTooClose(st.vias, checkParts, v.diameter, {baseDrill:v.drill, holeGap:hGap, span, boardVias:bVias, allowStacked, minStagger, maxStacked, net})) {
          restoreState(saved);
          return {ok:false, message:st.vias.length ? "Too close to another via of this route." : "Too close to another via."};
        }
        const prevPoints = leg.points.slice(), prevAnchors = (leg.anchors || []).slice();
        if (cut) leg.points = cut;
        const moved = dist(at, pos);
        st.undo.push({legs:st.legs.length, points:prevPoints, anchors:prevAnchors, vias:st.vias.length, base:new Map(st.base), width:leg.width, layer:leg.layer, bend:st.bend, hasArc:!!leg.hasArc, followed:!!leg.followed});
        st.vias.push({x:placed.pos[0], y:placed.pos[1], end, originLayer:leg.layer, diameter:v.diameter, drill:v.drill, lo:span.lo, hi:span.hi, net, fromLayer:span.fromLayer, toLayer:span.toLayer, ...(placed.parts ? {parts:placed.parts} : span.parts ? {parts:span.parts} : {}), ...span.extra ? {extra:span.extra} : {}});
        for (const lk of placed.links) st.legs.push({layer:lk.layer, width:lk.width, points:lk.points, anchors:lk.points.slice(), fixed:true});
        if (!st.widthOverride) st.width = rules.width(net, next, end).preferred;
        st.legs.push({layer:next, width:st.width, points:[[end[0], end[1]]], anchors:[[end[0], end[1]]]});
        st.bendLockedAt = null;
        st.last = null; ctx = null;
        if (st.cursor) st.last = compute(st.cursor);
        return {ok:true, via:{x:placed.pos[0], y:placed.pos[1], diameter:spanDia(span, v.diameter), drill:spanDrill(span, v.drill)}, layer:next,
          ...moved > 1e-6 ? {moved, message:"Via moved back " + Waffle.units.readout(moved, o.unit, 2) + " to clear; now on " + next + "."} : {}};
      },
      // Altium "2": anchors the head and drops a via, staying on the current layer. Nothing changes
      // when the via does not fit.
      addVia(style) {
        const saved = saveState();
        if (st.last && st.last.path.length > 1) api.click();
        restoreScene(); // Via clearance only uses shoves retained by an accepted anchor.
        const leg = st.legs[st.legs.length - 1], at = legEnd(), addSpan = {lo:0, hi:127};
        const requested = style && finite(style.diameter) ? style : st.viaOverride ? st.via : undefined;
        const vr = rules.via(net, requested, at, [0, 127]), v = {diameter:vr.diameter, drill:vr.drill};
        if (!viaFitsSpan(rules, net, vr, at, addSpan)) { restoreState(saved); return {ok:false, message:"The via diameter and drill do not meet this span's design rules."}; }
        if (!viaSpanClear(W, rules, netId, net, at, v, addSpan, st.mode === "ignore")) { restoreState(saved); return {ok:false, message:Waffle.units.sentence(viaDenial(W, rules, net, at, v.diameter / 2, v.drill / 2, 0, 127), o.unit) || "No room for a via here."}; }
        if (!viaClearsOwnVias(board, defs, rules, net, at, v, addSpan, st.vias) || viaTooClose(st.vias, [{x:at[0], y:at[1]}], v.diameter)) { restoreState(saved); return {ok:false, message:"There is already a via here."}; }
        st.undo.push({legs:st.legs.length, points:leg.points.slice(), anchors:(leg.anchors || []).slice(), vias:st.vias.length, base:new Map(st.base), width:leg.width, layer:leg.layer, bend:st.bend, hasArc:!!leg.hasArc, followed:!!leg.followed});
        st.vias.push(makeViaRecord(at, v, addSpan, net));
        st.last = null;
        return {ok:true, via:{x:at[0], y:at[1], diameter:v.diameter, drill:v.drill}};
      },
      // Ctrl+Click auto-complete: routes from the current end to `target` (walkaround
      // with a generous budget, then grid search) and anchors it. Single layer.
      complete(target, opt = {}) { return realtime(() => api.completeTo(target, opt), {action:true, ms:st.interactive ? undefined : Infinity}); },
      completeTo(target, opt) {
        const anchored = st.last && st.last.path.length > 1 && st.mode !== "ignore" ? api.click().anchored : false;
        const leg = st.legs[st.legs.length - 1], from = legEnd(), saveMode = st.mode, saveMs = st.moveMs;
        // A preview can already have anchored the endpoint. Finish without another anchor.
        if (trackPoints([from, target]).length === 1 && (st.vias.length || trackPoints(leg.points).length > 1)) {
          restoreScene();
          const reached = sameNetAt(W, netId, layerIndex(leg.layer), target, null);
          if (reached) {
            st.last = null;
            return {ok:true, anchored, done:true, reached, status:"ok"};
          }
        }
        const saveFollow = st.follow;
        st.mode = "walkaround"; st.moveMs = opt.budgetMs || 60; st.follow = false;
        let r = compute(target);
        st.mode = saveMode; st.moveMs = saveMs; st.follow = saveFollow;
        let path = r.status === "ok" && Math.hypot(r.path[r.path.length - 1][0] - target[0], r.path[r.path.length - 1][1] - target[1]) < 1e-6 ? r.path : null;
        if (!path || pathLength(path) > 1.25 * dist(from, target) + 2) {
          restoreScene();
          const g = gridRoute(W, rules, {net, from, to:target, layers:[leg.layer], width:st.width, corner:st.corner, keepScene:true, budgetMs:opt.budgetMs || 150, corridor});
          if (g.ok && g.legs.length === 1 && (!path || pathLength(g.legs[0].points) < pathLength(path))) path = g.legs[0].points;
        }
        if (!path) { st.last = null; return {ok:false, message:"No route to the target on " + leg.layer + "."}; }
        st.last = {path, status:"ok", reached:sameNetAt(W, netId, layerIndex(leg.layer), target, null)};
        restoreScene();
        return {ok:true, ...api.click()};
      },
      cycleCorner(step = 1) { st.corner = CORNERS[(CORNERS.indexOf(st.corner) + CORNERS.length + step) % CORNERS.length]; st.last = null; return st.corner; },
      toggleBend() { st.bend = !st.bend; st.bendLockedAt = legEnd(); st.last = null; return st.bend; },
      // Altium's Follow Mouse Trail (5): the head follows the cursor's path from the last anchor.
      toggleFollow() { st.follow = !st.follow; st.trail = null; st.last = null; return st.follow; },
      // Altium Ctrl+Shift+G: cycles the gloss effort this route commits with (weak, strong, off).
      cycleGloss(step = 1) { const E = ["weak", "strong", "off"]; st.glossEffort = E[(E.indexOf(st.glossEffort) + E.length + step) % E.length]; return st.glossEffort; },
      cycleMode(step = 1) { st.mode = MODES[(MODES.indexOf(st.mode) + MODES.length + step) % MODES.length]; st.last = null; return st.mode; },
      setMode(m) { if (MODES.includes(m)) { st.mode = m; st.last = null; } return st.mode; },
      setCorner(c) { if (CORNERS.includes(c)) { st.corner = c; st.last = null; } return st.corner; },
      setWidth(w) { if (finite(w) && w > 0) { st.width = w; st.widthOverride = true; st.last = null; } return st.width; },
      setVia(v) { if (v && finite(v.diameter) && v.diameter > 0) { st.via = {diameter:v.diameter, drill:finite(v.drill) ? v.drill : v.diameter / 2}; st.viaOverride = true; } return {...st.via}; },
      setArcRadius(r) { st.arcRadius = finite(r) && r > 0 ? r : null; st.last = null; return st.arcRadius; },
      presets() { return presets(board, net, st.legs[st.legs.length - 1].layer, {rules:o.rules, project:o.project, defs}); },
      // Cycles Shift+W width presets; returns the new width.
      nextWidth(step = 1) { return api.setWidth(cycleWidthPreset(api.presets().widths, st.width, step)); },
      nextVia(step = 1) { const list = api.presets().vias; if (!list.length) return {...st.via}; return api.setVia(cycleViaPreset(list, st.via, step)); },
      // Returns {add, remove, modify}. Pass {head:true} to include the unanchored head.
      commit(opt = {}) {
        if (opt.head && st.last && st.last.path.length > 1) api.click();
        const add = [], idOf = opt.makeId || newId, pours = poursOf(W);
        const effort0 = opt.gloss === false ? "off" : ["weak", "strong", "off"].includes(opt.glossEffort) ? opt.glossEffort : st.glossEffort;
        for (const l of st.legs) {
          // A leg steered with follow-me was shaped on purpose: strong gloss stays weak on it (off stays off).
          const effort = effort0 === "strong" && l.followed ? "weak" : effort0;
          let pts = simplify(l.points);
          if (pts.length < 2) continue;
          if (!l.fixed && effort !== "off" && !hasArc(st.corner) && !l.hasArc) {
            const gctx = makeContext(W, rules, {layer:l.layer, hw:l.width / 2, net:netId, netName:net, base:baseCorner(st.corner), dirs:8});
            gctx.until = clock() + 20;
            restoreScene(l.layer);
            const style = isOctilinear(pts) ? (baseCorner(st.corner) === "90" && isOrthogonal(pts) ? "90" : "45") : "any";
            if (effort === "strong") {
              pts = optimize(gctx, pts, style, 300, st.bend, Infinity, keeper(gctx, pts, pours));
            } else {
              // Weak gloss (Altium default): tidy jogs between user-anchored points without erasing deliberate clicks.
              const splits = [0];
              for (const anc of (l.anchors || []).slice(1, -1)) {
                const idx = pts.findIndex((q, k) => k > splits[splits.length - 1] && k < pts.length - 1 && dist(q, anc) < 1e-6);
                if (idx > 0) splits.push(idx);
              }
              splits.push(pts.length - 1);
              const out = [pts[0]];
              for (let k = 1; k < splits.length; k++) {
                let span = pts.slice(splits[k - 1], splits[k] + 1);
                if (span.length > 2) {
                  const dx = span[1][0] - span[0][0], dy = span[1][1] - span[0][1];
                  const bnd = style === "45" ? !(Math.abs(Math.abs(dx) - Math.abs(dy)) < 1e-5 && Math.abs(dx) > 1e-6) : st.bend;
                  const slide = span.length > 3 ? Infinity : (2 * l.width + gctx.maxClr) ** 2 * 2;
                  span = optimize(gctx, span, style, 120, bnd, slide, keeper(gctx, span, pours));
                }
                out.push(...span.slice(1));
              }
              // (Two spans that now run back along each other still reach the click between them.)
              pts = simplify(out);
              if (!keeper(gctx, out, pours)(pts, pts, pts)) pts = out;
            }
          }
          const points = trackPoints(pts);
          if (points.length > 1) add.push({id:idOf(), kind:"track", points, width:l.width, layer:l.layer, net});
        }
        for (const v of st.vias) add.push(...viaItems(v, idOf, net));
        const modify = add.length ? sceneModifications(W, st.base) : [];
        const remove = opt.removeLoops === false ? [] : loops(W, netId, add.filter(i => i.kind === "track"), new Set(modify.map(m => m.id)), st.vias);
        if (!opt.keepScene) W.scene.reset();
        let length = 0; for (const t of add) if (t.points) length += pathLength(t.points);
        return {add, remove, modify, length};
      },
      cancel() { W.scene.reset(); st.last = null; st.trail = null; st.legs.length = 1; st.legs[0].points.length = 1; if (st.legs[0].anchors) st.legs[0].anchors.length = 1; st.bendLockedAt = null; st.vias.length = 0; st.base = new Map(); st.undo.length = 0; },
      world:W
    };
    if (o.cursor) api.move(o.cursor);
    return api;
  }
  const round6 = v => Math.round(v * 1e6) / 1e6;
  // Shoved copper (scene geometry by owner, as in W.scene.mods) as `modify` plan entries.
  function shovedModify(W, mods) {
    const modify = [];
    for (const [o, g] of mods) {
      const rec = W.owners[o];
      if (g.kind === "track") modify.push({id:rec.id, points:g.points.map(p => [round6(p[0]), round6(p[1])])});
      else modify.push({id:rec.id, x:round6(g.x), y:round6(g.y)});
    }
    return modify;
  }
  // Geometry that coincides at the stored precision cannot form a track.
  function trackPoints(path) {
    const points = [];
    for (const [x, y] of path) {
      const point = [round6(x), round6(y)], last = points.at(-1);
      if (!last || last[0] !== point[0] || last[1] !== point[1]) points.push(point);
    }
    return points;
  }
  // True when every segment is within `tol` radians of a multiple of 45 degrees.
  function isOctilinear(pts, tol = 1e-6) {
    for (let i = 1; i < pts.length; i++) {
      const dx = pts[i][0] - pts[i - 1][0], dy = pts[i][1] - pts[i - 1][1];
      if (Math.hypot(dx, dy) < 1e-9) continue;
      const a = Math.atan2(dy, dx), q = Math.round(a / (Math.PI / 4)) * (Math.PI / 4);
      if (Math.abs(a - q) > Math.max(tol, 1e-9)) return false;
    }
    return true;
  }
  function isOrthogonal(pts) {
    for (let i = 1; i < pts.length; i++) if (Math.abs(pts[i][0] - pts[i - 1][0]) > 1e-6 && Math.abs(pts[i][1] - pts[i - 1][1]) > 1e-6) return false;
    return true;
  }
  // Why board regions or bends allow no via of `net` at q (land radius r, hole radius `hole`, copper indices lo..hi): a sentence or its parts, or "".
  // it: the via of the board that is moved there, for its back-drills.
  function viaDenial(W, rules, net, q, r, hole, lo, hi, it) {
    return W.limits ? W.limits.viaDenial(regionVias(W, rules, net, lo, hi, it), q, r, hole) : "";
  }
  const regionVias = (W, rules, net, lo, hi, it) => W.limits.vias((type, subject) => rules.ask?.([type], subject), net, lo, hi, it);
  function viaClear(W, rules, netId, net, q, r, hole, lo, hi, ignore, selfOwner = -2) {
    if (ignore) return true;
    return insideOutline(W, q[0], q[1]) && !viaDenial(W, rules, net, q, r, hole, lo, hi) && discClear(W, rules, netId, net, q, r, lo, hi, selfOwner);
  }
  // viaClear for a via of the board, `it`, where it is moved to: its lands on the layers its hole meets there, the wall
  // of the hole on the others, and any back-drill bores against copper of every net.
  function movedViaClear(W, rules, netId, net, it, r, lo, hi, selfOwner) {
    const here = W.contactCopper.here(it, null), at = [it.x, it.y], hole = (it.drill || 0) / 2;
    const clear = (radius, a, b, bore = false) => discClear(W, rules, netId, net, at, radius, a, b, selfOwner, bore);
    if (!insideOutline(W, ...at) || viaDenial(W, rules, net, at, r, hole, lo, hi, it)) return false;
    const copperOk = !here ? clear(r, lo, hi) : here.map(layerIndex).every(l => clear(r, l, l)) &&
      WaffleLayers.holeBeyond(it, null, W.contactCopper(), here).map(layerIndex).every(l => clear(hole, l, l));
    return copperOk && WaffleResolvedLand.bores(it, null, W.contactCopper).every(({span, r: br}) => clear(br, span[0], span[1], true));
  }
  function discClear(W, rules, netId, net, q, r, lo, hi, selfOwner, bore = false) {
    const edge = rules.edgeClearance(net), max = rules.maxClearance?.() ?? Math.max(0,...W.netNames.map(n=>rules.clearance(net,n,layerName(lo))));
    const m = candidates(W, q[0], q[1], q[0], q[1], r + Math.max(edge,max), lo, hi, "via"), qb = W.qb;
    const via = {kind:"via", ck:bore ? "hole" : "via", net:bore ? "" : net, layer:"Multi", span:[lo,hi], diameter:2*r, at:q, box:[q[0]-r,q[1]-r,q[0]+r,q[1]+r]};
    const list = qb.slice(0, m);
    for (const f of list) {
      if (W.own[f] === selfOwner) continue;
      const n = W.net[f];
      if (!bore && n >= 0 && n === netId) continue;
      if (bore && (n === HOLE || n === BORE)) continue;
      let c;
      if (n === OUTLINE) c = edge;
      else if (n === KEEPOUT) c = 0;
      else if (rules.physical) {
        const other = featureSubject(W,f);
        if (!bore && n !== BORE && other.net && other.net === net) continue;
        c = rules.physical(via,other) ?? (bore ? rules.clearance(other.net,"",layerName(Math.max(lo,W.lo[f])))
          : openHole(W,f) ? rules.clearance(net,"",layerName(lo)) : n === HOLE ? -Infinity : 0);
      } else c = rules.clearance(bore ? "" : net, W.netName(n), layerName(Math.max(lo,W.lo[f])));
      if (fdist(W, f, q[0], q[1], q[0], q[1]) < r + c + arcMargin(W, f) - TOL) return false;
    }
    return true;
  }
  const S2 = Math.SQRT1_2;
  const STAGGER_DIRS = [[1, 0], [S2, S2], [0, 1], [-S2, S2], [-1, 0], [-S2, -S2], [0, -1], [S2, -S2]];
  const ORTHO_DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  function offsetPoint(origin, dir, distTarget) {
    let d = distTarget;
    for (let k = 0; k < 4; k++) {
      const p = [round6(origin[0] + dir[0] * d), round6(origin[1] + dir[1] * d)];
      if (Math.hypot(p[0] - origin[0], p[1] - origin[1]) >= distTarget) return p;
      d += 2e-6;
    }
    return [round6(origin[0] + dir[0] * d), round6(origin[1] + dir[1] * d)];
  }
  function staggerDirs(dirHint, corner) {
    const base = baseCorner(corner || "45");
    const pool = base === "90" ? ORTHO_DIRS : STAGGER_DIRS;
    const len = dirHint ? Math.hypot(dirHint[0], dirHint[1]) : 0;
    const u = len > 1e-9 ? [dirHint[0] / len, dirHint[1] / len] : [1, 0];
    const sorted = pool.slice().sort((a, b) => (b[0] * u[0] + b[1] * u[1]) - (a[0] * u[0] + a[1] * u[1]));
    if (base === "any" && len > 1e-9 && sorted.every(d => d[0] * u[0] + d[1] * u[1] < 1 - 1e-6)) sorted.unshift(u);
    return sorted;
  }
  const CLEAR_EPS = 2e-6;
  function holeGapFor(rules, net) {
    const hh = rules.ask?.(["holeToHole"], {net});
    return finite(hh?.gap) && hh.gap >= 0 ? hh.gap : 0;
  }
  function spanDia(sp, baseDia) {
    return sp?.parts ? Math.max(...sp.parts.map(p => p.extra?.diameter ?? baseDia)) : (sp?.extra?.diameter ?? baseDia);
  }
  function spanDrill(sp, baseDrill) {
    return sp?.parts ? Math.max(...sp.parts.map(p => p.extra?.drill ?? baseDrill)) : (sp?.extra?.drill ?? baseDrill);
  }
  function sameNetBoardVias(W, net) {
    const items = W?.board?.items;
    if (!items?.length) return null;
    const S = globalThis.WaffleViaStack, keys = S ? S.keysOf(W.board, null, W.defs) : null;
    const out = [];
    for (const i of items) {
      if (i.kind !== "via" || !(i.drill > 0) || (i.net || "") !== (net || "")) continue;
      const a = layerIndex(i.fromLayer ?? "Top"), b = layerIndex(i.toLayer ?? "Bottom");
      const microvia = S ? S.isMicrovia(i, keys) : i.microvia === true;
      out.push({x:i.x, y:i.y, drill:i.drill, lo:Math.min(a, b), hi:Math.max(a, b), microvia});
    }
    return out.length ? out : null;
  }
  function viaTooClose(existing, parts, baseDia, opt = {}) {
    const baseDrill = opt.baseDrill || 0, holeGap = opt.holeGap || 0, span = opt.span || null, boardVias = opt.boardVias || null;
    const allowStacked = opt.allowStacked !== false, minStagger = opt.minStagger || 0, maxStacked = opt.maxStacked || 2, net = opt.net;
    if (!existing?.length && !boardVias?.length) return false;
    for (const rp of parts) {
      const rx = rp.x, ry = rp.y, rd = rp.extra?.diameter ?? baseDia, rdl = rp.extra?.drill ?? baseDrill;
      const [rlo, rhi] = span ? partInterval(rp, span) : [rp.lo ?? 0, rp.hi ?? 127];
      const rMicro = !!(rp.extra?.microvia ?? span?.extra?.microvia);
      if (existing?.length) {
        for (const o of existing) {
          const sameNet = !net || !o.net || o.net === net;
          for (const op of o.parts || [o]) {
            const ox = finite(op.x) ? op.x : o.x, oy = finite(op.y) ? op.y : o.y;
            const od = op.extra?.diameter ?? o.diameter, odl = op.extra?.drill ?? o.drill ?? 0;
            const d = Math.hypot(rx - ox, ry - oy);
            if (d < Math.max(od, rd)) return true;
            const [olo, ohi] = partInterval(op, o);
            if (holeGap > 0 && rlo <= ohi && olo <= rhi && d < holeGap + (rdl + odl) / 2 - CLEAR_EPS) return true;
            if (sameNet && minStagger > 0 && rMicro && !!(op.extra?.microvia ?? o.extra?.microvia) && (rhi === olo || ohi === rlo) && d >= 1e-3 && d < minStagger - CLEAR_EPS) return true;
          }
        }
      }
      if (boardVias?.length) {
        for (const bv of boardVias) {
          if (rlo > bv.hi || bv.lo > rhi) continue;
          const d = Math.hypot(rx - bv.x, ry - bv.y);
          const touches = rhi === bv.lo || bv.hi === rlo;
          if (rMicro && bv.microvia) {
            if (d < 1e-3) {
              if (!allowStacked) return true;
              const ivs = [[rlo, rhi]];
              for (const q of parts) if (q !== rp && !!(q.extra?.microvia ?? span?.extra?.microvia) && Math.hypot(q.x - rx, q.y - ry) < 1e-3) ivs.push(span ? partInterval(q, span) : [q.lo ?? 0, q.hi ?? 127]);
              for (const b2 of boardVias) if (b2.microvia && Math.hypot(b2.x - rx, b2.y - ry) < 1e-3) ivs.push([b2.lo, b2.hi]);
              const seen = new Set([0]), stk = [0];
              while (stk.length) {
                const [a0, a1] = ivs[stk.pop()];
                for (let k = 0; k < ivs.length; k++) if (!seen.has(k) && ivs[k][0] <= a1 && a0 <= ivs[k][1]) { seen.add(k); stk.push(k); }
              }
              if (seen.size > maxStacked) return true;
              if (touches) continue;
            } else if (touches && minStagger > 0 && d < minStagger - CLEAR_EPS) return true;
          } else if (touches && d <= 1e-5) continue;
          if (holeGap > 0 && d < holeGap + (rdl + bv.drill) / 2 - CLEAR_EPS) return true;
        }
      }
    }
    return false;
  }
  function hdiLimitsFor(board, rules, net) {
    const hv = rules.ask?.(["hdiVias"], {net});
    const minStagger = finite(hv?.minStagger) && hv.minStagger > 0 ? hv.minStagger : 0;
    const maxStacked = Number.isInteger(hv?.maxStacked) && hv.maxStacked >= 1 ? hv.maxStacked : 2;
    const allowStacked = board?.hdi?.stacking !== "staggered"
      && rules.ask?.(["holeToHole"], {net})?.allowStackedMicrovias !== false
      && maxStacked >= 2;
    return {allowStacked, minStagger, maxStacked};
  }
  function previewVias(vias) {
    return vias.flatMap(v => (v.parts || [v]).map(p => ({
      x:finite(p.x) ? p.x : v.x, y:finite(p.y) ? p.y : v.y,
      diameter:p.extra?.diameter ?? v.extra?.diameter ?? v.diameter, drill:p.extra?.drill ?? v.extra?.drill ?? v.drill,
      fromLayer:p.fromLayer ?? v.fromLayer, toLayer:p.toLayer ?? v.toLayer,
      ...(v.net ? {net:v.net} : {})
    })));
  }
  // Exact intra-array clearance (copper on overlapping layers, hole-to-hole, bridge tracks) across multiple placed spans.
  function spansClear(rules, entries, v, opt = {}) {
    const clrGap = (a, b) => {
      if (rules.physical) {
        const g = rules.physical(a, b);
        if (g != null) return g;
      }
      return rules.clearance(a.net, b.net, a.layer === "Multi" ? layerName(Math.max(a.span[0], b.span[0])) : a.layer);
    };
    const partsOf = e => (e.placed.parts || [{x:e.placed.pos[0], y:e.placed.pos[1], extra:e.span.extra}]).map(p => ({
      x:finite(p.x) ? p.x : e.placed.pos[0], y:finite(p.y) ? p.y : e.placed.pos[1],
      d:p.extra?.diameter ?? e.span.extra?.diameter ?? v.diameter, drill:p.extra?.drill ?? e.span.extra?.drill ?? v.drill, span:partInterval(p, e.span)
    }));
    for (let i = 0; i < entries.length; i++) {
      const a = entries[i], pa = partsOf(a), la = a.placed.links || [], ha = holeGapFor(rules, a.net);
      for (let j = i + 1; j < entries.length; j++) {
        const b = entries[j], pb = partsOf(b), lb = b.placed.links || [], h2h = Math.max(ha, holeGapFor(rules, b.net));
        for (const p of pa) for (const q of pb) {
          const overlap = p.span[0] <= q.span[1] && q.span[0] <= p.span[1];
          if (!overlap) continue;
          const d = Math.hypot(p.x - q.x, p.y - q.y);
          if (h2h > 0 && d < (p.drill + q.drill) / 2 + h2h - CLEAR_EPS) return false;
          if (!opt.ignore) {
            const c = clrGap({kind:"via", ck:"via", net:a.net, layer:"Multi", span:p.span, diameter:p.d}, {kind:"via", ck:"via", net:b.net, layer:"Multi", span:q.span, diameter:q.d});
            if (d < (p.d + q.d) / 2 + c - CLEAR_EPS) return false;
          }
        }
        if (opt.ignore) continue;
        for (const [parts, netP, links, netL] of [[pa, a.net, lb, b.net], [pb, b.net, la, a.net]]) {
          for (const p of parts) for (const lk of links) {
            const li = layerIndex(lk.layer);
            if (li < p.span[0] || li > p.span[1]) continue;
            const c = clrGap({kind:"track", ck:"track", net:netL, layer:lk.layer, span:[li, li], width:lk.width}, {kind:"via", ck:"via", net:netP, layer:"Multi", span:p.span, diameter:p.d});
            if (Math.sqrt(pt2(p.x, p.y, lk.points[0][0], lk.points[0][1], lk.points[1][0], lk.points[1][1])) < p.d / 2 + lk.width / 2 + c - CLEAR_EPS) return false;
          }
        }
        for (const l1 of la) for (const l2 of lb) {
          if (l1.layer !== l2.layer) continue;
          const li = layerIndex(l1.layer);
          const c = clrGap({kind:"track", ck:"track", net:a.net, layer:l1.layer, span:[li, li], width:l1.width}, {kind:"track", ck:"track", net:b.net, layer:l2.layer, span:[li, li], width:l2.width});
          if (Math.sqrt(segSeg2(l1.points[0][0], l1.points[0][1], l1.points[1][0], l1.points[1][1], l2.points[0][0], l2.points[0][1], l2.points[1][0], l2.points[1][1])) < (l1.width + l2.width) / 2 + c - CLEAR_EPS) return false;
        }
      }
    }
    return true;
  }
  // Resolves a single, stacked, or staggered via span at `at`, placing staggered steps along `dirHint`
  // (or the closest clear octilinear direction) with connecting intermediate-layer copper segments.
  function placeSpan(W, rules, netId, net, v, at, span, dirHint, opt = {}) {
    const q0 = [round6(at[0]), round6(at[1])];
    const holeGap = holeGapFor(rules, net);
    const {allowStacked, minStagger, maxStacked} = hdiLimitsFor(W.board, rules, net);
    const boardVias = !opt.ignore && (holeGap > 0 || !allowStacked || minStagger > 0 || W.board?.hdi) ? sameNetBoardVias(W, net) : null;
    if (!span.staggered) {
      if (!viaFitsSpan(rules, net, v, q0, span)) return {ok:false, legalSize:false};
      if (!opt.ignore) {
        for (const p of span.parts || [span]) {
          const [lo, hi] = partInterval(p, span);
          const r = (p.extra?.diameter ?? v.diameter) / 2, hole = (p.extra?.drill ?? v.drill) / 2;
          if (!viaClear(W, rules, netId, net, q0, r, hole, lo, hi, false)) return {ok:false, legalSize:true, denial:viaDenial(W, rules, net, q0, r, hole, lo, hi)};
        }
      }
      const denied = opt.nextLayer ? denial(W, rules, net, opt.nextLayer, q0) : "";
      if (denied) return {ok:false, legalSize:true, denial:denied};
      const checkParts = (span.parts || [span]).map(p => ({...p, x:q0[0], y:q0[1]}));
      if (viaTooClose(opt.existingVias, checkParts, v.diameter, {baseDrill:v.drill, holeGap, span, boardVias, allowStacked, minStagger, maxStacked, net})) return {ok:false, legalSize:true, tooClose:true};
      return {ok:true, legalSize:true, pos:q0, end:q0, parts:span.parts ? checkParts : undefined, links:[]};
    }
    const basePitch = Math.max(span.staggerPitch || 0, minStagger || 0.25);
    const dirs = opt.dirs || staggerDirs(dirHint, opt.corner);
    let anyLegalSize = false, anyClear = false, deniedLayer = false, denied = "";
    for (const dir of dirs) {
      const resolved = [], links = [];
      let curPos = q0, prevStagger = 0, linkDenied = false;
      for (let i = 0; i < span.parts.length; i++) {
        const p = span.parts[i];
        if (i > 0 && p.stagger > prevStagger) {
          const [pb0, pb1] = partInterval(p, span);
          const touching = resolved.filter(q => {
            if (q.x !== curPos[0] || q.y !== curPos[1]) return false;
            const [qa0, qa1] = partInterval(q, span);
            return qa1 >= pb0 && pb1 >= qa0;
          });
          const d1 = touching.length ? Math.max(...touching.map(q => q.extra?.drill ?? v.drill)) : (span.parts[i - 1].extra?.drill ?? v.drill);
          const d2 = p.extra?.drill ?? v.drill;
          const stepPitch = Math.max(basePitch, holeGap > 0 ? holeGap + (d1 + d2) / 2 : 0);
          const nextPos = offsetPoint(curPos, dir, stepPitch);
          const link = denial(W, rules, net, p.linkLayer, curPos) || denial(W, rules, net, p.linkLayer, nextPos);
          if (link) { linkDenied = true; denied = link; break; }
          const lw = opt.widthOverride ? opt.width : rules.width(net, p.linkLayer, curPos).preferred;
          links.push({layer:p.linkLayer, points:[curPos, nextPos], width:lw, fixed:true});
          curPos = nextPos;
          prevStagger = p.stagger;
        }
        resolved.push({...p, x:curPos[0], y:curPos[1]});
      }
      if (linkDenied) {
        if (viaFitsSpan(rules, net, v, q0, span)) anyLegalSize = true;
        deniedLayer = true;
        continue;
      }
      if (!viaFitsSpan(rules, net, v, q0, {...span, parts:resolved})) continue;
      anyLegalSize = true;
      if (!opt.ignore) {
        let clear = true;
        for (const rp of resolved) {
          const [lo, hi] = partInterval(rp, span);
          const r = (rp.extra?.diameter ?? v.diameter) / 2, hole = (rp.extra?.drill ?? v.drill) / 2;
          if (!viaClear(W, rules, netId, net, [rp.x, rp.y], r, hole, lo, hi, false)) { clear = false; denied ||= viaDenial(W, rules, net, [rp.x, rp.y], r, hole, lo, hi); break; }
        }
        if (clear) {
          for (const lk of links) {
            if (!insideOutline(W, lk.points[0][0], lk.points[0][1]) || !insideOutline(W, lk.points[1][0], lk.points[1][1])) { clear = false; break; }
            const lc = makeContext(W, rules, {layer:lk.layer, hw:lk.width / 2, net:netId, netName:net, base:baseCorner(opt.corner || "45"), dirs:8});
            if (segmentHit(lc, lk.points[0][0], lk.points[0][1], lk.points[1][0], lk.points[1][1], true) >= 0) { clear = false; break; }
          }
        }
        if (!clear) continue;
      }
      anyClear = true;
      const next = opt.nextLayer ? denial(W, rules, net, opt.nextLayer, curPos) : "";
      if (next) { deniedLayer = true; denied = next; continue; }
      if (viaTooClose(opt.existingVias, resolved, v.diameter, {baseDrill:v.drill, holeGap, span, boardVias, allowStacked, minStagger, maxStacked, net})) continue;
      return {ok:true, legalSize:true, pos:q0, end:curPos, parts:resolved, links};
    }
    return {ok:false, legalSize:anyLegalSize, denial:denied, tooClose:anyClear && !deniedLayer};
  }
  // Same-net copper made redundant by the new route. A single track whose two ends lie on the route is
  // removed. So is a chain of tracks, joined end to end (exactly two tracks meet, nothing else) or through
  // vias that join exactly two tracks and no pad, whose two ends both touch the route or one of its vias
  // (`vias`: session via records, staggered `parts` included), with its interior vias, unless the chain
  // was already part of a closed loop (other copper joins its ends: rings stay), a same-net pour
  // outline overlaps it, it carries a length-tuning meander, or the net is in a differential pair.
  // A pad, a branch, or locked or shoved (`skip`) copper inside a chain keeps it.
  function loops(W, netId, added, skip, vias = []) {
    if (netId < 0 || !added.length) return [];
    const out = [];
    const routeVias = vias.flatMap(v => (v.parts || [v]).map(q => {
      const iv = q.fromLayer && q.toLayer ? copperInterval(q.fromLayer, q.toLayer) : null, own = iv && iv[0] >= 0;
      return {x:finite(q.x) ? q.x : v.x, y:finite(q.y) ? q.y : v.y, r:(q.extra?.diameter ?? v.diameter) / 2, lo:own ? iv[0] : v.lo, hi:own ? iv[1] : v.hi};
    }));
    const onLine = (p, li) => added.some(t => layerIndex(t.layer) === li && t.points.some((q, i) => i && pt2(p[0], p[1], t.points[i - 1][0], t.points[i - 1][1], q[0], q[1]) < 1e-10));
    const onRoute = (p, li) => onLine(p, li) || routeVias.some(v => v.lo <= li && li <= v.hi && Math.hypot(p[0] - v.x, p[1] - v.y) <= v.r + 1e-6);
    const touchesRoute = (f, li) => added.some(t => layerIndex(t.layer) === li && t.points.some((q, i) => i && fdist(W, f, t.points[i - 1][0], t.points[i - 1][1], q[0], q[1]) <= (t.width || 0) / 2 + 1e-4));
    const near = (p, r, lo, hi) => touching(W, p, r, lo, hi, netId);
    const free = o => { const rec = W.owners[o]; return !rec.parent && !rec.item.locked && !skip.has(rec.id); };
    const endsOf = o => { const p = W.owners[o].item.points; return [p[0], p[p.length - 1]]; };
    // Another same-net pad, via or track touching a track's interior (away from both ends).
    const branched = o => {
      const rec = W.owners[o], p = rec.item.points, li = layerIndex(rec.item.layer), hw = (rec.item.width || 0) / 2;
      for (let k = 1; k < p.length; k++) {
        const m = candidates(W, p[k - 1][0], p[k - 1][1], p[k][0], p[k][1], hw + 1e-4, li, li), list = W.qb.slice(0, m);
        for (const f of list) {
          const o2 = W.own[f];
          if (o2 < 0 || o2 === o || W.net[f] !== netId) continue;
          const rec2 = W.owners[o2];
          if (!rec2 || (rec2.kind !== "pad" && rec2.kind !== "via" && rec2.kind !== "track")) continue;
          if (fdist(W, f, p[k - 1][0], p[k - 1][1], p[k][0], p[k][1]) > hw + 1e-4) continue;
          if (fdist(W, f, p[0][0], p[0][1], p[0][0], p[0][1]) <= hw + 1e-4 || fdist(W, f, p[p.length - 1][0], p[p.length - 1][1], p[p.length - 1][0], p[p.length - 1][1]) <= hw + 1e-4) continue;
          if (rec2.kind === "track") {
            const tp = rec2.item.points, tli2 = layerIndex(rec2.item.layer);
            if (tp?.length >= 2 && onLine(tp[0], tli2) && onLine(tp[tp.length - 1], tli2)) continue;
            return true;
          }
          if (!touchesRoute(f, li)) return true;
        }
      }
      return false;
    };
    const usable = o => W.owners[o].kind === "track" && W.owners[o].item.points?.length >= 2 && free(o) && !branched(o);
    // The single-track rule: both ends on the route's own tracks.
    const single = o => { const [a, b] = endsOf(o), li = layerIndex(W.owners[o].item.layer); return onLine(a, li) && onLine(b, li) && dist(a, b) > 1e-6; };
    // Whether a via with lands on some layers of its span has one on a track's.
    const meets = (rec, k) => !rec.viaLands || W.owners[k].kind !== "track" || rec.viaLands.some(q => q.lo <= W.lo[W.owners[k].first] && W.lo[W.owners[k].first] <= q.hi);
    // Follows the chain from track o's end e to the route (drag-reroute.js chainFrom, through vias too).
    // Returns the end reached on the route ({p, li}), or null.
    function walkTo(o, e, pieces, via) {
      for (let guard = 0; guard < 256; guard++) {
        const li = layerIndex(W.owners[o].item.layer), p = endsOf(o)[e];
        if (onRoute(p, li)) return {p, li};
        const cs = near(p, 0, li, li).filter(k => k !== o), v = cs.find(k => W.owners[k].kind === "via");
        let next, at = p, r = 0;
        if (v != null) {
          const vr = W.owners[v], it = vr.item;
          if (!free(v) || via.includes(v)) return null;
          at = [it.x, it.y]; r = (finite(it.diameter) ? it.diameter : .6) / 2;
          const joined = near(at, r, vr.viaSpan?.[0] ?? W.lo[vr.first], vr.viaSpan?.[1] ?? W.hi[vr.first]).filter(k => k !== v && meets(vr, k));
          if (joined.length !== 2 || !joined.includes(o) || cs.some(k => k !== v && !joined.includes(k))) return null;
          next = joined.find(k => k !== o); via.push(v);
        } else if (cs.length === 1) next = cs[0];
        else return null;
        if (pieces.includes(next) || !usable(next)) return null;
        const [a, b] = endsOf(next), da = dist(a, at), db = dist(b, at);
        if (Math.min(da, db) > r + 1e-4) return null;   // the joint is in its interior: a branch
        pieces.push(next); o = next; e = da <= db ? 1 : 0;
      }
      return null;
    }
    // True when same-net copper other than `drop` already joins chain end a to end b: the chain was part of
    // a loop before this route. Too much copper to tell counts as joined.
    function joinedWithout(a, b, drop) {
      const goal = new Set(near(b.p, 0, b.li, b.li).filter(k => !drop.has(k)));
      const queue = near(a.p, 0, a.li, a.li).filter(k => !drop.has(k)), met = new Set(queue);
      for (let qi = 0; qi < queue.length; qi++) {
        if (goal.has(queue[qi]) || qi > 4096) return true;
        for (const o of joined(W, queue[qi])) if (!met.has(o) && !drop.has(o)) { met.add(o); queue.push(o); }
      }
      return false;
    }
    // Same-net pour outlines: polygon items, shelved ones too (the router world has no pours; fills can be stale).
    let pours = null;
    const pourList = () => pours ??= (W.board?.items || []).filter(i => i.kind === "polygon" && !i.cutout && i.net && i.net === W.netName(netId) && i.points?.length >= 3)
      .map(i => ({ring:i.points, li:i.layer === "Multi" ? -1 : layerIndex(i.layer), multi:i.layer === "Multi"})).filter(q => q.multi || q.li >= 0);
    const edgeHit = (a, b, ring) => ring.some((q, i) => { const r = ring[(i + 1) % ring.length]; return segSeg2(a[0], a[1], b[0], b[1], q[0], q[1], r[0], r[1]) < 1e-12; });
    const poured = o => {
      const rec = W.owners[o], it = rec.item;
      if (rec.kind === "via") {
        const lo = rec.viaSpan?.[0] ?? W.lo[rec.first], hi = rec.viaSpan?.[1] ?? W.hi[rec.first];
        return pourList().some(q => (q.multi || q.li >= lo && q.li <= hi) && inRingAt(it.x, it.y, q.ring));
      }
      const li = layerIndex(it.layer), list = pourList().filter(q => q.multi || q.li === li);
      return list.some(q => it.points.some((p, k) => inRingAt(p[0], p[1], q.ring) || k && edgeHit(it.points[k - 1], p, q.ring)));
    };
    const tuned = o => meanderTrack(W.board, W.owners[o].item);
    const pairNet = !!pairsOf(W)?.has(netId), seen = new Set();
    for (const t of added) {
      const li = layerIndex(t.layer);
      for (let i = 1; i < t.points.length; i++) {
        const a = t.points[i - 1], b = t.points[i], m = candidates(W, a[0], a[1], b[0], b[1], 1e-4, li, li), qb = W.qb;
        const list = qb.slice(0, m);
        for (const f of list) {
          const o = W.own[f]; if (o < 0 || seen.has(o) || W.net[f] !== netId) continue; seen.add(o);
          if (!usable(o)) continue;
          if (single(o)) { out.push(W.owners[o].id); continue; }
          const pieces = [o], via = [], e0 = walkTo(o, 0, pieces, via), e1 = e0 && walkTo(o, 1, pieces, via), chain = [...pieces, ...via];
          for (const k of pieces) seen.add(k);
          // Otherwise only the single-track rule applies, piece by piece (as before chains).
          if (e1 && dist(e0.p, e1.p) > 1e-6 && !pairNet && !chain.some(k => poured(k) || W.owners[k].kind === "track" && tuned(k)) &&
              !joinedWithout(e0, e1, new Set(chain))) for (const k of chain) out.push(W.owners[k].id);
          else for (const k of pieces) if (single(k)) out.push(W.owners[k].id);
        }
      }
    }
    return out;
  }
  // Same-net owners (other than `self`) whose copper comes within r of p on layers lo..hi. The contact
  // query of loops() and drag-reroute.js (chainFrom) and the joints of slideSession().
  function touching(W, p, r, lo, hi, net, self = -1) {
    const m = candidates(W, p[0], p[1], p[0], p[1], r + 1e-3, lo, hi), list = W.qb.slice(0, m), found = [];
    for (const f of list) { const o = W.own[f]; if (o >= 0 && o !== self && W.net[f] === net && !found.includes(o) && fdist(W, f, p[0], p[1], p[0], p[1]) <= r + 1e-4) found.push(o); }
    return found;
  }
  // Whether features f and g come within gap of each other.
  function touch(W, f, g, gap = 1e-4) {
    if (W.kind[g] !== 0) [f, g] = [g, f];
    const meets = (ax, ay, bx, by) => fdist(W, f, ax, ay, bx, by) <= W.r[g] + gap;
    if (W.kind[g] === 0) return meets(W.ax[g], W.ay[g], W.bx[g], W.by[g]);
    const o = W.poff[g], n = 2 * W.plen[g], pv = W.pv;
    for (let k = 0; k < n; k += 2) if (meets(pv[o + k], pv[o + k + 1], pv[o + (k + 2) % n], pv[o + (k + 2) % n + 1])) return true;
    return fdist(W, g, W.ax[f], W.ay[f], W.ax[f], W.ay[f]) <= 0;   // f lies inside g
  }
  // Same-net owners whose copper comes within gap of owner o's.
  function joined(W, o, gap = 1e-4) {
    const rec = W.owners[o], found = new Set(), own = W.scene.dyn.get(o) || Array.from({length:rec.count}, (_, k) => rec.first + k);
    for (const f of own) {
      if (W.dead[f] || W.net[f] !== rec.net) continue;
      const cx = (W.x0[f] + W.x1[f]) / 2, cy = (W.y0[f] + W.y1[f]) / 2, rad = Math.hypot(W.x1[f] - W.x0[f], W.y1[f] - W.y0[f]) / 2;
      for (const g of W.qb.slice(0, candidates(W, cx, cy, cx, cy, rad + gap, W.lo[f], W.hi[f])))
        if (W.own[g] >= 0 && W.own[g] !== o && !found.has(W.own[g]) && W.net[g] === rec.net && touch(W, f, g, gap)) found.add(W.own[g]);
    }
    return found;
  }
  // The copper that path pts (half width hw, layer li) of net `net` touches: owners of that net and of no net (of any
  // net, for a path of none), but those in `own`.
  function touchedBy(W, pts, hw, li, net, own, gap = 0) {
    const found = new Set();
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i], m = candidates(W, a[0], a[1], b[0], b[1], hw + 1e-3, li, li);
      for (let k = 0; k < m; k++) {
        const f = W.qb[k], o = W.own[f], n = W.net[f];
        if (o < 0 || n < NONET || n !== net && n !== NONET && net !== NONET || own.has(o) || found.has(o)) continue;
        if (fdist(W, f, a[0], a[1], b[0], b[1]) <= hw + gap) found.add(o);
      }
    }
    return found;
  }
  // Length-tuning meanders (length-tuning.js tags their tracks, or lists them on the board).
  function meanderTrack(board, it) {
    const L = globalThis.WaffleLength;
    if (typeof it.groupId === "string" && it.groupId.startsWith("meander:")) return true;
    if (L?.meanderOfItem) { try { return !!L.meanderOfItem(board, it); } catch { return true; } }
    return (board?.lengthTuning?.meanders || []).some(d => d.source?.trackId === it.id || d.source?.partnerTrackId === it.id || d.source?.itemIds?.includes?.(it.id));
  }
  // Clearance outlines of copper near p, for the Altium-style boundary display.
  function boundaries(ctx, p, radius) {
    const W = ctx.W, m = candidates(W, p[0], p[1], p[0], p[1], radius, ctx.li, ctx.li), qb = W.qb, out = [];
    for (let i = 0; i < m && out.length < 64; i++) {
      const f = qb[i], req = required(ctx, f);
      if (req < 0 || W.own[f] < 0) continue;
      const grow = req - ctx.hw;
      if (W.kind[f] === 0) out.push({a:[W.ax[f], W.ay[f]], b:[W.bx[f], W.by[f]], r:W.r[f] + grow});
      else { const pts = []; for (let k = 0, o = W.poff[f]; k < W.plen[f]; k++) pts.push([W.pv[o + 2 * k], W.pv[o + 2 * k + 1]]); out.push({points:pts, r:W.r[f] + grow}); }
    }
    return out;
  }

  // ---------------------------------------------------------------- headless routing
  // Point-to-point route on one layer (or several with vias). Walkaround first,
  // then a grid A* fallback; both validated with exact clearance checks.
  function route(board, defs, o = {}) {
    const t0 = now(), rules = rulesFor(board, o.rules, o.project, defs), W = worldFor(board, defs, o.holes !== undefined ? o : {...o, holes:rules.holes});
    const layers = o.layers && o.layers.length ? o.layers : [o.layer || "Top"];
    const net = o.net || "";
    const method = o.method || "auto";
    let r = {status:"skipped", end:o.from};
    let s = null;
    if (method !== "grid") {
      s = begin(board, defs, {...o, world:W, layer:layers[0], start:o.from, mode:o.mode === "ignore" ? "ignore" : "walkaround", corner:o.corner || "45", halos:false, moveBudgetMs:o.walkBudgetMs || 40});
      r = s.move(o.to);
    }
    const arrived = s && Math.hypot(r.end[0] - o.to[0], r.end[1] - o.to[1]) < 1e-6 && (r.status === "ok");
    let walked = null;
    if (arrived) {
      s.click();
      const plan = s.commit({gloss:o.gloss, glossEffort:"strong", makeId:o.makeId, removeLoops:o.removeLoops});
      walked = {ok:true, method:"walkaround", plan, points:plan.add[0]?.points || [], length:plan.length, ms:now() - t0};
      // Hull walking is local; a long detour is worth a global grid search.
      const direct = Math.hypot(o.to[0] - o.from[0], o.to[1] - o.from[1]);
      if (method === "walkaround" || o.fallback === false || walked.length <= 1.25 * direct + 2) return walked;
    } else if (s) s.cancel();
    if (!walked && (o.fallback === false || method === "walkaround")) return {ok:false, method:"walkaround", status:r.status, ms:now() - t0};
    let g = gridRoute(W, rules, {...o, layers, net});
    if (!g.ok && layers.length > 1 && !o.viaInPad) g = gridRoute(W, rules, {...o, layers, net, viaOnPads:true});   // better than no route
    if (!g.ok) return walked ? {...walked, ms:now() - t0} : {ok:false, method:"grid", status:g.status || "blocked", ms:now() - t0};
    if (walked) {
      let gl = 0; for (const leg of g.legs) gl += pathLength(leg.points);
      gl += g.vias.length * 2;
      if (walked.length <= gl) return {...walked, ms:now() - t0};
    }
    const idOf = o.makeId || newId, add = [];
    for (const leg of g.legs) {
      const points = trackPoints(leg.points);
      if (points.length > 1) add.push({id:idOf(), kind:"track", points, width:leg.width ?? g.width, layer:leg.layer, net});
    }
    for (const v of g.vias) add.push(...viaItems(v, idOf, net));
    let length = 0; for (const t of add) if (t.points) length += pathLength(t.points);
    return {ok:true, method:"grid", plan:{add, remove:[], modify:[]}, points:g.legs.length === 1 ? add[0]?.points || [] : null, legs:g.legs, vias:g.vias, length, ms:now() - t0};
  }
  // Binary min-heap of numeric priority and nonnegative routing state.
  function routeHeap(capacity = 1024) {
    const initialCapacity = Number.isSafeInteger(capacity) ? Math.max(1, capacity) : 1;
    let priorities = new Float64Array(initialCapacity), states = new Int32Array(initialCapacity);
    let length = 0;

    function push(priority, state) {
      if (length >= priorities.length) {
        const grownPriorities = new Float64Array(priorities.length * 2);
        grownPriorities.set(priorities);
        priorities = grownPriorities;
        const grownStates = new Int32Array(states.length * 2);
        grownStates.set(states);
        states = grownStates;
      }
      let index = length++;
      while (index > 0) {
        const parent = (index - 1) >> 1;
        if (priorities[parent] <= priority) break;
        priorities[index] = priorities[parent];
        states[index] = states[parent];
        index = parent;
      }
      priorities[index] = priority;
      states[index] = state;
    }

    function pop() {
      if (!length) return -1;
      const result = states[0], priority = priorities[--length], state = states[length];
      let index = 0;
      while (true) {
        let child = 2 * index + 1;
        if (child >= length) break;
        if (child + 1 < length && priorities[child + 1] < priorities[child]) child++;
        if (priorities[child] >= priority) break;
        priorities[index] = priorities[child];
        states[index] = states[child];
        index = child;
      }
      priorities[index] = priority;
      states[index] = state;
      return result;
    }

    return {push, pop};
  }

  // Sets mask cells of grid {x0, y0, x1, y1, pitch, nx, ny} to `value` where ctx's copper centre (half width plus
  // `extra`) on layer li would break a clearance, inflated by the cell half diagonal so a free cell is free all over.
  // With nearCells, cells up to that many cells further that are still 0 become 2 (spacing for the suggestion costs).
  // target: what the mask is for ("track" or "via"); keep-outs that allow it are left out (model keepoutBlocks).
  function stampCells(W, ctx, li, target, grid, extra, mask, value, nearCells = 0) {
    const {x0, y0, x1, y1, pitch, nx, ny} = grid, slack = pitch * Math.SQRT1_2;
    const m = candidates(W, (x0 + x1) / 2, y0, (x0 + x1) / 2, y1, (x1 - x0) / 2 + ctx.reach + extra + pitch, li, li, target);
    // required() may query the world again (rules.physical), which refills W.qb.
    const list = W.qb.slice(0, m);
    for (const f of list) {
      const req = required(ctx, f); if (req < 0) continue;
      const lim = req + extra + slack, reach = lim + nearCells * pitch;
      const cx0 = Math.max(0, Math.floor((W.x0[f] - reach - x0) / pitch)), cx1 = Math.min(nx - 1, Math.ceil((W.x1[f] + reach - x0) / pitch));
      const cy0 = Math.max(0, Math.floor((W.y0[f] - reach - y0) / pitch)), cy1 = Math.min(ny - 1, Math.ceil((W.y1[f] + reach - y0) / pitch));
      for (let y = cy0; y <= cy1; y++) {
        const py = y0 + y * pitch, row = y * nx;
        for (let x = cx0; x <= cx1; x++) {
          const k = row + x; if (mask[k] === value) continue;
          const px = x0 + x * pitch, d = fdist(W, f, px, py, px, py);
          if (d < lim) mask[k] = value;
          else if (nearCells && d < reach && mask[k] === 0) mask[k] = 2;
        }
      }
    }
  }
  // Weighted A* (Hart, Nilsson and Raphael 1968; weight epsilon after Pohl 1970) over the (cell, layer) states of a
  // raster G {nx, ny, N, L, pitch, x0, y0, blocked, near}; the grid router and Route Suggestions differ only in P.
  // Turn costs are approximate: the heading is not part of the state, so a cell keeps the heading of its cheapest
  // arrival. Exact turns need (cell, layer, heading) states: about 5x the expansions and 117 instead of 14 bytes a cell.
  // It has no work budget: it closes each (cell, layer) state at most once, and its callers cap the cells. Its
  // expansions count on the work clock, and the real-time backstop stops it ({timeout:true}).
  // P: layerMul and dirPref per layer, dir (cost against the preferred direction), near (per mm next to copper),
  // turn[t] (cost of a turn of t x 45 degrees; Infinity forbids it), ortho, epsilon, exitAxis/exit and
  // fanCentre/fan (start preferences), viaOK(l, k, cell) and viaCost(l, k) (null viaOK: no layer changes).
  const DX = [1, 1, 0, -1, -1, -1, 0, 1], DY = [0, 1, 1, 1, 0, -1, -1, -1];
  // scratch {S}: the caller's search arrays (14 bytes a state), grown to fit and reused across calls. Only a caller with
  // a bounded grid should keep one (Route Suggestions); without it the arrays are the call's own and go when it returns.
  function gridSearch(G, P, starts, goals, scratch = {S:0}) {
    const {nx, ny, N, L, pitch, blocked, near} = G, S = N * L, B = scratch;
    if (S > B.S) { B.S = S; B.g = new Float64Array(S); B.parent = new Int32Array(S); B.closed = new Uint8Array(S); B.inDir = new Int8Array(S); }
    B.g.fill(Infinity, 0, S); B.parent.fill(-1, 0, S); B.closed.fill(0, 0, S); B.inDir.fill(-1, 0, S);
    const g = B.g, parent = B.parent, closed = B.closed, inDir = B.inDir;
    const goalCell = goals.cell, goalLayer = new Uint8Array(L); for (const l of goals.layers) goalLayer[l] = 1;
    const gx = goalCell % nx, gy = (goalCell - gx) / nx, ortho = P.ortho, eps = P.epsilon;
    const h = c => { const x = c % nx, y = (c - x) / nx, dx = Math.abs(x - gx), dy = Math.abs(y - gy); return pitch * (ortho ? dx + dy : Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy)) * eps; };
    const {push, pop} = routeHeap(4096);
    for (const l of starts.layers) { const s0 = l * N + starts.cell; g[s0] = 0; push(h(starts.cell), s0); }
    const layerMul = P.layerMul, dirPref = P.dirPref, wDir = P.dir, wNear = P.near * pitch, turnCost = P.turn;
    const exitAxis = P.exitAxis, wExit = P.exit, fanCentre = P.fanCentre, wFan = P.fan;
    const sx = starts.cell % nx, sy = (starts.cell - sx) / nx;
    const sdx = fanCentre ? sx * pitch + G.x0 - fanCentre[0] : 0, sdy = fanCentre ? sy * pitch + G.y0 - fanCentre[1] : 0, sR = Math.hypot(sdx, sdy);
    let goal = -1, expanded = 0;
    for (let st = pop(); st >= 0; st = pop()) {
      if (closed[st]) continue; closed[st] = 1;
      const l = (st / N) | 0, cell = st - l * N;
      if (cell === goalCell && goalLayer[l]) { goal = st; break; }
      if ((++expanded & 255) === 0) { work += 256 * GRID_WORK; clock(); if (capOut) { goal = -2; break; } }
      const cx = cell % nx, cy = (cell - cx) / nx, pd = inDir[st], gs = g[st], mul = layerMul[l], pref = dirPref[l];
      for (let d = 0; d < 8; d++) {
        if (ortho && (d & 1)) continue;
        const x = cx + DX[d], y = cy + DY[d]; if (x < 0 || y < 0 || x >= nx || y >= ny) continue;
        const nc = y * nx + x, ns = l * N + nc;
        if (blocked[ns] || closed[ns]) continue;
        if ((d & 1) && blocked[l * N + cy * nx + x] && blocked[l * N + y * nx + cx]) continue;
        let turn = 0;
        if (pd >= 0 && pd < 8 && pd !== d) { const a = Math.abs(pd - d); turn = turnCost[a > 4 ? 8 - a : a]; }
        let step = pitch * ((d & 1) ? Math.SQRT2 : 1) * mul;
        if (pref) { const along = pref === 1 ? (d === 0 || d === 4) : (d === 2 || d === 6); if (!along) step *= 1 + ((d & 1) ? wDir * 0.5 : wDir); }
        let cost = gs + step + turn + (near && near[ns] ? wNear : 0);
        if (exitAxis && cell === starts.cell) { const ax = DX[d] * exitAxis[0] + DY[d] * exitAxis[1]; if (Math.abs(ax) < 0.9 * Math.hypot(DX[d], DY[d])) cost += wExit; }
        if (cost < g[ns]) { g[ns] = cost; parent[ns] = st; inDir[ns] = d; push(cost + h(nc), ns); }
      }
      if (P.viaOK) for (let k = 0; k < L; k++) {
        if (k === l) continue;
        const ns = k * N + cell; if (blocked[ns] || closed[ns]) continue;
        if (!P.viaOK(l, k, cell)) continue;
        let cost = gs + P.viaCost(l, k);
        if (fanCentre && wFan && sR > 1e-6) { const vx = cx * pitch + G.x0 - fanCentre[0], vy = cy * pitch + G.y0 - fanCentre[1]; if (Math.hypot(vx, vy) < sR) cost += wFan; }
        if (cost < g[ns]) { g[ns] = cost; parent[ns] = st; inDir[ns] = 8; push(cost + h(cell), ns); }
      }
    }
    work += (expanded & 255) * GRID_WORK;
    if (goal < 0) return {states:null, expanded, timeout:goal === -2};
    const states = []; for (let s = goal; s >= 0; s = parent[s]) states.push(s);
    states.reverse();
    return {states, cost:g[goal], expanded};
  }

  // Rasterizes only copper layers actually spanned by at least one (a, b) via span, stamping
  // directly into a shared mask (when all spans match) or per-layer masks (for HDI / blind vias).
  function rasterViaLayers(W, rules, opts) {
    const layers = opts.layers || [], L = layers.length;
    const x0 = opts.box ? opts.box[0] : opts.x0, y0 = opts.box ? opts.box[1] : opts.y0;
    const x1 = opts.box ? opts.box[2] : opts.x1, y1 = opts.box ? opts.box[3] : opts.y1;
    const pitch = opts.pitch, nx = opts.nx ?? (Math.ceil((x1 - x0) / pitch) + 1), ny = opts.ny ?? (Math.ceil((y1 - y0) / pitch) + 1), N = nx * ny;
    const net = opts.net || "", netId = opts.netId ?? (W.netIds.has(net) ? W.netIds.get(net) : net ? 1e9 : NONET);
    const via = opts.via || rules.via(net, opts.viaStyle);
    const base = baseCorner(opts.corner || "45"), margin = opts.margin || 0;
    const invert = !!opts.invert, blockedVal = invert ? 0 : 1;
    const net2Opts = opts.net2Name != null ? {net2:opts.net2 ?? (W.netIds.get(opts.net2Name) ?? -99), net2Name:opts.net2Name} : {};
    const allCopper = [...new Set([...copperLayers(W.board, W.defs), ...layers])].map(name => ({name, li:layerIndex(name)})).filter(x => x.li >= 0);
    const routedSet = new Set(layers);
    const spans = new Map(), layerEntries = new Map();
    let singleSpanKey = null, allSameSpan = true;
    for (let a = 0; a < L; a++) for (let b = a + 1; b < L; b++) {
      if (opts.legalTransition && !opts.legalTransition[a][b] && !opts.legalTransition[b][a]) continue;
      const sp = viaSpan(W.board, layers[a], layers[b], opts.hints);
      const parts = viaParts(sp, via);
      const spKey = parts.map(p => p.lo + ":" + p.hi + ":" + p.diameter).join("|");
      if (singleSpanKey === null) singleSpanKey = spKey;
      else if (singleSpanKey !== spKey) allSameSpan = false;
      const touched = [];
      for (const pt of parts) {
        const r = pt.diameter / 2 + margin;
        for (const cl of allCopper) {
          if (cl.li < pt.lo || cl.li > pt.hi) continue;
          if (opts.extraOnly && routedSet.has(cl.name)) continue;
          const lk = cl.li + ":" + Math.round(r * 1e6);
          if (!layerEntries.has(lk)) layerEntries.set(lk, {li:cl.li, name:cl.name, r, mask:null});
          if (!touched.includes(lk)) touched.push(lk);
        }
      }
      const info = {sp, parts, keys:touched, region:null};
      spans.set(a * 128 + b, info);
      spans.set(b * 128 + a, info);
    }
    const useShared = !opts.perLayer && !opts.extraOnly && allSameSpan;
    const shared = useShared ? new Uint8Array(N).fill(invert ? 1 : 0) : null;
    const extra = [];
    for (const entry of layerEntries.values()) {
      const mask = shared || new Uint8Array(N).fill(invert ? 1 : 0);
      const vc = makeContext(W, rules, {layer:entry.name, hw:entry.r, net:netId, netName:net, base, dirs:8, ...net2Opts});
      if (vc.subject) {
        vc.subject.kind = "via"; vc.subject.ck = "via"; vc.subject.diameter = entry.r * 2;
        if (vc.partner) { vc.partner.kind = "via"; vc.partner.ck = "via"; vc.partner.diameter = entry.r * 2; }
      }
      stampCells(W, vc, entry.li, "via", {x0, y0, x1, y1, pitch, nx, ny}, 0, mask, blockedVal);
      entry.mask = mask;
      if (!routedSet.has(entry.name)) extra.push({li:entry.li, layer:entry.name, r:entry.r, mask, ...(invert ? {free:mask} : {})});
    }
    // Board regions and bends: one more mask per span, from the layers it ends on.
    const regionMasks = new Map();
    if (W.limits) for (const info of new Set(spans.values())) {
      const {parts} = info;
      const key = parts.map(p => [p.lo, p.hi, p.diameter, p.drill].join(":")).join("|");
      if (!regionMasks.has(key)) {
        const mask = shared || new Uint8Array(N).fill(invert ? 1 : 0);
        for (const p of parts) W.limits.stamp(regionVias(W, rules, net, p.lo, p.hi), p.diameter / 2 + margin, p.drill / 2 + margin, {x0, y0, pitch, nx, ny}, mask, blockedVal);
        regionMasks.set(key, mask);
      }
      info.region = regionMasks.get(key);
    }
    if (opts.noViaAt?.length) {
      const rad = finite(opts.noViaRadius) ? opts.noViaRadius : via.diameter + (rules.clearance(net, "", layers[0]) || 0.2);
      const masksToBlock = shared ? [shared] : [...layerEntries.values()].map(e => e.mask);
      for (const p of opts.noViaAt) {
        const cx0 = Math.max(0, Math.floor((p[0] - rad - x0) / pitch)), cx1 = Math.min(nx - 1, Math.ceil((p[0] + rad - x0) / pitch));
        const cy0 = Math.max(0, Math.floor((p[1] - rad - y0) / pitch)), cy1 = Math.min(ny - 1, Math.ceil((p[1] + rad - y0) / pitch));
        for (let y = cy0; y <= cy1; y++) {
          const py = y0 + y * pitch, row = y * nx;
          for (let x = cx0; x <= cx1; x++) {
            if (Math.hypot(x0 + x * pitch - p[0], py - p[1]) < rad) {
              for (const m of masksToBlock) m[row + x] = blockedVal;
            }
          }
        }
      }
    }
    // A via on a surface pad of its own net draws the solder off it.
    if (opts.clearOfPads) for (const rec of W.owners) if (rec.kind === "pad" && rec.net === netId) for (let f = rec.first; f < rec.first + rec.count; f++) {
      if (W.lo[f] !== W.hi[f] || W.x1[f] + via.diameter < x0 || W.x0[f] - via.diameter > x1 || W.y1[f] + via.diameter < y0 || W.y0[f] - via.diameter > y1) continue;
      for (let y = Math.max(0, Math.floor((W.y0[f] - via.diameter - y0) / pitch)); y < ny && y0 + y * pitch < W.y1[f] + via.diameter; y++)
        for (let x = Math.max(0, Math.floor((W.x0[f] - via.diameter - x0) / pitch)); x < nx && x0 + x * pitch < W.x1[f] + via.diameter; x++) {
          const at = [x0 + x * pitch, y0 + y * pitch];
          if (fdist(W, f, ...at, ...at) < via.diameter / 2) for (const m of shared ? [shared] : [...layerEntries.values()].map(e => e.mask)) m[y * nx + x] = blockedVal;
        }
    }
    const spanMasks = new Map();
    for (const [k, info] of spans) spanMasks.set(k, shared ? [shared] : [...info.keys.map(lk => layerEntries.get(lk).mask), ...(info.region ? [info.region] : [])]);
    const isBlocked = (a, b, cell) => {
      if (shared) return shared[cell] === blockedVal;
      const list = spanMasks.get(a * 128 + b);
      if (!list) return false;
      for (let i = 0; i < list.length; i++) if (list[i][cell] === blockedVal) return true;
      return false;
    };
    return {shared, masks:layerEntries, extra, spans, isBlocked, spannedCount:layerEntries.size};
  }

  // Drops the layers (indices into `layers`) a board region does not have at a route's end; with none left, says why.
  function regionTerminal(W, layers, ends, at) {
    const why = ends.map(l => W.limits.denial(layers[l], at)), left = ends.filter((_, i) => !why[i]);
    if (!left.length) return why[0];
    ends.splice(0, ends.length, ...left);
    return "";
  }
  function gridRoute(W, rules, o) {
    const span = globalThis.WaffleDiagnostics?.performance?.begin("routing", "build");
    // A corridor: cells outside it are blocked (searchGrid) and its edges are walls on every searched
    // layer, added here unless the caller's scene already holds them (keepScene) and dropped after.
    const corridor = o.corridor == null ? null : corridorRing(o.corridor);
    if (o.corridor != null && (!corridor || !inRingAt(o.from[0], o.from[1], corridor) || !inRingAt(o.to[0], o.to[1], corridor))) return {ok:false, status:corridor ? "outside the corridor" : "invalid corridor"};
    if (corridor) o = {...o, corridor};
    const walls = corridor && !o.keepScene;
    if (walls) { W.scene.reset(); for (const l of o.layers) { const li = layerIndex(l); corridorWalls(W, corridor, li, li); } o = {...o, keepScene:true}; }
    try { return span ? span.run(searchGrid, W, rules, o) : searchGrid(W, rules, o); }
    finally { if (walls) W.scene.reset(); }
  }
  function searchGrid(W, rules, o) {
    if (!o.keepScene) W.scene.reset();
    const net = o.net || "", netId = W.netIds.has(net) ? W.netIds.get(net) : net ? 1e9 : NONET;
    const layers = o.layers, L = layers.length, width = finite(o.width) ? o.width : rules.width(net, layers[0], o.from).preferred, hw = width / 2;
    const via = rules.via(net,o.viaStyle);
    const ctxs = layers.map(l => makeContext(W, rules, {layer:l, hw, net:netId, netName:net, base:baseCorner(o.corner || "45"), dirs:8}));
    for (const c of ctxs) c.until = clock() + (o.budgetMs || 250);
    const from = o.from, to = o.to, span = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const margin = finite(o.margin) ? o.margin : Math.max(3, span * 0.5);
    let x0 = Math.min(from[0], to[0]) - margin, y0 = Math.min(from[1], to[1]) - margin, x1 = Math.max(from[0], to[0]) + margin, y1 = Math.max(from[1], to[1]) + margin;
    const maxClr = Math.max(...ctxs.map(c => c.maxClr));
    let pitch = finite(o.pitch) ? o.pitch : Math.min(0.5, Math.max(0.05, (width + maxClr) / 4));
    while (((x1 - x0) / pitch) * ((y1 - y0) / pitch) * L > (o.maxCells || 1.2e6)) pitch *= 1.25;
    const nx = Math.ceil((x1 - x0) / pitch) + 1, ny = Math.ceil((y1 - y0) / pitch) + 1, N = nx * ny;
    const blocked = new Uint8Array(N * L);
    const cellX = i => x0 + (i % nx) * pitch, cellY = i => y0 + Math.floor(i / nx) * pitch;
    for (let l = 0; l < L; l++) stampCells(W, ctxs[l], layerIndex(layers[l]), "track", {x0, y0, x1, y1, pitch, nx, ny}, 0, blocked.subarray(l * N, (l + 1) * N), 1);
    const off = offArea(W, o.corridor, x0, y0, pitch, nx, ny);
    if (off) for (let k = 0; k < N; k++) if (off[k]) for (let l = 0; l < L; l++) blocked[l * N + k] = 1;
    let viaGrid = null;
    const hints = hdiRuleHints(rules, net, W.defs, o);
    const legalTransition = Array.from({length:L}, () => new Uint8Array(L));
    let anyViaLegal = false, gridViaDia = via.diameter;
    if (L > 1) {
      for (let a = 0; a < L; a++) for (let b = 0; b < L; b++) if (a !== b) {
        const sp = viaSpan(W.board, layers[a], layers[b], hints);
        if (viaFitsSpan(rules, net, via, o.from, sp)) {
          legalTransition[a][b] = 1;
          anyViaLegal = true;
          gridViaDia = Math.min(gridViaDia, spanDia(sp, via.diameter));
        }
      }
    }
    if (L > 1 && anyViaLegal) {
      viaGrid = rasterViaLayers(W, rules, {
        layers, x0, y0, x1, y1, nx, ny, pitch, net, netId, via, corner:o.corner, hints, legalTransition,
        noViaAt:o.viaInPad ? null : [o.from, o.to], clearOfPads:!o.viaInPad && !o.viaOnPads,
        noViaRadius:gridViaDia + Math.max(...ctxs.map(c => c.clr[NONET + NET0]))
      });
    }
    const cellOf = p => Math.max(0, Math.min(ny - 1, Math.round((p[1] - y0) / pitch))) * nx + Math.max(0, Math.min(nx - 1, Math.round((p[0] - x0) / pitch)));
    const sCell = cellOf(from), gCell = cellOf(to);
    // Terminal layers: where the net's copper is at each end (else the requested layers).
    const onCopper = p => [...Array(L).keys()].filter(l => sameNetAt(W, netId, layerIndex(layers[l]), p, null));
    let startLs = o.fromLayer ? [layers.indexOf(o.fromLayer)] : onCopper(from);
    if (!startLs.length || startLs[0] < 0) startLs = [Math.max(0, layers.indexOf(o.layer || layers[0]))];
    let goalLayers = o.toLayer ? [layers.indexOf(o.toLayer)] : onCopper(to);
    if (!goalLayers.length || goalLayers[0] < 0) goalLayers = [...Array(L).keys()];
    if (W.limits) {
      const why = regionTerminal(W, layers, startLs, from) || regionTerminal(W, layers, goalLayers, to);
      if (why) return {ok:false, status:why};
    }
    // Terminals sit on our own copper, possibly inside a conservative inflation.
    const free = (cell, l) => { blocked[l * N + cell] = 0; };
    for (const l of startLs) free(sCell, l); for (const l of goalLayers) free(gCell, l);
    const turn = pitch * 0.4, viaCost = finite(o.viaCost) ? o.viaCost : 3 + 4 * via.diameter;
    const P = {layerMul:new Float64Array(L).fill(1), dirPref:new Int8Array(L), dir:0, near:0, turn:[0, turn, turn, turn, turn], ortho:baseCorner(o.corner || "45") === "90", epsilon:1,
      viaOK:anyViaLegal && viaGrid ? (l, k, cell) => legalTransition[l][k] && (viaGrid.shared ? !viaGrid.shared[cell] : !viaGrid.isBlocked(l, k, cell)) : null, viaCost:() => viaCost};
    const res = gridSearch({nx, ny, N, L, pitch, x0, y0, blocked, near:null}, P, {cell:sCell, layers:startLs}, {cell:gCell, layers:goalLayers});
    if (!res.states) return {ok:false, status:"no path", expanded:res.expanded};
    const states = res.states, expanded = res.expanded;
    const legs = [], vias = [];
    let cur = null;
    for (let si = 0; si < states.length; si++) {
      const s = states[si], l = Math.floor(s / N), cell = s - l * N, p = [cellX(cell), cellY(cell)];
      if (!cur || cur.l !== l) {
        if (cur) {
          const q = cur.points[cur.points.length - 1];
          const sp = viaSpan(W.board, layers[cur.l], layers[l], hints);
          let nextP = null;
          for (let k = si; k < states.length; k++) {
            const nl = Math.floor(states[k] / N);
            if (nl !== l) break;
            const np = [cellX(states[k] - nl * N), cellY(states[k] - nl * N)];
            if (dist(np, q) > 1e-6) nextP = np;
            if (nextP && dist(nextP, q) >= (sp.staggerPitch || 0) - 1e-6) break;
          }
          if (!nextP && si === states.length - 1) nextP = to;
          const prevP = cur.points.length >= 2 ? cur.points[cur.points.length - 2] : (legs.length === 1 && dist(q, from) > 1e-6 ? from : null);
          const dirHint = nextP && dist(nextP, q) > 1e-6 ? [nextP[0] - q[0], nextP[1] - q[1]] : prevP ? [q[0] - prevP[0], q[1] - prevP[1]] : [1, 0];
          const placed = placeSpan(W, rules, netId, net, via, q, sp, dirHint, {ignore:false, width, widthOverride:finite(o.width), existingVias:vias, corner:o.corner || "45", nextLayer:layers[l]});
          if (!placed.ok) return {ok:false, status:Waffle.units.sentence(placed.denial, o.unit) || (placed.legalSize ? "No room for via placement." : "No legal via dimensions at this layer change.")};
          vias.push({x:placed.pos[0], y:placed.pos[1], diameter:via.diameter, drill:via.drill, lo:sp.lo, hi:sp.hi, net, ...sp.fromLayer ? {fromLayer:sp.fromLayer, toLayer:sp.toLayer} : {}, ...(placed.parts ? {parts:placed.parts} : sp.parts ? {parts:sp.parts} : {}), ...sp.extra ? {extra:sp.extra} : {}});
          for (const lk of placed.links) legs.push(lk);
          cur = {l, points:[placed.end], ...(sp.staggered && dist(placed.end, q) > 1e-6 ? {staggerFrom:q, staggerDist:dist(placed.end, q)} : {})}; legs.push(cur);
        }
        else { cur = {l, points:[p]}; legs.push(cur); }
        continue;
      }
      // After a staggered layer change, drop intermediate grid cells behind or within one pitch of the
      // stagger origin when the leg continues further, so it does not backtrack to the pre-stagger cell.
      if (cur.staggerFrom && cur.points.length === 1 && si + 1 < states.length && Math.floor(states[si + 1] / N) === l) {
        const dp = dist(p, cur.staggerFrom);
        if (dp < cur.staggerDist - 1e-6 || dp < pitch - 1e-6) continue;
      }
      cur.points.push(p);
    }
    // Exact terminals replace the snapped cell centres (try alternate bend / straight if needed).
    const base = baseCorner(o.corner || "45");
    const pickConnector = (c, a, b) => {
      for (const cand of [connector(a, b, base, false), connector(a, b, base, true), [a, b]]) {
        if (!pathHit(c, cand, true)) return cand;
      }
      return connector(a, b, base, false);
    };
    const mainLegs = legs.filter(l => !l.fixed);
    const first = mainLegs[0], last = mainLegs[mainLegs.length - 1];
    if (first.points.length === 1 && mainLegs.length === 1) first.points = pickConnector(ctxs[first.l], [from[0], from[1]], [to[0], to[1]]);
    else {
      first.points = [...pickConnector(ctxs[first.l], [from[0], from[1]], first.points[1] || first.points[0]), ...first.points.slice(2)];
      const n = last.points.length;
      last.points = n > 1 ? [...last.points.slice(0, n - 1), ...pickConnector(ctxs[last.l], last.points[n - 2], [to[0], to[1]]).slice(1)] : pickConnector(ctxs[last.l], last.points[0], [to[0], to[1]]);
    }
    const out = [];
    for (const leg of legs) {
      if (simplify(leg.points).length < 2) continue;
      if (leg.fixed) { out.push({layer:leg.layer, points:simplify(leg.points), width:leg.width, fixed:true}); continue; }
      const c = ctxs[leg.l]; c.until = clock() + 30;
      const raw = simplify(leg.points);
      let pts = optimize(c, raw, base, 400);
      if (pathHit(c, pts, true)) pts = raw;
      out.push({layer:layers[leg.l], points:pts});
    }
    // Validate exactly: only the route's first exit from `from` and final entry to `to` may graze terminal pads.
    const outMain = out.filter(l => !l.fixed), firstOut = outMain[0], lastOut = outMain[outMain.length - 1];
    for (const leg of out) {
      const idx = layers.indexOf(leg.layer);
      const c = idx >= 0 ? ctxs[idx] : makeContext(W, rules, {layer:leg.layer, hw:(leg.width ?? width) / 2, net:netId, netName:net, base, dirs:8});
      if (pathHit(c, leg.points, true)) return {ok:false, status:"violation", legs:out};
    }
    for (const leg of out) delete leg.fixed;
    return {ok:true, legs:out, vias, width, expanded, pitch};
  }

  // ---------------------------------------------------------------- gloss / retrace
  // The poured copper of the board on a layer (`fills`) and, for copper as `drawn` ({defs, project}), the pours it lies in
  // (`rings`): outline, what a pour needs to pass by copper, and the pads and vias it joins by spokes. No pour was made
  // round a path that is new yet.
  function poursOf(W, drawn = null) {
    const layers = new Map(), on = (i, li) => i.layer === "Multi" || layerIndex(i.layer) === li;
    let thermals = null;
    const ring = i => {
      const s = globalThis.WafflePCBPours.settings(i);
      let mine = null;
      return {net:s.net, over:s.pourOverSameNet, ring:i.points, box:G.bounds(i.points), edges:i.points.map((q, k) => [q, i.points[(k + 1) % i.points.length]]), gap:s.clearance || 0, neck:Math.max(s.neckWidth || 0, .05),
        reliefs:() => mine ??= (thermals ??= globalThis.WafflePolygonPour?.thermals(W.board, drawn.defs, {project:drawn.project}) || []).filter(t => t.polygon === i.id)};
    };
    return li => {
      if (!layers.has(li)) layers.set(li, {fills:globalThis.WaffleCopper.regions(W.board).filter(r => on(r, li)),
        rings:drawn ? W.board.items.filter(i => i.kind === "polygon" && !i.cutout && !i.shelved && i.points?.length > 2 && on(i, li)).map(ring) : []});
      return layers.get(li);
    };
  }
  // What a gloss of drawn copper must keep, as shortcut()'s last word: path pts (ctx's width, layer and net; its owners in
  // the world are `own`) still touches all it touched, and the pours that keep clear of it still get past.
  function keeper(ctx, pts, pours, own = new Set()) {
    const {W, hw, li, net, netName} = ctx, {rings, fills} = pours(li), clear = rings.filter(p => p.net !== netName || !p.over);
    const apart = (path, a, b) => { let d = Infinity; for (let i = 1; i < path.length; i++) d = Math.min(d, segSeg2(...path[i - 1], ...path[i], ...a, ...b)); return Math.sqrt(d); };
    const away = (path, f) => { let d = Infinity; for (let i = 1; i < path.length; i++) d = Math.min(d, fdist(W, f, ...path[i - 1], ...path[i])); return d; };
    const inFill = (path, r, reach) => path.some((b, i) => {
      if (!i) return false;
      const a = path[i - 1], box = G.bounds([a, b]).map((q, k) => k < 2 ? q - reach : q + reach);
      return globalThis.WafflePCBPours.holdsAny(r, box, a, (p, q) => segSeg2(...a, ...b, ...p, ...q) <= reach * reach);
    });
    const contacts = (path, gap) => {
      const found = touchedBy(W, path, hw, li, net, own, gap);
      for (const r of fills) if (netName && r.net === netName && inFill(path, r, hw + gap)) found.add(r);
      return found;
    };
    // Whether v leaves pour p less room than the stretch `was` did: a passage or a spoke it closes may be the last one.
    const cuts = (p, was, v, swept, [x0, y0, x1, y1]) => {
      const reach = hw + Math.max(p.gap, ctx.maxClr);
      if (p.box[0] > x1 + reach || p.box[2] < x0 - reach || p.box[1] > y1 + reach || p.box[3] < y0 - reach) return false;
      const gap = name => Math.max(p.gap, ctx.rules.clearance(p.net, name, ctx.layer)), mine = hw + gap(netName), closes = (need, now, old) => now < need && old >= need;
      const meets = (a, b) => inRingAt(a[0], a[1], p.ring) || p.edges.some(e => segSeg2(...a, ...b, ...e[0], ...e[1]) < mine * mine);
      if (!swept.some((q, k) => meets(q, swept[(k + 1) % swept.length]))) return false;
      if (p.edges.some(e => closes(mine + p.neck, apart(v, ...e), apart(was, ...e)))) return true;
      const nid = W.netIds.get(p.net), y = (y0 + y1) / 2, far = mine + Math.max(p.gap, ctx.maxClr) + p.neck;
      const list = W.qb.slice(0, candidates(W, x0, y, x1, y, (y1 - y0) / 2 + far, li, li));
      if (list.some(f => {
        if (own.has(W.own[f])) return false;
        const same = W.net[f] === nid;
        // Copper of the pour's net that the track passes over ends up on its other side.
        if (same && [[W.ax[f], W.ay[f]], [W.bx[f], W.by[f]]].some(q => inRingAt(q[0], q[1], swept))) return true;
        const now = away(v, f);
        return now < far && closes(mine + p.neck + (same ? 0 : gap(W.netName(W.net[f]))), now, away(was, f));
      })) return true;
      // A pad or via keeps as many of its spokes as the rule check asks for. (It counts one that is whole along its middle.)
      const near = mine + 1e-4;
      return p.reliefs().some(({at, spokes, minEntries}) => {
        const r = near + Math.max(0, ...spokes.map(([, b]) => dist(at, b)));
        if (at[0] < x0 - r || at[0] > x1 + r || at[1] < y0 - r || at[1] > y1 + r) return false;
        const free = spokes.filter(([a, b]) => !W.qb.slice(0, candidates(W, a[0], a[1], b[0], b[1], far, li, li)).some(f => W.net[f] !== nid && W.net[f] !== HOLE && !own.has(W.own[f]) && fdist(W, f, ...a, ...b) < gap(W.netName(W.net[f]))));
        // (A spoke crosses the gap to a track of its own net.)
        const left = free.filter(([a, b]) => { const from = p.net === netName ? b : a; return apart(v, from, b) >= Math.min(near, apart(was, from, b) - 1e-6); });
        return left.length < Math.min(minEntries, free.length);
      });
    };
    let had = null;
    const ring = dist(pts[0], pts[pts.length - 1]) < 1e-5;   // its shortest form is nothing
    return (next, was, v) => {
      if (ring) return false;
      if (!had) {
        had = contacts(pts, 1e-6);
        // The editor makes teardrops anew: what one alone joins to the path would come loose. (An ellipse is held as chords.)
        for (const o of [...had]) if (W.owners[o]?.item?.teardrop) {
          had.delete(o);
          for (const q of joined(W, o, .01)) if (!own.has(q) && !W.owners[q].item?.teardrop && ![...joined(W, q)].some(k => had.has(k))) had.add(q);
        }
      }
      if (had.size) { const has = contacts(next, 0); for (const o of had) if (!has.has(o)) return false; }
      if (!v) return true;   // copper taken away gives a pour more room
      // Poured copper without a pour gives no way.
      for (const r of fills) if (r.polygon == null && r.net !== netName) { const reach = hw + ctx.rules.clearance(netName, r.net || "", ctx.layer) - TOL; if (inFill(v, r, reach) && !inFill(was, r, reach)) return false; }
      if (!clear.length) return true;
      const swept = [...was, ...v.slice(1, -1).reverse()], box = G.bounds(swept);
      return !clear.some(p => cuts(p, was, v, swept, box));
    };
  }
  // Whether a hole lies beside path (half width hw), closed by the way `back` through features feats.
  function holed(W, path, hw, back = [], feats = []) {
    const ring = [...path, ...back], off = 1.25 * hw, d2 = hw * hw;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i], l = dist(a, b), n = Math.ceil(2 * l / hw);
      for (let k = 0; k <= n && l > 1e-9; k++) for (const s of [off / l, -off / l]) {
        const x = a[0] + (b[0] - a[0]) * k / n - (b[1] - a[1]) * s, y = a[1] + (b[1] - a[1]) * k / n + (b[0] - a[0]) * s;
        if (inRingAt(x, y, ring) && path.every((q, j) => !j || pt2(x, y, ...path[j - 1], ...q) > d2) && !feats.some(f => fdist(W, f, x, y, x, y) <= 0)) return true;
      }
    }
    return false;
  }
  // Whether path pts (its owners: own) is part of a ring: it meets itself round a hole, or joined copper of its net meets
  // it in two places, or lies along it.
  function inLoop(W, pts, hw, li, net, own, joinedTo) {
    const at = [0], met = [];
    for (let i = 1; i < pts.length; i++) at.push(at[i - 1] + dist(pts[i - 1], pts[i]));
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      for (let j = i + 2; j < pts.length; j++) if (segSeg2(...a, ...b, ...pts[j - 1], ...pts[j]) < 4 * hw * hw) {
        const {pa, pb} = G.closestSegments(a, b, pts[j - 1], pts[j]);
        if (holed(W, [pa, ...pts.slice(i, j), pb], hw)) return true;
      }
      for (const f of W.qb.slice(0, candidates(W, a[0], a[1], b[0], b[1], hw + 1e-3, li, li))) {
        const o = W.own[f];
        if (o < 0 || own.has(o) || W.net[f] !== net || fdist(W, f, ...a, ...b) > hw + 1e-6) continue;
        const p = G.closestSegments(a, b, [W.ax[f], W.ay[f]], [W.bx[f], W.by[f]]).pa;
        met.push({i, f, o, p, s:at[i - 1] + dist(a, p), r:W.kind[f] === 0 ? W.r[f] : Math.hypot(W.x1[f] - W.x0[f], W.y1[f] - W.y0[f]) / 2});
      }
    }
    // Places close together with no hole between them are one joint.
    const sets = G.unionFind(met.length), far = (x, y) => Math.abs(x.s - y.s) > 2 * hw + x.r + y.r;
    met.forEach((x, n) => {
      for (let m = 0; m < n; m++) {
        const y = met[m];
        if (sets.find(m) === sets.find(n) || far(x, y) || x.f !== y.f && !touch(W, x.f, y.f)) continue;
        const [q, z] = y.s <= x.s ? [y, x] : [x, y], c = G.closestSegments([W.ax[q.f], W.ay[q.f]], [W.bx[q.f], W.by[q.f]], [W.ax[z.f], W.ay[z.f]], [W.bx[z.f], W.by[z.f]]);
        if (!holed(W, [q.p, ...pts.slice(q.i, z.i), z.p], hw, x.f === y.f ? [] : [c.pb, c.pa], [q.f, z.f])) sets.union(m, n);
      }
    });
    const ends = new Map(), joint = new Map();   // joint -> its first and last place; owner -> the joint its copper reaches
    for (const [n, x] of met.entries()) {
      const root = sets.find(n), [a, b] = ends.get(root) || [x, x], span = [x.s < a.s ? x : a, x.s > b.s ? x : b];
      if (far(...span) || (joint.get(x.o) ?? root) !== root) return true;
      ends.set(root, span);
      if (joint.has(x.o)) continue;
      joint.set(x.o, root);
      for (const queue = [x.o]; queue.length;) for (const q of joinedTo(queue.pop())) if (!own.has(q)) {
        if (!joint.has(q)) { joint.set(q, root); queue.push(q); } else if (joint.get(q) !== root) return true;
      }
    }
    return false;
  }
  // Tidies tracks: merges end-to-end pieces, drops redundant vertices and shortcuts
  // wiggles where the clearance allows. effort "weak" (Preferences › Routing › Gloss on
  // finish) only tidies jogs, as a weak gloss does on commit. A track keeps every contact it has (keeper()), and one
  // that is part of a ring, or tuned to a length, keeps its shape. `fresh`: the tracks are new, no pour was made round
  // them yet. Returns an edit plan.
  function gloss(board, defs, o = {}) {
    const rules = rulesFor(board, o.rules, o.project, defs), W = worldFor(board, defs, o.holes !== undefined ? o : {...o, holes:rules.holes});
    W.scene.reset();
    const ids = o.ids ? new Set(o.ids) : null;
    const tracks = board.items.filter(i => i.kind === "track" && Array.isArray(i.points) && i.points.length >= 2 && !i.locked && !isArcTrack(i) && (!ids || ids.has(i.id)) && (!o.net || i.net === o.net) && (!o.layer || i.layer === o.layer) && !meanderTrack(board, i));
    const modify = [], remove = new Set();
    const key = p => Math.round(p[0] * 1e5) + "," + Math.round(p[1] * 1e5);
    // Merge pairs of tracks that meet end to end where nothing else connects.
    const work = new Map(tracks.map(t => [t.id, {t, points:t.points.map(p => [p[0], p[1]]), ids:[t.id]}]));
    if (o.merge !== false) {
      const ends = new Map(), uf = globalThis.WaffleGeometry.keyedUnionFind(), owner = new Map();
      const canon = t => owner.get(uf.root(t)) || t;
      const all = board.items.filter(i => i.kind === "track" && i.points?.length >= 2);
      for (const t of all) for (const p of [t.points[0], t.points[t.points.length - 1]]) { const k = t.layer + "|" + key(p); if (!ends.has(k)) ends.set(k, []); ends.get(k).push(t); }
      for (const [k, list] of ends) {
        if (list.length !== 2) continue;
        const a = canon(list[0]), b = canon(list[1]);
        if (a === b || a.net !== b.net || Math.abs(a.width - b.width) > 1e-9 || isArcTrack(a) || isArcTrack(b) || !work.has(a.id) || !work.has(b.id) || remove.has(a.id) || remove.has(b.id)) continue;
        const p = k.slice(k.indexOf("|") + 1).split(",").map(n => n / 1e5), li = layerIndex(a.layer);
        // A pad, via or other copper at the junction keeps the pieces separate.
        // So does a piece already merged into a or b: one gloss joins pieces two by two.
        if (!junctionClear(W, p, li, [a, b])) continue;
        const wa = work.get(a.id), wb = work.get(b.id);
        let pa = wa.points, pb = wb.points;
        if (key(pa[0]) === key(p)) pa = pa.slice().reverse();
        if (key(pb[pb.length - 1]) === key(p)) pb = pb.slice().reverse();
        wa.points = [...pa, ...pb.slice(1)];
        wa.ids.push(...wb.ids);
        work.delete(b.id); remove.add(b.id);
        // Later merges at b's far end now resolve to a in O(alpha(T)) via keyedUnionFind.
        uf.join(a, b);
        owner.set(uf.root(a), a);
      }
    }
    const pours = poursOf(W, o.fresh ? null : {defs, project:o.project}), links = new Map(), joinedTo = k => { if (!links.has(k)) links.set(k, joined(W, k)); return links.get(k); };
    try {
      for (const {t, points, ids: mergedIds} of work.values()) {
        const straight = simplify(points), folds = pathLength(straight) < pathLength(points) - 1e-6;
        let pts = straight;
        if (folds || o.shortcut !== false && pts.length > 2) {
          const nid = W.netIds.has(t.net) ? W.netIds.get(t.net) : t.net ? 1e9 : NONET, own = new Set(mergedIds.map(id => W.ownerById.get(id)));
          const c = makeContext(W, rules, {layer:t.layer, hw:t.width / 2, net:nid, netName:t.net || "", dirs:8}), keeps = keeper(c, points, pours, own);
          for (const k of own) for (let f = W.owners[k].first, e = f + W.owners[k].count; f < e; f++) c.exempt.add(f);
          c.until = clock() + (o.budgetMs || 20);
          const style = o.corner ? baseCorner(o.corner) : isOctilinear(pts, 0.01) ? (isOrthogonal(pts) ? "90" : "45") : "any", weak = o.effort === "weak";
          if (folds && !keeps(pts, points)) pts = points;
          else if (o.shortcut !== false) pts = optimize(c, pts, style, weak ? 120 : 300, false, weak ? (2 * t.width + c.maxClr) ** 2 * 2 : Infinity, keeps);
          const drawn = folds ? points : straight;
          if (pts.length !== drawn.length || pts.some((p, i) => dist(p, drawn[i]) > 1e-9)) {
            if (inLoop(W, points, c.hw, c.li, nid, own, joinedTo)) pts = drawn;
            // The later tracks are checked against this one as it is now.
            else for (const k of own) W.scene.set(k, {kind:"track", points:W.owners[k].id === t.id ? pts : [], width:t.width, layer:t.layer, net:nid});
          }
        }
        const changed = pts.length !== t.points.length || pts.some((p, i) => Math.abs(p[0] - t.points[i][0]) > 1e-9 || Math.abs(p[1] - t.points[i][1]) > 1e-9);
        if (changed) modify.push({id:t.id, points:pts.map(p => [round6(p[0]), round6(p[1])])});
      }
    } finally {
      W.scene.reset();
    }
    return {add:[], remove:[...remove], modify};
  }
  // Interior points of polyline pts (owner `self`, layer li) where other copper of net `net` joins it:
  // another track's end or a via. Returns pts with those points as vertices and their indices.
  function junctions(W, self, net, li, pts) {
    const at = [];
    if (net < 0) return {pts, pinned:[]};
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i], m = candidates(W, a[0], a[1], b[0], b[1], 1e-3, li, li), list = W.qb.slice(0, m);
      for (const f of list) {
        const o = W.own[f]; if (o < 0 || o === self || W.net[f] !== net) continue;
        const g = W.scene.geometry(o); if (!g) continue;
        for (const p of g.kind === "track" ? [g.points[0], g.points[g.points.length - 1]] : [[g.x, g.y]]) {
          if (pt2(p[0], p[1], a[0], a[1], b[0], b[1]) > 1e-8 || dist(p, pts[0]) < 1e-4 || dist(p, pts[pts.length - 1]) < 1e-4 || at.some(q => dist(q.p, p) < 1e-4)) continue;
          const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
          at.push({seg:i, s:l > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l : 0, p:[p[0], p[1]]});
        }
      }
    }
    if (!at.length) return {pts, pinned:[]};
    at.sort((x, y) => x.seg - y.seg || x.s - y.s);
    const out = [pts[0]], pinned = [];
    const put = (p, pin) => {
      if (dist(p, out[out.length - 1]) >= 1e-6) out.push(p);
      if (pin && out.length > 1 && pinned[pinned.length - 1] !== out.length - 1) pinned.push(out.length - 1);
    };
    for (let i = 1; i < pts.length; i++) { for (const q of at) if (q.seg === i) put(q.p, true); put(pts[i], false); }
    return {pts:out, pinned:pinned.filter(k => k < out.length - 1)};
  }
  // Re-applies the current width and clearance rules to tracks. With mode push or hug, a track whose
  // path hits copper at the new width shoves the other-net copper in the way; shoves stay in the scene
  // for the later tracks of the call. Otherwise (or when the shove fails) each vertex-to-vertex leg is
  // rerouted around obstacles. Points where same-net copper joins a track's interior (T-junctions,
  // vias) stay put, as do its ends. Returns an edit plan: the retraced tracks (with width), then the
  // shoved copper (ids also in `pushed`); `failed` lists the tracks left as they were.
  function retrace(board, defs, o = {}) {
    const rules = rulesFor(board, o.rules, o.project, defs), W = worldFor(board, defs, o.holes !== undefined ? o : {...o, holes:rules.holes}), sc = W.scene;
    const ids = new Set(o.ids || []), failed = [], refused = [], done = new Map(), base = new Map(), pours = poursOf(W, {defs, project:o.project}), mm = v => Waffle.units.format(v, o.unit);
    const pushing = o.mode === "push" || o.mode === "hug";
    const budget = {ms:finite(o.pushBudgetMs) ? o.pushBudgetMs : 40, shoves:o.maxShoves || 48, locked:new Set(o.locked || []), pushVias:o.pushVias !== false};
    // The scene holds the shoves and retraced tracks so far; `own` is hidden while it is rerouted.
    const restore = own => {
      sc.reset(); for (const [k, g] of base) sc.set(k, g);
      if (own != null) sc.set(own, {kind:"track", points:[[0, 0]], width:0, layer:W.owners[own].item.layer, net:W.owners[own].net});
    };
    for (const t of board.items) {
      if (t.kind !== "track" || !ids.has(t.id) || t.locked || !(t.points?.length >= 2)) continue;
      const own = W.ownerById.get(t.id), pts0 = own != null && base.has(own) ? base.get(own).points : t.points;
      const rw = rules.width(t.net || "", t.layer, t.points[0]), width = finite(o.width) ? o.width : rw.preferred;
      if (width < rw.min - 1e-9 || width > rw.max + 1e-9) {
        failed.push(t.id); refused.push({id:t.id, reason:"Width " + mm(width) + " is outside the rule's " + Waffle.units.value(rw.min, Waffle.units.normal(o.unit)) + "–" + mm(rw.max) + "."});
        continue;
      }
      const nid = W.netIds.has(t.net) ? W.netIds.get(t.net) : t.net ? 1e9 : NONET;
      restore(own);
      const c = makeContext(W, rules, {layer:t.layer, hw:width / 2, net:nid, netName:t.net || "", dirs:8, base:isOctilinear(pts0) ? "45" : "any"});
      let pts = null;
      if (pushing && pathHit(c, pts0, true)) {
        c.until = clock() + budget.ms;
        const r = shove(null, c, [{pts:pts0, hw:c.hw, net:nid, net2:-99, lo:c.li, hi:c.li}], budget), before = new Map(base);
        if (r.ok) for (const [k, g] of sc.mods) if (k !== own) base.set(k, g);
        restore(own);
        if (r.ok && !pathHit(c, pts0, true)) pts = pts0.map(p => [p[0], p[1]]);
        else if (r.ok) { base.clear(); for (const [k, g] of before) base.set(k, g); restore(own); }
      }
      if (!pts) {
        // Walk each leg around obstacles, then smooth between the pinned points.
        const {pts:verts, pinned} = junctions(W, own, nid, c.li, pts0), cuts = [0, ...pinned, verts.length - 1];
        let ok = true; pts = [verts[0]];
        for (let k = 1; k < cuts.length && ok; k++) {
          let span = [verts[cuts[k - 1]]];
          for (let i = cuts[k - 1] + 1; i <= cuts[k]; i++) {
            c.until = clock() + 20;
            const r = walkaround(c, span[span.length - 1], verts[i], false);
            if (!r.ok) { ok = false; break; }
            span = simplify([...span, ...r.path.slice(1)]);
          }
          if (!ok) break;
          c.until = clock() + 20;
          pts.push(...optimize(c, span, c.base, 200, false, Infinity, keeper(c, span, pours)).slice(1));
        }
        if (!ok) { failed.push(t.id); continue; }
      }
      if (own != null) base.set(own, {kind:"track", points:pts, width, layer:t.layer, net:W.owners[own].net});
      done.set(t.id, {own, pts, width});
    }
    sc.reset();
    const mine = new Set([...done.values()].map(d => d.own)), modify = [];
    for (const [id, d] of done) modify.push({id, points:(d.own != null ? base.get(d.own).points : d.pts).map(p => [round6(p[0]), round6(p[1])]), width:d.width});
    const pushed = shovedModify(W, new Map([...base].filter(([k]) => !mine.has(k))));
    return {add:[], remove:[], modify:[...modify, ...pushed], failed, pushed:pushed.map(m => m.id), refused};
  }

  // Exact clearance audit of arbitrary polylines (used by tests and the diff-pair engine). line.target is
  // the kind of object the polyline is, for keep-out restrictions (candidates(); default a track).
  function check(W, rules, line) {
    const nid = W.netIds.has(line.net) ? W.netIds.get(line.net) : line.net ? 1e9 : NONET;
    const c = makeContext(W, rules, {layer:line.layer, hw:line.width / 2, net:nid, netName:line.net || "", net2:line.net2 != null ? (W.netIds.get(line.net2) ?? 1e9) : -99, net2Name:line.net2, lane:line.lane});
    let worst = Infinity, at = null;
    for (let i = 1; i < line.points.length; i++) {
      const a = line.points[i - 1], b = line.points[i], m = candidates(W, a[0], a[1], b[0], b[1], c.reach, c.li, c.li, line.target);
      const list = W.qb.slice(0, m);
      querySegment(c,a[0],a[1],b[0],b[1]);
      for (const f of list) {
        const req = required(c, f); if (req < 0 || W.own[f] < 0 || (line.selfOwner >= 0 && W.own[f] === line.selfOwner)) continue;
        const slackV = fdist(W, f, a[0], a[1], b[0], b[1]) - req;
        if (slackV < worst) { worst = slackV; at = {seg:i - 1, owner:W.owners[W.own[f]]?.id ?? null}; }
      }
    }
    return {ok:worst >= -TOL, slack:worst, at};
  }

  // Puts a board back to where a drag by `delta` began, for a session that starts again: the dragged
  // objects (ids) go back by the offset, and each attached track ({item, reversed, layer, pad}) ends on its
  // pin's present pad, or its free pad or via, while that is still on the track's layer. Otherwise the
  // track stays where it was (an open the ratsnest shows), never on another pin. Returns the undo of it.
  function atDragStart(board, defs, ids, [dx, dy], ends) {
    const byId = new Map(board.items.map(i => [i.id, i])), saved = new Map();
    // Put back by the move itself, so whatever a move changes goes back, and kept whole for the return.
    const keep = it => { if (!saved.has(it)) saved.set(it, {...it}); };
    for (const id of ids) { const it = byId.get(id); if (it) { keep(it); Waffle.moveItem(it, -dx, -dy); } }
    for (const {item, reversed, layer, pad} of ends) {
      const owner = pad && byId.get(pad.part), part = owner?.kind === "part" ? owner : null;
      const land = part ? Waffle.placedFootprint(defs, part, board)?.pads?.find(p => String(p.number) === String(pad.number)) : owner;
      if (!land) continue;
      const on = WaffleLayers.padLayer(part, land), span = WaffleLayers.copperSpan(land), at = layerIndex(layer);
      if (on !== layer && !(on === "Multi" && span && span[0] <= at && at <= span[1]) || WaffleLayers.holeLayers(land, part, board)?.includes(layer) === false) continue;
      const it = byId.get(item.id) || item, pts = it.points.map(p => [p[0], p[1]]);
      pts[reversed ? pts.length - 1 : 0] = part ? Waffle.world([land.x, land.y], part) : [land.x, land.y];
      keep(it); it.points = pts;
    }
    return () => { for (const [it, was] of saved) { for (const k of Object.keys(it)) if (!(k in was)) delete it[k]; Object.assign(it, was); } };
  }
  const trackNow = t => ({id:t.id, points:t.points.map(p => [p[0], p[1]]), arc:t.arc});
  // The plan row of a track moved whole: its points and, for an arc track, its centre. t: {id, points, arc} before the move.
  function movedTrack({id, points, arc}, dx, dy) {
    const row = /** @type {any} */ ({id}), at = p => [round6(p[0]), round6(p[1])];
    globalThis.Waffle.moveItem(row, dx, dy, {points, arc});
    row.points = row.points.map(at);
    if (row.arc) row.arc.c = at(row.arc.c);
    return row;
  }
  // The tracks (ends, as first held) a restarted session no longer holds: no pad of theirs is on their layer now.
  const leftBehind = (ends, held) => { const n = (ends || []).filter(e => !held.has(e.item.id)).length; return n ? [n + (n === 1 ? " track" : " tracks") + " left behind"] : []; };

  // ---------------------------------------------------------------- drag re-route
  // While parts (or vias, pads, tracks) are dragged, every track that ends on a moving
  // pad is re-routed from the pad's new position to its first fixed anchor (a via, a
  // junction, or the first vertex beyond `reach`) by walkaround, inside a per-move budget.
  // Tracks with both ends on moving copper translate rigidly. Connections over the
  // limit, or whose walkaround fails, rubber-band their pad segment instead.
  const DRAG_STATUS = {routed:"Re-routed", rubber:"Rubber-banded", rigid:"Moved with parts", locked:"Locked (left in place)", violation:"Re-routed with a clearance violation"};
  function dragSession(board, defs, partIds, o = {}) {
    if (!board || board.kind && board.kind !== "pcb") throw Error("Open a PCB layout to drag components.");
    if (o && !Array.isArray(partIds) && !(partIds instanceof Set) && typeof partIds === "object" && partIds) { o = partIds; partIds = o.ids || []; }
    const t0 = now(), rules = rulesFor(board, o.rules, o.project, defs), W = worldFor(board, defs, o.holes !== undefined ? o : {...o, holes:rules.holes});
    const ids = new Set(partIds || []);
    let enabled = o.enabled !== false, maxConn = finite(o.maxConnections) ? Math.max(0, o.maxConnections | 0) : 16;
    const budget = finite(o.budgetMs) ? Math.max(0.5, o.budgetMs) : 4, reach0 = finite(o.reach) ? o.reach : 2;
    W.scene.reset(); W.n = W.nPersist;
    const pn0 = W.pn, killed = [], movingSet = new Set(), moving = [];
    for (let k = 0; k < W.owners.length; k++) {
      const rec = W.owners[k];
      if (!rec || rec.id == null || !ids.has(rec.id) || !rec.count || rec.kind === "outline" || (W.dead[rec.first] & 1)) continue;
      movingSet.add(k); moving.push(k);
    }
    // Tracks touching a moving pad or via of their own net, keyed by owner.
    const touched = new Map(), tol = 1e-4;
    for (const mo of moving) {
      const rec = W.owners[mo];
      if ((rec.kind !== "pad" && rec.kind !== "via") || rec.net < 0) continue;
      for (let f = rec.first; f < rec.first + rec.count; f++) {
        const cx = (W.x0[f] + W.x1[f]) / 2, cy = (W.y0[f] + W.y1[f]) / 2, rad = Math.hypot(W.x1[f] - W.x0[f], W.y1[f] - W.y0[f]) / 2 + 0.01;
        const m = candidates(W, cx, cy, cx, cy, rad, W.lo[f], W.hi[f]), list = W.qb.slice(0, m);
        for (const g of list) {
          const to = W.own[g]; if (to < 0 || movingSet.has(to)) continue;
          const tr = W.owners[to]; if (!tr || tr.kind !== "track" || tr.net !== rec.net || W.net[f] !== rec.net) continue;
          const pts = tr.item.points; if (!pts || pts.length < 2) continue;
          let t = touched.get(to); if (!t) touched.set(to, t = {owner:to, item:tr.item, ends:[false, false], pads:[null, null]});
          for (const e of [0, 1]) { const p = pts[e ? pts.length - 1 : 0]; if (!t.ends[e] && fdist(W, f, p[0], p[1], p[0], p[1]) <= tol) { t.ends[e] = true; t.pads[e] = {part:(rec.parent || rec).id, number:rec.parent ? rec.item?.number : null}; } }
        }
      }
    }
    const conns = [], rigid = [], locked = [];
    const fixedAt = (p, li, net, self) => {
      const m = candidates(W, p[0], p[1], p[0], p[1], 1e-3, li, li);
      for (let i = 0; i < m; i++) {
        const g = W.qb[i], to = W.own[g];
        if (to < 0 || to === self || movingSet.has(to) || W.net[g] !== net) continue;
        if (fdist(W, g, p[0], p[1], p[0], p[1]) <= tol) return true;
      }
      return false;
    };
    for (const t of touched.values()) {
      if (!t.ends[0] && !t.ends[1]) continue;
      const it = t.item, rec = W.owners[t.owner];
      if (it.locked) { locked.push(it.id); continue; }
      if (t.ends[0] && t.ends[1]) { rigid.push(t.owner); continue; }
      const pts = (t.ends[0] ? it.points : it.points.slice().reverse()).map(p => [p[0], p[1]]), n = pts.length;
      const cum = new Float64Array(n), li = layerIndex(it.layer), fixed = new Uint8Array(n);
      for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + dist(pts[i - 1], pts[i]);
      for (let i = 1; i < n - 1; i++) fixed[i] = fixedAt(pts[i], li, rec.net, t.owner) ? 1 : 0;
      fixed[n - 1] = 1;
      const base = isOctilinear(pts) ? (isOrthogonal(pts) ? "90" : "45") : "any";
      conns.push({owner:t.owner, item:it, id:it.id, reversed:!t.ends[0], pad:t.pads[t.ends[0] ? 0 : 1], pts, cum, fixed, li, layer:it.layer, hw:(it.width || 0) / 2, width:it.width || 0,
        net:rec.net, netName:it.net || "", base, ctx:null, status:"rubber", now:pts});
    }
    for (const c of conns) for (let f = W.owners[c.owner].first, e = f + W.owners[c.owner].count; f < e; f++) { W.dead[f] |= 4; killed.push(f); }
    const shiftOwners = [...moving, ...rigid], rigidSet = new Set(rigid);
    for (const k of shiftOwners) for (let f = W.owners[k].first, e = f + W.owners[k].count; f < e; f++) if (!(W.dead[f] & 1)) { W.dead[f] |= 4; killed.push(f); }
    const shiftFeats = killed.filter(f => movingSet.has(W.own[f]) || rigidSet.has(W.own[f]));
    function resetTransient() { W.scene.reset(); W.n = W.nPersist; W.pn = pn0; }
    const setupMs = now() - t0;
    let last = null, alive = true;
    function anchorOf(c, reach) {
      for (let i = 1; i < c.pts.length; i++) if (c.fixed[i] || c.cum[i] >= reach) return i;
      return c.pts.length - 1;
    }
    function move(delta) {
      if (!alive) throw Error("This drag session has ended.");
      const dx = finite(delta?.[0]) ? delta[0] : 0, dy = finite(delta?.[1]) ? delta[1] : 0;
      if (last && last.dx === dx && last.dy === dy) return last.out;
      return realtime(() => computeDrag(dx, dy), {span:globalThis.WaffleDiagnostics?.performance?.begin("routing", "compute")});
    }
    function computeDrag(dx, dy) {
      const t1 = now();
      resetTransient();
      moveFeatures(W, shiftFeats, dx, dy);
      W.scene.dirty = true;
      const reach = Math.max(reach0, 1.5 * Math.hypot(dx, dy)), sc = W.scene;
      // Every connection starts rubber-banded; the nearest ones (up to the limit) are routed.
      const order = conns.map(c => { c.k = anchorOf(c, reach); c.start = [c.pts[0][0] + dx, c.pts[0][1] + dy]; c.status = "rubber"; return c; });
      order.sort((a, b) => dist(a.start, a.pts[a.k]) - dist(b.start, b.pts[b.k]));
      const routeN = enabled ? Math.min(maxConn, order.length) : 0;
      for (let i = 0; i < order.length; i++) {
        const c = order[i];
        if (i < routeN) { const rem = c.pts.slice(c.k); if (rem.length > 1) sc.addLine(rem, c.hw, c.li, c.li, c.net); }
        else { c.now = simplify([c.start, ...c.pts.slice(1)]); sc.addLine(c.now, c.hw, c.li, c.li, c.net); }
      }
      const w1 = clock();
      for (let i = 0; i < routeN; i++) {
        const c = order[i], left = budget - (clock() - w1);
        if (!c.ctx || c.ctx.epoch !== W.hullEpoch) { c.ctx = makeContext(W, rules, {layer:c.layer, hw:c.hw, net:c.net, netName:c.netName, base:c.base, dirs:{"45":8, "90":4, any:16}[c.base]}); c.ctx.epoch = W.hullEpoch; }
        const ctx = c.ctx;
        ctx.exempt = new Set(); ctx.endExempt.clear(); ctx.checks = 0;
        ctx.until = clock() + Math.max(0.05, left / (routeN - i));
        const target = c.pts[c.k];
        let path = null;
        if (left > 0.05) {
          const r = walkaround(ctx, c.start, target, false, {iterations:32, budget:24});
          if (r.ok || r.status === "violation") { path = r.path; c.status = r.ok ? "routed" : "violation"; }
        }
        let head;
        if (path && dist(path[path.length - 1], target) < 1e-6) { head = path; c.now = simplify([...path, ...c.pts.slice(c.k + 1)]); }
        else { c.status = "rubber"; head = [c.start, ...c.pts.slice(1, c.k + 1)]; c.now = simplify([c.start, ...c.pts.slice(1)]); }
        if (head.length > 1) sc.addLine(head, c.hw, c.li, c.li, c.net);
      }
      const out = result(dx, dy, t1);
      last = {dx, dy, out};
      return out;
    }
    function result(dx, dy, t1) {
      const pushed = [], hidden = [], modify = [];
      const pts6 = pts => pts.map(p => [round6(p[0]), round6(p[1])]);
      let routed = 0, rubber = 0, bad = 0;
      for (const c of conns) {
        const pts = c.reversed ? c.now.slice().reverse() : c.now;
        pushed.push({id:c.id, kind:"track", points:pts, width:c.width, layer:c.layer, net:c.netName, status:c.status});
        hidden.push(c.id);
        modify.push({id:c.id, points:pts6(pts)});
        if (c.status === "routed") routed++; else if (c.status === "violation") { routed++; bad++; } else rubber++;
      }
      for (const k of rigid) {
        const it = W.owners[k].item, row = movedTrack(rigidFrom.get(k), dx, dy), pts = row.points;
        pushed.push({id:it.id, kind:"track", points:pts, width:it.width, layer:it.layer, net:it.net || "", status:"rigid"});
        hidden.push(it.id); modify.push(row);
      }
      // The moved objects themselves, so the plan also stands on its own (headless use).
      const seen = new Set();
      for (const k of moving) {
        const rec = W.owners[k], it = rec.parent || rec.item;
        if (!it || seen.has(it.id)) continue; seen.add(it.id);
        if (Array.isArray(it.points)) { const from = trackFrom.get(it.id); if (from) modify.push(movedTrack(from, dx, dy)); }
        else if (finite(it.x)) modify.push({id:it.id, x:round6(origin.get(it.id)[0] + dx), y:round6(origin.get(it.id)[1] + dy)});
      }
      const ms = now() - t1;
      const status = bad ? "violation" : rubber && enabled && routed < Math.min(maxConn, conns.length) ? "partial" : "ok";
      const parts = [];
      if (!enabled) parts.push("Drag re-route off");
      if (routed) parts.push(routed + " re-routed");
      if (rubber) parts.push(rubber + " rubber-banded" + (enabled && conns.length > maxConn ? " (limit " + maxConn + ")" : ""));
      if (rigid.length) parts.push(rigid.length + " moved with parts");
      if (locked.length) parts.push(locked.length + " locked");
      if (bad) parts.push(bad + " with violations");
      parts.push(...left);
      return {preview:[], pushed, hidden, vias:[], status, mode:"drag", modeName:"Drag re-route", statusName:status === "ok" ? "Re-routed" : status === "partial" ? "Partly re-routed" : "Violation",
        statusText:conns.length || rigid.length || left.length ? "Drag re-route · " + parts.join(" · ") + " · " + ms.toFixed(1) + " ms" : "",
        routed, rubber, rigid:rigid.length, locked:locked.slice(), connections:conns.length, ms, setupMs,
        plan:{add:[], remove:[], modify}};
    }
    // Original positions of moved point objects (parts, vias, pads) and track points.
    const origin = new Map();
    for (const k of moving) {
      const rec = W.owners[k], it = rec.parent || rec.item;
      if (!it || origin.has(it.id)) continue;
      origin.set(it.id, finite(it.x) ? [it.x, it.y] : null);
    }
    const carried = rigid.map(k => W.owners[k].item), ends = o.ends || [...conns, ...carried.map(item => ({item}))], left = leftBehind(ends, new Set([...conns.map(c => c.item.id), ...carried.map(i => i.id)]));
    const trackFrom = new Map(moving.map(k => W.owners[k]).filter(r => !r.parent && Array.isArray(r.item?.points)).map(r => [r.item.id, trackNow(r.item)]));
    const rigidFrom = new Map(rigid.map(k => [k, trackNow(W.owners[k].item)]));
    function finish() {
      if (!alive) return;
      alive = false; resetTransient();
      for (const f of killed) W.dead[f] &= ~4;
    }
    const api = {
      get state() { return {enabled, maxConnections:maxConn, connections:conns.length, rigid:rigid.length, locked:locked.length, budgetMs:budget, reach:reach0}; },
      // delta: [dx, dy] from the drag start. Returns the preview and the edit plan.
      move,
      setEnabled(v) { enabled = !!v; last = null; return enabled; },
      setMaxConnections(n) { if (finite(n) && n >= 0) { maxConn = n | 0; last = null; } return maxConn; },
      // Returns the edit plan for the last move ({add, remove, modify}) and ends the session.
      commit(delta) {
        const out = delta ? api.move(delta) : last ? last.out : api.move([0, 0]);
        finish();
        const plan = out.plan;
        return {add:plan.add, remove:plan.remove, modify:plan.modify, routed:out.routed, rubber:out.rubber, rigid:out.rigid, status:out.status, ...(left.length && {message:left[0] + "."})};
      },
      cancel() { finish(); last = null; },
      // The dragged objects turned or changed side in the hand: ends this session and returns the one that
      // continues it, from the drag's start on the new geometry (atDragStart) and at the same offset.
      restart(board2 = board, defs2 = defs) {
        if (!alive) throw Error("This drag session has ended.");
        const delta = /** @type {[number, number]} */ (last ? [last.dx, last.dy] : [0, 0]), live = atDragStart(board2, defs2, ids, delta, ends);
        finish(); last = null;
        let next;
        try { next = dragSession(board2, defs2, [...ids], {...o, ends, world:undefined, revision:undefined, enabled, maxConnections:maxConn}); }
        finally { live(); invalidate(board2); }
        next.move(delta);
        return next;
      },
      get alive() { return alive; },
      // The tracks between the dragged objects, which move with them.
      carried:carried.map(i => i.id),
      world:W
    };
    return api;
  }

  // ---------------------------------------------------------------- track slide
  // Slides segment `seg` of track `id` along its normal (Altium's drag of a track segment). Its direction
  // is kept and each end follows the line of the neighbouring segment, so 45° and 90° geometry stays and
  // the neighbours lengthen or shorten; a neighbour in another track item joined end to end (a plain
  // joint: nothing else touches) follows the same way. An end on a pad, via or branch, a neighbour that
  // would shrink past its far vertex (or past a T-junction on it) and a neighbour parallel to the segment
  // keep their fixed point, joined to the moved segment by a connector() jog in the track's corner style.
  // Tracks ending on the segment's middle (T-junctions) keep their end on it. Conflicts follow the routing
  // mode: walkaround and stop hold the segment at the last clear offset; push and hug shove other-net
  // copper; ignore allows violations. Board edges, keep-outs and locked copper always stop the slide.
  // Arc tracks, differential pair tracks, length-tuning meanders and locked tracks are refused (`refused`).
  // Cost: the world is built (or taken from the cache) once per session. A move re-shapes only the touched
  // polylines and checks their changed spans against the grid near them. Sliding one way remembers the
  // clear limit, so moves within it cost one check, moves beyond it none, and only the part of the way not
  // yet walked is walked (in steps under a track width plus clearance). Push runs one budgeted shove per
  // move (pushBudgetMs, 5 ms of work), and up to four more on the move where it first fails.
  // The shortest piece a slide leaves (the slid segment, a stretched neighbour); shorter ones collapse into a jog.
  const SLIDE_MIN = 0.01;
  const SLIDE_STATUS = {ok:"Slid", pushed:"Slid and pushed", blocked:"Held", violation:"Slid with a clearance violation", refused:"Not slid"};
  // Why segment k of track `it` cannot slide in this version, or null.
  function slideRefusal(board, it, k, opts) {
    if (!it || it.kind !== "track" || !(it.points?.length >= 2) || layerIndex(it.layer) < 0) return "Choose a copper track segment to slide.";
    if (it.locked) return "The track is locked — unlock in Inspector to slide it.";
    const p = it.points, arc = it.arc || globalThis.Waffle?.pathArc?.(it);
    // Tessellated arcs: short segments that turn by small angles.
    const turn = i => { const a = p[i - 1], b = p[i], c = p[i + 1], x = [b[0] - a[0], b[1] - a[1]], y = [c[0] - b[0], c[1] - b[1]], l = Math.hypot(...x) * Math.hypot(...y);
      return l > 0 ? Math.acos(Math.max(-1, Math.min(1, (x[0] * y[0] + x[1] * y[1]) / l))) : 0; };
    const soft = i => i > 0 && i < p.length - 1 && (t => t > 1e-3 && t < 0.35)(turn(i));
    if (arc || k >= 0 && k < p.length - 1 && dist(p[k], p[k + 1]) < 0.6 && (soft(k) || soft(k + 1))) return "Arc tracks do not slide yet.";
    if (pairTracks(board, [it.id], opts).length) return "Differential pair tracks do not slide yet: use Route › Interactive differential pair routing or Route › Differential pairs › Retrace differential pair….";
    if (meanderTrack(board, it)) return "Length-tuning meanders do not slide: retune them with Route › Interactive length tuning.";
    if (!(k >= 0 && k < p.length - 1)) return "Choose a segment of the track to slide.";
    if (dist(p[k], p[k + 1]) < 1e-6) return "This segment has no length.";
    return null;
  }
  function refusedSlide(message, mode) {
    const out = {preview:[], pushed:[], hidden:[], vias:[], status:"refused", statusName:SLIDE_STATUS.refused, statusText:message, refused:message, mode:"slide", modeName:MODE_NAMES[mode],
      conflictMode:mode, offset:0, wanted:0, held:false, blocker:null, shoved:[], plan:{add:[], remove:[], modify:[]}};
    return {refused:message, get state() { return {refused:message, mode}; }, move:() => out, preview:() => out, commit:() => ({add:[], remove:[], modify:[], status:"refused", refused:message, message, moved:[], pushed:[]}),
      cancel() {}, cycleMode:() => mode, setMode:() => mode, world:null};
  }
  // o: {id, seg | at:[x, y], mode, pushVias, locked, corner, glossEffort ("off" by default), pushBudgetMs,
  //   removeLoops, rules, project, revision, world}. move(delta [dx, dy] | offset | {point} | {offset}) ->
  //   preview; commit() -> plan for apply(); cancel().
  function slideSession(board, defs, o = {}) {
    if (!board || board.kind && board.kind !== "pcb") throw Error("Open a PCB layout to slide a track.");
    const it = (board.items || []).find(i => i.id === o.id && i.kind === "track");
    if (!it) throw Error("Choose a track to slide.");
    const P0 = (it.points || []).map(p => [p[0], p[1]]);
    let k = Number.isInteger(o.seg) ? o.seg : -1, mode = MODES.includes(o.mode) ? o.mode : "walkaround";
    if (k < 0 && Array.isArray(o.at)) for (let i = 1, best = Infinity; i < P0.length; i++) { const d2 = pt2(o.at[0], o.at[1], P0[i - 1][0], P0[i - 1][1], P0[i][0], P0[i][1]); if (d2 < best - 1e-12) { best = d2; k = i - 1; } }
    const refusal = slideRefusal(board, it, k, o);
    if (refusal) return refusedSlide(refusal, mode);
    const rules = rulesFor(board, o.rules, o.project, defs), W = worldFor(board, defs, o.holes !== undefined ? o : {...o, holes:rules.holes}), sc = W.scene;
    sc.reset();
    const own = W.ownerById.get(it.id);
    if (own == null) return refusedSlide("This track has no copper to slide.", mode);
    const li = layerIndex(it.layer), net = W.owners[own].net, netName = it.net || "";
    const A = P0[k], B = P0[k + 1], L = dist(A, B), u = [(B[0] - A[0]) / L, (B[1] - A[1]) / L], n = [-u[1], u[0]];
    const ruled = (() => { try { return rules.corners(netName).style; } catch { return null; } })();
    const base = P0.length > 2 ? (isOctilinear(P0) ? (isOrthogonal(P0) ? "90" : "45") : "any") : baseCorner(o.corner || ruled || "45");
    const lockedIds = new Set([...(board.items || []).filter(i => i.locked).map(i => i.id), ...(o.locked || [])]);
    const pushVias = o.pushVias !== false, pushMs = finite(o.pushBudgetMs) ? o.pushBudgetMs : 5, maxShoves = o.maxShoves || 48;
    const glossEffort = ["weak", "strong"].includes(o.glossEffort) ? o.glossEffort : "off";
    const along = p => (p[0] - A[0]) * u[0] + (p[1] - A[1]) * u[1];
    // ---- what moves: the track, its joint neighbours and the tracks that end on the segment (T-junctions)
    const items = new Map();   // owner -> {item, pts (original)}
    const note = ow => { if (!items.has(ow)) items.set(ow, {owner:ow, item:W.owners[ow].item, pts:W.owners[ow].item.points.map(p => [p[0], p[1]])}); };
    note(own);
    const free = ow => { const r = W.owners[ow], t = r.item; return r.kind === "track" && !r.parent && !t.locked && !lockedIds.has(r.id) && t.points?.length >= 2 && !t.arc && !globalThis.Waffle?.pathArc?.(t) && !meanderTrack(board, t); };
    // A T-junction (or other same-net copper) on segment q-v bounds how far it may shorten: the touching point nearest v.
    const limitOn = (ow, q, v) => { const j = junctions(W, ow, net, li, [q, v]).pts; return j.length > 2 ? j[j.length - 2] : null; };
    // An end of the segment: open (nothing touches it), fixed (pad, via, branch), self (the next segment of the
    // track) or joint (another track item); Q is the neighbour's far vertex, `before` the copper kept as it is, up to
    // Q (up to V itself for a fixed end, so a fixed bend keeps the rest of the track beyond it).
    const endOf = (kind, e, V, Q = V, before = [V], limit = null, owner = -1, reversed = false) => ({kind, e, V, inward:e ? [-u[0], -u[1]] : u, Q, before, limit, owner, reversed});
    const ends = [0, 1].map(e => {
      const V = e ? B : A, idx = e ? k + 1 : k, interior = e ? idx < P0.length - 1 : idx > 0;
      const others = touching(W, V, 0, li, li, net, own);
      if (interior) {
        if (others.length) return endOf("fixed", e, V, V, e ? P0.slice(k + 1).reverse() : P0.slice(0, k + 1));
        const Q = P0[e ? idx + 1 : idx - 1];
        return endOf("self", e, V, Q, e ? P0.slice(k + 2).reverse() : P0.slice(0, k), limitOn(own, Q, V));
      }
      if (!others.length) return endOf("open", e, V);
      if (others.length === 1 && free(others[0])) {
        const N = W.owners[others[0]].item.points, atEnd = dist(N[N.length - 1], V) <= 1e-4, atStart = dist(N[0], V) <= 1e-4;
        if (atEnd !== atStart) {
          const Nq = (atEnd ? N : N.slice().reverse()).map(p => [p[0], p[1]]), Q = Nq[Nq.length - 2];
          note(others[0]);
          return endOf("joint", e, V, Q, Nq.slice(0, -1), limitOn(others[0], Q, V), others[0], !atEnd);
        }
      }
      return endOf("fixed", e, V);
    });
    const tees = [];
    {
      // Copper at an end of the segment is that end's joint, pad or branch.
      const m = candidates(W, A[0], A[1], B[0], B[1], 1e-3, li, li), list = W.qb.slice(0, m), seen = new Set([...touching(W, A, 0, li, li, net, own), ...touching(W, B, 0, li, li, net, own)]);
      for (const f of list) {
        const ow = W.own[f];
        if (ow < 0 || ow === own || W.net[f] !== net || seen.has(ow) || fdist(W, f, A[0], A[1], B[0], B[1]) > 1e-4) continue;
        seen.add(ow);
        const rec = W.owners[ow], N = rec.kind === "track" && !rec.parent ? rec.item.points : null;
        // Teardrops follow on their own: the editor's settle rebuilds them after the drop.
        if (rec.item?.teardrop) continue;
        const on = p => pt2(p[0], p[1], A[0], A[1], B[0], B[1]) < 1e-8;
        if (!N || N.length < 2 || on(N[0]) === on(N[N.length - 1])) return refusedSlide("Other copper of this net (a via, pad or crossing track) joins the middle of this segment; it does not slide yet.", mode);
        if (!free(ow)) return refusedSlide("A locked or tuned track joins the middle of this segment; it does not slide.", mode);
        const atEnd = on(N[N.length - 1]), Nq = (atEnd ? N : N.slice().reverse()).map(p => [p[0], p[1]]), E2 = Nq[Nq.length - 1], Q = Nq[Nq.length - 2];
        note(ow);
        tees.push({owner:ow, reversed:!atEnd, E2, Q, before:Nq.slice(0, -1), limit:limitOn(ow, Q, E2)});
      }
    }
    // Same-net copper the touched tracks touch now (pads, vias, other tracks; not teardrops, which settle rebuilds).
    // commit() refuses a slide that would leave one of them untouched.
    const contactsOf = tracks => new Set([...tracks].flatMap(([ow, pts]) => [...touchedBy(W, pts, (items.get(ow).item.width || 0) / 2, li, net, items, 1e-4)].filter(o2 => W.owners[o2].net === net && !W.owners[o2].item?.teardrop)));
    const contacts = contactsOf(new Map([...items].map(([ow, t]) => [ow, t.pts])));
    const pinKey = p => round6(p[0]) + "," + round6(p[1]), pins = new Set();
    for (const [ow, t] of items) for (const p of t.pts) if (touching(W, p, 0, li, li, net, ow).some(o2 => !W.owners[o2].item?.teardrop)) pins.add(pinKey(p));
    for (const x of [...ends, ...tees]) if (x.limit) pins.add(pinKey(x.limit));
    // The touched copper leaves the world for the session (its new shape is checked on its own); finish() restores it.
    const killed = [];
    for (const ow of items.keys()) for (let f = W.owners[ow].first, e = f + W.owners[ow].count; f < e; f++) if (!(W.dead[f] & 5)) { W.dead[f] |= 4; killed.push(f); }
    // ---- the shape at offset d
    // Where line q->v, carried on past v or cut back, meets the moved line (v lies on the original line):
    // {X}, {parallel}, or {collapse} when it would shrink past q or past `stop`.
    function meet(q, v, d, stop) {
      const w = [v[0] - q[0], v[1] - q[1]], wl = Math.hypot(w[0], w[1]), wn = w[0] * n[0] + w[1] * n[1];
      if (wl < 1e-9 || Math.abs(wn) < 1e-6 * wl) return {parallel:true};
      const t = d / wn;
      if ((1 + t) * wl < (stop ? dist(q, stop) : 0) + SLIDE_MIN) return {collapse:true};
      return {X:[v[0] + t * w[0], v[1] + t * w[1]]};
    }
    // A jog from fixed point F to the moved line, meeting it at Y (45° inward, or square when `square`).
    // The jog never folds back onto the copper it leaves (P, the kept point before F): that would turn sharper
    // than 90°, so it then goes square or 45° outward instead.
    function jog(F, d, inward, square, P) {
      const h = d - ((F[0] - A[0]) * n[0] + (F[1] - A[1]) * n[1]), Fp = [F[0] + n[0] * h, F[1] + n[1] * h];
      if (Math.abs(h) < 1e-9) return {path:[F], Y:F};
      const at = k => [Fp[0] + inward[0] * k * Math.abs(h), Fp[1] + inward[1] * k * Math.abs(h)];
      const tries = square || base === "90" ? [Fp] : [at(1), Fp, at(-1)];
      const folds = Y => P && ((F[0] - P[0]) * (Y[0] - F[0]) + (F[1] - P[1]) * (Y[1] - F[1])) < -1e-9 * dist(P, F) * dist(F, Y);
      const Y = tries.find(y => !folds(y)) || tries[0];
      return {path:connector(F, Y, base, false), Y};
    }
    // One end: {lead (fixed side, from the far end towards the segment, before E), E, nb (the joint neighbour's new points or null)}.
    function side(end, d, square) {
      const {V, inward} = end, out = (lead, E, nb = null) => ({lead, E, nb}), before = end.before;
      if (end.kind === "open") return out([], [V[0] + n[0] * d, V[1] + n[1] * d]);
      if (end.kind === "fixed") { const j = jog(V, d, inward, square, before[before.length - 2]); return out([...before.slice(0, -1), ...j.path.slice(0, -1)], j.Y); }
      const r = meet(end.Q, V, d, end.limit), self = end.kind === "self";
      if (r.X) return self ? out(before, r.X) : out([], r.X, [...before, r.X]);
      if (r.parallel) { const j = jog(V, d, inward, square, end.Q); return self ? out([...before, ...j.path.slice(0, -1)], j.Y) : out(j.path.slice(0, -1), j.Y, [...before, V]); }
      const kept = end.limit ? [...before, end.limit] : before, F = kept[kept.length - 1], j = jog(F, d, inward, square, kept[kept.length - 2]);
      return self ? out([...kept, ...j.path.slice(1, -1)], j.Y) : out(j.path.slice(0, -1), j.Y, kept);
    }
    // simplify() that never drops a vertex where other copper joins (a fixed bend, a T point): each run between
    // two such vertices is simplified on its own.
    function pinned(pts) {
      const out = [];
      for (let i = 0, from = 0; i < pts.length; i++) if (i === pts.length - 1 || i > from && pins.has(pinKey(pts[i]))) { const run = simplify(pts.slice(from, i + 1)); out.push(...(out.length ? run.slice(1) : run)); from = i; }
      return out;
    }
    const orient = (pts, reversed) => reversed ? pts.slice().reverse() : pts;
    function shapeAt(d) {
      let s0 = side(ends[0], d, false), s1 = side(ends[1], d, false);
      if (along(s1.E) - along(s0.E) < SLIDE_MIN) { s0 = side(ends[0], d, true); s1 = side(ends[1], d, true); }
      const sA = along(s0.E), sB = along(s1.E);
      if (sB - sA < SLIDE_MIN) return {ok:false, why:"the segment would vanish"};
      const tracks = new Map(), remove = [];
      for (const [ow, t] of items) tracks.set(ow, t.pts);
      tracks.set(own, pinned([...s0.lead, s0.E, s1.E, ...s1.lead.slice().reverse()]));
      for (const e of [0, 1]) {
        const s = e ? s1 : s0, end = ends[e];
        if (!s.nb) continue;
        const pts = trackPoints(s.nb);
        if (pts.length < 2) { tracks.delete(end.owner); remove.push(end.owner); } else tracks.set(end.owner, orient(pinned(pts), end.reversed));
      }
      const room = Math.min(1e-3, (sB - sA) / 4);
      for (const t of tees) {
        const r = meet(t.Q, t.E2, d, t.limit);
        let pts;
        if (r.X && along(r.X) > sA + room && along(r.X) < sB - room) pts = [...t.before, r.X];
        else {
          const kept = r.collapse && t.limit ? [...t.before, t.limit] : t.before, F = kept[kept.length - 1];
          const h = d - ((F[0] - A[0]) * n[0] + (F[1] - A[1]) * n[1]), s = Math.max(sA + room, Math.min(sB - room, along(F)));
          const Y = [A[0] + u[0] * s + n[0] * d, A[1] + u[1] * s + n[1] * d];
          pts = Math.abs(h) < 1e-9 && dist(F, Y) < 1e-9 ? kept : [...kept, ...connector(F, Y, base, false).slice(1)];
        }
        tracks.set(t.owner, orient(pinned(pts), t.reversed));
      }
      return {ok:true, d, tracks, remove, EA:s0.E, EB:s1.E};
    }
    // The part of polyline b that differs from a (with one unchanged vertex on each side), or null.
    function changed(a, b) {
      const same = (p, q) => Math.abs(p[0] - q[0]) < 1e-9 && Math.abs(p[1] - q[1]) < 1e-9;
      let i = 0; while (i < a.length && i < b.length && same(a[i], b[i])) i++;
      if (i === a.length && i === b.length) return null;
      let j = 0; while (j < a.length - i && j < b.length - i && same(a[a.length - 1 - j], b[b.length - 1 - j])) j++;
      return b.slice(Math.max(0, i - 1), Math.min(b.length, b.length - j + 1));
    }
    // ---- clearance: one context per width; copper that already violated before the slide does not hold it
    const ctxs = new Map();
    function ctxOf(width) {
      let c = ctxs.get(width);
      if (c) return c;
      c = makeContext(W, rules, {layer:it.layer, hw:width / 2, net, netName, base, dirs:{"45":8, "90":4, any:16}[base]});
      for (const t of items.values()) for (let i = 1; i < t.pts.length; i++) {
        const a = t.pts[i - 1], b = t.pts[i], m = candidates(W, a[0], a[1], b[0], b[1], c.reach, li, li), list = W.qb.slice(0, m);
        for (const f of list) { const req = required(c, f); if (req >= 0 && fdist(W, f, a[0], a[1], b[0], b[1]) < req - TOL) c.exempt.add(f); }
      }
      ctxs.set(width, c);
      return c;
    }
    const hard = f => { const q = W.net[f], ow = W.own[f]; return q === OUTLINE || q === KEEPOUT || ow >= 0 && (!!W.owners[ow].item?.locked || lockedIds.has(W.owners[ow].id)); };
    function hardHit(c, pts) {
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i], m = candidates(W, a[0], a[1], b[0], b[1], c.reach, li, li), list = W.qb.slice(0, m);
        for (const f of list) { if (!hard(f) || c.exempt.has(f)) continue; const req = required(c, f); if (req >= 0 && fdist(W, f, a[0], a[1], b[0], b[1]) < req - TOL) return {seg:i - 1, f}; }
      }
      return null;
    }
    function describe(ow, f = -1) {
      const q = f >= 0 ? W.net[f] : null;
      if (q === OUTLINE || ow >= 0 && W.owners[ow].kind === "outline") return "the board edge";
      if (ow >= 0 && W.owners[ow].kind === "region") return "board region " + W.owners[ow].region + ", which has no " + it.layer + " copper";
      if (q === KEEPOUT || ow >= 0 && W.owners[ow].kind === "keepout") return "a keep-out";
      const rec = ow >= 0 ? W.owners[ow] : null;
      if (!rec) return "this track";
      const lk = rec.item?.locked || lockedIds.has(rec.id) ? "locked " : "", on = rec.net >= 0 ? " of " + W.netName(rec.net) : "";
      if (q === HOLE || q === BORE) return "a drill hole";
      if (rec.item?.kind === "pad") return lk + "pad " + (rec.parent?.ref ? rec.parent.ref + "-" : "") + (rec.item?.number ?? "") + on;
      return (lk ? "a locked " : "a ") + (rec.kind === "via" ? "via" : rec.kind === "track" ? "track" : "copper object") + on;
    }
    // First new conflict of a shape (hardOnly: board edge, keep-outs and locked copper only).
    function conflict(g, hardOnly) {
      for (const [ow, pts] of g.tracks) {
        const span = changed(items.get(ow).pts, pts);
        if (!span || span.length < 2) continue;
        const c = ctxOf(items.get(ow).item.width || 0), h = hardOnly ? hardHit(c, span) : pathHit(c, span, false);
        if (h) return {f:h.f, why:describe(W.own[h.f], h.f)};
      }
      return null;
    }
    const probe = (d, hardOnly) => { const g = shapeAt(d); return g.ok ? {g, hit:conflict(g, hardOnly)} : {g:null, hit:{why:g.why}}; };
    const c0 = ctxOf(it.width || 0), STEP = Math.max(0.02, 0.6 * (c0.hw + Math.min(c0.clr[NONET + NET0], c0.clr[OUTLINE + NET0])));
    // ---- walkaround, stop and ignore: the last clear offset on the way from 0 to d
    const lim = new Map();
    function clearTo(d, hardOnly) {
      const s = d < 0 ? -1 : 1, D = Math.abs(d), key = s + (hardOnly ? "h" : "w");
      let m = lim.get(key); if (!m) lim.set(key, m = {clear:0, block:Infinity, hold:null});
      if (D >= m.block) return m.hold;
      if (D <= m.clear) { const r = probe(d, hardOnly); if (!r.hit) return {d, g:r.g}; m.clear = 0; }
      for (let a = m.clear, guard = 0; guard < 1e5; guard++) {
        const b = Math.min(D, a + STEP), r = probe(s * b, hardOnly);
        if (r.hit) {
          let lo = a, hi = b, why = r.hit.why;
          for (let i = 0; i < 24 && hi - lo > 2e-5; i++) { const mid = (lo + hi) / 2, q = probe(s * mid, hardOnly); if (q.hit) { hi = mid; why = q.hit.why; } else lo = mid; }
          lo = lo - 1e-5 < SLIDE_MIN ? 0 : lo - 1e-5;
          m.clear = lo; m.block = hi; m.hold = {d:s * lo, g:shapeAt(s * lo), held:true, why};
          return m.hold;
        }
        m.clear = a = b;
        if (b >= D) return {d, g:r.g};
      }
      return {d:0, g:shapeAt(0)};
    }
    // ---- push and hug: shove other-net copper out of the way of the changed spans
    let tuned = null;
    function shoveFor(g) {
      sc.reset();
      const heads = [];
      for (const [ow, pts] of g.tracks) {
        const w = items.get(ow).item.width || 0, span = changed(items.get(ow).pts, pts);
        if (span && span.length > 1) heads[ow === own ? "unshift" : "push"]({pts:span, hw:w / 2, net, net2:-99, lo:li, hi:li});
        sc.addLine(pts, w / 2, li, li, net);
      }
      if (!heads.length) return {ok:true, mods:new Map()};
      const c = ctxOf(it.width || 0);
      c.until = clock() + pushMs;
      // Length-tuning meanders hold the slide rather than being reshaped.
      tuned ??= new Set([...lockedIds, ...(board.items || []).filter(i => i.kind === "track" && i.net !== netName && meanderTrack(board, i)).map(i => i.id)]);
      const r = shove(null, c, heads, {ms:pushMs, shoves:maxShoves, locked:tuned, pushVias});
      if (!r.ok) return {ok:false, why:r.why === "budget" ? "too much copper to push" : (r.why === "immovable" ? "" : "no room to push ") + describe(r.owner)};
      return {ok:true, mods:new Map(sc.mods)};
    }
    function tryPush(d) {
      sc.reset();
      const r = probe(d, false);
      if (!r.g) return {ok:false, why:r.hit.why};
      if (!r.hit) return {ok:true, d, g:r.g, mods:null};
      const h = conflict(r.g, true);
      if (h) return {ok:false, why:h.why};
      const s = shoveFor(r.g);
      return s.ok ? {ok:true, d, g:r.g, mods:s.mods} : {ok:false, why:s.why};
    }
    function pushTo(d) {
      const s = d < 0 ? -1 : 1, D = Math.abs(d), key = s + "p";
      let m = lim.get(key); if (!m) lim.set(key, m = {good:0, bad:Infinity, hold:null});
      if (D >= m.bad) return m.hold;
      const r = tryPush(d);
      if (r.ok) { if (D > m.good) m.good = D; return r; }
      let lo = D > m.good ? m.good : 0, hi = D, why = r.why, best = null;
      for (let i = 0; i < 4 && hi - lo > 1e-3; i++) { const mid = (lo + hi) / 2, q = tryPush(s * mid); if (q.ok) { lo = mid; best = q; } else { hi = mid; why = q.why; } }
      if (!best) best = tryPush(s * lo);
      if (!best.ok) best = {d:0, g:shapeAt(0), mods:null};
      if (lo < SLIDE_MIN && best.d) best = {d:0, g:shapeAt(0), mods:null};
      m.good = lo; m.bad = hi; m.hold = {...best, held:true, why};
      return m.hold;
    }
    // ---- the session
    let alive = true, last = null;
    // NaN for anything that is not a finite offset, delta or point (nothing given is offset 0).
    function offsetOf(x) {
      if (x == null) return 0;
      if (typeof x === "number") return x;
      const xy = v => Array.isArray(v) && v.length === 2 && finite(v[0]) && finite(v[1]);
      if (xy(x)) return x[0] * n[0] + x[1] * n[1];
      if (x && xy(x.point)) return (x.point[0] - A[0]) * n[0] + (x.point[1] - A[1]) * n[1];
      return x && typeof x.offset === "number" ? x.offset : NaN;
    }
    function move(x) {
      if (!alive) throw Error("This slide has ended.");
      let want = offsetOf(x);
      if (!finite(want)) { const kept = last ? last.out : move(0); return {...kept, statusText:"Slide · not a finite offset or point: nothing moved"}; }
      if (Math.abs(want) < SLIDE_MIN) want = 0;
      if (last && last.want === want && last.mode === mode) return last.out;
      const t1 = now();
      sc.reset();
      const r = mode === "push" || mode === "hug" ? pushTo(want) : clearTo(want, mode === "ignore");
      const bad = mode === "ignore" && !r.held && conflict(r.g, false);
      const status = r.held ? "blocked" : r.mods?.size ? "pushed" : bad ? "violation" : "ok";
      const preview = [], pushed = [], hidden = [], modify = [], remove = r.g.remove.map(ow => W.owners[ow].id);
      for (const t of items.values()) hidden.push(t.item.id);
      for (const [ow, pts] of r.g.tracks) {
        const t = items.get(ow).item;
        preview.push({id:t.id, points:pts, width:t.width, layer:t.layer, net:netName, head:ow === own});
        if (changed(items.get(ow).pts, pts)) modify.push({id:t.id, points:trackPoints(pts)});
      }
      for (const [ow, g] of r.mods || []) {
        const rec = W.owners[ow]; hidden.push(rec.id);
        if (g.kind === "track") pushed.push({id:rec.id, kind:"track", points:g.points, width:g.width, layer:g.layer, net:W.netName(g.net)});
        else pushed.push({id:rec.id, kind:"via", x:g.x, y:g.y, diameter:g.diameter, drill:rec.item.drill, net:W.netName(g.net)});
      }
      const mm = v => Waffle.units.readout(v, o.unit);
      const text = "Slide · " + MODE_NAMES[mode] + " · " + (r.held ? "held at " + mm(r.d) + " by " + r.why : status === "pushed" ? mm(r.d) + " · " + r.mods.size + " shoved" : mm(r.d) + (bad ? " · violates clearance to " + bad.why : ""));
      const out = {preview, pushed, hidden, vias:[], status, statusName:SLIDE_STATUS[status], statusText:text, mode:"slide", modeName:MODE_NAMES[mode], conflictMode:mode,
        offset:r.d, wanted:want, held:!!r.held, blocker:r.held ? r.why : bad ? bad.why : null, shoved:[...(r.mods || new Map()).keys()].map(ow => W.owners[ow].id), segment:k, ms:now() - t1,
        plan:{add:[], remove, modify:[...modify, ...shovedModify(W, r.mods || new Map())]}};
      last = {want, mode, out, r};
      return out;
    }
    // Weak gloss of the changed spans, the slid segment pinned.
    function glossed(r) {
      const tracks = new Map(r.g.tracks), pours = poursOf(W, {defs, project:o.project});
      sc.reset();
      for (const [ow, g] of r.mods || []) sc.set(ow, g);
      for (const [ow, pts] of tracks) {
        const t = items.get(ow), w = t.item.width || 0, span = changed(t.pts, pts);
        if (!span || pts.length < 3) continue;
        const c = ctxOf(w), first = pts.indexOf(span[0]), lastI = first + span.length - 1, pins = [first, lastI];
        if (ow === own) for (const E of [r.g.EA, r.g.EB]) { const i = pts.findIndex(p => dist(p, E) < 1e-9); if (i > first && i < lastI) pins.push(i); }
        pins.sort((x, y) => x - y);
        const out = pts.slice(0, first + 1);
        for (let q = 1; q < pins.length; q++) {
          let piece = pts.slice(pins[q - 1], pins[q] + 1);
          if (piece.length > 2) {
            c.until = clock() + 6;
            const style = isOctilinear(piece) ? (base === "90" && isOrthogonal(piece) ? "90" : "45") : "any";
            piece = optimize(c, piece, style, 120, false, (2 * w + c.maxClr) ** 2 * 2, keeper(c, piece, pours));
          }
          out.push(...piece.slice(1));
        }
        out.push(...pts.slice(lastI + 1));
        tracks.set(ow, simplify(out));
      }
      sc.reset();
      return tracks;
    }
    function finish() { if (!alive) return; alive = false; sc.reset(); for (const f of killed) W.dead[f] &= ~4; }
    const api = {
      get state() { return {id:it.id, seg:k, mode, corner:base, offset:last ? last.out.offset : 0, involved:[...items.values()].map(t => t.item.id), tees:tees.length, ends:ends.map(e => e.kind), refused:null}; },
      refused:null,
      // Pointer moves and the commit run under the real-time backstop (realtime()): capped in a browser.
      move:x => realtime(() => move(x)),
      preview:() => last ? last.out : move(0),
      commit(x) { return realtime(() => api.commitAt(x), {action:true}); },
      commitAt(x) {
        const out = x !== undefined ? move(x) : last ? last.out : move(0), r = last.r;
        const tracks = glossEffort !== "off" ? glossed(r) : r.g.tracks;
        // Every same-net contact the touched tracks had must still touch them.
        sc.reset(); for (const [ow, g] of r.mods || []) sc.set(ow, g);
        const kept = contactsOf(tracks), lost = [...contacts].find(ow => !kept.has(ow));
        if (lost != null) {
          finish();
          const message = "Not slid: it would disconnect " + describe(lost) + " from the track.";
          return {add:[], remove:[], modify:[], moved:[], pushed:[], redundant:[], status:"refused", refused:message, offset:0, wanted:out.wanted, held:false, blocker:message, message};
        }
        const modify = [], moved = [];
        for (const [ow, pts] of tracks) if (changed(items.get(ow).pts, pts)) { const id = items.get(ow).item.id; modify.push({id, points:trackPoints(pts)}); moved.push(id); }
        // The old copper is back for the loop search: a ring that already existed stays.
        sc.reset(); for (const f of killed) W.dead[f] &= ~4; killed.length = 0;
        const skip = new Set([...[...items.values()].map(t => t.item.id), ...out.shoved]);
        // Only copper the slide made redundant: what was already redundant against the old shape (a ring) stays.
        const touched = [...tracks].filter(([ow, pts]) => changed(items.get(ow).pts, pts)), shape = list => list.map(points => ({layer:it.layer, points}));
        const was = new Set(o.removeLoops === false ? [] : loops(W, net, shape(touched.map(([ow]) => items.get(ow).pts)), skip));
        const extra = o.removeLoops === false ? [] : loops(W, net, shape(touched.map(([, pts]) => pts)), skip).filter(id => !was.has(id));
        finish();
        return {add:[], remove:[...out.plan.remove, ...extra], modify:[...modify, ...shovedModify(W, r.mods || new Map())], moved, pushed:out.shoved.slice(), redundant:extra,
          status:out.status, offset:out.offset, wanted:out.wanted, held:out.held, blocker:out.blocker, message:out.statusText};
      },
      cancel() { finish(); last = null; },
      cycleMode(step = 1) { mode = MODES[(MODES.indexOf(mode) + MODES.length + step) % MODES.length]; lim.clear(); last = null; return mode; },
      setMode(m) { if (MODES.includes(m)) { mode = m; lim.clear(); last = null; } return mode; },
      world:W
    };
    return api;
  }

  // ---------------------------------------------------------------- tabbed routing
  // Capacitive tabs along tracks (Intel-style "tabbed routing"): T-shaped or trapezoid
  // stubs of the track's own net, as plain tracks so they plot as Gerber strokes and
  // DRC treats them as same-net copper. Each tab is clearance-checked; a pair's inner
  // tabs are staggered and clamped to keep the pair's minimum gap.
  function tabs(board, defs, o = {}) {
    const t0 = now(), rules = rulesFor(board, o.rules, o.project, defs), W = worldFor(board, defs, o.holes !== undefined ? o : {...o, holes:rules.holes});
    W.scene.reset(); W.n = W.nPersist;
    const ids = new Set(o.ids || []);
    const tracks = (board.items || []).filter(i => i.kind === "track" && ids.has(i.id) && Array.isArray(i.points) && i.points.length >= 2 && layerIndex(i.layer) >= 0 && i.width > 0);
    const shape = o.shape === "trapezoid" ? "trapezoid" : "T", idOf = o.makeId || newId;
    const side0 = ["left", "right", "both", "inner", "outer", "alternate"].includes(o.side) ? o.side : "inner";
    const add = [], skipped = [], group = o.group === false ? null : o.groupId || "tabs-" + idOf();
    let uncoupledAdded = 0, count = 0;
    const dpO = diffPairOpts(o);
    // A pair partner for inner/outer sides: the nearest other-net selected track on the layer.
    const partnerOf = t => {
      let best = null, bd = Infinity;
      const DP = globalThis.WaffleDiffPair, pr = DP && t.net ? (() => { try { return DP.find(board, t.net, dpO); } catch { return null; } })() : null;
      const want = pr ? (pr.positive === t.net ? pr.negative : pr.positive) : null;
      for (const u of (board.items || [])) {
        if (u.kind !== "track" || u === t || u.layer !== t.layer || !u.points || u.net === t.net) continue;
        if (want ? u.net !== want : !ids.has(u.id)) continue;
        for (let i = 1; i < u.points.length; i++) for (const p of t.points) { const d = Math.sqrt(pt2(p[0], p[1], u.points[i - 1][0], u.points[i - 1][1], u.points[i][0], u.points[i][1])); if (d < bd) { bd = d; best = u; } }
      }
      return best;
    };
    const ctxFor = new Map();
    const context = (t, w) => {
      const k = t.layer + "|" + w + "|" + t.net;
      let c = ctxFor.get(k);
      if (!c) { const nid = W.netIds.has(t.net) ? W.netIds.get(t.net) : t.net ? 1e9 : NONET; c = makeContext(W, rules, {layer:t.layer, hw:w / 2, net:nid, netName:t.net || "", dirs:8}); ctxFor.set(k, c); }
      return c;
    };
    const inBox = p => !o.box || (p[0] >= o.box[0] && p[0] <= o.box[2] && p[1] >= o.box[1] && p[1] <= o.box[3]);
    for (const t of tracks) {
      const w = t.width, partner = side0 === "inner" || side0 === "outer" ? partnerOf(t) : null;
      const pitch = o.pitch > 0 ? o.pitch : Math.max(4 * w, 0.6), tabW = o.tabWidth > 0 ? o.tabWidth : 2 * w;
      const neck = o.neckWidth > 0 ? Math.min(o.neckWidth, tabW) : Math.min(w, tabW), headW = o.headWidth > 0 ? Math.min(o.headWidth, tabW) : Math.min(w, tabW);
      const nid = W.netIds.has(t.net) ? W.netIds.get(t.net) : t.net ? 1e9 : NONET, li = layerIndex(t.layer);
      const pts = t.points, cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
      const total = cum[cum.length - 1], win = o.window || [0, total];
      // Inner tabs of a pair's second net sit half a pitch along, between the first net's tabs.
      const stagger = partner && side0 === "inner" && String(t.net) > String(partner.net) ? pitch / 2 : 0;
      const margin = tabW / 2 + w;
      let k = 0;
      for (let s = Math.max(win[0], 0) + (o.offset ?? pitch / 2) + stagger; s <= Math.min(win[1], total) + 1e-9; s += pitch, k++) {
        // Arc traces (tessellated arcs, small turns per vertex) take tabs along the curve.
        const fr = tabFrame(pts, cum, s, margin);
        if (!fr) { skipped.push({track:t.id, at:s, reason:"corner"}); continue; }
        const {c, u} = fr, left = [-u[1], u[0]];
        if (!inBox(c)) continue;
        let sides;
        if (side0 === "left") sides = [1]; else if (side0 === "right") sides = [-1]; else if (side0 === "both") sides = [1, -1];
        else if (side0 === "alternate") sides = [k % 2 ? -1 : 1];
        else {
          if (!partner) { skipped.push({track:t.id, at:s, reason:"no partner"}); continue; }
          let bd = Infinity, sd = 1;
          for (let j = 1; j < partner.points.length; j++) {
            const p = partner.points[j - 1], q = partner.points[j], d = pt2(c[0], c[1], p[0], p[1], q[0], q[1]);
            if (d < bd) { bd = d; const dx = q[0] - p[0], dy = q[1] - p[1], l2 = dx * dx + dy * dy || 1, tt = Math.max(0, Math.min(1, ((c[0] - p[0]) * dx + (c[1] - p[1]) * dy) / l2)); const x = p[0] + dx * tt - c[0], y = p[1] + dy * tt - c[1]; sd = x * left[0] + y * left[1] >= 0 ? 1 : -1; }
          }
          sides = [side0 === "inner" ? sd : -sd];
        }
        for (const sd of sides) {
          const n = [left[0] * sd, left[1] * sd];
          let len = o.tabLength > 0 ? o.tabLength : 1.5 * w;
          if (partner && side0 === "inner") {
            // Keep the pair's minimum gap (and clearance) between a tab and the partner trace.
            const dp = rules.diffPair(t.net, partner.net, "", t.layer), edge = Math.sqrt((() => { let m = Infinity; for (let j = 1; j < partner.points.length; j++) { const p = partner.points[j - 1], q = partner.points[j]; m = Math.min(m, pt2(c[0], c[1], p[0], p[1], q[0], q[1])); } return m; })()) - w / 2 - partner.width / 2;
            const keep = Math.max(dp.minGap || 0, finite(o.minGap) ? o.minGap : 0);
            len = Math.min(len, edge - keep - 1e-4);
            if (!(len > Math.max(headW, neck) * 0.5)) { skipped.push({track:t.id, at:s, reason:"gap"}); continue; }
          }
          const tab = shape === "T" ? tShape(c, u, n, w, len, tabW, neck, headW) : trapezoid(c, u, n, w, len, tabW, o.baseWidth > 0 ? o.baseWidth : Math.max(neck, tabW / 2), o.rowWidth > 0 ? o.rowWidth : Math.min(w, len));
          let clear = true;
          for (const piece of tab) { if (pathHit(context(t, piece.width), piece.points, true)) { clear = false; break; } }
          if (!clear) { skipped.push({track:t.id, at:s, reason:"clearance"}); continue; }
          for (const piece of tab) {
            const item = {id:idOf(), kind:"track", points:piece.points.map(p => [round6(p[0]), round6(p[1])]), width:piece.width, layer:t.layer, net:t.net || ""};
            if (group) item.groupId = group;
            add.push(item);
            W.scene.addLine(piece.points, piece.width / 2, li, li, nid);
          }
          count++;
          if (partner && side0 === "outer") uncoupledAdded += len;
        }
      }
    }
    W.scene.reset(); W.n = W.nPersist;
    return {add, remove:[], modify:[], tabs:count, items:add.length, skipped, uncoupledAdded, groupId:group, ms:now() - t0};
  }
  // Position and tangent at arc length s, or null within `margin` of a track end or a corner.
  // Vertices turning less than `bend` (arc tessellation) are smooth: the tangent is the chord
  // across the tab's own width, so tabs follow arcs.
  function tabFrame(pts, cum, s, margin, bend = 0.35) {
    const total = cum[cum.length - 1];
    if (s < margin || total - s < margin) return null;
    const at = q => { let k = 1; while (k < pts.length - 1 && cum[k] < q) k++; const L = cum[k] - cum[k - 1], f = L > 1e-12 ? (q - cum[k - 1]) / L : 0; return [pts[k - 1][0] + (pts[k][0] - pts[k - 1][0]) * f, pts[k - 1][1] + (pts[k][1] - pts[k - 1][1]) * f]; };
    const turn = k => { const ux = pts[k][0] - pts[k - 1][0], uy = pts[k][1] - pts[k - 1][1], vx = pts[k + 1][0] - pts[k][0], vy = pts[k + 1][1] - pts[k][1], lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
      return lu < 1e-12 || lv < 1e-12 ? 0 : Math.acos(Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv)))); };
    for (let k = 1; k < pts.length - 1; k++) if (cum[k] > s - margin && cum[k] < s + margin && turn(k) >= bend) return null;
    const h = Math.min(margin, 0.5 * margin + 1e-3), p0 = at(Math.max(0, s - h)), p1 = at(Math.min(total, s + h)), l = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    if (!(l > 1e-9)) return null;
    return {c: at(s), u: [(p1[0] - p0[0]) / l, (p1[1] - p0[1]) / l]};
  }
  // T tab: a neck from the track centre out to the head, and a head bar along the track.
  function tShape(c, u, n, w, len, tabW, neck, headW) {
    const h = w / 2 + len - headW / 2, tip = [c[0] + n[0] * h, c[1] + n[1] * h], half = Math.max(0, tabW / 2 - headW / 2);
    const bar = [[tip[0] - u[0] * half, tip[1] - u[1] * half], [tip[0] + u[0] * half, tip[1] + u[1] * half]];
    if (Math.abs(neck - headW) < 1e-9) return [{points:[c, tip, bar[0], bar[1]], width:neck}];
    return [{points:[c, tip], width:neck}, {points:bar, width:headW}];
  }
  // Trapezoid tab filled by a serpentine of overlapping strokes, from baseWidth at the
  // track edge to tabW at the tip (one track per tab).
  function trapezoid(c, u, n, w, len, tabW, baseW, rw) {
    rw = Math.max(1e-3, Math.min(rw, len));
    const h0 = w / 2, h1 = Math.max(h0, w / 2 + len - rw / 2);
    const rows = Math.max(1, Math.ceil((h1 - h0) / (0.7 * rw)));
    const pts = [[c[0], c[1]]];
    for (let r = 0; r <= rows; r++) {
      const h = h0 + (h1 - h0) * r / rows, f = (h - w / 2) / Math.max(1e-9, len - rw / 2), W2 = Math.max(rw, baseW + (tabW - baseW) * Math.max(0, Math.min(1, f)));
      const half = Math.max(0, W2 / 2 - rw / 2), dir = r % 2 ? 1 : -1;
      const m = [c[0] + n[0] * h, c[1] + n[1] * h];
      pts.push([m[0] + u[0] * half * dir, m[1] + u[1] * half * dir], [m[0] - u[0] * half * dir, m[1] - u[1] * half * dir]);
    }
    return [{points:pts.filter((p, i) => !i || dist(p, pts[i - 1]) > 1e-9), width:rw}];
  }

  const core = {clock, atDragStart, leftBehind, trackNow, movedTrack, meanderTrack, work:() => work, realtime, cap, capped:() => capOut, CAPS, STOPPED, moveFeatures, gridSearch, stampCells, viaParts, viaFitsSpan, viaSpanClear, viaPairClearance, viaClearsOwnVias, makeViaRecord, viaItems, shadowBoard, diffPairOpts, routingLayers, rasterViaLayers,
    layerIndex, layerName, rulesFor, worldFor, buildWorld, makeContext, walkaround, optimize, keeper, poursOf, shove, connector, fillet, simplify, pathLength, pt2,
    snapDirection, offsetPolyline, junctionClear, isArcTrack, sceneOverlays, sceneModifications, cycleWidthPreset, cycleViaPreset,
    pathHit, pathClear, segmentHit, segSeg2, truncate, candidates, fdist, crossesCopper, required, isOrthogonal, makeContextFor:makeContext, baseCorner, hasArc, sameNetAt, viaSpan, viaClear, movedViaClear, denial, regionTerminal,
    hdiRuleHints, staggerDirs, offsetPoint, placeSpan, partInterval, viaTooClose, previewVias, spansClear, holeGapFor, spanDia, spanDrill,
    boundaries, insideOutline, offArea, isOctilinear, round6, trackPoints, NONET, NET0, MODES, CORNERS, MODE_NAMES, CORNER_NAMES, shovedModify, loops, touching};
  return Object.freeze({begin, route, gloss, retrace, pairTracks, presets, apply, planHint, invalidate, updateWorld, world:worldFor, takeDragWorld, check, copperLayers, routingLayers, dragSession, slideSession, slideRefusal, tabs,
    modes:MODES.slice(), corners:CORNERS.slice(), modeNames:MODE_NAMES, cornerNames:CORNER_NAMES, dragStatusNames:DRAG_STATUS, slideStatusNames:SLIDE_STATUS, core});
})();
