"use strict";
if (!globalThis.WaffleResolvedLand && typeof require === "function") require("../pcb-editing/pcb-appearance.js");

if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// Length tuning and matched-length management.
//
//   Engine    netLength / lengths / xSignalLength: routed pad-to-pad length from the
//             copper graph of each net, with per-layer breakdown, via barrels from the
//             stackup, pin package length and an approximate propagation delay.
//             Cached results use each net's own tracks, vias and pad records so
//             edits only recompute the affected nets.
//   Patterns  tune / tunePair / tuneSkew: meanders inserted into one straight track
//             segment (trombone, accordion one- or two-sided, sawtooth; mitered, arc,
//             rounded or square corners) that reach a target length, keep their legs a
//             gap apart and are capped wherever a clearance callback reports an obstacle.
//   Session   begin(...).move/key/set/commit for interactive tuning, with gauge data.
//   Manager   open(ctx): matched-length groups, targets, auto-tune and CSV export.
//
// The model is millimetres. Edit plans are {add, remove, modify:[{id, set:{points}}], meanders?:{set, remove}}.
// Board data lives in board.lengthTuning = {version:1, groups:[], targets:{}, meanders?:[]}; xSignals are the signal model's
// (signals.js xsView).
globalThis.WaffleLength = (() => {
  const C0 = 0.299792458; // speed of light, mm per ps
  const now = () => globalThis.performance?.now?.() ?? Date.now();
  const DEFAULT_DK = 4.2, DEFAULT_THICKNESS = 1.6, DEFAULT_H = 0.2;

  // ------------------------------------------------------------------ geometry
  const {orientAt: orient, pointSegmentDistanceSquared: segPoint2, segmentDistanceSquared} = globalThis.WaffleGeometry;
  function polyLength(pts) {
    let s = 0;
    for (let i = 1; i < pts.length; i++) s += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    return s;
  }
  const round6 = v => Math.round(v * 1e6) / 1e6 + 0;
  const {index: layerIndex} = globalThis.WafflePCBAppearance;
  const layerName = i => i === 0 ? "Top" : i === 127 ? "Bottom" : "Inner " + i;
  const defOf = (defs, id) => defs?.get ? defs.get(id) : defs?.[id];
  function spanOf(layer) {
    if (layer === "Multi") return [0, 127];
    const n = layerIndex(layer); return n < 0 ? null : [n, n];
  }
  function copperLookup(board, defs) {
    let layers;
    return () => layers ??= globalThis.WaffleStackup?.copperLayers(board, defs) || ["Top", "Bottom"];
  }
  function padRecord(p, part, net, index, copper) {
    const PCB = WafflePCBAppearance, layer = PCB.padLayer(part, p), span = spanOf(layer);
    if (!span) return null;
    const L = WaffleResolvedLand, nominal = L.geometry(p), {at} = L.place(p, part);
    const unplated = p.drill > 0 && p.plated === false;
    const stacked = PCB.hasPadRows(p);
    if (!nominal && !stacked && !(p.drill > 0)) return null;
    const layers = PCB.padPlanes(p, layer, copper), lands = [];
    const physical = stacked ? (layer === "Multi" ? layers : copper()) : null;
    for (const key of layers) {
      const land = key == null ? nominal : L.geometry(p, key, physical);
      if (!land || land.holeOnly || unplated) continue;
      const {at, angle, mirror} = L.place(land, part), l = layerIndex(key);
      lands.push({land, at, angle, mirror, radius: L.radius(land), lo: key == null ? span[0] : l, hi: key == null ? span[1] : l});
    }
    const num = String(p.number ?? "");
    // Package pin length (mm) and/or delay (ps), e.g. from Design › xSignals… › Import pin delays.
    const pd = +(part?.pinDelays?.[num] ?? p.pinDelay ?? NaN), dieDelay = Number.isFinite(pd) ? pd : null;
    const die = +(part?.pinLengths?.[num] ?? part?.packageLengths?.[num] ?? p.packageLength ?? p.dieLength ?? (dieDelay != null ? dieDelay / (Math.sqrt(DEFAULT_DK) / C0) : 0)) || 0;
    return {id: part ? part.id : p.id, ref: part ? part.ref : "", number: num, net, x: at[0], y: at[1], lands,
      holeOnly: unplated || p.holeOnly === true || (!lands.length && nominal?.holeOnly), lo: span[0], hi: span[1], die, dieDelay, index};
  }
  function touches(placed, x, y, tol) {
    const {at, land, angle, mirror, radius} = placed;
    return Math.hypot(x - at[0], y - at[1]) <= radius + tol &&
      WaffleResolvedLand.distance(land, [x, y], at, angle, mirror) <= tol;
  }

  // ------------------------------------------------------------------ external modules (feature-detected)
  function ruleQuery(board, type, o) {
    const R = globalThis.WaffleRules; if (!R?.query) return null;
    const names = {length: ["length", "Length"], matchedLengths: ["matchedLengths", "MatchedLengths"],
      diffPairsRouting: ["diffPairsRouting", "DiffPairsRouting"], clearance: ["clearance", "Clearance"]}[type] || [type];
    for (const n of names) { try { const r = R.query(board, n, o); if (r !== undefined) return r; } catch { /* try the next spelling */ } }
    return null;
  }
  const num = (...v) => { for (const x of v) if (typeof x === "number" && Number.isFinite(x)) return x; return null; };
  function clearanceRule(board, net, other, layer) {
    const r = ruleQuery(board, "clearance", {net, net2: other, layer});
    const v = num(r?.gap, r?.clearance, r?.value, r?.min);
    return v ?? 0.2;
  }
  function lengthRule(board, net) {
    const r = ruleQuery(board, "length", {net});
    if (!r) return null;
    const min = num(r.min, r.minLength, r.minimum), max = num(r.max, r.maxLength, r.maximum);
    return min == null && max == null ? null : {min: min ?? 0, max, name: r.ruleName || r.name || "Length"};
  }
  function pairRule(board, pair, layer) {
    const r = ruleQuery(board, "diffPairsRouting", {pairName: pair, layer});
    if (!r) return null;
    return {gap: num(r.gapPreferred, r.gap, r.gapMin), width: num(r.widthPreferred, r.width, r.widthMin), maxUncoupled: num(r.maxUncoupled, r.maxUncoupledLength)};
  }
  function diffPairList(board) {
    try { const list = globalThis.WaffleRules?.diffPairs?.(board); if (Array.isArray(list) && list.length) return list; } catch { /* no rules */ }
    return [];
  }
  function netClassList(board) {
    let c = null;
    try { c = globalThis.WaffleRules?.netClasses?.(board); } catch { /* no rules */ }
    c = c || board?.netClasses || null;
    if (!c) return [];
    if (Array.isArray(c)) return c.map(x => ({name: x.name, nets: [...(x.nets || x.members || [])]}));
    return Object.entries(c).map(([name, nets]) => ({name, nets: [...(Array.isArray(nets) ? nets : nets?.nets || [])]}));
  }
  function matchedRuleGroups(board, opts) {
    try { const g = globalThis.WaffleRules?.matchedGroups?.(board, {project: opts?.project, boardNames: opts?.routingIndex?.groups.keys()}); if (Array.isArray(g)) return g; } catch { /* no rules */ }
    return [];
  }

  // net -> {gap, profile} for every member of a differential pair with a gap or impedance profile to time it by.
  function pairCoupling(board) {
    const R = globalThis.WaffleRules, out = new Map();
    if (!R?.diffPairs || !R?.resolver) return out;
    let pairs, resolve;
    try { pairs = R.diffPairs(board); if (!pairs.length) return out; resolve = R.resolver(board); } catch { return out; }
    for (const p of pairs) {
      let r = null; try { r = resolve("diffPairsRouting", {net: p.positive, pair: p.name}); } catch { r = null; }
      const gap = r?.gapPreferred > 0 ? r.gapPreferred : r?.gapMin > 0 ? r.gapMin : 0;
      if (!gap && !r?.impedanceProfile) continue;
      const o = {gap, profile: r?.impedanceProfile || null};
      out.set(p.positive, o); out.set(p.negative, o);
    }
    return out;
  }
  // Stackup: copper z for via barrels and per-layer propagation factors (ps/mm).
  function stackInfo(board, defs, usedLayers, index, project) {
    const S = globalThis.WaffleStackup, z = new Map();
    let thickness = null, source = "default";
    try {
      const stack = S?.get?.(board, defs, index), layers = stack?.layers;
      if (Array.isArray(layers) && layers.length) {
        const copper = layers.map((l, i) => (S.isCopper ? S.isCopper(l) : l.type === "Signal" || l.type === "Plane" || l.material === "Copper") ? i : -1).filter(i => i >= 0);
        let acc = 0; const at = [];
        for (const l of layers) { at.push(acc); acc += +l.thickness || 0; }
        thickness = acc;
        copper.forEach((li, n) => {
          const key = layers[li].key ?? (n === 0 ? "Top" : n === copper.length - 1 ? "Bottom" : "Inner " + n);
          const idx = layerIndex(key); if (idx < 0) return;
          z.set(idx, at[li] + (+layers[li].thickness || 0) / 2);
        });
        if (z.size) source = "stackup";
      }
    } catch { /* fall back to a uniform stack */ }
    if (!z.size) {
      try { const t = S?.thickness?.(board, defs); if (t > 0) thickness = t; } catch { /* default */ }
      thickness = thickness || (board?.thickness > 0 ? board.thickness : DEFAULT_THICKNESS);
      const used = [...new Set([0, 127, ...(usedLayers || [])])].sort((a, b) => a - b);
      used.forEach((l, i) => z.set(l, used.length > 1 ? thickness * i / (used.length - 1) : 0));
    }
    const factors = new Map();
    // odd: {gap, profile} of a differential pair's member (its odd-mode delay), else single-ended.
    function factor(layer, width, odd) {
      const key = layer * 1e4 + Math.round(width * 1000) + (odd ? "|" + Math.round((odd.gap || 0) * 1e4) + "|" + (odd.profile || "") : "");
      let f = factors.get(key);
      if (f !== undefined) return f;
      // Closed-form field solution of the layer (microstrip under mask, offset stripline; WaffleStackup.delay,
      // which falls back to WaffleImpedance.delayFallback), else that fallback alone (no stack-up module).
      let solved = null;
      try { solved = S?.delay?.(board, layer === 0 ? "Top" : layer === 127 ? "Bottom" : "Inner " + layer, width, defs, {gap: odd?.gap, profile: odd?.profile, index}); } catch { solved = null; }
      if (!(solved > 0)) solved = globalThis.WaffleImpedance?.delayFallback({outer: layer === 0 || layer === 127, w: width, h: DEFAULT_H, er: DEFAULT_DK}).delay;
      f = solved > 0 ? solved : Math.sqrt(DEFAULT_DK) / C0; // impedance.js not loaded: its inner-layer fallback
      factors.set(key, f); return f;
    }
    const zOf = l => z.has(l) ? z.get(l) : (l / 127) * (thickness || DEFAULT_THICKNESS);
    let sig = source + ":" + thickness + "|" + (S?.signature?.(board) || "");
    for (const [k, v] of z) sig += "," + k + ":" + v.toFixed(5);
    // Differential pair members are timed in odd mode: the pair's gap and impedance profile (Differential Pairs
    // Routing rule) by net; they enter the signature, so a gap edit re-times the pair.
    const odd = pairCoupling(board);
    for (const [n, o] of odd) sig += "|" + n + ":" + o.gap + ":" + (o.profile || "");
    const out = {zOf, factor, odd, viaFactor: Math.sqrt(DEFAULT_DK) / C0, thickness, source, sig};
    return globalThis.WaffleTiming?.wrapStack?.(board, defs, out, index, project) || out; // via delay model (timing-vision.js)
  }

  // ------------------------------------------------------------------ board index and net cache
  const caches = new WeakMap();
  function stateOf(board) {
    let s = caches.get(board);
    if (!s) { s = {revision: undefined, defs: null, nets: null, results: new Map(), graphs: new Map(), stack: null}; caches.set(board, s); }
    return s;
  }
  // 32-bit mixing of quantised numbers. Sums of item hashes are order-independent.
  function mix(h, v) { h = Math.imul(h ^ (Math.round(v * 1e5) | 0), 0x9e3779b1); return (h ^ (h >>> 15)) | 0; }
  function mixStr(h, s) { for (let c = 0; c < s.length; c++) h = mix(h, s.charCodeAt(c)); return h; }
  function bucketOf(map, net) {
    let b = map.get(net);
    if (!b) { b = {net, tracks: [], vias: [], pads: [], hash: 0, layers: 0}; map.set(net, b); }
    return b;
  }
  function samePads(pads, previous) {
    if (pads.length !== previous.length) return false;
    for (let i = 0; i < pads.length; i++) {
      const a = pads[i], b = previous[i];
      if (a.x !== b.x || a.y !== b.y || a.lo !== b.lo || a.hi !== b.hi || a.lands.length !== b.lands.length ||
          a.id !== b.id || a.ref !== b.ref || a.number !== b.number || a.die !== b.die || a.dieDelay !== b.dieDelay) return false;
      for (let j = 0; j < a.lands.length; j++) {
        const x = a.lands[j], y = b.lands[j], g = x.land, h = y.land;
        if (x.at[0] !== y.at[0] || x.at[1] !== y.at[1] || x.angle !== y.angle || x.mirror !== y.mirror || x.lo !== y.lo || x.hi !== y.hi ||
            g.w !== h.w || g.h !== h.h || g.shape !== h.shape || g.r !== h.r || g.poly !== h.poly) return false;
      }
    }
    return true;
  }
  function addGeometry(nets, defs, used, i, copper, only) {
    if (i.kind === "track") {
      if (!i.net || (only && i.net !== only) || !Array.isArray(i.points) || i.points.length < 2) return;
      const l = layerIndex(i.layer); if (l < 0) return;
      const b = bucketOf(nets, i.net); b.tracks.push(i); used.add(l);
      let h = mix(0x51ed27, l); h = mix(h, i.width || 0);
      const p = i.points; for (let k = 0; k < p.length; k++) { h = mix(h, p[k][0]); h = mix(h, p[k][1]); }
      b.hash = (b.hash + h) | 0;
    } else if (i.kind === "via") {
      if (!i.net || (only && i.net !== only)) return;
      const b = bucketOf(nets, i.net); b.vias.push(i);
      let h = mix(0x7a11, i.x); h = mix(h, i.y); h = mix(h, i.diameter || 0); h = mix(h, i.drill || 0);
      h = mix(h, layerIndex(i.fromLayer) * 64 + layerIndex(i.toLayer));
      h = mix(h, i.microvia === true ? 3 : i.microvia === false ? 2 : 1);
      if (i.template) h = mixStr(h, String(i.template));
      if (i.stackMode) h = mixStr(h, String(i.stackMode));
      if (i.delay != null && Number.isFinite(+i.delay)) { h = mix(h, 1); h = mix(h, +i.delay); }
      if (i.backdrill) h = mixStr(h, JSON.stringify(i.backdrill));
      if (i.padStack) h = mixStr(h, JSON.stringify(i.padStack));
      b.hash = (b.hash + h) | 0;
      for (const k of [i.fromLayer, i.toLayer]) if (layerIndex(k) >= 0) used.add(layerIndex(k));
    } else if (i.kind === "pad") {
      if (!i.net || (only && i.net !== only)) return;
      const rec = padRecord(i, null, i.net, -1, copper); if (!rec) return;
      bucketOf(nets, i.net).pads.push(rec);
    } else if (i.kind === "part" && i.pinNets) {
      const fp = Waffle.placedFootprint(defs, i); if (!fp?.pads) return;
      for (let j = 0; j < fp.pads.length; j++) {
        const p = fp.pads[j], net = i.pinNets[p.number]; if (!net || (only && net !== only)) continue;
        const rec = padRecord(p, i, net, j, copper); if (!rec) continue;
        bucketOf(nets, net).pads.push(rec);
      }
    }
  }
  function rebucket(s, board, defs, project) {
    const nets = new Map(), used = new Set(), copper = copperLookup(board, defs);
    for (const item of board.items || []) addGeometry(nets, defs, used, item, copper);
    const stack = stackInfo(board, defs, used, null, project);
    if (!s.stack || s.stack.sig !== stack.sig) { s.results.clear(); s.graphs.clear(); }
    else {
      // Reuse the pad array as part of the cache key. Ordered, exact comparisons cover
      // pad contacts, endpoint selection and labels, and package length and delay.
      for (const [net, bucket] of nets) {
        const previous = s.nets.get(net)?.pads;
        if (previous && samePads(bucket.pads, previous)) bucket.pads = previous;
      }
    }
    s.stack = stack; s.nets = nets; s.defs = defs;
  }
  // A bus needs endpoint geometry, timing and series-pin connectivity for the same nets.
  // Build their shared source index on demand. Only previously requested nets have derived records.
  const routingIndexes = new WeakMap();
  function routingIndex(board, defs, opts = {}) {
    const journal = globalThis.WaffleUndoStore, host = globalThis.WaffleNavHost;
    const local = host?.doc?.() === board, moving = local && !!host.drag?.()?.before;
    const v = !moving && journal?.documentVersions?.(board, opts.project || undefined, true);
    const rev = moving ? null : opts.revision ?? (local ? host.revision() : null);
    let index = routingIndexes.get(board);
    const same = index && index.items === board.items && index.defs === defs;
    if (same && v && index.v && index.v.floor === v.floor && index.v.library === v.library) {
      const previous = index.v;
      if (previous.items !== v.items) {
        const ordered = journal.orderedItemChanges(board, previous.seq, id => index.rows.has(id));
        if (!ordered) index = null;
        else {
          const {change, append} = ordered;
          for (const id of change.ids) if (index.rows.has(id)) index.replace(index.rows.get(id), change.items.get(id));
          for (const item of append) index.replace(null, item);
          index.count = board.items.length;
        }
      }
      if (index) {
        if (previous.outer !== v.outer || previous.pours !== v.pours || previous.project !== v.project) index.timing = null;
        index.v = v; index.rev = rev;
        return index;
      }
    } else if (same && !v && rev != null && rev === index.rev && board.items.length === index.count) return index;

    const rows = new Map(), groups = new Map(), byId = new Map(), parts = new Map(), layers = new Map();
    const stackLayers = new Map(), footprintIds = new Map(), references = new Map();
    let nextOrder = 0;
    const adjust = (map, key, by) => { const n = (map.get(key) || 0) + by; if (n) map.set(key,n); else map.delete(key); };
    function include(item, order) {
      const names = new Set(Object.values(item.pinNets || {}).filter(Boolean));
      if (item.net) names.add(item.net);
      const used = (item.kind === "track" && item.net ? [item.layer] : item.kind === "via" && item.net ? [item.fromLayer, item.toLayer] : []).map(layerIndex).filter(l => l >= 0);
      const copper = [item.layer,item.fromLayer,item.toLayer].map(layerIndex).filter(l => l >= 0);
      const def = item.kind === "part" ? item.def : null;
      const row = {item, names, order, used, copper, def, ref: item.kind === "part" ? item.ref : null};
      rows.set(item.id, row); byId.set(item.id, item);
      if (row.ref) {
        let refs = references.get(row.ref);
        if (!refs) references.set(row.ref, refs = new Set());
        refs.add(row);
        const last = [...refs].reduce((a,b) => a.order > b.order ? a : b);
        parts.set(row.ref, last.item);
      }
      for (const l of used) adjust(layers,l,1);
      for (const l of copper) adjust(stackLayers,l,1);
      if (def) adjust(footprintIds,def,1);
      for (const name of names) {
        let group = groups.get(name);
        if (!group) groups.set(name, group = {rows: new Map()});
        group.rows.set(item.id, row); group.items = group.pins = group.endpoints = null;
      }
    }
    function replace(old, item) {
      const before = [...stackLayers.keys()].sort().join(",") + "|" + [...layers.keys()].sort().join(",");
      if (old) {
        for (const n of old.names) {
          const group = groups.get(n);
          group.rows.delete(old.item.id); group.items = group.pins = group.endpoints = null;
          if (!group.rows.size) groups.delete(n);
        }
        if (old.ref) {
          const refs = references.get(old.ref); refs.delete(old);
          if (!refs.size) { parts.delete(old.ref); references.delete(old.ref); }
          else parts.set(old.ref, [...refs].reduce((a,b) => a.order > b.order ? a : b).item);
        }
        for (const l of old.used) adjust(layers,l,-1);
        for (const l of old.copper) adjust(stackLayers,l,-1);
        if (old.def) adjust(footprintIds,old.def,-1);
        rows.delete(old.item.id); byId.delete(old.item.id);
      }
      if (item) include(item, old?.order ?? nextOrder++);
      const row = item && rows.get(item.id);
      if (old?.def !== row?.def || before !== [...stackLayers.keys()].sort().join(",") + "|" + [...layers.keys()].sort().join(",")) index.timing = null;
      if (index.timing) for (const n of [...old?.names || [], ...row?.names || []]) {
        index.timing.nets.delete(n); index.timing.results.delete(n); index.timing.graphs.delete(n);
      }
    }
    function itemsFor(net) {
      const group = groups.get(net);
      if (!group) return [];
      return group.items ||= [...group.rows.values()].sort((a, b) => a.order - b.order).map(row => row.item);
    }
    function pinsFor(net) {
      const group = groups.get(net); if (!group) return [];
      return group.pins ||= itemsFor(net).filter(i => i.kind === "part" && i.ref).flatMap(part =>
        Object.entries(part.pinNets || {}).filter(([, n]) => n === net).map(([pin]) => ({ref: part.ref, pin, part})));
    }
    index = {items: board.items, count: board.items.length, board, defs, v, rev, groups, rows, byId, parts, layers, stackLayers, footprintIds, replace, itemsFor, pinsFor, timing: null};
    for (const item of board.items) include(item, nextOrder++);
    if (v || rev != null) routingIndexes.set(board, index);
    return index;
  }
  function measuredBucket(s, net) {
    if (!s.routing || s.nets.has(net)) return s.nets.get(net);
    const used = new Set();
    for (const item of s.routing.itemsFor(net)) addGeometry(s.nets, s.defs, used, item, s.copper, net);
    return s.nets.get(net);
  }
  function ensure(board, defs, opts = {}) {
    const index = opts.routingIndex;
    if (index && index.board === board && index.defs === defs) {
      if (opts.project !== undefined && index.timing && index.timing.project !== opts.project) index.timing = null;
      const proj = opts.project ?? index.project ?? null;
      return index.timing ||= {nets: new Map(), results: new Map(), graphs: new Map(), routing: index, defs, project: proj, copper: copperLookup(board, defs), stack: stackInfo(board, defs, index.layers.keys(), index, proj)};
    }
    const s = stateOf(board), rev = opts.revision;
    if (s.nets && rev !== undefined && rev === s.revision && s.defs === defs && (opts.project === undefined || s.project === opts.project)) return s;
    rebucket(s, board, defs, opts.project ?? s.project); s.revision = rev;
    if (opts.project !== undefined) s.project = opts.project;
    return s;
  }
  // Capture the board's rates once for a tuning plan or cursor session. Use the
  // same layer, width, pair gap and profile as the committed copper measurement.
  function delayRates(board, defs, opts = {}) {
    const stack = ensure(board, defs, opts).stack;
    return (net, layer, width) => stack.factor(layerIndex(layer || "Top"), width || 0.15, stack.odd.get(net));
  }
  // Called by the editor after it changes copper. With no nets, the next query re-scans.
  function invalidate(board, nets) {
    pinCache.delete(board);
    const s = caches.get(board); if (!s) return;
    s.revision = undefined;
    if (nets) for (const n of nets) { s.results.delete(n); s.graphs.delete(n); }
  }

  // ------------------------------------------------------------------ net graph
  // Nodes: track vertices per layer, pads, and one node per (via, layer). Edges carry
  // a type (0 track, 1 via barrel, 2 zero-length contact) and the source segment.
  function buildGraph(s, bucket) {
    const tracks = bucket.tracks, pads = bucket.pads, vias = bucket.vias, stack = s.stack;
    const nx = [], ny = [], nl = [], nk = [], nhw = [], keyMap = new Map();
    function node(x, y, l, hw) {
      const kx = Math.round(x * 1000), ky = Math.round(y * 1000);
      const key = Math.abs(kx) < 2e6 && Math.abs(ky) < 2e6 ? (l * 4194304 + kx + 2097152) * 4194304 + ky + 2097152 : l + ":" + kx + "," + ky;
      let n = keyMap.get(key);
      if (n === undefined) { n = nx.length; keyMap.set(key, n); nx.push(x); ny.push(y); nl.push(l); nk.push(0); nhw.push(hw); }
      else if (hw > nhw[n]) nhw[n] = hw;
      return n;
    }
    const sa = [], sb = [], st = [], sk = [], sl = [], sw = [];
    let reach = 1;
    for (let t = 0; t < tracks.length; t++) {
      const tr = tracks[t], l = layerIndex(tr.layer), hw = (tr.width || 0) / 2, p = tr.points;
      reach = Math.max(reach, hw * .5 + 1e-6);
      let prev = node(p[0][0], p[0][1], l, hw);
      for (let k = 1; k < p.length; k++) {
        const cur = node(p[k][0], p[k][1], l, hw);
        if (cur !== prev) { sa.push(prev); sb.push(cur); st.push(t); sk.push(k - 1); sl.push(l); sw.push(tr.width || 0); }
        prev = cur;
      }
    }
    const vertexCount = nx.length, degree = new Int32Array(vertexCount);
    for (let i = 0; i < sa.length; i++) { degree[sa[i]]++; degree[sb[i]]++; }
    const ea = [], eb = [], elen = [], etype = [], eseg = [];
    const link = (a, b, len, type, seg) => { ea.push(a); eb.push(b); elen.push(len); etype.push(type); eseg.push(seg); };
    const attached = new Uint8Array(vertexCount);
    // A track that runs on into a pad or via to its end counts in full, as routed copper does in
    // Altium's lengths: a vertex inside the land is no contact when, through it, the track continues
    // inside the land to a free end; that end is the contact. `inLand(v)` tells which vertices touch.
    let nbr = null;
    const tailInside = (v, inLand) => {
      if (degree[v] !== 2) return false;
      if (!nbr) {
        nbr = Array.from({length: vertexCount}, () => []);
        for (let i = 0; i < sa.length; i++) { nbr[sa[i]].push(sb[i]); nbr[sb[i]].push(sa[i]); }
      }
      for (const first of nbr[v]) {
        let prev = v, cur = first;
        for (let k = 0; k < 64 && inLand(cur) && degree[cur] === 2; k++) { const next = nbr[cur][0] === prev ? nbr[cur][1] : nbr[cur][0]; prev = cur; cur = next; }
        if (degree[cur] === 1 && inLand(cur)) return true;
      }
      return false;
    };
    // Pads
    const padNode = new Int32Array(pads.length);
    for (let p = 0; p < pads.length; p++) {
      const pad = pads[p], n = nx.length; padNode[p] = n;
      nx.push(pad.x); ny.push(pad.y); nl.push(-1); nk.push(1); nhw.push(0);
    }
    const grid = vertexCount > 48 ? pointGrid(nx, ny, vertexCount, 1) : null;
    function nearVertices(x, y, r, visit) {
      if (grid) grid.near(x, y, r, visit);
      else for (let v = 0; v < vertexCount; v++) visit(v);
    }
    for (let p = 0; p < pads.length; p++) {
      for (const placed of pads[p].lands) {
        const inside = new Set();
        nearVertices(...placed.at, placed.radius + reach, v => {
          if (nl[v] >= placed.lo && nl[v] <= placed.hi && touches(placed, nx[v], ny[v], nhw[v] * .5 + 1e-6)) inside.add(v);
        });
        for (const v of inside) if (!tailInside(v, u => inside.has(u))) { link(v, padNode[p], 0, 2, -1); attached[v] = 1; }
      }
    }
    // Vias: one node per connected layer, chained by barrel edges in z order.
    let viaCount = 0;
    const evias = [];
    for (const via of vias) {
      const lo = via.fromLayer && via.toLayer ? Math.min(layerIndex(via.fromLayer), layerIndex(via.toLayer)) : 0;
      const hi = via.fromLayer && via.toLayer ? Math.max(layerIndex(via.fromLayer), layerIndex(via.toLayer)) : 127;
      const r = (via.diameter || 0) / 2, byLayer = new Map(), inside = new Set();
      nearVertices(via.x, via.y, r + 1, v => {
        const l = nl[v]; if (l < lo || l > hi) return;
        const d2 = (nx[v] - via.x) ** 2 + (ny[v] - via.y) ** 2;
        if (d2 <= (r + nhw[v] * 0.5 + 1e-6) ** 2) inside.add(v);
      });
      for (const v of inside) {
        if (tailInside(v, u => inside.has(u))) continue;
        const l = nl[v];
        let n = byLayer.get(l);
        if (n === undefined) { n = nx.length; byLayer.set(l, n); nx.push(via.x); ny.push(via.y); nl.push(l); nk.push(2); nhw.push(0); }
        link(v, n, 0, 2, -1); attached[v] = 1;
      }
      for (let p = 0; p < pads.length; p++) {
        const lands = pads[p].lands.filter(placed => touches(placed, via.x, via.y, 1e-6));
        // Via in pad: with no track on any of the pad's own layers, the barrel still runs from the pad's copper (its
        // layer nearest the via's tracks) to those tracks. A via whose span misses the pad's layers does not reach it.
        const keys = [...byLayer.keys()], own = lands.flatMap(d => [Math.max(lo, d.lo), Math.min(hi, d.hi)].filter(l => l >= d.lo && l <= d.hi && l >= lo && l <= hi));
        if (keys.length && own.length && !keys.some(l => lands.some(d => l >= d.lo && l <= d.hi))) {
          const gap = l => Math.min(...keys.map(k => Math.abs(stack.zOf(k) - stack.zOf(l)))), l = own.reduce((a, b) => gap(b) < gap(a) ? b : a);
          byLayer.set(l, nx.length); nx.push(via.x); ny.push(via.y); nl.push(l); nk.push(2); nhw.push(0);
        }
        for (const placed of lands) for (const [l, n] of byLayer) if (l >= placed.lo && l <= placed.hi) link(n, padNode[p], 0, 2, -1);
      }
      if (byLayer.size) viaCount++;
      const chain = [...byLayer].sort((a, b) => stack.zOf(a[0]) - stack.zOf(b[0]));
      for (let i = 1; i < chain.length; i++) {
        const vi = evias.length;
        evias.push({via, c0: i - 1, c1: i, from: layerName(chain[i - 1][0]), to: layerName(chain[i][0])});
        link(chain[i - 1][1], chain[i][1], Math.abs(stack.zOf(chain[i][0]) - stack.zOf(chain[i - 1][0])), 1, vi);
      }
    }
    // T junctions: a free track end lying on another segment of the same layer splits it.
    const splits = new Map();
    let segCells = null;
    const SC = 2;
    if (sa.length > 32) {
      segCells = new Map();
      for (let i = 0; i < sa.length; i++) {
        const x0 = Math.floor((Math.min(nx[sa[i]], nx[sb[i]]) - sw[i]) / SC), x1 = Math.floor((Math.max(nx[sa[i]], nx[sb[i]]) + sw[i]) / SC);
        const y0 = Math.floor((Math.min(ny[sa[i]], ny[sb[i]]) - sw[i]) / SC), y1 = Math.floor((Math.max(ny[sa[i]], ny[sb[i]]) + sw[i]) / SC);
        if ((x1 - x0 + 1) * (y1 - y0 + 1) > 256) { (segCells.get("big") || segCells.set("big", []).get("big")).push(i); continue; }
        for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) { const k = x * 1048576 + y; let c = segCells.get(k); if (!c) segCells.set(k, c = []); c.push(i); }
      }
    }
    const candidates = v => {
      if (!segCells) return null;
      const k = Math.floor(nx[v] / SC) * 1048576 + Math.floor(ny[v] / SC);
      return [...(segCells.get(k) || []), ...(segCells.get("big") || [])];
    };
    for (let v = 0; v < vertexCount; v++) {
      if (degree[v] !== 1 || attached[v]) continue;
      const near = candidates(v), count = near ? near.length : sa.length;
      for (let j = 0; j < count; j++) {
        const i = near ? near[j] : j;
        if (sl[i] !== nl[v] || sa[i] === v || sb[i] === v) continue;
        const ax = nx[sa[i]], ay = ny[sa[i]], bx = nx[sb[i]], by = ny[sb[i]];
        const tol = Math.max(sw[i] / 2, nhw[v]) + 1e-6;
        if (segPoint2(nx[v], ny[v], ax, ay, bx, by) > tol * tol) continue;
        const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
        const t = L2 ? Math.max(0, Math.min(1, ((nx[v] - ax) * dx + (ny[v] - ay) * dy) / L2)) : 0;
        if (!splits.has(i)) splits.set(i, []);
        splits.get(i).push([t, v]); break;
      }
    }
    for (let i = 0; i < sa.length; i++) {
      const ax = nx[sa[i]], ay = ny[sa[i]], bx = nx[sb[i]], by = ny[sb[i]], L = Math.hypot(bx - ax, by - ay);
      const list = splits.get(i);
      if (!list) { link(sa[i], sb[i], L, 0, i); continue; }
      list.sort((p, q) => p[0] - q[0]);
      let prev = sa[i], pt = 0;
      for (const [t, v] of list) {
        const n = nx.length, x = ax + (bx - ax) * t, y = ay + (by - ay) * t;
        nx.push(x); ny.push(y); nl.push(sl[i]); nk.push(0); nhw.push(0);
        link(prev, n, (t - pt) * L, 0, i);
        link(n, v, Math.hypot(nx[v] - x, ny[v] - y), 0, -2 - sl[i]);
        prev = n; pt = t;
      }
      link(prev, sb[i], (1 - pt) * L, 0, i);
    }
    // CSR adjacency
    const N = nx.length, E = ea.length, start = new Int32Array(N + 1), adj = new Int32Array(E * 2);
    for (let e = 0; e < E; e++) { start[ea[e] + 1]++; start[eb[e] + 1]++; }
    for (let i = 0; i < N; i++) start[i + 1] += start[i];
    const fill = start.slice(0, N);
    for (let e = 0; e < E; e++) { adj[fill[ea[e]]++] = e; adj[fill[eb[e]]++] = e; }
    // Islands
    const parent = new Int32Array(N); for (let i = 0; i < N; i++) parent[i] = i;
    const root = i => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    for (let e = 0; e < E; e++) { const a = root(ea[e]), b = root(eb[e]); if (a !== b) parent[b] = a; }
    return {N, E, ea: Int32Array.from(ea), eb: Int32Array.from(eb), elen: Float64Array.from(elen), etype: Int8Array.from(etype), eseg: Int32Array.from(eseg),
      evias, st, sk, sl, sw, nx, ny, nl, start, adj, root, padNode, pads, tracks, viaCount, vertexCount};
  }
  function pointGrid(xs, ys, count, cell) {
    const cells = new Map();
    for (let i = 0; i < count; i++) {
      const k = Math.floor(xs[i] / cell) * 1048576 + Math.floor(ys[i] / cell);
      let c = cells.get(k); if (!c) cells.set(k, c = []); c.push(i);
    }
    return {near(x, y, r, visit) {
      const x0 = Math.floor((x - r) / cell), x1 = Math.floor((x + r) / cell), y0 = Math.floor((y - r) / cell), y1 = Math.floor((y + r) / cell);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 4 * count) {
        for (let i = 0; i < count; i++) visit(i);
        return;
      }
      for (let i = x0; i <= x1; i++) for (let j = y0; j <= y1; j++) { const c = cells.get(i * 1048576 + j); if (c) for (const v of c) visit(v); }
    }};
  }
  function graphOf(s, net) {
    const b = measuredBucket(s, net); if (!b) return null;
    const hit = s.graphs.get(net);
    if (hit && hit.hash === b.hash && hit.graph.pads === b.pads) { s.graphs.delete(net); s.graphs.set(net, hit); return hit.graph; }
    const graph = buildGraph(s, b);
    s.graphs.set(net, {hash: b.hash, graph});
    if (s.graphs.size > 48) s.graphs.delete(s.graphs.keys().next().value);
    return graph;
  }
  // Dijkstra over the CSR graph with a binary heap on typed arrays.
  function shortest(g, source, viaWeight) {
    const dist = new Float64Array(g.N).fill(Infinity), prevEdge = new Int32Array(g.N).fill(-1);
    const heapN = new Int32Array(g.E * 2 + 2), heapD = new Float64Array(g.E * 2 + 2);
    let size = 0;
    const push = (n, d) => {
      let i = size++;
      while (i > 0) { const p = (i - 1) >> 1; if (heapD[p] <= d) break; heapN[i] = heapN[p]; heapD[i] = heapD[p]; i = p; }
      heapN[i] = n; heapD[i] = d;
    };
    const pop = () => {
      const top = heapN[0], n = heapN[--size], d = heapD[size];
      let i = 0;
      for (;;) { let c = 2 * i + 1; if (c >= size) break; if (c + 1 < size && heapD[c + 1] < heapD[c]) c++; if (heapD[c] >= d) break; heapN[i] = heapN[c]; heapD[i] = heapD[c]; i = c; }
      heapN[i] = n; heapD[i] = d; return top;
    };
    dist[source] = 0; push(source, 0);
    while (size) {
      const d0 = heapD[0], u = pop();
      if (d0 > dist[u]) continue;
      for (let k = g.start[u]; k < g.start[u + 1]; k++) {
        const e = g.adj[k], v = g.ea[e] === u ? g.eb[e] : g.ea[e];
        const w = g.etype[e] === 1 ? (viaWeight ? g.elen[e] : 1e-9) : g.elen[e];
        const nd = d0 + w;
        if (nd < dist[v]) { dist[v] = nd; prevEdge[v] = e; push(v, nd); }
      }
    }
    return {dist, prevEdge};
  }

  // ------------------------------------------------------------------ net length
  function breakdown(s, g, edges, viasOn, net) {
    const odd = net != null ? s.stack.odd?.get(net) : null;
    const out = {track: 0, via: 0, delay: 0, layers: {}, transitions: 0, segments: []};
    const viaSpans = new Map();
    for (const e of edges) {
      const t = g.etype[e], len = g.elen[e];
      if (t === 0) {
        const seg = g.eseg[e], l = seg >= 0 ? g.sl[seg] : -2 - seg, w = seg >= 0 ? g.sw[seg] : 0.15;
        out.track += len; const name = layerName(l); out.layers[name] = (out.layers[name] || 0) + len;
        out.delay += len * s.stack.factor(l, w, odd);
        if (seg >= 0) out.segments.push(seg);
      } else if (t === 1) {
        if (viasOn) out.via += len;
        const ve = g.eseg[e] >= 0 ? g.evias?.[g.eseg[e]] : null;
        if (!ve) {
          out.transitions++;
          if (viasOn) out.delay += len * s.stack.viaFactor + (s.stack.viaPs || 0);
        } else {
          let list = viaSpans.get(ve.via);
          if (!list) viaSpans.set(ve.via, list = []);
          list.push({c0: ve.c0 ?? 0, c1: ve.c1 ?? 1, from: ve.from, to: ve.to, len});
        }
      }
    }
    for (const [via, list] of viaSpans) {
      if (list.length > 1) list.sort((a, b) => a.c0 - b.c0);
      const merged = [list[0]];
      for (let i = 1; i < list.length; i++) {
        const cur = merged[merged.length - 1], next = list[i];
        if (next.c0 <= cur.c1) { cur.c1 = Math.max(cur.c1, next.c1); cur.to = next.to; cur.len += next.len; }
        else merged.push(next);
      }
      for (const span of merged) {
        out.transitions++;
        if (viasOn) {
          if (s.stack.viaDelay) out.delay += s.stack.viaDelay(via, span.from, span.to);
          else out.delay += span.len * s.stack.viaFactor + (s.stack.viaPs || 0);
        }
      }
    }
    return out;
  }
  function pathEdges(g, sp, target) {
    const edges = []; let v = target;
    while (sp.prevEdge[v] >= 0) { const e = sp.prevEdge[v]; edges.push(e); v = g.ea[e] === v ? g.eb[e] : g.ea[e]; }
    return edges;
  }
  const padLabel = p => p ? (p.ref ? p.ref + "." + p.number : "Pad " + (p.number || "?")) : "";
  function findPad(g, end) {
    if (end == null) return -1;
    if (typeof end === "number") return end;
    return g.pads.findIndex(p => (end.ref == null || p.ref === end.ref) && (end.pin == null || p.number === String(end.pin)) && (end.id == null || p.id === end.id));
  }
  function computeNet(s, net, opts) {
    const g = graphOf(s, net), viasOn = opts.vias !== false, dieOn = opts.die !== false;
    const empty = {net, length: 0, mode: "total", track: 0, via: 0, die: 0, delay: 0, layers: {}, vias: 0, pads: 0, islands: 0,
      unrouted: false, routed: 0, stub: 0, from: null, to: null, id: null, at: null, segments: []};
    if (!g) return empty;
    const all = []; for (let e = 0; e < g.E; e++) all.push(e);
    const total = breakdown(s, g, all, viasOn, net);
    const padRoots = new Set(); for (const n of g.padNode) padRoots.add(g.root(n));
    let islands = padRoots.size;
    const loose = new Set(); for (let v = 0; v < g.vertexCount; v++) { const r = g.root(v); if (!padRoots.has(r)) loose.add(r); }
    islands += loose.size;
    const dieAll = dieOn ? g.pads.reduce((a, p) => a + p.die, 0) : 0;
    const padPs = p => p.dieDelay ?? p.die * s.stack.viaFactor, dieAllPs = dieOn ? g.pads.reduce((a, p) => a + padPs(p), 0) : 0;
    const first = g.tracks[0], at = first ? [...first.points[Math.floor(first.points.length / 2)]] : g.pads[0] ? [g.pads[0].x, g.pads[0].y] : null;
    const res = {...empty, pads: g.pads.length, islands, unrouted: g.pads.length > 1 && islands > 1, routed: total.track + total.via,
      vias: g.viaCount, id: first?.id ?? g.pads[0]?.id ?? null, at};
    let a = findPad(g, opts.from), b = findPad(g, opts.to);
    const mode = opts.mode || "auto";
    if (mode !== "total" && a < 0 && b < 0 && g.pads.length === 2) { a = 0; b = 1; }
    if (mode !== "total" && a < 0 && b < 0 && g.pads.length > 2 && g.pads.length <= 16 && mode === "longest") {
      let best = -1;
      for (let i = 0; i < g.pads.length; i++) {
        const sp = shortest(g, g.padNode[i], viasOn);
        for (let j = i + 1; j < g.pads.length; j++) { const d = sp.dist[g.padNode[j]]; if (d < Infinity && d > best) { best = d; a = i; b = j; } }
      }
    }
    if (a >= 0 && b >= 0 && a !== b) {
      const sp = shortest(g, g.padNode[a], viasOn), tgt = g.padNode[b];
      if (sp.dist[tgt] < Infinity) {
        const pb = breakdown(s, g, pathEdges(g, sp, tgt), viasOn, net), die = dieOn ? g.pads[a].die + g.pads[b].die : 0;
        return {...res, mode: "path", length: pb.track + pb.via + die, track: pb.track, via: pb.via, die, layers: pb.layers,
          delay: pb.delay + (dieOn ? padPs(g.pads[a]) + padPs(g.pads[b]) : 0), transitions: pb.transitions, stub: Math.max(0, total.track - pb.track),
          from: padLabel(g.pads[a]), to: padLabel(g.pads[b]), segments: pb.segments, unrouted: res.unrouted};
      }
      res.unrouted = true;
    }
    return {...res, mode: "total", length: total.track + total.via + dieAll, track: total.track, via: total.via, die: dieAll,
      layers: total.layers, delay: total.delay + dieAllPs, transitions: total.transitions, segments: total.segments};
  }
  const optKey = o => (o.mode || "auto") + (o.vias === false ? "-v" : "+v") + (o.die === false ? "-d" : "+d") +
    (o.from ? JSON.stringify(o.from) : "") + (o.to ? JSON.stringify(o.to) : "");
  function lookup(s, net, opts) {
    const b = measuredBucket(s, net), hash = b?.hash ?? 0, pads = b?.pads, key = optKey(opts);
    let slot = s.results.get(net);
    if (!slot || slot.hash !== hash || slot.pads !== pads) {
      slot = {hash, pads, byKey: new Map()}; s.results.set(net, slot);
    }
    let r = slot.byKey.get(key);
    if (!r) { r = Object.freeze(computeNet(s, net, opts)); slot.byKey.set(key, r); }
    return r;
  }
  // Routed length of one net. opts: {mode:"auto"|"path"|"total"|"longest", from, to, vias, die, revision}.
  // "auto" measures pad to pad for two-pad nets and the total routed copper otherwise.
  function netLength(board, defs, net, opts = {}) { return lookup(ensure(board, defs, opts), net, opts); }
  function lengths(board, defs, opts = {}) {
    const s = ensure(board, defs, opts), out = new Map();
    for (const net of opts.nets || (s.routing ? s.routing.groups : s.nets).keys()) out.set(net, lookup(s, net, opts));
    return out;
  }
  // The one net-length measurement behind Length DRC, the Constraint Manager and MCP net_lengths
  // (rules.js netLengths forwards here), in their shape: Map net -> {net, length, trackLength,
  // viaLength, dieLength, delay, mode, tracks, vias, first, id}. Same numbers as netLength (with
  // opts.match, matchLength: the xSignal path). Nets without a track or via are left out;
  // opts.viaHeights === false leaves via barrels out.
  function netLengths(board, defs, opts = {}) {
    const o = opts.viaHeights === false ? {...opts, vias: false} : opts, s = ensure(board, defs, o), out = new Map();
    for (const net of opts.nets || (s.routing ? s.routing.groups : s.nets).keys()) {
      const b = measuredBucket(s,net);
      if (!b || !b.tracks.length && !b.vias.length) continue;
      const r = opts.match ? matchLength(board, defs, net, o, lookup(s, net, o)) : lookup(s, net, o), t = b.tracks[0], v = b.vias[0];
      out.set(net, {net, length: r.length, trackLength: r.track, viaLength: r.via, dieLength: r.die, delay: r.delay, mode: r.mode, unrouted: r.unrouted,
        tracks: b.tracks.length, vias: b.vias.length, first: t ? t.points[0] : [v.x, v.y], id: (t || v).id});
    }
    return out;
  }
  function netNames(board, defs, opts = {}) { const s = ensure(board, defs, opts); return [...(s.routing ? s.routing.groups : s.nets).keys()].sort(); }

  // ------------------------------------------------------------------ xSignals
  function store(board) { return board.lengthTuning && typeof board.lengthTuning === "object" ? board.lengthTuning : null; }
  function storeFor(board) {
    if (!store(board)) board.lengthTuning = {version: 1, groups: [], targets: {}};
    const t = board.lengthTuning; t.groups ||= []; t.targets ||= {};
    return t;
  }
  // xSignals are the signal model's (signals.js); this is the board's view of them (shared, read only).
  const xsList = (board, project) => globalThis.WaffleSignals?.xsView?.(board, project).xSignals || [];
  function xSignals(board, project) { return xsList(board, project).map(x => ({...x})); }
  function partsByRef(board) {
    const m = new Map(); for (const i of board.items || []) if (i.kind === "part" && i.ref) m.set(i.ref, i); return m;
  }
  const libDefsCache = new WeakMap();
  function defsForProject(proj) {
    const lib = proj?.library;
    if (!Array.isArray(lib) || !lib.length) return null;
    const c = libDefsCache.get(lib);
    if (c && c.snap.length === lib.length && c.snap.every((d, i) => d === lib[i])) return c.map;
    const map = new Map(lib.map(d => [d.id, d]));
    libDefsCache.set(lib, {snap: lib.slice(), map});
    return map;
  }
  // Pad-to-pad path that may cross series parts (two pads on different nets, or paired pins on a multi-pad network/choke).
  // xs: {name, from:{ref,pin}, to:{ref,pin}, through?:[refs]}.
  function xSignalLength(board, defs, xs, opts = {}) {
    const s = ensure(board, defs, opts), viasOn = opts.vias !== false, dieOn = opts.die !== false;
    const parts = opts.routingIndex?.parts || partsByRef(board), from = parts.get(xs.from?.ref), to = parts.get(xs.to?.ref);
    const fail = why => ({name: xs.name, length: 0, unrouted: true, reason: why, nets: [], through: [], track: 0, via: 0, die: 0, delay: 0, layers: {}});
    if (!from || !to) return fail("Missing component");
    const startNet = from.pinNets?.[xs.from.pin], endNet = to.pinNets?.[xs.to.pin];
    if (!startNet || !endNet) return fail("Unassigned pin");
    const sigStore = (opts.project || globalThis.WaffleSignals?.projectOf?.(board))?.signals || null;
    const allowed = xs.through ? new Set(xs.through) : null;
    const best = new Map(); // net\0ref\0pin -> cur
    const queue = [{net: startNet, pad: {ref: from.ref, pin: xs.from.pin}, d: 0, chain: [], parts: []}];
    let result = null, guard = 0;
    while (queue.length && guard++ < 64) {
      queue.sort((a, b) => a.d - b.d);
      const cur = queue.shift();
      const visitKey = cur.net + "\0" + cur.pad.ref + "\0" + String(cur.pad.pin);
      if (best.has(visitKey)) continue;
      best.set(visitKey, cur);
      const g = graphOf(s, cur.net); if (!g) continue;
      const src = findPad(g, cur.pad); if (src < 0) continue;
      const sp = shortest(g, g.padNode[src], viasOn);
      if (cur.net === endNet) {
        const dst = findPad(g, {ref: to.ref, pin: xs.to.pin});
        if (dst >= 0 && sp.dist[g.padNode[dst]] < Infinity) {
          result = {cur, g, sp, dst}; break;
        }
      }
      for (let p = 0; p < g.pads.length; p++) {
        const pad = g.pads[p]; if (p === src || !pad.ref || sp.dist[g.padNode[p]] === Infinity) continue;
        const part = parts.get(pad.ref); if (!part || part === from && cur.chain.length === 0 && pad.number === String(xs.from.pin)) continue;
        if (allowed && !allowed.has(pad.ref)) continue;
        const otherPin = seriesOther(part, pad.number, sigStore, defs, !!allowed);
        if (otherPin == null) continue;
        const net = part.pinNets?.[otherPin];
        if (!net || net === cur.net || net === startNet || cur.chain.some(c => c.net === net)) continue;
        const nextKey = net + "\0" + part.ref + "\0" + otherPin;
        if (best.has(nextKey)) continue;
        queue.push({net, pad: {ref: part.ref, pin: otherPin}, d: cur.d + sp.dist[g.padNode[p]],
          chain: [...cur.chain, {net: cur.net, src, dst: p}], parts: [...cur.parts, part.ref]});
      }
    }
    if (!result) return fail("No routed path");
    let track = 0, via = 0, die = 0, delay = 0, transitions = 0, series = 0, seriesDelay = 0; const layers = {}, nets = [];
    // Series parts (resistor, capacitor, ferrite, 0 Ω link): their own pad-to-pad length counts, with
    // the outer-layer delay, unless the part sets seriesLength (mm) or seriesDelay (ps), or
    // board.lengthTuning.seriesModel is "none".
    const model = store(board)?.seriesModel || "pads";
    let prevPad = null;
    const add = (net, g, sp, src, dst) => {
      const b = breakdown(s, g, pathEdges(g, sp, g.padNode[dst]), viasOn, net);
      track += b.track; via += b.via; delay += b.delay; transitions += b.transitions; nets.push(net);
      for (const [k, v] of Object.entries(b.layers)) layers[k] = (layers[k] || 0) + v;
      const start = g.pads[src];
      if (prevPad && start && model !== "none") {
        const part = parts.get(start.ref), own = Number.isFinite(+part?.seriesLength) ? +part.seriesLength : null, ps = Number.isFinite(+part?.seriesDelay) ? +part.seriesDelay : null;
        const len = own ?? (start.ref === prevPad.ref ? Math.hypot(start.x - prevPad.x, start.y - prevPad.y) : 0);
        series += len; seriesDelay += ps ?? len * s.stack.factor(start.lo === 127 ? 127 : 0, 0.2);
      }
      prevPad = g.pads[dst];
    };
    for (const c of result.cur.chain) { const g = graphOf(s, c.net); add(c.net, g, shortest(g, g.padNode[c.src], viasOn), c.src, c.dst); }
    add(endNet, result.g, result.sp, findPad(result.g, result.cur.pad), result.dst);
    delay += seriesDelay;
    if (dieOn) {
      const gs = graphOf(s, startNet), ge = result.g;
      const pa = gs.pads[findPad(gs, {ref: from.ref, pin: xs.from.pin})], pz = ge.pads[result.dst];
      die = (pa?.die || 0) + (pz?.die || 0);
      delay += (pa ? pa.dieDelay ?? pa.die * s.stack.viaFactor : 0) + (pz ? pz.dieDelay ?? pz.die * s.stack.viaFactor : 0);
    }
    return {name: xs.name, length: track + via + die + series, track, via, die, series, delay, layers, transitions, nets, through: [...new Set(result.cur.parts)], unrouted: false};
  }
  // ------------------------------------------------------------------ series terminations (automatic xSignals)
  // A net matched for length or delay that runs point to point into a two-pin series part (a
  // series termination resistor, AC-coupling capacitor, ferrite or 0 Ω link) whose other net is
  // also point to point is measured source pin → part → load pin, as an xSignal, without having
  // to define one. Stored xSignals (xsignals.js) take precedence. board.lengthTuning.autoXSignals
  // = false turns this off.
  const SERIES_PART = /^(R|C|L|FB|JP|NT|Z)\d/i;
  // Rails and grounds: net-intent.js when loaded (isSupply), else this regex (one release).
  const POWER_RE = /^(?:[ADPS]?GND\w*|GND\w*|VSS\w*|VCC\w*|VDD\w*|VEE\w*|VBUS\w*|VBAT\w*|VIN\w*|VREF\w*|VTT\w*|VPP\w*|PWR\w*|[+-]?\d+V\d*\w*|[+-]?\d+(?:\.\d+)?V\w*|P\d+V\d*\w*|\+\w+)$/i;
  const POWER_NET = {test: n => { const N = globalThis.WaffleNetIntent; return N?.isSupply ? N.isSupply(n) : POWER_RE.test(n); }};
  const pinCache = new WeakMap();
  // net -> [{ref, pin, part}] from the parts' pin nets; cached per items array and revision.
  function pinsOfNets(board, rev) {
    const c = pinCache.get(board);
    if (c && c.items === board.items && c.n === (board.items || []).length && c.rev === rev) return c.map;
    const map = new Map();
    for (const part of board.items || []) if (part.kind === "part" && part.ref) for (const [pin, net] of Object.entries(part.pinNets || {})) {
      if (!net) continue; if (!map.has(net)) map.set(net, []); map.get(net).push({ref: part.ref, pin: String(pin), part});
    }
    pinCache.set(board, {items: board.items, n: (board.items || []).length, rev, map});
    return map;
  }
  // The pin across a series part. signals.js (WaffleSignals.seriesAcross) is the single source of truth;
  // the two-pin check below is only for isolated unit tests that load length-tuning.js without signals.js.
  function seriesOther(part, pin, store, defs, through = false) {
    const def = defOf(defs, part.def) || null, key = String(pin);
    const S = globalThis.WaffleSignals;
    if (S?.seriesAcross) return S.seriesAcross(part, key, def, store, {through});
    const pins = Object.keys(part.pinNets || {}).filter(k => part.pinNets[k]);
    return pins.length === 2 && (through || SERIES_PART.test(part.ref || "")) ? (pins.find(k => k !== key) ?? null) : null;
  }
  // The automatic xSignal through `net`, or null: {name, from, to, through, nets, auto:true}.
  function seriesXSignal(board, net, o = {}) {
    const proj = o.project || globalThis.WaffleSignals?.projectOf?.(board) || null;
    const sigStore = proj?.signals || null, defs = o.defs || defsForProject(proj);
    if (store(board)?.autoXSignals === false || !net || POWER_NET.test(net)) return null;
    const getPins = o.routingIndex ? o.routingIndex.pinsFor : n => pinsOfNets(board, o.revision).get(n), own = getPins(net);
    if (!own || own.length !== 2) return null;
    const seen = new Set([net]), through = [];
    // Walk outward from one pin of `net`: cross series parts into point-to-point nets.
    const extend = start => {
      let end = start; const nets = [];
      for (let k = 0; k < 3; k++) {
        const other = seriesOther(end.part, end.pin, sigStore, defs); if (other == null) break;
        const next = end.part.pinNets[other];
        if (!next || seen.has(next) || POWER_NET.test(next)) break;
        const np = getPins(next); if (!np || np.length !== 2) break;
        const far = np.find(q => !(q.ref === end.ref && q.pin === other)); if (!far) break;
        seen.add(next); nets.push(next); through.push(end.ref); end = far;
      }
      return {end, nets};
    };
    const A = extend(own[0]), B = extend(own[1]);
    if (!through.length || A.end.ref === B.end.ref) return null;
    // The end on the part with more pins is the source (controller), as the wizard does.
    const pc = q => Object.keys(q.part.pinNets || {}).length;
    const first = pc(A.end) !== pc(B.end) ? pc(A.end) > pc(B.end) : String(A.end.ref).localeCompare(String(B.end.ref), undefined, {numeric: true}) <= 0;
    const [src, dst, sNets, dNets] = first ? [A.end, B.end, A.nets, B.nets] : [B.end, A.end, B.nets, A.nets];
    const nets = [...sNets.reverse(), net, ...dNets];
    // Named after the source-side net, so it is the same whichever of its nets is asked about.
    return {name: nets[0], from: {ref: src.ref, pin: src.pin}, to: {ref: dst.ref, pin: dst.pin}, through: [...new Set(through)], nets, auto: true};
  }
  // The stored xSignal that runs through `net` (its stored nets, else its end pins' nets).
  function storedXSignalOf(board, net, index, project) {
    const list = xsList(board, project);
    if (!list.length) return null;
    const parts = index?.parts || partsByRef(board);
    for (const x of list) {
      const nets = Array.isArray(x.nets) && x.nets.length ? x.nets : [parts.get(x.from?.ref)?.pinNets?.[x.from?.pin], parts.get(x.to?.ref)?.pinNets?.[x.to?.pin]];
      if (nets.includes(net)) return x;
    }
    return null;
  }
  // Length and delay used for matching: the xSignal through `net` when there is one (stored, then
  // automatic through a series part), else the net itself. The default path for every matching
  // check (Length Manager, Constraint Manager, matched DRC, timing, tuning targets).
  // Returns netLength's fields plus {xSignal, auto, nets, through, series}.
  function matchLength(board, defs, net, o = {}, base = null) {
    const xs = (o.xSignals !== false && (storedXSignalOf(board, net, o.routingIndex, o.project) || seriesXSignal(board, net, o.defs ? o : {...o, defs}))) || null;
    base ||= netLength(board, defs, net, o);
    if (!xs) return base;
    const r = xSignalLength(board, defs, xs, o);
    if (r.unrouted) return {...base, xSignal: xs.name, auto: !!xs.auto, nets: xs.nets || r.nets, through: xs.through || [], unrouted: true, reason: r.reason, mode: "xsignal"};
    return {...base, ...r, xSignal: xs.name, auto: !!xs.auto, nets: r.nets, mode: "xsignal", vias: base.vias, id: base.id, at: base.at, net};
  }
  // Candidate xSignals from each pin of `fromRef` to pins of `toRef`, directly or through series parts.
  function discoverXSignals(board, defs, fromRef, toRef, opts = {}) {
    const parts = partsByRef(board), a = parts.get(fromRef), b = parts.get(toRef), out = [];
    if (!a || !b) return out;
    for (const [pin, net] of Object.entries(a.pinNets || {})) {
      if (!net) continue;
      for (const [pin2, net2] of Object.entries(b.pinNets || {})) {
        if (!net2) continue;
        const xs = {name: (opts.prefix || fromRef + "_" + toRef + "_") + net2, from: {ref: fromRef, pin}, to: {ref: toRef, pin: pin2}};
        if (net === net2 && !/^(GND|VCC|VDD|.*V\d)/i.test(net)) out.push(xs);
        else if (net !== net2) { const r = xSignalLength(board, defs, xs, opts); if (!r.unrouted && r.through.length) out.push({...xs, through: r.through}); }
      }
    }
    return out;
  }
  // New xSignals (by name) join the signal model (one edit); returns how many the board has.
  function addXSignals(board, list, project) {
    const S = globalThis.WaffleSignals, v = S?.xsView?.(board, project);
    if (!v) throw Error("Signals are not loaded.");
    const all = JSON.parse(JSON.stringify(v.xSignals)), names = new Set(all.map(x => x.name));
    for (const x of list) if (x?.name && !names.has(x.name)) { all.push(JSON.parse(JSON.stringify(x))); names.add(x.name); }
    if (all.length !== v.xSignals.length) S.applyClasses(project || S.projectOf(board) || (() => { throw Error("Open the board in a project to change its xSignals."); })(), board, {xSignals: all});
    invalidate(board);
    return all.length;
  }

  // ------------------------------------------------------------------ obstacles and clearance
  // Copper of other nets (and of the tuned net, at the meander gap) near a region, indexed
  // on a uniform grid. check(ax,ay,bx,by,halfWidth) is the clearance callback for tune().
  function obstacles(board, defs, opts = {}) {
    const rules = globalThis.WaffleRules?.resolver?.(board,{project:opts.project,defs}), kit = globalThis.WaffleRules?.kit;
    const cell = opts.cell || 1, list = [], holes = [], cells = new Map(), byId = new Map(), copper = copperLookup(board, defs);
    const margin = rules?.clearanceMax || 0, box = opts.box?.map((v,k)=>v+(k<2?-margin:margin));
    const inBox = (x0,y0,x1,y1) => !box || !(x1 < box[0] || x0 > box[2] || y1 < box[1] || y0 > box[3]);
    function buckets(o, fn) {
      const x0=Math.floor(o.x0/cell), x1=Math.floor(o.x1/cell), y0=Math.floor(o.y0/cell), y1=Math.floor(o.y1/cell);
      if ((x1-x0+1)*(y1-y0+1)>4096) { fn("big"); return; }
      for(let x=x0;x<=x1;x++)for(let y=y0;y<=y1;y++)fn(x*1048576+y);
    }
    function put(o) {
      if (!inBox(o.x0,o.y0,o.x1,o.y1)) return;
      const i = holes.length ? holes.pop() : list.length; list[i]=o;
      if(o.subject) {
        const geometry = rules.spatialClearance ? kit.feature({},o.poly??[[o.ax,o.ay],[o.bx,o.by]],o.r) : {box:[o.x0,o.y0,o.x1,o.y1]};
        o.subject={...o.subject,...geometry};
      }
      let ids=byId.get(o.id); if (!ids) byId.set(o.id,ids=[]); ids.push(i);
      buckets(o,k=>{let c=cells.get(k);if(!c)cells.set(k,c=[]);c.push(i);});
    }
    function capsule(net,id,seg,lo,hi,ax,ay,bx,by,r,subject) {
      put({kind:0,net,id,seg,lo,hi,ax,ay,bx,by,r,subject,x0:Math.min(ax,bx)-r,y0:Math.min(ay,by)-r,x1:Math.max(ax,bx)+r,y1:Math.max(ay,by)+r});
    }
    function polygon(net,id,lo,hi,pts,r,subject) {
      const b=globalThis.Waffle.bounds(pts);
      put({kind:1,net,id,seg:-1,lo,hi,poly:pts,r,subject,x0:b[0]-r,y0:b[1]-r,x1:b[2]+r,y1:b[3]+r});
    }
    const subjectOf=(i,parent)=>rules?.typedClearance ? kit.copperSubject(i,parent) : null;
    function addTrack(t, points) {
      const l = layerIndex(t.layer); if (l < 0) return;
      const p = points || t.points, r = (t.width || 0) / 2;
      for (let k = 1; k < p.length; k++) capsule(t.net || "", t.id, k - 1, l, l, p[k - 1][0], p[k - 1][1], p[k][0], p[k][1], r, subjectOf(t));
    }
    function addPad(rec,pad,parent){
      const subject=subjectOf({...pad,kind:"pad"},parent), {x,y,holeOnly}=rec;
      if(pad.drill>0&&(holeOnly||rules?.holeClearance))
        capsule(rec.net,rec.id,-1,rec.lo,rec.hi,x,y,x,y,pad.drill/2,{...subject,ck:"hole",mechanical:holeOnly});
      for(const {land,at,angle,mirror,lo,hi} of rec.lands){
        const {core,r}=WaffleResolvedLand.core(land,at,angle,mirror);
        if(core.length>2)polygon(rec.net,rec.id,lo,hi,core,r,subject);
        else capsule(rec.net,rec.id,-1,lo,hi,...core[0],...core.at(-1),r,subject);
      }
    }
    // Meanders are tracks: a keep-out restricted to other objects (vias, pads, copper) lets them through.
    function keepout(i,parent) {
      const all = /^keep-?out/i.test(i.layer||"");
      if ((!all&&!i.keepout)||!i.points?.length||!globalThis.Waffle.keepoutBlocks(i,"track"))return;
      const lo=all?0:layerIndex(i.layer), hi=all?127:lo;
      if(lo<0)return;
      const pts=parent?i.points.map(p=>globalThis.Waffle.world(p,parent)):i.points, r=(i.width||0)/2;
      if(i.fill&&pts.length>2)polygon("\0keepout",parent?.id||i.id,lo,hi,pts,r);
      else for(let k=1;k<pts.length+(i.closed?1:0);k++)capsule("\0keepout",parent?.id||i.id,k-1,lo,hi,...pts[k-1],...pts[k%pts.length],r);
    }
    for (const i of board.items || []) {
      if (i.keepout || /^keep-?out/i.test(i.layer||"")) {keepout(i);continue;}
      if (i.kind === "track" && Array.isArray(i.points)) {
        if (opts.override?.has(i.id)) continue;
        addTrack(i);
      } else if (i.kind === "via") {
        const lo = i.fromLayer && i.toLayer ? Math.min(layerIndex(i.fromLayer), layerIndex(i.toLayer)) : 0;
        const hi = i.fromLayer && i.toLayer ? Math.max(layerIndex(i.fromLayer), layerIndex(i.toLayer)) : 127;
        capsule(i.net || "", i.id, -1, lo, hi, i.x, i.y, i.x, i.y, (i.diameter || 0) / 2,subjectOf(i));
        if(rules?.holeClearance && i.drill>0)capsule(i.net||"",i.id,-1,lo,hi,i.x,i.y,i.x,i.y,i.drill/2,{...subjectOf(i),ck:"hole"});
      } else if (i.kind === "pad") {
        const rec = padRecord(i, null, i.net || "", -1, copper); if (rec) addPad(rec,i,null);
      } else if (i.kind === "part") {
        const fp = Waffle.placedFootprint(defs, i, board);
        for (const sh of fp?.shapes||[])keepout(sh,i);
        for (const p of fp?.pads || []) { const rec = padRecord(p, i, i.pinNets?.[p.number] ?? p.net ?? "", 0, copper); if (rec) addPad(rec,p,i); }
      }
    }
    if (opts.override) for (const [, t] of opts.override) addTrack(t, t.points);
    const outline = board.outline || [];
    for (let k = 0; k < outline.length && outline.length >= 3; k++) {
      const a = outline[k], b = outline[(k + 1) % outline.length];
      capsule("\u0000edge", "outline", k, 0, 127, a[0], a[1], b[0], b[1], 0);
    }
    for(const poly of globalThis.WaffleBoardShape?.holes?.(board)||[]) if(poly.length>2)
      polygon("\0edge","cutout",0,127,poly,0);
    let stamp = 1, seen = new Int32Array(list.length + 16);
    function visit(x0, y0, x1, y1, layer, fn) {
      stamp++;
      const gx0 = Math.floor(x0 / cell), gx1 = Math.floor(x1 / cell), gy0 = Math.floor(y0 / cell), gy1 = Math.floor(y1 / cell);
      const test = i => {
        if (seen[i] === stamp) return true; seen[i] = stamp;
        const o = list[i];
        if (o.lo > layer || o.hi < layer || o.dead || o.x1 < x0 || o.x0 > x1 || o.y1 < y0 || o.y0 > y1) return true;
        return fn(o);
      };
      for (const i of cells.get("big") || []) if (!test(i)) return false;
      for (let x = gx0; x <= gx1; x++) for (let y = gy0; y <= gy1; y++) {
        const c = cells.get(x * 1048576 + y); if (!c) continue;
        for (const i of c) if (!test(i)) return false;
      }
      return true;
    }
    function distance(o, ax, ay, bx, by) {
      if (o.kind === 0) return Math.sqrt(segmentDistanceSquared(ax, ay, bx, by, o.ax, o.ay, o.bx, o.by)) - o.r;
      const p = o.poly;
      let inside = false, d = Infinity;
      for (let k=0,j=p.length-1;k<p.length;j=k++) {
        const q=p[j], w=p[k];
        if ((q[1]>ay)!==(w[1]>ay) && ax<(w[0]-q[0])*(ay-q[1])/(w[1]-q[1])+q[0]) inside=!inside;
        d=Math.min(d,Math.sqrt(segmentDistanceSquared(ax,ay,bx,by,...q,...w)));
      }
      return (inside ? 0 : d) - o.r;
    }
    // Clearance callback for one tuned track: skips the tuned segments, trims the
    // adjacent segments of the same track near the shared joint, and keeps other copper
    // of the same net at `gap`.
    function checker(o) {
      const layer = layerIndex(o.layer), net = o.net, memo = new Map();
      const skip = o.skip || new Map(); // id -> Set(seg)
      const near = o.near || new Map(); // id -> Map(seg -> joint point)
      const required = other => {
        if (other === "\u0000edge") return o.edge ?? o.clearance ?? 0.2;
        if (other === net || other === o.partner) return other === net ? o.gap ?? 0 : o.pairGap ?? o.gap ?? 0;
        if (!other) return o.clearance ?? 0.2;
        let v = memo.get(other);
        if (v === undefined) { v = o.clearanceFor ? o.clearanceFor(other) : o.clearance ?? 0.2; memo.set(other, v); }
        return v;
      };
      const maxReq = Math.max(rules?.clearanceMax||0,o.clearance ?? 0.2,o.pairGap||0,o.gap ?? 0,o.edge ?? 0);
      const subject = {kind:"track",ck:"track",net,layer:o.layer,span:[layer,layer]};
      return function clear(ax, ay, bx, by, hw) {
        const m = hw + maxReq;
        subject.width = 2*hw;
        if(rules?.spatialClearance)Object.assign(subject,kit.feature({},[[ax,ay],[bx,by]],hw));
        return visit(Math.min(ax, bx) - m, Math.min(ay, by) - m, Math.max(ax, bx) + m, Math.max(ay, by) + m, layer, ob => {
          if (skip.get(ob.id)?.has(ob.seg)) return true;
          let req;
          if(ob.net==="\0keepout")req=0;
          else if(ob.net===net||ob.net===o.partner||!ob.subject||!rules?.typedClearance)req=required(ob.net);
          else req=rules.clearanceBetween(subject,ob.subject) ?? (ob.subject.ck==="hole"&&!ob.subject.mechanical ? -Infinity : 0);
          const joint = near.get(ob.id)?.get(ob.seg);
          if (joint) {
            // Ignore the part of an adjacent segment within the trim radius of the joint.
            const tr = joint[2], dx = ob.bx - ob.ax, dy = ob.by - ob.ay, L = Math.hypot(dx, dy);
            if (L <= tr) return true;
            const fromA = Math.hypot(ob.ax - joint[0], ob.ay - joint[1]) < 1e-6;
            const t = tr / L, cx = fromA ? ob.ax + dx * t : ob.ax, cy = fromA ? ob.ay + dy * t : ob.ay;
            const ex = fromA ? ob.bx : ob.bx - dx * t, ey = fromA ? ob.by : ob.by - dy * t;
            return Math.sqrt(segmentDistanceSquared(ax, ay, bx, by, cx, cy, ex, ey)) - ob.r - hw >= req - 1e-7;
          }
          return distance(ob, ax, ay, bx, by) - hw >= req - 1e-7;
        });
      };
    }
    // Swap a track's obstacles for new geometry. The id is kept, so callbacks can keep
    // skipping segments of the same track by their new indices.
    function replace(oldId, track, points) {
      for (const i of byId.get(oldId)||[]) {
        buckets(list[i],k=>{const c=cells.get(k),j=c.indexOf(i);c[j]=c[c.length-1];c.pop();if(!c.length)cells.delete(k);});
        list[i]=null;holes.push(i);
      }
      byId.delete(oldId);
      const id=track.id;
      addTrack(track,points);
      if (list.length > seen.length - 1) { const grow = new Int32Array(list.length * 2 + 16); grow.set(seen); seen = grow; }
      return {id, added: byId.get(id)?.length||0};
    }
    return {checker, replace, count: () => list.length};
  }
  function clearanceFor(board, defs, o) {
    const ob = obstacles(board, defs, {box: o.box});
    return ob.checker({...o, clearanceFor: other => clearanceRule(board, o.net, other, o.layer)});
  }

  // ------------------------------------------------------------------ pattern generator
  const STYLES = {
    mitered: {pattern: "trombone", corner: "mitered"}, miteredLines: {pattern: "trombone", corner: "mitered"}, trombone: {pattern: "trombone", corner: "mitered"},
    arcs: {pattern: "trombone", corner: "arc"}, miteredArcs: {pattern: "trombone", corner: "arc"},
    rounded: {pattern: "trombone", corner: "round"},
    accordion: {pattern: "accordion"}, sawtooth: {pattern: "sawtooth", corner: "square"}
  };
  const STYLE_NAMES = {accordion: "Accordion", trombone: "Trombone", sawtooth: "Sawtooth", mitered: "Mitred lines", arcs: "Mitred arcs", rounded: "Rounded"};
  // Sawtooth rounding: 0–50 % in 5 % steps. 50 % rounds every tooth corner fully.
  const ROUNDINGS = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50];
  const roundingOf = v => { const n = +v; return Number.isFinite(n) ? Math.max(0, Math.min(50, Math.round(n / 5) * 5)) : 0; };
  function config(seg, o) {
    const w = seg.width > 0 ? seg.width : 0.15, st = STYLES[o.style] || STYLES.mitered;
    const pattern = o.pattern || st.pattern, corner = o.corner || st.corner || "mitered";
    const gap = o.gap > 0 ? o.gap : Math.max(2 * w, 0.2);
    const s = Math.max(o.pitch || 0, gap + w);
    const single = pattern === "trombone" && (o.style === "trombone" || o.pattern === "trombone");
    const bounded = single || pattern === "accordion";
    const maxA = o.maxAmplitude > 0 ? o.maxAmplitude : bounded && o.amplitude > 0 ? o.amplitude : Math.max(o.amplitude || 0, 4 * s);
    const amp = Math.min(maxA, o.amplitude > 0 ? o.amplitude : Math.max(2 * s, 1));
    const sides = pattern === "accordion" && (o.sides === 2 || o.sides === "double") ? 2 : (o.sides === 2 && pattern !== "accordion" ? 2 : 1);
    const minA = o.minAmplitude >= 0 && o.minAmplitude != null ? o.minAmplitude : Math.min(amp, Math.max(s / 2, w));
    return {w, hw: w / 2, gap, s, amp, maxA, minA, pattern, single, corner, sides, side: o.side < 0 ? -1 : 1,
      miter: o.miter != null ? Math.max(0, Math.min(1, o.miter)) : 0.5, slant: o.slant != null ? o.slant : 0.5,
      lead: o.lead != null ? o.lead : s, minSetback: o.minSetback || 0, arcStep: o.arcStep || Math.PI / 12,
      align: o.align || "center", reverse: !!o.reverse, clear: o.clearanceFn || null, pairHalf: o.pairHalf || 0,
      tolerance: o.tolerance != null ? o.tolerance : 0.005, bumpWidth: o.bumpWidth > 0 ? o.bumpWidth : 0,
      rounding: pattern === "sawtooth" ? roundingOf(o.rounding) / 100 : 0};
  }
  // Excursion slots along a baseline window [t0, t1] (mm from the segment start).
  function slots(t0, t1, c) {
    const top = c.bumpWidth || c.s, r = c.pattern === "sawtooth" ? c.slant * c.s : 0, foot = top + 2 * r;
    const base = c.sides === 2 && c.pattern === "accordion" ? 0 : c.s, stride = foot + base;
    const lo = Math.min(t0, t1) + c.lead, hi = Math.max(t0, t1) - c.lead, usable = hi - lo;
    const n = usable >= foot ? Math.floor((usable + base) / stride + 1e-9) : 0, out = [];
    const span = n ? n * stride - base : 0;
    for (let i = 0; i < n; i++) {
      let x0;
      if (c.align === "center") x0 = lo + (usable - span) / 2 + i * stride;
      else if (c.reverse) x0 = hi - foot - i * stride;
      else x0 = lo + i * stride;
      const side = c.sides === 2 && !c.single ? (i % 2 ? -c.side : c.side) : c.side;
      out.push({x0, x1: x0 + foot, r, side, cap: undefined});
    }
    if (c.align === "center") { const mid = (lo + hi) / 2; out.sort((p, q) => Math.abs(p.x0 + foot / 2 - mid) - Math.abs(q.x0 + foot / 2 - mid)); }
    return out;
  }
  // Skeleton of the excursions in local coordinates (x along the segment, y to the left).
  function skeleton(L, ex, amps) {
    const pts = [[0, 0]];
    const order = ex.map((e, i) => i).filter(i => amps[i] > 1e-9).sort((a, b) => ex[a].x0 - ex[b].x0);
    let lastX = 0, lastY = 0;
    for (const i of order) {
      const e = ex[i], y = e.side * amps[i];
      if (Math.abs(e.x0 - lastX) > 1e-9 || lastY === 0) { if (lastY !== 0) pts.push([lastX, 0]); pts.push([e.x0, 0]); }
      if (e.r > 0) { pts.push([e.x0 + e.r, y], [e.x1 - e.r, y], [e.x1, 0]); lastY = 0; }
      else { pts.push([e.x0, y], [e.x1, y]); lastY = y; }
      lastX = e.x1;
    }
    if (lastY !== 0) pts.push([lastX, 0]);
    pts.push([L, 0]);
    const out = [pts[0]];
    for (let i = 1; i < pts.length; i++) { const p = pts[i], q = out[out.length - 1]; if (Math.abs(p[0] - q[0]) > 1e-9 || Math.abs(p[1] - q[1]) > 1e-9) out.push(p); }
    return out;
  }
  // Mitered, arc or round corners at every interior vertex. Each segment lends at most
  // half its length to each end, the first and last (baseline) segments all of it.
  // A coupled pair cannot turn through a radius smaller than half its pitch.
  // On a shallow excursion two tangent arcs turn less than 90° and meet
  // without a vertical leg. The inner track then stays forward along every arc.
  function pairArcs(pts, c) {
    const out = [pts[0]];
    for (let i = 1; i + 2 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      if (Math.abs(b[0] - a[0]) > 1e-9) continue;
      const x = a[0], rise = Math.abs(b[1] - a[1]), sign = Math.sign(b[1] - a[1]);
      const room = Math.min((x - pts[i - 1][0]) / (i === 1 ? 1 : 2),
        (pts[i + 2][0] - x) / (i + 2 === pts.length - 1 ? 1 : 2), c.s / 2) - c.pairHalf * Math.tan(c.arcStep / 4);
      const wanted = Math.min(room, rise / 2) * (c.corner === "round" ? 1 : c.miter);
      const radius = Math.min(room, Math.max(c.pairHalf * 1.1, wanted));
      if (radius <= 0) continue;
      const angle = Math.acos(Math.max(0, 1 - rise / (2 * radius)));
      // A fixed subdivision keeps the length continuous as the solver varies the rise.
      const dx = radius * Math.sin(angle), steps = Math.max(2, Math.ceil(Math.PI / (2 * c.arcStep)));
      const first = [];
      for (let k = 0; k <= steps; k++) {
        const t = angle * k / steps;
        first.push([x - dx + radius * Math.sin(t), a[1] + sign * radius * (1 - Math.cos(t))]);
      }
      out.push(...first);
      for (let k = steps; k >= 0; k--) out.push([2 * x - first[k][0], a[1] + b[1] - first[k][1]]);
    }
    out.push(pts.at(-1));
    return dedupe(out);
  }
  function cornered(pts, c) {
    const rr = c.rounding > 0;
    if (c.corner === "square" && !c.minSetback && !rr || pts.length < 3) return pts;
    if (c.pairHalf && c.pattern !== "sawtooth" && (c.corner === "arc" || c.corner === "round")) return pairArcs(pts, c);
    const n = pts.length, len = new Float64Array(n - 1), dx = new Float64Array(n - 1), dy = new Float64Array(n - 1);
    for (let i = 0; i < n - 1; i++) { const x = pts[i + 1][0] - pts[i][0], y = pts[i + 1][1] - pts[i][1], l = Math.hypot(x, y); len[i] = l; dx[i] = x / l; dy[i] = y / l; }
    const out = [pts[0]];
    for (let i = 1; i < n - 1; i++) {
      const cos = dx[i - 1] * dx[i] + dy[i - 1] * dy[i], cross = dx[i - 1] * dy[i] - dy[i - 1] * dx[i];
      const theta = Math.atan2(Math.abs(cross), cos);
      if (theta < 1e-6) continue;
      // The two offsets of a mitered pair each consume h·tan(22.5°)
      // at a 45° turn. Leave that space at either end of a return leg.
      const reserve = c.pairHalf * (Math.SQRT2 - 1);
      const lend = k => {
        const end = k === 0 || k === n - 2;
        const share = end ? len[k] : len[k] / 2;
        return Math.max(0, share - (Math.abs(dy[k]) < 1e-8 ? reserve : 0));
      };
      const avail = Math.min(lend(i - 1), lend(i), c.s / 2);
      const P = pts[i];
      let t = c.corner === "round" ? avail : c.corner === "square" ? 0 : c.miter * avail;
      t = Math.min(avail, Math.max(t, c.minSetback));
      if (rr) {
        // Tooth corners: the setback is the rounding fraction of the shorter tooth edge
        // (both halves at 50 %), drawn as an arc whatever the corner style.
        const tooth = Math.min(i - 1 === 0 ? Infinity : len[i - 1] / 2, i === n - 2 ? Infinity : len[i] / 2);
        t = Math.min(Number.isFinite(tooth) ? tooth : avail, 2 * c.rounding * (Number.isFinite(tooth) ? tooth : avail));
      }
      if (t <= 1e-9) { out.push(P); continue; }
      const T1 = [P[0] - dx[i - 1] * t, P[1] - dy[i - 1] * t], T2 = [P[0] + dx[i] * t, P[1] + dy[i] * t];
      if (!rr && (c.corner === "mitered" || c.corner === "square")) { out.push(T1, T2); continue; }
      const r = t / Math.tan(theta / 2), sgn = cross > 0 ? 1 : -1;
      const cx = T1[0] - dy[i - 1] * r * sgn, cy = T1[1] + dx[i - 1] * r * sgn;
      const a0 = Math.atan2(T1[1] - cy, T1[0] - cx), steps = Math.max(2, Math.ceil(theta / c.arcStep));
      out.push(T1);
      for (let k = 1; k < steps; k++) { const a = a0 + sgn * theta * k / steps; out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
      out.push(T2);
    }
    out.push(pts[n - 1]);
    return dedupe(out);
  }
  function frame(a, b) {
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]), ux = (b[0] - a[0]) / L, uy = (b[1] - a[1]) / L;
    return {L, ux, uy, vx: -uy, vy: ux, toWorld: (x, y) => [a[0] + ux * x - uy * y, a[1] + uy * x + ux * y]};
  }
  // Largest amplitude in [0, maxA] at which one excursion's skeleton is clear.
  function capOf(e, f, c) {
    if (!c.clear) return c.maxA;
    const test = A => {
      const y = e.side * A, pts = e.r > 0 ? [[e.x0, 0], [e.x0 + e.r, y], [e.x1 - e.r, y], [e.x1, 0]] : [[e.x0, Math.sign(y) * Math.min(Math.abs(y), c.hw)], [e.x0, y], [e.x1, y], [e.x1, Math.sign(y) * Math.min(Math.abs(y), c.hw)]];
      for (let k = 1; k < pts.length; k++) {
        const p = f.toWorld(pts[k - 1][0], pts[k - 1][1]), q = f.toWorld(pts[k][0], pts[k][1]);
        if (!c.clear(p[0], p[1], q[0], q[1], c.hw + c.pairHalf)) return false;
      }
      return true;
    };
    if (test(c.maxA)) return c.maxA;
    let lo = 0, hi = c.maxA;
    if (!test(c.minA)) return 0;
    lo = c.minA;
    for (let k = 0; k < 14 && hi - lo > 0.002; k++) { const m = (lo + hi) / 2; if (test(m)) lo = m; else hi = m; }
    return lo;
  }
  // Fit amplitudes to add `need` mm. Returns {amps, extra}.
  function solve(ex, need, f, c, extraOf) {
    const n = ex.length, caps = ex.map(e => e.cap);
    const ampAt = (i, A) => { const v = Math.min(A, caps[i]); return v >= c.minA - 1e-12 ? v : 0; };
    const vec = (k, A, last) => { const a = new Array(n).fill(0); for (let i = 0; i < k; i++) a[i] = ampAt(i, A); if (last != null && k) a[k - 1] = Math.min(last, caps[k - 1]); return a; };
    const total = a => extraOf(a);
    if (need <= c.tolerance * 0.5 || !n) return {amps: new Array(n).fill(0), extra: 0};
    const vec1 = v => { const a = new Array(n).fill(0); a[0] = v; return a; };
    const bisect = (lo, hi, fn) => { for (let i = 0; i < 40 && hi - lo > 1e-6; i++) { const m = (lo + hi) / 2; if (fn(m) < need) lo = m; else hi = m; } return hi; };
    // A residual smaller than one bump at minAmplitude: one lower bump hits it exactly.
    if (caps[0] > 0 && extraOf(vec1(Math.min(c.minA, caps[0]))) >= need) {
      const x = bisect(0, Math.min(c.minA, caps[0]), v => extraOf(vec1(v)));
      const a = vec1(x); return {amps: a, extra: total(a)};
    }
    const minimalK = A => { let lo = 1, hi = n; if (total(vec(n, A)) < need) return -1; while (lo < hi) { const m = (lo + hi) >> 1; if (total(vec(m, A)) >= need) hi = m; else lo = m + 1; } return lo; };
    if (c.pattern === "trombone") {
      const k = minimalK(c.maxA);
      if (k < 0) { const a = vec(n, c.maxA); return {amps: a, extra: total(a)}; }
      const lowest = total(vec(k, c.minA));
      if (lowest > need) return closest(need, [vec(k, c.minA), k > 1 ? vec(k - 1, c.maxA) : new Array(n).fill(0)], total);
      const A = bisect(c.minA, c.maxA, A => total(vec(k, A)));
      const a = vec(k, A); return {amps: a, extra: total(a)};
    }
    // accordion / sawtooth: fixed amplitude, count grows, the last excursion trims.
    let k = minimalK(c.amp);
    if (k < 0) {
      if (total(vec(n, c.maxA)) < need) { const a = vec(n, c.maxA); return {amps: a, extra: total(a)}; }
      const A = bisect(c.amp, c.maxA, A => total(vec(n, A)));
      const a = vec(n, A); return {amps: a, extra: total(a)};
    }
    const full = ampAt(k - 1, c.amp);
    const last = bisect(0, full, x => total(vec(k, c.amp, x)));
    if (last >= c.minA - 1e-9) { const a = vec(k, c.amp, last); return {amps: a, extra: total(a)}; }
    if (k > 1 && total(vec(k - 1, c.maxA)) >= need) {
      const A = bisect(c.amp, c.maxA, A => total(vec(k - 1, A)));
      const a = vec(k - 1, A); return {amps: a, extra: total(a)};
    }
    if (total(vec(k, c.minA)) <= need) {
      const A = bisect(c.minA, c.amp, A => total(vec(k, A)));
      const a = vec(k, A); return {amps: a, extra: total(a)};
    }
    return closest(need, [vec(k, c.minA), vec(k - 1, c.amp)], total);
  }
  function closest(need, options, total) {
    let best = null;
    for (const a of options) { const e = total(a); if (!best || Math.abs(e - need) < Math.abs(best.extra - need)) best = {amps: a, extra: e}; }
    return best;
  }
  // Insert a meander into one straight segment {a, b, width, length?} (length: the current
  // measured length that the target refers to). Returns the replacement polyline a..b.
  function tune(segment, opts = {}) {
    const t0 = now();
    const a = segment.a, b = segment.b, f = frame(a, b), c = config(segment, opts);
    const current = segment.length != null ? segment.length : f.L;
    const need = opts.extra != null ? opts.extra : opts.target != null ? opts.target - current : 0;
    const win = (opts.window || [0, f.L]).map(x => Math.max(0, Math.min(f.L, x)));
    if (c.single && !(opts.amplitude > 0 || opts.maxAmplitude > 0)) c.maxA = Math.max(c.maxA, need / 2 + c.s);
    let ex = need > 0 ? slots(win[0], win[1], c) : [];
    const memo = opts.capCache;
    for (const e of ex) {
      const key = memo ? Math.round(e.x0 * 1e4) + ":" + e.side : null;
      e.cap = memo?.has(key) ? memo.get(key) : capOf(e, f, c);
      if (memo) memo.set(key, e.cap);
    }
    // A trombone is one adjustable U. Prefer the first position with room for
    // the target, otherwise use the position with the most clearance.
    if (c.single && ex.length) {
      let best = ex[0];
      for (const e of ex) {
        if (e.cap > best.cap) best = e;
        if (e.cap > 0 && polyLength(cornered(skeleton(f.L, [e], [e.cap]), c)) - f.L >= need) { best = e; break; }
      }
      ex = [best];
    }
    const local = amps => cornered(skeleton(f.L, ex, amps), c);
    const extraOf = amps => polyLength(local(amps)) - f.L;
    let sol = solve(ex, need, f, c, extraOf), pts = local(sol.amps), violations = 0;
    // Verify the generated copper against the callback; shrink offending excursions.
    for (let round = 0; c.clear && round < 4; round++) {
      const bad = verify(pts, f, c, ex, sol.amps);
      if (!bad.size) break;
      violations++;
      for (const i of bad) ex[i].cap = sol.amps[i] > c.minA ? Math.max(0, sol.amps[i] * 0.8) : 0;
      sol = solve(ex, need, f, c, extraOf); pts = local(sol.amps);
      if (round === 3 && verify(pts, f, c, ex, sol.amps).size) { sol.amps.fill(0); pts = local(sol.amps); }
    }
    const world = pts.map(([x, y]) => { const p = f.toWorld(x, y); return [round6(p[0]), round6(p[1])]; });
    world[0] = [...a]; world[world.length - 1] = [...b];
    const added = polyLength(world) - f.L, length = current + added;
    const used = sol.amps.filter(v => v > 0);
    return {points: world, local: pts, added, length, target: opts.target ?? current + need, need,
      reached: Math.abs(added - need) <= Math.max(c.tolerance, 1e-4) || need <= 0, shortfall: Math.max(0, need - added),
      excursions: used.length, amplitude: used.length ? Math.max(...used) : 0, slots: ex.length, capped: ex.filter(e => e.cap < c.amp - 1e-9).length,
      pitch: c.s, gap: c.gap, side: c.side, style: opts.style || "mitered", pattern: c.pattern, corner: c.corner, ms: (now()) - t0, retries: violations};
  }
  function verify(pts, f, c, ex, amps) {
    const bad = new Set(); if (!c.clear) return bad;
    for (let k = 1; k < pts.length; k++) {
      const p = pts[k - 1], q = pts[k];
      if (Math.abs(p[1]) < 1e-9 && Math.abs(q[1]) < 1e-9) continue;
      {
        const P = f.toWorld(p[0], p[1]), Q = f.toWorld(q[0], q[1]);
        if (c.clear(P[0], P[1], Q[0], Q[1], c.hw + c.pairHalf)) continue;
        const mid = (p[0] + q[0]) / 2;
        let best = -1, bd = Infinity;
        ex.forEach((e, i) => { if (amps[i] <= 0) return; const d = mid < e.x0 ? e.x0 - mid : mid > e.x1 ? mid - e.x1 : 0; if (d < bd) { bd = d; best = i; } });
        if (best >= 0) bad.add(best);
      }
    }
    return bad;
  }
  // Polyline offset with miter joins (positive = left of travel).
  function offset(pts, d) {
    const n = pts.length, out = [];
    const nrm = i => { const x = pts[i + 1][0] - pts[i][0], y = pts[i + 1][1] - pts[i][1], l = Math.hypot(x, y) || 1; return [-y / l, x / l]; };
    for (let i = 0; i < n; i++) {
      if (i === 0 || i === n - 1) { const m = nrm(i === 0 ? 0 : n - 2); out.push([pts[i][0] + m[0] * d, pts[i][1] + m[1] * d]); continue; }
      const m1 = nrm(i - 1), m2 = nrm(i), k = 1 + m1[0] * m2[0] + m1[1] * m2[1];
      out.push([pts[i][0] + (m1[0] + m2[0]) * d / k, pts[i][1] + (m1[1] + m2[1]) * d / k]);
    }
    return out;
  }
  // Tune a coupled pair together. p and n are segments {a, b, width, length}; the pattern is
  // generated on their centreline and offset back, so the pair gap is kept on every leg.
  function tunePair(p, n, opts = {}) {
    const fp = frame(p.a, p.b), u = [fp.ux, fp.uy];
    const proj = q => (q[0] - p.a[0]) * u[0] + (q[1] - p.a[1]) * u[1];
    const across = q => (q[0] - p.a[0]) * fp.vx + (q[1] - p.a[1]) * fp.vy;
    const nA = proj(n.a), nB = proj(n.b), lo = Math.max(0, Math.min(nA, nB)), hi = Math.min(fp.L, Math.max(nA, nB));
    const sep = (across(n.a) + across(n.b)) / 2, d = Math.abs(sep), h = d / 2;
    if (hi - lo <= 0 || d < 1e-6 || Math.abs(across(n.a) - across(n.b)) > 1e-5) return {ok: false, reason: "The two tracks do not run side by side."};
    const w = Math.max(p.width || 0.15, n.width || 0.15), pairGap = d - ((p.width || .15) + (n.width || .15)) / 2;
    const gap = opts.gap > 0 ? opts.gap : Math.max(2 * w, pairGap * 2);
    const ca = [p.a[0] + u[0] * lo + fp.vx * sep / 2, p.a[1] + u[1] * lo + fp.vy * sep / 2];
    const cb = [p.a[0] + u[0] * hi + fp.vx * sep / 2, p.a[1] + u[1] * hi + fp.vy * sep / 2];
    const lp = p.length ?? fp.L, ln = n.length ?? Math.hypot(n.b[0] - n.a[0], n.b[1] - n.a[1]);
    const current = (lp + ln) / 2, need = opts.extra != null ? opts.extra : (opts.target ?? current) - current;
    const corner = opts.corner || STYLES[opts.style]?.corner || "mitered";
    const center = tune({a: ca, b: cb, width: w, length: current}, {...opts, window: opts.window?.map(x => x - lo), extra: need, target: undefined, pitch: d + w + gap, gap: d + gap,
      minSetback: corner === "square" ? 0 : h * 1.2, pairHalf: h, clearanceFn: opts.clearanceFn, tolerance: opts.tolerance,
      minAmplitude: opts.minAmplitude ?? Math.max(d + w + gap, h * 3)});
    // Adjacent bevels can meet on the same diagonal. A redundant vertex there
    // makes the adjacent offset appear to double back on shallow excursions.
    const guide = [];
    for (const q of center.local) {
      const i = guide.length;
      if (i >= 2) {
        const a = guide[i - 2], b = guide[i - 1];
        if (Math.abs(orient(...a, ...b, ...q)) < 1e-9 && (q[0] - b[0]) * (b[0] - a[0]) + (q[1] - b[1]) * (b[1] - a[1]) >= 0) guide.pop();
      }
      guide.push(q);
    }
    const pSide = sep > 0 ? -1 : 1; // p lies on the right of the centreline when n is to its left
    const pPath = offset(guide, pSide * h), nPath = offset(guide, -pSide * h);
    for (const line of [pPath, nPath]) for (let i = 1; i < line.length; i++) {
      const dx = guide[i][0] - guide[i - 1][0], dy = guide[i][1] - guide[i - 1][1];
      if ((line[i][0] - line[i - 1][0]) * dx + (line[i][1] - line[i - 1][1]) * dy < -1e-9)
        return {ok: false, reason: "There is too little room for the inner differential track at this corner."};
    }
    const f2 = frame(ca, cb);
    // Join the offset pattern to a track's own ends: replace the end point when the track
    // starts at the coupled window, otherwise keep the uncoupled stub before it.
    const join = (pts, A, B, startProj, endProj) => {
      const out = pts.map(([x, y]) => { const q = f2.toWorld(x, y); return [round6(q[0]), round6(q[1])]; });
      if (startProj < lo - 1e-6) out.unshift([...A]); else out[0] = [...A];
      if (endProj > hi + 1e-6) out.push([...B]); else out[out.length - 1] = [...B];
      return dedupe(out);
    };
    const pFinal = join(pPath, p.a, p.b, 0, fp.L);
    const flip = nA > nB, nOrdered = flip ? {a: n.b, b: n.a} : n;
    const nPts = join(nPath, nOrdered.a, nOrdered.b, Math.min(nA, nB), Math.max(nA, nB));
    if (flip) nPts.reverse();
    if (opts.clearanceFn) for (const [line, track] of [[pFinal, p], [nPts, n]]) {
      // A miter's outside vertex can extend past the centreline's envelope.
      // Recheck every displaced copper segment at its own width, after rounding.
      const hw = (track.width || .15) / 2;
      for (let i = 1; i < line.length; i++) {
        const a = line[i - 1], b = line[i];
        if (segPoint2(...a, ...track.a, ...track.b) < 1e-12 && segPoint2(...b, ...track.a, ...track.b) < 1e-12) continue;
        if (!opts.clearanceFn(...a, ...b, hw)) return {ok: false, reason: "The tuned pair would enter the copper clearance."};
      }
    }
    const addedP = polyLength(pFinal) - fp.L, addedN = polyLength(nPts) - Math.hypot(n.b[0] - n.a[0], n.b[1] - n.a[1]);
    return {ok: true, p: pFinal, n: nPts, addedP, addedN, lengthP: lp + addedP, lengthN: ln + addedN, length: current + (addedP + addedN) / 2,
      skew: (lp + addedP) - (ln + addedN), need, reached: Math.abs((addedP + addedN) / 2 - need) <= Math.max(opts.tolerance ?? 0.01, 0.01),
      shortfall: Math.max(0, need - (addedP + addedN) / 2), pairGap, center: center.points, excursions: center.excursions, amplitude: center.amplitude, side: center.side, ms: center.ms};
  }
  function dedupe(pts) {
    const out = [pts[0]];
    for (let i = 1; i < pts.length; i++) if (Math.hypot(pts[i][0] - out[out.length - 1][0], pts[i][1] - out[out.length - 1][1]) > 1e-7) out.push(pts[i]);
    if (out.length > 1 && pts.length > 1) out[out.length - 1] = pts[pts.length - 1];
    return out;
  }
  // Intra-pair skew: small bumps on the outer side of the shorter track only. The added
  // uncoupled length (each bump's footprint) stays within maxUncoupled - uncoupledUsed.
  function tuneSkew(short, partnerSide, opts = {}) {
    const w = short.width || 0.15, pg = opts.pairGap > 0 ? opts.pairGap : w;
    const budget = opts.maxUncoupled != null ? Math.max(0, opts.maxUncoupled - (opts.uncoupledUsed || 0)) : Infinity;
    const amp = opts.amplitude > 0 ? opts.amplitude : Math.max(w + pg, 2 * w);
    const top = opts.bumpWidth > 0 ? opts.bumpWidth : Math.max(w + pg, 2 * w);
    const corner = opts.corner || "mitered", need = opts.extra ?? 0;
    const foot = top + 2 * Math.max(0, opts.slant ?? 0.5) * (pg + w);
    let maxBumps = Number.isFinite(budget) ? Math.floor(budget / (foot + 2 * amp) + 1e-9) : Infinity;
    const f = frame(short.a, short.b), win = clampWindow(opts.window, f.L, true);
    if (maxBumps < 1) return {...tune(short, {extra: 0}), reason: "The uncoupled length limit leaves no room for skew bumps.", uncoupled: 0};
    if (Number.isFinite(maxBumps)) {
      const stride = foot + (pg + w), span = maxBumps * stride;
      const mid = (win[0] + win[1]) / 2; win[0] = Math.max(win[0], mid - span / 2 - w - pg); win[1] = Math.min(win[1], mid + span / 2 + w + pg);
    }
    const r = tune(short, {...opts, extra: need, target: undefined, style: "sawtooth", pattern: "sawtooth", corner, side: -partnerSide,
      amplitude: amp, maxAmplitude: Math.max(amp, opts.maxAmplitude ?? amp * 1.5), minAmplitude: Math.min(amp, opts.minAmplitude ?? w * 0.5), gap: pg, pitch: pg + w,
      bumpWidth: top, slant: opts.slant ?? 0.5, lead: opts.lead ?? (pg + w), window: win, align: opts.align || "center"});
    return {...r, uncoupled: r.excursions * (foot + 2 * r.amplitude)};
  }

  // ------------------------------------------------------------------ net-level helpers
  function trackById(board, id) { return (board.items || []).find(i => i.id === id && i.kind === "track"); }
  function segmentOf(track, k) { return {a: track.points[k], b: track.points[k + 1], width: track.width, layer: track.layer, net: track.net, trackId: track.id, index: k}; }
  function nearestSegment(tracks, p) {
    let best = null, bd = Infinity;
    for (const t of tracks) for (let k = 1; k < t.points.length; k++) {
      const d = segPoint2(p[0], p[1], t.points[k - 1][0], t.points[k - 1][1], t.points[k][0], t.points[k][1]);
      if (d < bd) { bd = d; best = {track: t, k: k - 1}; }
    }
    return best;
  }
  // Whether tuning must leave this track as it is. kept (a Set, optional) gathers the ids of the locked tracks met.
  function keepsLocked(track, kept) { const locked = Waffle.locks.is(track); if (locked) kept?.add(track.id); return locked; }
  // Straight segments that carry the measured path and may change, longest first.
  function candidateSegments(board, defs, net, opts = {}) {
    const s = ensure(board, defs, opts), g = graphOf(s, net), r = lookup(s, net, opts);
    if (!g) return [];
    const seen = new Set(), out = [];
    for (const seg of r.segments.length ? r.segments : g.st.map((_, i) => i)) {
      const t = g.tracks[g.st[seg]], k = g.sk[seg], key = t.id + ":" + k;
      if (seen.has(key)) continue; seen.add(key);
      if (keepsLocked(t, opts.kept)) continue;
      const a = t.points[k], b = t.points[k + 1];
      out.push({track: t, k, length: Math.hypot(b[0] - a[0], b[1] - a[1])});
    }
    return out.sort((x, y) => y.length - x.length);
  }
  function trackPlan(track, k, pts) {
    const points = [...track.points.slice(0, k).map(p => [...p]), ...pts, ...track.points.slice(k + 2).map(p => [...p])];
    return {id: track.id, set: {points}};
  }

  // ------------------------------------------------------------------ parametric meanders
  const MIN_AMPLITUDE = 0.05;
  function clampWindow(raw, L, fallbackFull = true) {
    if (Array.isArray(raw) && raw.length === 2) {
      const w0 = Math.max(0, Math.min(L, Number.isFinite(+raw[0]) ? +raw[0] : 0));
      const w1 = Math.max(w0, Math.min(L, Number.isFinite(+raw[1]) ? +raw[1] : L));
      if (w1 > w0 + 1e-4) return [w0, w1];
    }
    return fallbackFull ? [0, L] : null;
  }
  function sleeveBand(f, t0, t1, amp, side, two) {
    const lo = (two ? -amp : 0) * side, hi = amp * side;
    return [f.toWorld(t0, lo), f.toWorld(t1, lo), f.toWorld(t1, hi), f.toWorld(t0, hi)];
  }
  function drawSleeveBox(g, outer, color, view, strokeAlpha = 0.75, used = null) {
    const poly = pts => { g.beginPath(); pts.forEach((p, i) => i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])); g.closePath(); };
    poly(outer); g.globalAlpha = 0.08; g.fillStyle = color; g.fill();
    g.globalAlpha = strokeAlpha; g.strokeStyle = color; g.lineWidth = 1 / view.scale;
    g.setLineDash?.([4 / view.scale, 3 / view.scale]); g.stroke(); g.setLineDash?.([]);
    if (used) { poly(used); g.globalAlpha = 0.18; g.fill(); }
    g.globalAlpha = 1;
  }
  function hasPlanChanges(p) {
    return !!(p && (p.add?.length || p.remove?.length || p.modify?.length || p.meanders?.set?.length || p.meanders?.remove?.length));
  }
  function touchedOf(board, p) {
    if (p === undefined && board && !Array.isArray(board.items)) return planIds(board);
    if (!p) return [];
    const ids = new Set(planIds(p));
    return (board?.items || []).filter(i => ids.has(i.id));
  }
  let contextTarget = null;
  function setContextTarget(id, at) { contextTarget = id ? {id, at: at ? [...at] : null} : null; }
  function takeContextTarget() { const t = contextTarget; contextTarget = null; return t; }
  const supportsStyle = kind => kind !== "skew";
  const supportsSides = (style, kind) => kind !== "pair" && kind !== "skew" && style !== "trombone";
  const supportsMiter = (style, kind) => kind !== "skew" && style !== "rounded" && style !== "sawtooth";
  const supportsRounding = (style, kind) => kind === "skew" || style === "sawtooth";
  let meanderSerial = 0;
  function newMeanderId() {
    const A = globalThis.Waffle;
    return A?.id ? A.id() : "md" + Date.now().toString(36) + (meanderSerial++).toString(36);
  }
  function hasher() {
    let h1 = 2166136261, h2 = 5381;
    function text(s) { for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2, 33) ^ c; } }
    function value(v) {
      if (Array.isArray(v)) { text("["); for (const x of v) value(x); text("]"); }
      else if (v && typeof v === "object") { text("{"); for (const k of Object.keys(v).sort()) if (v[k] !== undefined) { text(k); text(":"); value(v[k]); text(","); } text("}"); }
      else if (typeof v === "number") text(Number.isFinite(v) ? String(round6(v)) : "nan");
      else text(String(v));
    }
    return {text, value, hex: () => (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0")};
  }
  function meanders(board) { return Array.isArray(board?.lengthTuning?.meanders) ? board.lengthTuning.meanders : []; }
  function meanderById(board, id) { return meanders(board).find(m => m.id === id) || null; }
  function meanderMatchesItem(def, item) {
    if (!def || !item) return false;
    const s = def.source || {};
    return s.trackId === item.id || s.partnerTrackId === item.id ||
      (Array.isArray(s.itemIds) && s.itemIds.includes(item.id)) ||
      (typeof item.groupId === "string" && item.groupId === "meander:" + def.id);
  }
  function matchedMeandersForItem(board, item) {
    if (!item) return [];
    if (typeof item.groupId === "string" && item.groupId.startsWith("meander:")) {
      const m = meanderById(board, item.groupId.slice(8));
      if (m) return [m];
    }
    return meanders(board).filter(d => meanderMatchesItem(d, item));
  }
  function closestMeander(items, defs, at) {
    let best = null, bd = Infinity;
    for (const item of items) for (const d of defs) {
      const d2 = hitMeanderOnTrack(item, d, at, true);
      if (typeof d2 === "number" && d2 < bd) { bd = d2; best = d.id; }
    }
    return best;
  }
  function meanderOfItem(board, item, at, hitOnly = false) {
    if (!item) return null;
    const list = matchedMeandersForItem(board, item);
    if (!list.length) return null;
    if (at && (hitOnly || list.length > 1)) {
      const hit = closestMeander([item], list, at);
      if (hit || hitOnly) return hit;
    }
    return list[0].id;
  }
  const cleanupMeanders = (board, removedIds) => globalThis.Waffle?.pruneOrphanMeanders?.(board, removedIds) ?? 0;
  function currentMeanders(board, trackers) {
    const out = [];
    for (const m of meanders(board)) {
      if (trackers?.meanderRemove?.has(m.id)) continue;
      out.push(trackers?.meanderSet?.get(m.id) || m);
    }
    return out;
  }
  function meandersOfTrack(board, trackId, trackers) {
    return currentMeanders(board, trackers).filter(d => d.source?.trackId === trackId || d.source?.partnerTrackId === trackId || d.source?.itemIds?.includes(trackId));
  }
  // (A caller that holds the selected items gives them, and the board's list is not read.)
  function meandersOfSelection(board, ids, items) {
    const list = ids instanceof Set ? ids : new Set(Array.isArray(ids) ? ids : []);
    if (!list.size) return [];
    let common = null;
    for (const item of items || board?.items || []) {
      if (!items && !list.has(item.id)) continue;
      const ms = matchedMeandersForItem(board, item).map(d => d.id);
      if (!ms.length) return [];
      if (common === null) common = ms;
      else {
        const s = new Set(ms);
        common = common.filter(id => s.has(id));
        if (!common.length) return [];
      }
    }
    return common || [];
  }
  function meanderOfSelection(board, ids, at = null, hitOnly = false, items = null) {
    if (Array.isArray(at) && (at.length !== 2 || typeof at[0] !== "number" || typeof at[1] !== "number")) {
      items = at; at = null;
    }
    const common = meandersOfSelection(board, ids, items);
    if (!common.length) return null;
    if (!at || (common.length === 1 && !hitOnly)) return common[0];
    const list = ids instanceof Set ? ids : new Set(Array.isArray(ids) ? ids : []);
    const selItems = items || (board?.items || []).filter(i => list.has(i.id));
    const defs = common.map(id => meanderById(board, id)).filter(Boolean);
    return closestMeander(selItems, defs, at) || (hitOnly ? null : common[0]);
  }
  function meanderItems(board, def) {
    const byId = new Map((board?.items || []).map(i => [i.id, i]));
    const s = def?.source || {}, out = [], seen = new Set();
    const push = id => { const it = id ? byId.get(id) : null; if (it && !seen.has(it.id)) { seen.add(it.id); out.push(it); } };
    if (Array.isArray(s.itemIds)) for (const id of s.itemIds) push(id);
    push(s.trackId); push(s.partnerTrackId);
    if (!out.length && s.unionId) for (const it of board?.items || []) if (it.unionId === s.unionId) push(it.id);
    return out;
  }
  function meanderItemHash(board, def) {
    const itemHashes = meanderItems(board, def).map(it => {
      const h = hasher();
      h.value([it.kind, it.net || "", it.layer || "", it.width ?? null, it.points || null, it.arc || null]);
      return h.hex();
    }).sort();
    const h = hasher();
    h.value(itemHashes);
    return h.hex();
  }
  function meanderSignature(board, defs, def) {
    const h = hasher(), s = def.source || {};
    const normSource = {origin: s.origin || "waffle", trackId: s.trackId || null, a: s.a || null, b: s.b || null,
      window: s.window || null, partnerTrackId: s.partnerTrackId || null, pa: s.pa || null, pb: s.pb || null,
      itemIds: s.itemIds || null, unionId: s.unionId || null};
    h.value([def.kind, def.net, def.partner || null, def.layer, def.width ?? null, normSource, def.params || {}]);
    const own = new Set();
    for (const it of meanderItems(board, def).sort((a, b) => String(a.id) < String(b.id) ? -1 : 1)) {
      own.add(it.id);
      h.value([it.id, it.kind, it.net || "", it.layer || "", it.width ?? null, it.points || null, it.arc || null]);
    }
    const nets = new Set([def.net, def.partner].filter(Boolean));
    for (const it of (board?.items || []).filter(i => !own.has(i.id) && (i.kind === "track" || i.kind === "via") && nets.has(i.net))
      .sort((a, b) => String(a.id) < String(b.id) ? -1 : 1)) {
      h.value([it.id, it.kind, it.net, it.layer, it.width ?? null, it.points || [it.x, it.y]]);
    }
    return h.hex();
  }
  function meanderStatus(board, defs, o = {}) {
    const only = o.ids ? new Set(o.ids) : null;
    const list = only ? meanders(board).filter(d => only.has(d.id)) : meanders(board);
    return list.map(def => {
      let stale = false;
      if (def.sig != null) {
        stale = meanderSignature(board, defs, def) !== def.sig;
      } else {
        const items = meanderItems(board, def);
        const ids = def.source?.itemIds || [];
        const isAltium = def.source?.origin === "altium";
        if ((ids.length && items.length !== ids.length) || (!isAltium && !items.length)) stale = true;
        else if (def.source?.itemHash != null && meanderItemHash(board, def) !== def.source.itemHash) stale = true;
        else if (!isAltium && def.params?.target != null && def.net) {
          const r = netLength(board, defs, def.net, o);
          if (!r.unrouted && Math.abs(r.length - def.params.target) > (def.params.tolerance ?? 0.05) + 1e-4) stale = true;
        }
      }
      return {id: def.id, kind: def.kind || "single", name: def.name || (def.net ? def.net + " meander" : "Meander"),
        net: def.net || "", partner: def.partner || null, layer: def.layer || "", style: def.params?.style || "accordion",
        added: def.added ?? 0, excursions: def.excursions ?? null, origin: def.source?.origin || "waffle", stale};
    });
  }
  const ptNear = (p, q, tol = 1e-4) => Array.isArray(p) && Array.isArray(q) && Math.hypot(p[0] - q[0], p[1] - q[1]) <= tol;
  function findBaselineSpan(pts, a, b) {
    if (!Array.isArray(pts) || pts.length < 2 || !a || !b) return null;
    const ai = [], bi = [];
    for (let i = 0; i < pts.length; i++) {
      if (ptNear(pts[i], a)) ai.push(i);
      if (ptNear(pts[i], b)) bi.push(i);
    }
    let best = null;
    for (const i of ai) for (const j of bi) {
      if (i === j) continue;
      const span = Math.abs(j - i);
      if (!best || span < best.span) best = {lo: Math.min(i, j), hi: Math.max(i, j), reversed: i > j, span};
    }
    return best;
  }
  function hitMeanderOnTrack(track, def, at, returnDist2 = false) {
    if (!track || !def || !at) return returnDist2 ? null : false;
    if (def.source?.itemIds?.includes(track.id) && def.source.origin === "altium") return returnDist2 ? 0 : true;
    const s = def.source || {};
    const isPartner = track.id === s.partnerTrackId && s.pa && s.pb;
    const a = isPartner ? s.pa : s.a, b = isPartner ? s.pb : s.b;
    const span = findBaselineSpan(track.points, a, b);
    if (!span || span.hi <= span.lo) return returnDist2 ? null : false;
    const tol = Math.max((track.width || 0.15) * 2, 0.25), tol2 = tol * tol;
    if (Array.isArray(s.window) && s.window.length === 2 && s.a && s.b) {
      const bf = frame(s.a, s.b);
      if (bf.L > 1e-6) {
        const proj = (at[0] - s.a[0]) * bf.ux + (at[1] - s.a[1]) * bf.uy;
        const w0 = Math.min(+s.window[0] || 0, +s.window[1] || bf.L);
        const w1 = Math.max(+s.window[0] || 0, +s.window[1] || bf.L);
        if (proj < w0 - tol || proj > w1 + tol) return returnDist2 ? null : false;
      }
    }
    let best = Infinity;
    for (let i = span.lo; i < span.hi; i++) {
      const d2 = segPoint2(at[0], at[1], track.points[i][0], track.points[i][1], track.points[i + 1][0], track.points[i + 1][1]);
      if (d2 <= tol2) {
        if (!returnDist2) return true;
        if (d2 < best) best = d2;
      }
    }
    return returnDist2 ? (best < Infinity ? best : null) : false;
  }
  const PARAM_KEYS = ["style", "sides", "amplitude", "maxAmplitude", "minAmplitude", "gap", "pitch", "miter", "rounding",
    "corner", "side", "reverse", "align", "target", "targetDelay", "tolerance", "extra", "maxUncoupled", "bumpWidth", "slant", "lead"];
  function cleanMeanderParams(raw) {
    const out = {};
    for (const k of PARAM_KEYS) if (raw[k] !== undefined && raw[k] !== null) out[k] = raw[k];
    if (out.rounding != null) out.rounding = roundingOf(out.rounding);
    return out;
  }
  function mapWindowOnto(a, b, win, ta, tb) {
    if (!Array.isArray(win) || win.length !== 2 || !ta || !tb) return null;
    const L1 = Math.hypot(tb[0] - ta[0], tb[1] - ta[1]);
    if (!(L1 > 1e-6)) return null;
    if (!a || !b || (ptNear(a, ta) && ptNear(b, tb))) return clampWindow(win, L1, false);
    const f0 = frame(a, b), f1 = frame(ta, tb);
    if (!(f0.L > 1e-6)) return null;
    const p0 = f0.toWorld(win[0], 0), p1 = f0.toWorld(win[1], 0);
    const t0 = (p0[0] - ta[0]) * f1.ux + (p0[1] - ta[1]) * f1.uy;
    const t1 = (p1[0] - ta[0]) * f1.ux + (p1[1] - ta[1]) * f1.uy;
    return clampWindow([Math.min(t0, t1), Math.max(t0, t1)], L1, false);
  }
  function isMultiMeander(def) {
    const s = def?.source || {};
    return Array.isArray(s.itemIds) && s.itemIds.length > 0 && (!s.trackId || s.origin === "altium" ||
      (def.kind === "pair" && s.itemIds.length > 2) || (def.kind !== "pair" && s.itemIds.length > 1));
  }
  function stripTrackBaseline(shadow, tr, span, a, b, def, index, trackers) {
    const f = frame(a, b);
    if (!(f.L > 1e-6)) return null;
    const proj = p => (p[0] - a[0]) * f.ux + (p[1] - a[1]) * f.uy;
    const perp = p => (p[0] - a[0]) * f.vx + (p[1] - a[1]) * f.vy;
    const siblings = meandersOfTrack(shadow, tr.id, trackers).filter(m => m.id !== def.id);
    const overlaps = [];
    for (const sib of siblings) {
      if (isMultiMeander(sib)) continue;
      const ms = sib.source || {};
      const entries = [];
      if (ms.trackId === tr.id && ms.a && ms.b) entries.push({sib, sa: ms.a, sb: ms.b, isPartner: false});
      if (ms.partnerTrackId === tr.id && ms.pa && ms.pb) entries.push({sib, sa: ms.pa, sb: ms.pb, isPartner: true});
      for (const e of entries) {
        if (Math.abs(perp(e.sa)) > 1e-4 || Math.abs(perp(e.sb)) > 1e-4) continue;
        const sSpan = findBaselineSpan(tr.points, e.sa, e.sb);
        if (sSpan && Math.max(span.lo, sSpan.lo) < Math.min(span.hi, sSpan.hi)) overlaps.push(e);
      }
    }
    const pts = tr.points.map(p => [...p]);
    let k = span.lo, baseA = a, baseB = b, freeLo = 0, freeHi = f.L;
    if (!overlaps.length) {
      const pair = span.reversed ? [[...b], [...a]] : [[...a], [...b]];
      pts.splice(span.lo, span.hi - span.lo + 1, ...pair);
    } else {
      const rawSlice = pts.slice(span.lo, span.hi + 1);
      const slice = span.reversed ? rawSlice.reverse() : rawSlice;
      const onBase = p => Math.abs(perp(p)) <= 1e-4;
      const baseIdx = [];
      for (let i = 0; i < slice.length; i++) {
        if (onBase(slice[i]) && (i === 0 || i === slice.length - 1 || onBase(slice[i - 1]) || onBase(slice[i + 1]))) baseIdx.push(i);
      }
      const runs = [];
      for (let r = 0; r + 1 < baseIdx.length; r++) {
        const i0 = baseIdx[r], i1 = baseIdx[r + 1];
        if (i1 > i0 + 1) {
          const t0 = proj(slice[i0]), t1 = proj(slice[i1]);
          runs.push({i0, i1, t0: Math.min(t0, t1), t1: Math.max(t0, t1), mid: (t0 + t1) / 2});
        }
      }
      const rangeInfo = (mDef, mA, mB) => {
        const ms = mDef.source || {}, ta = proj(mA), tb = proj(mB);
        const spanRange = [Math.min(ta, tb), Math.max(ta, tb)];
        const mf = ms.a && ms.b ? frame(ms.a, ms.b) : null;
        if (mf && mf.L > 1e-6 && Array.isArray(ms.window) && ms.window.length === 2) {
          const w = clampWindow(ms.window, mf.L, true);
          const p0 = mf.toWorld(w[0], 0), p1 = mf.toWorld(w[1], 0);
          const t0 = proj(p0), t1 = proj(p1);
          return {spanRange, winRange: [Math.min(t0, t1), Math.max(t0, t1)], explicit: (w[1] - w[0]) < mf.L - 1e-3};
        }
        return {spanRange, winRange: spanRange, explicit: false};
      };
      const defInfo = rangeInfo(def, a, b);
      const sibInfos = overlaps.map(e => rangeInfo(e.sib, e.sa, e.sb));
      const inRange = (x, r, pad = 1e-4) => x >= r[0] - pad && x <= r[1] + pad;
      const belongsToDef = run => {
        if (defInfo.explicit && !inRange(run.mid, defInfo.winRange)) return false;
        const defBox = defInfo.explicit ? defInfo.winRange : defInfo.spanRange;
        const defW = defBox[1] - defBox[0];
        for (const si of sibInfos) {
          const sibBox = si.explicit ? si.winRange : si.spanRange;
          if (!inRange(run.mid, sibBox)) continue;
          if (!defInfo.explicit && sibBox[1] - sibBox[0] < defW - 1e-3) return false;
          if (defInfo.explicit && si.explicit && !inRange(run.mid, defInfo.winRange, -1e-4)) return false;
        }
        return true;
      };
      const keptRuns = runs.filter(r => !belongsToDef(r));
      const newSlice = [slice[0]];
      const keptSeg = [];
      for (const r of keptRuns) {
        const startIdx = ptNear(newSlice.at(-1), slice[r.i0], 1e-6) ? newSlice.length - 1 : newSlice.length;
        for (let i = r.i0; i <= r.i1; i++) {
          if (i === r.i0 && ptNear(newSlice.at(-1), slice[i], 1e-6)) continue;
          newSlice.push(slice[i]);
        }
        for (let j = startIdx; j + 1 < newSlice.length; j++) keptSeg.push(j);
      }
      if (!ptNear(newSlice.at(-1), slice.at(-1), 1e-6)) newSlice.push(slice.at(-1));
      const keptSet = new Set(keptSeg);
      let bestJ = -1, bestScore = -Infinity;
      const defMid = (defInfo.winRange[0] + defInfo.winRange[1]) / 2;
      for (let j = 0; j + 1 < newSlice.length; j++) {
        if (keptSet.has(j) || !onBase(newSlice[j]) || !onBase(newSlice[j + 1])) continue;
        const t0 = proj(newSlice[j]), t1 = proj(newSlice[j + 1]);
        const sLo = Math.min(t0, t1), sHi = Math.max(t0, t1), segMid = (sLo + sHi) / 2;
        const insideSib = sibInfos.some(si => inRange(segMid, si.explicit ? si.winRange : si.spanRange, -1e-4));
        const ov = Math.max(0, Math.min(sHi, defInfo.winRange[1]) - Math.max(sLo, defInfo.winRange[0]));
        const score = (insideSib ? -1e6 : 0) + (ov > 0 ? ov : (defMid >= sLo - 1e-4 && defMid <= sHi + 1e-4 ? 0 : -Math.min(Math.abs(defMid - sLo), Math.abs(defMid - sHi))));
        if (score > bestScore) { bestScore = score; bestJ = j; }
      }
      if (bestJ < 0) return null;
      const fLo = proj(newSlice[bestJ]), fHi = proj(newSlice[bestJ + 1]);
      freeLo = Math.min(fLo, fHi); freeHi = Math.max(fLo, fHi);
      const outSlice = span.reversed ? newSlice.slice().reverse() : newSlice;
      pts.splice(span.lo, span.hi - span.lo + 1, ...outSlice);
      k = span.reversed ? span.lo + outSlice.length - 2 - bestJ : span.lo + bestJ;
      let minT = 0, maxT = f.L, minPt = a, maxPt = b;
      for (const e of overlaps) {
        for (const q of [e.sa, e.sb]) {
          const t = proj(q);
          if (t < minT) { minT = t; minPt = q; }
          if (t > maxT) { maxT = t; maxPt = q; }
        }
      }
      baseA = minPt; baseB = maxPt;
      for (const e of overlaps) {
        const ms = e.sib.source || {};
        const stillThere = findBaselineSpan(pts, e.sa, e.sb);
        if (!stillThere) {
          const updated = JSON.parse(JSON.stringify(e.sib));
          if (!e.isPartner) {
            const nw = mapWindowOnto(ms.a, ms.b, ms.window, baseA, baseB);
            updated.source = {...ms, a: [round6(baseA[0]), round6(baseA[1])], b: [round6(baseB[0]), round6(baseB[1])], ...(nw ? {window: nw} : {})};
          } else {
            updated.source = {...ms, pa: [round6(baseA[0]), round6(baseA[1])], pb: [round6(baseB[0]), round6(baseB[1])]};
          }
          trackers?.meanderSet?.set(updated.id, updated);
        }
      }
    }
    tr.points = pts;
    index?.replace(tr.id, tr, pts);
    trackers?.modify?.set(tr.id, {id: tr.id, set: {points: pts}});
    for (const sib of siblings) {
      if (sib.sig != null && !trackers?.meanderSet?.has(sib.id)) {
        trackers?.meanderSet?.set(sib.id, JSON.parse(JSON.stringify(sib)));
      }
    }
    const segA = pts[k], segB = pts[k + 1];
    const orderedBase = span.reversed ? [baseB, baseA] : [baseA, baseB];
    return {k, segA: [...segA], segB: [...segB], baseA: [...orderedBase[0]], baseB: [...orderedBase[1]], freeLo, freeHi};
  }
  function stripMeanderOnShadow(shadow, def, byId, index, trackers) {
    const s = def.source || {};
    const multi = isMultiMeander(def);
    if (!multi && s.trackId && s.a && s.b) {
      const tr = byId.get(s.trackId);
      const span = tr ? findBaselineSpan(tr.points, s.a, s.b) : null;
      if (!tr || !span) return {ok: false, reason: "Meander baseline track segment could not be located."};
      let pTr = null, pSpan = null;
      if (def.kind === "pair" && s.partnerTrackId && s.pa && s.pb) {
        pTr = byId.get(s.partnerTrackId);
        pSpan = pTr ? findBaselineSpan(pTr.points, s.pa, s.pb) : null;
        if (!pTr || !pSpan) return {ok: false, reason: "Partner meander baseline segment could not be located."};
      }
      const res = stripTrackBaseline(shadow, tr, span, s.a, s.b, def, index, trackers);
      if (!res) return {ok: false, reason: "Meander baseline track segment could not be located."};
      let pRes = null;
      if (pTr && pSpan) {
        pRes = stripTrackBaseline(shadow, pTr, pSpan, s.pa, s.pb, def, index, trackers);
        if (!pRes) return {ok: false, reason: "Partner meander baseline segment could not be located."};
      }
      return {ok: true, track: tr, k: res.k, reversed: span.reversed, segA: res.segA, segB: res.segB,
        baseA: res.baseA, baseB: res.baseB, freeLo: res.freeLo, freeHi: res.freeHi,
        partnerTrack: pTr, pk: pRes?.k, pReversed: pSpan?.reversed, pSegA: pRes?.segA, pSegB: pRes?.segB, pBaseA: pRes?.baseA, pBaseB: pRes?.baseB, replaced: false};
    }
    if (!s.a || !s.b) return {ok: false, reason: "Meander baseline endpoints are missing."};
    if (def.kind === "pair" && (!s.pa || !s.pb)) return {ok: false, reason: "Partner meander baseline endpoints are missing."};
    const members = meanderItems(shadow, def);
    if (!members.length) return {ok: false, reason: "Meander copper items are missing."};
    const removeIds = new Set(members.map(i => i.id));
    for (const id of removeIds) {
      byId.delete(id);
      index?.replace(id, {id, kind: "track", net: "", layer: def.layer || "Top", points: []}, []);
      trackers?.remove.add(id);
      trackers?.modify.delete(id);
    }
    shadow.items = shadow.items.filter(i => !removeIds.has(i.id));
    const width = def.width || members.find(i => i.width > 0)?.width || 0.15;
    const tr = {id: newMeanderId(), kind: "track", net: def.net, layer: def.layer, width, points: [[...s.a], [...s.b]]};
    shadow.items.push(tr); byId.set(tr.id, tr);
    index?.replace(tr.id, tr, tr.points);
    trackers?.add.set(tr.id, tr);
    let pTr = null;
    if (def.kind === "pair") {
      const pWidth = members.find(i => i.net === def.partner && i.width > 0)?.width || width;
      pTr = {id: newMeanderId(), kind: "track", net: def.partner, layer: def.layer, width: pWidth, points: [[...s.pa], [...s.pb]]};
      shadow.items.push(pTr); byId.set(pTr.id, pTr);
      index?.replace(pTr.id, pTr, pTr.points);
      trackers?.add.set(pTr.id, pTr);
    }
    return {ok: true, track: tr, k: 0, reversed: false, partnerTrack: pTr, pk: 0, pReversed: false, replaced: true, removedIds: [...removeIds]};
  }
  /** @param {any} spec */
  function buildMeanderDef(spec) {
    const {id, kind, name, net, partner, layer, width, trackId, a, b, partnerTrackId, pa, pb, window, params, added, excursions} = spec;
    return {
      id: id || newMeanderId(),
      kind: kind || "single",
      name: name || (kind === "pair" && partner ? net + " / " + partner + " meander" : net + " meander"),
      net,
      ...(partner ? {partner} : {}),
      layer,
      ...(width != null ? {width: round6(width)} : {}),
      source: {
        origin: "waffle",
        trackId,
        a: [round6(a[0]), round6(a[1])],
        b: [round6(b[0]), round6(b[1])],
        ...(window ? {window: [round6(window[0]), round6(window[1])]} : {}),
        ...(partnerTrackId && pa && pb ? {partnerTrackId, pa: [round6(pa[0]), round6(pa[1])], pb: [round6(pb[0]), round6(pb[1])]} : {}),
      },
      params: cleanMeanderParams(params || {}),
      added: round6(added || 0),
      ...(excursions != null ? {excursions} : {}),
    };
  }
  function finalizeMeanderSigs(board, defs, list) {
    for (const d of list) d.sig = meanderSignature(board, defs, d);
    return list;
  }
  // Apply an edit plan to the board (call inside ctx.edit).
  // What applying a plan writes, for the edit that applies it: the items it names (those it
  // changes and removes; the ones it adds are at the end of the list) and the board's meander records.
  const planHint = (board, items) => [{doc: board, items, fields: ["lengthTuning"]}];
  const planIds = plan => [...(plan?.modify || []).map(m => m.id), ...(plan?.remove || [])];
  // Storing targets writes the board's length tuning record and no object.
  const targetsHint = board => [{doc: board, items: [], fields: ["lengthTuning"]}];
  // byId: the board's objects by id when the caller keeps them (the editor's journal index); without it
  // the list is read once. A few removals are taken out by their place.
  function applyPlan(board, plan, opt) {
    if (!plan) return;
    const out = Array.isArray(opt) ? opt : opt?.out;
    const byId = (!Array.isArray(opt) && opt?.byId) || new Map((board.items || []).map(i => [i.id, i]));
    for (const m of plan.modify || []) { const i = byId.get(m.id); if (i) Object.assign(i, JSON.parse(JSON.stringify(m.set))); }
    if (plan.remove?.length) {
      const objects = plan.remove.length <= 32 ? plan.remove.map(id => byId.get(id)) : null;
      if (objects?.every(Boolean) && new Set(objects).size === objects.length) for (const i of objects) { const at = board.items.indexOf(i); if (at >= 0) board.items.splice(at, 1); }
      else { const gone = new Set(plan.remove); board.items = board.items.filter(i => !gone.has(i.id)); }
    }
    for (const i of plan.add || []) {
      const copy = JSON.parse(JSON.stringify(i));
      board.items.push(copy);
      if (Array.isArray(out)) out.push(copy);
    }
    const mx = plan.meanders;
    if (mx && (mx.remove?.length || mx.set?.length)) {
      const drop = new Set(mx.remove || []);
      const list = meanders(board).filter(d => !drop.has(d.id));
      for (const d of mx.set || []) {
        const copy = JSON.parse(JSON.stringify(d));
        const idx = list.findIndex(x => x.id === copy.id);
        if (idx >= 0) list[idx] = copy; else list.push(copy);
      }
      if (list.length) storeFor(board).meanders = list;
      else if (store(board)) delete board.lengthTuning.meanders;
    }
    invalidate(board);
  }
  // Tune one net to `target` using its longest straight segments.
  function tuneNet(board, defs, net, opts = {}) {
    const t0 = now();
    const r = netLength(board, defs, net, opts), target = opts.target;
    const byDelay = Number.isFinite(opts.extraDelay), tol = byDelay ? opts.delayTolerance ?? .05 : opts.tolerance ?? .01;
    if (!byDelay && target == null) return {net, ok: false, reason: "No target"};
    const need = byDelay ? opts.extraDelay : target - r.length - (opts.currentOffset || 0);
    if (r.unrouted) return {net, ok: false, reason: "Net is not fully routed", need};
    if (need <= tol / 2) return {net, ok: need >= -tol, reason: need < 0 ? "Longer than target" : "", need, plan: {add: [], remove: [], modify: []}};
    const index = opts.index || obstacles(board, defs, {});
    const segs = candidateSegments(board, defs, net, opts).slice(0, opts.maxSegments || 8);
    const work = new Map(); // track id -> {track, points}
    const rate = byDelay ? opts.delayRates || delayRates(board, defs, opts) : null;
    const maxLength = byDelay ? lengthRule(board, net)?.max ?? Infinity : Infinity;
    let added = 0, progress = 0, last = null;
    const createdMeanders = [];
    // Segments of one track are tuned from the highest index down, so earlier indices stay valid.
    const chosen = [];
    for (const sg of segs) {
      if (sg.length < 3 * (opts.gap || 0.3)) continue;
      chosen.push(sg);
    }
    for (const sg of chosen) {
      if (need - progress <= tol / 2) break;
      const entry = work.get(sg.track.id) || {track: sg.track, points: sg.track.points.map(p => [...p]), offsets: [], live: sg.track.id};
      // Index shift from earlier replacements on lower segment indices of this track.
      let k = sg.k; for (const o of entry.offsets) if (o.k < sg.k) k += o.extra;
      const a = entry.points[k].slice(), b = entry.points[k + 1].slice(), trim = (opts.gap || 0.3) * 3;
      const skip = new Map([[entry.live, new Set([k])]]);
      const near = new Map([[entry.live, new Map([[k - 1, [a[0], a[1], trim]], [k + 1, [b[0], b[1], trim]]])]]);
      const layer = sg.track.layer;
      const check = index.checker({net, layer, clearance: clearanceRule(board, net, "", layer), gap: opts.gap ?? Math.max(2 * (sg.track.width || 0.15), 0.2),
        clearanceFor: other => clearanceRule(board, net, other, layer), skip, near, partner: opts.partner});
      const perMm = rate ? rate(net, layer, sg.track.width) : 1;
      const extra = Math.min((need - progress) / perMm, maxLength - r.length - added);
      if (extra <= 0) break;
      const pattern = {...opts, extra, tolerance: tol / perMm, target: undefined, clearanceFn: check, align: "center"};
      let res = tune({a, b, width: sg.track.width, length: 0}, pattern);
      if (!res.reached && opts.side == null) {
        const other = tune({a, b, width: sg.track.width, length: 0}, {...pattern, side: -1});
        if (other.added > res.added + 1e-6) res = other;
      }
      if (res.added <= 1e-6) continue;
      added += res.added; progress += res.added * perMm; last = res;
      const inner = res.points.slice(1, -1);
      entry.points.splice(k + 1, 0, ...inner);
      entry.offsets.push({k: sg.k, extra: inner.length});
      entry.live = index.replace(entry.live, sg.track, entry.points).id;
      work.set(sg.track.id, entry);
      createdMeanders.push(buildMeanderDef({
        kind: "single", net, layer, width: sg.track.width, trackId: sg.track.id, a, b,
        window: [0, Math.hypot(b[0] - a[0], b[1] - a[1])],
        params: {...opts, style: res.style, corner: res.corner, gap: res.gap, pitch: res.pitch, side: res.side,
          amplitude: opts.amplitude ?? res.amplitude, sides: opts.sides || 1, miter: opts.miter ?? 0.5,
          rounding: roundingOf(opts.rounding), align: "center", target: byDelay ? undefined : target, tolerance: tol},
        added: res.added, excursions: res.excursions
      }));
    }
    const modify = [...work.values()].map(e => ({id: e.track.id, set: {points: e.points}}));
    if (createdMeanders.length) {
      const modMap = new Map(modify.map(m => [m.id, m.set.points]));
      const sigBoard = {...board, items: (board.items || []).map(i => modMap.has(i.id) ? {...i, points: modMap.get(i.id)} : i)};
      finalizeMeanderSigs(sigBoard, defs, createdMeanders);
    }
    const reached = Math.abs(need - progress) <= Math.max(tol, 1e-5);
    return {net, ok: reached, need, added, length: r.length + added, target, plan: {add: [], remove: [], modify, meanders: {set: createdMeanders, remove: []}},
      reason: reached ? "" : added > 0 ? "Not enough clear space: " + (need - progress).toFixed(3) + (byDelay ? " ps" : " mm") + " short" : "No straight segment with room for a pattern",
      shortfall: Math.max(0, need - progress), ms: (now()) - t0, style: last?.style};
  }

  // Straight segments of `mine` that may change, running beside a segment of `theirs` on the same layer,
  // longest overlap first: {track, k, other, ok, len, side (+1: partner on the left), gap}.
  function coupledSegments(board, mine, theirs, layer, kept) {
    const items = board.items || [], out = [];
    const own = items.filter(i => i.kind === "track" && i.net === mine && (!layer || i.layer === layer) && i.points?.length > 1 && !keepsLocked(i, kept));
    const byLayer = new Map();
    for (const i of items) if (i.kind === "track" && i.net === theirs && i.points?.length > 1) { if (!byLayer.has(i.layer)) byLayer.set(i.layer, []); byLayer.get(i.layer).push(i); }
    for (const t of own) {
      const other = byLayer.get(t.layer); if (!other) continue;
      for (let j = 1; j < t.points.length; j++) {
        const a = t.points[j - 1], b = t.points[j], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 1e-6) continue;
        const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len;
        let best = null;
        for (const o of other) for (let m = 1; m < o.points.length; m++) {
          const q0 = o.points[m - 1], q1 = o.points[m], ql = Math.hypot(q1[0] - q0[0], q1[1] - q0[1]);
          if (ql < 1e-6 || Math.abs(ux * (q1[1] - q0[1]) - uy * (q1[0] - q0[0])) / ql > 0.05) continue;
          const dist = Math.abs((q0[0] - a[0]) * -uy + (q0[1] - a[1]) * ux), w = ((t.width || 0.15) + (o.width || 0.15)) / 2;
          if (dist > 4 * w + 1) continue;
          const p0 = (q0[0] - a[0]) * ux + (q0[1] - a[1]) * uy, p1 = (q1[0] - a[0]) * ux + (q1[1] - a[1]) * uy;
          const overlap = Math.min(len, Math.max(p0, p1)) - Math.max(0, Math.min(p0, p1));
          if (overlap > 0 && (!best || overlap > best.overlap + 1e-9 || Math.abs(overlap - best.overlap) <= 1e-9 && dist < best.dist))
            best = {o, m, overlap, dist, w, side: Math.sign((q0[0] - a[0]) * -uy + (q0[1] - a[1]) * ux) || 1};
        }
        if (!best) continue;
        const ns = {track: best.o, k: best.m - 1}, overlap = best.overlap, dist = best.dist, w = best.w, q0 = best.o.points[best.m - 1];
        out.push({track: t, k: j - 1, other: ns.track, ok: ns.k, len: overlap, side: Math.sign((q0[0] - a[0]) * -uy + (q0[1] - a[1]) * ux) || 1, gap: dist - w});
      }
    }
    return out.sort((x, y) => y.len - x.len);
  }
  function pairChecker(board, index, c, mine, theirs, gap, both) {
    const trim = (gap || 0.3) * 3, t = c.track, o = c.other;
    const skip = new Map([[t.id, new Set([c.k])]]), near = new Map([[t.id, new Map([[c.k - 1, [...t.points[c.k], trim]], [c.k + 1, [...t.points[c.k + 1], trim]]])]]);
    if (both) { skip.set(o.id, new Set([c.ok])); near.set(o.id, new Map([[c.ok - 1, [...o.points[c.ok], trim]], [c.ok + 1, [...o.points[c.ok + 1], trim]]])); }
    return index.checker({net: mine, partner: theirs, pairGap: Math.max(0, c.gap - 1e-6), layer: t.layer, clearance: clearanceRule(board, mine, "", t.layer),
      gap: gap ?? Math.max(2 * (t.width || 0.15), 0.2), skip, near, clearanceFor: other => clearanceRule(board, mine, other, t.layer)});
  }
  // Lengthen both nets of a pair together on their longest coupled run.
  function tunePairNets(board, defs, index, P, N, need, opts = {}) {
    for (const c of coupledSegments(board, P, N, undefined, opts.kept)) {
      if (keepsLocked(c.other, opts.kept)) continue;
      if (c.len < 4 * ((c.track.width || 0.15) * 2 + c.gap + (opts.gap || 0.3))) continue;
      const check = pairChecker(board, index, c, P, N, opts.gap, true);
      const extra = typeof need === "function" ? need(c.track, c.other) : need;
      if (!(extra > 0)) continue;
      const a = c.track.points[c.k].slice(), b = c.track.points[c.k + 1].slice();
      const pa = c.other.points[c.ok].slice(), pb = c.other.points[c.ok + 1].slice();
      const r = tunePair(segmentOf(c.track, c.k), segmentOf(c.other, c.ok), {...opts, extra, target: undefined, clearanceFn: check, align: "center"});
      if (!r.ok || (r.addedP + r.addedN) / 2 <= 1e-6) continue;
      const meander = buildMeanderDef({
        kind: "pair", net: P, partner: N, layer: c.track.layer, width: c.track.width,
        trackId: c.track.id, a, b, partnerTrackId: c.other.id, pa, pb,
        params: {...opts, style: opts.style || "mitered", gap: opts.gap, sides: opts.sides || 1,
          miter: opts.miter ?? 0.5, rounding: roundingOf(opts.rounding), amplitude: opts.amplitude ?? r.amplitude, side: opts.side ?? r.side, align: "center"},
        added: (r.addedP + r.addedN) / 2, excursions: r.excursions
      });
      return {r, modify: [trackPlan(c.track, c.k, r.p), trackPlan(c.other, c.ok, r.n)], tracks: [c.track, c.other], addedP: r.addedP, addedN: r.addedN, meander};
    }
    return null;
  }
  // Intra-pair skew: bumps on the shorter net, away from its partner.
  function skewNets(board, defs, index, shortNet, longNet, need, opts = {}) {
    for (const c of coupledSegments(board, shortNet, longNet, undefined, opts.kept)) {
      const check = pairChecker(board, index, c, shortNet, longNet, opts.gap, false);
      const extra = typeof need === "function" ? need(c.track) : need;
      const a = c.track.points[c.k].slice(), b = c.track.points[c.k + 1].slice();
      const r = tuneSkew(segmentOf(c.track, c.k), c.side, {...opts, extra, pairGap: c.gap, clearanceFn: check});
      if (r.added > 1e-6) {
        const meander = buildMeanderDef({
          kind: "skew", net: shortNet, partner: longNet, layer: c.track.layer, width: c.track.width,
          trackId: c.track.id, a, b,
          params: {...opts, style: "sawtooth", corner: opts.corner || "mitered", rounding: roundingOf(opts.rounding),
            amplitude: opts.amplitude ?? r.amplitude, gap: opts.gap, side: -c.side, align: "center"},
          added: r.added, excursions: r.excursions
        });
        return {r, modify: [trackPlan(c.track, c.k, r.points)], tracks: [c.track], added: r.added, meander};
      }
    }
    return null;
  }

  // ------------------------------------------------------------------ phase matching
  // Tracks of one net on one layer chained end to end: {pts, segs:[{track, k, rev}]}.
  function chainsOf(board, net, layer) {
    const tr = (board.items || []).filter(i => i.kind === "track" && i.net === net && i.layer === layer && i.points?.length > 1);
    const key = p => Math.round(p[0] * 1e4) + "," + Math.round(p[1] * 1e4), at = new Map();
    for (const t of tr) for (const e of [0, 1]) { const k = key(e ? t.points[t.points.length - 1] : t.points[0]); (at.get(k) || at.set(k, []).get(k)).push(t); }
    const deg = p => (at.get(key(p)) || []).length;
    const used = new Set(), out = [];
    const order = [...tr].sort((a, b) => Number(deg(a.points[0]) === 2 && deg(a.points.at(-1)) === 2) -
      Number(deg(b.points[0]) === 2 && deg(b.points.at(-1)) === 2));
    for (const seed of order) {
      if (used.has(seed)) continue;
      used.add(seed);
      const rev0 = deg(seed.points[0]) === 2 && deg(seed.points.at(-1)) !== 2;
      let pts = rev0 ? seed.points.slice().reverse() : seed.points.slice();
      const segs = [];
      for (let k = 0; k < seed.points.length - 1; k++) segs.push(rev0 ? {track: seed, k: seed.points.length - 2 - k, rev: true} : {track: seed, k, rev: false});
      for (;;) {
        const end = pts[pts.length - 1], list = at.get(key(end)) || [];
        if (list.length !== 2) break;
        const next = list.find(t => !used.has(t)); if (!next) break;
        used.add(next);
        const rev = key(next.points[0]) !== key(end), q = rev ? next.points.slice().reverse() : next.points;
        for (let k = 0; k < next.points.length - 1; k++) segs.push(rev ? {track: next, k: next.points.length - 2 - k, rev: true} : {track: next, k, rev: false});
        pts = pts.concat(q.slice(1));
      }
      out.push({pts, segs});
    }
    return out;
  }
  // Phase sites of a coupled run: at the end of each coupled P segment, the arc position
  // on P and on N of the same cross-section. skew = sP - sN (positive: P leads).
  function phaseSites(pc, nc, maxSep) {
    const cumP = [0], cumN = [0];
    for (let i = 1; i < pc.pts.length; i++) cumP.push(cumP[i - 1] + Math.hypot(pc.pts[i][0] - pc.pts[i - 1][0], pc.pts[i][1] - pc.pts[i - 1][1]));
    for (let i = 1; i < nc.pts.length; i++) cumN.push(cumN[i - 1] + Math.hypot(nc.pts[i][0] - nc.pts[i - 1][0], nc.pts[i][1] - nc.pts[i - 1][1]));
    const out = [];
    let mFrom = 0;
    for (let j = 1; j < pc.pts.length; j++) {
      const a = pc.pts[j - 1], b = pc.pts[j], L = cumP[j] - cumP[j - 1];
      if (L < 1e-6) continue;
      const ux = (b[0] - a[0]) / L, uy = (b[1] - a[1]) / L;
      let best = null;
      for (let m = Math.max(1, mFrom); m < nc.pts.length; m++) {
        const q0 = nc.pts[m - 1], q1 = nc.pts[m], ql = cumN[m] - cumN[m - 1];
        if (ql < 1e-6 || Math.abs(ux * (q1[1] - q0[1]) - uy * (q1[0] - q0[0])) / ql > 0.02 || ux * (q1[0] - q0[0]) + uy * (q1[1] - q0[1]) <= 0) continue;
        const lat = (q0[0] - a[0]) * -uy + (q0[1] - a[1]) * ux; if (Math.abs(lat) > maxSep) continue;
        const p0 = (q0[0] - a[0]) * ux + (q0[1] - a[1]) * uy, p1 = (q1[0] - a[0]) * ux + (q1[1] - a[1]) * uy;
        const lo = Math.max(0, p0), hi = Math.min(L, p1);
        if (hi - lo < Math.min(0.3 * L, 0.3 * ql, 0.2)) continue;
        if (!best || Math.abs(lat) < Math.abs(best.lat) - 1e-9) best = {m: m - 1, lat, hi, p0};
      }
      if (!best) continue;
      mFrom = best.m + 1;
      const x = Math.max(0, best.hi - 1e-4), sP = cumP[j - 1] + x, sN = cumN[best.m] + (x - best.p0);
      out.push({j: j - 1, m: best.m, sP, sN, skew: sP - sN, at: [a[0] + ux * x, a[1] + uy * x], side: best.lat >= 0 ? 1 : -1, sep: Math.abs(best.lat)});
    }
    return out;
  }
  // Nearest point of a polyline to q: {p, s (arc length), i (segment), t}.
  function nearestOn(pts, q) {
    let best = null, s = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy, L = Math.sqrt(l2);
      const t = l2 ? Math.max(0, Math.min(1, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / l2)) : 0, x = a[0] + dx * t, y = a[1] + dy * t, d = Math.hypot(x - q[0], y - q[1]);
      if (!best || d < best.d - 1e-12) best = {p: [x, y], s: s + t * L, i: i - 1, t, d};
      s += L;
    }
    return best || {p: q, s: 0, i: 0, t: 0, d: 0};
  }
  // Static phase matching: walks a pair's coupled run and, wherever the running skew
  // leaves the tolerance, adds skew bumps on the lagging trace within `distance` of the
  // bend that caused it. Mutates the tracks of `board` (a shadow) and the obstacle index.
  function phaseNets(board, defs, index, P, N, o = {}) {
    const tol = o.tolerance ?? 0.025, distance = o.distance ?? 5, maxIter = o.maxIter ?? 48, upTo = o.upTo ?? Infinity;
    const touched = new Map(), report = {sites: 0, bumps: 0, leads: 0, unfixed: 0, maxError: 0, addedP: 0, addedN: 0, uncoupled: 0, markers: []};
    let uncoupledUsed = o.uncoupledUsed || 0;
    const layers = new Set((board.items || []).filter(i => i.kind === "track" && i.net === P).map(i => i.layer));
    for (const layer of layers) {
      const runOf = () => {
        const pcs = chainsOf(board, P, layer), ncs = chainsOf(board, N, layer);
        let best = null;
        for (const pc of pcs) for (let nc of ncs) {
          if (Math.hypot(nc.pts[0][0] - pc.pts[0][0], nc.pts[0][1] - pc.pts[0][1]) > Math.hypot(nc.pts.at(-1)[0] - pc.pts[0][0], nc.pts.at(-1)[1] - pc.pts[0][1]))
            nc = {pts: nc.pts.slice().reverse(), segs: nc.segs.slice().reverse().map(s => ({...s, rev: !s.rev}))};
          const w = (pc.segs[0]?.track.width || 0.15);
          const sites = phaseSites(pc, nc, o.maxSep ?? Math.max(1, 6 * w));
          if (!best || sites.length > best.sites.length) best = {pc, nc, sites};
        }
        return best;
      };
      // Sites are fixed on the original geometry (just before each bend, with the bend that
      // feeds them as the source) and re-measured on the current copper after every bump.
      const run0 = runOf();
      if (!run0 || !run0.sites.length) continue;
      const sites = run0.sites.map(st => ({atP: st.at, atN: nearestOn(run0.nc.pts, st.at).p, srcP: run0.pc.pts[st.j], srcN: run0.nc.pts[st.m], sP0: st.sP - Math.hypot(st.at[0] - run0.pc.pts[st.j][0], st.at[1] - run0.pc.pts[st.j][1]), sep: st.sep,
        u: (() => { const a = run0.pc.pts[st.j], b = run0.pc.pts[st.j + 1], l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return [(b[0] - a[0]) / l, (b[1] - a[1]) / l]; })()}));
      const measure = run => sites.map(st => ({...st, error: nearestOn(run.pc.pts, st.atP).s - nearestOn(run.nc.pts, st.atN).s}));
      let iter = 0;
      for (const site of sites) {
        if (site.sP0 > upTo + 1e-9) break;
        for (let tries = 0; tries < 2 && iter < maxIter; tries++, iter++) {
          const run = runOf(); if (!run) break;
          const err = nearestOn(run.pc.pts, site.atP).s - nearestOn(run.nc.pts, site.atN).s;
          if (Math.abs(err) <= tol) break;
          const lagP = err < 0, lagNet = lagP ? P : N, lead = lagP ? N : P;
          if (o.only && o.only !== lagNet) { report.leads++; break; }
          const chain = lagP ? run.pc : run.nc, other = lagP ? run.nc : run.pc, src = lagP ? site.srcP : site.srcN;
          const probe = [src[0] + site.u[0] * 1e-3, src[1] + site.u[1] * 1e-3], hit = nearestOn(chain.pts, probe), hitO = nearestOn(other.pts, probe);
          const mine = chain.segs[hit.i], theirs = other.segs[hitO.i];
          if (!mine || !theirs || keepsLocked(mine.track, o.kept)) { report.unfixed++; break; }
          const t = mine.track, k = mine.k, seg = segmentOf(t, k), L = Math.hypot(seg.b[0] - seg.a[0], seg.b[1] - seg.a[1]);
          // Local position of the source along the track segment, and a window after it.
          const along = mine.rev ? L - hit.t * L : hit.t * L, D = Math.min(distance, mine.rev ? along : L - along);
          const win = mine.rev ? [along - D, along] : [along, along + D];
          const ux = (seg.b[0] - seg.a[0]) / L, uy = (seg.b[1] - seg.a[1]) / L, q = theirs.track.points[theirs.k];
          const partnerSide = Math.sign((q[0] - seg.a[0]) * -uy + (q[1] - seg.a[1]) * ux) || 1;
          const pairGap = Math.max(0, site.sep - ((t.width || 0.15) + (theirs.track.width || 0.15)) / 2);
          const check = pairChecker(board, index, {track: t, k, other: theirs.track, ok: theirs.k, gap: pairGap}, lagNet, lead, o.gap, false);
          const r = tuneSkew(seg, partnerSide, {extra: Math.abs(err), pairGap, maxUncoupled: o.maxUncoupled, uncoupledUsed, clearanceFn: check, window: win, tolerance: Math.min(tol / 4, 0.01), rounding: o.rounding, corner: o.corner});
          if (!(r.added > 1e-6)) { report.unfixed++; break; }
          const pts = trackPlan(t, k, r.points).set.points;
          index.replace(t.id, t, pts); t.points = pts; touched.set(t.id, t);
          uncoupledUsed += r.uncoupled || 0; report.uncoupled += r.uncoupled || 0; report.bumps++;
          if (lagP) report.addedP += r.added; else report.addedN += r.added;
          report.markers.push({at: src, error: err, net: lagNet, added: r.added});
        }
      }
      const run = runOf();
      if (run) {
        const m = measure(run);
        report.sites += m.length;
        for (const st of m) if (st.sP0 <= upTo + 1e-9) report.maxError = Math.max(report.maxError, Math.abs(st.error));
        report.profile = m.map(st => ({at: st.atP, s: st.sP0, error: st.error}));
      }
    }
    report.modify = [...touched.values()].map(t => ({id: t.id, set: {points: t.points.map(p => [...p])}}));
    report.ok = report.maxError <= tol + 1e-9;
    return report;
  }
  // Interactive dynamic phase tuning: tunes the clicked net of a pair (bumps on that net
  // only) so the pair stays phase-aligned from its start up to the cursor.
  function phaseSession(board, defs, o = {}) {
    const track0 = o.trackId ? trackById(board, o.trackId) : null, net = track0?.net || o.net;
    if (!net) throw Error("Choose a routed track of a differential pair.");
    const pp = pairPartner(board, net);
    if (!pp) throw Error("This net is not part of a differential pair.");
    const partner = pp.partner, layer = track0?.layer || o.layer || "Top";
    const pairTracks = (board.items || []).filter(i => i.kind === "track" && (i.net === net || i.net === partner) && i.points?.length > 1);
    if (!pairTracks.some(t => t.net === partner && t.layer === layer)) throw Error("The partner net has no track on " + layer + ".");
    const rules = targetFor(board, defs, net, o);
    { const T = globalThis.WaffleTiming, tr = (board.items || []).find(i => i.id === o.trackId); // phase tolerance in ps
      if (T && o.toleranceDelay != null && o.tolerance == null) o = {...o, tolerance: o.toleranceDelay / T.model(board, defs).factor(tr?.layer || "Top", tr?.width)}; }
    let tolerance = o.tolerance ?? Math.min(rules.pairTolerance ?? 0.05, 0.05), distance = o.distance ?? 5;
    const params = {rounding: roundingOf(o.rounding), corner: o.corner};
    let box = [Infinity, Infinity, -Infinity, -Infinity];
    for (const t of pairTracks) for (const p of t.points) { box[0] = Math.min(box[0], p[0]); box[1] = Math.min(box[1], p[1]); box[2] = Math.max(box[2], p[0]); box[3] = Math.max(box[3], p[1]); }
    box = [box[0] - 6, box[1] - 6, box[2] + 6, box[3] + 6];
    const index = obstacles(board, defs, {box,project:o.project});
    const orig = new Map(pairTracks.map(t => [t.id, t.points.map(p => [...p])]));
    const pr = pairRule(board, pp.name, layer);
    let last = null, cursor = o.at || track0?.points[0] || [0, 0];
    const shadowOf = () => ({...board, items: pairTracks.map(t => ({...t,points:orig.get(t.id)}))});
    const chain = chainsOf(shadowOf(),net,layer).sort((a,b)=>b.pts.length-a.pts.length)[0];
    function compute(p) {
      const shadow = shadowOf();
      // Arc position of the cursor along the tuned net's chain.
      let upTo = 0;
      if (chain) {
        let bd = Infinity, s = 0;
        for (let i = 1; i < chain.pts.length; i++) {
          const a = chain.pts[i - 1], b = chain.pts[i], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
          const d = segPoint2(p[0], p[1], a[0], a[1], b[0], b[1]);
          if (d < bd) { bd = d; const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / (L * L))) : 0; upTo = s + t * L; }
          s += L;
        }
      }
      const [P, N] = net < partner ? [net, partner] : [partner, net];
      const ph = phaseNets(shadow, defs, index, P, N, {tolerance, distance, upTo, only: net, maxUncoupled: pr?.maxUncoupled, rounding: params.rounding, corner: params.corner});
      // Restore the shared index to the original geometry.
      for (const m of ph.modify) { const t = pairTracks.find(x => x.id === m.id); if (t) index.replace(t.id, t, orig.get(t.id)); }
      const preview = ph.modify.map(m => { const t = pairTracks.find(x => x.id === m.id); return {id: m.id, points: m.set.points, width: t.width, layer: t.layer, net: t.net}; });
      // Phase error at the cursor: the last site at or before it.
      const prof = ph.profile || [], here = [...prof].reverse().find(s => s.s <= upTo + 1e-9) || prof[0];
      const err = here ? (here.error * (net === P ? 1 : -1)) : 0, maxE = ph.maxError;
      const status = Math.abs(err) <= tolerance && maxE <= tolerance + 1e-9 ? "within" : err < 0 ? "short" : "long";
      const hi = Math.max(3 * tolerance, maxE, Math.abs(err)) * 1.1;
      const gauge = {kind: "phase", at: [...p], length: err, target: 0, tolerance, min: -tolerance, max: tolerance, ratio: 1, status,
        fraction: Math.max(0, Math.min(1, (err + hi) / (2 * hi))), windowFrom: (hi - tolerance) / (2 * hi), windowTo: (hi + tolerance) / (2 * hi),
        text: "Phase " + (err >= 0 ? "+" : "") + err.toFixed(3) + " mm · max " + maxE.toFixed(3) + " (±" + tolerance.toFixed(3) + ")" + (ph.bumps ? " · " + ph.bumps + " bump" + (ph.bumps > 1 ? "s" : "") : "") + (ph.leads ? " · " + ph.leads + " on " + partner : ""),
        delta: err, style: "Phase", amplitude: null, gap: null, miter: null, rounding: params.rounding, maxError: maxE, bumps: ph.bumps, leads: ph.leads};
      const plan = {add: [], remove: [], modify: ph.modify};
      last = {preview, length: err, target: 0, tolerance, progressRatio: 1, gauge, plan, result: ph, window: [], mode: "phase",
        sites: prof.map(s => ({at: s.at, error: s.error * (net === P ? 1 : -1), ok: Math.abs(s.error) <= tolerance + 1e-9, done: s.s <= upTo + 1e-9}))};
      return last;
    }
    const session = {
      net, mode: "phase", partner, track: track0?.id || null, target: 0, tolerance,
      move(p) { if(last && p[0]===cursor[0] && p[1]===cursor[1])return last; cursor = p.slice(); return compute(cursor); },
      set(next) { if (Number.isFinite(next.tolerance) && next.tolerance > 0) tolerance = next.tolerance; if (Number.isFinite(next.distance) && next.distance > 0) distance = next.distance; if ("rounding" in next) params.rounding = roundingOf(next.rounding); return compute(cursor); },
      key(k) {
        if (k === "1" || k === "2") distance = Math.max(0.5, distance + (k === "2" ? 0.5 : -0.5));
        else if (k === "3" || k === "4") tolerance = Math.max(0.001, +(tolerance * (k === "4" ? 1.25 : 0.8)).toFixed(4));
        else if (k === "[" || k === "]") params.rounding = roundingOf(params.rounding + (k === "]" ? 5 : -5));
        else if (k === "Tab") return {properties: session.properties()};
        else return null;
        return compute(cursor);
      },
      properties() { return {style: "sawtooth", phase: true, distance, tolerance, target: 0, rounding: params.rounding, styles: [{value: "sawtooth", label: "Sawtooth (phase)"}], roundings: ROUNDINGS.map(v => ({value: String(v), label: v + " %"}))}; },
      overlay() { return last ? {preview: last.preview, gauge: last.gauge, window: last.window, sites: last.sites} : null; },
      commit() { if (!last) compute(cursor); invalidate(board, [net, partner]); return last.plan; },
      cancel() { last = null; }
    };
    compute(cursor);
    return session;
  }

  // ------------------------------------------------------------------ interactive session
  // Name pairs of a board (rules.js detectDiffPairs), net -> pair; once per items list and length.
  const namePairCache = new WeakMap();
  function namePairs(board) {
    const hit = namePairCache.get(board);
    if (hit && hit.items === board.items && hit.n === (board.items || []).length) return hit.map;
    const nets = new Set(); for (const i of board.items || []) { if (i.net) nets.add(i.net); for (const n of Object.values(i.pinNets || {})) if (n) nets.add(n); }
    const map = new Map(); for (const p of globalThis.WaffleRules.detectDiffPairs([...nets])) { map.set(p.positive, p); map.set(p.negative, p); }
    namePairCache.set(board, {items: board.items, n: (board.items || []).length, map});
    return map;
  }
  function pairPartner(board, net) {
    for (const p of diffPairList(board)) {
      if (p.positive === net) return {name: p.name, partner: p.negative};
      if (p.negative === net) return {name: p.name, partner: p.positive};
    }
    // Name partner: the one recogniser (rules.js detectDiffPairs, net-intent.js) when loaded.
    const R = globalThis.WaffleRules;
    if (R?.detectDiffPairs && globalThis.WaffleNetIntent) {
      const p = namePairs(board).get(net);
      return p ? {name: p.name, partner: p.positive === net ? p.negative : p.positive} : null;
    }
    const m = /^(.*?)(_DP|_DN|_P|_N|\+|-|P|N)$/.exec(net || "");
    if (m) {
      const swap = {_DP: "_DN", _DN: "_DP", _P: "_N", _N: "_P", "+": "-", "-": "+", P: "N", N: "P"}[m[2]];
      if ((board.items || []).some(i => i.net === m[1] + swap)) return {name: m[1], partner: m[1] + swap};
    }
    return null;
  }
  function begin(board, defs, o = {}) {
    if (o.phase) return phaseSession(board, defs, o);
    const mode = o.pair ? (o.skew ? "skew" : "pair") : "single";
    let editing = o.meanderId ? meanderById(board, o.meanderId) : null;
    if (!editing && o.trackId && o.at && o.retune !== false) {
      const hitTr = trackById(board, o.trackId);
      if (hitTr) editing = meandersOfTrack(board, hitTr.id).find(m => m.kind === mode && hitMeanderOnTrack(hitTr, m, o.at)) || null;
    }
    let stripped = null;
    const stripTrackers = {add: new Map(), remove: new Set(), modify: new Map(), meanderSet: new Map(), meanderRemove: new Set()};
    if (editing) {
      const workBoard = {...board, items: (board.items || []).map(i => i.kind === "track" ? {...i, points: i.points.map(p => [...p])} : i)};
      const workById = new Map(workBoard.items.map(i => [i.id, i]));
      stripped = stripMeanderOnShadow(workBoard, editing, workById, null, stripTrackers);
      if (stripped.ok) {
        board = workBoard;
        const ep = editing.params || {};
        o = {...o};
        for (const key of PARAM_KEYS) if (o[key] === undefined && ep[key] !== undefined && !(mode === "skew" && (key === "target" || key === "targetDelay" || key === "side"))) o[key] = ep[key];
      } else editing = null;
    }
    let track = stripped?.track || (o.trackId ? trackById(board, o.trackId) : null);
    const net = track?.net || o.net || editing?.net;
    if (!net) throw Error("Choose a routed track to tune.");
    const tracks = (board.items || []).filter(i => i.kind === "track" && i.net === net && i.points?.length > 1);
    let k = stripped ? stripped.k : undefined;
    if (k == null && o.at) { const ns = nearestSegment(track ? [track] : tracks, o.at); if (ns) { track = ns.track; k = ns.k; } }
    if (k == null) { const c = candidateSegments(board, defs, net, o)[0]; if (!c) throw Error("This net has no routed segment to tune."); track = c.track; k = c.k; }
    const base = netLength(board, defs, net, o);
    let partner = stripped?.partnerTrack || null, pSeg = stripped?.pk ?? null, pairInfo = null;
    if (mode !== "single") {
      pairInfo = pairPartner(board, net) || (editing?.partner ? {name: editing.partner, partner: editing.partner} : null);
      if (!pairInfo) throw Error("This net is not part of a differential pair.");
      if (!partner) {
        const pt = (board.items || []).filter(i => i.kind === "track" && i.net === pairInfo.partner && i.layer === track.layer);
        const a = track.points[k], b = track.points[k + 1], mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        const ns = nearestSegment(pt, mid);
        if (!ns) throw Error("The partner net has no track alongside on this layer.");
        partner = ns.track; pSeg = ns.k;
      }
    }
    const partnerLen = partner ? netLength(board, defs, partner.net, o) : null;
    const timed = globalThis.WaffleTiming?.sessionTarget?.(board, defs, {net, track, partner, base, partnerLen, mode, o});
    // Skew bumps go on the shorter net's longest segment that runs beside the partner.
    let skewTarget = null;
    if (mode === "skew") {
      const shorter = timed ? timed.shorter : base.length <= partnerLen.length, mine = shorter ? net : partner.net, theirs = shorter ? partner.net : net;
      const c = coupledSegments(board, mine, theirs, track.layer)[0];
      const best = c ? {tTrack: c.track, tk: c.k, partnerSide: c.side} : null;
      if (!best) throw Error("No straight segment of the shorter net runs beside its partner.");
      skewTarget = {...best, shorter};
      if (!shorter) { const ns = nearestSegment([track], best.tTrack.points[best.tk]); partner = track; pSeg = ns ? ns.k : k; }
      track = best.tTrack; k = best.tk;
    }
    const rules = targetFor(board, defs, net, o);
    if (timed) o = {...o, target: o.target ?? timed.target, tolerance: o.tolerance ?? timed.tolerance, targetDelay: timed.targetDelay};
    let target = o.target ?? (mode === "skew" ? Math.max(base.length, partnerLen.length) : rules.target ?? base.length);
    let tolerance = o.tolerance ?? (mode === "skew" ? rules.pairTolerance : rules.tolerance) ?? 0.1;
    const startLength = mode === "pair" ? (base.length + partnerLen.length) / 2 :
      mode === "skew" && !skewTarget.shorter ? partnerLen.length : base.length;
    const params = {style: o.style || "mitered", amplitude: o.amplitude, gap: o.gap, miter: o.miter ?? 0.5, sides: o.sides || 1, rounding: roundingOf(o.rounding),
      minAmplitude: o.minAmplitude, maxAmplitude: o.maxAmplitude, side: o.side, amplitudeStep: o.amplitudeStep || 0.1, gapStep: o.gapStep || 0.05, corner: o.corner};
    const seg = segmentOf(track, k), f = frame(seg.a, seg.b);
    // Properties can extend a live trombone well beyond its initial amplitude.
    // Build the spatial index once and query only cells alongside each preview.
    const index = obstacles(board, defs, {project:o.project});
    const skip = new Map([[track.id, new Set([k])]]);
    if (partner && mode === "pair") skip.set(partner.id, new Set([pSeg]));
    const gapGuess = o.gap ?? Math.max(2 * (track.width || 0.15), 0.2);
    const near = new Map([[track.id, new Map([[k - 1, [seg.a[0], seg.a[1], gapGuess * 3]], [k + 1, [seg.b[0], seg.b[1], gapGuess * 3]]])]]);
    if (partner) { const pa = partner.points[pSeg], pb = partner.points[pSeg + 1]; near.set(partner.id, new Map([[pSeg - 1, [pa[0], pa[1], gapGuess * 3]], [pSeg + 1, [pb[0], pb[1], gapGuess * 3]]])); }
    const pr = pairInfo ? pairRule(board, pairInfo.name, track.layer) : null;
    const pairGapUsed = (pr || partner) ? measurePairGap(board, track, k, partner, null, pr) : undefined;
    let checkedGap, check;
    const initWin = mapWindowOnto(editing?.source?.a, editing?.source?.b, editing?.source?.window, seg.a, seg.b);
    const rev0 = !!(initWin && editing?.params?.reverse);
    const anchor = initWin
      ? (rev0 ? initWin[1] : initWin[0])
      : Math.max(0, Math.min(f.L, o.at ? (o.at[0] - seg.a[0]) * f.ux + (o.at[1] - seg.a[1]) * f.uy : 0));
    let last = null, cursor = initWin
      ? f.toWorld(rev0 ? initWin[0] : initWin[1], (params.side ?? 1) * (params.amplitude ?? 1))
      : (o.at || seg.a), capCache = new Map();
    function compute(p) {
      const gap = params.gap ?? gapGuess;
      if (checkedGap !== gap) {
        checkedGap = gap;
        for (const joints of near.values()) for (const joint of joints.values()) joint[2] = gap * 3;
        check = index.checker({net: track.net, layer: track.layer, clearance: clearanceRule(board, track.net, "", track.layer), gap, skip, near,
          partner: partner?.net, pairGap: pairGapUsed, clearanceFor: other => clearanceRule(board, track.net, other, track.layer)});
      }
      const t = (p[0] - seg.a[0]) * f.ux + (p[1] - seg.a[1]) * f.uy;
      const reverse = t < anchor, window = reverse ? [Math.max(0, t), anchor] : [anchor, Math.min(f.L, t)];
      const sideNow = params.side ?? ((p[0] - seg.a[0]) * f.vx + (p[1] - seg.a[1]) * f.vy >= 0 ? 1 : -1);
      const common = {...params, side: sideNow, window, align: "start", reverse, clearanceFn: check, capCache, tolerance: tolerance / 4};
      let preview, length, plan, result;
      const mergeStripPlan = (mods) => {
        const modById = new Map();
        for (const [id, m] of stripTrackers.modify) {
          if (!stripTrackers.remove.has(id) && !stripTrackers.add.has(id)) modById.set(id, m);
        }
        for (const m of mods) {
          if (!stripTrackers.add.has(m.id)) modById.set(m.id, m);
        }
        const addMods = new Map(mods.filter(m => stripTrackers.add.has(m.id)).map(m => [m.id, m.set]));
        const add = [...stripTrackers.add.values()].map(t => addMods.has(t.id) ? {...t, ...addMods.get(t.id)} : t);
        return {add, remove: [...stripTrackers.remove], modify: [...modById.values()]};
      };
      if (mode === "single") {
        result = tune({...seg, length: base.length}, {...common, target, lead: Math.min(params.gap ?? gapGuess, 0.5)});
        length = base.length + result.added;
        preview = [{id: track.id, points: trackPlan(track, k, result.points).set.points, width: track.width, layer: track.layer, net}];
        plan = mergeStripPlan([trackPlan(track, k, result.points)]);
      } else if (mode === "pair") {
        const ps = segmentOf(partner, pSeg);
        result = tunePair({...seg, length: base.length}, {...ps, length: partnerLen.length}, {...common, target, side: sideNow, lead: undefined});
        if (!result.ok) {
          last = {preview: [], length: startLength, target, progressRatio: 0, error: result.reason, plan: {add: [], remove: [], modify: []}};
          return last;
        }
        length = result.length;
        const mp = trackPlan(track, k, result.p), mn = trackPlan(partner, pSeg, result.n);
        preview = [{id: track.id, points: mp.set.points, width: track.width, layer: track.layer, net}, {id: partner.id, points: mn.set.points, width: partner.width, layer: partner.layer, net: partner.net}];
        plan = mergeStripPlan([mp, mn]);
      } else {
        const {tTrack, tk, partnerSide} = skewTarget;
        const ts = segmentOf(tTrack, tk);
        const need = Math.max(0, target - startLength);
        result = tuneSkew(ts, partnerSide, {...common, side: undefined, extra: need, pairGap: pairGapUsed, maxUncoupled: pr?.maxUncoupled ?? o.maxUncoupled, uncoupledUsed: o.uncoupledUsed});
        const mp = trackPlan(tTrack, tk, result.points);
        const lp = (skewTarget.shorter ? base.length : partnerLen.length) + result.added;
        length = lp;
        preview = [{id: tTrack.id, points: mp.set.points, width: tTrack.width, layer: tTrack.layer, net: tTrack.net}];
        plan = mergeStripPlan([mp]);
      }
      const ratio = target > 0 ? length / target : 1;
      const status = length < target - tolerance ? "short" : length > target + tolerance ? "long" : "within";
      const hi = Math.max(target + tolerance, length) * 1.08;
      // An xSignal (series part) member reads as the whole path: net length plus the rest of the path.
      const off = rules.offset || 0;
      const delay = timed ? timed.startDelay + (length - startLength) * timed.delayPerMm : null;
      const gauge = {at: [...p], length: length + off, target: target + off, tolerance, min: target + off - tolerance, max: target + off + tolerance, ratio, status,
        fraction: Math.min(1, length / hi), windowFrom: (target - tolerance) / hi, windowTo: Math.min(1, (target + tolerance) / hi), xSignal: rules.xSignal || null,
        text: (length + off).toFixed(3) + " / " + (target + off).toFixed(3) + " mm" + (rules.xSignal ? " (xSignal)" : "") + (o.targetDelay != null ? " · target " + o.targetDelay.toFixed(1) + " ps" : ""), delta: length - target, style: STYLE_NAMES[params.style] || params.style,
        amplitude: result.amplitude, gap: result.gap ?? params.gap ?? gapGuess, miter: params.miter, rounding: params.rounding, delay};
      // Tuning sleeve: the band along the segment the pattern may grow into (its current and largest
      // amplitude), and the part of it already used, coloured by the target status as it is dragged.
      const ampNow = result.amplitude ?? params.amplitude ?? 1, ampMax = Math.max(ampNow, params.maxAmplitude ?? ampNow * 1.5), two = params.sides === 2 || mode === "pair";
      const sleeve = {outer: sleeveBand(f, 0, f.L, ampMax, sideNow, two), used: sleeveBand(f, window[0], window[1], ampNow, sideNow, two), status, fraction: Math.min(1, Math.max(0, ratio))};
      last = {preview, length, target, tolerance, progressRatio: ratio, gauge, plan, result, window: window.map(x => f.toWorld(x, 0)), windowSpan: [window[0], window[1]], reverse, mode, sleeve};
      return last;
    }
    const session = {
      net, mode, track: track.id, segment: k, partner: partner?.id || null,
      get target() { return target; }, get tolerance() { return tolerance; },
      move(p) { if(last && p[0]===cursor[0] && p[1]===cursor[1])return last; cursor = p.slice(); return compute(cursor); },
      set(next) {
        Object.assign(params, next);
        if ("rounding" in next) params.rounding = roundingOf(next.rounding);
        if (Number.isFinite(next.amplitude) && next.amplitude > 0) {
          if (next.maxAmplitude === undefined && params.maxAmplitude != null && params.amplitude > params.maxAmplitude) params.maxAmplitude = params.amplitude;
          if (next.minAmplitude === undefined && params.minAmplitude != null && params.amplitude < params.minAmplitude) params.minAmplitude = params.amplitude;
        }
        if (Number.isFinite(next.target) && next.target > 0) {
          target = next.target;
          if (timed) o.targetDelay = timed.startDelay + (target - startLength) * timed.delayPerMm;
        }
        if (Number.isFinite(next.tolerance) && next.tolerance >= 0) tolerance = next.tolerance;
        capCache.clear(); return compute(cursor);
      },
      key(k) {
        const amp = params.amplitude ?? last?.gauge?.amplitude ?? 1, gap = params.gap ?? gapGuess;
        if (k === "1") params.amplitude = Math.max(params.amplitudeStep, amp - params.amplitudeStep);
        else if (k === "2") params.amplitude = amp + params.amplitudeStep;
        else if (k === "3") { params.gap = Math.max(0.05, gap - params.gapStep); capCache = new Map(); }
        else if (k === "4") { params.gap = gap + params.gapStep; capCache = new Map(); }
        else if (k === ",") params.miter = Math.max(0, +(params.miter - 0.1).toFixed(2));
        else if (k === ".") params.miter = Math.min(1, +(params.miter + 0.1).toFixed(2));
        else if (k === "[" || k === "]") { params.rounding = roundingOf((params.rounding || 0) + (k === "]" ? 5 : -5)); capCache = new Map(); }
        else if (k === "Tab") return {properties: session.properties()};
        else return null;
        if (params.maxAmplitude != null && params.amplitude > params.maxAmplitude) params.maxAmplitude = params.amplitude;
        if (params.minAmplitude != null && params.amplitude < params.minAmplitude) params.minAmplitude = params.amplitude;
        capCache = new Map();
        return compute(cursor);
      },
      properties() { return {...params, target, tolerance, styles: Object.keys(STYLE_NAMES).map(k => ({value: k, label: STYLE_NAMES[k]})), roundings: ROUNDINGS.map(v => ({value: String(v), label: v + " %"}))}; },
      overlay() { return last?.gauge ? {preview: last.preview, gauge: last.gauge, window: last.window, segment: [seg.a, seg.b], sleeve: last.sleeve} : null; },
      commit() {
        if (!last) compute(cursor);
        invalidate(board, [net, partner?.net].filter(Boolean));
        const out = {...last.plan}, res = last.result;
        const activeTrack = mode === "skew" ? skewTarget.tTrack : track;
        const activeK = mode === "skew" ? skewTarget.tk : k;
        const touchedIds = new Set([activeTrack.id, ...(partner ? [partner.id] : []), ...(stripped?.track ? [stripped.track.id] : []), ...(stripped?.partnerTrack ? [stripped.partnerTrack.id] : [])]);
        const extraMap = new Map();
        for (const [mid, m] of stripTrackers.meanderSet) if (!editing || mid !== editing.id) extraMap.set(mid, m);
        for (const tid of touchedIds) for (const sib of meandersOfTrack(board, tid)) {
          if ((!editing || sib.id !== editing.id) && sib.sig != null && !extraMap.has(sib.id)) extraMap.set(sib.id, JSON.parse(JSON.stringify(sib)));
        }
        const extraSet = [...extraMap.values()];
        if (res && (res.added > 1e-6 || (res.addedP + res.addedN) / 2 > 1e-6)) {
          const addedVal = mode === "pair" ? (res.addedP + res.addedN) / 2 : res.added;
          const activeSeg = segmentOf(activeTrack, activeK);
          const segLen = Math.hypot(activeSeg.b[0] - activeSeg.a[0], activeSeg.b[1] - activeSeg.a[1]);
          const winSpan = clampWindow(last.windowSpan, segLen, true);
          const sameAsStripped = activeTrack.id === stripped?.track?.id;
          const outA = sameAsStripped && stripped?.baseA ? stripped.baseA : activeSeg.a;
          const outB = sameAsStripped && stripped?.baseB ? stripped.baseB : activeSeg.b;
          const outWin = mapWindowOnto(activeSeg.a, activeSeg.b, winSpan, outA, outB) || winSpan;
          const outPA = sameAsStripped && stripped?.pBaseA ? stripped.pBaseA : partner?.points[pSeg];
          const outPB = sameAsStripped && stripped?.pBaseB ? stripped.pBaseB : partner?.points[pSeg + 1];
          const def = buildMeanderDef({
            id: editing?.id, name: editing?.name, kind: mode,
            net: activeTrack.net, partner: mode === "pair" ? partner.net : mode === "skew" ? (skewTarget.shorter ? partner.net : net) : undefined,
            layer: activeTrack.layer, width: activeTrack.width,
            trackId: activeTrack.id, a: outA, b: outB,
            ...(mode === "pair" ? {partnerTrackId: partner.id, pa: outPA, pb: outPB} : {}),
            window: outWin,
            params: {...params, style: mode === "skew" ? "sawtooth" : res.style || params.style, align: "start", reverse: !!last.reverse, target, tolerance, ...(o.targetDelay != null ? {targetDelay: o.targetDelay} : {}), side: res.side ?? params.side},
            added: addedVal, excursions: res.excursions
          });
          const sigBoard = {...board, items: board.items.map(i => ({...i}))};
          applyPlan(sigBoard, out);
          const allSet = [def, ...extraSet];
          finalizeMeanderSigs(sigBoard, defs, allSet);
          out.meanders = {set: allSet, remove: []};
        } else if (editing || extraSet.length) {
          if (extraSet.length) {
            const sigBoard = {...board, items: board.items.map(i => ({...i}))};
            applyPlan(sigBoard, out);
            finalizeMeanderSigs(sigBoard, defs, extraSet);
          }
          out.meanders = {set: extraSet, remove: editing ? [editing.id] : []};
        }
        return out;
      },
      cancel() { last = null; }
    };
    compute(cursor);
    return session;
  }
  // Canvas overlay: preview copper in world space, the gauge in screen space.
  // view: {scale, dpr, worldToScreen(p), copper(layer) -> css colour}.
  const SLEEVE = {short: "#3d8bff", within: "#2fbf71", long: "#ff4d4d"};
  function draw(g, overlay, view) {
    if (!overlay) return;
    g.save();
    // Tuning sleeve (world space): dashed outline of the available band, tinted fill of the used part.
    const sv = overlay.sleeve;
    if (sv) drawSleeveBox(g, sv.outer, SLEEVE[sv.status] || SLEEVE.short, view, 0.7, sv.used);
    for (const t of overlay.preview || []) {
      g.beginPath(); t.points.forEach((p, i) => i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]));
      g.strokeStyle = view.copper ? view.copper(t.layer) : "#ff0000"; g.globalAlpha = 0.85; g.lineWidth = Math.max(t.width || 0.15, 1.2 / view.scale);
      g.lineCap = "round"; g.lineJoin = "round"; g.stroke();
    }
    // Phase sites: green within tolerance, amber outside; hollow beyond the cursor.
    for (const st of overlay.sites || []) {
      const r = Math.max(0.12, 4 / view.scale);
      g.beginPath(); g.arc(st.at[0], st.at[1], r, 0, Math.PI * 2);
      g.globalAlpha = 0.9; g.lineWidth = 1.5 / view.scale;
      g.strokeStyle = g.fillStyle = st.ok ? "#7fd18f" : "#f0a32e";
      if (st.done) g.fill(); else g.stroke();
    }
    g.restore();
    const ga = overlay.gauge; if (!ga || !view.worldToScreen) return;
    const at = view.worldToScreen(ga.at), dpr = view.dpr || 1, W = 150, H = 8, x = at[0] + 18, y = at[1] + 18;
    g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = "rgba(20,20,20,.86)"; g.fillRect(x - 6, y - 18, W + 12, H + 26);
    g.fillStyle = "#3a3a3a"; g.fillRect(x, y, W, H);
    g.fillStyle = "rgba(127,209,143,.35)"; g.fillRect(x + W * ga.windowFrom, y - 2, Math.max(2, W * (ga.windowTo - ga.windowFrom)), H + 4);
    g.fillStyle = ga.status === "within" ? "#7fd18f" : ga.status === "long" ? "#e8956e" : "#f0a32e"; g.fillRect(x, y, W * ga.fraction, H);
    g.font = "500 11px ui-monospace, Menlo, monospace"; g.fillStyle = "#e2e2e2"; g.textBaseline = "alphabetic";
    g.fillText(ga.text + "  " + (ga.delta >= 0 ? "+" : "") + ga.delta.toFixed(3), x, y - 5);
    g.restore();
  }
  // Post-placement editable meander geometry: bounding sleeve + start/end/amplitude handles.
  function meanderGrips(board, meanderId) {
    const def = meanderById(board, meanderId);
    if (!def || !def.source?.a || !def.source?.b) return null;
    const f = frame(def.source.a, def.source.b);
    if (!(f.L > 1e-4)) return null;
    const [w0, w1] = clampWindow(def.source.window, f.L, true);
    const amp = Math.max(MIN_AMPLITUDE, def.params?.amplitude ?? 1);
    const side = def.params?.side === -1 ? -1 : 1;
    const two = def.params?.sides === 2 || def.kind === "pair";
    const sleeve = sleeveBand(f, w0, w1, amp, side, two);
    const midT = (w0 + w1) / 2;
    return {
      meanderId: def.id, def, f, window: [w0, w1], amplitude: amp, side, two, sleeve,
      handles: [
        {name: "start", at: f.toWorld(w0, 0), axis: "along"},
        {name: "end", at: f.toWorld(w1, 0), axis: "along"},
        {name: "amplitude", at: f.toWorld(midT, amp * side), axis: "across"}
      ]
    };
  }
  function resizeAt(board, selectedIds, at, radius = 0.5) {
    if (!board || !at) return null;
    const ids = meandersOfSelection(board, selectedIds);
    if (!ids.length) return null;
    let best = null, bd = radius;
    for (const id of ids) {
      const g = meanderGrips(board, id);
      if (!g) continue;
      for (const h of g.handles) {
        const d = Math.hypot(at[0] - h.at[0], at[1] - h.at[1]);
        if (d <= bd) { bd = d; best = {meanderId: id, handle: h.name, grip: h, def: g.def}; }
      }
    }
    return best;
  }
  function beginResize(board, defs, meanderId, handle, opts = {}) {
    const def = meanderById(board, meanderId);
    const g = meanderGrips(board, meanderId);
    if (!def || !g) return null;
    const f = g.f;
    const effRules = globalThis.WaffleRules?.effective?.(board, opts.project) ?? board.rules;
    const workBoard = {...board, rules: effRules,
      items: (board.items || []).map(i => i.kind === "track" ? {...i, points: i.points.map(p => [...p])} : i)};
    const workById = new Map(workBoard.items.map(i => [i.id, i]));
    const trackers = {add: new Map(), remove: new Set(), modify: new Map(), meanderSet: new Map(), meanderRemove: new Set()};
    const stripped = stripMeanderOnShadow(workBoard, def, workById, null, trackers);
    if (!stripped.ok) return null;
    const index = obstacles(workBoard, defs, {project: opts.project});
    const untouchedAltium = def.source?.origin === "altium" && def.sig == null;
    let cachedNeed;
    if (opts.needOverride != null) cachedNeed = opts.needOverride;
    else if (!Number.isFinite(opts.extraDelay) && (opts.target != null || (!untouchedAltium && opts.extra == null && def.params?.target != null))) {
      const tWant = opts.target ?? def.params?.target;
      const baseCur = def.kind === "pair" && def.partner
        ? (netLength(workBoard, defs, def.net, opts).length + netLength(workBoard, defs, def.partner, opts).length) / 2
        : netLength(workBoard, defs, def.net, opts).length;
      cachedNeed = tWant - baseCur;
    }
    const baselineSnap = saveShadow(workBoard, workById, trackers, [stripped.track, stripped.partnerTrack]);
    const minAlong = stripped.freeLo ?? 0, maxAlong = stripped.freeHi ?? f.L;
    let curWin = [...g.window], curAmp = g.amplitude, curSide = g.side;
    let lastPlan = null, lastOverlay = null, lastResult = null, lastCapAmp = null, lastCapSide = null;
    const capCache = new Map();
    function update(p) {
      const along = Math.max(minAlong, Math.min(maxAlong, (p[0] - def.source.a[0]) * f.ux + (p[1] - def.source.a[1]) * f.uy));
      const across = (p[0] - def.source.a[0]) * f.vx + (p[1] - def.source.a[1]) * f.vy;
      const minSpan = Math.min(maxAlong - minAlong, Math.max((def.params?.gap ?? 0.3) * 1.5, 0.2));
      let nextWin = [...curWin], nextAmp = curAmp, nextSide = curSide;
      if (handle === "start") nextWin = [Math.min(along, curWin[1] - minSpan), curWin[1]];
      else if (handle === "end") nextWin = [curWin[0], Math.max(along, curWin[0] + minSpan)];
      else if (handle === "amplitude") {
        if (def.kind !== "skew") nextSide = across >= 0 ? 1 : -1;
        nextAmp = Math.max(MIN_AMPLITUDE, Math.abs(across));
      }
      nextWin = [round6(Math.max(minAlong, Math.min(maxAlong, nextWin[0]))), round6(Math.max(minAlong, Math.min(maxAlong, nextWin[1])))];
      nextAmp = round6(nextAmp);
      if (lastResult && nextWin[0] === curWin[0] && nextWin[1] === curWin[1] && nextAmp === curAmp && nextSide === curSide) {
        if (lastOverlay?.gauge) lastOverlay.gauge.at = [...p];
        return lastResult;
      }
      curWin = nextWin; curAmp = nextAmp; curSide = nextSide;
      if (curAmp !== lastCapAmp || curSide !== lastCapSide) { capCache.clear(); lastCapAmp = curAmp; lastCapSide = curSide; }
      restoreShadow(workBoard, workById, index, trackers, baselineSnap, [def.net, def.partner].filter(Boolean));
      const patch = {
        ...opts,
        preStripped: stripped,
        ...(cachedNeed !== undefined ? {needOverride: cachedNeed} : {}),
        capCache,
        bestEffort: true,
        revision: undefined,
        window: [curWin[0], curWin[1]],
        align: "start",
        reverse: false,
        amplitude: curAmp,
        side: curSide
      };
      const r = retuneOneOnShadow(workBoard, defs, index, workById, trackers, def, patch);
      const isShort = r.ok && !r.reached && r.shortfall > 0;
      let plan, preview = [], status, added;
      if (r.ok) {
        plan = {
          add: [...trackers.add.values()],
          remove: [...trackers.remove],
          modify: [...trackers.modify.values()],
          meanders: {set: [...trackers.meanderSet.values()], remove: [...trackers.meanderRemove]},
          fixed: [{id: def.id, name: def.name, net: def.net, added: r.added, collapsed: !!r.collapsed}],
          failed: isShort ? [{id: def.id, name: def.name, net: def.net, reason: "Shortfall " + r.shortfall.toFixed(3) + " mm", shortfall: r.shortfall}] : []
        };
        for (const m of plan.modify) {
          const it = workById.get(m.id);
          if (it && m.set?.points) preview.push({id: m.id, points: m.set.points, width: it.width, layer: it.layer, net: it.net});
        }
        for (const a of plan.add) if (a.kind === "track") preview.push(a);
        added = r.added ?? def.added ?? 0;
        status = isShort ? "short" : "within";
      } else {
        plan = {add: [], remove: [], modify: [], meanders: {set: [], remove: []}, fixed: [], failed: [{id: def.id, name: def.name, net: def.net, reason: r.reason || "No room", shortfall: r.shortfall}]};
        added = def.added ?? 0;
        status = "short";
      }
      lastPlan = plan;
      const shortNote = !r.ok ? " · no room" : isShort ? " (" + r.shortfall.toFixed(3) + " mm short)" : "";
      const gauge = {
        at: [...p], length: added, target: added + (r.shortfall || 0), tolerance: 0.05, ratio: 1, status, fraction: 1, windowFrom: 0.85, windowTo: 1,
        text: (handle === "amplitude" ? "Amplitude " + curAmp.toFixed(2) + " mm" : "Span " + (curWin[1] - curWin[0]).toFixed(2) + " mm") + " · +" + added.toFixed(3) + " mm" + shortNote
      };
      lastOverlay = {
        preview,
        sleeve: {outer: sleeveBand(f, 0, f.L, curAmp, curSide, g.two), used: sleeveBand(f, curWin[0], curWin[1], curAmp, curSide, g.two), status, fraction: 1},
        gauge
      };
      lastResult = {plan, overlay: lastOverlay, gauge, window: [...curWin], amplitude: curAmp, side: curSide};
      return lastResult;
    }
    return {
      meanderId, handle,
      move(p) { return update(p); },
      overlay() { return lastOverlay; },
      commit() {
        if (!lastPlan) return {add: [], remove: [], modify: [], meanders: {set: [], remove: []}};
        if (lastPlan.meanders?.set?.length) finalizeMeanderSigs(workBoard, defs, lastPlan.meanders.set);
        return lastPlan;
      },
      cancel() { lastPlan = null; lastOverlay = null; lastResult = null; }
    };
  }
  function drawSelected(g, board, selectedIds, view) {
    const ids = meandersOfSelection(board, selectedIds);
    if (!ids.length) return;
    g.save();
    for (const id of ids) {
      const gr = meanderGrips(board, id);
      if (!gr) continue;
      drawSleeveBox(g, gr.sleeve, SLEEVE.within, view, 0.75);
      const r = 4.5 / view.scale;
      for (const h of gr.handles) {
        g.beginPath();
        if (h.name === "amplitude") {
          g.moveTo(h.at[0], h.at[1] - r); g.lineTo(h.at[0] + r, h.at[1]);
          g.lineTo(h.at[0], h.at[1] + r); g.lineTo(h.at[0] - r, h.at[1]); g.closePath();
        } else {
          g.rect(h.at[0] - r, h.at[1] - r, 2 * r, 2 * r);
        }
        g.globalAlpha = 1; g.fillStyle = "#ffffff"; g.fill();
        g.lineWidth = 1.5 / view.scale; g.strokeStyle = SLEEVE.within; g.stroke();
      }
    }
    g.restore();
  }

  // ------------------------------------------------------------------ groups, targets, evaluation
  // o.groups: the groups, read once for several nets; o.evaluations (a Map): each group's evaluation, kept
  // for the next net of the same group.
  function targetFor(board, defs, net, o = {}) {
    const out = {target: null, tolerance: null, pairTolerance: null};
    for (const g of o.groups || groups(board, defs, o)) {
      if (!g.members.some(m => m.nets.includes(net))) continue;
      let ev = o.evaluations?.get(g);
      if (!ev) { ev = evaluateGroup(board, defs, g, o); o.evaluations?.set(g, ev); }
      const m = ev.members.find(x => x.nets.includes(net));
      out.target = ev.target; out.tolerance = ev.tolerance ?? g.tolerance; out.pairTolerance = ev.pairTolerance ?? g.pairTolerance;
      // An xSignal member: the net's own target is the path target less the rest of the path.
      if (m && m.kind === "xsignal" && !m.unrouted) { const own = netLength(board, defs, net, o).length; out.target = (m.lengthTarget ?? ev.target) - (m.length - own); out.xSignal = m.name; out.offset = m.length - own; }
      return out;
    }
    const lr = lengthRule(board, net);
    if (lr) { out.target = lr.max != null ? (lr.min + lr.max) / 2 : lr.min; out.tolerance = lr.max != null ? (lr.max - lr.min) / 2 : 0.1; }
    return out;
  }
  // Groups shown by the manager: Matched Lengths rule groups, diff-pair groups, net
  // classes and user groups (which may include xSignals by name).
  function groups(board, defs, opts = {}) {
    const out = [], stored = store(board), targets = stored?.targets || {}, xsAll = xsList(board, opts.project), xs = new Map(xsAll.map(x => [x.name, x]));
    const pairs = diffPairList(board), pairOf = new Map();
    for (const p of pairs) { pairOf.set(p.positive, p); pairOf.set(p.negative, p); }
    // A net through a series part is matched as its automatic xSignal (source → part → load).
    const xsOpts = opts.defs ? opts : {...opts, defs};
    const memberOf = net => {
      const x = opts.xSignals === false ? null : seriesXSignal(board, net, xsOpts);
      if (x) return {name: net, kind: "xsignal", xs: x, nets: [net, ...x.nets.filter(n => n !== net)], pair: pairOf.get(net)?.name, auto: true};
      return {name: net, kind: "net", nets: [net], pair: pairOf.get(net)?.name};
    };
    for (const g of matchedRuleGroups(board, opts)) {
      const key = "rule:" + (g.ruleId || g.ruleName);
      out.push({key, kind: "matched", name: g.ruleName || "Matched lengths", tolerance: g.tolerance ?? 0.254, withinPair: !!g.withinPair,
        pairTolerance: g.pairTolerance ?? g.tolerance ?? 0.127, members: g.nets.map(memberOf), pairs: g.pairs || [], explicit: targets[key] ?? null, rule: true});
    }
    const classes = new Map();
    for (const p of pairs) for (const c of p.classes?.length ? p.classes : ["All differential pairs"]) { if (!classes.has(c)) classes.set(c, []); classes.get(c).push(p); }
    for (const [name, list] of classes) {
      const key = "pairs:" + name;
      out.push({key, kind: "pairs", name, tolerance: opts.tolerance ?? 0.254, withinPair: true, pairTolerance: opts.pairTolerance ?? 0.127,
        members: list.flatMap(p => [memberOf(p.positive), memberOf(p.negative)]), pairs: list, explicit: targets[key] ?? null, rule: false});
    }
    for (const c of netClassList(board)) {
      if (!c.nets.length || /^all ?nets$/i.test(c.name)) continue;
      const key = "class:" + c.name;
      out.push({key, kind: "class", name: c.name, tolerance: opts.tolerance ?? 0.254, withinPair: false, members: c.nets.map(memberOf), pairs: [], explicit: targets[key] ?? null, rule: false});
    }
    for (const g of stored?.groups || []) {
      const key = "group:" + g.name;
      const members = (g.members || []).map(m => typeof m === "string" ? (xs.has(m) ? {name: m, kind: "xsignal", xs: xs.get(m), nets: []} : memberOf(m))
        : m.xSignal ? {name: m.xSignal, kind: "xsignal", xs: xs.get(m.xSignal), nets: []} : memberOf(m.net));
      const names = new Set(members.filter(m => m.kind === "net").map(m => m.name)), found = [...(g.pairs || [])], seen = new Set(found.flatMap(p => [p.positive, p.negative]));
      for (const n of names) {
        if (seen.has(n)) continue;
        const pp = pairOf.get(n) || (() => { const x = pairPartner(board, n); return x ? {name: x.name, positive: n, negative: x.partner} : null; })();
        if (pp && names.has(pp.positive) && names.has(pp.negative)) { found.push({name: pp.name, positive: pp.positive, negative: pp.negative}); seen.add(pp.positive); seen.add(pp.negative); }
      }
      out.push({key, kind: "custom", name: g.name, tolerance: g.tolerance ?? opts.tolerance ?? 0.254, withinPair: g.withinPair ?? found.length > 0, pairTolerance: g.pairTolerance ?? 0.127,
        members, pairs: found, explicit: targets[key] ?? g.target ?? null, rule: false});
    }
    if (xsAll.length && !(stored?.groups || []).length) {
      const key = "xsignals";
      out.push({key, kind: "custom", name: "xSignals", tolerance: opts.tolerance ?? 0.254, members: xsAll.map(x => ({name: x.name, kind: "xsignal", xs: x, nets: []})), pairs: [], explicit: targets[key] ?? null, rule: false});
    }
    globalThis.WaffleTiming?.extraGroups?.(board, out, memberOf, opts); // Matched Delays rules
    // One member per automatic xSignal: the other net of the same series path is folded in.
    for (const g of out) {
      const covered = new Set(), autos = new Set();
      for (const m of g.members) if (m.auto && !m.nets.some(n => covered.has(n))) { autos.add(m); m.nets.forEach(n => covered.add(n)); }
      g.members = g.members.filter(m => m.auto ? autos.has(m) : !covered.has(m.nets[0]));
    }
    // Matched Lengths / Delays rules scoped to xSignals (xsignals.js): one group per rule, measured per xSignal.
    try { const X = globalThis.WaffleXSignals, RC = globalThis.WaffleRules?.compiled; if (X && RC && xsAll.length) out.push(...X.ruleGroups(board, RC(board,{project:opts.project}), opts.routingIndex?.parts, opts.project)); } catch { /* no rules */ }
    return out;
  }
  function measure(board, defs, m, o) {
    if (m.kind === "xsignal") {
      if (!m.xs) return {name: m.name, length: 0, unrouted: true, reason: "Unknown xSignal", nets: [], delay: 0, vias: 0};
      const r = xSignalLength(board, defs, m.xs, o); if (!m.auto && !r.unrouted) m.nets = r.nets;
      if (!r.unrouted && !r.id) { const b = netLength(board, defs, m.nets[0], o); r.id = b.id; r.at = b.at; }
      return {...r, vias: r.transitions || 0};
    }
    return netLength(board, defs, m.nets[0], o);
  }
  function evaluateGroup(board, defs, g, o = {}) {
    const rows = g.members.map(m => ({member: m, r: measure(board, defs, m, o)}));
    const routed = rows.filter(x => !x.r.unrouted);
    const longest = routed.reduce((a, x) => Math.max(a, x.r.length), 0);
    const target = g.explicit ?? longest;
    const pairSkew = new Map();
    if (g.withinPair) for (const p of g.pairs || []) {
      const a = rows.find(x => x.member.nets[0] === p.positive), b = rows.find(x => x.member.nets[0] === p.negative);
      if (a && b) { const sk = a.r.length - b.r.length; pairSkew.set(p.positive, sk); pairSkew.set(p.negative, -sk); }
    }
    let fails = 0;
    const members = rows.map(({member, r}) => {
      const delta = Math.abs(r.length - target) < 5e-7 ? 0 : r.length - target, lr = member.kind === "net" ? lengthRule(board, member.nets[0]) : null;
      let status = "pass", note = "";
      if (r.unrouted) { status = "unrouted"; note = r.reason || "Not fully routed"; }
      else if (lr && (r.length < lr.min - 1e-6 || lr.max != null && r.length > lr.max + 1e-6)) { status = "length"; note = "Length rule " + lr.min.toFixed(2) + "–" + (lr.max ?? "∞") + " mm"; }
      else if (delta < -g.tolerance - 1e-6) { status = "short"; note = (-delta).toFixed(3) + " mm short"; }
      else if (delta > g.tolerance + 1e-6) { status = "long"; note = delta.toFixed(3) + " mm long"; }
      const skew = pairSkew.get(member.nets[0]);
      if (status === "pass" && skew != null && Math.abs(skew) > (g.pairTolerance ?? 0.127) + 1e-6) { status = "skew"; note = "Pair skew " + skew.toFixed(3) + " mm"; }
      if (status !== "pass") fails++;
      return {name: member.name, kind: member.kind, nets: member.nets, pair: member.pair, length: r.length, delta, delay: r.delay || 0,
        vias: r.vias ?? 0, transitions: r.transitions ?? 0, layers: r.layers || {}, mode: r.mode || "xsignal", status, note, skew, id: r.id, at: r.at, unrouted: !!r.unrouted};
    });
    const ev = {...g, target, longest, members, fails, spread: routed.length ? longest - routed.reduce((a, x) => Math.min(a, x.r.length), Infinity) : 0};
    return globalThis.WaffleTiming?.groupInDelay?.(board, defs, g, ev) || ev; // delay-based groups
  }
  function evaluate(board, defs, o = {}) { return groups(board, defs, o).map(g => evaluateGroup(board, defs, g, o)); }
  // Set each group's stored target from its longest member (call inside ctx.edit).
  function setTargetFromLongest(board, defs, keys, o = {}) {
    const t = storeFor(board);
    for (const g of evaluate(board, defs, o)) if (!keys || keys.includes(g.key)) {
      if (g.basis === "delay") t.targets[g.key + "#ps"] = +g.longestDelay.toFixed(6);
      else t.targets[g.key] = +g.longest.toFixed(6);
    }
    return t.targets;
  }
  function saveShadow(shadow, byId, trackers, itemsToSave) {
    const trackPoints = [], seen = new Set();
    for (const it of itemsToSave || []) {
      if (!it || seen.has(it.id)) continue;
      seen.add(it.id);
      if (it.kind === "track" || it.kind === "graphic") trackPoints.push([it, it.points]);
    }
    return {
      items: shadow.items.slice(),
      byId: new Map(byId),
      trackPoints,
      add: new Map(trackers.add),
      remove: new Set(trackers.remove),
      modify: new Map(trackers.modify),
      meanderSet: new Map(trackers.meanderSet),
      meanderRemove: new Set(trackers.meanderRemove),
    };
  }
  function restoreShadow(shadow, byId, index, trackers, snap, nets) {
    for (const id of trackers.add.keys()) {
      if (!snap.add.has(id)) index?.replace(id, {id, kind: "track", net: "", layer: "Top", points: []}, []);
    }
    shadow.items = snap.items;
    byId.clear();
    for (const [k, v] of snap.byId) byId.set(k, v);
    for (const [it, pts] of snap.trackPoints) {
      it.points = pts;
      if (it.kind === "track") index?.replace(it.id, it, pts);
    }
    trackers.add.clear(); for (const [k, v] of snap.add) trackers.add.set(k, v);
    trackers.remove.clear(); for (const k of snap.remove) trackers.remove.add(k);
    trackers.modify.clear(); for (const [k, v] of snap.modify) trackers.modify.set(k, v);
    trackers.meanderSet.clear(); for (const [k, v] of snap.meanderSet) trackers.meanderSet.set(k, v);
    trackers.meanderRemove.clear(); for (const k of snap.meanderRemove) trackers.meanderRemove.add(k);
    invalidate(shadow, nets);
  }
  function measurePairGap(board, track, k, partnerTrack, pk, pr) {
    if (!track || (!partnerTrack && !pr)) return undefined;
    if (pr === undefined) pr = pairRule(board, pairPartner(board, track.net)?.name || "", track.layer);
    let measured = null;
    if (partnerTrack) {
      const a = track.points[k], b = track.points[k + 1], mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const ns = pk != null ? {k: pk} : nearestSegment([partnerTrack], mid);
      if (ns) measured = Math.sqrt(segPoint2(mid[0], mid[1], partnerTrack.points[ns.k][0], partnerTrack.points[ns.k][1], partnerTrack.points[ns.k + 1][0], partnerTrack.points[ns.k + 1][1])) - ((track.width || 0) + (partnerTrack.width || 0)) / 2;
    }
    const gp = Math.min(pr?.gap ?? Infinity, Number.isFinite(measured) ? measured : Infinity);
    return Number.isFinite(gp) ? Math.max(0, gp - 1e-6) : undefined;
  }
  function relocateBaselineSeg(track, k, segA, segB, baseA, baseB, winA, winB, rawWin) {
    const pts = track?.points;
    if (!Array.isArray(pts) || pts.length < 2) return k;
    if (segA && segB && k >= 0 && k + 1 < pts.length && ptNear(pts[k], segA) && ptNear(pts[k + 1], segB)) return k;
    let sp = (segA && segB) ? findBaselineSpan(pts, segA, segB) : null;
    if (!sp && baseA && baseB) sp = findBaselineSpan(pts, baseA, baseB);
    if (!sp) return k;
    if (sp.hi <= sp.lo + 1) return sp.lo;
    const spanA = pts[sp.lo], spanB = pts[sp.hi], bf = frame(spanA, spanB);
    if (!(bf.L > 1e-6)) return sp.lo;
    const proj = p => (p[0] - spanA[0]) * bf.ux + (p[1] - spanA[1]) * bf.uy;
    const perp = p => (p[0] - spanA[0]) * bf.vx + (p[1] - spanA[1]) * bf.vy;
    let wLo = 0, wHi = bf.L;
    const rf = winA && winB ? frame(winA, winB) : null;
    if (rf && rf.L > 1e-6) {
      const hasWin = Array.isArray(rawWin) && rawWin.length === 2;
      const p0 = hasWin ? rf.toWorld(rawWin[0], 0) : winA;
      const p1 = hasWin ? rf.toWorld(rawWin[1], 0) : winB;
      const t0 = proj(p0), t1 = proj(p1);
      wLo = Math.max(0, Math.min(bf.L, Math.min(t0, t1)));
      wHi = Math.min(bf.L, Math.max(0, Math.max(t0, t1)));
      if (wHi <= wLo + 1e-6) { wLo = 0; wHi = bf.L; }
    }
    const wMid = (wLo + wHi) / 2;
    let bestJ = sp.lo, bestOv = -1, bestDist = Infinity, bestLen = -1;
    for (let j = sp.lo; j < sp.hi; j++) {
      const pa = pts[j], pb = pts[j + 1];
      if (Math.abs(perp(pa)) > 1e-4 || Math.abs(perp(pb)) > 1e-4) continue;
      const t0 = proj(pa), t1 = proj(pb), sLo = Math.min(t0, t1), sHi = Math.max(t0, t1), len = sHi - sLo;
      if (!(len > 1e-6)) continue;
      const ov = Math.max(0, Math.min(sHi, wHi) - Math.max(sLo, wLo));
      const dist = ov > 0 ? 0 : (wMid < sLo ? sLo - wMid : wMid > sHi ? wMid - sHi : 0);
      if (ov > bestOv + 1e-6 || (Math.abs(ov - bestOv) <= 1e-6 && (dist < bestDist - 1e-6 || (Math.abs(dist - bestDist) <= 1e-6 && len > bestLen)))) {
        bestOv = ov; bestDist = dist; bestLen = len; bestJ = j;
      }
    }
    return bestJ;
  }
  function retuneOneOnShadow(shadow, defs, index, byId, trackers, def, opts = {}) {
    const stripped = opts.preStripped || stripMeanderOnShadow(shadow, def, byId, index, trackers);
    if (!stripped.ok) return {ok: false, added: 0, reason: stripped.reason};
    const merged = {...(def.params || {}), ...cleanMeanderParams(opts)};
    if (opts.amplitude != null && Number.isFinite(opts.amplitude)) {
      if (opts.maxAmplitude === undefined && merged.maxAmplitude != null && merged.amplitude > merged.maxAmplitude) merged.maxAmplitude = merged.amplitude;
      if (opts.minAmplitude === undefined && merged.minAmplitude != null && merged.amplitude < merged.minAmplitude) merged.minAmplitude = merged.amplitude;
    }
    // Cap inherited rule-wide tolerances (e.g. Altium TOLERANCE=500mil) so pattern solver & collapse checks stay accurate.
    const tol = opts.tolerance ?? Math.min(merged.tolerance ?? 0.01, 0.05);
    const byDelay = Number.isFinite(opts.extraDelay);
    const untouchedAltium = def.source?.origin === "altium" && def.sig == null;
    let need;
    if (opts.needOverride != null) need = opts.needOverride;
    else if (byDelay) need = opts.extraDelay;
    else if (opts.target != null || (!untouchedAltium && opts.extra == null && merged.target != null)) {
      const target = opts.target ?? merged.target;
      const cur = def.kind === "pair" && def.partner
        ? (netLength(shadow, defs, def.net, opts).length + netLength(shadow, defs, def.partner, opts).length) / 2
        : netLength(shadow, defs, def.net, opts).length;
      need = target - cur;
    } else if (opts.extra != null || merged.extra != null) {
      need = opts.extra ?? merged.extra;
    } else {
      need = def.added ?? 0;
    }
    const putPoints = (track, ptList) => {
      track.points = ptList;
      index?.replace(track.id, track, ptList);
      if (trackers.add.has(track.id)) trackers.add.set(track.id, {...track, points: ptList});
      else trackers.modify.set(track.id, {id: track.id, set: {points: ptList}});
    };
    if (need <= tol / 2) {
      trackers.meanderSet.delete(def.id); trackers.meanderRemove.add(def.id);
      invalidate(shadow, [def.net, def.partner].filter(Boolean));
      return {ok: true, collapsed: true, added: 0, addedP: 0, addedN: 0};
    }
    const tr = stripped.track, rawWin = opts.window ?? def.source?.window;
    const winRefA = def.source?.a || stripped.baseA, winRefB = def.source?.b || stripped.baseB;
    const k = opts.preStripped
      ? relocateBaselineSeg(tr, stripped.k, stripped.segA, stripped.segB, stripped.baseA || def.source?.a, stripped.baseB || def.source?.b, winRefA, winRefB, rawWin)
      : stripped.k;
    const seg = segmentOf(tr, k), trim = (merged.gap || 0.3) * 3;
    const segLen = Math.hypot(seg.b[0] - seg.a[0], seg.b[1] - seg.a[1]);
    const winOpt = mapWindowOnto(def.source?.a, def.source?.b, rawWin, seg.a, seg.b);
    const skip = new Map([[tr.id, new Set([k])]]);
    const near = new Map([[tr.id, new Map([[k - 1, [...seg.a, trim]], [k + 1, [...seg.b, trim]]])]]);
    const checker = (extra = {}) => index.checker({
      net: def.net, layer: tr.layer, clearance: clearanceRule(shadow, def.net, "", tr.layer),
      gap: merged.gap ?? Math.max(2 * (tr.width || 0.15), 0.2), skip, near,
      clearanceFor: other => clearanceRule(shadow, def.net, other, tr.layer), ...extra
    });
    const tuneBase = {...merged, ...(winOpt ? {window: winOpt} : {}), ...(opts.capCache ? {capCache: opts.capCache} : {}),
      tolerance: tol, extra: need, target: undefined, align: merged.align || (winOpt ? "start" : "center")};
    const finishBranch = (kind, {result, points, partner = null, params, added, invNets, extra = null}) => {
      putPoints(tr, trackPlan(tr, k, points).set.points);
      if (partner) putPoints(partner.track, trackPlan(partner.track, partner.k, partner.points).set.points);
      const a = stripped.baseA || seg.a, b = stripped.baseB || seg.b, w = winOpt || [0, segLen];
      const window = mapWindowOnto(seg.a, seg.b, w, a, b) || [0, Math.hypot(b[0] - a[0], b[1] - a[1])];
      const updated = buildMeanderDef({
        id: def.id, name: def.name, kind, net: def.net, ...(kind !== "single" ? {partner: def.partner} : {}),
        layer: tr.layer, width: tr.width, trackId: tr.id, a, b, window,
        ...(partner ? {partnerTrackId: partner.track.id, pa: stripped.pBaseA || partner.seg.a, pb: stripped.pBaseB || partner.seg.b} : {}),
        params: {...merged, amplitude: opts.amplitude ?? merged.amplitude ?? result.amplitude, ...params},
        added, excursions: result.excursions
      });
      trackers.meanderSet.set(def.id, updated); trackers.meanderRemove.delete(def.id);
      invalidate(shadow, invNets);
      return {ok: result.reached || !!opts.bestEffort, reached: result.reached, added, shortfall: result.shortfall, def: updated, ...extra};
    };
    if (def.kind === "pair" && stripped.partnerTrack) {
      const pTr = stripped.partnerTrack;
      const pRawWin = Array.isArray(rawWin) && rawWin.length === 2 && winRefA && winRefB ? rawWin : null;
      const pk = opts.preStripped
        ? relocateBaselineSeg(pTr, stripped.pk, stripped.pSegA, stripped.pSegB, stripped.pBaseA || def.source?.pa, stripped.pBaseB || def.source?.pb,
            pRawWin ? winRefA : (def.source?.pa || stripped.pBaseA), pRawWin ? winRefB : (def.source?.pb || stripped.pBaseB), pRawWin)
        : stripped.pk;
      const pSeg = segmentOf(pTr, pk);
      skip.set(pTr.id, new Set([pk]));
      near.set(pTr.id, new Map([[pk - 1, [...pSeg.a, trim]], [pk + 1, [...pSeg.b, trim]]]));
      const pairGap = measurePairGap(shadow, tr, k, pTr, pk);
      const check = checker({partner: def.partner, ...(pairGap != null ? {pairGap} : {})});
      const r = tunePair({...seg, length: 0}, {...pSeg, length: 0}, {...tuneBase, clearanceFn: check});
      if (!r.ok || (r.addedP + r.addedN) / 2 <= 1e-6) return {ok: false, added: 0, reason: r.reason || "No room to tune pair meander"};
      return finishBranch("pair", {result: r, points: r.p, partner: {track: pTr, k: pk, seg: pSeg, points: r.n},
        params: {side: opts.side ?? r.side ?? merged.side}, added: (r.addedP + r.addedN) / 2,
        invNets: [def.net, def.partner], extra: {addedP: r.addedP, addedN: r.addedN}});
    }
    if (def.kind === "skew" && def.partner) {
      const pTracks = (shadow.items || []).filter(i => i.kind === "track" && i.net === def.partner && i.layer === tr.layer && i.points?.length > 1);
      const mid = [(seg.a[0] + seg.b[0]) / 2, (seg.a[1] + seg.b[1]) / 2];
      const pNs = nearestSegment(pTracks, mid);
      const pairGap = pNs ? measurePairGap(shadow, tr, k, pNs.track, pNs.k) : undefined;
      const check = checker({partner: def.partner, ...(pairGap != null ? {pairGap} : {})});
      const fSeg = frame(seg.a, seg.b);
      const fallbackSide = pNs ? Math.sign((pNs.track.points[pNs.k][0] - seg.a[0]) * fSeg.vx + (pNs.track.points[pNs.k][1] - seg.a[1]) * fSeg.vy) || 1 : 1;
      const partnerSide = merged.side ? -merged.side : fallbackSide;
      const r = tuneSkew({...seg, length: 0}, partnerSide, {...tuneBase, ...(pairGap != null ? {pairGap} : {}), clearanceFn: check});
      if (r.added <= 1e-6) return {ok: false, added: 0, reason: ("reason" in r && r.reason) || "No room for skew bumps"};
      return finishBranch("skew", {result: r, points: r.points,
        params: {style: "sawtooth", side: r.side ?? merged.side, align: tuneBase.align}, added: r.added, invNets: [def.net]});
    }
    const check = checker();
    let res = tune({...seg, length: 0}, {...tuneBase, clearanceFn: check});
    if (!res.reached && opts.side == null && merged.side == null) {
      const other = tune({...seg, length: 0}, {...tuneBase, side: -1, clearanceFn: check});
      if (other.added > res.added + 1e-6) res = other;
    }
    if (res.added <= 1e-6) return {ok: false, added: 0, reason: "No room to regenerate meander on baseline segment"};
    return finishBranch("single", {result: res, points: res.points,
      params: {style: res.style, corner: res.corner, gap: res.gap, pitch: res.pitch, side: res.side}, added: res.added, invNets: [def.net]});
  }
  function retune(board, defs, ids, opts = {}) {
    const t0 = now();
    let list = meanders(board);
    if (ids?.length) { const s = new Set(ids); list = list.filter(m => s.has(m.id)); }
    if (opts.staleOnly) { const st = new Map(meanderStatus(board, defs, opts).map(s => [s.id, s.stale])); list = list.filter(m => st.get(m.id)); }
    if (!list.length) return {add: [], remove: [], modify: [], meanders: {set: [], remove: []}, fixed: [], failed: [], ms: 0};
    const shadow = {...board, rules: globalThis.WaffleRules?.effective?.(board, opts.project) ?? board.rules,
      items: (board.items || []).map(i => i.kind === "track" ? {...i, points: i.points.map(p => [...p])} : i)};
    const byId = new Map(shadow.items.map(i => [i.id, i]));
    const index = obstacles(shadow, defs, {project: opts.project});
    const trackers = {add: new Map(), remove: new Set(), modify: new Map(), meanderSet: new Map(), meanderRemove: new Set()};
    const fixed = [], failed = [];
    for (const def of list) {
      const curDef = trackers.meanderSet.get(def.id) || def;
      const snap = saveShadow(shadow, byId, trackers, meanderItems(shadow, curDef));
      const r = retuneOneOnShadow(shadow, defs, index, byId, trackers, curDef, opts);
      if (r.ok) fixed.push({id: curDef.id, name: curDef.name, net: curDef.net, added: r.added, collapsed: !!r.collapsed});
      else {
        restoreShadow(shadow, byId, index, trackers, snap, [curDef.net, curDef.partner].filter(Boolean));
        failed.push({id: curDef.id, name: curDef.name, net: curDef.net, reason: r.reason || "Shortfall " + (r.shortfall ?? 0).toFixed(3) + " mm", shortfall: r.shortfall});
      }
    }
    const set = finalizeMeanderSigs(shadow, defs, [...trackers.meanderSet.values()]);
    return {add: [...trackers.add.values()], remove: [...trackers.remove], modify: [...trackers.modify.values()],
      meanders: {set, remove: [...trackers.meanderRemove]}, fixed, failed, ms: (now()) - t0};
  }
  const regenerate = retune;
  function removeMeanderPlan(board, ids, opts = {}) {
    const targetIds = ids?.length ? new Set(ids) : new Set(meanders(board).map(m => m.id));
    const list = meanders(board).filter(m => targetIds.has(m.id));
    if (!list.length) return {add: [], remove: [], modify: [], meanders: {set: [], remove: []}};
    if (opts.keepCopper) return {add: [], remove: [], modify: [], meanders: {set: [], remove: list.map(m => m.id)}};
    const shadow = {...board, items: (board.items || []).map(i => i.kind === "track" ? {...i, points: i.points.map(p => [...p])} : i)};
    const byId = new Map(shadow.items.map(i => [i.id, i]));
    const trackers = {add: new Map(), remove: new Set(), modify: new Map(), meanderSet: new Map(), meanderRemove: new Set()};
    for (const def of list) {
      const curDef = trackers.meanderSet.get(def.id) || def;
      stripMeanderOnShadow(shadow, curDef, byId, null, trackers);
      trackers.meanderSet.delete(def.id);
      trackers.meanderRemove.add(def.id);
    }
    const set = finalizeMeanderSigs(shadow, opts.defs || new Map(), [...trackers.meanderSet.values()]);
    return {add: [...trackers.add.values()], remove: [...trackers.remove], modify: [...trackers.modify.values()],
      meanders: {set, remove: list.map(m => m.id)}};
  }
  // Tune every short member of every group (or of `keys`). Members of a pair that are
  // both short are tuned together; pair skew is fixed with intra-pair bumps.
  function autoTune(board, defs, o = {}) {
    const t0 = now();
    const index = obstacles(board, defs, {}), fixed = [], failed = [], phase = [];
    const trackers = {add: new Map(), remove: new Set(), modify: new Map(), meanderSet: new Map(), meanderRemove: new Set()};
    // Tune against a shadow copy whose tracks take each plan as it is made. A fixed revision
    // keeps the shadow's net cache: every net is tuned once and other nets do not change.
    const shadow = {...board, rules: globalThis.WaffleRules?.effective?.(board) ?? board.rules,
      items: (board.items || []).map(i => i.kind === "track" ? {...i, points: i.points.map(p => [...p])} : i)}, byId = new Map(shadow.items.map(i => [i.id, i]));
    const mergeMod = m => {
      if (trackers.add.has(m.id)) trackers.add.set(m.id, {...trackers.add.get(m.id), ...m.set});
      else trackers.modify.set(m.id, m);
      const t = byId.get(m.id); if (t) t.points = m.set.points;
    };
    const done = new Set(), rev = {}, kept = new Set();
    o = {...o, revision: rev, kept};
    // The meanders tuning may take apart: not those with a locked track.
    const free = meanders(board).filter(m => !meanderItems(board, m).some(i => Waffle.locks.is(i)));
    const evaluated = evaluate(board, defs, {...o, revision: undefined});
    // A generated pair class also lists pairs from explicitly timed groups.
    // Satisfy those time constraints before marking their nets done.
    evaluated.sort((a, b) => Number(b.basis === "delay") - Number(a.basis === "delay"));
    for (const g of evaluated) {
      if (o.keys && !o.keys.includes(g.key)) continue;
      const byDelay = g.basis === "delay", rate = byDelay ? delayRates(board, defs, o) : null;
      const perMm = t => byDelay ? rate(t.net, t.layer, t.width) : 1;
      for (const p of g.pairs || []) {
        const a = g.members.find(m => m.nets[0] === p.positive), b = g.members.find(m => m.nets[0] === p.negative);
        if (!a || !b || done.has(p.positive) || done.has(p.negative)) continue;
        done.add(p.positive); done.add(p.negative);
        if (a.unrouted || b.unrouted) { failed.push({group: g.name, name: p.name, reason: "Pair is not fully routed"}); continue; }
        const ptol = byDelay ? g.pairDelayTolerance : g.pairTolerance ?? 0.127;
        const groupTol = byDelay ? g.delayTolerance : g.tolerance, tol = Math.min(g.tolerance / 2, o.tolerance ?? 0.02);
        const startP = byDelay ? a.delay : a.length, startN = byDelay ? b.delay : b.length;
        let vp = startP, vn = startN, added = 0;
        const want = byDelay ? g.targetDelay : clampRule(board, p.positive, g.target);
        const pr = pairRule(board, p.name);
        const existingPair = free.filter(m => m.kind === "pair" && ((m.net === p.positive && m.partner === p.negative) || (m.net === p.negative && m.partner === p.positive)));
        const existingSkew = free.filter(m => m.kind === "skew" && (m.net === p.positive || m.net === p.negative));
        const pairNeedsRetune = (existingPair.length || existingSkew.length) &&
          (Math.min(vp, vn) < want - groupTol || Math.max(vp, vn) > want + groupTol || Math.abs(vp - vn) > ptol || o.retune);
        let pairSnap = null;
        if (pairNeedsRetune) {
          pairSnap = saveShadow(shadow, byId, trackers, [...existingPair, ...existingSkew].flatMap(m => meanderItems(shadow, m)));
          const strippedPair = new Map();
          for (const m of [...existingPair, ...existingSkew]) strippedPair.set(m.id, stripMeanderOnShadow(shadow, trackers.meanderSet.get(m.id) || m, byId, index, trackers));
          invalidate(shadow, [p.positive, p.negative]);
          vp = byDelay ? netLength(shadow, defs, p.positive, o).delay : netLength(shadow, defs, p.positive, o).length;
          vn = byDelay ? netLength(shadow, defs, p.negative, o).delay : netLength(shadow, defs, p.negative, o).length;
          for (const m of existingPair) {
            const curM = trackers.meanderSet.get(m.id) || m;
            const st = strippedPair.get(m.id);
            if (!st?.ok) { trackers.meanderRemove.add(m.id); trackers.meanderSet.delete(m.id); continue; }
            const tr0 = st.track;
            const needMm = Math.min((want - vp) / (tr0 ? perMm(tr0) : 1), (want - vn) / (tr0 ? perMm(tr0) : 1));
            const r = retuneOneOnShadow(shadow, defs, index, byId, trackers, curM, {...o, tolerance: tol, needOverride: Math.max(0, needMm), preStripped: st});
            if (r.addedP != null && (r.addedP > 0 || r.addedN > 0)) {
              const t0m = byId.get(r.def?.source?.trackId), t1m = byId.get(r.def?.source?.partnerTrackId);
              vp += r.addedP * (t0m ? perMm(t0m) : 1); vn += r.addedN * (t1m ? perMm(t1m) : 1);
              added += r.addedP + r.addedN;
            } else if (!r.ok && !r.collapsed) {
              trackers.meanderRemove.add(m.id); trackers.meanderSet.delete(m.id);
            }
          }
          for (const m of existingSkew) { trackers.meanderRemove.add(m.id); trackers.meanderSet.delete(m.id); }
        }
        if (Math.min(vp, vn) < want - groupTol && Math.max(vp, vn) < want) {
          const need = (t, u) => Math.min((want - vp) / perMm(t), (want - vn) / perMm(u));
          const r = tunePairNets(shadow, defs, index, p.positive, p.negative, need, {...o, tolerance: tol});
          if (r) {
            for (const m of r.modify) mergeMod(m);
            r.tracks.forEach((t, i) => index.replace(t.id, t, r.modify[i].set.points));
            vp += r.addedP * perMm(r.tracks[0]); vn += r.addedN * perMm(r.tracks[1]);
            added += r.addedP + r.addedN;
            if (r.meander) trackers.meanderSet.set(r.meander.id, r.meander);
          }
        }
        if (o.phase) {
          // Static phase matching: compensate skew near each bend that creates it.
          const po = typeof o.phase === "object" ? o.phase : {};
          const ph = phaseNets(shadow, defs, index, p.positive, p.negative, {...po, kept, tolerance: po.tolerance ?? Math.min(g.pairTolerance / 2, 0.025), maxUncoupled: pr?.maxUncoupled, rounding: o.rounding});
          for (const m of ph.modify) mergeMod(m);
          if (byDelay) {
            vp = netLength(shadow, defs, p.positive).delay;
            vn = netLength(shadow, defs, p.negative).delay;
          } else { vp += ph.addedP; vn += ph.addedN; }
          added += ph.addedP + ph.addedN;
          phase.push({group: g.name, name: p.name, sites: ph.sites, bumps: ph.bumps, maxError: ph.maxError, ok: ph.ok, unfixed: ph.unfixed, markers: ph.markers});
        }
        const skew = Math.abs(vp - vn), shortNet = vp < vn ? p.positive : p.negative, longNet = shortNet === p.positive ? p.negative : p.positive;
        if (skew > Math.min(ptol / 2, groupTol / 2) && (g.withinPair || Math.min(vp, vn) < want - groupTol)) {
          const need = t => Math.min(skew, Math.max(0, want - Math.min(vp, vn))) / perMm(t);
          const r = skewNets(shadow, defs, index, shortNet, longNet, need, {...o, maxUncoupled: pr?.maxUncoupled, tolerance: Math.min((g.pairTolerance ?? .127) / 4, 0.01)});
          if (r) {
            for (const m of r.modify) mergeMod(m);
            index.replace(r.tracks[0].id, r.tracks[0], r.modify[0].set.points);
            if (shortNet === p.positive) vp += r.added * perMm(r.tracks[0]); else vn += r.added * perMm(r.tracks[0]);
            added += r.added;
            if (r.meander) trackers.meanderSet.set(r.meander.id, r.meander);
          }
        }
        const worst = Math.max(Math.abs(vp - want), Math.abs(vn - want));
        if (worst <= groupTol + 1e-6 && (!g.withinPair || Math.abs(vp - vn) <= ptol + 1e-6)) fixed.push({group: g.name, name: p.name, added});
        else {
          if (pairSnap && added <= 1e-6 && !existingPair.every(m => trackers.meanderRemove.has(m.id) && Math.min(vp, vn) >= want - groupTol)) {
            restoreShadow(shadow, byId, index, trackers, pairSnap, [p.positive, p.negative]);
          }
          failed.push({group: g.name, name: p.name, reason: "Pair target error " + worst.toFixed(3) + ", skew " + Math.abs(vp - vn).toFixed(3) + (byDelay ? " ps" : " mm") + " after tuning"});
        }
      }
      const inXs = new Map();
      for (const m of g.members) if (m.kind === "xsignal") for (const n of m.nets) inXs.set(n, m.name);
      for (const m of g.members) {
        if (done.has(m.nets[0])) continue;
        if (m.status === "pass" && !o.retune || m.status === "skew") continue;
        if (m.kind === "net" && inXs.has(m.nets[0])) { failed.push({group: g.name, name: m.name, reason: "Also part of xSignal " + inXs.get(m.nets[0]) + " in this group; tune the xSignal instead."}); continue; }
        if (m.status === "unrouted") { failed.push({group: g.name, name: m.name, reason: m.note}); continue; }
        // An xSignal is tuned once, whichever group lists it (a rule group and a net class group may both).
        if (m.kind === "xsignal" && m.nets.some(n => done.has(n))) continue;
        const net = m.kind === "xsignal" ? longestNet(shadow, defs, m.nets) : m.nets[0];
        if (!net || done.has(net)) continue;
        const existingSingle = free.filter(d => d.kind === "single" && d.net === net);
        if ((m.status === "long" || m.status === "length" && m.delta > 0) && !existingSingle.length) {
          failed.push({group: g.name, name: m.name, reason: "Longer than the target; reroute it or raise the target."}); continue;
        }
        if (m.kind === "xsignal") for (const n of m.nets) done.add(n);
        const netTarget = m.kind === "xsignal" ? (m.lengthTarget ?? g.target) : clampRule(board, net, m.lengthTarget ?? g.target);
        const tolSingle = Math.min(g.tolerance / 2, o.tolerance ?? 0.02);
        let retunedAdded = 0, netSnap = null;
        if (existingSingle.length) {
          netSnap = saveShadow(shadow, byId, trackers, existingSingle.flatMap(d => meanderItems(shadow, d)));
          const strippedSingle = new Map();
          for (const d of existingSingle) strippedSingle.set(d.id, stripMeanderOnShadow(shadow, trackers.meanderSet.get(d.id) || d, byId, index, trackers));
          invalidate(shadow, [net]);
          const strippedLen = netLength(shadow, defs, net, o);
          const curVal = byDelay ? strippedLen.delay : strippedLen.length + (m.kind === "xsignal" ? m.length - netLength(board, defs, net, o).length : 0);
          const wantVal = byDelay ? g.targetDelay : netTarget;
          const groupTolVal = byDelay ? g.delayTolerance : g.tolerance;
          if (curVal > wantVal + groupTolVal) {
            restoreShadow(shadow, byId, index, trackers, netSnap, [net]);
            done.add(net);
            failed.push({group: g.name, name: m.name, reason: "Longer than the target; reroute it or raise the target."});
            continue;
          }
          let remNeed = wantVal - curVal;
          for (const d of existingSingle) {
            const curD = trackers.meanderSet.get(d.id) || d;
            const st = strippedSingle.get(d.id);
            if (!st?.ok) { trackers.meanderRemove.add(d.id); trackers.meanderSet.delete(d.id); continue; }
            const trD = st.track;
            const per = byDelay && trD ? perMm(trD) : 1;
            const rr = retuneOneOnShadow(shadow, defs, index, byId, trackers, curD, {
              ...o, tolerance: tolSingle / per, needOverride: Math.max(0, remNeed / per),
              preStripped: st, ...(byDelay ? {} : {target: netTarget})
            });
            if (rr.added > 0) { remNeed -= rr.added * per; retunedAdded += rr.added; }
            else if (!rr.ok && !rr.collapsed) { trackers.meanderRemove.add(d.id); trackers.meanderSet.delete(d.id); }
          }
        }
        const curMeasure = netLength(shadow, defs, net, o);
        const curTotal = byDelay ? curMeasure.delay : curMeasure.length + (m.kind === "xsignal" ? m.length - netLength(board, defs, net, o).length : 0);
        const wantTotal = byDelay ? g.targetDelay : netTarget;
        const remAfter = wantTotal - curTotal;
        if (remAfter <= (byDelay ? g.delayTolerance / 2 : tolSingle / 2)) {
          done.add(net);
          fixed.push({group: g.name, name: m.name, added: retunedAdded});
          continue;
        }
        const r = tuneNet(shadow, defs, net, {...o, target: netTarget, currentOffset: m.kind === "xsignal" ? m.length - netLength(board, defs, net, o).length : 0,
          tolerance: tolSingle, index,
          ...(byDelay ? {extraDelay: remAfter, delayTolerance: g.delayTolerance / 2, delayRates: rate} : {})});
        done.add(net);
        if (r.plan) {
          for (const mod of r.plan.modify) mergeMod(mod);
          for (const md of r.plan.meanders?.set || []) trackers.meanderSet.set(md.id, md);
        }
        if (r.ok) fixed.push({group: g.name, name: m.name, added: retunedAdded + r.added});
        else {
          if (netSnap && retunedAdded <= 1e-6 && r.added <= 1e-6) restoreShadow(shadow, byId, index, trackers, netSnap, [net]);
          failed.push({group: g.name, name: m.name, reason: r.reason, shortfall: r.shortfall});
        }
      }
    }
    // A single group command promises a complete match. Measure the proposed copper
    // again, including physical Length rules and xSignals, before returning its edit.
    if (o.requireAll) {
      if (!failed.length) {
        const check = {...o, revision: {}};
        for (const g of groups(shadow, defs, check)) {
          if (o.keys && !o.keys.includes(g.key)) continue;
          for (const m of evaluateGroup(shadow, defs, g, check).members) {
            if (m.status !== "pass") failed.push({group: g.name, name: m.name, reason: m.note});
          }
        }
      }
      if (failed.length) {
        trackers.add.clear(); trackers.remove.clear(); trackers.modify.clear();
        trackers.meanderSet.clear(); trackers.meanderRemove.clear(); fixed.length = 0;
      }
    }
    const set = finalizeMeanderSigs(shadow, defs, [...trackers.meanderSet.values()]);
    return {plan: {add: [...trackers.add.values()], remove: [...trackers.remove], modify: [...trackers.modify.values()],
      meanders: {set, remove: [...trackers.meanderRemove]}}, fixed, failed, phase, locked: [...kept], ms: (now()) - t0};
  }
  // A group target moved inside the member's own Length rule window.
  function clampRule(board, net, target) {
    const lr = lengthRule(board, net); if (!lr) return target;
    return Math.min(lr.max ?? Infinity, Math.max(lr.min, target));
  }
  function longestNet(board, defs, nets) {
    let best = null, bl = -1;
    for (const n of nets || []) { const c = candidateSegments(board, defs, n)[0]; if (c && c.length > bl) { bl = c.length; best = n; } }
    return best;
  }
  function csv(evaluated) {
    // Same rule as WaffleBOM.csvCell: text a spreadsheet would evaluate as a formula gets a leading ' (numbers pass).
    const q = v => { let s = String(v ?? ""); if (/^[=+\-@\t\r]/.test(s) && !/^[-+]?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(s)) s = "'" + s; return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const lines = [["Group", "Member", "Kind", "Length (mm)", "Target (mm)", "Delta (mm)", "Delay (ps)", "Vias", "Status", "Note", "Target (ps)", "Delta (ps)"].join(",")];
    for (const g of evaluated) for (const m of g.members) {
      const timed = g.basis === "delay";
      lines.push([g.name, m.name, m.kind, m.length.toFixed(4), timed ? "" : g.target.toFixed(4), timed ? "" : m.delta.toFixed(4), m.delay.toFixed(1),
        m.vias, m.status, m.note, timed ? g.targetDelay.toFixed(4) : "", timed ? m.deltaDelay.toFixed(4) : ""].map(q).join(","));
    }
    return lines.join("\n") + "\n";
  }

  // ------------------------------------------------------------------ manager dialog
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  function button(text, fn, title) { return WaffleUI.nativeButton(text, fn, null, title, {variant: "quiet", size: "sm"}); }
  globalThis.WaffleI18n?.scope?.(".length-dialog, .length-properties", ["tuning"]);
  // A number with its unit inside the box; the input is .input of the returned node.
  function unitField(K, label, unit, value) {
    const box = K.field({value: value ?? "", unit, label});
    box.input = box.querySelector("input");
    return box;
  }
  function miterInput(K, value) {
    const box = unitField(K, "Mitre", "%", String(Math.round(100 * (value ?? .5)))), input = box.input;
    input.type = "number"; input.dataset.numericUnit = "%"; input.min = "0"; input.max = "100"; input.step = "any"; input.required = true;
    return box;
  }
  // A field's error replaces its help in the row (.ui-prop-error) until the next edit.
  function fieldError(input, message) {
    const row = input.closest(".ui-prop-row"), line = el("span", message, "ui-prop-error");
    input.setAttribute("aria-invalid", "true");
    row.append(line);
    input.addEventListener("input", () => { input.removeAttribute("aria-invalid"); line.remove(); }, {once: true});
    input.focus();
  }
  // The tuner's Tab dialog: the live pattern's settings, applied with Apply.
  async function properties(options, {unit, apply, closed}) {
    const K = await WaffleLazy.need("WaffleUIKit"), fields = {}, rows = [];
    function field(label, key, choices) {
      let box;
      if (choices) box = fields[key] = K.select(choices.map(c => [c.value, c.label]), {value: String(options[key] ?? (key === "sides" ? 1 : 0)), label});
      else if (key === "miter") { box = miterInput(K, options.miter); fields[key] = box.input; }
      else {
        box = unitField(K, label, unit, options[key] == null ? "" : String(globalThis.Waffle.units.value(options[key], unit)));
        fields[key] = box.input; box.input.dataset.unit = unit;
      }
      rows.push(K.propRow(label, box));
    }
    field("Pattern", "style", options.styles);
    if (!options.phase) field("Sides", "sides", [{value: "1", label: "One-sided"}, {value: "2", label: "Two-sided"}]);
    const lengths = options.phase ? [["distance", "Compensation distance"], ["tolerance", "Tolerance"]] :
      [["target", "Target length"], ["tolerance", "Tolerance"], ["amplitude", "Amplitude"], ["gap", "Gap"]];
    for (const [key, label] of lengths) field(label, key);
    if (!options.phase) field("Mitre", "miter");
    if (options.roundings) field("Rounding", "rounding", options.roundings);
    const sync = () => {
      const st = fields.style.value;
      if (fields.sides) fields.sides.disabled = !supportsSides(st);
      if (fields.miter) fields.miter.disabled = !supportsMiter(st);
      if (fields.rounding) fields.rounding.disabled = !supportsRounding(st);
    };
    fields.style.onchange = sync; sync();
    const submit = () => {
      const next = {style: fields.style.value};
      if (fields.sides) next.sides = +fields.sides.value;
      if (fields.miter && !fields.miter.disabled) next.miter = fields.miter.valueAsNumber / 100;
      if (fields.rounding) next.rounding = +fields.rounding.value;
      for (const [key] of lengths) {
        const text = fields[key].value.trim();
        if (!text) continue;
        const value = globalThis.Waffle.units.parse(text, unit);
        if (!Number.isFinite(value) || value < 0 || (!value && (options.phase || ["amplitude", "gap"].includes(key)))) {
          fieldError(fields[key], "Enter a positive length, such as 0.25 mm or 10 mil.");
          return false;
        }
        next[key] = value;
      }
      apply(next);
    };
    // A form, as on main: one Enter after typing a number applies it.
    WaffleShell.dialog({title: "Length tuning properties", size: "small", labelWidth: 120, className: "length-properties", body: rows, form: true,
      initialFocus: fields.style, onClose: closed,
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Apply", role: "primary", run: submit}]});
  }
  const STATUS = {pass: "Pass", short: "Short", long: "Long", unrouted: "Unrouted", length: "Length rule", skew: "Pair skew"};
  const KINDS = {matched: "Matched Lengths rule", delay: "Matched Delays rule", pairs: "Differential pairs", class: "Net class", custom: "Group"};
  const TONES = {pass: "success", short: "warning", skew: "warning", long: "danger", length: "danger", unrouted: "danger"};
  // A number and its unit, a non-breaking space between them; the sign of a difference with a true minus.
  const amount = (value, prec, unit, signed) => (signed && value >= 0 ? "+" : "") + value.toFixed(prec).replace("-", "−") + " " + unit;
  // A table of rows under a section head: headers (a number column is [label, true]) and its cells.
  function table(headers, rows) {
    const t = el("table", null, "ui-table"), head = el("tr"), body = el("tbody");
    for (const h of headers) { const [label, number] = [].concat(h), th = el("th", label); if (number) th.className = "is-number"; head.append(th); }
    const thead = el("thead"); thead.append(head);
    body.append(...rows); t.append(thead, body);
    return t;
  }
  const hidden = text => { const th = el("th"); th.append(el("span", text, "visually-hidden")); return th; };
  function cell(text, number, title) { const td = el("td", text); if (number) td.className = "is-number"; if (title) td.title = title; return td; }
  // The section head's muted meta before its actions (kind, target, result).
  const meta = text => el("span", text, "ui-split-meta");
  async function open(ctx) {
    const board = ctx.doc?.kind === "pcb" ? ctx.doc : ctx.project?.documents?.find(d => d.kind === "pcb");
    if (!board) { ctx.info?.("Open a board layout first."); return; }
    const K = await WaffleLazy.need("WaffleUIKit"), defs = ctx.defs;
    if (ctx.isCurrent?.() === false) return;
    const search = el("input", null, "ui-field"); search.type = "search"; search.placeholder = "Filter nets or groups"; search.setAttribute("aria-label", "Filter nets or groups");
    const style = K.select(Object.entries(STYLE_NAMES), {label: "Pattern"});
    const amp = unitField(K, "Amplitude", "mm", "1.0"), gap = unitField(K, "Gap", "mm", "0.3");
    for (const field of [amp.input, gap.input]) {
      Object.assign(field, {type: "number", step: "any", min: "0"}); field.dataset.numericUnit = "mm";
      field.oninput = () => field.setCustomValidity(field.valueAsNumber === 0 ? "Enter a positive length." : "");
    }
    amp.input.value = "1.0"; gap.input.value = "0.3";
    const vias = K.checkbox("Via length", {checked: true}), viaBox = vias.querySelector("input");
    const rounding = K.select(ROUNDINGS.map(v => [v, v + " %"]), {label: "Rounding"}); rounding.title = "Corner rounding of sawtooth teeth, 0–50 % in 5 % steps";
    const miter = miterInput(K, .5), sided = K.select([["1", "One-sided"], ["2", "Two-sided"]], {label: "Sides"});
    const syncPattern = () => { rounding.disabled = !supportsRounding(style.value); sided.disabled = !supportsSides(style.value); miter.input.disabled = !supportsMiter(style.value); };
    style.addEventListener("change", syncPattern); syncPattern();
    const phase = K.checkbox("Phase match pairs"), phaseBox = phase.querySelector("input");
    phase.title = "Static phase matching: compensate each pair's skew near the bend that creates it";
    // Two columns of rows, filled across: Pattern beside Amplitude, Sides beside Gap, Mitre beside Rounding.
    const pattern = el("div", null, "length-pattern");
    pattern.append(...[["Pattern", style], ["Amplitude", amp], ["Sides", sided], ["Gap", gap], ["Mitre", miter], ["Rounding", rounding]].map(([label, control]) => K.propRow(label, control)));
    const disposeQF = globalThis.WaffleLazy?.queryFilter?.(search, {domain: "nets", project: () => ctx.project || globalThis.WaffleNavHost?.project?.(), doc: () => board, onReady: () => paint(), onAccept: () => paint()});
    const head = K.section("Meander pattern", {}, pattern);
    const report = el("div"); report.setAttribute("aria-live", "polite");
    let evaluated = [], evalCache = null, placedCache = null, searchTimer = 0, d = null, body = [], status = "";
    const opts = () => ({vias: viaBox.checked, revision: ctx.revision?.()});
    const cacheKey = () => (ctx.revision?.() ?? board.items?.length ?? 0) + "|" + viaBox.checked;
    const clearEvalCache = () => { evalCache = null; placedCache = null; };
    function locate(m) { if (!m.id) return; d.close(); ctx.locate?.(m.id, m.at); }
    // The result of a tune or a meander edit: a sentence and the members it could not fix.
    function say(text, failures) {
      const body = el("div"); body.append(el("p", text));
      if (failures.length) { const ul = el("ul"); for (const f of failures.slice(0, 60)) ul.append(el("li", f)); body.append(ul); }
      report.replaceChildren(K.notice({tone: failures.length ? "warning" : undefined, text: body}));
    }
    const targets = button("Set group targets", () => { ctx.edit(() => setTargetFromLongest(board, defs, null, opts()), undefined, targetsHint(board)); invalidate(board); paint(); }, "Use the longest length or slowest delay in each group");
    const tuneAll = button("Auto-tune all", () => runTune(null));
    function paint() {
      const ck = cacheKey();
      if (!evalCache || evalCache.key !== ck) {
        evaluated = evaluate(board, defs, opts());
        evalCache = {key: ck, data: evaluated};
      } else {
        evaluated = evalCache.data;
      }
      targets.disabled = tuneAll.disabled = !evaluated.length;
      const action = document.activeElement?.getAttribute("data-group-action");
      const focusGroup = action && document.activeElement.closest("[data-group]")?.dataset.group;
      const rawQ = search.value.trim(), q = rawQ.toLowerCase(), list = [];
      let focus = null;
      const qf = rawQ ? globalThis.WaffleQueryFilter?.compile?.(rawQ, ctx.project || globalThis.WaffleNavHost?.project?.(), board, {defs, domain: "nets"}) : null;
      const useQuery = !!(qf && (qf.mode === "query" || qf.mode === "error"));
      let visible = 0, members = 0, fails = 0;
      for (const g of evaluated) {
        const rows = g.members.filter(m => {
          if (!rawQ) return true;
          if (useQuery) return (m.nets?.length ? m.nets : [m.name]).some(n => qf.matchesNet(n));
          return g.name.toLowerCase().includes(q) || m.name.toLowerCase().includes(q);
        });
        if (!rows.length) continue;
        visible++; members += rows.length; fails += rows.filter(m => m.status !== "pass").length;
        const timed = g.basis === "delay", unit = timed ? "ps" : "mm", prec = timed ? 2 : 3;
        const target = timed ? g.targetDelay : g.target, tolerance = timed ? g.delayTolerance : g.tolerance;
        const fromMax = button(timed ? "Target from slowest" : "Target from longest", () => { ctx.edit(() => setTargetFromLongest(board, defs, [g.key], opts()), undefined, targetsHint(board)); invalidate(board); clearEvalCache(); paint(); }, "Store this group's largest measured value as its target");
        const tuneGroup = button("Tune group", () => runTune([g.key]), "Add patterns to every short member of this group");
        fromMax.dataset.groupAction = "target"; tuneGroup.dataset.groupAction = "tune";
        const trs = rows.slice(0, 400).map(m => {
          const row = el("tr"); row.dataset.status = m.status;
          const name = el("td"); name.append(el("span", m.name)); if (m.kind === "xsignal") name.append(el("small", " xSignal · " + m.nets.join(" → ")));
          const layers = Object.entries(m.layers).map(([k, v]) => k + " " + v.toFixed(2)).join(", ");
          const st = el("td"), badge = K.badge(STATUS[m.status] || m.status, TONES[m.status]); badge.dataset.status = m.status;
          if (m.note) badge.title = m.note;
          st.append(badge);
          const loc = el("td"), acts = el("span", null, "ui-row-actions"); acts.dataset.reveal = "";
          acts.append(K.iconButton("locate", "Show " + m.name + " on the board", {size: "sm", run: () => locate(m)})); loc.append(acts);
          row.append(name, cell(m.unrouted ? "—" : amount(m.length, 3, "mm"), true, layers + (m.mode === "total" ? " · total routed copper" : "")),
            cell(m.unrouted ? "—" : amount(timed ? m.deltaDelay : m.delta, prec, unit, true), true), cell(m.unrouted ? "—" : amount(m.delay, 2, "ps"), true),
            cell(String(m.vias), true), st, loc);
          return row;
        });
        const tbl = table(["Member", ["Length", true], ["Δ target", true], ["Delay", true], ["Vias", true], "Status"], trs);
        tbl.querySelector("thead tr").append(hidden("Locate"));
        const box = K.section(g.name, {actions: [meta((KINDS[g.kind] || "Group") + " · target " + amount(target, prec, unit) + " ±" + amount(tolerance, prec, unit) + " · " + (g.fails ? g.fails + " failing" : "all pass")), fromMax, tuneGroup]}, tbl);
        box.dataset.group = g.key;
        if (rows.length > 400) box.append(el("p", "Showing 400 of " + rows.length + " members. Filter to narrow the list.", "ui-section-note"));
        list.push(box);
        if (focusGroup === g.key) focus = action === "tune" ? tuneGroup : fromMax;
      }
      const applyMeanderEdit = (p, label, okMsg) => {
        report.replaceChildren();
        const changed = hasPlanChanges(p);
        if (changed) {
          const touched = touchedOf(board, p);
          if (ctx.edit(() => applyPlan(board, p, touched), label, planHint(board, touched)) === false) return;
          invalidate(board);
          clearEvalCache();
          paint();
        }
        if (p?.failed?.length || !changed) {
          const msg = p?.failed?.[0]?.reason || "No meander changes could be applied.";
          say(msg, (p?.failed || []).map(f => (f.name || f.id) + ": " + f.reason));
          ctx.info?.(msg);
        } else if (okMsg) ctx.info?.(okMsg);
      };
      if (!placedCache || placedCache.key !== ck) {
        placedCache = {key: ck, data: meanderStatus(board, defs, {project: ctx.project})};
      }
      const allPlaced = placedCache.data;
      const placed = allPlaced.filter(m => {
        if (!rawQ) return true;
        if (useQuery) return [m.net, m.partner].filter(Boolean).some(n => qf.matchesNet(n));
        return m.name.toLowerCase().includes(q) || m.net.toLowerCase().includes(q) ||
          (m.partner && m.partner.toLowerCase().includes(q)) || (STYLE_NAMES[m.style] || m.style || "").toLowerCase().includes(q);
      });
      if (placed.length) {
        const sub = placed.length === allPlaced.length
          ? placed.length + " editable tuning object" + (placed.length === 1 ? "" : "s")
          : placed.length + " of " + allPlaced.length + " editable tuning object" + (allPlaced.length === 1 ? "" : "s");
        const regenerate = button("Regenerate all", () => {
          const ids = placed.map(x => x.id);
          applyMeanderEdit(retune(board, defs, ids, {project: ctx.project}), "Regenerate meanders", "Regenerated placed meanders");
        }, "Regenerate all visible placed meanders");
        const trs = placed.map(m => {
          const r = el("tr"), stTd = el("td"), actTd = el("td"), acts = el("span", null, "ui-row-actions"); acts.dataset.reveal = "";
          stTd.append(K.badge(m.stale ? "Stale" : "Up to date", m.stale ? "warning" : "success"));
          acts.append(
            K.button("Regenerate", {size: "sm", run: () => applyMeanderEdit(retune(board, defs, [m.id], {project: ctx.project}), "Regenerate meander", "Regenerated meander")}),
            K.button("Remove", {size: "sm", run: () => applyMeanderEdit(removeMeanderPlan(board, [m.id]), "Remove meander", "Meander removed")}));
          actTd.append(acts);
          r.append(cell(m.name), cell(m.partner ? m.net + " / " + m.partner : m.net), cell(STYLE_NAMES[m.style] || m.style),
            cell(amount(m.added || 0, 3, "mm"), true), stTd, actTd);
          return r;
        });
        const tbl = table(["Meander", "Net", "Style", ["Added", true], "Status"], trs);
        tbl.querySelector("thead tr").append(hidden("Actions"));
        list.push(K.section("Placed meanders", {actions: [meta(sub), regenerate]}, tbl));
      }
      if (!list.length) list.push(K.section("Length groups", {}, K.empty({text: q ? "No matching nets." : "No length groups. Add Matched Lengths rules, differential pairs, net classes or xSignals to compare lengths."})));
      // Each group is a section of the body, so sections keep the library's spacing.
      body = [head, ...list, report];
      status = visible + " group" + (visible === 1 ? "" : "s") + " · " + members + " members · " + (fails ? fails + " failing" : "all within tolerance");
      d?.update({body, status});
      focus?.focus();
    }
    async function runTune(keys) {
      const fields=globalThis.WaffleNumericFields;
      if(fields?.pending(d) && !await fields.flush(d))return;
      for (const field of [amp.input, gap.input, miter.input]) if (!field.disabled && !field.reportValidity()) return;
      const res = autoTune(board, defs, {...opts(), keys, requireAll: !!keys, style: style.value, amplitude: +amp.input.value || undefined, gap: +gap.input.value || undefined,
        sides: +sided.value, miter: miter.input.valueAsNumber / 100, rounding: +rounding.value || 0, ...(phaseBox.checked ? {phase: {tolerance: .025, distance: 5}} : {})});
      const touched = touchedOf(board, res.plan);
      const netCount = new Set(touched.map(i => i.net)).size;
      if (hasPlanChanges(res.plan) && ctx.edit(() => applyPlan(board, res.plan, touched), "Tune matched group", planHint(board, touched)) === false) return;
      invalidate(board);
      clearEvalCache();
      const result = keys && res.failed.length ? "Group unchanged" + Waffle.locks.kept(res.locked.length) + "." : "Tuned " + netCount + " net" + (netCount === 1 ? "" : "s") + Waffle.locks.kept(res.locked.length) + " in " + res.ms.toFixed(0) + " ms.";
      say(result + (res.failed.length ? " " + res.failed.length + " could not be fixed:" : ""), res.failed.map(f => f.group + " · " + f.name + ": " + f.reason));
      paint();
    }
    search.oninput = () => {
      clearTimeout(searchTimer);
      if (globalThis.WaffleQueryFilter?.looksLikeQuery?.(search.value)) searchTimer = setTimeout(paint, 90);
      else paint();
    };
    viaBox.onchange = () => { clearEvalCache(); paint(); };
    paint();
    const exportCsv = async () => { try { await ctx.exportFile?.((board.name || "board") + " lengths.csv", csv(evaluated)); } catch (e) { ctx.info?.(e.message); } return false; };
    // Enter in a field changes it, never closes the manager.
    d = WaffleShell.dialog({title: "Length tuning", size: "large", labelWidth: 120, className: "length-dialog", scope: "project",
      toolbar: [WaffleUI.searchField(search), vias, phase, "->", targets, tuneAll],
      body, status,
      actions: [{label: "Export CSV", role: "utility", run: exportCsv}, {label: "Close", role: "primary", default: false}],
      onClose: () => { clearTimeout(searchTimer); disposeQF?.(); }});
    return d;
  }

  function matchPhase(doc, defs, {rounding, edit, info}) {
    const result = autoTune(doc, defs, {phase: {tolerance: .025, distance: 5}, rounding});
    if (result.plan.modify.length || result.plan.add?.length || result.plan.remove?.length) edit(() => applyPlan(doc, result.plan), undefined, planHint(doc, planIds(result.plan)));
    const bumps = result.phase.reduce((count, pair) => count + pair.bumps, 0);
    const bad = result.phase.filter(pair => !pair.ok).length;
    info(result.phase.length ? "Static phase matching: " + bumps + " compensation" + (bumps === 1 ? "" : "s") +
      " on " + result.phase.length + " pair" + (result.phase.length === 1 ? "" : "s") +
      (bad ? " · " + bad + " still out of phase" : "") + Waffle.locks.kept(result.locked.length) : "No differential pairs in matched-length groups.");
  }

  function inspector(panel, ctx) {
    const ui = ctx.ui || globalThis.WaffleNavHost?.ui;
    if (!ui) return null;
    const doc = ctx.doc, id = ctx.meanderId, def = meanderById(doc, id);
    if (!def) return null;
    const st = meanderStatus(doc, ctx.defs, {project: ctx.project, ids: [id]})[0];
    const fmt = v => ctx.len ? ctx.len(v) : globalThis.Waffle?.units?.format ? Waffle.units.format(v, ctx.units || "mm") : (+v).toFixed(3) + " mm";
    const applyPatch = (patch, label = "Edit meander") => {
      for (const k of ["amplitude", "gap", "miter", "sides", "rounding", "target"]) {
        if (k in patch && !Number.isFinite(patch[k])) {
          ctx.info?.("Enter a valid number.");
          return false;
        }
      }
      if (ctx.guard && !ctx.guard(meanderItems(doc, def).map(i => i.id), label)) return false;
      const p = retune(doc, ctx.defs, [id], {project: ctx.project, ...patch});
      if (!hasPlanChanges(p)) {
        ctx.info?.(p.failed?.[0]?.reason || "Could not update meander");
        return false;
      }
      const touched = touchedOf(doc, p);
      if (ctx.edit && ctx.edit(() => applyPlan(doc, p, touched), label, planHint(doc, touched)) === false) return false;
      const next = meanderById(doc, id);
      if (next) ctx.select?.(meanderItems(doc, next).map(i => i.id));
      ctx.info?.(p.failed.length ? p.failed[0].reason : label + " applied");
      return true;
    };
    const s = ui.section(panel, def.name || "Meander"), row = (k, v) => ui.row(s, k, v);
    const hasField = typeof ui.field === "function";
    const styleVal = def.params?.style || (def.kind === "skew" ? "sawtooth" : "accordion");
    if (hasField && ctx.meanders?.length > 1 && typeof ctx.selectMeander === "function") {
      ui.field(s, "Meander", id, v => ctx.selectMeander(v), {
        values: ctx.meanders.map(m => [m.id, m.name || (m.net ? m.net + " meander" : m.id)])
      });
    }
    row("Net", def.partner ? def.net + " / " + def.partner : def.net || "");
    if (def.added != null) row("Added length", fmt(def.added));
    if (hasField) {
      if (supportsStyle(def.kind)) {
        ui.field(s, "Pattern", styleVal, v => applyPatch({style: v}, "Change meander pattern"),
          {values: Object.entries(STYLE_NAMES)});
      }
      if (supportsSides(styleVal, def.kind)) {
        ui.field(s, "Sides", String(def.params?.sides || 1), v => applyPatch({sides: Number(v)}, "Change meander sides"),
          {values: [["1", "One-sided"], ["2", "Two-sided"]]});
      }
      ui.field(s, "Amplitude", def.params?.amplitude ?? 1, v => applyPatch({amplitude: v}, "Resize meander amplitude"), {length: true, min: MIN_AMPLITUDE});
      ui.field(s, "Gap", def.params?.gap ?? 0.3, v => applyPatch({gap: v}, "Change meander gap"), {length: true, min: 0.05});
      if (supportsRounding(styleVal, def.kind)) {
        ui.field(s, "Rounding", String(roundingOf(def.params?.rounding)), v => applyPatch({rounding: Number(v)}, "Change meander rounding"),
          {values: ROUNDINGS.map(r => [String(r), r + " %"])});
      } else if (supportsMiter(styleVal, def.kind)) {
        ui.field(s, "Miter (%)", Math.round((def.params?.miter ?? 0.5) * 100), v => applyPatch({miter: Math.max(0, Math.min(1, v / 100))}, "Change meander miter"),
          {number: true, numericUnit: "%", step: 1, min: 0, max: 100});
      }
      if (def.params?.target != null) {
        ui.field(s, "Target", def.params.target, v => applyPatch({target: v}, "Retune meander target"), {length: true, min: 0.01});
      }
    } else {
      row("Pattern", STYLE_NAMES[styleVal] || styleVal || "Accordion");
      if (def.params?.amplitude != null) row("Amplitude", fmt(def.params.amplitude));
      if (def.params?.gap != null) row("Gap", fmt(def.params.gap));
    }
    row("Source", def.source?.origin === "altium" && def.sig == null ? "Altium SmartUnion" : st?.stale ? "Changed — regenerate" : "Up to date");
    const actBtns = [];
    if (ctx.startRetune) {
      actBtns.push(ui.button("Retune…", () => ctx.startRetune(id, def.kind)));
    }
    actBtns.push(
      ui.button("Regenerate", () => applyPatch({}, "Regenerate meander")),
      ui.button("Remove meander", () => {
        if (ctx.guard && !ctx.guard(meanderItems(doc, def).map(i => i.id), "Remove meander")) return;
        const p = removeMeanderPlan(doc, [id]);
        if (!hasPlanChanges(p)) return;
        const touched = touchedOf(doc, p);
        if (ctx.edit && ctx.edit(() => applyPlan(doc, p, touched), "Remove meander", planHint(doc, touched)) === false) return;
        const sel = p.add.length ? p.add.map(i => i.id) : p.modify.length ? p.modify.map(m => m.id) : [];
        ctx.select?.(sel);
        ctx.info?.("Meander removed");
      })
    );
    const acts = typeof ui.actions === "function"
      ? ui.actions(...actBtns)
      : (() => {
          const d = panel?.ownerDocument?.createElement ? Object.assign(panel.ownerDocument.createElement("div"), {className: "inspect-actions"})
            : globalThis.WaffleNavCommon?.el?.("div", null, "inspect-actions") || {append() {}};
          d.append?.(...actBtns);
          return d;
        })();
    s.append(acts);
    return s;
  }

  return Object.freeze({routingIndex, matchPhase, netLength, lengths, netLengths, netNames, invalidate, xSignals, xSignalLength, discoverXSignals, addXSignals,
    tune, tunePair, tuneSkew, tuneNet, autoTune, phaseNets, phaseSession, chainsOf, ROUNDINGS: ROUNDINGS.slice(), roundingOf, applyPlan, planHint, hasPlanChanges, touchedOf, candidateSegments, obstacles, clearanceFor, delayRates, pairPartner, begin, draw,
    meanders, meanderById, meanderOfItem, meanderOfSelection, meandersOfSelection, meandersOfTrack, meanderItems, meanderSignature, meanderStatus, meanderGrips, resizeAt, beginResize, drawSelected, cleanupMeanders, retune, regenerate, removeMeanderPlan, setContextTarget, takeContextTarget, inspector,
    seriesXSignal, matchLength, targetFor, groups, evaluate, evaluateGroup, setTargetFromLongest, csv, open, properties, offset, STYLES: STYLE_NAMES, layerIndex});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleLength;
