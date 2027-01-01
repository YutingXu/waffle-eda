"use strict";
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Build a new board outline from drawing primitives. The canvas and connectivity
// use board-shape-core.js. Import and Board Shape actions request this module.
globalThis.WaffleBoardShapeSources = (() => {
  const shape = globalThis.WaffleBoardShape;
  const {CHAIN_TOL, validSegment, roundPoint, pointAt, ends, line, arc, reverse, sweep,
    weld, signedArea, contains, crossings, normalize, polySegments, bounds,
    contourBounds, boundsOf, rect, orient, head, tail, within, angleOf, signature, flattenContour, crossingProblem, profileCutouts, islandsCut, splitArc, contourLength} = shape;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  // ---------------------------------------------------------------------------
  // Chaining primitives into closed loops.
  // input: [{seg, id}], options {tolerance, closeGaps}
  function dedup(items, tol) {
    const seen = new Set(), q = v => Math.round(v / tol);
    return items.filter(x => {
      const [a, b] = ends(x.seg), k1 = q(a[0]) + "," + q(a[1]), k2 = q(b[0]) + "," + q(b[1]);
      const mid = x.seg.kind === "arc" ? pointAt(x.seg.c, x.seg.r, x.seg.start + sweep(x.seg) / 2) : [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const key = (k1 < k2 ? k1 + "|" + k2 : k2 + "|" + k1) + "|" + q(mid[0]) + "," + q(mid[1]);
      if (seen.has(key)) return false;
      seen.add(key); return true;
    });
  }
  function splitOverlaps(items, openEnds, tol) {
    // O(N) collinear grouping in [0, pi) with neighbor-bucket probing across angle and rho boundaries
    // (including the 0 / pi wrap where rho flips sign) so near-horizontal and boundary-straddling overlaps split cleanly.
    const ANG_BINS = 180, cell = tol * 2, groups = new Map(), entries = [], out = [];
    let changed = false;
    const splitByPoints = (x, pts, dest) => {
      const {a, b} = x.seg, dx = b[0] - a[0], dy = b[1] - a[1], len2 = dx * dx + dy * dy, len = Math.sqrt(len2);
      if (len <= tol * 2) { dest.push(x); return; }
      const xmin = Math.min(a[0], b[0]) - tol, xmax = Math.max(a[0], b[0]) + tol;
      const ymin = Math.min(a[1], b[1]) - tol, ymax = Math.max(a[1], b[1]) + tol;
      const splits = [];
      for (const p of pts) {
        if (p[0] < xmin || p[0] > xmax || p[1] < ymin || p[1] > ymax) continue;
        const t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
        if (t * len <= tol || (1 - t) * len <= tol) continue;
        if (Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy)) <= tol) splits.push(t);
      }
      if (!splits.length) { dest.push(x); return; }
      splits.sort((u, v) => u - v);
      let prev = a, lastT = 0, pieces = 0;
      for (const t of splits) {
        if ((t - lastT) * len <= tol) continue;
        const cur = roundPoint([a[0] + t * dx, a[1] + t * dy]);
        if (dist(prev, cur) > 1e-9) { dest.push({seg: line(prev, cur), id: x.id}); prev = cur; lastT = t; pieces++; }
      }
      if (dist(prev, b) > 1e-9) { dest.push({seg: line(prev, b), id: x.id}); pieces++; }
      if (pieces > 1) changed = true;
    };
    for (const x of items) {
      if (x.seg.kind !== "line") { out.push(x); continue; }
      const {a, b} = x.seg, dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
      if (len <= tol * 2) { out.push(x); continue; }
      let theta = Math.atan2(dx, -dy), sign = 1;
      if (theta < 0) { theta += Math.PI; sign = -1; }
      if (theta >= Math.PI) { theta -= Math.PI; sign = -sign; }
      const nx = (-dy / len) * sign, ny = (dx / len) * sign;
      const rho = nx * a[0] + ny * a[1];
      const ang = Math.min(ANG_BINS - 1, Math.floor((theta / Math.PI) * ANG_BINS));
      const rb = Math.floor(rho / cell), key = ang + "|" + rb;
      const entry = {x, ang, rho, rb, box: [Math.min(a[0], b[0]) - tol, Math.min(a[1], b[1]) - tol, Math.max(a[0], b[0]) + tol, Math.max(a[1], b[1]) + tol]};
      entries.push(entry);
      let list = groups.get(key);
      if (!list) groups.set(key, list = []);
      list.push(entry);
    }
    const splitLines = [];
    for (const e of entries) {
      const pts = [], [x0, y0, x1, y1] = e.box;
      for (let da = -1; da <= 1; da++) {
        let a2 = e.ang + da, rCenter = e.rb;
        if (a2 < 0) { a2 = ANG_BINS - 1; rCenter = Math.floor(-e.rho / cell); }
        else if (a2 >= ANG_BINS) { a2 = 0; rCenter = Math.floor(-e.rho / cell); }
        for (let dr = -1; dr <= 1; dr++) {
          const bucket = groups.get(a2 + "|" + (rCenter + dr));
          if (!bucket) continue;
          for (const other of bucket) {
            if (other === e) continue;
            const ob = other.box;
            if (ob[2] < x0 || ob[0] > x1 || ob[3] < y0 || ob[1] > y1) continue;
            pts.push(other.x.seg.a, other.x.seg.b);
          }
        }
      }
      if (pts.length) splitByPoints(e.x, pts, splitLines);
      else splitLines.push(e.x);
    }
    // T-junction pass for open-chain dangling endpoints (capped so large random open clouds stay O(N)).
    if (openEnds.length && openEnds.length <= 256) {
      for (const x of splitLines) splitByPoints(x, openEnds, out);
    } else out.push(...splitLines);
    return {items: out, changed};
  }
  function chain(input, opt = {}) {
    const tol = Math.max(1e-6, opt.tolerance ?? CHAIN_TOL);
    let items = input.filter(x => validSegment(x.seg) && !(x.seg.kind === "line" && dist(x.seg.a, x.seg.b) < 1e-9));
    // Drop duplicates (the same edge drawn on two layers, or twice), either way round.
    const before = items.length;
    items = dedup(items, tol);
    const duplicates = before - items.length;
    let result = link(items, tol), bridged = 0;
    if (result.open.length) {
      const openEnds = result.open.flatMap(o => o.ends);
      const splitRes = splitOverlaps(items, openEnds, tol);
      const split = dedup(splitRes.items, tol);
      if (splitRes.changed || split.length !== items.length) {
        const next = link(split, tol);
        const better = next.loops.length > result.loops.length ||
          (next.loops.length === result.loops.length && next.open.length < result.open.length) ||
          (next.loops[0]?.area || 0) > (result.loops[0]?.area || 0) + 1e-6;
        if (better) { items = split; result = next; }
      }
    }
    if (opt.closeGaps > 0 && result.gaps.length) {
      const extra = [];
      for (const g of result.gaps) if (g.distance <= opt.closeGaps) { extra.push({seg: line(g.from, g.to), id: null, bridge: true}); bridged++; }
      if (extra.length) { items = items.concat(extra); result = link(items, tol); }
    }
    result.bridged = bridged; result.duplicates = duplicates;
    return result;
  }
  function link(items, tol) {
    const n = items.length, pts = new Array(2 * n), parent = new Int32Array(2 * n);
    for (let i = 0; i < n; i++) { const [a, b] = ends(items[i].seg); pts[2 * i] = a; pts[2 * i + 1] = b; }
    for (let i = 0; i < 2 * n; i++) parent[i] = i;
    const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    const cell = tol * 2, grid = new Map(), keyOf = (x, y) => x + "," + y;
    for (let e = 0; e < 2 * n; e++) {
      const p = pts[e], gx = Math.floor(p[0] / cell), gy = Math.floor(p[1] / cell);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const list = grid.get(keyOf(gx + dx, gy + dy));
        if (list) for (const f of list) if (dist(p, pts[f]) <= tol) { const a = find(e), b = find(f); if (a !== b) parent[a] = b; }
      }
      const k = keyOf(gx, gy), list = grid.get(k);
      if (list) list.push(e); else grid.set(k, [e]);
    }
    const node = new Int32Array(2 * n), incident = new Map(), sum = new Map();
    for (let e = 0; e < 2 * n; e++) {
      const r = node[e] = find(e);
      (incident.get(r) || incident.set(r, []).get(r)).push(e);
      const s = sum.get(r) || sum.set(r, [0, 0, 0]).get(r); s[0] += pts[e][0]; s[1] += pts[e][1]; s[2]++;
    }
    const centre = r => { const s = sum.get(r); return [s[0] / s[2], s[1] / s[2]]; };
    const used = new Uint8Array(n), loops = [], open = [], branches = [];
    // Pieces shorter than the tolerance collapse into one node; drop them.
    for (let i = 0; i < n; i++) if (node[2 * i] === node[2 * i + 1] && !(items[i].seg.kind === "arc" && Math.abs(sweep(items[i].seg)) > 359)) {
      used[i] = 1;
      for (const e of [2 * i, 2 * i + 1]) { const l = incident.get(node[e]), k = l.indexOf(e); if (k >= 0) l.splice(k, 1); }
    }
    for (const [r, list] of incident) if (list.length > 2) branches.push({at: centre(r), count: list.length});
    // Next unused edge leaving node r: returns {i, forward}. At a branch, prefer an edge that does not dead-end.
    const hasOut = (r, skip) => incident.get(r).some(e => { const i = e >> 1; return i !== skip && !used[i]; });
    const next = r => {
      const list = incident.get(r);
      let fallback = null;
      for (const e of list) {
        const i = e >> 1;
        if (used[i]) continue;
        const forward = (e & 1) === 0, cand = {i, forward};
        if (list.length <= 2) return cand;
        const other = node[2 * i + (forward ? 1 : 0)];
        if (hasOut(other, i)) return cand;
        if (!fallback) fallback = cand;
      }
      return fallback;
    };
    for (let s = 0; s < n; s++) {
      if (used[s]) continue;
      used[s] = 1;
      const path = [{i: s, forward: true}], startNode = node[2 * s];
      let endNode = node[2 * s + 1], closed = endNode === startNode;
      while (!closed) {
        const e = next(endNode); if (!e) break;
        used[e.i] = 1; path.push(e);
        endNode = node[2 * e.i + (e.forward ? 1 : 0)];
        closed = endNode === startNode;
      }
      let beginNode = startNode, fullPath = path;
      if (!closed) {
        const front = [];
        for (;;) {
          const e = next(beginNode); if (!e) break;
          used[e.i] = 1; front.push({i: e.i, forward: !e.forward});
          beginNode = node[2 * e.i + (e.forward ? 1 : 0)];
          if (beginNode === endNode) { closed = true; break; }
        }
        if (front.length) { front.reverse(); fullPath = front.concat(path); }
      }
      const segs = fullPath.map(({i, forward}) => {
        const g = forward ? items[i].seg : reverse(items[i].seg);
        if (g.kind !== "line") return g;
        const a = node[2 * i + (forward ? 0 : 1)], b = node[2 * i + (forward ? 1 : 0)];
        return {kind: "line", a: roundPoint(centre(a)), b: roundPoint(centre(b))};
      });
      const ids = [...new Set(fullPath.map(p => items[p.i].id).filter(x => x != null))];
      if (closed) loops.push({contour: weld(segs), ids, area: Math.abs(signedArea(segs))});
      else open.push({segments: segs, ids, ends: [centre(beginNode), centre(endNode)], idAt: [items[fullPath[0].i].id, items[fullPath.at(-1).i].id]});
    }
    // Gaps: pair each dangling end with its nearest other dangling end.
    const dangling = [];
    open.forEach((o, k) => { dangling.push({p: o.ends[0], k, id: o.idAt[0]}); dangling.push({p: o.ends[1], k, id: o.idAt[1]}); });
    const gaps = [], taken = new Uint8Array(dangling.length), box = boundsOf(dangling.map(o => o.p)), extent = Math.max(0, box[2] - box[0], box[3] - box[1]), pitch = extent / Math.sqrt(dangling.length) || 1;
    const free = globalThis.WaffleSpatial.create([...dangling.keys()], j => [...dangling[j].p, ...dangling[j].p], pitch);
    // The first of the closest ends: the search widens until the closest one found lies within it.
    const nearest = i => {
      const [x, y] = dangling[i].p;
      for (let r = pitch; ; r *= 2) {
        let best = -1, bd = Infinity;
        for (const j of free.query([x - r, y - r, x + r, y + r])) if (j !== i) { const d = dist(dangling[i].p, dangling[j].p); if (d < bd) { bd = d; best = j; } }
        if (bd <= r || r > extent) return best;
      }
    };
    for (let i = 0; i < dangling.length; i++) {
      if (taken[i]) continue;
      const j = nearest(i); if (j < 0) continue;
      if (nearest(j) !== i) continue;
      taken[i] = taken[j] = 1; free.remove(i); free.remove(j);
      const a = dangling[i].p, b = dangling[j].p;
      gaps.push({from: roundPoint(a), to: roundPoint(b), at: roundPoint([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]), distance: dist(a, b), ids: [dangling[i].id, dangling[j].id].filter(x => x != null)});
    }
    for (let i = 0; i < dangling.length; i++) if (!taken[i]) gaps.push({from: roundPoint(dangling[i].p), to: null, at: roundPoint(dangling[i].p), distance: Infinity, ids: dangling[i].id != null ? [dangling[i].id] : []});
    gaps.sort((x, y) => x.distance - y.distance);
    const qArea = v => Math.round(v * 1e6), qCoord = v => Math.round(v * 1e5);
    const loopBounds = new Map(loops.map(l => [l, contourBounds(l.contour)]));
    loops.sort((x, y) => {
      const da = qArea(y.area) - qArea(x.area);
      if (da) return da;
      const bx = loopBounds.get(x), by = loopBounds.get(y);
      return (qCoord(bx[0]) - qCoord(by[0])) || (qCoord(bx[1]) - qCoord(by[1])) ||
        (qCoord(bx[2]) - qCoord(by[2])) || (qCoord(bx[3]) - qCoord(by[3])) || (y.area - x.area);
    });
    return {loops, open, gaps, branches};
  }
  // A loop this close to its cutout all round, in mm, is the same cutout: no tool makes so thin a slot.
  const TWICE = .05;
  // Largest loop is the board; loops inside it are cutouts, and loops inside a cutout are its islands.
  function shapeFromLoops(loops, source) {
    const warnings = [];
    loops = loops.filter(l => l.area > 1e-9);
    if (!loops.length) return {shape: null, warnings};
    const outer = loops[0].contour, cutouts = [], used = [loops[0]];
    const probe = c => { const g = c[0]; return g.kind === "arc" ? pointAt(g.c, g.r, g.start + sweep(g) / 2) : [(g.a[0] + g.b[0]) / 2, (g.a[1] + g.b[1]) / 2]; };
    const outerShape = {contour: outer}, cutoutGrid = globalThis.WaffleSpatial.create([], c => contourBounds(c));
    const islands = new Map();
    let outside = 0, left = 0, twice = 0;
    for (const l of loops.slice(1)) {
      const p = probe(l.contour);
      if (!contains(outerShape, p) && !crossings(outer, p)) { outside++; continue; }
      const around = cutouts.length ? cutoutGrid.query([p[0] - CHAIN_TOL, p[1] - CHAIN_TOL, p[0] + CHAIN_TOL, p[1] + CHAIN_TOL]).find(c => crossings(c, p)) : null;
      if (around) {
        // The grid holds the edges of the cutout, one by one, and its islands: a loop is checked against those near it.
        let own = islands.get(around);
        if (!own) islands.set(around, own = {loops: new Set(), area: Math.abs(signedArea(around)), length: contourLength(around), grid: globalThis.WaffleSpatial.create(around.map(g => [g]), contourBounds)});
        const b = contourBounds(l.contour), box = contourBounds(around);
        if ((own.area - l.area) / own.length < TWICE && box.every((v, i) => Math.abs(v - b[i]) < 2 * TWICE)) { twice++; continue; }
        const near = own.grid.query([b[0] - 1e-6, b[1] - 1e-6, b[2] + 1e-6, b[3] + 1e-6]), by = near.filter(c => own.loops.has(c));
        if (by.some(c => crossings(c, p)) || crossingProblem({contour: near.filter(c => !own.loops.has(c)).flat(), cutouts: [...by, l.contour]}, l.contour)) { left++; continue; }
        own.grid.insert(l.contour, near.length); own.loops.add(l.contour); used.push(l);
        continue;
      }
      cutoutGrid.insert(l.contour, cutouts.length);
      cutouts.push(l.contour); used.push(l);
    }
    if (outside) warnings.push(outside + " closed loop" + (outside === 1 ? " lies" : "s lie") + " outside the board shape and " + (outside === 1 ? "was" : "were") + " ignored.");
    if (left) warnings.push(left + " loop" + (left === 1 ? "" : "s") + " inside a cutout " + (left === 1 ? "was" : "were") + " ignored: " + (left === 1 ? "it is" : "they are") + " inside an island, or " + (left === 1 ? "crosses or touches" : "cross or touch") + " another loop.");
    if (twice) warnings.push(twice + " cutout" + (twice === 1 ? " is" : "s are") + " drawn twice; the larger loop was used.");
    const made = normalize({version: 1, contour: outer, cutouts, source});
    for (const [contour, own] of islands) if (own.loops.size) keepIslands(made, cutouts.indexOf(contour), contour, [...own.loops]);
    return {shape: made, warnings, used};
  }

  // ---------------------------------------------------------------------------
  // Sources: selected primitives, closed regions, component courtyard/body
  const PATH_KINDS = new Set(["graphic", "track", "polygon", "wire"]);
  function segmentsOf(points, closed, id, opt) {
    return polySegments(points, closed, opt).map(seg => ({seg, id}));
  }
  function itemSegments(item, opt = {}) {
    if (!item || !Array.isArray(item.points) || item.points.length < 2 || !PATH_KINDS.has(item.kind)) return [];
    const g = globalThis.Waffle?.pathArc(item);
    return g ? [{seg:g, id:item.id}] : segmentsOf(item.points, !!item.closed, item.id, opt);
  }
  function fromSegments(input, opt = {}) {
    const res = chain(input, opt);
    let {shape, warnings, used} = shapeFromLoops(res.loops, opt.source || "primitives");
    // Open primitives that enclose or wrap around the largest loop mean the real outline
    // is the open one: refuse rather than define a board from an inner cutout. Stray open
    // markings off to one side leave the closed board outline and its cutouts intact.
    if (shape && res.open.length) {
      const b = bounds(shape), o = [Infinity, Infinity, -Infinity, -Infinity], t = (opt.tolerance ?? CHAIN_TOL) + 1e-6;
      let wraps = false;
      for (const c of res.open) {
        const cb = contourBounds(c.segments);
        if (cb[0] < o[0]) o[0] = cb[0]; if (cb[1] < o[1]) o[1] = cb[1];
        if (cb[2] > o[2]) o[2] = cb[2]; if (cb[3] > o[3]) o[3] = cb[3];
        if ((cb[0] < b[0] - t && cb[2] > b[2] + t && ((cb[1] < b[1] - t && cb[3] > b[1] + t) || (cb[3] > b[3] + t && cb[1] < b[3] - t))) ||
            (cb[1] < b[1] - t && cb[3] > b[3] + t && ((cb[0] < b[0] - t && cb[2] > b[0] + t) || (cb[2] > b[2] + t && cb[0] < b[2] - t)))) wraps = true;
      }
      if (wraps || (o[0] < b[0] - t && o[1] < b[1] - t && o[2] > b[2] + t && o[3] > b[3] + t)) {
        warnings.push("The board outline does not close: open primitives reach beyond the largest closed loop. Close the gaps, or select only the board edge.");
        shape = null;
      }
    }
    if (res.branches.length) warnings.push(res.branches.length + " junction" + (res.branches.length === 1 ? " joins" : "s join") + " more than two primitives; the loop follows one branch.");
    if (res.duplicates) warnings.push(res.duplicates + " duplicate primitive" + (res.duplicates === 1 ? " was" : "s were") + " ignored.");
    if (res.bridged) warnings.push(res.bridged + " gap" + (res.bridged === 1 ? " was" : "s were") + " closed with a straight edge.");
    const result = {shape, loops: res.loops.length, gaps: res.gaps, open: res.open.length, openSegments: res.open.map(o => o.segments), loopSegments: shape ? [] : res.loops.map(l => l.contour), warnings, bridged: res.bridged, segments: input.length};
    if (opt.collectSourceIds && shape) Object.assign(result, {sourceIds: new Set((used || []).flatMap(loop => loop.ids))});
    return result;
  }
  // Selected objects (graphics, tracks, polygons, closed regions) of a doc.
  function fromItems(doc, ids, opt = {}) {
    const set = ids instanceof Set ? ids : new Set(ids || []), input = [];
    let skipped = 0;
    for (const item of doc.items) {
      if (!set.has(item.id)) continue;
      const s = itemSegments(item, {fitArcs: opt.fitArcs !== false, arcTolerance: opt.arcTolerance});
      if (s.length) input.push(...s); else skipped++;
    }
    const r = fromSegments(input, {...opt, source: opt.source || "primitives"});
    if (skipped) r.warnings.push(skipped + " selected object" + (skipped === 1 ? " is" : "s are") + " not a line, arc or region and " + (skipped === 1 ? "was" : "were") + " skipped.");
    return r;
  }
  const COURTYARD = l => /court|crtyd/i.test(l || "") || /^mechanical\s*15$/i.test(l || "");
  const BODY = (l, s) => /body|3d|assembly|package|fab/i.test(l || "") || /^mechanical\s*13$/i.test(l || "") || s?.style === "package";
  function fromComponent(doc, defs, partId, opt = {}) {
    const A = globalThis.Waffle, part = doc.items.find(i => i.id === partId && i.kind === "part");
    if (!part) throw Error("Select a component.");
    const fp = (defs.get ? defs.get(part.def) : defs[part.def])?.footprint;
    if (!fp) throw Error("The component has no footprint.");
    const world = p => A ? A.world(p, part) : [p[0] + part.x, p[1] + part.y];
    const want = opt.from || "auto", tries = want === "auto" ? ["courtyard", "body"] : [want];
    for (const t of tries) {
      const shapes = (fp.shapes || []).filter(s => t === "courtyard" ? COURTYARD(s.layer) : BODY(s.layer, s));
      const input = [];
      for (const s of shapes) {
        const g = A?.pathArc(s);
        if (g) input.push({seg:A.transformArc(g, world, part.angle || 0, !!part.mirror), id:part.id});
        else if (s.kind === "path" && s.points?.length >= 2) input.push(...segmentsOf(s.points.map(world), !!s.closed, part.id, {fitArcs: true}));
        else if (s.kind === "circle" && s.r > 0) { const c = world([s.x, s.y]); input.push({seg: arc(c, s.r, 0, 180, true), id: part.id}, {seg: arc(c, s.r, 180, 0, true), id: part.id}); }
      }
      if (!input.length) continue;
      const r = fromSegments(input, {tolerance: opt.tolerance, source: "component"});
      if (r.shape) { r.from = t; r.shape.cutouts = []; return r; }
    }
    // Fall back to the footprint extents.
    const pts = [];
    for (const s of fp.shapes || []) { if (s.points) pts.push(...s.points); else if (s.kind === "circle") pts.push([s.x - s.r, s.y - s.r], [s.x + s.r, s.y + s.r]); }
    for (const p of fp.pads || []) { const h = Math.max(p.w || 0, p.h || 0) / 2; pts.push([p.x - h, p.y - h], [p.x + h, p.y + h]); }
    if (!pts.length) throw Error("The footprint has no geometry.");
    const b = boundsOf(pts.map(world));
    return {shape: rect({x: b[0], y: b[3], width: b[2] - b[0], height: b[3] - b[1]}), from: "extents", loops: 0, gaps: [], warnings: ["The footprint has no closed courtyard or body outline; its extents were used."]};
  }
  // Split any hole arc that bulges past its endpoints at angle 0° so the true rightmost point is a vertex.
  function splitRightmost(ring) {
    const out = [];
    for (const s of ring) {
      if (s.kind !== "arc") { out.push(s); continue; }
      const w = Math.abs(sweep(s)), rm = [s.c[0] + s.r, s.c[1]];
      if (w >= 360 - 1e-9) { out.push({...s, start: 0, end: 0}); continue; }
      if (within(s, 0) && dist(head(s), rm) > 1e-9 && dist(tail(s), rm) > 1e-9) {
        out.push({...s, end: 0}, {...s, start: 0});
      } else out.push(s);
    }
    return out;
  }
  // Gerber cut-ins must be horizontal or vertical. Join each hole to the first
  // edge to its right, splitting a circular edge at the exact ray intersection.
  function cutInContours(outer, holes) {
    const vkey = p => Math.round(p[0] * 1e6) + "," + Math.round(p[1] * 1e6);
    const base = orient(outer, false), ends = new Set(), visits = new Map();
    const visit = p => { const k = vkey(p); visits.set(k, (visits.get(k) || 0) + 1); };
    for (const s of base) visit(head(s));
    const openings = holes.map(c => {
      const ring = splitRightmost(orient(c, true)), start = ring.reduce((k,s,i) => {
        const p = head(s), q = head(ring[k]); return p[0] > q[0] || p[0] === q[0] && p[1] < q[1] ? i : k;
      },0);
      return [...ring.slice(start), ...ring.slice(0,start)];
    }).sort((a,b) => head(b[0])[0]-head(a[0])[0]);
    const path = WaffleGeometry.joinPath(base, openings,
      s => s.kind === "arc" ? [s.c[1]-s.r,s.c[1]+s.r] : [Math.min(s.a[1],s.b[1]),Math.max(s.a[1],s.b[1])]);
    for (const ring of openings) {
      if (ring.some(s => visits.has(vkey(head(s))))) return null;
      const m = head(ring[0]), mx = m[0], my = m[1], mk = vkey(m);
      if (ends.has(mk)) return null;
      let g, edge = -1, x = Infinity, minBlocked = Infinity, minVertex = Infinity, bad = false;
      // At a point where two edges meet, the first in the path is split.
      const hit = (s,i,v) => { if (v > mx+1e-9 && (v < x || v === x && edge >= 0 && path.after(i)[1] === edge)) { g = s; edge = i; x = v; } };
      path.level(my, (s,i) => {
        if (s.kind === "line") {
          const a = s.a, b = s.b, ay = a[1], by = b[1];
          const da = Math.abs(ay - my) <= 1e-9, db = Math.abs(by - my) <= 1e-9;
          if (da && db) {
            const ax = a[0], bx = b[0], hi = ax > bx ? ax : bx;
            if (hi > mx + 1e-9) { const lo = ax < bx ? ax : bx; minBlocked = Math.min(minBlocked, lo > mx ? lo : mx); }
            return;
          }
          if ((ay <= my) !== (by <= my)) {
            const ax = a[0], bx = b[0], v = ax + (my - ay) * (bx - ax) / (by - ay);
            if (da && ax >= mx - 1e-9) minVertex = Math.min(minVertex, ax);
            if (db && bx >= mx - 1e-9) minVertex = Math.min(minVertex, bx);
            if (v >= mx - 1e-9 && v <= mx + 1e-9) bad = true;
            else hit(s, i, v);
          } else {
            if (da) { const ax = a[0]; if (ax >= mx - 1e-9) minVertex = Math.min(minVertex, ax); }
            if (db) { const bx = b[0]; if (bx >= mx - 1e-9) minVertex = Math.min(minVertex, bx); }
          }
          return;
        }
        const dy = my-s.c[1], dx2 = s.r*s.r-dy*dy;
        if (dx2 < -1e-12) return;
        const dx = Math.sqrt(Math.max(0, dx2));
        for (const v of dx < 1e-9 ? [s.c[0]] : [s.c[0] - dx, s.c[0] + dx]) {
          if (!within(s, angleOf(s.c, [v, my]))) continue;
          if (v >= mx - 1e-9 && v <= mx + 1e-9) bad = true;
          else if (dx < 1e-9 && v > mx + 1e-9) minBlocked = Math.min(minBlocked, v);
          else hit(s, i, v);
        }
      });
      if (bad || edge < 0 || minBlocked < x - 1e-9 || minVertex < x - 1e-9) return null;
      const at = [x,m[1]], ak = vkey(at), a = head(g), b = tail(g), angle = g.kind === "arc" ? angleOf(g.c,at) : 0;
      if (ends.has(ak) || (dist(a, at) <= 1e-9 && visits.get(vkey(a)) > 1) || (dist(b, at) <= 1e-9 && visits.get(vkey(b)) > 1)) return null;
      const split = [];
      if (dist(a,at) > 1e-9) split.push(g.kind === "arc" ? {...g,end:angle} : {kind:"line",a,b:at});
      split.push({kind:"line",a:at,b:m});
      for (const e of ring) split.push(e);
      split.push({kind:"line",a:m,b:at});
      if (dist(at,b) > 1e-9) split.push(g.kind === "arc" ? {...g,start:angle} : {kind:"line",a:at,b});
      else if (g.kind === "arc" && dist(a,at) <= 1e-9 && Math.abs(sweep(g)) === 360) split.push(g);
      path.split(edge, split);
      ends.add(mk); ends.add(ak);
      for (const e of ring) visit(head(e));
    }
    return path.edges();
  }
  // A cutout with islands in a board shape: one ring that is cut in to them, and the loops themselves in a record beside it.
  // A full circle in the ring is two arcs: one that ends where it starts would be read as no arc.
  function keepIslands(s, i, contour, islands, ring = cutInContours(contour, islands)) {
    s.cutouts[i] = ring ? orient(ring, false).flatMap(g => g.kind === "arc" && Math.abs(sweep(g)) >= 360 - 1e-9 ? splitArc(g, [g.start + 180]) : g) : s.cutouts[i];
    (s.cutoutRegions ||= {})[i] = {version: 1, contour, cutouts: islands, sig: signature(flattenContour(s.cutouts[i]))};
  }
  // The shape with every island cut in to its cutout: older projects keep the void alone beside the record.
  function joinIslands(s) {
    if (!s?.cutoutRegions) return s;
    const out = {...s, cutouts: s.cutouts.slice(), cutoutRegions: {...s.cutoutRegions}};
    for (const [i, r] of [...profileCutouts(s)].entries()) if (r.cutouts.length && !islandsCut(s, i)) keepIslands(out, i, r.contour, r.cutouts);
    return out;
  }
  // The loops of a ring that cutInContours made, or a file with one outline for each cutout: {contour, cutouts: its islands}.
  // A line that the ring runs along there and back joins two of them. null: it has no island. The line can be part of a longer
  // one where a tool has merged them, so each level line is split at the points on it.
  function cutApart(ring) {
    // Where an arc meets a line their ends differ by a rounding step: values that close are one place.
    const place = new Map(), open = [], at = new Map(), loops = [], levels = new Map();
    let n = 0, last = -Infinity;
    for (const v of ring.flatMap(g => ends(g).flat()).sort((p, q) => p - q)) { if (v - last > 1e-5) n++; place.set(v, n); last = v; }
    const key = (a, b) => [...a, ...b].map(v => place.get(v)).join();
    for (const g of ring) { const p = ends(g)[0], y = place.get(p[1]); levels.has(y) ? levels.get(y).push(p[0]) : levels.set(y, [p[0]]); }
    for (const [y, xs] of levels) levels.set(y, xs.sort((p, q) => p - q).filter((x, i) => !i || x - xs[i - 1] > 1e-5));
    const pieces = g => {
      const y = g.kind === "line" ? place.get(g.a[1]) : NaN;
      if (y !== place.get(g.b?.[1])) return [g];
      const xs = levels.get(y), x0 = Math.min(g.a[0], g.b[0]) + 1e-5, x1 = Math.max(g.a[0], g.b[0]) - 1e-5, on = [];
      let lo = 0, hi = xs.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (xs[m] <= x0) lo = m + 1; else hi = m; }
      for (; xs[lo] < x1; lo++) on.push([xs[lo], g.a[1]]);
      if (g.a[0] > g.b[0]) on.reverse();
      const P = [g.a, ...on, g.b];
      return P.slice(1).map((b, i) => ({kind: "line", a: P[i], b}));
    };
    for (const g of ring.flatMap(pieces)) {
      const [a, b] = ends(g), i = g.kind === "line" ? at.get(key(b, a)) : undefined;
      if (i == null || i + 1 === open.length) { if (g.kind === "line") at.set(key(a, b), open.length); open.push(g); continue; }
      const loop = open.splice(i);
      for (const h of loop) if (h.kind === "line") at.delete(key(h.a, h.b));
      loops.push(loop.slice(1));
    }
    const area = new Map([...loops, open].filter(c => c.length).map(c => [c, signedArea(c)]).filter(([, a]) => Math.abs(a) > 1e-9));
    const [contour, ...cutouts] = [...area.keys()].sort((a, b) => Math.abs(area.get(b)) - Math.abs(area.get(a)));
    // An island runs the other way round than the cutout; a second cutout joined by a line runs the same way.
    return cutouts.length && cutouts.every(c => area.get(c) * area.get(contour) < 0) ? {contour, cutouts} : null;
  }
  // How many islands the changed cutouts of a file lose, as polygons. Each is the nearest own cutout that it overlaps; one that is
  // filled in, or new, loses none.
  function islandsLost(own, changed) {
    const islands = points => cutApart(polySegments(points, true))?.cutouts.length || 0;
    const left = new Set(own.map(c => ({n: islands(c), box: contourBounds(polySegments(c, true))})));
    if (![...left].some(c => c.n)) return 0;
    return changed.reduce((lost, points) => {
      const box = contourBounds(polySegments(points, true)), off = c => c.box.reduce((d, v, k) => d + Math.abs(v - box[k]), 0);
      let near = null, best = Infinity;
      for (const c of left) if (c.box[0] < box[2] && c.box[2] > box[0] && c.box[1] < box[3] && c.box[3] > box[1] && off(c) < best) { near = c; best = off(c); }
      left.delete(near);
      return lost + (near?.n ? Math.max(0, near.n - islands(points)) : 0);
    }, 0);
  }
  // Many tools write a curve as short lines: runs of lines are fitted with arcs, the arcs the file states stay as they are.
  // An arc further from its lines than two outlines may be apart would change the shape, and the file would propose it again.
  function fitRuns(contour, chordTolerance) {
    const at = contour.findIndex(s => s.kind === "arc"), out = [], fit = {fitArcs: true, chordTolerance};
    if (at < 0) return polySegments(contour.map(s => s.a), true, fit);
    let run = [];
    const flush = () => { out.push(...polySegments(run, false, fit)); run = []; };
    for (const s of [...contour.slice(at), ...contour.slice(0, at)]) if (s.kind === "arc") { flush(); out.push(s); } else run.push(...run.length ? [s.b] : [s.a, s.b]);
    flush();
    return out;
  }
  // Give a board the outline and cutouts that a mechanical file proposes (mcad.js). samePoly: two outlines are one within tol.
  function updateOutline(doc, {after, before}, tol, samePoly) {
    const B = shape;
    // A contour the proposal leaves alone keeps the board's own segments, points and voids, untouched.
    const own = joinIslands(B.current(doc)), outline = doc.outline, used = new Set(), flat = c => B.flattenContour(c);
    const segments = (points, exact) => exact?.length ? fitRuns(exact, tol) : B.polySegments(points, true, {fitArcs: true, chordTolerance: tol});
    const keep = own && samePoly(flat(own.contour), after.outline), mine = (own?.cutouts || []).map(flat);
    const exact = after.cutoutContours?.length === (after.cutouts || []).length ? after.cutoutContours : [];
    // A proposal made before islands were written has the cutout alone on both of its sides.
    const alone = mine.map((_, i) => { const r = B.cutoutRegion(own, i); return r && flat(r.contour); });
    const kept = (after.cutouts || []).map(c => {
      const same = before?.cutouts?.some(b => samePoly(b, c)), k = mine.findIndex((q, i) => !used.has(i) && (samePoly(q, c) || same && alone[i] && samePoly(alone[i], c)));
      used.add(k); return k;
    });
    // An island in a changed cutout is a loop that the file joins to it. Arcs are fitted to the loops, not to the ring: they would
    // part the two ends of the line that joins them, and the next file would not find the island.
    const raw = i => exact[i]?.length ? exact[i] : B.polySegments(after.cutouts[i], true);
    const apart = (after.cutouts || []).map((c, i) => kept[i] >= 0 ? null : cutApart(raw(i)));
    const made = B.apply(doc, {contour: keep ? own.contour : segments(after.outline, after.contour),
      cutouts: (after.cutouts || []).map((c, i) => kept[i] >= 0 ? own.cutouts[kept[i]] : apart[i] ? raw(i) : segments(c, exact[i]))}, "mcad");
    if (keep) { made.contour = own.contour; doc.outline = outline; made.sig = B.signature(outline); }
    kept.forEach((k, i) => {
      if (k < 0) {
        if (apart[i]) keepIslands(made, i, fitRuns(apart[i].contour, tol), apart[i].cutouts.map(l => fitRuns(l, tol)), made.cutouts[i]);
        return;
      }
      made.cutouts[i] = own.cutouts[k];
      const region = B.cutoutRegion(own, k);
      if (region) (made.cutoutRegions ||= {})[i] = region;
    });
  }
  return Object.assign(shape, {updateOutline, islandsLost, keepIslands, joinIslands, cutApart, chain, shapeFromLoops, fromSegments, fromItems, fromComponent, itemSegments, cutInContours});
})();
