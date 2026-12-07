"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleNetIntent && typeof require === "function") require("../insights/net-intent.js");
// Return Path rule: reference plane continuity under high-speed tracks, as DRC violations that
// are navigable on the board, each with a suggested fix. The analysis is si.js (WaffleSI):
// copper on the reference layers under the centre line and both edges of every track piece, and
// the references on each side of every layer-changing via.
//
//   voids         no copper under the track on its nominal reference layer (antipads of the net's
//                 own vias excepted), or only under part of its width
//   splits        the track straddles, or crosses, a boundary between two reference nets
//   layerChange   the references before and after a via differ: the same net on two layers needs
//                 a stitching via within `distance`; different nets need a stitching capacitor
//                 within `capDistance`
// Fixes: suggest(...) proposes a stitching via site (8 directions around the signal via, clear of
// other copper) for a missing return via; splits and voids suggest rerouting or a stitching
// capacitor. A violation carries fix: {kind:"via", net, at, from, to} when a site was found;
// apply(doc, fix) adds the via (one undo step in the UI).
//
//   drc(doc, defs, {R, rules, flag, notes, project}) (rules.js) · suggest(ctx, row) · apply(doc, fix)
globalThis.WaffleReturnPath = (() => {
  const EPS = 1e-6;
  const r3 = v => Math.round(v * 1000) / 1000 + 0;
  const r1 = v => Math.round(v * 10) / 10 + 0;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const POWER = {test: n => !!globalThis.WaffleNetIntent?.isSupply(String(n ?? ""))};
  const COPPER = /^(Top|Bottom|Inner (?:[1-9]\d?|1[01]\d|12[0-6]))$/;
  const isRef = n => globalThis.WaffleStackup ? globalThis.WaffleStackup.isReferenceNet(n) : (typeof n === "string" && n.length > 0 && n !== "(plane)");
  const segDist = globalThis.WaffleGeometry.pointSegmentDistance;
  // A stitching via site near `at`: free of other nets' tracks and holes by `clear`.
  function suggest(ctx, row, o = {}) {
    const via = ctx.vias?.find(v => v.id === row.via), r = o.viaRadius ?? via?.r ?? .3, size = o.viaDiameter ?? .6, clear = o.clearance ?? .2;
    const ring = Math.max(r + size / 2 + clear, Math.min(o.distance ?? 1, r + size + clear) * .9);
    const ref = (row.refsFrom || []).find(a => isRef(a.net) && (row.refsTo || []).some(b => b.net === a.net))?.net;
    if (!ref) return null;
    for (let k = 0; k < 16; k++) {
      const ang = (k % 8) * Math.PI / 4 + (k >= 8 ? Math.PI / 8 : 0), d = k >= 8 ? ring * 1.25 : ring;
      const p = [row.at[0] + d * Math.cos(ang), row.at[1] + d * Math.sin(ang)];
      let ok = true;
      ctx.near?.(p, p, size / 2 + clear + 1, s => { if (ok && s.net !== ref && segDist(p, s.a, s.b) < s.w / 2 + size / 2 + clear) ok = false; });
      if (ok) ctx.holesNear?.(p, size + clear + 1, h => { if (ok && h.net !== ref && dist(h.at, p) < h.r + size / 2 + clear) ok = false; });
      if (ok && o.extraSegs) for (const s of o.extraSegs) if (s.net !== ref && segDist(p, s.a, s.b) < s.w / 2 + size / 2 + clear) { ok = false; break; }
      if (ok && o.extraHoles) for (const h of o.extraHoles) if (h.net !== ref && dist(h.at, p) < h.r + size / 2 + clear) { ok = false; break; }
      if (ok && o.outline && !inside(p, o.outline)) ok = false;
      if (ok) return {kind: "via", net: ref, at: [r3(p[0]), r3(p[1])], diameter: size, from: row.from, to: row.to};
    }
    return null;
  }
  const inside = globalThis.WaffleGeometry.inRing;
  // Add the suggested through via (the caller wraps this in an undo step).
  function apply(doc, fix, o = {}) {
    if (!fix || fix.kind !== "via") throw Error("No stitching via to add.");
    const id = (globalThis.Waffle?.id?.() ?? "via-" + Math.random().toString(36).slice(2, 10));
    const v = {id, kind: "via", net: fix.net, x: fix.at[0], y: fix.at[1], diameter: fix.diameter || .6, drill: o.drill ?? Math.max(.2, (fix.diameter || .6) / 2)};
    doc.items.push(v);
    return v;
  }
  function drc(doc, defs, {rules, flag, notes, project, boardNetsDoc}) {
    const SI = globalThis.WaffleSI;
    if (!SI) { notes.push("Return path checks need the signal integrity module (si.js)."); return; }
    const nets = new Set();
    for (const i of doc.items || []) if (i.kind === "track" && i.net && !POWER.test(i.net)) nets.add(i.net);
    // Nets by the first rule that scopes them; one analysis per rule (its distances).
    const byRule = new Map();
    for (const net of nets) { const r = rules.find(x => x.m1({kind:"net",name:net,net})); if (!r) continue; if (!byRule.has(r)) byRule.set(r, []); byRule.get(r).push(net); }
    for (const [r, list] of byRule) {
      let rep, ctx;
      try {
        ctx = SI.context(doc, defs, {project, boardNetsDoc, returnRadius: r.distance, capRadius: r.capDistance, minVoid: r.minVoid});
        rep = SI.analyze(doc, defs, {context: ctx, nets: list.sort()});
      } catch (e) { notes.push("Return path: " + e.message); continue; }
      const seen = new Set();
      for (const e of rep.events) {
        const isVoid = e.kind === "void" || e.kind === "partial" || e.kind === "no-reference", isSplit = e.kind === "split" || e.kind === "split-crossing";
        if (isVoid && r.voids === false || isSplit && r.splits === false) continue;
        if (isVoid && e.kind !== "no-reference" && (e.length ?? 0) < (r.minVoid ?? 0) - EPS) continue;
        const k = e.kind + e.id + e.ref + Math.round(e.at[0] * 100) + "," + Math.round(e.at[1] * 100); if (seen.has(k)) continue; seen.add(k);
        const fix = isSplit ? "Route over continuous " + (e.from || "reference") + " copper, or place a stitching capacitor between " + (e.from || "the planes") + " and " + (e.to || "the other plane") + " where the track crosses."
          : e.kind === "no-reference" ? "Move the track to a layer next to a plane, or add a plane under it." : "Fill the void on " + e.ref + " under the track, or reroute around it.";
        flag(r, {id: e.id, title: "Net " + e.net + " (" + e.layer + ")", what: isSplit ? "Plane split" : e.kind === "no-reference" ? "No reference plane" : "Reference void",
          detail: e.detail + ". Fix: " + fix, at: e.at, kind: e.kind, reference: e.ref || null, ...(e.length != null ? {actual: e.length} : {})});
      }
      if (r.layerChange !== false) for (const x of rep.returns) {
        if (x.status === "ok") continue;
        const sug = x.kind === "missing-via" ? suggest(ctx, x, {distance: r.distance}) : null;
        const allRefs = [...(x.refsFrom || []), ...(x.refsTo || [])];
        const netNames = [...new Set(allRefs.map(q => q.net).filter(isRef))];
        const unassignedLayers = [...new Set(allRefs.filter(q => !isRef(q.net)).map(q => q.layer))];
        const detail = x.kind === "missing-via" ? "Layer change " + x.from + " → " + x.to + (x.chain ? " (" + x.chain.kind + " vias)" : "") + ": no stitching via or via chain within " + r.distance + " mm. Fix: " + (sug ? "add a " + sug.net + " via at (" + sug.at.join(", ") + ")." : "add a via of the reference net next to the signal via (Tools › Stitching › Return Path Vias).")
          : x.kind === "net-change" ? "Reference changes net at " + x.from + " → " + x.to + " with no stitching capacitor within " + r.capDistance + " mm. Fix: place a capacitor between " + (netNames.join(" and ") || "the reference planes") + " next to the via."
          : x.kind === "unassigned-plane" ? "Layer change " + x.from + " → " + x.to + ": reference plane " + (unassignedLayers.join(" and ") || "layer") + " has no assigned net. Fix: name the plane layer after a board net in the Layer Stack Manager or pour a plane polygon so return-path stitching can be verified."
          : "No reference plane on one side of the layer change " + x.from + " → " + x.to + ".";
        flag(r, {id: x.via, title: "Net " + x.net + " via " + x.from + " → " + x.to, what: "Return path", detail, at: x.at, kind: x.kind, ...(x.status === "warn" ? {severity: "warning"} : {}), ...(sug ? {fix: sug} : {}), ...(x.distance != null ? {actual: x.distance} : {})});
      }
    }
  }

  // ------------------------------------------------------------------ live return-path feedback while routing
  // Lightweight per-revision board cache: indexes only the nominal reference layers touched by the
  // active routing layer (via WaffleSI.copperIndex), keeping per-frame pointer evaluation sub-millisecond.
  const CELL = 2;
  const cellKey = (cx, cy) => cx * 73856093 ^ cy * 19349663;
  const liveCaches = new WeakMap();
  const pourSigOf = doc => {
    const p = doc?.pcbDrawing?.pours;
    if (!p?.length) return "0";
    let h = p.length;
    for (let i = 0; i < p.length; i++) h = Math.imul(h ^ ((p[i].count || 0) + i * 31), 16777619);
    return p.length + ":" + (h >>> 0);
  };
  function liveContext(doc, defs = new Map(), opts = {}) {
    const rev = opts.revision ?? 0, proj = opts.project ?? null, psig = pourSigOf(doc);
    const cached = liveCaches.get(doc);
    if (cached && cached.rev === rev && cached.proj === proj && cached.psig === psig) return cached;
    const St = globalThis.WaffleStackup, SI = globalThis.WaffleSI;
    if (!St || !SI) return null;
    const stack = St.get(doc, defs);
    const keys = stack.layers.filter(St.isCopper).map(l => l.key);
    const order = new Map(keys.map((k, i) => [k, i]));
    const layerOf = new Map(stack.layers.filter(St.isCopper).map(l => [l.key, l]));
    const typeOf = new Map(stack.layers.filter(St.isCopper).map(l => [l.key, l.type]));
    const subs = new Map(St.substacks(stack).map(s => [s.id, s]));
    const spanOf = (a, b) => { const i = order.get(a), j = order.get(b); return i == null || j == null ? [0, keys.length - 1] : [Math.min(i, j), Math.max(i, j)]; };
    const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
    let q = null, rpRules = [], pairs = [];
    try {
      q = globalThis.WaffleRules?.resolver?.(doc, {project: proj}) || null;
      const stored = globalThis.WaffleRules?.stored?.(doc, proj);
      if (stored?.list) rpRules = stored.list.filter(r => r.type === "returnPath" && r.enabled);
      pairs = globalThis.WaffleRules?.diffPairs?.(doc, {project: proj}) || [];
    } catch { /* rules optional */ }
    const pairOf = new Map();
    for (const p of pairs) if (p.positive && p.negative) { pairOf.set(p.positive, {name: p.name, mate: p.negative}); pairOf.set(p.negative, {name: p.name, mate: p.positive}); }
    const vias = [], holes = [], holesByNet = new Map(), caps = [], segs = [], segGrid = new Map(), holeGrid = new Map(), tracksByNet = new Map();
    const push = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
    const addHole = h => {
      holes.push(h); push(holesByNet, h.net, h);
      const k = cellKey(Math.floor(h.at[0] / CELL), Math.floor(h.at[1] / CELL));
      push(holeGrid, k, h);
    };
    const A = globalThis.Waffle;
    for (const i of doc.items || []) {
      if (i.kind === "track" && COPPER.test(i.layer || "Top") && Array.isArray(i.points) && !i.fill && !i.keepout) {
        const net = i.net || "", w = +i.width || .15, layer = i.layer || "Top";
        for (let k = 1; k < i.points.length; k++) {
          const a = i.points[k - 1], b = i.points[k];
          if (dist(a, b) <= EPS) continue;
          const s = {n: segs.length, id: i.id, net, layer, w, a, b};
          segs.push(s);
          if (net) push(tracksByNet, net, s);
          const x0 = Math.floor((Math.min(a[0], b[0]) - w) / CELL), x1 = Math.floor((Math.max(a[0], b[0]) + w) / CELL);
          const y0 = Math.floor((Math.min(a[1], b[1]) - w) / CELL), y1 = Math.floor((Math.max(a[1], b[1]) + w) / CELL);
          for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) push(segGrid, cellKey(cx, cy), s);
        }
      } else if (i.kind === "via" && Number.isFinite(i.x)) {
        const v = {id: i.id, net: i.net || "", at: [i.x, i.y], r: (+i.diameter || .6) / 2, span: (!i.fromLayer && !i.toLayer) ? [0, keys.length - 1] : spanOf(i.fromLayer, i.toLayer)};
        vias.push(v); addHole(v);
      } else if (i.kind === "pad" && i.drill > 0 && i.plated !== false && Number.isFinite(i.x)) {
        addHole({id: i.id, net: i.net || "", at: [i.x, i.y], r: Math.max(+i.w || 0, +i.h || 0, +i.diameter || 0) / 2, span: [0, keys.length - 1]});
      } else if (i.kind === "part") {
        const fp = defs?.get?.(i.def)?.footprint;
        if (/^C\d/i.test(i.ref || "") && i.pinNets) caps.push({id: i.id, ref: i.ref, at: [i.x, i.y], nets: new Set(Object.values(i.pinNets).filter(Boolean))});
        if (fp && A?.world) for (const p of fp.pads || []) if (p.drill > 0 && p.plated !== false) {
          const net = own(i.pinNets, p.number) ? i.pinNets[p.number] : "";
          if (net) addHole({id: i.id, net, at: A.world([p.x, p.y], i), r: Math.max(+p.w || 0, +p.h || 0, +p.diameter || 0) / 2, span: [0, keys.length - 1]});
        }
      }
    }
    const stampNear = new Uint32Array(segs.length);
    let tickNear = 0;
    function near(a, b, m, visit) {
      if (++tickNear === 0xffffffff) { stampNear.fill(0); tickNear = 1; }
      const x0 = Math.floor((Math.min(a[0], b[0]) - m) / CELL), x1 = Math.floor((Math.max(a[0], b[0]) + m) / CELL);
      const y0 = Math.floor((Math.min(a[1], b[1]) - m) / CELL), y1 = Math.floor((Math.max(a[1], b[1]) + m) / CELL);
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
        const list = segGrid.get(cellKey(cx, cy));
        if (list) for (let j = 0; j < list.length; j++) { const s = list[j]; if (stampNear[s.n] !== tickNear) { stampNear[s.n] = tickNear; visit(s); } }
      }
    }
    function holesNear(p, r, visit) {
      const x0 = Math.floor((p[0] - r) / CELL), x1 = Math.floor((p[0] + r) / CELL);
      const y0 = Math.floor((p[1] - r) / CELL), y1 = Math.floor((p[1] + r) / CELL);
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) for (const h of holeGrid.get(cellKey(cx, cy)) || []) visit(h);
    }
    const copper = new Map(), nomCache = new Map(), zCache = new Map(), ruleCache = new Map();
    let boardNets = null;
    const getBoardNets = () => (boardNets ??= St.boardNets(doc));
    function layerIdx(key) {
      if (!key) return null;
      let c = copper.get(key);
      if (c) return c;
      c = SI.copperIndex(doc, defs, key, typeOf.get(key), null, {layer: layerOf.get(key), getBoardNets});
      copper.set(key, c);
      return c;
    }
    function nominalFor(net, key) {
      const ck = net + "\u0001" + key;
      if (nomCache.has(ck)) return nomCache.get(ck);
      let refs = [null, null], geom = null;
      const pair = pairOf.get(net);
      try {
        const c = pair ? q?.("diffPairsRouting", {pairName: pair.name, layer: key}) : q?.("width", {net, layer: key});
        const prof = c?.impedance?.profile;
        if (prof) {
          const p = St.profileValues(doc, prof, key, defs);
          if (p && !p.error && p.geometry) { refs = [p.geometry.refTop, p.geometry.refBottom]; geom = p.geom; }
        }
      } catch { /* fallback to stack geometry */ }
      if (!refs[0] && !refs[1] && globalThis.WaffleImpedance) {
        const g = globalThis.WaffleImpedance.geometry(stack.layers, key);
        if (g) refs = [g.refTop, g.refBottom];
      }
      const res = {refs, geom, isDiff: !!pair};
      nomCache.set(ck, res);
      return res;
    }
    function solveZ(key, up, down, w, gap) {
      const I = globalThis.WaffleImpedance;
      if (!I) return null;
      const ck = [key, up || "", down || "", Math.round(w * 1e4), gap == null ? "" : Math.round(gap * 1e4)].join("|");
      if (zCache.has(ck)) return zCache.get(ck);
      const g = I.geometry(stack.layers, key, [up, down]);
      if (!g || g.structure === "none") { zCache.set(ck, null); return null; }
      const r = I.solve({structure: g.structure, t: g.t, er: g.er, tanD: g.tanD, h: g.h, h1: g.h1, h2: g.h2, cover: g.cover, ...(gap != null ? {s: Math.max(gap, .005)} : {}), w});
      const val = r.ok ? (gap != null ? r.zdiff : r.z0 ?? r.z) : null;
      zCache.set(ck, val);
      return val;
    }
    function ruleOptsFor(net) {
      if (ruleCache.has(net)) return ruleCache.get(net);
      const D = SI.DEFAULTS || {returnRadius: 1, capRadius: 5, antipad: 1, minVoid: .05};
      let ro = {returnRadius: opts.returnRadius ?? D.returnRadius ?? 1, capRadius: opts.capRadius ?? D.capRadius ?? 5, antipad: opts.antipad ?? D.antipad ?? 1, minVoid: opts.minVoid ?? D.minVoid ?? .05, voids: true, splits: true, layerChange: true};
      if (rpRules.length && globalThis.WaffleRules) {
        try {
          const R = globalThis.WaffleRules;
          const m = rpRules.find(r => R.match?.(r.scope1, {kind: "net", name: net, net}, {doc, project: proj}));
          if (m) ro = {returnRadius: opts.returnRadius ?? m.distance ?? ro.returnRadius, capRadius: opts.capRadius ?? m.capDistance ?? ro.capRadius, antipad: ro.antipad, minVoid: opts.minVoid ?? m.minVoid ?? ro.minVoid, voids: m.voids !== false, splits: m.splits !== false, layerChange: m.layerChange !== false};
        } catch { /* default opts */ }
      }
      ruleCache.set(net, ro);
      return ro;
    }
    const ctx = {rev, proj, psig, doc, defs, stack, keys, order, layerOf, typeOf, subs, vias, holes, holesByNet, caps, tracksByNet, near, holesNear, layerIdx, nominalFor, solveZ, ruleOptsFor};
    liveCaches.set(doc, ctx);
    return ctx;
  }

  // Fallback reference outward from a voided nominal side at point p.
  function fallbackRefAt(ctx, sideLayer, dir, p) {
    const start = ctx.order.get(sideLayer);
    if (start == null) return null;
    for (let j = start + dir; j >= 0 && j < ctx.keys.length; j += dir) {
      const C = ctx.layerIdx(ctx.keys[j]);
      if (C && !C.empty && C.at(p[0], p[1]) >= 0) return ctx.keys[j];
    }
    return null;
  }

  // Evaluate reference continuity & layer-change return paths for an in-progress route preview.
  // `live`: {preview: {preview: [{points,width,layer,net?,head?}], vias: [...], layer?, width?, pair?}, net?, pair?}.
  function evaluateLive(doc, defs, live, opts = {}) {
    if (!doc || doc.kind !== "pcb" || !live?.preview) return null;
    const preview = live.preview;
    const tracks = preview.preview || [];
    if (!tracks.length) return null;
    const pair = live.pair || preview.pair || null;
    const primaryNet = live.net || tracks[0]?.net || pair?.positive || "";
    if (!primaryNet) return null;
    if (!opts.includePower && POWER.test(primaryNet) && (!pair || POWER.test(pair.negative))) return null;
    const ctx = liveContext(doc, defs, opts);
    if (!ctx) return null;
    const ro = ctx.ruleOptsFor(primaryNet);
    const pendingVias = (preview.vias || []).map((v, idx) => ({
      id: v.id || ("_pv" + idx), net: v.net || primaryNet,
      at: v.at ? [v.at[0], v.at[1]] : [v.x, v.y],
      r: (+v.diameter || .6) / 2,
      fromLayer: v.fromLayer || null, toLayer: v.toLayer || null
    })).filter(v => Number.isFinite(v.at[0]) && Number.isFinite(v.at[1]));
    const pendingSegs = [];
    for (const tr of tracks) {
      const pts = tr.points || [], net = tr.net || primaryNet, layer = tr.layer || preview.layer || "Top", w = +tr.width || +preview.width || .15;
      if (!ctx.order.has(layer)) continue;
      for (let k = 1; k < pts.length; k++) {
        const a = pts[k - 1], b = pts[k], len = dist(a, b);
        if (len > EPS) pendingSegs.push({a, b, len, w, layer, net, head: !!tr.head});
      }
    }
    if (!pendingSegs.length) return null;

    const issues = [], headRefs = [];
    const holesFor = net => {
      const base = ctx.holesByNet.get(net) || [];
      const extra = pendingVias.filter(v => v.net === net);
      return extra.length ? base.concat(extra) : base;
    };
    const gapEst = pair && Number.isFinite(preview.gap) ? preview.gap : null;

    // Inspect each live segment for voids, partial reference, plane splits and Z0 jumps.
    for (let si = 0; si < pendingSegs.length; si++) {
      const s = pendingSegs[si];
      if (!opts.includePower && POWER.test(s.net)) continue;
      const nom = ctx.nominalFor(s.net, s.layer), [up, down] = nom.refs;
      const sides = [up, down].map(k => k ? ctx.layerIdx(k) : null);
      if (!sides[0] && !sides[1]) {
        const mid = lerp(s.a, s.b, .5);
        issues.push({kind: "no-reference", severity: "warn", net: s.net, layer: s.layer, a: s.a, b: s.b, at: mid, len: r3(s.len), ref: null,
          detail: "No reference plane adjacent to " + s.layer});
        continue;
      }
      const ax = s.a[0], ay = s.a[1], bx = s.b[0], by = s.b[1];
      const nx = -(by - ay) / s.len * s.w / 2, ny = (bx - ax) / s.len * s.w / 2;
      const lines = [[ax, ay, bx, by], [ax + nx, ay + ny, bx + nx, by + ny], [ax - nx, ay - ny, bx - nx, by - ny]];
      const ts = [0, 1];
      for (const C of sides) if (C && !C.empty) for (const l of lines) C.cuts(l[0], l[1], l[2], l[3], ts);
      ts.sort((x, y) => x - y);
      const endHoles = holesFor(s.net), spans = [];
      let last = null;
      for (let k = 1; k < ts.length; k++) {
        if (ts[k] - ts[k - 1] < 1e-6) continue;
        const tm = (ts[k] + ts[k - 1]) / 2;
        const state = sides.map((C, idx) => {
          const lk = idx ? down : up;
          if (!C) return {layer: lk, status: "none", net: null};
          const n = lines.map(l => C.net(C.at(l[0] + (l[2] - l[0]) * tm, l[1] + (l[3] - l[1]) * tm)));
          if (n[0] == null) return {layer: lk, status: "void", net: null};
          if (n[1] == null || n[2] == null) return {layer: lk, status: "partial", net: n[0]};
          return n[1] === n[0] && n[2] === n[0] ? {layer: lk, status: "ok", net: n[0]} : {layer: lk, status: "split", net: n[0], other: n[1] !== n[0] ? n[1] : n[2]};
        });
        const sigk = state.map(x => x.status + ":" + x.net).join("|");
        if (last && last.sigk === sigk) { last.t1 = ts[k]; continue; }
        spans.push(last = {sigk, t0: ts[k - 1], t1: ts[k], up: state[0], down: state[1]});
      }
      // Record active reference at the head tip (last span of last head segment).
      if (s.head && spans.length && si === pendingSegs.length - 1) {
        const tail = spans[spans.length - 1];
        for (const x of [tail.up, tail.down]) if (x.layer) headRefs.push({layer: x.layer, net: x.net, status: x.status});
      }
      let prevNets = [null, null];
      for (const sp of spans) {
        const a = lerp(s.a, s.b, sp.t0), b = lerp(s.a, s.b, sp.t1), len = dist(a, b), mid = lerp(a, b, .5);
        const voidSide = sp.up.status === "void" || sp.up.status === "partial" || sp.down.status === "void" || sp.down.status === "partial";
        let antipad = false;
        if (voidSide) for (const h of endHoles) { const r = h.r + ro.antipad; if (dist(a, h.at) <= r + EPS && dist(b, h.at) <= r + EPS) { antipad = true; break; } }
        // Split crossing between adjacent spans on the same nominal reference layer.
        for (let idx = 0; idx < 2; idx++) {
          const side = idx ? sp.down : sp.up;
          if (ro.splits && prevNets[idx] != null && side.net != null && prevNets[idx] !== side.net) {
            issues.push({kind: "split-crossing", severity: "fail", net: s.net, layer: s.layer, ref: side.layer, from: prevNets[idx], to: side.net, a, b: a, at: a, len: 0,
              detail: "Crosses plane split " + prevNets[idx] + " → " + side.net + " on " + side.layer});
          }
          if (side.net != null) prevNets[idx] = side.net;
        }
        if (antipad) continue;
        // Straddling a split along the span.
        for (const side of [sp.up, sp.down]) {
          if (ro.splits && side.status === "split") {
            issues.push({kind: "split", severity: "fail", net: s.net, layer: s.layer, ref: side.layer, from: side.net, to: side.other || null, a, b, at: mid, len: r3(len),
              detail: "Straddles split on " + side.layer + " (" + side.net + (side.other ? " / " + side.other : "") + ")"});
          }
        }
        // Reference void / partial coverage + live Z0 discontinuity estimate.
        if (ro.voids && len >= ro.minVoid - EPS && (sp.up.status === "void" || sp.down.status === "void" || sp.up.status === "partial" || sp.down.status === "partial")) {
          const bad = sp.up.status === "void" || sp.up.status === "partial" ? sp.up : sp.down;
          const actUp = sp.up.status === "void" ? fallbackRefAt(ctx, sp.up.layer, -1, mid) : sp.up.layer;
          const actDown = sp.down.status === "void" ? fallbackRefAt(ctx, sp.down.layer, 1, mid) : sp.down.layer;
          const zNom = ctx.solveZ(s.layer, up, down, s.w, gapEst);
          const zAct = ctx.solveZ(s.layer, actUp, actDown, s.w, gapEst);
          const zDeltaPct = zNom && zAct ? Math.round((zAct - zNom) / zNom * 100) : null;
          const kind = bad.status === "void" ? "void" : "partial";
          const severity = bad.status === "void" ? "fail" : "warn";
          const zNote = zNom && zAct && Math.abs(zAct - zNom) >= 1 ? " (" + Math.round(zNom) + "→" + Math.round(zAct) + " Ω)" : "";
          issues.push({kind, severity, net: s.net, layer: s.layer, ref: bad.layer, a, b, at: mid, len: r3(len), zNom: zNom != null ? r1(zNom) : null, zAct: zAct != null ? r1(zAct) : null, zDeltaPct,
            detail: (kind === "void" ? "Reference void" : "Partial reference") + " on " + bad.layer + " (" + r3(len) + " mm)" + zNote});
        }
      }
    }

    // Inspect pending layer-change vias for return-path continuity and suggest companion stitching vias.
    const viaResults = [];
    let suggestedVia = null;
    const refsNearPoint = (net, layerKey, pt) => {
      const nom = ctx.nominalFor(net, layerKey), out = [];
      for (const rk of nom.refs) {
        if (!rk) continue;
        const C = ctx.layerIdx(rk);
        if (!C || C.empty) continue;
        // Sample just outside the signal via antipad in 4 directions if the exact centre is voided.
        let r = C.at(pt[0], pt[1]);
        if (r < 0) {
          const off = ro.antipad + .4;
          for (const [dx, dy] of [[off, 0], [-off, 0], [0, off], [0, -off]]) { r = C.at(pt[0] + dx, pt[1] + dy); if (r >= 0) break; }
        }
        const n = C.net(r);
        if (n != null) out.push({layer: rk, net: n});
      }
      return out;
    };
    if (ro.layerChange) {
      for (const pv of pendingVias) {
        if (!opts.includePower && POWER.test(pv.net)) continue;
        const touched = new Set();
        for (const s of pendingSegs) {
          if (s.net !== pv.net) continue;
          if (Math.min(dist(s.a, pv.at), dist(s.b, pv.at)) <= pv.r + s.w / 2 + .02) touched.add(s.layer);
        }
        // Also check existing board tracks of this net touching the pending via (e.g. via placed at route start).
        if (touched.size < 2) {
          for (const s of ctx.tracksByNet.get(pv.net) || []) {
            if (Math.min(dist(s.a, pv.at), dist(s.b, pv.at)) <= pv.r + s.w / 2 + .02) touched.add(s.layer);
          }
        }
        if (touched.size < 2 && pv.fromLayer && pv.toLayer && pv.fromLayer !== pv.toLayer) { touched.add(pv.fromLayer); touched.add(pv.toLayer); }
        const layers = [...touched];
        if (layers.length < 2) continue;
        const from = layers[0], to = layers[1];
        const A = refsNearPoint(pv.net, from, pv.at), B = refsNearPoint(pv.net, to, pv.at);
        const row = {via: pv.id, net: pv.net, at: pv.at, from, to, refsFrom: A, refsTo: B, status: "ok", kind: null, distance: null, byAt: null, fix: null, detail: ""};
        if (!A.length || !B.length) {
          row.status = "warn"; row.kind = "no-reference";
          row.detail = "No reference plane on one side of " + from + " → " + to;
          viaResults.push(row); continue;
        }
        if (A.some(a => B.some(b => a.layer === b.layer && a.net === b.net))) {
          row.kind = "shared"; row.detail = "Shared reference " + A.find(a => B.some(b => a.layer === b.layer && a.net === b.net)).layer;
          viaResults.push(row); continue;
        }
        // Same net on different planes -> look for an existing return via within returnRadius.
        let best = null;
        for (const a of A) for (const b of B) {
          if (a.net !== b.net || !isRef(a.net)) continue;
          const ia = ctx.order.get(a.layer), ib = ctx.order.get(b.layer), lo = Math.min(ia, ib), hi = Math.max(ia, ib);
          ctx.holesNear(pv.at, ro.returnRadius, h => {
            if (h.net !== a.net || h.span[0] > lo || h.span[1] < hi) return;
            const d = dist(h.at, pv.at);
            if (d <= ro.returnRadius + EPS && (!best || d < best.d)) best = {d, id: h.id, at: h.at, net: a.net};
          });
        }
        if (best) {
          row.kind = "via"; row.distance = r3(best.d); row.byAt = best.at;
          row.detail = "Stitched by " + best.net + " via (" + r3(best.d) + " mm)";
          viaResults.push(row); continue;
        }
        const sameNet = A.some(a => B.some(b => isRef(a.net) && a.net === b.net));
        if (sameNet) {
          row.status = "fail"; row.kind = "missing-via";
          const sug = suggest(ctx, row, {distance: ro.returnRadius, viaRadius: pv.r, extraSegs: pendingSegs, extraHoles: pendingVias, outline: doc.outline});
          row.fix = sug;
          row.detail = "No " + (sug?.net || A.find(a => B.some(b => b.net === a.net))?.net || "return") + " stitching via within " + ro.returnRadius + " mm (" + from + " → " + to + ")";
          if (sug && !suggestedVia) suggestedVia = sug;
          viaResults.push(row); continue;
        }
        const hasRealPair = A.some(a => isRef(a.net) && B.some(b => isRef(b.net)));
        if (!hasRealPair) {
          row.status = "warn"; row.kind = "unassigned-plane";
          row.detail = "Unassigned reference plane at " + from + " → " + to;
          viaResults.push(row); continue;
        }
        let cap = null;
        for (const c of ctx.caps) for (const a of A) for (const b of B) {
          if (!isRef(a.net) || !isRef(b.net) || !c.nets.has(a.net) || !c.nets.has(b.net)) continue;
          const d = dist(c.at, pv.at);
          if (d <= ro.capRadius + EPS && (!cap || d < cap.d)) cap = {d, ref: c.ref, at: c.at};
        }
        if (cap) {
          row.kind = "capacitor"; row.distance = r3(cap.d); row.byAt = cap.at;
          row.detail = "Return coupled via " + cap.ref + " (" + r3(cap.d) + " mm)";
        } else {
          row.status = "fail"; row.kind = "net-change";
          row.detail = "Reference net changes at " + from + " → " + to + " — add stitching capacitor";
        }
        viaResults.push(row);
      }
    }

    const fails = issues.filter(x => x.severity === "fail").length + viaResults.filter(x => x.status === "fail").length;
    const warns = issues.filter(x => x.severity === "warn").length + viaResults.filter(x => x.status === "warn").length;
    const status = fails ? "fail" : warns ? "warn" : "ok";
    const firstIssue = issues.find(x => x.severity === "fail") || viaResults.find(x => x.status === "fail") || issues[0] || viaResults.find(x => x.status !== "ok") || null;
    const refNames = [...new Set(headRefs.filter(r => r.net).map(r => r.net))];
    let summary = "", chip = "";
    if (firstIssue) {
      if (firstIssue.kind === "split-crossing" || firstIssue.kind === "split") {
        const pairTxt = firstIssue.from && firstIssue.to ? firstIssue.from + "→" + firstIssue.to : (firstIssue.ref || "plane");
        summary = "Plane split " + pairTxt;
        chip = "Split " + pairTxt;
      } else if (firstIssue.kind === "void" || firstIssue.kind === "partial") {
        const zTxt = firstIssue.zNom && firstIssue.zAct && Math.abs(firstIssue.zAct - firstIssue.zNom) >= 1 ? " (" + Math.round(firstIssue.zNom) + "→" + Math.round(firstIssue.zAct) + " Ω)" : "";
        summary = (firstIssue.kind === "void" ? "Ref void on " : "Partial ref on ") + firstIssue.ref + zTxt;
        chip = (firstIssue.kind === "void" ? "Ref void " : "Partial ref ") + firstIssue.ref;
      } else if (firstIssue.kind === "missing-via") {
        const rn = firstIssue.fix?.net || "return";
        summary = "Missing " + rn + " stitch via (" + firstIssue.from + "→" + firstIssue.to + ")";
        chip = "No " + rn + " return via";
      } else if (firstIssue.kind === "net-change") {
        summary = "Ref net change — add stitch cap";
        chip = "Need stitch cap";
      } else {
        summary = firstIssue.detail;
        chip = firstIssue.kind === "no-reference" ? "No ref plane" : "Check return path";
      }
    } else if (refNames.length) {
      const okVia = viaResults.find(v => v.kind === "via");
      summary = "Ref " + refNames.join("/") + (okVia ? " · via " + okVia.distance + " mm" : "");
      chip = "Ref " + refNames.join("/");
    } else if (headRefs.length) {
      summary = "Ref " + headRefs[0].layer;
      chip = "Ref " + headRefs[0].layer;
    }
    return {net: primaryNet, pair, layer: preview.layer || pendingSegs[pendingSegs.length - 1].layer, refs: headRefs, status, tone: status, issues, vias: viaResults, summary, chip, suggestedVia};
  }

  // Draw live return-path markers directly over the in-progress route on the PCB canvas.
  function drawLive(g, rep, env = {}) {
    if (!rep) return;
    const scale = env.scale || 1, px = 1 / scale;
    g.save();
    g.lineCap = "round"; g.lineJoin = "round";
    for (const e of rep.issues || []) {
      const color = e.severity === "fail" ? "#ff5252" : "#f5b841";
      if (e.kind === "split-crossing") {
        // Crossbar at the exact plane-split boundary.
        const r = Math.max(.45, 7 * px);
        g.strokeStyle = "#141414"; g.lineWidth = 4 * px; g.globalAlpha = .75;
        g.beginPath(); g.moveTo(e.at[0] - r, e.at[1] - r); g.lineTo(e.at[0] + r, e.at[1] + r);
        g.moveTo(e.at[0] - r, e.at[1] + r); g.lineTo(e.at[0] + r, e.at[1] - r); g.stroke();
        g.strokeStyle = "#ff4dc4"; g.lineWidth = 2.2 * px; g.globalAlpha = .95; g.stroke();
      } else if (e.a && e.b) {
        // Void / partial / straddled-split span highlight.
        g.strokeStyle = "#141414"; g.lineWidth = Math.max(.35, 5.5 * px); g.globalAlpha = .55;
        g.beginPath(); g.moveTo(e.a[0], e.a[1]); g.lineTo(e.b[0], e.b[1]); g.stroke();
        g.strokeStyle = e.kind === "split" ? "#ff4dc4" : color; g.lineWidth = Math.max(.22, 3 * px); g.globalAlpha = .95;
        g.setLineDash([5 * px, 3.5 * px]);
        g.beginPath(); g.moveTo(e.a[0], e.a[1]); g.lineTo(e.b[0], e.b[1]); g.stroke();
        g.setLineDash([]);
        // Midpoint warning dot.
        g.fillStyle = e.kind === "split" ? "#ff4dc4" : color;
        g.beginPath(); g.arc(e.at[0], e.at[1], Math.max(.18, 3.5 * px), 0, Math.PI * 2); g.fill();
      }
    }
    for (const v of rep.vias || []) {
      if (v.status === "ok" && v.byAt) {
        // Green link showing the active return via / cap carrying return current.
        g.strokeStyle = "#62d487"; g.lineWidth = 1.6 * px; g.globalAlpha = .8;
        g.setLineDash([3 * px, 3 * px]);
        g.beginPath(); g.moveTo(v.at[0], v.at[1]); g.lineTo(v.byAt[0], v.byAt[1]); g.stroke();
        g.setLineDash([]);
        g.beginPath(); g.arc(v.byAt[0], v.byAt[1], Math.max(.35, 5.5 * px), 0, Math.PI * 2); g.stroke();
      } else if (v.status !== "ok") {
        const col = v.status === "fail" ? "#ff5252" : "#f5b841";
        g.strokeStyle = col; g.lineWidth = 2 * px; g.globalAlpha = .92;
        g.setLineDash([3.5 * px, 2.5 * px]);
        g.beginPath(); g.arc(v.at[0], v.at[1], Math.max(.5, 8 * px), 0, Math.PI * 2); g.stroke();
        g.setLineDash([]);
        if (v.fix?.at) {
          // Ghost companion stitching via site + return loop link.
          g.strokeStyle = "#62d487"; g.lineWidth = 1.6 * px; g.globalAlpha = .85;
          g.setLineDash([3 * px, 3 * px]);
          g.beginPath(); g.moveTo(v.at[0], v.at[1]); g.lineTo(v.fix.at[0], v.fix.at[1]); g.stroke();
          g.setLineDash([]);
          const r = (v.fix.diameter || .6) / 2;
          g.fillStyle = "rgba(98,212,135,.26)";
          g.beginPath(); g.arc(v.fix.at[0], v.fix.at[1], Math.max(r, 5 * px), 0, Math.PI * 2); g.fill();
          g.strokeStyle = "#62d487"; g.lineWidth = 1.8 * px; g.stroke();
          g.beginPath(); g.arc(v.fix.at[0], v.fix.at[1], Math.max(r * .45, 2 * px), 0, Math.PI * 2); g.stroke();
        }
      }
    }
    g.restore();
  }

  // ------------------------------------------------------------------ editor integration
  let host = null, lastLive = null;
  function isLiveOn() {
    try {
      const P = globalThis.WafflePrefs;
      if (P?.get) { const v = P.get("routing.liveReturnPath"); if (v !== undefined) return !!v; }
      const v = globalThis.WafflePref?.legacyValue?.("routing.liveReturnPath");
      if (v !== undefined) return !!v;
    } catch { /* prefs optional */ }
    return true;
  }
  function setLive(v) {
    const next = !!v;
    try {
      if (globalThis.WafflePrefs?.set) globalThis.WafflePrefs.set("routing.liveReturnPath", next);
      else globalThis.WafflePref?.set?.("routing.liveReturnPath", next);
    } catch { /* storage */ }
    globalThis.WaffleNavCommon?.setChecked?.("return-path-live", next);
    if (!next) { lastLive = null; globalThis.WaffleRouteFeel?.returnPath?.(null); }
    host?.invalidate?.();
    host?.info?.(next ? "Live return-path feedback on while routing." : "Live return-path feedback off.");
  }
  function placeSuggestedVia(h = host) {
    const fix = lastLive?.suggestedVia;
    if (!h || !fix) { h?.info?.("No companion stitching via site is currently suggested."); return null; }
    const d = h.doc?.();
    if (d?.kind !== "pcb") return null;
    let added = null;
    const ok = h.edit?.(() => { added = apply(d, fix); });
    if (ok === false || !added) return null;
    liveCaches.delete(d);
    h.info?.("Added " + fix.net + " return stitching via at (" + fix.at.join(", ") + ").");
    h.invalidate?.();
    return added;
  }
  function attach(h) {
    if (host === h) return;
    host = h;
    h.registerAction("return-path-live", () => setLive(!isLiveOn()));
    h.registerAction("return-path-stitch", () => placeSuggestedVia(h));
    h.addRenderer((d, info) => {
      const RF = globalThis.WaffleRouteFeel;
      if (d?.kind !== "pcb" || !info?.active || !isLiveOn()) {
        if (lastLive) { lastLive = null; RF?.returnPath?.(null); }
        return null;
      }
      const route = h.liveRoute?.();
      if (!route?.preview) {
        if (lastLive) { lastLive = null; RF?.returnPath?.(null); }
        return null;
      }
      let rep = null;
      try { rep = evaluateLive(d, h.defs(), route, {project: h.project?.(), revision: h.revision?.() ?? 0}); } catch { rep = null; }
      lastLive = rep;
      RF?.returnPath?.(rep);
      if (!rep || (!rep.issues.length && !rep.vias.length)) return null;
      return {overlay: (g, env) => drawLive(g, rep, env)};
    });
    const C = globalThis.WaffleNavCommon;
    C?.setChecked?.("return-path-live", isLiveOn());
    if (typeof document !== "undefined") {
      C?.menuItem?.("view", "return-path-live", "Return Path While Routing", {after: "timing-vision-live", scope: "pcb", checkable: true});
      C?.setChecked?.("return-path-live", isLiveOn());
    }
  }
  globalThis.WaffleNavCommon?.ready?.(attach);

  return Object.freeze({drc, suggest, apply, liveContext, evaluateLive, drawLive, placeSuggestedVia, attach, setLive, live: isLiveOn, lastLive: () => lastLive});
})();
