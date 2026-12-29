"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.Waffle && typeof require === "function") require("../../kernel/model/model.js");
if (!globalThis.WafflePref && typeof require === "function") require("../../shell/prefs-theme-i18n/theme.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WafflePCBAppearance && typeof require === "function") require("../pcb-editing/pcb-appearance.js");
if (!globalThis.WaffleRegionLimits && typeof require === "function") require("../pcb-routing/region-limits.js");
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
//   drc(doc, defs, {R, rules, flag, notes, project}) (rules.js) · suggest(ctx, row) · sites(at, r, o) · reference(row) · apply(doc, fix)
globalThis.WaffleReturnPath = (() => {
  const EPS = 1e-6;
  const r3 = v => Math.round(v * 1000) / 1000 + 0;
  const r1 = v => Math.round(v * 10) / 10 + 0;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const isPower = n => !!globalThis.WaffleSI?.POWER?.test(n);
  const isCopper = k => globalThis.WaffleStackup?.copperIndex ? globalThis.WaffleStackup.copperIndex(k) >= 0 : !!globalThis.WaffleSI?.COPPER?.test(k || "");
  const isRef = n => globalThis.WaffleStackup?.isReferenceNet ? globalThis.WaffleStackup.isReferenceNet(n) : (typeof n === "string" && n.length > 0 && n !== "(plane)");
  const isKeepout = it => WaffleLayers.isKeepout(it);
  const blocksViaKeepout = it => globalThis.Waffle.keepoutBlocks(it, "via");
  const segDist = globalThis.WaffleGeometry.pointSegmentDistance;
  const inside = globalThis.WaffleGeometry.inRing;
  const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  const CELL = 2;
  // Spatial box index built on WaffleGeometry.boxGrid with safeCell & big-box fallback so huge
  // polygons or out-of-range coordinates cannot blow up cell counts or hang cell walks.
  function makeBoxIndex(cell = CELL) {
    const {boxGrid, safeCell} = globalThis.WaffleGeometry;
    const grid = boxGrid(cell), items = [], big = [];
    return {
      add(item, x0, y0, x1, y1) {
        const id = items.length;
        items.push(item);
        const cx0 = Math.floor(x0 / cell), cx1 = Math.floor(x1 / cell), cy0 = Math.floor(y0 / cell), cy1 = Math.floor(y1 / cell);
        if (safeCell(cx0) && safeCell(cx1) && safeCell(cy0) && safeCell(cy1) && (cx1 - cx0 + 1) * (cy1 - cy0 + 1) <= 256) {
          grid.insert(id, x0, y0, x1, y1);
        } else big.push(id);
      },
      query(x0, y0, x1, y1, m, visit) {
        if (!items.length) return;
        if (grid.query(x0 - m, y0 - m, x1 + m, y1 + m, id => visit(items[id])) === true) return;
        for (let i = 0; i < big.length; i++) if (visit(items[big[i]]) === true) return;
      }
    };
  }
  const viaMapCache = new WeakMap();
  function viaById(vias, id) {
    if (!vias?.length) return null;
    if (vias.length <= 16) return vias.find(v => v.id === id) || null;
    let entry = viaMapCache.get(vias);
    if (!entry || entry.len !== vias.length) {
      const map = new Map();
      for (let i = 0; i < vias.length; i++) if (!map.has(vias[i].id)) map.set(vias[i].id, vias[i]);
      viaMapCache.set(vias, entry = {len: vias.length, map});
    }
    return entry.map.get(id) || null;
  }
  const boardBoundary = (doc, o = {}) => {
    const BS = globalThis.WaffleBoardShape;
    let outline = Array.isArray(o.outline) && o.outline.length >= 3 ? o.outline
      : Array.isArray(doc?.outline) && doc.outline.length >= 3 ? doc.outline : null;
    let cutouts = Array.isArray(o.cutouts) ? o.cutouts : null;
    if (doc && BS) {
      if (BS.fresh?.(doc)) {
        if (!cutouts && BS.holes) try { cutouts = BS.holes(doc); } catch { cutouts = null; }
      } else if (!outline && doc.boardShape?.contour?.length > 0 && BS.flatten) {
        try {
          const flat = BS.flatten(doc.boardShape);
          if (flat?.outline?.length >= 3) outline = flat.outline;
          if (!cutouts && flat?.cutouts?.length) cutouts = flat.cutouts;
        } catch { /* unreadable boardShape */ }
      }
    }
    return {outline, cutouts: cutouts || []};
  };
  function partPins(part, defs) {
    const A = globalThis.Waffle, def = defs?.get?.(part.def), fp = A?.geometries ? A.geometries(def, "pcb", part) : def?.footprint;
    if (!fp) return null;
    const raw = A?.pins ? A.pins(part, def, "pcb") : (fp.pads || []).map(p => ({...p, at: A?.world ? A.world([p.x, p.y], part) : null}));
    return {fp, pins: raw.map(p => ({...p, net: (own(part.pinNets, p.number) ? part.pinNets[p.number] : (p.net ?? "")) || ""}))};
  }
  // Spatial obstacle index for SMD pads, unplated holes/slots, keepouts and non-track copper fills.
  // Kept separate from plated return-via bridges so SMD pads cannot satisfy return-via stitching.
  const obstacleFallbackCache = new WeakMap();
  function itemObstacles(defs, items, emit) {
    const A = globalThis.Waffle;
    const addPoly = (pts, net, unplated) => {
      if (!Array.isArray(pts) || pts.length < 3) return;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const q of pts) { if (q[0] < x0) x0 = q[0]; if (q[0] > x1) x1 = q[0]; if (q[1] < y0) y0 = q[1]; if (q[1] > y1) y1 = q[1]; }
      emit({kind: "poly", net, points: pts, unplated}, x0, y0, x1, y1);
    };
    const addSeg = (a, b, w, net, unplated) => {
      if (dist(a, b) <= EPS) return;
      emit({kind: "seg", net, a, b, w, unplated}, Math.min(a[0], b[0]) - w, Math.min(a[1], b[1]) - w, Math.max(a[0], b[0]) + w, Math.max(a[1], b[1]) + w);
    };
    const addShape = (pts, w, net, unplated, fill, closed) => {
      if (fill) { addPoly(pts, net, unplated); return; }
      for (let k = 1; k < pts.length; k++) addSeg(pts[k - 1], pts[k], w, net, unplated);
      if (closed && pts.length > 2) addSeg(pts[pts.length - 1], pts[0], w, net, unplated);
    };
    const addPad = (p, net, at, partAngle = 0, partMirror = false) => {
      if (!at || !Number.isFinite(at[0]) || !Number.isFinite(at[1])) return;
      const w = +p.w || +p.size || +p.diameter || .6, h = +p.h || +p.size || +p.diameter || .6;
      const drill = +p.drill || 0;
      if (drill > 0) {
        const plated = p.plated !== false && !p.holeOnly;
        if (plated && net) return;
        const r = Math.max(drill, +p.slotLength || 0, w, h, +p.diameter || 0) / 2;
        emit({kind: "hole", net: plated ? "" : net, at, r, unplated: true}, at[0] - r, at[1] - r, at[0] + r, at[1] + r);
        return;
      }
      if (p.layer && p.layer !== "Multi" && !isCopper(p.layer)) return;
      const angle = partAngle + (partMirror ? -(+p.angle || 0) : (+p.angle || 0));
      const rBound = Math.hypot(w, h) / 2;
      emit({kind: "pad", net, at, w, h, angle, shape: p.shape || "rect", unplated: false}, at[0] - rBound, at[1] - rBound, at[0] + rBound, at[1] + rBound);
    };
    for (const i of items) {
      if (i.kind === "pad" && Number.isFinite(i.x) && Number.isFinite(i.y)) {
        addPad(i, i.net || "", [i.x, i.y]);
      } else if (i.kind === "part") {
        const res = partPins(i, defs);
        if (!res) continue;
        for (const p of res.pins) addPad(p, p.net, p.at, i.angle || 0, !!i.mirror);
        if (A?.world) for (const s of res.fp.shapes || []) {
          if (s.cutout || !Array.isArray(s.points)) continue;
          const ko = isKeepout(s);
          if (ko ? !blocksViaKeepout(s) : !isCopper(s.layer)) continue;
          addShape(s.points.map(q => A.world(q, i)), +s.width || .15, "", ko, s.fill, s.closed);
        }
      } else if ((i.kind === "track" || i.kind === "graphic") && !i.cutout && Array.isArray(i.points)) {
        if (isKeepout(i)) {
          if (blocksViaKeepout(i)) addShape(i.points, +i.width || .15, "", true, i.fill, i.closed);
        } else if ((i.fill || (i.kind === "graphic" && !i.dimension)) && isCopper(i.layer)) {
          addShape(i.points, +i.width || .15, i.net || "", false, i.fill, i.closed);
        }
      } else if (i.kind === "polygon" && !i.cutout && !i.shelved && isKeepout(i) && blocksViaKeepout(i)) {
        addPoly(i.points, "", true);
      }
    }
  }
  function buildObstacles(doc, defs) {
    const idx = makeBoxIndex(CELL);
    itemObstacles(defs, doc?.items || [], (ob, x0, y0, x1, y1) => idx.add(ob, x0, y0, x1, y1));
    return (p, r, visit) => idx.query(p[0], p[1], p[0], p[1], r, visit);
  }
  function obstaclesNearFor(ctx, p, r, visit) {
    if (ctx.obstaclesNear) { ctx.obstaclesNear(p, r, visit); return; }
    if (!ctx.doc) return;
    const key = ctx.cache || ctx;
    let fn = obstacleFallbackCache.get(key);
    if (!fn) { fn = buildObstacles(ctx.doc, ctx.defs); obstacleFallbackCache.set(key, fn); }
    fn(p, r, visit);
  }
  function obstacleHits(ob, p, rad, ref) {
    if (!ob.unplated && ob.net === ref) return false;
    if (ob.kind === "hole") return dist(ob.at, p) < ob.r + rad;
    if (ob.kind === "seg") return segDist(p, ob.a, ob.b) < ob.w / 2 + rad;
    if (ob.kind === "pad") {
      if ((ob.shape === "round" || ob.shape === "circle") && Math.abs(ob.w - ob.h) < EPS) return dist(ob.at, p) < ob.w / 2 + rad;
      const ang = -ob.angle * Math.PI / 180, dx = p[0] - ob.at[0], dy = p[1] - ob.at[1];
      const c = Math.cos(ang), sn = Math.sin(ang);
      const u = Math.abs(dx * c - dy * sn) - ob.w / 2, v = Math.abs(dx * sn + dy * c) - ob.h / 2;
      const d = u > 0 || v > 0 ? Math.hypot(Math.max(u, 0), Math.max(v, 0)) : Math.max(u, v);
      return d < rad;
    }
    if (ob.kind === "poly") {
      if (inside(p, ob.points)) return true;
      for (let i = 0, j = ob.points.length - 1; i < ob.points.length; j = i++) if (segDist(p, ob.points[j], ob.points[i]) < rad) return true;
    }
    return false;
  }
  // The sites suggest tries around a via of radius r at `at`, in order, and how far from each
  // another net's copper keeps it out (beyond the copper's own half width or radius).
  function sites(at, r, o = {}) {
    const size = o.viaDiameter ?? .6, clear = o.clearance ?? .2;
    const ring = Math.max(r + size / 2 + clear, Math.min(o.distance ?? 1, r + size + clear) * .9), points = [];
    for (let k = 0; k < 16; k++) {
      const ang = (k % 8) * Math.PI / 4 + (k >= 8 ? Math.PI / 8 : 0), d = k >= 8 ? ring * 1.25 : ring;
      points.push([at[0] + d * Math.cos(ang), at[1] + d * Math.sin(ang)]);
    }
    return {points, clear: size / 2 + clear};
  }
  // The net a stitching via for a missing-via row joins: a reference net on both sides of the via.
  const reference = row => (row.refsFrom || []).find(a => isRef(a.net) && (row.refsTo || []).some(b => b.net === a.net))?.net;
  // A stitching via site near `at`: free of other nets' tracks, pads, fills, keepouts and holes by `clear`,
  // and where the board's regions and bends allow a through via.
  function suggest(ctx, row, o = {}) {
    const r = o.viaRadius ?? viaById(ctx.vias, row.via)?.r ?? .3, size = o.viaDiameter ?? .6, clear = o.clearance ?? .2;
    const ref = reference(row);
    if (!ref) return null;
    const {points, clear: rad} = sites(row.at, r, o);
    const {outline, cutouts} = boardBoundary(o.doc || ctx.doc, o);
    const limits = globalThis.WaffleRegionLimits.of(ctx.doc, ctx.defs), zones = limits?.vias(ctx.q || (() => null), ref, 0, 127);
    for (const p of points) {
      let ok = !zones || !limits.viaDenial(zones, p.map(r3), size / 2, Math.max(.2, size / 2) / 2);
      ctx.near?.(p, p, rad + 1, s => { if (ok && s.net !== ref && segDist(p, s.a, s.b) < s.w / 2 + rad) ok = false; return !ok; }, undefined, undefined, ref);
      if (ok) ctx.holesNear?.(p, size + clear + 1, h => { if (ok && (h.unplated || h.net !== ref) && dist(h.at, p) < h.r + rad) ok = false; return !ok; });
      if (ok) obstaclesNearFor(ctx, p, rad + 1, ob => { if (ok && obstacleHits(ob, p, rad, ref)) ok = false; return !ok; });
      if (ok && o.extraSegs) for (const s of o.extraSegs) if (s.net !== ref && segDist(p, s.a, s.b) < s.w / 2 + rad) { ok = false; break; }
      if (ok && o.extraHoles) for (const h of o.extraHoles) if ((h.unplated || h.net !== ref) && dist(h.at, p) < h.r + rad) { ok = false; break; }
      if (ok && outline && !inside(p, outline)) ok = false;
      if (ok && cutouts.length) for (const h of cutouts) if (h.length >= 3 && inside(p, h)) { ok = false; break; }
      if (ok) return {kind: "via", net: ref, at: [r3(p[0]), r3(p[1])], diameter: size, from: row.from, to: row.to};
    }
    return null;
  }
  // Add the suggested through via (the caller wraps this in an undo step).
  function apply(doc, fix, o = {}) {
    if (!fix || fix.kind !== "via") throw Error("No stitching via to add.");
    const id = (globalThis.Waffle?.id?.() ?? "via-" + Math.random().toString(36).slice(2, 10));
    const v = {id, kind: "via", net: fix.net, x: fix.at[0], y: fix.at[1], diameter: fix.diameter || .6, drill: o.drill ?? Math.max(.2, (fix.diameter || .6) / 2), layer: "Multi"};
    doc.items.push(v);
    return v;
  }
  function drc(doc, defs, {rules, most = v => v, flag, notes, project, boardNetsDoc}) {
    const SI = globalThis.WaffleSI;
    if (!SI) { notes.push("Return path checks need the signal integrity module (si.js)."); return; }
    const nets = new Set();
    for (const i of doc.items || []) if (i.kind === "track" && i.net && !isPower(i.net)) nets.add(i.net);
    // Nets by the first rule that scopes them; one analysis per rule (its distances).
    const byRule = new Map();
    for (const net of nets) { const r = rules.find(x => x.m1({kind:"net",name:net,net})); if (!r) continue; if (!byRule.has(r)) byRule.set(r, []); byRule.get(r).push(net); }
    for (const [r, list] of byRule) {
      let rep, ctx;
      try {
        ctx = SI.context(doc, defs, {project, boardNetsDoc, returnRadius: most(r.distance, 0), capRadius: most(r.capDistance, 0), minVoid: r.minVoid});
        rep = SI.analyze(doc, defs, {context: ctx, nets: list.sort()});
      } catch (e) { notes.push("Return path: " + e.message); continue; }
      const seen = new Set();
      for (const e of rep.events) {
        const isVoid = e.kind === "void" || e.kind === "partial" || e.kind === "no-reference", isSplit = e.kind === "split" || e.kind === "split-crossing";
        if (isVoid && r.voids === false || isSplit && r.splits === false) continue;
        if (isVoid && e.kind !== "no-reference" && (e.length ?? 0) < (r.minVoid > 0 ? most(r.minVoid, 0) : 0) - EPS) continue;
        const k = e.kind + e.id + e.ref + Math.round(e.at[0] * 100) + "," + Math.round(e.at[1] * 100); if (seen.has(k)) continue; seen.add(k);
        const fix = isSplit ? "Route over continuous " + (e.from || "reference") + " copper, or place a stitching capacitor between " + (e.from || "the planes") + " and " + (e.to || "the other plane") + " where the track crosses."
          : e.kind === "no-reference" ? "Move the track to a layer next to a plane, or add a plane under it." : "Fill the void on " + e.ref + " under the track, or reroute around it.";
        flag(r, {id: e.id, title: "Net " + e.net + " (" + e.layer + ")", what: isSplit ? "Plane split" : e.kind === "no-reference" ? "No reference plane" : "Reference void",
          detail: [e.said?.detail || e.detail, ". Fix: " + fix], at: e.at, kind: e.kind, reference: e.ref || null, ...(e.length != null ? {actual: e.length} : {})});
      }
      if (r.layerChange !== false) for (const x of rep.returns) {
        if (x.status === "ok") continue;
        const sug = x.kind === "missing-via" ? suggest(ctx, x, {distance: r.distance}) : null;
        const allRefs = [...(x.refsFrom || []), ...(x.refsTo || [])];
        const netNames = [...new Set(allRefs.map(q => q.net).filter(isRef))];
        const unassignedLayers = [...new Set(allRefs.filter(q => !isRef(q.net)).map(q => q.layer))];
        const detail = x.kind === "missing-via" ? ["Layer change " + x.from + " → " + x.to + (x.chain ? " (" + x.chain.kind + " vias)" : "") + ": no stitching via or via chain within ", r.distance, ". Fix: ", ...(sug ? ["add a " + sug.net + " via at (", sug.at[0], ", ", sug.at[1], ")."] : ["add a via of the reference net next to the signal via (Tools › Stitching › Return Path Vias)."])]
          : x.kind === "net-change" ? ["Reference changes net at " + x.from + " → " + x.to + " with no stitching capacitor within ", r.capDistance, ". Fix: place a capacitor between " + (netNames.join(" and ") || "the reference planes") + " next to the via."]
          : x.kind === "unassigned-plane" ? "Layer change " + x.from + " → " + x.to + ": reference plane " + (unassignedLayers.join(" and ") || "layer") + " has no assigned net. Fix: name the plane layer after a board net in the Layer Stack Manager or pour a plane polygon so return-path stitching can be verified."
          : "No reference plane on one side of the layer change " + x.from + " → " + x.to + ".";
        flag(r, {id: x.via, title: "Net " + x.net + " via " + x.from + " → " + x.to, what: "Return path", detail, at: x.at, kind: x.kind, ...(x.status === "warn" ? {severity: "warning"} : {}), ...(sug ? {fix: sug} : {}), ...(x.distance != null ? {actual: x.distance} : {})});
      }
    }
  }
  // ------------------------------------------------------------------ live return-path feedback while routing
  // Lightweight per-revision board cache: indexes only the nominal reference layers touched by the
  // active routing layer (via WaffleSI.copperIndex), keeping per-frame pointer evaluation sub-millisecond.
  const liveCaches = new WeakMap();
  const pourSigOf = doc => {
    const p = WaffleCopper.regions(doc), P = globalThis.WafflePCBPours, fnv = globalThis.WaffleGeometry.fnv1a;
    if (!p.length) return "0";
    let h = fnv(String(p.length));
    for (let i = 0; i < p.length; i++) {
      const r = p[i], dk = P?.dataKey ? P.dataKey(r) : r.data;
      const dks = typeof dk?.toJSON === "function" ? dk.toJSON() : typeof dk === "string" ? dk : "";
      const b = r.bounds ? r.bounds.map(v => (v * 1e4) | 0).join(",") : "";
      h = fnv((r.count || 0) + "\u0001" + (r.layer || "") + "\u0001" + (r.net || "") + "\u0001" + dks + "\u0001" + b, h);
    }
    return p.length + ":" + (h >>> 0);
  };
  const optsSig = o => [o?.returnRadius ?? "", o?.capRadius ?? "", o?.antipad ?? "", o?.minVoid ?? ""].join("|");
  function liveContext(doc, defs = new Map(), opts = {}) {
    const St = globalThis.WaffleStackup, SI = globalThis.WaffleSI;
    if (!St || !SI) return null;
    const rev = opts.revision ?? 0, proj = opts.project ?? null, psig = pourSigOf(doc);
    const itemsLen = doc?.items?.length ?? 0, stackSig = St.signature?.(doc) ?? "", outlineLen = doc?.outline?.length ?? 0;
    const rulesRef = opts.rules ?? null, rKey = optsSig(opts);
    const cached = liveCaches.get(doc);
    if (cached && cached.rev === rev && cached.proj === proj && cached.psig === psig && cached.defs === defs &&
        cached.itemsLen === itemsLen && cached.stackSig === stackSig && cached.outlineLen === outlineLen && cached.rules === rulesRef) {
      if (cached.rKey !== rKey) { cached.rKey = rKey; cached.opts = opts; cached.clearRuleCache(); }
      return cached;
    }
    const stack = St.get(doc, defs);
    const copperLayers = stack.layers.filter(St.isCopper);
    const keys = copperLayers.map(l => l.key);
    const order = new Map(keys.map((k, i) => [k, i]));
    const layerOf = new Map(copperLayers.map(l => [l.key, l]));
    const typeOf = new Map(copperLayers.map(l => [l.key, l.type]));
    const subs = new Map(St.substacks(stack).map(s => [s.id, s]));
    let regions = null;
    try { const R = globalThis.WaffleRigidFlex?.regionsResolved?.(doc, defs); if (R?.split) regions = R; } catch { regions = null; }
    const spanOf = (a, b) => { const i = order.get(a), j = order.get(b); return i == null || j == null ? [0, keys.length - 1] : [Math.min(i, j), Math.max(i, j)]; };
    let q = null, pairs = [];
    try {
      q = globalThis.WaffleRules?.resolver?.(doc, {project: proj, ...(rulesRef ? {rules: rulesRef} : {}), defs}) || null;
      pairs = globalThis.WaffleRules?.diffPairs?.(doc, {project: proj}) || [];
    } catch { /* rules optional */ }
    const pairOf = new Map();
    for (const p of pairs) if (p.positive && p.negative) { pairOf.set(p.positive, {name: p.name, mate: p.negative}); pairOf.set(p.negative, {name: p.name, mate: p.positive}); }
    // The span of a hole, narrower where its board region has not all of the layers (WaffleLayers.holeLayers).
    const holeRegions = globalThis.WaffleLayers.regionsOf(doc), holeSpan = (i, part, span) => {
      const here = globalThis.WaffleLayers.holeLayers(i, part, doc, holeRegions);
      return here ? here.length ? spanOf(here[0], here.at(-1)) : [0, -1] : span;
    };
    const vias = [], holes = [], caps = [], segs = [], tracksByNet = new Map(), holeIdx = makeBoxIndex(CELL);
    const push = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
    const addHole = h => {
      holes.push(h);
      holeIdx.add(h, h.at[0] - h.r, h.at[1] - h.r, h.at[0] + h.r, h.at[1] + h.r);
    };
    for (const i of doc.items || []) {
      if (i.kind === "track" && !i.fill && !i.cutout && !isKeepout(i) && isCopper(i.layer || "Top") && Array.isArray(i.points)) {
        const net = i.net || "", w = +i.width || .15, layer = i.layer || "Top";
        for (let k = 1; k < i.points.length; k++) {
          const a = i.points[k - 1], b = i.points[k];
          if (dist(a, b) <= EPS) continue;
          const s = {n: segs.length, id: i.id, net, layer, w, a, b};
          segs.push(s);
          if (net) push(tracksByNet, net, s);
        }
      } else if (i.kind === "via" && Number.isFinite(i.x) && Number.isFinite(i.y)) {
        const v = {id: i.id, net: i.net || "", at: [i.x, i.y], r: (+i.diameter || .6) / 2, span: holeSpan(i, null, (!i.fromLayer && !i.toLayer) ? [0, keys.length - 1] : spanOf(i.fromLayer, i.toLayer))};
        vias.push(v); addHole(v);
      } else if (i.kind === "pad" && i.drill > 0 && i.plated !== false && !i.holeOnly && Number.isFinite(i.x) && Number.isFinite(i.y)) {
        addHole({id: i.id, net: i.net || "", at: [i.x, i.y], r: Math.max(+i.w || 0, +i.h || 0, +i.diameter || 0, +i.drill || 0, +i.slotLength || 0) / 2, span: holeSpan(i, null, [0, keys.length - 1])});
      } else if (i.kind === "part") {
        if (/^C\d/i.test(i.ref || "") && i.pinNets) caps.push({id: i.id, ref: i.ref, at: [i.x, i.y], nets: new Set(Object.values(i.pinNets).filter(Boolean))});
        const res = partPins(i, defs);
        if (res) for (const p of res.pins) {
          if (p.drill > 0 && p.plated !== false && !p.holeOnly && p.at && p.net) {
            addHole({id: i.id, net: p.net, at: p.at, r: Math.max(+p.w || 0, +p.h || 0, +p.diameter || 0, +p.drill || 0, +p.slotLength || 0) / 2, span: holeSpan(p, i, [0, keys.length - 1])});
          }
        }
      }
    }
    let segIdx = null;
    function near(a, b, m, visit) {
      if (!segs.length) return;
      if (!segIdx) {
        segIdx = makeBoxIndex(CELL);
        for (const s of segs) segIdx.add(s, Math.min(s.a[0], s.b[0]) - s.w, Math.min(s.a[1], s.b[1]) - s.w, Math.max(s.a[0], s.b[0]) + s.w, Math.max(s.a[1], s.b[1]) + s.w);
      }
      segIdx.query(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1]), m, visit);
    }
    const holesNear = (p, r, visit) => holeIdx.query(p[0], p[1], p[0], p[1], r, visit);
    const capsNear = SI.makeCapQuery(caps);
    let obsQuery = null;
    function obstaclesNear(p, r, visit) {
      obsQuery ??= buildObstacles(doc, defs);
      obsQuery(p, r, visit);
    }
    const copper = new Map(), cache = new Map(), profileOf = new Map(), ruleCache = new Map(), segCache = new Map();
    let boardNets = null;
    const getBoardNets = () => (boardNets ??= St.boardNets(doc));
    function layer(key) {
      if (!key) return null;
      let c = copper.get(key);
      if (c) return c;
      c = SI.copperIndex(doc, defs, key, typeOf.get(key), null, {layer: layerOf.get(key), getBoardNets});
      copper.set(key, c);
      return c;
    }
    const ctx = {rev, proj, psig, defs, itemsLen, stackSig, outlineLen, rules: rulesRef, rKey, opts, doc, stack, keys, order, layerOf, typeOf, subs, regions, q, cache,
      vias, holes, caps, tracksByNet, netRun: n => tracksByNet.get(n) || [], near, holesNear, capsNear, obstaclesNear, layer, segCache,
      clearRuleCache: () => ruleCache.clear()};
    // The references of a net on a layer (SI.nominalRefs), for a run of its track when given (SI.run).
    function nominalFor(net, key, stackId = null, along = null) {
      const ck = net + "\u0001" + key + "\u0001" + (stackId || ""), pair = pairOf.get(net);
      let prof = profileOf.get(ck);
      if (prof === undefined) {
        prof = null;
        try {
          const c = pair ? q?.("diffPairsRouting", {pairName: pair.name, layer: key, stack: stackId || undefined}) : q?.("width", {net, layer: key, stack: stackId || undefined});
          prof = c?.impedance?.profile || null;
        } catch { /* fallback to stack geometry */ }
        profileOf.set(ck, prof);
      }
      const nr = SI.nominalRefs(ctx, key, stackId, prof, along);
      return {refs: nr.refs, checks: nr.checks, geom: nr.geom, isDiff: !!pair};
    }
    const solveZ = (key, up, down, w, gap, nominal = null, stackId = null) =>
      globalThis.WaffleImpedance ? SI.solvePiece(ctx, key, stackId, up, down, w, gap, nominal).z : null;
    function ruleOptsFor(net) {
      if (ruleCache.has(net)) return ruleCache.get(net);
      const D = SI.DEFAULTS, o = ctx.opts;
      let ro = {returnRadius: o.returnRadius ?? D.returnRadius, capRadius: o.capRadius ?? D.capRadius, antipad: o.antipad ?? D.antipad, minVoid: o.minVoid ?? D.minVoid, voids: true, splits: true, layerChange: true};
      if (q) {
        try {
          const pair = pairOf.get(net);
          const m = q("returnPath", {kind: "net", name: net, net, ...(pair ? {pairName: pair.name} : {})});
          if (m) ro = {
            returnRadius: o.returnRadius ?? m.distance ?? ro.returnRadius,
            capRadius: o.capRadius ?? m.capDistance ?? ro.capRadius,
            antipad: ro.antipad,
            minVoid: o.minVoid ?? m.minVoid ?? ro.minVoid,
            voids: m.voids !== false,
            splits: m.splits !== false,
            layerChange: m.layerChange !== false
          };
        } catch { /* default opts */ }
      }
      ruleCache.set(net, ro);
      return ro;
    }
    ctx.nominalFor = nominalFor;
    ctx.solveZ = solveZ;
    ctx.ruleOptsFor = ruleOptsFor;
    liveCaches.set(doc, ctx);
    return ctx;
  }

  // Fallback reference outward from a voided nominal side at point p (respecting rigid-flex substack).
  function fallbackRefAt(ctx, sideLayer, dir, p, stackId = null) {
    const sub = (ctx.subs.get(stackId || "main") || ctx.subs.get("main"));
    const subKeys = sub ? sub.layers.filter(l => l.key && ctx.order.has(l.key)).map(l => l.key) : ctx.keys;
    const start = subKeys.indexOf(sideLayer);
    if (start < 0) return null;
    for (let j = start + dir; j >= 0 && j < subKeys.length; j += dir) {
      const C = ctx.layer(subKeys[j]);
      if (C && !C.empty && C.at(p[0], p[1]) >= 0) return subKeys[j];
    }
    return null;
  }
  function addTouchingLayers(list, net, at, r, lo, hi, ctx, touched) {
    for (const s of list || []) {
      if (s.net !== net) continue;
      const li = ctx.order.get(s.layer);
      if (li == null || li < lo || li > hi) continue;
      if (Math.min(dist(s.a, at), dist(s.b, at)) <= r + s.w / 2 + .02) touched.add(s.layer);
    }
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
    if (!opts.includePower && isPower(primaryNet) && (!pair || isPower(pair.negative))) return null;
    const ctx = liveContext(doc, defs, opts);
    if (!ctx) return null;
    const lastLayer = ctx.keys.length - 1;
    const spanOf = (a, b) => { const i = ctx.order.get(a), j = ctx.order.get(b); return i == null || j == null ? [0, lastLayer] : [Math.min(i, j), Math.max(i, j)]; };
    const pendingVias = (preview.vias || []).map((v, idx) => {
      const fromLayer = v.fromLayer || null, toLayer = v.toLayer || null;
      return {
        id: v.id || ("_pv" + idx), net: v.net || primaryNet,
        at: v.at ? [v.at[0], v.at[1]] : [v.x, v.y],
        r: (+v.diameter || .6) / 2,
        fromLayer, toLayer,
        span: fromLayer && toLayer ? spanOf(fromLayer, toLayer) : [0, lastLayer]
      };
    }).filter(v => Number.isFinite(v.at[0]) && Number.isFinite(v.at[1]));
    const pendingViasByNet = new Map();
    for (const v of pendingVias) { const l = pendingViasByNet.get(v.net); if (l) l.push(v); else pendingViasByNet.set(v.net, [v]); }
    const pendingSegs = [], lastHeadByNet = new Map();
    for (let ti = 0; ti < tracks.length; ti++) {
      const tr = tracks[ti];
      const pts = tr.points || [], net = tr.net || primaryNet, layer = tr.layer || preview.layer || "Top", w = +tr.width || +preview.width || .15;
      if (!ctx.order.has(layer)) continue;
      for (let k = 1; k < pts.length; k++) {
        const a = pts[k - 1], b = pts[k], len = dist(a, b);
        if (len > EPS) {
          const idx = pendingSegs.length;
          pendingSegs.push({a, b, len, w, layer, net, head: !!tr.head, ti});
          if (tr.head) lastHeadByNet.set(net, idx);
        }
      }
    }
    if (!pendingSegs.length) return null;

    const issues = [], headRefs = [], headRefSeen = new Set();
    const recordHeadRef = x => {
      if (!x.layer) return;
      const k = x.layer + "\u0001" + x.net + "\u0001" + x.status;
      if (headRefSeen.has(k)) return;
      headRefSeen.add(k);
      headRefs.push({layer: x.layer, net: x.net, status: x.status});
    };
    const gapEst = pair && Number.isFinite(preview.gap) ? preview.gap : null;
    const viasSig = pendingVias.length ? pendingVias.map(v => v.net + ":" + v.at[0] + "," + v.at[1] + ":" + v.r).join("|") : "";
    const hasAntipadHole = (net, a, b, mid, len, ro) => {
      let hit = false;
      const lim = ro.antipad;
      const checkHole = h => {
        if (hit || h.net !== net) return;
        const r = h.r + lim;
        if (dist(a, h.at) <= r + EPS && dist(b, h.at) <= r + EPS) hit = true;
      };
      ctx.holesNear(mid, len / 2 + lim + .02, checkHole);
      if (!hit) for (const pv of pendingViasByNet.get(net) || []) { checkHole(pv); if (hit) break; }
      return hit;
    };

    // Pre-group pending segments by (net, layer) so per-segment preview/cache-key lookup is O(1).
    const previewByNetLayer = new Map();
    for (let si = 0; si < pendingSegs.length; si++) {
      const s = pendingSegs[si], k = s.net + "\u0001" + s.layer;
      let g = previewByNetLayer.get(k);
      if (!g) previewByNetLayer.set(k, g = {list: [], key: null});
      g.list.push(s);
    }
    // Inspect each live segment for voids, partial reference, plane splits and Z0 jumps.
    for (let si = 0; si < pendingSegs.length; si++) {
      const s = pendingSegs[si];
      if (!opts.includePower && isPower(s.net)) continue;
      const ro = ctx.ruleOptsFor(s.net);
      const isHeadTip = s.head && lastHeadByNet.get(s.net) === si;
      // (its references read the net's run on the layer: the board's tracks and the preview's, SI.runOf)
      const pg = previewByNetLayer.get(s.net + "\u0001" + s.layer), preview = pg.list;
      const segKey = !s.head ? [s.net, s.layer, s.w, s.a[0], s.a[1], s.b[0], s.b[1], gapEst ?? "", ro.voids, ro.splits, ro.minVoid, ro.antipad, viasSig, pg.key ??= preview.map(p => p.a + "," + p.b).join(";")].join("\u0001") : null;
      if (segKey && ctx.segCache.has(segKey)) {
        const cachedIssues = ctx.segCache.get(segKey);
        if (cachedIssues.length) issues.push(...cachedIssues);
        continue;
      }
      const SI = globalThis.WaffleSI;
      const segIssues = [], regPieces = SI.regionPieces(ctx, s);
      let along = null;
      for (let ri = 0; ri < regPieces.length; ri++) {
        const rp = regPieces[ri], rpLen = dist(rp.a, rp.b);
        if (rpLen <= EPS) continue;
        const nom = ctx.nominalFor(s.net, s.layer, rp.stack, along ??= SI.run(ctx, preview, SI.runOf(ctx, s.net, s.layer))), [up, down] = nom.refs;
        if (!up && !down) {
          segIssues.push({kind: "no-reference", severity: "warn", net: s.net, layer: s.layer, a: rp.a, b: rp.b, at: lerp(rp.a, rp.b, .5), len: r3(rpLen), ref: null,
            detail: "No reference plane adjacent to " + s.layer});
          continue;
        }
        const spans = SI.segmentSpans(ctx, rp.a, rp.b, s.w, up, down);
        // Record active reference at each routed head tip (last span of each head net's final segment).
        if (isHeadTip && ri === regPieces.length - 1 && spans.length) {
          const tail = spans[spans.length - 1];
          recordHeadRef(tail.up);
          recordHeadRef(tail.down);
        }
        let prevNets = [null, null];
        for (const sp of spans) {
          const a = lerp(rp.a, rp.b, sp.t0), b = lerp(rp.a, rp.b, sp.t1), len = dist(a, b), mid = lerp(a, b, .5);
          const voidSide = sp.up.status === "void" || sp.up.status === "partial" || sp.down.status === "void" || sp.down.status === "partial";
          const antipad = voidSide ? hasAntipadHole(s.net, a, b, mid, len, ro) : false;
          // Split crossing between adjacent spans on the same nominal reference layer (the sides whose
          // reference controls the return current, SI.nominalRefs, here and below).
          for (let idx = 0; idx < 2; idx++) {
            const side = idx ? sp.down : sp.up;
            if (!nom.checks[idx]) continue;
            if (ro.splits && prevNets[idx] != null && side.net != null && prevNets[idx] !== side.net) {
              segIssues.push({kind: "split-crossing", severity: "fail", net: s.net, layer: s.layer, ref: side.layer, from: prevNets[idx], to: side.net, a, b: a, at: a, len: 0,
                detail: "Crosses plane split " + prevNets[idx] + " → " + side.net + " on " + side.layer});
            }
            if (side.net != null) prevNets[idx] = side.net;
          }
          if (antipad) continue;
          // Straddling a split along the span.
          for (const side of [sp.up, sp.down].filter((x, j) => nom.checks[j])) {
            if (ro.splits && side.status === "split") {
              segIssues.push({kind: "split", severity: "fail", net: s.net, layer: s.layer, ref: side.layer, from: side.net, to: side.other || null, a, b, at: mid, len: r3(len),
                detail: "Straddles split on " + side.layer + " (" + side.net + (side.other ? " / " + side.other : "") + ")"});
            }
          }
          // Reference void / partial coverage + live Z0 discontinuity estimate.
          const gaps = [sp.up, sp.down].filter((x, j) => nom.checks[j] && (x.status === "void" || x.status === "partial"));
          if (ro.voids && len >= ro.minVoid - EPS && gaps.length) {
            const bad = gaps[0];
            const actUp = sp.up.status === "void" ? fallbackRefAt(ctx, sp.up.layer, -1, mid, rp.stack) : sp.up.layer;
            const actDown = sp.down.status === "void" ? fallbackRefAt(ctx, sp.down.layer, 1, mid, rp.stack) : sp.down.layer;
            const zNom = ctx.solveZ(s.layer, up, down, s.w, gapEst, nom, rp.stack);
            const zAct = ctx.solveZ(s.layer, actUp, actDown, s.w, gapEst, nom, rp.stack);
            const zDeltaPct = zNom && zAct ? Math.round((zAct - zNom) / zNom * 100) : null;
            const kind = bad.status === "void" ? "void" : "partial";
            const severity = bad.status === "void" ? "fail" : "warn";
            const zNote = zNom && zAct && Math.abs(zAct - zNom) >= 1 ? " (" + Math.round(zNom) + "→" + Math.round(zAct) + " Ω)" : "";
            segIssues.push(Waffle.units.record({kind, severity, net: s.net, layer: s.layer, ref: bad.layer, a, b, at: mid, len: r3(len), zNom: zNom != null ? r1(zNom) : null, zAct: zAct != null ? r1(zAct) : null, zDeltaPct,
              detail: [(kind === "void" ? "Reference void" : "Partial reference") + " on " + bad.layer + " (", Waffle.units.length(len, 3), ")" + zNote]}, "detail"));
          }
        }
      }
      if (segIssues.length) issues.push(...segIssues);
      if (segKey) {
        if (ctx.segCache.size > 4096) ctx.segCache.clear();
        ctx.segCache.set(segKey, segIssues);
      }
    }

    // Inspect pending layer-change vias for return-path continuity and suggest companion stitching vias.
    const viaResults = [];
    let suggestedVia = null;
    const refsNearPoint = (net, layerKey, pt, antipad) => {
      let stackId = null;
      if (ctx.regions?.split) {
        try { const s = ctx.regions.regionAt(pt)?.stack; if (s && s !== "main") stackId = s; } catch { /* main */ }
      }
      const nom = ctx.nominalFor(net, layerKey, stackId), out = [];
      for (const [j, rk] of nom.refs.entries()) {
        if (!rk || !nom.checks[j]) continue;
        const C = ctx.layer(rk);
        if (!C || C.empty) continue;
        // Sample just outside the signal via antipad in 4 directions if the exact centre is voided.
        let r = C.at(pt[0], pt[1]);
        if (r < 0) {
          const off = antipad + .4;
          for (const [dx, dy] of [[off, 0], [-off, 0], [0, off], [0, -off]]) { r = C.at(pt[0] + dx, pt[1] + dy); if (r >= 0) break; }
        }
        const n = C.net(r);
        if (n) out.push({layer: rk, net: n});
      }
      return out;
    };
    const chains = globalThis.WaffleSI.hdiChains(ctx, null, null, {
      vias: pendingVias,
      tracksAt: (v, li) => {
        const hit = new Set();
        for (const [list, key] of [[pendingSegs, s => "p:" + s.ti], [ctx.tracksByNet.get(v.net) || [], s => "b:" + s.id]]) {
          for (const s of list) if (s.net === v.net && ctx.order.get(s.layer) === li && Math.min(dist(s.a, v.at), dist(s.b, v.at)) <= v.r + s.w / 2 + 1e-3) hit.add(key(s));
        }
        return hit;
      }
    });
    const destLayer = preview.layer && ctx.order.has(preview.layer) ? preview.layer : null;
    const destLi = destLayer ? ctx.order.get(destLayer) : -1;
    const destW = +preview.width || .15;
    for (let vi = 0; vi < pendingVias.length; vi++) {
      const pv = pendingVias[vi], ch = chains.get(pv);
      if (ch && ch.head !== pv) continue;
      if (!opts.includePower && isPower(pv.net)) continue;
      const pvro = ctx.ruleOptsFor(pv.net);
      if (!pvro.layerChange) continue;
      const spanLo = ch ? ch.lo : pv.span[0], spanHi = ch ? ch.hi : pv.span[1];
      const members = ch ? ch.vias : [pv];
      const touched = new Set(), viaAtForLayer = new Map();
      for (const m of members) {
        const before = new Set();
        addTouchingLayers(pendingSegs, pv.net, m.at, m.r, spanLo, spanHi, ctx, before);
        addTouchingLayers(ctx.tracksByNet.get(pv.net), pv.net, m.at, m.r, spanLo, spanHi, ctx, before);
        for (const lk of before) {
          const li = ctx.order.get(lk);
          if (ch && li > spanLo && li < spanHi) continue; // skip internal HDI chain link jogs
          touched.add(lk);
          if (!viaAtForLayer.has(lk)) viaAtForLayer.set(lk, m.at);
        }
        if (destLayer && !touched.has(destLayer) && destLi >= spanLo && destLi <= spanHi) {
          let lastForNet = true;
          if (!preview.end) for (let k = vi + 1; k < pendingVias.length; k++) {
            const o = pendingVias[k];
            if (o.net === pv.net && (!ch || !ch.vias.includes(o))) { lastForNet = false; break; }
          }
          const atAnchor = preview.end
            ? dist(preview.end, m.at) <= m.r + destW / 2 + .02
            : lastForNet && !pendingSegs.some(s => s.net === pv.net && s.layer === destLayer);
          if (atAnchor) { touched.add(destLayer); if (!viaAtForLayer.has(destLayer)) viaAtForLayer.set(destLayer, m.at); }
        }
      }
      if (touched.size < 2) {
        if (ch) {
          const fl = ctx.keys[ch.lo], tl = ctx.keys[ch.hi];
          if (fl && tl && fl !== tl) { touched.add(fl); touched.add(tl); viaAtForLayer.set(fl, ch.vias[0].at); viaAtForLayer.set(tl, ch.vias[ch.vias.length - 1].at); }
        } else if (pv.fromLayer && pv.toLayer && pv.fromLayer !== pv.toLayer) {
          touched.add(pv.fromLayer); touched.add(pv.toLayer);
        }
      }
      const layers = [...touched];
      if (layers.length < 2) continue;
      for (let i = 0; i < layers.length; i++) for (let j = i + 1; j < layers.length; j++) {
        const from = layers[i], to = layers[j];
        const ptFrom = viaAtForLayer.get(from) || pv.at, ptTo = viaAtForLayer.get(to) || pv.at;
        const A = refsNearPoint(pv.net, from, ptFrom, pvro.antipad), B = refsNearPoint(pv.net, to, ptTo, pvro.antipad);
        const row = {via: pv.id, net: pv.net, at: pv.at, from, to, refsFrom: A, refsTo: B, status: "ok", kind: null, distance: null, byAt: null, fix: null, detail: "", ...(ch ? {chain: {kind: ch.kind, vias: ch.vias.map(x => x.id)}} : {})};
        const c = globalThis.WaffleSI.classifyReturn(ctx, pv.at, A, B, pvro);
        row.status = c.status; row.kind = c.kind;
        if (c.d != null) row.distance = r3(c.d);
        if (c.byAt != null) row.byAt = c.byAt;
        if (c.byChain) row.byChain = c.byChain;
        if (c.kind === "no-reference") row.detail = "No reference plane on one side of " + from + " → " + to;
        else if (c.kind === "shared") row.detail = "Shared reference " + c.shared.layer;
        else if (c.kind === "via") row.detail = ["Stitched by " + c.byNet + (c.byChain ? " via chain" : " via") + " (", row.distance, ")"];
        else if (c.kind === "missing-via") {
          row.refNet = c.refNet;
          const sug = suggest(ctx, row, {distance: pvro.returnRadius, viaRadius: pv.r, extraSegs: pendingSegs, extraHoles: pendingVias, outline: doc.outline, doc});
          row.fix = sug;
          row.detail = ["No " + (sug?.net || c.refNet) + " stitching via within ", pvro.returnRadius, " (" + from + " → " + to + ")"];
          if (sug && !suggestedVia) suggestedVia = sug;
        } else if (c.kind === "unassigned-plane") row.detail = "Unassigned reference plane at " + from + " → " + to;
        else if (c.kind === "capacitor") row.detail = ["Return coupled via " + c.by + " (", row.distance, ")"];
        else row.detail = "Reference net changes at " + from + " → " + to + " — add stitching capacitor";
        viaResults.push(Waffle.units.record(row, "detail"));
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
        const rn = firstIssue.fix?.net || firstIssue.refNet || "return";
        summary = "Missing " + rn + " stitch via (" + firstIssue.from + "→" + firstIssue.to + ")";
        chip = "No " + rn + " return via";
      } else if (firstIssue.kind === "net-change") {
        summary = "Ref net change — add stitch cap";
        chip = "Need stitch cap";
      } else {
        summary = firstIssue.said?.detail || firstIssue.detail;
        chip = firstIssue.kind === "no-reference" ? "No ref plane" : "Check return path";
      }
    } else if (refNames.length) {
      const okVia = viaResults.find(v => v.kind === "via");
      summary = ["Ref " + refNames.join("/"), okVia ? [" · via ", okVia.distance] : ""];
      chip = "Ref " + refNames.join("/");
    } else if (headRefs.length) {
      summary = "Ref " + headRefs[0].layer;
      chip = "Ref " + headRefs[0].layer;
    }
    return Waffle.units.record({net: primaryNet, pair, layer: preview.layer || pendingSegs[pendingSegs.length - 1].layer, refs: headRefs, status, tone: status, issues, vias: viaResults, summary, chip, suggestedVia}, "summary");
  }

  // Draw live return-path markers directly over the in-progress route on the PCB canvas.
  function drawLive(g, rep, env = {}) {
    const C = globalThis.WaffleSI?.COLORS;
    if (!rep || !C) return;
    const scale = env.scale || 1, px = 1 / scale;
    g.save();
    g.lineCap = "round"; g.lineJoin = "round";
    for (const e of rep.issues || []) {
      const color = e.kind === "partial" ? C.partial : (e.kind === "void" || e.severity === "fail") ? C.void : C.warn;
      if (e.kind === "split-crossing") {
        // Crossbar at the exact plane-split boundary.
        const r = Math.max(.45, 7 * px);
        g.strokeStyle = "#141414"; g.lineWidth = 4 * px; g.globalAlpha = .75;
        g.beginPath(); g.moveTo(e.at[0] - r, e.at[1] - r); g.lineTo(e.at[0] + r, e.at[1] + r);
        g.moveTo(e.at[0] - r, e.at[1] + r); g.lineTo(e.at[0] + r, e.at[1] - r); g.stroke();
        g.strokeStyle = C.split; g.lineWidth = 2.2 * px; g.globalAlpha = .95; g.stroke();
      } else if (e.a && e.b) {
        // Void / partial / straddled-split span highlight.
        const strokeCol = e.kind === "split" ? C.split : color;
        g.strokeStyle = "#141414"; g.lineWidth = Math.max(.35, 5.5 * px); g.globalAlpha = .55;
        g.beginPath(); g.moveTo(e.a[0], e.a[1]); g.lineTo(e.b[0], e.b[1]); g.stroke();
        g.strokeStyle = strokeCol; g.lineWidth = Math.max(.22, 3 * px); g.globalAlpha = .95;
        g.setLineDash([5 * px, 3.5 * px]);
        g.beginPath(); g.moveTo(e.a[0], e.a[1]); g.lineTo(e.b[0], e.b[1]); g.stroke();
        g.setLineDash([]);
        // Midpoint warning dot.
        g.fillStyle = strokeCol;
        g.beginPath(); g.arc(e.at[0], e.at[1], Math.max(.18, 3.5 * px), 0, Math.PI * 2); g.fill();
      }
    }
    for (const v of rep.vias || []) {
      if (v.status === "ok" && v.byAt) {
        // Green link showing the active return via / cap carrying return current.
        g.strokeStyle = C.retOk; g.lineWidth = 1.6 * px; g.globalAlpha = .8;
        g.setLineDash([3 * px, 3 * px]);
        g.beginPath(); g.moveTo(v.at[0], v.at[1]); g.lineTo(v.byAt[0], v.byAt[1]); g.stroke();
        g.setLineDash([]);
        g.beginPath(); g.arc(v.byAt[0], v.byAt[1], Math.max(.35, 5.5 * px), 0, Math.PI * 2); g.stroke();
      } else if (v.status !== "ok") {
        const col = v.status === "fail" ? C.ret : C.warn;
        g.strokeStyle = col; g.lineWidth = 2 * px; g.globalAlpha = .92;
        g.setLineDash([3.5 * px, 2.5 * px]);
        g.beginPath(); g.arc(v.at[0], v.at[1], Math.max(.5, 8 * px), 0, Math.PI * 2); g.stroke();
        g.setLineDash([]);
        if (v.fix?.at) {
          // Ghost companion stitching via site + return loop link.
          g.strokeStyle = C.retOk; g.lineWidth = 1.6 * px; g.globalAlpha = .85;
          g.setLineDash([3 * px, 3 * px]);
          g.beginPath(); g.moveTo(v.at[0], v.at[1]); g.lineTo(v.fix.at[0], v.fix.at[1]); g.stroke();
          g.setLineDash([]);
          const r = (v.fix.diameter || .6) / 2;
          g.fillStyle = C.retOk; g.globalAlpha = .26;
          g.beginPath(); g.arc(v.fix.at[0], v.fix.at[1], Math.max(r, 5 * px), 0, Math.PI * 2); g.fill();
          g.globalAlpha = .85; g.strokeStyle = C.retOk; g.lineWidth = 1.8 * px; g.stroke();
          g.beginPath(); g.arc(v.fix.at[0], v.fix.at[1], Math.max(r * .45, 2 * px), 0, Math.PI * 2); g.stroke();
        }
      }
    }
    g.restore();
  }

  // ------------------------------------------------------------------ editor integration
  let host = null, lastLive = null, lastEval = null, offPref = null, syncSeq = 0;
  function isLiveOn() {
    try { return !!(globalThis.WafflePref?.get?.("routing.liveReturnPath", true) ?? true); }
    catch { return true; }
  }
  function syncLiveUi(next) {
    syncSeq++;
    globalThis.WaffleNavCommon?.setChecked?.("return-path-live", next);
    if (!next) { lastLive = null; lastEval = null; globalThis.WaffleRouteFeel?.returnPath?.(null); }
    host?.invalidate?.();
  }
  function setLive(v) {
    const next = !!v, before = syncSeq;
    try { globalThis.WafflePref?.set?.("routing.liveReturnPath", next); } catch { /* storage */ }
    if (syncSeq === before) syncLiveUi(next);
    host?.info?.(next ? "Live return-path feedback on while routing." : "Live return-path feedback off.");
  }
  const fmtPt = (pt, u) => {
    const U = globalThis.Waffle?.units, unit = U ? U.normal(u) : "mm";
    const f = v => U ? U.format(v, unit, unit === "mil" ? 2 : 3) : r3(v) + " mm";
    return f(pt[0]) + ", " + f(pt[1]);
  };
  function placeSuggestedVia(h = host) {
    const fix = lastLive?.suggestedVia;
    if (!h || !fix) { h?.info?.("No companion stitching via site is currently suggested."); return null; }
    const d = h.doc?.();
    if (d?.kind !== "pcb") return null;
    let added = null;
    const ok = h.edit?.(() => { added = apply(d, fix); }, "Add " + fix.net + " stitching via", () => added ? [added] : []);
    if (ok === false || !added) return null;
    liveCaches.delete(d);
    lastEval = null;
    const session = h.routeSessionNow?.();
    if (session?.world && globalThis.WaffleRouter?.updateWorld) {
      try { globalThis.WaffleRouter.updateWorld(session.world, {add: [added]}, h.defs?.()); }
      catch { /* world update optional */ }
    }
    h.info?.("Added " + fix.net + " return stitching via at (" + fmtPt(fix.at, h.units?.()) + ").");
    h.routeTool?.()?.refresh?.();
    h.invalidate?.();
    return added;
  }
  function attach(h) {
    if (host === h) return;
    host = h;
    offPref?.();
    if (!h) { offPref = null; lastLive = null; lastEval = null; return; }
    offPref = globalThis.WafflePrefs?.on?.("routing.liveReturnPath", e => syncLiveUi(!!e.value)) || null;
    h.registerAction("return-path-live", () => setLive(!isLiveOn()));
    h.registerAction("return-path-stitch", () => placeSuggestedVia(h));
    h.addRenderer((d, info) => {
      if (!info?.active) return null;
      const RF = globalThis.WaffleRouteFeel;
      const clear = () => {
        if (lastLive || lastEval) { lastLive = null; lastEval = null; RF?.returnPath?.(null); }
        return null;
      };
      if (d?.kind !== "pcb" || !isLiveOn()) return clear();
      const route = h.liveRoute?.();
      if (!route?.preview) return clear();
      const proj = h.project?.(), rev = h.revision?.() ?? 0, defs = h.defs?.(), psig = pourSigOf(d);
      let rep;
      if (lastEval && lastEval.doc === d && lastEval.preview === route.preview && lastEval.net === route.net &&
          lastEval.pair === route.pair && lastEval.proj === proj && lastEval.rev === rev && lastEval.defs === defs && lastEval.psig === psig) {
        rep = lastEval.rep;
      } else {
        try { rep = evaluateLive(d, defs, route, {project: proj, revision: rev}); } catch { rep = null; }
        lastEval = {doc: d, preview: route.preview, net: route.net, pair: route.pair, proj, rev, defs, psig, rep};
      }
      lastLive = rep;
      RF?.returnPath?.(rep);
      if (!rep || (!rep.issues.length && !rep.vias.length)) return null;
      return {overlay: (g, env) => drawLive(g, rep, env)};
    });
    globalThis.WaffleNavCommon?.setChecked?.("return-path-live", isLiveOn());
  }
  globalThis.WaffleNavCommon?.ready?.(attach);

  return Object.freeze({drc, suggest, sites, reference, apply, itemObstacles, obstacleHits, liveContext, evaluateLive, drawLive, placeSuggestedVia, attach, setLive, live: isLiveOn, lastLive: () => lastLive});
})();
