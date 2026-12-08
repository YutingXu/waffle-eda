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
  const STAGGER_REACH = 2.5;
  const r3 = v => Math.round(v * 1000) / 1000 + 0;
  const r1 = v => Math.round(v * 10) / 10 + 0;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const isPower = n => globalThis.WaffleSI?.POWER ? globalThis.WaffleSI.POWER.test(n) : !!globalThis.WaffleNetIntent?.isSupply(String(n ?? ""));
  const isCopper = k => globalThis.WaffleStackup?.copperIndex ? globalThis.WaffleStackup.copperIndex(k) != null : /^(Top|Bottom|Inner (?:[1-9]\d?|1[01]\d|12[0-6]))$/.test(k || "");
  const isRef = n => globalThis.WaffleStackup?.isReferenceNet ? globalThis.WaffleStackup.isReferenceNet(n) : (typeof n === "string" && n.length > 0 && n !== "(plane)");
  const segDist = globalThis.WaffleGeometry.pointSegmentDistance;
  const inside = globalThis.WaffleGeometry.inRing;
  const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  const CELL = 2;
  const cellKey = (cx, cy) => cx * 73856093 ^ cy * 19349663;
  const pushCell = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
  const putBox = (grid, x0, y0, x1, y1, item) => {
    const cx0 = Math.floor(x0 / CELL), cx1 = Math.floor(x1 / CELL), cy0 = Math.floor(y0 / CELL), cy1 = Math.floor(y1 / CELL);
    for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) pushCell(grid, cellKey(cx, cy), item);
  };
  const boardBoundary = (doc, o = {}) => {
    const BS = globalThis.WaffleBoardShape;
    let outline = Array.isArray(o.outline) && o.outline.length >= 3 ? o.outline : null;
    let cutouts = Array.isArray(o.cutouts) ? o.cutouts : null;
    if (doc && BS) {
      let flat = null;
      const fresh = BS.fresh?.(doc);
      const shape = fresh || (doc.boardShape?.contour?.length >= 3 && (!Array.isArray(doc.outline) || doc.outline.length < 3) ? doc.boardShape : null);
      if (shape && BS.flatten) { try { flat = BS.flatten(shape); } catch { flat = null; } }
      if (!outline && flat?.outline?.length >= 3) outline = flat.outline;
      if (!cutouts && flat?.cutouts?.length) cutouts = flat.cutouts;
      if (!cutouts && BS.holes) { try { cutouts = BS.holes(doc); } catch { cutouts = null; } }
    }
    if (!outline && Array.isArray(doc?.outline) && doc.outline.length >= 3) outline = doc.outline;
    return {outline, cutouts: cutouts || []};
  };
  // Spatial obstacle index for SMD pads, unplated holes/slots, keepouts and non-track copper fills.
  // Kept separate from plated return-via bridges so SMD pads cannot satisfy return-via stitching.
  const obstacleFallbackCache = new WeakMap();
  function buildObstacles(doc, defs) {
    const A = globalThis.Waffle, obs = [], grid = new Map();
    const add = (ob, x0, y0, x1, y1) => { ob._i = obs.length; obs.push(ob); putBox(grid, x0, y0, x1, y1, ob); };
    const allowViaKeepout = it => !it.keepoutRestrictions || it.keepoutRestrictions.includes("via");
    const addPoly = (pts, net, unplated) => {
      if (!Array.isArray(pts) || pts.length < 3) return;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const q of pts) { if (q[0] < x0) x0 = q[0]; if (q[0] > x1) x1 = q[0]; if (q[1] < y0) y0 = q[1]; if (q[1] > y1) y1 = q[1]; }
      add({kind: "poly", net, points: pts, unplated}, x0, y0, x1, y1);
    };
    const addSeg = (a, b, w, net, unplated) => {
      if (dist(a, b) <= EPS) return;
      add({kind: "seg", net, a, b, w, unplated}, Math.min(a[0], b[0]) - w, Math.min(a[1], b[1]) - w, Math.max(a[0], b[0]) + w, Math.max(a[1], b[1]) + w);
    };
    const addPad = (p, net, at, partAngle = 0, partMirror = false) => {
      if (!at || !Number.isFinite(at[0]) || !Number.isFinite(at[1])) return;
      const w = +p.w || +p.size || +p.diameter || .6, h = +p.h || +p.size || +p.diameter || .6;
      const drill = +p.drill || 0;
      if (drill > 0 && p.plated !== false && !p.holeOnly) {
        if (!net) {
          const r = Math.max(drill, +p.slotLength || 0, w, h, +p.diameter || 0) / 2;
          add({kind: "hole", net: "", at, r, unplated: true}, at[0] - r, at[1] - r, at[0] + r, at[1] + r);
        }
        return;
      }
      if (drill > 0) {
        const r = Math.max(drill, +p.slotLength || 0, w, h, +p.diameter || 0) / 2;
        add({kind: "hole", net, at, r, unplated: true}, at[0] - r, at[1] - r, at[0] + r, at[1] + r);
        return;
      }
      if (p.layer && p.layer !== "Multi" && !isCopper(p.layer)) return;
      const angle = partAngle + (partMirror ? -(+p.angle || 0) : (+p.angle || 0));
      const rBound = Math.hypot(w, h) / 2;
      add({kind: "pad", net, at, w, h, angle, shape: p.shape || "rect", unplated: false}, at[0] - rBound, at[1] - rBound, at[0] + rBound, at[1] + rBound);
    };
    for (const i of doc?.items || []) {
      if (i.kind === "pad" && Number.isFinite(i.x) && Number.isFinite(i.y)) {
        addPad(i, i.net || "", [i.x, i.y]);
      } else if (i.kind === "part") {
        const def = defs?.get?.(i.def), fp = A?.geometries ? A.geometries(def, "pcb", i) : def?.footprint;
        if (!fp) continue;
        const pins = A?.pins ? A.pins(i, def, "pcb") : (fp.pads || []).map(p => ({...p, at: A?.world ? A.world([p.x, p.y], i) : null}));
        for (const p of pins) {
          const net = own(i.pinNets, p.number) ? i.pinNets[p.number] : (p.net ?? "");
          addPad(p, net || "", p.at, i.angle || 0, !!i.mirror);
        }
        if (A?.world) for (const s of fp.shapes || []) {
          if (!Array.isArray(s.points)) continue;
          const isKo = !!s.keepout && allowViaKeepout(s);
          if (!isKo && !isCopper(s.layer)) continue;
          const pts = s.points.map(q => A.world(q, i));
          if (s.fill) addPoly(pts, "", isKo);
          else for (let k = 1; k < pts.length; k++) addSeg(pts[k - 1], pts[k], +s.width || .15, "", isKo);
        }
      } else if ((i.kind === "track" || i.kind === "graphic") && Array.isArray(i.points)) {
        if (i.keepout) {
          if (!allowViaKeepout(i)) continue;
          if (i.fill) addPoly(i.points, "", true);
          else for (let k = 1; k < i.points.length; k++) addSeg(i.points[k - 1], i.points[k], +i.width || .15, "", true);
        } else if (i.fill && isCopper(i.layer)) {
          addPoly(i.points, i.net || "", false);
        } else if (i.kind === "graphic" && !i.dimension && isCopper(i.layer)) {
          for (let k = 1; k < i.points.length; k++) addSeg(i.points[k - 1], i.points[k], +i.width || .15, i.net || "", false);
        }
      } else if (i.kind === "polygon" && i.keepout && !i.shelved && allowViaKeepout(i)) {
        addPoly(i.points, "", true);
      }
    }
    let stamp = new Uint32Array(obs.length), tick = 0;
    return (p, r, visit) => {
      if (!obs.length) return;
      if (++tick === 0xffffffff) { stamp.fill(0); tick = 1; }
      const x0 = Math.floor((p[0] - r) / CELL), x1 = Math.floor((p[0] + r) / CELL);
      const y0 = Math.floor((p[1] - r) / CELL), y1 = Math.floor((p[1] + r) / CELL);
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
        const list = grid.get(cellKey(cx, cy));
        if (list) for (let j = 0; j < list.length; j++) {
          const ob = list[j];
          if (stamp[ob._i] !== tick) { stamp[ob._i] = tick; visit(ob); }
        }
      }
    };
  }
  function obstaclesNearFor(ctx, p, r, visit) {
    if (ctx.obstaclesNear) { ctx.obstaclesNear(p, r, visit); return; }
    if (!ctx.doc) return;
    let fn = obstacleFallbackCache.get(ctx);
    if (!fn) { fn = buildObstacles(ctx.doc, ctx.defs); obstacleFallbackCache.set(ctx, fn); }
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
  // A stitching via site near `at`: free of other nets' tracks, pads, fills, keepouts and holes by `clear`.
  function suggest(ctx, row, o = {}) {
    const via = ctx.vias?.find(v => v.id === row.via), r = o.viaRadius ?? via?.r ?? .3, size = o.viaDiameter ?? .6, clear = o.clearance ?? .2;
    const ring = Math.max(r + size / 2 + clear, Math.min(o.distance ?? 1, r + size + clear) * .9);
    const ref = (row.refsFrom || []).find(a => isRef(a.net) && (row.refsTo || []).some(b => b.net === a.net))?.net;
    if (!ref) return null;
    const {outline, cutouts} = boardBoundary(o.doc || ctx.doc, o), rad = size / 2 + clear;
    for (let k = 0; k < 16; k++) {
      const ang = (k % 8) * Math.PI / 4 + (k >= 8 ? Math.PI / 8 : 0), d = k >= 8 ? ring * 1.25 : ring;
      const p = [row.at[0] + d * Math.cos(ang), row.at[1] + d * Math.sin(ang)];
      let ok = true;
      ctx.near?.(p, p, rad + 1, s => { if (ok && s.net !== ref && segDist(p, s.a, s.b) < s.w / 2 + rad) ok = false; });
      if (ok) ctx.holesNear?.(p, size + clear + 1, h => { if (ok && (h.unplated || h.net !== ref) && dist(h.at, p) < h.r + rad) ok = false; });
      if (ok) obstaclesNearFor(ctx, p, rad + 1, ob => { if (ok && obstacleHits(ob, p, rad, ref)) ok = false; });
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
  function drc(doc, defs, {rules, flag, notes, project, boardNetsDoc}) {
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
  const liveCaches = new WeakMap();
  const pourSigOf = doc => {
    const p = doc?.pcbDrawing?.pours;
    if (!p?.length) return "0";
    let h = p.length;
    for (let i = 0; i < p.length; i++) h = Math.imul(h ^ ((p[i].count || 0) + i * 31), 16777619);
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
    const keys = stack.layers.filter(St.isCopper).map(l => l.key);
    const order = new Map(keys.map((k, i) => [k, i]));
    const layerOf = new Map(stack.layers.filter(St.isCopper).map(l => [l.key, l]));
    const typeOf = new Map(stack.layers.filter(St.isCopper).map(l => [l.key, l.type]));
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
    const vias = [], holes = [], holesByNet = new Map(), caps = [], segs = [], tracksByNet = new Map(), holeGrid = new Map();
    const push = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
    const addHole = h => {
      h._i = holes.length; holes.push(h); push(holesByNet, h.net, h);
      putBox(holeGrid, h.at[0] - h.r, h.at[1] - h.r, h.at[0] + h.r, h.at[1] + h.r, h);
    };
    const A = globalThis.Waffle;
    for (const i of doc.items || []) {
      if (i.kind === "track" && isCopper(i.layer || "Top") && Array.isArray(i.points) && !i.fill && !i.keepout) {
        const net = i.net || "", w = +i.width || .15, layer = i.layer || "Top";
        for (let k = 1; k < i.points.length; k++) {
          const a = i.points[k - 1], b = i.points[k];
          if (dist(a, b) <= EPS) continue;
          const s = {n: segs.length, id: i.id, net, layer, w, a, b};
          segs.push(s);
          if (net) push(tracksByNet, net, s);
        }
      } else if (i.kind === "via" && Number.isFinite(i.x) && Number.isFinite(i.y)) {
        const v = {id: i.id, net: i.net || "", at: [i.x, i.y], r: (+i.diameter || .6) / 2, span: (!i.fromLayer && !i.toLayer) ? [0, keys.length - 1] : spanOf(i.fromLayer, i.toLayer)};
        vias.push(v); addHole(v);
      } else if (i.kind === "pad" && i.drill > 0 && i.plated !== false && !i.holeOnly && Number.isFinite(i.x) && Number.isFinite(i.y)) {
        addHole({id: i.id, net: i.net || "", at: [i.x, i.y], r: Math.max(+i.w || 0, +i.h || 0, +i.diameter || 0, +i.drill || 0, +i.slotLength || 0) / 2, span: [0, keys.length - 1]});
      } else if (i.kind === "part") {
        const def = defs?.get?.(i.def), fp = A?.geometries ? A.geometries(def, "pcb", i) : def?.footprint;
        if (/^C\d/i.test(i.ref || "") && i.pinNets) caps.push({id: i.id, ref: i.ref, at: [i.x, i.y], nets: new Set(Object.values(i.pinNets).filter(Boolean))});
        if (fp) {
          const pins = A?.pins ? A.pins(i, def, "pcb") : (fp.pads || []).map(p => ({...p, at: A?.world ? A.world([p.x, p.y], i) : null}));
          for (const p of pins) if (p.drill > 0 && p.plated !== false && !p.holeOnly && p.at) {
            const net = own(i.pinNets, p.number) ? i.pinNets[p.number] : (p.net ?? "");
            if (net) addHole({id: i.id, net, at: p.at, r: Math.max(+p.w || 0, +p.h || 0, +p.diameter || 0, +p.drill || 0, +p.slotLength || 0) / 2, span: [0, keys.length - 1]});
          }
        }
      }
    }
    let segGrid = null, stampNear = null, tickNear = 0;
    function near(a, b, m, visit) {
      if (!segs.length) return;
      if (!segGrid) {
        segGrid = new Map();
        stampNear = new Uint32Array(segs.length);
        for (const s of segs) putBox(segGrid, Math.min(s.a[0], s.b[0]) - s.w, Math.min(s.a[1], s.b[1]) - s.w, Math.max(s.a[0], s.b[0]) + s.w, Math.max(s.a[1], s.b[1]) + s.w, s);
      }
      if (++tickNear === 0xffffffff) { stampNear.fill(0); tickNear = 1; }
      const x0 = Math.floor((Math.min(a[0], b[0]) - m) / CELL), x1 = Math.floor((Math.max(a[0], b[0]) + m) / CELL);
      const y0 = Math.floor((Math.min(a[1], b[1]) - m) / CELL), y1 = Math.floor((Math.max(a[1], b[1]) + m) / CELL);
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
        const list = segGrid.get(cellKey(cx, cy));
        if (list) for (let j = 0; j < list.length; j++) { const s = list[j]; if (stampNear[s.n] !== tickNear) { stampNear[s.n] = tickNear; visit(s); } }
      }
    }
    const stampHole = new Uint32Array(holes.length);
    let tickHole = 0;
    function holesNear(p, r, visit) {
      if (!holes.length) return;
      if (++tickHole === 0xffffffff) { stampHole.fill(0); tickHole = 1; }
      const x0 = Math.floor((p[0] - r) / CELL), x1 = Math.floor((p[0] + r) / CELL);
      const y0 = Math.floor((p[1] - r) / CELL), y1 = Math.floor((p[1] + r) / CELL);
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
        const list = holeGrid.get(cellKey(cx, cy));
        if (list) for (let j = 0; j < list.length; j++) { const h = list[j]; if (stampHole[h._i] !== tickHole) { stampHole[h._i] = tickHole; visit(h); } }
      }
    }
    let obsQuery = null;
    function obstaclesNear(p, r, visit) {
      obsQuery ??= buildObstacles(doc, defs);
      obsQuery(p, r, visit);
    }
    const copper = new Map(), cache = new Map(), nomCache = new Map(), zCache = new Map(), ruleCache = new Map(), segCache = new Map();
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
    const subLayers = stackId => (subs.get(stackId || "main") || subs.get("main")).layers;
    const ctx = {rev, proj, psig, defs, itemsLen, stackSig, outlineLen, rules: rulesRef, rKey, opts, doc, stack, keys, order, layerOf, typeOf, subs, regions, cache,
      vias, holes, holesByNet, caps, tracksByNet, near, holesNear, obstaclesNear, layer, layerIdx: layer, segCache,
      clearRuleCache: () => ruleCache.clear()};
    function nominalFor(net, key, stackId = null) {
      const ck = net + "\u0001" + key + "\u0001" + (stackId || "");
      if (nomCache.has(ck)) return nomCache.get(ck);
      const pair = pairOf.get(net);
      let prof = null;
      try {
        const c = pair ? q?.("diffPairsRouting", {pairName: pair.name, layer: key, stack: stackId || undefined}) : q?.("width", {net, layer: key, stack: stackId || undefined});
        prof = c?.impedance?.profile || null;
      } catch { /* fallback to stack geometry */ }
      let res;
      if (SI.nominalRefs) {
        const nr = SI.nominalRefs(ctx, key, stackId, prof);
        res = {refs: nr.refs, geom: nr.geom, isDiff: !!pair};
      } else {
        let refs = [null, null], geom = null;
        if (prof) {
          try {
            const p = St.profileValues(doc, prof, key, defs, stackId || undefined);
            if (p && !p.error && p.geometry) { refs = [p.geometry.refTop, p.geometry.refBottom]; geom = p.geom; }
          } catch { /* fallback to stack geometry */ }
        }
        if (!refs[0] && !refs[1] && globalThis.WaffleImpedance) {
          const g = globalThis.WaffleImpedance.geometry(subLayers(stackId), key);
          if (g) refs = [g.refTop, g.refBottom];
        }
        res = {refs, geom, isDiff: !!pair};
      }
      nomCache.set(ck, res);
      return res;
    }
    function solveZ(key, up, down, w, gap, nominal = null, stackId = null) {
      const I = globalThis.WaffleImpedance;
      if (!I) return null;
      if (SI.solvePiece) return SI.solvePiece(ctx, key, stackId, up, down, w, gap, nominal).z;
      const ck = [key, stackId || "", up || "", down || "", Math.round(w * 1e4), gap == null ? "" : Math.round(gap * 1e4), nominal?.geom ? "p" : ""].join("|");
      if (zCache.has(ck)) return zCache.get(ck);
      const g = I.geometry(subLayers(stackId), key, [up, down]);
      if (!g || g.structure === "none") { zCache.set(ck, null); return null; }
      const geom = {structure: g.structure, t: g.t, er: g.er, tanD: g.tanD, h: g.h, h1: g.h1, h2: g.h2, cover: g.cover};
      const base = nominal?.geom;
      if (base && up === nominal.refs[0] && down === nominal.refs[1]) { geom.etch = base.etch || 0; if (base.g > 0) geom.g = base.g; }
      if (gap != null) geom.s = Math.max(gap, .005);
      const r = I.solve({...geom, w});
      const val = r.ok ? (gap != null ? r.zdiff : r.z0 ?? r.z) : null;
      zCache.set(ck, val);
      return val;
    }
    function ruleOptsFor(net) {
      if (ruleCache.has(net)) return ruleCache.get(net);
      const D = SI.DEFAULTS || {returnRadius: 1, capRadius: 5, antipad: 1, minVoid: .05}, o = ctx.opts;
      let ro = {returnRadius: o.returnRadius ?? D.returnRadius ?? 1, capRadius: o.capRadius ?? D.capRadius ?? 5, antipad: o.antipad ?? D.antipad ?? 1, minVoid: o.minVoid ?? D.minVoid ?? .05, voids: true, splits: true, layerChange: true};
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
  function liveRegionPieces(ctx, s) {
    if (globalThis.WaffleSI?.regionPieces) return globalThis.WaffleSI.regionPieces(ctx, s);
    if (!ctx.regions) return [{a: s.a, b: s.b, stack: null}];
    let p = null;
    try { p = globalThis.WaffleRigidFlex.piecesAlong(ctx.doc, [s.a, s.b], ctx.defs); } catch { p = null; }
    return p?.length ? p.map(x => ({a: x.a, b: x.b, stack: x.stack === "main" ? null : x.stack})) : [{a: s.a, b: s.b, stack: null}];
  }
  function liveRefChain(ctx, at, radius, net, lo, hi) {
    if (globalThis.WaffleSI?.refChain) return globalThis.WaffleSI.refChain(ctx, at, radius, net, lo, hi);
    const cand = [];
    ctx.holesNear(at, radius, h => { if (h.net === net && h.span[1] > h.span[0] && dist(h.at, at) <= radius + EPS && h.span[1] >= lo && h.span[0] <= hi) cand.push(h); });
    if (cand.length < 2) return null;
    cand.sort((p, q) => p.span[0] - q.span[0] || p.span[1] - q.span[1]);
    let reach = lo, used = [], kind = "stacked";
    while (reach < hi) {
      let next = null;
      for (const h of cand) if (h.span[0] <= reach && h.span[1] > reach && (!used.length || dist(h.at, used.at(-1).at) <= STAGGER_REACH) && (!next || h.span[1] > next.span[1] || h.span[1] === next.span[1] && dist(h.at, at) < dist(next.at, at))) next = h;
      if (!next) return null;
      if (used.length && dist(next.at, used.at(-1).at) > Math.max(next.r, used.at(-1).r) + 1e-3) kind = "staggered";
      used.push(next); reach = next.span[1];
    }
    if (used.length < 2 || used[0].span[0] > lo) return null;
    const d = Math.max(...used.map(h => dist(h.at, at)));
    return {d, id: used[0].id, at: used[0].at, chain: {kind, vias: used.map(h => h.id)}};
  }
  function addTouchingLayers(list, net, at, r, lo, hi, ctx, touched) {
    for (const s of list || []) {
      if (s.net !== net) continue;
      const li = ctx.order.get(s.layer);
      if (li == null || li < lo || li > hi) continue;
      if (Math.min(dist(s.a, at), dist(s.b, at)) <= r + s.w / 2 + .02) touched.add(s.layer);
    }
  }
  function liveHdiChains(ctx, pendingVias, pendingSegs) {
    const last = ctx.keys.length - 1, out = new Map();
    const vs = pendingVias.filter(v => v.span && !(v.span[0] === 0 && v.span[1] === last));
    if (vs.length < 2 || vs.length > 400) return out;
    const touchesSeg = (v, li) => {
      const hit = [];
      for (const s of pendingSegs) if (s.net === v.net && ctx.order.get(s.layer) === li && Math.min(dist(s.a, v.at), dist(s.b, v.at)) <= v.r + s.w / 2 + 1e-3) hit.push("p:" + s.ti);
      for (const s of ctx.tracksByNet.get(v.net) || []) if (ctx.order.get(s.layer) === li && Math.min(dist(s.a, v.at), dist(s.b, v.at)) <= v.r + s.w / 2 + 1e-3) hit.push("b:" + s.id);
      return new Set(hit);
    };
    const up = vs.map((_, i) => i), find = i => { while (up[i] !== i) i = up[i] = up[up[i]]; return i; }, staggered = new Set();
    for (let i = 0; i < vs.length; i++) for (let j = i + 1; j < vs.length; j++) {
      const u = vs[i], w = vs[j];
      if (u.net !== w.net) continue;
      const li = u.span[1] === w.span[0] ? u.span[1] : w.span[1] === u.span[0] ? u.span[0] : -1;
      if (li < 0) continue;
      const d = dist(u.at, w.at);
      if (d <= Math.max(u.r, w.r) + 1e-3) { up[find(i)] = find(j); continue; }
      if (d > STAGGER_REACH) continue;
      const a = touchesSeg(u, li), b = touchesSeg(w, li);
      if ([...a].some(x => b.has(x))) { up[find(i)] = find(j); staggered.add(i); staggered.add(j); }
    }
    const groups = new Map();
    vs.forEach((v, i) => { const k = find(i); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); });
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      const list = g.map(i => vs[i]).sort((p, q) => p.span[0] - q.span[0] || p.span[1] - q.span[1]);
      const ch = {vias: list, head: list[0], lo: Math.min(...list.map(x => x.span[0])), hi: Math.max(...list.map(x => x.span[1])), kind: g.some(i => staggered.has(i)) ? "staggered" : "stacked"};
      for (const v of list) out.set(v, ch);
    }
    return out;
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

    // Inspect each live segment for voids, partial reference, plane splits and Z0 jumps.
    for (let si = 0; si < pendingSegs.length; si++) {
      const s = pendingSegs[si];
      if (!opts.includePower && isPower(s.net)) continue;
      const ro = ctx.ruleOptsFor(s.net);
      const isHeadTip = s.head && lastHeadByNet.get(s.net) === si;
      const segKey = !s.head && !isHeadTip ? [s.net, s.layer, s.w, s.a[0], s.a[1], s.b[0], s.b[1], gapEst ?? "", ro.voids, ro.splits, ro.minVoid, ro.antipad, viasSig].join("\u0001") : null;
      if (segKey && ctx.segCache.has(segKey)) {
        const cachedIssues = ctx.segCache.get(segKey);
        if (cachedIssues.length) issues.push(...cachedIssues);
        continue;
      }
      const segIssues = [], regPieces = liveRegionPieces(ctx, s);
      for (let ri = 0; ri < regPieces.length; ri++) {
        const rp = regPieces[ri], rpLen = dist(rp.a, rp.b);
        if (rpLen <= EPS) continue;
        const nom = ctx.nominalFor(s.net, s.layer, rp.stack), [up, down] = nom.refs;
        const sides = [up, down].map(k => k ? ctx.layer(k) : null);
        if (!sides[0] && !sides[1]) {
          const mid = lerp(rp.a, rp.b, .5);
          segIssues.push({kind: "no-reference", severity: "warn", net: s.net, layer: s.layer, a: rp.a, b: rp.b, at: mid, len: r3(rpLen), ref: null,
            detail: "No reference plane adjacent to " + s.layer});
          continue;
        }
        const ax = rp.a[0], ay = rp.a[1], bx = rp.b[0], by = rp.b[1];
        const nx = -(by - ay) / rpLen * s.w / 2, ny = (bx - ax) / rpLen * s.w / 2;
        const lines = [[ax, ay, bx, by], [ax + nx, ay + ny, bx + nx, by + ny], [ax - nx, ay - ny, bx - nx, by - ny]];
        const ts = [0, 1];
        for (const C of sides) if (C && !C.empty) for (const l of lines) C.cuts(l[0], l[1], l[2], l[3], ts);
        ts.sort((x, y) => x - y);
        const spans = [];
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
          // Split crossing between adjacent spans on the same nominal reference layer.
          for (let idx = 0; idx < 2; idx++) {
            const side = idx ? sp.down : sp.up;
            if (ro.splits && prevNets[idx] != null && side.net != null && prevNets[idx] !== side.net) {
              segIssues.push({kind: "split-crossing", severity: "fail", net: s.net, layer: s.layer, ref: side.layer, from: prevNets[idx], to: side.net, a, b: a, at: a, len: 0,
                detail: "Crosses plane split " + prevNets[idx] + " → " + side.net + " on " + side.layer});
            }
            if (side.net != null) prevNets[idx] = side.net;
          }
          if (antipad) continue;
          // Straddling a split along the span.
          for (const side of [sp.up, sp.down]) {
            if (ro.splits && side.status === "split") {
              segIssues.push({kind: "split", severity: "fail", net: s.net, layer: s.layer, ref: side.layer, from: side.net, to: side.other || null, a, b, at: mid, len: r3(len),
                detail: "Straddles split on " + side.layer + " (" + side.net + (side.other ? " / " + side.other : "") + ")"});
            }
          }
          // Reference void / partial coverage + live Z0 discontinuity estimate.
          if (ro.voids && len >= ro.minVoid - EPS && (sp.up.status === "void" || sp.down.status === "void" || sp.up.status === "partial" || sp.down.status === "partial")) {
            const bad = sp.up.status === "void" || sp.up.status === "partial" ? sp.up : sp.down;
            const actUp = sp.up.status === "void" ? fallbackRefAt(ctx, sp.up.layer, -1, mid, rp.stack) : sp.up.layer;
            const actDown = sp.down.status === "void" ? fallbackRefAt(ctx, sp.down.layer, 1, mid, rp.stack) : sp.down.layer;
            const zNom = ctx.solveZ(s.layer, up, down, s.w, gapEst, nom, rp.stack);
            const zAct = ctx.solveZ(s.layer, actUp, actDown, s.w, gapEst, nom, rp.stack);
            const zDeltaPct = zNom && zAct ? Math.round((zAct - zNom) / zNom * 100) : null;
            const kind = bad.status === "void" ? "void" : "partial";
            const severity = bad.status === "void" ? "fail" : "warn";
            const zNote = zNom && zAct && Math.abs(zAct - zNom) >= 1 ? " (" + Math.round(zNom) + "→" + Math.round(zAct) + " Ω)" : "";
            segIssues.push({kind, severity, net: s.net, layer: s.layer, ref: bad.layer, a, b, at: mid, len: r3(len), zNom: zNom != null ? r1(zNom) : null, zAct: zAct != null ? r1(zAct) : null, zDeltaPct,
              detail: (kind === "void" ? "Reference void" : "Partial reference") + " on " + bad.layer + " (" + r3(len) + " mm)" + zNote});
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
      for (const rk of nom.refs) {
        if (!rk) continue;
        const C = ctx.layer(rk);
        if (!C || C.empty) continue;
        // Sample just outside the signal via antipad in 4 directions if the exact centre is voided.
        let r = C.at(pt[0], pt[1]);
        if (r < 0) {
          const off = antipad + .4;
          for (const [dx, dy] of [[off, 0], [-off, 0], [0, off], [0, -off]]) { r = C.at(pt[0] + dx, pt[1] + dy); if (r >= 0) break; }
        }
        const n = C.net(r);
        if (n != null) out.push({layer: rk, net: n});
      }
      return out;
    };
    const chains = liveHdiChains(ctx, pendingVias, pendingSegs);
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
        if (!A.length || !B.length) {
          row.status = "warn"; row.kind = "no-reference";
          row.detail = "No reference plane on one side of " + from + " → " + to;
          viaResults.push(row); continue;
        }
        let shared = null, sameRefNet = null, best = null, hasRealPair = false;
        for (const a of A) {
          const aRef = isRef(a.net);
          for (const b of B) {
            if (!shared && a.layer === b.layer && a.net === b.net) shared = a;
            if (aRef && isRef(b.net)) hasRealPair = true;
            if (aRef && a.net === b.net) {
              sameRefNet ||= a.net;
              const ia = ctx.order.get(a.layer), ib = ctx.order.get(b.layer), lo = Math.min(ia, ib), hi = Math.max(ia, ib);
              ctx.holesNear(pv.at, pvro.returnRadius, h => {
                if (h.net !== a.net || h.span[0] > lo || h.span[1] < hi) return;
                const d = dist(h.at, pv.at);
                if (d <= pvro.returnRadius + EPS && (!best || d < best.d)) best = {d, id: h.id, at: h.at, net: a.net};
              });
            }
          }
        }
        if (shared) {
          row.kind = "shared"; row.detail = "Shared reference " + shared.layer;
          viaResults.push(row); continue;
        }
        if (!best && sameRefNet) {
          for (const a of A) for (const b of B) {
            if (best || a.net !== b.net || !isRef(a.net)) continue;
            const ia = ctx.order.get(a.layer), ib = ctx.order.get(b.layer);
            const c = liveRefChain(ctx, pv.at, pvro.returnRadius, a.net, Math.min(ia, ib), Math.max(ia, ib));
            if (c) best = {...c, net: a.net};
          }
        }
        if (best) {
          row.kind = "via"; row.distance = r3(best.d); row.byAt = best.at;
          if (best.chain) row.byChain = best.chain;
          row.detail = "Stitched by " + best.net + (best.chain ? " via chain" : " via") + " (" + r3(best.d) + " mm)";
          viaResults.push(row); continue;
        }
        if (sameRefNet) {
          row.status = "fail"; row.kind = "missing-via"; row.refNet = sameRefNet;
          const sug = suggest(ctx, row, {distance: pvro.returnRadius, viaRadius: pv.r, extraSegs: pendingSegs, extraHoles: pendingVias, outline: doc.outline, doc});
          row.fix = sug;
          row.detail = "No " + (sug?.net || sameRefNet) + " stitching via within " + pvro.returnRadius + " mm (" + from + " → " + to + ")";
          if (sug && !suggestedVia) suggestedVia = sug;
          viaResults.push(row); continue;
        }
        if (!hasRealPair) {
          row.status = "warn"; row.kind = "unassigned-plane";
          row.detail = "Unassigned reference plane at " + from + " → " + to;
          viaResults.push(row); continue;
        }
        let cap = null;
        for (const c of ctx.caps) for (const a of A) for (const b of B) {
          if (!isRef(a.net) || !isRef(b.net) || !c.nets.has(a.net) || !c.nets.has(b.net)) continue;
          const d = dist(c.at, pv.at);
          if (d <= pvro.capRadius + EPS && (!cap || d < cap.d)) cap = {d, ref: c.ref, at: c.at};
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
        const rn = firstIssue.fix?.net || firstIssue.refNet || "return";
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
  const FALLBACK_COLORS = {void: "#e5484d", partial: "#e6a417", split: "#a970ff", warn: "#ffc233", ret: "#e5484d", retOk: "#2fb35a"};
  function drawLive(g, rep, env = {}) {
    if (!rep) return;
    const scale = env.scale || 1, px = 1 / scale, C = globalThis.WaffleSI?.COLORS || FALLBACK_COLORS;
    g.save();
    g.lineCap = "round"; g.lineJoin = "round";
    for (const e of rep.issues || []) {
      const color = e.kind === "void" ? (C.void || "#e5484d") : e.kind === "partial" ? (C.partial || "#e6a417") : e.severity === "fail" ? (C.void || "#e5484d") : (C.warn || "#ffc233");
      const splitCol = C.split || "#a970ff";
      if (e.kind === "split-crossing") {
        // Crossbar at the exact plane-split boundary.
        const r = Math.max(.45, 7 * px);
        g.strokeStyle = "#141414"; g.lineWidth = 4 * px; g.globalAlpha = .75;
        g.beginPath(); g.moveTo(e.at[0] - r, e.at[1] - r); g.lineTo(e.at[0] + r, e.at[1] + r);
        g.moveTo(e.at[0] - r, e.at[1] + r); g.lineTo(e.at[0] + r, e.at[1] - r); g.stroke();
        g.strokeStyle = splitCol; g.lineWidth = 2.2 * px; g.globalAlpha = .95; g.stroke();
      } else if (e.a && e.b) {
        // Void / partial / straddled-split span highlight.
        const strokeCol = e.kind === "split" ? splitCol : color;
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
      const okCol = C.retOk || "#2fb35a", failCol = C.ret || "#e5484d", warnCol = C.warn || "#ffc233";
      if (v.status === "ok" && v.byAt) {
        // Green link showing the active return via / cap carrying return current.
        g.strokeStyle = okCol; g.lineWidth = 1.6 * px; g.globalAlpha = .8;
        g.setLineDash([3 * px, 3 * px]);
        g.beginPath(); g.moveTo(v.at[0], v.at[1]); g.lineTo(v.byAt[0], v.byAt[1]); g.stroke();
        g.setLineDash([]);
        g.beginPath(); g.arc(v.byAt[0], v.byAt[1], Math.max(.35, 5.5 * px), 0, Math.PI * 2); g.stroke();
      } else if (v.status !== "ok") {
        const col = v.status === "fail" ? failCol : warnCol;
        g.strokeStyle = col; g.lineWidth = 2 * px; g.globalAlpha = .92;
        g.setLineDash([3.5 * px, 2.5 * px]);
        g.beginPath(); g.arc(v.at[0], v.at[1], Math.max(.5, 8 * px), 0, Math.PI * 2); g.stroke();
        g.setLineDash([]);
        if (v.fix?.at) {
          // Ghost companion stitching via site + return loop link.
          g.strokeStyle = okCol; g.lineWidth = 1.6 * px; g.globalAlpha = .85;
          g.setLineDash([3 * px, 3 * px]);
          g.beginPath(); g.moveTo(v.at[0], v.at[1]); g.lineTo(v.fix.at[0], v.fix.at[1]); g.stroke();
          g.setLineDash([]);
          const r = (v.fix.diameter || .6) / 2;
          g.fillStyle = okCol; g.globalAlpha = .26;
          g.beginPath(); g.arc(v.fix.at[0], v.fix.at[1], Math.max(r, 5 * px), 0, Math.PI * 2); g.fill();
          g.globalAlpha = .85; g.strokeStyle = okCol; g.lineWidth = 1.8 * px; g.stroke();
          g.beginPath(); g.arc(v.fix.at[0], v.fix.at[1], Math.max(r * .45, 2 * px), 0, Math.PI * 2); g.stroke();
        }
      }
    }
    g.restore();
  }

  // ------------------------------------------------------------------ editor integration
  let host = null, lastLive = null, lastEval = null, offPref = null;
  function isLiveOn() {
    try {
      const WP = globalThis.WafflePref, P = globalThis.WafflePrefs;
      if (WP?.get) return !!WP.get("routing.liveReturnPath", true);
      if (P?.get) { const v = P.get("routing.liveReturnPath"); return v === undefined ? true : !!v; }
    } catch { /* prefs optional */ }
    return true;
  }
  function syncLiveUi(next, announce = false) {
    globalThis.WaffleNavCommon?.setChecked?.("return-path-live", next);
    if (!next) { lastLive = null; lastEval = null; globalThis.WaffleRouteFeel?.returnPath?.(null); }
    host?.invalidate?.();
    if (announce) host?.info?.(next ? "Live return-path feedback on while routing." : "Live return-path feedback off.");
  }
  function setLive(v) {
    const next = !!v;
    try {
      if (globalThis.WafflePref?.set) globalThis.WafflePref.set("routing.liveReturnPath", next);
      else globalThis.WafflePrefs?.set?.("routing.liveReturnPath", next);
    } catch { /* storage */ }
    syncLiveUi(next, true);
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
      try {
        globalThis.WaffleRouter.updateWorld(session.world, {add: [added]}, h.defs?.());
        if (session.world.scene) session.world.scene.gen++;
      } catch { /* world update optional */ }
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
    offPref = globalThis.WafflePrefs?.on?.("routing.liveReturnPath", e => syncLiveUi(!!e.value, false)) || null;
    h.registerAction("return-path-live", () => setLive(!isLiveOn()));
    h.registerAction("return-path-stitch", () => placeSuggestedVia(h));
    h.addRenderer((d, info) => {
      const RF = globalThis.WaffleRouteFeel;
      if (d?.kind !== "pcb" || !info?.active || !isLiveOn()) {
        if (lastLive || lastEval) { lastLive = null; lastEval = null; RF?.returnPath?.(null); }
        return null;
      }
      const route = h.liveRoute?.();
      if (!route?.preview) {
        if (lastLive || lastEval) { lastLive = null; lastEval = null; RF?.returnPath?.(null); }
        return null;
      }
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
    const C = globalThis.WaffleNavCommon, on = isLiveOn();
    if (typeof document !== "undefined") {
      C?.menuItem?.("view", "return-path-live", "Return Path While Routing", {after: "timing-vision-live", scope: "pcb", checkable: true, checked: on});
      C?.setChecked?.("return-path-live", on);
    }
  }
  globalThis.WaffleNavCommon?.ready?.(attach);

  return Object.freeze({drc, suggest, apply, liveContext, evaluateLive, drawLive, placeSuggestedVia, attach, setLive, live: isLiveOn, lastLive: () => lastLive});
})();
