"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Pour clearance verification: poured copper against the
// Clearance rules. The pour engine offsets every obstacle by the polygon's own clearance, and DRC's
// Clearance check does not read poured copper, so a polygon whose `clearance` is below the rule, or a
// fill left stale by an edit, was never reported. Altium checks poured copper; so does this.
//
//   WaffleDRCPours.verify(doc, defs, rules, {project, regions?, polygons?, limit}) → {violations, checked, ms}
//   WaffleDRCPours.steps(...)   the same as a generator for idle slices (a yield after setup, after each
//                               region's edge index, every 64 features and every SLICE operations; no step is
//                               long on a 25k board)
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
  // How much a check does to find which of its points lie in copper before it gives way: points taken and put in order,
  // rings and edges read, points tested. One count for all regions of a run, so many small ones make no step each.
  const SLICE = 1 << 16;

  // ---------------------------------------------------------------- geometry
  const inside=(x,y,rings)=>rings.reduce((odd,ring)=>odd!==G.WaffleGeometry.inFlatRing(x,y,ring),false);
  // The edges of a region near what is checked, in the shared grid (WaffleGeometry.boxGrid, on typed arrays) for
  // neighbour queries, and the check's own points for containment (pointTable). A run fills one table for each region
  // in turn (what it held before is gone), so a check of many regions makes no list, key or box for an edge.
  // read(rings) takes every edge; read(copper, near) those whose cells meet the cells of `near` (reachOf), inside
  // whose boxes alone a query may then be made. The points of all features to be measured are given first (points.add),
  // and prepare(way) answers for them, a step at a time.
  function edgeTable(cell) {
    const geometry = G.WaffleGeometry, grid = geometry.boxGrid(cell), points = pointTable(), more = (a, n) => { const b = new Int32Array(Math.max(n, 2 * a.length)); b.set(a); return b; };
    let source = null, count = 0, ringOf = new Int32Array(256), edgeOf = new Int32Array(256), seen = new Int32Array(256), stamp = 0, visit = null;
    const once = e => { if (seen[e] === stamp) return; seen[e] = stamp; visit(ringOf[e], edgeOf[e]); };
    function read(from, near = null) {
      grid.clear();
      count = 0;
      const rings = near ? from.where(near.meets, true) : from;
      source = near ? from.each : () => from;
      for (let r = 0; r < rings.length; r++) {
        const ring = rings[r], n = ring.length >> 1;
        for (let i = 0; i < n; i++) {
          const j = i + 1 < n ? i + 1 : 0, ax = ring[2 * i], ay = ring[2 * i + 1], bx = ring[2 * j], by = ring[2 * j + 1];
          let x0 = ax < bx ? ax : bx, x1 = ax < bx ? bx : ax, y0 = ay < by ? ay : by, y1 = ay < by ? by : ay;
          if (near) {
            if (!near.hits(x0, y0, x1, y1)) continue;
            // (its cells beyond the boxes' are never asked for)
            const b = near.box;
            if (x0 < b[0]) x0 = b[0]; if (y0 < b[1]) y0 = b[1]; if (x1 > b[2]) x1 = b[2]; if (y1 > b[3]) y1 = b[3];
          }
          if (count === ringOf.length) { ringOf = more(ringOf, count + 1); edgeOf = more(edgeOf, count + 1); }
          ringOf[count] = r; edgeOf[count] = i;
          // (x and y change places: the grid walks its rows first, and a query here goes by columns)
          grid.insert(count++, y0, x0, y1, x1);
        }
      }
      if (seen.length < count) seen = new Int32Array(ringOf.length); else seen.fill(0, 0, count);
      stamp = 0;
      return rings;
    }
    // Each edge once per query, in the cells' order (columns, then rows) and each cell's in the rings' order.
    function query(b, fn) {
      stamp++;
      visit = fn;
      grid.walk(b[1], b[0], b[3], b[2], once);
      visit = null;
    }
    return {read, query, points, prepare: way => points.answer(source, way), inside: points.has};
  }
  // The region's edges in a uniform grid, for neighbour queries, and its bands for containment at any point.
  function edgeGrid(rings, cell) {
    const table = edgeTable(cell);
    let bands = null;
    table.read(rings);
    const prepare = () => { bands ??= P().edgeBands(rings, cell); };
    return {inside: (x, y) => { prepare(); return bands.inside(x, y); }, prepare, query: table.query};
  }
  // Which of the points of a check lie in a region's copper (even-odd, by rays towards +x), all known before the first
  // is asked for. The points are the index: they lie in as many rows as there are points, sorted by x in each, and
  // every edge of the rings a ray can meet comes by once, for the points in its rows up to its right end. So the work
  // is the edges of those rings and the points beside them, however far an edge reaches, and no edge is kept.
  // answer() gives way (yields `way`) each SLICE of work. Until it is done has() answers for no point, and start()
  // begins again; a run abandoned meanwhile takes its table with it.
  function pointTable() {
    const {crosses} = G.WaffleGeometry, more = (a, n) => { const b = new a.constructor(Math.max(n, 2 * a.length)); b.set(a); return b; };
    // xs, ys: the points as given. X, Y, ODD: by row, then x; row k's are from[k] to from[k + 1]. full[k]: the first
    // row from k on that has any.
    let n = 0, xs = new Float64Array(64), ys = new Float64Array(64), X = new Float64Array(0), Y = X, ODD, from, full, order;
    let rows = 0, scale = 0, x0 = 0, y0 = 0, y1 = 0, looks = 0, due = SLICE, ready = false;
    const row = y => rows > 1 ? Math.min(rows - 1, Math.floor((y - y0) * scale)) : 0;
    // Begins a slice. tired(): whether one is over, `more` done elsewhere counted, and the next begins.
    const rest = () => (due = looks + SLICE, true), tired = (more = 0) => (due -= more) <= looks && rest();
    // The largest x at which a ray may still meet an edge (past rounding).
    const right = (ax, bx) => (ax > bx ? ax : bx) + 1e-9 * (1 + Math.abs(ax) + Math.abs(bx));
    function start() { n = rows = 0; ready = false; }
    // (A point with no place, of a damaged item, is left out: has().)
    function add(x, y) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      due--;
      if (n === xs.length) { xs = more(xs, n + 1); ys = more(ys, n + 1); }
      xs[n] = x; ys[n++] = y;
    }
    function* sort(way) {
      x0 = y0 = Infinity; y1 = -Infinity;
      for (let i = 0; i < n; i++) { if (xs[i] < x0) x0 = xs[i]; if (ys[i] < y0) y0 = ys[i]; if (ys[i] > y1) y1 = ys[i]; }
      rows = y1 - y0 > 1e-6 && y1 - y0 < Infinity ? n : 1;
      scale = rows > 1 ? rows / (y1 - y0) : 0;
      if (X.length < xs.length) { X = new Float64Array(xs.length); Y = new Float64Array(xs.length); ODD = new Uint8Array(xs.length); order = new Int32Array(xs.length); from = new Int32Array(xs.length + 2); full = new Int32Array(xs.length + 1); }
      else { ODD.fill(0, 0, n); from.fill(0, 0, rows + 2); }
      // (from[k + 2] counts row k's; filling the rows then moves from[k + 1] from row k's first to its end)
      for (let i = 0; i < n; i++) from[row(ys[i]) + 2]++;
      for (let k = 2; k <= rows; k++) from[k + 1] += from[k];
      for (let i = 0; i < n; i++) order[from[row(ys[i]) + 1]++] = i;
      // Each row by x: runs of 1, 2, 4 and so on are merged, the left one from X, which is still free. (All points may
      // lie in one row, and a sort of the language's own cannot give way.)
      for (let k = 0; k < rows; k++) for (let run = 1, end = from[k + 1]; from[k] + run < end; run *= 2) for (let a = from[k], b = a + run; b < end; a += 2 * run, b = a + run) {
        looks++;
        if (xs[order[b - 1]] <= xs[order[b]]) { if (tired()) yield way; continue; }
        const stop = Math.min(b + run, end);
        X.set(order.subarray(a, b));
        for (let to = a, l = 0, r = b; l < run;) {
          looks++;
          order[to++] = r < stop && xs[order[r]] < xs[X[l]] ? order[r++] : X[l++];
          if (tired()) yield way;
        }
      }
      for (let i = 0; i < n; i++) { X[i] = xs[order[i]]; Y[i] = ys[order[i]]; }
      full[rows] = rows;
      for (let k = rows - 1; k >= 0; k--) full[k] = from[k] < from[k + 1] ? k : full[k + 1];
    }
    // Whether a ray from one of the points can meet these bounds.
    function met(ax, ay, bx, by) {
      looks++;
      const end = right(ax, bx);
      if (by < y0 || ay > y1 || end < x0) return false;
      if (n === 1) return true;
      for (let k = row(ay > y0 ? ay : y0), last = row(by); k <= last; k = full[k + 1])
        for (let p = from[k], stop = from[k + 1]; p < stop && X[p] <= end; p++) { looks++; if (Y[p] >= ay && Y[p] <= by) return true; }
      return false;
    }
    // An edge against the points of a row from p on, up to its right end or the end of this slice: where to go on, or last.
    function flip(p, last, end, ax, ay, bx, by) {
      const stop = Math.min(last, p + due - looks);
      for (; p < stop && X[p] <= end; p++) { looks++; if (crosses(X[p], Y[p], ax, ay, bx, by)) ODD[p] ^= 1; }
      return p < stop ? last : p;
    }
    // rings(met): the region's rings one by one, with null for one that is known not to meet.
    function* answer(rings, way) {
      if (n) yield* sort(way);
      if (n) for (const ring of rings(met)) {
        if (tired()) yield way;
        if (ring) for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
          const ax = ring[i], ay = ring[i + 1], bx = ring[j], by = ring[j + 1], lo = ay < by ? ay : by, hi = ay < by ? by : ay;
          looks++;
          if (tired()) yield way;
          if (n === 1) { if (crosses(X[0], Y[0], ax, ay, bx, by)) ODD[0] ^= 1; continue; }
          if (hi < y0 || lo > y1) continue;
          const end = right(ax, bx);
          if (end < x0) continue;
          for (let k = row(lo > y0 ? lo : y0), last = row(hi); k <= last; k = full[k + 1]) {
            looks++;
            for (let p = from[k]; p < from[k + 1];) { p = flip(p, from[k + 1], end, ax, ay, bx, by); if (tired()) yield way; }
          }
        }
      }
      ready = true;
    }
    // The answer for a point given. (One with no place is in no copper: a ray from it crosses each ring an even number of
    // times, or none of its edges.)
    function has(x, y) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
      if (!ready) throw Error("pointTable: asked before the answer was complete");
      let k = rows && y >= y0 && y <= y1 ? row(y) : -1, a = k < 0 ? 0 : from[k], b = k < 0 ? 0 : from[k + 1];
      const end = b;
      while (a < b) { k = (a + b) >> 1; if (X[k] < x) a = k + 1; else b = k; }
      while (a < end && X[a] === x && Y[a] !== y) a++;
      if (!(a < end && X[a] === x)) throw Error("pointTable: a point that was not given");
      return ODD[a] === 1;
    }
    return {start, add, answer, has, tired, get looks() { return looks; }};
  }
  // Where the boxes of a check are, asked of each ring and edge of a region: hits(x0, y0, x1, y1), whether bounds
  // meet the grid cells of a box. The boxes are marked on a map, whose sums answer for any bounds at once: a coarse
  // one when they lie far apart, which also says yes of some bounds that only pass near a box (that costs a look at
  // an edge no query asks for). meets() is hits() for a ring's bounds: of up to SOME boxes a coarse yes is compared
  // with each, for it costs a look at every edge of the ring.
  function reachOf(cell) {
    const at = v => Math.floor(v / cell);
    let n = 0, cells = new Float64Array(64), box = [0, 0, 0, 0], unit = 1, w = 0, h = 0, x0 = 0, y0 = 0, x1 = 0, y1 = 0;
    let sum = new Float64Array(0), looks = 0;
    const SOME = 128, SIDE = 256;
    const column = c => Math.floor((c - x0) / unit), line = c => Math.floor((c - y0) / unit);
    function hits(a, b, c, d) {
      const ax = at(a), ay = at(b), bx = at(c), by = at(d);
      looks++;
      if (ax > x1 || bx < x0 || ay > y1 || by < y0) return false;
      const i0 = column(Math.max(ax, x0)), i1 = column(Math.min(bx, x1)) + 1, j0 = line(Math.max(ay, y0)) * w, j1 = (line(Math.min(by, y1)) + 1) * w;
      return sum[j1 + i1] - sum[j0 + i1] - sum[j1 + i0] + sum[j0 + i0] > 0;
    }
    function among(ax, ay, bx, by) {
      for (let k = 0; k < 4 * n; k += 4) { looks++; if (ax <= cells[k + 2] && bx >= cells[k] && ay <= cells[k + 3] && by >= cells[k + 1]) return true; }
      return false;
    }
    const meets = (a, b, c, d) => hits(a, b, c, d) && (unit === 1 || n === 1 || n > SOME || among(at(a), at(b), at(c), at(d)));
    function start() { n = 0; x0 = y0 = Infinity; x1 = y1 = -Infinity; }
    function add(b, by) {
      if (4 * n + 4 > cells.length) { const c = new Float64Array(2 * cells.length); c.set(cells); cells = c; }
      const k = 4 * n++;
      cells[k] = at(b[0] - by); cells[k + 1] = at(b[1] - by); cells[k + 2] = at(b[2] + by); cells[k + 3] = at(b[3] + by);
      if (cells[k] < x0) x0 = cells[k]; if (cells[k + 1] < y0) y0 = cells[k + 1]; if (cells[k + 2] > x1) x1 = cells[k + 2]; if (cells[k + 3] > y1) y1 = cells[k + 3];
    }
    function ready() {
      box = [x0 * cell, y0 * cell, (x1 + 1) * cell, (y1 + 1) * cell];
      const side = Math.min(SIDE, 8 * Math.ceil(Math.sqrt(n)));
      unit = Math.max(1, Math.ceil(Math.max(x1 - x0 + 1, y1 - y0 + 1) / side));
      w = column(x1) + 3; h = line(y1) + 3;
      if (sum.length < w * h) sum = new Float64Array(w * h); else sum.fill(0, 0, w * h);
      // The corners of each box, one line and column in. Summed once they say how many boxes cover each cell, and
      // summed again how many of all cells up to each.
      for (let k = 0; k < 4 * n; k += 4) {
        const i0 = column(cells[k]) + 1, i1 = column(cells[k + 2]) + 2, j0 = (line(cells[k + 1]) + 1) * w, j1 = (line(cells[k + 3]) + 2) * w;
        sum[j0 + i0]++; sum[j0 + i1]--; sum[j1 + i0]--; sum[j1 + i1]++;
      }
      for (let pass = 0; pass < 2; pass++) {
        for (let k = 1; k < w * h; k++) if (k % w) sum[k] += sum[k - 1];
        for (let k = w; k < w * h; k++) sum[k] += sum[k - w];
      }
      return api;
    }
    const api = {start, add, ready, hits, meets, get box() { return box; }, get looks() { return looks; }};
    return api;
  }
  // gapTo's numbers while it measures one feature: the gap found, its place, a bore's nearest axis point.
  const M = new Float64Array(5), GAP = 0, AX = 1, AY = 2, FX = 3, FY = 4, Q = [0, 0], CLEAR = Object.freeze({d: Infinity, at: null});
  // How far a point is from a bore's axis, whose nearest point is left in M.
  function boreGap(p, x, y) {
    const a = p.boreAxis ? p.boreAxis[0] : p.at, b = p.boreAxis ? p.boreAxis.at(-1) : p.at, dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    const t = l2 < 1e-18 ? 0 : Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / l2));
    M[FX] = l2 < 1e-18 ? a[0] : a[0] + t * dx; M[FY] = l2 < 1e-18 ? a[1] : a[1] + t * dy;
    return Math.hypot(x - M[FX], y - M[FY]);
  }
  // The place `r` from the bore's axis towards x, y, which is d from it.
  function borePlace(p, x, y, d, r) {
    const fx = M[FX], fy = M[FY];
    let nx = 1, ny = 0;
    if (d > 1e-9) { nx = (x - fx) / d; ny = (y - fy) / d; }
    else {
      const a = p.boreAxis ? p.boreAxis[0] : p.at, b = p.boreAxis ? p.boreAxis.at(-1) : p.at, dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy);
      if (l > 1e-9) { nx = -dy / l; ny = dx / l; }
    }
    M[AX] = fx + nx * r; M[AY] = fy + ny * r;
  }
  // The points gapTo asks a region's copper about for a feature, into the region's table.
  function askOf(points, f) {
    for (const p of f.pieces || [f]) { copperPoint(p); points.add(M[AX], M[AY]); }
  }
  // A point of a feature's copper, in M: its core's first vertex, or one past its bore.
  function copperPoint(p) {
    const c = p.core;
    let k = 0, d = 0;
    if (p.bore) {
      d = boreGap(p, c[0][0], c[0][1]);
      for (let i = 1; i < c.length; i++) { const e = boreGap(p, c[i][0], c[i][1]); if (e > d) { k = i; d = e; } }
      if (!(d >= p.bore)) {
        d = boreGap(p, c[k][0], c[k][1]);
        borePlace(p, c[k][0], c[k][1], d, (p.bore + d + p.radius) / 2);
        return;
      }
    }
    M[AX] = c[k][0]; M[AY] = c[k][1];
  }
  // Whether two spans on x and two on y are farther apart than `far` (plain comparisons: this is asked of every edge).
  function apart(ax0, ay0, ax1, ay1, bx0, by0, bx1, by1, far) {
    const gx = ax0 > bx1 ? ax0 - bx1 : bx0 > ax1 ? bx0 - ax1 : 0, gy = ay0 > by1 ? ay0 - by1 : by0 > ay1 ? by0 - ay1 : 0;
    return gx * gx + gy * gy > far * far;
  }
  // The gap between a DRC feature (convex pieces grown by a radius) and the poured region.
  function gapTo(f, rings, grid, need) {
    const outline = rings[0], K = R().kit, {closestEnd, nearest} = G.WaffleGeometry;
    if (f.regions && outline) {
      const inRing = G.WaffleGeometry.inRing, q = [outline[0], outline[1]];
      if (f.regions.some(({outer, holes}) => inRing(q, outer) && !holes.some(h => inRing(q, h)))) return {d: 0, at: q};
    }
    M[GAP] = Infinity;
    let p = null, cx0 = 0, cy0 = 0, cx1 = 0, cy1 = 0, sides = 0;
    const box = [0, 0, 0, 0];
    const edge = (r, i) => {
      const ring = rings[r], j = 2 * i + 2 < ring.length ? i + 1 : 0, ax = ring[2 * i], ay = ring[2 * i + 1], bx = ring[2 * j], by = ring[2 * j + 1];
      // (An edge whose bounds are farther from the core's, or a side's from the edge's, than the nearest found,
      // past rounding, cannot be nearer.)
      const ex0 = ax < bx ? ax : bx, ey0 = ay < by ? ay : by, ex1 = ax < bx ? bx : ax, ey1 = ay < by ? by : ay;
      if (!p.bore && M[GAP] < Infinity && apart(ex0, ey0, ex1, ey1, cx0, cy0, cx1, cy1, M[GAP] + p.radius + 1e-9)) return;
      if (p.bore) {
        const da = boreGap(p, ax, ay), db = boreGap(p, bx, by);
        if (da < p.bore && db < p.bore) {
          const first = da >= db, d = Math.max(0, p.bore - (first ? da : db));
          if (d < M[GAP]) {
            const x = first ? ax : bx, y = first ? ay : by, off = boreGap(p, x, y);
            borePlace(p, x, y, off, (p.bore + off) / 2);
            M[GAP] = d;
          }
          return;
        }
      }
      for (let e = 0; e < sides; e++) {
        const sa = K.sideA(p, e), sb = K.sideB(p, e), px = sa[0], py = sa[1], qx = sb[0], qy = sb[1], found = M[GAP] < Infinity;
        if (found && apart(ex0, ey0, ex1, ey1, px < qx ? px : qx, py < qy ? py : qy, px < qx ? qx : px, py < qy ? qy : py, M[GAP] + p.radius + 1e-9)) continue;
        // (Past a gap found, the closest pair is sought below it, with room for rounding: a pair no nearer
        // gives none, and the gap is compared as before.)
        const end = closestEnd(px, py, qx, qy, ax, ay, bx, by, found ? M[GAP] + p.radius + 1e-9 : Infinity, !found);
        if (!end) continue;
        const d = nearest[0] > p.radius ? nearest[0] - p.radius : 0;
        if (!(d < M[GAP])) continue;
        const x = end === 1 ? px : end === 2 ? qx : end === 3 ? ax : end === 4 ? bx : nearest[1], y = end === 1 ? py : end === 2 ? qy : end === 3 ? ay : end === 4 ? by : nearest[2];
        M[GAP] = d; M[AX] = (x + nearest[1]) / 2; M[AY] = (y + nearest[2]) / 2;
      }
    };
    const pieces = f.pieces, count = pieces ? pieces.length : 1;
    for (let k = 0; k < count; k++) {
      p = pieces ? pieces[k] : f;
      // Copper of the feature inside the poured area, or the area inside the feature.
      const ax = M[AX], ay = M[AY];
      copperPoint(p);
      const x = M[AX], y = M[AY];
      M[AX] = ax; M[AY] = ay;
      if ((!p.bore || boreGap(p, x, y) >= p.bore) && (grid.inside ? grid.inside(x, y) : inside(x, y, rings))) return {d: 0, at: [x, y]};
      const core = p.core;
      if (core.length > 2 && outline) {
        Q[0] = outline[0]; Q[1] = outline[1];
        if ((!p.bore || boreGap(p, Q[0], Q[1]) >= p.bore) && K.containsConvex(Q, core)) return {d: 0, at: [Q[0], Q[1]]};
      }
      cx0 = cy0 = Infinity; cx1 = cy1 = -Infinity;
      for (let i = 0; i < core.length; i++) { const q = core[i]; if (q[0] < cx0) cx0 = q[0]; if (q[0] > cx1) cx1 = q[0]; if (q[1] < cy0) cy0 = q[1]; if (q[1] > cy1) cy1 = q[1]; }
      sides = K.sideCount(p);
      box[0] = p.box[0] - need; box[1] = p.box[1] - need; box[2] = p.box[2] + need; box[3] = p.box[3] + need;
      grid.query(box, edge);
      if (!M[GAP]) break;
    }
    return M[GAP] < Infinity ? {d: M[GAP], at: [M[AX], M[AY]]} : CLEAR;
  }

  // What a pour clears (rules.js extract): copper of every net, and the drills it clears as holes (an
  // unplated hole, or one that may have no land on a layer to carry it), each after its object's copper, in board order.
  // A hole has the spans of its pad's lands (LANDS: extract keeps only lands wider than the drill; a via
  // cleared as a hole has none), whose own finding covers it.
  const LANDS = new WeakMap();
  function ordered(copper, all) {
    if (!all.length) return copper;
    const out = [], holes = all.filter(h => !(h.ring > 0) || h.what === "Pad" && (h.item.stackMode || WaffleLayers.index(h.item.layer) >= 0)), lands = new Map();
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
  // The stored regions with copper to check. Copper of no net counts: it keeps the rule from every net's
  // copper, but is not measured against other copper of no net (rules.js extract).
  const poured = r => !!r?.count, named = net => net || "(no net)";
  // How far a region's neighbours are searched, and the cells of the objects and of the copper's edges. The cells go by
  // the rules that hold for every object: a wide rule for a few objects does not make them coarse for all.
  function distances(K, CR, planeReach) {
    const most = rules => Math.max(planeReach, ...rules.map(K.clearanceMax)), usual = most(CR.filter(r => K.allScope(r.scope) && K.allScope(r.scope2)));
    return {reach: most(CR), cell: Math.max(1, usual * 4), gcell: Math.max(.5, usual * 2)};
  }
  // A polygon's own clearance below the rule: its fill keeps less than the rule asks everywhere it is tight.
  function settings(K, C, polygons, emit) {
    for (const p of polygons) {
      // An internal plane's clearance is the source's Plane Clearance, not a Clearance rule value (pair()).
      if (!(Number.isFinite(p.clearance) && p.clearance > 0) || p.clearanceMode === "minimum" || p.cutout || p.keepout || p.powerPlane) continue;
      const idx = K.copperIndex(p.layer); if (idx == null) continue;
      const r = C.clearanceRule(K.copperSubject(p, null, "polygon"), {net: "\u0000other", span: [idx, idx], kind: "track", ck: "track", layer: p.layer}); if (!r) continue;
      const need = K.clearanceGap(r, "poly", "track");
      if (p.clearance + K.EPS < C.least(need)) emit({type: TYPE, typeTitle: TITLE, ruleId: r.id, ruleName: r.name, id: p.id, what: "Polygon clearance",
        title: "Polygon " + (p.name || named(p.net)) + " (" + p.layer + ") clearance " + p.clearance + " mm is below the rule", actual: p.clearance, required: need, limit: "min", at: p.points?.[0] || null});
    }
  }
  // One feature against one poured region: null when the pair is not checked, false when it keeps
  // the rule, else the violation (steps() and the online session share it).
  // One region against one copper object: null when no rule applies (or it is out of reach), false when
  // it keeps its clearance, else the violation. A hole clearance violation (what "Hole clearance") is
  // kept apart from the object's land (pairKey). polygons: the board's polygons by id.
  function pair(K, C, ties, planeIds, reach, region, idx, pour, rings, grid, f, polygons) {
    const b = region.bounds, hole = f.ck === "hole";
    const net = region.net || "";
    if (f.net === net && !(hole && f.plated === false) || idx < f.span[0] || idx > f.span[1] || ties && ties.skip(pour, f)) return null;
    // (a hole of another net with a land on this layer: the land's finding covers it)
    const landless = hole && !LANDS.get(f).some(s => s[0] <= idx && idx <= s[1]);
    if (hole && f.net !== net && !landless) return null;
    if (f.box[0] > b[2] + reach || f.box[2] < b[0] - reach || f.box[1] > b[3] + reach || f.box[3] < b[1] - reach) return null;
    const r = C.clearanceRule(pour, f); if (!r) return null;
    // A drilled object passing through an internal plane has no land there: the plane keeps its own
    // clearance (Altium's Plane Clearance, imported as the polygon's clearance) from the barrel, as the
    // pour engine cuts it. The Clearance rule's polygon cells govern positive pours, not planes.
    const plane = planeIds.has(region.polygon) && f.planeHole ? polygons.get(region.polygon) : null;
    // A hole with no land here keeps the gap the pour engine gives it (landlessGap), a footprint's via that of a via.
    const row = f.row || f.item;
    const need = plane && Number.isFinite(plane.clearance) && plane.clearance >= 0 ? plane.clearance
      : landless && !plane && WaffleLayers.holeOn(row, f.parent, region.layer) ? K.landlessGap(r, C, row.kind) : K.clearanceGap(r, "poly", f.ck);
    const report = (g, need, what, hole) => g.d + K.EPS >= C.least(need) ? false : {type: TYPE, typeTitle: TITLE, ruleId: r.id, ruleName: r.name, ...Waffle.about({id: region.polygon}, f, hole ? "hole" : ""),
      title: "Poured copper " + (pour.polygon || named(net)) + " (" + region.layer + ") ↔ " + f.label + (hole ? " hole" : ""), what, actual: g.d, required: need, limit: "min", at: g.at, otherAt: f.at || g.at, net: region.net};
    const v = report(gapTo(plane ? f.planeHole : f, rings, grid, C.least(need)), need, plane ? "Plane clearance" : hole ? "Hole clearance" : "Pour clearance", hole);
    if (v || hole) return v;
    // The barrel of a drilled object keeps the rule's hole cell (Poly-Hole) from the pour as well,
    // wherever that reaches past its land (as the pour engine cuts it), where the rule authors
    // one (rules.js clearanceLimit: no Hole cell, no hole clearance).
    const holeNeed = !plane && f.planeHole ? K.clearanceLimit(r, "poly", "hole") ?? 0 : 0;
    return holeNeed > need + K.EPS ? report(gapTo(f.planeHole, rings, grid, C.least(holeNeed)), holeNeed, "Hole clearance", true) : false;
  }
  // The points of every feature that pair() may measure against a region (holes: some rule has a hole cell), a step at
  // a time as prepare().
  function* ask(points, K, planeIds, holes, region, idx, features, way) {
    points.start();
    for (const f of features) {
      if (idx < f.span[0] || idx > f.span[1] || f.net === (region.net || "") && !(f.ck === "hole" && f.plated === false)) continue;
      const plane = f.planeHole && planeIds.has(region.polygon);
      if (!plane) askOf(points, f);
      if (f.planeHole && (plane || holes)) askOf(points, f.planeHole);
      if (points.tired()) yield way;
    }
  }
  const holeCells = (K, CR) => CR.some(r => K.clearanceLimit(r, "poly", "hole") > 0);
  const pairKey = (polygon, obj, v) => polygon + "|" + obj + (v.what === "Hole clearance" ? "|hole" : "");
  function* steps(doc, defs, rules, o = {}) {
    const t0 = Date.now(), K = R()?.kit, out = [], cap = o.limit ?? 2000;
    if (!K || !P()?.contours || doc?.kind !== "pcb") return {violations: out, checked: 0, ms: 0};
    const regions = (o.regions || WaffleCopper.regions(doc)).filter(r => poured(r) && (!o.polygons || o.polygons.has(r.polygon)));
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
    settings(K, C, o.polygons ? [...polygons.values()].filter(p => o.polygons.has(p.id)) : polygons.values(), emit);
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
    const {reach, cell, gcell} = distances(K, zero ? [] : CR, planeReach);
    const F = zero ? [] : cleared(K, doc, defs);
    // Features by box in a coarse grid, so each region visits its neighbourhood only.
    const fgrid = new Map(), fk = (x, y) => x * 73856093 ^ y * 19349663;
    F.forEach((f, n) => { for (let x = Math.floor(f.box[0] / cell); x <= Math.floor(f.box[2] / cell); x++) for (let y = Math.floor(f.box[1] / cell); y <= Math.floor(f.box[3] / cell); y++) { const k = fk(x, y); let l = fgrid.get(k); if (!l) fgrid.set(k, l = []); l.push(n); } });
    const ties = zero ? null : G.WaffleNetTies?.drcTies?.(doc, defs) || null, best = new Map();
    let checked = 0, work = 0;
    const grid = zero ? null : edgeTable(gcell), holes = holeCells(K, CR);
    yield {part: true};
    for (const region of regions) {
      const idx = K.copperIndex(region.layer);
      if (idx == null) continue;
      let rings;
      try { rings = P().contours(region); } catch { continue; }
      if (!rings?.length) continue;
      // Still count the same readable copper regions and yield between them.
      if (zero) { checked++; yield {region}; continue; }
      const pour = pourOf(region), b = region.bounds, seen = new Set(), way = {region, part: true};
      grid.read(rings);
      yield way;
      for (let x = Math.floor((b[0] - reach) / cell); x <= Math.floor((b[2] + reach) / cell); x++) for (let y = Math.floor((b[1] - reach) / cell); y <= Math.floor((b[3] + reach) / cell); y++)
        for (const n of fgrid.get(fk(x, y)) || []) seen.add(n);
      yield* ask(grid.points, K, planeIds, holes, region, idx, [...seen].map(n => F[n]), way);
      yield* grid.prepare(way);
      yield way;
      for (const n of seen) {
        const f = F[n], v = pair(K, C, ties, planeIds, reach, region, idx, pour, rings, grid, f, polygons);
        if (v === null) continue;
        if (++work % 64 === 0) yield way;   // a large region takes many slices
        if (!v) continue;
        const key = pairKey(region.polygon, f.obj, v), prev = best.get(key);
        if (!prev || v.actual < prev.actual) best.set(key, v);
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
  //   board    the board's objects at that position (WaffleSpatial.boardObjects), of which the objects near changed
  //            copper are asked. Without it the session keeps its own.
  // A run re-checks the copper objects of the changed items, of the items the scope table names
  // (rules.js membership), the objects within the rule's reach of copper that changed
  // (WafflePCBPours.copperChange) and every finding of a polygon whose regions were replaced,
  // against the regions near them (edgeTable, reachOf). Anything else or anything unknown (a first run,
  // other inputs, rules, polygons, a scope answer of all) is a full run.
  // The session is updated only when a run completes, so an abandoned run changes nothing; a run
  // reads the board as it was when it started.
  // Objects are keyed by item and rank among the item's copper objects (steps(): the object index),
  // and findings are ordered as steps() orders them: by their first violating region, then the first
  // grid cell of that region's scan holding the object, then the object's place on the board.
  // Each run has tables of its own for the copper it reads (edgeTable, reachOf), and none outlives it.
  function session() {
    // looks: the comparisons the last completed run made with boxes, edges and points, and of points in order, before
    // it measured a gap (tests).
    let st = null, looks = 0;
    const cellsOf = (box, cell) => [Math.floor(box[0] / cell), Math.floor(box[1] / cell), Math.floor(box[2] / cell), Math.floor(box[3] / cell)];
    // Copper object records by item (an item's copper objects are consecutive); null when an id repeats (keys
    // would collide). A record holds what places it: its net (null: an unplated hole, checked against every
    // net), its layers and its box, and the feature until its run ends. A run makes the records it reads, and the
    // session keeps those of its findings.
    function records(K, doc, defs, items, features, project) {
      const byItem = new Map();
      const add = (id, F) => {
        if (byItem.has(id)) return false;
        let obj = null, rank = -1;
        byItem.set(id, F.map((f, seq) => {
          if (f.obj !== obj) { obj = f.obj; rank++; }
          return {id, ref: id + "#" + rank, seq, f, net: f.ck === "hole" && f.plated === false ? null : f.net, span: f.span, box: f.box};
        }));
        return true;
      };
      if (features) {
        for (const item of items || doc.items) { const F = clearedOf(doc, defs, item, features, project); if (F.length && !add(item.id, F)) return null; }
        return byItem;
      }
      const F = cleared(K, doc, defs, items);
      for (let from = 0, to = 0; from < F.length; from = to) {
        while (to < F.length && F[to].id === F[from].id) to++;
        if (!add(F[from].id, F.slice(from, to))) return null;
      }
      return byItem;
    }
    // Whether a box of the board's objects holds an object's copper; one it does not hold is asked of every query.
    // (To 1e-6 mm: a finding is short of its clearance by more than EPS, ten times that, so its box is found.)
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
      const source = WaffleCopper.regions(doc);
      const keepPours = held && !S.outside.pours && st.read.source === source && st.read.n === source.length;
      const all = keepPours ? st.pours : source.slice(), regions = keepPours ? st.read.regions : all.filter(poured);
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
      settings(K, C, polygons.values(), v => out.push(v));
      if (!regions.length) { st = null; return done(0, "full"); }
      // An internal plane's own clearance is part of the search distance (as steps()).
      const planeIds = new Set();
      let planeReach = 0;
      for (const p of polygons.values()) if (p.powerPlane) {
        planeIds.add(p.id);
        if (Number.isFinite(p.clearance)) planeReach = Math.max(planeReach, p.clearance);
      }
      const {reach, cell, gcell} = distances(K, CR, planeReach);
      const keepTies = held && !kinds.has("part") && !S.outside.library;
      const ties = keepTies ? st.read.ties : G.WaffleNetTies?.drcTies?.(doc, defs) || null;
      const rulesSig = held && !S.outside.any && st.read.rules === rules ? st.rulesSig : JSON.stringify(rules);
      // (A polygon's copperBasis, the record of the copper a refill made, which Repour All writes, is no
      // input of the check: the regions it records are compared below.)
      const polySig = keepPolygons && st.read.polygons === board && !st.read.regions.length === !regions.length ? st.polySig :
        JSON.stringify([...polygons.values()].map(G.WafflePackedBoard.plain), (k, v) => k === "copperBasis" ? undefined : v);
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
      const inputs = K.boardInputs(doc, defs, {key: o.key, layers: o.board?.layers}), moved = st?.inputs && K.inputMoved(st.inputs, inputs);
      const same = !!st && st.doc === doc && o.key != null && !moved && st.rulesSig === rulesSig &&
        st.polySig === polySig && st.reach === reach && st.planes === planeIds.size > 0 && ids instanceof Set && !st.cold && !o.board === !!st.own && narrow;
      const copper = same ? all === st.pours ? {changes: [], same: true} : P().copperChange?.(st.pours, all) : null;
      // Why this run is a full one (reported with its result).
      const why = copper ? null : !st ? "first run" : st.cold ? "the run that builds the index" : st.doc !== doc ? "another board" :
        o.key == null ? "board dependencies changed" : moved ? moved + " changed" : st.rulesSig !== rulesSig ? "rules changed" : st.polySig !== polySig ? "polygons changed" :
        st.reach !== reach || st.planes !== planeIds.size > 0 ? "clearance reach changed" : !(ids instanceof Set) ? "change history unavailable" :
        scope.all ? "rule scopes: " + scope.why : !narrow ? "a rule scope names a pour" : !same ? "the board's objects from another reader" : "poured copper replaced";
      // Everything a run reads is taken when it starts (the regions, the extracted objects, the board
      // order), so its result is the board's at its journal position o.seq even when the board changes
      // while it runs (a refill landing during the run): the next run continues from there. The board
      // order is the online engine's at this position (o.board, which the session does not keep), else the
      // last run's, brought to this position by the summary (the journal says whether the other objects
      // kept their places), else read from the board.
      let order = o.board?.order || null;
      if (!order && same && S && st.own) { order = st.own.order; order.follow(S.objects, o.journal.orderedItemChanges?.(doc, st.cursor.seq, id => order.has(id)) ?? null); }
      else order ??= G.WaffleSpatial.boardOrder(doc);
      const index = order.ranks(), itemIndex = id => index.get(id) ?? -1;
      const scanOrder = (a, b) => a.cx - b.cx || a.cy - b.cy || (a.rec.id === b.rec.id ? 0 : itemIndex(a.rec.id) - itemIndex(b.rec.id)) || a.rec.seq - b.rec.seq;
      const holes = holeCells(K, CR), table = edgeTable(gcell), areas = reachOf(gcell);
      let listed = 0, work = 0;
      // The records of a list whose boxes meet a box: of many, by an index, for every region asks.
      const finder = list => {
        if (list.length > 64) { const at = G.WaffleSpatial.create(list, rec => rec.box, cell); return q => at.query(q); }
        return q => (listed += list.length, list).filter(({box}) => !(box[0] > q[2] || box[2] < q[0] || box[1] > q[3] || box[3] < q[1]));
      };
      // One region against the feature records near it (find) in the region's scan order (steps(): cells by x
      // then y, then the board order), with all of the region's edges (full) or those around them.
      function* region(r, find, full, found) {
        const idx = K.copperIndex(r.layer);
        if (idx == null) return false;
        const b = r.bounds, rx0 = Math.floor((b[0] - reach) / cell), ry0 = Math.floor((b[1] - reach) / cell);
        const near = find([b[0] - reach, b[1] - reach, b[2] + reach, b[3] + reach]);
        // An online re-check reads only the regions near what it re-checks.
        if (!full && !near.length) return false;
        let copper;
        try { copper = full ? P().contours(r) : G.WaffleGeometry.pouredCopper(P(), r); } catch { return false; }
        if (full && !copper?.length) return false;
        if (!near.length) return true;
        // (pair() measures no copper of the region's own net or of another layer: it is not sorted either)
        const order = near.filter(rec => rec.net !== (r.net || "") && idx >= rec.span[0] && idx <= rec.span[1]).map(rec => { const c = cellsOf(rec.box, cell); return {rec, cx: Math.max(c[0], rx0), cy: Math.max(c[1], ry0)}; }).sort(scanOrder);
        if (!order.length) return true;
        if (!full) {
          areas.start();
          // (a barrel wider than its land is a record of its own: ordered())
          for (const {rec} of order) areas.add(rec.box, reach);
        }
        const pour = pourOf(r), before = areas.looks, rings = full ? table.read(copper) : table.read(copper, areas.ready()), way = {region: r, part: true};
        // (a re-check of many small regions does not give way at each)
        if (table.points.tired(areas.looks - before) || full) yield way;
        yield* ask(table.points, K, planeIds, holes, r, idx, order.map(e => e.rec.f), way);
        yield* table.prepare(way);
        if (full) yield way;
        for (const e of order) {
          const v = pair(K, C, ties, planeIds, reach, r, idx, pour, rings, table, e.rec.f, polygons);
          if (v === null) continue;
          if (++work % 64 === 0) yield way;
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
        // (found: the items with every object found by an earlier box, of a Repour All's many)
        const found = new Set();
        for (const {layer, boxes} of copper.changes) {
          const idx = K.copperIndex(layer);
          if (idx == null) continue;   // (region() measures nothing there)
          for (const box of boxes) {
            const q = [box[0] - reach, box[1] - reach, box[2] + reach, box[3] + reach];
            // (of a part of many pads, those near the change alone: the others need no measuring again)
            const hit = rec => idx >= rec.span[0] && idx <= rec.span[1] &&
              !(rec.box[0] > q[2] || rec.box[2] < q[0] || rec.box[1] > q[3] || rec.box[3] < q[1]);
            for (const id of [...board.near(q), ...st.loose]) {
              if (found.has(id)) continue;
              // (a track on another layer has no copper here: its records are not made)
              const item = order.get(id), on = item?.kind === "track" ? K.copperIndex(item.layer) : null;
              if (on != null && on !== idx) continue;
              let every = true;
              for (const rec of recordsOf(id)) if (hit(rec)) again.add(rec.ref); else every = false;
              if (every) found.add(id);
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
        for (const e of st.entries.values()) if (replaced.has(e.polygon)) again.add(e.rec.ref);
        // (Changed copper is a polygon's whose regions changed; were it ever another's, its objects are
        // checked against every region.)
        if (!replaced.size && again.size) { for (const ref of again) refs.add(ref); again.clear(); }
        for (const ref of refs) again.delete(ref);
        const recsOf = set => [...new Set([...set].map(ref => ref.slice(0, ref.lastIndexOf("#"))))].flatMap(id => recordsOf(id).filter(rec => set.has(rec.ref)));
        const recs = recsOf(refs), both = again.size ? recs.concat(recsOf(again)) : recs;
        objects = both.length;
        const fresh = new Map();
        yield {part: true};
        if (both.length) {
          const any = finder(both), changed = recs === both ? any : recs.length ? finder(recs) : null;
          for (const r of regions) {
            const find = replaced.has(r.polygon) ? any : changed;
            if (find && (yield* region(r, find, false, note(fresh, r)))) checked++;
          }
        }
        // Commit (no yield from here on): the edited objects' boxes, findings in steps() order.
        const {loose} = st;
        if (!o.board) own = st.own;
        for (const id of ids) {
          const list = made.get(id);
          own?.set(id, list.length ? around(list) : undefined);
          if (list.length && !holds(board.box(id), list)) loose.add(id);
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
        const recs = [...byItem0.values()].flat(), entries = new Map(), find = finder(recs);
        objects = recs.length;
        yield {part: true};
        for (const r of regions) {
          if (yield* region(r, find, true, note(entries, r))) checked++;
          yield {region: r};
        }
        const loose = new Set(), boxes = new Map();
        if (st) for (const [id, list] of byItem0) { if (!o.board) boxes.set(id, around(list)); else if (!holds(o.board.box(id), list)) loose.add(id); }
        if (st && !o.board) own = G.WaffleSpatial.boardObjects(order, boxes);
        next = {loose, entries};
      } else {
        // Item ids repeat: the plain check, no session.
        st = null;
        const r = yield* steps(doc, defs, rules, {project: o.project, limit: cap, compiled: C});
        return {...r, mode: "full"};
      }
      looks = areas.looks + table.points.looks + listed;
      for (const e of next.entries.values()) { e.rec.f = null; if (out.length < cap) out.push(e.v); }
      // The first completed run of a session keeps its journal position and nothing else: a board that
      // is opened and only looked at holds no earlier copper. The next run is then a full one that keeps its
      // findings, so every later edit is re-checked incrementally.
      const read = {source, n: source.length, regions, polygons: board, ties, rules, position: positions};
      st = st ? {doc, defs, inputs, seq: o.seq ?? null, cursor, rulesSig, polySig, reach, planes: planeIds.size > 0, pours: all, own, read, ...next} :
        {cold: true, seq: o.seq ?? null, cursor};
      return {...done(checked, mode), objects, ...(why && mode === "full" && {why})};
    }
    return {steps: run, reset() { st = null; }, looks: () => looks, since: () => st?.seq ?? null,
      size: () => st && !st.cold ? {items: st.own?.size() ?? 0, findings: st.entries.size} : null};
  }

  return Object.freeze({TYPE, TITLE, verify, steps, session, gapTo, inside, pointTable, edgeGrid});
})();
