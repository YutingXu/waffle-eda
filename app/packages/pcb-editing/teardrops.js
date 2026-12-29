"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Teardrops (Tools → Teardrops…). Adds a same-net copper region where a track meets a
// pad or via (and optionally where a track ends on another track, a T junction). Each
// teardrop is an ordinary filled board graphic on the track's copper layer:
//   {kind:"graphic", points, closed:true, fill:true, width:0, layer, net, teardrop:true,
//    groupId:"teardrop:<pad, via or track id>"}
// so the canvas, Gerber (a Conductor region), DRC and connectivity read it as filled copper.
// Clearance against other nets is checked with the router's world (WaffleRouter.world /
// check) over the whole filled area, outline and interior, and violating teardrops are
// skipped. On a pad longer than wide the shape starts from the part of the land the track leaves
// (WaffleLandContours.taper). Removal and regeneration find teardrops by their tag and leave locked ones.
// Each teardrop remembers the settings it was made with (teardropStyle: {style, length,
// width, clearance:false when unchecked}). A teardrop whose track or anchor later changes is
// stale (WaffleRules.staleTeardrops): DRC reports it and WaffleBoardEdit.settle removes it
// after the edit and calls rebuild() to make it again with those settings; one made before
// teardropStyle existed is only removed. plan() and rebuild() are DOM-free; open() is the dialog.
globalThis.WaffleTeardrops = (() => {
  const A = () => globalThis.Waffle;
  const DEFAULTS = {style: "curved", length: 100, width: 90, pads: true, vias: true, tjunctions: false, scope: "all", clearance: true};
  const isTeardrop = i => i?.teardrop === true || typeof i?.groupId === "string" && i.groupId.startsWith("teardrop:");
  const copper = l => l === "Top" || l === "Bottom" || /^Inner \d+$/.test(l || "");
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const inside = globalThis.WaffleGeometry.inRing;

  // Copper anchors (pads and vias) with their centre, spine (WaffleResolvedLand.spine), net and layer. on: the layers a
  // drilled one has lands on, where its board region lacks others (WaffleLayers.holeLayers).
  function anchors(doc, defs, o) {
    const out = [], regions = WaffleLayers.regionsOf(doc), on = (i, part = null) => { const here = WaffleLayers.holeLayers(i, part, doc, regions); return here && {on: here}; };
    // One landing off its centre (padstack offset) keeps its circle about the pad's own centre.
    const spine = (p, part, at) => { const s = WaffleResolvedLand.spine(p, part); return s && dist(mid(...s.axis), at) < 1e-6 ? s : {axis: [at, at], r: Math.min(p.w, p.h) / 2}; };
    for (const i of doc.items) {
      if (i.kind === "via" && o.vias) out.push({id: i.id, at: [i.x, i.y], axis: [[i.x, i.y], [i.x, i.y]], r: (i.diameter || 0) / 2, net: i.net || "", layer: "Multi", span: WaffleLayers.copperSpan(i) || [0, 127], ...on(i), kind: "via"});
      else if (i.kind === "pad" && o.pads) {
        const size = Math.min(i.w || 0, i.h || 0);
        if (size > 0 && !(i.drill >= size)) out.push({id: i.id, at: [i.x, i.y], ...spine(i, null, [i.x, i.y]), net: i.net || "", layer: i.layer || (i.drill > 0 ? "Multi" : "Top"), ...on(i), kind: "pad"});
      } else if (i.kind === "part" && o.pads) {
        const fp = Waffle.placedFootprint(defs, i, doc); if (!fp) continue;
        for (const p of fp.pads || []) {
          const size = Math.min(p.w || 0, p.h || 0); if (!(size > 0) || p.drill >= size) continue;
          const layer = p.layer || (p.drill > 0 ? "Multi" : i.layer || "Top");
          const at = A().world([p.x, p.y], i);
          out.push({id: i.id + ":" + p.number, owner: i.id, at, ...spine(p, i, at), net: (i.pinNets?.[p.number] ?? p.net) || "", layer, ...on(p, i), kind: "pad"});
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
   * with width w; it leaves the land at a distance edge from c (r on a round land). o.length / o.width are
   * percentages; o.style "curved" or "straight".
   * Returns points or null when the track is too short or already as wide as the anchor.
   */
  function shape(c, r, u, w, room, o, edge = r) {
    const hw = Math.min(r, Math.max(w / 2, r * (o.width ?? 90) / 100)), tail = edge + 2 * r * (o.length ?? 100) / 100;
    const d = Math.min(tail, room);
    if (w >= 2 * hw * .95 || d < edge + w * .5) return null;
    const n = [-u[1], u[0]], at = (s, t) => [c[0] + u[0] * s + n[0] * t, c[1] + u[1] * s + n[1] * t];
    // Start the flanks at the anchor's edge where its half-width is hw, so the shape overlaps the land.
    const s0 = Math.sqrt(Math.max(0, r * r - hw * hw)) * .5;
    if (o.style === "straight") return [at(s0, hw), at(d, w / 2), at(d, -w / 2), at(s0, -hw)];
    const side = sign => { const pts = [], N = 8; for (let k = 0; k <= N; k++) { const t = k / N, mt = 1 - t;
      // Quadratic Bézier bowed toward the track: control at (edge, w/2).
      const s = mt * mt * s0 + 2 * mt * t * Math.min(d, edge * 1.05) + t * t * d, h = mt * mt * hw + 2 * mt * t * (w / 2) + t * t * (w / 2);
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
    const list = anchors(doc, defs, o);
    const anchorBox = a => [
      Math.min(a.axis[0][0], a.axis[1][0]) - a.r, Math.min(a.axis[0][1], a.axis[1][1]) - a.r,
      Math.max(a.axis[0][0], a.axis[1][0]) + a.r, Math.max(a.axis[0][1], a.axis[1][1]) + a.r
    ];
    let near;
    if (globalThis.WaffleSpatial?.create) {
      const anchorTree = globalThis.WaffleSpatial.create(list, anchorBox);
      near = p => {
        const s = Math.max(1e-9, (Math.abs(p[0]) + Math.abs(p[1])) * 1e-12);
        return anchorTree.query([p[0] - s, p[1] - s, p[0] + s, p[1] + s]);
      };
    } else {
      let reach = .5;
      for (const a of list) { const r = a.r + dist(...a.axis) / 2; if (r > reach) reach = r; }
      near = grid(list, reach * 2 + .01);
    }
    const tracks = doc.items.filter(i => i.kind === "track" && copper(i.layer) && Array.isArray(i.points) && i.points.length > 1 && i.width > 0 && !A().pathArc?.(i));
    // Existing teardrops in scope are replaced; locked ones stay, and no copy is added next to them.
    // One from an imported file names no track (pcb-import.js): it stays, and so does the end it widens.
    const imported = doc.items.filter(i => isTeardrop(i) && i.teardrop !== true && Array.isArray(i.points));
    const importedByLane = new Map();
    if (imported.length) {
      for (const i of imported) {
        const k = i.layer + "\0" + (i.net || "");
        let l = importedByLane.get(k); if (!l) importedByLane.set(k, l = []);
        l.push(i);
      }
      if (globalThis.WaffleSpatial?.create) {
        const ptsBox = pts => {
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
          for (const q of pts) { if (q[0] < x0) x0 = q[0]; if (q[0] > x1) x1 = q[0]; if (q[1] < y0) y0 = q[1]; if (q[1] > y1) y1 = q[1]; }
          return [x0, y0, x1, y1];
        };
        for (const [k, l] of importedByLane) importedByLane.set(k, globalThis.WaffleSpatial.create(l, i => ptsBox(i.points)));
      }
    }
    const hasImported = (t, exit) => {
      const hit = importedByLane.get(t.layer + "\0" + (t.net || ""));
      if (!hit) return false;
      const s = Math.max(1e-9, (Math.abs(exit[0]) + Math.abs(exit[1])) * 1e-12);
      const cand = hit.query ? hit.query([exit[0] - s, exit[1] - s, exit[0] + s, exit[1] + s]) : hit;
      return cand.some(i => inside(exit, i.points));
    };
    const remove = pairs ? [] : doc.items.filter(i => i.teardrop === true && i.locked !== true && (!sel || sel.has(i.id) || sel.has(i.teardropTrack) || sel.has(i.teardropAnchor) || sel.has(String(i.teardropAnchor || "").split(":")[0]))).map(i => i.id);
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
      for (const f of W.qb.slice(0, m)) {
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
    const emit = (anchorId, owner, c, r, track, end, u, room, edge = r) => {
      const key = pairs && endKey(track.id, anchorId, end === 0 ? 0 : 1);
      if (pairs && !pairs.has(key)) return;
      if (kept.has(track.id + "|" + anchorId)) { skipped.push({at: c, reason: "locked", track: track.id}); return; }
      const pts = shape(c, r, u, track.width, room, o, edge);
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
        const li = WaffleLayers.index(t.layer);
        for (const a of near(p)) {
          if (a.layer !== "Multi" && a.layer !== t.layer) continue;
          if (a.span && !(li >= a.span[0] && li <= a.span[1]) || a.on && !a.on.includes(t.layer)) continue;
          if ((a.net || "") !== (t.net || "")) continue;
          if (globalThis.WaffleGeometry.pointSegmentDistance(p, ...a.axis) >= a.r) continue;
          if (!best || dist(a.at, p) < dist(best.at, p)) best = a;
        }
        if (best) {
          const j = inScope(t.id, best.id, best.owner) && globalThis.WaffleLandContours.taper(best, end === 0 ? t.points : [...t.points].reverse());
          const exit = j && [j.c[0] + j.u[0] * j.edge, j.c[1] + j.u[1] * j.edge];
          if (j && !hasImported(t, exit)) emit(best.id, best.owner, j.c, j.r, t, end, j.u, j.room, j.edge);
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
    let size = 1e-3, ax0 = Infinity, ay0 = Infinity, ax1 = -Infinity, ay1 = -Infinity;
    for (const b of boxes) {
      const s = Math.max(b[2] - b[0], b[3] - b[1]);
      if (s > size) size = s;
      if (b[0] < ax0) ax0 = b[0]; if (b[1] < ay0) ay0 = b[1];
      if (b[2] > ax1) ax1 = b[2]; if (b[3] > ay1) ay1 = b[3];
    }
    const cells = new Map(), all = [ax0, ay0, ax1, ay1];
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
   * Make stale teardrops again (WaffleBoardEdit.settle, inside the edit's undo step). drops: the stale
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
    const sub = WaffleCopper.part(doc, near), pairs = [];
    for (const g of groups.values()) {
      const p = plan(sub, defs, {...settings(g), rules, strict: true});
      out.skipped.push(...p.skipped);
      const dropsByKey = new Map();
      for (const t of g.drops) for (const end of [0, 1]) {
        const k = endKey(t.teardropTrack, t.teardropAnchor, end);
        let l = dropsByKey.get(k); if (!l) dropsByKey.set(k, l = []);
        l.push(t);
      }
      p.add.forEach((it, k) => {
        const key = p.keys[k], slot = it.teardropTrack + key.slice(key.lastIndexOf("|")), at = spot(it);
        for (const t of dropsByKey.get(key) || []) pairs.push({it, t, slot, d: dist(spot(t), at)});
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
  async function open(ctx) {
    if (ctx.doc.kind !== "pcb") { ctx.info?.("Open a PCB layout to add teardrops."); return; }
    const K = await WaffleLazy.need("WaffleUIKit");
    if (ctx.isCurrent?.() === false) return null;
    document.querySelectorAll("dialog.teardrop-dialog").forEach(d => d.close());
    const percent = (label, v) => {
      const box = K.field({type: "number", value: v, unit: "% of pad size", label}), n = box.querySelector("input");
      n.dataset.numericUnit = "%"; n.min = "10"; n.max = "300"; n.step = "5";
      return box;
    };
    const scope = K.select([["all", "All objects"], ["selection", "Selected objects only"]], {value: ctx.selection?.length ? "selection" : "all", label: "Scope"});
    const style = K.select([["curved", "Curved"], ["straight", "Straight (line)"]], {value: prefs.style, label: "Style"});
    const length = percent("Length", prefs.length), width = percent("Width", prefs.width);
    const pads = K.checkbox("Pads", {checked: prefs.pads}), vias = K.checkbox("Vias", {checked: prefs.vias}), tj = K.checkbox("Track T-junctions", {checked: prefs.tjunctions});
    const on = row => row.querySelector("input").checked, value = box => +box.querySelector("input").value;
    const note = K.el("p", null, "Teardrops that would break clearance to other nets are skipped.");
    const opts = () => ({scope: scope.value, selection: ctx.selection, style: style.value, length: value(length) || 100, width: value(width) || 90, pads: on(pads), vias: on(vias), tjunctions: on(tj), project: ctx.project});
    const commit = remove => {
      try {
        const p = remove ? removePlan(ctx.doc, opts()) : plan(ctx.doc, ctx.defs, opts());
        if (p.add.length || p.remove.length) Waffle.editOrThrow(ctx, () => apply(ctx.doc, p), undefined, touchedBy(ctx.doc, p));
        return p;
      } catch (e) { note.textContent = e.message; return null; }
    };
    const remove = () => {
      const p = commit(true);
      if (!p) return false;
      ctx.info(p.remove.length + (p.remove.length === 1 ? " teardrop" : " teardrops") + " removed." + (p.skipped.length ? " " + p.skipped.length + (p.skipped.length === 1 ? " locked teardrop" : " locked teardrops") + " kept." : ""));
    };
    const add = () => {
      prefs = {...prefs, ...opts()}; delete prefs.selection; delete prefs.project;
      const p = commit(false);
      if (!p) return false;
      const n = r => p.skipped.filter(s => s.reason === r).length, clr = n("clearance"), lk = n("locked");
      ctx.info(p.add.length + (p.add.length === 1 ? " teardrop" : " teardrops") + " added" + (clr ? ", " + clr + " skipped for clearance" : "") + (lk ? ", " + lk + " locked kept" : "") + " in " + p.ms + " ms.");
    };
    const rows = K.el("div");
    rows.append(K.propRow("Scope", scope), K.propRow("Style", style), K.propRow("Length", length), K.propRow("Width", width),
      K.propRow("Apply to", pads), K.propRow("", vias), K.propRow("", tj));
    // Enter in a field does not add (as on main): adding changes the board, so it takes a press on Add.
    WaffleShell.dialog({title: "Teardrops", size: "small", labelWidth: 120, className: "teardrop-dialog", body: [rows, note], initialFocus: scope,
      actions: [{label: "Remove", run: remove}, {label: "Cancel", role: "dismiss"}, {label: "Add", role: "primary", default: false, run: add}]});
  }
  const exported = Object.freeze({DEFAULTS, isTeardrop, shape, plan, rebuild, removePlan, apply, open});
  WaffleKernelHost.provide("teardrops", exported);
  return exported;
})();
