"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// Teardrops (Tools → Teardrops…). Adds a same-net copper region where a track meets a
// pad or via (and optionally where a track ends on another track, a T junction). Each
// teardrop is an ordinary filled board graphic on the track's copper layer:
//   {kind:"graphic", points, closed:true, fill:true, width:0, layer, net, teardrop:true,
//    groupId:"teardrop:<pad, via or track id>"}
// so the canvas, Gerber (a Conductor region), DRC and connectivity read it as filled copper.
// Clearance against other nets is checked with the router's world (WaffleRouter.world /
// check) over the whole filled area, outline and interior, and violating teardrops are
// skipped. Removal and regeneration find teardrops by their tag and leave locked ones.
// Each teardrop remembers the settings it was made with (teardropStyle: {style, length,
// width, clearance:false when unchecked}). A teardrop whose track or anchor later changes is
// stale (WaffleRules.staleTeardrops): DRC reports it and WafflePCBEdit.settle removes it
// after the edit and calls rebuild() to make it again with those settings; one made before
// teardropStyle existed is only removed. plan() and rebuild() are DOM-free; open() is the dialog.
globalThis.WaffleTeardrops = (() => {
  const A = () => globalThis.Waffle;
  const DEFAULTS = {style: "curved", length: 100, width: 90, pads: true, vias: true, tjunctions: false, scope: "all", clearance: true};
  const isTeardrop = i => i?.teardrop === true || typeof i?.groupId === "string" && i.groupId.startsWith("teardrop:");
  const copper = l => l === "Top" || l === "Bottom" || /^Inner \d+$/.test(l || "");
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const layerNo = l => l === "Top" ? 0 : l === "Bottom" ? 127 : /^Inner \d+$/.test(l || "") ? +l.slice(6) : null;
  // Copper layers a via joins: through vias every layer, blind and buried vias their span.
  const viaSpan = v => { const a = layerNo(v.fromLayer), b = layerNo(v.toLayer); return a != null && b != null ? [Math.min(a, b), Math.max(a, b)] : [0, 127]; };
  const inside = globalThis.WaffleGeometry.inRing;

  // Copper anchors (pads and vias) with their centre, radius, net and layer.
  function anchors(doc, defs, o) {
    const out = [];
    for (const i of doc.items) {
      if (i.kind === "via" && o.vias) out.push({id: i.id, at: [i.x, i.y], r: (i.diameter || 0) / 2, net: i.net || "", layer: "Multi", span: viaSpan(i), kind: "via"});
      else if (i.kind === "pad" && o.pads) {
        const size = Math.min(i.w || 0, i.h || 0);
        if (size > 0 && !(i.drill >= size)) out.push({id: i.id, at: [i.x, i.y], r: size / 2, net: i.net || "", layer: i.layer || (i.drill > 0 ? "Multi" : "Top"), kind: "pad"});
      } else if (i.kind === "part" && o.pads) {
        const fp = Waffle.placedFootprint(defs, i, doc); if (!fp) continue;
        for (const p of fp.pads || []) {
          const size = Math.min(p.w || 0, p.h || 0); if (!(size > 0) || p.drill >= size) continue;
          const layer = p.layer || (p.drill > 0 ? "Multi" : i.layer || "Top");
          out.push({id: i.id + ":" + p.number, owner: i.id, at: A().world([p.x, p.y], i), r: size / 2, net: (i.pinNets?.[p.number] ?? p.net) || "", layer, kind: "pad"});
        }
      }
    }
    return out;
  }
  function grid(list, cell) {
    const m = new Map(), key = (x, y) => Math.floor(x / cell) + "," + Math.floor(y / cell);
    for (const a of list) { const k = key(a.at[0], a.at[1]); if (!m.has(k)) m.set(k, []); m.get(k).push(a); }
    return p => { const out = [], cx = Math.floor(p[0] / cell), cy = Math.floor(p[1] / cell); for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) { const l = m.get((cx + dx) + "," + (cy + dy)); if (l) out.push(...l); } return out; };
  }
  /**
   * Teardrop outline at centre c (anchor radius r) for a track leaving along unit vector u
   * with width w. o.length / o.width are percentages; o.style "curved" or "straight".
   * Returns points or null when the track is too short or already as wide as the anchor.
   */
  function shape(c, r, u, w, room, o) {
    const hw = Math.min(r, Math.max(w / 2, r * (o.width ?? 90) / 100)), tail = r + 2 * r * (o.length ?? 100) / 100;
    const d = Math.min(tail, room);
    if (w >= 2 * hw * .95 || d < r + w * .5) return null;
    const n = [-u[1], u[0]], at = (s, t) => [c[0] + u[0] * s + n[0] * t, c[1] + u[1] * s + n[1] * t];
    // Start the flanks at the anchor's edge where its half-width is hw, so the shape overlaps the land.
    const s0 = Math.sqrt(Math.max(0, r * r - hw * hw)) * .5;
    if (o.style === "straight") return [at(s0, hw), at(d, w / 2), at(d, -w / 2), at(s0, -hw)];
    const side = sign => { const pts = [], N = 8; for (let k = 0; k <= N; k++) { const t = k / N, mt = 1 - t;
      // Quadratic Bézier bowed toward the track: control at (r, w/2).
      const s = mt * mt * s0 + 2 * mt * t * Math.min(d, r * 1.05) + t * t * d, h = mt * mt * hw + 2 * mt * t * (w / 2) + t * t * (w / 2);
      pts.push(at(s, sign * h)); } return pts; };
    return [...side(1), ...side(-1).reverse()];
  }
  const round = p => [Math.round(p[0] * 1e5) / 1e5, Math.round(p[1] * 1e5) / 1e5];
  // The settings a teardrop is made with, as stored on it (teardropStyle).
  const styleOf = o => { const s = {style: o.style === "straight" ? "straight" : "curved", length: +(o.length ?? 100), width: +(o.width ?? 90)}; if (o.clearance === false) s.clearance = false; return s; };
  const validStyle = s => !!s && typeof s === "object" && (s.style === "curved" || s.style === "straight") && s.length > 0 && s.width > 0 && Number.isFinite(s.length) && Number.isFinite(s.width) && (s.clearance == null || typeof s.clearance === "boolean");
  // A teardrop's anchor for pairing: the pad or via id, or the junction track id of "<track>@x,y".
  const anchorKey = a => { a = String(a ?? ""); const j = a.indexOf("@"); return j < 0 ? a : a.slice(0, j); };
  // rebuild()'s key for one teardrop: track, anchor and which end of the track (0 first, 1 last).
  const endKey = (track, anchor, end) => track + "|" + anchorKey(anchor) + "|" + end;
  /**
   * Plan teardrops. o: {scope:"all"|"selection", selection:[ids], style, length, width, pads, vias,
   * tjunctions, clearance, project}. Returns {add:[items], remove:[ids], skipped:[{at, reason}], ms}.
   * rebuild() also passes pairs ([endKey]: only these, nothing removed; the result's keys name each
   * added teardrop's), rules (the world then takes their hole setting, as router.world does from the
   * board's), and strict (a clearance check that cannot run skips the teardrop).
   * A track drawn as a true circular arc gets none: the shape is built along a straight end segment.
   */
  function plan(doc, defs, options = {}) {
    const t0 = Date.now(), o = {...DEFAULTS, ...options};
    if (doc.kind !== "pcb") throw Error("Open a PCB layout to add teardrops.");
    if (o.style === "line") o.style = "straight";
    const made = styleOf(o), pairs = o.pairs ? new Set(o.pairs) : null, pairTracks = pairs && new Set([...pairs].map(k => k.slice(0, k.indexOf("|")))), keys = [];
    const sel = o.scope === "selection" ? new Set(o.selection || []) : null;
    const inScope = (...ids) => !sel || ids.some(id => id && sel.has(id));
    const list = anchors(doc, defs, o), maxR = Math.max(.5, ...list.map(a => a.r));
    const near = grid(list, maxR * 2 + .01);
    const tracks = doc.items.filter(i => i.kind === "track" && copper(i.layer) && Array.isArray(i.points) && i.points.length > 1 && i.width > 0 && !A().pathArc?.(i));
    // Existing teardrops in scope are replaced; locked ones stay, and no copy is added next to them.
    const remove = pairs ? [] : doc.items.filter(i => isTeardrop(i) && i.locked !== true && (!sel || sel.has(i.id) || sel.has(i.teardropTrack) || sel.has(i.teardropAnchor) || sel.has(String(i.teardropAnchor || "").split(":")[0]))).map(i => i.id);
    const kept = new Set(doc.items.filter(i => isTeardrop(i) && i.locked === true).map(i => i.teardropTrack + "|" + i.teardropAnchor));
    // Track segments per layer and net in the spatial grid, for the T-junction search.
    const lanes = new Map(), lane = t => t.layer + "\0" + (t.net || "");
    if (o.tjunctions) {
      for (const s of tracks) {
        if (!lanes.has(lane(s))) lanes.set(lane(s), []);
        for (let k = 1; k < s.points.length; k++) lanes.get(lane(s)).push({s, a: s.points[k - 1], b: s.points[k]});
      }
      for (const [key, list] of lanes) lanes.set(key, WaffleSpatial.create(list, e => [Math.min(e.a[0], e.b[0]), Math.min(e.a[1], e.b[1]), Math.max(e.a[0], e.b[0]), Math.max(e.a[1], e.b[1])]));
    }
    const add = [], skipped = [];
    let world = null, rules = null;
    const R = globalThis.WaffleRouter;
    if (o.clearance && R?.world && R?.check) {
      try { const gone = new Set(remove); const base = remove.length ? {...doc, items: doc.items.filter(i => !gone.has(i.id))} : doc; world = o.rules && R.core?.buildWorld ? R.core.buildWorld(base, defs, !!o.rules.holes) : R.world(base, defs, {project: o.project || undefined}); rules = o.rules || (R.core?.rulesFor ? R.core.rulesFor(base, {}, o.project || null) : null); } catch { world = null; }
    }
    // Copper of another net (or a keep-out or hole) lying wholly inside the teardrop: the
    // outline check alone cannot see it. Any such feature with a point inside is a short.
    const C = R?.core;
    const interior = (pts, layer, net) => {
      const W = world, li = C.layerIndex(layer);
      const nid = W.netIds.has(net) ? W.netIds.get(net) : net ? 1e9 : C.NONET;
      const ctx = C.makeContext(W, rules, {layer, hw: 0, net: nid, netName: net});
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, m = C.candidates(W, cx, cy, cx, cy, Math.hypot(x1 - x0, y1 - y0) / 2 + 1e-3, li, li, "copper");
      for (const f of Array.from(W.qb.subarray(0, m))) {
        if (W.own[f] < 0 || C.required(ctx, f) < 0) continue;
        if (inside([W.ax[f], W.ay[f]], pts)) return true;
      }
      return false;
    };
    // A failed check skips the teardrop: output copper is never added unchecked.
    const legal = (pts, layer, net) => {
      if (!world || !rules) return !(o.strict && o.clearance);
      try { return R.check(world, rules, {points: [...pts, pts[0]], width: .002, layer, net, target: "copper"}).ok && !(C?.candidates && interior(pts, layer, net)); } catch { return false; }
    };
    const emit = (anchorId, owner, c, r, track, end, u, room) => {
      const key = pairs && endKey(track.id, anchorId, end === 0 ? 0 : 1);
      if (pairs && !pairs.has(key)) return;
      if (kept.has(track.id + "|" + anchorId)) { skipped.push({at: c, reason: "locked", track: track.id}); return; }
      const pts = shape(c, r, u, track.width, room, o);
      if (!pts) return;
      const poly = pts.map(round);
      if (!legal(poly, track.layer, track.net || "")) { skipped.push({at: c, reason: "clearance", track: track.id}); return; }
      add.push({id: A().id(), kind: "graphic", points: poly, closed: true, fill: true, width: 0, layer: track.layer, net: track.net || "",
        teardrop: true, teardropTrack: track.id, teardropAnchor: anchorId, groupId: "teardrop:" + (owner || anchorId), teardropStyle: {...made}});
      if (pairs) keys.push(key);
    };
    for (const t of tracks) {
      if (pairTracks && !pairTracks.has(t.id)) continue;
      for (const end of [0, t.points.length - 1]) {
        const p = t.points[end], q = t.points[end === 0 ? 1 : end - 1], len = dist(p, q);
        if (len < 1e-6) continue;
        const u = [(q[0] - p[0]) / len, (q[1] - p[1]) / len];
        // Pads and vias whose land contains the track end.
        let best = null;
        const li = layerNo(t.layer);
        for (const a of near(p)) {
          if (a.layer !== "Multi" && a.layer !== t.layer) continue;
          if (a.span && !(li >= a.span[0] && li <= a.span[1])) continue;
          if ((a.net || "") !== (t.net || "")) continue;
          const e = dist(a.at, p); if (e >= a.r) continue;
          if (!best || e < dist(best.at, p)) best = a;
        }
        if (best) {
          // Build on the track's own centreline: from the anchor centre's projection onto
          // it, with the largest circle about that point that stays inside the land.
          const along = (best.at[0] - p[0]) * u[0] + (best.at[1] - p[1]) * u[1];
          const lateral = Math.abs((best.at[0] - p[0]) * u[1] - (best.at[1] - p[1]) * u[0]);
          const c = [p[0] + u[0] * along, p[1] + u[1] * along];
          if (inScope(t.id, best.id, best.owner)) emit(best.id, best.owner, c, best.r - lateral, t, end, u, len - along);
          continue;
        }
        if (!o.tjunctions) continue;
        // T junction: this end lies on the interior of another same-net track segment (the first such
        // track in board order, as the grid returns segments in the order they were added).
        const on = lanes.get(lane(t)).query([p[0] - 1e-4, p[1] - 1e-4, p[0] + 1e-4, p[1] + 1e-4]).find(({s, a, b}) =>
          s !== t && s.width >= t.width && A().nearSegment(p, a, b) < 1e-4 && dist(p, a) > s.width && dist(p, b) > s.width && inScope(t.id, s.id));
        if (on) emit(on.s.id + "@" + round(p).join(","), on.s.id, p, on.s.width / 2 * 1.4, t, end, u, len);
      }
    }
    return pairs ? {add, remove, skipped, keys, ms: Date.now() - t0} : {add, remove, skipped, ms: Date.now() - t0};
  }
  // ---------------------------------------------------------------- rebuild after an edit
  const WORLD = new Set(["part", "track", "via", "pad", "graphic"]);
  const overlaps = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
  /**
   * The box an item's copper takes in the router's clearance world, sized with the functions the
   * world is built with (router.js addBoardItem): paths through WaffleGeometryCurves.pathPoints (arcs),
   * pads and vias through WaffleLandContours.placedCopper (padstack rows, rotation, offsets) plus a
   * via's plain diameter and any drill, a part by the farthest copper of its footprint from its origin
   * (cached per footprint and side in cache). copper: WaffleLandContours.copperLookup of the board.
   * null when the item has no usable geometry.
   */
  function copperBox(i, defs, copper, cache) {
    const LC = globalThis.WaffleLandContours, GC = globalThis.WaffleGeometryCurves;
    const around = (x, y, r) => [x - r, y - r, x + r, y + r];
    // Farthest copper of a pad or via from o (its own centre, or its part's origin).
    const reach = (p, part, o) => {
      const c = [+p.x || 0, +p.y || 0];
      let r = dist(c, o) + Math.max((p.drill || 0) / 2, p.kind === "via" ? (Number.isFinite(p.diameter) ? p.diameter : p.w || .6) / 2 : 0);
      for (const l of LC.placedCopper(p, part, copper)) r = Math.max(r, dist(l.at, o) + l.radius);
      return r;
    };
    const path = s => { const pts = Array.isArray(s.points) && s.points.length ? GC.pathPoints(s, .001) || s.points : null; return pts?.length ? pts : null; };
    try {
      if (i.kind === "part") {
        const fp = Waffle.placedFootprint(defs, i); if (!fp) return null;
        let bySide = cache.get(fp); if (!bySide) cache.set(fp, bySide = new Map());
        const side = i.layer || "Top";
        let r = bySide.get(side);
        if (r == null) {
          const at = {x: 0, y: 0, angle: 0, layer: i.layer};
          r = 0;
          for (const p of fp.pads || []) r = Math.max(r, reach(p, at, [0, 0]));
          for (const s of fp.shapes || []) for (const q of path(s) || []) r = Math.max(r, Math.hypot(q[0], q[1]) + (s.width || 0) / 2);
          bySide.set(side, r);
        }
        return around(i.x, i.y, r);
      }
      if (i.kind === "pad" || i.kind === "via") return around(i.x, i.y, reach(i, null, [i.x, i.y]));
      const pts = path(i); if (!pts) return null;
      const w = (i.width || 0) / 2;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const q of pts) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
      return Number.isFinite(x0) ? [x0 - w, y0 - w, x1 + w, y1 + w] : null;
    } catch { return null; }
  }
  // Boxes on a grid: an extent is tested only against the boxes in the cells it covers.
  function boxGrid(boxes) {
    const size = Math.max(1e-3, ...boxes.map(b => Math.max(b[2] - b[0], b[3] - b[1]))), cells = new Map();
    const all = [Math.min(...boxes.map(b => b[0])), Math.min(...boxes.map(b => b[1])), Math.max(...boxes.map(b => b[2])), Math.max(...boxes.map(b => b[3]))];
    const span = b => [Math.floor(b[0] / size), Math.floor(b[1] / size), Math.floor(b[2] / size), Math.floor(b[3] / size)];
    for (const b of boxes) {
      const [x0, y0, x1, y1] = span(b);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) { const k = x + "," + y; if (!cells.has(k)) cells.set(k, []); cells.get(k).push(b); }
    }
    return e => {
      if (!overlaps(e, all)) return false;
      const [x0, y0, x1, y1] = span([Math.max(e[0], all[0]), Math.max(e[1], all[1]), Math.min(e[2], all[2]), Math.min(e[3], all[3])]);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (const b of cells.get(x + "," + y) || []) if (overlaps(e, b)) return true;
      return false;
    };
  }
  /**
   * Make stale teardrops again (WafflePCBEdit.settle, inside the edit's undo step). drops: the stale
   * teardrop items, already taken out of doc. Each one with valid teardropStyle is rebuilt with those
   * settings for the same track, anchor and track end, keeping its id and every field plan does not
   * set (a union, a name). Pads, vias and T junctions count as anchors, as in a fresh Add. Nothing is
   * rebuilt where the track or anchor is gone, the track changed net, the end no longer meets the
   * anchor, an end already has a teardrop, or the shape breaks clearance; without the clearance
   * checker only teardrops made with clearance off come back. The shapes are made first; then the
   * objects whose copper (copperBox) lies within the widest clearance of a shape build the clearance
   * world, so the check sees what a board-wide check would. Two passes over doc.items (find the
   * tracks and anchors; size the objects against the shapes' boxes on a grid); the rest follows
   * the drops. o: {project}. Returns {add:[items], skipped:[{at, reason}]}.
   */
  function rebuild(doc, defs, drops, o = {}) {
    const out = {add: [], skipped: []};
    if (doc?.kind !== "pcb") return out;
    const R = globalThis.WaffleRouter, LC = globalThis.WaffleLandContours;
    const checker = !!(R?.world && R.check && R.core?.rulesFor && LC?.placedCopper && LC.copperLookup && globalThis.WaffleGeometryCurves?.pathPoints);
    const list = (drops || []).filter(t => validStyle(t.teardropStyle) && (checker || t.teardropStyle.clearance === false));
    if (!list.length) return out;
    const owner = a => { const k = anchorKey(a); return String(a ?? "").includes("@") || k.indexOf(":") < 0 ? k : k.slice(0, k.indexOf(":")); };
    const trackIds = new Set(list.map(t => t.teardropTrack)), need = new Set(list.flatMap(t => [t.teardropTrack, owner(t.teardropAnchor)]));
    const byId = new Map(), others = [];
    for (const i of doc.items) { if (need.has(i.id)) byId.set(i.id, i); else if (isTeardrop(i) && trackIds.has(i.teardropTrack)) others.push(i); }
    // Where a teardrop meets its track: its junction point, or the middle of its flank starts.
    const spot = t => {
      const a = String(t.teardropAnchor ?? ""), j = a.indexOf("@"), q = j < 0 ? null : a.slice(j + 1).split(",").map(Number);
      if (q?.length === 2 && q.every(Number.isFinite)) return q;
      const P = t.points, a0 = P?.[0], a1 = P?.at?.(-1);
      return Array.isArray(a0) && Array.isArray(a1) ? [(a0[0] + a1[0]) / 2, (a0[1] + a1[1]) / 2] : null;
    };
    const usable = tr => tr?.kind === "track" && Array.isArray(tr.points) && tr.points.length > 1;
    const endAt = (tr, q) => dist(q, tr.points[0]) <= dist(q, tr.points.at(-1)) ? 0 : 1;
    // A track end that still has a teardrop (current, or locked and stale) gets no other.
    const taken = new Set();
    for (const c of others) { const tr = byId.get(c.teardropTrack), q = spot(c); if (usable(tr) && q) taken.add(tr.id + "|" + endAt(tr, q)); }
    const groups = new Map();
    for (const t of list) {
      const tr = byId.get(t.teardropTrack);
      if (!usable(tr) || !byId.has(owner(t.teardropAnchor)) || (tr.net || "") !== (t.net || "") || !spot(t)) continue;
      const s = t.teardropStyle, gk = [s.style, s.length, s.width, s.clearance !== false].join("|");
      if (!groups.has(gk)) groups.set(gk, {style: s, keys: new Set(), drops: []});
      const g = groups.get(gk);
      g.drops.push(t);
      // Either free end may be the one it sat on; plan only makes the one that meets the anchor.
      for (const end of [0, 1]) if (!taken.has(tr.id + "|" + end)) g.keys.add(endKey(tr.id, t.teardropAnchor, end));
    }
    if (!groups.size) return out;
    const settings = g => ({...g.style, clearance: g.style.clearance !== false, scope: "all", pads: true, vias: true, tjunctions: true, pairs: [...g.keys], project: o.project || null});
    // 1. The shapes, without the clearance check, from the tracks and anchors alone.
    const cand = {...doc, items: [...byId.values()]}, shapes = [];
    for (const g of groups.values()) shapes.push(...plan(cand, defs, {...settings(g), clearance: false}).add);
    if (!shapes.length) return out;
    // 2. The widest clearance the check can ask for (router.js makeContext: maxClearance, which covers
    // hole and object-kind cells, and the no-net gap).
    let rules = null, margin = 0;
    if (checker && [...groups.values()].some(g => g.style.clearance !== false)) {
      try { rules = R.core.rulesFor(doc, {}, o.project || null); } catch { rules = null; }
      const bound = rules?.maxClearance?.();
      margin = Number.isFinite(bound) ? bound : 2;
      for (const t of list) try { margin = Math.max(margin, rules?.clearance?.(t.net || "", "", t.layer) || 0); } catch { /* the bound stands */ }
    }
    const grow = margin + .01, boxes = shapes.map(s => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const q of s.points) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
      return [x0 - grow, y0 - grow, x1 + grow, y1 + grow];
    });
    // 3. The objects near the shapes, then the shapes again with the clearance check against them.
    const hits = boxGrid(boxes), copper = LC?.copperLookup?.(doc, defs), cache = new Map();
    const near = !copper ? cand.items : doc.items.filter(i => { if (!WORLD.has(i.kind)) return false; const b = copperBox(i, defs, copper, cache); return !b || hits(b); });
    const sub = {...doc, items: near}, pairs = [];
    for (const g of groups.values()) {
      const p = plan(sub, defs, {...settings(g), rules, strict: true});
      out.skipped.push(...p.skipped);
      p.add.forEach((it, k) => {
        const key = p.keys[k], slot = it.teardropTrack + key.slice(key.lastIndexOf("|")), at = spot(it);
        for (const t of g.drops) if (endKey(t.teardropTrack, t.teardropAnchor, key.slice(-1)) === key) pairs.push({it, t, slot, d: dist(spot(t), at)});
      });
    }
    // Each new shape replaces the nearest drop of its track and anchor (an id stays with its end).
    pairs.sort((a, b) => a.d - b.d);
    const used = new Set(), filled = new Set();
    for (const {it, t, slot} of pairs) {
      if (used.has(t.id) || filled.has(slot)) continue;
      used.add(t.id); filled.add(slot);
      out.add.push({...t, ...it, id: t.id});
    }
    return out;
  }
  function removePlan(doc, options = {}) {
    const sel = options.scope === "selection" ? new Set(options.selection || []) : null;
    const hit = doc.items.filter(i => isTeardrop(i) && (!sel || sel.has(i.id) || sel.has(i.teardropTrack) || sel.has(String(i.teardropAnchor || "").split(":")[0])));
    return {add: [], skipped: hit.filter(i => i.locked === true).map(i => ({at: i.points?.[0], reason: "locked"})), remove: hit.filter(i => i.locked !== true).map(i => i.id)};
  }
  // What applying plan p changes, for the undo journal: the teardrops it removes and adds.
  const touchedBy = (doc, p) => [{doc, items: [...(p.remove || []), ...(p.add || [])]}];
  function apply(doc, p) {
    const gone = new Set(p.remove || []);
    A().takeItems(doc, gone);
    for (const i of p.add || []) doc.items.push(i);
    return {added: (p.add || []).length, removed: gone.size};
  }

  // ---------------------------------------------------------------- dialog
  let prefs = {...DEFAULTS};
  function open(ctx) {
    if (ctx.doc.kind !== "pcb") { ctx.info?.("Open a PCB layout to add teardrops."); return; }
    document.querySelectorAll("dialog.teardrop-dialog").forEach(d => d.close());
    const el = (t, x, c) => WaffleNavCommon.el(t, x, c);
    const d = el("dialog", null, "ui-dialog message-dialog teardrop-dialog"); d.setAttribute("aria-label", "Teardrops");
    const form = el("form"); form.method = "dialog";
    const body = el("div", null, "ui-dialog-body");
    const row = (label, input, unit) => {
      const l = el("label", null, "teardrop-field ui-field-row");
      input.classList.add("ui-field");
      l.append(el("span", label));
      if (unit) {
        const measure = el("span", null, "ui-field-measure");
        input.setAttribute("aria-label", label + " (" + unit + ")");
        measure.append(input, el("span", unit, "ui-field-unit"));
        l.append(measure);
      } else l.append(input);
      body.append(l);
      return input;
    };
    const select = (v, opts) => { const s = el("select"); for (const [k, t] of opts) s.add(new Option(t, k)); s.value = v; return s; };
    const num = v => { const n = el("input"); n.type = "number"; n.dataset.numericUnit = "%"; n.min = "10"; n.max = "300"; n.step = "5"; n.value = String(v); return n; };
    const check = (label, v) => { const l = el("label", null, "pcb-edit-check"), b = el("input", null, "ui-checkbox"); b.type = "checkbox"; b.checked = v; l.append(b, el("span", " " + label)); body.append(l); return b; };
    form.append(el("h2", "Teardrops", "ui-dialog-title"), body);
    const scope = row("Scope", select(ctx.selection?.length ? "selection" : "all", [["all", "All objects"], ["selection", "Selected objects only"]]));
    const style = row("Style", select(prefs.style, [["curved", "Curved"], ["straight", "Straight (line)"]]));
    const length = row("Length", num(prefs.length), "% of pad size"), width = row("Width", num(prefs.width), "% of pad size");
    const pads = check("Pads", prefs.pads), vias = check("Vias", prefs.vias), tj = check("Track T-junctions", prefs.tjunctions);
    const note = el("p", "Teardrops that would break clearance to other nets are skipped.", "side-note"); body.append(note);
    const opts = () => ({scope: scope.value, selection: ctx.selection, style: style.value, length: +length.value || 100, width: +width.value || 90, pads: pads.checked, vias: vias.checked, tjunctions: tj.checked, project: ctx.project});
    const btn = (t, f, variant) => { const b = el("button", t, "ui-button"); b.type = "button"; b.onclick = f; if (variant) b.dataset.variant = variant; return b; };
    const actions = el("div", null, "ui-dialog-actions");
    actions.append(btn("Cancel", () => d.close()),
      btn("Remove", () => { const p = removePlan(ctx.doc, opts()); if (p.remove.length) ctx.edit(() => apply(ctx.doc, p), undefined, touchedBy(ctx.doc, p)); ctx.info(p.remove.length + " teardrops removed." + (p.skipped.length ? " " + p.skipped.length + " locked teardrops kept." : "")); d.close(); }, "danger"),
      btn("Add", () => {
        prefs = {...prefs, ...opts()}; delete prefs.selection; delete prefs.project;
        let p; try { p = plan(ctx.doc, ctx.defs, opts()); } catch (e) { note.textContent = e.message; return; }
        if (p.add.length || p.remove.length) ctx.edit(() => apply(ctx.doc, p), undefined, touchedBy(ctx.doc, p));
        const n = r => p.skipped.filter(s => s.reason === r).length, clr = n("clearance"), lk = n("locked");
        ctx.info(p.add.length + " teardrops added" + (clr ? ", " + clr + " skipped for clearance" : "") + (lk ? ", " + lk + " locked kept" : "") + " in " + p.ms + " ms."); d.close();
      }, "primary"));
    form.append(actions);
    d.append(form); document.body.append(d); d.addEventListener("close", () => d.remove(), {once: true});
    globalThis.WaffleShell?.adoptDialog?.(d, {initialFocus: scope, actions, defaultAction: false});
    d.showModal();
  }
  return Object.freeze({DEFAULTS, isTeardrop, shape, plan, rebuild, removePlan, apply, open});
})();
