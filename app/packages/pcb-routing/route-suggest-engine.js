"use strict";

if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// Route Suggestions engine: "autocomplete for copper". Given a connection (two terminals of one
// net) it returns a few legal completions, best first, each with its metrics and the reasons it
// looks the way it does. Pure model code (no DOM): route-suggest-worker.js runs it off the main
// thread, tests and MCP (suggest_route) run it directly.
//
// Legality comes from the interactive router's world and exact checks (WaffleRouter.core): a
// conservative multi-layer grid (cells blocked by the exact clearance of every feature plus the
// cell's half diagonal), an A* search whose cost model carries the soft preferences (layer and
// direction preferences, via cost, corners, spacing, learned habits), then the router's corner
// optimiser and an exact audit of every track segment and via. Rules decide widths, via styles,
// clearances, corner style, routing layers and via spans (HDI); habits only weigh legal choices.
//
//   suggest(board, defs, query, options) -> {ok, alternatives:[alt], reason?, ms, stats}
//   query: {net, from:[x,y], to:[x,y], fromLayer?, toLayer?, weights?, bias?, length?, pair?, shove?}
//   alt:   {kind, label, legs:[{layer, width, points}], vias:[{x, y, diameter, drill, fromLayer?, toLayer?, parts?, extra?}],
//           modify:[{id, points}|{id, x, y}], length, vias count (viaCount), bends, layers, cost, reasons:[text], tuned?}
//   toPlan(alt, {upTo, makeId})  -> {add, modify, remove} edit plan (WaffleRouter.apply)
//   steps(alt) -> accept points (bends and vias) for partial accept; prefix(alt, k) -> the part up to step k
globalThis.WaffleRouteSuggestEngine = (() => {
  const VERSION = 1;
  const now = typeof performance !== "undefined" && performance.now ? () => performance.now()
    : typeof preciseTime === "function" ? () => preciseTime() * 1000 : () => Date.now();
  const finite = v => typeof v === "number" && Number.isFinite(v);
  const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const RT = () => globalThis.WaffleRouter;

  // Cost-model weights (mm of track equivalent). Tuned on the evaluation harness
  // (tests/pcb/route-suggest-eval.cjs, 23 human-routed connections): the
  // baseline {via:3, turn45:0.1, turn90:0.4, dir:0, near:0, layer:0} scored 1.60 (layer agreement
  // 0.59, via match 0.39, distance to the human path 2.01 mm); these weights with learned habits
  // score 1.85 (0.57, 0.61, 1.72 mm). DRC 0 and every connection found in both.
  const WEIGHTS = Object.freeze({
    via: 4.0,        // one via, in mm of track
    turn45: 0.25,    // a 45° bend
    turn90: 1.2,     // a 90° bend (45° corner style); 90° style uses turn45 for its bends
    dir: 0.35,       // extra cost per mm against a layer's preferred direction
    near: 0.08,      // per mm of track that hugs an obstacle (keeps spacing where there is room)
    layer: 0.6,      // learned layer preference strength (per mm, scaled by how unpreferred)
    inner: 0.04,     // per mm on inner layers when nothing else decides
    exit: 0.5,       // first step not along the learned pad exit axis
    fan: 1.5,        // via placed inward of the start component when the user fans outward
    epsilon: 1.15    // weighted A* (bounded suboptimality, much faster)
  });

  // ------------------------------------------------------------------ world
  // Delegates to WaffleRouter.world so WaffleRouter.invalidate(board) always invalidates suggestions too.
  function world(board, defs, o = {}) {
    const R = RT();
    if (o.world) return o.world;
    const opts = {project: o.project, revision: o.revision};
    if (o.rules !== undefined) opts.rules = o.rules;
    if (o.holes !== undefined) opts.holes = !!o.holes;
    else if (o.rules && typeof o.rules.holes === "boolean") opts.holes = o.rules.holes;
    return R.world(board, defs, opts);
  }

  // Routing layers for a net: copper layers less planes and the Routing Layers rule's exclusions.
  function routingLayers(board, defs, rules, net, at) {
    return RT().routingLayers(board, defs, rules, net, at);
  }

  // ------------------------------------------------------------------ grid
  // The grid search's and raster's arrays, kept between suggestions: the suggestion grid is capped
  // (maxCells), so they stay small and avoid per-hover TypedArray churn.
  const scratch = {S: 0, gridCap: 0, tmpCap: 0, blocked: null, near: null, viaFree: null, tmp: null, singleMul: new Float64Array(1), singleDir: new Int8Array(1)};

  function ensureGridBuffers(N, L) {
    const cap = N * L;
    if (cap > scratch.gridCap) {
      scratch.gridCap = cap;
      scratch.blocked = new Uint8Array(cap);
      scratch.near = new Uint8Array(cap);
      scratch.viaFree = new Uint8Array(cap);
    }
    if (N > scratch.tmpCap) {
      scratch.tmpCap = N;
      scratch.tmp = new Uint8Array(N);
    }
  }

  // Exact closed-form lower bound on dir-weighted octilinear/orthogonal distance for (dx, dy).
  // For wDir <= 1.41, sqrt(2)*(1 + 0.5*wDir) lies strictly between (1 + wDir) and (2 + wDir),
  // so using min(dx, dy) diagonal steps is globally optimal on any layer.
  function minDirLen(dx, dy, pref, wDir, ortho) {
    if (ortho) return dx * (pref === 2 ? 1 + wDir : 1) + dy * (pref === 1 ? 1 + wDir : 1);
    if (!pref || wDir <= 0 || wDir > 1.41) return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
    const mn = Math.min(dx, dy), mx = Math.max(dx, dy), straight = mx - mn;
    const along = (pref === 1 && dx >= dy) || (pref === 2 && dy >= dx);
    return straight * (along ? 1 : 1 + wDir) + mn * Math.SQRT2 * (1 + wDir * 0.5);
  }

  // Exact cost of a 1- or 2-segment direct connector on layer `l` under cost parameters `P`.
  function directCost(pts, P, l) {
    const mul = P.layerMul[l], pref = P.dirPref[l], wDir = P.dir;
    let cost = 0;
    for (let i = 1; i < pts.length; i++) {
      const dx = Math.abs(pts[i][0] - pts[i - 1][0]), dy = Math.abs(pts[i][1] - pts[i - 1][1]);
      const L = Math.hypot(dx, dy);
      if (L < 1e-9) continue;
      let step = L * mul;
      if (pref && wDir > 0) {
        const horiz = dy < 1e-6, vert = dx < 1e-6;
        const along = pref === 1 ? horiz : vert;
        if (!along) step *= 1 + (!horiz && !vert ? wDir * 0.5 : wDir);
      }
      cost += step;
    }
    if (pts.length > 2) cost += P.turn[1];
    if (P.exitAxis && pts.length >= 2) {
      const ux = pts[1][0] - pts[0][0], uy = pts[1][1] - pts[0][1], uL = Math.hypot(ux, uy);
      if (uL > 1e-9 && Math.abs(ux * P.exitAxis[0] + uy * P.exitAxis[1]) < 0.9 * uL) cost += P.exit;
    }
    return cost;
  }

  // Lazy conservative raster of one query window: each layer's track mask and the via masks are
  // stamped only when a search actually needs them, reusing scratch TypedArrays.
  function createGrid(W, rules, q, layers, widths, via, box, pitch, hints, startLs, goalLs) {
    const lane = q.pair ? (q.pair.gap + q.pair.width) / 2 : 0;
    const R = RT(), C = R.core, L = layers.length;
    const [x0, y0, x1, y1] = box;
    const nx = Math.max(2, Math.ceil((x1 - x0) / pitch) + 1), ny = Math.max(2, Math.ceil((y1 - y0) / pitch) + 1), N = nx * ny;
    ensureGridBuffers(N, L);
    const blocked = scratch.blocked.subarray(0, N * L);
    const near = scratch.near.subarray(0, N * L);
    const viaFree = L > 1 ? scratch.viaFree.subarray(0, N * L) : null;
    const tmp = scratch.tmp.subarray(0, N);
    const netId = W.netIds.has(q.net) ? W.netIds.get(q.net) : q.net ? 1e9 : C.NONET;
    const pairId = q.pair && W.netIds.has(q.pair.partner) ? W.netIds.get(q.pair.partner) : -99;
    const pairOpts = q.pair ? {net2: pairId, net2Name: q.pair.partner} : null;
    const ctxs = new Array(L), exact = new Array(L);
    const trackReady = new Uint8Array(L);
    const startSet = new Set(startLs), goalSet = new Set(goalLs);
    const grid = {x0, y0, x1, y1, pitch, nx, ny};
    const cellOf = p => Math.max(0, Math.min(ny - 1, Math.round((p[1] - y0) / pitch))) * nx + Math.max(0, Math.min(nx - 1, Math.round((p[0] - x0) / pitch)));
    const sCell = cellOf(q.from), gCell = cellOf(q.to);
    let offReady = false, off = null, viasReady = false, extraViaGrid = null, stampCalls = 0;

    function ensureCtx(l) {
      if (!ctxs[l]) {
        // 2 nm of extra half width: optimised paths keep a margin for the 1 nm rounding of stored points.
        ctxs[l] = C.makeContext(W, rules, {layer: layers[l], hw: widths[l] / 2 + 2e-6, lane, net: netId, netName: q.net || "", base: "45", dirs: 8, ...pairOpts});
        exact[l] = C.makeContext(W, rules, {layer: layers[l], hw: widths[l] / 2, lane, net: netId, netName: q.net || "", base: "45", dirs: 8, ...pairOpts});
      }
      return ctxs[l];
    }
    function ensureOff() {
      if (!offReady) { offReady = true; off = C.offArea(W, null, x0, y0, pitch, nx, ny); }
      return off;
    }
    function escapeOne(p, cell, l) {
      const r = 2, cx = cell % nx, cy = (cell - cx) / nx, ex = exact[l], baseOff = l * N;
      blocked[baseOff + cell] = 0;
      for (let y = Math.max(0, cy - r); y <= Math.min(ny - 1, cy + r); y++) for (let x = Math.max(0, cx - r); x <= Math.min(nx - 1, cx + r); x++) {
        if (y * nx + x === cell) continue;
        // Cells next to the terminal are decided exactly: the path's first run goes straight from it.
        const c = [x0 + x * pitch, y0 + y * pitch];
        blocked[baseOff + y * nx + x] = legClear(W, ex, null, [[p[0], p[1]], c]) ? 0 : 1;
      }
    }
    function ensureTrack(l) {
      if (trackReady[l]) return;
      trackReady[l] = 1;
      const ctx = ensureCtx(l), baseOff = l * N;
      blocked.fill(0, baseOff, baseOff + N);
      near.fill(0, baseOff, baseOff + N);
      tmp.fill(0);
      C.stampCells(W, ctx, C.layerIndex(layers[l]), "track", grid, 0, tmp, 1, 1);
      stampCalls++;
      for (let i = 0; i < N; i++) {
        const v = tmp[i];
        if (v) { if (v === 1) blocked[baseOff + i] = 1; else if (v === 2) near[baseOff + i] = 1; }
      }
      const o = ensureOff();
      if (o) for (let i = 0; i < N; i++) if (o[i]) blocked[baseOff + i] = 1;
      if (startSet.has(l)) escapeOne(q.from, sCell, l);
      if (goalSet.has(l)) escapeOne(q.to, gCell, l);
    }
    function ensureVias() {
      if (viasReady) return;
      viasReady = true;
      for (let l = 0; l < L; l++) ensureTrack(l);
      if (!viaFree) return;
      viaFree.fill(1);
      for (let l = 0; l < L; l++) {
        C.stampCells(W, ctxs[l], C.layerIndex(layers[l]), "via", grid, via.diameter / 2 - widths[l] / 2, viaFree.subarray(l * N, (l + 1) * N), 0);
        stampCalls++;
      }
      // Rasterize intermediate copper layers spanned by at least one (a, b) via span so unspanned HDI layers are skipped.
      extraViaGrid = C.rasterViaLayers(W, rules, {
        layers, x0, y0, x1, y1, nx, ny, pitch,
        net: q.net || "", netId, via, margin: 2e-6, hints,
        extraOnly: true, invert: true, ...pairOpts
      });
      G.extraViaGrid = extraViaGrid;
      G.extraViaLayers = extraViaGrid ? extraViaGrid.extra : [];
      const o = ensureOff();
      if (o) for (let i = 0; i < N; i++) if (o[i]) for (let l = 0; l < L; l++) viaFree[l * N + i] = 0;
      // No vias in the terminal pads unless asked.
      if (!q.viaInPad) {
        const maxClr = Math.max(0.1, rules.maxClearance?.() ?? rules.clearance(q.net || "", "", layers[0]));
        const rad = via.diameter / 2 + maxClr + 0.05;
        for (const p of [q.from, q.to]) {
          const r = Math.ceil(rad / pitch), c = cellOf(p), cx = c % nx, cy = (c - cx) / nx;
          for (let y = Math.max(0, cy - r); y <= Math.min(ny - 1, cy + r); y++) for (let x = Math.max(0, cx - r); x <= Math.min(nx - 1, cx + r); x++)
            if (Math.hypot((x - cx) * pitch, (y - cy) * pitch) < rad) for (let l = 0; l < L; l++) viaFree[l * N + y * nx + x] = 0;
        }
      }
    }
    function searchLayer(P, l) {
      ensureTrack(l);
      const baseOff = l * N;
      const G1 = {nx, ny, N, L: 1, pitch, x0, y0, blocked: blocked.subarray(baseOff, baseOff + N), near: near.subarray(baseOff, baseOff + N)};
      scratch.singleMul[0] = P.layerMul[l];
      scratch.singleDir[0] = P.dirPref[l];
      const P1 = {...P, layerMul: scratch.singleMul, dirPref: scratch.singleDir, viaOK: null};
      const res = C.gridSearch(G1, P1, {cell: sCell, layers: [0]}, {cell: gCell, layers: [0]}, scratch);
      if (res.states && l !== 0) { for (let i = 0; i < res.states.length; i++) res.states[i] += baseOff; }
      return res;
    }
    const G = {nx, ny, N, L, x0, y0, x1, y1, pitch, blocked, near, viaFree, extraViaLayers: [], extraViaGrid: null, ctxs, exact, netId, layers, widths, sCell, gCell,
      ensureCtx, ensureTrack, ensureVias, searchLayer, get stampCalls() { return stampCalls; }};
    return G;
  }

  // Exact lower bound on dir-weighted multi-layer distance when every layer has a preferred axis.
  function minMultiDirLen(dx, dy, P, ortho) {
    if (ortho) return dx + dy;
    if (P.dir > 0 && P.dir <= 0.82 && P.dirPref.every(p => p !== 0)) {
      const mn = Math.min(dx, dy), mx = Math.max(dx, dy);
      return (mx - mn) + mn * Math.SQRT2 * (1 + P.dir * 0.5);
    }
    return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
  }

  // Exact lower bound on any grid path leaving tightBox when fullBox is strictly wider on that side.
  function outsideGridBound(G, fullBox, P, minLayerMul, ortho) {
    const sx = G.sCell % G.nx, sy = (G.sCell - sx) / G.nx;
    const gx = G.gCell % G.nx, gy = (G.gCell - gx) / G.nx;
    const dxG = Math.abs(gx - sx) * G.pitch, dyG = Math.abs(gy - sy) * G.pitch;
    let lb = Infinity;
    if (G.x0 > fullBox[0] + 1e-6) {
      const m = (Math.min(sx, gx) + 1) * G.pitch;
      lb = Math.min(lb, minMultiDirLen(dxG + 2 * m, dyG, P, ortho) * minLayerMul);
    }
    if (G.x1 < fullBox[2] - 1e-6) {
      const m = (G.nx - Math.max(sx, gx)) * G.pitch;
      lb = Math.min(lb, minMultiDirLen(dxG + 2 * m, dyG, P, ortho) * minLayerMul);
    }
    if (G.y0 > fullBox[1] + 1e-6) {
      const m = (Math.min(sy, gy) + 1) * G.pitch;
      lb = Math.min(lb, minMultiDirLen(dxG, dyG + 2 * m, P, ortho) * minLayerMul);
    }
    if (G.y1 < fullBox[3] - 1e-6) {
      const m = (G.ny - Math.max(sy, gy)) * G.pitch;
      lb = Math.min(lb, minMultiDirLen(dxG, dyG + 2 * m, P, ortho) * minLayerMul);
    }
    return lb;
  }

  // Try direct 1- or 2-segment connectors on common layers before building any raster grid.
  // Returns a provably optimal route only when exact-clear, wide-clear (no `near` penalty), and
  // its exact cost beats every other common layer and every multi-layer via lower bound.
  function directSuggest(W, rules, C, q, layers, widths, netId, base, ortho, corner, P0, common, pitch, viaLB) {
    if (!common.length || base === "any") return null;
    const dx = Math.abs(q.to[0] - q.from[0]), dy = Math.abs(q.to[1] - q.from[1]);
    if (dx < 1e-6 && dy < 1e-6) return null;
    const minTurn = (dx < 1e-6 || dy < 1e-6 || (!ortho && Math.abs(dx - dy) < 1e-6)) ? 0 : P0.turn[1];
    const layerLB = l => minDirLen(dx, dy, P0.dirPref[l], P0.dir, ortho) * P0.layerMul[l] + minTurn;
    const ordered = common.slice().sort((a, b) => layerLB(a) - layerLB(b));
    const minCommonLB = layerLB(ordered[0]);
    if (minCommonLB > viaLB + 1e-6) return null;
    const nearPad = pitch * (1 + Math.SQRT1_2);
    let best = null;
    for (const l of ordered) {
      const lb = layerLB(l);
      if (best && best.cost <= lb + 1e-6) break;
      if (lb > minCommonLB + 1e-6) break;
      const ex = C.makeContext(W, rules, {layer: layers[l], hw: widths[l] / 2, net: netId, netName: q.net || "", base: "45", dirs: 8});
      const wide = P0.near > 0 ? C.makeContext(W, rules, {layer: layers[l], hw: widths[l] / 2 + nearPad, net: netId, netName: q.net || "", base: "45", dirs: 8}) : null;
      for (const bend of [false, true]) {
        const raw = C.connector([q.from[0], q.from[1]], [q.to[0], q.to[1]], base, bend);
        const pts = raw.map((p, i) => i === 0 || i === raw.length - 1 ? [p[0], p[1]] : [C.round6(p[0]), C.round6(p[1])]);
        const c = directCost(pts, P0, l);
        if (c > minCommonLB + 1e-6 || c > viaLB + 1e-6) continue;
        if (best && c >= best.cost - 1e-9) continue;
        if (!legClear(W, ex, null, pts)) continue;
        if (wide && C.pathHit(wide, pts, true)) continue;
        best = {l, pts, cost: c};
      }
    }
    if (!best) return null;
    return {kind: "best", label: "Suggested", legs: [{layer: layers[best.l], l: best.l, width: widths[best.l], points: best.pts}], vias: [], modify: [], corner};
  }

  // ------------------------------------------------------------------ geometry helpers
  function bends(pts) {
    let n = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const a = Math.atan2(pts[i][1] - pts[i - 1][1], pts[i][0] - pts[i - 1][0]), b = Math.atan2(pts[i + 1][1] - pts[i][1], pts[i + 1][0] - pts[i][0]);
      let t = Math.abs(b - a); if (t > Math.PI) t = 2 * Math.PI - t;
      if (t > 0.05) n++;
    }
    return n;
  }
  const {pointSegmentDistanceSquared, polylineLength, polylineDistance} = globalThis.WaffleGeometry;
  const pathLength = polylineLength;
  // Exact audit of one track polyline on its layer (router clearance + outline).
  function legClear(W, ctx, G, pts) {
    const C = RT().core;
    if (C.pathHit(ctx, pts, true)) return false;
    for (const p of pts) if (!C.insideOutline(W, p[0], p[1])) return false;
    return true;
  }
  function norm(a, b) { const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1; return [-dy / L, dx / L]; }

  // Length tuning on the ghost: trombone meanders on the longest straight segments until the
  // extra length is reached, each meander checked exactly. Returns the tuned points or null.
  function tune(ctx, W, G, pts, extra, hw, ortho = false) {
    if (!(extra > 0.05)) return pts;
    const C = RT().core;
    let out = pts.map(p => [p[0], p[1]]), need = extra;
    const gap = Math.max(2 * hw + (ctx.clr[C.NONET + C.NET0] || 0.2), 4 * hw);
    for (let pass = 0; pass < 6 && need > 0.05; pass++) {
      let best = -1, bestL = 0;
      for (let i = 1; i < out.length; i++) { const L = dist(out[i - 1], out[i]); if (L > bestL) { bestL = L; best = i; } }
      if (best < 0 || bestL < 3 * gap) break;
      const a = out[best - 1], b = out[best], u = [(b[0] - a[0]) / bestL, (b[1] - a[1]) / bestL], n = [-u[1], u[0]];
      const usable = bestL - 2 * gap, count = Math.max(1, Math.floor(usable / (2 * gap)));
      const amp0 = Math.min(Math.max(need / (2 * count) + (!ortho ? gap * 0.35 * (2 - Math.SQRT2) : 0), gap * 0.5), 6 * gap);
      let placed = false;
      for (let shrink = 0, amp = amp0; shrink < 4 && !placed; shrink++, amp *= 0.6) {
        for (const sign of [1, -1]) {
          const m = [], start = (bestL - count * 2 * gap) / 2;
          const ch = !ortho ? Math.min(amp * 0.35, gap * 0.35) : 0;
          const perLobe = Math.max(1e-6, 2 * amp - 4 * ch * (2 - Math.SQRT2));
          for (let k = 0; k < count && perLobe * (k + 1) <= need + perLobe; k++) {
            const s0 = start + k * 2 * gap, s1 = s0 + gap;
            const pt = (s, d) => [C.round6(a[0] + u[0] * s + n[0] * d * sign), C.round6(a[1] + u[1] * s + n[1] * d * sign)];
            if (ch > 1e-6) {
              m.push(pt(s0 - ch, 0), pt(s0, ch), pt(s0, amp - ch), pt(s0 + ch, amp), pt(s1 - ch, amp), pt(s1, amp - ch), pt(s1, ch), pt(s1 + ch, 0));
            } else {
              m.push(pt(s0, 0), pt(s0, amp), pt(s1, amp), pt(s1, 0));
            }
          }
          const cand = [...out.slice(0, best), ...m, ...out.slice(best)];
          const added = pathLength(cand) - pathLength(out);
          if (added > 0 && legClear(W, ctx, G, [a, ...m, b])) { out = cand; need -= added; placed = true; break; }
        }
      }
      if (!placed) break;
    }
    return need <= Math.max(0.05, extra * 0.02) ? out : null;
  }

  function describeAlt(alt) {
    let length = 0, nb = 0; const used = new Map();
    for (const l of alt.legs) { const L = pathLength(l.points); length += L; nb += bends(l.points); used.set(l.layer, (used.get(l.layer) || 0) + L); }
    alt.length = +length.toFixed(4); alt.viaCount = alt.vias.reduce((n, v) => n + (v.parts?.length || 1), 0); alt.bends = nb;
    alt.layers = [...used.keys()]; alt.layerLength = Object.fromEntries([...used].map(([k, v]) => [k, +v.toFixed(3)]));
    alt.cost = +(length + alt.viaCount * WEIGHTS.via + nb * WEIGHTS.turn45).toFixed(3);
    return alt;
  }

  // Tight corridor box snapped to fullBox's pitch lattice, only when fullBox is genuinely large.
  function tightCorridor(q, fullBox, margin, span, pitch) {
    if (q.pair || !(margin > 4.0)) return null;
    const fullNx = Math.max(2, Math.ceil((fullBox[2] - fullBox[0]) / pitch) + 1);
    const fullNy = Math.max(2, Math.ceil((fullBox[3] - fullBox[1]) / pitch) + 1);
    if (fullNx * fullNy <= 28000) return null;
    const tm = Math.min(margin, Math.max(4.5, span * 0.22));
    if (margin - tm < 1.5) return null;
    const minX = Math.min(q.from[0], q.to[0]), maxX = Math.max(q.from[0], q.to[0]);
    const minY = Math.min(q.from[1], q.to[1]), maxY = Math.max(q.from[1], q.to[1]);
    const snapDown = (v, base) => base + Math.max(0, Math.floor((v - base) / pitch)) * pitch;
    const snapUp = (v, base, hi) => Math.min(hi, base + Math.ceil((v - base) / pitch) * pitch);
    const tb = [
      snapDown(minX - tm, fullBox[0]),
      snapDown(minY - tm, fullBox[1]),
      snapUp(maxX + tm, fullBox[0], fullBox[2]),
      snapUp(maxY + tm, fullBox[1], fullBox[3])
    ];
    const fullArea = Math.max(1e-6, (fullBox[2] - fullBox[0]) * (fullBox[3] - fullBox[1]));
    const tightArea = Math.max(0, tb[2] - tb[0]) * Math.max(0, tb[3] - tb[1]);
    return tightArea < 0.72 * fullArea ? tb : null;
  }

  // ------------------------------------------------------------------ suggest
  function suggest(board, defs, q, o = {}) {
    const t0 = now(), R = RT();
    if (!R?.core) return {ok: false, reason: "The router is not loaded.", alternatives: [], ms: 0};
    const C = R.core;
    const rules = o.rules || C.rulesFor(board, {}, o.project || null, defs);
    const W = world(board, defs, {...o, rules, holes: !!rules.holes});
    const net = q.net || "";
    if (!q.from || !q.to) return {ok: false, reason: "No connection to complete.", alternatives: [], ms: 0};
    const span = dist(q.from, q.to);
    const deadline = C.clock() + (finite(q.budgetMs) ? q.budgetMs : 120);
    const layers = q.layers?.length ? q.layers.filter(l => rules.allowsLayer?.(net, l, q.from) !== false) :
      routingLayers(board, defs, rules, net, q.from);
    if (!layers.length) return {ok: false, reason: "No routing layers for this net.", alternatives: [], ms: now() - t0};
    const netId = W.netIds.has(net) ? W.netIds.get(net) : net ? 1e9 : C.NONET;
    const onCopper = p => layers.map((l, i) => C.sameNetAt(W, netId, C.layerIndex(l), p, null) ? i : -1).filter(i => i >= 0);
    let startLs = q.fromLayer && layers.includes(q.fromLayer) && q.fromFree ? [layers.indexOf(q.fromLayer)] : onCopper(q.from);
    if (!startLs.length && q.fromLayer && rules.allowsLayer?.(net, q.fromLayer, q.from) === false)
      return {ok:false, reason:"The start is on a layer excluded by its Routing Layers rule.", alternatives:[], ms:now() - t0};
    if (!startLs.length) startLs = [Math.max(0, layers.indexOf(q.fromLayer || q.layer || layers[0]))];
    let goalLs = q.toLayer && layers.includes(q.toLayer) ? [layers.indexOf(q.toLayer)] : onCopper(q.to);
    if (!goalLs.length && q.toLayer && rules.allowsLayer?.(net, q.toLayer, q.to) === false)
      return {ok:false, reason:"The target is on a layer excluded by its Routing Layers rule.", alternatives:[], ms:now() - t0};
    if (!goalLs.length) goalLs = layers.map((_, i) => i);
    const denied = W.limits ? C.regionTerminal(W, layers, startLs, q.from) || C.regionTerminal(W, layers, goalLs, q.to) : "";
    if (denied) return {ok: false, reason: denied, alternatives: [], ms: now() - t0};
    // Rules: width per layer (habit width only inside the rule's range), via style, corner style.
    const bias = q.bias || {};
    const widths = layers.map(l => {
      const r = rules.width(net, l, q.from);
      let w = r.preferred;
      if (q.pair) w = q.pair.width;
      else if (finite(bias.width) && bias.width >= r.min - 1e-9 && bias.width <= r.max + 1e-9) w = bias.width;
      return w;
    });
    const viaRule = rules.via(q.pair ? [net,q.pair.partner] : net), via = {diameter: viaRule.diameter, drill: viaRule.drill};
    const cornerRule = rules.corners(net);
    let corner = cornerRule.style || (bias.corner && bias.corner !== "any" ? bias.corner : "45");
    const base = C.baseCorner(corner), ortho = base === "90";
    const weights = {...WEIGHTS, ...(q.weights || {})};
    // Window and pitch: grows with the span, bounded in cells.
    const maxW = Math.max(...widths), maxClr = Math.max(0.1, rules.maxClearance?.() ?? rules.clearance(net, "", layers[0]));
    const margin = finite(q.margin) ? q.margin : Math.max(2.5, Math.min(25, span * 0.45));
    let box = [Math.min(q.from[0], q.to[0]) - margin, Math.min(q.from[1], q.to[1]) - margin, Math.max(q.from[0], q.to[0]) + margin, Math.max(q.from[1], q.to[1]) + margin];
    if (W.outline) {
      let ox0 = Infinity, oy0 = Infinity, ox1 = -Infinity, oy1 = -Infinity;
      for (const p of W.outline) { ox0 = Math.min(ox0, p[0]); oy0 = Math.min(oy0, p[1]); ox1 = Math.max(ox1, p[0]); oy1 = Math.max(oy1, p[1]); }
      box = [Math.max(box[0], ox0 - 0.5), Math.max(box[1], oy0 - 0.5), Math.min(box[2], ox1 + 0.5), Math.min(box[3], oy1 + 0.5)];
    }
    const pairW = q.pair ? q.pair.width + q.pair.gap / 2 : 0;
    let pitch = finite(q.pitch) ? q.pitch : Math.min(0.5, Math.max(0.04, ((q.pair ? 2 * pairW : maxW) + maxClr) / 3));
    const maxCells = q.maxCells || 160000;
    while (((box[2] - box[0]) / pitch) * ((box[3] - box[1]) / pitch) * layers.length > maxCells) pitch *= 1.2;
    const hints = C.hdiRuleHints(rules, net, defs, o);
    const gridWidths = q.pair ? widths.map(() => 2 * pairW) : widths;
    const common = startLs.filter(l => goalLs.includes(l));

    // Active grid (created lazily on demand; tight corridor first when full box is much larger).
    let G = null, GFull = false, totalStamps = 0, tGrid = 0;
    const useBox = (b, isFull) => {
      if (G) totalStamps += G.stampCalls;
      G = createGrid(W, rules, q, layers, gridWidths, via, b, pitch, hints, startLs, goalLs);
      GFull = isFull;
      return G;
    };
    const ensureFullGrid = () => (G && GFull ? G : useBox(box, true));

    // Via spans (HDI aware) per layer pair, and which grid layers each must clear.
    const spanOf = new Map();
    const spanFor = (a, b) => {
      const k = a * 128 + b; if (spanOf.has(k)) return spanOf.get(k);
      const sp = G?.extraViaGrid?.spans?.get(k)?.sp || C.viaSpan(board, layers[a], layers[b], hints);
      const inSpan = layers.map(l => { const li = C.layerIndex(l); return li >= sp.lo && li <= sp.hi; });
      const n = inSpan.filter(Boolean).length;
      const legal = C.viaFitsSpan(rules, net, via, q.from, sp) && (!q.pair || C.viaFitsSpan(rules, q.pair.partner, via, q.from, sp));
      const v = {sp, inSpan, n, legal};
      spanOf.set(k, v); return v;
    };
    const viaOK = (a, b, cell) => {
      const s = spanFor(a, b), N = G.N;
      if (!s.legal) return false;
      for (let l = 0; l < G.L; l++) if (s.inSpan[l] && !G.viaFree[l * N + cell]) return false;
      if (G.extraViaGrid && G.extraViaGrid.isBlocked(a, b, cell)) return false;
      return true;
    };
    // Soft preferences: rule-free defaults, learned bias, then per-alternative tweaks.
    const dirDefault = layers.map((l, i) => layers.length < 2 ? 0 : i % 2 ? 2 : 1);
    const baseParams = (w, extra = {}) => {
      const layerMul = new Float64Array(layers.length), dirPref = new Int8Array(layers.length);
      layers.forEach((l, i) => {
        let m = 1 + (i > 0 && i < layers.length - 1 ? w.inner : 0);
        const share = bias.layers?.[l];
        if (bias.layers && Object.keys(bias.layers).length) m += w.layer * (1 - Math.min(1, finite(share) ? share : 0));
        if (extra.avoid?.has(l)) m += 1.5;
        layerMul[i] = m;
        const dp = bias.dirs?.[l];
        dirPref[i] = dp === "h" ? 1 : dp === "v" ? 2 : dp === "none" ? 0 : (w.dir > 0 ? dirDefault[i] : 0);
      });
      // No acute corners (135 degree turns); a 90 degree bend of the 90 degree style costs what a 45 degree bend does.
      return {layerMul, dirPref, dir: w.dir, near: w.near * (finite(bias.spacing) ? bias.spacing : 1), turn: [0, w.turn45, ortho ? w.turn45 : w.turn90, Infinity, Infinity], ortho, epsilon: w.epsilon,
        exitAxis: bias.exitAxis || null, exit: w.exit, fanCentre: bias.fanCentre || null, fan: bias.fanOut ? w.fan : 0,
        viaOK: layers.length > 1 ? viaOK : null, viaCost: (a, b) => w.via * (finite(bias.viaScale) ? bias.viaScale : 1) * (extra.viaMul || 1) * (1 + 0.1 * (spanFor(a, b).n - 2))};
    };
    const P0 = baseParams(weights);
    let minLayerMul = Infinity, minViaCost = Infinity;
    for (let i = 0; i < layers.length; i++) if (P0.layerMul[i] < minLayerMul) minLayerMul = P0.layerMul[i];
    if (layers.length > 1) {
      for (let a = 0; a < layers.length; a++) for (let b = 0; b < layers.length; b++) {
        if (a !== b && spanFor(a, b).legal) minViaCost = Math.min(minViaCost, P0.viaCost(a, b));
      }
    }
    const minViasNeeded = startLs.length === 1 && goalLs.length === 1 && startLs[0] === goalLs[0] ? 2 : 1;

    // A search result becomes an alternative: legs, vias, corner optimisation, exact audit.
    const alts = [], notes = [];
    let auditMiss = null;
    const finish = (grid, res, kind, label) => {
      if (!res) return null;
      const N = grid.N, legs = [], vout = [];
      let cur = null;
      for (let si = 0; si < res.states.length; si++) {
        const s = res.states[si], l = (s / N) | 0, cell = s - l * N, p = [grid.x0 + (cell % grid.nx) * pitch, grid.y0 + Math.floor(cell / grid.nx) * pitch];
        if (!cur || cur.l !== l) {
          if (cur) {
            const at = legs.length === 1 && cur.points.length === 1 ? q.from : cur.points[cur.points.length - 1];
            const sp = spanFor(cur.l, l).sp;
            let nextP = null;
            for (let k = si; k < res.states.length; k++) {
              const nl = (res.states[k] / N) | 0;
              if (nl !== l) break;
              const ncell = res.states[k] - nl * N, np = [grid.x0 + (ncell % grid.nx) * pitch, grid.y0 + Math.floor(ncell / grid.nx) * pitch];
              if (dist(np, at) > 1e-6) nextP = np;
              if (nextP && dist(nextP, at) >= (sp.staggerPitch || 0) - 1e-6) break;
            }
            if (!nextP && si === res.states.length - 1) nextP = q.to;
            const prevP = cur.points.length >= 2 ? cur.points[cur.points.length - 2] : (legs.length === 1 && dist(at, q.from) > 1e-6 ? q.from : null);
            const dirHint = nextP && dist(nextP, at) > 1e-6 ? [nextP[0] - at[0], nextP[1] - at[1]] : prevP ? [at[0] - prevP[0], at[1] - prevP[1]] : [1, 0];
            const placed = C.placeSpan(W, rules, netId, net, via, at, sp, dirHint, {ignore: false, width: widths[l], widthOverride: false, existingVias: vout, corner, nextLayer: layers[l]});
            if (!placed.ok) { auditMiss = placed.legalSize ? "via placement" : "via rules"; return null; }
            if (q.pair && !C.viaFitsSpan(rules, q.pair.partner, via, placed.pos, {...sp, ...(placed.parts ? {parts: placed.parts} : {})})) { auditMiss = "via rules"; return null; }
            cur.points[cur.points.length - 1] = placed.pos;
            vout.push(C.makeViaRecord(placed.pos, via, placed.parts ? {...sp, parts: placed.parts} : sp));
            for (const lk of placed.links) legs.push({layer: lk.layer, width: lk.width, points: lk.points, bridge: true});
            cur = {l, points: [placed.end], ...(sp.staggered && dist(placed.end, at) > 1e-6 ? {staggerFrom: at, staggerDist: dist(placed.end, at)} : {})};
          }
          else cur = {l, points: [p]};
          legs.push(cur); continue;
        }
        if (cur.staggerFrom && cur.points.length === 1 && si + 1 < res.states.length && ((res.states[si + 1] / N) | 0) === l) {
          const dp = dist(p, cur.staggerFrom);
          if (dp < cur.staggerDist - 1e-6 || dp < pitch - 1e-6) continue;
        }
        cur.points.push(p);
      }
      // Straight terminal runs (exactly checked cells) when a corner-style joint would not clear.
      const straight = legs.map(l => l.points.slice());
      straight[0][0] = [q.from[0], q.from[1]];
      { const L = straight[straight.length - 1]; if (L.length > 1) L[L.length - 1] = [q.to[0], q.to[1]]; else if (dist(L[0], q.to) > 1e-6) L.push([q.to[0], q.to[1]]); }
      // Exact terminals.
      const mainLegs = legs.filter(l => !l.bridge), firstMain = mainLegs[0], lastMain = mainLegs[mainLegs.length - 1];
      firstMain.points[0] = [q.from[0], q.from[1]];
      if (firstMain === lastMain && firstMain.points.length <= 2) firstMain.points = C.connector([q.from[0], q.from[1]], [q.to[0], q.to[1]], base, false);
      else {
        if (firstMain.points.length > 1) firstMain.points = [...C.connector(firstMain.points[0], firstMain.points[Math.min(1, firstMain.points.length - 1)], base, false), ...firstMain.points.slice(2)];
        const n = lastMain.points.length;
        lastMain.points = n > 1 ? [...lastMain.points.slice(0, n - 1), ...C.connector(lastMain.points[n - 2], [q.to[0], q.to[1]], base, false).slice(1)] : C.connector(lastMain.points[0], [q.to[0], q.to[1]], base, false);
      }
      const out = [];
      for (const [li, leg] of legs.entries()) {
        let pts = C.simplify(leg.points);
        if (pts.length < 2) continue;
        if (leg.bridge) {
          const bctx = C.makeContext(W, rules, {layer: leg.layer, hw: leg.width / 2, net: netId, netName: net, base, dirs: 8});
          if (!legClear(W, bctx, grid, pts)) { auditMiss = "bridge on " + leg.layer; return null; }
          out.push({layer: leg.layer, width: leg.width, points: pts, bridge: true});
          continue;
        }
        grid.ensureCtx(leg.l);
        const ctx = grid.ctxs[leg.l];
        ctx.until = Math.min(deadline, C.clock() + 12);
        // The audit sees the geometry exactly as it will be stored (rounded to 1 nm).
        // Terminals are given (pad centres, a live route's anchor) and stay exact; interior points round.
        const first = leg === firstMain, last = leg === lastMain;
        const r6 = q2 => q2.map((p, i) => (first && i === 0) || (last && i === q2.length - 1) ? [p[0], p[1]] : [C.round6(p[0]), C.round6(p[1])]), raw = r6(pts);
        pts = r6(C.optimize(ctx, pts, base, 300));
        const ex = grid.exact[leg.l];
        if (!legClear(W, ex, grid, pts)) { pts = raw; if (!legClear(W, ex, grid, pts)) pts = r6(C.simplify(straight[li])); if (!legClear(W, ex, grid, pts)) { const h = C.pathHit(ex, pts, true); auditMiss = h ? "segment " + (h.seg + 1) + " of " + (pts.length - 1) + " on " + layers[leg.l] + (h.seg === 0 ? " (start)" : h.seg === pts.length - 2 ? " (end)" : "") : "outline"; return null; } }
        out.push({layer: layers[leg.l], l: leg.l, width: widths[leg.l], points: pts});
      }
      if (!out.length) return null;
      return describeAlt({kind, label, legs: out, vias: vout, modify: [], corner});
    };

    // Try common single layers lazily (zero via-mask stamping) in order of lower bound,
    // skipping any layer whose lower bound already exceeds viaLBG or the best single-layer cost found.
    const tryCommonSingle = (grid, isFull) => {
      if (!common.length) return null;
      const sx = grid.sCell % grid.nx, sy = (grid.sCell - sx) / grid.nx;
      const gx = grid.gCell % grid.nx, gy = (grid.gCell - gx) / grid.nx;
      const dxG = Math.abs(gx - sx) * pitch, dyG = Math.abs(gy - sy) * pitch;
      const dMultiG = minMultiDirLen(dxG, dyG, P0, ortho);
      const viaLBG = Number.isFinite(minViaCost) ? dMultiG * minLayerMul + minViasNeeded * minViaCost : Infinity;
      const outLB = isFull ? Infinity : outsideGridBound(grid, box, P0, minLayerMul, ortho);
      const limit = Math.min(viaLBG, outLB);
      const layerLB = l => minDirLen(dxG, dyG, P0.dirPref[l], P0.dir, ortho) * P0.layerMul[l];
      const ordered = common.slice().sort((a, b) => layerLB(a) - layerLB(b));
      let bestRes = null;
      for (const l of ordered) {
        const lb = layerLB(l);
        if (lb > limit + 1e-6) break;
        if (bestRes && bestRes.cost <= lb + 1e-6) break;
        const res = grid.searchLayer(P0, l);
        if (res.states && (!bestRes || res.cost < bestRes.cost)) bestRes = res;
      }
      if (bestRes && bestRes.cost <= limit + 1e-6) {
        const alt = finish(grid, bestRes, "best", "Suggested");
        if (alt) return alt;
      }
      if (isFull && (layers.length === 1 || !Number.isFinite(minViaCost))) {
        if (!bestRes) notes.push("Suggested: no path on the grid");
        else notes.push("Suggested: failed the exact audit" + (auditMiss ? " (" + auditMiss + ")" : ""));
        return false;
      }
      return null;
    };

    const searchFullBest = (skipSingle) => {
      const grid = ensureFullGrid();
      if (!skipSingle) {
        const single = tryCommonSingle(grid, true);
        if (single) return single;
        if (single === false) return null;
      }
      if (layers.length > 1 && Number.isFinite(minViaCost)) {
        grid.ensureVias();
        const res = C.gridSearch(grid, P0, {cell: grid.sCell, layers: startLs}, {cell: grid.gCell, layers: goalLs}, scratch);
        if (!res.states) { notes.push("Suggested: no path on the grid"); return null; }
        const alt = finish(grid, res, "best", "Suggested");
        if (!alt) notes.push("Suggested: failed the exact audit" + (auditMiss ? " (" + auditMiss + ")" : ""));
        return alt;
      }
      let bestRes = null;
      for (const l of common) {
        const res = grid.searchLayer(P0, l);
        if (res.states && (!bestRes || res.cost < bestRes.cost)) bestRes = res;
      }
      if (!bestRes) { notes.push("Suggested: no path on the grid"); return null; }
      const alt = finish(grid, bestRes, "best", "Suggested");
      if (!alt) notes.push("Suggested: failed the exact audit" + (auditMiss ? " (" + auditMiss + ")" : ""));
      return alt;
    };

    // 1. Best: direct connector fast path -> tight corridor single-layer (only on huge windows) -> full box lazy search.
    let best = null, fastDirect = false;
    if (!q.pair) {
      const dx = Math.abs(q.to[0] - q.from[0]), dy = Math.abs(q.to[1] - q.from[1]);
      const viaLB = Number.isFinite(minViaCost) ? minMultiDirLen(dx, dy, P0, ortho) * minLayerMul + minViasNeeded * minViaCost : Infinity;
      const directHit = directSuggest(W, rules, C, q, layers, widths, netId, base, ortho, corner, P0, common, pitch, viaLB);
      if (directHit) {
        best = describeAlt(directHit);
        fastDirect = true;
      } else {
        const tb = tightCorridor(q, box, margin, span, pitch);
        let skipFullSingle = false;
        if (tb && common.length) {
          const hit = tryCommonSingle(useBox(tb, false), false);
          if (hit) best = hit;
          else skipFullSingle = true;
        }
        if (!best) best = searchFullBest(skipFullSingle);
      }
      tGrid = now() - t0;
    }
    if (best) alts.push(best);
    const tFirst = now() - t0;
    const snapStats = () => ({gridMs: +tGrid.toFixed(2), firstMs: +tFirst.toFixed(2), cells: G ? G.N * G.L : 0, pitch: +pitch.toFixed(4), layers, stampCalls: totalStamps + (G ? G.stampCalls : 0), fastDirect});
    // The first ghost goes out at once (the worker posts it); alternatives follow.
    if (best && o.onFirst && !q.length && !q.pair) {
      best.reasons = explain(best, q, bias, rules, net, cornerRule);
      try { o.onFirst({ok: true, partial: true, alternatives: [best], ms: tFirst, stats: snapStats()}); } catch { /* caller */ }
    }

    const runAlt = (t) => {
      if (C.clock() > deadline && alts.length) return null;
      const grid = ensureFullGrid();
      const P = baseParams(t.w, t.extra || {});
      let res;
      if (t.singleLayer != null) {
        res = grid.searchLayer(P, t.singleLayer);
      } else {
        grid.ensureVias();
        res = C.gridSearch(grid, P, {cell: grid.sCell, layers: startLs}, {cell: grid.gCell, layers: goalLs}, scratch);
      }
      if (!res.states) { notes.push(t.label + ": no path on the grid"); return null; }
      const alt = finish(grid, res, t.kind, t.label);
      if (!alt) notes.push(t.label + ": failed the exact audit" + (auditMiss ? " (" + auditMiss + ")" : ""));
      return alt;
    };

    if (q.pair) {
      const grid = ensureFullGrid();
      const pr = pairSuggest(W, rules, grid, q, layers, widths, corner, startLs, goalLs, C);
      tGrid = now() - t0;
      if (pr.alt) alts.push(describeAlt(pr.alt)); else notes.push(pr.reason);
    }
    if (!q.pair && q.alternatives !== false) {
      const more = [];
      if (best && best.viaCount > 0 && common.length) more.push({kind: "fewer-vias", label: "No vias", w: weights, singleLayer: common[0]});
      else if (best && best.viaCount > 1) more.push({kind: "fewer-vias", label: "Fewer vias", w: weights, extra: {viaMul: 3}});
      more.push({kind: "shorter", label: "Shorter", w: {...weights, dir: 0, near: 0, layer: 0, inner: 0, turn90: weights.turn45, via: weights.via * 0.6}});
      if (best && layers.length > 1) {
        const avoid = new Set(best.legs.filter(l => pathLength(l.points) > 1.5).map(l => l.layer));
        if (avoid.size && avoid.size < layers.length) more.push({kind: "layer", label: "Other layer", w: {...weights, via: weights.via * 0.7}, extra: {avoid}});
      }
      for (const t of more) {
        if (C.clock() > deadline) break;
        const a = runAlt(t);
        if (a) alts.push(a);
      }
      if (!best && !alts.length) {
        // Nothing with the preferences: plain shortest with cheap vias.
        const a = runAlt({kind: "fallback", label: "Suggested", w: {...weights, dir: 0, near: 0, layer: 0, via: 1}});
        if (a) alts.push(a);
      }
    }
    // Push-and-shove proposal on the start layer when the best is a long detour or missing.
    const direct = span;
    if (!q.pair && q.shove !== false && common.length && (!alts.length || alts[0].length > 1.35 * direct + 1) && C.clock() < deadline + 40) {
      const a = shoveSuggest(board, defs, W, q, layers[common[0]], widths[common[0]], corner, rules, o);
      if (a) alts.push(describeAlt(a));
    }
    // Length band (path targets through series parts arrive pre-computed in q.length).
    let kept = alts;
    if (q.length && (finite(q.length.min) || finite(q.length.max))) {
      const min = finite(q.length.min) ? q.length.min : -Infinity, max = finite(q.length.max) ? q.length.max : Infinity, off = q.length.offset || 0;
      kept = [];
      for (const a of alts) {
        let total = a.length + off;
        if (total < min && q.length.final !== false && !a.modify.length) {
          // Tune the longest non-bridge leg on a routable layer with meanders.
          const legI = a.legs.reduce((bi, l, i) => !l.bridge && layers.indexOf(l.layer) >= 0 && (bi < 0 || pathLength(l.points) > pathLength(a.legs[bi].points)) ? i : bi, -1);
          if (legI >= 0) {
            const leg = a.legs[legI], li = layers.indexOf(leg.layer);
            const ctx = G ? (G.ensureCtx(li), G.ctxs[li]) : C.makeContext(W, rules, {layer: layers[li], hw: widths[li] / 2 + 2e-6, net: netId, netName: net, base: "45", dirs: 8});
            ctx.until = C.clock() + 10;
            const t = tune(ctx, W, G, leg.points, min - total + Math.min(0.3, (max - min) / 2), leg.width / 2, ortho);
            if (t) { leg.points = t; describeAlt(a); a.tuned = true; total = a.length + off; }
          }
        }
        if (total > max + 1e-6) { notes.push(a.label + " is over the length target"); continue; }
        if (total < min - 1e-6 && q.length.final !== false) { notes.push(a.label + " is short of the length target"); continue; }
        a.lengthTarget = {min: q.length.min, max: q.length.max, total: +total.toFixed(3), label: q.length.label || null};
        kept.push(a);
      }
    }
    // Dedupe: same layers, via count and nearly the same length and shape.
    const out = [];
    for (const a of kept) {
      if (out.some(b => b.viaCount === a.viaCount && b.layers.join() === a.layers.join() && Math.abs(b.length - a.length) < Math.max(0.2, 0.03 * a.length) && shapeClose(a, b))) continue;
      out.push(a);
    }
    for (const a of out) a.reasons = explain(a, q, bias, rules, net, cornerRule);
    const ms = now() - t0;
    return {ok: out.length > 0, alternatives: out, reason: out.length ? null : notes[0] || "No legal route found in the time allowed.", notes,
      ms, stats: snapStats()};
  }
  function shapeClose(a, b) {
    const pa = a.legs.flatMap(l => l.points), pb = b.legs.flatMap(l => l.points);
    let s = 0, n = 0;
    for (let i = 0; i < pa.length; i++) { let m = Infinity; for (let j = 1; j < pb.length; j++) m = Math.min(m, Math.sqrt(segD2(pa[i], pb[j - 1], pb[j]))); s += m; n++; }
    return n ? s / n < 0.25 : true;
  }
  const segD2 = (p, a, b) => pointSegmentDistanceSquared(p[0], p[1], a[0], a[1], b[0], b[1]);
  // Why the suggestion looks the way it does: rules first, then the learned habits that applied. Lengths in q.unit (mm).
  function explain(a, q, bias, rules, net, cornerRule) {
    const out = [], ev = bias.evidence || {}, U = globalThis.Waffle.units, len = mm => U.format(mm, q.unit, 3), range = (min, max) => U.value(min, q.unit, 3) + "–" + len(max);
    const main = Object.entries(a.layerLength).sort((x, y) => y[1] - x[1])[0]?.[0];
    if (main && bias.layers && ev.layers && bias.layers[main] >= 0.5) out.push("Prefers " + main + (ev.cls ? " for " + ev.cls : "") + " (learned from " + ev.layers + " route" + (ev.layers === 1 ? "" : "s") + ")");
    if (a.legs.length) {
      const w = a.legs[0].width, r = rules.width(net, a.legs[0].layer, q.from);
      if (finite(bias.width) && Math.abs(bias.width - w) < 1e-9 && Math.abs(r.preferred - w) > 1e-9) out.push("Width " + len(w) + (ev.cls ? " for " + ev.cls : "") + ", within the rule's " + range(r.min, r.max) + " (learned from " + (ev.widths || 0) + (ev.widths === 1 ? " route)" : " routes)"));
      else out.push("Width " + len(w) + " from the Width rule");
    }
    if (cornerRule.style) out.push(cornerName(cornerRule.style) + " corners from the Routing Corners rule");
    else if (bias.corner && ev.corners) out.push(cornerName(bias.corner) + " corners (learned from " + ev.corners + (ev.corners === 1 ? " corner)" : " corners)"));
    if (a.viaCount === 0 && finite(bias.viaScale) && bias.viaScale > 1.05 && ev.vias) out.push("Avoids vias (you use " + ev.viaRate + " per route)");
    if (a.kind === "fewer-vias") out.push("No layer change");
    if (a.kind === "layer") out.push("Moves to " + (a.layers.find(l => !q.bestLayers?.includes(l)) || a.layers[0]));
    if (a.modify?.length) out.push("Pushes " + a.modify.length + " track" + (a.modify.length === 1 ? "" : "s") + " aside (proposal)");
    if (a.tuned) out.push("Meanders added for the length target");
    if (a.lengthTarget) out.push("Length " + len(a.lengthTarget.total) + " in " + range(a.lengthTarget.min, a.lengthTarget.max) + (a.lengthTarget.label ? " (" + a.lengthTarget.label + ")" : ""));
    if (bias.exitAxis && ev.exit) out.push("Leaves the pad along its long side (learned from " + ev.exit + (ev.exit === 1 ? " route)" : " routes)"));
    if (bias.fanOut && a.viaCount && ev.fan) out.push("Fans out away from the part (learned from " + ev.fan + (ev.fan === 1 ? " via)" : " vias)"));
    if (q.pair) out.push("Coupled pair, gap " + len(q.pair.gap));
    return out;
  }
  const cornerName = c => ({"45": "45°", "45arc": "45° with arc", "90": "90°", "90arc": "90° with arc", any: "Any-angle"})[c] || c;

  // Push-and-shove proposal: the interactive router in push mode along the direct connector,
  // with locked copper honoured. The shoved tracks and vias come back as modifications.
  function shoveSuggest(board, defs, W, q, layer, width, corner, rules, o) {
    const R = RT();
    try {
      W.scene.reset();
      const s = R.begin(board, defs, {world: W, net: q.net, layer, start: q.from, mode: "push", corner: C2(corner), width, halos: false, pushBudgetMs: 12, moveBudgetMs: 16,
        locked: o.locked || [], rules: o.userRules, project: o.project});
      const r = s.move(q.to);
      if (!(r.reached || dist(r.end, q.to) < 1e-6) || !["pushed", "ok"].includes(r.status)) { s.cancel(); return null; }
      s.click();
      const plan = s.commit({gloss: true, removeLoops: false, makeId: () => "g"});
      W.scene.reset();
      const legs = plan.add.filter(i => i.kind === "track").map(t => ({layer: t.layer, width: t.width, points: t.points}));
      if (!legs.length) return null;
      return {kind: "shove", label: "Push aside", legs, vias: [], modify: plan.modify, corner};
    } catch { W.scene.reset(); return null; }
  }
  const C2 = c => c;

  // Differential pairs: route the pair's centreline (pair width + gap) on one layer, offset it to
  // the two tracks, join the pads, then audit each track exactly (the partner is its own net).
  function pairSuggest(W, rules, G, q, layers, widths, corner, startLs, goalLs, C) {
    const p = q.pair, common = startLs.filter(l => goalLs.includes(l));
    if (!common.length) return {reason: "This pair changes layer; use the pair router."};
    const l = common[0], mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const s = mid(q.from, p.from2), e = mid(q.to, p.to2);
    const cellOf = pt => Math.max(0, Math.min(G.ny - 1, Math.round((pt[1] - G.y0) / G.pitch))) * G.nx + Math.max(0, Math.min(G.nx - 1, Math.round((pt[0] - G.x0) / G.pitch)));
    const sc = cellOf(s), gc = cellOf(e);
    G.ensureTrack(l);
    const baseOff = l * G.N;
    const G1 = {nx: G.nx, ny: G.ny, N: G.N, L: 1, pitch: G.pitch, x0: G.x0, y0: G.y0, blocked: G.blocked.subarray(baseOff, baseOff + G.N), near: G.near.subarray(baseOff, baseOff + G.N)};
    G1.blocked[sc] = 0; G1.blocked[gc] = 0;
    scratch.singleMul[0] = 1; scratch.singleDir[0] = 0;
    const P = {layerMul: scratch.singleMul, dirPref: scratch.singleDir, dir: 0, near: 0, turn: [0, WEIGHTS.turn45, WEIGHTS.turn90 * 2, Infinity, Infinity],
      ortho: false, epsilon: WEIGHTS.epsilon, viaOK: null, viaCost: () => Infinity};
    const res = C.gridSearch(G1, P, {cell: sc, layers: [0]}, {cell: gc, layers: [0]}, scratch);
    if (!res.states) return {reason: "No room for the coupled pair on " + layers[l] + "."};
    let centre = res.states.map(st => { const cell = st % G.N; return [G.x0 + (cell % G.nx) * G.pitch, G.y0 + Math.floor(cell / G.nx) * G.pitch]; });
    centre[0] = s; centre[centre.length - 1] = e;
    centre = C.simplify(centre);
    const half = (p.gap + p.width) / 2;
    const side = (pt, path) => { const a = path[0], b = path[1] || path[0], n = norm(a, b); return (pt[0] - a[0]) * n[0] + (pt[1] - a[1]) * n[1]; };
    const sign = side(q.from, centre) >= 0 ? 1 : -1;
    const A1 = C.offsetPolyline(centre, sign * half), B1 = C.offsetPolyline(centre, -sign * half);
    const pathA = C.simplify([[q.from[0], q.from[1]], ...A1, [q.to[0], q.to[1]]]), pathB = C.simplify([[p.from2[0], p.from2[1]], ...B1, [p.to2[0], p.to2[1]]]);
    const r6 = q2 => q2.map(pt => [C.round6(pt[0]), C.round6(pt[1])]);
    pathA.splice(0, pathA.length, ...r6(pathA)); pathB.splice(0, pathB.length, ...r6(pathB));
    const uncoupled = dist(q.from, A1[0]) + dist(A1[A1.length - 1], q.to);
    if (finite(p.maxUncoupled) && uncoupled > p.maxUncoupled + 1e-6) return {reason: "The pad entries exceed the pair's max uncoupled length."};
    const netId = G.netId, partId = W.netIds.has(p.partner) ? W.netIds.get(p.partner) : 1e9;
    const ctxA = C.makeContext(W, rules, {layer: layers[l], hw: p.width / 2, net: netId, netName: q.net, net2: partId, net2Name: p.partner});
    const ctxB = C.makeContext(W, rules, {layer: layers[l], hw: p.width / 2, net: partId, netName: p.partner, net2: netId, net2Name: q.net});
    if (!legClear(W, ctxA, G, pathA) || !legClear(W, ctxB, G, pathB)) return {reason: "The coupled pair does not clear here; use the pair router."};
    // The two tracks keep the gap (each segment pair checked).
    if (polylineDistance(pathA, pathB) - p.width < Math.min(p.gap, rules.clearance(q.net, p.partner, layers[l])) - 1e-6)
      return {reason: "The pair gap cannot be kept at the pads; use the pair router."};
    return {alt: {kind: "pair", label: "Coupled pair", legs: [{layer: layers[l], width: p.width, points: pathA}, {layer: layers[l], width: p.width, points: pathB, net: p.partner}], vias: [], modify: [], corner}};
  }

  // ------------------------------------------------------------------ plans and partial accept
  // Accept points along the suggestion: every bend and via, in route order.
  function steps(alt) {
    const out = [], own = alt.legs.filter(l => !l.net && !l.bridge);
    own.forEach((leg, li) => {
      for (let i = 1; i < leg.points.length; i++) out.push({leg: li, vertex: i, at: leg.points[i], via: i === leg.points.length - 1 && li < own.length - 1});
    });
    return out;
  }
  // The suggestion up to step k (inclusive), and the rest from there.
  function prefix(alt, k) {
    const st = steps(alt);
    if (k >= st.length - 1) return {head: alt, rest: null};
    const s = st[k], own = alt.legs.filter(l => !l.net && !l.bridge), cut = own[s.leg], idx = alt.legs.indexOf(cut);
    const legs = alt.legs.slice(0, idx).filter(l => !l.net).map(l => ({...l}));
    legs.push({...cut, points: cut.points.slice(0, s.vertex + 1)});
    let afterIdx = idx + 1;
    if (s.via) while (afterIdx < alt.legs.length && alt.legs[afterIdx].bridge) legs.push({...alt.legs[afterIdx++]});
    const leadVias = Math.max(0, alt.vias.length - Math.max(0, own.length - 1));
    const vias = alt.vias.slice(0, leadVias + s.leg + (s.via ? 1 : 0));
    const restLegs = [];
    if (!s.via) restLegs.push({...cut, points: cut.points.slice(s.vertex)});
    restLegs.push(...alt.legs.slice(afterIdx).filter(l => !l.net).map(l => ({...l})));
    const rest = {...alt, legs: restLegs, vias: alt.vias.slice(vias.length), modify: []};
    return {head: {...alt, legs, vias, modify: alt.modify}, rest};
  }
  function toPlan(alt, o = {}) {
    const R = RT(), idOf = o.makeId || (() => globalThis.Waffle?.id?.() || "s" + Math.random().toString(36).slice(2));
    const add = [];
    for (const l of alt.legs) if (l.points.length > 1) add.push({id: idOf(), kind: "track", points: l.points.map(p => [p[0], p[1]]), width: l.width, layer: l.layer, net: l.net || o.net || alt.net || ""});
    for (const v of alt.vias) add.push(...(R.core?.viaItems ? R.core.viaItems(v, idOf, o.net || alt.net || "") : []));
    return {add, remove: [], modify: (alt.modify || []).map(m => ({...m})), length: alt.length};
  }
  // Exact audit of a plan against a world (accept-time check on the main thread's own world).
  function validate(board, defs, alt, o = {}) {
    const R = RT(), C = R.core, rules = o.rules || C.rulesFor(board, {}, o.project || null, defs);
    const W = world(board, defs, {...o, rules, holes: !!rules.holes});
    const net = alt.net || o.net || "", netId = W.netIds.has(net) ? W.netIds.get(net) : net ? 1e9 : C.NONET;
    const G = {};
    for (const l of alt.legs) {
      const n = l.net || net, id = W.netIds.has(n) ? W.netIds.get(n) : n ? 1e9 : C.NONET;
      const partner = l.net ? net : alt.pairPartner;
      const ctx = C.makeContext(W, rules, {layer: l.layer, hw: l.width / 2, net: id, netName: n, ...(partner ? {net2: W.netIds.get(partner) ?? 1e9, net2Name: partner} : {})});
      if (!legClear(W, ctx, G, l.points)) return {ok: false, reason: "A track would violate a clearance on " + l.layer + "."};
    }
    for (const v of alt.vias) {
      if (!C.viaFitsSpan(rules, net, v, [v.x, v.y], v)) return {ok: false, reason: "The suggested via no longer meets its diameter, drill and annular ring rules."};
      if (!C.viaSpanClear(W, rules, netId, net, [v.x, v.y], v, v, false)) return {ok: false, reason: "A via would violate a clearance."};
    }
    return {ok: true};
  }
  return Object.freeze({VERSION, WEIGHTS, suggest, toPlan, steps, prefix, validate, world, routingLayers, pathLength, bends, tune});
})();
