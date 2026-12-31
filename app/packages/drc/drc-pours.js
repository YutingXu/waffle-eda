"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (typeof require === "function") {
  if (!globalThis.Waffle) require("../../kernel/model/model.js");
  if (!globalThis.WaffleSpatial) require("../../kernel/model/spatial.js");
  if (!globalThis.WaffleSignals) require("../../kernel/model/signals.js");
  if (!globalThis.WaffleNetTies) require("../../kernel/model/net-ties.js");
  if (!globalThis.WafflePCBPours) require("../../kernel/geometry/pcb-pours.js");
  if (!globalThis.WaffleViaStack) require("../pcb-stackup/viastack.js");
  if (!globalThis.WaffleRooms) require("../pcb-editing/rooms.js");
  if (!globalThis.WaffleComponentClasses) require("../pcb-editing/component-classes.js");
  if (!globalThis.WafflePCBDraw) require("../pcb-editing/pcb-draw.js");
  if (!globalThis.WaffleVectorize) require("../../shared/geometry-graphics/vectorize.js");
  if (!globalThis.WaffleNoteFields) require("../../kernel/records/note-fields.js");
  if (!globalThis.WaffleCalculationIntent) require("../calculations/calculation-intent.js");
  if (!globalThis.WaffleCalculationCore) require("../calculations/calculation-core.js");
  if (!globalThis.WaffleQueryFields) require("../query/query-fields.js");
  if (!globalThis.WafflePCBText) require("../pcb-editing/pcb-text.js");
  if (!globalThis.WafflePCBTextRich) require("../pcb-editing/pcb-text-rich.js");
  if (!globalThis.WaffleSchAppearance) require("../schematic-authoring/sch-appearance.js");
  if (!globalThis.WaffleRules) require("./rules.js");
  if (!globalThis.WaffleProjectRules) require("../../kernel/records/project-rules.js");
}
// The rule check of poured copper: every region of the board's copper (a pour's, or an imported one with no pour)
// against all other copper, other regions, keep-outs and the board's edge. The rules engine (rules.js drc) checks
// everything else and leaves these rule types to this check for poured copper (rules.js pourChecks). The regions are
// those WaffleCopper gives: a pour that is deleted, shelved or a cutout has none. A pour that needs a fill is checked
// by the copper it has.
//
//   WaffleDRCPours.verify(doc, defs, rules, {project, regions?, types?, limit}) → {violations, checked, ms}
//                               (limit: findings listed of each rule, 2000 unless given)
//   WaffleDRCPours.steps(...)   the same as a generator for idle slices (a yield after setup, after each
//                               region's edge index, every 64 features and every SLICE operations; no step is
//                               long on a 25k board)
//   WaffleDRCPours.session()    online: steps() re-checking only what changed since its last run (below);
//                               its result adds {mode, objects, why}: "full" or "incremental", the copper
//                               objects it checked, and why a full run was one
// Violations have DRC's shape and poured: true, the copper's layer and the nets of both sides (subject.nets). id is the
// pour's; copper without one is named by copper (whose()), which stays as it is over refills and saving, so that a
// waiver finds it again (regions: true: a finding between two regions, one of them without a pour). By rule type:
//   - Clearance ("pourClearance"): copper of another net closer to a region than the rule asks, or in it, another region
//     included; a polygon whose own clearance is below the rule (the pour engine keeps the polygon's own, so its fill is
//     then wrong wherever it is tight); a drilled object's barrel closer than the rule's hole cell (Poly-Hole), where one
//     is authored; a drill the pour clears as a hole (unplated, with no land, or a back-drill) closer than the rule's
//     Poly-Hole gap, from poured copper of any net but a plated hole's own. An internal plane (powerPlane) holds a drilled object of
//     another net to its own clearance (the source's Plane Clearance) from the barrel, and the copper filled before it
//     to the same, not to the rule;
//   - Clearance ("clearance"): poured copper in a keep-out for copper on its layer;
//   - Short-Circuit ("short"): copper of another net touching a region, and copper of no net, poured or not, that joins nets
//     through a region (what the board's objects join without one is connectivity's to report);
//   - Board Outline Clearance ("boardOutlineClearance"): a region nearer to the outline or a board cutout than the rule
//     asks, or off the board. An internal plane that has an edge distance of its own is held to that.
// It runs lazily in idle slices after a refill (drc-view.js, through a session) and
// always in full before outputs (fab-outputs.js), which report what it finds. What it needs loaded is NEEDS: it throws
// without one of them, and each loader names them (app/lazy.js WaffleRules, diff-worker.js and, for the MCP server and
// the workers that scripts/bundle-worker.py lists, mcp/board_runner.py "drc-pours"; tests/checks/drc-hosts.cjs compares them).
globalThis.WaffleDRCPours = (() => {
  const G = globalThis, R = () => G.WaffleRules, P = () => G.WafflePCBPours;
  const TYPE = "pourClearance", TITLE = "Pour Clearance";
  // The modules that the check, or what it reads of the rules engine, takes a part of its answer from; and the one that
  // holds the Single "\" negation preference, by which the rules engine letters copper text in the same whole check.
  const NEEDS = Object.freeze(["Waffle", "WaffleLayers", "WafflePackedBoard", "WaffleBase64", "WaffleCopper", "WaffleGeometry", "WaffleGeometryCurves", "WaffleSpatial", "WaffleBoardShape",
    "WaffleSignals", "WaffleNetTies", "WafflePCBPours", "WaffleStackup", "WaffleViaStack", "WaffleRooms", "WaffleComponentClasses", "WafflePCBAppearance", "WaffleResolvedLand", "WaffleLandContours",
    "WafflePCBDraw", "WaffleStrokeFont", "WaffleVectorize", "WaffleNoteFields", "WaffleCalculationIntent", "WaffleCalculationCore", "WaffleQueryFields", "WafflePCBText", "WafflePCBTextRich", "WaffleSchAppearance", "WaffleDesignQueryRecord", "WaffleRules", "WaffleProjectRules"]);
  function loaded() {
    const absent = NEEDS.filter(name => !G[name]);
    if (absent.length) throw Error("Poured copper cannot be checked: " + absent.join(", ") + (absent.length > 1 ? " are" : " is") + " not loaded.");
  }
  // How much a check does to find which of its points lie in copper before it gives way: points taken and put in order,
  // rings and edges read, points tested. One count for all regions of a run, so many small ones make no step each.
  const SLICE = 1 << 16;

  // ---------------------------------------------------------------- geometry
  const inside=(x,y,rings)=>rings.reduce((odd,ring)=>odd!==G.WaffleGeometry.inFlatRing(x,y,ring),false);
  // The edges of a region near what is checked, in the shared grid (WaffleGeometry.boxGrid, on typed arrays) for
  // neighbour queries, and the check's own points for containment (pointTable). A run fills one table for each region
  // in turn (what it held before is gone), so a check of many regions makes no list, key or box for an edge.
  // read(rings) takes every edge; read(copper, near) those whose cells meet the cells of `near` (reachOf), inside
  // whose boxes alone a query then finds every edge. The points of all features to be measured are given first (points.add),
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
  // gapTo's numbers while it measures one feature: the gap found, its place, a bore's nearest axis point, a point of
  // copper (borePlace, copperPoint).
  const M = new Float64Array(7), GAP = 0, AX = 1, AY = 2, FX = 3, FY = 4, CX = 5, CY = 6, Q = [0, 0], CLEAR = Object.freeze({d: Infinity, at: null});
  // Takes a gap and its place in place of those in M: the nearer and, of equally near ones, the place of the least x,
  // then y (rules.js rank), never the first one found, which would depend on the grid.
  function closer(d, x, y) {
    if (d < M[GAP] || d === M[GAP] && (x < M[AX] || x === M[AX] && y < M[AY])) { M[GAP] = d; M[AX] = x; M[AY] = y; }
  }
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
    M[CX] = fx + nx * r; M[CY] = fy + ny * r;
  }
  // The points gapTo asks a region's copper about for a feature, into the region's table.
  function askOf(points, f) {
    for (const p of f.pieces || [f]) { copperPoint(p); points.add(M[CX], M[CY]); }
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
    M[CX] = c[k][0]; M[CY] = c[k][1];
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
          if (d <= M[GAP]) {
            const x = first ? ax : bx, y = first ? ay : by, off = boreGap(p, x, y);
            borePlace(p, x, y, off, (p.bore + off) / 2);
            closer(d, M[CX], M[CY]);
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
        if (!(d <= M[GAP])) continue;
        const x = end === 1 ? px : end === 2 ? qx : end === 3 ? ax : end === 4 ? bx : nearest[1], y = end === 1 ? py : end === 2 ? qy : end === 3 ? ay : end === 4 ? by : nearest[2];
        closer(d, (x + nearest[1]) / 2, (y + nearest[2]) / 2);
      }
    };
    const pieces = f.pieces, count = pieces ? pieces.length : 1;
    for (let k = 0; k < count; k++) {
      p = pieces ? pieces[k] : f;
      // Copper of the feature inside the poured area, or the area inside the feature.
      copperPoint(p);
      const x = M[CX], y = M[CY];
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

  // Which of two places of poured regions is reported (rules.js rank), as closer().
  const FAR = Object.freeze({d: Infinity, at: null, first: 0, second: 0});
  const nearer = (best, d, at) => { const place = {d, at, first: 0, second: 0}; return R().kit.rank(place, best) < 0 ? place : best; };
  // The gap between two poured regions, as {d, at} (at: null where they are need apart or more): one with its rings and
  // edge grid, the other's copper (geometry.js pouredCopper) read within area (boxes): what is nearer elsewhere
  // may be missed. Two whose edges do not meet overlap only where one holds the other.
  function pouredGap(rings, grid, copper, need, area) {
    const {closestSegments} = G.WaffleGeometry, first = copper.first, x = rings[0][0], y = rings[0][1];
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
  // unplated hole, one that may have no land on a layer to carry it, or a back-drill), each after its object's copper, in
  // board order.
  // A hole has the spans of its object's copper (LANDS: its lands, and its wall where it has none), whose own finding
  // covers it; BORED marks unplated holes that extend past a land on a layer so the hole is still checked there.
  const LANDS = new WeakMap(), BORED = new WeakMap();
  function ordered(copper, all, bores) {
    if (!all.length && !bores.length) return copper;
    const out = [], holes = all.filter(h => !(h.ring > 0) || h.what === "Pad" && (h.item.stackMode || WaffleLayers.index(h.item.layer) >= 0)), lands = new Map(), holeByObj = new Map();
    for (const h of holes) { const l = []; LANDS.set(h, l); lands.set(h.obj, l); if (!holeByObj.has(h.obj)) holeByObj.set(h.obj, h); }
    for (const f of copper) if (f.kind === "pad" || f.kind === "via") lands.get(f.obj)?.push(f.span);
    const drilled = [];
    for (const b of bores) {
      if (b.backdrill) { LANDS.set(b, []); lands.get(b.obj)?.push(b.span); drilled.push(b); }
      else { const h = holeByObj.get(b.obj); if (h) { let l = BORED.get(h); if (!l) BORED.set(h, l = []); l.push(b.span); } }
    }
    if (drilled.length) { holes.push(...drilled); holes.sort((a, b) => a.obj - b.obj); }
    let k = 0;
    for (const f of copper) { while (k < holes.length && holes[k].obj < f.obj) out.push(holes[k++]); out.push(f); }
    while (k < holes.length) out.push(holes[k++]);
    return out;
  }
  function cleared(K, doc, defs, items, project) {
    const g = K.extract(doc, defs, {planeHoles: true, silk: false, lists: false, project, ...(items && {items})});
    return ordered(g.copper, g.holes, g.bores);
  }
  // One item's, from a thread's feature table (WaffleRules.kit.featureTable); kept as long as the table's entry.
  const CLEARED = new WeakMap();
  function clearedOf(doc, defs, item, features, project) {
    const e = features.of(doc, defs, item, project);
    let list = CLEARED.get(e);
    if (!list) CLEARED.set(e, list = ordered(e.copper, e.holes, e.bores));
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
  // Whether a rule of one of them has a scope that cannot be read yet, as the page is loading the query compiler.
  const waiting = (C, on) => Object.keys(on).some(t => C.waiting.has(t));
  // The bounds of records.
  const around = recs => recs.reduce((b, {box}) => [Math.min(b[0], box[0]), Math.min(b[1], box[1]), Math.max(b[2], box[2]), Math.max(b[3], box[3])], [Infinity, Infinity, -Infinity, -Infinity]);
  // The item of an object's ref (records()).
  const itemOf = ref => ref.slice(0, ref.lastIndexOf("#"));
  const polygonsOf = doc => new Map(G.WafflePackedBoard.ofKind(doc.items, "polygon").map(i => [i.id, i]));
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
        return {id, ref: key + "#" + rank, seq, f, net: f.ck === "hole" && f.plated === false ? null : f.net, span: f.span, box: f.box, ...(f.plated === false && {unplated: true}), ...(f.kind === "text" && {text: true})};
      }));
    };
    if (on.clearance || on.short) {
      if (features) for (const item of items || doc.items) { const F = clearedOf(doc, defs, item, features, project); if (F.length) add(item.id, F); }
      else {
        const F = cleared(K, doc, defs, items, project);
        for (let from = 0, to = 0; from < F.length; from = to) {
          while (to < F.length && F[to].id === F[from].id) to++;
          add(F[from].id, F.slice(from, to));
        }
      }
    }
    const D = G.WafflePCBDraw;
    if (on.clearance) D.boardKeepouts(items ? {...doc, items} : doc, defs).forEach(keepout => {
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
    const turn = r => (turns ??= new Map(P().pourOrder({items: [...polygons.values()]}).map((p, k) => [p.id, k]))).get(r.polygon) ?? -1;
    const planeGap = (a, b) => { const own = planeOf(turn(a) > turn(b) ? a : b)?.clearance; return Number.isFinite(own) && own >= 0 ? own : null; };
    return {pourOf, planeOf, planeGap, label, about};
  }
  // What a fact's finding is about: a pour (a region, of copper without one) and an object, a hole apart from its land.
  const keyOf = ({region: r, rec, v}) => (rec.other ? [whose(r), whose(rec.other)].sort().join("|") : whose(r) + "|" + (rec.edge ? EDGE : rec.ref)) + (v?.what === "Hole clearance" ? "|hole" : "");
  const tooNear = (K, C, r, rule, other, title, what, g, need, more) => g.d + K.EPS >= C.least(need) ? null : {type: TYPE, typeTitle: TITLE, ruleId: rule.id, ruleName: rule.name,
    ...G.Waffle.about({id: r.polygon}, other, what === "Hole clearance" ? "hole" : ""), title, what, actual: g.d, required: need, limit: "min", at: g.at, otherAt: g.at, net: r.net, ...more};
  // The gap a rule asks of a region from an object, as the pour engine keeps it: from the wall of a plated hole that no land
  // covers the gap for such a wall (rules.js wallGap).
  const wallNeed = (K, rule, f) => K.wallGap(rule, {kind: K.clearanceSubject(f).kind});
  const pourGap = (K, rule, f) => f.wall ? wallNeed(K, rule, f) : K.clearanceGap(rule, "poly", f.ck);
  // The gap from the barrel of a drilled object beside that from its land, as the pour engine cuts it: the rule's hole cell
  // (Poly-Hole), where it has one and that reaches past the land; the wall's where a part of it is past the land (exposed in
  // rules.js, the last piece).
  const barrelNeed = (K, rule, f) => f.exposed ? wallNeed(K, rule, f) : f.planeHole ? K.clearanceLimit(rule, "poly", "hole") ?? 0 : 0;
  // The gap of an internal plane from a drill through it: its own clearance (Altium's Plane Clearance, imported as the
  // polygon's), else the rule's from a hole; a clearance that is only a minimum raises that, but for a rule that replaces
  // others (polygon-pour.js clearanceFor).
  function planeNeed(K, rule, {clearance, clearanceMode}) {
    const own = Number.isFinite(clearance) && clearance >= 0 ? clearance : null, least = clearanceMode === "minimum";
    if (own != null && !least) return own;
    const gap = K.clearanceGap(rule, "poly", "hole");
    return least && !rule.replaces ? Math.max(gap, own ?? 0) : gap;
  }
  // Whether the board region of a drilled object lacks the layer (rules.js extract).
  const absent = (f, layer) => f.here?.includes(WaffleLayers.keyed(layer)) === false;
  // The layers a rule by layer finds the hole or wall of an object on, as the pour does (spanOf in polygon-pour.js): idx alone
  // where the hole has a land there (landed) of one apart from the others, or the wall of a plated one is there and the
  // region lacks the layer; else every layer it is drilled through.
  function spanAt(K, s, f, idx, landed) {
    const own = K.layerSpan(s.item, f.parent), apart = own?.[0] === own?.[1] || WaffleLayers.landsApart(s.item, f.here ?? null);
    return landed && apart ? [idx, idx] : WaffleLayers.holeSpan(s.item, f.parent) ?? f.span;
  }
  // The drill of an object as a rule's scopes are asked about it by the pour: at its own middle, whichever land or wall was met.
  function barrelOf(K, f, idx, landed) {
    const s = K.clearanceSubject(f), {at, core, radius, box} = f.planeHole;
    return {...s, ck: "hole", at, layer: s.item?.layer || null, span: spanAt(K, s, f, idx, landed), pieces: undefined, core, radius, box};
  }
  // A land without the part of the wall past it (exposed in rules.js, the last piece), which has a gap of its own.
  function landOnly(f) {
    const pieces = f.pieces.slice(0, -1), box = f.box.map((_, k) => Math[k < 2 ? "min" : "max"](...pieces.map(q => q.box[k])));
    return {...f, pieces, box};
  }
  // The object as the pour asks about it: the hole that a back-drill left of a plated one (the copper of its net is gone
  // there) as one of no net, but where the region lacks the layer; a land of a drilled pad as on its pad's layer, by name.
  function askedAs(K, f, idx, layer, landed, net) {
    const s = K.clearanceSubject(f);
    if (f.ck !== "hole") return f.kind === "pad" && f.item.drill > 0 ? {...s, layer: s.item.layer || null} : f;
    const plated = f.plated !== false || f.backdrill, lacks = plated && absent(f, layer), span = spanAt(K, s, f, idx, landed || lacks);
    return !plated || lacks && (!f.backdrill || f.net !== net) ? {...s, span} : {...s, net: "", span};
  }
  // A polygon's own clearance below the rule: its fill keeps less than the rule asks everywhere it is tight.
  function ownClearances(K, C, polygons) {
    const out = [];
    for (const p of polygons.values()) {
      // An internal plane's clearance is the source's Plane Clearance, not a Clearance rule value (against()), and a
      // least clearance only raises the rule's.
      if (!(Number.isFinite(p.clearance) && p.clearance > 0) || p.clearanceMode === "minimum" || p.cutout || p.shelved || p.keepout || p.powerPlane) continue;
      const idx = K.copperIndex(p.layer); if (idx == null) continue;
      const r = C.clearanceRule(K.copperSubject(p, null, "polygon"), {imagined: true, net: "\u0000other", span: [idx, idx], kind: "track", ck: "track", layer: p.layer}); if (!r) continue;
      const need = K.clearanceGap(r, "poly", "track");
      if (p.clearance + K.EPS < C.least(need)) out.push(Waffle.units.record({type: TYPE, typeTitle: TITLE, ruleId: r.id, ruleName: r.name, id: p.id, what: "Polygon clearance",
        title: ["Polygon " + (p.name || named(p.net)) + " (" + p.layer + ") clearance ", p.clearance, " is below the rule"], actual: p.clearance, required: need, limit: "min", at: p.points?.[0] || null,
        poured: true, layer: p.layer, subject: {nets: [p.net].filter(Boolean)}}, "title"));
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
    // Text letters share one ref for clearance deduplication, but each stroke or glyph conducts only where it touches another.
    const isCopper = rec => !rec.edge && !rec.f.keepout && rec.f.ck !== "hole";
    const nodeOf = (rec, idx) => rec.unplated ? rec.ref + "@" + idx : rec.text ? rec.ref + "#" + rec.seq : rec.ref;
    const nodeAt = ({region, rec}) => nodeOf(rec, K.copperIndex(region.layer));
    let layers = null;
    function meeting(ref, idx, seq, source) {
      layers ??= G.WaffleStackup.copperLayers(doc, defs).map(K.copperIndex);
      const own = source.of(ref).filter(rec => isCopper(rec) && (!rec.unplated || within(idx, rec)) && (seq == null || rec.seq === seq)), meets = new Map();
      for (const a of own) for (const b of source.near(near(a.box))) {
        if (b.ref === ref && (seq == null || b.seq === seq) || !isCopper(b) || ties && ties.skip(a.f, b.f)) continue;
        const on = layers.filter(l => within(l, a) && within(l, b) && (!a.unplated || l === idx));
        if (!on.length || K.pieceGap(a.f, b.f, 2 * CONTACT).d > CONTACT) continue;
        for (const l of b.net || !b.unplated ? [on[0]] : on) meets.set(nodeOf(b, l), {node: nodeOf(b, l), ref: b.ref, idx: l, seq: b.text ? b.seq : null, id: b.id, net: b.net, label: b.f.label});
      }
      return {id: own[0]?.id, box: near(around(own)), meets: [...meets.values()].sort((a, b) => a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : (a.seq ?? -1) - (b.seq ?? -1) || a.idx - b.idx)};
    }
    return function* (touches, source, kept = new Map()) {
      const runs = new Map(), links = new Map();
      let work = 0;
      for (const e of touches) if (!runs.has(nodeAt(e))) {
        const run = {nets: new Map()}, queue = [{node: nodeAt(e), ref: e.rec.ref, idx: K.copperIndex(e.region.layer), seq: e.rec.text ? e.rec.seq : null}];
        runs.set(queue[0].node, run);
        for (const {node, ref, idx, seq} of queue) {
          const link = kept.get(node) || meeting(ref, idx, seq, source);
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
  // What a run of the check reads copper with: the tables that hold one region after another (none outlives the run).
  // reach, cell, gcell: checker()'s; planeOf: naming()'s; holes: some Clearance rule has a hole cell.
  function reader({reach, cell, gcell, planeOf, holes}) {
    const table = edgeTable(gcell), areas = reachOf(gcell), {points} = table;
    let listed = 0;
    // The records of a list whose boxes meet a box: of many, by an index, for every region asks.
    const finder = list => {
      if (list.length > 64) { const at = G.WaffleSpatial.create(list, rec => rec.box, cell); return q => at.query(q); }
      return q => (listed += list.length, list).filter(({box}) => !(box[0] > q[2] || box[2] < q[0] || box[1] > q[3] || box[3] < q[1]));
    };
    // A region's rings, a step at a time, for measuring it against records (list) and other regions (others, their
    // copper): its edges into the table, and the answers for the points gapTo() and pouredGap() ask it about. near:
    // null for all of the region's copper, else the boxes, beside those of the records, that the edges are read near.
    function* read(r, copper, list, others, near, way) {
      if (near) {
        areas.start();
        for (const {box} of list) areas.add(box, reach);
        for (const box of near) areas.add(box, 0);
      }
      const before = areas.looks, rings = near ? table.read(copper, areas.ready()) : table.read(copper);
      // (a re-check of many small regions does not give way at each)
      if (points.tired(areas.looks - before) || !near) yield way;
      points.start();
      for (const {f} of list) {
        if (f.keepout) continue;
        const plane = f.planeHole && planeOf(r);
        if (!plane) askOf(points, f);
        if (f.planeHole && (plane || holes)) askOf(points, f.planeHole);
        if (points.tired()) yield way;
      }
      for (const {first} of others) points.add(first[0], first[1]);
      yield* table.prepare(way);
      if (!near) yield way;
      return rings;
    }
    return {table, finder, read, looks: () => areas.looks + points.looks + listed};
  }
  // How far a region's neighbours are searched, and the cells of the objects and of the copper's edges. asked: [rule, the
  // most it asks]; own: the distances of the internal planes. The cells go by the rules that hold for every object: a wide
  // rule for a few objects does not make them coarse for all.
  function distances(K, asked, own) {
    const most = list => Math.max(2 * CONTACT, ...own, ...list.map(([, gap]) => gap)), usual = most(asked.filter(([r]) => K.allScope(r.scope) && K.allScope(r.scope2)));
    return {reach: most(asked), cell: Math.max(1, usual * 4), gcell: Math.max(.5, usual * 2)};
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
    const {reach, cell, gcell} = distances(K, [...on.clearance ? rules("clearance").map(r => [r, K.clearanceMax(r)]) : [], ...edges ? rules("boardOutlineClearance").map(r => [r, r.gap]) : []], own);
    const grown = (b, d = reach) => [b[0] - d, b[1] - d, b[2] + d, b[3] + d];
    const scoped = rules("clearance").some(r => !K.allScope(r.scope) || !K.allScope(r.scope2));
    const ties = G.WaffleNetTies.drcTies(doc, defs), places = new Map(regions.map((r, k) => [r, k]));
    const {pourOf, planeOf, planeGap, label, about} = naming(K, polygons);
    const edgeRecords = (edges?.features || []).map((f, k) => ({id: null, ref: EDGE + "#" + k, seq: k, f, edge: true, net: null, span: [0, 127], box: f.box}));
    const {larger, placeOf, contacts} = placing(K, places);
    const {table, finder, read, looks} = reader({reach, cell, gcell, planeOf, holes: on.clearance && rules("clearance").some(r => K.clearanceLimit(r, "poly", "hole") > 0)});
    let byBox = null, work = 0;
    const near = box => (byBox ??= G.WaffleSpatial.create(regions, r => r.bounds, cell)).query(box);
    const partners = r => (on.clearance || on.short) && readable(r) ? near(grown(r.bounds)).filter(o => o !== r && K.copperIndex(o.layer) === K.copperIndex(r.layer) &&
      (o.polygon == null || o.polygon !== r.polygon) && ((o.net || "") !== (r.net || "") || on.short && !o.net) && readable(o)) : NONE;

    // A poured region against one object: found(fact) for a gap below the Clearance rule and for a contact with
    // copper of another net. A hole's violation (what "Hole clearance") is kept apart from its land's (keyOf()).
    function against(r, idx, rings, rec, found) {
      const {f} = rec, b = r.bounds, net = r.net || "", hole = f.ck === "hole", pour = pourOf(r);
      if (idx < f.span[0] || idx > f.span[1] || ties && !f.backdrill && ties.skip(pour, f)) return false;
      // (landed: here, or drawn here where the region lacks the layer. The land's finding covers a hole of another net unless it extends past the land.)
      const landed = hole ? LANDS.get(f).some(s => s[0] <= idx && idx <= s[1]) : !f.wall || absent(f, r.layer);
      if (hole && landed && !f.backdrill && !BORED.get(f)?.some(s => s[0] <= idx && idx <= s[1]) && f.net !== net) return false;
      if (f.box[0] > b[2] + reach || f.box[2] < b[0] - reach || f.box[1] > b[3] + reach || f.box[3] < b[1] - reach) return false;
      // A drilled object passing through an internal plane has no land there: the plane keeps its clearance from the
      // barrel, as the pour engine cuts it. The Clearance rule's cells for pads and vias govern positive pours, not planes.
      const plane = f.planeHole ? planeOf(r) : null, wall = f.exposed && !plane, land = wall ? landOnly(f) : f, foreign = on.clearance && rec.net !== net;
      const drilled = foreign && f.planeHole && scoped ? C.clearanceRule(pour, barrelOf(K, f, idx, landed)) : null;
      const rule = !foreign ? null : f.planeHole && scoped && (plane || f.wall) ? drilled : C.clearanceRule(pour, scoped ? askedAs(K, land, idx, r.layer, landed, net) : f);
      const by = scoped && f.planeHole ? drilled : rule, touches = on.short && !hole;
      if (!rule && !by && !touches) return false;
      const need = !rule ? 0 : plane ? planeNeed(K, rule, plane) : pourGap(K, rule, f);
      const violation = (g, need, what, by = rule) => tooNear(K, C, r, by, f, label(r) + " ↔ " + f.label + (what !== "Hole clearance" ? "" : f.backdrill ? " back-drill" : " hole"), what, g, need,
        {otherAt: f.at || g.at, ...about(r, [r.net, f.net])});
      // (Of a land and the wall past it the nearer is the one reported, the land where they are as near.)
      const measure = (what, need) => gapTo(what, rings, table, touches ? Math.max(C.least(need), 2 * CONTACT) : C.least(need));
      const g = measure(plane ? f.planeHole : land, need);
      const v = rule && violation(g, need, plane ? "Plane clearance" : hole || f.wall ? "Hole clearance" : "Pour clearance");
      const holeNeed = !by || plane || hole || v && !wall ? 0 : barrelNeed(K, by, f);
      const h = wall || holeNeed > need + K.EPS ? measure(f.planeHole, holeNeed) : null, w = h && by && violation(h, holeNeed, "Hole clearance", by);
      const worst = v && !(w && h.d < g.d - K.EPS) ? v : w, met = g.d <= CONTACT ? g : wall && h.d <= CONTACT ? h : null;
      if (worst) found({v: worst});
      if (touches && met) found({touch: met.at, label: f.label});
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
    const edgeFinding = (r, rule, title, g, need) => tooNear(K, C, r, rule, null, label(r) + title, "Board edge", g, need, {type: "boardOutlineClearance", typeTitle: R().types.boardOutlineClearance.title, ...about(r)});
    function nearEdge(r, rings, rec, found) {
      const rule = edgeRule(r), need = rule ? edgeNeed(r, rule) : 0;
      if (!(need > 0)) return false;
      const g = gapTo(rec.f, rings, table, need), v = g.d + edges.slack < C.least(need) && edgeFinding(r, rule, " ↔ " + rec.f.label, g, need);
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
    function between(r, idx, rings, {other, area}, copper, found) {
      const a = pourOf(r), b = pourOf(other), sameNet = (r.net || "") === (other.net || "");
      const rule = on.clearance && !sameNet ? C.clearanceRule(a, b) : null, plane = rule && planeGap(r, other), need = rule ? plane ?? K.clearanceGap(rule, "poly", "poly") : 0;
      if (!rule && !on.short) return;
      const g = pouredGap(rings, table, copper, Math.max(C.least(need), on.short ? 2 * CONTACT : 0), area || [grown(r.bounds)]);
      if (!g.at) return;
      const [x, y] = whose(r) < whose(other) ? [r, other] : [other, r];
      const v = rule && tooNear(K, C, x, rule, {id: y.polygon}, label(x) + " ↔ " + label(y), plane == null ? "Pour clearance" : "Plane clearance", g, need,
        {...about(x, [x.net, y.net]), ...(x.polygon == null || y.polygon == null) && {copper: [x, y].filter(r => r.polygon == null).map(whose).join(" "), regions: true}});
      if (v) found({v});
      if (on.short && g.d <= CONTACT) found({touch: g.at});
    }
    // One region against the records near it (find) in the region's scan order (its cells by x then y, then the board
    // order) and against other regions (pairs), with all of the region's edges (whole) or those around what it is
    // measured against. Gives whether the region holds copper that was read.
    function* region(r, find, pairs, facts, whole) {
      const idx = K.copperIndex(r.layer);
      if (idx == null) return false;
      const b = r.bounds, rx0 = Math.floor((b[0] - reach) / cell), ry0 = Math.floor((b[1] - reach) / cell);
      const met = find ? find(grown(b)) : NONE;
      // An online re-check reads only the regions near what it re-checks.
      if (!whole && !met.length && !pairs.length || !readable(r)) return false;
      const list = met.filter(({net, span}) => (net !== (r.net || "") || on.short && !net) && idx >= span[0] && idx <= span[1]);
      const copper = whole ? P().contours(r) : G.WaffleGeometry.pouredCopper(P(), r);
      if (!list.length && !pairs.length) return true;
      // (each let go once compared: it holds the rings read of it)
      const others = pairs.map(({other}) => G.WaffleGeometry.pouredCopper(P(), other)), way = {region: r, part: true};
      const rings = yield* read(r, copper, list, others, whole ? null : pairs.flatMap(({other, area}) => area || [grown(other.bounds)]), way);
      const order = list.map(rec => ({region: r, rec, cx: Math.max(Math.floor(rec.box[0] / cell), rx0), cy: Math.max(Math.floor(rec.box[1] / cell), ry0)})).sort(scanOrder);
      const keep = e => x => facts.push({...e, ...x});
      let feature = null;
      for (const e of order) {
        const found = keep(e), {rec} = e;
        const measured = rec.edge ? nearEdge(r, rings, rec, found) : rec.f.keepout ? inKeepout(r, feature ??= rec.f.draw.pouredFeature(r), rec, found) : against(r, idx, rings, rec, found);
        if (measured && ++work % 64 === 0) yield way;   // a large region takes many slices
      }
      for (const pair of pairs) {
        const [region, other] = whose(r) < whose(pair.other) ? [r, pair.other] : [pair.other, r];
        between(r, idx, rings, pair, others.shift(), keep({region, rec: {other}, cx: LAST, cy: LAST}));
        yield way;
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
      const list = [...recs.values()].flat().concat(edgeRecords), find = finder(list);
      let checked = 0;
      yield {part: true};
      for (const r of regions) {
        outside(r, facts);
        if (yield* region(r, find, partners(r).filter(o => larger(r, o) > 0).map(other => ({other})), facts, true)) checked++;
        yield {region: r};
      }
      return {checked, ...yield* joined(facts, {of: ref => recs.get(itemOf(ref)).filter(rec => rec.ref === ref), near: find})};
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
    return {reach, cell, gcell, edgeRecords, grown, near, partners, larger, region, outside, all, joined, findings, places, finder, looks};
  }
  // The findings listed of those found: up to `limit` of each rule, as the rules engine lists its own (rules.js drc),
  // so that many of one rule leave out none of another's.
  function listed(found, limit) {
    const cap = limit ?? 2000, counts = new Map();
    return found.filter(({ruleId}) => { const n = (counts.get(ruleId) || 0) + 1; counts.set(ruleId, n); return n <= cap; });
  }
  function* steps(doc, defs, rules, o = {}) {
    const t0 = Date.now(), facts = [];
    let out = [];
    const done = (checked, more) => ({violations: out, checked, ms: Date.now() - t0, ...more});
    if (doc?.kind !== "pcb") return done(0);
    loaded();
    const K = R().kit, polygons = polygonsOf(doc), regions = pouredOf(o.regions || WaffleCopper.regions(doc));
    if (!regions.length && !polygons.size) return done(0);
    const C = o.compiled ?? R().compiled(doc, {rules, defs, project: o.project, ...(o.journal && {store: o.journal})}), on = judged(C, o.types);
    if (waiting(C, on)) return done(0, {pending: true});
    const order = G.WaffleSpatial.boardOrder(doc).ranks();
    const check = checker(K, C, doc, defs, {regions, polygons, on, project: o.project, index: id => order.get(id) ?? -1});
    const {checked, runOf} = regions.length && Object.values(on).some(Boolean) ? yield* check.all(records(K, doc, defs, on, null, null, o.project), facts) : {checked: 0};
    const found = check.findings(facts, runOf);
    // (batch DRC counts these with the rest of each rule's findings: drc.js)
    if (o.onViolation) found.forEach(v => o.onViolation(v)); else out = listed(found, o.limit);
    return done(checked);
  }
  function verify(doc, defs, rules, o = {}) { const it = steps(doc, defs, rules, o); let r = it.next(); while (!r.done) r = it.next(); return r.value; }

  // ---------------------------------------------------------------- online: one session per board
  // session().steps(doc, defs, rules, {project, journal, key, seq}) gives what steps() gives, the same
  // violations in the same order, re-checking only what an edit can have changed:
  //   journal  the journal of the board (the change journal, or a worker's mirror). The session reads the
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
  // against the regions near them (edgeTable, reachOf), and replaced regions against the poured copper near what
  // changed of either (pairsOf). Anything else or anything unknown (a first run,
  // other inputs, rules, polygons, a scope answer of all) is a full run.
  // The session is updated only when a run completes, so an abandoned run changes nothing; a run
  // reads the board as it was when it started.
  // Objects are keyed by item and rank among the item's copper objects (steps(): the object index),
  // and findings are ordered as steps() orders them: by their first violating region, then the first
  // grid cell of that region's scan holding the object, then the object's place on the board.
  // Each run has tables of its own for the copper it reads (edgeTable, reachOf), and none outlives it.
  // Board items whose copper text shows a field of an edited item (WaffleNoteFields.shownNames), or any field after
  // another document changed: their plotted ink can move with no edit of the item itself.
  function fieldTexts(doc, S, env, holder) {
    const F = G.WaffleNoteFields, E = G.WaffleEditSummary;
    if (!F || !S || !E) return [];
    const every = !!S.outside?.documents, names = new Set();
    if (!every) for (const o of S.objects.values()) for (const side of [o.was, o.now]) if (side) for (const n of F.namesOf(side.item)) names.add(n);
    if (!every && !names.size) return [];
    const X = (holder.shown ??= E.index({keys: (item, doc, defs, add) => { for (const n of F.shownNames(item, defs, doc)) add(n); }, outside: o => o.library})).read(doc, env);
    return [...new Set([...every ? X.lists.keys() : names].flatMap(n => X.get(n)).map(item => item.id))];
  }
  function session() {
    // looks: the comparisons the last completed run made with boxes, edges and points, and of points in order, before
    // it measured a gap (tests).
    let st = null, looks = 0;
    const holder = {};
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
        // (the pairs compared whole are put first)
        if (!list.some(p => p.other === other)) list.push({other, area});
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
      const t0 = Date.now();
      let out = [];
      const done = (checked, mode) => ({violations: out, checked, ms: Date.now() - t0, mode});
      if (doc?.kind !== "pcb") { st = null; return done(0, "full"); }
      loaded();
      const K = R().kit;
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
      const cursor = env ? S?.cursor ?? E.cursor(doc, env) : null, here = S ?? (cursor && E.of(doc, cursor, env));
      const C = here?.compiled({rules}) ?? R().compiled(doc, {rules, defs, project: o.project, ...(o.journal && {store: o.journal})});
      // The rules that can change a finding, including those their predicates depend on.
      const on = judged(C, o.types), SCOPES = Object.keys(on).filter(t => on[t]), types = SCOPES.join();
      if (waiting(C, on)) return {...done(0, "full"), pending: true};
      let order = o.board?.order || null, ranks = null;
      const check = checker(K, C, doc, defs, {regions, polygons, on, project: o.project, index: id => ranks.get(id) ?? -1}), {reach} = check;
      if (!regions.length || !SCOPES.length) { st = null; out = listed(check.findings([]), o.limit); return done(0, "full"); }
      const rulesSig = held && !S.outside.any && st.read.rules === rules ? st.rulesSig : JSON.stringify(rules);
      // (A polygon's copperBasis, the record of the copper a refill made, which Repour All writes, is no
      // input of the check: the regions it records are compared below.)
      const polySig = keepPolygons && st.read.polygons === polygons ? st.polySig :
        JSON.stringify([...polygons.values()].map(G.WafflePackedBoard.plain), (k, v) => k === "copperBasis" ? undefined : v);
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
      const copper = same ? all === st.pours ? {changes: [], same: true} : P().copperChange(st.pours, all) : null;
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
        // (An unedited item a scope let in or out, or a text whose shown field changed, is re-checked against every region.)
        const shown = fieldTexts(doc, S, env, holder), touched = shown.length ? new Set([...ids, ...shown]) : ids;
        for (const id of touched) for (const rec of recordsOf(id, changes.items?.get(id) ?? order.get(id) ?? null)) refs.add(rec.ref);
        for (const id of named) if (!touched.has(id)) for (const rec of recordsOf(id)) refs.add(rec.ref);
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
        const any = both.length ? check.finder(both) : null, changed = recs === both ? any : recs.length ? check.finder(recs) : null;
        for (const r of regions) {
          const find = replaced.has(r.polygon) ? any : changed, compared = pairs.get(r) || NONE;
          if (!before.has(r)) check.outside(r, facts);
          if ((find || compared.length) && (yield* check.region(r, find, compared, facts, false))) checked++;
        }
        for (const e of st.facts) if (!touched.has(e.rec.id) && !refs.has(e.rec.ref) && !(again.has(e.rec.ref) && replaced.has(e.region.polygon)) &&
          check.places.has(e.region) && (!e.rec.other || check.places.has(e.rec.other))) facts.push(e);
        // The contacts of copper of no net stand where neither side was edited and nothing edited is near. (An edited
        // object is found where it is now: the board's boxes of a session of its own are brought up to date below.)
        const edited = G.WaffleSpatial.create([...touched].flatMap(id => made.get(id)), rec => rec.box, check.cell);
        const stand = [...st.links].filter(([, {id, box, meets}]) => !touched.has(id) && !meets.some(m => touched.has(m.id)) && !edited.query(box).length);
        ({runOf, links} = yield* check.joined(facts, {of: ref => recordsOf(itemOf(ref)).filter(rec => rec.ref === ref),
          near: box => [...new Set([...board.near(box), ...st.loose].flatMap(id => recordsOf(id)).filter(rec => G.WaffleSpatial.overlaps(rec.box, box)).concat(edited.query(box)))]}, new Map(stand)));
        // Commit (no yield from here on): the edited objects' boxes, findings in steps() order.
        const {loose} = st;
        if (!o.board) own = st.own;
        for (const id of touched) {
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
        if (byItem.repeats) { out = listed(check.findings(facts, runOf), o.limit); st = null; return {...done(checked, mode), objects, why: "objects share an id"}; }
      }
      looks = check.looks();
      out = listed(check.findings(facts, runOf), o.limit);
      for (const e of facts) e.rec.f = null;
      // The first completed run of a session keeps its journal position and nothing else: a board that
      // is opened and only looked at holds no earlier copper. The next run is then a full one that keeps its
      // findings, so every later edit is re-checked incrementally.
      const read = {source, n: source.length, regions, polygons, rules};
      st = st ? {doc, defs, inputs, seq: o.seq ?? null, cursor, rulesSig, polySig, types, reach, pours: all, own, read, facts, links, ...next} :
        {cold: true, seq: o.seq ?? null, cursor};
      return {...done(checked, mode), objects, ...(why && mode === "full" && {why})};
    }
    return {steps: run, reset() { st = null; }, looks: () => looks, since: () => st?.seq ?? null,
      size: () => st && !st.cold ? {items: st.own?.size() ?? 0, findings: st.facts.length} : null};
  }

  return Object.freeze({TYPE, TITLE, NEEDS, verify, steps, session, gapTo, inside, pointTable, edgeGrid});
})();
