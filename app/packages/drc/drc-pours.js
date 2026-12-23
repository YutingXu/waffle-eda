"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleDRCOnline && typeof require === "function") require("./drc-online.js");
// Pour clearance verification: poured copper against the
// Clearance rules. The pour engine offsets every obstacle by the polygon's own clearance, and DRC's
// Clearance check does not read poured copper, so a polygon whose `clearance` is below the rule, or a
// fill left stale by an edit, was never reported. Altium checks poured copper; so does this.
//
//   WaffleDRCPours.verify(doc, defs, rules, {project, regions?, polygons?, limit}) → {violations, checked, ms}
//   WaffleDRCPours.steps(...)   the same as a generator for idle slices (a yield after setup, after each
//                               region's edge index and every 64 features; no step is long on a 25k board)
//   WaffleDRCPours.session()    online: steps() re-checking only what changed since its last run (below);
//                               its result adds {mode, objects, why}: "full" or "incremental", the copper
//                               objects it checked, and why a full run was one
// Violations have DRC's shape ({type: "pourClearance", ruleId, ruleName, id: polygon, otherId, actual,
// required, limit: "min", at, title}), so markers, the inspector, Problems and reports show them:
//   - copper of another net closer to a poured region than the Clearance rule asks (or inside it);
//   - a polygon whose own clearance is below the rule (the fill is then wrong wherever it is tight).
//   - a drilled object's barrel closer than the rule's hole cell (Poly-Hole), where one is authored;
//   - a drill the pour clears as a hole (unplated, or with no land) closer than the rule's Poly-Hole gap,
//     from poured copper of any net but a plated hole's own.
// An internal plane (powerPlane) holds a drilled object of another net to its own clearance (the
// source's Plane Clearance) from the barrel, not to the Clearance rule.
// It runs lazily in idle slices after a refill (drc-view.js, the check scheduler, through a session) and
// always in full before outputs (fab-outputs.js), which report what it finds. Loaded with the rules engine
// (app/lazy.js).
globalThis.WaffleDRCPours = (() => {
  const G = globalThis, R = () => G.WaffleRules, P = () => G.WafflePCBPours;
  const TYPE = "pourClearance", TITLE = "Pour Clearance";

  // ---------------------------------------------------------------- geometry
  const inside=(x,y,rings)=>rings.reduce((odd,ring)=>odd!==G.WaffleGeometry.inFlatRing(x,y,ring),false);
  const bandsOf=(rings,h)=>P().edgeBands(rings,h).inside;
  // The region's edges in a uniform grid, for neighbour queries.
  function edgeGrid(rings, cell) {
    const m = new Map(), key = (x, y) => x * 73856093 ^ y * 19349663;
    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r], n = ring.length >> 1;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n, x0 = Math.min(ring[2 * i], ring[2 * j]), x1 = Math.max(ring[2 * i], ring[2 * j]), y0 = Math.min(ring[2 * i + 1], ring[2 * j + 1]), y1 = Math.max(ring[2 * i + 1], ring[2 * j + 1]);
        for (let x = Math.floor(x0 / cell); x <= Math.floor(x1 / cell); x++) for (let y = Math.floor(y0 / cell); y <= Math.floor(y1 / cell); y++) {
          const k = key(x, y); let l = m.get(k); if (!l) m.set(k, l = []); l.push(r, i);
        }
      }
    }
    let fast = null;
    return {inside: (x, y) => (fast ??= bandsOf(rings, cell))(x, y), prepare() { fast ??= bandsOf(rings, cell); }, query: gridQuery(m, cell, key, rings)};
  }
  // Each edge once per query, in the cells' order: an edge is marked by the query's stamp, at its place
  // among the rings' edges.
  const gridQuery = (m, cell, key, rings) => {
    let at = null, seen = null, stamp = 0;
    return (b, fn) => {
      if (!at) { at = new Uint32Array(rings.length + 1); for (let r = 0; r < rings.length; r++) at[r + 1] = at[r] + (rings[r].length >> 1); seen = new Uint32Array(at[rings.length]); }
      if (++stamp === 0xffffffff) { seen.fill(0); stamp = 1; }
      for (let x = Math.floor(b[0] / cell); x <= Math.floor(b[2] / cell); x++) for (let y = Math.floor(b[1] / cell); y <= Math.floor(b[3] / cell); y++) {
        const l = m.get(key(x, y)); if (!l) continue;
        for (let k = 0; k < l.length; k += 2) { const e = at[l[k]] + l[k + 1]; if (seen[e] === stamp) continue; seen[e] = stamp; fn(l[k], l[k + 1]); }
      }
    };
  };
  // edgeGrid() for queries inside `area` (boxes) only: the edges whose cells meet the area's cells, in edgeGrid's
  // order, so every query inside the area visits the same edges in the same order, and the rings they are of (and
  // the outline, whose first vertex gapTo reads). Its containment test is the same crossing test as edgeBands(),
  // over the rings that can cross the ray. An online re-check near a few objects reads the rings near them, not the
  // whole region (copper: geometry.js pouredCopper).
  function localGrid(copper, cell, area) {
    const m = new Map(), key = (x, y) => x * 73856093 ^ y * 19349663, at = v => Math.floor(v / cell);
    const cells = area.map(b => b.map(at)), hits = (x0, y0, x1, y1) => cells.some(c => x0 <= c[2] && x1 >= c[0] && y0 <= c[3] && y1 >= c[1]);
    const rings = copper.where((x0, y0, x1, y1) => hits(at(x0), at(y0), at(x1), at(y1)), true);
    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r], n = ring.length >> 1;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n, x0 = Math.min(ring[2 * i], ring[2 * j]), x1 = Math.max(ring[2 * i], ring[2 * j]), y0 = Math.min(ring[2 * i + 1], ring[2 * j + 1]), y1 = Math.max(ring[2 * i + 1], ring[2 * j + 1]);
        const cx0 = at(x0), cx1 = at(x1), cy0 = at(y0), cy1 = at(y1);
        if (!hits(cx0, cy0, cx1, cy1)) continue;
        for (let x = cx0; x <= cx1; x++) for (let y = cy0; y <= cy1; y++) {
          const k = key(x, y); let l = m.get(k); if (!l) m.set(k, l = []); l.push(r, i);
        }
      }
    }
    const localInside = (x, y) => inside(x, y, copper.where((x0, y0, x1, y1) => y0 <= y && y1 > y && x1 >= x));
    return {rings, grid: {inside: localInside, prepare() {}, query: gridQuery(m, cell, key, rings)}};
  }
  // The gap between a DRC feature (convex pieces grown by a radius) and the poured region.
  function gapTo(f, rings, grid, need) {
    const project = (q, u, v) => {
      const dx = v[0] - u[0], dy = v[1] - u[1], l2 = dx * dx + dy * dy;
      if (l2 < 1e-18) return u;
      const t = Math.max(0, Math.min(1, ((q[0] - u[0]) * dx + (q[1] - u[1]) * dy) / l2));
      return [u[0] + t * dx, u[1] + t * dy];
    };
    const boreDist = (p, pt) => {
      const ax = p.boreAxis || [p.at], f0 = project(pt, ax[0], ax.at(-1));
      return {f: f0, d: Math.hypot(pt[0] - f0[0], pt[1] - f0[1])};
    };
    const boreNormal = p => {
      const ax = p.boreAxis || [p.at], dx = ax.at(-1)[0] - ax[0][0], dy = ax.at(-1)[1] - ax[0][1], l = Math.hypot(dx, dy);
      return l > 1e-9 ? [-dy / l, dx / l] : [1, 0];
    };
    const copperPoint = p => {
      if (!p.bore) return p.core[0];
      let far = p.core[0], bd = boreDist(p, far);
      for (let i = 1; i < p.core.length; i++) {
        const cur = boreDist(p, p.core[i]);
        if (cur.d > bd.d) { far = p.core[i]; bd = cur; }
      }
      if (bd.d >= p.bore) return far;
      const n = bd.d > 1e-9 ? [(far[0] - bd.f[0]) / bd.d, (far[1] - bd.f[1]) / bd.d] : boreNormal(p);
      const r = (p.bore + bd.d + p.radius) / 2;
      return [bd.f[0] + n[0] * r, bd.f[1] + n[1] * r];
    };
    if (f.regions && rings.length) {
      const inRing = G.WaffleGeometry.inRing, q = [rings[0][0], rings[0][1]];
      if (f.regions.some(({outer, holes}) => inRing(q, outer) && !holes.some(h => inRing(q, h)))) return {d: 0, at: q};
    }
    const pieces = f.pieces || [f], bound = {d: Infinity};
    let best = {d: Infinity, at: null};
    for (const p of pieces) {
      const K = R().kit, cp = copperPoint(p);
      // Copper of the feature inside the poured area, or the area inside the feature.
      if ((!p.bore || boreDist(p, cp).d >= p.bore) && (grid?.inside ? grid.inside(cp[0], cp[1]) : inside(cp[0], cp[1], rings))) return {d: 0, at: cp};
      if (p.core.length > 2 && rings.length) {
        const q = [rings[0][0], rings[0][1]];
        if ((!p.bore || boreDist(p, q).d >= p.bore) && K.containsConvex(q, p.core)) return {d: 0, at: q};
      }
      const reach = p.radius + Math.min(need, best.d);
      // (An edge whose bounds are farther from the core's, or a side's from the edge's, than the nearest found,
      // past rounding, cannot be nearer.)
      let cx0 = Infinity, cy0 = Infinity, cx1 = -Infinity, cy1 = -Infinity;
      for (const q of p.core) { if (q[0] < cx0) cx0 = q[0]; if (q[0] > cx1) cx1 = q[0]; if (q[1] < cy0) cy0 = q[1]; if (q[1] > cy1) cy1 = q[1]; }
      grid.query([p.box[0] - need, p.box[1] - need, p.box[2] + need, p.box[3] + need], (r, i) => {
        const ring = rings[r], n = ring.length >> 1, j = (i + 1) % n;
        if (!p.bore && best.d < Infinity) {
          const ax = ring[2 * i], ay = ring[2 * i + 1], bx = ring[2 * j], by = ring[2 * j + 1];
          const gx = Math.max(0, Math.min(ax, bx) - cx1, cx0 - Math.max(ax, bx)), gy = Math.max(0, Math.min(ay, by) - cy1, cy0 - Math.max(ay, by));
          if (Math.hypot(gx, gy) - p.radius > best.d + 1e-9) return;
        }
        const a = [ring[2 * i], ring[2 * i + 1]], b = [ring[2 * j], ring[2 * j + 1]];
        if (p.bore) {
          const da = boreDist(p, a), db = boreDist(p, b);
          if (da.d < p.bore && db.d < p.bore) {
            const far = da.d >= db.d ? {pt: a, ...da} : {pt: b, ...db}, d = Math.max(0, p.bore - far.d);
            if (d < best.d) {
              const dir = far.d > 1e-9 ? [(far.pt[0] - far.f[0]) / far.d, (far.pt[1] - far.f[1]) / far.d] : boreNormal(p);
              const off = (p.bore + far.d) / 2;
              best = {d, at: [far.f[0] + off * dir[0], far.f[1] + off * dir[1]]};
            }
            return;
          }
        }
        for (let e = 0, ne = K.sideCount(p); e < ne; e++) {
          const sa = K.sideA(p, e), sb = K.sideB(p, e);
          if (best.d < Infinity) {
            const gx = Math.max(0, Math.min(a[0], b[0]) - Math.max(sa[0], sb[0]), Math.min(sa[0], sb[0]) - Math.max(a[0], b[0]));
            const gy = Math.max(0, Math.min(a[1], b[1]) - Math.max(sa[1], sb[1]), Math.min(sa[1], sb[1]) - Math.max(a[1], b[1]));
            if (Math.hypot(gx, gy) - p.radius > best.d + 1e-9) continue;
          }
          // (Past a gap found, the closest pair is sought below it, with room for rounding: a pair no nearer
          // gives the bound back, and the gap is compared as before.)
          if (best.d < Infinity) bound.d = best.d + p.radius + 1e-9;
          const c = best.d < Infinity ? G.WaffleGeometry.closestSegments(sa, sb, a, b, bound) : G.WaffleGeometry.closestSegments(sa, sb, a, b);
          if (c === bound) continue;
          const d = Math.max(0, c.d - p.radius);
          if (d < best.d) best = {d, at: [(c.pa[0] + c.pb[0]) / 2, (c.pa[1] + c.pb[1]) / 2]};
        }
      });
      void reach;
      if (!best.d) return best;
    }
    return best;
  }

  // What a pour clears (rules.js extract): copper of every net, and the drills it clears as holes (an
  // unplated hole, or one with no land to carry it), each after its object's copper, in board order.
  // A hole has the spans of its pad's lands (LANDS: extract keeps only lands wider than the drill; a via
  // cleared as a hole has none), whose own finding covers it.
  const LANDS = new WeakMap();
  function ordered(copper, all) {
    if (!all.length) return copper;
    const out = [], holes = all.filter(h => !(h.ring > 0)), lands = new Map();
    for (const h of holes) { const l = []; LANDS.set(h, l); lands.set(h.obj, l); }
    for (const f of copper) if (f.kind === "pad") lands.get(f.obj)?.push(f.span);
    let k = 0;
    for (const f of copper) { while (k < holes.length && holes[k].obj < f.obj) out.push(holes[k++]); out.push(f); }
    while (k < holes.length) out.push(holes[k++]);
    return out;
  }
  function cleared(K, doc, defs, items) {
    const g = K.extract(doc, defs, {planeHoles: true, copperOnly: true, ...(items && {items})});
    return ordered(g.copper, g.holes);
  }
  // One item's, from a thread's feature table (WaffleRules.kit.featureTable), its copper text left out (a pour
  // clears no text here); kept as long as the table's entry.
  const CLEARED = new WeakMap();
  function clearedOf(doc, defs, item, features, project) {
    const e = features.of(doc, defs, item, project);
    let list = CLEARED.get(e);
    if (!list) CLEARED.set(e, list = ordered(e.copper.some(f => f.kind === "text") ? e.copper.filter(f => f.kind !== "text") : e.copper, e.holes));
    return list;
  }

  // ---------------------------------------------------------------- the check
  // One feature against one poured region: null when the pair is not checked, false when it keeps
  // the rule, else the violation (steps() and the online session share it).
  // One region against one copper object: null when no rule applies (or it is out of reach), false when
  // it keeps its clearance, else the violation. A hole clearance violation (what "Hole clearance") is
  // kept apart from the object's land (pairKey). polygons: the board's polygons by id.
  function pair(K, C, ties, planeIds, reach, region, idx, pour, rings, grid, f, polygons) {
    const b = region.bounds, hole = f.ck === "hole";
    if (f.net === region.net && !(hole && f.plated === false) || idx < f.span[0] || idx > f.span[1] || ties && ties.skip(pour, f)) return null;
    // (a hole of another net with a land on this layer: the land's finding covers it)
    if (hole && f.net !== region.net && LANDS.get(f).some(s => s[0] <= idx && idx <= s[1])) return null;
    if (f.box[0] > b[2] + reach || f.box[2] < b[0] - reach || f.box[1] > b[3] + reach || f.box[3] < b[1] - reach) return null;
    const r = C.clearanceRule(pour, f); if (!r) return null;
    // A drilled object passing through an internal plane has no land there: the plane keeps its own
    // clearance (Altium's Plane Clearance, imported as the polygon's clearance) from the barrel, as the
    // pour engine cuts it. The Clearance rule's polygon cells govern positive pours, not planes.
    const plane = planeIds.has(region.polygon) && f.planeHole ? polygons.get(region.polygon) : null;
    const need = plane && Number.isFinite(plane.clearance) && plane.clearance >= 0 ? plane.clearance : K.clearanceGap(r, "poly", f.ck);
    const report = (g, need, what, hole) => g.d + K.EPS >= need ? false : {type: TYPE, typeTitle: TITLE, ruleId: r.id, ruleName: r.name, id: region.polygon ?? null, otherId: f.id,
      title: "Poured copper " + (pour.polygon || region.net) + " (" + region.layer + ") ↔ " + f.label + (hole ? " hole" : ""), what, actual: g.d, required: need, limit: "min", at: g.at, otherAt: f.at || g.at, net: region.net};
    const v = report(gapTo(plane ? f.planeHole : f, rings, grid, need), need, plane ? "Plane clearance" : hole ? "Hole clearance" : "Pour clearance", hole);
    if (v || hole) return v;
    // The barrel of a drilled object keeps the rule's hole cell (Poly-Hole) from the pour as well,
    // wherever that reaches past its land (as the pour engine cuts it), where the rule authors
    // one (rules.js clearanceLimit: no Hole cell, no hole clearance).
    const holeNeed = !plane && f.planeHole ? K.clearanceLimit(r, "poly", "hole") ?? 0 : 0;
    return holeNeed > need + K.EPS ? report(gapTo(f.planeHole, rings, grid, holeNeed), holeNeed, "Hole clearance", true) : false;
  }
  const pairKey = (polygon, obj, v) => polygon + "|" + obj + (v.what === "Hole clearance" ? "|hole" : "");
  function* steps(doc, defs, rules, o = {}) {
    const t0 = Date.now(), K = R()?.kit, out = [], cap = o.limit ?? 2000;
    if (!K || !P()?.contours || doc?.kind !== "pcb") return {violations: out, checked: 0, ms: 0};
    const regions = (o.regions || doc.pcbDrawing?.pours || []).filter(r => r && r.net && r.count && (!o.polygons || o.polygons.has(r.polygon)));
    const polygons = new Map();
    for (const item of doc.items) if (item.kind === "polygon" && (regions.length || item.clearance > 0)) polygons.set(item.id, item);
    if (!regions.length && !polygons.size) return {violations: out, checked: 0, ms: 0};
    if (globalThis.WafflePolygonPour?.queryPending(doc,{project:o.project,rules:o.compiled?.set ?? rules}))
      return {violations:out,checked:0,ms:0,pending:true};
    const C = o.compiled ?? R().compiled(doc, {rules, defs, project:o.project, ...(o.journal && {store: o.journal})});
    const CR = C.byType.clearance || [];
    if (!CR.length) return {violations: out, checked: 0, ms: 0};
    // Batch DRC shares the owning rule's cap with the rest of its findings.
    // Standalone verification retains its own result window.
    const onViolation = o.onViolation, emit = onViolation || (v => out.push(v));
    const pourOf = region => K.copperSubject(polygons.get(region.polygon) || {...region, kind: "polygon"}, null, "polygon");
    // A polygon's own clearance below the rule: its fill keeps less than the rule asks everywhere it is tight.
    for (const p of polygons.values()) {
      // An internal plane's clearance is the source's Plane Clearance, not a Clearance rule value (below).
      if (!(Number.isFinite(p.clearance) && p.clearance > 0) || !p.net || p.cutout || p.keepout || p.powerPlane || (o.polygons && !o.polygons.has(p.id))) continue;
      const idx = K.copperIndex(p.layer); if (idx == null) continue;
      const self = K.copperSubject(p, null, "polygon");
      const other = {net: "\u0000other", span: [idx, idx], kind: "track", ck: "track", layer: p.layer};
      const r = C.clearanceRule(self, other); if (!r) continue;
      const need = K.clearanceGap(r, "poly", "track");
      if (p.clearance + K.EPS < need) emit({type: TYPE, typeTitle: TITLE, ruleId: r.id, ruleName: r.name, id: p.id, what: "Polygon clearance",
        title: "Polygon " + (p.name || p.net) + " (" + p.layer + ") clearance " + p.clearance + " mm is below the rule", actual: p.clearance, required: need, limit: "min", at: p.points?.[0] || null});
    }
    if (!regions.length) return {violations: out, checked: 0, ms: Date.now() - t0};
    const planeIds = new Set();
    let planeReach = 0;
    for (const p of polygons.values()) if (p.powerPlane) {
      planeIds.add(p.id);
      if (Number.isFinite(p.clearance)) planeReach = Math.max(planeReach, p.clearance);
    }
    // Internal planes can require a positive barrel clearance even when the rule is zero.
    // Measured scopes, invalid gaps and nonstandard bounds also need the ordinary path.
    const zero = !planeReach && !K.needsClearancePairs(CR) &&
      regions.every(r => Array.isArray(r.bounds) && r.bounds.length === 4 && r.bounds.every(Number.isFinite));
    const reach = zero ? 0 : Math.max(planeReach, ...CR.map(K.clearanceMax));
    const F = zero ? [] : cleared(K, doc, defs);
    // Features by box in a coarse grid, so each region visits its neighbourhood only.
    const cell = Math.max(1, reach * 4), fgrid = new Map(), fk = (x, y) => x * 73856093 ^ y * 19349663;
    F.forEach((f, n) => { for (let x = Math.floor(f.box[0] / cell); x <= Math.floor(f.box[2] / cell); x++) for (let y = Math.floor(f.box[1] / cell); y <= Math.floor(f.box[3] / cell); y++) { const k = fk(x, y); let l = fgrid.get(k); if (!l) fgrid.set(k, l = []); l.push(n); } });
    const ties = zero ? null : G.WaffleNetTies?.drcTies?.(doc, defs) || null, best = new Map();
    let checked = 0, work = 0;
    yield {part: true};
    for (const region of regions) {
      const idx = K.copperIndex(region.layer);
      if (idx == null) continue;
      let rings;
      try { rings = P().contours(region); } catch { continue; }
      if (!rings?.length) continue;
      // Still count the same readable copper regions and yield between them.
      if (zero) { checked++; yield {region}; continue; }
      const pour = pourOf(region), grid = edgeGrid(rings, Math.max(.5, reach * 2)), b = region.bounds, seen = new Set();
      yield {region, part: true};
      grid.prepare();
      yield {region, part: true};
      for (let x = Math.floor((b[0] - reach) / cell); x <= Math.floor((b[2] + reach) / cell); x++) for (let y = Math.floor((b[1] - reach) / cell); y <= Math.floor((b[3] + reach) / cell); y++) {
        for (const n of fgrid.get(fk(x, y)) || []) {
          if (seen.has(n)) continue; seen.add(n);
          const f = F[n], v = pair(K, C, ties, planeIds, reach, region, idx, pour, rings, grid, f, polygons);
          if (v === null) continue;
          if (++work % 64 === 0) yield {region, part: true};   // a large region takes many slices
          if (!v) continue;
          const key = pairKey(region.polygon, f.obj, v), prev = best.get(key);
          if (!prev || v.actual < prev.actual) best.set(key, v);
        }
      }
      checked++;
      yield {region};
    }
    for (const v of best.values()) {
      if (!onViolation && out.length >= cap) break;
      emit(v);
    }
    return {violations: out, checked, ms: Date.now() - t0};
  }
  function verify(doc, defs, rules, o = {}) { const it = steps(doc, defs, rules, o); let r = it.next(); while (!r.done) r = it.next(); return r.value; }

  // ---------------------------------------------------------------- online: one session per board
  // session().steps(doc, defs, rules, {project, journal, key, seq}) gives what steps() gives, the same
  // violations in the same order, re-checking only what an edit can have changed:
  //   journal  the journal of the board (the undo store, or a worker's mirror). The session reads the
  //            change summary (edit-summary.js) of the edits since its last completed run from it:
  //            the items changed, and the items a Clearance rule may now treat differently;
  //   changes  for a caller that reads its journal itself: the items changed since the last completed
  //            run ({ids, items}), or null when unknown. Nothing then says how a rule scope's answer
  //            moved, so with a scoped Clearance rule every run is a full one;
  //   key      the board's other inputs (its floor, outer, project, parameters and library versions);
  //   seq      the journal position of the run (since() gives it back);
  //   board    the board's objects at that position (drc-online.js boardObjects), of which the objects near changed
  //            copper are asked. Without it the session keeps its own.
  // A run re-checks the copper objects of the changed items, of the items the scope table names
  // (rules.js membership), the objects within the rule's reach of copper that changed
  // (WafflePCBPours.copperChange) and every finding of a polygon whose regions were replaced,
  // against the regions near them (localGrid). Anything else or anything unknown (a first run,
  // other inputs, rules, polygons, a scope answer of all) is a full run.
  // The session is updated only when a run completes, so an abandoned run changes nothing; a run
  // reads the board as it was when it started.
  // Objects are keyed by item and rank among the item's copper objects (steps(): the object index),
  // and findings are ordered as steps() orders them: by their first violating region, then the first
  // grid cell of that region's scan holding the object, then the object's place on the board.
  function session() {
    let st = null;
    const fk = (x, y) => x * 73856093 ^ y * 19349663;
    const cellsOf = (box, cell) => [Math.floor(box[0] / cell), Math.floor(box[1] / cell), Math.floor(box[2] / cell), Math.floor(box[3] / cell)];
    // Copper object records by item (an item's copper objects are consecutive); null when an id repeats (keys
    // would collide). A record holds what places it: its net (null: an unplated hole, checked against every
    // net), its layers and its box, and the feature while its run is a full one, which measures nearly all of
    // them. Otherwise, with a feature table, the record holds the item's row and the feature is asked for when it
    // is measured (featureOf); without one, the feature. A run makes the records it reads, and the session keeps
    // those of its findings.
    function records(K, doc, defs, items, features, project) {
      const byItem = new Map();
      const add = (id, F, row) => {
        if (byItem.has(id)) return false;
        let obj = null, rank = -1;
        byItem.set(id, F.map((f, seq) => {
          if (f.obj !== obj) { obj = f.obj; rank++; }
          return {id, ref: id + "#" + rank, seq, row, f: row && items ? null : f, net: f.ck === "hole" && f.plated === false ? null : f.net, span: f.span, box: f.box};
        }));
        return true;
      };
      if (features) {
        for (const item of items || doc.items) { const F = clearedOf(doc, defs, item, features, project); if (F.length && !add(item.id, F, item)) return null; }
        return byItem;
      }
      const F = cleared(K, doc, defs, items);
      for (let from = 0, to = 0; from < F.length; from = to) {
        while (to < F.length && F[to].id === F[from].id) to++;
        if (!add(F[from].id, F.slice(from, to), null)) return null;
      }
      return byItem;
    }
    // Whether a box of the board's objects holds an object's copper; one it does not hold is asked of every query.
    const holds = (b, recs) => !!b && recs.every(({box}) => b[0] - 1e-6 <= box[0] && b[1] - 1e-6 <= box[1] && b[2] + 1e-6 >= box[2] && b[3] + 1e-6 >= box[3]);
    const around = recs => recs.reduce((b, {box}) => [Math.min(b[0], box[0]), Math.min(b[1], box[1]), Math.max(b[2], box[2]), Math.max(b[3], box[3])], [Infinity, Infinity, -Infinity, -Infinity]);
    // Only Clearance rules, including the rules their predicates depend on, can change a pour finding.
    const SCOPES = ["clearance"];
    function byPolygon(list) {
      const m = new Map();
      for (const r of list) { let l = m.get(r.polygon); if (!l) m.set(r.polygon, l = []); l.push(r); }
      return m;
    }
    function* run(doc, defs, rules, o = {}) {
      const t0 = Date.now(), K = R()?.kit, out = [], cap = o.limit ?? 2000;
      const done = (checked, mode) => ({violations: out, checked, ms: Date.now() - t0, mode});
      if (!K || !P()?.contours || doc?.kind !== "pcb") { st = null; return done(0, "full"); }
      // The edits since the last completed run, and a summary at this position: the rules compiled
      // for it are shared with the thread's other consumers, and the scope table is stepped to it.
      const E = G.WaffleEditSummary, env = o.journal && E ? {store: o.journal, defs, project: o.project} : null;
      const S = env && st?.cursor ? E.of(doc, st.cursor, env) : null;
      // What the summary says the last run's readings of the board still hold for: its poured regions
      // (the journal counts their replacements; a refill gives the board a new list), its polygons
      // and its net ties (no polygon, no part edited) and its rules (the same rule set, nothing outside
      // the objects changed). Without a summary each is read again.
      const kinds = new Set();
      if (S) for (const x of S.objects.values()) { if (x.was) kinds.add(x.was.kind); if (x.now) kinds.add(x.now.kind); }
      const held = !!S?.outside && !!st?.read && st.doc === doc && st.defs === defs;
      const source = doc.pcbDrawing?.pours || [];
      const keepPours = held && !S.outside.pours && st.read.source === source && st.read.n === source.length;
      const all = keepPours ? st.pours : source.slice(), regions = keepPours ? st.read.regions : all.filter(r => r && r.net && r.count);
      const keepPolygons = held && !kinds.has("polygon");
      const board = keepPolygons ? st.read.polygons : [];
      if (!keepPolygons) for (const item of doc.items) if (item.kind === "polygon") board.push(item);
      const polygons = new Map();
      for (const item of board) if (regions.length || item.clearance > 0) polygons.set(item.id, item);
      if (!regions.length && !polygons.size) { st = null; return done(0, "full"); }
      if (globalThis.WafflePolygonPour?.queryPending(doc, {project: o.project, rules})) return {violations: out, checked: 0, ms: 0, pending: true};
      const cursor = env ? S?.cursor ?? E.cursor(doc, env) : null, here = S ?? (cursor && E.of(doc, cursor, env));
      const C = here?.compiled({rules}) ?? R().compiled(doc, {rules, defs, project: o.project, ...(o.journal && {store: o.journal})});
      const CR = C.byType.clearance || [];
      if (!CR.length) { st = null; return done(0, "full"); }
      const pourOf = region => K.copperSubject(polygons.get(region.polygon) || {...region, kind: "polygon"}, null, "polygon");
      // A polygon's own clearance below the rule (as steps()).
      for (const p of polygons.values()) {
        if (!(Number.isFinite(p.clearance) && p.clearance > 0) || !p.net || p.cutout || p.keepout || p.powerPlane) continue;
        const idx = K.copperIndex(p.layer); if (idx == null) continue;
        const self = K.copperSubject(p, null, "polygon");
        const other = {net: "\u0000other", span: [idx, idx], kind: "track", ck: "track", layer: p.layer};
        const r = C.clearanceRule(self, other); if (!r) continue;
        const need = K.clearanceGap(r, "poly", "track");
        if (p.clearance + K.EPS < need) out.push({type: TYPE, typeTitle: TITLE, ruleId: r.id, ruleName: r.name, id: p.id, what: "Polygon clearance",
          title: "Polygon " + (p.name || p.net) + " (" + p.layer + ") clearance " + p.clearance + " mm is below the rule", actual: p.clearance, required: need, limit: "min", at: p.points?.[0] || null});
      }
      if (!regions.length) { st = null; return done(0, "full"); }
      // An internal plane's own clearance is part of the search distance (as steps()).
      const planeIds = new Set();
      let planeReach = 0;
      for (const p of polygons.values()) if (p.powerPlane) {
        planeIds.add(p.id);
        if (Number.isFinite(p.clearance)) planeReach = Math.max(planeReach, p.clearance);
      }
      const reach = Math.max(planeReach, ...CR.map(K.clearanceMax)), cell = Math.max(1, reach * 4), gcell = Math.max(.5, reach * 2);
      const keepTies = held && !kinds.has("part") && !S.outside.library;
      const ties = keepTies ? st.read.ties : G.WaffleNetTies?.drcTies?.(doc, defs) || null;
      const rulesSig = held && !S.outside.any && st.read.rules === rules ? st.rulesSig : JSON.stringify(rules);
      // (A polygon's copperBasis, the record of the copper a refill made, which Repour All writes, is no
      // input of the check: the regions it records are compared below.)
      const polySig = keepPolygons && st.read.polygons === board && !st.read.regions.length === !regions.length ? st.polySig :
        JSON.stringify([...polygons.values()], (k, v) => k === "copperBasis" ? undefined : v);
      const changes = env ? S && {ids: S.ids, items: S.items} : o.changes, ids = changes?.ids;
      // The objects, beyond the changed ones, that a Clearance rule may now treat differently. The
      // table is asked on every run, so an answer covers the edits since the run before.
      const scoped = s => !!s && K.allScope(s) !== true;
      const scope = here ? here.scope(SCOPES, {rules}) : {all: CR.some(r => scoped(r.scope) || scoped(r.scope2)), why: "no journal"};
      const named = S && !scope.all ? S.touched(SCOPES, {rules}) : [];
      // A pour is asked about as its polygon: one a scope let in or out has every pair to check again.
      const narrow = !scope.all && !named.some(id => polygons.has(id));
      // The definitions are compared by the library version in o.key (the editor builds a new index
      // whenever the journal's outer count moves, with the same definitions).
      const same = !!st && st.doc === doc && o.key != null && st.key === o.key && st.rulesSig === rulesSig &&
        st.polySig === polySig && st.reach === reach && st.planes === planeIds.size > 0 && ids instanceof Set && !st.cold && !o.board === !!st.own && narrow;
      const copper = same ? all === st.pours ? {changes: [], same: true} : P().copperChange?.(st.pours, all) : null;
      // Why this run is a full one (reported with its result).
      const why = copper ? null : !st ? "first run" : st.cold ? "the run that builds the index" : st.doc !== doc ? "another board" :
        o.key == null || st.key !== o.key ? "board dependencies changed" : st.rulesSig !== rulesSig ? "rules changed" : st.polySig !== polySig ? "polygons changed" :
        st.reach !== reach || st.planes !== planeIds.size > 0 ? "clearance reach changed" : !(ids instanceof Set) ? "change history unavailable" :
        scope.all ? "rule scopes: " + scope.why : !narrow ? "a rule scope names a pour" : !same ? "the board's objects from another reader" : "poured copper replaced";
      // Everything a run reads is taken when it starts (the regions, the extracted objects, the board
      // order), so its result is the board's at its journal position o.seq even when the board changes
      // while it runs (a refill landing during the run): the next run continues from there. The board
      // order is the online engine's at this position (o.board, which the session does not keep), else the
      // last run's, brought to this position by the summary (the journal says whether the other objects
      // kept their places), else read from the board.
      const D = G.WaffleDRCOnline;
      let order = o.board?.order || null;
      if (!order && same && S && st.own) { order = st.own.order; order.follow(S.objects, o.journal.orderedItemChanges?.(doc, st.cursor.seq, id => order.has(id)) ?? null); }
      else order ??= D.boardOrder(doc);
      const index = order.ranks(), itemIndex = id => index.get(id) ?? -1;
      const scanOrder = (a, b) => a.cx - b.cx || a.cy - b.cy || (a.rec.id === b.rec.id ? 0 : itemIndex(a.rec.id) - itemIndex(b.rec.id)) || a.rec.seq - b.rec.seq;
      // An object on several layers is measured against the regions of each: its feature is kept for this run.
      const through = new Map();
      const featureOf = rec => {
        let f = rec.f ?? through.get(rec);
        if (!f) { f = clearedOf(doc, defs, rec.row, o.features, o.project)[rec.seq]; if (rec.span[0] !== rec.span[1]) through.set(rec, f); }
        return f;
      };
      // One region against feature records in the region's scan order (steps(): cells by x then y,
      // then the board order), with the whole region's edge grid (full) or one around them.
      function* region(r, recs, full, found) {
        const idx = K.copperIndex(r.layer);
        if (idx == null) return false;
        const b = r.bounds, rx0 = Math.floor((b[0] - reach) / cell), ry0 = Math.floor((b[1] - reach) / cell);
        const near = recs.filter(({box}) => !(box[0] > b[2] + reach || box[2] < b[0] - reach || box[1] > b[3] + reach || box[3] < b[1] - reach));
        // An online re-check reads only the regions near what it re-checks.
        if (!full && !near.length) return false;
        let copper;
        try { copper = full ? P().contours(r) : G.WaffleGeometry.pouredCopper(P(), r); } catch { return false; }
        if (full && !copper?.length) return false;
        if (!near.length) return true;
        const pour = pourOf(r), {rings, grid} = full ? {rings: copper, grid: edgeGrid(copper, gcell)} :
          localGrid(copper, gcell, near.map(({box}) => [box[0] - reach, box[1] - reach, box[2] + reach, box[3] + reach]));
        if (full) { yield {region: r, part: true}; grid.prepare(); yield {region: r, part: true}; }
        // (pair() measures no copper of the region's own net or of another layer: its feature is not asked for)
        const order = near.filter(rec => rec.net !== r.net && idx >= rec.span[0] && idx <= rec.span[1]).map(rec => { const c = cellsOf(rec.box, cell); return {rec, cx: Math.max(c[0], rx0), cy: Math.max(c[1], ry0)}; }).sort(scanOrder);
        let work = 0;
        for (const e of order) {
          const v = pair(K, C, ties, planeIds, reach, r, idx, pour, rings, grid, featureOf(e.rec), polygons);
          if (v === null) continue;
          if (++work % 64 === 0) yield {region: r, part: true};
          if (v) found(e, v);
        }
        return true;
      }
      const note = (entries, r) => (e, v) => {
        const key = pairKey(r.polygon, e.rec.ref, v), prev = entries.get(key);
        if (!prev) entries.set(key, {v, region: r, polygon: r.polygon, cx: e.cx, cy: e.cy, rec: e.rec});
        else if (v.actual < prev.v.actual) prev.v = v;
      };
      // positions: each region's place in the list, kept with the regions it was read from.
      let checked = 0, objects = 0, mode, next, positions = null, own = null;
      // (the first run keeps no index: the features it reads are its own)
      const byItem0 = copper ? null : records(K, doc, defs, null, st ? o.features : null, o.project);
      if (copper) {
        // ---- incremental: the changed items' objects, objects near changed copper, replaced polygons
        mode = "incremental";
        // refs: objects checked against every region (the changed items' and those a scope named); again:
        // objects checked against the regions of the polygons whose regions changed (those near changed
        // copper, and those holding a finding of such a polygon). Their findings of other polygons stand.
        const refs = new Set(), again = new Set(), made = new Map();
        const recordsOf = (id, item = order.get(id)) => {
          let list = made.get(id);
          if (!list) made.set(id, list = item && records(K, doc, defs, [item], o.features, o.project).get(id) || []);
          return list;
        };
        // (An unedited item a scope let in or out has the copper objects it had: they are checked again.)
        for (const id of ids) for (const rec of recordsOf(id, changes.items?.get(id) || null)) refs.add(rec.ref);
        for (const id of named) if (!ids.has(id)) for (const rec of recordsOf(id)) refs.add(rec.ref);
        const board = o.board || st.own;
        for (const {layer, boxes} of copper.changes) {
          const idx = K.copperIndex(layer);
          for (const box of boxes) {
            const q = [box[0] - reach, box[1] - reach, box[2] + reach, box[3] + reach];
            const hit = rec => (idx == null || idx >= rec.span[0] && idx <= rec.span[1]) &&
              !(rec.box[0] > q[2] || rec.box[2] < q[0] || rec.box[1] > q[3] || rec.box[3] < q[1]);
            for (const id of [...board.near([q[0] - 2e-6, q[1] - 2e-6, q[2] + 2e-6, q[3] + 2e-6]), ...st.loose]) {
              if (ids.has(id)) continue;
              // (a track on another layer has no copper here: its records are not made)
              const item = order.get(id), on = item?.kind === "track" ? K.copperIndex(item.layer) : null;
              if (on == null || idx == null || on === idx) for (const rec of recordsOf(id)) if (hit(rec)) again.add(rec.ref);
            }
          }
        }
        // Findings of a polygon whose regions changed in any way are re-checked (a tie between two
        // of its edges or regions is decided by their order).
        const before = all === st.pours ? new Map() : byPolygon(st.pours), after = all === st.pours ? new Map() : byPolygon(all), replaced = new Set();
        for (const key of new Set([...before.keys(), ...after.keys()])) {
          const a = before.get(key) || [], b = after.get(key) || [];
          if (a.length !== b.length || a.some((r, k) => r !== b[k])) replaced.add(key);
        }
        for (const e of st.entries.values()) if (replaced.has(e.polygon) && !ids.has(e.rec.id)) again.add(e.rec.ref);
        // (Changed copper is a polygon's whose regions changed; were it ever another's, its objects are
        // checked against every region.)
        if (!replaced.size && again.size) { for (const ref of again) refs.add(ref); again.clear(); }
        for (const ref of refs) again.delete(ref);
        const recsOf = set => [...new Set([...set].map(ref => ref.slice(0, ref.lastIndexOf("#"))))].flatMap(id => recordsOf(id).filter(rec => set.has(rec.ref)));
        const recs = recsOf(refs), both = again.size ? recs.concat(recsOf(again)) : recs;
        objects = both.length;
        const fresh = new Map();
        yield {part: true};
        if (both.length) for (const r of regions) {
          const list = replaced.has(r.polygon) ? both : recs;
          if (list.length && (yield* region(r, list, false, note(fresh, r)))) checked++;
        }
        // Commit (no yield from here on): the edited objects' boxes, findings in steps() order.
        const {loose} = st;
        if (!o.board) own = st.own;
        for (const id of ids) {
          const list = made.get(id);
          own?.set(id, list.length ? around(list) : undefined);
          if (list.length && !holds(board.box(id), list)) loose.add(id); else loose.delete(id);
        }
        const position = keepPours && st.read.position ? st.read.position : new Map(regions.map((r, k) => [r, k])), entries = [];
        positions = position;
        for (const [key, e] of st.entries) if (!ids.has(e.rec.id) && !refs.has(e.rec.ref) && !(again.has(e.rec.ref) && replaced.has(e.polygon)) && position.has(e.region)) entries.push([key, e]);
        entries.push(...fresh);
        entries.sort(([, a], [, b]) => position.get(a.region) - position.get(b.region) || scanOrder(a, b));
        next = {loose, entries: new Map(entries)};
      } else if (byItem0) {
        // ---- full: steps()'s scan, keyed by item, recorded for the next run
        mode = "full";
        const recs = [...byItem0.values()].flat(), entries = new Map(), spatial = G.WaffleSpatial?.create(recs, rec => rec.box, cell);
        objects = recs.length;
        yield {part: true};
        for (const r of regions) {
          const b = r.bounds;
          if (yield* region(r, spatial?.query([b[0] - reach, b[1] - reach, b[2] + reach, b[3] + reach]) ?? recs, true, note(entries, r))) checked++;
          yield {region: r};
        }
        for (const list of byItem0.values()) for (const rec of list) if (rec.row) rec.f = null;
        const loose = new Set(), boxes = new Map();
        if (st) for (const [id, list] of byItem0) { if (!o.board) boxes.set(id, around(list)); else if (!holds(o.board.box(id), list)) loose.add(id); }
        if (st && !o.board) own = D.boardObjects(order, boxes);
        next = {loose, entries};
      } else {
        // Item ids repeat: the plain check, no session.
        st = null;
        const r = yield* steps(doc, defs, rules, {project: o.project, limit: cap, compiled: C});
        return {...r, mode: "full"};
      }
      for (const e of next.entries.values()) { if (out.length >= cap) break; out.push(e.v); }
      // The first completed run of a session keeps its journal position and nothing else: a board that
      // is opened and only looked at holds no earlier copper. The next run is then a full one that keeps its
      // findings, so every later edit is re-checked incrementally.
      const read = {source, n: source.length, regions, polygons: board, ties, rules, position: positions};
      st = st ? {doc, defs, key: o.key, seq: o.seq ?? null, cursor, rulesSig, polySig, reach, planes: planeIds.size > 0, pours: all, own, read, ...next} :
        {cold: true, seq: o.seq ?? null, cursor};
      return {...done(checked, mode), objects, ...(why && mode === "full" && {why})};
    }
    return {steps: run, reset() { st = null; }, since: () => st?.seq ?? null,
      size: () => st && !st.cold ? {items: st.own?.size() ?? 0, findings: st.entries.size} : null};
  }

  return Object.freeze({TYPE, TITLE, verify, steps, session, gapTo, inside, edgeGrid, bands: bandsOf});
})();
