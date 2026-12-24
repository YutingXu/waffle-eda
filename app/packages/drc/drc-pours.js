"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// The rule check of poured copper: every region of the board's copper (a pour's, or an imported one with no pour)
// against all other copper, other regions, keep-outs and the board's edge. The rules engine (rules.js drc) checks
// everything else and leaves these rule types to this check for poured copper (rules.js pourChecks). The regions are
// those WaffleCopper gives: a pour that is deleted, shelved or a cutout has none. A pour that needs a fill is checked
// by the copper it has.
//
//   WaffleDRCPours.verify(doc, defs, rules, {project, regions?, types?, limit}) → {violations, checked, ms}
//   WaffleDRCPours.steps(...)   the same as a generator for idle slices (a yield after setup, after each
//                               region's edge index and every 64 features; no step is long on a 25k board)
//   WaffleDRCPours.session()    online: steps() re-checking only what changed since its last run (below);
//                               its result adds {mode, objects, why}: "full" or "incremental", the copper
//                               objects it checked, and why a full run was one
// Violations have DRC's shape and poured: true, the copper's layer and the nets of both sides (subject.nets). id is the
// pour's; copper without one is named by copper (whose()), which stays as it is over refills and saving, so that a
// waiver finds it again (regions: true: a finding between two regions, one of them without a pour). By rule type:
//   - Clearance ("pourClearance"): copper of another net closer to a region than the rule asks, or in it, another region
//     included; a polygon whose own clearance is below the rule (the pour engine keeps the polygon's own, so its fill is
//     then wrong wherever it is tight); a drilled object's barrel closer than the rule's hole cell (Poly-Hole), where one
//     is authored; a drill the pour clears as a hole (unplated, or with no land) closer than the rule's Poly-Hole gap,
//     from poured copper of any net but a plated hole's own. An internal plane (powerPlane) holds a drilled object of
//     another net to its own clearance (the source's Plane Clearance) from the barrel, and the copper filled before it
//     to the same, not to the rule;
//   - Clearance ("clearance"): poured copper in a keep-out for copper on its layer;
//   - Short-Circuit ("short"): copper of another net touching a region, and copper of no net, poured or not, that joins nets
//     through a region (what the board's objects join without one is connectivity's to report);
//   - Board Outline Clearance ("boardOutlineClearance"): a region nearer to the outline or a board cutout than the rule
//     asks, or off the board. An internal plane that has an edge distance of its own is held to that.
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
  // Which of two places is reported (rules.js rank): the nearer, and of equally near ones never the first one found,
  // which would depend on the grid.
  const FAR = Object.freeze({d: Infinity, at: null, first: 0, second: 0});
  const nearer = (best, d, at) => { const place = {d, at, first: 0, second: 0}; return R().kit.rank(place, best) < 0 ? place : best; };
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
    let best = FAR;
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
            if (d <= best.d) {
              const dir = far.d > 1e-9 ? [(far.pt[0] - far.f[0]) / far.d, (far.pt[1] - far.f[1]) / far.d] : boreNormal(p);
              const off = (p.bore + far.d) / 2;
              best = nearer(best, d, [far.f[0] + off * dir[0], far.f[1] + off * dir[1]]);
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
          if (d <= best.d) best = nearer(best, d, [(c.pa[0] + c.pb[0]) / 2, (c.pa[1] + c.pb[1]) / 2]);
        }
      });
      void reach;
      if (!best.d) return best;
    }
    return best;
  }

  // The gap between two poured regions, as {d, at} (at: null where they are need apart or more): one with its rings and
  // edge grid, the other's copper read within area (boxes). Two whose edges do not meet overlap only where one holds the other.
  function pouredGap(rings, grid, region, need, area) {
    const {pouredCopper, closestSegments} = G.WaffleGeometry, copper = pouredCopper(P(), region), first = copper.first, x = rings[0][0], y = rings[0][1];
    if (grid.inside(first[0], first[1])) return {d: 0, at: [first[0], first[1]]};
    if (inside(x, y, copper.where((x0, y0, x1, y1) => y0 <= y && y1 > y && x1 >= x))) return {d: 0, at: [x, y]};
    const meets = (x0, y0, x1, y1) => area.some(b => x0 <= b[2] && x1 >= b[0] && y0 <= b[3] && y1 >= b[1]);
    let best = {...FAR, d: need};
    for (const ring of copper.where(meets)) for (let i = 0, n = ring.length >> 1; i < n; i++) {
      const j = (i + 1) % n, a = [ring[2 * i], ring[2 * i + 1]], b = [ring[2 * j], ring[2 * j + 1]];
      const x0 = Math.min(a[0], b[0]), y0 = Math.min(a[1], b[1]), x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
      if (!meets(x0, y0, x1, y1)) continue;
      grid.query([x0 - best.d, y0 - best.d, x1 + best.d, y1 + best.d], (r, k) => {
        const e = rings[r], l = (k + 1) % (e.length >> 1), cx = e[2 * k], cy = e[2 * k + 1], dx = e[2 * l], dy = e[2 * l + 1], far = best.d;
        if (Math.min(cx, dx) - x1 > far || x0 - Math.max(cx, dx) > far || Math.min(cy, dy) - y1 > far || y0 - Math.max(cy, dy) > far) return;
        const bound = {d: far + 1e-9}, c = closestSegments(a, b, [cx, cy], [dx, dy], bound);
        if (c !== bound && c.d <= far) best = nearer(best, c.d, [(c.pa[0] + c.pb[0]) / 2, (c.pa[1] + c.pb[1]) / 2]);
      });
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
  // Copper this near touches, as connectivity has it (connectivity.js EPS).
  const CONTACT = 1e-6;
  const named = net => net || "(no net)", EDGE = "\u0000edge", LAST = Number.MAX_SAFE_INTEGER, NONE = Object.freeze([]);
  // Whose copper a region is: its polygon's or, without one, its own, named by what a refill and a saved file
  // leave as they are (its layer, net and ring count, and the hash of its outline's stored numbers).
  const whose = r => {
    if (r.polygon != null) return r.polygon;
    const {h1, h2} = P().table(r);
    return "copper:" + [r.layer, r.net || "", r.count, h1[0].toString(36) + "." + h2[0].toString(36)].join("|");
  };
  // Whether a region's stored copper can be read (copper held as runs always can). One that cannot is not checked.
  const READABLE = new WeakMap();
  function readable(r) {
    let ok = !!P().copperOf(r) || READABLE.get(r);
    if (ok === undefined) { try { ok = P().contours(r).length > 0; } catch { ok = false; } READABLE.set(r, ok); }
    return ok;
  }
  const pouredOf = list => list.filter(r => !!r?.count);
  // Which of the rule types checked here (rules.js pourChecks; types: a caller's fewer) a rule of the board is of.
  const judged = (C, types = R().pourChecks(null)) => Object.fromEntries(types.map(t => [t, !!C.byType[t]?.length]));
  // The bounds of records.
  const around = recs => recs.reduce((b, {box}) => [Math.min(b[0], box[0]), Math.min(b[1], box[1]), Math.max(b[2], box[2]), Math.max(b[3], box[3])], [Infinity, Infinity, -Infinity, -Infinity]);
  // The item of an object's ref (records()).
  const itemOf = ref => ref.slice(0, ref.lastIndexOf("#"));
  const polygonsOf = doc => new Map(doc.items.filter(i => i.kind === "polygon").map(i => [i.id, i]));
  // The objects of items (default: the board's) that poured copper is measured against, by item: {id, ref, seq, f, net,
  // span, box, unplated?}, a record for each copper feature and hole, and for each keep-out (f.keepout). net is null
  // where every net's copper counts. A record holds what places it, and the feature until its run ends. ref names an object by its
  // item and its rank among the item's. Where items share an id (repeats), each has a key of its own.
  function records(K, doc, defs, on, items, features, project) {
    const byItem = new Map();
    byItem.repeats = false;
    const add = (id, F) => {
      let key = id, obj = null, rank = -1;
      while (byItem.has(key)) { key += "\u0000"; byItem.repeats = true; }
      byItem.set(key, F.map((f, seq) => {
        if (f.obj !== obj) { obj = f.obj; rank++; }
        return {id, ref: key + "#" + rank, seq, f, net: f.ck === "hole" && f.plated === false ? null : f.net, span: f.span, box: f.box, ...(f.plated === false && {unplated: true})};
      }));
    };
    if (on.clearance || on.short) {
      if (features) for (const item of items || doc.items) { const F = clearedOf(doc, defs, item, features, project); if (F.length) add(item.id, F); }
      else {
        const F = cleared(K, doc, defs, items);
        for (let from = 0, to = 0; from < F.length; from = to) {
          while (to < F.length && F[to].id === F[from].id) to++;
          add(F[from].id, F.slice(from, to));
        }
      }
    }
    const D = G.WafflePCBDraw;
    if (on.clearance) (D?.boardKeepouts(items ? {...doc, items} : doc, defs) || []).forEach(keepout => {
      const id = keepout.k.id, list = byItem.get(id) || [];
      list.push({id, ref: id + "#k" + list.length, seq: list.length, f: {keepout, draw: D}, net: null, span: [0, 127], box: keepout.box});
      byItem.set(id, list);
    });
    return byItem;
  }
  // How a finding names a region: its polygon as the rules read it, a plane's polygon, the region's label, and the
  // fields of a finding about copper of these nets.
  function naming(K, polygons) {
    const pours = new Map();
    const pourOf = r => {
      let s = pours.get(r);
      if (!s) pours.set(r, s = K.copperSubject(polygons.get(r.polygon) || {...r, kind: "polygon"}, null, "polygon"));
      return s;
    };
    const planeOf = r => { const p = polygons.get(r.polygon); return p?.powerPlane ? p : null; };
    const label = (r, net = named(r.net)) => ["Poured copper", pourOf(r).polygon || net, "(" + r.layer + ")"].filter(Boolean).join(" ");
    const about = (r, nets = [r.net]) => ({poured: true, layer: r.layer, subject: {nets: [...new Set(nets)].filter(Boolean).sort()}, ...(r.polygon == null && {copper: whose(r)})});
    // The clearance two regions keep where it is not the rule's: an internal plane's own, if it is filled after the other.
    let turns = null;
    const turn = r => (turns ??= new Map(G.WafflePolygonPour?.pourOrder({items: [...polygons.values()]}).map((p, k) => [p.id, k]))).get(r.polygon) ?? -1;
    const planeGap = (a, b) => { const own = planeOf(turn(a) > turn(b) ? a : b)?.clearance; return Number.isFinite(own) && own >= 0 ? own : null; };
    return {pourOf, planeOf, planeGap, label, about};
  }
  // What a fact's finding is about: a pour (a region, of copper without one) and an object, a hole apart from its land.
  const keyOf = ({region: r, rec, v}) => (rec.other ? [whose(r), whose(rec.other)].sort().join("|") : whose(r) + "|" + (rec.edge ? EDGE : rec.ref)) + (v?.what === "Hole clearance" ? "|hole" : "");
  const tooNear = (K, r, rule, otherId, title, what, g, need, more) => g.d + K.EPS >= need ? null : {type: TYPE, typeTitle: TITLE, ruleId: rule.id, ruleName: rule.name, id: r.polygon ?? null, otherId,
    title, what, actual: g.d, required: need, limit: "min", at: g.at, otherAt: g.at, net: r.net, ...more};
  // A polygon's own clearance below the rule: its fill keeps less than the rule asks everywhere it is tight.
  function ownClearances(K, C, polygons) {
    const out = [];
    for (const p of polygons.values()) {
      // An internal plane's clearance is the source's Plane Clearance, not a Clearance rule value (against()).
      if (!(Number.isFinite(p.clearance) && p.clearance > 0) || p.cutout || p.shelved || p.keepout || p.powerPlane) continue;
      const idx = K.copperIndex(p.layer); if (idx == null) continue;
      const r = C.clearanceRule(K.copperSubject(p, null, "polygon"), {net: "\u0000other", span: [idx, idx], kind: "track", ck: "track", layer: p.layer}); if (!r) continue;
      const need = K.clearanceGap(r, "poly", "track");
      if (p.clearance + K.EPS < need) out.push({type: TYPE, typeTitle: TITLE, ruleId: r.id, ruleName: r.name, id: p.id, what: "Polygon clearance",
        title: "Polygon " + (p.name || named(p.net)) + " (" + p.layer + ") clearance " + p.clearance + " mm is below the rule", actual: p.clearance, required: need, limit: "min", at: p.points?.[0] || null,
        poured: true, layer: p.layer, subject: {nets: [p.net].filter(Boolean)}});
    }
    return out;
  }
  // The shorts of the contacts found (touches, in order): one per pour and object, and one per run of copper of no net
  // that joins two nets or more. runOf(e): the run of the object of no net in a contact, {nets: what it and the objects
  // of no net it touches meet (tracer())}; a run whose nets such objects join on their own is no finding here.
  // loose names the copper of a short that has no polygon.
  function shortsOf(touches, label, runOf) {
    const touching = new Map(), runs = new Map(), root = n => { while (runs.get(n).up) n = runs.get(n).up; return n; };
    // (the finding of a run says that it has no net)
    const poured = r => ({node: r, net: r.net, id: r.polygon ?? null, label: r.net ? label(r) : label(r, ""), loose: r.polygon == null ? [whose(r)] : NONE});
    for (const e of touches) {
      const {region: r, rec, touch: at} = e, key = keyOf(e);
      const ends = [poured(r), rec.other ? poured(rec.other) : {node: rec.net ? null : runOf(e), net: rec.net, id: rec.id, label: e.label, loose: NONE}];
      const open = ends.filter(x => !x.net);
      if (!open.length) { if (!touching.has(key)) touching.set(key, {ends, at, layer: r.layer}); continue; }
      for (const x of open) if (!runs.has(x.node)) {
        const nets = new Map(x.node.nets);
        runs.set(x.node, {thing: x, at, layer: r.layer, nets, joined: [[...nets.keys()]]});
      }
      const top = root(open[0].node), {nets, joined} = runs.get(top), join = (net, x) => { if (!nets.has(net)) nets.set(net, x); };
      if (!open[1]) { const x = ends.find(x => x.net); join(x.net, x); continue; }
      const from = root(open[1].node);
      if (from !== top) { const run = runs.get(from); for (const [net, x] of run.nets) join(net, x); joined.push(...run.joined); run.up = top; }
    }
    const short = (nets, [a, b], at, more) => ({nets: nets.sort(), fromId: a.id, toId: b.id, fromLabel: a.label, toLabel: b.label, at, ...more, loose: [...a.loose, ...b.loose]});
    const out = [...touching.values()].map(({ends, at, layer}) => short(ends.map(x => x.net), ends, at, {layer}));
    for (const {up, thing, at, layer, nets, joined} of runs.values()) if (!up && nets.size > 1) {
      const names = [...nets.keys()].sort(), known = new Set([names[0]]);
      for (let n = 0; n < known.size;) { n = known.size; for (const list of joined) if (list.some(x => known.has(x))) for (const x of list) known.add(x); }
      if (known.size < names.length) out.push(short(names, [thing, thing.id == null ? nets.get(names[0]) : thing], at, {layer, bridge: true}));
    }
    return out;
  }
  // The runs of no net that touch poured copper: such an object with every object of no net it touches, and so on. A
  // run's nets are those of the objects its own touch, each with the first of them. The lands of an unplated hole are
  // apart, each joining what is on its layer, as connectivity joins them. trace(touches, source, kept): touches,
  // contacts of regions with objects of no net; source, records: {of(ref), near(box)}; kept, what a trace before found
  // (links) that still holds. Gives {runOf: a contact's run, links: by object, {id, box, meets: what it touches}}.
  function tracer(K, doc, defs, ties) {
    const near = b => [b[0] - 2 * CONTACT, b[1] - 2 * CONTACT, b[2] + 2 * CONTACT, b[3] + 2 * CONTACT], within = (l, {span}) => l >= span[0] && l <= span[1];
    const isCopper = rec => !rec.edge && !rec.f.keepout && rec.f.ck !== "hole", nodeOf = (rec, idx) => rec.unplated ? rec.ref + "@" + idx : rec.ref;
    const nodeAt = ({region, rec}) => nodeOf(rec, K.copperIndex(region.layer));
    let layers = null;
    function meeting(ref, idx, source) {
      layers ??= (G.WaffleStackup?.copperLayers(doc, defs) || ["Top", "Bottom"]).map(K.copperIndex);
      const own = source.of(ref).filter(rec => isCopper(rec) && (!rec.unplated || within(idx, rec))), meets = new Map();
      for (const a of own) for (const b of source.near(near(a.box))) {
        if (b.ref === ref || !isCopper(b) || ties && ties.skip(a.f, b.f)) continue;
        const on = layers.filter(l => within(l, a) && within(l, b) && (!a.unplated || l === idx));
        if (!on.length || K.pieceGap(a.f, b.f, 2 * CONTACT).d > CONTACT) continue;
        for (const l of b.net || !b.unplated ? [on[0]] : on) meets.set(nodeOf(b, l), {node: nodeOf(b, l), ref: b.ref, idx: l, id: b.id, net: b.net, label: b.f.label});
      }
      return {id: own[0]?.id, box: near(around(own)), meets: [...meets.values()].sort((a, b) => a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : a.idx - b.idx)};
    }
    return function* (touches, source, kept = new Map()) {
      const runs = new Map(), links = new Map();
      let work = 0;
      for (const e of touches) if (!runs.has(nodeAt(e))) {
        const run = {nets: new Map()}, queue = [{node: nodeAt(e), ref: e.rec.ref, idx: K.copperIndex(e.region.layer)}];
        runs.set(queue[0].node, run);
        for (const {node, ref, idx} of queue) {
          const link = kept.get(node) || meeting(ref, idx, source);
          links.set(node, link);
          for (const m of link.meets) {
            if (m.net) { if (!run.nets.has(m.net)) run.nets.set(m.net, {id: m.id, label: m.label, loose: NONE}); }
            else if (!runs.has(m.node)) { runs.set(m.node, run); queue.push(m); }
          }
          if (++work % 64 === 0) yield {part: true};
        }
      }
      return {runOf: e => runs.get(nodeAt(e)), links};
    };
  }
  // What decides between regions and between facts (checker()), given each region's place in the board's list.
  function placing(K, places) {
    // Regions are compared once a pair, the larger by bounds (of two alike, the first by name: a refill may list them
    // the other way round) measured with its edge grid.
    const size = r => (r.bounds[2] - r.bounds[0]) * (r.bounds[3] - r.bounds[1]);
    const first = (a, b) => { const x = whose(a), y = whose(b); return x < y ? 1 : x > y ? -1 : places.get(b) - places.get(a); };
    // The place of a fact, for rank (rules.js); and the contacts among the facts, by place.
    const placeOf = ({region, rec, v, touch}) => ({d: v ? v.actual : 0, at: v ? v.at : touch, first: places.get(region), second: rec.other ? places.get(rec.other) : rec.seq});
    return {larger: (a, b) => size(a) - size(b) || first(a, b), placeOf,
      contacts: facts => facts.filter(e => e.touch).map(e => ({e, place: placeOf(e)})).sort((a, b) => K.rank(a.place, b.place)).map(({e}) => e)};
  }
  // One check of the board's poured copper, for a batch and the online session: what it reads once, region() and
  // outside() that measure, and findings() that turns what they found into violations. A fact found is {region, rec,
  // cx, cy} (rec: what the region was measured against; cx, cy: the cell of the region's scan that holds it) with
  // one of v (a violation) and touch (where the two touch).
  function checker(K, C, doc, defs, {regions, polygons, on, project, index}) {
    const rules = type => C.byType[type] || [];
    const edges = on.boardOutlineClearance ? K.boardEdges(doc) : null;
    // An internal plane's own clearance is part of the search distance.
    const own = [...polygons.values()].filter(p => p.powerPlane).flatMap(p => [on.clearance && p.clearance, edges && p.boardClearance]).filter(Number.isFinite);
    const reach = Math.max(2 * CONTACT, ...on.clearance ? rules("clearance").map(K.clearanceMax) : [], ...edges ? rules("boardOutlineClearance").map(r => r.gap) : [], ...own);
    const cell = Math.max(1, reach * 4), gcell = Math.max(.5, reach * 2), grown = (b, d = reach) => [b[0] - d, b[1] - d, b[2] + d, b[3] + d];
    const ties = G.WaffleNetTies?.drcTies?.(doc, defs) || null, places = new Map(regions.map((r, k) => [r, k]));
    const {pourOf, planeOf, planeGap, label, about} = naming(K, polygons);
    const edgeRecords = (edges?.features || []).map((f, k) => ({id: null, ref: EDGE + "#" + k, seq: k, f, edge: true, net: null, span: [0, 127], box: f.box}));
    const {larger, placeOf, contacts} = placing(K, places);
    let byBox = null;
    const near = box => (byBox ??= G.WaffleSpatial.create(regions, r => r.bounds, cell)).query(box);
    const partners = r => (on.clearance || on.short) && readable(r) ? near(grown(r.bounds)).filter(o => o !== r && K.copperIndex(o.layer) === K.copperIndex(r.layer) &&
      (o.polygon == null || o.polygon !== r.polygon) && ((o.net || "") !== (r.net || "") || on.short && !o.net) && readable(o)) : NONE;

    // A poured region against one object: found(fact) for a gap below the Clearance rule and for a contact with
    // copper of another net. A hole's violation (what "Hole clearance") is kept apart from its land's (keyOf()).
    function against(r, idx, rings, grid, rec, found) {
      const {f} = rec, b = r.bounds, net = r.net || "", hole = f.ck === "hole", pour = pourOf(r);
      if (idx < f.span[0] || idx > f.span[1] || ties && ties.skip(pour, f)) return false;
      // (a hole of another net with a land on this layer: the land's finding covers it)
      if (hole && f.net !== net && LANDS.get(f).some(s => s[0] <= idx && idx <= s[1])) return false;
      if (f.box[0] > b[2] + reach || f.box[2] < b[0] - reach || f.box[1] > b[3] + reach || f.box[3] < b[1] - reach) return false;
      const rule = on.clearance && rec.net !== net ? C.clearanceRule(pour, f) : null, touches = on.short && !hole;
      if (!rule && !touches) return false;
      // A drilled object passing through an internal plane has no land there: the plane keeps its own
      // clearance (Altium's Plane Clearance, imported as the polygon's clearance) from the barrel, as the
      // pour engine cuts it. The Clearance rule's polygon cells govern positive pours, not planes.
      const plane = f.planeHole ? planeOf(r) : null;
      const need = !rule ? 0 : plane && Number.isFinite(plane.clearance) && plane.clearance >= 0 ? plane.clearance : K.clearanceGap(rule, "poly", f.ck);
      const violation = (g, need, what) => tooNear(K, r, rule, f.id, label(r) + " ↔ " + f.label + (what === "Hole clearance" ? " hole" : ""), what, g, need,
        {otherAt: f.at || g.at, ...about(r, [r.net, f.net])});
      const g = gapTo(plane ? f.planeHole : f, rings, grid, touches ? Math.max(need, 2 * CONTACT) : need);
      const v = rule && violation(g, need, plane ? "Plane clearance" : hole ? "Hole clearance" : "Pour clearance");
      if (v) found({v});
      if (touches && g.d <= CONTACT) found({touch: g.at, label: f.label});
      if (v || hole || !rule) return true;
      // The barrel of a drilled object keeps the rule's hole cell (Poly-Hole) from the pour as well,
      // wherever that reaches past its land (as the pour engine cuts it), where the rule authors
      // one (rules.js clearanceLimit: no Hole cell, no hole clearance).
      const holeNeed = !plane && f.planeHole ? K.clearanceLimit(rule, "poly", "hole") ?? 0 : 0;
      const w = holeNeed > need + K.EPS && violation(gapTo(f.planeHole, rings, grid, holeNeed), holeNeed, "Hole clearance");
      if (w) found({v: w});
      return true;
    }
    // Poured copper in a keep-out (pcb-draw.js keepoutHit).
    function inKeepout(r, copper, rec, found) {
      const {keepout: x, draw: D} = rec.f, rule = rules("clearance")[0], hit = D.keepoutHit(x, copper);
      if (hit) found({v: {type: "clearance", ruleId: rule.id, ruleName: rule.name, ...D.keepoutRow(r.polygon ?? null, "Poured copper" + (r.net ? " " + r.net : ""), x, hit), limit: "min", ...about(r)}});
      return true;
    }
    // The board's edge: the gap its rule asks of poured copper; a plane with an edge clearance of its own keeps that.
    // A pour is filled right up to it, so an edge with arcs is near enough only beyond what its sides may be off by.
    const edgeRule = r => C.first("boardOutlineClearance", pourOf(r)), edgeNeed = (r, rule) => { const own = planeOf(r)?.boardClearance; return Number.isFinite(own) ? own : rule.gap; };
    const edgeFinding = (r, rule, title, g, need) => tooNear(K, r, rule, null, label(r) + title, "Board edge", g, need, {type: "boardOutlineClearance", typeTitle: R().types.boardOutlineClearance.title, ...about(r)});
    function nearEdge(r, rings, grid, rec, found) {
      const rule = edgeRule(r), need = rule ? edgeNeed(r, rule) : 0;
      if (!(need > 0)) return false;
      const g = gapTo(rec.f, rings, grid, need), v = g.d + edges.slack < need && edgeFinding(r, rule, " ↔ " + rec.f.label, g, need);
      if (v) found({v});
      return true;
    }
    // Copper that crosses no edge is on the board or off it as its first vertex is.
    function outside(r, facts) {
      const place = edges && K.copperIndex(r.layer) != null && readable(r) ? edges.off(G.WaffleGeometry.pouredCopper(P(), r).first) : "", rule = place && edgeRule(r);
      const v = rule && edgeFinding(r, rule, place, {d: 0, at: G.WaffleGeometry.pouredCopper(P(), r).first}, edgeNeed(r, rule));
      if (v) facts.push({region: r, rec: {ref: EDGE, edge: true, seq: LAST}, cx: LAST, cy: 0, v});
    }
    // Two poured regions of a layer, within area (boxes) where one is given: the first with its rings and grid.
    function between(r, idx, rings, grid, {other, area}, found) {
      const a = pourOf(r), b = pourOf(other), sameNet = (r.net || "") === (other.net || "");
      if (ties && ties.skip(a, b)) return;
      const rule = on.clearance && !sameNet ? C.clearanceRule(a, b) : null, plane = rule && planeGap(r, other), need = rule ? plane ?? K.clearanceGap(rule, "poly", "poly") : 0;
      if (!rule && !on.short) return;
      const g = pouredGap(rings, grid, other, Math.max(need, on.short ? 2 * CONTACT : 0), area || [grown(r.bounds)]);
      if (!g.at) return;
      const [x, y] = whose(r) < whose(other) ? [r, other] : [other, r];
      const v = rule && tooNear(K, x, rule, y.polygon ?? null, label(x) + " ↔ " + label(y), plane == null ? "Pour clearance" : "Plane clearance", g, need,
        {...about(x, [x.net, y.net]), ...(x.polygon == null || y.polygon == null) && {copper: [x, y].filter(r => r.polygon == null).map(whose).join(" "), regions: true}});
      if (v) found({v});
      if (on.short && g.d <= CONTACT) found({touch: g.at});
    }
    // One region against records in the region's scan order (its cells by x then y, then the board order) and
    // against other regions (pairs), with the whole region's edge grid, or one around what it is measured against.
    // Gives whether the region holds copper that was read.
    function* region(r, recs, pairs, facts, whole) {
      const idx = K.copperIndex(r.layer);
      if (idx == null) return false;
      const b = r.bounds, rx0 = Math.floor((b[0] - reach) / cell), ry0 = Math.floor((b[1] - reach) / cell);
      const list = recs.filter(({box, net, span}) => !(box[0] > b[2] + reach || box[2] < b[0] - reach || box[1] > b[3] + reach || box[3] < b[1] - reach) &&
        (net !== (r.net || "") || on.short && !net) && idx >= span[0] && idx <= span[1]);
      // An online re-check reads only the regions near what it re-checks.
      if (!whole && !list.length && !pairs.length) return false;
      if (!readable(r)) return false;
      const copper = whole ? P().contours(r) : G.WaffleGeometry.pouredCopper(P(), r);
      if (!list.length && !pairs.length) return true;
      const {rings, grid} = whole ? {rings: copper, grid: edgeGrid(copper, gcell)} :
        localGrid(copper, gcell, list.map(({box}) => grown(box)).concat(pairs.flatMap(({other, area}) => area || [grown(other.bounds)])));
      if (whole) { yield {region: r, part: true}; grid.prepare(); yield {region: r, part: true}; }
      const order = list.map(rec => ({region: r, rec, cx: Math.max(Math.floor(rec.box[0] / cell), rx0), cy: Math.max(Math.floor(rec.box[1] / cell), ry0)})).sort(scanOrder);
      const keep = e => x => facts.push({...e, ...x});
      let work = 0, feature = null;
      for (const e of order) {
        const found = keep(e), {rec} = e;
        const measured = rec.edge ? nearEdge(r, rings, grid, rec, found) : rec.f.keepout ? inKeepout(r, feature ??= rec.f.draw.pouredFeature(r), rec, found) : against(r, idx, rings, grid, rec, found);
        if (measured && ++work % 64 === 0) yield {region: r, part: true};   // a large region takes many slices
      }
      for (const pair of pairs) {
        const [region, other] = whose(r) < whose(pair.other) ? [r, pair.other] : [pair.other, r];
        between(r, idx, rings, grid, pair, keep({region, rec: {other}, cx: LAST, cy: LAST}));
        yield {region: r, part: true};
      }
      return true;
    }
    const scanOrder = (a, b) => a.cx - b.cx || a.cy - b.cy ||
      (a.rec.other ? places.get(a.rec.other) - places.get(b.rec.other) : (a.rec.id === b.rec.id ? 0 : index(a.rec.id) - index(b.rec.id)) || a.rec.seq - b.rec.seq);
    // Sorts the facts, and follows the objects of no net that touch poured copper (tracer()).
    function joined(facts, source, kept) {
      facts.sort((a, b) => places.get(a.region) - places.get(b.region) || scanOrder(a, b));
      return tracer(K, doc, defs, ties)(contacts(facts).filter(e => !e.rec.other && !e.rec.net), source, kept);
    }
    // Every region against every record: gives the regions read, and joined()'s answer.
    function* all(recs, facts) {
      const list = [...recs.values()].flat().concat(edgeRecords), spatial = G.WaffleSpatial.create(list, rec => rec.box, cell);
      let checked = 0;
      yield {part: true};
      for (const r of regions) {
        outside(r, facts);
        if (yield* region(r, spatial.query(grown(r.bounds)), partners(r).filter(o => larger(r, o) > 0).map(other => ({other})), facts, true)) checked++;
        yield {region: r};
      }
      return {checked, ...yield* joined(facts, {of: ref => recs.get(itemOf(ref)).filter(rec => rec.ref === ref), near: spatial.query})};
    }
    // One finding per pour (per region, of copper without one) and object, at the place that ranks first, in the order of the
    // regions and their scans (joined() has sorted them); then the Short-Circuit findings of the contacts, by place.
    function findings(facts, runOf) {
      const best = new Map(), touches = contacts(facts);
      for (const e of facts) if (e.v) {
        const key = keyOf(e), place = placeOf(e), prev = best.get(key);
        if (!prev || K.rank(place, prev.place) < 0) best.set(key, {place, v: e.v});
      }
      const shorts = shortsOf(touches, label, runOf).flatMap(({loose, layer, ...s}) => R().shortFindings(doc, defs, null, {shorts: [s]}, {compiled: C, project})
        .map(v => ({...v, poured: true, layer, ...(loose.length && {copper: [...new Set(loose)].join(" ")})})));
      return [...on.clearance ? ownClearances(K, C, polygons) : [], ...[...best.values()].map(({v}) => v), ...shorts];
    }
    return {reach, cell, gcell, edgeRecords, grown, near, partners, larger, region, outside, all, joined, findings, places};
  }
  function* steps(doc, defs, rules, o = {}) {
    const t0 = Date.now(), K = R()?.kit, out = [], cap = o.limit ?? 2000, facts = [];
    const done = (checked, more) => ({violations: out, checked, ms: Date.now() - t0, ...more});
    if (!K || !P()?.contours || doc?.kind !== "pcb") return done(0);
    const polygons = polygonsOf(doc), regions = pouredOf(o.regions || WaffleCopper.regions(doc));
    if (!regions.length && !polygons.size) return done(0);
    if (G.WafflePolygonPour?.queryPending(doc, {project: o.project, rules: o.compiled?.set ?? rules})) return done(0, {pending: true});
    const C = o.compiled ?? R().compiled(doc, {rules, defs, project: o.project, ...(o.journal && {store: o.journal})}), on = judged(C, o.types);
    const order = G.WaffleSpatial.boardOrder(doc).ranks();
    const check = checker(K, C, doc, defs, {regions, polygons, on, project: o.project, index: id => order.get(id) ?? -1});
    const {checked, runOf} = regions.length && Object.values(on).some(Boolean) ? yield* check.all(records(K, doc, defs, on), facts) : {checked: 0};
    // Batch DRC shares the owning rule's cap with the rest of its findings.
    // Standalone verification retains its own result window.
    for (const v of check.findings(facts, runOf)) if (o.onViolation) o.onViolation(v); else if (out.length < cap) out.push(v);
    return done(checked);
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
  //            moved, so with a scoped rule every run is a full one;
  //   key      the board's other inputs (its floor, outer, project, parameters and library versions);
  //   seq      the journal position of the run (since() gives it back);
  //   board    the board's objects at that position (WaffleSpatial.boardObjects), of which the objects near changed
  //            copper are asked. Without it the session keeps its own.
  // A run re-checks the copper objects of the changed items, of the items the scope table names
  // (rules.js membership), the objects within the rule's reach of copper that changed
  // (WafflePCBPours.copperChange) and every finding of a polygon whose regions were replaced,
  // against the regions near them (localGrid), and replaced regions against the poured copper near what
  // changed of either (pairsOf). Anything else or anything unknown (a first run,
  // other inputs, rules, polygons, a scope answer of all) is a full run.
  // The session is updated only when a run completes, so an abandoned run changes nothing; a run
  // reads the board as it was when it started.
  // Objects are keyed by item and rank among the item's copper objects (steps(): the object index),
  // and findings are ordered as steps() orders them: by their first violating region, then the first
  // grid cell of that region's scan holding the object, then the object's place on the board.
  function session() {
    let st = null;
    // Whether a box of the board's objects holds an object's copper; one it does not hold is asked of every query.
    // (To 1e-6 mm: a finding is short of its clearance by more than EPS, ten times that, so its box is found.)
    const holds = (b, recs) => !!b && recs.every(({box}) => b[0] - 1e-6 <= box[0] && b[1] - 1e-6 <= box[1] && b[2] + 1e-6 >= box[2] && b[3] + 1e-6 >= box[3]);
    // The pairs of regions to compare again after a refill, by their larger region: region -> [{other, area}]. A pair
    // that had a finding whose region was replaced is compared whole, between what the two pours have there now. Any
    // other pair with a new region was no nearer than the rule asks, so only copper near a change of it can be: area.
    function pairsOf(check, regions, changes, before) {
      const pairs = new Map(), fresh = regions.filter(r => !before.has(r)), isNew = new Set(fresh);
      const put = (a, b, area) => {
        const [r, other] = check.larger(a, b) > 0 ? [a, b] : [b, a], list = pairs.get(r) || pairs.set(r, []).get(r);
        const held = list.find(p => p.other === other);
        if (!held) list.push({other, area}); else if (!area) held.area = null;
      };
      if (!fresh.length) return pairs;
      // (the copper there now of a region that was replaced: its polygon's or, without one, that of its layer and net)
      const heirs = r => check.near(r.bounds).filter(a => r.polygon != null ? a.polygon === r.polygon : a.polygon == null && a.layer === r.layer && (a.net || "") === (r.net || ""));
      const spatial = G.WaffleSpatial.create(changes.flatMap(({boxes}) => boxes), b => b, check.cell);
      for (const {region, rec: {other}} of st.facts) if (other && !(check.places.has(region) && check.places.has(other)))
        for (const a of heirs(region)) { const near = new Set(check.partners(a)); for (const b of heirs(other)) if (near.has(b) && (isNew.has(a) || isNew.has(b))) put(a, b, null); }
      for (const a of fresh) {
        const boxes = spatial.query(check.grown(a.bounds)).map(b => check.grown(b));
        if (boxes.length) for (const b of check.partners(a)) {
          const area = boxes.filter(q => G.WaffleSpatial.overlaps(q, b.bounds));
          if (area.length) put(a, b, area);
        }
      }
      return pairs;
    }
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
      const source = WaffleCopper.regions(doc);
      const keepPolygons = held && !kinds.has("polygon"), polygons = keepPolygons ? st.read.polygons : polygonsOf(doc);
      const keepPours = held && !S.outside.pours && st.read.source === source && st.read.n === source.length;
      const all = keepPours ? st.pours : source.slice(), regions = keepPours ? st.read.regions : pouredOf(all);
      if (!regions.length && !polygons.size) { st = null; return done(0, "full"); }
      if (G.WafflePolygonPour?.queryPending(doc, {project: o.project, rules})) return {violations: out, checked: 0, ms: 0, pending: true};
      const cursor = env ? S?.cursor ?? E.cursor(doc, env) : null, here = S ?? (cursor && E.of(doc, cursor, env));
      const C = here?.compiled({rules}) ?? R().compiled(doc, {rules, defs, project: o.project, ...(o.journal && {store: o.journal})});
      // The rules that can change a finding, including those their predicates depend on.
      const on = judged(C, o.types), SCOPES = Object.keys(on).filter(t => on[t]), types = SCOPES.join();
      let order = o.board?.order || null, ranks = null;
      const check = checker(K, C, doc, defs, {regions, polygons, on, project: o.project, index: id => ranks.get(id) ?? -1}), {reach} = check;
      if (!regions.length || !SCOPES.length) { st = null; out.push(...check.findings([])); return done(0, "full"); }
      const rulesSig = held && !S.outside.any && st.read.rules === rules ? st.rulesSig : JSON.stringify(rules);
      // (A polygon's copperBasis, the record of the copper a refill made, which Repour All writes, is no
      // input of the check: the regions it records are compared below.)
      const polySig = keepPolygons && st.read.polygons === polygons ? st.polySig :
        JSON.stringify([...polygons.values()], (k, v) => k === "copperBasis" ? undefined : v);
      const changes = env ? S && {ids: S.ids, items: S.items} : o.changes, ids = changes?.ids;
      // The objects, beyond the changed ones, that a rule may now treat differently. The
      // table is asked on every run, so an answer covers the edits since the run before.
      const scoped = s => !!s && K.allScope(s) !== true;
      const scope = here ? here.scope(SCOPES, {rules}) : {all: SCOPES.some(t => C.byType[t].some(r => scoped(r.scope) || scoped(r.scope2))), why: "no journal"};
      const named = S && !scope.all ? S.touched(SCOPES, {rules}) : [];
      // A pour is asked about as its polygon: one a scope let in or out has every pair to check again.
      const narrow = !scope.all && !named.some(id => polygons.has(id));
      // The definitions are compared by the library version in o.key (the editor builds a new index
      // whenever the journal's outer count moves, with the same definitions).
      const inputs = K.boardInputs(doc, defs, {key: o.key, layers: o.board?.layers}), moved = st?.inputs && K.inputMoved(st.inputs, inputs);
      const same = !!st && st.doc === doc && o.key != null && !moved && st.rulesSig === rulesSig &&
        st.polySig === polySig && st.types === types && st.reach === reach && ids instanceof Set && !st.cold && !o.board === !!st.own && narrow;
      const copper = same ? all === st.pours ? {changes: [], same: true} : P().copperChange?.(st.pours, all) : null;
      // Why this run is a full one (reported with its result).
      const why = copper ? null : !st ? "first run" : st.cold ? "the run that builds the index" : st.doc !== doc ? "another board" :
        o.key == null ? "board dependencies changed" : moved ? moved + " changed" : st.rulesSig !== rulesSig ? "rules changed" : st.polySig !== polySig ? "polygons changed" :
        st.types !== types ? "check selection changed" : st.reach !== reach ? "clearance reach changed" : !(ids instanceof Set) ? "change history unavailable" :
        scope.all ? "rule scopes: " + scope.why : !narrow ? "a rule scope names a pour" : !same ? "the board's objects from another reader" : "poured copper replaced";
      // Everything a run reads is taken when it starts (the regions, the extracted objects, the board
      // order), so its result is the board's at its journal position o.seq even when the board changes
      // while it runs (a refill landing during the run): the next run continues from there. The board
      // order is the online engine's at this position (o.board, which the session does not keep), else the
      // last run's, brought to this position by the summary (the journal says whether the other objects
      // kept their places), else read from the board.
      if (!order && same && S && st.own) { order = st.own.order; order.follow(S.objects, o.journal.orderedItemChanges?.(doc, st.cursor.seq, id => order.has(id)) ?? null); }
      else order ??= G.WaffleSpatial.boardOrder(doc);
      ranks = order.ranks();
      let checked = 0, objects = 0, mode, next, own = null, facts = [], runOf, links;
      if (copper) {
        // ---- incremental: the changed items' objects, objects near changed copper, replaced polygons
        mode = "incremental";
        // refs: objects checked against every region (the changed items' and those a scope named); again:
        // objects checked against the regions of the polygons whose regions changed (those near changed
        // copper, and those holding a finding of such a polygon). Their findings of other polygons stand.
        const refs = new Set(), again = new Set(), made = new Map([[EDGE, check.edgeRecords]]);
        const edges = copper.changes.length && check.edgeRecords.length ? G.WaffleSpatial.create(check.edgeRecords, rec => rec.box, check.cell) : null;
        const recordsOf = (id, item = order.get(id)) => {
          let list = made.get(id);
          if (!list) made.set(id, list = item && records(K, doc, defs, on, [item], o.features, o.project).get(id) || []);
          return list;
        };
        // (An unedited item a scope let in or out has the copper objects it had: they are checked again.)
        for (const id of ids) for (const rec of recordsOf(id, changes.items?.get(id) || null)) refs.add(rec.ref);
        for (const id of named) if (!ids.has(id)) for (const rec of recordsOf(id)) refs.add(rec.ref);
        const board = o.board || st.own;
        // (found: the items with every object found by an earlier box, of a Repour All's many)
        const found = new Set();
        for (const {layer, boxes} of copper.changes) {
          const idx = K.copperIndex(layer);
          if (idx == null) continue;   // (region() measures nothing there)
          if (edges) for (const box of boxes) for (const rec of edges.query(check.grown(box))) again.add(rec.ref);
          for (const box of boxes) {
            const q = check.grown(box);
            // (of a part of many pads, those near the change alone: the others need no measuring again)
            const hit = rec => idx >= rec.span[0] && idx <= rec.span[1] &&
              !(rec.box[0] > q[2] || rec.box[2] < q[0] || rec.box[1] > q[3] || rec.box[3] < q[1]);
            for (const id of [...board.near(q), ...st.loose]) {
              if (found.has(id)) continue;
              // (a track on another layer has no copper here: its records are not made)
              const item = order.get(id), only = item?.kind === "track" ? K.copperIndex(item.layer) : null;
              if (only != null && only !== idx) continue;
              let every = true;
              for (const rec of recordsOf(id)) if (hit(rec)) again.add(rec.ref); else every = false;
              if (every) found.add(id);
            }
          }
        }
        // Findings of a polygon whose regions changed in any way are re-checked (a tie between two
        // of its edges or regions is decided by their order).
        const was = all === st.pours ? new Map() : byPolygon(st.pours), is = all === st.pours ? new Map() : byPolygon(all), replaced = new Set();
        for (const key of new Set([...was.keys(), ...is.keys()])) {
          const a = was.get(key) || [], b = is.get(key) || [];
          if (a.length !== b.length || a.some((r, k) => r !== b[k])) replaced.add(key);
        }
        for (const e of st.facts) if (replaced.has(e.region.polygon) && e.rec.seq !== LAST && e.rec.ref) again.add(e.rec.ref);
        // (Changed copper is a polygon's whose regions changed; were it ever another's, its objects are
        // checked against every region.)
        if (!replaced.size && again.size) { for (const ref of again) refs.add(ref); again.clear(); }
        for (const ref of refs) again.delete(ref);
        const recsOf = set => [...new Set([...set].map(itemOf))].flatMap(id => recordsOf(id).filter(rec => set.has(rec.ref)));
        const recs = recsOf(refs), both = again.size ? recs.concat(recsOf(again)) : recs;
        objects = both.length;
        const before = new Set(st.read.regions), pairs = all === st.pours ? new Map() : pairsOf(check, regions, copper.changes, before);
        yield {part: true};
        for (const r of regions) {
          const list = replaced.has(r.polygon) ? both : recs, compared = pairs.get(r) || NONE;
          if (!before.has(r)) check.outside(r, facts);
          if ((list.length || compared.length) && (yield* check.region(r, list, compared, facts, false))) checked++;
        }
        for (const e of st.facts) if (!ids.has(e.rec.id) && !refs.has(e.rec.ref) && !(again.has(e.rec.ref) && replaced.has(e.region.polygon)) &&
          check.places.has(e.region) && (!e.rec.other || check.places.has(e.rec.other))) facts.push(e);
        // The contacts of copper of no net stand where neither side was edited and nothing edited is near. (An edited
        // object is found where it is now: the board's boxes of a session of its own are brought up to date below.)
        const edited = G.WaffleSpatial.create([...ids].flatMap(id => made.get(id)), rec => rec.box, check.cell);
        const stand = [...st.links].filter(([, {id, box, meets}]) => !ids.has(id) && !meets.some(m => ids.has(m.id)) && !edited.query(box).length);
        ({runOf, links} = yield* check.joined(facts, {of: ref => recordsOf(itemOf(ref)).filter(rec => rec.ref === ref),
          near: box => [...new Set([...board.near(box), ...st.loose].flatMap(id => recordsOf(id)).filter(rec => G.WaffleSpatial.overlaps(rec.box, box)).concat(edited.query(box)))]}, new Map(stand)));
        // Commit (no yield from here on): the edited objects' boxes, findings in steps() order.
        const {loose} = st;
        if (!o.board) own = st.own;
        for (const id of ids) {
          const list = made.get(id);
          own?.set(id, list.length ? around(list) : undefined);
          if (list.length && !holds(board.box(id), list)) loose.add(id);
        }
        next = {loose};
      } else {
        // ---- full: steps()'s scan, keyed by item, recorded for the next run (whose objects cannot be told apart
        // where items share an id: such a board keeps nothing)
        mode = "full";
        const byItem = records(K, doc, defs, on, null, st ? o.features : null, o.project);
        for (const list of byItem.values()) objects += list.length;
        ({checked, runOf, links} = yield* check.all(byItem, facts));
        const loose = new Set(), boxes = new Map();
        if (st) for (const [id, list] of byItem) { if (!o.board) boxes.set(id, around(list)); else if (!holds(o.board.box(id), list)) loose.add(id); }
        if (st && !o.board) own = G.WaffleSpatial.boardObjects(order, boxes);
        next = {loose};
        if (byItem.repeats) { out.push(...check.findings(facts, runOf).slice(0, cap)); st = null; return {...done(checked, mode), objects, why: "objects share an id"}; }
      }
      out.push(...check.findings(facts, runOf).slice(0, cap));
      for (const e of facts) e.rec.f = null;
      // The first completed run of a session keeps its journal position and nothing else: a board that
      // is opened and only looked at holds no earlier copper. The next run is then a full one that keeps its
      // findings, so every later edit is re-checked incrementally.
      const read = {source, n: source.length, regions, polygons, rules};
      st = st ? {doc, defs, inputs, seq: o.seq ?? null, cursor, rulesSig, polySig, types, reach, pours: all, own, read, facts, links, ...next} :
        {cold: true, seq: o.seq ?? null, cursor};
      return {...done(checked, mode), objects, ...(why && mode === "full" && {why})};
    }
    return {steps: run, reset() { st = null; }, since: () => st?.seq ?? null,
      size: () => st && !st.cold ? {items: st.own?.size() ?? 0, findings: st.facts.length} : null};
  }

  return Object.freeze({TYPE, TITLE, verify, steps, session, gapTo, inside, edgeGrid, bands: bandsOf});
})();
